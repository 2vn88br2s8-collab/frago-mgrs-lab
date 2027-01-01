import test from "node:test";
import assert from "node:assert/strict";
import * as Q from "../src/quick_battle.js";
import * as TQ from "../src/logistics_task_queue.js";
import * as TE from "../src/turn_engine.js";
import { classifyVehicleState, requestRepair } from "../src/vehicle_recovery.js";

function battle(control = "human") {
  const setup = Q.createDefaultSandboxSetup({
    sides: {
      zsu: { control },
      rf: { control: "ai" },
    },
  });
  const sc = Q.buildSandboxScenario(setup);
  const gs = TE.createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  Q.applySandboxScenarioToState(gs, sc);
  gs.controllers.zsu = control;
  return gs;
}
const unit = (gs, id) => {
  const u = gs.units.find((x) => x.id === id);
  assert.ok(u, id);
  return u;
};
const tasks = (gs, side = "zsu") => gs.logisticsTasksBySide?.[side]?.tasks ?? [];

function removeAssets(gs, side = "zsu") {
  const net = gs.logisticsBySide[side];
  net.carriers = [];
  net.reserves = [];
  for (const u of gs.units) {
    if (u.side !== side) continue;
    delete u.designatedReserve;
    if (u.structureRole === "maintenance" || u.structureRole === "repair_base") u.structureRole = "logistics";
  }
}

const CASES = [
  ["evac_casualties", "Нет эвакуационного средства"],
  ["recrew_vehicle", "Нет резерва для замены экипажа"],
  ["repair", "Нет ремонтного подразделения"],
  ["recover_vehicle", "Нет ремонтного подразделения"],
  ["supply_ammo", "Нет транспорта для подвоза"],
  ["supply_fuel", "Нет транспорта для подвоза"],
  ["supply_water_rations", "Нет транспорта для подвоза"],
];

test("повреждённая подвижная машина не получает задачу ремонта", () => {
  for (const side of ["zsu", "rf"]) {
    const gs = battle();
    const u = unit(gs, side + "_mr1_pl1_sq1");
    u.damageState = { hullHp: 60, components: { weapon: { status: "damaged" } } };
    u.damaged = true;
    assert.equal(classifyVehicleState(u), "operational");
    TQ.stepLogisticsRequestsTurn(gs, { turn: 1 });
    assert.deepEqual(tasks(gs, side).filter((t) => t.targetUnitId === u.id && ["repair", "recover_vehicle"].includes(t.kind)), []);
  }
});

test("обездвиженная машина получает recover_vehicle, которое исполнитель может отремонтировать", () => {
  const gs = battle();
  const u = unit(gs, "zsu_mr1_pl1_sq1");
  u.stage = "immobilized";
  u.damageState = { hullHp: 60 };
  TQ.generateLogisticsRequests(gs, "zsu");
  const ts = tasks(gs).filter((t) => t.targetUnitId === u.id);
  assert.deepEqual(ts.map((t) => t.kind), ["recover_vehicle"]);
  const m = unit(gs, "zsu_rmtz_vtz");
  m.position = { ...u.position };
  const r = requestRepair(u, m);
  assert.equal(r.ok, true, r.reasonRu);
});

for (const control of ["human", "ai"]) {
  test("причины отсутствия средств по видам задач: " + control, () => {
    const gs = battle(control);
    removeAssets(gs);
    const specs = CASES.map(([kind], i) => ({
      kind, targetUnitId: "zsu_mr1_pl1_sq" + (i + 1), cargo: kind === "recrew_vehicle" ? { recrewCount: 1 } : {},
      reasonRu: "Исходная потребность.",
    }));
    specs[1].targetUnitId = "zsu_mr1_pl1_sq1";
    const r = TQ.generateLogisticsRequests(gs, "zsu", { specs });
    assert.equal(r.created.length, CASES.length);
    for (const [kind, reason] of CASES) {
      const t = tasks(gs).find((x) => x.kind === kind);
      assert.equal(t.status, "pending", kind);
      assert.equal(t.reasonRu, reason, kind);
      assert.equal(TQ.listEligibleAssetsForTask(gs, "zsu", t.id).some((a) => a.ok), false, kind);
    }
    assert.equal(r.created.find((t) => t.kind === "evac_casualties").reasonRu, "Нет эвакуационного средства");
  });
}

test("все подходящие средства заняты; причина снимается после назначения и при освобождении", () => {
  const gs = battle("human");
  const net = gs.logisticsBySide.zsu;
  const truck = net.carriers.find((c) => c.id === "zsu_rmtz_transport#0");
  assert.ok(truck);
  net.carriers = [truck];
  const specs = ["zsu_mr1_pl1_sq1", "zsu_mr1_pl1_sq2"].map((targetUnitId) => ({
    kind: "supply_fuel", targetUnitId, cargo: { fuelLiters: 10 }, reasonRu: "Топливо ниже порога заявки.",
  }));
  TQ.generateLogisticsRequests(gs, "zsu", { specs });
  const [a, b] = tasks(gs);
  assert.equal(a.reasonRu, "Топливо ниже порога заявки.");
  assert.equal(TQ.assignLogisticsTask(gs, "zsu", a.id, truck.id).ok, true);
  TQ.generateLogisticsRequests(gs, "zsu", { specs: [] });
  assert.equal(b.status, "pending");
  assert.equal(b.reasonRu, "Все подходящие средства заняты");

  // Освободившееся средство снимает причину ожидания, не назначая задачу игроку.
  a.status = "done";
  TQ.generateLogisticsRequests(gs, "zsu", { specs: [] });
  assert.equal(b.status, "pending");
  assert.equal(b.reasonRu, "Топливо ниже порога заявки.");
  assert.equal("requestReasonRu" in b, false);

  net.carriers = [];
  TQ.generateLogisticsRequests(gs, "zsu", { specs: [] });
  assert.equal(b.reasonRu, "Нет транспорта для подвоза");
  net.carriers = [truck];
  const assigned = TQ.assignLogisticsTask(gs, "zsu", b.id, truck.id);
  assert.equal(assigned.ok, true, assigned.reasonRu);
  assert.equal(b.status, "assigned");
  assert.equal(b.reasonRu, "Топливо ниже порога заявки.");
  assert.equal("requestReasonRu" in b, false);
});

test("ИИ: занятость и снятие причины при автоматическом назначении", () => {
  const gs = battle("ai");
  const net = gs.logisticsBySide.zsu;
  const truck = net.carriers.find((c) => c.id === "zsu_rmtz_transport#0");
  net.carriers = [truck];
  const specs = ["zsu_mr1_pl1_sq1", "zsu_mr1_pl1_sq2"].map((targetUnitId) => ({
    kind: "supply_fuel", targetUnitId, cargo: { fuelLiters: 10 }, reasonRu: "Топливо ниже порога заявки.",
  }));
  TQ.generateLogisticsRequests(gs, "zsu", { specs });
  const [a, b] = tasks(gs);
  assert.equal(a.status, "assigned");
  assert.equal(b.status, "pending");
  assert.equal(b.reasonRu, "Все подходящие средства заняты");
  a.status = "done";
  TQ.generateLogisticsRequests(gs, "zsu", { specs: [] });
  assert.equal(b.status, "assigned");
  assert.equal(b.reasonRu, "Топливо ниже порога заявки.");
  assert.equal("requestReasonRu" in b, false);
});

test("повторный вызов не переписывает неизменную причину; шаг без новых потребностей тоже обновляет её", () => {
  const gs = battle("human");
  const carriers = gs.logisticsBySide.zsu.carriers;
  gs.logisticsBySide.zsu.carriers = [];
  const u = unit(gs, "zsu_mr1_pl1_sq1");
  u.fuelPct = 10;
  TQ.stepLogisticsRequestsTurn(gs, { turn: 1 });
  const t = tasks(gs).find((x) => x.kind === "supply_fuel");
  assert.equal(t.reasonRu, "Нет транспорта для подвоза");

  let writes = 0;
  for (const key of ["reasonRu", "requestReasonRu"]) {
    let value = t[key];
    Object.defineProperty(t, key, {
      configurable: true, enumerable: true,
      get() { return value; },
      set(v) { writes++; value = v; },
    });
  }
  const before = JSON.stringify(gs.logisticsTasksBySide);
  TQ.stepLogisticsRequestsTurn(gs, { turn: 1 });
  TQ.generateLogisticsRequests(gs, "zsu");
  assert.equal(writes, 0);
  assert.equal(JSON.stringify(gs.logisticsTasksBySide), before);

  for (const key of ["reasonRu", "requestReasonRu"]) {
    const value = t[key];
    delete t[key];
    t[key] = value;
  }
  u.fuelPct = 100;
  gs.logisticsBySide.zsu.carriers = carriers;
  const r = TQ.stepLogisticsRequestsTurn(gs, { turn: 2 });
  assert.deepEqual(r.created, []);
  assert.equal(t.status, "pending");
  assert.equal(t.reasonRu, "Топливо ниже порога заявки.");
  assert.equal("requestReasonRu" in t, false);
});

test("сторона игрока получает причину без назначения", () => {
  const gs = battle("human");
  removeAssets(gs);
  const u = unit(gs, "zsu_mr1_pl1_sq1");
  u.stage = "immobilized";
  TQ.stepLogisticsRequestsTurn(gs, { turn: 1 });
  const t = tasks(gs).find((x) => x.kind === "recover_vehicle");
  assert.equal(t.status, "pending");
  assert.equal(t.assignedAssetId, undefined);
  assert.equal(t.reasonRu, "Нет ремонтного подразделения");

  unit(gs, "zsu_rmtz_vtz").structureRole = "maintenance";
  TQ.stepLogisticsRequestsTurn(gs, { turn: 2 });
  assert.equal(t.status, "pending");
  assert.equal(t.assignedAssetId, undefined);
  assert.equal(t.reasonRu, "Машина обездвижена: требуется эвакуация или ремонт.");
});
