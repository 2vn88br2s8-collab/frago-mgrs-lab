// Слой-адаптер провайдеров местности и физика объёмных зданий OSM.
// Провайдеры: FABDEM v1.2 (bare-earth DEM, приоритет 1), Copernicus GLO-30 (DEM, приоритет 2),
// ESA WorldCover 10m (землепользование), ISRIC SoilGrids 250m (грунт), OSM (болота, водоёмы,
// береговые линии, контуры зданий с height / building:levels).
// Тяжёлые растры в репозиторий не запекаются: данные приходят только через инъектируемые
// функции-загрузчики (setProviderFetcher). Без загрузчика, при ошибке, пустом ответе или
// тайм-ауте — бесшовный откат на локальную детерминированную модель
// (src/terrain_dem.js + src/theater_soil_map.js). Чистый ES-модуль без DOM, детерминированный.

import { defaultLocalTerrainDataset } from "./local_terrain_data.js";
import { toAoGrid, elevationAt as demElevationAt, createLocalDatasetTerrainEnv, getActiveAoGridFrame } from "./terrain_dem.js";
import { getSoilAtLatLon, usdaTextureClass, SOIL_DATA } from "./theater_soil_map.js";
import { LAND_COVER_MATRIX, getLandCoverProfile } from "./environment_weather.js";
import { resolveHemisphere, utmToLatLon, describePosition, toUtm } from "./mgrs.js";

export const TERRAIN_PROVIDERS_CONTRACT_VERSION = "1.0.0";

// Зона и полушарие сетки AO берутся из активной сетки боя (terrain_dem.getActiveAoGridFrame),
// которая выбирается по центру bbox района боя; фиксированной зоны в логике нет.
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

function deepFreeze(o) {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

// ------------------------------------------------------------------ реестр провайдеров

export const TERRAIN_PROVIDERS = deepFreeze({
  fabdem_v1_2: {
    id: "fabdem_v1_2",
    nameRu: "FABDEM v1.2 (высота земли без леса и застройки)",
    layer: "dem",
    priority: 1,
    resolutionM: 30,
    bareEarth: true,
    license: "CC BY-NC-SA 4.0",
    offlineFallback: "terrain_dem",
  },
  copernicus_glo30: {
    id: "copernicus_glo30",
    nameRu: "Copernicus GLO-30 (ЦМР, резерв)",
    layer: "dem",
    priority: 2,
    resolutionM: 30,
    bareEarth: false,
    license: "Copernicus DEM licence",
    offlineFallback: "terrain_dem",
  },
  esa_worldcover_10m: {
    id: "esa_worldcover_10m",
    nameRu: "ESA WorldCover 10m (землепользование, 11 классов)",
    layer: "landCover",
    priority: 1,
    resolutionM: 10,
    classCount: 11,
    offlineFallback: "terrain_dem_zones",
  },
  isric_soilgrids_250m: {
    id: "isric_soilgrids_250m",
    nameRu: "ISRIC SoilGrids 250m (гранулометрический состав грунта)",
    layer: "soil",
    priority: 1,
    resolutionM: 250,
    offlineFallback: "theater_soil_map",
  },
  osm_overpass: {
    id: "osm_overpass",
    nameRu: "OpenStreetMap (болота, водоёмы, береговые линии, здания)",
    layer: "vector",
    layers: ["vector", "osm"],
    priority: 1,
    offlineFallback: "terrain_dem_zones",
  },
});

// ------------------------------------------------------------------ ESA WorldCover -> LAND_COVER_MATRIX

export const ESA_WORLDCOVER_CLASSES = deepFreeze({
  10: { code: 10, nameEn: "Tree cover", labelRu: "древесный покров" },
  20: { code: 20, nameEn: "Shrubland", labelRu: "кустарники" },
  30: { code: 30, nameEn: "Grassland", labelRu: "травянистая растительность" },
  40: { code: 40, nameEn: "Cropland", labelRu: "пашня" },
  50: { code: 50, nameEn: "Built-up", labelRu: "застройка" },
  60: { code: 60, nameEn: "Bare / sparse vegetation", labelRu: "голая / разреженная поверхность" },
  70: { code: 70, nameEn: "Snow and ice", labelRu: "снег и лёд" },
  80: { code: 80, nameEn: "Permanent water bodies", labelRu: "постоянные водоёмы" },
  90: { code: 90, nameEn: "Herbaceous wetland", labelRu: "травянистое болото" },
  95: { code: 95, nameEn: "Mangroves", labelRu: "мангры" },
  100: { code: 100, nameEn: "Moss and lichen", labelRu: "мхи и лишайники" },
});

export const ESA_WORLDCOVER_TO_LAND_COVER = deepFreeze({
  10: "forest",
  20: "forest",
  30: "open_field",
  40: "open_field",
  50: "urban_light",
  60: "open_field",
  70: "open_field",
  80: "water",
  90: "marsh_wetland",
  95: "marsh_wetland",
  100: "open_field",
});

/**
 * Класс ESA WorldCover -> тип местности LAND_COVER_MATRIX.
 * opts.builtUpDense = true (или opts.buildingLevels >= 4) переводит застройку (50) в urban_dense.
 */
export function mapEsaWorldCoverClass(code, opts = {}) {
  const c = Number(code);
  const info = ESA_WORLDCOVER_CLASSES[c] ?? null;
  let landCover = ESA_WORLDCOVER_TO_LAND_COVER[c] ?? null;
  const known = landCover !== null;
  if (!known) landCover = "open_field";
  if (c === 50 && (opts.builtUpDense === true || (Number.isFinite(opts.buildingLevels) && opts.buildingLevels >= 4))) {
    landCover = "urban_dense";
  }
  const profile = getLandCoverProfile(landCover);
  return {
    esaCode: Number.isFinite(c) ? c : null,
    known,
    esaLabelRu: info ? info.labelRu : "неизвестный класс",
    landCover,
    labelRu: profile.labelRu,
    profile,
  };
}

// ------------------------------------------------------------------ SoilGrids -> классы theater_soil_map

function soilClassInfo(id) {
  const cls = SOIL_DATA.soilClasses[id];
  return { soilClass: id, soilClassRu: cls?.nameRu ?? id, wrb: cls?.wrb ?? null };
}

const WRB_TO_SOIL = [
  [/histosol|торф/i, "polissia_sandy_peat"],
  [/gleysol|fluvisol/i, "river_floodplain_alluvial"],
  [/solonchak|солончак/i, "sivash_saline_marsh"],
  [/leptosol|cambisol/i, "crimean_mountain_rocky"],
  [/arenosol/i, "oleshky_sand"],
  [/kastanozem/i, "steppe_chestnut_loam"],
  [/albeluvisol|podzol|retisol/i, "polissia_sandy_peat"],
  [/luvisol|phaeozem/i, "gray_forest_loam"],
  [/chernozem/i, "chernozem_clay_loam"],
];

function num(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Гранулометрия / WRB SoilGrids -> класс грунта src/theater_soil_map.js.
 * input: { sandPct|sand, siltPct|silt, clayPct|clay, organicCarbonPct|soc|organicPct, wrb|wrbClass }
 * Проценты > 100 трактуются как г/кг (SoilGrids хранит г/кг) и делятся на 10.
 */
export function mapSoilGridsToTheaterSoil(input = {}) {
  let sand = num(input.sandPct ?? input.sand);
  let silt = num(input.siltPct ?? input.silt);
  let clay = num(input.clayPct ?? input.clay);
  const scale = [sand, silt, clay].some((v) => v !== null && v > 100) ? 0.1 : 1;
  if (sand !== null) sand *= scale;
  if (silt !== null) silt *= scale;
  if (clay !== null) clay *= scale;
  let organic = num(input.organicCarbonPct ?? input.organicPct ?? input.soc);
  if (organic !== null && organic > 100) organic /= 10;
  const wrb = input.wrb ?? input.wrbClass ?? null;
  let soilClass = null;
  let method = null;
  if (typeof wrb === "string") {
    for (const [re, id] of WRB_TO_SOIL) if (re.test(wrb)) { soilClass = id; method = "wrb"; break; }
  }
  if (!soilClass && organic !== null && organic >= 12) { soilClass = "polissia_sandy_peat"; method = "organic"; }
  if (!soilClass && sand !== null && clay !== null) {
    const si = silt ?? Math.max(0, 100 - sand - clay);
    const usda = usdaTextureClass(clay, sand, si);
    method = "texture";
    if (usda === "sand") soilClass = "oleshky_sand";
    else if (usda === "loamy_sand") soilClass = "polissia_sandy_peat";
    else if (clay >= 27) soilClass = "chernozem_clay_loam";
    else if (usda === "silt" || usda === "silt_loam") soilClass = "gray_forest_loam";
    else soilClass = "chernozem_clay_loam";
    if (usda === "sandy_loam" && sand >= 60) soilClass = "polissia_sandy_peat";
  }
  if (!soilClass) { soilClass = "gray_forest_loam"; method = "default"; }
  const usda = sand !== null && clay !== null
    ? usdaTextureClass(clay, sand, silt ?? Math.max(0, 100 - sand - clay)) : null;
  return {
    ...soilClassInfo(soilClass),
    sandPct: sand === null ? null : r2(sand),
    siltPct: silt === null ? null : r2(silt),
    clayPct: clay === null ? null : r2(clay),
    organicCarbonPct: organic === null ? null : r2(organic),
    wrbInput: typeof wrb === "string" ? wrb : null,
    usdaTexture: usda,
    method,
  };
}

// ------------------------------------------------------------------ координаты

// Сетка точки: активная сетка боя; без неё — собственная зона точки (UTM с zone / MGRS), иначе сетка g.
function frameForPoint(p) {
  const fr = getActiveAoGridFrame();
  if (fr) return fr;
  try {
    const u = toUtm(typeof p === "string" ? p : p);
    if (u && Number.isInteger(u.zone)) return { zone: u.zone, hemisphere: resolveHemisphere(u) };
  } catch { /* нет собственной зоны */ }
  return null;
}

function pointLatLon(p, g) {
  if (p && typeof p === "object" && typeof p.lat === "number" && typeof p.lon === "number") return { lat: p.lat, lon: p.lon };
  const fr = frameForPoint(p);
  if (!fr) throw new Error("не задана сетка района боя (aoGridFrame): точка без широты/долготы и без зоны UTM");
  const ll = utmToLatLon(fr.zone, fr.hemisphere, g.e, g.n);
  return { lat: ll.lat, lon: ll.lon };
}

function pointInPolyEN(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]; const b = poly[j];
    if ((a.n > p.n) !== (b.n > p.n)) {
      const x = a.e + ((p.n - a.n) * (b.e - a.e)) / (b.n - a.n);
      if (p.e < x) inside = !inside;
    }
  }
  return inside;
}

function vertexToEN(v) {
  if (Array.isArray(v)) {
    // GeoJSON [lon, lat] либо [easting, northing]
    if (Math.abs(v[0]) <= 180 && Math.abs(v[1]) <= 90) return toAoGrid({ lat: v[1], lon: v[0] });
    return { e: v[0], n: v[1] };
  }
  if (!v || typeof v !== "object") return null;
  if (typeof v.lat === "number" && typeof v.lon === "number") return toAoGrid({ lat: v.lat, lon: v.lon });
  const e = v.eastingM ?? v.easting ?? v.e ?? v.x;
  const n = v.northingM ?? v.northing ?? v.n ?? v.y;
  if (typeof e === "number" && typeof n === "number") return { e, n };
  return null;
}

function ringFromGeometry(f) {
  if (!f) return null;
  if (Array.isArray(f)) return f;
  if (Array.isArray(f.polygon)) return f.polygon;
  if (Array.isArray(f.footprint)) return f.footprint;
  if (Array.isArray(f.nodes)) return f.nodes;
  if (Array.isArray(f.geometry) && f.geometry.length && (Array.isArray(f.geometry[0]) || typeof f.geometry[0] === "object")
      && !(f.geometry[0] && f.geometry[0].type)) {
    const g0 = f.geometry[0];
    // Overpass out geom: geometry = [{lat, lon}, ...]
    if (g0 && typeof g0 === "object" && !Array.isArray(g0) && typeof g0.lat === "number") return f.geometry;
  }
  const geo = f.geometry && typeof f.geometry === "object" && !Array.isArray(f.geometry) ? f.geometry : f;
  if (geo.type === "Polygon" && Array.isArray(geo.coordinates)) return geo.coordinates[0];
  if (geo.type === "MultiPolygon" && Array.isArray(geo.coordinates)) return geo.coordinates[0]?.[0] ?? null;
  if (geo.type === "Feature") return ringFromGeometry(geo.geometry);
  if (Array.isArray(f.coordinates)) return Array.isArray(f.coordinates[0]?.[0]) ? f.coordinates[0] : f.coordinates;
  if (f.bounds && typeof f.bounds === "object" && typeof f.bounds.minlat === "number") {
    const b = f.bounds;
    return [{ lat: b.minlat, lon: b.minlon }, { lat: b.minlat, lon: b.maxlon }, { lat: b.maxlat, lon: b.maxlon }, { lat: b.maxlat, lon: b.minlon }];
  }
  return null;
}

function normalizeRing(ring) {
  if (!Array.isArray(ring)) return [];
  const out = [];
  for (const v of ring) {
    const p = vertexToEN(v);
    if (p && Number.isFinite(p.e) && Number.isFinite(p.n)) out.push(p);
  }
  if (out.length > 2) {
    const a = out[0]; const b = out[out.length - 1];
    if (Math.hypot(a.e - b.e, a.n - b.n) < 1e-6) out.pop();
  }
  return out;
}

function centroidEN(poly) {
  let a = 0; let ce = 0; let cn = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const cross = poly[j].e * poly[i].n - poly[i].e * poly[j].n;
    a += cross; ce += (poly[j].e + poly[i].e) * cross; cn += (poly[j].n + poly[i].n) * cross;
  }
  if (Math.abs(a) < 1e-9) {
    return { e: poly.reduce((s, p) => s + p.e, 0) / poly.length, n: poly.reduce((s, p) => s + p.n, 0) / poly.length };
  }
  return { e: ce / (3 * a), n: cn / (3 * a) };
}

// ------------------------------------------------------------------ здания OSM

export const OSM_BUILDING_DEFAULTS = deepFreeze({
  floorHeightM: 3.2,
  parapetHeightM: 1.2,
  eyeHeightM: 1.7,
});

/** Разбор длины OSM: "18", "18 m", "18.5m", "18,5", "59 ft", "12'". */
export function parseOsmLengthM(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase().replace(",", ".");
  const m = s.match(/^(-?\d+(?:\.\d+)?)\s*(m|meter|meters|metre|metres|м|ft|feet|foot|'|)?$/);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const unit = m[2] ?? "m";
  return unit === "ft" || unit === "feet" || unit === "foot" || unit === "'" ? n * 0.3048 : n;
}

const INDUSTRIAL_TYPES = new Set(["industrial", "warehouse", "hangar", "factory", "manufacture"]);

function buildingGroundElevation(poly, opts) {
  if (typeof opts.groundElevationM === "number") return opts.groundElevationM;
  const c = centroidEN(poly);
  if (opts.env && typeof opts.env.elevationAt === "function") return opts.env.elevationAt(c.e, c.n);
  if (typeof opts.elevationAt === "function") return opts.elevationAt(c.e, c.n);
  return demElevationAt(c.e, c.n);
}

/**
 * Разбор контура здания OSM: высота крыши, этажность, линия горизонта, материал.
 */
export function parseOsmBuilding(osmFeature, opts = {}) {
  const f = osmFeature ?? {};
  if (f.parsed === true && Array.isArray(f.polygonEN) && typeof f.roofHeightM === "number" && !opts.reparse) return f;
  const tags = { ...(f.properties && typeof f.properties === "object" ? f.properties : {}), ...(f.tags && typeof f.tags === "object" ? f.tags : {}) };
  for (const k of ["height", "building:levels", "roof:height", "building", "building:material", "name"]) {
    if (tags[k] === undefined && f[k] !== undefined) tags[k] = f[k];
  }
  const ring = normalizeRing(ringFromGeometry(f));
  if (ring.length < 3) throw new RangeError("Контур здания OSM должен содержать не менее 3 точек");
  const floorHeightM = parseOsmLengthM(tags["building:level:height"]) ?? opts.floorHeightM ?? OSM_BUILDING_DEFAULTS.floorHeightM;
  const roofTag = parseOsmLengthM(tags["roof:height"]);
  const parapetHeightM = roofTag ?? opts.parapetHeightM ?? OSM_BUILDING_DEFAULTS.parapetHeightM;
  const heightTag = parseOsmLengthM(tags.height);
  const levelsTagRaw = tags["building:levels"];
  const levelsTag = levelsTagRaw === undefined || levelsTagRaw === null || levelsTagRaw === "" ? null : Number(String(levelsTagRaw).replace(",", "."));
  const minLevel = num(tags["building:min_level"]) ?? 0;

  let levels;
  let roofHeightM;
  let heightSource;
  if (heightTag !== null && heightTag > 0) {
    roofHeightM = heightTag;
    heightSource = "height";
    levels = levelsTag !== null && levelsTag > 0 ? levelsTag : Math.max(1, Math.round((heightTag - parapetHeightM) / floorHeightM));
  } else if (levelsTag !== null && levelsTag > 0) {
    levels = levelsTag;
    roofHeightM = levels * floorHeightM + parapetHeightM;
    heightSource = "building:levels";
  } else {
    levels = 1;
    roofHeightM = floorHeightM + parapetHeightM;
    heightSource = "default";
  }
  if (levelsTag !== null && levelsTag > 0 && heightSource === "height") levels = levelsTag;
  levels = Math.max(1, Math.round(levels * 10) / 10);
  const groundElevationM = buildingGroundElevation(ring, opts);
  const buildingType = tags.building ?? "yes";
  const material = tags["building:material"] ?? null;
  const id = f.id ?? tags.id ?? null;
  return {
    parsed: true,
    id: id === null ? null : (typeof id === "number" ? id : String(id)),
    name: tags.name ?? null,
    polygon: ring.map((p) => ({ x: r2(p.e), y: r2(p.n), eastingM: r2(p.e), northingM: r2(p.n) })),
    polygonEN: ring.map((p) => ({ e: p.e, n: p.n })),
    levels,
    minLevel,
    floorHeightM: r2(floorHeightM),
    parapetHeightM: r2(parapetHeightM),
    roofHeightM: r2(roofHeightM),
    heightSource,
    groundElevationM: r2(groundElevationM),
    skylineElevationM: r2(groundElevationM + roofHeightM),
    material,
    buildingType,
    industrial: INDUSTRIAL_TYPES.has(String(buildingType)),
    labelRu: (tags.name ? tags.name + ", " : "") + "здание OSM, этажей: " + levels + ", высота крыши " + r2(roofHeightM) + " м",
  };
}

function asBuilding(b, opts = {}) {
  return b && b.parsed === true && Array.isArray(b.polygonEN) ? b : parseOsmBuilding(b, opts);
}

const STANCE_EYE_M = Object.freeze({ standing: 1.7, kneeling: 1.2, prone: 0.35, "стоя": 1.7, "с колена": 1.2, "лёжа": 0.35 });

function eyeHeight(opts) {
  if (typeof opts.eyeHeightM === "number") return opts.eyeHeightM;
  if (opts.stance && STANCE_EYE_M[opts.stance] !== undefined) return STANCE_EYE_M[opts.stance];
  return OSM_BUILDING_DEFAULTS.eyeHeightM;
}

/**
 * Высота наблюдательного пункта (НП) на этаже здания.
 * floor: 1..levels, "roof" / "крыша" либо levels + 1 — крыша.
 */
export function getBuildingOpElevation(building, floor = 1, opts = {}) {
  const b = asBuilding(building, opts);
  const eye = eyeHeight(opts);
  const roofReq = floor === "roof" || floor === "крыша" || floor === "roof_top";
  let fl = roofReq ? b.levels + 1 : Number(floor);
  if (!Number.isFinite(fl)) fl = 1;
  const isRoof = roofReq || fl > b.levels;
  let heightAboveGroundM;
  let floorOut;
  if (isRoof) {
    heightAboveGroundM = b.roofHeightM + eye;
    floorOut = "roof";
  } else {
    fl = Math.max(1, Math.floor(fl));
    heightAboveGroundM = (fl - 1) * b.floorHeightM + eye;
    floorOut = fl;
  }
  const elevationM = b.groundElevationM + heightAboveGroundM;
  const labelRu = isRoof
    ? "НП на крыше: " + r2(heightAboveGroundM) + " м над землёй"
    : "НП на этаже " + floorOut + ": " + r2(heightAboveGroundM) + " м над землёй";
  return {
    buildingId: b.id,
    elevationM: r2(elevationM),
    heightAboveGroundM: r2(heightAboveGroundM),
    eyeHeightM: r2(eye),
    floor: floorOut,
    isRoof,
    groundElevationM: b.groundElevationM,
    skylineElevationM: b.skylineElevationM,
    observationBonusM: r2(heightAboveGroundM - eye),
    clearsOwnRoof: elevationM > b.skylineElevationM,
    labelRu,
  };
}

const MATERIAL_COVER = Object.freeze({
  brick: 0.06, concrete: 0.08, reinforced_concrete: 0.1, stone: 0.07, cement_block: 0.05,
  wood: -0.12, timber_framing: -0.1, metal: -0.06, "metal sheet": -0.08, glass: -0.2, plastic: -0.15,
});

/**
 * Защита и маскировка по этажам здания.
 */
export function getBuildingCoverProfile(building, floor = 1, opts = {}) {
  const b = asBuilding(building, opts);
  const basement = floor === "basement" || floor === "подвал" || floor === 0 || floor === -1 || b.minLevel < 0 && Number(floor) < 1;
  const roofReq = floor === "roof" || floor === "крыша";
  let fl = basement ? 0 : roofReq ? b.levels + 1 : Number(floor);
  if (!Number.isFinite(fl)) fl = 1;
  const isRoof = !basement && (roofReq || fl > b.levels);
  const matAdj = b.material && MATERIAL_COVER[String(b.material).toLowerCase()] !== undefined ? MATERIAL_COVER[String(b.material).toLowerCase()] : 0;
  let ballisticCover; let overheadProtection; let concealmentOptics; let concealmentThermal; let vulnerabilityAirburst; let labelRu; let floorOut;
  if (basement) {
    ballisticCover = 0.92; overheadProtection = 0.9; concealmentOptics = 0.9; concealmentThermal = 0.8; vulnerabilityAirburst = 0.05;
    floorOut = "basement"; labelRu = "подвал: тяжёлые стены и перекрытие";
  } else if (isRoof) {
    ballisticCover = 0.25; overheadProtection = 0.0; concealmentOptics = 0.3; concealmentThermal = 0.2; vulnerabilityAirburst = 0.9;
    floorOut = "roof"; labelRu = "крыша: открыта для воздушного подрыва и настильного огня, частичная защита за парапетом";
  } else {
    fl = Math.max(1, Math.floor(fl));
    floorOut = fl;
    if (fl === 1) {
      ballisticCover = 0.8; overheadProtection = 0.6; concealmentOptics = 0.8; concealmentThermal = 0.7; vulnerabilityAirburst = 0.2;
      labelRu = "первый этаж: толстые несущие стены";
    } else if (fl >= b.levels && b.levels > 1) {
      ballisticCover = 0.62; overheadProtection = 0.45; concealmentOptics = 0.68; concealmentThermal = 0.58; vulnerabilityAirburst = 0.45;
      labelRu = "верхний этаж: крепкое городское укрытие, повышенная уязвимость сверху (замедленный взрыватель)";
    } else {
      ballisticCover = 0.7; overheadProtection = 0.6; concealmentOptics = 0.75; concealmentThermal = 0.62; vulnerabilityAirburst = 0.25;
      labelRu = "средний этаж: крепкое городское укрытие";
    }
  }
  ballisticCover = clamp(ballisticCover + (isRoof ? matAdj * 0.5 : matAdj), 0, 0.97);
  return {
    buildingId: b.id,
    floor: floorOut,
    isRoof,
    isBasement: basement,
    ballisticCover: r3(ballisticCover),
    overheadProtection: r3(overheadProtection),
    concealmentOptics: r3(concealmentOptics),
    concealmentThermal: r3(concealmentThermal),
    vulnerabilityAirburst: r3(vulnerabilityAirburst),
    material: b.material,
    labelRu,
  };
}

// ------------------------------------------------------------------ OSM векторные объекты

function classifyOsmFeature(tags = {}) {
  if (tags.building && tags.building !== "no") return "building";
  if (tags.natural === "wetland" || tags.wetland || tags.natural === "marsh") return "marsh";
  if (tags.natural === "water" || tags.water || tags.landuse === "reservoir" || tags.waterway === "riverbank") return "water";
  if (tags.natural === "coastline") return "coastline";
  if (tags.waterway) return "waterway";
  return "other";
}

export function parseOsmFeatures(payload) {
  const list = Array.isArray(payload) ? payload
    : Array.isArray(payload?.elements) ? payload.elements
      : Array.isArray(payload?.features) ? payload.features : [];
  const out = { buildings: [], marshes: [], waterbodies: [], coastlines: [], other: [] };
  for (const f of list) {
    const tags = { ...(f.properties ?? {}), ...(f.tags ?? {}) };
    const kind = classifyOsmFeature(tags);
    if (kind === "building") {
      try { out.buildings.push(parseOsmBuilding(f)); } catch { /* контур без геометрии пропускаем */ }
      continue;
    }
    const ring = normalizeRing(ringFromGeometry(f));
    const rec = {
      id: f.id ?? null,
      kind,
      tags: Object.fromEntries(Object.entries(tags).filter(([, v]) => typeof v === "string" || typeof v === "number")),
      points: ring.map((p) => ({ x: r2(p.e), y: r2(p.n) })),
    };
    if (kind === "marsh") out.marshes.push(rec);
    else if (kind === "water") out.waterbodies.push(rec);
    else if (kind === "coastline") out.coastlines.push(rec);
    else out.other.push(rec);
  }
  return out;
}

// ------------------------------------------------------------------ локальная офлайн-модель

let LOCAL_ENV = null;
function localEnv() {
  if (!LOCAL_ENV) LOCAL_ENV = createLocalDatasetTerrainEnv(defaultLocalTerrainDataset()?.id);
  return LOCAL_ENV;
}

const ZONE_KIND_TO_LAND_COVER = Object.freeze({
  building: "urban_light", forest: "forest", treeline: "forest", brush: "open_field",
  river: "water", berm: "open_field", crater: "open_field", railway: "open_field",
});

function offlineLandCoverAt(g) {
  const env = localEnv();
  let found = null;
  for (const z of env._zones) {
    if (!z._poly || !ZONE_KIND_TO_LAND_COVER[z.kind]) continue;
    if (z.kind === "railway") continue;
    if (pointInPolyEN(g, z._poly)) {
      const lc = ZONE_KIND_TO_LAND_COVER[z.kind];
      if (!found || lc === "urban_light" || (lc === "water" && found !== "urban_light")) found = lc;
    }
  }
  return found ?? "open_field";
}

function landCoverRecord(landCover, extra = {}) {
  const p = LAND_COVER_MATRIX[landCover] ?? getLandCoverProfile(landCover);
  return {
    type: landCover,
    labelRu: p.labelRu,
    mobilityMult: { ...p.mobilityMult },
    coverFactor: p.coverFactor,
    concealmentOptics: p.concealmentOptics,
    concealmentThermal: p.concealmentThermal,
    concealmentRadar: p.concealmentRadar,
    obstacleHeightM: p.obstacleHeightM,
    ...extra,
  };
}

// ------------------------------------------------------------------ вызов загрузчиков

function withTimeout(value, timeoutMs) {
  if (!value || typeof value.then !== "function") return Promise.resolve(value);
  if (!(timeoutMs > 0)) return Promise.resolve(value);
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "timeout" })), timeoutMs);
  });
  return Promise.race([Promise.resolve(value), timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

function extractElevation(res) {
  if (typeof res === "number") return Number.isFinite(res) ? res : null;
  if (!res || typeof res !== "object") return null;
  const v = res.elevationM ?? res.elevation ?? res.value ?? res.z;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

// ------------------------------------------------------------------ реестр

export function createTerrainProviderRegistry(options = {}) {
  const fetchers = new Map();
  for (const [id, fn] of Object.entries(options.fetchers ?? {})) if (typeof fn === "function") fetchers.set(id, fn);
  const memory = new Map();
  const external = options.cache && typeof options.cache.get === "function" && typeof options.cache.set === "function" ? options.cache : null;
  const offlineFallback = options.offlineFallback !== false;
  const defaultTimeoutMs = options.timeoutMs ?? 8000;
  const roundM = options.cacheRoundM ?? 1;
  const stats = { hits: 0, misses: 0, sets: 0, fetcherCalls: 0 };

  const isThenable = (v) => Boolean(v) && typeof v.then === "function";

  function cacheGetSync(key) {
    if (memory.has(key)) return { hit: true, value: memory.get(key) };
    if (external) {
      try {
        const v = external.get(key);
        if (!isThenable(v) && v !== undefined && v !== null) { memory.set(key, v); return { hit: true, value: v }; }
      } catch { /* внешний кэш недоступен — идём дальше */ }
    }
    return { hit: false, value: undefined };
  }
  async function cacheGet(key) {
    const local = cacheGetSync(key);
    if (local.hit || !external) return local;
    try {
      const v = await external.get(key);
      if (v !== undefined && v !== null) { memory.set(key, v); return { hit: true, value: v }; }
    } catch { /* внешний кэш недоступен — идём дальше */ }
    return { hit: false, value: undefined };
  }
  function cacheSetSync(key, value) {
    memory.set(key, value);
    stats.sets++;
    if (external) { try { const w = external.set(key, value); if (isThenable(w)) w.catch(() => {}); } catch { /* игнорируем */ } }
  }

  function setFetcher(providerId, fn) {
    if (!TERRAIN_PROVIDERS[providerId]) throw new RangeError("Неизвестный провайдер местности: " + providerId);
    if (fn === null || fn === undefined) fetchers.delete(providerId);
    else if (typeof fn !== "function") throw new TypeError("Загрузчик провайдера должен быть функцией или null");
    else fetchers.set(providerId, fn);
    memory.clear();
    return registry;
  }

  function cacheKey(providerId, g, extra = "") {
    const q = (v) => Math.round(v / roundM) * roundM;
    return providerId + "|" + TERRAIN_PROVIDERS[providerId].layer + "|" + q(g.e) + "|" + q(g.n) + (extra ? "|" + extra : "");
  }

  function fetcherMiss(providerId, opts) {
    const fn = fetchers.get(providerId);
    if (!fn || opts.offline === true) return { miss: { ok: false, value: null, fromCache: false, reason: fn ? "offline_mode" : "no_fetcher" } };
    return { fn };
  }

  function acceptResult(key, res, opts) {
    if (res === null || res === undefined) return { ok: false, value: null, fromCache: false, reason: "empty" };
    if (opts.useCache !== false) cacheSetSync(key, res);
    return { ok: true, value: res, fromCache: false, reason: null };
  }

  function fetchError(e) {
    return { ok: false, value: null, fromCache: false, reason: e && e.code === "timeout" ? "timeout" : "error" };
  }

  /** Один провайдер (асинхронно): кэш -> загрузчик. Возвращает { ok, value, fromCache, reason }. */
  async function fetchProvider(providerId, point, g, opts, extraKey = "") {
    const key = cacheKey(providerId, g, extraKey);
    if (opts.useCache !== false) {
      const c = await cacheGet(key);
      if (c.hit) { stats.hits++; return { ok: true, value: c.value, fromCache: true, reason: null }; }
    }
    stats.misses++;
    const m = fetcherMiss(providerId, opts);
    if (m.miss) return m.miss;
    stats.fetcherCalls++;
    try {
      const res = await withTimeout(m.fn({ ...point, eastingM: g.e, northingM: g.n }, { provider: TERRAIN_PROVIDERS[providerId], providerId }), opts.timeoutMs ?? defaultTimeoutMs);
      return acceptResult(key, res, opts);
    } catch (e) {
      return fetchError(e);
    }
  }

  /** Один провайдер (синхронно): Promise от загрузчика трактуется как недоступность. */
  function fetchProviderSync(providerId, point, g, opts, extraKey = "") {
    const key = cacheKey(providerId, g, extraKey);
    if (opts.useCache !== false) {
      const c = cacheGetSync(key);
      if (c.hit) { stats.hits++; return { ok: true, value: c.value, fromCache: true, reason: null }; }
    }
    stats.misses++;
    const m = fetcherMiss(providerId, opts);
    if (m.miss) return m.miss;
    stats.fetcherCalls++;
    try {
      const res = m.fn({ ...point, eastingM: g.e, northingM: g.n }, { provider: TERRAIN_PROVIDERS[providerId], providerId });
      if (isThenable(res)) { res.catch(() => {}); return { ok: false, value: null, fromCache: false, reason: "async_fetcher" }; }
      return acceptResult(key, res, opts);
    } catch (e) {
      return fetchError(e);
    }
  }

  function* queryGen(point, opts = {}) {
    const g = toAoGrid(point);
    const ll = pointLatLon(point, g);
    const provenance = [];
    const attempts = [];
    let anyCache = false;
    let offlineUsed = false;

    // --- высота земли: FABDEM -> GLO-30 -> локальная DEM
    let elevationM = null;
    let demSource = null;
    const demIds = Object.values(TERRAIN_PROVIDERS).filter((p) => p.layer === "dem").sort((a, b) => a.priority - b.priority).map((p) => p.id);
    for (const id of demIds) {
      const r = yield [id, { ...ll }, g, opts];
      const z = r.ok ? extractElevation(r.value) : null;
      attempts.push({ providerId: id, ok: z !== null, reason: r.ok && z === null ? "no_elevation" : r.reason, fromCache: r.fromCache });
      if (z !== null) { elevationM = z; demSource = id; anyCache = anyCache || r.fromCache; break; }
    }
    if (elevationM === null) {
      elevationM = demElevationAt(g.e, g.n);
      demSource = "offline_terrain_dem";
      offlineUsed = true;
    }
    provenance.push({ layer: "dem", source: demSource, offline: demSource === "offline_terrain_dem" });

    // --- землепользование
    let landCover = null;
    let landCoverSource = null;
    {
      const r = yield ["esa_worldcover_10m", { ...ll }, g, opts];
      let code = null;
      if (r.ok) {
        const v = r.value;
        code = typeof v === "number" || typeof v === "string" ? Number(v) : Number(v?.classCode ?? v?.code ?? v?.value ?? v?.esaCode);
      }
      const ok = Number.isFinite(code) && ESA_WORLDCOVER_CLASSES[code] !== undefined;
      attempts.push({ providerId: "esa_worldcover_10m", ok, reason: r.ok && !ok ? "unknown_class" : r.reason, fromCache: r.fromCache });
      if (ok) {
        const m = mapEsaWorldCoverClass(code, opts);
        landCover = landCoverRecord(m.landCover, { esaCode: code, esaLabelRu: m.esaLabelRu });
        landCoverSource = "esa_worldcover_10m";
        anyCache = anyCache || r.fromCache;
      } else {
        landCover = landCoverRecord(offlineLandCoverAt(g), { esaCode: null, esaLabelRu: null });
        landCoverSource = "offline_terrain_dem_zones";
        offlineUsed = true;
      }
      provenance.push({ layer: "landCover", source: landCoverSource, offline: landCoverSource.startsWith("offline") });
    }

    // --- грунт
    let soil = null;
    let soilSource = null;
    {
      const r = yield ["isric_soilgrids_250m", { ...ll }, g, opts];
      const v = r.ok ? r.value : null;
      const usable = v && typeof v === "object" && (v.sandPct ?? v.sand ?? v.clayPct ?? v.clay ?? v.wrb ?? v.wrbClass) !== undefined;
      attempts.push({ providerId: "isric_soilgrids_250m", ok: Boolean(usable), reason: r.ok && !usable ? "no_texture" : r.reason, fromCache: r.fromCache });
      const local = getSoilAtLatLon(ll.lat, ll.lon);
      if (usable) {
        const m = mapSoilGridsToTheaterSoil(v);
        soil = { ...local, soilClass: m.soilClass, soilClassRu: m.soilClassRu, soilGrids: m, dataset: "isric_soilgrids_250m" };
        soilSource = "isric_soilgrids_250m";
        anyCache = anyCache || r.fromCache;
      } else {
        soil = { ...local, dataset: "offline_regional" };
        soilSource = "offline_theater_soil_map";
        offlineUsed = true;
      }
      provenance.push({ layer: "soil", source: soilSource, offline: soilSource.startsWith("offline") });
    }

    // --- OSM
    let osm = null;
    let buildings = [];
    {
      const r = yield ["osm_overpass", { ...ll }, g, opts, opts.osmRadiusM ? "r" + opts.osmRadiusM : ""];
      attempts.push({ providerId: "osm_overpass", ok: r.ok, reason: r.reason, fromCache: r.fromCache });
      if (r.ok) {
        const parsed = parseOsmFeatures(r.value);
        // высота земли зданий — по выбранной DEM в этой точке недоступна для каждого здания; пересчёт по локальной модели
        osm = {
          source: "osm_overpass",
          marshes: parsed.marshes,
          waterbodies: parsed.waterbodies,
          coastlines: parsed.coastlines,
          buildingCount: parsed.buildings.length,
        };
        buildings = parsed.buildings;
        anyCache = anyCache || r.fromCache;
        provenance.push({ layer: "vector", source: "osm_overpass", offline: false });
      } else {
        osm = { source: "offline_terrain_dem_zones", marshes: [], waterbodies: [], coastlines: [], buildingCount: 0 };
        buildings = [];
        offlineUsed = true;
        provenance.push({ layer: "vector", source: "offline_terrain_dem_zones", offline: true });
      }
    }

    const buildingsAtPoint = buildings.filter((b) => pointInPolyEN(g, b.polygonEN)).map((b) => b.id);
    const fr = frameForPoint(point);
    if (!fr) throw new Error("не задана сетка района боя (aoGridFrame)");
    const d = describePosition({ zone: fr.zone, hemisphere: fr.hemisphere, eastingM: g.e, northingM: g.n });
    const logEntries = [];
    logEntries.push(demSource === "offline_terrain_dem"
      ? "Высота земли: локальная модель рельефа (офлайн-откат)"
      : "Высота земли: " + TERRAIN_PROVIDERS[demSource].nameRu);
    if (offlineUsed && !offlineFallback) logEntries.push("Офлайн-откат отключён, но данные провайдеров недоступны — использована локальная модель");

    return {
      contractVersion: TERRAIN_PROVIDERS_CONTRACT_VERSION,
      point: { eastingM: r2(g.e), northingM: r2(g.n), x: r2(g.e), y: r2(g.n), lat: ll.lat, lon: ll.lon, mgrs: d.mgrs },
      elevationM: r2(elevationM),
      demSource,
      landCover,
      landCoverSource,
      soil,
      soilSource,
      osm,
      buildings: buildings.map(({ polygonEN, ...b }) => b),
      buildingsAtPoint,
      offlineFallbackUsed: offlineUsed,
      fromCache: anyCache,
      provenance,
      attempts,
      logEntries,
    };
  }

  async function query(point, opts = {}) {
    const gen = queryGen(point, opts);
    let step = gen.next();
    while (!step.done) {
      const [id, pt, g, o, extra] = step.value;
      step = gen.next(await fetchProvider(id, pt, g, o, extra ?? ""));
    }
    return step.value;
  }

  function querySync(point, opts = {}) {
    const gen = queryGen(point, opts);
    let step = gen.next();
    while (!step.done) {
      const [id, pt, g, o, extra] = step.value;
      step = gen.next(fetchProviderSync(id, pt, g, o, extra ?? ""));
    }
    return step.value;
  }

  const registry = {
    contractVersion: TERRAIN_PROVIDERS_CONTRACT_VERSION,
    queryTerrainSample: (point, opts) => query(point, opts ?? {}),
    queryTerrainSampleSync: (point, opts) => querySync(point, opts ?? {}),
    setProviderFetcher: (providerId, fn) => { setFetcher(providerId, fn); return registry; },
    getProviderFetcher: (providerId) => fetchers.get(providerId) ?? null,
    clearCache: () => {
      memory.clear();
      if (external && typeof external.clear === "function") { try { external.clear(); } catch { /* игнорируем */ } }
      stats.hits = 0; stats.misses = 0; stats.sets = 0; stats.fetcherCalls = 0;
      return registry;
    },
    listProviders: () => Object.values(TERRAIN_PROVIDERS).map((p) => ({ ...p, hasFetcher: fetchers.has(p.id) }))
      .sort((a, b) => (a.layer < b.layer ? -1 : a.layer > b.layer ? 1 : a.priority - b.priority)),
    getCacheStats: () => ({ ...stats, size: memory.size, externalCache: Boolean(external) }),
  };
  return registry;
}

let DEFAULT_REGISTRY = null;
function defaultRegistry() {
  if (!DEFAULT_REGISTRY) DEFAULT_REGISTRY = createTerrainProviderRegistry();
  return DEFAULT_REGISTRY;
}

/** Выборка местности в точке через реестр по умолчанию (Promise). */
export function queryTerrainSample(point, opts = {}) {
  const reg = opts && opts.registry ? opts.registry : defaultRegistry();
  return reg.queryTerrainSample(point, opts);
}

/** Синхронная выборка (только синхронные загрузчики). */
export function queryTerrainSampleSync(point, opts = {}) {
  const reg = opts && opts.registry ? opts.registry : defaultRegistry();
  return reg.queryTerrainSampleSync(point, opts);
}

export function setProviderFetcher(providerId, fetcherFn) {
  defaultRegistry().setProviderFetcher(providerId, fetcherFn);
  return defaultRegistry();
}

export function getProviderFetcher(providerId) {
  return defaultRegistry().getProviderFetcher(providerId);
}

export function clearTerrainProviderCache() {
  return defaultRegistry().clearCache();
}

// ------------------------------------------------------------------ онлайн-рельеф и дороги района боя
export {
  BATTLE_TERRAIN_CONTRACT_VERSION,
  BATTLE_TERRAIN_LABELS_RU,
  ByteCapExceededError,
  setDemCropFetcher,
  getDemCropFetcherInfo,
  setRoadAreaFetcher,
  buildDemCropUrl,
  buildOverpassRoadQuery,
  stripOsmRoadPayloadTags,
  loadBattleTerrain,
  createBattleTerrainEnv,
  decodePng,
  terrariumElevationM,
  chooseTerrariumZoom,
  planTerrariumTiles,
  fetchTerrariumDemCrop,
  BATTLE_TERRAIN_REQUEST_FORMAT,
  BATTLE_TERRAIN_CHANGED_WARNING_RU,
  BATTLE_TERRAIN_FALLBACK_LABEL_RU,
  serializeBattleTerrainRequest,
  restoreBattleTerrain,
  setAreaFetcher,
  setLandCoverFetcher,
  setSoilFetcher,
  buildOverpassBattleQuery,
  BATTLE_AREAS_LABELS_RU,
  WATER_LABELS_RU,
  WATER_LIMITS,
  CROSSING_TYPE_LABELS_RU,
  setWaterFetcher,
  buildOverpassWaterQuery,
  parseOsmWaterFeatures,
  extractRoadBridgeCrossings,
  waterGridToSegments,
  getWaterCrossingLimits,
  isWaterFordableForMover,
  registerCrossing,
  removeCrossing,
  listCrossings,
} from "./battle_terrain_online.js";
export {
  mapRoadSurfaceClass,
  buildAreaZonesFromOsm,
  coverGridToZones,
  decodeClassTiff,
  buildLandCoverCropUrl,
  buildSoilCropUrl,
} from "./battle_terrain_areas.js";
