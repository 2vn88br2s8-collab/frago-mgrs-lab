// src/comms_ew.js — Волна C2: штатная связь, многохоповая ретрансляция, РЭБ,
// строгая блокировка новых приказов при потере связи и задержка донесений (Actual vs Known)
// на непрерывных метрических координатах MGRS.
//
// Чистый ES-модуль без DOM. Состояние сериализуемо в JSON. Случайность не используется
// (модель детерминирована); при необходимости поток случайности берётся только из ./rng.js.
// Справочник data/comms_ew_radar_uav.json подключается как JSON-модуль (работает и в Node,
// и в браузере без синхронного XHR и без предзагрузки через browser_node_fs).

import CATALOG from "../data/comms_ew_radar_uav.json" with { type: "json" };
import { getActiveAoGridFrame } from "./terrain_dem.js";
import { toUtm, distanceMeters, describePosition, offsetMeters, latLonToUtm } from "./mgrs.js";
import { computeLineOfSight } from "./physical_los.js";
import { withBattleFrame, scopedBattleFrame, missingBattleFrame, asBattleFrame, contextBattleFrame } from "./battle_grid_frame.js";

export const COMMS_EW_VERSION = "1.0.0";

/** Статусы связи подразделения с КП. "linked" движка ходов читается как "ok". */
export const COMMS_LINK_STATUS = Object.freeze({ OK: "ok", DEGRADED: "degraded", LOST: "lost" });

export const DEFAULT_REPORT_DELAY_TURNS = Object.freeze({ ok: 0, degraded: 1, lost: null });

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const r1 = (v) => Math.round(v * 10) / 10;
const r3 = (v) => Math.round(v * 1000) / 1000;
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

export function sideGroup(side) {
  const s = String(side ?? "").trim().toLowerCase();
  if (["zsu", "ua", "ukr", "ukraine", "blue", "friendly"].includes(s)) return "zsu";
  if (["rf", "rus", "russia", "red", "hostile"].includes(s)) return "rf";
  return s || null;
}

function sideRu(side) {
  const g = sideGroup(side);
  return g === "zsu" ? "ЗСУ" : g === "rf" ? "РФ" : String(side ?? "?");
}

function normalizeStatus(s) {
  if (s === "linked" || s === "ok") return "ok";
  if (s === "degraded") return "degraded";
  if (s === "lost" || s === "jammed" || s === "silent") return "lost";
  return null;
}

// ------------------------------------------------------------------ справочник

let catalogOverride = null;

/** Справочник систем связи/РЭБ/БпЛА (копия или переопределение). */
export function getCommsCatalog() {
  return clone(catalogOverride ?? CATALOG);
}

/** Переопределить справочник (null — вернуть встроенный). */
export function setCommsCatalog(catalog) {
  catalogOverride = catalog && typeof catalog === "object" ? clone(catalog) : null;
}

function catalogOf(options) {
  return (options && options.catalog) || catalogOverride || CATALOG;
}

const RADIO_ALIASES = Object.freeze({
  motorola: "motorola_dmr", motorola_dmr: "motorola_dmr", dmr: "motorola_dmr",
  lybid: "lybid_k2", "либідь": "lybid_k2", libid: "lybid_k2", lybid_k2: "lybid_k2",
  harris: "l3harris_falcon3", l3harris: "l3harris_falcon3", l3harris_falcon3: "l3harris_falcon3", falcon: "l3harris_falcon3",
  starlink: "starlink", satcom: "starlink",
  arahis: "arahis_rf", arahis_rf: "arahis_rf", "арахис": "arahis_rf",
  tyt: "tyt_dmr_rf", tyt_dmr_rf: "tyt_dmr_rf", tyt_dmr: "tyt_dmr_rf", md380: "tyt_dmr_rf", md_380: "tyt_dmr_rf", md_uv390: "tyt_dmr_rf",
  hf: "hf_manpack", "кв": "hf_manpack",
});

function radioClassOf(spec) {
  const bands = spec.frequencyBandsMHz || [];
  const lo = bands.length ? Math.min(...bands.map((b) => b[0])) : 100;
  const hi = bands.length ? Math.max(...bands.map((b) => b[1])) : 500;
  if (lo >= 3000) return "satcom";
  if (hi <= 30) return "hf";
  return "vhf_uhf";
}

/** Нормализованное описание радиостанции по id/названию. */
export function getRadioSpec(idOrSpec, options = {}) {
  const cat = catalogOf(options);
  let spec = null;
  if (idOrSpec && typeof idOrSpec === "object") spec = idOrSpec;
  else {
    const key = String(idOrSpec ?? "").trim().toLowerCase();
    const id = RADIO_ALIASES[key] ?? key;
    spec = (cat.radios || []).find((r) => r.id === id) ?? null;
  }
  if (!spec) spec = (cat.radios || []).find((r) => r.id === "motorola_dmr") ?? {
    id: "motorola_dmr", name: "Motorola DMR", rangeKm: 5, maxRangeKm: 12, jamResistance: 0.25, frequencyBandsMHz: [[136, 174]],
  };
  const radioClass = spec.radioClass ?? radioClassOf(spec);
  return {
    id: spec.id,
    name: spec.name ?? spec.id,
    radioClass,
    rangeM: (spec.rangeKm ?? 5) * 1000,
    maxRangeM: (spec.maxRangeKm ?? spec.rangeKm ?? 5) * 1000,
    jamResistance: clamp(spec.jamResistance ?? 0.25, 0, 0.95),
    fhss: Boolean(spec.fhss),
    bandsMHz: clone(spec.frequencyBandsMHz ?? []),
    terrainImmune: radioClass === "satcom" || radioClass === "hf",
  };
}

const ARMOR_RE = /(tank|mbt|armor|armou?red|ifv|apc|btr|bmp|бмп|бтр|танк|брон)/i;
const PLATOON_RE = /(platoon|plt|взвод)/i;
const RF_SENIOR_RE = /(battalion|brigade|regiment|division|company|commander|senior|батальон|бригад|полк|дивиз|командир)/i;
const HQ_RE = /(^|[^a-zа-яіїєё0-9])(hq|cp|ksp|command|staff|кп|ксп|штаб)([^a-zа-яіїєё0-9]|$)/i;

/** Штатная радиостанция подразделения (по явному полю или по эшелону/типу). */
export function resolveUnitRadio(unit, options = {}) {
  const explicit = unit?.radioId ?? unit?.radio ?? unit?.commsEquipment ?? unit?.comms?.radioId;
  if (explicit) return getRadioSpec(explicit, options);
  const text = [unit?.kind, unit?.type, unit?.echelon, unit?.role, unit?.name, unit?.id].filter(Boolean).join(" ");
  const side = sideGroup(unit?.side);
  if (side === "rf") {
    // РФ: КП / старшие командиры — военная «Арахис», линейные отделения — коммерческая TYT DMR.
    const senior = unit?.isHq || unit?.isCommand || unit?.commandNode || HQ_RE.test(text) || RF_SENIOR_RE.test(text);
    return getRadioSpec(senior ? "arahis_rf" : "tyt_dmr_rf", options);
  }
  if (unit?.isHq || HQ_RE.test(text)) return getRadioSpec("l3harris_falcon3", options);
  if (side !== "rf" && (ARMOR_RE.test(text) || PLATOON_RE.test(text) || unit?.echelon === "platoon")) {
    return getRadioSpec(ARMOR_RE.test(text) ? "l3harris_falcon3" : "lybid_k2", options);
  }
  return getRadioSpec("motorola_dmr", options);
}

// ------------------------------------------------------------------ позиции

/** Приводит позицию (строка MGRS, {mgrs}, {lat,lon}, {easting,northing}, {x,y}, unit) к UTM. */
function activeGridBase() {
  const f = scopedBattleFrame() ?? getActiveAoGridFrame();
  if (!f || !Number.isInteger(f.zone)) return missingBattleFrame("comms_ew");
  const zone = f.zone;
  const hemisphere = f.hemisphere === "S" ? "S" : "N";
  if (f && Number.isFinite(f.centerLat) && Number.isFinite(f.centerLon)) {
    const c = latLonToUtm(f.centerLat, f.centerLon, { zone });
    return { zone, hemisphere, eastingM: c.eastingM, northingM: c.northingM };
  }
  return { zone, hemisphere, eastingM: 500000, northingM: 5000000 };
}

function referenceGrid(ref) {
  const f = ref && typeof ref === "object" ? (
    typeof ref.toGrid === "function" && Number.isInteger(ref.zone) ? ref
    : Number.isInteger(ref.zone) && ref.hemisphere && ref.eastingM === undefined && ref.easting === undefined
      && ref.x === undefined && ref.lat === undefined && ref.mgrs === undefined && !ref.utm && !ref.position ? ref
    : ref.aoGridFrame ?? ref.frame ?? ref.fireSupport?.frame ?? null
  ) : null;
  if (f) {
    const af = asBattleFrame(f);
    if (af) return { zone: af.zone, hemisphere: af.hemisphere };
  }
  if (ref && typeof ref === "object" && (Number.isFinite(ref.latMin) || ref.terrainEnv || ref.terrain)) {
    const af = contextBattleFrame(ref);
    if (af) return { zone: af.zone, hemisphere: af.hemisphere };
  }
  return toMetricPosition(ref);
}

export function toMetricPosition(pos, ref = null) {
  if (pos === null || pos === undefined) throw new TypeError("Позиция не задана");
  if (typeof pos === "string") return toUtm(pos);
  if (typeof pos !== "object") throw new TypeError("Некорректная позиция");
  if (typeof pos.x === "number" && typeof pos.y === "number" && pos.eastingM === undefined && pos.easting === undefined && pos.lat === undefined) {
    const base = ref ? referenceGrid(ref) : activeGridBase();
    return { zone: base.zone, hemisphere: base.hemisphere ?? missingBattleFrame("comms_ew"), eastingM: pos.x, northingM: pos.y };
  }
  if (typeof pos.easting === "number" && typeof pos.northing === "number" && pos.eastingM === undefined) {
    if (pos.zone !== undefined) return { zone: pos.zone, hemisphere: pos.hemisphere ?? (typeof pos.lat === "number" ? (pos.lat < 0 ? "S" : "N") : (ref ? referenceGrid(ref) : activeGridBase()).hemisphere), eastingM: pos.easting, northingM: pos.northing };
    const base = ref ? referenceGrid(ref) : activeGridBase();
    return { zone: base.zone, hemisphere: base.hemisphere ?? missingBattleFrame("comms_ew"), eastingM: pos.easting, northingM: pos.northing };
  }
  try {
    if (typeof pos.eastingM === "number" && typeof pos.northingM === "number" && !pos.hemisphere && !pos.utm && !pos.pose && typeof pos.mgrs !== "string" && !Number.isFinite(pos.lat)) {
      const f = ref ? referenceGrid(ref) : (scopedBattleFrame() ?? getActiveAoGridFrame());
      if (f) return toUtm({ ...pos, zone: pos.zone ?? f.zone, hemisphere: f.hemisphere });
      missingBattleFrame("comms_ew");
    }
    return toUtm(pos);
  } catch (e) {
    for (const k of ["position", "pos", "mgrs", "location"]) {
      if (pos[k] !== undefined && pos[k] !== pos) return toMetricPosition(pos[k], ref);
    }
    throw e;
  }
}

export function metricDistanceM(a, b, context = null) {
  return withBattleFrame({ contexts: [context ? (asBattleFrame(context) ? { frame: asBattleFrame(context) } : context) : null], active: getActiveAoGridFrame(), sources: [a, b] },
    () => distanceMeters(toMetricPosition(a), toMetricPosition(b)));
}

function mgrsOf(utm) {
  try { return describePosition(utm).mgrs; } catch { return null; }
}

function isAirborne(node) {
  return Boolean(node && (node.airborne || node.isUav || node.isUavRelay || node.kind === "uav" || node.type === "uav" || node.relayType === "uav"));
}

function isRelayNode(node) {
  return Boolean(node && (node.isRelay || node.relay || node.isHq || isAirborne(node) || node.kind === "relay" || node.role === "relay"));
}

function antennaHeightM(node, radio) {
  if (!node) return 2;
  if (typeof node.antennaHeightM === "number") return node.antennaHeightM;
  if (isAirborne(node)) return typeof node.altitudeM === "number" ? node.altitudeM : (typeof node.altitudeAglM === "number" ? node.altitudeAglM : 300);
  if (radio?.terrainImmune) return 2.5;
  return 2;
}

// ------------------------------------------------------------------ радио-LOS

function elevationSampler(env) {
  if (!env) return null;
  if (typeof env.elevationAt === "function") return { fn: (e, n) => env.elevationAt(e, n), geo: true };
  const t = env.terrain;
  if (typeof t === "function") return { fn: t, geo: false };
  if (t && typeof t === "object" && typeof t.elevationAt === "function") {
    // соглашение physical_los: elevationAt(distanceAlongM, point)
    return { fn: (x, p) => t.elevationAt(x, p), geo: false, profile: true };
  }
  return null;
}

function obstacleList(env) {
  const out = [];
  if (!env) return out;
  for (const src of [env.obstacles, env.terrain && typeof env.terrain === "object" ? env.terrain.obstacles : null]) {
    if (Array.isArray(src)) out.push(...src);
  }
  return out;
}

/**
 * Непрерывная радио-LOS между двумя узлами.
 * Возвращает { checked, clear, blocked, minClearanceM, blockedAtM, fresnelClear }.
 */
export function checkRadioLos(a, b, env = {}, options = {}) {
  return withBattleFrame({ contexts: [options, env], active: getActiveAoGridFrame(), sources: [a, b, env, options, options?.jammers, options?.hq, options?.relays, env?.jammers] }, () => checkRadioLosWithBattleFrame(a, b, env, options));
}

function checkRadioLosWithBattleFrame(a, b, env = {}, options = {}) {
  const A = toMetricPosition(a);
  const B = toMetricPosition(b);
  const D = distanceMeters(A, B);
  const hA = options.heightA ?? antennaHeightM(a, options.radioA);
  const hB = options.heightB ?? antennaHeightM(b, options.radioB);
  const sampler = elevationSampler(env);
  const obstacles = obstacleList(env);
  if (D < 1 || (!sampler && obstacles.length === 0)) {
    return { checked: false, clear: true, blocked: false, minClearanceM: null, blockedAtM: null };
  }
  const step = options.sampleStepM ?? 25;
  const n = Math.max(2, Math.ceil(D / step));
  const de = B.eastingM - A.eastingM;
  const dn = B.northingM - A.northingM;

  // Профильные препятствия (startM/endM вдоль линии) — через physical_los.
  const profileObstacles = obstacles.filter((o) => o && (o.startM !== undefined || o.fromM !== undefined));
  let profileBlocked = false;
  if (profileObstacles.length || (sampler && sampler.profile)) {
    try {
      const terrain = {};
      if (sampler && sampler.profile) terrain.elevationAt = sampler.fn;
      const res = computeLineOfSight({
        observer: A, target: B, observerEyeHeightM: hA, targetSilhouetteHeightM: hB, targetSilhouetteBottomM: hB,
        terrain: Object.keys(terrain).length ? terrain : 0,
        obstacles: profileObstacles,
        sampleStepM: step,
      });
      profileBlocked = res.hasLOS === false || res.visible === false;
    } catch { profileBlocked = false; }
  }

  const geoSampler = sampler && !sampler.profile ? sampler.fn : null;
  const circles = obstacles.filter((o) => o && o.startM === undefined && o.fromM === undefined
    && (o.position !== undefined || o.center !== undefined || typeof o.eastingM === "number" || typeof o.lat === "number" || typeof o.mgrs === "string"));
  let gA = geoSampler ? geoSampler(A.eastingM, A.northingM) : 0;
  let gB = geoSampler ? geoSampler(B.eastingM, B.northingM) : 0;
  if (!Number.isFinite(gA)) gA = 0;
  if (!Number.isFinite(gB)) gB = 0;
  const topA = gA + hA;
  const topB = gB + hB;
  let minClear = Infinity;
  let blockedAt = null;
  for (let i = 1; i < n; i++) {
    const f = i / n;
    const x = D * f;
    const e = A.eastingM + de * f;
    const nn = A.northingM + dn * f;
    let ground = geoSampler ? geoSampler(e, nn) : gA + (gB - gA) * f;
    if (!Number.isFinite(ground)) ground = 0;
    let top = ground;
    for (const o of circles) {
      const c = toMetricPosition(o.position ?? o.center ?? o);
      const rad = o.radiusM ?? 50;
      if (Math.hypot(c.eastingM - e, c.northingM - nn) <= rad) {
        const type = String(o.type ?? "").toLowerCase();
        const h = o.heightM ?? (type === "forest" || type === "лес" ? 18 : type === "urban" || type === "building" ? 12 : 20);
        top = Math.max(top, ground + h);
      }
    }
    // кривизна Земли с радиорефракцией k = 4/3
    const bulge = (x * (D - x)) / (2 * 6371000 * 1.333);
    const ray = topA + (topB - topA) * f - bulge;
    const clearance = ray - top;
    if (clearance < minClear) minClear = clearance;
    if (clearance < 0 && blockedAt === null) blockedAt = x;
  }
  const blocked = blockedAt !== null || profileBlocked;
  return {
    checked: true,
    clear: !blocked,
    blocked,
    minClearanceM: Number.isFinite(minClear) ? r1(minClear) : null,
    blockedAtM: blockedAt !== null ? r1(blockedAt) : null,
  };
}

// ------------------------------------------------------------------ РЭБ

function jammerSpec(j, options) {
  const cat = catalogOf(options);
  const id = j.typeId ?? j.jammerId ?? j.systemId ?? j.specId;
  const spec = id ? (cat.ew || []).find((e) => e.id === id) : null;
  const radiusM = j.radiusM ?? (typeof j.rangeKm === "number" ? j.rangeKm * 1000 : null) ?? (spec ? spec.rangeKm * 1000 : 5000);
  const powerW = j.powerW ?? j.emissionPowerW ?? spec?.emissionPowerW ?? 100;
  const bands = j.frequencyBandsMHz ?? j.bandsMHz ?? spec?.frequencyBandsMHz ?? [[1, 6000]];
  return {
    id: j.id ?? id ?? "jammer",
    name: j.name ?? spec?.name ?? id ?? "станция РЭБ",
    side: sideGroup(j.side ?? spec?.side),
    position: toMetricPosition(j.position ?? j.pos ?? j.mgrs ?? j),
    radiusM,
    powerW,
    bands,
    targets: j.targets ?? spec?.targets ?? [],
    active: j.active !== false,
  };
}

function bandsOverlap(a, b) {
  if (!a?.length || !b?.length) return true;
  return a.some(([a0, a1]) => b.some(([b0, b1]) => Math.max(a0, b0) <= Math.min(a1, b1)));
}

function jammerAffectsRadio(jam, radio) {
  if (radio.radioClass === "satcom") {
    const ku = jam.bands.some(([a, b]) => b >= 10000);
    return ku || jam.targets.includes("satcom");
  }
  if (jam.targets.length && jam.targets.every((t) => ["gnss", "uav_nav", "radio_fuzes"].includes(t))) return false;
  return bandsOverlap(jam.bands, radio.bandsMHz);
}

/** Точка ближе всего к отрезку: расстояние от точки до отрезка. */
function distPointToSegment(p, a, b) {
  const vx = b.eastingM - a.eastingM;
  const vy = b.northingM - a.northingM;
  const L2 = vx * vx + vy * vy;
  let t = L2 > 0 ? ((p.eastingM - a.eastingM) * vx + (p.northingM - a.northingM) * vy) / L2 : 0;
  t = clamp(t, 0, 1);
  return Math.hypot(p.eastingM - (a.eastingM + vx * t), p.northingM - (a.northingM + vy * t));
}

/**
 * Уровень подавления РЭБ линии связи (0..1) с учётом помехозащищённости радиостанций.
 */
export function jammingOnLink(nodeA, nodeB, radioA, radioB, jammers, options = {}) {
  return withBattleFrame({ contexts: [options], active: getActiveAoGridFrame(), sources: [nodeA, nodeB, radioA, radioB, jammers, options, options?.jammers, options?.hq, options?.relays] }, () => jammingOnLinkWithBattleFrame(nodeA, nodeB, radioA, radioB, jammers, options));
}

function jammingOnLinkWithBattleFrame(nodeA, nodeB, radioA, radioB, jammers, options = {}) {
  const A = toMetricPosition(nodeA);
  const B = toMetricPosition(nodeB);
  const linkSide = sideGroup(nodeA.side ?? nodeB.side);
  const resistance = Math.min(radioA.jamResistance, radioB.jamResistance);
  let total = 0;
  const sources = [];
  for (const raw of jammers || []) {
    const jam = jammerSpec(raw, options);
    if (!jam.active) continue;
    if (jam.side && linkSide && jam.side === linkSide && !options.friendlyJamming) continue;
    const affects = (jammerAffectsRadio(jam, radioA) ? 1 : 0) + (jammerAffectsRadio(jam, radioB) ? 1 : 0);
    if (!affects) continue;
    const d = distPointToSegment(jam.position, A, B);
    if (d > jam.radiusM) continue;
    const falloff = 1 - 0.6 * (d / jam.radiusM);
    const powerFactor = clamp(Math.sqrt(jam.powerW / 300), 0.3, 1.5);
    const lvl = clamp(falloff * powerFactor, 0, 1.5) * (affects === 1 ? 0.7 : 1);
    total += lvl;
    sources.push({ id: jam.id, name: jam.name, distanceM: r1(d), level: r3(lvl) });
  }
  const raw = clamp(total, 0, 1.5);
  const effective = clamp(raw * (1 - resistance), 0, 1);
  return { rawLevel: r3(raw), effectiveLevel: r3(effective), resistance, sources };
}


// ------------------------------------------------------------------ погода и диапазоны

/** Канонические погодные условия для расчёта связи. */
export const COMMS_WEATHER_KEYS = Object.freeze([
  "clear", "overcast", "fog", "dense_fog", "rain", "heavy_rain", "thunderstorm", "snow", "heavy_snow",
]);

const COMMS_WEATHER_LABELS_RU = Object.freeze({
  clear: "ясно", overcast: "пасмурно", fog: "туман", dense_fog: "густой туман", rain: "дождь",
  heavy_rain: "ливень", thunderstorm: "гроза", snow: "снегопад", heavy_snow: "сильный снегопад",
});

const COMMS_WEATHER_ALIASES = Object.freeze({
  clear: "clear", fair: "clear", sunny: "clear", "ясно": "clear", "ясная": "clear", "солнечно": "clear",
  overcast: "overcast", cloudy: "overcast", clouds: "overcast", "пасмурно": "overcast", "облачно": "overcast", "облачность": "overcast",
  fog: "fog", mist: "fog", haze: "fog", "туман": "fog", "дымка": "fog",
  dense_fog: "dense_fog", thick_fog: "dense_fog", heavy_fog: "dense_fog", "густой туман": "dense_fog", "плотный туман": "dense_fog", "сильный туман": "dense_fog",
  rain: "rain", light_rain: "rain", drizzle: "rain", "дождь": "rain", "небольшой дождь": "rain", "морось": "rain",
  heavy_rain: "heavy_rain", downpour: "heavy_rain", "ливень": "heavy_rain", "сильный дождь": "heavy_rain", "проливной дождь": "heavy_rain",
  storm: "thunderstorm", thunderstorm: "thunderstorm", thunder: "thunderstorm", squall: "thunderstorm",
  "гроза": "thunderstorm", "шторм": "thunderstorm", "буря": "thunderstorm", "гроза с ливнем": "thunderstorm",
  snow: "snow", snowfall: "snow", light_snow: "snow", "снег": "snow", "снегопад": "snow",
  heavy_snow: "heavy_snow", wet_snow: "heavy_snow", blizzard: "heavy_snow", snowstorm: "heavy_snow", sleet: "heavy_snow",
  "сильный снегопад": "heavy_snow", "мокрый снег": "heavy_snow", "мокрый снегопад": "heavy_snow", "метель": "heavy_snow", "сильный снег": "heavy_snow",
});

function weatherToken(v) {
  return String(v ?? "").toLowerCase().trim().replace(/[\s-]+/g, "_");
}

function lookupWeather(v) {
  if (v === undefined || v === null) return null;
  const raw = String(v).toLowerCase().trim().replace(/\s+/g, " ");
  if (COMMS_WEATHER_ALIASES[raw]) return COMMS_WEATHER_ALIASES[raw];
  const tok = weatherToken(v);
  if (COMMS_WEATHER_ALIASES[tok]) return COMMS_WEATHER_ALIASES[tok];
  const spaced = tok.replace(/_/g, " ");
  return COMMS_WEATHER_ALIASES[spaced] ?? null;
}

/** Приводит погоду (строка, русское название или объект) к каноническому ключу; неизвестное → clear. */
export function normalizeCommsWeather(weather) {
  if (weather === undefined || weather === null) return "clear";
  if (typeof weather === "object") {
    if (weather.thunderstorm === true || weather.storm === true) return "thunderstorm";
    const cands = [weather.condition, weather.weather, weather.kind, weather.type, weather.precipitation];
    for (const c of cands) {
      if (c === undefined || c === null || typeof c === "object") continue;
      const k = lookupWeather(c);
      if (k) {
        // «дождь» + признак грозы → гроза; «снег» + мокрый → сильный/мокрый снегопад
        if (k === "snow" && (weather.wet === true || weather.wetSnow === true)) return "heavy_snow";
        return k;
      }
    }
    if (typeof weather.precipitation === "object" && weather.precipitation) return normalizeCommsWeather(weather.precipitation);
    return "clear";
  }
  return lookupWeather(weather) ?? "clear";
}

const BAND_LABELS_RU = Object.freeze({ satcom: "SATCOM (Ku/Ka)", hf: "КВ (HF)", vhf: "УКВ (VHF)", uhf: "ДЦВ (UHF)", vhf_uhf: "УКВ/ДЦВ (VHF/UHF)" });

/**
 * Диапазон/класс радиостанции для погодной модели: "satcom" | "hf" | "vhf" | "uhf" | "vhf_uhf".
 * Принимает профиль справочника, нормализованное описание getRadioSpec, id-строку или { band, type, id, name, freqMHz }.
 */
export function resolveRadioBand(radio, options = {}) {
  if (radio === undefined || radio === null) return "vhf_uhf";
  if (typeof radio === "string") {
    const k = radio.trim().toLowerCase();
    if (/satcom|starlink|спутник|ku|ka/.test(k) && !/кв/.test(k)) return "satcom";
    if (/^(hf|кв)$/.test(k) || /\bhf\b|кв[- ]|коротковолн/.test(k)) return "hf";
    if (/^(uhf|дцв)$/.test(k)) return "uhf";
    if (/^(vhf|укв)$/.test(k)) return "vhf";
    const spec = getRadioSpec(radio, options);
    return resolveRadioBand({ ...spec, id: spec.id, name: spec.name }, options);
  }
  const textBand = [radio.band, radio.bandClass, radio.radioBand, radio.frequencyBand].filter((x) => typeof x === "string").join(" ").toLowerCase();
  if (textBand) {
    if (/sat|ku|ka|спутник/.test(textBand)) return "satcom";
    if (/(^|[^a-z])hf([^a-z]|$)|кв/.test(textBand)) return "hf";
    if (/vhf.*uhf|uhf.*vhf|укв.*дцв/.test(textBand)) return "vhf_uhf";
    if (/uhf|дцв/.test(textBand)) return "uhf";
    if (/vhf|укв/.test(textBand)) return "vhf";
  }
  const text = [radio.id, radio.name, radio.type, radio.model, radio.standard].filter(Boolean).join(" ").toLowerCase();
  if (/satcom|starlink|спутник|ku-band|ka-band/.test(text)) return "satcom";
  let bands = radio.frequencyBandsMHz ?? radio.bandsMHz ?? null;
  if ((!bands || !bands.length) && typeof radio.freqMHz === "number") bands = [[radio.freqMHz, radio.freqMHz]];
  if ((!bands || !bands.length) && typeof radio.frequencyMHz === "number") bands = [[radio.frequencyMHz, radio.frequencyMHz]];
  if (/\bhf\b|кв\b|коротковолн/.test(text) && (!bands || !bands.length)) return "hf";
  if (bands && bands.length) {
    const lo = Math.min(...bands.map((b) => (Array.isArray(b) ? b[0] : b)));
    const hi = Math.max(...bands.map((b) => (Array.isArray(b) ? b[1] : b)));
    if (lo >= 3000) return "satcom";
    if (hi <= 30) return "hf";
    if (hi <= 300) return "vhf";
    if (lo >= 300) return "uhf";
    return "vhf_uhf";
  }
  if (radio.radioClass === "satcom" || radio.radioClass === "hf") return radio.radioClass;
  if (/\bhf\b|кв\b|коротковолн/.test(text)) return "hf";
  return "vhf_uhf";
}

// Погодное ослабление по диапазонам: [ослабление, дБ] и доля дополнительных шумов (0..1).
// SATCOM Ku/Ka — дождевое ослабление (rain fade); УКВ/ДЦВ — умеренное ослабление в осадках и тумане,
// рост атмосферных помех в грозу; КВ — устойчив к осадкам/туману, но резкий всплеск разрядных помех в грозу.
const WEATHER_BAND_TABLE = Object.freeze({
  satcom: Object.freeze({
    clear: [0, 0], overcast: [0.1, 0], fog: [0.2, 0], dense_fog: [0.4, 0.01], rain: [3, 0.03],
    heavy_rain: [10, 0.08], thunderstorm: [12, 0.12], snow: [2.5, 0.02], heavy_snow: [8, 0.06],
  }),
  hf: Object.freeze({
    clear: [0, 0], overcast: [0, 0], fog: [0, 0], dense_fog: [0.1, 0], rain: [0.1, 0.01],
    heavy_rain: [0.3, 0.02], thunderstorm: [6, 0.6], snow: [0.1, 0.01], heavy_snow: [0.2, 0.02],
  }),
  vhf: Object.freeze({
    clear: [0, 0], overcast: [0.1, 0], fog: [0.4, 0.01], dense_fog: [1.5, 0.04], rain: [1.2, 0.03],
    heavy_rain: [2.8, 0.06], thunderstorm: [4, 0.28], snow: [1.2, 0.03], heavy_snow: [2.4, 0.05],
  }),
  uhf: Object.freeze({
    clear: [0, 0], overcast: [0.1, 0], fog: [0.6, 0.01], dense_fog: [2, 0.05], rain: [1.8, 0.04],
    heavy_rain: [3.6, 0.08], thunderstorm: [4.5, 0.3], snow: [1.6, 0.04], heavy_snow: [3, 0.06],
  }),
  vhf_uhf: Object.freeze({
    clear: [0, 0], overcast: [0.1, 0], fog: [0.5, 0.01], dense_fog: [1.8, 0.045], rain: [1.5, 0.035],
    heavy_rain: [3.2, 0.07], thunderstorm: [4.2, 0.29], snow: [1.4, 0.035], heavy_snow: [2.7, 0.055],
  }),
});

/**
 * Погодное ослабление радиосвязи для радиостанции.
 * Возвращает { weatherKey, weatherLabel, band, bandLabel, attenuationDb, rangeMultiplier, qualityPenalty,
 *   noiseFactor, factor, summaryRu }. При ясной/неизвестной погоде ослабления нет
 *   (rangeMultiplier 1, qualityPenalty 0, attenuationDb 0, factor 1).
 */
export function computeWeatherCommsAttenuation(radio, weather) {
  const weatherKey = normalizeCommsWeather(weather);
  const band = resolveRadioBand(radio);
  const [attenuationDb, noise] = (WEATHER_BAND_TABLE[band] ?? WEATHER_BAND_TABLE.vhf_uhf)[weatherKey] ?? [0, 0];
  // Мощность ~ дальность^2 для наземной связи; спутниковая трасса почти фиксированной длины,
  // поэтому дождевое ослабление бьёт по запасу линии напрямую.
  const rangeExp = band === "satcom" ? 10 : 20;
  const rangeMultiplier = Math.pow(10, -attenuationDb / rangeExp);
  const noiseFactor = clamp(noise, 0, 1);
  const factor = clamp(rangeMultiplier * (1 - noiseFactor), 0, 1);
  const qualityPenalty = r3(1 - factor);
  const weatherLabel = COMMS_WEATHER_LABELS_RU[weatherKey];
  const bandLabel = BAND_LABELS_RU[band] ?? band;
  let summaryRu;
  if (attenuationDb === 0 && noiseFactor === 0) summaryRu = "погода «" + weatherLabel + "» не влияет на связь " + bandLabel;
  else if (band === "hf" && weatherKey === "thunderstorm") summaryRu = "гроза: резкий рост атмосферных разрядных помех на КВ (" + bandLabel + ")";
  else if (band === "satcom" && attenuationDb >= 6) summaryRu = "погода «" + weatherLabel + "»: сильное дождевое ослабление спутниковой линии " + bandLabel + " (" + r1(attenuationDb) + " дБ)";
  else summaryRu = "погода «" + weatherLabel + "»: ослабление связи " + bandLabel + " " + r1(attenuationDb) + " дБ, дальность ×" + r3(rangeMultiplier);
  return {
    weatherKey,
    weatherLabel,
    band,
    bandLabel,
    attenuationDb: r1(attenuationDb),
    rangeMultiplier: r3(rangeMultiplier),
    qualityPenalty,
    noiseFactor: r3(noiseFactor),
    factor: r3(factor),
    summaryRu,
  };
}

/** Худшее из погодных ослаблений двух концов линии. */
function linkWeatherAttenuation(radioA, radioB, weather) {
  const a = computeWeatherCommsAttenuation(radioA, weather);
  const b = computeWeatherCommsAttenuation(radioB, weather);
  if (b.weatherKey === a.weatherKey && b.factor < a.factor) return b;
  return a;
}

/** Погода из options / env / вложенных world|env|state. */
function weatherFromContext(env, options) {
  const pick = (o) => (o && typeof o === "object" ? (o.weather ?? o.weatherCondition ?? o.world?.weather ?? o.env?.weather ?? o.state?.weather) : undefined);
  if (options && options.weather !== undefined && options.weather !== null) return options.weather;
  const e = pick(env);
  if (e !== undefined && e !== null) return e;
  const o = pick(options);
  return o ?? null;
}

// ------------------------------------------------------------------ прямая линия

/**
 * Прямая линия связи между двумя узлами.
 * Возвращает { status: "good"|"degraded"|"lost", quality 0..1, distanceM, los, jamming, reasons }.
 */
export function evaluateDirectLink(a, b, env = {}, options = {}) {
  return withBattleFrame({ contexts: [options, env], active: getActiveAoGridFrame(), sources: [a, b, env, options, options?.jammers, options?.hq, options?.relays, env?.jammers] }, () => evaluateDirectLinkWithBattleFrame(a, b, env, options));
}

function evaluateDirectLinkWithBattleFrame(a, b, env = {}, options = {}) {
  const radioA = options.radioA ?? resolveUnitRadio(a, options);
  const radioB = options.radioB ?? resolveUnitRadio(b, options);
  const A = toMetricPosition(a);
  const B = toMetricPosition(b);
  const D = distanceMeters(A, B);
  let rangeM = Math.min(radioA.rangeM, radioB.rangeM);
  let maxRangeM = Math.min(radioA.maxRangeM, radioB.maxRangeM);
  if (isAirborne(a) || isAirborne(b)) {
    const mul = options.airborneRangeMultiplier ?? 1.8;
    rangeM *= mul;
    maxRangeM *= mul;
  }
  const reasons = [];
  const weatherAttenuation = linkWeatherAttenuation(radioA, radioB, weatherFromContext(env, options));
  const nominalRangeM = rangeM;
  const nominalMaxRangeM = maxRangeM;
  rangeM *= weatherAttenuation.rangeMultiplier;
  maxRangeM *= weatherAttenuation.rangeMultiplier;
  let quality = 0;
  if (D <= rangeM) quality = 1 - 0.15 * (rangeM > 0 ? D / rangeM : 0);
  else if (D < maxRangeM) quality = 0.5 * (1 - (D - rangeM) / Math.max(1, maxRangeM - rangeM)) + 0.05;
  else { quality = 0; reasons.push(weatherAttenuation.rangeMultiplier < 1 && D < nominalMaxRangeM ? "вне предельной дальности радиосвязи с учётом погоды" : "вне предельной дальности радиосвязи"); }

  const terrainImmune = radioA.terrainImmune || radioB.terrainImmune;
  let los = { checked: false, clear: true, blocked: false, minClearanceM: null, blockedAtM: null };
  if (quality > 0 && !terrainImmune) {
    los = checkRadioLos(a, b, env, { ...options, radioA, radioB });
    if (los.blocked) {
      // Дифракция за складкой: связь резко слабеет; на малой дистанции остаётся неустойчивой.
      quality *= D <= rangeM * 0.35 ? 0.45 : 0.12;
      reasons.push("рельеф перекрывает радиотрассу (нет радио-LOS)");
    }
  } else if (terrainImmune) {
    los = { checked: false, clear: true, blocked: false, minClearanceM: null, blockedAtM: null, terrainImmune: true };
  }

  const jammers = options.jammers ?? env?.jammers ?? [];
  const jam = jammingOnLink(a, b, radioA, radioB, jammers, options);
  if (jam.effectiveLevel > 0) {
    quality *= 1 - jam.effectiveLevel;
    reasons.push("подавление РЭБ (уровень " + jam.effectiveLevel + ")");
  }
  if (jam.effectiveLevel >= 0.8) quality = Math.min(quality, 0.1);

  // Погодные потери запаса линии действуют и внутри номинальной дальности (дождь на Ku/Ka, помехи в грозу).
  if (weatherAttenuation.rangeMultiplier < 1) quality *= weatherAttenuation.rangeMultiplier;
  if (weatherAttenuation.noiseFactor > 0) quality *= 1 - weatherAttenuation.noiseFactor;
  if (weatherAttenuation.qualityPenalty > 0) reasons.push(weatherAttenuation.summaryRu);

  quality = clamp(quality, 0, 1);
  let status = quality >= 0.55 ? "good" : quality >= 0.22 ? "degraded" : "lost";
  if (jam.effectiveLevel >= 0.8) status = "lost";
  return {
    status,
    quality: r3(quality),
    distanceM: r1(D),
    rangeM: r1(nominalRangeM),
    maxRangeM: r1(nominalMaxRangeM),
    effectiveRangeM: r1(rangeM),
    effectiveMaxRangeM: r1(maxRangeM),
    radios: [radioA.id, radioB.id],
    weatherKey: weatherAttenuation.weatherKey,
    weatherLabel: weatherAttenuation.weatherLabel,
    weatherAttenuation,
    terrainImmune,
    los,
    jamming: jam,
    reasons,
    nocomm: status === "lost" || isEmconNode(a) || isEmconNode(b),
    nocommReason: (isEmconNode(a) || isEmconNode(b)) ? "emcon"
      : status !== "lost" ? null
      : jam.effectiveLevel >= 0.3 ? "ew"
      : (los.blocked && D <= maxRangeM) ? "terrain"
      : "range",
  };
}

// ------------------------------------------------------------------ сеть / ретрансляция

function nodeId(n, i) {
  return n.id ?? n.unitId ?? ("node_" + i);
}

function nodeAlive(n) {
  if (!n) return false;
  if (n.destroyed === true || n.alive === false || n.active === false) return false;
  if (Array.isArray(n.soldiers) && n.soldiers.length) {
    return n.soldiers.some((s) => s && s.alive !== false && s.dead !== true && s.statuses?.casualtyStatus !== "dead" && s.statuses?.consciousness !== "dead");
  }
  return true;
}

function isCommandNode(n) {
  if (n.isHq || n.isCommand || n.commandNode) return true;
  const text = [n.kind, n.type, n.role, n.echelon].filter(Boolean).join(" ");
  return HQ_RE.test(text);
}

/**
 * Оценка сети связи стороны: маршруты от КП через промежуточные подразделения,
 * ретрансляторы и воздушные ретрансляторы БпЛА (алгоритм поиска пути с максимальным «узким местом»).
 *
 * units — подразделения (+ state.hq можно передать через options.hq);
 * env — { elevationAt, terrain, obstacles, jammers };
 * options — { side, hq, relays, jammers, catalog, turn, previous }.
 * Возвращает сериализуемое состояние связи { turn, sides, units: {id: {...}}, logEntries }.
 */
export function evaluateCommsNetwork(units, env = {}, options = {}) {
  return withBattleFrame({ contexts: [options, env], active: getActiveAoGridFrame(), sources: [units, env, options, options?.jammers, options?.hq, options?.relays, env?.jammers] }, () => evaluateCommsNetworkWithBattleFrame(units, env, options));
}

function evaluateCommsNetworkWithBattleFrame(units, env = {}, options = {}) {
  const logEntries = [];
  const turn = options.turn ?? null;
  const hqExtra = (options.hq || []).map((h, i) => ({ ...h, id: h.id ?? ("hq_" + i), isHq: true }));
  const relayExtra = (options.relays || []).map((h, i) => ({ ...h, id: h.id ?? ("relay_" + i), isRelay: true }));
  const all = [...(units || []), ...hqExtra, ...relayExtra].filter((u) => u && nodeAlive(u));
  const jammers = options.jammers ?? env?.jammers ?? [];
  const weather = weatherFromContext(env, options);
  const weatherKey = normalizeCommsWeather(weather);
  const result = {
    version: COMMS_EW_VERSION, turn, units: {}, sides: {}, logEntries,
    weatherKey, weatherLabel: COMMS_WEATHER_LABELS_RU[weatherKey],
  };
  const sides = options.side ? [sideGroup(options.side)] : [...new Set(all.map((u) => sideGroup(u.side)).filter(Boolean))];

  for (const side of sides) {
    const nodes = all.filter((u) => sideGroup(u.side) === side || (u.side === undefined && side === sides[0]));
    const ids = nodes.map((n, i) => nodeId(n, i));
    const radios = nodes.map((n) => resolveUnitRadio(n, options));
    const commands = nodes.map((n, i) => i).filter((i) => isCommandNode(nodes[i]));
    const links = new Map();
    const linkOf = (i, j) => {
      const key = i < j ? i + "|" + j : j + "|" + i;
      if (!links.has(key)) {
        links.set(key, evaluateDirectLink(nodes[i], nodes[j], env, { ...options, jammers, weather, radioA: radios[i], radioB: radios[j] }));
      }
      return links.get(key);
    };
    const sideInfo = { commandNodes: commands.map((i) => ids[i]), implicit: commands.length === 0, relaysUsed: [] };
    result.sides[side] = sideInfo;

    // Лучший путь: максимизируем минимальное качество на маршруте, затем минимум хопов.
    const best = nodes.map(() => ({ q: -1, hops: Infinity, prev: -1, root: -1 }));
    if (commands.length === 0) {
      nodes.forEach((n, i) => { best[i] = { q: 1, hops: 0, prev: -1, root: i }; });
    } else {
      for (const c of commands) best[c] = { q: 1, hops: 0, prev: -1, root: c };
      const done = new Set();
      for (;;) {
        let u = -1;
        for (let i = 0; i < nodes.length; i++) {
          if (done.has(i) || best[i].q < 0) continue;
          if (u === -1 || best[i].q > best[u].q + 1e-12 || (Math.abs(best[i].q - best[u].q) <= 1e-12 && best[i].hops < best[u].hops)) u = i;
        }
        if (u === -1) break;
        done.add(u);
        for (let v = 0; v < nodes.length; v++) {
          if (v === u || done.has(v)) continue;
          // Ретранслировать может любой дружественный узел; промежуточный узел должен быть достижим.
          const link = linkOf(u, v);
          if (link.status === "lost") continue;
          const q = Math.min(best[u].q, link.quality);
          const hops = best[u].hops + 1;
          if (q > best[v].q + 1e-12 || (Math.abs(q - best[v].q) <= 1e-12 && hops < best[v].hops)) {
            best[v] = { q, hops, prev: u, root: best[u].root };
          }
        }
      }
    }

    nodes.forEach((n, i) => {
      const b = best[i];
      const routeIdx = [];
      if (b.q >= 0) {
        let cur = i;
        let guard = 0;
        while (cur !== -1 && guard++ < nodes.length + 1) { routeIdx.unshift(cur); cur = best[cur].prev; }
      }
      const route = routeIdx.map((k) => ids[k]);
      const hopLinks = [];
      for (let k = 0; k + 1 < routeIdx.length; k++) hopLinks.push(linkOf(routeIdx[k], routeIdx[k + 1]));
      const quality = b.q < 0 ? 0 : b.q;
      let status = b.q < 0 ? "lost" : quality >= 0.55 ? "ok" : quality >= 0.22 ? "degraded" : "lost";
      if (status === "lost") route.length = 0;
      const relays = routeIdx.slice(1, -1).map((k) => ids[k]);
      for (const r of relays) if (!sideInfo.relaysUsed.includes(r)) sideInfo.relaysUsed.push(r);
      const direct = commands.length && !commands.includes(i)
        ? commands.map((c) => linkOf(c, i)).sort((x, y) => y.quality - x.quality)[0]
        : null;
      const jammed = hopLinks.some((l) => l.jamming.effectiveLevel >= 0.3) || Boolean(direct && direct.jamming.effectiveLevel >= 0.3 && status !== "ok");
      // Погодное ослабление: худший участок маршрута (или лучшая прямая линия до КП, если маршрута нет).
      const wxLinks = hopLinks.length ? hopLinks : (direct ? [direct] : []);
      let wx = wxLinks.length ? wxLinks[0].weatherAttenuation : computeWeatherCommsAttenuation(radios[i], weather);
      for (const l of wxLinks) if (l.weatherAttenuation.factor < wx.factor) wx = l.weatherAttenuation;
      const weatherAffected = wx.qualityPenalty > 0 && !commands.includes(i) && commands.length > 0
        && (status !== "ok" || wxLinks.some((l) => l.status !== "good"));
      const pos = toMetricPosition(n);
      const entry = {
        unitId: ids[i],
        side,
        name: n.name ?? ids[i],
        status,
        quality: r3(quality),
        route: status === "lost" ? [] : route,
        hops: status === "lost" ? null : Math.max(0, route.length - 1),
        relayed: status !== "lost" && relays.length > 0,
        relays: status === "lost" ? [] : relays,
        hqId: status === "lost" || commands.length === 0 ? (commands.length === 0 ? ids[i] : null) : ids[b.root],
        implicit: commands.length === 0,
        isCommand: commands.includes(i),
        radioId: radios[i].id,
        radioName: radios[i].name,
        jammed,
        directStatus: direct ? direct.status : null,
        directDistanceM: direct ? direct.distanceM : null,
        hopLinks: hopLinks.map((l, k) => ({ from: route[k], to: route[k + 1], status: l.status, quality: l.quality, distanceM: l.distanceM, losBlocked: l.los.blocked, jamLevel: l.jamming.effectiveLevel, weatherLabel: l.weatherLabel, weatherFactor: l.weatherAttenuation.factor })),
        reportDelayTurns: getReportDelayTurns(status),
        mgrs: mgrsOf(pos),
        reasons: status === "lost" ? (direct ? [...direct.reasons] : ["нет маршрута связи до КП"]) : [],
        weatherKey: wx.weatherKey,
        weatherLabel: wx.weatherLabel,
        weatherAttenuation: wx,
        weatherAffected,
      };
      if (weatherAffected && !entry.reasons.some((x) => x === wx.summaryRu)) entry.reasons.push(wx.summaryRu);
      if (status === "lost" && entry.reasons.length === 0) entry.reasons.push("нет маршрута связи до КП");
      if (isEmconNode(n) && !commands.includes(i) && entry.status !== "lost") {
        // Режим радиомолчания (EMCON): подразделение не выходит в эфир — связи с КП нет.
        entry.status = "lost";
        entry.quality = 0;
        entry.route = [];
        entry.hops = null;
        entry.relayed = false;
        entry.relays = [];
        entry.hqId = commands.length === 0 ? ids[i] : null;
        entry.reportDelayTurns = getReportDelayTurns("lost");
        entry.reasons = [...entry.reasons, "режим радиомолчания (EMCON)"];
      }
      Object.assign(entry, classifyNocomm(entry, n, nodes, commands, linkOf, i));
      result.units[ids[i]] = entry;
    });

    // Журнал изменений.
    const prev = options.previous?.units ?? null;
    for (const i of nodes.map((_, k) => k)) {
      const e = result.units[ids[i]];
      const label = e.name + " (" + sideRu(side) + ")";
      const p = prev ? prev[ids[i]] : null;
      const prevStatus = p ? normalizeStatus(p.status) : null;
      if (e.implicit) continue;
      if (prevStatus && prevStatus !== e.status) {
        if (e.status === "lost") {
          logEntries.push({ turn, unitId: e.unitId, side, category: "связь", text: label + ": связь с КП потеряна — новые приказы не доходят, выполняется последний приказ / SOP." });
        } else if (prevStatus === "lost") {
          logEntries.push({ turn, unitId: e.unitId, side, category: "связь", text: label + ": связь с КП восстановлена (" + (e.status === "ok" ? "устойчивая" : "неустойчивая") + (e.relayed ? ", через ретрансляцию: " + e.relays.join(" → ") : "") + ")." });
        } else {
          logEntries.push({ turn, unitId: e.unitId, side, category: "связь", text: label + ": связь с КП стала " + (e.status === "ok" ? "устойчивой" : "неустойчивой") + "." });
        }
      } else if (!prevStatus && e.status === "lost" && !e.isCommand) {
        logEntries.push({ turn, unitId: e.unitId, side, category: "связь", text: label + ": связи с КП нет — новые приказы не доходят, выполняется последний приказ / SOP." });
      }
      if (e.relayed && (!p || !p.relayed)) {
        const via = e.relays.map((r) => result.units[r]?.name ?? r).join(", ");
        logEntries.push({ turn, unitId: e.unitId, side, category: "ретрансляция", text: label + ": связь с КП через ретрансляцию (" + via + "), участков: " + e.hops + "." });
      }
      if (e.jammed && (!p || !p.jammed)) {
        logEntries.push({ turn, unitId: e.unitId, side, category: "РЭБ", text: label + ": радиосвязь подавляется средствами РЭБ противника" + (e.status === "lost" ? " — связь сорвана." : " — связь неустойчива.") });
      }
      if (e.weatherAffected && (!p || !p.weatherAffected || p.weatherKey !== e.weatherKey)) {
        const effect = e.status === "lost" ? "связь с КП сорвана, новые приказы не доходят" : e.status === "degraded" ? "связь с КП неустойчива, донесения и приказы задерживаются" : "качество связи с КП снижено";
        logEntries.push({ turn, unitId: e.unitId, side, category: "погода", text: label + ": погода «" + e.weatherLabel + "» ослабляет радиосвязь (" + e.weatherAttenuation.bandLabel + ") — " + effect + "." });
      }
    }
  }
  return result;
}

/** Оценка связи по состоянию партии turn_engine (state.units + state.hq). */
export function evaluateStateComms(state, env = {}, options = {}) {
  return withBattleFrame({ contexts: [options, env, state], active: getActiveAoGridFrame(), sources: [state, env?.jammers] }, () => evaluateStateCommsWithBattleFrame(state, env, options));
}

function evaluateStateCommsWithBattleFrame(state, env = {}, options = {}) {
  const mergedEnv = { ...(env || {}) };
  if (!mergedEnv.elevationAt && !mergedEnv.terrain && state?.terrain && typeof state.terrain === "object" && !Array.isArray(state.terrain)) {
    mergedEnv.terrain = state.terrain;
  }
  if (!mergedEnv.jammers && Array.isArray(state?.ewJammers)) mergedEnv.jammers = state.ewJammers;
  if (mergedEnv.weather === undefined && options.weather === undefined && state?.weather !== undefined && state?.weather !== null) mergedEnv.weather = state.weather;
  return evaluateCommsNetwork(state?.units || [], mergedEnv, {
    ...options,
    hq: options.hq ?? state?.hq ?? [],
    turn: options.turn ?? state?.turn ?? null,
    previous: options.previous ?? state?.commsNetwork ?? null,
  });
}

/**
 * Записывает результат сети связи в подразделения состояния (совместимо с turn_engine:
 * u.comms.status ∈ "ok" | "degraded" | "lost"). Возвращает logEntries.
 */
export function applyCommsToState(state, commsState) {
  const logs = [];
  for (const u of state?.units || []) {
    const e = commsState?.units?.[u.id];
    if (!e) continue;
    u.comms = {
      ...(u.comms || {}),
      status: e.status,
      linked: e.status !== "lost",
      hqId: e.hqId,
      distanceM: e.directDistanceM,
      implicit: e.implicit,
      quality: e.quality,
      route: [...e.route],
      hops: e.hops,
      relayed: e.relayed,
      jammed: e.jammed,
      radioId: e.radioId,
      reportDelayTurns: e.reportDelayTurns,
    };
  }
  if (state && commsState) state.commsNetwork = clone({ ...commsState, logEntries: [] });
  for (const l of commsState?.logEntries || []) {
    logs.push(l);
    if (state && Array.isArray(state.log)) state.log.push({ turn: state.turn, phase: "comms", ...l });
  }
  return logs;
}

// ------------------------------------------------------------------ приказы

function commsEntryFor(unit, commsState) {
  if (!commsState) return null;
  if (typeof commsState === "string") return { status: commsState };
  const id = typeof unit === "string" ? unit : unit?.id ?? unit?.unitId;
  if (commsState.units && !Array.isArray(commsState.units) && id !== undefined && commsState.units[id]) return commsState.units[id];
  if (Array.isArray(commsState.units) && id !== undefined) {
    const f = commsState.units.find((x) => (x.unitId ?? x.id) === id);
    if (f) return f;
  }
  if (commsState.byUnitId && id !== undefined && commsState.byUnitId[id]) return commsState.byUnitId[id];
  if (id !== undefined && commsState[id] && typeof commsState[id] === "object" && commsState[id].status) return commsState[id];
  if (typeof commsState.status === "string" && !commsState.units) return commsState;
  return null;
}

/**
 * Может ли подразделение получить НОВЫЙ приказ игрока.
 * При потере связи — строго { allowed: false }: подразделение продолжает выполнять прежний приказ / SOP.
 */
export function canReceiveNewOrder(unit, commsState) {
  const entry = commsEntryFor(unit, commsState);
  const raw = entry?.status ?? (typeof unit === "object" ? unit?.comms?.status : undefined) ?? "ok";
  const status = normalizeStatus(raw) ?? "ok";
  const name = typeof unit === "object" ? (unit?.name ?? unit?.id ?? "подразделение") : String(unit);
  if (status === "lost") {
    return {
      allowed: false,
      status,
      reason: name + ": связь с КП потеряна — новый приказ не может быть доведён; подразделение продолжает выполнять последний полученный приказ / SOP.",
    };
  }
  if (status === "degraded") {
    return { allowed: true, status, reason: name + ": связь неустойчивая — приказ будет доведён с задержкой и возможными повторами." };
  }
  return { allowed: true, status: "ok", reason: name + ": связь с КП устойчивая — приказ доводится без задержки." };
}

/**
 * Попытка отдать приказ с учётом связи. При потере связи приказ отклоняется и пишется в журнал.
 * Не изменяет приказ подразделения при отказе.
 */
export function issueOrderWithCommsCheck(state, unitId, order, commsState, applyFn = null) {
  const unit = (state?.units || []).find((u) => u.id === unitId) ?? { id: unitId };
  const check = canReceiveNewOrder(unit, commsState ?? state?.commsNetwork ?? null);
  const logEntries = [];
  const cs = commsState ?? state?.commsNetwork ?? null;
  const entry = commsEntryFor(unit, cs);
  const wx = entry?.weatherAttenuation ?? null;
  const weatherLabel = entry?.weatherLabel ?? cs?.weatherLabel ?? null;
  const weatherNote = entry?.weatherAffected && weatherLabel ? " Причина: погода «" + weatherLabel + "» ослабляет радиосвязь" + (wx?.bandLabel ? " (" + wx.bandLabel + ")" : "") + "." : "";
  const wxOut = { weatherLabel, weatherAttenuation: wx ? clone(wx) : null };
  if (!check.allowed) {
    const rec = { turn: state?.turn ?? null, unitId, side: unit.side ?? null, category: "приказ", text: (unit.name ?? unitId) + ": новый приказ отклонён — нет связи с КП; выполняется прежний приказ / SOP." + weatherNote, details: { order: clone(order) ?? null } };
    logEntries.push(rec);
    if (state && Array.isArray(state.log)) state.log.push({ phase: "orders", ...rec });
    return { ok: false, allowed: false, unitId, reason: check.reason + weatherNote, status: check.status, ...wxOut, logEntries };
  }
  let applied = null;
  if (typeof applyFn === "function") applied = applyFn(state, unitId, order);
  if (entry?.weatherAffected && weatherLabel) {
    logEntries.push({ turn: state?.turn ?? null, unitId, side: unit.side ?? null, category: "погода", text: (unit.name ?? unitId) + ": погода «" + weatherLabel + "» ослабляет радиосвязь" + (check.status === "degraded" ? " — приказ доводится с задержкой." : ".") });
  }
  return { ok: true, allowed: true, unitId, reason: check.reason, status: check.status, delayed: check.status === "degraded", applied, ...wxOut, logEntries };
}

// ------------------------------------------------------------------ донесения: Actual vs Known

export function getReportDelayTurns(statusOrEntry) {
  const s = normalizeStatus(typeof statusOrEntry === "object" && statusOrEntry ? statusOrEntry.status : statusOrEntry) ?? "ok";
  if (s === "lost") return null;
  if (s === "degraded") return 1;
  return 0;
}

export function createReportQueue() {
  return { pending: [], known: {}, delivered: [], seq: 0 };
}

function unitSnapshot(u) {
  return {
    unitId: u.id,
    side: u.side ?? null,
    position: clone(u.position ?? null),
    mgrs: u.mgrs ?? null,
    morale: u.morale ?? null,
    suppression: u.suppression ?? null,
    moraleState: u.moraleState ?? null,
    soldiersAlive: Array.isArray(u.soldiers) ? u.soldiers.filter((s) => s && s.alive !== false && s.statuses?.casualtyStatus !== "dead").length : null,
  };
}

/**
 * Ставит донесение подразделения в очередь. Задержка зависит от статуса связи на момент отправки;
 * при потере связи донесение ждёт восстановления.
 */
export function enqueueReport(queue, unit, commsState, turn, payload = null) {
  const entry = commsEntryFor(unit, commsState);
  const status = normalizeStatus(entry?.status ?? unit?.comms?.status) ?? "ok";
  const delay = getReportDelayTurns(status);
  queue.seq = (queue.seq ?? 0) + 1;
  const rep = {
    id: "rep_" + queue.seq,
    unitId: unit.id ?? unit.unitId,
    side: unit.side ?? null,
    sentTurn: turn,
    statusAtSend: status,
    deliverTurn: delay === null ? null : turn + delay,
    payload: payload !== null ? clone(payload) : unitSnapshot(unit),
  };
  queue.pending.push(rep);
  return clone(rep);
}

/** Доставляет дозревшие донесения. Донесения подразделений без связи ждут восстановления связи. */
export function deliverDueReports(queue, turn, commsState = null) {
  const deliveredNow = [];
  const still = [];
  const pending = [...queue.pending].sort((a, b) => a.sentTurn - b.sentTurn || a.id.localeCompare(b.id));
  for (const rep of pending) {
    let cur = rep.statusAtSend;
    if (commsState) {
      const e = commsEntryFor(rep.unitId, commsState);
      if (e) cur = normalizeStatus(e.status) ?? cur;
    }
    let deliverTurn = rep.deliverTurn;
    if (deliverTurn === null && cur !== "lost") deliverTurn = turn + (cur === "degraded" ? 1 : 0);
    if (cur === "lost" || deliverTurn === null || deliverTurn > turn) {
      still.push({ ...rep, deliverTurn: cur === "lost" ? null : deliverTurn });
      continue;
    }
    const d = { ...rep, deliverTurn, deliveredTurn: turn, ageTurns: turn - rep.sentTurn };
    deliveredNow.push(d);
    const prev = queue.known[rep.unitId];
    if (!prev || prev.sentTurn <= rep.sentTurn) queue.known[rep.unitId] = clone(d);
  }
  queue.pending = still;
  queue.delivered.push(...deliveredNow.map(clone));
  return deliveredNow.map(clone);
}

/** Известная командованию картина (Known) против фактической (Actual). */
export function buildKnownStateSnapshot(queue, actualState, turn = null) {
  const now = turn ?? actualState?.turn ?? null;
  const units = [];
  for (const u of actualState?.units || []) {
    const k = queue?.known?.[u.id] ?? null;
    const actual = unitSnapshot(u);
    units.push({
      unitId: u.id,
      actual,
      known: k ? clone(k.payload) : null,
      knownAsOfTurn: k ? k.sentTurn : null,
      staleTurns: k && now !== null ? now - k.sentTurn : null,
      pendingReports: (queue?.pending || []).filter((p) => p.unitId === u.id).length,
    });
  }
  return { turn: now, units };
}


// ------------------------------------------------------------------ Блок 3A: глушение GNSS, OECM по наземным РЛС, причины NOCOMM, буфер донесений

export const NOGNSS_TAG = "NOGNSS";
export const NOCOMM_REASONS = Object.freeze(["ew", "terrain", "range", "emcon"]);

const GNSS_BANDS_MHZ = Object.freeze([[1164, 1300], [1559, 1610]]);
const GNSS_BASE_NAV_ERROR_M = 5;
const GNSS_MAX_NAV_ERROR_M = 150;
const GNSS_CEP_MULTIPLIER_MAX = 8;

function jammerTargets(raw, options) {
  const cat = catalogOf(options);
  const id = raw?.typeId ?? raw?.jammerId ?? raw?.systemId ?? raw?.specId;
  const spec = id ? (cat.ew || []).find((e) => e.id === id) : null;
  return raw?.targets ?? spec?.targets ?? [];
}

function isGnssJammer(raw, options) {
  if (!raw || typeof raw !== "object") return false;
  if (raw.gnssJammer === true || raw.gnss === true || raw.kind === "gnss_jammer" || raw.role === "gnss") return true;
  const targets = jammerTargets(raw, options).map((t) => String(t).toLowerCase());
  if (targets.some((t) => t === "gnss" || t === "uav_nav" || t === "gps" || t === "glonass")) return true;
  const bands = raw.frequencyBandsMHz ?? raw.bandsMHz;
  if (Array.isArray(bands) && bands.length && targets.length === 0) {
    return bands.every(([a, b]) => GNSS_BANDS_MHZ.some(([g0, g1]) => a >= g0 - 50 && b <= g1 + 50));
  }
  return false;
}

function jammerEmitting(raw) {
  if (!raw) return false;
  if (raw.active === false || raw.emitting === false || raw.destroyed === true || raw.alive === false) return false;
  return true;
}

function positionOfAny(p) {
  if (p && typeof p === "object" && p.position === undefined && p.pos === undefined && p.mgrs === undefined
      && typeof p.x !== "number" && typeof p.eastingM !== "number" && typeof p.easting !== "number" && typeof p.lat !== "number" && p.utm) return p.utm;
  return p;
}

/**
 * Глушение GNSS (GPS/ГЛОНАСС) в точке или для подразделения/БпЛА.
 * posOrUnit — позиция (MGRS, {x,y}, {lat,lon}...) либо объект с position.
 * jammers — список средств РЭБ; учитываются активные глушилки GNSS (targets: gnss / uav_nav или gnssJammer: true).
 * Возвращает { nognss, tag, jammingStrength, degradation, cepMultiplier, navErrorM, affectingJammerIds, emitters }.
 * emitters — глушилки GNSS как излучающие источники для РТР (activeEmission: true у работающих).
 */
export function evaluateGnssJamming(posOrUnit, jammers = [], options = {}) {
  return withBattleFrame({ contexts: [options], active: getActiveAoGridFrame(), sources: [posOrUnit, jammers, options, options?.jammers, options?.hq, options?.relays] }, () => evaluateGnssJammingWithBattleFrame(posOrUnit, jammers, options));
}

function evaluateGnssJammingWithBattleFrame(posOrUnit, jammers = [], options = {}) {
  const P = toMetricPosition(positionOfAny(posOrUnit));
  const threshold = typeof options.threshold === "number" ? options.threshold : 0.3;
  let strength = 0;
  const affecting = [];
  const emitters = [];
  for (const raw of jammers || []) {
    if (!isGnssJammer(raw, options)) continue;
    const jam = jammerSpec(raw, options);
    const emitting = jammerEmitting(raw);
    emitters.push({
      id: jam.id, name: jam.name, side: jam.side, position: clone(raw.position ?? raw.pos ?? raw.mgrs ?? null),
      mgrs: mgrsOf(jam.position), kind: "ew", emitterType: "gnss_jammer", category: "gnss_jammer",
      activeEmission: emitting, emitting, sigintDetectable: emitting,
      powerW: jam.powerW, emissionPowerW: jam.powerW, rfSignature: r3(clamp(Math.sqrt(jam.powerW / 300), 0.2, 2)),
      frequencyBandsMHz: clone(jam.bands), radiusM: jam.radiusM, targets: ["gnss"],
    });
    if (!emitting) continue;
    const d = distanceMeters(P, jam.position);
    const radiusM = typeof raw.gnssRadiusM === "number" ? raw.gnssRadiusM : jam.radiusM;
    if (d > radiusM) continue;
    const falloff = 1 - 0.5 * (d / Math.max(1, radiusM));
    const powerFactor = clamp(Math.sqrt(jam.powerW / 300), 0.4, 1.5);
    const lvl = clamp(falloff * powerFactor, 0, 1);
    strength = 1 - (1 - strength) * (1 - lvl);
    affecting.push({ id: jam.id, distanceM: r1(d), level: r3(lvl) });
  }
  const degradation = clamp(strength, 0, 1);
  const nognss = degradation >= threshold && affecting.length > 0;
  const cepMultiplier = nognss ? r3(1 + (GNSS_CEP_MULTIPLIER_MAX - 1) * degradation) : 1;
  const navErrorM = nognss ? r1(GNSS_BASE_NAV_ERROR_M + (GNSS_MAX_NAV_ERROR_M - GNSS_BASE_NAV_ERROR_M) * degradation) : GNSS_BASE_NAV_ERROR_M;
  return {
    nognss,
    tag: nognss ? NOGNSS_TAG : null,
    navStatus: nognss ? NOGNSS_TAG : "gnss_ok",
    jammingStrength: r3(degradation),
    degradation: r3(degradation),
    cepMultiplier,
    navErrorM,
    baseNavErrorM: GNSS_BASE_NAV_ERROR_M,
    affectingJammerIds: affecting.map((a) => a.id),
    affecting,
    emitters,
    mgrs: mgrsOf(P),
  };
}

function isOecmJammer(raw) {
  if (!raw || typeof raw !== "object") return false;
  if (raw.oecm === false || raw.radarJammer === false) return false;
  if (raw.oecm === true || raw.radarJammer === true || raw.kind === "oecm" || raw.role === "oecm") return true;
  const targets = (raw.targets ?? []).map((t) => String(t).toLowerCase());
  if (targets.length && targets.every((t) => ["gnss", "uav_nav", "gps", "radio_fuzes"].includes(t))) return false;
  return true;
}

/** Активные излучающие средства РЭБ (глушилки GNSS и постановщики помех РЛС) как цели для РТР. */
export function listEwEmitters(jammers = [], options = {}) {
  return withBattleFrame({ contexts: [options], active: getActiveAoGridFrame(), sources: [jammers, options, options?.jammers, options?.hq, options?.relays] }, () => listEwEmittersWithBattleFrame(jammers, options));
}

function listEwEmittersWithBattleFrame(jammers = [], options = {}) {
  const out = [];
  for (const raw of jammers || []) {
    if (!raw || typeof raw !== "object") continue;
    const jam = jammerSpec(raw, options);
    const emitting = jammerEmitting(raw);
    const gnss = isGnssJammer(raw, options);
    const oecm = isOecmJammer(raw);
    out.push({
      id: jam.id, name: jam.name, side: jam.side, position: clone(raw.position ?? raw.pos ?? raw.mgrs ?? null),
      mgrs: mgrsOf(jam.position), kind: "ew",
      emitterType: gnss && !oecm ? "gnss_jammer" : oecm ? "radar_jammer" : "comms_jammer",
      gnssJammer: gnss, oecmJammer: oecm,
      activeEmission: emitting, emitting, sigintDetectable: emitting,
      powerW: jam.powerW, emissionPowerW: jam.powerW, rfSignature: r3(clamp(Math.sqrt(jam.powerW / 300), 0.2, 2)),
      frequencyBandsMHz: clone(jam.bands), radiusM: jam.radiusM,
    });
  }
  return out;
}

/** Наземные РЛС разведки: номинальная дальность обнаружения и сектор. */
export const GROUND_RADAR_PROFILES = Object.freeze({
  fara_vr: Object.freeze({ id: "fara_vr", nameRu: "РЛС «Фара-ВР»", detectionRangeM: 4000, sectorDeg: 90, bandsMHz: [[16000, 17000]] }),
  kredo_m1: Object.freeze({ id: "kredo_m1", nameRu: "РЛС «Кредо-М1»", detectionRangeM: 15000, sectorDeg: 180, bandsMHz: [[10000, 20000]] }),
  go12_radar: Object.freeze({ id: "go12_radar", nameRu: "РЛС GO12", detectionRangeM: 10000, sectorDeg: 360, bandsMHz: [[9000, 10000]] }),
  cbr: Object.freeze({ id: "cbr", nameRu: "контрбатарейная РЛС", detectionRangeM: 20000, sectorDeg: 90, bandsMHz: [[4000, 15000]] }),
});

const RADAR_ALIASES = Object.freeze({
  fara: "fara_vr", fara_vr: "fara_vr", "фара": "fara_vr", "фара_вр": "fara_vr",
  kredo: "kredo_m1", kredo_m1: "kredo_m1", "кредо": "kredo_m1", "кредо_м1": "kredo_m1",
  go12: "go12_radar", go12_radar: "go12_radar",
  cbr: "cbr", counter_battery: "cbr", counter_battery_radar: "cbr", zoopark: "cbr", "1l219m_zoopark1m": "cbr",
  cobra: "cbr", aistenok: "cbr", "1l271_aistenok": "cbr", an_tpq_50: "cbr", an_tpq_36: "cbr", "кбр": "cbr",
});

export function resolveGroundRadarType(radar) {
  const raw = typeof radar === "string" ? radar : (radar?.radarType ?? radar?.typeId ?? radar?.type ?? radar?.kind ?? radar?.id ?? "");
  const key = String(raw).trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (RADAR_ALIASES[key]) return RADAR_ALIASES[key];
  for (const [alias, id] of Object.entries(RADAR_ALIASES)) if (alias.length >= 4 && key.includes(alias)) return id;
  if (typeof radar === "object" && radar && (radar.category === "cbr" || radar.counterBattery === true)) return "cbr";
  return null;
}

function bearingDeg(from, to) {
  const de = to.eastingM - from.eastingM;
  const dn = to.northingM - from.northingM;
  let b = (Math.atan2(de, dn) * 180) / Math.PI;
  if (b < 0) b += 360;
  return b;
}

function angleDiffDeg(a, b) {
  let d = Math.abs(a - b) % 360;
  if (d > 180) d = 360 - d;
  return d;
}

/**
 * Шумовые помехи (OECM) по наземной РЛС: снижение дальности обнаружения.
 * radar — { radarType | typeId, position, facingDeg?, sectorDeg?, detectionRangeM? } либо строка типа.
 * Возвращает { radarType, nominalRangeM, effectiveRangeM, rangeMultiplier, jammed, sectorMatched, affectingJammerIds, jammers }.
 * Постановщики помех возвращаются с activeEmission: true (пеленгуются РТР).
 */
export function evaluateRadarOecm(radar, jammers = [], options = {}) {
  return withBattleFrame({ contexts: [options], active: getActiveAoGridFrame(), sources: [radar, jammers, options, options?.jammers, options?.hq, options?.relays] }, () => evaluateRadarOecmWithBattleFrame(radar, jammers, options));
}

function evaluateRadarOecmWithBattleFrame(radar, jammers = [], options = {}) {
  const r = typeof radar === "string" ? { radarType: radar } : (radar || {});
  const radarType = resolveGroundRadarType(r) ?? "cbr";
  const prof = GROUND_RADAR_PROFILES[radarType];
  const nominalRangeM = Number(r.detectionRangeM ?? r.rangeM ?? (typeof r.rangeKm === "number" ? r.rangeKm * 1000 : null) ?? prof.detectionRangeM);
  const sectorDeg = Number(r.sectorDeg ?? r.azimuthDeg ?? prof.sectorDeg);
  const facing = r.facingDeg ?? r.headingDeg ?? r.azimuthCenterDeg ?? null;
  let RP = null;
  try { RP = toMetricPosition(positionOfAny(r.position ?? r.pos ?? r.mgrs ?? r)); } catch { RP = null; }
  const radarSide = sideGroup(r.side);
  const radarOn = r.radarOn !== false && r.active !== false && r.destroyed !== true;
  let jamPower = 0;
  let sectorMatched = false;
  const affecting = [];
  const jammerOut = [];
  for (const raw of jammers || []) {
    if (!raw || typeof raw !== "object") continue;
    const jam = jammerSpec(raw, options);
    const emitting = jammerEmitting(raw);
    jammerOut.push({
      id: jam.id, name: jam.name, side: jam.side, mgrs: mgrsOf(jam.position), emitterType: "radar_jammer",
      activeEmission: emitting, emitting, sigintDetectable: emitting,
      powerW: jam.powerW, emissionPowerW: jam.powerW, rfSignature: r3(clamp(Math.sqrt(jam.powerW / 300), 0.2, 2)),
    });
    if (!emitting || !isOecmJammer(raw) || !radarOn || !RP) continue;
    if (jam.side && radarSide && jam.side === radarSide && !options.friendlyJamming) continue;
    const d = distanceMeters(RP, jam.position);
    const reachM = typeof raw.oecmRangeM === "number" ? raw.oecmRangeM : Math.max(jam.radiusM, nominalRangeM) * 1.5;
    if (d > reachM) continue;
    let inSector = true;
    if (sectorDeg < 360 && facing !== null && d > 1) {
      inSector = angleDiffDeg(bearingDeg(RP, jam.position), Number(facing)) <= sectorDeg / 2 + (options.sectorMarginDeg ?? 0);
    }
    if (!inSector && !options.sidelobeJamming) continue;
    if (inSector) sectorMatched = true;
    const bands = r.frequencyBandsMHz ?? prof.bandsMHz;
    const bandFactor = bandsOverlap(jam.bands, bands) || raw.broadband === true ? 1 : 0.35;
    const proximity = clamp(1 - 0.5 * (d / Math.max(1, reachM)), 0.5, 1);
    const powerFactor = clamp(Math.sqrt(jam.powerW / 300), 0.3, 2);
    const lvl = clamp(0.6 * powerFactor * proximity * bandFactor * (inSector ? 1 : 0.3), 0, 1.5);
    jamPower += lvl;
    affecting.push({ id: jam.id, distanceM: r1(d), level: r3(lvl), inSector });
  }
  // Шумовая помеха уменьшает дальность обнаружения: отношение сигнал/помеха падает с ростом мощности помехи.
  const minMult = options.minRangeMultiplier ?? 0.2;
  const rangeMultiplier = jamPower > 0 ? clamp(1 / Math.sqrt(1 + jamPower * 2.2), minMult, 1) : 1;
  const jammed = affecting.length > 0 && rangeMultiplier < 0.98;
  return {
    radarType,
    radarNameRu: prof.nameRu,
    nominalRangeM: r1(nominalRangeM),
    effectiveRangeM: r1(nominalRangeM * rangeMultiplier),
    rangeMultiplier: r3(rangeMultiplier),
    rangeReductionFraction: r3(1 - rangeMultiplier),
    jammingLevel: r3(clamp(jamPower, 0, 1.5)),
    jammed,
    sectorMatched,
    sectorDeg,
    facingDeg: facing,
    affectingJammerIds: affecting.map((a) => a.id),
    affecting,
    jammers: jammerOut,
    emitters: jammerOut.filter((j) => j.activeEmission),
  };
}

// ------------------------------------------------------------------ причины NOCOMM

function isEmconNode(n) {
  return Boolean(n && (n.emcon === true || n.radioSilence === true || n.comms?.emcon === true || n.comms?.radioSilence === true
    || n.emconMode === true || n.emissionControl === "silent"));
}

function classifyNocomm(entry, node, nodes, commands, linkOf, i) {
  if (entry.status !== "lost") return { nocomm: false, nocommReason: null };
  if (isEmconNode(node)) return { nocomm: true, nocommReason: "emcon" };
  let anyEw = Boolean(entry.jammed);
  let anyTerrain = false;
  let anyRange = false;
  const candidates = [];
  for (const c of commands) if (c !== i) candidates.push(c);
  for (let k = 0; k < nodes.length; k++) if (k !== i && !commands.includes(k)) candidates.push(k);
  const reachable = [];
  for (const k of candidates) {
    const l = linkOf(i, k);
    if (l.jamming && l.jamming.effectiveLevel >= 0.3) anyEw = true;
    if (l.los && l.los.blocked) anyTerrain = true;
    if (l.distanceM > l.effectiveMaxRangeM) anyRange = true;
    if (l.status !== "lost") reachable.push(k);
  }
  // Связь с соседом есть, но дальше маршрут до КП обрывается — причина на следующем участке.
  if (reachable.length && !anyEw && !anyTerrain) {
    for (const k of reachable) {
      for (const c of commands) {
        if (c === k) continue;
        const l2 = linkOf(k, c);
        if (l2.status !== "lost") continue;
        if (l2.jamming && l2.jamming.effectiveLevel >= 0.3) anyEw = true;
        else if (l2.los && l2.los.blocked) anyTerrain = true;
        else anyRange = true;
      }
    }
  }
  let reason = "range";
  if (anyEw) reason = "ew";
  else if (anyTerrain) reason = "terrain";
  else if (anyRange) reason = "range";
  return { nocomm: true, nocommReason: reason };
}

// ------------------------------------------------------------------ буфер донесений при потере связи

function bufferHolder(unitOrState, options = {}) {
  if (options.unitId && unitOrState && Array.isArray(unitOrState.units)) {
    const u = unitOrState.units.find((x) => x && x.id === options.unitId);
    if (u) return { holder: u, state: unitOrState };
  }
  return { holder: unitOrState, state: null };
}

function unitNocomm(holder, options = {}) {
  if (typeof options.nocomm === "boolean") return options.nocomm;
  if (options.commsState) {
    const e = commsEntryFor(holder, options.commsState);
    if (e) {
      if (typeof e.nocomm === "boolean") return e.nocomm;
      return normalizeStatus(e.status) === "lost";
    }
  }
  if (typeof holder?.nocomm === "boolean") return holder.nocomm;
  if (typeof holder?.comms?.nocomm === "boolean") return holder.comms.nocomm;
  const s = normalizeStatus(holder?.comms?.status ?? holder?.commsStatus);
  return s === "lost";
}

function intelKey(item) {
  if (item.id !== undefined && item.id !== null) return "id:" + item.id;
  return [item.kind ?? item.type ?? "contact", item.targetId ?? item.emitterId ?? "", item.observerId ?? "",
    item.turn ?? item.timeMin ?? "", item.mgrs ?? item.position?.mgrs ?? ""].join("|");
}

/**
 * Сохранить контакты / результаты оценки поражения (BDA) в буфере отрезанного подразделения.
 * Если связь есть и options.force !== true — элементы не буферизуются и возвращаются как delivered.
 */
export function bufferOfflineIntel(unitOrState, intelItemOrList, options = {}) {
  const { holder } = bufferHolder(unitOrState, options);
  if (!holder || typeof holder !== "object") throw new TypeError("Подразделение не задано");
  const items = (Array.isArray(intelItemOrList) ? intelItemOrList : [intelItemOrList]).filter((x) => x && typeof x === "object");
  const offline = unitNocomm(holder, options);
  if (!offline && options.force !== true) {
    return { buffered: false, nocomm: false, delivered: items.map(clone), bufferSize: (holder.offlineIntelBuffer || []).length };
  }
  if (!Array.isArray(holder.offlineIntelBuffer)) holder.offlineIntelBuffer = [];
  const buf = holder.offlineIntelBuffer;
  const added = [];
  let duplicates = 0;
  for (const it of items) {
    const key = intelKey(it);
    if (buf.some((b) => b.bufferKey === key)) { duplicates += 1; continue; }
    const rec = {
      ...clone(it),
      bufferKey: key,
      kind: it.kind ?? it.type ?? "contact",
      bufferedTurn: options.turn ?? it.turn ?? holder.turn ?? null,
      bufferedTimeMin: options.timeMin ?? it.timeMin ?? null,
      bufferedBy: holder.id ?? null,
      bufferedSeq: buf.length,
    };
    buf.push(rec);
    added.push(clone(rec));
  }
  return { buffered: true, nocomm: true, added, duplicates, delivered: [], bufferSize: buf.length };
}

/**
 * При восстановлении связи выгрузить буфер подразделения в хранилище разведданных
 * (массив или объект с knownIntel / intelReports / detections / contacts). Буфер очищается.
 * Пока связи нет — буфер сохраняется (flushed: false), если не задан options.force.
 */
export function flushOfflineIntel(unitOrState, options = {}) {
  const { holder, state } = bufferHolder(unitOrState, options);
  if (!holder || typeof holder !== "object") throw new TypeError("Подразделение не задано");
  const buf = Array.isArray(holder.offlineIntelBuffer) ? holder.offlineIntelBuffer : [];
  const offline = unitNocomm(holder, options);
  if (offline && options.force !== true) {
    return { flushed: false, nocomm: true, items: [], merged: 0, duplicates: 0, bufferSize: buf.length, reason: "связь не восстановлена — донесения остаются в буфере" };
  }
  const items = buf.map((b) => ({ ...clone(b), flushedTurn: options.turn ?? null, delayedReport: true }));
  let store = options.store ?? options.target ?? null;
  if (!store && state) store = state;
  let merged = 0;
  let duplicates = 0;
  if (store) {
    let arr = null;
    if (Array.isArray(store)) arr = store;
    else {
      const key = options.storeKey ?? ["knownIntel", "intelReports", "detections", "contacts"].find((k) => Array.isArray(store[k])) ?? "knownIntel";
      if (!Array.isArray(store[key])) store[key] = [];
      arr = store[key];
    }
    for (const it of items) {
      if (arr.some((x) => x && (x.bufferKey ?? intelKey(x)) === it.bufferKey && (x.bufferedBy ?? null) === it.bufferedBy)) { duplicates += 1; continue; }
      arr.push(clone(it));
      merged += 1;
    }
  } else {
    merged = items.length;
  }
  holder.offlineIntelBuffer = [];
  return {
    flushed: true, nocomm: false, items, merged, duplicates, bufferSize: 0,
    contacts: items.filter((x) => x.kind !== "bda").length,
    bda: items.filter((x) => x.kind === "bda").length,
  };
}

/** Оценка связи одного подразделения с КП (обёртка над сетью связи) с полями nocomm / nocommReason. */
export function evaluateUnitComms(unit, units, env = {}, options = {}) {
  const id = typeof unit === "string" ? unit : unit?.id;
  const list = Array.isArray(units) ? units : (units?.units ?? []);
  const all = list.some((u) => u && u.id === id) || typeof unit === "string" ? list : [...list, unit];
  const net = evaluateCommsNetwork(all, env, options);
  return net.units[id] ?? null;
}

/** Прямая линия связи с полями nocomm / nocommReason (синоним evaluateDirectLink). */
export function evaluateLink(a, b, env = {}, options = {}) {
  return evaluateDirectLink(a, b, env, options);
}

export { offsetMeters };
