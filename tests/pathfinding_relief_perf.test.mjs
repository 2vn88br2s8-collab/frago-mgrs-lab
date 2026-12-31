// tests/pathfinding_relief_perf.test.mjs — рельеф в планировщике: скорость и сохранение маршрутов.
// Эталонные значения сняты на f020e9c до оптимизации (медленный путь, прямой вызов elevationAt).
// Допуск: стоимость (etaSec) и длина отличаются не более чем на 1%; форма — расстояние Хаусдорфа
// между ломаными не более 3 клеток решётки поиска (клетка здесь 4 м, т.е. 12 м).
import test from "node:test";
import assert from "node:assert/strict";
import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, describePosition, latLonToUtm } from "../src/mgrs.js";
import { findPath } from "../src/mgrs_pathfinding.js";
import { createBattleTerrainEnv } from "../src/battle_terrain_online.js";

const ANCHOR = { lat: 50.6025, lon: 30.1895 };
const LATTICE_CELL_M = 4;
const HAUSDORFF_LIMIT_M = 3 * LATTICE_CELL_M;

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
const syntheticRequest = () => ({ provider: { id: "synthetic", version: "1" }, zoom: null, transport: "endpoint", roads: { classes: ["primary"], tags: ["highway"] } });
function units() {
  const far = offsetMeters(ANCHOR, 6000, 0);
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
function loadedTerrain(roads) {
  const bbox = bboxAround(ANCHOR);
  return {
    bbox, request: syntheticRequest(), resolutionM: 50, cols: 81, rows: 81,
    relief: { source: "synthetic", providerId: "synthetic", providerVersion: "1", grid: grid(bbox, 81, 81, () => 120) },
    roads: { source: "synthetic", providerId: "synthetic", providerVersion: "1", roadSegments: roads },
  };
}
const O = latLonToUtm(ANCHOR.lat, ANCHOR.lon);
const local = (p) => {
  const u = latLonToUtm(p.lat, p.lon, { zone: O.zone });
  return [u.eastingM - O.eastingM, u.northingM - O.northingM];
};
function segDist(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const l = dx * dx + dy * dy;
  const t = l ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}
function hausdorff(P, Q) {
  const one = (A, B) => Math.max(...A.map((p) => Math.min(...B.slice(1).map((b, i) => segDist(p, B[i], b)), B.length === 1 ? Math.hypot(p[0] - B[0][0], p[1] - B[0][1]) : Infinity)));
  return Math.max(one(P, Q), one(Q, P));
}
function relDiff(a, b) { return Math.abs(a - b) / Math.max(Math.abs(b), 1e-12); }

// Эталон f020e9c: два маршрута 6 км из теста «a vehicle on a road segment ...».
const ROAD_BASELINE = {
  onRoad: { east: 0, distanceM: 6000.000000332864, etaSec: 854.5423647682801, local: [[0, 0], [-0.03, 3249.96], [0, 6000]] },
  offRoad: { east: 2000, distanceM: 6000, etaSec: 1320.00132000132, local: [[0, 0], [0, 6000]] },
};

function planRoad(east) {
  const st = TE.createGameState({ seed: 5, aiEnabled: false, units: units() });
  st.units[0].holdFire = true;
  st.units[1].holdFire = true;
  TE.attachBattleTerrain(st, loadedTerrain([roadAlong(east, 750)]));
  const t0 = performance.now();
  const res = TE.setUnitRoute(st, "z1", [offsetMeters(ANCHOR, 0, 6000)]);
  const ms = performance.now() - t0;
  assert.equal(res.ok, true, res.error);
  const mr = st.units[0].route.maneuverRoute;
  return { ms, distanceM: mr.distanceM, etaSec: mr.etaSec, local: st.units[0].route.points.map(local) };
}

test("два маршрута 6 км по дорогам и рельефу совпадают с эталоном в пределах 1%", () => {
  let total = 0;
  for (const [name, base] of Object.entries(ROAD_BASELINE)) {
    const r = planRoad(base.east);
    total += r.ms;
    assert.ok(relDiff(r.etaSec, base.etaSec) <= 0.01, name + ": etaSec " + r.etaSec + " vs " + base.etaSec);
    assert.ok(relDiff(r.distanceM, base.distanceM) <= 0.01, name + ": distanceM " + r.distanceM + " vs " + base.distanceM);
    const h = hausdorff(r.local, base.local);
    assert.ok(h <= HAUSDORFF_LIMIT_M, name + ": Hausdorff " + h.toFixed(2) + " м");
  }
  console.log("планирование двух маршрутов 6 км: " + total.toFixed(0) + " мс");
});

// Хребет из battle_terrain_engine: эталон f020e9c.
const RIDGE_BASELINE = {
  distanceM: 350.4062612759065,
  etaSec: 48.103819651776064,
  baseEtaSec: 45.37483561978668,
  local: [[0, 0], [112, 76], [120, 80], [128, 84], [172, 84], [180, 80], [300, 0]],
};

test("обход хребта остаётся в пределах 1% стоимости и 3 клеток по форме", () => {
  const center = offsetMeters(ANCHOR, 150, 0);
  const bbox = bboxAround({ lat: center.lat, lon: center.lon }, 600);
  const n = 121;
  const ridge = {
    bbox, request: syntheticRequest(), resolutionM: 10, cols: n, rows: n,
    relief: { source: "synthetic", providerId: "synthetic", providerVersion: "1", grid: grid(bbox, n, n, (lat, lon) => {
      const [x, y] = local({ lat, lon });
      const height = Math.max(0, 60 - Math.abs(x - 150) * 2);
      const along = y <= 40 ? 1 : Math.max(0, 1 - (y - 40) / 40);
      return 120 + height * along;
    }) },
    roads: { source: "synthetic", providerId: "synthetic", providerVersion: "1", roadSegments: [] },
  };
  const st = TE.createGameState({ seed: 31, aiEnabled: false, units: units(), battleTerrain: ridge });
  const dest = offsetMeters(ANCHOR, 300, 0);
  const res = TE.setUnitRoute(st, "z1", [{ lat: dest.lat, lon: dest.lon }], { maneuverMode: "fast" });
  assert.equal(res.ok, true, res.error);
  const mr = st.units[0].route.maneuverRoute;
  const pts = mr.points.map(local);
  assert.ok(relDiff(mr.etaSec, RIDGE_BASELINE.etaSec) <= 0.01, "etaSec " + mr.etaSec);
  assert.ok(relDiff(mr.baseEtaSec, RIDGE_BASELINE.baseEtaSec) <= 0.01, "baseEtaSec " + mr.baseEtaSec);
  assert.ok(relDiff(mr.distanceM, RIDGE_BASELINE.distanceM) <= 0.01, "distanceM " + mr.distanceM);
  const h = hausdorff(pts, RIDGE_BASELINE.local);
  assert.ok(h <= HAUSDORFF_LIMIT_M, "Hausdorff " + h.toFixed(2) + " м");
  assert.ok(Math.max(...pts.map((p) => p[1])) > 30, "маршрут обходит хребет");
});

test("сетка рельефа переиспользуется между вызовами и сбрасывается при смене _demCacheId", () => {
  const env = createBattleTerrainEnv(loadedTerrain([roadAlong(0, 750)]));
  let calls = 0;
  const elev = (a, b) => { calls++; return env.elevationAt(a, b); };
  elev._demCacheId = env.elevationAt._demCacheId;
  const req = { start: ANCHOR, goal: offsetMeters(ANCHOR, 0, 1500), profileId: "btr80", elevationAt: elev, roadSegments: env.roadSegments, preferRoads: true };
  const first = findPath(req);
  const afterFirst = calls;
  assert.ok(first.found && afterFirst > 0, "первый поиск снимает отметки");
  const second = findPath(req);
  assert.equal(calls, afterFirst, "повторный поиск читает кэш сетки");
  assert.deepEqual(second.waypoints, first.waypoints);
  elev._demCacheId += 1;
  findPath(req);
  assert.ok(calls > afterFirst, "смена _demCacheId сбрасывает кэш");
});
