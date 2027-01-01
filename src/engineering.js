// src/engineering.js — Инженерное обеспечение на непрерывных метрических координатах MGRS:
// отрытие окопов и перекрытых щелей с учётом грунта и сезона (src/theater_soil_map.js),
// противопехотные / противотанковые / смешанные минные поля (круг, полоса, полигон),
// обнаружение и подрыв при проходе, разминирование и проделывание проходов.
//
// Перенос механики /workspace/wargamer-lab/engine/engineering.js (уровни фортификации,
// типы минных полей, обнаружение, разграждение) без гексов, с сохранением индивидуальной
// модели бойцов MGRS: подрыв противопехотной мины ранит конкретных бойцов
// (light / moderate / severe через inflictWound из ./soldier_model.js, совместимо с
// мостом TCCC ./tccc_turn_bridge.js), противотанковая мина повреждает технику.
//
// Чистый ES-модуль без DOM. Состояние — обычный JSON. Случайность — только
// детерминированный ГПСЧ ./rng.js, состояние которого хранится в state.rng.

import { createRng } from "./rng.js";
import {
  toUtm, utmToLatLon, latLonToUtm, utmToMgrs, latitudeBand,
} from "./mgrs.js";
import { getSoilAtLatLon, inTheater } from "./theater_soil_map.js";
import { resolveBattleFrame, contextBattleFrame, frameOfPoint } from "./battle_grid_frame.js";
import { inflictWound } from "./soldier_model.js";
import engineeringRules from "../data/engineering_rules.json" with { type: "json" };
import engineeringEngineParams from "../data/engineering_engine_params.json" with { type: "json" };

export const ENGINEERING_CONTRACT_VERSION = "1.0.0";
export const ENGINEERING_RULES = engineeringRules;

function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function r1(v) { return Math.round(v * 10) / 10; }
function r2(v) { return Math.round(v * 100) / 100; }
function r3(v) { return Math.round(v * 1000) / 1000; }
function isNum(v) { return typeof v === "number" && Number.isFinite(v); }

// ---------------------------------------------------------------------------
// Координаты
// ---------------------------------------------------------------------------

const BANDS = "CDEFGHJKLMNPQRSTUVWX";

function serialFrame(f) {
  if (!f || !Number.isInteger(f.zone) || (f.hemisphere !== "N" && f.hemisphere !== "S")) return null;
  return { kind: "utm", zone: f.zone, hemisphere: f.hemisphere };
}

function intrinsicHemisphere(u) {
  if (!u || typeof u !== "object") return null;
  if (u.hemisphere === "N" || u.hemisphere === "S") return { hemisphere: u.hemisphere };
  const lat = isNum(u.lat) ? u.lat : isNum(u.latitude) ? u.latitude : null;
  if (lat !== null) return { hemisphere: lat < 0 ? "S" : "N" };
  if (typeof u.band === "string" && /^[C-HJ-NP-X]$/i.test(u.band)) {
    const band = u.band.toUpperCase();
    return { hemisphere: BANDS.indexOf(band) < BANDS.indexOf(latitudeBand(0)) ? "S" : "N" };
  }
  return null;
}

/** Явно заданная сетка боя или местности; без глобальной и фиксированной сетки. */
function declaredContext(contexts) {
  for (const c of contexts) {
    if (!c || typeof c !== "object" || Array.isArray(c)) continue;
    const own = serialFrame(frameOf(c));
    if (own) return own;
    try {
      const f = serialFrame(contextBattleFrame(c));
      if (f) return f;
    } catch { /* следующий источник */ }
  }
  return null;
}

function unitContext(unit) {
  if (!unit || typeof unit !== "object") return null;
  const declared = declaredContext([unit]);
  if (declared) return declared;
  if (typeof unit.mgrs === "string") return serialFrame(frameOfPoint(unit.mgrs));
  if (isNum(unit.lat) && isNum(unit.lon)) return serialFrame(frameOfPoint({ lat: unit.lat, lon: unit.lon }));
  for (const soldier of listUnitSoldiers(unit)) {
    const raw = explicitSoldierPosition(soldier);
    const f = raw ? serialFrame(frameOfPoint(raw)) : null;
    if (f) return f;
  }
  return null;
}

function contextResolver(state, contexts = [], units = []) {
  return () => {
    const own = serialFrame(frameOf(state));
    if (own) return own;
    const declared = declaredContext([state, ...contexts]);
    if (declared) return declared;
    for (const u of units) {
      const f = unitContext(u);
      if (f) return f;
    }
    return null;
  };
}

function utmPoint(u, context = null, allowIncomplete = false) {
  let hemisphere = u.hemisphere;
  if (hemisphere === undefined || hemisphere === null) {
    const own = intrinsicHemisphere(u);
    const supplied = own || (context ? context() : null);
    if (supplied) hemisphere = supplied.hemisphere;
    else if (!allowIncomplete) {
      const active = resolveBattleFrame({ required: false });
      if (active && active.zone === u.zone && serialFrame(active)) hemisphere = active.hemisphere;
      else throw new RangeError("Не задано полушарие UTM (hemisphere): у позиции нет широты, укажите hemisphere N или S");
    } else hemisphere = null;
  } else if (hemisphere !== "N" && hemisphere !== "S") {
    throw new RangeError("Недопустимое полушарие UTM (hemisphere): допускаются только N или S");
  }
  return { kind: "utm", zone: u.zone, hemisphere, e: u.eastingM, n: u.northingM };
}

function metricPoint(pos, context = null, allowIncomplete = false) {
  const convert = (u, c = context) => utmPoint(u, c, allowIncomplete);
  if (typeof pos === "string") return convert(toUtm(pos));
  if (Array.isArray(pos) && pos.length >= 2 && isNum(pos[0]) && isNum(pos[1])) return { kind: "metric", e: pos[0], n: pos[1] };
  if (!pos || typeof pos !== "object") throw new TypeError("Position required");
  if (typeof pos.mgrs === "string") return convert(toUtm(pos.mgrs));
  const nested = (value) => metricPoint(value, () => intrinsicHemisphere(pos) || (context ? context() : null), allowIncomplete);
  if (pos.utm && typeof pos.utm === "object") return nested(pos.utm);
  if (pos.pose && typeof pos.pose === "object") return nested(pos.pose);
  if (isNum(pos.lat) && isNum(pos.lon)) return convert(latLonToUtm(pos.lat, pos.lon));
  if (isNum(pos.eastingM) && isNum(pos.northingM) && pos.zone !== undefined) return convert(pos);
  if (isNum(pos.easting) && isNum(pos.northing)) return { kind: "metric", e: pos.easting, n: pos.northing };
  if (isNum(pos.eastingM) && isNum(pos.northingM)) return { kind: "metric", e: pos.eastingM, n: pos.northingM };
  if (isNum(pos.x) && isNum(pos.y)) return { kind: "metric", e: pos.x, n: pos.y };
  if (isNum(pos.e) && isNum(pos.n)) return { kind: "metric", e: pos.e, n: pos.n };
  for (const k of ["position", "pos", "location"]) {
    if (pos[k] !== undefined && pos[k] !== null && pos[k] !== pos) return nested(pos[k]);
  }
  throw new TypeError("Unrecognized position format");
}

export function toMetricPoint(pos) {
  return metricPoint(pos);
}

function frameOf(state) {
  return state && state.frame && state.frame.kind === "utm" ? state.frame : null;
}

function gridOf(p, frame) {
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

export function toGrid(state, pos) {
  return gridOf(metricPoint(pos, contextResolver(state)), frameOf(state));
}

function gridLatLon(state, g) {
  const f = frameOf(state);
  if (!f) return null;
  return utmToLatLon(f.zone, f.hemisphere, g.e, g.n);
}

export function describeGrid(state, g) {
  const f = frameOf(state);
  const out = { easting: r2(g.e), northing: r2(g.n), mgrs: null, lat: null, lon: null };
  if (f) {
    const ll = utmToLatLon(f.zone, f.hemisphere, g.e, g.n);
    out.mgrs = utmToMgrs({ zone: f.zone, hemisphere: f.hemisphere, eastingM: g.e, northingM: g.n, band: latitudeBand(ll.lat) }, 1);
    out.lat = ll.lat;
    out.lon = ll.lon;
  }
  return out;
}

function deriveFrame(state, pos, contexts = [], units = []) {
  if (pos === null || pos === undefined) return null;
  const context = contextResolver(state, contexts, units);
  try {
    const p = metricPoint(pos, context, true);
    if (p.kind !== "utm") return null;
    let hemisphere = p.hemisphere;
    if (hemisphere === null) {
      const active = resolveBattleFrame({ required: false });
      if (active && active.zone === p.zone && serialFrame(active)) hemisphere = active.hemisphere;
      else return null;
    }
    const resolved = resolveBattleFrame({
      opts: { frame: { kind: "utm", zone: p.zone, hemisphere } },
      required: false,
    });
    const plain = serialFrame(resolved);
    return plain ?? { kind: "utm", zone: p.zone, hemisphere };
  } catch {
    return null; /* не геопривязано */
  }
}

function adoptFrame(state, pos, contexts = [], units = []) {
  if (state.frame || pos === null || pos === undefined) return;
  const f = deriveFrame(state, pos, contexts, units);
  if (f) state.frame = f;
}

function dist(a, b) { return Math.hypot(a.e - b.e, a.n - b.n); }

export function unitPosition(u) {
  if (!u) return null;
  for (const k of ["position", "pos"]) if (u[k] !== undefined && u[k] !== null) return u[k];
  if (typeof u.mgrs === "string") return u.mgrs;
  if (u.pose) return u.pose;
  if (isNum(u.lat) && isNum(u.lon)) return { lat: u.lat, lon: u.lon };
  if (isNum(u.easting) && isNum(u.northing)) return u;
  if (isNum(u.x) && isNum(u.y)) return { x: u.x, y: u.y };
  return null;
}

function explicitSoldierPosition(s) {
  if (!s) return null;
  for (const k of ["combatPosition", "position", "pos"]) {
    const p = s[k];
    if (p && typeof p === "object" && (
      (isNum(p.lat) && isNum(p.lon)) ||
      typeof p.mgrs === "string" ||
      p.utm ||
      (isNum(p.easting) && isNum(p.northing)) ||
      (isNum(p.eastingM) && isNum(p.northingM)) ||
      (isNum(p.x) && isNum(p.y))
    )) return p;
    if (typeof p === "string") return p;
  }
  if (typeof s.mgrs === "string") return s.mgrs;
  if (isNum(s.lat) && isNum(s.lon)) return { lat: s.lat, lon: s.lon };
  if (isNum(s.easting) && isNum(s.northing)) return { easting: s.easting, northing: s.northing };
  if (isNum(s.x) && isNum(s.y)) return { x: s.x, y: s.y };
  return null;
}

export function listUnitSoldiers(unit) {
  if (!unit || typeof unit !== "object") return [];
  for (const key of ["soldiers", "roster", "personnel"]) {
    const arr = unit[key];
    if (Array.isArray(arr)) return arr.filter((s) => s && typeof s === "object");
  }
  return [];
}

// ---------------------------------------------------------------------------
// Геометрия отрезков
// ---------------------------------------------------------------------------

function pointSegmentDistance(p, a, b) {
  const dx = b.e - a.e;
  const dy = b.n - a.n;
  const L2 = dx * dx + dy * dy;
  let t = L2 > 0 ? ((p.e - a.e) * dx + (p.n - a.n) * dy) / L2 : 0;
  t = clamp(t, 0, 1);
  return Math.hypot(p.e - (a.e + t * dx), p.n - (a.n + t * dy));
}

function orient(a, b, c) { return (b.e - a.e) * (c.n - a.n) - (b.n - a.n) * (c.e - a.e); }

function segmentsIntersect(a, b, c, d) {
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) return true;
  const on = (p, q, r) => Math.abs(orient(p, q, r)) < 1e-9 && Math.min(p.e, q.e) - 1e-9 <= r.e && r.e <= Math.max(p.e, q.e) + 1e-9
    && Math.min(p.n, q.n) - 1e-9 <= r.n && r.n <= Math.max(p.n, q.n) + 1e-9;
  return on(a, b, c) || on(a, b, d) || on(c, d, a) || on(c, d, b);
}

function segmentSegmentDistance(a, b, c, d) {
  if (segmentsIntersect(a, b, c, d)) return 0;
  return Math.min(pointSegmentDistance(a, c, d), pointSegmentDistance(b, c, d), pointSegmentDistance(c, a, b), pointSegmentDistance(d, a, b));
}

function pointInPolygon(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].e, yi = poly[i].n, xj = poly[j].e, yj = poly[j].n;
    if ((yi > p.n) !== (yj > p.n) && p.e < ((xj - xi) * (p.n - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Длина части отрезка a→b внутри круга (c, r). */
function segmentCircleLength(a, b, c, r) {
  const dx = b.e - a.e, dy = b.n - a.n;
  const L = Math.hypot(dx, dy);
  if (L < 1e-9) return 0;
  const fx = a.e - c.e, fy = a.n - c.n;
  const A = dx * dx + dy * dy;
  const B = 2 * (fx * dx + fy * dy);
  const C = fx * fx + fy * fy - r * r;
  const disc = B * B - 4 * A * C;
  if (disc < 0) return 0;
  const sq = Math.sqrt(disc);
  const t1 = clamp((-B - sq) / (2 * A), 0, 1);
  const t2 = clamp((-B + sq) / (2 * A), 0, 1);
  return Math.max(0, t2 - t1) * L;
}

/** Параметр t ∈ [0,1] первого входа отрезка a→b в круг, либо null. */
function segmentCircleEntry(a, b, c, r) {
  const dx = b.e - a.e, dy = b.n - a.n;
  const fx = a.e - c.e, fy = a.n - c.n;
  if (fx * fx + fy * fy <= r * r) return 0;
  const A = dx * dx + dy * dy;
  if (A < 1e-12) return null;
  const B = 2 * (fx * dx + fy * dy);
  const C = fx * fx + fy * fy - r * r;
  const disc = B * B - 4 * A * C;
  if (disc < 0) return null;
  const t = (-B - Math.sqrt(disc)) / (2 * A);
  return t >= 0 && t <= 1 ? t : null;
}

function lerp(a, b, t) { return { e: a.e + (b.e - a.e) * t, n: a.n + (b.n - a.n) * t }; }

// ---------------------------------------------------------------------------
// Грунт
// ---------------------------------------------------------------------------

// Множитель скорости отрывки по классу грунта театра.
export const SOIL_DIG_RATES = Object.freeze({ ...engineeringRules.soilDigRates.classes });

export const SEASON_DIG_RATES = Object.freeze({ dry: 1.0, wet_rasputitsa: 0.85, frozen: 0.45 });

const SOIL_ALIASES = {
  песок: "sand", суглинок: "loam", глина: "clay", каменистый: "rocky", скальный: "rocky",
  мёрзлый: "frozen", мерзлый: "frozen", город: "urban", бетон: "concrete",
};

export function soilDigRate(soilClass, season = "dry") {
  let k = soilClass ? String(soilClass).toLowerCase().trim() : "gray_forest_loam";
  k = SOIL_ALIASES[k] || k;
  let base = SOIL_DIG_RATES[k];
  if (base === undefined) {
    if (k.includes("sand")) base = 1.25;
    else if (k.includes("rock")) base = 0.4;
    else if (k.includes("urban") || k.includes("concrete")) base = 0.3;
    else if (k.includes("clay")) base = 0.78;
    else if (k.includes("marsh") || k.includes("saline")) base = 0.55;
    else base = 1.0;
  }
  const seasonMult = SEASON_DIG_RATES[season] ?? 1.0;
  return { soilClass: k, baseRate: base, season, seasonMult, rate: r3(base * seasonMult) };
}

function suppliedTerrainSoil(ll, contexts) {
  for (const c of contexts) {
    if (!c || typeof c !== "object") continue;
    const envs = [c.terrainEnv, c.battleTerrainEnv, c.env, c.maneuverEnv, c.terrain];
    if (typeof c.soilAt === "function") envs.unshift(c);
    for (const env of envs) {
      if (!env || typeof env !== "object") continue;
      try {
        let v = null;
        if (ll && typeof env.soilAt === "function") v = env.soilAt(ll.lat, ll.lon);
        if (v == null && typeof env.soilClass === "string") v = env.soilClass;
        const soilClass = typeof v === "string" ? v : v?.soilClass;
        if (typeof soilClass === "string" && soilClass) {
          const out = { soilClass, source: "battle_terrain" };
          if (v && typeof v === "object" && v.soilClassRu) out.soilClassRu = v.soilClassRu;
          return out;
        }
      } catch { /* следующий источник грунта */ }
    }
  }
  return null;
}

function lookupSoil(state, g, override, contexts = []) {
  if (override) return { soilClass: String(override), source: "override" };
  const ll = gridLatLon(state, g);
  const supplied = suppliedTerrainSoil(ll, [state, ...contexts]);
  if (supplied) return supplied;
  if (ll) {
    try {
      // Региональный набор применяется только внутри своего покрытия.
      if (inTheater(ll.lat, ll.lon)) {
        const s = getSoilAtLatLon(ll.lat, ll.lon);
        return { soilClass: s.soilClass, soilClassRu: s.soilClassRu, source: "theater_soil_map" };
      }
    } catch { /* офлайн-набор недоступен */ }
  }
  return { soilClass: engineeringRules.soilDigRates?.defaultSoilClass ?? "gray_forest_loam", source: "default" };
}

// ---------------------------------------------------------------------------
// Фортификация
// ---------------------------------------------------------------------------

export const FORTIFICATION_STAGES = Object.freeze(["none", "hasty", "standing_trench", "overhead_cover"]);

export const FORTIFICATION_STAGE_INFO = Object.freeze({
  none: Object.freeze({ id: "none", nameRu: "без укрытия", threshold: 0, posture: null, cover: "open", overheadCover: false, fragmentMultiplier: 1.0 }),
  hasty: Object.freeze({ id: "hasty", nameRu: "ячейка для стрельбы лёжа", threshold: 25, posture: "prone", cover: "fold", overheadCover: false, fragmentMultiplier: 0.6 }),
  standing_trench: Object.freeze({ id: "standing_trench", nameRu: "окоп полного профиля", threshold: 60, posture: "dug_in", cover: "trench", overheadCover: false, fragmentMultiplier: 0.3 }),
  overhead_cover: Object.freeze({ id: "overhead_cover", nameRu: "перекрытая щель", threshold: 100, posture: "dug_in", cover: "dugout", overheadCover: true, fragmentMultiplier: 0.12 }),
});

// Прирост прогресса (0..100) за ход для пехотного отделения в эталонном суглинке.
export const DIG_PROGRESS_PER_TURN = 14;
export const DIGGING_SUPPRESSION_HALT_THRESHOLD = 70;
export const DEFAULT_TRENCH_COVER_DISTANCE_M = 10;

function stageForProgress(p) {
  let st = "none";
  for (const s of FORTIFICATION_STAGES) if (p >= FORTIFICATION_STAGE_INFO[s].threshold) st = s;
  return st;
}

function log(state, turn, type, text, extra = {}) {
  const entry = { turn, type, text, ...extra };
  state.logEntries.push(entry);
  return entry;
}

function fmtPoint(p) {
  if (!p) return "—";
  return p.mgrs ? p.mgrs : "E" + Math.round(p.easting) + " N" + Math.round(p.northing);
}

function rngFor(state, rng) {
  if (rng && typeof rng.next === "function") return { rng, external: true };
  const snap = state.rng || { seed: 1 };
  return { rng: createRng(snap.seed ?? 1, snap.state, snap.calls ?? 0), external: false };
}
function saveRng(state, holder) { if (!holder.external) state.rng = holder.rng.getState(); }

/**
 * createEngineeringState({ seed, turn, season, frame, state, env, unit })
 */
export function createEngineeringState(opts = {}) {
  const seed = opts.seed ?? 1;
  const initialFrame = opts.frame || opts.aoGridFrame || opts.state || opts.env || opts.unit
    ? (declaredContext([
        { frame: opts.frame, aoGridFrame: opts.aoGridFrame },
        opts.env,
        opts.state,
      ]) ?? unitContext(opts.unit))
    : null;
  return {
    contractVersion: ENGINEERING_CONTRACT_VERSION,
    kind: "mgrs_engineering",
    turn: isNum(opts.turn) ? opts.turn : 0,
    season: opts.season ?? "dry",
    seed,
    rng: createRng(seed).getState(),
    frame: initialFrame,
    fortifications: [],
    minefields: [],
    breaches: [],
    obstacles: [],
    nextId: 1,
    logEntries: [],
  };
}

function fortProgressView(f) {
  return { stage: f.stage, progress: r1(f.progress) };
}

/**
 * startDigging(state, spec, unit?)
 * spec: { unitId?, position?, soilClass?, season?, targetStage?, engineerSupport?, radiusM?, applyToUnit = true }
 */
function pointXY(p) {
  if (!p || typeof p !== "object") return null;
  if (isNum(p.x) && isNum(p.y)) return { x: p.x, y: p.y };
  if (isNum(p.e) && isNum(p.n)) return { x: p.e, y: p.n };
  if (isNum(p.easting) && isNum(p.northing)) return { x: p.easting, y: p.northing };
  if (isNum(p.eastingM) && isNum(p.northingM)) return { x: p.eastingM, y: p.northingM };
  return null;
}

/**
 * Точное евклидово расстояние (м) от точки pos до ближайшей точки на ломаной line.
 * pos: { x, y } | { e, n } | { easting, northing } | MGRS/lat-lon (если передан state в 3-м аргументе).
 * line: [{ x, y }, ...] (не менее 1 точки).
 */
export function pointToPolylineDistanceM(pos, line, state = null) {
  if (!Array.isArray(line) || line.length === 0) return Infinity;
  let p = pointXY(pos);
  if (!p) {
    try {
      const g = state ? toGrid(state, pos) : toMetricPoint(pos);
      p = { x: g.e ?? g.easting, y: g.n ?? g.northing };
    } catch {
      return Infinity;
    }
  }
  const pts = [];
  for (const v of line) {
    let q = pointXY(v);
    if (!q && state) {
      try { const g = toGrid(state, v); q = { x: g.e, y: g.n }; } catch { q = null; }
    }
    if (q) pts.push(q);
  }
  if (!pts.length) return Infinity;
  if (pts.length === 1) return Math.hypot(p.x - pts[0].x, p.y - pts[0].y);
  let best = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const vx = b.x - a.x;
    const vy = b.y - a.y;
    const len2 = vx * vx + vy * vy;
    let d;
    if (len2 <= 1e-12) {
      d = Math.hypot(p.x - a.x, p.y - a.y);
    } else {
      const t = clamp(((p.x - a.x) * vx + (p.y - a.y) * vy) / len2, 0, 1);
      d = Math.hypot(p.x - (a.x + t * vx), p.y - (a.y + t * vy));
    }
    if (d < best) best = d;
  }
  return best;
}

function polylineLengthM(line) {
  if (!Array.isArray(line) || line.length < 2) return 0;
  let sum = 0;
  for (let i = 0; i < line.length - 1; i++) {
    sum += Math.hypot(line[i + 1].x - line[i].x, line[i + 1].y - line[i].y);
  }
  return sum;
}

function normalizeFacingDeg(v) {
  if (!isNum(v)) return 0;
  return ((v % 360) + 360) % 360;
}

/**
 * Единое правило определения направления фронта отделения (градусы, 0° = север, по часовой).
 * Порядок приоритета: spec.facingDeg/azimuthDeg → unit.facingDeg → sectorBearingDeg →
 * actionHeadingDeg → headingDeg → ambushSector / observationSector / reconSector / sector
 * (bearingDeg или azimuthDeg) → bearingDeg → 270 для rf, 90 для остальных.
 */
export function resolveSquadFrontDeg(unit, spec = null) {
  const candidates = [
    spec?.facingDeg,
    spec?.azimuthDeg,
    unit?.facingDeg,
    unit?.sectorBearingDeg,
    unit?.actionHeadingDeg,
    unit?.headingDeg,
    unit?.ambushSector?.bearingDeg,
    unit?.ambushSector?.azimuthDeg,
    unit?.observationSector?.bearingDeg,
    unit?.observationSector?.azimuthDeg,
    unit?.reconSector?.bearingDeg,
    unit?.reconSector?.azimuthDeg,
    unit?.sector?.bearingDeg,
    unit?.sector?.azimuthDeg,
    unit?.bearingDeg,
  ];
  for (const c of candidates) {
    if (isNum(c)) return normalizeFacingDeg(c);
  }
  return unit?.side === "rf" ? 270 : 90;
}

/**
 * Назначенный сектор / фронт подразделения по тому же списку приоритетов, что и resolveSquadFrontDeg,
 * но без значений по умолчанию: null, если ни одно поле направления не задано.
 */
export function resolveAssignedSquadFrontDeg(unit, spec = null) {
  const candidates = [
    spec?.facingDeg,
    spec?.azimuthDeg,
    unit?.facingDeg,
    unit?.sectorBearingDeg,
    unit?.actionHeadingDeg,
    unit?.headingDeg,
    unit?.ambushSector?.bearingDeg,
    unit?.ambushSector?.azimuthDeg,
    unit?.observationSector?.bearingDeg,
    unit?.observationSector?.azimuthDeg,
    unit?.reconSector?.bearingDeg,
    unit?.reconSector?.azimuthDeg,
    unit?.sector?.bearingDeg,
    unit?.sector?.azimuthDeg,
    unit?.bearingDeg,
  ];
  for (const c of candidates) {
    if (isNum(c)) return normalizeFacingDeg(c);
  }
  return null;
}

function aliveSoldierGridPoints(state, unit) {
  if (!unit) return [];
  const pts = [];
  for (const s of listUnitSoldiers(unit)) {
    if (!s || s.alive === false || s.evacuated || soldierDead(s)) continue;
    const raw = explicitSoldierPosition(s);
    if (!raw) continue;
    try {
      pts.push(toGrid(state, raw));
    } catch { /* позиция бойца не разобрана */ }
  }
  return pts;
}

/**
 * Если живые бойцы стоят вытянутой линией, возвращает ось линии { ux, uy, cx, cy, minProj, maxProj, spanM },
 * иначе null.
 */
function detectElongatedSoldierLine(pts) {
  if (!Array.isArray(pts) || pts.length < 2) return null;
  let cx = 0, cy = 0;
  for (const p of pts) { cx += p.e; cy += p.n; }
  cx /= pts.length;
  cy /= pts.length;
  let cxx = 0, cyy = 0, cxy = 0;
  for (const p of pts) {
    const de = p.e - cx;
    const dn = p.n - cy;
    cxx += de * de;
    cyy += dn * dn;
    cxy += de * dn;
  }
  cxx /= pts.length;
  cyy /= pts.length;
  cxy /= pts.length;
  const tr = cxx + cyy;
  if (tr < 1e-6) return null;
  const diff = cxx - cyy;
  const disc = Math.hypot(diff, 2 * cxy);
  const lambda1 = (tr + disc) / 2;
  const lambda2 = Math.max(0, (tr - disc) / 2);
  if (lambda1 <= 1e-6) return null;
  if (lambda2 > 1e-6 && lambda1 / lambda2 < 3.0) return null;
  let ux, uy;
  if (Math.abs(cxy) > 1e-9) {
    const vx = lambda1 - cyy;
    const vy = cxy;
    const norm = Math.hypot(vx, vy);
    ux = vx / norm;
    uy = vy / norm;
  } else if (cxx >= cyy) {
    ux = 1; uy = 0;
  } else {
    ux = 0; uy = 1;
  }
  let minProj = Infinity, maxProj = -Infinity;
  for (const p of pts) {
    const pr = (p.e - cx) * ux + (p.n - cy) * uy;
    if (pr < minProj) minProj = pr;
    if (pr > maxProj) maxProj = pr;
  }
  const spanM = maxProj - minProj;
  if (spanM < 8) return null;
  return { ux, uy, cx, cy, minProj, maxProj, spanM };
}

function buildFortLine(state, g, spec, unit) {
  const hasExplicitFacing = isNum(spec?.facingDeg) || isNum(spec?.azimuthDeg);
  let facingDeg = resolveSquadFrontDeg(unit, spec);
  const rawLine = Array.isArray(spec.line) && spec.line.length >= 2
    ? spec.line
    : (Array.isArray(spec.polyline) && spec.polyline.length >= 2 ? spec.polyline : null);
  let line;
  if (rawLine) {
    line = rawLine.map((pt) => {
      const xy = pointXY(pt);
      const gp = xy ? { e: xy.x, n: xy.y } : toGrid(state, pt);
      const desc = describeGrid(state, gp);
      return { x: r2(gp.e), y: r2(gp.n), ...desc };
    });
  } else {
    const activeSoldiers = unit ? listUnitSoldiers(unit).filter((s) => s && s.alive !== false && !s.evacuated).length : 0;
    const targetLen = isNum(spec.lengthM) && spec.lengthM > 0
      ? spec.lengthM
      : (activeSoldiers > 0 ? Math.max(30, activeSoldiers * 10) : 90);
    const coverDist = isNum(spec.coverDistanceM) && spec.coverDistanceM > 0 ? spec.coverDistanceM : DEFAULT_TRENCH_COVER_DISTANCE_M;
    const soldierAxis = !hasExplicitFacing ? detectElongatedSoldierLine(aliveSoldierGridPoints(state, unit)) : null;

    if (soldierAxis) {
      const { ux, uy, cx, cy, minProj, maxProj, spanM } = soldierAxis;
      // Выбираем нормаль к линии бойцов в сторону фронта отделения.
      const frontRad = (facingDeg * Math.PI) / 180;
      const fx = Math.sin(frontRad);
      const fy = Math.cos(frontRad);
      const n1x = -uy, n1y = ux;
      const n2x = uy, n2y = -ux;
      const dot1 = n1x * fx + n1y * fy;
      const dot2 = n2x * fx + n2y * fy;
      const nx = dot1 >= dot2 ? n1x : n2x;
      const ny = dot1 >= dot2 ? n1y : n2y;
      facingDeg = normalizeFacingDeg((Math.atan2(nx, ny) * 180) / Math.PI);

      // Проводим линию вдоль оси бойцов через позицию отделения или рядом с ней (<= 0.4 * coverDist),
      // чтобы укрытие сохранялось для позиции отделения.
      const offPerp = (cx - g.e) * nx + (cy - g.n) * ny;
      const clampedPerp = clamp(offPerp, -coverDist * 0.4, coverDist * 0.4);
      const offAlong = (cx - g.e) * ux + (cy - g.n) * uy;
      const baseE = g.e + nx * clampedPerp;
      const baseN = g.n + ny * clampedPerp;

      const finalLen = isNum(spec.lengthM) && spec.lengthM > 0 ? spec.lengthM : Math.max(targetLen, spanM + 10);
      const half = finalLen / 2;
      // Центрируем по проекции бойцов, но гарантируем, что проекция g (0) лежит внутри отрезка.
      let t0 = offAlong - half;
      let t1 = offAlong + half;
      if (t0 > 0) { t1 -= t0; t0 = 0; }
      if (t1 < 0) { t0 -= t1; t1 = 0; }
      if (!isNum(spec.lengthM)) {
        t0 = Math.min(t0, offAlong + minProj - 5);
        t1 = Math.max(t1, offAlong + maxProj + 5);
      }
      const p0 = { e: baseE + ux * t0, n: baseN + uy * t0 };
      const p1 = { e: baseE + ux * t1, n: baseN + uy * t1 };
      line = [
        { x: r2(p0.e), y: r2(p0.n), ...describeGrid(state, p0) },
        { x: r2(p1.e), y: r2(p1.n), ...describeGrid(state, p1) },
      ];
    } else {
      const half = targetLen / 2;
      // Фронт обороны смотрит по facingDeg (0° = север, +y), линия окопа перпендикулярна (+90° -> при 0° горизонтально вдоль X).
      const perpRad = ((facingDeg + 90) % 360) * Math.PI / 180;
      const dx = Math.sin(perpRad) * half;
      const dy = Math.cos(perpRad) * half;
      const p0 = { e: g.e - dx, n: g.n - dy };
      const p1 = { e: g.e + dx, n: g.n + dy };
      line = [
        { x: r2(p0.e), y: r2(p0.n), ...describeGrid(state, p0) },
        { x: r2(p1.e), y: r2(p1.n), ...describeGrid(state, p1) },
      ];
    }
  }
  const lengthM = r1(polylineLengthM(line));
  return { line, facingDeg: r1(facingDeg), lengthM };
}

function fortCoverThresholdM(f) {
  if (Array.isArray(f?.line) && f.line.length >= 2) {
    return isNum(f.coverDistanceM) && f.coverDistanceM > 0 ? f.coverDistanceM : DEFAULT_TRENCH_COVER_DISTANCE_M;
  }
  return f?.radiusM || 30;
}

function distanceToFortificationM(state, f, pos) {
  const g = toGrid(state, pos);
  if (Array.isArray(f?.line) && f.line.length >= 2) {
    return pointToPolylineDistanceM({ x: g.e, y: g.n }, f.line, state);
  }
  return dist({ e: f.position.easting, n: f.position.northing }, g);
}

export function startDigging(state, spec = {}, unit = null) {
  const u = unit || (spec && spec.soldiers ? spec : null);
  const unitId = spec.unitId ?? u?.id ?? null;
  const posRaw = spec.position ?? (u ? unitPosition(u) : null) ?? (unitPosition(spec) !== spec ? unitPosition(spec) : null);
  if (posRaw === null || posRaw === undefined) return { ok: false, reason: "Не указана позиция для отрывки." };
  adoptFrame(state, posRaw, [spec], [u]);
  const g = toGrid(state, posRaw);
  const coverDistanceM = isNum(spec.coverDistanceM) && spec.coverDistanceM > 0 ? spec.coverDistanceM : DEFAULT_TRENCH_COVER_DISTANCE_M;
  let f = state.fortifications.find((x) => {
    const d = distanceToFortificationM(state, x, g);
    if (d > fortCoverThresholdM(x)) return false;
    return unitId === null || x.unitId === unitId;
  });
  if (f && f.active) return { ok: true, alreadyDigging: true, fortification: clone(f) };
  const soilContexts = [];
  if (u && typeof u === "object") {
    soilContexts.push({ terrainEnv: u.terrainEnv, battleTerrainEnv: u.battleTerrainEnv, env: u.env, terrain: u.terrain });
  }
  soilContexts.unshift({ terrainEnv: spec.terrainEnv, battleTerrainEnv: spec.battleTerrainEnv, env: spec.env, terrain: spec.terrain });
  const soil = lookupSoil(state, g, spec.soilClass ?? spec.soil ?? null, soilContexts);
  const season = spec.season ?? state.season ?? "dry";
  const rate = soilDigRate(soil.soilClass, season);
  const geom = buildFortLine(state, g, spec, u);
  if (!f) {
    f = {
      id: spec.id ?? "fort_" + state.nextId++,
      unitId,
      side: spec.side ?? u?.side ?? null,
      position: describeGrid(state, g),
      line: geom.line,
      facingDeg: geom.facingDeg,
      lengthM: geom.lengthM,
      coverDistanceM,
      radiusM: spec.radiusM ?? coverDistanceM,
      soilClass: soil.soilClass,
      soilClassRu: soil.soilClassRu ?? soil.soilClass,
      soilSource: soil.source ?? null,
      season,
      digRate: r3(rate.rate ?? rate),
      engineerSupport: Boolean(spec.engineerSupport),
      targetStage: FORTIFICATION_STAGES.includes(spec.targetStage) ? spec.targetStage : "overhead_cover",
      stage: stageForProgress(isNum(spec.initialProgress) ? clamp(spec.initialProgress, 0, 100) : 0),
      progress: isNum(spec.initialProgress) ? clamp(spec.initialProgress, 0, 100) : 0,
      active: true,
      startedTurn: state.turn,
      completedTurn: null,
      applyToUnit: spec.applyToUnit !== false,
    };
    state.fortifications.push(f);
  } else {
    f.active = true;
    f.season = season;
    f.digRate = r3(rate);
    if (spec.targetStage && FORTIFICATION_STAGES.includes(spec.targetStage)) f.targetStage = spec.targetStage;
    if (spec.engineerSupport !== undefined) f.engineerSupport = Boolean(spec.engineerSupport);
  }
  log(state, state.turn, "digging_started",
    "Инженерное обеспечение: подразделение " + (unitId ?? "—") + " приступило к отрывке позиции (" + f.id + ", фронт " + Math.round(f.lengthM) + " м) в " + f.position.mgrs
    + " (грунт: " + (soil.soilClassRu ?? soil.soilClass) + ", коэффициент отрывки " + f.digRate + ").",
    { fortificationId: f.id, unitId });
  return { ok: true, fortification: clone(f) };
}

function applyFortToUnit(f, unit) {
  if (!unit || !f.applyToUnit) return;
  const info = FORTIFICATION_STAGE_INFO[f.stage];
  unit.fortification = { id: f.id, stage: f.stage, progress: r1(f.progress), overheadCover: info.overheadCover };
  if (f.stage === "none") return;
  if (f.stage === "standing_trench" || f.stage === "overhead_cover") {
    unit.dugIn = true;
    unit.posture = "dug_in";
  }
  unit.cover = info.cover;
  unit.overheadCover = info.overheadCover;
  for (const s of listUnitSoldiers(unit)) {
    if (s.alive === false || s.evacuated) continue;
    if (info.posture) {
      s.posture = info.posture;
      if (s.physics && typeof s.physics === "object") s.physics.posture = info.posture;
    }
    s.cover = info.cover;
    s.overheadCover = info.overheadCover;
    s.fortificationStage = f.stage;
  }
}

function clearFortFromUnit(f, unit) {
  if (!unit) return;
  if (unit.fortification && unit.fortification.id === f.id) unit.fortification = null;
  if (unit.dugIn) unit.dugIn = false;
  if (unit.posture === "dug_in") unit.posture = "prone";
  if (unit.fortificationStage && unit.fortificationStage !== "none") unit.fortificationStage = "none";
  if (unit.cover === "trench" || unit.cover === "overhead_cover" || unit.cover === "hasty") unit.cover = "open";
  if (unit.overheadCover) unit.overheadCover = false;
  for (const s of listUnitSoldiers(unit)) {
    if (!s || s.alive === false || s.evacuated) continue;
    if (s.fortificationStage && s.fortificationStage !== "none") s.fortificationStage = "none";
    if (s.posture === "dug_in") {
      s.posture = "prone";
      if (s.physics && typeof s.physics === "object") s.physics.posture = "prone";
    }
    if (s.overheadCover) s.overheadCover = false;
  }
}

function unitSuppressionOf(unit, opts = {}) {
  const uid = unit?.id ?? null;
  if (uid !== null && opts?.suppressionByUnit && isNum(opts.suppressionByUnit[uid])) {
    return clamp(opts.suppressionByUnit[uid], 0, 100);
  }
  if (isNum(opts?.suppression)) return clamp(opts.suppression, 0, 100);
  if (!unit) return 0;
  let sup = isNum(unit.suppression) ? unit.suppression : 0;
  for (const s of listUnitSoldiers(unit)) {
    if (!s || s.alive === false || s.evacuated) continue;
    const ps = s.statuses?.suppression;
    if (isNum(ps) && ps > sup) sup = ps;
  }
  return clamp(sup, 0, 100);
}

function unitUnderFireOf(unit, opts = {}) {
  const uid = unit?.id ?? null;
  if (uid !== null && opts?.underFireByUnit && typeof opts.underFireByUnit[uid] === "boolean") {
    return opts.underFireByUnit[uid];
  }
  if (typeof opts?.underFire === "boolean") return opts.underFire;
  if (!unit) return false;
  return Boolean(unit.underFireThisTurn || unit.underFire);
}

/** Один ход отрывки для всех активных позиций. units — подразделения для обновления укрытия. */
export function advanceDigging(state, units = [], opts = {}) {
  const events = [];
  const byId = new Map();
  for (const u of units || []) if (u && u.id !== undefined) byId.set(u.id, u);
  for (const f of state.fortifications) {
    if (!f.active) continue;
    const target = FORTIFICATION_STAGE_INFO[f.targetStage]?.threshold ?? 100;
    if (f.progress >= target) { f.active = false; continue; }
    const unit = f.unitId !== null ? byId.get(f.unitId) : null;
    if (unit && unit.alive === false) continue;

    // Если подразделение покинуло радиус фортификации — отрывка останавливается, сооружение остаётся на местности.
    if (unit) {
      const upos = unitPosition(unit);
      if (upos) {
        try {
          const d = distanceToFortificationM(state, f, upos);
          if (d > fortCoverThresholdM(f)) {
            f.active = false;
            f.pausedBySuppression = false;
            clearFortFromUnit(f, unit);
            log(state, state.turn, "digging_abandoned",
              "Инженерное обеспечение: подразделение " + (f.unitId ?? "—") + " покинуло позицию (" + Math.round(d) + " м от фортификации " + f.id + ") — отрывка остановлена, сооружение осталось на местности.",
              { fortificationId: f.id, unitId: f.unitId, distanceM: r1(d) });
            events.push({ fortificationId: f.id, unitId: f.unitId, ...fortProgressView(f), stageChanged: false, abandoned: true, delta: 0 });
            continue;
          }
        } catch { /* позиция не разобрана */ }
      }
    }

    const underFire = unitUnderFireOf(unit, opts);
    const suppression = unitSuppressionOf(unit, opts);

    // Тяжёлое подавление (>= 70): бойцы прижаты и не могут копать — пауза без сброса статуса digging.
    if (suppression >= DIGGING_SUPPRESSION_HALT_THRESHOLD) {
      f.pausedBySuppression = true;
      log(state, state.turn, "digging_paused_suppression",
        "Инженерное обеспечение: подразделение " + (f.unitId ?? "—") + " прижато тяжёлым подавлением (" + Math.round(suppression) + ") — отрывка приостановлена на этот ход (прогресс " + Math.round(f.progress) + "%).",
        { fortificationId: f.id, unitId: f.unitId, suppression: r1(suppression) });
      events.push({
        fortificationId: f.id,
        unitId: f.unitId,
        ...fortProgressView(f),
        stageChanged: false,
        delta: 0,
        paused: true,
        pauseReason: "heavy_suppression",
        underFire,
        suppression: r1(suppression),
      });
      continue;
    }

    f.pausedBySuppression = false;
    let mult = f.digRate;
    if (f.engineerSupport) mult *= 1.6;
    if (opts.engineerSupport && f.unitId && opts.engineerSupport === f.unitId) mult *= 1.6;
    if (underFire) mult *= 0.5;
    if (suppression > 0) {
      const supFactor = clamp(1 - (suppression / DIGGING_SUPPRESSION_HALT_THRESHOLD) * 0.65, 0.2, 1);
      mult *= supFactor;
    }
    const before = f.stage;
    const prevProgress = f.progress;
    f.progress = clamp(f.progress + DIG_PROGRESS_PER_TURN * mult, 0, target);
    const delta = r1(f.progress - prevProgress);
    f.stage = stageForProgress(f.progress);
    if (unit) applyFortToUnit(f, unit);
    const ev = {
      fortificationId: f.id,
      unitId: f.unitId,
      ...fortProgressView(f),
      stageChanged: before !== f.stage,
      delta,
      paused: false,
      underFire,
      suppression: r1(suppression),
    };
    events.push(ev);
    if (before !== f.stage) {
      log(state, state.turn, "fortification_stage",
        "Инженерное обеспечение: подразделение " + (f.unitId ?? "—") + " — готово: " + FORTIFICATION_STAGE_INFO[f.stage].nameRu
        + " (прогресс " + Math.round(f.progress) + "%).",
        { fortificationId: f.id, unitId: f.unitId });
    }
    if (f.progress >= target) {
      f.active = false;
      f.completedTurn = state.turn;
      log(state, state.turn, "digging_completed",
        "Инженерное обеспечение: подразделение " + (f.unitId ?? "—") + " завершило оборудование позиции: " + FORTIFICATION_STAGE_INFO[f.stage].nameRu + ".",
        { fortificationId: f.id, unitId: f.unitId });
    }
  }
  return events;
}

const STAGE_RANK = Object.freeze({ none: 0, hasty: 1, standing_trench: 2, overhead_cover: 3 });

/**
 * Укрытие фортификации в точке или для подразделения.
 * Всегда проверяет физическую дистанцию d <= radiusM (фортификация привязана к координатам на карте,
 * а не к unitId — покинув радиус, подразделение теряет бонус, а любое вошедшее подразделение его получает).
 */
export function getFortificationCoverAt(state, posOrUnit) {
  const none = {
    found: false, stage: "none", progress: 0, posture: null, cover: "open", overheadCover: false,
    dugIn: false, fragmentMultiplier: 1, suppressionMultiplier: 1, fortificationId: null,
  };
  if (!state || !Array.isArray(state.fortifications) || !state.fortifications.length) return none;
  let pos = null;
  if (typeof posOrUnit === "string") {
    pos = posOrUnit;
  } else if (posOrUnit && typeof posOrUnit === "object") {
    if (posOrUnit.position !== undefined && posOrUnit.position !== null) pos = posOrUnit.position;
    else pos = unitPosition(posOrUnit);
  }
  if (!pos) return none;
  let f = null;
  try {
    let best = null;
    for (const x of state.fortifications) {
      if (!x?.position && !Array.isArray(x?.line)) continue;
      const d = distanceToFortificationM(state, x, pos);
      if (d > fortCoverThresholdM(x)) continue;
      const rank = STAGE_RANK[x.stage] ?? 0;
      if (!best || rank > best.rank || (rank === best.rank && d < best.d)) {
        best = { x, d, rank };
      }
    }
    if (best) f = best.x;
  } catch {
    return none;
  }
  if (!f) return none;
  const info = FORTIFICATION_STAGE_INFO[f.stage];
  return {
    found: true,
    fortificationId: f.id,
    unitId: f.unitId,
    stage: f.stage,
    stageRu: info.nameRu,
    progress: r1(f.progress),
    posture: info.posture,
    cover: info.cover,
    overheadCover: info.overheadCover,
    dugIn: f.stage === "standing_trench" || f.stage === "overhead_cover",
    fragmentMultiplier: info.fragmentMultiplier,
    suppressionMultiplier: f.stage === "overhead_cover" ? 0.3 : f.stage === "standing_trench" ? 0.42 : f.stage === "hasty" ? 0.7 : 1,
    soilClass: f.soilClass,
    distanceM: r1(distanceToFortificationM(state, f, pos)),
    coverDistanceM: fortCoverThresholdM(f),
    lengthM: f.lengthM ?? null,
    facingDeg: f.facingDeg ?? null,
    line: Array.isArray(f.line) ? clone(f.line) : null,
  };
}

// ---------------------------------------------------------------------------
// Минные поля
// ---------------------------------------------------------------------------

export const MINEFIELD_TYPES = Object.freeze({
  ap: Object.freeze({ id: "ap", nameRu: "противопехотное", affectsVehicles: false, affectsInfantry: true }),
  at: Object.freeze({ id: "at", nameRu: "противотанковое", affectsVehicles: true, affectsInfantry: false }),
  mixed: Object.freeze({ id: "mixed", nameRu: "смешанное", affectsVehicles: true, affectsInfantry: true }),
});

function gridPointStored(state, p) { return describeGrid(state, toGrid(state, p)); }

/**
 * placeMinefield(state, spec)
 * spec: { side, mineType | type: "ap"|"at"|"mixed", shape?: "circle"|"strip"|"polygon",
 *         center + radiusM | start + end + widthM | polygon, density = 0.5, detectedBy?, charges? }
 */
export function placeMinefield(state, spec = {}) {
  const side = spec.side ?? "zsu";
  const typeRaw = String(spec.mineType ?? spec.type ?? "mixed").toLowerCase();
  const mineType = MINEFIELD_TYPES[typeRaw] ? typeRaw : "mixed";
  let shape = spec.shape;
  if (!shape) shape = Array.isArray(spec.polygon) ? "polygon" : (spec.start && spec.end) ? "strip" : "circle";
  const mf = {
    id: spec.id ?? "mf_" + state.nextId++,
    side,
    mineType,
    shape,
    density: clamp(isNum(spec.density) ? spec.density : 0.5, 0.05, 1),
    detectedBy: { zsu: side === "zsu", rf: side === "rf", ...(spec.detectedBy || {}) },
    armed: spec.armed !== false,
    breached: false,
    breaches: [],
    remainingCharges: null,
    laidTurn: state.turn,
  };
  mf.detectedBy[side] = true;
  if (shape === "circle") {
    const c = spec.center ?? spec.position ?? spec;
    adoptFrame(state, c);
    mf.center = gridPointStored(state, c);
    mf.radiusM = isNum(spec.radiusM) ? spec.radiusM : isNum(spec.radius) ? spec.radius : 50;
  } else if (shape === "strip") {
    adoptFrame(state, spec.start);
    mf.start = gridPointStored(state, spec.start);
    mf.end = gridPointStored(state, spec.end);
    mf.widthM = isNum(spec.widthM) ? spec.widthM : isNum(spec.width) ? spec.width : 40;
  } else if (shape === "polygon") {
    if (!Array.isArray(spec.polygon) || spec.polygon.length < 3) throw new RangeError("polygon minefield needs >= 3 points");
    adoptFrame(state, spec.polygon[0]);
    mf.polygon = spec.polygon.map((p) => gridPointStored(state, p));
  } else {
    throw new RangeError("Unknown minefield shape: " + shape);
  }
  const area = minefieldArea(mf);
  mf.areaM2 = r1(area);
  mf.remainingCharges = isNum(spec.charges) ? spec.charges : Math.max(1, Math.round((area / 100) * mf.density * (mineType === "ap" ? 4 : 1)));
  state.minefields.push(mf);
  log(state, state.turn, "minefield_placed",
    "Инженерное обеспечение: установлено " + MINEFIELD_TYPES[mineType].nameRu + " минное поле " + mf.id + " ("
    + (shape === "circle" ? "круговое, радиус " + mf.radiusM + " м" : shape === "strip" ? "полоса шириной " + mf.widthM + " м" : "полигон")
    + "), плотность " + mf.density + ".",
    { minefieldId: mf.id, side });
  return clone(mf);
}

function gp(p) { return { e: p.easting, n: p.northing }; }

function minefieldArea(mf) {
  if (mf.shape === "circle") return Math.PI * mf.radiusM ** 2;
  if (mf.shape === "strip") return dist(gp(mf.start), gp(mf.end)) * mf.widthM;
  const poly = mf.polygon.map(gp);
  let a = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) a += (poly[j].e + poly[i].e) * (poly[j].n - poly[i].n);
  return Math.abs(a / 2);
}

function pointInMinefield(mf, p) {
  if (mf.shape === "circle") return dist(p, gp(mf.center)) <= mf.radiusM;
  if (mf.shape === "strip") return pointSegmentDistance(p, gp(mf.start), gp(mf.end)) <= mf.widthM / 2;
  return pointInPolygon(p, mf.polygon.map(gp));
}

/** Длина пути a→b внутри минного поля и точка первого входа. */
function pathInMinefield(mf, a, b) {
  const L = dist(a, b);
  if (mf.shape === "circle") {
    const len = L < 1e-9 ? (dist(a, gp(mf.center)) <= mf.radiusM ? 0 : 0) : segmentCircleLength(a, b, gp(mf.center), mf.radiusM);
    const t = segmentCircleEntry(a, b, gp(mf.center), mf.radiusM);
    return { lengthM: len, entryT: t, inside: len > 0 || (L < 1e-9 && dist(a, gp(mf.center)) <= mf.radiusM) };
  }
  // полоса / полигон: выборка вдоль отрезка
  const steps = Math.max(8, Math.ceil(L / 2));
  let insideLen = 0;
  let entryT = null;
  let prevIn = pointInMinefield(mf, a);
  if (prevIn) entryT = 0;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const p = lerp(a, b, t);
    const inNow = pointInMinefield(mf, p);
    if (inNow || prevIn) insideLen += L / steps * ((inNow && prevIn) ? 1 : 0.5);
    if (inNow && entryT === null) entryT = (i - 0.5) / steps;
    prevIn = inNow;
  }
  return { lengthM: insideLen, entryT, inside: insideLen > 0 || pointInMinefield(mf, a) };
}

function laneContainsPoint(lane, p, unitHalfWidth) {
  return pointSegmentDistance(p, gp(lane.start), gp(lane.end)) + unitHalfWidth <= lane.widthM / 2 + 1e-6;
}

/** Путь целиком внутри проделанного прохода данного поля. */
function pathInsideLane(mf, a, b, unitHalfWidth) {
  const lanes = (mf.breaches || []).filter((l) => l.cleared);
  for (const lane of lanes) {
    const L = dist(a, b);
    const steps = Math.max(8, Math.ceil(L / 1));
    let ok = true;
    // Проверяются только точки пути внутри минного поля: подход вне поля безопасен.
    for (let i = 0; i <= steps; i++) {
      const p = lerp(a, b, i / steps);
      if (!pointInMinefield(mf, p)) continue;
      if (!laneContainsPoint(lane, p, unitHalfWidth)) { ok = false; break; }
    }
    if (ok) return lane;
  }
  return null;
}

function isVehicleUnit(u) {
  if (!u) return false;
  if (u.mounted === false && u.dismounted === true) return false;
  return Boolean(u.vehicle || u.isVehicle || u.kind === "vehicle" || u.vehicleProfileId || u.vehicleType || (u.vehicles && u.vehicles.length));
}

function isEngineerUnit(u) {
  if (!u) return false;
  const r = String(u.role ?? u.kind ?? u.type ?? "").toLowerCase();
  return Boolean(u.isEngineer || u.engineers || r.includes("engineer") || r.includes("sapper") || r.includes("сапёр"));
}

function isReconUnit(u) {
  if (!u) return false;
  const r = String(u.role ?? u.kind ?? u.type ?? "").toLowerCase();
  return Boolean(u.isRecon || r.includes("recon") || r.includes("развед"));
}

function soldierDead(s) {
  if (!s) return true;
  if (s.alive === false) return true;
  const st = s.statuses;
  return Boolean(st && (st.casualtyStatus === "dead" || st.consciousness === "dead"));
}

function ensureStatuses(s) {
  if (!s.statuses || typeof s.statuses !== "object") s.statuses = { wounds: [], woundLevel: "none", casualtyStatus: "healthy" };
  if (!Array.isArray(s.statuses.wounds)) s.statuses.wounds = [];
  return s.statuses;
}

function woundSoldier(s, severity, rng, source) {
  ensureStatuses(s);
  const location = severity === "light" ? "leg" : (rng.next() < 0.6 ? "leg" : "torso");
  let w;
  try { w = inflictWound(s, { severity, location, woundType: "mine_blast" }); }
  catch {
    w = { id: s.id + "_w" + (s.statuses.wounds.length + 1), severity, woundLevel: severity, location, woundType: "mine_blast" };
    s.statuses.wounds.push(w);
  }
  w.source = source;
  s.combatCapable = false;
  return w;
}

function addSuppression(u, add, moraleDrop) {
  const prev = isNum(u.suppression) ? u.suppression : 0;
  u.suppression = clamp(prev + add, 0, 100);
  u.morale = clamp((isNum(u.morale) ? u.morale : 100) - moraleDrop, 0, 100);
  u.underFireThisTurn = true;
  for (const s of listUnitSoldiers(u)) {
    if (soldierDead(s) || !s.statuses) continue;
    s.statuses.suppression = clamp((isNum(s.statuses.suppression) ? s.statuses.suppression : 0) + add, 0, 100);
  }
  return u.suppression - prev;
}

function revealMinefield(mf, side) {
  if (!side) return false;
  const was = Boolean(mf.detectedBy[side]);
  mf.detectedBy[side] = true;
  return !was;
}

/**
 * evaluateMinefieldTransit(state, unit, from, to, opts)
 * opts: { rng, cautious, recon, engineers, probe, forceCross, turn }
 * Проверяет отрезок движения from → to на пересечение с минным полями.
 */
export function evaluateMinefieldTransit(state, unit, from, to, opts = {}) {
  const holder = rngFor(state, opts.rng);
  const rng = holder.rng;
  const turn = isNum(opts.turn) ? opts.turn : state.turn;
  const side = unit?.side ?? opts.side ?? null;
  adoptFrame(state, from);
  adoptFrame(state, to);
  const a = toGrid(state, from);
  const b = toGrid(state, to);
  const vehicle = isVehicleUnit(unit);
  const halfWidth = vehicle ? 1.8 : 0.5;
  const result = {
    unitId: unit?.id ?? null, side, vehicle,
    crossed: [], safeLane: [], detected: [], detonations: [],
    haltMovement: false, stopAt: null, logEntries: [],
  };
  const logStart = state.logEntries.length;

  for (const mf of state.minefields) {
    if (!mf.armed) continue;
    const path = pathInMinefield(mf, a, b);
    if (!path.inside) continue;
    const lane = pathInsideLane(mf, a, b, halfWidth);
    if (lane) {
      result.safeLane.push({ minefieldId: mf.id, breachId: lane.id });
      log(state, turn, "minefield_lane_transit",
        "Инженерное обеспечение: подразделение " + (unit?.id ?? "—") + " прошло минное поле " + mf.id + " по проделанному проходу " + lane.id + " без подрыва.",
        { minefieldId: mf.id, unitId: unit?.id ?? null });
      continue;
    }
    result.crossed.push(mf.id);
    const known = side ? Boolean(mf.detectedBy[side]) : false;
    const typeDef = MINEFIELD_TYPES[mf.mineType];
    const cautious = Boolean(opts.cautious || unit?.cautious || opts.probe);
    const engineers = Boolean(opts.engineers || isEngineerUnit(unit));
    const recon = Boolean(opts.recon || isReconUnit(unit));

    if (!known) {
      let pDetect = 0.12 + 0.25 * mf.density * 0.4;
      if (cautious) pDetect += 0.35;
      if (engineers) pDetect += 0.3;
      if (recon) pDetect += 0.25;
      if (vehicle && !cautious) pDetect -= 0.05;
      pDetect = clamp(pDetect, 0.02, 0.95);
      const roll = rng.next();
      if (roll < pDetect) {
        revealMinefield(mf, side);
        result.detected.push({ minefieldId: mf.id, probability: r3(pDetect), roll: r3(roll) });
        const entry = path.entryT !== null ? lerp(a, b, path.entryT) : a;
        result.haltMovement = true;
        if (!result.stopAt) result.stopAt = describeGrid(state, entry);
        log(state, turn, "minefield_detected",
          "Инженерное обеспечение: подразделение " + (unit?.id ?? "—") + " обнаружило " + typeDef.nameRu + " минное поле " + mf.id
          + " перед входом и остановилось.",
          { minefieldId: mf.id, unitId: unit?.id ?? null });
        continue;
      }
    } else if (!opts.forceCross) {
      // Своё/известное поле: подразделение знает о нём и обходит, если не приказано идти.
      const entry = path.entryT !== null ? lerp(a, b, path.entryT) : a;
      result.haltMovement = true;
      if (!result.stopAt) result.stopAt = describeGrid(state, entry);
      log(state, turn, "minefield_known_halt",
        "Инженерное обеспечение: подразделение " + (unit?.id ?? "—") + " остановилось перед известным минным полем " + mf.id + ".",
        { minefieldId: mf.id, unitId: unit?.id ?? null });
      continue;
    }

    if (mf.remainingCharges !== null && mf.remainingCharges <= 0) continue;
    // Вероятность подрыва растёт с плотностью и длиной пути внутри поля.
    const depthFactor = clamp(path.lengthM / 20, 0.35, 2.5);
    const det = { minefieldId: mf.id, mineType: mf.mineType, pathLengthM: r1(path.lengthM), soldierWounds: [], vehicle: null, triggered: false };

    const soldiers = listUnitSoldiers(unit).filter((s) => !soldierDead(s) && !s.evacuated);
    const dismounted = !vehicle || unit?.dismounted === true;
    if (typeDef.affectsInfantry && dismounted && soldiers.length) {
      const pMine = clamp((0.18 + 0.45 * mf.density) * Math.min(1.4, depthFactor) * (cautious ? 0.6 : 1), 0.03, 0.9);
      for (const s of soldiers) {
        if (!rng.chance(pMine)) continue;
        const r = rng.next();
        const severity = r < 0.4 ? "light" : r < 0.78 ? "moderate" : "severe";
        const w = woundSoldier(s, severity, rng, "ap_mine");
        det.soldierWounds.push({ soldierId: s.id ?? null, severity, woundId: w.id, woundLevel: s.statuses?.woundLevel ?? severity });
        if (mf.remainingCharges !== null) mf.remainingCharges = Math.max(0, mf.remainingCharges - 1);
      }
      if (det.soldierWounds.length) det.triggered = true;
    } else if (typeDef.affectsInfantry && dismounted && !soldiers.length) {
      const pMine = clamp((0.25 + 0.5 * mf.density) * Math.min(1.4, depthFactor), 0.05, 0.9);
      if (rng.chance(pMine)) det.triggered = true;
    }

    if (typeDef.affectsVehicles && vehicle) {
      const pHit = clamp((0.35 + 0.5 * mf.density) * Math.min(1.3, depthFactor) * (cautious ? 0.7 : 1), 0.05, 0.95);
      if (rng.chance(pHit)) {
        const veh = unit.vehicle && typeof unit.vehicle === "object" ? unit.vehicle : (unit.vehicle = {});
        const armorMm = isNum(veh.armorMm) ? veh.armorMm : isNum(unit.armorMm) ? unit.armorMm : 12;
        const r = rng.next();
        const resist = clamp(armorMm / 600, 0, 0.6);
        let damage;
        if (r < 0.55 + resist * 0.3) damage = "immobilized";
        else if (r < 0.88 + resist * 0.1) damage = "damaged";
        else damage = "destroyed";
        if (veh.mobility === "destroyed") damage = "destroyed";
        veh.mobility = damage;
        veh.trackDamaged = true;
        const integLoss = damage === "destroyed" ? 100 : damage === "damaged" ? 35 : 20;
        veh.integrity = clamp((isNum(veh.integrity) ? veh.integrity : 100) - integLoss, 0, 100);
        if (damage === "immobilized" || damage === "destroyed") { unit.immobilized = true; veh.immobilized = true; }
        if (damage === "destroyed") { veh.destroyed = true; unit.vehicleLost = true; }
        det.vehicle = { damage, integrity: veh.integrity, armorMm };
        det.triggered = true;
        if (mf.remainingCharges !== null) mf.remainingCharges = Math.max(0, mf.remainingCharges - 1);
        if (damage !== "immobilized" || rng.chance(0.5)) {
          for (const s of soldiers) {
            const pCrew = damage === "destroyed" ? 0.7 : damage === "damaged" ? 0.35 : 0.15;
            if (!rng.chance(pCrew)) continue;
            const rr = rng.next();
            const severity = damage === "destroyed" ? (rr < 0.3 ? "moderate" : "severe") : rr < 0.55 ? "light" : rr < 0.85 ? "moderate" : "severe";
            const w = woundSoldier(s, severity, rng, "at_mine");
            det.soldierWounds.push({ soldierId: s.id ?? null, severity, woundId: w.id, woundLevel: s.statuses?.woundLevel ?? severity });
          }
        }
      }
    }

    if (det.triggered) {
      revealMinefield(mf, side);
      if (side && mf.side) mf.detectedBy[mf.side] = true;
      const supAdd = addSuppression(unit, typeDef.affectsInfantry && !vehicle ? 45 : 35, 15);
      det.suppressionAdded = supAdd;
      result.detonations.push(det);
      result.haltMovement = true;
      const entry = path.entryT !== null ? lerp(a, b, path.entryT) : a;
      if (!result.stopAt) result.stopAt = describeGrid(state, entry);
      const counts = { light: 0, moderate: 0, severe: 0 };
      for (const w of det.soldierWounds) counts[w.severity] += 1;
      log(state, turn, "mine_detonation",
        "Инженерное обеспечение: подрыв на минном поле " + mf.id + " (" + typeDef.nameRu + "), подразделение " + (unit?.id ?? "—")
        + (det.vehicle ? "; техника: " + ({ immobilized: "обездвижена", damaged: "повреждена", destroyed: "уничтожена" }[det.vehicle.damage]) : "")
        + "; ранено " + det.soldierWounds.length + " (лёгких " + counts.light + ", средних " + counts.moderate + ", тяжёлых " + counts.severe + ")"
        + "; подавление +" + supAdd + ". Минное поле вскрыто.",
        { minefieldId: mf.id, unitId: unit?.id ?? null });
    }
  }
  saveRng(state, holder);
  result.logEntries = clone(state.logEntries.slice(logStart));
  return result;
}

/** Явное обнаружение минного поля стороной (разведка / сапёры). */
export function detectMinefield(state, minefieldId, side) {
  const mf = state.minefields.find((m) => m.id === minefieldId);
  if (!mf) return { detected: false, minefield: null };
  const newly = revealMinefield(mf, side);
  return { detected: true, newlyDetected: newly, minefield: clone(mf) };
}

// ---------------------------------------------------------------------------
// Разминирование / проходы
// ---------------------------------------------------------------------------

/**
 * startBreaching(state, spec, unit?)
 * spec: { minefieldId, start, end, widthM = 8, unitId?, method?: "manual"|"engineers"|"vehicle", side? }
 */
function distanceToMinefieldEdgeM(state, mf, posRaw) {
  if (!mf || !posRaw) return null;
  let g;
  try {
    g = toGrid(state, posRaw);
  } catch {
    return null;
  }
  if (mf.shape === "circle" && mf.center) {
    return Math.max(0, dist(g, gp(mf.center)) - (isNum(mf.radiusM) ? mf.radiusM : 0));
  }
  if (mf.shape === "strip" && mf.start && mf.end) {
    const halfW = (isNum(mf.widthM) ? mf.widthM : 12) / 2;
    return Math.max(0, segmentSegmentDistance(g, g, gp(mf.start), gp(mf.end)) - halfW);
  }
  if (mf.shape === "polygon" && Array.isArray(mf.polygon) && mf.polygon.length >= 3) {
    const poly = mf.polygon.map(gp);
    if (pointInPolygon(g, poly)) return 0;
    let best = Infinity;
    for (let i = 0; i < poly.length; i++) {
      const d = segmentSegmentDistance(g, g, poly[i], poly[(i + 1) % poly.length]);
      if (d < best) best = d;
    }
    return best;
  }
  return null;
}

export function startBreaching(state, spec = {}, unit = null) {
  const mf = state.minefields.find((m) => m.id === spec.minefieldId);
  if (!mf) return { ok: false, reason: "Минное поле не найдено: " + spec.minefieldId, reasonRu: "Минное поле не найдено: " + spec.minefieldId };
  const side = spec.side ?? unit?.side ?? null;
  if (side && !mf.detectedBy?.[side]) {
    const msg = "Минное поле не обнаружено разведкой стороны — разминирование невозможно.";
    return { ok: false, reason: "minefield_not_detected", reasonRu: msg };
  }
  const uPos = unitPosition(unit) ?? spec.unitPosition ?? null;
  if (uPos) {
    const edgeDistM = distanceToMinefieldEdgeM(state, mf, uPos);
    const maxDist = isNum(spec.breachMaxDistanceM) ? spec.breachMaxDistanceM : (engineeringEngineParams?.breachMaxDistanceM ?? 50);
    if (edgeDistM !== null && edgeDistM > maxDist + 1e-6) {
      const msg = "Подразделение слишком далеко от минного поля (" + Math.round(edgeDistM) + " м > " + maxDist + " м).";
      return { ok: false, reason: "too_far", reasonRu: msg, distanceM: r1(edgeDistM), maxDistanceM: maxDist };
    }
  }
  adoptFrame(state, spec.start);
  const start = spec.start ? gridPointStored(state, spec.start) : null;
  const end = spec.end ? gridPointStored(state, spec.end) : null;
  if (!start || !end) return { ok: false, reason: "Для прохода нужны точки начала и конца." };
  const engineers = spec.method ? spec.method !== "manual" && spec.method !== "infantry" : isEngineerUnit(unit) || Boolean(spec.engineers);
  const method = spec.method ?? (engineers ? "engineers" : "manual");
  const lengthM = dist(gp(start), gp(end));
  // скорость проделывания: сапёры ~25 м/ход, пехота вручную ~8 м/ход, машина разграждения ~60 м/ход
  const rateM = method === "vehicle" || method === "roller" || method === "line_charge" ? 60 : engineers ? 25 : 8;
  const breach = {
    id: "lane_" + state.nextId++,
    minefieldId: mf.id,
    side: spec.side ?? unit?.side ?? null,
    unitId: spec.unitId ?? unit?.id ?? null,
    method,
    start, end,
    widthM: isNum(spec.widthM) ? spec.widthM : 8,
    lengthM: r1(lengthM),
    clearedM: 0,
    rateMPerTurn: rateM,
    progress: 0,
    cleared: false,
    startedTurn: state.turn,
    completedTurn: null,
  };
  state.breaches.push(breach);
  mf.breaches.push({ id: breach.id, start, end, widthM: breach.widthM, cleared: false });
  log(state, state.turn, "breaching_started",
    "Инженерное обеспечение: начато проделывание прохода " + breach.id + " в минном поле " + mf.id + " ("
    + (engineers ? "сапёры" : "пехота вручную") + "), длина " + Math.round(lengthM) + " м, ширина " + breach.widthM + " м.",
    { breachId: breach.id, minefieldId: mf.id });
  return { ok: true, breach: clone(breach) };
}

export function advanceBreaching(state, opts = {}) {
  const events = [];
  for (const br of state.breaches) {
    if (br.cleared) continue;
    br.clearedM = Math.min(br.lengthM, br.clearedM + br.rateMPerTurn);
    br.progress = br.lengthM > 0 ? r3(br.clearedM / br.lengthM) : 1;
    const mf = state.minefields.find((m) => m.id === br.minefieldId);
    if (br.clearedM >= br.lengthM - 1e-9) {
      br.cleared = true;
      br.completedTurn = state.turn;
      if (mf) {
        const lane = mf.breaches.find((l) => l.id === br.id);
        if (lane) lane.cleared = true;
        if (mf.breaches.some((l) => l.cleared)) mf.breached = true;
        if (br.side) mf.detectedBy[br.side] = true;
        if (mf.remainingCharges !== null) mf.remainingCharges = Math.max(0, Math.round(mf.remainingCharges * (1 - clamp((br.widthM * br.lengthM) / Math.max(1, mf.areaM2), 0, 1))));
      }
      log(state, state.turn, "breaching_completed",
        "Инженерное обеспечение: проход " + br.id + " в минном поле " + br.minefieldId + " проделан и обозначен; движение по проходу безопасно.",
        { breachId: br.id, minefieldId: br.minefieldId });
    } else {
      log(state, state.turn, "breaching_progress",
        "Инженерное обеспечение: проход " + br.id + " в минном поле " + br.minefieldId + " — проделано " + Math.round(br.clearedM) + " из " + Math.round(br.lengthM) + " м.",
        { breachId: br.id, minefieldId: br.minefieldId });
    }
    events.push({ breachId: br.id, minefieldId: br.minefieldId, progress: br.progress, cleared: br.cleared });
  }
  return events;
}

// ---------------------------------------------------------------------------
// Инженерные заграждения отделения и запас (data/engineering_rules.json)
// ---------------------------------------------------------------------------

const SQUAD_OBSTACLE_KINDS = Object.freeze(["mines", "wire"]);
const SQUAD_OBSTACLE_LAYOUTS = Object.freeze(["front", "flank_left", "flank_right", "flanks_both"]);
const SQUAD_MINE_TYPES = Object.freeze(["ap", "at"]);

const LAYOUT_LABEL_RU = Object.freeze({
  front: "фронт",
  flank_left: "левый фланг",
  flank_right: "правый фланг",
  flanks_both: "оба фланга",
});

function resolveEngState(state) {
  if (!state || typeof state !== "object") return null;
  if (state.engineering && typeof state.engineering === "object" && (
    state.engineering.kind === "mgrs_engineering" ||
    Array.isArray(state.engineering.fortifications) ||
    Array.isArray(state.engineering.minefields)
  )) {
    return state.engineering;
  }
  return state;
}

function defaultStockValues() {
  const d = engineeringRules?.stock?.defaultSquad || {};
  return {
    apMines: isNum(d.apMines) ? Math.max(0, d.apMines) : 30,
    atMines: isNum(d.atMines) ? Math.max(0, d.atMines) : 12,
    wireM: isNum(d.wireM) ? Math.max(0, d.wireM) : 150,
  };
}

/** Читает инженерный запас подразделения без изменения unit. */
export function getEngineeringStock(unit) {
  const def = defaultStockValues();
  const s = unit && typeof unit === "object" && unit.engineeringStock && typeof unit.engineeringStock === "object"
    ? unit.engineeringStock
    : null;
  if (!s) return def;
  return {
    apMines: isNum(s.apMines) ? Math.max(0, r1(s.apMines)) : def.apMines,
    atMines: isNum(s.atMines) ? Math.max(0, r1(s.atMines)) : def.atMines,
    wireM: isNum(s.wireM) ? Math.max(0, r1(s.wireM)) : def.wireM,
  };
}

/** Гарантирует наличие unit.engineeringStock = { apMines, atMines, wireM }. */
export function ensureEngineeringStock(unit) {
  const stock = getEngineeringStock(unit);
  if (!unit || typeof unit !== "object") return stock;
  if (!unit.engineeringStock || typeof unit.engineeringStock !== "object") {
    unit.engineeringStock = { ...stock };
  } else {
    unit.engineeringStock.apMines = stock.apMines;
    unit.engineeringStock.atMines = stock.atMines;
    unit.engineeringStock.wireM = stock.wireM;
  }
  return unit.engineeringStock;
}

function makeReadOnlyFrameState(eng, posRaw, contexts = [], units = []) {
  if (eng && eng.frame && eng.frame.kind === "utm") return eng;
  const tmp = { frame: null };
  adoptFrame(tmp, posRaw, [eng, ...contexts], units);
  return tmp;
}

function squadFrontHalfExtents(frameState, g, unit, rightVec) {
  const defHalf = (engineeringRules?.geometry?.defaultSquadFrontWidthM ?? 40) / 2;
  const pts = aliveSoldierGridPoints(frameState, unit);
  if (pts.length < 2) return { leftM: defHalf, rightM: defHalf };
  let minP = 0, maxP = 0;
  for (const p of pts) {
    const pr = (p.e - g.e) * rightVec.e + (p.n - g.n) * rightVec.n;
    if (pr < minP) minP = pr;
    if (pr > maxP) maxP = pr;
  }
  if (maxP - minP < 4) return { leftM: defHalf, rightM: defHalf };
  return {
    leftM: clamp(-minP, 10, 60),
    rightM: clamp(maxP, 10, 60),
  };
}

function computeSquadObstacleSegments(frameState, g, unit, layout, distanceM) {
  const geom = engineeringRules?.geometry || {};
  const frontLen = geom.frontLengthM ?? 100;
  const flankLen = geom.flankLengthM ?? 50;
  const facingDeg = resolveSquadFrontDeg(unit);
  const rad = (facingDeg * Math.PI) / 180;
  const fwd = { e: Math.sin(rad), n: Math.cos(rad) };
  const right = { e: Math.cos(rad), n: -Math.sin(rad) };
  const { leftM, rightM } = squadFrontHalfExtents(frameState, g, unit, right);

  const rawSegs = [];
  if (layout === "front") {
    const c = { e: g.e + fwd.e * distanceM, n: g.n + fwd.n * distanceM };
    const half = frontLen / 2;
    rawSegs.push({
      slot: "front",
      pStart: { e: c.e - right.e * half, n: c.n - right.n * half },
      pEnd: { e: c.e + right.e * half, n: c.n + right.n * half },
      lengthM: frontLen,
      facingDeg,
    });
  }
  if (layout === "flank_left" || layout === "flanks_both") {
    const offset = leftM + distanceM;
    const c = { e: g.e - right.e * offset, n: g.n - right.n * offset };
    const half = flankLen / 2;
    rawSegs.push({
      slot: "flank_left",
      pStart: { e: c.e + fwd.e * half, n: c.n + fwd.n * half },
      pEnd: { e: c.e - fwd.e * half, n: c.n - fwd.n * half },
      lengthM: flankLen,
      facingDeg: normalizeFacingDeg(facingDeg - 90),
    });
  }
  if (layout === "flank_right" || layout === "flanks_both") {
    const offset = rightM + distanceM;
    const c = { e: g.e + right.e * offset, n: g.n + right.n * offset };
    const half = flankLen / 2;
    rawSegs.push({
      slot: "flank_right",
      pStart: { e: c.e + fwd.e * half, n: c.n + fwd.n * half },
      pEnd: { e: c.e - fwd.e * half, n: c.n - fwd.n * half },
      lengthM: flankLen,
      facingDeg: normalizeFacingDeg(facingDeg + 90),
    });
  }
  return rawSegs.map((s) => ({
    slot: s.slot,
    pStart: s.pStart,
    pEnd: s.pEnd,
    start: describeGrid(frameState, s.pStart),
    end: describeGrid(frameState, s.pEnd),
    lengthM: r1(s.lengthM),
    facingDeg: r1(s.facingDeg),
  }));
}

function obstacleRuleKey(kind, mineType) {
  return kind === "wire" ? "wire" : mineType;
}

function computeObstacleCostAndDuration(kind, mineType, totalLengthM) {
  const key = obstacleRuleKey(kind, mineType);
  const cons = engineeringRules?.consumption?.[key];
  const inst = engineeringRules?.installation?.[key];
  const perMeter = isNum(cons?.perMeter) ? cons.perMeter : (kind === "wire" ? 1 : 0.2);
  const stockKey = cons?.stockKey || (kind === "wire" ? "wireM" : (mineType === "at" ? "atMines" : "apMines"));
  const unitRu = cons?.unitRu || (kind === "wire" ? "м" : "шт.");
  const amount = Math.ceil(totalLengthM * perMeter);
  const cost = {
    apMines: stockKey === "apMines" ? amount : 0,
    atMines: stockKey === "atMines" ? amount : 0,
    wireM: stockKey === "wireM" ? amount : 0,
    stockKey,
    amount,
    unitRu,
  };
  const minsPer50 = isNum(inst?.minutesPer50M) ? inst.minutesPer50M : 10;
  const minMins = isNum(inst?.minMinutes) ? inst.minMinutes : 10;
  const durationMin = Math.max(minMins, Math.round((totalLengthM / 50) * minsPer50));
  return { cost, durationMin, density: isNum(cons?.density) ? cons.density : 0.5 };
}

function validateSquadObstacleRequest(state, unit, request) {
  const geom = engineeringRules?.geometry || {};
  const minD = geom.minDistanceM ?? 20;
  const maxD = geom.maxDistanceM ?? 50;
  const stock = getEngineeringStock(unit);
  const emptyCost = { apMines: 0, atMines: 0, wireM: 0, stockKey: null, amount: 0, unitRu: "" };

  if (!unit || typeof unit !== "object") {
    return { ok: false, reason: "no_unit", reasonRu: "Не выбрано подразделение.", segments: [], cost: emptyCost, stockBefore: stock, stockAfter: { ...stock }, durationMin: 0 };
  }
  if (unit.alive === false) {
    return { ok: false, reason: "unit_destroyed", reasonRu: "Подразделение выведено из строя.", segments: [], cost: emptyCost, stockBefore: stock, stockAfter: { ...stock }, durationMin: 0 };
  }
  const posRaw = unitPosition(unit);
  if (posRaw === null || posRaw === undefined) {
    return { ok: false, reason: "no_position", reasonRu: "Не определена позиция подразделения.", segments: [], cost: emptyCost, stockBefore: stock, stockAfter: { ...stock }, durationMin: 0 };
  }
  if (!request || typeof request !== "object") {
    return { ok: false, reason: "invalid_request", reasonRu: "Не задан запрос на установку заграждения.", segments: [], cost: emptyCost, stockBefore: stock, stockAfter: { ...stock }, durationMin: 0 };
  }
  const kind = request.kind;
  if (!SQUAD_OBSTACLE_KINDS.includes(kind)) {
    return { ok: false, reason: "invalid_kind", reasonRu: "Неверный тип заграждения (допустимо: mines или wire).", segments: [], cost: emptyCost, stockBefore: stock, stockAfter: { ...stock }, durationMin: 0 };
  }
  const layout = request.layout;
  if (!SQUAD_OBSTACLE_LAYOUTS.includes(layout)) {
    return { ok: false, reason: "invalid_layout", reasonRu: "Неверное расположение заграждения.", segments: [], cost: emptyCost, stockBefore: stock, stockAfter: { ...stock }, durationMin: 0 };
  }
  const mineType = kind === "mines" ? request.mineType : null;
  if (kind === "mines" && !SQUAD_MINE_TYPES.includes(mineType)) {
    return { ok: false, reason: "invalid_mine_type", reasonRu: "Для мин укажите тип: ПП (ap) или ПТ (at).", segments: [], cost: emptyCost, stockBefore: stock, stockAfter: { ...stock }, durationMin: 0 };
  }
  const distanceM = request.distanceM;
  if (!isNum(distanceM) || distanceM < minD || distanceM > maxD) {
    return { ok: false, reason: "invalid_distance", reasonRu: "Удаление должно быть в пределах " + minD + "–" + maxD + " м.", segments: [], cost: emptyCost, stockBefore: stock, stockAfter: { ...stock }, durationMin: 0 };
  }

  const eng = resolveEngState(state);
  const frameContexts = state !== eng && state ? [state] : [];
  const frameUnits = [unit];
  const frameState = makeReadOnlyFrameState(eng, posRaw, frameContexts, frameUnits);
  const g = toGrid(frameState, posRaw);
  const rawSegs = computeSquadObstacleSegments(frameState, g, unit, layout, distanceM);
  const totalLengthM = rawSegs.reduce((acc, s) => acc + s.lengthM, 0);
  const { cost, durationMin, density } = computeObstacleCostAndDuration(kind, mineType, totalLengthM);
  const publicSegments = rawSegs.map((s) => ({
    start: s.start,
    end: s.end,
    lengthM: s.lengthM,
    facingDeg: s.facingDeg,
    slot: s.slot,
  }));

  const available = stock[cost.stockKey] ?? 0;
  if (available < cost.amount) {
    const itemNameRu = cost.stockKey === "apMines" ? "ПП мин" : cost.stockKey === "atMines" ? "ПТ мин" : "проволоки";
    return {
      ok: false,
      reason: "insufficient_stock",
      reasonRu: "Недостаточно " + itemNameRu + ": нужно " + cost.amount + " " + cost.unitRu + ", остаток " + available + " " + cost.unitRu + ".",
      segments: publicSegments,
      cost,
      stockBefore: stock,
      stockAfter: { ...stock },
      durationMin,
      _internal: null,
    };
  }

  const stockAfter = {
    apMines: r1(stock.apMines - cost.apMines),
    atMines: r1(stock.atMines - cost.atMines),
    wireM: r1(stock.wireM - cost.wireM),
  };

  return {
    ok: true,
    reason: null,
    reasonRu: null,
    segments: publicSegments,
    cost,
    stockBefore: stock,
    stockAfter,
    durationMin,
    _internal: { eng, posRaw, g, rawSegs, kind, layout, mineType, distanceM, density, totalLengthM, frame: frameState.frame },
  };
}

/**
 * previewSquadObstacle(state, unit, request) → { ok, reason, reasonRu, segments, cost, stockAfter, durationMin }
 * Чистый предпросмотр без изменения state и unit.
 */
export function previewSquadObstacle(state, unit, request) {
  const res = validateSquadObstacleRequest(state, unit, request);
  return {
    ok: res.ok,
    reason: res.reason,
    reasonRu: res.reasonRu,
    segments: res.segments,
    cost: res.cost,
    stockBefore: res.stockBefore,
    stockAfter: res.stockAfter,
    durationMin: res.durationMin,
  };
}

/**
 * startSquadObstacle(state, unit, request) → { ok, reason, reasonRu, objects, stock }
 * Списывает запас в начале установки, создаёт незавершённые минные полосы (armed: false)
 * или проволочные заграждения в state.engineering.obstacles (ready: false).
 */
export function startSquadObstacle(state, unit, request) {
  const v = validateSquadObstacleRequest(state, unit, request);
  if (!v.ok) {
    return {
      ok: false,
      reason: v.reason,
      reasonRu: v.reasonRu,
      objects: [],
      stock: getEngineeringStock(unit),
    };
  }
  const eng = v._internal.eng;
  if (!eng || typeof eng !== "object") {
    return {
      ok: false,
      reason: "no_state",
      reasonRu: "Не передано состояние инженерного обеспечения.",
      objects: [],
      stock: getEngineeringStock(unit),
    };
  }
  if (!Array.isArray(eng.minefields)) eng.minefields = [];
  if (!Array.isArray(eng.obstacles)) eng.obstacles = [];
  if (!Array.isArray(eng.logEntries)) eng.logEntries = [];
  if (!isNum(eng.nextId)) eng.nextId = 1;

  const { posRaw, rawSegs, kind, layout, mineType, distanceM, density, totalLengthM } = v._internal;
  if (!eng.frame && v._internal.frame) eng.frame = { ...v._internal.frame };
  adoptFrame(eng, posRaw);
  const g = toGrid(eng, posRaw);
  const anchorPosition = describeGrid(eng, g);
  const side = unit.side ?? "zsu";

  // Списываем запас в момент начала установки.
  const unitStock = ensureEngineeringStock(unit);
  unitStock.apMines = r1(Math.max(0, unitStock.apMines - v.cost.apMines));
  unitStock.atMines = r1(Math.max(0, unitStock.atMines - v.cost.atMines));
  unitStock.wireM = r1(Math.max(0, unitStock.wireM - v.cost.wireM));

  const created = [];
  const stripWidthM = engineeringRules?.geometry?.mineStripWidthM ?? 12;

  if (kind === "mines") {
    for (const seg of rawSegs) {
      const segCharges = Math.max(1, Math.round(v.cost.amount * (seg.lengthM / Math.max(1, totalLengthM))));
      const placed = placeMinefield(eng, {
        side,
        mineType,
        shape: "strip",
        start: seg.start,
        end: seg.end,
        widthM: stripWidthM,
        density,
        charges: segCharges,
        armed: false,
      });
      const liveMf = eng.minefields[eng.minefields.length - 1];
      liveMf.placedByUnitId = unit.id ?? null;
      liveMf.progress = 0;
      liveMf.active = true;
      liveMf.ready = false;
      liveMf.armed = false;
      liveMf.durationMin = v.durationMin;
      liveMf.anchorPosition = anchorPosition;
      liveMf.facingDeg = seg.facingDeg;
      liveMf.lengthM = seg.lengthM;
      liveMf.layout = layout;
      liveMf.slot = seg.slot;
      liveMf.distanceM = distanceM;
      liveMf.pausedBySuppression = false;
      liveMf.startedTurn = eng.turn;
      liveMf.completedTurn = null;
      created.push(clone(liveMf));
      void placed;
    }
    log(eng, eng.turn, "squad_mines_started",
      "Инженерное обеспечение: подразделение " + (unit.id ?? "—") + " приступило к установке "
      + (mineType === "at" ? "ПТ" : "ПП") + " мин (" + (LAYOUT_LABEL_RU[layout] || layout)
      + ", удаление " + Math.round(distanceM) + " м, время " + v.durationMin + " мин).",
      { unitId: unit.id ?? null, kind, mineType, layout, distanceM, objectIds: created.map((o) => o.id) });
  } else {
    for (const seg of rawSegs) {
      const ob = {
        id: "obs_" + eng.nextId++,
        side,
        obstacleType: "wire",
        line: [describeGrid(eng, seg.pStart), describeGrid(eng, seg.pEnd)],
        facingDeg: seg.facingDeg,
        lengthM: seg.lengthM,
        placedByUnitId: unit.id ?? null,
        progress: 0,
        active: true,
        ready: false,
        durationMin: v.durationMin,
        anchorPosition,
        layout,
        slot: seg.slot,
        distanceM,
        pausedBySuppression: false,
        startedTurn: eng.turn,
        completedTurn: null,
        detectedBy: { zsu: side === "zsu", rf: side === "rf", [side]: true },
      };
      eng.obstacles.push(ob);
      created.push(clone(ob));
    }
    log(eng, eng.turn, "squad_wire_started",
      "Инженерное обеспечение: подразделение " + (unit.id ?? "—") + " приступило к установке проволочного заграждения ("
      + (LAYOUT_LABEL_RU[layout] || layout) + ", удаление " + Math.round(distanceM) + " м, время " + v.durationMin + " мин).",
      { unitId: unit.id ?? null, kind, layout, distanceM, objectIds: created.map((o) => o.id) });
  }

  return {
    ok: true,
    reason: null,
    reasonRu: null,
    objects: created,
    stock: getEngineeringStock(unit),
  };
}

/**
 * buildEngineeringOrderPayload(request) → { type: "engineering", engineering: request, labelRu }
 * Геометрия вычисляется в момент исполнения по текущей позиции и фронту отделения.
 */
export function buildEngineeringOrderPayload(request = {}) {
  const geom = engineeringRules?.geometry || {};
  const minD = geom.minDistanceM ?? 20;
  const maxD = geom.maxDistanceM ?? 50;
  const defD = geom.defaultDistanceM ?? 30;
  const kind = request?.kind === "wire" ? "wire" : "mines";
  const layout = SQUAD_OBSTACLE_LAYOUTS.includes(request?.layout) ? request.layout : "front";
  const distanceM = Math.round(clamp(isNum(request?.distanceM) ? request.distanceM : defD, minD, maxD));
  const normalized = kind === "mines"
    ? { kind, layout, mineType: request?.mineType === "at" ? "at" : "ap", distanceM }
    : { kind, layout, distanceM };
  const titleRu = kind === "wire"
    ? "Проволока"
    : (normalized.mineType === "at" ? "Мины ПТ" : "Мины ПП");
  const layoutRu = LAYOUT_LABEL_RU[layout] || layout;
  const labelRu = titleRu + " (" + layoutRu + ", " + distanceM + " м)";
  return {
    type: "engineering",
    engineering: normalized,
    labelRu,
  };
}

/**
 * hasEngineeringWork(state) учитывает fortifications, minefields, breaches, obstacles.
 * Принимает как полное состояние игры (state.engineering), так и engineering-состояние напрямую.
 */
export function hasEngineeringWork(state) {
  const eng = resolveEngState(state);
  if (!eng || typeof eng !== "object") return false;
  return Boolean(
    (Array.isArray(eng.fortifications) && eng.fortifications.length > 0) ||
    (Array.isArray(eng.minefields) && eng.minefields.length > 0) ||
    (Array.isArray(eng.breaches) && eng.breaches.length > 0) ||
    (Array.isArray(eng.obstacles) && eng.obstacles.length > 0)
  );
}

function advanceSingleObstacleItem(state, item, itemKind, unit, opts, turnDurationMin) {
  const inst = engineeringRules?.installation || {};
  const supHalt = inst.suppressionHaltThreshold ?? DIGGING_SUPPRESSION_HALT_THRESHOLD;
  const abandonDistM = inst.abandonDistanceM ?? 25;
  const engMult = inst.engineerSpeedMult ?? 1.6;
  const fireMult = inst.underFireMult ?? 0.5;

  if (unit && unit.alive === false) {
    item.active = false;
    item.pausedBySuppression = false;
    log(state, state.turn, "obstacle_abandoned",
      "Инженерное обеспечение: установка " + item.id + " прекращена — подразделение выведено из строя.",
      { objectId: item.id, kind: itemKind, unitId: item.placedByUnitId });
    return { id: item.id, kind: itemKind, unitId: item.placedByUnitId, progress: r1(item.progress ?? 0), ready: false, abandoned: true, delta: 0 };
  }

  if (unit) {
    const upos = unitPosition(unit);
    if (upos && item.anchorPosition) {
      try {
        const ug = toGrid(state, upos);
        const ag = gp(item.anchorPosition);
        const d = dist(ug, ag);
        if (d > abandonDistM) {
          item.active = false;
          item.pausedBySuppression = false;
          log(state, state.turn, "obstacle_abandoned",
            "Инженерное обеспечение: подразделение " + (item.placedByUnitId ?? "—") + " покинуло позицию (" + Math.round(d) + " м) — установка " + item.id + " остановлена (прогресс " + Math.round(item.progress ?? 0) + "%).",
            { objectId: item.id, kind: itemKind, unitId: item.placedByUnitId, distanceM: r1(d) });
          return { id: item.id, kind: itemKind, unitId: item.placedByUnitId, progress: r1(item.progress ?? 0), ready: false, abandoned: true, delta: 0 };
        }
      } catch { /* позиция не разобрана */ }
    }
  }

  const underFire = unitUnderFireOf(unit, opts);
  const suppression = unitSuppressionOf(unit, opts);
  if (suppression >= supHalt) {
    item.pausedBySuppression = true;
    log(state, state.turn, "obstacle_paused_suppression",
      "Инженерное обеспечение: подразделение " + (item.placedByUnitId ?? "—") + " прижато подавлением (" + Math.round(suppression) + ") — установка " + item.id + " приостановлена.",
      { objectId: item.id, kind: itemKind, unitId: item.placedByUnitId, suppression: r1(suppression) });
    return {
      id: item.id,
      kind: itemKind,
      unitId: item.placedByUnitId,
      progress: r1(item.progress ?? 0),
      ready: false,
      paused: true,
      pauseReason: "heavy_suppression",
      delta: 0,
      underFire,
      suppression: r1(suppression),
    };
  }

  item.pausedBySuppression = false;
  const durationMin = isNum(item.durationMin) && item.durationMin > 0 ? item.durationMin : turnDurationMin;
  let mult = 1;
  if (isEngineerUnit(unit) || (opts.engineerSupport && item.placedByUnitId && opts.engineerSupport === item.placedByUnitId)) {
    mult *= engMult;
  }
  if (underFire) mult *= fireMult;
  if (suppression > 0) {
    const supFactor = clamp(1 - (suppression / supHalt) * 0.65, 0.2, 1);
    mult *= supFactor;
  }

  const baseDelta = (turnDurationMin / durationMin) * 100;
  const prev = isNum(item.progress) ? item.progress : 0;
  item.progress = r1(clamp(prev + baseDelta * mult, 0, 100));
  const delta = r1(item.progress - prev);
  const completed = item.progress >= 100;
  if (completed) {
    item.progress = 100;
    item.active = false;
    item.ready = true;
    item.completedTurn = state.turn;
    if (itemKind === "mines") item.armed = true;
    log(state, state.turn, "obstacle_completed",
      "Инженерное обеспечение: установка " + (itemKind === "wire" ? "проволочного заграждения " : "минного поля ") + item.id + " завершена.",
      { objectId: item.id, kind: itemKind, unitId: item.placedByUnitId });
  }
  return {
    id: item.id,
    kind: itemKind,
    unitId: item.placedByUnitId,
    progress: item.progress,
    ready: Boolean(item.ready),
    armed: itemKind === "mines" ? Boolean(item.armed) : undefined,
    completed,
    paused: false,
    delta,
    underFire,
    suppression: r1(suppression),
  };
}

/** Один ход установки активных заграждений (проволоки и устанавливаемых минных полос). */
export function advanceObstacles(state, units = [], opts = {}) {
  const eng = resolveEngState(state);
  if (!eng || typeof eng !== "object") return [];
  const events = [];
  const byId = new Map();
  for (const u of units || []) if (u && u.id !== undefined) byId.set(u.id, u);
  const turnDurationMin = isNum(opts.turnDurationMin) && opts.turnDurationMin > 0
    ? opts.turnDurationMin
    : (engineeringRules?.turnDefaults?.turnDurationMin ?? 10);

  for (const ob of eng.obstacles || []) {
    if (!ob || !ob.active || ob.ready) continue;
    const unit = ob.placedByUnitId !== null && ob.placedByUnitId !== undefined ? byId.get(ob.placedByUnitId) : null;
    events.push(advanceSingleObstacleItem(eng, ob, "wire", unit, opts, turnDurationMin));
  }
  for (const mf of eng.minefields || []) {
    if (!mf || !mf.active || mf.ready) continue;
    const unit = mf.placedByUnitId !== null && mf.placedByUnitId !== undefined ? byId.get(mf.placedByUnitId) : null;
    events.push(advanceSingleObstacleItem(eng, mf, "mines", unit, opts, turnDurationMin));
  }
  return events;
}

/**
 * evaluateObstacleTransit(state, unit, from, to) → { crossed, speedMult, delayMin, obstacleIds }
 * Проверяет пересечение отрезка движения from → to с готовыми проволочными заграждениями.
 */
export function evaluateObstacleTransit(state, unit, from, to) {
  const none = { crossed: false, speedMult: 1, delayMin: 0, obstacleIds: [] };
  const eng = resolveEngState(state);
  if (!eng || !Array.isArray(eng.obstacles) || eng.obstacles.length === 0) return none;
  if (!from || !to) return none;

  const frameState = makeReadOnlyFrameState(eng, from, state !== eng && state ? [state] : [], [unit]);
  let a, b;
  try {
    a = toGrid(frameState, from);
    b = toGrid(frameState, to);
  } catch {
    return none;
  }

  const halfW = engineeringRules?.geometry?.wireCorridorHalfWidthM ?? 4;
  const wt = engineeringRules?.wireTransit || {};
  const vehicle = isVehicleUnit(unit);
  const engineer = isEngineerUnit(unit);
  const profile = vehicle ? (wt.vehicle || { speedMult: 0.85, delayMin: 1 })
    : engineer ? (wt.engineer || { speedMult: 0.65, delayMin: 2 })
    : (wt.infantry || { speedMult: 0.35, delayMin: 4 });
  const minSpeedMult = isNum(wt.minSpeedMult) ? wt.minSpeedMult : 0.2;
  const side = unit?.side ?? null;

  const obstacleIds = [];
  let speedMult = 1;
  let delayMin = 0;

  for (const ob of eng.obstacles) {
    if (!ob || ob.obstacleType !== "wire") continue;
    if (ob.ready === false) continue;
    if (!Array.isArray(ob.line) || ob.line.length < 2) continue;

    let hit = false;
    for (let i = 0; i < ob.line.length - 1; i++) {
      const p0 = ob.line[i];
      const p1 = ob.line[i + 1];
      const g0 = isNum(p0?.easting) && isNum(p0?.northing) ? gp(p0) : toGrid(frameState, p0);
      const g1 = isNum(p1?.easting) && isNum(p1?.northing) ? gp(p1) : toGrid(frameState, p1);
      if (segmentSegmentDistance(a, b, g0, g1) <= halfW) {
        hit = true;
        break;
      }
    }
    if (!hit) continue;
    obstacleIds.push(ob.id);
    if (side && ob.detectedBy && typeof ob.detectedBy === "object") {
      ob.detectedBy[side] = true;
    }
    speedMult = Math.max(minSpeedMult, r3(speedMult * profile.speedMult));
    delayMin = r1(delayMin + profile.delayMin);
  }

  if (!obstacleIds.length) return none;
  return {
    crossed: true,
    speedMult,
    delayMin,
    obstacleIds,
  };
}

/**
 * stepEngineeringTurn(state, context = {})
 * context: { units, movements: [{ unit | unitId, from, to, ...opts }], rng, turn, season, turnDurationMin }
 * Ход: отрывка, установка заграждений, проделывание проходов, проверка перемещений на минные поля и проволоку.
 */
export function stepEngineeringTurn(state, context = {}) {
  const eng = resolveEngState(state);
  const holder = rngFor(eng, context.rng);
  const logStart = eng.logEntries.length;
  eng.turn = isNum(context.turn) ? context.turn : eng.turn + 1;
  if (context.season) eng.season = context.season;
  const units = context.units || [];
  const digging = advanceDigging(eng, units, context);
  const obstacles = advanceObstacles(eng, units, context);
  const breaching = advanceBreaching(eng, context);
  const transits = [];
  const obstacleTransits = [];
  for (const mv of context.movements || []) {
    const unit = mv.unit ?? units.find((u) => u && u.id === mv.unitId) ?? null;
    if (!unit) continue;
    const from = mv.from ?? unitPosition(unit);
    const to = mv.to;
    if (!from || !to) continue;
    transits.push(evaluateMinefieldTransit(eng, unit, from, to, { ...mv, rng: holder.rng, turn: eng.turn }));
    const ot = evaluateObstacleTransit(eng, unit, from, to);
    if (ot.crossed) obstacleTransits.push({ unitId: unit.id ?? null, ...ot });
  }
  saveRng(eng, holder);
  return {
    turn: eng.turn,
    digging,
    obstacles,
    breaching,
    transits,
    obstacleTransits,
    logEntries: clone(eng.logEntries.slice(logStart)),
  };
}

/** Сводка инженерной обстановки для стороны (скрывает необнаруженные чужие поля и заграждения). */
export function getEngineeringView(state, side, fogEnabled = true) {
  const eng = resolveEngState(state);
  if (!eng || typeof eng !== "object") {
    return { turn: 0, fortifications: [], minefields: [], breaches: [], obstacles: [] };
  }
  const minefields = (eng.minefields || [])
    .filter((mf) => !fogEnabled || !side || mf.detectedBy?.[side])
    .map(clone);
  const obstacles = (eng.obstacles || [])
    .filter((ob) => !fogEnabled || !side || !ob.detectedBy || ob.detectedBy[side] || ob.side === side)
    .map(clone);
  return {
    turn: eng.turn ?? 0,
    fortifications: clone(eng.fortifications || []),
    minefields,
    breaches: clone(eng.breaches || []),
    obstacles,
  };
}
