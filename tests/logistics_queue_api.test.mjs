import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as Q from "../src/quick_battle.js";
import * as TQ from "../src/logistics_task_queue.js";
import * as TE from "../src/turn_engine.js";
import { getLogisticsNetwork } from "../src/sandbox_logistics_network.js";
import { DEFAULT_REORDER_THRESHOLD } from "../src/logistics_economy.js";

function battle() {
  const sc = Q.buildSandboxScenario(Q.createDefaultSandboxSetup());
  const gs = TE.createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  Q.applySandboxScenarioToState(gs, sc);
  return gs;
}
const unit = (gs, id) => {
  const u = gs.units.find((x) => x.id === id);
  assert.ok(u, id);
  return u;
};
function clearNetwork(gs) {
  delete gs.logisticsBySide;
  if (gs.sandboxSetup) delete gs.sandboxSetup.logisticsBySide;
  if (gs.setup) delete gs.setup.logisticsBySide;
  if (gs.scenario?.setup) delete gs.scenario.setup.logisticsBySide;
}
function loseCrew(u) {
  u.crewAlive = 0;
  delete u.crew;
  u.damageState = { ...(u.damageState || {}), crew: [] };
  u.soldiers = [];
}
function needs(gs) {
  for (const s of ["zsu", "rf"]) {
    unit(gs, s + "_mr1_pl1_sq1").damageState = { hullHp: 60 };
    unit(gs, s + "_mr1_pl1_sq2").stage = "immobilized";
    loseCrew(unit(gs, s + "_mr2_pl1_sq1"));
    unit(gs, s + "_mr3_pl1_sq1").fuelPct = 10;
    gs.casevac.queue = gs.casevac.queue || [];
    gs.casevac.queue.push({
      requestId: "ev_" + s, side: s, unitId: s + "_mr3_pl1_sq2", status: "waiting",
      pickupPos: { ...unit(gs, s + "_mr3_pl1_sq2").position },
      casualties: [{ id: "c_" + s, status: "waiting" }],
    });
  }
  for (const s of ["zsu", "rf"]) {
    const d = unit(gs, s + "_mr2_pl1_sq2");
    d.designatedReserve = true;
    d.soldiers = Array.from({ length: 6 }, (_, i) => ({ id: d.id + "_reserve_" + i, alive: true }));
    d.personnelCount = 6;
  }
  gs.logisticsBySide.zsu.reserves.push({ id: "reserve_api", kind: "zvrez_battalion", side: "zsu", memberIds: ["zsu_mr2_pl1_sq2"] });
  return gs;
}
// Снимок сохраняет прототипы объектов состояния, например генератора случайных чисел.
function snapshot(state) {
  const copy = structuredClone(state);
  const seen = new WeakSet();
  const restore = (a, b) => {
    if (!a || !b || typeof a !== "object" || typeof b !== "object" || seen.has(a)) return;
    seen.add(a);
    Object.setPrototypeOf(b, Object.getPrototypeOf(a));
    for (const k of Object.keys(a)) restore(a[k], b[k]);
  };
  restore(state, copy);
  return copy;
}

const hash = (x) => createHash("sha256").update(JSON.stringify(x)).digest("hex");

test("экспорт новых функций из quick_battle", () => {
  assert.equal(Q.listEligibleAssetsForTask, TQ.listEligibleAssetsForTask);
  assert.equal(Q.stepLogisticsRequestsTurn, TQ.stepLogisticsRequestsTurn);
});

test("доступность средств совпадает с назначением для каждого средства и не меняет состояние", () => {
  const gs = needs(battle());
  const c = gs.logisticsBySide.zsu.carriers.find((x) => x.id === "zsu_mr1_pl1_sq2#0");
  if (c) { c.detached = true; c.detachRole = "both"; }
  TQ.stepLogisticsRequestsTurn(gs, { turn: 1 });
  const tasks = TQ.getLogisticsTasks(gs, "zsu").tasks;
  // requirement change 2027-01-01: repair only for immobilized (executor match) — повреждённая подвижная машина больше не даёт repair, видов заявок четыре.
  assert.ok(new Set(tasks.map((t) => t.kind)).size >= 4);

  const checkAll = () => {
    for (const t of TQ.getLogisticsTasks(gs, "zsu").tasks) {
      const before = snapshot(gs);
      const list = TQ.listEligibleAssetsForTask(gs, "zsu", t.id);
      assert.deepEqual(gs, before);
      assert.deepEqual(TQ.listEligibleAssetsForTask(gs, "zsu", t.id), list);
      assert.ok(list.length > 0);
      const firstBad = list.findIndex((x) => !x.ok);
      if (firstBad >= 0) assert.ok(list.slice(firstBad).every((x) => !x.ok));
      for (const ok of [true, false]) {
        const ids = list.filter((x) => x.ok === ok).map((x) => String(x.assetId));
        assert.deepEqual(ids, [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
      }
      for (const item of list) {
        assert.ok(!String(item.assetId).startsWith("rf_"));
        assert.equal(typeof item.reasonRu, "string");
        if (item.etaMin !== undefined) assert.ok(item.ok && Number.isFinite(item.etaMin) && item.etaMin >= 0);
        const copy = { ...gs, logisticsTasksBySide: structuredClone(gs.logisticsTasksBySide) };
        const assigned = TQ.assignLogisticsTask(copy, "zsu", t.id, item.assetId);
        assert.equal(item.ok, assigned.ok, t.kind + " " + item.assetId + ": " + item.reasonRu + " / " + assigned.reasonRu);
        if (!item.ok) assert.equal(item.reasonRu, assigned.reasonRu);
      }
    }
  };
  checkAll();

  const supply = tasks.find((t) => t.kind === "supply_fuel");
  assert.equal(TQ.assignLogisticsTask(gs, "zsu", supply.id, "zsu_rmtz_transport#0").ok, true);
  const other = gs.logisticsTasksBySide.zsu.tasks.find((t) => t.kind === "evac_casualties");
  other.status = "en_route";
  checkAll();

  const enemy = TQ.getLogisticsTasks(gs, "rf").tasks[0];
  assert.ok(enemy);
  const before = snapshot(gs);
  assert.deepEqual(TQ.listEligibleAssetsForTask(gs, "zsu", enemy.id), []);
  assert.deepEqual(TQ.listEligibleAssetsForTask(gs, "unknown", enemy.id), []);
  assert.deepEqual(gs, before);
});

test("первое открытие сводки создаёт сеть и показывает плечи детерминированно", () => {
  const results = [];
  for (let i = 0; i < 2; i++) {
    const gs = battle();
    clearNetwork(gs);
    const d = Q.getLogisticsDashboard(gs, "zsu");
    assert.equal(d.ok, true);
    assert.ok(gs.logisticsBySide?.zsu);
    assert.ok(d.routes.legs.length > 0);
    assert.equal(gs.logisticsTasksBySide, undefined);
    assert.ok(gs.logisticsBySide.zsu.carriers.every((c) => !c.detached));
    assert.ok(!JSON.stringify(d.routes).includes('"rf_'));
    const again = Q.getLogisticsDashboard(gs, "zsu");
    assert.deepEqual(again, d);

    const other = battle();
    clearNetwork(other);
    getLogisticsNetwork(other, "zsu");
    assert.deepEqual(gs.logisticsBySide.zsu, other.logisticsBySide.zsu);
    results.push(d);
  }
  assert.deepEqual(results[0], results[1]);

  const existing = battle();
  assert.equal(existing.logisticsBySide.zsu.routes.length, 0);
  assert.ok(Q.getLogisticsDashboard(existing, "zsu").routes.legs.length > 0);
  assert.equal(existing.logisticsBySide.zsu.routes.length, 0);
});

test("шаг заявок: все виды потребностей, повтор не создаёт дублей, игрок не получает автоназначений", () => {
  const gs = needs(battle());
  const first = TQ.stepLogisticsRequestsTurn(gs, { turn: 1 });
  assert.equal(first.ok, true);
  for (const s of ["zsu", "rf"]) {
    const ts = TQ.getLogisticsTasks(gs, s).tasks;
    const has = (kind, field, id) => ts.some((t) => t.kind === kind && t[field] === id);
    // requirement change 2027-01-01: repair only for immobilized (executor match)
    assert.equal(ts.some((t) => t.kind === "repair" && t.targetUnitId === s + "_mr1_pl1_sq1"), false, s + " повреждённая подвижная машина: repair не создаётся");
    assert.equal(ts.some((t) => t.targetUnitId === s + "_mr1_pl1_sq1" && (t.kind === "repair" || t.kind === "recover_vehicle")), false, s + " подвижная машина: нет задач ремонта или эвакуации");
    // параллельный случай: обездвиженная машина получает recover_vehicle
    assert.ok(has("recover_vehicle", "targetUnitId", s + "_mr1_pl1_sq2"), s + " recover");
    assert.equal(ts.some((t) => t.kind === "repair" && t.targetUnitId === s + "_mr1_pl1_sq2"), false, s + " обездвиженная: recover_vehicle, не repair");
    assert.ok(has("recrew_vehicle", "targetUnitId", s + "_mr2_pl1_sq1"), s + " recrew");
    assert.ok(has("supply_fuel", "targetUnitId", s + "_mr3_pl1_sq1"), s + " supply");
    assert.ok(has("evac_casualties", "pointId", s + "_mr3_pl1_sq2"), s + " evac");
    const keys = ts.map((t) => t.kind + "|" + (t.targetUnitId ?? t.pointId));
    assert.equal(new Set(keys).size, keys.length);
    assert.ok(ts.every((t) => t.createdTurn === 1));
  }
  assert.ok(TQ.getLogisticsTasks(gs, "zsu").tasks.every((t) => t.status === "pending" && t.assignedAssetId === undefined));
  assert.ok(TQ.getLogisticsTasks(gs, "rf").tasks.some((t) => t.status === "assigned"));
  assert.ok(first.assigned.every((a) => a.side === "rf"));

  const before = snapshot(gs);
  const second = TQ.stepLogisticsRequestsTurn(gs, { turn: 1 });
  assert.deepEqual(second.created, []);
  assert.deepEqual(gs, before);

  gs.turn = 2;
  const third = TQ.stepLogisticsRequestsTurn(gs, { turn: 2 });
  assert.deepEqual(third.created, []);

  const boundary = battle();
  const u = unit(boundary, "zsu_mr1_pl1_sq1");
  u.endurance = { waterL: 100 * DEFAULT_REORDER_THRESHOLD, waterMaxL: 100, rations: 100, rationsMax: 100 };
  TQ.stepLogisticsRequestsTurn(boundary, { turn: 1 });
  assert.equal(TQ.getLogisticsTasks(boundary, "zsu").tasks.length, 0);
  u.endurance.waterL -= 1;
  TQ.stepLogisticsRequestsTurn(boundary, { turn: 1 });
  assert.equal(TQ.getLogisticsTasks(boundary, "zsu").tasks[0].kind, "supply_water_rations");
});

test("шаг без потребностей не изменяет состояние", () => {
  for (const absent of [false, true]) {
    const gs = battle();
    if (absent) clearNetwork(gs);
    const before = snapshot(gs);
    const r = TQ.stepLogisticsRequestsTurn(gs, { turn: 1 });
    assert.equal(r.ok, true);
    assert.deepEqual(r.created, []);
    assert.deepEqual(r.assigned, []);
    assert.deepEqual(gs, before);
  }
});

test("хеш: одинаковые вызовы дают одинаковое состояние", () => {
  const run = () => {
    const gs = needs(battle());
    Q.getLogisticsDashboard(gs, "zsu");
    TQ.stepLogisticsRequestsTurn(gs, { turn: 1 });
    TQ.stepLogisticsRequestsTurn(gs, { turn: 1 });
    return hash(gs.logisticsTasksBySide);
  };
  assert.equal(run(), run());

  const emptyA = battle();
  const emptyB = battle();
  const a = hash(emptyA.logisticsBySide);
  TQ.stepLogisticsRequestsTurn(emptyA, { turn: 1 });
  assert.equal(hash(emptyA.logisticsBySide), a);
  assert.equal(hash(emptyA.logisticsBySide), hash(emptyB.logisticsBySide));
  assert.equal("logisticsTasksBySide" in emptyA, false);
});
