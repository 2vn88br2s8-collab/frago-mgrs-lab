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
import { getSoilAtLatLon } from "./theater_soil_map.js";
import { inflictWound } from "./soldier_model.js";

export const ENGINEERING_CONTRACT_VERSION = "1.0.0";

function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function r1(v) { return Math.round(v * 10) / 10; }
function r2(v) { return Math.round(v * 100) / 100; }
function r3(v) { return Math.round(v * 1000) / 1000; }
function isNum(v) { return typeof v === "number" && Number.isFinite(v); }

// ---------------------------------------------------------------------------
// Координаты
// ---------------------------------------------------------------------------

function utmPoint(u) {
  return { kind: "utm", zone: u.zone, hemisphere: u.hemisphere ?? "N", e: u.eastingM, n: u.northingM };
}

export function toMetricPoint(pos) {
  if (typeof pos === "string") return utmPoint(toUtm(pos));
  if (Array.isArray(pos) && pos.length >= 2 && isNum(pos[0]) && isNum(pos[1])) return { kind: "metric", e: pos[0], n: pos[1] };
  if (!pos || typeof pos !== "object") throw new TypeError("Position required");
  if (typeof pos.mgrs === "string") return utmPoint(toUtm(pos.mgrs));
  if (pos.utm && typeof pos.utm === "object") return toMetricPoint(pos.utm);
  if (pos.pose && typeof pos.pose === "object") return toMetricPoint(pos.pose);
  if (isNum(pos.lat) && isNum(pos.lon)) return utmPoint(latLonToUtm(pos.lat, pos.lon));
  if (isNum(pos.eastingM) && isNum(pos.northingM) && pos.zone !== undefined) return utmPoint(pos);
  if (isNum(pos.easting) && isNum(pos.northing)) return { kind: "metric", e: pos.easting, n: pos.northing };
  if (isNum(pos.eastingM) && isNum(pos.northingM)) return { kind: "metric", e: pos.eastingM, n: pos.northingM };
  if (isNum(pos.x) && isNum(pos.y)) return { kind: "metric", e: pos.x, n: pos.y };
  for (const k of ["position", "pos", "location"]) {
    if (pos[k] !== undefined && pos[k] !== null && pos[k] !== pos) return toMetricPoint(pos[k]);
  }
  throw new TypeError("Unrecognized position format");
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
  return gridOf(toMetricPoint(pos), frameOf(state));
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

function adoptFrame(state, pos) {
  if (state.frame || pos === null || pos === undefined) return;
  try {
    const p = toMetricPoint(pos);
    if (p.kind === "utm") state.frame = { kind: "utm", zone: p.zone, hemisphere: p.hemisphere };
  } catch { /* не геопривязано */ }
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
    if (p && typeof p === "object" && ((isNum(p.lat) && isNum(p.lon)) || typeof p.mgrs === "string" || p.utm)) return p;
    if (typeof p === "string") return p;
  }
  if (typeof s.mgrs === "string") return s.mgrs;
  if (isNum(s.lat) && isNum(s.lon)) return { lat: s.lat, lon: s.lon };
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
export const SOIL_DIG_RATES = Object.freeze({
  oleshky_sand: 1.3,
  polissia_sandy_peat: 1.15,
  steppe_chestnut_loam: 1.05,
  gray_forest_loam: 1.0,
  chernozem_clay_loam: 0.8,
  river_floodplain_alluvial: 0.7,
  sivash_saline_marsh: 0.55,
  crimean_mountain_rocky: 0.4,
  urban_concrete: 0.3,
  urban: 0.3,
  concrete: 0.3,
  rocky: 0.4,
  sand: 1.3,
  sandy: 1.3,
  loam: 1.0,
  clay: 0.75,
  frozen: 0.45,
});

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

function lookupSoil(state, g, override) {
  if (override) return { soilClass: String(override), source: "override" };
  const ll = gridLatLon(state, g);
  if (ll) {
    try {
      const s = getSoilAtLatLon(ll.lat, ll.lon);
      return { soilClass: s.soilClass, soilClassRu: s.soilClassRu, source: "theater_soil_map" };
    } catch { /* офлайн-набор недоступен */ }
  }
  return { soilClass: "gray_forest_loam", source: "default" };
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
 * createEngineeringState({ seed, turn, season, frame })
 */
export function createEngineeringState(opts = {}) {
  const seed = opts.seed ?? 1;
  return {
    contractVersion: ENGINEERING_CONTRACT_VERSION,
    kind: "mgrs_engineering",
    turn: isNum(opts.turn) ? opts.turn : 0,
    season: opts.season ?? "dry",
    seed,
    rng: createRng(seed).getState(),
    frame: null,
    fortifications: [],
    minefields: [],
    breaches: [],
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
export function startDigging(state, spec = {}, unit = null) {
  const u = unit || (spec && spec.soldiers ? spec : null);
  const unitId = spec.unitId ?? u?.id ?? null;
  const posRaw = spec.position ?? (u ? unitPosition(u) : null) ?? (unitPosition(spec) !== spec ? unitPosition(spec) : null);
  if (posRaw === null || posRaw === undefined) return { ok: false, reason: "Не указана позиция для отрывки." };
  adoptFrame(state, posRaw);
  const g = toGrid(state, posRaw);
  let f = state.fortifications.find((x) => (unitId !== null && x.unitId === unitId) || (unitId === null && dist({ e: x.position.easting, n: x.position.northing }, g) <= (x.radiusM || 30)));
  if (f && f.active) return { ok: true, alreadyDigging: true, fortification: clone(f) };
  const soil = lookupSoil(state, g, spec.soilClass ?? spec.soil ?? null);
  const season = spec.season ?? state.season ?? "dry";
  const rate = soilDigRate(soil.soilClass, season);
  if (!f) {
    f = {
      id: "fort_" + state.nextId++,
      unitId,
      side: spec.side ?? u?.side ?? null,
      position: describeGrid(state, g),
      radiusM: isNum(spec.radiusM) ? spec.radiusM : 30,
      progress: isNum(spec.initialProgress) ? clamp(spec.initialProgress, 0, 100) : 0,
      stage: "none",
      targetStage: FORTIFICATION_STAGES.includes(spec.targetStage) ? spec.targetStage : "overhead_cover",
      soilClass: soil.soilClass,
      soilSource: soil.source,
      season,
      digRate: rate.rate,
      engineerSupport: Boolean(spec.engineerSupport),
      applyToUnit: spec.applyToUnit !== false,
      active: true,
      startedTurn: state.turn,
      completedTurn: null,
    };
    f.stage = stageForProgress(f.progress);
    state.fortifications.push(f);
  } else {
    f.active = true;
  }
  log(state, state.turn, "digging_started",
    "Инженерное обеспечение: подразделение " + (unitId ?? "—") + " начало отрывку укрытий в точке " + fmtPoint(f.position)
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
    let mult = f.digRate;
    if (f.engineerSupport) mult *= 1.6;
    if (opts.engineerSupport && f.unitId && opts.engineerSupport === f.unitId) mult *= 1.6;
    const before = f.stage;
    f.progress = clamp(f.progress + DIG_PROGRESS_PER_TURN * mult, 0, target);
    f.stage = stageForProgress(f.progress);
    if (unit) applyFortToUnit(f, unit);
    const ev = { fortificationId: f.id, unitId: f.unitId, ...fortProgressView(f), stageChanged: before !== f.stage };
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

/**
 * Укрытие фортификации для подразделения или точки.
 * posOrUnit: unit (id + position) | { unitId } | позиция.
 */
export function getFortificationCoverAt(state, posOrUnit) {
  const none = {
    found: false, stage: "none", progress: 0, posture: null, cover: "open", overheadCover: false,
    dugIn: false, fragmentMultiplier: 1, suppressionMultiplier: 1, fortificationId: null,
  };
  if (!state || !Array.isArray(state.fortifications) || !state.fortifications.length) return none;
  let f = null;
  const unitId = posOrUnit && typeof posOrUnit === "object" ? (posOrUnit.unitId ?? (posOrUnit.id !== undefined && (posOrUnit.soldiers || posOrUnit.side) ? posOrUnit.id : undefined)) : undefined;
  if (unitId !== undefined && unitId !== null) f = state.fortifications.find((x) => x.unitId === unitId) || null;
  if (!f) {
    let pos = null;
    if (posOrUnit && typeof posOrUnit === "object" && posOrUnit.position && posOrUnit.unitId !== undefined) pos = posOrUnit.position;
    else pos = typeof posOrUnit === "string" ? posOrUnit : (unitPosition(posOrUnit) ?? posOrUnit);
    if (pos) {
      try {
        const g = toGrid(state, pos);
        let best = null;
        for (const x of state.fortifications) {
          const d = dist({ e: x.position.easting, n: x.position.northing }, g);
          if (d <= (x.radiusM || 30) && (!best || d < best.d)) best = { x, d };
        }
        if (best) f = best.x;
      } catch { /* нет позиции */ }
    }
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
        if (damage === "destroyed") { veh.destroyed = true; unit.alive = false; }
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
export function startBreaching(state, spec = {}, unit = null) {
  const mf = state.minefields.find((m) => m.id === spec.minefieldId);
  if (!mf) return { ok: false, reason: "Минное поле не найдено: " + spec.minefieldId };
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

/**
 * stepEngineeringTurn(state, context = {})
 * context: { units, movements: [{ unit | unitId, from, to, ...opts }], rng, turn, season }
 * Ход: отрывка, проделывание проходов, проверка перемещений на минные поля.
 */
export function stepEngineeringTurn(state, context = {}) {
  const holder = rngFor(state, context.rng);
  const logStart = state.logEntries.length;
  state.turn = isNum(context.turn) ? context.turn : state.turn + 1;
  if (context.season) state.season = context.season;
  const units = context.units || [];
  const digging = advanceDigging(state, units, context);
  const breaching = advanceBreaching(state, context);
  const transits = [];
  for (const mv of context.movements || []) {
    const unit = mv.unit ?? units.find((u) => u && u.id === mv.unitId) ?? null;
    if (!unit) continue;
    const from = mv.from ?? unitPosition(unit);
    const to = mv.to;
    if (!from || !to) continue;
    transits.push(evaluateMinefieldTransit(state, unit, from, to, { ...mv, rng: holder.rng, turn: state.turn }));
  }
  saveRng(state, holder);
  return { turn: state.turn, digging, breaching, transits, logEntries: clone(state.logEntries.slice(logStart)) };
}

/** Сводка инженерной обстановки для стороны (скрывает необнаруженные чужие поля). */
export function getEngineeringView(state, side, fogEnabled = true) {
  const minefields = state.minefields.filter((mf) => !fogEnabled || !side || mf.detectedBy[side]).map(clone);
  return { turn: state.turn, fortifications: clone(state.fortifications), minefields, breaches: clone(state.breaches) };
}
