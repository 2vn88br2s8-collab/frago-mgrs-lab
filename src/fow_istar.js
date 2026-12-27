// Туман войны, обнаружение и ISTAR-зоны NAI/TAI на непрерывной метрической LOS (Волна B2).
//
// Объединяет сильные стороны двух версий:
//  - frago-mgrs-lab: непрерывная метрическая LOS src/physical_los.js (складки рельефа, застройка,
//    Beer-Lambert лес, кривизна Земли, силуэт по стойке, угловой размер и frontalAreaM2),
//    скрытность режимов манёвра src/maneuver_modes.js (detectabilityFactor), WGS-84/UTM/MGRS src/mgrs.js;
//  - wargamer-lab: приборы наблюдения (невооружённый глаз, бинокль, ПНВ, тепловизор), классы размера цели
//    (infantry/static/light_vehicle/afv/tank) с тепловыми бонусами, свет дня/сумерек/ночи, дымка/туман,
//    мультиспектральный (ИК) дым, демаскировка движением и стрельбой, окопанные позиции,
//    сектор наблюдения, штраф подавленному наблюдателю, сенсоры БпЛА EO/IR, Actual vs Known,
//    устаревание контактов (рост погрешности, переход в «последнее известное», снятие), зоны NAI/TAI.
//
// Чистый ES-модуль без DOM. Состояние JSON-сериализуемо. Случайность — только детерминированный
// src/rng.js (и только для погрешности положения контакта «suspected»). Без сеточной привязки.

import {
  toUtm, describePosition, distanceMeters, azimuthDeg, utmToLatLon, latitudeBand, utmToMgrs,
} from "./mgrs.js";
import {
  computeLineOfSight, targetAngularSize, targetSilhouette, observerEyeHeightM,
} from "./physical_los.js";
import { MANEUVER_MODES, getManeuverMode } from "./maneuver_modes.js";
import { createRng, hashSeed } from "./rng.js";

export const FOW_ISTAR_CONTRACT_VERSION = "1.0.0";
export const CONTACT_LEVELS = Object.freeze(["none", "suspected", "detected", "identified"]);
export const CONTACT_LEVEL_RU = Object.freeze({
  none: "нет контакта", suspected: "предполагаемый", detected: "обнаружен", identified: "опознан",
});

const EPS = 1e-9;
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const r3 = (v) => Math.round(v * 1000) / 1000;
const r4 = (v) => Math.round(v * 10000) / 10000;
const levelRank = (l) => Math.max(0, CONTACT_LEVELS.indexOf(l));
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

// ------------------------------------------------------------------ стороны и позиции

const SIDE_ALIASES = Object.freeze({
  zsu: "zsu", всу: "zsu", зсу: "zsu", ua: "zsu", friendly: "zsu", blue: "zsu",
  rf: "rf", рф: "rf", hostile: "rf", red: "rf",
});

export function normalizeSide(side) {
  const k = String(side ?? "").trim().toLowerCase();
  const s = SIDE_ALIASES[k];
  if (!s) throw new RangeError("Unknown side: " + side);
  return s;
}
export function otherSide(side) { return normalizeSide(side) === "zsu" ? "rf" : "zsu"; }

function unitPos(u) {
  if (!u) throw new TypeError("unit required");
  if (u.position !== undefined && u.position !== null) return u.position;
  if (typeof u.mgrs === "string") return u.mgrs;
  if (typeof u.lat === "number" && typeof u.lon === "number") return { lat: u.lat, lon: u.lon };
  if (u.pos) return u.pos;
  if (typeof u.eastingM === "number") return u;
  throw new TypeError("unit position required");
}

/** Позиция в любом формате -> { lat, lon, utm:{zone, hemisphere, eastingM, northingM}, mgrs } (MGRS 1 м). */
export function worldPosition(pos) {
  let p = pos;
  if (p && typeof p === "object" && !p.utm && !p.pose && typeof p.easting === "number"
      && typeof p.northing === "number" && p.zone !== undefined && typeof p.eastingM !== "number") {
    p = { zone: p.zone, hemisphere: p.hemisphere ?? "N", eastingM: p.easting, northingM: p.northing };
  }
  if (p && typeof p === "object" && !p.utm && !p.pose && typeof p.mgrs !== "string" && typeof p.lat !== "number"
      && typeof p.eastingM !== "number" && p.position) {
    return worldPosition(p.position);
  }
  const u = toUtm(p);
  const hemi = u.hemisphere ?? "N";
  const ll = utmToLatLon(u.zone, hemi, u.eastingM, u.northingM);
  const band = latitudeBand(ll.lat);
  return {
    lat: ll.lat,
    lon: ll.lon,
    utm: { zone: u.zone, hemisphere: hemi, eastingM: u.eastingM, northingM: u.northingM },
    mgrs: utmToMgrs({ zone: u.zone, hemisphere: hemi, eastingM: u.eastingM, northingM: u.northingM, band }, 1),
  };
}

function enOf(pos) {
  const u = toUtm(pos && typeof pos === "object" && pos.position && !pos.utm && !pos.mgrs && typeof pos.lat !== "number" ? pos.position : pos);
  return { e: u.eastingM, n: u.northingM, zone: u.zone, hemisphere: u.hemisphere ?? "N" };
}

function isAliveUnit(u) {
  if (!u) return false;
  if (u.alive === false || u.destroyed === true) return false;
  if (Array.isArray(u.soldiers) && u.soldiers.length > 0) {
    return u.soldiers.some((s) => s && s.alive !== false && s.statuses?.casualtyStatus !== "dead" && s.status !== "dead");
  }
  return true;
}

function aliveCount(u) {
  if (!Array.isArray(u?.soldiers)) return null;
  return u.soldiers.filter((s) => s && s.alive !== false && s.statuses?.casualtyStatus !== "dead" && s.status !== "dead").length;
}

// ------------------------------------------------------------------ приборы наблюдения

/**
 * Приборы наблюдения. magnification — кратность (увеличивает воспринимаемый угловой размер),
 * maxRangeM — паспортная дальность обнаружения человека, light — множитель по освещённости,
 * atmosphereK — восприимчивость к атмосферному ослаблению (туман/осадки), smokeExtinctionMult —
 * множитель экстинкции дыма, forestExtinctionMult — множитель экстинкции леса (тепловизор частично
 * видит тепло сквозь лёгкую растительность), foliageGain — частичное снятие маскировки растительностью.
 */
export const OPTICS_DEVICES = Object.freeze({
  naked_eye: Object.freeze({
    id: "naked_eye", labelRu: "невооружённый глаз", band: "visual", magnification: 1.0, maxRangeM: 1500,
    light: Object.freeze({ day: 1.0, dawn: 0.6, dusk: 0.6, night: 0.22 }),
    atmosphereK: 1.0, smokeExtinctionMult: 1.0, forestExtinctionMult: 1.0, foliageGain: 0,
  }),
  binoculars: Object.freeze({
    id: "binoculars", labelRu: "бинокль / дневная оптика", band: "visual", magnification: 7.0, maxRangeM: 4000,
    light: Object.freeze({ day: 1.0, dawn: 0.55, dusk: 0.55, night: 0.15 }),
    atmosphereK: 1.0, smokeExtinctionMult: 1.0, forestExtinctionMult: 1.0, foliageGain: 0,
  }),
  nvg: Object.freeze({
    id: "nvg", labelRu: "ПНВ", band: "nvg", magnification: 1.0, maxRangeM: 600,
    light: Object.freeze({ day: 0.8, dawn: 0.85, dusk: 0.85, night: 0.8 }),
    atmosphereK: 1.15, smokeExtinctionMult: 1.2, forestExtinctionMult: 1.0, foliageGain: 0,
  }),
  thermal: Object.freeze({
    id: "thermal", labelRu: "тепловизор", band: "thermal", magnification: 4.0, maxRangeM: 3000,
    light: Object.freeze({ day: 0.95, dawn: 1.0, dusk: 1.0, night: 1.0 }),
    atmosphereK: 0.45, smokeExtinctionMult: 0.025, forestExtinctionMult: 0.6, foliageGain: 0.35,
  }),
  uav_eo: Object.freeze({
    id: "uav_eo", labelRu: "БпЛА, дневная EO-камера", band: "visual", magnification: 10.0, maxRangeM: 3000,
    light: Object.freeze({ day: 1.0, dawn: 0.45, dusk: 0.45, night: 0.05 }),
    atmosphereK: 1.0, smokeExtinctionMult: 1.0, forestExtinctionMult: 1.0, foliageGain: 0, aerial: true,
  }),
  uav_thermal: Object.freeze({
    id: "uav_thermal", labelRu: "БпЛА, тепловизор", band: "thermal", magnification: 6.0, maxRangeM: 2500,
    light: Object.freeze({ day: 0.95, dawn: 1.0, dusk: 1.0, night: 1.05 }),
    atmosphereK: 0.45, smokeExtinctionMult: 0.025, forestExtinctionMult: 0.6, foliageGain: 0.35, aerial: true,
  }),
});

const OPTIC_ALIASES = Object.freeze({
  naked_eye: "naked_eye", unaided: "naked_eye", eye: "naked_eye", none: "naked_eye", "глаз": "naked_eye",
  binoculars: "binoculars", binocular: "binoculars", bino: "binoculars", dayoptics: "binoculars", day_optics: "binoculars",
  optics_day: "binoculars", rangefinder: "binoculars", "бинокль": "binoculars",
  nvg: "nvg", nightvision: "nvg", night_vision: "nvg", pnv: "nvg", pvs: "nvg", optics_nvg: "nvg", "пнв": "nvg",
  thermal: "thermal", flir: "thermal", ti: "thermal", thermalsight: "thermal", thermal_sight: "thermal", tpv: "thermal",
  optics_thermal: "thermal", "тепловизор": "thermal",
  uav_eo: "uav_eo", day_eo: "uav_eo", eo: "uav_eo", uav_day_eo: "uav_eo",
  uav_thermal: "uav_thermal", uav_ir: "uav_thermal", uav_flir: "uav_thermal",
});

function opticIdOf(tok) {
  if (tok && typeof tok === "object") tok = tok.id ?? tok.type ?? tok.kind;
  if (tok === undefined || tok === null) return null;
  return OPTIC_ALIASES[String(tok).toLowerCase().trim()] ?? null;
}

export function isUav(u) {
  if (!u) return false;
  if (u.isUav === true || u.uav === true) return true;
  const k = String(u.kind ?? u.unitKind ?? u.category ?? "").toLowerCase();
  if (k === "uav" || k === "drone" || k === "бпла") return true;
  return typeof u.altitudeM === "number" && u.altitudeM > 0 && /uav|drone|orlan|орлан|mavic|лелека|shark|фурія|furia/i.test(String(u.type ?? u.systemId ?? ""));
}

/** Набор доступных приборов наблюдателя (всегда включает невооружённый глаз, если не задан явный список). */
export function observerOpticsList(observer = {}) {
  const out = [];
  const add = (id) => { if (id && !out.includes(id)) out.push(id); };
  const uav = isUav(observer);
  const srcs = [observer.optic, observer.optics, observer.sensors];
  let explicitEmpty = false;
  for (const src of srcs) {
    if (src === undefined || src === null) continue;
    if (Array.isArray(src)) {
      if (src.length === 0) explicitEmpty = true;
      for (const it of src) if (!(it && typeof it === "object" && it.enabled === false)) add(opticIdOf(it));
    } else if (typeof src === "object") {
      for (const [k, v] of Object.entries(src)) if (v) add(opticIdOf(k));
    } else add(opticIdOf(src));
  }
  if (uav) {
    const mapped = out.map((id) => (id === "thermal" ? "uav_thermal" : (id === "naked_eye" || id === "binoculars" || id === "nvg" ? "uav_eo" : id)));
    out.length = 0;
    mapped.forEach(add);
    if (out.length === 0) { add("uav_eo"); if (observer.thermal !== false && observer.hasThermal !== false) add("uav_thermal"); }
    return out;
  }
  if (out.length === 0 && !explicitEmpty) add("naked_eye");
  if (!out.includes("naked_eye") && observer.nakedEye !== false) add("naked_eye");
  return out;
}

// ------------------------------------------------------------------ цель: класс, профиль, стойка

export const TARGET_SIZE_CLASSES = Object.freeze({
  infantry: Object.freeze({ id: "infantry", labelRu: "пехота", broadClass: "infantry", broadClassRu: "пехота", visualFactor: 1.0, thermalFactor: 0.95, engineHeatBonus: 0, isVehicle: false, profileId: "soldier" }),
  static: Object.freeze({ id: "static", labelRu: "огневая позиция / артиллерия", broadClass: "static", broadClassRu: "огневая позиция", visualFactor: 1.06, thermalFactor: 1.04, engineHeatBonus: 0.05, isVehicle: false, profileId: "d30" }),
  light_vehicle: Object.freeze({ id: "light_vehicle", labelRu: "лёгкая техника", broadClass: "vehicle", broadClassRu: "техника", visualFactor: 1.12, thermalFactor: 1.18, engineHeatBonus: 0.12, isVehicle: true, profileId: "ural_4320" }),
  afv: Object.freeze({ id: "afv", labelRu: "ББМ (БТР / БМП)", broadClass: "armored", broadClassRu: "бронетехника", visualFactor: 1.2, thermalFactor: 1.28, engineHeatBonus: 0.18, isVehicle: true, profileId: "bmp2" }),
  tank: Object.freeze({ id: "tank", labelRu: "танк", broadClass: "armored", broadClassRu: "бронетехника", visualFactor: 1.35, thermalFactor: 1.45, engineHeatBonus: 0.25, isVehicle: true, profileId: "t72b" }),
});

const TANK_RE = /(^|[^a-z])(tank|mbt|t-?64|t-?72|t-?80|t-?90|leopard|abrams|challenger)/i;
const AFV_RE = /(mech|afv|ifv|apc|btr|bmp|bmd|brm|brdm|mt-?lb|bradley|stryker|cv90|marder|spg|2s1|2s3|2s19|armou?red)/i;
const LIGHT_RE = /(light_vehicle|truck|jeep|pickup|ural|kamaz|gaz|uaz|humvee|hmmwv|tigr|tiger|kozak|novator|car|van)/i;
const STATIC_RE = /(static|artillery|arty|howitzer|d-?30|mortar|radar|sam|buk|osa|tor|emplacement|battery)/i;

export function classifyTargetSize(t) {
  if (!t || typeof t !== "object") return "infantry";
  const ex = t.sizeClass ?? t.silhouette;
  if (typeof ex === "string" && TARGET_SIZE_CLASSES[ex]) return ex;
  const pid = String(t.profileId ?? t.vehicleProfileId ?? "").toLowerCase();
  if (pid === "t72b") return "tank";
  if (pid === "bmp2" || pid === "btr80") return "afv";
  if (pid === "ural_4320") return "light_vehicle";
  if (pid === "d30") return "static";
  const tokens = [t.type, t.symbol, t.vehicleType, t.class, t.kind, t.name, pid].filter(Boolean).join(" ");
  if (TANK_RE.test(tokens)) return "tank";
  if (AFV_RE.test(tokens)) return "afv";
  if (LIGHT_RE.test(tokens)) return "light_vehicle";
  if (STATIC_RE.test(tokens)) return "static";
  if (t.kind === "vehicle" || t.mobility === "vehicle") return "afv";
  return "infantry";
}

function targetProfileId(t, sizeClass) {
  const pid = t.profileId ?? t.vehicleProfileId;
  if (typeof pid === "string" && pid) return pid;
  return TARGET_SIZE_CLASSES[sizeClass].profileId;
}

function targetStance(t, sizeClass) {
  if (t.dugIn === true || t.entrenched === true) return "dug_in";
  const s = t.stance ?? t.posture;
  if (typeof s === "string") return s;
  if (Array.isArray(t.soldiers) && t.soldiers.length && !TARGET_SIZE_CLASSES[sizeClass].isVehicle) {
    const counts = {};
    for (const so of t.soldiers) {
      const st = so?.posture ?? so?.stance;
      if (st) counts[st] = (counts[st] ?? 0) + 1;
    }
    const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    if (best) return best[0];
  }
  return TARGET_SIZE_CLASSES[sizeClass].isVehicle || sizeClass === "static" ? "mounted" : "standing";
}

function isMoving(t) {
  if (t.moving === true || t.isMoving === true) return true;
  const m = t.movedThisTurn;
  return m === true || m === "open" || m === "covert";
}
function isFiring(t) { return t.firing === true || t.firedThisTurn === true || t.fired === true; }

function maneuverFactor(t) {
  const m = t.maneuverMode ?? t.movementMode ?? t.mode;
  if (m === undefined || m === null) {
    if (t.movedThisTurn === "covert") return { mode: "stealth", factor: MANEUVER_MODES.stealth.detectabilityFactor };
    if (t.movedThisTurn === "open") return { mode: "fast", factor: MANEUVER_MODES.fast.detectabilityFactor };
    return { mode: null, factor: 1 };
  }
  try {
    const mm = getManeuverMode(m);
    return { mode: mm.id, factor: mm.detectabilityFactor };
  } catch {
    return { mode: null, factor: 1 };
  }
}

// ------------------------------------------------------------------ условия: свет, погода, видимость

const LIGHT_ALIASES = Object.freeze({
  day: "day", день: "day", daylight: "day",
  dusk: "dusk", сумерки: "dusk", twilight: "dusk", evening: "dusk",
  dawn: "dawn", рассвет: "dawn", morning_twilight: "dawn",
  night: "night", ночь: "night",
});
export function normalizeLight(l) {
  if (l === undefined || l === null) return "day";
  return LIGHT_ALIASES[String(l).toLowerCase().trim()] ?? "day";
}

const WEATHER_ALIASES = Object.freeze({
  clear: "clear", ясно: "clear", fair: "clear",
  overcast: "overcast", облачно: "overcast", cloudy: "overcast",
  rain: "rain", дождь: "rain",
  fog: "fog", туман: "fog",
  snow: "snow", снег: "snow",
  storm: "storm", гроза: "storm", ливень: "storm",
  haze: "haze", дымка: "haze", mist: "mist",
});
/** defaultVisibilityM и атмосферная экстинкция (1/м) по типу погоды. */
export const WEATHER_TABLE = Object.freeze({
  clear: Object.freeze({ defaultVisibilityM: 20000, precipThermalK: 1.0 }),
  overcast: Object.freeze({ defaultVisibilityM: 15000, precipThermalK: 1.0 }),
  haze: Object.freeze({ defaultVisibilityM: 8000, precipThermalK: 1.0 }),
  mist: Object.freeze({ defaultVisibilityM: 3000, precipThermalK: 0.97 }),
  rain: Object.freeze({ defaultVisibilityM: 6000, precipThermalK: 0.85 }),
  snow: Object.freeze({ defaultVisibilityM: 3000, precipThermalK: 0.85 }),
  storm: Object.freeze({ defaultVisibilityM: 2000, precipThermalK: 0.72 }),
  fog: Object.freeze({ defaultVisibilityM: 500, precipThermalK: 0.9 }),
});

export function resolveConditions(env = {}) {
  const light = normalizeLight(env.light ?? env.timeOfDay ?? env.illumination);
  const wRaw = typeof env.weather === "object" && env.weather ? (env.weather.kind ?? env.weather.type) : env.weather;
  const weather = WEATHER_ALIASES[String(wRaw ?? "clear").toLowerCase().trim()] ?? "clear";
  const wt = WEATHER_TABLE[weather];
  const visRaw = env.visibilityM ?? (typeof env.weather === "object" ? env.weather?.visibilityM : undefined);
  const visibilityM = typeof visRaw === "number" && visRaw > 0 ? visRaw : wt.defaultVisibilityM;
  // Метеорологическая дальность видимости: контраст 2 % -> экстинкция 3.912 / V.
  const extinctionPerM = 3.912 / visibilityM;
  return { light, weather, visibilityM, extinctionPerM, precipThermalK: wt.precipThermalK, illuminated: !!env.illuminated };
}

// ------------------------------------------------------------------ дым

function smokeIsThermalBlocking(c) {
  return c.blocksThermal === true || c.multispectral === true || c.irBlocking === true
    || ["multispectral", "ir", "thermal"].includes(String(c.kind ?? c.type ?? "").toLowerCase());
}

/** Длина хорды отрезка [A,B] внутри круга (в метрах UTM). */
export function segmentCircleChordM(a, b, c, radiusM) {
  const dx = b.e - a.e; const dy = b.n - a.n;
  const L = Math.hypot(dx, dy);
  if (L < EPS) return Math.hypot(a.e - c.e, a.n - c.n) <= radiusM ? 0 : 0;
  const fx = a.e - c.e; const fy = a.n - c.n;
  const A = dx * dx + dy * dy;
  const B = 2 * (fx * dx + fy * dy);
  const C = fx * fx + fy * fy - radiusM * radiusM;
  const disc = B * B - 4 * A * C;
  if (disc <= 0) return 0;
  const sq = Math.sqrt(disc);
  let t0 = (-B - sq) / (2 * A);
  let t1 = (-B + sq) / (2 * A);
  t0 = Math.max(0, t0); t1 = Math.min(1, t1);
  return t1 > t0 ? (t1 - t0) * L : 0;
}

const SMOKE_BASE_EXTINCTION_PER_M = 0.12;

/**
 * Пропускание дымовых завес вдоль луча для заданного прибора.
 * cloud: { center | centerMgrs | position | mgrs, radiusM, density (0..1+, default 1), opacity, blocksThermal, extinctionPerM }
 */
export function smokeTransmittanceAlong(observerPos, targetPos, smokeClouds, optic) {
  const dev = typeof optic === "string" ? OPTICS_DEVICES[opticIdOf(optic) ?? "naked_eye"] : (optic ?? OPTICS_DEVICES.naked_eye);
  const res = { transmittance: 1, visualOpticalDepth: 0, thermalOpticalDepth: 0, cloudsCrossed: 0, pathInSmokeM: 0, multispectralCrossed: false };
  if (!Array.isArray(smokeClouds) || smokeClouds.length === 0) return res;
  const a = enOf(observerPos); const b = enOf(targetPos);
  let od = 0;
  for (const c of smokeClouds) {
    if (!c || c.active === false) continue;
    const cp = c.center ?? c.centerMgrs ?? c.position ?? c.mgrs ?? c;
    let ce;
    try { ce = enOf(cp); } catch { continue; }
    const r = typeof c.radiusM === "number" ? c.radiusM : 50;
    if (!(r > 0)) continue;
    const chord = segmentCircleChordM(a, b, ce, r);
    if (chord <= 0) continue;
    let dens = typeof c.density === "number" ? c.density : 1;
    if (typeof c.opacity === "number") dens *= clamp(c.opacity, 0, 1) >= 1 ? 1 : -Math.log(Math.max(1e-6, 1 - clamp(c.opacity, 0, 0.999999)));
    const ext = (typeof c.extinctionPerM === "number" ? c.extinctionPerM : SMOKE_BASE_EXTINCTION_PER_M) * Math.max(0, dens);
    const thermalBlocking = smokeIsThermalBlocking(c);
    res.cloudsCrossed += 1;
    res.pathInSmokeM += chord;
    res.visualOpticalDepth += ext * chord;
    if (thermalBlocking) { res.thermalOpticalDepth += ext * chord; res.multispectralCrossed = true; }
    od += ext * chord * (dev.band === "thermal" ? (thermalBlocking ? 1.0 : dev.smokeExtinctionMult) : dev.smokeExtinctionMult);
  }
  res.transmittance = Math.exp(-od);
  return res;
}

// ------------------------------------------------------------------ LOS с рельефом

function losTerrainFor(observer, target, env) {
  if (typeof env.terrainBetween === "function") return env.terrainBetween(observer, target);
  if (env.terrain !== undefined) return env.terrain;
  if (typeof env.elevationAt === "function") {
    const a = enOf(unitPos(observer)); const b = enOf(unitPos(target));
    const D = Math.hypot(b.e - a.e, b.n - a.n);
    return { elevationAt: (x) => env.elevationAt(a.e + (b.e - a.e) * (x / D), a.n + (b.n - a.n) * (x / D)) };
  }
  return undefined;
}

function observerEye(observer) {
  if (typeof observer.eyeHeightM === "number") return observer.eyeHeightM;
  if (isUav(observer)) return typeof observer.altitudeM === "number" ? observer.altitudeM : 100;
  const pid = observer.profileId ?? observer.vehicleProfileId;
  try {
    return observerEyeHeightM({ profileId: pid ?? "soldier", stance: observer.stance ?? observer.posture ?? (observer.dugIn ? "dug_in" : undefined) });
  } catch {
    return 1.6;
  }
}

// ------------------------------------------------------------------ обнаружение пары

export const DETECTION_THRESHOLDS = Object.freeze({ suspected: 0.15, detected: 0.35, identified: 0.65 });
const REF_ANGULAR_MRAD = 1.0;
const REF_FRONTAL_AREA_M2 = 0.75;
const SUPPRESSED_OBSERVER_K = 0.5;

function sectorFactor(observer, targetAz) {
  const facing = observer.facingDeg ?? observer.observe?.azimuthDeg ?? observer.observe?.azimuth;
  if (typeof facing !== "number") return { inside: true, factor: 1, widthDeg: 360 };
  const observe = !!observer.observe;
  const movedOpen = observer.movedThisTurn === "open" || observer.maneuverMode === "fast";
  const width = observer.observe?.widthDeg ?? observer.sectorWidthDeg ?? (observe ? 60 : movedOpen ? 90 : 120);
  let diff = Math.abs(((targetAz - facing) % 360 + 540) % 360 - 180);
  const inside = diff <= width / 2 + 1e-9;
  const factor = inside ? (observe ? 1.25 : 1) : (movedOpen ? 0.35 : 0.5);
  return { inside, factor, widthDeg: width, offsetDeg: diff };
}

function levelForScore(score) {
  if (score >= DETECTION_THRESHOLDS.identified) return "identified";
  if (score >= DETECTION_THRESHOLDS.detected) return "detected";
  if (score >= DETECTION_THRESHOLDS.suspected) return "suspected";
  return "none";
}

/**
 * Оценка обнаружения цели наблюдателем по непрерывной метрической LOS.
 * rng (необязательно) — детерминированный ГПСЧ; используется только при env.stochastic === true.
 */
export function evaluateDetection(observer, target, env = {}, rng = null) {
  const oPos = unitPos(observer);
  const tPos = unitPos(target);
  const distanceM = distanceMeters(oPos, tPos);
  const cond = resolveConditions(env);
  const sizeClass = classifyTargetSize(target);
  const sizeProf = TARGET_SIZE_CLASSES[sizeClass];
  const tProfileId = targetProfileId(target, sizeClass);
  const stance = targetStance(target, sizeClass);

  const result = {
    observerId: observer.id ?? null,
    targetId: target.id ?? null,
    canSee: false,
    hasLOS: false,
    distanceM,
    angularMrad: 0,
    frontalAreaM2: 0,
    transmittance: 0,
    smokeTransmittance: 1,
    detectionScore: 0,
    probability: 0,
    level: "none",
    opticUsed: null,
    targetSizeClass: sizeClass,
    targetStance: stance,
    light: cond.light,
    weather: cond.weather,
    visibilityM: cond.visibilityM,
    reason: null,
    factors: {},
    perOptic: {},
  };
  if (!(distanceM > 0.5)) {
    result.hasLOS = true; result.canSee = true; result.detectionScore = 1; result.probability = 1; result.level = "identified";
    result.reason = "цель вплотную";
    return result;
  }

  const terrain = losTerrainFor(observer, target, env);
  let los;
  try {
    los = computeLineOfSight({
      observer: oPos,
      target: tPos,
      observerEyeHeightM: observerEye(observer),
      targetProfileId: tProfileId,
      targetStance: stance,
      terrain,
      obstacles: env.obstacles,
      earthCurvature: env.earthCurvature ?? distanceM > 3000,
      refractionK: env.refractionK,
      sampleStepM: env.sampleStepM,
    });
  } catch (e) {
    result.reason = "LOS не рассчитана: " + e.message;
    return result;
  }
  result.hasLOS = !!los.geometricLOS;
  result.visibleFraction = los.visibleFraction;
  result.forestTransmittance = los.transmittance;
  result.blockingPoint = los.blockingPoint;
  const ang = targetAngularSize({
    distanceM, profileId: tProfileId, stance, aspectDeg: target.aspectDeg ?? 0,
    visibleFraction: los.visibleFraction, transmittance: 1,
  });
  result.angularMrad = ang.angularHeightMrad;
  result.frontalAreaM2 = ang.frontalAreaM2;
  result.effectiveAreaM2 = ang.effectiveAreaM2;

  if (!los.geometricLOS) {
    result.reason = "линия перекрыта рельефом или застройкой";
    result.opticUsed = observerOpticsList(observer)[0] ?? "naked_eye";
    return result;
  }

  const moving = isMoving(target);
  const firing = isFiring(target);
  const dugIn = stance === "dug_in" || target.dugIn === true;
  const camouflaged = target.camouflaged === true;
  const man = maneuverFactor(target);
  const inForest = (los.forestPathM ?? 0) > 0 || target.inForest === true;
  const az = azimuthDeg(oPos, tPos);
  const sector = sectorFactor(observer, az);
  const suppressed = observer.suppressed === true || observer.moraleState === "suppressed";
  const obsK = suppressed ? SUPPRESSED_OBSERVER_K : 1;
  const illum = cond.illuminated && cond.light === "night";

  const optics = observerOpticsList(observer);
  let best = null;
  for (const oid of optics) {
    const dev = OPTICS_DEVICES[oid];
    const thermal = dev.band === "thermal";
    // Лес: Beer-Lambert из physical_los; тепловизор — пониженная экстинкция и частичное снятие маскировки.
    const forestT = thermal ? Math.pow(los.transmittance, dev.forestExtinctionMult) : los.transmittance;
    const smoke = smokeTransmittanceAlong(oPos, tPos, env.smokeClouds, dev);
    const atmos = Math.exp(-cond.extinctionPerM * distanceM * dev.atmosphereK) * (thermal ? cond.precipThermalK : 1);
    let lightK = dev.light[cond.light] ?? 1;
    if (illum && dev.band === "visual") lightK = Math.max(lightK, 0.55);
    const perceived = ang.angularHeightMrad * dev.magnification;
    const angularScore = perceived / (perceived + REF_ANGULAR_MRAD);
    const rangeK = clamp(1 - 0.7 * (distanceM / (dev.maxRangeM * Math.max(0.05, lightK))), 0, 1);
    const areaK = clamp(Math.sqrt(Math.max(ang.frontalAreaM2, 0.01) / REF_FRONTAL_AREA_M2), 0.5, 2.2);
    let sizeK = thermal ? sizeProf.thermalFactor : sizeProf.visualFactor;
    if (thermal && sizeProf.isVehicle && (moving || firing)) sizeK += sizeProf.engineHeatBonus * 0.5;
    if (thermal && !sizeProf.isVehicle && firing) sizeK += 0.08;
    // Демаскировка: движение, стрельба (вспышка/дым/звук), скрытность режима манёвра.
    let signature = man.factor;
    if (moving) signature *= thermal ? 1.3 : 1.25;
    if (firing) signature *= thermal ? 1.7 : (cond.light === "night" || cond.light === "dusk" || cond.light === "dawn" ? 2.4 : 1.6);
    if (dugIn && !moving) signature *= thermal ? 0.85 : 0.7;
    if (camouflaged) signature *= thermal ? 0.88 : 0.75;
    if (inForest && dev.foliageGain > 0) signature *= 1 + dev.foliageGain * 0.5;
    const foliageForest = inForest && !thermal ? 0.9 : 1;
    const transmittance = forestT * smoke.transmittance;
    const score = clamp(
      angularScore * rangeK * areaK * sizeK * signature * transmittance * atmos * lightK * sector.factor * obsK * foliageForest,
      0, 1,
    );
    const entry = {
      optic: oid, labelRu: dev.labelRu, score: r4(score), forestTransmittance: r4(forestT),
      smokeTransmittance: r4(smoke.transmittance), atmosphereTransmittance: r4(atmos), lightK: r4(lightK),
      angularScore: r4(angularScore), rangeK: r4(rangeK), areaK: r4(areaK), sizeK: r4(sizeK), signatureK: r4(signature),
      perceivedAngularMrad: r4(perceived), smokePathM: r3(smoke.pathInSmokeM), smokeMultispectral: smoke.multispectralCrossed,
    };
    result.perOptic[oid] = entry;
    if (!best || entry.score > best.score + 1e-9) best = entry;
  }

  const forestBlocksAll = los.forestBlocked && (!best || best.forestTransmittance < 0.05);
  let score = best ? best.score : 0;
  if (forestBlocksAll) score = 0;
  result.opticUsed = best?.optic ?? null;
  result.transmittance = best ? r4(best.forestTransmittance * best.smokeTransmittance) : 0;
  result.smokeTransmittance = best ? best.smokeTransmittance : 1;
  result.detectionScore = r4(score);
  result.probability = r4(score);
  result.factors = {
    visibleFraction: r4(los.visibleFraction),
    forestPathM: r3(los.forestPathM ?? 0),
    forestTransmittance: best?.forestTransmittance ?? r4(los.transmittance),
    smokeTransmittance: best?.smokeTransmittance ?? 1,
    atmosphereTransmittance: best?.atmosphereTransmittance ?? 1,
    lightK: best?.lightK ?? 1,
    angularScore: best?.angularScore ?? 0,
    rangeK: best?.rangeK ?? 0,
    areaK: best?.areaK ?? 0,
    sizeK: best?.sizeK ?? 1,
    signatureK: best?.signatureK ?? 1,
    maneuverMode: man.mode,
    maneuverDetectability: man.factor,
    moving, firing, dugIn, camouflaged,
    sector,
    observerK: obsK,
  };
  let level = levelForScore(score);
  if (env.stochastic === true && rng && typeof rng.next === "function" && level !== "none") {
    const roll = rng.next();
    result.roll = r4(roll);
    if (roll > score) level = "none";
  }
  result.level = level;
  result.canSee = level !== "none";
  result.hasLOS = !forestBlocksAll;
  if (!result.canSee) {
    result.reason = forestBlocksAll ? "лес перекрыл линию видимости"
      : (best && best.smokeTransmittance < 0.05 ? "дымовая завеса перекрыла обзор" : "оценка обнаружения ниже порога");
  }
  return result;
}

export const computeDetectionScore = evaluateDetection;

// ------------------------------------------------------------------ состояние разведки

export function createIntelState(opts = {}) {
  return {
    schema: "frago-mgrs-fow-istar-v1",
    version: FOW_ISTAR_CONTRACT_VERSION,
    seed: opts.seed ?? 1,
    turn: opts.turn ?? 0,
    contacts: { zsu: {}, rf: {} },
    nextContactSeq: { zsu: 1, rf: 1 },
    zones: [],
    zonePresence: {},
    triggers: [],
    logEntries: [],
    expiredContacts: [],
  };
}

function intelOf(state) {
  if (state && state.intel && typeof state.intel === "object" && state.intel.contacts) return state.intel;
  return state;
}
function unitsOf(state, env = {}) {
  if (Array.isArray(env.units)) return env.units;
  if (Array.isArray(state?.units)) return state.units;
  if (Array.isArray(state?.actual?.units)) return state.actual.units;
  return [];
}

export const DECAY_DEFAULTS = Object.freeze({
  degradeEveryTurns: 2,
  expireAfterTurns: 8,
  confidenceDecayPerTurn: 0.12,
  uncertaintyGrowthPerTurnM: 40,
  baseUncertaintyM: Object.freeze({ suspected: 120, detected: 20, identified: 3 }),
});

function decayCfg(env = {}) { return { ...DECAY_DEFAULTS, ...(env.decay ?? {}) }; }

function degradeLevel(observedLevel, age, cfg) {
  let rank = levelRank(observedLevel);
  rank -= Math.floor(age / cfg.degradeEveryTurns);
  if (age >= cfg.expireAfterTurns) rank = 0;
  return CONTACT_LEVELS[Math.max(0, rank)];
}

/** Детерминированная погрешность положения: направление и доля радиуса из ГПСЧ src/rng.js. */
function jitterPosition(truePos, radiusM, seedParts) {
  const truth = worldPosition(truePos);
  if (!(radiusM > 0)) return { position: truth, offsetM: 0 };
  const rng = createRng(hashSeed(seedParts.join("|")));
  const ang = rng.next() * 2 * Math.PI;
  const frac = 0.35 + 0.65 * rng.next();
  const d = radiusM * frac;
  const e = truth.utm.eastingM + d * Math.sin(ang);
  const n = truth.utm.northingM + d * Math.cos(ang);
  return {
    position: worldPosition({ zone: truth.utm.zone, hemisphere: truth.utm.hemisphere, eastingM: e, northingM: n }),
    offsetM: d,
  };
}

function contactSnapshotDetails(t, sizeClass) {
  const sp = TARGET_SIZE_CLASSES[sizeClass];
  return {
    reportedClass: sp.broadClass,
    reportedClassRu: sp.broadClassRu,
    reportedSizeClass: sizeClass,
    reportedType: t.type ?? t.profileId ?? t.kind ?? (sp.isVehicle ? "vehicle" : "infantry"),
    reportedName: t.name ?? null,
    reportedAliveCount: aliveCount(t),
    reportedSoldierCount: Array.isArray(t.soldiers) ? t.soldiers.length : null,
    reportedStance: targetStance(t, sizeClass),
    reportedStatus: {
      moving: isMoving(t), firing: isFiring(t), dugIn: t.dugIn === true || targetStance(t, sizeClass) === "dug_in",
      suppression: typeof t.suppression === "number" ? t.suppression : null,
      moraleState: t.moraleState ?? null,
    },
    reportedSoldiers: Array.isArray(t.soldiers)
      ? t.soldiers.map((s) => ({ id: s.id ?? null, billetId: s.billetId ?? s.role ?? null, alive: s.alive !== false && s.statuses?.casualtyStatus !== "dead", posture: s.posture ?? s.stance ?? null }))
      : null,
  };
}

function applyObservation(intel, side, target, obs, turn, cfg) {
  const store = intel.contacts[side];
  const key = String(target.id);
  let c = store[key];
  const sizeClass = classifyTargetSize(target);
  if (!c) {
    c = { contactId: "C-" + side + "-" + intel.nextContactSeq[side]++, targetId: key, side, firstSeenTurn: turn };
    store[key] = c;
  }
  const lvl = obs.level;
  const base = cfg.baseUncertaintyM[lvl] ?? 100;
  const unc = lvl === "identified" ? base : base * (1.25 - 0.5 * clamp(obs.score, 0, 1));
  const truth = worldPosition(unitPos(target));
  let est = truth;
  if (lvl !== "identified") {
    est = jitterPosition(unitPos(target), unc, [String(intel.seed), side, key, String(turn), lvl]).position;
  }
  Object.assign(c, {
    targetSide: target.side ?? otherSide(side),
    observedLevel: lvl,
    level: lvl,
    bestScore: r4(obs.score),
    lastSeenTurn: turn,
    ageTurns: 0,
    confidence: r3(clamp(0.4 + 0.6 * obs.score, 0.3, 1)),
    baseUncertaintyM: r3(unc),
    uncertaintyRadiusM: r3(unc),
    estimatedPosition: est,
    lastSeenBy: obs.by.slice(),
    opticUsed: obs.opticUsed ?? null,
    distanceM: obs.distanceM !== undefined ? r3(obs.distanceM) : null,
    stale: false,
    expired: false,
    ...contactSnapshotDetails(target, sizeClass),
  });
  // Внутренняя привязка (не выдаётся в проекцию suspected/detected).
  c._truthAtLastSeen = truth;
  return c;
}

function ageContact(intel, side, c, turn, cfg) {
  const age = Math.max(0, turn - c.lastSeenTurn);
  c.ageTurns = age;
  if (age === 0) return;
  const lvl = degradeLevel(c.observedLevel, age, cfg);
  c.level = lvl;
  c.confidence = r3(clamp(c.confidence0 !== undefined ? c.confidence0 : c.confidence, 0, 1) * Math.max(0.05, 1 - cfg.confidenceDecayPerTurn * age));
  c.uncertaintyRadiusM = r3((c.baseUncertaintyM ?? 50) + cfg.uncertaintyGrowthPerTurnM * age);
  c.stale = age >= cfg.degradeEveryTurns * 2;
  if (lvl === "none") {
    c.expired = true;
    intel.expiredContacts.push({ side, contactId: c.contactId, expiredTurn: turn });
    delete intel.contacts[side][c.targetId];
  }
}

/**
 * Обновить контакты стороны side по текущим позициям units на ходу turn.
 * Наблюдатели — живые подразделения стороны side; цели — живые подразделения противника.
 */
export function stepIntelForSide(intelState, side, units, turn, env = {}) {
  const intel = intelOf(intelState);
  const s = normalizeSide(side);
  const cfg = decayCfg(env);
  intel.contacts[s] ||= {};
  intel.nextContactSeq[s] ||= 1;
  const all = Array.isArray(units) ? units : [];
  const observers = all.filter((u) => u && normalizeSideSafe(u.side) === s && isAliveUnit(u) && u.canObserve !== false);
  const enemies = all.filter((u) => u && normalizeSideSafe(u.side) && normalizeSideSafe(u.side) !== s && isAliveUnit(u));
  const observations = [];
  const observedKeys = new Set();
  for (const t of enemies) {
    let bestLevel = "none";
    let bestScore = 0;
    let bestEval = null;
    const by = [];
    for (const o of observers) {
      let ev;
      try { ev = evaluateDetection(o, t, env, env.rng ?? null); } catch { continue; }
      if (ev.level !== "none") by.push(o.id ?? null);
      if (levelRank(ev.level) > levelRank(bestLevel) || (ev.level === bestLevel && ev.detectionScore > bestScore)) {
        bestLevel = ev.level; bestScore = ev.detectionScore; bestEval = ev;
      }
    }
    if (bestLevel !== "none") {
      observedKeys.add(String(t.id));
      const c = applyObservation(intel, s, t, { level: bestLevel, score: bestScore, by, opticUsed: bestEval?.opticUsed, distanceM: bestEval?.distanceM }, turn, cfg);
      c.confidence0 = c.confidence;
      observations.push({ targetId: String(t.id), contactId: c.contactId, level: bestLevel, score: r4(bestScore), by });
    }
  }
  for (const c of Object.values(intel.contacts[s])) {
    if (observedKeys.has(c.targetId)) continue;
    if (c.lastSeenTurn >= turn) continue; // уже обновлён на этом ходу
    ageContact(intel, s, c, turn, cfg);
  }
  intel.turn = Math.max(intel.turn ?? 0, turn);
  const istar = evaluateIstarZones(intel, s, { ...env, units: all, turn });
  return { side: s, turn, observations, contacts: Object.values(intel.contacts[s]).map(clone), triggers: istar.triggers, logEntries: istar.logEntries };
}

function normalizeSideSafe(side) {
  try { return normalizeSide(side); } catch { return null; }
}

/** Обновить туман войны обеих сторон (или env.sides) на ходу turn. */
export function updateFogOfWar(state, turn, env = {}) {
  const intel = intelOf(state);
  const units = unitsOf(state, env);
  const t = typeof turn === "number" ? turn : (state?.turn ?? intel.turn ?? 0);
  const sides = Array.isArray(env.sides) ? env.sides.map(normalizeSide) : ["zsu", "rf"];
  const out = {};
  for (const s of sides) out[s] = stepIntelForSide(intel, s, units, t, env);
  intel.turn = Math.max(intel.turn ?? 0, t);
  return { turn: t, sides: out, intel };
}

// ------------------------------------------------------------------ честная проекция стороны

function ownUnitProjection(u) {
  const c = clone(u);
  try { c.worldPosition = worldPosition(unitPos(u)); } catch { /* позиция может отсутствовать */ }
  c.contactLevel = "own";
  return c;
}

function contactProjection(c) {
  const base = {
    contactId: c.contactId,
    side: c.targetSide,
    contactLevel: c.level,
    levelRu: CONTACT_LEVEL_RU[c.level],
    estimatedPosition: clone(c.estimatedPosition),
    mgrs: c.estimatedPosition?.mgrs ?? null,
    uncertaintyRadiusM: c.uncertaintyRadiusM,
    confidence: c.confidence,
    lastSeenTurn: c.lastSeenTurn,
    ageTurns: c.ageTurns,
    stale: !!c.stale,
  };
  if (c.level === "suspected") return base;
  base.position = clone(c.estimatedPosition);
  base.reportedClass = c.reportedClass;
  base.reportedClassRu = c.reportedClassRu;
  base.class = c.reportedClass;
  base.lastSeenBy = Array.isArray(c.lastSeenBy) ? c.lastSeenBy.slice() : [];
  if (c.level === "detected") {
    base.id = c.contactId; // обезличенный идентификатор контакта, не id подразделения
    base.type = c.reportedClass; // только широкий класс (infantry / vehicle / armored / static)
    return base;
  }
  base.id = c.targetId;
  base.unitId = c.targetId;
  base.type = c.reportedType;
  base.name = c.reportedName;
  base.sizeClass = c.reportedSizeClass;
  base.aliveCount = c.reportedAliveCount;
  base.soldierCount = c.reportedSoldierCount;
  base.stance = c.reportedStance;
  base.status = clone(c.reportedStatus);
  base.soldiers = clone(c.reportedSoldiers);
  base.uncertaintyRadiusM = Math.min(c.uncertaintyRadiusM, c.baseUncertaintyM ?? c.uncertaintyRadiusM);
  return base;
}

/**
 * Честная проекция обстановки для стороны side: свои — полностью, противник — только по уровню контакта.
 * Совместима с представлением для ИИ-командира (поля side, turn, ownUnits/friendlyUnits, enemyContacts/enemies/contacts)
 * и с рендером карты.
 */
export function buildIntelViewForSide(state, side, env = {}) {
  const intel = intelOf(state);
  const s = normalizeSide(side);
  const units = unitsOf(state, env);
  const own = units.filter((u) => u && normalizeSideSafe(u.side) === s).map(ownUnitProjection);
  const contacts = Object.values(intel?.contacts?.[s] ?? {})
    .filter((c) => c && c.level !== "none" && !c.expired)
    .sort((a, b) => String(a.contactId).localeCompare(String(b.contactId)))
    .map(contactProjection);
  const zones = (intel?.zones ?? []).filter((z) => z.side === s).map(clone);
  const log = (intel?.logEntries ?? []).filter((l) => l.side === s).map(clone);
  return {
    side: s,
    turn: env.turn ?? state?.turn ?? intel?.turn ?? 0,
    ownUnits: own,
    friendlyUnits: own,
    enemyContacts: contacts,
    enemies: contacts,
    contacts,
    // Для src/ai_commander.js (options.view): только подтверждённые контакты detected/identified с position.
    detectedEnemies: contacts.filter((c) => c.contactLevel === "detected" || c.contactLevel === "identified"),
    istarZones: zones,
    logEntries: log,
    summary: {
      ownTotal: own.length,
      contactsTotal: contacts.length,
      suspected: contacts.filter((c) => c.contactLevel === "suspected").length,
      detected: contacts.filter((c) => c.contactLevel === "detected").length,
      identified: contacts.filter((c) => c.contactLevel === "identified").length,
    },
  };
}

export const viewFor = buildIntelViewForSide;

// ------------------------------------------------------------------ ISTAR NAI / TAI

function zoneKind(k) {
  const v = String(k ?? "").trim().toUpperCase();
  if (v === "NAI" || v === "TAI") return v;
  throw new RangeError("Unknown ISTAR zone kind: " + k);
}

let zoneAutoSeq = 0;

/** Создать зону NAI/TAI: круг (center/centerMgrs + radiusM) или полигон (vertices/verticesMgrs, >= 3 вершин). */
export function createIstarZone(spec = {}) {
  const kind = zoneKind(spec.kind ?? spec.type ?? spec.zoneType);
  const side = normalizeSide(spec.side);
  const zone = {
    id: spec.id !== undefined && spec.id !== null && String(spec.id).trim() !== "" ? String(spec.id) : kind + "-auto-" + (++zoneAutoSeq),
    kind,
    name: spec.name ?? spec.label ?? null,
    side,
    active: spec.active !== false,
    watchers: Array.isArray(spec.watchers) ? spec.watchers.map(String) : null,
    note: spec.note ?? "",
  };
  const verts = spec.verticesMgrs ?? spec.vertices ?? spec.polygon;
  const center = spec.centerMgrs ?? spec.center ?? spec.position;
  if (spec.shape === "polygon" || (Array.isArray(verts) && spec.shape !== "circle")) {
    if (!Array.isArray(verts) || verts.length < 3) throw new RangeError("polygon zone requires >= 3 vertices");
    zone.shape = "polygon";
    zone.vertices = verts.map((v) => worldPosition(v));
    zone.verticesMgrs = zone.vertices.map((v) => v.mgrs);
  } else {
    if (center === undefined || center === null) throw new RangeError("circle zone requires center");
    const r = spec.radiusM ?? spec.radius;
    if (typeof r !== "number" || !(r > 0)) throw new RangeError("circle zone requires radiusM > 0");
    zone.shape = "circle";
    zone.center = worldPosition(center);
    zone.centerMgrs = zone.center.mgrs;
    zone.radiusM = r;
  }
  if (!zone.name) zone.name = zone.id;
  return zone;
}

function pointInPolygonEN(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]; const b = poly[j];
    // на границе — внутри
    const cross = (p.e - a.e) * (b.n - a.n) - (p.n - a.n) * (b.e - a.e);
    if (Math.abs(cross) < 1e-6) {
      const dot = (p.e - a.e) * (p.e - b.e) + (p.n - a.n) * (p.n - b.n);
      if (dot <= 1e-6) return true;
    }
    if ((a.n > p.n) !== (b.n > p.n) && p.e < ((b.e - a.e) * (p.n - a.n)) / (b.n - a.n) + a.e) inside = !inside;
  }
  return inside;
}

/** Точка внутри зоны ISTAR (метры UTM): круг — расстояние <= radiusM, полигон — ray casting. */
export function isPointInIstarZone(pos, zone) {
  if (!zone || zone.active === false) return false;
  const p = enOf(pos);
  if (zone.shape === "circle" || (!zone.shape && (zone.center || zone.centerMgrs))) {
    const c = enOf(zone.center ?? zone.centerMgrs);
    return Math.hypot(p.e - c.e, p.n - c.n) <= zone.radiusM + 1e-6;
  }
  const verts = zone.vertices ?? zone.verticesMgrs ?? [];
  if (verts.length < 3) return false;
  return pointInPolygonEN(p, verts.map(enOf));
}

export function addIstarZone(state, spec) {
  const intel = intelOf(state);
  intel.zones ||= [];
  const z = spec && spec.shape && (spec.center || spec.vertices) && spec.side ? spec : createIstarZone(spec);
  if (intel.zones.some((q) => q.id === z.id)) throw new RangeError("duplicate ISTAR zone id: " + z.id);
  intel.zones.push(clone(z));
  return intel.zones[intel.zones.length - 1];
}

export function removeIstarZone(state, zoneId) {
  const intel = intelOf(state);
  const i = (intel.zones ?? []).findIndex((z) => z.id === zoneId);
  if (i < 0) return false;
  intel.zones.splice(i, 1);
  return true;
}

function zoneCoversByWatchers(zone, units, side) {
  const friendly = units.filter((u) => u && normalizeSideSafe(u.side) === side && isAliveUnit(u));
  const pool = Array.isArray(zone.watchers) && zone.watchers.length
    ? friendly.filter((u) => zone.watchers.includes(String(u.id)))
    : friendly;
  return pool.filter((u) => {
    if (isUav(u)) {
      const r = typeof u.sensorRadiusM === "number" ? u.sensorRadiusM : 1500;
      const up = enOf(unitPos(u));
      if (zone.shape === "circle") {
        const c = enOf(zone.center);
        return Math.hypot(up.e - c.e, up.n - c.n) <= r + zone.radiusM;
      }
      return (zone.vertices ?? []).some((v) => { const q = enOf(v); return Math.hypot(up.e - q.e, up.n - q.n) <= r; })
        || isPointInIstarZone(unitPos(u), { ...zone, active: true });
    }
    return false;
  });
}

/**
 * Проверить зоны ISTAR стороны side: вход/присутствие/выход наблюдаемых контактов противника.
 * Ненаблюдаемый противник (нет контакта) не вызывает срабатываний и не попадает в журнал.
 */
export function evaluateIstarZones(state, side, env = {}) {
  const intel = intelOf(state);
  const s = normalizeSide(side);
  const turn = env.turn ?? intel.turn ?? 0;
  const units = unitsOf(state, env);
  intel.zonePresence ||= {};
  intel.triggers ||= [];
  intel.logEntries ||= [];
  const triggers = [];
  const logEntries = [];
  const contacts = Object.values(intel.contacts?.[s] ?? {}).filter((c) => c && c.level !== "none" && !c.expired);
  for (const zone of intel.zones ?? []) {
    if (zone.side !== s || zone.active === false) continue;
    const uavCover = zoneCoversByWatchers(zone, units, s);
    for (const c of contacts) {
      const key = s + "|" + zone.id + "|" + c.contactId;
      const prev = intel.zonePresence[key] ?? { inside: false };
      const inside = isPointInIstarZone(c.estimatedPosition, zone);
      let observed = true;
      if (Array.isArray(zone.watchers) && zone.watchers.length) {
        const seenByWatcher = (c.lastSeenBy ?? []).some((id) => zone.watchers.includes(String(id)));
        observed = seenByWatcher || uavCover.length > 0 || c.ageTurns > 0;
      }
      let event = null;
      if (inside && observed && !prev.inside) event = "entered";
      else if (inside && observed && prev.inside && prev.lastLevel !== c.level) event = "active";
      else if (!inside && prev.inside) event = "exited";
      intel.zonePresence[key] = {
        inside: inside && observed ? true : (inside ? prev.inside : false),
        lastLevel: inside && observed ? c.level : prev.lastLevel ?? null,
        lastTurn: event ? turn : prev.lastTurn ?? null,
      };
      if (!event) continue;
      const mgrs = c.estimatedPosition?.mgrs ?? null;
      const trig = {
        kind: zone.kind, event, zoneId: zone.id, zoneName: zone.name, side: s,
        contactId: c.contactId, contactLevel: c.level, mgrs, turn,
      };
      const lvlRu = CONTACT_LEVEL_RU[c.level];
      const zlabel = (zone.id.toUpperCase().startsWith(zone.kind) ? "" : zone.kind + " ") + zone.id + " «" + zone.name + "»";
      let text;
      if (zone.kind === "NAI") {
        text = event === "entered"
          ? "РАЗВЕДКА [" + zlabel + "]: обнаружен контакт противника в квадрате " + mgrs + ", уровень контакта: " + lvlRu
          : event === "active"
            ? "РАЗВЕДКА [" + zlabel + "]: активность контакта противника в квадрате " + mgrs + ", уровень контакта: " + lvlRu
            : "РАЗВЕДКА [" + zlabel + "]: контакт противника покинул район (последнее положение " + mgrs + ")";
      } else {
        text = event === "entered"
          ? "ISTAR [" + zlabel + "]: цель вошла в зону поражения (" + mgrs + "), уровень контакта: " + lvlRu
          : event === "active"
            ? "ISTAR [" + zlabel + "]: цель в зоне поражения (" + mgrs + "), уровень контакта: " + lvlRu
            : "ISTAR [" + zlabel + "]: цель вышла из зоны поражения (последнее положение " + mgrs + ")";
      }
      const entry = { turn, side: s, kind: zone.kind, zoneId: zone.id, event, contactId: c.contactId, text, textRu: text };
      triggers.push(trig);
      logEntries.push(entry);
    }
  }
  intel.triggers.push(...triggers.map(clone));
  intel.logEntries.push(...logEntries.map(clone));
  return { side: s, turn, triggers, logEntries };
}

export default {
  FOW_ISTAR_CONTRACT_VERSION, CONTACT_LEVELS, OPTICS_DEVICES, TARGET_SIZE_CLASSES,
  evaluateDetection, computeDetectionScore, createIntelState, updateFogOfWar, stepIntelForSide,
  buildIntelViewForSide, viewFor, createIstarZone, addIstarZone, removeIstarZone, isPointInIstarZone, evaluateIstarZones,
};
