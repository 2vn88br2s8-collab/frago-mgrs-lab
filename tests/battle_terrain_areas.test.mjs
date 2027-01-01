import { Buffer } from "node:buffer";
// Офлайн-тесты слоя лесов/застройки, покрытий дорог и почв района боя (мокированный fetchImpl).
import assert from "node:assert/strict";

let globalNetworkCalls = 0;
globalThis.fetch = async () => { globalNetworkCalls++; throw new Error("Несанкционированный сетевой вызов"); };
const storageAccess = [];
for (const name of ["localStorage", "sessionStorage", "indexedDB"]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    get() { storageAccess.push(name); return { setItem() { storageAccess.push(name + ".setItem"); }, getItem() { return null; }, open() { storageAccess.push(name + ".open"); } }; },
  });
}

const BT = await import("../src/battle_terrain_online.js");
const A = await import("../src/battle_terrain_areas.js");
const TP = await import("../src/terrain_providers.js");
const DEM = await import("../src/terrain_dem.js");
const MM = await import("../src/maneuver_modes.js");
const PF = await import("../src/mgrs_pathfinding.js");
const { latLonToUtm, offsetMeters } = await import("../src/mgrs.js");

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log("PASS ", name); }
  catch (e) { failed++; console.error("FAIL ", name, e && e.stack ? e.stack : e); }
}

const BBOX = { latMin: 48.200000, latMax: 48.230000, lonMin: 37.300000, lonMax: 37.340000 };
const HOST_BBOX = { latMin: 50.560000, latMax: 50.600000, lonMin: 30.190000, lonMax: 30.240000 };
function makeRequest(bbox = BBOX, cols = 7, rows = 5) {
  return {
    bbox, marginM: 500, resolutionM: 180, cols, rows, sampleCount: cols * rows, onlineRequired: true,
    roads: { bbox: { ...bbox }, highways: ["motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential", "track", "service"], tags: ["highway", "surface", "bridge", "lanes"] },
  };
}

function streamResponse(body, status = 200) {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  return {
    ok: status >= 200 && status < 300, status,
    headers: { get: () => null },
    body: new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }),
  };
}

// Несжатый TIFF 8 бит, 2 канала (значение, альфа), строка 0 — север.
function makeTiff8(width, height, valueAt) {
  const ifdOff = 8;
  const entries = 10;
  const dataOff = ifdOff + 2 + entries * 12 + 4;
  const buf = Buffer.alloc(dataOff + width * height * 2);
  buf.write("II", 0); buf.writeUInt16LE(42, 2); buf.writeUInt32LE(ifdOff, 4);
  buf.writeUInt16LE(entries, ifdOff);
  const tags = [[256, width], [257, height], [258, 8], [259, 1], [262, 1], [273, dataOff], [277, 2], [278, height], [279, width * height * 2], [284, 1]];
  tags.sort((a, b) => a[0] - b[0]);
  tags.forEach(([tag, val], i) => {
    const off = ifdOff + 2 + i * 12;
    // requirement change 2027-01-01: 10 m TIFF mock strip byte count exceeds UInt16 (>65535), use TIFF LONG (type 4) when needed.
    buf.writeUInt16LE(tag, off); buf.writeUInt16LE(val > 65535 ? 4 : 3, off + 2); buf.writeUInt32LE(1, off + 4); if (val > 65535) buf.writeUInt32LE(val, off + 8); else buf.writeUInt16LE(val, off + 8);
  });
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    buf[dataOff + (y * width + x) * 2] = valueAt(x, y);
    buf[dataOff + (y * width + x) * 2 + 1] = 255;
  }
  return new Uint8Array(buf);
}

const midLat = (BBOX.latMin + BBOX.latMax) / 2;
const midLon = (BBOX.lonMin + BBOX.lonMax) / 2;
function roadsPayload(extra = []) {
  return { elements: [
    { type: "way", id: 1, tags: { highway: "primary", surface: "asphalt", lanes: "2" }, geometry: [{ lat: midLat, lon: BBOX.lonMin }, { lat: midLat, lon: BBOX.lonMax }] },
    { type: "way", id: 2, tags: { highway: "track", tracktype: "grade4" }, geometry: [{ lat: BBOX.latMin, lon: midLon + 0.01 }, { lat: BBOX.latMax, lon: midLon + 0.01 }] },
    { type: "way", id: 3, tags: { highway: "secondary", surface: "asphalt", smoothness: "very_bad" }, geometry: [{ lat: BBOX.latMin, lon: midLon - 0.01 }, { lat: BBOX.latMax, lon: midLon - 0.01 }] },
    ...extra,
  ] };
}
function rect(lat, lon, dLat, dLon) {
  return [{ lat, lon }, { lat, lon: lon + dLon }, { lat: lat + dLat, lon: lon + dLon }, { lat: lat + dLat, lon }, { lat, lon }];
}
function areasElements() {
  return [
    { type: "way", id: 50, tags: { landuse: "forest", name: "Лес" }, geometry: rect(BBOX.latMin + 0.003, BBOX.lonMin + 0.003, 0.008, 0.01) },
    { type: "relation", id: 60, tags: { landuse: "residential" }, members: [
      { type: "way", ref: 61, role: "outer", geometry: rect(midLat + 0.004, midLon + 0.004, 0.006, 0.008).slice(0, 3) },
      { type: "way", ref: 62, role: "outer", geometry: rect(midLat + 0.004, midLon + 0.004, 0.006, 0.008).slice(2) },
    ] },
    { type: "way", id: 70, tags: { building: "yes" }, geometry: rect(midLat, midLon, 0.001, 0.001) },
  ];
}

// Маршрутизатор запросов: records calls.
function makeFetch(calls, cfg = {}) {
  return async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || "GET", body: init.body ?? null, cache: init.cache });
    if (u.includes("/terrarium/")) return streamResponse("", 500);
    if (u.startsWith(A.LANDCOVER_CROP_ENDPOINT)) {
      if (cfg.landcoverFail) return streamResponse("", 503);
      const m = /\/(\d+)x(\d+)\.tif/.exec(u);
      const cols = Number(m[1]), rows = Number(m[2]);
      // северная половина (верх растра) — лес (18), юго-восток — застройка (1)
      return streamResponse(makeTiff8(cols, rows, cfg.cover ?? ((x, y) => (y < rows / 2 ? 18 : x > cols / 2 ? 1 : 5))));
    }
    if (u.startsWith(A.SOIL_WCS_ENDPOINT)) {
      if (cfg.soilFail) return streamResponse("", 500);
      const cols = Number(/SCALESIZE=Long\((\d+)\)/.exec(u)[1]);
      const rows = Number(/Lat\((\d+)\)/.exec(u)[1]);
      return streamResponse(makeTiff8(cols, rows, cfg.soil ?? (() => 7)));
    }
    const body = decodeURIComponent(String(init.body || "").replace(/^data=/, ""));
    const payload = roadsPayload(body.includes("landuse") ? areasElements() : []);
    return streamResponse(JSON.stringify(payload));
  };
}

await test("1. Преобразование и упрощение полигонов Overpass: лес, отношение застройки, обрезка, без отдельных зданий", () => {
  const req = makeRequest();
  const zones = A.buildAreaZonesFromOsm({ elements: areasElements() }, req);
  assert.equal(zones.length, 2, "отдельное здание не должно становиться зоной");
  const forest = zones.find((z) => z.kind === "forest");
  const built = zones.find((z) => z.kind === "building");
  assert.ok(forest && built);
  assert.equal(built.surface, "urban_light");
  assert.equal(built.assumption, "допущение");
  for (const z of zones) for (const p of z.polygon) {
    for (const k of ["eastingM", "northingM", "easting", "northing", "zone", "hemisphere", "mgrs", "lat", "lon"]) assert.ok(k in p, k);
    assert.equal(p.zone, 37); // requirement change 2027-01-01: universal sandbox per user — зона считается по координатам (lon 37.3 → зона 37)
  }
  // упрощение: лишние точки на прямой удаляются
  const frame = { toXY: (p) => ({ x: p.lon * 74000, y: p.lat * 111000 }) };
  const ring = [];
  for (let i = 0; i <= 20; i++) ring.push({ lat: 48.2, lon: 37.3 + i * 0.0005 });
  for (let i = 20; i >= 0; i--) ring.push({ lat: 48.21 + (i % 2) * 0.00001, lon: 37.3 + i * 0.0005 });
  const simp = A.simplifyRing(ring, 15, frame);
  assert.ok(simp.length < ring.length / 3, "упрощение должно убрать точки: " + simp.length);
  // обрезка по bbox
  const big = [{ lat: 48.19, lon: 37.29 }, { lat: 48.19, lon: 37.35 }, { lat: 48.24, lon: 37.35 }, { lat: 48.24, lon: 37.29 }];
  const clipped = A.clipRingToBbox(big, BBOX);
  for (const p of clipped) {
    assert.ok(p.lat >= BBOX.latMin - 1e-9 && p.lat <= BBOX.latMax + 1e-9 && p.lon >= BBOX.lonMin - 1e-9 && p.lon <= BBOX.lonMax + 1e-9);
  }
  const q = BT.buildOverpassBattleQuery(req, true);
  assert.ok(q.includes("out geom qt;") && q.includes('landuse"="forest"') && q.includes("relation") && !q.includes("building"));
  assert.equal(BT.buildOverpassBattleQuery(req, false), BT.buildOverpassRoadQuery(req));
  assert.equal(TP.setAreaFetcher, BT.setAreaFetcher);
});

// requirement change 2027-01-01: 10 m landcover raster per user — вырезка запрашивается на родном 10 м разрешении в Uint8Array без полигонизации в 180 м зоны.
await test("2. Растр земного покрова — основной источник: родная 10 м сетка без полигонизации", async () => {
  const calls = [];
  const req = makeRequest();
  const dims10 = A.computeLandCoverGridDims(req.bbox, 10);
  const loaded = await BT.loadBattleTerrain(req, { fetchImpl: makeFetch(calls) });
  assert.equal(loaded.areas.source, "online_network");
  assert.equal(loaded.areas.method, "landcover_raster");
  assert.equal(loaded.areas.coverGrid.values.length, dims10.cols * dims10.rows);
  assert.ok(loaded.areas.landCoverRaster && loaded.areas.landCoverRaster.values instanceof Uint8Array);
  assert.deepEqual(loaded.areas.zones, [], "полигонизация отключена для 10 м растра");
  assert.ok(loaded.areas.count > 0);
  assert.equal(loaded.areas.labelRu, "Леса и застройка: загружено (" + loaded.areas.count + ")");
  const lc = calls.find((c) => c.url.startsWith(A.LANDCOVER_CROP_ENDPOINT));
  assert.ok(lc.url.includes("/" + dims10.cols + "x" + dims10.rows + ".tif"), "вырезка на родном 10 м разрешении");
  assert.ok(lc.url.includes("37.300000,48.200000,37.340000,48.230000"));
  const overpass = calls.filter((c) => c.method === "POST");
  assert.equal(overpass.length, 4, "четыре POST участков дорог");
  assert.ok(!decodeURIComponent(overpass[0].body).includes("landuse"), "при успешном растре полигоны не запрашиваются");
  assert.ok(calls.every((c) => c.cache === "no-store"));
  // строка 0 сетки — юг: застройка на юго-востоке, лес на севере
  const g = loaded.areas.coverGrid;
  assert.equal(g.values[0 * g.cols + (g.cols - 1)], 1);
  assert.equal(g.values[(g.rows - 1) * g.cols], 18);
});

// Изменение требования (универсальная местность, без заимствованного локального рельефа):
// район вне локальных наборов без DEM больше не получает рельеф другого места. Тесты 3 и 11 проверяют
// влияние леса/почвы, а не рельеф, поэтому получают синтетическую плоскую сетку высот.
function withFlatRelief(loaded) {
  const cols = 7, rows = 5;
  return { ...loaded, relief: { ...(loaded.relief ?? {}), grid: { bbox: { ...BBOX }, cols, rows, elevations: new Array(cols * rows).fill(0) } } };
}

// requirement change 2027-01-01: 10 m landcover raster per user — LOS и coverAt работают по 10 м растру без полигонизации в env.forests/env.buildings.
await test("3. Лес ослабляет LOS, лес/застройка меняют укрытие", async () => {
  const loaded = await BT.loadBattleTerrain(makeRequest(), { fetchImpl: makeFetch([]) });
  const env = BT.createBattleTerrainEnv(withFlatRelief(loaded)); // изменение требования: универсальная местность, плоский синтетический рельеф
  assert.ok(env.landCoverRaster && env.landCoverRaster.values instanceof Uint8Array);
  const fc = { lat: BBOX.latMax - 0.004, lon: BBOX.lonMin + 0.01 }; // северная половина — лес
  const bc = { lat: BBOX.latMin + 0.004, lon: BBOX.lonMax - 0.005 }; // юго-восток — застройка
  const open = { lat: BBOX.latMin + 0.002, lon: BBOX.lonMin + 0.002 }; // юго-запад — открыто
  assert.equal(DEM.coverAt(fc, env).coverType, "forest");
  assert.equal(DEM.coverAt(bc, env).coverType, "building");
  assert.equal(DEM.coverAt(open, env).coverType, "open");

  // LOS через лес: линия север-юг через северную лесную половину
  const lon = (BBOX.lonMin + BBOX.lonMax) / 2;
  const a = { lat: BBOX.latMin + 0.005, lon };
  const b = { lat: BBOX.latMax - 0.001, lon };
  const mk = (id, side, position) => ({ id, side, position, soldiers: [{ id: id + "_s1", position }] });
  const withForest = DEM.buildCombatEnvironmentForSquads(mk("a", "zsu", a), mk("b", "rf", b), env, null, {});
  const bare = BT.createBattleTerrainEnv({ ...withFlatRelief(loaded), areas: { ...loaded.areas, zones: [], coverGrid: null, landCoverRaster: null, forests: [], buildings: [] } });
  const noForest = DEM.buildCombatEnvironmentForSquads(mk("a", "zsu", a), mk("b", "rf", b), bare, null, {});
  const tWith = Math.min(...Object.values(withForest.losByPair).map((p) => p.visibleFraction ?? 1));
  const pairsWith = Object.values(withForest.losByPair);
  const pairsNo = Object.values(noForest.losByPair);
  const minT = (pairs) => Math.min(...pairs.map((p) => p.visibleFraction ?? 1));
  assert.ok(pairsWith.length && pairsNo.length);
  assert.ok(minT(pairsWith) < minT(pairsNo), "лес должен ослаблять LOS: " + minT(pairsWith) + " vs " + minT(pairsNo));
  void tWith;
});

// requirement change 2027-01-01: 10 m landcover raster per user — движение и укрытие маршрута используют 10 м растр без полигонизации в env.buildings/env.forests.
await test("4. 10 м растр застройки/леса меняет стоимость и укрытие движения", async () => {
  const loaded = await BT.loadBattleTerrain(makeRequest(), { fetchImpl: makeFetch([]) });
  const env = BT.createBattleTerrainEnv(loaded);
  const start = { lat: BBOX.latMin + 0.004, lon: BBOX.lonMin + 0.004 };
  const goal = { lat: BBOX.latMax - 0.004, lon: BBOX.lonMax - 0.004 };
  const free = PF.findPath({ start, goal, profileId: "bmp2", routeMode: "cross_country" });
  const withRaster = PF.findPath({ start, goal, profileId: "bmp2", routeMode: "cross_country", landCoverRaster: env.landCoverRaster });
  assert.ok(free.found !== false && withRaster.found !== false);
  assert.ok(withRaster.totalTimeS > free.totalTimeS, "10 м покров должен увеличивать время маршрута");
  const g = env.groundLookup(start);
  const gf = env.groundLookup({ lat: BBOX.latMax - 0.004, lon: BBOX.lonMin + 0.005 });
  assert.equal(gf.landCover, "forest");
  assert.ok(gf.trafficability.dry.wheeled < g.trafficability.dry.wheeled || g.landCover !== "open");
});

await test("5. Запасной источник: отказ растра → полигоны Overpass в одном POST с дорогами", async () => {
  const calls = [];
  const loaded = await BT.loadBattleTerrain(makeRequest(), { fetchImpl: makeFetch(calls, { landcoverFail: true }), landCoverFetcher: undefined });
  assert.equal(loaded.areas.method, "osm_areas");
  assert.equal(loaded.areas.source, "online_network");
  assert.equal(loaded.areas.zones.length, 2);
  assert.equal(loaded.roads.source, "online_network");
});

await test("6. Лимит байт растра покрова → запасные полигоны; лимит областей → пустой слой", async () => {
  const loaded = await BT.loadBattleTerrain(makeRequest(), { fetchImpl: makeFetch([]), byteCap: { landcover: 10 } });
  assert.equal(loaded.areas.method, "osm_areas");
  const capped = await BT.loadBattleTerrain(makeRequest(), { fetchImpl: makeFetch([]), byteCap: { landcover: 10, areas: 10, roads: 10 } });
  assert.equal(capped.areas.source, "empty_areas");
  assert.equal(capped.areas.fallback, true);
  assert.deepEqual(capped.areas.zones, []);
});

await test("7. Сохранённый запрос: только параметры и хэши, без геометрии; восстановление повторяет запросы", async () => {
  const calls = [];
  const loaded = await BT.loadBattleTerrain(makeRequest(), { fetchImpl: makeFetch(calls) });
  const saved = BT.serializeBattleTerrainRequest(loaded);
  for (const k of ["areasHash", "soilHash", "surfacesHash"]) assert.match(saved[k], /^fnv1a-[0-9a-f]{16}$/, k);
  const json = JSON.stringify(saved);
  for (const bad of ["polygon", "zones", "coverGrid", "values", "geometry", "points", "eastingM"]) assert.ok(!json.includes('"' + bad + '"'), bad);
  assert.ok(Buffer.byteLength(json) < 2500);
  const again = [];
  const restored = await BT.restoreBattleTerrain(JSON.parse(json), { fetchImpl: makeFetch(again) });
  assert.deepEqual(again, calls);
  assert.equal(restored.mismatch.areas, undefined);
  assert.equal(restored.mismatch.soil, undefined);
  assert.equal(restored.mismatch.surfaces, undefined);
  const changed = await BT.restoreBattleTerrain(saved, { fetchImpl: makeFetch([], { cover: () => 5 }) });
  assert.equal(changed.mismatch.areas, true);
  assert.equal(changed.warningRu, BT.BATTLE_TERRAIN_CHANGED_WARNING_RU);
  const soilChanged = await BT.restoreBattleTerrain(saved, { fetchImpl: makeFetch([], { soil: () => 1 }) });
  assert.equal(soilChanged.mismatch.soil, true);
  assert.deepEqual(storageAccess, []);
  assert.equal(globalNetworkCalls, 0);
});

await test("8. Офлайн: пустой слой областей, в Гостомеле — локальные зоны; почвы — встроенная карта", async () => {
  const off = await BT.loadBattleTerrain(makeRequest(), { offline: true, fetchImpl: async () => { throw new Error("нет сети"); } });
  assert.equal(off.areas.source, "empty_areas");
  assert.deepEqual(off.areas.zones, []);
  assert.equal(off.areas.labelRu, "Леса и застройка: офлайн — слой пуст");
  assert.equal(off.soil.source, "local_theater_soil");
  const envOff = BT.createBattleTerrainEnv(off);
  assert.deepEqual(envOff.forests, []);
  assert.equal(envOff._zones, undefined);
  assert.equal(envOff.soilAt, undefined);
  const host = await BT.loadBattleTerrain(makeRequest(HOST_BBOX), { offline: true });
  // Переименование (requirement change 2027-01-01: universal sandbox per user): localHostomel → localDataset.
  assert.equal(host.areas.localDataset, true);
  const envHost = BT.createBattleTerrainEnv(host);
  assert.ok(envHost.buildings.length + envHost.forests.length > 0);
  assert.equal(host.areas.labelRu, "Леса и застройка: локальные зоны района");
});

await test("9. Без областей и почв результаты прежние (среда без зон и soilAt)", async () => {
  const loaded = await BT.loadBattleTerrain(makeRequest(), { fetchImpl: makeFetch([], { cover: () => 5 }), areas: false, soilFetcher: async () => { throw new Error("нет почв"); } });
  assert.equal(loaded.areas.count, 0);
  assert.equal(loaded.areas.labelRu, "Леса и застройка: в районе боя не найдено");
  const env = BT.createBattleTerrainEnv(loaded);
  assert.deepEqual(env.forests, []);
  assert.deepEqual(env.buildings, []);
  assert.equal(env._zones, undefined);
  assert.equal(env.soilAt, undefined);
  const legacy = BT.createBattleTerrainEnv({ bbox: BBOX, relief: { source: "local_terrain_dem" }, roads: { roadSegments: [] } });
  assert.deepEqual(Object.keys(legacy).filter((k) => ["forests", "buildings", "zones"].includes(k)).map((k) => legacy[k]), [[], [], []]);
  assert.equal(legacy.soilAt, undefined);
});

await test("10. Покрытия дорог: surface / tracktype / smoothness → классы", async () => {
  assert.equal(A.mapRoadSurfaceClass({ surface: "asphalt" }, "primary").surface, "asphalt");
  assert.equal(A.mapRoadSurfaceClass({ tracktype: "grade1" }, "track").surface, "gravel");
  assert.equal(A.mapRoadSurfaceClass({ tracktype: "grade4" }, "track").surface, "dirt_road");
  assert.equal(A.mapRoadSurfaceClass({ surface: "asphalt", smoothness: "very_bad" }, "secondary").surface, "gravel");
  assert.equal(A.mapRoadSurfaceClass({ surface: "asphalt", smoothness: "bad" }, "secondary").surface, "gravel");
  assert.equal(A.mapRoadSurfaceClass({}, "track").surface, "dirt_road");
  const loaded = await BT.loadBattleTerrain(makeRequest(), { fetchImpl: makeFetch([]) });
  const byHw = Object.fromEntries(loaded.roads.roadSegments.map((s) => [s.highway, s.surface]));
  assert.equal(byHw.primary, "asphalt");
  assert.equal(byHw.track, "dirt_road");
  assert.equal(byHw.secondary, "gravel", "very_bad smoothness понижает покрытие");
  assert.equal(A.mapRoadSurfaceClass({ surface: "asphalt", smoothness: "horrible" }, "secondary").surface, "dirt_road");
  assert.match(loaded.labelsRu.surfaces, /^Покрытия дорог: загружено \(3\)$/);
});

await test("11. Почвы: растр по сетке, откат на встроенную карту; общая выборка меняет стоимость движения", async () => {
  const loaded = await BT.loadBattleTerrain(makeRequest(), { fetchImpl: makeFetch([]) });
  assert.equal(loaded.soil.source, "online_network");
  assert.equal(loaded.soil.grid.values.length, 35);
  assert.equal(loaded.soil.labelRu, "Грунты: загружены");
  const env = BT.createBattleTerrainEnv(withFlatRelief(loaded)); // изменение требования: универсальная местность, плоский синтетический рельеф
  const openPt = { lat: BBOX.latMin + 0.002, lon: BBOX.lonMin + 0.004 };
  const s = env.soilAt(openPt.lat, openPt.lon);
  assert.equal(s.soilClass, "chernozem_clay_loam");
  assert.equal(typeof env.surfaceAt(openPt.lat, openPt.lon), "string");
  const forestPt = { lat: BBOX.latMax - 0.002, lon: BBOX.lonMin + 0.004 };
  assert.equal(env.groundLookup(forestPt).landCover, "forest");
  assert.ok(env.soilAt(forestPt.lat, forestPt.lon).trafficability.dry.wheeled < s.trafficability.dry.wheeled);
  const fb = await BT.loadBattleTerrain(makeRequest(), { fetchImpl: makeFetch([], { soilFail: true }) });
  assert.equal(fb.soil.source, "local_theater_soil");
  assert.equal(fb.soil.labelRu, "Грунты: встроенная карта театра");

  const unit = { id: "u1", profileId: "bmp2", position: forestPt };
  const route = MM.planManeuverRoute(unit, { lat: forestPt.lat + 0.001, lon: forestPt.lon + 0.006 }, "contact", { elevationAt: env.elevationAt });
  const stepBare = MM.stepUnitAlongRoute({ ...unit }, route, 1, {});
  const stepGround = MM.stepUnitAlongRoute({ ...unit }, route, 1, { soilAt: env.soilAt, surfaceAt: env.surfaceAt });
  assert.ok(Number.isFinite(stepBare.movedDistanceM) && Number.isFinite(stepGround.movedDistanceM));
  assert.ok(stepGround.movedDistanceM < stepBare.movedDistanceM * 0.9, "лес и почва должны снижать пройденное расстояние");
  console.log("   шаг за 1 мин: без слоёв", stepBare.movedDistanceM, "с почвой/покровом", stepGround.movedDistanceM);
});

console.log("Итого: " + passed + " passed, " + failed + " failed");
if (failed) process.exitCode = 1;
