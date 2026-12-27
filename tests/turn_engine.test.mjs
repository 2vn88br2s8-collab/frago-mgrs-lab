// tests/turn_engine.test.mjs — проверки ядра разрешения хода (Волна A1).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as TE from "../src/turn_engine.js";
import * as SH from "../src/save_history.js";
import { planManeuverRoute } from "../src/maneuver_modes.js";
import { offsetMeters, distanceMeters } from "../src/mgrs.js";
import { generatePlatoon, inflictWound, applyTcccTreatment } from "../src/soldier_model.js";
import { describePosition } from "../src/mgrs.js";

let passed = 0;
let failed = 0;
const failures = [];
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log("  PASS  " + name);
  } catch (e) {
    failed += 1;
    failures.push(name + ": " + (e && e.stack ? e.stack.split("\n").slice(0, 4).join(" | ") : e));
    console.log("  FAIL  " + name + "\n        " + (e && e.message ? e.message : e));
  }
}

const ANCHOR = { lat: 50.6025, lon: 30.1895 };

function squad(side, anchor, seed, squadIds) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(anchor).mgrs, seed });
  return p.soldiers.filter((s) => squadIds.includes(s.squadId));
}

/** Два подразделения далеко друг от друга (вне обнаружения и огня) — для проверки движения. */
function isolatedUnits() {
  const far = offsetMeters(ANCHOR, 0, 6000);
  return [
    { id: "z1", name: "1-е отделение (ЗСУ)", side: "zsu", position: { ...ANCHOR }, soldiers: squad("zsu", ANCHOR, 11, ["hq", "sq1"]) },
    { id: "r1", name: "1-я группа (РФ)", side: "rf", position: { lat: far.lat, lon: far.lon }, soldiers: squad("rf", far, 12, ["sq2"]) },
  ];
}

/** Близкий огневой контакт: ~250 м, открытая местность. */
function contactUnits() {
  const rf = offsetMeters(ANCHOR, 0, 250);
  return [
    { id: "z1", name: "1-е отделение (ЗСУ)", side: "zsu", position: { ...ANCHOR }, soldiers: squad("zsu", ANCHOR, 21, ["hq", "sq1"]) },
    { id: "r1", name: "1-я группа (РФ)", side: "rf", position: { lat: rf.lat, lon: rf.lon }, soldiers: squad("rf", rf, 22, ["sq1"]) },
  ];
}

function ammoTotal(unit) {
  let n = 0;
  for (const s of unit.soldiers) {
    const a = s.combat?.ammo;
    if (a) for (const k of Object.keys(a)) n += a[k];
  }
  return n;
}

function woundedCount(unit) {
  return unit.soldiers.filter((s) => (s.statuses?.wounds || []).length > 0).length;
}

function avgFatigue(unit) {
  return unit.soldiers.reduce((a, s) => a + (s.statuses?.fatigue ?? 0), 0) / unit.soldiers.length;
}

console.log("turn_engine tests");

test("API: версия, режимы манёвра и порядок фаз", () => {
  assert.equal(typeof TE.TURN_ENGINE_VERSION, "string");
  assert.deepEqual([...TE.MANEUVER_MODE_IDS].sort(), ["assault", "contact", "fast", "stealth", "withdraw"]);
  assert.deepEqual(TE.TURN_PHASES.map((p) => p.id), ["comms", "orders", "movement", "detection", "combat", "tccc"]);
  const m = TE.MANEUVER_MODES;
  assert.ok(m.fast.speedMul > m.assault.speedMul && m.assault.speedMul > m.contact.speedMul && m.contact.speedMul > m.stealth.speedMul);
  assert.ok(m.stealth.stealth > m.contact.stealth && m.contact.stealth > m.fast.stealth);
  assert.ok(m.fast.fatigueMul > m.contact.fatigueMul && m.stealth.fatigueMul < m.contact.fatigueMul);
  assert.ok(m.fast.fuelMul > m.contact.fuelMul && m.stealth.fuelMul < m.contact.fuelMul);
});

test("createGameState: сериализуемое состояние по умолчанию, обе стороны, бойцы с позициями", () => {
  const st = TE.createGameState({ seed: 5 });
  assert.equal(st.turn, 1);
  assert.equal(st.playerSide, "zsu");
  assert.ok(st.units.some((u) => u.side === "zsu") && st.units.some((u) => u.side === "rf"));
  for (const u of st.units) {
    assert.equal(typeof u.mgrs, "string");
    assert.ok(u.soldiers.length > 0);
    for (const s of u.soldiers) {
      assert.equal(typeof s.position.lat, "number");
      assert.equal(typeof s.position.mgrs, "string");
      assert.ok(distanceMeters(s.position, u.position) < 80, "боец " + s.id + " должен стоять в строю своего отделения");
    }
  }
  const json = JSON.stringify(st);
  assert.ok(json.length > 100);
  const store = SH.createHistoryStore(st, { seed: 5 });
  assert.equal(SH.listTurns(store)[0].turn, 1);
});

test("Детерминизм: одинаковый seed и приказы → побайтно одинаковые состояния и журналы", () => {
  const run = () => {
    const st = TE.createGameState({ seed: 42, units: contactUnits() });
    TE.setUnitFireTarget(st, "z1", "r1");
    const goal = offsetMeters(st.units[0].position, 300, -200);
    TE.setUnitRoute(st, "z1", goal, { maneuverMode: "assault" });
    for (let i = 0; i < 4; i++) TE.resolveTurn(st);
    return JSON.stringify(st);
  };
  const a = run();
  const b = run();
  assert.equal(a, b);
  const other = (() => {
    const st = TE.createGameState({ seed: 43, units: contactUnits() });
    TE.setUnitFireTarget(st, "z1", "r1");
    for (let i = 0; i < 4; i++) TE.resolveTurn(st);
    return JSON.stringify(st);
  })();
  assert.notEqual(a, other, "другой seed в бою должен давать другой исход");
});

test("Порядок фаз хода фиксирован и отражён в отчёте", () => {
  const st = TE.createGameState({ seed: 3, units: isolatedUnits() });
  const rep = TE.resolveTurn(st);
  assert.deepEqual(rep.phases.map((p) => p.id), ["comms", "orders", "movement", "detection", "combat", "tccc"]);
  assert.deepEqual(rep.phases.map((p) => p.order), [1, 2, 3, 4, 5, 6]);
  assert.equal(rep.turn, 1);
  assert.equal(st.turn, 2);
  assert.equal(st.simTimeMin, st.turnDurationMin);
  assert.equal(st.clock, "11:10");
});

function moveOnce(mode, season = "summer") {
  const st = TE.createGameState({ seed: 9, units: isolatedUnits(), season });
  const u = st.units[0];
  const goal = offsetMeters(u.position, 0, 4000);
  const r = TE.setUnitRoute(st, "z1", goal, { maneuverMode: mode });
  assert.ok(r.ok, r.error);
  const before = { ...u.position };
  const soldierBefore = u.soldiers.map((s) => ({ ...s.position }));
  const eta0 = r.etaMin;
  const turns0 = r.etaTurns;
  TE.resolveTurn(st);
  const moved = distanceMeters(before, u.position);
  const soldierMoved = u.soldiers.map((s, i) => distanceMeters(soldierBefore[i], s.position));
  return { st, u, moved, soldierMoved, eta0, turns0, route: r.route };
}

test("Движение: маршрут через findPath, позиция, MGRS, бойцы в строю, ETA", () => {
  const res = moveOnce("contact");
  assert.ok(res.route.points.length >= 2, "маршрут должен содержать точки пути");
  assert.ok(res.moved > 100, "подразделение должно пройти заметное расстояние, пройдено " + res.moved);
  assert.ok(res.eta0 > 0 && res.turns0 >= 1);
  assert.notEqual(res.u.mgrs, undefined);
  // Мировые позиции бойцов задаёт единая модель (updateSoldiersWorldPositions): строй перестраивается
// по боевому порядку режима, поэтому смещение отдельного бойца может отличаться от смещения отряда,
// но все живые бойцы остаются в строю вокруг новой позиции отделения.
assert.ok(res.soldierMoved.some((d) => d > 100), "бойцы должны переместиться вместе с отделением");
  for (const s of res.u.soldiers) assert.ok(distanceMeters(s.position, res.u.position) < 80, "боец " + s.id + " вне строя отделения после движения");
  for (const s of res.u.soldiers) assert.equal(typeof s.position.mgrs, "string");
  assert.ok(res.u.route.remainingM < 4000);
  assert.ok(res.u.etaMin < res.eta0, "ETA должен уменьшаться");
  assert.ok(res.st.log.some((l) => l.phase === "movement" && /пройдено/.test(l.text)));
});

test("Режимы манёвра: разные дистанция, усталость и скрытность", () => {
  const out = {};
  for (const mode of TE.MANEUVER_MODE_IDS) {
    const r = moveOnce(mode);
    out[mode] = { moved: r.moved, fatigue: avgFatigue(r.u), eta: r.eta0 };
  }
  console.log("        " + JSON.stringify(Object.fromEntries(Object.entries(out).map(([k, v]) => [k, { moved: Math.round(v.moved), fatigue: +v.fatigue.toFixed(2), eta: v.eta }]))));
  assert.ok(out.fast.moved > out.assault.moved, "fast быстрее assault");
  assert.ok(out.assault.moved > out.withdraw.moved, "assault быстрее withdraw");
  assert.ok(out.withdraw.moved > out.contact.moved, "withdraw быстрее contact");
  assert.ok(out.contact.moved > out.stealth.moved, "contact быстрее stealth");
  assert.ok(out.fast.fatigue > out.contact.fatigue, "fast утомляет сильнее contact");
  // В единой модели штурм медленнее быстрого марша, поэтому сравниваем усталость на километр пути.
  assert.ok(out.assault.fatigue / out.assault.moved > out.fast.fatigue / out.fast.moved, "штурм утомляет сильнее на километр пути");
  assert.ok(out.stealth.fatigue < out.contact.fatigue, "stealth утомляет меньше");
  assert.ok(out.fast.eta < out.stealth.eta, "ETA fast меньше ETA stealth");
  assert.ok(TE.MANEUVER_MODES.stealth.coverBonus > TE.MANEUVER_MODES.fast.coverBonus);
});

test("Сезонная проходимость грунта: распутица медленнее сухого лета", () => {
  const summer = moveOnce("contact", "summer");
  const spring = moveOnce("contact", "spring");
  const winter = moveOnce("contact", "winter");
  console.log("        moved summer=" + Math.round(summer.moved) + " spring=" + Math.round(spring.moved) + " winter=" + Math.round(winter.moved) + " soil=" + summer.u.lastMove.soilFactor + "/" + spring.u.lastMove.soilFactor);
  assert.ok(spring.moved < summer.moved * 0.9, "весной (распутица) продвижение должно быть заметно меньше");
  assert.ok(spring.eta0 > summer.eta0, "ETA весной больше");
  assert.ok(spring.u.lastMove.soilFactor < summer.u.lastMove.soilFactor);
  assert.equal(spring.u.lastMove.soilSeason, "wet_rasputitsa");
  assert.ok(winter.moved > 0);
});

test("Прибытие: маршрут завершается, ETA = 0", () => {
  const st = TE.createGameState({ seed: 4, units: isolatedUnits() });
  const u = st.units[0];
  const goal = offsetMeters(u.position, 200, 0);
  TE.setUnitRoute(st, "z1", goal, { maneuverMode: "fast" });
  TE.resolveTurn(st);
  assert.equal(u.route, null);
  assert.ok(distanceMeters(u.position, goal) < 2, "должно прибыть в точку маршрута");
  assert.equal(u.etaMin, 0);
  assert.ok(st.log.some((l) => /прибыло/.test(l.text)));
});

test("Запрет управления подразделениями РФ", () => {
  const st = TE.createGameState({ seed: 1, units: contactUnits() });
  const z = st.units[0];
  const r = st.units[1];
  assert.equal(TE.isPlayerControllable(z, "zsu"), true);
  assert.equal(TE.isPlayerControllable(r, "zsu"), false);
  assert.equal(TE.isPlayerControllable(r, "rf"), true);
  const snap = JSON.stringify(r);
  const goal = offsetMeters(r.position, 0, 500);
  const a = TE.setUnitOrder(st, "r1", "assault");
  const b = TE.setUnitFireTarget(st, "r1", "z1");
  const c = TE.setUnitRoute(st, "r1", goal, { maneuverMode: "fast" });
  const d = TE.setUnitOrder(st, "r1", { maneuverMode: "fast", fireTargetId: "z1" });
  for (const x of [a, b, c, d]) {
    assert.equal(x.ok, false);
    assert.match(x.error, /запрещено|не подчиняется/);
  }
  assert.equal(JSON.stringify(r), snap, "состояние подразделения РФ не должно меняться");
  assert.equal(TE.setUnitOrder(st, "nope", "fast").ok, false);
  assert.equal(TE.setUnitOrder(st, "z1", "teleport").ok, false);
  assert.equal(TE.setUnitFireTarget(st, "z1", "z1").ok, false, "огонь по своим запрещён");
  assert.equal(TE.setUnitOrder(st, "z1", "stealth").ok, true);
  assert.equal(z.maneuverMode, "stealth");
});

test("Двусторонний бой: явная цель, ответный огонь, расход БК, ранения TCCC, журнал", () => {
  const st = TE.createGameState({ seed: 17, units: contactUnits() });
  const z = st.units[0];
  const r = st.units[1];
  assert.equal(TE.setUnitFireTarget(st, "z1", "r1").ok, true);
  const ammoZ0 = ammoTotal(z);
  const ammoR0 = ammoTotal(r);
  let engagements = [];
  for (let i = 0; i < 3 && engagements.every((e) => e.returnShots === 0); i++) {
    const rep = TE.resolveTurn(st);
    engagements = rep.engagements;
  }
  assert.ok(engagements.length >= 1, "должен состояться огневой контакт");
  const e = engagements.find((x) => x.attackerId === "z1" && x.targetId === "r1") ?? engagements[0];
  assert.equal(e.returnFire, true);
  assert.ok(e.shots > 0, "атакующий должен стрелять");
  const allReturn = st.log.filter((l) => /^Ответный огонь/.test(l.text));
  assert.ok(allReturn.length > 0, "в журнале должен быть ответный огонь");
  assert.ok(ammoTotal(z) < ammoZ0 || ammoZ0 === 0, "ЗСУ тратит БК");
  assert.ok(ammoTotal(r) < ammoR0 || ammoR0 === 0, "РФ тратит БК при ответном огне");
  const wounded = [...z.soldiers, ...r.soldiers].filter((s) => (s.statuses?.wounds || []).length);
  assert.ok(wounded.length > 0, "должны быть раненые");
  for (const s of wounded) {
    for (const w of s.statuses.wounds) assert.ok(["light", "moderate", "severe"].includes(w.severity));
  }
  assert.ok(st.log.some((l) => l.phase === "combat" && /попадание|промах|ранение|подавлен/.test(l.text)));
  const pairs = engagements.map((x) => [x.attackerId, x.targetId].sort().join("|"));
  assert.equal(new Set(pairs).size, pairs.length, "каждая пара разрешается один раз за ход");
});

test("Спад подавления: вне огня подавление снижается от хода к ходу", () => {
  const st = TE.createGameState({ seed: 2, units: isolatedUnits() });
  const u = st.units[0];
  u.suppression = 60;
  for (const s of u.soldiers) s.statuses.suppression = 60;
  const seq = [60];
  for (let i = 0; i < 3; i++) {
    TE.resolveTurn(st);
    seq.push(Math.max(u.suppression, ...u.soldiers.map((s) => s.statuses.suppression)));
  }
  console.log("        suppression " + seq.join(" → "));
  assert.ok(seq[1] < seq[0] && seq[2] < seq[1] && seq[3] < seq[2]);
  assert.ok(u.soldiers.every((s) => s.statuses.suppression < 60));
});

test("TCCC: без помощи раненый ухудшается и требует CASEVAC; с IFAK/CLS кровопотеря меньше", () => {
  const mk = (aid) => {
    const st = TE.createGameState({ seed: 8, units: isolatedUnits() });
    const s = st.units[0].soldiers.find((x) => !x.isPlatoonMedic);
    inflictWound(s, { severity: "moderate", location: "leg" });
    if (aid) s.requestedCare = aid;
    const trace = [];
    for (let i = 0; i < 5; i++) {
      TE.resolveTurn(st);
      trace.push({ minute: s.tccc.minute, blood: s.tccc.bloodLoss, sev: s.statuses.woundLevel, casevac: s.needsCasevac });
    }
    return { s, trace };
  };
  const none = mk(null);
  const ifak = mk("buddy_aid");
  console.log("        none " + JSON.stringify(none.trace.map((x) => x.blood)));
  console.log("        ifak " + JSON.stringify(ifak.trace.map((x) => x.blood)));
  assert.equal(none.trace[0].minute, 10);
  assert.equal(none.trace[4].minute, 50);
  for (let i = 1; i < none.trace.length; i++) assert.ok(none.trace[i].blood > none.trace[i - 1].blood, "без помощи кровопотеря растёт");
  assert.ok(none.s.needsCasevac, "раненый без помощи требует CASEVAC");
  assert.ok(none.trace[0].casevac);
  assert.ok(ifak.trace[4].blood < none.trace[4].blood * 0.6, "после IFAK кровопотеря существенно меньше");
  assert.ok(ifak.s.statuses.wounds.some((w) => w.ifakApplied));
  assert.ok(ifak.s.tccc.stabilized);
});

test("TCCC: внешняя помощь из модели бойца (applyTcccTreatment) учитывается таймлайном", () => {
  const st = TE.createGameState({ seed: 8, units: isolatedUnits() });
  const s = st.units[0].soldiers.find((x) => !x.isPlatoonMedic);
  inflictWound(s, { severity: "moderate", location: "arm" });
  TE.resolveTurn(st);
  const before = s.tccc.bloodLoss;
  const res = applyTcccTreatment({ medicOrSelf: s, patient: s, actionId: "tourniquet" }) ;
  void res;
  s.statuses.wounds[0].ifakApplied = true;
  TE.resolveTurn(st);
  const delta = s.tccc.bloodLoss - before;
  assert.ok(delta < 0.03, "после наложения IFAK кровопотеря за ход мала: " + delta);
});

test("Обнаружение: скрытный режим цели сокращает дальность обнаружения", () => {
  const detect = (mode) => {
    const far = offsetMeters(ANCHOR, 0, 800);
    const units = [
      { id: "z1", name: "ЗСУ", side: "zsu", position: { ...ANCHOR }, soldiers: squad("zsu", ANCHOR, 31, ["sq2"]) },
      { id: "r1", name: "РФ", side: "rf", position: { lat: far.lat, lon: far.lon }, soldiers: squad("rf", far, 32, ["sq2"]), maneuverMode: mode },
    ];
    const st = TE.createGameState({ seed: 6, units });
    const rep = TE.resolveTurn(st);
    const d = rep.phases.find((p) => p.id === "detection").results.find((x) => x.observerId === "z1" && x.targetId === "r1");
    return d;
  };
  const stealth = detect("stealth");
  const fast = detect("fast");
  console.log("        detect range stealth=" + stealth.detectRangeM + " fast=" + fast.detectRangeM);
  assert.ok(stealth.detectRangeM < fast.detectRangeM);
  assert.equal(stealth.detected, false);
  assert.equal(fast.detected, true);
});

test("Связь: без КП связь считается устойчивой; при удалённом КП — потеря связи фиксируется", () => {
  const st = TE.createGameState({ seed: 1, units: isolatedUnits() });
  TE.resolveTurn(st);
  assert.ok(st.units.every((u) => u.comms.status === "linked"));
  const hqPos = offsetMeters(ANCHOR, 0, -9000);
  const st2 = TE.createGameState({ seed: 1, units: isolatedUnits(), hq: [{ id: "hq_z", side: "zsu", position: { lat: hqPos.lat, lon: hqPos.lon } }] });
  TE.resolveTurn(st2);
  assert.equal(st2.units[0].comms.status, "lost");
  assert.ok(st2.log.some((l) => l.phase === "comms" && /связь/.test(l.text)));
});

test("Сохранение: история ходов, экспорт/импорт JSON, откат и продолжение детерминированы", () => {
  const setup = () => {
    const st = TE.createGameState({ seed: 77, units: contactUnits() });
    TE.setUnitFireTarget(st, "z1", "r1");
    return st;
  };
  const straight = setup();
  for (let i = 0; i < 6; i++) TE.resolveTurn(straight);

  const st = setup();
  const store = SH.createHistoryStore(st, { seed: 77 });
  for (let i = 0; i < 4; i++) {
    const rep = TE.resolveTurn(st);
    SH.recordTurnSnapshot(store, st, rep.summary);
  }
  const json = SH.exportSaveJson(store);
  const loaded = SH.importSaveJson(json);
  assert.deepEqual(SH.listTurns(loaded).map((t) => t.turn), [1, 2, 3, 4, 5]);
  const rewound = SH.rewindToTurn(loaded, 3);
  assert.equal(rewound.turn, 3);
  assert.equal(typeof rewound.rng.next, "function", "ГПСЧ должен восстанавливаться");
  for (let i = 0; i < 4; i++) {
    const rep = TE.resolveTurn(rewound);
    SH.recordTurnSnapshot(loaded, rewound, rep.summary);
  }
  assert.equal(JSON.stringify(rewound), JSON.stringify(straight), "продолжение после отката совпадает с непрерывной партией");
  assert.deepEqual(SH.listTurns(loaded).map((t) => t.turn), [1, 2, 3, 4, 5, 6, 7]);
  const view = SH.rewindToTurn(loaded, 2);
  assert.equal(view.turn, 2);
  assert.equal(SH.listTurns(loaded).length, 7, "просмотр без обрезки не удаляет будущие ходы");
});

test("Точки расширения: персональное укрытие coverBySoldierId снижает попадания, очередь огневой поддержки и хуки", () => {
  const measure = (trench) => {
    let wounds = 0;
    let hits = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const units = contactUnits();
      const cover = {};
      if (trench) for (const s of units[1].soldiers) cover[s.id] = "trench";
      const st = TE.createGameState({ seed, units, coverBySoldierId: cover });
      TE.setUnitFireTarget(st, "z1", "r1");
      for (let i = 0; i < 2; i++) {
        const rep = TE.resolveTurn(st);
        for (const e of rep.engagements) {
          if (e.attackerId === "z1" && e.targetId === "r1") hits += e.hits;
          if (e.attackerId === "r1" && e.targetId === "z1") hits += e.returnHits;
        }
      }
      wounds += st.units[1].soldiers.reduce((a, s) => a + (s.statuses?.wounds?.length ?? 0), 0);
    }
    return { wounds, hits };
  };
  const open = measure(false);
  const trench = measure(true);
  console.log("        RF over 12 seeds: open=" + JSON.stringify(open) + " trench=" + JSON.stringify(trench));
  assert.ok(open.hits > 0, "по открытым бойцам должны быть попадания");
  assert.ok(trench.hits < open.hits, "бойцы в окопе должны получать меньше попаданий");
  assert.ok(trench.wounds < open.wounds, "бойцы в окопе должны получать меньше ранений");

  const st = TE.createGameState({ seed: 5, units: isolatedUnits(), fireSupportQueue: [{ id: "fs1", side: "zsu", targetUnitId: "r1", kind: "mortar" }] });
  const rep0 = TE.resolveTurn(st);
  assert.equal(st.fireSupportQueue.length, 1, "без хука заявка остаётся в очереди");
  assert.equal(rep0.fireSupport.handled, false);
  let called = 0;
  const rep1 = TE.resolveTurn(st, {
    fireSupportHook: (state, ctx) => {
      called += 1;
      assert.equal(ctx.queue.length, 1);
      ctx.log("Огневая поддержка: заявка fs1 выполнена.");
      return { resolvedIds: ["fs1"], events: [{ id: "fs1" }] };
    },
    moraleHook: (state) => { state.units[0].morale = 55; },
  });
  assert.equal(called, 1);
  assert.equal(st.fireSupportQueue.length, 0);
  assert.equal(rep1.fireSupport.resolved, 1);
  assert.equal(st.units[0].morale, 55);
  assert.ok(st.log.some((l) => /fs1 выполнена/.test(l.text)));
  assert.equal(typeof st.morale.zsu, "number");
  const store = SH.createHistoryStore(st, { seed: 5 });
  assert.ok(SH.exportSaveJson(store).includes("fireSupportQueue"));
});


test("Единая модель движения: ETA setUnitRoute и дистанция resolveTurn совпадают с planManeuverRoute (в т.ч. весенняя распутица + contact)", () => {
  const rows = [];
  for (const season of ["summer", "spring", "winter"]) {
    for (const mode of TE.MANEUVER_MODE_IDS) {
      const st = TE.createGameState({ seed: 9, units: isolatedUnits(), season });
      const u = st.units[0];
      const goal = offsetMeters(u.position, 0, 4000);
      const plan = planManeuverRoute(u, goal, mode, { season: TE.soilSeasonFor(season) });
      assert.ok(plan.found);
      const r = TE.setUnitRoute(st, "z1", goal, { maneuverMode: mode });
      assert.ok(r.ok, r.error);
      assert.ok(Math.abs(r.etaMin - plan.etaMinutes) <= 0.1, season + "/" + mode + ": ETA движка " + r.etaMin + " vs план " + plan.etaMinutes);
      const before = { ...u.position };
      TE.resolveTurn(st);
      const moved = distanceMeters(before, u.position);
      const predicted = Math.min(plan.distanceM, plan.effectiveSpeedMps * st.turnDurationMin * 60);
      rows.push(season + "/" + mode + ": план " + predicted.toFixed(1) + " м, ход " + moved.toFixed(1) + " м, ETA " + r.etaMin + "/" + plan.etaMinutes.toFixed(1));
      assert.ok(Math.abs(moved - predicted) < 0.5, season + "/" + mode + ": пройдено " + moved + " м, план предсказывал " + predicted + " м");
      assert.equal(u.lastMove.model, "maneuver_modes");
      assert.ok(Math.abs(u.etaMin - (plan.etaMinutes - st.turnDurationMin)) <= 0.15, "остаток ETA");
    }
  }
  console.log("        " + rows.join("\n        "));
  assert.ok(rows.some((x) => x.startsWith("spring/contact")));
});

test("Единая шкала времени TCCC: минуты в журнале и tcccEvents совпадают с soldier.goldenHourElapsedMin", () => {
  const st = TE.createGameState({ seed: 8, units: isolatedUnits() });
  const s = st.units[0].soldiers.find((x) => !x.isPlatoonMedic && x.billetId === "rifleman") ?? st.units[0].soldiers[1];
  inflictWound(s, { severity: "moderate", location: "leg" });
  let checkedLogs = 0;
  let checkedEvents = 0;
  const trace = [];
  for (let i = 0; i < 8; i++) {
    const rep = TE.resolveTurn(st);
    const golden = s.goldenHourElapsedMin;
    trace.push(golden);
    assert.equal(s.tccc.minute, golden, "зеркало soldier.tccc.minute");
    assert.ok(s.tccc.casualty && s.tccc.casualty.minute === golden, "таймлайн хранится в формате моста");
    for (const e of rep.tcccEvents) {
      if (e.soldierId !== s.id || typeof e.minute !== "number") continue;
      if (e.type === "kia") { assert.ok(e.minute <= golden); continue; }
      assert.equal(e.minute, golden, "tcccEvents." + e.type);
      assert.equal(e.goldenHourElapsedMin, golden);
      checkedEvents += 1;
    }
    for (const l of rep.logEntries) {
      if (l.phase !== "tccc" || !l.text.includes(s.shortName)) continue;
      const m = /с момента ранения (\d+) мин|(\d+) мин с момента ранения/.exec(l.text);
      if (!m) continue;
      const logged = Number(m[1] ?? m[2]);
      if (/^Гибель/.test(l.text)) { assert.ok(logged <= golden); continue; }
      assert.equal(logged, golden, "журнал: " + l.text);
      checkedLogs += 1;
    }
  }
  console.log("        goldenHourElapsedMin по ходам: " + trace.join(", ") + "; сверено записей журнала " + checkedLogs + ", событий " + checkedEvents);
  assert.deepEqual(trace.slice(0, 5), [10, 20, 30, 40, 50]);
  assert.ok(checkedLogs >= 2, "в журнале должны быть записи с минутами");
  assert.ok(checkedEvents >= 5);
});

test("Статическая проверка: без DOM, без Math.random, без запрещённой аббревиатуры", () => {
  const src = readFileSync(new URL("../src/turn_engine.js", import.meta.url), "utf8");
  const testSrc = readFileSync(new URL("./turn_engine.test.mjs", import.meta.url), "utf8");
  assert.ok(!/Math\.random\s*\(/.test(src));
  assert.ok(!/\b(document|window|localStorage)\b/.test(src));
  const forbidden = String.fromCharCode(0x411, 0x420, 0x41e);
  assert.ok(!src.includes(forbidden));
  assert.ok(!testSrc.includes(forbidden));
  assert.ok(!/from\s+["']node:/.test(src), "модуль не должен зависеть от node:* напрямую");
});

console.log("\n" + passed + " passed, " + failed + " failed");
if (failures.length) {
  console.log(failures.join("\n"));
  process.exit(1);
}
