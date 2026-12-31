// tests/sandbox_victory.test.mjs — Полигон: победа по условиям, выбранным до боя.
import assert from "node:assert/strict";
import * as Q from "../src/quick_battle.js";
import { evaluateSandboxVictory } from "../src/victory.js";
import { createSoldier } from "../src/soldier_model.js";
import { createRng } from "../src/rng.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + (e && e.stack || e)); }
}

function createPersonnelGenerator({ seed, side, faction }) {
  const rng = createRng(seed);
  return { generateUnitPersonnel({ unitId, count }) {
    const out = [];
    for (let i = 0; i < count; i++) {
      const s = createSoldier({ side: "zsu", billetId: "rifleman", rng, id: unitId + "_p" + (i + 1) });
      s.side = side; s.faction = faction; out.push(s);
    }
    return out;
  } };
}

function freshState(victoryPatch) {
  const setup = Q.createDefaultSandboxSetup(victoryPatch ? { victory: victoryPatch } : {});
  const sc = Q.buildSandboxScenario(setup, { personnelFactory: createPersonnelGenerator });
  const state = { turn: 1, units: JSON.parse(JSON.stringify(sc.units)), sideProfiles: sc.sideProfiles };
  state.initialUnits = JSON.parse(JSON.stringify(sc.units));
  Q.applySandboxScenarioToState(state, sc);
  return state;
}

function areaCenter(state) {
  return state.sandboxVictory.areas[0];
}

function moveSideTo(state, side, pos) {
  for (const u of state.units) if (u.side === side) u.position = { ...pos };
}
function moveSideAway(state, side) {
  for (const u of state.units) if (u.side === side) u.position = { lat: u.position.lat + 0.2, lon: u.position.lon + 0.2 };
}
function killFraction(state, side, frac) {
  const us = state.units.filter((u) => u.side === side);
  const total = us.reduce((a, u) => a + u.soldiers.length, 0);
  let need = Math.ceil(total * frac);
  for (const u of us) for (const s of u.soldiers) {
    if (need <= 0) return;
    if (s.alive === false) continue;
    s.alive = false;
    need--;
  }
}

test("1. До срока без выполненных условий бой продолжается", () => {
  const st = freshState();
  const v = evaluateSandboxVictory(st);
  assert.equal(v.status, "in_progress");
  assert.equal(v.result, null);
});

test("2. Удержание района: наступающий удерживает район holdTurns ходов подряд — победа", () => {
  const st = freshState({ conditions: [{ id: "atk", side: "rf", type: "hold_area", areaId: "obj_main", holdTurns: 2 }] });
  const c = areaCenter(st);
  const pos = Q && c;
  // центр района задан MGRS; ставим туда отряды rf, zsu уводим
  const { mgrsToLatLon } = await0();
  const ll = mgrsToLatLon(c.center);
  moveSideAway(st, "zsu");
  moveSideTo(st, "rf", ll);
  st.turn = 2;
  let v = evaluateSandboxVictory(st);
  assert.equal(v.status, "in_progress", "одного хода удержания мало");
  st.turn = 3;
  v = evaluateSandboxVictory(st);
  assert.equal(v.status, "finished");
  assert.equal(v.result.winner, "rf");
  void pos;
});

function await0() {
  return mgrsMod;
}
import * as mgrsMod from "../src/mgrs.js";

test("3. Повторная оценка в том же ходу не увеличивает счётчик удержания", () => {
  const st = freshState({ conditions: [{ id: "atk", side: "rf", type: "hold_area", areaId: "obj_main", holdTurns: 2 }] });
  const ll = mgrsMod.mgrsToLatLon(areaCenter(st).center);
  moveSideAway(st, "zsu");
  moveSideTo(st, "rf", ll);
  st.turn = 2;
  evaluateSandboxVictory(st);
  const v = evaluateSandboxVictory(st);
  assert.equal(v.status, "in_progress");
  assert.equal(v.progress[0].streak, 1);
});

test("4. Оборона (untilEnd): к сроку район не у противника — оборона выполнила условие", () => {
  const st = freshState({ maxTurns: 5, conditions: [{ id: "def", side: "zsu", type: "hold_area", areaId: "obj_main", untilEnd: true }] });
  moveSideAway(st, "rf");
  moveSideAway(st, "zsu");
  st.turn = 4;
  assert.equal(evaluateSandboxVictory(st).status, "in_progress");
  st.turn = 5;
  const v = evaluateSandboxVictory(st);
  assert.equal(v.status, "finished");
  assert.equal(v.result.winner, "zsu");
});

test("5. Оборона (untilEnd): противник контролирует район к сроку — оборона не выполнила условие, ничья по сроку", () => {
  const st = freshState({ maxTurns: 5, conditions: [{ id: "def", side: "zsu", type: "hold_area", areaId: "obj_main", untilEnd: true }] });
  const ll = mgrsMod.mgrsToLatLon(areaCenter(st).center);
  moveSideAway(st, "zsu");
  moveSideTo(st, "rf", ll);
  st.turn = 5;
  const v = evaluateSandboxVictory(st);
  assert.equal(v.progress[0].met, false);
  assert.equal(v.result.winner, "draw");
});

test("6. Потери: потери противника выше порога — победа стороны", () => {
  const st = freshState({ conditions: [{ id: "loss", side: "zsu", type: "losses", target: "enemy", maxLossFraction: 0.4 }] });
  killFraction(st, "rf", 0.3);
  st.turn = 2;
  assert.equal(evaluateSandboxVictory(st).status, "in_progress");
  killFraction(st, "rf", 0.2);
  st.turn = 3;
  const v = evaluateSandboxVictory(st);
  assert.equal(v.status, "finished");
  assert.equal(v.result.winner, "zsu");
});

test("7. Выход на рубеж: доля боеспособных отрядов у рубежа не меньше minFraction", () => {
  const setup = Q.createDefaultSandboxSetup({
    lines: [{ id: "line_main", nameRu: "Рубеж", points: [{ alongM: -3000, acrossM: 0 }, { alongM: 3000, acrossM: 0 }] }],
    victory: { conditions: [{ id: "rl", side: "rf", type: "reach_line", lineId: "line_main", minFraction: 0.5 }] },
  });
  const sc = Q.buildSandboxScenario(setup, { personnelFactory: createPersonnelGenerator });
  const st = { turn: 1, units: JSON.parse(JSON.stringify(sc.units)), initialUnits: JSON.parse(JSON.stringify(sc.units)) };
  Q.applySandboxScenarioToState(st, sc);
  assert.equal(evaluateSandboxVictory(st).status, "in_progress", "на старте рубеж не достигнут");
  const line = st.sandboxVictory.lines[0];
  const mid = { lat: (line.points[0].lat + line.points[1].lat) / 2, lon: (line.points[0].lon + line.points[1].lon) / 2 };
  moveSideTo(st, "rf", mid);
  st.turn = 2;
  const v = evaluateSandboxVictory(st);
  assert.equal(v.status, "finished");
  assert.equal(v.result.winner, "rf");
});

test("8. Срок истёк, условия не выполнены — ничья по сроку", () => {
  const st = freshState({ maxTurns: 3, conditions: [{ id: "loss", side: "zsu", type: "losses", target: "enemy", maxLossFraction: 0.4 }] });
  moveSideAway(st, "zsu");
  moveSideAway(st, "rf");
  st.turn = 3;
  const v = evaluateSandboxVictory(st);
  assert.equal(v.status, "finished");
  assert.equal(v.result.code, "sandbox_deadline");
});

console.log(`sandbox_victory: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
