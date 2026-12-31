// Огрублённые цели наступающего: нет утечки точных ВОП/РОП.
import assert from "node:assert/strict";
import {
  createDefaultSandboxSetup,
  buildSandboxScenario,
  applySandboxScenarioToState,
  createDeploymentPhase,
  commitDeployment,
  getDeploymentView,
  getAttackerObjectives,
} from "../src/quick_battle.js";
import { evaluateSandboxVictory, getVictoryStatusForSide, getSideSaveView, isPointInZone } from "../src/victory.js";
import { createGameState } from "../src/turn_engine.js";
import { latLonToUtm, utmZoneFor } from "../src/mgrs.js";

let passed = 0, failed = 0;
function runTest(name, fn) {
  try { fn(); passed++; console.log("  PASS:", name); }
  catch (err) { failed++; console.error("  FAIL:", name); console.error(err && err.stack ? err.stack : err); }
}

function buildAD() {
  const setup = createDefaultSandboxSetup({
    sides: { zsu: { task: { type: "defense" }, control: "human" }, rf: { task: { type: "attack" }, control: "ai" } },
  });
  const sc = commitDeployment(createDeploymentPhase(buildSandboxScenario(setup))).scenario;
  const gs = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  applySandboxScenarioToState(gs, sc);
  return { sc, gs, atk: "rf", def: "zsu" };
}

function walk(value, visit, seen = new Set()) {
  if (!value || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  visit(value);
  if (Array.isArray(value)) { for (const v of value) walk(v, visit, seen); return; }
  for (const v of Object.values(value)) walk(v, visit, seen);
}

function coordKey(p) {
  if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) return null;
  return p.lat.toFixed(6) + "," + p.lon.toFixed(6);
}

function collectExactKeys(sps) {
  const keys = new Set();
  for (const sp of sps) {
    for (const p of sp.polygon || []) { const k = coordKey(p); if (k) keys.add(k); }
    for (const p of sp.cpArea?.polygon || []) { const k = coordKey(p); if (k) keys.add(k); }
  }
  return keys;
}

function assertNoLeak(view, exact, defenderIds, label) {
  const exactKeys = collectExactKeys(exact);
  const hits = [];
  walk(view, (node) => {
    if (Array.isArray(node.polygon)) {
      const same = node.polygon.length >= 3 && node.polygon.every((p) => exactKeys.has(coordKey(p)));
      if (same) hits.push("exact polygon");
    }
    if (typeof node.id === "string" && defenderIds.has(node.id)) hits.push("defender unit id " + node.id);
    if (typeof node.unitId === "string" && defenderIds.has(node.unitId)) hits.push("defender unitId");
    if (Array.isArray(node.unitIds) && node.unitIds.some((id) => defenderIds.has(id))) hits.push("defender unitIds");
    if ("cpArea" in node) hits.push("cpArea");
    if (node.kind === "company_cp") hits.push("CP");
    if (node.ownerSide && node.echelon !== undefined && (node.kind === "platoon" || node.kind === "company")) hits.push("defender echelon");
  });
  assert.equal(hits.length, 0, label + " leaks: " + hits.join("; "));
}

function onGrid(p, step = 500) {
  const z = utmZoneFor(p.lat, p.lon);
  const u = latLonToUtm(p.lat, p.lon, { forceZone: z });
  const near = (v) => Math.abs(v - Math.round(v / step) * step) < 1.5;
  return near(u.eastingM) && near(u.northingM);
}

console.log("=== sandbox_attacker_objectives.test.mjs ===");

runTest("1. Attacker views contain only coarse numbered objectives", () => {
  const { sc, gs, atk, def } = buildAD();
  const exact = sc.strongpointsBySide[def];
  assert.ok(exact.some((s) => s.kind === "platoon") && exact.some((s) => s.kind === "company"));
  const coarse = getAttackerObjectives(sc, atk);
  assert.ok(coarse.length >= 2, "first-echelon line plus company objectives");
  coarse.forEach((o, i) => {
    assert.deepEqual(Object.keys(o).sort(), ["centre", "id", "labelRu", "labelUk", "number", "polygon", "radiusM"].sort());
    assert.equal(o.number, i + 1);
    assert.equal(o.labelRu, "Объект " + o.number);
    assert.equal(o.labelUk, "Об'єкт " + o.number);
    assert.equal(o.polygon.length, 4);
    for (const p of o.polygon) assert.ok(onGrid(p), "corner snapped to 500 m grid");
  });
  const first = exact.filter((s) => s.kind === "platoon" && s.echelon === 1);
  for (const sp of first) for (const p of sp.polygon) assert.ok(isPointInZone(p, coarse[0]), "first-line VOP inside Объект 1");
  const companies = exact.filter((s) => s.kind === "company").slice().sort((a, b) => String(a.companyId).localeCompare(String(b.companyId)));
  companies.forEach((rop, i) => {
    const area = coarse[i + 1];
    for (const p of rop.polygon) assert.ok(isPointInZone(p, area), "ROP inside its coarse object");
    if (rop.cpArea) for (const p of rop.cpArea.polygon) assert.ok(isPointInZone(p, area), "CP inside company coarse object");
  });

  const defenderIds = new Set(sc.units.filter((u) => u.side === def).map((u) => u.id));
  for (const sp of exact) {
    if (sp.unitId) defenderIds.add(sp.unitId);
    for (const id of sp.unitIds || []) defenderIds.add(id);
  }
  const phase = createDeploymentPhase(sc);
  const views = {
    objectives: coarse,
    sideTasks: sc.sideTasks[atk],
    deployment: getDeploymentView(phase, atk),
    victory: getVictoryStatusForSide(gs, atk),
    save: getSideSaveView(gs, atk),
  };
  for (const [name, view] of Object.entries(views)) assertNoLeak(view, exact, defenderIds, name);
  assert.equal(getAttackerObjectives(sc, def).length, 0);
});

runTest("2. Defender still sees own exact strongpoints; scoring still uses exact polygons", () => {
  const { sc, gs, def } = buildAD();
  const exact = sc.sideTasks[def].strongpoints;
  assert.ok(exact.some((s) => s.kind === "platoon" && Array.isArray(s.unitIds)));
  assert.deepEqual(exact, sc.strongpointsBySide[def]);
  const ev = evaluateSandboxVictory(gs);
  assert.ok(Array.isArray(ev.strongpoints) && ev.strongpoints.length >= exact.length);
  const defStatus = getVictoryStatusForSide(gs, def);
  assert.ok(Array.isArray(defStatus.strongpoints) && defStatus.strongpoints.length > 0);
});

console.log("\nИтого: " + passed + " PASS, " + failed + " FAIL");
if (failed) process.exit(1);
