// Непрерывная метрическая маршрутизация в координатах UTM/MGRS (без гексов и без сеточной привязки результата).
// Препятствия: здания (полигоны + радиус зазора объекта), заборы/стены, реки (только мосты/броды),
// железные дороги и насыпи (техника — только через переезд), крутые склоны по DEM.
// Поиск: граф видимости по вершинам расширенных препятствий + детерминированная решётка точек для рельефа/укрытий,
// поиск A* / Дейкстра по времени (или по времени с весом открытости при preferCover), затем спрямление пути.
// Полностью детерминировано.

import { readFileSync } from "node:fs";
import { withHemisphere, resolveHemisphere, describePosition, toUtm, utmToLatLon, latLonToUtm } from "./mgrs.js";

import { computeMaxSpeedMps, createPhysicalEntity } from "./physics_model.js";
import { effectiveVehicleMass } from "./physical_los.js";
import { reliefGridSampler } from "./pathfinding_relief_grid.js";
import {
  ROUTE_MODES, ROUTE_LEG_MODES, ROUTE_MODE_IDS, ROUTE_MODE_ALIASES, ROUTE_SURFACE_STYLES, SURFACE_BREAKDOWN_LABELS_RU,
  DEFAULT_TURN_DURATION_MIN, planFastestRoute, isKnownRouteMode, normalizeRouteMode, formatRouteBreakdown,
  computeRouteEta, getRoadGraph, registerCrossing, removeCrossing, listCrossings,
  getAmphibiousProfile, isWaterSwimmableForProfile,
} from "./fastest_route.js";
import { resolvePlannerCrossingView, applyKnownCrossingView } from "./battle_terrain_water.js";
export {
  ROUTE_MODES, ROUTE_LEG_MODES, ROUTE_MODE_IDS, ROUTE_MODE_ALIASES, ROUTE_SURFACE_STYLES, SURFACE_BREAKDOWN_LABELS_RU,
  DEFAULT_TURN_DURATION_MIN, planFastestRoute, isKnownRouteMode, normalizeRouteMode, formatRouteBreakdown,
  computeRouteEta, getRoadGraph, registerCrossing, removeCrossing, listCrossings,
  getAmphibiousProfile, isWaterSwimmableForProfile,
};

const PROFILES = JSON.parse(readFileSync(new URL("../data/physical_profiles.json", import.meta.url), "utf8"));
const PF = PROFILES.pathfinding ?? {};
const EPS = 1e-7;
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const DEG = Math.PI / 180;

// ------------------------------------------------------------------ геометрия

function normPos(pos, context = null) {
  pos = withHemisphere(pos, context);
  if (pos && typeof pos === "object" && !pos.utm && !pos.pose
      && typeof pos.easting === "number" && typeof pos.northing === "number" && pos.zone !== undefined
      && typeof pos.eastingM !== "number") {
    pos = { zone: pos.zone, hemisphere: resolveHemisphere(pos), eastingM: pos.easting, northingM: pos.northing };
  }
  return toUtm(pos);
}

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function computeBounds(pts) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
  }
  // Точные границы задают область поиска; отсечение использует небольшой запас.
  return { minX, maxX, minY, maxY };
}

function orient(a, b, c) { return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x); }

function onSeg(a, b, p) {
  return Math.min(a.x, b.x) - EPS <= p.x && p.x <= Math.max(a.x, b.x) + EPS
    && Math.min(a.y, b.y) - EPS <= p.y && p.y <= Math.max(a.y, b.y) + EPS;
}

function segmentsIntersect(a, b, c, d) {
  const o1 = orient(a, b, c); const o2 = orient(a, b, d);
  const o3 = orient(c, d, a); const o4 = orient(c, d, b);
  if (((o1 > EPS && o2 < -EPS) || (o1 < -EPS && o2 > EPS)) && ((o3 > EPS && o4 < -EPS) || (o3 < -EPS && o4 > EPS))) return true;
  if (Math.abs(o1) <= EPS && onSeg(a, b, c)) return true;
  if (Math.abs(o2) <= EPS && onSeg(a, b, d)) return true;
  if (Math.abs(o3) <= EPS && onSeg(c, d, a)) return true;
  if (Math.abs(o4) <= EPS && onSeg(c, d, b)) return true;
  return false;
}

/** Параметр t вдоль ab пересечения с cd, либо null. Для коллинеарных — null (касание обрабатывается выборкой). */
function intersectionT(a, b, c, d) {
  const rx = b.x - a.x; const ry = b.y - a.y;
  const sx = d.x - c.x; const sy = d.y - c.y;
  const den = rx * sy - ry * sx;
  if (Math.abs(den) < 1e-12) return null;
  const cx = c.x - a.x; const cy = c.y - a.y;
  const t = (cx * sy - cy * sx) / den;
  const u = (cx * ry - cy * rx) / den;
  if (t < -EPS || t > 1 + EPS || u < -EPS || u > 1 + EPS) return null;
  return Math.min(1, Math.max(0, t));
}

// Быстрое отсечение; вблизи порога используем исходное Math.hypot.
function cmpXY(ex, ey, limit, inclusive) {
  const d2 = ex * ex + ey * ey;
  const l2 = limit * limit;
  if (limit >= 0) {
    if (d2 < l2 * 0.999999999) return true;
    if (d2 > l2 * 1.000000001) return false;
  }
  const d = Math.hypot(ex, ey);
  return inclusive ? d <= limit : d < limit;
}

function pointSegCmp(px, py, a, b, limit, inclusive) {
  const dx = b.x - a.x; const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((px - a.x) * dx + (py - a.y) * dy) / l2 : 0;
  t = Math.min(1, Math.max(0, t));
  return cmpXY(px - (a.x + t * dx), py - (a.y + t * dy), limit, inclusive);
}

function pointInPoly(p, poly) {
  const px = p.x; const py = p.y;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]; const b = poly[j];
    const dx = b.x - a.x; const dy = b.y - a.y;
    const l2 = dx * dx + dy * dy;
    let t = l2 > 0 ? ((px - a.x) * dx + (py - a.y) * dy) / l2 : 0;
    t = Math.min(1, Math.max(0, t));
    const ex = px - (a.x + t * dx);
    const ey = py - (a.y + t * dy);
    if (Math.abs(ex) <= 2 * EPS && Math.abs(ey) <= 2 * EPS && Math.hypot(ex, ey) <= EPS) return true; // граница считается внутри
    if ((a.y > py) !== (b.y > py)) {
      const x = a.x + ((py - a.y) * (b.x - a.x)) / (b.y - a.y);
      if (px < x) inside = !inside;
    }
  }
  return inside;
}

function segSegDistLt(a, b, c, d, limit) {
  if (segmentsIntersect(a, b, c, d)) return 0 < limit;
  return pointSegCmp(a.x, a.y, c, d, limit, false)
    || pointSegCmp(b.x, b.y, c, d, limit, false)
    || pointSegCmp(c.x, c.y, a, b, limit, false)
    || pointSegCmp(d.x, d.y, a, b, limit, false);
}

function segPolyDistLt(a, b, poly, limit) {
  if (pointInPoly(a, poly) || pointInPoly(b, poly)) return 0 < limit;
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const c = poly[i];
    const d = poly[(i + 1) % n];
    if (segSegDistLt(a, b, c, d, limit)) return true;
  }
  return false;
}

function polylineWithin(p, line, limit) {
  for (let i = 0; i + 1 < line.length; i++) {
    if (pointSegCmp(p.x, p.y, line[i], line[i + 1], limit, true)) return true;
  }
  return false;
}

function convexHull(pts) {
  const p = [...pts].sort((a, b) => a.x - b.x || a.y - b.y);
  if (p.length <= 2) return p;
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower = [];
  for (const q of p) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop(); lower.push(q); }
  const upper = [];
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop(); upper.push(q); }
  lower.pop(); upper.pop();
  return lower.concat(upper);
}

/** Расширение выпуклого полигона на r со скруглёнными углами (описанный многоугольник => зазор не меньше r). */
function offsetConvex(poly, r, arcStepDeg = 15) {
  const hull = convexHull(poly);
  if (r <= 0) return hull;
  let area = 0;
  for (let i = 0; i < hull.length; i++) { const a = hull[i]; const b = hull[(i + 1) % hull.length]; area += a.x * b.y - b.x * a.y; }
  const h = area < 0 ? [...hull].reverse() : hull;
  const n = h.length;
  const out = [];
  const rr = r / Math.cos((arcStepDeg * DEG) / 2);
  for (let i = 0; i < n; i++) {
    const prev = h[(i - 1 + n) % n]; const cur = h[i]; const next = h[(i + 1) % n];
    let a1 = Math.atan2(cur.y - prev.y, cur.x - prev.x) - Math.PI / 2;
    let a2 = Math.atan2(next.y - cur.y, next.x - cur.x) - Math.PI / 2;
    let delta = a2 - a1;
    while (delta < 0) delta += 2 * Math.PI;
    while (delta >= 2 * Math.PI) delta -= 2 * Math.PI;
    const steps = Math.max(1, Math.ceil((delta / DEG) / arcStepDeg));
    for (let s = 0; s <= steps; s++) {
      const a = a1 + (delta * s) / steps;
      out.push({ x: cur.x + rr * Math.cos(a), y: cur.y + rr * Math.sin(a) });
    }
  }
  return out;
}

// ------------------------------------------------------------------ профили

function moverInfo(profileId) {
  const id = profileId ?? "soldier";
  const p = PROFILES.profiles[id];
  if (!p) throw new RangeError("Unknown physical profile: " + id);
  const isVehicle = p.kind === "vehicle";
  const kin = p.kinematics ?? {};
  const inf = PF.infantry ?? {};
  return {
    id,
    profile: p,
    isVehicle,
    kind: p.kind,
    gear: isVehicle ? (kin.runningGear ?? "tracked") : "foot",
    clearanceM: isVehicle ? (kin.clearanceRadiusM ?? p.widthM / 2 + 0.5) : (p.clearanceRadiusM ?? inf.clearanceRadiusM ?? 0.45),
    maxClimbDeg: isVehicle ? (kin.maxClimbDeg ?? kin.maxSlopeDeg ?? 30) : (p.maxClimbDeg ?? inf.maxClimbDeg ?? 50),
    maxSideSlopeDeg: isVehicle ? (kin.maxSideSlopeDeg ?? 25) : (p.maxSideSlopeDeg ?? inf.maxSideSlopeDeg ?? 45),
  };
}

export function clearanceRadiusM(profileId) { return moverInfo(profileId).clearanceM; }

function fenceRule(fenceType, mover) {
  const f = (PF.fences ?? {})[fenceType];
  if (!f) throw new RangeError("Unknown fence type: " + fenceType);
  if (!mover.isVehicle) return { mode: f.infantry ?? "impassable", def: f };
  return { mode: f[mover.gear] ?? "impassable", def: f };
}

// ------------------------------------------------------------------ подготовка сцены

// Слабый кэш разобранных UTM-точек; проверяет изменения всех исходных координат.
const utmPtsCache = new WeakMap();

function snapshotInput(v) {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(snapshotInput);
  const out = {};
  for (const k of Object.keys(v)) out[k] = snapshotInput(v[k]);
  return out;
}

function sameInput(v, snap) {
  if (v === null || typeof v !== "object") return Object.is(v, snap);
  if (snap === null || typeof snap !== "object") return false;
  if (Array.isArray(v) !== Array.isArray(snap)) return false;
  if (Array.isArray(v)) {
    if (v.length !== snap.length) return false;
    for (let i = 0; i < v.length; i++) if (!sameInput(v[i], snap[i])) return false;
    return true;
  }
  let n = 0;
  for (const k in v) {
    if (!Object.prototype.hasOwnProperty.call(v, k)) continue;
    n++;
    if (!Object.prototype.hasOwnProperty.call(snap, k) || !sameInput(v[k], snap[k])) return false;
  }
  return n === Object.keys(snap).length;
}

function getCachedUtmPoints(pts) {
  const len = pts.length;
  const cached = utmPtsCache.get(pts);
  if (cached && sameInput(pts, cached.input)) return cached.utm;
  const utm = new Array(len);
  for (let i = 0; i < len; i++) {
    const u = normPos(pts[i]);
    utm[i] = { zone: u.zone, hemisphere: resolveHemisphere(u), eastingM: u.eastingM, northingM: u.northingM };
  }
  utmPtsCache.set(pts, { input: snapshotInput(pts), utm });
  return utm;
}

function toLocalFactory(origin) {
  const oz = origin.zone;
  const oh = origin.hemisphere;
  const oe = origin.eastingM;
  const on = origin.northingM;
  const fn = (pos) => {
    const u = normPos(pos, oh);
    let e = u.eastingM; let n = u.northingM;
    if (u.zone !== oz || resolveHemisphere(u, oh) !== oh) {
      const ll = utmToLatLon(u.zone, resolveHemisphere(u, oh), u.eastingM, u.northingM);
      const re = latLonToUtm(ll.lat, ll.lon, { zone: oz });
      e = re.eastingM; n = re.northingM;
    }
    return { x: e - oe, y: n - on };
  };
  fn.origin = origin;
  return fn;
}

function convertPtsToLocal(pts, toLocal) {
  const origin = toLocal.origin;
  const utm = getCachedUtmPoints(pts);
  const len = utm.length;
  const out = new Array(len);
  const oz = origin.zone;
  const oh = origin.hemisphere;
  const oe = origin.eastingM;
  const on = origin.northingM;
  for (let i = 0; i < len; i++) {
    const u = utm[i];
    if (u.zone === oz && u.hemisphere === oh) {
      out[i] = { x: u.eastingM - oe, y: u.northingM - on };
    } else {
      const ll = utmToLatLon(u.zone, u.hemisphere, u.eastingM, u.northingM);
      const re = latLonToUtm(ll.lat, ll.lon, { zone: oz });
      out[i] = { x: re.eastingM - oe, y: re.northingM - on };
    }
  }
  return out;
}

function asPolygon(o, toLocal) {
  const pts = o.polygon ?? o.points ?? o;
  return convertPtsToLocal(pts, toLocal);
}

function geometryError(o, detail) {
  const id = o && typeof o === "object" && !Array.isArray(o) && o.id != null
    ? " объекта «" + String(o.id) + "»" : "";
  const err = new Error("Некорректная геометрия" + id + ": " + detail + ".");
  err.code = "INVALID_GEOMETRY";
  return err;
}

function convertGeometry(o, pts, toLocal) {
  if (!Array.isArray(pts)) {
    throw geometryError(o, "требуется массив точек в поле points, line или polyline");
  }
  try {
    const local = convertPtsToLocal(pts, toLocal);
    for (let i = 0; i < local.length; i++) {
      if (!Number.isFinite(local[i].x) || !Number.isFinite(local[i].y)) {
        throw geometryError(o, "неверные координаты точки " + (i + 1));
      }
    }
    return local;
  } catch (e) {
    if (e && e.code === "INVALID_GEOMETRY") throw e;
    throw geometryError(o, "не удалось прочитать координаты точек");
  }
}

function asLine(o, toLocal) {
  if (!o || typeof o !== "object") {
    throw geometryError(o, "отсутствует описание линии");
  }
  let pts;
  if (Array.isArray(o)) pts = o;
  else {
    pts = o.points ?? o.line ?? o.polyline ?? o;
    if (Array.isArray(o.points) && o.points.length < 2
        && Array.isArray(o.polyline) && o.polyline.length >= 2 && o.line == null) {
      pts = o.polyline;
    }
  }
  return convertGeometry(o, pts, toLocal);
}

const FAIL_BUILDING = Object.freeze({ ok: false, why: "building" });
const FAIL_RIVER = Object.freeze({ ok: false, why: "river" });
const FAIL_FENCE = Object.freeze({ ok: false, why: "fence" });
const FAIL_RAILWAY = Object.freeze({ ok: false, why: "railway" });
const FAIL_SLOPE = Object.freeze({ ok: false, why: "slope" });
const SLOPE_OK_FLAT = Object.freeze({ ok: true, factor: 1 });
const SLOPE_FAIL = Object.freeze({ ok: false });
const EMPTY_ARR = Object.freeze([]);

// ------------------------------------------------------------------ кэш индекса дорог (WeakMap по массиву roadSegments)

const roadIndexCache = new WeakMap();
const roadFactorCache = new Map();
const MAX_ROAD_FACTOR_CACHE = 256;
const MAX_ROAD_ZONES = 4;

function pointSegDistSqXY(px, py, s) {
  const l2 = s.lenSq;
  let t = l2 > 0 ? ((px - s.ax) * s.dx + (py - s.ay) * s.dy) / l2 : 0;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  const ex = px - (s.ax + t * s.dx);
  const ey = py - (s.ay + t * s.dy);
  return ex * ex + ey * ey;
}

function pointSegDistSqPts(px, py, ax, ay, bx, by) {
  const dx = bx - ax; const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  const ex = px - (ax + t * dx);
  const ey = py - (ay + t * dy);
  return ex * ex + ey * ey;
}

function segsIntersectXY(ax, ay, bx, by, cx, cy, dx, dy) {
  const o1 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  const o2 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
  const o3 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
  const o4 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
  if (((o1 > EPS && o2 < -EPS) || (o1 < -EPS && o2 > EPS)) && ((o3 > EPS && o4 < -EPS) || (o3 < -EPS && o4 > EPS))) return true;
  if (Math.abs(o1) <= EPS && Math.min(ax, bx) - EPS <= cx && cx <= Math.max(ax, bx) + EPS && Math.min(ay, by) - EPS <= cy && cy <= Math.max(ay, by) + EPS) return true;
  if (Math.abs(o2) <= EPS && Math.min(ax, bx) - EPS <= dx && dx <= Math.max(ax, bx) + EPS && Math.min(ay, by) - EPS <= dy && dy <= Math.max(ay, by) + EPS) return true;
  if (Math.abs(o3) <= EPS && Math.min(cx, dx) - EPS <= ax && ax <= Math.max(cx, dx) + EPS && Math.min(cy, dy) - EPS <= ay && ay <= Math.max(cy, dy) + EPS) return true;
  if (Math.abs(o4) <= EPS && Math.min(cx, dx) - EPS <= bx && bx <= Math.max(cx, dx) + EPS && Math.min(cy, dy) - EPS <= by && by <= Math.max(cy, dy) + EPS) return true;
  return false;
}

function segSegDistSqXY(ax, ay, bx, by, s) {
  if (segsIntersectXY(ax, ay, bx, by, s.ax, s.ay, s.bx, s.by)) return 0;
  let d = pointSegDistSqXY(ax, ay, s);
  const d2 = pointSegDistSqXY(bx, by, s);
  if (d2 < d) d = d2;
  const d3 = pointSegDistSqPts(s.ax, s.ay, ax, ay, bx, by);
  if (d3 < d) d = d3;
  const d4 = pointSegDistSqPts(s.bx, s.by, ax, ay, bx, by);
  if (d4 < d) d = d4;
  return d;
}

// Точный интервал t in [0, 1] пересечения отрезка (ax,ay)->(ax+edx,ay+edy) с капсулой дороги s.
// Результат записывается в out[0]=t0, out[1]=t1; возвращает true, если интервал непуст.
function segmentCapsuleInterval(ax, ay, edx, edy, eLenSq, s, out) {
  let lo = 2;
  let hi = -1;
  const r = s.hwEps;
  const rSq = s.hwEpsSq;
  // 1. Круг в начале сегмента дороги (s.ax, s.ay)
  const w1x = ax - s.ax; const w1y = ay - s.ay;
  const b1 = w1x * edx + w1y * edy;
  const c1 = w1x * w1x + w1y * w1y - rSq;
  const disc1 = b1 * b1 - eLenSq * c1;
  if (disc1 >= 0 && eLenSq > 1e-18) {
    const sd = Math.sqrt(disc1);
    let t0 = (-b1 - sd) / eLenSq;
    let t1 = (-b1 + sd) / eLenSq;
    if (t0 < 0) t0 = 0;
    if (t1 > 1) t1 = 1;
    if (t1 >= t0) { lo = t0; hi = t1; }
  }
  // 2. Круг в конце сегмента дороги (s.bx, s.by)
  const w2x = ax - s.bx; const w2y = ay - s.by;
  const b2 = w2x * edx + w2y * edy;
  const c2 = w2x * w2x + w2y * w2y - rSq;
  const disc2 = b2 * b2 - eLenSq * c2;
  if (disc2 >= 0 && eLenSq > 1e-18) {
    const sd = Math.sqrt(disc2);
    let t0 = (-b2 - sd) / eLenSq;
    let t1 = (-b2 + sd) / eLenSq;
    if (t0 < 0) t0 = 0;
    if (t1 > 1) t1 = 1;
    if (t1 >= t0) {
      if (t0 < lo) lo = t0;
      if (t1 > hi) hi = t1;
    }
  }
  // 3. Прямоугольник вдоль сегмента дороги
  if (s.uLen > 1e-12) {
    let rt0 = 0; let rt1 = 1;
    const along0 = w1x * s.tx + w1y * s.ty;
    const alongD = edx * s.tx + edy * s.ty;
    if (Math.abs(alongD) < 1e-15) {
      if (along0 < 0 || along0 > s.uLen) rt1 = -1;
    } else {
      let ta = -along0 / alongD;
      let tb = (s.uLen - along0) / alongD;
      if (ta > tb) { const tmp = ta; ta = tb; tb = tmp; }
      if (ta > rt0) rt0 = ta;
      if (tb < rt1) rt1 = tb;
    }
    if (rt1 >= rt0) {
      const perp0 = w1x * s.nx + w1y * s.ny;
      const perpD = edx * s.nx + edy * s.ny;
      if (Math.abs(perpD) < 1e-15) {
        if (perp0 < -r || perp0 > r) rt1 = -1;
      } else {
        let ta = (-r - perp0) / perpD;
        let tb = (r - perp0) / perpD;
        if (ta > tb) { const tmp = ta; ta = tb; tb = tmp; }
        if (ta > rt0) rt0 = ta;
        if (tb < rt1) rt1 = tb;
      }
    }
    if (rt1 >= rt0) {
      if (rt0 < lo) lo = rt0;
      if (rt1 > hi) hi = rt1;
    }
  }
  if (hi > lo) {
    out[0] = lo;
    out[1] = hi;
    return true;
  }
  return false;
}

function buildRoadIndex(roadSegments, zone, hemisphere) {
  const toUtmXY = toLocalFactory({ zone, hemisphere, eastingM: 0, northingM: 0 });
  const segs = [];
  const surfaceSet = new Set();
  let allMinX = Infinity, allMaxX = -Infinity, allMinY = Infinity, allMaxY = -Infinity;
  for (let ri = 0; ri < roadSegments.length; ri++) {
    const rs = roadSegments[ri];
    if (!rs) continue;
    let line = null;
    try {
      const pts = rs.points ?? rs.line ?? rs.polyline ?? (rs.from && rs.to ? [rs.from, rs.to] : null);
      if (Array.isArray(pts) && pts.length >= 2) line = convertPtsToLocal(pts, toUtmXY);
    } catch { line = null; }
    if (!line || line.length < 2) continue;
    const halfW = (Number(rs.widthM) > 0 ? Number(rs.widthM) : 8) / 2;
    const hwEps = halfW + 1e-6;
    const hwEpsSq = hwEps * hwEps;
    const surface = rs.surface ?? rs.roadClass ?? rs.kind ?? "asphalt";
    surfaceSet.add(surface);
    for (let i = 0; i + 1 < line.length; i++) {
      const a = line[i]; const b = line[i + 1];
      if (!Number.isFinite(a.x + a.y + b.x + b.y)) continue;
      const minX = a.x < b.x ? a.x : b.x;
      const maxX = a.x > b.x ? a.x : b.x;
      const minY = a.y < b.y ? a.y : b.y;
      const maxY = a.y > b.y ? a.y : b.y;
      const dx = b.x - a.x; const dy = b.y - a.y;
      const lenSq = dx * dx + dy * dy;
      const uLen = Math.sqrt(lenSq);
      const tx = uLen > 1e-12 ? dx / uLen : 1;
      const ty = uLen > 1e-12 ? dy / uLen : 0;
      segs.push({
        ax: a.x, ay: a.y, bx: b.x, by: b.y,
        mx: (a.x + b.x) * 0.5, my: (a.y + b.y) * 0.5,
        halfLenPlusHw: uLen * 0.5 + hwEps,
        dx, dy, lenSq, uLen, tx, ty, nx: -ty, ny: tx,
        minX, maxX, minY, maxY,
        eMinX: minX - hwEps, eMaxX: maxX + hwEps,
        eMinY: minY - hwEps, eMaxY: maxY + hwEps,
        halfW, hwEps, hwEpsSq, surface,
      });
      if (minX - hwEps < allMinX) allMinX = minX - hwEps;
      if (maxX + hwEps > allMaxX) allMaxX = maxX + hwEps;
      if (minY - hwEps < allMinY) allMinY = minY - hwEps;
      if (maxY + hwEps > allMaxY) allMaxY = maxY + hwEps;
    }
  }
  if (!segs.length) {
    return {
      len: roadSegments.length, segs, surfaces: [],
      allMinX: 0, allMaxX: -1, allMinY: 0, allMaxY: -1,
      gridM: 1, invGridM: 1, gridW: 0, gridH: 0, originX: 0, originY: 0,
      buckets: [], occupied: new Uint8Array(0),
    };
  }
  const spanX = Math.max(1, allMaxX - allMinX);
  const spanY = Math.max(1, allMaxY - allMinY);
  let gridM = Math.max(40, Math.ceil(Math.max(spanX, spanY) / 256));
  let gridW = Math.floor(spanX / gridM) + 2;
  let gridH = Math.floor(spanY / gridM) + 2;
  while (gridW * gridH > 65536) {
    gridM *= 2;
    gridW = Math.floor(spanX / gridM) + 2;
    gridH = Math.floor(spanY / gridM) + 2;
  }
  const invGridM = 1 / gridM;
  const originX = allMinX;
  const originY = allMinY;
  const totalCells = gridW * gridH;
  const buckets = new Array(totalCells);
  const occupied = new Uint8Array(totalCells);
  const cellDiagHalf = gridM * 0.5 * Math.SQRT2;
  for (let si = 0; si < segs.length; si++) {
    const s = segs[si];
    const gx0 = Math.max(0, Math.floor((s.eMinX - originX) * invGridM));
    const gx1 = Math.min(gridW - 1, Math.floor((s.eMaxX - originX) * invGridM));
    const gy0 = Math.max(0, Math.floor((s.eMinY - originY) * invGridM));
    const gy1 = Math.min(gridH - 1, Math.floor((s.eMaxY - originY) * invGridM));
    const lim = s.hwEps + cellDiagHalf;
    const limSq = lim * lim;
    for (let gy = gy0; gy <= gy1; gy++) {
      const cy = originY + (gy + 0.5) * gridM;
      const rowOff = gy * gridW;
      for (let gx = gx0; gx <= gx1; gx++) {
        const cx = originX + (gx + 0.5) * gridM;
        const px = cx - s.ax, py = cy - s.ay;
        let t = s.lenSq > 1e-12 ? (px * s.dx + py * s.dy) / s.lenSq : 0;
        if (t < 0) t = 0; else if (t > 1) t = 1;
        const rx = px - s.dx * t, ry = py - s.dy * t;
        if (rx * rx + ry * ry > limSq) continue;
        const gi = rowOff + gx;
        let arr = buckets[gi];
        if (!arr) { arr = []; buckets[gi] = arr; occupied[gi] = 1; }
        arr.push(si);
      }
    }
  }
  // Пересечения дорог в UTM вычисляются один раз на массив roadSegments.
  const intersections = [];
  for (let i = 0; i < segs.length; i++) {
    const r = segs[i];
    for (let j = i + 1; j < segs.length; j++) {
      const q = segs[j];
      if (r.maxX < q.minX || q.maxX < r.minX || r.maxY < q.minY || q.maxY < r.minY) continue;
      const den = r.dx * q.dy - r.dy * q.dx;
      if (Math.abs(den) < 1e-12) continue;
      const cx = q.ax - r.ax; const cy = q.ay - r.ay;
      const t = (cx * q.dy - cy * q.dx) / den;
      const u = (cx * r.dy - cy * r.dx) / den;
      if (t < -EPS || t > 1 + EPS || u < -EPS || u > 1 + EPS) continue;
      const tc = t < 0 ? 0 : t > 1 ? 1 : t;
      intersections.push({ x: r.ax + r.dx * tc, y: r.ay + r.dy * tc });
    }
  }
  return {
    len: roadSegments.length,
    segs,
    intersections,
    surfaces: [...surfaceSet],
    allMinX, allMaxX, allMinY, allMaxY,
    gridM, invGridM, gridW, gridH, originX, originY,
    buckets, occupied,
  };
}

function getRoadIndex(roadSegments, zone, hemisphere) {
  let byZone = roadIndexCache.get(roadSegments);
  if (!byZone) {
    byZone = new Map();
    roadIndexCache.set(roadSegments, byZone);
  }
  const key = zone + "|" + hemisphere;
  let idx = byZone.get(key);
  if (idx && idx.len === roadSegments.length) return idx;
  idx = buildRoadIndex(roadSegments, zone, hemisphere);
  if (byZone.size >= MAX_ROAD_ZONES) byZone.delete(byZone.keys().next().value);
  byZone.set(key, idx);
  return idx;
}

// ------------------------------------------------------------------ кэш растра зон укрытий (WeakMap по массиву coverAreas)

const coverAreaIndexCache = new WeakMap();

function segIntersectsRect(x0, y0, x1, y1, rMinX, rMinY, rMaxX, rMaxY) {
  const dx = x1 - x0;
  const dy = y1 - y0;
  let t0 = 0, t1 = 1;
  const clip = (p, q) => {
    if (Math.abs(p) < 1e-12) return q >= -1e-9;
    const t = q / p;
    if (p < 0) { if (t > t1) return false; if (t > t0) t0 = t; }
    else { if (t < t0) return false; if (t < t1) t1 = t; }
    return true;
  };
  return clip(-dx, x0 - rMinX) && clip(dx, rMaxX - x0) && clip(-dy, y0 - rMinY) && clip(dy, rMaxY - y0);
}

function pointInPolyXY(px, py, poly) {
  let inside = false;
  const n = poly.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = poly[i].x, yi = poly[i].y;
    const xj = poly[j].x, yj = poly[j].y;
    if (((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}

function buildCoverAreaIndex(coverAreas, zone, hemisphere) {
  const toUtmXY = toLocalFactory({ zone, hemisphere, eastingM: 0, northingM: 0 });
  const polys = [];
  let allMinX = Infinity, allMaxX = -Infinity, allMinY = Infinity, allMaxY = -Infinity;
  for (let i = 0; i < coverAreas.length; i++) {
    const c = coverAreas[i];
    if (!c) continue;
    const poly = asPolygon(c, toUtmXY);
    if (!poly || poly.length < 3) continue;
    const b = computeBounds(poly);
    polys.push({ id: c.id ?? "cover_" + i, poly, minX: b.minX, maxX: b.maxX, minY: b.minY, maxY: b.maxY });
    if (b.minX < allMinX) allMinX = b.minX;
    if (b.maxX > allMaxX) allMaxX = b.maxX;
    if (b.minY < allMinY) allMinY = b.minY;
    if (b.maxY > allMaxY) allMaxY = b.maxY;
  }
  if (!polys.length) {
    return {
      len: coverAreas.length, polys,
      allMinX: 0, allMaxX: -1, allMinY: 0, allMaxY: -1,
      gridM: 1, invGridM: 1, gridW: 0, gridH: 0, originX: 0, originY: 0,
      state: new Uint8Array(0), buckets: [],
    };
  }
  const spanX = Math.max(1, allMaxX - allMinX);
  const spanY = Math.max(1, allMaxY - allMinY);
  let gridM = Math.max(10, Math.ceil(Math.max(spanX, spanY) / 512));
  let gridW = Math.floor(spanX / gridM) + 2;
  let gridH = Math.floor(spanY / gridM) + 2;
  while (gridW * gridH > 65536) {
    gridM *= 2;
    gridW = Math.floor(spanX / gridM) + 2;
    gridH = Math.floor(spanY / gridM) + 2;
  }
  const invGridM = 1 / gridM;
  const originX = allMinX;
  const originY = allMinY;
  const totalCells = gridW * gridH;
  // state: 0 = вне укрытия, 1 = полностью внутри укрытия, 2 = граница полигона (buckets[gi]).
  const state = new Uint8Array(totalCells);
  const buckets = new Array(totalCells);
  const edgeStamp = new Int32Array(totalCells);
  for (let pi = 0; pi < polys.length; pi++) {
    const p = polys[pi];
    const poly = p.poly;
    const n = poly.length;
    const stamp = pi + 1;
    // Помечаем ячейки, пересекаемые рёбрами полигона.
    for (let k = 0; k < n; k++) {
      const v0 = poly[k];
      const v1 = poly[(k + 1) % n];
      const eMinX = v0.x < v1.x ? v0.x : v1.x;
      const eMaxX = v0.x > v1.x ? v0.x : v1.x;
      const eMinY = v0.y < v1.y ? v0.y : v1.y;
      const eMaxY = v0.y > v1.y ? v0.y : v1.y;
      const gx0 = Math.max(0, Math.floor((eMinX - originX) * invGridM));
      const gx1 = Math.min(gridW - 1, Math.floor((eMaxX - originX) * invGridM));
      const gy0 = Math.max(0, Math.floor((eMinY - originY) * invGridM));
      const gy1 = Math.min(gridH - 1, Math.floor((eMaxY - originY) * invGridM));
      for (let gy = gy0; gy <= gy1; gy++) {
        const cy0 = originY + gy * gridM;
        const cy1 = cy0 + gridM;
        const rowOff = gy * gridW;
        for (let gx = gx0; gx <= gx1; gx++) {
          const gi = rowOff + gx;
          if (state[gi] === 1 || edgeStamp[gi] === stamp) continue;
          const cx0 = originX + gx * gridM;
          if (segIntersectsRect(v0.x, v0.y, v1.x, v1.y, cx0, cy0, cx0 + gridM, cy1)) {
            edgeStamp[gi] = stamp;
          }
        }
      }
    }
    const gx0 = Math.max(0, Math.floor((p.minX - originX) * invGridM));
    const gx1 = Math.min(gridW - 1, Math.floor((p.maxX - originX) * invGridM));
    const gy0 = Math.max(0, Math.floor((p.minY - originY) * invGridM));
    const gy1 = Math.min(gridH - 1, Math.floor((p.maxY - originY) * invGridM));
    for (let gy = gy0; gy <= gy1; gy++) {
      const cy = originY + (gy + 0.5) * gridM;
      const rowOff = gy * gridW;
      for (let gx = gx0; gx <= gx1; gx++) {
        const gi = rowOff + gx;
        if (state[gi] === 1) continue;
        if (edgeStamp[gi] === stamp) {
          state[gi] = 2;
          let arr = buckets[gi];
          if (!arr) { arr = []; buckets[gi] = arr; }
          arr.push(pi);
        } else {
          const cx = originX + (gx + 0.5) * gridM;
          if (pointInPolyXY(cx, cy, poly)) {
            state[gi] = 1;
            buckets[gi] = undefined;
          }
        }
      }
    }
  }
  return {
    len: coverAreas.length, polys,
    allMinX, allMaxX, allMinY, allMaxY,
    gridM, invGridM, gridW, gridH, originX, originY,
    state, buckets,
  };
}

function getCoverAreaIndex(coverAreas, zone, hemisphere) {
  let byZone = coverAreaIndexCache.get(coverAreas);
  if (!byZone) {
    byZone = new Map();
    coverAreaIndexCache.set(coverAreas, byZone);
  }
  const key = zone + hemisphere;
  let idx = byZone.get(key);
  if (idx && idx.len === coverAreas.length) return idx;
  idx = buildCoverAreaIndex(coverAreas, zone, hemisphere);
  byZone.set(key, idx);
  return idx;
}

// 2D DDA обход ячеек сетки вдоль отрезка (ax, ay) -> (bx, by).
// Возвращает true, если cb(gi, t0, t1) вернул true (ранний выход).
function traverseGridDDA(ax, ay, bx, by, originX, originY, gridM, invGridM, gridW, gridH, cb) {
  const dx = bx - ax;
  const dy = by - ay;
  const maxX = originX + gridW * gridM;
  const maxY = originY + gridH * gridM;
  let t0 = 0, t1 = 1;
  const clip = (p, q) => {
    if (Math.abs(p) < 1e-12) return q >= 0;
    const t = q / p;
    if (p < 0) { if (t > t1) return false; if (t > t0) t0 = t; }
    else { if (t < t0) return false; if (t < t1) t1 = t; }
    return true;
  };
  if (!clip(-dx, ax - originX) || !clip(dx, maxX - ax) || !clip(-dy, ay - originY) || !clip(dy, maxY - ay)) {
    return false;
  }
  const sx = ax + dx * t0;
  const sy = ay + dy * t0;
  let gx = Math.min(gridW - 1, Math.max(0, Math.floor((sx - originX) * invGridM)));
  let gy = Math.min(gridH - 1, Math.max(0, Math.floor((sy - originY) * invGridM)));
  const ex = ax + dx * t1;
  const ey = ay + dy * t1;
  const endGx = Math.min(gridW - 1, Math.max(0, Math.floor((ex - originX) * invGridM)));
  const endGy = Math.min(gridH - 1, Math.max(0, Math.floor((ey - originY) * invGridM)));
  if (gx === endGx && gy === endGy) {
    return Boolean(cb(gy * gridW + gx, t0, t1));
  }
  const stepX = dx > 0 ? 1 : (dx < 0 ? -1 : 0);
  const stepY = dy > 0 ? 1 : (dy < 0 ? -1 : 0);
  const tDeltaX = stepX !== 0 ? Math.abs(gridM / dx) : Infinity;
  const tDeltaY = stepY !== 0 ? Math.abs(gridM / dy) : Infinity;
  let tMaxX = stepX > 0 ? (originX + (gx + 1) * gridM - ax) / dx : (stepX < 0 ? (originX + gx * gridM - ax) / dx : Infinity);
  let tMaxY = stepY > 0 ? (originY + (gy + 1) * gridM - ay) / dy : (stepY < 0 ? (originY + gy * gridM - ay) / dy : Infinity);
  let tCur = t0;
  const maxSteps = gridW + gridH + 4;
  for (let iter = 0; iter < maxSteps; iter++) {
    const tNext = Math.min(t1, tMaxX < tMaxY ? tMaxX : tMaxY);
    if (cb(gy * gridW + gx, tCur, tNext)) return true;
    if (gx === endGx && gy === endGy) break;
    tCur = tNext;
    if (tMaxX < tMaxY) {
      gx += stepX;
      tMaxX += tDeltaX;
      if (gx < 0 || gx >= gridW) break;
    } else {
      gy += stepY;
      tMaxY += tDeltaY;
      if (gy < 0 || gy >= gridH) break;
    }
  }
  return false;
}

function getCachedRoadFactor(moverId, gait, surface) {
  const key = moverId + "|" + gait + "|" + surface;
  const hit = roadFactorCache.get(key);
  if (hit !== undefined) return hit;
  let f = 0.5; // допущение: при отсутствии данных профиля дорога вдвое быстрее бездорожья
  try {
    const ent = createPhysicalEntity({ profileId: moverId });
    const hard = ["asphalt", "paved", "road", "concrete", "highway", "bridge"].includes(String(surface).toLowerCase());
    const vr = ent ? computeMaxSpeedMps(ent, hard ? "asphalt" : surface, 0, { gait }) : 0;
    const vo = ent ? computeMaxSpeedMps(ent, "dirt", 0, { gait }) : 0;
    if (vr > 0 && vo > 0) f = Math.min(0.9, vo / vr);
  } catch { /* оставляем допущение */ }
  const clamped = Math.max(0.25, Math.min(0.95, f));
  if (roadFactorCache.size >= MAX_ROAD_FACTOR_CACHE) roadFactorCache.delete(roadFactorCache.keys().next().value);
  roadFactorCache.set(key, clamped);
  return clamped;
}

// ------------------------------------------------------------------ основной поиск

/**
 * Поиск маршрута.
 */
export function findPath(req = {}) {
  try {
    return findPathUnchecked(req);
  } catch (e) {
    if (!e || e.code !== "INVALID_GEOMETRY") throw e;
    return {
      found: false, reason: e.message, code: "INVALID_GEOMETRY",
      profileId: req?.profileId ?? "soldier",
      waypoints: [], totalDistanceM: 0, totalTimeS: 0, etaSec: 0,
      crossedFences: [], usedCrossings: [], crossedObstacles: [], bypassedObstacles: [],
      coverFraction: 0, exposedDistanceM: 0, fuelLiters: 0, fatigueDelta: 0, elevationGainM: 0,
    };
  }
}

function findPathUnchecked(req) {

  // Честное планирование по времени и дорожному графу:
  // активируется при явном routeMode/fastestRoute либо когда заданы дороги/болота без мелких препятствий заборов/ЖД.
  const hasExplicitMode = req.routeMode !== undefined || req.fastestRoute === true;
  const hasWetlands = (Array.isArray(req.wetlands) && req.wetlands.length > 0)
    || (Array.isArray(req.swamps) && req.swamps.length > 0);
  const hasWater = (Array.isArray(req.waterSegments) && req.waterSegments.length > 0)
    || (Array.isArray(req.water?.segments) && req.water.segments.length > 0);
  if (hasExplicitMode || hasWetlands || hasWater) {
    return planFastestRoute(req);
  }
  const mover = moverInfo(req.profileId);
  const surfaceReq = req.surface ?? "dirt";
  const loadInfo = mover.isVehicle ? effectiveVehicleMass(mover.id, { surface: surfaceReq, payloadKg: req.payloadKg, loadRatio: req.loadRatio }) : null;
  if (loadInfo) {
    mover.maxClimbDeg = loadInfo.effectiveMaxClimbDeg;
    mover.maxSideSlopeDeg = loadInfo.effectiveMaxSideSlopeDeg;
    mover.massRatio = loadInfo.massRatio;
  }
  const requestFrame = req.aoGridFrame ?? req.env ?? null;
  const startU = normPos(requestFrame ? withHemisphere(req.start, requestFrame) : req.start);
  const origin = { zone: startU.zone, hemisphere: resolveHemisphere(startU), eastingM: startU.eastingM, northingM: startU.northingM };
  const toLocal = toLocalFactory(origin);
  const S = { x: 0, y: 0 };
  const Gt = toLocal(req.goal);
  const surface = surfaceReq;

  const landCoverRasterEarly = req.landCoverRaster ?? req.env?.landCoverRaster ?? null;
  const buildings = (landCoverRasterEarly ? [] : (req.buildings ?? [])).map((b, i) => {
    const poly = asPolygon(b, toLocal);
    return { id: b.id ?? "building_" + i, poly, ...computeBounds(poly) };
  });
  const fences = (req.fences ?? []).map((f, i) => {
    const line = asLine(f, toLocal);
    return { id: f.id ?? "fence_" + i, type: f.type ?? "light_wood", line, ...computeBounds(line) };
  });
  const rivers = (req.rivers ?? []).map((r, i) => {
    const poly = asPolygon(r, toLocal);
    return { id: r.id ?? "river_" + i, poly, ...computeBounds(poly) };
  });
  const corridorPoly = (c) => {
    if (!c || typeof c !== "object") {
      throw geometryError(c, "отсутствует описание переправы");
    }
    const incompletePolygon = !Array.isArray(c) && Array.isArray(c.polygon) && c.polygon.length < 3;
    const hasAlternative = !Array.isArray(c) && (
      (Array.isArray(c.points) && c.points.length >= 2)
      || (Array.isArray(c.polyline) && c.polyline.length > 0)
      || c.line != null || Boolean(c.position));
    if (c.polygon && !(incompletePolygon && hasAlternative)) {
      return convertGeometry(c, Array.isArray(c) ? c : c.polygon, toLocal);
    }
    const hasLine = Array.isArray(c)
      || c.points != null || c.line != null || c.polyline != null;
    let anchor = null;
    if (c.position && !Array.isArray(c)) {
      const points = Array.isArray(c.points) && c.points.length >= 2;
      const polyline = Array.isArray(c.polyline) && c.polyline.length >= 2;
      if (!points && !polyline && c.line == null) anchor = c.position;
    } else if (Array.isArray(c.polyline) && c.polyline.length === 1
        && (c.points == null || (Array.isArray(c.points) && c.points.length < 2)) && c.line == null) {
      anchor = c.polyline[0];
    }
    if (anchor) {
      const center = convertGeometry(c, [anchor], toLocal)[0];
      const width = c.widthM ?? 12;
      if (!Number.isFinite(width) || width <= 0) throw geometryError(c, "неверная ширина переправы");
      const half = width / 2;
      return [
        { x: center.x - half, y: center.y - half },
        { x: center.x + half, y: center.y - half },
        { x: center.x + half, y: center.y + half },
        { x: center.x - half, y: center.y + half },
      ];
    }
    if (!hasLine) throw geometryError(c, "переправа должна содержать points, line, polyline, polygon или position");
    const line = asLine(c, toLocal);
    const w = (c.widthM ?? 8) / 2;
    const pts = [];
    for (let i = 0; i + 1 < line.length; i++) {
      const a = line[i]; const b = line[i + 1];
      const L = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const nx = (-(b.y - a.y) / L) * w; const ny = ((b.x - a.x) / L) * w;
      const ex = ((b.x - a.x) / L) * w; const ey = ((b.y - a.y) / L) * w;
      pts.push({ x: a.x + nx - ex, y: a.y + ny - ey }, { x: a.x - nx - ex, y: a.y - ny - ey }, { x: b.x + nx + ex, y: b.y + ny + ey }, { x: b.x - nx + ex, y: b.y - ny + ey });
    }
    return convexHull(pts);
  };
  const fordLimit = PF.fordMaxDepthM?.[mover.id] ?? (mover.isVehicle ? 1.0 : 1.0);
  const crossingView = resolvePlannerCrossingView(req);
  const crossingSource = crossingView
    ? applyKnownCrossingView(Array.isArray(req.crossings) ? req.crossings : [], crossingView)
    : (req.crossings ?? []);
  const crossings = crossingSource.map((c, i) => {
    if (!c || typeof c !== "object") throw geometryError(c, "отсутствует описание переправы");
    const depthOk = c.type !== "ford" || (c.depthM ?? 0) <= (c.maxDepthM ?? fordLimit) + EPS && (c.depthM ?? 0) <= fordLimit + EPS;
    const allowed = !c.allowedProfiles || c.allowedProfiles.includes(mover.id) || (!mover.isVehicle && c.allowedProfiles.includes("infantry"));
    const poly = corridorPoly(c);
    return { id: c.id ?? "crossing_" + i, type: c.type ?? "bridge", poly, usable: depthOk && allowed, ...computeBounds(poly) };
  }).filter((c) => c.usable);
  const railways = (req.railways ?? []).map((r, i) => {
    const line = asLine(r, toLocal);
    const poly = r.polygon ? asPolygon(r, toLocal) : null;
    const b = computeBounds(poly ? line.concat(poly) : line);
    return { id: r.id ?? "railway_" + i, type: r.type ?? "railway", line, poly, ...b };
  });
  const levelCrossings = (req.levelCrossings ?? []).map((c, i) => {
    const poly = corridorPoly({ widthM: 10, ...c });
    return { id: c.id ?? "level_crossing_" + i, type: "level_crossing", poly, ...computeBounds(poly) };
  });
  const landCoverRaster = req.landCoverRaster ?? req.env?.landCoverRaster ?? null;
  const coverAreasSrc = Array.isArray(req.coverAreas) && landCoverRaster
    ? req.coverAreas.filter((a) => a && (a.cover === "brush" || a.kind === "brush"))
    : req.coverAreas;
  const coverIdx = Array.isArray(coverAreasSrc) && coverAreasSrc.length > 0
    ? getCoverAreaIndex(coverAreasSrc, origin.zone, origin.hemisphere)
    : null;
  const coverAreas = coverIdx ? coverIdx.polys : EMPTY_ARR;
  const coverLines = (req.coverLines ?? []).map((c, i) => {
    const line = asLine(c, toLocal);
    const radiusM = c.radiusM ?? PF.cover?.corridorRadiusM ?? 10;
    return { id: c.id ?? "coverline_" + i, line, radiusM, radiusSq: radiusM * radiusM, ...computeBounds(line) };
  });
  const buildingCoverDist = PF.cover?.buildingCoverDistanceM ?? 12;
  const buildingCoverDistSq = buildingCoverDist * buildingCoverDist;

  const hasBuildings = buildings.length > 0;
  const hasFences = fences.length > 0;
  const hasRivers = rivers.length > 0;
  const hasCrossings = crossings.length > 0;
  const hasRailways = railways.length > 0;
  const hasCover = coverAreas.length > 0 || coverLines.length > 0 || hasBuildings || Boolean(landCoverRaster);

  const elevationAt = typeof req.elevationAt === "function" ? req.elevationAt : null;
  const oe = origin.eastingM;
  const on = origin.northingM;
  const fastDemElev = elevationAt !== null && typeof elevationAt._demCacheId === "number";
  const elevMemo = elevationAt && !fastDemElev ? new Map() : null;
  const ELEV_MEMO_MAX = 16384;
  // Рельеф с _demCacheId (боевая местность, DEM): выборка из ленивой сетки вместо перевода координат на каждый отсчёт.
  const gridElev = fastDemElev ? reliefGridSampler(elevationAt, origin.zone, origin.hemisphere, oe, on) : null;
  const elevXY = fastDemElev
    ? (x, y) => gridElev(oe + x, on + y)
    : (x, y) => {
        if (!elevationAt) return 0;
        const k = x + "," + y;
        const hit = elevMemo.get(k);
        if (hit !== undefined) return hit;
        const val = elevationAt(oe + x, on + y);
        if (elevMemo.size >= ELEV_MEMO_MAX) {
          elevMemo.delete(elevMemo.keys().next().value);
        }
        elevMemo.set(k, val);
        return val;
      };
  const elev = (p) => elevXY(p.x, p.y);

  const clr = mover.clearanceM;
  const clrLim = clr - 1e-6;
  const clrLimSq = clrLim > 0 ? clrLim * clrLim : -1;

  // --- проверки точек с AABB-отсечением
  const inWater = (p) => {
    if (!hasRivers) return false;
    const px = p.x; const py = p.y;
    for (let i = 0; i < rivers.length; i++) {
      const r = rivers[i];
      if (px < r.minX - EPS || px > r.maxX + EPS || py < r.minY - EPS || py > r.maxY + EPS) continue;
      if (pointInPoly(p, r.poly)) return true;
    }
    return false;
  };
  const onCrossing = (p) => {
    if (!hasCrossings) return false;
    const px = p.x; const py = p.y;
    for (let i = 0; i < crossings.length; i++) {
      const c = crossings[i];
      if (px < c.minX - EPS || px > c.maxX + EPS || py < c.minY - EPS || py > c.maxY + EPS) continue;
      if (pointInPoly(p, c.poly)) return true;
    }
    return false;
  };
  const blockedByBuilding = (p) => {
    if (!hasBuildings) return false;
    const px = p.x; const py = p.y;
    for (let i = 0; i < buildings.length; i++) {
      const b = buildings[i];
      if (px < b.minX - clr || px > b.maxX + clr || py < b.minY - clr || py > b.maxY + clr) continue;
      if (pointInPoly(p, b.poly)) return true;
      const poly = b.poly;
      const n = poly.length;
      for (let k = 0; k < n; k++) {
        if (pointSegCmp(px, py, poly[k], poly[(k + 1) % n], clrLim, false)) return true;
      }
    }
    return false;
  };

  const fail = (reason) => ({
    found: false, reason, profileId: mover.id, waypoints: [], totalDistanceM: 0, totalTimeS: 0, etaSec: 0,
    crossedFences: [], usedCrossings: [], crossedObstacles: [], bypassedObstacles: [],
    coverFraction: 0, exposedDistanceM: 0, fuelLiters: 0, fatigueDelta: 0, elevationGainM: 0,
  });

  if (loadInfo && loadInfo.overloaded) return { ...fail("overloaded"), payloadKg: loadInfo.payloadKg, loadRatio: loadInfo.loadRatio, totalMassKg: loadInfo.totalMassKg, overloaded: true };
  if (blockedByBuilding(S) || blockedByBuilding(Gt)) return fail("start or goal inside building clearance");
  if ((inWater(S) && !onCrossing(S)) || (inWater(Gt) && !onCrossing(Gt))) return fail("start or goal in water");

  // --- область поиска
  let minX = Math.min(S.x, Gt.x); let maxX = Math.max(S.x, Gt.x);
  let minY = Math.min(S.y, Gt.y); let maxY = Math.max(S.y, Gt.y);
  const expandBounds = (arr) => {
    for (let i = 0; i < arr.length; i++) {
      const b = arr[i];
      if (b.minX < minX) minX = b.minX;
      if (b.maxX > maxX) maxX = b.maxX;
      if (b.minY < minY) minY = b.minY;
      if (b.maxY > maxY) maxY = b.maxY;
    }
  };
  expandBounds(buildings);
  expandBounds(fences);
  expandBounds(rivers);
  expandBounds(railways);
  expandBounds(crossings);
  expandBounds(levelCrossings);
  const coarseDemResM = elevationAt && Number.isFinite(elevationAt._demResolutionM) ? elevationAt._demResolutionM : 0;
  // На крупной карте боевой местности (coarseDemResM >= 60) полигоны coverAreas покрывают весь ТВД
  // и не должны раздувать окно поиска вокруг S..Gt (аналогично roadSegments).
  if (coverIdx && coverIdx.polys.length > 0 && coarseDemResM < 60) {
    const cMinX = coverIdx.allMinX - oe;
    const cMaxX = coverIdx.allMaxX - oe;
    const cMinY = coverIdx.allMinY - on;
    const cMaxY = coverIdx.allMaxY - on;
    if (cMinX < minX) minX = cMinX;
    if (cMaxX > maxX) maxX = cMaxX;
    if (cMinY < minY) minY = cMinY;
    if (cMaxY > maxY) maxY = cMaxY;
  }
  expandBounds(coverLines);

  const span = Math.max(maxX - minX, maxY - minY, 1);
  const margin = req.marginM ?? (elevationAt ? Math.max(80, span * 0.5) : (req.preferRoads === true && req.avoidRoads !== true && mover.isVehicle && Array.isArray(req.roadSegments) && req.roadSegments.length ? Math.max(80, span * 0.5) : Math.max(30, span * 0.15)));
  minX -= margin; minY -= margin; maxX += margin; maxY += margin;
  if (req.bounds) {
    const b = req.bounds;
    if (typeof b.minEasting === "number") minX = Math.max(minX, b.minEasting - origin.eastingM);
    if (typeof b.maxEasting === "number") maxX = Math.min(maxX, b.maxEasting - origin.eastingM);
    if (typeof b.minNorthing === "number") minY = Math.max(minY, b.minNorthing - origin.northingM);
    if (typeof b.maxNorthing === "number") maxY = Math.min(maxY, b.maxNorthing - origin.northingM);
    minX = Math.min(minX, S.x, Gt.x); maxX = Math.max(maxX, S.x, Gt.x);
    minY = Math.min(minY, S.y, Gt.y); maxY = Math.max(maxY, S.y, Gt.y);
  }

  // Зоны укрытий (coverAreas) — мягкая стоимость, не препятствие: на крупной решётке с DEM
  // достаточно 6000 узлов и 8-связности (как без coverAreas).
  const openTerrain = !hasBuildings && !hasFences && !hasRivers && !hasRailways && (coarseDemResM >= 60 || !hasCover);
  let cell = req.cellM ?? PF.defaultCellM ?? 4;
  const maxNodes = req.maxLatticeNodes ?? (openTerrain && coarseDemResM >= 60 ? 6000 : 24000);
  while (((maxX - minX) / cell + 1) * ((maxY - minY) / cell + 1) > maxNodes) cell *= 1.5;

  // --- оценка сегмента
  const baseSpeed = (() => {
    if (typeof req.speedMps === "number") return req.speedMps;
    const ent = createPhysicalEntity({ profileId: mover.id });
    const v = computeMaxSpeedMps(ent, surface, 0, { gait: req.gait ?? "walk" });
    const v0 = v > 0 ? v : 1.0;
    return loadInfo ? v0 / Math.sqrt(loadInfo.massRatio) : v0;
  })();

  const sampleStep = Math.min(1, cell / 2);
  const preferCover = !!req.preferCover;
  const exposureWeight = req.exposureWeight ?? PF.cover?.exposureWeight ?? 2.5;
  const effMaxClimb = mover.maxClimbDeg + 1e-9;
  const effMaxSide = mover.isVehicle ? mover.maxSideSlopeDeg + 1e-9 : Infinity;

  function pointInCoverIdxUtm(ux, uy) {
    if (!coverIdx || coverIdx.gridW === 0) return false;
    if (ux < coverIdx.allMinX - EPS || ux > coverIdx.allMaxX + EPS || uy < coverIdx.allMinY - EPS || uy > coverIdx.allMaxY + EPS) return false;
    const gx = Math.floor((ux - coverIdx.originX) * coverIdx.invGridM);
    const gy = Math.floor((uy - coverIdx.originY) * coverIdx.invGridM);
    if (gx < 0 || gx >= coverIdx.gridW || gy < 0 || gy >= coverIdx.gridH) return false;
    const gi = gy * coverIdx.gridW + gx;
    const st = coverIdx.state[gi];
    if (st === 0) return false;
    if (st === 1) return true;
    const arr = coverIdx.buckets[gi];
    const polys = coverIdx.polys;
    for (let k = 0; k < arr.length; k++) {
      const c = polys[arr[k]];
      if (ux < c.minX - EPS || ux > c.maxX + EPS || uy < c.minY - EPS || uy > c.maxY + EPS) continue;
      if (pointInPolyXY(ux, uy, c.poly)) return true;
    }
    return false;
  }

  function inCover(p) {
    if (!hasCover) return false;
    const px = p.x; const py = p.y;
    if (coverIdx && pointInCoverIdxUtm(oe + px, on + py)) return true;
    for (let i = 0; i < coverLines.length; i++) {
      const c = coverLines[i];
      if (px < c.minX - c.radiusM || px > c.maxX + c.radiusM || py < c.minY - c.radiusM || py > c.maxY + c.radiusM) continue;
      if (polylineWithin(p, c.line, c.radiusM)) return true;
    }
    for (let i = 0; i < buildings.length; i++) {
      const b = buildings[i];
      if (px < b.minX - buildingCoverDist || px > b.maxX + buildingCoverDist || py < b.minY - buildingCoverDist || py > b.maxY + buildingCoverDist) continue;
      if (pointInPoly(p, b.poly)) return true;
      const poly = b.poly;
      const n = poly.length;
      for (let k = 0; k < n; k++) {
        if (pointSegCmp(px, py, poly[k], poly[(k + 1) % n], buildingCoverDist, true)) return true;
      }
    }
    return false;
  }

  const demResM = elevationAt && Number.isFinite(elevationAt._demResolutionM) ? elevationAt._demResolutionM : 0;
  const demMaxSlopeDeg = elevationAt && Number.isFinite(elevationAt._demMaxSlopeDeg) ? elevationAt._demMaxSlopeDeg : null;
  const slopeStepM = demResM >= 60 ? Math.min(60, Math.max(2, demResM / 3)) : 2;
  const tanMaxClimb = effMaxClimb < 89.9 ? Math.tan(effMaxClimb * DEG) : Infinity;
  const needSideSlopeCheck = mover.isVehicle && (demMaxSlopeDeg === null || demMaxSlopeDeg >= effMaxSide - 0.5);
  const twoWTanMaxSide = needSideSlopeCheck && effMaxSide < 89.9 ? 4 * Math.tan(effMaxSide * DEG) : Infinity;
  const isOverloaded = Boolean(loadInfo?.overloaded);
  let demSeenNonFlat = false;

  function slopeCheck(a, b, len) {
    if (!elevationAt) return SLOPE_OK_FLAT;
    if (isOverloaded) return SLOPE_FAIL;
    // Плоский участок: пропускаем flatBetween, если рельеф уже показал перепад высот на этом поиске.
    if (gridElev !== null && !demSeenNonFlat) {
      if (gridElev.flatBetween(oe + a.x, on + a.y, oe + b.x, on + b.y, 2.5)) return SLOPE_OK_FLAT;
      demSeenNonFlat = true;
    }
    const n = Math.max(1, Math.ceil(len / slopeStepM));
    const dx = b.x - a.x; const dy = b.y - a.y;
    const invHoriz = n / len;
    let prev = elevXY(a.x, a.y);
    let worstRatio = 0;
    const wuy = needSideSlopeCheck ? (dy / len) * 2 : 0;
    const wux = needSideSlopeCheck ? (dx / len) * 2 : 0;
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      const e = elevXY(a.x + dx * t, a.y + dy * t);
      const ratio = (e - prev) * invHoriz;
      prev = e;
      if (Math.abs(ratio) > tanMaxClimb || !Number.isFinite(ratio)) return SLOPE_FAIL;
      if (needSideSlopeCheck) {
        const tm = t - 0.5 / n;
        const pmx = a.x + dx * tm; const pmy = a.y + dy * tm;
        const l = elevXY(pmx - wuy, pmy + wux);
        const r = elevXY(pmx + wuy, pmy - wux);
        const diff = l - r;
        if (Math.abs(diff) > twoWTanMaxSide || !Number.isFinite(diff)) return SLOPE_FAIL;
      }
      if (ratio > worstRatio) worstRatio = ratio;
    }
    const worst = worstRatio > 0 ? Math.atan(worstRatio) / DEG : 0;
    let factor = 1;
    if (worst > 0) factor = Math.max(0.2, 1 - worst * (mover.isVehicle ? 0.03 : 0.035));
    if (mover.isVehicle && worst > 0) {
      const margin = clamp01(1 - worst / Math.max(mover.maxClimbDeg, 1e-6));
      factor *= Math.max(0.15, 0.4 + 0.6 * margin) / Math.max(0.15, 0.4 + 0.6 * clamp01(1 - worst / 30));
    }
    return { ok: true, factor };
  }

  const fullExposure = (len) => len;

  const probePt = { x: 0, y: 0 };
  const _segRes = { ok: true, len: 0, time: 0, exposed: 0, extraTime: 0, fences: EMPTY_ARR, railways: EMPTY_ARR, crossings: EMPTY_ARR, level: EMPTY_ARR, roadA: null, roadB: null, roadCost: undefined };

  function landCoverLatLonOf(p) {
    let ll = p._lcLl;
    if (ll) return ll;
    const e = oe + p.x;
    const n = on + p.y;
    ll = utmToLatLon(origin.zone, origin.hemisphere, e, n);
    Object.defineProperty(p, "_lcLl", { value: ll, enumerable: false, configurable: true });
    return ll;
  }

  function evalSegment(a, b, needMetrics = false, preLen = -1) {
    const dx = b.x - a.x; const dy = b.y - a.y;
    const len = preLen >= 0 ? preLen : Math.hypot(dx, dy);
    if (len < EPS) return { ok: true, len: 0, time: 0, exposed: 0, extraTime: 0, fences: EMPTY_ARR, railways: EMPTY_ARR, crossings: EMPTY_ARR, level: EMPTY_ARR };
    const sMinX = a.x < b.x ? a.x : b.x;
    const sMaxX = a.x > b.x ? a.x : b.x;
    const sMinY = a.y < b.y ? a.y : b.y;
    const sMaxY = a.y > b.y ? a.y : b.y;

    // здания
    if (hasBuildings) {
      for (let i = 0; i < buildings.length; i++) {
        const bl = buildings[i];
        if (sMaxX < bl.minX - clr || sMinX > bl.maxX + clr || sMaxY < bl.minY - clr || sMinY > bl.maxY + clr) continue;
        if (segPolyDistLt(a, b, bl.poly, clrLim)) return FAIL_BUILDING;
      }
    }

    // реки и укрытия: проверка перекрытия AABB перед поточечной выборкой
    const needCover = preferCover || needMetrics;
    let checkWater = false;
    if (hasRivers) {
      for (let i = 0; i < rivers.length; i++) {
        const r = rivers[i];
        if (!(sMaxX < r.minX - EPS || sMinX > r.maxX + EPS || sMaxY < r.minY - EPS || sMinY > r.maxY + EPS)) { checkWater = true; break; }
      }
    }
    let checkCover = false;
    let coverOnlyRaster = false;
    if (needCover && hasCover) {
      let hitLinesOrBld = false;
      for (let i = 0; i < coverLines.length; i++) {
        const c = coverLines[i];
        if (!(sMaxX < c.minX - c.radiusM || sMinX > c.maxX + c.radiusM || sMaxY < c.minY - c.radiusM || sMinY > c.maxY + c.radiusM)) { hitLinesOrBld = true; break; }
      }
      if (!hitLinesOrBld && hasBuildings) {
        for (let i = 0; i < buildings.length; i++) {
          const bl = buildings[i];
          if (!(sMaxX < bl.minX - buildingCoverDist || sMinX > bl.maxX + buildingCoverDist || sMaxY < bl.minY - buildingCoverDist || sMinY > bl.maxY + buildingCoverDist)) { hitLinesOrBld = true; break; }
        }
      }
      const hitAreas = coverIdx !== null && coverIdx.gridW > 0
        && !(oe + sMaxX < coverIdx.allMinX - EPS || oe + sMinX > coverIdx.allMaxX + EPS || on + sMaxY < coverIdx.allMinY - EPS || on + sMinY > coverIdx.allMaxY + EPS);
      checkCover = hitLinesOrBld || hitAreas;
      coverOnlyRaster = hitAreas && !hitLinesOrBld && !checkWater && !landCoverRaster;
    }

    let exposed = 0;
    let touchedWater = false;
    let n = 0;
    if (needCover && landCoverRaster && !checkWater && !coverOnlyRaster) {
      const llA = landCoverLatLonOf(a);
      const llB = landCoverLatLonOf(b);
      const covF = typeof landCoverRaster.coverFractionAlong === "function"
        ? landCoverRaster.coverFractionAlong(llA, llB)
        : Math.min(1, (() => { const seg = landCoverRaster.sampleSegment(llA, llB); return seg.forestFraction + seg.builtupFraction; })());
      exposed = Math.max(0, (1 - covF) * len);
    } else if (coverOnlyRaster) {
      const uax = oe + a.x, uay = on + a.y;
      const ubx = oe + b.x, uby = on + b.y;
      const { originX, originY, gridM, invGridM, gridW, gridH, state, buckets, polys } = coverIdx;
      let coveredFrac = 0;
      traverseGridDDA(uax, uay, ubx, uby, originX, originY, gridM, invGridM, gridW, gridH, (gi, t0, t1) => {
        const st = state[gi];
        if (st === 0) return false;
        if (st === 1) { coveredFrac += (t1 - t0); return false; }
        const spanLen = (t1 - t0) * len;
        if (spanLen <= 1e-9) return false;
        const ns = Math.max(1, Math.ceil(spanLen / sampleStep));
        const arr = buckets[gi];
        let covCnt = 0;
        for (let i = 0; i < ns; i++) {
          const tm = t0 + ((i + 0.5) / ns) * (t1 - t0);
          const ux = uax + dx * tm;
          const uy = uay + dy * tm;
          for (let k = 0; k < arr.length; k++) {
            const c = polys[arr[k]];
            if (ux < c.minX - EPS || ux > c.maxX + EPS || uy < c.minY - EPS || uy > c.maxY + EPS) continue;
            if (pointInPolyXY(ux, uy, c.poly)) { covCnt++; break; }
          }
        }
        coveredFrac += ((t1 - t0) * covCnt) / ns;
        return false;
      });
      exposed = Math.max(0, (1 - coveredFrac) * len);
    } else if (checkWater || checkCover) {
      n = Math.max(2, Math.ceil(len / sampleStep));
      const stepLen = len / n;
      for (let i = 0; i <= n; i++) {
        if (checkWater) {
          const t = i / n;
          probePt.x = a.x + dx * t;
          probePt.y = a.y + dy * t;
          if (inWater(probePt)) {
            if (!onCrossing(probePt)) return FAIL_RIVER;
            touchedWater = true;
          }
        }
        if (i < n && needCover) {
          if (checkCover) {
            const tm = (i + 0.5) / n;
            probePt.x = a.x + dx * tm;
            probePt.y = a.y + dy * tm;
            if (!inCover(probePt)) exposed += stepLen;
          }
        }
      }
      if (needCover && !checkCover) exposed = fullExposure(len);
    } else if (needCover) {
      exposed = fullExposure(len);
    }

    // заборы
    let crossedF = EMPTY_ARR;
    let extraTime = 0;
    if (hasFences) {
      for (let fi = 0; fi < fences.length; fi++) {
        const f = fences[fi];
        if (sMaxX < f.minX - EPS || sMinX > f.maxX + EPS || sMaxY < f.minY - EPS || sMinY > f.maxY + EPS) continue;
        let hit = false;
        for (let i = 0; i + 1 < f.line.length; i++) if (segmentsIntersect(a, b, f.line[i], f.line[i + 1])) { hit = true; break; }
        if (!hit) continue;
        const rule = fenceRule(f.type, mover);
        if (rule.mode === "impassable") return FAIL_FENCE;
        if (needMetrics) {
          if (crossedF === EMPTY_ARR) crossedF = [];
          crossedF.push({ id: f.id, type: f.type, mode: rule.mode });
        }
        if (!mover.isVehicle) {
          const inf = PF.infantry ?? {};
          extraTime += (inf.fenceVaultTimeS ?? 6) + 1 / (inf.fenceCrossSpeedMps ?? 0.4) - 1 / baseSpeed;
        } else {
          extraTime += (rule.def.breachTimeS ?? 4) + (1 / ((rule.def.breachSpeedFactor ?? 0.35) * baseSpeed) - 1 / baseSpeed) * Math.max(1, clr * 2);
        }
      }
    }

    // железные дороги / насыпи
    let crossedR = EMPTY_ARR;
    let usedLevel = EMPTY_ARR;
    if (hasRailways) {
      for (let ri = 0; ri < railways.length; ri++) {
        const r = railways[ri];
        if (sMaxX < r.minX - EPS || sMinX > r.maxX + EPS || sMaxY < r.minY - EPS || sMinY > r.maxY + EPS) continue;
        const hits = [];
        for (let i = 0; i + 1 < r.line.length; i++) {
          const t = intersectionT(a, b, r.line[i], r.line[i + 1]);
          if (t !== null) hits.push(t);
          else if (segmentsIntersect(a, b, r.line[i], r.line[i + 1])) hits.push(0.5);
        }
        if (r.poly) {
          let polyHit = pointInPoly(a, r.poly) || pointInPoly(b, r.poly);
          if (!polyHit) {
            const pn = r.poly.length;
            for (let k = 0; k < pn; k++) {
              if (segmentsIntersect(a, b, r.poly[k], r.poly[(k + 1) % pn])) { polyHit = true; break; }
            }
          }
          if (polyHit) hits.push(0.5);
        }
        if (!hits.length) continue;
        let viaLevel = true;
        for (let hi = 0; hi < hits.length; hi++) {
          const t = hits[hi];
          probePt.x = a.x + dx * t;
          probePt.y = a.y + dy * t;
          let lc = null;
          for (let li = 0; li < levelCrossings.length; li++) {
            const c = levelCrossings[li];
            if (probePt.x < c.minX - EPS || probePt.x > c.maxX + EPS || probePt.y < c.minY - EPS || probePt.y > c.maxY + EPS) continue;
            if (pointInPoly(probePt, c.poly)) { lc = c; break; }
          }
          if (lc) {
            if (needMetrics) {
              if (usedLevel === EMPTY_ARR) usedLevel = [];
              if (!usedLevel.includes(lc.id)) usedLevel.push(lc.id);
            }
          } else {
            viaLevel = false;
          }
        }
        if (viaLevel) continue;
        if (mover.isVehicle) return FAIL_RAILWAY;
        if (needMetrics) {
          if (crossedR === EMPTY_ARR) crossedR = [];
          crossedR.push({ id: r.id, type: r.type });
        }
        const inf = PF.infantry ?? {};
        extraTime += (inf.railwayCrossTimeS ?? 8) + 2 / (inf.railwayCrossSpeedMps ?? 0.5) - 2 / baseSpeed;
      }
    }

    const slope = slopeCheck(a, b, len);
    if (!slope.ok) return FAIL_SLOPE;
    const clampedExtra = Math.max(0, extraTime);
    const time = len / (baseSpeed * slope.factor) + clampedExtra;

    // использованные переправы нужны только для итоговых метрик маршрута
    let used = EMPTY_ARR;
    if (needMetrics && hasCrossings && touchedWater) {
      const cn = n || Math.max(2, Math.ceil(len / sampleStep));
      for (let ci = 0; ci < crossings.length; ci++) {
        const c = crossings[ci];
        if (sMaxX < c.minX - EPS || sMinX > c.maxX + EPS || sMaxY < c.minY - EPS || sMinY > c.maxY + EPS) continue;
        let inC = false; let inW = false;
        for (let i = 0; i <= cn; i++) {
          const t = i / cn;
          probePt.x = a.x + dx * t;
          probePt.y = a.y + dy * t;
          if (pointInPoly(probePt, c.poly)) { inC = true; if (inWater(probePt)) inW = true; }
        }
        if (inC && inW) {
          if (used === EMPTY_ARR) used = [];
          used.push({ id: c.id, type: c.type });
        }
      }
    }
    if (!needMetrics) {
      _segRes.len = len;
      _segRes.time = time;
      _segRes.exposed = exposed;
      _segRes.extraTime = clampedExtra;
      _segRes.roadA = a;
      _segRes.roadB = b;
      _segRes.roadCost = undefined;
      return _segRes;
    }
    return { ok: true, len, time, exposed, extraTime: clampedExtra, fences: crossedF, railways: crossedR, crossings: used, level: usedLevel, roadA: a, roadB: b };
  }


  // --- дороги боевой местности: учитываются только при явной подсказке маршрута.
  // Проекция и плоский 2D-индекс дорог кэшируются в WeakMap по массиву req.roadSegments.
  const roadLines = [];
  const wantRoads = Array.isArray(req.roadSegments) && req.roadSegments.length > 0 && ((req.preferRoads === true && req.avoidRoads !== true && mover.isVehicle) || req.avoidRoads === true);
  const roadIdx = wantRoads ? getRoadIndex(req.roadSegments, origin.zone, origin.hemisphere) : null;
  const allRoadSegs = roadIdx ? roadIdx.segs : EMPTY_ARR;
  if (roadIdx && allRoadSegs.length > 0) {
    const uMinX = oe + minX; const uMaxX = oe + maxX;
    const uMinY = on + minY; const uMaxY = on + maxY;
    if (!(uMaxX < roadIdx.allMinX || uMinX > roadIdx.allMaxX || uMaxY < roadIdx.allMinY || uMinY > roadIdx.allMaxY)) {
      for (let si = 0; si < allRoadSegs.length; si++) {
        const s = allRoadSegs[si];
        const w = s.halfW + 0.5;
        if (s.maxX + w < uMinX || s.minX - w > uMaxX || s.maxY + w < uMinY || s.minY - w > uMaxY) continue;
        const ax = s.ax - oe; const ay = s.ay - on;
        const dx = s.dx; const dy = s.dy;
        let t0 = 0, t1 = 1;
        let inside = true;
        const p0 = -dx, q0 = ax - minX + w;
        if (Math.abs(p0) < 1e-12) { if (q0 < 0) inside = false; }
        else { const t = q0 / p0; if (p0 < 0) { if (t > t1) inside = false; else if (t > t0) t0 = t; } else { if (t < t0) inside = false; else if (t < t1) t1 = t; } }
        if (inside) {
          const p1 = dx, q1 = maxX + w - ax;
          if (Math.abs(p1) < 1e-12) { if (q1 < 0) inside = false; }
          else { const t = q1 / p1; if (p1 < 0) { if (t > t1) inside = false; else if (t > t0) t0 = t; } else { if (t < t0) inside = false; else if (t < t1) t1 = t; } }
        }
        if (inside) {
          const p2 = -dy, q2 = ay - minY + w;
          if (Math.abs(p2) < 1e-12) { if (q2 < 0) inside = false; }
          else { const t = q2 / p2; if (p2 < 0) { if (t > t1) inside = false; else if (t > t0) t0 = t; } else { if (t < t0) inside = false; else if (t < t1) t1 = t; } }
        }
        if (inside) {
          const p3 = dy, q3 = maxY + w - ay;
          if (Math.abs(p3) < 1e-12) { if (q3 < 0) inside = false; }
          else { const t = q3 / p3; if (p3 < 0) { if (t > t1) inside = false; else if (t > t0) t0 = t; } else { if (t < t0) inside = false; else if (t < t1) t1 = t; } }
        }
        if (!inside) continue;
        const ca = { x: ax + dx * t0, y: ay + dy * t0 };
        const cb = { x: ax + dx * t1, y: ay + dy * t1 };
        roadLines.push({
          a: ca, b: cb, halfW: s.halfW, surface: s.surface,
          minX: ca.x < cb.x ? ca.x : cb.x, maxX: ca.x > cb.x ? ca.x : cb.x,
          minY: ca.y < cb.y ? ca.y : cb.y, maxY: ca.y > cb.y ? ca.y : cb.y,
        });
      }
    }
  }
  const preferRoads = roadLines.length > 0 && req.preferRoads === true && req.avoidRoads !== true && mover.isVehicle;
  const avoidRoads = roadLines.length > 0 && req.avoidRoads === true;
  const segFactors = preferRoads ? new Float64Array(allRoadSegs.length) : null;
  let roadFactor = 1;
  if (preferRoads) {
    const gait = req.gait ?? "walk";
    const roadFactors = new Map();
    for (let i = 0; i < roadIdx.surfaces.length; i++) {
      const sf = roadIdx.surfaces[i];
      const f = getCachedRoadFactor(mover.id, gait, sf);
      roadFactors.set(sf, f);
      if (f < roadFactor) roadFactor = f;
    }
    for (let si = 0; si < allRoadSegs.length; si++) {
      segFactors[si] = roadFactors.get(allRoadSegs[si].surface);
    }
  }
  const candStamp = (preferRoads || avoidRoads) ? new Int32Array(allRoadSegs.length) : null;
  const candList = [];
  let candStampId = 0;
  const roadProbe = { x: 0, y: 0 };

  const ivBuf = new Float64Array(2);
  const ivT0 = [];
  const ivT1 = [];
  const ivSi = [];
  const ivPts = [];

  const edgeMayTouchRoad = (a, b) => {
    if (!roadIdx || allRoadSegs.length === 0) return false;
    const ax = oe + a.x; const ay = on + a.y;
    const bx = oe + b.x; const by = on + b.y;
    const eMinX = ax < bx ? ax : bx; const eMaxX = ax > bx ? ax : bx;
    const eMinY = ay < by ? ay : by; const eMaxY = ay > by ? ay : by;
    if (eMaxX < roadIdx.allMinX || eMinX > roadIdx.allMaxX || eMaxY < roadIdx.allMinY || eMinY > roadIdx.allMaxY) return false;
    const { gridM, invGridM, gridW, gridH, originX, originY, occupied } = roadIdx;
    const gx0 = Math.max(0, Math.floor((eMinX - originX) * invGridM));
    const gx1 = Math.min(gridW - 1, Math.floor((eMaxX - originX) * invGridM));
    const gy0 = Math.max(0, Math.floor((eMinY - originY) * invGridM));
    const gy1 = Math.min(gridH - 1, Math.floor((eMaxY - originY) * invGridM));
    if ((gx1 - gx0 + 1) * (gy1 - gy0 + 1) <= 4) {
      for (let gy = gy0; gy <= gy1; gy++) {
        const rowOff = gy * gridW;
        for (let gx = gx0; gx <= gx1; gx++) {
          if (occupied[rowOff + gx]) return true;
        }
      }
      return false;
    }
    return traverseGridDDA(ax, ay, bx, by, originX, originY, gridM, invGridM, gridW, gridH, (gi) => occupied[gi] !== 0);
  };

  const edgeCost = (info) => {
    const c = preferCover ? info.time + exposureWeight * (info.exposed / baseSpeed) : info.time;
    if ((!preferRoads && !avoidRoads) || !info.ok || !(info.len > 0)) return c;
    if (info.roadCost !== undefined) return info.roadCost;
    const a = info.roadA; const b = info.roadB;
    const ax = oe + a.x; const ay = on + a.y;
    const bx = oe + b.x; const by = on + b.y;
    const eMinX = ax < bx ? ax : bx; const eMaxX = ax > bx ? ax : bx;
    const eMinY = ay < by ? ay : by; const eMaxY = ay > by ? ay : by;
    if (eMaxX < roadIdx.allMinX || eMinX > roadIdx.allMaxX || eMaxY < roadIdx.allMinY || eMinY > roadIdx.allMaxY) {
      info.roadCost = c;
      return c;
    }
    const { gridM, invGridM, gridW, gridH, originX, originY, buckets, occupied } = roadIdx;
    const gx0 = Math.max(0, Math.floor((eMinX - originX) * invGridM));
    const gx1 = Math.min(gridW - 1, Math.floor((eMaxX - originX) * invGridM));
    const gy0 = Math.max(0, Math.floor((eMinY - originY) * invGridM));
    const gy1 = Math.min(gridH - 1, Math.floor((eMaxY - originY) * invGridM));
    candList.length = 0;
    const sid = ++candStampId;
    if ((gx1 - gx0 + 1) * (gy1 - gy0 + 1) <= 4) {
      for (let gy = gy0; gy <= gy1; gy++) {
        const rowOff = gy * gridW;
        for (let gx = gx0; gx <= gx1; gx++) {
          const gi = rowOff + gx;
          if (!occupied[gi]) continue;
          const arr = buckets[gi];
          for (let k = 0; k < arr.length; k++) {
            const si = arr[k];
            if (candStamp[si] === sid) continue;
            candStamp[si] = sid;
            const s = allRoadSegs[si];
            if (eMaxX < s.eMinX || eMinX > s.eMaxX || eMaxY < s.eMinY || eMinY > s.eMaxY) continue;
            candList.push(si);
          }
        }
      }
    } else {
      traverseGridDDA(ax, ay, bx, by, originX, originY, gridM, invGridM, gridW, gridH, (gi) => {
        if (!occupied[gi]) return false;
        const arr = buckets[gi];
        for (let k = 0; k < arr.length; k++) {
          const si = arr[k];
          if (candStamp[si] === sid) continue;
          candStamp[si] = sid;
          const s = allRoadSegs[si];
          if (eMaxX < s.eMinX || eMinX > s.eMaxX || eMaxY < s.eMinY || eMinY > s.eMaxY) continue;
          candList.push(si);
        }
        return false;
      });
    }
    const cc = candList.length;
    if (cc === 0) {
      info.roadCost = c;
      return c;
    }
    const edx = bx - ax; const edy = by - ay;
    const eLenSq = edx * edx + edy * edy;
    const invELen = 1 / info.len;
    const eNx = -edy * invELen;
    const eNy = edx * invELen;
    ivT0.length = 0; ivT1.length = 0; ivSi.length = 0;
    for (let k = 0; k < cc; k++) {
      const si = candList[k];
      const s = allRoadSegs[si];
      // Быстрый отсев по перпендикулярному расстоянию от центра сегмента дороги до линии ребра.
      const pd = (s.mx - ax) * eNx + (s.my - ay) * eNy;
      if (pd > s.halfLenPlusHw || pd < -s.halfLenPlusHw) continue;
      if (segmentCapsuleInterval(ax, ay, edx, edy, eLenSq, s, ivBuf)) {
        ivT0.push(ivBuf[0]);
        ivT1.push(ivBuf[1]);
        ivSi.push(si);
      }
    }
    const m = ivT0.length;
    if (m === 0) {
      info.roadCost = c;
      return c;
    }
    if (preferRoads) {
      let savingFrac = 0;
      if (m === 1) {
        savingFrac = (1 - segFactors[ivSi[0]]) * (ivT1[0] - ivT0[0]);
      } else {
        let sameFactor = true;
        const f0 = segFactors[ivSi[0]];
        for (let k = 1; k < m; k++) if (segFactors[ivSi[k]] !== f0) { sameFactor = false; break; }
        if (sameFactor) {
          // Сортируем 2..k интервалов по t0 и объединяем.
          for (let i = 1; i < m; i++) {
            const t0 = ivT0[i]; const t1 = ivT1[i];
            let j = i - 1;
            while (j >= 0 && ivT0[j] > t0) { ivT0[j + 1] = ivT0[j]; ivT1[j + 1] = ivT1[j]; j--; }
            ivT0[j + 1] = t0; ivT1[j + 1] = t1;
          }
          let cur0 = ivT0[0]; let cur1 = ivT1[0]; let covered = 0;
          for (let k = 1; k < m; k++) {
            if (ivT0[k] <= cur1) { if (ivT1[k] > cur1) cur1 = ivT1[k]; }
            else { covered += cur1 - cur0; cur0 = ivT0[k]; cur1 = ivT1[k]; }
          }
          covered += cur1 - cur0;
          savingFrac = (1 - f0) * covered;
        } else {
          ivPts.length = 0;
          for (let k = 0; k < m; k++) { ivPts.push(ivT0[k], ivT1[k]); }
          ivPts.sort((u, v) => u - v);
          for (let k = 0; k + 1 < ivPts.length; k++) {
            const a0 = ivPts[k]; const b0 = ivPts[k + 1];
            if (b0 - a0 <= 1e-12) continue;
            const mid = (a0 + b0) * 0.5;
            let bestSi = Infinity;
            for (let q = 0; q < m; q++) {
              if (mid >= ivT0[q] && mid <= ivT1[q] && ivSi[q] < bestSi) bestSi = ivSi[q];
            }
            if (bestSi !== Infinity) savingFrac += (1 - segFactors[bestSi]) * (b0 - a0);
          }
        }
      }
      const cost = c - (info.time - info.extraTime) * savingFrac;
      info.roadCost = cost;
      return cost;
    }
    // avoidRoads: доля открытой дороги
    // Объединяем интервалы дороги
    if (m > 1) {
      for (let i = 1; i < m; i++) {
        const t0 = ivT0[i]; const t1 = ivT1[i];
        let j = i - 1;
        while (j >= 0 && ivT0[j] > t0) { ivT0[j + 1] = ivT0[j]; ivT1[j + 1] = ivT1[j]; j--; }
        ivT0[j + 1] = t0; ivT1[j + 1] = t1;
      }
    }
    let openFrac = 0;
    if (!hasCover) {
      let cur0 = ivT0[0]; let cur1 = ivT1[0];
      for (let k = 1; k < m; k++) {
        if (ivT0[k] <= cur1) { if (ivT1[k] > cur1) cur1 = ivT1[k]; }
        else { openFrac += cur1 - cur0; cur0 = ivT0[k]; cur1 = ivT1[k]; }
      }
      openFrac += cur1 - cur0;
    } else {
      const stepM = Math.max(2, Math.min(4, cell));
      const ldx = b.x - a.x; const ldy = b.y - a.y;
      let cur0 = ivT0[0]; let cur1 = ivT1[0];
      const evalSpan = (s0, s1) => {
        const spanLen = (s1 - s0) * info.len;
        const ns = Math.max(1, Math.ceil(spanLen / stepM));
        let openCnt = 0;
        for (let i = 0; i < ns; i++) {
          const t = s0 + ((i + 0.5) / ns) * (s1 - s0);
          roadProbe.x = a.x + ldx * t;
          roadProbe.y = a.y + ldy * t;
          if (!inCover(roadProbe)) openCnt++;
        }
        openFrac += ((s1 - s0) * openCnt) / ns;
      };
      for (let k = 1; k < m; k++) {
        if (ivT0[k] <= cur1) { if (ivT1[k] > cur1) cur1 = ivT1[k]; }
        else { evalSpan(cur0, cur1); cur0 = ivT0[k]; cur1 = ivT1[k]; }
      }
      evalSpan(cur0, cur1);
    }
    // допущение: у зоны контакта открытая дорога дороже обычной открытой местности на 50%.
    const cost = c + 0.5 * info.time * openFrac;
    info.roadCost = cost;
    return cost;
  };

  let rasterCoverIrrelevant = false;
  if (preferCover && landCoverRaster && typeof landCoverRaster.hasCoverInEllipse === "function" && !elevationAt) {
    const llS = utmToLatLon(origin.zone, origin.hemisphere, oe + S.x, on + S.y);
    const llG = utmToLatLon(origin.zone, origin.hemisphere, oe + Gt.x, on + Gt.y);
    const directCover = typeof landCoverRaster.coverFractionAlong === "function"
      ? landCoverRaster.coverFractionAlong(llS, llG)
      : 1;
    if (directCover === 0) {
      const weight = Number.isFinite(exposureWeight) && exposureWeight > 0 ? exposureWeight : 0;
      rasterCoverIrrelevant = !landCoverRaster.hasCoverInEllipse(llS, llG, 1 + weight);
    } else if (directCover >= 1 - 1e-12) {
      // Полностью укрытая прямая не дороже любого более длинного пути: время растёт с длиной, штраф за открытость неотрицателен.
      rasterCoverIrrelevant = true;
    }
  }

  let pts = null;
  // Прямой маршрут без DEM: используем его, только если доказана связность исходного графа.
  // Исходное спрямление первым делом проверяет прямую старт->цель.
  if (!preferRoads && !avoidRoads && !elevationAt && Number.isFinite(baseSpeed) && baseSpeed > 0 && (!preferCover || !hasCover || rasterCoverIrrelevant)
      && Number.isFinite(cell) && cell > 0) {
    const radius = req.neighborRadiusM ?? cell * 2.9;
    const D = dist(S, Gt);
    if (Number.isFinite(radius) && radius >= cell * 2.9 && Number.isFinite(D) && D < 1e6) {
      const direct = evalSegment(S, Gt, false);
      if (direct.ok && direct.extraTime === 0) {
        const linked = (a, b) =>
          Math.abs(Math.floor(a.x / radius) - Math.floor(b.x / radius)) <= 1
          && Math.abs(Math.floor(a.y / radius) - Math.floor(b.y / radius)) <= 1
          && dist(a, b) <= radius + EPS;
        if (linked(S, Gt) && D >= 1) {
          pts = [{ x: S.x, y: S.y }, { x: Gt.x, y: Gt.y }];
        } else if (!req.bounds || Number.isFinite(minX + maxX + minY + maxY)) {
          const xs = [], ys = [];
          const ox = Math.floor(minX / cell) * cell;
          const oy = Math.floor(minY / cell) * cell;
          const estimate = ((maxX - minX) / cell + 1) * ((maxY - minY) / cell + 1);
          if (Number.isFinite(estimate) && estimate >= 0 && estimate <= 24000) {
            for (let x = ox; x <= maxX + EPS; x += cell) {
              if (x >= minX - EPS && x <= maxX + EPS) xs.push(x);
              if (xs.length > 24000) break;
            }
            for (let y = oy; y <= maxY + EPS; y += cell) {
              if (y >= minY - EPS && y <= maxY + EPS) ys.push(y);
              if (ys.length > 24000) break;
            }
          }
          const nearest = (arr, v) => {
            if (!arr.length) return -1;
            let lo = 0, hi = arr.length - 1;
            while (lo < hi) {
              const mid = (lo + hi) >> 1;
              if (arr[mid] < v) lo = mid + 1; else hi = mid;
            }
            if (lo > 0 && Math.abs(arr[lo - 1] - v) <= Math.abs(arr[lo] - v)) lo--;
            return lo;
          };
          let ix = nearest(xs, S.x), iy = nearest(ys, S.y);
          const tx = nearest(xs, Gt.x), ty = nearest(ys, Gt.y);
          const validLattice = (p) => !blockedByBuilding(p) && !(inWater(p) && !onCrossing(p));
          const edgeOK = (a, b) => {
            if (!linked(a, b)) return false;
            if (!hasBuildings && !hasRivers && !hasFences && !hasRailways) return true;
            const info = evalSegment(a, b, false);
            return info.ok;
          };
          let ok = ix >= 0 && iy >= 0 && tx >= 0 && ty >= 0 && xs.length <= 24000 && ys.length <= 24000;
          if (ok) {
            let cur = { x: xs[ix], y: ys[iy] };
            ok = validLattice(cur) && edgeOK(S, cur);
            while (ok && (ix !== tx || iy !== ty)) {
              ix += Math.sign(tx - ix) * Math.min(2, Math.abs(tx - ix));
              iy += Math.sign(ty - iy) * Math.min(2, Math.abs(ty - iy));
              const next = { x: xs[ix], y: ys[iy] };
              ok = validLattice(next) && edgeOK(cur, next);
              cur = next;
            }
            if (ok) ok = edgeOK(cur, Gt);
          }
          if (ok && D >= 1) pts = [{ x: S.x, y: S.y }, { x: Gt.x, y: Gt.y }];
        }
      }
    }
  }
  if (!pts) {
    // --- узлы
    const nodes = [];
    const addNode = (p, tag) => { nodes.push({ x: p.x, y: p.y, tag }); return nodes.length - 1; };
    addNode(S, "start");
    addNode(Gt, "goal");

    for (let bi = 0; bi < buildings.length; bi++) {
      const exp = offsetConvex(buildings[bi].poly, clr + 0.02);
      for (let vi = 0; vi < exp.length; vi++) addNode(exp[vi], "building");
    }

    const endpointNodes = (line, extra) => {
      const out = [];
      const ends = [[line[0], line[1]], [line[line.length - 1], line[line.length - 2]]];
      for (const [end, inner] of ends) {
        const L = Math.hypot(end.x - inner.x, end.y - inner.y) || 1;
        const ux = (end.x - inner.x) / L; const uy = (end.y - inner.y) / L;
        for (const off of [extra, extra + 3]) {
          out.push({ x: end.x + ux * off, y: end.y + uy * off });
          out.push({ x: end.x + ux * off - uy * off, y: end.y + uy * off + ux * off });
          out.push({ x: end.x + ux * off + uy * off, y: end.y + uy * off - ux * off });
        }
      }
      return out;
    };
    for (const f of fences) {
      for (const v of f.line) addNode(v, "fence_vertex");
      for (const p of endpointNodes(f.line, clr + 0.5)) addNode(p, "fence_end");
    }
    for (const r of railways) for (const p of endpointNodes(r.line, clr + 0.5)) addNode(p, "railway_end");
    const portalPoints = (poly) => {
      const c = { x: 0, y: 0 };
      for (const p of poly) { c.x += p.x / poly.length; c.y += p.y / poly.length; }
      const out = [c];
      for (const v of poly) out.push({ x: c.x + (v.x - c.x) * 1.15, y: c.y + (v.y - c.y) * 1.15 });
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i]; const b = poly[(i + 1) % poly.length];
        const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        out.push({ x: c.x + (m.x - c.x) * 1.2, y: c.y + (m.y - c.y) * 1.2 });
      }
      return out;
    };
    for (const c of crossings) for (const p of portalPoints(c.poly)) addNode(p, "crossing");
    for (const c of levelCrossings) for (const p of portalPoints(c.poly)) addNode(p, "level_crossing");

    // фильтрация уже добавленных опорных узлов (S и Gt всегда допустимы)
    const validNodes = [nodes[0], nodes[1]];
    for (let i = 2; i < nodes.length; i++) {
      const p = nodes[i];
      if (p.x < minX - EPS || p.x > maxX + EPS || p.y < minY - EPS || p.y > maxY + EPS) continue;
      if (blockedByBuilding(p)) continue;
      if (inWater(p) && !onCrossing(p)) continue;
      validNodes.push(p);
    }


    // узлы дорог: вершины, проекции начала и цели и промежуточные точки вдоль дорог
    if (preferRoads) {
      const addRoadNode = (a) => {
        const p = { x: a.x, y: a.y, tag: "road" };
        if (p.x < minX - EPS || p.x > maxX + EPS || p.y < minY - EPS || p.y > maxY + EPS) return;
        if (blockedByBuilding(p)) return;
        if (inWater(p) && !onCrossing(p)) return;
        validNodes.push(p);
      };
      const totalRoadM = roadLines.reduce((sum, r) => sum + Math.hypot(r.b.x - r.a.x, r.b.y - r.a.y), 0);
      const effRadius = req.neighborRadiusM ?? (openTerrain && cell >= 16 ? cell * 1.5 : cell * 2.9);
      const step = Math.min(effRadius * 0.9, Math.max(cell, 4, totalRoadM / 4000));
      for (const r of roadLines) {
        const a = r.a, b = r.b;
        const dx = b.x - a.x, dy = b.y - a.y;
        const L = Math.hypot(dx, dy);
        const n = Math.max(1, Math.ceil(L / step));
        for (let k = 0; k <= n; k++) addRoadNode({ x: a.x + dx * k / n, y: a.y + dy * k / n });
        if (L > EPS) {
          for (const e of [S, Gt]) {
            const t = Math.max(0, Math.min(1, ((e.x - a.x) * dx + (e.y - a.y) * dy) / (L * L)));
            addRoadNode({ x: a.x + dx * t, y: a.y + dy * t });
          }
        }
      }
      if (roadIdx && roadIdx.intersections.length) {
        const ints = roadIdx.intersections;
        for (let i = 0; i < ints.length; i++) {
          addRoadNode({ x: ints[i].x - oe, y: ints[i].y - on });
        }
      }
    }

    // решётка (квадратная, в метрах) — фильтрация на лету без лишних аллокаций
    const ox = Math.floor(minX / cell) * cell;
    const oy = Math.floor(minY / cell) * cell;
    const latProbe = { x: 0, y: 0 };
    for (let x = ox; x <= maxX + EPS; x += cell) {
      if (x < minX - EPS || x > maxX + EPS) continue;
      latProbe.x = x;
      for (let y = oy; y <= maxY + EPS; y += cell) {
        if (y < minY - EPS || y > maxY + EPS) continue;
        latProbe.y = y;
        if (blockedByBuilding(latProbe)) continue;
        if (inWater(latProbe) && !onCrossing(latProbe)) continue;
        validNodes.push({ x, y });
      }
    }
    const vNodes = validNodes;
    const N = vNodes.length;

    // --- граф: соседи в радиусе (плоская 2D-сетка корзин вместо Map)
    // На открытой местности с крупной решёткой достаточно 8-связности (спрямление сгладит углы).
    const radius = req.neighborRadiusM ?? (openTerrain && cell >= 16 ? cell * 1.5 : cell * 2.9);
    const radiusLim = radius + EPS;
    const radiusLimSq = radiusLim * radiusLim;
    const ixMin = Math.floor(minX / radius) - 1;
    const ixMax = Math.floor(maxX / radius) + 1;
    const iyMin = Math.floor(minY / radius) - 1;
    const iyMax = Math.floor(maxY / radius) + 1;
    const gridW = ixMax - ixMin + 1;
    const gridH = iyMax - iyMin + 1;
    const useFlatGrid = gridW > 0 && gridH > 0 && gridW * gridH <= 262144;
    const flatBuckets = useFlatGrid ? new Array(gridW * gridH) : null;
    const buckets = useFlatGrid ? null : new Map();
    const bucketKey = (ix, iy) => (ix + 1048576) * 2097152 + (iy + 1048576);
    for (let i = 0; i < N; i++) {
      const p = vNodes[i];
      const ix = Math.floor(p.x / radius);
      const iy = Math.floor(p.y / radius);
      if (useFlatGrid) {
        const gi = (iy - iyMin) * gridW + (ix - ixMin);
        let arr = flatBuckets[gi];
        if (!arr) { arr = []; flatBuckets[gi] = arr; }
        arr.push(i);
      } else {
        const k = bucketKey(ix, iy);
        let arr = buckets.get(k);
        if (!arr) { arr = []; buckets.set(k, arr); }
        arr.push(i);
      }
    }

    const segInfo = (i, j) => (i < j ? evalSegment(vNodes[i], vNodes[j], false) : evalSegment(vNodes[j], vNodes[i], false));

    // Дейкстра: исходный порядок обхода сохраняет выбор при равных путях.
    const g = new Float64Array(N).fill(Infinity);
    const prev = new Int32Array(N).fill(-1);
    const done = new Uint8Array(N);
    g[0] = 0;
    const heapC = [];
    const heapI = [];
    const push = (c, idx) => {
      heapC.push(c);
      heapI.push(idx);
      let k = heapC.length - 1;
      while (k > 0) {
        const par = (k - 1) >> 1;
        const pc = heapC[par];
        if (c < pc || (c === pc && idx < heapI[par])) {
          heapC[k] = pc; heapI[k] = heapI[par];
          heapC[par] = c; heapI[par] = idx;
          k = par;
        } else break;
      }
    };
    const pop = () => {
      const topI = heapI[0];
      const lastC = heapC.pop();
      const lastI = heapI.pop();
      const len = heapC.length;
      if (len) {
        heapC[0] = lastC;
        heapI[0] = lastI;
        let k = 0;
        for (;;) {
          const l = (k << 1) + 1;
          const r = l + 1;
          let m = k;
          if (l < len && (heapC[l] < heapC[m] || (heapC[l] === heapC[m] && heapI[l] < heapI[m]))) m = l;
          if (r < len && (heapC[r] < heapC[m] || (heapC[r] === heapC[m] && heapI[r] < heapI[m]))) m = r;
          if (m === k) break;
          const tc = heapC[k]; const ti = heapI[k];
          heapC[k] = heapC[m]; heapI[k] = heapI[m];
          heapC[m] = tc; heapI[m] = ti;
          k = m;
        }
      }
      return topI;
    };

    const neighBuf = [];
    const canPrune = Number.isFinite(baseSpeed) && baseSpeed > 0;
    const useHeuristic = canPrune && (!preferCover || (exposureWeight >= 0 && Number.isFinite(exposureWeight)));
    const invFastSpeed = useHeuristic ? (preferRoads ? roadFactor / baseSpeed : 1 / baseSpeed) : 0;
    push(useHeuristic ? Math.hypot(Gt.x - S.x, Gt.y - S.y) * invFastSpeed : 0, 0);
    while (heapC.length) {
      const i = pop();
      if (done[i]) continue;
      done[i] = 1;
      if (i === 1) break;
      const pi = vNodes[i];
      const gi = g[i];
      const ix = Math.floor(pi.x / radius);
      const iy = Math.floor(pi.y / radius);
      const invBaseSpeed = canPrune ? 1 / baseSpeed : 0;
      for (let ddx = -1; ddx <= 1; ddx++) {
        const bx = ix + ddx;
        if (useFlatGrid && (bx < ixMin || bx > ixMax)) continue;
        for (let ddy = -1; ddy <= 1; ddy++) {
          const by = iy + ddy;
          let arr;
          if (useFlatGrid) {
            if (by < iyMin || by > iyMax) continue;
            arr = flatBuckets[(by - iyMin) * gridW + (bx - ixMin)];
          } else {
            arr = buckets.get(bucketKey(bx, by));
          }
          if (!arr) continue;
          for (let ai = 0; ai < arr.length; ai++) {
            const j = arr[ai];
            if (j === i || done[j]) continue;
            const pj = vNodes[j];
            const ex = pj.x - pi.x; const ey = pj.y - pi.y;
            const d2 = ex * ex + ey * ey;
            if (d2 > radiusLimSq) continue;
            const d = Math.sqrt(d2);
            if (useHeuristic && g[j] !== Infinity && d >= EPS) {
              const lower = preferRoads && edgeMayTouchRoad(pi, pj) ? d * invFastSpeed : d * invBaseSpeed;
              const margin = (Math.abs(gi) + Math.abs(lower) + 1) * 1e-10;
              if (gi + lower - margin >= g[j]) continue;
            }
            const info = i < j ? evalSegment(pi, pj, false, d) : evalSegment(pj, pi, false, d);
            if (!info.ok) continue;
            const ng = gi + edgeCost(info);
            if (ng < g[j] - 1e-12) {
              g[j] = ng;
              prev[j] = i;
              push(useHeuristic ? ng + Math.hypot(Gt.x - pj.x, Gt.y - pj.y) * invFastSpeed : ng, j);
            }
          }
        }
      }
    }
    if (!Number.isFinite(g[1])) return fail("no passable route");

    const idxPath = [];
    for (let i = 1; i !== -1; i = prev[i]) idxPath.push(i);
    idxPath.reverse();
    pts = idxPath.map((i) => ({ x: vNodes[i].x, y: vNodes[i].y }));

    // --- спрямление: точный порядок исходного суммирования
    {
      const costs = new Float64Array(pts.length - 1);
      for (let k = 0; k + 1 < pts.length; k++) costs[k] = edgeCost(evalSegment(pts[k], pts[k + 1], false));
      const out = [pts[0]];
      let i = 0;
      while (i < pts.length - 1) {
        let best = i + 1;
        let available = i;
        let accumulated = 0;
        const prefix = [0];
        for (let j = pts.length - 1; j > i + 1; j--) {
          const direct = evalSegment(pts[i], pts[j], false);
          if (!direct.ok) continue;
          while (available < j) {
            accumulated += costs[available++];
            prefix.push(accumulated);
          }
          const sub = prefix[j - i];
          if (edgeCost(direct) <= sub + 1e-9) { best = j; break; }
        }
        out.push(pts[best]);
        i = best;
      }
      pts = out;
    }
  }

  // удалить дубликаты
  pts = pts.filter((p, i) => i === 0 || dist(p, pts[i - 1]) > 1e-6);

  // --- метрики
  let totalDistanceM = 0; let totalTimeS = 0; let exposedDistanceM = 0; let elevationGainM = 0;
  const crossedFences = []; const usedCrossings = []; const crossedObstacles = [];
  let fenceCrossings = 0; let railCrossings = 0;
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i]; const b = pts[i + 1];
    const info = evalSegment(a, b, true);
    totalDistanceM += info.len;
    totalTimeS += info.time;
    exposedDistanceM += info.exposed;
    for (const f of info.fences) { fenceCrossings++; if (!crossedFences.includes(f.id)) crossedFences.push(f.id); crossedObstacles.push({ id: f.id, kind: "fence", type: f.type, action: f.mode }); }
    for (const r of info.railways) { railCrossings++; crossedObstacles.push({ id: r.id, kind: r.type, action: "cross" }); }
    for (const c of info.crossings) if (!usedCrossings.some((u) => u.id === c.id)) { usedCrossings.push(c); crossedObstacles.push({ id: c.id, kind: c.type, action: "cross" }); }
    for (const id of info.level) if (!usedCrossings.some((u) => u.id === id)) { usedCrossings.push({ id, type: "level_crossing" }); crossedObstacles.push({ id, kind: "level_crossing", action: "cross" }); }
    if (elevationAt) {
      const n = Math.max(1, Math.ceil(info.len / 1));
      let prevE = elev(a);
      for (let k = 1; k <= n; k++) {
        const t = k / n;
        const e = elevXY(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t);
        if (e > prevE) elevationGainM += e - prevE;
        prevE = e;
      }
    }
  }
  const bypassedObstacles = [];
  for (const f of fences) if (!crossedFences.includes(f.id)) bypassedObstacles.push({ id: f.id, kind: "fence", type: f.type, action: "bypass" });
  for (const r of railways) {
    if (!crossedObstacles.some((o) => o.id === r.id)) {
      const lc = usedCrossings.find((u) => u.type === "level_crossing");
      bypassedObstacles.push({ id: r.id, kind: r.type, action: lc ? "via_level_crossing" : "bypass" });
    }
  }
  for (const b of buildings) bypassedObstacles.push({ id: b.id, kind: "building", action: "avoid" });

  const km = totalDistanceM / 1000;
  let fuelLiters = 0;
  let fatigueDelta = 0;
  const surfKey = surface === "asphalt" ? "road" : "offroad";
  if (mover.isVehicle) {
    const kin = mover.profile.kinematics ?? {};
    const rate = surfKey === "road" ? (kin.fuelLitersPerKmRoad ?? 1) : (kin.fuelLitersPerKmOffroad ?? 1.6);
    const grip = PROFILES.surfaceGrip?.[surface];
    const rrFactor = surfKey === "road" ? 1 : (grip?.rollingResistanceFactor ?? 1.4);
    const tonnes = (loadInfo ? loadInfo.totalMassKg : (mover.profile.massKg ?? 0)) / 1000;
    const massRatio = loadInfo ? loadInfo.massRatio : 1;
    fuelLiters = km * rate * massRatio * (surfKey === "road" ? 1 : 1 + 0.15 * (rrFactor - 1)) + elevationGainM * (kin.fuelLitersPerMClimbPerTonne ?? 0.01) * tonnes;
  } else {
    const inf = PF.infantry ?? {};
    const load = req.loadKg ?? 0;
    const loadFactor = 1 + (inf.loadFatiguePerRatio ?? 0.5) * (load / (inf.referenceLoadKg ?? 25));
    const terr = PF.surfaceFatigueFactor?.[surface] ?? 1;
    fatigueDelta = km * (inf.fatiguePerKm ?? 6) * loadFactor * terr
      + elevationGainM * (inf.fatiguePerMClimb ?? 0.25) * loadFactor
      + fenceCrossings * (inf.fenceFatigue ?? 1.5)
      + railCrossings * (inf.railwayFatigue ?? 2);
  }

  const waypoints = pts.map((p) => {
    const e = origin.eastingM + p.x; const nn = origin.northingM + p.y;
    const d = describePosition({ zone: origin.zone, hemisphere: origin.hemisphere, eastingM: e, northingM: nn });
    return {
      easting: e, northing: nn, eastingM: e, northingM: nn,
      zone: origin.zone, hemisphere: origin.hemisphere,
      mgrs: d.mgrs, lat: d.lat, lon: d.lon,
      elevationM: elevationAt ? elevXY(p.x, p.y) : 0,
    };
  });

  const covered = Math.max(0, totalDistanceM - exposedDistanceM);
  return {
    found: true,
    profileId: mover.id,
    preferCover,
    waypoints,
    totalDistanceM,
    totalTimeS,
    etaSec: totalTimeS,
    crossedFences,
    usedCrossings,
    crossedObstacles,
    bypassedObstacles,
    coverFraction: totalDistanceM > 0 ? covered / totalDistanceM : 0,
    exposedDistanceM,
    coveredDistanceM: covered,
    fuelLiters,
    fatigueDelta,
    elevationGainM,
    clearanceRadiusM: clr,
    speedMps: baseSpeed,
    cellM: cell,
    ...(loadInfo ? {
      payloadKg: loadInfo.payloadKg,
      loadRatio: loadInfo.loadRatio,
      totalMassKg: loadInfo.totalMassKg,
      baseMassKg: loadInfo.baseMassKg,
      overloaded: loadInfo.overloaded,
      driveType: loadInfo.driveType,
      effectiveMaxClimbDeg: loadInfo.effectiveMaxClimbDeg,
      effectiveMaxSideSlopeDeg: loadInfo.effectiveMaxSideSlopeDeg,
    } : {}),
  };
}

export const planRoute = findPath;
