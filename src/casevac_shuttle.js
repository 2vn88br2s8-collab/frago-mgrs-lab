// src/casevac_shuttle.js — MEDMODEL: физическая челночная механика CASEVAC.
//
// Кнопка CASEVAC в карточке раненого — это НЕ мгновенная эвакуация, а заявка на
// подъезд реальной медицинской эвакуационной машины старшего начальника.
// Машина физически едет от стабпункта к точке погрузки, грузит раненых с учётом
// вместимости (лежачие severe/moderate и сидячие light), везёт их на стабпункт и
// выгружает; только после выгрузки на стабпункте раненый считается эвакуированным
// и стабилизированным на стабпункте. До этого момента «золотой час» (ЗЧ) тикает.
//
// Чистый ES-модуль без DOM; состояние — обычный JSON (без функций и ссылок).
// Все случайные исходы — только через детерминированный ГПСЧ (DeterministicRng
// из ./rng.js), поток отделяется через fork по ходу, машине и зоне огня, поэтому
// результат не зависит от порядка обработки и от посторонних обращений к ГПСЧ.
// Скорость по грунту и погоде — через sampleSoil / resolveGroundState из
// ./maneuver_modes.js (опирается на ./theater_soil_map.js); координаты — MGRS/UTM
// через ./mgrs.js либо локальные метры { x, y }.
//
// Инварианты:
//  - заявка requestCasevac не стабилизирует и не эвакуирует бойца;
//  - доставка на стабпункт не лечит: раненый остаётся раненым и выведенным из строя
//    (combatCapable = false, статус не «здоров»), но выходит из риска гибели по ЗЧ;
//  - вместимость машины соблюдается строго, остаток остаётся в очереди и
//    забирается следующим автоматическим рейсом.

import { createRng } from "./rng.js";
import { readFileSync } from "node:fs";
import { toUtm, utmToLatLon, utmToMgrs, latitudeBand, latLonToUtm, resolveHemisphere } from "./mgrs.js";
import { sampleSoil, resolveGroundState } from "./maneuver_modes.js";
import { advanceTo, casevac as timelineCasevac, worstSeverity } from "./tccc_timeline.js";

export const SHUTTLE_STAGES = Object.freeze([
  "idle_at_stab", "en_route_to_pickup", "loading", "en_route_to_stab", "unloading", "immobilized", "destroyed",
]);

export const CASEVAC_SHUTTLE_DEFAULTS = Object.freeze({
  turnMinutes: 5,
  litterCapacity: 2,
  ambulatoryCapacity: 4,
  maxSpeedKmh: Object.freeze({ wheeled: 50, tracked: 45 }),
  maxHp: 100,
  immobilizedHpFraction: 0.3,
  loadBaseMin: 1,
  loadLitterMin: 2,
  loadAmbulatoryMin: 0.75,
  unloadBaseMin: 1,
  unloadLitterMin: 1.5,
  unloadAmbulatoryMin: 0.5,
  stabCapacity: 24,
  suppressionSpeedFactor: 0.5,
  suppressionMin: 5,
  goldenHourMin: 60,
});

const SEV_ORDER = { none: 0, light: 1, moderate: 2, severe: 3 };
const SEV_RU = { light: "лёгкое", moderate: "среднее", severe: "тяжёлое", none: "нет" };
const STAGE_RU = {
  idle_at_stab: "ожидание на стабпункте",
  en_route_to_pickup: "движение к точке погрузки",
  loading: "погрузка",
  en_route_to_stab: "движение на стабпункт",
  unloading: "выгрузка на стабпункте",
  immobilized: "обездвижена",
  destroyed: "уничтожена",
};
const EPS = 1e-9;
const STATE_VERSION = 1;
// Параметры эвакуации из данных (data/medical_gear.json → casevac).
const MED_CASEVAC = JSON.parse(readFileSync(new URL("../data/medical_gear.json", import.meta.url), "utf8")).casevac ?? {};
export const CASEVAC_NEUTRAL_SOIL = Object.freeze(JSON.parse(JSON.stringify(MED_CASEVAC.neutralSoil ?? null)));
export const CASEVAC_FIRE_PARAMS = Object.freeze({ ...(MED_CASEVAC.fire ?? {}) });
export const CASEVAC_REAR_FALLBACK = Object.freeze({ ...(MED_CASEVAC.rearFallback ?? {}) });

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const num = (v, d) => (typeof v === "number" && Number.isFinite(v) ? v : d);

function isRng(rng) {
  return Boolean(rng) && typeof rng.next === "function" && typeof rng.chance === "function";
}

// ------------------------------------------------------------------ позиции

function isLocalXY(p) {
  return p && typeof p === "object" && typeof p.x === "number" && typeof p.y === "number"
    && typeof p.lat !== "number" && typeof p.mgrs !== "string" && typeof p.eastingM !== "number" && !p.utm;
}

export class CasevacHemisphereError extends Error {
  constructor(point) {
    let label = String(point);
    if (point && typeof point === "object") {
      label = "зона " + String(point.zone ?? "?") + ", E " + String(point.eastingM ?? point.easting ?? "?")
        + ", N " + String(point.northingM ?? point.northing ?? "?");
    }
    super("Не удалось определить полушарие для координат (" + label + "): укажите N или S, широту, MGRS или геопривязку района операции");
    this.name = "CasevacHemisphereError";
    this.code = "CASEVAC_HEMISPHERE_UNKNOWN";
  }
}

const isHemi = (h) => h === "N" || h === "S";
const hemiFin = (v) => typeof v === "number" && Number.isFinite(v);

/** Сведения о полушарии, содержащиеся в самой точке. Допустимы только явные "N" и "S". */
function directHemisphereInfo(o) {
  if (isHemi(o)) return { hemisphere: o };
  if (typeof o === "string") return /^\d{1,2}[C-HJ-NP-X]/i.test(o.replace(/\s+/g, "")) ? { mgrs: o } : null;
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  if (isHemi(o.hemisphere)) return { hemisphere: o.hemisphere };
  if (hemiFin(o.lat)) return { lat: o.lat };
  if (hemiFin(o.latitude)) return { latitude: o.latitude };
  if (typeof o.band === "string" && /^[C-HJ-NP-X]$/i.test(o.band)) return { band: o.band };
  if (typeof o.mgrs === "string") {
    const m = directHemisphereInfo(o.mgrs);
    if (m) return m;
  }
  if (hemiFin(o.centerLat)) return { centerLat: o.centerLat };
  if (isHemi(o.utmHemisphere)) return { utmHemisphere: o.utmHemisphere };
  return null;
}

function contextHemisphereInfo(c, depth = 0, seen = new Set()) {
  if (c === null || c === undefined || depth > 6) return null;
  if (typeof c === "function") return contextHemisphereInfo(c(), depth + 1, seen);
  const direct = directHemisphereInfo(c);
  if (direct) return direct;
  if (typeof c !== "object" || seen.has(c)) return null;
  seen.add(c);
  if (Array.isArray(c)) {
    for (const x of c) {
      const h = contextHemisphereInfo(x, depth + 1, seen);
      if (h) return h;
    }
    return null;
  }
  for (const k of ["utm", "pose", "aoGridFrame", "georef", "aoGeoref", "localOrigin", "aoOrigin", "mapOrigin", "origin",
    "georeference", "position", "pos", "center", "location", "ao", "scene", "terrain", "terrainRequest"]) {
    if (c[k] && typeof c[k] === "object") {
      const h = contextHemisphereInfo(c[k], depth + 1, seen);
      if (h) return h;
    }
  }
  for (const b of [c.bbox, c.bounds, c]) {
    if (!b || typeof b !== "object") continue;
    const south = hemiFin(b.latMin) ? b.latMin : hemiFin(b.minLat) ? b.minLat : hemiFin(b.south) ? b.south : null;
    const north = hemiFin(b.latMax) ? b.latMax : hemiFin(b.maxLat) ? b.maxLat : hemiFin(b.north) ? b.north : null;
    if (south !== null || north !== null) return { lat: south !== null && north !== null ? (south + north) / 2 : (south ?? north) };
  }
  return null;
}

/** Полушарие: сама точка → владелец → сетка или геопривязка AO. Без сведений — ошибка. */
export function resolveCasevacHemisphere(point, context = null) {
  const sources = [point, context?.outer, context?.mgrs, context?.unit, context?.ao];
  for (const src of sources) {
    const info = contextHemisphereInfo(src);
    if (info) {
      const h = resolveHemisphere(info);
      if (isHemi(h)) return h;
    }
  }
  try {
    const h = resolveHemisphere(null); // активная сетка боя, если задана
    if (isHemi(h)) return h;
  } catch { /* ниже — ошибка на русском */ }
  throw new CasevacHemisphereError(point);
}

function withShuttleHemisphere(p, context, depth = 0) {
  if (!p || typeof p !== "object" || depth > 10) return p;
  const outerContext = () => ({ ...(context ?? {}), outer: [...(context?.outer ?? []), () => directHemisphereInfo(p)] });
  const u = p.utm;
  if (u && typeof u === "object") {
    const inner = withShuttleHemisphere(u, outerContext(), depth + 1);
    return inner === u ? p : { ...p, utm: inner };
  }
  if (p.pose && typeof p.pose === "object") {
    const inner = withShuttleHemisphere(p.pose, outerContext(), depth + 1);
    return inner === p.pose ? p : { ...p, pose: inner };
  }
  if (typeof p.eastingM === "number" && typeof p.northingM === "number" && p.zone !== undefined) {
    if (isHemi(p.hemisphere)) return p;
    return { ...p, hemisphere: resolveCasevacHemisphere(p, context) };
  }
  return p;
}

/** Геопривязка района операции из состояния боя или среды: для определения полушария. */
export function hemisphereAoContext(state) {
  if (!state || typeof state !== "object") return null;
  return {
    hemisphere: isHemi(state.hemisphere) ? state.hemisphere : null,
    aoGridFrame: state.aoGridFrame,
    georef: state.georef ?? state.aoGeoref,
    localOrigin: state.localOrigin ?? state.aoOrigin ?? state.mapOrigin ?? state.origin,
    georeference: state.georeference,
    ao: state.ao,
    scene: state.scene,
    terrain: state.terrain && typeof state.terrain === "object" ? state.terrain : null,
    terrainRequest: state.terrainRequest,
    bbox: state.bbox,
    bounds: state.bounds ?? state.aoBounds,
  };
}

/** Нормализованная позиция: локальные метры { x, y } либо UTM (MGRS / lat,lon / UTM).
 * context: { unit, ao } — владелец точки и сетка/геопривязка района операции. */
export function normalizeShuttlePosition(pos, mgrs = null, context = null) {
  let p = pos;
  if ((p === undefined || p === null) && typeof mgrs === "string") p = mgrs;
  if (p === undefined || p === null) return null;
  if (isLocalXY(p)) return { frame: "local", x: p.x, y: p.y };
  if (typeof p === "object" && p.frame === "local") return { frame: "local", x: p.x, y: p.y };
  const ctx = typeof mgrs === "string" ? { ...(context ?? {}), mgrs } : context;
  const u = toUtm(withShuttleHemisphere(p, ctx));
  return { frame: "utm", zone: u.zone, hemisphere: isHemi(u.hemisphere) ? u.hemisphere : resolveCasevacHemisphere(u, context), eastingM: u.eastingM, northingM: u.northingM };
}

function xy(n) {
  return n.frame === "local" ? { x: n.x, y: n.y } : { x: n.eastingM, y: n.northingM };
}

function distanceBetween(a, b) {
  if (!a || !b) return Infinity;
  if (a.frame !== b.frame) throw new TypeError("CASEVAC: несовместимые системы координат (локальные метры и MGRS/UTM)");
  const A = xy(a), B = xy(b);
  return Math.hypot(B.x - A.x, B.y - A.y);
}

/** Точка на отрезке a->b на расстоянии d от a (d <= |ab|). */
function pointAlong(a, b, d) {
  const A = xy(a), B = xy(b);
  const len = Math.hypot(B.x - A.x, B.y - A.y);
  const t = len <= EPS ? 1 : clamp(d / len, 0, 1);
  const x = A.x + (B.x - A.x) * t;
  const y = A.y + (B.y - A.y) * t;
  if (a.frame === "local") return { frame: "local", x, y };
  return { frame: "utm", zone: a.zone, hemisphere: a.hemisphere, eastingM: x, northingM: y };
}

// ------------------------------------------------------------------ геопривязка района операции

const isFin = (v) => typeof v === "number" && Number.isFinite(v);

function utmFromAny(o, contexts = []) {
  if (!o || typeof o !== "object") return null;
  try {
    if (isFin(o.lat) && isFin(o.lon)) {
      const u = latLonToUtm(o.lat, o.lon);
      return { zone: u.zone, hemisphere: isHemi(u.hemisphere) ? u.hemisphere : resolveCasevacHemisphere(u, { unit: o, ao: contexts }), eastingM: u.eastingM, northingM: u.northingM };
    }
    if (typeof o.mgrs === "string") {
      const u = toUtm(o.mgrs);
      return { zone: u.zone, hemisphere: isHemi(u.hemisphere) ? u.hemisphere : resolveCasevacHemisphere(u, { unit: o, ao: contexts }), eastingM: u.eastingM, northingM: u.northingM };
    }
    const src = o.utm && typeof o.utm === "object" ? o.utm : o;
    const e = isFin(src.eastingM) ? src.eastingM : src.easting;
    const n = isFin(src.northingM) ? src.northingM : src.northing;
    if (isFin(e) && isFin(n) && Number.isInteger(Number(src.zone)) && src.zone !== null && src.zone !== undefined) {
      return { zone: Number(src.zone), hemisphere: isHemi(src.hemisphere) ? src.hemisphere : resolveCasevacHemisphere(src, { outer: src !== o ? [() => directHemisphereInfo(o)] : [], ao: contexts }), eastingM: e, northingM: n };
    }
  } catch (e) {
    if (e instanceof CasevacHemisphereError) throw e;
    /* нет геопривязки */
  }
  return null;
}

/**
 * Геопривязка локальных метров { x, y } района операции: где находится локальная точка (0, 0)
 * и как направлены оси. Источники (первый найденный): terrain.georef / aoGeoref / localOrigin /
 * aoOrigin / mapOrigin / origin, terrain.scene.*, terrain.bbox (юго-западный угол bbox = (0, 0)).
 * Формат: { origin: <lat/lon | MGRS | UTM с зоной>, originLocal?: { x, y }, xAxisBearingDeg?, ySign? }.
 * Зона UTM и полушарие берутся из самой привязки — любая зона, любое полушарие.
 * Без привязки возвращает null (никакой привязки к месту по умолчанию).
 */
export function resolveAoGeoreference(terrain) {
  if (!terrain || typeof terrain !== "object") return null;
  const cands = [];
  for (const src of [terrain, terrain.scene, terrain.ao, terrain.georeference]) {
    if (!src || typeof src !== "object") continue;
    for (const k of ["georef", "aoGeoref", "localOrigin", "aoOrigin", "mapOrigin", "origin"]) {
      if (src[k] && typeof src[k] === "object") cands.push(src[k]);
    }
  }
  for (const c of cands) {
    const hemiAo = () => [...(c.origin && typeof c.origin === "object" ? [directHemisphereInfo(c)] : []), cands.filter((x) => x !== c), hemisphereAoContext(terrain)];
    const o = utmFromAny(c.origin && typeof c.origin === "object" ? c.origin : c, [hemiAo]) ?? (typeof c.mgrs === "string" ? utmFromAny(c, [hemiAo]) : null);
    if (!o) continue;
    const ol = c.originLocal && typeof c.originLocal === "object" ? c.originLocal : null;
    const bearing = isFin(c.xAxisBearingDeg) ? c.xAxisBearingDeg : 90;
    const ySign = c.ySign === -1 || c.yAxis === "south" ? -1 : 1;
    return { ...o, originLocalX: ol && isFin(ol.x) ? ol.x : 0, originLocalY: ol && isFin(ol.y) ? ol.y : 0, xAxisBearingDeg: bearing, ySign };
  }
  for (const src of [terrain, terrain.scene, terrain.terrainRequest]) {
    const b = src && typeof src === "object" ? src.bbox ?? src.bounds : null;
    if (!b || typeof b !== "object") continue;
    const latMin = isFin(b.latMin) ? b.latMin : isFin(b.minLat) ? b.minLat : isFin(b.south) ? b.south : null;
    const lonMin = isFin(b.lonMin) ? b.lonMin : isFin(b.minLon) ? b.minLon : isFin(b.west) ? b.west : null;
    if (latMin === null || lonMin === null) continue;
    const o = utmFromAny({ lat: latMin, lon: lonMin });
    if (o) return { ...o, originLocalX: 0, originLocalY: 0, xAxisBearingDeg: 90, ySign: 1 };
  }
  return null;
}

/** Локальные метры { x, y } → UTM по геопривязке района операции. */
export function localToAoUtm(local, georef) {
  if (!local || !georef) return null;
  const dx = local.x - georef.originLocalX;
  const dy = (local.y - georef.originLocalY) * georef.ySign;
  const a = (georef.xAxisBearingDeg * Math.PI) / 180;
  // ось x: направление bearing a; ось y: повёрнута на 90° против часовой (при a = 90° — на север)
  const east = dx * Math.sin(a) - dy * Math.cos(a);
  const north = dx * Math.cos(a) + dy * Math.sin(a);
  return { frame: "utm", zone: georef.zone, hemisphere: georef.hemisphere, eastingM: georef.eastingM + east, northingM: georef.northingM + north };
}

function describeNorm(n) {
  if (!n) return null;
  if (n.frame === "local") return { x: r2(n.x), y: r2(n.y) };
  const ll = utmToLatLon(n.zone, n.hemisphere, n.eastingM, n.northingM);
  const band = latitudeBand(ll.lat);
  return {
    lat: ll.lat,
    lon: ll.lon,
    mgrs: utmToMgrs({ zone: n.zone, hemisphere: n.hemisphere, eastingM: n.eastingM, northingM: n.northingM, band }, 1),
    utm: { zone: n.zone, hemisphere: n.hemisphere, eastingM: r2(n.eastingM), northingM: r2(n.northingM) },
  };
}

function mgrsOf(n) {
  const d = describeNorm(n);
  return d && d.mgrs ? d.mgrs : null;
}

function posLabel(n) {
  if (!n) return "—";
  if (n.frame === "local") return "x=" + Math.round(n.x) + " м, y=" + Math.round(n.y) + " м";
  return mgrsOf(n);
}

/** Минимальное расстояние от точки p до отрезка ab. */
function distPointToSegment(p, a, b) {
  const P = xy(p), A = xy(a), B = xy(b);
  const vx = B.x - A.x, vy = B.y - A.y;
  const len2 = vx * vx + vy * vy;
  let t = len2 <= EPS ? 0 : ((P.x - A.x) * vx + (P.y - A.y) * vy) / len2;
  t = clamp(t, 0, 1);
  return Math.hypot(P.x - (A.x + t * vx), P.y - (A.y + t * vy));
}

// ------------------------------------------------------------------ доступ к бойцам

function unitSoldiers(unit) {
  if (!unit || typeof unit !== "object") return [];
  for (const key of ["soldiers", "roster", "personnel"]) {
    if (Array.isArray(unit[key])) return unit[key].filter((s) => s && typeof s === "object");
  }
  return [];
}

function findUnit(state, unitId) {
  return (state.units || []).find((u) => u && (u.id === unitId || u.unitId === unitId)) ?? null;
}

function findSoldier(state, unitId, soldierId) {
  const u = findUnit(state, unitId);
  if (!u) return null;
  return unitSoldiers(u).find((s) => s.id === soldierId) ?? null;
}

function med(s) {
  if (!s) return null;
  if (s.statuses && typeof s.statuses === "object") return s.statuses;
  if (s.medical && typeof s.medical === "object") return s.medical;
  return null;
}

function normSev(v) {
  if (v === undefined || v === null) return null;
  const k = String(v).toLowerCase();
  if (SEV_ORDER[k] !== undefined) return k;
  if (k === "лёгкое" || k === "легкое" || k === "minor") return "light";
  if (k === "среднее" || k === "medium") return "moderate";
  if (k === "тяжёлое" || k === "тяжелое" || k === "critical" || k === "heavy") return "severe";
  return null;
}

function soldierSeverity(s) {
  if (!s) return "moderate";
  let worst = 0;
  const c = s.tccc && s.tccc.casualty;
  if (c && Array.isArray(c.wounds) && c.wounds.length) worst = SEV_ORDER[worstSeverity({ wounds: c.wounds })] ?? 0;
  const m = med(s);
  const wounds = (m && Array.isArray(m.wounds) ? m.wounds : Array.isArray(s.wounds) ? s.wounds : []);
  for (const w of wounds) worst = Math.max(worst, SEV_ORDER[normSev(w?.severity ?? w?.woundLevel)] ?? 0);
  for (const d of [m?.woundLevel, s.woundLevel, s.severity, s.woundSeverity]) {
    const n = normSev(d);
    if (n) worst = Math.max(worst, SEV_ORDER[n]);
  }
  return worst === 0 ? "moderate" : ["none", "light", "moderate", "severe"][worst];
}

function soldierGoldenHour(s) {
  if (!s) return 0;
  const c = s.tccc && s.tccc.casualty;
  if (c && typeof c.minute === "number") return c.minute;
  const m = med(s);
  return num(s.goldenHourElapsedMin, num(m?.goldenHourElapsedMin, 0));
}

function soldierDead(s) {
  if (!s) return false;
  const m = med(s);
  if (s.tccc && s.tccc.casualty && s.tccc.casualty.alive === false) return true;
  if (m && (m.casualtyStatus === "dead" || m.consciousness === "dead")) return true;
  if (s.alive === false && !s.evacuated) return true;
  return false;
}

function soldierEvacuated(s) {
  return Boolean(s && (s.evacuated === true || (s.tccc && s.tccc.casualty && s.tccc.casualty.evacuated)));
}

function soldierLabel(s, id) {
  if (!s) return String(id);
  const base = s.shortName || s.fullName || s.name || s.id || id;
  return s.callsign ? base + " «" + s.callsign + "»" : base;
}

function isLitter(sev) { return sev !== "light"; }

// ------------------------------------------------------------------ создание объектов

/** Стабпункт на карте (MGRS / UTM / lat,lon / локальные метры { x, y }). */
export function createStabilizationPoint({ id, side = null, name = null, pos = null, mgrs = null, capacity = CASEVAC_SHUTTLE_DEFAULTS.stabCapacity, hemisphereContext = null } = {}) {
  if (id === undefined || id === null) throw new TypeError("createStabilizationPoint: id required");
  const n = normalizeShuttlePosition(pos, mgrs, hemisphereContext);
  if (!n) throw new TypeError("createStabilizationPoint: pos or mgrs required");
  const d = describeNorm(n);
  return {
    id,
    kind: "stabilization_point",
    side,
    name: name ?? ("Стабпункт " + id),
    pos: d,
    mgrs: typeof mgrs === "string" ? mgrs : (d.mgrs ?? null),
    frame: n.frame,
    capacity: Math.max(0, Math.floor(num(capacity, CASEVAC_SHUTTLE_DEFAULTS.stabCapacity))),
    admitted: [],
    admittedCount: 0,
  };
}

/** Медицинская эвакуационная машина — реальный мобильный юнит. */
export function createMedevacVehicle({
  id, side = null, name = null, model = null, pos = null, mgrs = null, homeStabPointId = null,
  litterCapacity = CASEVAC_SHUTTLE_DEFAULTS.litterCapacity,
  ambulatoryCapacity = CASEVAC_SHUTTLE_DEFAULTS.ambulatoryCapacity,
  mobilityClass = "wheeled", maxSpeedKmh = null, armorLevel = 0,
} = {}) {
  if (id === undefined || id === null) throw new TypeError("createMedevacVehicle: id required");
  const mc = String(mobilityClass).toLowerCase() === "tracked" ? "tracked" : "wheeled";
  const n = normalizeShuttlePosition(pos, mgrs);
  const d = describeNorm(n);
  const maxHp = CASEVAC_SHUTTLE_DEFAULTS.maxHp;
  return {
    id,
    kind: "medevac_vehicle",
    side,
    name: name ?? ("Медэвак " + id),
    model: model ?? (mc === "tracked" ? "МТ-ЛБ санитарный" : "санитарный автомобиль"),
    pos: d,
    mgrs: typeof mgrs === "string" ? mgrs : (d ? d.mgrs ?? null : null),
    frame: n ? n.frame : null,
    homeStabPointId,
    targetStabPointId: null,
    litterCapacity: Math.max(0, Math.floor(num(litterCapacity, CASEVAC_SHUTTLE_DEFAULTS.litterCapacity))),
    ambulatoryCapacity: Math.max(0, Math.floor(num(ambulatoryCapacity, CASEVAC_SHUTTLE_DEFAULTS.ambulatoryCapacity))),
    mobilityClass: mc,
    maxSpeedKmh: num(maxSpeedKmh, CASEVAC_SHUTTLE_DEFAULTS.maxSpeedKmh[mc]),
    armorLevel: Math.max(0, num(armorLevel, 0)),
    maxHp,
    hp: maxHp,
    damaged: false,
    underFire: false,
    suppressed: false,
    suppressionRemainingMin: 0,
    stage: "idle_at_stab",
    stageBeforeStop: null,
    assignment: null,
    route: null,
    onboard: [],
    loadingPlan: [],
    stageRemainingMin: 0,
    stageTotalMin: 0,
    sorties: 0,
    completedSorties: 0,
    distanceTravelledM: 0,
    lastSpeedKmh: null,
    lastSpeedFactor: null,
  };
}

/** Чистое сериализуемое состояние челночной эвакуации. */
export function createCasevacShuttleState({ stabPoints = [], vehicles = [], units = [], turnNumber = 0 } = {}) {
  const state = {
    version: STATE_VERSION,
    kind: "casevac_shuttle_state",
    turnNumber,
    elapsedMin: 0,
    nextRequestSeq: 1,
    nextEventSeq: 1,
    stabPoints: clone(stabPoints),
    vehicles: clone(vehicles),
    units: units,
    queue: [],
    inProgress: [],
    delivered: [],
    lost: [],
    events: [],
  };
  // Машины без позиции ставятся на свой стабпункт.
  for (const v of state.vehicles) {
    if (!v.pos && v.homeStabPointId) {
      const sp = state.stabPoints.find((p) => p.id === v.homeStabPointId);
      if (sp) { v.pos = clone(sp.pos); v.mgrs = sp.mgrs ?? null; v.frame = sp.frame; }
    }
  }
  return state;
}

// ------------------------------------------------------------------ журнал

function logEvent(state, bucket, ev, text) {
  const e = { seq: state.nextEventSeq++, turnNumber: state.turnNumber, ...ev, text };
  state.events.push(e);
  if (bucket) bucket.push(e);
  return e;
}

// ------------------------------------------------------------------ очередь заявок

function refreshEntryFromSoldier(state, entry) {
  const s = findSoldier(state, entry.unitId, entry.soldierId);
  if (!s) return s;
  entry.severity = soldierSeverity(s);
  entry.goldenHourElapsedMin = soldierGoldenHour(s);
  entry.label = soldierLabel(s, entry.soldierId);
  return s;
}

function activeSoldierIds(state) {
  const ids = new Set();
  for (const q of state.queue) for (const c of q.casualties) ids.add(q.unitId + "/" + c.soldierId);
  for (const q of state.inProgress) for (const c of q.casualties) ids.add(q.unitId + "/" + c.soldierId);
  for (const v of state.vehicles) for (const c of v.onboard) ids.add(c.unitId + "/" + c.soldierId);
  return ids;
}

/**
 * requestCasevac(state, { unitId, soldierIds, pickupPos, priority, requestedTurn })
 * Ставит раненого или группу раненых в очередь заявок. НЕ стабилизирует и НЕ эвакуирует.
 */
export function requestCasevac(state, { unitId, soldierIds, pickupPos = null, priority = 0, requestedTurn = null, side = null } = {}) {
  if (!state || typeof state !== "object") throw new TypeError("requestCasevac: state required");
  const ids = Array.isArray(soldierIds) ? soldierIds : (soldierIds !== undefined && soldierIds !== null ? [soldierIds] : []);
  const turn = requestedTurn ?? state.turnNumber ?? 0;
  const logEntries = [];
  const events = [];
  const rejected = [];
  const unit = findUnit(state, unitId);
  const hemiContext = { unit, ao: () => [hemisphereAoContext(state), (state.stabPoints || []).filter((sp) => sp && (!sp.side || sp.side === (side ?? unit?.side))).map((sp) => sp.pos)] };
  let pickup = pickupPos !== null && pickupPos !== undefined ? normalizeShuttlePosition(pickupPos, null, hemiContext) : null;
  if (!pickup && unit) {
    try { pickup = normalizeShuttlePosition(unit.pos ?? unit.position ?? unit.mgrs ?? null, null, hemiContext); } catch (e) {
      if (e instanceof CasevacHemisphereError) throw e;
      pickup = null;
    }
  }
  const reqSide = side ?? unit?.side ?? null;
  const busy = activeSoldierIds(state);
  const deliveredIds = new Set(state.delivered.map((d) => d.unitId + "/" + d.soldierId));
  const casualties = [];
  for (const sid of ids) {
    const key = unitId + "/" + sid;
    const s = findSoldier(state, unitId, sid);
    if (busy.has(key)) { rejected.push({ soldierId: sid, reason: "already_requested" }); continue; }
    if (deliveredIds.has(key) || soldierEvacuated(s)) { rejected.push({ soldierId: sid, reason: "already_evacuated" }); continue; }
    if (soldierDead(s)) { rejected.push({ soldierId: sid, reason: "soldier_dead" }); continue; }
    // Боец уже в цепочке эвакуации из машин (src/vehicle_casevac.js): не перехватывать.
    if (s && s.casevacShuttle && s.casevacShuttle.source === "vehicle_casevac" && s.casevacShuttle.managed === true) {
      rejected.push({ soldierId: sid, reason: "already_in_vehicle_casevac",
        reasonRu: soldierLabel(s, sid) + ": уже в цепочке эвакуации из машин, отдельная заявка CASEVAC не принимается." });
      continue;
    }
    const entry = {
      soldierId: sid,
      unitId,
      label: soldierLabel(s, sid),
      severity: soldierSeverity(s),
      goldenHourElapsedMin: soldierGoldenHour(s),
      status: "queued",
      requestedTurn: turn,
    };
    casualties.push(entry);
    // Пометка заявки на бойце — без стабилизации и без эвакуации.
    if (s) {
      s.casevacRequested = true;
      s.casevacShuttle = { status: "queued", requestedTurn: turn };
    }
  }
  if (!casualties.length) {
    return { ok: false, reason: ids.length ? "no_eligible_casualties" : "no_soldiers", requestId: null, rejected, events, logEntries };
  }
  const seq = state.nextRequestSeq++;
  const request = {
    requestId: "cvq_" + String(seq).padStart(4, "0"),
    seq,
    unitId,
    side: reqSide,
    pickupPos: describeNorm(pickup),
    pickupFrame: pickup ? pickup.frame : null,
    priority: num(priority, 0),
    requestedTurn: turn,
    status: "queued",
    casualties,
    assignedVehicleId: null,
  };
  state.queue.push(request);
  const descr = casualties.map((c) => c.label + " (" + SEV_RU[c.severity] + ", ЗЧ " + c.goldenHourElapsedMin + " мин)").join(", ");
  logEvent(state, events, { type: "casevac_requested", requestId: request.requestId, unitId, soldierIds: casualties.map((c) => c.soldierId) },
    "Заявка CASEVAC " + request.requestId + ": вызвана медэвакуационная машина для " + descr
      + (pickup ? ", точка погрузки " + posLabel(pickup) : "") + ". Заявка не эвакуирует и не стабилизирует — золотой час продолжает идти.");
  logEntries.push(events[events.length - 1].text);
  sortQueue(state);
  return { ok: true, requestId: request.requestId, request: clone(request), rejected, events, logEntries };
}

function requestKey(q) {
  let sev = 0, gh = 0;
  for (const c of q.casualties) {
    sev = Math.max(sev, SEV_ORDER[c.severity] ?? 0);
    gh = Math.max(gh, num(c.goldenHourElapsedMin, 0));
  }
  return { sev, gh, priority: num(q.priority, 0), turn: num(q.requestedTurn, 0), seq: q.seq };
}

/** Детерминированный порядок: тяжесть → больше прошедшего ЗЧ → явный приоритет → FIFO. */
export function compareCasevacRequests(a, b) {
  const A = requestKey(a), B = requestKey(b);
  if (A.sev !== B.sev) return B.sev - A.sev;
  if (Math.abs(A.gh - B.gh) > EPS) return B.gh - A.gh;
  if (A.priority !== B.priority) return B.priority - A.priority;
  if (A.turn !== B.turn) return A.turn - B.turn;
  return A.seq - B.seq;
}

function sortQueue(state) {
  state.queue.sort(compareCasevacRequests);
}

/** Очередь заявок в порядке приоритета (копия). */
export function getCasevacQueue(state) {
  for (const q of state.queue) for (const c of q.casualties) refreshEntryFromSoldier(state, c);
  return clone([...state.queue].sort(compareCasevacRequests));
}

// ------------------------------------------------------------------ скорость

function terrainEnv(weather, terrain) {
  const env = {};
  if (weather !== undefined && weather !== null) env.weather = weather;
  if (typeof terrain === "string") env.ground = terrain;
  else if (terrain && typeof terrain === "object") {
    for (const k of ["ground", "groundState", "season", "soilSeason", "roadClass", "roadSurface", "onRoad", "rasputitsa", "soilAt", "temperatureC"]) {
      if (terrain[k] !== undefined) env[k] = terrain[k];
    }
    if (terrain.weather !== undefined && env.weather === undefined) env.weather = terrain.weather;
  }
  return env;
}

/**
 * Эффективная скорость машины, км/ч: maxSpeedKmh × грунт/погода (sampleSoil) × повреждения × подавление.
 */
export function effectiveVehicleSpeedKmh(vehicle, { weather = null, terrain = null, atPos = null } = {}) {
  const cls = vehicle.mobilityClass === "tracked" ? "tracked" : "wheeled";
  const env = terrainEnv(weather, terrain);
  env.mobilityClass = cls;
  let soilFactor;
  if (terrain && typeof terrain === "object" && typeof terrain.speedFactor === "number") {
    soilFactor = clamp(terrain.speedFactor, 0.05, 1);
  } else if (terrain && typeof terrain === "object" && terrain.speedFactor && typeof terrain.speedFactor === "object"
      && typeof terrain.speedFactor[cls] === "number") {
    soilFactor = clamp(terrain.speedFactor[cls], 0.05, 1);
  } else {
    const samples = [];
    let n = null;
    try {
      const ctx = { unit: vehicle, ao: () => hemisphereAoContext(terrain) };
      n = atPos ? normalizeShuttlePosition(atPos, null, ctx) : (vehicle.pos ? normalizeShuttlePosition(vehicle.pos, null, ctx) : null);
    } catch (e) {
      if (e instanceof CasevacHemisphereError) throw e;
      n = null;
    }
    if (n && n.frame === "utm") {
      const ll = utmToLatLon(n.zone, n.hemisphere, n.eastingM, n.northingM);
      samples.push({ lat: ll.lat, lon: ll.lon });
    } else if (n && n.frame === "local") {
      // Локальные метры { x, y }: переводим в географию через геопривязку самого района операции.
      const geo = localToAoUtm(n, resolveAoGeoreference(terrain));
      if (geo) {
        const ll = utmToLatLon(geo.zone, geo.hemisphere, geo.eastingM, geo.northingM);
        samples.push({ lat: ll.lat, lon: ll.lon });
      }
    }
    if (!samples.length) {
      // Нет позиции или нет геопривязки района операции: нейтральный грунт из данных
      // (data/medical_gear.json → casevac.neutralSoil), без привязки к какому-либо месту.
      const neutral = CASEVAC_NEUTRAL_SOIL;
      const prev = env.soilAt;
      env.soilAt = () => (neutral ? { soilClass: neutral.soilClass, trafficability: neutral.trafficability } : null);
      samples.push({ lat: 0, lon: 0 }); // координаты не используются: soilAt возвращает нейтральный грунт
      if (!neutral) soilFactor = sampleSoil(samples, cls, { ...env, soilAt: () => 1 }, { mobilityClass: cls }).soilFactor;
    }
    if (soilFactor === undefined) soilFactor = sampleSoil(samples, cls, env, { mobilityClass: cls }).soilFactor;
  }
  const hpFrac = vehicle.maxHp > 0 ? clamp(vehicle.hp / vehicle.maxHp, 0, 1) : 1;
  const dmgLoss = isFin(CASEVAC_FIRE_PARAMS.damagedSpeedLoss) ? CASEVAC_FIRE_PARAMS.damagedSpeedLoss : 0.5;
  const damageFactor = vehicle.damaged ? 1 - dmgLoss * (1 - hpFrac) : 1;
  const suppFactor = vehicle.suppressed ? CASEVAC_SHUTTLE_DEFAULTS.suppressionSpeedFactor : 1;
  const kmh = Math.max(0.5, num(vehicle.maxSpeedKmh, CASEVAC_SHUTTLE_DEFAULTS.maxSpeedKmh[cls]) * soilFactor * damageFactor * suppFactor);
  return { kmh, soilFactor, damageFactor, suppFactor, groundState: resolveGroundState(env).state, mobilityClass: cls };
}

// ------------------------------------------------------------------ огонь противника

function armorMitigation(armorLevel) {
  const a = Math.max(0, num(armorLevel, 0));
  // armorLevel: 0 — небронированная; 1 — лёгкая броня; 2+ — усиленная. Доля поглощённого урона.
  return a / (a + CASEVAC_FIRE_PARAMS.armorMitigationHalfLevel);
}

function fireZonesFor(vehicle, zones) {
  return (zones || []).filter((z) => z && (!z.side || !vehicle.side || z.side !== vehicle.side));
}

function zoneNorm(z) {
  try { return normalizeShuttlePosition(z.pos ?? z.center ?? z.mgrs ?? null); } catch { return null; }
}

function resolveFire(state, vehicle, segFrom, segTo, zones, rng, minutes, bucket, turnNumber) {
  const out = [];
  for (const z of fireZonesFor(vehicle, zones)) {
    const zn = zoneNorm(z);
    if (!zn || !segFrom || zn.frame !== segFrom.frame) continue;
    const radius = Math.max(0, num(z.radiusM, 0));
    const d = distPointToSegment(zn, segFrom, segTo ?? segFrom);
    if (d > radius) continue;
    const intensity = clamp(num(z.intensity, 0.5), 0, 1);
    const base = isRng(rng) ? rng : createRng("casevac_fire:" + turnNumber);
    const fr = typeof base.fork === "function"
      ? base.fork("casevac_fire:" + turnNumber + ":" + vehicle.id + ":" + (z.id ?? "zone") + ":" + vehicle.stage)
      : base;
    const exposure = clamp(minutes / CASEVAC_SHUTTLE_DEFAULTS.turnMinutes, CASEVAC_FIRE_PARAMS.exposureMinFraction, CASEVAC_FIRE_PARAMS.exposureMaxFraction);
    const pFire = clamp(intensity * CASEVAC_FIRE_PARAMS.underFireProbabilityFactor * exposure, 0, CASEVAC_FIRE_PARAMS.underFireProbabilityCap);
    if (!fr.chance(pFire)) continue;
    vehicle.underFire = true;
    const mit = armorMitigation(vehicle.armorLevel);
    logEvent(state, bucket, { type: "vehicle_under_fire", vehicleId: vehicle.id, zoneId: z.id ?? null, intensity, stage: vehicle.stage },
      "Под огнём: " + vehicle.name + " (" + STAGE_RU[vehicle.stage] + ") попала под огонь противника"
        + (z.id ? " в зоне " + z.id : "") + ".");
    out.push("under_fire");
    if (fr.chance(clamp(CASEVAC_FIRE_PARAMS.suppressionProbabilityBase + CASEVAC_FIRE_PARAMS.suppressionProbabilityPerIntensity * intensity, 0, CASEVAC_FIRE_PARAMS.suppressionProbabilityCap))) {
      vehicle.suppressed = true;
      vehicle.suppressionRemainingMin = Math.max(vehicle.suppressionRemainingMin, CASEVAC_SHUTTLE_DEFAULTS.suppressionMin + CASEVAC_FIRE_PARAMS.suppressionExtraMinPerIntensity * intensity);
      logEvent(state, bucket, { type: "vehicle_suppressed", vehicleId: vehicle.id, zoneId: z.id ?? null, suppressionMin: r2(vehicle.suppressionRemainingMin) },
        "Подавление: " + vehicle.name + " снижает скорость под огнём примерно на " + Math.round(vehicle.suppressionRemainingMin) + " мин.");
      out.push("suppressed");
    }
    const pHit = clamp((CASEVAC_FIRE_PARAMS.hitProbabilityBase + CASEVAC_FIRE_PARAMS.hitProbabilityPerIntensity * intensity) * (1 - CASEVAC_FIRE_PARAMS.hitArmorReduction * mit), 0, CASEVAC_FIRE_PARAMS.hitProbabilityCap);
    if (fr.chance(pHit)) {
      const raw = (CASEVAC_FIRE_PARAMS.damageBase + CASEVAC_FIRE_PARAMS.damagePerIntensity * intensity) * fr.nextFloat(CASEVAC_FIRE_PARAMS.damageRollMin, CASEVAC_FIRE_PARAMS.damageRollMax);
      const dmg = raw * (1 - CASEVAC_FIRE_PARAMS.damageArmorReduction * mit);
      vehicle.hp = Math.max(0, r2(vehicle.hp - dmg));
      vehicle.damaged = true;
      if (vehicle.hp <= 0) {
        vehicle.stageBeforeStop = vehicle.stage;
        vehicle.stage = "destroyed";
        logEvent(state, bucket, { type: "vehicle_destroyed", vehicleId: vehicle.id, zoneId: z.id ?? null, damage: r2(dmg) },
          "Медмашина уничтожена: " + vehicle.name + " получила " + r2(dmg) + " урона под огнём и выведена из строя.");
        out.push("destroyed");
        break;
      }
      if (vehicle.hp <= vehicle.maxHp * CASEVAC_SHUTTLE_DEFAULTS.immobilizedHpFraction || fr.chance(CASEVAC_FIRE_PARAMS.immobilizeProbabilityBase * (1 - mit))) {
        vehicle.stageBeforeStop = vehicle.stage;
        vehicle.stage = "immobilized";
        logEvent(state, bucket, { type: "vehicle_immobilized", vehicleId: vehicle.id, zoneId: z.id ?? null, damage: r2(dmg), hp: vehicle.hp },
          "Медмашина повреждена и обездвижена: " + vehicle.name + " (урон " + r2(dmg) + ", прочность " + vehicle.hp + "/" + vehicle.maxHp + ").");
        out.push("immobilized");
        break;
      }
      logEvent(state, bucket, { type: "vehicle_damaged", vehicleId: vehicle.id, zoneId: z.id ?? null, damage: r2(dmg), hp: vehicle.hp, armorLevel: vehicle.armorLevel },
        "Повреждение медмашины: " + vehicle.name + " получила " + r2(dmg) + " урона (прочность " + vehicle.hp + "/" + vehicle.maxHp
          + ", броня " + vehicle.armorLevel + "), скорость снижена.");
      out.push("damaged");
    }
  }
  return out;
}

// ------------------------------------------------------------------ золотой час для ожидающих

function restoreTimelineCasualty(s) {
  const saved = s.tccc && s.tccc.casualty;
  if (!saved) return null;
  return saved;
}

function tickCasualty(state, entry, minutes, rng, turnNumber, bucket) {
  const s = findSoldier(state, entry.unitId, entry.soldierId);
  if (s && soldierDead(s)) return "dead";
  if (s && soldierEvacuated(s)) return "evacuated_elsewhere";
  const saved = s ? restoreTimelineCasualty(s) : null;
  if (saved && saved.alive !== false && !saved.evacuated) {
    // Полная поминутная динамика таймлайна TCCC (кровопотеря, шок, ухудшение, риск гибели).
    const c = clone(saved);
    c.partialAssist = { granted: false, rolled: false, probability: 0, effectiveness: 0, startMin: null, endMin: null, expired: false, ...(c.partialAssist || {}) };
    c.timeline = [];
    const base = isRng(rng) ? rng : createRng("casevac_tccc:" + turnNumber);
    const sr = typeof base.fork === "function" ? base.fork("casevac_shuttle:" + turnNumber + ":" + entry.unitId + ":" + entry.soldierId) : base;
    const before = worstSeverity({ wounds: c.wounds });
    advanceTo(c, c.minute + minutes, sr);
    const after = worstSeverity({ wounds: c.wounds });
    const { timeline, soldier, ...rest } = c;
    void timeline; void soldier;
    s.tccc.casualty = clone(rest);
    s.goldenHourElapsedMin = c.minute;
    const m = med(s);
    if (m) m.goldenHourElapsedMin = c.minute;
    entry.goldenHourElapsedMin = c.minute;
    entry.severity = after;
    if (SEV_ORDER[after] > SEV_ORDER[before]) {
      logEvent(state, bucket, { type: "casualty_worsened", unitId: entry.unitId, soldierId: entry.soldierId, from: before, to: after, minute: c.minute },
        "Ухудшение в ожидании эвакуации: " + entry.label + " — ранение " + SEV_RU[before] + " → " + SEV_RU[after] + " (ЗЧ " + c.minute + " мин).");
    }
    if (!c.alive) {
      if (m) { m.casualtyStatus = "dead"; m.consciousness = "dead"; m.combatEffectiveness = 0; }
      s.alive = false;
      s.combatCapable = false;
      logEvent(state, bucket, { type: "casualty_died_waiting", unitId: entry.unitId, soldierId: entry.soldierId, minute: c.diedAtMin, cause: c.deathCause },
        "Гибель до эвакуации: " + entry.label + " погиб, не дождавшись доставки на стабпункт (" + c.diedAtMin + " мин с момента ранения).");
      return "dead";
    }
    return "alive";
  }
  entry.goldenHourElapsedMin = r3(num(entry.goldenHourElapsedMin, 0) + minutes);
  if (s) {
    s.goldenHourElapsedMin = entry.goldenHourElapsedMin;
    const m = med(s);
    if (m) m.goldenHourElapsedMin = entry.goldenHourElapsedMin;
    if (s.tccc && s.tccc.casualty && typeof s.tccc.casualty.minute === "number") s.tccc.casualty.minute = entry.goldenHourElapsedMin;
    entry.severity = soldierSeverity(s);
  }
  return "alive";
}

function dropCasualty(state, entry, reason) {
  state.lost.push({ ...clone(entry), reason, turnNumber: state.turnNumber });
}

// ------------------------------------------------------------------ доставка

function deliverCasualty(state, vehicle, sp, entry, rng, turnNumber, bucket) {
  const s = findSoldier(state, entry.unitId, entry.soldierId);
  let survived = true;
  let sev = entry.severity;
  if (s) {
    const saved = restoreTimelineCasualty(s);
    if (saved && saved.alive !== false && !saved.evacuated) {
      const c = clone(saved);
      c.partialAssist = { granted: false, rolled: false, probability: 0, effectiveness: 0, startMin: null, endMin: null, expired: false, ...(c.partialAssist || {}) };
      c.timeline = [];
      const base = isRng(rng) ? rng : createRng("casevac_delivery:" + turnNumber);
      const sr = typeof base.fork === "function" ? base.fork("casevac_delivery:" + turnNumber + ":" + entry.unitId + ":" + entry.soldierId) : base;
      const res = timelineCasevac(c, { rng: sr });
      survived = Boolean(res.survived);
      sev = worstSeverity({ wounds: c.wounds });
      const { timeline, soldier, ...rest } = c;
      void timeline; void soldier;
      s.tccc.casualty = clone(rest);
      if (s.tccc.casevac) s.tccc.casevac.status = "completed";
    } else if (s.alive === false) {
      survived = false;
    }
    sev = saved ? sev : soldierSeverity(s);
    // Без «магического исцеления»: раненый остаётся раненым и выведенным из строя.
    s.evacuated = true;
    s.outOfAction = true;
    s.combatCapable = false;
    s.stabilizedAtStab = survived;
    s.casevacStatus = survived ? "stabilized_at_stab" : "evacuated_died";
    s.casevacRequested = false;
    s.casevacShuttle = { status: survived ? "stabilized_at_stab" : "evacuated_died", stabPointId: sp.id, turnNumber };
    s.stabPointId = sp.id;
    if (!survived) s.alive = false;
    const m = med(s);
    if (m) {
      m.evacuated = true;
      m.combatCapable = false;
      m.evacRequired = false;
      m.canAssistSquad = false;
      m.stabilizedAtStab = survived;
      if (!(m.combatEffectiveness < 1)) m.combatEffectiveness = 0;
      m.casualtyStatus = survived ? "evacuated" : "dead";
      if (m.woundLevel === "none" || m.woundLevel === undefined) m.woundLevel = sev;
    }
    if (s.tcccSummary) { s.tcccSummary.evacuated = true; s.tcccSummary.casevacRequested = false; }
  }
  const rec = {
    unitId: entry.unitId,
    soldierId: entry.soldierId,
    label: entry.label,
    severity: sev,
    goldenHourElapsedMin: entry.goldenHourElapsedMin,
    withinGoldenHour: entry.goldenHourElapsedMin <= CASEVAC_SHUTTLE_DEFAULTS.goldenHourMin,
    stabPointId: sp.id,
    vehicleId: vehicle.id,
    deliveredTurn: turnNumber,
    status: survived ? "stabilized_at_stab" : "evacuated_died",
    evacuated: true,
    stabilizedAtStab: survived,
    survived,
    healed: false,
  };
  sp.admitted.push(clone(rec));
  sp.admittedCount = sp.admitted.length;
  state.delivered.push(clone(rec));
  logEvent(state, bucket, { type: survived ? "casualty_delivered" : "casualty_delivered_died", ...rec },
    survived
      ? "Доставлен на стабпункт: " + entry.label + " (" + SEV_RU[sev] + " ранение, ЗЧ " + entry.goldenHourElapsedMin + " мин) выгружен на "
        + sp.name + " — эвакуирован и стабилизирован на стабпункте, вне риска гибели по золотому часу; остаётся раненым, выведен из строя."
      : "Доставлен на стабпункт: " + entry.label + " не пережил эвакуацию, доставлен на " + sp.name + ".");
  return rec;
}

// ------------------------------------------------------------------ назначение заявок

function stabOf(state, id) {
  return state.stabPoints.find((p) => p.id === id) ?? null;
}

function vehicleNorm(v) {
  return v.pos ? normalizeShuttlePosition(v.pos) : null;
}

function setVehiclePos(v, n) {
  v.pos = describeNorm(n);
  if (n && n.frame === "utm") v.mgrs = v.pos.mgrs;
  if (n) v.frame = n.frame;
}

function requestPickupNorm(q) {
  if (!q.pickupPos) return null;
  return normalizeShuttlePosition(q.pickupPos);
}

function sideOk(vehicle, q) {
  return !vehicle.side || !q.side || vehicle.side === q.side;
}

function freeCapacity(vehicle) {
  let litter = vehicle.litterCapacity, amb = vehicle.ambulatoryCapacity;
  for (const c of [...vehicle.onboard, ...vehicle.loadingPlan]) {
    if (isLitter(c.severity)) litter--; else amb--;
  }
  return { litter, amb };
}

function fits(free, c) {
  return isLitter(c.severity) ? free.litter > 0 : free.amb > 0;
}

function samePickup(a, b) {
  if (!a || !b) return false;
  try { return distanceBetween(a, b) <= 1; } catch { return false; }
}

/** Выбирает заявки для машины: старшая по приоритету и совместимые с ней по точке погрузки. */
function assignRequests(state, vehicle, bucket, auto) {
  sortQueue(state);
  for (const q of state.queue) for (const c of q.casualties) refreshEntryFromSoldier(state, c);
  sortQueue(state);
  const free = freeCapacity(vehicle);
  if (free.litter <= 0 && free.amb <= 0) return false;
  let primary = null;
  for (const q of state.queue) {
    if (!sideOk(vehicle, q) || !q.casualties.length) continue;
    if (q.casualties.some((c) => fits(free, c))) { primary = q; break; }
  }
  if (!primary) return false;
  const ppos = requestPickupNorm(primary);
  const plan = [];
  const reqIds = [];
  const candidates = [primary, ...state.queue.filter((q) => q !== primary && sideOk(vehicle, q) && samePickup(requestPickupNorm(q), ppos))];
  for (const q of candidates) {
    let took = false;
    const remaining = [];
    for (const c of q.casualties) {
      if (fits(free, c)) {
        if (isLitter(c.severity)) free.litter--; else free.amb--;
        plan.push({ ...clone(c), requestId: q.requestId, side: q.side });
        took = true;
      } else remaining.push(c);
    }
    if (took) reqIds.push(q.requestId);
    q.casualties = remaining;
    if (remaining.length) q.status = "queued_partial";
  }
  state.queue = state.queue.filter((q) => q.casualties.length > 0);
  if (!plan.length) return false;
  vehicle.loadingPlan = plan;
  vehicle.assignment = { requestIds: reqIds, pickupPos: clone(primary.pickupPos), unitId: primary.unitId };
  vehicle.route = { from: clone(vehicle.pos), to: clone(primary.pickupPos), kind: "to_pickup" };
  vehicle.stage = "en_route_to_pickup";
  vehicle.sorties += 1;
  const dist = ppos && vehicleNorm(vehicle) ? distanceBetween(vehicleNorm(vehicle), ppos) : null;
  const who = plan.map((c) => c.label + " (" + SEV_RU[c.severity] + ")").join(", ");
  logEvent(state, bucket, { type: auto ? "vehicle_auto_sortie" : "vehicle_dispatched", vehicleId: vehicle.id, sortie: vehicle.sorties,
    requestIds: reqIds, soldierIds: plan.map((c) => c.soldierId), distanceM: dist === null ? null : r2(dist) },
    (auto ? "Автоматический челночный рейс №" + vehicle.sorties + ": " : "Выезд медмашины: ") + vehicle.name
      + " выходит" + (auto ? "" : " со стабпункта") + " к точке погрузки " + posLabel(ppos)
      + (dist === null ? "" : " (" + Math.round(dist) + " м)") + " за ранеными: " + who + ".");
  return true;
}

function releaseLoadingPlan(state, vehicle, reason) {
  if (!vehicle.loadingPlan.length) return;
  const byReq = new Map();
  for (const c of vehicle.loadingPlan) {
    if (!byReq.has(c.requestId)) byReq.set(c.requestId, []);
    byReq.get(c.requestId).push(c);
  }
  for (const [rid, list] of byReq) {
    let q = state.queue.find((x) => x.requestId === rid);
    if (!q) {
      q = { requestId: rid, seq: Number(String(rid).replace(/\D/g, "")) || state.nextRequestSeq++, unitId: list[0].unitId, side: list[0].side ?? null,
        pickupPos: clone(vehicle.assignment?.pickupPos ?? null), priority: 0, requestedTurn: list[0].requestedTurn ?? 0, status: "queued", casualties: [], assignedVehicleId: null };
      state.queue.push(q);
    }
    for (const c of list) {
      const { requestId, side, ...rest } = c;
      void requestId; void side;
      q.casualties.push({ ...rest, status: "queued" });
    }
  }
  vehicle.loadingPlan = [];
  sortQueue(state);
  void reason;
}

function chooseStab(state, vehicle) {
  const home = stabOf(state, vehicle.homeStabPointId);
  const onboard = vehicle.onboard.length;
  const hasSpace = (sp) => sp && (sp.capacity <= 0 ? false : sp.admittedCount + onboard <= sp.capacity);
  if (home && hasSpace(home)) return home;
  const here = vehicleNorm(vehicle);
  let best = null, bestD = Infinity;
  for (const sp of state.stabPoints) {
    if (vehicle.side && sp.side && sp.side !== vehicle.side) continue;
    if (!hasSpace(sp)) continue;
    const d = here ? distanceBetween(here, normalizeShuttlePosition(sp.pos)) : 0;
    if (d < bestD - EPS || (Math.abs(d - bestD) <= EPS && best && sp.id < best.id)) { best = sp; bestD = d; }
  }
  return best ?? home ?? state.stabPoints[0] ?? null;
}

// ------------------------------------------------------------------ ручное управление машиной (очередь задач)

/** Возвращает план погрузки машины обратно в очередь (при отмене задачи или потере машины). */
export function releaseShuttleLoadingPlan(state, vehicle, reason = "cancelled") {
  releaseLoadingPlan(state, vehicle, reason);
}

/**
 * Назначает конкретную медмашину на конкретную точку погрузки (pointId = unitId или requestId)
 * без автоматического захвата чужих заявок. Используется обработчиком evac_casualties.
 */
export function dispatchShuttleVehicleForPoint(state, v, { pointId, stabPointId = null, taskId = null } = {}) {
  if (!state || !v || pointId == null) return { ok: false, reason: "invalid_args", taken: 0, remainingAtPoint: 0, events: [] };
  sortQueue(state);
  const events = [];
  const pid = String(pointId);
  const matches = state.queue.filter((q) => q && sideOk(v, q) && q.casualties.length > 0 && (String(q.unitId) === pid || String(q.requestId) === pid));
  if (!matches.length) return { ok: false, reason: "no_casualties", taken: 0, remainingAtPoint: 0, events };
  const free = freeCapacity(v);
  const primary = matches[0];
  const anchor = requestPickupNorm(primary);
  const taken = [];
  const takenIds = new Set();
  const requestIds = [];
  const unitIds = [];
  for (const q of matches) {
    const pNorm = requestPickupNorm(q);
    if (anchor && pNorm && !samePickup(anchor, pNorm)) continue;
    const stay = [];
    for (const c of q.casualties) {
      if (fits(free, c)) {
        if (isLitter(c.severity)) free.litter--; else free.amb--;
        taken.push({ ...c, requestId: q.requestId, status: "assigned" });
        takenIds.add(c.soldierId);
        if (!requestIds.includes(q.requestId)) requestIds.push(q.requestId);
        if (!unitIds.includes(q.unitId)) unitIds.push(q.unitId);
      } else {
        stay.push(c);
      }
    }
    q.casualties = stay;
  }
  state.queue = state.queue.filter((q) => q.casualties.length > 0);
  if (!taken.length) return { ok: false, reason: "no_capacity", taken: 0, remainingAtPoint: matches.reduce((n, q) => n + q.casualties.length, 0), events };
  const remainingAtPoint = state.queue
    .filter((q) => q && sideOk(v, q) && (String(q.unitId) === pid || String(q.requestId) === pid))
    .reduce((n, q) => n + q.casualties.length, 0);
  const pickupPos = clone(primary.pickupPos);
  v.loadingPlan = taken;
  v.assignment = { requestIds, unitIds, pickupPos, pointId: pid, taskId: taskId ?? null };
  v.targetStabPointId = stabPointId ?? chooseStab(state, v)?.id ?? v.homeStabPointId;
  v.route = { from: clone(v.pos), to: clone(pickupPos), kind: "to_pickup" };
  v.stage = "en_route_to_pickup";
  v.stageRemainingMin = 0;
  v.stageTotalMin = 0;
  const distM = anchor && vehicleNorm(v) ? r2(distanceBetween(vehicleNorm(v), anchor)) : 0;
  logEvent(state, events, { type: "vehicle_dispatched", vehicleId: v.id, requestIds, count: taken.length, distanceM: distM, auto: false, taskId: taskId ?? null },
    "Выезд медмашины по задаче: " + v.name + " выдвинулась к точке погрузки за " + taken.length + " ранеными (дистанция " + Math.round(distM) + " м).");
  return { ok: true, taken: taken.length, remainingAtPoint, pickupPos, events };
}

/**
 * Продвигает одну конкретную медмашину на turnMinutes.
 * При allowAutoDispatch: false машина не берёт сама заявки из очереди в idle_at_stab.
 * При tickOnDeliver: true тикает TCCC перед deliverCasualty (если выгрузка завершилась до общего тика хода).
 */
export function stepSingleShuttleVehicle(state, v, {
  turnMinutes = CASEVAC_SHUTTLE_DEFAULTS.turnMinutes,
  weather = null,
  terrain = null,
  enemyFireZones = [],
  rng = null,
  turnNumber = null,
  allowAutoDispatch = true,
  tickOnDeliver = false,
} = {}) {
  if (!state || !v) return { events: [], delivered: [], kia: [], stage: v?.stage ?? null };
  if (rng !== undefined && rng !== null && !isRng(rng)) throw new TypeError("stepSingleShuttleVehicle requires a deterministic rng (DeterministicRng)");
  const minutes = Math.max(0, num(turnMinutes, CASEVAC_SHUTTLE_DEFAULTS.turnMinutes));
  const tn = turnNumber ?? (state.turnNumber ?? 0);
  const events = [];
  const deliveredNow = [];
  const kia = [];

  v.underFire = false;
  if (v.suppressionRemainingMin > 0) {
    v.suppressionRemainingMin = Math.max(0, r3(v.suppressionRemainingMin - minutes));
    if (v.suppressionRemainingMin <= 0) v.suppressed = false;
  }
  if (v.stage === "destroyed" || v.stage === "immobilized") {
    return { events, delivered: deliveredNow, kia, stage: v.stage };
  }

  let remaining = minutes;
  let guard = 0;
  let autoNext = v.completedSorties > 0;
  while (guard++ < 64) {
    if (v.stage === "destroyed" || v.stage === "immobilized") break;
    if (v.stage === "idle_at_stab") {
      if (!allowAutoDispatch) break;
      const dispatched = assignRequests(state, v, events, autoNext);
      autoNext = false;
      if (!dispatched) break;
      continue;
    }
    if (remaining <= EPS) break;

    if (v.stage === "en_route_to_pickup" || v.stage === "en_route_to_stab") {
      const toPickup = v.stage === "en_route_to_pickup";
      let destNorm = null;
      if (toPickup) destNorm = v.assignment && v.assignment.pickupPos ? normalizeShuttlePosition(v.assignment.pickupPos) : null;
      else {
        const sp = stabOf(state, v.targetStabPointId) ?? chooseStab(state, v);
        if (sp) { v.targetStabPointId = sp.id; destNorm = normalizeShuttlePosition(sp.pos); }
      }
      const cur = vehicleNorm(v);
      if (!destNorm || !cur) { break; }
      const dist = distanceBetween(cur, destNorm);
      const sp = effectiveVehicleSpeedKmh(v, { weather, terrain, atPos: v.pos });
      v.lastSpeedKmh = r2(sp.kmh);
      v.lastSpeedFactor = r3(sp.soilFactor);
      const mPerMin = sp.kmh * 1000 / 60;
      const needMin = dist / mPerMin;
      const travel = Math.min(remaining, needMin);
      const next = needMin <= remaining + EPS ? destNorm : pointAlong(cur, destNorm, mPerMin * remaining);
      if (enemyFireZones && enemyFireZones.length) resolveFire(state, v, cur, next, enemyFireZones, rng, travel, events, tn);
      setVehiclePos(v, next);
      v.distanceTravelledM = r2(v.distanceTravelledM + Math.min(dist, mPerMin * travel));
      remaining -= travel;
      if (v.stage === "destroyed" || v.stage === "immobilized") {
        if (toPickup) releaseLoadingPlan(state, v, v.stage);
        break;
      }
      if (needMin <= travel + EPS) {
        if (toPickup) {
          v.stage = "loading";
          const litter = v.loadingPlan.filter((c) => isLitter(c.severity)).length;
          const amb = v.loadingPlan.length - litter;
          const D = CASEVAC_SHUTTLE_DEFAULTS;
          v.stageTotalMin = v.loadingPlan.length ? D.loadBaseMin + D.loadLitterMin * litter + D.loadAmbulatoryMin * amb : 0;
          v.stageRemainingMin = v.stageTotalMin;
          logEvent(state, events, { type: "vehicle_arrived_pickup", vehicleId: v.id, litter, ambulatory: amb, loadingMin: r2(v.stageTotalMin) },
            "Прибытие к точке погрузки: " + v.name + " на месте, начинается погрузка — лежачих " + litter + ", сидячих " + amb
              + " (расчётное время погрузки " + r2(v.stageTotalMin) + " мин).");
        } else {
          v.stage = "unloading";
          const litter = v.onboard.filter((c) => isLitter(c.severity)).length;
          const amb = v.onboard.length - litter;
          const D = CASEVAC_SHUTTLE_DEFAULTS;
          v.stageTotalMin = v.onboard.length ? D.unloadBaseMin + D.unloadLitterMin * litter + D.unloadAmbulatoryMin * amb : 0;
          v.stageRemainingMin = v.stageTotalMin;
          const sp2 = stabOf(state, v.targetStabPointId);
          logEvent(state, events, { type: "vehicle_arrived_stab", vehicleId: v.id, stabPointId: v.targetStabPointId, unloadingMin: r2(v.stageTotalMin) },
            "Прибытие на стабпункт: " + v.name + " прибыла на " + (sp2 ? sp2.name : "стабпункт") + ", начинается выгрузка раненых ("
              + r2(v.stageTotalMin) + " мин).");
        }
        continue;
      }
      break;
    }

    if (v.stage === "loading") {
      if (enemyFireZones && enemyFireZones.length) {
        const cur = vehicleNorm(v);
        resolveFire(state, v, cur, cur, enemyFireZones, rng, Math.min(remaining, v.stageRemainingMin), events, tn);
        if (v.stage === "destroyed" || v.stage === "immobilized") { releaseLoadingPlan(state, v, v.stage); break; }
      }
      const use = Math.min(remaining, v.stageRemainingMin);
      v.stageRemainingMin = r3(v.stageRemainingMin - use);
      remaining -= use;
      if (v.stageRemainingMin > EPS) break;
      for (const c of v.loadingPlan) v.onboard.push({ ...c, status: "onboard", loadedTurn: tn });
      const loaded = v.loadingPlan.length;
      v.loadingPlan = [];
      const left = state.queue.reduce((n, q) => n + q.casualties.length, 0);
      logEvent(state, events, { type: "loading_completed", vehicleId: v.id, loaded, onboard: v.onboard.length, remainingInQueue: left },
        "Погрузка завершена: " + v.name + " приняла на борт " + loaded + " раненых"
          + (left ? "; в очереди остаются " + left + " (в т. ч. не поместившиеся по вместимости) — следующий рейс" : "") + ".");
      const sp = chooseStab(state, v);
      v.targetStabPointId = sp ? sp.id : v.homeStabPointId;
      v.route = { from: clone(v.pos), to: sp ? clone(sp.pos) : null, kind: "to_stab" };
      v.stage = "en_route_to_stab";
      logEvent(state, events, { type: "vehicle_en_route_to_stab", vehicleId: v.id, stabPointId: v.targetStabPointId },
        "Движение на стабпункт: " + v.name + " везёт " + v.onboard.length + " раненых на " + (sp ? sp.name : "стабпункт") + ".");
      continue;
    }

    if (v.stage === "unloading") {
      const use = Math.min(remaining, v.stageRemainingMin);
      v.stageRemainingMin = r3(v.stageRemainingMin - use);
      remaining -= use;
      if (v.stageRemainingMin > EPS) break;
      const sp = stabOf(state, v.targetStabPointId) ?? stabOf(state, v.homeStabPointId) ?? state.stabPoints[0];
      for (const c of v.onboard) {
        if (tickOnDeliver) {
          const tickRes = tickCasualty(state, c, minutes, rng, tn, events);
          if (tickRes === "dead") {
            dropCasualty(state, c, "died_waiting");
            kia.push(c.soldierId);
            continue;
          }
        }
        deliveredNow.push(deliverCasualty(state, v, sp, c, rng, tn, events));
      }
      v.onboard = [];
      v.completedSorties += 1;
      v.assignment = null;
      v.route = null;
      v.stage = "idle_at_stab";
      autoNext = true;
      logEvent(state, events, { type: "unloading_completed", vehicleId: v.id, stabPointId: sp ? sp.id : null, sortie: v.completedSorties },
        "Выгрузка завершена: " + v.name + " на " + (sp ? sp.name : "стабпункте") + ", рейс №" + v.completedSorties + " завершён.");
      if (!allowAutoDispatch) break;
      continue;
    }
    break;
  }
  sortQueue(state);
  return { events, delivered: deliveredNow, kia, stage: v.stage };
}

// ------------------------------------------------------------------ шаг хода

/**
 * stepCasevacShuttleTurn(state, { turnMinutes = 5, weather, terrain, enemyFireZones = [], rng, canAutoDispatch, skipVehicleIds })
 * Продвигает челночную эвакуацию на длительность хода. Мутирует и возвращает сводку.
 */
export function stepCasevacShuttleTurn(state, {
  turnMinutes = CASEVAC_SHUTTLE_DEFAULTS.turnMinutes,
  weather = null,
  terrain = null,
  enemyFireZones = [],
  rng = null,
  canAutoDispatch = null,
  skipVehicleIds = null,
} = {}) {
  if (!state || typeof state !== "object") throw new TypeError("stepCasevacShuttleTurn: state required");
  if (rng !== undefined && rng !== null && !isRng(rng)) throw new TypeError("stepCasevacShuttleTurn requires a deterministic rng (DeterministicRng)");
  const minutes = Math.max(0, num(turnMinutes, CASEVAC_SHUTTLE_DEFAULTS.turnMinutes));
  state.turnNumber = (state.turnNumber ?? 0) + 1;
  const turnNumber = state.turnNumber;
  state.elapsedMin = r3(num(state.elapsedMin, 0) + minutes);
  const events = [];
  const deliveredNow = [];
  const kia = [];

  // 1. Золотой час тикает для всех ещё не доставленных живых раненых.
  const tick = (entry) => {
    const res = tickCasualty(state, entry, minutes, rng, turnNumber, events);
    return res;
  };
  for (const q of [...state.queue]) {
    const keep = [];
    for (const c of q.casualties) {
      const res = tick(c);
      if (res === "dead") { dropCasualty(state, c, "died_waiting"); kia.push(c.soldierId); }
      else if (res === "evacuated_elsewhere") dropCasualty(state, c, "evacuated_elsewhere");
      else keep.push(c);
    }
    q.casualties = keep;
  }
  state.queue = state.queue.filter((q) => q.casualties.length > 0);
  for (const v of state.vehicles) {
    for (const list of [v.loadingPlan, v.onboard]) {
      const keep = [];
      for (const c of list) {
        const res = tick(c);
        if (res === "dead") { dropCasualty(state, c, "died_waiting"); kia.push(c.soldierId); }
        else keep.push(c);
      }
      list.splice(0, list.length, ...keep);
    }
  }

  // 2. Машины.
  const vehicles = [...state.vehicles].sort((a, b) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
  const shouldSkip = (id) => {
    if (!skipVehicleIds) return false;
    if (typeof skipVehicleIds.has === "function") return skipVehicleIds.has(id);
    if (Array.isArray(skipVehicleIds)) return skipVehicleIds.includes(id);
    return false;
  };
  for (const v of vehicles) {
    if (shouldSkip(v.id)) continue;
    const allowAuto = typeof canAutoDispatch === "function" ? Boolean(canAutoDispatch(v)) : true;
    const r = stepSingleShuttleVehicle(state, v, {
      turnMinutes: minutes,
      weather,
      terrain,
      enemyFireZones,
      rng,
      turnNumber,
      allowAutoDispatch: allowAuto,
      tickOnDeliver: false,
    });
    for (const e of r.events) events.push(e);
    for (const d of r.delivered) deliveredNow.push(d);
    for (const k of r.kia) kia.push(k);
  }
  sortQueue(state);
  return {
    turnNumber,
    turnMinutes: minutes,
    events,
    logEntries: events.map((e) => e.text),
    delivered: deliveredNow,
    kia,
    queueLength: state.queue.reduce((n, q) => n + q.casualties.length, 0),
    vehicles: state.vehicles.map((v) => ({ id: v.id, stage: v.stage, onboard: v.onboard.length, hp: v.hp, pos: clone(v.pos) })),
  };
}

/** Сводка состояния челночной эвакуации. */
export function getCasevacShuttleStatus(state) {
  return {
    turnNumber: state.turnNumber,
    queue: getCasevacQueue(state).map((q) => ({ requestId: q.requestId, unitId: q.unitId,
      casualties: q.casualties.map((c) => ({ soldierId: c.soldierId, severity: c.severity, goldenHourElapsedMin: c.goldenHourElapsedMin })) })),
    vehicles: state.vehicles.map((v) => ({ id: v.id, stage: v.stage, onboard: v.onboard.map((c) => c.soldierId), hp: v.hp,
      suppressed: v.suppressed, sorties: v.sorties, completedSorties: v.completedSorties })),
    delivered: clone(state.delivered),
    lost: clone(state.lost),
  };
}
