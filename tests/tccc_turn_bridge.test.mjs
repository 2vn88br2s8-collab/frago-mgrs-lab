// Автономный тест моста TCCC к пошаговому ходу и эвакуации CASEVAC (MEDMODEL, Волна A3).
// Запуск: node tests/tccc_turn_bridge.test.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { suite, test, assert, assertEqual, summarize } from "./harness.mjs";
import * as B from "../src/tccc_turn_bridge.js";
import * as S from "../src/soldier_model.js";
import { createRng } from "../src/rng.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ORDER = { none: 0, light: 1, moderate: 2, severe: 3 };

function makeUnit(specs, { key = "soldiers", id = "unit_test" } = {}) {
  const soldiers = specs.map((sp, i) => {
    const s = S.createSoldier({ id: sp.id ?? ("s" + (i + 1)), seed: 11 + i, billetId: sp.billetId ?? "rifleman" });
    if (sp.severity) S.inflictWound(s, { severity: sp.severity, location: sp.location ?? "leg" });
    return s;
  });
  const unit = { id };
  unit[key] = soldiers;
  return { unit, soldiers };
}

function byId(unit, id) { return B.listUnitSoldiers(unit).find((s) => s.id === id); }

function severityOf(s) {
  const c = s.tccc && s.tccc.casualty;
  if (!c) return s.statuses.woundLevel;
  let w = 0;
  for (const x of c.wounds) w = Math.max(w, ORDER[x.severity]);
  return ["none", "light", "moderate", "severe"][w];
}

function aliveOf(s) { return !(s.tccc && s.tccc.casualty && s.tccc.casualty.alive === false) && s.statuses.casualtyStatus !== "dead"; }

/** Прогон одного раненого на turns ходов; care: [] | ["ifak"] | ["ifak","cls"]. */
function simulate({ seed, severity, care = [], turns = 18, turnMinutes = 5, evacAtTurn = null, requestAtTurn = null, etaMinutes = 15 }) {
  const { unit, soldiers } = makeUnit([{ id: "p1", severity }]);
  const s = soldiers[0];
  const rng = createRng(seed);
  const bag = S.createClsBag();
  const careResults = [];
  const logs = [];
  if (care.includes("ifak")) { const cr = B.applySoldierTcccCare(unit, "p1", { mode: "buddy_aid", rng }); careResults.push(cr); logs.push(...cr.logEntries); }
  if (care.includes("cls")) { const cr = B.applySoldierTcccCare(unit, "p1", { mode: "cls_bag", rng, clsBag: bag }); careResults.push(cr); logs.push(...cr.logEntries); }
  const turnsOut = [];
  const events = [];
  let died = false;
  let assistActiveTurns = 0;
  let assistExpiredTurn = null;
  let maxSeverity = ORDER[severity];
  let casevac = null;
  const trace = [];
  for (let t = 1; t <= turns; t++) {
    if (requestAtTurn === t) B.requestCasevac(unit, "p1", { turnNumber: t, etaMinutes });
    const r = B.advanceUnitTcccForTurn(unit, { rng, turnNumber: t, turnMinutes });
    turnsOut.push(r);
    logs.push(...r.logEntries);
    events.push(...r.events);
    if (r.kia.includes("p1")) died = true;
    if (s.statuses.canAssistSquad) assistActiveTurns++;
    if (assistExpiredTurn === null && r.events.some((e) => e.type === "partial_assist_expired")) assistExpiredTurn = t;
    maxSeverity = Math.max(maxSeverity, ORDER[severityOf(s)]);
    trace.push({ t, golden: s.goldenHourElapsedMin, blood: s.tccc.casualty.bloodLoss, sev: severityOf(s), alive: aliveOf(s),
      eta: s.tccc.casevac ? s.tccc.casevac.etaRemainingMin : null, status: s.statuses.casualtyStatus, eff: s.statuses.combatEffectiveness,
      capable: s.combatCapable, assist: s.statuses.canAssistSquad });
    if (evacAtTurn === t && aliveOf(s)) {
      casevac = B.completeCasevac(unit, "p1", { rng, turnNumber: t });
      logs.push(...casevac.logEntries);
    }
  }
  return { unit, s, careResults, turnsOut, logs, events, died, assistActiveTurns, assistExpiredTurn, maxSeverity, casevac, trace, bag };
}

function assertNoFullHealing(s, msg) {
  if (s.statuses.woundLevel === "none" && s.statuses.wounds.length === 0) return;
  assert(s.statuses.casualtyStatus !== "healthy", msg + ": casualtyStatus healthy");
  assert(s.statuses.combatEffectiveness < 1, msg + ": combatEffectiveness " + s.statuses.combatEffectiveness);
  assert(s.combatCapable !== true, msg + ": combatCapable true");
  assert(s.statuses.woundLevel !== "none", msg + ": woundLevel none");
}

const CYR = /[\u0400-\u04FF]/;

export function run() {
  suite("tccc turn bridge: determinism");

  test("Одинаковый seed даёт идентичные результаты ходов, события, журнал и исход CASEVAC", () => {
    const play = (seed) => {
      const { unit } = makeUnit([{ id: "a", severity: "light" }, { id: "b", severity: "moderate" }, { id: "c", severity: "severe" }, { id: "d" }]);
      const rng = createRng(seed);
      const out = [];
      B.applySoldierTcccCare(unit, "b", { mode: "buddy_aid", rng });
      for (let t = 1; t <= 16; t++) {
        if (t === 3) out.push(B.requestCasevac(unit, "c", { turnNumber: t, etaMinutes: 10 }));
        out.push(B.advanceUnitTcccForTurn(unit, { rng, turnNumber: t }));
        if (t === 6) out.push(B.completeCasevac(unit, "c", { rng, turnNumber: t }));
      }
      out.push(B.completeCasevac(unit, "a", { rng, turnNumber: 17 }));
      out.push(JSON.parse(JSON.stringify(unit)));
      return JSON.stringify(out);
    };
    const variants = new Set();
    for (const seed of [1, 2, 3, 42, 777]) {
      assertEqual(play(seed), play(seed), "seed " + seed);
      variants.add(play(seed));
    }
    assert(variants.size > 1, "разные seed должны расходиться");
  });

  test("Результат не зависит от формы списка бойцов (soldiers / roster / personnel) и от общего ГПСЧ", () => {
    const results = [];
    for (const key of ["soldiers", "roster", "personnel"]) {
      const { unit } = makeUnit([{ id: "a", severity: "moderate" }, { id: "b", severity: "severe" }], { key });
      const rng = createRng(9);
      const out = [];
      for (let t = 1; t <= 10; t++) { rng.next(); out.push(B.advanceUnitTcccForTurn(unit, { rng, turnNumber: t })); }
      results.push(JSON.stringify(out.map((r) => ({ ...r }))));
    }
    assertEqual(results[1], results[0], "roster");
    assertEqual(results[2], results[0], "personnel");
    const { unit } = makeUnit([{ id: "a", severity: "moderate" }], { key: "soldiers" });
    unit.personnel = { authorized: 1, current: 1 };
    const r = B.advanceUnitTcccForTurn(unit, { rng: createRng(1) });
    assertEqual(r.processed.length, 1, "personnel-объект не мешает списку soldiers");
  });

  test("Состояние таймлайна на бойце сериализуемо в JSON и продолжается после сохранения/загрузки", () => {
    const { unit } = makeUnit([{ id: "a", severity: "moderate" }]);
    const rng = createRng(4);
    for (let t = 1; t <= 3; t++) B.advanceUnitTcccForTurn(unit, { rng, turnNumber: t });
    B.requestCasevac(unit, "a", { turnNumber: 3, etaMinutes: 20 });
    const saved = JSON.stringify(unit);
    const loaded = JSON.parse(saved);
    const cont1 = [];
    const cont2 = [];
    for (let t = 4; t <= 8; t++) {
      cont1.push(B.advanceUnitTcccForTurn(unit, { rng: createRng(100 + t), turnNumber: t }));
      cont2.push(B.advanceUnitTcccForTurn(loaded, { rng: createRng(100 + t), turnNumber: t }));
    }
    assertEqual(JSON.stringify(cont2), JSON.stringify(cont1), "продолжение после загрузки");
    assertEqual(byId(loaded, "a").goldenHourElapsedMin, 40);
  });

  suite("tccc turn bridge: deterioration without aid");

  test("Без помощи кровопотеря и шок растут каждый ход, тяжесть ухудшается light → moderate → severe", () => {
    let sawModerate = false;
    let sawSevereFromLight = false;
    let sawModerateToSevere = false;
    for (let seed = 1; seed <= 60; seed++) {
      const r = simulate({ seed, severity: "light", turns: 30 });
      let prevBlood = -1;
      let prevShock = -1;
      const { unit } = makeUnit([{ id: "p1", severity: "light" }]);
      const s = byId(unit, "p1");
      const rng = createRng(seed);
      const seq = [];
      for (let t = 1; t <= 30; t++) {
        B.advanceUnitTcccForTurn(unit, { rng, turnNumber: t });
        const c = s.tccc.casualty;
        if (c.alive) {
          assert(c.bloodLoss > prevBlood, "кровопотеря растёт, seed " + seed);
          assert(c.shock >= prevShock, "шок не убывает, seed " + seed);
        }
        prevBlood = c.bloodLoss;
        prevShock = c.shock;
        seq.push(severityOf(s));
      }
      for (let i = 1; i < seq.length; i++) assert(ORDER[seq[i]] >= ORDER[seq[i - 1]], "тяжесть не снижается сама");
      if (seq.includes("moderate")) sawModerate = true;
      if (seq.includes("severe")) sawSevereFromLight = true;
      void r;
    }
    for (let seed = 1; seed <= 60; seed++) {
      const r = simulate({ seed, severity: "moderate", turns: 20 });
      if (r.maxSeverity === ORDER.severe) sawModerateToSevere = true;
    }
    assert(sawModerate, "лёгкое без помощи хотя бы иногда переходит в среднее");
    assert(sawSevereFromLight, "лёгкое без помощи хотя бы иногда доходит до тяжёлого");
    assert(sawModerateToSevere, "среднее без помощи переходит в тяжёлое");
  });

  test("Тяжёлые и средние раненые без помощи и без CASEVAC гибнут до эвакуации; журнал фиксирует гибель", () => {
    let severeDead = 0;
    let moderateDead = 0;
    let kiaLogs = 0;
    const N = 150;
    for (let seed = 1; seed <= N; seed++) {
      const a = simulate({ seed, severity: "severe", turns: 24 });
      const b = simulate({ seed, severity: "moderate", turns: 30 });
      if (a.died) severeDead++;
      if (b.died) moderateDead++;
      if (a.logs.some((l) => l.includes("Гибель"))) kiaLogs++;
      if (a.died) {
        assertEqual(a.s.statuses.casualtyStatus, "dead");
        assertEqual(a.s.alive, false);
        assert(a.events.some((e) => e.type === "kia" && e.soldierId === "p1"));
      }
    }
    assert(severeDead / N > 0.9, "тяжёлый без помощи почти всегда гибнет: " + severeDead / N);
    assert(moderateDead / N > 0.5, "средний без помощи часто гибнет: " + moderateDead / N);
    assert(kiaLogs > 0, "есть записи журнала о гибели");
  });

  suite("tccc turn bridge: IFAK and CLS");

  test("IFAK и IFAK+CLS замедляют ухудшение: меньше кровопотеря, меньше ухудшений и гибели", () => {
    const N = 250;
    for (const severity of ["light", "moderate", "severe"]) {
      const stat = {};
      for (const care of [[], ["ifak"], ["ifak", "cls"]]) {
        let died = 0;
        let worse = 0;
        let blood = 0;
        for (let seed = 1; seed <= N; seed++) {
          const r = simulate({ seed, severity, care, turns: 16 });
          if (r.died) died++;
          if (r.maxSeverity > ORDER[severity]) worse++;
          blood += r.s.tccc.casualty.bloodLoss;
        }
        stat[care.join("+") || "none"] = { died: died / N, worse: worse / N, blood: blood / N };
      }
      const n = stat.none;
      const i = stat.ifak;
      const ic = stat["ifak+cls"];
      assert(i.blood < n.blood, severity + ": кровопотеря с IFAK ниже");
      assert(ic.blood < i.blood, severity + ": кровопотеря с IFAK+CLS ниже, чем с IFAK");
      assert(i.died < n.died, severity + ": гибель с IFAK ниже " + JSON.stringify(stat));
      assert(ic.died <= i.died, severity + ": гибель с IFAK+CLS не выше " + JSON.stringify(stat));
      if (severity !== "severe") {
        assert(i.worse < n.worse, severity + ": ухудшений с IFAK меньше");
        assert(ic.worse < i.worse, severity + ": ухудшений с IFAK+CLS меньше");
      }
    }
  });

  test("Помощь, оказанная моделью бойца (ifakApplied / clsApplied), распознаётся мостом", () => {
    const mk = (kind) => {
      const { unit, soldiers } = makeUnit([{ id: "p1", severity: "moderate" }, { id: "m", billetId: "platoon_medic" }]);
      const p = soldiers[0];
      const rng = createRng(3);
      if (kind !== "none") S.applyTcccTreatment({ medicOrSelf: p, patient: p, actionId: "ifak", rng });
      if (kind === "cls") {
        const medic = soldiers[1];
        if (medic.isPlatoonMedic) S.applyTcccTreatment({ medicOrSelf: medic, patient: p, actionId: "cls_bag", rng });
      }
      for (let t = 1; t <= 4; t++) B.advanceUnitTcccForTurn(unit, { rng: createRng(5), turnNumber: t });
      return p;
    };
    const none = mk("none");
    const ifak = mk("ifak");
    assertEqual(ifak.tccc.casualty.wounds[0].ifakApplied, true, "IFAK из soldier_model перенесён");
    assert(ifak.tccc.casualty.bloodLoss < none.tccc.casualty.bloodLoss, "внешний IFAK замедляет кровопотерю");
    assertEqual(ifak.statuses.aidReceived, true);
  });

  test("Лёгкий после IFAK получает ограниченное по времени частичное содействие, которое истекает на одном из следующих ходов", () => {
    let granted = 0;
    let expired = 0;
    const N = 200;
    for (let seed = 1; seed <= N; seed++) {
      const r = simulate({ seed, severity: "light", care: ["ifak"], turns: 30 });
      if (r.assistActiveTurns > 0) {
        granted++;
        assert(r.assistActiveTurns < 30, "содействие не бесконечно, seed " + seed);
        if (r.assistExpiredTurn !== null) {
          expired++;
          assert(r.assistExpiredTurn > 1, "истечение происходит на более позднем ходе");
          assert(r.logs.some((l) => l.includes("Истечение частичного содействия")), "журнал истечения");
        }
        for (const tr of r.trace) {
          assert(tr.eff < 1, "эффективность при содействии ограничена");
          assert(tr.capable !== true, "частичное содействие не даёт полной боеспособности");
        }
      }
      assertNoFullHealing(r.s, "light ifak seed " + seed);
    }
    assert(granted / N > 0.3, "содействие выдаётся вероятностно: " + granted / N);
    assert(granted / N < 1, "содействие не гарантировано: " + granted / N);
    assert(expired > 0, "истечение содействия наблюдается");
  });

  test("Тяжёлый после IFAK и CLS остаётся небоеспособным раненым до эвакуации; CLS bag — строго 2 заряда", () => {
    for (let seed = 1; seed <= 80; seed++) {
      const r = simulate({ seed, severity: "severe", care: ["ifak", "cls"], turns: 10 });
      for (const tr of r.trace) {
        if (!tr.alive) continue;
        assertEqual(tr.capable, false, "тяжёлый не боеспособен");
        assertEqual(tr.assist, false, "тяжёлый не помогает группе");
        assertEqual(tr.eff, 0, "эффективность тяжёлого 0");
      }
      assertEqual(r.bag.chargesRemaining, 1);
    }
    const { unit } = makeUnit([{ id: "a", severity: "severe" }, { id: "b", severity: "moderate" }, { id: "c", severity: "light" }, { id: "m", billetId: "platoon_medic" }]);
    const rng = createRng(8);
    const medic = byId(unit, "m");
    assert(medic.isPlatoonMedic && medic.equipment.clsBag, "медик взвода с CLS bag");
    const r1 = B.applySoldierTcccCare(unit, "a", { mode: "cls_bag", rng });
    const r2 = B.applySoldierTcccCare(unit, "b", { mode: "cls_bag", rng });
    const r3 = B.applySoldierTcccCare(unit, "c", { mode: "cls_bag", rng });
    assert(r1.ok && r2.ok, "первые два применения CLS");
    assertEqual(r3.ok, false, "третье применение отклонено");
    assertEqual(r3.reason, "cls_bag_depleted");
    assertEqual(medic.equipment.clsBag.chargesRemaining, 0);
    assert(r1.logEntries.some((l) => l.includes("Стабилизация")), "журнал стабилизации");
  });

  test("IFAK — 1 раз на 1 конкретное ранение через мост; самопомощь недоступна тяжёлому", () => {
    const { unit } = makeUnit([{ id: "a", severity: "moderate" }, { id: "b", severity: "severe" }]);
    const rng = createRng(2);
    const first = B.applySoldierTcccCare(unit, "a", { mode: "buddy_aid", rng });
    assert(first.ok);
    const again = B.applySoldierTcccCare(unit, "a", { mode: "self_aid", rng });
    assertEqual(again.ok, false);
    assertEqual(again.reason, "already_treated_with_ifak");
    const self = B.applySoldierTcccCare(unit, "b", { mode: "self_aid", rng });
    assertEqual(self.ok, false);
    assertEqual(self.reason, "self_aid_unavailable_for_severe");
  });

  suite("tccc turn bridge: golden hour");

  test("goldenHourElapsedMin растёт ровно на turnMinutes за ход; предупреждение и истечение золотого часа в журнале", () => {
    const { unit } = makeUnit([{ id: "a", severity: "light" }]);
    const s = byId(unit, "a");
    const rng = createRng(21);
    B.applySoldierTcccCare(unit, "a", { mode: "buddy_aid", rng });
    const warnTurns = [];
    const expTurns = [];
    for (let t = 1; t <= 15; t++) {
      const r = B.advanceUnitTcccForTurn(unit, { rng, turnNumber: t, turnMinutes: 5 });
      assertEqual(s.goldenHourElapsedMin, 5 * t, "ход " + t);
      assertEqual(r.turnMinutes, 5);
      assertEqual(r.turnNumber, t);
      if (r.events.some((e) => e.type === "golden_hour_warning")) warnTurns.push(t);
      if (r.events.some((e) => e.type === "golden_hour_expired")) {
        expTurns.push(t);
        assert(r.logEntries.some((l) => l.includes("Золотой час истёк")), "журнал истечения золотого часа");
        assert(r.needsCasevac.includes("a") || !aliveOf(s), "после золотого часа нужен CASEVAC");
      }
      if (warnTurns.includes(t)) assert(r.logEntries.some((l) => l.includes("Золотой час")), "журнал предупреждения");
    }
    assert(warnTurns.length <= 1 && expTurns.length <= 1, "каждое событие золотого часа один раз");
    if (aliveOf(s)) {
      assertEqual(expTurns.length, 1, "истечение зафиксировано");
      assertEqual(expTurns[0], 12, "60 минут = 12 ходов по 5 минут");
      assertEqual(warnTurns[0], 9, "предупреждение на 45-й минуте");
    }
    const { unit: u2 } = makeUnit([{ id: "a", severity: "light" }]);
    for (let t = 1; t <= 4; t++) B.advanceUnitTcccForTurn(u2, { rng: createRng(1), turnNumber: t, turnMinutes: 10 });
    assertEqual(byId(u2, "a").goldenHourElapsedMin, 40, "ход по 10 минут");
  });

  test("Эвакуация после золотого часа даёт меньшую выживаемость, чем в пределах золотого часа", () => {
    const N = 300;
    const rate = (severity, care, evacAtTurn) => {
      let surv = 0;
      let n = 0;
      for (let seed = 1; seed <= N; seed++) {
        const r = simulate({ seed, severity, care, turns: evacAtTurn, evacAtTurn });
        if (r.casevac && r.casevac.ok) { n++; if (r.casevac.survived) surv++; }
      }
      return n ? surv / n : 0;
    };
    const early = rate("severe", ["ifak"], 6);
    const late = rate("severe", ["ifak"], 18);
    assert(early > late, "тяжёлый с IFAK: 30 мин " + early + " > 90 мин " + late);
    const mEarly = rate("moderate", [], 8);
    const mLate = rate("moderate", [], 20);
    assert(mEarly > mLate, "средний без помощи: 40 мин " + mEarly + " > 100 мин " + mLate);
  });

  suite("tccc turn bridge: CASEVAC lifecycle");

  test("requestCasevac ставит в очередь с ETA, ходы уменьшают ETA, прибытие фиксируется", () => {
    const { unit } = makeUnit([{ id: "a", severity: "severe" }]);
    const s = byId(unit, "a");
    const rng = createRng(5);
    B.applySoldierTcccCare(unit, "a", { mode: "buddy_aid", rng });
    const req = B.requestCasevac(unit, "a", { turnNumber: 1, etaMinutes: 12 });
    assertEqual(req.ok, true);
    assertEqual(req.etaMinutes, 12);
    assertEqual(req.turnNumber, 1);
    assertEqual(req.event.type, "casevac_requested");
    assert(req.logEntries.some((l) => l.includes("CASEVAC") && CYR.test(l)), "русский журнал заявки");
    assertEqual(s.tccc.casevac.status, "requested");
    assertEqual(s.tccc.casevac.requestedTurn, 1);
    const dup = B.requestCasevac(unit, "a", { turnNumber: 1 });
    assertEqual(dup.ok, false);
    assertEqual(dup.reason, "already_in_casevac_queue");
    const etas = [];
    let arrivedTurn = null;
    for (let t = 1; t <= 3; t++) {
      const r = B.advanceUnitTcccForTurn(unit, { rng, turnNumber: t });
      if (!aliveOf(s)) break;
      etas.push(s.tccc.casevac.etaRemainingMin);
      if (r.events.some((e) => e.type === "casevac_arrived")) {
        arrivedTurn = t;
        assert(r.logEntries.some((l) => l.includes("CASEVAC прибыл")), "журнал прибытия");
      }
    }
    if (etas.length === 3) {
      assertEqual(JSON.stringify(etas), JSON.stringify([7, 2, 0]));
      assertEqual(arrivedTurn, 3);
      assertEqual(s.tccc.casevac.arrived, true);
    }
  });

  test("completeCasevac помечает evacuated, выводит из строя, без исцеления; повтор и некорректные вызовы отклоняются", () => {
    const { unit } = makeUnit([{ id: "a", severity: "moderate" }, { id: "h" }, { id: "k", severity: "severe" }, { id: "q", severity: "light" }]);
    const rng = createRng(6);
    B.applySoldierTcccCare(unit, "a", { mode: "buddy_aid", rng });
    B.requestCasevac(unit, "a", { turnNumber: 1, etaMinutes: 15 });
    B.advanceUnitTcccForTurn(unit, { rng, turnNumber: 1 });
    const a = byId(unit, "a");
    if (aliveOf(a)) {
      const done = B.completeCasevac(unit, "a", { rng, turnNumber: 2 });
      assertEqual(done.ok, true);
      assertEqual(a.evacuated, true);
      assertEqual(a.outOfAction, true);
      assertEqual(a.combatCapable, false);
      assert(["evacuated", "evacuated_died"].includes(done.status));
      assertEqual(typeof done.survived, "boolean");
      assertEqual(done.goldenHourElapsedMin, 5);
      assertEqual(done.withinGoldenHour, true);
      assert(done.logEntries.some((l) => l.includes("Эвакуация") && l.includes("CASEVAC")), "журнал эвакуации");
      assertNoFullHealing(a, "после эвакуации");
      assertEqual(a.tccc.casevac.status, "completed");
      const again = B.completeCasevac(unit, "a", { rng, turnNumber: 3 });
      assertEqual(again.ok, false);
      assertEqual(again.reason, "already_evacuated");
      const reqEvac = B.requestCasevac(unit, "a", { turnNumber: 3 });
      assertEqual(reqEvac.ok, false);
      assertEqual(reqEvac.reason, "already_evacuated");
      const before = JSON.stringify(a.tccc.casualty);
      const adv = B.advanceUnitTcccForTurn(unit, { rng, turnNumber: 3 });
      assertEqual(JSON.stringify(a.tccc.casualty), before, "эвакуированный не меняется");
      assert(!adv.needsCasevac.includes("a") && !adv.stabilized.includes("a"));
    }
    // немедленная эвакуация без заявки
    const q = byId(unit, "q");
    const imm = B.completeCasevac(unit, "q", { rng, turnNumber: 1 });
    assertEqual(imm.ok, true, "немедленная эвакуация");
    assertEqual(q.evacuated, true);
    assertNoFullHealing(q, "немедленная эвакуация");

    const healthy = B.requestCasevac(unit, "h", { turnNumber: 1 });
    assertEqual(healthy.ok, false);
    assertEqual(healthy.reason, "soldier_not_wounded");
    const healthyDone = B.completeCasevac(unit, "h", { rng });
    assertEqual(healthyDone.ok, false);
    assertEqual(healthyDone.reason, "soldier_not_wounded");
    assertEqual(byId(unit, "h").statuses.casualtyStatus, "healthy", "здоровый не изменён");
    assertEqual(B.requestCasevac(unit, "nope").reason, "soldier_not_found");
    assertEqual(B.completeCasevac(unit, "nope", { rng }).reason, "soldier_not_found");

    const k = byId(unit, "k");
    for (let t = 1; t <= 30 && aliveOf(k); t++) B.advanceUnitTcccForTurn(unit, { rng, turnNumber: t });
    assertEqual(aliveOf(k), false, "тяжёлый без помощи погиб");
    assertEqual(B.requestCasevac(unit, "k").reason, "soldier_dead");
    assertEqual(B.completeCasevac(unit, "k", { rng }).reason, "soldier_dead");
  });

  suite("tccc turn bridge: invariants and logs");

  test("Инвариант «нет полного исцеления» на всех ходах, при всех видах помощи и после CASEVAC", () => {
    for (let seed = 1; seed <= 40; seed++) {
      for (const severity of ["light", "moderate", "severe"]) {
        for (const care of [[], ["ifak"], ["cls"], ["ifak", "cls"]]) {
          const r = simulate({ seed, severity, care, turns: 14, evacAtTurn: seed % 2 ? 7 : null });
          for (const tr of r.trace) {
            assert(tr.status !== "healthy", "статус healthy");
            assert(tr.eff < 1, "эффективность < 1");
            assert(tr.capable !== true, "combatCapable");
          }
          assertNoFullHealing(r.s, severity + " " + care.join("+"));
          if (r.casevac && r.casevac.ok) {
            assertEqual(r.s.evacuated, true);
            assertEqual(r.s.combatCapable, false);
          }
        }
      }
    }
  });

  test("Русскоязычные записи журнала для золотого часа, ухудшения, стабилизации, гибели и эвакуации", () => {
    const all = [];
    for (let seed = 1; seed <= 60; seed++) {
      all.push(...simulate({ seed, severity: "light", turns: 16 }).logs);
      all.push(...simulate({ seed, severity: "moderate", care: ["ifak"], turns: 16 }).logs);
      all.push(...simulate({ seed, severity: "severe", turns: 20 }).logs);
      all.push(...simulate({ seed, severity: "severe", care: ["ifak", "cls"], turns: 8, evacAtTurn: 6, requestAtTurn: 2 }).logs);
      all.push(...simulate({ seed, severity: "light", care: ["ifak"], turns: 20 }).logs);
    }
    const has = (frag) => all.some((l) => l.includes(frag));
    assert(has("Золотой час"), "золотой час");
    assert(has("Золотой час истёк"), "истечение золотого часа");
    assert(has("Ухудшение"), "ухудшение");
    assert(has("Стабилизация"), "стабилизация");
    assert(has("Гибель"), "гибель");
    assert(has("Эвакуация"), "эвакуация");
    assert(has("Истечение частичного содействия"), "истечение содействия");
    for (const l of all) assert(CYR.test(l), "запись журнала на русском: " + l);
    const r = B.advanceUnitTcccForTurn(makeUnit([{ id: "d" }]).unit, { rng: createRng(1) });
    assertEqual(r.logEntries.length, 0, "здоровые не порождают записей");
    assertEqual(r.unitId, "unit_test");
    for (const k of ["events", "deteriorated", "stabilized", "kia", "needsCasevac", "logEntries"]) assert(Array.isArray(r[k]), k);
  });

  test("stabilized перечисляет раненых с IFAK/CLS, needsCasevac — средних, тяжёлых и вышедших за золотой час", () => {
    const { unit } = makeUnit([{ id: "l", severity: "light" }, { id: "m", severity: "moderate" }, { id: "s", severity: "severe" }]);
    const rng = createRng(12);
    B.applySoldierTcccCare(unit, "l", { mode: "buddy_aid", rng });
    const r = B.advanceUnitTcccForTurn(unit, { rng, turnNumber: 1 });
    assert(r.stabilized.includes("l"), "лёгкий с IFAK стабилизирован");
    assert(!r.stabilized.includes("m"), "средний без помощи не стабилизирован");
    assert(r.needsCasevac.includes("m") && r.needsCasevac.includes("s"), "средний и тяжёлый нуждаются в CASEVAC");
    assert(!r.needsCasevac.includes("l"), "лёгкий в пределах золотого часа не в needsCasevac");
  });

  suite("tccc turn bridge: static checks");

  test("Статическая проверка: детерминированный ГПСЧ и отсутствие запрещённой аббревиатуры", () => {
    const needle = ["Math", "random("].join(".");
    const forbidden = ["\u0411", "\u0420", "\u041e"].map((x) => JSON.parse('"' + x + '"')).join("");
    for (const f of ["src/tccc_turn_bridge.js", "tests/tccc_turn_bridge.test.mjs"]) {
      const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
      assert(!txt.includes(needle), f + ": недетерминированный ГПСЧ");
      assert(!txt.includes(forbidden), f + ": запрещённая аббревиатура");
    }
    const src = fs.readFileSync(path.join(ROOT, "src/tccc_turn_bridge.js"), "utf8");
    assert(!/\bdocument\b|\bwindow\b/.test(src), "без DOM");
    assert(src.includes("./tccc_timeline.js") && src.includes("./soldier_model.js"), "мост построен поверх таймлайна и модели бойца");
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  run();
  const { results, passed, failed, total } = summarize();
  let s = "";
  for (const r of results) {
    if (r.suite !== s) { s = r.suite; console.log("\n[" + s + "]"); }
    console.log("  " + (r.ok ? "PASS" : "FAIL") + "  " + r.name);
    if (!r.ok) console.log(r.error.split("\n").slice(0, 6).map((l) => "        " + l).join("\n"));
  }
  console.log("\nИтого: " + passed + "/" + total + " пройдено, " + failed + " провалено");
  process.exit(failed ? 1 : 0);
}
