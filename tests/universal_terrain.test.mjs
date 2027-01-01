// Универсальность местности: без привязки логики к месту, локальные данные по пересечению bbox,
// районы в другой зоне UTM и в южном полушарии, неизменность поведения встроенного локального набора.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log("PASS ", name); }
  catch (e) { failed++; console.error("FAIL ", name, e && e.stack ? e.stack : e); }
}

const root = new URL("../", import.meta.url);
const DEM = await import("../src/terrain_dem.js");
const BT = await import("../src/battle_terrain_online.js");
const LOCAL = await import("../src/local_terrain_data.js");
const { latLonToUtm } = await import("../src/mgrs.js");

const OUR_MODULES = [
  "src/terrain_dem.js", "src/terrain_providers.js", "src/terrain_terrarium.js",
  "src/battle_terrain_areas.js", "src/battle_terrain_online.js", "src/battle_terrain_water.js",
  "src/pathfinding_relief_grid.js", "src/mgrs_pathfinding.js", "src/fastest_route.js",
  "src/maneuver_modes.js", "src/fow_istar.js", "src/physical_los.js", "src/local_terrain_data.js",
  "ui/mgrs_map_layer.js",
];

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

await test("1. Гигиена: в логике наших модулей нет названий мест и фиксированной зоны 36", () => {
  const place = /hostomel|gostomel|гостомел|chasiv|часов|часів|pokrovsk|покровск|irpin|ирпен|bucha|буча|antonov|антонов|moshchun|мощун/i;
  const zoneLit = /(?:\bZONE\b|\bHEMI\b|DEFAULT_ZONE|GRID_ZONE|fallbackZone\s*=)\s*=?\s*(?:36\b|["']N["'])|zone\s*(?:\?\?|\|\|)\s*36\b|zone:\s*36\b|utmToLatLon\(\s*36\s*,|\|\|\s*36\b/;
  const problems = [];
  for (const f of OUR_MODULES) {
    const code = stripComments(readFileSync(new URL(f, root), "utf8"));
    code.split("\n").forEach((line, i) => {
      // Совместимые имена экспортов (HOSTOMEL_*) и имя файла набора в реестре — не логика.
      const cleaned = line
        .replace(/HOSTOMEL_[A-Z_]+/g, "")
        .replace(/hostomelLocalAreaZones|bboxOverlapsHostomel|createHostomelTerrainEnv|hostomelReferencePoint/g, "")
        .replace(/localHostomel(Zones)?/g, "")
        .replace(/data\/local_terrain\/hostomel\.json|HOSTOMEL_LOCAL/g, "");
      if (place.test(cleaned)) problems.push(f + ":" + (i + 1) + " место: " + line.trim());
      if (zoneLit.test(cleaned)) problems.push(f + ":" + (i + 1) + " зона: " + line.trim());
    });
  }
  assert.deepEqual(problems, [], problems.join("\n"));
  assert.ok(readdirSync(new URL("data/local_terrain/", root)).includes("hostomel.json"), "зоны вынесены в data/local_terrain");
});

await test("2. Локальные данные загружаются по пересечению bbox, а не по названию", () => {
  const ds = LOCAL.LOCAL_TERRAIN_DATASETS;
  assert.ok(ds.length >= 1);
  const ext = ds[0].extent;
  const inside = { latMin: ext.latMin + 0.01, latMax: ext.latMin + 0.02, lonMin: ext.lonMin + 0.01, lonMax: ext.lonMin + 0.02 };
  assert.equal(LOCAL.localTerrainDatasetsForBbox(inside).length, 1);
  const far = { latMin: 48.2, latMax: 48.23, lonMin: 37.3, lonMax: 37.34 };
  assert.equal(LOCAL.localTerrainDatasetsForBbox(far).length, 0);
  assert.ok(LOCAL.localAreaZonesForBbox(inside).length > 0);
  assert.equal(LOCAL.localAreaZonesForBbox(far).length, 0);
  assert.equal(DEM.LOCAL_DATASET_TERRAIN_ZONES.length, ds[0].zones.length);
});

await test("3. Сетка AO выбирается по центру bbox: зона 37 и южное полушарие", () => {
  const f37 = DEM.createAoGridFrame({ latMin: 48.2, latMax: 48.23, lonMin: 37.3, lonMax: 37.34 });
  assert.equal(f37.zone, 37);
  assert.equal(f37.hemisphere, "N");
  const p = { lat: 48.215, lon: 37.32 };
  const g = f37.toGrid(p);
  const u = latLonToUtm(p.lat, p.lon);
  assert.equal(u.zone, 37);
  assert.ok(Math.abs(g.e - u.eastingM) < 1e-6 && Math.abs(g.n - u.northingM) < 1e-6);
  const back = f37.toLatLon(g);
  assert.ok(Math.abs(back.lat - p.lat) < 1e-7 && Math.abs(back.lon - p.lon) < 1e-7);

  const fs = DEM.createAoGridFrame({ lat: -33.45, lon: -70.66 });
  assert.equal(fs.zone, 19);
  assert.equal(fs.hemisphere, "S");
  const q = { lat: -33.45, lon: -70.66 };
  const gq = fs.toGrid(q);
  const uq = latLonToUtm(q.lat, q.lon);
  assert.ok(Math.abs(gq.e - uq.eastingM) < 1e-6 && Math.abs(gq.n - uq.northingM) < 1e-6);
  const bq = fs.toLatLon(gq);
  assert.ok(Math.abs(bq.lat - q.lat) < 1e-7 && Math.abs(bq.lon - q.lon) < 1e-7);
  assert.throws(() => DEM.createAoGridFrame(null), /bbox/);
});

await test("4. Район вне локальных данных: без данных встроенного набора, без ошибок, сетка по bbox", () => {
  for (const bbox of [
    { latMin: 48.2, latMax: 48.23, lonMin: 37.3, lonMax: 37.34 },
    { latMin: -33.47, latMax: -33.44, lonMin: -70.68, lonMax: -70.64 },
  ]) {
    const env = BT.createBattleTerrainEnv({ bbox, roads: { roadSegments: [] } });
    assert.equal(env.zones.length, 0, "нет локальных зон чужого места");
    assert.equal(env.obstacles.length, 0);
    assert.equal(env.aoGridFrame.zone, latLonToUtm((bbox.latMin + bbox.latMax) / 2, (bbox.lonMin + bbox.lonMax) / 2).zone);
    const c = { lat: (bbox.latMin + bbox.latMax) / 2, lon: (bbox.lonMin + bbox.lonMax) / 2 };
    // Изменение требования: высота никогда не NaN — плоская базовая высота 0 м и статус «рельеф не загружен», но не рельеф другого места.
    assert.equal(env.elevationAt(c), 0, "без рельефа и вне локального набора — плоская базовая высота, а не рельеф другого места");
    assert.equal(env.reliefStatus.flatFallback, true);
    assert.equal(env.reliefStatus.labelRu, "рельеф не загружен");
    const cov = DEM.coverAt(c, env);
    assert.equal(cov.coverType, "open");
  }
  assert.throws(() => BT.createBattleTerrainEnv({ roads: { roadSegments: [] } }), /bbox/);
  assert.throws(() => BT.createBattleTerrainEnv(null), /bbox/);
});

await test("5. Активная сетка AO: setActiveAoGridFrame переключает toAoGrid, сброс возвращает сетку локального набора", () => {
  // Изменение требования: без заданной сетки боя активной сетки нет (null), сетка встроенного набора не подставляется.
  assert.equal(DEM.getActiveAoGridFrame(), null);
  try {
    DEM.setActiveAoGridFrame({ lat: -33.45, lon: -70.66 });
    assert.equal(DEM.getActiveAoGridFrame().zone, 19);
    const g = DEM.toAoGrid({ lat: -33.45, lon: -70.66 });
    const u = latLonToUtm(-33.45, -70.66);
    assert.ok(Math.abs(g.e - u.eastingM) < 1e-6 && Math.abs(g.n - u.northingM) < 1e-6);
  } finally {
    DEM.setActiveAoGridFrame(null);
  }
  assert.equal(DEM.getActiveAoGridFrame(), null);
});

await test("6. Встроенный локальный набор: окружение совпадает с данными файла", () => {
  const ds = LOCAL.defaultLocalTerrainDataset();
  const env = DEM.createLocalDatasetTerrainEnv("hostomel");
  assert.equal(env.kind, ds.envKind);
  assert.equal(env.ao, ds.aoLabelRu);
  assert.equal(env.zone, ds.grid.zone);
  assert.equal(env.zones.length, ds.zones.length);
  assert.deepEqual(JSON.parse(JSON.stringify(env.zones)), JSON.parse(JSON.stringify(ds.zones)));
  assert.equal(env.referencePoints.length, ds.referencePoints.length);
  const bbox = { ...ds.extent };
  // Переименование (requirement change 2027-01-01: universal sandbox per user): localHostomel → localDataset.
  const benv = BT.createBattleTerrainEnv({ bbox, roads: { roadSegments: [] }, areas: { fallback: true, localDataset: true, zones: [] } });
  assert.ok(benv.zones.length > 0, "при откате слоя областей локальные зоны набора подключаются по пересечению bbox");
  assert.equal(benv.aoGridFrame.zone, ds.grid.zone);
  const ref = ds.referencePoints[0];
  assert.ok(Math.abs(benv.elevationAt({ lat: ref.lat, lon: ref.lon }) - DEM.elevationAt({ lat: ref.lat, lon: ref.lon })) < 1e-9);
});

console.log("Итого: " + passed + " пройдено, " + failed + " не пройдено");
if (failed) process.exitCode = 1;
