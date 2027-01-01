// ВОП/РОП и районы задач обновляются сразу при ручном перемещении и смене шаблона, без commit.
import assert from "node:assert/strict";
import {
  createDefaultSandboxSetup,
  buildSandboxScenario,
  createDeploymentPhase,
  moveDeploymentUnit,
  setDeploymentTemplate,
  assignStrongpointObjectives,
  setDeploymentLosProvider,
} from "../src/quick_battle.js";
import { isPointInZone } from "../src/victory.js";
import { offsetMeters } from "../src/mgrs.js";

setDeploymentLosProvider(() => true);

let passed = 0;
let failed = 0;
function runTest(name, fn) {
  try { fn(); passed++; console.log("  PASS:", name); }
  catch (err) { failed++; console.error("  FAIL:", name); console.error("   ", err && err.stack ? err.stack : err); }
}

function phase0() {
  const setup = createDefaultSandboxSetup({
    sides: { zsu: { task: { type: "defense" }, control: "human" }, rf: { task: { type: "attack" }, control: "ai" } },
  });
  return createDeploymentPhase(buildSandboxScenario(setup));
}
const snap = (sc) => JSON.stringify({ sp: sc.strongpointsBySide, st: sc.sideTasks, atk: sc.attackerObjectivesBySide, obj: sc.objectives });

console.log("=== sandbox_strongpoints_live.test.mjs ===");

runTest("1. moveDeploymentUnit сразу перестраивает ВОП под перемещённое отделение, исходная фаза не меняется", () => {
  const p0 = phase0();
  const before = snap(p0.scenario);
  const eb = p0.scenario.deployment.sides.zsu.echelonByUnit;
  const sq = p0.scenario.units.find((u) => u.side === "zsu" && eb[u.id]?.kind === "squad");
  const mv = moveDeploymentUnit(p0, "zsu", sq.id, offsetMeters(sq.position, 200, 200));
  assert.equal(mv.ok, true, mv.reasonRu);
  const sps = mv.phase.scenario.strongpointsBySide.zsu;
  const vop = sps.find((s) => s.kind === "platoon" && s.unitIds.includes(sq.id));
  assert.ok(vop, "ВОП перемещённого отделения найден");
  assert.ok(isPointInZone(mv.check.position, vop), "ВОП покрывает новую позицию без commit");
  assert.deepEqual(mv.phase.scenario.sideTasks.zsu.strongpoints, sps);
  assert.notEqual(snap(mv.phase.scenario), before, "опорные пункты обновились");
  assert.equal(snap(p0.scenario), before, "исходная фаза не изменилась");
});

runTest("2. setDeploymentTemplate сразу перестраивает ВОП/РОП, исходная фаза не меняется", () => {
  const p0 = phase0();
  const before = snap(p0.scenario);
  const tpl = setDeploymentTemplate(p0, "zsu", "company", "line");
  assert.notEqual(snap(tpl.scenario), before, "смена шаблона меняет опорные пункты");
  assert.equal(snap(p0.scenario), before, "исходная фаза не изменилась");
  const ids = new Set(tpl.scenario.units.filter((u) => u.side === "zsu").map((u) => u.id));
  for (const sp of tpl.scenario.strongpointsBySide.zsu) {
    for (const id of sp.unitIds || []) assert.ok(ids.has(id));
  }
});

runTest("3. Повторный вызов assignStrongpointObjectives (как в интерфейсе) идемпотентен", () => {
  const p0 = phase0();
  const eb = p0.scenario.deployment.sides.zsu.echelonByUnit;
  const sq = p0.scenario.units.find((u) => u.side === "zsu" && eb[u.id]?.kind === "squad");
  const mv = moveDeploymentUnit(p0, "zsu", sq.id, offsetMeters(sq.position, 150, 100));
  assert.equal(mv.ok, true, mv.reasonRu);
  const once = snap(mv.phase.scenario);
  assignStrongpointObjectives(mv.phase.scenario);
  assert.equal(snap(mv.phase.scenario), once);
  const tpl = setDeploymentTemplate(p0, "zsu", "company", "line");
  const t1 = snap(tpl.scenario);
  assignStrongpointObjectives(tpl.scenario);
  assignStrongpointObjectives(tpl.scenario);
  assert.equal(snap(tpl.scenario), t1);
});

console.log("sandbox_strongpoints_live: " + passed + " passed, " + failed + " failed");
if (failed) process.exit(1);
