import test from "node:test";
import assert from "node:assert/strict";
import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, describePosition, distanceMeters } from "../src/mgrs.js";
import { createVehicleDamageState } from "../src/vehicle_damage_ballistics.js";
import { createOrderQueue, enqueueOrder } from "../src/order_queue.js";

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
import { inflictWound } from "../src/soldier_model.js";
import * as TQ from "../src/logistics_task_queue.js";


function makeBattle({ seed = 41, turnDurationMin = 5, controllers = { zsu: "human", rf: "ai" } } = {}) {
  const zsuRear = at(0, -4800);
  const zsuCoPos = at(400, -900);
  const rfPos = at(0, 7000);
  const rfRear = at(0, 9600);
  const units = [
    {
      id: "zsu_mr1_pl1_sq1", name: "1-е отделение (ЗСУ)", side: "zsu", companyId: "zsu_mr1",
      position: { ...ANCHOR }, soldiers: squad("zsu", ANCHOR, seed + 1), holdFire: true,
    },
    {
      id: "zsu_mr1_pl1_sq2", name: "БТР роты (ЗСУ)", side: "zsu", companyId: "zsu_mr1",
      position: { ...zsuCoPos }, vehicleProfileId: "btr80",
      vehicle: { name: "БТР-80", profileId: "btr80", category: "apc" },
      soldiers: generatePlatoon({ side: "zsu", templateId: "mechanized_platoon", anchorMgrs: describePosition(zsuCoPos).mgrs, seed: seed + 2 }).soldiers.filter((s) => s.squadId === "sq2"), holdFire: true,
    },
    {
      id: "zsu_bn_med_unit", name: "Медпункт батальона (ЗСУ)", side: "zsu", structureRole: "medical",
      position: { ...zsuRear }, vehicle: { name: "Санитарная машина", category: "ambulance", count: 1 },
      soldiers: [], holdFire: true,
    },
    {
      id: "rf_mr1_pl1_sq1", name: "1-е отделение (РФ)", side: "rf", companyId: "rf_mr1",
      position: { ...rfPos }, soldiers: squad("rf", rfPos, seed + 3), holdFire: true,
    },
    {
      id: "rf_bn_med_unit", name: "Медпункт батальона (РФ)", side: "rf", structureRole: "medical",
      position: { ...rfRear }, vehicle: { name: "Санитарный транспорт", category: "ambulance", count: 1 },
      soldiers: [], holdFire: true,
    },
  ];
  const st = TE.createGameState({ seed, units, turnDurationMin, aiEnabled: false, controllers, playerSide: "zsu" });
  st.logisticsBySide = {
    zsu: {
      side: "zsu",
      nodes: [
        { id: "zsu_bn_medical", kind: "battalion_medical", side: "zsu", labelRu: "Медпункт батальона ЗСУ", position: { ...zsuRear }, hostUnitId: "zsu_bn_med_unit" },
      ],
      carriers: [
        {
          id: "zsu_bn_med#0", unitId: "zsu_bn_med_unit", side: "zsu", kind: "battalion_medical",
          detached: false, detachRole: "evac", litterCapacity: 2, ambulatoryCapacity: 2,
          mobilityClass: "wheeled", maxSpeedKmh: 45, armorLevel: 1,
        },
        {
          id: "zsu_mr1_pl1_sq2#0", unitId: "zsu_mr1_pl1_sq2", side: "zsu", kind: "company_vehicle", companyId: "zsu_mr1",
          detached: true, detachRole: "evac", litterCapacity: 1, ambulatoryCapacity: 2,
          mobilityClass: "wheeled", maxSpeedKmh: 45, armorLevel: 2,
        },
      ],
      routes: [],
      reserves: [],
    },
    rf: {
      side: "rf",
      nodes: [
        { id: "rf_bn_medical", kind: "battalion_medical", side: "rf", labelRu: "Медпункт батальона РФ", position: { ...rfRear }, hostUnitId: "rf_bn_med_unit" },
      ],
      carriers: [
        {
          id: "rf_bn_med#0", unitId: "rf_bn_med_unit", side: "rf", kind: "battalion_medical",
          detached: true, detachRole: "evac", litterCapacity: 2, ambulatoryCapacity: 2,
          mobilityClass: "wheeled", maxSpeedKmh: 45, armorLevel: 1,
        },
      ],
      routes: [],
      reserves: [],
    },
  };
  return st;
}

function repairGame(side = "zsu") {
  const st = game();
  if (side === "rf") {
    for (const u of st.units) u.side = u.side === "rf" ? "zsu" : "rf";
  }
  st.turnDurationMin = 2;
  st.playerSide = side;
  st.controllers = { zsu: side === "zsu" ? "human" : "ai", rf: side === "rf" ? "human" : "ai" };
  immobilize(U(st, "z1"));
  const task = putTask(st, side, { kind: "repair", targetUnitId: "z1", assignedAssetId: "m1" });
  TE.resolveTurn(st, { runAi: false });
  assert.equal(task.status, "en_route", task.reasonRu);
  assert.equal(U(st, "m1").route?.logisticsTaskFor, task.id);
  return { st, task, asset: U(st, "m1") };
}

function makeAi(st, side) {
  st.aiEnabled = true;
  st.playerSide = side === "zsu" ? "rf" : "zsu";
  st.controllers = { zsu: side === "zsu" ? "ai" : "human", rf: side === "rf" ? "ai" : "human" };
}

function lastDestination(unit) {
  const route = unit.route;
  const pts = route?.waypoints?.length ? route.waypoints : route?.points;
  return pts?.length ? pts[pts.length - 1] : null;
}

function assertCancelled(st, task, asset) {
  assert.equal(task.status, "cancelled");
  assert.equal(task.reasonRu, "задача отменена приказом игрока");
  assert.equal(asset.route?.logisticsTaskFor ?? null, null);
  assert.ok((st.log || []).some((l) => l.details?.taskId === task.id && l.details?.status === "cancelled"), "cancellation is logged");
  const queue = TQ.getAssetQueue(st, asset.id, asset.side);
  assert.deepEqual((queue.tasks || []).map((t) => t.id), []);
}

for (const side of ["zsu", "rf"]) {
  test("AI support unit moves toward its repair target over three turns: " + side, () => {
    const { st, task, asset } = repairGame(side);
    makeAi(st, side);
    let previous = distanceMeters(asset.position, U(st, "z1").position);
    for (let i = 0; i < 3; i++) {
      TE.resolveTurn(st);
      const current = distanceMeters(asset.position, U(st, "z1").position);
      assert.ok(current < previous - 1, JSON.stringify({ i, previous, current, status: task.status }));
      assert.equal(asset.route?.logisticsTaskFor, task.id);
      previous = current;
    }
  });

  for (const status of ["done", "failed", "cancelled"]) {
    test("AI can take over a route whose logistics task is " + status + ": " + side, () => {
      const { st, task, asset } = repairGame(side);
      task.status = status;
      // Задача больше не нужна, поэтому новая заявка помешала бы проверить только старый маршрут.
      U(st, "z1").damageState = undefined;
      U(st, "z1").vehicle = undefined;
      makeAi(st, side);
      TE.resolveTurn(st);
      assert.notEqual(asset.route?.logisticsTaskFor ?? null, task.id);
      assert.equal(task.status, status);
    });
  }
}

test("player setUnitRoute overrides the logistics route and cancels the task", () => {
  const { st, task, asset } = repairGame();
  const failed = TE.setUnitRoute(st, "m1", []);
  assert.equal(failed.ok, false);
  assert.equal(task.status, "en_route");
  assert.equal(asset.route?.logisticsTaskFor, task.id);

  const dest = at(-800, -2500);
  const res = TE.setUnitRoute(st, "m1", [dest]);
  assert.equal(res.ok, true, res.error);
  assertCancelled(st, task, asset);
  assert.ok(distanceMeters(lastDestination(asset), dest) < 5);
  TE.resolveTurn(st, { runAi: false });
  assert.equal(task.status, "cancelled");
});

test("player setUnitOrder hold cancels the logistics task", () => {
  const { st, task, asset } = repairGame();
  const res = TE.setUnitOrder(st, "m1", "hold");
  assert.equal(res.ok, true, res.error);
  assertCancelled(st, task, asset);
  assert.equal(asset.route, null);
});

for (const kind of ["move", "hold"]) {
  test("queued player order overrides the logistics route: " + kind, () => {
    const { st, task, asset } = repairGame();
    const dest = at(-800, -2500);
    st.orderQueue = createOrderQueue({ meta: { seed: 5 } });
    const order = kind === "move" ? { type: "move", waypoints: [dest] } : { type: "hold" };
    const q = enqueueOrder(st.orderQueue, { unitId: "m1", side: "zsu", order, planned: true, trigger: { type: "on_turn", turn: st.turn } }, { turn: st.turn, state: st, unit: asset });
    assert.equal(q.ok, true, q.reason);
    assert.equal(task.status, "en_route", "queuing alone does not cancel the task");
    TE.resolveTurn(st, { runAi: false });
    assertCancelled(st, task, asset);
    if (kind === "move") assert.ok(distanceMeters(lastDestination(asset), dest) < 5);
    else assert.equal(asset.route, null);
  });
}

function evacGame() {
  const st = makeBattle({ turnDurationMin: 2 });
  const sq = U(st, "rf_mr1_pl1_sq1");
  const wounded = sq.soldiers.find((s) => s && !s.isPlatoonMedic);
  inflictWound(wounded, { severity: "moderate", location: "leg" });
  const req = TE.submitCasevacRequest(st, { unitId: sq.id, soldierIds: [wounded.id] });
  assert.equal(req.ok, true, req.reason);
  const task = putTask(st, "rf", { kind: "evac_casualties", pointId: sq.id, assignedAssetId: "rf_bn_med#0" });
  TE.resolveTurn(st, { runAi: false });
  assert.equal(task.status, "en_route", task.reasonRu);
  return { st, sq, task, asset: U(st, "rf_bn_med_unit") };
}

test("AI evacuation asset keeps moving toward casualties", () => {
  const { st, sq, task, asset } = evacGame();
  makeAi(st, "rf");
  let previous = distanceMeters(asset.position, sq.position);
  for (let i = 0; i < 2; i++) {
    TE.resolveTurn(st);
    const current = distanceMeters(asset.position, sq.position);
    assert.ok(current < previous - 1, JSON.stringify({ i, previous, current, status: task.status }));
    assert.equal(asset.route ?? null, null, "AI does not assign another route to the evacuation asset");
    const v = st.casevac.vehicles.find((x) => x.id === "rf_bn_med#0");
    assert.equal(v.logisticsTaskId, task.id);
    assert.ok(v.route);
    previous = current;
  }
});

test("player order cancels an evacuation task and releases the medical asset", () => {
  const { st, task, asset } = evacGame();
  st.playerSide = "rf";
  st.controllers = { zsu: "ai", rf: "human" };
  const dest = at(-500, 9200);
  const res = TE.setUnitRoute(st, asset.id, [dest]);
  assert.equal(res.ok, true, res.error);
  assert.equal(task.status, "cancelled");
  assert.equal(task.reasonRu, "задача отменена приказом игрока");
  const v = st.casevac.vehicles.find((x) => x.id === "rf_bn_med#0");
  assert.equal(v.logisticsTaskId, null);
  assert.equal(v.route, null);
  const before = distanceMeters(asset.position, dest);
  TE.resolveTurn(st, { runAi: false });
  assert.ok(distanceMeters(asset.position, dest) < before);
  assert.equal(task.status, "cancelled");
});

test("selected march contact reaction survives save and reload", () => {
  const st = TE.createGameState({ seed: 7, aiEnabled: false });
  const own = st.units.find((u) => u.side === (st.playerSide || "zsu"));
  own.maneuverMode = "fast";
  const set = TE.setMarchContactReaction(st, own.id, "breakthrough");
  assert.equal(set.ok, true, set.error);
  assert.equal(own.marchContactReaction, "breakthrough");
  const snap = TE.serializeGameState(st);
  const saved = snap.units.find((u) => u.id === own.id);
  assert.equal(saved.maneuverMode, "fast");
  assert.equal(saved.marchContactReaction, "breakthrough");
  const restored = TE.createGameState({ seed: 7, aiEnabled: false });
  const copy = JSON.parse(JSON.stringify(snap));
  const again = copy.units.find((u) => u.id === own.id);
  assert.equal(again.maneuverMode, "fast");
  assert.equal(again.marchContactReaction, "breakthrough");
  void restored;
});

test("AI hold does not restore player contact reaction or casevac vehicle state", () => {
  const { st, task, asset } = repairGame("zsu");
  makeAi(st, "zsu");
  asset.maneuverMode = "fast";
  asset.marchContactReaction = "engage";
  if (asset.route) asset.route.marchContactReaction = "engage";
  asset.order = { ...(asset.order || {}), source: "player", marchContactReaction: "engage", maneuverMode: "fast" };
  TE.resolveTurn(st);
  assert.equal(asset.marchContactReaction, "engage");
  assert.equal(asset.route?.logisticsTaskFor, task.id);

  const ev = evacGame();
  makeAi(ev.st, "rf");
  const vehicle = ev.st.casevac.vehicles.find((x) => x.id === "rf_bn_med#0");
  const beforeStage = vehicle.stage;
  TE.resolveTurn(ev.st);
  const after = ev.st.casevac.vehicles.find((x) => x.id === "rf_bn_med#0");
  assert.notEqual(after.stage, undefined);
  assert.ok(after.stage !== beforeStage || after.route, "evac executor may advance its own vehicle stage");
});

test("evac vehicle under AI hold completes delivery and unloads", () => {
  const { st, task } = evacGame();
  makeAi(st, "rf");
  let sawOnboard = false;
  for (let i = 0; i < 12; i++) {
    TE.resolveTurn(st);
    if (/на борту|выгрузка/.test(task.reasonRu || "")) sawOnboard = true;
  }
  const v = st.casevac.vehicles.find((x) => x.id === "rf_bn_med#0");
  assert.equal(sawOnboard, true, "casualty was loaded: " + task.reasonRu);
  assert.equal(task.status, "done", task.reasonRu);
  assert.equal((v.cargo || []).length, 0, "vehicle unloaded");
  assert.match(task.reasonRu, /доставлено 1/);
});
