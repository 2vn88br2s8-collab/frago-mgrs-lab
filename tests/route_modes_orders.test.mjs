import test from "node:test";
import assert from "node:assert/strict";
import * as TE from "../src/turn_engine.js";
import { enqueueOrder, serializeOrderQueue, deserializeOrderQueue, readRouteModeOptions } from "../src/order_queue.js";
import { ROUTE_MODE_IDS, normalizeRouteMode } from "../src/mgrs_pathfinding.js";
import { restoreBaseStateRefs } from "../src/save_compact.js";
import { applyAiOrders } from "../src/ai_commander.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, describePosition, distanceMeters } from "../src/mgrs.js";

const ANCHOR = { lat: 50.6025, lon: 30.1895 };
const pt = (e, n) => { const p = offsetMeters(ANCHOR, e, n); return { lat: p.lat, lon: p.lon }; };
const MID = pt(300, 300);
const END = pt(700, 0);

function squad(side, anchor, seed) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(anchor).mgrs, seed });
  return p.soldiers.filter((s) => s.squadId === "sq1");
}

function game() {
  const far = pt(0, 6000);
  const st = TE.createGameState({
    seed: 21,
    aiEnabled: false,
    units: [
      { id: "z1", name: "z1", side: "zsu", position: { ...ANCHOR }, vehicleProfileId: "btr80", soldiers: squad("zsu", ANCHOR, 11) },
      { id: "r1", name: "r1", side: "rf", position: far, soldiers: squad("rf", far, 12) },
    ],
  });
  for (const u of st.units) u.holdFire = true;
  st.maneuverEnv = { roadSegments: [{ points: [pt(-100, 0), pt(350, 100), pt(800, 200)], surface: "asphalt", widthM: 8, highway: "secondary" }] };
  st.turnDurationMin = 1;
  return st;
}

const roundtrip = (st) => restoreBaseStateRefs(JSON.parse(JSON.stringify(TE.serializeGameState(st))));

function modeFields(obj) {
  const out = [];
  const seen = new Set();
  (function walk(v, path) {
    if (!v || typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    for (const k of Object.keys(v)) {
      if (k === "routeMode" || k === "legMode" || k === "straightLegs") out.push(path + "." + k);
      walk(v[k], path + "." + k);
    }
  })(obj, "");
  return out;
}

test("setUnitRoute plans each player route mode with the requested planner mode", () => {
  const expected = { fastest: "fastest", roads_only: "roads_only", cross_country: "cross_country", manual: "manual" };
  for (const [routeMode, planned] of Object.entries(expected)) {
    const st = game();
    const res = TE.setUnitRoute(st, "z1", [END], { routeMode });
    assert.equal(res.ok, true, routeMode + ": " + res.error);
    const u = st.units[0];
    assert.equal(u.route.routeMode, routeMode);
    assert.equal(u.route.maneuverRoute.routeMode, planned);
    assert.equal(u.order.routeMode, routeMode);
    assert.equal(Object.hasOwn(u.route, "legMode"), false);
    assert.equal(Object.hasOwn(u.route, "straightLegs"), false);
  }
});

test("manual route passes through intermediate waypoints and keeps leg options", () => {
  const st = game();
  const res = TE.setUnitRoute(st, "z1", [MID, END], { routeMode: "manual", legMode: "straight", straightLegs: true });
  assert.equal(res.ok, true, res.error);
  const u = st.units[0];
  assert.equal(u.route.maneuverRoute.routeMode, "manual");
  assert.ok(u.route.points.some((p) => distanceMeters(p, MID) < 2), "route passes the intermediate point");
  assert.equal(u.route.legMode, "straight");
  assert.equal(u.route.straightLegs, true);

  const st2 = game();
  const res2 = TE.setUnitRoute(st2, "z1", [END], { routeMode: "manual", waypoints: [MID], legMode: "cross_country" });
  assert.equal(res2.ok, true, res2.error);
  assert.equal(st2.units[0].route.waypoints.length, 2);
  assert.ok(st2.units[0].route.points.some((p) => distanceMeters(p, MID) < 2));
  assert.equal(st2.units[0].route.legMode, "cross_country");
});

test("invalid route options are refused and logged without changing the route", () => {
  const st = game();
  assert.equal(TE.setUnitRoute(st, "z1", [END], { routeMode: "fastest" }).ok, true);
  const before = JSON.stringify(st.units[0].route);
  for (const bad of ["teleport", "roadside", "", null, 3, ["roads_only"], "straight", "constructor", "__proto__"]) {
    const res = TE.setUnitRoute(st, "z1", [MID], { routeMode: bad });
    assert.equal(res.ok, false);
    assert.equal(res.code, "INVALID_ROUTE_MODE");
    assert.equal(JSON.stringify(st.units[0].route), before);
  }
  assert.ok(st.log.some((l) => l.category === "маршрут" && /приказ отклонён/.test(l.text) && l.details?.code === "INVALID_ROUTE_MODE"));
  assert.equal(TE.setUnitRoute(st, "z1", [MID], { routeMode: "manual", legMode: "bad" }).code, "INVALID_LEG_MODE");
  assert.equal(TE.setUnitRoute(st, "z1", [MID], { routeMode: "manual", straightLegs: "yes" }).code, "INVALID_STRAIGHT_LEGS");

  const chained = TE.enqueueChainedOrder(st, "z1", { type: "move", waypoints: [MID], routeMode: "bad" });
  assert.equal(chained.ok, false);
  assert.equal(chained.code, "INVALID_ROUTE_MODE");

  const q = enqueueOrder(st.orderQueue, { unitId: "z1", planned: true, order: { type: "move", waypoints: [MID], routeMode: "bad" } }, { state: st });
  assert.equal(q.ok, false);
  assert.equal(q.code, "INVALID_ROUTE_MODE");
  assert.ok(q.logEntries.some((l) => /отклонён/.test(l.text)));
  assert.equal((st.orderQueue?.orders || []).length, 0);

  const direct = TE.setUnitOrder(st, "z1", { type: "move", waypoints: [MID], routeMode: "bad" });
  assert.equal(direct.ok, false);
  assert.equal(direct.code, "INVALID_ROUTE_MODE");
});

test("orders without routeMode add no route mode fields", () => {
  const a = game();
  const b = game();
  assert.equal(TE.setUnitRoute(a, "z1", [MID, END]).ok, true);
  assert.equal(TE.setUnitRoute(b, "z1", [MID, END], { routeMode: undefined, legMode: "roads", straightLegs: true }).ok, true);
  assert.equal(JSON.stringify(TE.serializeGameState(a)), JSON.stringify(TE.serializeGameState(b)));
  assert.deepEqual(modeFields(a.units[0].route), []);
  assert.deepEqual(modeFields(a.units[0].order), []);

  const c = TE.enqueueChainedOrder(a, "z1", { type: "move", waypoints: [END] });
  assert.equal(c.ok, true, c.reason);
  assert.deepEqual(modeFields(c.entry), []);
  for (const k of ["routeMode", "legMode", "straightLegs"]) assert.equal(k in a.units[0].route, false);
});

test("direct move order accepts and replans with a route mode", () => {
  const st = game();
  const res = TE.setUnitOrder(st, "z1", { type: "move", waypoints: [MID, END], routeMode: "manual", straightLegs: true });
  assert.equal(res.ok, true, res.error);
  assert.equal(st.units[0].order.routeMode, "manual");
  const changed = TE.setUnitOrder(st, "z1", { maneuverMode: "stealth" });
  assert.equal(changed.ok, true, changed.error);
  assert.equal(st.units[0].route.routeMode, "manual");
  assert.equal(st.units[0].route.maneuverRoute.routeMode, "manual");

  const plain = TE.setUnitRoute(st, "z1", [END]);
  assert.equal(plain.ok, true, plain.error);
  assert.equal(Object.hasOwn(st.units[0].route, "routeMode"), false);
  assert.equal(Object.hasOwn(st.units[0].order, "routeMode"), false);
});

test("save and load keep route mode fields on the order and the route", () => {
  const st = game();
  const opts = { routeMode: "manual", legMode: "cross_country", straightLegs: false };
  assert.equal(TE.setUnitRoute(st, "z1", [MID, END], opts).ok, true);
  const queued = enqueueOrder(st.orderQueue, {
    unitId: "z1", planned: true, trigger: { type: "on_turn", turn: st.turn },
    order: { type: "move", waypoints: [MID, END], routeMode: "cross_country" },
  }, { state: st });
  assert.equal(queued.ok, true, queued.reason);

  const loaded = roundtrip(st);
  for (const k of Object.keys(opts)) {
    assert.equal(loaded.units[0].order[k], opts[k]);
    assert.equal(loaded.units[0].route[k], opts[k]);
  }
  assert.equal(loaded.orderQueue.orders[0].order.routeMode, "cross_country");
  const q = deserializeOrderQueue(serializeOrderQueue(loaded.orderQueue));
  assert.equal(q.orders[0].order.routeMode, "cross_country");

  TE.resolveTurn(loaded);
  assert.equal(loaded.units[0].route.routeMode, "cross_country");
  assert.equal(loaded.units[0].route.maneuverRoute.routeMode, "cross_country");
  assert.equal(loaded.units[0].order.routeMode, "cross_country");
});

test("chained move order stores, previews and executes the route mode", () => {
  const st = game();
  const res = TE.enqueueChainedOrder(st, "z1", { type: "move", waypoints: [MID, END], routeMode: "manual", legMode: "cross_country", straightLegs: true });
  assert.equal(res.ok, true, res.reason);
  const loaded = roundtrip(st);
  assert.equal(loaded.orderQueue.orders[0].order.routeMode, "manual");
  const plan = TE.getUnitChainPlan(loaded, "z1");
  assert.equal(plan.length, 1);
  assert.equal(plan[0].route.routeMode, "manual");
  assert.equal(plan[0].route.maneuverRoute.routeMode, "manual");
  const preview = TE.planChainedRoute(loaded, "z1", [END], null, { routeMode: "cross_country" });
  assert.equal(preview.found, true, preview.reason);
  assert.equal(preview.route.routeMode, "cross_country");

  TE.resolveTurn(loaded);
  assert.equal(loaded.units[0].route?.routeMode, "manual");
  assert.equal(loaded.units[0].route.straightLegs, true);
  assert.equal(loaded.units[0].order.legMode, "cross_country");
});

test("an invalid mode in a restored queued order is refused when executed", () => {
  const st = game();
  const q = enqueueOrder(st.orderQueue, {
    unitId: "z1", planned: true, trigger: { type: "on_turn", turn: st.turn },
    order: { type: "move", waypoints: [END], routeMode: "fastest" },
  }, { state: st });
  assert.equal(q.ok, true, q.reason);
  st.orderQueue.orders[0].order.routeMode = "broken";
  TE.resolveTurn(st);
  assert.equal(st.units[0].route, null);
  assert.ok(st.log.some((l) => l.details?.code === "INVALID_ROUTE_MODE"));
});

test("AI units do not receive player route modes", () => {
  const st = game();
  const target = pt(300, 6000);
  assert.equal(TE.setUnitRoute(st, "r1", [target], { routeMode: "roads" }).ok, false);

  applyAiOrders(st, { side: "rf", orders: [{ unitId: "r1", waypoints: [target], routeMode: "roads" }] });
  const ai = st.units[1];
  assert.deepEqual(modeFields(ai.route), []);
  assert.deepEqual(modeFields(ai.order), []);

  const q = enqueueOrder(st.orderQueue, {
    unitId: "r1", planned: true, trigger: { type: "on_turn", turn: st.turn },
    order: { type: "move", waypoints: [pt(200, 6000)], routeMode: "cross_country" },
  }, { state: st });
  assert.equal(q.ok, true, q.reason);
  TE.resolveTurn(st);
  assert.ok(st.units[1].route, "AI unit executed the default movement");
  assert.equal(Object.hasOwn(st.units[1].route, "routeMode"), false);
  assert.equal(Object.hasOwn(st.units[1].order, "routeMode"), false);
});

test("canonical route and leg modes and planner aliases are stored as canonical ids", () => {
  for (const id of ROUTE_MODE_IDS) {
    const st = game();
    const q = enqueueOrder(st.orderQueue, {
      unitId: "z1", planned: true,
      order: { type: "move", waypoints: [END], routeMode: id, legMode: id },
    }, { state: st });
    assert.equal(q.ok, true, id + ": " + q.reason);
    assert.equal(q.entry.order.routeMode, id);
    assert.equal(q.entry.order.legMode, id);
  }
  for (const alias of ["roads", "road_only", "offroad", "off_road", "waypoints", "fast", "Быстрейший"]) {
    const st = game();
    const canonical = normalizeRouteMode(alias);
    const q = enqueueOrder(st.orderQueue, {
      unitId: "z1", planned: true,
      order: { type: "move", waypoints: [{ ...MID, mode: "offroad" }, END], routeMode: alias, legMode: alias },
    }, { state: st });
    assert.equal(q.ok, true, alias + ": " + q.reason);
    assert.equal(q.entry.order.routeMode, canonical);
    assert.equal(q.entry.order.legMode, canonical);

    const c = TE.enqueueChainedOrder(st, "z1", { type: "move", waypoints: [END], routeMode: alias });
    assert.equal(c.ok, true, c.reason);
    assert.equal(c.entry.order.routeMode, canonical);

    const direct = TE.setUnitRoute(st, "z1", [END], { routeMode: alias, legMode: alias });
    assert.equal(direct.ok, true, alias + ": " + direct.error);
    assert.equal(st.units[0].order.routeMode, canonical);
    assert.equal(st.units[0].route.legMode, canonical);
  }
  assert.equal(readRouteModeOptions({ routeMode: "manual", legMode: "STRAIGHT" }).options.legMode, "straight");

  const st = game();
  const q = enqueueOrder(st.orderQueue, {
    unitId: "z1", planned: true,
    order: { type: "move", waypoints: [{ ...MID, mode: "offroad" }, END], routeMode: "manual" },
  }, { state: st });
  assert.equal(q.entry.order.waypoints[0].mode, "cross_country");
});
