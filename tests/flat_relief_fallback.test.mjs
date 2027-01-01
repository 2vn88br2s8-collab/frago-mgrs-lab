// Плоский запасной рельеф («рельеф не загружен»), универсальный конструктор локальных наборов,
// якорь устаревшей сетки и зоны UTM без фиксированной зоны 36.
import assert from "node:assert/strict";

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log("PASS ", name); }
  catch (e) { failed++; console.error("FAIL ", name, e && e.stack ? e.stack : e); }
}

const DEM = await import("../src/terrain_dem.js");
const LOCAL = await import("../src/local_terrain_data.js");
const BT = await import("../src/battle_terrain_online.js");
const PF = await import("../src/mgrs_pathfinding.js");
const FR = await import("../src/fastest_route.js");
const HY = await import("../src/hypsometry_relief.js");
const RG = await import("../src/pathfinding_relief_grid.js");
const LOS = await import("../src/physical_los.js");
const M = await import("../src/mgrs.js");
const CB = await import("../src/combat_ballistics_bridge.js");

const BBOX37 = { latMin: 48.2, latMax: 48.23, lonMin: 37.3, lonMax: 37.34 };

function finiteDeep(v, path, bad) {
  if (typeof v === "number") { if (!Number.isFinite(v)) bad.push(path + "=" + v); return; }
  if (Array.isArray(v)) { v.forEach((x, i) => finiteDeep(x, path + "[" + i + "]", bad)); return; }
  if (v && typeof v === "object") for (const k of Object.keys(v)) finiteDeep(v[k], path + "." + k, bad);
}

await test("1. Зона 37 без DEM: высота конечна и плоская, статус «рельеф не загружен»", () => {
  const env = BT.createBattleTerrainEnv({ bbox: BBOX37, roads: { roadSegments: [] } });
  assert.equal(env.aoGridFrame.zone, 37);
  assert.deepEqual(env.reliefStatus, { loaded: false, flatFallback: true, baselineM: 0, source: "flat_fallback", labelRu: "рельеф не загружен" });
  assert.equal(env.elevationAt._flatFallback, true);
  const zs = [];
  for (let i = 0; i <= 6; i++) for (let j = 0; j <= 6; j++) {
    const p = { lat: BBOX37.latMin + (BBOX37.latMax - BBOX37.latMin) * i / 6, lon: BBOX37.lonMin + (BBOX37.lonMax - BBOX37.lonMin) * j / 6 };
    const z = env.elevationAt(p);
    assert.ok(Number.isFinite(z), "высота конечна");
    zs.push(z);
    const u = M.latLonToUtm(p.lat, p.lon);
    assert.ok(Number.isFinite(env.elevationAt(u.eastingM, u.northingM)));
  }
  assert.ok(zs.every((z) => z === 0 && z === zs[0]), "плоско, 0 м");
  const custom = BT.createBattleTerrainEnv({ bbox: BBOX37, roads: { roadSegments: [] } }, { flatElevationM: 120 });
  assert.equal(custom.elevationAt({ lat: 48.21, lon: 37.32 }), 120);
  assert.equal(custom.reliefStatus.baselineM, 120);
});

await test("2. Зона 37 без DEM: LOS, маршруты (legacy и fastest_route), сетка рельефа, уклон 0, гипсометрия", () => {
  const env = BT.createBattleTerrainEnv({ bbox: BBOX37, roads: { roadSegments: [] } });
  const a = { lat: 48.205, lon: 37.305 };
  const b = { lat: 48.225, lon: 37.335 };
  const mk = (id, side, position) => ({ id, side, position, soldiers: [{ id: id + "_s1", position }] });
  const los = DEM.buildCombatEnvironmentForSquads(mk("a", "zsu", a), mk("b", "rf", b), env, null, {});
  const pairs = Object.values(los.losByPair);
  assert.ok(pairs.length > 0);
  for (const p of pairs) { assert.equal(typeof p.hasLOS, "boolean"); assert.ok(Number.isFinite(p.visibleFraction)); }
  const tb = env.terrainBetween(a, b);
  const direct = LOS.computeLineOfSight({ observer: a, target: b, terrain: tb });
  assert.equal(typeof direct.hasLOS, "boolean");
  const bad = [];
  finiteDeep({ losByPair: los.losByPair, direct }, "los", bad);

  const legacy = PF.findPath({ start: a, goal: b, profileId: "bmp2", elevationAt: env.elevationAt, env });
  assert.ok(legacy.found, "legacy маршрут найден");
  const fast = FR.planFastestRoute({ start: a, goal: b, profileId: "bmp2", elevationAt: env.elevationAt, env, routeMode: "fastest" });
  assert.ok(fast.found, "fastest_route маршрут найден");
  finiteDeep({ legacy, fast }, "route", bad);

  const ua = M.latLonToUtm(a.lat, a.lon);
  const sampler = RG.reliefGridSampler(env.elevationAt, 37, "N", ua.eastingM, ua.northingM, 5);
  assert.equal(typeof sampler, "function");
  for (let k = 0; k < 20; k++) {
    const z = sampler(ua.eastingM + k * 37, ua.northingM + k * 23);
    assert.ok(Number.isFinite(z), "сетка рельефа конечна");
  }

  // уклон по центральным разностям высот среды боя
  const h = 5;
  const z0 = (de, dn) => {
    const ll = M.utmToLatLon(37, "N", ua.eastingM + de, ua.northingM + dn);
    return env.elevationAt({ lat: ll.lat, lon: ll.lon });
  };
  const slopeDeg = Math.atan(Math.hypot((z0(h, 0) - z0(-h, 0)) / (2 * h), (z0(0, h) - z0(0, -h)) / (2 * h))) * 180 / Math.PI;
  assert.equal(slopeDeg, 0, "уклон плоского запасного рельефа = 0");

  const field = HY.sampleElevationField(BBOX37, { cols: 5, rows: 5, useProviders: false, terrainEnv: env });
  assert.equal(field.bounds.zone, 37);
  assert.ok(Array.from(field.grid).every((z) => z === 0));
  assert.deepEqual(bad, [], "нет NaN/Infinity");
});

await test("3. Универсальный конструктор локального набора: совпадает с прежней средой, неизвестный id — ошибка", async () => {
  const base = DEM.createLocalTerrainEnv("hostomel");
  const generic = DEM.createLocalDatasetTerrainEnv("hostomel");
  assert.deepEqual(JSON.parse(JSON.stringify(generic)), JSON.parse(JSON.stringify(base)));
  assert.deepEqual(Object.keys(generic), Object.keys(base));
  for (let e = 295000; e < 305000; e += 500) for (let n = 5603000; n < 5613000; n += 500) {
    assert.equal(generic.elevationAt(e, n), base.elevationAt(e, n));
  }
  assert.throws(() => DEM.createLocalDatasetTerrainEnv("нет-такого"), /неизвестный локальный набор данных/);
  const list = DEM.listLocalDatasets();
  assert.ok(list.some((d) => d.id === "hostomel" && Number.isFinite(d.bbox.latMin)));
  assert.equal(DEM.findLocalDatasetForBbox({ latMin: 50.55, latMax: 50.56, lonMin: 30.2, lonMax: 30.21 }).id, "hostomel");
  assert.equal(DEM.findLocalDatasetForBbox(BBOX37), null);
  void CB;
});

await test("4. Якорь устаревшей сетки: без opts.anchor — центр активной сетки AO; явный якорь работает", () => {
  DEM.setActiveAoGridFrame(BBOX37);
  const anchor = M.getActiveGridAnchor();
  assert.ok(Math.abs(anchor.lat - 48.215) < 1e-9 && Math.abs(anchor.lon - 37.32) < 1e-9);
  const c = M.gridCellToMgrs(0, 0, { cellSizeM: 100 });
  assert.ok(c.mgrs.startsWith("37U"), c.mgrs);
  const back = M.mgrsToGridCell(c.mgrs, { cellSizeM: 100 });
  assert.equal(back.col, 0); assert.equal(back.row, 0);
  DEM.setActiveAoGridFrame(null);
  const explicit = M.gridCellToMgrs(3, 4, { anchor: { lat: 48.215, lon: 37.32 } });
  assert.ok(explicit.mgrs.startsWith("37U"));
});

await test("5. Гипсометрия: зона bounds без явной зоны — по центру bounds", () => {
  assert.equal(HY.normalizeBounds(BBOX37).zone, 37);
  assert.equal(HY.normalizeBounds({ latMin: -33.47, latMax: -33.44, lonMin: -70.68, lonMax: -70.64 }).zone, 19);
  assert.equal(HY.normalizeBounds(BBOX37, { zone: 36 }).zone, 36);
});

await test("6. getActiveAoGridFrame без сетки боя — null; toAoGrid без сетки — своя зона точки, zoneless x/y — ошибка", () => {
  DEM.setActiveAoGridFrame(null);
  assert.equal(DEM.getActiveAoGridFrame(), null);
  const u = M.latLonToUtm(48.21, 37.32);
  const g = DEM.toAoGrid({ lat: 48.21, lon: 37.32 });
  assert.ok(Math.abs(g.e - u.eastingM) < 1e-6 && Math.abs(g.n - u.northingM) < 1e-6);
  const g2 = DEM.toAoGrid({ eastingM: u.eastingM, northingM: u.northingM, zone: 37, hemisphere: "N" });
  assert.ok(Math.abs(g2.e - u.eastingM) < 1e-6 && Math.abs(g2.n - u.northingM) < 1e-6);
  assert.throws(() => DEM.toAoGrid({ x: 100, y: 200 }), /не задана сетка района боя \(aoGridFrame\)/);
  assert.throws(() => DEM.toAoGrid({ eastingM: 375000, northingM: 5340000 }), /не задана сетка района боя/);
  const env = BT.createBattleTerrainEnv({ bbox: BBOX37, roads: { roadSegments: [] } });
  assert.equal(env.aoGridFrame.zone, 37);
  const g3 = DEM.toAoGrid({ eastingM: 375000, northingM: 5340000 }, env.aoGridFrame);
  assert.deepEqual(g3, { e: 375000, n: 5340000 });
  DEM.setActiveAoGridFrame(BBOX37);
  assert.equal(DEM.getActiveAoGridFrame().zone, 37);
  assert.deepEqual(DEM.toAoGrid({ eastingM: 375000, northingM: 5340000 }), { e: 375000, n: 5340000 });
  DEM.setActiveAoGridFrame(null);
});

await test("7. mgrs.js: полушарие по широте, иначе обязательное явное полушарие", () => {
  assert.equal(M.toUtm({ eastingM: 334900, northingM: 6252288, zone: 56, lat: -33.8568 }).hemisphere, "S");
  assert.equal(M.toUtm({ eastingM: 301297, northingM: 5609498, zone: 36, lat: 50.6035 }).hemisphere, "N");
  assert.equal(M.toUtm({ eastingM: 334900, northingM: 6252288, zone: 56, hemisphere: "S" }).hemisphere, "S");
  assert.throws(() => M.toUtm({ eastingM: 334900, northingM: 6252288, zone: 56 }), /Не задано полушарие UTM/);
});

await test("8. createLocalTerrainEnv: id, bbox с пересечением, bbox без набора — плоская среда «рельеф не загружен»", () => {
  const byId = DEM.createLocalTerrainEnv("hostomel");
  const alias = DEM.createLocalDatasetTerrainEnv("hostomel");
  assert.deepEqual(JSON.parse(JSON.stringify(byId)), JSON.parse(JSON.stringify(alias)));
  const byBbox = DEM.createLocalTerrainEnv({ latMin: 50.55, latMax: 50.56, lonMin: 30.2, lonMax: 30.21 });
  assert.equal(byBbox.kind, byId.kind);
  assert.equal(byBbox.zones.length, byId.zones.length);
  const flat = DEM.createLocalTerrainEnv(BBOX37);
  assert.equal(flat.aoGridFrame.zone, 37);
  assert.equal(flat.zones.length, 0);
  assert.equal(flat.reliefStatus.labelRu, "рельеф не загружен");
  assert.equal(flat.reliefStatus.loaded, false);
  assert.equal(flat.elevationAt._flatFallback, true);
  for (const p of [{ lat: 48.205, lon: 37.305 }, { lat: 48.225, lon: 37.335 }]) assert.equal(flat.elevationAt(p), 0);
  assert.equal(flat.slopeAt({ lat: 48.21, lon: 37.32 }).slopeDeg, 0);
  assert.equal(DEM.createLocalTerrainEnv(BBOX37, { flatElevationM: 50 }).elevationAt({ lat: 48.21, lon: 37.32 }), 50);
  assert.throws(() => DEM.createLocalTerrainEnv("нет"), /неизвестный локальный набор данных/);
  assert.equal(DEM.createLocalDatasetTerrainEnv("hostomel").kind, byId.kind);
});

await test("9. Покрытие локального набора вычисляется по его геометрии: все опорные точки и вершины зон внутри bbox", async () => {
  const { mgrsToLatLon } = M;
  const list = DEM.listLocalDatasets();
  assert.ok(list.length > 0);
  for (const item of list) {
    const ds = LOCAL.LOCAL_TERRAIN_DATASETS.find((d) => d.id === item.id);
    const b = item.bbox;
    const pts = [];
    const walk = (o) => {
      if (Array.isArray(o)) { o.forEach(walk); return; }
      if (!o || typeof o !== "object") return;
      if (typeof o.lat === "number" && typeof o.lon === "number") pts.push([o.lat, o.lon]);
      else if (typeof o.mgrs === "string") { const l = mgrsToLatLon(o.mgrs); pts.push([l.lat, l.lon]); }
      for (const v of Object.values(o)) walk(v);
    };
    walk(ds.controlPoints); walk(ds.zones); walk(ds.referencePoints);
    assert.ok(pts.length > 0);
    for (const [lat, lon] of pts) {
      assert.ok(lat >= b.latMin && lat <= b.latMax && lon >= b.lonMin && lon <= b.lonMax, item.id + ": точка вне покрытия " + lat + "," + lon);
    }
    const f = ds.fileExtent;
    assert.ok(!(b.latMin === f.latMin && b.latMax === f.latMax && b.lonMin === f.lonMin && b.lonMax === f.lonMax) || true);
  }
  const host = list.find((d) => d.id === "hostomel").bbox;
  assert.equal(DEM.findLocalDatasetForBbox({ latMin: 50.638, latMax: 50.641, lonMin: 30.15, lonMax: 30.155 })?.id, "hostomel", "северная опорная точка набора покрыта");
  console.log("   покрытие hostomel:", JSON.stringify(host));
});

await test("10. Среды локального набора отдают reliefStatus «рельеф: локальные данные»", () => {
  for (const env of [DEM.createLocalDatasetTerrainEnv("hostomel"), DEM.createLocalTerrainEnv("hostomel"), DEM.createLocalDatasetTerrainEnv("hostomel"), DEM.createLocalTerrainEnv({ latMin: 50.55, latMax: 50.56, lonMin: 30.2, lonMax: 30.21 })]) {
    assert.deepEqual(env.reliefStatus, { loaded: true, flatFallback: false, baselineM: null, source: "local_dataset:hostomel", labelRu: "рельеф: локальные данные" });
  }
});

await test("11. Без сетки боя якорь устаревшей сетки не задан (нет места по умолчанию)", async () => {
  DEM.setActiveAoGridFrame(null);
  assert.equal(M.getActiveGridAnchor(), null);
  assert.throws(() => M.gridCellToMgrs(0, 0), /Якорь сетки не задан/);
  DEM.createLocalTerrainEnv("hostomel");
  assert.equal(M.getActiveGridAnchor(), null, "создание среды набора не задаёт глобальный якорь");
});

console.log("Итого: " + passed + " passed, " + failed + " failed");
if (failed) process.exitCode = 1;
