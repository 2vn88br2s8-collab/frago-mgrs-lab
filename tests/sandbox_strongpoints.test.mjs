// Тесты опорных пунктов (ВОП/РОП) по фактическим позициям после commitDeployment,
// двухвариантной победы (a)/(b), смешанных шаблонов рот и 3 правок WARNO в sandbox_deployment.js.
import assert from "node:assert/strict";

import {
  createDefaultSandboxSetup,
  buildSandboxScenario,
  applySandboxScenarioToState,
  createDeploymentPhase,
  moveDeploymentUnit,
  setDeploymentTemplate,
  getDeploymentView,
  commitDeployment,
  getEnemyAxisDistanceM,
  setDeploymentLosProvider,
} from "../src/quick_battle.js";
import { buildSandboxScenarioWithPersonnel } from "../src/sandbox_personnel_factory.js";
import { createGameState } from "../src/turn_engine.js";
import { evaluateSandboxVictory, isPointInZone } from "../src/victory.js";
import { distanceMeters, offsetMeters } from "../src/mgrs.js";

setDeploymentLosProvider(() => true);

let passed = 0;
let failed = 0;

function runTest(name, fn) {
  try {
    fn();
    passed++;
    console.log("  PASS:", name);
  } catch (err) {
    failed++;
    console.error("  FAIL:", name);
    console.error("   ", err && err.stack ? err.stack : err);
  }
}

function makeAttackDefenseState(setupOverrides = {}, mutatePhase = null) {
  const setup = createDefaultSandboxSetup({
    sides: {
      zsu: { task: { type: "defense" }, control: "human" },
      rf: { task: { type: "attack" }, control: "ai" },
    },
    ...setupOverrides,
  });
  let sc = buildSandboxScenario(setup);
  let phase = createDeploymentPhase(sc);
  if (mutatePhase) phase = mutatePhase(phase);
  const committed = commitDeployment(phase);
  sc = committed.scenario;
  const gs = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  applySandboxScenarioToState(gs, sc);
  return { sc, gs, setup: committed.setup };
}

console.log("=== sandbox_strongpoints.test.mjs ===");

runTest("1. WARNO fix 1: setDeploymentTemplate updates scenario.deployment templates & echelonByUnit + view & commit", () => {
  const setup = createDefaultSandboxSetup({
    sides: { zsu: { task: { type: "defense" } }, rf: { task: { type: "attack" } } },
  });
  const sc = buildSandboxScenario(setup);
  const phase0 = createDeploymentPhase(sc);
  const view0 = getDeploymentView(phase0, "zsu");
  assert.equal(view0.templates.company, "two_echelons");
  assert.ok(view0.units.some((u) => u.deploymentEchelon === 2), "initially has 2nd echelon units");

  const phase1 = setDeploymentTemplate(setDeploymentTemplate(phase0, "zsu", "battalion", "line"), "zsu", "company", "line");
  const view1 = getDeploymentView(phase1, "zsu");
  assert.equal(view1.templates.battalion, "line");
  assert.equal(view1.templates.company, "line");
  assert.equal(phase1.scenario.deployment.sides.zsu.templates.company, "line");
  assert.equal(phase1.scenario.deployment.sides.zsu.templates.battalion, "line");

  const committed = commitDeployment(phase1);
  assert.equal(committed.scenario.deployment.sides.zsu.templates.company, "line");
  assert.equal(committed.scenario.deployment.sides.zsu.templates.battalion, "line");
  const vops = committed.scenario.strongpointsBySide.zsu.filter((s) => s.kind === "platoon");
  assert.ok(vops.length >= 6);
  assert.ok(vops.every((v) => v.echelon === 1), "all platoon strongpoints are 1st echelon when companies are in line");
});

runTest("2. WARNO fix 2: getDeploymentView exposes no enemy key or enemy-derived values", () => {
  const setup = createDefaultSandboxSetup();
  const sc = buildSandboxScenario(setup);
  const phase = createDeploymentPhase(sc);
  const view = getDeploymentView(phase, "zsu");
  assert.equal("enemy" in view, false, "view must not contain enemy key");
  assert.ok(view.units.every((u) => u.id.startsWith("zsu_")));
  assert.equal(getEnemyAxisDistanceM(phase, "zsu"), 3000);
});

runTest("3. WARNO fix 3: moveDeploymentUnit & setDeploymentTemplate keep original phase immutable (structural sharing)", () => {
  const setup = createDefaultSandboxSetup();
  const sc = buildSandboxScenarioWithPersonnel(setup);
  const phase0 = createDeploymentPhase(sc);
  const u0 = phase0.scenario.units.find((u) => u.side === "zsu");
  const origPos = { lat: u0.position.lat, lon: u0.position.lon };
  const sPos = (s) => (s.position && Number.isFinite(s.position.lat) ? { lat: s.position.lat, lon: s.position.lon } : { lat: s.lat, lon: s.lon });
  const origSoldierPos = sPos(u0.soldiers[0]);

  const target = { lat: origPos.lat + 0.0005, lon: origPos.lon + 0.0005 };
  const mv = moveDeploymentUnit(phase0, "zsu", u0.id, target);
  assert.equal(mv.ok, true);

  const stillU0 = phase0.scenario.units.find((u) => u.id === u0.id);
  assert.deepEqual(stillU0.position, origPos, "original unit position immutable");
  assert.deepEqual(sPos(stillU0.soldiers[0]), origSoldierPos, "original soldier position immutable");
  assert.equal(phase0.manualMoves.zsu[u0.id], undefined, "original manualMoves immutable");

  const movedU = mv.phase.scenario.units.find((u) => u.id === u0.id);
  assert.ok(distanceMeters(movedU.position, target) < 2);
  const otherRf0 = phase0.scenario.units.find((u) => u.side === "rf");
  const otherRf1 = mv.phase.scenario.units.find((u) => u.id === otherRf0.id);
  assert.equal(otherRf0, otherRf1, "unchanged enemy unit is structurally shared");

  const tplPhase = setDeploymentTemplate(phase0, "zsu", "company", "line");
  assert.equal(phase0.scenario.deployment.sides.zsu.templates.company, "two_echelons");
  assert.equal(tplPhase.scenario.deployment.sides.zsu.templates.company, "line");
});

runTest("4. Strongpoints follow actual post-commit positions, including manual moves", () => {
  let movedUnitId = null;
  let movedTo = null;
  const { sc } = makeAttackDefenseState({}, (phase) => {
    const zsuUnits = phase.scenario.units.filter((u) => u.side === "zsu");
    const eb = phase.scenario.deployment.sides.zsu.echelonByUnit;
    const sq = zsuUnits.find((u) => eb[u.id]?.kind === "squad");
    movedUnitId = sq.id;
    const cand = offsetMeters(sq.position, 200, 200);
    const mv = moveDeploymentUnit(phase, "zsu", sq.id, cand);
    assert.equal(mv.ok, true, "manual move inside zone succeeded: " + mv.reasonRu);
    movedTo = mv.check.position;
    return mv.phase;
  });

  const sps = sc.strongpointsBySide.zsu;
  assert.ok(sps.length > 0);
  assert.deepEqual(sc.sideTasks.zsu.strongpoints, sps, "оборона видит свои точные опорные пункты");
  assert.ok(Array.isArray(sc.sideTasks.rf.strongpoints) && sc.sideTasks.rf.strongpoints.every((o) => o.number && !o.unitIds && !o.kind), "наступающий получает только огрублённые объекты");
  assert.deepEqual(sc.sandboxVictory.strongpointsBySide.zsu, sps);

  const vop = sps.find((s) => s.kind === "platoon" && s.unitIds.includes(movedUnitId));
  assert.ok(vop, "found VOP for moved squad");
  assert.ok(isPointInZone(movedTo, vop), "VOP polygon covers manually moved squad position");
  assert.ok(vop.victoryPoint && Number.isFinite(vop.victoryPoint.lat) && typeof vop.victoryPoint.mgrs === "string");
  assert.ok(isPointInZone(vop.victoryPoint, vop), "victoryPoint lies inside VOP");
});

runTest("5. Variant (a) win: capturing ALL first-echelon platoon VOPs (including mixed line + two_echelons companies)", () => {
  const setup0 = createDefaultSandboxSetup({
    sides: { zsu: { task: { type: "defense" } }, rf: { task: { type: "attack" } } },
  });
  const sc0 = buildSandboxScenario(setup0);
  const coIds = [...new Set(sc0.strongpointsBySide.zsu.filter((s) => s.kind === "company").map((s) => s.companyId))];
  assert.ok(coIds.length >= 2, "at least 2 maneuver companies in battalion");

  const { sc, gs } = makeAttackDefenseState({
    deployment: {
      zsu: {
        templates: { battalion: "line", company: "two_echelons", platoon: "line" },
        companyTemplates: { [coIds[0]]: "line", [coIds[1]]: "two_echelons" },
      },
    },
  });

  const vops = sc.strongpointsBySide.zsu.filter((s) => s.kind === "platoon");
  const co0Vops = vops.filter((v) => v.companyId === coIds[0]);
  const co1Vops = vops.filter((v) => v.companyId === coIds[1]);
  assert.ok(co0Vops.every((v) => v.echelon === 1), "line company: ALL platoons are 1st echelon");
  assert.ok(co1Vops.some((v) => v.echelon === 1) && co1Vops.some((v) => v.echelon === 2), "two_echelons company: has both 1st and 2nd echelon platoons");

  const allFirstEch = vops.filter((v) => v.echelon === 1);
  const rfUnits = gs.units.filter((u) => u.side === "rf");
  const zsuUnits = gs.units.filter((u) => u.side === "zsu");

  for (const u of zsuUnits) u.position = { lat: u.position.lat + 0.25, lon: u.position.lon + 0.25 };
  allFirstEch.slice(0, -1).forEach((vop, i) => {
    rfUnits[i].position = { lat: vop.victoryPoint.lat, lon: vop.victoryPoint.lon };
  });
  for (let t = 1; t <= 4; t++) {
    gs.turn = t;
    const res = evaluateSandboxVictory(gs);
    assert.equal(res.status, "in_progress", "partial capture of 1st-echelon VOPs must NOT win at turn " + t);
    assert.ok(Array.isArray(res.strongpoints) && res.strongpoints.length >= vops.length, "per-turn strongpoints status exposed");
  }

  const lastVop = allFirstEch[allFirstEch.length - 1];
  rfUnits[allFirstEch.length - 1].position = { lat: lastVop.victoryPoint.lat, lon: lastVop.victoryPoint.lon };
  let winRes = null;
  for (let t = 5; t <= 8; t++) {
    gs.turn = t;
    const res = evaluateSandboxVictory(gs);
    if (res.status === "finished") { winRes = res; break; }
  }
  assert.ok(winRes, "capturing all 1st-echelon VOPs wins");
  assert.equal(winRes.result.winner, "rf");
  assert.equal(winRes.result.variant, "all_first_echelon_vops");
});

runTest("6. Variant (b) win: capturing ALL VOPs (1st + 2nd echelon) + CP of ANY one company ROP; missing CP does not win", () => {
  const { sc, gs } = makeAttackDefenseState();
  const rops = sc.strongpointsBySide.zsu.filter((s) => s.kind === "company");
  const targetRop = rops.find((r) => r.cpArea) || rops[0];
  assert.ok(targetRop, "company ROP exists");
  const coVops = sc.strongpointsBySide.zsu.filter((s) => s.kind === "platoon" && s.companyId === targetRop.companyId);
  assert.ok(coVops.length >= 2);

  const rfUnits = gs.units.filter((u) => u.side === "rf");
  const zsuUnits = gs.units.filter((u) => u.side === "zsu");
  for (const u of zsuUnits) u.position = { lat: u.position.lat + 0.25, lon: u.position.lon + 0.25 };

  coVops.forEach((vop, i) => {
    rfUnits[i].position = { lat: vop.victoryPoint.lat, lon: vop.victoryPoint.lon };
  });
  if (targetRop.cpArea) {
    for (let t = 1; t <= 4; t++) {
      gs.turn = t;
      const res = evaluateSandboxVictory(gs);
      assert.equal(res.status, "in_progress", "missing company CP must not trigger variant (b) win");
    }
    rfUnits[coVops.length].position = { lat: targetRop.cpArea.victoryPoint.lat, lon: targetRop.cpArea.victoryPoint.lon };
  }

  let winRes = null;
  for (let t = 5; t <= 8; t++) {
    gs.turn = t;
    const res = evaluateSandboxVictory(gs);
    if (res.status === "finished") { winRes = res; break; }
  }
  assert.ok(winRes, "capturing all VOPs + CP of one company ROP wins");
  assert.equal(winRes.result.winner, "rf");
  assert.equal(winRes.result.variant, "company_rop_depth");
  assert.equal(winRes.result.companyId, targetRop.companyId);
});

runTest("7. Strongpoints work with custom bent contactAxis", () => {
  const center = { lat: 50.585, lon: 30.235 };
  const a0 = offsetMeters(center, 0, -4000);
  const a1 = { ...center };
  const a2 = offsetMeters(center, 4000, 0);
  const { sc, gs } = makeAttackDefenseState({ contactAxis: [a0, a1, a2] });
  const sps = sc.strongpointsBySide.zsu;
  const vops = sps.filter((s) => s.kind === "platoon");
  assert.ok(vops.length >= 6);
  for (const vop of vops) {
    assert.ok(isPointInZone(vop.victoryPoint, vop), "VOP victoryPoint inside VOP on bent axis");
  }
  const ev = evaluateSandboxVictory(gs);
  assert.equal(ev.status, "in_progress");
  assert.ok(ev.strongpoints.length >= vops.length);
});

console.log(`\nИтого: ${passed} PASS, ${failed} FAIL`);
if (failed > 0) process.exit(1);
