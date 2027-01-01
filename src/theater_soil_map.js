// Театральная карта грунтов и 2D-топоподложки в координатах MGRS.
// Непрерывные координаты (широта/долгота, MGRS) — без гексов.
// Офлайн-набор детерминирован; живой запрос SoilGrids — только по явному вызову и с откатом на офлайн.

import { latLonToMgrs, latLonToUtm, utmToMgrs, mgrsToLatLon, parseMgrs } from "./mgrs.js";
import DATA from "../data/theater_regions_soil.json" with { type: "json" };

export const THEATER_BOUNDS = Object.freeze({ ...DATA.theaterBounds });
export const SOIL_DATA = DATA;

const SEASONS = ["dry", "wet_rasputitsa", "frozen"];
const MOVERS = ["infantry", "wheeled", "tracked"];

function computeLonLatBounds(pts) {
  let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
  for (let i = 0; i < pts.length; i++) {
    const lon = pts[i][0], lat = pts[i][1];
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  return { minLon, maxLon, minLat, maxLat };
}

const REGION_BOUNDS = DATA.regions.map((r) => computeLonLatBounds(r.polygon));
const OVERLAY_BOUNDS = DATA.overlays.map((o) => computeLonLatBounds(o.polygon));
const RIVER_BOUNDS = DATA.rivers.map((r) => {
  const b = computeLonLatBounds(r.line);
  // Консервативный запас в градусах для быстрого отсечения по AABB
  const padLat = (r.bufferKm || 0) / 100 + 0.05;
  const padLon = (r.bufferKm || 0) / 50 + 0.08;
  return { minLon: b.minLon - padLon, maxLon: b.maxLon + padLon, minLat: b.minLat - padLat, maxLat: b.maxLat + padLat };
});

export function pointInPolygon(lon, lat, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i][0], yi = polygon[i][1];
    const xj = polygon[j][0], yj = polygon[j][1];
    const hit = ((yi > lat) !== (yj > lat)) && (lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi);
    if (hit) inside = !inside;
  }
  return inside;
}

function distKm(lat1, lon1, lat2, lon2) {
  const kx = 111.320 * Math.cos(((lat1 + lat2) / 2) * Math.PI / 180);
  const ky = 110.574;
  const dx = (lon1 - lon2) * kx;
  const dy = (lat1 - lat2) * ky;
  return Math.hypot(dx, dy);
}

function distToSegmentKm(lat, lon, a, b) {
  const kx = 111.320 * Math.cos(lat * Math.PI / 180);
  const ky = 110.574;
  const px = lon * kx, py = lat * ky;
  const ax = a[0] * kx, ay = a[1] * ky;
  const bx = b[0] * kx, by = b[1] * ky;
  const vx = bx - ax, vy = by - ay;
  const len2 = vx * vx + vy * vy;
  let t = len2 === 0 ? 0 : ((px - ax) * vx + (py - ay) * vy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

export function inTheater(lat, lon) {
  const b = THEATER_BOUNDS;
  return lat >= b.latMin && lat <= b.latMax && lon >= b.lonMin && lon <= b.lonMax;
}

function nearestRegion(lat, lon, candidates) {
  let best = null;
  let bestD = Infinity;
  for (const r of candidates) {
    const d = distKm(lat, lon, r.anchor[0], r.anchor[1]);
    if (d < bestD - 1e-9 || (Math.abs(d - bestD) <= 1e-9 && best && r.id < best.id)) {
      best = r;
      bestD = d;
    }
  }
  return { region: best, distanceKm: bestD };
}

export function regionAt(lat, lon) {
  const hits = [];
  for (let i = 0; i < DATA.regions.length; i++) {
    const b = REGION_BOUNDS[i];
    if (lon < b.minLon || lon > b.maxLon || lat < b.minLat || lat > b.maxLat) continue;
    if (pointInPolygon(lon, lat, DATA.regions[i].polygon)) hits.push(DATA.regions[i]);
  }
  if (hits.length === 1) return { region: hits[0], method: "polygon" };
  if (hits.length > 1) return { region: nearestRegion(lat, lon, hits).region, method: "polygon_overlap_nearest_anchor" };
  // Вне покрытия: общий грунт из данных (допущение), а не грунт ближайшего региона другого места.
  return { region: DEFAULT_SOIL_REGION, method: DEFAULT_SOIL.source };
}
const DEFAULT_SOIL = DATA.defaultSoil;
const DEFAULT_SOIL_REGION = Object.freeze({
  id: null, nameRu: DEFAULT_SOIL.labelRu, soilClass: DEFAULT_SOIL.soilClass,
});

function overlayAt(lat, lon) {
  for (let i = 0; i < DATA.overlays.length; i++) {
    const b = OVERLAY_BOUNDS[i];
    if (lon < b.minLon || lon > b.maxLon || lat < b.minLat || lat > b.maxLat) continue;
    const o = DATA.overlays[i];
    if (pointInPolygon(lon, lat, o.polygon)) return o;
  }
  return null;
}

function riverAt(lat, lon) {
  let best = null;
  let bestD = Infinity;
  for (let rIdx = 0; rIdx < DATA.rivers.length; rIdx++) {
    const b = RIVER_BOUNDS[rIdx];
    if (lon < b.minLon || lon > b.maxLon || lat < b.minLat || lat > b.maxLat) continue;
    const river = DATA.rivers[rIdx];
    for (let i = 1; i < river.line.length; i++) {
      const d = distToSegmentKm(lat, lon, river.line[i - 1], river.line[i]);
      if (d < bestD) {
        bestD = d;
        best = river;
      }
    }
  }
  if (best && bestD <= best.bufferKm) return { river: best, distanceKm: bestD };
  return null;
}

const LIVE_SAMPLES = DATA.liveSoilGridsSamples.filter((s) => s.clayPct !== null && s.sandPct !== null && s.siltPct !== null);

/** Обратные квадраты расстояния по живым выборкам SoilGrids — непрерывное поле гранулометрии. */
function interpolateTexture(lat, lon) {
  let wSum = 0, clay = 0, sand = 0, silt = 0, bd = 0, bdW = 0;
  let nearest = null, nearestD = Infinity;
  for (const s of LIVE_SAMPLES) {
    const d = distKm(lat, lon, s.lat, s.lon);
    if (d < nearestD) { nearestD = d; nearest = s; }
    if (d < 0.4) {
      return {
        clayPct: s.clayPct, sandPct: s.sandPct, siltPct: s.siltPct,
        bulkDensityKgDm3: s.bdodKgDm3, nearestSampleId: s.id, nearestSampleKm: round1(d), method: "sample",
      };
    }
    const w = 1 / (d * d);
    wSum += w;
    clay += w * s.clayPct;
    sand += w * s.sandPct;
    silt += w * s.siltPct;
    if (s.bdodKgDm3 !== null) { bd += w * s.bdodKgDm3; bdW += w; }
  }
  const norm = (v) => Math.round(v * 10) / 10;
  let c = clay / wSum, sa = sand / wSum, si = silt / wSum;
  const tot = c + sa + si;
  c = (c / tot) * 100; sa = (sa / tot) * 100; si = (si / tot) * 100;
  return {
    clayPct: norm(c), sandPct: norm(sa), siltPct: norm(si),
    bulkDensityKgDm3: bdW ? Math.round((bd / bdW) * 100) / 100 : null,
    nearestSampleId: nearest ? nearest.id : null,
    nearestSampleKm: round1(nearestD),
    method: "idw",
  };
}

function round1(v) { return Math.round(v * 10) / 10; }

export function usdaTextureClass(clay, sand, silt) {
  if (silt + 1.5 * clay < 15) return "sand";
  if (silt + 2 * clay < 30) return "loamy_sand";
  if ((clay >= 7 && clay < 20 && sand > 52 && silt + 2 * clay >= 30) || (clay < 7 && silt < 50 && silt + 2 * clay >= 30)) return "sandy_loam";
  if (clay >= 7 && clay < 27 && silt >= 28 && silt < 50 && sand <= 52) return "loam";
  if ((silt >= 50 && clay >= 12 && clay < 27) || (silt >= 50 && silt < 80 && clay < 12)) return "silt_loam";
  if (silt >= 80 && clay < 12) return "silt";
  if (clay >= 20 && clay < 35 && silt < 28 && sand > 45) return "sandy_clay_loam";
  if (clay >= 27 && clay < 40 && sand > 20 && sand <= 45) return "clay_loam";
  if (clay >= 27 && clay < 40 && sand <= 20) return "silty_clay_loam";
  if (clay >= 35 && sand > 45) return "sandy_clay";
  if (clay >= 40 && silt >= 40) return "silty_clay";
  if (clay >= 40 && sand <= 45 && silt < 40) return "clay";
  return "loam";
}

function cloneTrafficability(soilClass) {
  const src = DATA.soilClasses[soilClass].trafficability;
  return {
    dry: { infantry: src.dry.infantry, wheeled: src.dry.wheeled, tracked: src.dry.tracked },
    wet_rasputitsa: { infantry: src.wet_rasputitsa.infantry, wheeled: src.wet_rasputitsa.wheeled, tracked: src.wet_rasputitsa.tracked },
    frozen: { infantry: src.frozen.infantry, wheeled: src.frozen.wheeled, tracked: src.frozen.tracked },
  };
}

function mgrsBundle(lat, lon) {
  const u = latLonToUtm(lat, lon);
  return {
    m1: utmToMgrs(u, 1),
    m10: utmToMgrs(u, 10),
    m100: utmToMgrs(u, 100),
    m1000: utmToMgrs(u, 1000),
  };
}

// Ограниченный кэш офлайн-запросов грунта по точным (lat, lon).
// Возвращает копию объекта и клонированную таблицу проходимости, чтобы вызывающий код не мог повредить кэш.
const SOIL_CACHE_MAX = 8192;
const soilCache = new Map();

export function clearSoilCache() {
  soilCache.clear();
}

export function getSoilCacheStats() {
  return { size: soilCache.size, maxSize: SOIL_CACHE_MAX };
}

/**
 * Грунт и сезонная проходимость в точке. Непрерывные координаты, без гексов.
 */
function ensureMgrs(entry) {
  if (entry._mgrs === null) entry._mgrs = mgrsBundle(entry.lat, entry.lon);
  return entry._mgrs;
}

function ensureTex(entry) {
  if (entry._tex === null) {
    const t = entry.regionMethod === DEFAULT_SOIL.source
      ? { ...DEFAULT_SOIL.texture, nearestSampleId: null, nearestSampleKm: null, method: DEFAULT_SOIL.source }
      : interpolateTexture(entry.lat, entry.lon);
    entry._tex = { ...t, usdaTexture: usdaTextureClass(t.clayPct, t.sandPct, t.siltPct) };
  }
  return entry._tex;
}

function buildSoilRecord(entry) {
  return {
    lat: entry.lat,
    lon: entry.lon,
    inTheater: entry.inTheater,
    get mgrs() { return ensureMgrs(entry).m1; },
    get mgrs10() { return ensureMgrs(entry).m10; },
    get mgrs100() { return ensureMgrs(entry).m100; },
    get mgrs1000() { return ensureMgrs(entry).m1000; },
    get mgrsZone() { return ensureMgrs(entry).m1.slice(0, 3); },
    regionId: entry.regionId,
    regionName: entry.regionName,
    regionMethod: entry.regionMethod,
    soilClass: entry.soilClass,
    soilClassRu: entry.soilClassRu,
    soilSource: entry.soilSource,
    ...(entry.soilSource === DEFAULT_SOIL.source ? { source: DEFAULT_SOIL.source, assumptionRu: DEFAULT_SOIL.tagRu } : {}),
    feature: entry.feature,
    wrb: entry.wrb,
    drainage: entry.drainage,
    get clayPct() { return ensureTex(entry).clayPct; },
    get sandPct() { return ensureTex(entry).sandPct; },
    get siltPct() { return ensureTex(entry).siltPct; },
    get bulkDensityKgDm3() { return ensureTex(entry).bulkDensityKgDm3; },
    get usdaTexture() { return ensureTex(entry).usdaTexture; },
    get textureMethod() { return ensureTex(entry).method; },
    get nearestSampleId() { return ensureTex(entry).nearestSampleId; },
    get nearestSampleKm() { return ensureTex(entry).nearestSampleKm; },
    trafficability: cloneTrafficability(entry.soilClass),
    mobilityNote: entry.mobilityNote,
    color: entry.color,
    dataset: "offline_regional",
  };
}

const FROZEN_LITE = Object.fromEntries(
  Object.entries(DATA.soilClasses).map(([k, v]) => [
    k,
    Object.freeze({
      soilClass: k,
      trafficability: Object.freeze({
        dry: Object.freeze({ ...v.trafficability.dry }),
        wet_rasputitsa: Object.freeze({ ...v.trafficability.wet_rasputitsa }),
        frozen: Object.freeze({ ...v.trafficability.frozen }),
      }),
    }),
  ])
);

/** Быстрое read-only чтение класса грунта и проходимости без выделения полного buildSoilRecord. */
export function getSoilLiteAtLatLon(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new TypeError("lat/lon must be finite numbers");
  const overlay = overlayAt(lat, lon);
  if (overlay) return FROZEN_LITE[overlay.soilClass];
  const river = riverAt(lat, lon);
  if (river) return FROZEN_LITE.river_floodplain_alluvial;
  const { region, method } = regionAt(lat, lon);
  if (method === DEFAULT_SOIL.source) return FROZEN_DEFAULT_SOIL;
  return FROZEN_LITE[region.soilClass];
}
const FROZEN_DEFAULT_SOIL = Object.freeze({
  ...FROZEN_LITE[DEFAULT_SOIL.soilClass],
  source: DEFAULT_SOIL.source,
  assumptionRu: DEFAULT_SOIL.tagRu,
});

export function getSoilAtLatLon(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new TypeError("lat/lon must be finite numbers");
  const key = lat + "," + lon;
  let entry = soilCache.get(key);
  if (entry) return buildSoilRecord(entry);
  const { region, method } = regionAt(lat, lon);
  const overlay = overlayAt(lat, lon);
  const river = overlay ? null : riverAt(lat, lon);
  let soilClass = region.soilClass;
  let soilSource = method === DEFAULT_SOIL.source ? DEFAULT_SOIL.source : "region";
  let feature = null;
  if (overlay) {
    soilClass = overlay.soilClass;
    soilSource = "overlay";
    feature = overlay.nameRu;
  } else if (river) {
    soilClass = "river_floodplain_alluvial";
    soilSource = "river_buffer";
    feature = river.river.nameRu;
  }
  const cls = DATA.soilClasses[soilClass];
  entry = {
    lat, lon,
    inTheater: inTheater(lat, lon),
    regionId: region.id,
    regionName: region.nameRu,
    regionMethod: method,
    soilClass,
    soilClassRu: cls.nameRu,
    soilSource,
    feature,
    wrb: cls.wrb,
    drainage: cls.drainage,
    mobilityNote: cls.mobilityNote,
    color: cls.color,
    _mgrs: null,
    _tex: null,
  };
  if (soilCache.size >= SOIL_CACHE_MAX) {
    const firstKey = soilCache.keys().next().value;
    soilCache.delete(firstKey);
  }
  soilCache.set(key, entry);
  return buildSoilRecord(entry);
}

export function getSoilAtMgrs(mgrsStr) {
  const ll = mgrsToLatLon(mgrsStr);
  const soil = getSoilAtLatLon(ll.lat, ll.lon);
  const parsed = parseMgrs(mgrsStr);
  return { ...soil, queryMgrs: parsed.normalized, queryPrecisionM: parsed.precisionM };
}

const SOILGRIDS_PROPS = "https://rest.isric.org/soilgrids/v2.0/properties/query";

/**
 * Живой запрос ISRIC SoilGrids 250m. При ошибке сети, HTTP-ошибке или NoData
 * возвращает офлайн-результат с live.ok = false. Класс грунта и проходимость
 * всегда берутся из офлайн-модели, чтобы симуляция оставалась детерминированной.
 */
export async function fetchLiveSoilGrids(lat, lon, opts = {}) {
  const offline = getSoilAtLatLon(lat, lon);
  const timeoutMs = opts.timeoutMs ?? 8000;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const url = SOILGRIDS_PROPS + "?lon=" + encodeURIComponent(lon) + "&lat=" + encodeURIComponent(lat)
    + "&property=clay&property=sand&property=silt&property=bdod&depth=0-5cm&value=mean";
  if (typeof fetchImpl !== "function") {
    return { ...offline, live: { ok: false, reason: "fetch_unavailable", url } };
  }
  const ctrl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(url, ctrl ? { signal: ctrl.signal } : {});
    if (!res.ok) return { ...offline, live: { ok: false, reason: "http_" + res.status, url } };
    const json = await res.json();
    const vals = {};
    for (const layer of json.properties?.layers ?? []) {
      const mean = layer.depths?.[0]?.values?.mean;
      const factor = layer.unit_measure?.d_factor || 1;
      vals[layer.name] = mean === null || mean === undefined ? null : mean / factor;
    }
    if (vals.clay === null || vals.clay === undefined || vals.sand === null || vals.sand === undefined) {
      return { ...offline, live: { ok: false, reason: "nodata", url, values: vals } };
    }
    return {
      ...offline,
      live: {
        ok: true,
        url,
        clayPct: round1(vals.clay),
        sandPct: round1(vals.sand),
        siltPct: vals.silt === null || vals.silt === undefined ? null : round1(vals.silt),
        bulkDensityKgDm3: vals.bdod === null || vals.bdod === undefined ? null : Math.round(vals.bdod * 100) / 100,
        depth: "0-5cm",
        source: "ISRIC SoilGrids 250m",
      },
    };
  } catch (e) {
    return { ...offline, live: { ok: false, reason: e && e.name === "AbortError" ? "timeout" : "network_error", url } };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const TOPO_PROVIDERS = Object.freeze({
  opentopomap: {
    id: "opentopomap",
    nameRu: "OpenTopoMap (2D, с горизонталями)",
    template: "https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png",
    subdomains: ["a", "b", "c"],
    maxZoom: 17,
    attribution: "© OpenStreetMap contributors, SRTM | © OpenTopoMap (CC-BY-SA)",
  },
  osm: {
    id: "osm",
    nameRu: "OpenStreetMap Standard (2D)",
    template: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
    subdomains: [],
    maxZoom: 19,
    attribution: "© OpenStreetMap contributors",
  },
  esri_world_imagery: {
    id: "esri_world_imagery",
    nameRu: "Спутник (Esri World Imagery)",
    name: "Спутник (Esri World Imagery)",
    template: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    subdomains: [],
    maxZoom: 19,
    requiresApiKey: false,
    offlineFallback: "vector_basemap",
    supportsOfflineFallback: true,
    attribution: "Esri, Maxar, Earthstar Geographics, and the GIS User Community",
  },
});

/** Дробные координаты тайла Web Mercator. */
export function latLonToTileFraction(lat, lon, z) {
  const n = 2 ** z;
  const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const rad = clamped * Math.PI / 180;
  const x = ((lon + 180) / 360) * n;
  const y = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n;
  return { x, y, z };
}

export function latLonToTile(lat, lon, z) {
  const f = latLonToTileFraction(lat, lon, z);
  const n = 2 ** z;
  const x = Math.max(0, Math.min(n - 1, Math.floor(f.x)));
  const y = Math.max(0, Math.min(n - 1, Math.floor(f.y)));
  return { x, y, z };
}

export function tileToLatLon(x, y, z) {
  const n = 2 ** z;
  const lon = (x / n) * 360 - 180;
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n)));
  return { lat: (latRad * 180) / Math.PI, lon };
}

export function getTopoTileUrl(z, x, y, provider = "opentopomap") {
  const p = TOPO_PROVIDERS[provider];
  if (!p) throw new RangeError("Unknown topo provider: " + provider);
  let url = p.template.replace("{z}", String(z)).replace("{x}", String(x)).replace("{y}", String(y));
  if (p.subdomains.length) {
    const s = p.subdomains[Math.abs(x + y) % p.subdomains.length];
    url = url.replace("{s}", s);
  }
  return url;
}
