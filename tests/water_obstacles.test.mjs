// Офлайн-тесты слоя водных преград, мостов, бродов, динамических переправ и планировщика маршрутов.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

let globalNetworkCalls = 0;
globalThis.fetch = async () => { globalNetworkCalls++; throw new Error("Несанкционированный сетевой вызов"); };

const BT = await import("../src/battle_terrain_online.js");
const W = await import("../src/battle_terrain_water.js");
const FR = await import("../src/fastest_route.js");
const PF = await import("../src/mgrs_pathfinding.js");
const { latLonToUtm, utmToLatLon } = await import("../src/mgrs.js");

const PROFILES = JSON.parse(readFileSync(new URL("../data/physical_profiles.json", import.meta.url), "utf8"));
const LIMITS = JSON.parse(readFileSync(new URL("../data/water_crossing_limits.json", import.meta.url), "utf8"));

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log("PASS ", name); }
  catch (e) { failed++; console.error("FAIL ", name, e && e.stack ? e.stack : e); }
}

// Базовый учебный квадрат в зоне 36U (окрестности Гостомеля / произвольная равнина)
const ZONE = 36;
const HEMI = "N";
const E0 = 300000;
const N0 = 5600000;
const pt = (dx, dy) => {
  const ll = utmToLatLon(ZONE, HEMI, E0 + dx, N0 + dy);
  return { zone: ZONE, hemisphere: HEMI, eastingM: E0 + dx, northingM: N0 + dy, lat: ll.lat, lon: ll.lon };
};

const BBOX = (() => {
  const sw = utmToLatLon(ZONE, HEMI, E0 - 1000, N0 - 1000);
  const ne = utmToLatLon(ZONE, HEMI, E0 + 3000, N0 + 3000);
  return { latMin: sw.lat, latMax: ne.lat, lonMin: sw.lon, lonMax: ne.lon };
})();

function makeRiverSegment(id, xRiver, yMin, yMax, extra = {}) {
  const a = pt(xRiver, yMin);
  const b = pt(xRiver, yMax);
  return {
    id,
    kind: "river",
    geometryType: "line",
    points: [{ lat: a.lat, lon: a.lon }, { lat: b.lat, lon: b.lon }],
    widthM: 30,
    depthClass: "deep",
    depthM: 2.5,
    bankSlopeDeg: 18,
    bottom: "loam",
    currentMps: 0.9,
    sources: { widthM: "допущение", depthClass: "допущение", depthM: "допущение", bankSlopeDeg: "допущение", bottom: "допущение", currentMps: "допущение" },
    assumptions: ["widthM", "depthClass", "depthM", "bankSlopeDeg", "bottom", "currentMps"],
    ...extra,
  };
}

function makeRoadSeg(ptsXY, extra = {}) {
  return {
    points: ptsXY.map(([x, y]) => { const p = pt(x, y); return { lat: p.lat, lon: p.lon }; }),
    surface: extra.surface ?? "asphalt",
    widthM: extra.widthM ?? 7,
    highway: extra.highway ?? "secondary",
    ...extra,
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

// ------------------------------------------------------------------ 1. Парсинг OSM, растр воды, атрибуты и «допущение»
await test("1. Парсинг OSM-воды и растра, атрибуты, «допущение» и синхронизация data/water_crossing_limits.json", async () => {
  // Проверяем синхронизацию с physical_profiles.json
  for (const [pid, d] of Object.entries(PROFILES.pathfinding.fordMaxDepthM)) {
    assert.equal(LIMITS.profiles[pid].maxDepthM, d, "fordMaxDepthM должен совпадать для " + pid);
  }

  const p0 = pt(500, 0), p1 = pt(500, 1500);
  const s0 = pt(1000, 200), s1 = pt(1000, 800);
  const c0 = pt(1500, 100), c1 = pt(1500, 900);
  const l0 = pt(1800, 1000), l1 = pt(2100, 1000), l2 = pt(2100, 1200), l3 = pt(1800, 1200);
  const fn = pt(500, 600);

  const payload = {
    elements: [
      { type: "way", id: 101, tags: { waterway: "river", width: "24 m" }, geometry: [p0, p1] },
      { type: "way", id: 102, tags: { waterway: "stream" }, geometry: [s0, s1] },
      { type: "way", id: 103, tags: { waterway: "canal" }, geometry: [c0, c1] },
      { type: "way", id: 104, tags: { natural: "water", water: "lake" }, geometry: [l0, l1, l2, l3, l0] },
      { type: "node", id: 201, lat: fn.lat, lon: fn.lon, tags: { ford: "yes", depth: "0.9" } },
    ],
  };

  // Синтетический DEM: уклон берега у x=500 и продольный уклон по y
  const elevAt = ({ lat, lon }) => {
    const u = latLonToUtm(lat, lon, ZONE);
    const dx = Math.abs(u.eastingM - (E0 + 500));
    return 100 + Math.min(dx, 40) * 0.25 + (u.northingM - N0) * 0.004;
  };
  const soilAt = () => ({ soilClass: "sand" });

  const parsed = W.parseOsmWaterFeatures(payload, { bbox: BBOX }, { elevationAt: elevAt, soilAt });
  assert.equal(parsed.segments.length, 4);
  assert.equal(parsed.fords.length, 1);

  const river = parsed.segments.find((s) => s.kind === "river");
  assert.equal(river.widthM, 24);
  assert.equal(river.sources.widthM, "osm_tag");
  assert.equal(river.depthClass, "deep");
  assert.equal(river.sources.depthClass, "допущение");
  assert.ok(river.assumptions.includes("depthClass"));
  assert.equal(river.sources.bankSlopeDeg, "dem_slope");
  assert.ok(river.bankSlopeDeg > 5, "ожидался уклон берега из DEM");
  assert.equal(river.bottom, "sand");
  assert.equal(river.sources.bottom, "soil_layer");
  assert.ok(river.currentMps > 0.8);
  assert.ok(river.assumptions.includes("currentMps"));
  assert.equal(river.fordableBy.wheeled, false);

  const stream = parsed.segments.find((s) => s.kind === "stream");
  assert.equal(stream.widthM, 3);
  assert.equal(stream.depthClass, "shallow");
  assert.ok(stream.assumptions.includes("widthM"));
  assert.equal(stream.fordableBy.tracked, true);

  const lake = parsed.segments.find((s) => s.kind === "lake");
  assert.equal(lake.geometryType, "polygon");
  assert.equal(lake.currentMps, 0);
  assert.equal(lake.sources.widthM, "geometry");

  // Растровый слой воды (класс 80)
  const rasterVals = new Uint8Array([5, 80, 5, 5, 80, 5]);
  const rSegs = W.waterGridToSegments(rasterVals, 3, 2, BBOX, { elevationAt: elevAt, soilAt });
  assert.equal(rSegs.length, 1, "соседние водные ячейки объединяются в один полигон");
  assert.equal(rSegs[0].sources.widthM, "raster");
  assert.ok(rSegs[0].assumptions.includes("depthClass"));
});

// ------------------------------------------------------------------ 2. Река блокирует прямой путь, объезд по мосту; дорога без bridge=yes не переправа
await test("2. Река блокирует маршрут, объезд через мост; дорога без bridge=yes блокируется", async () => {
  const river = makeRiverSegment("r_main", 500, -400, 1800);
  // Дорога 1 пересекает реку в y=200 БЕЗ bridge=yes -> НЕ переправа!
  const unbridgedRoad = makeRoadSeg([[100, 200], [900, 200]], { bridge: false });
  // Дорога 2 пересекает реку в y=1100 С bridge=yes -> переправа!
  const bridgeApproachW = makeRoadSeg([[100, 200], [100, 1100], [460, 1100]]);
  const bridgeDeck = makeRoadSeg([[460, 1100], [540, 1100]], { bridge: true, capacityT: 60 });
  const bridgeApproachE = makeRoadSeg([[540, 1100], [900, 1100], [900, 200]]);

  // Сначала без моста — только немощёная дорога без bridge=yes: маршрут невозможен
  const blocked = FR.planFastestRoute({
    start: pt(100, 200),
    goal: pt(900, 200),
    profileId: "ural_4320",
    routeMode: "fastest",
    roadSegments: [unbridgedRoad],
    waterSegments: [river],
  });
  assert.equal(blocked.found, false, "дорога без bridge=yes не должна переводить через реку");

  // С мостом в y=1100 — объезд идёт через мост
  const viaBridge = FR.planFastestRoute({
    start: pt(100, 200),
    goal: pt(900, 200),
    profileId: "ural_4320",
    routeMode: "fastest",
    roadSegments: [unbridgedRoad, bridgeApproachW, bridgeDeck, bridgeApproachE],
    waterSegments: [river],
  });
  assert.equal(viaBridge.found, true);
  assert.ok(viaBridge.totalDistanceM > 1800, "маршрут должен идти в объезд через северный мост");
  assert.ok(viaBridge.usedCrossings.some((c) => c.type === "bridge"), "в usedCrossings должен быть мост");
  assert.ok(viaBridge.segments.some((s) => s.crossing?.type === "bridge"), "сегмент маршрута должен содержать метаданные моста");
  assert.ok(viaBridge.breakdownRu.includes("мост"), "breakdownRu должен упоминать «мост»: " + viaBridge.breakdownRu);
  assert.ok(!/[іїєґІЇЄҐ]/.test(viaBridge.breakdownRu), "breakdownRu на русском, без украинских букв");
});

// ------------------------------------------------------------------ 3. Брод: проходим для гусеничной (1.2 м), непроходим для колёсного грузовика (0.7 м)
await test("3. Брод глубиной 0.9 м проходим для Т-72Б/БМП-2 и непроходим для Урал-4320", async () => {
  const river = makeRiverSegment("r_ford", 500, -500, 1500);
  const fordCrossing = {
    id: "osm_ford_1",
    type: "ford",
    position: { lat: pt(500, 300).lat, lon: pt(500, 300).lon },
    widthM: 10,
    depthM: 0.9,
    allowedClasses: ["foot", "wheeled", "tracked"],
    labelRu: "брод",
  };

  const tracked = FR.planFastestRoute({
    start: pt(100, 300),
    goal: pt(900, 300),
    profileId: "t72b",
    routeMode: "fastest",
    waterSegments: [river],
    waterCrossings: [fordCrossing],
  });
  assert.equal(tracked.found, true, "Т-72Б (брод 1.2 м) должен пройти брод 0.9 м");
  assert.ok(tracked.usedCrossings.some((c) => c.id === "osm_ford_1" && c.type === "ford"));
  assert.ok(tracked.breakdownRu.includes("брод"));

  const wheeled = FR.planFastestRoute({
    start: pt(100, 300),
    goal: pt(900, 300),
    profileId: "ural_4320",
    routeMode: "fastest",
    waterSegments: [river],
    waterCrossings: [fordCrossing],
  });
  assert.equal(wheeled.found, false, "Урал-4320 (брод 0.7 м) не должен пройти брод 0.9 м");
});

// ------------------------------------------------------------------ 4. Ограничение грузоподъёмности моста (capacityT)
await test("4. Ограничение грузоподъёмности моста: Урал-4320 (8.4 т) проходит 20 т, Т-72Б (44.5 т) объезжает по 60 т", async () => {
  const river = makeRiverSegment("r_cap", 500, -400, 1600);
  // Южный мост 20 т (прямо по курсу y=200)
  const lightBridge = makeRoadSeg([[460, 200], [540, 200]], { bridge: true, capacityT: 20 });
  const southW = makeRoadSeg([[100, 200], [460, 200]]);
  const southE = makeRoadSeg([[540, 200], [900, 200]]);
  // Северный мост 60 т (в объезд y=1100)
  const northW = makeRoadSeg([[100, 200], [100, 1100], [460, 1100]]);
  const heavyBridge = makeRoadSeg([[460, 1100], [540, 1100]], { bridge: true, capacityT: 60 });
  const northE = makeRoadSeg([[540, 1100], [900, 1100], [900, 200]]);
  const roads = [southW, lightBridge, southE, northW, heavyBridge, northE];

  const truckRoute = FR.planFastestRoute({
    start: pt(100, 200),
    goal: pt(900, 200),
    profileId: "ural_4320",
    routeMode: "fastest",
    roadSegments: roads,
    waterSegments: [river],
  });
  assert.equal(truckRoute.found, true);
  assert.ok(truckRoute.totalDistanceM < 1000, "Урал-4320 должен идти прямо по мосту 20 т");

  const tankRoute = FR.planFastestRoute({
    start: pt(100, 200),
    goal: pt(900, 200),
    profileId: "t72b",
    routeMode: "fastest",
    roadSegments: roads,
    waterSegments: [river],
  });
  assert.equal(tankRoute.found, true);
  assert.ok(tankRoute.totalDistanceM > 1800, "Т-72Б (44.5 т) должен объехать мост 20 т через мост 60 т");
  assert.ok(tankRoute.usedCrossings.some((c) => c.capacityT === 60));
});

// ------------------------------------------------------------------ 5 & 6. registerCrossing / removeCrossing и задержка throughput
await test("5. registerCrossing открывает маршрут, throughput добавляет время ожидания, removeCrossing закрывает его снова", async () => {
  const river = makeRiverSegment("r_dyn", 500, -500, 1500);
  const roadSegs = [makeRoadSeg([[100, 300], [420, 300]]), makeRoadSeg([[580, 300], [900, 300]])];
  const env = { waterSegments: [river], waterCrossings: [] };

  const rgBefore = FR.getRoadGraph(roadSegs, ZONE, HEMI);

  const before = FR.planFastestRoute({
    start: pt(100, 300),
    goal: pt(900, 300),
    profileId: "t72b",
    routeMode: "fastest",
    roadSegments: roadSegs,
    terrainEnv: env,
  });
  assert.equal(before.found, false, "без переправы река непроходима");

  // Регистрируем понтонную переправу с пропускной способностью 20 машин/час -> waitTimeS = 180 с
  const regFast = FR.registerCrossing(env, {
    id: "pmp_1",
    type: "pontoon",
    position: { lat: pt(500, 300).lat, lon: pt(500, 300).lon },
    allowedClasses: ["foot", "wheeled", "tracked"],
    throughput: 60, // 60 с
    capacityT: 60,
  });
  assert.equal(regFast.waitTimeS, 60);
  assert.equal(FR.listCrossings(env).length, 1);

  const rFast = FR.planFastestRoute({
    start: pt(100, 300),
    goal: pt(900, 300),
    profileId: "t72b",
    routeMode: "fastest",
    roadSegments: roadSegs,
    terrainEnv: env,
  });
  assert.equal(rFast.found, true);
  assert.ok(rFast.usedCrossings.some((c) => c.id === "pmp_1" && c.type === "pontoon" && c.waitTimeS === 60));
  assert.ok(rFast.breakdownRu.includes("понтон"));

  // Дорожный граф не инвалидирован
  assert.equal(FR.getRoadGraph(roadSegs, ZONE, HEMI), rgBefore, "WeakMap дорожного графа не должен сбрасываться");

  // Понижаем пропускную способность до 10 машин/час -> waitTimeS = 360 с (+300 с)
  FR.registerCrossing(env, {
    id: "pmp_1",
    type: "pontoon",
    position: { lat: pt(500, 300).lat, lon: pt(500, 300).lon },
    allowedClasses: ["foot", "wheeled", "tracked"],
    throughput: 10, // 360 с
    capacityT: 60,
  });
  const rSlow = FR.planFastestRoute({
    start: pt(100, 300),
    goal: pt(900, 300),
    profileId: "t72b",
    routeMode: "fastest",
    roadSegments: roadSegs,
    terrainEnv: env,
  });
  assert.equal(rSlow.found, true);
  assert.ok(Math.abs((rSlow.totalTimeS - rFast.totalTimeS) - 300) < 1.0,
    "разница времени должна быть ~300 с, получено " + (rSlow.totalTimeS - rFast.totalTimeS));

  // Удаляем переправу -> маршрут снова заблокирован
  assert.equal(FR.removeCrossing(env, "pmp_1"), true);
  assert.equal(FR.removeCrossing(env, "pmp_1"), false);
  assert.equal(FR.listCrossings(env).length, 0);

  const after = FR.planFastestRoute({
    start: pt(100, 300),
    goal: pt(900, 300),
    profileId: "t72b",
    routeMode: "fastest",
    roadSegments: roadSegs,
    terrainEnv: env,
  });
  assert.equal(after.found, false, "после removeCrossing маршрут снова должен быть заблокирован");

  // requirement change 2027-01-01: universal sandbox per user — плавающая БМП-2 без переправы идёт вплавь.
  const bmpSwim5 = FR.planFastestRoute({
    start: pt(100, 300),
    goal: pt(900, 300),
    profileId: "bmp2",
    routeMode: "fastest",
    roadSegments: roadSegs,
    terrainEnv: env,
  });
  assert.equal(bmpSwim5.found, true, "БМП-2 без переправы переплывает реку");
  assert.ok(bmpSwim5.usedCrossings.some((c) => c.type === "swim"), "БМП-2: переправа вплавь");
});


// ------------------------------------------------------------------ 6. Расчётный брод (узкий мелкий ручей без тега ford=yes)
await test("6. Расчётный брод: мелкий узкий ручей с пологим берегом проходим, крутой берег (25°) блокирует колёсные", async () => {
  const gentleStream = makeRiverSegment("s_gentle", 500, -400, 1400, {
    kind: "stream", widthM: 4, depthClass: "shallow", depthM: 0.6, bankSlopeDeg: 10, bottom: "sand", currentMps: 0.4,
  });
  const steepStream = makeRiverSegment("s_steep", 500, -400, 1400, {
    kind: "stream", widthM: 4, depthClass: "shallow", depthM: 0.6, bankSlopeDeg: 24, bottom: "sand", currentMps: 0.4,
  });

  const okWheeled = FR.planFastestRoute({
    start: pt(200, 300), goal: pt(800, 300), profileId: "ural_4320", routeMode: "fastest",
    waterSegments: [gentleStream],
  });
  assert.equal(okWheeled.found, true, "мелкий пологий ручей должен преодолеваться вброд");
  assert.ok(okWheeled.usedCrossings.some((c) => c.type === "ford" && c.estimated === true));
  assert.ok(okWheeled.breakdownRu.includes("брод"));

  // Крутой берег 24° > maxBankSlopeDeg=20° для Урал-4320, но <= 30° для Т-72Б
  const blockedWheeled = FR.planFastestRoute({
    start: pt(200, 300), goal: pt(800, 300), profileId: "ural_4320", routeMode: "fastest",
    waterSegments: [steepStream],
  });
  assert.equal(blockedWheeled.found, false, "крутой берег 24° должен блокировать Урал-4320");

  const okTracked = FR.planFastestRoute({
    start: pt(200, 300), goal: pt(800, 300), profileId: "t72b", routeMode: "fastest",
    waterSegments: [steepStream],
  });
  assert.equal(okTracked.found, true, "Т-72Б (предел берега 30°) должен пройти ручей с берегом 24°");
});

// ------------------------------------------------------------------ 7. cross_country и manual straight leg не пересекают воду
await test("7. Вода не пересекается в cross_country и в прямом участке manual straight", async () => {
  const river = makeRiverSegment("r_cc", 500, -500, 1500);
  const ccBlocked = FR.planFastestRoute({
    start: pt(100, 300),
    goal: pt(900, 300),
    profileId: "t72b",
    routeMode: "cross_country",
    waterSegments: [river],
  });
  assert.equal(ccBlocked.found, false, "cross_country не должен пересекать глубокую реку без переправы");

  // С мостом в y=900 cross_country обязан идти через мост
  const bridge = {
    id: "br_north",
    type: "bridge",
    polyline: [{ lat: pt(460, 900).lat, lon: pt(460, 900).lon }, { lat: pt(540, 900).lat, lon: pt(540, 900).lon }],
    allowedClasses: ["foot", "wheeled", "tracked"],
    capacityT: 60,
    labelRu: "мост",
  };
  const ccViaBridge = FR.planFastestRoute({
    start: pt(100, 300),
    goal: pt(900, 300),
    profileId: "t72b",
    routeMode: "cross_country",
    waterSegments: [river],
    waterCrossings: [bridge],
  });
  assert.equal(ccViaBridge.found, true);
  assert.ok(ccViaBridge.usedCrossings.some((c) => c.id === "br_north"));

  // Прямой участок manual straight через реку -> отклоняется с blockedByWater: true
  const straightRes = FR.planFastestRoute({
    start: pt(100, 300),
    goal: pt(900, 300),
    profileId: "t72b",
    routeMode: "manual",
    straightLegs: true,
    waterSegments: [river],
  });
  assert.equal(straightRes.found, false);
  assert.equal(straightRes.blockedByWater, true);

  // requirement change 2027-01-01: universal sandbox per user — БМП-2 в cross_country переплывает глубокую реку.
  const bmpCc = FR.planFastestRoute({
    start: pt(100, 300),
    goal: pt(900, 300),
    profileId: "bmp2",
    routeMode: "cross_country",
    waterSegments: [river],
  });
  assert.equal(bmpCc.found, true, "БМП-2 в cross_country переплывает реку");
  assert.ok(bmpCc.usedCrossings.some((c) => c.type === "swim"), "БМП-2 cross_country: вплавь");
});

// ------------------------------------------------------------------ 8. Сериализация: waterHash без геометрии, восстановление и русские подписи
await test("8. serializeBattleTerrainRequest содержит waterHash без геометрии, restore проверяет изменения", async () => {
  const req = {
    bbox: { ...BBOX },
    resolutionM: 180,
    cols: 5,
    rows: 5,
    sampleCount: 25,
    roads: {
      bbox: { ...BBOX },
      highways: ["primary", "secondary", "track"],
      tags: ["highway", "surface", "bridge", "lanes", "maxweight", "ford"],
    },
  };
  const makeMockFetch = (riverWidth) => async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith("https://dem.mock/crop")) {
      return streamResponse(JSON.stringify({
        bbox: BBOX, cols: 5, rows: 5, elevations: new Array(25).fill(140),
        providerId: "fabdem", providerVersion: "1.2",
      }));
    }
    if (init.method === "POST") {
      const q = decodeURIComponent(String(init.body || ""));
      if (q.includes("landuse")) return streamResponse(JSON.stringify({ elements: [] }));
      return streamResponse(JSON.stringify({
        elements: [
          { type: "way", id: 10, tags: { highway: "secondary", surface: "asphalt", bridge: "yes", maxweight: "40 t" },
            geometry: [pt(450, 500), pt(550, 500)].map((p) => ({ lat: p.lat, lon: p.lon })) },
          { type: "way", id: 20, tags: { waterway: "river", width: String(riverWidth) },
            geometry: [pt(500, 100), pt(500, 1200)].map((p) => ({ lat: p.lat, lon: p.lon })) },
        ],
      }));
    }
    return streamResponse("", 500);
  };

  const opts = { fetchImpl: makeMockFetch(30), demEndpoint: "https://dem.mock/crop", demProviderId: "fabdem", demProviderVersion: "1.2" };
  const loaded = await BT.loadBattleTerrain(req, opts);
  assert.equal(loaded.water.source, "online_network");
  assert.ok(loaded.water.segments.length >= 1);
  assert.ok(loaded.water.crossings.some((c) => c.type === "bridge" && c.capacityT === 40));
  assert.ok(loaded.labelsRu.water.startsWith("Водные преграды:"));
  assert.ok(!/(overpass|openstreetmap|osm|mapbox|google|aws|s3)/i.test(loaded.labelsRu.water));
  assert.ok(!/[іїєґІЇЄҐ]/.test(loaded.labelsRu.water));

  const saved = BT.serializeBattleTerrainRequest(loaded);
  assert.equal(typeof saved.waterHash, "string");
  assert.equal(saved.waterSource, "online_network");
  const json = JSON.stringify(saved);
  assert.ok(!json.includes("waterSegments") && !json.includes("geometry") && !json.includes("polygon") && !json.includes('"points"'));

  // Повторное восстановление с теми же данными -> mismatch.water нет
  const restSame = await BT.restoreBattleTerrain(saved, opts);
  assert.ok(!restSame.mismatch.water);

  // Восстановление с изменённой шириной реки -> mismatch.water === true
  const restDiff = await BT.restoreBattleTerrain(saved, { ...opts, fetchImpl: makeMockFetch(55) });
  assert.equal(restDiff.mismatch.water, true);
  assert.ok(restDiff.warningRu);

  // env предоставляет waterSegments, waterCrossings и методы registerCrossing/removeCrossing/listCrossings
  const env = BT.createBattleTerrainEnv(loaded);
  assert.equal(env.waterSegments.length, loaded.water.segments.length);
  assert.equal(typeof env.registerCrossing, "function");
  assert.equal(typeof env.removeCrossing, "function");
  assert.equal(typeof env.listCrossings, "function");
});

// ------------------------------------------------------------------ 9. Пустой водный слой -> бит-в-бит совпадение (legacy findPath + fastest_route)
await test("9. Пустой слой воды даёт бит-в-бит идентичные маршруты для findPath и planFastestRoute", async () => {
  const roads = [makeRoadSeg([[0, 0], [1200, 0]]), makeRoadSeg([[0, 0], [600, 400], [1200, 0]], { surface: "dirt_road" })];
  const baseReq = {
    start: pt(0, 0),
    goal: pt(1200, 0),
    profileId: "bmp2",
    roadSegments: roads,
  };
  const legacyNoWater = PF.findPath(baseReq);
  const legacyEmptyWater = PF.findPath({ ...baseReq, waterSegments: [] });
  assert.deepEqual(legacyEmptyWater, legacyNoWater, "legacy findPath должен совпадать бит-в-бит");

  const fastNoWater = FR.planFastestRoute({ ...baseReq, routeMode: "fastest" });
  const fastEmptyWater = FR.planFastestRoute({ ...baseReq, routeMode: "fastest", waterSegments: [] });
  assert.deepEqual(fastEmptyWater, fastNoWater, "planFastestRoute должен совпадать бит-в-бит");
});

// ------------------------------------------------------------------ 10. Детерминизм и отсутствие украинских букв/брендов в подписях
await test("10. Детерминизм маршрутов, списков переправ и чистота русских подписей", async () => {
  const river = makeRiverSegment("r_det", 500, -400, 1400);
  const env = { waterSegments: [river], waterCrossings: [] };
  FR.registerCrossing(env, { id: "c_b", type: "pontoon", position: { lat: pt(500, 700).lat, lon: pt(500, 700).lon }, throughput: 30 });
  FR.registerCrossing(env, { id: "c_a", type: "avlb", position: { lat: pt(500, 200).lat, lon: pt(500, 200).lon }, throughput: 40 });
  assert.deepEqual(FR.listCrossings(env).map((c) => c.id), ["c_a", "c_b"]);

  const r1 = FR.planFastestRoute({ start: pt(100, 300), goal: pt(900, 300), profileId: "t72b", routeMode: "fastest", terrainEnv: env });
  const r2 = FR.planFastestRoute({ start: pt(100, 300), goal: pt(900, 300), profileId: "t72b", routeMode: "fastest", terrainEnv: env });
  assert.deepEqual(r2, r1, "повторный расчёт должен быть бит-в-бит идентичен");

  const allLabels = [
    W.WATER_LABELS_RU.loaded(3),
    W.WATER_LABELS_RU.empty,
    W.WATER_LABELS_RU.offline,
    W.WATER_LABELS_RU.failed,
    W.WATER_LABELS_RU.partial(2, 4),
    ...Object.values(W.CROSSING_TYPE_LABELS_RU),
  ];
  for (const lbl of allLabels) {
    assert.ok(!/[іїєґІЇЄҐ]/.test(lbl), "найдены украинские буквы в подписи: " + lbl);
    assert.ok(!/(overpass|openstreetmap|osm|mapbox|google|aws|s3)/i.test(lbl), "найден бренд в подписи: " + lbl);
  }
});

// ------------------------------------------------------------------ 11. ROUTE_MODE_ALIASES и isKnownRouteMode (реэкспорт из mgrs_pathfinding)
await test("11. ROUTE_MODE_ALIASES и isKnownRouteMode распознают канонические id и псевдонимы, отклоняют неизвестные", async () => {
  assert.equal(PF.ROUTE_MODE_ALIASES, FR.ROUTE_MODE_ALIASES);
  assert.equal(PF.isKnownRouteMode, FR.isKnownRouteMode);

  for (const id of FR.ROUTE_MODE_IDS) {
    assert.equal(FR.isKnownRouteMode(id), true, "канонический id должен распознаваться: " + id);
    assert.equal(FR.isKnownRouteMode("  " + id.toUpperCase() + "  "), true);
  }
  for (const [alias, canonical] of Object.entries(FR.ROUTE_MODE_ALIASES)) {
    assert.ok(FR.ROUTE_MODE_IDS.includes(canonical), "целевой id должен быть каноническим: " + canonical);
    assert.equal(FR.isKnownRouteMode(alias), true, "псевдоним должен распознаваться: " + alias);
    assert.equal(FR.normalizeRouteMode(alias), canonical, "normalizeRouteMode для " + alias);
  }
  for (const bad of ["", "   ", "unknown_mode", "fly", null, undefined, 42, {}, "toString", "__proto__"]) {
    assert.equal(FR.isKnownRouteMode(bad), false, "неизвестное значение должно возвращать false: " + String(bad));
  }
  // normalizeRouteMode сохраняет прежнее поведение по умолчанию ("fastest")
  assert.equal(FR.normalizeRouteMode("unknown_mode"), "fastest");
  assert.equal(FR.normalizeRouteMode(undefined), "fastest");
});

console.log("Итого: " + passed + " пройдено, " + failed + " не пройдено");
if (failed || globalNetworkCalls) process.exitCode = 1;
