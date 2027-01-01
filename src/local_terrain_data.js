// Реестр локальных (офлайн) наборов данных местности.
// Наборы лежат в data/local_terrain/*.json и выбираются только по пересечению bbox района боя
// с extent набора — никогда по названию места. Чистый ES-модуль без DOM.

import BUILTIN_LOCAL_DATASET from "../data/local_terrain/hostomel.json" with { type: "json" };
import { resolveHemisphere, mgrsToLatLon, utmToLatLon } from "./mgrs.js";

function deepFreeze(o) {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

const GEOMETRY_KEYS = ["controlPoints", "zones", "referencePoints", "elevationFeatures", "scene", "buildings"];

/**
 * Полушарие набора: явное grid.hemisphere, иначе по широтам самого набора (lat/lon, MGRS).
 * Если определить нельзя — ошибка; полушарие по умолчанию не подставляется.
 */
export function localDatasetHemisphere(ds) {
  const explicit = ds?.grid?.hemisphere;
  if (explicit === "N" || explicit === "S") return explicit;
  if (explicit !== undefined && explicit !== null) {
    throw new RangeError("localDatasetHemisphere: неизвестное полушарие «" + String(explicit) + "» в наборе «" + String(ds?.id ?? "") + "»");
  }
  let lo = Infinity, hi = -Infinity;
  const walk = (o) => {
    if (Array.isArray(o)) { o.forEach(walk); return; }
    if (!o || typeof o !== "object") return;
    let lat = null;
    if (typeof o.lat === "number" && typeof o.lon === "number") lat = o.lat;
    else if (typeof o.mgrs === "string") { try { lat = mgrsToLatLon(o.mgrs).lat; } catch { /* не MGRS */ } }
    if (Number.isFinite(lat)) { lo = Math.min(lo, lat); hi = Math.max(hi, lat); }
    for (const v of Object.values(o)) walk(v);
  };
  for (const k of GEOMETRY_KEYS) walk(ds?.[k]);
  if (!Number.isFinite(lo)) {
    const e = normalizeLatLonBbox(ds?.extent);
    if (e) { lo = e.latMin; hi = e.latMax; }
  }
  if (Number.isFinite(lo)) return (lo + hi) / 2 < 0 ? "S" : "N";
  throw new RangeError("localDatasetHemisphere: полушарие набора «" + String(ds?.id ?? "") + "» не определено — укажите grid.hemisphere (N или S) в файле набора");
}

function hemisphereResolver(ds) {
  let value;
  return () => {
    if (value === undefined) value = localDatasetHemisphere(ds);
    return value;
  };
}

/** Запас вокруг геометрии набора, м: локальная модель рельефа экстраполирует за опорные точки. */
export const LOCAL_DATASET_COVERAGE_MARGIN_M = 300;

/**
 * Покрытие набора = объединение всей его геометрии (опорные точки DEM, зоны, опорные точки, поправки рельефа,
 * scene) в lat/lon плюс LOCAL_DATASET_COVERAGE_MARGIN_M. Введённый вручную extent из файла не используется.
 */
export function computeLocalDatasetCoverage(ds, marginM = LOCAL_DATASET_COVERAGE_MARGIN_M) {
  let latMin = Infinity, latMax = -Infinity, lonMin = Infinity, lonMax = -Infinity;
  const zone = ds?.grid?.zone;
  const hemiOf = hemisphereResolver(ds);
  const add = (lat, lon) => {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    latMin = Math.min(latMin, lat); latMax = Math.max(latMax, lat);
    lonMin = Math.min(lonMin, lon); lonMax = Math.max(lonMax, lon);
  };
  const walk = (o) => {
    if (Array.isArray(o)) { o.forEach(walk); return; }
    if (!o || typeof o !== "object") return;
    if (typeof o.lat === "number" && typeof o.lon === "number") add(o.lat, o.lon);
    else if (typeof o.mgrs === "string") { try { const l = mgrsToLatLon(o.mgrs); add(l.lat, l.lon); } catch { /* не MGRS */ } }
    else if (typeof o.e === "number" && typeof o.n === "number" && Number.isInteger(zone)) {
      const l = utmToLatLon(zone, hemiOf(), o.e, o.n); add(l.lat, l.lon);
    } else if (typeof o.eastingM === "number" && typeof o.northingM === "number" && Number.isInteger(o.zone ?? zone)) {
      const l = utmToLatLon(o.zone ?? zone, ((o.hemisphere === "N" || o.hemisphere === "S") ? o.hemisphere : resolveHemisphere(o.hemisphere ?? null, hemiOf())), o.eastingM, o.northingM); add(l.lat, l.lon);
    }
    for (const v of Object.values(o)) walk(v);
  };
  for (const k of GEOMETRY_KEYS) walk(ds?.[k]);
  if (!Number.isFinite(latMin)) {
    const e = normalizeLatLonBbox(ds?.extent);
    if (!e) throw new RangeError("computeLocalDatasetCoverage: у набора нет геометрии");
    return e;
  }
  const dLat = marginM / 111320;
  const dLon = marginM / (111320 * Math.max(0.01, Math.cos(((latMin + latMax) / 2) * Math.PI / 180)));
  return { latMin: latMin - dLat, latMax: latMax + dLat, lonMin: lonMin - dLon, lonMax: lonMax + dLon };
}

/** Все зарегистрированные локальные наборы. Добавление нового района = новый JSON + строка здесь. */
export const LOCAL_TERRAIN_DATASETS = deepFreeze([BUILTIN_LOCAL_DATASET].map((ds) => ({
  ...ds,
  fileExtent: ds.extent,
  extent: computeLocalDatasetCoverage(ds),
})));

export function normalizeLatLonBbox(b) {
  if (!b || typeof b !== "object") return null;
  const latMin = Number(b.latMin ?? b.minLat ?? b.south);
  const latMax = Number(b.latMax ?? b.maxLat ?? b.north);
  const lonMin = Number(b.lonMin ?? b.minLon ?? b.west);
  const lonMax = Number(b.lonMax ?? b.maxLon ?? b.east);
  if (![latMin, latMax, lonMin, lonMax].every(Number.isFinite)) return null;
  return { latMin, latMax, lonMin, lonMax };
}

export function bboxesOverlap(a, b) {
  const x = normalizeLatLonBbox(a);
  const y = normalizeLatLonBbox(b);
  if (!x || !y) return false;
  return x.latMin <= y.latMax && x.latMax >= y.latMin && x.lonMin <= y.lonMax && x.lonMax >= y.lonMin;
}

/** Локальные наборы, чей extent пересекает bbox. */
export function localTerrainDatasetsForBbox(bbox) {
  const b = normalizeLatLonBbox(bbox);
  if (!b) return [];
  return LOCAL_TERRAIN_DATASETS.filter((ds) => bboxesOverlap(b, ds.extent));
}

/**
 * Встроенный офлайн-набор для именованных совместимых API (универсальные конструкторы сред и модульные
 * elevationAt/slopeAt/coverAt без env). Это данные, а не место в логике: берётся набор с
 * defaultOffline === true, иначе первый зарегистрированный.
 */
export function defaultLocalTerrainDataset() {
  return LOCAL_TERRAIN_DATASETS.find((ds) => ds.defaultOffline === true) ?? LOCAL_TERRAIN_DATASETS[0] ?? null;
}

/** Локальные зоны леса/лесополос/застройки наборов, пересекающих bbox (копии, с меткой источника). */
export function localAreaZonesForBbox(bbox) {
  const out = [];
  for (const ds of localTerrainDatasetsForBbox(bbox)) {
    for (const z of ds.zones ?? []) {
      if (z.kind !== "forest" && z.kind !== "treeline" && z.kind !== "building") continue;
      out.push({ ...z, polygon: (z.polygon ?? []).map((p) => ({ ...p })), source: "local_" + ds.id });
    }
  }
  return out;
}
