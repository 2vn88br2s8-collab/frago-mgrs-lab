
import test from "node:test";
import assert from "node:assert/strict";
import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, describePosition, distanceMeters, latLonToUtm } from "../src/mgrs.js";
import { checkShooterLos } from "../src/squad_combat.js";
import { createHash } from "node:crypto";
import { createBattleTerrainEnv, serializeBattleTerrainRequest } from "../src/battle_terrain_online.js";
import { createHistoryStore, recordTurnSnapshot, exportSaveJson, importSaveJson, rewindToTurn } from "../src/save_history.js";

function assertNoOnlineTerrainData(value, loaded) {
  const forbidden = new Set(["terrainSnapshot", "grid", "elevations", "elevationsInt16B64", "compactRoads", "roadSegments", "battleTerrainEnv", "_battleTerrainEnv"]);
  const walk = (v, path) => {
    if (!v || typeof v !== "object") return;
    for (const [k, child] of Object.entries(v)) {
      assert.equal(forbidden.has(k), false, "online terrain data stored at " + path + "." + k);
      walk(child, path + "." + k);
    }
  };
  walk(value, "$");
  const text = JSON.stringify(value);
  // The test road endpoints are distinct from the unit and route endpoints.
  for (const road of loaded.roads.roadSegments) {
    for (const p of road.points) {
      assert.equal(text.includes(String(Math.round(p.lon * 1e6) / 1e6)), false, "road longitude is not stored");
    }
  }
}

const ANCHOR = { lat: 50.6025, lon: 30.1895 };

function squad(side, anchor, seed) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(anchor).mgrs, seed });
  return p.soldiers.filter((s) => s.squadId === "sq1");
}

function bboxAround(center, halfM = 4000) {
  const sw = offsetMeters(center, -halfM, -halfM);
  const ne = offsetMeters(center, halfM, halfM);
  return { latMin: sw.lat, latMax: ne.lat, lonMin: sw.lon, lonMax: ne.lon };
}

function grid(bbox, cols, rows, elevFn) {
  const elevations = [];
  for (let r = 0; r < rows; r++) {
    const lat = bbox.latMin + ((bbox.latMax - bbox.latMin) * r) / (rows - 1);
    for (let c = 0; c < cols; c++) {
      const lon = bbox.lonMin + ((bbox.lonMax - bbox.lonMin) * c) / (cols - 1);
      elevations.push(elevFn(lat, lon));
    }
  }
  return { bbox, cols, rows, elevations };
}

function syntheticRequest() {
  return {
    provider: { id: "synthetic", version: "1" },
    zoom: null,
    transport: "endpoint",
    roads: { classes: ["primary"], tags: ["highway"] },
  };
}

function loadedTerrain({ elevFn = () => 120, roads = [] } = {}) {
  const bbox = bboxAround(ANCHOR);
  return {
    bbox,
    request: syntheticRequest(),
    resolutionM: 50,
    cols: 81,
    rows: 81,
    relief: { source: "synthetic", providerId: "synthetic", providerVersion: "1", grid: grid(bbox, 81, 81, elevFn) },
    roads: { source: "synthetic", providerId: "synthetic", providerVersion: "1", roadSegments: roads },
  };
}

function units(enemyEastM = 6000) {
  const far = offsetMeters(ANCHOR, enemyEastM, 0);
  return [
    { id: "z1", name: "z1", side: "zsu", position: { ...ANCHOR }, vehicleProfileId: "btr80", soldiers: squad("zsu", ANCHOR, 11) },
    { id: "r1", name: "r1", side: "rf", position: { lat: far.lat, lon: far.lon }, soldiers: squad("rf", far, 12) },
  ];
}

function roadAlong(eastM, northM, halfLenM = 2500) {
  const a = offsetMeters(ANCHOR, eastM, northM - halfLenM);
  const b = offsetMeters(ANCHOR, eastM, northM + halfLenM);
  return { points: [{ lat: a.lat, lon: a.lon }, { lat: b.lat, lon: b.lon }], surface: "asphalt", widthM: 12, highway: "primary" };
}

function drive(state, unitId, dest) {
  const res = TE.setUnitRoute(state, unitId, [dest]);
  assert.equal(res.ok, true, res.error);
  TE.resolveTurn(state);
  const u = state.units.find((x) => x.id === unitId);
  return distanceMeters(ANCHOR, u.position);
}

test("a vehicle on a road segment moves farther than off-road over the same route", () => {
  const dest = offsetMeters(ANCHOR, 0, 6000);
  const mk = (loaded) => {
    const st = TE.createGameState({ seed: 5, aiEnabled: false, units: units() });
    st.units[0].holdFire = true;
    st.units[1].holdFire = true;
    if (loaded) TE.attachBattleTerrain(st, loaded);
    return st;
  };
  const onRoad = mk(loadedTerrain({ roads: [roadAlong(0, 750)] }));
  const offRoad = mk(loadedTerrain({ roads: [roadAlong(2000, 750)] }));
  const roadM = drive(onRoad, "z1", dest);
  const offM = drive(offRoad, "z1", dest);
  assert.ok(roadM > 0 && offM > 0, "both vehicles move");
  assert.ok(roadM > offM + 1, "road " + roadM.toFixed(1) + " m vs off-road " + offM.toFixed(1) + " m");
});

test("a ridge in a synthetic grid blocks shooter LOS", () => {
  const target = offsetMeters(ANCHOR, 800, 0);
  const midLon = (ANCHOR.lon + target.lon) / 2;
  const ridge = loadedTerrain({
    elevFn: (lat, lon) => 120 + 80 * Math.exp(-(((lon - midLon) / 0.0006) ** 2)),
  });
  const flat = loadedTerrain({ elevFn: () => 120 });
  const los = (loaded) => {
    const st = TE.createGameState({ seed: 9, aiEnabled: false, units: units(800), battleTerrain: loaded });
    const env = createBattleTerrainEnv(loaded);
    const terrain = env.terrainBetween(st.units[0].position, st.units[1].position);
    return checkShooterLos(st.units[0].position, st.units[1].position, st.units[0].soldiers[0], st.units[1], { terrain });
  };
  assert.equal(los(flat).hasLOS, true, "flat terrain keeps LOS");
  assert.equal(los(ridge).hasLOS, false, "ridge blocks LOS");

  // Engine path: the same ridge must stop direct fire that happens on flat terrain.
  const fight = (loaded) => {
    const st = TE.createGameState({ seed: 9, aiEnabled: false, units: units(800), battleTerrain: loaded });
    st.units[0].fireTargetId = "r1";
    st.units[1].holdFire = true;
    const rep = TE.resolveTurn(st);
    const combat = rep.phases.find((p) => p.id === "combat");
    return { engagements: combat?.results?.engagements ?? [], refusals: combat?.results?.fireRefusals ?? [] };
  };
  const flatFight = fight(flat);
  const ridgeFight = fight(ridge);
  assert.ok(flatFight.engagements.length > 0, "flat terrain allows fire: " + JSON.stringify(flatFight.refusals));
  assert.equal(ridgeFight.engagements.length, 0, "ridge blocks fire: " + JSON.stringify(ridgeFight.engagements));
});

test("save/load with re-attached terrain is bit-identical and saves no online data", () => {
  // Keep this road away from the unit's route to detect stored copies of its endpoints.
  const road = roadAlong(2500, 750);
  const checkRoad = { points: road.points.map((p) => ({ lat: Math.round(p.lat * 1e6) / 1e6, lon: Math.round(p.lon * 1e6) / 1e6 })) };
  const loaded = loadedTerrain({
    elevFn: (lat) => 120 + (lat - ANCHOR.lat) * 3000,
    roads: [road],
  });
  const mark = (value) => {
    const text = JSON.stringify(value);
    assertNoOnlineTerrainData(value, { roads: { roadSegments: [] } });
    for (const point of checkRoad.points) {
      assert.equal(text.includes(String(point.lon)), false, "road points are not stored");
      assert.equal(text.includes(String(point.lat)), false, "road points are not stored");
    }
  };
  const st = TE.createGameState({ seed: 11, aiEnabled: false, units: units(), battleTerrain: loaded });
  assert.equal(TE.isBattleTerrainPending(st), false);
  assert.equal(TE.setUnitRoute(st, "z1", [offsetMeters(ANCHOR, 0, 700)]).ok, true);
  const store = createHistoryStore(TE.serializeGameState(st));
  TE.resolveTurn(st);
  const serialized = TE.serializeGameState(st);
  const saved = JSON.stringify(serialized);
  assert.equal(st.terrainSnapshot, undefined);
  assert.deepEqual(serialized.terrainRequest, JSON.parse(JSON.stringify(serializeBattleTerrainRequest(loaded))), "terrain request is saved");
  mark(st);
  mark(serialized);
  recordTurnSnapshot(store, serialized);
  const exported = exportSaveJson(store);
  mark(JSON.parse(exported));
  const historyState = rewindToTurn(importSaveJson(exported), st.turn);
  assert.equal(TE.isBattleTerrainPending(historyState), true);

  const loadedState = JSON.parse(saved);
  assert.equal(JSON.stringify(TE.serializeGameState(loadedState)), saved, "serialized state survives the round trip");
  assert.equal(TE.isBattleTerrainPending(loadedState), true);
  assert.throws(() => TE.resolveTurn(loadedState), (err) => err.code === "BATTLE_TERRAIN_PENDING");
  assert.equal(JSON.stringify(TE.serializeGameState(loadedState)), saved, "refused turn does not change the state");
  const pendingRoute = TE.setUnitRoute(loadedState, "z1", [offsetMeters(ANCHOR, 0, 700)]);
  assert.equal(pendingRoute.ok, false);
  assert.equal(pendingRoute.code, "BATTLE_TERRAIN_PENDING");

  const different = structuredClone(loaded);
  different.relief.grid.elevations[0] += 10;
  const mismatch = TE.attachBattleTerrain(loadedState, different);
  assert.equal(mismatch.ok, false);
  assert.equal(TE.isBattleTerrainPending(loadedState), true);

  assert.equal(TE.attachBattleTerrain(loadedState, structuredClone(loaded)).ok, true);
  assert.equal(TE.isBattleTerrainPending(loadedState), false);
  mark(loadedState);

  const hadManeuverEnv = Object.prototype.hasOwnProperty.call(loadedState, "maneuverEnv");
  const previousManeuverEnv = loadedState.maneuverEnv;
  loadedState.maneuverEnv = { ...(previousManeuverEnv ?? {}), roadSegments: createBattleTerrainEnv(loaded).roadSegments };
  mark(TE.serializeGameState(loadedState));
  if (hadManeuverEnv) loadedState.maneuverEnv = previousManeuverEnv;
  else delete loadedState.maneuverEnv;

  const a = TE.resolveTurn(st);
  const b = TE.resolveTurn(loadedState);
  assert.equal(JSON.stringify(TE.serializeGameState(loadedState)), JSON.stringify(TE.serializeGameState(st)), "next state is identical");
  assert.equal(JSON.stringify(b.phases), JSON.stringify(a.phases), "next turn result is identical");
  assert.deepEqual(loadedState.terrainRequest, st.terrainRequest);
});

test("without a snapshot the result matches the baseline", () => {
  const run = () => {
    const st = TE.createGameState({ seed: 21, aiEnabled: false, units: units(900) });
    assert.equal(TE.isBattleTerrainPending(st), false);
    st.units[0].fireTargetId = "r1";
    TE.setUnitRoute(st, "z1", [offsetMeters(ANCHOR, 0, 600)]);
    const reps = [];
    for (let i = 0; i < 3; i++) reps.push(TE.resolveTurn(st));
    return { state: JSON.stringify(TE.serializeGameState(st)), reps: JSON.stringify(reps.map((r) => r.phases)) };
  };
  const a = run();
  const b = run();
  assert.equal(a.state, b.state);
  assert.equal(a.reps, b.reps);
  const sha = (s) => createHash("sha256").update(s).digest("hex");
  // Canonical form independent of initialUnits storage compaction.
  // Derived from the pre-change engine (14c1cec) by normalizing its initialUnits
  // with compactInitialUnits; its original serialized-state hash was 25e84080….
  const canonical = JSON.parse(a.state);
  TE.compactInitialUnits(canonical);
  // requirement change 2027-01-01: no non-TOE casevac default per user; diff = casevac.stabPoints/vehicles/staging only
  assert.equal(sha(JSON.stringify(canonical)), "a942de4a7dc242975316ebe7dfee3d85190f4efb9992bc315a4b89a32ed1f8f0");
  assert.equal(sha(a.reps), "22311e28b347eafa800f1071ecdc2164d6010daaaf8c462c714c82527c9403ef");
  assert.equal(a.state.includes("terrainSnapshot"), false);
  assert.equal(a.state.includes("terrainRequest"), false);
  assert.equal(a.state.includes("battleTerrainRoads"), false);
});

function reliefRouteFixture() {
  const o = latLonToUtm(ANCHOR.lat, ANCHOR.lon);
  const local = (p) => {
    const u = latLonToUtm(p.lat, p.lon, { zone: o.zone });
    return [u.eastingM - o.eastingM, u.northingM - o.northingM];
  };
  const terrain = (fn) => {
    const center = offsetMeters(ANCHOR, 150, 0);
    const bbox = bboxAround({ lat: center.lat, lon: center.lon }, 600);
    const n = 121;
    return {
      bbox,
      request: syntheticRequest(),
      resolutionM: 10,
      cols: n,
      rows: n,
      relief: { source: "synthetic", providerId: "synthetic", providerVersion: "1", grid: grid(bbox, n, n, (lat, lon) => fn(...local({ lat, lon }))) },
      roads: { source: "synthetic", providerId: "synthetic", providerVersion: "1", roadSegments: [] },
    };
  };
  // A steep ridge across the direct route; its northern end can be bypassed.
  const ridge = terrain((x, y) => {
    const height = Math.max(0, 60 - Math.abs(x - 150) * 2);
    const along = y <= 40 ? 1 : Math.max(0, 1 - (y - 40) / 40);
    return 120 + height * along;
  });
  const dest = offsetMeters(ANCHOR, 300, 0);
  const goal = { lat: dest.lat, lon: dest.lon };
  return { local, terrain, ridge, goal };
}

function planReliefRoute(state, goal) {
  const res = TE.setUnitRoute(state, "z1", [goal], { maneuverMode: "fast" });
  assert.equal(res.ok, true, res.error);
  return state.units.find((u) => u.id === "z1").route.maneuverRoute;
}

test("a synthetic ridge changes the planned route and applies relief cost", () => {
  const { local, terrain, ridge, goal } = reliefRouteFixture();
  const mk = (loaded) => TE.createGameState({
    seed: 31, aiEnabled: false, units: units(), ...(loaded ? { battleTerrain: loaded } : {}),
  });
  const ridgeState = mk(ridge);
  const plain = planReliefRoute(mk(null), goal);
  const relief = planReliefRoute(ridgeState, goal);
  const flat = planReliefRoute(mk(terrain(() => 120)), goal);

  assert.notDeepEqual(relief.points, plain.points, "relief changes the route");
  const maxDev = (route) => Math.max(...route.points.map((p) => Math.abs(local(p)[1])));
  assert.ok(maxDev(plain) < 10, "without a snapshot the route is direct: " + maxDev(plain));
  assert.ok(maxDev(relief) > 30, "with a snapshot the route avoids the ridge: " + maxDev(relief));
  assert.ok(relief.distanceM > plain.distanceM, "detour is longer");

  const env = createBattleTerrainEnv(ridge);
  const maxHeight = (points) => {
    let h = -Infinity;
    for (let i = 1; i < points.length; i++) {
      for (let k = 0; k <= 20; k++) {
        const f = k / 20;
        const a = points[i - 1], b = points[i];
        h = Math.max(h, env.elevationAt({ lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f }));
      }
    }
    return h;
  };
  assert.ok(maxHeight(relief.points) < maxHeight(plain.points) - 10, "detour crosses lower ground");

  // A passable uphill slope must increase the terrain-dependent travel time.
  const uphill = planReliefRoute(mk(terrain((x) => 120 + Math.max(0, x) * 0.12)), goal);
  assert.ok(uphill.elevationGainM > 20, "uphill elevation gain: " + uphill.elevationGainM);
  assert.ok(uphill.baseEtaSec > flat.baseEtaSec, "uphill " + uphill.baseEtaSec + " s vs flat " + flat.baseEtaSec + " s");
  assert.ok(relief.baseEtaSec > plain.baseEtaSec, "ridge " + relief.baseEtaSec + " s vs no snapshot " + plain.baseEtaSec + " s");

  assert.equal("elevationAt" in (ridgeState.maneuverEnv ?? {}), false, "no elevation function is stored on state");
});

test("save and load give the same route on a synthetic ridge", () => {
  const { ridge, goal } = reliefRouteFixture();
  const st = TE.createGameState({ seed: 32, aiEnabled: false, units: units(), battleTerrain: ridge });
  const savedBefore = JSON.stringify(TE.serializeGameState(st));
  const restoredBefore = JSON.parse(savedBefore);
  const original = planReliefRoute(st, goal);
  assert.equal(TE.isBattleTerrainPending(restoredBefore), true);
  assert.equal(TE.attachBattleTerrain(restoredBefore, structuredClone(ridge)).ok, true);
  assert.equal(TE.isBattleTerrainPending(restoredBefore), false);
  const restored = planReliefRoute(restoredBefore, goal);
  assert.equal(JSON.stringify(restored), JSON.stringify(original), "route planned after loading is identical");

  const saved = JSON.stringify(TE.serializeGameState(st));
  const loadedState = JSON.parse(saved);
  assert.equal(JSON.stringify(TE.serializeGameState(loadedState)), saved, "saved state is identical");
  assertNoOnlineTerrainData(loadedState, { roads: { roadSegments: [] } });
  assert.equal(TE.isBattleTerrainPending(loadedState), true);
  assert.equal(TE.attachBattleTerrain(loadedState, structuredClone(ridge)).ok, true);
  assert.equal(JSON.stringify(loadedState.units[0].route.maneuverRoute), JSON.stringify(original));
  assert.equal("elevationAt" in (loadedState.maneuverEnv ?? {}), false);

  const a = planReliefRoute(st, goal);
  const b = planReliefRoute(loadedState, goal);
  assert.equal(JSON.stringify(b), JSON.stringify(a), "replanned routes are identical");
  assert.equal(JSON.stringify(TE.serializeGameState(loadedState)), JSON.stringify(TE.serializeGameState(st)));
});
