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

import { withHemisphere, resolveHemisphere,
  toUtm, describePosition, distanceMeters, azimuthDeg, utmToLatLon, latitudeBand, utmToMgrs,
} from "./mgrs.js";
import {
  computeLineOfSight, targetAngularSize, targetSilhouette, observerEyeHeightM,
} from "./physical_los.js";
import { MANEUVER_MODES, getManeuverMode } from "./maneuver_modes.js";
import { createRng, hashSeed } from "./rng.js";
import EM_CATALOG from "../data/comms_ew_radar_uav.json" with { type: "json" };
import { getIlluminationAtPoint } from "./fire_support.js";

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
function clone(v) {
  // Отдельная обёртка: clone также передаётся в Array.prototype.map.
  return cloneJson(v, null);
}

function cloneJson(v, ancestors) {
  if (v === null || v === undefined) return v;
  const t = typeof v;
  if (t === "number") return Number.isFinite(v) ? v : null;
  if (t === "string" || t === "boolean") return v;
  if (t !== "object") return undefined;
  if (typeof v.toJSON === "function") return cloneJson(v.toJSON(), ancestors);
  if (ancestors === null) ancestors = [];
  else if (ancestors.includes(v)) throw new TypeError("Converting circular structure to JSON");
  ancestors.push(v);
  try {
    if (Array.isArray(v)) {
      const len = v.length;
      const out = new Array(len);
      for (let i = 0; i < len; i++) {
        const c = cloneJson(v[i], ancestors);
        out[i] = c === undefined ? null : c;
      }
      return out;
    }
    const out = {};
    const keys = Object.keys(v);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const c = cloneJson(v[k], ancestors);
      if (c !== undefined) {
        if (k === "__proto__") {
          Object.defineProperty(out, k, { value: c, writable: true, enumerable: true, configurable: true });
        } else {
          out[k] = c;
        }
      }
    }
    return out;
  } finally {
    ancestors.pop();
  }
}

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
  let p = withHemisphere(pos);
  if (p && typeof p === "object" && !p.utm && !p.pose && typeof p.easting === "number"
      && typeof p.northing === "number" && p.zone !== undefined && typeof p.eastingM !== "number") {
    p = { zone: p.zone, hemisphere: resolveHemisphere(p), eastingM: p.easting, northingM: p.northing };
  }
  if (p && typeof p === "object" && !p.utm && !p.pose && typeof p.mgrs !== "string" && typeof p.lat !== "number"
      && typeof p.eastingM !== "number" && p.position) {
    return worldPosition(p.position);
  }
  const u = toUtm(p);
  const hemi = resolveHemisphere(u);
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
  const u = toUtm(withHemisphere(pos && typeof pos === "object" && pos.position && !pos.utm && !pos.mgrs && typeof pos.lat !== "number" ? pos.position : pos));
  return { e: u.eastingM, n: u.northingM, zone: u.zone, hemisphere: resolveHemisphere(u) };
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

/**
 * Расчёт эффективного светового коэффициента и бонуса/ослепления от осветительных средств
 * с учётом диапазона оптики наблюдателя (visual / nvg / thermal).
 * Принимает env.fireSupport (состояние fire_support) либо env.illuminationZones (оборачивается в состояние для getIlluminationAtPoint).
 */
export function resolveOpticalIllumination(observerPos, targetPos, opticDevice, env = {}) {
  const dev = typeof opticDevice === "string"
    ? (OPTICS_DEVICES[opticIdOf(opticDevice) ?? "naked_eye"] ?? OPTICS_DEVICES.naked_eye)
    : (opticDevice && opticDevice.band ? opticDevice : OPTICS_DEVICES.naked_eye);
  const cond = resolveConditions(env);
  const light = cond.light;
  const baseLightK = dev.light?.[light] ?? 1;

  let fsState = null;
  if (env && typeof env === "object") {
    if (env.fireSupport && typeof env.fireSupport === "object") {
      fsState = env.fireSupport;
    } else if (Array.isArray(env.illuminationZones)) {
      fsState = { illuminationZones: env.illuminationZones, frame: env.fireSupportFrame ?? null };
    }
  }

  const tgtIllum = fsState && targetPos
    ? getIlluminationAtPoint(fsState, targetPos)
    : { illuminated: false, intensity: 0, visibilityBonusMult: 1, zones: [] };
  const obsIllum = fsState && observerPos
    ? getIlluminationAtPoint(fsState, observerPos)
    : { illuminated: false, intensity: 0, visibilityBonusMult: 1, zones: [] };

  const targetIntensity = Number.isFinite(tgtIllum.intensity) ? tgtIllum.intensity : 0;
  const observerIntensity = Number.isFinite(obsIllum.intensity) ? obsIllum.intensity : 0;
  const targetIlluminated = Boolean(tgtIllum.illuminated || env?.illuminated);
  let observerDazzled = false;
  let lightK = baseLightK;
  let rangeBonusMult = 1;

  if (light !== "day") {
    if (dev.band === "visual") {
      if (targetIntensity > 0) {
        const cap = light === "night" ? 0.80 : 0.90;
        const floor = light === "night" ? 0.25 : 0.55;
        const lifted = Math.min(cap, floor + 0.55 * targetIntensity);
        lightK = Math.max(baseLightK, lifted);
        const bonus = Number.isFinite(tgtIllum.visibilityBonusMult) && tgtIllum.visibilityBonusMult > 1
          ? tgtIllum.visibilityBonusMult
          : (1 + 0.35 * targetIntensity);
        rangeBonusMult = clamp(bonus, 1, 1.35);
      } else if (env?.illuminated && light === "night") {
        lightK = Math.max(baseLightK, 0.55);
      }
      if (!dev.aerial && observerIntensity > 0.3 && targetIntensity < 0.2) {
        lightK *= 1 - 0.30 * observerIntensity;
        observerDazzled = true;
      }
    } else if (dev.band === "nvg") {
      if (targetIntensity > 0) {
        if (targetIntensity <= 0.5) {
          lightK = Math.min(0.95, baseLightK + 0.15 * (targetIntensity / 0.5));
        } else if (targetIntensity <= 0.7) {
          lightK = Math.min(0.95, baseLightK + 0.15);
        } else {
          lightK = Math.min(0.95, baseLightK + 0.15) * 0.90;
        }
      }
      if (observerIntensity > 0.5) {
        lightK *= clamp(1 - 0.55 * (observerIntensity - 0.4), 0.45, 1);
        observerDazzled = true;
      }
    } else if (dev.band === "thermal") {
      // Тепловизор не получает усиления от видимого света осветительного снаряда.
      if (targetIntensity > 0.85) {
        lightK = baseLightK * 0.96;
      }
    }
  }

  return {
    lightK: r4(clamp(lightK, 0.01, 1.2)),
    rangeBonusMult: r4(rangeBonusMult),
    targetIlluminated,
    observerDazzled,
    targetIntensity: r3(targetIntensity),
    observerIntensity: r3(observerIntensity),
  };
}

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
  if (env.battleTerrain && typeof env.battleTerrain.terrainBetween === "function") return env.battleTerrain.terrainBetween(observer, target);
  if (env.terrain !== undefined) return env.terrain;
  if (typeof env.elevationAt === "function") {
    const a = enOf(unitPos(observer)); const b = enOf(unitPos(target));
    const de = b.e - a.e; const dn = b.n - a.n;
    const D = Math.hypot(de, dn);
    const srcFn = env.elevationAt;
    if (typeof srcFn._demCacheId === "number" && a.zone === b.zone && a.hemisphere === b.hemisphere) {
      const fn = (x, p) => {
        if (p && typeof p === "object") return srcFn(p.eastingM, p.northingM);
        return srcFn(a.e + de * (x / D), a.n + dn * (x / D));
      };
      fn._demCacheId = srcFn._demCacheId;
      fn._demCacheMode = "raw";
      fn._reusePointSafe = true;
      return { elevationAt: fn };
    }
    return { elevationAt: (x) => srcFn(a.e + de * (x / D), a.n + dn * (x / D)) };
  }
  return undefined;
}

function observerEye(observer) {
  if (typeof observer.observerHeightM === "number") return observer.observerHeightM;
  if (typeof observer.eyeHeightM === "number") return observer.eyeHeightM;
  if (typeof observer.mountHeightM === "number") return observer.mountHeightM;
  if (!isUav(observer)) {
    const mt = normalizeMountType(observer.mountType ?? observer.sensorMount ?? observer.mount);
    if (mt) return SENSOR_MOUNT_HEIGHTS_M[mt];
  }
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
    return finishDetection(result, observer, target, env);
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
      landCoverRaster: env.landCoverRaster ?? null,
      earthCurvature: env.earthCurvature ?? distanceM > 3000,
      refractionK: env.refractionK,
      sampleStepM: env.sampleStepM ?? env.losSampleStepM,
    });
  } catch (e) {
    result.reason = "LOS не рассчитана: " + e.message;
    return finishDetection(result, observer, target, env);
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
    return finishDetection(result, observer, target, env);
  }

  const moving = isMoving(target);
  const firing = isFiring(target);
  const dugIn = stance === "dug_in" || target.dugIn === true;
  const camouflaged = target.camouflaged === true;
  const man = maneuverFactor(target);
  const inForest = (los.forestPathM ?? 0) > 0 || target.inForest === true || Boolean(env.landCoverRaster?.isForestAt?.(tPos));
  const az = azimuthDeg(oPos, tPos);
  const sector = sectorFactor(observer, az);
  const suppressed = observer.suppressed === true || observer.moraleState === "suppressed";
  const obsK = suppressed ? SUPPRESSED_OBSERVER_K : 1;
  const illum = cond.illuminated && cond.light === "night";

  const optics = observerOpticsList(observer);
  const zoomMode = observerZoomMode(observer);
  const clutter = uavLookDownClutter(target, env);
  const thermalContrast = thermalContrastFactor(target, env);
  const terrainAtt = computeTerrainAttenuation(observer, target, los, env);
  const terrainExplicit = terrainAtt.targetTerrainFactor < 1 || terrainAtt.observerTerrainFactor < 1;
  const terrainK = terrainExplicit ? terrainAtt.targetTerrainFactor * terrainAtt.observerTerrainFactor : 1;
  let best = null;
  for (const oid of optics) {
    const dev = OPTICS_DEVICES[oid];
    const thermal = dev.band === "thermal";
    // Лес: Beer-Lambert из physical_los; тепловизор — пониженная экстинкция и частичное снятие маскировки.
    const forestT = thermal ? Math.pow(los.transmittance, dev.forestExtinctionMult) : los.transmittance;
    const smoke = smokeTransmittanceAlong(oPos, tPos, env.smokeClouds, dev);
    const atmos = Math.exp(-cond.extinctionPerM * distanceM * dev.atmosphereK) * (thermal ? cond.precipThermalK : 1);
    const hasIllumData = Boolean(env.fireSupport || (Array.isArray(env.illuminationZones) && env.illuminationZones.length > 0));
    let lightK = dev.light[cond.light] ?? 1;
    let illumRangeBonus = 1;
    let optIllum = null;
    if (hasIllumData) {
      optIllum = resolveOpticalIllumination(oPos, tPos, dev, env);
      lightK = optIllum.lightK;
      illumRangeBonus = optIllum.rangeBonusMult;
    } else if (illum && dev.band === "visual") {
      lightK = Math.max(lightK, 0.55);
    }
    const perceived = ang.angularHeightMrad * dev.magnification;
    const angularScore = perceived / (perceived + REF_ANGULAR_MRAD);
    const rangeK = clamp(1 - 0.7 * (distanceM / (dev.maxRangeM * Math.max(0.05, lightK) * illumRangeBonus)), 0, 1);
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
    // Поле зрения: кратная оптика уже; цель вне FOV прибора данным прибором не наблюдается.
    const fov = checkOpticFov(observer, target, oid, zoomMode);
    const fovK = fov.inside ? 1 : 0;
    // Взгляд БпЛА сверху: сложный фон снижает обнаружение.
    const clutterK = dev.aerial ? clutter.factor : 1;
    // Тепловой контраст от температуры и времени суток.
    const thermalK = thermal ? thermalContrast.factor : 1;
    const score = clamp(
      angularScore * rangeK * areaK * sizeK * signature * transmittance * atmos * lightK * sector.factor * obsK * foliageForest
        * fovK * clutterK * thermalK * terrainK,
      0, 1,
    );
    const entry = {
      optic: oid, labelRu: dev.labelRu, score: r4(score), forestTransmittance: r4(forestT),
      smokeTransmittance: r4(smoke.transmittance), atmosphereTransmittance: r4(atmos), lightK: r4(lightK),
      angularScore: r4(angularScore), rangeK: r4(rangeK), areaK: r4(areaK), sizeK: r4(sizeK), signatureK: r4(signature),
      perceivedAngularMrad: r4(perceived), smokePathM: r3(smoke.pathInSmokeM), smokeMultispectral: smoke.multispectralCrossed,
      fovDeg: fov.fovDeg, fovInside: fov.inside, fovOffsetDeg: fov.offsetDeg,
      clutterK: r4(clutterK), thermalContrastK: r4(thermalK),
      ...(optIllum ? {
        targetIlluminated: optIllum.targetIlluminated,
        observerDazzled: optIllum.observerDazzled,
        illumRangeBonusMult: optIllum.rangeBonusMult,
      } : {}),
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
    fovDeg: best?.fovDeg ?? null,
    fovInside: best?.fovInside ?? null,
    zoomMode,
    background: clutter.background,
    uavClutterK: best && OPTICS_DEVICES[best.optic]?.aerial ? clutter.factor : 1,
    thermalContrastK: thermalContrast.factor,
    thermalContrastRegime: thermalContrast.regime,
    targetTerrainFactor: terrainAtt.targetTerrainFactor,
    observerTerrainFactor: terrainAtt.observerTerrainFactor,
    losPathFactor: terrainAtt.losPathFactor,
  };
  let level = levelForScore(score);
  if (env.stochastic === true && rng && typeof rng.next === "function" && level !== "none") {
    const roll = rng.next();
    result.roll = r4(roll);
    if (roll > score) level = "none";
  }
  // Режимы зума БпЛА: широкий поиск — максимум «обнаружен», узкий зум — возможно «опознан».
  if (zoomMode && best && OPTICS_DEVICES[best.optic]?.aerial) {
    result.zoomMode = zoomMode;
    result.zoomModeRu = UAV_ZOOM_MODE_RU[zoomMode];
    if (zoomMode === "wide_search" && level === "identified") level = "detected";
  }
  result.level = level;
  result.canSee = level !== "none";
  result.hasLOS = !forestBlocksAll;
  if (!result.canSee) {
    result.reason = forestBlocksAll ? "лес перекрыл линию видимости"
      : (best && best.smokeTransmittance < 0.05 ? "дымовая завеса перекрыла обзор" : "оценка обнаружения ниже порога");
  }
  return finishDetection(result, observer, target, env);
}

/** Дополняет результат наблюдения оценкой дальности и, если наблюдатель использует РЛС GMTI, её данными. */
function finishDetection(result, observer, target, env) {
  attachRangeEstimate(result, observer, target, env);
  if (result.factors.targetTerrainFactor === undefined) {
    const ta = computeTerrainAttenuation(observer, target, result.hasLOS === false && result.visibleFraction === undefined ? { geometricLOS: false } : { geometricLOS: result.hasLOS, visibleFraction: result.visibleFraction, transmittance: result.forestTransmittance }, env);
    result.factors.targetTerrainFactor = ta.targetTerrainFactor;
    result.factors.observerTerrainFactor = ta.observerTerrainFactor;
    result.factors.losPathFactor = ta.losPathFactor;
  }
  result.targetTerrainFactor = result.factors.targetTerrainFactor;
  result.observerTerrainFactor = result.factors.observerTerrainFactor;
  result.losPathFactor = result.factors.losPathFactor;
  if (result.opticUsed) {
    result.fovDeg = result.factors.fovDeg ?? opticFieldOfViewDeg(result.opticUsed, observerZoomMode(observer));
  }
  const hObs = observerEye(observer);
  const hTgt = typeof target.heightM === "number" ? target.heightM : 1.7;
  result.observerHeightM = hObs;
  result.opticalHorizonM = r3(computeBandHorizonM(hObs, hTgt, "optical"));
  result.radarHorizonM = r3(computeBandHorizonM(hObs, hTgt, "radar"));
  result.sigintHorizonM = r3(computeBandHorizonM(hObs, hTgt, "sigint"));
  const radar = gmtiRadarOfObserver(observer);
  if (radar) {
    const g = evaluateGmtiRadarDetection({ ...radar, position: radar.position ?? unitPos(observer) }, target, env);
    result.gmti = g;
    result.gmtiDetected = g.detected;
    if (g.detected && levelRank(g.level) > levelRank(result.level)) {
      // РЛС даёт обнаружение движущейся цели, но не опознание
      const lvl = g.level === "identified" ? "detected" : g.level;
      if (levelRank(lvl) > levelRank(result.level)) {
        result.level = lvl;
        result.canSee = true;
        result.detectionScore = Math.max(result.detectionScore, Math.min(g.probability, DETECTION_THRESHOLDS.identified - 0.0001));
        result.probability = result.detectionScore;
        result.detectedBy = "gmti_radar";
        result.reason = g.reasonRu;
      }
    }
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
  const cond = resolveConditions(env);
  const illumNight = cond.illuminated && cond.light === "night";
  const hasActiveIllum = (env.fireSupport?.illuminationZones?.length ?? 0) > 0
    || (Array.isArray(env.illuminationZones) && env.illuminationZones.length > 0);
  const obsMeta = observers.map((o) => {
    let pos = null;
    try { pos = unitPos(o); } catch { /* ignore */ }
    const hasGmti = Boolean(gmtiRadarOfObserver(o));
    const optics = observerOpticsList(o);
    let maxCutRangeM = 0;
    if (!hasGmti && !hasActiveIllum) {
      for (let k = 0; k < optics.length; k++) {
        const dev = OPTICS_DEVICES[optics[k]];
        let lk = dev.light[cond.light] ?? 1;
        if (illumNight && dev.band === "visual") lk = Math.max(lk, 0.55);
        // rangeK === 0 при 0.7 * (d / (maxRangeM * max(0.05, lk))) >= 1
        const cut = (dev.maxRangeM * Math.max(0.05, lk)) / 0.7;
        if (cut > maxCutRangeM) maxCutRangeM = cut;
      }
    }
    return { u: o, pos, hasGmti, optics, maxCutRangeM };
  });
  const observations = [];
  const observedKeys = new Set();
  for (const t of enemies) {
    let tPos = null;
    try { tPos = unitPos(t); } catch { /* ignore */ }
    let bestLevel = "none";
    let bestScore = 0;
    let bestEval = null;
    const by = [];
    for (let oi = 0; oi < obsMeta.length; oi++) {
      const om = obsMeta[oi];
      const o = om.u;
      if (!om.hasGmti && om.pos !== null && tPos !== null) {
        let d;
        try { d = distanceMeters(om.pos, tPos); } catch { continue; }
        if (d > 0.5 && !hasActiveIllum && d >= om.maxCutRangeM) {
          // У всех оптических приборов наблюдателя rangeK === 0 -> score === 0 -> level === "none".
          continue;
        }
      }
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

function compactPosition(p) {
  if (!p || typeof p !== "object") return null;
  const out = {};
  if (typeof p.lat === "number") out.lat = p.lat;
  if (typeof p.lon === "number") out.lon = p.lon;
  if (typeof p.mgrs === "string") out.mgrs = p.mgrs;
  if (typeof p.eastingM === "number") out.eastingM = p.eastingM;
  if (typeof p.northingM === "number") out.northingM = p.northingM;
  if (p.zone !== undefined) out.zone = p.zone;
  if (p.hemisphere !== undefined) out.hemisphere = p.hemisphere;
  return out;
}

function compactSoldier(s) {
  const m = s.statuses || s.medical || null;
  const out = { id: s.id };
  if (s.alive === false || s.dead === true) out.alive = false;
  if (s.billetId !== undefined) out.billetId = s.billetId;
  const wid = s.weaponId ?? s.loadout?.primaryWeaponId ?? s.primaryWeaponId ?? s.equipment?.primaryWeapon?.weaponId;
  if (wid !== undefined) out.weaponId = wid;
  const sec = s.secondaryWeaponId ?? s.loadout?.secondaryWeaponId;
  if (sec !== undefined) out.secondaryWeaponId = sec;
  if (Array.isArray(s.extraWeapons) && s.extraWeapons.length) out.extraWeapons = s.extraWeapons.slice();
  if (s.ammo !== undefined) out.ammo = (s.ammo && typeof s.ammo === "object") ? { ...s.ammo } : s.ammo;
  if (s.combat?.ammo && typeof s.combat.ammo === "object") out.combat = { ammo: { ...s.combat.ammo } };
  if (m) {
    const st = {};
    if (m.casualtyStatus && m.casualtyStatus !== "healthy") st.casualtyStatus = m.casualtyStatus;
    if (m.consciousness && m.consciousness !== "conscious") st.consciousness = m.consciousness;
    let wl = m.woundLevel ?? m.worstWound ?? null;
    if (!wl && Array.isArray(m.wounds) && m.wounds.length) {
      const order = { none: 0, light: 1, moderate: 2, severe: 3 };
      let worst = "none";
      for (let i = 0; i < m.wounds.length; i++) {
        const lv = m.wounds[i]?.severity ?? m.wounds[i]?.woundLevel ?? "none";
        if ((order[lv] ?? 0) > (order[worst] ?? 0)) worst = lv;
      }
      if (worst !== "none") wl = worst;
    }
    if (wl && wl !== "none") st.woundLevel = wl;
    if (m.combatEffectiveness === 0) st.combatEffectiveness = 0;
    if (typeof m.fatigue === "number" && m.fatigue !== 0) st.fatigue = m.fatigue;
    if (typeof m.morale === "number" && m.morale !== 100) st.morale = m.morale;
    if (typeof m.suppression === "number" && m.suppression !== 0) st.suppression = m.suppression;
    if (Object.keys(st).length > 0) out.statuses = st;
  }
  return out;
}

function ownUnitProjection(u, knownIdByTargetId = null) {
  const out = {
    id: u.id,
    side: u.side,
    contactLevel: "own",
  };
  if (u.name !== undefined) out.name = u.name;
  if (u.type !== undefined) out.type = u.type;
  if (u.kind !== undefined) out.kind = u.kind;
  if (u.role !== undefined) out.role = u.role;
  if (u.structureRole !== undefined) out.structureRole = u.structureRole;
  if (u.echelon !== undefined) out.echelon = u.echelon;
  if (u.isHq === true) out.isHq = true;
  const vp = u.vehicleProfileId ?? u.vehicle?.profileId ?? u.vehicle?.type ?? null;
  if (vp !== null) out.vehicleProfileId = vp;
  if (u.vehicleType !== undefined) out.vehicleType = u.vehicleType;
  if (u.position !== undefined) out.position = typeof u.position === "object" && u.position !== null ? compactPosition(u.position) : u.position;
  try {
    const wp = worldPosition(unitPos(u));
    out.worldPosition = wp;
    out.mgrs = u.mgrs ?? u.position?.mgrs ?? wp?.mgrs ?? null;
  } catch {
    if (u.mgrs !== undefined) out.mgrs = u.mgrs;
  }
  if (u.maneuverMode !== undefined) out.maneuverMode = u.maneuverMode;
  if (u.tacticalAction !== undefined) out.tacticalAction = u.tacticalAction;
  if (u.fireTargetId !== undefined) out.fireTargetId = u.fireTargetId;
  if (u.cover !== undefined) out.cover = u.cover;
  if (u.stance !== undefined) out.stance = u.stance;
  if (u.posture !== undefined) out.posture = u.posture;
  if (u.dugIn !== undefined) out.dugIn = !!u.dugIn;
  if (u.alive !== undefined) out.alive = u.alive;
  if (u.destroyed === true) out.destroyed = true;
  if (typeof u.integrity === "number") out.integrity = u.integrity;
  if (typeof u.hp === "number") out.hp = u.hp;
  if (typeof u.suppression === "number") out.suppression = u.suppression;
  if (typeof u.morale === "number") out.morale = u.morale;
  if (u.moraleState !== undefined) out.moraleState = u.moraleState;
  if (typeof u.fatigue === "number") out.fatigue = u.fatigue;
  if (typeof u.fuelPct === "number") out.fuelPct = u.fuelPct;
  if (u.radioSilence !== undefined) out.radioSilence = !!u.radioSilence;
  if (u.ammo !== undefined) out.ammo = (u.ammo && typeof u.ammo === "object") ? { ...u.ammo } : u.ammo;
  if (typeof u.ammoInitial === "number") out.ammoInitial = u.ammoInitial;
  if (u.combat?.ammo && typeof u.combat.ammo === "object") out.combat = { ammo: { ...u.combat.ammo } };
  if (u.weaponId !== undefined) out.weaponId = u.weaponId;
  if (Array.isArray(u.weapons) && u.weapons.length) {
    out.weapons = u.weapons.map((w) => (typeof w === "string" ? w : (w?.weaponId ?? w?.id ?? w)));
  }
  if (Array.isArray(u.soldiers)) {
    const compact = [];
    let aliveCount = 0;
    for (let i = 0; i < u.soldiers.length; i++) {
      const s = u.soldiers[i];
      if (!s) continue;
      const cs = compactSoldier(s);
      compact.push(cs);
      if (cs.alive !== false && cs.statuses?.casualtyStatus !== "dead") aliveCount++;
    }
    out.soldiers = compact;
    out.soldierCount = compact.length;
    out.aliveCount = aliveCount;
  } else {
    if (typeof u.soldierCount === "number") out.soldierCount = u.soldierCount;
    if (typeof u.aliveCount === "number") out.aliveCount = u.aliveCount;
  }
  if (Array.isArray(u.detectedEnemyIds)) {
    const mapped = [];
    const seen = new Set();
    if (knownIdByTargetId && knownIdByTargetId.size > 0) {
      for (let i = 0; i < u.detectedEnemyIds.length; i++) {
        const kid = knownIdByTargetId.get(u.detectedEnemyIds[i]);
        if (kid !== undefined && !seen.has(kid)) {
          seen.add(kid);
          mapped.push(kid);
        }
      }
    }
    out.detectedEnemyIds = mapped;
  }
  if (Array.isArray(u.optics)) out.optics = u.optics.slice();
  if (u.optic !== undefined) out.optic = u.optic;
  if (u.route && Array.isArray(u.route.waypoints)) {
    out.route = { waypoints: u.route.waypoints.map((w) => compactPosition(w) ?? w) };
  }
  if (u.sector !== undefined && u.sector !== null) out.sector = clone(u.sector);
  return out;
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
/**
 * Восстанавливает неперечисляемые геттеры-алиасы совместимости (friendlyUnits, enemies, contacts, detectedEnemies)
 * после загрузки intelView из JSON, не дублируя массивы при сериализации.
 */
function compactDetectedEnemyProjection(cp) {
  // Компактная проекция подтверждённого контакта для ИИ-командира и JSON-переносимости:
  // сохраняет все поля контакта, кроме тяжёлого массива soldiers (он остаётся в enemyContacts).
  const out = { ...cp };
  if ("soldiers" in out) delete out.soldiers;
  return out;
}

export function hydrateIntelView(view) {
  if (!view || typeof view !== "object") return view;
  const defineAlias = (prop, getter) => {
    const desc = Object.getOwnPropertyDescriptor(view, prop);
    if (!desc || desc.configurable) {
      Object.defineProperty(view, prop, {
        enumerable: false,
        configurable: true,
        get: getter,
      });
    }
  };
  defineAlias("friendlyUnits", function () { return this.ownUnits; });
  defineAlias("enemies", function () { return this.enemyContacts; });
  defineAlias("contacts", function () { return this.enemyContacts; });
  if (!Array.isArray(view.detectedEnemies)) {
    defineAlias("detectedEnemies", function () {
      const list = Array.isArray(this.enemyContacts) ? this.enemyContacts : [];
      return list
        .filter((c) => c && (c.contactLevel === "detected" || c.contactLevel === "identified"))
        .map(compactDetectedEnemyProjection);
    });
  }
  return view;
}

/**
 * Честная проекция обстановки для стороны side: свои — компактная проекция, противник — только по уровню контакта.
 * Совместима с представлением для ИИ-командира (поля side, turn, ownUnits/friendlyUnits, enemyContacts/enemies/contacts/detectedEnemies)
 * и с рендером карты. Перечисляемое поле detectedEnemies в компактном виде (без дублирования soldiers) переживает
 * JSON.parse(JSON.stringify(view)) и { ...view }; алиасы friendlyUnits/enemies/contacts неперечисляемы и не дублируются в JSON.
 */
export function buildIntelViewForSide(state, side, env = {}) {
  const intel = intelOf(state);
  const s = normalizeSide(side);
  const units = unitsOf(state, env);
  const activeRaw = Object.values(intel?.contacts?.[s] ?? {})
    .filter((c) => c && c.level !== "none" && !c.expired)
    .sort((a, b) => String(a.contactId).localeCompare(String(b.contactId)));
  const knownIdByTargetId = new Map();
  for (let i = 0; i < activeRaw.length; i++) {
    const c = activeRaw[i];
    if (c.level === "identified" && c.targetId != null) knownIdByTargetId.set(c.targetId, c.targetId);
    else if (c.level === "detected" && c.targetId != null) knownIdByTargetId.set(c.targetId, c.contactId);
  }
  const own = units
    .filter((u) => u && normalizeSideSafe(u.side) === s)
    .map((u) => ownUnitProjection(u, knownIdByTargetId));
  const contacts = activeRaw.map(contactProjection);
  const detectedEnemies = [];
  const zones = (intel?.zones ?? []).filter((z) => z.side === s).map(clone);
  const log = (intel?.logEntries ?? []).filter((l) => l.side === s).map(clone);
  let suspected = 0; let detected = 0; let identified = 0;
  for (let i = 0; i < contacts.length; i++) {
    const cp = contacts[i];
    const lvl = cp.contactLevel;
    if (lvl === "suspected") suspected++;
    else if (lvl === "detected") {
      detected++;
      detectedEnemies.push(compactDetectedEnemyProjection(cp));
    } else if (lvl === "identified") {
      identified++;
      detectedEnemies.push(compactDetectedEnemyProjection(cp));
    }
  }
  const view = {
    side: s,
    turn: env.turn ?? state?.turn ?? intel?.turn ?? 0,
    ownUnits: own,
    enemyContacts: contacts,
    detectedEnemies,
    istarZones: zones,
    logEntries: log,
    summary: {
      ownTotal: own.length,
      contactsTotal: contacts.length,
      suspected,
      detected,
      identified,
    },
  };
  return hydrateIntelView(view);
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


// ------------------------------------------------------------------ высота установки сенсора / НП / мачты

/** Типовые высоты установки наблюдателя, сенсора или антенны над местным рельефом, м. */
export const SENSOR_MOUNT_HEIGHTS_M = Object.freeze({
  trench: 1.0,
  standing: 1.7,
  upper_floor: 10,
  tower: 20,
  mast: 15,
});

export const SENSOR_MOUNT_RU = Object.freeze({
  trench: "окоп", standing: "стоя", upper_floor: "верхний этаж", tower: "вышка", mast: "мачта",
});

const MOUNT_ALIASES = Object.freeze({
  trench: "trench", dug_in: "trench", foxhole: "trench", "окоп": "trench", "из окопа": "trench",
  standing: "standing", stand: "standing", ground: "standing", prone_standing: "standing", "стоя": "standing",
  upper_floor: "upper_floor", upperfloor: "upper_floor", floor: "upper_floor", building: "upper_floor", roof: "upper_floor",
  "верхний этаж": "upper_floor", "этаж": "upper_floor", "крыша": "upper_floor",
  tower: "tower", watchtower: "tower", "вышка": "tower", "башня": "tower",
  mast: "mast", "мачта": "mast",
});

export function normalizeMountType(m) {
  if (m === undefined || m === null || m === "") return null;
  return MOUNT_ALIASES[String(m).toLowerCase().trim()] ?? null;
}

/**
 * Высота установки наблюдателя/сенсора/антенны, м.
 * Приоритет: явная observerHeightM -> mountHeightM -> mountType -> fallback (стойка/профиль/глаз) -> 1.7.
 * opts.fallback вызывается или используется, если высота не задана явно.
 */
export function resolveObserverHeightM(observer = {}, opts = {}) {
  const o = observer ?? {};
  const explicit = [o.observerHeightM, o.mountHeightM, opts.observerHeightM];
  for (const v of explicit) if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
  const mt = normalizeMountType(o.mountType ?? o.sensorMount ?? o.mount ?? opts.mountType);
  if (mt) return SENSOR_MOUNT_HEIGHTS_M[mt];
  if (typeof opts.fallback === "function") return opts.fallback(o);
  if (typeof opts.fallback === "number") return opts.fallback;
  return SENSOR_MOUNT_HEIGHTS_M.standing;
}

function hasExplicitMount(o) {
  if (!o || typeof o !== "object") return false;
  if (typeof o.observerHeightM === "number" || typeof o.mountHeightM === "number") return true;
  return normalizeMountType(o.mountType ?? o.sensorMount ?? o.mount) !== null;
}

/** Радиогоризонт, км: d ≈ 3.57·(√h1 + √h2), высоты в метрах. */
export const RADIO_HORIZON_FACTOR = 3.57;
export function radioHorizonKm(h1M, h2M) {
  return RADIO_HORIZON_FACTOR * (Math.sqrt(Math.max(0, h1M)) + Math.sqrt(Math.max(0, h2M)));
}
export function radioHorizonM(h1M, h2M) { return 1000 * radioHorizonKm(h1M, h2M); }

// ------------------------------------------------------------------ ошибка оценки дальности без лазерного дальномера

/** Характерная относительная ошибка оценки дальности без ЛД по типу прибора. */
export const RANGE_ERROR_BY_SENSOR = Object.freeze({ optics: 0.10, thermal: 0.20, ir_simple: 0.50 });

export const RANGE_SENSOR_RU = Object.freeze({
  optics: "оптика", thermal: "тепловизор", ir_simple: "простой ИК / ПНВ", laser: "лазерный дальномер",
});

const RANGE_SENSOR_ALIASES = Object.freeze({
  optics: "optics", optic: "optics", visual: "optics", daylight: "optics", naked_eye: "optics", eye: "optics",
  binoculars: "optics", binocular: "optics", uav_eo: "optics", eo: "optics", day_eo: "optics", scope: "optics",
  "оптика": "optics", "бинокль": "optics", "глаз": "optics",
  thermal: "thermal", flir: "thermal", ti: "thermal", uav_thermal: "thermal", thermal_sight: "thermal", "тепловизор": "thermal",
  ir_simple: "ir_simple", ir: "ir_simple", nvg: "ir_simple", night_vision: "ir_simple", nightvision: "ir_simple",
  pnv: "ir_simple", "пнв": "ir_simple", "ик": "ir_simple",
});

export function normalizeRangeSensor(s) {
  if (s && typeof s === "object") s = s.sensorType ?? s.optic ?? s.id ?? s.type;
  if (s === undefined || s === null) return "optics";
  return RANGE_SENSOR_ALIASES[String(s).toLowerCase().trim()] ?? "optics";
}

function hasLrf(opts = {}) {
  return opts.hasLaserRangefinder === true || opts.lrf === true || opts.laserRangefinder === true
    || opts.hasLRF === true;
}

/**
 * Оценка дальности наблюдателем. С ЛД — точная дистанция; без ЛД — детерминированная
 * пропорциональная ошибка (src/rng.js), зависящая от типа прибора: оптика ~10 %, тепловизор ~20 %,
 * простой ИК ~50 %.
 * opts: { sensorType | optic, hasLaserRangefinder | lrf, seed, observerId, targetId, turn }.
 */
export function estimateObservedRange(trueRangeM, opts = {}) {
  if (typeof trueRangeM !== "number" || !Number.isFinite(trueRangeM) || trueRangeM < 0) {
    throw new RangeError("trueRangeM must be a non-negative finite number");
  }
  const lrf = hasLrf(opts);
  const sensor = normalizeRangeSensor(opts.sensorType ?? opts.optic ?? opts.sensor);
  if (lrf) {
    return {
      trueRangeM, estimatedRangeM: trueRangeM, rangeErrorM: 0, rangeErrorPct: 0,
      hasLaserRangefinder: true, rangeSensorType: "laser",
      reasonRu: "дальность измерена лазерным дальномером — точно",
    };
  }
  const nominal = RANGE_ERROR_BY_SENSOR[sensor];
  const rng = createRng(hashSeed([
    opts.seed ?? 1, "range", opts.observerId ?? "", opts.targetId ?? "", opts.turn ?? 0,
    sensor, Math.round(trueRangeM * 10) / 10,
  ].join("|")));
  const sign = rng.next() < 0.5 ? -1 : 1;
  // величина ошибки 0.7..1.3 от характерной (оптика 7–13 %, тепловизор 14–26 %, простой ИК 35–65 %)
  const mag = nominal * (0.7 + 0.6 * rng.next());
  const err = sign * mag;
  const est = Math.max(0, trueRangeM * (1 + err));
  return {
    trueRangeM,
    estimatedRangeM: Math.round(est * 10) / 10,
    rangeErrorM: Math.round((est - trueRangeM) * 10) / 10,
    rangeErrorPct: Math.round(err * 1000) / 10,
    nominalRangeErrorPct: nominal * 100,
    hasLaserRangefinder: false,
    rangeSensorType: sensor,
    reasonRu: "без лазерного дальномера: оценка дальности по прибору «" + RANGE_SENSOR_RU[sensor] + "» с ошибкой около "
      + Math.round(nominal * 100) + " %",
  };
}

function rangeSensorForOptic(opticUsed) {
  return normalizeRangeSensor(opticUsed ?? "optics");
}

function attachRangeEstimate(result, observer, target, env) {
  const lrf = hasLrf(observer) || hasLrf(env) || observer?.opticsLrf === true;
  const est = estimateObservedRange(result.distanceM, {
    sensorType: rangeSensorForOptic(result.opticUsed),
    hasLaserRangefinder: lrf,
    seed: env.seed ?? observer.seed ?? 1,
    observerId: observer.id ?? "",
    targetId: target.id ?? "",
    turn: env.turn ?? 0,
  });
  result.estimatedRangeM = est.estimatedRangeM;
  result.rangeErrorPct = est.rangeErrorPct;
  result.hasLaserRangefinder = est.hasLaserRangefinder;
  result.rangeSensorType = est.rangeSensorType;
  result.rangeEstimateRu = est.reasonRu;
  return result;
}

// ------------------------------------------------------------------ наземные РЛС разведки движения (GMTI)

export function listGmtiRadars() {
  return (EM_CATALOG.gmti_radars ?? []).map((r) => ({ ...r }));
}

const GMTI_ALIASES = Object.freeze({
  fara_vr: "fara_vr", fara: "fara_vr", "фара": "fara_vr", "фара-вр": "fara_vr", "фара вр": "fara_vr",
  kredo_m1: "kredo_m1", kredo: "kredo_m1", "кредо": "kredo_m1", "кредо-м1": "kredo_m1", "кредо м1": "kredo_m1",
  go12_radar: "go12_radar", go12: "go12_radar", go_12: "go12_radar", ground_observer_12: "go12_radar",
});

/** Профиль РЛС GMTI по id/объекту (справочник + переопределения экземпляра). */
export function resolveGmtiRadar(radar) {
  const r = typeof radar === "string" ? { radarId: radar } : (radar ?? {});
  const rawId = r.radarId ?? r.gmtiRadarId ?? r.typeId ?? r.specId ?? r.model ?? (typeof r.id === "string" && GMTI_ALIASES[r.id.toLowerCase()] ? r.id : null);
  const key = rawId === undefined || rawId === null ? null : (GMTI_ALIASES[String(rawId).toLowerCase().trim()] ?? String(rawId));
  const spec = (EM_CATALOG.gmti_radars ?? []).find((c) => c.id === key) ?? null;
  if (!spec && !r.infantryRangeM) return null;
  const base = spec ?? { id: key ?? "custom_gmti", name: r.name ?? "РЛС разведки движения", band: r.band ?? "J" };
  return { ...base, ...r, specId: spec?.id ?? null, name: r.name ?? base.name };
}

/** РЛС GMTI, которую несёт/использует наблюдатель (или null). */
export function gmtiRadarOfObserver(observer) {
  if (!observer || typeof observer !== "object") return null;
  const cand = observer.gmtiRadar ?? observer.gmti ?? observer.radar;
  if (cand) {
    const res = resolveGmtiRadar(typeof cand === "object" ? { ...cand, active: cand.active ?? observer.radarActive } : cand);
    if (res) return { ...res, position: res.position ?? observer.position, mountType: res.mountType ?? observer.mountType, observerHeightM: res.observerHeightM ?? observer.observerHeightM };
  }
  const id = observer.gmtiRadarId ?? (typeof observer.id === "string" && GMTI_ALIASES[observer.id] ? observer.id : null);
  if (id) {
    const res = resolveGmtiRadar({ radarId: id, active: observer.radarActive ?? observer.active });
    if (res) return { ...res, position: observer.position, mountType: observer.mountType, observerHeightM: observer.observerHeightM, facingDeg: res.facingDeg ?? observer.facingDeg };
  }
  return null;
}

function gmtiTargetKind(t) {
  const tokens = [t?.type, t?.kind, t?.vehicleType, t?.class, t?.name].filter(Boolean).join(" ").toLowerCase();
  if (t?.burst === true || t?.shellBurst === true || /burst|explosion|разрыв/.test(tokens)) return "burst";
  const sc = classifyTargetSize(t);
  if (sc === "infantry") return "infantry";
  if (sc === "tank") return "tank";
  if (sc === "light_vehicle") return "truck";
  if (sc === "afv") return "afv";
  return "vehicle";
}

function gmtiNominalRangeM(spec, kind) {
  const inf = spec.infantryRangeM ?? 4000;
  const tank = spec.tankRangeM ?? spec.vehicleRangeM ?? inf * 2;
  const truck = spec.truckRangeM ?? spec.vehicleRangeM ?? tank;
  if (kind === "infantry") return inf;
  if (kind === "tank") return tank;
  if (kind === "truck") return truck;
  if (kind === "burst") return spec.burstRangeM ?? 0;
  if (kind === "afv") return (tank + truck) / 2;
  return spec.vehicleRangeM ?? tank;
}

function gmtiIsMoving(t) {
  if (!t) return false;
  if (t.moving === false || t.isMoving === false) {
    const sp = t.speedMps ?? t.speedMPerS ?? t.speed;
    return typeof sp === "number" && sp > 0.1 && t.moving !== false && t.isMoving !== false ? false : false;
  }
  if (t.moving === true || t.isMoving === true) return true;
  const sp = t.speedMps ?? t.speedMPerS ?? t.speedKmh;
  if (typeof sp === "number" && sp > 0.1) return true;
  const m = t.movedThisTurn;
  return m === true || m === "open" || m === "covert";
}

/** Погодный/ночной множитель для GMTI: почти 1; лишь крошечное ослабление Ku в экстремальный ливень. */
export function gmtiWeatherFactor(spec, env = {}) {
  const cond = resolveConditions(env);
  const wRaw = typeof env.weather === "object" && env.weather ? (env.weather.kind ?? env.weather.type) : env.weather;
  const w = String(wRaw ?? "clear").toLowerCase().trim();
  const heavy = ["heavy_rain", "ливень", "storm", "thunderstorm", "гроза", "heavy_snow", "мокрый снег"].includes(w) || cond.weather === "storm";
  let k = 1;
  if (heavy) k = spec?.band === "Ku" ? 0.97 : 0.99;
  else if (["rain", "дождь", "snow", "снег", "снегопад"].includes(w)) k = spec?.band === "Ku" ? 0.99 : 1;
  return { factor: k, weather: w || cond.weather, light: cond.light, smokePenetrated: Array.isArray(env.smokeClouds) && env.smokeClouds.length > 0 };
}

/**
 * Обнаружение цели наземной РЛС разведки движения (GMTI).
 * radar: id справочника или объект { radarId | gmtiRadarId, position, active, facingDeg, mountType, observerHeightM }.
 * active по умолчанию false: выключенная РЛС ничего не обнаруживает и не излучает.
 */
export function evaluateGmtiRadarDetection(radar, target, env = {}) {
  const spec = resolveGmtiRadar(radar);
  const rd = typeof radar === "object" && radar ? radar : {};
  const active = rd.active === true || (rd.active === undefined && rd.radarActive === true);
  const res = {
    kind: "gmti_detection",
    radarId: spec?.specId ?? spec?.id ?? null,
    radarName: spec?.name ?? null,
    targetId: target?.id ?? null,
    active,
    emitting: false,
    detected: false,
    probability: 0,
    level: "none",
    distanceM: null,
    targetKind: null,
    moving: false,
    dugIn: false,
    hasLOS: null,
    effectiveRangeM: null,
    nominalRangeM: null,
    weatherFactor: 1,
    observerHeightM: null,
    reason: null,
    reasonRu: null,
    logEntries: [],
  };
  if (!spec) { res.reason = "unknown_radar"; res.reasonRu = "неизвестная РЛС разведки движения"; return res; }
  const rPos = rd.position ?? rd.pos ?? rd.mgrs;
  const tPos = unitPos(target);
  const distanceM = distanceMeters(rPos, tPos);
  res.distanceM = r3(distanceM);
  const kind = gmtiTargetKind(target);
  res.targetKind = kind;
  const hObs = resolveObserverHeightM(rd, { fallback: spec.antennaHeightM ?? 1.5 });
  res.observerHeightM = hObs;
  const name = spec.name ?? "РЛС";

  if (!active) {
    res.reason = "radar_inactive";
    res.reasonRu = "РЛС " + name + " выключена (излучение отключено) — обнаружения нет";
    res.logEntries.push(res.reasonRu + ".");
    return res;
  }
  res.emitting = spec.emitsWhenActive !== false;

  // сектор обзора
  const sectorW = rd.azimuthDeg ?? spec.azimuthDeg ?? 360;
  const facing = rd.facingDeg ?? rd.azimuthCenterDeg;
  if (sectorW < 360 && typeof facing === "number" && distanceM > 0.5) {
    const az = azimuthDeg(rPos, tPos);
    const diff = Math.abs(((az - facing) % 360 + 540) % 360 - 180);
    if (diff > sectorW / 2 + 1e-9) {
      res.reason = "out_of_sector";
      res.reasonRu = "цель вне сектора обзора РЛС " + name + " (" + sectorW + "°)";
      res.logEntries.push(res.reasonRu + ".");
      return res;
    }
  }

  const moving = kind === "burst" ? true : gmtiIsMoving(target);
  const stance = targetStance(target, classifyTargetSize(target));
  const dugIn = stance === "dug_in" || target.dugIn === true || target.entrenched === true;
  res.moving = moving;
  res.dugIn = dugIn;

  const nominal = gmtiNominalRangeM(spec, kind);
  res.nominalRangeM = nominal;
  // Доплер: неподвижные цели почти не выделяются; окопанная неподвижная пехота — практически невидима.
  let motionRangeK = 1;
  let motionProbK = 1;
  if (!moving) {
    if (dugIn) { motionRangeK = 0.15; motionProbK = 0.03; }
    else if (kind === "infantry") { motionRangeK = 0.25; motionProbK = 0.08; }
    else { motionRangeK = 0.3; motionProbK = 0.1; }
  } else if (target.movedThisTurn === "covert" || target.maneuverMode === "stealth") {
    motionProbK = 0.8;
  }
  const wf = gmtiWeatherFactor(spec, env);
  res.weatherFactor = wf.factor;
  res.weather = wf.weather;
  res.light = wf.light;
  const effRange = nominal * motionRangeK * wf.factor;
  res.effectiveRangeM = r3(effRange);

  // радиогоризонт
  const tH = typeof target.heightM === "number" ? target.heightM : (TARGET_SIZE_CLASSES[classifyTargetSize(target)].isVehicle ? 2.5 : 1.7);
  const horizonM = radioHorizonM(hObs, tH);
  res.radioHorizonM = r3(horizonM);
  res.radarBandHorizonM = r3(computeBandHorizonM(hObs, tH, "radar"));

  // LOS по рельефу
  let los = null;
  if (distanceM > 0.5) {
    try {
      const terrain = losTerrainFor({ position: rPos }, target, env);
      los = computeLineOfSight({
        observer: rPos, target: tPos,
        observerEyeHeightM: hObs,
        targetProfileId: targetProfileId(target, classifyTargetSize(target)),
        targetStance: stance,
        terrain, obstacles: env.obstacles, landCoverRaster: env.landCoverRaster ?? null,
        // Кривизна Земли для радиолуча учитывается отдельно радиогоризонтом (с радиорефракцией),
        // иначе оптическая кривизна дважды срезала бы дальность.
        earthCurvature: env.earthCurvature ?? false,
        sampleStepM: env.sampleStepM,
      });
    } catch (e) {
      res.reason = "los_error"; res.reasonRu = "LOS не рассчитана: " + e.message; return res;
    }
  }
  res.hasLOS = los ? !!los.geometricLOS : true;
  if (los) res.blockingPoint = los.blockingPoint ?? null;

  const fail = (code, ru) => {
    res.reason = code; res.reasonRu = ru; res.probability = 0; res.level = "none"; res.detected = false;
    res.logEntries.push(ru + ".");
    return res;
  };
  if (!res.hasLOS) return fail("terrain_blocked", "РЛС " + name + ": цель закрыта складкой рельефа или преградой (нет прямой видимости)");
  if (distanceM > horizonM) return fail("beyond_radio_horizon", "РЛС " + name + ": цель за радиогоризонтом (" + Math.round(distanceM) + " м > " + Math.round(horizonM) + " м)");
  if (!(nominal > 0)) return fail("unsupported_target", "РЛС " + name + ": данный тип цели не обнаруживается");
  if (distanceM > effRange) {
    return fail(moving ? "out_of_range" : "stationary_not_detected",
      moving ? "РЛС " + name + ": движущаяся цель вне дальности (" + Math.round(distanceM) + " м > " + Math.round(effRange) + " м)"
        : "РЛС " + name + ": неподвижная" + (dugIn ? " окопавшаяся" : "") + " цель почти не выделяется доплеровской РЛС (эффективная дальность " + Math.round(effRange) + " м)");
  }
  const rangeK = clamp(1 - 0.5 * (distanceM / Math.max(1, effRange)), 0, 1);
  const p = clamp((0.55 + 0.45 * rangeK) * motionProbK * wf.factor, 0, 1);
  res.probability = r4(p);
  res.level = levelForScore(p);
  res.detected = res.level !== "none";
  if (res.detected) {
    res.reason = "detected";
    res.reasonRu = "РЛС " + name + ": " + (kind === "burst" ? "разрыв снаряда" : "движущаяся цель") + " обнаружена на удалении " + Math.round(distanceM)
      + " м (всепогодно, " + wf.light + ", погода: " + wf.weather + ")";
  } else {
    res.reason = moving ? "below_threshold" : "stationary_not_detected";
    res.reasonRu = moving ? "РЛС " + name + ": сигнал движущейся цели ниже порога"
      : "РЛС " + name + ": неподвижная" + (dugIn ? " окопавшаяся" : "") + " цель почти не выделяется доплеровской РЛС";
  }
  res.logEntries.push(res.reasonRu + ".");
  return res;
}

export const detectGmtiTarget = evaluateGmtiRadarDetection;


// ------------------------------------------------------------------ поле зрения (FOV) кратной оптики и режимы зума БпЛА

/** Поле зрения невооружённого глаза (1×), градусы. */
export const NAKED_EYE_FOV_DEG = 120;

export const UAV_ZOOM_MODES = Object.freeze(["wide_search", "narrow_zoom"]);
export const UAV_ZOOM_MODE_RU = Object.freeze({ wide_search: "широкий поиск", narrow_zoom: "узкий зум (детализация)" });

const ZOOM_ALIASES = Object.freeze({
  wide_search: "wide_search", wide: "wide_search", search: "wide_search", "широкий": "wide_search", "широкий поиск": "wide_search",
  narrow_zoom: "narrow_zoom", narrow: "narrow_zoom", zoom: "narrow_zoom", detail: "narrow_zoom", "узкий": "narrow_zoom", "зум": "narrow_zoom",
});

export function normalizeUavZoomMode(m) {
  if (m === undefined || m === null || m === "") return null;
  return ZOOM_ALIASES[String(m).toLowerCase().trim()] ?? null;
}

/**
 * Угловое поле зрения прибора, градусы: FOV = 2·atan(tan(FOV₁/2) / M).
 * Кратность сужает поле зрения: 1× — 120°, 4× ≈ 36°, 7× ≈ 21°, 10× ≈ 15°.
 * Для камер БпЛА режим wide_search расширяет поле (×2.5, не шире 120°), narrow_zoom сужает (×0.5).
 */
export function opticFieldOfViewDeg(optic, zoomMode = null) {
  let mag;
  let aerial = false;
  if (typeof optic === "number") mag = optic;
  else {
    const id = opticIdOf(optic) ?? "naked_eye";
    mag = OPTICS_DEVICES[id].magnification;
    aerial = !!OPTICS_DEVICES[id].aerial;
  }
  mag = Math.max(0.1, mag);
  let fov = 2 * Math.atan(Math.tan((NAKED_EYE_FOV_DEG / 2) * Math.PI / 180) / mag) * 180 / Math.PI;
  const zm = aerial ? normalizeUavZoomMode(zoomMode) : null;
  if (zm === "wide_search") fov = Math.min(NAKED_EYE_FOV_DEG, fov * 2.5);
  if (zm === "narrow_zoom") fov *= 0.5;
  return Math.round(fov * 100) / 100;
}

export function observerZoomMode(observer = {}) {
  return normalizeUavZoomMode(observer.uavZoomMode ?? observer.zoomMode ?? observer.zoom);
}

/**
 * Проверка попадания цели в поле зрения прибора. Без заданного направления взгляда (facingDeg)
 * наблюдатель считается осматривающим весь сектор — цель внутри.
 */
export function checkOpticFov(observer, target, optic, zoomMode = undefined) {
  const oid = typeof optic === "string" ? (opticIdOf(optic) ?? "naked_eye") : (optic?.id ?? "naked_eye");
  const zm = zoomMode === undefined ? observerZoomMode(observer) : normalizeUavZoomMode(zoomMode);
  const fovDeg = opticFieldOfViewDeg(oid, zm);
  const facing = observer.facingDeg ?? observer.observe?.azimuthDeg ?? observer.observe?.azimuth;
  const out = { optic: oid, fovDeg, zoomMode: OPTICS_DEVICES[oid]?.aerial ? zm : null, facingDeg: typeof facing === "number" ? facing : null, offsetDeg: null, inside: true };
  if (typeof facing !== "number") return out;
  const az = azimuthDeg(unitPos(observer), unitPos(target));
  const diff = Math.abs(((az - facing) % 360 + 540) % 360 - 180);
  out.offsetDeg = Math.round(diff * 100) / 100;
  out.inside = diff <= fovDeg / 2 + 1e-9;
  return out;
}

// ------------------------------------------------------------------ фон под целью для взгляда БпЛА сверху

const BACKGROUND_ALIASES = Object.freeze({
  open: "open", field: "open", road: "open", plain: "open", steppe: "open", "поле": "open", "дорога": "open", "открыто": "open",
  forest: "forest", wood: "forest", "лес": "forest",
  ruins: "ruins", rubble: "ruins", "руины": "ruins", "развалины": "ruins",
  dense_urban: "dense_urban", urban: "dense_urban", city: "dense_urban", "плотная застройка": "dense_urban", "застройка": "dense_urban", "город": "dense_urban",
});

export const UAV_CLUTTER_FACTORS = Object.freeze({ open: 1.0, forest: 0.6, ruins: 0.55, dense_urban: 0.5 });

export function normalizeBackground(b) {
  if (b === undefined || b === null || b === "") return null;
  return BACKGROUND_ALIASES[String(b).toLowerCase().trim()] ?? null;
}

/** Штраф взгляда БпЛА сверху по сложному фону (лес, руины, плотная застройка). */
export function uavLookDownClutter(target = {}, env = {}) {
  const bg = normalizeBackground(target.background ?? target.backgroundTerrain ?? target.terrainType ?? env.targetBackground ?? env.background)
    ?? (target.inForest === true || env?.landCoverRaster?.isForestAt?.(target?.position ?? target) ? "forest"
      : env?.landCoverRaster?.isBuiltupAt?.(target?.position ?? target) ? "dense_urban" : "open");
  return { background: bg, factor: UAV_CLUTTER_FACTORS[bg] ?? 1, complex: bg !== "open" };
}

// ------------------------------------------------------------------ тепловой контраст: температура и время суток

/**
 * Множитель теплового контраста. Жаркий день (≥ 28 °C), прогретый грунт/бетон или полуденное солнце —
 * тепловое пересечение (crossover), контраст падает. Ночь и холод — контраст растёт.
 * Без данных о температуре днём/в сумерках — 1 (обратная совместимость).
 */
export function thermalContrastFactor(target = {}, env = {}) {
  const cond = resolveConditions(env);
  const tRaw = env.temperatureC ?? env.ambientTemperatureC ?? env.tempC ?? (typeof env.weather === "object" ? env.weather?.temperatureC : undefined);
  const temp = typeof tRaw === "number" ? tRaw : null;
  const tod = String(env.timeOfDay ?? "").toLowerCase();
  const midday = env.midday === true || env.sunHigh === true || ["midday", "noon", "полдень"].includes(tod);
  const heated = env.heatedGround === true || target.onHeatedSurface === true
    || ["concrete", "asphalt", "бетон", "асфальт"].includes(String(target.surface ?? target.groundSurface ?? "").toLowerCase()) && (temp !== null && temp >= 25);
  const sizeClass = classifyTargetSize(target);
  const vehicle = TARGET_SIZE_CLASSES[sizeClass].isVehicle;
  const warm = vehicle && (isMoving(target) || isFiring(target) || target.engineRunning === true);
  let factor = 1;
  let regime = "neutral";
  const hot = (temp !== null && temp >= 28) || (midday && (temp === null || temp >= 24)) || heated;
  if (cond.light === "night") {
    factor = temp !== null && temp <= 0 ? 1.35 : 1.25;
    regime = "night";
  } else if (hot) {
    factor = warm ? 0.85 : 0.6;
    regime = "thermal_crossover";
  } else if ((temp !== null && temp <= 5) || ["snow", "heavy_snow"].includes(cond.weather)) {
    factor = 1.2;
    regime = "cold";
  }
  return { factor, regime, temperatureC: temp, light: cond.light };
}

// ------------------------------------------------------------------ трёхточечное ослабление рельефом

const CONCEAL_TERRAIN = Object.freeze({
  open: 1, field: 1, road: 1, "поле": 1,
  forest: 0.7, "лес": 0.7, bushes: 0.8, "кусты": 0.8,
  ruins: 0.65, "руины": 0.65, urban: 0.7, dense_urban: 0.6, "застройка": 0.7,
  trench: 0.6, dug_in: 0.6, "окоп": 0.6,
});

function terrainClassFactor(v) {
  if (typeof v === "number") return clamp(v, 0, 1);
  if (typeof v === "string") return CONCEAL_TERRAIN[v.toLowerCase().trim()] ?? 1;
  return 1;
}

/**
 * Три раздельные составляющие ослабления рельефом:
 *  (a) targetTerrainFactor — укрытие/маскировка на позиции цели;
 *  (b) observerTerrainFactor — стеснение обзора рельефом/укрытием на позиции наблюдателя;
 *  (c) losPathFactor — промежуточные преграды вдоль луча LOS (видимая доля силуэта × пропускание леса).
 */
export function computeTerrainAttenuation(observer = {}, target = {}, los = null, env = {}) {
  let targetTerrainFactor = terrainClassFactor(target.terrainCover ?? target.concealmentTerrain ?? target.background ?? target.terrainType);
  if (target.inForest === true) targetTerrainFactor *= 0.85;
  if (target.camouflaged === true) targetTerrainFactor *= 0.85;
  if (typeof target.concealmentFactor === "number") targetTerrainFactor *= clamp(target.concealmentFactor, 0, 1);
  let observerTerrainFactor = terrainClassFactor(observer.viewTerrain ?? observer.observerTerrain ?? observer.surroundingTerrain);
  if (observer.inForest === true) observerTerrainFactor *= 0.8;
  if (typeof observer.viewConstrictionFactor === "number") observerTerrainFactor *= clamp(observer.viewConstrictionFactor, 0, 1);
  let losPathFactor = 1;
  if (los) {
    const vf = typeof los.visibleFraction === "number" ? los.visibleFraction : (los.geometricLOS === false ? 0 : 1);
    const ft = typeof los.transmittance === "number" ? los.transmittance : 1;
    losPathFactor = los.geometricLOS === false ? 0 : vf * ft;
  }
  return {
    targetTerrainFactor: r4(clamp(targetTerrainFactor, 0, 1)),
    observerTerrainFactor: r4(clamp(observerTerrainFactor, 0, 1)),
    losPathFactor: r4(clamp(losPathFactor, 0, 1)),
  };
}

// ------------------------------------------------------------------ горизонт по диапазонам

/** Коэффициенты горизонта: оптика/ИК < радиолокация < пассивная РТР. */
export const HORIZON_BAND_COEFFICIENTS = Object.freeze({
  optical: 1.06, optics: 1.06, ir: 1.06, thermal: 1.06,
  radar: 1.23, cbr: 1.23, gmti: 1.23,
  sigint: 1.5, passive_sigint: 1.5, rtr: 1.5,
});

export function horizonBandCoefficient(band = "radar") {
  const k = HORIZON_BAND_COEFFICIENTS[String(band ?? "radar").toLowerCase().trim()];
  if (!k) throw new RangeError("Unknown horizon band: " + band);
  return k;
}

/** Горизонт по диапазону, км: коэффициент диапазона × 3.57·(√h1 + √h2). */
export function computeBandHorizonKm(h1M, h2M, band = "radar") {
  return horizonBandCoefficient(band) * RADIO_HORIZON_FACTOR * (Math.sqrt(Math.max(0, h1M)) + Math.sqrt(Math.max(0, h2M)));
}
export function computeBandHorizonM(h1M, h2M, band = "radar") { return 1000 * computeBandHorizonKm(h1M, h2M, band); }

export default {
  FOW_ISTAR_CONTRACT_VERSION, CONTACT_LEVELS, OPTICS_DEVICES, TARGET_SIZE_CLASSES,
  evaluateDetection, computeDetectionScore, createIntelState, updateFogOfWar, stepIntelForSide,
  buildIntelViewForSide, viewFor, createIstarZone, addIstarZone, removeIstarZone, isPointInIstarZone, evaluateIstarZones,
};
