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

test("dangerCloseApproved lifts only danger-close confirmations", () => {
  assert.equal(params.tag, "допущение");
  assert.equal(params.safety.standard.protectedM, 300);
  assert.equal(params.doctrineConfirmation.minFriendlyDistanceM, 150);
  const s = game();
  const denied = api.previewFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(20, 20) });
  assert.equal(denied.doctrine.zoneStatus, "danger_close");
  assert.equal(denied.ok, false);
  const approved = api.previewFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(20, 20), dangerCloseApproved: true });
  assert.equal(approved.ok, true, JSON.stringify(approved.reasons));

  const ambiguous = api.previewFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(800, 800), confirmed: false, dangerCloseApproved: true });
  assert.equal(ambiguous.doctrine.zoneStatus, "ambiguous_blocked");
  assert.equal(ambiguous.ok, false);

  s.coaPlan = { graphics: [], fscmZones: [{ id: "nfa1", kind: "NFA", shape: "circle", center: at(800, 800), radiusM: 200, side: "both", active: true }] };
  const nfa = api.submitFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(800, 800), dangerCloseApproved: true });
  assert.equal(nfa.ok, false);
});

test("queued fire_support keeps clearance and refuses danger close at execution without approval", () => {
  const s = game();
  const kept = TE.enqueueChainedOrder(s, "z2", {
    type: "fire_support", target: at(900, 20), batteryId: "zsu_bty_1", clearance: { dangerCloseApproved: true },
  });
  assert.equal(kept.ok, true, kept.reason);
  assert.equal(kept.entry.order.clearance.dangerCloseApproved, true);
  const top = TE.enqueueChainedOrder(s, "z1", {
    type: "smoke", target: at(1200, 1200), batteryId: "zsu_bty_1", dangerCloseApproved: true,
  });
  assert.equal(top.ok, true, top.reason);
  assert.equal(top.entry.order.clearance.dangerCloseApproved, true);

  const bare = game();
  const q = TE.enqueueChainedOrder(bare, "z1", { type: "fire_support", target: at(20, 20), batteryId: "zsu_bty_1" });
  assert.equal(q.ok, true, q.reason);
  TE.resolveTurn(bare);
  const refused = bare.log.some((e) => String(e.text).includes("нет подтверждения dangerCloseApproved"));
  assert.equal(refused, true, bare.log.map((e) => e.text).filter((t) => /ОВгП|цепоч/.test(t)).join(" | "));
  assert.equal((bare.fireSupport.missions || []).length, 0);

  const okState = game();
  TE.enqueueChainedOrder(okState, "z1", {
    type: "fire_support", target: at(20, 20), batteryId: "zsu_bty_1", clearance: { dangerCloseApproved: true },
  });
  TE.resolveTurn(okState);
  assert.ok((okState.fireSupport.missions || []).length >= 1, okState.log.map((e) => e.text).slice(-6).join(" | "));
});

test("previewFireMission returns route warnings for own planned routes", () => {
  const s = game();
  TE.setUnitRoute(s, "z2", [at(900, 400), at(20, 400)]);
  const pv = api.previewFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(20, 200) });
  assert.ok(Array.isArray(pv.routeWarnings));
  const hit = pv.routeWarnings.find((w) => w.unitId === "z2");
  assert.ok(hit, JSON.stringify(pv.routeWarnings));
  assert.equal(hit.kind, "route_crosses_danger_ring");
  assert.equal(typeof hit.segmentIndex, "number");
  assert.equal(typeof hit.minDistanceM, "number");
  assert.equal(hit.ringRadiusM, 300);
  assert.match(hit.reasonRu, /Маршрут/);
  const clear = api.previewFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(20, 1600) });
  assert.equal(clear.routeWarnings.some((w) => w.unitId === "z2"), false);
});
