// Реестр локальных (офлайн) наборов данных местности.
// Наборы лежат в data/local_terrain/*.json и выбираются только по пересечению bbox района боя
// с extent набора — никогда по названию места. Чистый ES-модуль без DOM.

import HOSTOMEL_LOCAL from "../data/local_terrain/hostomel.json" with { type: "json" };

function deepFreeze(o) {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

/** Все зарегистрированные локальные наборы. Добавление нового района = новый JSON + строка здесь. */
export const LOCAL_TERRAIN_DATASETS = deepFreeze([HOSTOMEL_LOCAL]);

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
 * Встроенный офлайн-набор для именованных совместимых API (createHostomelTerrainEnv и модульные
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
