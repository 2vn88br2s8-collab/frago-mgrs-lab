// src/victory.js — Доктринальные условия победы FragO для непрерывных метрических координат MGRS.
// Перенос доктринальной модели из гексовой лаборатории (режимы победы, 6 типов боя = 3 вида боя × 2 способа
// перехода, ключевые зоны AO, удержание по ходам, этапность задач, критические потери, контратака,
// подавление обороны, ключевая местность района операции, очки победы и отдельная оценка батальона).
// Гексов нет: позиции, круг AO 5 км и ключевые зоны задаются строками MGRS, { mgrs }, { lat, lon },
// UTM { eastingM, northingM, zone }, метрическими { easting, northing } или { x, y }.
// Принцип: никаких скрытых бонусов — каждая составляющая очков победы перечислена в breakdown.
// Чистый детерминированный ES-модуль без DOM и без Node-only импортов.

import {
  toUtm,
  utmToLatLon,
  latLonToUtm,
  utmToMgrs,
  latitudeBand,
  describePosition,
  distanceMeters,
  resolveHemisphere,
} from "./mgrs.js";
import ENGINE_AREA_DEFAULTS from "../data/engine_area_defaults.json" with { type: "json" };
import { getActiveAoGridFrame } from "./terrain_dem.js";


function clone(o) { return o === undefined ? undefined : JSON.parse(JSON.stringify(o)); }
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function r1(v) { return Math.round(v * 10) / 10; }
function sideLabel(side) { return side === "rf" ? "РФ" : side === "zsu" ? "ЗСУ" : String(side).toUpperCase(); }

// ---------------------------------------------------------------------------
// Режимы победы
// ---------------------------------------------------------------------------

export const VICTORY_MODES = Object.freeze({
  historical: { id: "historical", nameRu: "Исторический", asymmetric: true, badge: "несимметричный" },
  annihilation: { id: "annihilation", nameRu: "Уничтожение", asymmetric: false, badge: null },
  capture: { id: "capture", nameRu: "Захват", asymmetric: false, badge: null },
  doctrine: { id: "doctrine", nameRu: "Доктринальный бой (AO)", asymmetric: false, badge: "AO" },
});

export function normalizeVictoryMode(mode) {
  return mode === "annihilation" || mode === "capture" || mode === "historical" || mode === "doctrine" ? mode : "historical";
}

export function isSymmetricVictoryMode(mode) {
  const m = normalizeVictoryMode(mode);
  return m === "annihilation" || m === "capture";
}

// ---------------------------------------------------------------------------
// Координаты: единая метрическая плоскость (восток, север) в метрах
// ---------------------------------------------------------------------------

/** Радиус круга AO по умолчанию, м. */
export const AO_RADIUS_M = 5000;
/** Центр AO по умолчанию, заданный данными района операции. */
export const DEFAULT_AO_CENTER_MGRS = ENGINE_AREA_DEFAULTS.defaultAoCenterMgrs;
export const HOSTOMEL_AO_PROFILE = ENGINE_AREA_DEFAULTS.defaultAoProfileId;

const FRAME_HINT = "Метрическая позиция { easting, northing } / { x, y } без привязки требует опорной точки MGRS (frame / ao.center) либо таких же метрических координат у второй точки.";

function isNum(v) { return typeof v === "number" && Number.isFinite(v); }

function hemisphereCode(h) {
  if (h === "N" || h === "S") return h;
  if (typeof h === "string") {
    const code = h.toUpperCase();
    if (code === "N" || code === "S") return code;
  }
  return null;
}

function hemisphereFromLatitude(p) {
  const lat = typeof p?.lat === "number" ? p.lat : (typeof p?.latitude === "number" ? p.latitude : null);
  return lat !== null && Number.isFinite(lat) ? (lat < 0 ? "S" : "N") : null;
}

// Дополняет UTM-позицию явным полушарием: своя широта, заданная сетка,
// активная сетка боя или полушарие связанной позиции.
export function positionWithHemisphere(pos, frame = null, related = [], depth = 0) {
  if (!pos || typeof pos !== "object" || depth > 10) return pos;
  const fallback = () => {
    const h = hemisphereCode(frame?.hemisphere);
    if (h) return h;
    const active = getActiveAoGridFrame();
    if (active) {
      const a = hemisphereCode(active.hemisphere);
      if (a) return a;
    }
    for (const other of related ?? []) {
      if (!other || other === pos) continue;
      try {
        const u = toUtm(other);
        const code = hemisphereCode(u.hemisphere);
        if (code) return code;
      } catch { /* у связанной позиции нет полушария */ }
    }
    return null;
  };
  const nested = (key) => {
    const own = hemisphereCode(pos.hemisphere) ?? hemisphereFromLatitude(pos);
    const inner = positionWithHemisphere(pos[key], own ? { hemisphere: own } : frame, related, depth + 1);
    return inner === pos[key] ? pos : { ...pos, [key]: inner };
  };
  const u = pos.utm;
  if (u && typeof u === "object") {
    if (!u.utm && !u.pose && typeof u.eastingM === "number" && typeof u.northingM === "number" && u.zone !== undefined) {
      if (u.hemisphere !== undefined && u.hemisphere !== null) return pos;
      const ownLatitude = typeof u.lat === "number" ? u : pos;
      const h = hemisphereFromLatitude(ownLatitude) ?? hemisphereCode(pos.hemisphere) ?? hemisphereFromLatitude(pos) ?? fallback();
      return h ? { ...pos, utm: { ...u, hemisphere: h } } : pos;
    }
    return nested("utm");
  }
  if (pos.pose && typeof pos.pose === "object") return nested("pose");
  if (typeof pos.eastingM === "number" && typeof pos.northingM === "number" && pos.zone !== undefined) {
    if (pos.hemisphere !== undefined && pos.hemisphere !== null) return pos;
    const h = hemisphereFromLatitude(pos) ?? fallback();
    return h ? { ...pos, hemisphere: h } : pos;
  }
  return pos;
}

function utmPoint(u, frame = null) {
  if (typeof u.eastingM === "number" && typeof u.northingM === "number" && u.zone !== undefined) {
    const converted = toUtm(positionWithHemisphere(
      { zone: u.zone, hemisphere: u.hemisphere, eastingM: u.eastingM, northingM: u.northingM,
        ...(typeof u.lat === "number" ? { lat: u.lat } : {}),
        ...(typeof u.latitude === "number" ? { latitude: u.latitude } : {}) },
      frame));
    return { kind: "utm", zone: converted.zone, hemisphere: converted.hemisphere, e: converted.eastingM, n: converted.northingM };
  }
  return { kind: "utm", zone: u.zone, hemisphere: resolveHemisphere(u, frame ?? null), e: u.eastingM, n: u.northingM };
}

/**
 * Привести позицию к внутренней метрической точке.
 * Геопривязанные форматы: строка MGRS, { mgrs }, { lat, lon }, UTM { eastingM, northingM, zone },
 * вложенные position / pose / utm.
 * Метрические форматы без привязки: { easting, northing }, { x, y } — трактуются как метры
 * (восток, север) в той же сетке, что и опорная точка.
 */
export function toMetricPoint(pos, frame = null) {
  const context = frame && typeof frame === "object" ? frame : null;
  if (typeof pos === "string") return utmPoint(toUtm(pos), context);
  if (Array.isArray(pos) && pos.length >= 2 && isNum(pos[0]) && isNum(pos[1])) {
    return { kind: "metric", e: pos[0], n: pos[1] };
  }
  if (!pos || typeof pos !== "object") throw new TypeError("Position required");
  if (typeof pos.mgrs === "string") return utmPoint(toUtm(pos.mgrs), context);
  const own = hemisphereCode(pos.hemisphere) ?? hemisphereFromLatitude(pos);
  const inherited = own ? { hemisphere: own } : context;
  if (pos.utm && typeof pos.utm === "object") return toMetricPoint(pos.utm, inherited);
  if (pos.pose && typeof pos.pose === "object") return toMetricPoint(pos.pose, inherited);
  if (isNum(pos.lat) && isNum(pos.lon)) return utmPoint(latLonToUtm(pos.lat, pos.lon), context);
  if (isNum(pos.eastingM) && isNum(pos.northingM) && pos.zone !== undefined) return utmPoint(pos, context);
  if (isNum(pos.easting) && isNum(pos.northing)) return { kind: "metric", e: pos.easting, n: pos.northing };
  if (isNum(pos.eastingM) && isNum(pos.northingM)) return { kind: "metric", e: pos.eastingM, n: pos.northingM };
  if (isNum(pos.x) && isNum(pos.y)) return { kind: "metric", e: pos.x, n: pos.y };
  if (pos.position && typeof pos.position !== "undefined" && pos.position !== pos) return toMetricPoint(pos.position, inherited);
  throw new TypeError("Unrecognized position format");
}

function frameUtm(frame) {
  if (frame === undefined || frame === null) return null;
  if (frame.kind === "utm") return frame;
  if (frame.kind === "metric") return null;
  const p = toMetricPoint(frame);
  return p.kind === "utm" ? p : null;
}

/** Выразить точку в сетке UTM опорной точки (пересчёт между зонами через lat/lon). */
function toFrameGrid(p, frame) {
  if (p.kind === "utm") {
    if (!frame || (p.zone === frame.zone && p.hemisphere === frame.hemisphere)) return { e: p.e, n: p.n };
    const ll = utmToLatLon(p.zone, p.hemisphere, p.e, p.n);
    const re = latLonToUtm(ll.lat, ll.lon, { zone: frame.zone });
    let n = re.northingM;
    if (frame.hemisphere === "N" && re.hemisphere === "S") n -= 10000000;
    if (frame.hemisphere === "S" && re.hemisphere === "N") n += 10000000;
    return { e: re.eastingM, n };
  }
  return { e: p.e, n: p.n };
}

/**
 * Расстояние между двумя позициями в метрах.
 * frame — опорная геопривязанная точка (нужна, только если обе точки метрические без привязки — тогда не нужна,
 * либо если одна из точек метрическая: она считается заданной в сетке опорной точки).
 */
function optionalMetricPoint(pos, frame = null) {
  if (pos == null) return null;
  try { return pos.kind ? pos : toMetricPoint(pos, frame); } catch { return null; }
}

export function metricDistance(a, b, frame = null) {
  let A, B;
  const given = frameUtm(frame);
  try {
    A = a && a.kind ? a : toMetricPoint(a, given);
  } catch (err) {
    const other = optionalMetricPoint(b, given);
    if (!other || other.kind !== "utm") throw err;
    A = toMetricPoint(a, other);
  }
  try {
    B = b && b.kind ? b : toMetricPoint(b, given);
  } catch (err) {
    if (!A || A.kind !== "utm") throw err;
    B = toMetricPoint(b, A);
  }
  if (A.kind === "utm" && B.kind === "utm") {
    return distanceMeters(
      { zone: A.zone, hemisphere: A.hemisphere, eastingM: A.e, northingM: A.n },
      { zone: B.zone, hemisphere: B.hemisphere, eastingM: B.e, northingM: B.n },
    );
  }
  const f = frameUtm(frame) || (A.kind === "utm" ? A : B.kind === "utm" ? B : null);
  const ga = toFrameGrid(A, f);
  const gb = toFrameGrid(B, f);
  return Math.hypot(ga.e - gb.e, ga.n - gb.n);
}

/** Описание позиции: метрические координаты + MGRS, если позиция геопривязана. */
export function describeMetricPoint(pos, frame = null) {
  const f = frameUtm(frame);
  const p = toMetricPoint(pos, f);
  if (p.kind === "utm") {
    const d = describePosition({ zone: p.zone, hemisphere: p.hemisphere, eastingM: p.e, northingM: p.n });
    return { easting: p.e, northing: p.n, mgrs: d.mgrs, lat: d.lat, lon: d.lon, georeferenced: true };
  }
  if (f) {
    const u = { zone: f.zone, hemisphere: f.hemisphere, eastingM: p.e, northingM: p.n };
    const ll = utmToLatLon(u.zone, u.hemisphere, u.e, u.n);
    return { easting: p.e, northing: p.n, mgrs: utmToMgrs({ ...u, band: latitudeBand(ll.lat) }, 1), lat: ll.lat, lon: ll.lon, georeferenced: true };
  }
  return { easting: p.e, northing: p.n, mgrs: null, lat: null, lon: null, georeferenced: false };
}

/** Позиция подразделения: position, pos, mgrs, pose или сама позиция на объекте. */
export function unitPosition(u) {
  if (!u) return null;
  if (u.position !== undefined && u.position !== null) return u.position;
  if (u.pos !== undefined && u.pos !== null) return u.pos;
  if (typeof u.mgrs === "string") return u.mgrs;
  if (u.pose) return u.pose;
  if (typeof u === "string") return u;
  if (isNum(u.lat) && isNum(u.lon)) return { lat: u.lat, lon: u.lon };
  if (isNum(u.eastingM) && isNum(u.northingM)) return u;
  if (isNum(u.easting) && isNum(u.northing)) return u;
  if (isNum(u.x) && isNum(u.y)) return { x: u.x, y: u.y };
  return null;
}

function unitPoint(u) {
  const p = unitPosition(u);
  if (p === null) return null;
  try { return toMetricPoint(p); } catch { return null; }
}

// ---------------------------------------------------------------------------
// AO: круг радиусом 5 км
// ---------------------------------------------------------------------------

/**
 * Создать круг AO. center — любая поддерживаемая позиция; radiusM — радиус (по умолчанию 5000 м).
 */
export function createAoCircle(center = DEFAULT_AO_CENTER_MGRS, radiusM = AO_RADIUS_M) {
  const c = center && center.shape === "circle" && center.center !== undefined ? center.center : center;
  const r = center && center.shape === "circle" && isNum(center.radiusM) ? center.radiusM : radiusM;
  const cp = toMetricPoint(c ?? DEFAULT_AO_CENTER_MGRS);
  return {
    shape: "circle",
    center: c ?? DEFAULT_AO_CENTER_MGRS,
    centerPoint: cp,
    radiusM: isNum(r) && r > 0 ? r : AO_RADIUS_M,
    labelRu: "Район операции " + r1((isNum(r) && r > 0 ? r : AO_RADIUS_M) / 1000) + " км",
  };
}

function aoOf(ao) {
  if (!ao) return createAoCircle();
  if (ao.centerPoint && ao.shape === "circle") return ao;
  if (ao.center !== undefined) return createAoCircle(ao.center, ao.radiusM);
  return createAoCircle(ao, ao.radiusM);
}

/** Расстояние от позиции до центра AO, м. */
export function distanceToAoCenterM(pos, ao = null) {
  const a = aoOf(ao);
  const p = pos && pos.side !== undefined ? unitPosition(pos) : pos;
  return metricDistance(p, a.centerPoint, a.centerPoint);
}

/** Внутри круга AO (граница включительно). */
export function isInsideAo(pos, ao = null) {
  const a = aoOf(ao);
  return distanceToAoCenterM(pos, a) <= a.radiusM + 1e-6;
}

// ---------------------------------------------------------------------------
// Ключевые зоны: круг (центр + радиус) или полигон (вершины)
// ---------------------------------------------------------------------------

function polygonVertices(zone) {
  const v = zone.polygon || zone.vertices || zone.points;
  return Array.isArray(v) ? v : null;
}

/** Нормализовать зону: определить форму и подготовить метрические точки. */
export function normalizeZone(zone, frame = null) {
  if (!zone) throw new TypeError("Zone required");
  const f = frameUtm(frame);
  const verts = polygonVertices(zone);
  if (verts && verts.length >= 3) {
    const pts = verts.map((v) => {
        try { return toMetricPoint(v, f); }
        catch (err) {
          for (const other of verts) {
            if (other === v) continue;
            const refPoint = optionalMetricPoint(other, f);
            if (refPoint?.kind === "utm") return toMetricPoint(v, refPoint);
          }
          throw err;
        }
      });
    const ref = f || pts.find((p) => p.kind === "utm") || null;
    const grid = pts.map((p) => toFrameGrid(p, ref));
    let se = 0, sn = 0;
    for (const g of grid) { se += g.e; sn += g.n; }
    return { shape: "polygon", grid, ref, centroid: { e: se / grid.length, n: sn / grid.length }, raw: zone };
  }
  const center = zone.center !== undefined ? zone.center : (typeof zone.mgrs === "string" ? zone.mgrs : zone);
  const radiusM = isNum(zone.radiusM) ? zone.radiusM : isNum(zone.radius) ? zone.radius : null;
  if (radiusM === null) throw new TypeError("Zone must be a circle (center + radiusM) or a polygon (>= 3 vertices)");
  const cp = toMetricPoint(center, f);
  const ref = f || (cp.kind === "utm" ? cp : null);
  return { shape: "circle", grid: [toFrameGrid(cp, ref)], ref, radiusM, centroid: toFrameGrid(cp, ref), raw: zone };
}

function pointGridInZone(p, nz) {
  const ref = nz.ref || (p.kind === "utm" ? p : null);
  if (p.kind === "metric" && nz.ref === null && nz.grid.length && nz.shape) {
    // обе стороны метрические без привязки — общая плоскость
  }
  if (p.kind === "utm" && nz.ref === null && nz.raw && metricZoneIsUnreferenced(nz)) {
    throw new TypeError(FRAME_HINT);
  }
  return toFrameGrid(p, ref);
}

function metricZoneIsUnreferenced(nz) {
  return nz.ref === null;
}

function onSegment(px, py, ax, ay, bx, by, eps = 1e-6) {
  const cross = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
  const len = Math.hypot(bx - ax, by - ay) || 1;
  if (Math.abs(cross) / len > eps) return false;
  const dot = (px - ax) * (bx - ax) + (py - ay) * (by - ay);
  if (dot < -eps) return false;
  const len2 = (bx - ax) ** 2 + (by - ay) ** 2;
  return dot <= len2 + eps;
}

function pointInPolygonGrid(px, py, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if (onSegment(px, py, a.e, a.n, b.e, b.n)) return true;
    const intersects = (a.n > py) !== (b.n > py)
      && px < ((b.e - a.e) * (py - a.n)) / (b.n - a.n) + a.e;
    if (intersects) inside = !inside;
  }
  return inside;
}

function distPointSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = clamp(t, 0, 1);
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function asZone(zone, frame) {
  return zone && zone.grid && zone.shape ? zone : normalizeZone(zone, frame);
}

/** Точка внутри зоны (круг или полигон), граница включительно. */
export function isPointInZone(pos, zone, frame = null) {
  if (!zone) return true;
  const nz = asZone(zone, frame);
  const p = pos && pos.kind ? pos : toMetricPoint(pos);
  const g = pointGridInZone(p, nz);
  if (nz.shape === "circle") {
    return Math.hypot(g.e - nz.grid[0].e, g.n - nz.grid[0].n) <= nz.radiusM + 1e-6;
  }
  return pointInPolygonGrid(g.e, g.n, nz.grid);
}

/** Расстояние от точки до зоны, м (0, если точка внутри). */
export function distanceToZoneM(pos, zone, frame = null) {
  const nz = asZone(zone, frame);
  const p = pos && pos.kind ? pos : toMetricPoint(pos);
  const g = pointGridInZone(p, nz);
  if (nz.shape === "circle") {
    return Math.max(0, Math.hypot(g.e - nz.grid[0].e, g.n - nz.grid[0].n) - nz.radiusM);
  }
  if (pointInPolygonGrid(g.e, g.n, nz.grid)) return 0;
  let best = Infinity;
  for (let i = 0, j = nz.grid.length - 1; i < nz.grid.length; j = i++) {
    const d = distPointSegment(g.e, g.n, nz.grid[j].e, nz.grid[j].n, nz.grid[i].e, nz.grid[i].n);
    if (d < best) best = d;
  }
  return best;
}

/** Расстояние от точки до центра/центроида зоны, м. */
export function distanceToZoneCenterM(pos, zone, frame = null) {
  const nz = asZone(zone, frame);
  const p = pos && pos.kind ? pos : toMetricPoint(pos);
  const g = pointGridInZone(p, nz);
  return Math.hypot(g.e - nz.centroid.e, g.n - nz.centroid.n);
}

function unitInZone(u, nz, frame) {
  if (!nz) return true;
  const p = unitPoint(u);
  if (!p) return false;
  return isPointInZone(p, nz, frame);
}

// ---------------------------------------------------------------------------
// Подразделения: численность, техника, боеспособность
// ---------------------------------------------------------------------------

const DEFAULT_VEHICLES = new Set(["bmd", "bmp", "btr", "brm", "tank", "t72", "t64", "mtlb", "imr", "gmz", "ural", "kamaz"]);

export function unitPersonnel(u) {
  if (!u) return 0;
  const p = u.composition && u.composition.personnel;
  if (p) {
    if (typeof p.current === "number") return Math.max(0, p.current);
    return typeof p.authorized === "number" ? p.authorized : 0;
  }
  if (typeof u.personnel === "number") return Math.max(0, u.personnel);
  if (Array.isArray(u.soldiers)) {
    return u.soldiers.filter((s) => s && s.alive !== false && s.status !== "killed" && !(s.medical && s.medical.deceased)).length;
  }
  return u.alive !== false ? 20 : 0;
}

function countSidePersonnel(units, side) {
  let n = 0;
  for (const u of units || []) {
    if (!u || u.side !== side) continue;
    n += unitPersonnel(u);
  }
  return n;
}

function countSideVehicles(units, side) {
  let n = 0;
  for (const u of units || []) {
    if (!u || u.side !== side) continue;
    const eq = u.composition && Array.isArray(u.composition.equipment) ? u.composition.equipment : [];
    for (const e of eq) {
      if (!e || !DEFAULT_VEHICLES.has(e.id)) continue;
      n += typeof e.present === "number" ? Math.max(0, e.present) : (e.count || 0);
    }
    if (!eq.length && Array.isArray(u.vehicles)) n += u.vehicles.filter((v) => v && v.alive !== false && v.destroyed !== true).length;
  }
  return n;
}

/** Подразделение живо (не уничтожено). */
export function isAliveUnit(u) {
  if (!u) return false;
  if (u.alive === false || u.destroyed === true) return false;
  return true;
}

/** Боеспособное подразделение: живо и не в состоянии «небоеспособно» / «отходит». */
export function isCapableUnit(u) {
  if (!isAliveUnit(u)) return false;
  if (u.moraleState === "incapable" || u.moraleState === "withdrawing") return false;
  return true;
}

const SUPPRESSION_CONTEST_THRESHOLD = 40; // подавление >= 40: отряд подавлен и не может оспаривать зону AO (допущение)

function isSuppressedForContest(u) {
  if (!u) return false;
  if (u.moraleState === "suppressed") return true;
  return typeof u.suppression === "number" && u.suppression >= SUPPRESSION_CONTEST_THRESHOLD;
}

// ---------------------------------------------------------------------------
// 6 типов боя: 3 вида боя × 2 способа перехода
// ---------------------------------------------------------------------------

export const COMBAT_TYPES = Object.freeze({
  breakthrough: {
    id: "breakthrough",
    nameRu: "Прорыв обороны",
    shortRu: "Прорыв",
    enemyPostureRu: "Обороняется",
    decisiveRu: "Разведка, подавление, сосредоточение",
    mainRiskRu: "Атака на неподавленную оборону",
    attackerGoalRu: "Вскрыть и подавить оборону, захватить ключевые зоны AO к сроку и удержать их (или разгромить оборону).",
    defenderGoalRu: "Отразить наступление, удержать ключевые зоны AO или задержать противника до истечения срока.",
    attackerTask: "seize_and_hold",
    defenderTask: "delay_to_deadline",
  },
  meeting: {
    id: "meeting",
    nameRu: "Встречный бой",
    shortRu: "Встречный",
    enemyPostureRu: "Наступает",
    decisiveRu: "Первое обнаружение, развёртывание, инициатива",
    mainRiskRu: "Вступить в бой в колонне",
    attackerGoalRu: "Опередить противника в обнаружении и развёртывании, захватить и удержать центральные зоны AO.",
    defenderGoalRu: "Перехватить инициативу, захватить центральные зоны AO и нанести противнику решительные потери.",
    attackerTask: "seize_and_hold",
    defenderTask: "seize_and_hold",
  },
  pursuit: {
    id: "pursuit",
    nameRu: "Преследование",
    shortRu: "Преследование",
    enemyPostureRu: "Отходит",
    decisiveRu: "Темп, перехват путей отхода, топливо",
    mainRiskRu: "Засада, отрыв от снабжения",
    attackerGoalRu: "Поддерживать темп, контролировать топливо и перехватить пути отхода до выхода противника из AO.",
    defenderGoalRu: "Задержать преследователя засадами и арьергардом, сохранить батальон и вывести силы к рубежу выхода.",
    attackerTask: "intercept_withdrawal",
    defenderTask: "delay_to_deadline",
  },
});

export const TRANSITION_MODES = Object.freeze({
  direct_contact: {
    id: "direct_contact",
    nameRu: "Из непосредственного соприкосновения",
    shortRu: "Из соприкосновения",
    startingFatigue: { attacker: 16, defender: 14 },
    intelRadiusMult: 1.25,
    prepBudgetDeltaMin: -30,
    needsMarchLine: false,
  },
  from_depth: {
    id: "from_depth",
    nameRu: "С выдвижением из глубины",
    shortRu: "Из глубины",
    startingFatigue: { attacker: 4, defender: 8 },
    intelRadiusMult: 0.85,
    prepBudgetDeltaMin: 30,
    needsMarchLine: true,
  },
});

export const BATTLE_PRESETS = (() => {
  const out = {};
  const baseBudgets = {
    breakthrough: { defender: 150, attacker: 60, maxTurns: 18 },
    meeting: { defender: 45, attacker: 45, maxTurns: 16 },
    pursuit: { defender: 50, attacker: 40, maxTurns: 14 },
  };
  for (const ct of Object.values(COMBAT_TYPES)) {
    for (const tm of Object.values(TRANSITION_MODES)) {
      const id = ct.id + "__" + tm.id;
      const base = baseBudgets[ct.id];
      out[id] = {
        id,
        combatType: ct.id,
        transitionMode: tm.id,
        titleRu: ct.nameRu + " · " + tm.shortRu,
        descriptionRu: ct.decisiveRu + ". Риск: " + ct.mainRiskRu.toLowerCase() + ".",
        basePrepBudgetMin: {
          defender: Math.max(20, base.defender + tm.prepBudgetDeltaMin),
          attacker: Math.max(20, base.attacker + (tm.id === "from_depth" ? 15 : -10)),
        },
        maxTurns: base.maxTurns + (tm.id === "from_depth" ? 2 : 0),
        startingFatigue: clone(tm.startingFatigue),
        intelRadiusMult: tm.intelRadiusMult,
        needsMarchLine: tm.needsMarchLine,
      };
    }
  }
  return Object.freeze(out);
})();

export function deriveBattleFromPosture(opts = {}) {
  const playerSide = opts.playerSide === "rf" ? "rf" : "zsu";
  const enemySide = playerSide === "rf" ? "zsu" : "rf";
  const mt = String(opts.missionType || "defend").toLowerCase();
  const enemyPosture = String(opts.enemyPosture || "").toLowerCase();
  const transitionMode = TRANSITION_MODES[opts.transitionMode] ? opts.transitionMode : "direct_contact";
  let attackerSide = enemySide;
  let defenderSide = playerSide;
  let combatType = "breakthrough";
  if (mt === "defend" || mt === "defense" || mt === "hold") {
    combatType = "breakthrough";
  } else if (mt === "meeting" || mt === "recon" || mt === "contested") {
    attackerSide = playerSide; defenderSide = enemySide; combatType = "meeting";
  } else if (mt === "pursuit" || mt === "chase") {
    attackerSide = playerSide; defenderSide = enemySide; combatType = "pursuit";
  } else if (mt === "attack" || mt === "counterattack" || mt === "assault" || mt === "offense") {
    attackerSide = playerSide; defenderSide = enemySide;
    if (enemyPosture === "withdrawing") combatType = "pursuit";
    else if (enemyPosture === "attacking") combatType = "meeting";
    else combatType = "breakthrough";
  }
  if (opts.attackerSide === "rf" || opts.attackerSide === "zsu") {
    attackerSide = opts.attackerSide;
    defenderSide = attackerSide === "rf" ? "zsu" : "rf";
  }
  if (opts.combatType && COMBAT_TYPES[opts.combatType]) combatType = opts.combatType;
  return {
    combatType, transitionMode, attackerSide, defenderSide, playerSide,
    playerRole: playerSide === attackerSide ? "attacker" : "defender",
  };
}

/** Смещение от опорной точки: восток/север в метрах -> описание позиции. */
function offsetFrom(centerPoint, eastM, northM) {
  if (centerPoint.kind === "utm") {
    return describePosition({
      zone: centerPoint.zone,
      hemisphere: centerPoint.hemisphere,
      eastingM: centerPoint.e + eastM,
      northingM: centerPoint.n + northM,
    });
  }
  return { easting: centerPoint.e + eastM, northing: centerPoint.n + northM };
}

function circleZone(id, name, centerPoint, eastM, northM, radiusM, extra = {}) {
  const c = offsetFrom(centerPoint, eastM, northM);
  return { id, name, shape: "circle", center: typeof c.mgrs === "string" ? c.mgrs : c, radiusM, ...extra };
}

function rectZone(id, name, centerPoint, e0, n0, e1, n1, extra = {}) {
  const corners = [[e0, n0], [e1, n0], [e1, n1], [e0, n1]].map(([e, n]) => {
    const c = offsetFrom(centerPoint, e, n);
    return typeof c.mgrs === "string" ? c.mgrs : c;
  });
  return { id, name, shape: "polygon", polygon: corners, ...extra };
}

/**
 * Собрать доктринальную конфигурацию боя в непрерывных координатах MGRS.
 * opts: { combatType, transitionMode, attackerSide, playerSide, aoCenter | ao: { center, radiusM },
 *         maxTurns, mdmpPlanningMinutes, objectiveZones, keyTerrainZones, deploymentZones, aoProfile }.
 * Ключевые зоны по умолчанию — круги/полигоны в метрах относительно центра AO.
 */
export function buildDoctrineBattleConfig(opts = {}) {
  const combatType = COMBAT_TYPES[opts.combatType] ? opts.combatType : "breakthrough";
  const transitionMode = TRANSITION_MODES[opts.transitionMode] ? opts.transitionMode : "direct_contact";
  const presetId = combatType + "__" + transitionMode;
  const preset = BATTLE_PRESETS[presetId];
  const ct = COMBAT_TYPES[combatType];

  const attackerSide = opts.attackerSide === "zsu" ? "zsu" : "rf";
  const defenderSide = attackerSide === "rf" ? "zsu" : "rf";
  const maxTurns = Math.max(6, Number(opts.maxTurns) || preset.maxTurns);

  const aoCenter = opts.aoCenter ?? (opts.ao && opts.ao.center) ?? DEFAULT_AO_CENTER_MGRS;
  const aoRadiusM = (opts.ao && isNum(opts.ao.radiusM) ? opts.ao.radiusM : null) ?? (isNum(opts.aoRadiusM) ? opts.aoRadiusM : AO_RADIUS_M);
  const ao = createAoCircle(aoCenter, aoRadiusM);
  const C = ao.centerPoint;

  const mdmpPlanningMinutes = clamp(Number(opts.mdmpPlanningMinutes) || 0, 0, 90);
  const playerSide = opts.playerSide === "rf" || opts.playerSide === "zsu" ? opts.playerSide : defenderSide;
  const enemySide = playerSide === "rf" ? "zsu" : "rf";
  const prepTimeBudgetMin = {
    [defenderSide]: preset.basePrepBudgetMin.defender,
    [attackerSide]: preset.basePrepBudgetMin.attacker,
  };
  prepTimeBudgetMin[playerSide] = Math.max(15, prepTimeBudgetMin[playerSide] - mdmpPlanningMinutes);
  prepTimeBudgetMin[enemySide] = Math.min(240, prepTimeBudgetMin[enemySide] + Math.round(mdmpPlanningMinutes * 0.6));

  // Развёртывание: наступающий с запада, оборона восточнее; из глубины — дальше от центра.
  const atkEast = transitionMode === "from_depth" ? -4200 : -3000;
  const defEast = combatType === "meeting"
    ? (transitionMode === "from_depth" ? 4200 : 3000)
    : (combatType === "pursuit" ? 500 : 2500);
  const deploymentZones = opts.deploymentZones ? clone(opts.deploymentZones) : {
    [attackerSide]: circleZone("deploy_" + attackerSide, "Район развёртывания (" + sideLabel(attackerSide) + ")", C, atkEast, 0, 900, { side: attackerSide }),
    [defenderSide]: circleZone("deploy_" + defenderSide, "Район обороны / развёртывания (" + sideLabel(defenderSide) + ")", C, defEast, 0, 900, { side: defenderSide }),
  };

  const defaultObjectives = combatType === "pursuit"
    ? [
        circleZone("obj_crossing", "Переправа / узел дорог (AO)", C, 600, 0, 450, {
          pointsPerTurn: 14, captureBonus: 40, stage: "immediate", stageLabelRu: "Ближайшая задача", holdTurnsRequired: 2,
        }),
        rectZone("obj_exit_corridor", "Рубеж перехвата отхода (AO)", C, 2800, -1800, 4400, 1800, {
          pointsPerTurn: 18, captureBonus: 60, isExitZone: true, stage: "subsequent", stageLabelRu: "Последующая задача", requiresStage: "immediate", holdTurnsRequired: 2,
        }),
      ]
    : combatType === "meeting"
    ? [
        circleZone("obj_north_height", "Северный узел AO", C, 0, 1500, 400, {
          pointsPerTurn: 10, captureBonus: 30, stage: "immediate", stageLabelRu: "Ключевой рубеж", holdTurnsRequired: 2,
        }),
        circleZone("obj_center_cross", "Центральный рубеж AO", C, 0, 0, 450, {
          pointsPerTurn: 15, captureBonus: 45, stage: "immediate", stageLabelRu: "Ключевой рубеж", holdTurnsRequired: 2,
        }),
        circleZone("obj_south_road", "Южный узел AO", C, 0, -1500, 400, {
          pointsPerTurn: 10, captureBonus: 30, stage: "immediate", stageLabelRu: "Ключевой рубеж", holdTurnsRequired: 2,
        }),
      ]
    : [
        circleZone("obj_forward_strongpoint", "Передовой опорный пункт AO", C, 400, 700, 450, {
          pointsPerTurn: 12, captureBonus: 35, stage: "immediate", stageLabelRu: "Ближайшая задача", holdTurnsRequired: 2,
        }),
        circleZone("obj_main_key_terrain", "Ключевой объект AO", C, 1800, -200, 500, {
          pointsPerTurn: 18, captureBonus: 55, stage: "subsequent", stageLabelRu: "Последующая задача", requiresStage: "immediate", holdTurnsRequired: 2,
        }),
      ];

  const objectiveZones = Array.isArray(opts.objectiveZones) && opts.objectiveZones.length ? clone(opts.objectiveZones) : defaultObjectives;
  const exitZone = combatType === "pursuit"
    ? objectiveZones.find((z) => z.isExitZone) || objectiveZones[objectiveZones.length - 1]
    : null;

  const cfg = {
    schema: "frago-doctrine-battle-v1",
    coordinateSystem: "MGRS",
    presetId,
    titleRu: preset.titleRu,
    descriptionRu: preset.descriptionRu,
    combatType,
    combatTypeRu: ct.nameRu,
    transitionMode,
    transitionModeRu: TRANSITION_MODES[transitionMode].nameRu,
    attackerSide,
    defenderSide,
    playerSide,
    ao,
    aoCenter: ao.center,
    aoRadiusM: ao.radiusM,
    aoLabel: "AO " + r1(ao.radiusM / 1000) + " км",
    maxTurns,
    deadlineTurn: maxTurns,
    mdmpPlanningMinutes,
    prepTimeBudgetMin,
    startingFatigue: {
      [attackerSide]: preset.startingFatigue.attacker,
      [defenderSide]: preset.startingFatigue.defender,
    },
    intelRadiusMult: preset.intelRadiusMult,
    needsMarchLine: preset.needsMarchLine,
    deploymentZones,
    objectiveZones,
    exitZone,
    tasks: {
      [attackerSide]: { role: "attacker", taskType: ct.attackerTask, summaryRu: ct.attackerGoalRu },
      [defenderSide]: { role: "defender", taskType: ct.defenderTask, summaryRu: ct.defenderGoalRu },
    },
    hiddenBonuses: false,
  };
  if ((opts.aoProfile && ENGINE_AREA_DEFAULTS.aoProfiles?.[opts.aoProfile]) || opts.hostomelMeeting === true) {
    return applyAoProfile(cfg, opts.aoProfile && ENGINE_AREA_DEFAULTS.aoProfiles?.[opts.aoProfile] ? opts.aoProfile : ENGINE_AREA_DEFAULTS.defaultAoProfileId);
  }
  return cfg;
}

/**
 * Профиль района операции из данных: общий район — круг заданного радиуса, встречный бой;
 * ключевая местность — 3 зоны у ВПП.
 */
export function applyAoProfile(cfg, profileId) {
  const profiles = ENGINE_AREA_DEFAULTS.aoProfiles || {};
  const profile = profiles[profileId];
  if (!profile) return clone(cfg) || buildDoctrineBattleConfig({});
  const out = clone(cfg) || buildDoctrineBattleConfig({});
  const ao = createAoCircle(out.aoCenter ?? DEFAULT_AO_CENTER_MGRS, profile.aoRadiusM ?? AO_RADIUS_M);
  const C = ao.centerPoint;
  const meeting = COMBAT_TYPES[profile.combatType] || COMBAT_TYPES.meeting;
  out.combatType = profile.combatType || "meeting";
  out.combatTypeRu = meeting.nameRu;
  out.battleType = profile.battleType || "meeting_engagement";
  out.presetId = out.combatType + "__" + (out.transitionMode || "direct_contact");
  out.aoProfile = profile.id || profileId;
  out.titleRu = profile.titleRu;
  out.ao = ao;
  out.aoCenter = ao.center;
  out.aoRadiusM = ao.radiusM;
  out.aoLabel = profile.aoLabel;
  out.aoPerimeter = {
    shape: "circle",
    center: ao.center,
    radiusM: ao.radiusM,
    labelRu: profile.perimeterLabelRu,
    rationaleRu: profile.perimeterRationaleRu,
  };
  const defs = profile.keyTerrainDefaults || {};
  const keyTerrain = (profile.keyTerrain || []).map((z, i) => {
    const base = z.shape === "rect"
      ? rectZone(z.id, z.name, C, z.east0M, z.north0M, z.east1M, z.north1M, {})
      : circleZone(z.id, z.name, C, z.eastM, z.northM, z.radiusM, {});
    return {
      ...base,
      pointsPerTurn: defs.pointsPerTurn,
      captureBonus: defs.captureBonus,
      stage: defs.stage,
      stageLabelRu: defs.stageLabelRu,
      holdTurnsRequired: defs.holdTurnsRequired,
      isKeyTerrain: defs.isKeyTerrain === true,
      keyTerrainIndex: i + 1,
    };
  });
  out.keyTerrainZones = keyTerrain;
  out.keyTerrainRuleRu = profile.keyTerrainRuleRu;
  out.keyTerrainOutcomes = profile.keyTerrainOutcomes ? clone(profile.keyTerrainOutcomes) : null;
  out.objectiveZones = [...keyTerrain];
  out.exitZone = null;
  out.tasks = clone(profile.tasks || {});
  return out;
}

export function applyHostomelAoProfile(cfg) {
  return applyAoProfile(cfg, ENGINE_AREA_DEFAULTS.defaultAoProfileId);
}

// ---------------------------------------------------------------------------
// Состояние удержания зон
// ---------------------------------------------------------------------------

function cfgOf(doctrineConfig) {
  return doctrineConfig || buildDoctrineBattleConfig({});
}

function frameOf(cfg) {
  const c = cfg && cfg.ao && cfg.ao.centerPoint ? cfg.ao.centerPoint : null;
  if (c) return c;
  if (cfg && cfg.aoCenter !== undefined) {
    try { return toMetricPoint(cfg.aoCenter); } catch { return null; }
  }
  return null;
}

function zoneIndex(zones, frame) {
  const m = new Map();
  for (const z of zones || []) {
    try { m.set(z, normalizeZone(z, frame)); } catch { m.set(z, null); }
  }
  return m;
}

export function createDoctrineState(doctrineConfig) {
  const cfg = cfgOf(doctrineConfig);
  const zoneHold = {};
  for (const z of cfg.objectiveZones || []) {
    zoneHold[z.id] = {
      holder: null, streak: 0,
      holdTurnsRequired: Math.max(1, Number(z.holdTurnsRequired) || 2),
      atkHoldTurns: 0, defHoldTurns: 0, capturedBy: null, capturedTurn: null,
    };
  }
  return {
    lastUpdatedTurn: 0,
    zoneHold,
    stagesCompleted: {
      [cfg.attackerSide]: { immediate: false, subsequent: false },
      [cfg.defenderSide]: { immediate: false, subsequent: false },
    },
  };
}

/**
 * Обновить счётчики удержания зон AO по итогам завершённого хода. Идемпотентна в пределах хода.
 */
export function updateDoctrineState(state, doctrineConfig) {
  if (!state) return null;
  const cfg = cfgOf(doctrineConfig);
  if (!state.doctrineState) state.doctrineState = createDoctrineState(cfg);
  const ds = state.doctrineState;
  const turn = Number(state.turn) || 1;
  if (ds.lastUpdatedTurn === turn) return ds;

  const atk = cfg.attackerSide;
  const def = cfg.defenderSide;
  const units = state.units || [];
  const frame = frameOf(cfg);
  const nzs = zoneIndex(cfg.objectiveZones, frame);

  for (const z of cfg.objectiveZones || []) {
    const req = Math.max(1, Number(z.holdTurnsRequired) || 2);
    if (!ds.zoneHold[z.id]) {
      ds.zoneHold[z.id] = { holder: null, streak: 0, holdTurnsRequired: req, atkHoldTurns: 0, defHoldTurns: 0, capturedBy: null, capturedTurn: null };
    }
    const zh = ds.zoneHold[z.id];
    zh.holdTurnsRequired = req;
    const nz = nzs.get(z);
    const inZ = units.filter((u) => isCapableUnit(u) && unitInZone(u, nz, frame));
    const atkIn = inZ.filter((u) => u.side === atk).length;
    const defIn = inZ.filter((u) => u.side === def).length;
    let raw = null;
    if (atkIn > 0 && defIn === 0) raw = atk;
    else if (defIn > 0 && atkIn === 0) raw = def;
    else if (atkIn > 0 && defIn > 0) raw = "contested";

    if (raw === atk || raw === def) {
      if (zh.holder === raw) zh.streak += 1;
      else { zh.holder = raw; zh.streak = 1; }
      if (raw === atk) zh.atkHoldTurns += 1;
      else zh.defHoldTurns += 1;
      if (zh.streak >= req) {
        if (zh.capturedBy !== raw) zh.capturedTurn = turn;
        if (zh.capturedBy && zh.capturedBy !== raw) {
          if (!Array.isArray(zh.captureHistory)) zh.captureHistory = [];
          zh.captureHistory.push({ from: zh.capturedBy, to: raw, turn });
          if (zh.capturedBy === atk && raw === def) {
            zh.recapturedByDefenderTurn = turn;
            zh.recapturedFromAttacker = true;
          } else if (raw === atk) {
            zh.recapturedFromAttacker = false;
          }
        }
        if (raw === atk) zh.everCapturedByAttacker = true;
        zh.capturedBy = raw;
      }
    } else if (raw === "contested") {
      zh.holder = "contested";
      zh.streak = 0;
    } else {
      zh.holder = null;
      zh.streak = 0;
    }
  }

  const zones = cfg.objectiveZones || [];
  const immZones = zones.filter((z) => z.stage === "immediate");
  const subZones = zones.filter((z) => z.stage === "subsequent" || z.requiresStage === "immediate");
  if (!ds.stagesCompleted) ds.stagesCompleted = {};
  if (!ds.stagesCompleted[atk]) ds.stagesCompleted[atk] = { immediate: false, subsequent: false };
  if (!ds.stagesCompleted[def]) ds.stagesCompleted[def] = { immediate: false, subsequent: false };
  if (immZones.length > 0 && immZones.every((z) => ds.zoneHold[z.id] && ds.zoneHold[z.id].capturedBy === atk)) {
    ds.stagesCompleted[atk].immediate = true;
  }
  if (subZones.length > 0 && ds.stagesCompleted[atk].immediate
    && subZones.every((z) => ds.zoneHold[z.id] && ds.zoneHold[z.id].capturedBy === atk)) {
    ds.stagesCompleted[atk].subsequent = true;
  }
  ds.lastUpdatedTurn = turn;
  return ds;
}

// ---------------------------------------------------------------------------
// Потери и критические пороги
// ---------------------------------------------------------------------------

export const DOCTRINE_CRITICAL_LOSS_FRACTIONS = Object.freeze({ attacker: 0.4, defender: 0.6 });

export function computeSideLossFraction(units, side, initialUnits = []) {
  const initUnits = initialUnits && initialUnits.length ? initialUnits : (units || []);
  const initP = countSidePersonnel(initUnits, side);
  if (!(initP > 0)) return 0;
  const curP = countSidePersonnel((units || []).filter((u) => isAliveUnit(u)), side);
  return clamp((initP - curP) / initP, 0, 1);
}

export function evaluateCriticalLossOutcome(state, doctrineConfig, initialUnits = []) {
  const cfg = cfgOf(doctrineConfig);
  const atk = cfg.attackerSide;
  const def = cfg.defenderSide;
  const units = (state && state.units) || [];
  const atkLoss = computeSideLossFraction(units, atk, initialUnits);
  const defLoss = computeSideLossFraction(units, def, initialUnits);
  const atkThr = DOCTRINE_CRITICAL_LOSS_FRACTIONS.attacker;
  const defThr = DOCTRINE_CRITICAL_LOSS_FRACTIONS.defender;
  return {
    attackerSide: atk,
    defenderSide: def,
    attacker: {
      side: atk, role: "attacker",
      lossesFraction: atkLoss, lossesPct: r1(atkLoss * 100),
      thresholdFraction: atkThr, thresholdPct: r1(atkThr * 100),
      lostOffensiveCapability: atkLoss + 1e-9 >= atkThr,
    },
    defender: {
      side: def, role: "defender",
      lossesFraction: defLoss, lossesPct: r1(defLoss * 100),
      thresholdFraction: defThr, thresholdPct: r1(defThr * 100),
      lostDefensiveStability: defLoss + 1e-9 >= defThr,
    },
  };
}

export function evaluateCounterattackCredit(state, doctrineConfig, initialUnits = []) {
  const cfg = cfgOf(doctrineConfig);
  const atk = cfg.attackerSide;
  const def = cfg.defenderSide;
  const units = (state && state.units) || [];
  const ds = (state && state.doctrineState) || null;
  const frame = frameOf(cfg);
  const zones = [];
  for (const z of cfg.objectiveZones || []) {
    const zh = ds && ds.zoneHold && ds.zoneHold[z.id] ? ds.zoneHold[z.id] : null;
    if (!zh || !zh.everCapturedByAttacker || !zh.recapturedFromAttacker || zh.capturedBy !== def) continue;
    let nz = null;
    try { nz = normalizeZone(z, frame); } catch { nz = null; }
    const inZ = units.filter((u) => unitInZone(u, nz, frame));
    const defCapable = inZ.filter((u) => u.side === def && isCapableUnit(u)).length;
    const atkPresent = inZ.filter((u) => u.side === atk && isAliveUnit(u)).length;
    if (defCapable > 0 && atkPresent === 0) {
      zones.push({ id: z.id, name: z.name, recapturedTurn: zh.recapturedByDefenderTurn || null, defenderUnits: defCapable });
    }
  }
  return { credited: zones.length > 0, side: def, zones };
}

export function evaluateDefenseSuppressionCredit(state, doctrineConfig) {
  const cfg = cfgOf(doctrineConfig);
  const atk = cfg.attackerSide;
  const def = cfg.defenderSide;
  const units = (state && state.units) || [];
  const frame = frameOf(cfg);
  const zones = [];
  for (const z of cfg.objectiveZones || []) {
    let nz = null;
    try { nz = normalizeZone(z, frame); } catch { nz = null; }
    const inZ = units.filter((u) => unitInZone(u, nz, frame));
    const atkCapable = inZ.filter((u) => u.side === atk && isCapableUnit(u) && !isSuppressedForContest(u)).length;
    const defAll = inZ.filter((u) => u.side === def);
    if (atkCapable === 0 || defAll.length === 0) continue;
    const defContesting = defAll.filter((u) => isCapableUnit(u) && !isSuppressedForContest(u)).length;
    if (defContesting === 0) {
      zones.push({
        id: z.id, name: z.name, attackerUnits: atkCapable,
        defenderUnitsInZone: defAll.length,
        defenderSuppressed: defAll.filter((u) => isAliveUnit(u) && isSuppressedForContest(u)).length,
        defenderNeutralized: defAll.filter((u) => !isCapableUnit(u)).length,
      });
    }
  }
  return { credited: zones.length > 0, side: atk, zones };
}

// ---------------------------------------------------------------------------
// Контроль ключевой зоны (снимок)
// ---------------------------------------------------------------------------

/**
 * Контроль зоны: "zsu" | "rf" | "contested" | null.
 * Зону оспаривают только боеспособные и не подавленные подразделения (как ключевая местность).
 * opts.capableOnly = false — учитывать всех живых (как счётчики удержания: боеспособные без учёта подавления).
 */
export function evaluateZoneControl(zone, units, opts = {}) {
  const frame = opts.frame ?? null;
  const nz = asZone(zone, frame);
  const contesting = opts.ignoreSuppression
    ? (u) => isCapableUnit(u)
    : (u) => isCapableUnit(u) && !isSuppressedForContest(u);
  const inZ = (units || []).filter((u) => u && contesting(u) && unitInZone(u, nz, frame));
  const zsu = inZ.filter((u) => u.side === "zsu").length;
  const rf = inZ.filter((u) => u.side === "rf").length;
  let controller = null;
  let status = "empty";
  if (zsu > 0 && rf === 0) { controller = "zsu"; status = "controlled"; }
  else if (rf > 0 && zsu === 0) { controller = "rf"; status = "controlled"; }
  else if (zsu > 0 && rf > 0) { controller = "contested"; status = "contested"; }
  return {
    id: zone && zone.id ? zone.id : null,
    shape: nz.shape,
    controller,
    status,
    units: { zsu, rf },
    unitIds: inZ.map((u) => u.id ?? null),
  };
}

// ---------------------------------------------------------------------------
// Доктринальная оценка победы и очки победы
// ---------------------------------------------------------------------------

function keyTerrainRoles(state, cfg) {
  const sides = ["zsu", "rf"];
  const tasks = state?.sideTasks;
  if (tasks && typeof tasks === "object") {
    const attackers = sides.filter((side) => tasks[side]?.type === "attack");
    const defenders = sides.filter((side) => tasks[side]?.type === "defense");
    if (attackers.length === 1 && defenders.length === 1) return { atk: attackers[0], def: defenders[0] };
  }
  const mission = cfg?.tasks;
  if (mission && typeof mission === "object") {
    const attackers = sides.filter((side) => mission[side]?.role === "attacker");
    const defenders = sides.filter((side) => mission[side]?.role === "defender");
    if (attackers.length === 1 && defenders.length === 1) return { atk: attackers[0], def: defenders[0] };
  }
  const atk = cfg?.attackerSide === "zsu" ? "zsu" : "rf";
  const def = cfg?.defenderSide === "zsu" || cfg?.defenderSide === "rf" ? cfg.defenderSide : (atk === "rf" ? "zsu" : "rf");
  return { atk, def };
}

export function evaluateDoctrinalVictory(state, doctrineConfig, initialUnits = []) {
  const cfg = cfgOf(doctrineConfig);
  const atk = cfg.attackerSide;
  const def = cfg.defenderSide;
  const units = (state && state.units) || [];
  const initUnits = initialUnits && initialUnits.length ? initialUnits : units;
  const turn = (state && state.turn) || 1;
  const maxTurns = cfg.maxTurns || 16;
  const ds = (state && state.doctrineState) || null;
  const zonesCfg = cfg.objectiveZones || [];
  const frame = frameOf(cfg);
  const nzs = zoneIndex(zonesCfg, frame);

  const rawZones = zonesCfg.map((z) => {
    const nz = nzs.get(z);
    const inZ = units.filter((u) => isCapableUnit(u) && unitInZone(u, nz, frame));
    const atkIn = inZ.filter((u) => u.side === atk).length;
    const defIn = inZ.filter((u) => u.side === def).length;
    let rawController = null;
    if (atkIn > 0 && defIn === 0) rawController = atk;
    else if (defIn > 0 && atkIn === 0) rawController = def;
    else if (atkIn > 0 && defIn > 0) rawController = "contested";

    const req = Math.max(1, Number(z.holdTurnsRequired) || 2);
    const zh = ds && ds.zoneHold && ds.zoneHold[z.id] ? ds.zoneHold[z.id] : null;
    const holdStreak = zh ? zh.streak : (rawController === atk || rawController === def ? req : 0);
    const capturedBy = zh ? zh.capturedBy : (rawController === atk || rawController === def ? rawController : null);
    const isEstablishedAtk = zh
      ? (capturedBy === atk && rawController !== "contested" && rawController !== def)
      : (rawController === atk);
    const isEstablishedDef = zh
      ? (capturedBy === def && rawController !== "contested" && rawController !== atk)
      : (rawController === def);
    return { z, atkIn, defIn, rawController, req, zh, holdStreak, capturedBy, isEstablishedAtk, isEstablishedDef };
  });

  const immEntries = rawZones.filter((e) => e.z.stage === "immediate");
  const immediateSeizedByAtk = immEntries.length === 0
    ? true
    : (
        (ds && ds.stagesCompleted && ds.stagesCompleted[atk] && ds.stagesCompleted[atk].immediate)
        || immEntries.every((e) => e.isEstablishedAtk)
      );

  const zoneStatus = [];
  let atkZonesHeld = 0;
  let defZonesHeld = 0;
  let atkZonePoints = 0;
  let defZonePoints = 0;
  const zoneItems = { [atk]: [], [def]: [] };

  for (const e of rawZones) {
    const { z, atkIn, defIn, rawController, req, zh, holdStreak, capturedBy, isEstablishedAtk, isEstablishedDef } = e;
    const bonus = z.captureBonus || 40;
    const needsImmediate = (z.stage === "subsequent" || z.requiresStage === "immediate") && !immediateSeizedByAtk;
    let stageBlocked = false;
    let stageNoteRu = null;
    let effectiveController = rawController;
    let addAtk = 0;
    let addDef = 0;

    if (isEstablishedAtk) {
      effectiveController = atk;
      atkZonesHeld += 1;
      if (needsImmediate) {
        stageBlocked = true;
        stageNoteRu = "Последующая задача засчитана частично (35%): ближайшая задача ещё не выполнена.";
        addAtk = Math.round(bonus * 0.35);
      } else {
        addAtk = bonus;
      }
    } else if (rawController === atk && zh && holdStreak < req) {
      effectiveController = atk;
      const provisional = Math.round(bonus * 0.4);
      if (needsImmediate) {
        stageBlocked = true;
        stageNoteRu = "Зона удерживается " + holdStreak + "/" + req + " ход и ближайшая задача не выполнена.";
        addAtk = Math.round(provisional * 0.35);
      } else {
        stageNoteRu = "Предварительный захват: удержание " + holdStreak + "/" + req + " ход.";
        addAtk = provisional;
      }
    } else if (isEstablishedDef) {
      effectiveController = def;
      defZonesHeld += 1;
      addDef = bonus;
    } else if (rawController === def && zh && holdStreak < req) {
      effectiveController = def;
      addDef = Math.round(bonus * 0.65);
    } else if (rawController === "contested") {
      effectiveController = "contested";
      addAtk = Math.round(bonus * 0.25);
      addDef = Math.round(bonus * 0.35);
    } else if (cfg.combatType === "breakthrough") {
      addDef = Math.round(bonus * 0.5);
    }
    atkZonePoints += addAtk;
    defZonePoints += addDef;
    if (addAtk) zoneItems[atk].push({ zoneId: z.id, name: z.name, points: addAtk });
    if (addDef) zoneItems[def].push({ zoneId: z.id, name: z.name, points: addDef });

    zoneStatus.push({
      id: z.id,
      name: z.name,
      stage: z.stage || "immediate",
      stageLabelRu: z.stageLabelRu || null,
      controller: effectiveController,
      capturedBy,
      holdStreak,
      holdTurnsRequired: req,
      stageBlocked,
      stageNoteRu,
      attackerUnits: atkIn,
      defenderUnits: defIn,
      isExitZone: !!z.isExitZone,
      points: { [atk]: addAtk, [def]: addDef },
    });
  }

  const atkInitP = Math.max(1, countSidePersonnel(initUnits, atk));
  const defInitP = Math.max(1, countSidePersonnel(initUnits, def));
  const atkCurP = countSidePersonnel(units.filter((u) => isAliveUnit(u)), atk);
  const defCurP = countSidePersonnel(units.filter((u) => isAliveUnit(u)), def);
  const atkLossPct = clamp(Math.round(((atkInitP - atkCurP) / atkInitP) * 100), 0, 100);
  const defLossPct = clamp(Math.round(((defInitP - defCurP) / defInitP) * 100), 0, 100);

  const atkLossPoints = Math.round(defLossPct * 0.9);
  const defLossPoints = Math.round(atkLossPct * 0.9);

  const totalZones = Math.max(1, zonesCfg.length);
  const allZonesCapturedByAtk = atkZonesHeld === totalZones && immediateSeizedByAtk;
  const tempoBonusAtk = allZonesCapturedByAtk ? Math.max(0, (maxTurns - turn) * 3) : 0;
  const resolvedTurns = ds && typeof ds.lastUpdatedTurn === "number"
    ? ds.lastUpdatedTurn
    : (turn <= 1 ? 0 : turn);
  const delayPointsDef = (!allZonesCapturedByAtk && cfg.combatType !== "meeting")
    ? Math.round((Math.min(resolvedTurns, maxTurns) / maxTurns) * 35)
    : 0;

  let escapedDefenderUnits = 0;
  if (cfg.combatType === "pursuit" && cfg.exitZone) {
    let exitNz = null;
    try { exitNz = normalizeZone(cfg.exitZone, frame); } catch { exitNz = null; }
    escapedDefenderUnits = units.filter((u) => isAliveUnit(u) && u.side === def && unitInZone(u, exitNz, frame)).length;
  }
  const pursuitDefBonus = escapedDefenderUnits * 15;

  // Старт боя (ход 1, ни один ход не завершён, нет потерь): честный счёт 0 : 0.
  const anyLosses = atkLossPct > 0 || defLossPct > 0;
  const beforeFirstResolution = turn <= 1 && resolvedTurns <= 0 && !anyLosses;
  if (beforeFirstResolution) {
    atkZonePoints = 0;
    defZonePoints = 0;
    zoneItems[atk] = [];
    zoneItems[def] = [];
    for (const zs of zoneStatus) zs.points = { [atk]: 0, [def]: 0 };
  }

  const score = {
    [atk]: Math.round(atkZonePoints + atkLossPoints + tempoBonusAtk),
    [def]: Math.round(defZonePoints + defLossPoints + delayPointsDef + pursuitDefBonus),
  };

  let keyTerrain = null;
  let ktBlockPoints = 0;
  const ktZones = Array.isArray(cfg.keyTerrainZones) ? cfg.keyTerrainZones : [];
  if (ktZones.length) {
    const contesting = (u) => isCapableUnit(u) && !isSuppressedForContest(u);
    const roles = keyTerrainRoles(state, cfg);
    const zonesKt = ktZones.map((z) => {
      let nz = null;
      try { nz = normalizeZone(z, frame); } catch { nz = null; }
      const inZ = units.filter((u) => unitInZone(u, nz, frame) && contesting(u));
      const rfIn = inZ.filter((u) => u.side === "rf").length;
      const zsuIn = inZ.filter((u) => u.side === "zsu").length;
      const atkIn = inZ.filter((u) => u.side === roles.atk).length;
      const defIn = inZ.filter((u) => u.side === roles.def).length;
      let controller = null;
      if (atkIn > 0 && defIn === 0) controller = roles.atk;
      else if (defIn > 0 && atkIn === 0) controller = roles.def;
      else if (atkIn > 0 && defIn > 0) controller = "contested";
      return {
        id: z.id, name: z.name, shape: nz ? nz.shape : null, controller,
        rfUnits: rfIn, zsuUnits: zsuIn, rfControls: rfIn > 0 && zsuIn === 0,
        attackerUnits: atkIn, defenderUnits: defIn, attackerControls: atkIn > 0 && defIn === 0,
      };
    });
    const zsuInAny = zonesKt.reduce((n, z) => n + z.zsuUnits, 0);
    const rfControlsAll = zonesKt.every((z) => z.rfControls);
    const defenderInAny = zonesKt.reduce((n, z) => n + z.defenderUnits, 0);
    const attackerControlsAll = zonesKt.every((z) => z.attackerControls);
    keyTerrain = {
      zones: zonesKt,
      rfControlledCount: zonesKt.filter((z) => z.rfControls).length,
      total: zonesKt.length,
      rfControlsAll,
      zsuCapableInKeyTerrain: zsuInAny,
      zsuDeniesLanding: zsuInAny > 0,
      il76LandingCleared: rfControlsAll && zsuInAny === 0,
      attackerSide: roles.atk,
      defenderSide: roles.def,
      attackerControlsAll,
      defenderCapableInKeyTerrain: defenderInAny,
      defenderDenies: defenderInAny > 0,
      attackerFullControl: attackerControlsAll && defenderInAny === 0,
      ruleRu: cfg.keyTerrainRuleRu || null,
    };
    const blockRole = ENGINE_AREA_DEFAULTS.aoProfiles?.[cfg.aoProfile]?.keyTerrainBlockRole
      || ENGINE_AREA_DEFAULTS.aoProfiles?.[ENGINE_AREA_DEFAULTS.defaultAoProfileId]?.keyTerrainBlockRole
      || "defender";
    const blockSide = blockRole === "attacker" ? roles.atk : roles.def;
    if (defenderInAny > 0 && resolvedTurns > 0) {
      ktBlockPoints = 10 * zonesKt.filter((z) => z.defenderUnits > 0).length;
      score[blockSide] = Math.round((score[blockSide] || 0) + ktBlockPoints);
      keyTerrain.zsuBlockPoints = ktBlockPoints;
    } else {
      keyTerrain.zsuBlockPoints = 0;
    }
  }

  const atkAlive = units.filter((u) => isAliveUnit(u) && u.side === atk).length;
  const defAlive = units.filter((u) => isAliveUnit(u) && u.side === def).length;
  const criticalLoss = evaluateCriticalLossOutcome(state, cfg, initUnits);
  const counterattack = evaluateCounterattackCredit(state, cfg, initUnits);
  const defenseSuppression = evaluateDefenseSuppressionCredit(state, cfg);
  const lossMetrics = {
    lossesPct: { [atk]: criticalLoss.attacker.lossesPct, [def]: criticalLoss.defender.lossesPct },
    thresholdsPct: { attacker: criticalLoss.attacker.thresholdPct, defender: criticalLoss.defender.thresholdPct },
    attackerLostOffensiveCapability: criticalLoss.attacker.lostOffensiveCapability,
    defenderLostDefensiveStability: criticalLoss.defender.lostDefensiveStability,
  };
  let result = null;

  if (atkAlive === 0 && defAlive > 0) {
    result = { winner: def, code: "doctrine_attacker_defeated", reason: "Наступающая группировка разгромлена." };
  } else if (defAlive === 0 && atkAlive > 0) {
    result = { winner: atk, code: "doctrine_defender_defeated", reason: "Обороняющаяся группировка разгромлена." };
  } else if (criticalLoss.attacker.lostOffensiveCapability && criticalLoss.defender.lostDefensiveStability) {
    result = {
      winner: "draw",
      code: "doctrine_mutual_combat_ineffective",
      reason: "Обе стороны достигли критических потерь: наступающий (" + sideLabel(atk) + ") — " + criticalLoss.attacker.lossesPct + "% (порог " + criticalLoss.attacker.thresholdPct + "%), обороняющийся (" + sideLabel(def) + ") — " + criticalLoss.defender.lossesPct + "% (порог " + criticalLoss.defender.thresholdPct + "%).",
    };
  } else if (criticalLoss.attacker.lostOffensiveCapability) {
    result = {
      winner: def,
      code: "doctrine_attacker_lost_offensive_capability",
      reason: "Наступающая сторона (" + sideLabel(atk) + ") потеряла " + criticalLoss.attacker.lossesPct + "% личного состава (порог " + criticalLoss.attacker.thresholdPct + "%) и утратила наступательную способность. Оборона (" + sideLabel(def) + ") отразила наступление.",
    };
  } else if (criticalLoss.defender.lostDefensiveStability) {
    result = {
      winner: atk,
      code: "doctrine_defender_lost_stability",
      reason: "Обороняющаяся сторона (" + sideLabel(def) + ") потеряла " + criticalLoss.defender.lossesPct + "% личного состава (порог " + criticalLoss.defender.thresholdPct + "%) и утратила устойчивость обороны. Наступающий (" + sideLabel(atk) + ") прорывает оборону.",
    };
  } else if (counterattack.credited && !defenseSuppression.credited) {
    const names = counterattack.zones.map((z) => "«" + (z.name || z.id) + "»").join(", ");
    result = {
      winner: def,
      code: "doctrine_counterattack_success",
      reason: "Успешная контратака обороны (" + sideLabel(def) + "): зона AO " + names + ", ранее захваченная наступающим (" + sideLabel(atk) + "), отбита и удерживается обороной; отрядов наступающего в зоне нет.",
    };
  } else if (defenseSuppression.credited && !counterattack.credited) {
    const names = defenseSuppression.zones.map((z) => "«" + (z.name || z.id) + "»").join(", ");
    result = {
      winner: atk,
      code: "doctrine_defense_suppressed",
      reason: "Оборона (" + sideLabel(def) + ") подавлена на объекте " + names + ": ни один её отряд в зоне AO не способен её оспаривать, наступающий (" + sideLabel(atk) + ") удерживает объект боеспособными отрядами.",
    };
  } else if (turn >= maxTurns && keyTerrain) {
    const outcomes = cfg.keyTerrainOutcomes
      || ENGINE_AREA_DEFAULTS.aoProfiles?.[cfg.aoProfile]?.keyTerrainOutcomes
      || ENGINE_AREA_DEFAULTS.aoProfiles?.[ENGINE_AREA_DEFAULTS.defaultAoProfileId]?.keyTerrainOutcomes
      || {};
    const picked = keyTerrain.attackerFullControl ? outcomes.fullControl : (keyTerrain.defenderDenies ? outcomes.denied : outcomes.incomplete);
    if (picked) {
      const role = picked.winnerRole || (picked.winner === "rf" ? "attacker" : picked.winner === "zsu" ? "defender" : null);
      const winner = role === "attacker" ? keyTerrain.attackerSide : role === "defender" ? keyTerrain.defenderSide : picked.winner;
      result = { winner, code: picked.code, reason: picked.reason };
    }
  } else if (turn >= maxTurns) {
    const diff = score[atk] - score[def];
    if (Math.abs(diff) <= 8) {
      result = { winner: "draw", code: "doctrine_tactical_draw", reason: "К сроку (ход " + turn + ") стороны сохранили паритет по очкам AO (" + atk.toUpperCase() + ": " + score[atk] + " vs " + def.toUpperCase() + ": " + score[def] + ")." };
    } else if (diff > 0) {
      result = {
        winner: atk,
        code: cfg.combatType === "pursuit" ? "doctrine_pursuit_intercept" : "doctrine_objectives_seized",
        reason: "Наступающая сторона (" + atk.toUpperCase() + ") выполнила задачу в AO: " + score[atk] + " против " + score[def] + " очков.",
      };
    } else {
      result = { winner: def, code: "doctrine_defense_held", reason: "Обороняющаяся сторона (" + def.toUpperCase() + ") удержала AO / выиграла время до срока: " + score[def] + " против " + score[atk] + " очков." };
    }
  }
  if (result) result = Object.assign({}, result, { casualtyMetrics: lossMetrics });

  const breakdown = {
    [atk]: {
      zonePoints: atkZonePoints,
      lossPoints: atkLossPoints,
      tempoBonus: tempoBonusAtk,
      keyTerrainBlockPoints: atk === "zsu" ? ktBlockPoints : 0,
      zones: zoneItems[atk],
    },
    [def]: {
      zonePoints: defZonePoints,
      lossPoints: defLossPoints,
      delayPoints: delayPointsDef,
      pursuitBonus: pursuitDefBonus,
      keyTerrainBlockPoints: ktBlockPoints,
      zones: zoneItems[def],
    },
  };
  for (const s of [atk, def]) {
    const b = breakdown[s];
    b.items = [
      { id: "zonePoints", labelRu: "Ключевые зоны AO", points: b.zonePoints },
      { id: "lossPoints", labelRu: "Потери противника", points: b.lossPoints },
    ];
    if (s === atk) b.items.push({ id: "tempoBonus", labelRu: "Темп (все зоны захвачены до срока)", points: b.tempoBonus });
    else {
      b.items.push({ id: "delayPoints", labelRu: "Выигрыш времени до срока", points: b.delayPoints });
      b.items.push({ id: "pursuitBonus", labelRu: "Выход отходящих сил к рубежу", points: b.pursuitBonus });
    }
    if (keyTerrain && s === (keyTerrain.defenderSide ?? def)) b.items.push({ id: "keyTerrainBlockPoints", labelRu: "Блокирование ключевой местности", points: b.keyTerrainBlockPoints });
    b.total = b.items.reduce((n, it) => n + it.points, 0);
    b.hiddenBonuses = false;
  }

  return {
    mode: "doctrine",
    presetId: cfg.presetId,
    combatType: cfg.combatType,
    transitionMode: cfg.transitionMode,
    attackerSide: atk,
    defenderSide: def,
    turn,
    maxTurns,
    score,
    victoryPoints: { zsu: score.zsu || 0, rf: score.rf || 0 },
    stages: { immediateSeizedByAtk, subsequentSeizedByAtk: allZonesCapturedByAtk },
    zones: zoneStatus,
    lossesPct: { [atk]: atkLossPct, [def]: defLossPct },
    criticalLoss,
    counterattack,
    defenseSuppression,
    keyTerrain,
    beforeFirstResolution,
    resolvedTurns,
    breakdown,
    hiddenBonuses: false,
    result,
    status: result ? "finished" : "in_progress",
  };
}

/** Очки победы (ОП) с полной расшифровкой по каждой стороне. */
export function computeVictoryPoints(state, doctrineConfig, initialUnits = []) {
  const v = evaluateDoctrinalVictory(state, doctrineConfig, initialUnits);
  return { zsu: v.score.zsu || 0, rf: v.score.rf || 0, breakdown: v.breakdown, hiddenBonuses: false };
}

// ---------------------------------------------------------------------------
// Отдельная оценка батальона
// ---------------------------------------------------------------------------

export function evaluateBattalionRating(state, side, doctrineConfig, initialUnits = []) {
  const cfg = cfgOf(doctrineConfig);
  const vic = evaluateDoctrinalVictory(state, cfg, initialUnits);
  const units = (state && state.units) || [];
  const initUnits = initialUnits && initialUnits.length ? initialUnits : units;
  const enemy = side === "rf" ? "zsu" : "rf";

  const myScore = vic.score[side] || 0;
  const enScore = vic.score[enemy] || 0;
  let missionScore = 20;
  if (vic.result) {
    if (vic.result.winner === side) missionScore = 38;
    else if (vic.result.winner === "draw") missionScore = 24;
    else missionScore = 10;
  } else {
    const ratio = myScore / Math.max(1, myScore + enScore);
    missionScore = Math.round(clamp(ratio * 40, 4, 40));
  }

  const ownLossPct = (vic.lossesPct && vic.lossesPct[side]) || 0;
  const casualtyPriceScore = Math.round(clamp(25 * (1 - ownLossPct / 70), 0, 25));

  const ownUnits = units.filter((u) => u.side === side);
  let woundedRemaining = 0;
  let woundedEvacuated = 0;
  for (const u of ownUnits) {
    const cb = u.casualtyBreakdown || {};
    woundedRemaining += (u.lightWounded || 0) + (cb.heavyWounded || 0);
    woundedEvacuated += cb.evacuated || 0;
  }
  const hasCasevacPost = !!(state && state.doctrineMeta && state.doctrineMeta[side] && state.doctrineMeta[side].casevacPosts && state.doctrineMeta[side].casevacPosts.length);
  let casevacScore = 12;
  if (woundedRemaining + woundedEvacuated > 0) {
    const evacRatio = woundedEvacuated / (woundedRemaining + woundedEvacuated);
    casevacScore = Math.round(clamp(4 + evacRatio * 9 + (hasCasevacPost ? 2 : 0), 0, 15));
  } else {
    casevacScore = hasCasevacPost ? 15 : 13;
  }

  const initVeh = countSideVehicles(initUnits, side);
  const curVeh = countSideVehicles(units.filter((u) => isAliveUnit(u)), side);
  const vehPreservedPct = initVeh > 0 ? Math.round((curVeh / initVeh) * 100) : 100;
  const vehiclePreservationScore = Math.round((vehPreservedPct / 100) * 20);

  const totalScore = clamp(missionScore + casualtyPriceScore + casevacScore + vehiclePreservationScore, 0, 100);
  const grade = totalScore >= 85 ? "A" : totalScore >= 70 ? "B" : totalScore >= 50 ? "C" : "D";
  const gradeLabelRu = grade === "A" ? "Образцовое выполнение"
    : grade === "B" ? "Уверенное выполнение"
    : grade === "C" ? "Выполнено с оговорками"
    : "Критическая цена / провал";

  const trustDelta = totalScore >= 80 ? 12 : totalScore >= 65 ? 5 : totalScore >= 45 ? -4 : -12;
  const attachmentsDelta = totalScore >= 80 ? 1 : totalScore < 45 ? -1 : 0;
  const supplyDelta = totalScore >= 75 ? 15 : totalScore >= 50 ? 0 : -15;

  return {
    side,
    score: totalScore,
    grade,
    gradeLabelRu,
    missionScore,
    casualtyPriceScore,
    casevacScore,
    vehiclePreservationScore,
    ownLossPct,
    vehPreservedPct,
    hasCasevacPost,
    trustDelta,
    attachmentsDelta,
    supplyDelta,
    separateFromVictoryPoints: true,
    summaryRu: "Оценка батальона: " + totalScore + "/100 (" + grade + " — " + gradeLabelRu + "). Доверие " + (trustDelta >= 0 ? "+" : "") + trustDelta + ", приданные средства " + (attachmentsDelta >= 0 ? "+" : "") + attachmentsDelta + ", снабжение " + (supplyDelta >= 0 ? "+" : "") + supplyDelta + "%.",
  };
}


// ---------------------------------------------------------------------------
// Полигон: победа по условиям, выбранным до боя
// ---------------------------------------------------------------------------

function sbSide(side) {
  return side === "rf" ? "rf" : side === "zsu" ? "zsu" : null;
}

function sbOther(side) {
  return side === "rf" ? "zsu" : "rf";
}

function sbLabel(state, side) {
  const p = state && state.sideProfiles && state.sideProfiles[side];
  return (p && p.labelRu) || sideLabel(side);
}

function sbPersonnel(units, side, onlyAlive) {
  let n = 0;
  for (const u of units || []) {
    if (!u || sbSide(u.side) !== side) continue;
    if (onlyAlive && !isAliveUnit(u)) continue;
    if (Array.isArray(u.soldiers) && u.soldiers.length) {
      n += onlyAlive ? unitPersonnel(u) : u.soldiers.length;
    } else if (Number.isFinite(u.personnelCount)) {
      n += u.personnelCount;
    }
  }
  return n;
}

function sbLossFraction(state, side, initialUnits) {
  const init = sbPersonnel(initialUnits && initialUnits.length ? initialUnits : state.initialUnits, side, false);
  if (!(init > 0)) return computeSideLossFraction(state.units, side, initialUnits);
  const cur = sbPersonnel((state.units || []).filter((u) => isAliveUnit(u)), side, true);
  return clamp((init - cur) / init, 0, 1);
}

function sbDistToLineM(pos, line) {
  const p = toMetricPoint(pos);
  let best = Infinity;
  for (let i = 0; i < line.points.length - 1; i++) {
    const a = toMetricPoint(line.points[i]);
    const b = toMetricPoint(line.points[i + 1]);
    const d = distPointSegment(p.e, p.n, a.e, a.n, b.e, b.n);
    if (d < best) best = d;
  }
  return best;
}

function sbSideOfLine(pos, line) {
  const p = toMetricPoint(pos);
  const a = toMetricPoint(line.points[0]);
  const b = toMetricPoint(line.points[line.points.length - 1]);
  const cross = (b.e - a.e) * (p.n - a.n) - (b.n - a.n) * (p.e - a.e);
  return cross > 0 ? 1 : cross < 0 ? -1 : 0;
}

/**
 * Победа Полигона по условиям state.sandboxVictory.
 * Условия: hold_area (удержание района), losses (потери), reach_line (выход на рубеж).
 * Возвращает { status: "in_progress"|"finished", result, progress, turn }.
 */
export function evaluateSandboxVictory(state) {
  const cfg = state && state.sandboxVictory;
  if (cfg && cfg.rules === "doctrinal" && state.doctrineConfig) return evaluateSandboxDoctrinalVictory(state);
  return evaluateSandboxConditionsVictory(state);
}

/**
 * Доктринальная победа Полигона по задачам сторон (taskCombo: attack_defense | attack_attack | defense_defense).
 * Профиль AO миссии не используется: doctrineConfig Полигона строится без aoProfile.
 */
function sbEffective(u) {
  return isCapableUnit(u) && !isSuppressedForContest(u);
}

function sbInArea(u, area) {
  const pos = unitPosition(u);
  if (!pos || !area) return false;
  try { return isPointInZone(pos, area); } catch { return false; }
}

function sbNearArea(u, area, nearM) {
  if (sbInArea(u, area)) return true;
  const pos = unitPosition(u);
  if (!pos || !area) return false;
  try { return distanceToZoneM(pos, area) <= nearM; } catch { return false; }
}

function sbPower(state, side, initUnits) {
  return 1 - sbLossFraction(state, side, initUnits);
}

/**
 * Доктринальная победа Полигона по задачам сторон и целям из развёртывания.
 * attack_defense: цель наступающего — район обороны обороняющегося.
 * attack_attack: общая цель — ключевая местность на оси (встречный бой).
 * defense_defense: каждая сторона удерживает свой район обороны (взаимная оборона).
 */
function evaluateSandboxDoctrinalVictory(state) {
  const cfg = state.sandboxVictory;
  const dc = state.doctrineConfig;
  const turn = state.turn || 1;
  const maxTurns = Math.max(1, Number(cfg.maxTurns) || 20);
  const initUnits = (state.initialUnitsSnapshot && state.initialUnitsSnapshot.length) ? state.initialUnitsSnapshot : (state.initialUnits || []);
  const D = cfg.doctrinal || {};
  const need = Math.max(1, Number(D.objectiveHoldTurns) || 2);
  const defMin = Number.isFinite(D.defenderCombatPowerMinFraction) ? D.defenderCombatPowerMinFraction : 0.4;
  const atkMin = Number.isFinite(D.attackerCombatPowerMinFraction) ? D.attackerCombatPowerMinFraction : 0.6;
  const nearM = Number.isFinite(D.contactNearAreaM) ? D.contactNearAreaM : 500;
  const combo = cfg.taskCombo || "attack_defense";
  const units = state.units || [];
  if (turn > 1) updateDoctrineState(state, dc);
  const dv = evaluateDoctrinalVictory(state, dc, initUnits);

  if (!state.sandboxVictoryState || typeof state.sandboxVictoryState !== "object") state.sandboxVictoryState = { lastUpdatedTurn: 0, hold: {} };
  const vs = state.sandboxVictoryState;
  if (!vs.objective) vs.objective = { lastTurn: 0, areas: {} };
  const os = vs.objective;
  const newTurn = os.lastTurn !== turn;

  const objs = cfg.objectivesBySide || null;
  const progress = [];
  const held = {};
  const evalArea = (key, area, holder, opponent, requireContact) => {
    const rec = os.areas[key] || { streak: 0, contact: false, defendedIds: null };
    if (rec.defendedIds === null) {
      rec.defendedIds = (initUnits || []).filter((u) => u && sbSide(u.side) === opponent && sbEffective(u) && sbInArea(u, area)).map((u) => u.id);
    }
    const oppNow = units.filter((u) => u && sbSide(u.side) === opponent && sbEffective(u) && sbInArea(u, area));
    if (oppNow.length) rec.contact = true;
    // Оборонявшие район отряды выбиты или оттеснены — район был защищён.
    if (!rec.contact && rec.defendedIds.length) {
      const lost = rec.defendedIds.some((id) => {
        const u = units.find((x) => x.id === id);
        return !u || !sbEffective(u) || !sbInArea(u, area);
      });
      if (lost) rec.contact = true;
    }
    if (!rec.contact) {
      const eng = state.lastTurnReport && Array.isArray(state.lastTurnReport.engagements) ? state.lastTurnReport.engagements : [];
      for (const e of eng) {
        const a = units.find((x) => x.id === (e.attackerId ?? e.unitId));
        const t = units.find((x) => x.id === (e.targetId ?? e.defenderId));
        if (!a || !t || sbSide(a.side) === sbSide(t.side)) continue;
        if (sbNearArea(a, area, nearM) || sbNearArea(t, area, nearM)) { rec.contact = true; break; }
      }
    }
    const holdIn = units.filter((u) => u && sbSide(u.side) === holder && sbEffective(u) && sbInArea(u, area)).length;
    const holds = holdIn > 0 && oppNow.length === 0 && (!requireContact || rec.contact);
    if (newTurn) rec.streak = holds ? rec.streak + 1 : 0;
    os.areas[key] = rec;
    progress.push({ id: key, type: "objective_hold", side: holder, areaId: area.id, holderUnits: holdIn, opponentUnits: oppNow.length, contact: rec.contact, streak: rec.streak, holdTurns: need, met: rec.streak >= need, failed: false });
    return rec;
  };

  const evalStrongpoint = (sp, holder, opponent, requireContact) => {
    const rec = evalArea("sp_" + sp.id, sp, holder, opponent, requireContact);
    const holdIn = units.filter((u) => u && sbSide(u.side) === holder && sbEffective(u) && sbInArea(u, sp)).length;
    const oppIn = units.filter((u) => u && sbSide(u.side) === opponent && sbEffective(u) && sbInArea(u, sp)).length;
    const captured = rec.streak >= need && (!requireContact || rec.contact);
    const contested = holdIn > 0 && oppIn > 0;
    const heldBy = holdIn > 0 && oppIn === 0 ? holder : (oppIn > 0 && holdIn === 0 ? opponent : null);
    return {
      id: sp.id,
      kind: sp.kind,
      companyId: sp.companyId ?? null,
      echelon: sp.echelon ?? 1,
      ownerSide: sp.ownerSide ?? opponent,
      captured,
      contested,
      heldBy,
      streak: rec.streak,
      need,
      contact: rec.contact,
      holderUnits: holdIn,
      opponentUnits: oppIn,
    };
  };

  let result = null;
  const strongpointStatus = [];
  const spBySide = cfg.engineStrongpointsBySide || cfg.strongpointsBySide || null;
  const power = { zsu: sbPower(state, "zsu", initUnits), rf: sbPower(state, "rf", initUnits) };
  const pct = (x) => Math.round(x * 1000) / 10;
  if (objs && combo === "attack_defense") {
    const atk = ["zsu", "rf"].find((s) => state.sideTasks?.[s]?.type === "attack") || dc.attackerSide || "rf";
    const def = sbOther(atk);
    const defSps = Array.isArray(spBySide?.[def]) ? spBySide[def] : [];
    const platoonSps = defSps.filter((s) => s && s.kind === "platoon");
    const companySps = defSps.filter((s) => s && s.kind === "company");

    if (platoonSps.length) {
      // Оцениваем каждый ВОП, КСП роты и РОП по фактическим позициям развёртывания
      const statusById = new Map();
      for (const sp of platoonSps) {
        const st = evalStrongpoint(sp, atk, def, true);
        strongpointStatus.push(st);
        statusById.set(sp.id, st);
      }
      const cpStatusByCompany = new Map();
      for (const rop of companySps) {
        const st = evalStrongpoint(rop, atk, def, true);
        strongpointStatus.push(st);
        statusById.set(rop.id, st);
        if (rop.cpArea) {
          const cpSt = evalStrongpoint(rop.cpArea, atk, def, true);
          strongpointStatus.push(cpSt);
          cpStatusByCompany.set(rop.companyId, cpSt);
        }
      }

      // Вариант (a): захват ВСЕХ ВОП первого эшелона (передовые взводы всех рот)
      const firstEchVops = platoonSps.filter((s) => s.echelon === 1);
      const variantAWon = firstEchVops.length > 0 && firstEchVops.every((s) => statusById.get(s.id)?.captured);

      // Вариант (b): захват на глубину одного РОП (все ВОП любой одной роты 1-го и 2-го эшелонов + её КСП)
      let variantBCompany = null;
      for (const rop of companySps) {
        const coVops = platoonSps.filter((s) => s.companyId === rop.companyId);
        if (!coVops.length) continue;
        const allCoVopsCaptured = coVops.every((s) => statusById.get(s.id)?.captured);
        const cpSt = cpStatusByCompany.get(rop.companyId);
        const cpCaptured = !cpSt || cpSt.captured;
        if (allCoVopsCaptured && cpCaptured) {
          variantBCompany = rop;
          break;
        }
      }

      if (variantAWon) {
        result = {
          winner: atk,
          code: "sandbox_objective_held",
          variant: "all_first_echelon_vops",
          reasonRu: sbLabel(state, atk) + " овладел всеми взводными опорными пунктами первого эшелона противника и удерживает их " + need + " хода подряд без боеспособных отрядов обороны.",
        };
      } else if (variantBCompany) {
        result = {
          winner: atk,
          code: "sandbox_objective_held",
          variant: "company_rop_depth",
          companyId: variantBCompany.companyId,
          reasonRu: sbLabel(state, atk) + " прорвал оборону на глубину ротного опорного пункта (" + (variantBCompany.nameRu || variantBCompany.companyId) + ") и удерживает его ВОП и КСП " + need + " хода подряд.",
        };
      } else if (power[def] < defMin - 1e-9) {
        result = { winner: atk, code: "sandbox_defender_combat_power_lost", reasonRu: "Боевая мощь обороны (" + sbLabel(state, def) + ") — " + pct(power[def]) + "% живого личного состава, ниже порога " + pct(defMin) + "%." };
      } else if (power[atk] < atkMin - 1e-9) {
        result = { winner: def, code: "sandbox_attacker_combat_power_lost", reasonRu: "Боевая мощь наступающего (" + sbLabel(state, atk) + ") — " + pct(power[atk]) + "% живого личного состава, ниже порога " + pct(atkMin) + "%. Оборона (" + sbLabel(state, def) + ") удержала свои опорные пункты." };
      } else if (turn >= maxTurns) {
        result = { winner: def, code: "sandbox_attack_culminated", reasonRu: "Срок боя (ход " + maxTurns + ") истёк, наступающий (" + sbLabel(state, atk) + ") не овладел опорными пунктами обороны: наступление выдохлось, оборона (" + sbLabel(state, def) + ") выполнила задачу." };
      }
    } else {
      const area = objs[atk];
      const rec = evalArea("objective_" + atk, area, atk, def, true);
      held[atk] = rec.streak;
      if (rec.streak >= need) {
        result = { winner: atk, code: "sandbox_objective_held", reasonRu: sbLabel(state, atk) + " удерживает район обороны противника боеспособными отрядами " + rec.streak + " хода подряд, боеспособных отрядов обороны в нём нет." };
      } else if (power[def] < defMin - 1e-9) {
        result = { winner: atk, code: "sandbox_defender_combat_power_lost", reasonRu: "Боевая мощь обороны (" + sbLabel(state, def) + ") — " + pct(power[def]) + "% живого личного состава, ниже порога " + pct(defMin) + "%." };
      } else if (power[atk] < atkMin - 1e-9) {
        result = { winner: def, code: "sandbox_attacker_combat_power_lost", reasonRu: "Боевая мощь наступающего (" + sbLabel(state, atk) + ") — " + pct(power[atk]) + "% живого личного состава, ниже порога " + pct(atkMin) + "%. Оборона (" + sbLabel(state, def) + ") удержала свой район." };
      } else if (turn >= maxTurns) {
        result = { winner: def, code: "sandbox_attack_culminated", reasonRu: "Срок боя (ход " + maxTurns + ") истёк, наступающий (" + sbLabel(state, atk) + ") не овладел районом обороны: наступление выдохлось, оборона (" + sbLabel(state, def) + ") выполнила задачу." };
      }
    }
  } else if (objs && combo === "attack_attack") {
    const recs = {};
    for (const s of ["zsu", "rf"]) recs[s] = evalArea("objective_" + s, objs[s], s, sbOther(s), false);
    const winners = ["zsu", "rf"].filter((s) => recs[s].streak >= need);
    if (winners.length === 1) {
      result = { winner: winners[0], code: "sandbox_meeting_objective_held", reasonRu: "Встречный бой: " + sbLabel(state, winners[0]) + " удерживает ключевую местность между силами " + recs[winners[0]].streak + " хода подряд." };
    }
  } else if (objs && combo === "defense_defense") {
    for (const s of ["zsu", "rf"]) {
      const ownSps = Array.isArray(spBySide?.[s]) ? spBySide[s] : [];
      if (ownSps.length) {
        for (const sp of ownSps) strongpointStatus.push(evalStrongpoint(sp, s, sbOther(s), false));
      } else {
        evalArea("own_area_" + s, objs[s], s, sbOther(s), false);
      }
    }
  }
  if (!result && objs && combo !== "attack_defense" && turn >= maxTurns) {
    const label = combo === "attack_attack" ? "Встречный бой" : "Взаимная оборона";
    const score = {};
    for (const s of ["zsu", "rf"]) {
      const o = objs[s];
      const own = units.filter((u) => u && sbSide(u.side) === s && sbEffective(u) && sbInArea(u, o)).length;
      const opp = units.filter((u) => u && sbSide(u.side) === sbOther(s) && sbEffective(u) && sbInArea(u, o)).length;
      score[s] = (own > 0 && opp === 0 ? 50 : own > 0 && opp > 0 ? 15 : 0) + Math.round(power[s] * 50);
    }
    const diff = score.zsu - score.rf;
    const detail = " (" + sbLabel(state, "zsu") + ": " + score.zsu + ", " + sbLabel(state, "rf") + ": " + score.rf + ").";
    if (Math.abs(diff) <= 8) result = { winner: "draw", code: "sandbox_scored_draw", score, reasonRu: label + ": срок боя истёк, стороны равны по удержанию районов и боевой мощи" + detail };
    else result = { winner: diff > 0 ? "zsu" : "rf", code: "sandbox_scored_win", score, reasonRu: label + ": срок боя истёк, итог по удержанию районов и боевой мощи" + detail };
  }
  if (!objs) {
    // Сценарий без целей из развёртывания: прежняя доктринальная оценка.
    if (dv.result && dv.result.winner) result = { winner: dv.result.winner, code: dv.result.code, reasonRu: dv.result.reason };
  }
  if (newTurn) os.lastTurn = turn;
  if (result) {
    result.combatPowerPct = { zsu: pct(power.zsu), rf: pct(power.rf) };
    result.score = dv.score ? { ...dv.score } : undefined;
  }
  return {
    status: result ? "finished" : "in_progress",
    result,
    progress,
    strongpoints: strongpointStatus,
    turn,
    maxTurns,
    rules: "doctrinal",
    taskCombo: combo,
    doctrinal: { status: dv.status, score: dv.score, combatType: dv.combatType, attackerSide: dv.attackerSide, defenderSide: dv.defenderSide, keyTerrain: dv.keyTerrain ?? null },
  };
}

function evaluateSandboxConditionsVictory(state) {
  const cfg = state && state.sandboxVictory;
  const turn = (state && state.turn) || 1;
  if (!cfg || !Array.isArray(cfg.conditions)) {
    return { status: "in_progress", result: null, progress: [], turn, error: "Нет state.sandboxVictory." };
  }
  const units = (state && state.units) || [];
  const initialUnits = (state.initialUnitsSnapshot && state.initialUnitsSnapshot.length)
    ? state.initialUnitsSnapshot
    : (state.initialUnits || []);
  const maxTurns = Math.max(1, Number(cfg.maxTurns) || 20);
  const combine = cfg.combine === "all" ? "all" : "any";
  const areas = new Map((cfg.areas || []).map((a) => [a.id, a]));
  const lines = new Map((cfg.lines || []).map((l) => [l.id, l]));

  if (!state.sandboxVictoryState || typeof state.sandboxVictoryState !== "object") {
    state.sandboxVictoryState = { lastUpdatedTurn: 0, hold: {} };
  }
  const vs = state.sandboxVictoryState;
  if (!vs.hold) vs.hold = {};
  const newTurn = vs.lastUpdatedTurn !== turn;

  const progress = [];
  for (const c of cfg.conditions) {
    const side = sbSide(c.side);
    const key = String(c.id ?? (c.side + "_" + c.type));
    const p = { id: key, side, type: c.type, met: false, failed: false };
    if (c.type === "hold_area") {
      const area = areas.get(c.areaId);
      const ctrl = area ? evaluateZoneControl(area, units) : { controller: null, status: "empty" };
      const required = Math.max(1, Number(c.holdTurns) || 1);
      const h = vs.hold[key] || { streak: 0, held: false, enemyTaken: false };
      if (newTurn) {
        if (ctrl.controller === side) h.streak += 1;
        else h.streak = 0;
        if (h.streak >= required) h.held = true;
        if (ctrl.controller === sbOther(side)) h.enemyTaken = true;
      }
      vs.hold[key] = h;
      p.controller = ctrl.controller;
      p.streak = h.streak;
      p.holdTurns = required;
      if (c.untilEnd) {
        // Оборона: район не должен быть у противника к сроку.
        p.met = turn >= maxTurns && ctrl.controller !== sbOther(side) && ctrl.controller !== "contested";
        p.failed = ctrl.controller === sbOther(side) && turn >= maxTurns;
      } else {
        p.met = h.streak >= required;
      }
    } else if (c.type === "losses") {
      const target = c.target === "own" ? side : sbOther(side);
      const frac = sbLossFraction(state, target, initialUnits);
      const thr = Number.isFinite(c.maxLossFraction) ? c.maxLossFraction : 0.4;
      p.target = target;
      p.lossFraction = Math.round(frac * 1000) / 1000;
      p.threshold = thr;
      p.met = frac + 1e-9 >= thr;
    } else if (c.type === "reach_line") {
      const line = lines.get(c.lineId);
      const own = units.filter((u) => u && sbSide(u.side) === side && isCapableUnit(u));
      let reached = 0;
      if (line && Array.isArray(line.points) && line.points.length >= 2) {
        const tol = Number.isFinite(c.toleranceM) ? c.toleranceM : 150;
        const ref = line.referencePoint ? sbSideOfLine(line.referencePoint, line) : null;
        for (const u of own) {
          const pos = unitPosition(u);
          if (!pos) continue;
          const near = sbDistToLineM(pos, line) <= tol;
          const crossed = ref !== null && ref !== 0 && sbSideOfLine(pos, line) === -ref;
          if (near || crossed) reached += 1;
        }
      }
      const frac = own.length ? reached / own.length : 0;
      const need = Number.isFinite(c.minFraction) ? c.minFraction : 0.5;
      p.reachedFraction = Math.round(frac * 1000) / 1000;
      p.minFraction = need;
      p.met = frac + 1e-9 >= need && reached > 0;
      if (Number.isFinite(c.byTurn) && turn > c.byTurn && !p.met) p.failed = true;
    }
    progress.push(p);
  }
  if (newTurn) vs.lastUpdatedTurn = turn;

  const sideMet = {};
  for (const side of ["zsu", "rf"]) {
    const own = progress.filter((p) => p.side === side);
    if (!own.length) { sideMet[side] = false; continue; }
    sideMet[side] = combine === "all" ? own.every((p) => p.met) : own.some((p) => p.met);
  }

  let result = null;
  const deadline = turn >= maxTurns;
  if (sideMet.zsu && sideMet.rf) {
    result = { winner: "draw", code: "sandbox_both_met", reasonRu: "Обе стороны выполнили свои условия победы." };
  } else if (sideMet.zsu || sideMet.rf) {
    const w = sideMet.zsu ? "zsu" : "rf";
    const ids = progress.filter((p) => p.side === w && p.met).map((p) => p.id);
    result = { winner: w, code: "sandbox_conditions_met", conditionIds: ids, reasonRu: sbLabel(state, w) + " выполнила условия победы: " + ids.join(", ") + "." };
  } else if (deadline) {
    result = { winner: "draw", code: "sandbox_deadline", reasonRu: "Срок боя (ход " + maxTurns + ") истёк, ни одна сторона не выполнила свои условия." };
  }
  if (result) {
    result.lossesPct = {
      zsu: Math.round(sbLossFraction(state, "zsu", initialUnits) * 1000) / 10,
      rf: Math.round(sbLossFraction(state, "rf", initialUnits) * 1000) / 10,
    };
  }
  return {
    status: result ? "finished" : "in_progress",
    result,
    progress,
    turn,
    maxTurns,
  };
}

function cloneJson(x) {
  return x === undefined ? undefined : JSON.parse(JSON.stringify(x));
}

function sandboxCombo(state) {
  return state?.sandboxVictory?.taskCombo || null;
}

function attackerSideOf(state) {
  const tasks = state?.sideTasks;
  if (!tasks) return null;
  const attackers = ["zsu", "rf"].filter((s) => tasks[s]?.type === "attack");
  return attackers.length === 1 ? attackers[0] : null;
}

function attackerFinalResult(state, result) {
  if (!result) return null;
  const winner = result.winner ?? null;
  const code = result.code ?? null;
  let reasonRu = "Бой завершён.";
  if (code === "sandbox_objective_held") reasonRu = sbLabel(state, winner) + " овладел районом обороны противника.";
  else if (code === "sandbox_defender_combat_power_lost") reasonRu = "Оборона противника потеряла боеспособность.";
  else if (code === "sandbox_attacker_combat_power_lost") reasonRu = "Наступающая сторона потеряла боеспособность.";
  else if (code === "sandbox_attack_culminated") reasonRu = "Срок боя истёк: противник удержал район обороны.";
  return { winner, code, reasonRu };
}

function stripExactEnemyStrongpoints(view, side) {
  const enemy = side === "zsu" ? "rf" : "zsu";
  for (const holder of [view, view.setup, view.sandboxSetup, view.scenario?.setup]) {
    if (holder && holder.logisticsBySide && typeof holder.logisticsBySide === "object") {
      for (const owner of Object.keys(holder.logisticsBySide)) {
        if (owner !== side) delete holder.logisticsBySide[owner];
      }
    }
  }
  const attacker = attackerSideOf(view);
  const combo = sandboxCombo(view);
  if (!(attacker === side && combo === "attack_defense")) return view;
  const coarse = cloneJson(view.sandboxVictory?.attackerObjectivesBySide?.[side] || view.sideTasks?.[side]?.objectives || []);
  const primary = coarse[0] || null;
  if (view.strongpointsBySide) delete view.strongpointsBySide[enemy];
  if (view.sandboxVictory) {
    if (view.sandboxVictory.strongpointsBySide) delete view.sandboxVictory.strongpointsBySide[enemy];
    delete view.sandboxVictory.engineStrongpointsBySide;
    if (view.sandboxVictory.defensiveAreas && primary) view.sandboxVictory.defensiveAreas[enemy] = cloneJson(primary);
  }
  if (view.sideTasks?.[enemy]) {
    delete view.sideTasks[enemy].strongpoints;
    if (primary) view.sideTasks[enemy].area = cloneJson(primary);
  }
  if (view.objectivesBySide && primary) view.objectivesBySide[enemy] = cloneJson(primary);
  if (view.sandboxVictory?.objectivesBySide && primary) view.sandboxVictory.objectivesBySide[enemy] = cloneJson(primary);
  if (view.sandboxVictory?.strongpointsBySide) delete view.sandboxVictory.strongpointsBySide[side];
  if (Array.isArray(view.doctrineConfig?.objectiveZones) && primary) {
    view.doctrineConfig.objectiveZones = view.doctrineConfig.objectiveZones.map((z) => (
      z && z.id === "def_area_" + enemy ? cloneJson(primary) : z
    ));
  }
  if (view.defensiveAreas && primary) view.defensiveAreas[enemy] = cloneJson(primary);
  if (view.scenario && typeof view.scenario === "object") {
    const ms = view.scenario;
    const ao = (ms.attackerObjectivesBySide?.[side] || coarse)[0];
    view.scenario = {
      sideTasks: Object.fromEntries(Object.entries(ms.sideTasks || {}).map(([s, t]) => [s, { type: t?.type }])),
      attackerObjectivesBySide: ao ? { [side]: [{
        id: ao.id,
        number: ao.number,
        labelRu: "AO",
        labelUk: "AO",
        polygon: cloneJson(ao.polygon.map((p) => ({ lat: p.lat, lon: p.lon, ...(p.mgrs !== undefined ? { mgrs: p.mgrs } : {}) }))),
        centre: cloneJson({ lat: ao.centre.lat, lon: ao.centre.lon, ...(ao.centre.mgrs !== undefined ? { mgrs: ao.centre.mgrs } : {}) }),
        radiusM: ao.radiusM,
      }] } : {},
    };
  }
  // Линии зон обороны не передаются наступающему в оставшихся общих областях.
  const removeEnemyLines = (node, seen = new Set()) => {
    if (!node || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    if (node === view.sideTasks?.[side] || node === view.objectivesBySide?.[side]
        || node === view.sandboxVictory?.objectivesBySide?.[side]
        || node === view.deployment?.sides?.[side]) return;
    if (!Array.isArray(node)) {
      for (const k of ["frontLine", "rearLine", "rearBearingDeg"]) delete node[k];
    }
    for (const v of Object.values(node)) removeEnemyLines(v, seen);
  };
  removeEnemyLines({
    sideTasks: { [enemy]: view.sideTasks?.[enemy] },
    objectives: view.objectives,
    objectivesBySide: view.objectivesBySide ? { [enemy]: view.objectivesBySide[enemy] } : null,
    defensiveAreas: view.defensiveAreas,
    sandboxVictory: view.sandboxVictory ? {
      objectivesBySide: { [enemy]: view.sandboxVictory.objectivesBySide?.[enemy] },
      defensiveAreas: view.sandboxVictory.defensiveAreas,
    } : null,
    doctrineConfig: view.doctrineConfig?.objectiveZones,
  });
  if (Array.isArray(view.units)) view.units = view.units.filter((u) => u && u.side === side);
  if (Array.isArray(view.casevac?.units)) view.casevac.units = view.casevac.units.filter((u) => u && u.side === side);
  if (Array.isArray(view.fireSupport?.batteries)) view.fireSupport.batteries = view.fireSupport.batteries.filter((b) => b && b.side === side);
  if (Array.isArray(view.sandboxBatteries)) view.sandboxBatteries = view.sandboxBatteries.filter((b) => b && b.side === side);
  if (Array.isArray(view.initialUnits)) view.initialUnits = view.initialUnits.filter((u) => u && u.side === side);
  if (Array.isArray(view.initialUnitsSnapshot)) view.initialUnitsSnapshot = view.initialUnitsSnapshot.filter((u) => u && u.side === side);
  if (view.deployment?.sides) delete view.deployment.sides[enemy];
  // Во внутреннем состоянии победы хранятся записи по каждому опорному пункту:
  // наступающему они не передаются.
  delete view.sandboxVictoryState;
  if (view.sandboxVictoryResult) {
    const vr = view.sandboxVictoryResult;
    const finished = vr.status === "finished";
    view.sandboxVictoryResult = {
      status: vr.status,
      winnerSide: finished ? (vr.winnerSide ?? null) : null,
      result: finished ? (vr.result ?? null) : null,
      reasonRu: finished ? (vr.winnerSide ? sbLabel(view, vr.winnerSide) + ": победа." : "Бой завершён.") : null,
      turn: vr.turn,
    };
  }
  return view;
}

/**
 * Статус победы для одной стороны.
 * Наступающий не получает точную геометрию, unitIds, КСП и эшелон обороны.
 */
export function getVictoryStatusForSide(state, side) {
  const ev = evaluateSandboxVictory(state);
  const attacker = attackerSideOf(state);
  const combo = sandboxCombo(state);
  const out = {
    status: ev.status,
    result: ev.result ? {
      winner: ev.result.winner ?? null,
      code: ev.result.code ?? null,
      reasonRu: ev.result.reasonRu ?? null,
    } : null,
    turn: ev.turn,
    maxTurns: ev.maxTurns,
    rules: ev.rules,
    taskCombo: ev.taskCombo,
  };
  if (attacker === side && combo === "attack_defense") {
    // Наступающий видит только общий итог боя, когда бой решён.
    // Промежуточный ход захвата, соприкосновение и отдельные опорные пункты не передаются.
    return {
      status: ev.status,
      result: attackerFinalResult(state, ev.status === "finished" ? ev.result : null),
    };
  }
  if (combo === "defense_defense" || (attacker && attacker !== side)) {
    out.strongpoints = (ev.strongpoints || [])
      .filter((s) => s.ownerSide === side)
      .map((s) => ({
        id: s.id,
        kind: s.kind,
        captured: s.captured,
        contested: s.contested,
        heldBy: s.heldBy,
        streak: s.streak,
        contact: s.contact,
      }));
  }
  return out;
}

/**
 * Представление сохранения для одной стороны.
 * Полное сохранение остаётся внутренним для движка. Это представление убирает
 * точные опорные пункты противника, если смотрящий — наступающий.
 */
export function getSideSaveView(state, side) {
  const view = cloneJson(state);
  return stripExactEnemyStrongpoints(view, side);
}

export const exportSideView = getSideSaveView;
