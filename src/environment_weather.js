// Блок 7. Физика среды, местности и погоды: единая матрица типов местности,
// линия горизонта «рельеф + препятствие», уклон и тип ходовой, взаимодействие
// местности с боевой частью, облачность и туман, осадки, ветер и температура,
// освещённость и фаза Луны, кривизна Земли и рефракция, локальные зоны среды.
// Чистый ES-модуль без DOM, полностью детерминированный (src/rng.js), без сеточной привязки результата.

import { createRng } from "./rng.js";
import weatherParams from "../data/battle_weather_params.json" with { type: "json" };
import {
  obstacleHeightAt as demObstacleHeightAt,
  computeSlopeMobility as demComputeSlopeMobility,
  findCostOptimalRoute as demFindCostOptimalRoute,
  normalizeMobilityType,
  normalizeSurfaceType,
  SLOPE_MOBILITY_LIMITS,
  elevationAt as demElevationAt,
} from "./terrain_dem.js";

export const ENVIRONMENT_WEATHER_CONTRACT_VERSION = "1.0.0";

const DEG = Math.PI / 180;
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;
const r4 = (v) => Math.round(v * 10000) / 10000;
const num = (v, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d);

function deepFreeze(o) {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

// Детерминированный поток на случай, если вызывающая сторона передаёт seed для вариаций среды.
export function createEnvironmentRng(seed = 1) { return createRng(seed); }

// ================================================================== 1. Матрица типов местности

export const LAND_COVER_TYPES = Object.freeze([
  "open_field", "forest", "urban_light", "urban_dense", "marsh_wetland", "road_paved",
  "dirt_road", "water", "ravine", "industrial", "trench_field",
]);

export const LAND_COVER_MATRIX = deepFreeze({
  open_field: {
    id: "open_field", labelRu: "открытое поле", obstacleHeightM: 0.5,
    mobilityMult: { tracked: 0.85, wheeled: 0.75, foot: 0.95 },
    coverFactor: 0.05, concealmentOptics: 0.05, concealmentThermal: 0.04, concealmentRadar: 0.03,
    enclosed: false, overheadCover: false,
  },
  forest: {
    id: "forest", labelRu: "лес", obstacleHeightM: 18,
    mobilityMult: { tracked: 0.35, wheeled: 0.18, foot: 0.62 },
    coverFactor: 0.55, concealmentOptics: 0.82, concealmentThermal: 0.48, concealmentRadar: 0.4,
    enclosed: false, overheadCover: true,
  },
  urban_light: {
    id: "urban_light", labelRu: "малоэтажная застройка", obstacleHeightM: 10,
    mobilityMult: { tracked: 0.55, wheeled: 0.6, foot: 0.7 },
    coverFactor: 0.62, concealmentOptics: 0.58, concealmentThermal: 0.5, concealmentRadar: 0.55,
    enclosed: true, overheadCover: true,
  },
  urban_dense: {
    id: "urban_dense", labelRu: "плотная многоэтажная застройка", obstacleHeightM: 28,
    mobilityMult: { tracked: 0.4, wheeled: 0.45, foot: 0.62 },
    coverFactor: 0.82, concealmentOptics: 0.78, concealmentThermal: 0.7, concealmentRadar: 0.72,
    enclosed: true, overheadCover: true,
  },
  marsh_wetland: {
    id: "marsh_wetland", labelRu: "болото, заболоченная пойма", obstacleHeightM: 1.2,
    mobilityMult: { tracked: 0.28, wheeled: 0.08, foot: 0.4 },
    coverFactor: 0.12, concealmentOptics: 0.18, concealmentThermal: 0.1, concealmentRadar: 0.08,
    enclosed: false, overheadCover: false,
  },
  road_paved: {
    id: "road_paved", labelRu: "дорога с твёрдым покрытием", obstacleHeightM: 0,
    mobilityMult: { tracked: 1.0, wheeled: 1.15, foot: 1.05 },
    coverFactor: 0.04, concealmentOptics: 0.02, concealmentThermal: 0.02, concealmentRadar: 0.02,
    enclosed: false, overheadCover: false,
  },
  dirt_road: {
    id: "dirt_road", labelRu: "грунтовая дорога", obstacleHeightM: 0,
    mobilityMult: { tracked: 0.9, wheeled: 0.85, foot: 1.0 },
    coverFactor: 0.05, concealmentOptics: 0.04, concealmentThermal: 0.03, concealmentRadar: 0.03,
    enclosed: false, overheadCover: false,
  },
  water: {
    id: "water", labelRu: "водная преграда", obstacleHeightM: 0,
    mobilityMult: { tracked: 0, wheeled: 0, foot: 0.15 },
    coverFactor: 0.02, concealmentOptics: 0.0, concealmentThermal: 0.0, concealmentRadar: 0.0,
    enclosed: false, overheadCover: false,
  },
  ravine: {
    id: "ravine", labelRu: "овраг, балка", obstacleHeightM: 0,
    mobilityMult: { tracked: 0.45, wheeled: 0.25, foot: 0.55 },
    coverFactor: 0.48, concealmentOptics: 0.42, concealmentThermal: 0.3, concealmentRadar: 0.28,
    enclosed: false, overheadCover: false,
  },
  industrial: {
    id: "industrial", labelRu: "промышленная зона", obstacleHeightM: 12,
    mobilityMult: { tracked: 0.5, wheeled: 0.55, foot: 0.68 },
    coverFactor: 0.74, concealmentOptics: 0.66, concealmentThermal: 0.58, concealmentRadar: 0.62,
    enclosed: true, overheadCover: true,
  },
  trench_field: {
    id: "trench_field", labelRu: "поле с окопами", obstacleHeightM: 0.6,
    mobilityMult: { tracked: 0.5, wheeled: 0.32, foot: 0.72 },
    coverFactor: 0.78, concealmentOptics: 0.46, concealmentThermal: 0.34, concealmentRadar: 0.22,
    enclosed: false, overheadCover: false,
  },
});

const LAND_COVER_ALIASES = Object.freeze({
  asphalt: "road_paved", paved: "road_paved", road: "road_paved", highway: "road_paved", paved_road: "road_paved",
  concrete_road: "road_paved", runway: "road_paved",
  dirt: "dirt_road", unpaved: "dirt_road", gravel: "dirt_road", track: "dirt_road",
  field: "open_field", open: "open_field", meadow: "open_field", grass: "open_field", farmland: "open_field",
  woods: "forest", wood: "forest", treeline: "forest",
  building: "urban_light", buildings: "urban_light", urban: "urban_light", village: "urban_light", low_rise: "urban_light",
  city: "urban_dense", dense_urban: "urban_dense", high_rise: "urban_dense", multistory: "urban_dense",
  marsh: "marsh_wetland", swamp: "marsh_wetland", wetland: "marsh_wetland", bog: "marsh_wetland", floodplain: "marsh_wetland",
  river: "water", lake: "water", pond: "water",
  gully: "ravine", balka: "ravine",
  factory: "industrial", warehouse: "industrial", hangar: "industrial",
  trench: "trench_field", trenches: "trench_field", standing_trench: "trench_field", hasty: "trench_field",
});

/** Профиль типа местности; неизвестный тип -> открытое поле (fallback), результат — копия. */
export function getLandCoverProfile(type) {
  const raw = String(type ?? "open_field").toLowerCase().trim().replace(/[\s-]+/g, "_");
  let id = raw;
  let resolvedBy = "exact";
  if (!(id in LAND_COVER_MATRIX)) {
    if (raw in LAND_COVER_ALIASES) { id = LAND_COVER_ALIASES[raw]; resolvedBy = "alias"; }
    else { id = "open_field"; resolvedBy = "fallback"; }
  }
  const p = LAND_COVER_MATRIX[id];
  return {
    ...p,
    mobilityMult: { ...p.mobilityMult },
    requestedType: type ?? null,
    resolvedBy,
  };
}

// ================================================================== 9. Кривизна Земли и рефракция

export const EARTH_RADIUS_M = 6371000;

/**
 * Коэффициенты рефракции по диапазонам. Как и в src/fow_istar.js, коэффициент
 * умножает саму дальность горизонта k·3,57·(√h1 + √h2), а не радиус Земли.
 */
export const REFRACTION_COEFFICIENTS = deepFreeze({
  optics: 1.06, optical: 1.06, laser: 1.06,
  ir: 1.23, thermal: 1.23, vhf: 1.23,
  radar: 1.5, microwave: 1.5,
});

export const HORIZON_BASE_FACTOR = 3.57; // км на √м, как RADIO_HORIZON_FACTOR в src/fow_istar.js

export function refractionCoefficient(band = "optics") {
  const k = REFRACTION_COEFFICIENTS[String(band ?? "optics").toLowerCase().trim()];
  return k ?? REFRACTION_COEFFICIENTS.optics;
}

/** Дальность горизонта (оптического/ИК/радиолокационного), м. */
export function computeHorizonDistanceM(h1M, h2M, band = "optics") {
  const k = refractionCoefficient(band);
  return k * HORIZON_BASE_FACTOR * 1000 * (Math.sqrt(Math.max(0, num(h1M))) + Math.sqrt(Math.max(0, num(h2M))));
}

/**
 * Прогиб от кривизны Земли.
 * Одиночный прогиб на дистанции d: d² / (2·R_eff).
 * Промежуточная точка луча (хорды) между концами: d1·d2 / (2·R_eff), где d2 = totalDistanceM − fromStartM.
 * Эффективный радиус согласован с линейным коэффициентом горизонта: R_eff = R·k²,
 * тогда касательная из высоты h уходит на k·√(2·R·h).
 */
export function computeEarthCurvatureDropM(distanceM, band = "optics", options = {}) {
  const k = refractionCoefficient(band);
  const Reff = EARTH_RADIUS_M * k * k;
  const d = Math.max(0, num(distanceM));
  const singleEndedDropM = (d * d) / (2 * Reff);
  const total = typeof options.totalDistanceM === "number" ? Math.max(0, options.totalDistanceM) : null;
  let chordBulgeM = null;
  let d1 = null;
  let d2 = null;
  if (total !== null) {
    d1 = clamp(typeof options.fromStartM === "number" ? options.fromStartM : d, 0, total);
    d2 = total - d1;
    chordBulgeM = (d1 * d2) / (2 * Reff);
  }
  return {
    band: String(band ?? "optics"),
    refractionK: k,
    effectiveEarthRadiusM: r2(Reff),
    distanceM: r2(d),
    singleEndedDropM: r4(singleEndedDropM),
    dropM: r4(singleEndedDropM),
    totalDistanceM: total,
    fromStartM: d1,
    toEndM: d2,
    chordBulgeM: chordBulgeM === null ? null : r4(chordBulgeM),
    intermediateDropM: chordBulgeM === null ? null : r4(chordBulgeM),
  };
}

// ================================================================== 2. Линия горизонта

function xyOf(p) {
  if (!p || typeof p !== "object") return { x: 0, y: 0 };
  if (typeof p.x === "number" && typeof p.y === "number") return { x: p.x, y: p.y };
  if (typeof p.eastingM === "number" && typeof p.northingM === "number") return { x: p.eastingM, y: p.northingM };
  if (typeof p.easting === "number" && typeof p.northing === "number") return { x: p.easting, y: p.northing };
  if (typeof p.e === "number" && typeof p.n === "number") return { x: p.e, y: p.n };
  if (p.position) return xyOf(p.position);
  return { x: 0, y: 0 };
}

function callSurface(fn, x, y) {
  if (typeof fn !== "function") return null;
  let v;
  try { v = fn(x, y); } catch { v = null; }
  if (v === null || v === undefined) {
    try { v = fn({ x, y }); } catch { v = null; }
  }
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (v && typeof v === "object" && typeof v.elevationM === "number") return v.elevationM;
  return null;
}

function resolveElevationFn(env) {
  if (typeof env === "function") return env;
  if (env && typeof env.elevationAt === "function") return env.elevationAt;
  if (env && env.terrainEnv && typeof env.terrainEnv.elevationAt === "function") return env.terrainEnv.elevationAt;
  if (env && env.terrain && typeof env.terrain.elevationAt === "function") return env.terrain.elevationAt;
  return null;
}

function resolveObstacleFn(env) {
  if (env && typeof env.obstacleHeightAt === "function") return env.obstacleHeightAt;
  const terr = env && env.terrainEnv ? env.terrainEnv : env;
  if (terr && (Array.isArray(terr._zones) || Array.isArray(terr.zones) || Array.isArray(terr.obstacles))) {
    return (x, y) => demObstacleHeightAt(x, y, terr);
  }
  if (env && Array.isArray(env.obstacles)) return (x, y) => demObstacleHeightAt(x, y, env.obstacles);
  return null;
}

function landCoverObstacle(env, x, y) {
  if (!env || typeof env.landCoverAt !== "function") return null;
  let lc;
  try { lc = env.landCoverAt(x, y); } catch { lc = null; }
  if (lc === null || lc === undefined) return null;
  if (typeof lc === "object" && typeof lc.obstacleHeightM === "number") return lc.obstacleHeightM;
  return getLandCoverProfile(typeof lc === "object" ? lc.type : lc).obstacleHeightM;
}

/**
 * Эффективная высота линии горизонта в точке: elevationM(x, y) + obstacleHeightM(x, y).
 * env: { elevationAt, obstacleHeightAt, landCoverAt, terrainEnv } или функция высоты или окружение terrain_dem.
 */
export function computeSkylineElevationM(x, y, env = {}) {
  let px = x; let py = y; let E = env;
  if (x && typeof x === "object") { const p = xyOf(x); px = p.x; py = p.y; E = y ?? {}; }
  const ef = resolveElevationFn(E);
  let elevationM = callSurface(ef, px, py);
  if (elevationM === null && E && typeof E.defaultElevationM === "number") elevationM = E.defaultElevationM;
  if (elevationM === null) elevationM = 0;
  const of = resolveObstacleFn(E);
  let obstacle = callSurface(of, px, py);
  const lcObs = landCoverObstacle(E, px, py);
  if (lcObs !== null) obstacle = Math.max(obstacle ?? 0, lcObs);
  if (obstacle === null) obstacle = 0;
  return elevationM + obstacle;
}

function endpointHeight(p, env, defaultAbove) {
  const { x, y } = xyOf(p);
  let ground = typeof p.elevationM === "number" ? p.elevationM : null;
  if (ground === null) {
    const ef = resolveElevationFn(env);
    ground = callSurface(ef, x, y);
  }
  if (ground === null) ground = typeof env?.defaultElevationM === "number" ? env.defaultElevationM : 0;
  const above = typeof p.eyeHeightM === "number" ? p.eyeHeightM
    : typeof p.observerEyeHeightM === "number" ? p.observerEyeHeightM
      : typeof p.heightM === "number" ? p.heightM
        : typeof p.targetHeightM === "number" ? p.targetHeightM
          : typeof p.antennaHeightM === "number" ? p.antennaHeightM
            : defaultAbove;
  return { x, y, groundM: ground, aboveM: above, absM: ground + above };
}

/**
 * Прямая видимость с учётом линии горизонта (рельеф + препятствия).
 * observer: { x, y, elevationM?, eyeHeightM? | observerEyeHeightM? } (по умолчанию 1.7 м)
 * target: { x, y, elevationM?, heightM? | targetHeightM? } (по умолчанию 1.7 м)
 * env: { elevationAt, obstacleHeightAt, landCoverAt, terrainEnv, earthCurvature, band, sampleStepM, endpointClearM }
 */
export function evaluateSkylineLos(observer, target, env = {}) {
  const E = env ?? {};
  const o = endpointHeight(observer ?? {}, E, num(E.observerEyeHeightM, 1.7));
  const t = endpointHeight(target ?? {}, E, num(E.targetHeightM, 1.7));
  const D = Math.hypot(t.x - o.x, t.y - o.y);
  const step = Math.max(0.5, num(E.sampleStepM, Math.min(5, Math.max(1, D / 200))));
  const clear = Math.max(0, num(E.endpointClearM, 2));
  const useCurv = E.earthCurvature === true;
  const band = E.band ?? "optics";
  const n = Math.max(1, Math.ceil(D / step));
  const skylineSamples = [];
  let blocked = false;
  let blockingPoint = null;
  let clearanceM = Infinity;
  let maxObstructionM = -Infinity;
  const ef = resolveElevationFn(E);
  const of = resolveObstacleFn(E);
  for (let i = 1; i < n; i++) {
    const d = (D * i) / n;
    if (d < clear || D - d < clear) continue;
    const f = i / n;
    const x = o.x + (t.x - o.x) * f;
    const y = o.y + (t.y - o.y) * f;
    let elevationM = callSurface(ef, x, y);
    if (elevationM === null) elevationM = typeof E.defaultElevationM === "number" ? E.defaultElevationM : 0;
    let obstacleHeightM = callSurface(of, x, y) ?? 0;
    const lcObs = landCoverObstacle(E, x, y);
    if (lcObs !== null) obstacleHeightM = Math.max(obstacleHeightM, lcObs);
    const skylineM = elevationM + obstacleHeightM;
    const curvatureDropM = useCurv
      ? computeEarthCurvatureDropM(d, band, { totalDistanceM: D, fromStartM: d }).chordBulgeM
      : 0;
    const rayHeightM = o.absM + (t.absM - o.absM) * f;
    const clearance = rayHeightM + curvatureDropM * 0 - (skylineM + curvatureDropM);
    const sample = {
      x: r2(x), y: r2(y), distanceM: r2(d), fraction: r4(f),
      elevationM: r2(elevationM), obstacleHeightM: r2(obstacleHeightM), skylineM: r2(skylineM),
      rayHeightM: r2(rayHeightM), curvatureDropM: r4(curvatureDropM), clearanceM: r2(clearance),
    };
    skylineSamples.push(sample);
    if (clearance < clearanceM) clearanceM = clearance;
    const obstruction = skylineM + curvatureDropM - rayHeightM;
    if (obstruction > maxObstructionM) maxObstructionM = obstruction;
    if (clearance < 0 && !blocked) { blocked = true; blockingPoint = sample; }
  }
  if (!Number.isFinite(clearanceM)) { clearanceM = Math.min(o.absM, t.absM); maxObstructionM = 0; }
  const logEntries = [];
  if (blocked) {
    logEntries.push("Прямая видимость перекрыта: на " + blockingPoint.distanceM + " м луч идёт на высоте " + blockingPoint.rayHeightM
      + " м, ниже линии горизонта " + blockingPoint.skylineM + " м (рельеф " + blockingPoint.elevationM + " м + препятствие "
      + blockingPoint.obstacleHeightM + " м)");
  } else {
    logEntries.push("Прямая видимость открыта: минимальный просвет над линией горизонта " + r2(clearanceM) + " м, дистанция " + r2(D) + " м");
  }
  return {
    visible: !blocked,
    blocked,
    blockingPoint,
    clearanceM: r2(clearanceM),
    maxObstructionM: r2(maxObstructionM),
    distanceM: r2(D),
    observerAbsM: r2(o.absM),
    targetAbsM: r2(t.absM),
    earthCurvature: useCurv,
    band,
    skylineSamples,
    logEntries,
  };
}

// ================================================================== 3. Уклон, ходовая, маршрутизация

export const computeSlopeMobility = demComputeSlopeMobility;
export const findCostOptimalRoute = demFindCostOptimalRoute;
export { normalizeMobilityType, normalizeSurfaceType, SLOPE_MOBILITY_LIMITS };

// ================================================================== 4. Местность × боевая часть

const WARHEAD_ALIASES = Object.freeze({
  he: "HE", frag: "HE", he_frag: "HE",
  heat: "HEAT", shaped_charge: "HEAT",
  ap: "AP", kinetic: "AP", apfsds: "AP",
  fae: "FAE", thermobaric: "FAE", tb: "FAE",
  cluster: "cluster", submunition: "cluster",
  superfrag: "superfrag", tungsten: "superfrag",
  incendiary: "incendiary", inc: "incendiary",
});

export function normalizeWarheadType(w) {
  const k = String(w ?? "HE").toLowerCase().trim().replace(/[\s-]+/g, "_");
  return WARHEAD_ALIASES[k] ?? "HE";
}

/**
 * Взаимодействие местности/укрытия с типом боевой части и взрывателем.
 * params: { landCover | landCoverType | terrainType, coverType, warheadType, fuzeType, insideBuilding }
 */
export function evaluateTerrainWarheadInteraction(params = {}) {
  const lcRaw = params.landCover ?? params.landCoverType ?? params.terrainType ?? params.surface ?? "open_field";
  const lc = getLandCoverProfile(typeof lcRaw === "object" ? lcRaw.id ?? lcRaw.type : lcRaw);
  const coverType = String(params.coverType ?? "").toLowerCase().trim();
  const warhead = normalizeWarheadType(params.warheadType);
  const fuze = String(params.fuzeType ?? "contact").toLowerCase().trim();
  const id = lc.id;
  const urban = id === "urban_light" || id === "urban_dense" || id === "industrial";
  const dense = id === "urban_dense" || id === "industrial";
  const forest = id === "forest";
  const overhead = coverType === "overhead_cover" || coverType === "dugout" || coverType === "bunker"
    || params.insideBuilding === true || (urban && params.insideBuilding !== false && coverType !== "open");
  const openTrench = (id === "trench_field" || coverType === "standing_trench" || coverType === "hasty" || coverType === "trench")
    && coverType !== "overhead_cover" && !urban;

  let damageMult = 1;
  let fireRiskMult = 1;
  let suppressionMult = 1;
  let coverEffectiveness = lc.coverFactor;
  const reasons = [];

  if (warhead === "FAE") {
    if (forest) { damageMult *= 1.35; fireRiskMult *= 1.8; suppressionMult *= 1.3; reasons.push("термобарическая БЧ в лесу: облако смеси задерживается между стволами, поражение и риск пожара выше"); }
    if (urban) {
      const bonus = dense ? 1.5 : 1.35;
      damageMult *= bonus; fireRiskMult *= 1.5; suppressionMult *= 1.35;
      coverEffectiveness *= 0.55;
      reasons.push("термобарическая БЧ в застройке: избыточное давление затекает в помещения и отражается от стен");
    }
    if (coverType === "overhead_cover" || coverType === "dugout") { damageMult *= 1.2; reasons.push("перекрытая щель не защищает от затекающего облака смеси"); }
  } else if (warhead === "incendiary") {
    if (forest) { damageMult *= 1.3; fireRiskMult *= 2.0; suppressionMult *= 1.35; reasons.push("зажигательная БЧ в лесу: горючий материал усиливает пожар"); }
    if (urban) { damageMult *= 1.25; fireRiskMult *= 1.6; suppressionMult *= 1.3; reasons.push("зажигательная БЧ в застройке: возгорание построек"); }
    if (id === "marsh_wetland" || id === "water") { fireRiskMult *= 0.4; reasons.push("сырая местность снижает риск пожара"); }
  } else if (warhead === "HE") {
    if (dense) { damageMult *= 0.55; suppressionMult *= 0.75; coverEffectiveness = clamp(coverEffectiveness * 1.15, 0, 0.97); reasons.push("фугасная БЧ: бетон и капитальные стены гасят ударную волну и осколки"); }
    else if (id === "urban_light") { damageMult *= 0.75; reasons.push("фугасная БЧ: малоэтажная застройка частично гасит осколки"); }
    else if (forest) { damageMult *= 0.85; reasons.push("фугасная БЧ: стволы деревьев частично задерживают осколки"); }
  } else if (warhead === "cluster" || warhead === "superfrag") {
    if (forest) { damageMult *= warhead === "superfrag" ? 0.8 : 0.7; reasons.push("кассетные/суперосколочные элементы частично задерживаются кронами"); }
    if (urban && overhead) { damageMult *= 0.6; reasons.push("крыши зданий экранируют суббоеприпасы"); }
  } else if (warhead === "HEAT" || warhead === "AP") {
    if (dense) { damageMult *= 0.9; reasons.push("застройка ограничивает линии прицеливания для кумулятивных/бронебойных средств"); }
  }

  if (fuze === "airburst") {
    if (overhead) {
      damageMult *= 0.35; suppressionMult *= 0.5;
      coverEffectiveness = clamp(Math.max(coverEffectiveness, 0.7) * 1.1, 0, 0.97);
      reasons.push("воздушный подрыв: перекрытие или крыша экранирует осколки сверху");
    } else if (openTrench) {
      damageMult *= 1.6; suppressionMult *= 1.5;
      coverEffectiveness *= 0.35;
      reasons.push("воздушный подрыв над открытым окопом: осколки падают сверху внутрь окопа");
    } else if (id === "open_field" || id === "road_paved" || id === "dirt_road") {
      damageMult *= 1.4; suppressionMult *= 1.35;
      reasons.push("воздушный подрыв в открытом поле: широкое накрытие осколками сверху");
    } else if (forest) {
      damageMult *= 0.8; reasons.push("воздушный подрыв: кроны деревьев частично перехватывают осколки");
    }
  } else if (fuze === "delayed") {
    if (coverType === "overhead_cover" || coverType === "dugout" || coverType === "bunker") {
      damageMult *= 1.5; coverEffectiveness *= 0.5;
      reasons.push("замедленный взрыватель: снаряд проникает через перекрытие до подрыва");
    } else if (urban) {
      damageMult *= 1.3; coverEffectiveness *= 0.7;
      reasons.push("замедленный взрыватель: снаряд пробивает стену или перекрытие здания до подрыва");
    }
  } else if (fuze === "contact") {
    if (forest && (warhead === "HE" || warhead === "cluster")) {
      damageMult *= 0.8; reasons.push("контактный взрыватель: преждевременный подрыв о кроны деревьев");
    }
  }

  if (!reasons.length) reasons.push("местность «" + lc.labelRu + "» без особого влияния на БЧ " + warhead);
  const reasonRu = reasons.join("; ");
  return {
    landCover: id,
    landCoverLabelRu: lc.labelRu,
    coverType: coverType || null,
    warheadType: warhead,
    fuzeType: fuze,
    damageMult: r3(damageMult),
    fireRiskMult: r3(fireRiskMult),
    suppressionMult: r3(suppressionMult),
    coverEffectiveness: r3(clamp(coverEffectiveness, 0, 1)),
    reasonRu,
    logEntries: reasons.map((s) => "Местность × БЧ: " + s),
  };
}

// ================================================================== 5. Облачность и туман

export const CLOUD_FOG_PROFILES = deepFreeze([
  { id: "clear", level: 0, labelRu: "ясно", ceilingM: 12000, density: 0, visibilityM: 30000, opticsAttenuation: 0, thermalAttenuation: 0, radarAttenuation: 0 },
  { id: "few_clouds", level: 1, labelRu: "небольшая облачность", ceilingM: 3000, density: 0.08, visibilityM: 25000, opticsAttenuation: 0.03, thermalAttenuation: 0.02, radarAttenuation: 0 },
  { id: "scattered", level: 2, labelRu: "рассеянная облачность", ceilingM: 2000, density: 0.16, visibilityM: 20000, opticsAttenuation: 0.06, thermalAttenuation: 0.04, radarAttenuation: 0.01 },
  { id: "broken_high", level: 3, labelRu: "значительная высокая облачность", ceilingM: 1500, density: 0.28, visibilityM: 16000, opticsAttenuation: 0.1, thermalAttenuation: 0.06, radarAttenuation: 0.01 },
  { id: "overcast_high", level: 4, labelRu: "сплошная высокая облачность", ceilingM: 1200, density: 0.4, visibilityM: 14000, opticsAttenuation: 0.14, thermalAttenuation: 0.09, radarAttenuation: 0.02 },
  { id: "overcast_mid", level: 5, labelRu: "сплошная средняя облачность", ceilingM: 700, density: 0.52, visibilityM: 10000, opticsAttenuation: 0.2, thermalAttenuation: 0.13, radarAttenuation: 0.02 },
  { id: "low_stratus", level: 6, labelRu: "низкая слоистая облачность", ceilingM: 400, density: 0.66, visibilityM: 6000, opticsAttenuation: 0.32, thermalAttenuation: 0.2, radarAttenuation: 0.03 },
  { id: "very_low_ceiling", level: 7, labelRu: "очень низкая кромка облаков", ceilingM: 200, density: 0.76, visibilityM: 3500, opticsAttenuation: 0.45, thermalAttenuation: 0.28, radarAttenuation: 0.04 },
  { id: "light_fog", level: 8, labelRu: "лёгкий туман", ceilingM: 120, density: 0.6, visibilityM: 1000, opticsAttenuation: 0.55, thermalAttenuation: 0.3, radarAttenuation: 0.04 },
  { id: "moderate_fog", level: 9, labelRu: "умеренный туман", ceilingM: 50, density: 0.8, visibilityM: 400, opticsAttenuation: 0.75, thermalAttenuation: 0.45, radarAttenuation: 0.06 },
  { id: "dense_ground_fog", level: 10, labelRu: "плотный приземный туман", ceilingM: 15, density: 0.96, visibilityM: 100, opticsAttenuation: 0.92, thermalAttenuation: 0.62, radarAttenuation: 0.08 },
]);

const CLOUD_ALIASES = Object.freeze({
  fog: "moderate_fog", dense_fog: "dense_ground_fog", ground_fog: "dense_ground_fog",
  overcast: "overcast_mid", stratus: "low_stratus", cloudy: "broken_high",
});

export function getCloudFogProfile(profileId = "clear") {
  let p = null;
  if (typeof profileId === "number" && Number.isFinite(profileId)) {
    p = CLOUD_FOG_PROFILES[clamp(Math.round(profileId), 0, 10)];
  } else if (profileId && typeof profileId === "object") {
    if (typeof profileId.id === "string") return getCloudFogProfile(profileId.id);
    if (typeof profileId.level === "number") return getCloudFogProfile(profileId.level);
  } else {
    const k = String(profileId ?? "clear").toLowerCase().trim().replace(/[\s-]+/g, "_");
    p = CLOUD_FOG_PROFILES.find((c) => c.id === k) ?? CLOUD_FOG_PROFILES.find((c) => c.id === CLOUD_ALIASES[k]) ?? null;
    if (!p && /^\d+$/.test(k)) p = CLOUD_FOG_PROFILES[clamp(Number(k), 0, 10)];
  }
  return { ...(p ?? CLOUD_FOG_PROFILES[0]) };
}

function bandAttenuationKey(sensorBand) {
  const b = String(sensorBand ?? "optics").toLowerCase();
  if (b === "thermal" || b === "ir" || b === "infrared") return "thermalAttenuation";
  if (b === "radar" || b === "microwave") return "radarAttenuation";
  return "opticsAttenuation";
}

/**
 * Ослабление облачностью/туманом.
 * options: { distanceM, altitudeM, sensorBand, targetAltitudeM }
 * Если наблюдатель выше нижней кромки, он смотрит сквозь облачный слой.
 */
export function evaluateCloudFogAttenuation(profileId = "clear", options = {}) {
  const p = getCloudFogProfile(profileId);
  const distanceM = Math.max(0, num(options.distanceM, 1000));
  const altitudeM = typeof options.altitudeM === "number" ? options.altitudeM : null;
  const key = bandAttenuationKey(options.sensorBand);
  const baseAtt = p[key];
  let layerFactor = 1;
  let aboveCeiling = false;
  if (altitudeM !== null && p.density > 0) {
    aboveCeiling = altitudeM > p.ceilingM;
    if (aboveCeiling) {
      // над кромкой: взгляд вниз проходит через слой; чем плотнее слой, тем сильнее
      layerFactor = 1.6;
    } else if (p.level >= 8) {
      layerFactor = 1.2; // внутри тумана
    } else {
      layerFactor = 0.35; // под облаками видимость вдоль земли лучше, чем сквозь слой
    }
  }
  const pathKm = distanceM / 1000;
  const transmittance = clamp(Math.exp(-baseAtt * layerFactor * 2.2 * pathKm), 0, 1);
  const attenuation = 1 - transmittance;
  const perBand = {};
  for (const [band, k] of [["optics", "opticsAttenuation"], ["thermal", "thermalAttenuation"], ["radar", "radarAttenuation"]]) {
    perBand[band] = r4(clamp(Math.exp(-p[k] * layerFactor * 2.2 * pathKm), 0, 1));
  }
  const logEntries = [
    "Облачность/туман «" + p.labelRu + "»: пропускание " + options.sensorBand ?? "optics",
  ];
  logEntries[0] = "Облачность/туман «" + p.labelRu + "»: пропускание " + r3(transmittance) + " на " + r2(distanceM) + " м"
    + (aboveCeiling ? " (наблюдатель выше нижней кромки " + p.ceilingM + " м)" : "");
  return {
    profileId: p.id,
    level: p.level,
    labelRu: p.labelRu,
    sensorBand: String(options.sensorBand ?? "optics"),
    distanceM: r2(distanceM),
    altitudeM,
    ceilingM: p.ceilingM,
    aboveCeiling,
    transmittance: r4(transmittance),
    attenuation: r4(attenuation),
    opticsTransmittance: perBand.optics,
    thermalTransmittance: perBand.thermal,
    radarTransmittance: perBand.radar,
    visibilityM: p.visibilityM,
    logEntries,
  };
}

/**
 * Компромисс высоты БпЛА при низкой облачности/тумане.
 * params: { uavAltitudeM, cloudProfileId, hasSmallArmsThreat, hasShradThreat | hasShoradThreat }
 */
export function evaluateUavAltitudeTradeoff(params = {}) {
  const p = getCloudFogProfile(params.cloudProfileId ?? params.profileId ?? "clear");
  const alt = Math.max(0, num(params.uavAltitudeM, 100));
  const smallArms = params.hasSmallArmsThreat !== false;
  const shorad = params.hasShradThreat === true || params.hasShoradThreat === true;
  const cloudy = p.density >= 0.25;
  const above = cloudy && alt > p.ceilingM;
  const logEntries = [];

  let opticsQuality;
  let thermalQuality;
  if (above) {
    opticsQuality = clamp(1 - 0.95 * p.density, 0.02, 1);
    thermalQuality = clamp(1 - 0.75 * p.density, 0.05, 1);
  } else {
    opticsQuality = clamp(1 - 0.35 * p.density * (p.level >= 8 ? 1 : 0.4), 0.05, 1);
    thermalQuality = clamp(1 - 0.25 * p.density * (p.level >= 8 ? 1 : 0.4), 0.05, 1);
  }

  // риск от высоты: ниже — заметнее и досягаемее
  const altFactor = clamp(1 - alt / 1500, 0.05, 1);
  let detectionRisk = 0.15 + 0.7 * altFactor;
  let aa = 0.1 + 0.6 * altFactor;
  if (above) {
    detectionRisk *= 0.35;
    aa *= 0.3;
  }
  if (!smallArms) aa *= 0.7;
  if (shorad) aa = clamp(aa + (above ? 0.15 : 0.3), 0, 1);
  if (!smallArms && !shorad) aa *= 0.5;
  detectionRisk = clamp(detectionRisk, 0, 1);
  aa = clamp(aa, 0, 1);

  let recommendationRu;
  if (above) {
    recommendationRu = "БпЛА выше нижней кромки " + p.ceilingM + " м: оптика и ИК почти не видят землю, зато риск обнаружения и поражения мал";
  } else if (cloudy) {
    recommendationRu = "БпЛА ниже нижней кромки " + p.ceilingM + " м: оптика и ИК видят землю, но резко растёт риск обнаружения и поражения стрелковым огнём и ПВО малой дальности";
  } else {
    recommendationRu = "Облачность не ограничивает наблюдение; риск зависит в основном от высоты полёта";
  }
  logEntries.push(recommendationRu);

  return {
    cloudProfileId: p.id,
    labelRu: p.labelRu,
    ceilingM: p.ceilingM,
    uavAltitudeM: r2(alt),
    aboveCeiling: above,
    opticsQuality: r3(opticsQuality),
    thermalQuality: r3(thermalQuality),
    detectionRisk: r3(detectionRisk),
    aaThreatRisk: r3(aa),
    smallArmsRisk: r3(smallArms ? aa : aa * 0.4),
    recommendationRu,
    logEntries,
  };
}

// ================================================================== 6. Осадки

export const PRECIPITATION_PROFILES = deepFreeze({
  none: { id: "none", labelRu: "без осадков", opticsMult: 1, thermalMult: 1, hfRadarMult: 1, faeDegradationMult: 1, wetSoilPenalty: 0, dirtRoadSpeedMult: 1 },
  drizzle: { id: "drizzle", labelRu: "морось", opticsMult: 0.92, thermalMult: 0.95, hfRadarMult: 0.98, faeDegradationMult: 0.95, wetSoilPenalty: 0.08, dirtRoadSpeedMult: 0.92 },
  rain: { id: "rain", labelRu: "дождь", opticsMult: 0.78, thermalMult: 0.85, hfRadarMult: 0.92, faeDegradationMult: 0.82, wetSoilPenalty: 0.22, dirtRoadSpeedMult: 0.78 },
  heavy_rain: { id: "heavy_rain", labelRu: "сильный дождь", opticsMult: 0.55, thermalMult: 0.68, hfRadarMult: 0.78, faeDegradationMult: 0.55, wetSoilPenalty: 0.45, dirtRoadSpeedMult: 0.55 },
  storm: { id: "storm", labelRu: "ливень, шторм", opticsMult: 0.38, thermalMult: 0.52, hfRadarMult: 0.62, faeDegradationMult: 0.4, wetSoilPenalty: 0.62, dirtRoadSpeedMult: 0.4 },
  snow: { id: "snow", labelRu: "снег", opticsMult: 0.62, thermalMult: 0.74, hfRadarMult: 0.86, faeDegradationMult: 0.78, wetSoilPenalty: 0.18, dirtRoadSpeedMult: 0.7 },
  blizzard: { id: "blizzard", labelRu: "метель", opticsMult: 0.28, thermalMult: 0.48, hfRadarMult: 0.7, faeDegradationMult: 0.62, wetSoilPenalty: 0.35, dirtRoadSpeedMult: 0.42 },
});

const PRECIP_ALIASES = Object.freeze({
  clear: "none", dry: "none", no_precipitation: "none",
  light_rain: "drizzle", heavy: "heavy_rain", downpour: "storm", thunderstorm: "storm",
  snowstorm: "blizzard",
});

export function getPrecipitationProfile(id = "none") {
  if (id && typeof id === "object") return getPrecipitationProfile(id.precipitation ?? id.id ?? "none");
  const k = String(id ?? "none").toLowerCase().trim().replace(/[\s-]+/g, "_");
  const key = k in PRECIPITATION_PROFILES ? k : PRECIP_ALIASES[k] ?? "none";
  return { ...PRECIPITATION_PROFILES[key] };
}

export function evaluatePrecipitationEffects(precipitation = "none", options = {}) {
  const p = getPrecipitationProfile(precipitation);
  const dirt = options.surfaceType ? normalizeSurfaceType(options.surfaceType) === "dirt_road" || normalizeSurfaceType(options.surfaceType) === "marsh_wetland" : true;
  const soilSpeedMult = dirt ? p.dirtRoadSpeedMult : clamp(1 - p.wetSoilPenalty * 0.35, 0.2, 1);
  const logEntries = [
    "Осадки «" + p.labelRu + "»: оптика ×" + p.opticsMult + ", ИК ×" + p.thermalMult + ", высокочастотная РЛС ×" + p.hfRadarMult
      + ", термобарическая БЧ ×" + p.faeDegradationMult + ", скорость по грунту ×" + r3(soilSpeedMult),
  ];
  return {
    ...p,
    precipitation: p.id,
    soilSpeedMult: r3(soilSpeedMult),
    faeEffectivenessMult: p.faeDegradationMult,
    logEntries,
  };
}

// ================================================================== 7. Ветер и температура

/**
 * Снос и рассеивание дымовой завесы.
 * windDirDeg — направление, КУДА дует ветер (азимут от севера по часовой).
 */
export function computeSmokeDrift(params = {}) {
  const ox = num(params.originX ?? params.x, 0);
  const oy = num(params.originY ?? params.y, 0);
  const ws = Math.max(0, num(params.windSpeedMs, 0));
  const wd = num(params.windDirDeg, 0);
  const t = Math.max(0, num(params.elapsedSec, 0));
  const baseRadiusM = Math.max(1, num(params.baseRadiusM, 20));
  const driftM = ws * t * 0.85;
  const az = wd * DEG;
  const centerX = ox + driftM * Math.sin(az);
  const centerY = oy + driftM * Math.cos(az);
  const elongation = 1 + (ws * t) / (baseRadiusM * 6);
  const halfLengthM = baseRadiusM * elongation + 0.15 * driftM;
  const halfWidthM = baseRadiusM * (1 + 0.02 * ws * Math.sqrt(t));
  // рассеивание: время и ветер уменьшают плотность
  const decayRate = 1 / 900 + ws / 2400;
  const density = clamp(Math.exp(-decayRate * t) / (1 + 0.004 * ws * t / Math.max(1, baseRadiusM / 20)), 0, 1);
  const dissipated = density < 0.05;
  const logEntries = [
    "Дымовая завеса: снос по ветру " + r2(driftM) + " м за " + r2(t) + " с (ветер " + r2(ws) + " м/с), плотность " + r3(density)
      + (dissipated ? ", завеса рассеялась" : ""),
  ];
  return {
    originX: r2(ox),
    originY: r2(oy),
    centerX: r2(centerX),
    centerY: r2(centerY),
    driftM: r2(driftM),
    driftDistanceM: r2(driftM),
    windSpeedMs: ws,
    windDirDeg: wd,
    elapsedSec: t,
    baseRadiusM,
    elongation: r3(elongation),
    halfLengthM: r2(halfLengthM),
    halfWidthM: r2(halfWidthM),
    radiusM: r2(Math.sqrt(halfLengthM * halfWidthM)),
    density: r4(density),
    densityMult: r4(density),
    dissipated,
    logEntries,
  };
}

/**
 * Приземный ветер и температура воздуха.
 * params: { windSpeedMs, windDirDeg, gustMs, airTempC, isDay, solarLoad }
 */
export function evaluateWindAndTemperature(params = {}) {
  const ws = Math.max(0, num(params.windSpeedMs, 0));
  const gust = Math.max(ws, num(params.gustMs, ws));
  const temp = num(params.airTempC, 15);
  const isDay = params.isDay !== undefined ? !!params.isDay : true;
  const solar = typeof params.solarLoad === "number" ? clamp(params.solarLoad, 0, 1) : (isDay ? 1 : 0);

  // малые БпЛА
  const effectiveWind = ws + 0.6 * (gust - ws);
  const uavBatteryDrainMult = r3(1 + 0.035 * effectiveWind * effectiveWind / 4 + 0.02 * Math.max(0, -temp - 5) / 5);
  let uavCanFly = true;
  let uavRiskLevel = "low";
  if (effectiveWind >= 15 || gust >= 18) { uavCanFly = false; uavRiskLevel = "grounded"; }
  else if (effectiveWind >= 11 || gust >= 14) uavRiskLevel = "high";
  else if (effectiveWind >= 7 || gust >= 9) uavRiskLevel = "moderate";

  // тепловой контраст
  let thermalContrastMult = 1;
  if (isDay && temp >= 30) thermalContrastMult = clamp(0.72 - 0.015 * (temp - 30) * solar - 0.0, 0.45, 0.8);
  else if (isDay && temp >= 24) thermalContrastMult = 0.88;
  if (!isDay) thermalContrastMult *= 1.25;
  if (temp <= 0) thermalContrastMult *= 1.2 + Math.min(0.25, -temp * 0.01);
  thermalContrastMult = clamp(thermalContrastMult, 0.4, 1.9);

  // вода пехоты
  let waterConsumptionMult = 1;
  if (temp > 20) waterConsumptionMult = 1 + 0.06 * (temp - 20) + 0.004 * (temp - 20) * (temp - 20);
  else if (temp < -10) waterConsumptionMult = 1.1;
  if (!isDay) waterConsumptionMult *= 0.9;
  waterConsumptionMult = clamp(waterConsumptionMult, 0.8, 3.5);

  const smokeDissipationMult = r3(1 + ws / 4);

  const logEntries = [];
  logEntries.push("Ветер " + r2(ws) + " м/с (порывы " + r2(gust) + " м/с): малый БпЛА "
    + (uavCanFly ? "может лететь" : "приземлён из-за ветра") + ", расход батареи ×" + uavBatteryDrainMult + ", риск «" + uavRiskLevel + "»");
  logEntries.push("Температура " + r2(temp) + " °C, " + (isDay ? "день" : "ночь") + ": тепловой контраст ×" + r3(thermalContrastMult)
    + ", расход воды пехоты ×" + r3(waterConsumptionMult));

  return {
    windSpeedMs: ws,
    windDirDeg: num(params.windDirDeg, 0),
    gustMs: gust,
    airTempC: temp,
    isDay,
    uavBatteryDrainMult,
    uavCanFly,
    uavRiskLevel,
    thermalContrastMult: r3(thermalContrastMult),
    waterConsumptionMult: r3(waterConsumptionMult),
    smokeDissipationMult,
    logEntries,
  };
}

// ================================================================== 8. Освещённость

const ILLUM_LABELS = Object.freeze({
  day: "день",
  civil_twilight: "гражданские сумерки",
  nautical_twilight: "навигационные сумерки",
  night: "ночь",
});

/** Высота Солнца, градусы: упрощённая суточная дуга для широты AO (~50,5°) вблизи равноденствия. */
function solarElevationDeg(hourLocal) {
  const h = ((hourLocal % 24) + 24) % 24;
  return 39.5 * Math.cos(((h - 12) / 12) * Math.PI) + 0.0 * h;
}

/**
 * Освещённость и фаза суток.
 * params: { hourLocal, cloudProfileId, moonPhase (0 новолуние .. 1 полнолуние), precipitation }
 */
export function evaluateIllumination(params = {}) {
  const hour = num(params.hourLocal, 12);
  const sunEl = solarElevationDeg(hour);
  let phase;
  if (sunEl > 0) phase = "day";
  else if (sunEl > -6) phase = "civil_twilight";
  else if (sunEl > -12) phase = "nautical_twilight";
  else phase = "night";

  const cloud = getCloudFogProfile(params.cloudProfileId ?? params.cloud ?? "clear");
  const precip = getPrecipitationProfile(params.precipitation ?? "none");
  const moon = clamp(num(params.moonPhase, 0), 0, 1);

  const cloudTrans = clamp(1 - 0.75 * cloud.density, 0.12, 1) * clamp(0.6 + 0.4 * precip.opticsMult, 0.5, 1);

  let clearLux;
  if (sunEl > 0) clearLux = 400 + 100000 * Math.pow(Math.sin(sunEl * DEG), 1.2) * 0.6;
  else if (sunEl > -6) clearLux = 3.4 + (400 - 3.4) * Math.pow((sunEl + 6) / 6, 2);
  else if (sunEl > -12) clearLux = 0.008 + (3.4 - 0.008) * Math.pow((sunEl + 12) / 6, 2);
  else clearLux = 0.001; // звёздный свет
  let lux = clearLux * cloudTrans;
  if (phase === "night" || phase === "nautical_twilight") {
    const moonLux = 0.27 * Math.pow(moon, 1.6) * clamp(1 - 0.85 * cloud.density, 0.08, 1);
    // Луна учитывается, когда Солнце глубоко под горизонтом
    lux += moonLux * (phase === "night" ? 1 : 0.3);
  }
  lux = Math.max(0.0005, lux);

  const lg = Math.log10(lux);
  // невооружённый глаз: ~1 при дневном свете, падает ниже ~1 лк
  const nakedEyeMult = clamp((lg + 3.2) / 4.2, 0.03, 1);
  const binocularsMult = clamp((lg + 3.8) / 4.0, 0.05, 1.15) ;
  // ПНВ: усилитель света, работает от ~0.001 лк, насыщается днём (днём не применяется — ограничим)
  let nvgMult;
  if (phase === "day") nvgMult = 0.6;
  else nvgMult = clamp((lg + 3.6) / 2.6, 0.08, 1);
  const thermalMult = clamp(0.92 + 0.08 * precip.thermalMult, 0.5, 1);

  const logEntries = [
    "Освещённость: " + ILLUM_LABELS[phase] + ", " + r4(lux) + " лк, облачность «" + cloud.labelRu + "», фаза Луны " + r2(moon)
      + "; глаз ×" + r3(nakedEyeMult) + ", бинокль ×" + r3(Math.min(1, binocularsMult)) + ", ПНВ ×" + r3(nvgMult) + ", тепловизор ×" + r3(thermalMult),
  ];
  return {
    hourLocal: hour,
    solarElevationDeg: r2(sunEl),
    phase,
    labelRu: ILLUM_LABELS[phase],
    illuminationLux: lux < 1 ? Math.round(lux * 100000) / 100000 : r2(lux),
    cloudProfileId: cloud.id,
    moonPhase: moon,
    precipitation: precip.id,
    nakedEyeMult: r3(nakedEyeMult),
    binocularsMult: r3(Math.min(1, binocularsMult)),
    nvgMult: r3(nvgMult),
    thermalMult: r3(thermalMult),
    logEntries,
  };
}

// ================================================================== 10. Локальные зоны среды

export const ENVIRONMENT_ZONE_PRESETS = deepFreeze({
  river_fog: { labelRu: "локальный туман в низине/у реки", overrides: { cloudProfileId: "moderate_fog", fogDensity: 0.8 } },
  valley_fog: { labelRu: "локальный туман в низине", overrides: { cloudProfileId: "moderate_fog", fogDensity: 0.75 } },
  dense_river_fog: { labelRu: "плотный туман у реки", overrides: { cloudProfileId: "dense_ground_fog", fogDensity: 0.95 } },
  fire_smoke: { labelRu: "плотный дым от пожара", overrides: { smokeDensity: 0.85, opticsMult: 0.25, thermalMult: 0.7 } },
  artillery_smoke: { labelRu: "дым от артобстрела", overrides: { smokeDensity: 0.7, opticsMult: 0.35, thermalMult: 0.75 } },
  squall: { labelRu: "локальный шквал", overrides: { windSpeedMs: 18, precipitation: "storm" } },
  fire_thermal: { labelRu: "тепловая аномалия пожара", overrides: { airTempC: 60, thermalNoise: 0.8, smokeDensity: 0.8 } },
});

function normPolyPoint(q) {
  if (Array.isArray(q)) return { x: q[0], y: q[1] };
  return xyOf(q);
}

let zoneCounter = 0;

/**
 * Локальная зона среды.
 * spec: { id, shape: "circle"|"polygon", centerX, centerY, radiusM, polygon, preset, overrides, priority, labelRu }
 */
export function createEnvironmentZone(spec = {}) {
  const preset = spec.preset && ENVIRONMENT_ZONE_PRESETS[spec.preset] ? spec.preset : null;
  const presetDef = preset ? ENVIRONMENT_ZONE_PRESETS[preset] : null;
  let shape = spec.shape;
  if (!shape) shape = Array.isArray(spec.polygon) ? "polygon" : "circle";
  const zone = {
    id: spec.id ?? ("env_zone_" + (++zoneCounter)),
    shape,
    preset,
    labelRu: spec.labelRu ?? presetDef?.labelRu ?? "локальная зона среды",
    priority: num(spec.priority, 0),
    overrides: { ...(presetDef?.overrides ?? {}), ...(spec.overrides ?? {}) },
  };
  if (shape === "polygon") {
    zone.polygon = (spec.polygon ?? []).map(normPolyPoint).map((p) => ({ x: r2(p.x), y: r2(p.y) }));
  } else {
    zone.shape = "circle";
    const c = spec.center ? xyOf(spec.center) : { x: num(spec.centerX ?? spec.x, 0), y: num(spec.centerY ?? spec.y, 0) };
    zone.centerX = r2(c.x);
    zone.centerY = r2(c.y);
    zone.radiusM = Math.max(0, num(spec.radiusM, 0));
  }
  return zone;
}

function pointInPolygonXY(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]; const b = poly[j];
    if ((a.y > y) !== (b.y > y)) {
      const xi = a.x + ((y - a.y) * (b.x - a.x)) / (b.y - a.y);
      if (x < xi) inside = !inside;
    }
  }
  return inside;
}

export function isPointInEnvironmentZone(x, y, zone) {
  if (!zone) return false;
  if (zone.shape === "polygon") {
    const poly = (zone.polygon ?? []).map(normPolyPoint);
    if (poly.length < 3) return false;
    return pointInPolygonXY(x, y, poly);
  }
  const cx = num(zone.centerX, 0); const cy = num(zone.centerY, 0);
  return Math.hypot(x - cx, y - cy) <= num(zone.radiusM, 0) + 1e-9;
}

/**
 * Среда в точке с учётом локальных зон поверх глобальной погоды.
 * Зоны применяются по возрастанию priority, затем в порядке списка; более приоритетная перекрывает.
 */
export function resolveEnvironmentAtPoint(x, y, baseEnv = {}, zones = []) {
  const p = (x && typeof x === "object") ? xyOf(x) : { x: num(x), y: num(y) };
  const base = baseEnv && typeof baseEnv === "object" ? baseEnv : {};
  const list = Array.isArray(zones) ? zones : [];
  const active = list
    .map((z, i) => ({ z, i }))
    .filter(({ z }) => isPointInEnvironmentZone(p.x, p.y, z))
    .sort((a, b) => (num(a.z.priority, 0) - num(b.z.priority, 0)) || (a.i - b.i));
  const resolved = { ...base };
  const logEntries = [];
  for (const { z } of active) {
    const ov = z.overrides ?? {};
    for (const [k, v] of Object.entries(ov)) {
      if (v !== undefined && typeof v !== "function") resolved[k] = v;
    }
    logEntries.push("Локальная зона «" + (z.labelRu ?? z.id) + "» (приоритет " + num(z.priority, 0) + ") перекрывает базовую погоду в точке");
  }
  if (!active.length) logEntries.push("Локальных зон среды в точке нет: действует базовая погода");
  return {
    ...resolved,
    x: r2(p.x),
    y: r2(p.y),
    environment: { ...resolved },
    activeZones: active.map(({ z }) => z.id),
    activeZoneLabelsRu: active.map(({ z }) => z.labelRu ?? z.id),
    logEntries,
  };
}



// ================================================================== 11. Онлайн-погода района боя

export const BATTLE_WEATHER_CONTRACT_VERSION = "1.0.0";
export const BATTLE_WEATHER_REQUEST_FORMAT = "battle_weather_request_v1";
export const BATTLE_WEATHER_CHANGED_WARNING_RU = "Погода изменилась с момента сохранения — результат повтора может отличаться";
export const BATTLE_WEATHER_LABELS_RU = Object.freeze({
  loaded: "Погода: загружена",
  builtinOffline: "Погода: встроенная (нет связи)",
  builtinFailed: "Погода: встроенная (ошибка загрузки)",
  builtinRange: "Погода: встроенная (дата вне доступного диапазона)",
  builtinCap: "Погода: встроенная (ответ слишком большой)",
});

const ONLINE_FORECAST_URL = "https://api.open-meteo.com/v1/forecast";
const ONLINE_ARCHIVE_URL = "https://archive-api.open-meteo.com/v1/archive";
const HOURLY_COMMON = "temperature_2m,precipitation,cloud_cover,wind_speed_10m,wind_direction_10m,snow_depth";
const HOURLY_FORECAST = HOURLY_COMMON + ",visibility";

function weatherHash(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ (c & 255), 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c & 255), 0x01000193) >>> 0;
    if (c > 255) {
      h1 = Math.imul(h1 ^ (c >>> 8), 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (c >>> 8), 0x01000193) >>> 0;
    }
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

function roundCoord(v) {
  return Math.round(Number(v) * 1e4) / 1e4;
}

function parseStart(iso) {
  const t = Date.parse(String(iso ?? ""));
  if (!Number.isFinite(t)) throw new TypeError("loadBattleWeather: нужен startIso");
  return t;
}

function ymdUtc(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function normalizeWeatherRequest(request) {
  if (!request || typeof request !== "object") throw new TypeError("loadBattleWeather: нужен запрос {lat, lon, startIso, hours}");
  const lat = roundCoord(request.lat);
  const lon = roundCoord(request.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    throw new RangeError("loadBattleWeather: некорректные координаты");
  }
  const startMs = parseStart(request.startIso);
  const hours = Math.max(1, Math.min(24 * 16, Math.round(Number(request.hours) || 24)));
  return { lat, lon, startIso: new Date(startMs).toISOString(), hours, startMs };
}

/** Какой источник покрывает дату боя. */
export function chooseBattleWeatherSource(startIso, nowMs = Date.now()) {
  const startMs = parseStart(startIso);
  const day = 86400000;
  const windowDays = Number(weatherParams.forecastWindowDays) || 7;
  if (Math.abs(startMs - nowMs) <= windowDays * day) return "forecast";
  if (startMs < nowMs - windowDays * day) return "archive";
  return "builtin";
}

function precipKind(mm, tempC, windMs) {
  const p = Number(mm) || 0;
  if (p < 0.1) return "none";
  const snow = Number.isFinite(tempC) && tempC <= 0;
  if (snow) return (p >= 2 || windMs >= 10) ? "blizzard" : "snow";
  if (p < 1) return "drizzle";
  if (p < 4) return "rain";
  if (p < 8) return "heavy_rain";
  return "storm";
}

/**
 * Видимость, если источник её не отдал (архив).
 * Оценка консервативная: берётся меньшая из оценок по осадкам и облачности,
 * чтобы не завышать дальность обнаружения.
 */
function deriveVisibilityM(precipMm, cloudPct, tempC) {
  const p = Number(precipMm) || 0;
  const cloud = Number.isFinite(cloudPct) ? cloudPct : 50;
  let byCloud = 20000;
  if (cloud >= 95) byCloud = 6000;
  else if (cloud >= 80) byCloud = 10000;
  else if (cloud >= 50) byCloud = 15000;
  let byPrecip = 20000;
  if (p >= 8) byPrecip = 1500;
  else if (p >= 4) byPrecip = 3000;
  else if (p >= 1) byPrecip = 5000;
  else if (p >= 0.1) byPrecip = 8000;
  if (p >= 0.1 && Number.isFinite(tempC) && tempC <= 0) byPrecip = Math.min(byPrecip, 3000);
  return Math.min(byCloud, byPrecip);
}

function weatherKindOf(precip, visibilityM, cloudPct) {
  if (visibilityM > 0 && visibilityM < 1000) return "fog";
  if (precip === "storm" || precip === "blizzard") return "storm";
  if (precip === "snow") return "snow";
  if (precip === "rain" || precip === "heavy_rain" || precip === "drizzle") return "rain";
  if (visibilityM > 0 && visibilityM < 5000) return "haze";
  if (cloudPct >= 80) return "overcast";
  return "clear";
}

function groundOf(kind, accumulatedMm, tempC, snowDepthM) {
  if ((Number.isFinite(tempC) && tempC <= (Number(weatherParams.frozenTemperatureC) || -5)) || snowDepthM >= 0.02 || kind === "snow" || kind === "blizzard") {
    if (kind === "rain" || kind === "drizzle" || kind === "heavy_rain") return "mud";
    return "frozen";
  }
  if (accumulatedMm >= (Number(weatherParams.mudAccumulatedMm) || 10) || kind === "heavy_rain" || kind === "storm") return "mud";
  if (accumulatedMm >= (Number(weatherParams.wetAccumulatedMm) || 1) || kind === "drizzle" || kind === "rain") return "wet";
  return "dry";
}

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function mapHourly(payload, req) {
  const h = payload?.hourly;
  if (!h || !Array.isArray(h.time) || !h.time.length) throw new Error("нет почасовых данных");
  const startHour = Math.floor(req.startMs / 3600000) * 3600000;
  let startIdx = 0;
  for (let i = 0; i < h.time.length; i++) {
    const t = Date.parse(String(h.time[i]).endsWith("Z") ? h.time[i] : h.time[i] + "Z");
    if (Number.isFinite(t) && t <= startHour) startIdx = i;
    if (Number.isFinite(t) && t >= startHour) { startIdx = i; break; }
  }
  const hours = [];
  let accumulated = 0;
  let anyDerived = false;
  for (let k = 0; k < req.hours; k++) {
    const i = Math.min(h.time.length - 1, startIdx + k);
    const tempC = numOrNull(h.temperature_2m?.[i]);
    const precipMm = numOrNull(h.precipitation?.[i]) ?? 0;
    const cloud = numOrNull(h.cloud_cover?.[i]);
    const windKmhOrMs = numOrNull(h.wind_speed_10m?.[i]);
    const windFrom = numOrNull(h.wind_direction_10m?.[i]);
    const snowDepthM = numOrNull(h.snow_depth?.[i]) ?? 0;
    const rawVis = numOrNull(h.visibility?.[i]);
    const derived = !(rawVis !== null && rawVis > 0);
    if (derived) anyDerived = true;
    const visibilityM = derived ? deriveVisibilityM(precipMm, cloud ?? 50, tempC) : rawVis;
    accumulated += Math.max(0, precipMm);
    const precipitation = precipKind(precipMm, tempC ?? 15, windKmhOrMs ?? 0);
    const kind = weatherKindOf(precipitation, visibilityM, cloud ?? 0);
    const ground = groundOf(precipitation, accumulated, tempC, snowDepthM);
    // Направление онлайн-источника — откуда дует ветер. Модель сноса дыма ждёт направление, куда дует.
    const windTo = windFrom === null ? null : (windFrom + 180) % 360;
    hours.push({
      timeIso: String(h.time[i]),
      temperatureC: tempC,
      precipitationMm: precipMm,
      accumulatedPrecipMm: Math.round(accumulated * 100) / 100,
      precipitation,
      cloudCoverPct: cloud,
      visibilityM,
      visibilityDerived: derived,
      windSpeedMs: windKmhOrMs,
      windDirectionFromDeg: windFrom,
      windDirDeg: windTo,
      snowDepthM,
      ground,
      kind,
    });
  }
  return { hours, visibilityDerived: anyDerived };
}

function conditionLabelRu(hour) {
  if (!hour) return "без данных";
  if (hour.kind === "fog") return "туман";
  const p = getPrecipitationProfile(hour.precipitation);
  if (hour.precipitation && hour.precipitation !== "none") return p.labelRu;
  if (hour.kind === "overcast") return "облачно";
  if (hour.kind === "haze") return "дымка";
  return "ясно";
}

function loadedLabelRu(hour) {
  const km = hour && Number.isFinite(hour.visibilityM) ? Math.max(0.1, Math.round(hour.visibilityM / 100) / 10) : null;
  const vis = km === null ? "" : ", видимость " + String(km).replace(".", ",") + " км";
  return BATTLE_WEATHER_LABELS_RU.loaded + " (" + conditionLabelRu(hour) + vis + ")";
}

function builtinLoaded(req, reason, sourceChoice) {
  const label = reason === "offline" ? BATTLE_WEATHER_LABELS_RU.builtinOffline
    : reason === "out_of_range" ? BATTLE_WEATHER_LABELS_RU.builtinRange
    : reason === "byte_cap" ? BATTLE_WEATHER_LABELS_RU.builtinCap
    : BATTLE_WEATHER_LABELS_RU.builtinFailed;
  const timelineHash = weatherHash("builtin|" + req.lat + "|" + req.lon + "|" + req.startIso + "|" + req.hours);
  return {
    format: "battle_weather_timeline_v1",
    version: BATTLE_WEATHER_CONTRACT_VERSION,
    source: "builtin",
    sourceChoice,
    fallback: true,
    fallbackReason: reason,
    request: { lat: req.lat, lon: req.lon, startIso: req.startIso, hours: req.hours, source: sourceChoice },
    hours: [],
    visibilityDerived: false,
    timelineHash,
    labelRu: label,
  };
}

async function readCapped(response, cap) {
  const declared = response?.headers && typeof response.headers.get === "function" ? Number(response.headers.get("content-length")) : NaN;
  if (Number.isFinite(declared) && declared > cap) {
    const err = new Error("byte cap");
    err.code = "BYTE_CAP_EXCEEDED";
    throw err;
  }
  if (response?.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += buf.byteLength;
      if (total > cap) {
        await reader.cancel().catch(() => {});
        const err = new Error("byte cap");
        err.code = "BYTE_CAP_EXCEEDED";
        throw err;
      }
      chunks.push(buf);
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.byteLength; }
    return new TextDecoder("utf-8").decode(out);
  }
  const text = await response.text();
  if (new TextEncoder().encode(text).byteLength > cap) {
    const err = new Error("byte cap");
    err.code = "BYTE_CAP_EXCEEDED";
    throw err;
  }
  return text;
}

function buildWeatherUrl(req, source) {
  const base = source === "archive" ? ONLINE_ARCHIVE_URL : ONLINE_FORECAST_URL;
  const url = new URL(base);
  url.searchParams.set("latitude", String(req.lat));
  url.searchParams.set("longitude", String(req.lon));
  url.searchParams.set("hourly", source === "archive" ? HOURLY_COMMON : HOURLY_FORECAST);
  url.searchParams.set("wind_speed_unit", "ms");
  url.searchParams.set("timezone", "UTC");
  const endMs = req.startMs + (req.hours - 1) * 3600000;
  url.searchParams.set("start_date", ymdUtc(req.startMs));
  url.searchParams.set("end_date", ymdUtc(endMs));
  return url.toString();
}

/**
 * Загружает почасовую погоду района боя одним запросом в центре АО.
 * request: { lat, lon, startIso, hours }
 * options: { fetchImpl, offline, signal, nowMs, byteCap }
 */
export async function loadBattleWeather(request, options = {}) {
  const req = normalizeWeatherRequest(request);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const sourceChoice = chooseBattleWeatherSource(req.startIso, nowMs);
  if (options.offline) return builtinLoaded(req, "offline", sourceChoice);
  if (sourceChoice === "builtin") return builtinLoaded(req, "out_of_range", sourceChoice);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return builtinLoaded(req, "fetch_failed", sourceChoice);
  const cap = Number(options.byteCap) > 0 ? Number(options.byteCap) : (Number(weatherParams.responseByteCap) || 262144);
  try {
    const url = buildWeatherUrl(req, sourceChoice);
    const res = await fetchImpl(url, { method: "GET", headers: { Accept: "application/json" }, signal: options.signal });
    if (!res || res.ok === false) return builtinLoaded(req, "fetch_failed", sourceChoice);
    const text = await readCapped(res, cap);
    const payload = JSON.parse(text);
    const mapped = mapHourly(payload, req);
    const timelineHash = weatherHash(JSON.stringify(mapped.hours.map((h) => [
      h.timeIso, h.temperatureC, h.precipitationMm, h.cloudCoverPct, h.visibilityM, h.windSpeedMs, h.windDirectionFromDeg, h.snowDepthM,
    ])));
    return {
      format: "battle_weather_timeline_v1",
      version: BATTLE_WEATHER_CONTRACT_VERSION,
      source: "online",
      sourceChoice,
      fallback: false,
      fallbackReason: null,
      request: { lat: req.lat, lon: req.lon, startIso: req.startIso, hours: req.hours, source: sourceChoice },
      hours: mapped.hours,
      visibilityDerived: mapped.visibilityDerived,
      timelineHash,
      labelRu: loadedLabelRu(mapped.hours[0]),
    };
  } catch (err) {
    if (options.signal?.aborted) throw err;
    return builtinLoaded(req, err?.code === "BYTE_CAP_EXCEEDED" ? "byte_cap" : "fetch_failed", sourceChoice);
  }
}

/** Параметры запроса и хеш почасовых данных. Сами почасовые ряды не сохраняются. */
export function serializeBattleWeatherRequest(loaded) {
  if (!loaded || typeof loaded !== "object" || !loaded.request) {
    throw new TypeError("Нет загруженной погоды для сохранения параметров");
  }
  const r = loaded.request;
  return {
    version: BATTLE_WEATHER_CONTRACT_VERSION,
    format: BATTLE_WEATHER_REQUEST_FORMAT,
    lat: r.lat,
    lon: r.lon,
    startIso: r.startIso,
    hours: r.hours,
    source: r.source ?? loaded.sourceChoice ?? null,
    timelineHash: loaded.timelineHash ?? null,
  };
}

/**
 * Повторно загружает погоду по сохранённым параметрам и сравнивает хеш.
 * Вызывается интерфейсом, не движком.
 */
export async function restoreBattleWeather(requestObj, opts = {}) {
  const saved = requestObj;
  if (!saved || typeof saved !== "object" || saved.format !== BATTLE_WEATHER_REQUEST_FORMAT) {
    throw new Error("Неизвестный формат параметров погоды боя");
  }
  const loaded = await loadBattleWeather({
    lat: saved.lat, lon: saved.lon, startIso: saved.startIso, hours: saved.hours,
  }, opts);
  const fallback = Boolean(loaded.fallback);
  const mismatch = !fallback && saved.timelineHash != null && loaded.timelineHash !== saved.timelineHash;
  return {
    loaded,
    mismatch,
    fallback,
    warningRu: mismatch ? BATTLE_WEATHER_CHANGED_WARNING_RU : null,
    labelRu: loaded.labelRu,
  };
}

/** Погода часа боя. Индекс = прошедшие часы от начала, с ограничением по краям ряда. */
export function battleWeatherHour(loaded, elapsedMin) {
  const hours = loaded?.hours;
  if (!Array.isArray(hours) || !hours.length) return null;
  const idx = Math.max(0, Math.min(hours.length - 1, Math.floor((Number(elapsedMin) || 0) / 60)));
  return hours[idx];
}

/** Объект погоды в формате, который уже читают обнаружение и подвижность. */
export function battleWeatherEnvironment(hour) {
  if (!hour) return null;
  return {
    kind: hour.kind,
    type: hour.kind,
    visibilityM: hour.visibilityM,
    temperatureC: hour.temperatureC,
    precipitation: hour.precipitation,
    ground: hour.ground,
    windSpeedMs: hour.windSpeedMs,
    windDirDeg: hour.windDirDeg,
    windDirectionFromDeg: hour.windDirectionFromDeg,
    cloudCoverPct: hour.cloudCoverPct,
    snowDepthM: hour.snowDepthM,
    accumulatedPrecipMm: hour.accumulatedPrecipMm,
    source: "online",
  };
}

export default {
  ENVIRONMENT_WEATHER_CONTRACT_VERSION,
  LAND_COVER_TYPES, LAND_COVER_MATRIX, getLandCoverProfile,
  computeSkylineElevationM, evaluateSkylineLos,
  computeSlopeMobility, findCostOptimalRoute,
  evaluateTerrainWarheadInteraction,
  CLOUD_FOG_PROFILES, getCloudFogProfile, evaluateCloudFogAttenuation, evaluateUavAltitudeTradeoff,
  PRECIPITATION_PROFILES, evaluatePrecipitationEffects,
  evaluateWindAndTemperature, computeSmokeDrift,
  evaluateIllumination,
  REFRACTION_COEFFICIENTS, computeHorizonDistanceM, computeEarthCurvatureDropM,
  ENVIRONMENT_ZONE_PRESETS, createEnvironmentZone, resolveEnvironmentAtPoint,
};
