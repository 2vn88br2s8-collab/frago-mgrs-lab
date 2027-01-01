import { handleEvacCasualtiesTask } from "../src/evac_task_executor.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, describePosition } from "../src/mgrs.js";
import { createVehicleDamageState } from "../src/vehicle_damage_ballistics.js";
import { classifyVehicleState } from "../src/vehicle_recovery.js";
import { assignLogisticsTask } from "../src/logistics_task_queue.js";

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

function game(extra = [], opts = {}) {
  const far = at(0, 6000);
  const st = TE.createGameState({
    seed: 5, aiEnabled: false,
    units: [
      { id: "z1", name: "БТР-1", side: "zsu", position: { ...ANCHOR }, vehicleProfileId: "btr80", soldiers: squad("zsu", ANCHOR, 11) },
      { id: "z2", name: "БТР-2", side: "zsu", position: at(50, 0), vehicleProfileId: "btr80", soldiers: squad("zsu", at(50, 0), 13) },
      { id: "m1", name: "Ремонт", side: "zsu", position: at(0, -2500), structureRole: "maintenance", vehicleProfileId: "truck_cargo", soldiers: [] },
      { id: "t1", name: "Грузовик", side: "zsu", position: at(100, -2000), structureRole: "logistics", vehicleProfileId: "truck_cargo", soldiers: [] },
      { id: "r1", name: "r1", side: "rf", position: far, soldiers: squad("rf", far, 12) },
      ...extra,
    ],
    ...opts,
  });
  for (const u of st.units) u.holdFire = true;
  return st;
}

function putTask(st, side, task) {
  if (!st.logisticsTasksBySide) st.logisticsTasksBySide = {};
  if (!st.logisticsTasksBySide[side]) st.logisticsTasksBySide[side] = { side, nextSeq: 1, tasks: [] };
  const q = st.logisticsTasksBySide[side];
  const full = { id: side + "_lt_" + String(q.nextSeq++).padStart(4, "0"), createdTurn: st.turn, status: "assigned", priority: "normal", order: q.tasks.length + 1, reasonRu: "", ...task };
  q.tasks.push(full);
  return full;
}

const U = (st, id) => st.units.find((u) => u.id === id);

function runUntil(st, pred, max = 80) {
  const seen = [];
  for (let i = 0; i < max; i++) {
    TE.resolveTurn(st);
    seen.push(pred.status);
    if (pred.status === "done" || pred.status === "failed") break;
  }
  return seen;
}

test("player side: immobilized vehicle does not dispatch a repair unit automatically", () => {
  const st = game();
  immobilize(U(st, "z1"));
  const vehicleStart = st.units
    .filter((u) => u.vehicleProfileId || u.vehicle)
    .map((u) => ({ id: u.id, lat: u.position.lat, lon: u.position.lon }));
  const start = { ...U(st, "m1").position };
  for (let i = 0; i < 3; i++) TE.resolveTurn(st);
  assert.equal(st.repairDispatch, undefined);
  assert.equal(U(st, "m1").route ?? null, null);
  assert.deepEqual(U(st, "m1").position, start);
  // requirement change 2027-01-01: player logistics requests exist as pending, never auto-assigned per user
  const playerTasks = st.logisticsTasksBySide?.zsu?.tasks ?? [];
  assert.deepEqual(playerTasks.filter((t) => t.status === "assigned" || t.status === "en_route"), []);
  const vehicleNow = vehicleStart.map(({ id }) => {
    const u = U(st, id);
    return { id, lat: u?.position?.lat, lon: u?.position?.lon };
  });
  assert.deepEqual(vehicleNow, vehicleStart);
});

test("repair task: assigned -> en_route -> executing -> done", () => {
  const st = game();
  immobilize(U(st, "z1"));
  const task = putTask(st, "zsu", { kind: "repair", targetUnitId: "z1", assignedAssetId: "m1" });
  TE.resolveTurn(st);
  assert.equal(task.status, "en_route");
  assert.ok(U(st, "m1").route, "asset got a route");
  const seen = runUntil(st, task);
  assert.ok(seen.includes("executing"), seen.join(","));
  assert.equal(task.status, "done", task.reasonRu);
  assert.equal(classifyVehicleState(U(st, "z1")), "operational");
  assert.match(task.reasonRu, /[А-Яа-я]/);
});

test("recover_vehicle task restores an immobilized vehicle", () => {
  const st = game();
  immobilize(U(st, "z1"));
  const task = putTask(st, "zsu", { kind: "recover_vehicle", targetUnitId: "z1", assignedAssetId: "m1" });
  runUntil(st, task);
  assert.equal(task.status, "done", task.reasonRu);
  assert.equal(classifyVehicleState(U(st, "z1")), "operational");
});

for (const [kind, cargo] of [
  ["supply_ammo", { ammoByType: { ak74: 60 } }],
  ["supply_fuel", { fuelLiters: 50 }],
  ["supply_water_rations", { waterL: 20, rations: 10 }],
]) {
  test(kind + " task delivers to the target", () => {
    const st = game();
    const tgt = U(st, "z2");
    if (kind === "supply_water_rations") { tgt.waterL = 0; tgt.rations = 0; }
    if (kind === "supply_fuel") { tgt.fuelLiters = 0; tgt.fuelCapacityLiters = 300; }
    const task = putTask(st, "zsu", { kind, targetUnitId: "z2", assignedAssetId: "t1", cargo });
    const seen = runUntil(st, task);
    assert.ok(seen.includes("en_route") || seen.includes("executing") || seen.includes("done"), seen.join(","));
    assert.equal(task.status, "done", task.reasonRu);
    if (kind === "supply_water_rations") { assert.equal(tgt.waterL, 20); assert.equal(tgt.rations, 10); }
    if (kind === "supply_fuel") assert.ok(tgt.fuelLiters > 0);
  });
}

test("failure sets failed with a Russian reasonRu: target gone and asset lost", () => {
  const st = game();
  const task = putTask(st, "zsu", { kind: "supply_ammo", targetUnitId: "missing", assignedAssetId: "t1", cargo: { ammoByType: {} } });
  TE.resolveTurn(st);
  assert.equal(task.status, "failed");
  assert.match(task.reasonRu, /отсутствует/);

  const st2 = game();
  immobilize(U(st2, "z1"));
  const t2 = putTask(st2, "zsu", { kind: "repair", targetUnitId: "z1", assignedAssetId: "m1" });
  TE.resolveTurn(st2);
  U(st2, "m1").vehicleLost = true;
  TE.resolveTurn(st2);
  assert.equal(t2.status, "failed");
  assert.match(t2.reasonRu, /потеряно/);
});

test("one task at a time per asset, priority before queue order", () => {
  const st = game();
  immobilize(U(st, "z1"));
  immobilize(U(st, "z2"));
  const low = putTask(st, "zsu", { kind: "repair", targetUnitId: "z1", assignedAssetId: "m1", priority: "normal", order: 1 });
  const high = putTask(st, "zsu", { kind: "repair", targetUnitId: "z2", assignedAssetId: "m1", priority: "high", order: 2 });
  TE.resolveTurn(st);
  assert.equal(high.status, "en_route");
  assert.equal(low.status, "assigned");
  assert.equal(U(st, "m1").route.logisticsTaskFor, high.id);
  runUntil(st, high);
  assert.equal(high.status, "done", high.reasonRu);
  assert.notEqual(low.status, "done");
  runUntil(st, low);
  assert.equal(low.status, "done", low.reasonRu);
});

test("evac_casualties waits without a handler and is passed to a registered handler", () => {
  const st = game();
  const task = putTask(st, "zsu", { kind: "evac_casualties", pointId: "z2", assignedAssetId: "t1" });
  TE.resolveTurn(st, { logisticsEvacHandler: null });
  assert.equal(task.status, "assigned");
  const calls = [];
  TE.registerLogisticsEvacHandler((state, t) => { calls.push(t.id); t.status = "en_route"; });
  try { TE.resolveTurn(st); } finally { TE.registerLogisticsEvacHandler(handleEvacCasualtiesTask); }
  assert.deepEqual(calls, [task.id]);
  assert.equal(task.status, "en_route");
});

test("save/load mid-task continues the task", () => {
  const st = game();
  immobilize(U(st, "z1"));
  const task = putTask(st, "zsu", { kind: "repair", targetUnitId: "z1", assignedAssetId: "m1" });
  TE.resolveTurn(st);
  assert.equal(task.status, "en_route");
  const loaded = JSON.parse(JSON.stringify(TE.serializeGameState(st)));
  const lt = loaded.logisticsTasksBySide.zsu.tasks[0];
  assert.equal(lt.status, "en_route");
  runUntil(loaded, lt);
  assert.equal(lt.status, "done", lt.reasonRu);
});

test("AI side assigns pending tasks by posture and executes them", () => {
  const st = game([
    { id: "e1", name: "БТР ИИ", side: "rf", position: at(0, 6000), vehicleProfileId: "btr80", soldiers: [] },
    { id: "em", name: "Ремонт ИИ", side: "rf", position: at(0, 8500), structureRole: "maintenance", vehicleProfileId: "truck_cargo", soldiers: [] },
  ], { controllers: { zsu: "human", rf: "ai" } });
  immobilize(U(st, "e1"));
  TE.resolveTurn(st);
  const tasks = st.logisticsTasksBySide?.rf?.tasks ?? [];
  const rec = tasks.find((t) => t.kind === "recover_vehicle" && t.targetUnitId === "e1");
  assert.ok(rec, JSON.stringify(tasks));
  assert.notEqual(rec.status, "pending");
  assert.equal(rec.assignedAssetId, "em");
});

test("no queue keeps the baseline state byte-identical", () => {
  const far = offsetMeters(ANCHOR, 900, 0);
  const st = TE.createGameState({ seed: 21, aiEnabled: false, units: [
    { id: "z1", name: "z1", side: "zsu", position: { ...ANCHOR }, vehicleProfileId: "btr80", soldiers: squad("zsu", ANCHOR, 11) },
    { id: "r1", name: "r1", side: "rf", position: { lat: far.lat, lon: far.lon }, soldiers: squad("rf", far, 12) },
  ] });
  st.units[0].fireTargetId = "r1";
  TE.setUnitRoute(st, "z1", [offsetMeters(ANCHOR, 0, 600)]);
  for (let i = 0; i < 3; i++) TE.resolveTurn(st);
  const canonical = JSON.parse(JSON.stringify(TE.serializeGameState(st)));
  TE.compactInitialUnits(canonical);
  assert.equal(Object.hasOwn(canonical, "logisticsTasksBySide"), false);
  assert.equal(createHash("sha256").update(JSON.stringify(canonical)).digest("hex"), "a942de4a7dc242975316ebe7dfee3d85190f4efb9992bc315a4b89a32ed1f8f0");
});

test("old save: legacy repair dispatch is dropped, tagged routes cleared, and one Russian log entry written", () => {
  const st = game();
  immobilize(U(st, "z1"));
  const m = U(st, "m1");
  m.route = { waypoints: [at(0, -150)], points: [at(0, -150)], repairDispatchFor: "z1" };
  m.etaMin = 10;
  m.etaTurns = 1;
  U(st, "t1").route = { waypoints: [at(100, -1000)], points: [], repairDispatchFor: "z2" };
  st.repairDispatch = {
    z1: { repairUnitId: "m1", startedTurn: st.turn, arrivedTurn: null, repairStartedTurn: null },
  };
  const clean = JSON.parse(JSON.stringify(TE.serializeGameState(st)));
  delete clean.repairDispatch;

  // A save without the legacy field is left exactly as it was.
  const cleanBefore = JSON.stringify(clean);
  assert.equal(TE.dropLegacyRepairDispatch(clean), false);
  assert.equal(JSON.stringify(clean), cleanBefore);

  const saved = JSON.parse(JSON.stringify(TE.serializeGameState(st)));
  TE.resolveTurn(saved);
  assert.equal(Object.hasOwn(saved, "repairDispatch"), false);
  assert.equal(U(saved, "m1").route, null);
  assert.equal(U(saved, "t1").route, null);
  const migrated = (state) => state.log.filter((l) => /Автоматические выезды ремонтников из старого сохранения отменены/.test(l.text));
  assert.equal(migrated(saved).length, 1);
  assert.equal(migrated(saved)[0].category, "восстановление машин");
  TE.resolveTurn(saved);
  assert.equal(migrated(saved).length, 1, "migration is logged only once");

  // Direct call to the migration helper.
  const direct = JSON.parse(JSON.stringify(TE.serializeGameState(st)));
  U(direct, "t1").route = { waypoints: [at(100, -1000)], points: [] };
  const otherRoute = structuredClone(U(direct, "t1").route);
  assert.equal(TE.dropLegacyRepairDispatch(direct), true);
  assert.equal(Object.hasOwn(direct, "repairDispatch"), false);
  assert.equal(U(direct, "m1").route, null);
  assert.deepEqual(U(direct, "t1").route, otherRoute);
  assert.equal(migrated(direct).length, 1);

  const normal = game();
  TE.resolveTurn(normal);
  assert.equal(Object.hasOwn(normal, "repairDispatch"), false);
  assert.equal(migrated(normal).length, 0);
});

test("engine relink on resolveTurn migrates an old save and stops the legacy repair movement", () => {
  const st = game();
  st.turnDurationMin = 1;
  immobilize(U(st, "z1"));
  const routed = TE.setUnitRoute(st, "m1", [at(0, -150)]);
  assert.equal(routed.ok, true, routed.error);
  U(st, "m1").route.repairDispatchFor = "z1";
  st.repairDispatch = {
    z1: { repairUnitId: "m1", startedTurn: st.turn, arrivedTurn: null, repairStartedTurn: null },
  };
  const start = { lat: U(st, "m1").position.lat, lon: U(st, "m1").position.lon };

  // Control: the same route, if followed, moves the repair unit.
  const control = JSON.parse(JSON.stringify(TE.serializeGameState(st)));
  delete control.repairDispatch;
  TE.resolveTurn(control);
  assert.notDeepEqual(
    { lat: U(control, "m1").position.lat, lon: U(control, "m1").position.lon },
    start,
    "the saved route is a real movement route",
  );

  // Loaded old save goes through resolveTurn -> relinkLoadedState.
  const loaded = JSON.parse(JSON.stringify(TE.serializeGameState(st)));
  TE.resolveTurn(loaded);
  assert.equal(Object.hasOwn(loaded, "repairDispatch"), false);
  assert.equal(U(loaded, "m1").route, null);
  const entries = loaded.log.filter((l) => l.text === "Автоматические выезды ремонтников из старого сохранения отменены. Ремонт выполняется только по назначенной задаче логистики.");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].category, "восстановление машин");
  assert.deepEqual({ lat: U(loaded, "m1").position.lat, lon: U(loaded, "m1").position.lon }, start);

  TE.resolveTurn(loaded);
  assert.equal(U(loaded, "m1").route, null);
  assert.deepEqual({ lat: U(loaded, "m1").position.lat, lon: U(loaded, "m1").position.lon }, start);
  assert.equal(loaded.log.filter((l) => /старого сохранения отменены/.test(l.text)).length, 1);

  const without = game();
  const noLegacy = JSON.parse(JSON.stringify(TE.serializeGameState(without)));
  TE.resolveTurn(noLegacy);
  assert.equal(Object.hasOwn(noLegacy, "repairDispatch"), false);
  assert.equal(noLegacy.log.some((l) => /старого сохранения отменены/.test(l.text)), false);
});

function recrewGame({ count = null, immobilized = false, distance = 600 } = {}) {
  const donorPos = at(0, -distance);
  let soldiers = squad("zsu", donorPos, 21);
  if (count !== null) soldiers = soldiers.slice(0, count);
  for (const s of soldiers) { s.mounted = false; s.dismounted = true; s.inVehicle = false; }
  const st = game([{ id: "res", name: "ЗВРез", side: "zsu", position: donorPos, designatedReserve: true, soldiers }]);
  const v = U(st, "z1");
  v.soldiers = v.soldiers.filter((s) => ["driver_mechanic", "gunner_operator", "vehicle_commander_bmp", "vehicle_commander_btr", "btr_driver"].includes(s.billetId));
  assert.ok(v.soldiers.length > 0);
  for (const s of v.soldiers) {
    s.alive = false;
    s.statuses = { ...(s.statuses || {}), casualtyStatus: "dead" };
    s.deathCause = "test";
  }
  if (immobilized) immobilize(v);
  return st;
}

for (const immobilized of [false, true]) {
  test("recrew_vehicle: foot reserve walks to " + (immobilized ? "an immobilized vehicle" : "a crew_lost vehicle") + " and restores the crew", () => {
    const st = recrewGame({ immobilized });
    const v = U(st, "z1");
    const donor = U(st, "res");
    assert.equal(classifyVehicleState(v), immobilized ? "immobilized" : "crew_lost");
    const before = donor.soldiers.length;
    const start = { lat: donor.position.lat, lon: donor.position.lon };
    const task = putTask(st, "zsu", { kind: "recrew_vehicle", targetUnitId: "z1", assignedAssetId: "res", status: "pending", cargo: { recrewCount: v.soldiers.length } });
    delete task.assignedAssetId;
    const assigned = assignLogisticsTask(st, "zsu", task.id, "res");
    assert.equal(assigned.ok, true, assigned.reasonRu);
    assert.equal(task.status, "assigned");

    TE.resolveTurn(st);
    assert.equal(task.status, "en_route", task.reasonRu);
    assert.equal(donor.route?.logisticsTaskFor, task.id);
    const seen = runUntil(st, task, 100);
    assert.equal(task.status, "done", task.reasonRu + " " + seen.join(","));
    assert.notDeepEqual({ lat: donor.position.lat, lon: donor.position.lon }, start);
    const moved = v.soldiers.filter((s) => s.replacementCrew === true);
    assert.ok(moved.length > 0);
    assert.equal(donor.soldiers.length, before - moved.length);
    assert.ok(moved.every((s) => s.alive !== false));
    assert.match(task.reasonRu, /Экипаж заменён/);
    assert.equal(classifyVehicleState(v), immobilized ? "immobilized" : "operational");
  });
}

test("recrew_vehicle fails with a Russian reason when the donor has too few soldiers", () => {
  const st = recrewGame({ count: 1 });
  const donor = U(st, "res");
  assert.ok(U(st, "z1").soldiers.length > 1);
  const task = putTask(st, "zsu", { kind: "recrew_vehicle", targetUnitId: "z1", assignedAssetId: "res" });
  TE.resolveTurn(st);
  assert.equal(task.status, "failed");
  assert.match(task.reasonRu, /недостаточно живых солдат/);
  assert.equal(donor.soldiers.length, 1);
  assert.equal(donor.route ?? null, null);

  const gone = recrewGame();
  const missing = putTask(gone, "zsu", { kind: "recrew_vehicle", targetUnitId: "z1", assignedAssetId: "no_such_unit" });
  TE.resolveTurn(gone);
  assert.equal(missing.status, "failed");
  assert.match(missing.reasonRu, /не найдено/);

  const dead = recrewGame();
  const t = putTask(dead, "zsu", { kind: "recrew_vehicle", targetUnitId: "z1", assignedAssetId: "res" });
  for (const s of U(dead, "res").soldiers) { s.alive = false; s.statuses = { ...(s.statuses || {}), casualtyStatus: "dead" }; }
  TE.resolveTurn(dead);
  assert.equal(t.status, "failed");
  assert.match(t.reasonRu, /погибло/);
});

test("player side: a vehicle without crew is not recrewed automatically", () => {
  const st = recrewGame({ distance: 50 });
  const donor = U(st, "res");
  const before = donor.soldiers.length;
  const vehicleStart = st.units
    .filter((u) => u.vehicleProfileId || u.vehicle)
    .map((u) => ({ id: u.id, lat: u.position.lat, lon: u.position.lon }));
  for (let i = 0; i < 2; i++) TE.resolveTurn(st);
  assert.equal(classifyVehicleState(U(st, "z1")), "crew_lost");
  assert.equal(donor.soldiers.length, before);
  assert.equal(donor.route ?? null, null);
  // requirement change 2027-01-01: player logistics requests exist as pending, never auto-assigned per user
  const playerTasks = st.logisticsTasksBySide?.zsu?.tasks ?? [];
  assert.deepEqual(playerTasks.filter((t) => t.status === "assigned" || t.status === "en_route"), []);
  const vehicleNow = vehicleStart.map(({ id }) => {
    const u = U(st, id);
    return { id, lat: u?.position?.lat, lon: u?.position?.lon };
  });
  assert.deepEqual(vehicleNow, vehicleStart);
});
