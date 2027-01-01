// Онлайн-загрузка рельефа и дорожной сети для района боя (bbox из getSandboxReliefRequest).
// Чистый ES-модуль без DOM, детерминированный, без Math.random и без ключей API.
// Рельеф: по умолчанию тайлы, пересекающие bbox; загрузчик можно заменить через setDemCropFetcher.
// Дороги: один сжатый POST-запрос Overpass по bbox с фильтрацией классов
// и тегов и преобразованием через buildSandboxRoadSegments.
// Онлайн-данные нигде не сохраняются: каждый бой, восстановление и повтор загружают их заново.
// Для повтора сохраняются только параметры запроса и контрольные суммы.
// При отказе/офлайне/превышении лимита байт — откат по каждому слою отдельно (локальный terrain_dem / пустые дороги).

import {
  elevationAt as localDemElevationAt, createAoGridFrame, coverAt as terrainDemCoverAt,
} from "./terrain_dem.js";
import { localTerrainDatasetsForBbox } from "./local_terrain_data.js";
import { buildSandboxRoadSegments } from "./sandbox_road_segments.js";
import { resolveHemisphere, latLonToUtm, utmToLatLon, mgrsToUtm } from "./mgrs.js";
import { clearLosCache } from "./physical_los.js";
import { setBattleElevationFrame } from "./pathfinding_relief_grid.js";
import * as AREAS from "./battle_terrain_areas.js";
import * as WATER from "./battle_terrain_water.js";
// Сетка, в которой terrain_dem (toAoGrid) сравнивает точки с полигонами зон.
import {
  TERRARIUM_PROVIDER_ID,
  chooseTerrariumZoom,
  terrariumProviderVersion,
  terrariumReliefLabelRu,
  fetchTerrariumDemCrop,
  planTerrariumTiles,
} from "./terrain_terrarium.js";

export {
  decodePng,
  terrariumElevationM,
  terrariumPixelSizeM,
  chooseTerrariumZoom,
  terrariumProviderVersion,
  planTerrariumTiles,
  terrariumTileUrl,
  fetchTerrariumDemCrop,
  TERRARIUM_PROVIDER_ID,
} from "./terrain_terrarium.js";

export const BATTLE_TERRAIN_CONTRACT_VERSION = "1.0.0";
export const BATTLE_TERRAIN_REQUEST_FORMAT = "battle_terrain_request_v1";
export const BATTLE_TERRAIN_CHANGED_WARNING_RU = "Рельеф/дороги изменились с момента сохранения — результат повтора может отличаться";
export const BATTLE_TERRAIN_FALLBACK_LABEL_RU = "Использованы локальные данные";

export const DEFAULT_DEM_BYTE_CAP = 2 * 1024 * 1024;
export const DEFAULT_ROADS_BYTE_CAP = 4 * 1024 * 1024;
/** Лимит одного запроса участка дорог: крупнейший участок 2×2 района ~37×24 км — около 1,7 МБ, запас больше чем вдвое. */
export const DEFAULT_ROADS_REQUEST_BYTE_CAP = 4 * 1024 * 1024;
/** Общий лимит дорог на весь район боя. */
export const DEFAULT_ROADS_TOTAL_BYTE_CAP = 20 * 1024 * 1024;
/** Предельная глубина деления: 2×2 → 4×4 → 8×8. */
export const ROADS_TILE_MAX_DEPTH = 2;
export const DEFAULT_OVERPASS_URL = "https://overpass-api.de/api/interpreter";
export const DEFAULT_ROAD_TAGS = Object.freeze(["highway", "surface", "bridge", "lanes", "smoothness", "tracktype", "maxweight", "ford"]);
export const WATER_LABELS_RU = WATER.WATER_LABELS_RU;
export {
  WATER_LIMITS,
  CROSSING_TYPE_LABELS_RU,
  isWaterCoverClass,
  buildOverpassWaterClause,
  buildOverpassWaterQuery,
  parseOsmWaterFeatures,
  extractRoadBridgeCrossings,
  waterGridToSegments,
  getWaterCrossingLimits,
  isWaterFordableForMover,
  registerCrossing,
  removeCrossing,
  listCrossings,
  getCrossingsVersion,
} from "./battle_terrain_water.js";
export const DEFAULT_AREAS_BYTE_CAP = AREAS.DEFAULT_AREAS_BYTE_CAP;
export const DEFAULT_LANDCOVER_BYTE_CAP = AREAS.DEFAULT_LANDCOVER_BYTE_CAP;
export const DEFAULT_SOIL_BYTE_CAP = AREAS.DEFAULT_SOIL_BYTE_CAP;
export const BATTLE_AREAS_LABELS_RU = AREAS.BATTLE_AREAS_LABELS_RU;

// Пользовательские подписи на русском без упоминания сторонних сервисов/продуктов.
export const BATTLE_TERRAIN_LABELS_RU = Object.freeze({
  relief: Object.freeze({
    online_network: "онлайн-рельеф",
    local_terrain_dem: "локальная модель рельефа",
  }),
  roads: Object.freeze({
    online_network: "дорожная сеть (онлайн)",
    empty_roads: "без дорожной сети",
    partial: (kept, total) => `дорожная сеть (онлайн, частично: ${kept} из ${total} участков)`,
  }),
});

// ------------------------------------------------------------------ вспомогательные утилиты

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const round6 = (v) => Math.round(v * 1e6) / 1e6;
const fmt6 = (v) => Number(v).toFixed(6);

/** Детерминированная 64-битная контрольная сумма (два потока FNV-1a). */
function contentHash(parts) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) {
      const c = part.charCodeAt(i);
      h1 = Math.imul(h1 ^ (c & 255), 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (c & 255), 0x01000193) >>> 0;
      if (c > 255) {
        h1 = Math.imul(h1 ^ (c >>> 8), 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ (c >>> 8), 0x01000193) >>> 0;
      }
    }
    h1 = Math.imul(h1 ^ 255, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ 254, 0x01000193) >>> 0;
  }
  return "fnv1a-" + h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

function reliefContentHash(loaded) {
  const g = loaded?.relief?.grid;
  if (!g) return contentHash(["relief", loaded?.relief?.source || "local_terrain_dem"]);
  const q = quantizeGridToInt16(g.elevations);
  const b = normalizeBbox(g.bbox);
  const values = new Array(q.int16.length);
  for (let i = 0; i < q.int16.length; i++) values[i] = String(q.int16[i]);
  return contentHash([
    "relief",
    JSON.stringify([b.latMin, b.latMax, b.lonMin, b.lonMax, g.cols, g.rows, g.resolutionM, q.offsetM, q.scaleM]),
    values.join(","),
  ]);
}

function roadsContentHash(loaded) {
  const segments = normalizeRoadSegmentsPrecision(loaded?.roads?.roadSegments || []);
  const parts = ["roads", loaded?.roads?.source || "empty_roads"];
  for (const seg of segments) {
    parts.push(JSON.stringify([
      seg.highway,
      seg.surface,
      seg.widthM,
      seg.bridge ? 1 : 0,
      seg.points.map((pt) => [Math.round(pt.lat * 1e6), Math.round(pt.lon * 1e6)]),
    ]));
  }
  return contentHash(parts);
}

function hashUint8(bytes) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((b + i) & 255), 0x01000193) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

function areasContentHash(loaded) {
  const a = loaded?.areas;
  const parts = ["areas", a?.source || "empty_areas", a?.method || "none"];
  for (const z of a?.zones || []) {
    parts.push(JSON.stringify([z.id, z.kind, (z.polygon || []).map((p) => [Math.round(p.lat * 1e6), Math.round(p.lon * 1e6)])]));
  }
  const g = a?.landCoverRaster || a?.coverGrid;
  if (g && g.values) {
    const buf = g.values instanceof Uint8Array ? g.values : Uint8Array.from(g.values, (v) => Number(v) & 255);
    parts.push("cover10m", g.cols + "x" + g.rows, hashUint8(buf));
  }
  return contentHash(parts);
}

function soilContentHash(loaded) {
  const s = loaded?.soil;
  const parts = ["soil", s?.source || "local_theater_soil"];
  if (s?.grid) parts.push(s.grid.cols + "x" + s.grid.rows, Array.from(s.grid.values).join(","));
  return contentHash(parts);
}

function surfacesContentHash(loaded) {
  const parts = ["surfaces", loaded?.roads?.source || "empty_roads"];
  for (const seg of loaded?.roads?.roadSegments || []) parts.push(String(seg.surface));
  return contentHash(parts);
}

function waterContentHash(loaded) {
  const w = loaded?.water;
  if (!w || w.source !== "online_network") return contentHash(["empty_water"]);
  const parts = ["online_water"];
  for (const s of w.segments || []) {
    const pts = s.geometryType === "polygon" ? (s.polygon || []) : (s.points || []);
    parts.push(
      String(s.id),
      String(s.kind),
      String(s.widthM),
      String(s.depthClass),
      String(s.bankSlopeDeg),
      String(s.bottom),
      String(s.currentMps),
      pts.map((p) => fmt6(p.lat) + "," + fmt6(p.lon)).join(";"),
    );
  }
  for (const c of (w.crossings || []).filter((x) => x.source !== "osm_bridge")) {
    const geom = c.polyline
      ? c.polyline.map((p) => fmt6(p.lat) + "," + fmt6(p.lon)).join(";")
      : (c.position ? fmt6(c.position.lat) + "," + fmt6(c.position.lon) : "");
    parts.push("x:" + String(c.id) + ":" + String(c.type) + ":" + String(c.capacityT ?? "") + ":" + geom);
  }
  return contentHash(parts);
}

function normalizeBbox(bbox) {
  if (!bbox || typeof bbox !== "object") throw new TypeError("Требуется корректный bbox");
  const latMin = round6(Number(bbox.latMin));
  const latMax = round6(Number(bbox.latMax));
  const lonMin = round6(Number(bbox.lonMin));
  const lonMax = round6(Number(bbox.lonMax));
  if (![latMin, latMax, lonMin, lonMax].every(Number.isFinite) || latMin >= latMax || lonMin >= lonMax) {
    throw new RangeError("Некорректные границы bbox");
  }
  return { latMin, latMax, lonMin, lonMax };
}

// ------------------------------------------------------------------ ошибка и потоковый лимит байт

export class ByteCapExceededError extends Error {
  constructor(limitBytes, receivedBytes, layer = "network") {
    super(`Превышен лимит объёма загрузки (${layer}): ${receivedBytes} > ${limitBytes} байт`);
    this.name = "ByteCapExceededError";
    this.code = "BYTE_CAP_EXCEEDED";
    this.limitBytes = limitBytes;
    this.receivedBytes = receivedBytes;
    this.layer = layer;
  }
}

export async function readResponseWithByteCap(response, byteCap, abortController, layer = "network") {
  const cap = Number.isFinite(byteCap) && byteCap > 0 ? Math.floor(byteCap) : Infinity;
  const clHeader = response?.headers && typeof response.headers.get === "function"
    ? response.headers.get("content-length")
    : null;
  if (clHeader !== null && clHeader !== undefined && clHeader !== "") {
    const declared = Number(clHeader);
    if (Number.isFinite(declared) && declared > cap) {
      if (abortController) abortController.abort();
      if (response?.body && typeof response.body.cancel === "function") {
        response.body.cancel().catch(() => {});
      }
      throw new ByteCapExceededError(cap, declared, layer);
    }
  }

  const chunks = [];
  let total = 0;

  if (response?.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          const buf = value instanceof Uint8Array
            ? value
            : (typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value));
          total += buf.byteLength;
          if (total > cap) {
            if (abortController) abortController.abort();
            await reader.cancel().catch(() => {});
            throw new ByteCapExceededError(cap, total, layer);
          }
          chunks.push(buf);
        }
      }
    } finally {
      if (typeof reader.releaseLock === "function") {
        try { reader.releaseLock(); } catch { /* ignore */ }
      }
    }
  } else if (response?.body && typeof response.body[Symbol.asyncIterator] === "function") {
    for await (const value of response.body) {
      const buf = value instanceof Uint8Array
        ? value
        : (typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value));
      total += buf.byteLength;
      if (total > cap) {
        if (abortController) abortController.abort();
        throw new ByteCapExceededError(cap, total, layer);
      }
      chunks.push(buf);
    }
  } else if (typeof response?.arrayBuffer === "function") {
    const ab = await response.arrayBuffer();
    const buf = new Uint8Array(ab);
    total = buf.byteLength;
    if (total > cap) {
      if (abortController) abortController.abort();
      throw new ByteCapExceededError(cap, total, layer);
    }
    chunks.push(buf);
  } else if (typeof response?.text === "function") {
    const txt = await response.text();
    const buf = new TextEncoder().encode(txt);
    total = buf.byteLength;
    if (total > cap) {
      if (abortController) abortController.abort();
      throw new ByteCapExceededError(cap, total, layer);
    }
    chunks.push(buf);
  } else if (typeof response?.json === "function") {
    const obj = await response.json();
    const buf = new TextEncoder().encode(JSON.stringify(obj));
    total = buf.byteLength;
    if (total > cap) {
      if (abortController) abortController.abort();
      throw new ByteCapExceededError(cap, total, layer);
    }
    chunks.push(buf);
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return { bytes: out, byteLength: total };
}

export async function fetchWithByteCap(url, init = {}, { fetchImpl = globalThis.fetch, byteCap, signal, layer = "network" } = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("Недоступна функция fetchImpl для сетевого запроса");
  }
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      controller.abort();
      const err = new Error("Запрос отменён сигналом");
      err.name = "AbortError";
      throw err;
    }
    signal.addEventListener("abort", onParentAbort, { once: true });
  }
  try {
    const res = await fetchImpl(url, { ...init, cache: "no-store", signal: controller.signal });
    if (!res || (typeof res.ok === "boolean" && !res.ok)) {
      const status = res?.status ?? 0;
      throw new Error(`Сетевая ошибка (${layer}): HTTP ${status}`);
    }
    return await readResponseWithByteCap(res, byteCap, controller, layer);
  } finally {
    if (signal) signal.removeEventListener("abort", onParentAbort);
  }
}

// ------------------------------------------------------------------ квантование, обрезка и интерполяция DEM-сетки

function quantizeGridToInt16(elevations) {
  const n = elevations.length;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < n; i++) {
    const z = Number(elevations[i]);
    if (Number.isFinite(z)) {
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
  }
  if (!Number.isFinite(minZ)) { minZ = 0; maxZ = 0; }
  const offsetM = Math.round(((minZ + maxZ) / 2) * 10) / 10;
  const halfSpan = Math.max(Math.abs(maxZ - offsetM), Math.abs(minZ - offsetM));
  // По умолчанию шаг 0.1 м (покрывает ±3276 м от середины); при большем перепаде шаг расширяется.
  const scaleM = halfSpan > 3270 ? Math.ceil((halfSpan / 32700) * 100) / 100 : 0.1;
  const int16 = new Int16Array(n);
  const restored = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const raw = Number(elevations[i]);
    const z = Number.isFinite(raw) ? raw : offsetM;
    const q = clamp(Math.round((z - offsetM) / scaleM), -32768, 32767);
    int16[i] = q;
    restored[i] = Math.round((offsetM + q * scaleM) * 1000) / 1000;
  }
  return { int16, restored, offsetM, scaleM };
}

/**
 * Детерминированная билинейная интерполяция на регулярной сетке (row 0 = latMin, col 0 = lonMin).
 */
export function sampleGridBilinear(grid, lat, lon) {
  const { bbox, cols, rows, elevations } = grid;
  const dLon = bbox.lonMax - bbox.lonMin;
  const dLat = bbox.latMax - bbox.latMin;
  const u = cols > 1 && dLon > 0 ? clamp(((lon - bbox.lonMin) / dLon) * (cols - 1), 0, cols - 1) : 0;
  const v = rows > 1 && dLat > 0 ? clamp(((lat - bbox.latMin) / dLat) * (rows - 1), 0, rows - 1) : 0;
  const c0 = Math.floor(u);
  const r0 = Math.floor(v);
  const c1 = Math.min(cols - 1, c0 + 1);
  const r1 = Math.min(rows - 1, r0 + 1);
  const fu = u - c0;
  const fv = v - r0;
  const z00 = elevations[r0 * cols + c0];
  const z10 = elevations[r0 * cols + c1];
  const z01 = elevations[r1 * cols + c0];
  const z11 = elevations[r1 * cols + c1];
  const z0 = z00 + (z10 - z00) * fu;
  const z1 = z01 + (z11 - z01) * fu;
  return z0 + (z1 - z0) * fv;
}

function normalizeDemGridPayload(payload, request) {
  if (!payload || typeof payload !== "object") throw new Error("Пустой ответ рельефа");
  const cols = Number(payload.cols ?? request.cols);
  const rows = Number(payload.rows ?? request.rows);
  const elevations = payload.elevations ?? payload.grid?.elevations;
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) {
    throw new RangeError("Некорректные размеры сетки рельефа");
  }
  if (!elevations || typeof elevations.length !== "number" || elevations.length !== cols * rows) {
    throw new RangeError(`Число отсчётов рельефа (${elevations?.length}) не совпадает с ${cols}×${rows}`);
  }
  const bbox = normalizeBbox(payload.bbox ?? request.bbox);
  const resolutionM = Number(payload.resolutionM ?? request.resolutionM);
  const q = quantizeGridToInt16(elevations);
  return {
    bbox,
    cols,
    rows,
    resolutionM,
    offsetM: q.offsetM,
    scaleM: q.scaleM,
    elevations: q.restored,
  };
}

// ------------------------------------------------------------------ обрезка и нормализация дорожных сегментов

function normalizeRoadSegmentsPrecision(segments) {
  if (!Array.isArray(segments)) return [];
  const out = [];
  for (const s of segments) {
    if (!s || !Array.isArray(s.points) || s.points.length < 2) continue;
    const pts = s.points.map((p) => ({ lat: round6(p.lat), lon: round6(p.lon) }));
    const item = {
      points: pts,
      surface: String(s.surface || "dirt_road"),
      widthM: Number(s.widthM) || 5,
      highway: String(s.highway || "unclassified"),
    };
    if (s.bridge) item.bridge = true;
    out.push(item);
  }
  return out;
}

// ------------------------------------------------------------------ провайдеры DEM и Overpass

let customDemCropFetcher = null;
let customDemProviderMeta = null;
let customRoadAreaFetcher = null;
let customWaterFetcher = null;
let customAreaFetcher = null;
let customLandCoverFetcher = null;
let customSoilFetcher = null;

/** Подключаемый загрузчик полигонов лесов и застройки (запасной источник слоя областей). */
export function setAreaFetcher(fn) {
  if (fn === null || fn === undefined) { customAreaFetcher = null; return; }
  if (typeof fn !== "function") throw new TypeError("setAreaFetcher ожидает функцию или null");
  customAreaFetcher = fn;
}

/** Подключаемый загрузчик растра земного покрова (основной источник слоя областей). */
export function setLandCoverFetcher(fn) {
  if (fn === null || fn === undefined) { customLandCoverFetcher = null; return; }
  if (typeof fn !== "function") throw new TypeError("setLandCoverFetcher ожидает функцию или null");
  customLandCoverFetcher = fn;
}

/** Подключаемый загрузчик растра почв. */
export function setSoilFetcher(fn) {
  if (fn === null || fn === undefined) { customSoilFetcher = null; return; }
  if (typeof fn !== "function") throw new TypeError("setSoilFetcher ожидает функцию или null");
  customSoilFetcher = fn;
}

/**
 * Подключаемый загрузчик вырезки ЦМР по bbox.
 * По умолчанию (fn = null) используется загрузчик тайлов онлайн-рельефа.
 * Подмена, например собственным сервисом вырезки, не меняет API.
 */
export function setDemCropFetcher(fn, meta = {}) {
  if (fn === null || fn === undefined) {
    customDemCropFetcher = null;
    customDemProviderMeta = null;
    return;
  }
  if (typeof fn !== "function") throw new TypeError("setDemCropFetcher ожидает функцию или null");
  customDemCropFetcher = fn;
  customDemProviderMeta = {
    providerId: String(meta.providerId || "fabdem"),
    providerVersion: String(meta.providerVersion || "1.2"),
  };
}

export function getDemCropFetcherInfo() {
  return {
    configured: customDemCropFetcher !== null,
    providerId: customDemProviderMeta ? customDemProviderMeta.providerId : TERRARIUM_PROVIDER_ID,
    providerVersion: customDemProviderMeta ? customDemProviderMeta.providerVersion : "z{zoom}-v1",
    defaultProviderId: TERRARIUM_PROVIDER_ID,
  };
}

export function setRoadAreaFetcher(fn) {
  if (fn === null || fn === undefined) {
    customRoadAreaFetcher = null;
    return;
  }
  if (typeof fn !== "function") throw new TypeError("setRoadAreaFetcher ожидает функцию или null");
  customRoadAreaFetcher = fn;
}

export function setWaterFetcher(fn) {
  if (fn === null || fn === undefined) {
    customWaterFetcher = null;
    return;
  }
  if (typeof fn !== "function") throw new TypeError("setWaterFetcher ожидает функцию или null");
  customWaterFetcher = fn;
}

export function buildDemCropUrl(endpoint, request) {
  const b = normalizeBbox(request.bbox);
  const sep = endpoint.includes("?") ? "&" : "?";
  const params = [
    `latMin=${fmt6(b.latMin)}`,
    `lonMin=${fmt6(b.lonMin)}`,
    `latMax=${fmt6(b.latMax)}`,
    `lonMax=${fmt6(b.lonMax)}`,
    `cols=${Math.max(1, Math.round(request.cols))}`,
    `rows=${Math.max(1, Math.round(request.rows))}`,
    `resolutionM=${Math.max(1, Math.round(request.resolutionM))}`,
  ].join("&");
  return endpoint + sep + params;
}

/** Классы дорог, пригодные для движения техники. Пешеходные и жилые улицы без проезда не запрашиваются. */
export const VEHICLE_ROAD_HIGHWAYS = Object.freeze([
  "motorway", "motorway_link", "trunk", "trunk_link",
  "primary", "primary_link", "secondary", "secondary_link",
  "tertiary", "tertiary_link", "unclassified", "residential", "track", "service",
]);
const VEHICLE_ROAD_SET = new Set(VEHICLE_ROAD_HIGHWAYS);

/** Делит bbox на n×n участков в порядке юг→север, запад→восток. Границы считаются одинаково при повторе. */
export function splitBboxTiles(bbox, n) {
  const b = normalizeBbox(bbox);
  const count = Math.max(1, Math.floor(n));
  const tiles = [];
  const edge = (lo, hi, i) => (i <= 0 ? lo : i >= count ? hi : round6(lo + (hi - lo) * i / count));
  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      tiles.push({
        latMin: edge(b.latMin, b.latMax, r),
        latMax: edge(b.latMin, b.latMax, r + 1),
        lonMin: edge(b.lonMin, b.lonMax, c),
        lonMax: edge(b.lonMin, b.lonMax, c + 1),
      });
    }
  }
  return tiles;
}

export function buildOverpassRoadQuery(request) {
  const b = normalizeBbox(request.queryBbox || request.bbox);
  const rawHw = Array.isArray(request.roads?.highways) && request.roads.highways.length
    ? request.roads.highways
    : [...VEHICLE_ROAD_HIGHWAYS];
  const safeHw = rawHw.filter((h) => /^[a-z0-9_]+$/i.test(String(h)) && VEHICLE_ROAD_SET.has(String(h)));
  const hwPattern = (safeHw.length ? safeHw : [...VEHICLE_ROAD_HIGHWAYS]).join("|");
  const bboxStr = `${fmt6(b.latMin)},${fmt6(b.lonMin)},${fmt6(b.latMax)},${fmt6(b.lonMax)}`;
  const waterClause = WATER.buildOverpassWaterClause(b);
  return `[out:json][timeout:25];(way["highway"~"^(${hwPattern})$"](${bboxStr});${waterClause});out geom qt;`;
}

/**
 * Один запрос Overpass: дороги, водные преграды и (если includeAreas) полигоны лесов и застройки.
 * Отдельные здания не запрашиваются.
 */
export function buildOverpassBattleQuery(request, includeAreas = false) {
  if (!includeAreas) return buildOverpassRoadQuery(request);
  const raw = buildOverpassRoadQuery(request)
    .replace("[out:json][timeout:25];", "")
    .replace("out geom qt;", "")
    .replace(/^\(/, "")
    .replace(/\);$/, "");
  const b = normalizeBbox(request.bbox);
  return "[out:json][timeout:25];(" + raw + AREAS.buildOverpassAreasClause(b) + ");out geom qt;";
}

export function stripOsmRoadPayloadTags(payload, allowedTags = DEFAULT_ROAD_TAGS) {
  const allowed = new Set(Array.isArray(allowedTags) && allowedTags.length ? allowedTags : DEFAULT_ROAD_TAGS);
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.elements) ? payload.elements : [];
  const elements = [];
  for (const el of list) {
    if (!el || typeof el !== "object") continue;
    const rawTags = el.tags && typeof el.tags === "object" ? el.tags : null;
    const cleanTags = {};
    if (rawTags) {
      for (const k of allowed) {
        if (Object.prototype.hasOwnProperty.call(rawTags, k)) cleanTags[k] = rawTags[k];
      }
    } else {
      for (const k of allowed) {
        if (Object.prototype.hasOwnProperty.call(el, k)) cleanTags[k] = el[k];
      }
    }
    elements.push({
      type: el.type ?? "way",
      id: el.id,
      geometry: Array.isArray(el.geometry) ? el.geometry : [],
      tags: cleanTags,
    });
  }
  return { elements };
}


function roadWayId(el) {
  if (!el || el.id === undefined || el.id === null) return null;
  return String(el.type || "way") + ":" + String(el.id);
}

/**
 * Если один ответ дорог превышает лимит, делит bbox на 2×2, затем неудачные участки на 4×4.
 * Сохраняет участки, которые уложились в лимит, и убирает повторы путей по id.
 */
class RoadsTotalCapError extends Error {
  constructor(limitBytes, receivedBytes) {
    super(`Превышен общий лимит объёма дорог: ${receivedBytes} > ${limitBytes} байт`);
    this.name = "RoadsTotalCapError";
    this.code = "ROADS_TOTAL_CAP_EXCEEDED";
    this.limitBytes = limitBytes;
    this.receivedBytes = receivedBytes;
  }
}

/**
 * Дороги всегда загружаются участками сетки 2×2, все участки обязательны.
 * Превышение лимита одного запроса делит участок дальше (до 8×8), а не отбрасывает его.
 * На предельной глубине лимит запроса поднимается до остатка общего лимита.
 * Сетевая ошибка участка повторяется один раз; если участок так и не загружен, покрытие частичное.
 */
async function fetchRoadTiles(normReq, callFetcher, requestCap, totalCap, isCap) {
  const elements = [];
  const seen = new Set();
  let bytesFetched = 0;
  let kept = 0;
  let total = 0;
  let networkFailures = 0;
  const addElements = (payload) => {
    const list = Array.isArray(payload) ? payload : Array.isArray(payload?.elements) ? payload.elements : [];
    for (const el of list) {
      if (!el || typeof el !== "object") continue;
      const id = roadWayId(el);
      if (id !== null) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      elements.push(el);
    }
  };
  const requestOnce = async (tile, cap) => {
    const got = await callFetcher(normReq, { byteCap: cap, includeAreas: false, queryBbox: tile });
    const payload = got && typeof got === "object" && "payload" in got ? got.payload : got;
    const bytes = Number(got?.bytesFetched) || 0;
    bytesFetched += bytes;
    if (bytesFetched > totalCap) throw new RoadsTotalCapError(totalCap, bytesFetched);
    return payload;
  };
  const loadLeaf = async (tile, depth) => {
    total += 1;
    const remaining = Math.max(1, totalCap - bytesFetched);
    const cap = depth >= ROADS_TILE_MAX_DEPTH ? remaining : Math.min(requestCap, remaining);
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const payload = await requestOnce(tile, cap);
        kept += 1;
        addElements(payload);
        return;
      } catch (err) {
        if (err instanceof RoadsTotalCapError) throw err;
        if (isCap(err)) {
          bytesFetched += Number(err.receivedBytes) || 0;
          if (bytesFetched > totalCap) throw new RoadsTotalCapError(totalCap, bytesFetched);
          if (depth < ROADS_TILE_MAX_DEPTH) {
            total -= 1;
            for (const sub of splitBboxTiles(tile, 2)) await loadTile(sub, depth + 1);
            return;
          }
          // Предельная глубина уже использует остаток общего лимита: повтор не поможет.
          throw new RoadsTotalCapError(totalCap, bytesFetched);
        }
        lastErr = err;
        if (err?.name === "AbortError") break;
      }
    }
    networkFailures += 1;
    if (lastErr && networkFailures > 0 && kept === 0 && total > 0) {
      // решение об откате принимается после обхода всех участков
    }
  };
  async function loadTile(tile, depth) {
    await loadLeaf(tile, depth);
  }
  for (const tile of splitBboxTiles(normReq.bbox, 2)) await loadTile(tile, 0);
  if (kept === 0) {
    const err = new Error("Дорожная сеть не загружена: сетевые ошибки всех участков");
    err.name = "RoadsNetworkError";
    throw err;
  }
  return { payload: { elements }, bytesFetched, kept, total, networkFailures };
}

async function defaultOverpassRoadFetcher(request, ctx) {
  const query = ctx.includeAreas ? buildOverpassBattleQuery(request, true) : buildOverpassRoadQuery(ctx.queryBbox ? { ...request, queryBbox: ctx.queryBbox } : request);
  const url = ctx.overpassUrl || DEFAULT_OVERPASS_URL;
  const { bytes, byteLength } = await fetchWithByteCap(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "Accept": "application/json",
        "Accept-Encoding": "gzip",
      },
      body: "data=" + encodeURIComponent(query),
    },
    { fetchImpl: ctx.fetchImpl, byteCap: ctx.byteCap, signal: ctx.signal, layer: ctx.includeAreas ? "roads+areas" : "roads" },
  );
  const text = new TextDecoder("utf-8").decode(bytes);
  const json = JSON.parse(text);
  return { payload: json, bytesFetched: byteLength };
}

// ------------------------------------------------------------------ параметры для повторной загрузки

/**
 * Только параметры запроса и контрольные суммы данных.
 * Не содержит высот рельефа и точек дорог.
 */
export function serializeBattleTerrainRequest(loaded) {
  if (!loaded || typeof loaded !== "object" || !loaded.bbox) {
    throw new TypeError("Нет загруженных данных местности для сохранения параметров");
  }
  const req = loaded.request;
  if (!req) throw new TypeError("В данных местности нет параметров исходного запроса");
  return {
    version: BATTLE_TERRAIN_CONTRACT_VERSION,
    format: BATTLE_TERRAIN_REQUEST_FORMAT,
    bbox: normalizeBbox(loaded.bbox),
    resolutionM: loaded.resolutionM,
    cols: loaded.cols,
    rows: loaded.rows,
    provider: { id: String(req.provider.id), version: String(req.provider.version) },
    zoom: req.zoom ?? null,
    roads: {
      classes: [...req.roads.classes],
      tags: [...req.roads.tags],
    },
    reliefHash: reliefContentHash(loaded),
    roadsHash: roadsContentHash(loaded),
    areasHash: areasContentHash(loaded),
    soilHash: soilContentHash(loaded),
    surfacesHash: surfacesContentHash(loaded),
    waterHash: waterContentHash(loaded),
    waterSource: loaded.water?.source || "empty_water",
    areas: {
      simplifyM: req.areas?.simplifyM ?? AREAS.AREAS_SIMPLIFY_M,
      landCover: { provider: AREAS.LANDCOVER_PROVIDER_ID, version: AREAS.LANDCOVER_PROVIDER_VERSION },
      fallbackClasses: {
        forest: { landuse: [...AREAS.AREA_FOREST_TAGS.landuse], natural: [...AREAS.AREA_FOREST_TAGS.natural] },
        builtup: { landuse: [...AREAS.AREA_BUILTUP_TAGS.landuse], place: [...AREAS.AREA_BUILTUP_TAGS.place] },
      },
    },
    soil: { provider: AREAS.SOIL_PROVIDER_ID, version: AREAS.SOIL_PROVIDER_VERSION },
    sources: {
      relief: loaded.relief?.source || "local_terrain_dem",
      roads: loaded.roads?.source || "empty_roads",
      areas: loaded.areas?.source || "empty_areas",
      soil: loaded.soil?.source || "local_theater_soil",
    },
    transport: req.transport,
    ...(req.overpassUrl && req.overpassUrl !== DEFAULT_OVERPASS_URL ? { overpassUrl: req.overpassUrl } : {}),
    ...(req.demEndpoint ? { demEndpoint: req.demEndpoint } : {}),
  };
}

/**
 * Повторно загружает рельеф и дороги с теми же параметрами и сравнивает контрольные суммы.
 */
export async function restoreBattleTerrain(requestObj, opts = {}) {
  const saved = requestObj;
  if (!saved || typeof saved !== "object" || saved.format !== BATTLE_TERRAIN_REQUEST_FORMAT
      || saved.version !== BATTLE_TERRAIN_CONTRACT_VERSION || !saved.bbox || !saved.roads
      || !Array.isArray(saved.roads.classes) || !Array.isArray(saved.roads.tags)) {
    throw new Error("Неизвестный формат параметров местности боя");
  }
  const bbox = normalizeBbox(saved.bbox);
  const request = {
    bbox,
    resolutionM: saved.resolutionM,
    cols: saved.cols,
    rows: saved.rows,
    sampleCount: saved.cols * saved.rows,
    roads: {
      bbox: { ...bbox },
      highways: [...saved.roads.classes],
      tags: [...saved.roads.tags],
    },
  };
  if (saved.zoom !== null && saved.zoom !== undefined) {
    if (!Number.isInteger(saved.zoom) || saved.zoom < 0 || saved.zoom > 30) {
      throw new RangeError("Некорректный масштаб сохранённого запроса рельефа");
    }
    request.zoom = saved.zoom;
  }
  const options = { ...opts };
  if (options.overpassUrl === undefined && saved.overpassUrl) options.overpassUrl = saved.overpassUrl;
  if (saved.transport === "terrarium") {
    if (options.demCropFetcher === undefined) {
      // Тот же загрузчик по умолчанию, если пользователь не подменил его явно.
      options.demCropFetcher = customDemCropFetcher || fetchTerrariumDemCrop;
    }
    if (options.demEndpoint === undefined) options.demEndpoint = null;
  } else if (saved.transport === "endpoint") {
    if (options.demEndpoint === undefined) options.demEndpoint = saved.demEndpoint || null;
    if (options.demCropFetcher === undefined) options.demCropFetcher = null;
    if (options.demProviderId === undefined) options.demProviderId = saved.provider?.id;
    if (options.demProviderVersion === undefined) options.demProviderVersion = saved.provider?.version;
  }
  const loaded = await loadBattleTerrain(request, options);
  const mismatch = {};
  const fallback = {};
  const reliefHash = reliefContentHash(loaded);
  const roadsHash = roadsContentHash(loaded);
  if (loaded.relief.source !== "online_network") fallback.relief = true;
  if (loaded.roads.source !== "online_network") fallback.roads = true;
  if (fallback.relief || reliefHash !== saved.reliefHash) mismatch.relief = true;
  if (fallback.roads || roadsHash !== saved.roadsHash) mismatch.roads = true;
  // Старые сохранения без areasHash/soilHash сравниваются только по рельефу и дорогам.
  if (typeof saved.areasHash === "string") {
    const areasHash = areasContentHash(loaded);
    if (loaded.areas?.fallback === true) fallback.areas = true;
    const areasSourceChanged = typeof saved.sources?.areas === "string" && loaded.areas?.source !== saved.sources.areas;
    if (areasHash !== saved.areasHash || areasSourceChanged) mismatch.areas = true;
  }
  if (typeof saved.soilHash === "string") {
    const soilHash = soilContentHash(loaded);
    if (loaded.soil?.source !== "online_network") fallback.soil = true;
    const soilSourceChanged = typeof saved.sources?.soil === "string" && loaded.soil?.source !== saved.sources.soil;
    if (soilHash !== saved.soilHash || soilSourceChanged) mismatch.soil = true;
  }
  if (typeof saved.surfacesHash === "string" && surfacesContentHash(loaded) !== saved.surfacesHash) mismatch.surfaces = true;
  if (typeof saved.waterHash === "string") {
    const waterHash = waterContentHash(loaded);
    const savedWaterSrc = saved.waterSource ?? saved.sources?.water;
    const emptyOnlineWaterHash = contentHash(["online_water"]);
    const savedHadWater = saved.waterHash !== emptyOnlineWaterHash && savedWaterSrc === "online_network";
    const loadedHasWater = waterHash !== emptyOnlineWaterHash && loaded.water?.source === "online_network";
    if (loaded.water?.source !== "online_network" && savedHadWater) fallback.water = true;
    if (waterHash !== saved.waterHash && (savedHadWater || loadedHasWater)) mismatch.water = true;
  }
  const changed = Boolean(mismatch.relief || mismatch.roads || mismatch.areas || mismatch.soil || mismatch.surfaces || mismatch.water);
  const warningRu = changed ? BATTLE_TERRAIN_CHANGED_WARNING_RU : null;
  return {
    loaded,
    mismatch,
    fallback,
    warningRu,
    fallbackLabelRu: fallback.relief || fallback.roads || fallback.areas || fallback.soil || fallback.water ? BATTLE_TERRAIN_FALLBACK_LABEL_RU : null,
  };
}

// ------------------------------------------------------------------ основной загрузчик loadBattleTerrain

function resolveRoadsCaps(byteCap) {
  let explicit = null;
  if (typeof byteCap === "number" && Number.isFinite(byteCap) && byteCap > 0) explicit = Math.floor(byteCap);
  else if (byteCap && typeof byteCap === "object" && Number.isFinite(byteCap.roads) && byteCap.roads > 0) explicit = Math.floor(byteCap.roads);
  // Явно заданный лимит дорог остаётся общим лимитом (совместимость с проверками лимита).
  const total = explicit ?? DEFAULT_ROADS_TOTAL_BYTE_CAP;
  const request = Math.min(DEFAULT_ROADS_REQUEST_BYTE_CAP, total);
  return { request, total };
}

function resolveByteCaps(byteCap) {
  if (typeof byteCap === "number" && Number.isFinite(byteCap) && byteCap > 0) {
    return { dem: Math.floor(byteCap), roads: Math.floor(byteCap) };
  }
  if (byteCap && typeof byteCap === "object") {
    const pick = (v, d) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : d);
    return {
      dem: pick(byteCap.dem, DEFAULT_DEM_BYTE_CAP),
      roads: pick(byteCap.roads, DEFAULT_ROADS_BYTE_CAP),
      areas: pick(byteCap.areas, DEFAULT_AREAS_BYTE_CAP),
      landcover: pick(byteCap.landcover, DEFAULT_LANDCOVER_BYTE_CAP),
      soil: pick(byteCap.soil, DEFAULT_SOIL_BYTE_CAP),
    };
  }
  if (typeof byteCap === "number" && Number.isFinite(byteCap) && byteCap > 0) {
    const v = Math.floor(byteCap);
    return { dem: v, roads: v, areas: v, landcover: v, soil: v };
  }
  return {
    dem: DEFAULT_DEM_BYTE_CAP, roads: DEFAULT_ROADS_BYTE_CAP, areas: DEFAULT_AREAS_BYTE_CAP,
    landcover: DEFAULT_LANDCOVER_BYTE_CAP, soil: DEFAULT_SOIL_BYTE_CAP,
  };
}

/**
 * Загружает рельеф и дорожную сеть для района боя заново.
 * Порядок для каждого слоя: сеть (если !offline) → локальный откат.
 */
export async function loadBattleTerrain(request, options = {}) {
  if (!request || !request.bbox) throw new TypeError("loadBattleTerrain требует request из getSandboxReliefRequest()");
  const bbox = normalizeBbox(request.bbox);
  const cols = Math.max(1, Math.round(Number(request.cols) || 2));
  const rows = Math.max(1, Math.round(Number(request.rows) || 2));
  const resolutionM = Math.max(1, Math.round(Number(request.resolutionM) || 180));
  const normReq = { ...request, bbox, cols, rows, resolutionM };
  const cols_ = cols;
  const rows_ = rows;

  const {
    fetchImpl = globalThis.fetch,
    offline = false,
    signal,
    byteCap,
    demCropFetcher = customDemCropFetcher,
    demProviderId: demProviderIdOpt,
    demProviderVersion: demProviderVersionOpt,
    demEndpoint = null,
    roadAreaFetcher = customRoadAreaFetcher,
    areaFetcher = customAreaFetcher,
    landCoverFetcher = customLandCoverFetcher,
    soilFetcher = customSoilFetcher,
    waterFetcher = customWaterFetcher,
    areas: areasEnabled = true,
    overpassUrl = DEFAULT_OVERPASS_URL,
    throwOnByteCap = false,
  } = options;

  const defaultTiles = !demProviderIdOpt && typeof demCropFetcher !== "function" && typeof demEndpoint !== "string";
  const demProviderId = demProviderIdOpt || (defaultTiles ? TERRARIUM_PROVIDER_ID : (customDemProviderMeta ? customDemProviderMeta.providerId : undefined));
  let defaultTilesVersion;
  if (defaultTiles) {
    try { defaultTilesVersion = terrariumProviderVersion(chooseTerrariumZoom(bbox, resolutionM)); }
    catch { defaultTilesVersion = undefined; }
  }
  const demProviderVersion = demProviderVersionOpt || defaultTilesVersion || (customDemProviderMeta ? customDemProviderMeta.providerVersion : undefined);

  const caps = resolveByteCaps(byteCap);
  // Явно заданные пользователем лимиты сохраняются; лимит по умолчанию зависит от площади района.
  const explicitLandCoverCap = byteCap && typeof byteCap === "object"
    && Number.isFinite(byteCap.landcover) && byteCap.landcover > 0;
  if (!explicitLandCoverCap) caps.landcover = AREAS.defaultLandCoverByteCap(normReq);
  const roadsCaps = resolveRoadsCaps(byteCap);
  const roadsRequestCap = roadsCaps.request;
  const roadsTotalCap = roadsCaps.total;

  // ---------- 1. Слой рельефа (DEM) ----------
  let reliefResult = null;
  if (offline) {
    reliefResult = {
      source: "local_terrain_dem",
      providerId: "local_terrain_dem",
      providerVersion: "1.0",
      labelRu: BATTLE_TERRAIN_LABELS_RU.relief.local_terrain_dem,
      fallbackReason: "offline",
      aborted: false,
      bytesFetched: 0,
      grid: null,
    };
  } else {
    try {
      let rawPayload;
      let bytesFetched = 0;
      const useDefaultTiles = typeof demCropFetcher !== "function" && typeof demEndpoint !== "string";
      let provId = demProviderId || (useDefaultTiles ? TERRARIUM_PROVIDER_ID : "custom_dem");
      let provVer = demProviderVersion || (useDefaultTiles ? terrariumProviderVersion(chooseTerrariumZoom(bbox, resolutionM)) : "1");

      if (typeof demCropFetcher === "function" || useDefaultTiles) {
        const cropFn = typeof demCropFetcher === "function" ? demCropFetcher : fetchTerrariumDemCrop;
        const res = await cropFn(normReq, {
          fetchImpl,
          signal,
          byteCap: caps.dem,
          fetchWithByteCap: (url, init, extra = {}) => fetchWithByteCap(url, init, {
            fetchImpl,
            byteCap: Number.isFinite(extra?.byteCap) && extra.byteCap > 0 ? Math.min(caps.dem, extra.byteCap) : caps.dem,
            signal,
            layer: "relief",
          }),
        });
        if (res && typeof res.body !== "undefined" && (typeof res.headers === "object" || typeof res.ok === "boolean")) {
          const ctrl = new AbortController();
          const read = await readResponseWithByteCap(res, caps.dem, ctrl, "relief");
          bytesFetched = read.byteLength;
          rawPayload = JSON.parse(new TextDecoder("utf-8").decode(read.bytes));
        } else {
          rawPayload = res;
          bytesFetched = Number(res?.bytesFetched) || (res?.elevations?.length ? res.elevations.length * 2 : 0);
          if (bytesFetched > caps.dem) throw new ByteCapExceededError(caps.dem, bytesFetched, "relief");
        }
        if (rawPayload?.providerId) provId = String(rawPayload.providerId);
        if (rawPayload?.providerVersion) provVer = String(rawPayload.providerVersion);
      } else {
        const url = buildDemCropUrl(demEndpoint, normReq);
        const read = await fetchWithByteCap(
          url,
          { method: "GET", headers: { Accept: "application/json" } },
          { fetchImpl, byteCap: caps.dem, signal, layer: "relief" },
        );
        bytesFetched = read.byteLength;
        rawPayload = JSON.parse(new TextDecoder("utf-8").decode(read.bytes));
        if (rawPayload?.providerId) provId = String(rawPayload.providerId);
        if (rawPayload?.providerVersion) provVer = String(rawPayload.providerVersion);
      }

      const grid = normalizeDemGridPayload(rawPayload, normReq);
      reliefResult = {
        source: "online_network",
        providerId: provId,
        providerVersion: provVer,
        labelRu: provId === TERRARIUM_PROVIDER_ID
          ? terrariumReliefLabelRu(bbox, provVer, "online_network")
          : BATTLE_TERRAIN_LABELS_RU.relief.online_network,
        fallbackReason: null,
        aborted: false,
        bytesFetched,
        grid,
      };
    } catch (err) {
      if (throwOnByteCap && (err instanceof ByteCapExceededError || err?.code === "BYTE_CAP_EXCEEDED")) throw err;
      reliefResult = {
        source: "local_terrain_dem",
        providerId: "local_terrain_dem",
        providerVersion: "1.0",
        labelRu: BATTLE_TERRAIN_LABELS_RU.relief.local_terrain_dem,
        fallbackReason: (err instanceof ByteCapExceededError || err?.code === "BYTE_CAP_EXCEEDED") ? "byte_cap_exceeded" : (err?.name === "AbortError" ? "aborted" : "network_error"),
        errorMessage: err?.message || String(err),
        aborted: (err instanceof ByteCapExceededError || err?.code === "BYTE_CAP_EXCEEDED") || err?.name === "AbortError",
        bytesFetched: (err instanceof ByteCapExceededError || err?.code === "BYTE_CAP_EXCEEDED") ? err.receivedBytes : 0,
        grid: null,
      };
    }
  }

  // ---------- 2. Слой дорожной сети ----------
  let roadsResult = null;
  let overpassPayload = null;
  let overpassIncludedAreas = false;
  const roadTags = normReq.roads?.tags || DEFAULT_ROAD_TAGS;
  const roadHighways = normReq.roads?.highways || [];
  if (offline) {
    roadsResult = {
      source: "empty_roads",
      providerId: "none",
      providerVersion: "0",
      labelRu: BATTLE_TERRAIN_LABELS_RU.roads.empty_roads,
      fallbackReason: "offline",
      aborted: false,
      bytesFetched: 0,
      roadSegments: [],
    };
  } else {
    try {
      const fetcher = typeof roadAreaFetcher === "function" ? roadAreaFetcher : defaultOverpassRoadFetcher;
      const callFetcher = (req, extra) => fetcher(req, {
        fetchImpl,
        signal,
        byteCap: extra.byteCap,
        overpassUrl,
        includeAreas: false,
        queryBbox: extra.queryBbox,
        fetchWithByteCap: (url, init) => fetchWithByteCap(url, init, {
          fetchImpl, byteCap: extra.byteCap, signal, layer: "roads",
        }),
      });
      const isCap = (err) => err instanceof ByteCapExceededError || err?.code === "BYTE_CAP_EXCEEDED";
      let rawPayload;
      let bytesFetched = 0;
      let partialTiles = null;
      const usedIncludeAreas = false;
      if (typeof roadAreaFetcher === "function") {
        const fetched = await fetcher(normReq, {
          fetchImpl, signal, byteCap: roadsTotalCap, overpassUrl, includeAreas: false,
          fetchWithByteCap: (url, init) => fetchWithByteCap(url, init, { fetchImpl, byteCap: roadsTotalCap, signal, layer: "roads" }),
        });
        rawPayload = fetched && typeof fetched === "object" && "payload" in fetched ? fetched.payload : fetched;
        bytesFetched = Number(fetched?.bytesFetched) || 0;
      } else {
        // Дороги всегда запрашиваются участками и без полигонов областей.
        partialTiles = await fetchRoadTiles(normReq, callFetcher, roadsRequestCap, roadsTotalCap, isCap);
        rawPayload = partialTiles.payload;
        bytesFetched = partialTiles.bytesFetched;
      }
      overpassPayload = rawPayload;
      overpassIncludedAreas = usedIncludeAreas || typeof areaFetcher !== "function" && payloadHasAreas(rawPayload);
      const stripped = stripOsmRoadPayloadTags(rawPayload, [...new Set([...roadTags, ...AREAS.ROAD_EXTRA_TAGS])]);
      const surfaced = AREAS.applyRoadSurfaceTags(stripped);
      const converted = buildSandboxRoadSegments(surfaced.payload, normReq);
      const roadSegments = AREAS.refineRoadSegmentSurfaces(normalizeRoadSegmentsPrecision(converted), surfaced.index);
      const roadBridgeCrossings = WATER.extractRoadBridgeCrossings(rawPayload, roadSegments);
      roadsResult = {
        source: "online_network",
        providerId: "osm",
        providerVersion: "overpass",
        labelRu: partialTiles && partialTiles.kept < partialTiles.total
          ? BATTLE_TERRAIN_LABELS_RU.roads.partial(partialTiles.kept, partialTiles.total)
          : BATTLE_TERRAIN_LABELS_RU.roads.online_network,
        fallbackReason: null,
        aborted: false,
        bytesFetched,
        partial: Boolean(partialTiles && partialTiles.kept < partialTiles.total),
        tilesKept: partialTiles ? partialTiles.kept : null,
        tilesTotal: partialTiles ? partialTiles.total : null,
        roadSegments,
        bridgeCrossings: roadBridgeCrossings,
      };
    } catch (err) {
      if (throwOnByteCap && (err instanceof ByteCapExceededError || err?.code === "BYTE_CAP_EXCEEDED" || err instanceof RoadsTotalCapError)) throw err;
      roadsResult = {
        source: "empty_roads",
        providerId: "none",
        providerVersion: "0",
        labelRu: BATTLE_TERRAIN_LABELS_RU.roads.empty_roads,
        fallbackReason: (err instanceof RoadsTotalCapError || err?.code === "ROADS_TOTAL_CAP_EXCEEDED" || err instanceof ByteCapExceededError || err?.code === "BYTE_CAP_EXCEEDED") ? "byte_cap_exceeded" : (err?.name === "AbortError" ? "aborted" : "network_error"),
        errorMessage: err?.message || String(err),
        aborted: (err instanceof RoadsTotalCapError) || (err instanceof ByteCapExceededError || err?.code === "BYTE_CAP_EXCEEDED") || err?.name === "AbortError",
        bytesFetched: (err instanceof RoadsTotalCapError || err instanceof ByteCapExceededError || err?.code === "BYTE_CAP_EXCEEDED") ? (err.receivedBytes || 0) : 0,
        roadSegments: [],
      };
    }
  }

  // ---------- 3. Слой лесов и застройки ----------
  // Основной источник — растр земного покрова; запасной — полигоны Overpass; откат — пустой слой
  // (+ локальные зоны набора данных, если район боя их пересекает).
  const simplifyM = Number(normReq.areas?.simplifyM) > 0 ? Number(normReq.areas.simplifyM) : AREAS.AREAS_SIMPLIFY_M;
  // Локальные наборы данных выбираются по пересечению bbox района боя с их extent.
  const localDataset = localTerrainDatasetsForBbox(bbox).length > 0;
  const reasonOf = (err) => ((err instanceof ByteCapExceededError || err?.code === "BYTE_CAP_EXCEEDED") ? "byte_cap_exceeded" : (err?.name === "AbortError" ? "aborted" : "network_error"));
  let areasResult;
  if (!areasEnabled) {
    areasResult = { source: "empty_areas", method: "disabled", fallback: false, fallbackReason: "disabled", zones: [], coverGrid: null, landCoverRaster: null, bytesFetched: 0 };
  } else if (offline) {
    areasResult = { source: "empty_areas", method: "none", fallback: true, fallbackReason: "offline", zones: [], coverGrid: null, landCoverRaster: null, bytesFetched: 0 };
  } else {
    areasResult = null;
    let rasterReason = null;
    if (landCoverFetcher !== false) {
      try {
        const fn = typeof landCoverFetcher === "function" ? landCoverFetcher : AREAS.fetchLandCoverCrop;
        const got = await fn(normReq, {
          fetchImpl, signal, byteCap: caps.landcover,
          fetchWithByteCap: (url, init) => fetchWithByteCap(url, init, { fetchImpl, byteCap: caps.landcover, signal, layer: "landcover" }),
        });
        const dims10 = AREAS.computeLandCoverGridDims(bbox, AREAS.LANDCOVER_RESOLUTION_M);
        let cols = dims10.cols;
        let rows = dims10.rows;
        let resM = AREAS.LANDCOVER_RESOLUTION_M;
        let landCoverRaster;
        if (got && got.raster && got.raster.values instanceof Uint8Array) {
          landCoverRaster = got.raster;
          cols = landCoverRaster.cols;
          rows = landCoverRaster.rows;
          resM = landCoverRaster.resolutionM;
        } else if (got && got.values) {
          cols = got.cols ?? cols_; rows = got.rows ?? rows_;
          resM = got.resolutionM ?? AREAS.LANDCOVER_RESOLUTION_M;
          const u8 = got.values instanceof Uint8Array ? got.values : Uint8Array.from(got.values, (v) => Number(v) & 255);
          if (u8.length !== cols * rows) throw new RangeError("Размер растра земного покрова не совпадает с сеткой");
          landCoverRaster = AREAS.createLandCoverRaster({ bbox, cols, rows, values: u8, resolutionM: resM, source: "landcover_raster" });
        } else if (got && (got instanceof Uint8Array || got instanceof ArrayBuffer || ArrayBuffer.isView(got))) {
          const decoded = await AREAS.decodeClassTiff(got);
          const u8 = AREAS.rasterToRequestGrid(decoded, cols, rows);
          landCoverRaster = AREAS.createLandCoverRaster({ bbox, cols, rows, values: u8, resolutionM: resM, source: "landcover_raster" });
        } else {
          throw new Error("Пустой ответ растра земного покрова");
        }
        const bytesFetched = Number(got?.bytesFetched) || 0;
        if (bytesFetched > caps.landcover) throw new ByteCapExceededError(caps.landcover, bytesFetched, "landcover");
        areasResult = {
          source: "online_network", method: "landcover_raster", fallback: false, fallbackReason: null,
          providerId: AREAS.LANDCOVER_PROVIDER_ID, providerVersion: AREAS.LANDCOVER_PROVIDER_VERSION,
          zones: [],
          landCoverRaster,
          coverGrid: Object.defineProperty({ cols, rows, bbox, resolutionM: resM }, "values", { value: landCoverRaster.values, enumerable: false, writable: false, configurable: true }),
          bytesFetched,
        };
      } catch (err) {
        if (throwOnByteCap && (err instanceof ByteCapExceededError || err?.code === "BYTE_CAP_EXCEEDED")) throw err;
        rasterReason = reasonOf(err);
      }
    } else {
      rasterReason = "disabled";
    }
    if (!areasResult) {
      try {
        let payload = null;
        let bytesFetched = 0;
        if (typeof areaFetcher === "function") {
          const got = await areaFetcher(normReq, {
            fetchImpl, signal, byteCap: caps.areas, overpassUrl,
            fetchWithByteCap: (url, init) => fetchWithByteCap(url, init, { fetchImpl, byteCap: caps.areas, signal, layer: "areas" }),
          });
          payload = got && typeof got === "object" && "payload" in got ? got.payload : got;
          bytesFetched = Number(got?.bytesFetched) || 0;
          if (bytesFetched > caps.areas) throw new ByteCapExceededError(caps.areas, bytesFetched, "areas");
        } else if (overpassIncludedAreas && overpassPayload) {
          payload = overpassPayload;
        } else if (roadsResult.source === "online_network" || overpassPayload) {
          // Дороги уже загружены отдельным запросом без областей — нужен запрос с областями.
          const got = await defaultOverpassRoadFetcher(normReq, {
            fetchImpl, signal, byteCap: caps.roads + caps.areas, overpassUrl, includeAreas: true,
          });
          payload = got.payload;
          bytesFetched = got.bytesFetched;
        } else {
          throw new Error("Запрос областей недоступен: " + (roadsResult.fallbackReason || "нет данных"));
        }
        if (!payload) throw new Error("Пустой ответ областей");
        const zones = AREAS.buildAreaZonesFromOsm(payload, normReq, { simplifyM });
        const landCoverRaster = zones.length
          ? AREAS.rasterizeZonesToLandCover(zones, bbox, { resolutionM: AREAS.LANDCOVER_RESOLUTION_M, source: "osm_areas_raster_10m" })
          : null;
        areasResult = {
          source: "online_network", method: "osm_areas", fallback: false, fallbackReason: null,
          rasterFallbackReason: rasterReason,
          providerId: "osm", providerVersion: "overpass",
          zones,
          landCoverRaster,
          coverGrid: landCoverRaster ? Object.defineProperty({ cols: landCoverRaster.cols, rows: landCoverRaster.rows, bbox, resolutionM: landCoverRaster.resolutionM }, "values", { value: landCoverRaster.values, enumerable: false, writable: false, configurable: true }) : null,
          bytesFetched,
        };
      } catch (err) {
        if (throwOnByteCap && (err instanceof ByteCapExceededError || err?.code === "BYTE_CAP_EXCEEDED")) throw err;
        areasResult = {
          source: "empty_areas", method: "none", fallback: true,
          fallbackReason: offline ? "offline" : reasonOf(err), rasterFallbackReason: rasterReason,
          errorMessage: err?.message || String(err), zones: [], coverGrid: null, landCoverRaster: null, bytesFetched: 0,
        };
      }
    }
  }
  areasResult.simplifyM = simplifyM;
  areasResult.localDataset = localDataset && areasResult.fallback === true;
  areasResult.forests = areasResult.zones.filter((z) => z.kind === "forest" || z.kind === "treeline");
  areasResult.buildings = areasResult.zones.filter((z) => z.kind === "building");
  if (areasResult.method === "landcover_raster" && areasResult.landCoverRaster) {
    const st = areasResult.landCoverRaster.countClasses();
    areasResult.pixelStats = st;
    areasResult.count = st.forest + st.builtup + st.wetland;
  } else {
    areasResult.count = areasResult.zones.length;
  }
  areasResult.labelRu = areasResult.source === "online_network"
    ? (areasResult.count ? BATTLE_AREAS_LABELS_RU.areas.loaded(areasResult.count) : BATTLE_AREAS_LABELS_RU.areas.empty)
    : areasResult.localDataset ? BATTLE_AREAS_LABELS_RU.areas.local
      : areasResult.fallbackReason === "offline" ? BATTLE_AREAS_LABELS_RU.areas.offline
        : areasResult.fallbackReason === "disabled" ? BATTLE_AREAS_LABELS_RU.areas.empty : BATTLE_AREAS_LABELS_RU.areas.failed;

  // ---------- 4. Слой почв ----------
  let soilResult;
  if (offline) {
    soilResult = { source: "local_theater_soil", fallbackReason: "offline", grid: null, bytesFetched: 0, labelRu: BATTLE_AREAS_LABELS_RU.soil.offline };
  } else {
    try {
      const fn = typeof soilFetcher === "function" ? soilFetcher : AREAS.fetchSoilCrop;
      const got = await fn(normReq, {
        fetchImpl, signal, byteCap: caps.soil,
        fetchWithByteCap: (url, init) => fetchWithByteCap(url, init, { fetchImpl, byteCap: caps.soil, signal, layer: "soil" }),
      });
      let values;
      let cols = cols_;
      let rows = rows_;
      if (got && got.values) {
        cols = got.cols ?? cols; rows = got.rows ?? rows;
        values = Array.from(got.values, (v) => Number(v));
      } else if (got && (got instanceof Uint8Array || got instanceof ArrayBuffer || ArrayBuffer.isView(got))) {
        values = AREAS.rasterToRequestGrid(await AREAS.decodeClassTiff(got), cols, rows);
      } else {
        throw new Error("Пустой ответ растра почв");
      }
      if (values.length !== cols * rows) throw new RangeError("Размер растра почв не совпадает с сеткой");
      const bytesFetched = Number(got?.bytesFetched) || 0;
      if (bytesFetched > caps.soil) throw new ByteCapExceededError(caps.soil, bytesFetched, "soil");
      soilResult = {
        source: "online_network", providerId: AREAS.SOIL_PROVIDER_ID, providerVersion: AREAS.SOIL_PROVIDER_VERSION,
        fallbackReason: null, grid: { cols, rows, bbox, values }, bytesFetched, labelRu: BATTLE_AREAS_LABELS_RU.soil.online,
      };
    } catch (err) {
      if (throwOnByteCap && (err instanceof ByteCapExceededError || err?.code === "BYTE_CAP_EXCEEDED")) throw err;
      soilResult = { source: "local_theater_soil", fallbackReason: reasonOf(err), errorMessage: err?.message || String(err), grid: null, bytesFetched: 0, labelRu: BATTLE_AREAS_LABELS_RU.soil.local };
    }
  }

  // Слой водных преград: OSM (из общих тайлов дорог или отдельного waterFetcher) + растр покрова
  const activeWaterFetcher = typeof waterFetcher === "function" ? waterFetcher : null;
  const waterElevFn = reliefResult.grid
    ? (pt) => sampleGridBilinear(reliefResult.grid, pt.lat, pt.lon)
    : (localTerrainDatasetsForBbox(bbox).length > 0
      ? (pt) => localDemElevationAt({ lat: pt.lat, lon: pt.lon })
      : () => FLAT_RELIEF_BASELINE_M);
  const waterSoilFn = (lat, lon) => {
    if (soilResult.grid) {
      const g = soilResult.grid;
      const c = Math.max(0, Math.min(g.cols - 1, Math.floor(((lon - bbox.lonMin) / (bbox.lonMax - bbox.lonMin || 1)) * g.cols)));
      const r = Math.max(0, Math.min(g.rows - 1, Math.floor(((bbox.latMax - lat) / (bbox.latMax - bbox.latMin || 1)) * g.rows)));
      const code = g.values[r * g.cols + c];
      const cls = AREAS.soilClassForWrb(code);
      if (cls) return cls;
    }
    return AREAS.getSoilLiteAtLatLon(lat, lon)?.soilClass ?? null;
  };

  let waterResult;
  if (offline) {
    waterResult = {
      source: "empty_water",
      fallbackReason: "offline",
      aborted: false,
      bytesFetched: 0,
      partial: false,
      tilesKept: null,
      tilesTotal: null,
      segments: [],
      crossings: [],
      labelRu: WATER.WATER_LABELS_RU.offline,
    };
  } else {
    try {
      let waterPayload = overpassPayload;
      let waterBytes = 0;
      let waterOnline = roadsResult.source === "online_network";
      if (typeof activeWaterFetcher === "function") {
        const wf = await activeWaterFetcher(normReq, {
          fetchImpl, signal, byteCap: roadsTotalCap, overpassUrl,
          fetchWithByteCap: (url, init) => fetchWithByteCap(url, init, { fetchImpl, byteCap: roadsTotalCap, signal, layer: "water" }),
        });
        waterPayload = wf && typeof wf === "object" && "payload" in wf ? wf.payload : wf;
        waterBytes = Number(wf?.bytesFetched) || 0;
        waterOnline = true;
      }
      const osmWater = waterPayload
        ? WATER.parseOsmWaterFeatures(waterPayload, normReq, { elevationAt: waterElevFn, soilAt: waterSoilFn })
        : { segments: [], fords: [] };
      const rasterWater = (osmWater.segments.length === 0 && areasResult.coverGrid)
        ? WATER.waterGridToSegments(areasResult.coverGrid.values, areasResult.coverGrid.cols, areasResult.coverGrid.rows, bbox, {
            elevationAt: waterElevFn, soilAt: waterSoilFn, rowOrder: "south_up",
          })
        : [];
      const allWaterSegs = [...osmWater.segments, ...rasterWater];
      const staticCrossings = [];
      const seenCross = new Set();
      for (const c of [...(roadsResult.bridgeCrossings || []), ...osmWater.fords]) {
        if (!c || seenCross.has(c.id)) continue;
        seenCross.add(c.id);
        staticCrossings.push(c);
      }
      if (waterOnline || rasterWater.length > 0) {
        const isPartial = Boolean(roadsResult.partial && typeof activeWaterFetcher !== "function");
        waterResult = {
          source: "online_network",
          fallbackReason: null,
          aborted: false,
          bytesFetched: waterBytes,
          partial: isPartial,
          tilesKept: typeof activeWaterFetcher === "function" ? null : roadsResult.tilesKept,
          tilesTotal: typeof activeWaterFetcher === "function" ? null : roadsResult.tilesTotal,
          segments: allWaterSegs,
          crossings: staticCrossings,
          labelRu: isPartial
            ? WATER.WATER_LABELS_RU.partial(roadsResult.tilesKept, roadsResult.tilesTotal)
            : (allWaterSegs.length > 0 ? WATER.WATER_LABELS_RU.loaded(allWaterSegs.length) : WATER.WATER_LABELS_RU.empty),
        };
      } else {
        waterResult = {
          source: "empty_water",
          fallbackReason: roadsResult.fallbackReason || "network_error",
          aborted: Boolean(roadsResult.aborted),
          bytesFetched: 0,
          partial: false,
          tilesKept: null,
          tilesTotal: null,
          segments: [],
          crossings: [],
          labelRu: WATER.WATER_LABELS_RU.failed,
        };
      }
    } catch (err) {
      if (throwOnByteCap && (err instanceof ByteCapExceededError || err?.code === "BYTE_CAP_EXCEEDED")) throw err;
      waterResult = {
        source: "empty_water",
        fallbackReason: reasonOf(err),
        errorMessage: err?.message || String(err),
        aborted: isAbortError(err, signal),
        bytesFetched: 0,
        partial: false,
        tilesKept: null,
        tilesTotal: null,
        segments: [],
        crossings: [],
        labelRu: WATER.WATER_LABELS_RU.failed,
      };
    }
  }

    const transport = typeof demCropFetcher === "function"
    ? (demCropFetcher === fetchTerrariumDemCrop ? "terrarium" : "custom")
    : (typeof demEndpoint === "string" ? "endpoint" : "terrarium");
  let zoom = null;
  if (transport === "terrarium") {
    try {
      zoom = request.zoom ?? planTerrariumTiles(normReq).z;
    } catch {
      zoom = null;
    }
  } else if (Number.isInteger(reliefResult.zoom)) {
    zoom = reliefResult.zoom;
  }
  let provider;
  if (reliefResult.source === "online_network") {
    provider = { id: reliefResult.providerId, version: reliefResult.providerVersion };
  } else if (transport === "terrarium") {
    provider = { id: TERRARIUM_PROVIDER_ID, version: zoom !== null ? terrariumProviderVersion(zoom) : "v1" };
  } else {
    provider = { id: demProviderId || "custom_dem", version: demProviderVersion || "1" };
  }

  return {
    version: BATTLE_TERRAIN_CONTRACT_VERSION,
    bbox,
    resolutionM,
    cols,
    rows,
    request: {
      provider,
      zoom,
      transport,
      roads: {
        classes: (normReq.roads?.highways || []).map(String),
        tags: [...roadTags].map(String),
      },
      areas: { simplifyM },
      overpassUrl,
      demEndpoint: typeof demEndpoint === "string" ? demEndpoint : null,
    },
    relief: reliefResult,
    roads: roadsResult,
    areas: areasResult,
    soil: soilResult,
    water: waterResult,
    labelsRu: {
      areas: areasResult.labelRu,
      soil: soilResult.labelRu,
      surfaces: roadsResult.source === "online_network"
        ? BATTLE_AREAS_LABELS_RU.surfaces.online(roadsResult.roadSegments.length)
        : BATTLE_AREAS_LABELS_RU.surfaces.empty,
      water: waterResult.labelRu,
    },
  };
}

function payloadHasAreas(payload) {
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.elements) ? payload.elements : [];
  return list.some((el) => el && el.tags && (el.tags.landuse !== undefined || el.tags.natural === "wood" || el.tags.place !== undefined) && !el.tags.highway);
}

// ------------------------------------------------------------------ синхронная среда боя createBattleTerrainEnv

/** Плоская базовая высота, когда рельеф не загружен и нет локального набора данных, м. */
export const FLAT_RELIEF_BASELINE_M = 0;
export const RELIEF_NOT_LOADED_LABEL_RU = "рельеф не загружен";

// Начинаем с 1_000_000, чтобы _demCacheId не пересекался с идентификаторами terrain_dem.js (1, 2, ...).
let nextBattleDemCacheId = 1_000_000;

function resolveLatLonFromPoint(p, defaultZone, defaultHemisphere) {
  if (p === null || p === undefined) return null;
  if (typeof p === "string") {
    const u = mgrsToUtm(p);
    return utmToLatLon(u.zone, u.hemisphere, u.eastingM, u.northingM);
  }
  if (typeof p === "object") {
    if (typeof p.lat === "number" && typeof p.lon === "number") return { lat: p.lat, lon: p.lon };
    if (p.position && p.position !== p) return resolveLatLonFromPoint(p.position, defaultZone, defaultHemisphere);
    if (p.pose && p.pose !== p) return resolveLatLonFromPoint(p.pose, defaultZone, defaultHemisphere);
    if (p.utm && typeof p.utm === "object") return resolveLatLonFromPoint(p.utm, defaultZone, defaultHemisphere);
    if (typeof p.mgrs === "string") return resolveLatLonFromPoint(p.mgrs, defaultZone, defaultHemisphere);
    const e = typeof p.eastingM === "number" ? p.eastingM : (typeof p.easting === "number" ? p.easting : null);
    const n = typeof p.northingM === "number" ? p.northingM : (typeof p.northing === "number" ? p.northing : null);
    if (e !== null && n !== null) {
      return utmToLatLon(p.zone ?? defaultZone, ((p.hemisphere === "N" || p.hemisphere === "S") ? p.hemisphere : resolveHemisphere(p.hemisphere ?? null, defaultHemisphere ?? null)), e, n);
    }
  }
  return null;
}

/**
 * Создаёт синхронную детерминированную среду местности боя без сетевых вызовов.
 * Совместима с physical_los.js (кэш _demCacheId), fow_istar.js (terrainBetween / terrain)
 * и maneuver_modes.js (roadSegments).
 */
export function createBattleTerrainEnv(loaded, options = {}) {
  // Без bbox район боя не определён: явная ошибка, никакого места по умолчанию.
  const rawBbox = loaded?.bbox ?? loaded?.relief?.grid?.bbox ?? options.bbox ?? null;
  if (!rawBbox) {
    throw new TypeError("createBattleTerrainEnv: требуется bbox района боя (loaded.bbox или options.bbox)");
  }
  const bbox = normalizeBbox(rawBbox);
  const aoGridFrame = createAoGridFrame(bbox);
  const centerUtm = latLonToUtm((bbox.latMin + bbox.latMax) / 2, (bbox.lonMin + bbox.lonMax) / 2);
  const defaultZone = options.zone ?? centerUtm.zone;
  const defaultHemisphere = ((options.hemisphere === "N" || options.hemisphere === "S") ? options.hemisphere : resolveHemisphere(options.hemisphere ?? null, centerUtm.hemisphere));
  const grid = loaded?.relief?.grid ?? null;
  // Локальная офлайн-модель рельефа применима только там, где есть локальный набор данных;
  // вне его extent без загруженного рельефа — плоская базовая высота (по умолчанию 0 м, options.flatElevationM),
  // а не рельеф другого места и не NaN; статус отдаётся в env.reliefStatus.
  const localReliefApplies = localTerrainDatasetsForBbox(bbox).length > 0;
  const flatBaselineM = Number.isFinite(options.flatElevationM) ? options.flatElevationM
    : (Number.isFinite(loaded?.flatElevationM) ? loaded.flatElevationM : FLAT_RELIEF_BASELINE_M);
  const flatFallback = !grid && typeof options.fallbackElevationAt !== "function" && !localReliefApplies;
  const fallbackElevationAt = typeof options.fallbackElevationAt === "function"
    ? options.fallbackElevationAt
    : (localReliefApplies ? localDemElevationAt : () => flatBaselineM);
  const finiteOrFlat = (z) => (Number.isFinite(z) ? z : flatBaselineM);
  const roadSegments = normalizeRoadSegmentsPrecision(loaded?.roads?.roadSegments || []);

  let demCacheId = nextBattleDemCacheId++;

  function elevationAtLatLon(lat, lon) {
    if (grid) return finiteOrFlat(sampleGridBilinear(grid, lat, lon));
    return finiteOrFlat(fallbackElevationAt({ lat, lon }));
  }

  function elevationAt(a, b) {
    if (typeof a === "number" && typeof b === "number") {
      const ll = utmToLatLon(defaultZone, defaultHemisphere, a, b);
      return elevationAtLatLon(ll.lat, ll.lon);
    }
    if (typeof a === "number" && (b === undefined || b === null)) return NaN;
    const target = (b !== undefined && b !== null && typeof b === "object") ? b : a;
    const ll = resolveLatLonFromPoint(target, defaultZone, defaultHemisphere);
    if (!ll) return flatBaselineM;
    return elevationAtLatLon(ll.lat, ll.lon);
  }

  elevationAt._demCacheId = demCacheId;
  elevationAt._flatFallback = flatFallback;
  elevationAt._demResolutionM = Number.isFinite(loaded?.resolutionM) && loaded.resolutionM > 0 ? loaded.resolutionM : null;
  // Максимальный возможный уклон на DEM-сетке (в градусах) для безопасного пропуска проверки бокового уклона.
  let maxDemSlopeDeg = null;
  if (grid && grid.elevations && grid.cols >= 2 && grid.rows >= 2 && bbox) {
    const midLat = (bbox.latMin + bbox.latMax) * 0.5;
    const dxM = ((bbox.lonMax - bbox.lonMin) * 111320 * Math.cos((midLat * Math.PI) / 180)) / (grid.cols - 1);
    const dyM = ((bbox.latMax - bbox.latMin) * 111320) / (grid.rows - 1);
    if (dxM > 0 && dyM > 0) {
      const invDx = 1 / dxM; const invDy = 1 / dyM;
      const elev = grid.elevations; const cols = grid.cols; const rows = grid.rows;
      let maxG2 = 0;
      for (let r = 0; r < rows - 1; r++) {
        const row0 = r * cols; const row1 = row0 + cols;
        for (let c = 0; c < cols - 1; c++) {
          const z00 = elev[row0 + c]; const z10 = elev[row0 + c + 1];
          const z01 = elev[row1 + c]; const z11 = elev[row1 + c + 1];
          const gx = Math.max(Math.abs(z10 - z00), Math.abs(z11 - z01)) * invDx;
          const gy = Math.max(Math.abs(z01 - z00), Math.abs(z11 - z10)) * invDy;
          const g2 = gx * gx + gy * gy;
          if (g2 > maxG2) maxG2 = g2;
        }
      }
      if (Number.isFinite(maxG2)) maxDemSlopeDeg = Math.atan(Math.sqrt(maxG2)) * (180 / Math.PI);
    }
  }
  elevationAt._demMaxSlopeDeg = maxDemSlopeDeg;
  elevationAt._reusePointSafe = true;
  setBattleElevationFrame(elevationAt, defaultZone, defaultHemisphere);

  let landCoverRaster = null;
  function terrainBetween(observer, target) {
    const oLl = resolveLatLonFromPoint(observer, defaultZone, defaultHemisphere);
    const tLl = resolveLatLonFromPoint(target, defaultZone, defaultHemisphere);
    const oU = oLl ? latLonToUtm(oLl.lat, oLl.lon, defaultZone) : null;
    const tU = tLl ? latLonToUtm(tLl.lat, tLl.lon, defaultZone) : null;
    const D = oU && tU ? Math.hypot(tU.eastingM - oU.eastingM, tU.northingM - oU.northingM) : 0;

    const fn = (x, p) => {
      if (p && typeof p === "object") {
        const ll = resolveLatLonFromPoint(p, defaultZone, defaultHemisphere);
        if (ll) return elevationAtLatLon(ll.lat, ll.lon);
      }
      if (oLl && tLl && typeof x === "number" && D > 0) {
        const f = clamp(x / D, 0, 1);
        return elevationAtLatLon(oLl.lat + (tLl.lat - oLl.lat) * f, oLl.lon + (tLl.lon - oLl.lon) * f);
      }
      if (oLl) return elevationAtLatLon(oLl.lat, oLl.lon);
      if (tLl) return elevationAtLatLon(tLl.lat, tLl.lon);
      return flatBaselineM;
    };
    fn._demCacheId = demCacheId;
    fn._reusePointSafe = true;
    return landCoverRaster ? { elevationAt: fn, landCoverRaster } : { elevationAt: fn };
  }

  function invalidateLosCache() {
    demCacheId = nextBattleDemCacheId++;
    elevationAt._demCacheId = demCacheId;
    clearLosCache();
    return demCacheId;
  }

  // ---------- леса и застройка ----------
  // Онлайн-зоны; при откате слоя и пересечении с локальным набором данных — локальные нарисованные зоны.
  const areasLoaded = loaded?.areas ?? null;
  const useLocal = Boolean(areasLoaded?.localDataset) && options.localDatasetZones !== false;
  const onlineZones = Array.isArray(areasLoaded?.zones) ? areasLoaded.zones : [];
  const areaZones = [...(useLocal ? AREAS.localAreaZonesForBbox(bbox) : []), ...onlineZones].map((z) => ({ ...z }));
  const forests = areaZones.filter((z) => z.kind === "forest" || z.kind === "treeline");
  const buildings = areaZones.filter((z) => z.kind === "building");
  const wetlands = areaZones.filter((z) => z.kind === "wetland" || z.kind === "swamp");

  // ---------- единая поячеечная выборка: 10 м растр покрова + почва ----------
  const coverGrid = areasLoaded?.coverGrid ?? null;
  landCoverRaster = areasLoaded?.landCoverRaster ?? null;
  if (!landCoverRaster && coverGrid && coverGrid.values) {
    landCoverRaster = AREAS.createLandCoverRaster({
      bbox: coverGrid.bbox ?? bbox,
      cols: coverGrid.cols,
      rows: coverGrid.rows,
      values: coverGrid.values,
      resolutionM: coverGrid.resolutionM ?? AREAS.LANDCOVER_RESOLUTION_M,
      source: areasLoaded?.method ?? "landcover_raster",
    });
  } else if (!landCoverRaster && areaZones.length > 0) {
    landCoverRaster = AREAS.rasterizeZonesToLandCover(areaZones, bbox, {
      resolutionM: AREAS.LANDCOVER_RESOLUTION_M,
      source: useLocal ? "local_areas_raster_10m" : "zones_raster_10m",
    });
  }
  const soilGrid = loaded?.soil?.grid ?? null;
  function cellIndex(grid, lat, lon) {
    const b = grid.bbox;
    const u = grid.cols > 1 ? Math.round(((lon - b.lonMin) / (b.lonMax - b.lonMin)) * (grid.cols - 1)) : 0;
    const v = grid.rows > 1 ? Math.round(((lat - b.latMin) / (b.latMax - b.latMin)) * (grid.rows - 1)) : 0;
    const c = Math.min(grid.cols - 1, Math.max(0, u));
    const r = Math.min(grid.rows - 1, Math.max(0, v));
    return r * grid.cols + c;
  }
  function inBbox(b, lat, lon) { return lat >= b.latMin && lat <= b.latMax && lon >= b.lonMin && lon <= b.lonMax; }

  function pointInZone(lat, lon, z) {
    const poly = z.polygon;
    if (!poly || poly.length < 3) return false;
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[i];
      const b = poly[j];
      if ((a.lat > lat) !== (b.lat > lat) && lon < ((b.lon - a.lon) * (lat - a.lat)) / (b.lat - a.lat) + a.lon) inside = !inside;
    }
    return inside;
  }

  // O(1) пространственный индекс для roadSurfaceNear и полигонального fallback landCoverAt.
  const midLatRad = ((bbox.latMin + bbox.latMax) * 0.5) * Math.PI / 180;
  const approxMLat = 111320;
  const approxMLon = Math.max(1000, 111320 * Math.cos(midLatRad));
  const roadGridN = 64;
  const roadGridSpanLon = Math.max(1e-9, bbox.lonMax - bbox.lonMin);
  const roadGridSpanLat = Math.max(1e-9, bbox.latMax - bbox.latMin);
  const roadBuckets = roadSegments.length ? new Array(roadGridN * roadGridN) : null;
  if (roadBuckets) {
    const cellHalfDiagM = 0.5 * Math.hypot((roadGridSpanLon / roadGridN) * approxMLon, (roadGridSpanLat / roadGridN) * approxMLat);
    for (let si = 0; si < roadSegments.length; si++) {
      const seg = roadSegments[si];
      const half = (Number(seg.widthM) > 0 ? Number(seg.widthM) : 5) / 2 + 1;
      const padLon = (half + 2) / approxMLon;
      const padLat = (half + 2) / approxMLat;
      const pts = seg.points;
      for (let i = 0; i + 1 < pts.length; i++) {
        const p0 = pts[i]; const p1 = pts[i + 1];
        const minLon = Math.min(p0.lon, p1.lon) - padLon;
        const maxLon = Math.max(p0.lon, p1.lon) + padLon;
        const minLat = Math.min(p0.lat, p1.lat) - padLat;
        const maxLat = Math.max(p0.lat, p1.lat) + padLat;
        const c0 = Math.max(0, Math.floor(((minLon - bbox.lonMin) / roadGridSpanLon) * roadGridN));
        const c1 = Math.min(roadGridN - 1, Math.floor(((maxLon - bbox.lonMin) / roadGridSpanLon) * roadGridN));
        const r0 = Math.max(0, Math.floor(((minLat - bbox.latMin) / roadGridSpanLat) * roadGridN));
        const r1 = Math.min(roadGridN - 1, Math.floor(((maxLat - bbox.latMin) / roadGridSpanLat) * roadGridN));
        const ax = (p0.lon - bbox.lonMin) * approxMLon, ay = (p0.lat - bbox.latMin) * approxMLat;
        const bx = (p1.lon - bbox.lonMin) * approxMLon, by = (p1.lat - bbox.latMin) * approxMLat;
        const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
        const limSq = (half + cellHalfDiagM + 2) ** 2;
        for (let r = r0; r <= r1; r++) {
          const cy = ((r + 0.5) / roadGridN) * roadGridSpanLat * approxMLat;
          const rowOff = r * roadGridN;
          for (let c = c0; c <= c1; c++) {
            const cx = ((c + 0.5) / roadGridN) * roadGridSpanLon * approxMLon;
            let t = l2 > 0 ? ((cx - ax) * dx + (cy - ay) * dy) / l2 : 0;
            if (t < 0) t = 0; else if (t > 1) t = 1;
            const rx = cx - (ax + dx * t), ry = cy - (ay + dy * t);
            if (rx * rx + ry * ry > limSq) continue;
            const gi = rowOff + c;
            let arr = roadBuckets[gi];
            if (!arr) { arr = []; roadBuckets[gi] = arr; }
            arr.push(si, i);
          }
        }
      }
    }
  }

  // Пространственный индекс полигонов при отсутствии растра coverGrid (Overpass-откат).
  const zoneGridN = 64;
  const zoneBuckets = !coverGrid && (buildings.length || forests.length || wetlands.length) ? new Array(zoneGridN * zoneGridN) : null;
  if (zoneBuckets) {
    const ordered = [
      ...wetlands.map((z) => ({ kind: "wetland", z })),
      ...buildings.map((z) => ({ kind: "building", z })),
      ...forests.map((z) => ({ kind: "forest", z })),
    ];
    for (let zi = 0; zi < ordered.length; zi++) {
      const poly = ordered[zi].z.polygon;
      if (!poly || poly.length < 3) continue;
      let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
      for (const p of poly) {
        if (p.lat < minLat) minLat = p.lat; if (p.lat > maxLat) maxLat = p.lat;
        if (p.lon < minLon) minLon = p.lon; if (p.lon > maxLon) maxLon = p.lon;
      }
      const c0 = Math.max(0, Math.floor(((minLon - bbox.lonMin) / roadGridSpanLon) * zoneGridN));
      const c1 = Math.min(zoneGridN - 1, Math.floor(((maxLon - bbox.lonMin) / roadGridSpanLon) * zoneGridN));
      const r0 = Math.max(0, Math.floor(((minLat - bbox.latMin) / roadGridSpanLat) * zoneGridN));
      const r1 = Math.min(zoneGridN - 1, Math.floor(((maxLat - bbox.latMin) / roadGridSpanLat) * zoneGridN));
      for (let r = r0; r <= r1; r++) {
        const rowOff = r * zoneGridN;
        for (let c = c0; c <= c1; c++) {
          const gi = rowOff + c;
          let arr = zoneBuckets[gi];
          if (!arr) { arr = []; zoneBuckets[gi] = arr; }
          arr.push(ordered[zi]);
        }
      }
    }
  }

  /** Класс земного покрова в точке: wetland | forest | building | open. */
  function landCoverAt(lat, lon) {
    if (landCoverRaster) {
      const k = landCoverRaster.landCoverAt(lat, lon);
      return k === "water" ? "open" : k;
    }
    if (coverGrid && inBbox(coverGrid.bbox, lat, lon)) {
      const v = coverGrid.values[cellIndex(coverGrid, lat, lon)];
      if (AREAS.isWetlandClass(v)) return "wetland";
      if (AREAS.isForestClass(v)) return "forest";
      if (AREAS.isBuiltupClass(v)) return "building";
      return "open";
    }
    if (zoneBuckets && inBbox(bbox, lat, lon)) {
      const c = Math.min(zoneGridN - 1, Math.max(0, Math.floor(((lon - bbox.lonMin) / roadGridSpanLon) * zoneGridN)));
      const r = Math.min(zoneGridN - 1, Math.max(0, Math.floor(((lat - bbox.latMin) / roadGridSpanLat) * zoneGridN)));
      const arr = zoneBuckets[r * zoneGridN + c];
      if (!arr) return "open";
      for (let i = 0; i < arr.length; i++) {
        if (pointInZone(lat, lon, arr[i].z)) return arr[i].kind;
      }
      return "open";
    }
    for (const z of wetlands) if (pointInZone(lat, lon, z)) return "wetland";
    for (const z of buildings) if (pointInZone(lat, lon, z)) return "building";
    for (const z of forests) if (pointInZone(lat, lon, z)) return "forest";
    return "open";
  }

  function roadSurfaceNear(lat, lon) {
    if (!roadBuckets || !inBbox(bbox, lat, lon)) return null;
    const c = Math.min(roadGridN - 1, Math.max(0, Math.floor(((lon - bbox.lonMin) / roadGridSpanLon) * roadGridN)));
    const r = Math.min(roadGridN - 1, Math.max(0, Math.floor(((lat - bbox.latMin) / roadGridSpanLat) * roadGridN)));
    const arr = roadBuckets[r * roadGridN + c];
    if (!arr) return null;
    const mLat = 111320;
    const mLon = 111320 * Math.cos(lat * Math.PI / 180);
    for (let k = 0; k < arr.length; k += 2) {
      const seg = roadSegments[arr[k]];
      const i = arr[k + 1];
      const half = (Number(seg.widthM) > 0 ? Number(seg.widthM) : 5) / 2 + 1;
      const pts = seg.points;
      const ax = (pts[i].lon - lon) * mLon, ay = (pts[i].lat - lat) * mLat;
      const bx = (pts[i + 1].lon - lon) * mLon, by = (pts[i + 1].lat - lat) * mLat;
      const dx = bx - ax, dy = by - ay;
      const l2 = dx * dx + dy * dy;
      let t = l2 > 0 ? -(ax * dx + ay * dy) / l2 : 0;
      t = Math.max(0, Math.min(1, t));
      if (Math.hypot(ax + dx * t, ay + dy * t) <= half) return seg.surface;
    }
    return null;
  }

  const LANDCOVER_SPEED = Object.freeze({
    forest: { infantry: 0.65, wheeled: 0.24, tracked: 0.41 },
    building: { infantry: 0.74, wheeled: 0.8, tracked: 0.65 },
    wetland: { infantry: 0.35, wheeled: 0.1, tracked: 0.24 }, // допущение: болото резко снижает скорость колёсной техники
  });

  /**
   * Единая выборка для стоимости движения.
   * groundLookup(point, opts?) → { lat, lon, landCover, surface, roadSurface, soilClass, soilSource, trafficability }
   * trafficability — таблица сезон × класс подвижности, почва × множитель покрова.
   */
  function groundLookup(point, opts = {}) {
    const ll = typeof point === "number" && typeof opts === "number"
      ? utmToLatLon(defaultZone, defaultHemisphere, point, opts)
      : AREAS.pointToLatLon(point, defaultZone, defaultHemisphere);
    if (!ll) return null;
    const { lat, lon } = ll;
    const landCover = landCoverAt(lat, lon);
    const roadSurface = roadSurfaceNear(lat, lon);
    let soil = null;
    let soilSource = "local_theater_soil";
    if (soilGrid && inBbox(soilGrid.bbox, lat, lon)) {
      const cls = AREAS.soilClassForWrb(soilGrid.values[cellIndex(soilGrid, lat, lon)]);
      if (cls) { soil = AREAS.soilRecordForClass(cls); soilSource = "online_network"; }
    }
    if (!soil) {
      const lite = AREAS.getSoilLiteAtLatLon(lat, lon);
      soil = { soilClass: lite.soilClass, trafficability: lite.trafficability };
    }
    const mult = !roadSurface && LANDCOVER_SPEED[landCover] ? LANDCOVER_SPEED[landCover] : null;
    const trafficability = {};
    for (const season of ["dry", "wet_rasputitsa", "frozen"]) {
      const src = soil.trafficability?.[season] ?? {};
      trafficability[season] = {};
      for (const k of ["infantry", "wheeled", "tracked"]) {
        const base = typeof src[k] === "number" ? src[k] : 1;
        trafficability[season][k] = Math.round(base * (mult ? mult[k] : 1) * 1000) / 1000;
      }
    }
    const surface = roadSurface ?? (landCover === "wetland" ? "wetland" : landCover === "forest" ? "forest" : landCover === "building" ? "urban_light" : "open_field");
    return { lat, lon, landCover, surface, roadSurface, soilClass: soil.soilClass, soilSource, trafficability };
  }

  /** Для maneuver_modes: env.soilAt → объект с trafficability (почва × покров). */
  function soilAt(lat, lon) {
    const g = groundLookup({ lat, lon });
    if (!g) return null;
    return { soilClass: g.soilClass, trafficability: g.trafficability, landCover: g.landCover, source: g.soilSource };
  }

  /** Для maneuver_modes: env.surfaceAt → класс покрытия (дорога, иначе лес / urban_light / open_field). */
  function surfaceAt(lat, lon) {
    const g = groundLookup({ lat, lon });
    return g ? g.surface : null;
  }

  // Полигоны для terrain_dem (coverAt, LOS по env.obstacles) в сетке AO боя (зона/полушарие по центру bbox).
  const toDemGridPolygon = (poly) => (Array.isArray(poly) ? poly.map((q) => {
    if (typeof q.lat === "number" && typeof q.lon === "number" && q.zone !== aoGridFrame.zone) {
      const g = latLonToUtm(q.lat, q.lon, { zone: aoGridFrame.zone });
      return { ...q, eastingM: g.eastingM, northingM: g.northingM, easting: g.eastingM, northing: g.northingM, zone: aoGridFrame.zone, hemisphere: aoGridFrame.hemisphere };
    }
    return q;
  }) : poly);
  const env = {
    elevationAt,
    terrain: { elevationAt },
    terrainBetween,
    losTerrain: terrainBetween,
    roadSegments,
    bbox,
    resolutionM: loaded?.resolutionM ?? null,
    utmZone: defaultZone,
    utmHemisphere: defaultHemisphere,
    aoGridFrame,
    sources: {
      relief: loaded?.relief?.source ?? "local_terrain_dem",
      roads: loaded?.roads?.source ?? "empty_roads",
      areas: areasLoaded?.source ?? "empty_areas",
      soil: loaded?.soil?.source ?? "local_theater_soil",
    },
    labelsRu: {
      relief: loaded?.relief?.labelRu ?? BATTLE_TERRAIN_LABELS_RU.relief.local_terrain_dem,
      roads: loaded?.roads?.labelRu ?? BATTLE_TERRAIN_LABELS_RU.roads.empty_roads,
      areas: areasLoaded?.labelRu ?? BATTLE_AREAS_LABELS_RU.areas.offline,
      soil: loaded?.soil?.labelRu ?? BATTLE_AREAS_LABELS_RU.soil.local,
      surfaces: loaded?.labelsRu?.surfaces ?? BATTLE_AREAS_LABELS_RU.surfaces.empty,
      water: loaded?.water?.labelRu ?? loaded?.labelsRu?.water ?? WATER.WATER_LABELS_RU.offline,
    },
    areasMethod: areasLoaded?.method ?? "none",
    zones: areaZones,
    forests,
    buildings,
    wetlands,
    coverAreas: [...forests].map((z) => ({ id: z.id, polygon: z.polygon, cover: "forest" })),
    obstacles: [
      ...buildings.map((z) => ({ id: z.id, type: "urban", polygon: toDemGridPolygon(z.polygon), heightM: z.heightM ?? 8 })),
      ...forests.map((z) => ({ id: z.id, type: "forest", polygon: toDemGridPolygon(z.polygon), heightM: z.heightM ?? 15, density: z.density ?? 1 })),
    ],
    invalidateLosCache,
    getDemCacheId: () => demCacheId,
  };
  env.coverZones = env.coverAreas;
  // Статус рельефа: flatFallback — плоская базовая высота вместо незагруженного рельефа («рельеф не загружен»).
  env.reliefStatus = {
    loaded: Boolean(grid) || typeof options.fallbackElevationAt === "function" || localReliefApplies,
    flatFallback,
    baselineM: flatBaselineM,
    source: grid ? (loaded?.relief?.source ?? "dem_grid") : (typeof options.fallbackElevationAt === "function" ? "custom_fallback" : (localReliefApplies ? "local_terrain_dem" : "flat_fallback")),
    labelRu: flatFallback ? RELIEF_NOT_LOADED_LABEL_RU : (loaded?.relief?.labelRu ?? BATTLE_TERRAIN_LABELS_RU.relief.local_terrain_dem),
  };
  env.scene = { buildings, forests, wetlands };
  env.groundLookup = groundLookup;
  // Почвы/покров подключаются к стоимости движения только если есть данные слоя;
  // без них env не задаёт soilAt/surfaceAt и поведение прежнее.
  env.landCoverRaster = landCoverRaster;
  env.classAt = landCoverRaster ? landCoverRaster.classAt : () => 0;
  env.isForestAt = landCoverRaster ? landCoverRaster.isForestAt : () => false;
  env.isWetlandAt = landCoverRaster ? landCoverRaster.isWetlandAt : () => false;
  env.isBuiltupAt = landCoverRaster ? landCoverRaster.isBuiltupAt : () => false;
  env.coverAt = (pos, eng = env.engineeringState) => terrainDemCoverAt(pos, env, eng);
  if (soilGrid || landCoverRaster || coverGrid || areaZones.length) {
    env.soilAt = soilAt;
    env.surfaceAt = surfaceAt;
  }
  if (areaZones.length) {
    const internal = areaZones.map((z) => {
      // Внутренние полигоны terrain_dem.coverAt — в сетке AO боя (env.aoGridFrame), перевод по lat/lon.
      const poly = z.polygon ? z.polygon.map((q) => {
        if (typeof q.lat === "number" && typeof q.lon === "number") {
          const g = latLonToUtm(q.lat, q.lon, { zone: aoGridFrame.zone });
          return { e: g.eastingM, n: g.northingM };
        }
        return { e: q.eastingM ?? q.easting, n: q.northingM ?? q.northing };
      }) : null;
      let minE = Infinity, maxE = -Infinity, minN = Infinity, maxN = -Infinity;
      for (const q of poly ?? []) {
        if (q.e < minE) minE = q.e; if (q.e > maxE) maxE = q.e;
        if (q.n < minN) minN = q.n; if (q.n > maxN) maxN = q.n;
      }
      return { ...z, _poly: poly, _line: null, _minE: minE, _maxE: maxE, _minN: minN, _maxN: maxN };
    });
    Object.defineProperty(env, "_zones", { value: internal, enumerable: false, writable: true });
  }
  const waterSegments = Array.isArray(loaded?.water?.segments) ? loaded.water.segments : [];
  const waterCrossings = Array.isArray(loaded?.water?.crossings) ? loaded.water.crossings : [];
  env.waterSegments = waterSegments;
  env.waterCrossings = waterCrossings;
  env.water = {
    source: loaded?.water?.source ?? "empty_water",
    labelRu: loaded?.water?.labelRu ?? WATER.WATER_LABELS_RU.offline,
    segments: waterSegments,
    crossings: waterCrossings,
  };
  env.registerCrossing = (spec) => WATER.registerCrossing(env, spec);
  env.removeCrossing = (id) => WATER.removeCrossing(env, id);
  env.listCrossings = (opts) => WATER.listCrossings(env, opts);
  return env;
}
