// tests/sandbox_side_tasks.test.mjs — Полигон: независимые задачи сторон (4 сочетания),
// доктринальная победа, отсутствие профиля AO миссии.
import assert from "node:assert/strict";
import * as Q from "../src/quick_battle.js";
import * as V from "../src/victory.js";
import { defaultSandboxPersonnelFactory } from "../src/sandbox_personnel_factory.js";
import { createGameState, resolveTurn } from "../src/turn_engine.js";

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + (e && e.stack || e)); }
}

const SMALL = "custom_ad_hoc_btg";
const COMBOS = [
  ["defense", "attack", "attack_defense"],
  ["attack", "defense", "attack_defense"],
  ["attack", "attack", "attack_attack"],
  ["defense", "defense", "defense_defense"],
];
function setupFor(z, r, extra = {}) {
  return Q.createDefaultSandboxSetup({
    sides: { zsu: { task: { type: z }, structureId: SMALL, control: "ai" }, rf: { task: { type: r }, structureId: SMALL, control: "ai" } },
    ...extra,
  });
}
const build = (setup) => Q.buildSandboxScenario(setup, { personnelFactory: defaultSandboxPersonnelFactory });

test("1. Все 4 сочетания задач принимаются, сохраняются и восстанавливаются; задачи и управление сторон независимы", () => {
  for (const [z, r] of COMBOS) {
    const setup = setupFor(z, r);
    assert.equal(Q.validateSandboxSetup(setup).ok, true, z + "/" + r);
    const back = Q.deserializeSandboxSetup(Q.serializeSandboxSetup(setup));
    assert.equal(back.sides.zsu.task.type, z);
    assert.equal(back.sides.rf.task.type, r);
    const sc = build(back);
    assert.equal(sc.sideTasks.zsu.type, z);
    assert.equal(sc.sideTasks.rf.type, r);
    assert.equal(sc.controllers.zsu, "ai");
  }
  const bad = setupFor("defense", "attack");
  bad.sides.rf.task.type = "retreat";
  assert.equal(Q.validateSandboxSetup(bad).ok, false);
});

test("2. Игрок может выбрать любую сторону: сторона с управлением «человек» становится playerSide", () => {
  for (const human of ["zsu", "rf"]) {
    const other = human === "zsu" ? "rf" : "zsu";
    const sc = build(Q.createDefaultSandboxSetup({ sides: { [human]: { control: "human" }, [other]: { control: "ai" } } }));
    assert.equal(sc.playerSide, human);
  }
});

test("3. Построение по шаблонам развёртывания следует задаче каждой стороны", () => {
  for (const [z, r] of COMBOS) {
    const sc = build(setupFor(z, r));
    assert.equal(sc.deployment.sides.zsu.posture, z === "attack" ? "offense" : "defense");
    assert.equal(sc.deployment.sides.rf.posture, r === "attack" ? "offense" : "defense");
  }
});

test("4. Профиль AO миссии не активен в Полигоне, в том числе на карте Гостомеля", () => {
  for (const [z, r] of COMBOS) {
    const sc = build(setupFor(z, r));
    assert.equal(sc.location.layoutId, "gostomel");
    assert.equal(sc.location.aoProfile ?? null, null, "location.aoProfile");
    assert.equal(sc.doctrineConfig.aoProfile ?? null, null, "doctrineConfig.aoProfile");
    assert.equal(sc.doctrineConfig.keyTerrainZones ?? null, null, "keyTerrainZones");
    assert.equal(sc.sandboxVictory.rules, "doctrinal");
    const st = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
    Q.applySandboxScenarioToState(st, sc);
    const v = V.evaluateSandboxVictory(st);
    assert.equal(v.doctrinal.keyTerrain ?? null, null);
  }
  // Профиль миссии в victory.js сохранён.
  const h = V.buildDoctrineBattleConfig({ aoProfile: "hostomel_5km" });
  assert.equal(h.aoProfile, "hostomel_5km");
  assert.equal(h.keyTerrainZones.length, 3);
});

test("5. Доктрина по сочетанию: прорыв при одной наступающей стороне, встречный бой при att/att и def/def", () => {
  for (const [z, r, combo] of COMBOS) {
    const sc = build(setupFor(z, r));
    assert.equal(sc.sandboxVictory.taskCombo, combo, z + "/" + r);
    if (combo === "attack_defense") {
      assert.equal(sc.doctrineConfig.combatType, "breakthrough");
      assert.equal(sc.doctrineConfig.attackerSide, z === "attack" ? "zsu" : "rf");
    } else {
      assert.equal(sc.doctrineConfig.combatType, "meeting");
    }
  }
});

test("6. Каждое сочетание: 3 хода ИИ против ИИ, доктринальный статус победы без исходов миссии", () => {
  for (const [z, r, combo] of COMBOS) {
    const sc = build(setupFor(z, r));
    const gs = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
    Q.applySandboxScenarioToState(gs, sc);
    const t0 = performance.now();
    for (let t = 1; t <= 3; t++) resolveTurn(gs, { returnFire: true });
    const ms = Math.round(performance.now() - t0);
    const res = gs.sandboxVictoryResult;
    assert.ok(res && ["ongoing", "finished"].includes(res.status), z + "/" + r + " " + JSON.stringify(res));
    const v = V.evaluateSandboxVictory(gs);
    assert.equal(v.rules, "doctrinal");
    assert.equal(v.taskCombo, combo);
    assert.equal(v.doctrinal.keyTerrain ?? null, null);
    assert.equal(String(res.reasonRu || "").includes("Ил-76") || String(v.result?.code || "").startsWith("hostomel_"), false);
    console.log("   " + z + "/" + r + ": " + res.status + " " + (res.winnerSide || "") + " " + (res.reasonRu || "") + " (" + ms + " мс)");
  }
});

test("7. att/att: сторона, удерживающая общий район задачи нужное число ходов без противника, побеждает; def/def: удержание района не завершает бой досрочно", () => {
  const hold = (z, r) => {
    const sc = build(setupFor(z, r));
    const gs = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
    Q.applySandboxScenarioToState(gs, sc);
    const c = gs.sandboxVictory.areas[0];
    const ll = (await0)(c.center);
    for (const u of gs.units) {
      if (u.side === "rf") u.position = { ...ll };
      else u.position = { lat: u.position.lat + 0.3, lon: u.position.lon + 0.3 };
    }
    const out = [];
    for (const t of [2, 3, 4]) { gs.turn = t; out.push(V.evaluateSandboxVictory(gs)); }
    return out;
  };
  const aa = hold("attack", "attack");
  assert.equal(aa[0].status, "in_progress", "один ход удержания");
  const won = aa.find((v) => v.status === "finished");
  assert.ok(won, "удержание района во встречном бою даёт победу");
  assert.equal(won.result.winner, "rf");
  const dd = hold("defense", "defense");
  assert.ok(dd.every((v) => v.status === "in_progress"), "def/def не завершается удержанием района до срока");
});
import { mgrsToLatLon as await0 } from "../src/mgrs.js";

console.log("sandbox_side_tasks: " + passed + " passed, " + failed + " failed");
if (failed) process.exit(1);
