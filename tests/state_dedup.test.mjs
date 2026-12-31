// Устранение дублей состояния: casevac.units — ссылка времени выполнения, initialUnits хранит только нужные поля.
import test from "node:test";
import assert from "node:assert/strict";
import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, describePosition } from "../src/mgrs.js";
import { buildAarReport } from "../src/aar_causality.js";
import { createHistoryStore, recordTurnSnapshot, exportSaveJson, importSaveJson, rewindToTurn } from "../src/save_history.js";

const ANCHOR = { lat: 50.6025, lon: 30.1895 };

function squad(side, anchor, seed) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(anchor).mgrs, seed });
  return p.soldiers.filter((s) => s.squadId === "sq1");
}

function scenario(seed = 5, aiEnabled = true) {
  const rf = offsetMeters(ANCHOR, 0, 250);
  return TE.createGameState({
    seed,
    aiEnabled,
    units: [
      { id: "z1", name: "z1", side: "zsu", position: { ...ANCHOR }, soldiers: squad("zsu", ANCHOR, 21) },
      { id: "r1", name: "r1", side: "rf", position: { lat: rf.lat, lon: rf.lon }, soldiers: squad("rf", rf, 22) },
    ],
  });
}

function runTurns(st, n) {
  for (let i = 0; i < n; i++) TE.resolveTurn(st);
  return st;
}

function isFullSoldier(s) {
  return s && typeof s === "object" && (s.equipment != null || s.physics != null || s.attributes != null || s.fullName != null);
}

function fullSoldierCounts(root) {
  const counts = new Map();
  const seen = new Set();
  const walk = (v) => {
    if (!v || typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    if (typeof v.id === "string" && isFullSoldier(v)) counts.set(v.id, (counts.get(v.id) || 0) + 1);
    for (const x of Object.values(v)) walk(x);
  };
  walk(root);
  return counts;
}

test("after 12 turns the serialized state keeps each soldier as a full object only once", () => {
  const st = runTurns(scenario(), 12);
  const snap = JSON.parse(JSON.stringify(TE.serializeGameState(st)));
  assert.equal(Object.prototype.hasOwnProperty.call(snap.casevac ?? {}, "units"), false);
  const liveJson = JSON.parse(JSON.stringify(st));
  assert.equal(Object.prototype.hasOwnProperty.call(liveJson.casevac ?? {}, "units"), false, "live JSON also omits the casevac.units alias");
  const counts = fullSoldierCounts(snap);
  assert.ok(counts.size > 0);
  for (const [id, n] of counts) assert.equal(n, 1, "soldier " + id + " stored as a full object " + n + " times");
  const liveCounts = fullSoldierCounts(liveJson);
  for (const [id, n] of liveCounts) assert.equal(n, 1, "live soldier " + id + " stored as a full object " + n + " times");
});

test("casevac and AAR outputs stay the same after deduplication", () => {
  const st = scenario();
  const fullInitial = JSON.parse(JSON.stringify(st.units));
  runTurns(st, 12);
  assert.equal(st.casevac.units, st.units);
  const aar = buildAarReport(st.aar, st, { initialUnits: st.initialUnits });
  assert.ok(aar && typeof aar === "object");
  assert.ok(Array.isArray(st.initialUnits) && st.initialUnits.length === st.units.length);
  for (const u of st.initialUnits) {
    assert.equal(typeof u.id, "string");
    assert.ok(u.position);
    assert.ok(Array.isArray(u.soldiers));
    for (const s of u.soldiers) assert.equal(isFullSoldier(s), false);
  }
  const fromFullInitial = buildAarReport(st.aar, st, { initialUnits: fullInitial });
  assert.deepEqual(aar, fromFullInitial, "AAR from compact initialUnits matches the full initial copy");
});

test("an old save with full casevac.units and initialUnits copies loads and drops the duplicates", () => {
  const st = runTurns(scenario(), 12);
  const old = JSON.parse(JSON.stringify(TE.serializeGameState(st)));
  old.casevac.units = JSON.parse(JSON.stringify(old.units));
  old.initialUnits = JSON.parse(JSON.stringify(old.units));
  assert.ok(fullSoldierCounts(old).get(old.units[0].soldiers[0].id) > 1);

  const loaded = JSON.parse(JSON.stringify(old));
  loaded.rng = st.rng;
  TE.resolveTurn(loaded);
  assert.equal(loaded.casevac.units, loaded.units);
  assert.equal(Object.prototype.propertyIsEnumerable.call(loaded.casevac, "units"), false);
  const saved = JSON.parse(JSON.stringify(TE.serializeGameState(loaded)));
  assert.equal(Object.prototype.hasOwnProperty.call(saved.casevac, "units"), false);
  for (const [id, n] of fullSoldierCounts(saved)) assert.equal(n, 1, id);

  const store = createHistoryStore(old, { seed: 5, summary: "old" });
  const next = JSON.parse(JSON.stringify(TE.serializeGameState(st)));
  next.turn = (old.turn ?? 0) + 1;
  recordTurnSnapshot(store, next, "next");
  const json = exportSaveJson(store);
  const imported = importSaveJson(json);
  const back = rewindToTurn(imported, imported.currentTurn);
  const restored = back?.state ?? back;
  assert.ok(restored && Array.isArray(restored.units));
});

test("serialized size before and after deduplication on the synthetic scenario", () => {
  const st = runTurns(scenario(), 12);
  const afterSnap = TE.serializeGameState(st);
  const after = JSON.stringify(afterSnap).length;
  const beforeObj = JSON.parse(JSON.stringify(st));
  beforeObj.casevac.units = JSON.parse(JSON.stringify(beforeObj.units));
  beforeObj.initialUnits = JSON.parse(JSON.stringify(beforeObj.units));
  const before = JSON.stringify(beforeObj).length;
  console.log("state_dedup size before=" + before + " after=" + after + " liveJson=" + JSON.stringify(st).length);
  assert.ok(after < before, "deduplicated state should be smaller");
});
