// Онлайн-загрузка рельефа и дорожной сети для района боя (bbox из getSandboxReliefRequest).
// Чистый ES-модуль без DOM, детерминированный, без Math.random и без ключей API.
// Рельеф: подключаемый crop-загрузчик (setDemCropFetcher) — только вырезка по bbox и заданному шагу,
// без скачивания целых тайлов. Дороги: один сжатый POST-запрос Overpass по bbox с фильтрацией классов
// и тегов и преобразованием через buildSandboxRoadSegments.
// Кэш: IndexedDB / localStorage / инъектируемое хранилище; больший кэшированный район покрывает меньший.
// При отказе/офлайне/превышении лимита байт — откат по каждому слою отдельно (локальный terrain_dem / пустые дороги).

import { elevationAt as localDemElevationAt } from "./terrain_dem.js";
import { buildSandboxRoadSegments } from "./sandbox_deployment.js";
import { latLonToUtm, utmToLatLon, mgrsToUtm } from "./mgrs.js";
import { clearLosCache } from "./physical_los.js";
import {
  TERRARIUM_PROVIDER_ID,
  chooseTerrariumZoom,
  terrariumProviderVersion,
  terrariumReliefLabelRu,
  fetchTerrariumDemCrop,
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
export const BATTLE_TERRAIN_COMPACT_FORMAT = "battle_terrain_compact_v1";

export const DEFAULT_DEM_BYTE_CAP = 2 * 1024 * 1024;
export const DEFAULT_ROADS_BYTE_CAP = 4 * 1024 * 1024;
export const DEFAULT_OVERPASS_URL = "https://overpass-api.de/api/interpreter";
export const DEFAULT_ROAD_TAGS = Object.freeze(["highway", "surface", "bridge", "lanes"]);

// Пользовательские подписи на русском без упоминания сторонних сервисов/продуктов.
export const BATTLE_TERRAIN_LABELS_RU = Object.freeze({
  relief: Object.freeze({
    online_cache: "онлайн-рельеф (кэш)",
    online_network: "онлайн-рельеф",
    local_terrain_dem: "локальная модель рельефа",
    snapshot: "сохранённый рельеф боя",
  }),
  roads: Object.freeze({
    online_cache: "дорожная сеть (кэш)",
    online_network: "дорожная сеть (онлайн)",
    empty_roads: "без дорожной сети",
    snapshot: "сохранённая дорожная сеть боя",
  }),
});

// ------------------------------------------------------------------ вспомогательные утилиты

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const round6 = (v) => Math.round(v * 1e6) / 1e6;
const fmt6 = (v) => Number(v).toFixed(6);

function fnv1a32Hex(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

const B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_REV = (() => {
  const lut = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64_CHARS.length; i++) lut[B64_CHARS.charCodeAt(i)] = i;
  return lut;
})();

function bytesToBase64(bytes) {
  let out = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const a = bytes[i];
    const b = i + 1 < len ? bytes[i + 1] : 0;
    const c = i + 2 < len ? bytes[i + 2] : 0;
    const tri = (a << 16) | (b << 8) | c;
    out += B64_CHARS[(tri >>> 18) & 63];
    out += B64_CHARS[(tri >>> 12) & 63];
    out += i + 1 < len ? B64_CHARS[(tri >>> 6) & 63] : "=";
    out += i + 2 < len ? B64_CHARS[tri & 63] : "=";
  }
  return out;
}

function base64ToBytes(b64) {
  const clean = String(b64).replace(/\s+/g, "");
  const len = clean.length;
  let pad = 0;
  if (len >= 1 && clean[len - 1] === "=") pad++;
  if (len >= 2 && clean[len - 2] === "=") pad++;
  const outLen = Math.floor((len * 3) / 4) - pad;
  const out = new Uint8Array(Math.max(0, outLen));
  let j = 0;
  for (let i = 0; i < len; i += 4) {
    const c0 = B64_REV[clean.charCodeAt(i)] ?? 0;
    const c1 = B64_REV[clean.charCodeAt(i + 1)] ?? 0;
    const c2 = i + 2 < len && clean[i + 2] !== "=" ? (B64_REV[clean.charCodeAt(i + 2)] ?? 0) : 0;
    const c3 = i + 3 < len && clean[i + 3] !== "=" ? (B64_REV[clean.charCodeAt(i + 3)] ?? 0) : 0;
    const tri = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (j < outLen) out[j++] = (tri >>> 16) & 255;
    if (j < outLen) out[j++] = (tri >>> 8) & 255;
    if (j < outLen) out[j++] = tri & 255;
  }
  return out;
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

function bboxToKeyPart(bbox) {
  return `${fmt6(bbox.latMin)},${fmt6(bbox.lonMin)},${fmt6(bbox.latMax)},${fmt6(bbox.lonMax)}`;
}

function parseBboxKeyPart(part) {
  const nums = String(part).split(",").map(Number);
  if (nums.length !== 4 || !nums.every(Number.isFinite)) return null;
  return { latMin: nums[0], lonMin: nums[1], latMax: nums[2], lonMax: nums[3] };
}

function bboxContains(outer, inner, eps = 1e-7) {
  return outer.latMin <= inner.latMin + eps
    && outer.latMax >= inner.latMax - eps
    && outer.lonMin <= inner.lonMin + eps
    && outer.lonMax >= inner.lonMax - eps;
}

export function hashRoadFilter(highways = [], tags = DEFAULT_ROAD_TAGS) {
  const hw = [...new Set((Array.isArray(highways) ? highways : []).map(String))].sort();
  const tg = [...new Set((Array.isArray(tags) ? tags : DEFAULT_ROAD_TAGS).map(String))].sort();
  return fnv1a32Hex(hw.join(",") + "|" + tg.join(","));
}

export function buildDemCacheKey(provider, version, bbox, resolutionM) {
  const b = normalizeBbox(bbox);
  const res = Math.max(1, Math.round(Number(resolutionM) || 180));
  return `dem|v1|${String(provider || "unknown")}|${String(version || "1")}|${bboxToKeyPart(b)}|${res}`;
}

export function buildRoadsCacheKey(bbox, highways, tags = DEFAULT_ROAD_TAGS) {
  const b = normalizeBbox(bbox);
  return `roads|v1|osm|${bboxToKeyPart(b)}|${hashRoadFilter(highways, tags)}`;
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
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    if (!res || (typeof res.ok === "boolean" && !res.ok)) {
      const status = res?.status ?? 0;
      throw new Error(`Сетевая ошибка (${layer}): HTTP ${status}`);
    }
    return await readResponseWithByteCap(res, byteCap, controller, layer);
  } finally {
    if (signal) signal.removeEventListener("abort", onParentAbort);
  }
}

// ------------------------------------------------------------------ адаптер кэша (IndexedDB / localStorage / память)

export function createMemoryTerrainStorage() {
  const map = new Map();
  return {
    get: (k) => (map.has(k) ? map.get(k) : null),
    set: (k, v) => { map.set(k, v); },
    keys: () => [...map.keys()],
    delete: (k) => map.delete(k),
    clear: () => map.clear(),
    get size() { return map.size; },
  };
}

function createLocalStorageAdapter(ls) {
  return {
    async get(key) {
      try {
        const raw = ls.getItem(key);
        return raw ? JSON.parse(raw) : null;
      } catch {
        return null;
      }
    },
    async set(key, value) {
      try {
        ls.setItem(key, JSON.stringify(value));
      } catch { /* квота localStorage */ }
    },
    async keys() {
      const out = [];
      for (let i = 0; i < ls.length; i++) {
        const k = ls.key(i);
        if (k && (k.startsWith("dem|v1|") || k.startsWith("roads|v1|"))) out.push(k);
      }
      return out;
    },
  };
}

function createIndexedDbAdapter(idb) {
  const DB_NAME = "frago_battle_terrain_cache";
  const STORE = "entries";
  let dbPromise = null;
  function openDb() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = idb.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return dbPromise;
  }
  return {
    async get(key) {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readonly");
        const r = tx.objectStore(STORE).get(key);
        r.onsuccess = () => resolve(r.result ?? null);
        r.onerror = () => reject(r.error);
      });
    },
    async set(key, value) {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readwrite");
        const r = tx.objectStore(STORE).put(value, key);
        r.onsuccess = () => resolve();
        r.onerror = () => reject(r.error);
      });
    },
    async keys() {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readonly");
        const r = tx.objectStore(STORE).getAllKeys();
        r.onsuccess = () => resolve(Array.isArray(r.result) ? r.result.map(String) : []);
        r.onerror = () => reject(r.error);
      });
    },
  };
}

function resolveStorageAdapter(storageOpt) {
  if (storageOpt === null || storageOpt === false) return null;
  if (storageOpt) {
    if (storageOpt instanceof Map) {
      return {
        async get(k) { return storageOpt.has(k) ? storageOpt.get(k) : null; },
        async set(k, v) { storageOpt.set(k, v); },
        async keys() { return [...storageOpt.keys()].map(String); },
      };
    }
    if (typeof storageOpt.get === "function" && typeof storageOpt.set === "function") {
      return {
        async get(k) { return await storageOpt.get(k); },
        async set(k, v) { return await storageOpt.set(k, v); },
        async keys() { return typeof storageOpt.keys === "function" ? [...await storageOpt.keys()].map(String) : []; },
      };
    }
    if (typeof storageOpt.getItem === "function" && typeof storageOpt.setItem === "function") {
      return createLocalStorageAdapter(storageOpt);
    }
  }
  if (typeof globalThis.indexedDB !== "undefined" && globalThis.indexedDB) {
    return createIndexedDbAdapter(globalThis.indexedDB);
  }
  if (typeof globalThis.localStorage !== "undefined" && globalThis.localStorage) {
    return createLocalStorageAdapter(globalThis.localStorage);
  }
  return null;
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

function int16ToBase64LE(int16) {
  const bytes = new Uint8Array(int16.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < int16.length; i++) view.setInt16(i * 2, int16[i], true);
  return bytesToBase64(bytes);
}

function base64LEToFloat32(b64, count, offsetM, scaleM) {
  const bytes = base64ToBytes(b64);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const q = i * 2 + 1 < bytes.byteLength ? view.getInt16(i * 2, true) : 0;
    out[i] = Math.round((offsetM + q * scaleM) * 1000) / 1000;
  }
  return out;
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

function cropDemGrid(sourceGrid, targetBbox, targetCols, targetRows, targetResolutionM) {
  const raw = new Float32Array(targetCols * targetRows);
  const dLat = targetBbox.latMax - targetBbox.latMin;
  const dLon = targetBbox.lonMax - targetBbox.lonMin;
  for (let r = 0; r < targetRows; r++) {
    const lat = targetRows > 1 ? targetBbox.latMin + (dLat * r) / (targetRows - 1) : (targetBbox.latMin + targetBbox.latMax) / 2;
    for (let c = 0; c < targetCols; c++) {
      const lon = targetCols > 1 ? targetBbox.lonMin + (dLon * c) / (targetCols - 1) : (targetBbox.lonMin + targetBbox.lonMax) / 2;
      raw[r * targetCols + c] = sampleGridBilinear(sourceGrid, lat, lon);
    }
  }
  const q = quantizeGridToInt16(raw);
  return {
    bbox: normalizeBbox(targetBbox),
    cols: targetCols,
    rows: targetRows,
    resolutionM: targetResolutionM,
    offsetM: q.offsetM,
    scaleM: q.scaleM,
    elevations: q.restored,
  };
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

function clipSegmentToBbox(a, b, box) {
  let t0 = 0;
  let t1 = 1;
  const dx = b.lon - a.lon;
  const dy = b.lat - a.lat;
  for (const [p, q] of [
    [-dx, a.lon - box.lonMin],
    [dx, box.lonMax - a.lon],
    [-dy, a.lat - box.latMin],
    [dy, box.latMax - a.lat],
  ]) {
    if (p === 0) {
      if (q < 0) return null;
    } else {
      const t = q / p;
      if (p < 0) {
        if (t > t1) return null;
        if (t > t0) t0 = t;
      } else {
        if (t < t0) return null;
        if (t < t1) t1 = t;
      }
    }
  }
  const at = (t) => (t === 0 ? { lat: round6(a.lat), lon: round6(a.lon) }
    : t === 1 ? { lat: round6(b.lat), lon: round6(b.lon) }
      : { lat: round6(a.lat + dy * t), lon: round6(a.lon + dx * t) });
  return [at(t0), at(t1)];
}

function clipRoadSegmentsToBbox(segments, bbox) {
  const out = [];
  const same = (a, b) => a.lat === b.lat && a.lon === b.lon;
  for (const s of segments) {
    if (!s || !Array.isArray(s.points) || s.points.length < 2) continue;
    let cur = null;
    const flush = () => {
      if (cur && cur.length >= 2) {
        const item = { points: cur, surface: s.surface, widthM: s.widthM, highway: s.highway };
        if (s.bridge) item.bridge = true;
        out.push(item);
      }
      cur = null;
    };
    for (let i = 0; i + 1 < s.points.length; i++) {
      const cl = clipSegmentToBbox(s.points[i], s.points[i + 1], bbox);
      if (!cl || same(cl[0], cl[1])) { flush(); continue; }
      if (cur && same(cur[cur.length - 1], cl[0])) cur.push(cl[1]);
      else { flush(); cur = [cl[0], cl[1]]; }
    }
    flush();
  }
  return out;
}

// ------------------------------------------------------------------ провайдеры DEM и Overpass

let customDemCropFetcher = null;
let customDemProviderMeta = null;
let customRoadAreaFetcher = null;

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

export function buildOverpassRoadQuery(request) {
  const b = normalizeBbox(request.bbox);
  const rawHw = Array.isArray(request.roads?.highways) && request.roads.highways.length
    ? request.roads.highways
    : ["motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential", "track", "service"];
  const safeHw = rawHw.filter((h) => /^[a-z0-9_]+$/i.test(String(h)));
  const hwPattern = safeHw.join("|");
  const bboxStr = `${fmt6(b.latMin)},${fmt6(b.lonMin)},${fmt6(b.latMax)},${fmt6(b.lonMax)}`;
  return `[out:json][timeout:25];way["highway"~"^(${hwPattern})$"](${bboxStr});out geom qt;`;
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

async function defaultOverpassRoadFetcher(request, ctx) {
  const query = buildOverpassRoadQuery(request);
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
    { fetchImpl: ctx.fetchImpl, byteCap: ctx.byteCap, signal: ctx.signal, layer: "roads" },
  );
  const text = new TextDecoder("utf-8").decode(bytes);
  const json = JSON.parse(text);
  return { payload: json, bytesFetched: byteLength };
}

// ------------------------------------------------------------------ работа с кэшем (поиск точного и большего района)

async function findCachedDem(storage, request, preferredProvider, preferredVersion) {
  if (!storage) return null;
  const reqBbox = normalizeBbox(request.bbox);
  const reqRes = Math.max(1, Math.round(Number(request.resolutionM) || 180));

  // 1. Точное совпадение ключа (если известен провайдер)
  if (preferredProvider && preferredProvider !== "unconfigured") {
    const exactKey = buildDemCacheKey(preferredProvider, preferredVersion, reqBbox, reqRes);
    const exact = await storage.get(exactKey);
    if (exact && exact.elevationsInt16B64) {
      const grid = deserializeDemGridCompact(exact);
      return { key: exactKey, grid, providerId: exact.providerId, providerVersion: exact.providerVersion };
    }
  }

  // 2. Поиск большего кэшированного района с шагом <= запрошенного
  const keys = await storage.keys();
  let best = null;
  for (const k of keys) {
    if (!k.startsWith("dem|v1|")) continue;
    const parts = k.split("|");
    if (parts.length !== 6) continue;
    const [, , provider, ver, bboxPart, resStr] = parts;
    const cachedBbox = parseBboxKeyPart(bboxPart);
    const cachedRes = Number(resStr);
    if (!cachedBbox || !Number.isFinite(cachedRes)) continue;
    if (cachedRes > reqRes) continue;
    if (!bboxContains(cachedBbox, reqBbox)) continue;
    const area = (cachedBbox.latMax - cachedBbox.latMin) * (cachedBbox.lonMax - cachedBbox.lonMin);
    const sameProv = preferredProvider && provider === preferredProvider ? 1 : 0;
    if (!best || sameProv > best.sameProv || (sameProv === best.sameProv && (cachedRes < best.cachedRes || (cachedRes === best.cachedRes && area < best.area)))) {
      best = { key: k, provider, ver, cachedBbox, cachedRes, area, sameProv };
    }
  }
  if (!best) return null;
  const entry = await storage.get(best.key);
  if (!entry || !entry.elevationsInt16B64) return null;
  const fullGrid = deserializeDemGridCompact(entry);
  const exactMatch = Math.abs(best.cachedBbox.latMin - reqBbox.latMin) < 1e-7
    && Math.abs(best.cachedBbox.latMax - reqBbox.latMax) < 1e-7
    && Math.abs(best.cachedBbox.lonMin - reqBbox.lonMin) < 1e-7
    && Math.abs(best.cachedBbox.lonMax - reqBbox.lonMax) < 1e-7
    && fullGrid.cols === request.cols
    && fullGrid.rows === request.rows;
  const grid = exactMatch
    ? fullGrid
    : cropDemGrid(fullGrid, reqBbox, request.cols, request.rows, reqRes);
  return {
    key: best.key,
    grid,
    providerId: entry.providerId || best.provider,
    providerVersion: entry.providerVersion || best.ver,
    croppedFromLarger: !exactMatch,
  };
}

async function findCachedRoads(storage, request) {
  if (!storage) return null;
  const reqBbox = normalizeBbox(request.bbox);
  const highways = request.roads?.highways || [];
  const tags = request.roads?.tags || DEFAULT_ROAD_TAGS;
  const hash = hashRoadFilter(highways, tags);
  const exactKey = buildRoadsCacheKey(reqBbox, highways, tags);

  const exact = await storage.get(exactKey);
  if (exact && Array.isArray(exact.compactRoads)) {
    return {
      key: exactKey,
      roadSegments: deserializeRoadsCompact(exact.compactRoads),
      croppedFromLarger: false,
    };
  }

  const keys = await storage.keys();
  let best = null;
  for (const k of keys) {
    if (!k.startsWith("roads|v1|osm|")) continue;
    const parts = k.split("|");
    if (parts.length !== 5) continue;
    const [, , , bboxPart, keyHash] = parts;
    if (keyHash !== hash) continue;
    const cachedBbox = parseBboxKeyPart(bboxPart);
    if (!cachedBbox || !bboxContains(cachedBbox, reqBbox)) continue;
    const area = (cachedBbox.latMax - cachedBbox.latMin) * (cachedBbox.lonMax - cachedBbox.lonMin);
    if (!best || area < best.area) best = { key: k, cachedBbox, area };
  }
  if (!best) return null;
  const entry = await storage.get(best.key);
  if (!entry || !Array.isArray(entry.compactRoads)) return null;
  const allSegments = deserializeRoadsCompact(entry.compactRoads);
  const clipped = clipRoadSegmentsToBbox(allSegments, reqBbox);
  return { key: best.key, roadSegments: clipped, croppedFromLarger: true };
}

// ------------------------------------------------------------------ компактная сериализация для детерминированных повторов

function serializeDemGridCompact(grid, providerId, providerVersion) {
  const q = quantizeGridToInt16(grid.elevations);
  return {
    bbox: normalizeBbox(grid.bbox),
    cols: grid.cols,
    rows: grid.rows,
    resolutionM: grid.resolutionM,
    offsetM: q.offsetM,
    scaleM: q.scaleM,
    providerId: String(providerId || "unknown"),
    providerVersion: String(providerVersion || "1"),
    elevationsInt16B64: int16ToBase64LE(q.int16),
  };
}

function deserializeDemGridCompact(compact) {
  const count = compact.cols * compact.rows;
  const elevations = base64LEToFloat32(compact.elevationsInt16B64, count, compact.offsetM, compact.scaleM);
  return {
    bbox: normalizeBbox(compact.bbox),
    cols: compact.cols,
    rows: compact.rows,
    resolutionM: compact.resolutionM,
    offsetM: compact.offsetM,
    scaleM: compact.scaleM,
    elevations,
  };
}

function serializeRoadsCompact(roadSegments) {
  const norm = normalizeRoadSegmentsPrecision(roadSegments);
  return norm.map((s) => {
    const flat = [];
    let prevLat = 0;
    let prevLon = 0;
    for (let i = 0; i < s.points.length; i++) {
      const latI = Math.round(s.points[i].lat * 1e6);
      const lonI = Math.round(s.points[i].lon * 1e6);
      if (i === 0) {
        flat.push(latI, lonI);
      } else {
        flat.push(latI - prevLat, lonI - prevLon);
      }
      prevLat = latI;
      prevLon = lonI;
    }
    return [s.highway, s.surface, Math.round(s.widthM * 10), s.bridge ? 1 : 0, flat];
  });
}

function deserializeRoadsCompact(compactRoads) {
  if (!Array.isArray(compactRoads)) return [];
  return compactRoads.map(([highway, surface, widthDm, bridgeFlag, flat]) => {
    const points = [];
    let latI = 0;
    let lonI = 0;
    for (let i = 0; i + 1 < flat.length; i += 2) {
      if (i === 0) {
        latI = flat[0];
        lonI = flat[1];
      } else {
        latI += flat[i];
        lonI += flat[i + 1];
      }
      points.push({ lat: latI / 1e6, lon: lonI / 1e6 });
    }
    const seg = { points, surface, widthM: widthDm / 10, highway };
    if (bridgeFlag) seg.bridge = true;
    return seg;
  });
}

export function serializeBattleTerrain(loaded) {
  if (!loaded || typeof loaded !== "object") return null;
  return {
    format: BATTLE_TERRAIN_COMPACT_FORMAT,
    version: BATTLE_TERRAIN_CONTRACT_VERSION,
    bbox: normalizeBbox(loaded.bbox),
    resolutionM: loaded.resolutionM,
    cols: loaded.cols,
    rows: loaded.rows,
    relief: {
      source: loaded.relief?.source || "local_terrain_dem",
      providerId: loaded.relief?.providerId || "local_terrain_dem",
      providerVersion: loaded.relief?.providerVersion || "1.0",
      grid: loaded.relief?.grid
        ? serializeDemGridCompact(loaded.relief.grid, loaded.relief.providerId, loaded.relief.providerVersion)
        : null,
    },
    roads: {
      source: loaded.roads?.source || "empty_roads",
      providerId: loaded.roads?.providerId || "none",
      providerVersion: loaded.roads?.providerVersion || "0",
      compactRoads: serializeRoadsCompact(loaded.roads?.roadSegments || []),
    },
  };
}

export function deserializeBattleTerrain(compact) {
  if (!compact || compact.format !== BATTLE_TERRAIN_COMPACT_FORMAT) {
    throw new Error("Неизвестный формат сохранённого рельефа боя");
  }
  const bbox = normalizeBbox(compact.bbox);
  const grid = compact.relief?.grid ? deserializeDemGridCompact(compact.relief.grid) : null;
  const roadSegments = deserializeRoadsCompact(compact.roads?.compactRoads || []);
  const reliefSource = grid ? "snapshot" : "local_terrain_dem";
  const roadsSource = roadSegments.length > 0 ? "snapshot" : "empty_roads";
  return {
    version: BATTLE_TERRAIN_CONTRACT_VERSION,
    bbox,
    resolutionM: compact.resolutionM,
    cols: compact.cols,
    rows: compact.rows,
    relief: {
      source: reliefSource,
      originalSource: compact.relief?.source || reliefSource,
      fromCache: false,
      cacheKey: null,
      providerId: compact.relief?.providerId || (grid ? "snapshot" : "local_terrain_dem"),
      providerVersion: compact.relief?.providerVersion || "1.0",
      labelRu: reliefSource === "snapshot" && compact.relief?.providerId === TERRARIUM_PROVIDER_ID
        ? terrariumReliefLabelRu(bbox, compact.relief?.providerVersion, "snapshot")
        : BATTLE_TERRAIN_LABELS_RU.relief[reliefSource],
      fallbackReason: null,
      bytesFetched: 0,
      grid,
    },
    roads: {
      source: roadsSource,
      originalSource: compact.roads?.source || roadsSource,
      fromCache: false,
      cacheKey: null,
      providerId: compact.roads?.providerId || (roadSegments.length ? "osm" : "none"),
      providerVersion: compact.roads?.providerVersion || "1",
      labelRu: BATTLE_TERRAIN_LABELS_RU.roads[roadsSource],
      fallbackReason: null,
      bytesFetched: 0,
      roadSegments,
    },
  };
}

// ------------------------------------------------------------------ основной загрузчик loadBattleTerrain

function resolveByteCaps(byteCap) {
  if (typeof byteCap === "number" && Number.isFinite(byteCap) && byteCap > 0) {
    return { dem: Math.floor(byteCap), roads: Math.floor(byteCap) };
  }
  if (byteCap && typeof byteCap === "object") {
    return {
      dem: Number.isFinite(byteCap.dem) && byteCap.dem > 0 ? Math.floor(byteCap.dem) : DEFAULT_DEM_BYTE_CAP,
      roads: Number.isFinite(byteCap.roads) && byteCap.roads > 0 ? Math.floor(byteCap.roads) : DEFAULT_ROADS_BYTE_CAP,
    };
  }
  return { dem: DEFAULT_DEM_BYTE_CAP, roads: DEFAULT_ROADS_BYTE_CAP };
}

/**
 * Загружает рельеф и дорожную сеть для района боя.
 * Порядок для каждого слоя: кэш → сеть (если !offline) → локальный откат.
 */
export async function loadBattleTerrain(request, options = {}) {
  if (!request || !request.bbox) throw new TypeError("loadBattleTerrain требует request из getSandboxReliefRequest()");
  const bbox = normalizeBbox(request.bbox);
  const cols = Math.max(1, Math.round(Number(request.cols) || 2));
  const rows = Math.max(1, Math.round(Number(request.rows) || 2));
  const resolutionM = Math.max(1, Math.round(Number(request.resolutionM) || 180));
  const normReq = { ...request, bbox, cols, rows, resolutionM };

  const {
    fetchImpl = globalThis.fetch,
    offline = false,
    signal,
    storage: storageOpt,
    byteCap,
    demCropFetcher = customDemCropFetcher,
    demProviderId: demProviderIdOpt,
    demProviderVersion: demProviderVersionOpt,
    demEndpoint = null,
    roadAreaFetcher = customRoadAreaFetcher,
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
  const storage = resolveStorageAdapter(storageOpt);

  // ---------- 1. Слой рельефа (DEM) ----------
  let reliefResult = null;
  const cachedDem = await findCachedDem(storage, normReq, demProviderId, demProviderVersion);
  if (cachedDem) {
    reliefResult = {
      source: "online_cache",
      fromCache: true,
      croppedFromLarger: Boolean(cachedDem.croppedFromLarger),
      cacheKey: cachedDem.key,
      providerId: cachedDem.providerId,
      providerVersion: cachedDem.providerVersion,
      labelRu: cachedDem.providerId === TERRARIUM_PROVIDER_ID
        ? terrariumReliefLabelRu(bbox, cachedDem.providerVersion, "online_cache")
        : BATTLE_TERRAIN_LABELS_RU.relief.online_cache,
      fallbackReason: null,
      aborted: false,
      bytesFetched: 0,
      grid: cachedDem.grid,
    };
  } else if (offline) {
    reliefResult = {
      source: "local_terrain_dem",
      fromCache: false,
      cacheKey: null,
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
      const cacheKey = buildDemCacheKey(provId, provVer, grid.bbox, grid.resolutionM);
      if (storage) {
        await storage.set(cacheKey, serializeDemGridCompact(grid, provId, provVer));
      }
      reliefResult = {
        source: "online_network",
        fromCache: false,
        cacheKey,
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
        fromCache: false,
        cacheKey: null,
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
  const roadTags = normReq.roads?.tags || DEFAULT_ROAD_TAGS;
  const roadHighways = normReq.roads?.highways || [];
  const cachedRoads = await findCachedRoads(storage, normReq);
  if (cachedRoads) {
    roadsResult = {
      source: "online_cache",
      fromCache: true,
      croppedFromLarger: Boolean(cachedRoads.croppedFromLarger),
      cacheKey: cachedRoads.key,
      providerId: "osm",
      providerVersion: "overpass",
      labelRu: BATTLE_TERRAIN_LABELS_RU.roads.online_cache,
      fallbackReason: null,
      aborted: false,
      bytesFetched: 0,
      roadSegments: cachedRoads.roadSegments,
    };
  } else if (offline) {
    roadsResult = {
      source: "empty_roads",
      fromCache: false,
      cacheKey: null,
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
      const fetched = await fetcher(normReq, {
        fetchImpl,
        signal,
        byteCap: caps.roads,
        overpassUrl,
        fetchWithByteCap: (url, init) => fetchWithByteCap(url, init, { fetchImpl, byteCap: caps.roads, signal, layer: "roads" }),
      });
      const rawPayload = fetched && typeof fetched === "object" && "payload" in fetched ? fetched.payload : fetched;
      const bytesFetched = Number(fetched?.bytesFetched) || 0;
      const stripped = stripOsmRoadPayloadTags(rawPayload, roadTags);
      const converted = buildSandboxRoadSegments(stripped, normReq);
      const roadSegments = normalizeRoadSegmentsPrecision(converted);
      const cacheKey = buildRoadsCacheKey(bbox, roadHighways, roadTags);
      if (storage) {
        await storage.set(cacheKey, {
          bbox,
          compactRoads: serializeRoadsCompact(roadSegments),
        });
      }
      roadsResult = {
        source: "online_network",
        fromCache: false,
        cacheKey,
        providerId: "osm",
        providerVersion: "overpass",
        labelRu: BATTLE_TERRAIN_LABELS_RU.roads.online_network,
        fallbackReason: null,
        aborted: false,
        bytesFetched,
        roadSegments,
      };
    } catch (err) {
      if (throwOnByteCap && (err instanceof ByteCapExceededError || err?.code === "BYTE_CAP_EXCEEDED")) throw err;
      roadsResult = {
        source: "empty_roads",
        fromCache: false,
        cacheKey: null,
        providerId: "none",
        providerVersion: "0",
        labelRu: BATTLE_TERRAIN_LABELS_RU.roads.empty_roads,
        fallbackReason: (err instanceof ByteCapExceededError || err?.code === "BYTE_CAP_EXCEEDED") ? "byte_cap_exceeded" : (err?.name === "AbortError" ? "aborted" : "network_error"),
        errorMessage: err?.message || String(err),
        aborted: (err instanceof ByteCapExceededError || err?.code === "BYTE_CAP_EXCEEDED") || err?.name === "AbortError",
        bytesFetched: (err instanceof ByteCapExceededError || err?.code === "BYTE_CAP_EXCEEDED") ? err.receivedBytes : 0,
        roadSegments: [],
      };
    }
  }

  return {
    version: BATTLE_TERRAIN_CONTRACT_VERSION,
    bbox,
    resolutionM,
    cols,
    rows,
    relief: reliefResult,
    roads: roadsResult,
  };
}

// ------------------------------------------------------------------ синхронная среда боя createBattleTerrainEnv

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
      return utmToLatLon(p.zone ?? defaultZone, p.hemisphere ?? defaultHemisphere, e, n);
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
  const bbox = loaded?.bbox ? normalizeBbox(loaded.bbox) : { latMin: 50.5, latMax: 50.7, lonMin: 30.1, lonMax: 30.3 };
  const centerUtm = latLonToUtm((bbox.latMin + bbox.latMax) / 2, (bbox.lonMin + bbox.lonMax) / 2);
  const defaultZone = options.zone ?? centerUtm.zone;
  const defaultHemisphere = options.hemisphere ?? centerUtm.hemisphere;
  const grid = loaded?.relief?.grid ?? null;
  const fallbackElevationAt = typeof options.fallbackElevationAt === "function"
    ? options.fallbackElevationAt
    : localDemElevationAt;
  const roadSegments = normalizeRoadSegmentsPrecision(loaded?.roads?.roadSegments || []);

  let demCacheId = nextBattleDemCacheId++;

  function elevationAtLatLon(lat, lon) {
    if (grid) return sampleGridBilinear(grid, lat, lon);
    return fallbackElevationAt({ lat, lon });
  }

  function elevationAt(a, b) {
    if (typeof a === "number" && typeof b === "number") {
      const ll = utmToLatLon(defaultZone, defaultHemisphere, a, b);
      return elevationAtLatLon(ll.lat, ll.lon);
    }
    if (typeof a === "number" && (b === undefined || b === null)) return NaN;
    const target = (b !== undefined && b !== null && typeof b === "object") ? b : a;
    const ll = resolveLatLonFromPoint(target, defaultZone, defaultHemisphere);
    if (!ll) return NaN;
    return elevationAtLatLon(ll.lat, ll.lon);
  }

  elevationAt._demCacheId = demCacheId;
  elevationAt._reusePointSafe = true;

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
      return NaN;
    };
    fn._demCacheId = demCacheId;
    fn._reusePointSafe = true;
    return { elevationAt: fn };
  }

  function invalidateLosCache() {
    demCacheId = nextBattleDemCacheId++;
    elevationAt._demCacheId = demCacheId;
    clearLosCache();
    return demCacheId;
  }

  return {
    elevationAt,
    terrain: { elevationAt },
    terrainBetween,
    losTerrain: terrainBetween,
    roadSegments,
    bbox,
    resolutionM: loaded?.resolutionM ?? null,
    utmZone: defaultZone,
    utmHemisphere: defaultHemisphere,
    sources: {
      relief: loaded?.relief?.source ?? "local_terrain_dem",
      roads: loaded?.roads?.source ?? "empty_roads",
    },
    labelsRu: {
      relief: loaded?.relief?.labelRu ?? BATTLE_TERRAIN_LABELS_RU.relief.local_terrain_dem,
      roads: loaded?.roads?.labelRu ?? BATTLE_TERRAIN_LABELS_RU.roads.empty_roads,
    },
    invalidateLosCache,
    getDemCacheId: () => demCacheId,
  };
}
