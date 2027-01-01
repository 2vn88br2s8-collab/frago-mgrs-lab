// tests/turn_engine.test.mjs — проверки ядра разрешения хода (Волна A1).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as TE from "../src/turn_engine.js";
import * as SH from "../src/save_history.js";
import { planManeuverRoute, MANEUVER_MODES as MODEL_MODES } from "../src/maneuver_modes.js";
import { enqueueOrder } from "../src/order_queue.js";
import { startDigging, placeMinefield } from "../src/engineering.js";
import { addIstarZone } from "../src/fow_istar.js";
import { addUav, assignUavMission, assignSigintTask } from "../src/istar_tasks.js";
import { addBattery, requestFireMission } from "../src/fire_support.js";
import { addSupplyDepot, addSupplyCarrier, dispatchSupplyRun } from "../src/logistics_economy.js";
import { buildDoctrineBattleConfig } from "../src/victory.js";
import { offsetMeters, distanceMeters } from "../src/mgrs.js";
import { generatePlatoon, inflictWound, applyTcccTreatment } from "../src/soldier_model.js";
import { describePosition } from "../src/mgrs.js";
import { createLocalDatasetTerrainEnv, findLocalDatasetForBbox } from "../src/terrain_dem.js";
import { checkShooterLos } from "../src/squad_combat.js";
import { createRng } from "../src/rng.js";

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

// ------------------------------------------------------------------ Интеграционные тесты Волн B+C

test("Волна B+C: синхронизация MANEUVER_MODES с src/maneuver_modes.js", () => {
  for (const id of TE.MANEUVER_MODE_IDS) {
    assert.equal(TE.MANEUVER_MODES[id].speedMul, MODEL_MODES[id].speedFactor, "speedMul для " + id);
    assert.equal(TE.MANEUVER_MODES[id].fuelMul, MODEL_MODES[id].fuelFactor, "fuelMul для " + id);
    assert.equal(TE.MANEUVER_MODES[id].detectabilityFactor, MODEL_MODES[id].detectabilityFactor, "detectabilityFactor для " + id);
  }
});

test("Волна B+C Фаза 1: связь, РЭБ, блокировка приказов при потере связи и Actual vs Known", () => {
  const hqNear = offsetMeters(ANCHOR, 0, -100);
  const hqFar = offsetMeters(ANCHOR, 0, -12000);
  const st = TE.createGameState({
    seed: 101,
    units: isolatedUnits(),
    hq: [{ id: "hq_z", side: "zsu", position: { lat: hqFar.lat, lon: hqFar.lon } }],
  });
  const rep = TE.resolveTurn(st);
  assert.ok(st.commsNetwork && st.commsNetwork.units.z1, "сеть связи должна сохраняться в state.commsNetwork");
  assert.equal(st.units[0].comms.status, "lost");
  const blocked = TE.setUnitOrder(st, "z1", { tacticalAction: "defend" });
  assert.equal(blocked.ok, false, "при потере связи новый приказ должен блокироваться");
  assert.equal(blocked.blockedByComms, true);
  assert.ok(st.knownState && Array.isArray(st.knownState.units), "knownState (Actual vs Known) должен обновляться");
  assert.ok(rep.commsNetwork && rep.commsNetwork.units >= 2);

  // Проверка ближнего КП с задержкой донесений и доставкой отчёта
  const stOk = TE.createGameState({
    seed: 102,
    units: isolatedUnits(),
    hq: [{ id: "hq_z", side: "zsu", position: { lat: hqNear.lat, lon: hqNear.lon } }],
  });
  TE.resolveTurn(stOk);
  assert.equal(stOk.units[0].comms.status, "linked");
  const kUnit = stOk.knownState.units.find((x) => x.unitId === "z1");
  assert.ok(kUnit && kUnit.known && kUnit.staleTurns === 0, "при устойчивой связи Known совпадает с Actual без задержки");
});

test("Волна B+C Фаза 2: очередь приказов (order_queue), честный ИИ (ai_commander) и SOP (sop_engine)", () => {
  const st = TE.createGameState({ seed: 103, units: isolatedUnits() });
  const enq = enqueueOrder(st.orderQueue, {
    unitId: "z1",
    order: { tacticalAction: "defend", maneuverMode: "stealth" },
    trigger: { type: "on_turn", turn: 2 },
    planned: true,
    labelRu: "Перейти к скрытной обороне на ходе 2",
  }, { state: st });
  assert.equal(enq.ok, true);

  TE.resolveTurn(st); // ход 1 -> 2
  assert.notEqual(st.units[0].tacticalAction, "defend", "приказ на ход 2 не должен сработать на ходе 1");
  assert.ok(Array.isArray(st.sopDecisions) && st.sopDecisions.length >= 2, "SOP решения должны вычисляться");
  // Честный ИИ: скрытый противник на 2500 м не должен получить fireTargetId
  assert.equal(st.units[1].fireTargetId, null, "ИИ не подглядывает в скрытого противника");

  TE.resolveTurn(st); // ход 2 -> 3
  assert.equal(st.units[0].tacticalAction, "defend", "отложенный приказ из order_queue должен выполниться на ходе 2");
  assert.equal(st.units[0].maneuverMode, "stealth");
});

test("Волна B+C Фаза 3: инженерное обеспечение (окапывание, мины) и DEM-высоты", () => {
  const st = TE.createGameState({ seed: 104, units: isolatedUnits() });
  const z1 = st.units[0];
  const digStart = startDigging(st.engineering, { unitId: z1.id, position: z1.position, season: "dry" }, z1);
  assert.equal(digStart.ok, true);
  const minePos = offsetMeters(ANCHOR, 120, 0);
  const mf = placeMinefield(st.engineering, { side: "rf", center: minePos, radiusM: 50, mineType: "ap", density: 0.9 });
  assert.ok(mf && mf.id, "минное поле должно быть создано");

  // Ход 1: z1 окапывается на месте
  TE.resolveTurn(st);
  const fort = st.engineering.fortifications.find((f) => f.unitId === z1.id);
  assert.ok(fort && fort.progress > 0, "прогресс окапывания должен расти за ход");

  // Ход 2: z1 выдвигается через минное поле
  const dest = offsetMeters(ANCHOR, 350, 0);
  TE.setUnitRoute(st, z1.id, [{ lat: dest.lat, lon: dest.lon }], { maneuverMode: "fast" });
  const rep2 = TE.resolveTurn(st);
  assert.ok(Number.isFinite(z1.elevationM), "высота подразделения из Hostomel DEM должна записываться");
  assert.ok(rep2.engineering && rep2.engineering.transits >= 1, "пересечение минного поля должно проверяться в фазе движения");
});

test("Волна B+C Фаза 4: ISTAR-патрули (БпЛА + РТР), FOW + NAI и ghost-трек sensor_fusion", () => {
  const st = TE.createGameState({ seed: 105, units: contactUnits() });
  const r1 = st.units[1];
  addIstarZone(st, { id: "nai_1", side: "zsu", kind: "NAI", name: "Подход восточный", center: r1.position, radiusM: 200 });
  const uav = addUav(st.istarTasks, { id: "uav_z1", side: "zsu", typeId: "dji_mavic_3", position: ANCHOR });
  assignUavMission(st.istarTasks, { uavId: uav.id, zone: { id: "nai_1", side: "zsu", kind: "NAI", name: "Подход восточный", center: r1.position, radiusM: 200 } });
  assignSigintTask(st.istarTasks, { side: "zsu", typeId: "plastun_rp3000", position: ANCHOR });

  const rep1 = TE.resolveTurn(st);
  assert.ok(st.intelViews?.zsu && st.intelViews.zsu.enemyContacts.length >= 1, "fow_istar должен фиксировать обнаруженный контакт");
  assert.ok(rep1.detectionMeta?.sensorFusion?.activeTracks >= 1, "sensor_fusion должен вести активный трек");
  assert.ok(rep1.detectionMeta?.istar?.uavsStepped >= 1, "БпЛА ISTAR должен выполнять шаг патруля");

  // Переносим противника далеко за пределы видимости -> визуальный контакт потерян -> ghost-трек
  const away = offsetMeters(ANCHOR, 4500, 0);
  r1.position = { lat: away.lat, lon: away.lon };
  r1.mgrs = describePosition(away).mgrs;
  const rep2 = TE.resolveTurn(st);
  assert.ok(rep2.detectionMeta?.sensorFusion?.ghostTracks >= 1, "при потере визуала должен формироваться ghost-трек");
});

test("Волна B+C Фаза 5: ОВгП (fire_support) + передача выстрела в КБР (sensor_fusion) + дымы", () => {
  const st = TE.createGameState({ seed: 106, units: isolatedUnits() });
  const btyPos = offsetMeters(ANCHOR, -1500, 0);
  const bty = addBattery(st.fireSupport, { id: "bty_z1", side: "zsu", asset: "mortar_120", position: btyPos });
  const req = requestFireMission(st.fireSupport, {
    batteryId: bty.id,
    side: "zsu",
    target: st.units[1].position,
    ammoType: "smoke",
    salvos: 1,
    observer: { position: ANCHOR },
  }, st.units);
  assert.equal(req.ok, true);
  // Добавляем станцию КБР противника для засечки выстрела
  const cbrPos = offsetMeters(ANCHOR, 2000, 500);
  st.cbrRadars.push({ id: "cbr_rf_1", side: "rf", typeId: "1l219m_zoopark1m", position: cbrPos, active: true });

  let salvos = 0;
  let cbrCount = 0;
  let smokeCount = 0;
  for (let i = 0; i < 4; i++) {
    const rep = TE.resolveTurn(st);
    salvos += (rep.fireSupport.artilleryEvents || []).filter((e) => e.type === "salvo").length;
    cbrCount += (rep.fireSupport.cbrTracks || []).length;
    smokeCount = Math.max(smokeCount, rep.fireSupport.smokeScreens || 0);
  }
  assert.ok(salvos >= 1, "ОВгП должна выполнить залп по заявке");
  assert.ok(smokeCount >= 1, "дымовой залп должен создать дымовую завесу");
  assert.ok(cbrCount >= 1 || st.log.some((l) => l.category === "КБР"), "выстрел артиллерии должен передаваться в КБР sensor_fusion");
});

test("Волна B+C Фаза 6: мораль, строго 1× тик TCCC, снабжение, 5 шкал Unit Entity, Победа и AAR", () => {
  const doctrineConfig = buildDoctrineBattleConfig({ combatType: "breakthrough", transitionMode: "direct_contact", playerSide: "zsu" });
  const st = TE.createGameState({ seed: 107, units: isolatedUnits(), doctrineConfig, turnDurationMin: 10 });
  const z1 = st.units[0];
  const wounded = z1.soldiers.find((x) => !x.isPlatoonMedic);
  inflictWound(wounded, { severity: "moderate", location: "leg" });

  // Снабжение: склад + транспорт + рейс к z1
  const depotPos = offsetMeters(ANCHOR, -300, 0);
  const depot = addSupplyDepot(st.logistics, { id: "dep_z1", side: "zsu", position: depotPos, stocks: { ammo: { "5.45x39": 2000 }, fuelLiters: 500, ifak: 10, cls: 2 } });
  addSupplyCarrier(st.logistics, { id: "car_z1", side: "zsu", type: "truck", position: depotPos });
  dispatchSupplyRun(st.logistics, depot, z1, { ammo: { "5.45x39": 300 }, ifak: 2 });

  const rep1 = TE.resolveTurn(st);
  // Строго 1× тик TCCC за ход!
  assert.equal(wounded.goldenHourElapsedMin, 10, "TCCC должен тикать строго 1× за ход (10 мин)");
  const rep2 = TE.resolveTurn(st);
  assert.equal(wounded.goldenHourElapsedMin, 20, "за 2 хода TCCC должен продвинуться ровно на 20 мин");

  // Мораль, 5 шкал Unit Entity, Победа, AAR
  assert.ok(st.moraleStates && typeof st.moraleStates.z1 === "string", "состояния морали из src/morale.js должны обновляться");
  const ent = st.unitEntities?.z1;
  assert.ok(ent && ent.scales, "5 шкал Unit Entity должны вычисляться");
  for (const k of ["readiness", "controllability", "resilience", "awareness", "signature"]) {
    assert.ok(ent.scales[k] && typeof ent.scales[k].value === "number", "шкала " + k + " должна содержать числовое value");
  }
  assert.ok(st.victory && typeof st.victory.status === "string", "доктринальная победа должна оцениваться");
  assert.ok(st.aar && Array.isArray(st.aar.events) && st.aar.events.length > 0, "журнал причин AAR должен накапливать события");
  assert.ok(rep1.aarEventsCount > 0 && rep2.aarEventsCount >= rep1.aarEventsCount);
});

test("Волна B+C: полный детерминизм и JSON round-trip через src/save_history.js", () => {
  const mkFull = () => {
    const doctrineConfig = buildDoctrineBattleConfig({ combatType: "meeting", transitionMode: "direct_contact", playerSide: "zsu" });
    const hqPos = offsetMeters(ANCHOR, 0, -600);
    const st = TE.createGameState({
      seed: 2026,
      units: contactUnits(),
      hq: [{ id: "hq_z", side: "zsu", position: { lat: hqPos.lat, lon: hqPos.lon } }],
      doctrineConfig,
    });
    TE.setUnitFireTarget(st, "z1", "r1");
    startDigging(st.engineering, { unitId: "z1", position: st.units[0].position }, st.units[0]);
    return st;
  };
  const a = mkFull();
  const b = mkFull();
  for (let i = 0; i < 3; i++) {
    TE.resolveTurn(a);
    TE.resolveTurn(b);
  }
  assert.equal(JSON.stringify(TE.serializeGameState(a)), JSON.stringify(TE.serializeGameState(b)), "одинаковый seed даёт побайтно одинаковое состояние Волн B+C");

  // Round-trip через save_history.js
  const store = SH.createHistoryStore(a, { seed: 2026 });
  const rep = TE.resolveTurn(a);
  SH.recordTurnSnapshot(store, a, rep.summary);
  const loaded = SH.importSaveJson(SH.exportSaveJson(store));
  const rewound = SH.rewindToTurn(loaded, a.turn - 1);
  TE.resolveTurn(rewound);
  assert.equal(JSON.stringify(TE.serializeGameState(rewound)), JSON.stringify(TE.serializeGameState(a)), "откат и продолжение Волн B+C детерминированы");
});

test("Волна B+C Фаза 5: fireIntensity в приказе и общий firedSoldierIds за ход", () => {
  const st = TE.createGameState({ seed: 109, units: contactUnits() });
  const ord = TE.setUnitOrder(st, "z1", { fireTargetId: "r1", fireIntensity: "suppress" });
  assert.equal(ord.ok, true);
  assert.equal(st.units[0].fireIntensity, "suppress", "setUnitOrder должен сохранять fireIntensity");
  const rep = TE.resolveTurn(st);
  assert.ok(rep.engagements.length >= 1, "должен состояться огневой контакт");
  assert.equal(rep.engagements[0].fireIntensity, "suppress", "fireIntensity должен пробрасываться в фазу боя");
  const cleared = TE.setUnitOrder(st, "z1", { fireIntensity: null });
  assert.equal(cleared.ok, true);
  assert.equal(st.units[0].fireIntensity, null);
});

test("Волна B+C WEGO: одновременные подшаги и честная остановка в точке встречного контакта в тумане войны", () => {
  // Изменение требования 2027-01-01: вся игровая математика использует 10 м растр.
  // Прежняя линия ANCHOR → 1400 м на восток пересекает застройку растра, LOS перекрыта, встречный контакт не возникает.
  // Сценарий сдвинут на 500 м к северу, где линия открыта, чтобы по-прежнему проверять остановку в точке контакта.
  const startZ = offsetMeters(ANCHOR, 0, 500);
  const startR = offsetMeters(startZ, 1400, 0);
  const units = [
    { id: "z1", name: "ЗСУ-1", side: "zsu", position: { ...startZ }, soldiers: squad("zsu", startZ, 81, ["sq2"]), maneuverMode: "contact" },
    { id: "r1", name: "РФ-1", side: "rf", position: { lat: startR.lat, lon: startR.lon }, soldiers: squad("rf", startR, 82, ["sq2"]), maneuverMode: "contact" },
  ];
  const st = TE.createGameState({ seed: 301, units, aiEnabled: false });
  // Задаём встречные маршруты через центр (1400 м навстречу друг другу)
  TE.setUnitRoute(st, "z1", [{ lat: startR.lat, lon: startR.lon }], { maneuverMode: "contact" });
  const rRoute = planManeuverRoute(st.units[1], startZ, "contact", { season: "dry" });
  st.units[1].route = { waypoints: [{ lat: startZ.lat, lon: startZ.lon }], maneuverRoute: rRoute, maneuverMode: "contact", waypointsReached: 0, totalM: rRoute.distanceM, remainingM: rRoute.distanceM };

  const rep1 = TE.resolveTurn(st, { subStepMin: 0.5 });
  const z1 = st.units[0];
  const r1 = st.units[1];
  const zMoved = distanceMeters(startZ, z1.position);
  const rMoved = distanceMeters(startR, r1.position);
  const sepAfter1 = distanceMeters(z1.position, r1.position);

  assert.ok(z1.contactHalt && r1.contactHalt, "оба подразделения должны остановиться в точке встречного контакта");
  assert.ok(zMoved > 10 && zMoved < 500, "ЗСУ должна пройти лишь часть 10-минутного маршрута до точки контакта: " + zMoved);
  assert.ok(rMoved > 10 && rMoved < 500, "РФ должна пройти лишь часть 10-минутного маршрута до точки контакта: " + rMoved);
  assert.ok(sepAfter1 > 400 && sepAfter1 < 1200, "подразделения не должны пролетать сквозь друг друга (дистанция " + sepAfter1 + " м)");
  assert.ok(rep1.logEntries.some((l) => l.phase === "movement" && l.category === "встречный бой"), "в журнале фиксируется точка встречного контакта");

  // На следующем ходе оба подразделения остаются в точке контакта (не продолжают старый маршрут)
  const posZ1 = { ...z1.position };
  const posR1 = { ...r1.position };
  TE.resolveTurn(st, { subStepMin: 0.5 });
  assert.ok(distanceMeters(posZ1, z1.position) < 1, "ЗСУ остаётся в точке контакта на следующем ходе");
  assert.ok(distanceMeters(posR1, r1.position) < 1, "РФ остаётся в точке контакта на следующем ходе");
});

test("Десятиметровый растр застройки перекрывает LOS на прежней линии встречного контакта: контакта нет", () => {
  // Исходные позиции сценария встречного контакта: линия от ANCHOR на 1400 м к востоку пересекает застройку.
  const startZ = { ...ANCHOR };
  const startR = offsetMeters(ANCHOR, 1400, 0);
  const units = [
    { id: "z1", name: "ЗСУ-1", side: "zsu", position: { ...startZ }, soldiers: squad("zsu", startZ, 81, ["sq2"]), maneuverMode: "contact" },
    { id: "r1", name: "РФ-1", side: "rf", position: { lat: startR.lat, lon: startR.lon }, soldiers: squad("rf", startR, 82, ["sq2"]), maneuverMode: "contact" },
  ];
  const st = TE.createGameState({ seed: 301, units, aiEnabled: false });
  const dataset = findLocalDatasetForBbox({ latMin: ANCHOR.lat, latMax: ANCHOR.lat, lonMin: ANCHOR.lon, lonMax: ANCHOR.lon });
  const raster = createLocalDatasetTerrainEnv(dataset.id).landCoverRaster;
  assert.equal(raster.resolutionM, 10);

  const assertRasterBlocks = (from, to) => {
    assert.equal(checkShooterLos(from, to, null, null, {}).hasLOS, true, "без растра между этими точками LOS открыта");
    const los = checkShooterLos(from, to, null, null, { landCoverRaster: raster });
    assert.equal(los.hasLOS, false, "10 м растр застройки перекрывает LOS");
    assert.ok(los.blockingPoint);
    assert.equal(los.blockingPoint.obstacleType, "urban", "LOS называет препятствием застройку");
    const traced = raster.sampleSegment(from, to);
    assert.equal(traced.firstHit?.kind, "building");
    assert.ok(Math.abs(los.blockingPoint.distanceM - traced.firstBuiltupHit.distanceM) <= 1, "точка перекрытия совпадает с первой ячейкой застройки растра");
    assert.equal(raster.landCoverAt(traced.firstBuiltupHit.lat, traced.firstBuiltupHit.lon), "building");
  };
  assertRasterBlocks(startZ, startR);

  TE.setUnitRoute(st, "z1", [{ lat: startR.lat, lon: startR.lon }], { maneuverMode: "contact" });
  const rRoute = planManeuverRoute(st.units[1], startZ, "contact", { season: "dry" });
  st.units[1].route = { waypoints: [{ lat: startZ.lat, lon: startZ.lon }], maneuverRoute: rRoute, maneuverMode: "contact", waypointsReached: 0, totalM: rRoute.distanceM, remainingM: rRoute.distanceM };

  const rep = TE.resolveTurn(st, { subStepMin: 0.5 });
  const z1 = st.units[0];
  const r1 = st.units[1];
  assert.ok(!z1.contactHalt && !r1.contactHalt, "подразделения не останавливаются во встречном контакте");
  assert.ok(!z1.contactReaction && !r1.contactReaction, "реакция SOP на контакт не запускается");
  assert.deepEqual(z1.detectedEnemyIds ?? [], []);
  assert.deepEqual(r1.detectedEnemyIds ?? [], []);
  assert.ok(!rep.logEntries.some((l) => l.phase === "movement" && l.category === "встречный бой"), "в журнале нет встречного контакта");
  assert.ok(distanceMeters(startZ, z1.position) > 500 && distanceMeters(startR, r1.position) > 500, "оба подразделения продолжают сближение");

  const detection = rep.phases.find((p) => p.id === "detection");
  assert.equal(detection.results.length, 2);
  for (const d of detection.results) {
    assert.ok(d.distanceM <= d.detectRangeM, "противник находится в пределах дальности обнаружения");
    assert.equal(d.los, false);
    assert.equal(d.detected, false);
  }
  assertRasterBlocks(z1.position, r1.position);
});

test("Волна B+C WEGO: разная реакция SOP в точке контакта (огонь vs prone + постепенная отрывка без мгновенного dug_in)", () => {
  // Изменение требования 2027-01-01: вся игровая математика использует 10 м растр.
  // Прежняя линия ANCHOR → 1400 м на восток пересекает застройку растра, LOS перекрыта, реакция SOP на контакт не запускается.
  // Сценарий сдвинут на 500 м к северу, где линия открыта, чтобы по-прежнему проверять реакцию SOP в точке контакта.
  const startZ = offsetMeters(ANCHOR, 0, 500);
  const startR = offsetMeters(startZ, 1400, 0);
  const units = [
    { id: "z1", name: "ЗСУ-Огонь", side: "zsu", position: { ...startZ }, soldiers: squad("zsu", startZ, 83, ["sq2"]), maneuverMode: "contact", roe: "weapons_free" },
    { id: "r1", name: "РФ-Укрытие", side: "rf", position: { lat: startR.lat, lon: startR.lon }, soldiers: squad("rf", startR, 84, ["sq2"]), maneuverMode: "contact", onContact: "dig_in", roe: "hold_fire" },
  ];
  const st = TE.createGameState({ seed: 302, units, aiEnabled: false });
  TE.setUnitRoute(st, "z1", [{ lat: startR.lat, lon: startR.lon }], { maneuverMode: "contact" });
  const rRoute = planManeuverRoute(st.units[1], startZ, "contact", { season: "dry" });
  st.units[1].route = { waypoints: [{ lat: startZ.lat, lon: startZ.lon }], maneuverRoute: rRoute, maneuverMode: "contact", waypointsReached: 0, totalM: rRoute.distanceM, remainingM: rRoute.distanceM };

  TE.resolveTurn(st, { subStepMin: 0.5 });
  const z1 = st.units[0];
  const r1 = st.units[1];

  // z1 реагирует открытием огня
  assert.ok(z1.contactReaction && z1.contactReaction.holdFire === false);
  assert.equal(z1.fireTargetId, "r1", "ЗСУ с SOP/ROE на открытие огня берёт РФ на прицел в точке контакта");

  // r1 залегает (prone), удерживает огонь, начинает постепенную отрывку, но НЕ получает мгновенного dug_in в 1-й ход!
  assert.ok(r1.contactReaction && r1.contactReaction.holdFire === true && r1.contactReaction.diggingStarted === true);
  assert.equal(r1.stance, "prone", "РФ должна залечь (prone) в точке контакта");
  assert.ok(r1.soldiers.filter((s) => s.statuses?.woundLevel !== "kia").every((s) => s.stance === "prone"), "бойцы РФ переведены в prone");
  assert.equal(r1.holdFire, true, "РФ удерживает огонь по своему SOP");
  assert.equal(r1.dugIn, false, "НЕЛЬЗЯ выдавать мгновенный dug_in в 1-й ход встречного контакта");
  assert.equal(r1.fortificationStage, "none", "в 1-й ход стадия фортификации остаётся none (постепенная отрывка)");
  const fort = st.engineering.fortifications.find((f) => f.unitId === "r1");
  assert.ok(fort && fort.active === true && fort.progress > 0 && fort.progress < 25, "отрывка запущена в src/engineering.js и идёт постепенно");
});

test("Волна B+C Фаза 3: замедление отрывки под огнём и пауза при подавлении >= 70 в turn_engine", () => {
  const runDig = (underFire, sup) => {
    const st = TE.createGameState({ seed: 303, units: isolatedUnits(), aiEnabled: false });
    const z1 = st.units[0];
    z1.underFireThisTurn = underFire;
    z1.suppression = sup;
    for (const s of z1.soldiers) s.statuses.suppression = sup;
    startDigging(st.engineering, { unitId: z1.id, position: z1.position, soilClass: "loam", season: "dry" }, z1);
    TE.resolveTurn(st);
    const f = st.engineering.fortifications.find((x) => x.unitId === z1.id);
    return { progress: f.progress, active: f.active };
  };
  const norm = runDig(false, 0);
  const mod = runDig(true, 35);
  const pin = runDig(true, 75);
  assert.ok(norm.progress > mod.progress && mod.progress > 0, "норма (" + norm.progress + ") > под огнём (" + mod.progress + ") > 0");
  assert.equal(pin.progress, 0, "при подавлении >= 70 прирост отрывки равен 0");
  assert.equal(pin.active, true, "статус digging сохраняется при паузе");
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

// ------------------------------------------------------------------ Связь, доктрина, инициатива и повреждения техники

import { captureEnemyRadio } from "../src/captured_radio.js";
import { createVehicleDamageState } from "../src/vehicle_damage_ballistics.js";

const HQ_FAR = offsetMeters(ANCHOR, 0, -12000);
const HQ_NEAR = offsetMeters(ANCHOR, 0, -300);

function aliveNow(unit) {
  return unit.soldiers.filter((s) => s.alive !== false && s.statuses?.casualtyStatus !== "dead").length;
}

test("Связь и донесения: NOCOMM замораживает unit.knownState, контакты/BDA копятся в офлайн-буфере и выгружаются при восстановлении связи", () => {
  const st = TE.createGameState({
    seed: 5,
    units: contactUnits(),
    aiEnabled: false,
    hq: [{ id: "hq_z", side: "zsu", position: { lat: HQ_FAR.lat, lon: HQ_FAR.lon } }],
  });
  TE.resolveTurn(st);
  const z = st.units[0];
  assert.equal(z.nocomm, true);
  assert.equal(z.nocommReason, "range");
  assert.equal(st.units[1].nocomm, false, "у РФ без КП связь неявная — NOCOMM нет");
  assert.ok(z.knownState && z.knownState.frozen === true);
  const frozenTurn = z.knownState.lastReportTurn;
  const frozenAlive = z.knownState.aliveCount;
  assert.ok(z.offlineIntelBuffer.some((x) => x.kind === "contact" && x.targetId === "r1"), "контакт буферизуется");
  assert.ok(z.offlineIntelBuffer.some((x) => x.kind === "bda"), "BDA буферизуется");
  assert.equal((st.sideIntel?.zsu || []).length, 0, "при NOCOMM донесения не попадают в общую разведку стороны");
  assert.ok((st.sideIntel?.rf || []).length > 0, "сторона со связью получает донесения сразу");

  TE.resolveTurn(st);
  // Потери, понесённые без связи, не попадают в последний доклад.
  z.soldiers[0].alive = false;
  z.soldiers[0].statuses.casualtyStatus = "dead";
  z.morale = 40;
  TE.resolveTurn(st);
  assert.equal(z.knownState.lastReportTurn, frozenTurn, "последний доклад не обновляется при NOCOMM");
  assert.equal(z.knownState.aliveCount, frozenAlive);
  assert.equal(z.knownState.morale, 100);
  assert.ok(aliveNow(z) < frozenAlive, "фактические потери есть, но в докладе не отражены");
  const buffered = z.offlineIntelBuffer.length;
  assert.ok(buffered >= 6);

  st.hq[0].position = { lat: HQ_NEAR.lat, lon: HQ_NEAR.lon };
  const rep = TE.resolveTurn(st);
  assert.equal(z.nocomm, false);
  assert.equal(z.nocommReason, null);
  assert.equal(z.offlineIntelBuffer.length, 0, "буфер выгружен");
  const delivered = (st.sideIntel?.zsu || []).filter((x) => x.delayedReport === true);
  assert.equal(delivered.length, buffered, "все отложенные донесения дошли до разведки стороны");
  assert.equal(z.knownState.frozen, false);
  assert.equal(z.knownState.lastReportTurn, rep.turn);
  assert.equal(z.knownState.aliveCount, aliveNow(z), "после восстановления связи доклад отражает фактическую численность");
  assert.ok(rep.logEntries.some((l) => /офлайн-буфера передано в общую разведку/.test(l.text)), "русская запись о выгрузке буфера");
  assert.ok(rep.commsState && rep.commsState.units.some((x) => x.unitId === "z1" && x.flushed === buffered));
});

test("Связь и РЭБ: NOGNSS при глушении GNSS средствами РЭБ", () => {
  const st = TE.createGameState({ seed: 5, units: isolatedUnits(), aiEnabled: false, ewJammers: [{ id: "j1", typeId: "r340rp_pole21", side: "rf", position: { ...ANCHOR } }] });
  TE.resolveTurn(st);
  assert.equal(st.units[0].nognss, true);
  assert.ok(st.log.some((l) => /NOGNSS/.test(l.text)));
  const clean = TE.createGameState({ seed: 5, units: isolatedUnits(), aiEnabled: false });
  TE.resolveTurn(clean);
  assert.equal(clean.units[0].nognss, false);
  assert.equal(clean.units[0].nocomm, false);
});

test("Связь и разведка: трофейная рация — прослушка пока активна, проверки командира и kill-switch, прекращение после блокировки", () => {
  const run = (model) => {
    const st = TE.createGameState({ seed: 5, units: contactUnits(), aiEnabled: false });
    st.units[0].holdFire = true;
    st.units[1].holdFire = true;
    const enemy = { id: "r9", name: "группа противника", side: "rf", position: { ...ANCHOR }, destroyed: true, radioId: model, networkId: "net_rf" };
    const cs = captureEnemyRadio({ id: "z1", position: { ...ANCHOR } }, enemy, { turn: 0, seed: 3 });
    assert.equal(cs.status, "active");
    if (model === "arahis_rf") st.capturedRadios = [cs];
    else st.units[0].capturedRadio = cs;
    const timeline = [];
    for (let i = 0; i < 12; i++) {
      const rep = TE.resolveTurn(st);
      const cur = model === "arahis_rf" ? st.capturedRadios[0] : st.units[0].capturedRadio;
      timeline.push({ turn: rep.turn, status: cur.status, noResponse: cur.noResponseTurns, killReason: cur.killReason, obs: rep.capturedRadioIntel?.[0]?.observations ?? 0 });
    }
    return { st, timeline };
  };
  const a = run("arahis_rf");
  const t = run("tyt_dmr_rf");
  for (const { st, timeline } of [a, t]) {
    assert.ok(timeline[0].obs > 0, "активная трофейная станция даёт перехват");
    assert.ok(timeline.some((x) => x.noResponse > 0), "командир противника проверяет связь");
    const killed = timeline.find((x) => x.status === "killed");
    assert.ok(killed, "kill-switch / смена ключей срабатывает");
    for (const x of timeline.filter((y) => y.turn >= killed.turn)) assert.equal(x.obs, 0, "после блокировки прослушка прекращается");
    const intel = (st.sideIntel?.zsu || []).filter((x) => x.capturedRadioId);
    assert.equal(intel.length, timeline.filter((x) => x.obs > 0).length);
    assert.ok(intel.every((x) => x.orbatKnown === true));
    assert.ok(st.log.some((l) => l.category === "трофейная связь" && /заблокировал|сменил ключи/.test(l.text)), "русское уведомление о блокировке");
  }
  const killA = a.timeline.find((x) => x.status === "killed");
  const killT = t.timeline.find((x) => x.status === "killed");
  assert.equal(killA.killReason, "remote_kill_switch");
  assert.equal(killT.killReason, "crypto_rekey");
  assert.ok(killA.turn < killT.turn, "«Арахис» блокируется быстрее коммерческой TYT");
});

test("Автозахват трофейной рации: только на занятой позиции, однократно и детерминированно", () => {
  const makeState = (seed, occupied = true) => {
    const pos = { ...ANCHOR };
    const enemyPos = occupied ? { ...pos } : offsetMeters(pos, 100, 0);
    const state = TE.createGameState({ seed, aiEnabled: false, units: [
      { id: "capture_z", name: "Штурмовая группа", side: "zsu", position: pos, soldiers: squad("zsu", pos, 701, ["sq1"]) },
      { id: "capture_r", name: "Командир взвода", side: "rf", position: enemyPos, destroyed: true, networkId: "rf_platoon_net", companyId: "rf_company_1", platoonId: "rf_platoon_1", orbatEchelon: "platoon", radioId: "Harris" },
      { id: "rf_left", name: "Левое отделение", side: "rf", position: offsetMeters(ANCHOR, -800, 0), companyId: "rf_company_1" },
      { id: "rf_right", name: "Правое отделение", side: "rf", position: offsetMeters(ANCHOR, 800, 0), companyId: "rf_company_1" },
    ] });
    const polygon = [offsetMeters(ANCHOR, -300, -300), offsetMeters(ANCHOR, 300, -300), offsetMeters(ANCHOR, 300, 300), offsetMeters(ANCHOR, -300, 300)];
    state.deployment = { sides: { rf: { zone: { axisBearingDeg: 0 } } } };
    state.defensiveAreas = { rf: { id: "def_area_rf", polygon, centre: ANCHOR } };
    state.sideTasks = { rf: { strongpoints: [{
      id: "rop_rf_company_1", kind: "company", nameRu: "РОП 1-й роты", companyId: "rf_company_1",
      unitIds: ["capture_r", "rf_left", "rf_right"], polygon, centre: ANCHOR,
      cpArea: { id: "cp_rf_company_1", polygon, centre: ANCHOR },
    }] } };
    return state;
  };
  let successSeed = null;
  for (let seed = 1; seed < 100; seed++) {
    const seedBase = `${seed}|radio-occupation|1|capture_r|capture_z`;
    if (createRng(`${seedBase}|radio`).next() < 0.5 && createRng(`${seedBase}|commander-map`).next() < 0.5) { successSeed = seed; break; }
  }
  assert.notEqual(successSeed, null);
  const occupied = makeState(successSeed);
  const first = TE.resolveTurn(occupied);
  assert.equal(occupied.units[0].capturedRadio?.length, 1, "успешный бросок сохраняет станцию у занявшего позицию отряда");
  assert.equal(occupied.units[0].capturedRadio[0].sourceUnitId, "capture_r");
  assert.equal(occupied.units[0].capturedRadio[0].capturedCommanderEchelon, "platoon");
  const capture = first.phases.find((phase) => phase.id === "combat").results.radioCaptures[0];
  assert.equal(capture.radioCaptured, true);
  assert.equal(capture.mapCaptured, true, "отдельный успешный бросок захватывает карту");
  assert.equal(occupied.units[0].capturedMaps[0].zones[0].labelRu, "РОП 1-й роты");
  assert.equal(occupied.units[0].capturedMaps[0].zones[1].labelRu, "КСП роты");
  assert.deepEqual(occupied.units[0].capturedMaps[0].markers.map((marker) => marker.labelRu), ["Соседнее отделение слева", "Соседнее отделение справа"]);
  const companyMap = makeState(successSeed);
  companyMap.units.find((unit) => unit.id === "capture_r").orbatEchelon = "company";
  TE.resolveTurn(companyMap);
  assert.equal(companyMap.units[0].capturedMaps[0].scopeEchelon, "battalion");
  assert.equal(companyMap.units[0].capturedMaps[0].zones[0].kind, "battalion_area");
  assert.equal(companyMap.units[0].capturedMaps[0].zones.some((zone) => zone.kind === "rop"), true);
  const battalionMap = makeState(successSeed);
  battalionMap.units.find((unit) => unit.id === "capture_r").orbatEchelon = "battalion";
  TE.resolveTurn(battalionMap);
  assert.equal(battalionMap.units[0].capturedMaps[0].zones[0].kind, "battalion_area");
  TE.resolveTurn(occupied);
  assert.equal(occupied.units[0].capturedRadio.length, 1, "повторный ход не дублирует захват");
  const notOccupied = makeState(successSeed, false);
  TE.resolveTurn(notOccupied);
  assert.equal(notOccupied.units[0].capturedRadio, undefined, "рядом, но вне позиции противника, захвата нет");
  let mapOnlySeed = null;
  for (let seed = 1; seed < 100; seed++) {
    const seedBase = `${seed}|radio-occupation|1|capture_r|capture_z`;
    if (createRng(`${seedBase}|radio`).next() >= 0.5 && createRng(`${seedBase}|commander-map`).next() < 0.5) { mapOnlySeed = seed; break; }
  }
  assert.notEqual(mapOnlySeed, null);
  const mapOnly = makeState(mapOnlySeed);
  const mapOnlyReport = TE.resolveTurn(mapOnly);
  assert.equal(mapOnly.units[0].capturedRadio, undefined, "неудачный радиобросок не отменяет независимый бросок карты");
  assert.equal(mapOnly.units[0].capturedMaps.length, 1);
  assert.equal(mapOnlyReport.phases.find((phase) => phase.id === "combat").results.radioCaptures[0].radioCaptured, false);
  assert.equal(mapOnlyReport.phases.find((phase) => phase.id === "combat").results.radioCaptures[0].mapCaptured, true);
});

test("Инициатива OODA: быстрее реагирующее подразделение открывает огонь первым", () => {
  const st = TE.createGameState({ seed: 17, units: contactUnits(), aiEnabled: false });
  st.useOodaInitiative = true;
  st.units[1].oodaCtx = { baseOodaSec: 4 };
  TE.setUnitFireTarget(st, "z1", "r1");
  const rep = TE.resolveTurn(st);
  const e = rep.engagements.find((x) => x.ooda);
  assert.ok(e, "результат столкновения содержит ooda");
  assert.equal(e.ooda.firstShooterId, "r1");
  assert.ok(e.ooda.advantageSec > 0);
  assert.equal(e.firstShooterId, "r1");
  assert.ok(rep.logEntries.some((l) => /Инициатива по циклу OODA: 1-я группа \(РФ\) реагирует быстрее/.test(l.text) && /открывает огонь первым/.test(l.text)));

  const base = TE.createGameState({ seed: 17, units: contactUnits(), aiEnabled: false });
  TE.setUnitFireTarget(base, "z1", "r1");
  const rb = TE.resolveTurn(base);
  assert.ok(rb.engagements.length >= 1);
  assert.ok(rb.engagements.every((x) => x.ooda === undefined), "без запроса OODA поведение прежнее");
});

test("Доктрина и ROE: weapons_hold блокирует самостоятельный огонь без прямого приказа", () => {
  const st = TE.createGameState({ seed: 17, units: contactUnits(), aiEnabled: false });
  st.units[0].doctrine = { roe: "weapons_hold" };
  st.units[1].doctrine = { roe: "weapons_hold" };
  const rep = TE.resolveTurn(st);
  assert.equal(rep.engagements.length, 0, "ЗСУ с weapons_hold не открывает огонь самостоятельно");
  assert.ok(rep.phases[4].results.roeHolds.some((x) => x.unitId === "z1" && x.roeMode === "weapons_hold"));
  assert.ok(rep.logEntries.some((l) => l.category === "ROE" && /weapons_hold|прямой приказ/.test(l.text)));
  assert.equal(TE.setUnitFireTarget(st, "z1", "r1").ok, true);
  let fired = false;
  for (let i = 0; i < 3 && !fired; i++) {
    const r = TE.resolveTurn(st);
    fired = r.engagements.some((x) => x.attackerId === "z1" && x.shots > 0);
  }
  assert.ok(fired, "по прямому приказу огонь разрешён");
});

test("Доктрина и радиомолчание: EMCON даёт NOCOMM с причиной emcon и автоматически снимается под огнём", () => {
  const st = TE.createGameState({ seed: 17, units: contactUnits(), aiEnabled: false });
  st.doctrines = { zsu: { emcon: { radio: false } } };
  const rep = TE.resolveTurn(st);
  const z = st.units[0];
  const cs = rep.commsState.units.find((x) => x.unitId === "z1");
  assert.equal(cs.nocomm, true);
  assert.equal(cs.nocommReason, "emcon");
  assert.equal(st.units[1].nocomm, false, "у РФ EMCON не задан");
  assert.ok(rep.engagements.length >= 1, "огневой контакт состоялся");
  assert.equal(z.underFireThisTurn, true);
  assert.equal(z.emconState.emconBroken, true, "EMCON снят под огнём");
  assert.equal(z.emconState.radioActive, true);
  assert.ok(st.log.some((l) => l.category === "EMCON" && /Авто-снятие EMCON под огнём/.test(l.text)));
  const rep2 = TE.resolveTurn(st);
  const cs2 = rep2.commsState.units.find((x) => x.unitId === "z1");
  assert.equal(cs2.nocomm, false, "после снятия EMCON связь снова есть");

  // Без огневого контакта радиомолчание сохраняется.
  const quiet = TE.createGameState({ seed: 17, units: isolatedUnits(), aiEnabled: false });
  quiet.doctrines = { zsu: { emcon: { radio: false } } };
  TE.resolveTurn(quiet);
  TE.resolveTurn(quiet);
  assert.equal(quiet.units[0].nocomm, true);
  assert.equal(quiet.units[0].nocommReason, "emcon");
});

test("Повреждения и пожар техники: вторичный пожар техники шагает каждый ход детерминированно с русским журналом", () => {
  const mk = () => {
    const st = TE.createGameState({ seed: 17, units: isolatedUnits(), aiEnabled: false });
    st.units[0].damageState = createVehicleDamageState({ id: "bmp1", name: "БМП-1", hullHp: 60, fire: { active: true, intensity: 60 } });
    st.units[1].vehicle = { name: "БТР", firefighting: false, damageState: createVehicleDamageState({ id: "btr", name: "БТР", hullHp: 80, fire: { active: true, intensity: 50 } }) };
    return st;
  };
  const a = mk();
  const b = mk();
  const hull0 = a.units[0].damageState.hullHp;
  for (let i = 0; i < 3; i++) {
    const ra = TE.resolveTurn(a);
    TE.resolveTurn(b);
    const vf = ra.phases[4].results.vehicleFires;
    assert.equal(vf.length, 2, "обе горящие машины (unit.damageState и unit.vehicle.damageState) шагают");
    assert.equal(a.units[0].damageState.fire.turnsBurning, i + 1);
  }
  assert.ok(a.units[0].damageState.hullHp < hull0, "пожар наносит урон корпусу");
  assert.equal(JSON.stringify(TE.serializeGameState(a)), JSON.stringify(TE.serializeGameState(b)), "детерминизм пожара");
  assert.ok(a.log.some((l) => l.category === "пожар техники" && /горит/.test(l.text)));
  JSON.parse(JSON.stringify(TE.serializeGameState(a)));

  // Уничтожение пожаром.
  const d = TE.createGameState({ seed: 3, units: isolatedUnits(), aiEnabled: false });
  d.units[0].damageState = createVehicleDamageState({ id: "bmp2", name: "БМП-2", hullHp: 4, fire: { active: true, intensity: 95 } });
  d.units[0].firefighting = false;
  for (let i = 0; i < 3 && !d.units[0].vehicleLost; i++) TE.resolveTurn(d);
  assert.equal(d.units[0].damageState.destroyed, true);
  assert.equal(d.units[0].vehicleLost, true);
  assert.ok(d.units[0].soldiers.some((s) => s && s.alive !== false && s.dead !== true && s.statuses?.casualtyStatus !== "dead" && s.statuses?.consciousness !== "dead"));
  assert.notEqual(d.units[0].destroyed, true);
  {
    const aliveOrder = TE.setUnitOrder(d, d.units[0].id, { tacticalAction: "defend" });
    assert.equal(aliveOrder.ok, true, "отделение с живой пехотой остаётся боеспособным: " + aliveOrder.error);
  }
  assert.ok(d.log.some((l) => /уничтожена пожаром/.test(l.text)));
});

test("Пожар техники: подразделение только из экипажа небоеспособно после уничтожения машины", () => {
  const units = isolatedUnits();
  units[0].vehicleProfileId = "bmp2";
  units[0].soldiers = units[0].soldiers.filter((s) => ["driver_mechanic", "gunner_operator", "vehicle_commander_bmp", "vehicle_commander_btr", "btr_driver"].includes(s.billetId));
  assert.ok(units[0].soldiers.length > 0, "есть экипаж");
  const d = TE.createGameState({ seed: 3, units, aiEnabled: false });
  d.units[0].damageState = createVehicleDamageState({ id: "bmp2", name: "БМП-2", hullHp: 4, fire: { active: true, intensity: 95 } });
  d.units[0].firefighting = false;
  for (let i = 0; i < 3 && !d.units[0].vehicleLost; i++) TE.resolveTurn(d);
  assert.equal(d.units[0].damageState.destroyed, true);
  assert.equal(d.units[0].vehicleLost, true);
  const order = TE.setUnitOrder(d, d.units[0].id, { tacticalAction: "defend" });
  assert.equal(order.ok, false, "подразделение только из экипажа не принимает приказы после потери машины");
  assert.match(String(order.error), /небоеспособно/);
});


test("Сериализация: JSON round-trip состояния с интеграционными полями", () => {
  const st = TE.createGameState({ seed: 9, units: contactUnits(), aiEnabled: false, hq: [{ id: "hq_z", side: "zsu", position: { lat: HQ_FAR.lat, lon: HQ_FAR.lon } }] });
  st.doctrines = { rf: { roe: "weapons_tight" } };
  TE.resolveTurn(st);
  const json = JSON.stringify(TE.serializeGameState(st));
  const back = JSON.parse(json);
  assert.equal(JSON.stringify(back.units[0].knownState), JSON.stringify(st.units[0].knownState));
  assert.equal(JSON.stringify(back.units[0].offlineIntelBuffer), JSON.stringify(st.units[0].offlineIntelBuffer));
  const rep = TE.resolveTurn(back);
  assert.ok(rep.turn >= 2);
});

console.log("\n" + passed + " passed, " + failed + " failed");
if (failures.length) {
  console.log(failures.join("\n"));
  process.exit(1);
}
