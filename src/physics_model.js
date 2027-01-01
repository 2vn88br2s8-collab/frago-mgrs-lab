// Физическая модель объектов поля боя: непрерывная метрическая поза (UTM/MGRS),
// габариты и силуэт по позе, масса и переносимый груз, кинематика движения.
import { readFileSync } from "node:fs";
import {
  describePosition, toUtm, distanceMeters, azimuthDeg, offsetMeters, latLonToUtm, getActiveGridAnchor,
} from "./mgrs.js";

const PROFILES = JSON.parse(readFileSync(new URL("../data/physical_profiles.json", import.meta.url), "utf8"));
const SYMBOLS = JSON.parse(readFileSync(new URL("../data/nato_weapon_symbols.json", import.meta.url), "utf8"));

export const POSTURES = Object.freeze(Object.keys(PROFILES.postures));
export const TERRAIN_SURFACES = Object.freeze(Object.keys(PROFILES.terrainSurfaces));

function round3(v) { return Math.round(v * 1000) / 1000; }
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

/** Тактический знак техники / тяжёлого вооружения / сооружения по классу. */
export function equipmentMapSymbol(vehicleClassOrKey) {
  const e = SYMBOLS.equipmentClasses[vehicleClassOrKey];
  if (!e) return null;
  return {
    standard: SYMBOLS.standard,
    symbolId: e.symbolId,
    sidcEquipment: e.sidcEquipment,
    geometrySpec: { ...e.geometrySpec },
    symbolKey: e.symbolKey,
    labelRu: e.labelRu,
  };
}

/** Тактический знак оружия бойца по weaponId. */
export function weaponMapSymbol(weaponId) {
  const w = SYMBOLS.weapons[weaponId];
  if (!w) throw new RangeError(`Unknown weaponId: ${weaponId}`);
  const c = SYMBOLS.weaponClasses[w.weaponClass];
  return {
    standard: SYMBOLS.standard,
    weaponId,
    weaponClass: w.weaponClass,
    symbolKey: c.symbolKey,
    symbolId: c.symbolId,
    sidcEquipment: c.sidcEquipment,
    geometrySpec: { ...c.geometrySpec },
    labelRu: c.labelRu,
    legacyWeaponIcon: c.legacyWeaponIcon,
  };
}

export function postureSilhouette(profile, posture) {
  const p = PROFILES.postures[posture];
  if (!p) throw new RangeError(`Unknown posture: ${posture}`);
  const exposedHeightM = profile.kind === "soldier" ? p.exposedHeightM : profile.heightM;
  const width = profile.widthM * (profile.kind === "soldier" ? p.silhouetteWidthFactor : 1);
  return { exposedHeightM, frontalAreaM2: round3(exposedHeightM * width) };
}

export function computeMass(mass = {}) {
  const bodyMassKg = mass.bodyMassKg ?? 0;
  const gearMassKg = mass.gearMassKg ?? 0;
  const weaponAmmoMassKg = mass.weaponAmmoMassKg ?? 0;
  const medicalMassKg = mass.medicalMassKg ?? 0;
  const waterFoodMassKg = mass.waterFoodMassKg ?? 0;
  const totalMassKg = bodyMassKg + gearMassKg + weaponAmmoMassKg + medicalMassKg + waterFoodMassKg;
  const carriedLoadKg = totalMassKg - bodyMassKg;
  return {
    bodyMassKg: round3(bodyMassKg),
    gearMassKg: round3(gearMassKg),
    weaponAmmoMassKg: round3(weaponAmmoMassKg),
    medicalMassKg: round3(medicalMassKg),
    waterFoodMassKg: round3(waterFoodMassKg),
    totalMassKg: round3(totalMassKg),
    carriedLoadKg: round3(carriedLoadKg),
  };
}

/**
 * Создаёт физический объект.
 * spec: { id, kind | profileId, position (MGRS | {lat,lon} | UTM), elevationM, headingDeg, posture, mass }
 */
export function createPhysicalEntity(spec = {}) {
  const profileId = spec.profileId || spec.kind || "soldier";
  const profile = PROFILES.profiles[profileId];
  if (!profile) throw new RangeError(`Unknown physical profile: ${profileId}`);
  const kind = profile.kind;
  const posture = spec.posture || (kind === "soldier" ? "standing" : kind === "vehicle" ? "mounted" : "dug_in");
  // Позиция по умолчанию не привязана к месту: центр env.aoGridFrame / spec.aoGridFrame, иначе центр активной
  // сетки AO; если позиции нет и сетка не задана — pose без координат (объект используется только для профиля).
  const frame = spec.aoGridFrame ?? spec.env?.aoGridFrame ?? null;
  let fallbackPos = null;
  if (frame && Number.isFinite(frame.centerLat) && Number.isFinite(frame.centerLon)) fallbackPos = { lat: frame.centerLat, lon: frame.centerLon };
  else fallbackPos = getActiveGridAnchor();
  const pos = spec.position !== undefined && spec.position !== null
    ? describePosition(spec.position, spec.elevationM ?? 0)
    : (fallbackPos ? describePosition(fallbackPos, spec.elevationM ?? 0) : { utm: null, elevationM: spec.elevationM ?? 0, mgrs: null, lat: null, lon: null });
  const sil = postureSilhouette(profile, posture);
  const mass = computeMass({
    bodyMassKg: spec.mass?.bodyMassKg ?? profile.bodyMassKg ?? profile.massKg ?? 0,
    ...(spec.mass || {}),
  });
  const ent = {
    id: String(spec.id ?? profileId),
    kind,
    profileId,
    pose: {
      utm: pos.utm,
      elevationM: pos.elevationM,
      mgrs: pos.mgrs,
      lat: pos.lat,
      lon: pos.lon,
      headingDeg: spec.headingDeg ?? 0,
      velocityMps: 0,
    },
    dimensions: { lengthM: profile.lengthM, widthM: profile.widthM, heightM: profile.heightM },
    posture,
    silhouette: sil,
    mass,
    mapSymbol: kind === "soldier"
      ? weaponMapSymbol(spec.weaponId || "ak74")
      : equipmentMapSymbol(profile.symbolKey || profile.vehicleClass),
    mobility: kind === "vehicle"
      ? { maxRoadSpeedMps: profile.maxRoadSpeedMps, maxOffroadSpeedMps: profile.maxOffroadSpeedMps }
      : null,
  };
  return ent;
}

export function setPosture(entity, posture) {
  const profile = PROFILES.profiles[entity.profileId];
  entity.posture = posture;
  entity.silhouette = postureSilhouette(profile, posture);
  return entity;
}

function conditionFactor(statuses) {
  const c = PROFILES.infantry.condition;
  if (!statuses) return 1;
  let mult = 1;
  for (const scale of ["fatigue", "sleepDeprivation", "cold", "dehydration", "hunger"]) {
    const v = typeof statuses[scale] === "number" ? statuses[scale] : 0;
    if (v >= c.severeAt) mult = Math.min(mult, c.severeSpeedMult);
    else if (v >= c.warnAt) mult = Math.min(mult, c.warnSpeedMult);
  }
  return Math.max(mult, c.minTotalMult);
}

/**
 * Максимальная скорость, м/с.
 * terrain: строка поверхности или { surface, slopeDeg }.
 * opts: { gait: "walk"|"run", statuses, woundLevel }
 */
export function computeMaxSpeedMps(entity, terrain = "dirt", slopeDeg = 0, opts = {}) {
  const surfaceName = typeof terrain === "string" ? terrain : (terrain?.surface ?? "dirt");
  const slope = typeof terrain === "object" && terrain && typeof terrain.slopeDeg === "number" ? terrain.slopeDeg : slopeDeg;
  const surf = PROFILES.terrainSurfaces[surfaceName];
  if (!surf) throw new RangeError(`Unknown terrain surface: ${surfaceName}`);

  if (entity.kind === "vehicle") {
    const base = surfaceName === "asphalt" ? entity.mobility.maxRoadSpeedMps : entity.mobility.maxOffroadSpeedMps;
    const slopeFactor = clamp(1 - Math.max(0, slope) * 0.03 - Math.max(0, -slope) * 0.005, 0.2, 1);
    return round3(base * surf.vehicleFactor * slopeFactor);
  }
  if (entity.kind !== "soldier") return 0;

  const inf = PROFILES.infantry;
  const posture = PROFILES.postures[entity.posture] || PROFILES.postures.standing;
  if (posture.speedFactor === 0) return 0;
  const gait = opts.gait === "run" ? inf.baseRunMps : inf.baseWalkMps;
  const loadRatio = entity.mass.carriedLoadKg / inf.referenceLoadKg;
  const loadFactor = clamp(1 - inf.loadPenaltyPerRatio * Math.max(0, loadRatio - 1), inf.minLoadFactor, 1.05);
  const slopeFactor = slope >= 0
    ? clamp(1 - inf.slopePenaltyPerDegUp * slope, 0.15, 1)
    : clamp(1 + inf.slopeBonusPerDegDown * -slope, 1, inf.maxDownhillBonus);
  const cond = conditionFactor(opts.statuses);
  const woundLevel = opts.woundLevel ?? opts.statuses?.woundLevel ?? "none";
  const inj = inf.injurySpeedMult[woundLevel] ?? 1;
  return round3(gait * posture.speedFactor * loadFactor * surf.footFactor * slopeFactor * cond * inj);
}

/**
 * Продвигает объект к цели за dtSec в непрерывных метрах, обновляет UTM/MGRS/lat/lon и курс.
 */
export function stepKinematics(entity, targetPos, dtSec, terrain = "dirt", opts = {}) {
  if (!(dtSec >= 0)) throw new RangeError("dtSec must be >= 0");
  const from = { ...entity.pose.utm };
  const target = toUtm(targetPos);
  // цель в сетке объекта
  let tE = target.eastingM;
  let tN = target.northingM;
  if (target.zone !== from.zone) {
    const re = describePosition(target);
    const rz = latLonToUtm(re.lat, re.lon, { zone: from.zone });
    tE = rz.eastingM;
    tN = rz.northingM;
  }
  const dist = Math.hypot(tE - from.eastingM, tN - from.northingM);
  const slope = opts.slopeDeg ?? (typeof terrain === "object" && terrain ? terrain.slopeDeg ?? 0 : 0);
  const speed = computeMaxSpeedMps(entity, terrain, slope, opts);
  const travel = Math.min(dist, speed * dtSec);
  let heading = entity.pose.headingDeg;
  if (dist > 1e-9) {
    heading = azimuthDeg(from, { zone: from.zone, hemisphere: from.hemisphere, eastingM: tE, northingM: tN });
  }
  const ratio = dist > 1e-9 ? travel / dist : 0;
  const moved = offsetMeters(from, (tE - from.eastingM) * ratio, (tN - from.northingM) * ratio);
  entity.pose.utm = moved.utm;
  entity.pose.mgrs = moved.mgrs;
  entity.pose.lat = moved.lat;
  entity.pose.lon = moved.lon;
  entity.pose.headingDeg = round3(heading);
  entity.pose.velocityMps = dtSec > 0 ? round3(travel / dtSec) : 0;
  return {
    movedM: round3(travel),
    remainingM: round3(dist - travel),
    arrived: dist - travel <= 1e-6,
    speedMps: speed,
    mgrs: entity.pose.mgrs,
  };
}

export { distanceMeters };
