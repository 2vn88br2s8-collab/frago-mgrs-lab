// src/vehicle_casevac.js — MEDMODEL: этапы эвакуации экипажей и пассажиров
// уничтоженных или обездвиженных машин.
//
// Цепочка: место сбора раненых взвода (у машины) → медицинский пост роты →
// медицинский пункт батальона. Между этапами раненых перевозят выделенные машины
// своей стороны с ролью detachRole "evac" или "both" (записи carriers в
// state.logisticsBySide[side] из src/sandbox_logistics_network.js либо сам юнит
// с detachRole). Вместимость лежачих/сидячих — из CASEVAC_SHUTTLE_DEFAULTS, если
// машина не задаёт свою. Лежачие — severe/moderate, сидячие — light.
//
// Чистый ES-модуль без DOM. Состояние state.vehicleCasevac — обычный JSON
// (только идентификаторы, без ссылок на бойцов и подразделения). Случайные исходы —
// только через детерминированный ГПСЧ (DeterministicRng из ./rng.js), поток
// отделяется fork по ходу и бойцу.
//
// Инварианты:
//  - заявка/сбор не лечит: раненый остаётся раненым, combatCapable = false;
//  - «золотой час» (ЗЧ) тикает каждый ход ровно на turnMinutes, пока раненый в
//    цепочке, и останавливается только при доставке на медицинский пункт батальона
//    (там разыгрывается исход эвакуации casevac() из ./tccc_timeline.js);
//  - раненые в цепочке помечены soldier.casevacShuttle = { managed: true, ... },
//    поэтому advanceUnitTcccForTurn (src/tccc_turn_bridge.js) их не тикает повторно;
//  - погибшие остаются погибшими, нераненые выжившие не эвакуируются.

import { createRng } from "./rng.js";
import { sideGroup } from "./comms_ew.js";
import { describePosition, latLonToUtm, utmToLatLon } from "./mgrs.js";
import {
  CASEVAC_SHUTTLE_DEFAULTS,
  requestCasevac as shuttleRequestCasevac,
  normalizeShuttlePosition,
  resolveCasevacHemisphere,
  hemisphereAoContext,
  CasevacHemisphereError,
  effectiveVehicleSpeedKmh,
  resolveAoGeoreference,
  localToAoUtm,
  CASEVAC_REAR_FALLBACK,
} from "./casevac_shuttle.js";
import { classifyVehicleState, crewMembers } from "./vehicle_recovery.js";
import {
  GOLDEN_HOUR_MIN,
  createCasualty,
  advanceTo,
  casevac as timelineCasevac,
  snapshotCasualty,
  worstSeverity,
  addWound,
} from "./tccc_timeline.js";

export const VEHICLE_CASEVAC_STAGES = Object.freeze(["platoon", "company", "battalion"]);

export const VEHICLE_CASEVAC_DEFAULTS = Object.freeze({
  turnMinutes: 5,
  litterCapacity: CASEVAC_SHUTTLE_DEFAULTS.litterCapacity,
  ambulatoryCapacity: CASEVAC_SHUTTLE_DEFAULTS.ambulatoryCapacity,
  loadBaseMin: CASEVAC_SHUTTLE_DEFAULTS.loadBaseMin,
  loadLitterMin: CASEVAC_SHUTTLE_DEFAULTS.loadLitterMin,
  loadAmbulatoryMin: CASEVAC_SHUTTLE_DEFAULTS.loadAmbulatoryMin,
  unloadBaseMin: CASEVAC_SHUTTLE_DEFAULTS.unloadBaseMin,
  unloadLitterMin: CASEVAC_SHUTTLE_DEFAULTS.unloadLitterMin,
  unloadAmbulatoryMin: CASEVAC_SHUTTLE_DEFAULTS.unloadAmbulatoryMin,
  // Допущение: легкораненый без выделенной эвакомашины может сам дойти до медпоста роты.
  lightWalkSpeedKmh: CASEVAC_REAR_FALLBACK.lightWalkSpeedKmh,
  // Допущения для позиций этапов, если нет узлов сети тыла и стабпунктов (data/medical_gear.json → casevac.rearFallback).
  companyRearOffsetM: CASEVAC_REAR_FALLBACK.companyRearOffsetM,
  battalionRearOffsetM: CASEVAC_REAR_FALLBACK.battalionRearOffsetM,
  goldenHourMin: GOLDEN_HOUR_MIN,
});

const SEV_ORDER = { none: 0, light: 1, moderate: 2, severe: 3 };
const SEV_RU = { light: "лёгкое", moderate: "среднее", severe: "тяжёлое", none: "нет" };
const STAGE_RU = {
  platoon: "место сбора раненых взвода",
  company: "медицинский пост роты",
  battalion: "медицинский пункт батальона",
};
const EPS = 1e-9;
const STATE_VERSION = 1;
const EVAC_ROLES = new Set(["evac", "both"]);

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;
const num = (v, d) => (typeof v === "number" && Number.isFinite(v) ? v : d);

function isRng(rng) {
  return Boolean(rng) && typeof rng.next === "function" && typeof rng.chance === "function";
}

function sideOf(x) {
  return sideGroup(x) ?? null;
}

// ------------------------------------------------------------------ позиции

function isLocalXY(p) {
  return p && typeof p === "object" && typeof p.x === "number" && typeof p.y === "number"
    && typeof p.lat !== "number" && typeof p.mgrs !== "string" && typeof p.eastingM !== "number" && !p.utm;
}

function normPos(pos, mgrs = null, context = null) {
  let p = pos;
  if ((p === undefined || p === null) && typeof mgrs === "string") p = mgrs;
  if (p === undefined || p === null) return null;
  try {
    if (isLocalXY(p)) return { frame: "local", x: p.x, y: p.y };
    if (typeof p === "object" && p.frame === "local" && typeof p.x === "number") return { frame: "local", x: p.x, y: p.y };
    if (typeof p === "object" && p.frame === "utm" && typeof p.eastingM === "number") {
      const ctx = typeof mgrs === "string" ? { ...(context ?? {}), mgrs } : context;
      const hemisphere = p.hemisphere === "N" || p.hemisphere === "S" ? p.hemisphere : resolveCasevacHemisphere(p, ctx);
      return { frame: "utm", zone: p.zone, hemisphere, eastingM: p.eastingM, northingM: p.northingM };
    }
    return normalizeShuttlePosition(p, mgrs, context);
  } catch (e) {
    if (e instanceof CasevacHemisphereError) throw e;
    return null;
  }
}

function unitPos(u, state = null) {
  if (!u) return null;
  return normPos(u.position ?? u.pos ?? null, u.mgrs ?? null, { unit: () => ({ hemisphere: u.hemisphere, mgrs: u.mgrs }), ao: () => hemisphereAoContext(state) });
}

function xy(n) {
  return n.frame === "local" ? { x: n.x, y: n.y } : { x: n.eastingM, y: n.northingM };
}

function dist(a, b) {
  if (!a || !b) return Infinity;
  if (a.frame !== b.frame) return Infinity;
  const A = xy(a), B = xy(b);
  return Math.hypot(B.x - A.x, B.y - A.y);
}

function along(a, b, d) {
  const A = xy(a), B = xy(b);
  const len = Math.hypot(B.x - A.x, B.y - A.y);
  const t = len <= EPS ? 1 : Math.max(0, Math.min(1, d / len));
  const x = A.x + (B.x - A.x) * t;
  const y = A.y + (B.y - A.y) * t;
  if (a.frame === "local") return { frame: "local", x: r2(x), y: r2(y) };
  return { frame: "utm", zone: a.zone, hemisphere: a.hemisphere, eastingM: r2(x), northingM: r2(y) };
}

function describeNorm(n) {
  if (!n) return null;
  if (n.frame === "local") return { x: r2(n.x), y: r2(n.y) };
  try {
    const d = describePosition({ eastingM: n.eastingM, northingM: n.northingM, zone: n.zone, hemisphere: n.hemisphere });
    return { lat: d.lat, lon: d.lon, mgrs: d.mgrs };
  } catch {
    return { eastingM: r2(n.eastingM), northingM: r2(n.northingM), zone: n.zone, hemisphere: n.hemisphere };
  }
}

/**
 * Направление в тыл стороны — только по сведениям самой стороны (Known), не по фактическим
 * позициям противника (Actual):
 *  1) известные стороне контакты противника (state.intel.contacts[side], оценка позиции
 *     estimatedPosition): тыл — от центра известных контактов через точку from дальше в тыл;
 *  2) без контактов — собственная геометрия стороны: заданный тыльный азимут, своя линия фронта →
 *     тыльная линия, ось разграничения + сторона развёртывания, либо сторона оси, на которой
 *     стоят свои подразделения при развёртывании (state.initialUnits);
 *  3) если и этого нет — точка этапа остаётся на месте сбора (никакого «юг для игрока»).
 */
const isFin = (v) => typeof v === "number" && Number.isFinite(v);

function sideGeoref(state) {
  const cands = [state?.terrain, state?.scene, state?.terrainRequest ? { bbox: state.terrainRequest.bbox } : null, state?.ao];
  for (const t of cands) {
    if (!t || typeof t !== "object") continue;
    const g = resolveAoGeoreference(t);
    if (g) return g;
  }
  return null;
}

/** Позиция в плоской сетке, общей с from: локальные метры либо UTM в зоне from. */
function toFrameOf(pos, from, state) {
  if (pos === undefined || pos === null || !from) return null;
  const n = normPos(pos, pos && typeof pos === "object" ? pos.mgrs ?? null : null,
    { ao: () => [hemisphereAoContext(state), from.frame === "utm" ? from : null] });
  if (!n) return null;
  if (n.frame === from.frame) {
    if (n.frame === "local" || (n.zone === from.zone && n.hemisphere === from.hemisphere)) return xy(n);
    return utmIntoZone(n, from.zone, from.hemisphere);
  }
  const g = sideGeoref(state);
  if (!g) return null;
  if (from.frame === "utm" && n.frame === "local") {
    const u = localToAoUtm(n, g);
    return u ? toFrameOf(u, from, state) : null;
  }
  if (from.frame === "local" && n.frame === "utm") {
    const q = utmIntoZone(n, g.zone, g.hemisphere);
    const a = (g.xAxisBearingDeg * Math.PI) / 180;
    const e = q.x - g.eastingM, nn = q.y - g.northingM;
    const dx = e * Math.sin(a) + nn * Math.cos(a);
    const dy = (-e * Math.cos(a) + nn * Math.sin(a)) * g.ySign;
    return { x: g.originLocalX + dx, y: g.originLocalY + dy };
  }
  return null;
}

function utmIntoZone(n, zone, hemisphere) {
  const ll = utmToLatLon(n.zone, n.hemisphere, n.eastingM, n.northingM);
  const re = latLonToUtm(ll.lat, ll.lon, { zone });
  let north = re.northingM;
  if (hemisphere === "N" && re.hemisphere === "S") north -= 10000000;
  if (hemisphere === "S" && re.hemisphere === "N") north += 10000000;
  return { x: re.eastingM, y: north };
}

function knownContactPoints(state, side, from) {
  const bag = state?.intel?.contacts?.[side];
  if (!bag || typeof bag !== "object") return [];
  const list = Array.isArray(bag) ? bag : Object.values(bag);
  const out = [];
  for (const c of list) {
    if (!c || typeof c !== "object" || c.expired) continue;
    const lvl = c.level ?? c.contactLevel ?? "none";
    if (lvl === "none") continue;
    const p = toFrameOf(c.estimatedPosition ?? c.position ?? null, from, state);
    if (p) out.push(p);
  }
  return out;
}

function centroidOf(pts) {
  if (!pts.length) return null;
  return { x: pts.reduce((a, p) => a + p.x, 0) / pts.length, y: pts.reduce((a, p) => a + p.y, 0) / pts.length };
}

function sideSetup(state, side) {
  for (const st of [state?.setup, state?.sandboxSetup, state?.scene?.setup]) {
    const ss = st?.sides?.[side];
    if (ss && typeof ss === "object") return ss;
  }
  return null;
}

function axisPointsOf(state, from) {
  const cands = [state?.contactAxis, state?.setup?.contactAxis, state?.sandboxSetup?.contactAxis, state?.scene?.contactAxis];
  for (const ax of cands) {
    if (!Array.isArray(ax) || ax.length < 2) continue;
    const pts = ax.map((p) => toFrameOf(p, from, state)).filter(Boolean);
    if (pts.length >= 2) return pts;
  }
  return null;
}

function axisBearingOf(state, from) {
  const pts = axisPointsOf(state, from);
  if (pts) {
    const a = pts[0], b = pts[pts.length - 1];
    if (Math.hypot(b.x - a.x, b.y - a.y) > EPS) return (Math.atan2(b.x - a.x, b.y - a.y) * 180) / Math.PI;
  }
  for (const loc of [state?.location, state?.setup?.location, state?.sandboxSetup?.location, state?.scene?.location]) {
    if (loc && isFin(loc.axisBearingDeg)) return loc.axisBearingDeg;
  }
  return null;
}

/** Сторона оси, на которой стоят свои подразделения при развёртывании: +1 слева, -1 справа, 0 неизвестно. */
function ownSideOfAxis(state, side, from, axisPts) {
  const own = (Array.isArray(state?.initialUnits) ? state.initialUnits : [])
    .filter((u) => u && sideOf(u.side) === side)
    .map((u) => toFrameOf(u.position ?? u.pos ?? null, from, state)).filter(Boolean);
  const c = centroidOf(own);
  if (!c) return 0;
  let best = null;
  for (let i = 0; i + 1 < axisPts.length; i++) {
    const a = axisPts[i], b = axisPts[i + 1];
    const L2 = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
    const t = L2 > 0 ? Math.max(0, Math.min(1, ((c.x - a.x) * (b.x - a.x) + (c.y - a.y) * (b.y - a.y)) / L2)) : 0;
    const px = a.x + (b.x - a.x) * t, py = a.y + (b.y - a.y) * t;
    const d = Math.hypot(c.x - px, c.y - py);
    if (!best || d < best.d) best = { d, cross: (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x) };
  }
  if (!best || best.d < 1) return 0;
  return best.cross > 0 ? 1 : -1;
}

/** Единичный вектор тыла { dx, dy, source } либо null. */
export function resolveRearDirection(state, side, fromPos) {
  const sd = sideOf(side);
  const from = normPos(fromPos, null, { ao: () => hemisphereAoContext(state) });
  if (!from || !sd) return null;
  const F = xy(from);
  const known = knownContactPoints(state, sd, from);
  if (known.length) {
    const c = centroidOf(known);
    const dx = F.x - c.x, dy = F.y - c.y;
    const L = Math.hypot(dx, dy);
    if (L > 1) return { dx: dx / L, dy: dy / L, source: "known_contacts" };
  }
  const area = state?.sideTasks?.[sd]?.area ?? null;
  if (area && isFin(area.rearBearingDeg)) {
    const a = (area.rearBearingDeg * Math.PI) / 180;
    return { dx: Math.sin(a), dy: Math.cos(a), source: "own_rear_bearing" };
  }
  if (area && Array.isArray(area.frontLine) && Array.isArray(area.rearLine)) {
    const f = centroidOf(area.frontLine.map((p) => toFrameOf(p, from, state)).filter(Boolean));
    const r = centroidOf(area.rearLine.map((p) => toFrameOf(p, from, state)).filter(Boolean));
    if (f && r && Math.hypot(r.x - f.x, r.y - f.y) > 1) {
      const L = Math.hypot(r.x - f.x, r.y - f.y);
      return { dx: (r.x - f.x) / L, dy: (r.y - f.y) / L, source: "own_front_rear_lines" };
    }
  }
  const axisBrg = axisBearingOf(state, from);
  if (axisBrg !== null) {
    let sign = 0;
    const ds = sideSetup(state, sd)?.deploySide;
    if (ds === "left") sign = -1;
    else if (ds === "right") sign = 1;
    else {
      const axisPts = axisPointsOf(state, from);
      if (axisPts) sign = -ownSideOfAxis(state, sd, from, axisPts);
    }
    if (sign !== 0) {
      const a = ((axisBrg + sign * 90) * Math.PI) / 180;
      return { dx: Math.sin(a), dy: Math.cos(a), source: ds ? "deployment_side" : "own_deployment_geometry" };
    }
  }
  return null;
}

function rearOffset(state, side, from, meters) {
  if (!from) return null;
  const dir = resolveRearDirection(state, side, from);
  if (!dir) return clone(from);
  const F = xy(from);
  const x = F.x + dir.dx * meters, y = F.y + dir.dy * meters;
  if (from.frame === "local") return { frame: "local", x, y };
  return { frame: "utm", zone: from.zone, hemisphere: from.hemisphere, eastingM: x, northingM: y };
}


// ------------------------------------------------------------------ доступ к бойцам и подразделениям

function unitsOf(state) {
  if (Array.isArray(state?.units)) return state.units.filter((u) => u && typeof u === "object");
  if (Array.isArray(state?.casevac?.units)) return state.casevac.units.filter((u) => u && typeof u === "object");
  return [];
}

function unitIdOf(u) {
  return u ? (u.id ?? u.unitId ?? null) : null;
}

function findUnit(state, unitId) {
  if (unitId === undefined || unitId === null) return null;
  return unitsOf(state).find((u) => u.id === unitId || u.unitId === unitId) ?? null;
}

function unitSoldiers(unit) {
  if (!unit || typeof unit !== "object") return [];
  for (const key of ["soldiers", "roster", "personnel"]) {
    if (Array.isArray(unit[key])) return unit[key].filter((s) => s && typeof s === "object");
  }
  return [];
}

function findSoldier(state, unitId, soldierId) {
  const u = findUnit(state, unitId);
  if (u) {
    const s = unitSoldiers(u).find((x) => x.id === soldierId);
    if (s) return s;
  }
  for (const x of unitsOf(state)) {
    const s = unitSoldiers(x).find((y) => y.id === soldierId);
    if (s) return s;
  }
  return null;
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

function soldierDead(s) {
  if (!s) return true;
  if (s.dead === true) return true;
  if (s.alive === false && !s.evacuated) return true;
  const m = med(s);
  if (m && (m.casualtyStatus === "dead" || m.consciousness === "dead")) return true;
  if (s.tccc && s.tccc.casualty && s.tccc.casualty.alive === false) return true;
  return false;
}

function soldierWounds(s) {
  const m = med(s);
  if (m && Array.isArray(m.wounds)) return m.wounds;
  if (Array.isArray(s?.wounds)) return s.wounds;
  return [];
}

/** Худшая тяжесть; "none" — боец не ранен. */
function soldierSeverity(s) {
  if (!s) return "none";
  let worst = 0;
  const c = s.tccc && s.tccc.casualty;
  if (c && Array.isArray(c.wounds) && c.wounds.length) worst = SEV_ORDER[worstSeverity({ wounds: c.wounds })] ?? 0;
  for (const w of soldierWounds(s)) worst = Math.max(worst, SEV_ORDER[normSev(w?.severity ?? w?.woundLevel)] ?? 0);
  const m = med(s);
  for (const d of [m?.woundLevel, s.woundLevel, s.severity, s.woundSeverity]) {
    const n = normSev(d);
    if (n) worst = Math.max(worst, SEV_ORDER[n]);
  }
  if (worst === 0 && m?.casualtyStatus && String(m.casualtyStatus).startsWith("wounded")) worst = 1;
  return ["none", "light", "moderate", "severe"][worst];
}

function soldierGoldenHour(s) {
  const c = s?.tccc && s.tccc.casualty;
  if (c && typeof c.minute === "number") return c.minute;
  const m = med(s);
  return num(s?.goldenHourElapsedMin, num(m?.goldenHourElapsedMin, 0));
}

function soldierLabel(s, id) {
  if (!s) return String(id);
  const base = s.shortName || s.fullName || s.name || s.id || id;
  return s.callsign ? base + " «" + s.callsign + "»" : base;
}

function isLitter(sev) {
  return sev !== "light";
}

/** В машине ли боец: явный признак бойца важнее признака подразделения (как в turn_engine). */
function soldierMounted(s, unit) {
  if (!s) return false;
  if (s.dismounted === true || s.mounted === false || s.inVehicle === false) return false;
  if (s.mounted === true || s.inVehicle === true) return true;
  if (unit?.dismounted === true || unit?.mounted === false) return false;
  return true;
}

/**
 * turn_engine спешивает живых бойцов потерянной машины до вызова collectVehicleCasualties.
 * Поэтому для уничтоженной машины пассажиром считается и спешенный боец, если есть след
 * потери машины: ранение с cause "vehicle_destroyed", deathCause "vehicle_destroyed"
 * или pendingVehicleLossResolution. Спешенный ранее боец без такого следа не берётся.
 */
function vehicleLossTrace(s) {
  if (!s) return false;
  if (s.deathCause === "vehicle_destroyed" || s.pendingVehicleLossResolution === true) return true;
  return soldierWounds(s).some((w) => w && w.cause === "vehicle_destroyed");
}

function passengerEligible(s, unit, vs) {
  if (soldierMounted(s, unit)) return true;
  if (vs !== "destroyed") return false;
  if (vehicleLossTrace(s)) return true;
  // Спешен движком при потере машины: своей позиции нет или она рядом с машиной.
  return false;
}

// ------------------------------------------------------------------ состояние

/** Создаёт state.vehicleCasevac при отсутствии. Возвращает его. */
export function ensureVehicleCasevacState(state) {
  if (!state || typeof state !== "object") throw new TypeError("ensureVehicleCasevacState: state required");
  let vc = state.vehicleCasevac;
  if (!vc || typeof vc !== "object") {
    vc = {
      version: STATE_VERSION,
      kind: "vehicle_casevac_state",
      nextSeq: 1,
      nextEventSeq: 1,
      lastTurnNumber: null,
      points: {},
      casualties: [],
      transports: {},
      delivered: [],
      lost: [],
      dismounted: [],
      events: [],
    };
    state.vehicleCasevac = vc;
  }
  if (!vc.points || typeof vc.points !== "object") vc.points = {};
  if (!Array.isArray(vc.casualties)) vc.casualties = [];
  if (!vc.transports || typeof vc.transports !== "object") vc.transports = {};
  for (const k of ["delivered", "lost", "dismounted", "events"]) if (!Array.isArray(vc[k])) vc[k] = [];
  if (typeof vc.nextSeq !== "number") vc.nextSeq = 1;
  if (typeof vc.nextEventSeq !== "number") vc.nextEventSeq = 1;
  return vc;
}

function logEvent(vc, bucket, ev, text) {
  const e = { seq: vc.nextEventSeq++, ...ev, text };
  vc.events.push(e);
  if (bucket) bucket.push(e);
  return e;
}

function markSoldier(s, status, extra = {}) {
  if (!s) return;
  s.casevacShuttle = { managed: true, status, source: "vehicle_casevac", ...extra };
}

// ------------------------------------------------------------------ таймлайн TCCC на бойце

function serializeCasualty(c) {
  const { timeline, soldier, ...rest } = c;
  void timeline; void soldier;
  return clone(rest);
}

function ensureTimeline(s) {
  if (!s.tccc || typeof s.tccc !== "object") {
    s.tccc = { version: 1, casualty: null, casevac: null, goldenHourWarningLogged: false, goldenHourExpiredLogged: false,
      partialAssistWasActive: false, lastTurnNumber: null, lastTurnMinutes: null };
  }
  if (!s.tccc.casualty) {
    const wounds = soldierWounds(s);
    let c;
    if (wounds.length) {
      c = createCasualty({ id: s.id, soldier: s, wounds: wounds.map((w, i) => ({
        id: w.id ?? (s.id + "_w" + (i + 1)), severity: normSev(w.severity ?? w.woundLevel) ?? "light", location: w.location ?? "leg" })) });
      for (const w of wounds) {
        const tw = c.wounds.find((x) => x.id === (w.id ?? null));
        if (!tw) continue;
        if (w.ifakApplied && !tw.ifakApplied) { tw.ifakApplied = true; tw.ifakMode = w.ifakMode ?? "buddy_aid"; tw.aidReceived = true; tw.bleedingControlled = true; }
        if ((w.clsApplied || w.clsStabilized) && !tw.clsApplied) { tw.clsApplied = true; tw.aidReceived = true; tw.bleedingControlled = true; c.fluidStabilized = true; }
      }
    } else {
      const lvl = soldierSeverity(s);
      c = createCasualty({ id: s.id, soldier: s, severity: lvl === "none" ? "light" : lvl });
    }
    const prior = soldierGoldenHour(s);
    if (prior > 0) c.minute = prior;
    s.tccc.casualty = serializeCasualty(c);
  }
  return s.tccc.casualty;
}

/**
 * Перенос помощи и новых ранений, записанных вне таймлайна (soldier_model / бой),
 * так же, как это делает мост tccc_turn_bridge перед своим тиком.
 */
function adoptExternal(s, c) {
  const sw = soldierWounds(s);
  sw.forEach((w, i) => {
    const id = w.id ?? (s.id + "_w" + (i + 1));
    if (c.wounds.some((x) => x.id === id)) return;
    if (!c.alive || c.evacuated) return;
    addWound(c, { id, severity: normSev(w.severity ?? w.woundLevel) ?? "light", location: w.location ?? "leg" });
  });
  for (const w of sw) {
    const tw = c.wounds.find((x) => x.id === w.id);
    if (!tw) continue;
    if (w.ifakApplied && !tw.ifakApplied) {
      tw.ifakApplied = true;
      tw.ifakMode = w.ifakMode ?? (w.aidMode === "self_aid" ? "self_aid" : "buddy_aid");
      tw.ifakAtMin = tw.ifakAtMin ?? c.minute;
      tw.aidReceived = true;
      tw.bleedingControlled = !(tw.ifakMode === "self_aid" && tw.severity !== "light");
      c.ifakUsesRemaining = Math.max(0, (c.ifakUsesRemaining ?? 1) - 1);
    }
    if ((w.clsApplied || w.clsStabilized) && !tw.clsApplied) {
      tw.clsApplied = true;
      tw.clsAtMin = tw.clsAtMin ?? c.minute;
      tw.aidReceived = true;
      tw.bleedingControlled = true;
      c.fluidStabilized = true;
    }
  }
  const a = c.partialAssist;
  if (worstSeverity(c) === "light" && !(a.granted && !a.expired)) {
    const assisted = sw.find((w) => w.outcome === "assist" && (normSev(w.severity ?? w.woundLevel) ?? "light") === "light");
    if (assisted) {
      const m = med(s);
      const dur = Number(assisted.assistDurationMin ?? m?.assistDurationMin ?? 0);
      if (dur > 0) {
        a.granted = true;
        a.rolled = true;
        a.expired = false;
        a.effectiveness = Math.min(Number(assisted.assistEffectiveness ?? 0.35), 0.6);
        a.durationMin = dur;
        a.startMin = c.minute;
        a.endMin = c.minute + dur;
        a.source = "soldier_model";
      }
    }
  }
}

function restoreTimeline(s) {
  const saved = ensureTimeline(s);
  const c = createCasualty({ id: saved.id ?? s.id, severity: "light" });
  Object.assign(c, clone(saved));
  c.soldier = s;
  c.timeline = [];
  c.partialAssist = { granted: false, rolled: false, probability: 0, effectiveness: 0, startMin: null, endMin: null, expired: false, ...(saved.partialAssist || {}) };
  c.aidEvents = Array.isArray(c.aidEvents) ? c.aidEvents : [];
  adoptExternal(s, c);
  if ((!c.alive || soldierDead(s)) && c.alive) {
    c.alive = false;
    c.diedAtMin = c.diedAtMin ?? c.minute;
    c.deathCause = c.deathCause ?? "died_before_timeline";
  }
  return c;
}

/** Синхронизация полей бойца с таймлайном без полного исцеления. */
function syncBack(s, c) {
  s.tccc.casualty = serializeCasualty(c);
  const snap = snapshotCasualty(c);
  s.goldenHourElapsedMin = c.minute;
  const m = med(s);
  if (m) {
    m.goldenHourElapsedMin = c.minute;
    const sw = Array.isArray(m.wounds) ? m.wounds : [];
    for (const w of c.wounds) {
      const t = sw.find((x) => x.id === w.id);
      if (t) { t.severity = w.severity; t.woundLevel = w.severity; }
    }
    if (c.wounds.length) m.woundLevel = snap.severity;
  }
  s.bloodLoss = c.bloodLoss;
  s.shock = c.shock;
  if (!c.alive) {
    s.alive = false;
    if (m) { m.casualtyStatus = "dead"; m.consciousness = "dead"; m.combatEffectiveness = 0; m.canAssistSquad = false; }
  } else if (m && c.wounds.length) {
    m.casualtyStatus = c.evacuated ? "evacuated" : snap.casualtyStatus;
  }
  // Раненый никогда не возвращается в «здоров».
  s.combatCapable = false;
  if (m) {
    m.combatCapable = false;
    if (!(m.combatEffectiveness < 1)) m.combatEffectiveness = 0;
  }
  if (c.evacuated) {
    s.evacuated = true;
    s.outOfAction = true;
    if (m) { m.evacuated = true; m.evacRequired = false; m.canAssistSquad = false; }
  }
}

function soldierRng(rng, turnNumber, soldierId, salt) {
  const base = isRng(rng) ? rng : createRng("vehicle_casevac:" + turnNumber);
  return typeof base.fork === "function" ? base.fork("vehicle_casevac:" + turnNumber + ":" + salt + ":" + soldierId) : base;
}

// ------------------------------------------------------------------ запасной путь без выделенных эвакомашин

/**
 * Есть ли у стороны челночная CASEVAC-система (state.casevac со списком машин).
 * В живой партии её создаёт turn_engine; изолированные вызовы модуля без неё
 * сохраняют прежнее поведение цепочки.
 */
function shuttleSystemPresent(state) {
  return Boolean(state?.casevac && typeof state.casevac === "object" && Array.isArray(state.casevac.vehicles));
}

/** Исправные санитарные машины челночного CASEVAC своей стороны. */
const isNonToeCasevac = (x) => Boolean(x && (/^(stab_rear_|medevac_hq_)/.test(String(x.id ?? "")) || x.isDefault === true || x.placeholder === true));

function shuttleAmbulances(state, side) {
  if (!shuttleSystemPresent(state)) return [];
  if (state.casevac.staging?.defaultPlacement === true) return [];
  const stabs = Array.isArray(state.casevac.stabPoints) ? state.casevac.stabPoints : [];
  if (!stabs.some((p) => p && !isNonToeCasevac(p) && (!p.side || sideOf(p.side) === side))) return [];
  return state.casevac.vehicles.filter((v) => v && !isNonToeCasevac(v) && (!v.side || sideOf(v.side) === side)
    && v.stage !== "destroyed" && v.stage !== "immobilized");
}

function hasIdleEvacTransport(state, vc, side) {
  return evacTransports(state, vc, side).some((t) => t.phase === "idle" && (!Array.isArray(t.onboard) || t.onboard.length === 0));
}

/**
 * Режим эвакуации стороны:
 *  - "chain": есть свободная выделенная машина evac/both — трёхэтапная цепочка;
 *  - "shuttle": выделенных нет или все они заняты, но есть санитарная машина челночного CASEVAC — заявка в челнок;
 *  - "none": нет ни выделенных, ни челночных машин — боец не берётся под управление;
 *  - "legacy": челночной системы в состоянии нет (изолированный вызов) — прежнее поведение.
 */
function evacuationMode(state, vc, side) {
  const transports = evacTransports(state, vc, side);
  if (transports.length) {
    if (hasIdleEvacTransport(state, vc, side)) return "chain";
    if (shuttleSystemPresent(state) && shuttleAmbulances(state, side).length) return "shuttle";
    return "chain";
  }
  if (!shuttleSystemPresent(state)) return "legacy";
  if (shuttleAmbulances(state, side).length) return "shuttle";
  return "none";
}

function linkShuttleUnits(state) {
  const cv = state.casevac;
  if (!Array.isArray(cv.units) && Array.isArray(state.units)) {
    Object.defineProperty(cv, "units", { value: state.units, writable: true, enumerable: false, configurable: true });
  }
  return cv;
}

/** Заявка в челночный CASEVAC от имени цепочки (временная метка vehicle_casevac снимается на время заявки). */
function handToShuttle(state, rec, s, turn, events, vc) {
  const cv = linkShuttleUnits(state);
  const saved = s ? s.casevacShuttle : null;
  if (s && saved && saved.source === "vehicle_casevac") delete s.casevacShuttle;
  const pickup = rec.points?.platoon ?? rec.pos ?? null;
  let res;
  try {
    res = shuttleRequestCasevac(cv, { unitId: rec.unitId ?? rec.vehicleUnitId, soldierIds: [rec.soldierId],
      pickupPos: pickup ? describeNorm(pickup) : null, priority: 0, requestedTurn: turn, side: rec.side });
  } catch (e) {
    res = { ok: false, reason: String(e?.message ?? e), rejected: [] };
  }
  const accepted = Boolean(res && res.ok) && !(res.rejected || []).some((x) => x.soldierId === rec.soldierId);
  if (!accepted) {
    if (s && saved && !s.casevacShuttle) s.casevacShuttle = saved;
    return { ok: false, reason: res?.reason ?? (res?.rejected || [])[0]?.reason ?? "rejected" };
  }
  if (s) {
    s.casevacRequested = true;
    s.casevacShuttle = { ...(s.casevacShuttle || {}), status: s.casevacShuttle?.status ?? "queued", source: "casevac_shuttle", via: "vehicle_casevac_fallback" };
  }
  const busyFallback = evacTransports(state, vc, rec.side).length > 0;
  logEvent(vc, events, { type: "fallback_shuttle_requested", turnNumber: turn, side: rec.side, vehicleUnitId: rec.vehicleUnitId, soldierId: rec.soldierId, requestId: res.requestId ?? null, reason: busyFallback ? "dedicated_evac_busy" : "no_dedicated_evac" },
    "Запасная эвакуация: " + (busyFallback ? "выделенные эвакомашины заняты, " : "выделенных эвакомашин нет, ") + rec.label + " передан в заявку челночного CASEVAC"
      + (res.requestId ? " " + res.requestId : "") + " на санитарную машину; золотой час продолжает идти.");
  return { ok: true, requestId: res.requestId ?? null };
}

function releaseSoldier(s) {
  if (s && s.casevacShuttle && s.casevacShuttle.source === "vehicle_casevac") delete s.casevacShuttle;
}

// ------------------------------------------------------------------ сбор раненых

function passengerUnitsOf(state, unit) {
  const vid = unitIdOf(unit);
  const out = [];
  const ids = new Set();
  for (const key of ["passengerUnitIds", "embarkedUnitIds", "mountedUnitIds", "carriedUnitIds"]) {
    if (Array.isArray(unit?.[key])) for (const id of unit[key]) ids.add(id);
  }
  for (const key of ["passengers", "embarkedUnits", "mountedUnits"]) {
    if (Array.isArray(unit?.[key])) for (const p of unit[key]) if (p && typeof p === "object" && (p.id || p.unitId) && Array.isArray(p.soldiers)) out.push(p);
  }
  for (const u of unitsOf(state)) {
    if (u === unit) continue;
    const ref = u.embarkedIn ?? u.mountedIn ?? u.transportUnitId ?? u.carriedBy ?? u.embarkedVehicleId ?? null;
    if ((ref !== null && vid !== null && ref === vid) || (vid !== null && ids.has(u.id))) out.push(u);
  }
  return [...new Set(out)];
}

function resolveSoldierRef(ref, pools) {
  if (ref && typeof ref === "object") return ref;
  for (const p of pools) {
    const s = p.find((x) => x.id === ref);
    if (s) return s;
  }
  return null;
}

/**
 * collectVehicleCasualties(state, unit, { turnNumber, vehicleState })
 * Собирает живых раненых членов экипажа и пассажиров уничтоженной/обездвиженной машины
 * на место сбора раненых взвода (позиция машины). Идемпотентно по паре машина+боец.
 */
export function collectVehicleCasualties(state, unit, { turnNumber = null, vehicleState = undefined } = {}) {
  const vc = ensureVehicleCasevacState(state);
  const events = [];
  const collected = [];
  const dismounted = [];
  const dead = [];
  const already = [];
  if (!unit || typeof unit !== "object") {
    return { ok: false, reasonRu: "Не указана машина.", collected, dismounted, dead, alreadyCollected: already, events };
  }
  const vs = vehicleState ?? classifyVehicleState(unit);
  const vid = unitIdOf(unit);
  const label = unit.name ?? vid ?? "машина";
  const turn = turnNumber ?? state.turn ?? state.turnNumber ?? 0;
  if (vs !== "destroyed" && vs !== "immobilized") {
    const why = vs === "crew_lost" ? "экипаж выбыл, но машина не уничтожена и не обездвижена" : "машина исправна";
    return { ok: false, reasonRu: "Сбор раненых экипажа не выполняется: " + why + " («" + label + "», состояние " + vs + ").",
      vehicleState: vs, collected, dismounted, dead, alreadyCollected: already, events };
  }
  const side = sideOf(unit.side) ?? sideOf(state.playerSide ?? "zsu");
  const vpos = unitPos(unit, state);

  const crew = crewMembers(unit).filter((s) => s && typeof s === "object");
  const crewSet = new Set(crew);
  const crewIds = new Set(crew.filter((s) => s.id != null).map((s) => s.id));
  const own = unitSoldiers(unit);
  const pools = [own, ...passengerUnitsOf(state, unit).map(unitSoldiers)];
  const candidates = [];
  const seen = new Set();
  const push = (s, role, owner) => {
    if (!s || typeof s !== "object") return;
    const key = s.id ?? s;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ s, role, owner });
  };
  for (const c of crew) push(resolveSoldierRef(c, pools), "crew", unit);
  for (const s of own) {
    if (crewSet.has(s) || (s.id != null && crewIds.has(s.id))) continue;
    if (!passengerEligible(s, unit, vs)) continue;
    push(s, "passenger", unit);
  }
  for (const pu of passengerUnitsOf(state, unit)) {
    for (const s of unitSoldiers(pu)) {
      if (!passengerEligible(s, pu, vs) && !soldierMounted(s, unit)) continue;
      push(s, "passenger", pu);
    }
  }
  for (const key of ["passengers", "embarked"]) {
    if (Array.isArray(unit[key])) for (const p of unit[key]) {
      if (p && typeof p === "object" && Array.isArray(p.soldiers)) continue;
      const s = resolveSoldierRef(p, pools);
      if (s && passengerEligible(s, unit, vs)) push(s, "passenger", unit);
    }
  }

  const stateRu = vs === "destroyed" ? "уничтожена" : "обездвижена";
  // Ранее собранные или спешенные бойцы этой машины уже спешены (dismounted), поэтому
  // при повторном вызове они не попадают в кандидаты: учитываем их по записям состояния.
  for (const rec0 of [...vc.casualties, ...vc.delivered, ...vc.lost, ...vc.dismounted,
    ...(Array.isArray(vc.fallbackHanded) ? vc.fallbackHanded : []), ...(Array.isArray(vc.fallbackUnmanaged) ? vc.fallbackUnmanaged : [])]) {
    if (rec0.vehicleUnitId !== vid || rec0.soldierId == null || seen.has(rec0.soldierId)) continue;
    const s0 = findSoldier(state, rec0.unitId, rec0.soldierId);
    if (s0) push(s0, rec0.role ?? "passenger", findUnit(state, rec0.unitId) ?? unit);
  }
  for (const { s, role, owner } of candidates) {
    const sid = s.id ?? null;
    const prev = vc.casualties.find((c) => c.vehicleUnitId === vid && c.soldierId === sid)
      ?? vc.delivered.find((c) => c.vehicleUnitId === vid && c.soldierId === sid)
      ?? vc.lost.find((c) => c.vehicleUnitId === vid && c.soldierId === sid)
      ?? (vc.fallbackHanded || []).find((c) => c.vehicleUnitId === vid && c.soldierId === sid)
      ?? (vc.fallbackUnmanaged || []).find((c) => c.vehicleUnitId === vid && c.soldierId === sid);
    const roleRu = role === "crew" ? "член экипажа" : "пассажир";
    if (soldierDead(s)) {
      dead.push({ soldierId: sid, role });
      continue;
    }
    if (prev) {
      already.push({ soldierId: sid, role, stage: prev.stage ?? null });
      continue;
    }
    if (vc.dismounted.some((d) => d.vehicleUnitId === vid && d.soldierId === sid)) continue;
    const sev = soldierSeverity(s);
    if (sev === "none" || s.evacuated === true) {
      s.dismounted = true;
      s.mounted = false;
      s.inVehicle = false;
      const rec = { soldierId: sid, unitId: unitIdOf(owner), vehicleUnitId: vid, side, role, turnNumber: turn };
      dismounted.push({ soldierId: sid, role });
      if (!vc.dismounted.some((d) => d.vehicleUnitId === vid && d.soldierId === sid)) vc.dismounted.push(rec);
      logEvent(vc, events, { type: "survivor_dismounted", turnNumber: turn, side, vehicleUnitId: vid, soldierId: sid, role },
        "Спешивание: " + soldierLabel(s, sid) + " (" + roleRu + ", «" + label + "», машина " + stateRu + ") не ранен, покинул машину; эвакуация не требуется.");
      continue;
    }
    ensureTimeline(s);
    const rec = {
      seq: vc.nextSeq++,
      soldierId: sid,
      unitId: unitIdOf(owner),
      vehicleUnitId: vid,
      side,
      role,
      vehicleState: vs,
      severity: sev,
      goldenHourElapsedMin: soldierGoldenHour(s),
      stage: "platoon",
      status: "waiting_platoon",
      pos: clone(vpos),
      points: { platoon: clone(vpos), company: null, battalion: null },
      transportId: null,
      walkRemainingM: null,
      collectedTurn: turn,
      stageTurns: { platoon: turn, company: null, battalion: null },
      label: soldierLabel(s, sid),
    };
    stagePoint(state, vc, rec, "company");
    stagePoint(state, vc, rec, "battalion");
    s.dismounted = true;
    s.mounted = false;
    s.inVehicle = false;
    s.combatCapable = false;
    const mode = evacuationMode(state, vc, side);
    let route = "chain";
    if (mode === "chain" || mode === "legacy") {
      vc.casualties.push(rec);
      markSoldier(s, "waiting_platoon", { stage: "platoon", vehicleUnitId: vid });
    } else if (mode === "shuttle" && handToShuttle(state, rec, s, turn, events, vc).ok) {
      route = "shuttle";
      vc.fallbackHanded = Array.isArray(vc.fallbackHanded) ? vc.fallbackHanded : [];
      vc.fallbackHanded.push({ soldierId: sid, unitId: rec.unitId, vehicleUnitId: vid, side, role, turnNumber: turn });
    } else {
      route = "unmanaged";
      vc.fallbackUnmanaged = Array.isArray(vc.fallbackUnmanaged) ? vc.fallbackUnmanaged : [];
      vc.fallbackUnmanaged.push({ soldierId: sid, unitId: rec.unitId, vehicleUnitId: vid, side, role, turnNumber: turn });
      logEvent(vc, events, { type: "fallback_unmanaged", turnNumber: turn, side, vehicleUnitId: vid, soldierId: sid },
        "Эвакуация из машины: " + rec.label + " (" + roleRu + ", " + SEV_RU[sev] + " ранение) — выделенных и санитарных машин нет, боец остаётся под обычным учётом TCCC.");
    }
    collected.push({ soldierId: sid, role, severity: sev, goldenHourElapsedMin: rec.goldenHourElapsedMin, route });
    logEvent(vc, events, { type: "casualty_collected", turnNumber: turn, side, vehicleUnitId: vid, soldierId: sid, role, severity: sev, goldenHourElapsedMin: rec.goldenHourElapsedMin },
      "Сбор раненых: " + rec.label + " (" + roleRu + ", " + SEV_RU[sev] + " ранение, «" + label + "», машина " + stateRu
        + ") перенесён на место сбора раненых взвода; ЗЧ " + rec.goldenHourElapsedMin + " мин, отсчёт продолжается.");
  }
  const reasonRu = collected.length
    ? "На место сбора раненых взвода перенесено раненых: " + collected.length + "."
    : (already.length ? "Раненые этой машины уже собраны ранее." : "Раненых экипажа и пассажиров для эвакуации нет.");
  return { ok: true, reasonRu, vehicleState: vs, collected, dismounted, dead, alreadyCollected: already, events, logEntries: events.map((e) => e.text) };
}

// ------------------------------------------------------------------ пункты этапов

function logisticsNodes(state, side) {
  const store = state?.logisticsBySide ?? state?.setup?.logisticsBySide ?? null;
  if (!store || typeof store !== "object") return [];
  for (const [k, net] of Object.entries(store)) {
    if (sideOf(k) === side && net && Array.isArray(net.nodes)) return net.nodes;
  }
  return [];
}

function nearest(points, from) {
  let best = null;
  let bd = Infinity;
  for (const p of points) {
    const d = from ? dist(p.pos, from) : 0;
    if (!best || d < bd) { best = p; bd = d; }
  }
  return best;
}

function companyIdOfUnit(state, unit) {
  const side = sideOf(unit?.side);
  for (const n of logisticsNodes(state, side)) {
    if (n.kind === "company_medical_post" && Array.isArray(n.anchorUnitIds) && n.anchorUnitIds.includes(unitIdOf(unit))) return n.companyId ?? null;
  }
  return unit?.companyId ?? null;
}

/**
 * Позиции этапов для записи раненого. Переопределение setVehicleCasevacPoints →
 * узлы сети тыла (медпост роты / медпункт батальона) → стабпункты state.casevac →
 * смещение в тыл от места сбора взвода.
 */
function stagePoint(state, vc, rec, stage) {
  if (stage === "platoon") return rec.points.platoon ?? rec.pos;
  if (rec.points[stage]) return rec.points[stage];
  const side = rec.side;
  const ov = vc.points[side]?.[stage];
  if (ov) { rec.points[stage] = clone(ov); return rec.points[stage]; }
  const from = rec.points.platoon ?? rec.pos;
  const nodes = logisticsNodes(state, side);
  if (stage === "company") {
    const unit = findUnit(state, rec.vehicleUnitId) ?? findUnit(state, rec.unitId);
    const co = unit ? companyIdOfUnit(state, unit) : null;
    let posts = nodes.filter((n) => n.kind === "company_medical_post").map((n) => ({ pos: normPos(n.position, n.mgrs ?? null, { unit: () => ({ hemisphere: n.hemisphere }), ao: () => [hemisphereAoContext(state), from?.frame === "utm" ? from : null] }), companyId: n.companyId ?? null })).filter((p) => p.pos);
    if (co !== null) {
      const own = posts.filter((p) => p.companyId === co);
      if (own.length) posts = own;
    }
    const best = nearest(posts, from);
    if (best) { rec.points.company = clone(best.pos); return rec.points.company; }
  } else {
    const bn = nodes.filter((n) => n.kind === "battalion_medical").map((n) => ({ pos: normPos(n.position, n.mgrs ?? null, { unit: () => ({ hemisphere: n.hemisphere }), ao: () => [hemisphereAoContext(state), from?.frame === "utm" ? from : null] }) })).filter((p) => p.pos);
    const best = nearest(bn, from);
    if (best) { rec.points.battalion = clone(best.pos); return rec.points.battalion; }
    const stabs = (state?.casevac?.stabPoints || []).filter((p) => p && state.casevac.staging?.defaultPlacement !== true && !isNonToeCasevac(p) && (!p.side || sideOf(p.side) === side))
      .map((p) => ({ pos: normPos(p.pos, p.mgrs ?? null, { unit: () => ({ hemisphere: p.hemisphere }), ao: () => [hemisphereAoContext(state), from?.frame === "utm" ? from : null] }) })).filter((p) => p.pos);
    const bs = nearest(stabs, from);
    if (bs) { rec.points.battalion = clone(bs.pos); return rec.points.battalion; }
  }
  const off = stage === "company" ? VEHICLE_CASEVAC_DEFAULTS.companyRearOffsetM : VEHICLE_CASEVAC_DEFAULTS.battalionRearOffsetM;
  rec.points[stage] = rearOffset(state, side, from, off);
  return rec.points[stage];
}

/** Переопределение позиций этапов для стороны: { platoon?, company?, battalion? }. null снимает переопределение. */
export function setVehicleCasevacPoints(state, side, points = {}) {
  const vc = ensureVehicleCasevacState(state);
  const sd = sideOf(side);
  if (!sd) return { ok: false, reasonRu: "Не указана сторона." };
  if (!vc.points[sd]) vc.points[sd] = {};
  const changed = [];
  for (const stage of VEHICLE_CASEVAC_STAGES) {
    if (!(stage in (points || {}))) continue;
    if (points[stage] === null) { delete vc.points[sd][stage]; changed.push(stage); continue; }
    const n = normPos(points[stage]?.pos ?? points[stage], points[stage]?.mgrs ?? null, { ao: () => hemisphereAoContext(state) });
    if (!n) return { ok: false, reasonRu: "Некорректные координаты пункта «" + STAGE_RU[stage] + "»." };
    vc.points[sd][stage] = n;
    changed.push(stage);
  }
  // Сбросить ранее вычисленные позиции незавершённых этапов, чтобы применилось переопределение.
  for (const rec of vc.casualties) {
    if (rec.side !== sd) continue;
    for (const stage of changed) {
      if (stage === "platoon") continue;
      if (rec.stage === "company" && stage === "company") continue;
      rec.points[stage] = null;
    }
  }
  return { ok: true, reasonRu: "Пункты этапов эвакуации обновлены: " + (changed.map((s) => STAGE_RU[s]).join(", ") || "без изменений") + ".",
    points: clone(vc.points[sd]) };
}

// ------------------------------------------------------------------ выделенные эвакомашины

function logisticsCarriers(state, side) {
  const store = state?.logisticsBySide ?? state?.setup?.logisticsBySide ?? null;
  if (!store || typeof store !== "object") return [];
  for (const [k, net] of Object.entries(store)) {
    if (sideOf(k) === side && net && Array.isArray(net.carriers)) return net.carriers;
  }
  return [];
}

function vehicleMobilityClass(u) {
  const v = u?.vehicle && typeof u.vehicle === "object" ? u.vehicle : null;
  const raw = String(u?.mobilityClass ?? v?.mobilityClass ?? v?.chassis ?? u?.chassis ?? "").toLowerCase();
  if (raw.includes("track") || raw.includes("гусен")) return "tracked";
  const cat = String(v?.category ?? u?.equipment?.[0]?.category ?? "").toLowerCase();
  if (["tank", "ifv", "apc_tracked", "bmp"].includes(cat)) return "tracked";
  const type = String(v?.type ?? u?.vehicleProfileId ?? "").toLowerCase();
  if (/bmp|mtlb|mt-lb|tank|t64|t72|t80/.test(type)) return "tracked";
  return "wheeled";
}

/** Выделенные машины стороны с ролью evac/both, пригодные к движению. */
function evacTransports(state, vc, side) {
  const out = [];
  const seenUnits = new Set();
  for (const c of logisticsCarriers(state, side)) {
    if (!c || c.detached !== true || !EVAC_ROLES.has(c.detachRole)) continue;
    const u = findUnit(state, c.unitId);
    if (u && classifyVehicleState(u) !== "operational") continue;
    if (c.lost === true || c.destroyed === true) continue;
    seenUnits.add(c.unitId);
    out.push(makeTransport(vc, side, String(c.id), c, u, state));
  }
  for (const u of unitsOf(state)) {
    if (sideOf(u.side) !== side) continue;
    if (!EVAC_ROLES.has(u.detachRole) || u.detached === false) continue;
    if (seenUnits.has(unitIdOf(u))) continue;
    if (classifyVehicleState(u) !== "operational") continue;
    out.push(makeTransport(vc, side, String(unitIdOf(u)), u, u, state));
  }
  out.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return out;
}

function makeTransport(vc, side, id, src, unit, state = null) {
  let t = vc.transports[id];
  const pos = unitPos(unit, state);
  if (!t) {
    t = {
      id,
      side,
      unitId: unitIdOf(unit) ?? src.unitId ?? id,
      detachRole: src.detachRole,
      phase: "idle",
      pos: clone(pos),
      leg: null,
      fromStage: null,
      toStage: null,
      pickup: null,
      destination: null,
      onboard: [],
      phaseRemainingMin: 0,
      trips: 0,
      distanceTravelledM: 0,
    };
    vc.transports[id] = t;
  }
  t.detachRole = src.detachRole;
  if (!t.pos && pos) t.pos = clone(pos);
  const mc = src.mobilityClass ?? vehicleMobilityClass(unit);
  t.mobilityClass = mc === "tracked" ? "tracked" : "wheeled";
  t.litterCapacity = Math.max(0, Math.floor(num(src.litterCapacity, num(unit?.litterCapacity, VEHICLE_CASEVAC_DEFAULTS.litterCapacity))));
  t.ambulatoryCapacity = Math.max(0, Math.floor(num(src.ambulatoryCapacity, num(unit?.ambulatoryCapacity, VEHICLE_CASEVAC_DEFAULTS.ambulatoryCapacity))));
  t.maxSpeedKmh = num(src.maxSpeedKmh, num(unit?.maxSpeedKmh, CASEVAC_SHUTTLE_DEFAULTS.maxSpeedKmh[t.mobilityClass]));
  t.maxHp = num(src.maxHp, 100);
  t.hp = num(src.hp, t.maxHp);
  t.damaged = src.damaged === true;
  t.name = src.name ?? unit?.name ?? ("Эвакомашина " + id);
  return t;
}

// ------------------------------------------------------------------ приоритет

function refreshRec(state, rec) {
  const s = findSoldier(state, rec.unitId, rec.soldierId);
  if (s) {
    rec.severity = soldierSeverity(s) === "none" ? rec.severity : soldierSeverity(s);
    rec.goldenHourElapsedMin = soldierGoldenHour(s);
  }
  return s;
}

/** severe → moderate → light, затем больше прошедшего ЗЧ, затем FIFO (seq). */
export function compareVehicleCasevacCasualties(a, b) {
  const sa = SEV_ORDER[a.severity] ?? 0, sb = SEV_ORDER[b.severity] ?? 0;
  if (sa !== sb) return sb - sa;
  const ga = num(a.goldenHourElapsedMin, 0), gb = num(b.goldenHourElapsedMin, 0);
  if (Math.abs(ga - gb) > EPS) return gb - ga;
  return a.seq - b.seq;
}

function waitingAt(vc, side, stage) {
  const st = stage === "platoon" ? "waiting_platoon" : "waiting_company";
  return vc.casualties.filter((c) => c.side === side && c.status === st).sort(compareVehicleCasevacCasualties);
}

// ------------------------------------------------------------------ шаг хода

function travelMinutes(t, from, to, opts) {
  const d = dist(from, to);
  if (!Number.isFinite(d)) return { minutes: 0, distanceM: 0, kmh: 0 };
  const sp = effectiveVehicleSpeedKmh({ mobilityClass: t.mobilityClass, maxSpeedKmh: t.maxSpeedKmh, hp: t.hp, maxHp: t.maxHp, damaged: t.damaged, suppressed: false, pos: from },
    { weather: opts.weather ?? null, terrain: opts.terrain ?? null, atPos: from });
  return { minutes: (d / 1000) / sp.kmh * 60, distanceM: d, kmh: sp.kmh };
}

function loadMinutes(list) {
  const D = VEHICLE_CASEVAC_DEFAULTS;
  return D.loadBaseMin + list.reduce((n, c) => n + (isLitter(c.severity) ? D.loadLitterMin : D.loadAmbulatoryMin), 0);
}

function unloadMinutes(list) {
  const D = VEHICLE_CASEVAC_DEFAULTS;
  return D.unloadBaseMin + list.reduce((n, c) => n + (isLitter(c.severity) ? D.unloadLitterMin : D.unloadAmbulatoryMin), 0);
}

function planLoad(waiting, t) {
  const take = [];
  let litter = 0, amb = 0;
  for (const c of waiting) {
    if (isLitter(c.severity)) {
      if (litter < t.litterCapacity) { take.push(c); litter++; }
    } else if (amb < t.ambulatoryCapacity) { take.push(c); amb++; }
  }
  return take;
}

function deliverToBattalion(state, vc, rec, s, t, turnNumber, rng, events, delivered, kia) {
  let survived = true;
  let sev = rec.severity;
  if (s) {
    const c = restoreTimeline(s);
    sev = worstSeverity(c);
    if (c.alive && !c.evacuated) {
      const res = timelineCasevac(c, { rng: soldierRng(rng, turnNumber, rec.soldierId, "delivery") });
      survived = Boolean(res.survived);
    } else if (!c.alive) survived = false;
    syncBack(s, c);
    s.stabilizedAtStab = survived;
    s.casevacStatus = survived ? "stabilized_at_battalion_medical" : "evacuated_died";
    markSoldier(s, survived ? "delivered_battalion" : "evacuated_died", { stage: "battalion" });
    if (!survived) s.alive = false;
  }
  const out = {
    soldierId: rec.soldierId, unitId: rec.unitId, vehicleUnitId: rec.vehicleUnitId, side: rec.side, role: rec.role,
    severity: sev, goldenHourElapsedMin: s ? soldierGoldenHour(s) : rec.goldenHourElapsedMin,
    withinGoldenHour: (s ? soldierGoldenHour(s) : rec.goldenHourElapsedMin) <= VEHICLE_CASEVAC_DEFAULTS.goldenHourMin,
    transportId: t ? t.id : null, deliveredTurn: turnNumber, stage: "battalion",
    survived, healed: false, label: rec.label,
  };
  vc.casualties = vc.casualties.filter((x) => x !== rec);
  if (survived) {
    vc.delivered.push(out);
    delivered.push(out);
    logEvent(vc, events, { type: "casualty_delivered_battalion", turnNumber, ...out },
      "Доставлен на медицинский пункт батальона: " + rec.label + " (" + SEV_RU[sev] + " ранение, ЗЧ " + out.goldenHourElapsedMin + " мин"
        + (out.withinGoldenHour ? ", в пределах «золотого часа»" : ", «золотой час» превышен") + ")"
        + (t ? " машиной " + t.name : "") + " — эвакуирован, вне риска гибели по золотому часу; остаётся раненым, выведен из строя.");
  } else {
    vc.lost.push({ ...out, reason: "died_during_evacuation" });
    kia.push({ soldierId: rec.soldierId, unitId: rec.unitId, side: rec.side, reason: "died_during_evacuation" });
    logEvent(vc, events, { type: "casualty_died_during_evacuation", turnNumber, ...out },
      "Доставлен на медицинский пункт батальона: " + rec.label + " не пережил эвакуацию.");
  }
}

/**
 * stepVehicleCasevacTurn(state, { turnMinutes = 5, turnNumber, rng, weather, terrain })
 * Один шаг цепочки за ход: тик ЗЧ всем в цепочке, движение выделенных эвакомашин,
 * пеший переход легкораненых при отсутствии эвакомашин.
 */
export function stepVehicleCasevacTurn(state, options = {}) {
  const { turnMinutes = VEHICLE_CASEVAC_DEFAULTS.turnMinutes, rng = null } = options ?? {};
  const vc = ensureVehicleCasevacState(state);
  const turnNumber = options?.turnNumber ?? ((state.turn ?? state.turnNumber ?? 0));
  const minutes = Number.isFinite(turnMinutes) ? Math.max(0, turnMinutes) : VEHICLE_CASEVAC_DEFAULTS.turnMinutes;
  const events = [];
  const moved = [];
  const delivered = [];
  const kia = [];
  vc.lastTurnNumber = turnNumber;

  // 1. Тик таймлайна TCCC ровно на turnMinutes для всех в цепочке.
  for (const rec of [...vc.casualties]) {
    const s = findSoldier(state, rec.unitId, rec.soldierId);
    if (!s) continue;
    if (soldierDead(s)) {
      vc.casualties = vc.casualties.filter((x) => x !== rec);
      vc.lost.push({ soldierId: rec.soldierId, unitId: rec.unitId, side: rec.side, vehicleUnitId: rec.vehicleUnitId, reason: "dead", turnNumber });
      continue;
    }
    const c = restoreTimeline(s);
    if (c.evacuated) continue;
    const before = snapshotCasualty(c);
    const start = c.minute;
    advanceTo(c, start + minutes, soldierRng(rng, turnNumber, rec.soldierId, "tick"));
    const after = snapshotCasualty(c);
    syncBack(s, c);
    rec.goldenHourElapsedMin = c.minute;
    rec.severity = worstSeverity(c);
    if (!c.alive) {
      markSoldier(s, "died", { stage: rec.stage });
      vc.casualties = vc.casualties.filter((x) => x !== rec);
      vc.lost.push({ soldierId: rec.soldierId, unitId: rec.unitId, side: rec.side, vehicleUnitId: rec.vehicleUnitId, reason: "died_in_chain", diedAtMin: c.diedAtMin, turnNumber });
      kia.push({ soldierId: rec.soldierId, unitId: rec.unitId, side: rec.side, reason: "died_in_chain" });
      logEvent(vc, events, { type: "casualty_died_in_chain", turnNumber, side: rec.side, soldierId: rec.soldierId, stage: rec.stage, minute: c.diedAtMin },
        "Гибель до эвакуации: " + rec.label + " погиб на этапе «" + STAGE_RU[rec.stage] + "» (" + c.diedAtMin + " мин с момента ранения).");
      continue;
    }
    if (SEV_ORDER[after.severity] > SEV_ORDER[before.severity]) {
      logEvent(vc, events, { type: "casualty_worsened", turnNumber, side: rec.side, soldierId: rec.soldierId, from: before.severity, to: after.severity, minute: c.minute },
        "Ухудшение в цепочке эвакуации: " + rec.label + " — ранение " + SEV_RU[before.severity] + " → " + SEV_RU[after.severity] + " (ЗЧ " + c.minute + " мин).");
    }
    if (start < GOLDEN_HOUR_MIN && c.minute >= GOLDEN_HOUR_MIN) {
      logEvent(vc, events, { type: "golden_hour_expired", turnNumber, side: rec.side, soldierId: rec.soldierId, minute: c.minute },
        "«Золотой час» истёк: " + rec.label + " ещё не доставлен на медицинский пункт батальона (" + c.minute + " мин с момента ранения).");
    }
  }
  // Запасной путь: если у стороны больше нет выделенных эвакомашин, ожидающие
  // (не на борту) передаются челночному CASEVAC или снимаются с управления.
  // Тик этого хода уже сделан выше ровно один раз.
  {
    const modes = new Map();
    for (const rec of [...vc.casualties]) {
      if (rec.transportId !== null && rec.transportId !== undefined) continue;
      if (!modes.has(rec.side)) modes.set(rec.side, evacuationMode(state, vc, rec.side));
      const mode = modes.get(rec.side);
      if (mode === "chain" || mode === "legacy") continue;
      const s = findSoldier(state, rec.unitId, rec.soldierId);
      vc.casualties = vc.casualties.filter((x) => x !== rec);
      if (mode === "shuttle" && handToShuttle(state, rec, s, turnNumber, events, vc).ok) {
        vc.fallbackHanded = Array.isArray(vc.fallbackHanded) ? vc.fallbackHanded : [];
        vc.fallbackHanded.push({ soldierId: rec.soldierId, unitId: rec.unitId, vehicleUnitId: rec.vehicleUnitId, side: rec.side, role: rec.role, turnNumber });
        moved.push({ soldierId: rec.soldierId, from: rec.stage, to: "shuttle", mode: "fallback_shuttle" });
        continue;
      }
      releaseSoldier(s);
      vc.fallbackUnmanaged = Array.isArray(vc.fallbackUnmanaged) ? vc.fallbackUnmanaged : [];
      vc.fallbackUnmanaged.push({ soldierId: rec.soldierId, unitId: rec.unitId, vehicleUnitId: rec.vehicleUnitId, side: rec.side, role: rec.role, turnNumber });
      logEvent(vc, events, { type: "fallback_released", turnNumber, side: rec.side, soldierId: rec.soldierId },
        "Эвакуация из машины: " + rec.label + " снят с управления цепочкой — эвакомашин нет, дальше его ведёт обычный учёт TCCC.");
    }
  }

  // Погибшие в пути снимаются с борта.
  for (const t of Object.values(vc.transports)) {
    t.onboard = t.onboard.filter((sid) => vc.casualties.some((c) => c.soldierId === sid && c.transportId === t.id));
  }

  // 2. Перевозка выделенными эвакомашинами по сторонам.
  const canAutoDispatch = typeof options?.canAutoDispatch === "function" ? options.canAutoDispatch : null;
  const skipTransportIds = options?.skipTransportIds ?? null;
  const shouldSkipTransport = (id) => {
    if (!skipTransportIds) return false;
    if (typeof skipTransportIds.has === "function") return skipTransportIds.has(id);
    if (Array.isArray(skipTransportIds)) return skipTransportIds.includes(id);
    return false;
  };
  const sides = [...new Set(vc.casualties.map((c) => c.side).concat(Object.values(vc.transports).map((t) => t.side)))].sort();
  for (const side of sides) {
    if (canAutoDispatch && !canAutoDispatch(side)) continue;
    const transports = evacTransports(state, vc, side);
    const activeIds = new Set(transports.map((t) => t.id));
    // Машина, переставшая быть выделенной/исправной, высаживает ожидающих обратно.
    for (const t of Object.values(vc.transports)) {
      if (t.side !== side || activeIds.has(t.id)) continue;
      if (t.phase === "idle" && !t.onboard.length) continue;
      for (const sid of t.onboard) {
        const rec = vc.casualties.find((c) => c.soldierId === sid);
        if (rec) { rec.status = rec.stage === "company" ? "waiting_company" : "waiting_platoon"; rec.transportId = null; }
      }
      t.onboard = [];
      t.phase = "idle";
      t.leg = null;
    }
    for (const t of transports) {
      if (shouldSkipTransport(t.id)) continue;
      stepTransport(state, vc, t, side, minutes, turnNumber, rng, options, events, moved, delivered, kia);
    }

    // 3. Без эвакомашин: легкораненые идут пешком к медпосту роты (допущение).
    if (!transports.length) {
      for (const rec of vc.casualties.filter((c) => c.side === side && (c.status === "waiting_platoon" || c.status === "walking_to_company"))) {
        if (rec.severity !== "light") continue;
        const dest = stagePoint(state, vc, rec, "company");
        if (!dest || !rec.pos) continue;
        if (rec.status !== "walking_to_company") {
          rec.status = "walking_to_company";
          const s = findSoldier(state, rec.unitId, rec.soldierId);
          markSoldier(s, "walking_to_company", { stage: "platoon" });
          logEvent(vc, events, { type: "light_walking_to_company", turnNumber, side, soldierId: rec.soldierId },
            "Пеший переход: " + rec.label + " (лёгкое ранение) идёт к медицинскому посту роты — выделенных эвакомашин нет.");
        }
        const step = VEHICLE_CASEVAC_DEFAULTS.lightWalkSpeedKmh * 1000 / 60 * minutes;
        const left = dist(rec.pos, dest);
        if (step >= left - EPS) {
          rec.pos = clone(dest);
          rec.stage = "company";
          rec.status = "waiting_company";
          rec.stageTurns.company = turnNumber;
          const s = findSoldier(state, rec.unitId, rec.soldierId);
          markSoldier(s, "waiting_company", { stage: "company" });
          moved.push({ soldierId: rec.soldierId, from: "platoon", to: "company", mode: "walk" });
          logEvent(vc, events, { type: "casualty_arrived_company", turnNumber, side, soldierId: rec.soldierId, mode: "walk" },
            "Прибыл на медицинский пост роты: " + rec.label + " дошёл пешком; ЗЧ " + rec.goldenHourElapsedMin + " мин продолжает идти.");
        } else {
          rec.pos = along(rec.pos, dest, step);
        }
      }
      const waiting = vc.casualties.filter((c) => c.side === side && (c.status === "waiting_platoon" || c.status === "waiting_company"));
      if (waiting.length) {
        logEvent(vc, events, { type: "no_evac_vehicle", turnNumber, side, waiting: waiting.length },
          "Ожидание эвакуации: у стороны нет выделенных эвакомашин (evac/both), раненых ждут: " + waiting.length + "; ЗЧ продолжает идти.");
      }
    } else {
      // Появилась эвакомашина: пешие останавливаются там, где находятся, и ждут машину на месте сбора.
      for (const rec of vc.casualties.filter((c) => c.side === side && c.status === "walking_to_company")) {
        rec.status = "waiting_platoon";
        rec.pos = clone(rec.points.platoon ?? rec.pos);
      }
    }
  }

  return {
    turnNumber,
    turnMinutes: minutes,
    events,
    logEntries: events.map((e) => e.text),
    moved,
    delivered,
    kia,
    inChain: vc.casualties.length,
  };
}

function stepTransport(state, vc, t, side, minutes, turnNumber, rng, opts, events, moved, delivered, kia) {
  let remaining = minutes;
  let guard = 0;
  while (remaining > EPS && guard++ < 50) {
    if (t.phase === "idle") {
      // Выбрать плечо: место сбора взвода → медпост роты или медпост роты → медпункт батальона.
      const legs = [];
      const wp = waitingAt(vc, side, "platoon");
      const wc = waitingAt(vc, side, "company");
      if (wp.length && (t.litterCapacity > 0 || t.ambulatoryCapacity > 0)) legs.push({ from: "platoon", to: "company", list: wp });
      if (wc.length) legs.push({ from: "company", to: "battalion", list: wc });
      legs.sort((a, b) => compareVehicleCasevacCasualties(a.list[0], b.list[0]) || (a.from === "company" ? -1 : 1));
      let chosen = null;
      for (const leg of legs) {
        const loadable = planLoad(leg.list, t);
        if (loadable.length) { chosen = { ...leg, loadable }; break; }
      }
      if (!chosen) break;
      const anchor = chosen.loadable[0];
      const pickup = chosen.from === "platoon" ? (anchor.points.platoon ?? anchor.pos) : stagePoint(state, vc, anchor, "company");
      const destination = stagePoint(state, vc, anchor, chosen.to);
      t.leg = chosen.from + "_to_" + chosen.to;
      t.fromStage = chosen.from;
      t.toStage = chosen.to;
      t.pickup = clone(pickup);
      t.destination = clone(destination);
      t.planned = chosen.loadable.map((c) => c.soldierId);
      for (const c of chosen.loadable) { c.transportId = t.id; c.status = "assigned"; }
      t.trips += 1;
      t.phase = "to_pickup";
      logEvent(vc, events, { type: "evac_departed", turnNumber, side, transportId: t.id, from: t.fromStage, to: t.toStage, planned: [...t.planned], trip: t.trips },
        "Выезд эвакомашины: " + t.name + " (роль " + t.detachRole + ") направлена к пункту «" + STAGE_RU[t.fromStage] + "» за ранеными: " + t.planned.length
          + " (рейс №" + t.trips + ", далее — «" + STAGE_RU[t.toStage] + "»).");
      continue;
    }
    if (t.phase === "to_pickup" || t.phase === "to_destination") {
      const target = t.phase === "to_pickup" ? t.pickup : t.destination;
      const tv = travelMinutes(t, t.pos, target, opts ?? {});
      if (tv.minutes <= remaining + EPS) {
        t.distanceTravelledM = r2(t.distanceTravelledM + tv.distanceM);
        remaining -= tv.minutes;
        t.pos = clone(target);
        if (t.phase === "to_pickup") {
          const planned = (t.planned || []).map((sid) => vc.casualties.find((c) => c.soldierId === sid && c.transportId === t.id)).filter(Boolean);
          // На месте погрузки состав уточняется: погибшие выбыли, приоритет мог измениться.
          const stageWaiting = waitingAt(vc, side, t.fromStage).filter((c) => c.transportId === null || c.transportId === t.id);
          for (const c of planned) { c.transportId = null; c.status = c.stage === "company" ? "waiting_company" : "waiting_platoon"; }
          const pool = waitingAt(vc, side, t.fromStage).filter((c) => c.transportId === null);
          void stageWaiting;
          const take = planLoad(pool, t);
          for (const c of take) { c.transportId = t.id; c.status = "loading"; }
          t.planned = take.map((c) => c.soldierId);
          t.phase = "loading";
          t.phaseRemainingMin = loadMinutes(take);
          logEvent(vc, events, { type: "evac_loading", turnNumber, side, transportId: t.id, stage: t.fromStage, loading: [...t.planned] },
            "Погрузка: " + t.name + " прибыла на «" + STAGE_RU[t.fromStage] + "», грузит раненых: " + take.length
              + " (вместимость лежачих " + t.litterCapacity + ", сидячих " + t.ambulatoryCapacity + ").");
        } else {
          t.phase = "unloading";
          const onb = t.onboard.map((sid) => vc.casualties.find((c) => c.soldierId === sid)).filter(Boolean);
          t.phaseRemainingMin = unloadMinutes(onb);
          logEvent(vc, events, { type: "evac_unloading", turnNumber, side, transportId: t.id, stage: t.toStage, onboard: [...t.onboard] },
            "Выгрузка: " + t.name + " прибыла на «" + STAGE_RU[t.toStage] + "», раненых на борту: " + t.onboard.length + ".");
        }
        continue;
      }
      const frac = tv.minutes > EPS ? remaining / tv.minutes : 1;
      t.pos = along(t.pos, target, tv.distanceM * frac);
      t.distanceTravelledM = r2(t.distanceTravelledM + tv.distanceM * frac);
      remaining = 0;
      break;
    }
    if (t.phase === "loading") {
      if (t.phaseRemainingMin <= remaining + EPS) {
        remaining -= t.phaseRemainingMin;
        t.phaseRemainingMin = 0;
        const take = (t.planned || []).map((sid) => vc.casualties.find((c) => c.soldierId === sid && c.transportId === t.id)).filter(Boolean);
        t.onboard = take.map((c) => c.soldierId);
        for (const c of take) {
          c.status = t.toStage === "company" ? "in_transit_company" : "in_transit_battalion";
          const s = findSoldier(state, c.unitId, c.soldierId);
          markSoldier(s, c.status, { stage: c.stage, transportId: t.id });
          moved.push({ soldierId: c.soldierId, from: t.fromStage, to: t.toStage, mode: "vehicle", transportId: t.id });
        }
        t.planned = [];
        if (!t.onboard.length) {
          t.phase = "idle";
          t.leg = null;
          break;
        }
        t.phase = "to_destination";
        const leftBehind = waitingAt(vc, side, t.fromStage).length;
        logEvent(vc, events, { type: "evac_loaded", turnNumber, side, transportId: t.id, onboard: [...t.onboard], leftBehind },
          "Погрузка завершена: " + t.name + " везёт раненых: " + t.onboard.length + " на «" + STAGE_RU[t.toStage] + "»"
            + (leftBehind ? "; ожидают следующего рейса: " + leftBehind : "") + ".");
        continue;
      }
      t.phaseRemainingMin = r3(t.phaseRemainingMin - remaining);
      remaining = 0;
      break;
    }
    if (t.phase === "unloading") {
      if (t.phaseRemainingMin <= remaining + EPS) {
        remaining -= t.phaseRemainingMin;
        t.phaseRemainingMin = 0;
        for (const sid of t.onboard) {
          const rec = vc.casualties.find((c) => c.soldierId === sid);
          if (!rec) continue;
          const s = findSoldier(state, rec.unitId, rec.soldierId);
          rec.transportId = null;
          if (t.toStage === "company") {
            rec.stage = "company";
            rec.status = "waiting_company";
            rec.pos = clone(t.destination);
            rec.stageTurns.company = turnNumber;
            markSoldier(s, "waiting_company", { stage: "company" });
            logEvent(vc, events, { type: "casualty_arrived_company", turnNumber, side, soldierId: rec.soldierId, transportId: t.id, mode: "vehicle" },
              "Прибыл на медицинский пост роты: " + rec.label + " (" + SEV_RU[rec.severity] + " ранение) доставлен машиной " + t.name
                + "; ЗЧ " + rec.goldenHourElapsedMin + " мин продолжает идти до медицинского пункта батальона.");
          } else {
            rec.stage = "battalion";
            rec.stageTurns.battalion = turnNumber;
            deliverToBattalion(state, vc, rec, s, t, turnNumber, rng, events, delivered, kia);
          }
        }
        t.onboard = [];
        t.phase = "idle";
        t.leg = null;
        t.planned = [];
        continue;
      }
      t.phaseRemainingMin = r3(t.phaseRemainingMin - remaining);
      remaining = 0;
      break;
    }
    break;
  }
}

// ------------------------------------------------------------------ представления

function recView(rec) {
  return {
    soldierId: rec.soldierId, unitId: rec.unitId, vehicleUnitId: rec.vehicleUnitId, role: rec.role, severity: rec.severity,
    goldenHourElapsedMin: rec.goldenHourElapsedMin, stage: rec.stage, stageRu: STAGE_RU[rec.stage], status: rec.status,
    transportId: rec.transportId ?? null, pos: describeNorm(rec.pos), collectedTurn: rec.collectedTurn,
  };
}

/** Состояние цепочки эвакуации только для своей стороны. */
export function getVehicleCasevacView(state, side) {
  const vc = ensureVehicleCasevacState(state);
  const sd = sideOf(side);
  const mine = vc.casualties.filter((c) => c.side === sd);
  const byStage = { platoon: [], company: [], battalion: [] };
  for (const c of [...mine].sort(compareVehicleCasevacCasualties)) (byStage[c.stage] ?? (byStage[c.stage] = [])).push(recView(c));
  const transports = Object.values(vc.transports).filter((t) => t.side === sd).map((t) => ({
    id: t.id, unitId: t.unitId, detachRole: t.detachRole, phase: t.phase, leg: t.leg, pos: describeNorm(t.pos),
    onboard: [...t.onboard], litterCapacity: t.litterCapacity, ambulatoryCapacity: t.ambulatoryCapacity, trips: t.trips,
  }));
  return {
    side: sd,
    stages: byStage,
    inChain: mine.length,
    transports,
    availableEvacVehicles: evacTransports(state, vc, sd).map((t) => t.id),
    delivered: clone(vc.delivered.filter((d) => d.side === sd)),
    lost: clone(vc.lost.filter((d) => d.side === sd)),
    dismounted: clone(vc.dismounted.filter((d) => d.side === sd)),
    points: clone(vc.points[sd] ?? {}),
    events: clone(vc.events.filter((e) => e.side === undefined || e.side === null || e.side === sd)),
  };
}

/** Боец находится в цепочке эвакуации экипажей (собран, в пути, ожидает) или уже доставлен/погиб в ней. */
export function isInVehicleCasevac(state, soldierId) {
  const vc = state?.vehicleCasevac;
  if (!vc || soldierId === undefined || soldierId === null) return false;
  const has = (arr) => Array.isArray(arr) && arr.some((c) => c && c.soldierId === soldierId);
  // Переданные в челночный CASEVAC тоже исключаются из замены экипажа; оставленные без управления — нет.
  return has(vc.casualties) || has(vc.delivered) || has(vc.lost) || has(vc.fallbackHanded);
}

/** Готовый объект для registerVehicleCasevacApi(api) в src/turn_engine.js (OPORD). */
export const vehicleCasevacApi = Object.freeze({
  collectVehicleCasualties,
  stepVehicleCasevacTurn,
  isInVehicleCasevac,
});

/**
 * Завершает доставку раненого из vehicleCasevac на медпост роты или медпункт батальона
 * по назначенной задаче evac_casualties (без автоматического движения).
 */
export function finalizeVehicleCasevacDelivery(state, rec, {
  targetStage = "battalion",
  destPos = null,
  transportId = null,
  turnNumber = 0,
  rng = null,
  tickMinutes = 0,
} = {}) {
  const vc = ensureVehicleCasevacState(state);
  const s = findSoldier(state, rec.unitId, rec.soldierId);
  const events = [];
  const delivered = [];
  const kia = [];
  if (!s || soldierDead(s)) {
    vc.casualties = vc.casualties.filter((x) => x !== rec);
    return { ok: false, reason: "dead", events, delivered, kia };
  }
  if (tickMinutes > 0) {
    const c = restoreTimeline(s);
    if (!c.evacuated) {
      advanceTo(c, c.minute + tickMinutes, soldierRng(rng, turnNumber, rec.soldierId, "task_deliver_tick"));
      syncBack(s, c);
      rec.goldenHourElapsedMin = c.minute;
      rec.severity = worstSeverity(c);
      if (!c.alive) {
        markSoldier(s, "died", { stage: rec.stage });
        vc.casualties = vc.casualties.filter((x) => x !== rec);
        vc.lost.push({ soldierId: rec.soldierId, unitId: rec.unitId, side: rec.side, vehicleUnitId: rec.vehicleUnitId, reason: "died_in_chain", diedAtMin: c.diedAtMin, turnNumber });
        kia.push({ soldierId: rec.soldierId, unitId: rec.unitId, side: rec.side, reason: "died_in_chain" });
        return { ok: false, reason: "died_in_chain", events, delivered, kia };
      }
    }
  }
  if (targetStage === "company") {
    rec.pos = destPos ? clone(destPos) : clone(rec.points?.company ?? rec.pos);
    rec.stage = "company";
    rec.status = "waiting_company";
    rec.transportId = null;
    rec.stageTurns = rec.stageTurns || {};
    rec.stageTurns.company = turnNumber;
    markSoldier(s, "waiting_company", { stage: "company" });
    logEvent(vc, events, { type: "casualty_arrived_company", turnNumber, side: rec.side, soldierId: rec.soldierId, transportId },
      "Прибыл на медицинский пост роты: " + rec.label + "; ЗЧ " + rec.goldenHourElapsedMin + " мин продолжает идти.");
    return { ok: true, stage: "company", events, delivered, kia };
  }
  const fakeT = { id: transportId ?? "task_evac", name: transportId ?? "эвакомашина" };
  deliverToBattalion(state, vc, rec, s, fakeT, turnNumber, rng, events, delivered, kia);
  return { ok: true, survived: delivered.length > 0, stage: "battalion", events, delivered, kia };
}
