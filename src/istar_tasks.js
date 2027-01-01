// src/istar_tasks.js — Разведзадачи ISTAR: тактические БпЛА и РЭР/РТР нативно на MGRS (Пакет паритета 2).
// Объединяет матрицу задач ISTAR из wargamer-lab/engine/istar_tasks.js (NAI/TAI, индикатор, срок,
// статусы active/found/overdue/completed, уведомления) с непрерывной метрической LOS и зонами
// NAI/TAI из src/fow_istar.js, справочником тактических БпЛА/РЭР data/comms_ew_radar_uav.json
// (только тактические БпЛА, без БпЛА класса MALE) и оценкой подавления РЭБ src/comms_ew.js.
// Чистый ES-модуль без DOM. Состояние JSON-сериализуемо. Случайность — только src/rng.js.

import CATALOG from "../data/comms_ew_radar_uav.json" with { type: "json" };
import { getActiveAoGridFrame } from "./terrain_dem.js";
import { createRng } from "./rng.js";
import { describePosition, offsetMeters, distanceMeters, toUtm } from "./mgrs.js";
import {
  evaluateDetection, createIstarZone, isPointInIstarZone, normalizeSide, otherSide,
} from "./fow_istar.js";
import { jammingOnLink, evaluateGnssJamming } from "./comms_ew.js";
import { withBattleFrame, scopedBattleFrame, missingBattleFrame, asBattleFrame, contextBattleFrame, plainBattleFrame, frameOfPoint } from "./battle_grid_frame.js";

export const ISTAR_TASKS_CONTRACT_VERSION = "1.0.0";
export const ISTAR_TASKS_SCHEMA = "frago-mgrs-istar-tasks-v1";

export const TASK_STATUSES = Object.freeze({
  ACTIVE: "active", FOUND: "found", OVERDUE: "overdue", COMPLETED: "completed",
});

export const UAV_STATUSES = Object.freeze([
  "ready", "transit", "on_station", "returning", "recharging", "grounded", "lost", "crashed",
]);

/** Лётные характеристики по типу планера (игровые допущения, симметрично для обеих сторон). */
export const AIRFRAME_PROFILES = Object.freeze({
  quadcopter: Object.freeze({
    cruiseSpeedMps: 12, defaultAltitudeM: 120, maxWindMps: 12, windToleranceMps: 6,
    sensorRadiusM: 800, rechargeMin: 25, launchPrepMin: 3,
  }),
  fixed_wing: Object.freeze({
    cruiseSpeedMps: 25, defaultAltitudeM: 600, maxWindMps: 18, windToleranceMps: 10,
    sensorRadiusM: 1800, rechargeMin: 40, launchPrepMin: 10,
  }),
});

/** Резерв энергии на возврат: доля пути до базы сверх расчётной + фиксированный запас, мин. */
const RTB_RESERVE_FACTOR = 1.15;
const RTB_RESERVE_MIN = 2;
const ARRIVE_EPS_M = 2;
const ORBIT_POINTS = 8;

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const r1 = (v) => Math.round(v * 10) / 10;
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;

// ------------------------------------------------------------------ справочник

const MALE_RE = /bayraktar|tb-?2|orion|орион|байрактар|male|reaper|forpost|форпост/i;

function isMale(entry) {
  return MALE_RE.test(String(entry.id) + " " + String(entry.name ?? "")) || entry.uavClass === "male";
}

/** Тактические БпЛА из справочника (БпЛА класса MALE исключены). */
export function listTacticalUavs(side = null) {
  const s = side ? normalizeSide(side) : null;
  return (CATALOG.uavs || [])
    .filter((u) => u.category === "uav" && !isMale(u))
    .filter((u) => !s || u.side === "both" || u.side === s)
    .map((u) => clone(u));
}

export function getTacticalUavSpec(typeId) {
  const spec = (CATALOG.uavs || []).find((u) => u.id === typeId);
  if (!spec) throw new RangeError("Неизвестный тип БпЛА: " + typeId);
  if (isMale(spec)) throw new RangeError("БпЛА класса MALE не поддерживается тактическим уровнем: " + typeId);
  return clone(spec);
}

/** Средства РЭР/РТР из справочника. */
export function listSigintSystems(side = null) {
  const s = side ? normalizeSide(side) : null;
  return (CATALOG.sigint || []).filter((x) => !s || x.side === "both" || x.side === s).map((x) => clone(x));
}

export function getSigintSpec(typeId) {
  const spec = (CATALOG.sigint || []).find((x) => x.id === typeId);
  if (!spec) throw new RangeError("Неизвестное средство РЭР/РТР: " + typeId);
  return clone(spec);
}

// ------------------------------------------------------------------ позиции и геометрия

function activeGridZone() {
  const f = scopedBattleFrame() ?? getActiveAoGridFrame();
  return f && Number.isInteger(f.zone) ? f.zone : undefined;
}
function activeGridHemisphere() {
  const f = scopedBattleFrame() ?? getActiveAoGridFrame();
  if (!f) return missingBattleFrame("istar_tasks");
  return f.hemisphere === "S" ? "S" : "N";
}

export function worldPos(pos, context = null) {
  if (context) return withBattleFrame({ contexts: [asBattleFrame(context) ? { frame: asBattleFrame(context) } : context], active: getActiveAoGridFrame(), sources: [pos] }, () => worldPos(pos));
  let p = pos;
  if (p && typeof p === "object" && !p.utm && !p.pose && typeof p.mgrs !== "string" && typeof p.lat !== "number"
      && typeof p.eastingM !== "number" && typeof p.easting !== "number" && p.position) p = p.position;
  if (p && typeof p === "object" && typeof p.easting === "number" && p.eastingM === undefined) {
    const zone = p.zone ?? activeGridZone();
    if (zone === undefined) missingBattleFrame("istar_tasks");
    const hemisphere = p.hemisphere ?? (Number.isFinite(p.lat) ? null : activeGridHemisphere());
    p = { zone, hemisphere, eastingM: p.easting, northingM: p.northing };
  }
  if (p && typeof p === "object" && !Array.isArray(p) && !p.utm && !p.pose && typeof p.mgrs !== "string"
      && !(typeof p.lat === "number" && typeof p.lon === "number")) {
    const e = p.eastingM ?? p.x;
    const n = p.northingM ?? p.y;
    if (typeof e === "number" && typeof n === "number" && p.zone === undefined) {
      const f = scopedBattleFrame() ?? getActiveAoGridFrame();
      if (!f) missingBattleFrame("istar_tasks");
      p = { zone: f.zone, hemisphere: f.hemisphere, eastingM: e, northingM: n };
    } else if (typeof p.eastingM === "number" && typeof p.northingM === "number" && p.zone !== undefined && !p.hemisphere) {
      p = { ...p, hemisphere: activeGridHemisphere() };
    }
  }
  const d = describePosition(p);
  return { lat: d.lat, lon: d.lon, utm: { ...d.utm }, mgrs: d.mgrs };
}

function en(pos) {
  const q = pos && pos.utm ? pos.utm : pos;
  let u;
  try { u = toUtm(q); }
  catch (e) {
    if (!q || typeof q !== "object") throw e;
    if (typeof q.x === "number" || typeof q.eastingM === "number" || typeof q.easting === "number") u = worldPos(q).utm;
    else throw e;
  }
  return { e: u.eastingM, n: u.northingM };
}

function dist(a, b) { return distanceMeters(a.utm ?? a, b.utm ?? b); }

function moveToward(from, to, maxM) {
  const a = en(from); const b = en(to);
  const d = Math.hypot(b.e - a.e, b.n - a.n);
  if (d <= maxM + 1e-9) return { pos: worldPos(to), movedM: d, arrived: true };
  const k = maxM / d;
  const p = offsetMeters(from.utm ?? from, (b.e - a.e) * k, (b.n - a.n) * k);
  return { pos: worldPos(p), movedM: maxM, arrived: false };
}

function normalizeZone(zone) {
  if (!zone) return null;
  if (zone.shape && (zone.center || zone.vertices)) return clone(zone);
  return createIstarZone(zone);
}

function zoneCenter(zone) {
  if (zone.shape === "circle") return worldPos(zone.center ?? zone.centerMgrs);
  const vs = (zone.vertices ?? zone.verticesMgrs).map(en);
  const e = vs.reduce((s, v) => s + v.e, 0) / vs.length;
  const n = vs.reduce((s, v) => s + v.n, 0) / vs.length;
  const first = zone.vertices[0].utm ?? zone.vertices[0];
  const ref = frameOfPoint(first) ? toUtm(first) : worldPos(first).utm;
  return worldPos({ zone: ref.zone, hemisphere: ref.hemisphere ?? activeGridHemisphere(), eastingM: e, northingM: n });
}

function zoneExtentM(zone) {
  if (zone.shape === "circle") return zone.radiusM;
  const c = zoneCenter(zone);
  return Math.max(...zone.vertices.map((v) => dist(c, v)));
}

/** Маршрут патрулирования над зоной: орбита вокруг центра круга или обход вершин полигона. */
export function buildPatrolWaypoints(zone, airframe = "fixed_wing") {
  return withBattleFrame({ contexts: [zone], active: getActiveAoGridFrame(), sources: [zone, airframe] }, () => buildPatrolWaypointsWithBattleFrame(zone, airframe));
}

function buildPatrolWaypointsWithBattleFrame(zone, airframe = "fixed_wing") {
  const z = normalizeZone(zone);
  if (z.shape === "polygon") {
    return z.vertices.map((v) => worldPos(v));
  }
  const c = zoneCenter(z);
  const r = Math.max(60, Math.min(z.radiusM * 0.6, airframe === "quadcopter" ? 250 : 600));
  const pts = [];
  for (let i = 0; i < ORBIT_POINTS; i++) {
    const a = (2 * Math.PI * i) / ORBIT_POINTS;
    pts.push(worldPos(offsetMeters(c.utm, r * Math.sin(a), r * Math.cos(a))));
  }
  return pts;
}

// ------------------------------------------------------------------ погода

function weatherOf(env = {}) {
  const w = env.weather;
  const kind = String((typeof w === "object" && w ? (w.kind ?? w.type) : w) ?? "clear").toLowerCase();
  const windMps = Number(env.windMps ?? (typeof w === "object" && w ? w.windMps : undefined) ?? 0) || 0;
  const tempC = Number(env.temperatureC ?? env.tempC ?? (typeof w === "object" && w ? w.temperatureC : undefined) ?? 15);
  return { kind, windMps: Math.max(0, windMps), tempC: Number.isFinite(tempC) ? tempC : 15 };
}

const WEATHER_SENSOR_FACTOR = Object.freeze({
  clear: 1, overcast: 0.95, "облачно": 0.95, haze: 0.85, mist: 0.6, rain: 0.7, "дождь": 0.7,
  snow: 0.6, "снег": 0.6, storm: 0.4, "гроза": 0.4, fog: 0.3, "туман": 0.3,
});

/** Можно ли выпускать БпЛА данного планера при текущей погоде. */
export function weatherLaunchCheck(airframe, env = {}) {
  const prof = AIRFRAME_PROFILES[airframe] ?? AIRFRAME_PROFILES.fixed_wing;
  const w = weatherOf(env);
  const reasons = [];
  if (w.windMps > prof.maxWindMps) reasons.push("ветер " + r1(w.windMps) + " м/с выше предела " + prof.maxWindMps + " м/с");
  if (airframe === "quadcopter" && (w.kind === "storm" || w.kind === "гроза")) reasons.push("гроза");
  if (airframe === "quadcopter" && w.kind !== "snow" && (env.precipitation === "heavy" || env.heavyRain === true)) reasons.push("сильный дождь");
  return { ok: reasons.length === 0, reasons, windMps: w.windMps, weather: w.kind };
}

function weatherDrainFactor(airframe, env) {
  const prof = AIRFRAME_PROFILES[airframe] ?? AIRFRAME_PROFILES.fixed_wing;
  const w = weatherOf(env);
  const wind = 1 + 0.5 * clamp(w.windMps / prof.windToleranceMps, 0, 2) * (airframe === "quadcopter" ? 1 : 0.6);
  const cold = w.tempC < 0 ? 1 + Math.min(0.35, -w.tempC * 0.012) : 1;
  return wind * cold;
}

function weatherSensorFactor(env) {
  const w = weatherOf(env);
  return WEATHER_SENSOR_FACTOR[w.kind] ?? 1;
}

// ------------------------------------------------------------------ состояние

export function createIstarTasksState(opts = {}) {
  const seed = opts.seed ?? 1;
  const initialFrame = contextBattleFrame(opts);
  return {
    ...(initialFrame ? { frame: plainBattleFrame(initialFrame) } : {}),
    schema: ISTAR_TASKS_SCHEMA,
    contractVersion: ISTAR_TASKS_CONTRACT_VERSION,
    seed,
    rng: createRng(seed).getState(),
    timeMin: 0,
    turn: 0,
    seq: 0,
    uavs: [],
    missions: [],
    sigintTasks: [],
    sigintStations: [],
    zones: [],
    detections: [],
    decoys: [],
    logEntries: [],
  };
}

function rngOf(state) {
  const r = createRng(state.seed ?? 1);
  if (state.rng) r.setState(state.rng);
  return r;
}

function saveRng(state, r) { state.rng = r.getState(); }

function log(state, side, category, text, details = {}) {
  const entry = { seq: ++state.seq, timeMin: r2(state.timeMin), turn: state.turn, side: side ?? null, category, text, details };
  state.logEntries.push(entry);
  return entry;
}

function nextId(state, prefix) {
  state.seq += 1;
  return prefix + "_" + state.seq;
}

function findZone(state, zoneOrId, env = {}) {
  if (zoneOrId && typeof zoneOrId === "object") return normalizeZone(zoneOrId);
  const id = String(zoneOrId);
  const pools = [state.zones, env.zones, env.istarZones, env.intel?.zones];
  for (const p of pools) {
    if (Array.isArray(p)) {
      const z = p.find((q) => String(q.id) === id);
      if (z) return normalizeZone(z);
    }
  }
  return null;
}

/** Зарегистрировать зону NAI/TAI в состоянии задач ISTAR. */
export function registerIstarZone(state, spec) {
  return withBattleFrame({ contexts: [spec, state], active: getActiveAoGridFrame(), sources: [state, spec, spec?.waypoints, spec?.target, spec?.launchPos, spec?.home, spec?.base, spec?.verticesMgrs] }, () => registerIstarZoneWithBattleFrame(state, spec));
}

function registerIstarZoneWithBattleFrame(state, spec) {
  const z = normalizeZone(spec);
  const i = state.zones.findIndex((q) => q.id === z.id);
  if (i >= 0) state.zones[i] = z; else state.zones.push(z);
  return clone(z);
}

// ------------------------------------------------------------------ БпЛА

/**
 * Добавить тактический БпЛА на площадку запуска.
 * spec: { id?, typeId, side, base | baseMgrs | position, altitudeM? }
 */
export function addUav(state, spec = {}) {
  return withBattleFrame({ contexts: [spec, state], active: getActiveAoGridFrame(), sources: [state, spec, spec?.waypoints, spec?.target, spec?.launchPos, spec?.home, spec?.base, spec?.verticesMgrs] }, () => addUavWithBattleFrame(state, spec));
}

function addUavWithBattleFrame(state, spec = {}) {
  const cat = getTacticalUavSpec(spec.typeId);
  const side = normalizeSide(spec.side ?? (cat.side !== "both" ? cat.side : "zsu"));
  const baseRaw = spec.base ?? spec.baseMgrs ?? spec.position;
  if (baseRaw === undefined || baseRaw === null) throw new TypeError("addUav: не задана площадка запуска (base / baseMgrs / position)");
  const base = worldPos(baseRaw);
  const prof = AIRFRAME_PROFILES[cat.airframe] ?? AIRFRAME_PROFILES.fixed_wing;
  const uav = {
    id: spec.id ? String(spec.id) : nextId(state, "uav"),
    typeId: cat.id,
    name: cat.name,
    side,
    kind: "uav",
    isUav: true,
    airframe: cat.airframe,
    enduranceMin: cat.enduranceMin,
    batteryMin: typeof spec.batteryMin === "number" ? spec.batteryMin : cat.enduranceMin,
    rangeKm: cat.rangeKm,
    jamResistance: cat.jamResistance ?? 0.3,
    hasThermal: cat.hasThermal !== false,
    optics: cat.hasThermal !== false ? ["uav_eo", "uav_thermal"] : ["uav_eo"],
    cruiseSpeedMps: spec.cruiseSpeedMps ?? prof.cruiseSpeedMps,
    altitudeM: spec.altitudeM ?? Math.min(prof.defaultAltitudeM, cat.ceilingM ?? prof.defaultAltitudeM),
    sensorRadiusM: spec.sensorRadiusM ?? prof.sensorRadiusM,
    frequencyBandsMHz: clone(cat.frequencyBandsMHz),
    base,
    position: clone(base),
    status: "ready",
    missionId: null,
    linkStatus: "ok",
    linkQuality: 1,
    jammingLevel: 0,
    sensorEffectiveness: 1,
    autonomyMode: normalizeAutonomyMode(spec.autonomyMode ?? spec.commsLossBehavior ?? null),
    commsLost: false,
    hovering: false,
    intelBuffer: [],
    nognss: false,
    navStatus: "gnss_ok",
    navErrorM: 5,
    tags: [],
    distanceFlownM: 0,
    flightTimeMin: 0,
    rtbReason: null,
  };
  if (state.uavs.some((u) => u.id === uav.id)) throw new RangeError("duplicate UAV id: " + uav.id);
  state.uavs.push(uav);
  return clone(uav);
}

function uavById(state, id) {
  const u = state.uavs.find((x) => x.id === String(id));
  if (!u) throw new RangeError("БпЛА не найден: " + id);
  return u;
}

/**
 * Назначить БпЛА задачу патрулирования над зоной NAI/TAI.
 * spec: { uavId | typeId (+side, base), zone | zoneId, patrolDurationMin?, altitudeM?, turn? }
 */
export function assignUavMission(state, spec = {}, env = {}) {
  return withBattleFrame({ contexts: [env, spec, state], active: getActiveAoGridFrame(), sources: [state, spec, env, spec?.waypoints, spec?.target, spec?.launchPos, spec?.home, spec?.base, spec?.verticesMgrs] }, () => assignUavMissionWithBattleFrame(state, spec, env));
}

function assignUavMissionWithBattleFrame(state, spec = {}, env = {}) {
  let uav;
  if (spec.uavId) uav = uavById(state, spec.uavId);
  else { const uid = addUav(state, spec).id; uav = state.uavs.find((u) => u.id === uid); }
  const zone = findZone(state, spec.zone ?? spec.zoneId, env);
  if (!zone) return { ok: false, reason: "zone_not_found", error: "Зона NAI/TAI не найдена" };
  if (!["ready", "grounded"].includes(uav.status)) {
    return { ok: false, reason: "uav_busy", error: "БпЛА " + uav.name + " занят (" + uav.status + ")" };
  }
  const launch = weatherLaunchCheck(uav.airframe, env);
  const center = zoneCenter(zone);
  const toZoneM = dist(uav.base, center);
  if (toZoneM > uav.rangeKm * 1000) {
    return { ok: false, reason: "out_of_range", error: "Зона дальше радиуса действия БпЛА (" + r1(toZoneM / 1000) + " км > " + uav.rangeKm + " км)" };
  }
  const mission = {
    id: spec.missionId ? String(spec.missionId) : nextId(state, "mission"),
    uavId: uav.id,
    side: uav.side,
    zoneId: zone.id,
    zoneKind: zone.kind,
    zone: clone(zone),
    patrolWaypoints: buildPatrolWaypoints(zone, uav.airframe),
    patrolIndex: 0,
    patrolDurationMin: typeof spec.patrolDurationMin === "number" ? spec.patrolDurationMin : null,
    onStationMin: 0,
    assignedTurn: spec.turn ?? state.turn,
    status: "assigned",
    contactsFound: [],
    launched: false,
  };
  if (typeof spec.altitudeM === "number") uav.altitudeM = spec.altitudeM;
  const autonomy = normalizeAutonomyMode(spec.autonomyMode ?? spec.commsLossBehavior ?? null);
  if (autonomy) uav.autonomyMode = autonomy;
  state.missions.push(mission);
  uav.missionId = mission.id;
  uav.rtbReason = null;
  if (!launch.ok) {
    uav.status = "grounded";
    mission.status = "grounded";
    log(state, uav.side, "БпЛА", "БпЛА " + uav.name + " (" + uav.id + ") не выпущен к зоне " + zone.kind + " «" + zone.name + "»: " + launch.reasons.join(", ") + ".", { uavId: uav.id, missionId: mission.id });
    return { ok: true, grounded: true, mission: clone(mission), uav: clone(uav) };
  }
  uav.status = "transit";
  mission.status = "transit";
  mission.launched = true;
  log(state, uav.side, "БпЛА", "БпЛА " + uav.name + " (" + uav.id + ") взлетел с площадки " + uav.base.mgrs + " к зоне " + zone.kind + " «" + zone.name + "» (" + center.mgrs + "), запас полёта " + r1(uav.batteryMin) + " мин.", { uavId: uav.id, missionId: mission.id, zoneId: zone.id });
  return { ok: true, grounded: false, mission: clone(mission), uav: clone(uav) };
}

/** Отозвать БпЛА на площадку запуска. */
export function recallUavToBase(state, uavId, reason = "приказ на возврат") {
  return withBattleFrame({ contexts: [state], active: getActiveAoGridFrame(), sources: [state, uavId, reason] }, () => recallUavToBaseWithBattleFrame(state, uavId, reason));
}

function recallUavToBaseWithBattleFrame(state, uavId, reason = "приказ на возврат") {
  const uav = uavById(state, uavId);
  if (["ready", "recharging"].includes(uav.status)) return { ok: false, reason: "already_at_base", uav: clone(uav) };
  if (uav.status === "grounded") {
    uav.status = "ready";
    const m = state.missions.find((x) => x.id === uav.missionId);
    if (m) m.status = "cancelled";
    uav.missionId = null;
    return { ok: true, uav: clone(uav) };
  }
  if (["lost", "crashed"].includes(uav.status)) return { ok: false, reason: uav.status, uav: clone(uav) };
  startRtb(state, uav, reason);
  return { ok: true, uav: clone(uav) };
}

function startRtb(state, uav, reason) {
  if (uav.status === "returning") return;
  uav.status = "returning";
  uav.rtbReason = reason;
  const m = state.missions.find((x) => x.id === uav.missionId);
  if (m && !["completed", "cancelled"].includes(m.status)) m.status = "returning";
  log(state, uav.side, "БпЛА", "БпЛА " + uav.name + " (" + uav.id + ") возвращается на площадку " + uav.base.mgrs + " из " + uav.position.mgrs + ": " + reason + ". Остаток полёта " + r1(uav.batteryMin) + " мин.", { uavId: uav.id, reason });
}

function energyToBaseMin(uav, env) {
  const d = dist(uav.position, uav.base);
  const t = d / uav.cruiseSpeedMps / 60;
  return t * weatherDrainFactor(uav.airframe, env) * RTB_RESERVE_FACTOR + RTB_RESERVE_MIN;
}

// ------------------------------------------------------------------ РЭБ

function evaluateUavLink(uav, env) {
  const jammers = env.jammers ?? env.ewJammers ?? [];
  const gcs = { side: uav.side, position: uav.base, isUav: false };
  const node = {
    side: uav.side, position: uav.position, isUav: true, kind: "uav", altitudeM: uav.altitudeM,
  };
  const radio = { jamResistance: uav.jamResistance, bandsMHz: uav.frequencyBandsMHz, radioClass: "uav" };
  let jam = { rawLevel: 0, effectiveLevel: 0, sources: [] };
  if (Array.isArray(jammers) && jammers.length) {
    jam = jammingOnLink(node, gcs, radio, radio, jammers, {});
  }
  const d = dist(uav.position, uav.base);
  const rangeFrac = d / (uav.rangeKm * 1000);
  const rangeLoss = rangeFrac > 0.8 ? clamp((rangeFrac - 0.8) / 0.2, 0, 1) * 0.6 : 0;
  const quality = clamp(1 - jam.effectiveLevel - rangeLoss, 0, 1);
  const status = jam.effectiveLevel >= 0.6 || quality < 0.25 ? "lost" : (quality < 0.6 ? "degraded" : "ok");
  return { status, quality: r3(quality), jammingLevel: jam.effectiveLevel, sources: jam.sources, distanceToBaseM: r1(d) };
}

// ------------------------------------------------------------------ наблюдение

function enemiesOf(env, side) {
  const list = env.enemyUnits ?? env.units ?? [];
  const foe = otherSide(side);
  return list.filter((u) => u && (env.enemyUnits ? true : normalizeSideSafe(u.side) === foe) && aliveUnit(u));
}

function normalizeSideSafe(s) {
  try { return normalizeSide(s); } catch { return null; }
}

function aliveUnit(u) {
  if (u.alive === false || u.destroyed === true) return false;
  if (Array.isArray(u.soldiers) && u.soldiers.length) {
    return u.soldiers.some((s) => s && s.alive !== false && s.statuses?.casualtyStatus !== "dead");
  }
  return true;
}

function unitPosition(u) {
  return worldPos(u.position ?? u.mgrs ?? u);
}

function observeFromUav(state, uav, mission, env, rng) {
  const zone = mission.zone;
  const radius = uav.sensorRadiusM * uav.sensorEffectiveness;
  const found = [];
  const observer = {
    id: uav.id, side: uav.side, position: uav.position, isUav: true, kind: "uav",
    altitudeM: uav.altitudeM, optics: uav.optics, hasThermal: uav.hasThermal,
  };
  for (const enemy of enemiesOf(env, uav.side)) {
    const ep = unitPosition(enemy);
    const inZone = isPointInIstarZone(ep, { ...zone, active: true });
    const nearZone = inZone || dist(ep, zoneCenter(zone)) <= zoneExtentM(zone) + radius;
    if (!nearZone) continue;
    if (dist(ep, uav.position) > radius * 1.6) continue;
    const det = evaluateDetection(observer, { ...enemy, position: ep }, env, rng);
    let level = det.level;
    // подавление канала и погода снижают качество наблюдения
    const score = det.detectionScore * uav.sensorEffectiveness;
    if (uav.sensorEffectiveness < 0.999) {
      level = score >= 0.65 ? "identified" : score >= 0.35 ? "detected" : score >= 0.15 ? "suspected" : "none";
      const order = ["none", "suspected", "detected", "identified"];
      if (order.indexOf(level) > order.indexOf(det.level)) level = det.level;
    }
    if (level === "none") continue;
    const rec = {
      timeMin: r2(state.timeMin), turn: state.turn, observerId: uav.id, side: uav.side,
      targetId: enemy.id ?? null, level, score: r3(score), distanceM: r1(det.distanceM),
      zoneId: zone.id, inZone, position: level === "suspected" ? null : ep, mgrs: level === "suspected" ? null : ep.mgrs,
      source: "uav",
    };
    tagContactNav(state, uav, rec, rng);
    found.push(rec);
    if (uav.bufferingIntel) {
      bufferUavIntel(uav, rec);
      if (!mission.contactsFound.includes(rec.targetId) && rec.targetId) mission.bufferedContactIds = [...new Set([...(mission.bufferedContactIds ?? []), rec.targetId])];
      continue;
    }
    const prev = state.detections.find((d) => d.observerId === uav.id && d.targetId === rec.targetId);
    const order = ["none", "suspected", "detected", "identified"];
    if (!prev || order.indexOf(level) > order.indexOf(prev.level)) {
      if (prev) Object.assign(prev, rec); else state.detections.push(rec);
      const where = level === "suspected" ? "в районе зоны " + zone.kind + " «" + zone.name + "»" : "в " + ep.mgrs;
      const lvlRu = { suspected: "подозрение на цель", detected: "цель обнаружена", identified: "цель опознана" }[level];
      log(state, uav.side, "разведка", "БпЛА " + uav.name + " над " + zone.kind + " «" + zone.name + "»: " + lvlRu + " " + where + " (дальность " + Math.round(det.distanceM) + " м, БпЛА в " + uav.position.mgrs + ").", { uavId: uav.id, targetId: rec.targetId, level, zoneId: zone.id });
      if (!mission.contactsFound.includes(rec.targetId)) mission.contactsFound.push(rec.targetId);
    }
  }
  for (const d of state.decoys ?? []) {
    if (d.side === uav.side || d.active === false || d.destroyed === true) continue;
    const dp = worldPos(d.position);
    if (dist(dp, uav.position) > radius * 1.6) continue;
    const inZone = isPointInIstarZone(dp, { ...zone, active: true });
    if (!(inZone || dist(dp, zoneCenter(zone)) <= zoneExtentM(zone) + radius)) continue;
    const view = evaluateDecoyObservation(d, { id: uav.id, position: uav.position, isUav: true, kind: "uav" }, { sensor: "optical" });
    if (!view.detected) continue;
    const rec = {
      timeMin: r2(state.timeMin), turn: state.turn, observerId: uav.id, side: uav.side,
      targetId: d.id, level: "detected", score: r3(0.6 * uav.sensorEffectiveness), distanceM: view.distanceM,
      zoneId: zone.id, inZone, position: clone(dp), mgrs: dp.mgrs, source: "uav",
      apparentClass: view.apparentClass, isDecoy: false,
    };
    tagContactNav(state, uav, rec, rng);
    found.push(rec);
    if (uav.bufferingIntel) { bufferUavIntel(uav, rec); continue; }
    const prev = state.detections.find((x) => x.observerId === uav.id && x.targetId === d.id);
    if (!prev) {
      state.detections.push(rec);
      log(state, uav.side, "разведка", "БпЛА " + uav.name + " над " + zone.kind + " «" + zone.name + "»: цель обнаружена в " + dp.mgrs + " (дальность " + Math.round(view.distanceM) + " м, БпЛА в " + uav.position.mgrs + ").", { uavId: uav.id, targetId: d.id, level: "detected", zoneId: zone.id });
    }
  }
  return found;
}

/** Наблюдатели-БпЛА на дежурстве — для передачи в src/fow_istar.js (stepIntelForSide / evaluateIstarZones). */
export function getUavObservers(state, side = null) {
  return withBattleFrame({ contexts: [state], active: getActiveAoGridFrame(), sources: [state, side] }, () => getUavObserversWithBattleFrame(state, side));
}

function getUavObserversWithBattleFrame(state, side = null) {
  const s = side ? normalizeSide(side) : null;
  return state.uavs
    .filter((u) => ["transit", "on_station", "returning"].includes(u.status) && (!s || u.side === s))
    .map((u) => ({
      id: u.id, side: u.side, position: clone(u.position), mgrs: u.position.mgrs, kind: "uav", isUav: true,
      altitudeM: u.altitudeM, optics: [...u.optics], hasThermal: u.hasThermal,
      sensorRadiusM: r1(u.sensorRadiusM * u.sensorEffectiveness), status: u.status, linkStatus: u.linkStatus,
    }));
}

// ------------------------------------------------------------------ шаг

/**
 * Продвинуть все задачи ISTAR на dtMinutes.
 * env: { weather, windMps, temperatureC, jammers, units | enemyUnits, zones, turn, light, smokeClouds, elevationAt ... }
 */
export function stepIstarTasks(state, dtMinutes, env = {}) {
  return withBattleFrame({ contexts: [env, state], active: getActiveAoGridFrame(), sources: [state, dtMinutes, env] }, () => stepIstarTasksWithBattleFrame(state, dtMinutes, env));
}

function stepIstarTasksWithBattleFrame(state, dtMinutes, env = {}) {
  if (!(dtMinutes >= 0)) throw new RangeError("dtMinutes must be >= 0");
  const rng = rngOf(state);
  if (typeof env.turn === "number") state.turn = env.turn;
  const events = [];
  // подшаги не длиннее 1 минуты — устойчивое движение и расход
  const steps = Math.max(1, Math.ceil(dtMinutes));
  const h = dtMinutes / steps;
  for (let i = 0; i < steps; i++) {
    state.timeMin += h;
    for (const uav of state.uavs) stepUav(state, uav, h, env, rng, events);
    stepGroundedLaunches(state, env);
  }
  evaluateSigintTasks(state, env, rng);
  evaluateReconTasks(state, env);
  saveRng(state, rng);
  return { state, events, timeMin: r2(state.timeMin), observers: getUavObservers(state) };
}

function stepGroundedLaunches(state, env) {
  for (const uav of state.uavs) {
    if (uav.status !== "grounded" || !uav.missionId) continue;
    const chk = weatherLaunchCheck(uav.airframe, env);
    if (!chk.ok) continue;
    const m = state.missions.find((x) => x.id === uav.missionId);
    uav.status = "transit";
    if (m) { m.status = "transit"; m.launched = true; }
    log(state, uav.side, "БпЛА", "Погода улучшилась: БпЛА " + uav.name + " (" + uav.id + ") взлетел с площадки " + uav.base.mgrs + ".", { uavId: uav.id });
  }
}

function stepUav(state, uav, h, env, rng, events) {
  if (uav.status === "recharging") {
    const prof = AIRFRAME_PROFILES[uav.airframe] ?? AIRFRAME_PROFILES.fixed_wing;
    uav.batteryMin = Math.min(uav.enduranceMin, uav.batteryMin + (uav.enduranceMin / prof.rechargeMin) * h);
    if (uav.batteryMin >= uav.enduranceMin - 1e-9) {
      uav.batteryMin = uav.enduranceMin;
      uav.status = "ready";
      log(state, uav.side, "БпЛА", "БпЛА " + uav.name + " (" + uav.id + ") обслужен на площадке " + uav.base.mgrs + " и готов к вылету.", { uavId: uav.id });
    }
    return;
  }
  if (!["transit", "on_station", "returning"].includes(uav.status)) return;
  const mission = state.missions.find((x) => x.id === uav.missionId) ?? null;

  // расход энергии
  const drain = weatherDrainFactor(uav.airframe, env) * (uav.status === "transit" || uav.status === "returning" ? 1.05 : 1);
  uav.batteryMin = Math.max(0, uav.batteryMin - h * drain);
  uav.flightTimeMin += h;

  // канал управления
  const link = evaluateUavLink(uav, env);
  const prevLink = uav.linkStatus;
  const autonomy = uavAutonomyMode(uav, mission);
  const lostNow = autonomy ? uavLinkLost(uav, link, env) : link.status === "lost";
  uav.linkStatus = autonomy && lostNow ? "lost" : link.status;
  uav.commsLost = lostNow;
  applyGnssNav(state, uav, env, rng);
  uav.linkQuality = link.quality;
  uav.jammingLevel = link.jammingLevel;
  uav.sensorEffectiveness = r3(clamp(weatherSensorFactor(env) * (0.35 + 0.65 * link.quality), 0, 1));
  if (link.status !== prevLink && link.status !== "ok") {
    const src = link.sources.map((s) => s.name).join(", ");
    log(state, uav.side, "РЭБ", "БпЛА " + uav.name + " (" + uav.id + ") в " + uav.position.mgrs + ": канал " + (link.status === "lost" ? "потерян" : "ухудшен") + (src ? " (РЭБ: " + src + ")" : "") + ", качество " + r2(link.quality) + ".", { uavId: uav.id, linkStatus: link.status, jammingLevel: link.jammingLevel });
  }
  let holdPosition = false;
  if (autonomy && lostNow) {
    uav.autonomyActive = autonomy;
    if (autonomy === "lost_hover") {
      // дешёвый коптер: зависает на месте, маршрут не продолжается
      if (!uav.hovering) {
        uav.hovering = true;
        events.push({ type: "uav_lost_hover", uavId: uav.id });
        log(state, uav.side, "РЭБ", "БпЛА " + uav.name + " (" + uav.id + ") потерял канал управления в " + uav.position.mgrs + " и завис на месте (режим lost_hover).", { uavId: uav.id, autonomyMode: autonomy });
      }
      holdPosition = true;
    } else if (autonomy === "autonomous_route") {
      // разведывательное крыло: продолжает маршрут автономно, копит разведданные на борту
      if (!uav.bufferingIntel) {
        uav.bufferingIntel = true;
        events.push({ type: "uav_autonomous_route", uavId: uav.id });
        log(state, uav.side, "РЭБ", "БпЛА " + uav.name + " (" + uav.id + ") потерял связь в " + uav.position.mgrs + " и продолжает маршрут автономно (режим autonomous_route), разведданные записываются на борт.", { uavId: uav.id, autonomyMode: autonomy });
      }
    } else if (uav.status !== "returning") {
      startRtb(state, uav, "потеря канала управления из-за РЭБ");
    }
  } else if (autonomy && !lostNow && (uav.hovering || uav.bufferingIntel || uav.autonomyActive)) {
    if (uav.hovering) {
      uav.hovering = false;
      log(state, uav.side, "БпЛА", "БпЛА " + uav.name + " (" + uav.id + ") восстановил канал управления в " + uav.position.mgrs + " и продолжает задачу.", { uavId: uav.id });
    }
    uav.bufferingIntel = false;
    uav.autonomyActive = null;
    if ((uav.intelBuffer ?? []).length) {
      const merged = flushUavIntelBuffer(state, uav.id);
      events.push({ type: "uav_intel_flushed", uavId: uav.id, count: merged.length });
    }
  }

  if (!autonomy && link.status === "lost" && uav.status !== "returning") {
    // потеря канала: автономный возврат; при сильном подавлении навигации лёгкий коптер может быть потерян
    const crashP = uav.airframe === "quadcopter" ? clamp((link.jammingLevel - 0.8) * (1 - uav.jamResistance) * 1.5, 0, 0.6) : 0;
    if (crashP > 0 && rng.chance(crashP)) {
      uav.status = "crashed";
      if (mission) mission.status = "failed";
      events.push({ type: "uav_crashed", uavId: uav.id });
      log(state, uav.side, "РЭБ", "БпЛА " + uav.name + " (" + uav.id + ") потерян в " + uav.position.mgrs + " после подавления канала управления средствами РЭБ.", { uavId: uav.id });
      return;
    }
    startRtb(state, uav, "потеря канала управления из-за РЭБ");
  } else if (!autonomy && link.status === "lost" && uav.airframe === "quadcopter" && uav.status === "returning") {
    const crashP = clamp((link.jammingLevel - 0.9) * (1 - uav.jamResistance), 0, 0.3) * h;
    if (crashP > 0 && rng.chance(crashP)) {
      uav.status = "crashed";
      if (mission) mission.status = "failed";
      events.push({ type: "uav_crashed", uavId: uav.id });
      log(state, uav.side, "РЭБ", "БпЛА " + uav.name + " (" + uav.id + ") потерян в " + uav.position.mgrs + " при возврате под воздействием РЭБ.", { uavId: uav.id });
      return;
    }
  }

  // энергия: автоматический возврат
  if (uav.status !== "returning" && uav.batteryMin <= energyToBaseMin(uav, env)) {
    startRtb(state, uav, "остаток энергии близок к резерву на возврат");
  }
  if (uav.batteryMin <= 0) {
    uav.status = "lost";
    if (mission) mission.status = "failed";
    events.push({ type: "uav_energy_exhausted", uavId: uav.id });
    log(state, uav.side, "БпЛА", "БпЛА " + uav.name + " (" + uav.id + ") исчерпал запас энергии и упал в " + uav.position.mgrs + ".", { uavId: uav.id });
    return;
  }

  const budgetM = uav.cruiseSpeedMps * h * 60 * (link.status === "degraded" ? 0.9 : 1);
  if (holdPosition) {
    if (uav.status === "on_station" && mission) {
      mission.onStationMin += h;
      observeFromUav(state, uav, mission, env, rng);
    }
  } else if (uav.status === "transit" && mission) {
    const target = mission.patrolWaypoints[0];
    const mv = moveToward(uav.position, target, budgetM);
    uav.position = mv.pos;
    uav.distanceFlownM += mv.movedM;
    if (mv.arrived) {
      uav.status = "on_station";
      mission.status = "on_station";
      mission.patrolIndex = 1 % mission.patrolWaypoints.length;
      log(state, uav.side, "БпЛА", "БпЛА " + uav.name + " (" + uav.id + ") вышел в район патрулирования " + mission.zoneKind + " «" + mission.zone.name + "» (" + uav.position.mgrs + "), высота " + Math.round(uav.altitudeM) + " м.", { uavId: uav.id, zoneId: mission.zoneId });
    }
  } else if (uav.status === "on_station" && mission) {
    let left = budgetM;
    let guard = 0;
    while (left > 1e-6 && guard++ < 64) {
      const target = mission.patrolWaypoints[mission.patrolIndex];
      const mv = moveToward(uav.position, target, left);
      uav.position = mv.pos;
      uav.distanceFlownM += mv.movedM;
      left -= mv.movedM;
      if (mv.arrived) mission.patrolIndex = (mission.patrolIndex + 1) % mission.patrolWaypoints.length;
      else break;
    }
    mission.onStationMin += h;
    observeFromUav(state, uav, mission, env, rng);
    if (mission.patrolDurationMin !== null && mission.onStationMin >= mission.patrolDurationMin - 1e-9 && uav.status === "on_station") {
      startRtb(state, uav, "время патрулирования истекло");
    }
  } else if (uav.status === "returning" || (uav.status === "transit" && !mission)) {
    const mv = moveToward(uav.position, uav.base, budgetM);
    uav.position = mv.pos;
    uav.distanceFlownM += mv.movedM;
    if (mv.arrived || dist(uav.position, uav.base) <= ARRIVE_EPS_M) {
      uav.position = clone(uav.base);
      uav.status = "recharging";
      uav.linkStatus = "ok";
      if (mission) mission.status = mission.status === "returning" ? "completed" : mission.status;
      uav.missionId = null;
      events.push({ type: "uav_landed", uavId: uav.id });
      uav.bufferingIntel = false;
      uav.hovering = false;
      if ((uav.intelBuffer ?? []).length) {
        const merged = flushUavIntelBuffer(state, uav.id);
        events.push({ type: "uav_intel_flushed", uavId: uav.id, count: merged.length });
      }
      log(state, uav.side, "БпЛА", "БпЛА " + uav.name + " (" + uav.id + ") вернулся на площадку " + uav.base.mgrs + ", остаток полёта " + r1(uav.batteryMin) + " мин; начато обслуживание.", { uavId: uav.id });
    }
  }
}

// ------------------------------------------------------------------ РЭР/РТР

/**
 * Развернуть станцию РЭР/РТР.
 * spec: { id?, typeId, side, position }
 */
export function addSigintStation(state, spec = {}) {
  return withBattleFrame({ contexts: [spec, state], active: getActiveAoGridFrame(), sources: [state, spec, spec?.waypoints, spec?.target, spec?.launchPos, spec?.home, spec?.base, spec?.verticesMgrs] }, () => addSigintStationWithBattleFrame(state, spec));
}

function addSigintStationWithBattleFrame(state, spec = {}) {
  const cat = getSigintSpec(spec.typeId);
  const st = {
    id: spec.id ? String(spec.id) : nextId(state, "sigint"),
    typeId: cat.id,
    name: cat.name,
    side: normalizeSide(spec.side ?? cat.side),
    position: worldPos(spec.position ?? spec.mgrs),
    rangeM: cat.rangeKm * 1000,
    dfAccuracyDeg: cat.dfAccuracyDeg ?? 3,
    frequencyBandsMHz: clone(cat.frequencyBandsMHz),
    active: spec.active !== false,
  };
  state.sigintStations.push(st);
  return clone(st);
}

/**
 * Поставить задачу РЭР/РТР: обнаружение излучающих радиостанций/РЛС противника.
 * spec: { stationId | typeId (+position, side), zone? | zoneId?, dueTurn?, indicator? }
 */
export function assignSigintTask(state, spec = {}, env = {}) {
  return withBattleFrame({ contexts: [env, spec, state], active: getActiveAoGridFrame(), sources: [state, spec, env, spec?.waypoints, spec?.target, spec?.launchPos, spec?.home, spec?.base, spec?.verticesMgrs] }, () => assignSigintTaskWithBattleFrame(state, spec, env));
}

function assignSigintTaskWithBattleFrame(state, spec = {}, env = {}) {
  let st = spec.stationId ? state.sigintStations.find((s) => s.id === String(spec.stationId)) : null;
  if (!st) { const sid = addSigintStation(state, spec).id; st = state.sigintStations.find((s) => s.id === sid); }
  const zone = spec.zone || spec.zoneId ? findZone(state, spec.zone ?? spec.zoneId, env) : null;
  const task = {
    id: spec.id ? String(spec.id) : nextId(state, "sigint_task"),
    kind: "sigint",
    stationId: st.id,
    side: st.side,
    zoneId: zone ? zone.id : null,
    zone: zone ? clone(zone) : null,
    indicator: spec.indicator ?? "работа радиосредств противника",
    dueTurn: typeof spec.dueTurn === "number" ? spec.dueTurn : null,
    status: TASK_STATUSES.ACTIVE,
    findings: [],
  };
  state.sigintTasks.push(task);
  log(state, st.side, "РЭР", "Средству РЭР " + st.name + " (" + st.id + ") в " + st.position.mgrs + " поставлена задача: " + task.indicator + (zone ? " в зоне " + zone.kind + " «" + zone.name + "»" : "") + ".", { taskId: task.id });
  return clone(task);
}

function bandsOverlap(a, b) {
  if (!a?.length || !b?.length) return true;
  return a.some(([a0, a1]) => b.some(([b0, b1]) => Math.max(a0, b0) <= Math.min(a1, b1)));
}

function emitterBands(em, env) {
  if (em.frequencyBandsMHz) return em.frequencyBandsMHz;
  const id = em.radioId ?? em.typeId ?? em.systemId;
  for (const k of ["radios", "ew", "cbr", "ad_radars", "uavs", "sigint"]) {
    const e = (CATALOG[k] || []).find((x) => x.id === id);
    if (e) return e.frequencyBandsMHz;
  }
  return null;
}

function isEmitting(em) {
  if (em.emitting === false || em.radioSilence === true || em.active === false) return false;
  if (em.destroyed === true || em.alive === false) return false;
  return em.emitting === true || em.transmitting === true || em.radarOn === true || em.emitting === undefined;
}

/**
 * Обнаружение излучающих средств противника станциями РЭР. Пассивное средство: цель должна излучать.
 * Оценка позиции — с ошибкой пеленгации (dfAccuracyDeg) в метрах, детерминированно через rng.
 */
export function evaluateSigintTasks(state, env = {}, rng = null) {
  return withBattleFrame({ contexts: [env, state], active: getActiveAoGridFrame(), sources: [state, env, rng] }, () => evaluateSigintTasksWithBattleFrame(state, env, rng));
}

function evaluateSigintTasksWithBattleFrame(state, env = {}, rng = null) {
  const r = rng ?? rngOf(state);
  const emitters = env.emitters ?? [];
  const results = [];
  for (const task of state.sigintTasks) {
    if (![TASK_STATUSES.ACTIVE, TASK_STATUSES.OVERDUE].includes(task.status)) continue;
    const st = state.sigintStations.find((s) => s.id === task.stationId);
    if (!st || !st.active) continue;
    const foe = otherSide(st.side);
    for (const em of emitters) {
      if (!em || normalizeSideSafe(em.side) !== foe || !isEmitting(em)) continue;
      const ep = worldPos(em.position ?? em.mgrs ?? em);
      if (task.zone && !isPointInIstarZone(ep, { ...task.zone, active: true })) continue;
      const d = dist(st.position, ep);
      const powerW = Number(em.emissionPowerW ?? em.powerW ?? 5) || 5;
      const effRange = st.rangeM * clamp(Math.sqrt(powerW / 5), 0.5, 3);
      if (d > effRange) continue;
      if (!bandsOverlap(st.frequencyBandsMHz, emitterBands(em, env))) continue;
      const key = st.id + "|" + (em.id ?? ep.mgrs);
      if (task.findings.some((f) => f.key === key)) continue;
      const errM = d * Math.tan((st.dfAccuracyDeg * Math.PI) / 180);
      const ang = r.next() * 2 * Math.PI;
      const rad = errM * Math.sqrt(r.next());
      const est = worldPos(offsetMeters(ep.utm, rad * Math.sin(ang), rad * Math.cos(ang)));
      const finding = {
        key, emitterId: em.id ?? null, stationId: st.id, timeMin: r2(state.timeMin), turn: state.turn,
        estimatedPosition: est, estimatedMgrs: est.mgrs, errorRadiusM: r1(errM), distanceM: r1(d),
        emitterKind: em.kind ?? em.category ?? "radio",
      };
      task.findings.push(finding);
      results.push(finding);
      state.detections.push({ ...finding, side: st.side, level: "detected", source: "sigint", targetId: em.id ?? null });
      log(state, st.side, "РЭР", "РЭР " + st.name + ": зафиксировано излучение (" + finding.emitterKind + ") противника, расчётная точка " + est.mgrs + " ± " + Math.round(errM) + " м, дальность " + Math.round(d) + " м.", { taskId: task.id, emitterId: finding.emitterId });
    }
    if (task.findings.length && task.status !== TASK_STATUSES.FOUND) {
      task.status = TASK_STATUSES.FOUND;
      task.foundTurn = state.turn;
    }
  }
  if (!rng) saveRng(state, r);
  return results;
}

// ------------------------------------------------------------------ матрица задач разведки (паритет wargamer-lab)

/**
 * Задача наблюдения за зоной NAI/TAI с индикатором и сроком.
 * spec: { zone | zoneId, indicator, dueTurn?, assigneeId?, id? }
 */
export function addReconTask(state, spec = {}, env = {}) {
  return withBattleFrame({ contexts: [env, spec, state], active: getActiveAoGridFrame(), sources: [state, spec, env, spec?.waypoints, spec?.target, spec?.launchPos, spec?.home, spec?.base, spec?.verticesMgrs] }, () => addReconTaskWithBattleFrame(state, spec, env));
}

function addReconTaskWithBattleFrame(state, spec = {}, env = {}) {
  const zone = findZone(state, spec.zone ?? spec.zoneId, env);
  if (!zone) return { ok: false, error: "zone_not_found" };
  const task = {
    id: spec.id ? String(spec.id) : nextId(state, "recon_task"),
    kind: "recon",
    side: spec.side ? normalizeSide(spec.side) : zone.side,
    zoneId: zone.id,
    zoneKind: zone.kind,
    indicator: spec.indicator ?? "противник в зоне",
    assigneeId: spec.assigneeId ?? null,
    dueTurn: typeof spec.dueTurn === "number" ? spec.dueTurn : null,
    status: TASK_STATUSES.ACTIVE,
    matchedTargetIds: [],
  };
  state.reconTasks ||= [];
  state.reconTasks.push(task);
  return { ok: true, task: clone(task) };
}

function evaluateReconTasks(state, env) {
  for (const task of state.reconTasks ?? []) {
    const zone = findZone(state, task.zoneId, env) ?? null;
    const canFind = task.status === TASK_STATUSES.ACTIVE || task.status === TASK_STATUSES.OVERDUE;
    if (canFind && zone) {
      const hits = state.detections.filter((d) => d.side === task.side && d.level !== "suspected" || d.side === task.side)
        .filter((d) => {
          const p = d.position ?? d.estimatedPosition;
          if (p) return isPointInIstarZone(p, { ...zone, active: true });
          return d.zoneId === zone.id;
        });
      if (hits.length) {
        task.status = TASK_STATUSES.FOUND;
        task.foundTurn = state.turn;
        task.matchedTargetIds = [...new Set(hits.map((h) => h.targetId).filter(Boolean))];
        log(state, task.side, "ISTAR", "Задача ISTAR «" + task.indicator + "» по зоне " + task.zoneKind + " «" + zone.name + "» выполнена: обнаружено целей — " + hits.length + ".", { taskId: task.id });
        continue;
      }
    }
    if (task.status === TASK_STATUSES.ACTIVE && task.dueTurn !== null && state.turn > task.dueTurn) {
      task.status = TASK_STATUSES.OVERDUE;
      log(state, task.side, "ISTAR", "Задача ISTAR «" + task.indicator + "» просрочена (срок — ход " + task.dueTurn + ").", { taskId: task.id });
    }
  }
}

export function completeReconTask(state, taskId) {
  return withBattleFrame({ contexts: [state], active: getActiveAoGridFrame(), sources: [state, taskId] }, () => completeReconTaskWithBattleFrame(state, taskId));
}

function completeReconTaskWithBattleFrame(state, taskId) {
  const t = (state.reconTasks ?? []).find((x) => x.id === taskId);
  if (!t) return false;
  t.status = TASK_STATUSES.COMPLETED;
  return true;
}


// ------------------------------------------------------------------ Блок 3A: автономность БпЛА при потере связи, макеты, NOGNSS

/** Режимы поведения БпЛА при потере канала управления. */
export const UAV_AUTONOMY_MODES = Object.freeze({
  LOST_HOVER: "lost_hover",
  RTH: "rth",
  AUTONOMOUS_ROUTE: "autonomous_route",
});
const AUTONOMY_SET = new Set(Object.values(UAV_AUTONOMY_MODES));

export function normalizeAutonomyMode(mode) {
  if (mode === undefined || mode === null) return null;
  const k = String(mode).trim().toLowerCase().replace(/[\s-]+/g, "_");
  const aliases = {
    lost_hover: "lost_hover", hover: "lost_hover", lost: "lost_hover", зависание: "lost_hover",
    rth: "rth", rtb: "rth", return_home: "rth", return_to_home: "rth",
    autonomous_route: "autonomous_route", autonomous: "autonomous_route", route: "autonomous_route",
  };
  const m = aliases[k];
  if (!m || !AUTONOMY_SET.has(m)) throw new RangeError("Неизвестный режим автономности БпЛА: " + mode);
  return m;
}

/** Режим автономности БпЛА: явный autonomyMode / commsLossBehavior, иначе null (прежнее поведение — возврат). */
export function uavAutonomyMode(uav, mission = null) {
  return normalizeAutonomyMode(uav?.autonomyMode ?? uav?.commsLossBehavior ?? mission?.autonomyMode ?? mission?.commsLossBehavior ?? null);
}

function uavLinkLost(uav, link, env) {
  if (env.commsLost === true) return true;
  if (env.commsLost && typeof env.commsLost === "object" && env.commsLost[uav.id] === true) return true;
  if (Array.isArray(env.commsLostUavIds) && env.commsLostUavIds.includes(uav.id)) return true;
  if (typeof env.uavLinkCheck === "function") {
    const r = env.uavLinkCheck(uav, env);
    if (r === false || r === "lost") return true;
    if (r === true || r === "ok") return false;
  }
  return link.status === "lost";
}

function bufferUavIntel(uav, rec) {
  if (!Array.isArray(uav.intelBuffer)) uav.intelBuffer = [];
  const key = (rec.targetId ?? "") + "|" + (rec.turn ?? "") + "|" + (rec.level ?? "");
  const prev = uav.intelBuffer.find((b) => b.bufferKey === key);
  if (prev) { Object.assign(prev, rec, { bufferKey: key }); return; }
  uav.intelBuffer.push({ ...clone(rec), bufferKey: key, bufferedOnboard: true });
}

/** Слить бортовой буфер разведданных БпЛА в state.detections (при восстановлении связи или посадке). */
export function flushUavIntelBuffer(state, uavId) {
  return withBattleFrame({ contexts: [state], active: getActiveAoGridFrame(), sources: [state, uavId] }, () => flushUavIntelBufferWithBattleFrame(state, uavId));
}

function flushUavIntelBufferWithBattleFrame(state, uavId) {
  const uav = uavById(state, uavId);
  const buf = Array.isArray(uav.intelBuffer) ? uav.intelBuffer : [];
  const order = ["none", "suspected", "detected", "identified"];
  const merged = [];
  for (const b of buf) {
    const rec = { ...clone(b), deliveredFromBuffer: true, deliveredTurn: state.turn };
    delete rec.bufferKey;
    const prev = state.detections.find((d) => d.observerId === rec.observerId && d.targetId === rec.targetId);
    if (!prev) state.detections.push(rec);
    else if (order.indexOf(rec.level) >= order.indexOf(prev.level)) Object.assign(prev, rec);
    merged.push(rec);
    const m = state.missions.find((x) => x.uavId === uav.id);
    if (m && rec.targetId && !m.contactsFound.includes(rec.targetId)) m.contactsFound.push(rec.targetId);
  }
  uav.intelBuffer = [];
  if (merged.length) {
    log(state, uav.side, "разведка", "БпЛА " + uav.name + " (" + uav.id + ") восстановил связь и передал накопленные на борту разведданные: контактов — " + merged.length + ".", { uavId: uav.id, flushed: merged.length });
  }
  return merged;
}

/** Буфер бортовых разведданных БпЛА (копия). */
export function getUavIntelBuffer(state, uavId) {
  return withBattleFrame({ contexts: [state], active: getActiveAoGridFrame(), sources: [state, uavId] }, () => getUavIntelBufferWithBattleFrame(state, uavId));
}

function getUavIntelBufferWithBattleFrame(state, uavId) {
  const uav = uavById(state, uavId);
  return clone(uav.intelBuffer ?? []);
}

function gnssJammersOf(env) {
  return env.gnssJammers ?? env.ewJammers ?? env.jammers ?? [];
}

function applyGnssNav(state, uav, env, rng) {
  const jammers = gnssJammersOf(env);
  let g = null;
  if (env.gnssJamming && typeof env.gnssJamming === "object" && typeof env.gnssJamming.nognss === "boolean" && !jammers.length) g = env.gnssJamming;
  else g = evaluateGnssJamming(uav.position, jammers, {});
  if (env.nognss === true && !g.nognss) g = { ...g, nognss: true, tag: "NOGNSS", navStatus: "NOGNSS", navErrorM: Math.max(g.navErrorM ?? 0, 60), degradation: Math.max(g.degradation ?? 0, 0.5) };
  const was = uav.nognss === true;
  uav.nognss = Boolean(g.nognss);
  uav.navStatus = uav.nognss ? "NOGNSS" : "gnss_ok";
  uav.tags = (uav.tags ?? []).filter((t) => t !== "NOGNSS");
  if (uav.nognss) uav.tags.push("NOGNSS");
  uav.navErrorM = r1(g.navErrorM ?? 5);
  uav.gnssDegradation = g.degradation ?? 0;
  if (uav.nognss) {
    const ang = rng.next() * 2 * Math.PI;
    const rad = uav.navErrorM * Math.sqrt(rng.next());
    uav.estimatedPosition = worldPos(offsetMeters(uav.position.utm, rad * Math.sin(ang), rad * Math.cos(ang)));
  } else {
    uav.estimatedPosition = clone(uav.position);
  }
  if (uav.nognss && !was) {
    log(state, uav.side, "РЭБ", "БпЛА " + uav.name + " (" + uav.id + ") в " + uav.position.mgrs + ": подавление спутниковой навигации GNSS — метка NOGNSS, ошибка позиционирования до " + Math.round(uav.navErrorM) + " м.", { uavId: uav.id, navErrorM: uav.navErrorM });
  }
}

function tagContactNav(state, uav, rec, rng) {
  if (!uav.nognss) return rec;
  rec.nognss = true;
  rec.navStatus = "NOGNSS";
  rec.tags = [...new Set([...(rec.tags ?? []), "NOGNSS"])];
  rec.navErrorM = uav.navErrorM;
  if (rec.position) {
    const ang = rng.next() * 2 * Math.PI;
    const rad = uav.navErrorM * Math.sqrt(rng.next());
    const est = worldPos(offsetMeters(rec.position.utm ?? rec.position, rad * Math.sin(ang), rad * Math.cos(ang)));
    rec.estimatedPosition = est;
    rec.positionErrorM = r1(dist(est, rec.position));
  }
  return rec;
}

// ------------------------------------------------------------------ макеты техники / ложные цели

export const DECOY_KINDS = Object.freeze(["tank", "artillery", "radar"]);
export const DECOY_CLOSE_INSPECTION_M = 150;
export const DECOY_MEDIUM_RANGE_M = 400;

const DECOY_KIND_ALIASES = Object.freeze({
  tank: "tank", mbt: "tank", танк: "tank",
  artillery: "artillery", howitzer: "artillery", gun: "artillery", артиллерия: "artillery", орудие: "artillery",
  radar: "radar", рлс: "radar",
});

const DECOY_CLASS_RU = Object.freeze({ tank: "танк", artillery: "артиллерийское орудие", radar: "РЛС" });

/**
 * Создать макет техники / ложную цель.
 * spec: { id?, decoyKind | type | kind: "tank"|"artillery"|"radar", side, position, thermalImitation?, rfImitation?, name? }
 */
export function createDecoy(state, spec = {}) {
  return withBattleFrame({ contexts: [spec, state], active: getActiveAoGridFrame(), sources: [state, spec, spec?.waypoints, spec?.target, spec?.launchPos, spec?.home, spec?.base, spec?.verticesMgrs] }, () => createDecoyWithBattleFrame(state, spec));
}

function createDecoyWithBattleFrame(state, spec = {}) {
  const kindRaw = String(spec.decoyKind ?? spec.type ?? spec.kind ?? "tank").trim().toLowerCase();
  const decoyKind = DECOY_KIND_ALIASES[kindRaw];
  if (!decoyKind) throw new RangeError("Неизвестный тип макета: " + kindRaw);
  const side = normalizeSide(spec.side ?? "zsu");
  const position = worldPos(spec.position ?? spec.mgrs ?? spec.pos);
  const decoy = {
    id: spec.id ? String(spec.id) : (state ? nextId(state, "decoy") : "decoy"),
    name: spec.name ?? ("макет: " + DECOY_CLASS_RU[decoyKind]),
    side,
    decoyKind,
    isDecoy: true,
    position,
    mgrs: position.mgrs,
    thermalImitation: spec.thermalImitation === true,
    rfImitation: spec.rfImitation === true,
    headingDeg: typeof spec.headingDeg === "number" ? spec.headingDeg : null,
    active: spec.active !== false,
    destroyed: spec.destroyed === true,
    exposed: false,
    exposedBy: [],
  };
  if (state) {
    if (!Array.isArray(state.decoys)) state.decoys = [];
    if (state.decoys.some((d) => d.id === decoy.id)) throw new RangeError("duplicate decoy id: " + decoy.id);
    state.decoys.push(decoy);
  }
  return clone(decoy);
}

/** Зарегистрировать заранее созданный макет в состоянии. */
export function registerDecoy(state, decoy) {
  return withBattleFrame({ contexts: [state], active: getActiveAoGridFrame(), sources: [state, decoy] }, () => registerDecoyWithBattleFrame(state, decoy));
}

function registerDecoyWithBattleFrame(state, decoy) {
  if (!Array.isArray(state.decoys)) state.decoys = [];
  const d = decoy.isDecoy === true && decoy.decoyKind ? clone(decoy) : createDecoy(null, decoy);
  const i = state.decoys.findIndex((x) => x.id === d.id);
  if (i >= 0) state.decoys[i] = d; else state.decoys.push(d);
  return clone(d);
}

function observerSensor(observer, options) {
  const s = String(options.sensor ?? observer?.sensor ?? "").toLowerCase();
  if (s) return s;
  if (observer?.thermalOnly === true) return "thermal";
  if (observer?.rfSensor === true || observer?.esm === true) return "rf";
  return "optical";
}

/**
 * Как макет выглядит для наблюдателя.
 * observer: { position, isUav?, kind?, sensor?, side? }
 * options: { sensor?, verify?, inspect?, closeInspectionM? }
 * С БпЛА и на средней/большой дистанции макет выглядит как настоящая цель своего класса, isDecoy скрыт.
 * Разоблачение — только при ближнем наземном досмотре или явной верификации (verify / inspect).
 */
export function evaluateDecoyObservation(decoy, observer = {}, options = {}) {
  return withBattleFrame({ contexts: [options], active: getActiveAoGridFrame(), sources: [decoy, observer, options] }, () => evaluateDecoyObservationWithBattleFrame(decoy, observer, options));
}

function evaluateDecoyObservationWithBattleFrame(decoy, observer = {}, options = {}) {
  const dp = worldPos(decoy.position ?? decoy.mgrs);
  let distanceM = null;
  const op = observer?.position ?? observer?.mgrs ?? (observer && (observer.utm || typeof observer.x === "number") ? observer : null);
  if (op) distanceM = dist(worldPos(op), dp);
  const isUav = Boolean(observer?.isUav || observer?.kind === "uav" || observer?.type === "uav" || options.fromUav);
  const sensor = observerSensor(observer, options);
  const closeM = options.closeInspectionM ?? DECOY_CLOSE_INSPECTION_M;
  const explicitVerify = options.verify === true || options.inspect === true || observer?.verify === true;
  const groundClose = !isUav && distanceM !== null && distanceM <= closeM && (observer?.groundInspection !== false);
  const verified = explicitVerify || groundClose || decoy.exposed === true && options.keepExposed === true;

  let visible = decoy.active !== false && decoy.destroyed !== true;
  if (sensor === "thermal" && !decoy.thermalImitation) visible = false;
  if ((sensor === "rf" || sensor === "sigint" || sensor === "radar") && !decoy.rfImitation) visible = false;

  const view = {
    contactId: decoy.id,
    targetId: decoy.id,
    detected: visible,
    apparentClass: decoy.decoyKind,
    apparentClassRu: DECOY_CLASS_RU[decoy.decoyKind],
    kind: decoy.decoyKind,
    side: decoy.side,
    position: clone(dp),
    mgrs: dp.mgrs,
    distanceM: distanceM === null ? null : r1(distanceM),
    sensor,
    observerIsUav: isUav,
    rangeBand: distanceM === null ? null : distanceM <= closeM ? "close" : distanceM <= (options.mediumRangeM ?? 2500) ? "medium" : "long",
    thermalSignature: Boolean(decoy.thermalImitation),
    rfSignature: Boolean(decoy.rfImitation),
    isDecoy: false,
    exposed: false,
    verified: false,
    source: isUav ? "uav" : "ground",
  };
  if (verified) {
    view.isDecoy = true;
    view.exposed = true;
    view.verified = true;
    view.apparentClass = "decoy_" + decoy.decoyKind;
    view.verification = explicitVerify ? "verification_check" : "close_ground_inspection";
  }
  return view;
}

/** Осмотреть все макеты состояния одним наблюдателем. options.includeUndetected — вернуть и невидимые. */
export function observeDecoys(state, observer = {}, options = {}) {
  return withBattleFrame({ contexts: [options, state], active: getActiveAoGridFrame(), sources: [state, observer, options] }, () => observeDecoysWithBattleFrame(state, observer, options));
}

function observeDecoysWithBattleFrame(state, observer = {}, options = {}) {
  const out = [];
  for (const d of state.decoys ?? []) {
    if (observer?.side && normalizeSideSafe(observer.side) === d.side && !options.includeFriendly) continue;
    const v = evaluateDecoyObservation(d, observer, options);
    if (v.exposed && !d.exposed) {
      d.exposed = true;
      d.exposedBy.push(observer?.id ?? null);
      if (state.logEntries) log(state, observer?.side ?? null, "разведка", "Ближний досмотр в " + d.mgrs + ": объект опознан как макет (" + DECOY_CLASS_RU[d.decoyKind] + ").", { decoyId: d.id });
    }
    if (v.detected || options.includeUndetected) out.push(v);
  }
  return out;
}

/** Явная верификация объекта: возвращает разоблачённый вид, если это макет. */
export function inspectDecoy(state, decoyId, inspector = {}, options = {}) {
  return withBattleFrame({ contexts: [options, state], active: getActiveAoGridFrame(), sources: [state, decoyId, inspector, options] }, () => inspectDecoyWithBattleFrame(state, decoyId, inspector, options));
}

function inspectDecoyWithBattleFrame(state, decoyId, inspector = {}, options = {}) {
  const d = (state.decoys ?? []).find((x) => x.id === String(decoyId));
  if (!d) return { found: false, isDecoy: false };
  const v = evaluateDecoyObservation(d, inspector, { ...options, verify: true });
  if (!d.exposed) {
    d.exposed = true;
    d.exposedBy.push(inspector?.id ?? null);
    log(state, inspector?.side ?? null, "разведка", "Верификация объекта в " + d.mgrs + ": это макет (" + DECOY_CLASS_RU[d.decoyKind] + "), а не настоящая цель.", { decoyId: d.id });
  }
  return { found: true, ...v };
}

export default {
  createIstarTasksState, addUav, assignUavMission, recallUavToBase, stepIstarTasks, getUavObservers,
  addSigintStation, assignSigintTask, evaluateSigintTasks, listTacticalUavs, listSigintSystems,
  buildPatrolWaypoints, registerIstarZone, addReconTask, weatherLaunchCheck,
  UAV_AUTONOMY_MODES, createDecoy, registerDecoy, evaluateDecoyObservation, observeDecoys, inspectDecoy,
  flushUavIntelBuffer, getUavIntelBuffer,
};
