// Честное планирование маршрутов по минимальному времени движения (foot / wheeled / tracked).
import SOIL_WETNESS_DATA from "../data/soil_trafficability_params.json" with { type: "json" };
// Иерархический дорожный граф (точные полилинии дорог) + внедорожная решётка с коннекторами.
// Учитывает класс и покрытие дорог, проходимость грунта, погодную распутицу/грязь,
// земной покров (лес, застройка, болото) и уклон рельефа.
// Детерминированно, без Math.random, без DOM, без хранения онлайн-данных.

import { readFileSync } from "node:fs";
import { withHemisphere, resolveHemisphere, toUtm, latLonToUtm, utmToLatLon, describePosition } from "./mgrs.js";
import { createPhysicalEntity, computeMaxSpeedMps } from "./physics_model.js";
import { effectiveVehicleMass } from "./physical_los.js";
import { reliefGridSampler } from "./pathfinding_relief_grid.js";
import { SOIL_DATA } from "./theater_soil_map.js";
import {
  WATER_LIMITS,
  CROSSING_TYPE_LABELS_RU,
  getWaterCrossingLimits,
  isWaterFordableForMover,
  isCrossingImpassable,
  registerCrossing,
  removeCrossing,
  listCrossings,
  resolvePlannerCrossingView,
  applyKnownCrossingView,
  knownViewBlocksRoadCrossing,
  pointToUtmSafe,
  getAmphibiousProfile,
  isWaterSwimmableForProfile,
} from "./battle_terrain_water.js";
export { registerCrossing, removeCrossing, listCrossings, getAmphibiousProfile, isWaterSwimmableForProfile };
export { findFirstImpassableCrossing, resolvePlannerCrossingView } from "./battle_terrain_water.js";

const PROFILES = JSON.parse(readFileSync(new URL("../data/physical_profiles.json", import.meta.url), "utf8"));
const SOIL_WETNESS = SOIL_WETNESS_DATA;
const PF = PROFILES.pathfinding ?? {};

const EPS = 1e-7;
const DEG = Math.PI / 180;
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const r1 = (v) => Math.round(v * 10) / 10;
const r2 = (v) => Math.round(v * 100) / 100;

export const DEFAULT_TURN_DURATION_MIN = 10;

// ------------------------------------------------------------------ режимы маршрута

export const ROUTE_MODES = Object.freeze({
  fastest: Object.freeze({
    id: "fastest",
    labelUk: "Найшвидший",
    label: "Быстрейший",
    descriptionRu: "Минимальное время движения по дорогам и местности с учётом грунта, погоды, покрова и уклона.",
  }),
  roads_only: Object.freeze({
    id: "roads_only",
    labelUk: "Тільки дорогами",
    label: "Только по дорогам",
    descriptionRu: "Движение только по дорогам (внедорожные подходы лишь в начале и в конце маршрута).",
  }),
  cross_country: Object.freeze({
    id: "cross_country",
    labelUk: "Пересіченою місцевістю",
    label: "По пересечённой местности",
    descriptionRu: "Предпочтение бездорожью; дороги штрафуются.",
  }),
  manual: Object.freeze({
    id: "manual",
    labelUk: "Вручну",
    label: "Вручную",
    descriptionRu: "По точкам игрока; каждый участок строится выбранным подрежимом или по прямой.",
  }),
  straight: Object.freeze({
    id: "straight",
    labelUk: "Навпростець",
    label: "Напрямую",
    descriptionRu: "Прямой участок ручного маршрута между двумя точками без обхода.",
    legOnly: true,
  }),
});

/** Режимы участков ручного маршрута. */
export const ROUTE_LEG_MODES = Object.freeze({
  fastest: ROUTE_MODES.fastest,
  roads_only: ROUTE_MODES.roads_only,
  cross_country: ROUTE_MODES.cross_country,
  straight: ROUTE_MODES.straight,
});

function isTopLevelRouteMode(k) {
  return Object.prototype.hasOwnProperty.call(ROUTE_MODES, k) && !ROUTE_MODES[k].legOnly;
}

export const ROUTE_MODE_IDS = Object.freeze(["fastest", "roads_only", "cross_country", "manual"]);

export const ROUTE_MODE_ALIASES = Object.freeze({
  // Русские подписи
  "быстрейший": "fastest",
  "только по дорогам": "roads_only",
  "по пересечённой местности": "cross_country",
  "по пересеченной местности": "cross_country",
  "вручную": "manual",
  // Украинские подписи
  "найшвидший": "fastest",
  "тільки дорогами": "roads_only",
  "пересіченою місцевістю": "cross_country",
  "вручну": "manual",
  // Короткие псевдонимы
  fast: "fastest",
  roads: "roads_only",
  road_only: "roads_only",
  offroad: "cross_country",
  off_road: "cross_country",
  waypoints: "manual",
});

export function isKnownRouteMode(value) {
  if (typeof value !== "string") return false;
  const k = value.trim().toLowerCase();
  if (!k) return false;
  return isTopLevelRouteMode(k)
    || Object.prototype.hasOwnProperty.call(ROUTE_MODE_ALIASES, k);
}

export function normalizeRouteMode(mode) {
  if (!mode) return "fastest";
  const k = String(mode).trim().toLowerCase();
  if (isTopLevelRouteMode(k)) return k;
  if (Object.prototype.hasOwnProperty.call(ROUTE_MODE_ALIASES, k)) return ROUTE_MODE_ALIASES[k];
  return "fastest";
}

// ------------------------------------------------------------------ стили и подписи сегментов

export const ROUTE_SURFACE_STYLES = Object.freeze({
  asphalt: Object.freeze({ kind: "road", dashed: false, lineDash: Object.freeze([]), color: "#38bdf8", lineWidth: 3.2 }),
  gravel: Object.freeze({ kind: "road", dashed: false, lineDash: Object.freeze([]), color: "#fde68a", lineWidth: 3.0 }),
  dirt_road: Object.freeze({ kind: "road", dashed: false, lineDash: Object.freeze([]), color: "#f0abfc", lineWidth: 2.8 }),
  open_field: Object.freeze({ kind: "cross_country", dashed: true, lineDash: Object.freeze([8, 5]), color: "#a3e635", lineWidth: 2.6 }),
  forest: Object.freeze({ kind: "cross_country", dashed: true, lineDash: Object.freeze([8, 5]), color: "#22c55e", lineWidth: 2.6 }),
  urban_light: Object.freeze({ kind: "cross_country", dashed: true, lineDash: Object.freeze([8, 5]), color: "#94a3b8", lineWidth: 2.6 }),
  wetland: Object.freeze({ kind: "cross_country", dashed: true, lineDash: Object.freeze([8, 5]), color: "#14b8a6", lineWidth: 2.6 }),
});

export const SURFACE_BREAKDOWN_LABELS_RU = Object.freeze({
  asphalt: "асфальт",
  gravel: "гравий",
  dirt_road: "грунтовка",
  open_field: "поле",
  forest: "лес",
  urban_light: "застройка",
  wetland: "болото",
});

const SURFACE_ORDER = Object.freeze(["asphalt", "gravel", "dirt_road", "open_field", "forest", "urban_light", "wetland"]);

export function normalizeRoadSurface(raw) {
  if (!raw) return "dirt_road";
  const k = String(raw).trim().toLowerCase();
  if (k === "asphalt" || k === "paved" || k === "concrete" || k === "highway" || k === "bridge" || k === "road") return "asphalt";
  if (k === "gravel" || k === "firm" || k === "compacted" || k === "fine_gravel" || k === "pebblestone" || k === "cobblestone") return "gravel";
  return "dirt_road";
}

export function normalizeOffroadSurface(raw) {
  if (!raw) return "open_field";
  const k = String(raw).trim().toLowerCase();
  if (k === "wetland" || k === "swamp" || k === "marsh" || k === "bog") return "wetland";
  if (k === "forest" || k === "wood" || k === "treeline") return "forest";
  if (k === "urban_light" || k === "urban" || k === "building" || k === "builtup") return "urban_light";
  return "open_field";
}

export function styleForSegment(kind, surface) {
  const key = kind === "road" ? normalizeRoadSurface(surface) : normalizeOffroadSurface(surface);
  const base = ROUTE_SURFACE_STYLES[key] ?? (kind === "road" ? ROUTE_SURFACE_STYLES.dirt_road : ROUTE_SURFACE_STYLES.open_field);
  return {
    kind: base.kind,
    dashed: base.dashed,
    lineDash: [...base.lineDash],
    color: base.color,
    lineWidth: base.lineWidth,
  };
}

// ------------------------------------------------------------------ состояние грунта, погода, скорости

const GROUND_MULTIPLIERS = Object.freeze({
  offroad: Object.freeze({
    vehicle: Object.freeze({ dry: 1, wet: 0.6, frozen: 1, mud: 0.4 }),
    infantry: Object.freeze({ dry: 1, wet: 0.9, frozen: 1, mud: 0.75 }),
  }),
  road: Object.freeze({
    vehicle: Object.freeze({
      paved: Object.freeze({ dry: 1, wet: 1, frozen: 1, mud: 1 }),
      firm: Object.freeze({ dry: 0.9, wet: 0.6, frozen: 0.9, mud: 0.5 }),
      dirt: Object.freeze({ dry: 0.8, wet: 0.4, frozen: 0.8, mud: 0.3 }),
    }),
    infantry: Object.freeze({
      paved: Object.freeze({ dry: 1, wet: 1, frozen: 1, mud: 1 }),
      firm: Object.freeze({ dry: 1, wet: 0.9, frozen: 1, mud: 0.8 }),
      dirt: Object.freeze({ dry: 1, wet: 0.9, frozen: 1, mud: 0.8 }),
    }),
  }),
});

const LANDCOVER_SPEED = Object.freeze({
  open_field: Object.freeze({ infantry: 1, wheeled: 1, tracked: 1 }),
  forest: Object.freeze({ infantry: 0.65, wheeled: 0.24, tracked: 0.41 }),
  urban_light: Object.freeze({ infantry: 0.74, wheeled: 0.8, tracked: 0.65 }),
  wetland: Object.freeze({ infantry: 0.35, wheeled: 0.1, tracked: 0.24 }), // допущение: болото резко снижает скорость колёсной техники
});

const GROUND_ALIASES = Object.freeze({
  dry: "dry", clear: "dry", fair: "dry", sunny: "dry", сухо: "dry", сухой: "dry",
  wet: "wet", rain: "wet", rainy: "wet", drizzle: "wet", дождь: "wet", влажный: "wet", влажно: "wet",
  frozen: "frozen", freeze: "frozen", frost: "frozen", snow: "frozen", winter: "frozen", снег: "frozen", мороз: "frozen", мёрзлый: "frozen",
  mud: "mud", rasputitsa: "mud", thaw: "mud", "thaw-rasputitsa": "mud", thaw_rasputitsa: "mud", распутица: "mud", оттепель: "mud", грязь: "mud",
  wet_rasputitsa: "mud",
});

function groundFromToken(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? "mud" : null;
  if (typeof v === "object") {
    if (v.state !== undefined) return groundFromToken(v.state);
    return null;
  }
  return GROUND_ALIASES[String(v).trim().toLowerCase()] ?? null;
}

export function resolveRouteGroundState(req = {}) {
  const direct = groundFromToken(req.ground) ?? groundFromToken(req.groundState);
  if (direct) return direct;
  if (req.rasputitsa === true || groundFromToken(req.rasputitsa) === "mud") return "mud";
  const w = req.weather;
  if (w !== undefined && w !== null) {
    const g = groundFromToken(w);
    if (g) return g;
    if (typeof w === "object") {
      const gw = groundFromToken(w.ground) ?? groundFromToken(w.groundState);
      if (gw) return gw;
      if (w.rasputitsa === true) return "mud";
      const pk = w.precipitation && typeof w.precipitation === "object" ? w.precipitation.kind : w.precipitation;
      const gp = groundFromToken(pk);
      if (gp && gp !== "dry") return gp;
      const gc = groundFromToken(w.condition);
      if (gc) return gc;
      const t = typeof w.temperatureC === "number" ? w.temperatureC : null;
      if (t !== null && t <= -5 && (gp === "dry" || gp === null)) return "frozen";
    }
  }
  if (req.rasputitsa === false) return "dry";
  const season = req.season ?? req.soilSeason;
  if (season !== undefined && season !== null) {
    const s = String(season).toLowerCase();
    if (s.includes("mud") || s.includes("rasput") || s.includes("wet") || s === "spring" || s === "autumn") return "mud";
    if (s.includes("froz") || s === "winter") return "frozen";
  }
  return "dry";
}

function seasonForGround(req, groundState) {
  const explicit = req.season ?? req.soilSeason;
  if (explicit !== undefined && explicit !== null) {
    const s = String(explicit).toLowerCase();
    if (s.includes("wet") || s.includes("rasput") || s.includes("mud") || s === "spring" || s === "autumn") return "wet_rasputitsa";
    if (s.includes("froz") || s === "winter") return "frozen";
    return "dry";
  }
  return groundState === "mud" ? "wet_rasputitsa" : groundState === "frozen" ? "frozen" : "dry";
}

function soilWetnessMult(soilClass, groundState) {
  const table = SOIL_WETNESS?.factors ?? {};
  const row = (soilClass && table[soilClass]) || table.default || {};
  const f = row[groundState];
  return typeof f === "number" && f > 0 ? f : 1;
}

function resolveMover(profileId = "soldier", req = {}) {
  const p = PROFILES.profiles[profileId] ?? PROFILES.profiles.soldier;
  const id = PROFILES.profiles[profileId] ? profileId : "soldier";
  const isVehicle = p.kind === "vehicle";
  const driveType = isVehicle ? (p.kinematics?.driveType ?? p.driveType ?? p.kinematics?.runningGear ?? "tracked") : "infantry";
  const moverClass = isVehicle ? (driveType === "wheeled" ? "wheeled" : "tracked") : "infantry";
  const group = isVehicle ? "vehicle" : "infantry";
  const gait = req.gait ?? "walk";
  const loadInfo = isVehicle
    ? effectiveVehicleMass(id, { surface: req.surface ?? "dirt", payloadKg: req.payloadKg, loadRatio: req.loadRatio })
    : null;
  const maxClimbDeg = loadInfo ? loadInfo.effectiveMaxClimbDeg : (isVehicle ? (p.kinematics?.maxClimbDeg ?? 30) : (PROFILES.infantry?.maxClimbDeg ?? 45));
  const maxSideSlopeDeg = loadInfo ? loadInfo.effectiveMaxSideSlopeDeg : (isVehicle ? (p.kinematics?.maxSideSlopeDeg ?? 20) : 45);
  const clearanceM = isVehicle ? (p.kinematics?.clearanceRadiusM ?? (p.dimensionsM?.width ? p.dimensionsM.width / 2 : 1.5)) : (PROFILES.infantry?.clearanceRadiusM ?? 0.45);
  const ent = createPhysicalEntity({ profileId: id });
  let vAsphalt = computeMaxSpeedMps(ent, "asphalt", 0, { gait });
  let vDirt = computeMaxSpeedMps(ent, "dirt", 0, { gait });
  if (!(vAsphalt > 0)) vAsphalt = isVehicle ? 15 : 1.4;
  if (!(vDirt > 0)) vDirt = isVehicle ? 8 : 1.25;
  if (typeof req.speedMps === "number" && req.speedMps > 0) {
    const scale = req.speedMps / vDirt;
    vDirt = req.speedMps;
    vAsphalt = Math.max(vDirt, vAsphalt * scale);
  }
  const vGravel = vDirt + 0.55 * Math.max(0, vAsphalt - vDirt);
  const vDirtRoad = isVehicle ? (vDirt + 0.32 * Math.max(0, vAsphalt - vDirt)) : (vDirt + 0.3 * Math.max(0, vAsphalt - vDirt));
  return {
    id, p, isVehicle, driveType, moverClass, group, gait,
    clearanceM, maxClimbDeg, maxSideSlopeDeg, loadInfo,
    vAsphalt, vGravel, vDirtRoad, vOffroad: vDirt,
    massRatio: loadInfo ? loadInfo.massRatio : 1,
  };
}

export function computeRoadSpeedMps(mover, roadSurface, groundState = "dry", slopeFactor = 1) {
  const s = normalizeRoadSurface(roadSurface);
  const roadKey = s === "asphalt" ? "paved" : s === "gravel" ? "firm" : "dirt";
  const base = s === "asphalt" ? mover.vAsphalt : s === "gravel" ? mover.vGravel : mover.vDirtRoad;
  const gMult = GROUND_MULTIPLIERS.road[mover.group]?.[roadKey]?.[groundState] ?? 1;
  return Math.max(0.15, base * gMult * slopeFactor);
}

export function computeOffroadSpeedMps(mover, offroadSurface, soilFactor, groundState = "dry", slopeFactor = 1, soilAlreadyHasCover = false) {
  const s = normalizeOffroadSurface(offroadSurface);
  const coverMult = soilAlreadyHasCover ? 1 : (LANDCOVER_SPEED[s]?.[mover.moverClass] ?? 1);
  const gMult = GROUND_MULTIPLIERS.offroad[mover.group]?.[groundState] ?? 1;
  const sf = clamp(Number.isFinite(soilFactor) ? soilFactor : 1, 0.05, 1);
  return Math.max(0.12, mover.vOffroad * sf * coverMult * gMult * slopeFactor);
}

// ------------------------------------------------------------------ геометрия

function normPosUtm(pos, context = null) {
  if (!pos) throw new Error("Missing position");
  pos = withHemisphere(pos, context);
  if (typeof pos === "string") return toUtm(pos);
  if (typeof pos.eastingM === "number" && typeof pos.northingM === "number" && typeof pos.zone === "number") {
    return { zone: pos.zone, hemisphere: resolveHemisphere(pos), eastingM: pos.eastingM, northingM: pos.northingM };
  }
  if (typeof pos.easting === "number" && typeof pos.northing === "number" && typeof pos.zone === "number") {
    return { zone: pos.zone, hemisphere: resolveHemisphere(pos), eastingM: pos.easting, northingM: pos.northing };
  }
  if (typeof pos.lat === "number" && typeof pos.lon === "number") return latLonToUtm(pos.lat, pos.lon);
  if (typeof pos.mgrs === "string") return toUtm(pos.mgrs);
  return toUtm(pos);
}

function pointToUtmInZone(p, zone, hemisphere) {
  if (typeof p.eastingM === "number" && typeof p.northingM === "number" && p.zone === zone && resolveHemisphere(p, hemisphere) === hemisphere) {
    return { e: p.eastingM, n: p.northingM };
  }
  if (typeof p.easting === "number" && typeof p.northing === "number" && p.zone === zone && resolveHemisphere(p, hemisphere) === hemisphere) {
    return { e: p.easting, n: p.northing };
  }
  if (typeof p.lat === "number" && typeof p.lon === "number") {
    const u = latLonToUtm(p.lat, p.lon, { zone });
    return { e: u.eastingM, n: u.northingM };
  }
  const u = normPosUtm(p, hemisphere);
  if (u.zone === zone && resolveHemisphere(u) === hemisphere) return { e: u.eastingM, n: u.northingM };
  const ll = utmToLatLon(u.zone, resolveHemisphere(u), u.eastingM, u.northingM);
  const rz = latLonToUtm(ll.lat, ll.lon, { zone });
  return { e: rz.eastingM, n: rz.northingM };
}

function pointInPolyXY(px, py, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]; const b = poly[j];
    if ((a.y > py) !== (b.y > py) && px < ((b.x - a.x) * (py - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

function segSegIntersectionT(ax, ay, bx, by, cx, cy, dx, dy) {
  const rx = bx - ax; const ry = by - ay;
  const sx = dx - cx; const sy = dy - cy;
  const denom = rx * sy - ry * sx;
  if (Math.abs(denom) < 1e-9) return null;
  const qpx = cx - ax; const qpy = cy - ay;
  const t = (qpx * sy - qpy * sx) / denom;
  const u = (qpx * ry - qpy * rx) / denom;
  if (t > 1e-3 && t < 1 - 1e-3 && u > 1e-3 && u < 1 - 1e-3) return { t, u };
  return null;
}

function segPolyDistLtXY(ax, ay, bx, by, poly, limit) {
  if (pointInPolyXY(ax, ay, poly) || pointInPolyXY(bx, by, poly)) return true;
  const limSq = limit * limit;
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const c = poly[i]; const d = poly[(i + 1) % n];
    if (segSegDistSq(ax, ay, bx, by, c.x, c.y, d.x, d.y) < limSq) return true;
  }
  return false;
}

function pointSegDistSq(px, py, ax, ay, bx, by) {
  const dx = bx - ax; const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  if (l2 <= 1e-12) return (px - ax) * (px - ax) + (py - ay) * (py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / l2;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  const ex = px - (ax + dx * t); const ey = py - (ay + dy * t);
  return ex * ex + ey * ey;
}

function segSegDistSq(ax, ay, bx, by, cx, cy, dx, dy) {
  const rx = bx - ax; const ry = by - ay;
  const sx = dx - cx; const sy = dy - cy;
  const denom = rx * sy - ry * sx;
  if (Math.abs(denom) > 1e-12) {
    const qpx = cx - ax; const qpy = cy - ay;
    const t = (qpx * sy - qpy * sx) / denom;
    const u = (qpx * ry - qpy * rx) / denom;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return 0;
  }
  return Math.min(
    pointSegDistSq(ax, ay, cx, cy, dx, dy),
    pointSegDistSq(bx, by, cx, cy, dx, dy),
    pointSegDistSq(cx, cy, ax, ay, bx, by),
    pointSegDistSq(dx, dy, ax, ay, bx, by),
  );
}

// ------------------------------------------------------------------ кэшируемый иерархический дорожный граф (WeakMap)

const roadGraphCache = new WeakMap();
const MAX_GRAPH_ZONES = 4;

function buildRoadGraph(roadSegments, zone, hemisphere) {
  const rawSegs = [];
  let minE = Infinity; let maxE = -Infinity; let minN = Infinity; let maxN = -Infinity;

  for (let si = 0; si < roadSegments.length; si++) {
    const seg = roadSegments[si];
    const pts = seg?.points ?? seg?.line;
    if (!Array.isArray(pts) || pts.length < 2) continue;
    const surface = normalizeRoadSurface(seg.surface);
    const widthM = Number(seg.widthM) > 0 ? Number(seg.widthM) : 6;
    const highway = seg.highway ?? null;
    const bridge = Boolean(seg.bridge);
    const capacityT = Number.isFinite(seg.capacityT) ? Number(seg.capacityT) : null;
    const ford = Boolean(seg.ford);
    const fordDepthM = Number.isFinite(seg.fordDepthM) ? Number(seg.fordDepthM) : null;
    const utmPts = new Array(pts.length);
    for (let i = 0; i < pts.length; i++) {
      const u = pointToUtmInZone(pts[i], zone, hemisphere);
      utmPts[i] = u;
      if (u.e < minE) minE = u.e;
      if (u.e > maxE) maxE = u.e;
      if (u.n < minN) minN = u.n;
      if (u.n > maxN) maxN = u.n;
    }
    for (let i = 0; i + 1 < utmPts.length; i++) {
      const a = utmPts[i]; const b = utmPts[i + 1];
      const len = Math.hypot(b.e - a.e, b.n - a.n);
      if (len < 0.25) continue;
      rawSegs.push({
        ax: a.e, ay: a.n, bx: b.e, by: b.n,
        minX: Math.min(a.e, b.e), maxX: Math.max(a.e, b.e),
        minY: Math.min(a.n, b.n), maxY: Math.max(a.n, b.n),
        surface, widthM, highway, bridge, capacityT, ford, fordDepthM, polyId: si,
      });
    }
  }

  if (rawSegs.length === 0) {
    return {
      zone, hemisphere, nodes: [], edges: [],
      minE: 0, maxE: 0, minN: 0, maxN: 0,
      gridM: 100, invGridM: 0.01, gridW: 0, gridH: 0, originE: 0, originN: 0, edgeBuckets: [],
    };
  }

  // Разбиение на пересечениях дорог (пространственная сетка 80 м, чтобы соединять и синтетические, и OSM-дороги).
  const splitGridM = 80;
  const invSplitM = 1 / splitGridM;
  const splitBuckets = new Map();
  for (let i = 0; i < rawSegs.length; i++) {
    const s = rawSegs[i];
    const gx0 = Math.floor(s.minX * invSplitM);
    const gx1 = Math.floor(s.maxX * invSplitM);
    const gy0 = Math.floor(s.minY * invSplitM);
    const gy1 = Math.floor(s.maxY * invSplitM);
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const k = gx + "," + gy;
        let arr = splitBuckets.get(k);
        if (!arr) { arr = []; splitBuckets.set(k, arr); }
        arr.push(i);
      }
    }
  }

  const splits = new Array(rawSegs.length);
  const checkedPairs = new Set();
  for (const arr of splitBuckets.values()) {
    if (arr.length < 2) continue;
    for (let a = 0; a < arr.length; a++) {
      const i = arr[a];
      const si = rawSegs[i];
      for (let b = a + 1; b < arr.length; b++) {
        const j = arr[b];
        const sj = rawSegs[j];
        if (si.polyId === sj.polyId) continue;
        const pk = i < j ? i * 1000003 + j : j * 1000003 + i;
        if (checkedPairs.has(pk)) continue;
        checkedPairs.add(pk);
        if (si.maxX < sj.minX || si.minX > sj.maxX || si.maxY < sj.minY || si.minY > sj.maxY) continue;
        const hit = segSegIntersectionT(si.ax, si.ay, si.bx, si.by, sj.ax, sj.ay, sj.bx, sj.by);
        if (!hit) continue;
        if (!splits[i]) splits[i] = [];
        if (!splits[j]) splits[j] = [];
        splits[i].push(hit.t);
        splits[j].push(hit.u);
      }
    }
  }

  // Вершины графа (квантование 0.5 м для слияния общих узлов).
  const vertMap = new Map();
  const nodes = [];
  const getVert = (e, n) => {
    const key = Math.round(e * 2) + "," + Math.round(n * 2);
    const hit = vertMap.get(key);
    if (hit !== undefined) return hit;
    const idx = nodes.length;
    nodes.push({ e, n, adj: [] });
    vertMap.set(key, idx);
    return idx;
  };

  const edges = [];
  const addEdge = (u, v, s) => {
    if (u === v) return;
    const nu = nodes[u]; const nv = nodes[v];
    const len = Math.hypot(nv.e - nu.e, nv.n - nu.n);
    if (len < 0.25) return;
    const edgeId = edges.length;
    edges.push({
      id: edgeId, u, v, len,
      surface: s.surface, widthM: s.widthM, highway: s.highway, bridge: s.bridge,
      capacityT: s.capacityT, ford: s.ford, fordDepthM: s.fordDepthM,
      minE: Math.min(nu.e, nv.e), maxE: Math.max(nu.e, nv.e),
      minN: Math.min(nu.n, nv.n), maxN: Math.max(nu.n, nv.n),
    });
    nu.adj.push({ to: v, edgeId, len, surface: s.surface, widthM: s.widthM, bridge: s.bridge, capacityT: s.capacityT, ford: s.ford, fordDepthM: s.fordDepthM });
    nv.adj.push({ to: u, edgeId, len, surface: s.surface, widthM: s.widthM, bridge: s.bridge, capacityT: s.capacityT, ford: s.ford, fordDepthM: s.fordDepthM });
  };

  for (let i = 0; i < rawSegs.length; i++) {
    const s = rawSegs[i];
    const ts = splits[i];
    if (!ts || ts.length === 0) {
      addEdge(getVert(s.ax, s.ay), getVert(s.bx, s.by), s);
    } else {
      ts.sort((x, y) => x - y);
      let prevT = 0;
      let prevV = getVert(s.ax, s.ay);
      const dx = s.bx - s.ax; const dy = s.by - s.ay;
      for (let k = 0; k < ts.length; k++) {
        const t = ts[k];
        if (t - prevT < 1e-4) continue;
        const nextV = getVert(s.ax + dx * t, s.ay + dy * t);
        addEdge(prevV, nextV, s);
        prevV = nextV;
        prevT = t;
      }
      addEdge(prevV, getVert(s.bx, s.by), s);
    }
  }

  // Пространственная сетка рёбер для O(1) проекции точек на ближайшие дороги.
  const spanE = Math.max(1, maxE - minE);
  const spanN = Math.max(1, maxN - minN);
  const gridM = Math.max(60, Math.min(250, Math.ceil(Math.max(spanE, spanN) / 64)));
  const invGridM = 1 / gridM;
  const originE = Math.floor(minE * invGridM) * gridM;
  const originN = Math.floor(minN * invGridM) * gridM;
  const gridW = Math.max(1, Math.floor((maxE - originE) * invGridM) + 1);
  const gridH = Math.max(1, Math.floor((maxN - originN) * invGridM) + 1);
  const edgeBuckets = new Array(gridW * gridH);
  for (let ei = 0; ei < edges.length; ei++) {
    const ed = edges[ei];
    const gx0 = Math.max(0, Math.floor((ed.minE - originE) * invGridM));
    const gx1 = Math.min(gridW - 1, Math.floor((ed.maxE - originE) * invGridM));
    const gy0 = Math.max(0, Math.floor((ed.minN - originN) * invGridM));
    const gy1 = Math.min(gridH - 1, Math.floor((ed.maxN - originN) * invGridM));
    for (let gy = gy0; gy <= gy1; gy++) {
      const rowOff = gy * gridW;
      for (let gx = gx0; gx <= gx1; gx++) {
        const gi = rowOff + gx;
        let arr = edgeBuckets[gi];
        if (!arr) { arr = []; edgeBuckets[gi] = arr; }
        arr.push(ei);
      }
    }
  }

  return {
    zone, hemisphere, nodes, edges,
    minE, maxE, minN, maxN,
    gridM, invGridM, gridW, gridH, originE, originN, edgeBuckets,
  };
}

export function getRoadGraph(roadSegments, zone, hemisphere = null) {
  if (!Array.isArray(roadSegments) || roadSegments.length === 0) return null;
  if (hemisphere === null || hemisphere === undefined) {
    let firstPoint = null;
    for (const seg of roadSegments) {
      const pts = seg && (seg.points ?? seg.line);
      if (!Array.isArray(pts)) continue;
      for (const q of pts) {
        if (q && typeof q === "object" && !Array.isArray(q) &&
            (q.hemisphere === "N" || q.hemisphere === "S" || typeof q.lat === "number")) { firstPoint = q; break; }
      }
      if (firstPoint) break;
    }
    hemisphere = resolveHemisphere(firstPoint);
  }
  let byZone = roadGraphCache.get(roadSegments);
  if (!byZone) { byZone = new Map(); roadGraphCache.set(roadSegments, byZone); }
  const key = zone + ":" + hemisphere;
  let g = byZone.get(key);
  if (g) return g;
  g = buildRoadGraph(roadSegments, zone, hemisphere);
  if (byZone.size >= MAX_GRAPH_ZONES) byZone.delete(byZone.keys().next().value);
  byZone.set(key, g);
  return g;
}

/** Находит до maxHits ближайших рёбер дорожного графа к точке (e, n) в пределах maxDistM. */
function projectPointToRoads(graph, e, n, maxDistM = 3000, maxHits = 4) {
  if (!graph || graph.edges.length === 0) return [];
  const { nodes, edges, gridM, invGridM, gridW, gridH, originE, originN, edgeBuckets } = graph;
  const maxR = Math.min(Math.max(gridW, gridH), Math.ceil(maxDistM * invGridM) + 1);
  const cx = clamp(Math.floor((e - originE) * invGridM), 0, gridW - 1);
  const cy = clamp(Math.floor((n - originN) * invGridM), 0, gridH - 1);

  const seen = new Set();
  const hits = [];
  let bestDistSq = maxDistM * maxDistM;

  const scanCell = (gx, gy) => {
    const arr = edgeBuckets[gy * gridW + gx];
    if (!arr) return;
    for (let i = 0; i < arr.length; i++) {
      const ei = arr[i];
      if (seen.has(ei)) continue;
      seen.add(ei);
      const ed = edges[ei];
      const nu = nodes[ed.u]; const nv = nodes[ed.v];
      const dx = nv.e - nu.e; const dy = nv.n - nu.n;
      const l2 = dx * dx + dy * dy;
      let t = l2 > 1e-9 ? ((e - nu.e) * dx + (n - nu.n) * dy) / l2 : 0;
      if (t < 0) t = 0; else if (t > 1) t = 1;
      const px = nu.e + dx * t; const py = nu.n + dy * t;
      const dSq = (e - px) * (e - px) + (n - py) * (n - py);
      if (dSq <= bestDistSq) {
        hits.push({ edgeId: ei, t, e: px, n: py, distM: Math.sqrt(dSq) });
      }
    }
  };

  for (let r = 0; r <= maxR; r++) {
    const gx0 = Math.max(0, cx - r); const gx1 = Math.min(gridW - 1, cx + r);
    const gy0 = Math.max(0, cy - r); const gy1 = Math.min(gridH - 1, cy + r);
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        if (r > 0 && gx > gx0 && gx < gx1 && gy > gy0 && gy < gy1) continue;
        scanCell(gx, gy);
      }
    }
    if (hits.length >= maxHits) {
      hits.sort((a, b) => a.distM - b.distM || a.edgeId - b.edgeId);
      const kth = hits[maxHits - 1].distM;
      // Следующее кольцо не может быть ближе r * gridM - gridM
      if (r * gridM > kth + gridM) break;
    }
  }

  hits.sort((a, b) => a.distM - b.distM || a.edgeId - b.edgeId);
  return hits.slice(0, maxHits);
}

// ------------------------------------------------------------------ кэшируемый растр покрова и почв (WeakMap)

const polyIndexCache = new WeakMap();

function buildPolyIndex(zones, zone, hemisphere) {
  const polys = [];
  let allMinE = Infinity; let allMaxE = -Infinity; let allMinN = Infinity; let allMaxN = -Infinity;
  for (let i = 0; i < zones.length; i++) {
    const z = zones[i];
    const raw = Array.isArray(z) ? z : (z?.polygon ?? z?.points);
    if (!Array.isArray(raw) || raw.length < 3) continue;
    const pts = new Array(raw.length);
    let minE = Infinity; let maxE = -Infinity; let minN = Infinity; let maxN = -Infinity;
    for (let k = 0; k < raw.length; k++) {
      const u = pointToUtmInZone(raw[k], zone, hemisphere);
      pts[k] = { x: u.e, y: u.n };
      if (u.e < minE) minE = u.e; if (u.e > maxE) maxE = u.e;
      if (u.n < minN) minN = u.n; if (u.n > maxN) maxN = u.n;
    }
    polys.push({ pts, minE, maxE, minN, maxN });
    if (minE < allMinE) allMinE = minE; if (maxE > allMaxE) allMaxE = maxE;
    if (minN < allMinN) allMinN = minN; if (maxN > allMaxN) allMaxN = maxN;
  }
  if (polys.length === 0) return { polys: [], gridW: 0, gridH: 0 };
  const span = Math.max(1, allMaxE - allMinE, allMaxN - allMinN);
  const gridM = Math.max(40, Math.min(200, Math.ceil(span / 48)));
  const invGridM = 1 / gridM;
  const originE = Math.floor(allMinE * invGridM) * gridM;
  const originN = Math.floor(allMinN * invGridM) * gridM;
  const gridW = Math.max(1, Math.floor((allMaxE - originE) * invGridM) + 1);
  const gridH = Math.max(1, Math.floor((allMaxN - originN) * invGridM) + 1);
  const buckets = new Array(gridW * gridH);
  for (let pi = 0; pi < polys.length; pi++) {
    const p = polys[pi];
    const gx0 = Math.max(0, Math.floor((p.minE - originE) * invGridM));
    const gx1 = Math.min(gridW - 1, Math.floor((p.maxE - originE) * invGridM));
    const gy0 = Math.max(0, Math.floor((p.minN - originN) * invGridM));
    const gy1 = Math.min(gridH - 1, Math.floor((p.maxN - originN) * invGridM));
    for (let gy = gy0; gy <= gy1; gy++) {
      const rowOff = gy * gridW;
      for (let gx = gx0; gx <= gx1; gx++) {
        const gi = rowOff + gx;
        let arr = buckets[gi];
        if (!arr) { arr = []; buckets[gi] = arr; }
        arr.push(pi);
      }
    }
  }
  return { polys, allMinE, allMaxE, allMinN, allMaxN, gridM, invGridM, originE, originN, gridW, gridH, buckets };
}

function getPolyIndex(zones, zone, hemisphere) {
  if (!Array.isArray(zones) || zones.length === 0) return null;
  let byZone = polyIndexCache.get(zones);
  if (!byZone) { byZone = new Map(); polyIndexCache.set(zones, byZone); }
  const key = zone + ":" + hemisphere;
  let idx = byZone.get(key);
  if (idx) return idx;
  idx = buildPolyIndex(zones, zone, hemisphere);
  if (byZone.size >= MAX_GRAPH_ZONES) byZone.delete(byZone.keys().next().value);
  byZone.set(key, idx);
  return idx;
}

function pointInPolyIndex(idx, e, n) {
  if (!idx || idx.gridW === 0) return false;
  if (e < idx.allMinE || e > idx.allMaxE || n < idx.allMinN || n > idx.allMaxN) return false;
  const gx = Math.floor((e - idx.originE) * idx.invGridM);
  const gy = Math.floor((n - idx.originN) * idx.invGridM);
  if (gx < 0 || gx >= idx.gridW || gy < 0 || gy >= idx.gridH) return false;
  const arr = idx.buckets[gy * idx.gridW + gx];
  if (!arr) return false;
  for (let i = 0; i < arr.length; i++) {
    const p = idx.polys[arr[i]];
    if (e < p.minE || e > p.maxE || n < p.minN || n > p.maxN) continue;
    if (pointInPolyXY(e, n, p.pts)) return true;
  }
  return false;
}

const soilCellMemoCache = new WeakMap();

// ------------------------------------------------------------------ индекс водных преград и переправ (WeakMap)

const waterIndexCache = new WeakMap();

function segIntersectsPolyEdge(ax, ay, bx, by, poly) {
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const p = poly[j]; const q = poly[i];
    if (segSegIntersectionT(ax, ay, bx, by, p.x, p.y, q.x, q.y)) return true;
  }
  return false;
}

function buildWaterIndex(waterSegments, zone, hemisphere) {
  const items = [];
  let minE = Infinity, maxE = -Infinity, minN = Infinity, maxN = -Infinity;
  for (let si = 0; si < waterSegments.length; si++) {
    const seg = waterSegments[si];
    if (!seg) continue;
    if (seg.geometryType === "polygon" || (Array.isArray(seg.polygon) && seg.polygon.length >= 3)) {
      const raw = seg.polygon;
      if (!Array.isArray(raw) || raw.length < 3) continue;
      const poly = new Array(raw.length);
      let bMinX = Infinity, bMaxX = -Infinity, bMinY = Infinity, bMaxY = -Infinity;
      for (let i = 0; i < raw.length; i++) {
        const u = pointToUtmInZone(raw[i], zone, hemisphere);
        poly[i] = { x: u.e, y: u.n };
        if (u.e < bMinX) bMinX = u.e; if (u.e > bMaxX) bMaxX = u.e;
        if (u.n < bMinY) bMinY = u.n; if (u.n > bMaxY) bMaxY = u.n;
      }
      if (bMinX < minE) minE = bMinX; if (bMaxX > maxE) maxE = bMaxX;
      if (bMinY < minN) minN = bMinY; if (bMaxY > maxN) maxN = bMaxY;
      items.push({ idx: items.length, kind: "polygon", seg, poly, minX: bMinX, maxX: bMaxX, minY: bMinY, maxY: bMaxY, halfW: 0 });
    } else {
      const raw = seg.points ?? seg.line;
      if (!Array.isArray(raw) || raw.length < 2) continue;
      const halfW = Math.max((Number(seg.widthM) || 6) * 0.5, 1.5);
      const utmPts = raw.map((p) => pointToUtmInZone(p, zone, hemisphere));
      for (let i = 0; i + 1 < utmPts.length; i++) {
        const a = utmPts[i]; const b = utmPts[i + 1];
        if (Math.hypot(b.e - a.e, b.n - a.n) < 0.25) continue;
        const bMinX = Math.min(a.e, b.e) - halfW;
        const bMaxX = Math.max(a.e, b.e) + halfW;
        const bMinY = Math.min(a.n, b.n) - halfW;
        const bMaxY = Math.max(a.n, b.n) + halfW;
        if (bMinX < minE) minE = bMinX; if (bMaxX > maxE) maxE = bMaxX;
        if (bMinY < minN) minN = bMinY; if (bMaxY > maxN) maxN = bMaxY;
        items.push({
          idx: items.length, kind: "line", seg,
          ax: a.e, ay: a.n, bx: b.e, by: b.n,
          halfW, halfW2: halfW * halfW,
          minX: bMinX, maxX: bMaxX, minY: bMinY, maxY: bMaxY,
        });
      }
    }
  }
  if (items.length === 0) return null;
  const gridM = 120;
  const invGridM = 1 / gridM;
  const originE = Math.floor(minE * invGridM) * gridM;
  const originN = Math.floor(minN * invGridM) * gridM;
  const gridW = Math.max(1, Math.floor((maxE - originE) * invGridM) + 1);
  const gridH = Math.max(1, Math.floor((maxN - originN) * invGridM) + 1);
  const buckets = new Array(gridW * gridH);
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const gx0 = Math.max(0, Math.floor((it.minX - originE) * invGridM));
    const gx1 = Math.min(gridW - 1, Math.floor((it.maxX - originE) * invGridM));
    const gy0 = Math.max(0, Math.floor((it.minY - originN) * invGridM));
    const gy1 = Math.min(gridH - 1, Math.floor((it.maxY - originN) * invGridM));
    for (let gy = gy0; gy <= gy1; gy++) {
      const rowOff = gy * gridW;
      for (let gx = gx0; gx <= gx1; gx++) {
        const gi = rowOff + gx;
        let arr = buckets[gi];
        if (!arr) { arr = []; buckets[gi] = arr; }
        arr.push(i);
      }
    }
  }
  return { items, minE, maxE, minN, maxN, gridM, invGridM, originE, originN, gridW, gridH, buckets };
}

function getWaterIndex(waterSegments, zone, hemisphere) {
  if (!Array.isArray(waterSegments) || waterSegments.length === 0) return null;
  let byZone = waterIndexCache.get(waterSegments);
  if (!byZone) { byZone = new Map(); waterIndexCache.set(waterSegments, byZone); }
  const key = zone + ":" + hemisphere;
  let idx = byZone.get(key);
  if (idx !== undefined) return idx;
  idx = buildWaterIndex(waterSegments, zone, hemisphere);
  if (byZone.size >= MAX_GRAPH_ZONES) byZone.delete(byZone.keys().next().value);
  byZone.set(key, idx);
  return idx;
}

function findCrossedWater(idx, ae, an, be, bn) {
  if (!idx) return null;
  const sMinX = ae < be ? ae : be; const sMaxX = ae > be ? ae : be;
  const sMinY = an < bn ? an : bn; const sMaxY = an > bn ? an : bn;
  if (sMaxX < idx.minE || sMinX > idx.maxE || sMaxY < idx.minN || sMinY > idx.maxN) return null;
  const gx0 = Math.max(0, Math.floor((sMinX - idx.originE) * idx.invGridM));
  const gx1 = Math.min(idx.gridW - 1, Math.floor((sMaxX - idx.originE) * idx.invGridM));
  const gy0 = Math.max(0, Math.floor((sMinY - idx.originN) * idx.invGridM));
  const gy1 = Math.min(idx.gridH - 1, Math.floor((sMaxY - idx.originN) * idx.invGridM));
  let hits = null;
  let seenSegs = null;
  for (let gy = gy0; gy <= gy1; gy++) {
    const rowOff = gy * idx.gridW;
    for (let gx = gx0; gx <= gx1; gx++) {
      const arr = idx.buckets[rowOff + gx];
      if (!arr) continue;
      for (let k = 0; k < arr.length; k++) {
        const it = idx.items[arr[k]];
        if (sMaxX < it.minX || sMinX > it.maxX || sMaxY < it.minY || sMinY > it.maxY) continue;
        if (seenSegs && seenSegs.has(it.seg)) continue;
        let hit = false;
        if (it.kind === "line") {
          hit = segSegDistSq(ae, an, be, bn, it.ax, it.ay, it.bx, it.by) <= it.halfW2;
        } else {
          const mx = (ae + be) * 0.5; const my = (an + bn) * 0.5;
          hit = pointInPolyXY(ae, an, it.poly)
            || pointInPolyXY(be, bn, it.poly)
            || pointInPolyXY(mx, my, it.poly)
            || segIntersectsPolyEdge(ae, an, be, bn, it.poly);
        }
        if (hit) {
          if (!hits) { hits = []; seenSegs = new Set(); }
          seenSegs.add(it.seg);
          hits.push(it);
        }
      }
    }
  }
  return hits;
}

function pointInWaterIndex(idx, e, n) {
  return findCrossedWater(idx, e, n, e, n) !== null;
}

// Доля длины отрезка (ae,an)->(be,bn), лежащая внутри водного участка it (локальная выборка, детерминированно).
function waterFractionOnItem(it, ae, an, be, bn) {
  const N = Math.max(24, Math.min(400, Math.ceil(Math.hypot(be - ae, bn - an) / 2)));
  let inside = 0;
  for (let k = 0; k < N; k++) {
    const t = (k + 0.5) / N;
    const px = ae + (be - ae) * t; const py = an + (bn - an) * t;
    let hit;
    if (it.kind === "line") hit = pointSegDistSq(px, py, it.ax, it.ay, it.bx, it.by) <= it.halfW2;
    else hit = pointInPolyXY(px, py, it.poly);
    if (hit) inside++;
  }
  return inside / N;
}

function nearestWaterNormal(idx, e, n, maxDistM = 160) {
  if (!idx) return null;
  const maxD2 = maxDistM * maxDistM;
  const gx0 = Math.max(0, Math.floor((e - maxDistM - idx.originE) * idx.invGridM));
  const gx1 = Math.min(idx.gridW - 1, Math.floor((e + maxDistM - idx.originE) * idx.invGridM));
  const gy0 = Math.max(0, Math.floor((n - maxDistM - idx.originN) * idx.invGridM));
  const gy1 = Math.min(idx.gridH - 1, Math.floor((n + maxDistM - idx.originN) * idx.invGridM));
  let bestD2 = maxD2;
  let best = null;
  for (let gy = gy0; gy <= gy1; gy++) {
    const rowOff = gy * idx.gridW;
    for (let gx = gx0; gx <= gx1; gx++) {
      const arr = idx.buckets[rowOff + gx];
      if (!arr) continue;
      for (let k = 0; k < arr.length; k++) {
        const it = idx.items[arr[k]];
        if (it.kind !== "line") continue;
        const d2 = pointSegDistSq(e, n, it.ax, it.ay, it.bx, it.by);
        if (d2 < bestD2) {
          bestD2 = d2;
          const dx = it.bx - it.ax; const dy = it.by - it.ay;
          const L = Math.hypot(dx, dy) || 1;
          best = { nx: -dy / L, ny: dx / L, halfW: it.halfW };
        }
      }
    }
  }
  return best;
}

function collectActiveCrossings(req) {
  const byId = new Map();
  const add = (c) => {
    if (!c || typeof c !== "object") return;
    const id = c.id ?? ("crossing_" + byId.size);
    byId.set(id, { ...c, id });
  };
  const staticSources = [
    req.waterCrossings,
    req.water?.crossings,
    req.terrainEnv?.waterCrossings,
    req.env?.waterCrossings,
    req.crossings,
  ];
  for (const arr of staticSources) {
    if (Array.isArray(arr)) for (const c of arr) add(c);
  }
  // Динамические переправы (перезаписывают статические с тем же id)
  const dynTargets = [req.terrainEnv, req.env, req.state, req];
  for (const t of dynTargets) {
    if (!t || typeof t !== "object") continue;
    try {
      const dyn = listCrossings(t);
      for (const c of dyn) add(c);
    } catch {
      // ignore
    }
  }
  const collected = [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const view = resolvePlannerCrossingView(req);
  return view ? applyKnownCrossingView(collected, view) : collected;
}

function isCrossingUsableForMover(c, mover, fordLimits, moverMassT) {
  if (!c) return false;
  if (Array.isArray(c.allowedClasses) && c.allowedClasses.length > 0) {
    if (!c.allowedClasses.includes(mover.moverClass)) return false;
  }
  if (Array.isArray(c.allowedProfiles) && c.allowedProfiles.length > 0) {
    if (!c.allowedProfiles.includes(mover.id) && !(mover.moverClass === "foot" && c.allowedProfiles.includes("infantry"))) {
      return false;
    }
  }
  if (Number.isFinite(c.capacityT) && c.capacityT > 0 && moverMassT > c.capacityT + 1e-6) {
    return false;
  }
  if (c.type === "ford" && Number.isFinite(c.depthM) && c.depthM > fordLimits.maxDepthM + 1e-6) {
    return false;
  }
  return true;
}

function resolveCrossingPortals(c, waterIdx, zone, hemisphere) {
  const halfPad = 6;
  if (Array.isArray(c.polyline) && c.polyline.length >= 2) {
    const u0 = pointToUtmSafe(c.polyline[0], zone, hemisphere);
    const u1 = pointToUtmSafe(c.polyline[c.polyline.length - 1], zone, hemisphere);
    if (!u0 || !u1) return null;
    let ax = u0.e, ay = u0.n, bx = u1.e, by = u1.n;
    const dx = bx - ax, dy = by - ay;
    const L = Math.hypot(dx, dy) || 1;
    const tx = dx / L, ty = dy / L;
    // Если конец переправы оказался внутри водной полосы — выносим портал на сухой берег
    for (let step = 0; step < 6 && pointInWaterIndex(waterIdx, ax, ay); step++) {
      ax -= tx * halfPad; ay -= ty * halfPad;
    }
    for (let step = 0; step < 6 && pointInWaterIndex(waterIdx, bx, by); step++) {
      bx += tx * halfPad; by += ty * halfPad;
    }
    return { entry: { e: ax, n: ay }, exit: { e: bx, n: by } };
  }
  if (c.position) {
    const p = pointToUtmSafe(c.position, zone, hemisphere);
    if (!p) return null;
    const norm = nearestWaterNormal(waterIdx, p.e, p.n, 160);
    const nx = norm ? norm.nx : 1;
    const ny = norm ? norm.ny : 0;
    const span = (norm ? norm.halfW : Math.max(6, (Number(c.widthM) || 12) * 0.5)) + 8;
    let ax = p.e - nx * span, ay = p.n - ny * span;
    let bx = p.e + nx * span, by = p.n + ny * span;
    for (let step = 0; step < 6 && pointInWaterIndex(waterIdx, ax, ay); step++) {
      ax -= nx * halfPad; ay -= ny * halfPad;
    }
    for (let step = 0; step < 6 && pointInWaterIndex(waterIdx, bx, by); step++) {
      bx += nx * halfPad; by += ny * halfPad;
    }
    return { entry: { e: ax, n: ay }, exit: { e: bx, n: by } };
  }
  return null;
}

// Переправы, заданные полигоном или точками (так передаются известные стороне переправы).
function resolveRiverCrossingPortals(c, waterIdx, zone, hemisphere) {
  if ((Array.isArray(c.polyline) && c.polyline.length >= 2)) {
    return resolveCrossingPortals(c, waterIdx, zone, hemisphere);
  }
  if (Array.isArray(c.polygon) && c.polygon.length >= 3) {
    const poly = c.polygon.map((p) => pointToUtmInZone(p, zone, hemisphere));
    let area2 = 0, cx = 0, cy = 0;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const a = poly[j], b = poly[i];
      const f = a.e * b.n - b.e * a.n;
      area2 += f;
      cx += (a.e + b.e) * f;
      cy += (a.n + b.n) * f;
    }
    if (Math.abs(area2) > 1e-6) {
      cx /= 3 * area2; cy /= 3 * area2;
    } else {
      cx = poly.reduce((v, p) => v + p.e, 0) / poly.length;
      cy = poly.reduce((v, p) => v + p.n, 0) / poly.length;
    }
    let best = Infinity, nx = 0, ny = 0;
    const consider = (ax, ay, bx, by) => {
      const dx = bx - ax, dy = by - ay;
      const l2 = dx * dx + dy * dy;
      if (l2 < 1e-9) return;
      const t = Math.max(0, Math.min(1, ((cx - ax) * dx + (cy - ay) * dy) / l2));
      const d = Math.hypot(cx - (ax + dx * t), cy - (ay + dy * t));
      if (d < best) {
        best = d;
        const l = Math.sqrt(l2);
        nx = -dy / l; ny = dx / l;
      }
    };
    for (const it of waterIdx.items) {
      if (it.kind === "polygon") {
        for (let i = 0, j = it.poly.length - 1; i < it.poly.length; j = i++) {
          consider(it.poly[j].x, it.poly[j].y, it.poly[i].x, it.poly[i].y);
        }
      } else consider(it.ax, it.ay, it.bx, it.by);
    }
    if (!Number.isFinite(best)) return null;
    let lo = Infinity, hi = -Infinity;
    for (const p of poly) {
      const t = (p.e - cx) * nx + (p.n - cy) * ny;
      lo = Math.min(lo, t); hi = Math.max(hi, t);
    }
    const end = (dir, extent) => {
      let t = Math.max(0, extent);
      for (let k = 0; k < 2000 && pointInWaterIndex(waterIdx, cx + nx * dir * t, cy + ny * dir * t); k++) t += 2;
      if (pointInWaterIndex(waterIdx, cx + nx * dir * t, cy + ny * dir * t)) return null;
      return { zone, hemisphere, eastingM: cx + nx * dir * t, northingM: cy + ny * dir * t };
    };
    const a = end(-1, -lo), b = end(1, hi);
    if (!a || !b) return null;
    return { entry: { e: a.eastingM, n: a.northingM }, exit: { e: b.eastingM, n: b.northingM } };
  }
  const line = Array.isArray(c.points) && c.points.length >= 2 ? c.points
    : Array.isArray(c.line) && c.line.length >= 2 ? c.line : null;
  if (line && !c.position) return resolveCrossingPortals({ ...c, polyline: line }, waterIdx, zone, hemisphere);
  return resolveCrossingPortals(c, waterIdx, zone, hemisphere);
}

const SOIL_MEMO_CELL_M = 50;
const SOIL_MEMO_MAX = 8192;

function getSoilMemo(fn, zone, hemisphere) {
  if (typeof fn !== "function") return null;
  let byZone = soilCellMemoCache.get(fn);
  if (!byZone) { byZone = new Map(); soilCellMemoCache.set(fn, byZone); }
  const key = zone + ":" + hemisphere;
  let memo = byZone.get(key);
  if (!memo) {
    memo = new Map();
    if (byZone.size >= MAX_GRAPH_ZONES) byZone.delete(byZone.keys().next().value);
    byZone.set(key, memo);
  }
  return memo;
}

// ------------------------------------------------------------------ двоичная мин-куча

class MinHeap {
  constructor() { this.keys = []; this.vals = []; }
  get size() { return this.keys.length; }
  push(key, val) {
    const keys = this.keys; const vals = this.vals;
    let i = keys.length;
    keys.push(key); vals.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] < key || (keys[p] === key && vals[p] < val)) break;
      keys[i] = keys[p]; vals[i] = vals[p];
      i = p;
    }
    keys[i] = key; vals[i] = val;
  }
  pop() {
    const keys = this.keys; const vals = this.vals;
    const top = vals[0];
    const lastK = keys.pop(); const lastV = vals.pop();
    const n = keys.length;
    if (n > 0) {
      let i = 0;
      while (true) {
        const l = (i << 1) + 1; const r = l + 1;
        let best = i;
        let bk = lastK; let bv = lastV;
        if (l < n && (keys[l] < bk || (keys[l] === bk && vals[l] < bv))) { best = l; bk = keys[l]; bv = vals[l]; }
        if (r < n && (keys[r] < bk || (keys[r] === bk && vals[r] < bv))) { best = r; bk = keys[r]; bv = vals[r]; }
        if (best === i) break;
        keys[i] = keys[best]; vals[i] = vals[best];
        i = best;
      }
      keys[i] = lastK; vals[i] = lastV;
    }
    return top;
  }
}

// ------------------------------------------------------------------ ETA, разбивка по покрытиям, сегменты

export function computeRouteEta(totalTimeS, turnDurationMin = DEFAULT_TURN_DURATION_MIN) {
  const sec = Number.isFinite(totalTimeS) && totalTimeS > 0 ? r1(totalTimeS) : 0;
  const durMin = Number.isFinite(turnDurationMin) && turnDurationMin > 0 ? turnDurationMin : DEFAULT_TURN_DURATION_MIN;
  const minutes = r1(sec / 60);
  const turnsExact = sec > 0 ? r2(sec / (durMin * 60)) : 0;
  const turns = sec > 0 ? Math.max(1, Math.ceil(sec / (durMin * 60))) : 0;
  const minRounded = Math.max(sec > 0 ? 1 : 0, Math.round(sec / 60));
  const labelRu = sec > 0 ? (minRounded + " мин (" + turns + " ход.)") : "0 мин (0 ход.)";
  return {
    seconds: sec,
    minutes,
    turns,
    turnsExact,
    turnDurationMin: durMin,
    labelRu,
  };
}

function fmtBreakdownLen(meters) {
  if (meters >= 50) {
    return (meters / 1000).toFixed(1).replace(".", ",") + " км";
  }
  return Math.round(meters) + " м";
}

export function formatRouteBreakdown(segments = []) {
  const agg = new Map();
  for (const s of segments) {
    if (!s) continue;
    const fallbackLength = s.lengthM === undefined || s.lengthM === null;
    const lenM = fallbackLength ? s.distanceM : s.lengthM;
    if (!(lenM > 0)) continue;
    // Участки манёвра не содержат kind: дорожное покрытие распознаём по поверхности.
    const inferredRoad = s.kind === undefined && s.distanceM !== undefined && s.soilClass !== undefined
      && (s.surface === "asphalt" || s.surface === "gravel" || s.surface === "dirt_road");
    const isRoad = s.kind === "road" || inferredRoad;
    const key = isRoad ? normalizeRoadSurface(s.surface) : normalizeOffroadSurface(s.surface);
    let rec = agg.get(key);
    if (!rec) {
      rec = {
        surface: key,
        labelRu: SURFACE_BREAKDOWN_LABELS_RU[key] ?? key,
        kind: isRoad ? "road" : "cross_country",
        lengthM: 0,
        timeS: 0,
      };
      agg.set(key, rec);
    }
    rec.lengthM += lenM;
    rec.timeS += s.distanceM !== undefined && s.timeS === undefined && Number.isFinite(s.durationMin)
      ? s.durationMin * 60
      : s.timeS;
  }
  const list = [...agg.values()]
    .map((r) => ({ ...r, lengthM: r1(r.lengthM), timeS: r1(r.timeS) }))
    .sort((a, b) => (b.lengthM - a.lengthM) || (SURFACE_ORDER.indexOf(a.surface) - SURFACE_ORDER.indexOf(b.surface)));
  const seenCross = new Set();
  const crossings = [];
  for (const s of segments) {
    const cr = s?.crossing;
    if (!cr || !cr.id || seenCross.has(cr.id)) continue;
    seenCross.add(cr.id);
    crossings.push({
      id: cr.id,
      type: cr.type,
      labelRu: cr.labelRu ?? CROSSING_TYPE_LABELS_RU[cr.type] ?? CROSSING_TYPE_LABELS_RU.crossing,
      waitTimeS: cr.waitTimeS ?? 0,
    });
  }
  const parts = list.map((r) => r.labelRu + " " + fmtBreakdownLen(r.lengthM));
  for (const cr of crossings) parts.push(cr.labelRu);
  const breakdownRu = parts.join(" · ");
  return crossings.length > 0 ? { breakdown: list, breakdownRu, crossings } : { breakdown: list, breakdownRu };
}

function makeWaypoint(e, n, zone, hemisphere, elevFn) {
  const d = describePosition({ zone, hemisphere, eastingM: e, northingM: n });
  return {
    easting: e, northing: n, eastingM: e, northingM: n,
    zone, hemisphere,
    mgrs: d.mgrs, lat: d.lat, lon: d.lon,
    elevationM: elevFn ? elevFn(e, n) : 0,
  };
}

function mergeStyledSegments(rawSteps) {
  const out = [];
  for (const st of rawSteps) {
    if (!st || !(st.lengthM > 1e-6)) continue;
    const kind = st.kind === "road" ? "road" : "cross_country";
    const surface = kind === "road" ? normalizeRoadSurface(st.surface) : normalizeOffroadSurface(st.surface);
    const prev = out.length > 0 ? out[out.length - 1] : null;
    const crId = st.crossing?.id ?? null;
    const prevCrId = prev?.crossing?.id ?? null;
    if (prev && prev.kind === kind && prev.surface === surface && prevCrId === crId) {
      const lastPt = prev.points[prev.points.length - 1];
      const nextPts = (lastPt && Math.hypot(lastPt.eastingM - st.from.eastingM, lastPt.northingM - st.from.northingM) < 0.05)
        ? [st.to] : [st.from, st.to];
      prev.points.push(...nextPts);
      prev.lengthM += st.lengthM;
      prev.timeS += st.timeS;
    } else {
      out.push({
        kind,
        surface,
        surfaceLabelRu: SURFACE_BREAKDOWN_LABELS_RU[surface] ?? surface,
        points: [st.from, st.to],
        lengthM: st.lengthM,
        timeS: st.timeS,
        style: styleForSegment(kind, surface),
        ...(st.crossing ? { crossing: { ...st.crossing } } : {}),
      });
    }
  }
  for (const seg of out) {
    seg.speedMps = seg.timeS > 0 ? r2(seg.lengthM / seg.timeS) : 0;
    seg.lengthM = r1(seg.lengthM);
    seg.timeS = r1(seg.timeS);
    seg.durationMin = r2(seg.timeS / 60);
  }
  return out;
}

// ------------------------------------------------------------------ основной планировщик

function straightFollowsCrossing(h, c, a, b, zone, hemisphere) {
  const portals = resolveRiverCrossingPortals(c, { items: [h] }, zone, hemisphere);
  if (!portals) return false;
  const p = portals.entry, q = portals.exit;
  const half = Math.max(2, (Number(c.widthM) || 8) / 2) + 0.5;
  const len = Math.hypot(b.eastingM - a.eastingM, b.northingM - a.northingM);
  const n = Math.max(1, Math.ceil(len / 1));
  let wet = 0;
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const x = a.eastingM + (b.eastingM - a.eastingM) * t;
    const y = a.northingM + (b.northingM - a.northingM) * t;
    if (!pointInPolyXY(x, y, h.poly)) continue;
    wet++;
    if (c.polygon && Array.isArray(c.polygon) && c.polygon.length >= 3) {
      const poly = c.polygon.map((v) => { const u = pointToUtmInZone(v, zone, hemisphere); return { x: u.e, y: u.n }; });
      if (pointInPolyXY(x, y, poly)) continue;
    }
    if (pointSegDistSq(x, y, p.e, p.n, q.e, q.n) > half * half) return false;
  }
  return wet > 0;
}

function planSingleLeg(req, modeId) {
  const mover = resolveMover(req.profileId, req);
  const groundState = resolveRouteGroundState(req);
  const season = seasonForGround(req, groundState);
  const turnDurationMin = Number(req.turnDurationMin) > 0 ? Number(req.turnDurationMin) : DEFAULT_TURN_DURATION_MIN;

  const startU = normPosUtm(req.start, req.aoGridFrame ?? req.env ?? null);
  const zone = startU.zone;
  const hemisphere = resolveHemisphere(startU);
  const goalU = pointToUtmInZone(req.goal, zone, hemisphere);
  const oe = startU.eastingM;
  const on = startU.northingM;
  const S = { x: 0, y: 0 };
  const Gt = { x: goalU.e - oe, y: goalU.n - on };
  const D = Math.hypot(Gt.x, Gt.y);

  const elevationAt = typeof req.elevationAt === "function" ? req.elevationAt : null;
  const gridElev = elevationAt ? reliefGridSampler(elevationAt, zone, hemisphere, oe, on) : null;
  const elevUtm = elevationAt
    ? (gridElev ? (e, n) => gridElev(e, n) : (e, n) => elevationAt(e, n))
    : null;

  const modeCfg = modeId !== "straight" ? (ROUTE_MODES[modeId] ?? ROUTE_MODES.fastest) : ROUTE_MODES.fastest;
  const fail = (reason) => {
    const eta = computeRouteEta(0, turnDurationMin);
    return {
      found: false, reason,
      routeMode: modeCfg.id, routeModeLabel: modeCfg.label,
      profileId: mover.id, moverClass: mover.moverClass, groundState,
      waypoints: [], points: [], segments: [],
      totalDistanceM: 0, totalTimeS: 0, etaSec: 0, etaMinutes: 0, etaTurns: 0, eta,
      breakdown: [], breakdownRu: "",
      crossedFences: [], usedCrossings: [], crossedObstacles: [], bypassedObstacles: [],
      coverFraction: 0, exposedDistanceM: 0, coveredDistanceM: 0,
      fuelLiters: 0, fatigueDelta: 0, elevationGainM: 0,
      clearanceRadiusM: mover.clearanceM, speedMps: mover.vOffroad, cellM: 0,
    };
  };

  if (mover.loadInfo?.overloaded) return { ...fail("overloaded"), overloaded: true };

  // Препятствия (жёсткие здания, реки, переправы)
  const rawBuildings = Array.isArray(req.buildings) ? req.buildings : [];
  const hardBuildings = [];
  const passableUrbanFromBld = [];
  for (let i = 0; i < rawBuildings.length; i++) {
    const b = rawBuildings[i];
    if (b && (b.surface === "urban_light" || b.assumption === "допущение")) {
      passableUrbanFromBld.push(b);
      continue;
    }
    const raw = Array.isArray(b) ? b : (b?.polygon ?? b?.points);
    if (!Array.isArray(raw) || raw.length < 3) continue;
    const poly = new Array(raw.length);
    let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity;
    for (let k = 0; k < raw.length; k++) {
      const u = pointToUtmInZone(raw[k], zone, hemisphere);
      const x = u.e - oe; const y = u.n - on;
      poly[k] = { x, y };
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    hardBuildings.push({ poly, minX, maxX, minY, maxY });
  }

  const rivers = (req.rivers ?? []).map((r) => {
    const raw = Array.isArray(r) ? r : (r?.polygon ?? r?.points);
    if (!Array.isArray(raw) || raw.length < 3) return null;
    const poly = [];
    let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity;
    for (let k = 0; k < raw.length; k++) {
      const u = pointToUtmInZone(raw[k], zone, hemisphere);
      const x = u.e - oe; const y = u.n - on;
      poly.push({ x, y });
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    return { poly, minX, maxX, minY, maxY };
  }).filter(Boolean);

  const crossings = (req.crossings ?? []).map((c) => {
    const raw = c?.polygon ?? c?.points ?? c?.line;
    if (!Array.isArray(raw) || raw.length < 2) return null;
    const poly = raw.map((p) => { const u = pointToUtmInZone(p, zone, hemisphere); return { x: u.e - oe, y: u.n - on }; });
    let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity;
    for (const q of poly) { if (q.x < minX) minX = q.x; if (q.x > maxX) maxX = q.x; if (q.y < minY) minY = q.y; if (q.y > maxY) maxY = q.y; }
    return { id: c.id ?? "crossing", poly, minX, maxX, minY, maxY, widthM: c.widthM ?? 8 };
  }).filter(Boolean);

  const clr = mover.clearanceM;
  const blockedSegByBuilding = (ax, ay, bx, by) => {
    if (hardBuildings.length === 0) return false;
    const sMinX = ax < bx ? ax : bx; const sMaxX = ax > bx ? ax : bx;
    const sMinY = ay < by ? ay : by; const sMaxY = ay > by ? ay : by;
    for (let i = 0; i < hardBuildings.length; i++) {
      const bl = hardBuildings[i];
      if (sMaxX < bl.minX - clr || sMinX > bl.maxX + clr || sMaxY < bl.minY - clr || sMinY > bl.maxY + clr) continue;
      if (segPolyDistLtXY(ax, ay, bx, by, bl.poly, clr - 1e-6)) return true;
    }
    return false;
  };

  const blockedPtByRiver = (x, y) => {
    if (rivers.length === 0) return false;
    let inR = false;
    for (let i = 0; i < rivers.length; i++) {
      const r = rivers[i];
      if (x < r.minX || x > r.maxX || y < r.minY || y > r.maxY) continue;
      if (pointInPolyXY(x, y, r.poly)) { inR = true; break; }
    }
    if (!inR) return false;
    for (let i = 0; i < crossings.length; i++) {
      const c = crossings[i];
      if (c.poly.length >= 3 && x >= c.minX && x <= c.maxX && y >= c.minY && y <= c.maxY && pointInPolyXY(x, y, c.poly)) return false;
      for (let k = 0; k + 1 < c.poly.length; k++) {
        if (pointSegDistSq(x, y, c.poly[k].x, c.poly[k].y, c.poly[k + 1].x, c.poly[k + 1].y) <= (c.widthM / 2 + 2) ** 2) return false;
      }
    }
    return true;
  };

  // Пространственные индексы покрова (болота, леса, застройка, укрытия)
  const wetlandsArr = Array.isArray(req.wetlands) ? req.wetlands
    : Array.isArray(req.swamps) ? req.swamps
    : Array.isArray(req.zones) ? req.zones.filter((z) => z?.kind === "wetland" || z?.kind === "swamp") : [];
  const forestsArr = Array.isArray(req.forests) ? req.forests
    : Array.isArray(req.zones) ? req.zones.filter((z) => z?.kind === "forest" || z?.kind === "treeline") : [];
  const urbanArr = Array.isArray(req.urbanAreas) ? req.urbanAreas
    : Array.isArray(req.builtupAreas) ? req.builtupAreas
    : passableUrbanFromBld.length ? passableUrbanFromBld
    : Array.isArray(req.zones) ? req.zones.filter((z) => z?.kind === "building") : [];

  const wetlandIdx = getPolyIndex(wetlandsArr, zone, hemisphere);
  const forestIdx = getPolyIndex(forestsArr, zone, hemisphere);
  const urbanIdx = getPolyIndex(urbanArr, zone, hemisphere);
  const coverIdx = Array.isArray(req.coverAreas) && req.coverAreas.length ? getPolyIndex(req.coverAreas, zone, hemisphere) : forestIdx;

  const landCoverRaster = req.landCoverRaster ?? req.terrainEnv?.landCoverRaster ?? req.env?.landCoverRaster ?? null;
  const soilAt = typeof req.soilAt === "function" ? req.soilAt : null;
  const surfaceAt = typeof req.surfaceAt === "function" ? req.surfaceAt : null;
  const soilMemo = getSoilMemo(soilAt, zone, hemisphere);
  const surfMemo = getSoilMemo(surfaceAt, zone, hemisphere);

  // Оценка внедорожного грунта и покрова в точке UTM (e, n) с ленивым кэшем по ячейке 50 м.
  const sampleOffroadAtUtm = (e, n) => {
    let cover = "open_field";
    if (landCoverRaster) {
      const p = utmToLatLon(zone, hemisphere, e, n);
      const kind = landCoverRaster.landCoverAt(p.lat, p.lon);
      if (kind === "wetland") cover = "wetland";
      else if (kind === "building") cover = "urban_light";
      else if (kind === "forest") cover = "forest";
    }
    if (cover === "open_field") {
      if (wetlandIdx && pointInPolyIndex(wetlandIdx, e, n)) cover = "wetland";
      else if (!landCoverRaster && urbanIdx && pointInPolyIndex(urbanIdx, e, n)) cover = "urban_light";
      else if (!landCoverRaster && forestIdx && pointInPolyIndex(forestIdx, e, n)) cover = "forest";
    }

    let soilFactor = 1;
    let soilHasCover = false;
    let cellKey = null;
    let ll = null;
    const ensureLL = () => {
      if (!ll) ll = utmToLatLon(zone, hemisphere, e, n);
      return ll;
    };

    if (surfaceAt && cover === "open_field") {
      cellKey = Math.floor(e / SOIL_MEMO_CELL_M) + "," + Math.floor(n / SOIL_MEMO_CELL_M);
      let sv = surfMemo.get(cellKey);
      if (sv === undefined) {
        const p = ensureLL();
        sv = surfaceAt(p.lat, p.lon) ?? null;
        if (surfMemo.size >= SOIL_MEMO_MAX) surfMemo.delete(surfMemo.keys().next().value);
        surfMemo.set(cellKey, sv);
      }
      if (sv && sv !== "asphalt" && sv !== "gravel" && sv !== "dirt_road") {
        const norm = normalizeOffroadSurface(sv);
        if (norm !== "open_field") cover = norm;
      }
    }

    if (soilAt) {
      if (cellKey === null) cellKey = Math.floor(e / SOIL_MEMO_CELL_M) + "," + Math.floor(n / SOIL_MEMO_CELL_M);
      let raw = soilMemo.get(cellKey);
      if (raw === undefined) {
        const p = ensureLL();
        raw = soilAt(p.lat, p.lon) ?? null;
        if (soilMemo.size >= SOIL_MEMO_MAX) soilMemo.delete(soilMemo.keys().next().value);
        soilMemo.set(cellKey, raw);
      }
      if (typeof raw === "number" && Number.isFinite(raw)) {
        soilFactor = raw;
      } else if (raw && typeof raw === "object") {
        if (raw.landCover && cover === "open_field") {
          const norm = normalizeOffroadSurface(raw.landCover);
          if (norm !== "open_field") cover = norm;
        }
        const t = raw.trafficability?.[season]?.[mover.moverClass];
        if (typeof t === "number" && Number.isFinite(t)) {
          soilFactor = t;
          // createBattleTerrainEnv.soilAt уже умножил trafficability на LANDCOVER_SPEED[raw.landCover]
          if (raw.landCover && normalizeOffroadSurface(raw.landCover) === cover) soilHasCover = true;
        } else if (raw.soilClass) {
          const byC = SOIL_DATA.soilClasses?.[raw.soilClass]?.trafficability?.[season]?.[mover.moverClass];
          if (typeof byC === "number") soilFactor = byC * soilWetnessMult(raw.soilClass, groundState);
        }
      }
    }

    return { surface: cover, soilFactor, soilHasCover };
  };

  // Проверка уклона и коэффициента скорости по рельефу
  const demResM = elevationAt && Number.isFinite(elevationAt._demResolutionM) ? elevationAt._demResolutionM : 0;
  const slopeStepM = demResM >= 60 ? Math.min(80, Math.max(10, demResM / 2)) : 10;
  const tanMaxClimb = mover.maxClimbDeg < 89.9 ? Math.tan(mover.maxClimbDeg * DEG) : Infinity;

  const evalSlope = (ax, ay, bx, by, len) => {
    if (!elevUtm || len < 0.5) return { ok: true, factor: 1, gainM: 0 };
    if (gridElev && gridElev.flatBetween(oe + ax, on + ay, oe + bx, on + by, 2.0)) {
      return { ok: true, factor: 1, gainM: 0 };
    }
    const n = Math.max(1, Math.min(8, Math.ceil(len / slopeStepM)));
    const dx = bx - ax; const dy = by - ay;
    const invH = n / len;
    let prev = elevUtm(oe + ax, on + ay);
    let worstRatio = 0;
    let gainM = 0;
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      const ev = elevUtm(oe + ax + dx * t, on + ay + dy * t);
      const diff = ev - prev;
      if (diff > 0) gainM += diff;
      const ratio = diff * invH;
      prev = ev;
      if (!Number.isFinite(ratio) || Math.abs(ratio) > tanMaxClimb) return { ok: false, factor: 0, gainM: 0 };
      if (ratio > worstRatio) worstRatio = ratio;
    }
    const worstDeg = worstRatio > 0 ? Math.atan(worstRatio) / DEG : 0;
    let factor = 1;
    if (worstDeg > 0) {
      factor = Math.max(0.2, 1 - worstDeg * (mover.isVehicle ? 0.03 : 0.035));
      if (mover.isVehicle) {
        const margin = clamp01(1 - worstDeg / Math.max(mover.maxClimbDeg, 1e-6));
        factor *= Math.max(0.15, 0.4 + 0.6 * margin) / Math.max(0.15, 0.4 + 0.6 * clamp01(1 - worstDeg / 30));
      }
    }
    return { ok: true, factor, gainM };
  };

  // Водные преграды и переправы (нулевой оверхед и бит-в-бит совпадение, если слой пуст)
  const baseWaterSegments = Array.isArray(req.waterSegments) ? req.waterSegments
    : Array.isArray(req.water?.segments) ? req.water.segments
    : Array.isArray(req.terrainEnv?.waterSegments) ? req.terrainEnv.waterSegments
    : Array.isArray(req.env?.waterSegments) ? req.env.waterSegments
    : [];
  // Полигональные реки сцены — такие же водные преграды во всех явных режимах.
  // Раньше проверялись только отдельные точки отрезка, и узкая река между ними пропускалась.
  const riverWater = [];
  if (rivers.length > 0) {
    let ri = 0;
    for (let i = 0; i < req.rivers.length; i++) {
      const rawRiver = req.rivers[i];
      const raw = Array.isArray(rawRiver) ? rawRiver : (rawRiver?.polygon ?? rawRiver?.points);
      if (!Array.isArray(raw) || raw.length < 3) continue;
      const r = rivers[ri++];
      const props = Array.isArray(rawRiver) ? {} : rawRiver;
      if (baseWaterSegments.includes(rawRiver)) continue;
      riverWater.push({
        ...props,
        id: props.id ?? "river_" + i,
        kind: props.kind ?? "river",
        geometryType: "polygon",
        polygon: r.poly.map((p) => ({ zone, hemisphere, eastingM: oe + p.x, northingM: on + p.y })),
        polygonRiverBarrier: true,
      });
    }
  }
  const waterSegments = riverWater.length > 0 ? [...baseWaterSegments, ...riverWater] : baseWaterSegments;
  const waterIndex = waterSegments.length > 0 ? getWaterIndex(waterSegments, zone, hemisphere) : null;
  const crossingView = resolvePlannerCrossingView(req);
  const fordLimits = waterIndex ? getWaterCrossingLimits(mover) : null;
  const moverMassT = waterIndex
    ? ((mover.loadInfo?.totalMassKg ?? mover.p.massKg ?? (fordLimits.massT * 1000)) / 1000)
    : 0;
  const usableCrossings = waterIndex
    ? collectActiveCrossings(req).filter((c) => isCrossingUsableForMover(c, mover, fordLimits, moverMassT))
      .filter((c) => riverWater.length === 0 || !isCrossingImpassable(c))
    : [];
  // Плавание: только плавающие профили и не в режиме «только по дорогам».
  const amphib = waterIndex ? getAmphibiousProfile(mover.id) : null;
  const swimAllowed = Boolean(waterIndex && amphib?.amphibious && modeId !== "roads_only");
  const swimPenaltyS = swimAllowed ? (amphib.entryTimeS + amphib.exitTimeS + amphib.preparationTimeS) : 0;

  // Дорожный граф
  const roadSegments = Array.isArray(req.roadSegments) ? req.roadSegments : [];
  const roadGraph = roadSegments.length > 0 ? getRoadGraph(roadSegments, zone, hemisphere) : null;
  const avoidRoads = req.avoidRoads === true;
  const preferCover = req.preferCover === true;
  const exposureWeight = req.exposureWeight ?? PF.defaultExposureWeight ?? 0.6;

  // Прямой участок (для manual straight leg)
  if (modeId === "straight") {
    const steps = [];
    const nSub = Math.max(1, Math.min(40, Math.ceil(D / 50)));
    let totalTimeS = 0; let totalDistM = 0; let elevGainM = 0; let coveredDistM = 0;
    const pts = [];
    for (let i = 0; i <= nSub; i++) {
      const t = i / nSub;
      pts.push(makeWaypoint(oe + Gt.x * t, on + Gt.y * t, zone, hemisphere, elevUtm));
    }
    let straightSwimRun = false;
    for (let i = 0; i < nSub; i++) {
      const a = pts[i]; const b = pts[i + 1];
      const len = Math.hypot(b.eastingM - a.eastingM, b.northingM - a.northingM);
      if (len < EPS) continue;
      let straightSwim = null;
      let straightSwimExtraS = 0;
      if (waterIndex) {
        const wHits = findCrossedWater(waterIndex, a.eastingM, a.northingM, b.eastingM, b.northingM);
        if (wHits && wHits.length > 0) {
          const allFordable = wHits.every((h) => (!h.seg.polygonRiverBarrier && isWaterFordableForMover(h.seg, mover))
            || (swimAllowed && isWaterSwimmableForProfile(h.seg, mover.id)));
          let straightOnBridge = null;
          if (!allFordable && usableCrossings.length > 0) {
            straightOnBridge = usableCrossings.find((c) => wHits.every((h) =>
              (!h.seg.polygonRiverBarrier && isWaterFordableForMover(h.seg, mover))
              || (swimAllowed && isWaterSwimmableForProfile(h.seg, mover.id))
              || (h.seg.polygonRiverBarrier && straightFollowsCrossing(h, c, a, b, zone, hemisphere))
            )) ?? null;
          }
          if (!allFordable && !straightOnBridge) {
            return { ...fail("straight leg crosses water without crossing"), blockedByWater: true };
          }
          if (straightOnBridge) {
            straightSwim = { id: straightOnBridge.id, type: straightOnBridge.type ?? "bridge",
              labelRu: straightOnBridge.labelRu ?? CROSSING_TYPE_LABELS_RU[straightOnBridge.type] ?? CROSSING_TYPE_LABELS_RU.crossing,
              waitTimeS: 0 };
          }
          const needsSwim = !straightOnBridge && wHits.some((h) => h.seg.polygonRiverBarrier || !isWaterFordableForMover(h.seg, mover));
          if (needsSwim) {
            let wet = 0;
            for (const h of wHits) {
              if (isWaterFordableForMover(h.seg, mover)) continue;
              wet += waterFractionOnItem(h, a.eastingM, a.northingM, b.eastingM, b.northingM) * len;
            }
            wet = Math.min(len, Math.max(wet, 1));
            const penalty = straightSwimRun ? 0 : swimPenaltyS;
            straightSwimExtraS = wet / amphib.waterSpeedMps - wet / mover.vOffroad + penalty;
            straightSwim = {
              id: "swim_" + wHits[0].seg.id,
              type: "swim",
              labelRu: CROSSING_TYPE_LABELS_RU.swim ?? "вплавь",
              waitTimeS: penalty,
              capacityT: null,
              throughput: null,
              widthM: r1(wet),
              waterSpeedKmh: amphib.waterSpeedKmh,
            };
          }
        }
      }
      straightSwimRun = straightSwim !== null;
      const mx = (a.eastingM + b.eastingM) * 0.5;
      const my = (a.northingM + b.northingM) * 0.5;
      const sl = evalSlope(a.eastingM - oe, a.northingM - on, b.eastingM - oe, b.northingM - on, len);
      const slFactor = sl.ok ? sl.factor : 0.2;
      elevGainM += sl.gainM;
      // Проверяем, не лежит ли середина прямо на дороге
      let kind = "cross_country";
      let surface = "open_field";
      let speed = mover.vOffroad;
      const nearRoad = roadGraph ? projectPointToRoads(roadGraph, mx, my, 5, 1) : [];
      if (nearRoad.length > 0) {
        const ed = roadGraph.edges[nearRoad[0].edgeId];
        kind = "road";
        surface = ed.surface;
        speed = computeRoadSpeedMps(mover, surface, groundState, slFactor);
      } else {
        const off = sampleOffroadAtUtm(mx, my);
        surface = off.surface;
        speed = computeOffroadSpeedMps(mover, surface, off.soilFactor, groundState, slFactor, off.soilHasCover);
      }
      const timeS = Math.max(0, len / speed + straightSwimExtraS);
      totalDistM += len;
      totalTimeS += timeS;
      if (landCoverRaster) {
        const seg = landCoverRaster.sampleSegment(a, b);
        coveredDistM += len * Math.min(1, seg.forestFraction + seg.builtupFraction);
      } else if (coverIdx && pointInPolyIndex(coverIdx, mx, my)) coveredDistM += len;
      steps.push({ from: a, to: b, kind, surface, lengthM: len, timeS, ...(straightSwim ? { crossing: straightSwim } : {}) });
    }
    const segments = mergeStyledSegments(steps);
    const { breakdown, breakdownRu } = formatRouteBreakdown(segments);
    const eta = computeRouteEta(totalTimeS, turnDurationMin);
    const exposedDistanceM = Math.max(0, totalDistM - coveredDistM);
    const fuelLiters = mover.isVehicle ? r2((totalDistM / 1000) * (mover.p.kinematics?.fuelLitersPerKmOffroad ?? 1.2)) : 0;
    const fatigueDelta = mover.isVehicle ? 0 : r2((totalDistM / 100) * 0.4 + elevGainM * 0.25);
    return {
      found: true,
      routeMode: "manual",
      routeModeLabel: ROUTE_MODES.manual.label,
      profileId: mover.id, moverClass: mover.moverClass, groundState, preferCover,
      waypoints: pts, points: pts, segments,
      totalDistanceM: r1(totalDistM), totalTimeS: r1(totalTimeS), etaSec: r1(totalTimeS),
      etaMinutes: eta.minutes, etaTurns: eta.turns, eta,
      breakdown, breakdownRu,
      crossedFences: [], usedCrossings: [], crossedObstacles: [], bypassedObstacles: [],
      coverFraction: totalDistM > 0 ? coveredDistM / totalDistM : 0,
      exposedDistanceM: r1(exposedDistanceM), coveredDistanceM: r1(coveredDistM),
      fuelLiters, fatigueDelta, elevationGainM: r1(elevGainM),
      clearanceRadiusM: mover.clearanceM, speedMps: totalTimeS > 0 ? r2(totalDistM / totalTimeS) : mover.vOffroad, cellM: 0,
    };
  }

  // Тривиальный случай S == Gt
  if (D < 0.5) {
    const wp = makeWaypoint(oe, on, zone, hemisphere, elevUtm);
    const eta = computeRouteEta(0, turnDurationMin);
    return {
      found: true,
      routeMode: modeCfg.id, routeModeLabel: modeCfg.label,
      profileId: mover.id, moverClass: mover.moverClass, groundState, preferCover,
      waypoints: [wp], points: [wp], segments: [],
      totalDistanceM: 0, totalTimeS: 0, etaSec: 0, etaMinutes: 0, etaTurns: 0, eta,
      breakdown: [], breakdownRu: "",
      crossedFences: [], usedCrossings: [], crossedObstacles: [], bypassedObstacles: [],
      coverFraction: 0, exposedDistanceM: 0, coveredDistanceM: 0,
      fuelLiters: 0, fatigueDelta: 0, elevationGainM: 0,
      clearanceRadiusM: mover.clearanceM, speedMps: mover.vOffroad, cellM: 0,
    };
  }

  if (modeId === "roads_only" && (!roadGraph || roadGraph.edges.length === 0)) {
    return fail("на карте нет дорог для режима «Только по дорогам»; выберите другой режим");
  }

  // Оценка стоимости внедорожного ребра (ax, ay) -> (bx, by) в локальных координатах
  const evalOffroadEdge = (ax, ay, bx, by, len) => {
    if (blockedSegByBuilding(ax, ay, bx, by)) return null;
    let waterCrossing = null;
    let fordExtraTimeS = 0;
    if (waterIndex) {
      const wHits = findCrossedWater(waterIndex, oe + ax, on + ay, oe + bx, on + by);
      if (wHits && wHits.length > 0) {
        let maxW = 0;
        let swimWetM = 0;
        let swimSeg = null;
        let allFord = true;
        for (let hi = 0; hi < wHits.length; hi++) {
          const seg = wHits[hi].seg;
          if (!seg.polygonRiverBarrier && isWaterFordableForMover(seg, mover)) {
            if ((seg.widthM || 0) > maxW) maxW = seg.widthM || 0;
            continue;
          }
          allFord = false;
          if (!swimAllowed || !isWaterSwimmableForProfile(seg, mover.id)) return null;
          const frac = waterFractionOnItem(wHits[hi], oe + ax, on + ay, oe + bx, on + by);
          const wet = Math.max(frac * len, Math.min(len, Number(seg.widthM) || 0) * 0.25, 1);
          swimWetM += wet;
          if (!swimSeg) swimSeg = seg;
        }
        if (allFord) {
          const fFactor = WATER_LIMITS.estimatedFord?.fordSpeedFactor ?? 0.35;
          const wetLen = Math.min(len, Math.max(3, maxW));
          const fordSpd = Math.max(0.2, mover.vOffroad * fFactor);
          fordExtraTimeS = wetLen / fordSpd - wetLen / mover.vOffroad;
          waterCrossing = {
            id: "est_ford_" + wHits[0].seg.id,
            type: "ford",
            labelRu: CROSSING_TYPE_LABELS_RU.ford,
            waitTimeS: 0,
            capacityT: null,
            throughput: null,
            estimated: true,
            depthM: wHits[0].seg.depthM,
          };
        } else {
          // Вплавь: ширина участка / скорость на плаву; вход, выход и подготовка — один раз,
          // если ребро начинается или заканчивается вне воды (иначе участок внутри воды).
          swimWetM = Math.min(swimWetM, len);
          const aIn = pointInWaterIndex(waterIndex, oe + ax, on + ay);
          const bIn = pointInWaterIndex(waterIndex, oe + bx, on + by);
          const boundary = !(aIn && bIn);
          const swimTimeS = swimWetM / amphib.waterSpeedMps;
          fordExtraTimeS = swimTimeS - swimWetM / mover.vOffroad + (boundary ? swimPenaltyS : 0);
          waterCrossing = {
            id: "swim_" + swimSeg.id,
            type: "swim",
            labelRu: CROSSING_TYPE_LABELS_RU.swim ?? "вплавь",
            waitTimeS: boundary ? swimPenaltyS : 0,
            capacityT: null,
            throughput: null,
            widthM: r1(swimWetM),
            waterSpeedKmh: amphib.waterSpeedKmh,
          };
        }
      }
    }
    const sl = evalSlope(ax, ay, bx, by, len);
    if (!sl.ok) return null;
    const dx = bx - ax; const dy = by - ay;
    let timeS = 0;
    let coverFrac = 0;
    let openRoadFrac = 0;
    let dominantSurface = "open_field";
    if (landCoverRaster && typeof landCoverRaster.sampleSegment === "function") {
      const llA = utmToLatLon(zone, hemisphere, oe + ax, on + ay);
      const llB = utmToLatLon(zone, hemisphere, oe + bx, on + by);
      const seg = landCoverRaster.sampleSegment(llA, llB);
      const midOff = sampleOffroadAtUtm(oe + (ax + bx) * 0.5, on + (ay + by) * 0.5);
      // Базовый коэффициент почвы (без повторного умножения на покров)
      let baseSoil = midOff.soilFactor;
      if (midOff.soilHasCover) {
        const mult = (OFFROAD_COVER_SPEED[midOff.surface]?.[mover.moverClass]) ?? 1;
        if (mult > 1e-6) baseSoil = midOff.soilFactor / mult;
      }
      const fOpen = Math.max(0, 1 - seg.forestFraction - seg.builtupFraction - seg.wetlandFraction);
      const spdOpen = computeOffroadSpeedMps(mover, "open_field", baseSoil, groundState, sl.factor, false);
      const spdForest = seg.forestFraction > 0 ? computeOffroadSpeedMps(mover, "forest", baseSoil, groundState, sl.factor, false) : spdOpen;
      const spdUrban = seg.builtupFraction > 0 ? computeOffroadSpeedMps(mover, "urban_light", baseSoil, groundState, sl.factor, false) : spdOpen;
      const spdWet = seg.wetlandFraction > 0 ? computeOffroadSpeedMps(mover, "wetland", baseSoil, groundState, sl.factor, false) : spdOpen;
      timeS = len * (
        (fOpen > 0 ? fOpen / spdOpen : 0)
        + (seg.forestFraction > 0 ? seg.forestFraction / spdForest : 0)
        + (seg.builtupFraction > 0 ? seg.builtupFraction / spdUrban : 0)
        + (seg.wetlandFraction > 0 ? seg.wetlandFraction / spdWet : 0)
      );
      let bestF = fOpen;
      if (seg.forestFraction > bestF) { bestF = seg.forestFraction; dominantSurface = "forest"; }
      if (seg.builtupFraction > bestF) { bestF = seg.builtupFraction; dominantSurface = "urban_light"; }
      if (seg.wetlandFraction > bestF) { bestF = seg.wetlandFraction; dominantSurface = "wetland"; }
      coverFrac = Math.min(1, seg.forestFraction + seg.builtupFraction);
      if ((avoidRoads || modeId === "cross_country") && roadGraph && coverFrac < 0.5) {
        const nr = projectPointToRoads(roadGraph, oe + (ax + bx) * 0.5, on + (ay + by) * 0.5, 6, 1);
        if (nr.length > 0) openRoadFrac = 1 - coverFrac;
      }
    } else {
      const nSamples = len > 120 ? Math.min(5, Math.ceil(len / 80)) : (len > 40 ? 2 : 1);
      let coveredCnt = 0;
      let openRoadCnt = 0;
      let worstSpeed = Infinity;
      const subLen = len / nSamples;
      for (let i = 0; i < nSamples; i++) {
        const t = (i + 0.5) / nSamples;
        const lx = ax + dx * t; const ly = ay + dy * t;
        const ue = oe + lx; const un = on + ly;
        const off = sampleOffroadAtUtm(ue, un);
        const spd = computeOffroadSpeedMps(mover, off.surface, off.soilFactor, groundState, sl.factor, off.soilHasCover);
        timeS += subLen / spd;
        if (spd < worstSpeed) { worstSpeed = spd; dominantSurface = off.surface; }
        const inCov = coverIdx ? pointInPolyIndex(coverIdx, ue, un) : false;
        if (inCov) coveredCnt++;
        if ((avoidRoads || modeId === "cross_country") && roadGraph && !inCov) {
          const nr = projectPointToRoads(roadGraph, ue, un, 6, 1);
          if (nr.length > 0) openRoadCnt++;
        }
      }
      coverFrac = coveredCnt / nSamples;
      openRoadFrac = openRoadCnt / nSamples;
    }
    const exposedLen = len * (1 - coverFrac);
    let cost = timeS;
    if (preferCover) cost += exposureWeight * (exposedLen / mover.vOffroad);
    if (avoidRoads && openRoadFrac > 0) cost += 0.5 * timeS * openRoadFrac;
    if (modeId === "cross_country" && openRoadFrac > 0) cost += 0.6 * timeS * openRoadFrac;
    if (fordExtraTimeS > 0) { timeS += fordExtraTimeS; cost += fordExtraTimeS; }
    return waterCrossing
      ? { timeS, cost, surface: dominantSurface, gainM: sl.gainM, coverFrac, crossing: waterCrossing }
      : { timeS, cost, surface: dominantSurface, gainM: sl.gainM, coverFrac };
  };

  // Оценка стоимости дорожного ребра (ax, ay) -> (bx, by)
  const evalRoadEdge = (ax, ay, bx, by, len, surface, bridge, ed = null) => {
    if (!bridge && blockedSegByBuilding(ax, ay, bx, by)) return null;
    let roadCrossing = null;
    if (crossingView && (bridge || ed?.ford)) {
      const aAbs = { e: oe + ax, n: on + ay };
      const bAbs = { e: oe + bx, n: on + by };
      if (knownViewBlocksRoadCrossing(crossingView, aAbs, bAbs, zone, hemisphere)) return null;
    }
    if (waterIndex) {
      const capT = Number.isFinite(ed?.capacityT) ? ed.capacityT : null;
      if (bridge && capT !== null && moverMassT > capT + 1e-6) return null;
      const wHits = findCrossedWater(waterIndex, oe + ax, on + ay, oe + bx, on + by);
      if (wHits && wHits.length > 0) {
        if (bridge) {
          roadCrossing = {
            id: "bridge_edge_" + (ed?.id ?? 0),
            type: "bridge",
            labelRu: CROSSING_TYPE_LABELS_RU.bridge,
            waitTimeS: 0,
            capacityT: capT,
            throughput: null,
          };
        } else if (ed?.ford) {
          const dM = Number.isFinite(ed.fordDepthM) ? ed.fordDepthM : 0.6;
          if (dM > fordLimits.maxDepthM + 1e-6) return null;
          roadCrossing = {
            id: "road_ford_" + (ed?.id ?? 0),
            type: "ford",
            labelRu: CROSSING_TYPE_LABELS_RU.ford,
            waitTimeS: 0,
            capacityT: null,
            throughput: null,
            depthM: dM,
          };
        } else {
          // Дорога пересекает воду без тега bridge=yes и без ford=yes: не является переправой
          return null;
        }
      }
    }
    const sl = evalSlope(ax, ay, bx, by, len);
    if (!sl.ok) return null;
    const spd = computeRoadSpeedMps(mover, surface, groundState, sl.factor);
    const timeS = len / spd;
    const mx = oe + (ax + bx) * 0.5;
    const my = on + (ay + by) * 0.5;
    const inCov = coverIdx ? pointInPolyIndex(coverIdx, mx, my) : false;
    let cost = timeS;
    const offroadRefTime = len / mover.vOffroad;
    if (modeId === "cross_country") {
      // По пересечённой местности: дорога всегда дороже бездорожья
      cost = Math.max(timeS * 2.8, offroadRefTime * 1.8);
    } else if (avoidRoads) {
      // Тактическое правило ИИ наступающего у контакта (< 2000 м от Known противника или AO):
      // открытая дорога всегда дороже открытой местности на 50%
      cost = inCov ? timeS : Math.max(timeS * 2.2, offroadRefTime * 1.5);
      if (preferCover && !inCov) cost += exposureWeight * offroadRefTime;
    } else if (preferCover && !inCov && modeId !== "roads_only") {
      // В режиме fastest с preferCover (например stealth/contact) учитываем небольшую открытость, но не ломаем время
      cost += exposureWeight * 0.35 * (len / mover.vOffroad);
    }
    return roadCrossing
      ? { timeS, cost, surface, gainM: sl.gainM, coverFrac: inCov ? 1 : 0, crossing: roadCrossing }
      : { timeS, cost, surface, gainM: sl.gainM, coverFrac: inCov ? 1 : 0 };
  };

  // ------------------------------------------------------------------ сборка объединённого графа (дороги + решётка)
  // node: { x, y, tag: "start"|"goal"|"road"|"portal"|"lattice" }
  const nodes = [];
  const adj = [];
  const addNode = (x, y, tag) => {
    const id = nodes.length;
    nodes.push({ x, y, tag });
    adj.push([]);
    return id;
  };
  const linkEdge = (u, v, kind, surface, len, timeS, cost, gainM, coverFrac, crossing = null) => {
    const e1 = crossing ? { to: v, kind, surface, len, timeS, cost, gainM, coverFrac, crossing } : { to: v, kind, surface, len, timeS, cost, gainM, coverFrac };
    const e2 = crossing ? { to: u, kind, surface, len, timeS, cost, gainM, coverFrac, crossing } : { to: u, kind, surface, len, timeS, cost, gainM, coverFrac };
    adj[u].push(e1);
    adj[v].push(e2);
  };

  const START_ID = addNode(S.x, S.y, "start");
  const GOAL_ID = addNode(Gt.x, Gt.y, "goal");

  // 1. Включаем дорожный граф (в расширенном коридоре вокруг S..Gt, чтобы длинные асфальтовые объезды всегда были доступны)
  const padRoad = Math.max(1200, Math.min(6000, D * 2.0));
  const roadMinE = Math.min(oe, goalU.e) - padRoad;
  const roadMaxE = Math.max(oe, goalU.e) + padRoad;
  const roadMinN = Math.min(on, goalU.n) - padRoad;
  const roadMaxN = Math.max(on, goalU.n) + padRoad;

  const roadNodeToLocal = new Map(); // roadGraphNodeIdx -> unified node id
  const includedRoadEdges = new Set();

  if (roadGraph && roadGraph.edges.length > 0) {
    for (let ri = 0; ri < roadGraph.nodes.length; ri++) {
      const rn = roadGraph.nodes[ri];
      if (rn.e < roadMinE || rn.e > roadMaxE || rn.n < roadMinN || rn.n > roadMaxN) continue;
      roadNodeToLocal.set(ri, addNode(rn.e - oe, rn.n - on, "road"));
    }

    // Порталы входа (S -> ближайшие дороги) и выхода (Gt -> ближайшие дороги)
    const maxPortalDist = modeId === "roads_only" ? Math.max(4000, D * 1.5) : Math.max(800, Math.min(3000, D * 1.2));
    const startHits = projectPointToRoads(roadGraph, oe, on, maxPortalDist, 4);
    const goalHits = projectPointToRoads(roadGraph, goalU.e, goalU.n, maxPortalDist, 4);

    // Собираем разбиения дорожных рёбер от порталов
    const edgePortals = new Map(); // edgeId -> [{ t, localId }]
    const attachPortal = (endpointId, endpointXY, hit) => {
      const ed = roadGraph.edges[hit.edgeId];
      // Убедимся, что оба конца ребра есть в локальном графе
      if (!roadNodeToLocal.has(ed.u)) {
        const ru = roadGraph.nodes[ed.u];
        roadNodeToLocal.set(ed.u, addNode(ru.e - oe, ru.n - on, "road"));
      }
      if (!roadNodeToLocal.has(ed.v)) {
        const rv = roadGraph.nodes[ed.v];
        roadNodeToLocal.set(ed.v, addNode(rv.e - oe, rv.n - on, "road"));
      }
      const px = hit.e - oe; const py = hit.n - on;
      let portalId;
      if (hit.t <= 1e-4) portalId = roadNodeToLocal.get(ed.u);
      else if (hit.t >= 1 - 1e-4) portalId = roadNodeToLocal.get(ed.v);
      else {
        portalId = addNode(px, py, "portal");
        let list = edgePortals.get(hit.edgeId);
        if (!list) { list = []; edgePortals.set(hit.edgeId, list); }
        list.push({ t: hit.t, localId: portalId });
      }
      const cLen = Math.hypot(px - endpointXY.x, py - endpointXY.y);
      if (cLen < 0.25) {
        linkEdge(endpointId, portalId, "road", ed.surface, cLen, 0, 0, 0, 0);
      } else {
        const ev = evalOffroadEdge(endpointXY.x, endpointXY.y, px, py, cLen);
        if (ev) linkEdge(endpointId, portalId, "cross_country", ev.surface, cLen, ev.timeS, ev.cost, ev.gainM, ev.coverFrac, ev.crossing ?? null);
      }
    };

    for (const h of startHits) attachPortal(START_ID, S, h);
    for (const h of goalHits) attachPortal(GOAL_ID, Gt, h);

    // Добавляем все дорожные рёбра (с учётом портальных разбиений)
    for (let ei = 0; ei < roadGraph.edges.length; ei++) {
      const ed = roadGraph.edges[ei];
      const lu = roadNodeToLocal.get(ed.u);
      const lv = roadNodeToLocal.get(ed.v);
      if (lu === undefined || lv === undefined) continue;
      includedRoadEdges.add(ei);
      const portals = edgePortals.get(ei);
      if (!portals || portals.length === 0) {
        const nu = nodes[lu]; const nv = nodes[lv];
        const ev = evalRoadEdge(nu.x, nu.y, nv.x, nv.y, ed.len, ed.surface, ed.bridge, ed);
        if (ev) linkEdge(lu, lv, "road", ed.surface, ed.len, ev.timeS, ev.cost, ev.gainM, ev.coverFrac, ev.crossing ?? null);
      } else {
        portals.sort((a, b) => a.t - b.t);
        let prevId = lu;
        for (let k = 0; k < portals.length; k++) {
          const curId = portals[k].localId;
          if (curId === prevId) continue;
          const na = nodes[prevId]; const nb = nodes[curId];
          const segLen = Math.hypot(nb.x - na.x, nb.y - na.y);
          if (segLen >= 0.1) {
            const ev = evalRoadEdge(na.x, na.y, nb.x, nb.y, segLen, ed.surface, ed.bridge, ed);
            if (ev) linkEdge(prevId, curId, "road", ed.surface, segLen, ev.timeS, ev.cost, ev.gainM, ev.coverFrac, ev.crossing ?? null);
          }
          prevId = curId;
        }
        if (prevId !== lv) {
          const na = nodes[prevId]; const nb = nodes[lv];
          const segLen = Math.hypot(nb.x - na.x, nb.y - na.y);
          if (segLen >= 0.1) {
            const ev = evalRoadEdge(na.x, na.y, nb.x, nb.y, segLen, ed.surface, ed.bridge);
            if (ev) linkEdge(prevId, lv, "road", ed.surface, segLen, ev.timeS, ev.cost, ev.gainM, ev.coverFrac, ev.crossing ?? null);
          }
        }
      }
    }
  }

  // 2. Внедорожная решётка (для всех режимов, кроме roads_only)
  let cell = 0;
  if (modeId !== "roads_only") {
    // Прямая внедорожная дуга S -> Gt (чтобы короткие открытые маршруты были точны и мгновенны)
    const directEv = evalOffroadEdge(S.x, S.y, Gt.x, Gt.y, D);
    if (directEv) {
      linkEdge(START_ID, GOAL_ID, "cross_country", directEv.surface, D, directEv.timeS, directEv.cost, directEv.gainM, directEv.coverFrac, directEv.crossing ?? null);
    }

    // Размер ячейки решётки: адаптивный, целевое число узлов ~400..1200
    const padOff = Math.max(80, Math.min(600, D * 0.35));
    let minX = Math.min(S.x, Gt.x) - padOff;
    let maxX = Math.max(S.x, Gt.x) + padOff;
    let minY = Math.min(S.y, Gt.y) - padOff;
    let maxY = Math.max(S.y, Gt.y) + padOff;
    const spanX = Math.max(1, maxX - minX);
    const spanY = Math.max(1, maxY - minY);
    const autoCell = Math.max(20, Math.ceil(Math.sqrt((spanX * spanY) / 700)));
    cell = Number(req.cellM) > 0 ? Number(req.cellM) : autoCell;
    // Ограничение сверху на число узлов решётки (<= 1600) для бюджета времени хода
    while (((spanX / cell) + 1) * ((spanY / cell) + 1) > 1600) cell = Math.ceil(cell * 1.25);

    const cols = Math.max(2, Math.floor(spanX / cell) + 1);
    const rows = Math.max(2, Math.floor(spanY / cell) + 1);
    const latIds = new Int32Array(cols * rows).fill(-1);

    for (let r = 0; r < rows; r++) {
      const y = minY + r * cell;
      for (let c = 0; c < cols; c++) {
        const x = minX + c * cell;
        if (waterIndex && riverWater.length > 0) {
          const hits = findCrossedWater(waterIndex, oe + x, on + y, oe + x, on + y);
          if (hits && hits.some((h) => h.seg.polygonRiverBarrier
            && !(swimAllowed && isWaterSwimmableForProfile(h.seg, mover.id))
            && blockedPtByRiver(x, y))) continue;
        } else if (rivers.length > 0 && blockedPtByRiver(x, y)) continue;
        latIds[r * cols + c] = addNode(x, y, "lattice");
      }
    }

    // 8-связность решётки
    const dirs = [[1, 0], [0, 1], [1, 1], [1, -1]];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const u = latIds[r * cols + c];
        if (u < 0) continue;
        const nu = nodes[u];
        for (let d = 0; d < dirs.length; d++) {
          const nc = c + dirs[d][0]; const nr = r + dirs[d][1];
          if (nc < 0 || nc >= cols || nr < 0 || nr >= rows) continue;
          const v = latIds[nr * cols + nc];
          if (v < 0) continue;
          const nv = nodes[v];
          const len = Math.hypot(nv.x - nu.x, nv.y - nu.y);
          const ev = evalOffroadEdge(nu.x, nu.y, nv.x, nv.y, len);
          if (ev) linkEdge(u, v, "cross_country", ev.surface, len, ev.timeS, ev.cost, ev.gainM, ev.coverFrac, ev.crossing ?? null);
        }
      }
    }

    // Связь S и Gt с ближайшими узлами решётки
    const connectToLattice = (ptId, px, py) => {
      const c0 = clamp(Math.round((px - minX) / cell), 0, cols - 1);
      const r0 = clamp(Math.round((py - minY) / cell), 0, rows - 1);
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          const c = c0 + dc; const r = r0 + dr;
          if (c < 0 || c >= cols || r < 0 || r >= rows) continue;
          const v = latIds[r * cols + c];
          if (v < 0) continue;
          const nv = nodes[v];
          const len = Math.hypot(nv.x - px, nv.y - py);
          if (len < 0.25) { linkEdge(ptId, v, "cross_country", "open_field", len, 0, 0, 0, 0); continue; }
          const ev = evalOffroadEdge(px, py, nv.x, nv.y, len);
          if (ev) linkEdge(ptId, v, "cross_country", ev.surface, len, ev.timeS, ev.cost, ev.gainM, ev.coverFrac, ev.crossing ?? null);
        }
      }
    };
    connectToLattice(START_ID, S.x, S.y);
    connectToLattice(GOAL_ID, Gt.x, Gt.y);

    // Коннекторы между дорожным графом и внедорожной решёткой (по ближайшей ячейке к вершинам дорог)
    if (roadNodeToLocal.size > 0) {
      for (const localRoadId of roadNodeToLocal.values()) {
        const rn = nodes[localRoadId];
        if (rn.x < minX - cell || rn.x > maxX + cell || rn.y < minY - cell || rn.y > maxY + cell) continue;
        const c = clamp(Math.round((rn.x - minX) / cell), 0, cols - 1);
        const r = clamp(Math.round((rn.y - minY) / cell), 0, rows - 1);
        const v = latIds[r * cols + c];
        if (v < 0) continue;
        const nv = nodes[v];
        const len = Math.hypot(nv.x - rn.x, nv.y - rn.y);
        if (len > cell * 1.6) continue;
        const ev = evalOffroadEdge(rn.x, rn.y, nv.x, nv.y, len);
        if (ev) linkEdge(localRoadId, v, "cross_country", ev.surface, len, ev.timeS, ev.cost, ev.gainM, ev.coverFrac, ev.crossing ?? null);
      }
    }
  }


  // 3. Порталы переправ через водные преграды (мосты, броды, динамические понтоны/паромы/ТММ)
  if (waterIndex && usableCrossings.length > 0) {
    const connectPortalToGraph = (pid, px, py) => {
      // Прямая связь со стартом и финишем, если на одном берегу
      const dS = Math.hypot(px - S.x, py - S.y);
      if (dS < 0.25) linkEdge(pid, START_ID, "cross_country", "open_field", dS, 0, 0, 0, 0);
      else {
        const evS = evalOffroadEdge(px, py, S.x, S.y, dS);
        if (evS) linkEdge(pid, START_ID, "cross_country", evS.surface, dS, evS.timeS, evS.cost, evS.gainM, evS.coverFrac, evS.crossing ?? null);
      }
      const dG = Math.hypot(px - Gt.x, py - Gt.y);
      if (dG < 0.25) linkEdge(pid, GOAL_ID, "cross_country", "open_field", dG, 0, 0, 0, 0);
      else {
        const evG = evalOffroadEdge(px, py, Gt.x, Gt.y, dG);
        if (evG) linkEdge(pid, GOAL_ID, "cross_country", evG.surface, dG, evG.timeS, evG.cost, evG.gainM, evG.coverFrac, evG.crossing ?? null);
      }
      // Связь с ближайшими дорожными и решёточными вершинами
      const maxR = Math.max(cell * 3.0, 350);
      const maxR2 = maxR * maxR;
      const cands = [];
      for (let ni = 2; ni < nodes.length; ni++) {
        if (ni === pid) continue;
        const nd = nodes[ni];
        if (nd.tag === "crossing") continue;
        const dx = nd.x - px; const dy = nd.y - py;
        const d2 = dx * dx + dy * dy;
        if (d2 <= maxR2) cands.push({ ni, d2 });
      }
      cands.sort((a, b) => a.d2 - b.d2);
      const lim = Math.min(8, cands.length);
      for (let k = 0; k < lim; k++) {
        const ni = cands[k].ni;
        const len = Math.sqrt(cands[k].d2);
        if (len < 0.25) {
          linkEdge(pid, ni, "cross_country", "open_field", len, 0, 0, 0, 0);
        } else {
          const ev = evalOffroadEdge(px, py, nodes[ni].x, nodes[ni].y, len);
          if (ev) linkEdge(pid, ni, "cross_country", ev.surface, len, ev.timeS, ev.cost, ev.gainM, ev.coverFrac, ev.crossing ?? null);
        }
      }
    };

    for (let ci = 0; ci < usableCrossings.length; ci++) {
      const c = usableCrossings[ci];
      const portals = riverWater.length > 0
        ? resolveRiverCrossingPortals(c, waterIndex, zone, hemisphere)
        : resolveCrossingPortals(c, waterIndex, zone, hemisphere);
      if (!portals) continue;
      const ax = portals.entry.e - oe; const ay = portals.entry.n - on;
      const bx = portals.exit.e - oe; const by = portals.exit.n - on;
      const uEntry = addNode(ax, ay, "crossing");
      const uExit = addNode(bx, by, "crossing");
      const cLen = Math.max(4, Math.hypot(bx - ax, by - ay));
      const isRoadLike = c.type === "bridge" || c.type === "pontoon" || c.type === "avlb";
      const cKind = isRoadLike ? "road" : "cross_country";
      const cSurf = c.surface ?? (isRoadLike ? "asphalt" : "dirt_road");
      const spd = c.type === "ferry"
        ? 3.0
        : isRoadLike
          ? computeRoadSpeedMps(mover, cSurf, groundState, 1)
          : Math.max(0.3, mover.vOffroad * (WATER_LIMITS.estimatedFord?.fordSpeedFactor ?? 0.35));
      const waitTimeS = Number.isFinite(c.waitTimeS) && c.waitTimeS >= 0
        ? c.waitTimeS
        : (Number.isFinite(c.throughput) && c.throughput > 0 ? r1(3600 / c.throughput) : 0);
      const timeS = cLen / spd + waitTimeS;
      const meta = {
        id: c.id,
        type: c.type,
        labelRu: c.labelRu ?? CROSSING_TYPE_LABELS_RU[c.type] ?? CROSSING_TYPE_LABELS_RU.crossing,
        waitTimeS,
        capacityT: c.capacityT ?? null,
        throughput: c.throughput ?? null,
      };
      linkEdge(uEntry, uExit, cKind, cSurf, cLen, timeS, timeS, 0, 0, meta);
      connectPortalToGraph(uEntry, ax, ay);
      connectPortalToGraph(uExit, bx, by);
    }
  }

  // ------------------------------------------------------------------ A* поиск минимального времени
  const N = nodes.length;
  const gScore = new Float64Array(N).fill(Infinity);
  const parentNode = new Int32Array(N).fill(-1);
  const parentEdge = new Array(N).fill(null);
  const closed = new Uint8Array(N);

  // Допустимая эвристика: расстояние / максимальная возможная скорость на карте
  const vMaxHeuristic = Math.max(mover.vAsphalt, mover.vOffroad) * 1.01;
  const hCost = (id) => Math.hypot(Gt.x - nodes[id].x, Gt.y - nodes[id].y) / vMaxHeuristic;

  const heap = new MinHeap();
  gScore[START_ID] = 0;
  heap.push(hCost(START_ID), START_ID);

  let found = false;
  while (heap.size > 0) {
    const u = heap.pop();
    if (closed[u]) continue;
    if (u === GOAL_ID) { found = true; break; }
    closed[u] = 1;
    const gU = gScore[u];
    const edgesU = adj[u];
    for (let i = 0; i < edgesU.length; i++) {
      const e = edgesU[i];
      const v = e.to;
      if (closed[v]) continue;
      const cand = gU + e.cost;
      if (cand + 1e-9 < gScore[v]) {
        gScore[v] = cand;
        parentNode[v] = u;
        parentEdge[v] = e;
        heap.push(cand + hCost(v), v);
      }
    }
  }

  if (!found) return fail(modeId === "roads_only" ? "no connected road route" : "no passable path");

  // Восстановление пути
  const chainNodes = [];
  const chainEdges = [];
  for (let cur = GOAL_ID; cur !== -1; cur = parentNode[cur]) {
    chainNodes.push(cur);
    if (parentEdge[cur]) chainEdges.push(parentEdge[cur]);
  }
  chainNodes.reverse();
  chainEdges.reverse();

  // Сглаживание ТОЛЬКО внедорожных пролётов (дорожные вершины не трогаем — сохраняем точность полилиний дорог!)
  const finalSteps = [];
  let idx = 0;
  while (idx < chainEdges.length) {
    const e0 = chainEdges[idx];
    if (e0.kind === "road" || e0.crossing) {
      const a = nodes[chainNodes[idx]];
      const b = nodes[chainNodes[idx + 1]];
      finalSteps.push({
        a, b, kind: e0.kind, surface: e0.surface, len: e0.len, timeS: e0.timeS, gainM: e0.gainM, coverFrac: e0.coverFrac,
        ...(e0.crossing ? { crossing: e0.crossing } : {}),
      });
      idx++;
      continue;
    }
    // Собираем непрерывный внедорожный пролёт
    let endIdx = idx;
    while (endIdx < chainEdges.length && chainEdges[endIdx].kind !== "road" && !chainEdges[endIdx].crossing) endIdx++;
    // Жадное спрямление внутри [idx .. endIdx]
    let cur = idx;
    while (cur < endIdx) {
      let bestNext = cur + 1;
      let sumCost = chainEdges[cur].cost;
      let bestEv = null;
      const a = nodes[chainNodes[cur]];
      for (let nxt = cur + 2; nxt <= endIdx; nxt++) {
        sumCost += chainEdges[nxt - 1].cost;
        const b = nodes[chainNodes[nxt]];
        const cLen = Math.hypot(b.x - a.x, b.y - a.y);
        const ev = evalOffroadEdge(a.x, a.y, b.x, b.y, cLen);
        if (ev && ev.cost <= sumCost + 1e-6) {
          bestNext = nxt;
          bestEv = { len: cLen, ...ev };
        }
      }
      if (bestEv) {
        finalSteps.push({
          a, b: nodes[chainNodes[bestNext]],
          kind: "cross_country", surface: bestEv.surface,
          len: bestEv.len, timeS: bestEv.timeS, gainM: bestEv.gainM, coverFrac: bestEv.coverFrac,
          ...(bestEv.crossing ? { crossing: bestEv.crossing } : {}),
        });
      } else {
        const ce = chainEdges[cur];
        finalSteps.push({
          a, b: nodes[chainNodes[cur + 1]],
          kind: "cross_country", surface: ce.surface,
          len: ce.len, timeS: ce.timeS, gainM: ce.gainM, coverFrac: ce.coverFrac,
        });
      }
      cur = bestNext;
    }
    idx = endIdx;
  }

  // Сборка выходных точек, сегментов, ETA и разбивки
  const waypoints = [];
  const rawSegSteps = [];
  let totalDistM = 0; let totalTimeS = 0; let elevGainM = 0; let coveredDistM = 0;
  let roadDistM = 0; let offroadDistM = 0;
  const usedCrossings = [];
  const usedCrossIds = new Set();
  const crossedObstacles = [];

  for (let i = 0; i < finalSteps.length; i++) {
    const st = finalSteps[i];
    if (st.len < 1e-6) continue;
    const wpA = waypoints.length > 0 ? waypoints[waypoints.length - 1] : makeWaypoint(oe + st.a.x, on + st.a.y, zone, hemisphere, elevUtm);
    if (waypoints.length === 0) waypoints.push(wpA);
    const wpB = makeWaypoint(oe + st.b.x, on + st.b.y, zone, hemisphere, elevUtm);
    waypoints.push(wpB);
    rawSegSteps.push({
      from: wpA, to: wpB, kind: st.kind, surface: st.surface, lengthM: st.len, timeS: st.timeS,
      ...(st.crossing ? { crossing: st.crossing } : {}),
    });
    if (st.crossing && !usedCrossIds.has(st.crossing.id)) {
      usedCrossIds.add(st.crossing.id);
      usedCrossings.push({ ...st.crossing });
      crossedObstacles.push({ id: st.crossing.id, kind: st.crossing.type, action: "cross" });
    }
    totalDistM += st.len;
    totalTimeS += st.timeS;
    elevGainM += st.gainM;
    coveredDistM += st.len * st.coverFrac;
    if (st.kind === "road") roadDistM += st.len; else offroadDistM += st.len;
  }

  if (waypoints.length === 0) {
    waypoints.push(makeWaypoint(oe, on, zone, hemisphere, elevUtm));
  }

  const segments = mergeStyledSegments(rawSegSteps);
  const { breakdown, breakdownRu } = formatRouteBreakdown(segments);
  const eta = computeRouteEta(totalTimeS, turnDurationMin);
  const exposedDistanceM = Math.max(0, totalDistM - coveredDistM);

  let fuelLiters = 0;
  let fatigueDelta = 0;
  if (mover.isVehicle) {
    const fRoad = mover.p.kinematics?.fuelLitersPerKmRoad ?? 0.8;
    const fOff = mover.p.kinematics?.fuelLitersPerKmOffroad ?? 1.4;
    const fClimb = mover.p.kinematics?.fuelLitersPerMClimbPerTonne ?? 0.009;
    const tonnes = (mover.loadInfo?.totalMassKg ?? mover.p.massKg ?? 10000) / 1000;
    fuelLiters = r2((roadDistM / 1000) * fRoad + (offroadDistM / 1000) * fOff + elevGainM * fClimb * tonnes);
  } else {
    const inf = PROFILES.infantry ?? {};
    fatigueDelta = r2((totalDistM / 100) * (inf.fatiguePer100m ?? 0.4) + elevGainM * (inf.fatiguePerMClimb ?? 0.25));
  }

  return {
    found: true,
    routeMode: modeCfg.id,
    routeModeLabel: modeCfg.label,
    profileId: mover.id,
    moverClass: mover.moverClass,
    groundState,
    preferCover,
    waypoints,
    points: waypoints,
    segments,
    totalDistanceM: r1(totalDistM),
    totalTimeS: r1(totalTimeS),
    etaSec: r1(totalTimeS),
    etaMinutes: eta.minutes,
    etaTurns: eta.turns,
    eta,
    breakdown,
    breakdownRu,
    crossedFences: [],
    usedCrossings,
    crossedObstacles,
    bypassedObstacles: [],
    coverFraction: totalDistM > 0 ? coveredDistM / totalDistM : 0,
    exposedDistanceM: r1(exposedDistanceM),
    coveredDistanceM: r1(coveredDistM),
    fuelLiters,
    fatigueDelta,
    elevationGainM: r1(elevGainM),
    clearanceRadiusM: mover.clearanceM,
    speedMps: totalTimeS > 0 ? r2(totalDistM / totalTimeS) : mover.vOffroad,
    cellM: cell,
    ...(mover.loadInfo ? {
      payloadKg: mover.loadInfo.payloadKg,
      loadRatio: mover.loadInfo.loadRatio,
      totalMassKg: mover.loadInfo.totalMassKg,
      baseMassKg: mover.loadInfo.baseMassKg,
      overloaded: mover.loadInfo.overloaded,
      driveType: mover.loadInfo.driveType,
      effectiveMaxClimbDeg: mover.loadInfo.effectiveMaxClimbDeg,
      effectiveMaxSideSlopeDeg: mover.loadInfo.effectiveMaxSideSlopeDeg,
    } : {}),
  };
}

/**
 * Честное планирование маршрута по минимальному времени движения.
 * Поддерживает 4 режима: fastest («Быстрейший»), roads_only («Только по дорогам»),
 * cross_country («По пересечённой местности»), manual («Вручную»).
 */
export function planFastestRoute(req = {}) {
  const modeId = normalizeRouteMode(req.routeMode ?? req.mode);
  const turnDurationMin = Number(req.turnDurationMin) > 0 ? Number(req.turnDurationMin) : DEFAULT_TURN_DURATION_MIN;

  if (modeId !== "manual") {
    return planSingleLeg(req, modeId);
  }

  // Режим «Вручную»: последовательность пользовательских точек (start -> waypoints -> goal)
  const rawPts = [];
  if (req.start) rawPts.push(req.start);
  if (Array.isArray(req.waypoints)) {
    for (const w of req.waypoints) if (w) rawPts.push(w);
  }
  if (req.goal) rawPts.push(req.goal);

  if (rawPts.length < 2) {
    return planSingleLeg({ ...req, routeMode: "fastest" }, "fastest");
  }

  const defaultLegMode = req.straightLegs === true || String(req.legMode ?? req.subMode ?? "").toLowerCase() === "straight"
    ? "straight"
    : normalizeRouteMode(req.legMode ?? req.subMode ?? "fastest");

  const allWaypoints = [];
  const allSegments = [];
  let totalDistM = 0; let totalTimeS = 0; let elevGainM = 0; let coveredDistM = 0;
  let fuelLiters = 0; let fatigueDelta = 0;
  let lastLeg = null;

  for (let i = 0; i + 1 < rawPts.length; i++) {
    const a = rawPts[i]; const b = rawPts[i + 1];
    const legMode = (b && b.straight === true) || (a && a.straightNext === true)
      ? "straight"
      : (b && b.mode) ? (String(b.mode).toLowerCase() === "straight" ? "straight" : normalizeRouteMode(b.mode))
      : defaultLegMode;
    const leg = planSingleLeg({ ...req, start: a, goal: b }, legMode);
    if (!leg.found) {
      return { ...leg, routeMode: "manual", routeModeLabel: ROUTE_MODES.manual.label };
    }
    lastLeg = leg;
    if (allWaypoints.length === 0) allWaypoints.push(...leg.waypoints);
    else allWaypoints.push(...leg.waypoints.slice(1));
    allSegments.push(...leg.segments);
    totalDistM += leg.totalDistanceM;
    totalTimeS += leg.totalTimeS;
    elevGainM += leg.elevationGainM;
    coveredDistM += leg.coveredDistanceM;
    fuelLiters += leg.fuelLiters;
    fatigueDelta += leg.fatigueDelta;
  }

  // Объединяем соседние однородные сегменты на стыках участков
  const merged = [];
  for (const s of allSegments) {
    const prev = merged.length > 0 ? merged[merged.length - 1] : null;
    if (prev && prev.kind === s.kind && prev.surface === s.surface && (prev.crossing?.id ?? null) === (s.crossing?.id ?? null)) {
      prev.points.push(...s.points.slice(1));
      prev.lengthM = r1(prev.lengthM + s.lengthM);
      prev.timeS = r1(prev.timeS + s.timeS);
      prev.durationMin = r2(prev.timeS / 60);
      prev.speedMps = prev.timeS > 0 ? r2(prev.lengthM / prev.timeS) : 0;
    } else {
      merged.push({ ...s, points: [...s.points] });
    }
  }

  const { breakdown, breakdownRu } = formatRouteBreakdown(merged);
  const eta = computeRouteEta(totalTimeS, turnDurationMin);
  const exposedDistanceM = Math.max(0, totalDistM - coveredDistM);

  return {
    ...lastLeg,
    found: true,
    routeMode: "manual",
    routeModeLabel: ROUTE_MODES.manual.label,
    legMode: defaultLegMode,
    waypoints: allWaypoints,
    points: allWaypoints,
    segments: merged,
    totalDistanceM: r1(totalDistM),
    totalTimeS: r1(totalTimeS),
    etaSec: r1(totalTimeS),
    etaMinutes: eta.minutes,
    etaTurns: eta.turns,
    eta,
    breakdown,
    breakdownRu,
    coverFraction: totalDistM > 0 ? coveredDistM / totalDistM : 0,
    exposedDistanceM: r1(exposedDistanceM),
    coveredDistanceM: r1(coveredDistM),
    fuelLiters: r2(fuelLiters),
    fatigueDelta: r2(fatigueDelta),
    elevationGainM: r1(elevGainM),
    speedMps: totalTimeS > 0 ? r2(totalDistM / totalTimeS) : (lastLeg?.speedMps ?? 1),
  };
}
