import test from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/fire_mission_api.js";
import * as fs from "../src/fire_support.js";
import * as TE from "../src/turn_engine.js";
import { createSoldier } from "../src/soldier_model.js";
import { offsetMeters } from "../src/mgrs.js";
import params from "../data/danger_close_params.json" with { type: "json" };

const ANCHOR = "36UUB0129709498";
const at = (dx, dy) => offsetMeters(ANCHOR, dx, dy).mgrs;

function squad(id, side, pos, n = 8) {
  const soldiers = [];
  for (let i = 0; i < n; i++) soldiers.push(createSoldier({ side, id: id + "_s" + i, seed: 11 + i, position: pos }));
  return { id, side, position: pos, soldiers, suppression: 0, morale: 100, alive: true };
}

function game() {
  const s = TE.createGameState({
    seed: 5, turn: 1, turnDurationMin: 10, aiEnabled: false,
    units: [squad("z1", "zsu", at(0, 0)), squad("z2", "zsu", at(900, 0)), squad("r1", "rf", at(1800, 1800))],
  });
  fs.addBattery(s.fireSupport, { id: "zsu_bty_1", side: "zsu", asset: "mortar_120", position: at(0, -1500) });
  return s;
}

test("proximity to own troops warns and does not block fire", () => {
  assert.equal(params.munitionClasses.mortar_120.personnel_open.warningDistanceM, 375);
  const s = game();
  const near = api.previewFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(20, 20) });
  assert.equal(near.ok, true, JSON.stringify(near.reasons));
  assert.equal(near.doctrine.zoneStatus, "danger_close");
  const hit = near.friendlyProximity.find((u) => u.unitId === "z1");
  assert.ok(hit);
  assert.equal(hit.protectionClass, "personnel_open");
  assert.equal(hit.warningDistanceM, 375);
  assert.equal(hit.highRiskDistanceM, 355);
  assert.equal(hit.level, "high_risk");
  assert.ok(near.proximityWarnings.some((w) => w.code === "danger_close_warning" && w.level === "high_risk"));
  const approved = api.previewFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(20, 20), dangerCloseApproved: true });
  assert.equal(approved.ok, true);
  assert.equal(approved.proximityWarnings.length, 0);
  const submitted = api.submitFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(20, 20) });
  assert.equal(submitted.ok, true, submitted.reason);

  const ambiguous = api.previewFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(800, 800), confirmed: false, dangerCloseApproved: true });
  assert.equal(ambiguous.doctrine.zoneStatus, "ambiguous_blocked");
  assert.equal(ambiguous.ok, false);

  const nfaState = game();
  nfaState.coaPlan = { graphics: [], fscmZones: [{ id: "nfa1", kind: "NFA", shape: "circle", center: at(800, 800), radiusM: 200, side: "both", active: true }] };
  const nfa = api.submitFireMission(nfaState, { side: "zsu", batteryId: "zsu_bty_1", target: at(800, 800), dangerCloseApproved: true });
  assert.equal(nfa.ok, false);
});

test("queued fire_support executes and logs a danger-close warning", () => {
  const s = game();
  const kept = TE.enqueueChainedOrder(s, "z2", {
    type: "fire_support", target: at(900, 20), batteryId: "zsu_bty_1", clearance: { dangerCloseApproved: true },
  });
  assert.equal(kept.ok, true, kept.reason);
  assert.equal(kept.entry.order.clearance.dangerCloseApproved, true);

  const bare = game();
  const q = TE.enqueueChainedOrder(bare, "z1", { type: "fire_support", target: at(20, 20), batteryId: "zsu_bty_1" });
  assert.equal(q.ok, true, q.reason);
  TE.resolveTurn(bare);
  assert.ok((bare.fireSupport.missions || []).length >= 1, bare.log.map((e) => e.text).slice(-8).join(" | "));
  assert.equal(bare.log.some((e) => e.details?.code === "danger_close_not_approved"), false);
  assert.ok(bare.log.some((e) => e.details?.code === "danger_close_warning"), bare.log.map((e) => e.text).slice(-8).join(" | "));
});

test("route warnings use the unit protection class distances", () => {
  const s = game();
  TE.setUnitRoute(s, "z2", [at(900, 400), at(20, 400)]);
  const pv = api.previewFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(20, 200) });
  const hit = pv.routeWarnings.find((w) => w.unitId === "z2");
  assert.ok(hit, JSON.stringify(pv.routeWarnings));
  assert.equal(hit.kind, "route_crosses_danger_ring");
  assert.equal(hit.protectionClass, "personnel_open");
  assert.equal(hit.warningDistanceM, 375);
  assert.equal(hit.ringRadiusM, 375);
  assert.ok(hit.level === "warning" || hit.level === "high_risk");
});
