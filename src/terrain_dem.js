// Непрерывный рельеф (DEM) AO по локальным наборам данных, карта препятствий и укрытий,
// подготовка реальных дистанций и LOS «боец против бойца» для src/squad_combat.js.
// Объединяет опорные высоты LOCAL_DATASET_AO_REFERENCE_POINTS (src/physical_los.js),
// непрерывную LOS src/physical_los.js, препятствия маршрутизатора src/mgrs_pathfinding.js,
// боевые порядки src/maneuver_modes.js, дымовые завесы (как в src/fow_istar.js)
// и инженерные фортификации src/engineering.js.
// Чистый ES-модуль без DOM, полностью детерминированный, без сеточной привязки результата.

import {
  toUtm, describePosition, utmToLatLon, latLonToUtm, distanceMeters, setActiveGridAnchor, setActiveFrameHemisphere, resolveHemisphere,
} from "./mgrs.js";
import { computeLineOfSight } from "./physical_los.js";
import { defaultLocalTerrainDataset, LOCAL_TERRAIN_DATASETS, localTerrainDatasetsForBbox, normalizeLatLonBbox, localDatasetHemisphere } from "./local_terrain_data.js";
import { updateSoldiersWorldPositions, isSoldierAlive, worldPoint } from "./maneuver_modes.js";
import { getFortificationCoverAt } from "./engineering.js";
import { smokeTransmittanceAlong } from "./fow_istar.js";
import { parseOsmBuilding } from "./terrain_providers.js";
import { rasterizeZonesToLandCover } from "./battle_terrain_areas.js";
import { registerActiveBattleFrameProvider } from "./battle_grid_frame.js";

export const TERRAIN_DEM_CONTRACT_VERSION = "1.0.0";

const DEG = Math.PI / 180;
// ------------------------------------------------------------------ локальные данные и сетка AO

// Встроенный офлайн-набор локальных данных (data/local_terrain/*.json). Место задаётся только данными.
const LOCAL_DATASET = defaultLocalTerrainDataset();

/**
 * Сетка AO боя: зона и полушарие UTM, выбранные по центру bbox района боя (или заданные явно).
 *   createAoGridFrame(bbox)            — { latMin, latMax, lonMin, lonMax }
 *   createAoGridFrame({ lat, lon })    — центр
 *   createAoGridFrame({ zone, hemisphere })
 * Возвращает { zone, hemisphere, centerLat, centerLon, toGrid(pos) -> {e, n}, toLatLon(grid) -> {lat, lon},
 *              describe(e, n) -> точка с mgrs/lat/lon }.
 */
export function createAoGridFrame(bboxOrCenter) {
  let zone = null;
  let hemisphere = null;
  let lat = null;
  let lon = null;
  const src = bboxOrCenter;
  if (src && typeof src === "object") {
    if (Number.isFinite(src.latMin) && Number.isFinite(src.latMax) && Number.isFinite(src.lonMin) && Number.isFinite(src.lonMax)) {
      lat = (src.latMin + src.latMax) / 2;
      lon = (src.lonMin + src.lonMax) / 2;
    } else if (Number.isFinite(src.lat) && Number.isFinite(src.lon)) {
      lat = src.lat;
      lon = src.lon;
    } else if (src.center && typeof src.center === "object") {
      return createAoGridFrame(src.center);
    } else if (src.bbox) {
      return createAoGridFrame(src.bbox);
    }
    if (lat !== null) {
      const u = latLonToUtm(lat, lon);
      zone = u.zone;
      hemisphere = ((u.hemisphere === "N" || u.hemisphere === "S") ? u.hemisphere : resolveHemisphere(u.hemisphere ?? null, { lat }));
    } else if (Number.isInteger(src.zone)) {
      zone = src.zone;
      hemisphere = resolveHemisphere(src);
    }
  }
  if (!Number.isInteger(zone) || zone < 1 || zone > 60) {
    throw new TypeError("createAoGridFrame: нужен bbox {latMin, latMax, lonMin, lonMax}, центр {lat, lon} или {zone, hemisphere}");
  }
  if (hemisphere !== "S" && hemisphere !== "N") {
    throw new RangeError("createAoGridFrame: не задано полушарие UTM (hemisphere)");
  }
  const frame = {
    zone,
    hemisphere,
    centerLat: lat,
    centerLon: lon,
    toGrid(pos) { return toFrameGrid(pos, frame); },
    toLatLon(g) {
      const e = typeof g?.e === "number" ? g.e : (g?.eastingM ?? g?.easting ?? g?.x ?? g?.[0]);
      const n = typeof g?.n === "number" ? g.n : (g?.northingM ?? g?.northing ?? g?.y ?? g?.[1]);
      return utmToLatLon(g?.zone ?? zone, ((g?.hemisphere === "N" || g?.hemisphere === "S") ? g?.hemisphere : resolveHemisphere(g?.hemisphere ?? null, hemisphere)), e, n);
    },
    describe(e, n) { return framePoint(frame, e, n); },
  };
  return Object.freeze(frame);
}

function datasetFrame(ds) {
  if (ds && ds.grid && Number.isInteger(ds.grid.zone)) return createAoGridFrame({ zone: ds.grid.zone, hemisphere: localDatasetHemisphere(ds) });
  if (ds && ds.extent) return createAoGridFrame(ds.extent);
  return null;
}

// Сетка встроенного офлайн-набора: сетка по умолчанию для совместимого toAoGrid без активной сетки боя.
const LOCAL_FRAME = datasetFrame(LOCAL_DATASET);
let ACTIVE_FRAME = null;

// Якорь моста устаревшей сетки (mgrs.js): только центр активной сетки боя; без неё — null (без места по умолчанию).
function publishGridAnchor() {
  const f = ACTIVE_FRAME;
  setActiveFrameHemisphere(f ? f.hemisphere : null);
  if (f && Number.isFinite(f.centerLat) && Number.isFinite(f.centerLon)) setActiveGridAnchor({ lat: f.centerLat, lon: f.centerLon });
  else setActiveGridAnchor(null);
}

/** Задать сетку AO текущего боя (frame из createAoGridFrame, bbox или центр). null — активной сетки нет (getActiveAoGridFrame() вернёт null). */
registerActiveBattleFrameProvider(() => ACTIVE_FRAME);

export function setActiveAoGridFrame(frameOrBbox) {
  if (frameOrBbox === null || frameOrBbox === undefined) { ACTIVE_FRAME = null; publishGridAnchor(); return getActiveAoGridFrame(); }
  ACTIVE_FRAME = typeof frameOrBbox.toGrid === "function" ? frameOrBbox : createAoGridFrame(frameOrBbox);
  publishGridAnchor();
  return ACTIVE_FRAME;
}

export const AO_FRAME_MISSING_RU = "не задана сетка района боя (aoGridFrame)";

/** Активная сетка AO, заданная боем через setActiveAoGridFrame, иначе null (без неявной сетки встроенного набора). */
export function getActiveAoGridFrame() {
  return ACTIVE_FRAME ?? null;
}

function activeFrame() {
  if (!ACTIVE_FRAME) throw new Error(AO_FRAME_MISSING_RU + ": задайте район боя через setActiveAoGridFrame(bbox) или передайте env.aoGridFrame");
  return ACTIVE_FRAME;
}

const NO_FRAME = Object.freeze({ zone: null, hemisphere: null });

/** Есть ли у позиции собственная зона: lat/lon, MGRS, UTM с zone. */
function hasOwnZone(pos) {
  if (typeof pos === "string") return true;
  if (!pos || typeof pos !== "object") return false;
  if (typeof pos.lat === "number" && typeof pos.lon === "number") return true;
  if (typeof pos.mgrs === "string") return true;
  if (pos.utm && typeof pos.utm === "object") return hasOwnZone(pos.utm) || pos.utm.zone !== undefined;
  if (pos.pose && typeof pos.pose === "object") return hasOwnZone(pos.pose);
  if (pos.zone !== undefined && (typeof pos.eastingM === "number" || typeof pos.easting === "number")) return true;
  if (pos.position && typeof pos.mgrs !== "string") return hasOwnZone(pos.position);
  return false;
}

/** Сетка окружения: env.aoGridFrame, иначе активная сетка. */
export function aoGridFrameOf(env) {
  if (env && env.aoGridFrame && typeof env.aoGridFrame.toGrid === "function") return env.aoGridFrame;
  if (ACTIVE_FRAME) return ACTIVE_FRAME;
  // Совместимость: среда встроенного локального набора без сетки — сетка этого набора (данные).
  if (env && env._zones && LOCAL_FRAME && env.kind === (LOCAL_DATASET?.envKind ?? "local_terrain_env")) return LOCAL_FRAME;
  return activeFrame();
}

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;

// ------------------------------------------------------------------ позиции

/**
 * Любая позиция -> { e, n } в сетке AO.
 * frame (необязательный) — сетка из createAoGridFrame или env.aoGridFrame; без него — активная сетка боя.
 * Сигнатура toAoGrid(pos) сохранена для существующих вызовов.
 */
export function toAoGrid(pos, frame = null) {
  if (frame) return toFrameGrid(pos, typeof frame.toGrid === "function" ? frame : createAoGridFrame(frame));
  if (ACTIVE_FRAME) return toFrameGrid(pos, ACTIVE_FRAME);
  // Без сетки района боя: позиция со своей зоной (lat/lon, MGRS, UTM с zone) — в своей зоне.
  if (hasOwnZone(pos)) return toFrameGrid(pos, NO_FRAME);
  throw new Error(AO_FRAME_MISSING_RU + ": позиция без широты/долготы и без зоны UTM");
}

function toFrameGrid(pos, frame) {
  const ZONE = frame.zone;
  const HEMI = frame.hemisphere;
  if (pos && typeof pos === "object" && !Array.isArray(pos)) {
    if (typeof pos.eastingM === "number" && typeof pos.northingM === "number"
        && (pos.zone === undefined || pos.zone === ZONE)
        && (pos.hemisphere === undefined || pos.hemisphere === HEMI)
        && typeof pos.lat !== "number" && !pos.utm) {
      return { e: pos.eastingM, n: pos.northingM };
    }
    if (typeof pos.easting === "number" && typeof pos.northing === "number"
        && (pos.zone === undefined || pos.zone === ZONE)
        && (pos.hemisphere === undefined || pos.hemisphere === HEMI)
        && typeof pos.eastingM !== "number" && typeof pos.lat !== "number" && typeof pos.mgrs !== "string" && !pos.utm) {
      return { e: pos.easting, n: pos.northing };
    }
    if (typeof pos.x === "number" && typeof pos.y === "number" && typeof pos.lat !== "number") return { e: pos.x, n: pos.y };
    if (typeof pos.e === "number" && typeof pos.n === "number" && typeof pos.lat !== "number") return { e: pos.e, n: pos.n };
    if (pos.position && typeof pos.mgrs !== "string" && typeof pos.lat !== "number" && !pos.utm
        && typeof pos.eastingM !== "number" && typeof pos.easting !== "number") {
      return toFrameGrid(pos.position, frame);
    }
  }
  let p = pos;
  if (p && typeof p === "object" && p.utm && typeof p.utm === "object" && typeof p.utm.easting === "number"
      && typeof p.utm.eastingM !== "number" && p.utm.zone !== undefined) {
    p = { ...p, utm: { ...p.utm, eastingM: p.utm.easting, northingM: p.utm.northing } };
  }
  if (p && typeof p === "object" && !p.utm && !p.pose && typeof p.easting === "number" && typeof p.northing === "number"
      && p.zone !== undefined && typeof p.eastingM !== "number") {
    p = { zone: p.zone, hemisphere: p.hemisphere ?? HEMI, eastingM: p.easting, northingM: p.northing };
  }
  // Полушарие UTM-точки без hemisphere и без широты берётся из сетки, в которой задана точка (рамка среды).
  if (HEMI && p && typeof p === "object") {
    if (p.utm && typeof p.utm === "object" && p.utm.hemisphere === undefined && typeof p.utm.lat !== "number" && typeof p.lat !== "number") {
      p = { ...p, hemisphere: p.hemisphere ?? HEMI, utm: { ...p.utm, hemisphere: HEMI } };
    } else if (p.hemisphere === undefined && typeof p.lat !== "number" && p.zone !== undefined && typeof p.mgrs !== "string") {
      p = { ...p, hemisphere: HEMI };
    }
  }
  const u = toUtm(p);
  if (ZONE === null) return { e: u.eastingM, n: u.northingM }; // без сетки района — собственная зона точки
  const h = ((u.hemisphere === "N" || u.hemisphere === "S") ? u.hemisphere : resolveHemisphere(u.hemisphere ?? null, HEMI ?? null));
  if (u.zone === ZONE && h === HEMI) return { e: u.eastingM, n: u.northingM };
  const ll = utmToLatLon(u.zone, h, u.eastingM, u.northingM);
  const re = latLonToUtm(ll.lat, ll.lon, { zone: ZONE });
  return { e: re.eastingM, n: re.northingM };
}

function framePoint(frame, e, n) {
  const d = describePosition({ zone: frame.zone, hemisphere: frame.hemisphere, eastingM: e, northingM: n });
  return {
    eastingM: r2(e), northingM: r2(n), easting: r2(e), northing: r2(n), zone: frame.zone, hemisphere: frame.hemisphere,
    mgrs: d.mgrs, lat: d.lat, lon: d.lon,
  };
}

function aoPoint(e, n, frame = null) {
  return framePoint(frame ?? (ACTIVE_FRAME ?? LOCAL_FRAME ?? activeFrame()), e, n);
}

// ------------------------------------------------------------------ DEM

/**
 * Опорные точки DEM встроенного локального набора: опорные высоты района + модельные точки.
 * Данные: data/local_terrain/*.json (имя экспорта сохранено для совместимости).
 */
export const LOCAL_DATASET_DEM_CONTROL_POINTS = Object.freeze((LOCAL_DATASET?.controlPoints ?? []).map((p) => Object.freeze({ ...p })));

/** JSON-сериализуемые дескрипторы препятствий и укрытий встроенного локального набора (UTM сетки набора + MGRS 1 м). */
export const LOCAL_DATASET_TERRAIN_ZONES = Object.freeze((LOCAL_DATASET?.zones ?? []).map((z) => Object.freeze({
  ...z,
  ...(z.polygon ? { polygon: z.polygon.map((p) => Object.freeze({ ...p })) } : {}),
  ...(z.points ? { points: z.points.map((p) => Object.freeze({ ...p })) } : {}),
  ...(z.centerline ? { centerline: z.centerline.map((p) => Object.freeze({ ...p })) } : {}),
})));


// Модифицированный метод Шепарда (обратные расстояния, степень 3): точно проходит через
// опорные точки, непрерывен и гладок всюду, без сеточных разрывов.
const SHEPARD_POWER = 3;
function packControlPoints(points) {
  const len = points.length;
  const ce = new Float64Array(len);
  const cn = new Float64Array(len);
  const cz = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    ce[i] = points[i].eastingM;
    cn[i] = points[i].northingM;
    cz[i] = points[i].elevationM;
  }
  return { len, ce, cn, cz };
}

function shepardPacked(packed, e, n) {
  const { len, ce, cn, cz } = packed;
  let sw = 0;
  let sz = 0;
  for (let i = 0; i < len; i++) {
    const de = e - ce[i];
    const dn = n - cn[i];
    const d2 = de * de + dn * dn;
    if (d2 < 1e-8) return cz[i];
    const w = 1 / Math.pow(d2, SHEPARD_POWER / 2);
    sw += w;
    sz += w * cz[i];
  }
  return sz / sw;
}

function packPolyline(line, padM) {
  const segCount = Math.max(0, line.length - 1);
  const ax = new Float64Array(segCount);
  const ay = new Float64Array(segCount);
  const dx = new Float64Array(segCount);
  const dy = new Float64Array(segCount);
  const invL2 = new Float64Array(segCount);
  let minE = Infinity, maxE = -Infinity, minN = Infinity, maxN = -Infinity;
  for (let i = 0; i < line.length; i++) {
    const p = line[i];
    if (p.e < minE) minE = p.e;
    if (p.e > maxE) maxE = p.e;
    if (p.n < minN) minN = p.n;
    if (p.n > maxN) maxN = p.n;
  }
  for (let i = 0; i < segCount; i++) {
    const a = line[i]; const b = line[i + 1];
    ax[i] = a.e; ay[i] = a.n;
    const ddx = b.e - a.e; const ddy = b.n - a.n;
    dx[i] = ddx; dy[i] = ddy;
    const l2 = ddx * ddx + ddy * ddy;
    invL2[i] = l2 > 0 ? 1 / l2 : 0;
  }
  return { segCount, ax, ay, dx, dy, invL2, minE: minE - padM, maxE: maxE + padM, minN: minN - padM, maxN: maxN + padM };
}

function distToPackedPolylineSq(e, n, pl) {
  const { segCount, ax, ay, dx, dy, invL2 } = pl;
  let best = Infinity;
  for (let i = 0; i < segCount; i++) {
    const px = e - ax[i];
    const py = n - ay[i];
    const il2 = invL2[i];
    let t = il2 > 0 ? (px * dx[i] + py * dy[i]) * il2 : 0;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    const rx = px - t * dx[i];
    const ry = py - t * dy[i];
    const d2 = rx * rx + ry * ry;
    if (d2 < best) best = d2;
  }
  return best;
}

// ------------------------------------------------------------------ геометрия зон

function pointInPoly(p, poly) {
  const pe = p.e; const pn = p.n;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]; const b = poly[j];
    if ((a.n > pn) !== (b.n > pn)) {
      const x = a.e + ((pn - a.n) * (b.e - a.e)) / (b.n - a.n);
      if (pe < x) inside = !inside;
    }
  }
  return inside;
}

function pointSegDistXY(pe, pn, a, b) {
  const dx = b.e - a.e; const dy = b.n - a.n;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((pe - a.e) * dx + (pn - a.n) * dy) / l2 : 0;
  t = clamp(t, 0, 1);
  return Math.hypot(pe - (a.e + t * dx), pn - (a.n + t * dy));
}

function pointSegDist(p, a, b) {
  return pointSegDistXY(p.e, p.n, a, b);
}

function distToPolyline(p, line) {
  let best = Infinity;
  const pe = p.e; const pn = p.n;
  for (let i = 0; i + 1 < line.length; i++) best = Math.min(best, pointSegDistXY(pe, pn, line[i], line[i + 1]));
  return best;
}

function distToPolygonEdge(p, poly) {
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) best = Math.min(best, pointSegDistXY(p.e, p.n, poly[j], poly[i]));
  return best;
}


// ------------------------------------------------------------------ рельеф: поправки русла и насыпи

const RIVER_CUT_DEPTH_M = 4.0;
const RIVER_CUT_SIGMA_M = 22;
const RAIL_EMBANKMENT_HEIGHT_M = 3.0;
const RAIL_EMBANKMENT_SIGMA_M = 11;
const RUNWAY_HALF_WIDTH_M = 45;
const RUNWAY_BLEND_M = 60;

// Поправки рельефа встроенного локального набора (геометрия — из data/local_terrain/*.json).
const NO_POINT = { e: NaN, n: NaN };
const RWY_MAX_DIST = RUNWAY_HALF_WIDTH_M + RUNWAY_BLEND_M;
const RWY_MAX_DIST_SQ = RWY_MAX_DIST * RWY_MAX_DIST;
const RWY_HALF_SQ = RUNWAY_HALF_WIDTH_M * RUNWAY_HALF_WIDTH_M;
const RIVER_CUT_MAX_DIST = RIVER_CUT_SIGMA_M * 4;
const RIVER_CUT_MAX_DIST_SQ = RIVER_CUT_MAX_DIST * RIVER_CUT_MAX_DIST;
const RIVER_CUT_INV_SIGMA_SQ = 1 / (RIVER_CUT_SIGMA_M * RIVER_CUT_SIGMA_M);
const RAIL_MAX_DIST = RAIL_EMBANKMENT_SIGMA_M * 4;
const RAIL_MAX_DIST_SQ = RAIL_MAX_DIST * RAIL_MAX_DIST;
const RAIL_INV_SIGMA_SQ = 1 / (RAIL_EMBANKMENT_SIGMA_M * RAIL_EMBANKMENT_SIGMA_M);

/** Доля поправки, остающаяся у разрывов (мост, переезд, станция): 0 внутри fullWithinM, 1 после rampM. */
function gapKeep(e, n, gaps) {
  let keep = 1;
  for (let i = 0; i < gaps.length; i++) {
    const g = gaps[i];
    const d = Math.hypot(e - g.at.e, n - g.at.n);
    const k = d < g.fullWithinM ? 0 : clamp((d - g.fullWithinM) / g.rampM, 0, 1);
    if (i === 0) keep = k; else keep = Math.min(keep, k);
  }
  return keep;
}


function buildPolylineMask(packed, maxDistM, cellM = 100) {
  const minE = Math.floor(packed.minE / cellM) * cellM;
  const minN = Math.floor(packed.minN / cellM) * cellM;
  const w = Math.ceil((packed.maxE - minE) / cellM) + 1;
  const h = Math.ceil((packed.maxN - minN) / cellM) + 1;
  const invCell = 1 / cellM;
  const halfDiag = cellM * 0.7072 + 1; // > cellM * sqrt(2)/2
  const limSq = (maxDistM + halfDiag) * (maxDistM + halfDiag);
  const bits = new Uint8Array(w * h);
  for (let gy = 0; gy < h; gy++) {
    const cy = minN + (gy + 0.5) * cellM;
    const row = gy * w;
    for (let gx = 0; gx < w; gx++) {
      const cx = minE + (gx + 0.5) * cellM;
      if (distToPackedPolylineSq(cx, cy, packed) <= limSq) bits[row + gx] = 1;
    }
  }
  return { minE, minN, w, h, invCell, bits };
}



function runwayBlendPacked(e, n, base, packed, G) {
  const { RWY15, RWY33, RWY_DX, RWY_DY, RWY_MIN_E, RWY_MAX_E, RWY_MIN_N, RWY_MAX_N } = G;
  if (e < RWY_MIN_E || e > RWY_MAX_E || n < RWY_MIN_N || n > RWY_MAX_N) return base;
  const d = pointSegDistXY(e, n, RWY15, RWY33);
  if (d >= RUNWAY_HALF_WIDTH_M + RUNWAY_BLEND_M) return base;
  const px = e - RWY15.e;
  const py = n - RWY15.n;
  const t = clamp((px * RWY_DX + py * RWY_DY) / (RWY_DX * RWY_DX + RWY_DY * RWY_DY), 0, 1);
  const axis = shepardPacked(packed, RWY15.e + RWY_DX * t, RWY15.n + RWY_DY * t);
  if (d <= RUNWAY_HALF_WIDTH_M) return axis;
  const s = (d - RUNWAY_HALF_WIDTH_M) / RUNWAY_BLEND_M;
  const w = s * s * (3 - 2 * s); // smoothstep
  return axis + (base - axis) * w;
}

function distToPackedPolyline(e, n, pl) {
  const { segCount, ax, ay, dx, dy } = pl;
  let best = Infinity;
  for (let i = 0; i < segCount; i++) {
    const l2 = dx[i] * dx[i] + dy[i] * dy[i];
    let t = l2 > 0 ? ((e - ax[i]) * dx[i] + (n - ay[i]) * dy[i]) / l2 : 0;
    t = clamp(t, 0, 1);
    best = Math.min(best, Math.hypot(e - (ax[i] + t * dx[i]), n - (ay[i] + t * dy[i])));
  }
  return best;
}

/** Геометрия поправок рельефа набора данных (ВПП, русла, насыпи), подготовленная для модели высот. */
function buildFeatureGeometry(features) {
  const F = features ?? {};
  const RWY15 = F.runway?.a ?? NO_POINT;
  const RWY33 = F.runway?.b ?? NO_POINT;
  const RIVER_CUT = F.riverCuts?.[0] ?? null;
  const RIVER_CUT_CENTERLINE = RIVER_CUT?.centerline ?? [];
  const RIVER_GAPS = RIVER_CUT?.gaps ?? [];
  const RAIL_EMBANKMENT = F.embankments?.[0] ?? null;
  const RAILWAY_LINE = RAIL_EMBANKMENT?.line ?? [];
  const RAIL_GAPS = RAIL_EMBANKMENT?.gaps ?? [];
  const RWY_DX = RWY33.e - RWY15.e;
  const RWY_DY = RWY33.n - RWY15.n;
  const RWY_MIN_E = Math.min(RWY15.e, RWY33.e) - RWY_MAX_DIST;
  const RWY_MAX_E = Math.max(RWY15.e, RWY33.e) + RWY_MAX_DIST;
  const RWY_MIN_N = Math.min(RWY15.n, RWY33.n) - RWY_MAX_DIST;
  const RWY_MAX_N = Math.max(RWY15.n, RWY33.n) + RWY_MAX_DIST;
  const RIVER_CUT_PACKED = packPolyline(RIVER_CUT_CENTERLINE, RIVER_CUT_MAX_DIST);
  const RIVER_CUT_MASK = buildPolylineMask(RIVER_CUT_PACKED, RIVER_CUT_MAX_DIST, 100);
  const RAIL_PACKED = packPolyline(RAILWAY_LINE, RAIL_MAX_DIST);
  const RAIL_MASK = buildPolylineMask(RAIL_PACKED, RAIL_MAX_DIST, 100);
  return {
    RWY15, RWY33, RIVER_GAPS, RAIL_GAPS, RWY_DX, RWY_DY, RWY_MIN_E, RWY_MAX_E, RWY_MIN_N, RWY_MAX_N,
    RIVER_CUT_PACKED, RIVER_CUT_MASK, RAIL_PACKED, RAIL_MASK,
  };
}

const FEATURE_GEOMETRY = new WeakMap();
const NO_DATASET = {};
function featureGeometryOf(ds) {
  const key = ds ?? NO_DATASET;
  let g = FEATURE_GEOMETRY.get(key);
  if (!g) { g = buildFeatureGeometry(ds?.elevationFeatures); FEATURE_GEOMETRY.set(key, g); }
  return g;
}

const DEFAULT_ELEV_MODELS = new Map();

function makeElevationModel(control, features, ds = LOCAL_DATASET) {
  if (ds && ds.flat) { const z0 = ds.baselineM; return () => z0; }
  const G = featureGeometryOf(ds);
  const { RWY15, RWY33, RIVER_GAPS, RAIL_GAPS, RWY_DX, RWY_DY, RWY_MIN_E, RWY_MAX_E, RWY_MIN_N, RWY_MAX_N,
    RIVER_CUT_PACKED, RIVER_CUT_MASK, RAIL_PACKED, RAIL_MASK } = G;
  const packed = packControlPoints(control);
  const useRiver = !!features.riverCut;
  const useRail = !!features.railEmbankment;
  const riverMinE = RIVER_CUT_PACKED.minE, riverMaxE = RIVER_CUT_PACKED.maxE, riverMinN = RIVER_CUT_PACKED.minN, riverMaxN = RIVER_CUT_PACKED.maxN;
  const railMinE = RAIL_PACKED.minE, railMaxE = RAIL_PACKED.maxE, railMinN = RAIL_PACKED.minN, railMaxN = RAIL_PACKED.maxN;
  const imMinE = RIVER_CUT_MASK.minE, imMinN = RIVER_CUT_MASK.minN, imW = RIVER_CUT_MASK.w, imInv = RIVER_CUT_MASK.invCell, imBits = RIVER_CUT_MASK.bits;
  const rmMinE = RAIL_MASK.minE, rmMinN = RAIL_MASK.minN, rmW = RAIL_MASK.w, rmInv = RAIL_MASK.invCell, rmBits = RAIL_MASK.bits;
  const { len, ce, cn, cz } = packed;

  const applyFeatures = (e, n, z) => {
    if (e >= RWY_MIN_E && e <= RWY_MAX_E && n >= RWY_MIN_N && n <= RWY_MAX_N) {
      z = runwayBlendPacked(e, n, z, packed, G);
    }
    if (useRiver && e >= riverMinE && e <= riverMaxE && n >= riverMinN && n <= riverMaxN) {
      if (imBits[(((n - imMinN) * imInv) | 0) * imW + (((e - imMinE) * imInv) | 0)]) {
        const d = distToPackedPolyline(e, n, RIVER_CUT_PACKED);
        if (d < RIVER_CUT_MAX_DIST) {
          const keep = gapKeep(e, n, RIVER_GAPS);
          z -= RIVER_CUT_DEPTH_M * keep * Math.exp(-((d / RIVER_CUT_SIGMA_M) ** 2));
        }
      }
    }
    if (useRail && e >= railMinE && e <= railMaxE && n >= railMinN && n <= railMaxN) {
      if (rmBits[(((n - rmMinN) * rmInv) | 0) * rmW + (((e - rmMinE) * rmInv) | 0)]) {
        const d = distToPackedPolyline(e, n, RAIL_PACKED);
        if (d < RAIL_MAX_DIST) {
          const cut = gapKeep(e, n, RAIL_GAPS);
          z += RAIL_EMBANKMENT_HEIGHT_M * cut * Math.exp(-((d / RAIL_EMBANKMENT_SIGMA_M) ** 2));
        }
      }
    }
    return z;
  };

  const rwyLenSq = RWY_DX * RWY_DX + RWY_DY * RWY_DY;
  const rwyOuter = RUNWAY_HALF_WIDTH_M + RUNWAY_BLEND_M;
  const halfPow = SHEPARD_POWER / 2;
  const isCubic = halfPow === 1.5;
  const evalShepard = isCubic
    ? (e, n) => {
        let sw = 0;
        let sz = 0;
        for (let i = 0; i < len; i++) {
          const de = e - ce[i];
          const dn = n - cn[i];
          const d2 = de * de + dn * dn;
          if (d2 < 1e-8) return cz[i];
          const w = 1 / (d2 * Math.sqrt(d2));
          sw += w;
          sz += w * cz[i];
        }
        return sz / sw;
      }
    : (e, n) => {
        let sw = 0;
        let sz = 0;
        for (let i = 0; i < len; i++) {
          const de = e - ce[i];
          const dn = n - cn[i];
          const d2 = de * de + dn * dn;
          if (d2 < 1e-8) return cz[i];
          const w = 1 / Math.pow(d2, halfPow);
          sw += w;
          sz += w * cz[i];
        }
        return sz / sw;
      };
  const applyRiverRail = (e, n, z) => {
    if (useRiver && e >= riverMinE && e <= riverMaxE && n >= riverMinN && n <= riverMaxN) {
      if (imBits[(((n - imMinN) * imInv) | 0) * imW + (((e - imMinE) * imInv) | 0)]) {
        const dr = distToPackedPolyline(e, n, RIVER_CUT_PACKED);
        if (dr < RIVER_CUT_MAX_DIST) {
          const keep = gapKeep(e, n, RIVER_GAPS);
          z -= RIVER_CUT_DEPTH_M * keep * Math.exp(-((dr / RIVER_CUT_SIGMA_M) ** 2));
        }
      }
    }
    if (useRail && e >= railMinE && e <= railMaxE && n >= railMinN && n <= railMaxN) {
      if (rmBits[(((n - rmMinN) * rmInv) | 0) * rmW + (((e - rmMinE) * rmInv) | 0)]) {
        const dr = distToPackedPolyline(e, n, RAIL_PACKED);
        if (dr < RAIL_MAX_DIST) {
          const cut = gapKeep(e, n, RAIL_GAPS);
          z += RAIL_EMBANKMENT_HEIGHT_M * cut * Math.exp(-((dr / RAIL_EMBANKMENT_SIGMA_M) ** 2));
        }
      }
    }
    return z;
  };
  return (e, n) => {
    if (e >= RWY_MIN_E && e <= RWY_MAX_E && n >= RWY_MIN_N && n <= RWY_MAX_N) {
      const d = pointSegDistXY(e, n, RWY15, RWY33);
      if (d <= RUNWAY_HALF_WIDTH_M) {
        const t = clamp(((e - RWY15.e) * RWY_DX + (n - RWY15.n) * RWY_DY) / rwyLenSq, 0, 1);
        return applyRiverRail(e, n, evalShepard(RWY15.e + RWY_DX * t, RWY15.n + RWY_DY * t));
      }
      if (d < rwyOuter) {
        const base = evalShepard(e, n);
        const t = clamp(((e - RWY15.e) * RWY_DX + (n - RWY15.n) * RWY_DY) / rwyLenSq, 0, 1);
        const axis = evalShepard(RWY15.e + RWY_DX * t, RWY15.n + RWY_DY * t);
        const s = (d - RUNWAY_HALF_WIDTH_M) / RUNWAY_BLEND_M;
        return applyRiverRail(e, n, axis + (base - axis) * (s * s * (3 - 2 * s)));
      }
    }
    return applyRiverRail(e, n, evalShepard(e, n));
  };
}

/**
 * Разбор аргументов elevationAt во всех используемых соглашениях:
 *   elevationAt(pos)                  — MGRS / {mgrs} / {lat, lon} / UTM / {utm}
 *   elevationAt(eastingM, northingM)  — два числа (mgrs_pathfinding, fow_istar)
 *   elevationAt(distanceM, point)     — physical_los: второй аргумент — точка {eastingM, northingM, zone}
 */
function gridFromArgs(a, b, frame = null) {
  if (typeof a === "number" && typeof b === "number") return { e: a, n: b };
  // physical_los.js запрашивает высоту концов линии как elevationAt(0) / elevationAt(D) без точки;
  // без координат возвращаем признак отсутствия точки (см. losTerrain).
  if (typeof a === "number" && (b === undefined || b === null)) return null;
  if (b !== undefined && b !== null && typeof b === "object") return toAoGrid(b, frame);
  if (a !== undefined && a !== null && typeof a === "object" && typeof a.eastingM !== "number" && typeof a.easting !== "number"
      && typeof a.lat !== "number" && typeof a.mgrs !== "string" && !a.utm && !a.pose && a.point) return toAoGrid(a.point, frame);
  return toAoGrid(a, frame);
}

// ------------------------------------------------------------------ укрытия

export const COVER_TYPES = Object.freeze(["open", "brush", "forest", "building", "berm", "trench", "overhead_cover"]);

const COVER_INFO = Object.freeze({
  open: { direct: 0.0, frag: 0.0, concealment: 0.0, rank: 0, labelRu: "открытое место", combat: "open" },
  brush: { direct: 0.15, frag: 0.1, concealment: 0.45, rank: 1, labelRu: "кустарник", combat: "fold" },
  forest: { direct: 0.35, frag: 0.3, concealment: 0.6, rank: 2, labelRu: "лес", combat: "forest" },
  berm: { direct: 0.5, frag: 0.45, concealment: 0.4, rank: 3, labelRu: "насыпь / вал", combat: "fold" },
  building: { direct: 0.7, frag: 0.65, concealment: 0.7, rank: 4, labelRu: "здание", combat: "building" },
  trench: { direct: 0.8, frag: 0.7, concealment: 0.75, rank: 5, labelRu: "окоп", combat: "trench" },
  overhead_cover: { direct: 0.9, frag: 0.88, concealment: 0.85, rank: 6, labelRu: "перекрытая щель", combat: "dugout" },
});

const STANCE_INFO = Object.freeze({
  standing: { bonus: 0, exposure: 1.0 },
  kneeling: { bonus: 0.08, exposure: 0.7 },
  prone: { bonus: 0.18, exposure: 0.45 },
  dug_in: { bonus: 0.3, exposure: 0.35 },
  mounted: { bonus: 0, exposure: 1.0 },
});

const STANCE_ALIASES = {
  standing: "standing", stand: "standing", "стоя": "standing",
  kneeling: "kneeling", kneel: "kneeling", crouch: "kneeling", "с колена": "kneeling",
  prone: "prone", lying: "prone", "лёжа": "prone", "лежа": "prone",
  dug_in: "dug_in", dugin: "dug_in", entrenched: "dug_in", "окопавшись": "dug_in",
  mounted: "mounted",
};

function normalizeStance(s) {
  if (s === undefined || s === null) return "standing";
  return STANCE_ALIASES[String(s).toLowerCase().trim()] ?? "standing";
}

function coverRecord(type, source, label, zoneId = null, extra = {}) {
  const info = COVER_INFO[type] ?? COVER_INFO.open;
  return {
    coverType: type,
    directFireProtection: info.direct,
    fragProtection: info.frag,
    concealment: info.concealment,
    source,
    label: label ?? info.labelRu,
    zoneId,
    combatCover: info.combat,
    ...extra,
  };
}

function better(a, b) {
  if (!a) return b;
  if (!b) return a;
  const ra = COVER_INFO[a.coverType]?.rank ?? 0;
  const rb = COVER_INFO[b.coverType]?.rank ?? 0;
  if (rb > ra) return b;
  if (rb === ra && b.directFireProtection > a.directFireProtection) return b;
  return a;
}

const NATURAL_COVER_CACHE_MAX = 8192;
const naturalCoverCaches = new WeakMap();
const envDemIds = new WeakMap();
let nextDemId = 1;

function getEnvDemId(env) {
  let id = envDemIds.get(env);
  if (!id) { id = nextDemId++; envDemIds.set(env, id); }
  return id;
}

function bumpEnvDemId(env) {
  const id = nextDemId++;
  envDemIds.set(env, id);
  if (env && typeof env.elevationAt === "function") env.elevationAt._demCacheId = id;
  return id;
}

export function clearTerrainDemCaches() {
  for (const m of DEFAULT_ELEV_MODELS.values()) {
    if (m._clearCache) m._clearCache();
  }
  const def = DEFAULT_ENV;
  if (def) {
    if (def._zones) naturalCoverCaches.delete(def._zones);
    if (def._model && def._model._clearCache) def._model._clearCache();
    bumpEnvDemId(def);
  }
}

export function getTerrainDemCacheStats() {
  const def = DEFAULT_ENV;
  const nc = def && def._zones ? naturalCoverCaches.get(def._zones) : null;
  return {
    naturalCoverSize: nc ? nc.map.size : 0,
    naturalCoverMaxSize: NATURAL_COVER_CACHE_MAX,
    defaultElevModels: DEFAULT_ELEV_MODELS.size,
  };
}

function naturalCoverAt(p, zones, skipLandcoverPolygons = false) {
  let entry = naturalCoverCaches.get(zones);
  if (!entry || entry.len !== zones.length) {
    entry = { len: zones.length, map: new Map(), skipMap: new Map() };
    naturalCoverCaches.set(zones, entry);
  }
  const store = skipLandcoverPolygons ? (entry.skipMap ?? (entry.skipMap = new Map())) : entry.map;
  const key = p.e + "," + p.n;
  if (store.has(key)) return store.get(key);
  const res = computeNaturalCoverAt(p, zones, skipLandcoverPolygons);
  if (entry.map.size >= NATURAL_COVER_CACHE_MAX) {
    entry.map.delete(entry.map.keys().next().value);
  }
  store.set(key, res);
  return res;
}

function computeNaturalCoverAt(p, zones, skipLandcoverPolygons = false) {
  let best = null;
  const pe = p.e; const pn = p.n;
  for (let i = 0; i < zones.length; i++) {
    const z = zones[i];
    if (!z.polygon) continue;
    const pad = z.kind === "railway" ? 12 : (z.kind === "berm" ? 3 : 0);
    if (pe < z._minE - pad || pe > z._maxE + pad || pn < z._minN - pad || pn > z._maxN + pad) continue;
    const poly = z._poly;
    if (!skipLandcoverPolygons && z.kind === "building" && pointInPoly(p, poly)) best = better(best, coverRecord("building", "terrain", z.labelRu, z.id));
    else if (!skipLandcoverPolygons && (z.kind === "forest" || z.kind === "treeline") && pointInPoly(p, poly)) best = better(best, coverRecord("forest", "terrain", z.labelRu, z.id));
    else if (z.kind === "brush" && pointInPoly(p, poly)) best = better(best, coverRecord("brush", "terrain", z.labelRu, z.id));
    else if (z.kind === "berm" && (pointInPoly(p, poly) || distToPolygonEdge(p, poly) <= 3)) best = better(best, coverRecord("berm", "terrain", z.labelRu, z.id));
    else if (z.kind === "crater" && pointInPoly(p, poly)) {
      best = better(best, coverRecord("berm", "terrain", z.labelRu, z.id, { feature: "crater", combatCover: "crater", directFireProtection: 0.45, fragProtection: 0.4 }));
    } else if (z.kind === "railway" && distToPolyline(p, z._line) <= 12) {
      best = better(best, coverRecord("berm", "terrain", z.labelRu, z.id, { feature: "railway_embankment" }));
    }
  }
  return best;
}

function engineeringCoverAt(engineeringState, pos, p, frame = null) {
  if (!engineeringState) return null;
  // допускается как состояние src/engineering.js, так и массив фортификаций
  const state = Array.isArray(engineeringState) ? { fortifications: engineeringState } : engineeringState;
  if (!Array.isArray(state.fortifications) || !state.fortifications.length) return null;
  let f = null;
  try {
    f = getFortificationCoverAt(state, pos && typeof pos === "object" && pos.mgrs ? pos.mgrs : aoPoint(p.e, p.n, frame).mgrs);
  } catch { f = null; }
  if (!f || !f.found) {
    // запасной поиск по {easting, northing}
    let best = null;
    for (const x of state.fortifications) {
      const fp = x.position ?? x;
      const fe = fp.easting ?? fp.eastingM; const fn = fp.northing ?? fp.northingM;
      if (typeof fe !== "number" || typeof fn !== "number") continue;
      const d = Math.hypot(fe - p.e, fn - p.n);
      if (d <= (x.radiusM || 30) && (!best || d < best.d)) best = { x, d };
    }
    if (!best) return null;
    f = { found: true, stage: best.x.stage, fortificationId: best.x.id };
  }
  if (f.stage === "overhead_cover") return coverRecord("overhead_cover", "engineering", "перекрытая щель", f.fortificationId, { stage: f.stage });
  if (f.stage === "standing_trench") return coverRecord("trench", "engineering", "окоп полного профиля", f.fortificationId, { stage: f.stage });
  if (f.stage === "hasty") return coverRecord("berm", "engineering", "ячейка для стрельбы лёжа", f.fortificationId, { stage: f.stage, feature: "hasty", combatCover: "fold", directFireProtection: 0.35, fragProtection: 0.4 });
  return null;
}

// ------------------------------------------------------------------ окружение

function computeBoundsEN(pts) {
  let minE = Infinity, maxE = -Infinity, minN = Infinity, maxN = -Infinity;
  if (pts) {
    for (let i = 0; i < pts.length; i++) {
      const q = pts[i];
      if (q.e < minE) minE = q.e;
      if (q.e > maxE) maxE = q.e;
      if (q.n < minN) minN = q.n;
      if (q.n > maxN) maxN = q.n;
    }
  }
  return { minE, maxE, minN, maxN };
}

function withInternal(zones) {
  return zones.map((z) => {
    const _poly = z.polygon ? z.polygon.map((q) => ({ e: q.eastingM, n: q.northingM })) : null;
    const _line = z.points ? z.points.map((q) => ({ e: q.eastingM, n: q.northingM }))
      : z.centerline ? z.centerline.map((q) => ({ e: q.eastingM, n: q.northingM })) : null;
    const b = computeBoundsEN(_poly || _line);
    return { ...z, _poly, _line, _minE: b.minE, _maxE: b.maxE, _minN: b.minN, _maxN: b.maxN };
  });
}

/**
 * Непрерывное окружение AO по локальному набору данных.
 * options: { controlPoints?, riverCut = true, railEmbankment = true, zones?, extraZones?, engineeringState?, smokeClouds? }
 */
let BASE_ZONES_INTERNAL = null;

function datasetControlPoints(ds) {
  if (ds === LOCAL_DATASET) return LOCAL_DATASET_DEM_CONTROL_POINTS;
  return Object.freeze((ds?.controlPoints ?? []).map((p) => Object.freeze({ ...p })));
}
function datasetZones(ds) {
  if (ds === LOCAL_DATASET) return LOCAL_DATASET_TERRAIN_ZONES;
  return Object.freeze((ds?.zones ?? []).map((z) => Object.freeze({
    ...z,
    ...(z.polygon ? { polygon: z.polygon.map((p) => Object.freeze({ ...p })) } : {}),
    ...(z.points ? { points: z.points.map((p) => Object.freeze({ ...p })) } : {}),
    ...(z.centerline ? { centerline: z.centerline.map((p) => Object.freeze({ ...p })) } : {}),
  })));
}
const DATASET_BASE_ZONES = new WeakMap();
const DATASET_ELEV_MODELS = new WeakMap();

/**
 * Основной универсальный конструктор среды местности.
 *  - строка datasetId — встроенный набор с этим id (неизвестный id — ошибка);
 *  - bbox {latMin, latMax, lonMin, lonMax} — встроенный набор, чей extent пересекает bbox (выбор по пересечению);
 *    если ни один набор не пересекает bbox — плоская среда: высота options.flatElevationM (по умолчанию 0 м),
 *    сетка AO по центру bbox, reliefStatus {loaded:false, flatFallback:true, labelRu:"рельеф не загружен"}.
 */
export function createLocalTerrainEnv(datasetIdOrBbox, options = {}) {
  if (typeof datasetIdOrBbox === "string") return createLocalDatasetTerrainEnv(datasetIdOrBbox, options);
  const b = normalizeLatLonBbox(datasetIdOrBbox);
  if (!b) throw new TypeError("createLocalTerrainEnv: нужен id набора (строка) или bbox {latMin, latMax, lonMin, lonMax}");
  const ds = localTerrainDatasetsForBbox(b)[0];
  if (ds) return buildLocalTerrainEnv(ds, options);
  const baselineM = Number.isFinite(options.flatElevationM) ? options.flatElevationM : 0;
  const flatDs = {
    id: null, flat: true, baselineM, extent: { ...b }, zones: [], controlPoints: [], referencePoints: [],
    elevationFeatures: {}, envKind: "flat_terrain_env", aoLabelRu: null,
  };
  const env = buildLocalTerrainEnv(flatDs, { ...options, aoGridFrame: options.aoGridFrame ?? createAoGridFrame(b) });
  env.reliefStatus = { loaded: false, flatFallback: true, baselineM, source: "flat_fallback", labelRu: "рельеф не загружен" };
  env.elevationAt._flatFallback = true;
  return env;
}

/**
 * Универсальный конструктор среды встроенного локального набора данных.
 * datasetId — id набора из src/local_terrain_data.js; options — параметры среды (controlPoints, riverCut, railEmbankment, zones, extraZones, engineeringState, smokeClouds).
 * Неизвестный id — ошибка с перечнем доступных наборов.
 */
export function createLocalDatasetTerrainEnv(datasetId, options = {}) {
  const ds = LOCAL_TERRAIN_DATASETS.find((d) => d.id === datasetId);
  if (!ds) {
    throw new RangeError("createLocalDatasetTerrainEnv: неизвестный локальный набор данных «" + String(datasetId) + "»; доступны: " + (LOCAL_TERRAIN_DATASETS.map((d) => d.id).join(", ") || "нет"));
  }
  return buildLocalTerrainEnv(ds, options);
}

/** Список встроенных локальных наборов: [{ id, bbox }] (bbox = extent набора, копия). */
export function listLocalDatasets() {
  return LOCAL_TERRAIN_DATASETS.map((ds) => ({ id: ds.id, bbox: { ...ds.extent } }));
}

/** Первый встроенный локальный набор, чей extent пересекает bbox (или null). Выбор только по пересечению, не по названию. */
export function findLocalDatasetForBbox(bbox) {
  const b = normalizeLatLonBbox(bbox);
  if (!b) return null;
  const ds = localTerrainDatasetsForBbox(b)[0];
  return ds ? { id: ds.id, bbox: { ...ds.extent } } : null;
}


// 10 м растр земного покрова локального набора: полигоны леса, лесополосы и застройки — только источник растеризации.
const LOCAL_LANDCOVER_BY_DATASET = new Map();
const LOCAL_LANDCOVER_BY_ZONES = new WeakMap();
const localLandCoverStats = { builds: 0, lastMs: 0, lastBytes: 0, lastCols: 0, lastRows: 0 };

export function getLocalLandCoverRasterStats() {
  return { ...localLandCoverStats };
}

function landcoverPolygonPoint(p) {
  if (p && Number.isFinite(p.lat) && Number.isFinite(p.lon)) return p;
  return null;
}

function localLandcoverBbox(DS, zones) {
  const ext = DS && DS.extent;
  let latMin = ext && ext.latMin, latMax = ext && ext.latMax, lonMin = ext && ext.lonMin, lonMax = ext && ext.lonMax;
  let ok = [latMin, latMax, lonMin, lonMax].every((v) => Number.isFinite(v)) && latMax > latMin && lonMax > lonMin;
  if (!ok) {
    latMin = Infinity; latMax = -Infinity; lonMin = Infinity; lonMax = -Infinity;
  }
  for (const z of zones || []) {
    if (!z || (z.kind !== "forest" && z.kind !== "treeline" && z.kind !== "building")) continue;
    for (const p of z.polygon || []) {
      const q = landcoverPolygonPoint(p);
      if (!q) continue;
      if (q.lat < latMin) latMin = q.lat;
      if (q.lat > latMax) latMax = q.lat;
      if (q.lon < lonMin) lonMin = q.lon;
      if (q.lon > lonMax) lonMax = q.lon;
      ok = true;
    }
  }
  if (!ok || !(latMax > latMin) || !(lonMax > lonMin)) return null;
  return { latMin, latMax, lonMin, lonMax };
}

function buildLocalLandCoverRaster(DS, zones) {
  const bbox = localLandcoverBbox(DS, zones);
  if (!bbox) return null;
  const t0 = performance.now();
  const raster = rasterizeZonesToLandCover(zones, bbox, { source: "local_dataset_raster_10m" });
  localLandCoverStats.builds += 1;
  localLandCoverStats.lastMs = performance.now() - t0;
  localLandCoverStats.lastBytes = raster.values ? raster.values.byteLength : (raster.cols * raster.rows);
  localLandCoverStats.lastCols = raster.cols;
  localLandCoverStats.lastRows = raster.rows;
  return raster;
}

function localLandCoverRasterFor(DS, zones, cacheableDefault) {
  if (cacheableDefault && DS && DS.id != null) {
    const key = String(DS.id);
    if (LOCAL_LANDCOVER_BY_DATASET.has(key)) return LOCAL_LANDCOVER_BY_DATASET.get(key);
    const raster = buildLocalLandCoverRaster(DS, zones);
    LOCAL_LANDCOVER_BY_DATASET.set(key, raster);
    return raster;
  }
  if (Array.isArray(zones) && LOCAL_LANDCOVER_BY_ZONES.has(zones)) return LOCAL_LANDCOVER_BY_ZONES.get(zones);
  const raster = buildLocalLandCoverRaster(DS, zones);
  if (Array.isArray(zones)) LOCAL_LANDCOVER_BY_ZONES.set(zones, raster);
  return raster;
}

function attachLocalLandCoverRaster(env, raster) {
  Object.defineProperty(env, "landCoverRaster", { value: raster, enumerable: false, writable: true, configurable: true });
  env.classAt = raster ? raster.classAt : () => 0;
  env.isForestAt = raster ? raster.isForestAt : () => false;
  env.isWetlandAt = raster ? raster.isWetlandAt : () => false;
  env.isBuiltupAt = raster ? raster.isBuiltupAt : () => false;
}

function buildLocalTerrainEnv(DS, options = {}) {
  const DS_CONTROL = datasetControlPoints(DS);
  const DS_ZONES = datasetZones(DS);
  const FRAME = options.aoGridFrame && typeof options.aoGridFrame.toGrid === "function"
    ? options.aoGridFrame
    : (datasetFrame(DS) ?? activeFrame());
  const ZONE = FRAME.zone;
  const HEMI = FRAME.hemisphere;
  const useDefaultControl = !options.controlPoints || options.controlPoints === DS_CONTROL;
  const riverCut = options.riverCut !== false;
  const railEmbankment = options.railEmbankment !== false;
  const control = (options.controlPoints ?? DS_CONTROL).map((q) => ({ ...q }));
  let model;
  if (useDefaultControl) {
    const key = (riverCut ? 2 : 0) | (railEmbankment ? 1 : 0);
    const cache = DS === LOCAL_DATASET ? DEFAULT_ELEV_MODELS : (DATASET_ELEV_MODELS.get(DS) ?? new Map());
    if (DS !== LOCAL_DATASET) DATASET_ELEV_MODELS.set(DS, cache);
    model = cache.get(key);
    if (!model) {
      model = makeElevationModel(DS_CONTROL, { riverCut, railEmbankment }, DS);
      cache.set(key, model);
    }
  } else {
    model = makeElevationModel(control, { riverCut, railEmbankment }, DS);
  }
  const baseZones = options.zones ?? DS_ZONES;
  const osmParsed = normalizeOsmBuildings(options.osmBuildings, { elevationAt: (e, n) => model(e, n) });
  let zones;
  if (DS === LOCAL_DATASET && baseZones === DS_ZONES && !(options.extraZones && options.extraZones.length) && osmParsed.length === 0) {
    if (!BASE_ZONES_INTERNAL) BASE_ZONES_INTERNAL = withInternal(LOCAL_DATASET_TERRAIN_ZONES);
    zones = BASE_ZONES_INTERNAL.slice();
  } else {
    zones = withInternal([...baseZones, ...(options.extraZones ?? []), ...osmParsed.map(osmBuildingZone)]);
  }

  const elevationAt = (a, b) => {
    if (typeof a === "number" && typeof b === "number") return model(a, b);
    const g = gridFromArgs(a, b, FRAME);
    if (g === null) return NaN;
    return model(g.e, g.n);
  };

  // terrain для computeLineOfSight между observer и target: вызов без точки
  // (концы линии) интерполируется вдоль этой линии.
  const losTerrain = (observer, target, extra = {}) => {
    const og = toAoGrid(observer, FRAME); const tg = toAoGrid(target, FRAME);
    const D = Math.hypot(tg.e - og.e, tg.n - og.n);
    // объёмные здания OSM: корпус здания жёстко перекрывает луч ниже groundElevationM + roofHeightM
    const callBuildings = extra && Array.isArray(extra.osmBuildings)
      ? normalizeOsmBuildings(extra.osmBuildings, { elevationAt: (e, n) => model(e, n) }) : null;
    const osmSegments = osmBuildingLosSegments(callBuildings ?? osmParsed, og, tg);
    const { osmBuildings: _ignoredOsm, obstacles: extraObstacles, ...extraRest } = extra ?? {};
    const mergedObstacles = [...(Array.isArray(extraObstacles) ? extraObstacles : []), ...osmSegments];
    return {
      ...extraRest,
      ...(mergedObstacles.length ? { obstacles: mergedObstacles } : {}),
      elevationAt: Object.assign((x, p) => {
        if (p && typeof p === "object") {
          if (typeof p.eastingM === "number" && typeof p.northingM === "number"
              && (p.zone === undefined || p.zone === ZONE)
              && (p.hemisphere === undefined || p.hemisphere === HEMI)) {
            return model(p.eastingM, p.northingM);
          }
          const g = toAoGrid(p, FRAME);
          return model(g.e, g.n);
        }
        if (typeof x === "number" && D > 0) {
          const f = clamp(x / D, 0, 1);
          return model(og.e + (tg.e - og.e) * f, og.n + (tg.n - og.n) * f);
        }
        return model(og.e, og.n);
      }, { _reusePointSafe: true, _demCacheId: getEnvDemId(env) }),
    };
  };

  const slopeAt = (a, b, opts = {}) => {
    const g = gridFromArgs(a, b, FRAME);
    const h = typeof opts === "number" ? opts : (opts.stepM ?? 5);
    const dzDx = (model(g.e + h, g.n) - model(g.e - h, g.n)) / (2 * h);
    const dzDy = (model(g.e, g.n + h) - model(g.e, g.n - h)) / (2 * h);
    const grad = Math.hypot(dzDx, dzDy);
    // экспозиция склона — направление наискорейшего спуска, азимут от севера по часовой
    let aspectDeg = null;
    if (grad > 1e-9) aspectDeg = (Math.atan2(-dzDx, -dzDy) / DEG + 360) % 360;
    return {
      slopeDeg: Math.atan(grad) / DEG,
      gradePercent: grad * 100,
      aspectDeg,
      dzDx,
      dzDy,
      elevationM: model(g.e, g.n),
      stepM: h,
      eastingM: g.e,
      northingM: g.n,
    };
  };

  const fastDemElevFn = Object.assign((x, p) => {
    if (p && typeof p === "object") {
      if (typeof p.eastingM === "number" && typeof p.northingM === "number"
          && (p.zone === undefined || p.zone === ZONE)
          && (p.hemisphere === undefined || p.hemisphere === HEMI)) {
        return model(p.eastingM, p.northingM);
      }
      const g = toAoGrid(p, FRAME);
      return model(g.e, g.n);
    }
    return NaN;
  }, { _reusePointSafe: true, _evalEN: model, _evalENZone: ZONE, _evalENHemisphere: HEMI });

  const env = {
    contractVersion: TERRAIN_DEM_CONTRACT_VERSION,
    kind: DS?.envKind ?? "local_terrain_env",
    ao: DS?.aoLabelRu ?? null,
    _fastLosTerrain: { elevationAt: fastDemElevFn },
    _hasOsmBuildings: () => osmParsed.length > 0,
    zone: ZONE,
    hemisphere: HEMI,
    elevationAt,
    slopeAt,
    controlPoints: control.map((q) => ({ ...q })),
    zones: zones.map(({ _poly, _line, _minE, _maxE, _minN, _maxN, ...z }) => z),
    referencePoints: (DS?.referencePoints ?? []).map((p) => ({ ...p })),
  };
  Object.defineProperty(env, "aoGridFrame", { value: FRAME, enumerable: false });

  const pick = (kinds) => env.zones.filter((z) => kinds.includes(z.kind));
  env.buildings = pick(["building"]);
  env.forests = pick(["forest", "treeline"]);
  env.brush = pick(["brush"]);
  env.rivers = pick(["river"]);
  env.bridges = pick(["bridge"]);
  env.fords = pick(["ford"]);
  env.crossings = [...env.bridges.map((b) => ({ ...b, type: "bridge" })), ...env.fords.map((f) => ({ ...f, type: "ford" }))];
  env.railways = pick(["railway"]);
  env.levelCrossings = pick(["level_crossing"]);
  env.berms = pick(["berm"]);
  env.craters = pick(["crater"]);
  env.fences = [];
  // зоны укрытий для preferCover в src/mgrs_pathfinding.js / planManeuverRoute
  env.coverAreas = [...env.forests, ...env.brush].map((z) => ({ id: z.id, polygon: z.polygon, cover: z.kind === "brush" ? "brush" : "forest" }));
  env.coverZones = env.coverAreas;
  // Статус рельефа — как у сред боя (battle_terrain_online): локальные данные набора загружены, без плоской замены.
  env.reliefStatus = {
    loaded: true,
    flatFallback: false,
    baselineM: null,
    source: "local_dataset:" + (DS?.id ?? "unknown"),
    labelRu: "рельеф: локальные данные",
  };
  env.coverLines = env.berms.map((z) => ({ id: z.id, points: z.polygon, radiusM: 8 }));
  // препятствия LOS: здания непрозрачны, лес ослабляет (Beer-Lambert)
  env.obstacles = [
    ...env.buildings.map((z) => ({ id: z.id, type: "urban", polygon: z.polygon, heightM: z.heightM ?? 8 })),
    ...env.forests.map((z) => ({ id: z.id, type: "forest", polygon: z.polygon, heightM: z.heightM ?? 15, density: z.density ?? 1 })),
  ];
  env.scene = { buildings: env.buildings, forests: env.forests };
  env.osmBuildings = osmParsed.map(({ polygonEN, ...b }) => b);
  env._osmParsed = osmParsed;
  env.engineeringState = options.engineeringState ?? null;
  env.smokeClouds = options.smokeClouds ?? [];
  env.losTerrain = losTerrain;
  env.terrain = { elevationAt };

  env.coverAt = (pos, engineeringState = env.engineeringState) => coverAt(pos, env, engineeringState);
  env.resolveSoldierCover = (soldier, engineeringState = env.engineeringState) => resolveSoldierCover(soldier, env, engineeringState);
  env._zones = zones;
  Object.defineProperty(env, "_model", { value: model, enumerable: false });
  const cacheableDefault = options.zones === undefined && baseZones === DS_ZONES
    && !(options.extraZones && options.extraZones.length) && osmParsed.length === 0;
  attachLocalLandCoverRaster(env, localLandCoverRasterFor(DS, zones, cacheableDefault));
  Object.defineProperty(env, "_landCoverDataset", { value: DS, enumerable: false, writable: true });
  elevationAt._demCacheId = getEnvDemId(env);
  fastDemElevFn._demCacheId = elevationAt._demCacheId;
  elevationAt._reusePointSafe = true;
  return env;
}

let DEFAULT_ENV = null;
function defaultEnv() {
  if (!DEFAULT_ENV) DEFAULT_ENV = LOCAL_DATASET ? createLocalDatasetTerrainEnv(LOCAL_DATASET.id) : buildLocalTerrainEnv(LOCAL_DATASET, {});
  return DEFAULT_ENV;
}

/** Высота рельефа AO по локальному набору данных (модель по умолчанию). Те же соглашения вызова, что и у env.elevationAt. */
export function elevationAt(a, b) { return defaultEnv().elevationAt(a, b); }

/** Уклон рельефа AO по локальному набору данных (модель по умолчанию). */
export function slopeAt(a, b, opts) { return defaultEnv().slopeAt(a, b, opts); }

/**
 * Укрытие в точке: естественные укрытия местности + инженерные фортификации; выбирается лучшая защита.
 */
export function coverAt(pos, env = null, engineeringState = null) {
  const hasEnvCover = Boolean(env && (env._zones || env.landCoverRaster));
  const E = hasEnvCover ? env : defaultEnv();
  const FRAME = aoGridFrameOf(E);
  const p = toAoGrid(pos, FRAME);
  const eng = engineeringState ?? (env && !hasEnvCover ? env : null) ?? E.engineeringState ?? null;
  const rasterCover = Boolean(E.landCoverRaster && typeof E.landCoverRaster.landCoverAt === "function");
  let best = Array.isArray(E._zones) && E._zones.length ? naturalCoverAt(p, E._zones, rasterCover) : null;
  if (E.landCoverRaster && typeof E.landCoverRaster.landCoverAt === "function") {
    const ll = (pos && typeof pos === "object" && typeof pos.lat === "number" && typeof pos.lon === "number")
      ? pos : aoPoint(p.e, p.n, FRAME);
    const kind = E.landCoverRaster.landCoverAt(ll.lat, ll.lon);
    if (kind === "building") best = better(best, coverRecord("building", "terrain", "застройка", "raster_10m_builtup"));
    else if (kind === "forest") best = better(best, coverRecord("forest", "terrain", "лес", "raster_10m_forest"));
  }
  best = better(best, engineeringCoverAt(eng, pos, p, FRAME));
  const out = best ?? coverRecord("open", "terrain", "открытое место");
  const res = { ...out, eastingM: p.e, northingM: p.n, mgrs: undefined, elevationM: E.elevationAt(p.e, p.n) };
  let _mgrs;
  Object.defineProperty(res, "mgrs", {
    enumerable: true,
    configurable: true,
    get() {
      if (_mgrs === undefined) _mgrs = aoPoint(p.e, p.n, FRAME).mgrs;
      return _mgrs;
    },
    set(v) { _mgrs = v; },
  });
  return res;
}

/**
 * Укрытие бойца с учётом стойки.
 * Возвращает { coverType, stance, directFireProtection, fragProtection, concealment, hitModifier, coverFactor, combatCover }.
 */
export function resolveSoldierCover(soldier, env = null, engineeringState = null) {
  const pos = soldier?.combatPosition ?? soldier?.position ?? soldier?.pos ?? (typeof soldier?.mgrs === "string" ? soldier.mgrs : null);
  let base;
  if (pos) base = coverAt(pos, env, engineeringState);
  else base = { ...coverRecord("open", "none", "открытое место") };
  // собственное укрытие бойца, если оно лучше (например, уже назначенный окоп)
  const own = soldier?.overheadCover ? "overhead_cover" : soldier?.cover;
  const ownMap = { trench: "trench", dugout: "overhead_cover", overhead_cover: "overhead_cover", building: "building", forest: "forest", fold: "berm", crater: "berm" };
  if (typeof own === "string" && ownMap[own]) {
    const rec = coverRecord(ownMap[own], "soldier", undefined, null, own === "crater" ? { combatCover: "crater" } : {});
    const b = better({ ...base }, rec);
    if (b === rec) base = { ...base, ...rec };
  }
  const stance = normalizeStance(soldier?.posture ?? soldier?.stance ?? soldier?.physics?.posture);
  const st = STANCE_INFO[stance] ?? STANCE_INFO.standing;
  const direct = clamp(base.directFireProtection + st.bonus * (1 - base.directFireProtection), 0, 0.97);
  const frag = clamp(base.fragProtection + st.bonus * 1.2 * (1 - base.fragProtection), 0, 0.97);
  const concealment = clamp(base.concealment + st.bonus * 0.8 * (1 - base.concealment), 0, 0.98);
  return {
    soldierId: soldier?.id ?? null,
    coverType: base.coverType,
    stance,
    directFireProtection: r3(direct),
    fragProtection: r3(frag),
    concealment: r3(concealment),
    terrainDirectFireProtection: base.directFireProtection,
    hitModifier: r3(clamp(1 - 0.8 * direct, 0.15, 1)),
    coverFactor: r3(direct),
    combatCover: base.combatCover ?? COVER_INFO[base.coverType]?.combat ?? "open",
    source: base.source,
    label: base.label,
    zoneId: base.zoneId ?? null,
  };
}

// ------------------------------------------------------------------ бой «боец против бойца»

function livingSoldiers(unit) {
  return (unit?.soldiers ?? []).filter((s) => s && isSoldierAlive(s) && s.evacuated !== true);
}

function hasWorldPos(s) {
  const p = s?.combatPosition ?? s?.position;
  if (!p) return false;
  if (typeof p === "string") return true;
  if (typeof p !== "object") return false;
  return typeof p.mgrs === "string" || (typeof p.lat === "number" && typeof p.lon === "number") || !!p.utm
    || typeof p.eastingM === "number" || typeof p.easting === "number";
}

function ensureWorldPositions(unit, bearingDeg, formation, frame = null) {
  const FR_ = frame ?? ACTIVE_FRAME ?? LOCAL_FRAME ?? activeFrame();
  const toGrid = (pos) => toAoGrid(pos, FR_);
  const ZONE = FR_.zone;
  const HEMI = FR_.hemisphere;
  const living = livingSoldiers(unit);
  if (!living.length) return;
  if (living.every(hasWorldPos)) {
    // нормализуем формат: squad_combat учитывает позицию бойца только при наличии lat/lon
    for (const s of living) {
      const p = s.combatPosition ?? s.position;
      const g = toGrid(p);
      const wp = worldPoint(ZONE, HEMI, g.e, g.n);
      if (s.position && typeof s.position === "object") s.position = { ...s.position, ...wp };
      else s.position = { ...wp };
      if (s.combatPosition && typeof s.combatPosition === "object" && !(typeof s.combatPosition.lat === "number")) {
        s.combatPosition = { ...s.combatPosition, ...wp };
      }
    }
    return;
  }
  updateSoldiersWorldPositions(unit, bearingDeg, formation);
  for (const s of living) {
    if (!hasWorldPos(s)) {
      const g = toGrid(unit.position ?? unit);
      s.position = worldPoint(ZONE, HEMI, g.e, g.n);
    } else {
      const g = toGrid(s.combatPosition ?? s.position);
      const wp = worldPoint(ZONE, HEMI, g.e, g.n);
      s.position = s.position && typeof s.position === "object" ? { ...s.position, ...wp } : { ...wp };
    }
  }
}

function segPolyIntervals(a, b, poly) {
  const ts = [];
  const D = Math.hypot(b.e - a.e, b.n - a.n);
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const c = poly[j]; const d = poly[i];
    const rx = b.e - a.e; const ry = b.n - a.n;
    const sx = d.e - c.e; const sy = d.n - c.n;
    const den = rx * sy - ry * sx;
    if (Math.abs(den) < 1e-12) continue;
    const t = ((c.e - a.e) * sy - (c.n - a.n) * sx) / den;
    const u = ((c.e - a.e) * ry - (c.n - a.n) * rx) / den;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) ts.push(t);
  }
  ts.sort((x, y) => x - y);
  const out = [];
  const inside = (t) => pointInPoly({ e: a.e + (b.e - a.e) * t, n: a.n + (b.n - a.n) * t }, poly);
  if (ts.length === 0) {
    if (inside(0.5)) out.push([0, D]);
    return out;
  }
  const bounds = [0, ...ts, 1];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const mid = (bounds[i] + bounds[i + 1]) / 2;
    if (bounds[i + 1] - bounds[i] > 1e-12 && inside(mid)) out.push([bounds[i] * D, bounds[i + 1] * D]);
  }
  return out;
}

const obstacleGeomCache = new WeakMap();
function getObstacleGeom(o) {
  const src = o.polygon;
  let g = obstacleGeomCache.get(o);
  if (g && g.src === src && g.snapshot.length === src.length * 2) {
    let same = true;
    for (let i = 0; i < src.length; i++) {
      const q = src[i];
      if (!Object.is(g.snapshot[2 * i], q.eastingM ?? q.easting) || !Object.is(g.snapshot[2 * i + 1], q.northingM ?? q.northing)) {
        same = false; break;
      }
    }
    if (same) return g;
  }
  const poly = src.map((q) => ({ e: q.eastingM ?? q.easting, n: q.northingM ?? q.northing }));
  const snapshot = new Array(poly.length * 2);
  for (let i = 0; i < poly.length; i++) { snapshot[2 * i] = poly[i].e; snapshot[2 * i + 1] = poly[i].n; }
  const b = computeBoundsEN(poly);
  g = { src, snapshot, poly, minE: b.minE, maxE: b.maxE, minN: b.minN, maxN: b.maxN };
  obstacleGeomCache.set(o, g);
  return g;
}

function losObstaclesAlong(env, a, b, targetId) {
  const obs = env.obstacles;
  if (!obs || !obs.length) return [];
  const segMinE = a.e < b.e ? a.e : b.e;
  const segMaxE = a.e > b.e ? a.e : b.e;
  const segMinN = a.n < b.n ? a.n : b.n;
  const segMaxN = a.n > b.n ? a.n : b.n;
  const out = [];
  for (let i = 0; i < obs.length; i++) {
    const o = obs[i];
    if (!o.polygon) continue;
    const g = getObstacleGeom(o);
    if (segMaxE < g.minE || segMinE > g.maxE || segMaxN < g.minN || segMinN > g.maxN) continue;
    for (const [s0, s1] of segPolyIntervals(a, b, g.poly)) {
      // препятствие, внутри которого стоит сама цель или стрелок у края, не должно закрывать цель целиком:
      // здание защищает находящегося внутри, но стрельба изнутри/по краю учитывается как укрытие, а не как блок LOS
      out.push({ id: o.id, type: o.type, startM: s0, endM: s1, heightM: o.heightM, density: o.density });
    }
  }
  return out;
}

function soldierStance(s, unit) {
  return normalizeStance(s?.posture ?? s?.stance ?? s?.physics?.posture ?? unit?.posture);
}

/**
 * Готовит боевое окружение для пары подразделений по реальным позициям бойцов.
 * Результат можно передавать напрямую как context в resolveSquadEngagement (src/squad_combat.js):
 *   coverBySoldierId, losByPair, terrain, scene.
 */
export function buildCombatEnvironmentForSquads(attacker, defender, terrainEnv = null, engineeringState = null, options = {}) {
  const env = terrainEnv && typeof terrainEnv.elevationAt === "function" ? terrainEnv : defaultEnv();
  const zonesEnv = (env._zones || env.landCoverRaster) ? env : defaultEnv();
  const FRAME = aoGridFrameOf(zonesEnv);
  const toGrid = (pos) => toAoGrid(pos, FRAME);
  const eng = engineeringState ?? env.engineeringState ?? null;
  const smokeClouds = options.smokeClouds ?? env.smokeClouds ?? [];
  const smokeBlock = options.smokeBlockTransmittance ?? 0.05;

  const brgAD = (() => {
    try {
      const a = toGrid(attacker.position ?? attacker); const b = toGrid(defender.position ?? defender);
      return (Math.atan2(b.e - a.e, b.n - a.n) / DEG + 360) % 360;
    } catch { return 0; }
  })();
  ensureWorldPositions(attacker, options.attackerBearingDeg ?? brgAD, options.attackerFormation ?? attacker?.formation ?? "offense", FRAME);
  ensureWorldPositions(defender, options.defenderBearingDeg ?? (brgAD + 180) % 360, options.defenderFormation ?? defender?.formation ?? "defense", FRAME);

  const A = livingSoldiers(attacker);
  const D = livingSoldiers(defender);

  const coverBySoldierId = {};
  const coverDetailsBySoldierId = {};
  const positionsBySoldierId = {};
  const gridBySoldierId = new Map();
  const elevBySoldierId = new Map();
  const hasSmoke = Array.isArray(smokeClouds) && smokeClouds.length > 0;
  for (const s of [...A, ...D]) {
    const c = resolveSoldierCover(s, zonesEnv, eng);
    coverDetailsBySoldierId[s.id] = c;
    coverBySoldierId[s.id] = c.combatCover;
    const g = toGrid(s.combatPosition ?? s.position);
    gridBySoldierId.set(s.id, g);
    const rawElev = env.elevationAt(g.e, g.n);
    elevBySoldierId.set(s.id, rawElev);
    positionsBySoldierId[s.id] = { ...aoPoint(g.e, g.n, FRAME), elevationM: r2(rawElev) };
  }

  const pairs = [];
  const losByPair = {};
  const pairsByShooterId = {};
  const distanceByPair = {};
  const obsCache = new Map();

  const evalPair = (sh, tg, shUnit, tgUnit, direction) => {
    const a = gridBySoldierId.get(sh.id) ?? toGrid(sh.combatPosition ?? sh.position);
    const b = gridBySoldierId.get(tg.id) ?? toGrid(tg.combatPosition ?? tg.position);
    const dist = Math.hypot(b.e - a.e, b.n - a.n);
    const pa = { eastingM: a.e, northingM: a.n, zone: FRAME.zone, hemisphere: FRAME.hemisphere };
    const pb = { eastingM: b.e, northingM: b.n, zone: FRAME.zone, hemisphere: FRAME.hemisphere };
    let los;
    if (dist <= 0.5) {
      los = { hasLOS: true, visibleFraction: 1, transmittance: 1, blockingPoint: null };
    } else {
      const obsKey = a.e + "," + a.n + "|" + b.e + "," + b.n;
      let obstacles = obsCache.get(obsKey);
      if (obstacles === undefined) {
        obstacles = losObstaclesAlong(zonesEnv, a, b, tg.id);
        obsCache.set(obsKey, obstacles);
      }
      const useFastTerrain = env._fastLosTerrain && typeof env._hasOsmBuildings === "function" && !env._hasOsmBuildings();
      los = computeLineOfSight({
        observer: pa,
        target: pb,
        observerStance: soldierStance(sh, shUnit),
        targetStance: soldierStance(tg, tgUnit),
        observerGroundM: useFastTerrain ? (elevBySoldierId.get(sh.id) ?? env.elevationAt(a.e, a.n)) : undefined,
        targetGroundM: useFastTerrain ? (elevBySoldierId.get(tg.id) ?? env.elevationAt(b.e, b.n)) : undefined,
        terrain: useFastTerrain ? env._fastLosTerrain : (typeof env.losTerrain === "function" ? env.losTerrain(pa, pb) : { elevationAt: (x, p) => env.elevationAt(x, p) }),
        obstacles: obstacles.length ? obstacles : undefined,
        landCoverRaster: zonesEnv.landCoverRaster ?? env.landCoverRaster ?? null,
        earthCurvature: options.earthCurvature ?? true,
        sampleStepM: options.sampleStepM ?? 2,
      });
    }
    const smoke = hasSmoke ? smokeTransmittanceAlong(pa, pb, smokeClouds, options.optic ?? "naked_eye") : { transmittance: 1 };
    const smokeT = smoke.transmittance;
    const forestT = typeof los.transmittance === "number" ? los.transmittance : 1;
    const transmittance = forestT * smokeT;
    const smokeBlocked = smokeT < smokeBlock;
    const hasLOS = Boolean(los.hasLOS) && !smokeBlocked;
    const visibleFraction = hasLOS ? (los.visibleFraction ?? 1) * smokeT : 0;
    const rec = {
      shooterId: sh.id,
      targetId: tg.id,
      direction,
      distanceM: r2(dist),
      hasLOS,
      geometricLOS: los.geometricLOS ?? Boolean(los.hasLOS),
      visibleFraction: r3(visibleFraction),
      transmittance: r3(transmittance),
      forestTransmittance: r3(forestT),
      smokeTransmittance: r3(smokeT),
      smokeBlocked,
      blockingPoint: los.blockingPoint ?? null,
      targetCover: coverDetailsBySoldierId[tg.id]?.coverType ?? "open",
    };
    pairs.push(rec);
    const key = sh.id + "|" + tg.id;
    losByPair[key] = { hasLOS, visibleFraction: rec.visibleFraction, distanceM: rec.distanceM };
    distanceByPair[key] = rec.distanceM;
    (pairsByShooterId[sh.id] ??= {})[tg.id] = rec;
    return rec;
  };

  for (const sh of A) for (const tg of D) evalPair(sh, tg, attacker, defender, "attacker_to_defender");
  if (options.includeReturnFire !== false) for (const sh of D) for (const tg of A) evalPair(sh, tg, defender, attacker, "defender_to_attacker");

  const forward = pairs.filter((p) => p.direction === "attacker_to_defender");
  const ds = forward.map((p) => p.distanceM);
  const clear = forward.filter((p) => p.hasLOS).length;
  const mean = ds.length ? ds.reduce((s, v) => s + v, 0) / ds.length : null;

  return {
    contractVersion: TERRAIN_DEM_CONTRACT_VERSION,
    attackerId: attacker?.id ?? null,
    defenderId: defender?.id ?? null,
    // поля контекста src/squad_combat.js
    coverBySoldierId,
    losByPair,
    terrain: { elevationAt: (x, p) => env.elevationAt(x, p) },
    scene: zonesEnv.scene ?? { buildings: [], forests: [] },
    earthCurvature: options.earthCurvature ?? true,
    rangeM: mean ?? undefined,
    // подробности
    coverDetailsBySoldierId,
    positionsBySoldierId,
    pairs,
    pairMatrix: pairsByShooterId,
    pairsByShooterId,
    distanceByPair,
    smokeClouds,
    attacker,
    defender,
    summary: {
      pairs: forward.length,
      meanDistanceM: mean === null ? null : r2(mean),
      minDistanceM: ds.length ? Math.min(...ds) : null,
      maxDistanceM: ds.length ? Math.max(...ds) : null,
      losClearRatio: forward.length ? r3(clear / forward.length) : null,
      losClearPairs: clear,
      livingAttackers: A.length,
      livingDefenders: D.length,
    },
  };
}


// ------------------------------------------------------------------ Блок 7: высота препятствий, линия горизонта, уклон и маршрутизация по стоимости
// Обратно-совместимое расширение: существующие экспорты и их поведение не меняются.

const OBSTACLE_DEFAULT_HEIGHT_M = Object.freeze({
  building: 8, urban: 8, forest: 15, treeline: 12, brush: 2.5, berm: 2.5,
});

function zonePolyEN(z) {
  if (z._poly) return z._poly;
  if (!z.polygon) return null;
  return z.polygon.map((q) => ({ e: q.eastingM ?? q.easting ?? q.e ?? q.x, n: q.northingM ?? q.northing ?? q.n ?? q.y }));
}

/**
 * Высота препятствия (лес, лесополоса, здание, кустарник, вал) над рельефом в точке, м.
 * envOrZones: окружение createLocalDatasetTerrainEnv, массив зон/препятствий или null (локальный набор данных по умолчанию).
 */
export function obstacleHeightAt(a, b = undefined, envOrZones = null) {
  let env = envOrZones;
  let g;
  if (typeof a === "number" && typeof b === "number") g = { e: a, n: b };
  else {
    if (b && !envOrZones && (Array.isArray(b) || typeof b === "object")) env = b;
    g = toAoGrid(a, env && !Array.isArray(env) ? aoGridFrameOf(env) : null);
  }
  let zones;
  if (Array.isArray(env)) zones = env;
  else if (env && Array.isArray(env._zones)) zones = env._zones;
  else if (env && Array.isArray(env.zones)) zones = env.zones;
  else if (env && Array.isArray(env.obstacles)) zones = env.obstacles;
  else zones = defaultEnv()._zones;
  let best = 0;
  let bestZone = null;
  for (const z of zones) {
    const kind = z.kind ?? z.type;
    if (!(kind in OBSTACLE_DEFAULT_HEIGHT_M) && typeof z.heightM !== "number" && typeof z.obstacleHeightM !== "number") continue;
    const poly = zonePolyEN(z);
    if (!poly || poly.length < 3) continue;
    if (!pointInPoly(g, poly)) continue;
    const h = z.obstacleHeightM ?? z.heightM ?? OBSTACLE_DEFAULT_HEIGHT_M[kind] ?? 0;
    if (h > best) { best = h; bestZone = z; }
  }
  obstacleHeightAt.lastZoneId = bestZone?.id ?? null;
  return best;
}

/**
 * Линия горизонта в точке: высота рельефа + высота препятствия, м.
 */
export function skylineElevationAt(a, b = undefined, envOrZones = null) {
  const env = Array.isArray(envOrZones) ? null : envOrZones;
  const elev = env && typeof env.elevationAt === "function" ? env.elevationAt(a, b) : elevationAt(a, b);
  return elev + obstacleHeightAt(a, b, envOrZones);
}

/** Предельные преодолеваемые уклоны и характерные уклоны начала заметного снижения скорости, градусы. */
export const SLOPE_MOBILITY_LIMITS = Object.freeze({
  tracked: Object.freeze({ maxSlopeDeg: 32, halfPenaltyDeg: 14, labelRu: "гусеничная техника" }),
  wheeled: Object.freeze({ maxSlopeDeg: 22, halfPenaltyDeg: 8, labelRu: "колёсная техника" }),
  foot: Object.freeze({ maxSlopeDeg: 45, halfPenaltyDeg: 20, labelRu: "пехота пешком" }),
});

const MOBILITY_ALIASES = Object.freeze({
  tracked: "tracked", track: "tracked", tracks: "tracked", caterpillar: "tracked",
  wheeled: "wheeled", wheel: "wheeled", wheels: "wheeled",
  foot: "foot", infantry: "foot", dismounted: "foot", pedestrian: "foot",
});

export function normalizeMobilityType(t) {
  const k = String(t ?? "tracked").toLowerCase().trim();
  return MOBILITY_ALIASES[k] ?? "tracked";
}

// Множители скорости по поверхности (согласованы с LAND_COVER_MATRIX в src/environment_weather.js).
const SURFACE_SPEED_MULT = Object.freeze({
  open_field: { tracked: 0.85, wheeled: 0.75, foot: 0.95 },
  forest: { tracked: 0.35, wheeled: 0.18, foot: 0.62 },
  urban_light: { tracked: 0.55, wheeled: 0.6, foot: 0.7 },
  urban_dense: { tracked: 0.4, wheeled: 0.45, foot: 0.62 },
  marsh_wetland: { tracked: 0.28, wheeled: 0.08, foot: 0.4 },
  road_paved: { tracked: 1.0, wheeled: 1.15, foot: 1.05 },
  dirt_road: { tracked: 0.9, wheeled: 0.85, foot: 1.0 },
  water: { tracked: 0, wheeled: 0, foot: 0.15 },
  ravine: { tracked: 0.45, wheeled: 0.25, foot: 0.55 },
  industrial: { tracked: 0.5, wheeled: 0.55, foot: 0.68 },
  trench_field: { tracked: 0.5, wheeled: 0.32, foot: 0.72 },
});
const SURFACE_ALIASES = Object.freeze({
  asphalt: "road_paved", paved: "road_paved", road: "road_paved", highway: "road_paved", paved_road: "road_paved",
  dirt: "dirt_road", track_road: "dirt_road", unpaved: "dirt_road", gravel: "dirt_road",
  field: "open_field", open: "open_field", meadow: "open_field", grass: "open_field",
  woods: "forest", wood: "forest", treeline: "forest",
  building: "urban_light", buildings: "urban_light", urban: "urban_light", village: "urban_light",
  city: "urban_dense", dense_urban: "urban_dense",
  marsh: "marsh_wetland", swamp: "marsh_wetland", wetland: "marsh_wetland", bog: "marsh_wetland",
  river: "water", lake: "water",
  gully: "ravine",
  factory: "industrial",
  trench: "trench_field", trenches: "trench_field",
});

export function normalizeSurfaceType(s) {
  const k = String(s ?? "open_field").toLowerCase().trim().replace(/[\s-]+/g, "_");
  if (k in SURFACE_SPEED_MULT) return k;
  return SURFACE_ALIASES[k] ?? "open_field";
}

export const MOBILITY_BASE_SPEED_MPS = Object.freeze({ tracked: 8, wheeled: 12, foot: 1.4 });

/**
 * Проходимость и множитель скорости по уклону, типу ходовой и поверхности.
 */
export function computeSlopeMobility(slopeDeg, mobilityType = "tracked", surfaceType = "open_field") {
  const mt = normalizeMobilityType(mobilityType);
  const st = normalizeSurfaceType(surfaceType);
  const lim = SLOPE_MOBILITY_LIMITS[mt];
  const slope = Math.abs(Number(slopeDeg) || 0);
  const surfaceMult = SURFACE_SPEED_MULT[st][mt];
  const logEntries = [];
  let slopeMult;
  let passable = true;
  if (slope >= lim.maxSlopeDeg) {
    slopeMult = 0;
    passable = false;
    logEntries.push(`${lim.labelRu}: уклон ${r2(slope)}° не меньше предельного ${lim.maxSlopeDeg}° — участок непроходим`);
  } else {
    // плавное снижение: на характерном уклоне halfPenaltyDeg скорость около половины
    const x = slope / lim.halfPenaltyDeg;
    slopeMult = 1 / (1 + x * x);
    // у самого предела дополнительное падение до нуля
    const edge = slope / lim.maxSlopeDeg;
    slopeMult *= Math.max(0, 1 - Math.pow(edge, 6));
  }
  if (surfaceMult <= 0) {
    passable = false;
    logEntries.push(`${lim.labelRu}: поверхность «${st}» непроходима без переправы или плавсредств`);
  }
  const speedMult = passable ? slopeMult * surfaceMult : 0;
  if (passable && slope > 0) {
    logEntries.push(`${lim.labelRu}: уклон ${r2(slope)}°, множитель уклона ${r3(slopeMult)}, поверхность «${st}» ×${surfaceMult}`);
  }
  return {
    mobilityType: mt,
    surfaceType: st,
    slopeDeg: r3(slope),
    maxSlopeDeg: lim.maxSlopeDeg,
    passable,
    slopeMult: r3(slopeMult),
    surfaceMult,
    speedMult: r3(speedMult),
    effectiveSpeedMps: r3(speedMult * MOBILITY_BASE_SPEED_MPS[mt]),
    labelRu: lim.labelRu,
    logEntries,
  };
}

function routeXY(p, frame = null) {
  if (Array.isArray(p)) return { x: p[0], y: p[1] };
  if (p && typeof p.x === "number" && typeof p.y === "number") return { x: p.x, y: p.y };
  const g = toAoGrid(p, frame);
  return { x: g.e, y: g.n };
}

class MinHeap {
  constructor() { this.a = []; }
  push(item) {
    const a = this.a; a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].f < a[i].f || (a[p].f === a[i].f && a[p].i <= a[i].i)) break;
      [a[p], a[i]] = [a[i], a[p]]; i = p;
    }
  }
  pop() {
    const a = this.a; const top = a[0]; const last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1; const rr = l + 1; let m = i;
        const less = (u, v) => a[u].f < a[v].f || (a[u].f === a[v].f && a[u].i < a[v].i);
        if (l < a.length && less(l, m)) m = l;
        if (rr < a.length && less(rr, m)) m = rr;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]]; i = m;
      }
    }
    return top;
  }
  get size() { return this.a.length; }
}

/**
 * Маршрут минимального времени по стоимости ребра distance / effectiveSpeed(slope, surface, mobilityType).
 * options: {
 *   mobilityType, cellSizeM = 25, marginM = 300, bounds: { minX, minY, maxX, maxY },
 *   elevationAt(x, y) | slopeAt(x, y) -> градусы | { slopeDeg },
 *   surfaceAt(x, y) -> тип поверхности, terrainEnv, baseSpeedMps,
 *   speedAt(x, y, slopeDeg, surface) — необязательная полная замена модели скорости
 * }
 * Возвращает { found, path: [{x, y}], costSec, lengthM, straightCostSec, straightLengthM, detoured, logEntries }.
 */
export function findCostOptimalRoute(start, goal, options = {}) {
  const mt = normalizeMobilityType(options.mobilityType);
  const routeFrame = options.terrainEnv && typeof options.terrainEnv === "object" ? aoGridFrameOf(options.terrainEnv) : null;
  const s = routeXY(start, routeFrame);
  const g = routeXY(goal, routeFrame);
  const cell = Math.max(2, options.cellSizeM ?? 25);
  const margin = options.marginM ?? Math.max(200, 0.5 * Math.hypot(g.x - s.x, g.y - s.y));
  const bnd = options.bounds ?? {
    minX: Math.min(s.x, g.x) - margin, maxX: Math.max(s.x, g.x) + margin,
    minY: Math.min(s.y, g.y) - margin, maxY: Math.max(s.y, g.y) + margin,
  };
  const terr = options.terrainEnv ?? null;
  const elevFn = typeof options.elevationAt === "function" ? options.elevationAt
    : terr && typeof terr.elevationAt === "function" ? (x, y) => terr.elevationAt(x, y) : null;
  const slopeFn = typeof options.slopeAt === "function" ? options.slopeAt
    : terr && typeof terr.slopeAt === "function" ? (x, y) => terr.slopeAt(x, y) : null;
  const surfaceFn = typeof options.surfaceAt === "function" ? options.surfaceAt : () => options.surfaceType ?? "open_field";
  const baseSpeed = options.baseSpeedMps ?? MOBILITY_BASE_SPEED_MPS[mt];

  const cols = Math.floor((bnd.maxX - bnd.minX) / cell) + 1;
  const rows = Math.floor((bnd.maxY - bnd.minY) / cell) + 1;
  const nodeX = (c) => bnd.minX + c * cell;
  const nodeY = (r) => bnd.minY + r * cell;

  const surfCache = new Map();
  const surfaceOf = (x, y) => {
    const key = x.toFixed(2) + "," + y.toFixed(2);
    if (!surfCache.has(key)) surfCache.set(key, normalizeSurfaceType(surfaceFn(x, y)));
    return surfCache.get(key);
  };
  const elevCache = new Map();
  const elevOf = (x, y) => {
    const key = x.toFixed(2) + "," + y.toFixed(2);
    if (!elevCache.has(key)) elevCache.set(key, elevFn ? elevFn(x, y) : 0);
    return elevCache.get(key);
  };

  // скорость в точке
  const speedAtPoint = (x, y, slopeDeg) => {
    const surf = surfaceOf(x, y);
    if (typeof options.speedAt === "function") {
      const v = options.speedAt(x, y, slopeDeg, surf);
      return Number.isFinite(v) && v > 0 ? v : 0;
    }
    const m = computeSlopeMobility(slopeDeg, mt, surf);
    return m.passable ? m.speedMult * baseSpeed : 0;
  };

  const edgeCost = (ax, ay, bx, by) => {
    const d = Math.hypot(bx - ax, by - ay);
    if (d <= 0) return { cost: 0, d: 0 };
    let slope;
    if (elevFn) {
      // наибольший продольный уклон по промежуточным отсчётам ребра: подъём с последующим спуском
      // не должен выглядеть ровным участком по разнице высот только на концах
      const nSub = Math.max(1, Math.ceil(d / Math.max(2, cell / 4)));
      let prevZ = elevOf(ax, ay);
      slope = 0;
      for (let k = 1; k <= nSub; k++) {
        const f = k / nSub;
        const z = k === nSub ? elevOf(bx, by) : elevOf(ax + (bx - ax) * f, ay + (by - ay) * f);
        const g = Math.atan(Math.abs(z - prevZ) / (d / nSub)) / DEG;
        if (g > slope) slope = g;
        prevZ = z;
      }
    }
    else if (slopeFn) {
      const mx = (ax + bx) / 2; const my = (ay + by) / 2;
      const sv = slopeFn(mx, my);
      slope = typeof sv === "number" ? sv : (sv?.slopeDeg ?? 0);
    } else slope = 0;
    // скорость ребра — худшая из концов и середины (чтобы не «проскакивать» узкую преграду)
    const v1 = speedAtPoint(ax, ay, slope);
    const v2 = speedAtPoint(bx, by, slope);
    const vm = speedAtPoint((ax + bx) / 2, (ay + by) / 2, slope);
    const v = Math.min(v1, v2, vm);
    if (!(v > 0)) return { cost: Infinity, d };
    return { cost: d / v, d };
  };

  // узлы: регулярная решётка + точные старт и цель
  const N = cols * rows;
  const xs = new Float64Array(N + 2);
  const ys = new Float64Array(N + 2);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) { const i = r * cols + c; xs[i] = nodeX(c); ys[i] = nodeY(r); }
  const iS = N; const iG = N + 1;
  xs[iS] = s.x; ys[iS] = s.y; xs[iG] = g.x; ys[iG] = g.y;

  const neighbors = (i) => {
    const out = [];
    if (i < N) {
      const r = Math.floor(i / cols); const c = i % cols;
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
        if (!dr && !dc) continue;
        const rr = r + dr; const cc = c + dc;
        if (rr < 0 || cc < 0 || rr >= rows || cc >= cols) continue;
        out.push(rr * cols + cc);
      }
    }
    return out;
  };
  const nearestLattice = (p) => {
    const c0 = Math.round((p.x - bnd.minX) / cell); const r0 = Math.round((p.y - bnd.minY) / cell);
    const out = [];
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
      const rr = r0 + dr; const cc = c0 + dc;
      if (rr < 0 || cc < 0 || rr >= rows || cc >= cols) continue;
      out.push(rr * cols + cc);
    }
    return out;
  };
  const startLinks = nearestLattice(s);
  const goalLinks = new Set(nearestLattice(g));

  const bestSpeed = baseSpeed * 1.2;
  const hCost = (i) => Math.hypot(xs[iG] - xs[i], ys[iG] - ys[i]) / bestSpeed;
  const dist = new Float64Array(N + 2).fill(Infinity);
  const prev = new Int32Array(N + 2).fill(-1);
  const closed = new Uint8Array(N + 2);
  const heap = new MinHeap();
  dist[iS] = 0;
  heap.push({ i: iS, f: hCost(iS) });
  let found = false;
  while (heap.size) {
    const { i } = heap.pop();
    if (closed[i]) continue;
    closed[i] = 1;
    if (i === iG) { found = true; break; }
    const cand = neighbors(i);
    if (i === iS) cand.push(...startLinks, iG);
    if (goalLinks.has(i)) cand.push(iG);
    for (const j of cand) {
      if (closed[j] || j === i) continue;
      const e = edgeCost(xs[i], ys[i], xs[j], ys[j]);
      if (!Number.isFinite(e.cost)) continue;
      const nd = dist[i] + e.cost;
      if (nd < dist[j] - 1e-9) {
        dist[j] = nd; prev[j] = i;
        heap.push({ i: j, f: nd + hCost(j) });
      }
    }
  }

  const straight = (() => {
    const D = Math.hypot(g.x - s.x, g.y - s.y);
    const steps = Math.max(1, Math.ceil(D / (cell / 2)));
    let cost = 0; let blocked = false;
    for (let k = 0; k < steps; k++) {
      const t0 = k / steps; const t1 = (k + 1) / steps;
      const e = edgeCost(s.x + (g.x - s.x) * t0, s.y + (g.y - s.y) * t0, s.x + (g.x - s.x) * t1, s.y + (g.y - s.y) * t1);
      if (!Number.isFinite(e.cost)) blocked = true;
      cost += e.cost;
    }
    return { lengthM: D, costSec: blocked ? Infinity : cost, blocked };
  })();

  const logEntries = [];
  if (!found) {
    logEntries.push(`Маршрут не найден: цель недостижима для типа «${SLOPE_MOBILITY_LIMITS[mt].labelRu}»`);
    return {
      found: false, mobilityType: mt, path: [], costSec: null, lengthM: null,
      straightCostSec: Number.isFinite(straight.costSec) ? r2(straight.costSec) : null,
      straightLengthM: r2(straight.lengthM), straightBlocked: straight.blocked, detoured: false, logEntries,
    };
  }
  const idx = [];
  for (let i = iG; i !== -1; i = prev[i]) idx.push(i);
  idx.reverse();
  const path = idx.map((i) => ({ x: r2(xs[i]), y: r2(ys[i]) }));
  let lengthM = 0;
  for (let k = 0; k + 1 < path.length; k++) lengthM += Math.hypot(path[k + 1].x - path[k].x, path[k + 1].y - path[k].y);
  const costSec = dist[iG];
  const detoured = lengthM > straight.lengthM * 1.02 + cell * 0.5;
  logEntries.push(`Маршрут по стоимости (${SLOPE_MOBILITY_LIMITS[mt].labelRu}): ${r2(lengthM)} м, ${r2(costSec)} с`
    + (Number.isFinite(straight.costSec) ? `; прямая ${r2(straight.lengthM)} м, ${r2(straight.costSec)} с` : `; прямая непроходима`)
    + (detoured ? "; выбран объезд крутого склона или труднопроходимой местности" : "; путь близок к прямой"));
  return {
    found: true,
    mobilityType: mt,
    path,
    costSec: r2(costSec),
    lengthM: r2(lengthM),
    straightCostSec: Number.isFinite(straight.costSec) ? r2(straight.costSec) : null,
    straightLengthM: r2(straight.lengthM),
    straightBlocked: straight.blocked,
    detoured,
    cellSizeM: cell,
    logEntries,
  };
}

// ------------------------------------------------------------------ объёмные здания OSM

function normalizeOsmBuildings(list, opts = {}) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item) continue;
    try {
      const b = item.parsed === true && Array.isArray(item.polygonEN) ? item : parseOsmBuilding(item, opts);
      if (Array.isArray(b.polygonEN) && b.polygonEN.length >= 3) out.push(b);
    } catch { /* объект без контура пропускается */ }
  }
  return out;
}

function osmBuildingZone(b, i) {
  return {
    id: "osm_building_" + (b.id ?? i),
    kind: "building",
    labelRu: b.name ? b.name : "Здание OSM",
    heightM: b.roofHeightM,
    osmBuilding: true,
    osmId: b.id ?? null,
    levels: b.levels,
    roofHeightM: b.roofHeightM,
    groundElevationM: b.groundElevationM,
    skylineElevationM: b.skylineElevationM,
    polygon: b.polygonEN.map((p) => aoPoint(p.e, p.n)),
  };
}

/** Отрезки луча observer->target внутри контуров зданий OSM как непрозрачные препятствия LOS. */
function osmBuildingLosSegments(buildings, og, tg) {
  const out = [];
  if (!buildings || !buildings.length) return out;
  for (let i = 0; i < buildings.length; i++) {
    const b = buildings[i];
    for (const [s0, s1] of segPolyIntervals(og, tg, b.polygonEN)) {
      out.push({
        id: "osm_building_" + (b.id ?? i), type: "urban", startM: s0, endM: s1,
        heightM: b.roofHeightM, osmBuilding: true, skylineElevationM: b.skylineElevationM,
      });
    }
  }
  return out;
}

/**
 * Добавить объёмные здания OSM в окружение: они входят в линию горизонта (рельеф + высота крыши),
 * жёстко перекрывают LOS корпусом и дают городское укрытие в coverAt.
 * Возвращает то же окружение.
 */
export function addOsmBuildingsToEnv(env, buildings, opts = {}) {
  const E = env && env._zones ? env : defaultEnv();
  const parsed = normalizeOsmBuildings(buildings, { ...opts, elevationAt: (e, n) => E.elevationAt(e, n) });
  const zones = withInternal(parsed.map(osmBuildingZone));
  E._zones.push(...zones);
  const pub = zones.map(({ _poly, _line, _minE, _maxE, _minN, _maxN, ...z }) => z);
  E.zones.push(...pub);
  E.buildings.push(...pub);
  E.obstacles.push(...pub.map((z) => ({ id: z.id, type: "urban", polygon: z.polygon, heightM: z.heightM, osmBuilding: true })));
  E.osmBuildings = [...(E.osmBuildings ?? []), ...parsed.map(({ polygonEN, ...b }) => b)];
  if (Array.isArray(E._osmParsed)) E._osmParsed.push(...parsed);
  E.scene = { ...(E.scene ?? {}), buildings: E.buildings };
  naturalCoverCaches.delete(E._zones);
  if (E._landCoverDataset !== undefined || E.kind === "local_terrain_env" || E.kind === "flat_terrain_env" || E._zones) {
    LOCAL_LANDCOVER_BY_ZONES.delete(E._zones);
    attachLocalLandCoverRaster(E, buildLocalLandCoverRaster(E._landCoverDataset ?? null, E._zones));
  }
  bumpEnvDemId(E);
  return E;
}

export { parseOsmBuilding };
export { getBuildingOpElevation, getBuildingCoverProfile, parseOsmLengthM, OSM_BUILDING_DEFAULTS } from "./terrain_providers.js";

export { distanceMeters };
/** Опорные точки встроенного локального набора (данные). */
export const LOCAL_DATASET_AO_REFERENCE_POINTS = Object.freeze((LOCAL_DATASET?.referencePoints ?? []).map((p) => Object.freeze({ ...p })));
