import test from "node:test";
import assert from "node:assert/strict";
import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, describePosition } from "../src/mgrs.js";
import { createVehicleDamageState } from "../src/vehicle_damage_ballistics.js";

const ANCHOR = { lat: 50.6025, lon: 30.1895 };
const at = (e, n) => { const p = offsetMeters(ANCHOR, e, n); return { lat: p.lat, lon: p.lon }; };
function squad(side, anchor, seed) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(anchor).mgrs, seed });
  return p.soldiers.filter((s) => s.squadId === "sq1");
}
function immobilize(u) {
  const ds = createVehicleDamageState({ id: "btr", name: "БТР", hullHp: 60 });
  ds.components.mobility.status = "destroyed";
  u.damageState = ds;
  u.vehicle = { name: "БТР", profileId: "btr80", category: "apc", damageState: ds };
}

test("turn creates logistics requests once and AI assignment still happens", () => {
  const far = at(0, 6000);
  const st = TE.createGameState({
    seed: 5, aiEnabled: true,
    controllers: { zsu: "human", rf: "ai" },
    units: [
      { id: "z1", name: "z1", side: "zsu", position: { ...ANCHOR }, vehicleProfileId: "btr80", soldiers: squad("zsu", ANCHOR, 11) },
      { id: "e1", name: "e1", side: "rf", position: far, vehicleProfileId: "btr80", soldiers: squad("rf", far, 12) },
      { id: "em", name: "em", side: "rf", position: at(0, 8500), structureRole: "maintenance", vehicleProfileId: "truck_cargo", soldiers: [] },
    ],
  });
  immobilize(st.units.find((u) => u.id === "e1"));
  TE.resolveTurn(st);
  const tasks = st.logisticsTasksBySide?.rf?.tasks ?? [];
  const rec = tasks.filter((t) => t.kind === "recover_vehicle" && t.targetUnitId === "e1");
  assert.equal(rec.length, 1, JSON.stringify(tasks));
  assert.notEqual(rec[0].status, "pending");
  TE.resolveTurn(st);
  const again = (st.logisticsTasksBySide?.rf?.tasks ?? []).filter((t) => t.kind === "recover_vehicle" && t.targetUnitId === "e1");
  assert.equal(again.length, 1);
});

test("player side gets pending requests and no automatic assignment", () => {
  const far = at(0, 6000);
  const st = TE.createGameState({
    seed: 5, aiEnabled: false,
    controllers: { zsu: "human", rf: "ai" },
    units: [
      { id: "z1", name: "z1", side: "zsu", position: { ...ANCHOR }, vehicleProfileId: "btr80", soldiers: squad("zsu", ANCHOR, 11) },
      { id: "m1", name: "m1", side: "zsu", position: at(0, -2500), structureRole: "maintenance", vehicleProfileId: "truck_cargo", soldiers: [] },
      { id: "r1", name: "r1", side: "rf", position: far, soldiers: squad("rf", far, 12) },
    ],
  });
  immobilize(st.units.find((u) => u.id === "z1"));
  TE.resolveTurn(st);
  const tasks = st.logisticsTasksBySide?.zsu?.tasks ?? [];
  const rec = tasks.filter((t) => t.kind === "recover_vehicle" && t.targetUnitId === "z1");
  assert.equal(rec.length, 1, JSON.stringify(tasks));
  assert.equal(rec[0].status, "pending");
  assert.equal(rec[0].assignedAssetId ?? null, null);
});
