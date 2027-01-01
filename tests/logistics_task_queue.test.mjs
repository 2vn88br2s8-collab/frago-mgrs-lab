import test from "node:test";
import assert from "node:assert/strict";
import * as Q from "../src/quick_battle.js";
import * as TQ from "../src/logistics_task_queue.js";
import * as TE from "../src/turn_engine.js";

function battle(mut) {
  const setup = Q.createDefaultSandboxSetup();
  if (mut) mut(setup);
  const sc = Q.buildSandboxScenario(setup);
  const gs = TE.createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  Q.applySandboxScenarioToState(gs, sc);
  return gs;
}

function lowFuel(gs, id) {
  const u = gs.units.find((x) => x.id === id);
  assert.ok(u, id);
  u.fuelPct = 10;
}

test("реэкспорт из quick_battle", () => {
  for (const f of ["generateLogisticsRequests", "assignLogisticsTask", "setLogisticsTaskPriority", "reorderLogisticsTask", "cancelLogisticsTask", "getAssetQueue"]) {
    assert.equal(typeof Q[f], "function", f);
  }
});

test("ленивое создание: пустая очередь ничего не пишет", () => {
  const gs = battle();
  assert.equal("logisticsTasksBySide" in gs, false);
  const r = TQ.generateLogisticsRequests(gs, "zsu");
  assert.equal(r.ok, true);
  assert.equal(r.created.length, 0);
  assert.equal("logisticsTasksBySide" in gs, false);
  TQ.getLogisticsTasks(gs, "zsu");
  Q.getLogisticsDashboard(gs, "zsu");
  assert.equal("logisticsTasksBySide" in gs, false);
});

test("дедупликация по цели и виду; решённая потребность не отменяет задачу", () => {
  const gs = battle();
  lowFuel(gs, "zsu_mr1_pl1_sq1");
  const a = TQ.generateLogisticsRequests(gs, "zsu");
  assert.equal(a.created.length, 1);
  assert.equal(a.created[0].status, "pending");
  assert.equal(a.created[0].kind, "supply_fuel");
  const b = TQ.generateLogisticsRequests(gs, "zsu");
  assert.equal(b.created.length, 0);
  assert.equal(TQ.getLogisticsTasks(gs, "zsu").tasks.length, 1);
  gs.units.find((u) => u.id === "zsu_mr1_pl1_sq1").fuelPct = 100;
  TQ.generateLogisticsRequests(gs, "zsu");
  const t = TQ.getLogisticsTasks(gs, "zsu").tasks;
  assert.equal(t.length, 1);
  assert.equal(t[0].status, "pending");
});

test("сторона игрока: нет автоназначения и нет автовыделенных машин", () => {
  const gs = battle();
  assert.equal(gs.controllers.zsu, "human");
  const net = gs.logisticsBySide.zsu;
  assert.equal(net.carriers.filter((c) => c.detached).length, 0);
  assert.equal(net.routes.length, 0);
  lowFuel(gs, "zsu_mr2_pl1_sq1");
  TQ.generateLogisticsRequests(gs, "zsu");
  const tasks = TQ.getLogisticsTasks(gs, "zsu").tasks;
  assert.ok(tasks.length >= 1);
  assert.ok(tasks.every((t) => t.status === "pending" && t.assignedAssetId === undefined));
});

test("сторона ИИ: автовыделение санитаров сохранено и назначение по замыслу", () => {
  const gs = battle();
  assert.equal(gs.controllers.rf, "ai");
  assert.equal(gs.logisticsBySide.rf.carriers.filter((c) => c.kind === "battalion_medical" && c.detached).length, 2);
  lowFuel(gs, "rf_mr1_pl1_sq1");
  const r = TQ.generateLogisticsRequests(gs, "rf");
  assert.ok(r.assigned.length >= 1);
  const t = TQ.getLogisticsTasks(gs, "rf").tasks.find((x) => x.kind === "supply_fuel");
  assert.equal(t.status, "assigned");
  assert.ok(t.assignedAssetId);
});

test("ИИ: оборона ставит эвакуацию и ремонт раньше, атака — БК и топливо", () => {
  const order = Q.LOGISTICS_TASK_QUEUE_DATA.aiAutoAssign;
  assert.equal(order.tag, "допущение");
  assert.ok(order.defence.indexOf("evac_casualties") < order.defence.indexOf("supply_ammo"));
  assert.ok(order.defence.indexOf("repair") < order.defence.indexOf("supply_fuel"));
  assert.ok(order.attack.indexOf("supply_ammo") < order.attack.indexOf("evac_casualties"));
  assert.ok(order.attack.indexOf("supply_fuel") < order.attack.indexOf("repair"));

  // Одна машина обеспечения и две заявки: ремонт и топливо. Порядок назначения зависит от замысла.
  const run = (type) => {
    const gs = battle((s) => { s.sides.rf.control = "human"; s.sides.zsu.control = "ai"; });
    gs.sideTasks.zsu.type = type;
    const q = { side: "zsu", nextSeq: 3, tasks: [
      { id: "zsu_lt_0001", kind: "evac_casualties", targetUnitId: "zsu_mr1_pl1_sq1", createdTurn: 1, status: "pending", priority: "normal", order: 1, reasonRu: "" },
      { id: "zsu_lt_0002", kind: "supply_fuel", targetUnitId: "zsu_mr1_pl1_sq2", createdTurn: 1, status: "pending", priority: "normal", order: 2, reasonRu: "" },
    ] };
    gs.logisticsTasksBySide = { zsu: q };
    // Оставить одно ремонтное средство и одну машину обеспечения, чтобы выбор был виден.
    const net = gs.logisticsBySide.zsu;
    net.carriers = net.carriers.filter((c) => c.id === "zsu_mr1_pl1_sq2#0");
    net.carriers[0].detached = true;
    net.carriers[0].detachRole = "both";
    for (const u of gs.units) if (u.side === "zsu" && u.structureRole === "repair_base") u.structureRole = "none";
    TQ.generateLogisticsRequests(gs, "zsu");
    return Object.fromEntries(q.tasks.map((t) => [t.kind, t.assignedAssetId ?? null]));
  };
  const def = run("defense");
  const atk = run("attack");
  assert.equal(def.evac_casualties, "zsu_mr1_pl1_sq2#0");
  assert.equal(def.supply_fuel, null);
  assert.equal(atk.supply_fuel, "zsu_mr1_pl1_sq2#0");
  assert.equal(atk.evac_casualties, null);
});

test("проверка назначения: вид средства, выделение, уничтожение, потеря экипажа", () => {
  const gs = battle();
  lowFuel(gs, "zsu_mr1_pl1_sq1");
  TQ.generateLogisticsRequests(gs, "zsu");
  const id = TQ.getLogisticsTasks(gs, "zsu").tasks[0].id;
  assert.equal(TQ.assignLogisticsTask(gs, "zsu", id, "zsu_med#0").ok, false, "санитар не возит топливо");
  assert.equal(TQ.assignLogisticsTask(gs, "zsu", id, "zsu_rmtz_vtz").ok, false, "ремонтники не возят топливо");
  const notDetached = TQ.assignLogisticsTask(gs, "zsu", id, "zsu_mr1_pl1_sq2#0");
  assert.equal(notDetached.ok, false, "невыделенная машина роты");
  const truck = TQ.assignLogisticsTask(gs, "zsu", id, "zsu_rmtz_transport#0");
  assert.equal(truck.ok, true, truck.reasonRu);
  assert.equal(truck.task.status, "assigned");

  const net = gs.logisticsBySide.zsu;
  net.carriers.find((c) => c.id === "zsu_rmtz_transport#1").vehicleState = "destroyed";
  assert.equal(TQ.assignLogisticsTask(gs, "zsu", id, "zsu_rmtz_transport#1").ok, false);
  const crew = gs.units.find((u) => u.id === "zsu_rmtz_depot");
  crew.crewAlive = 0;
  assert.equal(TQ.assignLogisticsTask(gs, "zsu", id, "zsu_rmtz_depot#0").ok, false);
});

test("машины роты: только своя рота, бронегруппа батальона — любая", () => {
  const gs = battle();
  lowFuel(gs, "zsu_mr1_pl1_sq1");
  TQ.generateLogisticsRequests(gs, "zsu");
  const id = TQ.getLogisticsTasks(gs, "zsu").tasks.find((t) => t.targetUnitId === "zsu_mr1_pl1_sq1").id;
  const net = gs.logisticsBySide.zsu;
  const own = net.carriers.find((c) => c.id === "zsu_mr1_pl1_sq2#0");
  const other = net.carriers.find((c) => c.id === "zsu_mr2_pl1_sq1#0");
  own.detached = true; own.detachRole = "supply";
  other.detached = true; other.detachRole = "supply";
  assert.equal(TQ.assignLogisticsTask(gs, "zsu", id, own.id).ok, true);
  const bad = TQ.assignLogisticsTask(gs, "zsu", id, other.id);
  assert.equal(bad.ok, false);
  assert.match(bad.reasonRu, /другой роты/);
  net.reserves.push({ id: "bg_bn", kind: "armour_battalion", memberIds: [other.unitId] });
  const ok = TQ.assignLogisticsTask(gs, "zsu", id, other.id);
  assert.equal(ok.ok, true, ok.reasonRu);
  net.reserves[net.reserves.length - 1].kind = "armour_company";
  assert.equal(TQ.assignLogisticsTask(gs, "zsu", id, other.id).ok, false, "бронегруппа роты не даёт исключения");
});

test("приоритет, порядок, отмена", () => {
  const gs = battle();
  lowFuel(gs, "zsu_mr1_pl1_sq1");
  lowFuel(gs, "zsu_mr2_pl1_sq1");
  lowFuel(gs, "zsu_mr3_pl1_sq1");
  TQ.generateLogisticsRequests(gs, "zsu");
  const ids = TQ.getLogisticsTasks(gs, "zsu").tasks.map((t) => t.id);
  assert.equal(ids.length, 3);
  assert.equal(TQ.setLogisticsTaskPriority(gs, "zsu", ids[2], "urgent").ok, false);
  assert.equal(TQ.setLogisticsTaskPriority(gs, "zsu", ids[2], "high").ok, true);
  assert.equal(TQ.getLogisticsTasks(gs, "zsu").tasks[0].id, ids[2]);
  const ro = TQ.reorderLogisticsTask(gs, "zsu", ids[1], 1);
  assert.equal(ro.ok, true);
  assert.equal(ro.order[0], ids[1]);
  assert.equal(TQ.reorderLogisticsTask(gs, "zsu", ids[1], 0).ok, false);
  assert.equal(TQ.assignLogisticsTask(gs, "zsu", ids[0], "zsu_rmtz_transport#0").ok, true);
  assert.equal(TQ.getAssetQueue(gs, "zsu_rmtz_transport#0").tasks.length, 1);
  const c = TQ.cancelLogisticsTask(gs, "zsu", ids[0]);
  assert.equal(c.ok, true);
  assert.equal(c.task.status, "cancelled");
  assert.equal(TQ.getAssetQueue(gs, "zsu_rmtz_transport#0").tasks.length, 0);
  assert.equal(TQ.cancelLogisticsTask(gs, "zsu", ids[0]).ok, false);
});

test("задачи другой стороны недоступны", () => {
  const gs = battle();
  lowFuel(gs, "rf_mr1_pl1_sq1");
  TQ.generateLogisticsRequests(gs, "rf");
  const rfId = TQ.getLogisticsTasks(gs, "rf").tasks[0].id;
  assert.equal(TQ.assignLogisticsTask(gs, "zsu", rfId, "zsu_rmtz_transport#0").ok, false);
  assert.equal(TQ.cancelLogisticsTask(gs, "zsu", rfId).ok, false);
  assert.equal(TQ.setLogisticsTaskPriority(gs, "zsu", rfId, "high").ok, false);
  assert.equal(TQ.getAssetQueue(gs, "rf_rmtz_depot#0").ok, false);
  const d = JSON.stringify(Q.getLogisticsDashboard(gs, "zsu"));
  assert.ok(!d.includes(rfId));
  assert.ok(!d.includes('"rf_'));
});

test("дашборд показывает задачи и очереди средств своей стороны", () => {
  const gs = battle();
  lowFuel(gs, "zsu_mr1_pl1_sq1");
  TQ.generateLogisticsRequests(gs, "zsu");
  const id = TQ.getLogisticsTasks(gs, "zsu").tasks[0].id;
  TQ.assignLogisticsTask(gs, "zsu", id, "zsu_rmtz_transport#0");
  const d = Q.getLogisticsDashboard(gs, "zsu");
  assert.equal(d.needs.requestsAvailable, true);
  assert.equal(d.needs.requests.length, 1);
  assert.equal(d.needs.requests[0].id, id);
  assert.deepEqual(d.needs.assetQueues.map((q) => q.assetId), ["zsu_rmtz_transport#0"]);
});

test("детерминизм", () => {
  const run = () => {
    const gs = battle();
    lowFuel(gs, "zsu_mr1_pl1_sq1");
    lowFuel(gs, "rf_mr1_pl1_sq1");
    TQ.generateLogisticsRequests(gs, "zsu");
    TQ.generateLogisticsRequests(gs, "rf");
    return JSON.stringify([gs.logisticsTasksBySide, Q.getLogisticsDashboard(gs, "zsu").needs]);
  };
  assert.equal(run(), run());
});

// ------------------------------------------------------------------ recrew_vehicle

function recrewBattle(mut) {
  const gs = battle(mut);
  for (const side of ["zsu", "rf"]) {
    const target = gs.units.find((u) => u.id === side + "_mr1_pl1_sq1");
    target.crewAlive = 0;
    delete target.crew;
    target.damageState = { ...(target.damageState || {}), crew: [] };
    target.soldiers = [];
  }
  return gs;
}

function reserve(gs, id, kind, soldiers = 6) {
  const u = gs.units.find((x) => x.id === id);
  assert.ok(u, id);
  u.soldiers = Array.from({ length: soldiers }, (_, i) => ({ id: id + "_res_" + i, alive: true }));
  u.personnelCount = soldiers;
  if (kind === "designated") u.designatedReserve = true;
  else {
    const net = gs.logisticsBySide[u.side];
    net.reserves = net.reserves || [];
    const parent = u.parentNodeId || "";
    const m = /^(.*)_pl\d+$/.exec(parent);
    net.reserves.push({ id: "reserve_" + id, kind, side: u.side, memberIds: [id], memberOrigins: [{ unitId: id, companyId: m ? m[1] : null }] });
  }
  return u;
}

function vehicleTasks(gs, side, id) {
  return TQ.getLogisticsTasks(gs, side).tasks.filter((t) => t.targetUnitId === id && ["repair", "recover_vehicle", "recrew_vehicle"].includes(t.kind));
}

test("замена экипажа: погибший экипаж создаёт recrew_vehicle без дублей", () => {
  const gs = recrewBattle();
  const id = "zsu_mr1_pl1_sq1";
  TQ.generateLogisticsRequests(gs, "zsu");
  const tasks = vehicleTasks(gs, "zsu", id);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].kind, "recrew_vehicle");
  assert.equal(tasks[0].status, "pending");
  assert.equal(tasks[0].assignedAssetId, undefined);
  assert.deepEqual(tasks[0].cargo, { recrewCount: 3 });
  TQ.generateLogisticsRequests(gs, "zsu");
  assert.deepEqual(vehicleTasks(gs, "zsu", id), tasks);
  assert.ok(TQ.LOGISTICS_TASK_QUEUE_DATA.kinds.includes("recrew_vehicle"));
  assert.equal(TQ.LOGISTICS_TASK_QUEUE_DATA.kindLabelsRu.recrew_vehicle, "Замена экипажа");
});

test("замена экипажа: обездвиженная машина без экипажа получает обе задачи, уничтоженная — никаких", () => {
  const gs = recrewBattle();
  const id = "zsu_mr1_pl1_sq1";
  const u = gs.units.find((x) => x.id === id);
  u.stage = "immobilized";
  TQ.generateLogisticsRequests(gs, "zsu");
  TQ.generateLogisticsRequests(gs, "zsu");
  assert.deepEqual(vehicleTasks(gs, "zsu", id).map((t) => t.kind).sort(), ["recover_vehicle", "recrew_vehicle"]);

  const other = gs.units.find((x) => x.id === "zsu_mr2_pl1_sq1");
  other.soldiers = [];
  other.crewAlive = 3;
  other.stage = "immobilized";
  const destroyed = gs.units.find((x) => x.id === "zsu_mr3_pl1_sq1");
  destroyed.soldiers = [];
  destroyed.crewAlive = 0;
  destroyed.vehicleLost = true;
  TQ.generateLogisticsRequests(gs, "zsu");
  assert.deepEqual(vehicleTasks(gs, "zsu", other.id).map((t) => t.kind), ["recover_vehicle"]);
  assert.deepEqual(vehicleTasks(gs, "zsu", destroyed.id), []);
});

test("замена экипажа: резерв роты — только своя рота, резерв батальона — любая", () => {
  const gs = recrewBattle();
  const own = reserve(gs, "zsu_mr1_pl1_sq2", "zvrez_company");
  const other = reserve(gs, "zsu_mr2_pl1_sq2", "zvrez_company");
  const battalion = reserve(gs, "zsu_mr3_pl1_sq2", "zvrez_battalion");
  const plain = reserve(gs, "zsu_mr1_pl1_sq3", null);
  gs.logisticsBySide.zsu.reserves = gs.logisticsBySide.zsu.reserves.filter((g) => !g.memberIds.includes(plain.id));
  TQ.generateLogisticsRequests(gs, "zsu");
  const task = vehicleTasks(gs, "zsu", "zsu_mr1_pl1_sq1")[0];

  const bad = TQ.assignLogisticsTask(gs, "zsu", task.id, other.id);
  assert.equal(bad.ok, false);
  assert.match(bad.reasonRu, /Резерв роты/);
  const notReserve = TQ.assignLogisticsTask(gs, "zsu", task.id, plain.id);
  assert.equal(notReserve.ok, false);
  assert.match(notReserve.reasonRu, /ЗВРез/);
  assert.equal(TQ.assignLogisticsTask(gs, "zsu", task.id, "zsu_rmtz_vtz").ok, false);

  let ok = TQ.assignLogisticsTask(gs, "zsu", task.id, own.id);
  assert.equal(ok.ok, true, ok.reasonRu);
  assert.equal(ok.task.assignedAssetId, own.id);
  ok = TQ.assignLogisticsTask(gs, "zsu", task.id, battalion.id);
  assert.equal(ok.ok, true, ok.reasonRu);

  plain.designatedReserve = true;
  ok = TQ.assignLogisticsTask(gs, "zsu", task.id, plain.id);
  assert.equal(ok.ok, true, ok.reasonRu);

  const target = gs.units.find((u) => u.id === "zsu_mr1_pl1_sq1");
  const result = Q.recrewVehicle(target, plain, gs);
  assert.equal(result.ok, true, result.reasonRu);
});

test("замена экипажа: отказ при отсутствии живых солдат и для уничтоженной машины", () => {
  const gs = recrewBattle();
  const donor = reserve(gs, "zsu_mr1_pl1_sq2", "zvrez_company");
  TQ.generateLogisticsRequests(gs, "zsu");
  const task = vehicleTasks(gs, "zsu", "zsu_mr1_pl1_sq1")[0];

  donor.soldiers.forEach((s) => { s.alive = false; });
  let r = TQ.assignLogisticsTask(gs, "zsu", task.id, donor.id);
  assert.equal(r.ok, false);
  assert.match(r.reasonRu, /нет живых солдат/);
  donor.soldiers = [];
  donor.personnelCount = 0;
  r = TQ.assignLogisticsTask(gs, "zsu", task.id, donor.id);
  assert.equal(r.ok, false);
  assert.match(r.reasonRu, /нет живых солдат/);

  donor.personnelCount = 4;
  r = TQ.assignLogisticsTask(gs, "zsu", task.id, donor.id);
  assert.equal(r.ok, true, r.reasonRu);

  gs.units.find((u) => u.id === "zsu_mr1_pl1_sq1").vehicleLost = true;
  r = TQ.assignLogisticsTask(gs, "zsu", task.id, donor.id);
  assert.equal(r.ok, false);
  assert.match(r.reasonRu, /Уничтоженной машине/);

  const enemy = reserve(gs, "rf_mr1_pl1_sq2", "zvrez_battalion");
  assert.equal(TQ.assignLogisticsTask(gs, "zsu", task.id, enemy.id).ok, false);
});

test("замена экипажа: порядок видов у ИИ и автоназначение только для ИИ", () => {
  const order = TQ.LOGISTICS_TASK_QUEUE_DATA.aiAutoAssign;
  assert.equal(order.tag, "допущение");
  assert.equal(order.defence.indexOf("recrew_vehicle"), order.defence.indexOf("repair") + 1);
  assert.equal(order.attack.indexOf("recrew_vehicle"), order.attack.indexOf("supply_fuel") + 1);

  const gs = recrewBattle();
  reserve(gs, "zsu_mr1_pl1_sq2", "zvrez_company");
  const aiDonor = reserve(gs, "rf_mr1_pl1_sq2", "zvrez_company");
  TQ.generateLogisticsRequests(gs, "zsu");
  TQ.generateLogisticsRequests(gs, "rf");
  assert.equal(vehicleTasks(gs, "zsu", "zsu_mr1_pl1_sq1")[0].status, "pending");
  const ai = vehicleTasks(gs, "rf", "rf_mr1_pl1_sq1")[0];
  assert.equal(ai.kind, "recrew_vehicle");
  assert.equal(ai.status, "assigned");
  assert.equal(ai.assignedAssetId, aiDonor.id);
});

test("замена экипажа: cargo содержит число заменяемых солдат", () => {
  const gs = recrewBattle();
  const u = gs.units.find((x) => x.id === "zsu_mr1_pl1_sq1");
  u.soldiers = [
    { id: "dead_1", billetId: "driver_mechanic", alive: false },
    { id: "dead_2", billetId: "gunner_operator", alive: false },
  ];
  const other = gs.units.find((x) => x.id === "zsu_mr2_pl1_sq1");
  other.soldiers = [];
  other.crewAlive = 0;
  other.vehicleProfileId = "btr80";
  TQ.generateLogisticsRequests(gs, "zsu");
  assert.deepEqual(vehicleTasks(gs, "zsu", u.id)[0].cargo, { recrewCount: 2 });
  assert.deepEqual(vehicleTasks(gs, "zsu", other.id)[0].cargo, { recrewCount: 3 });
});

test("замена экипажа: группа резерва разрешается в одно подразделение по порядку id", () => {
  const gs = recrewBattle();
  const a = reserve(gs, "zsu_mr3_pl1_sq1", "designated", 1);
  const b = reserve(gs, "zsu_mr3_pl1_sq2", "designated", 6);
  const c = reserve(gs, "zsu_mr3_pl1_sq3", "designated", 6);
  delete a.designatedReserve; delete b.designatedReserve; delete c.designatedReserve;
  const net = gs.logisticsBySide.zsu;
  const group = { id: "reserve_group_test", kind: "zvrez_battalion", side: "zsu", memberIds: [c.id, b.id, a.id] };
  net.reserves.push(group);
  TQ.generateLogisticsRequests(gs, "zsu");
  const task = vehicleTasks(gs, "zsu", "zsu_mr1_pl1_sq1")[0];

  const r = TQ.assignLogisticsTask(gs, "zsu", task.id, group.id);
  assert.equal(r.ok, true, r.reasonRu);
  assert.equal(r.task.assignedAssetId, b.id);
  assert.equal(typeof r.task.assignedAssetId, "string");
  assert.equal("billet" in r.task, false);
  assert.equal(TQ.getAssetQueue(gs, b.id).tasks[0].id, task.id);

  gs.logisticsBySide.rf.reserves.push({ id: "enemy_reserve_group", kind: "zvrez_battalion", side: "rf", memberIds: ["rf_mr1_pl1_sq2"] });
  assert.equal(TQ.assignLogisticsTask(gs, "zsu", task.id, "enemy_reserve_group").ok, false);

  b.soldiers.forEach((s) => { s.alive = false; });
  c.soldiers.forEach((s) => { s.alive = false; });
  const none = TQ.assignLogisticsTask(gs, "zsu", task.id, group.id);
  assert.equal(none.ok, false);
  assert.match(none.reasonRu, /резерв/i);
  assert.equal(vehicleTasks(gs, "zsu", "zsu_mr1_pl1_sq1")[0].assignedAssetId, b.id);
});
