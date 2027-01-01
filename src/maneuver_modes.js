// Режимы манёвра, построение маршрута, пошаговое движение по маршруту и мировые позиции бойцов.
// Непрерывные метрические координаты UTM / WGS-84 / MGRS (1 м), без гексовой сетки, без DOM, детерминированно.
// Поверх src/mgrs.js (координаты), src/mgrs_pathfinding.js (обход препятствий) и src/theater_soil_map.js (грунты).

import { readFileSync } from "node:fs";
import { withHemisphere, resolveHemisphere,
  toUtm, utmToLatLon, latLonToUtm, describePosition, latitudeBand,
} from "./mgrs.js";
import { findPath } from "./mgrs_pathfinding.js";
import { getSoilAtLatLon, getSoilLiteAtLatLon, SOIL_DATA } from "./theater_soil_map.js";
import { createRng, hashSeed } from "./rng.js";
import { createPhysicalEntity, computeMaxSpeedMps } from "./physics_model.js";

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
export function normalizePositionUtm(pos, context = null) {
  pos = withHemisphere(pos, context);
  if (pos && typeof pos === "object") {
    if (!pos.utm && !pos.pose && typeof pos.easting === "number" && typeof pos.northing === "number"
        && pos.zone !== undefined && typeof pos.eastingM !== "number") {
      pos = { zone: pos.zone, hemisphere: resolveHemisphere(pos), eastingM: pos.easting, northingM: pos.northing };
    }
    if (!pos.utm && !pos.pose && typeof pos.mgrs !== "string" && typeof pos.lat !== "number"
        && typeof pos.eastingM !== "number" && pos.position) {
      return normalizePositionUtm(pos.position, context);
    }
  }
  return toUtm(pos);
}

/** UTM -> { lat, lon, utm: { easting, northing, eastingM, northingM, zone, hemisphere, band }, mgrs } (MGRS 1 м). */
export function worldPoint(zone, hemisphere, eastingM, northingM) {
  const hemi = hemisphere === "N" || hemisphere === "S" ? hemisphere : resolveHemisphere(hemisphere ?? null);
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
  return worldPoint(u.zone, resolveHemisphere(u), u.eastingM, u.northingM);
}

/** Приводит позицию к сетке UTM заданной зоны (на стыке зон). */
function toZoneGrid(u, zone, hemisphere) {
  const h = resolveHemisphere(u, hemisphere);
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
    if (!v || typeof v !== "object" || !v.trafficability) v = getSoilLiteAtLatLon(s.lat, s.lon);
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
  const startU = normalizePositionUtm(startPos, env?.aoGridFrame ?? env ?? null);
  const goalU = normalizePositionUtm(targetPos, env?.aoGridFrame ?? (env && env.hemisphere ? env : startU));
  const zone = startU.zone;
  const hemi = resolveHemisphere(startU);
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
    ...(env.crossingView !== undefined ? { crossingView: env.crossingView } : {}),
    ...(env.side !== undefined ? { side: env.side } : {}),
    ...(env.state !== undefined ? { state: env.state } : {}),
    ...(env.knownCrossingsProvider !== undefined ? { knownCrossingsProvider: env.knownCrossingsProvider } : {}),
    railways: env.railways ?? [],
    levelCrossings: env.levelCrossings ?? [],
    coverAreas: env.coverAreas ?? env.coverZones ?? [],
    coverLines: env.coverLines ?? [],
  };
  if (typeof env.elevationAt === "function") req.elevationAt = env.elevationAt;
  // Боевая местность: дороги и рельеф; подсказки ИИ задают предпочтение для этой фазы движения.
  const nestedTerrain = [env.terrainEnv, env.battleTerrain, env.battleTerrainEnv].find((c) => c && typeof c === "object") ?? null;
  if (nestedTerrain || Array.isArray(env.roadSegments)) {
    const be = {
      elevationAt: typeof env.elevationAt === "function" ? env.elevationAt : nestedTerrain?.elevationAt,
      roadSegments: Array.isArray(env.roadSegments) ? env.roadSegments : (Array.isArray(nestedTerrain?.roadSegments) ? nestedTerrain.roadSegments : []),
    };
    if (typeof be.elevationAt === "function") req.elevationAt = be.elevationAt;
    req.roadSegments = be.roadSegments;
    const hint = unit?.route && typeof unit.route === "object" ? unit.route : null;
    const matchesHint = Boolean(hint && (typeof hint.preferRoads === "boolean" || typeof hint.avoidRoads === "boolean") &&
      [...(Array.isArray(hint.waypoints) ? hint.waypoints : []), hint.taskGoal].some((p) => {
        if (!p) return false;
        try {
          const g = toZoneGrid(normalizePositionUtm(p), zone, hemi);
          return Math.hypot(g.e - goalG.e, g.n - goalG.n) <= 1;
        } catch { return false; }
      }));
    const prefer = env.avoidRoads === true ? false : env.preferRoads === true ? true : matchesHint ? (hint.avoidRoads === true ? false : hint.preferRoads === true) : cls !== "infantry";
    const avoid = env.avoidRoads === true || (matchesHint && hint.avoidRoads === true);
    if (avoid) { req.avoidRoads = true; req.preferCover = true; }
    else if (prefer && cls !== "infantry") req.preferRoads = true;
  }
  if (env.landCoverRaster) req.landCoverRaster = env.landCoverRaster;
  else if (nestedTerrain?.landCoverRaster) req.landCoverRaster = nestedTerrain.landCoverRaster;
  if (typeof env.soilAt === "function") req.soilAt = env.soilAt;
  else if (typeof nestedTerrain?.soilAt === "function") req.soilAt = nestedTerrain.soilAt;
  if (typeof env.surfaceAt === "function") req.surfaceAt = env.surfaceAt;
  else if (typeof nestedTerrain?.surfaceAt === "function") req.surfaceAt = nestedTerrain.surfaceAt;
  if (Array.isArray(env.wetlands)) req.wetlands = env.wetlands;
  else if (Array.isArray(nestedTerrain?.wetlands)) req.wetlands = nestedTerrain.wetlands;
  if (Array.isArray(env.forests)) req.forests = env.forests;
  else if (Array.isArray(nestedTerrain?.forests)) req.forests = nestedTerrain.forests;
  if (Array.isArray(env.urbanAreas)) req.urbanAreas = env.urbanAreas;
  if (env.weather !== undefined) req.weather = env.weather;
  if (env.ground !== undefined) req.ground = env.ground;
  if (env.groundState !== undefined) req.groundState = env.groundState;
  if (env.rasputitsa !== undefined) req.rasputitsa = env.rasputitsa;
  if (env.season !== undefined) req.season = env.season;
  if (env.routeMode !== undefined) req.routeMode = env.routeMode;
  if (Array.isArray(env.waypoints)) req.waypoints = env.waypoints;
  if (env.legMode !== undefined) req.legMode = env.legMode;
  if (env.straightLegs !== undefined) req.straightLegs = env.straightLegs;
  if (env.turnDurationMin !== undefined) req.turnDurationMin = env.turnDurationMin;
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

  // Водные преграды и переправы среды для явно выбранного режима маршрута.
  // Полигональные реки env.rivers передаются выше и учитываются самим планировщиком.
  if (env.routeMode !== undefined) {
    if (!Array.isArray(env.rivers) && Array.isArray(nestedTerrain?.rivers)) req.rivers = nestedTerrain.rivers;
    const water = Array.isArray(env.waterSegments) ? env.waterSegments
      : Array.isArray(env.water?.segments) ? env.water.segments
      : Array.isArray(nestedTerrain?.waterSegments) ? nestedTerrain.waterSegments
      : Array.isArray(nestedTerrain?.water?.segments) ? nestedTerrain.water.segments : null;
    if (water && water.length > 0) req.waterSegments = water;
    const waterCrossings = [
      ...(Array.isArray(nestedTerrain?.waterCrossings) ? nestedTerrain.waterCrossings : []),
      ...(Array.isArray(nestedTerrain?.water?.crossings) ? nestedTerrain.water.crossings : []),
      ...(Array.isArray(env.water?.crossings) ? env.water.crossings : []),
      ...(Array.isArray(env.waterCrossings) ? env.waterCrossings : []),
    ];
    if (waterCrossings.length > 0) req.waterCrossings = waterCrossings;
  }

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
      points: [], segments: [], distanceM: 0, etaSec: 0, etaMinutes: 0, etaLabel: formatEtaLabel(0, false),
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
  const baseEtaSec = path.etaSec ?? path.totalTimeS ?? 0;
  const baseFuelLiters = path.fuelLiters ?? 0;
  const baseFatigueDelta = path.fatigueDelta ?? 0;
  const plannedDistanceM = distanceM;
  // Посегментный расчёт: однородные участки по покрытию и классу грунта, без усреднения по всему маршруту.
  const segments = buildRouteSegments(grid, zone, hemi, env, explicitSurface);
  const routeCtx = {
    mode: cfg.id, surface, baseSpeedMps: path.speedMps ?? null, baseEtaSec, baseFuelLiters, baseFatigueDelta,
    plannedDistanceM, distanceM,
  };
  let etaMinutes = 0;
  let fuelLiters = 0;
  let fatigueDelta = 0;
  let harm = 0;
  let wsum = 0;
  const segFactors = [];
  for (const seg of segments) {
    const ph = liveSegmentPhysics(seg, routeCtx, unit, env, cls, profileId);
    seg.soilFactor = round(ph.soilFactor, 4);
    seg.speedMps = ph.speedMps;
    seg.durationMin = ph.durationMin;
    seg.fuelLiters = ph.fuelLiters;
    seg.fatigueDelta = ph.fatigueDelta;
    seg.boggingRisk = ph.boggingRisk;
    seg.groundState = ph.groundState;
    seg.soilTrafficability = ph.soilTrafficability;
    seg.soilTrafficabilityNumeric = ph.soilTrafficabilityNumeric;
    etaMinutes += ph.durationMin;
    fuelLiters += ph.fuelLiters;
    fatigueDelta += ph.fatigueDelta;
    if (seg.distanceM > 0 && ph.soilFactor > 0) { harm += seg.distanceM / ph.soilFactor; wsum += seg.distanceM; }
    segFactors.push(ph.soilFactor);
  }
  let soilSpeed;
  if (segments.length === 0) {
    soilSpeed = soil.soilFactor;
    const effSpeedFactor = cfg.speedFactor * soilSpeed;
    etaMinutes = (effSpeedFactor > 0 ? baseEtaSec / effSpeedFactor : Infinity) / 60;
    const soilCost = (1 / Math.max(soilSpeed, 0.1)) * (soil.groundEffort ?? 1);
    fuelLiters = cls === "infantry" ? 0 : baseFuelLiters * cfg.fuelFactor * soilCost;
    fatigueDelta = cls === "infantry" ? baseFatigueDelta * cfg.fatigueFactor * soilCost : baseFatigueDelta;
  } else if (segFactors.every((f) => Math.abs(f - segFactors[0]) < 1e-12)) {
    soilSpeed = segFactors[0];
  } else {
    soilSpeed = harm > 0 ? wsum / harm : soil.soilFactor;
  }
  const etaSec = etaMinutes * 60;

  const points = grid.map((g) => worldPoint(zone, hemi, g.e, g.n));

  return {
    ...base,
    ...(path.routeMode ? { routeMode: path.routeMode, routeModeLabel: path.routeModeLabel } : {}),
    ...(Array.isArray(path.segments) ? { styledSegments: path.segments } : {}),
    ...(path.breakdownRu ? { breakdown: path.breakdown, breakdownRu: path.breakdownRu } : {}),
    ...(path.eta ? { routeEta: path.eta } : {}),
    ok: true, found: true,
    points,
    segments,
    plannedDistanceM,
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
  if (!pts.length) return { zone: null, hemi: null, grid: [] };
  const first = normalizePositionUtm(pts[0]);
  const zone = first.zone;
  const hemi = resolveHemisphere(first);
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
 * Идёт по route.segments последовательно; физика каждого участка (проходимость, скорость,
 * топливо/усталость, риск застревания) пересчитывается заново по текущему env этого хода.
 * Для маршрутов без segments участки синтезируются из полилинии.
 * Застрявшая техника (unit.bogged.active) сначала выполняет самовытаскивание.
 */
export function stepUnitAlongRoute(unit, route, dtMinutes, env = {}) {
  const logEntries = [];
  let dt = Number.isFinite(dtMinutes) && dtMinutes > 0 ? dtMinutes : 0;
  let recovery = null;

  const buildRemainingFromRoute = () => route ?? null;

  if (unit?.bogged && unit.bogged.active) {
    recovery = advanceSelfRecovery(unit, dt, { assist: env.assist ?? env.recoveryAssist });
    logEntries.push(...recovery.logEntries);
    if (!recovery.freed) {
      const pos = pointFromAny(unitAnchorPos(unit));
      return {
        arrived: false, movedDistanceM: 0, position: unit.position ?? pos, bearingDeg: unit.bearingDeg ?? null,
        fuelUsedLiters: 0, fatigueAdded: 0,
        remainingPoints: routePointsOf(route), remainingDistanceM: route?.distanceM ?? 0,
        remainingEtaMinutes: route?.etaMinutes ?? 0, remainingEtaLabel: route?.etaLabel ?? formatEtaLabel(0, false),
        remainingRoute: buildRemainingFromRoute(),
        bogged: unit.bogged, boggingEvent: "recovering", recovery, logEntries,
      };
    }
    dt = recovery.leftoverMin;
  }

  const { zone, hemi, grid } = gridOfRoute(route);
  const ok = route && route.ok !== false && route.found !== false && grid.length > 0;

  if (!ok || grid.length === 0) {
    const pos = pointFromAny(unitAnchorPos(unit));
    return {
      arrived: false, movedDistanceM: 0, position: pos, bearingDeg: unit.bearingDeg ?? null,
      fuelUsedLiters: 0, fatigueAdded: 0, remainingPoints: [], remainingDistanceM: 0,
      remainingEtaMinutes: 0, remainingEtaLabel: formatEtaLabel(0, false), remainingRoute: null,
      reason: route?.reason ?? "no route",
      ...(recovery ? { recovery, logEntries, bogged: unit.bogged ?? null, boggingEvent: "freed" } : {}),
    };
  }

  const profileId = route.profileId ?? resolveProfileId(unit, env);
  const cls = route.moverClass && !env.mobilityClass && !unit.mobilityClass && !unit.chassis
    ? route.moverClass
    : resolveMobilityClass(unit, env, profileId);

  // участки: из маршрута или синтез для старых маршрутов
  let segs;
  if (Array.isArray(route.segments) && route.segments.length) {
    segs = route.segments.map((s) => {
      const c = cloneSegment(s);
      c.path = pathOfSegment(c, zone, hemi);
      return c;
    });
  } else {
    segs = segmentsFromLegacyRoute(route, env, unit).segments;
  }
  if (!segs.length) {
    segs = [{ surface: route.surface ?? null, soilClass: route.soilClass ?? null, path: grid.map((g) => ({ ...g })) }];
    decorateSegmentGeometry(segs[0], zone, hemi);
  }

  const plannedDistanceM = typeof route.plannedDistanceM === "number" && route.plannedDistanceM > 0
    ? route.plannedDistanceM
    : (typeof route.distanceM === "number" && route.distanceM > 0 ? route.distanceM : polylineLength(grid));
  const routeCtx = { ...route, plannedDistanceM };

  // живая физика каждого участка по текущему env
  const live = segs.map((s) => {
    if (!s.distanceM && s.distanceM !== 0) s.distanceM = polylineLength(s.path);
    s.distanceM = polylineLength(s.path);
    s.lengthM = s.distanceM;
    return liveSegmentPhysics(s, routeCtx, unit, env, cls, profileId);
  });

  const total = segs.reduce((a, s) => a + s.distanceM, 0);
  let timeLeft = dt;
  let moved = 0;
  let fuelUsedLiters = 0;
  let fatigueAdded = 0;
  let cur = { ...segs[0].path[0] };
  let bearing = null;
  let segIndex = 0;
  let alongInSeg = 0; // пройдено внутри текущего участка
  let boggedNow = false;
  let bogInfo = null;
  const startMgrs = unit.position?.mgrs ?? "";

  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const ph = live[i];
    segIndex = i;
    alongInSeg = 0;
    if (s.distanceM <= 1e-9) { cur = { ...s.path[s.path.length - 1] }; segIndex = i + 1; alongInSeg = 0; continue; }
    if (timeLeft <= 1e-12) break;
    const speed = ph.speedMps;
    const canTravel = speed > 0 ? speed * timeLeft * 60 : 0;
    const travel = Math.min(s.distanceM, canTravel);
    const finishes = travel >= s.distanceM - 1e-9;

    let bogAt = null;
    if (travel > 1e-9 && ph.boggingRisk > 0 && (cls === "wheeled" || cls === "tracked")) {
      const p = clamp(1 - (1 - ph.boggingRisk) ** (travel / 1000), 0, 0.95);
      const salt = [unit.id ?? "", startMgrs, i, Math.round(cur.e), Math.round(cur.n), unit.boggingRollSeq ?? 0, env.turn ?? ""].join("|");
      const rng = boggingRngFor(unit, env, salt);
      unit.boggingRollSeq = (unit.boggingRollSeq ?? 0) + 1;
      const roll = rng.next();
      if (roll < p) {
        const frac = 0.2 + 0.6 * rng.next();
        bogAt = Math.max(0, Math.min(travel, travel * frac));
        if (bogAt < 1e-6) bogAt = Math.min(travel, 0.5);
      }
    }

    if (bogAt !== null) {
      const before = slicePathTo(s.path, bogAt);
      cur = { ...before[before.length - 1] };
      const br = bearingOf(before.length >= 2 ? before[before.length - 2] : s.path[0], cur);
      if (br !== null) bearing = br;
      moved += bogAt;
      alongInSeg = bogAt;
      const fracSeg = s.distanceM > 0 ? bogAt / s.distanceM : 0;
      fuelUsedLiters += ph.fuelLiters * fracSeg;
      fatigueAdded += ph.fatigueDelta * fracSeg;
      const usedMin = speed > 0 ? bogAt / speed / 60 : 0;
      timeLeft = Math.max(0, timeLeft - usedMin);
      boggedNow = true;
      bogInfo = ph.bogging;
      break;
    }

    const part = slicePathTo(s.path, travel);
    cur = { ...part[part.length - 1] };
    for (let k = 0; k + 1 < s.path.length; k++) { const b = bearingOf(s.path[k], s.path[k + 1]); if (b !== null) bearing = b; }
    moved += travel;
    const fracSeg = s.distanceM > 0 ? travel / s.distanceM : 1;
    fuelUsedLiters += ph.fuelLiters * fracSeg;
    fatigueAdded += ph.fatigueDelta * fracSeg;
    if (finishes) {
      alongInSeg = s.distanceM;
      const usedMin = speed > 0 ? s.distanceM / speed / 60 : 0;
      timeLeft = Math.max(0, timeLeft - usedMin);
      segIndex = i + 1;
      alongInSeg = 0;
    } else {
      alongInSeg = travel;
      timeLeft = 0;
      break;
    }
  }

  const arrived = !boggedNow && segIndex >= segs.length;
  if (arrived) {
    const last = segs[segs.length - 1];
    cur = { ...last.path[last.path.length - 1] };
  }

  const position = worldPoint(zone, hemi, cur.e, cur.n);
  applyUnitPosition(unit, position, bearing);
  deductFuel(unit, fuelUsedLiters);
  addFatigue(unit, fatigueAdded);

  if (boggedNow) {
    const st = makeBoggedState(bogInfo, cls);
    unit.bogged = st;
    const name = unit.name ?? unit.id ?? "Техника";
    logEntries.push(name + ": застревание в грунте (" + (st.soilClass ?? "грунт") + ", " + (bogInfo.groundState === "mud" ? "распутица" : "влажный грунт") + ") в " + position.mgrs
      + ". Самовытаскивание: " + st.methodRu + ", норматив " + st.totalMin + " мин.");
  }

  // остаток маршрута: хвост текущего участка + последующие участки
  const remSegs = [];
  if (!arrived) {
    if (segIndex < segs.length) {
      const s = segs[segIndex];
      if (alongInSeg > 1e-9 && alongInSeg < s.distanceM - 1e-9) {
        const tail = slicePathFrom(s.path, alongInSeg);
        const ns = { surface: s.surface, soilClass: s.soilClass, soilTrafficabilityNumeric: s.soilTrafficabilityNumeric, soilTrafficability: s.soilTrafficability, path: tail };
        remSegs.push(ns);
      } else if (alongInSeg <= 1e-9) {
        remSegs.push({ surface: s.surface, soilClass: s.soilClass, soilTrafficabilityNumeric: s.soilTrafficabilityNumeric, soilTrafficability: s.soilTrafficability, path: s.path.map((p) => ({ ...p })) });
      }
      for (let j = segIndex + 1; j < segs.length; j++) {
        const t = segs[j];
        remSegs.push({ surface: t.surface, soilClass: t.soilClass, soilTrafficabilityNumeric: t.soilTrafficabilityNumeric, soilTrafficability: t.soilTrafficability, path: t.path.map((p) => ({ ...p })) });
      }
    }
  }

  let remainingDistanceM = 0;
  let remainingEtaMinutes = 0;
  let remFuel = 0;
  let remFat = 0;
  const remLive = [];
  for (const rs of remSegs) {
    decorateSegmentGeometry(rs, zone, hemi);
    const ph = liveSegmentPhysics(rs, routeCtx, unit, env, cls, profileId);
    rs.soilFactor = round(ph.soilFactor, 4);
    rs.speedMps = ph.speedMps;
    rs.durationMin = ph.durationMin;
    rs.fuelLiters = ph.fuelLiters;
    rs.fatigueDelta = ph.fatigueDelta;
    rs.boggingRisk = ph.boggingRisk;
    rs.groundState = ph.groundState;
    rs.soilTrafficability = ph.soilTrafficability;
    rs.soilTrafficabilityNumeric = ph.soilTrafficabilityNumeric;
    remainingDistanceM += rs.distanceM;
    remainingEtaMinutes += ph.durationMin;
    remFuel += ph.fuelLiters;
    remFat += ph.fatigueDelta;
    remLive.push(ph);
  }
  const remainingPoints = [];
  for (const rs of remSegs) {
    const pts = rs.points;
    for (let k = 0; k < pts.length; k++) {
      if (remainingPoints.length && k === 0) continue;
      remainingPoints.push(pts[k]);
    }
  }
  const remainingEtaSec = remainingEtaMinutes * 60;
  const remainingRoute = arrived ? {
    ...route,
    ok: true, found: true,
    points: [position],
    segments: [],
    distanceM: 0,
    etaSec: 0,
    etaMinutes: 0,
    etaLabel: formatEtaLabel(0, true),
    fuelLiters: 0,
    fatigueDelta: 0,
    plannedDistanceM,
  } : {
    ...route,
    ok: true, found: true,
    points: remainingPoints.length ? remainingPoints : [position],
    segments: remSegs,
    distanceM: remainingDistanceM,
    etaSec: remainingEtaSec,
    etaMinutes: remainingEtaMinutes,
    etaLabel: formatEtaLabel(remainingEtaMinutes, true),
    fuelLiters: remFuel,
    fatigueDelta: remFat,
    plannedDistanceM,
    effectiveSpeedMps: remainingEtaSec > 0 ? remainingDistanceM / remainingEtaSec : 0,
  };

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
    remainingDistanceM: arrived ? 0 : remainingDistanceM,
    remainingEtaMinutes: arrived ? 0 : remainingEtaMinutes,
    remainingEtaLabel: arrived ? formatEtaLabel(0, true) : formatEtaLabel(remainingEtaMinutes, true),
    remainingRoute,
    bogged: unit.bogged ?? null,
    boggingEvent: boggedNow ? "bogged" : (recovery && recovery.wasBogged ? "freed" : null),
    ...(recovery ? { recovery } : {}),
    logEntries,
    ...(soldiers ? { soldiers } : {}),
  };
}

// ------------------------------------------------------------------ посегментная физика маршрута и застревание техники

const HARD_SURFACES = new Set(["asphalt", "road", "paved", "concrete", "highway", "bridge", "hard"]);
const DIRT_ROAD_SURFACES = new Set(["dirt_road", "dirt", "unpaved", "track"]);
const FIRM_ROAD_SURFACES = new Set(["firm", "gravel", "compacted"]);

export const RECOVERY_METHODS_RU = Object.freeze({
  self_recovery_log: "бревно самовытаскивания",
  winch: "лебёдка",
  track_mats: "подкладка траков и подручных средств",
});

export const RECOVERY_ASSIST_MULTIPLIER = Object.freeze({ tow: 1.7, engineers: 1.95 });

const ASSIST_RU = Object.freeze({ tow: "буксировка другой техникой", engineers: "помощь сапёров" });

/** Базовая восприимчивость класса грунта к застреванию (0..1+). */
function soilBogSusceptibility(soilClass) {
  const k = String(soilClass ?? "").toLowerCase();
  if (!k) return 0.6;
  if (/floodplain|пойма|alluvial/.test(k)) return 1.0;
  if (/peat|торф|bog|marsh|болот/.test(k)) return 0.95;
  if (/saline|солончак|sivash/.test(k)) return 1.05;
  if (/chernozem|черноз/.test(k)) return 0.72;
  if (/loam|clay|суглин|глин/.test(k)) return 0.62;
  if (/sand|пес/.test(k)) return 0.25;
  if (/rock|щеб|mountain/.test(k)) return 0.15;
  return 0.6;
}

function isHardSurface(surface) {
  if (surface === undefined || surface === null) return false;
  return HARD_SURFACES.has(String(surface).trim().toLowerCase());
}

function roadKindOfSurface(surface) {
  if (surface === undefined || surface === null) return null;
  const k = String(surface).trim().toLowerCase();
  if (HARD_SURFACES.has(k)) return "paved";
  if (FIRM_ROAD_SURFACES.has(k)) return "firm";
  if (DIRT_ROAD_SURFACES.has(k)) return "dirt";
  return null;
}

function loadRatioOf(unit = {}, env = {}) {
  const lr = env.loadRatio ?? unit?.loadRatio;
  if (typeof lr === "number" && Number.isFinite(lr)) return clamp(lr, 0, 2);
  const payload = env.payloadKg ?? unit?.payloadKg;
  if (typeof payload === "number" && Number.isFinite(payload)) {
    const profileId = resolveProfileId(unit ?? {}, env);
    const max = PROFILES.profiles[profileId]?.maxPayloadKg;
    if (typeof max === "number" && max > 0) return clamp(payload / max, 0, 2);
  }
  return 0;
}

function pointLatLon(pos) {
  const u = normalizePositionUtm(pos);
  const ll = utmToLatLon(u.zone, resolveHemisphere(u), u.eastingM, u.northingM);
  return { lat: ll.lat, lon: ll.lon, u };
}

function asLonLat(p) {
  if (Array.isArray(p) && p.length >= 2) {
    // [lon, lat] если похоже на градусы, иначе считаем [easting, northing] — не используем без зоны
    return { lon: p[0], lat: p[1] };
  }
  if (p && typeof p === "object") {
    if (typeof p.lon === "number" && typeof p.lat === "number") return { lon: p.lon, lat: p.lat };
    if (typeof p.mgrs === "string") {
      const u = normalizePositionUtm(p);
      const ll = utmToLatLon(u.zone, resolveHemisphere(u), u.eastingM, u.northingM);
      return { lon: ll.lon, lat: ll.lat };
    }
  }
  if (typeof p === "string") {
    const u = normalizePositionUtm(p);
    const ll = utmToLatLon(u.zone, resolveHemisphere(u), u.eastingM, u.northingM);
    return { lon: ll.lon, lat: ll.lat };
  }
  return null;
}

function pointInLonLatPolygon(lon, lat, polygon) {
  if (!Array.isArray(polygon) || polygon.length < 3) return false;
  const pts = polygon.map(asLonLat).filter(Boolean);
  if (pts.length < 3) return false;
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i].lon, yi = pts[i].lat;
    const xj = pts[j].lon, yj = pts[j].lat;
    const hit = ((yi > lat) !== (yj > lat)) && (lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi);
    if (hit) inside = !inside;
  }
  return inside;
}

function distPointToSegM(lat, lon, a, b) {
  const kx = 111320 * Math.cos(lat * DEG);
  const ky = 110574;
  const px = lon * kx, py = lat * ky;
  const ax = a.lon * kx, ay = a.lat * ky;
  const bx = b.lon * kx, by = b.lat * ky;
  const vx = bx - ax, vy = by - ay;
  const len2 = vx * vx + vy * vy;
  let t = len2 === 0 ? 0 : ((px - ax) * vx + (py - ay) * vy) / len2;
  t = clamp(t, 0, 1);
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

function roadSegmentSurfaceAt(lat, lon, roadSegments) {
  if (!Array.isArray(roadSegments)) return null;
  for (const rs of roadSegments) {
    if (!rs || typeof rs !== "object") continue;
    const surface = rs.surface ?? rs.roadClass ?? rs.kind ?? "asphalt";
    if (Array.isArray(rs.polygon) && pointInLonLatPolygon(lon, lat, rs.polygon)) return surface;
    const line = rs.points ?? rs.line ?? rs.polyline ?? (rs.from && rs.to ? [rs.from, rs.to] : null);
    if (Array.isArray(line) && line.length >= 2) {
      const width = typeof rs.widthM === "number" ? rs.widthM : 8;
      const pts = line.map(asLonLat).filter(Boolean);
      for (let i = 0; i + 1 < pts.length; i++) {
        if (distPointToSegM(lat, lon, pts[i], pts[i + 1]) <= width / 2 + 1e-6) return surface;
      }
    }
  }
  return null;
}

/**
 * Покрытие и грунт в точке.
 * Приоритет покрытия: env.surfaceAt → env.roadSegments → явный env.surface → fallbackSurface.
 */
function classifyPoint(lat, lon, env = {}, fallbackSurface = null) {
  let surface = null;
  let surfaceSource = null;
  if (typeof env.surfaceAt === "function") {
    const v = env.surfaceAt(lat, lon);
    if (typeof v === "string") { surface = v; surfaceSource = "surfaceAt"; }
    else if (v && typeof v === "object" && (v.surface || v.roadClass)) { surface = v.surface ?? v.roadClass; surfaceSource = "surfaceAt"; }
  }
  if (!surface) {
    const rs = roadSegmentSurfaceAt(lat, lon, env.roadSegments);
    if (rs) { surface = rs; surfaceSource = "roadSegments"; }
  }
  if (!surface && env.surface) { surface = env.surface; surfaceSource = "surface"; }
  if (!surface && fallbackSurface) { surface = fallbackSurface; surfaceSource = "segment"; }

  let soilClass = null;
  let traffic = null; // функция сезона/класса -> число, либо число
  let numeric = false;
  let v = typeof env.soilAt === "function" ? env.soilAt(lat, lon) : null;
  if (typeof v === "number" && Number.isFinite(v)) {
    traffic = v; numeric = true;
    soilClass = env.soilClass ?? null;
  } else {
    if (!v || typeof v !== "object" || !v.trafficability) v = getSoilLiteAtLatLon(lat, lon);
    soilClass = v.soilClass ?? null;
    traffic = v.trafficability ?? null;
  }
  return { surface, surfaceSource, soilClass, traffic, numeric };
}

function trafficabilityFor(info, season, cls) {
  if (info.numeric) return info.traffic;
  if (info.traffic && typeof info.traffic === "object") {
    const t = info.traffic?.[season]?.[cls];
    if (typeof t === "number") return t;
  }
  const byClass = info.soilClass && SOIL_DATA.soilClasses?.[info.soilClass]?.trafficability?.[season]?.[cls];
  return typeof byClass === "number" ? byClass : 1;
}

function seasonForGround(env, groundState) {
  const explicitSeason = env.season ?? env.soilSeason;
  if (explicitSeason !== undefined && explicitSeason !== null) return normalizeSeason(explicitSeason);
  return groundState === "mud" ? "wet_rasputitsa" : groundState === "frozen" ? "frozen" : "dry";
}


function profileSurfaceSpeed(profileId, surface, env) {
  try {
    const ent = createPhysicalEntity({ profileId });
    const v = computeMaxSpeedMps(ent, surface, 0, { gait: env.gait ?? "walk" });
    return v > 0 ? v : 1.0;
  } catch {
    return null;
  }
}

/**
 * Базовая скорость участка по текущему env: скорость маршрутизатора зависит от покрытия,
 * которое выводится из грунта и погоды, поэтому она пересчитывается каждый ход.
 * Если покрытие совпадает с покрытием планирования, используется сохранённая baseSpeedMps (полная совместимость).
 */
function liveBaseSpeedMps(seg, route, unit, env, cls, profileId, surface, soilFactor) {
  const stored = typeof route?.baseSpeedMps === "number" && route.baseSpeedMps > 0
    ? route.baseSpeedMps
    : (typeof route?.plannedDistanceM === "number" && route.plannedDistanceM > 0 && route.baseEtaSec > 0
      ? route.plannedDistanceM / route.baseEtaSec : 1.2);
  const plannedSurface = route?.surface ?? null;
  let currentSurface;
  if (isHardSurface(surface)) currentSurface = "asphalt";
  else if (env.surface) currentSurface = env.surface;
  else currentSurface = surfaceForSoilFactor(soilFactor, cls);
  if (!plannedSurface || currentSurface === plannedSurface) return stored;
  const vNow = profileSurfaceSpeed(profileId, currentSurface, env);
  const vPlan = profileSurfaceSpeed(profileId, plannedSurface, env);
  if (!vNow || !vPlan) return stored;
  return stored * (vNow / vPlan);
}

/**
 * Живая физика участка по текущему env (погода, состояние грунта, сезон, температура, нагрузка).
 */
function liveSegmentPhysics(seg, route, unit, env, cls, profileId) {
  const cfg = getManeuverMode(route?.mode ?? env.mode ?? "contact");
  const ground = resolveGroundState(env);
  const season = seasonForGround(env, ground.state);
  const mid = seg.mid ?? seg.from;
  const ll = mid && typeof mid.lat === "number" ? mid : pointLatLon(mid);
  const fallbackSurface = seg.surface ?? null;
  const info = classifyPoint(ll.lat, ll.lon, env, fallbackSurface);
  // покрытие участка: если текущий env не задаёт покрытие, сохраняем покрытие геометрии участка
  let surface = info.surface ?? fallbackSurface ?? null;
  if (!info.surfaceSource || info.surfaceSource === "segment") surface = fallbackSurface ?? surface;
  const soilClass = info.soilClass ?? seg.soilClass ?? null;
  let traffic;
  if (info.numeric) traffic = info.traffic;
  else if (typeof env.soilAt !== "function" && seg.soilTrafficabilityNumeric && typeof seg.soilTrafficability === "number") traffic = seg.soilTrafficability;
  else if (!info.soilClass && typeof seg.soilTrafficability === "number") traffic = seg.soilTrafficability;
  else traffic = trafficabilityFor({ ...info, soilClass }, season, cls);

  const roadKind = roadKindOfSurface(surface) ?? (env.onRoad === true && !surface ? "dirt" : null);
  const group = cls === "infantry" ? "infantry" : "vehicle";
  const globalRoad = roadClassOf(env);
  const effectiveRoad = roadKind ?? (surface ? null : globalRoad);
  const groundMultiplier = effectiveRoad
    ? GROUND_STATE_MULTIPLIERS.road[group][effectiveRoad][ground.state]
    : GROUND_STATE_MULTIPLIERS.offroad[group][ground.state];
  const tempFactor = temperatureSpeedFactor(temperatureOf(env), cls);
  const soilFactor = clamp(traffic * groundMultiplier * tempFactor, 0.05, 1);
  const groundEffort = GROUND_STATE_EFFORT[cls]?.[ground.state] ?? 1;

  const baseSpeed = liveBaseSpeedMps(seg, route, unit, env, cls, profileId, surface, soilFactor);
  const speedMps = baseSpeed * cfg.speedFactor * soilFactor;
  const distanceM = seg.distanceM ?? 0;
  const durationMin = speedMps > 0 ? distanceM / speedMps / 60 : Infinity;

  const plannedDistance = typeof route?.plannedDistanceM === "number" && route.plannedDistanceM > 0
    ? route.plannedDistanceM
    : (typeof route?.distanceM === "number" && route.distanceM > 0 ? route.distanceM : distanceM);
  const share = plannedDistance > 0 ? distanceM / plannedDistance : 0;
  const soilCost = (1 / Math.max(soilFactor, 0.1)) * groundEffort;
  const baseFuel = typeof route?.baseFuelLiters === "number" ? route.baseFuelLiters : 0;
  const baseFat = typeof route?.baseFatigueDelta === "number" ? route.baseFatigueDelta : 0;
  const fuelLiters = cls === "infantry" ? 0 : baseFuel * share * cfg.fuelFactor * soilCost;
  const fatigueDelta = cls === "infantry" ? baseFat * share * cfg.fatigueFactor * soilCost : baseFat * share;

  const bog = evaluateBoggingRisk(unit, {
    lat: ll.lat, lon: ll.lon, soilClass, surface, soilFactor,
  }, { ...env, mobilityClass: cls, stepDistanceM: distanceM });

  return {
    surface, soilClass, soilFactor, speedMps, durationMin, fuelLiters, fatigueDelta,
    boggingRisk: bog.canBog ? bog.riskPerKm : 0,
    bogging: bog,
    groundState: ground.state, season, soilTrafficability: traffic, groundMultiplier, groundEffort,
    soilTrafficabilityNumeric: info.numeric || Boolean(seg.soilTrafficabilityNumeric),
  };
}

/**
 * Риск застревания техники.
 * posOrSoil: позиция, либо { soilClass, surface, soilFactor, lat, lon }, либо строка класса грунта.
 */
export function evaluateBoggingRisk(unit = {}, posOrSoil = null, env = {}) {
  const profileId = resolveProfileId(unit ?? {}, env);
  const cls = resolveMobilityClass(unit ?? {}, env, profileId);
  const ground = resolveGroundState(env);
  const stepDistanceM = typeof env.stepDistanceM === "number" && env.stepDistanceM > 0 ? env.stepDistanceM : 1000;

  let soilClass = null;
  let surface = null;
  let soilFactor = null;
  let lat = null, lon = null;
  if (typeof posOrSoil === "string") {
    if (/^\d{2}[C-X]/.test(posOrSoil)) {
      const ll = pointLatLon(posOrSoil); lat = ll.lat; lon = ll.lon;
    } else soilClass = posOrSoil;
  } else if (posOrSoil && typeof posOrSoil === "object") {
    if (posOrSoil.soilClass !== undefined || posOrSoil.surface !== undefined || posOrSoil.soilFactor !== undefined) {
      soilClass = posOrSoil.soilClass ?? null;
      surface = posOrSoil.surface ?? null;
      soilFactor = typeof posOrSoil.soilFactor === "number" ? posOrSoil.soilFactor : null;
      lat = posOrSoil.lat ?? null; lon = posOrSoil.lon ?? null;
    } else {
      const ll = pointLatLon(posOrSoil); lat = ll.lat; lon = ll.lon;
    }
  }
  if ((!soilClass || !surface) && typeof lat === "number" && typeof lon === "number") {
    const info = classifyPoint(lat, lon, env, null);
    soilClass = soilClass ?? info.soilClass;
    surface = surface ?? info.surface;
  }
  if (!surface && env.surface) surface = env.surface;
  if (!soilClass && env.soilClass) soilClass = env.soilClass;

  const loadRatio = loadRatioOf(unit ?? {}, env);
  const base = {
    mobilityClass: cls, soilClass, groundState: ground.state, surface: surface ?? null, loadRatio,
  };
  const zero = (reason) => ({
    ...base, canBog: false, riskPerKm: 0, stepProbability: 0,
    severity: null, method: null, methodRu: null, reason,
  });

  if (cls !== "wheeled" && cls !== "tracked") return zero("пехота не застревает как техника");
  if (env.boggingEnabled === false || env.enableBogging === false) return zero("застревание отключено");
  const hard = isHardSurface(surface) || env.onRoad === true
    || ["paved", "asphalt", "road", "bridge", "concrete", "highway"].includes(String(env.roadClass ?? env.roadSurface ?? "").toLowerCase());
  if (hard) return zero("твёрдая дорога");
  if (ground.state === "dry") return zero("сухой грунт");
  if (ground.state === "frozen") return zero("промёрзший грунт");

  const groundK = ground.state === "mud" ? 1 : 0.36;
  const soilK = soilBogSusceptibility(soilClass);
  const chassisK = cls === "wheeled" ? 0.62 : 0.23;
  const loadK = 1 + 0.45 * Math.max(0, loadRatio);
  const factorK = soilFactor !== null ? clamp(1.15 - 0.5 * soilFactor, 0.7, 1.15) : 1;
  const dirtRoadK = roadKindOfSurface(surface) === "dirt" ? 0.75 : 1;
  const riskPerKm = clamp(groundK * soilK * chassisK * loadK * factorK * dirtRoadK, 0, 0.9);
  const stepProbability = clamp(1 - (1 - riskPerKm) ** (stepDistanceM / 1000), 0, 0.95);

  const heavySoil = soilK >= 0.9;
  let severity = "light";
  if (ground.state === "mud" && heavySoil) severity = "heavy";
  else if (ground.state === "mud" && cls === "wheeled" && soilK >= 0.6) severity = "heavy";
  else if (cls === "wheeled" && loadRatio >= 0.75 && ground.state === "mud") severity = "heavy";
  else if (ground.state === "wet" && heavySoil && cls === "wheeled" && loadRatio >= 0.6) severity = "heavy";

  let method = "track_mats";
  if (severity === "heavy" && cls === "tracked") method = "self_recovery_log";
  else if (severity === "heavy" && cls === "wheeled") method = "winch";
  else if (cls === "wheeled") method = "winch";
  else method = "track_mats";

  return {
    ...base,
    canBog: riskPerKm > 0,
    riskPerKm: round(riskPerKm, 5),
    stepProbability: round(stepProbability, 5),
    severity,
    method,
    methodRu: RECOVERY_METHODS_RU[method],
    reason: ground.state === "mud" ? "распутица вне твёрдых дорог" : "влажный грунт вне твёрдых дорог",
  };
}

function recoveryNormMinutes(severity, cls, soilClass) {
  const sus = soilBogSusceptibility(soilClass);
  let t;
  if (severity === "heavy") {
    t = cls === "wheeled" ? 42 : 34;
    if (sus >= 1.0) t += 3;
    else if (sus >= 0.9) t += 2;
    return Math.max(30, round(t, 1));
  }
  t = cls === "wheeled" ? 22 : 17;
  if (sus >= 0.9) t += 2;
  return clamp(round(t, 1), 15, 25);
}

function makeBoggedState(risk, cls) {
  const totalMin = recoveryNormMinutes(risk.severity, cls, risk.soilClass);
  return {
    active: true,
    severity: risk.severity,
    method: risk.method,
    methodRu: risk.methodRu,
    totalMin,
    remainingMin: totalMin,
    elapsedMin: 0,
    soilClass: risk.soilClass ?? null,
    assistedBy: null,
    mobilityClass: cls,
  };
}

function normalizeAssist(v) {
  if (!v) return null;
  const k = String(v).toLowerCase();
  if (["tow", "towing", "буксировка", "буксир"].includes(k)) return "tow";
  if (["engineers", "engineer", "sappers", "сапёры", "саперы", "имр"].includes(k)) return "engineers";
  return null;
}

/**
 * Продвигает самовытаскивание застрявшей техники на dtMinutes бюджета хода.
 */
export function advanceSelfRecovery(unit, dtMinutes, options = {}) {
  const dt = Number.isFinite(dtMinutes) && dtMinutes > 0 ? dtMinutes : 0;
  const b = unit?.bogged;
  if (!b || !b.active) {
    return { freed: true, wasBogged: false, consumedMin: 0, leftoverMin: dt, logEntries: [] };
  }
  const assist = normalizeAssist(options.assist) ?? normalizeAssist(b.assistedBy);
  const speedMult = assist ? RECOVERY_ASSIST_MULTIPLIER[assist] : 1;
  if (assist) b.assistedBy = assist;
  const name = unit.name ?? unit.id ?? "Техника";
  const remaining = Math.max(0, Number(b.remainingMin) || 0);
  const effective = dt * speedMult;
  const logEntries = [];
  const assistTxt = assist ? ", " + ASSIST_RU[assist] : "";
  if (effective + 1e-9 < remaining) {
    b.remainingMin = round(remaining - effective, 4);
    b.elapsedMin = round((Number(b.elapsedMin) || 0) + dt, 4);
    logEntries.push(name + ": самовытаскивание (" + (b.methodRu ?? b.method) + assistTxt + ") — осталось " + round(b.remainingMin, 1) + " мин нормативного времени.");
    return { freed: false, wasBogged: true, consumedMin: dt, leftoverMin: 0, bogged: b, speedMultiplier: speedMult, logEntries };
  }
  const consumed = speedMult > 0 ? remaining / speedMult : dt;
  const used = Math.min(dt, consumed);
  b.active = false;
  b.remainingMin = 0;
  b.elapsedMin = round((Number(b.elapsedMin) || 0) + used, 4);
  const leftover = Math.max(0, dt - used);
  logEntries.push(name + ": техника освободилась из грязи (" + (b.methodRu ?? b.method) + assistTxt + "), может продолжать движение"
    + (leftover > 1e-9 ? "; остаток хода " + round(leftover, 1) + " мин." : "."));
  return { freed: true, wasBogged: true, consumedMin: used, leftoverMin: leftover, bogged: b, speedMultiplier: speedMult, logEntries };
}

function segmentMidpoint(path) {
  const total = polylineLength(path);
  if (path.length === 0) return null;
  if (total <= 1e-9) return { ...path[0] };
  let left = total / 2;
  for (let i = 0; i + 1 < path.length; i++) {
    const L = Math.hypot(path[i + 1].e - path[i].e, path[i + 1].n - path[i].n);
    if (left <= L || i + 2 === path.length) {
      const t = L > 0 ? clamp(left / L, 0, 1) : 0;
      return { e: path[i].e + (path[i + 1].e - path[i].e) * t, n: path[i].n + (path[i + 1].n - path[i].n) * t };
    }
    left -= L;
  }
  return { ...path[path.length - 1] };
}

function decorateSegmentGeometry(seg, zone, hemi) {
  const a = seg.path[0];
  const b = seg.path[seg.path.length - 1];
  const mid = segmentMidpoint(seg.path) ?? a;
  const pts = seg.path.map((g) => worldPoint(zone, hemi, g.e, g.n));
  seg.from = { ...pts[0] };
  seg.to = { ...pts[pts.length - 1] };
  const mll = utmToLatLon(zone, hemi, mid.e, mid.n);
  seg.mid = { lat: mll.lat, lon: mll.lon, e: mid.e, n: mid.n };
  seg.distanceM = polylineLength(seg.path);
  seg.lengthM = seg.distanceM;
  seg.points = pts;
  return seg;
}

/** Разбиение полилинии на однородные участки (surface + soilClass). */
function buildRouteSegments(grid, zone, hemi, env, fallbackSurface, sampleStepM = 5) {
  const pieces = [];
  for (let i = 0; i + 1 < grid.length; i++) {
    const a = grid[i], b = grid[i + 1];
    const L = Math.hypot(b.e - a.e, b.n - a.n);
    if (L <= 1e-9) continue;
    const n = Math.max(1, Math.ceil(L / sampleStepM));
    for (let k = 0; k < n; k++) {
      const t0 = k / n, t1 = (k + 1) / n;
      const p0 = { e: a.e + (b.e - a.e) * t0, n: a.n + (b.n - a.n) * t0 };
      const p1 = { e: a.e + (b.e - a.e) * t1, n: a.n + (b.n - a.n) * t1 };
      const tm = (t0 + t1) / 2;
      const m = { e: a.e + (b.e - a.e) * tm, n: a.n + (b.n - a.n) * tm };
      const ll = utmToLatLon(zone, hemi, m.e, m.n);
      const info = classifyPoint(ll.lat, ll.lon, env, fallbackSurface);
      let surface = info.surface;
      if (!surface || (!isHardSurface(surface) && !roadKindOfSurface(surface))) surface = info.soilClass ?? surface ?? "offroad";
      else if (isHardSurface(surface)) surface = "asphalt";
      else if (roadKindOfSurface(surface) === "dirt") surface = "dirt_road";
      else if (roadKindOfSurface(surface) === "firm") surface = "firm";
      pieces.push({
        p0, p1, surface, soilClass: info.soilClass,
        soilTrafficabilityNumeric: info.numeric,
        key: String(surface) + "|" + String(info.soilClass),
      });
    }
  }
  const segs = [];
  for (const pc of pieces) {
    const last = segs[segs.length - 1];
    if (last && last.key === pc.key) {
      last.path.push({ ...pc.p1 });
    } else {
      segs.push({
        key: pc.key, surface: pc.surface, soilClass: pc.soilClass,
        soilTrafficabilityNumeric: pc.soilTrafficabilityNumeric,
        path: [{ ...pc.p0 }, { ...pc.p1 }],
      });
    }
  }
  for (const s of segs) { delete s.key; decorateSegmentGeometry(s, zone, hemi); }
  return segs;
}

function segmentsFromLegacyRoute(route, env, unit) {
  const { zone, hemi, grid } = gridOfRoute(route);
  if (!grid.length) return { zone, hemi, segments: [] };
  const fallback = route.surface ?? null;
  const segs = buildRouteSegments(grid, zone, hemi, env ?? {}, fallback);
  return { zone, hemi, segments: segs };
}

function cloneSegment(seg) {
  return {
    ...seg,
    from: seg.from ? { ...seg.from } : seg.from,
    to: seg.to ? { ...seg.to } : seg.to,
    path: Array.isArray(seg.path) ? seg.path.map((p) => ({ ...p })) : seg.path,
    points: Array.isArray(seg.points) ? seg.points.map((p) => ({ ...p })) : seg.points,
  };
}

function pathOfSegment(seg, zone, hemi) {
  if (Array.isArray(seg.path) && seg.path.length) return seg.path.map((p) => ({ e: p.e, n: p.n }));
  const pts = Array.isArray(seg.points) && seg.points.length ? seg.points : [seg.from, seg.to].filter(Boolean);
  return pts.map((p) => toZoneGrid(normalizePositionUtm(p), zone, hemi));
}

function slicePathFrom(path, distAlong) {
  // остаток пути от точки на расстоянии distAlong
  if (distAlong <= 1e-9) return path.map((p) => ({ ...p }));
  let left = distAlong;
  for (let i = 0; i + 1 < path.length; i++) {
    const L = Math.hypot(path[i + 1].e - path[i].e, path[i + 1].n - path[i].n);
    if (left < L - 1e-9) {
      const t = L > 0 ? left / L : 0;
      const cur = { e: path[i].e + (path[i + 1].e - path[i].e) * t, n: path[i].n + (path[i + 1].n - path[i].n) * t };
      return [cur, ...path.slice(i + 1).map((p) => ({ ...p }))];
    }
    left -= L;
  }
  return [{ ...path[path.length - 1] }];
}

function slicePathTo(path, distAlong) {
  if (distAlong <= 1e-9) return [{ ...path[0] }];
  const out = [{ ...path[0] }];
  let left = distAlong;
  for (let i = 0; i + 1 < path.length; i++) {
    const L = Math.hypot(path[i + 1].e - path[i].e, path[i + 1].n - path[i].n);
    if (left < L - 1e-9) {
      const t = L > 0 ? left / L : 0;
      out.push({ e: path[i].e + (path[i + 1].e - path[i].e) * t, n: path[i].n + (path[i + 1].n - path[i].n) * t });
      return out;
    }
    out.push({ ...path[i + 1] });
    left -= L;
  }
  return out;
}

function boggingRngFor(unit, env, salt) {
  if (env.boggingRng && typeof env.boggingRng.next === "function") return env.boggingRng;
  if (env.rng && typeof env.rng.fork === "function") return env.rng.fork("bogging|" + salt);
  if (env.rng && typeof env.rng.next === "function") return env.rng;
  const seed = env.seed !== undefined ? env.seed : (unit?.seed ?? "bogging");
  return createRng(hashSeed(String(seed) + "|" + salt));
}

function applyUnitPosition(unit, position, bearing) {
  const prevPos = unit.position;
  if (prevPos && typeof prevPos === "object" && !Array.isArray(prevPos)) {
    unit.position = { ...prevPos, ...position, utm: { ...(prevPos.utm && typeof prevPos.utm === "object" ? prevPos.utm : {}), ...position.utm } };
  } else {
    unit.position = { ...position };
  }
  if (bearing !== null && bearing !== undefined) unit.bearingDeg = bearing;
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
  const hemi = resolveHemisphere(anchor);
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
