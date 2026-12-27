// tests/victory.test.mjs — доктринальные условия победы в непрерывных координатах MGRS.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import * as V from "../src/victory.js";
import { offsetMeters, describePosition, mgrsToLatLon } from "../src/mgrs.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed += 1; console.log("  PASS:", name); }
  catch (err) { failed += 1; console.error("  FAIL:", name, "\n   ", err && err.stack ? err.stack.split("\n").slice(0, 4).join("\n    ") : err); }
}

const CENTER = "36UUB0129709498";
const at = (e, n) => offsetMeters(CENTER, e, n).mgrs;
const utmOf = (m) => { const p = V.toMetricPoint(m); return { x: p.e, y: p.n }; };
const unit = (id, side, e, n, extra = {}) => ({
  id, side, alive: true, position: at(e, n),
  composition: { personnel: { authorized: 30, current: 30 }, equipment: [{ id: "bmp", count: 3, present: 3 }] },
  ...extra,
});

console.log("=== victory.test ===");

test("MGRS parsing: string, { mgrs }, { lat, lon }, UTM, { easting, northing }, { x, y }", () => {
  const a = V.toMetricPoint(CENTER);
  assert.equal(a.kind, "utm");
  const b = V.toMetricPoint({ mgrs: CENTER });
  assert.ok(Math.abs(a.e - b.e) < 1e-6 && Math.abs(a.n - b.n) < 1e-6);
  const ll = mgrsToLatLon(CENTER);
  const c = V.toMetricPoint({ lat: ll.lat, lon: ll.lon });
  assert.ok(V.metricDistance(a, c) < 1);
  const d = V.toMetricPoint({ zone: a.zone, hemisphere: "N", eastingM: a.e, northingM: a.n });
  assert.ok(V.metricDistance(a, d) < 1e-6);
  const m = V.toMetricPoint({ easting: 100, northing: 200 });
  assert.equal(m.kind, "metric");
  assert.equal(V.metricDistance({ x: 0, y: 0 }, { easting: 300, northing: 400 }), 500);
  const p = at(1000, 0);
  assert.ok(Math.abs(V.metricDistance(CENTER, p) - 1000) < 0.01);
  assert.throws(() => V.toMetricPoint("not-a-position"));
});

test("AO circle 5 km: inside, boundary inclusive, outside; configurable radius and center formats", () => {
  assert.equal(V.AO_RADIUS_M, 5000);
  const ao = V.createAoCircle(CENTER);
  assert.equal(ao.radiusM, 5000);
  assert.equal(V.isInsideAo(at(1000, 1000), ao), true);
  assert.equal(V.isInsideAo(CENTER, ao), true);
  assert.equal(V.isInsideAo({ easting: ao.centerPoint.e + 5000, northing: ao.centerPoint.n }, ao), true);
  assert.equal(V.isInsideAo({ x: ao.centerPoint.e + 3000, y: ao.centerPoint.n + 4000 }, ao), true);
  assert.equal(V.isInsideAo(at(5001, 0), ao), false);
  assert.equal(V.isInsideAo(at(3600, 3600), ao), false);
  assert.ok(Math.abs(V.distanceToAoCenterM(at(0, 2500), ao) - 2500) < 0.01);
  const ll = mgrsToLatLon(CENTER);
  const ao2 = V.createAoCircle({ lat: ll.lat, lon: ll.lon }, 2000);
  assert.equal(ao2.radiusM, 2000);
  assert.equal(V.isInsideAo(at(1999, 0), ao2), true);
  assert.equal(V.isInsideAo(at(2001, 0), ao2), false);
  const ao3 = V.createAoCircle({ easting: 0, northing: 0 }, 5000);
  assert.equal(V.isInsideAo({ x: 4999, y: 0 }, ao3), true);
  assert.equal(V.isInsideAo({ easting: 0, northing: 5001 }, ao3), false);
});

test("Key Terrain circle (MGRS center + radius): membership and distance to zone", () => {
  const z = { id: "kt", shape: "circle", center: at(500, 0), radiusM: 300 };
  assert.equal(V.isPointInZone(at(500, 0), z), true);
  assert.equal(V.isPointInZone(at(800, 0), z), true);
  assert.equal(V.isPointInZone(at(801, 0), z), false);
  assert.equal(V.distanceToZoneM(at(600, 0), z), 0);
  assert.ok(Math.abs(V.distanceToZoneM(at(1000, 0), z) - 200) < 0.01);
  const zm = { center: { x: 0, y: 0 }, radiusM: 100 };
  assert.equal(V.isPointInZone({ easting: 60, northing: 80 }, zm), true);
  assert.equal(V.isPointInZone({ easting: 61, northing: 80 }, zm), false);
});

test("Key Terrain polygon (MGRS vertices): point-in-polygon incl. boundary, distance to zone", () => {
  const poly = { id: "p", polygon: [at(0, 0), at(1000, 0), at(1000, 1000), at(0, 1000)] };
  assert.equal(V.isPointInZone(at(500, 500), poly), true);
  assert.equal(V.isPointInZone(at(0, 500), poly), true);
  assert.equal(V.isPointInZone(at(1000, 1000), poly), true);
  assert.equal(V.isPointInZone(at(1200, 500), poly), false);
  assert.equal(V.isPointInZone(at(-5, -5), poly), false);
  assert.ok(Math.abs(V.distanceToZoneM(at(1300, 500), poly) - 300) < 0.01);
  assert.ok(Math.abs(V.distanceToZoneM(at(1300, 1400), poly) - 500) < 0.01);
  const tri = { vertices: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 0, y: 100 }] };
  assert.equal(V.isPointInZone({ x: 10, y: 10 }, tri), true);
  assert.equal(V.isPointInZone({ x: 60, y: 60 }, tri), false);
  assert.ok(Math.abs(V.distanceToZoneM({ x: 60, y: 60 }, tri) - Math.hypot(10, 10)) < 1e-9);
});

test("Zone control: controlled / contested / empty; destroyed, incapable and suppressed units do not contest", () => {
  const z = { id: "kt", center: at(0, 0), radiusM: 300 };
  assert.equal(V.evaluateZoneControl(z, [unit("a", "zsu", 10, 0)]).controller, "zsu");
  assert.equal(V.evaluateZoneControl(z, [unit("a", "rf", 10, 0)]).controller, "rf");
  const c = V.evaluateZoneControl(z, [unit("a", "zsu", 10, 0), unit("b", "rf", -10, 0)]);
  assert.equal(c.controller, "contested");
  assert.equal(c.status, "contested");
  assert.equal(V.evaluateZoneControl(z, [unit("a", "zsu", 900, 0)]).controller, null);
  assert.equal(V.evaluateZoneControl(z, [unit("a", "zsu", 10, 0, { alive: false }), unit("b", "rf", 0, 0)]).controller, "rf");
  assert.equal(V.evaluateZoneControl(z, [unit("a", "zsu", 10, 0, { moraleState: "incapable" })]).controller, null);
  assert.equal(V.evaluateZoneControl(z, [unit("a", "zsu", 10, 0, { moraleState: "withdrawing" })]).controller, null);
  assert.equal(V.evaluateZoneControl(z, [unit("a", "zsu", 10, 0, { suppression: 45 }), unit("b", "rf", 0, 0)]).controller, "rf");
  const poly = { polygon: [at(-200, -200), at(200, -200), at(200, 200), at(-200, 200)] };
  assert.equal(V.evaluateZoneControl(poly, [{ id: "m", side: "zsu", ...utmOf(CENTER), alive: true }], { frame: CENTER }).controller, "zsu");
  // позиции во всех форматах
  const ll = mgrsToLatLon(at(20, 20));
  assert.equal(V.evaluateZoneControl(z, [{ id: "l", side: "rf", alive: true, lat: ll.lat, lon: ll.lon }]).controller, "rf");
  assert.equal(V.evaluateZoneControl(z, [{ id: "g", side: "rf", alive: true, mgrs: at(20, 20) }]).controller, "rf");
});

test("6 battle types = 3 combat types x 2 transition modes, Russian labels, no hidden bonuses", () => {
  const keys = Object.keys(V.BATTLE_PRESETS);
  assert.equal(keys.length, 6);
  assert.deepEqual(Object.keys(V.COMBAT_TYPES), ["breakthrough", "meeting", "pursuit"]);
  assert.equal(V.COMBAT_TYPES.breakthrough.nameRu, "Прорыв обороны");
  assert.equal(V.COMBAT_TYPES.meeting.nameRu, "Встречный бой");
  assert.equal(V.COMBAT_TYPES.pursuit.nameRu, "Преследование");
  assert.deepEqual(Object.keys(V.TRANSITION_MODES), ["direct_contact", "from_depth"]);
  for (const ct of Object.keys(V.COMBAT_TYPES)) {
    for (const tm of Object.keys(V.TRANSITION_MODES)) {
      const cfg = V.buildDoctrineBattleConfig({ combatType: ct, transitionMode: tm, attackerSide: "rf" });
      assert.equal(cfg.presetId, ct + "__" + tm);
      assert.equal(cfg.hiddenBonuses, false);
      assert.equal(cfg.ao.shape, "circle");
      assert.equal(cfg.aoRadiusM, 5000);
      assert.ok(cfg.objectiveZones.length >= 2);
      for (const z of cfg.objectiveZones) {
        assert.ok(z.shape === "circle" || z.shape === "polygon");
        assert.equal(z.hexes, undefined);
        const nz = V.normalizeZone(z, cfg.ao.centerPoint);
        assert.ok(V.distanceToAoCenterM(z.shape === "circle" ? z.center : z.polygon[0], cfg.ao) <= 5000, "зона внутри AO");
        assert.ok(nz);
      }
      assert.ok(cfg.deploymentZones.rf && cfg.deploymentZones.zsu);
      assert.equal(cfg.needsMarchLine, tm === "from_depth");
      if (ct === "pursuit") assert.ok(cfg.exitZone && cfg.exitZone.isExitZone);
      assert.equal(cfg.maxTurns, V.BATTLE_PRESETS[cfg.presetId].maxTurns);
    }
  }
  assert.equal(V.buildDoctrineBattleConfig({ combatType: "breakthrough", transitionMode: "direct_contact" }).maxTurns, 18);
  assert.equal(V.buildDoctrineBattleConfig({ combatType: "pursuit", transitionMode: "from_depth" }).maxTurns, 16);
  const h = V.buildDoctrineBattleConfig({ aoProfile: "hostomel_5km" });
  assert.equal(h.combatType, "meeting");
  assert.equal(h.keyTerrainZones.length, 3);
  assert.equal(h.aoRadiusM, 5000);
});

function runTurns(state, cfg, from, to) {
  for (let t = from; t <= to; t++) { state.turn = t; V.updateDoctrineState(state, cfg); }
}

test("Start of battle (turn 1, nothing resolved, no losses): honest 0 : 0, no defender advance credit", () => {
  for (const ct of Object.keys(V.COMBAT_TYPES)) {
    const cfg = V.buildDoctrineBattleConfig({ combatType: ct, attackerSide: "rf" });
    const units = [unit("r1", "rf", -3000, 0), unit("z1", "zsu", 2500, 0)];
    const v = V.evaluateDoctrinalVictory({ turn: 1, units }, cfg, units);
    assert.equal(v.score.rf, 0, ct);
    assert.equal(v.score.zsu, 0, ct);
    assert.equal(v.beforeFirstResolution, true);
    assert.equal(v.result, null);
    assert.equal(v.status, "in_progress");
  }
});

test("Hold turns: capture requires holdTurnsRequired consecutive turns; empty zone keeps capturedBy", () => {
  const cfg = V.buildDoctrineBattleConfig({ combatType: "breakthrough", attackerSide: "rf" });
  const z0 = cfg.objectiveZones[0];
  const c = z0.center;
  const init = [unit("r1", "rf", -3000, 0), unit("z1", "zsu", 3000, 1500)];
  const state = { turn: 1, units: [unit("r1", "rf", -3000, 0), { ...unit("z1", "zsu", 0, 0), position: c }], doctrineState: V.createDoctrineState(cfg) };
  // attacker enters zone 1 on turn 2
  state.units = [{ ...unit("r1", "rf", 0, 0), position: c }, unit("z1", "zsu", 3000, 1500)];
  state.turn = 2; V.updateDoctrineState(state, cfg);
  let zh = state.doctrineState.zoneHold[z0.id];
  assert.equal(zh.streak, 1);
  assert.equal(zh.capturedBy, null);
  V.updateDoctrineState(state, cfg); // idempotent within the turn
  assert.equal(state.doctrineState.zoneHold[z0.id].streak, 1);
  state.turn = 3; V.updateDoctrineState(state, cfg);
  zh = state.doctrineState.zoneHold[z0.id];
  assert.equal(zh.streak, 2);
  assert.equal(zh.capturedBy, "rf");
  assert.equal(state.doctrineState.stagesCompleted.rf.immediate, true);
  state.units = [unit("r1", "rf", -3000, 0), unit("z1", "zsu", 3000, 1500)];
  state.turn = 4; V.updateDoctrineState(state, cfg);
  zh = state.doctrineState.zoneHold[z0.id];
  assert.equal(zh.streak, 0);
  assert.equal(zh.capturedBy, "rf");
  const v = V.evaluateDoctrinalVictory(state, cfg, init);
  assert.equal(v.zones.find((z) => z.id === z0.id).controller, "rf");
});

test("Breakthrough: attacker seizes both zones -> ZSU attacker wins at deadline; passive defender holds -> defender wins", () => {
  const cfg = V.buildDoctrineBattleConfig({ combatType: "breakthrough", attackerSide: "zsu", maxTurns: 8 });
  const [imm, sub] = cfg.objectiveZones;
  const init = [unit("z1", "zsu", -3000, 0), unit("z2", "zsu", -3100, 100), unit("r1", "rf", 3500, 2000), unit("r2", "rf", 3600, 2100)];
  const state = { turn: 1, units: clone(init), doctrineState: V.createDoctrineState(cfg) };
  for (let t = 2; t <= 8; t++) {
    state.turn = t;
    state.units = [
      { ...unit("z1", "zsu", 0, 0), position: imm.center },
      { ...unit("z2", "zsu", 0, 0), position: sub.center },
      unit("r1", "rf", 3500, 2000), unit("r2", "rf", 3600, 2100),
    ];
    V.updateDoctrineState(state, cfg);
  }
  const v = V.evaluateDoctrinalVictory(state, cfg, init);
  assert.ok(v.result, "deadline reached");
  assert.equal(v.result.winner, "zsu");
  assert.equal(v.result.code, "doctrine_objectives_seized");
  assert.ok(v.score.zsu > v.score.rf);

  const cfgD = V.buildDoctrineBattleConfig({ combatType: "breakthrough", attackerSide: "rf", maxTurns: 8 });
  const initD = [unit("r1", "rf", -3000, 0), unit("z1", "zsu", 4500, 3000)];
  const stD = { turn: 1, units: clone(initD), doctrineState: V.createDoctrineState(cfgD) };
  runTurns(stD, cfgD, 1, 8);
  stD.turn = 8;
  const vd = V.evaluateDoctrinalVictory(stD, cfgD, initD);
  assert.equal(vd.result.winner, "zsu");
  assert.equal(vd.result.code, "doctrine_defense_held");
});

function clone(o) { return JSON.parse(JSON.stringify(o)); }

test("Meeting engagement: central zones decide; no delay points for defender", () => {
  const cfg = V.buildDoctrineBattleConfig({ combatType: "meeting", attackerSide: "rf", maxTurns: 6 });
  const init = [unit("r1", "rf", -3000, 0), unit("r2", "rf", -3000, 100), unit("r3", "rf", -3000, -100), unit("z1", "zsu", 3000, 0)];
  const st = { turn: 1, units: [], doctrineState: V.createDoctrineState(cfg) };
  for (let t = 1; t <= 6; t++) {
    st.turn = t;
    st.units = cfg.objectiveZones.map((z, i) => ({ ...unit("r" + (i + 1), "rf", 0, 0), position: z.center })).concat([unit("z1", "zsu", 4000, 3000)]);
    V.updateDoctrineState(st, cfg);
  }
  const v = V.evaluateDoctrinalVictory(st, cfg, init);
  assert.equal(v.breakdown.zsu.delayPoints, 0);
  assert.equal(v.result.winner, "rf");

  const cfg2 = V.buildDoctrineBattleConfig({ combatType: "meeting", attackerSide: "zsu", maxTurns: 6 });
  const init2 = [unit("z1", "zsu", -3000, 0), unit("r1", "rf", 3000, 0)];
  const st2 = { turn: 6, units: [unit("z1", "zsu", -3000, 0), unit("r1", "rf", 3000, 0)], doctrineState: V.createDoctrineState(cfg2) };
  st2.doctrineState.lastUpdatedTurn = 5;
  const v2 = V.evaluateDoctrinalVictory(st2, cfg2, init2);
  assert.equal(v2.result.winner, "draw");
  assert.equal(v2.result.code, "doctrine_tactical_draw");
});

test("Pursuit: defenders escaping to exit zone get +15 each; intercept gives doctrine_pursuit_intercept", () => {
  const cfg = V.buildDoctrineBattleConfig({ combatType: "pursuit", attackerSide: "zsu", maxTurns: 6 });
  const exit = cfg.exitZone;
  const inside = exit.polygon[0];
  const init = [unit("z1", "zsu", -3000, 0), unit("r1", "rf", 500, 0), unit("r2", "rf", 500, 50)];
  const st = { turn: 6, units: [unit("z1", "zsu", -3000, 0), { ...unit("r1", "rf", 0, 0), position: exit.polygon[0] }, exitCenterUnit(exit)], doctrineState: null };
  function exitCenterUnit(z) {
    const a = V.toMetricPoint(z.polygon[0]); const b = V.toMetricPoint(z.polygon[2]);
    return { ...unit("r2", "rf", 0, 0), position: { zone: a.zone, hemisphere: a.hemisphere, eastingM: (a.e + b.e) / 2, northingM: (a.n + b.n) / 2 } };
  }
  st.units = [unit("z1", "zsu", -3000, 0), exitCenterUnit(exit), { ...exitCenterUnit(exit), id: "r3" }];
  st.doctrineState = V.createDoctrineState(cfg); st.doctrineState.lastUpdatedTurn = 5;
  const v = V.evaluateDoctrinalVictory(st, cfg, init);
  assert.equal(v.breakdown.rf.pursuitBonus, 30);
  assert.ok(inside);

  const st2 = { turn: 6, units: cfg.objectiveZones.map((z, i) => ({ ...unit("z" + i, "zsu", 0, 0), position: z.shape === "circle" ? z.center : centerOfPoly(z) })).concat([unit("r1", "rf", -4500, 3000)]), doctrineState: V.createDoctrineState(cfg) };
  function centerOfPoly(z) {
    const a = V.toMetricPoint(z.polygon[0]); const b = V.toMetricPoint(z.polygon[2]);
    return { zone: a.zone, hemisphere: a.hemisphere, eastingM: (a.e + b.e) / 2, northingM: (a.n + b.n) / 2 };
  }
  for (let t = 1; t <= 6; t++) { st2.turn = t; V.updateDoctrineState(st2, cfg); }
  st2.turn = 6;
  const v2 = V.evaluateDoctrinalVictory(st2, cfg, [unit("z0", "zsu", 0, 0), unit("z1", "zsu", 0, 0), unit("r1", "rf", 0, 0)]);
  assert.equal(v2.result.winner, "zsu");
  assert.equal(v2.result.code, "doctrine_pursuit_intercept");
});

test("Rout, critical losses (attacker 40%, defender 60%), mutual collapse -> draw; symmetric for sides", () => {
  const cfg = V.buildDoctrineBattleConfig({ combatType: "breakthrough", attackerSide: "rf" });
  const init = [unit("r1", "rf", -3000, 0), unit("z1", "zsu", 2500, 0)];
  const rout = V.evaluateDoctrinalVictory({ turn: 3, units: [unit("r1", "rf", -3000, 0, { alive: false }), unit("z1", "zsu", 2500, 0)] }, cfg, init);
  assert.equal(rout.result.winner, "zsu");
  assert.equal(rout.result.code, "doctrine_attacker_defeated");
  const rout2 = V.evaluateDoctrinalVictory({ turn: 3, units: [unit("r1", "rf", -3000, 0), unit("z1", "zsu", 2500, 0, { alive: false })] }, cfg, init);
  assert.equal(rout2.result.winner, "rf");
  assert.equal(rout2.result.code, "doctrine_defender_defeated");

  const hurt = (u, frac) => ({ ...u, composition: { ...u.composition, personnel: { authorized: 30, current: Math.round(30 * (1 - frac)) } } });
  const a40 = V.evaluateDoctrinalVictory({ turn: 3, units: [hurt(unit("r1", "rf", -3000, 0), 0.4), unit("z1", "zsu", 2500, 0)] }, cfg, init);
  assert.equal(a40.result.code, "doctrine_attacker_lost_offensive_capability");
  assert.equal(a40.result.winner, "zsu");
  const d60 = V.evaluateDoctrinalVictory({ turn: 3, units: [unit("r1", "rf", -3000, 0), hurt(unit("z1", "zsu", 2500, 0), 0.6)] }, cfg, init);
  assert.equal(d60.result.code, "doctrine_defender_lost_stability");
  assert.equal(d60.result.winner, "rf");
  const d50 = V.evaluateDoctrinalVictory({ turn: 3, units: [unit("r1", "rf", -3000, 0), hurt(unit("z1", "zsu", 2500, 0), 0.5)] }, cfg, init);
  assert.equal(d50.result, null);
  const both = V.evaluateDoctrinalVictory({ turn: 3, units: [hurt(unit("r1", "rf", -3000, 0), 0.45), hurt(unit("z1", "zsu", 2500, 0), 0.65)] }, cfg, init);
  assert.equal(both.result.winner, "draw");
  assert.equal(both.result.code, "doctrine_mutual_combat_ineffective");

  const cfgZ = V.buildDoctrineBattleConfig({ combatType: "breakthrough", attackerSide: "zsu" });
  const initZ = [unit("z1", "zsu", -3000, 0), unit("r1", "rf", 2500, 0)];
  const z40 = V.evaluateDoctrinalVictory({ turn: 3, units: [hurt(unit("z1", "zsu", -3000, 0), 0.4), unit("r1", "rf", 2500, 0)] }, cfgZ, initZ);
  assert.equal(z40.result.winner, "rf");
});

test("Counterattack credit and defense suppression credit", () => {
  const cfg = V.buildDoctrineBattleConfig({ combatType: "breakthrough", attackerSide: "rf" });
  const z0 = cfg.objectiveZones[0];
  const init = [unit("r1", "rf", -3000, 0), unit("z1", "zsu", 3000, 2000)];
  const st = { turn: 1, units: [], doctrineState: V.createDoctrineState(cfg) };
  const rfIn = { ...unit("r1", "rf", 0, 0), position: z0.center };
  const zsuIn = { ...unit("z1", "zsu", 0, 0), position: z0.center };
  st.units = [rfIn, unit("z1", "zsu", 3000, 2000)];
  st.turn = 1; V.updateDoctrineState(st, cfg);
  st.turn = 2; V.updateDoctrineState(st, cfg);
  assert.equal(st.doctrineState.zoneHold[z0.id].capturedBy, "rf");
  st.units = [unit("r1", "rf", -3000, 0), zsuIn];
  st.turn = 3; V.updateDoctrineState(st, cfg);
  st.turn = 4; V.updateDoctrineState(st, cfg);
  assert.equal(st.doctrineState.zoneHold[z0.id].capturedBy, "zsu");
  const v = V.evaluateDoctrinalVictory(st, cfg, init);
  assert.equal(v.counterattack.credited, true);
  assert.equal(v.result.code, "doctrine_counterattack_success");
  assert.equal(v.result.winner, "zsu");

  const sup = V.evaluateDoctrinalVictory({ turn: 3, units: [rfIn, { ...zsuIn, suppression: 50 }] }, cfg, init);
  assert.equal(sup.defenseSuppression.credited, true);
  assert.equal(sup.result.code, "doctrine_defense_suppressed");
  assert.equal(sup.result.winner, "rf");
});

test("Hostomel key terrain: RF full control wins; ZSU presence denies; incomplete RF control -> ZSU", () => {
  const cfg = V.buildDoctrineBattleConfig({ aoProfile: "hostomel_5km", attackerSide: "rf" });
  const kt = cfg.keyTerrainZones;
  const pos = (z) => (z.shape === "circle" ? z.center : (() => { const a = V.toMetricPoint(z.polygon[0]); const b = V.toMetricPoint(z.polygon[2]); return { zone: a.zone, hemisphere: a.hemisphere, eastingM: (a.e + b.e) / 2, northingM: (a.n + b.n) / 2 }; })());
  const init = kt.map((z, i) => ({ ...unit("r" + i, "rf", 0, 0), position: pos(z) })).concat([unit("z1", "zsu", -6000, 0)]);
  const full = { turn: cfg.maxTurns, units: clone(init), doctrineState: V.createDoctrineState(cfg) };
  full.doctrineState.lastUpdatedTurn = cfg.maxTurns - 1;
  const vf = V.evaluateDoctrinalVictory(full, cfg, init);
  assert.equal(vf.keyTerrain.rfControlsAll, true);
  assert.equal(vf.result.winner, "rf");
  assert.equal(vf.result.code, "hostomel_rf_key_terrain_full_control");

  const denied = clone(full);
  denied.units.push({ ...unit("z2", "zsu", 0, 0), position: pos(kt[1]) });
  const vd = V.evaluateDoctrinalVictory(denied, cfg, init);
  assert.equal(vd.keyTerrain.zones[1].controller, "contested");
  assert.equal(vd.result.winner, "zsu");
  assert.equal(vd.result.code, "hostomel_zsu_denies_il76");
  assert.equal(vd.breakdown.zsu.keyTerrainBlockPoints, 10);

  const inc = clone(full);
  inc.units = inc.units.filter((u) => u.id !== "r2");
  const vi = V.evaluateDoctrinalVictory(inc, cfg, init);
  assert.equal(vi.result.code, "hostomel_rf_key_terrain_incomplete");
  assert.equal(vi.result.winner, "zsu");

  const destroyed = clone(full);
  destroyed.units.push({ ...unit("z3", "zsu", 0, 0), position: pos(kt[0]), alive: false });
  assert.equal(V.evaluateDoctrinalVictory(destroyed, cfg, init).result.winner, "rf");
});

test("Victory points: itemized breakdown sums exactly to total (0 hidden bonuses)", () => {
  for (const ct of Object.keys(V.COMBAT_TYPES)) {
    for (const tm of Object.keys(V.TRANSITION_MODES)) {
      const cfg = V.buildDoctrineBattleConfig({ combatType: ct, transitionMode: tm, attackerSide: "rf" });
      const z = cfg.objectiveZones[0];
      const init = [unit("r1", "rf", -3000, 0), unit("z1", "zsu", 2500, 0), unit("z2", "zsu", 2600, 0)];
      const st = { turn: 1, units: clone(init), doctrineState: V.createDoctrineState(cfg) };
      for (let t = 1; t <= 5; t++) {
        st.turn = t;
        st.units = [
          { ...unit("r1", "rf", 0, 0), position: z.shape === "circle" ? z.center : z.polygon[0] },
          { ...unit("z1", "zsu", 2500, 0), composition: { personnel: { authorized: 30, current: 24 } } },
          unit("z2", "zsu", 2600, 0),
        ];
        V.updateDoctrineState(st, cfg);
      }
      const vp = V.computeVictoryPoints(st, cfg, init);
      for (const s of ["zsu", "rf"]) {
        const b = vp.breakdown[s];
        const sum = b.items.reduce((n, it) => n + it.points, 0);
        assert.equal(sum, b.total, ct + " " + s);
        assert.equal(b.total, vp[s], ct + " " + s);
        assert.equal(b.hiddenBonuses, false);
      }
      assert.equal(vp.hiddenBonuses, false);
    }
  }
});

test("Battalion rating is separate from VP: 0..100, grade, trust/attachments/supply deltas", () => {
  const cfg = V.buildDoctrineBattleConfig({ combatType: "breakthrough", attackerSide: "rf" });
  const init = [unit("r1", "rf", -3000, 0), unit("z1", "zsu", 2500, 0)];
  const st = { turn: 3, units: clone(init) };
  const rz = V.evaluateBattalionRating(st, "zsu", cfg, init);
  const rr = V.evaluateBattalionRating(st, "rf", cfg, init);
  for (const r of [rz, rr]) {
    assert.ok(r.score >= 0 && r.score <= 100);
    assert.equal(r.score, Math.min(100, r.missionScore + r.casualtyPriceScore + r.casevacScore + r.vehiclePreservationScore));
    assert.ok(["A", "B", "C", "D"].includes(r.grade));
    assert.equal(r.separateFromVictoryPoints, true);
    assert.ok(typeof r.trustDelta === "number" && typeof r.supplyDelta === "equals" || typeof r.supplyDelta === "number");
  }
  assert.equal(rz.casualtyPriceScore, 25);
  const lost = { turn: 3, units: [unit("r1", "rf", -3000, 0), { ...unit("z1", "zsu", 2500, 0), composition: { personnel: { authorized: 30, current: 9 }, equipment: [{ id: "bmp", count: 3, present: 1 }] } }] };
  const rl = V.evaluateBattalionRating(lost, "zsu", cfg, init);
  assert.ok(rl.casualtyPriceScore < 25);
  assert.equal(rl.vehPreservedPct, 33);
  assert.ok(rl.score < rz.score);
});

test("Determinism and invariants: identical inputs -> identical outputs; no Math.random; no forbidden abbreviation", () => {
  const cfg = V.buildDoctrineBattleConfig({ combatType: "pursuit", transitionMode: "from_depth", attackerSide: "zsu" });
  const init = [unit("z1", "zsu", -3000, 0), unit("r1", "rf", 500, 0)];
  const st = { turn: 4, units: clone(init), doctrineState: V.createDoctrineState(cfg) };
  const a = JSON.stringify([V.evaluateDoctrinalVictory(st, cfg, init), V.evaluateBattalionRating(st, "zsu", cfg, init)]);
  const b = JSON.stringify([V.evaluateDoctrinalVictory(clone(st), clone(cfg), clone(init)), V.evaluateBattalionRating(clone(st), "zsu", clone(cfg), clone(init))]);
  assert.equal(a, b);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const forbidden = String.fromCharCode(0x0411, 0x0420, 0x041e);
  for (const f of ["../src/victory.js", "./victory.test.mjs"]) {
    const txt = readFileSync(path.resolve(here, f), "utf8");
    assert.equal(txt.includes("Math." + "random("), false, f);
    assert.equal(txt.toUpperCase().includes(forbidden), false, f);
    assert.equal(/from\s+["']node:/.test(txt) && f.includes("src/"), false, f);
  }
  const src = readFileSync(path.resolve(here, "../src/victory.js"), "utf8");
  assert.equal(/\bhex/i.test(src.replace(/legacy|устар\w*/gi, "")), false, "no hex logic");
});

console.log("\n[victory] Итого: " + passed + "/" + (passed + failed) + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);
