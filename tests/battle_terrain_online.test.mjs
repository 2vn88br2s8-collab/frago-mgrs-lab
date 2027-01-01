import { Buffer } from "node:buffer";
// Офлайн-тесты онлайн-загрузки рельефа и дорожной сети района боя (мокированный fetchImpl).
import assert from "node:assert/strict";

let globalNetworkCalls = 0;
globalThis.fetch = async () => {
  globalNetworkCalls++;
  throw new Error("Несанкционированный сетевой вызов через globalThis.fetch в офлайн-тесте");
};

// Поддельные хранилища браузера: любое обращение фиксируется.
const storageAccess = [];
function installStorageSpy(name, value) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    get() {
      storageAccess.push(name + ":get-global");
      return value;
    },
  });
}
function spyMethods(name, methods) {
  const obj = { length: 0 };
  for (const m of methods) {
    obj[m] = (...args) => {
      storageAccess.push(name + "." + m);
      return null;
    };
  }
  return obj;
}
installStorageSpy("localStorage", spyMethods("localStorage", ["setItem", "getItem", "removeItem", "clear", "key"]));
installStorageSpy("sessionStorage", spyMethods("sessionStorage", ["setItem", "getItem", "removeItem", "clear", "key"]));
installStorageSpy("indexedDB", spyMethods("indexedDB", ["open", "deleteDatabase", "databases"]));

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
    const allowedBoxes = decoded.includes("landuse") ? [req.bbox] : BT.splitBboxTiles(req.bbox, 2);
    const allowed = allowedBoxes.map((b) => "(" + [b.latMin, b.lonMin, b.latMax, b.lonMax].map((v) => v.toFixed(6)).join(",") + ")");
    const requested = decoded.match(/\([0-9.\-]+,[0-9.\-]+,[0-9.\-]+,[0-9.\-]+\)/g) || [];
    assert.ok(requested.length > 0 && requested.every((b) => allowed.includes(b)), "bbox должен передаваться в Overpass");
    assert.ok(!decoded.includes("footway"), "не должно быть пешеходных классов");
    return makeStreamResponse([JSON.stringify(makeOverpassPayload(req.bbox))]);
  };


  const loaded = await BT.loadBattleTerrain(req, {
    fetchImpl: mockFetch,

    demEndpoint: "https://dem.mock/crop",
    demProviderId: "fabdem",
    demProviderVersion: "1.2",
  });

  assert.equal(calls.length, 8, "1 запрос рельефа + 4 POST участков дорог + растр покрова + полигоны областей (запасной источник) + растр почв");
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


  const loaded = await BT.loadBattleTerrain(req, {
    fetchImpl: mockFetch,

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

      demEndpoint: "https://dem.mock/crop",
      byteCap: { dem: 500, roads: 1024 },
      throwOnByteCap: true,
    }),
    (err) => err instanceof BT.ByteCapExceededError && err.code === "BYTE_CAP_EXCEEDED",
  );
});

await test("3. Загрузка и восстановление ничего не записывают в хранилища браузера", async () => {
  const req = makeRequest(BBOX_MAIN, 9, 7, 180);
  let netCalls = 0;
  const mockFetch = async (url) => {
    netCalls++;
    if (String(url).startsWith("https://dem.mock/crop")) {
      const dem = makeSyntheticDem(BBOX_MAIN, req.cols, req.rows);
      return makeStreamResponse([JSON.stringify({ ...dem, providerId: "copernicus_glo30", providerVersion: "2023" })]);
    }
    return makeStreamResponse([JSON.stringify(makeOverpassPayload(BBOX_MAIN))]);
  };
  const before = storageAccess.length;
  const first = await BT.loadBattleTerrain(req, { fetchImpl: mockFetch, demEndpoint: "https://dem.mock/crop" });
  const saved = BT.serializeBattleTerrainRequest(first);
  const second = await BT.loadBattleTerrain(req, { fetchImpl: mockFetch, demEndpoint: "https://dem.mock/crop" });
  const restored = await BT.restoreBattleTerrain(saved, { fetchImpl: mockFetch });
  BT.createBattleTerrainEnv(restored.loaded).elevationAt({ lat: 48.22, lon: 37.33 });
  assert.equal(netCalls, 24, "каждая загрузка и каждое восстановление заново запрашивают все слои (рельеф, дороги, покров, области, почвы)");
  assert.equal(first.relief.source, "online_network");
  assert.equal(second.relief.source, "online_network");
  assert.equal(restored.loaded.roads.source, "online_network");
  // Мок не отдаёт растр почв: одинаковый локальный откат при сохранении и восстановлении не считается изменением.
  assert.deepEqual(restored.mismatch, {});
  assert.equal(restored.warningRu, null);
  assert.deepEqual(storageAccess.slice(before), [], "хранилище браузера не должно открываться или записываться");
});

await test("4. Офлайн-откат по слоям на локальные данные, русские подписи без чужих брендов", async () => {
  const req = makeRequest(BBOX_MAIN, 5, 5, 180);
  let called = 0;
  const failFetch = async () => { called++; throw new Error("сеть недоступна"); };

  // offline: true -> откат обоих слоёв

  const off = await BT.loadBattleTerrain(req, { offline: true, fetchImpl: failFetch });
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

    fetchImpl: async () => makeStreamResponse([JSON.stringify(makeOverpassPayload(BBOX_MAIN))]),
  });
  // Загрузчик рельефа по умолчанию теперь запрашивает тайлы; ответ не PNG приводит к откату слоя.
  assert.equal(partial.relief.source, "local_terrain_dem");
  assert.equal(partial.relief.fallbackReason, "network_error");
  assert.equal(partial.roads.source, "online_network");
  assert.ok(partial.roads.roadSegments.length >= 2);
});

await test("5. Восстановление по параметрам запроса и детерминизм (бит-в-бит)", async () => {
  const req = makeRequest(BBOX_MAIN, 9, 7, 180);
  BT.setDemCropFetcher(async (r) => ({
    ...makeSyntheticDem(r.bbox, r.cols, r.rows),
    providerId: "fabdem",
    providerVersion: "1.2",
  }), { providerId: "fabdem", providerVersion: "1.2" });

  try {
    const loaded = await BT.loadBattleTerrain(req, {

      fetchImpl: async () => makeStreamResponse([JSON.stringify(makeOverpassPayload(BBOX_MAIN))]),
    });

    const savedRequest = BT.serializeBattleTerrainRequest(loaded);
    const json = JSON.stringify(savedRequest);
    const restored = await BT.restoreBattleTerrain(JSON.parse(json), {
      fetchImpl: async () => makeStreamResponse([JSON.stringify(makeOverpassPayload(BBOX_MAIN))]),
    });
    // Мок отдаёт JSON вместо растра почв: одинаковый локальный откат при загрузке и восстановлении не считается расхождением.
    assert.deepEqual(restored.mismatch, {});
    assert.deepEqual(restored.fallback, { soil: true });
    assert.equal(restored.warningRu, null);
    const reloaded = restored.loaded;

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

await test("11. Загрузка по умолчанию: провайдер, подпись, общий лимит байт и отказ тайла", async () => {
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

  const loaded = await BT.loadBattleTerrain(req, { fetchImpl: okFetch });
  assert.equal(loaded.relief.source, "online_network");
  assert.equal(loaded.relief.providerId, "terrarium");
  assert.equal(loaded.relief.providerVersion, "z10-v1");
  assert.equal(loaded.request.zoom, 10);
  assert.match(loaded.relief.labelRu, /^Рельеф: загружен \(≈\d+ м\)$/);
  assert.equal(tileUrls.length, plan.tiles.length);
  assert.ok(loaded.relief.grid.elevations.every((z) => Math.abs(z - 142.25) < 0.11));
  assert.equal(loaded.roads.source, "online_network");

  const againUrls = [];
  const again = await BT.loadBattleTerrain(req, {
    fetchImpl: async (url) => { againUrls.push(String(url)); return okFetch(url, { method: "POST" }); },
  });
  assert.equal(again.relief.source, "online_network");
  assert.equal(again.relief.providerVersion, "z10-v1");
  assert.equal(againUrls.filter((u) => u.includes("/terrarium/")).length, plan.tiles.length, "новый бой заново загружает тайлы");

  const savedRequest = BT.serializeBattleTerrainRequest(loaded);
  assert.deepEqual(savedRequest.provider, { id: "terrarium", version: "z10-v1" });
  assert.equal(savedRequest.zoom, 10);
  const back = (await BT.restoreBattleTerrain(JSON.parse(JSON.stringify(savedRequest)), { fetchImpl: okFetch })).loaded;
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
  const failed = await BT.loadBattleTerrain(req, { fetchImpl: failFetch });
  assert.equal(failed.relief.source, "local_terrain_dem");
  assert.equal(failed.relief.fallbackReason, "network_error");
  assert.equal(failed.roads.source, "online_network");

  BT.setDemCropFetcher(async (r) => ({ ...makeSyntheticDem(r.bbox, r.cols, r.rows), providerId: "proxy", providerVersion: "1" }), { providerId: "proxy", providerVersion: "1" });
  try {
    const custom = await BT.loadBattleTerrain(req, { fetchImpl: okFetch });
    assert.equal(custom.relief.providerId, "proxy");
  } finally {
    BT.setDemCropFetcher(null);
  }
  assert.equal(BT.getDemCropFetcherInfo().providerId, "terrarium");
});

await test("12. Сериализуется только запрос: без сетки высот и точек дорог; повтор загружает те же URL и тело", async () => {
  const bbox = { latMin: 48.28, latMax: 48.32, lonMin: 37.25, lonMax: 37.28 };
  const req = makeRequest(bbox, 12, 10, 180);
  const png1 = await terrariumTilePng((x, y) => 120 + x * 0.25 + y * 0.125);
  const png2 = await terrariumTilePng((x, y) => 150 + x * 0.25 + y * 0.125);
  const overpass = "https://roads.mock/interpreter";
  const record = (calls, change = {}) => async (url, init = {}) => {
    calls.push({
      url: String(url),
      method: init.method || "GET",
      body: init.body ?? null,
      headers: init.headers ? { ...init.headers } : null,
      cache: init.cache,
    });
    if (String(url).includes("/terrarium/")) {
      if (change.failRelief) return pngResponse(png1, { status: 500 });
      return pngResponse(change.relief ? png2 : png1);
    }
    const roads = makeOverpassPayload(bbox);
    if (change.roads) {
      roads.elements[0].geometry = roads.elements[0].geometry.map((p) => ({ lat: p.lat + 0.001, lon: p.lon }));
    }
    return makeStreamResponse([JSON.stringify(roads)]);
  };

  const firstCalls = [];
  const loaded = await BT.loadBattleTerrain(req, { fetchImpl: record(firstCalls), overpassUrl: overpass });
  const saved = BT.serializeBattleTerrainRequest(loaded);
  const json = JSON.stringify(saved);
  assert.ok(Buffer.byteLength(json) < 1500, "сохранённый запрос должен быть небольшим: " + Buffer.byteLength(json));
  assert.deepEqual(saved, BT.serializeBattleTerrainRequest(loaded), "контрольные суммы детерминированы");
  assert.equal(saved.version, BT.BATTLE_TERRAIN_CONTRACT_VERSION);
  assert.deepEqual(saved.bbox, bbox);
  assert.equal(saved.resolutionM, req.resolutionM);
  assert.equal(saved.cols, req.cols);
  assert.equal(saved.rows, req.rows);
  assert.deepEqual(saved.provider, { id: "terrarium", version: "z10-v1" });
  assert.equal(saved.zoom, 10);
  assert.deepEqual(saved.roads, { classes: req.roads.highways, tags: req.roads.tags });
  assert.deepEqual(saved.sources, { relief: "online_network", roads: "online_network", areas: "online_network", soil: "local_theater_soil" });
  assert.match(saved.reliefHash, /^fnv1a-[0-9a-f]{16}$/);
  assert.match(saved.roadsHash, /^fnv1a-[0-9a-f]{16}$/);

  const forbiddenKeys = new Set(["grid", "elevations", "elevationsInt16B64", "points", "geometry", "roadSegments", "compactRoads", "tiles"]);
  const walk = (v, path) => {
    if (!v || typeof v !== "object") return;
    if (Array.isArray(v)) {
      assert.ok(["$.roads.classes", "$.roads.tags"].includes(path) || path.startsWith("$.areas.fallbackClasses."), "лишний массив в сохранённом запросе: " + path);
      assert.ok(v.every((x) => typeof x === "string"));
      return;
    }
    for (const [k, child] of Object.entries(v)) {
      assert.ok(!forbiddenKeys.has(k), "данные местности в сохранённом запросе: " + path + "." + k);
      walk(child, path + "." + k);
    }
  };
  walk(saved, "$");

  const restoreCalls = [];
  const restored = await BT.restoreBattleTerrain(JSON.parse(json), { fetchImpl: record(restoreCalls) });
  assert.ok(firstCalls.some((c) => c.url === overpass && c.method === "POST" && typeof c.body === "string"));
  assert.equal(firstCalls.filter((c) => c.url.includes("/terrarium/10/")).length, BT.planTerrariumTiles(req).tiles.length);
  assert.deepEqual(restoreCalls, firstCalls, "восстановление должно повторить URL, метод, заголовки и тело");
  assert.ok(restoreCalls.every((c) => c.cache === "no-store"));
  // Мок отдаёт PNG/JSON вместо растра почв: одинаковый локальный откат не вызывает предупреждение об изменении.
  assert.deepEqual(restored.mismatch, {});
  assert.deepEqual(restored.fallback, { soil: true });
  assert.equal(restored.warningRu, null);
  assert.equal(restored.fallbackLabelRu, BT.BATTLE_TERRAIN_FALLBACK_LABEL_RU);
  assert.deepEqual([...restored.loaded.relief.grid.elevations], [...loaded.relief.grid.elevations]);
  assert.deepEqual(restored.loaded.roads.roadSegments, loaded.roads.roadSegments);

  const reliefChanged = await BT.restoreBattleTerrain(saved, { fetchImpl: record([], { relief: true }) });
  assert.deepEqual(reliefChanged.mismatch, { relief: true });
  assert.deepEqual(reliefChanged.fallback, { soil: true });
  assert.equal(reliefChanged.warningRu, "Рельеф/дороги изменились с момента сохранения — результат повтора может отличаться");

  const roadsChanged = await BT.restoreBattleTerrain(saved, { fetchImpl: record([], { roads: true }) });
  assert.deepEqual(roadsChanged.mismatch, { roads: true });
  assert.deepEqual(roadsChanged.fallback, { soil: true });
  assert.equal(roadsChanged.warningRu, BT.BATTLE_TERRAIN_CHANGED_WARNING_RU);

  let offlineCalls = 0;
  const offline = await BT.restoreBattleTerrain(saved, {
    offline: true,
    fetchImpl: async () => { offlineCalls++; throw new Error("офлайн"); },
  });
  assert.equal(offlineCalls, 0);
  assert.equal(offline.loaded.relief.source, "local_terrain_dem");
  assert.equal(offline.loaded.roads.source, "empty_roads");
  assert.deepEqual(offline.loaded.roads.roadSegments, []);
  assert.deepEqual(offline.fallback, { relief: true, roads: true, areas: true, soil: true });
  assert.deepEqual(offline.mismatch, { relief: true, roads: true, areas: true, surfaces: true });
  assert.equal(offline.warningRu, BT.BATTLE_TERRAIN_CHANGED_WARNING_RU);
  assert.equal(offline.fallbackLabelRu, TP.BATTLE_TERRAIN_FALLBACK_LABEL_RU);
  assert.equal(TP.restoreBattleTerrain, BT.restoreBattleTerrain);
  assert.equal(TP.serializeBattleTerrainRequest, BT.serializeBattleTerrainRequest);

  const tileFailed = await BT.restoreBattleTerrain(saved, { fetchImpl: record([], { failRelief: true }) });
  assert.deepEqual(tileFailed.fallback, { relief: true, soil: true });
  assert.deepEqual(tileFailed.mismatch, { relief: true });
  assert.equal(tileFailed.loaded.roads.source, "online_network");

  const offlineSaved = BT.serializeBattleTerrainRequest(offline.loaded);
  assert.deepEqual(offlineSaved.sources, { relief: "local_terrain_dem", roads: "empty_roads", areas: "empty_areas", soil: "local_theater_soil" });
  assert.deepEqual(offlineSaved.provider, { id: "terrarium", version: "z10-v1" });
  const onlineAgainCalls = [];
  await BT.restoreBattleTerrain(offlineSaved, { fetchImpl: record(onlineAgainCalls) });
  assert.deepEqual(onlineAgainCalls, firstCalls, "после офлайна повтор использует исходные параметры запроса");
});

await test("13. Удалены прежние функции хранения и подписи кэша", () => {
  const removed = [
    "createMemoryTerrainStorage", "buildDemCacheKey", "buildRoadsCacheKey", "hashRoadFilter",
    "serializeBattleTerrain", "deserializeBattleTerrain", "BATTLE_TERRAIN_COMPACT_FORMAT",
  ];
  for (const name of removed) {
    assert.equal(name in BT, false, name);
    assert.equal(name in TP, false, name);
  }
  const labels = JSON.stringify(BT.BATTLE_TERRAIN_LABELS_RU);
  assert.ok(!labels.includes("кэш"));
  assert.ok(!labels.includes("сохранён"));
  for (const label of [BT.BATTLE_TERRAIN_CHANGED_WARNING_RU, BT.BATTLE_TERRAIN_FALLBACK_LABEL_RU]) {
    assert.ok(!/(fabdem|copernicus|overpass|openstreetmap|osm|mapbox|google|aws|s3|meteo|terrarium)/i.test(label));
  }
});

assert.deepEqual(storageAccess, [], 'browser storage unused');
assert.equal(globalNetworkCalls, 0, "globalThis.fetch ни разу не вызывался");
await test("14. Восстановление отката почв/областей: одинаковый откат без предупреждения, онлайн↔откат и смена хэша — mismatch", async () => {
  const req = makeRequest(BBOX_MAIN, 5, 5, 180);
  const demFetcher = async (r) => ({ bbox: r.bbox, cols: r.cols, rows: r.rows, resolutionM: r.resolutionM, elevations: new Array(r.cols * r.rows).fill(120) });
  const roadFetcher = async () => ({ payload: makeOverpassPayload(BBOX_MAIN), bytesFetched: 120 });
  const failSoil = async () => { throw new Error("soil unavailable"); };
  const failAreas = async () => { throw new Error("areas unavailable"); };
  const okSoil = (val) => async () => ({ cols: 4, rows: 4, values: new Array(16).fill(val) });
  const okLC = (val) => async () => ({ cols: 4, rows: 4, values: new Array(16).fill(val) });

  // 1) Сохранено с локальным откатом почв и областей → восстановлено с тем же откатом: без mismatch/warningRu.
  const loadedFb = await BT.loadBattleTerrain(req, {
    demCropFetcher: demFetcher, roadAreaFetcher: roadFetcher,
    landCoverFetcher: failAreas, areaFetcher: failAreas, soilFetcher: failSoil,
  });
  assert.equal(loadedFb.soil.source, "local_theater_soil");
  assert.equal(loadedFb.areas.fallback, true);
  const savedFb = BT.serializeBattleTerrainRequest(loadedFb);
  const restFb = await BT.restoreBattleTerrain(savedFb, {
    demCropFetcher: demFetcher, roadAreaFetcher: roadFetcher,
    landCoverFetcher: failAreas, areaFetcher: failAreas, soilFetcher: failSoil,
  });
  assert.deepEqual(restFb.mismatch, {});
  assert.equal(restFb.warningRu, null);
  assert.equal(restFb.fallback.soil, true);
  assert.equal(restFb.fallback.areas, true);
  assert.equal(restFb.fallbackLabelRu, BT.BATTLE_TERRAIN_FALLBACK_LABEL_RU);

  // 2) Сохранено онлайн → восстановлено с откатом: mismatch и warningRu обязательны.
  const loadedOn = await BT.loadBattleTerrain(req, {
    demCropFetcher: demFetcher, roadAreaFetcher: roadFetcher,
    landCoverFetcher: okLC(13), soilFetcher: okSoil(1),
  });
  assert.equal(loadedOn.soil.source, "online_network");
  assert.equal(loadedOn.areas.source, "online_network");
  const savedOn = BT.serializeBattleTerrainRequest(loadedOn);
  const restOnToFb = await BT.restoreBattleTerrain(savedOn, {
    demCropFetcher: demFetcher, roadAreaFetcher: roadFetcher,
    landCoverFetcher: failAreas, areaFetcher: failAreas, soilFetcher: failSoil,
  });
  assert.equal(restOnToFb.mismatch.soil, true);
  assert.equal(restOnToFb.mismatch.areas, true);
  assert.equal(restOnToFb.warningRu, BT.BATTLE_TERRAIN_CHANGED_WARNING_RU);

  // 3) Сохранено онлайн → восстановлено онлайн с другим хэшем: mismatch и warningRu обязательны.
  const restOnDiff = await BT.restoreBattleTerrain(savedOn, {
    demCropFetcher: demFetcher, roadAreaFetcher: roadFetcher,
    landCoverFetcher: okLC(3), soilFetcher: okSoil(7),
  });
  assert.equal(restOnDiff.mismatch.soil, true);
  assert.equal(restOnDiff.mismatch.areas, true);
  assert.equal(restOnDiff.warningRu, BT.BATTLE_TERRAIN_CHANGED_WARNING_RU);

  // 4) Сохранено с откатом → восстановлено онлайн: mismatch и warningRu обязательны.
  const restFbToOn = await BT.restoreBattleTerrain(savedFb, {
    demCropFetcher: demFetcher, roadAreaFetcher: roadFetcher,
    landCoverFetcher: okLC(13), soilFetcher: okSoil(1),
  });
  assert.equal(restFbToOn.mismatch.soil, true);
  assert.equal(restFbToOn.mismatch.areas, true);
  assert.equal(restFbToOn.warningRu, BT.BATTLE_TERRAIN_CHANGED_WARNING_RU);
});

console.log(`\nИтого: ${passed}/${passed + failed}`);
if (failed > 0) process.exit(1);
