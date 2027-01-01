// Автономные офлайн-тесты src/terrain_providers.js: реестр провайдеров местности,
// объёмные здания OSM и спутниковая подложка Esri World Imagery. Без сетевых вызовов.
import { readFileSync } from "node:fs";
import * as TP from "../src/terrain_providers.js";
import * as T from "../src/terrain_dem.js";
import * as SOIL from "../src/theater_soil_map.js";
import { LAND_COVER_TYPES } from "../src/environment_weather.js";
import { computeLineOfSight } from "../src/physical_los.js";
import { suite, test, assert, assertEqual, assertNear, summarize } from "./harness.mjs";

const pending = [];
function atest(name, fn) { pending.push({ name, fn }); }

const P = { eastingM: 303000, northingM: 5608000, zone: 36, hemisphere: "N" };
const mk = (e, n) => ({ eastingM: e, northingM: n, zone: 36, hemisphere: "N" });
const sq = (e, n, w = 30, h = 30) => [{ x: e, y: n }, { x: e + w, y: n }, { x: e + w, y: n + h }, { x: e, y: n + h }];
const roundTrip = (o) => JSON.parse(JSON.stringify(o));

suite("terrain_providers: реестр и приоритеты DEM");

atest("TERRAIN_PROVIDERS: 5 провайдеров с контрактами слоёв и приоритетов", async () => {
  const ids = Object.keys(TP.TERRAIN_PROVIDERS).sort();
  assertEqual(ids.join(","), "copernicus_glo30,esa_worldcover_10m,fabdem_v1_2,isric_soilgrids_250m,osm_overpass");
  assertEqual(TP.TERRAIN_PROVIDERS.fabdem_v1_2.layer, "dem");
  assertEqual(TP.TERRAIN_PROVIDERS.fabdem_v1_2.priority, 1);
  assertEqual(TP.TERRAIN_PROVIDERS.copernicus_glo30.layer, "dem");
  assertEqual(TP.TERRAIN_PROVIDERS.copernicus_glo30.priority, 2);
  assertEqual(TP.TERRAIN_PROVIDERS.esa_worldcover_10m.layer, "landCover");
  assertEqual(TP.TERRAIN_PROVIDERS.isric_soilgrids_250m.layer, "soil");
  assert(["vector", "osm"].includes(TP.TERRAIN_PROVIDERS.osm_overpass.layer));
  for (const p of Object.values(TP.TERRAIN_PROVIDERS)) assert(/[А-Яа-я]/.test(p.nameRu), "русское название " + p.id);
  const reg = TP.createTerrainProviderRegistry();
  for (const m of ["queryTerrainSample", "setProviderFetcher", "getProviderFetcher", "clearCache", "listProviders", "getCacheStats"]) {
    assertEqual(typeof reg[m], "function", "метод реестра " + m);
  }
  assertEqual(reg.listProviders().length, 5);
  assertEqual(roundTrip(TP.TERRAIN_PROVIDERS).fabdem_v1_2.priority, 1);
});

atest("приоритет: FABDEM v1.2 побеждает Copernicus GLO-30, если отвечают оба", async () => {
  const reg = TP.createTerrainProviderRegistry();
  let fab = 0; let glo = 0;
  reg.setProviderFetcher("fabdem_v1_2", () => { fab++; return { elevationM: 151.25 }; });
  reg.setProviderFetcher("copernicus_glo30", () => { glo++; return 160 });
  const s = await reg.queryTerrainSample(P);
  assertEqual(s.demSource, "fabdem_v1_2");
  assertNear(s.elevationM, 151.25, 1e-9);
  assertEqual(fab, 1);
  assertEqual(glo, 0, "резервный DEM не вызывается, если основной ответил");
});

atest("цепочка отката: FABDEM падает / бросает / null -> GLO-30 -> локальная DEM", async () => {
  const local = T.elevationAt(P.eastingM, P.northingM);
  for (const bad of [() => { throw new Error("сеть недоступна"); }, () => null, () => undefined, async () => { throw new Error("x"); }, () => ({ elevationM: null })]) {
    const reg = TP.createTerrainProviderRegistry();
    reg.setProviderFetcher("fabdem_v1_2", bad);
    reg.setProviderFetcher("copernicus_glo30", async () => 158.5);
    const s = await reg.queryTerrainSample(P);
    assertEqual(s.demSource, "copernicus_glo30");
    assertNear(s.elevationM, 158.5, 1e-9);
  }
  const reg = TP.createTerrainProviderRegistry();
  reg.setProviderFetcher("fabdem_v1_2", () => { throw new Error("offline"); });
  reg.setProviderFetcher("copernicus_glo30", () => null);
  const s = await reg.queryTerrainSample(P);
  assertEqual(s.demSource, "offline_terrain_dem");
  assertNear(s.elevationM, Math.round(local * 100) / 100, 0.006);
  assertEqual(s.offlineFallbackUsed, true);
  assertEqual(s.landCoverSource, "offline_terrain_dem_zones");
  assertEqual(s.soilSource, "offline_theater_soil_map");
  assertEqual(s.soil.soilClass, SOIL.getSoilAtLatLon(s.point.lat, s.point.lon).soilClass);
});

atest("тайм-аут загрузчика -> откат без зависания", async () => {
  const reg = TP.createTerrainProviderRegistry({ timeoutMs: 20 });
  reg.setProviderFetcher("fabdem_v1_2", () => new Promise(() => {}));
  reg.setProviderFetcher("copernicus_glo30", () => 157);
  const s = await reg.queryTerrainSample(P);
  assertEqual(s.demSource, "copernicus_glo30");
  assert(s.attempts.some((a) => a.providerId === "fabdem_v1_2" && a.reason === "timeout"), "зафиксирован тайм-аут");
});

atest("без загрузчиков: 100% офлайн, детерминированно, реестр по умолчанию", async () => {
  const a = await TP.queryTerrainSample(P);
  const b = await TP.queryTerrainSample(P);
  assertEqual(JSON.stringify(a), JSON.stringify(b));
  assertEqual(a.offlineFallbackUsed, true);
  assertEqual(a.demSource, "offline_terrain_dem");
  const c = TP.queryTerrainSampleSync(P);
  assertEqual(JSON.stringify(c), JSON.stringify(a), "синхронный путь даёт тот же результат");
  for (const k of ["elevationM", "demSource", "landCover", "landCoverSource", "soil", "soilSource", "osm", "buildings", "offlineFallbackUsed", "fromCache", "provenance"]) {
    assert(k in a, "поле выборки " + k);
  }
  assertEqual(JSON.stringify(roundTrip(a)), JSON.stringify(a), "JSON round-trip");
});

suite("terrain_providers: ESA WorldCover и SoilGrids");

atest("ESA WorldCover: все 11 классов отображаются в типы LAND_COVER_MATRIX", async () => {
  const codes = [10, 20, 30, 40, 50, 60, 70, 80, 90, 95, 100];
  assertEqual(Object.keys(TP.ESA_WORLDCOVER_CLASSES).length, 11);
  assertEqual(Object.keys(TP.ESA_WORLDCOVER_TO_LAND_COVER).length, 11);
  for (const c of codes) {
    const m = TP.mapEsaWorldCoverClass(c);
    assertEqual(m.known, true, "класс " + c);
    assert(LAND_COVER_TYPES.includes(m.landCover), "тип местности для " + c + ": " + m.landCover);
    assert(typeof m.labelRu === "string" && m.labelRu.length > 0);
  }
  assertEqual(TP.mapEsaWorldCoverClass(10).landCover, "forest");
  assertEqual(TP.mapEsaWorldCoverClass(80).landCover, "water");
  assertEqual(TP.mapEsaWorldCoverClass(90).landCover, "marsh_wetland");
  assertEqual(TP.mapEsaWorldCoverClass(50).landCover, "urban_light");
  assertEqual(TP.mapEsaWorldCoverClass(50, { builtUpDense: true }).landCover, "urban_dense");
  const reg = TP.createTerrainProviderRegistry();
  reg.setProviderFetcher("esa_worldcover_10m", () => 90);
  const s = await reg.queryTerrainSample(P);
  assertEqual(s.landCoverSource, "esa_worldcover_10m");
  assertEqual(s.landCover.type, "marsh_wetland");
  assertEqual(s.landCover.esaCode, 90);
  assert(typeof s.landCover.mobilityMult.tracked === "number" && typeof s.landCover.coverFactor === "number");
  reg.setProviderFetcher("esa_worldcover_10m", () => ({ classCode: 10 }));
  assertEqual((await reg.queryTerrainSample(P)).landCover.type, "forest", "смена загрузчика сбрасывает кэш");
});

atest("ISRIC SoilGrids 250m: гранулометрия и WRB -> классы theater_soil_map", async () => {
  const known = Object.keys(SOIL.SOIL_DATA.soilClasses);
  const samples = [
    { sandPct: 92, siltPct: 5, clayPct: 3 }, { sandPct: 41, siltPct: 41, clayPct: 18 },
    { sand: 410, silt: 413, clay: 177 }, { wrb: "Histosols" }, { wrb: "Fluvisols" }, { wrb: "Solonchaks" },
    { clayPct: 45, sandPct: 20, siltPct: 35 }, { organicCarbonPct: 20, sandPct: 50, clayPct: 10 },
  ];
  for (const s of samples) {
    const m = TP.mapSoilGridsToTheaterSoil(s);
    assert(known.includes(m.soilClass), "известный класс грунта: " + m.soilClass);
    assert(typeof m.soilClassRu === "string");
  }
  assertEqual(TP.mapSoilGridsToTheaterSoil({ sandPct: 92, siltPct: 5, clayPct: 3 }).soilClass, "oleshky_sand");
  assertEqual(TP.mapSoilGridsToTheaterSoil({ wrb: "Histosols" }).soilClass, "polissia_sandy_peat");
  const reg = TP.createTerrainProviderRegistry();
  reg.setProviderFetcher("isric_soilgrids_250m", async () => ({ sandPct: 92, siltPct: 5, clayPct: 3 }));
  const s = await reg.queryTerrainSample(P);
  assertEqual(s.soilSource, "isric_soilgrids_250m");
  assertEqual(s.soil.soilClass, "oleshky_sand");
  reg.setProviderFetcher("isric_soilgrids_250m", () => { throw new Error("offline"); });
  const f = await reg.queryTerrainSample(P);
  assertEqual(f.soilSource, "offline_theater_soil_map");
});

suite("terrain_providers: кэш");

atest("кэш в памяти: повторный запрос не вызывает загрузчик; clearCache сбрасывает", async () => {
  const reg = TP.createTerrainProviderRegistry();
  let calls = 0;
  reg.setProviderFetcher("fabdem_v1_2", () => { calls++; return 150; });
  const a = await reg.queryTerrainSample(P);
  assertEqual(a.fromCache, false);
  const b = await reg.queryTerrainSample({ eastingM: P.eastingM + 0.2, northingM: P.northingM - 0.1, zone: 36, hemisphere: "N" });
  assertEqual(calls, 1, "второй запрос обслужен из кэша");
  assertEqual(b.fromCache, true);
  assertNear(b.elevationM, 150, 1e-9);
  assert(reg.getCacheStats().hits >= 1 && reg.getCacheStats().size >= 1, "статистика кэша");
  reg.clearCache();
  await reg.queryTerrainSample(P);
  assertEqual(calls, 2, "после очистки кэша загрузчик вызван снова");
});

atest("внешний адаптер кэша { get, set, clear }", async () => {
  const store = new Map();
  let gets = 0; let sets = 0; let clears = 0;
  const adapter = {
    get: async (k) => { gets++; return store.get(k); },
    set: async (k, v) => { sets++; store.set(k, v); },
    clear: () => { clears++; store.clear(); },
  };
  let calls = 0;
  const r1 = TP.createTerrainProviderRegistry({ cache: adapter, fetchers: { fabdem_v1_2: () => { calls++; return 149; } } });
  await r1.queryTerrainSample(P);
  assertEqual(calls, 1);
  assert(sets >= 1, "значение записано во внешний кэш");
  // новый реестр с тем же внешним адаптером — загрузчик не нужен
  const r2 = TP.createTerrainProviderRegistry({ cache: adapter, fetchers: { fabdem_v1_2: () => { calls++; return 999; } } });
  const s = await r2.queryTerrainSample(P);
  assertEqual(calls, 1, "ответ взят из внешнего кэша");
  assertNear(s.elevationM, 149, 1e-9);
  assert(gets >= 1);
  r2.clearCache();
  assertEqual(clears, 1);
});

atest("setProviderFetcher / getProviderFetcher реестра по умолчанию, null снимает загрузчик", async () => {
  TP.clearTerrainProviderCache();
  const fn = () => 144.4;
  TP.setProviderFetcher("fabdem_v1_2", fn);
  assertEqual(TP.getProviderFetcher("fabdem_v1_2"), fn);
  const s = await TP.queryTerrainSample(P);
  assertEqual(s.demSource, "fabdem_v1_2");
  assertNear(s.elevationM, 144.4, 1e-9);
  TP.setProviderFetcher("fabdem_v1_2", null);
  assertEqual(TP.getProviderFetcher("fabdem_v1_2"), null);
  assertEqual((await TP.queryTerrainSample(P)).demSource, "offline_terrain_dem");
  TP.clearTerrainProviderCache();
});

suite("terrain_providers: OSM и объёмные здания");

atest("OSM: разбор болот, водоёмов, береговых линий и зданий", async () => {
  const reg = TP.createTerrainProviderRegistry();
  reg.setProviderFetcher("osm_overpass", () => ({ elements: [
    { id: 1, tags: { natural: "wetland", wetland: "reedbed" }, geometry: [{ lat: 50.59, lon: 30.21 }, { lat: 50.59, lon: 30.212 }, { lat: 50.591, lon: 30.212 }] },
    { id: 2, tags: { natural: "water" }, geometry: [{ lat: 50.59, lon: 30.21 }, { lat: 50.59, lon: 30.212 }, { lat: 50.591, lon: 30.212 }] },
    { id: 3, tags: { natural: "coastline" }, geometry: [{ lat: 50.59, lon: 30.21 }, { lat: 50.591, lon: 30.212 }] },
    { id: 4, tags: { building: "apartments", "building:levels": "5" }, geometry: [{ lat: 50.5906, lon: 30.2167 }, { lat: 50.5906, lon: 30.217 }, { lat: 50.5908, lon: 30.217 }, { lat: 50.5908, lon: 30.2167 }, { lat: 50.5906, lon: 30.2167 }] },
  ] }));
  const s = await reg.queryTerrainSample(P);
  assertEqual(s.osm.source, "osm_overpass");
  assertEqual(s.osm.marshes.length, 1);
  assertEqual(s.osm.waterbodies.length, 1);
  assertEqual(s.osm.coastlines.length, 1);
  assertEqual(s.buildings.length, 1);
  assertEqual(s.buildings[0].levels, 5);
  assertEqual(JSON.stringify(roundTrip(s)), JSON.stringify(s));
});

test("parseOsmBuilding: height \"18 m\", 24, building:levels \"5\"", () => {
  const b1 = TP.parseOsmBuilding({ id: 1, polygon: sq(303000, 5608000), tags: { height: "18 m" } });
  assertNear(b1.roofHeightM, 18, 1e-9);
  assertEqual(b1.levels, 5, "этажность оценена по высоте");
  assertNear(b1.skylineElevationM, b1.groundElevationM + b1.roofHeightM, 0.011);
  assertNear(b1.groundElevationM, T.elevationAt(303015, 5608015), 0.006);
  const b2 = TP.parseOsmBuilding({ id: 2, polygon: sq(303000, 5608000), tags: { "building:levels": "5" } });
  assertEqual(b2.levels, 5);
  assertNear(b2.floorHeightM, 3.2, 1e-9);
  assert(b2.roofHeightM >= 5 * 3.2 + 1.0 - 1e-9 && b2.roofHeightM <= 5 * 3.2 + 1.5 + 1e-9, "5 этажей × 3.2 м + парапет: " + b2.roofHeightM);
  const b3 = TP.parseOsmBuilding({ id: 3, polygon: sq(303000, 5608000), tags: { height: 24 } });
  assertNear(b3.roofHeightM, 24, 1e-9);
  assertNear(TP.parseOsmBuilding({ polygon: sq(303000, 5608000), tags: { height: "18.5m" } }).roofHeightM, 18.5, 1e-9);
  const b4 = TP.parseOsmBuilding({ id: 4, polygon: sq(303000, 5608000), tags: { "building:levels": "3", "roof:height": "2", "building:material": "brick", name: "Школа" } });
  assertNear(b4.roofHeightM, 3 * 3.2 + 2, 1e-9);
  assertEqual(b4.material, "brick");
  assertEqual(b4.name, "Школа");
  const geo = TP.parseOsmBuilding({ type: "Feature", id: "w5", properties: { building: "yes", height: "12" },
    geometry: { type: "Polygon", coordinates: [[[30.2167, 50.5906], [30.217, 50.5906], [30.217, 50.5908], [30.2167, 50.5908], [30.2167, 50.5906]]] } });
  assertEqual(geo.polygon.length, 4);
  assertNear(geo.roofHeightM, 12, 1e-9);
  assertEqual(JSON.stringify(roundTrip(b4)), JSON.stringify(b4));
  assertEqual(typeof T.parseOsmBuilding, "function", "terrain_dem реэкспортирует parseOsmBuilding");
});

test("getBuildingOpElevation: крыша > 5-й этаж > 1-й этаж", () => {
  const b = TP.parseOsmBuilding({ id: 2, polygon: sq(303000, 5608000), tags: { "building:levels": "5" } });
  const f1 = TP.getBuildingOpElevation(b, 1);
  const f5 = TP.getBuildingOpElevation(b, 5);
  const roof = TP.getBuildingOpElevation(b, "roof");
  assert(roof.elevationM > f5.elevationM && f5.elevationM > f1.elevationM, "крыша выше 5-го, 5-й выше 1-го");
  assertNear(f1.elevationM, b.groundElevationM + 1.7, 0.011);
  assertNear(f5.elevationM, b.groundElevationM + 4 * 3.2 + 1.7, 0.011);
  assertNear(roof.elevationM, b.groundElevationM + b.roofHeightM + 1.7, 0.011);
  assertEqual(roof.isRoof, true);
  assertEqual(TP.getBuildingOpElevation(b, 6).isRoof, true, "этаж выше последнего = крыша");
  assert(roof.observationBonusM > f5.observationBonusM);
  assert(/НП/.test(roof.labelRu));
  assertEqual(JSON.stringify(roundTrip(roof)), JSON.stringify(roof));
});

test("getBuildingCoverProfile: подвал/1-й этаж, средние этажи, верхний этаж, крыша", () => {
  const b = TP.parseOsmBuilding({ id: 2, polygon: sq(303000, 5608000), tags: { "building:levels": "5" } });
  const base = TP.getBuildingCoverProfile(b, "basement");
  const g = TP.getBuildingCoverProfile(b, 1);
  const mid = TP.getBuildingCoverProfile(b, 3);
  const top = TP.getBuildingCoverProfile(b, 5);
  const roof = TP.getBuildingCoverProfile(b, "roof");
  assert(base.ballisticCover > g.ballisticCover, "подвал защищён лучше 1-го этажа");
  assert(g.ballisticCover > mid.ballisticCover && mid.ballisticCover > top.ballisticCover, "защита снижается к верхнему этажу");
  assert(top.ballisticCover > roof.ballisticCover, "крыша открыта");
  assert(roof.vulnerabilityAirburst > top.vulnerabilityAirburst && top.vulnerabilityAirburst > mid.vulnerabilityAirburst, "уязвимость к воздушному подрыву растёт");
  assertEqual(roof.overheadProtection, 0);
  assertEqual(roof.isRoof, true);
  for (const c of [base, g, mid, top, roof]) {
    for (const k of ["ballisticCover", "overheadProtection", "concealmentOptics", "concealmentThermal", "vulnerabilityAirburst"]) {
      assert(c[k] >= 0 && c[k] <= 1, k);
    }
    assert(typeof c.labelRu === "string");
  }
});

suite("terrain_dem: интеграция объёмных зданий OSM");

test("корпус здания OSM жёстко перекрывает LOS земля-земля; линия горизонта = рельеф + крыша", () => {
  const o = mk(302000, 5606500); const t = mk(302400, 5606500);
  const bld = { id: "b1", polygon: sq(302180, 5606485), tags: { height: "18 m" } };
  const base = T.createLocalDatasetTerrainEnv("hostomel");
  assertEqual(computeLineOfSight({ observer: o, target: t, terrain: base.losTerrain(o, t) }).hasLOS, true, "без здания LOS открыта");
  const env = T.createLocalDatasetTerrainEnv("hostomel", { osmBuildings: [bld] });
  const r = computeLineOfSight({ observer: o, target: t, terrain: env.losTerrain(o, t) });
  assertEqual(r.hasLOS, false, "здание OSM перекрывает LOS");
  assertEqual(r.blockingPoint.obstacleType, "urban");
  assertNear(r.blockingPoint.obstacleHeightAboveTerrainM, 18, 1e-6);
  const inside = mk(302195, 5606500);
  assertNear(T.obstacleHeightAt(inside, env), 18, 1e-9);
  assertNear(T.skylineElevationAt(inside, undefined, env), env.elevationAt(inside) + 18, 1e-6);
  assertEqual(env.coverAt(inside).coverType, "building");
  assertEqual(base.coverAt(inside).coverType, "open", "окружение по умолчанию не изменено");
  // луч выше крыши проходит
  const high = computeLineOfSight({ observer: o, target: t, terrain: env.losTerrain(o, t), observerEyeHeightM: 60, targetSilhouetteHeightM: 60 });
  assertEqual(high.hasLOS, true, "луч выше крыши не перекрыт");
  // добавление после создания окружения
  const env2 = T.createLocalDatasetTerrainEnv("hostomel");
  T.addOsmBuildingsToEnv(env2, [bld]);
  assertEqual(computeLineOfSight({ observer: o, target: t, terrain: env2.losTerrain(o, t) }).hasLOS, false);
  assertEqual(env2.coverAt(inside).coverType, "building");
  // передача зданий в вызов losTerrain
  assertEqual(computeLineOfSight({ observer: o, target: t, terrain: base.losTerrain(o, t, { osmBuildings: [bld] }) }).hasLOS, false);
  assertEqual(JSON.stringify(roundTrip(env.osmBuildings)), JSON.stringify(env.osmBuildings));
});

test("НП на верхнем этаже / крыше видит поверх более низкого препятствия", () => {
  const obsB = TP.parseOsmBuilding({ id: "op", polygon: sq(301960, 5606485, 40, 30), tags: { "building:levels": "5" } });
  const low = { id: "low", polygon: sq(302180, 5606485), tags: { height: "6" } };
  const env = T.createLocalDatasetTerrainEnv("hostomel", { osmBuildings: [low] });
  const o = mk(302000, 5606500); const t = mk(302400, 5606500);
  const losFrom = (op) => computeLineOfSight({
    observer: o, target: t, terrain: env.losTerrain(o, t), observerEyeHeightM: op.heightAboveGroundM,
  }).hasLOS;
  const f1 = TP.getBuildingOpElevation(obsB, 1);
  const f5 = TP.getBuildingOpElevation(obsB, 5);
  const roof = TP.getBuildingOpElevation(obsB, "roof");
  assertEqual(losFrom(f1), false, "с 1-го этажа 6-метровое здание закрывает LOS");
  assertEqual(losFrom(roof), true, "с крыши LOS поверх низкого здания открыта");
  assert(roof.elevationM > f5.elevationM);
  assertEqual(losFrom(f5), true, "с 5-го этажа LOS поверх низкого здания открыта");
});

suite("theater_soil_map: Esri World Imagery");

test("esri_world_imagery в TOPO_PROVIDERS: имя, URL, maxZoom 19, без ключа, офлайн-откат", () => {
  const p = SOIL.TOPO_PROVIDERS.esri_world_imagery;
  assert(p, "провайдер есть");
  assertEqual(p.id, "esri_world_imagery");
  assertEqual(p.nameRu, "Спутник (Esri World Imagery)");
  const url = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
  assert(p.template === url || p.url === url, "точный URL тайлов");
  assertEqual(p.maxZoom, 19);
  assertEqual(p.requiresApiKey, false);
  assert(p.offlineFallback || p.supportsOfflineFallback === true, "флаг офлайн-отката");
  assertEqual(SOIL.getTopoTileUrl(19, 312345, 178000, "esri_world_imagery"),
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/19/178000/312345");
  assert(SOIL.TOPO_PROVIDERS.opentopomap && SOIL.TOPO_PROVIDERS.osm, "прежние подложки сохранены");
});

suite("terrain_providers: детерминизм и статические проверки");

atest("детерминизм при одинаковых мок-ответах провайдеров", async () => {
  const mkReg = () => TP.createTerrainProviderRegistry({ fetchers: {
    fabdem_v1_2: (p) => 150 + (p.eastingM % 7) * 0.1,
    esa_worldcover_10m: () => 40,
    isric_soilgrids_250m: () => ({ sandPct: 60, siltPct: 25, clayPct: 15 }),
  } });
  const a = await mkReg().queryTerrainSample(P);
  const b = await mkReg().queryTerrainSample(P);
  assertEqual(JSON.stringify(a), JSON.stringify(b));
  assertEqual(a.landCover.type, "open_field");
  assertEqual(JSON.stringify(roundTrip(a)), JSON.stringify(a));
});

test("статические проверки: без Math.random, DOM и запрещённой аббревиатуры", () => {
  const files = ["../src/terrain_providers.js", "../src/terrain_dem.js", "../src/theater_soil_map.js", "./terrain_providers.test.mjs"];
  const banned = String.fromCharCode(0x411, 0x420, 0x41e);
  for (const f of files) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8");
    assert(!/Math\.random\s*\(/.test(src), f + ": Math.random");
    assert(!src.includes(banned), f + ": запрещённая аббревиатура");
    assert(!/\b(document|window|navigator)\s*\./.test(src), f + ": DOM");
  }
  const tp = readFileSync(new URL("../src/terrain_providers.js", import.meta.url), "utf8");
  assert(!/\bfetch\s*\(/.test(tp), "слой провайдеров не вызывает сеть сам");
});

for (const c of pending) {
  let err = null;
  try { await c.fn(); } catch (e) { err = e; }
  test(c.name, () => { if (err) throw err; });
}

const { results, passed, failed, total } = summarize();
let cur = "";
for (const r of results) {
  if (r.suite !== cur) { cur = r.suite; console.log("\n[" + cur + "]"); }
  console.log("  " + (r.ok ? "PASS" : "FAIL") + "  " + r.name);
  if (!r.ok) console.log(String(r.error).split("\n").slice(0, 8).map((l) => "        " + l).join("\n"));
}
console.log("\n[terrain_providers] Итого: " + passed + "/" + total + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);
