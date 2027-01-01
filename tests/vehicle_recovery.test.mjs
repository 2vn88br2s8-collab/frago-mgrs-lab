import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDefaultSandboxSetup, buildSandboxScenario } from "../src/quick_battle.js";
import {
  classifyVehicleState,
  transferCargoFromImmobilized,
  requestRepair,
  advanceRepair,
  recrewVehicle,
} from "../src/vehicle_recovery.js";
import { createReserveGroup } from "../src/sandbox_logistics_network.js";
import { distanceMeters } from "../src/mgrs.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const params = JSON.parse(fs.readFileSync(path.join(ROOT, "data/sandbox_vehicle_recovery.json"), "utf8"));

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log("PASS  " + name);
  } catch (err) {
    failed += 1;
    console.log("FAIL  " + name);
    console.log(err && err.stack ? err.stack : err);
  }
}

function build() {
  return buildSandboxScenario(createDefaultSandboxSetup());
}

function unit(sc, id) {
  return sc.units.find((u) => u.id === id);
}

function offsetNorth(pos, meters) {
  return { lat: pos.lat + meters / 111320, lon: pos.lon };
}

test("состояние машины читается из существующих флагов", () => {
  const base = { id: "v", side: "zsu", vehicle: { type: "btr80", category: "apc", count: 1 } };
  assert.equal(classifyVehicleState(base), "operational");
  assert.equal(classifyVehicleState({ ...base, vehicleLost: true }), "destroyed");
  assert.equal(classifyVehicleState({ ...base, vehicle: { ...base.vehicle, destroyed: true } }), "destroyed");
  assert.equal(classifyVehicleState({ ...base, damageState: { destroyed: true } }), "destroyed");
  assert.equal(classifyVehicleState({ ...base, damageState: { hullHp: 0 } }), "destroyed");
  assert.equal(classifyVehicleState({ ...base, stage: "destroyed" }), "destroyed");
  assert.equal(classifyVehicleState({ ...base, stage: "immobilized" }), "immobilized");
  assert.equal(classifyVehicleState({ ...base, damageState: { components: { mobility: { status: "destroyed" } } } }), "immobilized");
  assert.equal(classifyVehicleState({ ...base, damageState: { components: { mobility: { status: "damaged" } } } }), "operational");
  assert.equal(classifyVehicleState({ ...base, vehicleLost: true, stage: "immobilized" }), "destroyed");
  const crew = [
    { id: "c1", billetId: "btr_driver", alive: false },
    { id: "c2", billetId: "vehicle_commander_btr", statuses: { casualtyStatus: "dead" } },
    { id: "d1", billetId: "rifleman", alive: true },
  ];
  assert.equal(classifyVehicleState({ ...base, soldiers: crew }), "crew_lost");
  assert.equal(classifyVehicleState({ ...base, soldiers: [{ ...crew[0], alive: true }, crew[1], crew[2]] }), "operational");
});

test("груз обездвиженной машины забирает другая машина в радиусе, уничтоженной — нет", () => {
  const sc = build();
  const from = unit(sc, "zsu_mr1_pl1_sq1");
  const to = unit(sc, "zsu_mr1_pl1_sq2");
  from.stage = "immobilized";
  from.cargo = { kind: "ammo", amountKg: 300 };
  to.position = offsetNorth(from.position, params.pickup.radiusM + 200);
  const far = transferCargoFromImmobilized(from, to);
  assert.equal(far.ok, false);
  assert.match(far.reasonRu, /радиуса/);
  assert.equal(from.cargo.amountKg, 300);
  to.position = offsetNorth(from.position, Math.max(10, params.pickup.radiusM - 50));
  assert.ok(distanceMeters(from.position, to.position) <= params.pickup.radiusM);
  const moved = transferCargoFromImmobilized(from, to);
  assert.equal(moved.ok, true, moved.reasonRu);
  assert.equal(to.cargo.kind, "ammo");
  assert.equal(to.cargo.amountKg, 300);
  assert.equal(from.cargo.amountKg, 0);

  const wreck = unit(sc, "zsu_mr1_pl1_sq3");
  wreck.damageState = { destroyed: true };
  wreck.cargo = { kind: "fuel", amountKg: 100 };
  const lost = transferCargoFromImmobilized(wreck, to);
  assert.equal(lost.ok, false);
  assert.match(lost.reasonRu, /уничтожена/);
  assert.equal(wreck.cargo.amountKg, 100);
});

test("ремонтники чинят обездвиженную машину за время из данных, уничтоженную — нет", () => {
  const sc = build();
  const veh = unit(sc, "zsu_mr1_pl2_sq1");
  const repair = sc.units.find((u) => u.side === "zsu" && ["maintenance", "repair_base"].includes(u.structureRole));
  assert.ok(repair);
  veh.damageState = { components: { mobility: { status: "destroyed" } } };
  veh.position = { lat: repair.position.lat, lon: repair.position.lon };
  const notRepair = unit(sc, "zsu_mr1_pl2_sq2");
  assert.equal(requestRepair(veh, notRepair).ok, false);
  const req = requestRepair(veh, repair);
  assert.equal(req.ok, true, req.reasonRu);
  const duration = params.repair.durationMinByCategory.apc;
  assert.equal(req.repair.durationMin, duration);
  const half = advanceRepair(veh, duration / 2);
  assert.equal(half.ok, true, half.reasonRu);
  assert.equal(classifyVehicleState(veh), "immobilized");
  const done = advanceRepair(veh, duration / 2);
  assert.equal(done.ok, true, done.reasonRu);
  assert.equal(done.completed, true);
  assert.equal(classifyVehicleState(veh), "operational");

  const dead = unit(sc, "zsu_mr1_pl2_sq3");
  dead.vehicleLost = true;
  dead.position = { lat: repair.position.lat, lon: repair.position.lon };
  const refused = requestRepair(dead, repair);
  assert.equal(refused.ok, false);
  assert.match(refused.reasonRu, /Уничтоженную/);
});

test("погибший экипаж заменяется солдатами ЗВРез без роста численности", () => {
  const sc = build();
  const veh = unit(sc, "zsu_mr2_pl1_sq1");
  const donor = unit(sc, "zsu_mr3_pl1_sq1");
  const outsider = unit(sc, "zsu_mr3_pl2_sq1");
  veh.soldiers = [
    { id: "crew-a", billetId: "driver_mechanic", alive: false },
    { id: "crew-b", billetId: "gunner_operator", dead: true },
    { id: "crew-c", billetId: "vehicle_commander_bmp", statuses: { consciousness: "dead" } },
  ];
  veh.vehicle = { ...veh.vehicle, type: "bmp2", category: "ifv" };
  assert.equal(classifyVehicleState(veh), "crew_lost");
  donor.soldiers = Array.from({ length: 6 }, (_, i) => ({ id: "res-" + i, billetId: "rifleman", alive: true }));
  donor.personnelCount = 6;
  const before = veh.soldiers.length + donor.soldiers.length;
  const notReserve = recrewVehicle(veh, outsider, sc);
  assert.equal(notReserve.ok, false);
  const group = createReserveGroup(sc, "zsu", { kind: "zvrez_battalion", memberIds: [donor.id] });
  assert.equal(group.ok, true, group.reasonRu);
  const res = recrewVehicle(veh, donor, sc);
  assert.equal(res.ok, true, res.reasonRu);
  assert.equal(res.moved, 3);
  assert.equal(donor.soldiers.length, 3);
  assert.equal(veh.soldiers.length + donor.soldiers.length, before);
  assert.equal(classifyVehicleState(veh), "operational");
});

test("параметры без источника помечены допущением, запрещённых записей нет", () => {
  assert.equal(params.pickup.tag, "допущение");
  assert.equal(params.repair.tag, "допущение");
  for (const f of ["src/vehicle_recovery.js", "data/sandbox_vehicle_recovery.json", "src/sandbox_logistics_network.js"]) {
    const text = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.equal(text.includes("Math." + "random("), false, f);
    assert.equal(text.includes("Б" + "РО"), false, f);
  }
});

test("обездвиженной машине с погибшим экипажем назначается экипаж, уничтоженной — нет", () => {
  const sc = build();
  const veh = unit(sc, "zsu_mr2_pl2_sq1");
  const donor = unit(sc, "zsu_mr3_pl3_sq1");
  veh.vehicle = { ...veh.vehicle, type: "bmp2", category: "ifv" };
  veh.soldiers = [
    { id: "im-a", billetId: "driver_mechanic", alive: false },
    { id: "im-b", billetId: "gunner_operator", alive: false },
    { id: "im-c", billetId: "vehicle_commander_bmp", alive: false },
  ];
  veh.damageState = { components: { mobility: { status: "destroyed" } } };
  assert.equal(classifyVehicleState(veh), "immobilized");
  donor.soldiers = Array.from({ length: 4 }, (_, i) => ({ id: "imr-" + i, billetId: "rifleman", alive: true }));
  donor.personnelCount = 4;
  const group = createReserveGroup(sc, "zsu", { kind: "zvrez_battalion", memberIds: [donor.id] });
  assert.equal(group.ok, true, group.reasonRu);
  const res = recrewVehicle(veh, donor, sc);
  assert.equal(res.ok, true, res.reasonRu);
  assert.equal(res.moved, 3);
  assert.equal(classifyVehicleState(veh), "immobilized");
  const again = recrewVehicle(veh, donor, sc);
  assert.equal(again.ok, false);
  const wreck = { ...veh, id: "wreck", vehicleLost: true, soldiers: veh.soldiers.map((s) => ({ ...s, alive: false })) };
  assert.equal(recrewVehicle(wreck, donor, sc).ok, false);
});

console.log("vehicle_recovery: " + passed + " passed, " + failed + " failed");
if (failed) process.exit(1);
