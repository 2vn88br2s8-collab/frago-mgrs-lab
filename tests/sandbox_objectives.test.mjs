// tests/sandbox_objectives.test.mjs — Полигон: цели из развёртывания, доктринальные условия,
// удержание до соприкосновения, формулировки встречного боя и взаимной обороны.
import assert from "node:assert/strict";
import * as Q from "../src/quick_battle.js";
import * as V from "../src/victory.js";
import * as D from "../src/sandbox_deployment.js";
import { defaultSandboxPersonnelFactory } from "../src/sandbox_personnel_factory.js";
import { createGameState } from "../src/turn_engine.js";
import { mgrsToLatLon, distanceMeters } from "../src/mgrs.js";

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + (e && e.stack || e)); }
}
const build = (setup) => Q.buildSandboxScenario(setup, { personnelFactory: defaultSandboxPersonnelFactory });
function setupFor(z, r, structureId = null) {
  const s = Q.createDefaultSandboxSetup({ sides: { zsu: { task: { type: z }, control: "ai" }, rf: { task: { type: r }, control: "ai" } } });
  s.seed = 20220224;
  if (structureId) { s.sides.zsu.structureId = structureId; s.sides.rf.structureId = structureId; }
  return s;
}
function stateOf(sc) {
  const gs = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  Q.applySandboxScenarioToState(gs, sc);
  return gs;
}
const local = (sc, side, pos) => D.toLocal(D.deploymentFrame(sc, side), pos);
const areaCenter = (a) => mgrsToLatLon(a.center);

// Первая линия первого эшелона стороны: минимальная глубина её отрядов первого эшелона.
function firstEchelon(sc, side) {
  const eb = sc.deployment.sides[side].echelonByUnit;
  const us = sc.units.filter((u) => u.side === side && eb[u.id] && eb[u.id].echelon === 1 && eb[u.id].level !== "support");
  const ls = us.map((u) => local(sc, side, u.position));
  return { us, minDepth: Math.min(...ls.map((l) => l.depthM)), maxDepth: Math.max(...ls.map((l) => l.depthM)) };
}

test("1. def/att и att/def: цель наступающего — район обороны обороняющегося, оборона удерживает свой район", () => {
  for (const [z, r] of [["defense", "attack"], ["attack", "defense"]]) {
    const sc = build(setupFor(z, r));
    const def = z === "defense" ? "zsu" : "rf";
    const atk = def === "zsu" ? "rf" : "zsu";
    const a = sc.sideTasks[atk].area, d = sc.sideTasks[def].area;
    assert.equal(a.id, "obj_1", "цель наступающего — единый AO");
    assert.equal(d.id, "def_area_" + def, "цель обороны");
    assert.equal(a.shape, "polygon");
    const fe = firstEchelon(sc, def);
    for (const u of fe.us) assert.ok(V.isPointInZone(u.position, a), "позиция первого эшелона обороны внутри района: " + u.id);
    // Район лежит у обороняющегося, а не на оси: его центр дальше 2 км от оси.
    const axisDist = local(sc, def, areaCenter(a)).depthM;
    assert.ok(axisDist > 2000, "центр района обороны от оси: " + axisDist);
    assert.equal(sc.objectivesBySide[atk].id, a.id);
  }
});

test("2. att/att: цель обеих сторон — круг 600 м на оси; def/def: каждая сторона — свой район", () => {
  const m = build(setupFor("attack", "attack"));
  for (const s of ["zsu", "rf"]) {
    const a = m.sideTasks[s].area;
    assert.equal(a.id, "obj_main");
    assert.equal(a.radiusM, 600);
    assert.ok(distanceMeters(m.location.center, areaCenter(a)) < 5);
  }
  const dd = build(setupFor("defense", "defense"));
  assert.equal(dd.sideTasks.zsu.area.id, "def_area_zsu");
  assert.equal(dd.sideTasks.rf.area.id, "def_area_rf");
  for (const s of ["zsu", "rf"]) for (const u of firstEchelon(dd, s).us) assert.ok(V.isPointInZone(u.position, dd.sideTasks[s].area), s + " " + u.id);
});

test("3. Цель наступающего строится по фактическим ВОП и РОП обороняющегося", () => {
  const sc = build(setupFor("defense", "attack"));
  const a = sc.sideTasks.rf.area;
  const sps = sc.sideTasks.zsu.strongpoints;
  assert.ok(Array.isArray(sps) && sps.some((s) => s.kind === "platoon") && sps.some((s) => s.kind === "company"), "есть ВОП и РОП");
  assert.equal(sc.sideTasks.rf.strongpoints.length, 1, "наступающий видит один район");
  assert.ok(sc.sideTasks.rf.strongpoints.every((x) => x.labelRu === "AO" && x.labelUk === "AO" && !x.kind), "наступающий видит только AO");
  for (const u of firstEchelon(sc, "zsu").us) assert.ok(V.isPointInZone(u.position, a), "позиция обороны внутри цели");
});

test("4. def/att, синтетическое состояние: наступающий на пустой местности у оси (прежний круг 600 м) не побеждает удержанием, и нет правила по номеру хода", () => {
  const gs = stateOf(build(setupFor("defense", "attack")));
  const axis = mgrsToLatLon(gs.sandboxVictory.areas[0].center);
  for (const u of gs.units) if (u.side === "rf") u.position = { ...axis };
  for (let t = 1; t <= 8; t++) {
    gs.turn = t;
    const v = V.evaluateSandboxVictory(gs);
    assert.equal(v.status, "in_progress", "ход " + t + ": " + JSON.stringify(v.result));
    assert.ok(v.progress.length > 0 && v.progress.every((p) => p.holderUnits === 0), "наступающего нет в опорных пунктах обороны, ход " + t);
    assert.equal(v.progress[0].holderUnits, 0, "наступающего нет в районе обороны, ход " + t);
  }
  // Наступающий вошёл в район обороны, но оборона там боеспособна: удержания нет.
  const area = gs.sideTasks.rf.area;
  const c = mgrsToLatLon(area.center);
  for (const u of gs.units) if (u.side === "rf") u.position = { ...c };
  for (let t = 9; t <= 12; t++) {
    gs.turn = t;
    const v = V.evaluateSandboxVictory(gs);
    assert.equal(v.status, "in_progress", "оборона в районе, ход " + t + ": " + JSON.stringify(v.result));
  }
});

test("5. Удержание района, который оборона не защищала, не засчитывается до соприкосновения", () => {
  // Синтетическое состояние: оборона (zsu) стоит в стороне от своего района, наступающий (rf) стоит в районе.
  const gs = stateOf(build(setupFor("defense", "attack")));
  const vops1 = gs.sandboxVictory.strongpointsBySide.zsu.filter((s) => s.kind === "platoon" && s.echelon === 1);
  const rfUnits = gs.units.filter((u) => u.side === "rf");
  const zsuUnits = gs.units.filter((u) => u.side === "zsu");
  vops1.forEach((vop, idx) => { rfUnits[idx].position = { lat: vop.victoryPoint.lat, lon: vop.victoryPoint.lon }; });
  for (const u of zsuUnits) u.position = { lat: u.position.lat + 0.25, lon: u.position.lon + 0.25 };
  gs.initialUnits = JSON.parse(JSON.stringify(gs.units));
  const out = [];
  for (const t of [1, 2, 3, 4, 5]) { gs.turn = t; out.push(V.evaluateSandboxVictory(gs)); }
  for (const v of out) {
    assert.equal(v.status, "in_progress", "без соприкосновения удержание не даёт победы: " + JSON.stringify(v.result));
    assert.ok(v.strongpoints.every((s) => !s.contact && s.streak === 0));
  }
  vops1.forEach((vop, idx) => { zsuUnits[idx].position = { lat: vop.victoryPoint.lat, lon: vop.victoryPoint.lon }; });
  gs.turn = 6;
  V.evaluateSandboxVictory(gs);
  vops1.forEach((vop, idx) => { zsuUnits[idx].position = { lat: vop.victoryPoint.lat + 0.25, lon: vop.victoryPoint.lon + 0.25 }; });
  const after = [];
  for (const t of [7, 8, 9]) { gs.turn = t; after.push(V.evaluateSandboxVictory(gs)); }
  assert.ok(after.some((v) => v.strongpoints.some((s) => s.contact)), "соприкосновение зафиксировано");
  const won = after.find((v) => v.status === "finished");
  assert.ok(won, "после соприкосновения удержание засчитывается");
  assert.equal(won.result.winner, "rf");
  assert.equal(won.result.code, "sandbox_objective_held");
});

test("6. Формулировки: встречный бой и взаимная оборона без «наступающая сторона» и «оборона»", () => {
  for (const [z, r, word] of [["attack", "attack", "Встречный бой"], ["defense", "defense", "Взаимная оборона"]]) {
    const gs = stateOf(build(setupFor(z, r)));
    gs.turn = gs.sandboxVictory.maxTurns;
    const v = V.evaluateSandboxVictory(gs);
    assert.equal(v.status, "finished");
    assert.ok(v.result.reasonRu.startsWith(word), v.result.reasonRu);
    assert.ok(!/наступающ|оборона \(|обороняющ/i.test(v.result.reasonRu), v.result.reasonRu);
  }
});

console.log("sandbox_objectives: " + passed + " passed, " + failed + " failed");
if (failed) process.exit(1);
