// src/comms_ew.js — Волна C2: штатная связь, многохоповая ретрансляция, РЭБ,
// строгая блокировка новых приказов при потере связи и задержка донесений (Actual vs Known)
// на непрерывных метрических координатах MGRS.
//
// Чистый ES-модуль без DOM. Состояние сериализуемо в JSON. Случайность не используется
// (модель детерминирована); при необходимости поток случайности берётся только из ./rng.js.
// Справочник data/comms_ew_radar_uav.json подключается как JSON-модуль (работает и в Node,
// и в браузере без синхронного XHR и без предзагрузки через browser_node_fs).

import CATALOG from "../data/comms_ew_radar_uav.json" with { type: "json" };
import { toUtm, distanceMeters, describePosition, offsetMeters } from "./mgrs.js";
import { computeLineOfSight } from "./physical_los.js";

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
const HQ_RE = /(^|[^a-zа-яіїєё0-9])(hq|cp|ksp|command|staff|кп|ксп|штаб)([^a-zа-яіїєё0-9]|$)/i;

/** Штатная радиостанция подразделения (по явному полю или по эшелону/типу). */
export function resolveUnitRadio(unit, options = {}) {
  const explicit = unit?.radioId ?? unit?.radio ?? unit?.commsEquipment ?? unit?.comms?.radioId;
  if (explicit) return getRadioSpec(explicit, options);
  const text = [unit?.kind, unit?.type, unit?.echelon, unit?.role, unit?.name, unit?.id].filter(Boolean).join(" ");
  const side = sideGroup(unit?.side);
  if (unit?.isHq || HQ_RE.test(text)) return getRadioSpec(side === "rf" ? "motorola_dmr" : "l3harris_falcon3", options);
  if (side !== "rf" && (ARMOR_RE.test(text) || PLATOON_RE.test(text) || unit?.echelon === "platoon")) {
    return getRadioSpec(ARMOR_RE.test(text) ? "l3harris_falcon3" : "lybid_k2", options);
  }
  return getRadioSpec("motorola_dmr", options);
}

// ------------------------------------------------------------------ позиции

/** Приводит позицию (строка MGRS, {mgrs}, {lat,lon}, {easting,northing}, {x,y}, unit) к UTM. */
export function toMetricPosition(pos, ref = null) {
  if (pos === null || pos === undefined) throw new TypeError("Позиция не задана");
  if (typeof pos === "string") return toUtm(pos);
  if (typeof pos !== "object") throw new TypeError("Некорректная позиция");
  if (typeof pos.x === "number" && typeof pos.y === "number" && pos.eastingM === undefined && pos.easting === undefined && pos.lat === undefined) {
    const base = ref ? toMetricPosition(ref) : toUtm("36UUB0000000000");
    return { zone: base.zone, hemisphere: base.hemisphere ?? "N", eastingM: pos.x, northingM: pos.y };
  }
  if (typeof pos.easting === "number" && typeof pos.northing === "number" && pos.eastingM === undefined) {
    if (pos.zone !== undefined) return { zone: pos.zone, hemisphere: pos.hemisphere ?? "N", eastingM: pos.easting, northingM: pos.northing };
    const base = ref ? toMetricPosition(ref) : toUtm("36UUB0000000000");
    return { zone: base.zone, hemisphere: base.hemisphere ?? "N", eastingM: pos.easting, northingM: pos.northing };
  }
  try {
    return toUtm(pos);
  } catch (e) {
    for (const k of ["position", "pos", "mgrs", "location"]) {
      if (pos[k] !== undefined && pos[k] !== pos) return toMetricPosition(pos[k], ref);
    }
    throw e;
  }
}

export function metricDistanceM(a, b) {
  return distanceMeters(toMetricPosition(a), toMetricPosition(b));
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

// ------------------------------------------------------------------ прямая линия

/**
 * Прямая линия связи между двумя узлами.
 * Возвращает { status: "good"|"degraded"|"lost", quality 0..1, distanceM, los, jamming, reasons }.
 */
export function evaluateDirectLink(a, b, env = {}, options = {}) {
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
  let quality = 0;
  if (D <= rangeM) quality = 1 - 0.15 * (rangeM > 0 ? D / rangeM : 0);
  else if (D < maxRangeM) quality = 0.5 * (1 - (D - rangeM) / Math.max(1, maxRangeM - rangeM)) + 0.05;
  else { quality = 0; reasons.push("вне предельной дальности радиосвязи"); }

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

  quality = clamp(quality, 0, 1);
  let status = quality >= 0.55 ? "good" : quality >= 0.22 ? "degraded" : "lost";
  if (jam.effectiveLevel >= 0.8) status = "lost";
  return {
    status,
    quality: r3(quality),
    distanceM: r1(D),
    rangeM: r1(rangeM),
    maxRangeM: r1(maxRangeM),
    radios: [radioA.id, radioB.id],
    terrainImmune,
    los,
    jamming: jam,
    reasons,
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
  const logEntries = [];
  const turn = options.turn ?? null;
  const hqExtra = (options.hq || []).map((h, i) => ({ ...h, id: h.id ?? ("hq_" + i), isHq: true }));
  const relayExtra = (options.relays || []).map((h, i) => ({ ...h, id: h.id ?? ("relay_" + i), isRelay: true }));
  const all = [...(units || []), ...hqExtra, ...relayExtra].filter((u) => u && nodeAlive(u));
  const jammers = options.jammers ?? env?.jammers ?? [];
  const result = { version: COMMS_EW_VERSION, turn, units: {}, sides: {}, logEntries };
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
        links.set(key, evaluateDirectLink(nodes[i], nodes[j], env, { ...options, jammers, radioA: radios[i], radioB: radios[j] }));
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
        hopLinks: hopLinks.map((l, k) => ({ from: route[k], to: route[k + 1], status: l.status, quality: l.quality, distanceM: l.distanceM, losBlocked: l.los.blocked, jamLevel: l.jamming.effectiveLevel })),
        reportDelayTurns: getReportDelayTurns(status),
        mgrs: mgrsOf(pos),
        reasons: status === "lost" ? (direct ? [...direct.reasons] : ["нет маршрута связи до КП"]) : [],
      };
      if (status === "lost" && entry.reasons.length === 0) entry.reasons.push("нет маршрута связи до КП");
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
    }
  }
  return result;
}

/** Оценка связи по состоянию партии turn_engine (state.units + state.hq). */
export function evaluateStateComms(state, env = {}, options = {}) {
  const mergedEnv = { ...(env || {}) };
  if (!mergedEnv.elevationAt && !mergedEnv.terrain && state?.terrain && typeof state.terrain === "object" && !Array.isArray(state.terrain)) {
    mergedEnv.terrain = state.terrain;
  }
  if (!mergedEnv.jammers && Array.isArray(state?.ewJammers)) mergedEnv.jammers = state.ewJammers;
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
  if (!check.allowed) {
    const rec = { turn: state?.turn ?? null, unitId, side: unit.side ?? null, category: "приказ", text: (unit.name ?? unitId) + ": новый приказ отклонён — нет связи с КП; выполняется прежний приказ / SOP.", details: { order: clone(order) ?? null } };
    logEntries.push(rec);
    if (state && Array.isArray(state.log)) state.log.push({ phase: "orders", ...rec });
    return { ok: false, allowed: false, unitId, reason: check.reason, status: check.status, logEntries };
  }
  let applied = null;
  if (typeof applyFn === "function") applied = applyFn(state, unitId, order);
  return { ok: true, allowed: true, unitId, reason: check.reason, status: check.status, delayed: check.status === "degraded", applied, logEntries };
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

export { offsetMeters };
