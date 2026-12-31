import test from "node:test";
import assert from "node:assert/strict";
import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, describePosition, distanceMeters } from "../src/mgrs.js";
import { buildAarReport } from "../src/aar_causality.js";
import { createHistoryStore, recordTurnSnapshot, exportSaveJson, importSaveJson, rewindToTurn } from "../src/save_history.js";
import params from "../data/unit_split_params.json" with { type: "json" };

const ANCHOR = { lat: 50.6025, lon: 30.1895 };

function squad(side, anchor, seed) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(anchor).mgrs, seed });
  return p.soldiers.filter((s) => s.squadId === "sq1");
}

function scenario(seed = 5) {
  const rf = offsetMeters(ANCHOR, 0, 220);
  const st = TE.createGameState({
    seed,
    aiEnabled: false,
    units: [
      { id: "z1", name: "z1", side: "zsu", position: { ...ANCHOR }, soldiers: squad("zsu", ANCHOR, 21), ammo: 100 },
      { id: "r1", name: "r1", side: "rf", position: { lat: rf.lat, lon: rf.lon }, soldiers: squad("rf", rf, 22), ammo: 80 },
    ],
  });
  return st;
}

function idsOf(unit, n) {
  return unit.soldiers.slice(0, n).map((s) => s.id);
}

test("split creates a deterministic detachment id and keeps parent links", () => {
  assert.equal(params.tag, "допущение");
  assert.equal(params.mergeMaxDistanceM, 50);
  const a = scenario();
  const b = scenario();
  const pick = idsOf(a.units[0], 2);
  assert.equal(TE.queueSplitOrder(a, { unitId: "z1", soldierIds: pick, ammoShare: 0.25 }).ok, true);
  assert.equal(TE.setUnitOrder(b, "z1", { type: "SPLIT_UNIT", unitId: "z1", soldierIds: pick, ammoShare: 0.25 }).ok, true);
  TE.resolveTurn(a);
  TE.resolveTurn(b);
  const da = a.units.find((u) => u.isDetachment);
  const db = b.units.find((u) => u.isDetachment);
  assert.equal(da.id, "z1-d1");
  assert.equal(db.id, "z1-d1");
  assert.equal(da.parentId, "z1");
  assert.equal(da.isDetachment, true);
  assert.deepEqual(da.soldiers.map((s) => s.id).sort(), [...pick].sort());
  assert.ok(da.soldiers.every((s) => s.originalParentId === "z1"));
  assert.equal(a.units.find((u) => u.id === "z1").soldiers.some((s) => pick.includes(s.id)), false);
  assert.equal(da.ammo, 25);
  assert.equal(a.units.find((u) => u.id === "z1").ammo, 75);
  assert.equal(a.initialUnits.some((u) => u.id === da.id), false);
  TE.queueSplitOrder(a, { unitId: "z1", soldierIds: idsOf(a.units.find((u) => u.id === "z1"), 1), ammoShare: 0.5 });
  TE.resolveTurn(a);
  assert.ok(a.units.some((u) => u.id === "z1-d2"));
});

test("detachment moves and fires independently and is a separate Known contact", () => {
  const farEnemy = offsetMeters(ANCHOR, 0, 6000);
  const st = TE.createGameState({
    seed: 8,
    aiEnabled: false,
    units: [
      { id: "z1", name: "z1", side: "zsu", position: { ...ANCHOR }, soldiers: squad("zsu", ANCHOR, 21), ammo: 100 },
      { id: "r1", name: "r1", side: "rf", position: { lat: farEnemy.lat, lon: farEnemy.lon }, soldiers: squad("rf", farEnemy, 22), ammo: 80 },
    ],
  });
  const parent = st.units.find((u) => u.id === "z1");
  TE.queueSplitOrder(st, { unitId: "z1", soldierIds: idsOf(parent, 2), ammoShare: 0.4 });
  TE.resolveTurn(st);
  const det = st.units.find((u) => u.id === "z1-d1");
  assert.ok(det);
  const beforeParent = { ...st.units.find((u) => u.id === "z1").position };
  const dest = offsetMeters(det.position, 80, 0);
  const route = TE.setUnitRoute(st, det.id, [dest]);
  assert.equal(route.ok, true, route.error || route.reason);
  const rep = TE.resolveTurn(st);
  const moved = st.units.find((u) => u.id === "z1-d1");
  const stayed = st.units.find((u) => u.id === "z1");
  assert.ok(distanceMeters(moved.position, dest) < distanceMeters(det.position, dest) - 1 || moved.movedThisTurn, "detachment moved");
  assert.ok(distanceMeters(stayed.position, beforeParent) < 5, "parent stayed");
  assert.ok(rep);
  const close = scenario(18);
  TE.queueSplitOrder(close, { unitId: "z1", soldierIds: idsOf(close.units[0], 2), ammoShare: 0.4 });
  TE.resolveTurn(close);
  const fire = TE.setUnitFireTarget(close, "z1-d1", "r1");
  assert.equal(fire.ok, true, fire.error || fire.reason);
  TE.resolveTurn(close);
  assert.equal(close.units.find((u) => u.id === "z1-d1").fireTargetId, "r1");
  assert.ok(close.log.some((e) => e.unitId === "z1-d1" && /по r1|→ r1/.test(String(e.text))), "detachment fired on its own");
  const contacts = Object.keys(close.intel?.contacts?.rf ?? {});
  assert.ok(contacts.includes("z1-d1"), "separate known contact: " + contacts.join(","));
  assert.ok(contacts.includes("z1"), "parent remains a contact");
});

test("merge pools soldiers and ammo, and refusals cover distance, death and side", () => {
  const st = scenario(9);
  const parent = st.units.find((u) => u.id === "z1");
  const startCount = parent.soldiers.length;
  TE.queueSplitOrder(st, { unitId: "z1", soldierIds: idsOf(parent, 2), ammoShare: 0.3 });
  TE.resolveTurn(st);
  const det = st.units.find((u) => u.id === "z1-d1");
  assert.equal(det.ammo, 30);
  TE.queueMergeOrder(st, { detachmentId: "z1-d1", parentId: "z1" });
  const mergedTurn = TE.resolveTurn(st);
  assert.equal(st.units.some((u) => u.id === "z1-d1"), false);
  const merged = st.units.find((u) => u.id === "z1");
  assert.equal(merged.soldiers.length, startCount);
  assert.equal(merged.ammo, 100);
  assert.equal((mergedTurn.refusals || []).length, 0);

  const far = scenario(10);
  TE.queueSplitOrder(far, { unitId: "z1", soldierIds: idsOf(far.units[0], 2), ammoShare: 0.2 });
  TE.resolveTurn(far);
  const d = far.units.find((u) => u.id === "z1-d1");
  const away = offsetMeters(d.position, 200, 0);
  d.position = { lat: away.lat, lon: away.lon };
  TE.queueMergeOrder(far, { detachmentId: "z1-d1", parentId: "z1" });
  const farRep = TE.resolveTurn(far);
  assert.equal(farRep.refusals[0].code, "merge_too_far");
  assert.equal(farRep.refusals[0].orderType, "MERGE_UNIT");
  assert.match(farRep.refusals[0].reasonRu, /больше 50 м/);
  assert.ok(far.log.some((e) => String(e.text).includes("больше 50 м")));

  const dead = scenario(11);
  TE.queueSplitOrder(dead, { unitId: "z1", soldierIds: idsOf(dead.units[0], 2) });
  TE.resolveTurn(dead);
  const dd = dead.units.find((u) => u.id === "z1-d1");
  for (const s of dd.soldiers) { s.alive = false; if (s.statuses) s.statuses.woundLevel = "kia"; }
  dd.alive = false;
  TE.queueMergeOrder(dead, { detachmentId: "z1-d1", parentId: "z1" });
  const deadRep = TE.resolveTurn(dead);
  assert.equal(deadRep.refusals[0].code, "merge_dead_unit");

  const side = scenario(12);
  TE.queueSplitOrder(side, { unitId: "z1", soldierIds: idsOf(side.units[0], 2) });
  TE.resolveTurn(side);
  TE.queueMergeOrder(side, { detachmentId: "z1-d1", parentId: "r1" });
  const sideRep = TE.resolveTurn(side);
  assert.equal(sideRep.refusals[0].code, "merge_side_mismatch");
});

test("save and load round-trip keeps the detachment", () => {
  const st = scenario(13);
  TE.queueSplitOrder(st, { unitId: "z1", soldierIds: idsOf(st.units[0], 2), ammoShare: 0.5 });
  TE.resolveTurn(st);
  const snap = TE.serializeGameState(st);
  const json = JSON.stringify(snap);
  const loaded = JSON.parse(json);
  assert.equal(JSON.stringify(TE.serializeGameState(loaded)), json);
  assert.equal(loaded.units.find((u) => u.id === "z1-d1").isDetachment, true);
  assert.equal(loaded.detachmentCounters.z1, 1);

  const store = createHistoryStore(snap, { seed: 13, summary: "split" });
  const exported = exportSaveJson(store);
  const imported = importSaveJson(exported);
  const back = rewindToTurn(imported, imported.currentTurn);
  const restored = back?.state ?? back;
  assert.equal(restored.units.find((u) => u.id === "z1-d1").parentId, "z1");
});

test("split and merge do not change AAR or victory loss counts", () => {
  const farEnemy = offsetMeters(ANCHOR, 0, 6000);
  const quiet = (seed) => TE.createGameState({
    seed,
    aiEnabled: false,
    units: [
      { id: "z1", name: "z1", side: "zsu", position: { ...ANCHOR }, soldiers: squad("zsu", ANCHOR, 21), ammo: 100 },
      { id: "r1", name: "r1", side: "rf", position: { lat: farEnemy.lat, lon: farEnemy.lon }, soldiers: squad("rf", farEnemy, 22), ammo: 80 },
    ],
  });
  const base = quiet(14);
  const split = quiet(14);
  TE.resolveTurn(base);
  TE.queueSplitOrder(split, { unitId: "z1", soldierIds: idsOf(split.units[0], 2), ammoShare: 0.5 });
  TE.resolveTurn(split);
  TE.queueMergeOrder(split, { detachmentId: "z1-d1", parentId: "z1" });
  TE.resolveTurn(split);
  TE.resolveTurn(base);
  const soldiers = (st) => st.units.flatMap((u) => u.soldiers || []).map((s) => s.id).sort();
  assert.deepEqual(soldiers(split), soldiers(base));
  const aarBase = buildAarReport(base.aar, base, { initialUnits: base.initialUnits });
  const aarSplit = buildAarReport(split.aar, split, { initialUnits: split.initialUnits });
  const byId = (c) => [...(c.soldiers || [])].sort((a, b) => String(a.soldierId).localeCompare(String(b.soldierId)));
  assert.deepEqual(aarSplit.casualties.bySide, aarBase.casualties.bySide);
  assert.deepEqual(byId(aarSplit.casualties), byId(aarBase.casualties));
  assert.equal(aarSplit.casualties.soldiers.length, aarBase.casualties.soldiers.length);
  assert.deepEqual(split.victory ?? null, base.victory ?? null);
});
