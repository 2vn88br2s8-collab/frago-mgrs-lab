import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, describePosition, distanceMeters, latLonToUtm } from "../src/mgrs.js";
import { createBattleTerrainEnv } from "../src/battle_terrain_online.js";

const ANCHOR = { lat: 50.6025, lon: 30.1895 };

function squad(side, anchor, seed) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(anchor).mgrs, seed });
  return p.soldiers.filter((s) => s.squadId === "sq1");
}

function units() {
  const far = offsetMeters(ANCHOR, 6000, 0);
  return [
    { id: "z1", name: "z1", side: "zsu", position: { ...ANCHOR }, vehicleProfileId: "btr80", soldiers: squad("zsu", ANCHOR, 11) },
    { id: "r1", name: "r1", side: "rf", position: { lat: far.lat, lon: far.lon }, soldiers: squad("rf", far, 12) },
  ];
}

function bboxAround(center, halfM = 2500) {
  const sw = offsetMeters(center, -halfM, -halfM);
  const ne = offsetMeters(center, halfM, halfM);
  return { latMin: sw.lat, latMax: ne.lat, lonMin: sw.lon, lonMax: ne.lon };
}

function rect(east0, north0, east1, north1) {
  const pts = [
    offsetMeters(ANCHOR, east0, north0),
    offsetMeters(ANCHOR, east1, north0),
    offsetMeters(ANCHOR, east1, north1),
    offsetMeters(ANCHOR, east0, north1),
  ];
  return pts.map((p) => ({ lat: p.lat, lon: p.lon }));
}

function loadedAreas({ zones = [], soilCode = 7 } = {}) {
  const bbox = bboxAround(ANCHOR);
  const cols = 21, rows = 21;
  const elevations = Array(cols * rows).fill(120);
  return {
    bbox,
    request: {
      provider: { id: "synthetic", version: "1" },
      zoom: null,
      transport: "endpoint",
      roads: { classes: ["primary"], tags: ["highway"] },
    },
    resolutionM: 50,
    cols: 81,
    rows: 81,
    relief: { source: "synthetic", providerId: "synthetic", providerVersion: "1", grid: { bbox, cols: 81, rows: 81, elevations: Array(81 * 81).fill(120) } },
    roads: { source: "synthetic", providerId: "synthetic", providerVersion: "1", roadSegments: [] },
    areas: { source: "synthetic", zones },
    soil: { source: "synthetic", grid: { bbox, cols, rows, values: Array(cols * rows).fill(soilCode) } },
  };
}

function drive(loaded, weather, destEast = 900) {
  const st = TE.createGameState({ seed: 5, aiEnabled: false, units: units(), ...(loaded ? { battleTerrain: loaded } : {}) });
  st.units[0].holdFire = true;
  st.units[1].holdFire = true;
  if (weather) st.weather = weather;
  const dest = offsetMeters(ANCHOR, destEast, 0);
  const res = TE.setUnitRoute(st, "z1", [dest], { maneuverMode: "fast" });
  assert.equal(res.ok, true, res.error);
  const route = st.units[0].route.maneuverRoute;
  TE.resolveTurn(st);
  return {
    movedM: distanceMeters(ANCHOR, st.units[0].position),
    route,
    points: route.points,
  };
}

function crossesBox(points, east0, east1, north0, north1) {
  const o = latLonToUtm(ANCHOR.lat, ANCHOR.lon);
  const local = (p) => {
    const u = latLonToUtm(p.lat, p.lon, { zone: o.zone });
    return [u.eastingM - o.eastingM, u.northingM - o.northingM];
  };
  for (let i = 1; i < points.length; i++) {
    const a = local(points[i - 1]);
    const b = local(points[i]);
    for (let k = 0; k <= 20; k++) {
      const t = k / 20;
      const x = a[0] + (b[0] - a[0]) * t;
      const y = a[1] + (b[1] - a[1]) * t;
      if (x >= east0 && x <= east1 && y >= north0 && y <= north1) return true;
    }
  }
  return false;
}

test("a forest strip slows a vehicle route or makes it detour", () => {
  const forest = { id: "forest1", kind: "forest", polygon: rect(150, -700, 750, 700) };
  const open = drive(loadedAreas(), null);
  const wood = drive(loadedAreas({ zones: [forest] }), null);
  const detour = Math.max(...wood.points.map((p) => {
    const o = latLonToUtm(ANCHOR.lat, ANCHOR.lon);
    const u = latLonToUtm(p.lat, p.lon, { zone: o.zone });
    return Math.abs(u.northingM - o.northingM);
  }));
  const slower = wood.movedM < open.movedM - 1 || wood.route.etaSec > open.route.etaSec * 1.05;
  assert.ok(slower || detour > 90,
    "forest moved " + wood.movedM.toFixed(1) + " vs open " + open.movedM.toFixed(1) + ", eta " + wood.route.etaSec + " vs " + open.route.etaSec + ", detour " + detour.toFixed(1));
});

test("a village is crossed at a cost, not avoided entirely", () => {
  const village = { id: "village1", kind: "building", polygon: rect(250, -180, 550, 180), surface: "urban_light" };
  const open = drive(loadedAreas(), null);
  const town = drive(loadedAreas({ zones: [village] }), null);
  assert.equal(crossesBox(town.points, 250, 550, -180, 180), true, "route crosses the village");
  assert.ok(town.movedM < open.movedM - 1 || town.route.etaSec > open.route.etaSec,
    "village moved " + town.movedM.toFixed(1) + " vs open " + open.movedM.toFixed(1));
  const env = createBattleTerrainEnv(loadedAreas({ zones: [village] }));
  const mid = offsetMeters(ANCHOR, 400, 0);
  assert.equal(env.surfaceAt(mid.lat, mid.lon), "urban_light");
});

test("clay with rain is slower than without rain and slower than sand with rain", () => {
  const clay = loadedAreas({ soilCode: 7 });
  const sand = loadedAreas({ soilCode: 1 });
  const mud = { ground: "mud", kind: "rain", precipitation: "rain" };
  const clayDry = drive(clay, null, 700);
  const clayRain = drive(clay, mud, 700);
  const sandRain = drive(sand, mud, 700);
  assert.ok(clayRain.movedM < clayDry.movedM - 1, "clay rain " + clayRain.movedM.toFixed(1) + " vs clay dry " + clayDry.movedM.toFixed(1));
  assert.ok(clayRain.movedM < sandRain.movedM - 1, "clay rain " + clayRain.movedM.toFixed(1) + " vs sand rain " + sandRain.movedM.toFixed(1));
});

test("without battle terrain the result matches the base hashes", () => {
  const far = offsetMeters(ANCHOR, 900, 0);
  const st = TE.createGameState({ seed: 21, aiEnabled: false, units: [
    { id: "z1", name: "z1", side: "zsu", position: { ...ANCHOR }, vehicleProfileId: "btr80", soldiers: squad("zsu", ANCHOR, 11) },
    { id: "r1", name: "r1", side: "rf", position: { lat: far.lat, lon: far.lon }, soldiers: squad("rf", far, 12) },
  ] });
  st.units[0].fireTargetId = "r1";
  TE.setUnitRoute(st, "z1", [offsetMeters(ANCHOR, 0, 600)]);
  const reps = [];
  for (let i = 0; i < 3; i++) reps.push(TE.resolveTurn(st));
  const sha = (s) => createHash("sha256").update(s).digest("hex");
  // Canonical form independent of initialUnits storage compaction.
  // Derived from the pre-change engine (14c1cec) by normalizing its initialUnits
  // with compactInitialUnits; its original serialized-state hash was 25e84080….
  const canonical = JSON.parse(JSON.stringify(TE.serializeGameState(st)));
  TE.compactInitialUnits(canonical);
  // requirement change 2027-01-01: no non-TOE casevac default per user; diff = casevac.stabPoints/vehicles/staging only
  assert.equal(sha(JSON.stringify(canonical)), "a942de4a7dc242975316ebe7dfee3d85190f4efb9992bc315a4b89a32ed1f8f0");
  assert.equal(sha(JSON.stringify(reps.map((r) => r.phases))), "22311e28b347eafa800f1071ecdc2164d6010daaaf8c462c714c82527c9403ef");
});
