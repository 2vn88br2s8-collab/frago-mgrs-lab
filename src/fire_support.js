// src/fire_support.js — Огневая поддержка (ОВгП): миномётные и артиллерийские батареи,
// заявки на огонь, пристрелка, подлёт, рассеивание, боеприпасы ОФ / дым / осветительный,
// дымовые завесы с дрейфом по ветру и ослаблением видимости, зоны освещения.
//
// Нативно под непрерывные метрические координаты MGRS (без гексов).
// Перенос тактической глубины /workspace/wargamer-lab/engine/fire_support.js
// (режимы огня, пристрелка, безопасные удаления, дым с учётом ветра, подавление,
// риск контрбатарейного огня) с сохранением индивидуальной модели бойцов MGRS:
// осколки и взрывная волна оцениваются для каждого бойца отдельно с учётом его
// стойки/укрытия (dug_in / prone / kneeling / standing), перекрытия и брони;
// ранения light / moderate / severe записываются через inflictWound из
// ./soldier_model.js и подхватываются мостом TCCC (./tccc_turn_bridge.js).
//
// Чистый ES-модуль без DOM. Состояние — обычный JSON. Случайность — только
// детерминированный ГПСЧ ./rng.js, состояние которого хранится в state.rng.

import DANGER_CLOSE_PARAMS from "../data/danger_close_params.json" with { type: "json" };
import { createRng } from "./rng.js";
import {
  toUtm, describePosition, utmToLatLon, latLonToUtm, utmToMgrs, latitudeBand,
} from "./mgrs.js";
import { inflictWound } from "./soldier_model.js";
import { getFortificationCoverAt } from "./engineering.js";
import { evaluateGnssJamming } from "./comms_ew.js";
import FIRE_SUPPORT_PARAMS from "../data/fire_support_params.json" with { type: "json" };
import { vehicleProfileOf } from "./squad_combat.js";
import { asBattleFrame, contextBattleFrame, frameOfPoint, plainBattleFrame, missingBattleFrame, resolveBattleFrame } from "./battle_grid_frame.js";

export const FIRE_SUPPORT_CONTRACT_VERSION = "1.0.0";
export const DEFAULT_TURN_MINUTES = 5;

function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function r1(v) { return Math.round(v * 10) / 10; }
function r2(v) { return Math.round(v * 100) / 100; }
function r3(v) { return Math.round(v * 1000) / 1000; }
function isNum(v) { return typeof v === "number" && Number.isFinite(v); }

// ---------------------------------------------------------------------------
// Координаты: MGRS-строка, { mgrs }, { lat, lon }, UTM, { easting, northing }, { x, y }
// ---------------------------------------------------------------------------

function utmPoint(u) {
  const hemisphere = u.hemisphere ?? (typeof u.lat === "number" ? (u.lat < 0 ? "S" : "N") : null);
  if (!hemisphere) missingBattleFrame("fire_support: hemisphere");
  return { kind: "utm", zone: u.zone, hemisphere, e: u.eastingM, n: u.northingM };
}

/** Привести позицию к внутренней метрической точке (как в src/victory.js). */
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
  if (!state) return null;
  // Явно локальная метрическая сетка: не подменять её сеткой другого источника.
  if (state.frame === null || state.frame?.kind === "metric") return null;
  if (state.frame && state.frame.kind === "utm") return state.frame;
  if (state.frame && typeof state.frame.toGrid === "function") return plainBattleFrame(resolveBattleFrame({ state }));
  if (state.aoGridFrame || state.fireSupport?.frame || state.doctrineConfig || state.ao || state.fixture) {
    return plainBattleFrame(resolveBattleFrame({ state, required: false }));
  }
  return null;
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

/** Точка в общей сетке состояния: { e, n } — метры (восток, север). */
export function toGrid(state, pos) {
  return gridOf(toMetricPoint(pos), frameOf(state));
}

/** Описание точки сетки: easting/northing и MGRS, если сетка геопривязана. */
export function describeGrid(state, g) {
  const f = frameOf(state);
  const out = { easting: r2(g.e), northing: r2(g.n), mgrs: null, lat: null, lon: null };
  if (f) {
    const u = { zone: f.zone, hemisphere: f.hemisphere, eastingM: g.e, northingM: g.n };
    const ll = utmToLatLon(u.zone, u.hemisphere, u.eastingM, u.northingM);
    out.mgrs = utmToMgrs({ ...u, band: latitudeBand(ll.lat) }, 1);
    out.lat = ll.lat;
    out.lon = ll.lon;
  }
  return out;
}

function adoptFrame(state, pos) {
  if (state.frame) return;
  try {
    const p = toMetricPoint(pos);
    if (p.kind === "utm") state.frame = { kind: "utm", zone: p.zone, hemisphere: p.hemisphere };
  } catch { /* позиция не геопривязана */ }
}

function dist(a, b) { return Math.hypot(a.e - b.e, a.n - b.n); }

/** Позиция подразделения. */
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
  if (s.physics && s.physics.position) return s.physics.position;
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
// Каталоги
// ---------------------------------------------------------------------------

// Дальности, КВО и радиусы — в метрах. turnDelay — задержка заявки (передача команды),
// flightTurns — подлёт снарядов (для ствольной артиллерии/миномётов в пределах хода).
export const FIRE_SUPPORT_ASSETS = Object.freeze({
  mortar_82: Object.freeze({
    id: "mortar_82", nameRu: "Миномёт 82 мм", kind: "mortar", caliberMm: 82,
    minRangeM: 100, maxRangeM: 3100, cepM: 22, lethalRadiusM: 6, fragRadiusM: 25,
    roundsPerSalvo: 6, ammo: Object.freeze({ he: 60, smoke: 12, illum: 8 }),
    ammoTypes: Object.freeze(["he", "smoke", "illum"]), cooldownTurns: 0, flightTurns: 0,
    lethality: 0.8, suppressionPower: 0.8, smokeRadiusM: 60, smokeTurns: 3, illumRadiusM: 300, illumTurns: 2,
  }),
  mortar_120: Object.freeze({
    id: "mortar_120", nameRu: "Миномёт 120 мм", kind: "mortar", caliberMm: 120,
    minRangeM: 450, maxRangeM: 7100, cepM: 30, lethalRadiusM: 10, fragRadiusM: 40,
    roundsPerSalvo: 4, ammo: Object.freeze({ he: 48, smoke: 10, illum: 6 }),
    ammoTypes: Object.freeze(["he", "smoke", "illum"]), cooldownTurns: 0, flightTurns: 0,
    lethality: 1.0, suppressionPower: 1.0, smokeRadiusM: 80, smokeTurns: 3, illumRadiusM: 400, illumTurns: 2,
  }),
  howitzer_122: Object.freeze({
    id: "howitzer_122", nameRu: "Гаубица 122 мм Д-30", kind: "artillery", caliberMm: 122,
    minRangeM: 1000, maxRangeM: 15300, cepM: 35, lethalRadiusM: 12, fragRadiusM: 45,
    roundsPerSalvo: 6, ammo: Object.freeze({ he: 40, smoke: 8, illum: 6 }),
    ammoTypes: Object.freeze(["he", "smoke", "illum"]), cooldownTurns: 0, flightTurns: 0,
    lethality: 1.05, suppressionPower: 1.05, smokeRadiusM: 90, smokeTurns: 3, illumRadiusM: 500, illumTurns: 2,
  }),
  howitzer_152: Object.freeze({
    id: "howitzer_152", nameRu: "Гаубица 152 мм", kind: "artillery", caliberMm: 152,
    minRangeM: 1000, maxRangeM: 17400, cepM: 40, lethalRadiusM: 16, fragRadiusM: 60,
    roundsPerSalvo: 4, ammo: Object.freeze({ he: 30, smoke: 6, illum: 4 }),
    ammoTypes: Object.freeze(["he", "smoke", "illum"]), cooldownTurns: 0, flightTurns: 0,
    lethality: 1.25, suppressionPower: 1.2, smokeRadiusM: 100, smokeTurns: 3, illumRadiusM: 500, illumTurns: 2,
  }),
});

const ASSET_ALIASES = {
  "82": "mortar_82", "82mm": "mortar_82", mortar82: "mortar_82", mortar_82mm: "mortar_82",
  "120": "mortar_120", "120mm": "mortar_120", mortar120: "mortar_120",
  "122": "howitzer_122", d30: "howitzer_122", d_30: "howitzer_122", "d-30": "howitzer_122", howitzer122: "howitzer_122",
  "152": "howitzer_152", howitzer152: "howitzer_152", "2a65": "howitzer_152", "2s3": "howitzer_152",
};

export function resolveAssetId(asset) {
  if (!asset) return null;
  const k = String(asset).toLowerCase().trim();
  if (FIRE_SUPPORT_ASSETS[k]) return k;
  return ASSET_ALIASES[k] || null;
}

// Режимы огня из wargamer-lab: плановый, неплановый без пристрелки, с пристрелкой.
export const FIRE_MODES = Object.freeze({
  planned: Object.freeze({ id: "planned", nameRu: "Плановый огонь", adjustmentTurns: 0, accuracyMult: 1.0, suppressionMult: 1.0 }),
  unplanned: Object.freeze({ id: "unplanned", nameRu: "Неплановый без пристрелки", adjustmentTurns: 0, accuracyMult: 0.72, suppressionMult: 0.85 }),
  adjusted: Object.freeze({ id: "adjusted", nameRu: "С пристрелкой и корректировкой", adjustmentTurns: 1, accuracyMult: 1.35, suppressionMult: 1.35 }),
});

// Задачи огня (effects wargamer-lab) задают длительность налёта в ходах.
export const FIRE_TASKS = Object.freeze({
  suppress: Object.freeze({ id: "suppress", nameRu: "Подавить", salvos: 1 }),
  neutralize: Object.freeze({ id: "neutralize", nameRu: "Разрушить", salvos: 2 }),
  destroy: Object.freeze({ id: "destroy", nameRu: "Уничтожить", salvos: 3, lethalityMult: 1.2 }),
  interdict: Object.freeze({ id: "interdict", nameRu: "Задержать", salvos: 2, lethalityMult: 0.8 }),
});

export const AMMO_TYPES = Object.freeze({
  he: Object.freeze({ id: "he", nameRu: "осколочно-фугасный" }),
  smoke: Object.freeze({ id: "smoke", nameRu: "дымовой" }),
  illum: Object.freeze({ id: "illum", nameRu: "осветительный" }),
});

const AMMO_ALIASES = {
  he: "he", frag: "he", "оф": "he", "осколочно-фугасный": "he",
  smoke: "smoke", "дым": "smoke", "дымовой": "smoke",
  illum: "illum", illuminate: "illum", illumination: "illum", "освет": "illum", "осветительный": "illum",
};

// Безопасные удаления от своих (метры; в wargamer-lab — в гексах ~100 м).
export const SAFETY_DISTANCES_M = Object.freeze({
  standard: Object.freeze({ protectedM: DANGER_CLOSE_PARAMS.safety.standard.protectedM, openM: DANGER_CLOSE_PARAMS.safety.standard.openM }),
  longRange: Object.freeze({ protectedM: DANGER_CLOSE_PARAMS.safety.longRange.protectedM, openM: DANGER_CLOSE_PARAMS.safety.longRange.openM }),
  longRangeThresholdM: DANGER_CLOSE_PARAMS.safety.longRangeThresholdM,
});

export const COUNTER_BATTERY = Object.freeze({ safeTurnsOnPosition: 2, warningTurn: 3, criticalTurn: 4 });

// Экспозиция бойца по стойке (доля силуэта под осколками сверху/сбоку).
export const STANCE_FRAGMENT_EXPOSURE = Object.freeze({
  standing: 1.0, mounted: 0.9, kneeling: 0.68, prone: 0.42, dug_in: 0.2,
});
const STANCE_SUPPRESSION = Object.freeze({ standing: 1.0, mounted: 0.8, kneeling: 0.8, prone: 0.62, dug_in: 0.42 });

const VEHICLE_ARMOR_MM = { t72b: 500, bmp2: 33, btr80: 12, ural_4320: 0 };

// ---------------------------------------------------------------------------
// ГПСЧ
// ---------------------------------------------------------------------------

function rngFor(state, rng) {
  if (rng && typeof rng.next === "function") return { rng, external: true };
  const snap = state.rng || { seed: 1 };
  return { rng: createRng(snap.seed ?? 1, snap.state, snap.calls ?? 0), external: false };
}

function saveRng(state, holder) {
  if (!holder.external) state.rng = holder.rng.getState();
}

/** Нормальное распределение (Бокс — Мюллер) через детерминированный ГПСЧ. */
function gaussian(rng) {
  let u = rng.next();
  if (u <= 1e-12) u = 1e-12;
  const v = rng.next();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function log(state, turn, type, text, extra = {}) {
  const entry = { turn, type, text, ...extra };
  state.logEntries.push(entry);
  return entry;
}

function sideRu(side) {
  return side === "zsu" ? "ЗСУ" : side === "rf" ? "противник" : String(side ?? "");
}

function fmtPoint(p) {
  if (!p) return "—";
  return p.mgrs ? p.mgrs : "E" + Math.round(p.easting) + " N" + Math.round(p.northing);
}

// ---------------------------------------------------------------------------
// Состояние
// ---------------------------------------------------------------------------

function normalizeWind(w) {
  const wind = w || {};
  const dir = isNum(wind.directionDeg) ? wind.directionDeg : isNum(wind.dirDeg) ? wind.dirDeg : isNum(wind.windDirDeg) ? wind.windDirDeg : 90;
  const spd = isNum(wind.speedMs) ? wind.speedMs : isNum(wind.windSpeedMs) ? wind.windSpeedMs : 3;
  return { directionDeg: ((dir % 360) + 360) % 360, speedMs: Math.max(0, spd) };
}

/**
 * createFireSupportState({ seed, turn, batteries, wind, turnMinutes, frame })
 * batteries: [{ id, side, asset | assetId, position, ammo?, nameRu? }]
 */
export function createFireSupportState(opts = {}) {
  const seed = opts.seed ?? 1;
  const rng = createRng(seed);
  const state = {
    contractVersion: FIRE_SUPPORT_CONTRACT_VERSION,
    kind: "mgrs_fire_support",
    turn: isNum(opts.turn) ? opts.turn : 0,
    turnMinutes: isNum(opts.turnMinutes) ? opts.turnMinutes : DEFAULT_TURN_MINUTES,
    seed,
    rng: rng.getState(),
    frame: null,
    wind: normalizeWind(opts.wind),
    batteries: [],
    missions: [],
    smokeScreens: [],
    illuminationZones: [],
    batteryStreaks: {},
    nextId: 1,
    logEntries: [],
  };
  const positionalFrame = opts.frame && frameOfPoint(opts.frame);
  let initialFrame = null;
  if (opts.frame?.kind === "metric") initialFrame = null;
  else if (positionalFrame) adoptFrame(state, opts.frame);
  else initialFrame = contextBattleFrame(opts);
  if (initialFrame) state.frame = plainBattleFrame(initialFrame);
  for (const b of opts.batteries || []) addBattery(state, b);
  return state;
}

/** Добавить батарею/миномётный взвод. */
export function addBattery(state, spec = {}) {
  const assetId = resolveAssetId(spec.asset ?? spec.assetId ?? spec.type ?? spec.caliberMm);
  if (!assetId) throw new RangeError("Unknown fire support asset: " + (spec.asset ?? spec.assetId ?? spec.type));
  const def = FIRE_SUPPORT_ASSETS[assetId];
  const pos = spec.position ?? spec.pos ?? spec.mgrs ?? null;
  if (pos !== null) adoptFrame(state, pos);
  const g = pos !== null ? toGrid(state, pos) : null;
  const ammo = { ...def.ammo, ...(spec.ammo || {}) };
  const battery = {
    id: spec.id ?? "bty_" + state.nextId++,
    side: spec.side ?? "zsu",
    assetId,
    nameRu: spec.nameRu ?? def.nameRu,
    position: g ? describeGrid(state, g) : null,
    ammo: { he: ammo.he ?? 0, smoke: ammo.smoke ?? 0, illum: ammo.illum ?? 0 },
    cooldownRemaining: 0,
    missionsFired: 0,
    posture: spec.posture === "stowed" ? "stowed" : "deployed",
    autoDisplace: Boolean(spec.autoDisplace),
  };
  state.batteries.push(battery);
  return clone(battery);
}

export function getBattery(state, batteryId) {
  return (state.batteries || []).find((b) => b.id === batteryId) || null;
}

function batteryGrid(state, b) {
  if (!b || !b.position) return null;
  return { e: b.position.easting, n: b.position.northing };
}

/** Смена огневой позиции батареи (сброс риска контрбатарейного огня). */
export function displaceBattery(state, batteryId, newPosition = null) {
  const b = getBattery(state, batteryId);
  if (!b) return { ok: false, reason: "Батарея не найдена: " + batteryId };
  if (newPosition !== null) {
    adoptFrame(state, newPosition);
    b.position = describeGrid(state, toGrid(state, newPosition));
  }
  state.batteryStreaks[batteryId] = { side: b.side, consecutiveTurns: 0, lastFireTurn: null, risk: "low", displacedTurn: state.turn };
  log(state, state.turn, "battery_displaced", "ОВгП: " + b.nameRu + " (" + b.id + ") сменила огневую позицию.", { batteryId });
  return { ok: true, battery: clone(b) };
}

// ---------------------------------------------------------------------------
// Заявка
// ---------------------------------------------------------------------------

function unitIsProtected(u) {
  if (!u) return false;
  if (u.dugIn || u.posture === "dug_in") return true;
  if (u.vehicle || u.isVehicle || u.kind === "vehicle" || u.vehicleProfileId) return true;
  return listUnitSoldiers(u).some((s) => (s.posture ?? s.stance ?? s.physics?.posture) === "dug_in");
}

/** Безопасные удаления: свои подразделения ближе допустимого — «опасно близко». */
export function munitionDangerClass(assetId, ammoType) {
  const ammo = String(ammoType ?? "he").toLowerCase();
  if (ammo === "smoke" || ammo === "дым") return "smoke";
  if (ammo === "illum" || ammo === "illuminate" || ammo === "illumination") return "illum";
  const id = String(assetId ?? "");
  return DANGER_CLOSE_PARAMS.assetClassMap[id] ?? "mortar_120";
}

export function unitProtectionClass(u) {
  if (!u) return "personnel_open";
  const soldiers = listUnitSoldiers(u);
  const dismounted = u.dismounted === true || (soldiers.length > 0 && soldiers.every((s) => s && (s.dismounted === true || s.mounted === false) && s.inVehicle !== true));
  const hasVehicle = Boolean((u.vehicle && u.vehicle !== u) || u.isVehicle || u.kind === "vehicle" || u.vehicleProfileId || u.vehicleType);
  if (hasVehicle && !dismounted) {
    const armor = unitVehicleArmorMm(u);
    return armor !== null && armor <= 0 ? "soft_vehicle" : "armored_vehicle";
  }
  const covered = u.dugIn === true || u.posture === "dug_in" || u.inCover === true || Boolean(u.cover)
    || soldiers.some((s) => s && ((s.posture ?? s.stance ?? s.physics?.posture) === "dug_in" || s.cover));
  return covered ? "personnel_covered" : "personnel_open";
}

export function dangerCloseDistances(assetId, ammoType, protectionClass) {
  const cls = munitionDangerClass(assetId, ammoType);
  const row = DANGER_CLOSE_PARAMS.munitionClasses[cls] ?? DANGER_CLOSE_PARAMS.munitionClasses.mortar_120;
  const cell = row[protectionClass] ?? row.personnel_open;
  return { munitionClass: cls, warningDistanceM: cell.warningDistanceM, highRiskDistanceM: cell.highRiskDistanceM };
}

export function checkFriendlySafety(state, side, targetGrid, units, rangeM = 8000, opts = {}) {
  const near = [];
  const proximity = [];
  let maxWarn = 0;
  let maxProt = 0;
  let maxOpen = 0;
  for (const u of units || []) {
    if (!u || u.side !== side || u.alive === false) continue;
    const p = unitPosition(u);
    if (!p) continue;
    let g;
    try { g = toGrid(state, p); } catch { continue; }
    const d = dist(g, targetGrid);
    const protectionClass = unitProtectionClass(u);
    const distRow = dangerCloseDistances(opts.assetId, opts.ammoType, protectionClass);
    maxWarn = Math.max(maxWarn, distRow.warningDistanceM);
    if (protectionClass === "personnel_open") maxOpen = Math.max(maxOpen, distRow.warningDistanceM);
    else maxProt = Math.max(maxProt, distRow.warningDistanceM);
    const level = d <= distRow.highRiskDistanceM ? "high_risk" : (d <= distRow.warningDistanceM ? "warning" : null);
    const item = {
      id: u.id ?? null,
      unitId: u.id ?? null,
      unitName: u.shortName || u.name || u.id || null,
      distanceM: r1(d),
      protected: protectionClass !== "personnel_open",
      requiredM: distRow.warningDistanceM,
      protectionClass,
      warningDistanceM: distRow.warningDistanceM,
      highRiskDistanceM: distRow.highRiskDistanceM,
      level,
      munitionClass: distRow.munitionClass,
    };
    proximity.push(item);
    if (level) near.push(item);
  }
  return {
    dangerClose: near.length > 0,
    safeDistProtectedM: maxProt || maxWarn,
    safeDistOpenM: maxOpen || maxWarn,
    units: near,
    friendlyProximity: proximity,
  };
}

/**
 * requestFireMission(state, req, units?)
 * req: { side, batteryId, target, ammoType = "he", fireMode = "planned", task = "suppress",
 *        salvos?, roundsPerSalvo?, delayTurns?, observer = true, smokeDurationTurns?, illumDurationTurns? }
 */
export function requestFireMission(state, req = {}, units = null) {
  const fail = (reason, extra = {}) => {
    log(state, state.turn, "fire_request_rejected", "ОВгП: заявка отклонена — " + reason, { side: req.side ?? null });
    return { ok: false, reason, ...extra };
  };
  const battery = req.batteryId ? getBattery(state, req.batteryId)
    : (state.batteries || []).find((b) => b.side === (req.side ?? "zsu"));
  if (!battery) return fail("батарея не найдена");
  const side = req.side ?? battery.side;
  if (battery.side !== side) return fail("батарея " + battery.id + " принадлежит другой стороне");
  const def = FIRE_SUPPORT_ASSETS[battery.assetId];
  const ammoType = AMMO_ALIASES[String(req.ammoType ?? req.ammo ?? "he").toLowerCase()];
  if (!ammoType) return fail("неизвестный тип боеприпаса: " + (req.ammoType ?? req.ammo));
  if (!def.ammoTypes.includes(ammoType)) return fail(def.nameRu + " не применяет боеприпас «" + AMMO_TYPES[ammoType].nameRu + "»");
  const fireMode = FIRE_MODES[req.fireMode] ? req.fireMode : "planned";
  const mode = FIRE_MODES[fireMode];
  const task = FIRE_TASKS[req.task ?? req.effectId] ? (req.task ?? req.effectId) : "suppress";

  const targetRaw = req.target ?? req.targetPosition ?? req.position ?? (isNum(req.easting) ? req : null);
  if (targetRaw === null || targetRaw === undefined) return fail("не указана цель");
  adoptFrame(state, targetRaw);
  let target;
  try { target = toGrid(state, targetRaw); } catch { return fail("не удалось разобрать координаты цели"); }

  let rangeM = null;
  const bg = batteryGrid(state, battery);
  if (bg) {
    rangeM = dist(bg, target);
    if (rangeM > def.maxRangeM) return fail("цель вне досягаемости: " + Math.round(rangeM) + " м при максимальной дальности " + def.maxRangeM + " м", { outOfRange: true, rangeM });
    if (rangeM < def.minRangeM) return fail("цель ближе минимальной дальности " + def.minRangeM + " м", { outOfRange: true, rangeM });
  }

  let salvos = isNum(req.salvos) ? Math.max(1, Math.round(req.salvos)) : (ammoType === "he" ? FIRE_TASKS[task].salvos : 1);
  const roundsPerSalvo = isNum(req.roundsPerSalvo) ? Math.max(1, Math.round(req.roundsPerSalvo)) : def.roundsPerSalvo;
  const need = salvos * roundsPerSalvo;
  const have = battery.ammo[ammoType] ?? 0;
  if (have < roundsPerSalvo) return fail("недостаточно боеприпасов («" + AMMO_TYPES[ammoType].nameRu + "»): требуется " + roundsPerSalvo + ", есть " + have, { noAmmo: true });
  if (have < need) salvos = Math.floor(have / roundsPerSalvo);

  const enforceThroughput = state.throughputEnabled === true || req.enforceThroughput === true;
  const adjustmentTurns = isNum(req.adjustmentTurns) ? Math.max(0, Math.round(req.adjustmentTurns)) : mode.adjustmentTurns;
  const delayTurns = isNum(req.delayTurns) ? Math.max(0, Math.round(req.delayTurns)) : 0;
  const flightTurns = isNum(req.flightTurns) ? Math.max(0, Math.round(req.flightTurns)) : def.flightTurns;
  let throughputInfo = null;
  let postponeTurns = 0;
  if (enforceThroughput) {
    const baseFirst = state.turn + delayTurns + adjustmentTurns + flightTurns + 1;
    const sched = planEnforcedFirstSalvo(state, battery, { fireMode, roundsPerSalvo, baseFirstSalvoTurn: baseFirst });
    throughputInfo = sched.throughput;
    postponeTurns = sched.postponeTurns;
    if (!sched.ok) return fail(sched.reason, { throughput: sched.throughput });
  }
  const observer = req.observer !== false && req.spotter !== false;

  const safety = units ? checkFriendlySafety(state, side, target, units, rangeM ?? 8000) : { dangerClose: false, units: [] };

  const mission = {
    id: "fm_" + state.nextId++,
    side,
    batteryId: battery.id,
    assetId: battery.assetId,
    ammoType,
    fireMode,
    task,
    target: describeGrid(state, target),
    aimpoint: describeGrid(state, target),
    rangeM: rangeM === null ? null : r1(rangeM),
    salvos,
    salvosFired: 0,
    roundsPerSalvo,
    roundsReserved: salvos * roundsPerSalvo,
    roundsFired: 0,
    requestedTurn: state.turn,
    adjustmentTurns,
    adjustmentDone: adjustmentTurns === 0,
    adjustmentTurn: adjustmentTurns > 0 ? state.turn + delayTurns + postponeTurns + 1 : null,
    firstSalvoTurn: state.turn + delayTurns + postponeTurns + adjustmentTurns + flightTurns + 1,
    delayTurns: delayTurns + postponeTurns,
    flightTurns,
    observer,
    adjustmentErrorM: null,
    status: "pending",
    dangerClose: safety.dangerClose,
    friendlyNear: safety.units,
    smokeDurationTurns: isNum(req.smokeDurationTurns) ? req.smokeDurationTurns : def.smokeTurns,
    illumDurationTurns: isNum(req.illumDurationTurns) ? req.illumDurationTurns : def.illumTurns,
    impacts: [],
  };
  if (req.walkingTheGuns === true) mission.walkingTheGuns = true;
  if (req.targetId !== undefined) mission.targetId = req.targetId;
  if (req.precisionMunition !== undefined) mission.precisionMunition = clone(req.precisionMunition);
  if (req.munition !== undefined && mission.precisionMunition === undefined) mission.precisionMunition = clone(req.munition);
  if (req.gnssGuided === true || req.gpsGuided === true) mission.gnssGuided = true;
  if (req.guidance !== undefined) mission.guidance = req.guidance;
  if (req.ewJammers !== undefined) mission.ewJammers = clone(req.ewJammers);
  if (req.gnssJammers !== undefined) mission.ewJammers = clone(req.gnssJammers);
  if (req.nognss !== undefined) mission.nognss = req.nognss === true;
  if (req.gnssJamming !== undefined) mission.gnssJamming = clone(req.gnssJamming);
  battery.ammo[ammoType] = have - mission.roundsReserved;
  if (enforceThroughput) {
    mission.throughputEnforced = true;
    if (postponeTurns > 0) mission.postponedTurns = postponeTurns;
    // Пропускная способность учитывается на ходу каждого залпа при исполнении, а не при подаче.
  }
  state.missions.push(mission);

  const tdesc = fmtPoint(mission.target);
  log(state, state.turn, "fire_requested",
    "ОВгП: " + sideRu(side) + " — заявка " + mission.id + " на " + def.nameRu + ", боеприпас " + AMMO_TYPES[ammoType].nameRu
    + ", цель " + tdesc + ", режим «" + mode.nameRu + "», залпов " + salvos + " по " + roundsPerSalvo + " сн.; первый залп — ход " + mission.firstSalvoTurn + "."
    + (mission.dangerClose ? " Внимание: опасно близко к своим подразделениям." : ""),
    { missionId: mission.id, side, batteryId: battery.id });
  const gnssMunReq = missionGnssMunition(mission);
  if (gnssMunReq) {
    const acc = evaluateMunitionGnssAccuracy(gnssMunReq, mission.target, missionGnssOptions(mission, req));
    return { ok: true, mission: clone(mission), safety, gnssGuided: true, cepM: acc.cepM, baseCepM: acc.baseCepM, nognss: acc.nognss, tag: acc.tag, guidanceMode: acc.guidanceMode };
  }
  return { ok: true, mission: clone(mission), safety, ...(throughputInfo ? { throughput: throughputInfo, postponedTurns: postponeTurns } : {}) };
}

/** Отмена заявки: неизрасходованный резерв возвращается батарее. */
export function cancelFireMission(state, missionId) {
  const m = (state.missions || []).find((x) => x.id === missionId);
  if (!m) return { ok: false, reason: "Заявка не найдена: " + missionId };
  if (m.status === "completed" || m.status === "cancelled") return { ok: false, reason: "Заявка уже закрыта: " + m.status };
  const refund = Math.max(0, m.roundsReserved - m.roundsFired);
  const b = getBattery(state, m.batteryId);
  if (b) b.ammo[m.ammoType] = (b.ammo[m.ammoType] ?? 0) + refund;
  m.status = "cancelled";
  m.cancelledTurn = state.turn;
  log(state, state.turn, "fire_cancelled", "ОВгП: заявка " + m.id + " отменена, возвращено снарядов: " + refund + ".", { missionId: m.id });
  return { ok: true, mission: clone(m), refunded: refund };
}

// ---------------------------------------------------------------------------
// Индивидуальная оценка поражения бойца
// ---------------------------------------------------------------------------

function soldierDead(s) {
  if (!s) return true;
  if (s.alive === false) return true;
  const st = s.statuses;
  if (st && (st.casualtyStatus === "dead" || st.consciousness === "dead")) return true;
  if (s.tccc && s.tccc.casualty && s.tccc.casualty.alive === false) return true;
  return false;
}

function soldierOut(s) {
  return soldierDead(s) || s.evacuated === true;
}

export function soldierStance(s, unit) {
  const raw = s?.posture ?? s?.stance ?? s?.physics?.posture ?? unit?.posture ?? "standing";
  const k = String(raw).toLowerCase();
  if (k === "lying" || k === "prone") return "prone";
  if (k === "kneel" || k === "kneeling" || k === "crouched") return "kneeling";
  if (k === "dug_in" || k === "dugin" || k === "trench") return "dug_in";
  if (k === "mounted") return "mounted";
  return STANCE_FRAGMENT_EXPOSURE[k] !== undefined ? k : "standing";
}

function unitVehicleArmorMm(unit) {
  if (!unit) return null;
  if (isNum(unit.armorMm)) return unit.armorMm;
  if (unit.vehicle && isNum(unit.vehicle.armorMm)) return unit.vehicle.armorMm;
  const raw = unit.vehicleProfileId ?? unit.vehicleType ?? unit.vehicle?.profileId ?? null;
  if (raw) {
    const k = String(raw).toLowerCase();
    for (const [id, mm] of Object.entries(VEHICLE_ARMOR_MM)) if (k.includes(id.replace("_", "")) || k === id) return mm;
    if (k.includes("t72") || k.includes("tank")) return 500;
    if (k.includes("bmp")) return 33;
    if (k.includes("btr")) return 12;
  }
  if (unit.kind === "vehicle" || unit.isVehicle || unit.vehicle) return 12;
  return null;
}

function vehicleHolderProtects(o) {
  if (!o || typeof o !== "object") return true;
  if (o.destroyed === true || o.combat?.destroyed === true) return false;
  if (o.fire === true || o.fire?.active === true || o.burning === true || o.onFire === true) return false;
  const ds = o.damageState;
  if (ds && typeof ds === "object") {
    if (ds.destroyed === true || (isNum(ds.hullHp) && ds.hullHp <= 0)) return false;
    if (isNum(ds.integrity) && ds.integrity <= 0) return false;
    if (ds.fire === true || ds.fire?.active === true || ds.burning === true) return false;
  }
  // Целостность округляется при синхронизации; точный hullHp из damageState важнее.
  if (!(ds && typeof ds === "object" && isNum(ds.hullHp) && ds.hullHp > 0)) {
    if (isNum(o.integrity) && o.integrity <= 0) return false;
  }
  return true;
}

function soldierDismounted(s, unit) {
  if (s?.dismounted === true) return true;
  if (unit?.dismounted === true) {
    return !(s?.dismounted === false || s?.mounted === true || s?.inVehicle === true);
  }
  return false;
}

function soldierMounted(s, unit) {
  if (soldierDismounted(s, unit)) return false;
  const mounted = s?.mounted === true || s?.inVehicle === true || soldierStance(s, unit) === "mounted";
  if (!mounted) return false;
  if (!vehicleHolderProtects(unit)) return false;
  if (unit?.vehicle && typeof unit.vehicle === "object" && unit.vehicle !== unit && !vehicleHolderProtects(unit.vehicle)) return false;
  return true;
}

/**
 * Профиль защиты бойца от осколков: стойка, личное укрытие, фортификация, перекрытие, броня.
 */
export function soldierFragmentProtection(soldier, unit, fort = null) {
  let stance = soldierStance(soldier, unit);
  if (stance === "mounted" && soldierDismounted(soldier, unit)) stance = "standing";
  let overhead = Boolean(soldier?.overheadCover || soldier?.cover === "dugout" || soldier?.cover === "overhead_cover");
  let fortStage = null;
  if (fort && fort.stage && fort.stage !== "none") {
    fortStage = fort.stage;
    if (fort.stage === "standing_trench" || fort.stage === "overhead_cover") stance = "dug_in";
    else if (fort.stage === "hasty" && (stance === "standing" || stance === "kneeling")) stance = "prone";
    if (fort.overheadCover) overhead = true;
  }
  if (stance === "dug_in" && (soldier?.cover === "dugout" || soldier?.overheadCover)) overhead = true;
  let exposure = STANCE_FRAGMENT_EXPOSURE[stance] ?? 1;
  const coverStr = typeof soldier?.cover === "string" ? soldier.cover.toLowerCase() : null;
  if (coverStr === "building" && !overhead) exposure *= 0.6;
  if (coverStr === "forest") exposure *= 0.85;
  if (overhead) exposure *= 0.35;
  let armorMm = null;
  if (soldierMounted(soldier, unit)) {
    armorMm = isNum(soldier?.vehicleArmorMm) ? soldier.vehicleArmorMm : unitVehicleArmorMm(unit);
    if (armorMm !== null) {
      const open = armorMm <= 0;
      exposure *= open ? 0.7 : clamp(0.45 - armorMm / 200, 0.04, 0.45);
      if (!open) overhead = true;
    }
  }
  const bodyArmor = soldier?.equipment?.armor;
  if (bodyArmor && bodyArmor.worn !== false && (bodyArmor.vest || bodyArmor.helmet || bodyArmor.level)) exposure *= 0.9;
  const suppressionFactor = (STANCE_SUPPRESSION[stance] ?? 1) * (overhead ? 0.6 : 1);
  return { stance, overheadCover: overhead, fortStage, armorMm, exposure: clamp(exposure, 0.02, 1.2), suppressionFactor };
}

function ensureStatuses(s) {
  if (!s.statuses || typeof s.statuses !== "object") {
    s.statuses = { wounds: [], woundLevel: "none", casualtyStatus: "healthy", combatEffectiveness: 1, suppression: 0, morale: 100 };
  }
  if (!Array.isArray(s.statuses.wounds)) s.statuses.wounds = [];
  return s.statuses;
}

const LOC_BY_SEVERITY = { light: ["arm", "leg", "shoulder"], moderate: ["leg", "arm", "torso"], severe: ["torso", "leg", "head", "abdomen"] };

/** Записать ранение совместимо с soldier_model / TCCC. */
export function applyFragmentWound(soldier, severity, rng, source = "artillery_fragment") {
  const st = ensureStatuses(soldier);
  const locs = LOC_BY_SEVERITY[severity] || LOC_BY_SEVERITY.light;
  const location = locs[Math.floor(rng.next() * locs.length)];
  let wound;
  try {
    wound = inflictWound(soldier, { severity, location, woundType: "fragmentation" });
  } catch {
    wound = { id: soldier.id + "_w" + (st.wounds.length + 1), severity, woundLevel: severity, location, woundType: "fragmentation" };
    st.wounds.push(wound);
    st.woundLevel = severity;
  }
  wound.source = source;
  soldier.combatCapable = false;
  return wound;
}

export function markSoldierKia(soldier, cause = "artillery") {
  const st = ensureStatuses(soldier);
  st.casualtyStatus = "dead";
  st.consciousness = "dead";
  st.combatEffectiveness = 0;
  st.canAssistSquad = false;
  st.evacRequired = false;
  soldier.alive = false;
  soldier.combatCapable = false;
  soldier.deathCause = cause;
  if (soldier.tccc && soldier.tccc.casualty) soldier.tccc.casualty.alive = false;
}

function severityRank(level) {
  return { none: 0, light: 1, moderate: 2, severe: 3 }[level] ?? 0;
}

// ---------------------------------------------------------------------------
// Разрешение залпа
// ---------------------------------------------------------------------------

function unitGrid(state, u) {
  const p = unitPosition(u);
  if (p === null) return null;
  try { return toGrid(state, p); } catch { return null; }
}

function soldierGrid(state, s, fallback) {
  const p = explicitSoldierPosition(s);
  if (p !== null) {
    try { return toGrid(state, p); } catch { /* fallback */ }
  }
  return fallback;
}

function fortAt(engineering, state, unit, g) {
  if (!engineering) return null;
  try {
    const f = getFortificationCoverAt(engineering, unit && unit.id ? { unitId: unit.id, position: describeGrid(state, g) } : describeGrid(state, g));
    return f && f.found ? f : null;
  } catch { return null; }
}

/**
 * applyIndirectFireImpacts(units, impacts, spec, rng, opts) — общая модель поражения непрямым огнём.
 * impacts: [{ easting, northing, roundIndex }] в той же сетке, что и позиции подразделений
 *   (для геопривязанных позиций — метры UTM; opts.frame = { kind: "utm", zone, hemisphere }).
 * spec: { sourceKind, sourceId, side, assetId, ammoType, lethality, suppressionPower, lethalRadiusM,
 *         fragRadiusM, caliberMm, taskMult, modeMult }.
 * opts: { engineering, frame, gridState, onVehicleImpact, markArtillery }.
 * Возвращает { units: [...отчёт по подразделениям...], vehicleImpacts: [...], logEntries: [] }.
 * Порядок расхода ГПСЧ совпадает с прежним resolveHeSalvo.
 */
export function applyIndirectFireImpacts(units, impacts, spec = {}, rng, opts = {}) {
  const contextFrame = !opts.gridState && !opts.frame ? contextBattleFrame(opts) : null;
  const explicitImpactFrame = opts.frame && opts.frame.kind !== "metric" && asBattleFrame(opts.frame) && opts.frame.kind !== "utm"
    ? plainBattleFrame(resolveBattleFrame({ opts })) : opts.frame;
  const state = opts.gridState ?? { frame: explicitImpactFrame ?? plainBattleFrame(contextFrame) ?? null };
  const def = {
    lethality: isNum(spec.lethality) ? spec.lethality : 1,
    suppressionPower: isNum(spec.suppressionPower) ? spec.suppressionPower : 1,
    lethalRadiusM: isNum(spec.lethalRadiusM) ? spec.lethalRadiusM : 10,
    fragRadiusM: isNum(spec.fragRadiusM) ? spec.fragRadiusM : 40,
  };
  const taskMult = isNum(spec.taskMult) ? spec.taskMult : 1;
  const modeMult = isNum(spec.modeMult) ? spec.modeMult : 1;
  const side = spec.side ?? null;
  const engineering = opts.engineering || null;
  const normImpacts = (impacts || []).map((ip, i) => ({ g: impactGrid(ip), roundIndex: isNum(ip?.roundIndex) ? ip.roundIndex : i })).filter((ip) => ip.g);
  const vehicleImpacts = [];
  const markArtillery = opts.markArtillery !== false;
  const report = [];
  const logEntries = [];
  for (const u of units || []) {
    if (!u || u.alive === false) continue;
    const ug = unitGrid(state, u);
    if (!ug) continue;
    const soldiers = listUnitSoldiers(u);
    const fort = fortAt(engineering, state, u, ug);
    const res = {
      unitId: u.id ?? null, side: u.side ?? null, friendly: side !== null && u.side === side,
      wounded: { light: 0, moderate: 0, severe: 0 }, kia: 0, hits: 0,
      suppressionAdded: 0, moraleDrop: 0, soldiers: [], minDistanceM: Infinity,
    };
    let supAccum = 0;
    let supWeight = 0;
    const evalPoint = (g, soldier) => {
      let best = null;
      for (const ip of normImpacts) {
        const d = dist(g, ip.g);
        if (!best || d < best.d) best = { d, ip };
      }
      return best;
    };
    if (soldiers.length) {
      for (const s of soldiers) {
        if (soldierOut(s)) continue;
        const sg = soldierGrid(state, s, ug) || ug;
        const near = evalPoint(sg, s);
        if (!near) continue;
        res.minDistanceM = Math.min(res.minDistanceM, near.d);
        const prot = soldierFragmentProtection(s, u, fort);
        // плотность осколков от всех разрывов залпа
        let frag = 0;
        let blast = 0;
        for (const ip of normImpacts) {
          const d = dist(sg, ip.g);
          if (d <= def.fragRadiusM) frag += Math.exp(-2.2 * d / def.fragRadiusM);
          if (d <= def.lethalRadiusM * 1.5) blast += Math.max(0, 1 - d / (def.lethalRadiusM * 1.5));
        }
        const pHit = clamp(0.62 * def.lethality * taskMult * frag * prot.exposure, 0, 0.95);
        const supP = clamp(0.9 * def.suppressionPower * Math.min(1.5, frag + 0.35 * blast) , 0, 1) * prot.suppressionFactor;
        supAccum += supP;
        supWeight += 1;
        if (frag <= 0 && blast <= 0) continue;
        if (!rng.chance(pHit)) continue;
        res.hits += 1;
        const d = near.d;
        // прямое попадание / предельная взрывная волна — гибель
        const pKill = d <= def.lethalRadiusM ? clamp(0.55 * (1 - d / def.lethalRadiusM) * prot.exposure * def.lethality, 0, 0.8) : 0;
        if (pKill > 0 && rng.chance(pKill)) {
          markSoldierKia(s, "artillery");
          res.kia += 1;
          res.soldiers.push({ soldierId: s.id ?? null, outcome: "kia", distanceM: r1(d), stance: prot.stance, overheadCover: prot.overheadCover });
          continue;
        }
        const closeness = clamp(1 - d / def.fragRadiusM, 0, 1);
        const sevScore = rng.next() * 0.6 + closeness * 0.5 + Math.min(0.3, blast * 0.3);
        const protScore = 1 - prot.exposure; // 0 открыто стоя, ~0.8 окоп
        let severity = "light";
        if (sevScore - protScore * 0.55 > 0.72) severity = "severe";
        else if (sevScore - protScore * 0.45 > 0.42) severity = "moderate";
        const before = s.statuses?.woundLevel ?? "none";
        const wound = applyFragmentWound(s, severity, rng, "artillery_fragment");
        res.wounded[severity] += 1;
        res.soldiers.push({
          soldierId: s.id ?? null, outcome: "wounded", severity, woundId: wound.id, previousWoundLevel: before,
          woundLevel: s.statuses?.woundLevel ?? severity, distanceM: r1(d), stance: prot.stance, overheadCover: prot.overheadCover,
        });
      }
    } else {
      // Подразделение без списка бойцов: только подавление по центру.
      const near = evalPoint(ug, null);
      if (near) res.minDistanceM = near.d;
      let frag = 0;
      for (const ip of normImpacts) {
        const d = dist(ug, ip.g);
        if (d <= def.fragRadiusM * 1.5) frag += Math.exp(-2.2 * d / (def.fragRadiusM * 1.5));
      }
      supAccum = clamp(frag, 0, 1) * (unitIsProtected(u) ? 0.5 : 1);
      supWeight = 1;
    }
    if (typeof opts.onVehicleImpact === "function" && isVehicleUnit(u) && normImpacts.length) {
      let nearest = null;
      for (const ip of normImpacts) {
        const d = dist(ug, ip.g);
        if (!nearest || d < nearest.d) nearest = { d, ip };
      }
      if (nearest && nearest.d <= def.fragRadiusM) {
        const vr = opts.onVehicleImpact(u, { easting: nearest.ip.g.e, northing: nearest.ip.g.n, roundIndex: nearest.ip.roundIndex, distanceM: r1(nearest.d) }, spec, rng);
        vehicleImpacts.push({ unitId: u.id ?? null, roundIndex: nearest.ip.roundIndex, distanceM: r1(nearest.d), result: vr === undefined ? null : vr });
        if (markArtillery) u.underArtilleryThisTurn = true;
      }
    }
    if (supWeight > 0 && supAccum > 0) {
      const mean = supAccum / supWeight;
      const add = Math.round(clamp(60 * mean * modeMult * def.suppressionPower, 0, 90));
      if (add > 0) {
        const prev = isNum(u.suppression) ? u.suppression : 0;
        u.suppression = clamp(prev + add, 0, 100);
        res.suppressionAdded = u.suppression - prev;
        const mDrop = Math.round(add * 0.3);
        u.morale = clamp((isNum(u.morale) ? u.morale : 100) - mDrop, 0, 100);
        res.moraleDrop = mDrop;
        u.underFireThisTurn = true;
        if (markArtillery) u.underArtilleryThisTurn = true;
        if (u.suppression >= 40 && u.moraleState === "steady") u.moraleState = "suppressed";
        for (const s of soldiers) {
          if (soldierOut(s) || !s.statuses) continue;
          s.statuses.suppression = clamp((isNum(s.statuses.suppression) ? s.statuses.suppression : 0) + add, 0, 100);
        }
      }
    }
    if (res.hits > 0 || res.suppressionAdded > 0) {
      if (!Number.isFinite(res.minDistanceM)) res.minDistanceM = null; else res.minDistanceM = r1(res.minDistanceM);
      report.push(res);
      const w = res.wounded;
      const total = w.light + w.moderate + w.severe;
      logEntries.push({ type: "fire_effect", unitId: res.unitId, text:
        "ОВгП: налёт " + (spec.missionId ?? spec.sourceId ?? "—") + " по подразделению " + (u.id ?? "—") + " (" + sideRu(u.side) + "): ранено " + total
        + " (лёгких " + w.light + ", средних " + w.moderate + ", тяжёлых " + w.severe + "), погибло " + res.kia
        + ", подавление +" + res.suppressionAdded + "." + (res.friendly ? " Поражение своих подразделений." : ""),
        });
    }
  }
  return { units: report, vehicleImpacts, logEntries };
}

function impactGrid(ip) {
  if (!ip || typeof ip !== "object") return null;
  if (ip.g && isNum(ip.g.e) && isNum(ip.g.n)) return { e: ip.g.e, n: ip.g.n };
  if (isNum(ip.easting) && isNum(ip.northing)) return { e: ip.easting, n: ip.northing };
  if (isNum(ip.eastingM) && isNum(ip.northingM)) return { e: ip.eastingM, n: ip.northingM };
  if (isNum(ip.e) && isNum(ip.n)) return { e: ip.e, n: ip.n };
  return null;
}

function isVehicleUnit(u) {
  if (!u) return false;
  if (vehicleProfileOf(u)) return true;
  if (Array.isArray(u.vehicles) && u.vehicles.length > 0) return true;
  if (u.vehicle && typeof u.vehicle === "object" && vehicleProfileOf(u.vehicle)) return true;
  return Boolean(u.vehicle || u.isVehicle || u.kind === "vehicle" || u.vehicleProfileId || u.vehicleType || u.vehicleClass || u.damageState);
}

function resolveHeSalvo(state, mission, impacts, units, rng, opts, turnLogs) {
  const def = FIRE_SUPPORT_ASSETS[mission.assetId];
  const spec = {
    sourceKind: "battery",
    sourceId: mission.batteryId,
    missionId: mission.id,
    side: mission.side,
    assetId: mission.assetId,
    ammoType: mission.ammoType,
    caliberMm: def.caliberMm,
    lethality: def.lethality,
    suppressionPower: def.suppressionPower,
    lethalRadiusM: def.lethalRadiusM,
    fragRadiusM: def.fragRadiusM,
    taskMult: FIRE_TASKS[mission.task]?.lethalityMult ?? 1,
    modeMult: FIRE_MODES[mission.fireMode].suppressionMult,
  };
  const out = applyIndirectFireImpacts(units, impacts, spec, rng, {
    engineering: opts.engineering || null,
    gridState: state,
    onVehicleImpact: typeof opts.onVehicleImpact === "function" ? opts.onVehicleImpact : undefined,
  });
  for (const le of out.logEntries) {
    log(state, state.turn, "fire_effect", le.text, { missionId: mission.id, unitId: le.unitId });
  }
  void turnLogs;
  return out.units;
}


function windVector(wind, turnMinutes) {
  // Дрейф за ход: скорость ветра × доля длительности хода (завеса смещается медленнее свободного потока).
  const drift = wind.speedMs * turnMinutes * 60 * 0.12;
  const rad = wind.directionDeg * Math.PI / 180;
  return { de: Math.sin(rad) * drift, dn: Math.cos(rad) * drift };
}

function spawnSmoke(state, mission, impacts, rng) {
  const def = FIRE_SUPPORT_ASSETS[mission.assetId];
  const created = [];
  for (const ip of impacts) {
    const cloud = {
      id: "smoke_" + state.nextId++,
      missionId: mission.id,
      side: mission.side,
      center: describeGrid(state, ip.g),
      radiusM: def.smokeRadiusM * (0.9 + 0.2 * rng.next()),
      density: 0.85,
      initialDensity: 0.85,
      remainingTurns: mission.smokeDurationTurns,
      createdTurn: state.turn,
      wind: { ...state.wind },
    };
    cloud.radiusM = r1(cloud.radiusM);
    state.smokeScreens.push(cloud);
    created.push(cloud);
  }
  log(state, state.turn, "smoke_deployed",
    "ОВгП: поставлена дымовая завеса (" + created.length + " очаг.), центр " + fmtPoint(created[0]?.center) + ", длительность " + mission.smokeDurationTurns + " ход.",
    { missionId: mission.id });
  return created.map(clone);
}

function spawnIllum(state, mission, impacts) {
  const def = FIRE_SUPPORT_ASSETS[mission.assetId];
  const ip = impacts[0];
  const zone = {
    id: "illum_" + state.nextId++,
    missionId: mission.id,
    side: mission.side,
    center: describeGrid(state, ip.g),
    radiusM: def.illumRadiusM,
    remainingTurns: mission.illumDurationTurns,
    createdTurn: state.turn,
    visibilityBonusMult: 1.35,
  };
  state.illuminationZones.push(zone);
  log(state, state.turn, "illum_deployed",
    "ОВгП: освещение местности, центр " + fmtPoint(zone.center) + ", радиус " + zone.radiusM + " м, " + zone.remainingTurns + " ход.",
    { missionId: mission.id });
  return clone(zone);
}

function trackCounterBattery(state, mission) {
  const def = FIRE_SUPPORT_ASSETS[mission.assetId];
  if (def.kind !== "artillery" && def.kind !== "mortar") return { risk: "none" };
  const key = mission.batteryId;
  const prev = state.batteryStreaks[key];
  let consecutive = 1;
  if (prev) {
    if (prev.lastFireTurn === state.turn) consecutive = prev.consecutiveTurns;
    else if (prev.lastFireTurn === state.turn - 1 || prev.lastFireTurn === state.turn - 2) consecutive = (prev.consecutiveTurns || 0) + 1;
  }
  let risk = "low";
  if (consecutive >= COUNTER_BATTERY.criticalTurn) risk = "critical";
  else if (consecutive >= COUNTER_BATTERY.warningTurn) risk = "elevated";
  state.batteryStreaks[key] = { side: mission.side, consecutiveTurns: consecutive, lastFireTurn: state.turn, risk };
  if (consecutive > COUNTER_BATTERY.safeTurnsOnPosition) {
    log(state, state.turn, "counter_battery_warning",
      "ОВгП: риск контрбатарейного огня (" + (risk === "critical" ? "высокий" : "повышенный") + ") — батарея " + key + " ведёт огонь с одной позиции " + consecutive + " ход(а); рекомендуется смена позиции.",
      { batteryId: key });
  }
  return { risk, consecutiveTurns: consecutive };
}

/**
 * computeSalvoCepM(def, { fireMode, rangeM, ammoType }) — КВО залпа до поправок GNSS и пристрелки:
 * КВО средства / множитель точности режима, рост с дальностью, ×1.1 для дымовых и осветительных.
 * def — запись FIRE_SUPPORT_ASSETS или { cepM, maxRangeM }.
 */
export function computeSalvoCepM(def, { fireMode = "planned", rangeM = null, ammoType = "he" } = {}) {
  const mode = FIRE_MODES[fireMode] ?? FIRE_MODES.planned;
  let cep = def.cepM / mode.accuracyMult;
  if (rangeM) cep *= 1 + rangeM / (def.maxRangeM * 2);
  if (ammoType !== "he") cep *= 1.1;
  return cep;
}

function fireSalvo(state, mission, units, rng, opts) {
  const def = FIRE_SUPPORT_ASSETS[mission.assetId];
  const mode = FIRE_MODES[mission.fireMode];
  const target = { e: mission.target.easting, n: mission.target.northing };
  // Точка прицеливания: цель + ошибка подготовки; после пристрелки ошибка уменьшается.
  let aim = { e: mission.aimpoint.easting, n: mission.aimpoint.northing };
  const rounds = Math.min(mission.roundsPerSalvo, Math.max(0, mission.roundsReserved - mission.roundsFired)) || mission.roundsPerSalvo;
  // КВО: CEP = 1.1774 σ для кругового нормального рассеивания.
  let cep = computeSalvoCepM(def, { fireMode: mission.fireMode, rangeM: mission.rangeM, ammoType: mission.ammoType });
  let gnssEval = null;
  const gnssMun = missionGnssMunition(mission);
  if (gnssMun) {
    const base = isNum(gnssMun.cepM) || typeof gnssMun === "string" || gnssMun.munition || gnssMun.munitionId ? gnssMun : { ...gnssMun, cepM: cep };
    gnssEval = evaluateMunitionGnssAccuracy(base, mission.target, missionGnssOptions(mission, opts));
    cep = gnssEval.cepM;
    mission.nognssApplied = gnssEval.nognss;
  }
  if (mission.walkingTheGuns === true) {
    if (!mission.fireAdjustment) mission.fireAdjustment = createFireAdjustmentState({ assetId: mission.assetId, baselineCepM: cep, targetId: mission.targetId ?? null, aimPoint: mission.target });
    const obsActive = mission.observerActive ?? mission.hasObserver ?? mission.observer;
    mission.fireAdjustment = stepFireAdjustment(mission.fireAdjustment, {
      observerActive: obsActive === true, targetId: mission.targetId ?? null, aimPoint: mission.target, turn: state.turn,
    });
    cep = mission.fireAdjustment.effectiveCepM;
    for (const e of mission.fireAdjustment.logEntries.slice(-1)) log(state, state.turn, "fire_walking_guns", "ОВгП: " + e, { missionId: mission.id });
  }
  const sigma = cep / 1.1774;
  const impacts = [];
  for (let i = 0; i < rounds; i++) {
    const g = { e: aim.e + gaussian(rng) * sigma, n: aim.n + gaussian(rng) * sigma };
    impacts.push({ g, missM: dist(g, target) });
  }
  mission.roundsFired += rounds;
  mission.salvosFired += 1;
  const b = getBattery(state, mission.batteryId);
  if (b) {
    b.missionsFired += 0;
  }
  const meanMiss = impacts.reduce((s, x) => s + x.missM, 0) / Math.max(1, impacts.length);
  const salvo = {
    missionId: mission.id,
    turn: state.turn,
    salvoIndex: mission.salvosFired,
    ammoType: mission.ammoType,
    rounds,
    cepM: r1(cep),
    ...(gnssEval ? { gnssGuided: true, nognss: gnssEval.nognss, tag: gnssEval.tag, guidanceMode: gnssEval.guidanceMode, baseCepM: gnssEval.baseCepM } : {}),
    meanMissM: r1(meanMiss),
    impacts: impacts.map((x) => ({ ...describeGrid(state, x.g), missM: r1(x.missM) })),
    units: [],
    smoke: [],
    illumination: null,
  };
  log(state, state.turn, "fire_impact",
    "ОВгП: залп " + mission.salvosFired + "/" + mission.salvos + " по заявке " + mission.id + " (" + def.nameRu + ", " + AMMO_TYPES[mission.ammoType].nameRu
    + "): " + rounds + " сн., среднее отклонение разрывов " + Math.round(meanMiss) + " м.",
    { missionId: mission.id });
  if (mission.ammoType === "he") {
    salvo.units = resolveHeSalvo(state, mission, impacts, units, rng, opts);
  } else if (mission.ammoType === "smoke") {
    salvo.smoke = spawnSmoke(state, mission, impacts, rng);
  } else if (mission.ammoType === "illum") {
    salvo.illumination = spawnIllum(state, mission, impacts);
  }
  salvo.counterBattery = trackCounterBattery(state, mission);
  if (mission.walkingTheGuns === true && mission.fireAdjustment) {
    salvo.observedAdjustmentStreak = mission.fireAdjustment.observedAdjustmentStreak;
    salvo.walkingGuns = true;
    salvo.minCepM = mission.fireAdjustment.minCepM;
  }
  mission.impacts.push(salvo);
  // Корректировка наблюдателем между залпами: пристрелочная поправка.
  if (mission.observer && mission.salvosFired < mission.salvos) {
    const a = { e: mission.aimpoint.easting, n: mission.aimpoint.northing };
    mission.aimpoint = describeGrid(state, { e: a.e + (target.e - a.e) * 0.5, n: a.n + (target.n - a.n) * 0.5 });
  }
  return salvo;
}

function doAdjustment(state, mission, rng) {
  const def = FIRE_SUPPORT_ASSETS[mission.assetId];
  const target = { e: mission.target.easting, n: mission.target.northing };
  // Пристрелочный выстрел: отклонение, затем поправка наблюдателя.
  const sigma = def.cepM / 1.1774 * 1.3;
  const shot = { e: target.e + gaussian(rng) * sigma, n: target.n + gaussian(rng) * sigma };
  const err = dist(shot, target);
  let residual;
  if (mission.observer) {
    // наблюдатель оценивает отклонение с ошибкой ~15 % и вводит поправку
    const obsErr = 0.15;
    residual = {
      e: (shot.e - target.e) * obsErr * (0.5 + rng.next()),
      n: (shot.n - target.n) * obsErr * (0.5 + rng.next()),
    };
  } else {
    residual = { e: (shot.e - target.e) * 0.6, n: (shot.n - target.n) * 0.6 };
  }
  mission.aimpoint = describeGrid(state, { e: target.e + residual.e, n: target.n + residual.n });
  mission.adjustmentDone = true;
  mission.adjustmentErrorM = r1(Math.hypot(residual.e, residual.n));
  mission.status = "adjusted";
  const b = getBattery(state, mission.batteryId);
  if (b && (b.ammo.he ?? 0) > 0 && mission.ammoType === "he") b.ammo.he -= 1;
  log(state, state.turn, "fire_adjustment",
    "ОВгП: пристрелка по заявке " + mission.id + " — пристрелочный разрыв в " + Math.round(err) + " м от цели"
    + (mission.observer ? ", наблюдатель ввёл поправку" : ", без наблюдателя поправка грубая")
    + "; остаточная ошибка прицеливания " + Math.round(mission.adjustmentErrorM) + " м.",
    { missionId: mission.id });
  return { missionId: mission.id, rangingMissM: r1(err), residualM: mission.adjustmentErrorM };
}

/**
 * advanceFireSupportTurn(state, units = [], opts = {})
 * opts: { rng, turn, engineering, wind }
 * Продвигает ход на 1 (или до opts.turn), выполняет пристрелку и залпы, смещает и рассеивает дым,
 * снимает истёкшее освещение. Возвращает { turn, events, logEntries }.
 */
export function advanceFireSupportTurn(state, units = [], opts = {}) {
  const holder = rngFor(state, opts.rng);
  const rng = holder.rng;
  const logStart = state.logEntries.length;
  const nextTurn = isNum(opts.turn) ? opts.turn : state.turn + 1;
  state.turn = nextTurn;
  if (opts.wind) state.wind = normalizeWind(opts.wind);
  const events = [];

  // 0. Завершение сворачивания, разворачивания и смены позиции батарей.
  for (const b of state.batteries || []) {
    if (!b) continue;
    if (b.posture === "stowing" && isNum(b.postureUntilTurn) && state.turn >= b.postureUntilTurn) {
      b.posture = "stowed";
      b.postureUntilTurn = null;
      b.postureRemainingMin = 0;
      b.postureMinutesInReadyTurn = 0;
      log(state, state.turn, "battery_stowed", "ОВгП: " + b.nameRu + " (" + b.id + ") свёрнута и готова к смене позиции.", { batteryId: b.id });
      events.push({ type: "battery_stowed", batteryId: b.id });
    } else if (b.posture === "deploying" && isNum(b.postureUntilTurn) && state.turn >= b.postureUntilTurn) {
      b.posture = "deployed";
      b.postureUntilTurn = null;
      b.postureRemainingMin = 0;
      log(state, state.turn, "battery_deployed", "ОВгП: " + b.nameRu + " (" + b.id + ") развёрнута и готова к огню.", { batteryId: b.id });
      events.push({ type: "battery_deployed", batteryId: b.id });
    }
    if (b.displacement && isNum(b.displacement.untilTurn) && state.turn >= b.displacement.untilTurn && b.displacement.completed !== true) {
      b.displacement.completed = true;
    }
  }

  // 1. Дрейф и рассеивание дыма, истечение освещения.
  const wind = state.wind;
  const wv = windVector(wind, state.turnMinutes);
  for (const c of state.smokeScreens) {
    c.remainingTurns -= 1;
    c.center = describeGrid(state, { e: c.center.easting + wv.de, n: c.center.northing + wv.dn });
    c.radiusM = r1(c.radiusM + 4 + wind.speedMs * 1.5);
    c.density = r3(c.density * (0.72 - Math.min(0.2, wind.speedMs * 0.02)));
    c.wind = { ...wind };
  }
  const expiredSmoke = state.smokeScreens.filter((c) => c.remainingTurns <= 0 || c.density < 0.05);
  state.smokeScreens = state.smokeScreens.filter((c) => c.remainingTurns > 0 && c.density >= 0.05);
  for (const c of expiredSmoke) {
    log(state, state.turn, "smoke_dissipated", "ОВгП: дымовая завеса " + c.id + " рассеялась.", { smokeId: c.id });
    events.push({ type: "smoke_dissipated", smokeId: c.id });
  }
  for (const z of state.illuminationZones) z.remainingTurns -= 1;
  const expiredIllum = state.illuminationZones.filter((z) => z.remainingTurns <= 0);
  state.illuminationZones = state.illuminationZones.filter((z) => z.remainingTurns > 0);
  for (const z of expiredIllum) {
    log(state, state.turn, "illum_expired", "ОВгП: осветительный снаряд " + z.id + " погас.", { illuminationId: z.id });
    events.push({ type: "illum_expired", illuminationId: z.id });
  }

  // 2. Заявки.
  for (const m of state.missions) {
    if (m.status === "completed" || m.status === "cancelled") continue;
    if (!m.adjustmentDone && m.adjustmentTurn !== null && state.turn >= m.adjustmentTurn && state.turn < m.firstSalvoTurn) {
      events.push({ type: "adjustment", ...doAdjustment(state, m, rng) });
    } else if (!m.adjustmentDone && state.turn >= m.firstSalvoTurn) {
      doAdjustment(state, m, rng);
    }
    while (m.salvosFired < m.salvos && state.turn >= m.firstSalvoTurn + m.salvosFired) {
      if (m.throughputEnforced === true) {
        const tb = getBattery(state, m.batteryId);
        if (tb) {
          const tp = batteryThroughput(tb, { state, turn: state.turn, fireMode: m.fireMode, turnDurationMin: opts.turnDurationMin });
          const need = Math.min(m.roundsPerSalvo, Math.max(1, m.roundsReserved - m.roundsFired));
          if (tp.status === "displacing" || tp.roundsRemainingThisTurn < need) {
            const maxPostpone = isNum(FIRE_SUPPORT_PARAMS.throughput?.maxPostponeTurns) ? FIRE_SUPPORT_PARAMS.throughput.maxPostponeTurns : 3;
            m.postponedTurns = (m.postponedTurns || 0) + 1;
            if (m.postponedTurns > maxPostpone) {
              const refund = Math.max(0, (m.roundsReserved || 0) - (m.roundsFired || 0));
              if (refund > 0 && tb.ammo) tb.ammo[m.ammoType] = (tb.ammo[m.ammoType] || 0) + refund;
              m.roundsReserved = m.roundsFired;
              m.status = "cancelled";
              m.completionReason = "max_postpone";
              events.push({ type: "salvo_cancelled", missionId: m.id, batteryId: tb.id, reason: "max_postpone", refundedRounds: refund });
              break;
            }
            m.firstSalvoTurn += 1;
            if (m.adjustmentTurn !== null && m.adjustmentDone !== true) m.adjustmentTurn += 1;
            events.push({ type: "salvo_postponed", missionId: m.id, batteryId: tb.id, reason: tp.status === "displacing" ? "displacing" : "throughput", nextTurn: m.firstSalvoTurn + m.salvosFired });
            break;
          }
          reserveBatteryThroughput(tb, state.turn, Math.min(m.roundsPerSalvo, Math.max(0, m.roundsReserved - m.roundsFired)), null);
        }
      }
      const salvo = fireSalvo(state, m, units, rng, opts);
      m.status = "firing";
      events.push({ type: "salvo", ...salvo });
    }
    if (m.salvosFired >= m.salvos) {
      m.status = "completed";
      m.completedTurn = state.turn;
      const b = getBattery(state, m.batteryId);
      if (b) b.missionsFired += 1;
    }
  }

  saveRng(state, holder);
  return { turn: state.turn, events, logEntries: clone(state.logEntries.slice(logStart)) };
}

// ---------------------------------------------------------------------------
// Запросы по дыму и освещению
// ---------------------------------------------------------------------------

function cloudGrid(c) { return { e: c.center.easting, n: c.center.northing }; }

/** Плотность дыма в точке (0..1) и список завес. */
export function getSmokeAtPoint(state, p) {
  let g;
  try { g = toGrid(state, p); } catch { return { density: 0, screens: [] }; }
  let transmittance = 1;
  const screens = [];
  for (const c of state.smokeScreens || []) {
    const d = dist(g, cloudGrid(c));
    if (d <= c.radiusM) {
      const local = c.density * (1 - 0.5 * (d / c.radiusM) ** 2);
      transmittance *= 1 - clamp(local, 0, 1);
      screens.push({ id: c.id, density: r3(local) });
    }
  }
  const density = 1 - transmittance;
  return { density: r3(density), transmittance: r3(transmittance), screens, inSmoke: screens.length > 0 };
}

/** Длина отрезка внутри круга. */
export function segmentCircleLength(a, b, c, r) {
  const dx = b.e - a.e;
  const dy = b.n - a.n;
  const L = Math.hypot(dx, dy);
  const fx = a.e - c.e;
  const fy = a.n - c.n;
  if (L < 1e-9) return Math.hypot(fx, fy) <= r ? 0 : 0;
  const A = dx * dx + dy * dy;
  const B = 2 * (fx * dx + fy * dy);
  const C = fx * fx + fy * fy - r * r;
  const disc = B * B - 4 * A * C;
  const insideA = fx * fx + fy * fy <= r * r;
  const ex = b.e - c.e;
  const ey = b.n - c.n;
  const insideB = ex * ex + ey * ey <= r * r;
  if (disc < 0) return insideA && insideB ? L : 0;
  const sq = Math.sqrt(disc);
  let t1 = (-B - sq) / (2 * A);
  let t2 = (-B + sq) / (2 * A);
  t1 = clamp(t1, 0, 1);
  t2 = clamp(t2, 0, 1);
  return Math.max(0, t2 - t1) * L;
}

/**
 * Ослабление видимости вдоль отрезка p1 → p2 всеми активными дымовыми завесами.
 * Возвращает { transmittance 0..1, visibilityMultiplier, losBlocked, smokePathM, screens }.
 */
export function computeSmokeAttenuationOnSegment(state, p1, p2, opts = {}) {
  const a = toGrid(state, p1);
  const b = toGrid(state, p2);
  const blockThreshold = isNum(opts.blockThreshold) ? opts.blockThreshold : 0.35;
  let optical = 0;
  let smokePath = 0;
  const screens = [];
  for (const c of state.smokeScreens || []) {
    const len = segmentCircleLength(a, b, cloudGrid(c), c.radiusM);
    if (len <= 0) continue;
    // оптическая толща: плотность × путь в долях диаметра × коэффициент
    const tau = c.density * (len / Math.max(1, c.radiusM)) * 1.6;
    optical += tau;
    smokePath += len;
    screens.push({ id: c.id, pathM: r1(len), density: c.density });
  }
  const transmittance = Math.exp(-optical);
  return {
    transmittance: r3(transmittance),
    visibilityMultiplier: r3(transmittance),
    losBlocked: transmittance < blockThreshold,
    smokePathM: r1(smokePath),
    screens,
  };
}

/** Освещение в точке: { illuminated, intensity 0..1, visibilityBonusMult, zones }. */
export function getIlluminationAtPoint(state, p) {
  let g;
  try { g = toGrid(state, p); } catch { return { illuminated: false, intensity: 0, visibilityBonusMult: 1, zones: [] }; }
  let intensity = 0;
  let bonus = 1;
  const zones = [];
  for (const z of state.illuminationZones || []) {
    const d = dist(g, { e: z.center.easting, n: z.center.northing });
    if (d <= z.radiusM) {
      const i = clamp(1 - 0.6 * (d / z.radiusM) ** 2, 0, 1);
      intensity = Math.max(intensity, i);
      bonus = Math.max(bonus, 1 + (z.visibilityBonusMult - 1) * i);
      zones.push({ id: z.id, distanceM: r1(d), intensity: r3(i) });
    }
  }
  return { illuminated: zones.length > 0, intensity: r3(intensity), visibilityBonusMult: r3(bonus), zones };
}

/** Сводка для стороны. */
export function getFireSupportView(state, side) {
  return {
    turn: state.turn,
    wind: { ...state.wind },
    batteries: clone((state.batteries || []).filter((b) => !side || b.side === side)),
    missions: clone((state.missions || []).filter((m) => !side || m.side === side)),
    smokeScreens: clone(state.smokeScreens || []),
    illuminationZones: clone(state.illuminationZones || []),
  };
}


// ------------------------------------------------------------------ Блок 3A: GNSS-корректируемые боеприпасы в зоне NOGNSS


/** Каталог высокоточных боеприпасов с GNSS-наведением (игровые допущения). */
export const GNSS_GUIDED_MUNITIONS = Object.freeze({
  excalibur: Object.freeze({ id: "excalibur", nameRu: "M982 Excalibur (GPS)", guidance: "gnss", cepM: 4, inertialFallback: true }),
  gmlrs: Object.freeze({ id: "gmlrs", nameRu: "GMLRS (GPS/INS)", guidance: "gnss", cepM: 8, inertialFallback: true }),
  krasnopol_gnss: Object.freeze({ id: "krasnopol_gnss", nameRu: "«Краснополь» с GNSS-коррекцией", guidance: "gnss", cepM: 7, inertialFallback: false }),
});

const GNSS_MUNITION_ALIASES = Object.freeze({
  excalibur: "excalibur", m982: "excalibur", "экскалибур": "excalibur",
  gmlrs: "gmlrs", m31: "gmlrs",
  krasnopol_gnss: "krasnopol_gnss", krasnopol_gps: "krasnopol_gnss",
});

/** Наводится ли боеприпас по GNSS. */
export function isGnssGuidedMunition(m) {
  if (!m) return false;
  if (typeof m === "string") {
    const k = m.toLowerCase().trim();
    return Boolean(GNSS_MUNITION_ALIASES[k]) || /gnss|gps/.test(k);
  }
  if (m.gnssGuided === true || m.gpsGuided === true) return true;
  const g = String(m.guidance ?? m.guidanceType ?? "").toLowerCase();
  if (g === "gps" || g === "gnss" || g === "gps_ins" || g === "gnss_ins") return true;
  const id = String(m.munition ?? m.munitionId ?? m.precisionMunition ?? "").toLowerCase();
  return Boolean(GNSS_MUNITION_ALIASES[id]);
}

function gnssMunitionBaseCep(m, fallback) {
  if (m && typeof m === "object" && isNum(m.cepM)) return m.cepM;
  const id = typeof m === "string" ? m.toLowerCase().trim() : String(m?.munition ?? m?.munitionId ?? m?.precisionMunition ?? "").toLowerCase();
  const key = GNSS_MUNITION_ALIASES[id];
  if (key) return GNSS_GUIDED_MUNITIONS[key].cepM;
  return fallback;
}

/**
 * КВО боеприпаса с учётом глушения GNSS.
 * munition — строка (id) или объект { gnssGuided | guidance, cepM }.
 * target — точка цели / падения.
 * options: { nognss?, gnssJamming?, ewJammers?, gnssJammers?, jammers?, baseCepM? }
 * GNSS-боеприпас в зоне NOGNSS получает заметно больший КВО и метку NOGNSS;
 * неуправляемые снаряды не зависят от GNSS.
 */
export function evaluateMunitionGnssAccuracy(munition, target, options = {}) {
  const guided = isGnssGuidedMunition(munition);
  const baseCepM = gnssMunitionBaseCep(munition, isNum(options.baseCepM) ? options.baseCepM : (guided ? 6 : 35));
  let g = null;
  const jammers = options.gnssJammers ?? options.ewJammers ?? options.jammers ?? null;
  if (options.gnssJamming && typeof options.gnssJamming === "object") g = options.gnssJamming;
  else if (Array.isArray(jammers) && target !== null && target !== undefined) {
    try {
      const p = toMetricPoint(target);
      const pos = p.kind === "utm" ? { zone: p.zone, hemisphere: p.hemisphere, eastingM: p.e, northingM: p.n } : { x: p.e, y: p.n };
      const gnssFrame = resolveBattleFrame({ opts: options.gnssOptions ?? {}, state: options, sources: [target], required: false });
      const gnssOptions = options.gnssOptions ?? {};
      g = evaluateGnssJamming(pos, jammers, gnssFrame && !gnssOptions.frame && options.gnssOptions !== undefined
        ? { ...gnssOptions, frame: plainBattleFrame(gnssFrame) }
        : (gnssFrame && options.gnssOptions === undefined ? { frame: plainBattleFrame(gnssFrame) } : gnssOptions));
    } catch { g = null; }
  }
  const nognss = options.nognss === true || Boolean(g && g.nognss);
  const degradation = g && isNum(g.degradation) ? g.degradation : (nognss ? 1 : 0);
  let mult = 1;
  if (guided && nognss) {
    mult = g && isNum(g.cepMultiplier) && g.cepMultiplier > 1 ? g.cepMultiplier : 1 + 7 * Math.max(degradation, 0.5);
  }
  const cepM = baseCepM * mult;
  return {
    gnssGuided: guided,
    baseCepM: r1(baseCepM),
    cepM: r1(cepM),
    cepMultiplier: r3(mult),
    nognss: guided ? nognss : false,
    tag: guided && nognss ? "NOGNSS" : null,
    tags: guided && nognss ? ["NOGNSS"] : [],
    gnssDegradation: guided ? r3(degradation) : 0,
    guidanceMode: guided ? (nognss ? "inertial_fallback" : "gnss") : "unguided",
    affectingJammerIds: g?.affectingJammerIds ?? [],
  };
}

function missionGnssMunition(mission) {
  if (!mission) return null;
  if (mission.precisionMunition) return { ...(typeof mission.precisionMunition === "object" ? mission.precisionMunition : { munition: mission.precisionMunition }), gnssGuided: mission.gnssGuided ?? undefined };
  if (mission.gnssGuided === true || mission.gpsGuided === true) return mission;
  if (isGnssGuidedMunition({ guidance: mission.guidance })) return mission;
  return null;
}

function missionGnssOptions(mission, opts = {}) {
  opts = opts || {};
  return {
    nognss: opts.nognss ?? mission.nognss ?? undefined,
    gnssJamming: opts.gnssJamming ?? mission.gnssJamming ?? undefined,
    ewJammers: opts.gnssJammers ?? opts.ewJammers ?? opts.jammers ?? mission.ewJammers ?? undefined,
  };
}


// ------------------------------------------------------------------ Пристрелка по наблюдаемым разрывам

export const WALKING_GUNS = Object.freeze({ shrinkPerSalvo: 0.72, floorFraction: 0.35, minFloorM: 4, shiftThresholdM: 150 });

/** Физический минимум рассеивания орудия (м): доля табличного КВО, не ниже minFloorM. */
export function weaponCepFloorM(asset, baselineCepM = null) {
  const id = resolveAssetId(asset);
  const def = id ? FIRE_SUPPORT_ASSETS[id] : null;
  const base = isNum(baselineCepM) ? baselineCepM : def ? def.cepM : 30;
  return r1(Math.max(WALKING_GUNS.minFloorM, base * WALKING_GUNS.floorFraction));
}

function adjustmentPoint(p) {
  if (!p) return null;
  try {
    const g = toMetricPoint(p);
    return g ? { e: g.e ?? g.easting ?? g.eastingM, n: g.n ?? g.northing ?? g.northingM } : null;
  } catch { return null; }
}

/** Состояние серии пристрелки по наблюдаемым разрывам. */
export function createFireAdjustmentState(opts = {}) {
  const assetId = resolveAssetId(opts.asset ?? opts.assetId ?? opts.caliber) ?? (opts.assetId ?? "howitzer_122");
  const def = FIRE_SUPPORT_ASSETS[assetId];
  const baseline = isNum(opts.baselineCepM) ? opts.baselineCepM : def ? def.cepM : 35;
  const minCep = isNum(opts.minCepM) ? opts.minCepM : weaponCepFloorM(assetId, baseline);
  return {
    kind: "fire_adjustment",
    assetId,
    baselineCepM: r1(baseline),
    minCepM: r1(Math.min(minCep, baseline)),
    observedAdjustmentStreak: isNum(opts.observedAdjustmentStreak) ? opts.observedAdjustmentStreak : 0,
    effectiveCepM: r1(baseline),
    targetId: opts.targetId ?? null,
    aimPoint: opts.aimPoint ? clone(opts.aimPoint) : null,
    shiftThresholdM: isNum(opts.shiftThresholdM) ? opts.shiftThresholdM : WALKING_GUNS.shiftThresholdM,
    lastTurn: null,
    logEntries: [],
  };
}

export function adjustedCepForStreak(baselineCepM, streak, minCepM) {
  const s = Math.max(0, streak | 0);
  const raw = baselineCepM * Math.pow(WALKING_GUNS.shrinkPerSalvo, s);
  return r1(Math.max(minCepM, raw));
}

/**
 * Шаг серии пристрелки после очередного залпа.
 * salvo: { observerActive | hasObserver | observer, targetId?, aimPoint?, turn? }
 * Непрерывный корректируемый огонь по той же цели при активном наблюдателе наращивает серию и сужает КВО до физического минимума.
 * Потеря наблюдателя или перенос огня сбрасывают серию.
 */
export function stepFireAdjustment(state, salvo = {}) {
  const st = clone(state);
  if (!Array.isArray(st.logEntries)) st.logEntries = [];
  const observer = salvo.observerActive ?? salvo.hasObserver ?? salvo.observer ?? false;
  const turn = salvo.turn ?? null;
  const targetId = salvo.targetId !== undefined ? salvo.targetId : st.targetId;
  let shifted = false;
  if (st.targetId !== null && st.targetId !== undefined && salvo.targetId !== undefined && salvo.targetId !== null && salvo.targetId !== st.targetId) shifted = true;
  const aim = adjustmentPoint(salvo.aimPoint);
  const prevAim = adjustmentPoint(st.aimPoint);
  let shiftM = 0;
  if (aim && prevAim) {
    shiftM = Math.hypot(aim.e - prevAim.e, aim.n - prevAim.n);
    if (shiftM > st.shiftThresholdM) shifted = true;
  }
  const prevStreak = st.observedAdjustmentStreak ?? 0;
  if (!observer) {
    st.observedAdjustmentStreak = 0;
    st.effectiveCepM = st.baselineCepM;
    st.logEntries.push("Пристрелка по наблюдаемым разрывам: наблюдатель потерян" + (turn !== null ? " (ход " + turn + ")" : "")
      + " — серия корректировок сброшена с " + prevStreak + " до 0, КВО возвращено к исходному " + st.baselineCepM + " м.");
  } else if (shifted) {
    st.observedAdjustmentStreak = 0;
    st.effectiveCepM = st.baselineCepM;
    st.logEntries.push("Пристрелка по наблюдаемым разрывам: огонь перенесён на новую цель"
      + (salvo.targetId !== undefined && salvo.targetId !== null ? " " + salvo.targetId : "")
      + (shiftM ? " (смещение " + Math.round(shiftM) + " м)" : "")
      + " — серия корректировок сброшена с " + prevStreak + " до 0, КВО возвращено к исходному " + st.baselineCepM + " м.");
  } else {
    st.observedAdjustmentStreak = prevStreak + 1;
    st.effectiveCepM = adjustedCepForStreak(st.baselineCepM, st.observedAdjustmentStreak, st.minCepM);
    const floored = st.effectiveCepM <= st.minCepM + 1e-9;
    st.logEntries.push("Пристрелка по наблюдаемым разрывам: корректируемый залп № " + st.observedAdjustmentStreak
      + " по той же цели при активном наблюдателе — КВО сужено до " + st.effectiveCepM + " м"
      + (floored ? " (достигнут физический минимум орудия " + st.minCepM + " м)" : "") + ".");
  }
  if (salvo.targetId !== undefined) st.targetId = salvo.targetId;
  if (salvo.aimPoint) st.aimPoint = clone(salvo.aimPoint);
  st.lastTurn = turn;
  return st;
}

// ---------------------------------------------------------------------------
// Пропускная способность батареи и смена позиции по времени
// ---------------------------------------------------------------------------

export const FIRE_SUPPORT_PARAMS_DATA = FIRE_SUPPORT_PARAMS;

function assetThroughputParams(assetId) {
  const a = FIRE_SUPPORT_PARAMS.assets?.[assetId];
  return a || null;
}

function turnMinutesOf(state, opts = {}) {
  if (isNum(opts.turnDurationMin) && opts.turnDurationMin > 0) return opts.turnDurationMin;
  const game = opts.gameState ?? (state && state.kind !== "mgrs_fire_support" ? state : null);
  if (game && isNum(game.turnDurationMin) && game.turnDurationMin > 0) return game.turnDurationMin;
  const fs = state && state.kind === "mgrs_fire_support" ? state : state?.fireSupport;
  // Длительность хода игры, сохранённая при подаче заявки через API (legacy её не записывает).
  if (fs && isNum(fs.turnDurationMin) && fs.turnDurationMin > 0) return fs.turnDurationMin;
  if (fs && isNum(fs.turnMinutes) && fs.turnMinutes > 0 && fs.turnMinutes !== DEFAULT_TURN_MINUTES) return fs.turnMinutes;
  return FIRE_SUPPORT_PARAMS.turnDefaults?.turnDurationMin ?? 10;
}

function throughputBucket(battery, turn) {
  if (!battery.throughput || battery.throughput.turn !== turn) {
    battery.throughput = { turn, roundsUsed: 0, missions: 0 };
  }
  return battery.throughput;
}

/**
 * batteryThroughput(battery, opts) — сколько снарядов батарея может выпустить за ход.
 * opts: { state (состояние ОВгП или игры), turn, turnDurationMin, fireMode, params }.
 * availableMin = turnDurationMin − время реакции (только для первой заявки батареи в ходу) − время смены позиции в этом ходу.
 * roundsCapacity = floor(tubes × sustainedRateRpmPerTube × availableMin).
 * Возвращает { batteryId, tubes, turnDurationMin, availableMin, roundsCapacity, roundsUsedThisTurn,
 *   roundsRemainingThisTurn, status: "ready"|"busy"|"displacing", readyTurn, ammo }.
 */
export function batteryThroughput(battery, opts = {}) {
  if (!battery) return null;
  const state = opts.state ?? null;
  const params = opts.params ?? FIRE_SUPPORT_PARAMS;
  const ap = params.assets?.[battery.assetId] ?? assetThroughputParams(battery.assetId) ?? {};
  const turn = isNum(opts.turn) ? opts.turn : (state && isNum(state.turn) ? state.turn : 0);
  const turnDurationMin = isNum(opts.turnDurationMin) && opts.turnDurationMin > 0 ? opts.turnDurationMin : turnMinutesOf(state, opts);
  const tubes = isNum(battery.tubes) && battery.tubes > 0 ? Math.floor(battery.tubes) : (isNum(ap.tubes) ? ap.tubes : 1);
  const rate = isNum(ap.sustainedRateRpmPerTube) ? ap.sustainedRateRpmPerTube : 0;
  const fireMode = FIRE_MODES[opts.fireMode] ? opts.fireMode : "planned";
  const bucket = battery.throughput && battery.throughput.turn === turn ? battery.throughput : { turn, roundsUsed: 0, missions: 0 };
  const reactionMin = bucket.missions > 0 ? 0 : (isNum(ap.reactionMin?.[fireMode]) ? ap.reactionMin[fireMode] : 0);
  const dt = getBatteryDisplacementTimes(battery);
  const posture = getBatteryPostureState(battery, turn);
  let displacementLossMin = 0;
  let displacing = false;
  let readyTurn = turn;
  let postureReadyTurn = null;
  const dsp = battery.displacement;
  if (dsp && isNum(dsp.untilTurn) && turn < dsp.untilTurn) {
    displacing = true;
    readyTurn = dsp.untilTurn;
    displacementLossMin = turnDurationMin;
  } else if (dsp && dsp.untilTurn === turn && isNum(dsp.minutesInReadyTurn)) {
    displacementLossMin = dsp.minutesInReadyTurn;
  }
  if (posture === "stowing" || posture === "stowed" || posture === "deploying") {
    displacing = true;
    if (isNum(battery.postureUntilTurn) && turn < battery.postureUntilTurn) {
      postureReadyTurn = battery.postureUntilTurn;
      readyTurn = Math.max(readyTurn, battery.postureUntilTurn);
    }
    displacementLossMin = Math.max(displacementLossMin, turnDurationMin);
  } else if (battery.posture === "deploying" && battery.postureUntilTurn === turn && isNum(battery.postureMinutesInReadyTurn)) {
    displacementLossMin = Math.max(displacementLossMin, battery.postureMinutesInReadyTurn);
  }
  const availableMin = Math.max(0, turnDurationMin - reactionMin - displacementLossMin);
  const roundsCapacity = Math.floor(tubes * rate * availableMin);
  const used = Math.max(0, bucket.roundsUsed || 0);
  const remaining = Math.max(0, roundsCapacity - used);
  return {
    batteryId: battery.id,
    tubes,
    turnDurationMin,
    reactionMin,
    availableMin: r1(availableMin),
    roundsCapacity,
    roundsUsedThisTurn: used,
    roundsRemainingThisTurn: remaining,
    status: displacing ? "displacing" : (remaining <= 0 ? "busy" : "ready"),
    readyTurn,
    posture,
    postureReadyTurn,
    autoDisplace: Boolean(battery.autoDisplace),
    displaceMin: dt.displaceMin,
    marchMin: dt.marchMin,
    emplaceMin: dt.emplaceMin,
    ammo: { ...(battery.ammo || {}) },
  };
}


function committedRoundsOnTurn(state, batteryId, turn, excludeMissionId = null) {
  let n = 0;
  for (const m of state.missions || []) {
    if (!m || m.throughputEnforced !== true || m.batteryId !== batteryId) continue;
    if (excludeMissionId && m.id === excludeMissionId) continue;
    if (m.status === "completed" || m.status === "cancelled") continue;
    const left = Math.max(0, (m.salvos || 0) - (m.salvosFired || 0));
    for (let k = 0; k < left; k++) {
      if (m.firstSalvoTurn + (m.salvosFired || 0) + k === turn) n += m.roundsPerSalvo || 0;
    }
  }
  return n;
}

/**
 * planEnforcedFirstSalvo(state, battery, opts) — выбирает ход первого залпа с учётом пропускной способности
 * на ходу стрельбы и уже поставленных в очередь заявок с контролем пропускной способности.
 * opts: { fireMode, roundsPerSalvo, baseFirstSalvoTurn, turnDurationMin, excludeMissionId }
 * Возвращает { ok, postponeTurns, firstSalvoTurn, throughput, reason? }.
 */
export function planEnforcedFirstSalvo(state, battery, opts = {}) {
  const roundsPerSalvo = Math.max(1, Math.round(opts.roundsPerSalvo || 1));
  const base = opts.baseFirstSalvoTurn;
  const maxPostpone = isNum(FIRE_SUPPORT_PARAMS.throughput?.maxPostponeTurns) ? FIRE_SUPPORT_PARAMS.throughput.maxPostponeTurns : 3;
  let lastTp = null;
  for (let postpone = 0; postpone <= maxPostpone; postpone++) {
    const turn = base + postpone;
    const tp = batteryThroughput(battery, { state, turn, fireMode: opts.fireMode, turnDurationMin: opts.turnDurationMin });
    lastTp = tp;
    if (tp.status === "displacing") continue;
    if (tp.roundsCapacity < roundsPerSalvo) {
      return { ok: false, postponeTurns: postpone, firstSalvoTurn: turn, throughput: tp, reason: "пропускная способность батареи за ход " + tp.roundsCapacity + " сн. меньше залпа " + roundsPerSalvo + " сн." };
    }
    const committed = committedRoundsOnTurn(state, battery.id, turn, opts.excludeMissionId ?? null);
    const free = tp.roundsRemainingThisTurn - committed;
    if (free >= roundsPerSalvo) return { ok: true, postponeTurns: postpone, firstSalvoTurn: turn, throughput: tp };
    if (FIRE_SUPPORT_PARAMS.throughput?.whenExhausted === "reject" && postpone === 0) {
      return { ok: false, postponeTurns: 0, firstSalvoTurn: turn, throughput: tp, reason: "батарея " + battery.id + " исчерпала пропускную способность на ход стрельбы" };
    }
  }
  return { ok: false, postponeTurns: maxPostpone, firstSalvoTurn: base + maxPostpone, throughput: lastTp, reason: "батарея " + battery.id + " не может выполнить залп в пределах " + maxPostpone + " ходов переноса" };
}

function reserveBatteryThroughput(battery, turn, rounds, def) {
  const b = throughputBucket(battery, turn);
  b.roundsUsed += Math.max(0, rounds);
  b.missions += 1;
  void def;
}

/**
 * requestBatteryDisplacement(state, batteryId, newPosition, opts)
 * state — состояние ОВгП или состояние игры (state.fireSupport).
 * opts: { side, turn, turnDurationMin }.
 * Батарея снимается с позиции, перемещается и развёртывается; до readyTurn она не ведёт огонь.
 * Новая позиция занимается сразу (как в displaceBattery), риск контрбатарейного огня сбрасывается.
 */
export function requestBatteryDisplacement(state, batteryId, newPosition = null, opts = {}) {
  const fs = state && state.kind === "mgrs_fire_support" ? state : state?.fireSupport;
  if (!fs) return { ok: false, reason: "Состояние огневой поддержки не найдено." };
  const b = getBattery(fs, batteryId);
  if (!b) return { ok: false, reason: "Батарея не найдена: " + batteryId };
  if (opts.side && b.side !== opts.side) return { ok: false, reason: "Батарея " + batteryId + " принадлежит другой стороне." };
  const turn = isNum(opts.turn) ? opts.turn : fs.turn;
  const posture = getBatteryPostureState(b, turn);
  const ap = assetThroughputParams(b.assetId) ?? {};
  const dm = ap.displacementMin ?? {};
  // Если батарея уже свёрнута вручную, учитываем только марш и оставляем её свёрнутой до ручного разворачивания.
  const onlyMarch = posture === "stowed";
  const totalMin = onlyMarch
    ? (dm.march ?? 0)
    : ((dm.displace ?? 0) + (dm.march ?? 0) + (dm.emplace ?? 0));
  const turnMin = turnMinutesOf(fs, { ...opts, state: fs });
  const fullTurns = Math.floor(totalMin / turnMin);
  const rest = totalMin - fullTurns * turnMin;
  const untilTurn = turn + fullTurns + (rest > 0 ? 1 : 0);
  const from = b.position ? clone(b.position) : null;
  const res = displaceBattery(fs, batteryId, newPosition);
  if (!res.ok) return res;
  b.displacement = {
    startedTurn: turn,
    untilTurn: Math.max(untilTurn, turn + (totalMin > 0 ? 1 : 0)),
    minutesInReadyTurn: rest > 0 ? r1(rest) : 0,
    totalMin: r1(totalMin),
    from,
    target: b.position ? clone(b.position) : null,
    keepStowed: onlyMarch,
  };
  if (onlyMarch) b.posture = "stowed";
  log(fs, turn, "battery_displacement_started",
    "ОВгП: " + b.nameRu + " (" + b.id + ") меняет огневую позицию"
      + (onlyMarch ? " (марш " + r1(totalMin) + " мин, останется свёрнутой до разворачивания)." : ", готовность к огню — ход " + b.displacement.untilTurn + "."),
    { batteryId, onlyMarch });
  return { ok: true, batteryId, readyTurn: b.displacement.untilTurn, lostMinutes: r1(totalMin), posture: b.posture || "deployed", onlyMarch, battery: clone(b) };
}

/**
 * Времена сворачивания, марша и разворачивания батареи/взвода (из data/fire_support_params.json).
 */
export function getBatteryDisplacementTimes(batteryOrAssetId) {
  const assetId = typeof batteryOrAssetId === "string" ? batteryOrAssetId : batteryOrAssetId?.assetId;
  const ap = assetThroughputParams(assetId) ?? {};
  const dm = ap.displacementMin ?? {};
  const displaceMin = isNum(dm.displace) ? dm.displace : 0;
  const marchMin = isNum(dm.march) ? dm.march : 0;
  const emplaceMin = isNum(dm.emplace) ? dm.emplace : 0;
  return { displaceMin, marchMin, emplaceMin, totalMin: r1(displaceMin + marchMin + emplaceMin) };
}

/**
 * Фактическое походно-боевое состояние батареи на указанный ход:
 * "deployed" | "stowing" | "stowed" | "deploying".
 */
export function getBatteryPostureState(battery, turn = null) {
  if (!battery) return "deployed";
  const p = battery.posture || "deployed";
  const t = isNum(turn) ? turn : null;
  if (p === "stowing" && t !== null && isNum(battery.postureUntilTurn) && t >= battery.postureUntilTurn) return "stowed";
  if (p === "deploying" && t !== null && isNum(battery.postureUntilTurn) && t >= battery.postureUntilTurn) return "deployed";
  if (p === "stowed" || p === "stowing" || p === "deploying") return p;
  return "deployed";
}

function schedulePostureTransition(b, targetState, durationMin, turn, turnMin) {
  const fullTurns = Math.floor(durationMin / turnMin);
  const rest = durationMin - fullTurns * turnMin;
  const untilTurn = durationMin <= 0 ? turn : turn + fullTurns + (rest > 0 ? 1 : 0);
  b.postureStartedTurn = turn;
  b.postureRemainingMin = r1(durationMin);
  b.postureMinutesInReadyTurn = rest > 0 ? r1(rest) : 0;
  if (durationMin <= 0 || untilTurn <= turn) {
    b.posture = targetState;
    b.postureUntilTurn = null;
    return { posture: targetState, readyTurn: turn, durationMin: r1(durationMin) };
  }
  const activeState = targetState === "stowed" ? "stowing" : "deploying";
  b.posture = activeState;
  b.postureUntilTurn = untilTurn;
  return { posture: activeState, readyTurn: untilTurn, durationMin: r1(durationMin) };
}

/**
 * Свернуть батарею/взвод для ручной смены позиции.
 */
export function stowBattery(state, batteryId, opts = {}) {
  const fs = state && state.kind === "mgrs_fire_support" ? state : state?.fireSupport;
  if (!fs) return { ok: false, reason: "Состояние огневой поддержки не найдено." };
  const b = getBattery(fs, batteryId);
  if (!b) return { ok: false, reason: "Батарея не найдена: " + batteryId };
  if (opts.side && b.side !== opts.side) return { ok: false, reason: "Батарея " + batteryId + " принадлежит другой стороне." };
  const turn = isNum(opts.turn) ? opts.turn : fs.turn;
  const cur = getBatteryPostureState(b, turn);
  if (cur === "stowed" || cur === "stowing") {
    return { ok: true, already: true, batteryId, posture: cur, readyTurn: b.postureUntilTurn ?? turn, battery: clone(b) };
  }
  const dt = getBatteryDisplacementTimes(b);
  const turnMin = turnMinutesOf(fs, { ...opts, state: fs });
  const tr = schedulePostureTransition(b, "stowed", dt.displaceMin, turn, turnMin);
  log(fs, turn, "battery_stow_started",
    "ОВгП: " + b.nameRu + " (" + b.id + ") сворачивается (" + tr.durationMin + " мин, готовность к маршу — ход " + tr.readyTurn + ").",
    { batteryId, durationMin: tr.durationMin, readyTurn: tr.readyTurn });
  return { ok: true, batteryId, ...tr, displaceMin: dt.displaceMin, emplaceMin: dt.emplaceMin, battery: clone(b) };
}

/**
 * Развернуть батарею/взвод на позиции для ведения огня.
 */
export function deployBattery(state, batteryId, opts = {}) {
  const fs = state && state.kind === "mgrs_fire_support" ? state : state?.fireSupport;
  if (!fs) return { ok: false, reason: "Состояние огневой поддержки не найдено." };
  const b = getBattery(fs, batteryId);
  if (!b) return { ok: false, reason: "Батарея не найдена: " + batteryId };
  if (opts.side && b.side !== opts.side) return { ok: false, reason: "Батарея " + batteryId + " принадлежит другой стороне." };
  const turn = isNum(opts.turn) ? opts.turn : fs.turn;
  const cur = getBatteryPostureState(b, turn);
  if (cur === "deployed" || cur === "deploying") {
    return { ok: true, already: true, batteryId, posture: cur, readyTurn: b.postureUntilTurn ?? turn, battery: clone(b) };
  }
  const dt = getBatteryDisplacementTimes(b);
  const turnMin = turnMinutesOf(fs, { ...opts, state: fs });
  const tr = schedulePostureTransition(b, "deployed", dt.emplaceMin, turn, turnMin);
  log(fs, turn, "battery_deploy_started",
    "ОВгП: " + b.nameRu + " (" + b.id + ") разворачивается (" + tr.durationMin + " мин, готовность к огню — ход " + tr.readyTurn + ").",
    { batteryId, durationMin: tr.durationMin, readyTurn: tr.readyTurn });
  return { ok: true, batteryId, ...tr, displaceMin: dt.displaceMin, emplaceMin: dt.emplaceMin, battery: clone(b) };
}

/**
 * Включить или выключить автоматическую смену позиции батареи при критическом риске КБР.
 */
export function setBatteryAutoDisplace(state, batteryId, enabled, opts = {}) {
  const fs = state && state.kind === "mgrs_fire_support" ? state : state?.fireSupport;
  if (!fs) return { ok: false, reason: "Состояние огневой поддержки не найдено." };
  const b = getBattery(fs, batteryId);
  if (!b) return { ok: false, reason: "Батарея не найдена: " + batteryId };
  if (opts.side && b.side !== opts.side) return { ok: false, reason: "Батарея " + batteryId + " принадлежит другой стороне." };
  const turn = isNum(opts.turn) ? opts.turn : fs.turn;
  const on = Boolean(enabled);
  const dt = getBatteryDisplacementTimes(b);
  b.autoDisplace = on;
  log(fs, turn, "battery_auto_displace_changed",
    "ОВгП: автосмена позиции для " + b.nameRu + " (" + b.id + ") " + (on ? "включена" : "выключена")
      + " (сворачивание " + dt.displaceMin + " мин, разворачивание " + dt.emplaceMin + " мин).",
    { batteryId, autoDisplace: on, displaceMin: dt.displaceMin, emplaceMin: dt.emplaceMin });
  return { ok: true, batteryId, autoDisplace: on, ...dt, battery: clone(b) };
}

export { describePosition };
