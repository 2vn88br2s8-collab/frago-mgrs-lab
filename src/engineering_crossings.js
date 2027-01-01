// src/engineering_crossings.js — Инженерные переправы (WAR-52, ч. 2):
// подготовка бродов, десантные лодки, паромы, понтонные мосты (ПМП),
// механизированные мосты (МТУ/ТММ и танковые мостоукладчики западного образца),
// восстановление повреждённых мостов.
//
// Чистый ES-модуль, 100% офлайн, без привязки к местности и без сценарных триггеров.
// Случайность — только через детерминированный ГПСЧ (state.rng / ./rng.js).

import { createRng } from "./rng.js";
import { toUtm, utmToLatLon, latLonToUtm } from "./mgrs.js";
import { resolveBattleFrame, contextBattleFrame, frameOfPoint } from "./battle_grid_frame.js";
import { registerCrossing, removeCrossing, listCrossings, withUtmZone } from "./battle_terrain_water.js";
import { getActiveSmokeScreens } from "./smoke_registry.js";
import { evaluateDetection, normalizeSide } from "./fow_istar.js";
import { inflictWound } from "./soldier_model.js";
import crossingRules from "../data/engineering_crossings.json" with { type: "json" };

export const ENGINEERING_CROSSINGS_CONTRACT_VERSION = "1.0.0";
export const CROSSING_RULES = crossingRules;

const ENGINEER_UNIT_TYPES = new Set([
  "engineer",
  "sapper",
  "pontoon",
  "bridge_layer",
  "bridge_repair",
  "assault_engineer",
]);

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function isNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function r1(v) {
  return Math.round(v * 10) / 10;
}

function r2(v) {
  return Math.round(v * 100) / 100;
}

function r3(v) {
  return Math.round(v * 1000) / 1000;
}

// ---------------------------------------------------------------------------
// Детерминированный ГПСЧ
// ---------------------------------------------------------------------------

function resolveRng(state, explicitRng = null) {
  if (explicitRng && typeof explicitRng.next === "function" && typeof explicitRng.chance === "function") {
    return { rng: explicitRng, persist: null };
  }
  const sr = state?.rng;
  if (sr && typeof sr.next === "function" && typeof sr.chance === "function") {
    return { rng: sr, persist: null };
  }
  const eng = state?.engineering;
  const seed = isNum(sr) ? sr
    : (sr && isNum(sr.state) ? sr.state
      : (eng?.rngState && isNum(eng.rngState.state) ? eng.rngState.state : 1337));
  const rng = createRng(seed);
  if (sr && typeof sr === "object" && isNum(sr.state) && typeof rng.setState === "function") {
    rng.setState(sr.state);
  }
  return {
    rng,
    persist: () => {
      if (state && typeof state === "object") {
        if (sr && typeof sr === "object" && isNum(sr.state) && typeof rng.getState === "function") {
          sr.state = rng.getState();
        } else if (eng && typeof eng === "object" && typeof rng.getState === "function") {
          eng.rngState = { seed, state: rng.getState() };
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Координаты без привязки к зоне/полушарию
// ---------------------------------------------------------------------------

function resolveStateFrame(state, point = null) {
  const fromPt = frameOfPoint(point);
  if (fromPt) return fromPt;
  const ctx = contextBattleFrame(state);
  if (ctx) return ctx;
  try {
    return resolveBattleFrame({ state });
  } catch {
    return null;
  }
}

export function resolveCrossingPoint(point, state = null) {
  if (!point || typeof point !== "object") return null;
  if (isNum(point.lat) && isNum(point.lon)) {
    const u = latLonToUtm(point.lat, point.lon);
    return {
      zone: u.zone,
      hemisphere: u.hemisphere,
      eastingM: r2(u.eastingM),
      northingM: r2(u.northingM),
      lat: point.lat,
      lon: point.lon,
    };
  }
  if (typeof point.mgrs === "string" && point.mgrs.trim()) {
    const u = toUtm(point.mgrs.trim());
    const ll = utmToLatLon(u.zone, u.hemisphere, u.eastingM, u.northingM);
    return {
      zone: u.zone,
      hemisphere: u.hemisphere,
      eastingM: r2(u.eastingM),
      northingM: r2(u.northingM),
      lat: ll.lat,
      lon: ll.lon,
    };
  }
  const e = isNum(point.eastingM) ? point.eastingM : (isNum(point.e) ? point.e : (isNum(point.x) ? point.x : null));
  const n = isNum(point.northingM) ? point.northingM : (isNum(point.n) ? point.n : (isNum(point.y) ? point.y : null));
  if (e === null || n === null) return null;
  const frame = (Number.isInteger(point.zone) && (point.hemisphere === "N" || point.hemisphere === "S"))
    ? { zone: point.zone, hemisphere: point.hemisphere }
    : resolveStateFrame(state, point);
  if (!frame || !Number.isInteger(frame.zone) || (frame.hemisphere !== "N" && frame.hemisphere !== "S")) {
    throw new Error("Не задана сетка района боя (zone/hemisphere) для координаты переправы");
  }
  const ll = utmToLatLon(frame.zone, frame.hemisphere, e, n);
  return {
    zone: frame.zone,
    hemisphere: frame.hemisphere,
    eastingM: r2(e),
    northingM: r2(n),
    lat: ll.lat,
    lon: ll.lon,
  };
}

function distanceMeters(a, b, state = null) {
  const pa = resolveCrossingPoint(a, state);
  const pb = resolveCrossingPoint(b, state);
  if (!pa || !pb) return Infinity;
  if (pa.zone === pb.zone && pa.hemisphere === pb.hemisphere) {
    return Math.hypot(pa.eastingM - pb.eastingM, pa.northingM - pb.northingM);
  }
  const pbProj = latLonToUtm(pb.lat, pb.lon, pa.zone);
  return Math.hypot(pa.eastingM - pbProj.eastingM, pa.northingM - pbProj.northingM);
}

function crossingAnchorPoint(crossing, state = null) {
  if (!crossing) return null;
  if (crossing.position) return resolveCrossingPoint(crossing.position, state);
  if (Array.isArray(crossing.polyline) && crossing.polyline.length > 0) {
    const mid = crossing.polyline[Math.floor(crossing.polyline.length / 2)];
    return resolveCrossingPoint(mid, state);
  }
  return null;
}

function polylineLengthM(polyline, state = null) {
  if (!Array.isArray(polyline) || polyline.length < 2) return 0;
  let total = 0;
  for (let i = 1; i < polyline.length; i++) {
    const d = distanceMeters(polyline[i - 1], polyline[i], state);
    if (isNum(d)) total += d;
  }
  return r1(total);
}

// ---------------------------------------------------------------------------
// Состояние, подразделения, имущество и запас мостового парка
// ---------------------------------------------------------------------------

export function getCrossingTypeSpec(type) {
  if (typeof type !== "string") return null;
  return CROSSING_RULES.types[type.trim().toLowerCase()] ?? null;
}

export function listCrossingTypes() {
  return Object.keys(CROSSING_RULES.types);
}

export function ensureCrossingState(state) {
  if (!state || typeof state !== "object") {
    throw new TypeError("ensureCrossingState: требуется объект состояния state");
  }
  if (!state.engineering || typeof state.engineering !== "object") {
    state.engineering = {
      turn: isNum(state.turn) ? state.turn : 0,
      fortifications: [],
      minefields: [],
      breaches: [],
      obstacles: [],
      logEntries: [],
    };
  }
  if (!Array.isArray(state.engineering.crossings)) {
    state.engineering.crossings = [];
  }
  if (!Array.isArray(state.engineering.crossingLog)) {
    state.engineering.crossingLog = [];
  }
  return state.engineering;
}

function findUnit(state, unitId) {
  if (!state || !Array.isArray(state.units) || !unitId) return null;
  return state.units.find((u) => u && u.id === unitId) ?? null;
}

function normalizeToken(v) {
  if (typeof v === "string") return v.trim().toLowerCase();
  if (v && typeof v === "object") {
    const raw = v.id ?? v.type ?? v.kind ?? v.role ?? v.profileId ?? v.code ?? null;
    return typeof raw === "string" ? raw.trim().toLowerCase() : null;
  }
  return null;
}

export function resolveEngineerUnitType(unit) {
  if (!unit || typeof unit !== "object") return null;
  const candidates = [
    unit.engineerType,
    unit.unitType,
    unit.branch,
    unit.specialty,
    unit.role,
    unit.type,
    unit.kind,
    ...(Array.isArray(unit.tags) ? unit.tags : []),
  ];
  for (const c of candidates) {
    const tok = normalizeToken(c);
    if (tok && ENGINEER_UNIT_TYPES.has(tok)) return tok;
  }
  if (unit.isEngineer === true) return "engineer";
  return null;
}

function collectUnitTokens(unit, fields) {
  const set = new Set();
  if (!unit || typeof unit !== "object") return set;
  for (const field of fields) {
    const val = unit[field];
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === "object" && (item.destroyed === true || item.alive === false || item.operational === false)) {
          continue;
        }
        const tok = normalizeToken(item);
        if (tok) set.add(tok);
        if (item && typeof item === "object" && typeof item.category === "string") {
          set.add(item.category.trim().toLowerCase());
        }
      }
    } else if (typeof val === "string" && val.trim()) {
      set.add(val.trim().toLowerCase());
    }
  }
  return set;
}

export function getBridgeParkStock(unit) {
  if (!unit || typeof unit !== "object") return {};
  if (unit.bridgeParkStock && typeof unit.bridgeParkStock === "object") {
    return clone(unit.bridgeParkStock);
  }
  return {};
}

export function ensureBridgeParkStock(unit, opts = {}) {
  if (!unit || typeof unit !== "object") return {};
  if (unit.bridgeParkStock && typeof unit.bridgeParkStock === "object") {
    return unit.bridgeParkStock;
  }
  const engType = resolveEngineerUnitType(unit);
  if (!engType && !opts.force) return {};
  const defaults = CROSSING_RULES.defaultBridgeParkStock[engType] ?? CROSSING_RULES.defaultBridgeParkStock.engineer;
  unit.bridgeParkStock = clone(defaults);
  return unit.bridgeParkStock;
}

export function calcCrossingRequirements(type, widthM) {
  const spec = getCrossingTypeSpec(type);
  if (!spec) {
    return { ok: false, reason: "unknown_type", reasonRu: `Неизвестный тип переправы: ${String(type)}` };
  }
  const w = isNum(widthM) && widthM > 0 ? r1(widthM) : 20;
  const buildTimeMin = r1(Math.max(1, spec.sitePrepMin + w * spec.buildTimePerMeterMin));
  const spans = spec.spanM > 0 && spec.stockPerSpanM > 0
    ? Math.ceil(w / spec.spanM) * spec.stockPerSpanM
    : 0;
  const stockRequired = Math.max(0, (spec.stockBase ?? 0) + spans);
  const waitTimeS = spec.throughputVehPerH > 0 ? r1(3600 / spec.throughputVehPerH) : 0;
  return {
    ok: true,
    type: spec.id,
    waterCrossingType: spec.waterCrossingType,
    labelRu: spec.labelRu,
    widthM: w,
    buildTimeMin,
    recoveryTimeMin: spec.recoveryTimeMin,
    stockKey: spec.stockKey,
    stockRequired,
    recoverableStockFraction: spec.recoverableStockFraction ?? 1,
    allowedClasses: [...spec.allowedClasses],
    capacityT: spec.capacityT,
    throughputVehPerH: spec.throughputVehPerH,
    waitTimeS,
    maxHp: spec.hp,
  };
}

function findWaterSegment(state, waterSegmentId, explicitSegment = null) {
  if (explicitSegment && typeof explicitSegment === "object") return explicitSegment;
  if (!waterSegmentId || !state || typeof state !== "object") return null;
  const lists = [
    state.terrainEnv?.waterSegments,
    state.env?.waterSegments,
    state.waterSegments,
  ];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    const hit = list.find((s) => s && s.id === waterSegmentId);
    if (hit) return hit;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Валидация и запуск оборудования переправы
// ---------------------------------------------------------------------------

export function validateCrossingBuild(state, unitId, spec = {}) {
  const unit = findUnit(state, unitId);
  if (!unit) {
    return {
      ok: false,
      reason: "unit_not_found",
      reasonRu: `Подразделение '${String(unitId)}' не найдено`,
    };
  }
  if (unit.alive === false) {
    return {
      ok: false,
      reason: "unit_destroyed",
      reasonRu: "Подразделение уничтожено и не может оборудовать переправу",
    };
  }

  const typeSpec = getCrossingTypeSpec(spec.type);
  if (!typeSpec) {
    return {
      ok: false,
      reason: "unknown_crossing_type",
      reasonRu: `Неизвестный тип переправы: '${String(spec.type)}'`,
    };
  }

  const engType = resolveEngineerUnitType(unit);
  if (!engType) {
    return {
      ok: false,
      reason: "not_engineer_unit",
      reasonRu: `Подразделение '${unit.id}' не является инженерным и не может оборудовать переправу`,
    };
  }
  if (!typeSpec.requiredUnitTypes.includes(engType)) {
    const allowedRu = typeSpec.requiredUnitTypes
      .map((t) => CROSSING_RULES.unitTypeLabelsRu[t] ?? t)
      .join(", ");
    return {
      ok: false,
      reason: "wrong_engineer_unit_type",
      reasonRu: `Для переправы «${typeSpec.labelRu}» требуется: ${allowedRu}`,
    };
  }

  const side = unit.side ? normalizeSide(unit.side) : null;
  if (side && Array.isArray(typeSpec.sides) && !typeSpec.sides.includes(side)) {
    return {
      ok: false,
      reason: "unavailable_for_side",
      reasonRu: `Переправочное средство «${typeSpec.labelRu}» не состоит на вооружении стороны ${side}`,
    };
  }

  // Проверка наличия имущества и техники
  const equipSet = collectUnitTokens(unit, ["engineeringEquipment", "equipment", "gear", "ovt", "assets"]);
  const missingEquip = (typeSpec.requiredEquipment || []).filter((req) => !equipSet.has(req));
  if (missingEquip.length > 0) {
    const names = missingEquip.map((k) => CROSSING_RULES.equipmentLabelsRu[k] ?? k).join(", ");
    return {
      ok: false,
      reason: "missing_equipment",
      reasonRu: `Отсутствует необходимое инженерное имущество: ${names}`,
    };
  }

  const vehSet = collectUnitTokens(unit, ["engineeringVehicles", "vehicles", "ovt", "vehicleType", "profileId"]);
  const missingVeh = (typeSpec.requiredVehicles || []).filter((req) => !vehSet.has(req));
  if (missingVeh.length > 0) {
    const names = missingVeh.map((k) => CROSSING_RULES.vehicleLabelsRu[k] ?? k).join(", ");
    return {
      ok: false,
      reason: "missing_vehicles",
      reasonRu: `Отсутствует необходимая инженерная техника: ${names}`,
    };
  }

  // Геометрия переправы
  const hasPos = spec.position != null;
  const hasLine = Array.isArray(spec.polyline) && spec.polyline.length >= 2;
  if (!hasPos && !hasLine) {
    return {
      ok: false,
      reason: "missing_geometry",
      reasonRu: "Не указана точка (position) или ось (polyline) переправы",
    };
  }

  let normPos = null;
  let normLine = null;
  try {
    if (hasPos) normPos = resolveCrossingPoint(spec.position, state);
    if (hasLine) normLine = spec.polyline.map((p) => resolveCrossingPoint(p, state));
  } catch (err) {
    return {
      ok: false,
      reason: "invalid_coordinates",
      reasonRu: err instanceof Error ? err.message : "Некорректные координаты переправы",
    };
  }

  // Параметры водной преграды
  const waterSeg = findWaterSegment(state, spec.waterSegmentId, spec.waterSegment);
  if (spec.waterSegmentId && !waterSeg) {
    return {
      ok: false,
      reason: "water_segment_not_found",
      reasonRu: `Участок водной преграды '${String(spec.waterSegmentId)}' не найден`,
    };
  }

  const widthM = isNum(spec.widthM) ? spec.widthM
    : (isNum(waterSeg?.widthM) ? waterSeg.widthM
      : (normLine ? polylineLengthM(normLine, state) : null));
  if (!isNum(widthM) || widthM <= 0) {
    return {
      ok: false,
      reason: "unknown_gap_width",
      reasonRu: "Не удалось определить ширину водной преграды",
    };
  }

  const currentMps = isNum(spec.currentMps) ? spec.currentMps
    : (isNum(waterSeg?.currentMps) ? waterSeg.currentMps : 0);
  const bankSlopeDeg = isNum(spec.bankSlopeDeg) ? spec.bankSlopeDeg
    : (isNum(waterSeg?.bankSlopeDeg) ? waterSeg.bankSlopeDeg : 0);
  const depthM = isNum(spec.depthM) ? spec.depthM
    : (isNum(waterSeg?.depthM) ? waterSeg.depthM : null);

  if (widthM > typeSpec.maxGapWidthM) {
    return {
      ok: false,
      reason: "gap_too_wide",
      reasonRu: `Ширина преграды ${r1(widthM)} м превышает предел ${typeSpec.maxGapWidthM} м для «${typeSpec.labelRu}»`,
    };
  }
  if (currentMps > typeSpec.maxCurrentMps) {
    return {
      ok: false,
      reason: "current_too_fast",
      reasonRu: `Скорость течения ${r2(currentMps)} м/с превышает предел ${typeSpec.maxCurrentMps} м/с для «${typeSpec.labelRu}»`,
    };
  }
  if (bankSlopeDeg > typeSpec.maxBankSlopeDeg) {
    return {
      ok: false,
      reason: "bank_too_steep",
      reasonRu: `Крутизна берега ${r1(bankSlopeDeg)}° превышает предел ${typeSpec.maxBankSlopeDeg}° для «${typeSpec.labelRu}»`,
    };
  }
  if (typeSpec.maxDepthM !== null && depthM !== null && depthM > typeSpec.maxDepthM) {
    return {
      ok: false,
      reason: "water_too_deep",
      reasonRu: `Глубина преграды ${r2(depthM)} м превышает предел ${typeSpec.maxDepthM} м для «${typeSpec.labelRu}»`,
    };
  }
  if (isNum(typeSpec.minDepthM) && typeSpec.minDepthM > 0 && depthM !== null && depthM < typeSpec.minDepthM) {
    return {
      ok: false,
      reason: "water_too_shallow",
      reasonRu: `Глубина преграды ${r2(depthM)} м меньше минимальной ${typeSpec.minDepthM} м для «${typeSpec.labelRu}»`,
    };
  }

  // Проверка запаса мостового парка
  const req = calcCrossingRequirements(typeSpec.id, widthM);
  const stockObj = unit.bridgeParkStock && typeof unit.bridgeParkStock === "object"
    ? unit.bridgeParkStock
    : ensureBridgeParkStock(unit);
  const available = isNum(stockObj[req.stockKey]) ? stockObj[req.stockKey] : 0;
  if (available < req.stockRequired) {
    const stockLabel = CROSSING_RULES.stockLabelsRu[req.stockKey] ?? req.stockKey;
    return {
      ok: false,
      reason: "insufficient_stock",
      reasonRu: `Недостаточно запаса (${stockLabel}): требуется ${req.stockRequired}, в наличии ${available}`,
    };
  }

  return {
    ok: true,
    reason: null,
    reasonRu: null,
    unit,
    side,
    engType,
    typeSpec,
    waterSegment: waterSeg,
    position: normPos,
    polyline: normLine,
    site: { widthM: r1(widthM), currentMps: r2(currentMps), bankSlopeDeg: r1(bankSlopeDeg), depthM: depthM !== null ? r2(depthM) : null },
    requirements: req,
  };
}

export function startCrossingBuild(state, unitId, spec = {}) {
  const eng = ensureCrossingState(state);
  const v = validateCrossingBuild(state, unitId, spec);
  if (!v.ok) {
    return { ok: false, reason: v.reason, reasonRu: v.reasonRu, crossing: null };
  }

  const { unit, side, typeSpec, waterSegment, position, polyline, site, requirements } = v;
  const stockObj = ensureBridgeParkStock(unit);
  stockObj[requirements.stockKey] = Math.max(0, (stockObj[requirements.stockKey] ?? 0) - requirements.stockRequired);

  const id = typeof spec.id === "string" && spec.id.trim()
    ? spec.id.trim()
    : `xing_${typeSpec.id}_${eng.crossings.length + 1}`;

  const turn = isNum(state.turn) ? state.turn : (eng.turn ?? 0);
  const crossing = {
    id,
    type: typeSpec.id,
    waterCrossingType: typeSpec.waterCrossingType,
    labelRu: spec.labelRu ?? typeSpec.labelRu,
    side: side ?? "zsu",
    builderUnitId: unit.id,
    waterSegmentId: waterSegment?.id ?? spec.waterSegmentId ?? null,
    ...(position ? { position } : {}),
    ...(polyline ? { polyline } : {}),
    widthM: site.widthM,
    depthM: site.depthM,
    currentMps: site.currentMps,
    bankSlopeDeg: site.bankSlopeDeg,
    allowedClasses: [...requirements.allowedClasses],
    capacityT: requirements.capacityT,
    throughputVehPerH: requirements.throughputVehPerH,
    waitTimeS: requirements.waitTimeS,
    status: "building",
    progressMin: 0,
    totalBuildMin: requirements.buildTimeMin,
    recoveryTimeMin: requirements.recoveryTimeMin,
    dismantleUnitId: null,
    dismantleProgressMin: 0,
    stockKey: requirements.stockKey,
    stockConsumed: requirements.stockRequired,
    recoverableStockFraction: requirements.recoverableStockFraction,
    stockReturned: false,
    hp: requirements.maxHp,
    maxHp: requirements.maxHp,
    registered: false,
    startedTurn: turn,
    completedTurn: null,
    haltedByFire: false,
    queue: [],
    queueCarry: 0,
    unitsOnCrossing: [],
    detectedBy: side ? { [side]: true } : {},
    intelBySide: side ? { [side]: { level: "identified", detectedTurn: turn, lastSeenTurn: turn, observerId: unit.id } } : {},
  };

  eng.crossings.push(crossing);
  eng.crossingLog.push({
    turn,
    event: "crossing_build_started",
    crossingId: id,
    type: typeSpec.id,
    unitId: unit.id,
    side: crossing.side,
    stockKey: requirements.stockKey,
    stockConsumed: requirements.stockRequired,
  });

  return { ok: true, reason: null, reasonRu: null, crossing: clone(crossing) };
}

// ---------------------------------------------------------------------------
// Дым и подавление на участке переправы
// ---------------------------------------------------------------------------

export function getSmokeCoverAtCrossing(state, crossing) {
  const anchor = crossingAnchorPoint(crossing, state);
  if (!anchor) return { covered: false, density: 0, screenIds: [] };
  const screens = getActiveSmokeScreens(state);
  let maxDensity = 0;
  const screenIds = [];
  for (const s of screens) {
    if (!s || !s.center || !(s.density > 0)) continue;
    const d = distanceMeters(anchor, s.center, state);
    if (d <= s.radiusM) {
      screenIds.push(s.id);
      if (s.density > maxDensity) maxDensity = s.density;
    }
  }
  const minEff = CROSSING_RULES.smokeRules.minEffectiveDensity ?? 0.15;
  return {
    covered: maxDensity >= minEff,
    density: r3(maxDensity),
    screenIds,
  };
}

function resolveUnitSuppression(unit, opts = {}) {
  if (!unit) return 0;
  if (opts.suppressionByUnit && isNum(opts.suppressionByUnit[unit.id])) {
    return clamp(opts.suppressionByUnit[unit.id], 0, 100);
  }
  const base = isNum(unit.suppression) ? unit.suppression : 0;
  const live = Array.isArray(unit.soldiers)
    ? unit.soldiers.filter((s) => s && s.alive !== false && s.status !== "kia" && s.kia !== true)
    : [];
  const personal = live.length
    ? Math.max(...live.map((s) => (isNum(s.statuses?.suppression) ? s.statuses.suppression : 0)))
    : 0;
  return clamp(Math.max(base, personal), 0, 100);
}

function resolveUnitUnderFire(unit, opts = {}) {
  if (!unit) return false;
  if (opts.underFireByUnit && typeof opts.underFireByUnit[unit.id] === "boolean") {
    return opts.underFireByUnit[unit.id];
  }
  return Boolean(unit.underFireThisTurn || unit.underFire);
}

function computeWorkSpeedMultiplier(suppression, underFire, smokeDensity) {
  const sr = CROSSING_RULES.suppressionRules;
  const sm = CROSSING_RULES.smokeRules;
  const smokeMitigation = smokeDensity >= (sm.minEffectiveDensity ?? 0.15)
    ? clamp(smokeDensity * (sm.maxSuppressionMitigation ?? 0.6), 0, sm.maxSuppressionMitigation ?? 0.6)
    : 0;
  const effectiveSuppression = r2(suppression * (1 - smokeMitigation));
  if (effectiveSuppression >= sr.haltThreshold) {
    return { mult: 0, halted: true, effectiveSuppression, smokeMitigation: r3(smokeMitigation) };
  }
  const ratio = clamp(effectiveSuppression / sr.haltThreshold, 0, 1);
  let mult = 1 - ratio * (1 - sr.minSuppressionSpeedMult);
  if (underFire) {
    const firePenalty = 1 - (1 - sr.underFireSpeedMult) * (1 - smokeMitigation);
    mult *= firePenalty;
  }
  return {
    mult: r3(clamp(mult, 0, 1)),
    halted: false,
    effectiveSuppression,
    smokeMitigation: r3(smokeMitigation),
  };
}

// ---------------------------------------------------------------------------
// Регистрация в battle_terrain_water.js
// ---------------------------------------------------------------------------

function buildWaterRegistrySpec(crossing) {
  const spec = {
    id: crossing.id,
    type: crossing.waterCrossingType,
    allowedClasses: crossing.allowedClasses,
    throughput: crossing.throughputVehPerH,
    capacityT: crossing.capacityT,
    widthM: crossing.widthM,
    labelRu: crossing.labelRu,
  };
  if (isNum(crossing.depthM) && crossing.depthM >= 0) spec.depthM = crossing.depthM;
  if (crossing.position) spec.position = withUtmZone(crossing.position);
  if (Array.isArray(crossing.polyline) && crossing.polyline.length >= 2) {
    spec.polyline = crossing.polyline.map((p) => withUtmZone(p));
  }
  return spec;
}

// ---------------------------------------------------------------------------
// Очередь и пропускная способность (согласовано с waitTimeS)
// ---------------------------------------------------------------------------

export function getCrossingQueueEstimate(state, crossingId, unitId = null) {
  const eng = state?.engineering;
  const crossing = Array.isArray(eng?.crossings)
    ? eng.crossings.find((c) => c && c.id === crossingId)
    : null;
  if (!crossing) {
    return { ok: false, reason: "crossing_not_found", reasonRu: `Переправа '${String(crossingId)}' не найдена` };
  }
  const waitTimeS = crossing.throughputVehPerH > 0 ? r1(3600 / crossing.throughputVehPerH) : 0;
  const idx = unitId ? crossing.queue.indexOf(unitId) : -1;
  const ahead = idx >= 0 ? idx : crossing.queue.length;
  return {
    ok: true,
    crossingId: crossing.id,
    status: crossing.status,
    throughputVehPerH: crossing.throughputVehPerH,
    waitTimeS,
    queueLength: crossing.queue.length,
    positionInQueue: idx >= 0 ? idx + 1 : null,
    estimatedWaitS: r1((ahead + 1) * waitTimeS),
  };
}

export function enqueueUnitAtCrossing(state, crossingId, unitId, opts = {}) {
  const eng = ensureCrossingState(state);
  const crossing = eng.crossings.find((c) => c && c.id === crossingId);
  if (!crossing) {
    return { ok: false, reason: "crossing_not_found", reasonRu: `Переправа '${String(crossingId)}' не найдена` };
  }
  if (crossing.status !== "ready") {
    return { ok: false, reason: "crossing_not_ready", reasonRu: "Переправа не готова к пропуску войск" };
  }
  const unit = findUnit(state, unitId);
  if (!unit) {
    return { ok: false, reason: "unit_not_found", reasonRu: `Подразделение '${String(unitId)}' не найдено` };
  }
  const moverClass = opts.moverClass ?? unit.moverClass ?? null;
  if (moverClass && !crossing.allowedClasses.includes(String(moverClass).toLowerCase())) {
    return {
      ok: false,
      reason: "class_not_allowed",
      reasonRu: `Класс техники '${moverClass}' не допускается на переправу «${crossing.labelRu}»`,
    };
  }
  const massT = isNum(opts.massT) ? opts.massT : (isNum(unit.massT) ? unit.massT : null);
  if (massT !== null && isNum(crossing.capacityT) && massT > crossing.capacityT) {
    return {
      ok: false,
      reason: "exceeds_capacity",
      reasonRu: `Масса ${r1(massT)} т превышает грузоподъёмность переправы (${crossing.capacityT} т)`,
    };
  }
  if (!crossing.queue.includes(unitId)) {
    crossing.queue.push(unitId);
  }
  const est = getCrossingQueueEstimate(state, crossingId, unitId);
  return {
    ok: true,
    reason: null,
    reasonRu: null,
    crossingId: crossing.id,
    unitId,
    positionInQueue: est.positionInQueue,
    waitTimeS: est.waitTimeS,
    estimatedWaitS: est.estimatedWaitS,
  };
}

function advanceCrossingQueue(crossing, turnDurationMin) {
  if (crossing.status !== "ready" || !Array.isArray(crossing.queue) || crossing.queue.length === 0) {
    return { crossed: [], remaining: crossing.queue ? crossing.queue.length : 0 };
  }
  const perTurn = (crossing.throughputVehPerH / 60) * turnDurationMin;
  const totalSlots = (crossing.queueCarry ?? 0) + perTurn;
  const count = Math.floor(totalSlots);
  crossing.queueCarry = r3(totalSlots - count);
  const crossed = [];
  for (let i = 0; i < count && crossing.queue.length > 0; i++) {
    crossed.push(crossing.queue.shift());
  }
  return { crossed, remaining: crossing.queue.length };
}

// ---------------------------------------------------------------------------
// Разборка переправы и возврат запаса
// ---------------------------------------------------------------------------

export function startCrossingDismantle(state, unitId, crossingId) {
  const eng = ensureCrossingState(state);
  const crossing = eng.crossings.find((c) => c && c.id === crossingId);
  if (!crossing) {
    return { ok: false, reason: "crossing_not_found", reasonRu: `Переправа '${String(crossingId)}' не найдена`, crossing: null };
  }
  if (crossing.status !== "ready" && crossing.status !== "building") {
    return { ok: false, reason: "cannot_dismantle", reasonRu: `Переправу в состоянии '${crossing.status}' нельзя разобрать`, crossing: null };
  }
  const unit = findUnit(state, unitId);
  if (!unit || unit.alive === false) {
    return { ok: false, reason: "unit_not_found", reasonRu: `Подразделение '${String(unitId)}' не найдено или уничтожено`, crossing: null };
  }
  if (!resolveEngineerUnitType(unit)) {
    return { ok: false, reason: "not_engineer_unit", reasonRu: "Разборку переправы может выполнять только инженерное подразделение", crossing: null };
  }
  if (unit.side && normalizeSide(unit.side) !== crossing.side) {
    return { ok: false, reason: "wrong_side", reasonRu: "Нельзя разобрать чужую переправу в штатном порядке", crossing: null };
  }

  if (crossing.registered) {
    removeCrossing(state, crossing.id);
    crossing.registered = false;
  }
  crossing.status = "dismantling";
  crossing.dismantleUnitId = unit.id;
  crossing.dismantleProgressMin = 0;
  crossing.queue = [];
  crossing.unitsOnCrossing = [];

  const turn = isNum(state.turn) ? state.turn : (eng.turn ?? 0);
  eng.crossingLog.push({
    turn,
    event: "crossing_dismantle_started",
    crossingId: crossing.id,
    unitId: unit.id,
  });

  return { ok: true, reason: null, reasonRu: null, crossing: clone(crossing) };
}

// ---------------------------------------------------------------------------
// Пошаговый прогресс переправ (строительство, разборка, очередь, разведка)
// ---------------------------------------------------------------------------

export function stepCrossingsTurn(state, opts = {}) {
  const eng = state?.engineering;
  if (!eng || !Array.isArray(eng.crossings) || eng.crossings.length === 0) {
    return {
      turn: isNum(opts.turn) ? opts.turn : (isNum(state?.turn) ? state.turn : 0),
      built: [],
      completed: [],
      dismantled: [],
      halted: [],
      queueAdvanced: [],
      detections: [],
      logEntries: [],
    };
  }

  const turn = isNum(opts.turn) ? opts.turn : (isNum(state.turn) ? state.turn : (eng.turn ?? 0));
  const turnDurationMin = isNum(opts.turnDurationMin) && opts.turnDurationMin > 0
    ? opts.turnDurationMin
    : (isNum(state.turnDurationMin) && state.turnDurationMin > 0 ? state.turnDurationMin : 5);
  const logStart = eng.crossingLog.length;

  const built = [];
  const completed = [];
  const dismantled = [];
  const halted = [];
  const queueAdvanced = [];

  for (const c of eng.crossings) {
    if (!c) continue;
    if (c.status === "building") {
      const builder = findUnit(state, c.builderUnitId);
      if (!builder || builder.alive === false) {
        c.haltedByFire = true;
        halted.push({ crossingId: c.id, reason: "builder_unavailable" });
        continue;
      }
      const sup = resolveUnitSuppression(builder, opts);
      const underFire = resolveUnitUnderFire(builder, opts);
      const smoke = getSmokeCoverAtCrossing(state, c);
      const speed = computeWorkSpeedMultiplier(sup, underFire, smoke.density);

      if (speed.halted || speed.mult <= 0) {
        c.haltedByFire = true;
        halted.push({
          crossingId: c.id,
          reason: "suppressed",
          suppression: sup,
          effectiveSuppression: speed.effectiveSuppression,
          smokeDensity: smoke.density,
        });
        eng.crossingLog.push({
          turn,
          event: "crossing_build_halted",
          crossingId: c.id,
          unitId: builder.id,
          suppression: sup,
          smokeDensity: smoke.density,
        });
        continue;
      }

      c.haltedByFire = false;
      const deltaMin = r2(turnDurationMin * speed.mult);
      c.progressMin = r2(Math.min(c.totalBuildMin, c.progressMin + deltaMin));
      built.push({
        crossingId: c.id,
        deltaMin,
        progressMin: c.progressMin,
        totalBuildMin: c.totalBuildMin,
        speedMult: speed.mult,
        smokeDensity: smoke.density,
      });

      if (c.progressMin >= c.totalBuildMin) {
        c.status = "ready";
        c.completedTurn = turn;
        const regSpec = buildWaterRegistrySpec(c);
        const registered = registerCrossing(state, regSpec);
        c.registered = true;
        c.waitTimeS = registered.waitTimeS;
        completed.push({ crossingId: c.id, type: c.type, registered });
        eng.crossingLog.push({
          turn,
          event: "crossing_completed",
          crossingId: c.id,
          type: c.type,
          waterCrossingType: c.waterCrossingType,
        });
      }
    } else if (c.status === "dismantling") {
      const worker = findUnit(state, c.dismantleUnitId || c.builderUnitId);
      if (!worker || worker.alive === false) {
        halted.push({ crossingId: c.id, reason: "worker_unavailable" });
        continue;
      }
      const sup = resolveUnitSuppression(worker, opts);
      const underFire = resolveUnitUnderFire(worker, opts);
      const smoke = getSmokeCoverAtCrossing(state, c);
      const speed = computeWorkSpeedMultiplier(sup, underFire, smoke.density);

      if (speed.halted || speed.mult <= 0) {
        c.haltedByFire = true;
        halted.push({ crossingId: c.id, reason: "suppressed", suppression: sup });
        continue;
      }
      c.haltedByFire = false;
      const deltaMin = r2(turnDurationMin * speed.mult);
      c.dismantleProgressMin = r2(Math.min(c.recoveryTimeMin, c.dismantleProgressMin + deltaMin));

      if (c.dismantleProgressMin >= c.recoveryTimeMin) {
        c.status = "dismantled";
        if (c.registered) {
          removeCrossing(state, c.id);
          c.registered = false;
        }
        let returned = 0;
        if (!c.stockReturned && c.stockKey && c.stockConsumed > 0) {
          returned = Math.round(c.stockConsumed * (c.recoverableStockFraction ?? 1));
          const stockObj = ensureBridgeParkStock(worker);
          stockObj[c.stockKey] = (stockObj[c.stockKey] ?? 0) + returned;
          c.stockReturned = true;
        }
        dismantled.push({ crossingId: c.id, stockKey: c.stockKey, stockReturned: returned });
        eng.crossingLog.push({
          turn,
          event: "crossing_dismantled",
          crossingId: c.id,
          unitId: worker.id,
          stockKey: c.stockKey,
          stockReturned: returned,
        });
      }
    } else if (c.status === "ready") {
      const q = advanceCrossingQueue(c, turnDurationMin);
      if (q.crossed.length > 0) {
        queueAdvanced.push({ crossingId: c.id, crossedUnitIds: q.crossed, remaining: q.remaining });
      }
    }
  }

  const detections = [];
  if (opts.updateFow) {
    for (const side of ["zsu", "rf"]) {
      const det = evaluateCrossingDetection(state, side, opts.env || {});
      if (det.newlyDetectedIds.length > 0) detections.push(det);
    }
  }

  return {
    turn,
    built,
    completed,
    dismantled,
    halted,
    queueAdvanced,
    detections,
    logEntries: clone(eng.crossingLog.slice(logStart)),
  };
}

// ---------------------------------------------------------------------------
// Повреждение и уничтожение переправы (артиллерия / авиация)
// ---------------------------------------------------------------------------

function applyCollapseLossesToUnit(unit, rng) {
  const dr = CROSSING_RULES.damageRules;
  const entry = {
    unitId: unit.id ?? null,
    side: unit.side ?? null,
    kia: 0,
    wounded: 0,
    vehiclesDamaged: 0,
    suppressionAdded: 0,
  };

  if (Array.isArray(unit.soldiers) && unit.soldiers.length > 0) {
    for (const s of unit.soldiers) {
      if (!s || s.alive === false || s.status === "kia" || s.kia === true) continue;
      if (!rng.chance(dr.collapseSoldierLossChance)) continue;
      if (rng.chance(0.35)) {
        s.alive = false;
        s.status = "kia";
        s.kia = true;
        entry.kia += 1;
      } else {
        const severity = rng.chance(0.5) ? "severe" : "moderate";
        try {
          inflictWound(s, { severity, cause: "crossing_collapse" });
        } catch {
          s.status = "wounded";
          s.woundSeverity = severity;
        }
        entry.wounded += 1;
      }
    }
  }

  if (Array.isArray(unit.vehicles) && unit.vehicles.length > 0) {
    for (const v of unit.vehicles) {
      if (!v || typeof v !== "object" || v.destroyed === true) continue;
      if (rng.chance(dr.collapseVehicleDamageChance)) {
        v.damaged = true;
        if (rng.chance(0.5)) v.destroyed = true;
        entry.vehiclesDamaged += 1;
      }
    }
  } else if (unit.moverClass === "wheeled" || unit.moverClass === "tracked") {
    if (rng.chance(dr.collapseVehicleDamageChance)) {
      unit.damaged = true;
      entry.vehiclesDamaged += 1;
    }
  }

  const prevSup = isNum(unit.suppression) ? unit.suppression : 0;
  const addSup = dr.collapseSuppressionAdd ?? 35;
  unit.suppression = r1(clamp(prevSup + addSup, 0, 100));
  entry.suppressionAdded = r1(unit.suppression - prevSup);
  return entry;
}

function collectUnitsOnCrossing(state, crossing, opts = {}) {
  const ids = new Set();
  if (Array.isArray(crossing.unitsOnCrossing)) {
    for (const id of crossing.unitsOnCrossing) if (id) ids.add(id);
  }
  if (Array.isArray(opts.unitsOnCrossing)) {
    for (const u of opts.unitsOnCrossing) {
      if (typeof u === "string") ids.add(u);
      else if (u && u.id) ids.add(u.id);
    }
  }
  const anchor = crossingAnchorPoint(crossing, state);
  const proxRadius = Math.max(15, (crossing.widthM ?? 20) * 0.5);
  const units = [];
  for (const u of state?.units || []) {
    if (!u || u.alive === false) continue;
    if (ids.has(u.id)) {
      units.push(u);
      continue;
    }
    if (opts.includeNearby !== false && anchor && u.position) {
      const d = distanceMeters(u.position, anchor, state);
      if (d <= proxRadius && u.id !== crossing.builderUnitId) {
        units.push(u);
      }
    }
  }
  return units;
}

export function applyCrossingDamage(state, crossingId, damageSpec = {}, opts = {}) {
  const eng = ensureCrossingState(state);
  const crossing = eng.crossings.find((c) => c && c.id === crossingId);
  if (!crossing) {
    return { ok: false, reason: "crossing_not_found", crossingId, damaged: false, destroyed: false, removedFromRegistry: false, damageApplied: 0, losses: [] };
  }
  if (crossing.status === "destroyed" || crossing.status === "dismantled") {
    return { ok: true, crossingId, damaged: false, destroyed: crossing.status === "destroyed", removedFromRegistry: false, damageApplied: 0, hpBefore: crossing.hp, hpAfter: crossing.hp, smokeDensity: 0, smokeMitigation: 0, losses: [] };
  }

  const dr = CROSSING_RULES.damageRules;
  const sm = CROSSING_RULES.smokeRules;
  let rawDamage = 0;
  if (isNum(damageSpec.damage) && damageSpec.damage > 0) {
    rawDamage = damageSpec.damage;
  } else {
    const source = String(damageSpec.source ?? "artillery").toLowerCase();
    const base = source === "air" || source === "airstrike" ? dr.baseAirDamage : dr.baseArtilleryDamage;
    const lethality = isNum(damageSpec.lethality) ? damageSpec.lethality : 1;
    const hits = isNum(damageSpec.hits) ? damageSpec.hits : 1;
    const distM = isNum(damageSpec.distanceM) ? damageSpec.distanceM : 0;
    const factor = distM <= dr.directHitRadiusM
      ? 1
      : (distM <= dr.blastRadiusM ? clamp(1 - (distM - dr.directHitRadiusM) / (dr.blastRadiusM - dr.directHitRadiusM), 0.1, 1) : 0);
    rawDamage = base * lethality * hits * factor;
  }

  const smoke = opts.ignoreSmoke ? { covered: false, density: 0 } : getSmokeCoverAtCrossing(state, crossing);
  const smokeMitigation = smoke.covered
    ? clamp(smoke.density * (sm.maxFireDamageMitigation ?? 0.45), 0, sm.maxFireDamageMitigation ?? 0.45)
    : 0;
  const damageApplied = r1(Math.max(0, rawDamage * (1 - smokeMitigation)));
  const hpBefore = crossing.hp;
  crossing.hp = r1(Math.max(0, crossing.hp - damageApplied));
  const hpAfter = crossing.hp;

  let destroyed = false;
  let removedFromRegistry = false;
  const losses = [];

  if (crossing.hp <= 0) {
    destroyed = true;
    crossing.status = "destroyed";
    if (crossing.registered) {
      removedFromRegistry = removeCrossing(state, crossing.id);
      crossing.registered = false;
    } else {
      removedFromRegistry = removeCrossing(state, crossing.id);
    }
    const { rng, persist } = resolveRng(state, opts.rng);
    const affected = collectUnitsOnCrossing(state, crossing, opts);
    for (const u of affected) {
      losses.push(applyCollapseLossesToUnit(u, rng));
    }
    if (persist) persist();
    crossing.queue = [];
    crossing.unitsOnCrossing = [];
  }

  const turn = isNum(opts.turn) ? opts.turn : (isNum(state.turn) ? state.turn : (eng.turn ?? 0));
  eng.crossingLog.push({
    turn,
    event: destroyed ? "crossing_destroyed" : "crossing_damaged",
    crossingId: crossing.id,
    source: damageSpec.source ?? "artillery",
    damageApplied,
    hpAfter,
    smokeMitigation: r3(smokeMitigation),
    lossesCount: losses.length,
  });

  return {
    ok: true,
    crossingId: crossing.id,
    damaged: damageApplied > 0,
    destroyed,
    removedFromRegistry,
    damageApplied,
    hpBefore,
    hpAfter,
    smokeDensity: smoke.density,
    smokeMitigation: r3(smokeMitigation),
    losses,
  };
}

/**
 * Хук для интеграции с applyIndirectFireImpacts (артиллерия / авиация):
 * оценивает разрывы impacts по всем активным переправам.
 */
export function applyIndirectFireToCrossings(state, impacts = [], spec = {}, opts = {}) {
  const eng = state?.engineering;
  if (!eng || !Array.isArray(eng.crossings) || eng.crossings.length === 0 || !Array.isArray(impacts) || impacts.length === 0) {
    return { results: [], destroyedIds: [] };
  }
  const dr = CROSSING_RULES.damageRules;
  const results = [];
  const destroyedIds = [];
  const source = spec.source ?? opts.source ?? "artillery";
  const lethality = isNum(spec.lethality) ? spec.lethality : 1;

  for (const c of eng.crossings) {
    if (!c || c.status === "destroyed" || c.status === "dismantled") continue;
    const anchor = crossingAnchorPoint(c, state);
    if (!anchor) continue;
    let totalDamage = 0;
    const base = source === "air" || source === "airstrike" ? dr.baseAirDamage : dr.baseArtilleryDamage;
    for (const imp of impacts) {
      const pt = resolveCrossingPoint(imp?.position ?? imp, state);
      if (!pt) continue;
      const d = distanceMeters(anchor, pt, state);
      if (d > dr.blastRadiusM) continue;
      const factor = d <= dr.directHitRadiusM
        ? 1
        : clamp(1 - (d - dr.directHitRadiusM) / (dr.blastRadiusM - dr.directHitRadiusM), 0.1, 1);
      totalDamage += base * lethality * factor;
    }
    if (totalDamage > 0) {
      const res = applyCrossingDamage(state, c.id, { damage: totalDamage, source }, opts);
      results.push(res);
      if (res.destroyed) destroyedIds.push(c.id);
    }
  }
  return { results, destroyedIds };
}

// ---------------------------------------------------------------------------
// Туман войны (FOW) и обнаружение переправ через сенсорную модель
// ---------------------------------------------------------------------------

export function evaluateCrossingDetection(state, observerSide, env = {}) {
  const side = normalizeSide(observerSide);
  const eng = state?.engineering;
  if (!eng || !Array.isArray(eng.crossings) || eng.crossings.length === 0) {
    return { side, detectedIds: [], newlyDetectedIds: [], evaluations: [] };
  }

  const turn = isNum(state.turn) ? state.turn : (eng.turn ?? 0);
  const observers = (state.units || []).filter(
    (u) => u && u.alive !== false && u.side && normalizeSide(u.side) === side && u.position
  );
  const smokeScreens = getActiveSmokeScreens(state);
  const mergedEnv = {
    ...env,
    terrain: env.terrain ?? state.terrainEnv ?? state.env ?? undefined,
    smokeClouds: env.smokeClouds ?? smokeScreens,
    smokeScreens: env.smokeScreens ?? smokeScreens,
  };

  const detectedIds = [];
  const newlyDetectedIds = [];
  const evaluations = [];

  for (const c of eng.crossings) {
    if (!c || c.side === side || c.status === "dismantled") continue;
    const anchor = crossingAnchorPoint(c, state);
    if (!anchor) continue;

    if (!c.detectedBy || typeof c.detectedBy !== "object") c.detectedBy = {};
    if (!c.intelBySide || typeof c.intelBySide !== "object") c.intelBySide = {};

    const targetProxy = {
      id: c.id,
      side: c.side,
      position: anchor,
      type: "vehicle",
      sizeClass: "vehicle",
      moving: c.status === "building" || c.status === "dismantling",
      camouflaged: c.status === "ready" && c.type === "ford_prep",
    };

    let bestDet = null;
    for (const obs of observers) {
      const det = evaluateDetection(obs, targetProxy, mergedEnv, null);
      if (!bestDet || det.detectionScore > bestDet.detectionScore) {
        bestDet = { ...det, observerId: obs.id };
      }
    }

    if (bestDet) {
      evaluations.push({
        crossingId: c.id,
        observerId: bestDet.observerId,
        canSee: bestDet.canSee,
        level: bestDet.level,
        distanceM: r1(bestDet.distanceM),
        smokeTransmittance: bestDet.smokeTransmittance,
      });
    }

    if (bestDet && bestDet.canSee) {
      const wasDetected = Boolean(c.detectedBy[side]);
      c.detectedBy[side] = true;
      c.intelBySide[side] = {
        level: bestDet.level,
        detectedTurn: c.intelBySide[side]?.detectedTurn ?? turn,
        lastSeenTurn: turn,
        observerId: bestDet.observerId,
      };
      detectedIds.push(c.id);
      if (!wasDetected) newlyDetectedIds.push(c.id);
    } else if (c.detectedBy[side]) {
      detectedIds.push(c.id);
    }
  }

  return { side, detectedIds, newlyDetectedIds, evaluations };
}

/**
 * Возвращает Known-представление переправ для стороны.
 * Противник видит чужую переправу (строящуюся или готовую) только после обнаружения
 * сенсорной моделью (crossing.detectedBy[side] === true), никогда напрямую из Actual.
 */
export function getKnownCrossingsForSide(state, side, opts = {}) {
  const eng = state?.engineering;
  if (!eng || !Array.isArray(eng.crossings)) return [];
  const normSide = side ? normalizeSide(side) : null;
  const fogEnabled = opts.fogEnabled !== false;
  const includeDismantled = opts.includeDismantled === true;

  return eng.crossings
    .filter((c) => {
      if (!c) return false;
      if (!includeDismantled && c.status === "dismantled") return false;
      if (!fogEnabled || !normSide) return true;
      if (c.side === normSide) return true;
      return Boolean(c.detectedBy && c.detectedBy[normSide]);
    })
    .map((c) => {
      const copy = clone(c);
      // Для противника скрываем внутренние служебные поля запаса строителя
      if (fogEnabled && normSide && c.side !== normSide) {
        delete copy.stockConsumed;
        delete copy.stockKey;
        delete copy.builderUnitId;
        delete copy.dismantleUnitId;
      }
      return copy;
    });
}
