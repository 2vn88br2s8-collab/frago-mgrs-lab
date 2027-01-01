import test from "node:test";
import assert from "node:assert/strict";
import * as Q from "../src/quick_battle.js";
import { getLogisticsDashboard } from "../src/logistics_dashboard.js";
import { createGameState } from "../src/turn_engine.js";

function battle() {
  const sc = Q.buildSandboxScenario(Q.createDefaultSandboxSetup());
  const gs = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  Q.applySandboxScenarioToState(gs, sc);
  return gs;
}

function sumStocks(list) {
  const out = { ammo: 0, fuel: 0, water: 0, rations: 0, ifak: 0, mines: 0 };
  for (const s of list) {
    out.ammo += Object.values(s.ammoByType).reduce((a, b) => a + b, 0);
    out.fuel += s.fuelLiters;
    out.water += s.waterL;
    out.rations += s.rations;
    out.ifak += s.medical.ifak;
    out.mines += s.engineering.apMines + s.engineering.atMines + s.engineering.wireM;
  }
  return out;
}

function close(a, b) {
  for (const k of Object.keys(a)) assert.ok(Math.abs(a[k] - b[k]) < 0.05, k + ": " + a[k] + " != " + b[k]);
}

test("реэкспорт из quick_battle", () => {
  assert.equal(typeof Q.getLogisticsDashboard, "function");
});

test("только своя сторона: противник не попадает в выдачу", () => {
  const gs = battle();
  const d = getLogisticsDashboard(gs, "zsu");
  const text = JSON.stringify(d);
  const enemy = gs.units.filter((u) => u.side === "rf");
  assert.ok(enemy.length > 0);
  for (const u of enemy) assert.ok(!text.includes('"' + u.id + '"'), "утечка " + u.id);
  assert.ok(!text.includes('"rf_'), "утечка идентификаторов rf");
  const ids = new Set(gs.units.filter((u) => u.side === "zsu").map((u) => u.id));
  for (const n of d.needs.units) assert.ok(ids.has(n.unitId));
  const other = getLogisticsDashboard(gs, "rf");
  assert.equal(other.side, "rf");
  assert.ok(!JSON.stringify(other).includes('"zsu_'));
});

test("детализация: суммы рот и подразделений батальона сходятся", () => {
  const gs = battle();
  const b = getLogisticsDashboard(gs, "zsu").stocks.battalion;
  assert.equal(b.companies.length, 3);
  const parts = [];
  for (const co of b.companies) {
    close(sumStocks(co.units.map((u) => u.stocks)), sumStocks([co.stocks]));
    parts.push(co.stocks);
  }
  parts.push(...b.supportUnits.map((u) => u.stocks));
  close(sumStocks(parts), sumStocks([b.stocks]));
  const count = b.companies.reduce((a, c) => a + c.units.length, 0) + b.supportUnits.length;
  assert.equal(count, gs.units.filter((u) => u.side === "zsu").length);
  const net = getLogisticsDashboard(gs, "zsu").stocks.network;
  assert.ok(net.depot.length >= 1 && net.transport.length >= 1 && net.repair.length >= 1);
});

test("ходы до исчерпания: запас / расход за ход", () => {
  const gs = battle();
  const u = gs.units.find((x) => x.id === "zsu_mr1_pl1_sq1");
  u.endurance = { waterL: 9, waterMaxL: 20, rations: 6, rationsMax: 30, soldierCount: 10 };
  u.fuelLiters = 100;
  u.fuelCapacityLiters = 300;
  u.fuelConsumedThisTurnL = 25;
  u.ammo = { ak74: 300 };
  u.ammoSpentThisTurn = 60;
  const n = getLogisticsDashboard(gs, "zsu").needs.units.find((x) => x.unitId === u.id);
  const turnMin = gs.turnDurationMin ?? 10;
  const waterRate = 10 * 0.18 * (turnMin / 60);
  const ratRate = 10 * 0.125 * (turnMin / 60);
  assert.ok(Math.abs(n.water.turnsUntilEmpty - 9 / waterRate) < 0.02);
  assert.ok(Math.abs(n.rations.turnsUntilEmpty - 6 / ratRate) < 0.02);
  assert.equal(n.water.shortfall, 11);
  assert.equal(n.rations.shortfall, 24);
  assert.equal(n.fuel.turnsUntilEmpty, 4);
  assert.equal(n.fuel.shortfall, 200);
  assert.equal(n.ammo.current, 300);
  assert.equal(n.ammo.turnsUntilEmpty, 5);
});

test("угроза плечу только при известном противнике", () => {
  const gs = battle();
  // requirement change 2027-01-01: no automatic logistics for player per user
  assert.equal(Q.detachVehicle(gs, "zsu", "zsu_mr1_pl1_sq2#0", "supply", { phase: "battle", servedCompanyId: "mr1" }).ok, true);
  assert.equal(Q.addLogisticsRoute(gs, "zsu", { from: "zsu_co_supply_mr1", to: "zsu_pl_pos_mr1_pl1", cargo: "ammo", carrierIds: ["zsu_mr1_pl1_sq2#0"], mode: "on_request" }, { phase: "battle" }).ok, true);
  const leg = getLogisticsDashboard(gs, "zsu").routes.legs[0];
  const a = leg.geometry[0];
  const b = leg.geometry[1];
  const mid = { lat: (a.lat + b.lat) / 2, lon: (a.lon + b.lon) / 2 };
  const enemy = gs.units.find((u) => u.side === "rf");
  enemy.position = { ...mid };
  gs.intel = gs.intel || {};
  gs.intel.contacts = { zsu: {}, rf: {} };
  gs.intelViews = { zsu: null, rf: null };
  let d = getLogisticsDashboard(gs, "zsu");
  assert.equal(d.routes.legs.find((l) => l.id === leg.id).threatened, false, "неизвестный противник не должен помечать плечо");
  gs.intel.contacts.zsu.c1 = { contactId: "c1", level: "detected", estimatedPosition: { ...mid } };
  d = getLogisticsDashboard(gs, "zsu");
  const flagged = d.routes.legs.find((l) => l.id === leg.id);
  assert.equal(flagged.threatened, true);
  assert.match(flagged.reasonRu, /Известный противник/);
  assert.ok(!JSON.stringify(d).includes('"' + enemy.id + '"'));
  gs.intel.contacts.zsu.c1.level = "none";
  d = getLogisticsDashboard(gs, "zsu");
  assert.equal(d.routes.legs.find((l) => l.id === leg.id).threatened, false);
});

test("сорванный маршрут из-за потери транспорта", () => {
  const gs = battle();
  // requirement change 2027-01-01: no automatic logistics for player per user
  assert.equal(Q.detachVehicle(gs, "zsu", "zsu_mr1_pl1_sq2#0", "supply", { phase: "battle", servedCompanyId: "mr1" }).ok, true);
  assert.equal(Q.addLogisticsRoute(gs, "zsu", { from: "zsu_co_supply_mr1", to: "zsu_pl_pos_mr1_pl1", cargo: "ammo", carrierIds: ["zsu_mr1_pl1_sq2#0"], mode: "on_request" }, { phase: "battle" }).ok, true);
  const net = gs.logisticsBySide.zsu;
  net.routes[0].status = "сорван";
  const l = getLogisticsDashboard(gs, "zsu").routes.legs.find((x) => x.id === net.routes[0].id);
  assert.equal(l.blocked, true);
  assert.match(l.reasonRu, /сорван/);
});

test("статусы конвоев челнока эвакуации", () => {
  const gs = battle();
  // requirement change 2027-01-01: no automatic logistics for player per user; no non-TOE units per user —
  // челнок строится явно на штатной санитарной машине батальона, а не на первой машине casevac движка.
  const med = gs.logisticsBySide.zsu.carriers.find((c) => c.kind === "battalion_medical");
  assert.ok(med, "штатная санитарная машина батальона есть");
  const host = gs.units.find((u) => u.id === med.unitId);
  if (!gs.casevac) gs.casevac = {};
  if (!Array.isArray(gs.casevac.vehicles)) gs.casevac.vehicles = [];
  gs.casevac.vehicles = gs.casevac.vehicles.filter((x) => x.side !== "zsu");
  gs.casevac.vehicles.push({ id: med.unitId, side: "zsu", stage: "idle_at_stab", pos: host?.position ?? null });
  const v = gs.casevac.vehicles.find((x) => x.side === "zsu");
  const map = { idle_at_stab: "idle", loading: "loading", unloading: "unloading", en_route_to_pickup: "en_route", en_route_to_stab: "en_route" };
  for (const [stage, status] of Object.entries(map)) {
    v.stage = stage;
    const c = getLogisticsDashboard(gs, "zsu").routes.convoys.find((x) => x.id === v.id);
    assert.equal(c.status, status, stage);
  }
});

test("транспорт эвакуации vehicleCasevac как объект-словарь и как массив", () => {
  const gs = battle();
  const rec = { id: "vc_zsu_1", side: "zsu", phase: "idle", pos: null };
  gs.vehicleCasevac = { transports: { vc_zsu_1: rec } };
  const a = getLogisticsDashboard(gs, "zsu").routes.convoys.find((x) => x.id === "vc_zsu_1");
  assert.ok(a, "словарь читается");
  assert.equal(a.source, "vehicle_casevac");
  gs.vehicleCasevac = { transports: [rec] };
  const b = getLogisticsDashboard(gs, "zsu").routes.convoys.find((x) => x.id === "vc_zsu_1");
  assert.deepEqual(b, a, "массив даёт тот же результат");
  gs.vehicleCasevac = { transports: { vc_rf_1: { ...rec, id: "vc_rf_1", side: "rf" } } };
  assert.equal(getLogisticsDashboard(gs, "zsu").routes.convoys.some((x) => x.id === "vc_rf_1"), false, "чужой транспорт не виден");
});

test("детерминизм", () => {
  const gs = battle();
  const a = JSON.stringify(getLogisticsDashboard(gs, "zsu"));
  const b = JSON.stringify(getLogisticsDashboard(gs, "zsu"));
  assert.equal(a, b);
});

test("стоимость вызова", () => {
  const gs = battle();
  getLogisticsDashboard(gs, "zsu");
  const t = performance.now();
  for (let i = 0; i < 100; i++) getLogisticsDashboard(gs, "zsu");
  const ms = (performance.now() - t) / 100;
  assert.ok(ms < 50, "слишком дорого: " + ms + " мс");
});

test("заявки: структуры нет — пустой список с пояснением", () => {
  // requirement change 2027-01-01: no automatic logistics for player per user
  const gs = battle();
  const empty = getLogisticsDashboard(gs, "zsu");
  assert.deepEqual(empty.needs.requests, []);
  assert.equal(empty.needs.requestsAvailable, true);
  gs.units.find((u) => u.id === "zsu_mr1_pl1_sq1").fuelPct = 10;
  const generated = Q.generateLogisticsRequests(gs, "zsu");
  assert.equal(generated.ok, true);
  assert.equal(generated.created.length, 1);
  const d = getLogisticsDashboard(gs, "zsu");
  assert.equal(d.needs.requestsAvailable, true);
  assert.deepEqual(d.needs.requests, generated.created);
  assert.equal(d.needs.requests[0].kind, "supply_fuel");
  assert.equal(d.needs.requests[0].targetUnitId, "zsu_mr1_pl1_sq1");
  assert.equal(d.needs.requests[0].status, "pending");
  assert.equal(d.needs.requests[0].assignedAssetId, undefined);
});
