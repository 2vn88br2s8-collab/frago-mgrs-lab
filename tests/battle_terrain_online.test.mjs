import { Buffer } from "node:buffer";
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
  // Загрузчик рельефа по умолчанию теперь запрашивает тайлы; ответ не PNG приводит к откату слоя.
  assert.equal(partial.relief.source, "local_terrain_dem");
  assert.equal(partial.relief.fallbackReason, "network_error");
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
    const loaded = await BT.loadBattleTerrain(req, {
      storage: BT.createMemoryTerrainStorage(),
      fetchImpl: async () => { throw new Error("рельеф в этом тесте не загружается"); },
    });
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


await test("8. Масштаб и диапазон тайлов онлайн-рельефа для bbox", () => {
  const bbox = { latMin: 48.2, latMax: 48.48, lonMin: 37.3, lonMax: 37.77 };
  const lat = (bbox.latMin + bbox.latMax) / 2;
  const px = (z) => (2 * Math.PI * 6378137 * Math.cos(lat * Math.PI / 180)) / (256 * 2 ** z);
  assert.equal(BT.chooseTerrariumZoom(bbox, 180), 10);
  assert.ok(px(10) <= 180 && px(9) > 180);
  assert.ok(Math.abs(BT.terrariumPixelSizeM(lat, 10) - px(10)) < 1e-9);
  assert.equal(BT.chooseTerrariumZoom(bbox, 90), 11);
  assert.equal(BT.chooseTerrariumZoom(bbox, 360), 9);

  const plan = BT.planTerrariumTiles({ bbox, resolutionM: 180 });
  const n = 2 ** 10;
  const tx = (lon) => ((lon + 180) / 360) * n;
  const ty = (la) => {
    const r = la * Math.PI / 180;
    return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n;
  };
  assert.equal(plan.xMin, Math.floor(tx(bbox.lonMin)));
  assert.equal(plan.xMax, Math.ceil(tx(bbox.lonMax)) - 1);
  assert.equal(plan.yMin, Math.floor(ty(bbox.latMax)));
  assert.equal(plan.yMax, Math.ceil(ty(bbox.latMin)) - 1);
  assert.equal(plan.tiles.length, (plan.xMax - plan.xMin + 1) * (plan.yMax - plan.yMin + 1));
  assert.ok(plan.tiles.length >= 2 && plan.tiles.length <= 9, "для района боя ожидается несколько тайлов, не весь мир");
  assert.equal(plan.providerVersion, "z10-v1");
  assert.equal(BT.terrariumTileUrl(10, 618, 354), "https://elevation-tiles-prod.s3.amazonaws.com/terrarium/10/618/354.png");
});

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  Buffer.from(data).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}
async function encodePng(width, height, channels, pixels, filterForRow) {
  const zlib = await import("node:zlib");
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const filter = filterForRow(y);
    raw[y * (stride + 1)] = filter;
    for (let i = 0; i < stride; i++) {
      const x = pixels[y * stride + i];
      const a = i >= channels ? pixels[y * stride + i - channels] : 0;
      const b = y > 0 ? pixels[(y - 1) * stride + i] : 0;
      const c = y > 0 && i >= channels ? pixels[(y - 1) * stride + i - channels] : 0;
      let pred = 0;
      if (filter === 1) pred = a;
      else if (filter === 2) pred = b;
      else if (filter === 3) pred = (a + b) >> 1;
      else if (filter === 4) pred = paeth(a, b, c);
      raw[y * (stride + 1) + 1 + i] = (x - pred) & 255;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = channels === 4 ? 6 : 2;
  const idat = zlib.deflateSync(raw);
  const mid = Math.floor(idat.length / 2);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat.subarray(0, mid)),
    pngChunk("IDAT", idat.subarray(mid)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

await test("9. Декодер PNG: RGB и RGBA, все 5 фильтров строк, несколько IDAT", async () => {
  for (const channels of [3, 4]) {
    const width = 7, height = 6;
    const pixels = new Uint8Array(width * height * channels);
    for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 37 + 11) & 255;
    for (let filter = 0; filter <= 4; filter++) {
      const png = await encodePng(width, height, channels, pixels, () => filter);
      const dec = await BT.decodePng(png);
      assert.equal(dec.width, width);
      assert.equal(dec.height, height);
      assert.equal(dec.channels, channels);
      assert.deepEqual([...dec.data], [...pixels], "фильтр " + filter + ", каналов " + channels);
    }
    const mixed = await encodePng(width, height, channels, pixels, (y) => y % 5);
    const dec = await BT.decodePng(mixed);
    assert.deepEqual([...dec.data], [...pixels], "смешанные фильтры");
  }
  await assert.rejects(() => BT.decodePng(new Uint8Array([1, 2, 3])), /сигнатура/);
});

function elevToRgb(elev) {
  const v = Math.round((elev + 32768) * 256);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

async function terrariumTilePng(elevAtPixel, filter = 0) {
  const pixels = new Uint8Array(256 * 256 * 3);
  for (let y = 0; y < 256; y++) {
    for (let x = 0; x < 256; x++) {
      const [r, g, b] = elevToRgb(elevAtPixel(x, y));
      const i = (y * 256 + x) * 3;
      pixels[i] = r; pixels[i + 1] = g; pixels[i + 2] = b;
    }
  }
  return encodePng(256, 256, 3, pixels, (y) => (filter + y) % 5);
}

function pngResponse(buf, { status = 200 } = {}) {
  return makeStreamResponse([new Uint8Array(buf)], { status });
}

await test("10. Декодирование высот тайла и билинейная передискретизация на сетку запроса", async () => {
  assert.equal(BT.terrariumElevationM(128, 0, 0), 0);
  assert.equal(BT.terrariumElevationM(128, 1, 128), 1.5);
  assert.equal(BT.terrariumElevationM(127, 255, 0), -1);

  const bbox = { latMin: 48.28, latMax: 48.32, lonMin: 37.25, lonMax: 37.28 };
  const req = makeRequest(bbox, 6, 5, 180);
  const plan = BT.planTerrariumTiles(req);
  assert.equal(plan.z, 10);
  const urls = [];
  const tiles = new Map();
  for (const t of plan.tiles) {
    const png = await terrariumTilePng((x, y) => 100 + t.x * 0 + x * 0.5 + y * 0.25 + (t.y - plan.yMin) * 64 + (t.x - plan.xMin) * 16, 1);
    tiles.set(BT.terrariumTileUrl(t.z, t.x, t.y), png);
  }
  const fetchImpl = async (url) => {
    urls.push(String(url));
    const png = tiles.get(String(url));
    if (!png) throw new Error("неожиданный URL " + url);
    return pngResponse(png);
  };
  const crop = await BT.fetchTerrariumDemCrop(req, {
    fetchImpl,
    byteCap: 4e6,
    fetchWithByteCap: (url, init) => BT.fetchWithByteCap
      ? BT.fetchWithByteCap(url, init, { fetchImpl, byteCap: 4e6, layer: "relief" })
      : null,
  });
  assert.deepEqual(urls.sort(), [...tiles.keys()].sort());
  assert.equal(crop.providerId, "terrarium");
  assert.equal(crop.providerVersion, "z10-v1");
  assert.equal(crop.elevations.length, req.cols * req.rows);
  assert.equal(crop.tileCount, plan.tiles.length);

  const sample = (lon, lat) => {
    const n = 2 ** plan.z;
    const gx = ((lon + 180) / 360) * n * 256 - plan.xMin * 256 - 0.5;
    const rlat = lat * Math.PI / 180;
    const gy = ((1 - Math.log(Math.tan(rlat) + 1 / Math.cos(rlat)) / Math.PI) / 2) * n * 256 - plan.yMin * 256 - 0.5;
    const val = (mx, my) => {
      const cx = Math.max(0, Math.min((plan.xMax - plan.xMin + 1) * 256 - 1, mx));
      const cy = Math.max(0, Math.min((plan.yMax - plan.yMin + 1) * 256 - 1, my));
      const tx = plan.xMin + Math.floor(cx / 256);
      const ty = plan.yMin + Math.floor(cy / 256);
      const x = cx % 256, y = cy % 256;
      return 100 + x * 0.5 + y * 0.25 + (ty - plan.yMin) * 64 + (tx - plan.xMin) * 16;
    };
    const x0 = Math.floor(gx), y0 = Math.floor(gy);
    const fx = gx - x0, fy = gy - y0;
    const a = val(x0, y0) + (val(x0 + 1, y0) - val(x0, y0)) * fx;
    const b = val(x0, y0 + 1) + (val(x0 + 1, y0 + 1) - val(x0, y0 + 1)) * fx;
    return a + (b - a) * fy;
  };
  for (let r = 0; r < req.rows; r++) {
    const lat = bbox.latMin + ((bbox.latMax - bbox.latMin) * r) / (req.rows - 1);
    for (let c = 0; c < req.cols; c++) {
      const lon = bbox.lonMin + ((bbox.lonMax - bbox.lonMin) * c) / (req.cols - 1);
      const got = crop.elevations[r * req.cols + c];
      const exp = sample(lon, lat);
      assert.ok(Math.abs(got - exp) < 1e-3, "точка " + r + "," + c + ": " + got + " vs " + exp);
    }
  }
});

await test("11. Загрузка по умолчанию: ключ кэша, подпись, общий лимит байт и отказ тайла", async () => {
  const bbox = { latMin: 48.28, latMax: 48.32, lonMin: 37.25, lonMax: 37.28 };
  const req = makeRequest(bbox, 5, 4, 180);
  const plan = BT.planTerrariumTiles(req);
  assert.ok(plan.tiles.length >= 2);
  const png = await terrariumTilePng(() => 142.25, 2);
  const tileUrls = [];
  const okFetch = async (url, init) => {
    const u = String(url);
    if (u.includes("/terrarium/")) {
      tileUrls.push(u);
      return pngResponse(png);
    }
    assert.equal(init.method, "POST");
    return makeStreamResponse([JSON.stringify(makeOverpassPayload(bbox))]);
  };
  const storage = BT.createMemoryTerrainStorage();
  const loaded = await BT.loadBattleTerrain(req, { fetchImpl: okFetch, storage });
  assert.equal(loaded.relief.source, "online_network");
  assert.equal(loaded.relief.providerId, "terrarium");
  assert.equal(loaded.relief.providerVersion, "z10-v1");
  assert.equal(loaded.relief.cacheKey, "dem|v1|terrarium|z10-v1|48.280000,37.250000,48.320000,37.280000|180");
  assert.match(loaded.relief.labelRu, /^Рельеф: загружен \(≈\d+ м\)$/);
  assert.equal(tileUrls.length, plan.tiles.length);
  assert.ok(loaded.relief.grid.elevations.every((z) => Math.abs(z - 142.25) < 0.11));
  assert.equal(loaded.roads.source, "online_network");

  const againUrls = [];
  const cached = await BT.loadBattleTerrain(req, {
    storage,
    fetchImpl: async (url) => { againUrls.push(String(url)); return okFetch(url, { method: "POST" }); },
  });
  assert.equal(cached.relief.source, "online_cache");
  assert.equal(cached.relief.providerVersion, "z10-v1");
  assert.ok(!againUrls.some((u) => u.includes("/terrarium/")), "кэш рельефа не должен запрашивать тайлы");

  const snap = BT.serializeBattleTerrain(loaded);
  assert.equal(snap.relief.providerId, "terrarium");
  assert.equal(snap.relief.providerVersion, "z10-v1");
  const back = BT.deserializeBattleTerrain(JSON.parse(JSON.stringify(snap)));
  const envA = BT.createBattleTerrainEnv(loaded);
  const envB = BT.createBattleTerrainEnv(back);
  assert.equal(envB.elevationAt({ lat: 48.30, lon: 37.265 }), envA.elevationAt({ lat: 48.30, lon: 37.265 }));

  // Общий лимит: каждый тайл меньше лимита, сумма — больше.
  const one = png.byteLength;
  assert.ok(one * plan.tiles.length > one + 10);
  let aborted = 0;
  const capFetch = async (url, init) => {
    if (String(url).includes("/terrarium/")) {
      init.signal.addEventListener("abort", () => { aborted++; });
      return pngResponse(png);
    }
    return makeStreamResponse([JSON.stringify(makeOverpassPayload(bbox))]);
  };
  const capped = await BT.loadBattleTerrain(req, {
    fetchImpl: capFetch,
    storage: BT.createMemoryTerrainStorage(),
    byteCap: { dem: one + 10, roads: 4e6 },
  });
  assert.equal(capped.relief.source, "local_terrain_dem");
  assert.equal(capped.relief.fallbackReason, "byte_cap_exceeded");
  assert.ok(aborted >= 1, "превышение общего лимита должно оборвать поток тайла");
  assert.equal(capped.roads.source, "online_network");

  let tileNo = 0;
  const failFetch = async (url) => {
    if (String(url).includes("/terrarium/")) {
      tileNo++;
      if (tileNo === 2) return pngResponse(png, { status: 404 });
      return pngResponse(png);
    }
    return makeStreamResponse([JSON.stringify(makeOverpassPayload(bbox))]);
  };
  const failed = await BT.loadBattleTerrain(req, { fetchImpl: failFetch, storage: BT.createMemoryTerrainStorage() });
  assert.equal(failed.relief.source, "local_terrain_dem");
  assert.equal(failed.relief.fallbackReason, "network_error");
  assert.equal(failed.roads.source, "online_network");

  BT.setDemCropFetcher(async (r) => ({ ...makeSyntheticDem(r.bbox, r.cols, r.rows), providerId: "proxy", providerVersion: "1" }), { providerId: "proxy", providerVersion: "1" });
  try {
    const custom = await BT.loadBattleTerrain(req, { storage: BT.createMemoryTerrainStorage(), fetchImpl: okFetch });
    assert.equal(custom.relief.providerId, "proxy");
  } finally {
    BT.setDemCropFetcher(null);
  }
  assert.equal(BT.getDemCropFetcherInfo().providerId, "terrarium");
});

assert.equal(globalNetworkCalls, 0, "globalThis.fetch ни разу не вызывался");
console.log(`\nИтого: ${passed}/${passed + failed}`);
if (failed > 0) process.exit(1);
