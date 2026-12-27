// Физическая модель линии видимости (LOS), угловых размеров цели и расширенной кинематики техники.
// Построено поверх src/mgrs.js (WGS-84/UTM/MGRS) и src/physics_model.js (силуэты по стойке).
// Все вычисления детерминированы.

import { readFileSync } from "node:fs";
import {
  toUtm, describePosition, distanceMeters, azimuthDeg, offsetMeters,
  latLonToMgrs, mgrsToLatLon, utmToMgrs, NATO_MILS_PER_CIRCLE,
} from "./mgrs.js";
import { postureSilhouette } from "./physics_model.js";

const PROFILES = JSON.parse(readFileSync(new URL("../data/physical_profiles.json", import.meta.url), "utf8"));

export const G = 9.80665;
export const EARTH_RADIUS_M = PROFILES.losOptics?.earthRadiusM ?? 6371000;
const DEG = Math.PI / 180;
const EPS = 1e-9;

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function finite(v, name) {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new TypeError(name + " must be a finite number");
  return v;
}

// ---------------------------------------------------------------- позиции

/** Позиция: строка MGRS, {mgrs}, {lat, lon}, UTM {eastingM|easting, northingM|northing, zone}, pose. */
export function normalizePosition(pos) {
  if (pos && typeof pos === "object" && !pos.utm && !pos.pose
      && typeof pos.easting === "number" && typeof pos.northing === "number" && pos.zone !== undefined
      && typeof pos.eastingM !== "number") {
    pos = { zone: pos.zone, hemisphere: pos.hemisphere ?? "N", eastingM: pos.easting, northingM: pos.northing };
  }
  return toUtm(pos);
}

function positionElevation(pos) {
  if (!pos || typeof pos !== "object") return undefined;
  if (typeof pos.elevationM === "number") return pos.elevationM;
  if (pos.pose && typeof pos.pose.elevationM === "number") return pos.pose.elevationM;
  return undefined;
}

// ---------------------------------------------------------------- профили / стойки

const OBSTACLE_ALIASES = {
  forest: "forest", wood: "forest", "лес": "forest", trees: "forest",
  urban: "urban", building: "urban", buildings: "urban", house: "urban", "застройка": "urban", "здание": "urban",
  ridge: "ridge", terrain_fold: "ridge", fold: "ridge", hill: "ridge", "складка": "ridge", "складки": "ridge", "складка местности": "ridge",
};

export function normalizeObstacleType(t) {
  if (t === undefined || t === null || t === "") return null;
  const k = String(t).toLowerCase().trim();
  const n = OBSTACLE_ALIASES[k];
  if (!n) throw new RangeError("Unknown obstacle type: " + t);
  return n;
}

function profileOf(profileId) {
  const p = PROFILES.profiles[profileId];
  if (!p) throw new RangeError("Unknown physical profile: " + profileId);
  return p;
}

/** Высота глаз наблюдателя по стойке или профилю техники. */
export function observerEyeHeightM(opts = {}) {
  if (typeof opts.eyeHeightM === "number") return finite(opts.eyeHeightM, "eyeHeightM");
  const profileId = opts.profileId ?? "soldier";
  const prof = profileOf(profileId);
  if (prof.kind === "vehicle") {
    return prof.kinematics?.observerEyeHeightM ?? prof.heightM * 0.9;
  }
  const stance = opts.stance ?? opts.posture ?? "standing";
  const st = PROFILES.postures[stance];
  if (!st) throw new RangeError("Unknown stance: " + stance);
  return st.eyeHeightM ?? st.exposedHeightM * 0.9;
}

/** Силуэт цели: высота открытой части, низ и ширина по стойке / профилю. */
export function targetSilhouette(opts = {}) {
  const profileId = opts.profileId ?? "soldier";
  const prof = profileOf(profileId);
  const stance = opts.stance ?? opts.posture ?? (prof.kind === "soldier" ? "standing" : "mounted");
  let height;
  let width;
  if (prof.kind === "soldier") {
    const st = PROFILES.postures[stance];
    if (!st) throw new RangeError("Unknown stance: " + stance);
    const sil = postureSilhouette(prof, stance);
    height = sil.exposedHeightM;
    width = prof.widthM * st.silhouetteWidthFactor;
  } else {
    height = prof.heightM;
    width = prof.widthM;
  }
  const length = prof.kind === "soldier" && stance === "prone"
    ? (PROFILES.profiles.soldier_prone_box?.lengthM ?? prof.lengthM)
    : prof.lengthM;
  if (typeof opts.silhouetteHeightM === "number") height = opts.silhouetteHeightM;
  if (typeof opts.widthM === "number") width = opts.widthM;
  const bottom = typeof opts.silhouetteBottomM === "number" ? opts.silhouetteBottomM : 0;
  const top = typeof opts.silhouetteTopM === "number" ? opts.silhouetteTopM : bottom + height;
  return {
    profileId, stance, kind: prof.kind,
    heightM: top - bottom, bottomM: bottom, topM: top,
    widthM: width, lengthM: typeof opts.lengthM === "number" ? opts.lengthM : length,
  };
}

// ---------------------------------------------------------------- рельеф и препятствия

function buildTerrain(terrain, baseObsElev, baseTgtElev, D) {
  let elevFn;
  const segments = [];
  const t = terrain ?? {};
  const pushSeg = (s) => {
    const type = normalizeObstacleType(s.type ?? s.obstacleType);
    if (!type) return;
    const a = s.startM ?? s.fromM ?? s.fromDistanceM;
    const b = s.endM ?? s.toM ?? s.toDistanceM;
    finite(a, "obstacle startM"); finite(b, "obstacle endM");
    segments.push({
      startM: Math.min(a, b), endM: Math.max(a, b), type,
      heightM: s.heightM ?? s.obstacleHeightM,
      density: s.density ?? s.coverDensity,
      extinctionPerM: s.extinctionPerM,
      id: s.id,
    });
  };
  if (Array.isArray(t.obstacles)) t.obstacles.forEach(pushSeg);

  let samples = null;
  if (typeof t === "function") {
    elevFn = (x) => t(x);
  } else if (Array.isArray(t)) {
    samples = t;
  } else if (typeof t.elevationAt === "function") {
    elevFn = (x, p) => t.elevationAt(x, p);
  } else if (Array.isArray(t.samples)) {
    samples = t.samples;
  } else if (typeof t.elevationM === "number") {
    const e = t.elevationM;
    elevFn = () => e;
  }

  const sampleObstacles = [];
  if (samples) {
    const s = samples.map((q) => ({ ...q, distanceM: finite(q.distanceM, "sample distanceM"), elevationM: finite(q.elevationM, "sample elevationM") }))
      .sort((a, b) => a.distanceM - b.distanceM);
    if (s.length === 0) throw new RangeError("terrain samples must not be empty");
    elevFn = (x) => {
      if (x <= s[0].distanceM) return s[0].elevationM;
      if (x >= s[s.length - 1].distanceM) return s[s.length - 1].elevationM;
      let lo = 0; let hi = s.length - 1;
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (s[mid].distanceM <= x) lo = mid; else hi = mid; }
      const a = s[lo]; const b = s[hi];
      const f = (x - a.distanceM) / (b.distanceM - a.distanceM || 1);
      return a.elevationM + (b.elevationM - a.elevationM) * f;
    };
    for (let i = 0; i < s.length; i++) {
      const q = s[i];
      if (q.obstacleType) {
        const end = i + 1 < s.length ? s[i + 1].distanceM : D;
        sampleObstacles.push({ startM: q.distanceM, endM: end, type: normalizeObstacleType(q.obstacleType), heightM: q.obstacleHeightM, density: q.coverDensity, extinctionPerM: q.extinctionPerM });
      }
    }
  }
  if (!elevFn) {
    const e0 = baseObsElev ?? 0;
    const e1 = baseTgtElev ?? e0;
    elevFn = (x) => e0 + (e1 - e0) * (D > 0 ? clamp(x / D, 0, 1) : 0);
  }
  return { elevFn, segments: segments.concat(sampleObstacles) };
}

function obstacleAt(segments, x) {
  // возвращает список препятствий, покрывающих x (полуинтервал [start, end))
  const out = [];
  for (const s of segments) if (x >= s.startM - EPS && x < s.endM - EPS) out.push(s);
  return out;
}

/**
 * Непрерывная LOS между двумя объектами.
 * spec: {
 *   observer, target,                       // MGRS / позиции
 *   observerStance | observer: {stance}, observerEyeHeightM, observerProfileId,
 *   targetStance, targetSilhouetteHeightM, targetProfileId,
 *   observerGroundM, targetGroundM,
 *   terrain: number | fn | samples[] | { elevationM | elevationAt | samples, obstacles },
 *   obstacles: [...],
 *   earthCurvature: bool, refractionK,
 *   sampleStepM
 * }
 */
export function computeLineOfSight(spec = {}) {
  const obsU = normalizePosition(spec.observer);
  const tgtU = normalizePosition(spec.target);
  const D = distanceMeters(obsU, tgtU);
  if (!(D > 0)) throw new RangeError("Observer and target must be distinct positions");
  const az = azimuthDeg(obsU, tgtU);

  const obsDesc = typeof spec.observer === "object" ? spec.observer : {};
  const tgtDesc = typeof spec.target === "object" ? spec.target : {};
  const eyeH = observerEyeHeightM({
    eyeHeightM: spec.observerEyeHeightM ?? obsDesc.eyeHeightM,
    profileId: spec.observerProfileId ?? obsDesc.profileId ?? "soldier",
    stance: spec.observerStance ?? obsDesc.stance ?? obsDesc.posture,
  });
  const sil = targetSilhouette({
    profileId: spec.targetProfileId ?? tgtDesc.profileId ?? "soldier",
    stance: spec.targetStance ?? tgtDesc.stance ?? tgtDesc.posture,
    silhouetteHeightM: spec.targetSilhouetteHeightM ?? tgtDesc.silhouetteHeightM,
    silhouetteBottomM: spec.targetSilhouetteBottomM ?? tgtDesc.silhouetteBottomM,
  });

  let terrain = spec.terrain;
  if (typeof terrain === "number") terrain = { elevationM: terrain };
  if (spec.obstacles) {
    terrain = { ...(terrain && typeof terrain === "object" && !Array.isArray(terrain) && typeof terrain !== "function" ? terrain : (typeof terrain === "function" ? { elevationAt: terrain } : Array.isArray(terrain) ? { samples: terrain } : {})) };
    terrain.obstacles = [...(terrain.obstacles ?? []), ...spec.obstacles];
  }
  const { elevFn, segments } = buildTerrain(terrain, spec.observerGroundM ?? positionElevation(spec.observer), spec.targetGroundM ?? positionElevation(spec.target), D);

  const obsGround = spec.observerGroundM ?? positionElevation(spec.observer) ?? elevFn(0);
  const tgtGround = spec.targetGroundM ?? positionElevation(spec.target) ?? elevFn(D);
  const eyeAlt = obsGround + eyeH;
  const baseAlt = tgtGround + sil.bottomM;
  const topAlt = tgtGround + sil.topM;

  const curv = !!spec.earthCurvature;
  const k = spec.refractionK ?? 0;
  const R = EARTH_RADIUS_M / (1 - k);
  const drop = (x) => (curv ? (x * x) / (2 * R) : 0);

  const step = spec.sampleStepM ?? PROFILES.losOptics?.defaultSampleStepM ?? 1;
  const xs = new Set([0, D]);
  const n = Math.max(2, Math.ceil(D / step));
  for (let i = 1; i < n; i++) xs.add((D * i) / n);
  for (const s of segments) {
    for (const b of [s.startM, s.endM]) {
      if (b > 0 && b < D) { xs.add(b); xs.add(Math.min(D, b + 1e-6)); xs.add(Math.max(0, b - 1e-6)); }
    }
  }
  if (Array.isArray(terrain?.samples ?? (Array.isArray(terrain) ? terrain : null))) {
    for (const q of (terrain.samples ?? terrain)) if (q.distanceM > 0 && q.distanceM < D) xs.add(q.distanceM);
  }
  const dist = [...xs].sort((a, b) => a - b);

  const optics = PROFILES.losOptics?.obstacles ?? {};
  const obsPoint = describePosition(obsU);
  const tgtPoint = describePosition(tgtU);
  const pointAt = (x) => {
    const f = x / D;
    return {
      eastingM: obsPoint.utm.eastingM + (tgtPoint.utm.eastingM - obsPoint.utm.eastingM) * f,
      northingM: obsPoint.utm.northingM + (tgtPoint.utm.northingM - obsPoint.utm.northingM) * f,
      zone: obsPoint.utm.zone,
    };
  };

  const samples = [];
  for (const x of dist) {
    const terr = elevFn(x, pointAt(x));
    let hardTop = terr; // жёсткая преграда (грунт + непрозрачные препятствия)
    let hardType = "terrain";
    let canopyTop = -Infinity; // верх мягкого покрова (лес)
    const soft = [];
    for (const s of obstacleAt(segments, x)) {
      const def = optics[s.type] ?? {};
      const h = s.heightM ?? def.defaultHeightM ?? 0;
      if (s.type === "forest" && !s.opaque) {
        canopyTop = Math.max(canopyTop, terr + h);
        soft.push(s);
      } else if (terr + h > hardTop) {
        hardTop = terr + h;
        hardType = s.type;
      }
    }
    samples.push({
      distanceM: x,
      terrainM: terr,
      hardTopM: hardTop,
      hardTopCorrectedM: hardTop - drop(x),
      hardType,
      canopyTopM: canopyTop === -Infinity ? null : canopyTop,
      canopyCorrectedM: canopyTop === -Infinity ? null : canopyTop - drop(x),
      soft,
      terrainCorrectedM: terr - drop(x),
    });
  }

  // Критическая высота на цели: максимум по промежуточным точкам высоты луча, касающегося жёсткой преграды.
  const eyeC = eyeAlt; // drop(0) = 0
  let critical = -Infinity;
  let blocking = null;
  let minClearTop = Infinity;
  const losAt = (x, zTarget) => eyeC + (zTarget - drop(D) - eyeC) * (x / D);
  for (const s of samples) {
    const x = s.distanceM;
    s.losToTopM = losAt(x, topAlt);
    s.clearanceToTopM = s.losToTopM - s.hardTopCorrectedM;
    if (x <= EPS || x >= D - EPS) continue;
    if (s.clearanceToTopM < minClearTop) minClearTop = s.clearanceToTopM;
    const zg = eyeC + (s.hardTopCorrectedM - eyeC) * (D / x) + drop(D);
    s.grazingTargetAltM = zg;
    if (zg > critical) { critical = zg; blocking = s; }
  }

  const silH = topAlt - baseAlt;
  const visibleBottom = Math.max(baseAlt, critical);
  let visibleFraction = silH > 0 ? clamp((topAlt - visibleBottom) / silH, 0, 1) : (critical < topAlt ? 1 : 0);
  const geometricVisible = visibleFraction > EPS;

  // Пропускание леса: длина пути луча к верху цели (или к наивысшей видимой точке) внутри кроны.
  const aimAlt = geometricVisible ? topAlt : topAlt;
  let forestPathM = 0;
  const extDefault = optics.forest?.extinctionPerM ?? 0.015;
  let opticalDepth = 0;
  for (let i = 0; i + 1 < samples.length; i++) {
    const a = samples[i]; const b = samples[i + 1];
    const dx = b.distanceM - a.distanceM;
    if (dx <= 0) continue;
    const xm = (a.distanceM + b.distanceM) / 2;
    const mid = a.soft.length ? a : (b.soft.length && b.distanceM < D ? b : null);
    if (!mid || !mid.soft.length) continue;
    // интервал принадлежит сегменту, если его начало внутри сегмента
    const inSeg = a.soft.length ? a : null;
    if (!inSeg) continue;
    const ray = losAt(xm, aimAlt);
    const canopy = inSeg.canopyCorrectedM;
    if (canopy === null || ray >= canopy) continue;
    if (ray < inSeg.terrainCorrectedM - 1e-6) continue; // ниже грунта — уже жёстко перекрыто
    forestPathM += dx;
    let ext = 0;
    for (const s of inSeg.soft) {
      const dens = s.density ?? optics.forest?.defaultDensity ?? 1;
      ext += (s.extinctionPerM ?? extDefault) * dens;
    }
    opticalDepth += ext * dx;
  }
  const transmittance = Math.exp(-opticalDepth);
  const threshold = spec.forestBlockTransmittance ?? PROFILES.losOptics?.forestBlockTransmittance ?? 0.05;
  const forestBlocked = transmittance < threshold;
  const hasLOS = geometricVisible && !forestBlocked;

  let blockingPoint = null;
  if (blocking && (critical > baseAlt + EPS)) {
    const bp = pointAt(blocking.distanceM);
    blockingPoint = {
      distanceM: blocking.distanceM,
      terrainM: blocking.terrainM,
      obstacleTopM: blocking.hardTopM,
      obstacleHeightAboveTerrainM: blocking.hardTopM - blocking.terrainM,
      obstacleType: blocking.hardType,
      clearanceM: blocking.clearanceToTopM,
      grazingTargetAltM: critical,
      eastingM: bp.eastingM,
      northingM: bp.northingM,
      mgrs: describePosition(bp).mgrs,
    };
  }
  if (!geometricVisible && forestBlocked === false && !blockingPoint && blocking) {
    // не достигается: critical >= topAlt > baseAlt
  }

  const targetTopC = topAlt - drop(D);
  const elevationAngleDeg = Math.atan2(targetTopC - eyeAlt, D) / DEG;
  const centerAlt = (baseAlt + topAlt) / 2;

  return {
    hasLOS,
    geometricLOS: geometricVisible,
    distanceM: D,
    azimuthDeg: az,
    bearingDeg: az,
    elevationAngleDeg,
    elevationAngleToCenterDeg: Math.atan2(centerAlt - drop(D) - eyeAlt, D) / DEG,
    observerEyeAltM: eyeAlt,
    observerEyeHeightM: eyeH,
    observerGroundM: obsGround,
    targetGroundM: tgtGround,
    targetTopAltM: topAlt,
    targetBaseAltM: baseAlt,
    targetSilhouetteHeightM: silH,
    visibleFraction,
    visibleHeightM: Math.max(0, topAlt - visibleBottom) * (silH > 0 ? 1 : 0),
    transmittance,
    obscuration: 1 - transmittance,
    forestPathM,
    forestBlocked,
    earthCurvatureApplied: curv,
    blockingPoint,
    minClearanceToTopM: minClearTop === Infinity ? null : minClearTop,
    samples: samples.map((s) => ({
      distanceM: s.distanceM,
      terrainM: s.terrainM,
      obstacleTopM: s.hardTopM,
      obstacleType: s.hardType,
      canopyTopM: s.canopyTopM,
      losToTopM: s.losToTopM,
      clearanceToTopM: s.clearanceToTopM,
    })),
  };
}

export const computeLOS = computeLineOfSight;

// ---------------------------------------------------------------- угловые размеры

export function angularSizeRad(sizeM, distanceM) {
  finite(sizeM, "sizeM"); finite(distanceM, "distanceM");
  if (!(distanceM > 0)) throw new RangeError("distanceM must be > 0");
  return 2 * Math.atan(sizeM / (2 * distanceM));
}

export const radToMrad = (r) => r * 1000;
export const radToNatoMils = (r) => (r * NATO_MILS_PER_CIRCLE) / (2 * Math.PI);

/**
 * Угловой размер и эффективная площадь проекции цели.
 * opts: { distanceM, profileId, stance, aspectDeg, visibleFraction, transmittance, heightM, widthM, lengthM }
 */
export function targetAngularSize(opts = {}) {
  const distanceM = finite(opts.distanceM, "distanceM");
  if (!(distanceM > 0)) throw new RangeError("distanceM must be > 0");
  const sil = targetSilhouette({
    profileId: opts.profileId ?? "soldier",
    stance: opts.stance ?? opts.posture,
    silhouetteHeightM: opts.heightM,
    widthM: opts.widthM,
    lengthM: opts.lengthM,
  });
  const aspect = ((opts.aspectDeg ?? 0) % 360) * DEG;
  const c = Math.abs(Math.cos(aspect));
  const s = Math.abs(Math.sin(aspect));
  const vf = clamp(opts.visibleFraction ?? 1, 0, 1);
  const tr = clamp(opts.transmittance ?? 1, 0, 1);
  const projectedWidthM = sil.widthM * c + sil.lengthM * s;
  const projectedHeightM = sil.heightM;
  const projectedAreaM2 = projectedWidthM * projectedHeightM;
  const frontalAreaM2 = sil.widthM * sil.heightM; // вид спереди, aspect 0
  const effectiveAreaM2 = projectedAreaM2 * vf * tr;

  const hRad = angularSizeRad(projectedHeightM * vf, distanceM);
  const wRad = angularSizeRad(projectedWidthM, distanceM);
  return {
    distanceM,
    profileId: sil.profileId,
    stance: sil.stance,
    aspectDeg: opts.aspectDeg ?? 0,
    heightM: projectedHeightM,
    widthM: sil.widthM,
    lengthM: sil.lengthM,
    projectedWidthM,
    projectedHeightM,
    visibleFraction: vf,
    transmittance: tr,
    frontalAreaM2,
    projectedAreaM2,
    effectiveAreaM2,
    effectiveFrontalAreaM2: effectiveAreaM2,
    angularHeightRad: hRad,
    angularWidthRad: wRad,
    angularHeightMrad: hRad * 1000,
    angularWidthMrad: wRad * 1000,
    angularHeightDeg: hRad / DEG,
    angularWidthDeg: wRad / DEG,
    angularHeightMils: radToNatoMils(hRad),
    angularSizeMrad: hRad * 1000,
    solidAngleSr: effectiveAreaM2 / (distanceM * distanceM),
  };
}

// ---------------------------------------------------------------- кинематика техники

export function vehicleKinematics(profileId, opts = {}) {
  const p = profileOf(profileId);
  if (!p.kinematics) throw new RangeError("Profile has no extended kinematics: " + profileId);
  const base = { profileId, massKg: p.massKg, maxRoadSpeedMps: p.maxRoadSpeedMps, maxOffroadSpeedMps: p.maxOffroadSpeedMps, ...p.kinematics };
  const e = effectiveVehicleMass(profileId, opts);
  return {
    ...base,
    driveType: e.driveType,
    baseMassKg: e.baseMassKg,
    payloadKg: e.payloadKg,
    maxPayloadKg: e.maxPayloadKg,
    totalMassKg: e.totalMassKg,
    loadRatio: e.loadRatio,
    massRatio: e.massRatio,
    overloaded: e.overloaded,
    effectiveMaxClimbDeg: e.effectiveMaxClimbDeg,
    effectiveMaxSideSlopeDeg: e.effectiveMaxSideSlopeDeg,
    powerToWeightRatio: e.powerToWeightRatio,
  };
}

function surfaceFactors(surface) {
  const name = canonicalSurface(surface);
  const grip = PROFILES.surfaceGrip?.[name];
  if (!grip) throw new RangeError("Unknown terrain surface: " + name);
  return { name, ...grip };
}

/**
 * Радиус разворота при скорости speedMps.
 * Геометрический минимум (колёсный БТР) и ограничение по боковому ускорению v^2/(mu*g).
 */
export function turningRadius(profileId, speedMps = 0, opts = {}) {
  const k = vehicleKinematics(profileId, opts);
  finite(speedMps, "speedMps");
  const surf = surfaceFactors(opts.surface);
  // груз повышает центр тяжести: безопасное боковое ускорение немного снижается
  const loadLatFactor = 1 / (1 + 0.15 * Math.min(k.loadRatio, 1.5));
  const mu = k.lateralGripMu * surf.gripFactor * loadLatFactor;
  const geometric = k.runningGear === "tracked" && k.pivotTurn ? k.minTurningRadiusM : k.minTurningRadiusM;
  const speedLimited = speedMps > 0 ? (speedMps * speedMps) / (mu * G) : 0;
  const radius = Math.max(geometric, speedLimited);
  return {
    profileId,
    runningGear: k.runningGear,
    pivotTurn: !!k.pivotTurn,
    geometricMinRadiusM: geometric,
    speedLimitedRadiusM: speedLimited,
    turningRadiusM: radius,
    minTurningRadiusM: radius,
    pivotPossible: !!k.pivotTurn && speedMps <= (k.pivotMaxSpeedMps ?? 0) + EPS,
    lateralAccelLimitMps2: mu * G,
    payloadKg: k.payloadKg,
    loadRatio: k.loadRatio,
    totalMassKg: k.totalMassKg,
  };
}

/** Замедление при торможении с учётом уклона (slopeDeg > 0 — в гору по ходу), сцепления и сопротивления качению. */
export function brakingDeceleration(profileId, opts = {}) {
  const k = vehicleKinematics(profileId, opts);
  const slope = (opts.slopeDeg ?? 0) * DEG;
  const surf = surfaceFactors(opts.surface);
  // тормозное усилие рассчитано на базовую массу: с грузом замедление падает как m0 / (m0 + груз)
  const brake = (opts.emergency ? k.emergencyBrakeDecelMps2 : k.serviceBrakeDecelMps2) / k.massRatio;
  // сцепление: базовый коэффициент продольного сцепления, на мягких покрытиях — не выше сцепления движителя с покрытием
  const muLong = k.terrainTraction ? Math.min(k.longitudinalGripMu * surf.gripFactor, tractionMu(k, surf.name)) : k.longitudinalGripMu * surf.gripFactor;
  const gripLimit = muLong * G * Math.cos(slope);
  const brakeEff = Math.min(brake, gripLimit);
  const gravity = G * Math.sin(slope);
  const rolling = k.rollingResistanceCoeff * surf.rollingResistanceFactor * G * Math.cos(slope);
  // Тормозное замедление: тормоза (в пределах сцепления) + составляющая веса вдоль уклона.
  // На ровной поверхности stoppingDistance = v^2 / (2 * a_brake).
  return { brakeEffMps2: brakeEff, gravityMps2: gravity, rollingMps2: rolling, decelMps2: brakeEff + gravity, payloadKg: k.payloadKg, loadRatio: k.loadRatio, totalMassKg: k.totalMassKg };
}

export function stoppingDistance(profileId, speedMps, opts = {}) {
  finite(speedMps, "speedMps");
  const b = brakingDeceleration(profileId, opts);
  const distanceM = b.decelMps2 > EPS ? (speedMps * speedMps) / (2 * b.decelMps2) : Infinity;
  const timeS = b.decelMps2 > EPS ? speedMps / b.decelMps2 : Infinity;
  return { profileId, speedMps, stoppingDistanceM: distanceM, stoppingTimeS: timeS, ...b };
}

/** Способность преодолеть подъём (с учётом покрытия и груза; без груза на асфальте — прежнее поведение). */
export function gradeability(profileId, slopeDeg, opts = {}) {
  const k = vehicleKinematics(profileId, opts);
  const p = profileOf(profileId);
  finite(slopeDeg, "slopeDeg");
  const slope = slopeDeg * DEG;
  const surf = surfaceFactors(opts.surface);
  const gravity = G * Math.sin(slope);
  const rolling = k.rollingResistanceCoeff * surf.rollingResistanceFactor * G * Math.cos(slope);
  const muLong = k.terrainTraction ? tractionMu(k, surf.name) : k.longitudinalGripMu * surf.gripFactor;
  const tractionLimit = muLong * G * Math.cos(slope);
  // Тяга на малой скорости: достаточна для предельного подъёма maxClimbDeg на сухом покрытии, но не выше сцепления.
  const mc = ((k.maxClimbDeg ?? k.maxSlopeDeg) * Math.PI) / 180;
  const driveEmpty = Math.max(k.accelMps2, G * Math.sin(mc) + k.rollingResistanceCoeff * G * Math.cos(mc)) + 1e-9;
  const drive = driveEmpty / k.massRatio;
  const available = Math.min(drive, tractionLimit);
  const netAccel = available - gravity - rolling;
  const maxClimb = k.maxClimbDeg ?? k.maxSlopeDeg;
  const eff = effectiveVehicleMass(profileId, opts);
  const effClimb = eff.effectiveMaxClimbDeg;
  const withinLimit = slopeDeg <= maxClimb + EPS && slopeDeg <= effClimb + 1e-9;
  const canClimb = withinLimit && (netAccel > 0 || slopeDeg <= effClimb + 1e-9) && slopeDeg > -90 && !k.overloaded;
  const base = opts.surface && canonicalSurface(opts.surface) !== "asphalt" ? p.maxOffroadSpeedMps : p.maxRoadSpeedMps;
  const flatNet = Math.min(drive, muLong * G) - k.rollingResistanceCoeff * surf.rollingResistanceFactor * G;
  let maxSustainableSpeedMps = 0;
  if (canClimb) {
    let ratio = slopeDeg > 0 ? clamp(netAccel / Math.max(flatNet, EPS), 0, 1) : 1;
    // если предел задан тягой/грузом, используем запас до эффективного предела
    if (slopeDeg > 0 && ratio <= 0) ratio = clamp(1 - slopeDeg / Math.max(effClimb, EPS), 0, 1);
    const slopeFactor = slopeDeg > 0 ? clamp(1 - slopeDeg / Math.max(effClimb, EPS), 0, 1) : 1;
    maxSustainableSpeedMps = base * Math.sqrt(ratio) * (0.5 + 0.5 * slopeFactor) * (PROFILES.terrainSurfaces[surf.name]?.vehicleFactor ?? 1) / Math.sqrt(k.massRatio);
    if (slopeDeg <= 0) maxSustainableSpeedMps = base * (PROFILES.terrainSurfaces[surf.name]?.vehicleFactor ?? 1) / Math.sqrt(k.massRatio);
  }
  let reason = "ok";
  if (k.overloaded) reason = "overloaded";
  else if (!canClimb && slopeDeg > 0) {
    reason = slopeDeg > eff.tractionLimitedClimbDeg + 1e-9 && eff.tractionLimitedClimbDeg < eff.nominalMaxClimbDeg ? "insufficient_traction" : "exceeds_climb_limit";
  }
  return {
    profileId,
    slopeDeg,
    maxSlopeDeg: k.maxSlopeDeg,
    maxClimbDeg: maxClimb,
    maxSideSlopeDeg: k.maxSideSlopeDeg,
    gravityComponentMps2: gravity,
    rollingResistanceMps2: rolling,
    tractionLimitMps2: tractionLimit,
    netAccelMps2: netAccel,
    canClimbSlope: canClimb,
    stalled: !canClimb && slopeDeg > 0,
    maxSustainableSpeedMps,
    driveType: k.driveType,
    surface: surf.name,
    payloadKg: k.payloadKg,
    loadRatio: k.loadRatio,
    totalMassKg: k.totalMassKg,
    overloaded: k.overloaded,
    effectiveMaxClimbDeg: effClimb,
    effectiveMaxSideSlopeDeg: eff.effectiveMaxSideSlopeDeg,
    tractionLimitedClimbDeg: eff.tractionLimitedClimbDeg,
    reason,
  };
}

/**
 * Детерминированное интегрирование продольного движения за dt.
 * state: { speedMps, distanceM? }
 * control: { throttle: -1..1 } либо { mode: "accelerate"|"brake"|"emergency_brake"|"coast" }, slopeDeg, surface
 */
export function integrateVehicleMotion(profileId, state = {}, dtSec = 0, control = {}) {
  const k = vehicleKinematics(profileId, control);
  const p = profileOf(profileId);
  if (!(dtSec >= 0)) throw new RangeError("dtSec must be >= 0");
  let v = state.speedMps ?? 0;
  finite(v, "speedMps");
  const slopeDeg = control.slopeDeg ?? 0;
  const slope = slopeDeg * DEG;
  const surf = surfaceFactors(control.surface);
  let mode = control.mode;
  let throttle = control.throttle;
  if (!mode) {
    if (typeof throttle === "number") mode = throttle > 0 ? "accelerate" : throttle < 0 ? "brake" : "coast";
    else { mode = "coast"; throttle = 0; }
  }
  const mag = typeof throttle === "number" ? Math.abs(throttle) : 1;
  const vmax = ((surf.name === "asphalt" ? p.maxRoadSpeedMps : p.maxOffroadSpeedMps) * (PROFILES.terrainSurfaces[surf.name]?.vehicleFactor ?? 1)) / Math.sqrt(k.massRatio);
  const rolling = k.rollingResistanceCoeff * surf.rollingResistanceFactor * G * Math.cos(slope);
  const gravity = G * Math.sin(slope);
  const v0 = v;
  let a;
  if (mode === "accelerate") {
    const muLong = k.terrainTraction ? Math.min(k.longitudinalGripMu * surf.gripFactor, tractionMu(k, surf.name)) : k.longitudinalGripMu * surf.gripFactor;
    const traction = Math.min((k.accelMps2 * mag + k.rollingResistanceCoeff * G * mag) / k.massRatio, muLong * G * Math.cos(slope));
    a = traction - gravity - rolling;
  } else if (mode === "brake" || mode === "emergency_brake") {
    const b = brakingDeceleration(profileId, { slopeDeg, surface: surf.name, emergency: mode === "emergency_brake", payloadKg: control.payloadKg, loadRatio: control.loadRatio });
    a = -(b.brakeEffMps2 * mag) - gravity;
  } else {
    a = -gravity - (v > 0 ? rolling : 0);
  }

  let dist = 0;
  let t = dtSec;
  if (mode === "brake" || mode === "emergency_brake" || a < 0) {
    // движение вперёд до остановки
    if (v <= 0 && a <= 0) {
      // на месте: если тяги нет, стоим; если стоим на спуске без тормоза — пока не катимся назад (модель только вперёд)
      v = 0;
    } else if (a < 0) {
      const tStop = v / -a;
      if (tStop < dtSec && (mode !== "coast" || true)) {
        dist = (v * v) / (2 * -a);
        v = 0;
        if (mode === "accelerate") {
          // после остановки может удерживаться
        }
      } else {
        dist = v * dtSec + 0.5 * a * dtSec * dtSec;
        v = v + a * dtSec;
      }
    } else {
      dist = v * dtSec + 0.5 * a * dtSec * dtSec;
      v = v + a * dtSec;
    }
  } else {
    dist = v * dtSec + 0.5 * a * dtSec * dtSec;
    v = v + a * dtSec;
  }
  if (v > vmax) {
    // ограничение максимальной скоростью: грубое — обрезаем скорость
    v = vmax;
  }
  if (v < 0) v = 0;
  return {
    profileId,
    speedMps: v,
    previousSpeedMps: v0,
    accelerationMps2: a,
    distanceM: (state.distanceM ?? 0) + Math.max(0, dist),
    traveledM: Math.max(0, dist),
    momentumKgMps: k.totalMassKg * v,
    payloadKg: k.payloadKg,
    totalMassKg: k.totalMassKg,
    dtSec: t,
    mode,
  };
}

export function timeToSpeed(profileId, fromMps, toMps, opts = {}) {
  const k = vehicleKinematics(profileId, opts);
  const slope = (opts.slopeDeg ?? 0) * DEG;
  const surf = surfaceFactors(opts.surface);
  const rolling = k.rollingResistanceCoeff * surf.rollingResistanceFactor * G * Math.cos(slope);
  // согласовано с integrateVehicleMotion: на разгоне тяга компенсирует сопротивление качению
  const a = k.accelMps2 / k.massRatio - G * Math.sin(slope) - (k.massRatio > 1 ? rolling * (1 - 1 / k.massRatio) : 0);
  if (toMps <= fromMps) return 0;
  if (a <= EPS) return Infinity;
  return (toMps - fromMps) / a;
}

// ---------------------------------------------------------------- груз и проходимость по уклонам

const SURFACE_ALIASES = PROFILES.slopeLoadModel?.surfaceAliases ?? { road: "asphalt" };

function canonicalSurface(surface) {
  const n = surface ?? "asphalt";
  return SURFACE_ALIASES[n] ?? n;
}

function resolveLoad(p, opts = {}) {
  const kin = p.kinematics ?? {};
  const maxPayloadKg = kin.maxPayloadKg ?? p.maxPayloadKg ?? 0;
  let payloadKg = 0;
  if (typeof opts.payloadKg === "number") payloadKg = finite(opts.payloadKg, "payloadKg");
  else if (typeof opts.loadRatio === "number") payloadKg = finite(opts.loadRatio, "loadRatio") * maxPayloadKg;
  if (payloadKg < 0) throw new RangeError("payloadKg must be >= 0");
  const loadRatio = maxPayloadKg > 0 ? payloadKg / maxPayloadKg : (payloadKg > 0 ? Infinity : 0);
  const baseMassKg = p.massKg ?? p.bodyMassKg ?? 0;
  return {
    baseMassKg,
    payloadKg,
    maxPayloadKg,
    totalMassKg: baseMassKg + payloadKg,
    loadRatio,
    overloaded: payloadKg > maxPayloadKg + 1e-9,
    massRatio: baseMassKg > 0 ? (baseMassKg + payloadKg) / baseMassKg : 1,
  };
}

function tractionMu(kin, surface) {
  const t = kin.terrainTraction ?? {};
  if (typeof t[surface] === "number") return t[surface];
  const grip = PROFILES.surfaceGrip?.[surface];
  return (kin.longitudinalGripMu ?? 0.6) * (grip?.gripFactor ?? 1);
}

/**
 * Эффективные параметры машины с учётом груза.
 * opts: { payloadKg | loadRatio, surface }
 */
export function effectiveVehicleMass(profileId, opts = {}) {
  const p = profileOf(profileId);
  if (!p.kinematics) throw new RangeError("Profile has no extended kinematics: " + profileId);
  const kin = p.kinematics;
  const load = resolveLoad(p, opts);
  const surface = canonicalSurface(opts.surface);
  if (!PROFILES.surfaceGrip?.[surface]) throw new RangeError("Unknown terrain surface: " + surface);
  const driveType = kin.driveType ?? p.driveType ?? kin.runningGear ?? "tracked";
  const nominalClimb = kin.maxClimbDeg ?? kin.maxSlopeDeg ?? 30;
  const nominalSide = kin.maxSideSlopeDeg ?? 25;
  const lr = Math.min(load.loadRatio, 1.5);

  // 1) номинальный предел минус штраф за груз
  const loadClimb = nominalClimb - (kin.loadSlopePenaltyDeg ?? 3) * lr;
  // 2) тяга: tan(theta) <= mu_surface - c_rr_surface
  const surf = PROFILES.surfaceGrip[surface];
  const mu = tractionMu(kin, surface);
  const crr = (kin.rollingResistanceCoeff ?? 0.05) * (surf.rollingResistanceFactor ?? 1);
  const tractionClimb = Math.atan(Math.max(0, mu - crr)) / DEG;
  // 3) мощность: тяговое усилие делится на полную массу
  const mc = nominalClimb * DEG;
  const driveEmpty = Math.max(kin.accelMps2 ?? 1, G * Math.sin(mc) + (kin.rollingResistanceCoeff ?? 0.05) * G * Math.cos(mc));
  const driveLoaded = driveEmpty / load.massRatio;
  // sin(theta) + c_rr cos(theta) = drive/g  => theta = asin(d / sqrt(1+crr^2)) - atan(crr)
  const crr0 = kin.rollingResistanceCoeff ?? 0.05;
  const dd = Math.min(1, driveLoaded / G / Math.sqrt(1 + crr0 * crr0));
  const powerClimb = Math.max(0, Math.asin(dd) - Math.atan(crr0)) / DEG;

  let effectiveMaxClimbDeg = Math.max(0, Math.min(loadClimb, tractionClimb, powerClimb + 0.5));
  // поперечная устойчивость: выше центр тяжести с грузом
  const cg = kin.cgHeightM ?? 1.1;
  const cgLoaded = cg * (1 + 0.25 * lr * (load.payloadKg / Math.max(load.baseMassKg, 1)) * 4);
  let effectiveMaxSideSlopeDeg = Math.max(0, nominalSide - (kin.loadSideSlopePenaltyDeg ?? 4) * lr);
  // боковое сцепление ограничивает поперечный уклон на скользком покрытии
  const sideTraction = Math.atan(Math.max(0, mu)) / DEG;
  effectiveMaxSideSlopeDeg = Math.min(effectiveMaxSideSlopeDeg, sideTraction);
  if (load.overloaded) { effectiveMaxClimbDeg = 0; effectiveMaxSideSlopeDeg = 0; }

  const specPower = kin.specificPowerKwPerT ?? 14;
  return {
    profileId,
    driveType,
    surface,
    ...load,
    nominalMaxClimbDeg: nominalClimb,
    nominalMaxSideSlopeDeg: nominalSide,
    loadLimitedClimbDeg: loadClimb,
    tractionLimitedClimbDeg: tractionClimb,
    powerLimitedClimbDeg: powerClimb,
    tractionMu: mu,
    effectiveMaxClimbDeg,
    effectiveMaxSideSlopeDeg,
    cgHeightM: cg,
    cgHeightLoadedM: cgLoaded,
    powerToWeightRatio: specPower * (load.baseMassKg / Math.max(load.totalMassKg, 1)),
    specificPowerKwPerT: specPower * (load.baseMassKg / Math.max(load.totalMassKg, 1)),
  };
}

/**
 * Проходимость склона для машины с учётом продольного и поперечного уклона, покрытия и груза.
 * spec: { climbDeg, sideSlopeDeg, surface, payloadKg, loadRatio }
 */
export function evaluateSlopePassability(profileId, spec = {}) {
  const climbDeg = spec.climbDeg ?? spec.slopeDeg ?? 0;
  const sideSlopeDeg = spec.sideSlopeDeg ?? 0;
  finite(climbDeg, "climbDeg"); finite(sideSlopeDeg, "sideSlopeDeg");
  const e = effectiveVehicleMass(profileId, spec);
  const climbPassable = !e.overloaded && climbDeg <= e.effectiveMaxClimbDeg + 1e-9;
  const sideSlopePassable = !e.overloaded && Math.abs(sideSlopeDeg) <= e.effectiveMaxSideSlopeDeg + 1e-9;
  let reason = "ok";
  if (e.overloaded) reason = "overloaded";
  else if (!climbPassable) {
    reason = climbDeg > e.tractionLimitedClimbDeg + 1e-9 && e.tractionLimitedClimbDeg < e.nominalMaxClimbDeg ? "insufficient_traction" : "exceeds_climb_limit";
  } else if (!sideSlopePassable) reason = "exceeds_side_slope_limit";
  const g = gradeability(profileId, climbDeg, spec);
  const passable = climbPassable && sideSlopePassable && (climbDeg <= 0 || g.canClimbSlope || climbDeg <= e.effectiveMaxClimbDeg);
  return {
    profileId,
    driveType: e.driveType,
    surface: e.surface,
    climbDeg,
    sideSlopeDeg,
    payloadKg: e.payloadKg,
    loadRatio: e.loadRatio,
    totalMassKg: e.totalMassKg,
    overloaded: e.overloaded,
    passable: climbPassable && sideSlopePassable,
    canClimb: climbPassable,
    climbPassable,
    sideSlopePassable,
    effectiveMaxClimbDeg: e.effectiveMaxClimbDeg,
    effectiveMaxSideSlopeDeg: e.effectiveMaxSideSlopeDeg,
    tractionLimitedClimbDeg: e.tractionLimitedClimbDeg,
    maxSpeedMps: climbPassable && sideSlopePassable ? g.maxSustainableSpeedMps : 0,
    reason: passable || reason !== "ok" ? reason : reason,
  };
}

// ---------------------------------------------------------------- опорные точки Гостомеля (AO, 36UUB)

const REFERENCE_RAW = [
  { id: "antonov_rwy15_threshold", nameRu: "Аэропорт Антонов, порог ВПП 15", lat: 50.617698669433594, lon: 30.181299209594727, elevationM: 156, aoRu: "Аэропорт Антонов (Гостомель), северо-западный порог ВПП 15/33", source: "OurAirports runways.csv UKKM" },
  { id: "antonov_rwy33_threshold", nameRu: "Аэропорт Антонов, порог ВПП 33", lat: 50.589298248291016, lon: 30.202600479125977, elevationM: 154, aoRu: "Аэропорт Антонов (Гостомель), юго-восточный порог ВПП 15/33", source: "OurAirports runways.csv UKKM" },
  { id: "antonov_airport_ref", nameRu: "Аэропорт Антонов, контрольная точка аэродрома", lat: 50.6035, lon: 30.1919, elevationM: 156, aoRu: "Аэропорт Антонов (Гостомель), ARP", source: "Wikipedia / OurAirports UKKM" },
  { id: "hostomel_center", nameRu: "Гостомель, центр посёлка", lat: 50.56917, lon: 30.26528, elevationM: 111, aoRu: "Посёлок Гостомель, центр", source: "Wikipedia Gostomel" },
  { id: "irpin_bridge_hostomel", nameRu: "Мост через р. Ирпень у Гостомеля", lat: 50.55333, lon: 30.28444, elevationM: 107, aoRu: "Переправа через р. Ирпень (Мостище)", source: "Wikipedia Irpin Bridge, Hostomel" },
  { id: "moshchun_forest_edge", nameRu: "Мощун, окраина у леса", lat: 50.603, lon: 30.313, elevationM: 114, aoRu: "Мощун, восточная часть AO у леса", source: "Wikipedia Moshchun" },
  { id: "bucha_station_approach", nameRu: "Станция Буча, подход со стороны Гостомеля", lat: 50.54889, lon: 30.22139, elevationM: 134, aoRu: "Буча, железнодорожная станция, юго-западный подход", source: "Wikipedia Bucha railway station" },
];

export const HOSTOMEL_AO_REFERENCE_POINTS = Object.freeze(REFERENCE_RAW.map((r) => {
  const mgrs = latLonToMgrs(r.lat, r.lon, 1);
  const u = toUtm(mgrs);
  return Object.freeze({
    ...r,
    mgrs,
    mgrs1m: mgrs,
    mgrs10m: latLonToMgrs(r.lat, r.lon, 10),
    mgrs100m: latLonToMgrs(r.lat, r.lon, 100),
    zone: u.zone,
    eastingM: u.eastingM,
    northingM: u.northingM,
    gridZone: mgrs.slice(0, 3),
    square: mgrs.slice(3, 5),
  });
}));

export function hostomelReferencePoint(id) {
  const p = HOSTOMEL_AO_REFERENCE_POINTS.find((q) => q.id === id);
  if (!p) throw new RangeError("Unknown Hostomel reference point: " + id);
  return p;
}

export { distanceMeters, azimuthDeg, offsetMeters, mgrsToLatLon, latLonToMgrs, utmToMgrs };
