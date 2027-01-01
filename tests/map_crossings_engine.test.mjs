import test from "node:test";
import assert from "node:assert/strict";
import * as TE from "../src/turn_engine.js";
import * as C from "../src/engineering_crossings.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, describePosition, latLonToUtm } from "../src/mgrs.js";

const ANCHOR = { lat: 48.5, lon: 24.5 };
const at = (e, n) => {
  const p = offsetMeters(ANCHOR, e, n);
  return { lat: p.lat, lon: p.lon };
};
const utm = (e, n) => {
  const p = offsetMeters(ANCHOR, e, n);
  const u = latLonToUtm(p.lat, p.lon);
  return { zone: u.zone, hemisphere: u.hemisphere, eastingM: u.eastingM, northingM: u.northingM, lat: p.lat, lon: p.lon };
};

function squad(side, anchor, seed) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(anchor).mgrs, seed });
  return p.soldiers.filter((s) => s.squadId === "sq1");
}

function bridge() {
  return {
    id: "map_bridge",
    type: "bridge",
    polyline: [utm(-20, 0), utm(20, 0)],
    points: [utm(-20, 0), utm(20, 0)],
    widthM: 12,
    allowedClasses: ["foot", "wheeled", "tracked"],
    capacityT: 50,
    labelRu: "мост",
  };
}

function terrain() {
  const o = latLonToUtm(ANCHOR.lat, ANCHOR.lon);
  return {
    zone: o.zone,
    hemisphere: o.hemisphere,
    bridges: [bridge()],
    fords: [],
    waterCrossings: [bridge()],
    waterSegments: [{ id: "river", widthM: 20, points: [at(-200, 0), at(200, 0)], polyline: [at(-200, 0), at(200, 0)] }],
  };
}

function unit(id, side, pos, seed, extra = {}) {
  return { id, side, position: pos, soldiers: squad(side, pos, seed), ...extra };
}

test("map crossings initialize at battle start and lazily for an old save", () => {
  const fresh = TE.createGameState({
    seed: 8,
    aiEnabled: false,
    terrain: terrain(),
    units: [unit("z1", "zsu", at(0, -80), 1)],
  });
  assert.ok(fresh.engineering?.mapCrossingBaseline?.map_bridge, JSON.stringify(Object.keys(fresh.engineering || {})));
  assert.equal(fresh.engineering.knownMapCrossings.zsu.map_bridge.status, "ready");
  assert.equal(fresh.engineering.knownMapCrossings.rf.map_bridge.status, "ready");

  const plain = TE.createGameState({ seed: 8, aiEnabled: false, units: [unit("z1", "zsu", at(0, -80), 1)] });
  assert.equal(plain.engineering?.mapCrossingBaseline, undefined);

  const old = TE.createGameState({ seed: 8, aiEnabled: false, units: [unit("z1", "zsu", at(0, -80), 1)] });
  old.terrainEnv = terrain();
  delete old.engineering.mapCrossingBaseline;
  delete old.engineering.knownMapCrossings;
  TE.resolveTurn(old);
  assert.ok(old.engineering?.mapCrossingBaseline?.map_bridge, JSON.stringify(Object.keys(old.engineering || {})));
});

test("destroyed bridge believed intact stops the unit at the near bank and updates Known", () => {
  const st = TE.createGameState({
    seed: 9,
    aiEnabled: false,
    terrain: terrain(),
    units: [unit("z1", "zsu", at(0, -60), 2, { vehicleProfileId: "btr80" })],
  });
  C.initMapCrossings(st, { terrainEnv: st.terrain });
  const hit = C.applyCrossingDamage(st, "map_bridge", { damage: 999 }, { terrainEnv: st.terrain });
  assert.equal(hit.destroyed, true, hit.reasonRu);
  st.engineering.knownMapCrossings.zsu.map_bridge.status = "ready";
  st.engineering.knownMapCrossings.zsu.map_bridge.hp = st.engineering.knownMapCrossings.zsu.map_bridge.maxHp;
  TE.setUnitRoute(st, "z1", [at(0, 80)]);
  for (let i = 0; i < 4; i++) TE.resolveTurn(st);
  const u = st.units.find((x) => x.id === "z1");
  const north = at(0, 40);
  assert.ok(u.position.lat < north.lat, JSON.stringify({ pos: u.position, north, route: u.route }));
  assert.equal(u.route ?? null, null);
  const known = C.getKnownCrossingsForSide(st, "zsu", { terrainEnv: st.terrain }).find((c) => c.id === "map_bridge");
  assert.equal(known.status, "destroyed");
  const log = (st.log || []).map((l) => l.text).join("\n");
  assert.match(log, /ближнего берега/);
});

test("detection updates Known through the turn fog-of-war step", () => {
  const st = TE.createGameState({
    seed: 10,
    aiEnabled: false,
    terrain: terrain(),
    units: [
      unit("z1", "zsu", at(0, -30), 3),
      unit("r1", "rf", at(8000, 0), 4),
    ],
  });
  C.applyCrossingDamage(st, "map_bridge", { damage: 999 }, { terrainEnv: st.terrain });
  assert.equal(C.getKnownCrossingsForSide(st, "zsu", { terrainEnv: st.terrain }).find((c) => c.id === "map_bridge").status, "ready");
  TE.resolveTurn(st);
  const zsu = C.getKnownCrossingsForSide(st, "zsu", { terrainEnv: st.terrain }).find((c) => c.id === "map_bridge");
  const rf = C.getKnownCrossingsForSide(st, "rf", { terrainEnv: st.terrain }).find((c) => c.id === "map_bridge");
  assert.equal(zsu.status, "destroyed");
  assert.equal(rf.status, "ready");
});

test("indirect fire logs a map crossing change in Russian", () => {
  const st = TE.createGameState({
    seed: 11,
    aiEnabled: false,
    terrain: terrain(),
    units: [unit("z1", "zsu", at(400, 400), 5)],
  });
  const center = utm(0, 0);
  st.fireSupport = st.fireSupport || { missions: [] };
  st.fireSupport.missions = [{
    id: "m1",
    impacts: [{ turn: st.turn, impacts: [{ lat: center.lat, lon: center.lon, position: { lat: center.lat, lon: center.lon } }] }],
  }];
  TE.resolveTurn(st);
  const actual = C.getKnownCrossingsForSide(st, null, { fogEnabled: false, terrainEnv: st.terrain }).find((c) => c.id === "map_bridge");
  const log = (st.log || []).filter((l) => l.category === "переправа").map((l) => l.text).join("\n");
  assert.match(log, /состояние изменилось/, JSON.stringify({ actual, log, all: (st.log || []).slice(-8) }));
});

test("AI crossing planning uses Known rather than Actual", () => {
  const st = TE.createGameState({
    seed: 12,
    aiEnabled: true,
    playerSide: "zsu",
    terrain: terrain(),
    units: [
      unit("e1", "rf", at(0, -80), 6, {
        engineerType: "engineer",
        engineeringEquipment: ["earthmoving_tools", "mechanized_bridge_layer", "assault_boats", "bridge_repair_kit"],
        engineeringVehicles: ["engineer_vehicle", "bridge_layer_vehicle", "boat_carrier", "repair_crane"],
      }),
      unit("z1", "zsu", at(200, 200), 7),
    ],
  });
  C.applyCrossingDamage(st, "map_bridge", { damage: 999 }, { terrainEnv: st.terrain });
  assert.equal(C.getKnownCrossingsForSide(st, "rf", { terrainEnv: st.terrain }).find((c) => c.id === "map_bridge").status, "ready");
  const actual = C.getKnownCrossingsForSide(st, null, { fogEnabled: false, terrainEnv: st.terrain }).find((c) => c.id === "map_bridge");
  assert.equal(actual.status, "destroyed");
  const engineer = st.units.find((u) => u.id === "e1");
  engineer.route = { points: [at(0, -80), at(0, 80)], maneuverRoute: { points: [at(0, -80), at(0, 80)] } };
  assert.equal(C.getKnownCrossingsForSide(st, "rf", { terrainEnv: st.terrain }).find((c) => c.id === "map_bridge").status, "ready");
  TE.resolveTurn(st, { runAi: false });
  const built = (st.engineering?.crossings || []).filter((c) => c.id !== "map_bridge" && c.origin !== "map");
  assert.equal(built.length, 0, JSON.stringify({ built, log: (st.log || []).filter((l) => l.category === "переправа") }));
});

function playerRiverGame() {
  const o = latLonToUtm(ANCHOR.lat, ANCHOR.lon);
  const mk = (id, e) => ({
    id,
    type: "bridge",
    polyline: [utm(e, -16), utm(e, 16)],
    widthM: 12,
    labelRu: "мост",
  });
  const bridges = [mk("main_bridge", 0), mk("alt_bridge", 250)];
  const st = TE.createGameState({
    seed: 13,
    aiEnabled: false,
    playerSide: "zsu",
    terrain: { zone: o.zone, hemisphere: o.hemisphere, bridges },
    scene: {
      rivers: [{ id: "rv", polygon: [at(-600, -12), at(600, -12), at(600, 12), at(-600, 12)] }],
    },
    units: [unit("z1", "zsu", at(0, -80), 8, { vehicleProfileId: "btr80" })],
  });
  const hit = C.applyCrossingDamage(st, "main_bridge", { damage: 999 }, { terrainEnv: st.terrain });
  assert.equal(hit.destroyed, true);
  return { st, u: st.units.find((x) => x.id === "z1") };
}

function usedIds(route) {
  const mr = route?.maneuverRoute ?? route;
  const pts = mr?.points ?? [];
  const out = [];
  const o = latLonToUtm(ANCHOR.lat, ANCHOR.lon);
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = latLonToUtm(pts[i].lat, pts[i].lon);
    const b = latLonToUtm(pts[i + 1].lat, pts[i + 1].lon);
    const an = a.northingM - o.northingM;
    const bn = b.northingM - o.northingM;
    if ((an < 0 && bn >= 0) || (an > 0 && bn <= 0)) {
      const t = an / (an - bn);
      const e = a.eastingM + (b.eastingM - a.eastingM) * t - o.eastingM;
      const id = Math.abs(e) <= 15 ? "main_bridge" : (Math.abs(e - 250) <= 15 ? "alt_bridge" : "no_bridge");
      if (!out.includes(id)) out.push(id);
    }
  }
  return out;
}

test("player routes are planned across a Known-intact bridge that is Actually destroyed", () => {
  const { st, u } = playerRiverGame();
  assert.equal(st.engineering.knownMapCrossings.zsu.main_bridge.status, "ready");

  const preview = TE.planChainedRoute(st, "z1", at(0, 80));
  assert.equal(preview.found, true, preview.reason);
  assert.deepEqual(usedIds(preview.route), ["main_bridge"]);

  for (const routeMode of ["fastest", "cross_country"]) {
    const res = TE.setUnitRoute(st, "z1", [at(0, 80)], { routeMode });
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(usedIds(u.route), ["main_bridge"]);
  }

  const res = TE.setUnitRoute(st, "z1", [at(0, 80)]);
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(usedIds(u.route), ["main_bridge"]);

  for (let i = 0; i < 4 && u.route; i++) TE.resolveTurn(st);
  assert.equal(u.route ?? null, null);
  assert.ok(u.position.lat < ANCHOR.lat, JSON.stringify(u.position));
  assert.equal(st.engineering.knownMapCrossings.zsu.main_bridge.status, "destroyed");
  assert.match((st.log || []).map((l) => l.text).join("\n"), /ближнего берега/);
});

test("player replan and chained orders avoid a bridge after its destruction becomes known", () => {
  const { st, u } = playerRiverGame();
  const res = TE.setUnitRoute(st, "z1", [at(0, 80)]);
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(usedIds(u.route), ["main_bridge"]);
  for (let i = 0; i < 4 && u.route; i++) TE.resolveTurn(st);
  assert.equal(st.engineering.knownMapCrossings.zsu.main_bridge.status, "destroyed");

  // Отходим от ближнего берега разрушенного моста, затем задаём маршрут через реку заново.
  const back = TE.setUnitRoute(st, "z1", [at(120, -100)]);
  assert.equal(back.ok, true, back.error);
  for (let i = 0; i < 4 && u.route; i++) TE.resolveTurn(st);

  const again = TE.setUnitRoute(st, "z1", [at(0, 120)]);
  assert.equal(again.ok, true, again.error);
  assert.deepEqual(usedIds(u.route), ["alt_bridge"]);

  u.maneuverMode = u.maneuverMode === "fast" ? "contact" : "fast";
  TE.resolveTurn(st);
  if (u.route) {
    assert.equal(u.route.maneuverMode, u.maneuverMode);
    assert.ok(!usedIds(u.route).includes("main_bridge"));
  }
});

test("player chained order uses the Known view before and after detection", () => {
  const { st, u } = playerRiverGame();
  const q = TE.enqueueChainedOrder(st, "z1", { type: "move", waypoints: [at(0, 80)] });
  assert.equal(q.ok, true, q.reason);
  let plan = TE.getUnitChainPlan(st, "z1");
  assert.deepEqual(usedIds(plan[0]?.route), ["main_bridge"]);

  const known = st.engineering.knownMapCrossings.zsu.main_bridge;
  known.status = "destroyed";
  known.hp = 0;
  plan = TE.getUnitChainPlan(st, "z1");
  assert.deepEqual(usedIds(plan[0]?.route), ["alt_bridge"]);

  st.turnDurationMin = 0.1;
  TE.resolveTurn(st);
  assert.ok(u.route, "chained route started");
  assert.deepEqual(usedIds(u.route), ["alt_bridge"]);
});

test("existing player route is replanned onto the alternate bridge when the maneuver mode changes", () => {
  const { st, u } = playerRiverGame();
  const res = TE.setUnitRoute(st, "z1", [at(0, 200)], { maneuverMode: "contact" });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(usedIds(u.route), ["main_bridge"]);
  const known = st.engineering.knownMapCrossings.zsu.main_bridge;
  known.status = "destroyed";
  known.hp = 0;
  u.maneuverMode = "fast";
  st.turnDurationMin = 0.1;
  TE.resolveTurn(st);
  assert.ok(u.route, JSON.stringify({ pos: u.position, log: (st.log || []).slice(-5) }));
  assert.equal(u.route.maneuverMode, "fast");
  assert.deepEqual(usedIds(u.route), ["alt_bridge"]);

  for (const routeMode of ["fastest", "cross_country"]) {
    const game = playerRiverGame();
    const initial = TE.setUnitRoute(game.st, "z1", [at(0, 200)], { maneuverMode: "contact", routeMode });
    assert.equal(initial.ok, true, initial.error);
    assert.equal(game.u.route.routeMode, routeMode);
    assert.deepEqual(usedIds(game.u.route), ["main_bridge"], routeMode);
    const bridgeState = game.st.engineering.knownMapCrossings.zsu.main_bridge;
    bridgeState.status = "destroyed";
    bridgeState.hp = 0;

    game.u.maneuverMode = "fast";
    game.st.turnDurationMin = 0.1;
    TE.resolveTurn(game.st);
    assert.ok(game.u.route, routeMode + ": " + JSON.stringify({ pos: game.u.position, log: (game.st.log || []).slice(-5) }));
    assert.equal(game.u.route.maneuverMode, "fast", routeMode);
    assert.equal(game.u.route.routeMode, routeMode);
    assert.deepEqual(usedIds(game.u.route), ["alt_bridge"], routeMode);

    const planned = playerRiverGame();
    planned.st.engineering.knownMapCrossings.zsu.main_bridge.status = "destroyed";
    planned.st.engineering.knownMapCrossings.zsu.main_bridge.hp = 0;
    const preview = TE.planChainedRoute(planned.st, "z1", at(0, 200), "fast", { routeMode });
    assert.equal(preview.found, true, preview.reason);
    assert.deepEqual(usedIds(preview.route), ["alt_bridge"], routeMode);
  }
});
