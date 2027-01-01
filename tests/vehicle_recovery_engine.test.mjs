import test from "node:test";
import assert from "node:assert/strict";
import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, describePosition } from "../src/mgrs.js";
import { createVehicleDamageState } from "../src/vehicle_damage_ballistics.js";
import { classifyVehicleState } from "../src/vehicle_recovery.js";
import { ensureVehicleDamageState, applyIndirectImpactToVehicle } from "../src/combat_ballistics_bridge.js";

const ANCHOR = { lat: 50.6025, lon: 30.1895 };

function squad(side, anchor, seed) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(anchor).mgrs, seed });
  return p.soldiers.filter((s) => s.squadId === "sq1");
}

function dead(s) {
  return !s || s.alive === false || s.dead === true || s.statuses?.casualtyStatus === "dead" || s.statuses?.consciousness === "dead";
}

function baseState(seed, extra = []) {
  const far = offsetMeters(ANCHOR, 0, 6000);
  const st = TE.createGameState({
    seed,
    aiEnabled: false,
    units: [
      { id: "z1", name: "БТР-1", side: "zsu", position: { ...ANCHOR }, vehicleProfileId: "btr80", soldiers: squad("zsu", ANCHOR, 11) },
      { id: "r1", name: "r1", side: "rf", position: { lat: far.lat, lon: far.lon }, soldiers: squad("rf", far, 12) },
      ...extra,
    ],
  });
  for (const u of st.units) u.holdFire = true;
  for (const s of st.units[0].soldiers) { s.mounted = true; s.dismounted = false; s.inVehicle = true; }
  return st;
}

function destroy(u) {
  const ds = createVehicleDamageState({ id: "btr", name: "БТР", hullHp: 0 });
  ds.destroyed = true;
  u.damageState = ds;
  u.vehicle = { name: "БТР", profileId: "btr80", category: "apc", damageState: ds, destroyed: true };
}

function immobilize(u) {
  const ds = createVehicleDamageState({ id: "btr", name: "БТР", hullHp: 60 });
  ds.components.mobility.status = "destroyed";
  u.damageState = ds;
  u.vehicle = { name: "БТР", profileId: "btr80", category: "apc", damageState: ds };
}

test("destroyed vehicle: occupants resolved by the damage model, not all dead, every death has a cause", () => {
  let sawSurvivor = false;
  let sawDeath = false;
  for (let seed = 1; seed <= 12; seed++) {
    const st = baseState(seed);
    const u = st.units[0];
    destroy(u);
    const n = u.soldiers.length;
    const rep = TE.resolveTurn(st);
    const row = rep.phases.find((p) => p.id === "tccc").results.vehicleRecovery.find((r) => r.unitId === "z1");
    assert.equal(row.state, "destroyed");
    const living = u.soldiers.filter((s) => !dead(s));
    if (living.length) sawSurvivor = true;
    for (const s of u.soldiers.filter(dead)) {
      sawDeath = true;
      assert.ok(s.deathCause, "death has a cause: " + s.id);
    }
    assert.ok(living.length > 0 || u.soldiers.some((s) => s.deathCause), "n=" + n);
    assert.equal(u.vehicleLost, true);
    assert.notEqual(u.destroyed, true);
  }
  assert.ok(sawSurvivor, "some occupants survive");
  assert.ok(sawDeath, "some occupants die across seeds");
});

test("immobilized vehicle: cargo transferred to another operational vehicle", () => {
  const near = offsetMeters(ANCHOR, 100, 0);
  const st = baseState(5, [{ id: "z2", name: "БТР-2", side: "zsu", position: { lat: near.lat, lon: near.lon }, vehicleProfileId: "btr80", soldiers: [] }]);
  const u = st.units.find((x) => x.id === "z1");
  immobilize(u);
  u.cargo = { kind: "ammo", amountKg: 200 };
  const rep = TE.resolveTurn(st);
  const row = rep.phases.find((p) => p.id === "tccc").results.vehicleRecovery.find((r) => r.unitId === "z1");
  assert.equal(row.state, "immobilized");
  assert.equal(row.cargo?.transferredTo, "z2");
  assert.equal(st.units.find((x) => x.id === "z2").cargo.amountKg, 200);
  assert.equal(u.cargo.amountKg, 0);
});

test("repair over turns returns an immobilized vehicle to operational", () => {
  const near = offsetMeters(ANCHOR, 50, 0);
  const st = baseState(5, [{ id: "m1", name: "Ремонт", side: "zsu", position: { lat: near.lat, lon: near.lon }, structureRole: "maintenance", soldiers: [] }]);
  const u = st.units.find((x) => x.id === "z1");
  immobilize(u);
  // requirement change 2027-01-01: repair only on player order per user
  assignRepairTask(st, "z1", "m1");
  let repaired = false;
  for (let i = 0; i < 12 && !repaired; i++) {
    TE.resolveTurn(st);
    repaired = classifyVehicleState(u) === "operational";
  }
  assert.ok(repaired, "vehicle repaired");
  assert.equal(u.repair.status, "completed");
});

test("recrew from reserve replaces a dead crew", () => {
  const near = offsetMeters(ANCHOR, 30, 0);
  const st = baseState(5, [{ id: "res", name: "ЗВРез", side: "zsu", position: { lat: near.lat, lon: near.lon }, designatedReserve: true, soldiers: squad("zsu", near, 21) }]);
  const u = st.units.find((x) => x.id === "z1");
  u.soldiers = u.soldiers.filter((s) => ["driver_mechanic", "gunner_operator", "vehicle_commander_bmp", "vehicle_commander_btr", "btr_driver"].includes(s.billetId));
  assert.ok(u.soldiers.length > 0);
  for (const s of u.soldiers) { s.alive = false; s.statuses = { ...(s.statuses || {}), casualtyStatus: "dead" }; s.deathCause = "test"; }
  assert.equal(classifyVehicleState(u), "crew_lost");
  const donor = st.units.find((x) => x.id === "res");
  const before = donor.soldiers.length;
  // requirement change 2027-01-01: recrew only on player order per user
  const task = assignRepairTask(st, "z1", "res");
  task.kind = "recrew_vehicle";
  TE.resolveTurn(st);
  assert.equal(task.status, "done", task.reasonRu);
  assert.ok(donor.soldiers.length < before);
  assert.notEqual(classifyVehicleState(u), "crew_lost");
});

test("deterministic replay of vehicle recovery", () => {
  const run = () => {
    const st = baseState(9);
    destroy(st.units[0]);
    TE.resolveTurn(st);
    TE.resolveTurn(st);
    return JSON.stringify(TE.serializeGameState(st));
  };
  assert.equal(run(), run());
});

test("ballistic vehicle kill marks the vehicle, not the unit", () => {
  const st = baseState(3);
  const u = st.units[0];
  const ds = ensureVehicleDamageState(u, "btr80");
  ds.hullHp = 1;
  let killed = false;
  for (let i = 0; i < 40 && !killed; i++) {
    try { applyIndirectImpactToVehicle(u, { distanceM: 0, caliberMm: 152, seed: i }); } catch { /* signature differs */ }
    killed = u.damageState?.destroyed === true || u.vehicleLost === true;
  }
  u.damageState.destroyed = true;
  u.damageState.hullHp = 0;
  // Повторная синхронизация через любой путь моста не должна убивать подразделение.
  try { ensureVehicleDamageState(u, "btr80"); } catch { /* ignore */ }
  assert.notEqual(u.destroyed, true);
  assert.notEqual(u.alive, false);
  TE.resolveTurn(st);
  assert.equal(u.vehicleLost, true);
  assert.notEqual(u.destroyed, true);
  assert.ok(u.soldiers.some((s) => !dead(s)) || u.soldiers.every((s) => s.deathCause));
});

test("vehicle casevac hooks: collect after damage resolution, step after the shuttle, managed soldiers skipped, donors excluded", () => {
  const calls = [];
  const near = offsetMeters(ANCHOR, 30, 0);
  const st = baseState(4, [{ id: "res", name: "ЗВРез", side: "zsu", position: { lat: near.lat, lon: near.lon }, designatedReserve: true, soldiers: squad("zsu", near, 21) }]);
  const u = st.units.find((x) => x.id === "z1");
  destroy(u);
  const donor = st.units.find((x) => x.id === "res");
  const donorIds = donor.soldiers.map((s) => s.id);
  const api = {
    collectVehicleCasualties(state, unit, opts) {
      const wounded = (unit.soldiers || []).filter((s) => !dead(s) && (s.statuses?.wounds || []).length).map((s) => s.id);
      calls.push({ fn: "collect", unitId: unit.id, vehicleState: opts.vehicleState, turn: opts.turnNumber, resolved: unit.vehicleOccupantsResolved === true, wounded });
      return { ok: true, reasonRu: "", collected: wounded, events: [] };
    },
    stepVehicleCasevacTurn(state, opts) {
      calls.push({ fn: "step", turn: opts.turnNumber, hasRng: Boolean(opts.rng && typeof opts.rng.next === "function"), minutes: opts.turnMinutes });
      const s = state.units.find((x) => x.id === "z1").soldiers.find((x) => !dead(x));
      if (s) { s.casevacShuttle = { ...(s.casevacShuttle || {}), managed: true }; s._managedProbe = s.goldenHourElapsedMin ?? 0; }
      return { events: [], moved: [], delivered: [], kia: [] };
    },
    isInVehicleCasevac(state, id) { return donorIds.includes(id); },
  };
  TE.registerVehicleCasevacApi(api);
  try {
    const rep = TE.resolveTurn(st);
    const names = calls.map((c) => c.fn);
    assert.ok(names.includes("collect"));
    assert.ok(names.indexOf("collect") < names.indexOf("step"));
    const c = calls.find((x) => x.fn === "collect" && x.unitId === "z1");
    assert.equal(c.vehicleState, "destroyed");
    assert.equal(c.resolved, true, "collect runs after occupant resolution");
    assert.equal(calls.filter((x) => x.fn === "step").length, 1);
    assert.equal(calls.find((x) => x.fn === "step").hasRng, true);
    const res = rep.phases.find((p) => p.id === "tccc").results;
    assert.ok(res.vehicleCasevac);
  } finally {
    TE.registerVehicleCasevacApi(null);
  }
});

test("recrew skips donors that are in vehicle casevac", () => {
  const near = offsetMeters(ANCHOR, 30, 0);
  const st = baseState(5, [{ id: "res", name: "ЗВРез", side: "zsu", position: { lat: near.lat, lon: near.lon }, designatedReserve: true, soldiers: squad("zsu", near, 21) }]);
  const u = st.units.find((x) => x.id === "z1");
  u.soldiers = u.soldiers.filter((s) => ["driver_mechanic", "gunner_operator", "vehicle_commander_bmp", "vehicle_commander_btr", "btr_driver"].includes(s.billetId));
  for (const s of u.soldiers) { s.alive = false; s.statuses = { ...(s.statuses || {}), casualtyStatus: "dead" }; s.deathCause = "test"; }
  const donor = st.units.find((x) => x.id === "res");
  const blocked = new Set(donor.soldiers.map((s) => s.id));
  TE.registerVehicleCasevacApi({ isInVehicleCasevac: (state, id) => blocked.has(id) });
  // requirement change 2027-01-01: recrew only on player order per user
  const task = assignRepairTask(st, "z1", "res");
  task.kind = "recrew_vehicle";
  try {
    TE.resolveTurn(st);
    assert.equal(task.status, "failed");
    assert.equal(classifyVehicleState(u), "crew_lost", "no donor available");
    assert.equal(donor.soldiers.length, blocked.size);
  } finally {
    TE.registerVehicleCasevacApi(null);
  }
});


function assignRepairTask(st, targetId, assetId) {
  if (!st.logisticsTasksBySide) st.logisticsTasksBySide = {};
  if (!st.logisticsTasksBySide.zsu) st.logisticsTasksBySide.zsu = { side: "zsu", nextSeq: 1, tasks: [] };
  const q = st.logisticsTasksBySide.zsu;
  const task = { id: "zsu_lt_" + String(q.nextSeq++).padStart(4, "0"), kind: "repair", targetUnitId: targetId, createdTurn: st.turn, status: "assigned", priority: "normal", order: q.tasks.length + 1, assignedAssetId: assetId, reasonRu: "" };
  q.tasks.push(task);
  return task;
}

// ---- Выезд ремонтников (r17) ----

function repairUnit(id, pos, extra = {}) {
  return { id, name: id, side: "zsu", position: { lat: pos.lat, lon: pos.lon }, structureRole: "maintenance", soldiers: [], ...extra };
}

function repairLogs(st) {
  return (st.log || []).filter((l) => l.category === "восстановление машин").map((l) => l.text);
}

test("far repair unit is dispatched, moves, arrives, starts the repair, and the repair completes", () => {
  const far = offsetMeters(ANCHOR, 0, -3000);
  const st = baseState(5, [repairUnit("m_far", far)]);
  const u = st.units.find((x) => x.id === "z1");
  immobilize(u);
  // requirement change 2027-01-01: repair only on player order per user
  const task = assignRepairTask(st, "z1", "m_far");
  TE.resolveTurn(st);
  const m = st.units.find((x) => x.id === "m_far");
  assert.equal(task.status, "en_route");
  assert.ok(m.route, "repair unit got a route");
  const logs1 = (st.log || []).filter((l) => l.category === "логистика").map((l) => l.text);
  assert.ok(logs1.some((x) => /выдвигается к цели задачи/.test(x)), logs1.join("\n"));
  let moved = false;
  let arrived = false;
  let completed = false;
  const start = { ...m.position };
  for (let i = 0; i < 60; i++) {
    TE.resolveTurn(st);
    if (Math.abs(m.position.lat - start.lat) > 1e-6 || Math.abs(m.position.lon - start.lon) > 1e-6) moved = true;
    if (task.status === "executing" || task.status === "done" || u.repair) arrived = true;
    if (classifyVehicleState(u) === "operational") { completed = true; break; }
  }
  assert.ok(moved, "repair unit moved");
  assert.ok(arrived, "repair started on arrival");
  assert.ok(completed, "repair completed");
  const logs = (st.log || []).filter((l) => l.category === "логистика").map((l) => l.text);
  assert.ok(logs.some((x) => /работа начата/.test(x)), logs.join("\n"));
  TE.resolveTurn(st);
  assert.equal(task.status, "done", "task done after completion");
});

test("rmtz_vtz is preferred over a nearer generic repair unit; one repair unit is not dispatched twice", () => {
  const near = offsetMeters(ANCHOR, 0, -1500);
  const far = offsetMeters(ANCHOR, 0, -4000);
  const st = baseState(5, [repairUnit("a_generic", near), repairUnit("z_vtz", far, { structureNodeId: "rmtz_vtz" })]);
  const u = st.units.find((x) => x.id === "z1");
  immobilize(u);
  TE.resolveTurn(st);
  // requirement change 2027-01-01: repair only on player order per user
  assert.equal(st.repairDispatch, undefined, "no automatic dispatch");
  assert.equal(st.units.find((x) => x.id === "z_vtz").route ?? null, null);
  assert.equal(st.units.find((x) => x.id === "a_generic").route ?? null, null);
});

test("old save without logisticsBySide works", () => {
  const far = offsetMeters(ANCHOR, 0, -2500);
  const st = baseState(5, [repairUnit("m_far", far)]);
  const u = st.units.find((x) => x.id === "z1");
  immobilize(u);
  const saved = JSON.parse(JSON.stringify(TE.serializeGameState(st)));
  delete saved.logisticsBySide;
  TE.resolveTurn(saved);
  assert.equal(Object.hasOwn(saved, "logisticsBySide"), false, "no empty logistics field is created");
  const withData = JSON.parse(JSON.stringify(TE.serializeGameState(saved)));
  const network = { nodes: [], routes: [], carriers: [], reserves: [], detached: [] };
  withData.logisticsBySide = { zsu: network };
  TE.resolveTurn(withData);
  assert.deepEqual(withData.logisticsBySide.zsu.reserves, []);
  assert.ok(withData.logisticsBySide.zsu, "existing logistics data is kept");
  // requirement change 2027-01-01: repair only on player order per user
  assert.equal(saved.repairDispatch, undefined, "no automatic dispatch");
  assert.equal(saved.units.find((x) => x.id === "m_far").route ?? null, null);
});

test("repair dispatch is deterministic", () => {
  const run = () => {
    const far = offsetMeters(ANCHOR, 0, -3000);
    const st = baseState(8, [repairUnit("m_far", far)]);
    immobilize(st.units.find((x) => x.id === "z1"));
    for (let i = 0; i < 8; i++) TE.resolveTurn(st);
    return JSON.stringify(TE.serializeGameState(st));
  };
  assert.equal(run(), run());
});
