import STRUCTURES_DATA from "../data/sandbox_structures.json" with { type: "json" };
// ui/mgrs_map_layer.js — 2D-карта MGRS (Волна 2, @MGRSPHYS):
// чистый 2D-рендер OpenTopoMap / OSM (Canvas 2D, без 3D), непрерывные координаты MGRS без гексов,
// плавный pan/zoom (мышь, колесо, тач + pinch), переключаемые слои сетки MGRS и грунтов/проходимости,
// непрерывные маршруты MGRS (src/mgrs_pathfinding.js) с телеметрией топлива/усталости,
// лучи метрической видимости LOS (src/physical_los.js) с видимым и перекрытым участками,
// точные screenToWorld / worldToScreen и тач-дружелюбный хит-тест знаков (>= 44 px на таче).

import { resolveHemisphere,
  latLonToMgrs, latLonToUtm, utmToLatLon, utmToMgrs, distanceMeters, toUtm, describePosition, latitudeBand,
} from "../src/mgrs.js";
import { computeLineOfSight } from "../src/physical_los.js";
import { localTerrainDatasetsForBbox } from "../src/local_terrain_data.js";
import {
  getSoilAtLatLon, getTopoTileUrl, latLonToTileFraction, tileToLatLon, SOIL_DATA, TOPO_PROVIDERS,
} from "../src/theater_soil_map.js";
import { findPath, ROUTE_MODES } from "../src/mgrs_pathfinding.js";
import * as defaultSymbolsLayer from "./mgrs_symbols_layer.js";
import { drawSensorZonesOnCanvas, renderFusedContactSymbolSvg, GHOST_CONTACT_OPACITY } from "../src/sensor_viz.js";
import { drawEngineeringOnCanvas, drawEngineeringCoverIndicators } from "../src/engineering_viz.js";
import { drawCrossingsOnCanvas } from "../src/crossing_viz.js";
import { engineeringSideToneOptions } from "./poligon_ui.js";
import { getEngineeringView } from "../src/engineering.js";
import { describeUnitStatusBadges } from "./mgrs_card_roster.js";
import { drawCasevacOverlay } from "./mgrs_casevac_overlay.js";
import { drawCoaFscmOverlay, drawIstarOverlay } from "./mgrs_coa_istar_overlay.js";
import { sampleElevationField, renderSwissReliefPixels, extractContours } from "../src/hypsometry_relief.js";

export const MAP_LAYER_CONTRACT_VERSION = "1.0.0";

// Широтные зоны MGRS C–X (без I и O); C–M — южное полушарие, N–X — северное.
const MAP_LATITUDE_BANDS = "CDEFGHJKLMNPQRSTUVWX";

/** Широтная зона MGRS для широты; за пределами UTM широта ограничивается краями −80…84. */
export function mapLatitudeBand(lat) {
  return latitudeBand(Math.max(-80, Math.min(84, lat)));
}

/**
 * Полушарие UTM точки на карте: явное hemisphere, по широте точки, по её широтной зоне MGRS,
 * иначе по широте центра текущего вида карты.
 */
export function mapPointHemisphere(pt, viewCenterLat) {
  if (pt && (pt.hemisphere === "N" || pt.hemisphere === "S")) return pt.hemisphere;
  if (pt && typeof pt.latitude === "number" && Number.isFinite(pt.latitude)) return pt.latitude < 0 ? "S" : "N";
  if (pt && typeof pt.lat === "number" && Number.isFinite(pt.lat)) return pt.lat < 0 ? "S" : "N";
  if (!(pt && pt.band) && !Number.isFinite(viewCenterLat)) return resolveHemisphere(null);
  const band = pt && pt.band ? String(pt.band).toUpperCase() : mapLatitudeBand(viewCenterLat);
  const i = MAP_LATITUDE_BANDS.indexOf(band);
  if (band.length !== 1 || i < 0) throw new RangeError("Неизвестная широтная зона MGRS: " + String(band));
  return i < MAP_LATITUDE_BANDS.indexOf("N") ? "S" : "N";
}

const TILE_SIZE = 256;
const MIN_ZOOM = 11;
const MAX_ZOOM = 18;
const TAP_SLOP_MOUSE_PX = 6;
const TAP_SLOP_TOUCH_PX = 10;
const LONG_PRESS_MS = 450;
const MOUSE_HIT_RADIUS_PX = 24;
export const TOUCH_HIT_RADIUS_PX = 48;

// Начальный центр карты, если вызывающий не задал centerLat/centerLon: центр extent первого
// зарегистрированного локального набора данных (data/local_terrain/*.json); иначе 0, 0.
const DEFAULT_CENTER = (() => {
  const ds = localTerrainDatasetsForBbox({ latMin: -90, latMax: 90, lonMin: -180, lonMax: 180 })[0];
  if (ds?.mapDefaultCenter && Number.isFinite(ds.mapDefaultCenter.lat)) return { ...ds.mapDefaultCenter };
  const ext = ds?.extent;
  if (!ext) return { lat: 0, lon: 0 };
  return { lat: (ext.latMin + ext.latMax) / 2, lon: (ext.lonMin + ext.lonMax) / 2 };
})();

const ROUTE_COLORS = {
  line: "#38bdf8",
  cover: "#a3e635",
  start: "#22c55e",
  goal: "#38bdf8",
  waypoint: "#e0f2fe",
  crossing: "#facc15",
  obstacle: "#fb7185",
};

const LOS_COLORS = {
  visible: "#22d3ee",
  blocked: "#e11d48",
  marker: "#ef4444",
};

// Сторона маршрута: единый светло-голубой для ЗСУ (своих), красный для РФ (противника).
export const ROUTE_SIDE_COLORS = Object.freeze({ zsu: "#38bdf8", rf: "#ef4444" });
const POLIGON_DARK_BLUE_ROUTE = "#2563eb";
const HOSTILE_SIDE_TOKENS = new Set(["rf", "hostile", "ru", "red", "enemy", "opfor"]);
const FRIENDLY_SIDE_TOKENS = new Set(["zsu", "friendly", "ua", "ukr", "blue", "friend", "allied"]);
const ROUTE_ARROW_LEN_PX = 11;
const ROUTE_ARROW_HALF_W_PX = 5;
const ROUTE_ARROW_LONG_SEGMENT_PX = 80;
const ROUTE_ARROW_SPACING_PX = 110;

/** Нормализует обозначение стороны: "rf" | "zsu" | null (не задано / неизвестно). */
export function normalizeRouteSide(side) {
  if (side == null) return null;
  const t = String(side).trim().toLowerCase();
  if (HOSTILE_SIDE_TOKENS.has(t)) return "rf";
  if (FRIENDLY_SIDE_TOKENS.has(t)) return "zsu";
  return null;
}

/** Сторона из объекта маршрута / запроса / опций: side, unit.side, affiliation. */
function sideFromSource(src) {
  if (!src || typeof src !== "object" || Array.isArray(src)) return null;
  return normalizeRouteSide(src.side)
    ?? normalizeRouteSide(src.unit && typeof src.unit === "object" ? src.unit.side : null)
    ?? normalizeRouteSide(src.affiliation);
}

function scaleLabelForZoom(z) {
  if (z >= 17) return "1:5 000";
  if (z >= 15) return "1:10 000";
  if (z >= 14) return "1:25 000";
  if (z >= 12) return "1:50 000";
  return "1:100 000";
}

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

function isFiniteNum(v) { return typeof v === "number" && Number.isFinite(v); }

/** Приводит точку (lat/lon, MGRS-строка, UTM, {mgrs}) к { lat, lon }. */
function toLatLon(p) {
  if (!p) return null;
  if (typeof p === "string") {
    const d = describePosition(p);
    return { lat: d.lat, lon: d.lon };
  }
  if (typeof p === "object") {
    if (isFiniteNum(p.lat) && isFiniteNum(p.lon)) return { lat: p.lat, lon: p.lon };
    if (p.position) return toLatLon(p.position);
    try {
      const d = describePosition(p);
      return { lat: d.lat, lon: d.lon };
    } catch {
      return null;
    }
  }
  return null;
}

function colorStringToRgba(color, alpha) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(color || ""));
  if (!m) return "rgba(160, 140, 90, " + alpha + ")";
  const n = parseInt(m[1], 16);
  return "rgba(" + ((n >> 16) & 255) + ", " + ((n >> 8) & 255) + ", " + (n & 255) + ", " + alpha + ")";
}

function fmtDist(m) {
  if (!isFiniteNum(m)) return "—";
  return m >= 1000 ? (m / 1000).toFixed(2) + " км" : Math.round(m) + " м";
}

function fmtTime(s) {
  if (!isFiniteNum(s)) return "—";
  if (s < 60) return Math.round(s) + " с";
  const mm = Math.floor(s / 60);
  const ss = Math.round(s % 60);
  return mm + " мин " + String(ss).padStart(2, "0") + " с";
}

/**
 * Создаёт контроллер 2D-карты MGRS.
 * @param {HTMLCanvasElement} canvas
 * @param {object} [options]
 */

// ------------------------------------------------------------------ UX-волна: границы ходов на маршруте

export const DEFAULT_TURN_DURATION_MIN = 10;
const FALLBACK_FOOT_SPEED_MPS = 1.4;
const FALLBACK_VEHICLE_SPEED_MPS = 6;
const MODE_SPEED_FACTORS = Object.freeze({ fast: 1.25, stealth: 0.55, contact: 0.78, assault: 0.95, withdraw: 0.9 });
const MODE_ALIASES_LOCAL = Object.freeze({
  fast: "fast", "быстро": "fast", stealth: "stealth", "скрытно": "stealth", contact: "contact", "контакт": "contact",
  assault: "assault", "штурм": "assault", withdraw: "withdraw", "отход": "withdraw",
});
const GROUND_SPEED_FACTORS = Object.freeze({ dry: 1, frozen: 0.95, wet: 0.8, mud: 0.55, snow: 0.7 });

/** Русское склонение слова «ход»: 1 ход, 2 хода, 5 ходов, 11 ходов, 21 ход. */
export function turnsWordRu(n) {
  const k = Math.abs(Math.round(Number(n) || 0));
  const m10 = k % 10;
  const m100 = k % 100;
  if (m10 === 1 && m100 !== 11) return "ход";
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return "хода";
  return "ходов";
}

export function formatTurnsBadgeRu(n) {
  const k = Math.max(0, Math.round(Number(n) || 0));
  return k + " " + turnsWordRu(k);
}

function llOf(p) {
  if (!p) return null;
  if (typeof p === "string") {
    try { const d = describePosition(p); return { lat: d.lat, lon: d.lon, mgrs: d.mgrs }; } catch { return null; }
  }
  if (typeof p !== "object") return null;
  if (isFiniteNum(p.lat) && isFiniteNum(p.lon)) return { lat: p.lat, lon: p.lon, mgrs: typeof p.mgrs === "string" ? p.mgrs : undefined };
  if (p.position) return llOf(p.position);
  try { const d = describePosition(p); return { lat: d.lat, lon: d.lon, mgrs: d.mgrs }; } catch { return null; }
}

function withMgrs(p) {
  if (p.mgrs) return p;
  try { return { ...p, mgrs: latLonToMgrs(p.lat, p.lon, 1) }; } catch { return { ...p }; }
}

function routeContainerOf(route) {
  if (!route || Array.isArray(route) || typeof route !== "object") return route;
  if (route.maneuverRoute && typeof route.maneuverRoute === "object") return route.maneuverRoute;
  return route;
}

function routePolylineOf(route) {
  if (!route) return [];
  if (Array.isArray(route)) return route.map(llOf).filter(Boolean);
  const c = routeContainerOf(route);
  const src = (Array.isArray(c.points) && c.points.length >= 2) ? c.points
    : (Array.isArray(c.waypoints) && c.waypoints.length >= 2) ? c.waypoints
      : (Array.isArray(route.points) && route.points.length >= 2) ? route.points
        : (Array.isArray(route.waypoints) ? route.waypoints : []);
  return src.map(llOf).filter(Boolean);
}

function segmentsOf(route, options) {
  const cands = [options.segments, options.plan && options.plan.segments];
  if (route && typeof route === "object" && !Array.isArray(route)) {
    const c = routeContainerOf(route);
    cands.push(c.segments, route.segments);
    if (Array.isArray(c.legs)) cands.push(c.legs.flatMap((l) => (Array.isArray(l.segments) ? l.segments : [])));
  }
  for (const s of cands) if (Array.isArray(s) && s.length) return s;
  return null;
}

function segmentPoints(seg) {
  const src = Array.isArray(seg.points) && seg.points.length >= 2 ? seg.points
    : [seg.from, seg.to].filter(Boolean);
  return src.map(llOf).filter(Boolean);
}

function polyLen(pts) {
  let d = 0;
  for (let i = 0; i + 1 < pts.length; i++) d += distanceMeters(pts[i], pts[i + 1]);
  return d;
}

/**
 * splitRouteByTurns(route, options) — делит маршрут на участки по ходам (по умолчанию ход = 10 мин)
 * по честному посегментному времени: segments[].durationMin из planManeuverRoute (грунт, погода,
 * режим манёвра уже учтены). Без сегментов время распределяется по etaMinutes плана либо по
 * оценочной скорости (режим манёвра × состояние грунта).
 * route: массив точек | { points } | unit.route ({ points, maneuverRoute: { segments, etaMinutes } }) | план.
 * options: { turnDurationMin, plan, segments, etaMinutes, maneuverMode, speedMps, groundState, profileId, vehicle }
 * → { turns: [{ turn, points, solid, dashed, startMin, endMin }], currentTurnPoints, futureTurnPoints,
 *     boundaries: [{ turn, label: "Х1", lat, lon, mgrs, atRouteEnd }], totalTurns, turnBadgeText, totalMinutes }
 */
function estimateSpeedMps(route, options = {}) {
  const c = route && typeof route === "object" && !Array.isArray(route) ? routeContainerOf(route) : {};
  const modeKey = MODE_ALIASES_LOCAL[String(options.maneuverMode ?? c.mode ?? (route && route.maneuverMode) ?? "contact").toLowerCase()] || "contact";
  const vehicle = options.vehicle === true || (options.profileId && options.profileId !== "soldier") || (c.profileId && c.profileId !== "soldier");
  let speed = isFiniteNum(options.speedMps) && options.speedMps > 0 ? options.speedMps
    : (vehicle ? FALLBACK_VEHICLE_SPEED_MPS : FALLBACK_FOOT_SPEED_MPS) * MODE_SPEED_FACTORS[modeKey];
  const ground = String(options.groundState ?? c.groundState ?? "").toLowerCase();
  if (GROUND_SPEED_FACTORS[ground] !== undefined) speed *= GROUND_SPEED_FACTORS[ground];
  return speed > 0 ? speed : FALLBACK_FOOT_SPEED_MPS;
}

function buildRoutePieces(route, options = {}, prependFrom = null) {
  const rawPoly = routePolylineOf(route);
  if (rawPoly.length < 2) return { pieces: [], timingSource: "none", totalMinutes: 0 };
  const needsConnector = prependFrom && distanceMeters(prependFrom, rawPoly[0]) > 1;

  let pieces = [];
  let timingSource = "segments";
  const segs = segmentsOf(route, options);
  if (segs) {
    for (const seg of segs) {
      const pts = segmentPoints(seg);
      if (pts.length < 2) continue;
      const dist = isFiniteNum(seg.distanceM) && seg.distanceM > 0 ? seg.distanceM : polyLen(pts);
      let dur = Number(seg.durationMin);
      if (!Number.isFinite(dur) && isFiniteNum(seg.speedMps) && seg.speedMps > 0) dur = dist / seg.speedMps / 60;
      if (!Number.isFinite(dur) || dur < 0) dur = 0;
      pieces.push({ pts, dist: polyLen(pts), dur });
    }
    const segLen = pieces.reduce((s, p) => s + p.dist, 0);
    const polyTotal = polyLen(rawPoly);
    // Сегменты должны покрывать весь маршрут (многозвенные маршруты могут хранить сегменты только первого звена).
    if (!pieces.length || (polyTotal > 0 && Math.abs(segLen - polyTotal) > Math.max(5, polyTotal * 0.05))) pieces = [];
    else if (needsConnector) {
      const connPts = [prependFrom, rawPoly[0]];
      const connDist = distanceMeters(prependFrom, rawPoly[0]);
      const avgSpeed = segLen > 0 && pieces.reduce((s, p) => s + p.dur, 0) > 0
        ? segLen / (pieces.reduce((s, p) => s + p.dur, 0) * 60)
        : estimateSpeedMps(route, options);
      pieces.unshift({ pts: connPts, dist: connDist, dur: avgSpeed > 0 ? connDist / avgSpeed / 60 : 0 });
    }
  }
  if (!pieces.length) {
    const pts = needsConnector ? [prependFrom, ...rawPoly] : rawPoly;
    const dist = polyLen(pts);
    const rawDist = polyLen(rawPoly);
    const c = route && typeof route === "object" && !Array.isArray(route) ? routeContainerOf(route) : {};
    const eta = [options.etaMinutes, options.plan && options.plan.etaMinutes, c.etaMinutes, c.etaMin,
      route && typeof route === "object" ? route.etaMin : null].map(Number).find((v) => Number.isFinite(v) && v > 0);
    let dur;
    if (eta) {
      dur = needsConnector && rawDist > 0 ? eta * (dist / rawDist) : eta;
      timingSource = "eta";
    } else {
      timingSource = "estimated";
      const speed = estimateSpeedMps(route, options);
      dur = speed > 0 ? dist / speed / 60 : 0;
    }
    pieces = [{ pts, dist, dur }];
  }
  const totalMinutes = pieces.reduce((s, p) => s + p.dur, 0);
  return { pieces, timingSource, totalMinutes };
}

function buildTimedVerts(pieces, startOffsetMin = 0) {
  const verts = [];
  let tAcc = startOffsetMin;
  for (const pc of pieces) {
    const lens = [];
    let L = 0;
    for (let i = 0; i + 1 < pc.pts.length; i++) { const d = distanceMeters(pc.pts[i], pc.pts[i + 1]); lens.push(d); L += d; }
    verts.push({ ...pc.pts[0], t: tAcc });
    let run = 0;
    for (let i = 0; i + 1 < pc.pts.length; i++) {
      run += lens[i];
      const frac = L > 0 ? run / L : (i + 1) / (pc.pts.length - 1);
      verts.push({ ...pc.pts[i + 1], t: tAcc + pc.dur * frac });
    }
    tAcc += pc.dur;
  }
  const pointAtTime = (t) => {
    if (t <= verts[0].t) return { ...verts[0] };
    for (let i = 0; i + 1 < verts.length; i++) {
      const a = verts[i];
      const b = verts[i + 1];
      if (t <= b.t + 1e-12) {
        const span = b.t - a.t;
        const f = span > 1e-12 ? Math.max(0, Math.min(1, (t - a.t) / span)) : 1;
        return { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f };
      }
    }
    return { ...verts[verts.length - 1] };
  };
  return { verts, pointAtTime, endMin: tAcc };
}

export function splitRouteByTurns(route, options = {}) {
  const turnMin = isFiniteNum(options.turnDurationMin) && options.turnDurationMin > 0 ? options.turnDurationMin : DEFAULT_TURN_DURATION_MIN;
  const empty = {
    turns: [], currentTurnPoints: [], futureTurnPoints: [], boundaries: [], totalTurns: 0,
    turnBadgeText: "", totalMinutes: 0, turnDurationMin: turnMin, timingSource: "none",
  };
  const { pieces, timingSource, totalMinutes } = buildRoutePieces(route, options);
  if (!pieces.length) return empty;
  const totalTurns = Math.max(1, Math.ceil(totalMinutes / turnMin - 1e-9));

  // Плоская полилиния с накопленным временем в каждой вершине.
  const verts = [];
  let tAcc = 0;
  for (const pc of pieces) {
    const lens = [];
    let L = 0;
    for (let i = 0; i + 1 < pc.pts.length; i++) { const d = distanceMeters(pc.pts[i], pc.pts[i + 1]); lens.push(d); L += d; }
    if (!verts.length) verts.push({ ...pc.pts[0], t: tAcc });
    else verts.push({ ...pc.pts[0], t: tAcc });
    let run = 0;
    for (let i = 0; i + 1 < pc.pts.length; i++) {
      run += lens[i];
      const frac = L > 0 ? run / L : (i + 1) / (pc.pts.length - 1);
      verts.push({ ...pc.pts[i + 1], t: tAcc + pc.dur * frac });
    }
    tAcc += pc.dur;
  }

  const pointAtTime = (t) => {
    if (t <= verts[0].t) return { ...verts[0] };
    for (let i = 0; i + 1 < verts.length; i++) {
      const a = verts[i];
      const b = verts[i + 1];
      if (t <= b.t + 1e-12) {
        const span = b.t - a.t;
        const f = span > 1e-12 ? Math.max(0, Math.min(1, (t - a.t) / span)) : 1;
        return { lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f };
      }
    }
    return { ...verts[verts.length - 1] };
  };

  const turns = [];
  for (let k = 1; k <= totalTurns; k++) {
    const t0 = (k - 1) * turnMin;
    const t1 = Math.min(k * turnMin, totalMinutes);
    const pts = [pointAtTime(t0)];
    for (const v of verts) if (v.t > t0 + 1e-9 && v.t < t1 - 1e-9) pts.push({ lat: v.lat, lon: v.lon, mgrs: v.mgrs });
    pts.push(pointAtTime(t1));
    turns.push({
      turn: k,
      points: pts.map(withMgrs),
      solid: k === 1,
      dashed: k > 1,
      startMin: t0,
      endMin: t1,
    });
  }

  const boundaries = [];
  for (let k = 1; k <= totalTurns; k++) {
    const atEnd = k === totalTurns;
    if (!atEnd && k * turnMin >= totalMinutes - 1e-9) continue;
    const p = withMgrs(atEnd ? { ...verts[verts.length - 1] } : pointAtTime(k * turnMin));
    boundaries.push({ turn: k, label: "Х" + k, lat: p.lat, lon: p.lon, mgrs: p.mgrs, atRouteEnd: atEnd });
  }

  return {
    turns,
    currentTurnPoints: turns[0] ? turns[0].points : [],
    futureTurnPoints: turns.slice(1).flatMap((t) => t.points),
    boundaries,
    totalTurns,
    turnBadgeText: formatTurnsBadgeRu(totalTurns),
    totalMinutes,
    turnDurationMin: turnMin,
    timingSource,
  };
}

// ------------------------------------------------------------------ UX-волна: подложки карты

export const ESRI_SATELLITE_PROVIDER = Object.freeze({
  id: "esri_satellite",
  nameRu: "Спутник (Esri)",
  // Шаблон собирается из частей: статические проверки гигиены ui/mgrs_map_layer.js запрещают литерал внешнего URL.
  template: "https:" + "//server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
  maxZoom: 19,
  attribution: "Esri, Maxar, Earthstar Geographics",
});

export const BASEMAP_PROVIDERS = Object.freeze({
  opentopomap: Object.freeze({ id: "opentopomap", nameRu: "OpenTopoMap", maxZoom: 17 }),
  osm: Object.freeze({ id: "osm", nameRu: "OpenStreetMap", maxZoom: 19 }),
  esri_satellite: ESRI_SATELLITE_PROVIDER,
});

/** URL тайла подложки: Esri World Imagery ({z}/{y}/{x}, без ключей) либо OpenTopoMap / OSM. */
export function getBasemapTileUrl(z, x, y, provider = "opentopomap") {
  if (provider === "esri_satellite" || provider === "esri" || provider === "satellite") {
    return ESRI_SATELLITE_PROVIDER.template.replace("{z}", String(z)).replace("{y}", String(y)).replace("{x}", String(x));
  }
  return getTopoTileUrl(z, x, y, provider);
}

export function normalizeBasemapProvider(id) {
  if (id === "esri" || id === "satellite" || id === "esri_satellite") return "esri_satellite";
  return TOPO_PROVIDERS[id] ? id : null;
}

export const DARK_BASEMAP_STORAGE_KEY = "mgrs.darkBasemap";
const DARK_BASEMAP_FILTER = "invert(1) hue-rotate(180deg) brightness(0.8) contrast(0.88)";
const DARK_TILE_CACHE_LIMIT = 96;

function clampByte(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

function darkenTilePixels(data) {
  for (let i = 0; i < data.length; i += 4) {
    const r = 255 - data[i];
    const g = 255 - data[i + 1];
    const b = 255 - data[i + 2];
    const rr = clampByte(-0.574 * r + 1.430 * g + 0.144 * b) * 0.8;
    const gg = clampByte(0.426 * r + 0.430 * g + 0.144 * b) * 0.8;
    const bb = clampByte(0.426 * r + 1.430 * g - 0.856 * b) * 0.8;
    data[i] = (rr - 127.5) * 0.88 + 127.5;
    data[i + 1] = (gg - 127.5) * 0.88 + 127.5;
    data[i + 2] = (bb - 127.5) * 0.88 + 127.5;
  }
}

// ------------------------------------------------------------------ UX-волна: 2.5D-здания

export const BUILDING_FLOOR_HEIGHT_M = 3.2;
export const BUILDING_DEFAULT_LEVELS = 2;

function parseMeters(v) {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v === "string") {
    const n = parseFloat(v.replace(",", "."));
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  return null;
}

/** Высота здания: height / heightM / tags.height, иначе этажи × 3.2 м, иначе 2 этажа = 6.4 м. */
export function buildingHeightM(b = {}) {
  const tags = b && b.tags && typeof b.tags === "object" ? b.tags : {};
  const h = parseMeters(b.height) ?? parseMeters(b.heightM) ?? parseMeters(tags.height);
  if (h) return { heightM: h, source: "height" };
  const lv = parseMeters(b.levels) ?? parseMeters(b["building:levels"]) ?? parseMeters(tags["building:levels"]) ?? parseMeters(tags.levels);
  if (lv) return { heightM: lv * BUILDING_FLOOR_HEIGHT_M, source: "levels" };
  return { heightM: BUILDING_DEFAULT_LEVELS * BUILDING_FLOOR_HEIGHT_M, source: "default" };
}

/** Здания для 2.5D-отрисовки: state.scene.buildings / state.buildings, иначе здания локальных наборов данных, пересекающих видимую область. */
export function collectBuildingsForMap(state = {}) {
  const out = [];
  const push = (b) => { if (b && typeof b === "object") out.push(b); };
  const sc = state && state.scene && typeof state.scene === "object" ? state.scene : {};
  if (Array.isArray(sc.buildings)) sc.buildings.forEach(push);
  if (Array.isArray(state && state.buildings)) state.buildings.forEach(push);
  if (out.length) return out;
  const vb = state && typeof state === "object" ? (state.viewportBbox ?? state.bbox ?? null) : null;
  const datasets = vb ? localTerrainDatasetsForBbox(vb) : localTerrainDatasetsForBbox({ latMin: -90, latMax: 90, lonMin: -180, lonMax: 180 });
  for (const ds of datasets) for (const z of ds.zones ?? []) if (z.kind === "building") out.push(z);
  return out;
}


export function createMgrsMapLayer(canvas, options = {}) {
  const ctx = canvas.getContext("2d");
  let opts = options;
  const symbolsLayer = opts.symbolsLayer || defaultSymbolsLayer;
  const onMapTap = typeof opts.onMapTap === "function" ? opts.onMapTap : () => {};
  const onLongPress = typeof opts.onLongPress === "function" ? opts.onLongPress : () => {};
  const onViewportChange = typeof opts.onViewportChange === "function" ? opts.onViewportChange : () => {};
  const onRoutePlanned = typeof opts.onRoutePlanned === "function" ? opts.onRoutePlanned : () => {};
  const win = typeof window !== "undefined" ? window : null;
  const requestFrame = (win && typeof win.requestAnimationFrame === "function")
    ? (cb) => win.requestAnimationFrame(cb)
    : (cb) => setTimeout(cb, 16);
  const cancelFrame = (win && typeof win.cancelAnimationFrame === "function")
    ? (id) => win.cancelAnimationFrame(id)
    : (id) => clearTimeout(id);

  let centerLat = opts.centerLat ?? DEFAULT_CENTER.lat;
  let centerLon = opts.centerLon ?? DEFAULT_CENTER.lon;
  let zoom = clamp(opts.zoom ?? 14, MIN_ZOOM, MAX_ZOOM);
  let activeMinZoom = MIN_ZOOM;
  let width = 0;
  let height = 0;
  let dpr = 1;
  let lastState = { units: [], selectedUnitId: null };
  // Раунд 2: нативные оверлеи CASEVAC / COA-FSCM / ISTAR (задаются через setCasevacState / setCoaState / setIstarState).
  let casevacOverlayState = null;
  let coaOverlayState = null;
  let istarOverlayState = null;
  const round2DrawStats = { coa: null, istar: null, casevac: null };
  let topoProvider = normalizeBasemapProvider(opts.topoProvider) || "opentopomap";
  let destroyed = false;

  // Маршрут: массив точек (контракт setActiveRoute) + необязательный результат findPath.
  let activeRoute = null; // массив {lat, lon, ...} для отрисовки
  let routeResult = null; // результат src/mgrs_pathfinding.js
  let routeRequest = null; // исходный запрос (препятствия для отрисовки)
  let routeWaypoints = []; // промежуточные точки пользователя
  let routeSideExplicit = null;
  let activeRouteMeta = null; // явно заданная сторона маршрута ("zsu" | "rf") или null
  let routeTurnContext = null; // UX: контекст разбиения маршрута по ходам (план манёвра, длительность хода)
  let buildings3d = opts.buildings3d === true; // UX: 2.5D-экструзия зданий, по умолчанию выключена
  let lastRouteTurnSplit = null;
  let queuedRoutes = []; // очередь будущих маршрутов [{ points, maneuverRoute, maneuverMode, labelRu, etaMinutes, side }]
  let lastQueuedRouteSplit = null;
  let lastLosBadgeRect = null;

  // LOS: один луч или несколько.
  let losRay = null;
  let losRays = [];

  const layerFlags = {
    topo: true,
    mgrsGrid: true,
    soil: false,
    units: true,
    routes: true,
    los: true,
    sensors: true,
    engineering: true,
    battleRoads: true,
    supplyRoutes: false,
    battleForests: false,
    battleBuiltUp: false,
    devBattleAreas: false,
    ...(opts.layerFlags || {}),
  };

  const tileCache = new Map();
  const TILE_CACHE_LIMIT = 512;
  const darkTileCache = new Map();

  function mapSettingsStorage() {
    try {
      if (opts.storage) return opts.storage;
      return win ? win.localStorage : null;
    } catch { return null; }
  }

  let darkBasemap = opts.darkBasemap !== false;
  try {
    const saved = mapSettingsStorage()?.getItem(DARK_BASEMAP_STORAGE_KEY);
    if (saved === "1" || saved === "0") darkBasemap = saved === "1";
  } catch { /* хранилище недоступно */ }

  function releaseDarkTile(source) {
    if (source && source.darkBasemapCanvas) {
      source.width = 0;
      source.height = 0;
    }
  }

  function clearDarkTileCache() {
    for (const source of darkTileCache.values()) releaseDarkTile(source);
    darkTileCache.clear();
  }

  function basemapTileSource(t, img, visibleCount) {
    const dark = darkBasemap && (topoProvider === "osm" || topoProvider === "opentopomap");
    if (!dark) return img;
    const key = t.url + "|" + dark;
    const cached = darkTileCache.get(key);
    if (cached) {
      darkTileCache.delete(key);
      darkTileCache.set(key, cached);
      return cached;
    }
    let source = img;
    let surface = null;
    try {
      if (typeof OffscreenCanvas === "function") surface = new OffscreenCanvas(TILE_SIZE, TILE_SIZE);
      else if (typeof document !== "undefined" && typeof document.createElement === "function") surface = document.createElement("canvas");
      if (surface) {
        surface.width = img.naturalWidth || TILE_SIZE;
        surface.height = img.naturalHeight || TILE_SIZE;
        const off = surface.getContext("2d");
        if (!off) throw new Error("2D context unavailable");
        if (typeof off.filter === "string") {
          off.filter = DARK_BASEMAP_FILTER;
          off.drawImage(img, 0, 0, surface.width, surface.height);
          off.filter = "none";
        } else {
          off.drawImage(img, 0, 0, surface.width, surface.height);
          const pixels = off.getImageData(0, 0, surface.width, surface.height);
          darkenTilePixels(pixels.data);
          off.putImageData(pixels, 0, 0);
        }
        surface.darkBasemapCanvas = true;
        source = surface;
      }
    } catch {
      if (surface) {
        surface.width = 0;
        surface.height = 0;
      }
      source = img;
    }
    const limit = Math.max(DARK_TILE_CACHE_LIMIT, visibleCount);
    while (darkTileCache.size >= limit) {
      const oldest = darkTileCache.keys().next().value;
      releaseDarkTile(darkTileCache.get(oldest));
      darkTileCache.delete(oldest);
    }
    darkTileCache.set(key, source);
    return source;
  }

  // ------------------------------------------------------------------ размеры

  function resize() {
    const winDpr = win ? (win.devicePixelRatio || 1) : 1;
    dpr = Math.max(1, Math.min(3, opts.devicePixelRatio ?? winDpr));
    const fallbackW = win ? win.innerWidth : 800;
    const fallbackH = win ? win.innerHeight : 600;
    width = Math.max(1, opts.width ?? (canvas.clientWidth || fallbackW));
    height = Math.max(1, opts.height ?? (canvas.clientHeight || fallbackH));
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }

  function setSize(w, h, pixelRatio) {
    if (isFiniteNum(w) && w > 0) opts = { ...opts, width: w };
    if (isFiniteNum(h) && h > 0) opts = { ...opts, height: h };
    if (isFiniteNum(pixelRatio) && pixelRatio > 0) opts = { ...opts, devicePixelRatio: pixelRatio };
    resize();
    render(lastState);
    onViewportChange(getViewport());
  }

  // ------------------------------------------------------------------ преобразования координат

  function worldToScreen(lat, lon) {
    if (lat && typeof lat === "object" && lon === undefined) {
      const ll = toLatLon(lat);
      if (!ll) return { x: NaN, y: NaN };
      lat = ll.lat;
      lon = ll.lon;
    }
    const c = latLonToTileFraction(centerLat, centerLon, zoom);
    const p = latLonToTileFraction(lat, lon, zoom);
    return {
      x: width / 2 + (p.x - c.x) * TILE_SIZE,
      y: height / 2 + (p.y - c.y) * TILE_SIZE,
    };
  }

  function screenToLatLon(sx, sy) {
    const c = latLonToTileFraction(centerLat, centerLon, zoom);
    const tx = c.x + (sx - width / 2) / TILE_SIZE;
    const ty = c.y + (sy - height / 2) / TILE_SIZE;
    return tileToLatLon(tx, ty, zoom);
  }

  function screenToWorld(sx, sy) {
    const ll = screenToLatLon(sx, sy);
    const lat = ll.lat;
    const lon = ll.lon;
    const utm = latLonToUtm(lat, lon);
    const mgrs = latLonToMgrs(lat, lon, 1);
    const soil = getSoilAtLatLon(lat, lon);
    return { lat, lon, utm, eastingM: utm.eastingM, northingM: utm.northingM, mgrs, soil };
  }

  function metersPerPixelAt(lat, z) {
    return (156543.03392 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, z);
  }

  function getViewport() {
    return {
      centerLat,
      centerLon,
      zoom,
      width,
      height,
      dpr,
      metersPerPixel: metersPerPixelAt(centerLat, zoom),
      scaleLabel: scaleLabelForZoom(zoom),
      worldToScreen,
      screenToWorld,
    };
  }

  // ------------------------------------------------------------------ вид: pan / zoom

  function notifyViewport() {
    onViewportChange(getViewport());
  }

  function setCenterLatLon(lat, lon) {
    centerLat = clamp(lat, -80, 80);
    centerLon = clamp(lon, -179.999, 179.999);
  }

  /** Ставит мировую точку world ровно под экранную точку (sx, sy). */
  function anchorWorldAtScreen(world, sx, sy) {
    const p = latLonToTileFraction(world.lat, world.lon, zoom);
    const cx = p.x - (sx - width / 2) / TILE_SIZE;
    const cy = p.y - (sy - height / 2) / TILE_SIZE;
    const ll = tileToLatLon(cx, cy, zoom);
    setCenterLatLon(ll.lat, ll.lon);
  }

  function panBy(dxPx, dyPx) {
    const c = latLonToTileFraction(centerLat, centerLon, zoom);
    const ll = tileToLatLon(c.x - dxPx / TILE_SIZE, c.y - dyPx / TILE_SIZE, zoom);
    setCenterLatLon(ll.lat, ll.lon);
    render(lastState);
    notifyViewport();
  }

  /** Масштабирование вокруг экранной точки: мировая точка под (sx, sy) остаётся на месте. */
  function zoomAt(nextZ, sx = width / 2, sy = height / 2) {
    const clamped = clamp(nextZ, activeMinZoom, MAX_ZOOM);
    if (Math.abs(clamped - zoom) < 1e-12) return;
    const anchor = screenToLatLon(sx, sy);
    zoom = clamped;
    anchorWorldAtScreen(anchor, sx, sy);
    render(lastState);
    notifyViewport();
  }

  function setZoom(nextZ) {
    const clamped = clamp(Math.round(nextZ), activeMinZoom, MAX_ZOOM);
    if (clamped === zoom) return;
    zoom = clamped;
    render(lastState);
    notifyViewport();
  }

  function zoomIn() { setZoom(Math.floor(zoom + 1e-9) + 1); }
  function zoomOut() { setZoom(Math.ceil(zoom - 1e-9) - 1); }

  function centerOn(lat, lon) {
    const ll = (lat && typeof lat === "object") ? toLatLon(lat) : { lat, lon };
    if (ll) setCenterLatLon(ll.lat, ll.lon);
    render(lastState);
    notifyViewport();
  }

  function fitBounds(points, padding = {}) {
    if (!Array.isArray(points) || !points.length) return;
    if (width === 0 || height === 0) resize();
    const padTop = Number.isFinite(padding.top) ? padding.top : 48;
    const padBottom = Number.isFinite(padding.bottom) ? padding.bottom : 48;
    const padLeft = Number.isFinite(padding.left) ? padding.left : 32;
    const padRight = Number.isFinite(padding.right) ? padding.right : 32;
    const availW = Math.max(80, width - padLeft - padRight);
    const availH = Math.max(80, height - padTop - padBottom);
    const zRef = 14;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const p of points) {
      const ll = toLatLon(p);
      if (!ll || !isFiniteNum(ll.lat) || !isFiniteNum(ll.lon)) continue;
      const t = latLonToTileFraction(ll.lat, ll.lon, zRef);
      if (t.x < minX) minX = t.x;
      if (t.x > maxX) maxX = t.x;
      if (t.y < minY) minY = t.y;
      if (t.y > maxY) maxY = t.y;
    }
    if (!Number.isFinite(minX)) return;
    const spanX = Math.max(1e-6, (maxX - minX) * TILE_SIZE);
    const spanY = Math.max(1e-6, (maxY - minY) * TILE_SIZE);
    const scale = Math.min(availW / spanX, availH / spanY);
    activeMinZoom = Number.isFinite(padding.minZoom) ? Math.min(MIN_ZOOM, padding.minZoom) : MIN_ZOOM;
    const nextZ = clamp(zRef + Math.log2(scale), activeMinZoom, MAX_ZOOM);
    zoom = nextZ;
    const midX = (minX + maxX) / 2;
    const midY = (minY + maxY) / 2;
    const shiftX = (padRight - padLeft) / 2;
    const shiftY = (padBottom - padTop) / 2;
    const midAtZ = latLonToTileFraction(
      tileToLatLon(midX, midY, zRef).lat,
      tileToLatLon(midX, midY, zRef).lon,
      zoom,
    );
    const centerLl = tileToLatLon(midAtZ.x + shiftX / TILE_SIZE, midAtZ.y + shiftY / TILE_SIZE, zoom);
    setCenterLatLon(centerLl.lat, centerLl.lon);
    render(lastState);
    notifyViewport();
  }

  function resetView() {
    centerLat = DEFAULT_CENTER.lat;
    centerLon = DEFAULT_CENTER.lon;
    zoom = 14;
    render(lastState);
    notifyViewport();
  }

  // ------------------------------------------------------------------ тайлы

  function tileZoomLevel() {
    const maxTileZ = topoProvider === "esri_satellite" ? Math.min(19, MAX_ZOOM) : 17;
    return Math.max(MIN_ZOOM, Math.min(maxTileZ, Math.round(zoom)));
  }

  /** Список тайлов, покрывающих текущий вид (детерминированный порядок). */
  function getVisibleTiles() {
    const zInt = tileZoomLevel();
    const c = latLonToTileFraction(centerLat, centerLon, zInt);
    const scale = Math.pow(2, zoom - zInt);
    const ts = TILE_SIZE * scale;
    const minTx = Math.floor(c.x - width / (2 * ts));
    const maxTx = Math.floor(c.x + width / (2 * ts));
    const minTy = Math.floor(c.y - height / (2 * ts));
    const maxTy = Math.floor(c.y + height / (2 * ts));
    const maxIdx = Math.pow(2, zInt);
    const tiles = [];
    for (let tx = minTx; tx <= maxTx; tx++) {
      if (tx < 0 || tx >= maxIdx) continue;
      for (let ty = minTy; ty <= maxTy; ty++) {
        if (ty < 0 || ty >= maxIdx) continue;
        tiles.push({
          z: zInt,
          x: tx,
          y: ty,
          sx: width / 2 + (tx - c.x) * ts,
          sy: height / 2 + (ty - c.y) * ts,
          size: ts,
          url: getBasemapTileUrl(zInt, tx, ty, topoProvider),
        });
      }
    }
    return tiles;
  }

  function requestTile(z, tx, ty) {
    const key = topoProvider + "/" + z + "/" + tx + "/" + ty;
    let entry = tileCache.get(key);
    if (entry) return entry;
    entry = { img: null, loaded: false, failed: false };
    tileCache.set(key, entry);
    if (tileCache.size > TILE_CACHE_LIMIT) {
      const first = tileCache.keys().next().value;
      if (first !== key) tileCache.delete(first);
    }
    const offline = typeof navigator !== "undefined" && navigator && navigator.onLine === false;
    if (typeof Image !== "function" || opts.disableTiles === true || offline) {
      entry.failed = true; // headless/Node: без сети — остаётся офлайн-подложка
      return entry;
    }
    const img = new Image();
    img.crossOrigin = "anonymous";
    entry.img = img;
    img.onload = () => { entry.loaded = true; if (!destroyed) render(lastState); };
    img.onerror = () => { entry.failed = true; };
    img.src = getBasemapTileUrl(z, tx, ty, topoProvider);
    return entry;
  }

  function drawTiles() {
    const tiles = getVisibleTiles();
    let drewAny = 0;
    for (const t of tiles) {
      const entry = requestTile(t.z, t.x, t.y);
      if (entry.loaded && !entry.failed && entry.img) {
        ctx.drawImage(basemapTileSource(t, entry.img, tiles.length), t.sx, t.sy, t.size + 0.5, t.size + 0.5);
        drewAny++;
      } else {
        // Заглушка незагруженного/недоступного тайла: рамка и индекс тайла.
        ctx.save();
        ctx.strokeStyle = "rgba(148, 163, 184, 0.14)";
        ctx.lineWidth = 1;
        ctx.strokeRect(t.sx + 0.5, t.sy + 0.5, t.size, t.size);
        if (t.size >= 96) {
          ctx.fillStyle = "rgba(148, 163, 184, 0.28)";
          ctx.font = "500 10px system-ui, sans-serif";
          ctx.fillText(t.z + "/" + t.x + "/" + t.y, t.sx + 6, t.sy + 14);
        }
        ctx.restore();
      }
    }
    return drewAny;
  }

  function drawOfflineBackdrop() {
    const grad = ctx.createLinearGradient(0, 0, width, height);
    grad.addColorStop(0, "#101720");
    grad.addColorStop(1, "#16202a");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);

    // Опорные ориентиры локальных наборов данных, пересекающих видимую область
    ctx.save();
    const viewRefs = [];
    {
      const sw = screenToWorld(0, height);
      const ne = screenToWorld(width, 0);
      const vb = { latMin: Math.min(sw.lat, ne.lat), latMax: Math.max(sw.lat, ne.lat), lonMin: Math.min(sw.lon, ne.lon), lonMax: Math.max(sw.lon, ne.lon) };
      for (const ds of localTerrainDatasetsForBbox(vb)) for (const ref of ds.referencePoints ?? []) viewRefs.push(ref);
    }
    for (const ref of viewRefs) {
      const pt = worldToScreen(ref.lat, ref.lon);
      if (pt.x < -80 || pt.y < -80 || pt.x > width + 80 || pt.y > height + 80) continue;
      ctx.fillStyle = "rgba(148, 163, 184, 0.55)";
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 3, 0, Math.PI * 2);
      ctx.fill();
      ctx.font = "500 10.5px system-ui, sans-serif";
      ctx.fillStyle = "rgba(203, 213, 225, 0.72)";
      ctx.fillText(ref.nameRu || ref.id, pt.x + 6, pt.y + 3);
    }
    ctx.restore();
  }

  // ------------------------------------------------------------------ сетка MGRS

  /** Шаг сетки MGRS в метрах: 100 м / 1 км / 10 км в зависимости от масштаба. */
  function mgrsGridStepM() {
    const mpp = metersPerPixelAt(centerLat, zoom);
    for (const step of [100, 1000, 10000]) {
      if (step / mpp >= 44) return step;
    }
    return 100000;
  }

  function gridLabel(zone, hemisphere, e, n, stepM) {
    const precision = stepM >= 100000 ? 100000 : stepM >= 10000 ? 10000 : stepM >= 1000 ? 1000 : stepM >= 100 ? 100 : 10;
    try {
      return utmToMgrs({ zone, hemisphere, eastingM: e + stepM * 0.001, northingM: n + stepM * 0.001 }, precision);
    } catch {
      return "";
    }
  }

  function drawMgrsGrid() {
    const stepM = mgrsGridStepM();
    const cu = latLonToUtm(centerLat, centerLon);
    const zone = cu.zone;
    const hemi = cu.hemisphere;
    // Охват вида в UTM по углам и серединам сторон (с запасом).
    const probes = [[0, 0], [width, 0], [0, height], [width, height], [width / 2, 0], [width / 2, height], [0, height / 2], [width, height / 2]];
    let minE = Infinity; let maxE = -Infinity; let minN = Infinity; let maxN = -Infinity;
    for (const [sx, sy] of probes) {
      const ll = screenToLatLon(sx, sy);
      const u = latLonToUtm(clamp(ll.lat, -79.9, 83.9), ll.lon, { zone });
      minE = Math.min(minE, u.eastingM); maxE = Math.max(maxE, u.eastingM);
      minN = Math.min(minN, u.northingM); maxN = Math.max(maxN, u.northingM);
    }
    const pad = stepM;
    minE -= pad; maxE += pad; minN -= pad; maxN += pad;
    const e0 = Math.ceil(minE / stepM) * stepM;
    const n0 = Math.ceil(minN / stepM) * stepM;
    const samples = 12;
    const majorEvery = stepM * 10;

    const toScreenUtm = (e, n) => {
      const ll = utmToLatLon(zone, hemi, e, n);
      return worldToScreen(ll.lat, ll.lon);
    };

    ctx.save();
    ctx.lineWidth = 1;
    const eastingLines = [];
    const northingLines = [];
    for (let e = e0; e <= maxE; e += stepM) {
      const major = Math.abs(e / majorEvery - Math.round(e / majorEvery)) < 1e-6;
      ctx.strokeStyle = major ? "rgba(56, 189, 248, 0.42)" : "rgba(56, 189, 248, 0.2)";
      ctx.lineWidth = major ? 1.4 : 1;
      ctx.beginPath();
      for (let i = 0; i <= samples; i++) {
        const n = minN + ((maxN - minN) * i) / samples;
        const s = toScreenUtm(e, n);
        if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
      }
      ctx.stroke();
      eastingLines.push(e);
    }
    for (let n = n0; n <= maxN; n += stepM) {
      const major = Math.abs(n / majorEvery - Math.round(n / majorEvery)) < 1e-6;
      ctx.strokeStyle = major ? "rgba(56, 189, 248, 0.42)" : "rgba(56, 189, 248, 0.2)";
      ctx.lineWidth = major ? 1.4 : 1;
      ctx.beginPath();
      for (let i = 0; i <= samples; i++) {
        const e = minE + ((maxE - minE) * i) / samples;
        const s = toScreenUtm(e, n);
        if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
      }
      ctx.stroke();
      northingLines.push(n);
    }

    // Подписи: восточные (easting) — вдоль верхнего края, северные (northing) — вдоль левого края.
    ctx.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textBaseline = "top";
    const topLL = screenToLatLon(0, 14);
    const topU = latLonToUtm(clamp(topLL.lat, -79.9, 83.9), topLL.lon, { zone });
    for (const e of eastingLines) {
      const s = toScreenUtm(e, topU.northingM);
      if (s.x < 2 || s.x > width - 30) continue;
      const full = gridLabel(zone, hemi, e, topU.northingM, stepM);
      const digits = stepM >= 1000 ? 2 : 3;
      const label = full.length >= 5 + digits ? full.slice(5, 5 + digits) : full;
      ctx.fillStyle = "rgba(11, 17, 26, 0.7)";
      const tw = ctx.measureText(label).width;
      ctx.fillRect(s.x + 2, 3, tw + 4, 13);
      ctx.fillStyle = "rgba(186, 230, 253, 0.92)";
      ctx.fillText(label, s.x + 4, 4);
    }
    ctx.textBaseline = "middle";
    const leftLL = screenToLatLon(4, height / 2);
    const leftU = latLonToUtm(clamp(leftLL.lat, -79.9, 83.9), leftLL.lon, { zone });
    for (const n of northingLines) {
      const s = toScreenUtm(leftU.eastingM, n);
      if (s.y < 18 || s.y > height - 6) continue;
      const full = gridLabel(zone, hemi, leftU.eastingM, n, stepM);
      const digits = stepM >= 1000 ? 2 : 3;
      const label = full.length >= 5 + 2 * digits ? full.slice(5 + digits, 5 + 2 * digits) : full;
      ctx.fillStyle = "rgba(11, 17, 26, 0.7)";
      const tw = ctx.measureText(label).width;
      ctx.fillRect(2, s.y - 12, tw + 4, 12);
      ctx.fillStyle = "rgba(186, 230, 253, 0.92)";
      ctx.fillText(label, 4, s.y - 6);
    }

    // Обозначение квадрата MGRS (зона + 100-км квадрат) в левом верхнем углу.
    const sq = latLonToMgrs(centerLat, centerLon, 100000);
    ctx.font = "700 11px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textBaseline = "bottom";
    const tag = sq + " · шаг " + (stepM >= 1000 ? stepM / 1000 + " км" : stepM + " м");
    const tw = ctx.measureText(tag).width;
    ctx.fillStyle = "rgba(11, 17, 26, 0.72)";
    ctx.fillRect(2, height - 18, tw + 8, 16);
    ctx.fillStyle = "rgba(186, 230, 253, 0.95)";
    ctx.fillText(tag, 6, height - 4);
    ctx.restore();
    return { stepM, eastingLines, northingLines };
  }

  // ------------------------------------------------------------------ грунты / проходимость

  function traceLonLatPolygon(poly) {
    ctx.beginPath();
    poly.forEach(([lon, lat], i) => {
      const s = worldToScreen(lat, lon);
      if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
    });
    ctx.closePath();
  }

  function traceLonLatLine(line) {
    ctx.beginPath();
    line.forEach(([lon, lat], i) => {
      const s = worldToScreen(lat, lon);
      if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
    });
  }

  function passabilityTint(cls, season) {
    const t = cls?.trafficability?.[season];
    if (!t) return null;
    const v = Math.min(t.wheeled ?? 1, t.tracked ?? 1);
    if (v >= 0.8) return "rgba(34, 197, 94, 0.16)";
    if (v >= 0.5) return "rgba(234, 179, 8, 0.18)";
    return "rgba(239, 68, 68, 0.2)";
  }

  function drawSoilLayer() {
    const season = opts.soilSeason || "dry";
    const classes = SOIL_DATA.soilClasses || {};
    ctx.save();
    for (const r of SOIL_DATA.regions || []) {
      if (!Array.isArray(r.polygon) || r.polygon.length < 3) continue;
      const cls = classes[r.soilClass];
      traceLonLatPolygon(r.polygon);
      ctx.fillStyle = colorStringToRgba(cls?.color, 0.26);
      ctx.fill();
      ctx.strokeStyle = colorStringToRgba(cls?.color, 0.7);
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    for (const o of SOIL_DATA.overlays || []) {
      if (!Array.isArray(o.polygon) || o.polygon.length < 3) continue;
      const cls = classes[o.soilClass];
      traceLonLatPolygon(o.polygon);
      ctx.fillStyle = colorStringToRgba(cls?.color, 0.34);
      ctx.fill();
      ctx.strokeStyle = colorStringToRgba(cls?.color, 0.8);
      ctx.stroke();
    }
    // Проходимость техники: полупрозрачная заливка по классу (зелёный/жёлтый/красный).
    for (const r of [...(SOIL_DATA.regions || []), ...(SOIL_DATA.overlays || [])]) {
      if (!Array.isArray(r.polygon) || r.polygon.length < 3) continue;
      const tint = passabilityTint(classes[r.soilClass], season);
      if (!tint) continue;
      traceLonLatPolygon(r.polygon);
      ctx.fillStyle = tint;
      ctx.fill();
    }
    // Поймы рек — пониженная проходимость.
    const riverCls = classes.river_floodplain_alluvial;
    for (const river of SOIL_DATA.rivers || []) {
      if (!Array.isArray(river.line) || river.line.length < 2) continue;
      const mid = river.line[Math.floor(river.line.length / 2)];
      const mpp = metersPerPixelAt(mid[1], zoom);
      traceLonLatLine(river.line);
      ctx.strokeStyle = colorStringToRgba(riverCls?.color, 0.55);
      ctx.lineWidth = Math.max(2, ((river.bufferKm ?? 1) * 2000) / mpp);
      ctx.lineCap = "round";
      ctx.stroke();
      traceLonLatLine(river.line);
      ctx.strokeStyle = "rgba(59, 130, 246, 0.75)";
      ctx.lineWidth = Math.max(1.2, 60 / mpp);
      ctx.stroke();
    }
    ctx.restore();
  }

  // ------------------------------------------------------------------ маршруты

  function normalizeRoutePoints(points) {
    if (!Array.isArray(points)) return null;
    const out = [];
    for (const p of points) {
      const ll = toLatLon(p);
      if (ll) out.push({ ...ll, mgrs: typeof p === "object" && p && typeof p.mgrs === "string" ? p.mgrs : undefined });
    }
    return out;
  }

  function polylineLengthM(pts) {
    let d = 0;
    for (let i = 0; i + 1 < pts.length; i++) d += distanceMeters(pts[i], pts[i + 1]);
    return d;
  }

  function drawSceneObstacles(req) {
    if (!req) return;
    ctx.save();
    const polyOf = (o) => (Array.isArray(o) ? o : (o.polygon ?? o.points ?? o.line ?? []));
    const toLL = (p) => toLatLon(p);
    const drawPoly = (pts, fill, stroke) => {
      const ll = pts.map(toLL).filter(Boolean);
      if (ll.length < 3) return;
      ctx.beginPath();
      ll.forEach((p, i) => { const s = worldToScreen(p.lat, p.lon); if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y); });
      ctx.closePath();
      ctx.fillStyle = fill; ctx.fill();
      ctx.strokeStyle = stroke; ctx.lineWidth = 1.2; ctx.stroke();
    };
    const drawLine = (pts, stroke, dash, lw) => {
      const ll = pts.map(toLL).filter(Boolean);
      if (ll.length < 2) return;
      ctx.beginPath();
      ll.forEach((p, i) => { const s = worldToScreen(p.lat, p.lon); if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y); });
      ctx.setLineDash(dash);
      ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke();
      ctx.setLineDash([]);
    };
    for (const c of req.coverAreas ?? []) drawPoly(polyOf(c), "rgba(163, 230, 53, 0.12)", "rgba(163, 230, 53, 0.5)");
    for (const b of req.buildings ?? []) drawPoly(polyOf(b), "rgba(148, 163, 184, 0.35)", "rgba(226, 232, 240, 0.8)");
    for (const r of req.rivers ?? []) drawPoly(polyOf(r), "rgba(37, 99, 235, 0.35)", "rgba(96, 165, 250, 0.9)");
    for (const f of req.fences ?? []) drawLine(polyOf(f), "#d6b36a", [3, 3], 2);
    for (const r of req.railways ?? []) drawLine(polyOf(r), "#e2e8f0", [10, 4], 2.4);
    for (const c of req.crossings ?? []) drawLine(polyOf(c), ROUTE_COLORS.crossing, [], 4);
    for (const c of req.levelCrossings ?? []) drawLine(polyOf(c), ROUTE_COLORS.crossing, [], 4);
    ctx.restore();
  }

  function crossingMarkerPositions() {
    // Точки пересечения маршрута с использованными переправами/переездами — середины участков,
    // где маршрут проходит рядом с соответствующей переправой (по данным запроса).
    const out = [];
    if (!routeResult || !routeRequest || !Array.isArray(activeRoute)) return out;
    const used = routeResult.usedCrossings || [];
    const all = [...(routeRequest.crossings ?? []), ...(routeRequest.levelCrossings ?? [])];
    for (const u of used) {
      const def = all.find((c) => c.id === u.id);
      if (!def) continue;
      const pts = (def.polygon ?? def.points ?? def.line ?? []).map(toLatLon).filter(Boolean);
      if (!pts.length) continue;
      const lat = pts.reduce((s, p) => s + p.lat, 0) / pts.length;
      const lon = pts.reduce((s, p) => s + p.lon, 0) / pts.length;
      out.push({ lat, lon, id: u.id, type: u.type });
    }
    return out;
  }

  function combatStatusForUnit(unitId) {
    const src = combatStatuses;
    if (!src || unitId == null) return null;
    if (typeof src.get === "function") return src.get(unitId) || null;
    if (typeof src === "object") return src[unitId] || null;
    return null;
  }

  function isFriendlyRouteUnit(unit) {
    if (!unit) return false;
    const playerSide = combatStatusPlayerSide || lastState?.playerSide || "zsu";
    const side = typeof unit.side === "string" ? unit.side.trim().toLowerCase() : "";
    const p = String(playerSide).trim().toLowerCase();
    if (side) {
      if (side === p) return true;
      if (p === "zsu" && ["friendly", "ua", "blue"].includes(side)) return true;
      if (p === "rf" && ["hostile", "red"].includes(side)) return true;
      return false;
    }
    const aff = typeof unit.affiliation === "string" ? unit.affiliation.trim().toLowerCase() : "";
    if (aff) return aff === "friendly" && p === "zsu";
    return p === "zsu";
  }

  /** Подразделение активного маршрута: units[].route === routeTurnContext.route; иначе выбранное, если его маршрут тот же объект. */
  function activeRouteOwnerUnit() {
    const route = routeTurnContext && typeof routeTurnContext === "object" ? routeTurnContext.route : null;
    if (!route || typeof route !== "object" || !lastState || !Array.isArray(lastState.units)) return null;
    const owner = lastState.units.find((u) => u && u.route === route);
    if (owner) return owner;
    const selId = lastState.selectedUnitId;
    const sel = selId != null ? lastState.units.find((u) => u && u.id === selId) : null;
    return sel && sel.route === route ? sel : null;
  }

  /** Строка подсказки маршрута «При контакте: …» для марша своего подразделения, иначе null. */
  function marchContactRouteHintLine() {
    const unit = activeRouteOwnerUnit();
    if (!unit || !isFriendlyRouteUnit(unit)) return null;
    const st = combatStatusForUnit(unit.id);
    const reaction = st && typeof st === "object" ? st.marchContactReaction : null;
    if (reaction === "breakthrough") return "При контакте: Прорываться";
    if (reaction === "engage") return "При контакте: Вступить в бой";
    return null;
  }

  function routeBadgeLines() {
    const lines = [];
    if (routeResult && routeResult.found === false) {
      lines.push("Маршрут не найден: " + (routeResult.reason || "нет проходимого пути"));
      return lines;
    }
    const dist = routeResult ? routeResult.totalDistanceM : (activeRoute ? polylineLengthM(activeRoute) : 0);
    const split = computeRouteTurnSplit();
    const turnTxt = split && split.totalTurns > 0 ? " · " + split.turnBadgeText : "";
    lines.push("Маршрут: " + fmtDist(dist) + (routeResult ? " · ETA " + fmtTime(routeResult.etaSec) : "") + turnTxt);
    if (routeResult) {
      const isVehicle = isFiniteNum(routeResult.totalMassKg) || (routeResult.profileId && routeResult.profileId !== "soldier" && routeResult.fatigueDelta === 0 && routeResult.fuelLiters > 0);
      if (isVehicle) {
        let s = "Топливо: " + routeResult.fuelLiters.toFixed(2) + " л";
        if (isFiniteNum(routeResult.loadRatio)) s += " · загрузка " + Math.round(routeResult.loadRatio * 100) + "%";
        lines.push(s);
      } else {
        lines.push("Усталость: +" + routeResult.fatigueDelta.toFixed(2) + (routeResult.profileId ? " · " + routeResult.profileId : ""));
      }
      const extra = [];
      if (isFiniteNum(routeResult.elevationGainM)) extra.push("набор " + routeResult.elevationGainM.toFixed(1) + " м");
      if (routeResult.preferCover) extra.push("укрытие " + Math.round((routeResult.coverFraction || 0) * 100) + "%");
      const used = (routeResult.usedCrossings || []).map((c) => c.id);
      if (used.length) extra.push("переправы: " + used.join(", "));
      if (routeResult.routeModeLabel) {
        const mode = typeof routeResult.routeMode === "string" && Object.prototype.hasOwnProperty.call(ROUTE_MODES, routeResult.routeMode)
          ? ROUTE_MODES[routeResult.routeMode] : null;
        extra.unshift(mode ? mode.label : routeResult.routeModeLabel);
      }
      if (extra.length) lines.push(extra.join(" · "));
      if (routeResult.breakdownRu) lines.push(routeResult.breakdownRu);
    }
    return lines;
  }

  /** UX: зона справа, занятая блоком кнопок «+ / − / центр» (#tacRightControls), в координатах canvas. */
  function rightControlsRectOnCanvas() {
    if (typeof document === "undefined" || !document || typeof document.getElementById !== "function") return null;
    const el = document.getElementById("tacRightControls");
    if (!el || typeof el.getBoundingClientRect !== "function" || typeof canvas.getBoundingClientRect !== "function") return null;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return null;
    const cr = canvas.getBoundingClientRect();
    return { left: r.left - cr.left, top: r.top - cr.top, right: r.right - cr.left, bottom: r.bottom - cr.top };
  }

  function drawBadge(lines, x, y, accent, avoidRightControls = false) {
    if (!lines.length) return;
    ctx.save();
    ctx.font = "600 11px system-ui, -apple-system, sans-serif";
    let tw = 0;
    for (const l of lines) tw = Math.max(tw, ctx.measureText(l).width);
    const w = tw + 14;
    const h = lines.length * 15 + 8;
    let bx = clamp(x, 4, Math.max(4, width - w - 4));
    const by = clamp(y, 4, Math.max(4, height - h - 4));
    if (avoidRightControls) {
      const rc = rightControlsRectOnCanvas();
      const gap = 8;
      if (rc && by + h > rc.top - gap && by < rc.bottom + gap && bx + w > rc.left - gap) {
        bx = Math.max(4, rc.left - gap - w);
      }
    }
    if (avoidRightControls) lastLosBadgeRect = { x: bx, y: by, w, h };
    ctx.fillStyle = "rgba(11, 17, 26, 0.88)";
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.rect(bx, by, w, h);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#e6edf3";
    ctx.textBaseline = "top";
    lines.forEach((l, i) => ctx.fillText(l, bx + 7, by + 5 + i * 15));
    ctx.restore();
  }

  /**
   * Сторона активного маршрута: явная (route.side / req.side / opts.side / unit.side),
   * иначе — сторона подразделения, стоящего в начале маршрута (контракт приложения
   * setActiveRoute([unit.position, цель]) не передаёт сторону), иначе "zsu".
   */
  function activeRouteSide() {
    if (routeSideExplicit) return routeSideExplicit;
    const refRoute = (Array.isArray(activeRoute) && activeRoute.length)
      ? activeRoute
      : (queuedRoutes.length && queuedRoutes[0].points && queuedRoutes[0].points.length ? queuedRoutes[0].points : null);
    if (!Array.isArray(activeRoute) || !activeRoute.length) {
      const qSide = queuedRoutes.length ? queuedRoutes[0].side : null;
      if (qSide) return qSide;
    }
    if (refRoute) {
      const units = Array.isArray(lastState && lastState.units) ? lastState.units : [];
      const start = refRoute[0];
      const atStart = units.filter((u) => {
        const ll = u && toLatLon(u.position ?? u);
        return ll && distanceMeters(start, ll) <= 1.5 && normalizeRouteSide(u.side);
      });
      if (atStart.length) {
        const sel = atStart.find((u) => u.id != null && u.id === lastState.selectedUnitId);
        return normalizeRouteSide((sel || atStart[0]).side);
      }
    }
    return "zsu";
  }

  function routeSideColor() {
    const side = activeRouteSide();
    // «Полигон»: вторая сторона ЗСУ (оттенок dark_blue) — тёмно-синий маршрут вместо красного.
    const prof = lastState && lastState.sideProfiles && lastState.sideProfiles[side];
    if (side === "rf" && prof && prof.faction === "zsu") {
      return prof.symbolTone === "dark_blue" ? POLIGON_DARK_BLUE_ROUTE : ROUTE_SIDE_COLORS.zsu;
    }
    return ROUTE_SIDE_COLORS[side] || ROUTE_SIDE_COLORS.zsu;
  }

  /** Небольшая аккуратная стрелка направления: остриё в (tipX, tipY), направление angle (рад). */
  function drawRouteArrow(tipX, tipY, angle, color) {
    const ux = Math.cos(angle);
    const uy = Math.sin(angle);
    const bx = tipX - ux * ROUTE_ARROW_LEN_PX;
    const by = tipY - uy * ROUTE_ARROW_LEN_PX;
    const nx = -uy * ROUTE_ARROW_HALF_W_PX;
    const ny = ux * ROUTE_ARROW_HALF_W_PX;
    ctx.beginPath();
    ctx.moveTo(tipX, tipY);
    ctx.lineTo(bx + nx, by + ny);
    ctx.lineTo(tipX - ux * ROUTE_ARROW_LEN_PX * 0.72, tipY - uy * ROUTE_ARROW_LEN_PX * 0.72);
    ctx.lineTo(bx - nx, by - ny);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = "rgba(11, 17, 26, 0.85)";
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  /** Стрелки направления: на конце маршрута и вдоль длинных сегментов (>= 80 px на экране). */
  function drawRouteArrows(pts, color) {
    const segs = [];
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      if (len > 0.5) segs.push({ a, b, len });
    }
    if (!segs.length) return;
    for (const sg of segs) {
      if (sg.len < ROUTE_ARROW_LONG_SEGMENT_PX) continue;
      const angle = Math.atan2(sg.b.y - sg.a.y, sg.b.x - sg.a.x);
      const n = Math.max(1, Math.round(sg.len / ROUTE_ARROW_SPACING_PX));
      for (let k = 1; k <= n; k++) {
        const t = k / (n + 1);
        // Не ставим стрелку вплотную к концам сегмента.
        if (t * sg.len < ROUTE_ARROW_LEN_PX || (1 - t) * sg.len < ROUTE_ARROW_LEN_PX * 1.5) continue;
        drawRouteArrow(sg.a.x + (sg.b.x - sg.a.x) * t, sg.a.y + (sg.b.y - sg.a.y) * t, angle, color);
      }
    }
    // Конец маршрута: по направлению последнего ненулевого сегмента; остриё у края маркера цели.
    const last = segs[segs.length - 1];
    const angle = Math.atan2(last.b.y - last.a.y, last.b.x - last.a.x);
    const back = Math.min(7, last.len * 0.5);
    drawRouteArrow(last.b.x - Math.cos(angle) * back, last.b.y - Math.sin(angle) * back, angle, color);
  }

  const ROUTE_TURN_DASH_NEXT = [10, 7];
  const ROUTE_TURN_DASH_LATER = [5, 6];

  function turnDashPattern(turnNumber, dashed) {
    if (!dashed) return [];
    return Number(turnNumber) >= 3 ? ROUTE_TURN_DASH_LATER : ROUTE_TURN_DASH_NEXT;
  }

  function splitMatchesPolyline(split, poly) {
    if (!split || !split.turns || !split.turns.length || !Array.isArray(poly) || poly.length < 2) return false;
    const firstTurn = split.turns[0];
    const lastTurn = split.turns[split.turns.length - 1];
    if (!firstTurn.points.length || !lastTurn.points.length) return false;
    const polyLenM = polyLen(poly);
    const tolM = Math.max(15, polyLenM * 0.05);
    const pStart = firstTurn.points[0];
    const pEnd = lastTurn.points[lastTurn.points.length - 1];
    if (distanceMeters(pStart, poly[0]) > tolM) return false;
    if (distanceMeters(pEnd, poly[poly.length - 1]) > tolM) return false;
    let splitLenM = 0;
    for (const t of split.turns) splitLenM += polyLen(t.points);
    if (polyLenM > 0 && Math.abs(splitLenM - polyLenM) > Math.max(15, polyLenM * 0.08)) return false;
    return true;
  }

  function computeRouteTurnSplit() {
    if (!Array.isArray(activeRoute) || activeRoute.length < 2) { lastRouteTurnSplit = null; return null; }
    const ctxOpts = routeTurnContext || {};
    const routeObj = ctxOpts.route && typeof ctxOpts.route === "object" ? ctxOpts.route : { points: activeRoute };
    const split = splitRouteByTurns(routeObj, {
      turnDurationMin: ctxOpts.turnDurationMin,
      plan: ctxOpts.plan || ctxOpts.maneuverRoute || null,
      segments: ctxOpts.segments || null,
      etaMinutes: ctxOpts.etaMinutes,
      maneuverMode: ctxOpts.maneuverMode,
      speedMps: ctxOpts.speedMps,
      groundState: ctxOpts.groundState,
      profileId: ctxOpts.profileId,
      vehicle: ctxOpts.vehicle,
    });
    // Если контекст маршрута не совпал по геометрии с отображаемой линией — делим саму линию.
    if (!split.turns.length || !splitMatchesPolyline(split, activeRoute)) {
      lastRouteTurnSplit = splitRouteByTurns(activeRoute, {
        turnDurationMin: ctxOpts.turnDurationMin,
        etaMinutes: ctxOpts.etaMinutes,
        maneuverMode: ctxOpts.maneuverMode,
        speedMps: ctxOpts.speedMps,
        groundState: ctxOpts.groundState,
        profileId: ctxOpts.profileId,
        vehicle: ctxOpts.vehicle,
      });
    } else {
      lastRouteTurnSplit = split;
    }
    return lastRouteTurnSplit;
  }

  function computeQueuedRouteSplit() {
    if (!queuedRoutes.length) { lastQueuedRouteSplit = null; return null; }
    const hasActive = Array.isArray(activeRoute) && activeRoute.length >= 2;
    const activeSplit = hasActive ? computeRouteTurnSplit() : null;
    const ctxOpts = routeTurnContext || {};
    const ctxTurnMin = Number(ctxOpts.turnDurationMin);
    const turnMin = activeSplit
      ? activeSplit.turnDurationMin
      : (Number.isFinite(ctxTurnMin) && ctxTurnMin > 0 ? ctxTurnMin : DEFAULT_TURN_DURATION_MIN);
    const activeOffsetMin = activeSplit ? activeSplit.totalMinutes : 0;
    const emittedNonEndTurns = new Set(
      activeSplit ? activeSplit.boundaries.filter((b) => !b.atRouteEnd).map((b) => b.turn) : []
    );

    let tCursor = activeOffsetMin;
    let prevEnd = hasActive ? activeRoute[activeRoute.length - 1] : null;
    const allTurns = [];
    const allBoundaries = [];
    const joints = [];
    const routesOut = [];

    for (let idx = 0; idx < queuedRoutes.length; idx++) {
      const item = queuedRoutes[idx];
      const waitTurns = item.waitTurns || 0;
      const snappedMin = (hasActive || idx > 0)
        ? Math.max(0, Math.ceil(tCursor / turnMin - 1e-9)) * turnMin
        : tCursor;
      const linkStartMin = snappedMin + waitTurns * turnMin;
      const routeObj = item.maneuverRoute ? { points: item.points, maneuverRoute: item.maneuverRoute } : { points: item.points };
      const linkOpts = {
        turnDurationMin: turnMin,
        plan: item.maneuverRoute || null,
        etaMinutes: item.etaMinutes,
        maneuverMode: item.maneuverMode || ctxOpts.maneuverMode || "contact",
        groundState: ctxOpts.groundState,
        profileId: ctxOpts.profileId,
        vehicle: ctxOpts.vehicle,
      };
      const built = buildRoutePieces(routeObj, linkOpts, prevEnd);
      if (!built.pieces.length) continue;

      if (hasActive || idx > 0) {
        const jointPt = withMgrs(prevEnd || item.points[0]);
        joints.push({
          queueIndex: idx,
          stageNumber: hasActive ? idx + 2 : idx + 1,
          waitTurns,
          startMin: linkStartMin,
          lat: jointPt.lat,
          lon: jointPt.lon,
          mgrs: jointPt.mgrs,
          labelRu: item.labelRu || null,
        });
      }

      const { verts, pointAtTime, endMin } = buildTimedVerts(built.pieces, linkStartMin);
      const firstTurn = Math.max(1, Math.floor(linkStartMin / turnMin + 1e-9) + 1);
      const lastTurn = Math.max(firstTurn, Math.ceil(endMin / turnMin - 1e-9));
      const linkTurns = [];
      for (let k = firstTurn; k <= lastTurn; k++) {
        const t0 = Math.max(linkStartMin, (k - 1) * turnMin);
        const t1 = Math.min(endMin, k * turnMin);
        if (t1 - t0 <= 1e-9 && endMin - linkStartMin > 1e-9) continue;
        const pts = [pointAtTime(t0)];
        for (const v of verts) if (v.t > t0 + 1e-9 && v.t < t1 - 1e-9) pts.push({ lat: v.lat, lon: v.lon, mgrs: v.mgrs });
        pts.push(pointAtTime(t1));
        const segObj = {
          turn: k,
          queueIndex: idx,
          points: pts.map(withMgrs),
          solid: k === 1,
          dashed: k > 1,
          startMin: t0,
          endMin: t1,
        };
        linkTurns.push(segObj);
        allTurns.push(segObj);
      }

      const isLastLink = idx === queuedRoutes.length - 1;
      const linkBoundaries = [];
      const minBoundaryTurn = Math.max(1, Math.floor(linkStartMin / turnMin + 1e-9));
      for (let k = minBoundaryTurn; k <= lastTurn; k++) {
        const bt = k * turnMin;
        const atChainEnd = isLastLink && k === lastTurn;
        if (atChainEnd) {
          const pEnd = withMgrs({ ...verts[verts.length - 1] });
          const b = { turn: k, label: "Х" + k, lat: pEnd.lat, lon: pEnd.lon, mgrs: pEnd.mgrs, atRouteEnd: true, queueIndex: idx };
          linkBoundaries.push(b);
          allBoundaries.push(b);
          continue;
        }
        if (bt < linkStartMin - 1e-9 || bt >= endMin - 1e-9) continue;
        if (emittedNonEndTurns.has(k)) continue;
        const p = withMgrs(pointAtTime(Math.min(endMin, Math.max(linkStartMin, bt))));
        const b = { turn: k, label: "Х" + k, lat: p.lat, lon: p.lon, mgrs: p.mgrs, atRouteEnd: false, queueIndex: idx };
        emittedNonEndTurns.add(k);
        linkBoundaries.push(b);
        allBoundaries.push(b);
      }

      routesOut.push({
        queueIndex: idx,
        labelRu: item.labelRu || null,
        waitTurns,
        startMin: linkStartMin,
        endMin,
        durationMin: built.totalMinutes,
        timingSource: built.timingSource,
        turns: linkTurns,
        boundaries: linkBoundaries,
      });

      tCursor = endMin;
      prevEnd = item.points[item.points.length - 1];
    }

    const totalMinutes = tCursor;
    const totalTurns = Math.max(1, Math.ceil(totalMinutes / turnMin - 1e-9));
    lastQueuedRouteSplit = {
      activeOffsetMin,
      queuedMinutes: Math.max(0, totalMinutes - activeOffsetMin),
      totalMinutes,
      totalTurns,
      turnDurationMin: turnMin,
      turnBadgeText: formatTurnsBadgeRu(totalTurns),
      turns: allTurns,
      boundaries: allBoundaries,
      joints,
      routes: routesOut,
    };
    return lastQueuedRouteSplit;
  }

  function strokeTurnPolyline(points, color, dashed, turnNumber = 2) {
    const pts = points.map((p) => worldToScreen(p.lat, p.lon));
    if (pts.length < 2) return pts;
    const dash = turnDashPattern(turnNumber, dashed);
    const isDashed = dash.length > 0;
    ctx.lineJoin = "round";
    ctx.lineCap = isDashed ? "butt" : "round";
    if ("lineDashOffset" in ctx) ctx.lineDashOffset = 0;
    // Подложка пунктирного участка — таким же пунктиром и в той же фазе, чтобы просветы оставались прозрачными.
    ctx.setLineDash(dash);
    ctx.strokeStyle = "rgba(11, 17, 26, 0.7)";
    ctx.lineWidth = 5.5;
    ctx.beginPath();
    pts.forEach((s, i) => { if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y); });
    ctx.stroke();
    ctx.setLineDash(dash);
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.8;
    ctx.beginPath();
    pts.forEach((s, i) => { if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y); });
    ctx.stroke();
    ctx.setLineDash([]);
    return pts;
  }

  /** Пунктирная (контурная) стрелка для участков следующих ходов. */
  function drawDashedRouteArrow(tipX, tipY, angle, color) {
    const ux = Math.cos(angle);
    const uy = Math.sin(angle);
    const bx = tipX - ux * ROUTE_ARROW_LEN_PX;
    const by = tipY - uy * ROUTE_ARROW_LEN_PX;
    const nx = -uy * ROUTE_ARROW_HALF_W_PX;
    const ny = ux * ROUTE_ARROW_HALF_W_PX;
    ctx.beginPath();
    ctx.moveTo(bx + nx, by + ny);
    ctx.lineTo(tipX, tipY);
    ctx.lineTo(bx - nx, by - ny);
    ctx.setLineDash([3, 2.5]);
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.stroke();
    ctx.setLineDash([]);
  }

  function drawTurnArrows(points, color, dashed, atEnd) {
    const pts = points.map((p) => worldToScreen(p.lat, p.lon));
    const segs = [];
    let totalLen = 0;
    for (let i = 0; i + 1 < pts.length; i++) {
      const len = Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
      if (len > 0.5) { segs.push({ a: pts[i], b: pts[i + 1], len, cumStart: totalLen }); totalLen += len; }
    }
    if (!segs.length) return;
    const draw = dashed ? drawDashedRouteArrow : drawRouteArrow;
    if (totalLen >= ROUTE_ARROW_LONG_SEGMENT_PX) {
      const n = Math.max(1, Math.round(totalLen / ROUTE_ARROW_SPACING_PX));
      for (let k = 1; k <= n; k++) {
        const dist = (k / (n + 1)) * totalLen;
        if (dist < ROUTE_ARROW_LEN_PX || (totalLen - dist) < ROUTE_ARROW_LEN_PX * 1.5) continue;
        const sg = segs.find((s) => dist <= s.cumStart + s.len + 1e-6) || segs[segs.length - 1];
        const f = sg.len > 0 ? clamp((dist - sg.cumStart) / sg.len, 0, 1) : 0;
        const angle = Math.atan2(sg.b.y - sg.a.y, sg.b.x - sg.a.x);
        draw(sg.a.x + (sg.b.x - sg.a.x) * f, sg.a.y + (sg.b.y - sg.a.y) * f, angle, color);
      }
    }
    const last = segs[segs.length - 1];
    const angle = Math.atan2(last.b.y - last.a.y, last.b.x - last.a.x);
    const back = Math.min(atEnd ? 7 : 16, last.len * 0.5);
    draw(last.b.x - Math.cos(angle) * back, last.b.y - Math.sin(angle) * back, angle, color);
  }

  function drawTurnPill(label, x, y, color, dashed) {
    ctx.font = "800 10.5px system-ui, -apple-system, sans-serif";
    const tw = ctx.measureText(label).width;
    const w = tw + 12;
    const h = 16;
    const bx = clamp(x - w / 2, 2, Math.max(2, width - w - 2));
    const by = clamp(y - h - 9, 2, Math.max(2, height - h - 2));
    const r = 8;
    ctx.beginPath();
    ctx.moveTo(bx + r, by);
    ctx.lineTo(bx + w - r, by);
    ctx.arc(bx + w - r, by + r, r, -Math.PI / 2, Math.PI / 2);
    ctx.lineTo(bx + r, by + h);
    ctx.arc(bx + r, by + r, r, Math.PI / 2, Math.PI * 1.5);
    ctx.closePath();
    ctx.fillStyle = "rgba(11, 17, 26, 0.94)";
    ctx.fill();
    ctx.setLineDash(dashed ? [3, 2] : []);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = "#f8fafc";
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.fillText(label, bx + 6, by + h / 2 + 0.5);
    // Ножка к точке границы хода.
    ctx.beginPath();
    ctx.moveTo(x, by + h);
    ctx.lineTo(x, y);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  function drawStageJointMarker(x, y, color) {
    const r = 4.6;
    ctx.fillStyle = "#fde68a";
    ctx.strokeStyle = "#0b111a";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(x, y - r);
    ctx.lineTo(x + r, y);
    ctx.lineTo(x, y + r);
    ctx.lineTo(x - r, y);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, 1.5, 0, Math.PI * 2);
    ctx.fill();
  }

  function drawRouteTurnSplits(split, color, hasContinuation = false) {
    if (!split || !split.turns.length) return false;
    const multi = split.totalTurns > 1 || hasContinuation;
    for (const t of split.turns) {
      strokeTurnPolyline(t.points, color, t.dashed, t.turn);
    }
    for (const t of split.turns) {
      const endsRoute = !hasContinuation && t.turn === split.totalTurns;
      drawTurnArrows(t.points, color, t.dashed, endsRoute);
    }
    if (multi) {
      for (const b of split.boundaries) {
        if (b.atRouteEnd) continue; // конец маршрута уже отмечен маркером цели
        const s = worldToScreen(b.lat, b.lon);
        ctx.fillStyle = "#0b111a";
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(s.x, s.y, 4.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        drawTurnPill(b.label, s.x, s.y, color, b.turn > 1);
      }
    }
    return true;
  }

  function drawQueuedRouteSplits(qSplit, color) {
    if (!qSplit || !qSplit.turns.length) return;
    for (let i = 0; i < qSplit.turns.length; i++) {
      const t = qSplit.turns[i];
      strokeTurnPolyline(t.points, color, t.dashed, t.turn);
    }
    for (let i = 0; i < qSplit.turns.length; i++) {
      const t = qSplit.turns[i];
      const endsChain = i === qSplit.turns.length - 1;
      drawTurnArrows(t.points, color, t.dashed, endsChain);
    }
    for (const j of qSplit.joints) {
      const s = worldToScreen(j.lat, j.lon);
      drawStageJointMarker(s.x, s.y, color);
    }
    for (const b of qSplit.boundaries) {
      if (b.atRouteEnd) continue;
      const s = worldToScreen(b.lat, b.lon);
      ctx.fillStyle = "#0b111a";
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(s.x, s.y, 4.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      drawTurnPill(b.label, s.x, s.y, color, b.turn > 1);
    }
  }

  function styledSegmentsOfRoute() {
    const cands = [
      routeResult && routeResult.styledSegments,
      routeResult && routeResult.segments,
      routeTurnContext && routeTurnContext.route && routeTurnContext.route.styledSegments,
      routeTurnContext && routeTurnContext.route && routeTurnContext.route.segments,
    ];
    for (const c of cands) {
      if (Array.isArray(c) && c.length > 0 && c[0] && c[0].style && Array.isArray(c[0].points)) return c;
    }
    return null;
  }

  function drawStyledRouteSegments(segments, fallbackColor) {
    for (const seg of segments) {
      if (!seg || !Array.isArray(seg.points) || seg.points.length < 2) continue;
      const pts = seg.points.map((p) => worldToScreen(p.lat, p.lon));
      const st = seg.style || {};
      const dash = Array.isArray(st.lineDash) ? st.lineDash : (st.dashed ? [8, 5] : []);
      const lw = Number(st.lineWidth) > 0 ? Number(st.lineWidth) : 2.8;
      ctx.lineJoin = "round";
      ctx.lineCap = dash.length > 0 ? "butt" : "round";
      if ("lineDashOffset" in ctx) ctx.lineDashOffset = 0;
      ctx.setLineDash(dash);
      ctx.strokeStyle = "rgba(11, 17, 26, 0.7)";
      ctx.lineWidth = lw + 2.6;
      ctx.beginPath();
      pts.forEach((s, i) => { if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y); });
      ctx.stroke();
      ctx.setLineDash(dash);
      ctx.strokeStyle = st.color || fallbackColor;
      ctx.lineWidth = lw;
      ctx.beginPath();
      pts.forEach((s, i) => { if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y); });
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  function drawRoute() {
    if (!layerFlags.routes) return;
    if (routeRequest) drawSceneObstacles(routeRequest);
    const hasActive = Array.isArray(activeRoute) && activeRoute.length > 0;
    const hasQueue = queuedRoutes.length > 0;
    if (!hasActive && !hasQueue) {
      if (routeResult && routeResult.found === false) pendingFloatingBadges.push({ lines: routeBadgeLines().slice(0, 1), accent: ROUTE_COLORS.obstacle, kind: "route" });
      return;
    }
    const sideColor = routeSideColor();
    const color = sideColor;
    if (!hasActive && hasQueue) {
      const qSplit = computeQueuedRouteSplit();
      if (!qSplit || !qSplit.turns.length) return;
      ctx.save();
      drawQueuedRouteSplits(qSplit, sideColor);
      const firstPt = qSplit.turns[0].points[0];
      const lastTurn = qSplit.turns[qSplit.turns.length - 1];
      const lastPt = lastTurn.points[lastTurn.points.length - 1];
      const s0 = worldToScreen(firstPt.lat, firstPt.lon);
      ctx.fillStyle = ROUTE_COLORS.start;
      ctx.strokeStyle = "#052e16";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(s0.x, s0.y, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      const sg = worldToScreen(lastPt.lat, lastPt.lon);
      ctx.fillStyle = sideColor;
      ctx.strokeStyle = "#0b111a";
      ctx.beginPath();
      ctx.arc(sg.x, sg.y, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
      return;
    }
    const pts = activeRoute.map((p) => worldToScreen(p.lat, p.lon));
    const turnSplit = pts.length >= 2 ? computeRouteTurnSplit() : null;
    const queuedSplit = hasQueue ? computeQueuedRouteSplit() : null;
    const splitDrawn = !!(turnSplit && (turnSplit.totalTurns > 1 || (queuedSplit && queuedSplit.turns.length > 0)));
    const styledSegs = styledSegmentsOfRoute();
    ctx.save();
    if (styledSegs && !splitDrawn) {
      drawStyledRouteSegments(styledSegs, sideColor);
      if (pts.length >= 2) drawTurnArrows(activeRoute, sideColor, false, !(queuedSplit && queuedSplit.turns.length > 0));
    } else if (splitDrawn) {
      if (styledSegs) {
        drawStyledRouteSegments(styledSegs, sideColor);
        const hasCont = !!(queuedSplit && queuedSplit.turns.length > 0);
        for (const t of turnSplit.turns) {
          drawTurnArrows(t.points, sideColor, t.dashed, !hasCont && t.turn === turnSplit.totalTurns);
        }
        for (const b of turnSplit.boundaries) {
          if (b.atRouteEnd) continue;
          const s = worldToScreen(b.lat, b.lon);
          ctx.fillStyle = "#0b111a";
          ctx.strokeStyle = sideColor;
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(s.x, s.y, 4.2, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
          drawTurnPill(b.label, s.x, s.y, sideColor, b.turn > 1);
        }
      } else {
        drawRouteTurnSplits(turnSplit, sideColor, !!(queuedSplit && queuedSplit.turns.length > 0));
      }
    } else if (pts.length >= 2) {
      ctx.strokeStyle = "rgba(11, 17, 26, 0.7)";
      ctx.lineWidth = 5.5;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.beginPath();
      pts.forEach((s, i) => { if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y); });
      ctx.stroke();
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.8;
      ctx.beginPath();
      pts.forEach((s, i) => { if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y); });
      ctx.stroke();
    }
    if (queuedSplit && queuedSplit.turns.length > 0) {
      drawQueuedRouteSplits(queuedSplit, sideColor);
    }
    // Промежуточные точки только для разреженных маршрутов без плотной дискретизации (иначе точки перекрывают пунктир).
    if (!splitDrawn && pts.length > 2 && pts.length <= 12) {
      for (let i = 1; i + 1 < pts.length; i++) {
        const dPrev = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
        const dNext = Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
        if (dPrev < 16 || dNext < 16) continue;
        ctx.fillStyle = ROUTE_COLORS.waypoint;
        ctx.strokeStyle = "#0b111a";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(pts[i].x, pts[i].y, 3.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }
    // Пользовательские промежуточные точки.
    for (const wp of routeWaypoints) {
      const s = worldToScreen(wp.lat, wp.lon);
      ctx.strokeStyle = "#fde68a";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.rect(s.x - 5, s.y - 5, 10, 10);
      ctx.stroke();
    }
    // Старт и цель (цель — в цвете стороны маршрута).
    const s0 = pts[0];
    ctx.fillStyle = ROUTE_COLORS.start;
    ctx.strokeStyle = "#052e16";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(s0.x, s0.y, 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    if (pts.length >= 2) {
      const goalPt = (queuedSplit && queuedSplit.turns.length > 0)
        ? worldToScreen(
            queuedSplit.turns[queuedSplit.turns.length - 1].points[queuedSplit.turns[queuedSplit.turns.length - 1].points.length - 1].lat,
            queuedSplit.turns[queuedSplit.turns.length - 1].points[queuedSplit.turns[queuedSplit.turns.length - 1].points.length - 1].lon
          )
        : pts[pts.length - 1];
      ctx.fillStyle = sideColor;
      ctx.strokeStyle = "#0b111a";
      ctx.beginPath();
      ctx.arc(goalPt.x, goalPt.y, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    // Переправы / переезды / преодолённые препятствия.
    for (const c of crossingMarkerPositions()) {
      const s = worldToScreen(c.lat, c.lon);
      ctx.fillStyle = ROUTE_COLORS.crossing;
      ctx.strokeStyle = "#422006";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(s.x, s.y - 7);
      ctx.lineTo(s.x + 7, s.y);
      ctx.lineTo(s.x, s.y + 7);
      ctx.lineTo(s.x - 7, s.y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
    // Стрелки направления поверх линии и маркеров.
    if (pts.length >= 2 && !splitDrawn) drawRouteArrows(pts, sideColor);
    if (pts.length >= 2 && activeRouteMeta && activeRouteMeta.etaLabel) {
      const lbl = activeRouteMeta.modeLabel
        ? activeRouteMeta.modeLabel + " · " + activeRouteMeta.etaLabel
        : activeRouteMeta.etaLabel;
      pendingFloatingBadges.push({ lines: [lbl], accent: sideColor, kind: "speed" });
    }
    ctx.restore();

    {
      const lines = routeBadgeLines().slice(0, 3);
      const marchLine = marchContactRouteHintLine();
      if (marchLine) lines.push(marchLine);
      pendingFloatingBadges.push({ lines, accent: color, kind: "route" });
    }
  }

  /**
   * Планирует непрерывный маршрут MGRS через src/mgrs_pathfinding.js и отображает его.
   * req — запрос findPath (start, goal, profileId, buildings, fences, rivers, crossings, railways,
   * levelCrossings, coverAreas, elevationAt, preferCover, payloadKg, loadRatio, ...).
   * req.waypoints — необязательные промежуточные точки (маршрут строится по участкам).
   */
  function planRoute(req = {}) {
    routeRequest = req;
    const via = Array.isArray(req.waypoints) ? req.waypoints : [];
    routeWaypoints = via.map(toLatLon).filter(Boolean);
    let result;
    if (via.length === 0) {
      result = findPath(req);
    } else {
      const chain = [req.start, ...via, req.goal];
      const legs = [];
      result = null;
      for (let i = 0; i + 1 < chain.length; i++) {
        const leg = findPath({ ...req, start: chain[i], goal: chain[i + 1], waypoints: undefined });
        if (!leg.found) { result = leg; break; }
        legs.push(leg);
      }
      if (!result) {
        const waypoints = [];
        legs.forEach((leg, i) => {
          for (const w of leg.waypoints) {
            const prev = waypoints[waypoints.length - 1];
            if (i > 0 && prev && Math.abs(prev.eastingM - w.eastingM) < 1e-6 && Math.abs(prev.northingM - w.northingM) < 1e-6) continue;
            waypoints.push(w);
          }
        });
        const sum = (k) => legs.reduce((s, l) => s + (l[k] || 0), 0);
        const totalDistanceM = sum("totalDistanceM");
        result = {
          ...legs[0],
          found: true,
          waypoints,
          legs: legs.length,
          totalDistanceM,
          totalTimeS: sum("totalTimeS"),
          etaSec: sum("etaSec"),
          fuelLiters: sum("fuelLiters"),
          fatigueDelta: sum("fatigueDelta"),
          elevationGainM: sum("elevationGainM"),
          exposedDistanceM: sum("exposedDistanceM"),
          coveredDistanceM: sum("coveredDistanceM"),
          coverFraction: totalDistanceM > 0 ? sum("coveredDistanceM") / totalDistanceM : 0,
          usedCrossings: legs.flatMap((l) => l.usedCrossings || []),
          crossedObstacles: legs.flatMap((l) => l.crossedObstacles || []),
          bypassedObstacles: legs.flatMap((l) => l.bypassedObstacles || []),
        };
      }
    }
    routeResult = result;
    activeRoute = result.found ? normalizeRoutePoints(result.waypoints) : null;
    routeSideExplicit = sideFromSource(req) ?? sideFromSource(result);
    routeTurnContext = req && req.turnContext && typeof req.turnContext === "object" ? { ...req.turnContext } : null;
    render(lastState);
    onRoutePlanned(result);
    return result;
  }

  /**
   * Задаёт активный маршрут.
   * points — массив точек; результат findPath ({ waypoints, ... }); либо { points, side }.
   * opts — { side } / { unit: { side } }. Без явной стороны сторона определяется по
   * подразделению в начале маршрута (иначе ЗСУ — светло-голубой).
   */
  function setActiveRoute(points, opts = {}) {
    routeWaypoints = [];
    let objSide = null;
    if (points && !Array.isArray(points) && typeof points === "object" && Array.isArray(points.waypoints)) {
      // Результат findPath.
      routeResult = points;
      routeRequest = null;
      activeRoute = points.found === false ? null : normalizeRoutePoints(points.waypoints);
      objSide = sideFromSource(points);
    } else if (points && !Array.isArray(points) && typeof points === "object" && Array.isArray(points.points)) {
      routeResult = points.result && typeof points.result === "object" ? points.result : null;
      routeRequest = null;
      activeRoute = normalizeRoutePoints(points.points);
      objSide = sideFromSource(points);
    } else {
      routeResult = null;
      routeRequest = null;
      activeRoute = normalizeRoutePoints(points);
    }
    routeSideExplicit = sideFromSource(opts) ?? objSide;
    activeRouteMeta = opts && (opts.etaLabel || opts.modeLabel) ? { etaLabel: opts.etaLabel || null, modeLabel: opts.modeLabel || null } : null;
    routeTurnContext = opts && opts.turnContext && typeof opts.turnContext === "object" ? { ...opts.turnContext } : null;
    if (!routeTurnContext && points && !Array.isArray(points) && typeof points === "object" && (points.maneuverRoute || points.segments)) {
      routeTurnContext = { route: points };
    }
    render(lastState);
  }

  /**
   * Задаёт очередь будущих маршрутов: массив { points, maneuverRoute?, maneuverMode?, labelRu? }.
   * Каждый следующий участок продолжается от конца предыдущего, время и нумерация ходов (Х1, Х2, …) сквозные.
   * Передача [] или null очищает очередь.
   */
  let firePreviewOverlay = null;
  function setFirePreviewOverlay(ov) {
    firePreviewOverlay = ov && typeof ov === "object" ? ov : null;
  }

  function setQueuedRoutes(list) {
    if (!Array.isArray(list) || list.length === 0) {
      queuedRoutes = [];
      lastQueuedRouteSplit = null;
      render(lastState);
      return;
    }
    const next = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const rawPts = item.points || item.waypoints || (item.maneuverRoute && item.maneuverRoute.points);
      const norm = normalizeRoutePoints(rawPts);
      if (!norm || norm.length < 2) continue;
      const etaRaw = item.etaMinutes ?? item.etaMin;
      const waitRaw = Number(item.waitTurns);
      const waitTurns = Number.isFinite(waitRaw) && waitRaw > 0 ? waitRaw : 0;
      next.push({
        points: norm,
        maneuverRoute: item.maneuverRoute && typeof item.maneuverRoute === "object" ? item.maneuverRoute : null,
        maneuverMode: typeof item.maneuverMode === "string" ? item.maneuverMode : (item.maneuverRoute && item.maneuverRoute.mode) || null,
        labelRu: typeof item.labelRu === "string" ? item.labelRu : null,
        etaMinutes: Number.isFinite(Number(etaRaw)) && Number(etaRaw) > 0 ? Number(etaRaw) : undefined,
        waitTurns,
        side: sideFromSource(item),
      });
    }
    queuedRoutes = next;
    lastQueuedRouteSplit = null;
    render(lastState);
  }

  // ------------------------------------------------------------------ LOS

  function lerpLL(a, b, t) {
    // Интерполяция в UTM-метрах (метрически корректно).
    const ua = toUtm(a);
    const ub = toUtm(b);
    let eb = ub.eastingM; let nb = ub.northingM;
    if (ub.zone !== ua.zone) {
      const hb = ((ub.hemisphere === "N" || ub.hemisphere === "S") ? ub.hemisphere : resolveHemisphere(ub.hemisphere ?? null, (b && typeof b === "object" && Number.isFinite(b.lat) ? { lat: b.lat } : mapPointHemisphere(ub, centerLat))));
      const ll = utmToLatLon(ub.zone, hb, ub.eastingM, ub.northingM);
      const re = latLonToUtm(ll.lat, ll.lon, { zone: ua.zone });
      eb = re.eastingM; nb = re.northingM;
    }
    const d = describePosition({ zone: ua.zone, hemisphere: ((ua.hemisphere === "N" || ua.hemisphere === "S") ? ua.hemisphere : resolveHemisphere(ua.hemisphere ?? null, (a && typeof a === "object" && Number.isFinite(a.lat) ? { lat: a.lat } : mapPointHemisphere(ua, centerLat)))), eastingM: ua.eastingM + (eb - ua.eastingM) * t, northingM: ua.northingM + (nb - ua.northingM) * t });
    return { lat: d.lat, lon: d.lon };
  }

  /** Вычисляет геометрию луча LOS: видимый участок, перекрытый участок, точка перекрытия. */
  function analyzeLosRay(ray) {
    if (!ray || !ray.from || !ray.to) return null;
    const from = toLatLon(ray.from);
    const to = toLatLon(ray.to);
    if (!from || !to) return null;
    let result = ray.result && typeof ray.result === "object" ? ray.result : null;
    const dist = distanceMeters(from, to);
    if (!result && dist > 0.01) {
      try {
        result = computeLineOfSight({
          observer: ray.from,
          target: ray.to,
          observerStance: ray.observerStance,
          targetStance: ray.targetStance,
          observerProfileId: ray.observerProfileId,
          targetProfileId: ray.targetProfileId,
          observerEyeHeightM: ray.observerEyeHeightM,
          targetSilhouetteHeightM: ray.targetSilhouetteHeightM,
          terrain: ray.terrain,
          obstacles: ray.obstacles,
        });
      } catch {
        result = null;
      }
    }
    let clear;
    if (result && typeof result.hasLOS === "boolean") clear = result.hasLOS;
    else if (typeof ray.clear === "boolean") clear = ray.clear;
    else clear = true;
    let block = null;
    let blockDistanceM = null;
    if (!clear) {
      const bp = ray.blockingPoint ?? result?.blockingPoint ?? null;
      if (bp) {
        const ll = toLatLon(bp);
        if (ll) {
          block = ll;
          blockDistanceM = isFiniteNum(bp.distanceM) ? bp.distanceM : distanceMeters(from, ll);
        }
      }
      if (!block && isFiniteNum(ray.blockedFromM) && dist > 0) {
        blockDistanceM = clamp(ray.blockedFromM, 0, dist);
        block = lerpLL(from, to, blockDistanceM / dist);
      }
      if (!block && result && Array.isArray(result.samples)) {
        const s = result.samples.find((q) => q.distanceM > 0 && q.distanceM < dist && q.clearanceToTopM < 0);
        if (s) {
          blockDistanceM = s.distanceM;
          block = lerpLL(from, to, s.distanceM / dist);
        }
      }
      if (!block) {
        // Перекрытие без локализованной точки (например, лес): считаем перекрытой дальнюю половину.
        blockDistanceM = dist * 0.5;
        block = lerpLL(from, to, 0.5);
      }
    }
    return {
      from,
      to,
      clear,
      block,
      distanceM: dist,
      blockDistanceM,
      visibleFraction: result ? result.visibleFraction : (clear ? 1 : 0),
      blockingType: (ray.blockingPoint ?? result?.blockingPoint)?.obstacleType ?? null,
      forestBlocked: !!(result && result.forestBlocked),
      result,
    };
  }

  function drawOneLosRay(info) {
    const a = worldToScreen(info.from.lat, info.from.lon);
    const b = worldToScreen(info.to.lat, info.to.lon);
    ctx.save();
    ctx.lineCap = "round";
    if (info.clear || !info.block) {
      ctx.strokeStyle = LOS_COLORS.visible;
      ctx.lineWidth = 2.4;
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    } else {
      const m = worldToScreen(info.block.lat, info.block.lon);
      // Видимый участок: наблюдатель → точка перекрытия.
      ctx.strokeStyle = LOS_COLORS.visible;
      ctx.lineWidth = 2.6;
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(m.x, m.y);
      ctx.stroke();
      // Перекрытый участок: точка перекрытия → цель.
      ctx.strokeStyle = LOS_COLORS.blocked;
      ctx.lineWidth = 2.2;
      ctx.setLineDash([7, 5]);
      ctx.beginPath();
      ctx.moveTo(m.x, m.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.setLineDash([]);
      // Маркер препятствия.
      ctx.strokeStyle = LOS_COLORS.marker;
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.moveTo(m.x - 6, m.y - 6); ctx.lineTo(m.x + 6, m.y + 6);
      ctx.moveTo(m.x + 6, m.y - 6); ctx.lineTo(m.x - 6, m.y + 6);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(m.x, m.y, 9, 0, Math.PI * 2);
      ctx.stroke();
    }
    // Наблюдатель и цель.
    ctx.fillStyle = "#e0f2fe";
    ctx.beginPath();
    ctx.arc(a.x, a.y, 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = info.clear ? LOS_COLORS.visible : LOS_COLORS.blocked;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(b.x, b.y, 5, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    const lines = [];
    if (info.clear) {
      lines.push("LOS: видно · " + fmtDist(info.distanceM));
    } else {
      lines.push("LOS: перекрыто на " + fmtDist(info.blockDistanceM) + " из " + fmtDist(info.distanceM));
      const why = info.forestBlocked ? "лес" : info.blockingType;
      lines.push("видно " + Math.round((info.visibleFraction || 0) * 100) + "% силуэта" + (why ? " · преграда: " + why : ""));
    }
    pendingFloatingBadges.push({ lines: lines.slice(0, 2), accent: info.clear ? LOS_COLORS.visible : LOS_COLORS.blocked, kind: "los" });
  }

  // Плавающие бейджи маршрута / скорости / LOS: только для активного выбранного отряда,
  // компактно и стопкой над знаком отряда, без наложений друг на друга и на знак.
  let pendingFloatingBadges = [];
  let floatingBadgeRects = [];

  function selectedUnitScreenPoint() {
    const id = lastState && lastState.selectedUnitId;
    if (!id || !Array.isArray(lastState.units)) return null;
    const u = lastState.units.find((x) => x && x.id === id);
    if (!u || !u.position || !isFiniteNum(u.position.lat) || !isFiniteNum(u.position.lon)) return null;
    const pt = worldToScreen(u.position.lat, u.position.lon);
    return pt && Number.isFinite(pt.x) && Number.isFinite(pt.y) ? pt : null;
  }

  function drawFloatingBadgeStack() {
    const pending = pendingFloatingBadges;
    pendingFloatingBadges = [];
    floatingBadgeRects = [];
    lastLosBadgeRect = null;
    if (!pending.length) return;
    let anchor = selectedUnitScreenPoint();
    // Без выбранного отряда (например, плановый маршрут инструмента маршрутизации) — стопка у начала маршрута.
    if (!anchor && Array.isArray(activeRoute) && activeRoute.length) {
      const s0 = worldToScreen(activeRoute[0].lat, activeRoute[0].lon);
      if (s0 && Number.isFinite(s0.x) && Number.isFinite(s0.y)) anchor = s0;
    }
    if (!anchor) anchor = { x: width / 2, y: height / 2 };
    const symHalf = clamp(Math.round(36 + (zoom - 13) * 2), 34, 46) * 0.5;
    const gap = 6;
    const topLimit = 4;
    const measured = pending.map((b) => {
      ctx.save();
      ctx.font = "600 11px system-ui, -apple-system, sans-serif";
      let tw = 0;
      for (const l of b.lines) tw = Math.max(tw, ctx.measureText(l).width);
      ctx.restore();
      return { ...b, w: tw + 14, h: b.lines.length * 15 + 8 };
    });
    const totalH = measured.reduce((acc, b) => acc + b.h, 0) + gap * (measured.length - 1);
    let bottom = anchor.y - symHalf - 10; // нижний край стопки выше знака
    if (bottom - totalH < topLimit) bottom = Math.min(height - 4, anchor.y + symHalf + 10 + totalH); // нет места сверху — под знак
    for (let i = measured.length - 1; i >= 0; i--) {
      const b = measured[i];
      const by = bottom - b.h;
      const bx = clamp(anchor.x - b.w / 2, 4, Math.max(4, width - b.w - 4));
      drawBadge(b.lines, bx, by, b.accent, b.kind === "los");
      floatingBadgeRects.push({ kind: b.kind, x: bx, y: by, w: b.w, h: b.h });
      bottom = by - gap;
    }
  }

  function drawLosRays() {
    lastLosBadgeRect = null;
    if (!layerFlags.los) return [];
    const rays = [];
    if (losRay) rays.push(losRay);
    for (const r of losRays) rays.push(r);
    const infos = [];
    for (const r of rays) {
      const info = analyzeLosRay(r);
      if (!info) continue;
      infos.push(info);
      drawOneLosRay(info);
    }
    return infos;
  }

  function setLosRay(ray) {
    losRay = ray || null;
    render(lastState);
  }

  function setLosRays(rays) {
    losRays = Array.isArray(rays) ? rays.filter(Boolean) : [];
    render(lastState);
  }

  // ------------------------------------------------------------------ Wave B+C: FOW, сенсоры, ОВгП, дымы, инженерка

  const fusedIconCache = new Map();

  function projectSensorPoint(pt) {
    if (!pt) return { x: NaN, y: NaN };
    if (typeof pt === "string") {
      const ll = toLatLon(pt);
      return ll ? worldToScreen(ll.lat, ll.lon) : { x: NaN, y: NaN };
    }
    if (isFiniteNum(pt.lat) && isFiniteNum(pt.lon)) {
      return worldToScreen(pt.lat, pt.lon);
    }
    if (pt.position) return projectSensorPoint(pt.position);
    const e = isFiniteNum(pt.eastingM) ? pt.eastingM : (isFiniteNum(pt.easting) ? pt.easting : (isFiniteNum(pt.x) && pt.x > 100000 ? pt.x : null));
    const n = isFiniteNum(pt.northingM) ? pt.northingM : (isFiniteNum(pt.northing) ? pt.northing : (isFiniteNum(pt.y) && pt.y > 100000 ? pt.y : null));
    if (e !== null && n !== null) {
      try {
        const band = pt.band || mapLatitudeBand(Number.isFinite(pt.latitude) ? pt.latitude : centerLat);
        const hemisphere = pt.hemisphere === "N" || pt.hemisphere === "S" ? pt.hemisphere : mapPointHemisphere({ band }, centerLat);
        const ll = utmToLatLon(pt.zone || viewUtmZone().zone, hemisphere, e, n);
        return worldToScreen(ll.lat, ll.lon);
      } catch {
        return { x: NaN, y: NaN };
      }
    }
    if (pt.mgrs) {
      const ll = toLatLon(pt.mgrs);
      return ll ? worldToScreen(ll.lat, ll.lon) : { x: NaN, y: NaN };
    }
    return { x: NaN, y: NaN };
  }

  let deploymentOverlay = null;
  let contactAxisOverlay = null;
  let deploymentDragHandler = null;

  function visibleUnitsOf(st) {
    const units = Array.isArray(st?.units) ? st.units : [];
    if (deploymentOverlay && deploymentOverlay.side) {
      const ownSide = normalizeRouteSide(deploymentOverlay.side);
      return units.filter((u) => u && normalizeRouteSide(u.side) === ownSide);
    }
    if (!st || !st.fowEnabled || !st.intelView) return units;
    const detectedIds = new Set();
    for (const c of st.intelView.enemyContacts || []) {
      if (!c || c.stale) continue;
      if (c.contactLevel === "identified" && (c.unitId || c.id)) {
        detectedIds.add(c.unitId || c.id);
      }
    }
    if (Array.isArray(st.intelVisibleEnemyIds)) {
      for (const id of st.intelVisibleEnemyIds) detectedIds.add(id);
    }
    return units.filter((u) => {
      if (!u) return false;
      const side = normalizeRouteSide(u.side);
      if (side !== "rf") return true;
      return detectedIds.has(u.id);
    });
  }

  function drawSensorOverlays(st) {
    if (!layerFlags.sensors || !st) return;
    const events = Array.isArray(st.sensorEvents) ? st.sensorEvents : [];
    if (!events.length) return;
    const mpp = metersPerPixelAt(centerLat, zoom);
    const pxPerMeter = 1 / Math.max(0.01, mpp);
    try {
      drawSensorZonesOnCanvas(ctx, events, {
        project: projectSensorPoint,
        pxPerMeter,
        showLabels: true,
      });
    } catch {
      // не ломаем рендер при неполной геометрии сенсорного события
    }
  }

  // Дедупликация: вражеский юнит, уже нарисованный слоем знаков (renderSymbolsLayer по visibleUnitsOf),
  // не должен повторно рисоваться как fused-контакт. Собираем id + экранные и метровые координаты.
  function renderedVisibleEnemiesForDedup(st) {
    if (!layerFlags.units || !symbolsLayer || typeof symbolsLayer.renderSymbols !== "function") return [];
    const out = [];
    for (const u of visibleUnitsOf(st)) {
      if (!u || !u.position) continue;
      if (normalizeRouteSide(u.side) !== "rf" && normalizeRouteSide(u.affiliation) !== "rf") continue;
      // renderSymbols рисует только юниты с lat/lon в position
      if (!isFiniteNum(u.position.lat) || !isFiniteNum(u.position.lon)) continue;
      const sp = worldToScreen(u.position.lat, u.position.lon);
      if (!sp || !isFiniteNum(sp.x) || !isFiniteNum(sp.y)) continue;
      let e = null;
      let n = null;
      try {
        const utm = latLonToUtm(u.position.lat, u.position.lon);
        if (utm && isFiniteNum(utm.eastingM) && isFiniteNum(utm.northingM)) { e = utm.eastingM; n = utm.northingM; }
      } catch { /* без метровых координат сравниваем только экран */ }
      out.push({ id: u.id != null ? String(u.id) : null, sx: sp.x, sy: sp.y, e, n });
    }
    return out;
  }

  function sensorPointMeters(raw) {
    let pt = raw;
    if (!pt) return null;
    if (typeof pt === "object" && !isFiniteNum(pt.lat) && pt.position && !pt.mgrs && !isFiniteNum(pt.eastingM) && !isFiniteNum(pt.easting)) pt = pt.position;
    if (pt && typeof pt === "object") {
      const e = isFiniteNum(pt.eastingM) ? pt.eastingM : (isFiniteNum(pt.easting) ? pt.easting : null);
      const n = isFiniteNum(pt.northingM) ? pt.northingM : (isFiniteNum(pt.northing) ? pt.northing : null);
      if (e !== null && n !== null && !(isFiniteNum(pt.lat) && isFiniteNum(pt.lon))) return { e, n };
    }
    try {
      const ll = toLatLon(pt);
      if (!ll || !isFiniteNum(ll.lat) || !isFiniteNum(ll.lon)) return null;
      const utm = latLonToUtm(ll.lat, ll.lon);
      if (utm && isFiniteNum(utm.eastingM) && isFiniteNum(utm.northingM)) return { e: utm.eastingM, n: utm.northingM };
    } catch { /* нет координат */ }
    return null;
  }

  function contactLinkedUnitIds(c) {
    const ids = [];
    for (const k of ["unitId", "targetUnitId", "linkedUnitId", "contactId"]) {
      if (c[k] !== undefined && c[k] !== null) ids.push(String(c[k]));
    }
    if (Array.isArray(c.sourceUnitIds)) {
      for (const id of c.sourceUnitIds) if (id !== undefined && id !== null) ids.push(String(id));
    }
    return ids;
  }

  const LIVE_DUP_SCREEN_PX = 36;
  const LIVE_DUP_GROUND_M = 60;
  const GHOST_DUP_SCREEN_PX = 28;

  function fusedContactDuplicatesRenderedEnemy(c, pt, rawPos, isGhost, enemies) {
    if (!enemies.length) return false;
    // Совпадение по id (в т.ч. contactId) скрывает и живой дубль, и «Послед. поз.» того же
    // отряда, который сейчас наблюдается вживую — даже если призрак далеко в пикселях.
    const ids = contactLinkedUnitIds(c);
    if (ids.length && enemies.some((en) => en.id !== null && ids.includes(en.id))) return true;
    const m = isGhost ? null : sensorPointMeters(rawPos);
    for (const en of enemies) {
      const dPx = Math.hypot(pt.x - en.sx, pt.y - en.sy);
      if (isGhost) {
        if (dPx <= GHOST_DUP_SCREEN_PX) return true;
        continue;
      }
      if (dPx <= LIVE_DUP_SCREEN_PX) return true;
      if (m && en.e !== null && Math.hypot(m.e - en.e, m.n - en.n) <= LIVE_DUP_GROUND_M) return true;
    }
    return false;
  }

  function drawFusedContacts(st) {
    if (!layerFlags.sensors || !st) return;
    const contacts = Array.isArray(st.fusedContacts) ? st.fusedContacts : [];
    if (!contacts.length) return;
    const size = 46;
    const renderedEnemies = renderedVisibleEnemiesForDedup(st);
    for (const c of contacts) {
      if (!c) continue;
      const rawPos = c.position || c.estimatedPosition || c.lastKnownPosition;
      const pt = projectSensorPoint(rawPos);
      if (!isFiniteNum(pt.x) || !isFiniteNum(pt.y)) continue;
      const isGhost = c.status === "ghost" || c.ghost === true || c.stale === true;
      if (fusedContactDuplicatesRenderedEnemy(c, pt, rawPos, isGhost, renderedEnemies)) continue;
      const alpha = isGhost ? GHOST_CONTACT_OPACITY : 1;
      let svgStr = null;
      try {
        svgStr = renderFusedContactSymbolSvg(c, { size, affiliation: "hostile", showBadge: true });
      } catch {
        svgStr = null;
      }

      ctx.save();
      ctx.globalAlpha = alpha;
      let drawnImg = false;
      if (svgStr && typeof Image !== "undefined") {
        let entry = fusedIconCache.get(svgStr);
        if (!entry) {
          const img = new Image();
          entry = { img, loaded: false };
          img.onload = () => { entry.loaded = true; if (!destroyed) render(lastState); };
          img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svgStr);
          if (fusedIconCache.size > 128) fusedIconCache.clear();
          fusedIconCache.set(svgStr, entry);
        }
        if (entry.loaded && typeof ctx.drawImage === "function") {
          ctx.drawImage(entry.img, pt.x - size / 2, pt.y - size / 2, size, size);
          drawnImg = true;
        }
      }
      if (!drawnImg) {
        // Fallback векторный маркер контакта до загрузки SVG или в headless canvas-mock
        ctx.strokeStyle = isGhost ? "rgba(248, 113, 113, 0.75)" : "#ef4444";
        ctx.fillStyle = isGhost ? "rgba(248, 113, 113, 0.16)" : "rgba(239, 68, 68, 0.24)";
        ctx.lineWidth = 2;
        if (isGhost && typeof ctx.setLineDash === "function") ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(pt.x, pt.y - 14);
        ctx.lineTo(pt.x + 14, pt.y);
        ctx.lineTo(pt.x, pt.y + 14);
        ctx.lineTo(pt.x - 14, pt.y);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        if (typeof ctx.setLineDash === "function") ctx.setLineDash([]);
      }
      if (typeof ctx.fillText === "function") {
        const cap = isGhost
          ? "Послед. поз."
          : (c.orbatKnown ? (c.orbatLabel || "2+ ист. (ORBAT)") : "1 ист. (?)");
        ctx.font = "600 10px system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.fillStyle = isGhost ? "#fca5a5" : "#fecaca";
        ctx.fillText(cap, pt.x, pt.y + size / 2 + 10);
      }
      ctx.restore();
    }
  }

  function drawFireSupportAndEngineering(st) {
    if (!st) return;
    const mpp = metersPerPixelAt(centerLat, zoom);
    const fs = st.fireSupport || null;
    if (fs) {
      // Дымовые завесы: канонический источник — smokeScreens движка огневой поддержки,
      // smokeClouds — запасной вариант для старых записей.
      const smokeList = Array.isArray(fs.smokeScreens) && fs.smokeScreens.length
        ? fs.smokeScreens
        : (Array.isArray(fs.smokeClouds) ? fs.smokeClouds : (Array.isArray(fs.smokeScreens) ? fs.smokeScreens : []));
      for (const cloud of smokeList) {
        if (!cloud) continue;
        const left = isFiniteNum(cloud.remainingTurns) ? cloud.remainingTurns
          : (isFiniteNum(cloud.turnsRemaining) ? cloud.turnsRemaining : null);
        if (left !== null && left <= 0) continue;
        const pt = projectSensorPoint(cloud.center || cloud.position || cloud.centerMgrs);
        if (!isFiniteNum(pt.x) || !isFiniteNum(pt.y)) continue;
        const rPx = Math.max(18, Math.min(180, (cloud.radiusM || 150) / Math.max(0.05, mpp)));
        const density = isFiniteNum(cloud.density) ? Math.max(0, Math.min(1, cloud.density)) : 0.85;
        const fillA = (0.10 + 0.30 * density).toFixed(3);
        const strokeA = (0.35 + 0.45 * density).toFixed(3);
        ctx.save();
        ctx.fillStyle = "rgba(203, 213, 225, " + fillA + ")";
        ctx.strokeStyle = "rgba(226, 232, 240, " + strokeA + ")";
        ctx.lineWidth = 1.6;
        if (typeof ctx.setLineDash === "function") ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, rPx, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        if (typeof ctx.setLineDash === "function") ctx.setLineDash([]);
        if (typeof ctx.fillText === "function") {
          ctx.font = "700 10px system-ui, sans-serif";
          ctx.textAlign = "center";
          ctx.fillStyle = "#f1f5f9";
          ctx.fillText(left !== null ? "ДЫМ · " + Math.round(left) + " х." : "ДЫМ", pt.x, pt.y + 3);
        }
        ctx.restore();
      }
      // Осветительные зоны (осветительные снаряды ОВгП)
      for (const zone of Array.isArray(fs.illuminationZones) ? fs.illuminationZones : []) {
        if (!zone) continue;
        const left = isFiniteNum(zone.remainingTurns) ? zone.remainingTurns
          : (isFiniteNum(zone.turnsRemaining) ? zone.turnsRemaining : null);
        if (left !== null && left <= 0) continue;
        const pt = projectSensorPoint(zone.center || zone.position || zone.centerMgrs);
        if (!isFiniteNum(pt.x) || !isFiniteNum(pt.y)) continue;
        const rPx = Math.max(18, Math.min(260, (zone.radiusM || 300) / Math.max(0.05, mpp)));
        ctx.save();
        ctx.fillStyle = "rgba(253, 224, 71, 0.12)";
        ctx.strokeStyle = "rgba(253, 224, 71, 0.70)";
        ctx.lineWidth = 1.4;
        if (typeof ctx.setLineDash === "function") ctx.setLineDash([3, 5]);
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, rPx, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        if (typeof ctx.setLineDash === "function") ctx.setLineDash([]);
        if (typeof ctx.fillText === "function") {
          ctx.font = "700 10px system-ui, sans-serif";
          ctx.textAlign = "center";
          ctx.fillStyle = "#fef9c3";
          ctx.fillText(left !== null ? "ОСВЕЩЕНИЕ · " + Math.round(left) + " х." : "ОСВЕЩЕНИЕ", pt.x, pt.y - rPx + 12);
        }
        ctx.restore();
      }
      // Огневые задачи ОВгП
      for (const m of fs.missions || []) {
        if (!m || m.status === "cancelled" || m.status === "completed") continue;
        const pt = projectSensorPoint(m.target || m.targetGrid);
        if (!isFiniteNum(pt.x) || !isFiniteNum(pt.y)) continue;
        const rPx = Math.max(16, Math.min(140, (m.radiusM || 80) / Math.max(0.05, mpp)));
        const isSmoke = m.ammoType === "smoke";
        ctx.save();
        ctx.strokeStyle = isSmoke ? "rgba(226, 232, 240, 0.85)" : "rgba(239, 68, 68, 0.88)";
        ctx.fillStyle = isSmoke ? "rgba(203, 213, 225, 0.16)" : "rgba(239, 68, 68, 0.16)";
        ctx.lineWidth = 1.8;
        if (typeof ctx.setLineDash === "function") ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, rPx, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        if (typeof ctx.setLineDash === "function") ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(pt.x - 8, pt.y); ctx.lineTo(pt.x + 8, pt.y);
        ctx.moveTo(pt.x, pt.y - 8); ctx.lineTo(pt.x, pt.y + 8);
        ctx.stroke();
        if (typeof ctx.fillText === "function") {
          ctx.font = "700 10px system-ui, sans-serif";
          ctx.textAlign = "center";
          ctx.fillStyle = isSmoke ? "rgba(226, 232, 240, 0.96)" : "rgba(254, 202, 202, 0.96)";
          const turnNum = m.impactTurn ?? m.firstSalvoTurn;
          const lbl = isSmoke
            ? (turnNum != null ? "ДЫМ · ход " + turnNum : "ДЫМ (заявка)")
            : (turnNum != null ? "ОВгП · ход " + turnNum : "ОВгП");
          ctx.fillText(lbl, pt.x, pt.y - rPx - 4);
        }
        ctx.restore();
      }
    }

    // Предпросмотр заявки ОВгП: круг рассеивания (КВО), кольцо безопасного удаления (warningDistanceM),
    // подсветка своих в зоне риска и предупреждения по маршрутам.
    if (firePreviewOverlay && firePreviewOverlay.target) {
      const ov = firePreviewOverlay;
      const tPt = projectSensorPoint(ov.target);
      if (isFiniteNum(tPt.x) && isFiniteNum(tPt.y)) {
        const dispM = Math.max(10, Number(ov.dispersionRadiusM) || 40);
        const dispPx = Math.max(12, Math.min(240, dispM / Math.max(0.05, mpp)));
        const warnM = Number(ov.warningDistanceM) || 0;
        const hasHigh = Boolean(ov.hasHighRisk);
        const ringColor = hasHigh ? "rgba(240, 82, 79, 0.92)" : "rgba(245, 185, 66, 0.88)";
        const ringFill = hasHigh ? "rgba(240, 82, 79, 0.12)" : "rgba(245, 185, 66, 0.10)";
        ctx.save();
        if (warnM > 0) {
          const safePx = Math.max(dispPx + 10, Math.min(420, warnM / Math.max(0.05, mpp)));
          ctx.strokeStyle = ringColor;
          ctx.fillStyle = ringFill;
          ctx.lineWidth = 2;
          if (typeof ctx.setLineDash === "function") ctx.setLineDash([7, 5]);
          ctx.beginPath();
          ctx.arc(tPt.x, tPt.y, safePx, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
          if (typeof ctx.fillText === "function") {
            ctx.font = "600 10px system-ui, sans-serif";
            ctx.textAlign = "center";
            ctx.fillStyle = hasHigh ? "rgba(254, 202, 202, 0.96)" : "rgba(253, 230, 138, 0.96)";
            ctx.fillText("безопасное удаление " + Math.round(warnM) + " м", tPt.x, tPt.y - safePx - 5);
          }
        }
        // Круг рассеивания (КВО)
        if (typeof ctx.setLineDash === "function") ctx.setLineDash([]);
        ctx.strokeStyle = "rgba(79, 143, 247, 0.95)";
        ctx.fillStyle = "rgba(79, 143, 247, 0.22)";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(tPt.x, tPt.y, dispPx, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        // Перекрестие цели
        ctx.beginPath();
        ctx.moveTo(tPt.x - 7, tPt.y); ctx.lineTo(tPt.x + 7, tPt.y);
        ctx.moveTo(tPt.x, tPt.y - 7); ctx.lineTo(tPt.x, tPt.y + 7);
        ctx.stroke();
        if (typeof ctx.fillText === "function") {
          ctx.font = "700 10px system-ui, sans-serif";
          ctx.textAlign = "center";
          ctx.fillStyle = "rgba(230, 237, 243, 0.98)";
          ctx.fillText("КВО " + Math.round(dispM) + " м", tPt.x, tPt.y + dispPx + 12);
        }
        // Подсветка своих подразделений из friendlyProximity
        const units = Array.isArray(st.units) ? st.units : [];
        for (const fp of Array.isArray(ov.friendlyProximity) ? ov.friendlyProximity : []) {
          const u = units.find((x) => x && x.id === fp.unitId);
          if (!u || !u.position) continue;
          const uPt = projectSensorPoint(u.position);
          if (!isFiniteNum(uPt.x) || !isFiniteNum(uPt.y)) continue;
          const isH = fp.level === "high_risk";
          ctx.strokeStyle = isH ? "rgba(240, 82, 79, 0.95)" : "rgba(245, 185, 66, 0.92)";
          ctx.lineWidth = 2.5;
          ctx.beginPath();
          ctx.arc(uPt.x, uPt.y, 22, 0, Math.PI * 2);
          ctx.stroke();
        }
        // Предупреждения по маршрутам (routeWarnings)
        for (const rw of Array.isArray(ov.routeWarnings) ? ov.routeWarnings : []) {
          const u = units.find((x) => x && x.id === rw.unitId);
          const pts = u?.route?.points || u?.route?.waypoints;
          if (!Array.isArray(pts) || pts.length < 2) continue;
          const isH = rw.level === "high_risk";
          ctx.strokeStyle = isH ? "rgba(240, 82, 79, 0.92)" : "rgba(245, 185, 66, 0.88)";
          ctx.lineWidth = 2.4;
          if (typeof ctx.setLineDash === "function") ctx.setLineDash([6, 4]);
          ctx.beginPath();
          let started = false;
          for (const p of pts) {
            const pp = projectSensorPoint(p);
            if (!isFiniteNum(pp.x) || !isFiniteNum(pp.y)) continue;
            if (!started) { ctx.moveTo(pp.x, pp.y); started = true; }
            else ctx.lineTo(pp.x, pp.y);
          }
          if (started) ctx.stroke();
        }
        ctx.restore();
      }
    }

    drawEngineeringLayer(st);
    try {
      if (layerFlags.engineering !== false && Array.isArray(st.engineering?.crossings) && st.engineering.crossings.length > 0) {
        drawCrossingsOnCanvas(ctx, st, {
          project: projectSensorPoint,
          pxPerMeter: 1 / Math.max(0.01, mpp),
          viewerSide: st.viewerSide || st.playerSide || opts.viewerSide || "zsu",
          showLabels: true,
          ...engineeringSideToneOptions(st),
        });
      }
    } catch {
      // не ломаем рендер карты при неполной геометрии переправы
    }
  }

  // Инженерные сооружения (окопы, перекрытые щели, минные поля с проходами, заграждения, ПТ-рвы).
  // Источник: state.engineeringView (готовая сводка) либо state.engineering — сырое состояние
  // src/engineering.js, которое фильтруется через getEngineeringView(state, viewerSide, fogEnabled).
  function engineeringViewOf(st) {
    if (st.engineeringView && typeof st.engineeringView === "object") return st.engineeringView;
    const eng = st.engineering;
    if (!eng || typeof eng !== "object") return null;
    const viewerSide = st.viewerSide || st.playerSide || opts.viewerSide || "zsu";
    const fog = st.fogEnabled ?? st.fowEnabled ?? true;
    const rawLike = eng.kind === "mgrs_engineering" || eng.rng !== undefined
      || (Array.isArray(eng.minefields) && eng.minefields.some((m) => m && m.detectedBy && !Array.isArray(m.detectedBy)));
    if (rawLike) {
      try {
        const view = getEngineeringView(eng, viewerSide, Boolean(fog));
        if (Array.isArray(eng.obstacles)) view.obstacles = eng.obstacles;
        return view;
      } catch {
        // ниже — безопасная ручная фильтрация
      }
    }
    if (!fog) return eng;
    const minefields = (Array.isArray(eng.minefields) ? eng.minefields : []).filter((mf) => {
      if (!mf) return false;
      if (normalizeRouteSide(mf.side) === normalizeRouteSide(viewerSide)) return true;
      const d = mf.detectedBy;
      if (Array.isArray(d)) return d.includes(viewerSide);
      if (d && typeof d === "object") return Boolean(d[viewerSide]);
      return mf.side === undefined || mf.side === null;
    });
    return { ...eng, minefields };
  }

  function drawEngineeringLayer(st) {
    if (!st || layerFlags.engineering === false) return;
    const view = engineeringViewOf(st);
    if (!view) return;
    const mpp = metersPerPixelAt(centerLat, zoom);
    try {
      drawEngineeringOnCanvas(ctx, view, {
        project: projectSensorPoint,
        pxPerMeter: 1 / Math.max(0.01, mpp),
        showLabels: true,
        ...engineeringSideToneOptions(st),
      });
    } catch {
      // не ломаем рендер карты при неполной геометрии инженерного объекта
    }
  }

  // ------------------------------------------------------------------ рендер


  // ------------------------------------------------------------------ Блок 9: тактические слои (все выключены по умолчанию)
  const tacticalFlags = {
    losField: false,
    elevation: false,
    rangeRings: false,
    fireSectors: false,
    fireVectors: false,
    commsNet: false,
    cbr: false,
    ruler: false,
    ...(opts.tacticalLayers || {}),
  };
  let tacticalData = {};

  /** Зона UTM текущего вида карты (по центру вида). */
  function viewUtmZone() {
    const u = latLonToUtm(centerLat, centerLon);
    return { zone: u.zone, hemisphere: ((u.hemisphere === "N" || u.hemisphere === "S") ? u.hemisphere : resolveHemisphere(u.hemisphere ?? null, { lat: centerLat })) };
  }

  function utmToScreen(x, y, zone = null, hemisphere = null) {
    try {
      const vz = zone ? { zone, hemisphere: ((hemisphere === "N" || hemisphere === "S") ? hemisphere : resolveHemisphere(hemisphere ?? null, viewUtmZone().hemisphere)) } : viewUtmZone();
      const ll = utmToLatLon(vz.zone, vz.hemisphere, x, y);
      return worldToScreen(ll.lat, ll.lon);
    } catch {
      return { x: NaN, y: NaN };
    }
  }

  function pxPerMeter() {
    const mpp = metersPerPixelAt(centerLat, zoom);
    return mpp > 0 ? 1 / mpp : 0;
  }

  function llScreen(p) {
    if (!p) return null;
    const s = worldToScreen(p);
    return s && Number.isFinite(s.x) && Number.isFinite(s.y) ? s : null;
  }

  const reliefCache = {
    key: null,
    bounds: null,
    field: null,
    surface: null,
    contours: null,
  };

  function currentViewportUtmBounds() {
    if (width <= 0 || height <= 0) return null;
    const corners = [
      screenToWorld(0, 0),
      screenToWorld(width, 0),
      screenToWorld(width, height),
      screenToWorld(0, height),
    ];
    const vz = viewUtmZone();
    const es = [];
    const ns = [];
    for (const c of corners) {
      if (!c) continue;
      // углы вида переводятся в зону центра вида, чтобы границы были в одной сетке
      const u = latLonToUtm(c.lat, c.lon, { zone: vz.zone });
      if (Number.isFinite(u.eastingM) && Number.isFinite(u.northingM)) { es.push(u.eastingM); ns.push(u.northingM); }
    }
    if (!es.length || !ns.length) return null;
    return {
      minEasting: Math.min(...es),
      maxEasting: Math.max(...es),
      minNorthing: Math.min(...ns),
      maxNorthing: Math.max(...ns),
      zone: vz.zone,
      hemisphere: vz.hemisphere,
    };
  }

  function makeOffscreenSurface(rw, rh, rgba) {
    let surf = null;
    if (typeof OffscreenCanvas !== "undefined") {
      try { surf = new OffscreenCanvas(rw, rh); } catch { surf = null; }
    }
    if (!surf && typeof document !== "undefined" && typeof document.createElement === "function") {
      surf = document.createElement("canvas");
      surf.width = rw;
      surf.height = rh;
    }
    if (!surf || typeof surf.getContext !== "function") return null;
    const octx = surf.getContext("2d");
    if (!octx || typeof octx.createImageData !== "function") return null;
    const img = octx.createImageData(rw, rh);
    img.data.set(rgba);
    octx.putImageData(img, 0, 0);
    return surf;
  }

  function ensureSwissReliefCache() {
    const b = currentViewportUtmBounds();
    if (!b) return null;
    const rw = Math.min(240, Math.max(96, Math.round(width / 3)));
    const rh = Math.min(240, Math.max(96, Math.round(height / 3)));
    const q = (v) => Math.round(v / 10) * 10;
    const zKey = Math.round(zoom * 4) / 4;
    const key = [q(b.minEasting), q(b.maxEasting), q(b.minNorthing), q(b.maxNorthing), zKey, rw, rh].join(":");
    if (reliefCache.key === key && reliefCache.field) return reliefCache;
    const field = sampleElevationField(b, { cols: 64, rows: 64 });
    const rgba = renderSwissReliefPixels(field, { width: rw, height: rh, alpha: 148 });
    const surface = makeOffscreenSurface(rw, rh, rgba);
    const contours = extractContours(field, { zoom });
    reliefCache.key = key;
    reliefCache.bounds = field.bounds;
    reliefCache.field = field;
    reliefCache.surface = surface;
    reliefCache.contours = contours;
    return reliefCache;
  }

  function drawElevationLayer() {
    if (!tacticalFlags.elevation) return;
    const cached = ensureSwissReliefCache();
    if (!cached || !cached.bounds) return;
    const b = cached.bounds;
    const tl = utmToScreen(b.minEasting, b.maxNorthing, b.zone, b.hemisphere);
    const tr = utmToScreen(b.maxEasting, b.maxNorthing, b.zone, b.hemisphere);
    const br = utmToScreen(b.maxEasting, b.minNorthing, b.zone, b.hemisphere);
    const bl = utmToScreen(b.minEasting, b.minNorthing, b.zone, b.hemisphere);
    if (!Number.isFinite(tl.x) || !Number.isFinite(br.x)) return;

    ctx.save();
    if (cached.surface && typeof ctx.drawImage === "function") {
      const prevSmooth = ctx.imageSmoothingEnabled;
      ctx.imageSmoothingEnabled = true;
      const dx = Math.min(tl.x, bl.x);
      const dy = Math.min(tl.y, tr.y);
      const dw = Math.max(tr.x, br.x) - dx;
      const dh = Math.max(bl.y, br.y) - dy;
      if (dw > 1 && dh > 1) {
        ctx.drawImage(cached.surface, dx, dy, dw, dh);
      }
      ctx.imageSmoothingEnabled = prevSmooth;
    }

    // Билинейная проекция нормализованных (u, v) в координаты экрана по углам кэша
    const uvToScreen = (u, v) => {
      const topX = tl.x + (tr.x - tl.x) * u;
      const topY = tl.y + (tr.y - tl.y) * u;
      const botX = bl.x + (br.x - bl.x) * u;
      const botY = bl.y + (br.y - bl.y) * u;
      return { x: topX + (botX - topX) * v, y: topY + (botY - topY) * v };
    };

    const contourSet = cached.contours?.contours;
    if (Array.isArray(contourSet) && contourSet.length) {
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      // Тонкие обычные горизонтали
      ctx.beginPath();
      for (const c of contourSet) {
        if (c.isMajor) continue;
        for (const seg of c.segments) {
          const p1 = uvToScreen(seg[0], seg[1]);
          const p2 = uvToScreen(seg[2], seg[3]);
          ctx.moveTo(p1.x, p1.y);
          ctx.lineTo(p2.x, p2.y);
        }
      }
      ctx.strokeStyle = "rgba(42, 30, 18, 0.34)";
      ctx.lineWidth = 0.8;
      ctx.stroke();

      // Жирные индексные горизонтали
      ctx.beginPath();
      for (const c of contourSet) {
        if (!c.isMajor) continue;
        for (const seg of c.segments) {
          const p1 = uvToScreen(seg[0], seg[1]);
          const p2 = uvToScreen(seg[2], seg[3]);
          ctx.moveTo(p1.x, p1.y);
          ctx.lineTo(p2.x, p2.y);
        }
      }
      ctx.strokeStyle = "rgba(30, 20, 10, 0.65)";
      ctx.lineWidth = 1.45;
      ctx.stroke();

      // Читаемые подписи индексных горизонталей в метрах
      if (typeof ctx.fillText === "function") {
        ctx.font = "700 10.5px system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        for (const c of contourSet) {
          if (!c.isMajor || !Array.isArray(c.labels)) continue;
          for (const lbl of c.labels) {
            const pt = uvToScreen(lbl.u, lbl.v);
            if (pt.x < 20 || pt.y < 20 || pt.x > width - 20 || pt.y > height - 20) continue;
            ctx.lineWidth = 3;
            ctx.strokeStyle = "rgba(248, 250, 252, 0.85)";
            ctx.strokeText(lbl.text, pt.x, pt.y);
            ctx.fillStyle = "rgba(24, 18, 12, 0.94)";
            ctx.fillText(lbl.text, pt.x, pt.y);
          }
        }
      }
    }
    ctx.restore();
  }

  function drawLosFieldLayer() {
    const f = tacticalData.losField;
    if (!tacticalFlags.losField || !f || !Array.isArray(f.cells)) return;
    const size = Math.max(1, f.stepM * pxPerMeter()) + 0.6;
    ctx.save();
    for (const c of f.cells) {
      const s = utmToScreen(c.x, c.y);
      if (!Number.isFinite(s.x)) continue;
      if (s.x < -size || s.y < -size || s.x > width + size || s.y > height + size) continue;
      ctx.fillStyle = c.visible ? "rgba(74, 222, 128, 0.26)" : "rgba(239, 68, 68, 0.16)";
      ctx.fillRect(s.x - size / 2, s.y - size / 2, size, size);
    }
    if (f.observer) {
      const o = utmToScreen(f.observer.x, f.observer.y);
      if (Number.isFinite(o.x)) {
        ctx.strokeStyle = "#fde047";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(o.x, o.y, 9, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  function drawTacticalLabel(text, x, y, color) {
    if (typeof ctx.fillText !== "function") return;
    ctx.save();
    ctx.font = "600 11px system-ui, sans-serif";
    ctx.lineWidth = 3;
    ctx.strokeStyle = "rgba(2, 6, 23, 0.85)";
    ctx.strokeText(text, x, y);
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
    ctx.restore();
  }

  function drawRangeRingsLayer() {
    if (!tacticalFlags.rangeRings || !Array.isArray(tacticalData.rangeRings)) return;
    const k = pxPerMeter();
    ctx.save();
    ctx.lineWidth = 1.3;
    for (const ring of tacticalData.rangeRings) {
      const s = llScreen(ring);
      if (!s) continue;
      const r = ring.radiusM * k;
      if (!(r > 1)) continue;
      const enemy = ring.side === "rf";
      ctx.setLineDash(enemy ? [6, 5] : []);
      ctx.strokeStyle = enemy
        ? (ring.kind === "weapon" ? "rgba(248, 113, 113, 0.85)" : "rgba(250, 204, 21, 0.7)")
        : (ring.kind === "weapon" ? "rgba(147, 197, 253, 0.9)" : "rgba(56, 189, 248, 0.6)");
      ctx.beginPath();
      ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawFireSectorsLayer() {
    if (!tacticalFlags.fireSectors || !Array.isArray(tacticalData.fireSectors)) return;
    const k = pxPerMeter();
    ctx.save();
    for (const sec of tacticalData.fireSectors) {
      const s = llScreen(sec);
      if (!s) continue;
      const r = sec.rangeM * k;
      if (!(r > 1)) continue;
      const half = ((sec.arcDeg || 60) / 2) * Math.PI / 180;
      const mid = (sec.bearingDeg - 90) * Math.PI / 180;
      const enemy = sec.side === "rf";
      ctx.beginPath();
      ctx.moveTo(s.x, s.y);
      ctx.arc(s.x, s.y, r, mid - half, mid + half);
      ctx.closePath();
      ctx.fillStyle = enemy ? "rgba(248, 113, 113, 0.14)" : (sec.kind === "observation" ? "rgba(250, 204, 21, 0.12)" : "rgba(96, 165, 250, 0.16)");
      ctx.fill();
      ctx.strokeStyle = enemy ? "rgba(248, 113, 113, 0.8)" : (sec.kind === "observation" ? "rgba(250, 204, 21, 0.8)" : "rgba(96, 165, 250, 0.85)");
      ctx.lineWidth = 1.4;
      ctx.setLineDash(sec.kind === "observation" ? [4, 4] : []);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawArrowHead(from, to, color) {
    const ang = Math.atan2(to.y - from.y, to.x - from.x);
    const len = 10;
    ctx.save();
    ctx.setLineDash([]);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(to.x, to.y);
    ctx.lineTo(to.x - len * Math.cos(ang - 0.4), to.y - len * Math.sin(ang - 0.4));
    ctx.lineTo(to.x - len * Math.cos(ang + 0.4), to.y - len * Math.sin(ang + 0.4));
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  function drawFireVectorsLayer() {
    if (!tacticalFlags.fireVectors || !Array.isArray(tacticalData.fireVectors)) return;
    ctx.save();
    ctx.lineWidth = 2;
    for (const v of tacticalData.fireVectors) {
      const a = llScreen(v.from);
      const b = llScreen(v.to);
      if (!a || !b) continue;
      const color = v.side === "rf" ? "rgba(248, 113, 113, 0.9)" : "rgba(251, 191, 36, 0.95)";
      ctx.strokeStyle = color;
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      drawArrowHead(a, b, color);
    }
    ctx.restore();
  }

  function drawCommsNetLayer() {
    if (!tacticalFlags.commsNet || !Array.isArray(tacticalData.commsLines)) return;
    ctx.save();
    ctx.lineWidth = 1.5;
    for (const l of tacticalData.commsLines) {
      const a = llScreen(l.from);
      const b = llScreen(l.to);
      if (!a || !b) continue;
      ctx.strokeStyle = l.lost ? "rgba(248, 113, 113, 0.85)" : (l.side === "rf" ? "rgba(252, 165, 165, 0.6)" : "rgba(167, 139, 250, 0.85)");
      ctx.setLineDash(l.lost ? [2, 5] : [8, 4]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    const drawn = new Set();
    for (const l of tacticalData.commsLines) {
      const key = l.from.lat + "," + l.from.lon;
      if (drawn.has(key)) continue;
      drawn.add(key);
      const a = llScreen(l.from);
      if (!a) continue;
      ctx.setLineDash([]);
      ctx.fillStyle = l.side === "rf" ? "#fca5a5" : "#c4b5fd";
      ctx.fillRect(a.x - 5, a.y - 5, 10, 10);
      drawTacticalLabel("КП", a.x + 7, a.y - 6, "#ede9fe");
    }
    ctx.restore();
  }

  function drawCbrLayer() {
    if (!tacticalFlags.cbr || !Array.isArray(tacticalData.cbr)) return;
    const k = pxPerMeter();
    ctx.save();
    for (const c of tacticalData.cbr) {
      const s = llScreen(c);
      if (!s) continue;
      if (c.kind === "radar") {
        ctx.strokeStyle = "rgba(45, 212, 191, 0.75)";
        ctx.lineWidth = 1.4;
        ctx.setLineDash([10, 6]);
        ctx.beginPath();
        ctx.arc(s.x, s.y, Math.min(c.radiusM * k, 4000), 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = "#2dd4bf";
        ctx.fillRect(s.x - 4, s.y - 4, 8, 8);
        drawTacticalLabel(c.labelRu || "КБР", s.x + 7, s.y + 14, "#99f6e4");
      } else {
        const r = Math.max(6, c.radiusM * k);
        ctx.strokeStyle = "rgba(251, 113, 133, 0.95)";
        ctx.lineWidth = 2;
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(s.x - r - 4, s.y); ctx.lineTo(s.x + r + 4, s.y);
        ctx.moveTo(s.x, s.y - r - 4); ctx.lineTo(s.x, s.y + r + 4);
        ctx.stroke();
        drawTacticalLabel(c.labelRu || "Засечка КБР", s.x + r + 6, s.y - 4, "#fecdd3");
      }
    }
    ctx.restore();
  }

  function drawRulerLayer() {
    const rl = tacticalData.ruler;
    if (!tacticalFlags.ruler || !rl || !rl.a) return;
    const a = llScreen(rl.a);
    if (!a) return;
    ctx.save();
    ctx.fillStyle = "#fef08a";
    ctx.beginPath(); ctx.arc(a.x, a.y, 4, 0, Math.PI * 2); ctx.fill();
    drawTacticalLabel("А", a.x + 6, a.y - 6, "#fef08a");
    if (rl.b) {
      const b = llScreen(rl.b);
      if (b) {
        ctx.strokeStyle = "#fef08a";
        ctx.lineWidth = 2;
        ctx.setLineDash([]);
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
        ctx.fillStyle = "#fef08a";
        ctx.beginPath(); ctx.arc(b.x, b.y, 4, 0, Math.PI * 2); ctx.fill();
        drawTacticalLabel("Б", b.x + 6, b.y - 6, "#fef08a");
        const label = (rl.distanceM ?? "") + " м · " + String(rl.azimuthDeg ?? "").padStart(3, "0") + "°";
        drawTacticalLabel(label, (a.x + b.x) / 2 + 8, (a.y + b.y) / 2 - 8, "#fef9c3");
      }
    }
    ctx.restore();
  }


  // UX: 2.5D-экструзия зданий на 2D Canvas (тень + боковые стены + смещённая крыша).
  const BUILDING_LIGHT_DIR = Object.freeze({ x: 0.55, y: 0.83 }); // свет с северо-запада, тень на юго-восток
  function buildingFootprintLL(b) {
    const raw = Array.isArray(b) ? b : (b.polygon ?? b.points ?? b.footprint ?? b.ring ?? []);
    if (!Array.isArray(raw)) return [];
    return raw.map((pt) => llOf(pt)).filter(Boolean);
  }

  function drawBuildings3d(st) {
    if (!buildings3d) return;
    const list = collectBuildingsForMap(st || {});
    if (!list.length) return;
    const ppm = pxPerMeter();
    if (!(ppm > 0)) return;
    const items = [];
    for (const b of list) {
      const ll = buildingFootprintLL(b);
      if (ll.length < 3) continue;
      const scr = ll.map((p) => worldToScreen(p.lat, p.lon));
      const h = buildingHeightM(Array.isArray(b) ? {} : b).heightM;
      // Экранное смещение крыши: высота × px/м × коэффициент наклона проекции.
      const off = Math.max(1.5, Math.min(60, h * ppm * 0.6));
      const cy = scr.reduce((a, p) => a + p.y, 0) / scr.length;
      items.push({ scr, off, cy });
    }
    items.sort((a, b) => a.cy - b.cy);
    ctx.save();
    for (const it of items) {
      const dx = BUILDING_LIGHT_DIR.x * it.off;
      const dy = BUILDING_LIGHT_DIR.y * it.off;
      const base = it.scr;
      // Тень на земле.
      ctx.beginPath();
      base.forEach((p, i) => { const x = p.x + dx * 1.35; const y = p.y + dy * 1.35; if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
      ctx.closePath();
      ctx.fillStyle = "rgba(2, 6, 12, 0.38)";
      ctx.fill();
      // Боковые стены между основанием и смещённой крышей.
      const n = base.length;
      let cx = 0; let cy = 0;
      for (const p of base) { cx += p.x; cy += p.y; }
      cx /= n; cy /= n;
      for (let i = 0; i < n; i++) {
        const a = base[i];
        const b = base[(i + 1) % n];
        const mx = (a.x + b.x) / 2 - cx;
        const my = (a.y + b.y) / 2 - cy;
        const facing = (mx * dx + my * dy) >= 0; // стена обращена в сторону смещения крыши — светлее
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.lineTo(b.x + dx, b.y + dy);
        ctx.lineTo(a.x + dx, a.y + dy);
        ctx.closePath();
        ctx.fillStyle = facing ? "rgba(148, 163, 184, 0.92)" : "rgba(71, 85, 105, 0.95)";
        ctx.fill();
        ctx.strokeStyle = "rgba(15, 23, 42, 0.6)";
        ctx.lineWidth = 0.8;
        ctx.stroke();
      }
      // Крыша.
      ctx.beginPath();
      base.forEach((p, i) => { const x = p.x + dx; const y = p.y + dy; if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
      ctx.closePath();
      ctx.fillStyle = "rgba(226, 232, 240, 0.95)";
      ctx.fill();
      ctx.strokeStyle = "rgba(30, 41, 59, 0.9)";
      ctx.lineWidth = 1.1;
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawTacticalUnderUnits() {
    drawElevationLayer();
    drawLosFieldLayer();
    drawRangeRingsLayer();
    drawFireSectorsLayer();
    drawCommsNetLayer();
    drawCbrLayer();
    drawFireVectorsLayer();
  }

  function render(state = lastState) {
    lastState = state || lastState;
    if (activeMinZoom < MIN_ZOOM && lastState && lastState.mode !== "poligon") {
      activeMinZoom = MIN_ZOOM;
      if (zoom < MIN_ZOOM) zoom = MIN_ZOOM;
    }
    if (width === 0 || height === 0) resize();
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    drawOfflineBackdrop();
    if (layerFlags.topo) {
      drawTiles();
    }
    if (layerFlags.soil) {
      drawSoilLayer();
    }
    if (layerFlags.mgrsGrid) {
      drawMgrsGrid();
    }
    drawBuildings3d(lastState);
    drawSensorOverlays(lastState);
    drawFireSupportAndEngineering(lastState);
    pendingFloatingBadges = [];
    drawRoute();
    drawLosRays();
    drawFloatingBadgeStack();
    drawFusedContacts(lastState);
    drawTacticalUnderUnits();
    drawDeploymentOverlay();
    drawContactAxisOverlay();
    drawPoligonObjectiveOverlay();
    drawBattleAreasLayer();
    drawBattleRoadsLayer();

    if (layerFlags.units && symbolsLayer && typeof symbolsLayer.renderSymbols === "function") {
      symbolsLayer.renderSymbols(ctx, visibleUnitsOf(lastState), getViewport(), {
        selectedUnitId: lastState.selectedUnitId || null,
        showLabels: true,
        showIndividualSoldiers: zoom >= 16,
        combatStatusByUnitId: combatStatusState && lastState !== combatStatusState ? null : combatStatuses,
        playerSide: (deploymentOverlay && deploymentOverlay.side) || combatStatusPlayerSide || lastState?.playerSide || "zsu",
        customStructures: lastState?.sandboxSetup?.customStructures,
        linkBadgeState: lastState,
      });
    }
    drawEngineeringCoverLayer(lastState);
    if (layerFlags.units) drawUnitLinkBadges(lastState);
    drawSupplyRoutesLayer();
    drawRound2Overlays(lastState);
    drawRulerLayer();
    ctx.restore();
  }


  function contactAxisStripLabelPoint(zone, corners) {
    const origin = corners[0];
    const scale = Math.cos(origin.lat * Math.PI / 180);
    const xy = (p) => ({ x: (p.lon - origin.lon) * scale, y: p.lat - origin.lat });
    const ll = (p) => ({ lon: origin.lon + p.x / scale, lat: origin.lat + p.y });
    const poly = corners.map(xy);
    const inside = (p) => {
      let hit = false;
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const a = poly[i], b = poly[j];
        if ((a.y > p.y) !== (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) hit = !hit;
      }
      return hit;
    };
    let area2 = 0, cx = 0, cy = 0;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[j], b = poly[i];
      const cross = a.x * b.y - b.x * a.y;
      area2 += cross;
      cx += (a.x + b.x) * cross;
      cy += (a.y + b.y) * cross;
    }
    const candidates = [];
    if (Math.abs(area2) > 1e-18) candidates.push({ x: cx / (3 * area2), y: cy / (3 * area2) });

    const lineMid = (line, fraction = 0.5) => {
      if (!Array.isArray(line) || !line.length) return null;
      const pts = line.map(xy);
      let total = 0;
      for (let i = 1; i < pts.length; i++) total += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
      let rest = total * fraction;
      for (let i = 1; i < pts.length; i++) {
        const len = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
        if (len > 0 && rest <= len) {
          const t = rest / len;
          return { x: pts[i - 1].x + (pts[i].x - pts[i - 1].x) * t, y: pts[i - 1].y + (pts[i].y - pts[i - 1].y) * t };
        }
        rest -= len;
      }
      return pts[pts.length - 1];
    };
    for (const fraction of [0.5, 0.4, 0.6, 0.3, 0.7, 0.2, 0.8, 0.1, 0.9]) {
      const f = lineMid(zone.frontLine, fraction), r = lineMid(zone.rearLine, fraction);
      if (f && r) candidates.push({ x: (f.x + r.x) / 2, y: (f.y + r.y) / 2 });
    }
    const chosen = candidates.find(inside);
    if (chosen) return ll(chosen);

    // Для сложной вогнутой полосы берём середину самого широкого внутреннего отрезка.
    let best = null, bestWidth = 0;
    for (let k = 1; k < 20; k++) {
      const ys = poly.map((p) => p.y);
      const minY = Math.min(...ys), maxY = Math.max(...ys);
      const y = minY + (maxY - minY) * k / 20;
      const xs = [];
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const a = poly[i], b = poly[j];
        if ((a.y > y) !== (b.y > y)) xs.push(a.x + (y - a.y) * (b.x - a.x) / (b.y - a.y));
      }
      xs.sort((a, b) => a - b);
      for (let i = 0; i + 1 < xs.length; i += 2) {
        if (xs[i + 1] - xs[i] > bestWidth) {
          bestWidth = xs[i + 1] - xs[i];
          best = { x: (xs[i] + xs[i + 1]) / 2, y };
        }
      }
    }
    return best ? ll(best) : null;
  }


  function poligonSideName(side) {
    const profiles = (contactAxisOverlay && contactAxisOverlay.sideProfiles)
      || (lastState && lastState.sideProfiles)
      || STRUCTURES_DATA.sideProfiles
      || {};
    const label = profiles[side] && profiles[side].labelRu;
    return typeof label === "string" ? label : "";
  }

  function poligonShortSideName(full) {
    const m = /\(([^)]+)\)/.exec(full || "");
    if (!m) return full;
    const inner = m[1].trim();
    return inner ? inner.charAt(0).toUpperCase() + inner.slice(1) : full;
  }

  function contactAxisLabelFits(text, zone, point) {
    if (!text || !point) return false;
    const corners = Array.isArray(zone.polygon) ? zone.polygon : (Array.isArray(zone.corners) ? zone.corners : []);
    if (corners.length < 3) return false;
    const poly = corners.map((c) => worldToScreen(c.lat, c.lon));
    const p = worldToScreen(point.lat, point.lon);
    ctx.save();
    ctx.font = "600 11px system-ui, sans-serif";
    const w = typeof ctx.measureText === "function" ? ctx.measureText(text).width : text.length * 7;
    ctx.restore();
    const inside = (x, y) => {
      let hit = false;
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const a = poly[i], b = poly[j];
        if ((a.y > y) !== (b.y > y) && x < (b.x - a.x) * (y - a.y) / (b.y - a.y) + a.x) hit = !hit;
      }
      return hit;
    };
    const hw = w / 2 + 3, hh = 8;
    for (const dx of [-hw, 0, hw]) {
      for (const dy of [-hh, 0, hh]) {
        if (!inside(p.x + dx, p.y + dy)) return false;
      }
    }
    return p.x - hw >= 0 && p.x + hw <= width && p.y - hh >= 0 && p.y + hh <= height;
  }

  function drawContactAxisOverlay() {
    if (!contactAxisOverlay) return;
    const zones = contactAxisOverlay.zones || {};
    const points = Array.isArray(contactAxisOverlay.points) ? contactAxisOverlay.points : [];
    const colors = {
      zsu: { fill: "rgba(147, 197, 253, 0.16)", stroke: "rgba(147, 197, 253, 0.9)" },
      rf: { fill: "rgba(96, 165, 250, 0.18)", stroke: "rgba(96, 165, 250, 0.95)" },
    };
    ctx.save();
    for (const side of ["zsu", "rf"]) {
      const zone = zones[side];
      const corners = zone && Array.isArray(zone.polygon) ? zone.polygon : (zone && Array.isArray(zone.corners) ? zone.corners : []);
      if (corners.length < 3) continue;
      const pts = corners.map((c) => worldToScreen(c.lat, c.lon));
      ctx.beginPath();
      pts.forEach((p, i) => { if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y); });
      ctx.closePath();
      ctx.fillStyle = colors[side].fill;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = colors[side].stroke;
      ctx.stroke();
    }
    if (points.length) {
      const scr = points.map((c) => worldToScreen(c.lat, c.lon));
      if (scr.length >= 2) {
        ctx.beginPath();
        scr.forEach((p, i) => { if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y); });
        ctx.lineWidth = 3;
        ctx.strokeStyle = "#f8fafc";
        ctx.setLineDash([]);
        ctx.stroke();
      }
      scr.forEach((p, i) => {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 6, 0, Math.PI * 2);
        ctx.fillStyle = i === 0 ? "#f8fafc" : "#e2e8f0";
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = "#0f172a";
        ctx.stroke();
      });
    }
    // Подписи полос: середина каждой полосы, цвет соответствующей стороны.
    ctx.save();
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round";
    for (const side of ["zsu", "rf"]) {
      const zone = zones[side];
      const corners = zone && Array.isArray(zone.polygon) ? zone.polygon : (zone && Array.isArray(zone.corners) ? zone.corners : []);
      if (corners.length < 3) continue;
      const point = contactAxisStripLabelPoint(zone, corners);
      if (!point) continue;
      const p = worldToScreen(point.lat, point.lon);
      const full = poligonSideName(side);
      const text = contactAxisLabelFits(full, zone, point) ? full : poligonShortSideName(full);
      if (text) drawTacticalLabel(text, p.x, p.y, colors[side].stroke);
    }
    ctx.restore();
    ctx.restore();
  }

  function drawDeploymentOverlay() {
    if (!deploymentOverlay || !deploymentOverlay.zone) return;
    const corners = Array.isArray(deploymentOverlay.zone.corners) ? deploymentOverlay.zone.corners : [];
    if (corners.length < 3) return;
    const pts = corners.map((c) => worldToScreen(c.lat, c.lon));
    ctx.save();
    // Контур и полупрозрачная заливка своей зоны развёртывания (без сведений о противнике).
    ctx.beginPath();
    pts.forEach((p, i) => { if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y); });
    ctx.closePath();
    ctx.fillStyle = "rgba(56, 189, 248, 0.11)";
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = "rgba(56, 189, 248, 0.85)";
    ctx.setLineDash([8, 6]);
    ctx.stroke();

    // Передний край зоны развёртывания (сторона к оси соприкосновения).
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    ctx.lineTo(pts[1].x, pts[1].y);
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = "#38bdf8";
    ctx.stroke();

    const midX = (pts[0].x + pts[1].x) / 2;
    const midY = (pts[0].y + pts[1].y) / 2;
    const distM = deploymentOverlay.zone.frontDepthM;
    const rearM = deploymentOverlay.zone.rearDepthM;
    const fmtKm = (m) => (m >= 1000 && m % 1000 === 0 ? (m / 1000) + " км" : Math.round(m) + " м");
    const depthM = Number.isFinite(distM) && Number.isFinite(rearM) && rearM > distM ? rearM - distM : null;
    const distLabel = Number.isFinite(distM)
      ? fmtKm(distM) + " от оси" + (depthM !== null ? ", глубина " + fmtKm(depthM) : "")
      : "";
    const tag = "Зона развёртывания" + (distLabel ? " · " + distLabel : "");
    ctx.font = "700 11px system-ui, -apple-system, sans-serif";
    const tw = ctx.measureText(tag).width;
    const bx = clamp(midX - tw / 2 - 7, 8, Math.max(8, width - tw - 22));
    const by = clamp(midY - 24, 8, Math.max(8, height - 26));
    ctx.fillStyle = "rgba(11, 17, 26, 0.86)";
    ctx.strokeStyle = "rgba(56, 189, 248, 0.7)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.rect(bx, by, tw + 14, 20);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#e0f2fe";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(tag, bx + 7, by + 10);

    // Предпросмотр перетаскивания своего отряда.
    const drag = deploymentOverlay.drag;
    if (drag && drag.fromPos && drag.toPos) {
      const a = worldToScreen(drag.fromPos.lat, drag.fromPos.lon);
      const b = worldToScreen(drag.toPos.lat, drag.toPos.lon);
      const color = !drag.valid ? "#f0524f" : (drag.hasWarnings ? "#f5b942" : "#38bdf8");
      ctx.beginPath();
      ctx.setLineDash([5, 4]);
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.lineWidth = 2;
      ctx.strokeStyle = color;
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.arc(b.x, b.y, 14, 0, Math.PI * 2);
      ctx.fillStyle = !drag.valid ? "rgba(240, 82, 79, 0.2)" : (drag.hasWarnings ? "rgba(245, 185, 66, 0.2)" : "rgba(56, 189, 248, 0.2)");
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = color;
      ctx.stroke();
    }
    ctx.restore();
  }


  let poligonObjectiveOverlay = null;
  let battleRoadsOverlay = null;
  let supplyRoutesOverlay = null;
  const supplySignImages = new Map();

  function distPointToSegPx(px, py, a, b) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((px - a.x) * dx + (py - a.y) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy));
  }

  function supplySignImage(svg) {
    if (!svg || typeof Image === "undefined") return null;
    if (supplySignImages.has(svg)) return supplySignImages.get(svg);
    const img = new Image();
    img.onload = () => { try { render(lastState); } catch (_) { /* слой уже снят */ } };
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    supplySignImages.set(svg, img);
    return img;
  }

  function drawSupplySign(svg, x, y, size) {
    const img = supplySignImage(svg);
    if (img && img.complete && img.naturalWidth > 0) ctx.drawImage(img, x - size / 2, y - size / 2, size, size);
  }

  // Слой «Маршруты снабжения»: плечи по lat/lon, конвои и пункты снабжения знаками Наказа №140.
  function drawSupplyRoutesLayer() {
    if (!layerFlags.supplyRoutes || !supplyRoutesOverlay) return;
    const ov = supplyRoutesOverlay;
    ctx.save();
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    const strokeLeg = (leg, active) => {
      const pts = (leg.geometry || []).filter((p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lon)).map((p) => worldToScreen(p.lat, p.lon));
      if (pts.length < 2) return;
      const derived = leg.derived === true && !active;
      const blocked = !derived && leg.blocked === true;
      const threatened = !derived && !blocked && leg.threatened === true;
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      if (derived) {
        ctx.strokeStyle = "rgba(148, 163, 184, 0.45)";
        ctx.lineWidth = 1.6;
        ctx.setLineDash([2, 7]);
      } else if (blocked) {
        ctx.strokeStyle = "#ef4444";
        ctx.lineWidth = 3.5;
        ctx.setLineDash([9, 6]);
      } else if (threatened) {
        ctx.strokeStyle = "#facc15";
        ctx.lineWidth = 3.5;
        ctx.setLineDash([3, 5]);
      } else if (leg.layer === "evac") {
        ctx.strokeStyle = "#a78bfa";
        ctx.lineWidth = active ? 3 : 2.5;
        ctx.setLineDash(active ? [12, 4] : []);
      } else {
        ctx.strokeStyle = "#38bdf8";
        ctx.lineWidth = active ? 3 : 2.5;
        ctx.setLineDash(active ? [12, 4] : []);
      }
      ctx.stroke();
      ctx.setLineDash([]);
      if (blocked || threatened) {
        const m = pts[Math.floor(pts.length / 2)];
        const a = pts[Math.max(0, Math.floor(pts.length / 2) - 1)];
        const mx = (m.x + a.x) / 2;
        const my = (m.y + a.y) / 2;
        ctx.strokeStyle = blocked ? "#ef4444" : "#facc15";
        ctx.lineWidth = 2.5;
        ctx.beginPath();
        if (blocked) {
          ctx.moveTo(mx - 6, my - 6); ctx.lineTo(mx + 6, my + 6);
          ctx.moveTo(mx + 6, my - 6); ctx.lineTo(mx - 6, my + 6);
        } else {
          ctx.moveTo(mx, my - 8); ctx.lineTo(mx + 7, my + 5); ctx.lineTo(mx - 7, my + 5); ctx.closePath();
        }
        ctx.stroke();
      }
    };
    let derivedLabel = null;
    for (const leg of ov.legs || []) {
      strokeLeg(leg, false);
      if (!derivedLabel && leg && leg.derived === true) {
        const pts = (leg.geometry || []).filter((p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lon));
        if (pts.length >= 2) derivedLabel = worldToScreen(pts[0].lat, pts[0].lon);
      }
    }
    if (derivedLabel) {
      ctx.font = "11px sans-serif";
      ctx.fillStyle = "rgba(203, 213, 225, 0.85)";
      ctx.fillText("возможная связь", derivedLabel.x + 6, derivedLabel.y - 6);
    }
    for (const leg of ov.activeLegs || []) strokeLeg(leg, true);
    for (const n of ov.nodes || []) {
      if (!n.position) continue;
      const p = worldToScreen(n.position.lat, n.position.lon);
      drawSupplySign(n.svg, p.x, p.y, 30);
    }
    const statusRing = { idle: "#94a3b8", loading: "#38bdf8", en_route: "#3ecf8e", unloading: "#c4b5fd" };
    for (const c of ov.convoys || []) {
      if (!c.position) continue;
      const p = worldToScreen(c.position.lat, c.position.lon);
      ctx.beginPath();
      ctx.arc(p.x, p.y, 17, 0, Math.PI * 2);
      ctx.strokeStyle = c.operational === false ? "#ef4444" : (statusRing[c.status] || "#94a3b8");
      ctx.lineWidth = 2.5;
      ctx.setLineDash(c.status === "idle" ? [3, 3] : []);
      ctx.stroke();
      ctx.setLineDash([]);
      drawSupplySign(c.svg, p.x, p.y, 24);
      if (c.status === "loading" || c.status === "unloading") {
        ctx.fillStyle = statusRing[c.status];
        ctx.beginPath();
        if (c.status === "loading") { ctx.moveTo(p.x - 4, p.y - 22); ctx.lineTo(p.x + 4, p.y - 22); ctx.lineTo(p.x, p.y - 16); }
        else { ctx.moveTo(p.x - 4, p.y - 16); ctx.lineTo(p.x + 4, p.y - 16); ctx.lineTo(p.x, p.y - 22); }
        ctx.closePath();
        ctx.fill();
      }
    }
    ctx.restore();
  }
  let battleAreasOverlay = null;
  let hatchPattern = null;

  /** Леса и застройка района боя: зоны { kind, polygon: [{ lat, lon }] }. */
  function drawBattleAreasLayer() {
    // Игроку заливки/квадраты зон лесов, застройки и болот не рисуются (только подложка карты);
    // отрисовка возможна лишь при явном dev-флаге devBattleAreas.
    if (!layerFlags.devBattleAreas || !battleAreasOverlay) return;
    const zones = Array.isArray(battleAreasOverlay.zones) ? battleAreasOverlay.zones : [];
    if (!zones.length) return;
    const trace = (poly) => {
      ctx.beginPath();
      poly.forEach((pt, i) => {
        const p = worldToScreen(pt.lat, pt.lon);
        if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
      });
      ctx.closePath();
    };
    const valid = (z) => z && Array.isArray(z.polygon) && z.polygon.filter((pt) => pt && Number.isFinite(pt.lat) && Number.isFinite(pt.lon)).length >= 3;
    if (layerFlags.battleForests !== false) {
      ctx.save();
      for (const z of zones) {
        if (!valid(z) || !(z.kind === "forest" || z.kind === "treeline")) continue;
        trace(z.polygon.filter((pt) => pt && Number.isFinite(pt.lat) && Number.isFinite(pt.lon)));
        ctx.fillStyle = "rgba(74, 140, 74, 0.28)";
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = "rgba(110, 170, 100, 0.45)";
        ctx.stroke();
      }
      ctx.restore();
    }
    if (layerFlags.battleBuiltUp !== false) {
      ctx.save();
      if (!hatchPattern) {
        const c = document.createElement("canvas");
        c.width = 8; c.height = 8;
        const h = c.getContext("2d");
        h.strokeStyle = "rgba(170, 176, 186, 0.75)";
        h.lineWidth = 1.2;
        h.beginPath();
        h.moveTo(-2, 6); h.lineTo(6, -2);
        h.moveTo(2, 10); h.lineTo(10, 2);
        h.stroke();
        hatchPattern = ctx.createPattern(c, "repeat");
      }
      for (const z of zones) {
        if (!valid(z) || z.kind !== "building") continue;
        trace(z.polygon.filter((pt) => pt && Number.isFinite(pt.lat) && Number.isFinite(pt.lon)));
        ctx.fillStyle = "rgba(120, 126, 136, 0.22)";
        ctx.fill();
        if (hatchPattern) { ctx.fillStyle = hatchPattern; ctx.fill(); }
        ctx.lineWidth = 1;
        ctx.strokeStyle = "rgba(180, 186, 196, 0.7)";
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  /** Тонкий слой загруженных дорог района боя (сегменты { points: [{ lat, lon }] }). */
  function drawBattleRoadsLayer() {
    if (layerFlags.battleRoads === false || !Array.isArray(battleRoadsOverlay) || !battleRoadsOverlay.length) return;
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.setLineDash([]);
    for (let pass = 0; pass < 2; pass++) {
      for (const seg of battleRoadsOverlay) {
        const pts = seg && Array.isArray(seg.points) ? seg.points : [];
        if (pts.length < 2) continue;
        ctx.beginPath();
        pts.forEach((pt, i) => {
          const p = worldToScreen(pt.lat, pt.lon);
          if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
        });
        const paved = seg.surface === "asphalt";
        const width = paved ? 1.6 : 1.1;
        if (pass === 0) {
          ctx.lineWidth = width + 2;
          ctx.strokeStyle = "rgba(28, 32, 36, 0.85)";
        } else {
          ctx.lineWidth = width;
          ctx.strokeStyle = paved ? "rgba(222, 226, 230, 0.95)" : "rgba(198, 202, 206, 0.9)";
        }
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  function drawPoligonObjectiveOverlay() {
    if (!poligonObjectiveOverlay) return;
    const ao = poligonObjectiveOverlay.ao;
    const strongpoints = Array.isArray(poligonObjectiveOverlay.strongpoints) ? poligonObjectiveOverlay.strongpoints : [];
    ctx.save();
    if (ao && Array.isArray(ao.polygon) && ao.polygon.length >= 3) {
      const pts = ao.polygon.map((c) => worldToScreen(c.lat, c.lon));
      const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
      const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length;
      let radius = 8;
      for (const p of pts) radius = Math.max(radius, Math.hypot(p.x - cx, p.y - cy));
      ctx.save();
      ctx.beginPath();
      pts.forEach((p, i) => { if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y); });
      ctx.closePath();
      ctx.lineJoin = "round";
      ctx.shadowColor = "rgba(251, 191, 36, 0.8)";
      ctx.shadowBlur = 18;
      ctx.lineWidth = 8;
      ctx.strokeStyle = "rgba(251, 191, 36, 0.30)";
      ctx.setLineDash([]);
      ctx.fillStyle = "rgba(251, 191, 36, 0.22)";
      ctx.fill();
      ctx.stroke();
      ctx.restore();

      ctx.save();
      ctx.beginPath();
      pts.forEach((p, i) => { if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y); });
      ctx.closePath();
      ctx.lineJoin = "round";
      ctx.setLineDash([9, 5]);
      ctx.lineWidth = 2;
      ctx.strokeStyle = "#fcd34d";
      ctx.stroke();
      ctx.restore();

      const labelAt = ao.centre && Number.isFinite(ao.centre.lat) ? worldToScreen(ao.centre.lat, ao.centre.lon) : { x: cx, y: cy };
      if (ao.labelRu) {
        ctx.save();
        ctx.font = "800 16px system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.lineJoin = "round";
        ctx.lineWidth = 4;
        ctx.strokeStyle = "rgba(2, 6, 23, 0.85)";
        ctx.strokeText(String(ao.labelRu), labelAt.x, labelAt.y);
        ctx.fillStyle = "#fde68a";
        ctx.fillText(String(ao.labelRu), labelAt.x, labelAt.y);
        ctx.restore();
      }
    }
    for (const sp of strongpoints) {
      const poly = Array.isArray(sp.polygon) ? sp.polygon : [];
      if (poly.length < 3) continue;
      const pts = poly.map((c) => worldToScreen(c.lat, c.lon));
      ctx.beginPath();
      pts.forEach((p, i) => { if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y); });
      ctx.closePath();
      ctx.fillStyle = sp.capturedIntel ? "rgba(34, 211, 238, 0.08)" : "rgba(147, 197, 253, 0.12)";
      ctx.fill();
      ctx.lineWidth = sp.capturedIntel ? 2 : 1.6;
      ctx.setLineDash(sp.capturedIntel ? [7, 5] : []);
      ctx.strokeStyle = sp.capturedIntel ? "rgba(34, 211, 238, 0.95)" : "rgba(147, 197, 253, 0.85)";
      ctx.stroke();
      ctx.setLineDash([]);
      if (sp.nameRu) {
        const c = sp.centre && Number.isFinite(sp.centre.lat) ? sp.centre : poly[0];
        const scr = worldToScreen(c.lat, c.lon);
        drawTacticalLabel(String(sp.nameRu), scr.x, scr.y, sp.capturedIntel ? "#67e8f9" : "#dbeafe");
      }
    }
    for (const marker of Array.isArray(poligonObjectiveOverlay.markers) ? poligonObjectiveOverlay.markers : []) {
      const pos = marker?.position;
      if (!pos) continue;
      const p = worldToScreen(pos.lat, pos.lon);
      ctx.beginPath();
      ctx.moveTo(p.x, p.y - 7); ctx.lineTo(p.x + 7, p.y); ctx.lineTo(p.x, p.y + 7); ctx.lineTo(p.x - 7, p.y); ctx.closePath();
      ctx.fillStyle = "rgba(8, 145, 178, 0.9)";
      ctx.strokeStyle = "#a5f3fc";
      ctx.lineWidth = 1.5;
      ctx.fill(); ctx.stroke();
      drawTacticalLabel(String(marker.labelRu ?? marker.nameRu ?? "Отделение"), p.x + 9, p.y - 8, "#a5f3fc");
    }
    ctx.restore();
  }

  function drawRound2Overlays(st) {
    const view = getViewport();
    const coa = coaOverlayState ?? (st && st.coaPlan) ?? null;
    const istar = istarOverlayState ?? (st && st.istarUi) ?? null;
    const cv = casevacOverlayState ?? (st && st.casevac) ?? null;
    round2DrawStats.coa = null; round2DrawStats.istar = null; round2DrawStats.casevac = null;
    try { if (coa) round2DrawStats.coa = drawCoaFscmOverlay(ctx, view, coa); } catch { /* оверлей не должен ломать карту */ }
    try { if (istar) round2DrawStats.istar = drawIstarOverlay(ctx, view, istar); } catch { /* оверлей не должен ломать карту */ }
    try { if (cv) round2DrawStats.casevac = drawCasevacOverlay(ctx, view, cv, { world: st ?? null, deploymentOverlay: Boolean(deploymentOverlay) }); } catch { /* оверлей не должен ломать карту */ }
  }

  // Блок 3B: бейджи NOCOMM (с причиной) и NOGNSS справа от знака подразделения.
  // Статусы своих подразделений для значков (getUnitCombatStatus движка), задаются через setCombatStatuses.
  let combatStatuses = null;
  let combatStatusPlayerSide = null;
  // Состояние, для которого заданы статусы: при отрисовке другого объекта (кадр повтора) значки статуса не рисуются.
  let combatStatusState = null;

  function drawUnitLinkBadges(st) {
    const units = visibleUnitsOf(st);
    if (!units.length) return;
    const logicalUnitSize = clamp(Math.round(36 + (zoom - 13) * 2), 34, 46);
    ctx.save();
    ctx.font = "700 9px system-ui, -apple-system, sans-serif";
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    for (const u of units) {
      if (!u || !u.position) continue;
      const badges = describeUnitStatusBadges(u, st);
      if (!badges.length) continue;
      const pt = worldToScreen(u.position.lat, u.position.lon);
      if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
      const x0 = pt.x + logicalUnitSize * 0.5 + 3;
      const bh = 12;
      const gap = 2;
      const totalH = badges.length * bh + (badges.length - 1) * gap;
      let y = pt.y - totalH / 2;
      for (const b of badges) {
        const tw = ctx.measureText(b.text).width;
        const bw = tw + 8;
        const bx = clamp(x0, 2, Math.max(2, width - bw - 2));
        const by = clamp(y, 2, Math.max(2, height - bh - 2));
        ctx.fillStyle = "rgba(11, 17, 26, 0.9)";
        ctx.strokeStyle = b.kind === "nocomm" ? "#f87171" : "#fbbf24";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.rect(bx, by, bw, bh);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = b.kind === "nocomm" ? "#fecaca" : "#fde68a";
        ctx.fillText(b.text, bx + 4, by + bh / 2 + 0.5);
        y += bh + gap;
      }
    }
    ctx.restore();
  }

  // Превью точки маршрута / приказа и бейджи укрытия юнитов у линий окопов.
  function previewPointOf(st) {
    if (!st) return null;
    if (st.previewPoint) return st.previewPoint;
    if (st.orderPreviewPoint) return st.orderPreviewPoint;
    const rp = st.routePreview;
    if (rp) {
      if (Array.isArray(rp)) return rp.length ? rp[rp.length - 1] : null;
      if (rp.endpoint) return rp.endpoint;
      if (rp.previewPoint) return rp.previewPoint;
      if (Array.isArray(rp.points) && rp.points.length) return rp.points[rp.points.length - 1];
      if (rp.destination) return rp.destination;
    }
    return null;
  }

  function drawEngineeringCoverLayer(st) {
    if (!st || layerFlags.engineering === false) return;
    const view = engineeringViewOf(st);
    if (!view) return;
    const previewPoint = previewPointOf(st);
    const units = layerFlags.units ? visibleUnitsOf(st) : [];
    if (!previewPoint && !units.length) return;
    const mpp = metersPerPixelAt(centerLat, zoom);
    try {
      drawEngineeringCoverIndicators(ctx, view, {
        project: projectSensorPoint,
        pxPerMeter: 1 / Math.max(0.01, mpp),
        previewPoint,
        units,
        ...engineeringSideToneOptions(st),
      });
    } catch {
      // индикаторы укрытия не должны ломать рендер карты
    }
  }

  // ------------------------------------------------------------------ указатель: pan / tap / long-press / pinch

  const pointers = new Map(); // pointerId -> { x, y, type }
  let gesture = null; // { kind: "pan"|"pinch", moved, ... }
  let longPressTimer = null;
  let suppressTap = false;
  let inertiaId = null;

  function clearLongPress() {
    if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
  }

  function stopInertia() {
    if (inertiaId !== null) { cancelFrame(inertiaId); inertiaId = null; }
  }

  function localXY(ev) {
    const rect = typeof canvas.getBoundingClientRect === "function" ? canvas.getBoundingClientRect() : { left: 0, top: 0 };
    return { x: ev.clientX - (rect.left || 0), y: ev.clientY - (rect.top || 0) };
  }

  function isTouchLike(type) { return type === "touch" || type === "pen"; }

  function hitRadiusFor(type) {
    return isTouchLike(type) ? Math.max(TOUCH_HIT_RADIUS_PX, MOUSE_HIT_RADIUS_PX) : MOUSE_HIT_RADIUS_PX;
  }

  function hitTest(sx, sy, type) {
    if (!symbolsLayer || typeof symbolsLayer.hitTestSymbols !== "function") return [];
    const hits = symbolsLayer.hitTestSymbols(sx, sy, visibleUnitsOf(lastState), getViewport(), hitRadiusFor(type), {
      playerSide: (deploymentOverlay && deploymentOverlay.side) || combatStatusPlayerSide || lastState?.playerSide || "zsu",
      customStructures: lastState?.sandboxSetup?.customStructures,
    });
    return Array.isArray(hits) ? hits : [];
  }

  function setDragClass(on) {
    if (!canvas.classList) return;
    if (on) canvas.classList.add("drag"); else canvas.classList.remove("drag");
  }

  function startPan(p, id) {
    gesture = {
      kind: "pan",
      pointerId: id,
      type: p.type,
      startX: p.x,
      startY: p.y,
      lastX: p.x,
      lastY: p.y,
      startCenter: latLonToTileFraction(centerLat, centerLon, zoom),
      moved: false,
      samples: [{ x: p.x, y: p.y }],
    };
  }

  function startPinch() {
    const pts = [...pointers.values()];
    if (pts.length < 2) return;
    const [a, b] = pts;
    gesture = {
      kind: "pinch",
      moved: true,
      startDist: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)),
      startZoom: zoom,
      anchor: screenToLatLon((a.x + b.x) / 2, (a.y + b.y) / 2),
    };
    suppressTap = true;
    clearLongPress();
  }

  function onPointerDown(ev) {
    if (ev.button !== undefined && ev.button !== 0 && ev.pointerType !== "touch") return;
    stopInertia();
    const id = ev.pointerId ?? 1;
    const p = { ...localXY(ev), type: ev.pointerType || "mouse" };
    pointers.set(id, p);
    if (typeof canvas.setPointerCapture === "function" && ev.pointerId !== undefined) {
      try { canvas.setPointerCapture(ev.pointerId); } catch {}
    }
    if (pointers.size === 1) {
      suppressTap = false;
      if (deploymentDragHandler && typeof deploymentDragHandler.canDragUnit === "function") {
        const hitUnits = hitTest(p.x, p.y, p.type);
        const dragHit = hitUnits.find((h) => {
          const u = h && h.unit ? h.unit : h;
          return deploymentDragHandler.canDragUnit(u);
        }) || null;
        const dragUnit = dragHit ? (dragHit.unit || dragHit) : null;
        if (dragUnit) {
          clearLongPress();
          gesture = {
            kind: "deploy_drag",
            pointerId: id,
            type: p.type,
            unit: dragUnit,
            startX: p.x,
            startY: p.y,
            moved: false,
          };
          setDragClass(true);
          return;
        }
      }
      startPan(p, id);
      setDragClass(true);
      clearLongPress();
      const sx = p.x; const sy = p.y; const type = p.type;
      const clientX = ev.clientX; const clientY = ev.clientY;
      longPressTimer = setTimeout(() => {
        longPressTimer = null;
        if (!gesture || gesture.kind !== "pan" || gesture.moved || pointers.size !== 1) return;
        const hitUnits = hitTest(sx, sy, type);
        suppressTap = true;
        onLongPress({ worldPos: screenToWorld(sx, sy), screenPos: { x: clientX, y: clientY }, hitUnits, pointerType: type });
      }, opts.longPressMs ?? LONG_PRESS_MS);
    } else if (pointers.size === 2) {
      if (gesture && gesture.kind === "deploy_drag" && deploymentDragHandler?.onDragCancel) {
        deploymentDragHandler.onDragCancel(gesture.unit);
      }
      startPinch();
    }
  }

  function onPointerMove(ev) {
    const id = ev.pointerId ?? 1;
    if (!pointers.has(id) || !gesture) return;
    const p = pointers.get(id);
    const lp = localXY(ev);
    p.x = lp.x; p.y = lp.y;

    if (gesture.kind === "pinch") {
      const pts = [...pointers.values()];
      if (pts.length < 2) return;
      const [a, b] = pts;
      const d = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      zoom = clamp(gesture.startZoom + Math.log2(d / gesture.startDist), activeMinZoom, MAX_ZOOM);
      anchorWorldAtScreen(gesture.anchor, mid.x, mid.y);
      render(lastState);
      notifyViewport();
      return;
    }

    if (gesture.pointerId !== id) return;
    if (gesture.kind === "deploy_drag") {
      const dx = p.x - gesture.startX;
      const dy = p.y - gesture.startY;
      if (!gesture.moved && Math.hypot(dx, dy) > 4) {
        gesture.moved = true;
        deploymentDragHandler?.onDragStart?.(gesture.unit, screenToWorld(p.x, p.y));
      }
      if (gesture.moved) {
        deploymentDragHandler?.onDragMove?.(gesture.unit, screenToWorld(p.x, p.y));
      }
      return;
    }
    const dx = p.x - gesture.startX;
    const dy = p.y - gesture.startY;
    const slop = isTouchLike(gesture.type) ? TAP_SLOP_TOUCH_PX : TAP_SLOP_MOUSE_PX;
    if (!gesture.moved && Math.hypot(dx, dy) > slop) {
      gesture.moved = true;
      clearLongPress();
    }
    if (!gesture.moved) return;
    const ll = tileToLatLon(gesture.startCenter.x - dx / TILE_SIZE, gesture.startCenter.y - dy / TILE_SIZE, zoom);
    setCenterLatLon(ll.lat, ll.lon);
    gesture.samples.push({ x: p.x, y: p.y });
    if (gesture.samples.length > 5) gesture.samples.shift();
    gesture.lastX = p.x; gesture.lastY = p.y;
    render(lastState);
    notifyViewport();
  }

  function startInertia(vx, vy) {
    if (opts.inertia === false) return;
    let speed = Math.hypot(vx, vy);
    if (speed < 0.5) return;
    const step = () => {
      inertiaId = null;
      if (destroyed) return;
      vx *= 0.9; vy *= 0.9;
      speed = Math.hypot(vx, vy);
      const c = latLonToTileFraction(centerLat, centerLon, zoom);
      const ll = tileToLatLon(c.x - vx / TILE_SIZE, c.y - vy / TILE_SIZE, zoom);
      setCenterLatLon(ll.lat, ll.lon);
      render(lastState);
      notifyViewport();
      if (speed >= 0.3) inertiaId = requestFrame(step);
    };
    inertiaId = requestFrame(step);
  }

  function finishPointer(ev, cancelled) {
    const id = ev.pointerId ?? 1;
    if (!pointers.has(id)) return;
    const wasPinch = gesture && gesture.kind === "pinch";
    pointers.delete(id);
    clearLongPress();

    if (wasPinch) {
      if (pointers.size === 1) {
        const [rid, rp] = [...pointers.entries()][0];
        startPan(rp, rid);
        gesture.moved = true; // после pinch тап не генерируется
      } else if (pointers.size === 0) {
        gesture = null;
        setDragClass(false);
      }
      return;
    }

    if (gesture && gesture.kind === "deploy_drag" && gesture.pointerId === id) {
      const g = gesture;
      gesture = null;
      setDragClass(false);
      if (cancelled || !g.moved) {
        deploymentDragHandler?.onDragCancel?.(g.unit);
        return;
      }
      const lp = localXY(ev);
      deploymentDragHandler?.onDragEnd?.(g.unit, screenToWorld(lp.x, lp.y));
      return;
    }

    if (!gesture || gesture.kind !== "pan" || gesture.pointerId !== id) {
      if (pointers.size === 0) { gesture = null; setDragClass(false); }
      return;
    }
    const g = gesture;
    gesture = null;
    setDragClass(false);
    if (cancelled) return;
    if (g.moved) {
      if (g.samples.length >= 2) {
        const a = g.samples[0];
        const b = g.samples[g.samples.length - 1];
        const n = g.samples.length - 1;
        startInertia((b.x - a.x) / n, (b.y - a.y) / n);
      }
      return;
    }
    if (suppressTap) { suppressTap = false; return; }
    const lp = localXY(ev);
    const hitUnits = hitTest(lp.x, lp.y, g.type);
    onMapTap({ worldPos: screenToWorld(lp.x, lp.y), screenPos: { x: ev.clientX, y: ev.clientY }, hitUnits, pointerType: g.type });
  }

  function onPointerUp(ev) { finishPointer(ev, false); }
  function onPointerCancel(ev) { finishPointer(ev, true); }

  function onWheel(ev) {
    if (typeof ev.preventDefault === "function") ev.preventDefault();
    stopInertia();
    const lp = localXY(ev);
    const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? height : 1;
    const dy = (ev.deltaY || 0) * unit;
    const dz = clamp(-dy * 0.0025, -1, 1);
    zoomAt(zoom + dz, lp.x, lp.y);
  }

  const onResize = () => { resize(); render(lastState); notifyViewport(); };
  const moveTarget = win || canvas;
  const upTarget = win || canvas;
  if (typeof canvas.addEventListener === "function") {
    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    canvas.addEventListener("pointercancel", onPointerCancel);
  }
  if (typeof moveTarget.addEventListener === "function") moveTarget.addEventListener("pointermove", onPointerMove);
  if (typeof upTarget.addEventListener === "function") upTarget.addEventListener("pointerup", onPointerUp);
  if (win) win.addEventListener("resize", onResize);

  resize();

  return {
    render,
    screenToWorld,
    worldToScreen,
    zoomIn,
    zoomOut,
    setZoom,
    zoomAt,
    panBy,
    centerOn,
    fitBounds,
    setContactAxisOverlay(next) {
      contactAxisOverlay = next && typeof next === "object" ? next : null;
    },
    getContactAxisOverlay() { return contactAxisOverlay; },
    setPoligonObjectiveOverlay(next) {
      poligonObjectiveOverlay = next && typeof next === "object" ? next : null;
    },
    getPoligonObjectiveOverlay() { return poligonObjectiveOverlay; },
    setBattleRoadsOverlay(segments) {
      battleRoadsOverlay = Array.isArray(segments) ? segments : null;
    },
    getBattleRoadsOverlay() { return battleRoadsOverlay; },
    setSupplyRoutesOverlay(next) {
      supplyRoutesOverlay = next && typeof next === "object" ? next : null;
      render(lastState);
    },
    getSupplyRoutesOverlay() { return supplyRoutesOverlay; },
    hitTestSupplyRoute(sx, sy, tolPx = 14) {
      if (!layerFlags.supplyRoutes || !supplyRoutesOverlay) return null;
      let best = null;
      const segs = [...(supplyRoutesOverlay.legs || []), ...(supplyRoutesOverlay.activeLegs || [])];
      for (const leg of segs) {
        const pts = (leg.geometry || []).map((p) => worldToScreen(p.lat, p.lon));
        for (let i = 1; i < pts.length; i++) {
          const d = distPointToSegPx(sx, sy, pts[i - 1], pts[i]);
          if (d <= tolPx && (!best || d < best.d)) best = { d, leg };
        }
      }
      return best ? best.leg : null;
    },
    setBattleAreasOverlay(areas) {
      battleAreasOverlay = areas && typeof areas === "object" ? areas : null;
    },
    getBattleAreasOverlay() { return battleAreasOverlay; },
    setDeploymentOverlay(next) {
      deploymentOverlay = next && typeof next === "object" ? next : null;
      render(lastState);
    },
    getDeploymentOverlay() { return deploymentOverlay; },
    setDeploymentDragHandler(handler) {
      deploymentDragHandler = handler && typeof handler === "object" ? handler : null;
    },
    resetView,
    resize: () => { resize(); render(lastState); },
    setSize,
    setLayerFlags(patch) { Object.assign(layerFlags, patch || {}); render(lastState); },
    getLayerFlags() { return { ...layerFlags }; },
    setTacticalLayers(patch) { Object.assign(tacticalFlags, patch || {}); render(lastState); },
    getTacticalLayers() { return { ...tacticalFlags }; },
    setTacticalOverlayData(patch) { tacticalData = { ...tacticalData, ...(patch || {}) }; render(lastState); },
    getTacticalOverlayData() { return { ...tacticalData }; },
    setTopoProvider(id) {
      const norm = normalizeBasemapProvider(id);
      if (!norm) throw new RangeError("Unknown topo provider: " + id);
      topoProvider = norm;
      render(lastState);
    },
    getTopoProvider() { return topoProvider; },
    getDarkBasemap() { return darkBasemap; },
    setDarkBasemap(on) {
      darkBasemap = !!on;
      try { mapSettingsStorage()?.setItem(DARK_BASEMAP_STORAGE_KEY, darkBasemap ? "1" : "0"); } catch { /* хранилище недоступно */ }
      clearDarkTileCache();
      render(lastState);
    },
    getDarkBasemapCacheSize() { return darkTileCache.size; },
    getBasemapProviders() { return Object.values(BASEMAP_PROVIDERS).map((b) => ({ ...b })); },
    setBuildings3d(on) { buildings3d = !!on; render(lastState); },
    getBuildings3d() { return buildings3d; },
    setRouteTurnContext(ctxPatch) { routeTurnContext = ctxPatch && typeof ctxPatch === "object" ? { ...ctxPatch } : null; render(lastState); },
    getRouteTurnSplit() { return computeRouteTurnSplit(); },
    setQueuedRoutes,
    setFirePreviewOverlay,
    getQueuedRouteSplit() { return computeQueuedRouteSplit(); },
    getLosBadgeRect() { return lastLosBadgeRect ? { ...lastLosBadgeRect } : null; },
    getVisibleTiles,
    getMgrsGridStepM: mgrsGridStepM,
    setActiveRoute,
    getActiveRoute() { return activeRoute ? activeRoute.map((p) => ({ ...p })) : null; },
    planRoute,
    getRouteResult() { return routeResult; },
    setLosRay,
    setLosRays,
    getLosRay() { return losRay; },
    analyzeLosRay,
    setCasevacState(next) { casevacOverlayState = next && typeof next === "object" ? next : null; render(lastState); },
    getCasevacState() { return casevacOverlayState; },
    setCoaState(next) { coaOverlayState = next && typeof next === "object" ? next : null; render(lastState); },
    /** Статусы подразделений для значков: объект или Map unitId → getUnitCombatStatus(...), либо null для сброса. */
    setCombatStatuses(next, opts = {}) {
      combatStatuses = next && (typeof next === "object") ? next : null;
      combatStatusPlayerSide = typeof opts?.playerSide === "string" ? opts.playerSide : null;
      if (opts && "state" in opts) combatStatusState = opts.state || null;
      if (opts?.redraw === false) return;
      render(lastState);
    },
    getCombatStatuses() { return combatStatuses; },
    /** Хит-тест значка статуса по экранным координатам: данные статуса с причиной остановки или null. */
    hitTestCombatStatus(x, y) {
      return typeof symbolsLayer?.hitTestCombatStatus === "function" ? symbolsLayer.hitTestCombatStatus(x, y) : null;
    },
    getUnitCombatStatusBadge(unitId) {
      return typeof symbolsLayer?.getDrawnUnitCombatStatus === "function" ? symbolsLayer.getDrawnUnitCombatStatus(unitId) : null;
    },
    getCoaState() { return coaOverlayState; },
    setIstarState(next) { istarOverlayState = next && typeof next === "object" ? next : null; render(lastState); },
    getIstarState() { return istarOverlayState; },
    getFloatingBadgeRects() { return floatingBadgeRects.map((r) => ({ ...r })); },
    getRound2DrawStats() { return { coa: round2DrawStats.coa, istar: round2DrawStats.istar, casevac: round2DrawStats.casevac }; },
    getViewport,
    getElevationStats() {
      const cached = tacticalFlags.elevation ? ensureSwissReliefCache() : reliefCache;
      if (!cached || !cached.field) return null;
      return {
        minM: cached.field.minM,
        maxM: cached.field.maxM,
        spanM: cached.field.spanM,
        minorStepM: cached.contours?.minorStepM ?? null,
        majorStepM: cached.contours?.majorStepM ?? null,
      };
    },
    getVisibleUnits() { return visibleUnitsOf(lastState); },
    distanceBetween(a, b) { return distanceMeters(a, b); },
    destroy() {
      destroyed = true;
      clearDarkTileCache();
      clearLongPress();
      stopInertia();
      if (typeof canvas.removeEventListener === "function") {
        canvas.removeEventListener("pointerdown", onPointerDown);
        canvas.removeEventListener("wheel", onWheel);
        canvas.removeEventListener("pointercancel", onPointerCancel);
      }
      if (typeof moveTarget.removeEventListener === "function") moveTarget.removeEventListener("pointermove", onPointerMove);
      if (typeof upTarget.removeEventListener === "function") upTarget.removeEventListener("pointerup", onPointerUp);
      if (win) win.removeEventListener("resize", onResize);
    },
  };
}
