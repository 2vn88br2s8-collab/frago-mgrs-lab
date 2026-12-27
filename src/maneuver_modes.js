// Режимы манёвра, построение маршрута, пошаговое движение по маршруту и мировые позиции бойцов.
// Непрерывные метрические координаты UTM / WGS-84 / MGRS (1 м), без гексовой сетки, без DOM, детерминированно.
// Поверх src/mgrs.js (координаты), src/mgrs_pathfinding.js (обход препятствий) и src/theater_soil_map.js (грунты).

import { readFileSync } from "node:fs";
import {
  toUtm, utmToLatLon, latLonToUtm, describePosition, latitudeBand,
} from "./mgrs.js";
import { findPath } from "./mgrs_pathfinding.js";
import { getSoilAtLatLon } from "./theater_soil_map.js";

const PROFILES = JSON.parse(readFileSync(new URL("../data/physical_profiles.json", import.meta.url), "utf8"));

const DEG = Math.PI / 180;
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const round = (v, digits = 3) => { const k = 10 ** digits; return Math.round(v * k) / k; };

// ------------------------------------------------------------------ режимы манёвра

/**
 * speedFactor — множитель скорости относительно базовой скорости маршрутизатора;
 * fuelFactor / fatigueFactor — множители расхода топлива / прироста усталости;
 * detectabilityFactor — относительная заметность (шум, пыль, темп, открытость);
 * preferCover — предпочтение коридоров с укрытием при построении маршрута;
 * defaultFormation — боевой порядок по умолчанию для мировых позиций бойцов.
 */
export const MANEUVER_MODES = Object.freeze({
  fast: Object.freeze({
    id: "fast", labelRu: "Быстро", labelEn: "Fast",
    speedFactor: 1.25, fuelFactor: 1.35, fatigueFactor: 1.45, detectabilityFactor: 1.35,
    preferCover: false, defaultFormation: "march",
    descriptionRu: "Максимальный темп по кратчайшему пути, повышенный расход топлива и усталости, высокая заметность.",
  }),
  stealth: Object.freeze({
    id: "stealth", labelRu: "Скрытно", labelEn: "Stealth",
    speedFactor: 0.55, fuelFactor: 0.85, fatigueFactor: 1.15, detectabilityFactor: 0.40,
    preferCover: true, defaultFormation: "stealth",
    descriptionRu: "Медленное осторожное движение по укрытиям, минимальная заметность.",
  }),
  contact: Object.freeze({
    id: "contact", labelRu: "К контакту", labelEn: "Movement to contact",
    speedFactor: 0.78, fuelFactor: 1.05, fatigueFactor: 1.10, detectabilityFactor: 0.72,
    preferCover: true, defaultFormation: "advance",
    descriptionRu: "Осторожное сближение перекатами с использованием укрытий.",
  }),
  assault: Object.freeze({
    id: "assault", labelRu: "Штурм", labelEn: "Assault",
    speedFactor: 0.95, fuelFactor: 1.40, fatigueFactor: 1.65, detectabilityFactor: 1.45,
    preferCover: false, defaultFormation: "offense",
    descriptionRu: "Решительный бросок к объекту, высокий расход сил и топлива, высокая заметность.",
  }),
  withdraw: Object.freeze({
    id: "withdraw", labelRu: "Отход", labelEn: "Withdraw",
    speedFactor: 0.90, fuelFactor: 1.25, fatigueFactor: 1.35, detectabilityFactor: 0.80,
    preferCover: true, defaultFormation: "withdraw",
    descriptionRu: "Управляемый выход из боя с отходом по укрытым коридорам.",
  }),
});

export const MANEUVER_MODE_LIST = Object.freeze(["fast", "stealth", "contact", "assault", "withdraw"]);

const MODE_ALIASES = Object.freeze({
  fast: "fast", быстро: "fast", quick: "fast", rush: "fast",
  stealth: "stealth", скрытно: "stealth", скрытный: "stealth", covert: "stealth",
  contact: "contact", "к контакту": "contact", "движение к соприкосновению": "contact", movement_to_contact: "contact",
  assault: "assault", штурм: "assault", attack: "assault",
  withdraw: "withdraw", отход: "withdraw", retreat: "withdraw", fallback: "withdraw",
});

/** Режим по id, русской/английской подписи или объекту режима; неизвестный — ошибка. */
export function getManeuverMode(mode = "contact") {
  if (mode && typeof mode === "object" && typeof mode.id === "string" && MANEUVER_MODES[mode.id]) return MANEUVER_MODES[mode.id];
  const key = String(mode ?? "contact").trim().toLowerCase();
  const id = MODE_ALIASES[key];
  if (!id) throw new RangeError("Unknown maneuver mode: " + mode);
  return MANEUVER_MODES[id];
}

// ------------------------------------------------------------------ позиции

/** Позиция в любом формате (строка MGRS, {mgrs}, {lat, lon}, UTM {eastingM|easting, northingM|northing, zone}) -> UTM. */
export function normalizePositionUtm(pos) {
  if (pos && typeof pos === "object") {
    if (!pos.utm && !pos.pose && typeof pos.easting === "number" && typeof pos.northing === "number"
        && pos.zone !== undefined && typeof pos.eastingM !== "number") {
      pos = { zone: pos.zone, hemisphere: pos.hemisphere ?? "N", eastingM: pos.easting, northingM: pos.northing };
    }
    if (!pos.utm && !pos.pose && typeof pos.mgrs !== "string" && typeof pos.lat !== "number"
        && typeof pos.eastingM !== "number" && pos.position) {
      return normalizePositionUtm(pos.position);
    }
  }
  return toUtm(pos);
}

/** UTM -> { lat, lon, utm: { easting, northing, eastingM, northingM, zone, hemisphere, band }, mgrs } (MGRS 1 м). */
export function worldPoint(zone, hemisphere, eastingM, northingM) {
  const hemi = hemisphere ?? "N";
  const ll = utmToLatLon(zone, hemi, eastingM, northingM);
  const band = latitudeBand(ll.lat);
  const d = describePosition({ zone, hemisphere: hemi, eastingM, northingM });
  return {
    lat: ll.lat,
    lon: ll.lon,
    utm: { easting: eastingM, northing: northingM, eastingM, northingM, zone, hemisphere: hemi, band },
    mgrs: d.mgrs,
  };
}

function pointFromAny(pos) {
  const u = normalizePositionUtm(pos);
  return worldPoint(u.zone, u.hemisphere ?? "N", u.eastingM, u.northingM);
}

/** Приводит позицию к сетке UTM заданной зоны (на стыке зон). */
function toZoneGrid(u, zone, hemisphere) {
  const h = u.hemisphere ?? "N";
  if (u.zone === zone && h === hemisphere) return { e: u.eastingM, n: u.northingM };
  const ll = utmToLatLon(u.zone, h, u.eastingM, u.northingM);
  const re = latLonToUtm(ll.lat, ll.lon, { zone });
  let n = re.northingM;
  if (hemisphere === "S" && re.hemisphere === "N") n += 10000000;
  if (hemisphere === "N" && re.hemisphere === "S") n -= 10000000;
  return { e: re.eastingM, n };
}

function unitAnchorPos(unit) {
  if (!unit) throw new TypeError("unit required");
  if (unit.position !== undefined && unit.position !== null) return unit.position;
  if (typeof unit.lat === "number" && typeof unit.lon === "number") return { lat: unit.lat, lon: unit.lon };
  if (typeof unit.mgrs === "string") return unit.mgrs;
  if (unit.pos) return unit.pos;
  throw new TypeError("unit.position required");
}

// ------------------------------------------------------------------ профиль и грунт

const PROFILE_ALIASES = Object.freeze({
  infantry: "soldier", пехота: "soldier", foot: "soldier", dismounted: "soldier", soldier: "soldier",
  bmp: "bmp2", "bmp-2": "bmp2", bmp2: "bmp2", бмп: "bmp2",
  btr: "btr80", "btr-80": "btr80", btr80: "btr80", бтр: "btr80",
  tank: "t72b", t72: "t72b", "t-72": "t72b", t72b: "t72b", танк: "t72b",
  truck: "ural_4320", ural: "ural_4320", ural_4320: "ural_4320",
});

export function resolveProfileId(unit = {}, env = {}) {
  const raw = env.profileId ?? unit.vehicleProfileId ?? unit.profileId ?? unit.vehicleId
    ?? unit.vehicle?.profileId ?? unit.vehicleType ?? unit.vehicleClass ?? null;
  if (raw && PROFILES.profiles[raw]) return raw;
  if (raw && PROFILE_ALIASES[String(raw).toLowerCase()]) return PROFILE_ALIASES[String(raw).toLowerCase()];
  if (unit.type && PROFILE_ALIASES[String(unit.type).toLowerCase()]) return PROFILE_ALIASES[String(unit.type).toLowerCase()];
  if (unit.kind === "vehicle" && unit.vehicleProfileId && PROFILES.profiles[unit.vehicleProfileId]) return unit.vehicleProfileId;
  return "soldier";
}

function moverClass(profileId) {
  const p = PROFILES.profiles[profileId];
  if (!p || p.kind !== "vehicle") return "infantry";
  const gear = p.kinematics?.driveType ?? p.driveType ?? p.kinematics?.runningGear ?? "tracked";
  return gear === "wheeled" ? "wheeled" : "tracked";
}

const SEASON_ALIASES = Object.freeze({
  dry: "dry", сухо: "dry", summer: "dry",
  wet: "wet_rasputitsa", wet_rasputitsa: "wet_rasputitsa", rasputitsa: "wet_rasputitsa", распутица: "wet_rasputitsa", mud: "wet_rasputitsa",
  frozen: "frozen", winter: "frozen", мёрзлый: "frozen",
});

function normalizeSeason(s) {
  if (s === undefined || s === null) return "dry";
  return SEASON_ALIASES[String(s).toLowerCase()] ?? "dry";
}

// --- состояние грунта по погоде (коэффициенты проходимости wargamer-lab: data/rules.json movement.cells,
// docs/movement_norms.md раздел 7; состояния dry / wet / frozen / mud, frozen считается как dry) ---
export const GROUND_STATES = Object.freeze(["dry", "wet", "frozen", "mud"]);

export const GROUND_STATE_MULTIPLIERS = Object.freeze({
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

/** Поправка расхода по состоянию грунта: во сколько раз растёт расход топлива/усталости относительно сухого. */
export const GROUND_STATE_EFFORT = Object.freeze({
  infantry: Object.freeze({ dry: 1, wet: 1.05, frozen: 1.05, mud: 1.2 }),
  tracked: Object.freeze({ dry: 1, wet: 1.15, frozen: 1.05, mud: 1.35 }),
  wheeled: Object.freeze({ dry: 1, wet: 1.25, frozen: 1.05, mud: 1.6 }),
});

/** Температурные поправки скорости пехоты (wargamer-lab rules.weatherEffects.temperatureFatigue). */
const TEMPERATURE_RULES = Object.freeze([
  { belowC: -25, speedMultiplier: 0.8 },
  { belowC: -15, speedMultiplier: 0.9 },
  { aboveC: 30, speedMultiplier: 0.9 },
]);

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

/**
 * Состояние грунта: env.ground / env.groundState / env.rasputitsa / env.weather (строка или объект
 * { ground: { state } | "mud", condition, precipitation: { kind }, temperatureC }) / env.season.
 * Без указаний — dry.
 */
export function resolveGroundState(env = {}) {
  const direct = groundFromToken(env.ground) ?? groundFromToken(env.groundState);
  if (direct) return { state: direct, source: "ground" };
  if (env.rasputitsa === true || groundFromToken(env.rasputitsa) === "mud") return { state: "mud", source: "rasputitsa" };
  const w = env.weather;
  if (w !== undefined && w !== null) {
    const g = groundFromToken(w);
    if (g) return { state: g, source: "weather" };
    if (typeof w === "object") {
      const gw = groundFromToken(w.ground) ?? groundFromToken(w.groundState);
      if (gw) return { state: gw, source: "weather.ground" };
      if (w.rasputitsa === true) return { state: "mud", source: "weather.rasputitsa" };
      const pk = w.precipitation && typeof w.precipitation === "object" ? w.precipitation.kind : w.precipitation;
      const gp = groundFromToken(pk);
      if (gp && gp !== "dry") return { state: gp, source: "weather.precipitation" };
      const gc = groundFromToken(w.condition);
      if (gc) return { state: gc, source: "weather.condition" };
      const t = typeof w.temperatureC === "number" ? w.temperatureC : null;
      if (t !== null && t <= -5 && (gp === "dry" || gp === null)) return { state: "frozen", source: "weather.temperatureC" };
    }
  }
  if (env.rasputitsa === false) return { state: "dry", source: "rasputitsa" };
  const season = env.season ?? env.soilSeason;
  if (season !== undefined && season !== null) {
    const ss = normalizeSeason(season);
    return { state: ss === "wet_rasputitsa" ? "mud" : ss, source: "season" };
  }
  return { state: "dry", source: "default" };
}

function temperatureOf(env) {
  if (typeof env.temperatureC === "number") return env.temperatureC;
  const w = env.weather;
  if (w && typeof w === "object") {
    if (typeof w.temperatureC === "number") return w.temperatureC;
    if (w.conditions && typeof w.conditions.temperatureC === "number") return w.conditions.temperatureC;
  }
  return null;
}

function temperatureSpeedFactor(tempC, cls) {
  if (cls !== "infantry" || tempC === null) return 1;
  for (const r of TEMPERATURE_RULES) {
    if (r.belowC !== undefined && tempC < r.belowC) return r.speedMultiplier;
    if (r.aboveC !== undefined && tempC > r.aboveC) return r.speedMultiplier;
  }
  return 1;
}

const MOBILITY_ALIASES = Object.freeze({
  foot: "infantry", infantry: "infantry", dismounted: "infantry", пехота: "infantry", soldier: "infantry",
  tracked: "tracked", гусеничная: "tracked", гусеничный: "tracked",
  wheeled: "wheeled", колёсная: "wheeled", колесная: "wheeled", колёсный: "wheeled",
});

/** Класс подвижности: env.mobilityClass / unit.mobilityClass / unit.chassis / unit.mobility, иначе по профилю. */
export function resolveMobilityClass(unit = {}, env = {}, profileId = "soldier") {
  for (const raw of [env.mobilityClass, unit.mobilityClass, unit.chassis]) {
    if (raw && MOBILITY_ALIASES[String(raw).toLowerCase()]) return MOBILITY_ALIASES[String(raw).toLowerCase()];
  }
  const base = moverClass(profileId);
  if (unit.mobility && String(unit.mobility).toLowerCase() === "foot") return "infantry";
  return base;
}

function roadClassOf(env) {
  const r = env.roadClass ?? env.roadSurface ?? (env.onRoad === true ? "dirt" : null);
  if (!r) return null;
  const k = String(r).toLowerCase();
  if (["paved", "asphalt", "road", "bridge"].includes(k)) return "paved";
  if (["firm", "gravel", "compacted"].includes(k)) return "firm";
  if (["dirt", "unpaved", "track", "ground"].includes(k)) return "dirt";
  return null;
}

/** Покрытие для маршрутизатора по коэффициенту проходимости грунта. */
function surfaceForSoilFactor(f, cls) {
  if (f >= 0.85) return "dirt";
  if (f >= 0.7) return "grass";
  if (f >= 0.5) return cls === "wheeled" ? "sand" : "grass";
  if (f >= 0.35) return "sand";
  return "mud";
}

/**
 * Грунт вдоль маршрута: выборки в точках (lat, lon).
 * env.soilAt(lat, lon) может вернуть число (готовый коэффициент) или объект грунта getSoilAtLatLon.
 * env.season: dry | wet_rasputitsa | frozen.
 */
export function sampleSoil(samples, profileId, env = {}, unit = {}) {
  const cls = resolveMobilityClass(unit, env, profileId);
  const ground = resolveGroundState(env);
  const explicitSeason = env.season ?? env.soilSeason;
  const season = explicitSeason !== undefined && explicitSeason !== null
    ? normalizeSeason(explicitSeason)
    : (ground.state === "mud" ? "wet_rasputitsa" : ground.state === "frozen" ? "frozen" : "dry");
  const factors = [];
  const classes = [];
  for (const s of samples) {
    let v = typeof env.soilAt === "function" ? env.soilAt(s.lat, s.lon) : null;
    if (typeof v === "number" && Number.isFinite(v)) { factors.push(v); continue; }
    if (!v || typeof v !== "object" || !v.trafficability) v = getSoilAtLatLon(s.lat, s.lon);
    const t = v.trafficability?.[season]?.[cls];
    factors.push(typeof t === "number" ? t : 1);
    if (v.soilClass) classes.push(v.soilClass);
  }
  const mean = factors.length ? factors.reduce((a, b) => a + b, 0) / factors.length : 1;
  const soilTrafficability = clamp(mean, 0.1, 1);
  const group = cls === "infantry" ? "infantry" : "vehicle";
  const roadClass = roadClassOf(env);
  const groundMultiplier = roadClass
    ? GROUND_STATE_MULTIPLIERS.road[group][roadClass][ground.state]
    : GROUND_STATE_MULTIPLIERS.offroad[group][ground.state];
  const temperatureC = temperatureOf(env);
  const tempFactor = temperatureSpeedFactor(temperatureC, cls);
  const soilFactor = clamp(soilTrafficability * groundMultiplier * tempFactor, 0.05, 1);
  const groundEffort = GROUND_STATE_EFFORT[cls]?.[ground.state] ?? 1;
  const counts = {};
  for (const c of classes) counts[c] = (counts[c] ?? 0) + 1;
  const dominant = Object.keys(counts).sort((a, b) => counts[b] - counts[a] || (a < b ? -1 : 1))[0] ?? null;
  return {
    soilFactor, soilTrafficability, groundMultiplier, temperatureFactor: tempFactor, temperatureC,
    groundEffort, groundState: ground.state, groundSource: ground.source, roadClass,
    moverClass: cls, season, soilClass: dominant, samples: factors.length,
  };
}

// ------------------------------------------------------------------ ETA

/** Человекочитаемая оценка времени по-русски. */
export function formatEtaLabel(minutes, ok = true) {
  if (!ok || !Number.isFinite(minutes)) return "нет пути";
  if (minutes <= 0) return "0 мин";
  if (minutes < 1) return "< 1 мин";
  const total = Math.round(minutes);
  if (total < 1) return "< 1 мин";
  if (total < 60) return total + " мин";
  const h = Math.floor(total / 60);
  const m = total % 60;
  return m ? h + " ч " + m + " мин" : h + " ч";
}

// ------------------------------------------------------------------ планирование маршрута

function crossingsFromEnv(env) {
  const out = [...(env.crossings ?? [])];
  for (const b of env.bridges ?? []) out.push({ type: "bridge", ...b });
  for (const f of env.fords ?? []) out.push({ ...f, type: "ford" });
  return out;
}

function polylineLength(pts) {
  let L = 0;
  for (let i = 0; i + 1 < pts.length; i++) L += Math.hypot(pts[i + 1].e - pts[i].e, pts[i + 1].n - pts[i].n);
  return L;
}

/**
 * Маршрут манёвра отряда к цели.
 * @returns {{ ok, found, points, distanceM, etaSec, etaMinutes, etaLabel, fuelLiters, fatigueDelta, mode, modeConfig, soilFactor, ... }}
 */
export function planManeuverRoute(unit, targetPos, mode = "contact", env = {}) {
  const cfg = getManeuverMode(mode);
  const profileId = resolveProfileId(unit, env);
  const cls = resolveMobilityClass(unit, env, profileId);
  const startPos = unitAnchorPos(unit);
  const startU = normalizePositionUtm(startPos);
  const goalU = normalizePositionUtm(targetPos);
  const zone = startU.zone;
  const hemi = startU.hemisphere ?? "N";
  const goalG = toZoneGrid(goalU, zone, hemi);

  // грунт: старт, середина, цель (предварительно), затем уточнение по точкам маршрута
  const startLL = utmToLatLon(zone, hemi, startU.eastingM, startU.northingM);
  const goalLL = utmToLatLon(zone, hemi, goalG.e, goalG.n);
  const midLL = utmToLatLon(zone, hemi, (startU.eastingM + goalG.e) / 2, (startU.northingM + goalG.n) / 2);
  let soil = sampleSoil([startLL, midLL, goalLL], profileId, env, unit);

  const preferCover = typeof env.preferCover === "boolean" ? env.preferCover : cfg.preferCover;
  const explicitSurface = env.surface ?? null;
  const surface = explicitSurface ?? surfaceForSoilFactor(soil.soilFactor, cls);

  const req = {
    start: { zone, hemisphere: hemi, eastingM: startU.eastingM, northingM: startU.northingM },
    goal: { zone, hemisphere: hemi, eastingM: goalG.e, northingM: goalG.n },
    profileId,
    surface,
    preferCover,
    buildings: env.buildings ?? [],
    fences: env.fences ?? [],
    rivers: env.rivers ?? [],
    crossings: crossingsFromEnv(env),
    railways: env.railways ?? [],
    levelCrossings: env.levelCrossings ?? [],
    coverAreas: env.coverAreas ?? env.coverZones ?? [],
    coverLines: env.coverLines ?? [],
  };
  if (typeof env.elevationAt === "function") req.elevationAt = env.elevationAt;
  if (env.bounds) req.bounds = env.bounds;
  if (env.cellM) req.cellM = env.cellM;
  if (env.gait) req.gait = env.gait;
  if (typeof env.speedMps === "number") req.speedMps = env.speedMps;
  const loadKg = env.loadKg ?? unit.loadKg;
  if (typeof loadKg === "number") req.loadKg = loadKg;
  const payloadKg = env.payloadKg ?? unit.payloadKg;
  const loadRatio = env.loadRatio ?? unit.loadRatio;
  if (typeof payloadKg === "number") req.payloadKg = payloadKg;
  else if (typeof loadRatio === "number") req.loadRatio = loadRatio;

  const path = findPath(req);

  const base = {
    mode: cfg.id,
    modeLabelRu: cfg.labelRu,
    modeConfig: cfg,
    profileId,
    moverClass: cls,
    preferCover,
    surface,
    detectabilityFactor: cfg.detectabilityFactor,
    speedFactor: cfg.speedFactor,
    formation: env.formation ?? cfg.defaultFormation,
    side: unit.side ?? null,
  };

  if (!path.found) {
    return {
      ...base,
      ok: false, found: false, reason: path.reason ?? "no path",
      points: [], distanceM: 0, etaSec: 0, etaMinutes: 0, etaLabel: formatEtaLabel(0, false),
      fuelLiters: 0, fatigueDelta: 0, elevationGainM: 0, coverFraction: 0,
      usedCrossings: [], crossedObstacles: [],
      soilFactor: round(soil.soilFactor, 4), soilClass: soil.soilClass, season: soil.season,
      groundState: soil.groundState, groundMultiplier: soil.groundMultiplier,
      baseEtaSec: 0, baseFuelLiters: 0, baseFatigueDelta: 0,
    };
  }

  const grid = path.waypoints.map((w) => ({ e: w.eastingM ?? w.easting, n: w.northingM ?? w.northing }));
  // уточнение грунта по фактическим точкам маршрута и серединам сегментов
  const samples = [];
  for (let i = 0; i < grid.length; i++) {
    samples.push(utmToLatLon(zone, hemi, grid[i].e, grid[i].n));
    if (i + 1 < grid.length) samples.push(utmToLatLon(zone, hemi, (grid[i].e + grid[i + 1].e) / 2, (grid[i].n + grid[i + 1].n) / 2));
  }
  soil = sampleSoil(samples, profileId, env, unit);

  const distanceM = polylineLength(grid);
  const soilSpeed = soil.soilFactor;
  // если покрытие уже выведено из грунта, маршрутизатор учёл его лишь частично — коэффициент грунта
  // применяется к скорости явно; при явном env.surface грунт тоже учитывается через soilFactor
  const effSpeedFactor = cfg.speedFactor * soilSpeed;
  const baseEtaSec = path.etaSec ?? path.totalTimeS ?? 0;
  const etaSec = effSpeedFactor > 0 ? baseEtaSec / effSpeedFactor : Infinity;
  const etaMinutes = etaSec / 60;
  const soilCost = (1 / Math.max(soilSpeed, 0.1)) * (soil.groundEffort ?? 1);
  const fuelLiters = cls === "infantry" ? 0 : (path.fuelLiters ?? 0) * cfg.fuelFactor * soilCost;
  const fatigueDelta = cls === "infantry" ? (path.fatigueDelta ?? 0) * cfg.fatigueFactor * soilCost : (path.fatigueDelta ?? 0);

  const points = grid.map((g) => worldPoint(zone, hemi, g.e, g.n));

  return {
    ...base,
    ok: true, found: true,
    points,
    distanceM,
    etaSec,
    etaMinutes,
    etaLabel: formatEtaLabel(etaMinutes, true),
    fuelLiters,
    fatigueDelta,
    soilFactor: round(soil.soilFactor, 4),
    soilClass: soil.soilClass,
    season: soil.season,
    soilTrafficability: round(soil.soilTrafficability, 4),
    groundState: soil.groundState,
    groundSource: soil.groundSource,
    groundMultiplier: soil.groundMultiplier,
    groundEffort: soil.groundEffort,
    temperatureFactor: soil.temperatureFactor,
    roadClass: soil.roadClass,
    effectiveSpeedMps: etaSec > 0 ? distanceM / etaSec : 0,
    baseSpeedMps: path.speedMps ?? null,
    baseEtaSec,
    baseFuelLiters: path.fuelLiters ?? 0,
    baseFatigueDelta: path.fatigueDelta ?? 0,
    elevationGainM: path.elevationGainM ?? 0,
    coverFraction: path.coverFraction ?? 0,
    exposedDistanceM: path.exposedDistanceM ?? 0,
    usedCrossings: path.usedCrossings ?? [],
    crossedObstacles: path.crossedObstacles ?? [],
    crossedFences: path.crossedFences ?? [],
    bypassedObstacles: path.bypassedObstacles ?? [],
    ...(path.payloadKg !== undefined ? { payloadKg: path.payloadKg, loadRatio: path.loadRatio, totalMassKg: path.totalMassKg } : {}),
  };
}

// ------------------------------------------------------------------ пошаговое движение

function routePointsOf(route) {
  const pts = route?.points ?? route?.waypoints ?? [];
  return Array.isArray(pts) ? pts : [];
}

function gridOfRoute(route) {
  const pts = routePointsOf(route);
  if (!pts.length) return { zone: null, hemi: "N", grid: [] };
  const first = normalizePositionUtm(pts[0]);
  const zone = first.zone;
  const hemi = first.hemisphere ?? "N";
  const grid = pts.map((p) => toZoneGrid(normalizePositionUtm(p), zone, hemi));
  return { zone, hemi, grid };
}

function bearingOf(a, b) {
  const dE = b.e - a.e; const dN = b.n - a.n;
  if (Math.hypot(dE, dN) < 1e-9) return null;
  return ((Math.atan2(dE, dN) / DEG) + 360) % 360;
}

function deductFuel(unit, liters) {
  if (!(liters > 0)) return;
  if (typeof unit.fuelLiters === "number") unit.fuelLiters = Math.max(0, unit.fuelLiters - liters);
  if (typeof unit.fuel === "number") unit.fuel = Math.max(0, unit.fuel - liters);
  if (unit.vehicle && typeof unit.vehicle === "object" && typeof unit.vehicle.fuelLiters === "number") {
    unit.vehicle.fuelLiters = Math.max(0, unit.vehicle.fuelLiters - liters);
  }
}

function addFatigue(unit, delta) {
  if (!(delta > 0)) return;
  if (typeof unit.fatigue === "number") unit.fatigue = clamp(unit.fatigue + delta, 0, 100);
  if (unit.statuses && typeof unit.statuses.fatigue === "number") unit.statuses.fatigue = clamp(unit.statuses.fatigue + delta, 0, 100);
}

/**
 * Продвигает отряд вдоль маршрута за dtMinutes.
 * Скорость — эффективная скорость маршрута (distanceM / etaSec), поэтому режим и грунт уже учтены.
 */
export function stepUnitAlongRoute(unit, route, dtMinutes, env = {}) {
  const { zone, hemi, grid } = gridOfRoute(route);
  const ok = route && route.ok !== false && route.found !== false && grid.length > 0;
  const total = ok ? polylineLength(grid) : 0;
  const routeDistance = ok && typeof route.distanceM === "number" && route.distanceM > 0 ? route.distanceM : total;

  if (!ok || grid.length === 0) {
    const pos = pointFromAny(unitAnchorPos(unit));
    return {
      arrived: false, movedDistanceM: 0, position: pos, bearingDeg: unit.bearingDeg ?? null,
      fuelUsedLiters: 0, fatigueAdded: 0, remainingPoints: [], remainingDistanceM: 0,
      remainingEtaMinutes: 0, remainingEtaLabel: formatEtaLabel(0, false), remainingRoute: null,
      reason: route?.reason ?? "no route",
    };
  }

  let etaSec = typeof route.etaSec === "number" && route.etaSec > 0 ? route.etaSec
    : (typeof route.etaMinutes === "number" && route.etaMinutes > 0 ? route.etaMinutes * 60 : 0);
  if (!(etaSec > 0) && total > 0) {
    // пересчёт по режиму, если маршрут без времени
    const cfg = getManeuverMode(route.mode ?? env.mode ?? "contact");
    const soilF = typeof route.soilFactor === "number" && route.soilFactor > 0 ? route.soilFactor : 1;
    const v = typeof route.baseSpeedMps === "number" && route.baseSpeedMps > 0 ? route.baseSpeedMps : 1.2;
    etaSec = total / (v * cfg.speedFactor * soilF);
  }
  const speed = etaSec > 0 ? total / etaSec : 0; // м/с по геометрии полилинии
  const dt = Number.isFinite(dtMinutes) && dtMinutes > 0 ? dtMinutes : 0;
  const budget = speed * dt * 60;

  // проход по сегментам
  let remainingBudget = budget;
  let moved = 0;
  let idx = 0; // сегмент [idx, idx+1]
  let cur = { ...grid[0] };
  let bearing = null;
  if (grid.length >= 2) {
    for (let i = 0; i + 1 < grid.length; i++) { const b = bearingOf(grid[i], grid[i + 1]); if (b !== null) { bearing = b; break; } }
  }
  while (idx + 1 < grid.length) {
    const a = grid[idx]; const b = grid[idx + 1];
    const segLen = Math.hypot(b.e - cur.e, b.n - cur.n);
    const br = bearingOf(cur, b);
    if (segLen <= 1e-9) { idx += 1; cur = { ...b }; continue; }
    if (remainingBudget >= segLen - 1e-9) {
      moved += segLen;
      remainingBudget -= segLen;
      cur = { ...b };
      if (br !== null) bearing = br;
      idx += 1;
    } else {
      const t = remainingBudget / segLen;
      cur = { e: cur.e + (b.e - cur.e) * t, n: cur.n + (b.n - cur.n) * t };
      moved += remainingBudget;
      remainingBudget = 0;
      if (br !== null) bearing = br;
      break;
    }
  }
  const arrived = idx + 1 >= grid.length || total - moved <= 1e-6;
  if (arrived) { cur = { ...grid[grid.length - 1] }; moved = total; }

  const position = worldPoint(zone, hemi, cur.e, cur.n);
  const prevPos = unit.position;
  if (prevPos && typeof prevPos === "object" && !Array.isArray(prevPos)) {
    unit.position = { ...prevPos, ...position, utm: { ...(prevPos.utm && typeof prevPos.utm === "object" ? prevPos.utm : {}), ...position.utm } };
  } else {
    unit.position = { ...position };
  }
  if (bearing !== null) unit.bearingDeg = bearing;

  const frac = total > 0 ? clamp(moved / total, 0, 1) : 1;
  const routeFuel = typeof route.fuelLiters === "number" ? route.fuelLiters : 0;
  const routeFatigue = typeof route.fatigueDelta === "number" ? route.fatigueDelta : 0;
  const fuelUsedLiters = arrived ? routeFuel : routeFuel * frac;
  const fatigueAdded = arrived ? routeFatigue : routeFatigue * frac;
  deductFuel(unit, fuelUsedLiters);
  addFatigue(unit, fatigueAdded);

  // остаток маршрута
  const remGrid = arrived ? [] : [cur, ...grid.slice(idx + 1)];
  const remainingDistanceM = arrived ? 0 : polylineLength(remGrid);
  const remFrac = total > 0 ? remainingDistanceM / total : 0;
  const remainingEtaSec = arrived ? 0 : (speed > 0 ? remainingDistanceM / speed : 0);
  const remainingEtaMinutes = remainingEtaSec / 60;
  const remainingPoints = remGrid.map((g) => worldPoint(zone, hemi, g.e, g.n));
  const remainingRoute = {
    ...route,
    ok: true, found: true,
    points: arrived ? [position] : remainingPoints,
    distanceM: remainingDistanceM,
    etaSec: remainingEtaSec,
    etaMinutes: remainingEtaMinutes,
    etaLabel: arrived ? formatEtaLabel(0, true) : formatEtaLabel(remainingEtaMinutes, true),
    fuelLiters: arrived ? 0 : routeFuel * remFrac,
    fatigueDelta: arrived ? 0 : routeFatigue * remFrac,
    effectiveSpeedMps: speed * (total > 0 && routeDistance > 0 ? routeDistance / total : 1),
  };

  // бойцы
  let soldiers = null;
  if (Array.isArray(unit.soldiers) && env.updateSoldiers !== false) {
    const formation = env.formation ?? route.formation
      ?? (route.mode ? getManeuverMode(route.mode).defaultFormation : "march");
    soldiers = updateSoldiersWorldPositions(unit, bearing ?? unit.bearingDeg ?? 0, formation);
  }

  return {
    arrived,
    movedDistanceM: moved,
    position: unit.position,
    bearingDeg: bearing,
    fuelUsedLiters,
    fatigueAdded,
    remainingPoints: arrived ? [] : remainingPoints,
    remainingDistanceM,
    remainingEtaMinutes,
    remainingEtaLabel: arrived ? formatEtaLabel(0, true) : formatEtaLabel(remainingEtaMinutes, true),
    remainingRoute,
    ...(soldiers ? { soldiers } : {}),
  };
}

// ------------------------------------------------------------------ боевые порядки

export function isSoldierAlive(s) {
  if (!s) return false;
  if (s.alive === false) return false;
  const st = String(s.status ?? "").toLowerCase();
  if (st === "kia" || st === "dead") return false;
  if (String(s.tcccStatus ?? "").toLowerCase() === "kia") return false;
  const m = s.statuses || s.medical || {};
  if (m.casualtyStatus === "dead" || m.consciousness === "dead") return false;
  if (String(m.casualtyStatus ?? "").toLowerCase() === "kia") return false;
  return true;
}

const FORMATION_ALIASES = Object.freeze({
  defense: "defense", defence: "defense", оборона: "defense", line: "defense",
  offense: "offense", advance: "offense", наступление: "offense", assault: "offense", штурм: "offense", wedge: "offense",
  march: "march", марш: "march", fast: "march", column: "march", file: "march", колонна: "march",
  withdraw: "withdraw", отход: "withdraw", rearguard: "withdraw",
  stealth: "stealth", скрытно: "stealth", contact: "stealth", "к контакту": "stealth", diamond: "stealth",
});

export function normalizeFormation(formationMode = "defense") {
  const key = String(formationMode ?? "defense").trim().toLowerCase();
  return FORMATION_ALIASES[key] ?? "defense";
}

function roleOf(s) {
  const b = String(s?.billetId ?? s?.role ?? "").toLowerCase();
  if (/leader|commander|sergeant/.test(b) && !/assistant/.test(b)) return "leader";
  if (/machine_gunner/.test(b)) return "mg";
  if (/grenadier|atgm|anti_tank/.test(b)) return "at";
  if (/medic/.test(b)) return "medic";
  if (/sniper/.test(b)) return "sniper";
  return "rifleman";
}

/**
 * Локальные смещения (rightM, forwardM) для n бойцов в порядке слотов.
 * Слоты упорядочены по приоритету роли: сначала командир, затем пулемётчик, гранатомётчик, медик, стрелки.
 */
function formationSlots(formation, n) {
  const slots = [];
  if (n <= 0) return slots;
  if (formation === "defense") {
    // широкая линия поперёк направления, интервал 6 м, лёгкий шахматный сдвиг по глубине
    const spacing = 6;
    const order = [];
    // порядок заполнения от центра к флангам: 0, -1, +1, -2, +2 ...
    order.push(0);
    for (let k = 1; order.length < n; k++) { order.push(-k); if (order.length < n) order.push(k); }
    for (let i = 0; i < n; i++) {
      const k = order[i];
      slots.push({ rightM: k * spacing, forwardM: (Math.abs(k) % 2 === 1 ? -1.5 : 0) - (i === 0 ? 2 : 0) });
    }
    return slots;
  }
  if (formation === "offense") {
    // клин: головной впереди, остальные уступами назад-влево/назад-вправо, огневая поддержка сзади
    slots.push({ rightM: 0, forwardM: 6 });
    for (let k = 1; slots.length < n; k++) {
      slots.push({ rightM: -5 * k, forwardM: 6 - 4 * k });
      if (slots.length < n) slots.push({ rightM: 5 * k, forwardM: 6 - 4 * k });
    }
    return slots;
  }
  if (formation === "march") {
    // колонна по одному за головным, интервал 5 м, лёгкий шахматный сдвиг ±1 м
    for (let i = 0; i < n; i++) slots.push({ rightM: i === 0 ? 0 : (i % 2 === 1 ? -1 : 1), forwardM: 2 - 5 * i });
    return slots;
  }
  if (formation === "withdraw") {
    // отход: основная часть впереди (по направлению отхода), арьергард сзади лицом к угрозе, шахматный строй
    const rear = Math.max(1, Math.floor(n / 3));
    const front = n - rear;
    const spacing = 6;
    for (let i = 0; i < front; i++) {
      const k = i === 0 ? 0 : (i % 2 === 1 ? -(i + 1) / 2 : i / 2);
      slots.push({ rightM: k * spacing, forwardM: 4 + (Math.abs(k) % 2) * 1.5 });
    }
    for (let j = 0; j < rear; j++) {
      const k = j === 0 ? 0 : (j % 2 === 1 ? -(j + 1) / 2 : j / 2);
      slots.push({ rightM: k * spacing + 3, forwardM: -8 - (j % 2) * 2 });
    }
    return slots;
  }
  // stealth: рассредоточенный ромб с широкими интервалами
  const d = 9;
  const diamond = [
    { rightM: 0, forwardM: d },
    { rightM: -d, forwardM: 0 },
    { rightM: d, forwardM: 0 },
    { rightM: 0, forwardM: -d },
    { rightM: -d, forwardM: d },
    { rightM: d, forwardM: d },
    { rightM: -d, forwardM: -d },
    { rightM: d, forwardM: -d },
    { rightM: 0, forwardM: 2 * d },
    { rightM: 0, forwardM: -2 * d },
    { rightM: -2 * d, forwardM: 0 },
    { rightM: 2 * d, forwardM: 0 },
  ];
  for (let i = 0; i < n; i++) {
    if (i < diamond.length) slots.push({ ...diamond[i] });
    else {
      const ring = 2 + Math.floor((i - diamond.length) / 4) + 1;
      const a = ((i - diamond.length) % 4) * 90 + 45;
      slots.push({ rightM: ring * d * Math.sin(a * DEG) * 0.75, forwardM: ring * d * Math.cos(a * DEG) * 0.75 });
    }
  }
  return slots;
}

const ROLE_PRIORITY = Object.freeze({ leader: 0, mg: 1, at: 2, medic: 3, sniper: 4, rifleman: 5 });

/**
 * Пересчитывает мировые позиции живых бойцов отряда в боевом порядке.
 * bearingDeg: 0 — север, 90 — восток (направление «вперёд» строя).
 * Погибшие бойцы сохраняют последнюю позицию.
 */
export function updateSoldiersWorldPositions(unit, bearingDeg = 0, formationMode = "defense") {
  if (!unit || !Array.isArray(unit.soldiers)) return [];
  const formation = normalizeFormation(formationMode);
  const brg = Number.isFinite(bearingDeg) ? bearingDeg : 0;
  const anchor = normalizePositionUtm(unitAnchorPos(unit));
  const zone = anchor.zone;
  const hemi = anchor.hemisphere ?? "N";
  const soldiers = unit.soldiers.filter(Boolean);
  const living = soldiers.filter(isSoldierAlive);
  const slots = formationSlots(formation, living.length);

  // назначение слотов по ролям: стабильная сортировка по приоритету, затем по исходному порядку
  const ranked = living.map((s, i) => ({ s, i, p: ROLE_PRIORITY[roleOf(s)] ?? 5 }))
    .sort((a, b) => a.p - b.p || a.i - b.i);
  const slotOf = new Map();
  ranked.forEach((r, k) => slotOf.set(r.s, slots[k]));

  const sinB = Math.sin(brg * DEG);
  const cosB = Math.cos(brg * DEG);
  const out = [];
  for (const s of soldiers) {
    const alive = isSoldierAlive(s);
    if (!alive) {
      out.push({ id: s.id ?? null, position: s.position ?? null, offsetRightM: null, offsetForwardM: null, alive: false });
      continue;
    }
    const slot = slotOf.get(s) ?? { rightM: 0, forwardM: 0 };
    const dE = slot.rightM * cosB + slot.forwardM * sinB;
    const dN = -slot.rightM * sinB + slot.forwardM * cosB;
    const position = worldPoint(zone, hemi, anchor.eastingM + dE, anchor.northingM + dN);
    const prev = s.position;
    s.position = prev && typeof prev === "object" && !Array.isArray(prev)
      ? { ...prev, ...position, utm: { ...(prev.utm && typeof prev.utm === "object" ? prev.utm : {}), ...position.utm } }
      : { ...position };
    if (s.combatPosition && typeof s.combatPosition === "object") s.combatPosition = { ...s.combatPosition, ...position };
    out.push({ id: s.id ?? null, position: s.position, offsetRightM: slot.rightM, offsetForwardM: slot.forwardM, alive: true, role: roleOf(s) });
  }
  unit.formation = formation;
  return out;
}
