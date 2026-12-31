// Онлайн-загрузка рельефа и дорожной сети для района боя (bbox из getSandboxReliefRequest).
// Чистый ES-модуль без DOM, детерминированный, без Math.random и без ключей API.
// Рельеф: по умолчанию тайлы, пересекающие bbox; загрузчик можно заменить через setDemCropFetcher.
// Дороги: один сжатый POST-запрос Overpass по bbox с фильтрацией классов
// и тегов и преобразованием через buildSandboxRoadSegments.
// Онлайн-данные нигде не сохраняются: каждый бой, восстановление и повтор загружают их заново.
// Для повтора сохраняются только параметры запроса и контрольные суммы.
// При отказе/офлайне/превышении лимита байт — откат по каждому слою отдельно (локальный terrain_dem / пустые дороги).

import { elevationAt as localDemElevationAt } from "./terrain_dem.js";
import { buildSandboxRoadSegments } from "./sandbox_road_segments.js";
import { latLonToUtm, utmToLatLon, mgrsToUtm } from "./mgrs.js";
import { clearLosCache } from "./physical_los.js";
import { setBattleElevationFrame } from "./pathfinding_relief_grid.js";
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
export const DEFAULT_OVERPASS_URL = "https://overpass-api.de/api/interpreter";
export const DEFAULT_ROAD_TAGS = Object.freeze(["highway", "surface", "bridge", "lanes"]);

// Пользовательские подписи на русском без упоминания сторонних сервисов/продуктов.
export const BATTLE_TERRAIN_LABELS_RU = Object.freeze({
  relief: Object.freeze({
    online_network: "онлайн-рельеф",
    local_terrain_dem: "локальная модель рельефа",
  }),
  roads: Object.freeze({
    online_network: "дорожная сеть (онлайн)",
    empty_roads: "без дорожной сети",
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
    sources: {
      relief: loaded.relief?.source || "local_terrain_dem",
      roads: loaded.roads?.source || "empty_roads",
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
  const warningRu = mismatch.relief || mismatch.roads
    ? BATTLE_TERRAIN_CHANGED_WARNING_RU
    : null;
  return {
    loaded,
    mismatch,
    fallback,
    warningRu,
    fallbackLabelRu: fallback.relief || fallback.roads ? BATTLE_TERRAIN_FALLBACK_LABEL_RU : null,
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
      roadsResult = {
        source: "online_network",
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
      overpassUrl,
      demEndpoint: typeof demEndpoint === "string" ? demEndpoint : null,
    },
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
