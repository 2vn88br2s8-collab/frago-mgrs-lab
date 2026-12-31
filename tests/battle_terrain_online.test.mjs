// Офлайн-тесты онлайн-загрузки рельефа и дорожной сети района боя (мокированный fetchImpl).
import assert from "node:assert/strict";

let globalNetworkCalls = 0;
globalThis.fetch = async () => {
  globalNetworkCalls++;
  throw new Error("Несанкционированный сетевой вызов через globalThis.fetch в офлайн-тесте");
};

const BT = await import("../src/battle_terrain_online.js");
const TP = await import("../src/terrain_providers.js");
const D = await import("../src/sandbox_deployment.js");
const { computeLineOfSight, getLosCacheStats } = await import("../src/physical_los.js");
const { evaluateDetection } = await import("../src/fow_istar.js");
const { latLonToUtm, offsetMeters } = await import("../src/mgrs.js");

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log("PASS ", name);
  } catch (e) {
    failed++;
    console.error("FAIL ", name, e && e.stack ? e.stack : e);
  }
}

function makeRequest(bbox, cols = 9, rows = 7, resolutionM = 180) {
  return {
    bbox,
    marginM: 500,
    resolutionM,
    cols,
    rows,
    sampleCount: cols * rows,
    onlineRequired: true,
    roads: {
      providerId: "osm_overpass",
      bbox: { ...bbox },
      elementType: "way",
      highways: ["motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential", "track", "service"],
      tags: ["highway", "surface", "bridge", "lanes"],
      geometryOnly: true,
      onlineRequired: true,
    },
  };
}

function makeSyntheticDem(bbox, cols, rows, elevFn = (lat, lon) => 120 + (lat - bbox.latMin) * 800 + (lon - bbox.lonMin) * 400) {
  const elevations = new Array(cols * rows);
  for (let r = 0; r < rows; r++) {
    const lat = rows > 1 ? bbox.latMin + ((bbox.latMax - bbox.latMin) * r) / (rows - 1) : bbox.latMin;
    for (let c = 0; c < cols; c++) {
      const lon = cols > 1 ? bbox.lonMin + ((bbox.lonMax - bbox.lonMin) * c) / (cols - 1) : bbox.lonMin;
      elevations[r * cols + c] = Math.round(elevFn(lat, lon) * 10) / 10;
    }
  }
  return { bbox, cols, rows, elevations };
}

function makeOverpassPayload(bbox) {
  const midLat = (bbox.latMin + bbox.latMax) / 2;
  const midLon = (bbox.lonMin + bbox.lonMax) / 2;
  return {
    elements: [
      {
        type: "way",
        id: 101,
        tags: {
          highway: "primary",
          surface: "asphalt",
          lanes: "2",
          bridge: "yes",
          name: "Трасса М-07 (должен быть удалён)",
          maxspeed: "90",
          operator: "Укравтодор",
        },
        geometry: [
          { lat: midLat, lon: bbox.lonMin - 0.01 },
          { lat: midLat, lon: midLon },
          { lat: midLat, lon: bbox.lonMax + 0.01 },
        ],
      },
      {
        type: "way",
        id: 102,
        tags: {
          highway: "track",
          surface: "dirt",
          ref: "T-01",
        },
        geometry: [
          { lat: bbox.latMin + 0.005, lon: midLon },
          { lat: bbox.latMax - 0.005, lon: midLon },
        ],
      },
      {
        type: "way",
        id: 103,
        tags: {
          highway: "footway",
          surface: "paving_stones",
        },
        geometry: [
          { lat: midLat, lon: bbox.lonMin + 0.002 },
          { lat: midLat, lon: bbox.lonMax - 0.002 },
        ],
      },
    ],
  };
}

function makeStreamResponse(chunks, { status = 200, headers = {} } = {}) {
  let idx = 0;
  let cancelled = false;
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    pull(controller) {
      if (idx >= chunks.length) {
        controller.close();
        return;
      }
      const chunk = chunks[idx++];
      controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
    },
    cancel() {
      cancelled = true;
    },
  });
  const hdrMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => hdrMap.get(String(k).toLowerCase()) ?? null },
    body,
    get _cancelled() { return cancelled; },
    get _chunksSent() { return idx; },
  };
}

const BBOX_MAIN = { latMin: 48.200000, latMax: 48.250000, lonMin: 37.300000, lonMax: 37.360000 };
const BBOX_SUB = { latMin: 48.210000, latMax: 48.235000, lonMin: 37.315000, lonMax: 37.345000 };

await test("1. Запрос рельефа и дорог строго по bbox (без целых тайлов) и реэкспорт в terrain_providers", async () => {
  assert.equal(TP.loadBattleTerrain, BT.loadBattleTerrain);
  assert.equal(TP.createBattleTerrainEnv, BT.createBattleTerrainEnv);

  const center = { lat: 48.225, lon: 37.33 };
  const sq = (c, m) => ({
    polygon: [offsetMeters(c, -m, -m), offsetMeters(c, m, -m), offsetMeters(c, m, m), offsetMeters(c, -m, m)],
  });
  const req = D.getSandboxReliefRequest({
    deployment: { sides: { zsu: { zone: sq(center, 600) }, rf: { zone: sq(offsetMeters(center, 1200, 0), 600) } } },
  });
  assert.ok(req && req.bbox && req.cols > 1 && req.rows > 1);

  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, init });
    if (String(url).startsWith("https://dem.mock/crop")) {
      const u = new URL(url);
      assert.equal(u.searchParams.get("latMin"), req.bbox.latMin.toFixed(6));
      assert.equal(u.searchParams.get("lonMin"), req.bbox.lonMin.toFixed(6));
      assert.equal(u.searchParams.get("latMax"), req.bbox.latMax.toFixed(6));
      assert.equal(u.searchParams.get("lonMax"), req.bbox.lonMax.toFixed(6));
      assert.equal(Number(u.searchParams.get("cols")), req.cols);
      assert.equal(Number(u.searchParams.get("rows")), req.rows);
      assert.equal(Number(u.searchParams.get("resolutionM")), req.resolutionM);
      const dem = makeSyntheticDem(req.bbox, req.cols, req.rows);
      return makeStreamResponse([JSON.stringify({ ...dem, providerId: "fabdem", providerVersion: "1.2" })]);
    }
    // Overpass POST
    assert.equal(init.method, "POST");
    assert.equal(init.headers["Accept-Encoding"], "gzip");
    const decoded = decodeURIComponent(String(init.body).replace(/^data=/, ""));
    assert.ok(decoded.includes("out geom qt;"), "должен быть out geom qt;");
    assert.ok(decoded.includes(req.bbox.latMin.toFixed(6)), "bbox должен передаваться в Overpass");
    assert.ok(!decoded.includes("footway"), "не должно быть пешеходных классов");
    return makeStreamResponse([JSON.stringify(makeOverpassPayload(req.bbox))]);
  };

  const storage = BT.createMemoryTerrainStorage();
  const loaded = await BT.loadBattleTerrain(req, {
    fetchImpl: mockFetch,
    storage,
    demEndpoint: "https://dem.mock/crop",
    demProviderId: "fabdem",
    demProviderVersion: "1.2",
  });

  assert.equal(calls.length, 2, "ровно 1 запрос рельефа + 1 POST дорог");
  assert.equal(loaded.relief.source, "online_network");
  assert.equal(loaded.relief.providerId, "fabdem");
  assert.equal(loaded.relief.providerVersion, "1.2");
  assert.equal(loaded.relief.grid.elevations.length, req.cols * req.rows);
  assert.equal(loaded.roads.source, "online_network");
  assert.ok(loaded.roads.roadSegments.length >= 2);
});

await test("2. Потоковый лимит байт (streaming abort и Content-Length) прерывает загрузку и откатывает слой", async () => {
  const req = makeRequest(BBOX_MAIN, 5, 5, 180);
  let abortedDem = false;
  let abortedRoads = false;
  let demResp = null;

  const mockFetch = async (url, init) => {
    if (String(url).startsWith("https://dem.mock/crop")) {
      init.signal.addEventListener("abort", () => { abortedDem = true; });
      // 10 чанков по 200 байт = 2000 байт при лимите 500 байт
      demResp = makeStreamResponse(Array.from({ length: 10 }, () => "x".repeat(200)));
      return demResp;
    }
    init.signal.addEventListener("abort", () => { abortedRoads = true; });
    return makeStreamResponse(["{}"], { headers: { "Content-Length": "999999" } });
  };

  const storage = BT.createMemoryTerrainStorage();
  const loaded = await BT.loadBattleTerrain(req, {
    fetchImpl: mockFetch,
    storage,
    demEndpoint: "https://dem.mock/crop",
    byteCap: { dem: 500, roads: 1024 },
  });

  assert.equal(abortedDem, true, "сигнал AbortController должен сработать на потоке рельефа");
  assert.equal(demResp._cancelled, true, "поток чтения должен быть отменён");
  assert.ok(demResp._chunksSent < 10, "чтение должно оборваться до конца потока");
  assert.equal(loaded.relief.source, "local_terrain_dem");
  assert.equal(loaded.relief.fallbackReason, "byte_cap_exceeded");
  assert.equal(loaded.relief.aborted, true);

  assert.equal(abortedRoads, true, "Content-Length > cap должен прервать загрузку дорог");
  assert.equal(loaded.roads.source, "empty_roads");
  assert.equal(loaded.roads.fallbackReason, "byte_cap_exceeded");
  assert.equal(loaded.roads.aborted, true);

  // Режим throwOnByteCap: true пробрасывает ByteCapExceededError
  await assert.rejects(
    () => BT.loadBattleTerrain(req, {
      fetchImpl: mockFetch,
      storage,
      demEndpoint: "https://dem.mock/crop",
      byteCap: { dem: 500, roads: 1024 },
      throwOnByteCap: true,
    }),
    (err) => err instanceof BT.ByteCapExceededError && err.code === "BYTE_CAP_EXCEEDED",
  );
});

await test("3. Кэш: формат ключей, попадание без сети и покрытие меньшего района большим", async () => {
  const storage = BT.createMemoryTerrainStorage();
  const reqLarge = makeRequest(BBOX_MAIN, 11, 9, 120);
  let netCalls = 0;

  const mockFetch = async (url) => {
    netCalls++;
    if (String(url).startsWith("https://dem.mock/crop")) {
      const dem = makeSyntheticDem(BBOX_MAIN, reqLarge.cols, reqLarge.rows);
      return makeStreamResponse([JSON.stringify({ ...dem, providerId: "copernicus_glo30", providerVersion: "2023" })]);
    }
    return makeStreamResponse([JSON.stringify(makeOverpassPayload(BBOX_MAIN))]);
  };

  const first = await BT.loadBattleTerrain(reqLarge, {
    fetchImpl: mockFetch,
    storage,
    demEndpoint: "https://dem.mock/crop",
    demProviderId: "copernicus_glo30",
    demProviderVersion: "2023",
  });
  assert.equal(netCalls, 2);

  // Проверка точного формата ключей кэша
  const expectedDemKey = BT.buildDemCacheKey("copernicus_glo30", "2023", BBOX_MAIN, 120);
  const expectedRoadsKey = BT.buildRoadsCacheKey(BBOX_MAIN, reqLarge.roads.highways, reqLarge.roads.tags);
  assert.match(expectedDemKey, /^dem|v1|copernicus_glo30|2023|48.200000,37.300000,48.250000,37.360000|120$/);
  assert.match(expectedRoadsKey, /^roads|v1|osm|48.200000,37.300000,48.250000,37.360000|[0-9a-f]{8}$/);
  assert.equal(first.relief.cacheKey, expectedDemKey);
  assert.equal(first.roads.cacheKey, expectedRoadsKey);

  // Повторный запрос того же района -> 0 сетевых вызовов
  const second = await BT.loadBattleTerrain(reqLarge, {
    fetchImpl: mockFetch,
    storage,
    demEndpoint: "https://dem.mock/crop",
    demProviderId: "copernicus_glo30",
    demProviderVersion: "2023",
  });
  assert.equal(netCalls, 2, "точное попадание в кэш не должно обращаться к сети");
  assert.equal(second.relief.source, "online_cache");
  assert.equal(second.relief.fromCache, true);
  assert.equal(second.roads.source, "online_cache");
  assert.equal(second.roads.fromCache, true);

  // Меньший район с шагом 180 м (>= 120 м) удовлетворяется большим кэшем без сети
  const reqSmall = makeRequest(BBOX_SUB, 7, 5, 180);
  const sub = await BT.loadBattleTerrain(reqSmall, {
    fetchImpl: mockFetch,
    storage,
    demEndpoint: "https://dem.mock/crop",
    demProviderId: "copernicus_glo30",
    demProviderVersion: "2023",
  });
  assert.equal(netCalls, 2, "меньший район должен браться из большего кэша без сети");
  assert.equal(sub.relief.source, "online_cache");
  assert.equal(sub.relief.croppedFromLarger, true);
  assert.equal(sub.relief.grid.cols, 7);
  assert.equal(sub.relief.grid.rows, 5);
  assert.equal(sub.roads.source, "online_cache");
  assert.equal(sub.roads.croppedFromLarger, true);
  assert.ok(sub.roads.roadSegments.length >= 2);
  for (const seg of sub.roads.roadSegments) {
    for (const p of seg.points) {
      assert.ok(p.lat >= BBOX_SUB.latMin - 1e-6 && p.lat <= BBOX_SUB.latMax + 1e-6);
      assert.ok(p.lon >= BBOX_SUB.lonMin - 1e-6 && p.lon <= BBOX_SUB.lonMax + 1e-6);
    }
  }

  // Более мелкий шаг (60 м < 120 м) НЕ удовлетворяется грубым кэшем
  const reqFiner = makeRequest(BBOX_SUB, 13, 11, 60);
  await BT.loadBattleTerrain(reqFiner, {
    fetchImpl: async (url) => {
      netCalls++;
      if (String(url).startsWith("https://dem.mock/crop")) {
        const dem = makeSyntheticDem(BBOX_SUB, reqFiner.cols, reqFiner.rows);
        return makeStreamResponse([JSON.stringify({ ...dem, providerId: "copernicus_glo30", providerVersion: "2023" })]);
      }
      throw new Error("дороги должны были взяться из кэша");
    },
    storage,
    demEndpoint: "https://dem.mock/crop",
    demProviderId: "copernicus_glo30",
    demProviderVersion: "2023",
  });
  assert.equal(netCalls, 3, "более детальный DEM идёт в сеть, а дороги остаются из кэша");
});

await test("4. Офлайн-откат по слоям, порядок кэш -> локальный откат, русские подписи без чужих брендов", async () => {
  const req = makeRequest(BBOX_MAIN, 5, 5, 180);
  let called = 0;
  const failFetch = async () => { called++; throw new Error("сеть недоступна"); };

  // Пустой кэш + offline: true -> откат обоих слоёв
  const storage = BT.createMemoryTerrainStorage();
  const off = await BT.loadBattleTerrain(req, { offline: true, fetchImpl: failFetch, storage });
  assert.equal(called, 0);
  assert.equal(off.relief.source, "local_terrain_dem");
  assert.equal(off.relief.fallbackReason, "offline");
  assert.equal(off.roads.source, "empty_roads");
  assert.equal(off.roads.fallbackReason, "offline");
  assert.deepEqual(off.roads.roadSegments, []);

  // Проверяем все пользовательские подписи: без упоминания сторонних продуктов
  const forbidden = /(fabdem|copernicus|overpass|openstreetmap|osm|mapbox|google|aws|s3|meteo)/i;
  for (const label of [...Object.values(BT.BATTLE_TERRAIN_LABELS_RU.relief), ...Object.values(BT.BATTLE_TERRAIN_LABELS_RU.roads)]) {
    assert.ok(!forbidden.test(label), "стороннее имя в UI-подписи: " + label);
  }

  // Без настроенного DEM-провайдера рельеф откатывается, а дороги всё равно грузятся
  const partial = await BT.loadBattleTerrain(req, {
    storage: BT.createMemoryTerrainStorage(),
    fetchImpl: async () => makeStreamResponse([JSON.stringify(makeOverpassPayload(BBOX_MAIN))]),
  });
  assert.equal(partial.relief.source, "local_terrain_dem");
  assert.equal(partial.relief.fallbackReason, "no_cors_keyless_dem_crop_endpoint");
  assert.equal(partial.roads.source, "online_network");
  assert.ok(partial.roads.roadSegments.length >= 2);
});

await test("5. Компактная сериализация и детерминизм после save/load (бит-в-бит)", async () => {
  const req = makeRequest(BBOX_MAIN, 9, 7, 180);
  BT.setDemCropFetcher(async (r) => ({
    ...makeSyntheticDem(r.bbox, r.cols, r.rows),
    providerId: "fabdem",
    providerVersion: "1.2",
  }), { providerId: "fabdem", providerVersion: "1.2" });

  try {
    const loaded = await BT.loadBattleTerrain(req, {
      storage: BT.createMemoryTerrainStorage(),
      fetchImpl: async () => makeStreamResponse([JSON.stringify(makeOverpassPayload(BBOX_MAIN))]),
    });

    const compact = BT.serializeBattleTerrain(loaded);
    const json = JSON.stringify(compact);
    const reloaded = BT.deserializeBattleTerrain(JSON.parse(json));

    const envA = BT.createBattleTerrainEnv(loaded);
    const envB = BT.createBattleTerrainEnv(reloaded);

    assert.deepEqual(envB.roadSegments, envA.roadSegments, "дорожные сегменты должны совпадать бит-в-бит");

    // 25 контрольных точек по (lat, lon) и по UTM (eastingM, northingM)
    for (let i = 0; i < 5; i++) {
      for (let j = 0; j < 5; j++) {
        const lat = BBOX_MAIN.latMin + ((BBOX_MAIN.latMax - BBOX_MAIN.latMin) * i) / 4;
        const lon = BBOX_MAIN.lonMin + ((BBOX_MAIN.lonMax - BBOX_MAIN.lonMin) * j) / 4;
        const zA = envA.elevationAt({ lat, lon });
        const zB = envB.elevationAt({ lat, lon });
        assert.equal(zB, zA, `высота по lat/lon в точке (${i},${j}) должна совпадать точно`);

        const u = latLonToUtm(lat, lon, envA.utmZone);
        const zUtmA = envA.elevationAt(u.eastingM, u.northingM);
        const zUtmB = envB.elevationAt(u.eastingM, u.northingM);
        assert.equal(zUtmB, zUtmA, `высота по UTM в точке (${i},${j}) должна совпадать точно`);
      }
    }
  } finally {
    BT.setDemCropFetcher(null);
  }
});

await test("6. Очистка тегов и преобразование дорог Overpass -> buildSandboxRoadSegments", async () => {
  const raw = makeOverpassPayload(BBOX_MAIN);
  const stripped = BT.stripOsmRoadPayloadTags(raw, ["highway", "surface", "bridge", "lanes"]);
  assert.equal(stripped.elements.length, 3);
  assert.deepEqual(Object.keys(stripped.elements[0].tags).sort(), ["bridge", "highway", "lanes", "surface"]);
  assert.equal("name" in stripped.elements[0].tags, false);
  assert.equal("maxspeed" in stripped.elements[0].tags, false);

  const req = makeRequest(BBOX_MAIN, 5, 5, 180);
  let customUsed = false;
  BT.setRoadAreaFetcher(async () => { customUsed = true; return raw; });
  try {
    const loaded = await BT.loadBattleTerrain(req, { storage: BT.createMemoryTerrainStorage() });
    assert.equal(customUsed, true);
    assert.equal(loaded.roads.roadSegments.length, 2, "footway должен отсеиваться, остаются primary и track");
    const primary = loaded.roads.roadSegments.find((s) => s.highway === "primary");
    assert.ok(primary);
    assert.equal(primary.surface, "asphalt");
    assert.equal(primary.bridge, true);
    assert.ok(primary.widthM >= 7, "lanes=2 должен задавать ширину полос");
    const track = loaded.roads.roadSegments.find((s) => s.highway === "track");
    assert.ok(track);
    assert.equal(track.surface, "dirt_road");
  } finally {
    BT.setRoadAreaFetcher(null);
  }
});

await test("7. createBattleTerrainEnv: синхронный, _demCacheId, invalidateLosCache и связка с fow_istar LOS", async () => {
  const bbox = { latMin: 50.580000, latMax: 50.610000, lonMin: 30.180000, lonMax: 30.220000 };
  const flatReq = makeRequest(bbox, 11, 11, 180);
  const flatDem = makeSyntheticDem(bbox, 11, 11, () => 130);
  const ridgeDem = makeSyntheticDem(bbox, 11, 11, (_lat, lon) => {
    const mid = (bbox.lonMin + bbox.lonMax) / 2;
    return Math.abs(lon - mid) < 0.004 ? 220 : 130;
  });

  const envFlat = BT.createBattleTerrainEnv({
    bbox, resolutionM: 180, cols: 11, rows: 11,
    relief: { source: "online_network", providerId: "fabdem", providerVersion: "1.2", grid: flatDem },
    roads: { source: "empty_roads", roadSegments: [] },
  });
  const envRidge = BT.createBattleTerrainEnv({
    bbox, resolutionM: 180, cols: 11, rows: 11,
    relief: { source: "online_network", providerId: "fabdem", providerVersion: "1.2", grid: ridgeDem },
    roads: { source: "empty_roads", roadSegments: [] },
  });

  assert.equal(typeof envFlat.elevationAt._demCacheId, "number");
  assert.ok(envFlat.elevationAt._demCacheId >= 1_000_000);
  assert.notEqual(envFlat.elevationAt._demCacheId, envRidge.elevationAt._demCacheId);

  const obs = { id: "obs", side: "zsu", position: { lat: 50.595, lon: 30.190 }, stance: "standing" };
  const tgt = { id: "tgt", side: "rf", position: { lat: 50.595, lon: 30.210 }, profileId: "btr80" };

  const losFlat = computeLineOfSight({ observer: obs.position, target: tgt.position, terrain: envFlat.terrainBetween(obs, tgt) });
  const losRidge = computeLineOfSight({ observer: obs.position, target: tgt.position, terrain: envRidge.terrainBetween(obs, tgt) });
  assert.equal(losFlat.geometricLOS, true, "на ровном рельефе LOS должен быть чистым");
  assert.equal(losRidge.geometricLOS, false, "гребень 90 м в онлайн-рельефе должен перекрывать LOS");

  // Инвалидация кэша LOS
  const idBefore = envFlat.getDemCacheId();
  const idAfter = envFlat.invalidateLosCache();
  assert.ok(idAfter > idBefore);
  assert.equal(envFlat.elevationAt._demCacheId, idAfter);
  assert.equal(getLosCacheStats().size, 0, "invalidateLosCache должен очищать losCache");

  // Связка с fow_istar через env.battleTerrain
  const detFlat = evaluateDetection(obs, tgt, { battleTerrain: envFlat });
  const detRidge = evaluateDetection(obs, tgt, { battleTerrain: envRidge });
  assert.equal(detFlat.hasLOS, true, "fow_istar должен видеть чистый LOS через env.battleTerrain");
  assert.equal(detRidge.hasLOS, false, "fow_istar должен видеть перекрытый гребнем LOS через env.battleTerrain");
});

assert.equal(globalNetworkCalls, 0, "globalThis.fetch ни разу не вызывался");
console.log(`\nИтого: ${passed}/${passed + failed}`);
if (failed > 0) process.exit(1);
