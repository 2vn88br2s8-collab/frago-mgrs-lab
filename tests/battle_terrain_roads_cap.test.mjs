// Офлайн-тесты полной загрузки дорог участками: классы техники, деление участка сверх лимита запроса,
// общий лимит, сетевой отказ участка и повтор, удаление повторов, детерминизм сохранения.
import assert from "node:assert/strict";

let globalNetworkCalls = 0;
globalThis.fetch = async () => { globalNetworkCalls++; throw new Error("Несанкционированный сетевой вызов"); };

const BT = await import("../src/battle_terrain_online.js");

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log("PASS ", name); }
  catch (e) { failed++; console.error("FAIL ", name, e && e.stack ? e.stack : e); }
}

const BBOX = { latMin: 48.480000, latMax: 48.700000, lonMin: 37.600000, lonMax: 38.100000 };

function makeRequest() {
  return {
    bbox: { ...BBOX },
    resolutionM: 180,
    cols: 5,
    rows: 5,
    sampleCount: 25,
    roads: {
      bbox: { ...BBOX },
      highways: ["motorway", "motorway_link", "trunk", "trunk_link", "primary", "primary_link", "secondary", "secondary_link", "tertiary", "tertiary_link", "unclassified", "residential", "living_street", "service", "track", "footway", "path"],
      tags: ["highway", "surface", "bridge", "lanes"],
    },
  };
}

function makeStreamResponse(text, { status = 200, headers = {} } = {}) {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(text);
  let sent = false;
  const body = new ReadableStream({
    pull(controller) {
      if (sent) { controller.close(); return; }
      sent = true;
      controller.enqueue(bytes);
    },
  });
  const hdrMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => hdrMap.get(String(k).toLowerCase()) ?? null },
    body,
    async arrayBuffer() { return bytes.buffer; },
    async text() { return text; },
  };
}

function demResponse(req) {
  const elevations = new Array(req.cols * req.rows).fill(150);
  return makeStreamResponse(JSON.stringify({ bbox: req.bbox, cols: req.cols, rows: req.rows, elevations, providerId: "fabdem", providerVersion: "1.2" }));
}

function way(id, highway, lat, lon) {
  return {
    type: "way",
    id,
    tags: { highway, surface: "asphalt" },
    geometry: [{ lat, lon }, { lat: lat + 0.002, lon: lon + 0.002 }],
  };
}

function queryOf(init) {
  return decodeURIComponent(String(init.body || "").replace(/^data=/, ""));
}

function bboxOfQuery(q) {
  const m = q.match(/\(([0-9.\-]+),([0-9.\-]+),([0-9.\-]+),([0-9.\-]+)\)/);
  if (!m) return null;
  return { latMin: Number(m[1]), lonMin: Number(m[2]), latMax: Number(m[3]), lonMax: Number(m[4]) };
}

function span(b) {
  return { lat: b.latMax - b.latMin, lon: b.lonMax - b.lonMin };
}

const demOpts = { demEndpoint: "https://dem.mock/crop", demProviderId: "fabdem", demProviderVersion: "1.2" };
const looseCaps = { dem: 1e6, landcover: 10, areas: 10, soil: 10 };

await test("1. Запрос дорог содержит только классы для техники и геометрию", async () => {
  const q = BT.buildOverpassRoadQuery(makeRequest());
  assert.ok(q.includes("out geom qt;"));
  for (const h of ["motorway", "motorway_link", "trunk_link", "primary_link", "secondary_link", "tertiary_link", "unclassified", "residential", "track", "service"]) {
    assert.ok(q.includes(h), "ожидался класс " + h);
  }
  for (const h of ["living_street", "footway", "path"]) {
    assert.ok(!q.includes(h), "класс " + h + " не должен запрашиваться");
  }
  assert.ok(!q.includes("landuse") && !q.includes("relation"), "полигоны областей не входят в запрос дорог");
  assert.equal(BT.DEFAULT_ROADS_TOTAL_BYTE_CAP, 20 * 1024 * 1024);
  assert.ok(BT.DEFAULT_ROADS_REQUEST_BYTE_CAP < BT.DEFAULT_ROADS_TOTAL_BYTE_CAP);
});

await test("2. Все участки 2×2 загружаются, дороги собираются целиком", async () => {
  const req = makeRequest();
  const boxes = [];
  const mockFetch = async (url, init) => {
    if (String(url).startsWith("https://dem.mock/crop")) return demResponse(req);
    if (init.method !== "POST" || queryOf(init).includes("landuse")) return makeStreamResponse(JSON.stringify({ elements: [] }));
    const b = bboxOfQuery(queryOf(init));
    boxes.push(b);
    const id = Math.round(b.latMin * 1e5) + Math.round(b.lonMin * 1e3);
    return makeStreamResponse(JSON.stringify({ elements: [way(id, "residential", (b.latMin + b.latMax) / 2, (b.lonMin + b.lonMax) / 2)] }));
  };
  const loaded = await BT.loadBattleTerrain(req, { fetchImpl: mockFetch, ...demOpts, byteCap: { ...looseCaps } });
  assert.equal(boxes.length, 4, "дороги запрашиваются четырьмя участками");
  assert.equal(loaded.roads.source, "online_network");
  assert.equal(loaded.roads.partial, false);
  assert.equal(loaded.roads.tilesKept, 4);
  assert.equal(loaded.roads.tilesTotal, 4);
  assert.equal(loaded.roads.roadSegments.length, 4);
  assert.equal(loaded.roads.labelRu, "дорожная сеть (онлайн)");
  const lats = new Set(boxes.map((b) => b.latMin.toFixed(3)));
  const lons = new Set(boxes.map((b) => b.lonMin.toFixed(3)));
  assert.equal(lats.size, 2);
  assert.equal(lons.size, 2);
});

await test("3. Участок сверх лимита одного запроса делится дальше, а не отбрасывается", async () => {
  const req = makeRequest();
  const boxes = [];
  const mockFetch = async (url, init) => {
    if (String(url).startsWith("https://dem.mock/crop")) return demResponse(req);
    if (init.method !== "POST" || queryOf(init).includes("landuse")) return makeStreamResponse(JSON.stringify({ elements: [] }));
    const b = bboxOfQuery(queryOf(init));
    boxes.push(b);
    const s = span(b);
    const halfLat = (BBOX.latMax - BBOX.latMin) / 2;
    const northEastHalf = Math.abs(s.lat - halfLat) < 1e-4 && b.latMin > BBOX.latMin + 0.05 && b.lonMin > BBOX.lonMin + 0.1;
    if (northEastHalf) return makeStreamResponse("{}", { headers: { "Content-Length": "9000000" } });
    const id = Math.round(b.latMin * 1e5) * 10 + Math.round(b.lonMin * 1e3);
    return makeStreamResponse(JSON.stringify({ elements: [way(id, "track", b.latMin + 0.001, b.lonMin + 0.001)] }));
  };
  const loaded = await BT.loadBattleTerrain(req, { fetchImpl: mockFetch, ...demOpts, byteCap: { ...looseCaps } });
  assert.equal(loaded.roads.source, "online_network");
  assert.equal(loaded.roads.partial, false, "деление не делает покрытие частичным");
  // 3 участка 2×2 + 4 дочерних участка северо-восточного
  assert.equal(loaded.roads.roadSegments.length, 7);
  assert.equal(loaded.roads.tilesKept, 7);
  assert.equal(loaded.roads.tilesTotal, 7);
  assert.ok(boxes.some((b) => span(b).lat < (BBOX.latMax - BBOX.latMin) / 3), "должен быть запрос дочернего участка");
});

await test("4. Повторы путей между участками удаляются по id", async () => {
  const req = makeRequest();
  const shared = way(777, "primary", 48.55, 37.8);
  const mockFetch = async (url, init) => {
    if (String(url).startsWith("https://dem.mock/crop")) return demResponse(req);
    if (init.method !== "POST" || queryOf(init).includes("landuse")) return makeStreamResponse(JSON.stringify({ elements: [] }));
    const b = bboxOfQuery(queryOf(init));
    const localId = 100000 + Math.round(b.latMin * 1e4) + Math.round(b.lonMin * 1e3);
    return makeStreamResponse(JSON.stringify({ elements: [shared, way(localId, "track", (b.latMin + b.latMax) / 2, (b.lonMin + b.lonMax) / 2)] }));
  };
  const loaded = await BT.loadBattleTerrain(req, { fetchImpl: mockFetch, ...demOpts, byteCap: { ...looseCaps } });
  assert.equal(loaded.roads.roadSegments.filter((s) => s.highway === "primary").length, 1);
  assert.equal(loaded.roads.roadSegments.length, 5);
});

await test("5. Сетевой отказ одного участка: один повтор, затем частичная подпись; отказ всех участков — без дорог", async () => {
  const req = makeRequest();
  let neCalls = 0;
  const mockFetch = async (url, init) => {
    if (String(url).startsWith("https://dem.mock/crop")) return demResponse(req);
    if (init.method !== "POST" || queryOf(init).includes("landuse")) return makeStreamResponse(JSON.stringify({ elements: [] }));
    const b = bboxOfQuery(queryOf(init));
    if (b.latMin > BBOX.latMin + 0.05 && b.lonMin > BBOX.lonMin + 0.1) {
      neCalls++;
      return makeStreamResponse("ошибка", { status: 504 });
    }
    const id = Math.round(b.latMin * 1e5) + Math.round(b.lonMin * 1e3);
    return makeStreamResponse(JSON.stringify({ elements: [way(id, "service", (b.latMin + b.latMax) / 2, (b.lonMin + b.lonMax) / 2)] }));
  };
  const loaded = await BT.loadBattleTerrain(req, { fetchImpl: mockFetch, ...demOpts, byteCap: { ...looseCaps } });
  assert.equal(neCalls, 2, "отказавший участок повторяется один раз");
  assert.equal(loaded.roads.source, "online_network");
  assert.equal(loaded.roads.partial, true);
  assert.equal(loaded.roads.tilesKept, 3);
  assert.equal(loaded.roads.tilesTotal, 4);
  assert.equal(loaded.roads.labelRu, "дорожная сеть (онлайн, частично: 3 из 4 участков)");
  assert.equal(loaded.roads.roadSegments.length, 3);

  const allFail = async (url) => {
    if (String(url).startsWith("https://dem.mock/crop")) return demResponse(req);
    return makeStreamResponse("ошибка", { status: 503 });
  };
  const empty = await BT.loadBattleTerrain(req, { fetchImpl: allFail, ...demOpts, byteCap: { ...looseCaps } });
  assert.equal(empty.roads.source, "empty_roads");
  assert.equal(empty.roads.fallbackReason, "network_error");
});

await test("6. Общий лимит 20 МБ: превышение откатывает дороги", async () => {
  const req = makeRequest();
  const big = "x".repeat(6 * 1024 * 1024);
  const mockFetch = async (url, init) => {
    if (String(url).startsWith("https://dem.mock/crop")) return demResponse(req);
    if (init.method !== "POST" || queryOf(init).includes("landuse")) return makeStreamResponse(JSON.stringify({ elements: [] }));
    const b = bboxOfQuery(queryOf(init));
    const id = Math.round(b.latMin * 1e5) + Math.round(b.lonMin * 1e3);
    const payload = JSON.stringify({ elements: [way(id, "residential", (b.latMin + b.latMax) / 2, (b.lonMin + b.lonMax) / 2)] });
    return makeStreamResponse(payload + " ".repeat(0) + "");
  };
  // Каждый участок около 6 МБ за счёт объявленной длины не подходит: используем поток из большого тела.
  const hugeFetch = async (url, init) => {
    if (String(url).startsWith("https://dem.mock/crop")) return demResponse(req);
    if (init.method !== "POST" || queryOf(init).includes("landuse")) return makeStreamResponse(JSON.stringify({ elements: [] }));
    const b = bboxOfQuery(queryOf(init));
    const id = Math.round(b.latMin * 1e5) + Math.round(b.lonMin * 1e3);
    const payload = JSON.stringify({ elements: [way(id, "residential", (b.latMin + b.latMax) / 2, (b.lonMin + b.lonMax) / 2)] });
    return makeStreamResponse(payload.slice(0, -1) + ",\"pad\":\"" + big + "\"}");
  };
  void mockFetch;
  const loaded = await BT.loadBattleTerrain(req, { fetchImpl: hugeFetch, ...demOpts, byteCap: { ...looseCaps } });
  assert.equal(loaded.roads.source, "empty_roads");
  assert.equal(loaded.roads.fallbackReason, "byte_cap_exceeded");
});

await test("7. Сохранение и восстановление детерминированы и не содержат геометрию дорог", async () => {
  const req = makeRequest();
  const shared = way(42, "secondary", 48.56, 37.82);
  const queries = [];
  const mockFetch = async (url, init) => {
    if (String(url).startsWith("https://dem.mock/crop")) return demResponse(req);
    if (init.method !== "POST" || queryOf(init).includes("landuse")) return makeStreamResponse(JSON.stringify({ elements: [] }));
    const q = queryOf(init);
    queries.push(q);
    const b = bboxOfQuery(q);
    return makeStreamResponse(JSON.stringify({ elements: [shared, way(Math.round((b.latMin + b.lonMin) * 1e6), "service", b.latMin + 0.01, b.lonMin + 0.01)] }));
  };
  const opts = { fetchImpl: mockFetch, ...demOpts, byteCap: { ...looseCaps } };
  const loaded = await BT.loadBattleTerrain(req, opts);
  const saved = BT.serializeBattleTerrainRequest(loaded);
  const text = JSON.stringify(saved);
  assert.ok(!text.includes("geometry") && !text.includes("roadSegments") && !text.includes("\"points\""));
  const before = queries.length;
  const restored = await BT.restoreBattleTerrain(saved, opts);
  assert.deepEqual(queries.slice(before), queries.slice(0, before), "восстановление повторяет те же участки");
  assert.equal(BT.serializeBattleTerrainRequest(restored.loaded).roadsHash, saved.roadsHash);
  assert.ok(!restored.mismatch.roads);
  assert.deepEqual(restored.loaded.roads.roadSegments, loaded.roads.roadSegments);
});

console.log("Итого: " + passed + " пройдено, " + failed + " не пройдено");
if (failed || globalNetworkCalls) process.exitCode = 1;
