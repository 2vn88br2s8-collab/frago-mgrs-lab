// tests/pathfinding_relief_perf.test.mjs — рельеф в планировщике: скорость и сохранение маршрутов.
// Эталонные значения сняты на f020e9c до оптимизации (медленный путь, прямой вызов elevationAt).
// Допуск: стоимость (etaSec) и длина отличаются не более чем на 1%; форма — расстояние Хаусдорфа
// между ломаными не более 3 клеток решётки поиска (клетка здесь 4 м, т.е. 12 м).
import test from "node:test";
import assert from "node:assert/strict";
import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, describePosition, latLonToUtm, utmToLatLon } from "../src/mgrs.js";
import { reliefGridSampler, setBattleElevationFrame } from "../src/pathfinding_relief_grid.js";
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

// Синтетическая боевая местность у границы зон 36/37 (36° в. д.); центр местности в зоне 37.
function boundaryFixture() {
  const center = { lat: 50.0, lon: 36.003 };
  const bbox = bboxAround(center, 1500);
  const cos = Math.cos((50 * Math.PI) / 180);
  const elevFn = (lat, lon) => {
    const x = (lon - 36) * 111320 * cos;
    const y = (lat - 50) * 111320;
    const height = Math.max(0, 60 - Math.abs(x) * 2);
    const along = y <= 40 ? 1 : Math.max(0, 1 - (y - 40) / 40);
    return 120 + height * along;
  };
  const cols = 151, rows = 151;
  const env = createBattleTerrainEnv({
    bbox, resolutionM: 20, cols, rows,
    relief: { grid: grid(bbox, cols, rows, elevFn) },
    roads: { roadSegments: [] },
  });
  return env;
}

test("маршрут через границу UTM 36/37 совпадает по стоимости с точным переводом в пределах 1%", () => {
  const env = boundaryFixture();
  const west = { lat: 50.0, lon: 35.9979 };
  const east = { lat: 50.0, lon: 36.0021 };
  assert.equal(env.utmZone, 37);
  assert.equal(latLonToUtm(west.lat, west.lon).zone, 36);
  assert.equal(latLonToUtm(east.lat, east.lon).zone, 37);

  for (const [start, goal] of [[west, east], [east, west]]) {
    const origin = latLonToUtm(start.lat, start.lon);
    // Эталон без быстрой аппроксимации и без сетки: точный перевод координат маршрута на каждый отсчёт.
    const exactElev = (e, n) => {
      const ll = utmToLatLon(origin.zone, origin.hemisphere, e, n);
      return env.elevationAt({ lat: ll.lat, lon: ll.lon });
    };
    const req = { start, goal, profileId: "btr80", roadSegments: [], marginM: 100 };
    const fast = findPath({ ...req, elevationAt: env.elevationAt });
    const exact = findPath({ ...req, elevationAt: exactElev });
    const label = "зона маршрута " + origin.zone;
    assert.ok(fast.found && exact.found, label + ": маршрут найден");
    assert.ok(relDiff(fast.totalTimeS, exact.totalTimeS) <= 0.01, label + ": totalTimeS " + fast.totalTimeS + " vs " + exact.totalTimeS);
    assert.ok(relDiff(fast.totalDistanceM, exact.totalDistanceM) <= 0.01, label + ": totalDistanceM " + fast.totalDistanceM + " vs " + exact.totalDistanceM);
    const toLocal = (p) => {
      const u = latLonToUtm(p.lat, p.lon, { zone: origin.zone });
      return [u.eastingM - origin.eastingM, u.northingM - origin.northingM];
    };
    const fp = fast.waypoints.map(toLocal);
    const h = hausdorff(fp, exact.waypoints.map(toLocal));
    assert.ok(h <= HAUSDORFF_LIMIT_M, label + ": Hausdorff " + h.toFixed(2) + " м");
    assert.ok(Math.max(...fp.map((p) => Math.abs(p[1]))) > 30, label + ": маршрут обходит хребет на границе");
    console.log(label + ", зона местности 37: " + fast.totalTimeS.toFixed(3) + " с, точный перевод " + exact.totalTimeS.toFixed(3) + " с");
  }
});

test("точка дальше 9 км от опорной точки переводится точным utmToLatLon", () => {
  const env = boundaryFixture();
  const anchor = { e: 285000, n: 5543000 };
  const seen = [];
  const spy = (a, b) => {
    seen.push(typeof a === "number" ? { numeric: true } : { lat: a.lat, lon: a.lon });
    return 100;
  };
  spy._demCacheId = env.elevationAt._demCacheId;
  for (const zone of [37, 36]) {
    setBattleElevationFrame(spy, 37, "N");
    const fresh = (a, b) => spy(a, b);
    fresh._demCacheId = env.elevationAt._demCacheId;
    setBattleElevationFrame(fresh, 37, "N");
    const sample = reliefGridSampler(fresh, zone, "N", anchor.e, anchor.n);
    // Внутри 9 км проверяем, что выборка близка к точной; снаружи требуется точное совпадение.
    seen.length = 0;
    sample(anchor.e + 1000, anchor.n + 1000);
    const inside = utmToLatLon(zone, "N", anchor.e + 1000, anchor.n + 1000);
    assert.equal(seen.length, 1);
    assert.ok(Math.abs(seen[0].lat - inside.lat) < 1e-6 && Math.abs(seen[0].lon - inside.lon) < 1e-6);

    for (const [de, dn] of [[9005, 0], [-9005, 0], [0, 9005], [0, -9005], [7000, 7000], [15000, -12000]]) {
      seen.length = 0;
      const e = anchor.e + de, n = anchor.n + dn;
      assert.ok(Math.hypot(de, dn) > 9000);
      sample(e, n);
      const exact = utmToLatLon(zone, "N", e, n);
      assert.deepEqual(seen, [{ lat: exact.lat, lon: exact.lon }], "зона " + zone + ", смещение " + de + ", " + dn);
    }
  }
});

test("растр coverAreas в WeakMap даёт тот же маршрут с укрытием и работает быстро на крупной карте", () => {
  const zone = 36, hemisphere = "N";
  const baseE = 300000, baseN = 5608000;
  const coverAreas = [
    {
      id: "forest_corridor",
      polygon: [
        { zone, hemisphere, eastingM: baseE + 50, northingM: baseN + 40 },
        { zone, hemisphere, eastingM: baseE + 750, northingM: baseN + 40 },
        { zone, hemisphere, eastingM: baseE + 750, northingM: baseN + 160 },
        { zone, hemisphere, eastingM: baseE + 50, northingM: baseN + 160 },
      ],
    },
    {
      id: "forest_distant",
      polygon: [
        { zone, hemisphere, eastingM: baseE + 12000, northingM: baseN + 10000 },
        { zone, hemisphere, eastingM: baseE + 14000, northingM: baseN + 10000 },
        { zone, hemisphere, eastingM: baseE + 14000, northingM: baseN + 12000 },
        { zone, hemisphere, eastingM: baseE + 12000, northingM: baseN + 12000 },
      ],
    },
  ];
  const elev = (e, n) => 120 + 5 * Math.sin((e - baseE) / 400);
  elev._demCacheId = 900001;
  elev._demResolutionM = 75;
  const start = { zone, hemisphere, eastingM: baseE, northingM: baseN };
  const goal = { zone, hemisphere, eastingM: baseE + 800, northingM: baseN };

  const t0 = performance.now();
  const rOpen = findPath({ start, goal, profileId: "btr80", preferCover: false, coverAreas, elevationAt: elev });
  const rCov1 = findPath({ start, goal, profileId: "btr80", preferCover: true, coverAreas, elevationAt: elev });
  const rCov2 = findPath({ start, goal, profileId: "btr80", preferCover: true, coverAreas, elevationAt: elev });
  const ms = performance.now() - t0;

  assert.equal(rOpen.found, true);
  assert.equal(rCov1.found, true);
  assert.equal(rCov2.found, true);
  assert.ok(rCov1.exposedDistanceM < rOpen.exposedDistanceM, "preferCover должен использовать лесную полосу для снижения открытого участка");
  assert.deepEqual(rCov2.points, rCov1.points, "повторный вызов через WeakMap должен быть бит-в-бит детерминирован");
  assert.ok(ms < 1500, `поиск с coverAreas и DEM должен быть быстрым (получено ${ms.toFixed(1)} мс)`);
});
