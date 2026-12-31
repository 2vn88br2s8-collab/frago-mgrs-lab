
import test from "node:test";
import assert from "node:assert/strict";
import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, describePosition, distanceMeters } from "../src/mgrs.js";
import { checkShooterLos } from "../src/squad_combat.js";
import { createBattleTerrainEnv, serializeBattleTerrain } from "../src/battle_terrain_online.js";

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

function loadedTerrain({ elevFn = () => 120, roads = [] } = {}) {
  const bbox = bboxAround(ANCHOR);
  return {
    bbox,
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

test("save/load with a terrain snapshot is bit-identical", () => {
  const loaded = loadedTerrain({
    elevFn: (lat) => 120 + (lat - ANCHOR.lat) * 3000,
    roads: [roadAlong(0, 750)],
  });
  const st = TE.createGameState({ seed: 11, aiEnabled: false, units: units(), battleTerrain: loaded });
  TE.setUnitRoute(st, "z1", [offsetMeters(ANCHOR, 0, 1500)]);
  TE.resolveTurn(st);
  const saved = JSON.stringify(TE.serializeGameState(st));
  assert.ok(saved.includes("terrainSnapshot"), "snapshot is saved");
  assert.equal(saved.includes("_battleTerrainEnv"), false);
  const loadedState = JSON.parse(saved);
  assert.equal(JSON.stringify(TE.serializeGameState(loadedState)), saved, "serialized state survives the round trip");
  const a = TE.resolveTurn(st);
  const b = TE.resolveTurn(loadedState);
  assert.equal(JSON.stringify(TE.serializeGameState(loadedState)), JSON.stringify(TE.serializeGameState(st)), "next state is identical");
  assert.equal(JSON.stringify(b.phases), JSON.stringify(a.phases), "next turn result is identical");
  assert.equal(JSON.stringify(loadedState.terrainSnapshot), JSON.stringify(serializeBattleTerrain(loaded)));
});

test("without a snapshot the result matches the baseline", () => {
  const run = () => {
    const st = TE.createGameState({ seed: 21, aiEnabled: false, units: units(900) });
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
  assert.equal(a.state.includes("terrainSnapshot"), false);
  assert.equal(a.state.includes("battleTerrainRoads"), false);
});
