// src/engineering_crossings.js — Инженерные переправы (WAR-52, ч. 2):
// подготовка бродов, десантные лодки, паромы, понтонные мосты (ПМП),
// механизированные мосты (МТУ/ТММ и танковые мостоукладчики западного образца),
// восстановление повреждённых мостов.
//
// Чистый ES-модуль, 100% офлайн, без привязки к местности и без сценарных триггеров.
// Случайность — только через детерминированный ГПСЧ (state.rng / ./rng.js).

import { createRng } from "./rng.js";
import { toUtm, utmToLatLon, latLonToUtm, utmToMgrs, parseMgrs } from "./mgrs.js";
import { resolveBattleFrame, contextBattleFrame, frameOfPoint } from "./battle_grid_frame.js";
import { registerCrossing, removeCrossing, listCrossings, withUtmZone, CROSSING_TYPE_LABELS_RU } from "./battle_terrain_water.js";
import { getActiveSmokeScreens } from "./smoke_registry.js";
import { evaluateDetection, normalizeSide, otherSide } from "./fow_istar.js";
import { inflictWound } from "./soldier_model.js";
import { clone, isNum, clamp, r2, resolveStateFrame, resolveCrossingPoint, isDict, hasTerrainCrossings, mapTerrain, terrainFrame, getCrossingBankPoints } from "./crossing_bank_points.js";
export { resolveCrossingPoint, getCrossingBankPoints } from "./crossing_bank_points.js";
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




function r1(v) {
  return Math.round(v * 10) / 10;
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
  if (crossing.origin === "map") {
    const pts = Array.isArray(crossing.polyline) && crossing.polyline.length > 0 ? crossing.polyline
      : (Array.isArray(crossing.polygon) ? crossing.polygon : []);
    if (pts.length === 0) return null;
    if (Array.isArray(crossing.polyline) && crossing.polyline.length >= 2) {
      const a = resolveCrossingPoint(pts[0], state);
      const b = resolveCrossingPoint(pts[pts.length - 1], state);
      if (pts.length === 2 && a && b) {
        return resolveCrossingPoint({ lat: (a.lat + b.lat) / 2, lon: (a.lon + b.lon) / 2 }, state);
      }
      return resolveCrossingPoint(pts[Math.floor(pts.length / 2)], state);
    }
    const resolved = pts.map((q) => resolveCrossingPoint(q, state)).filter(Boolean);
    if (!resolved.length) return null;
    return resolveCrossingPoint({
      lat: resolved.reduce((sum, q) => sum + q.lat, 0) / resolved.length,
      lon: resolved.reduce((sum, q) => sum + q.lon, 0) / resolved.length,
    }, state);
  }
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

  // Сначала проверяются прежние формы, чтобы не менять результат для ранее распознававшихся подразделений.
  const rules = CROSSING_RULES.unitTypeAliases;
  if (rules && Array.isArray(rules.fields) && rules.aliases) {
    for (const field of rules.fields) {
      const value = unit[field];
      const values = field === "tags" ? (Array.isArray(value) ? value : []) : [value];
      for (const c of values) {
        const tok = normalizeToken(c);
        if (!tok) continue;
        if (Object.prototype.hasOwnProperty.call(rules.aliases, tok)) {
          const mapped = rules.aliases[tok];
          if (ENGINEER_UNIT_TYPES.has(mapped)) return mapped;
        } else if (ENGINEER_UNIT_TYPES.has(tok)) {
          return tok;
        }
      }
    }
  }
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

function bridgeItemCount(item) {
  if (!item || typeof item !== "object") return 1;
  if (item.destroyed === true || item.alive === false || item.operational === false || item.damageState?.destroyed === true) return 0;
  for (const k of ["current", "count", "quantity", "qty", "authorized"]) {
    if (item[k] !== undefined && item[k] !== null) {
      return isNum(item[k]) ? Math.max(0, Math.floor(item[k])) : 0;
    }
  }
  return 1;
}

function bridgeItemMapping(item) {
  const mapping = CROSSING_RULES.bridgeParkDerivation?.items ?? {};
  const keys = typeof item === "string" ? [item]
    : (item && typeof item === "object"
      ? [item.id, item.equipmentId, item.type, item.kind, item.vehicleType, item.category,
         item.combatProfileId, item.profileId, item.code, item.name, item.labelRu]
      : []);
  for (const k of keys) {
    if (typeof k !== "string") continue;
    const token = k.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(mapping, token)) return mapping[token];
  }
  return null;
}

function bridgeInventory(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") return [value];
  if (!value || typeof value !== "object") return [];
  // Одиночная машина (например, unit.vehicle) либо словарь «средство -> количество».
  if (["id", "equipmentId", "type", "kind", "vehicleType", "combatProfileId", "profileId", "code"].some((k) => typeof value[k] === "string")) {
    return [value];
  }
  const out = [];
  for (const [k, v] of Object.entries(value)) {
    if (isNum(v)) out.push({ id: k, count: v });
    else if (v && typeof v === "object" && !Array.isArray(v)) out.push({ id: k, ...v });
  }
  return out;
}

function bridgeInventoryGroups(unit) {
  const groups = [];
  const add = (value) => {
    const list = bridgeInventory(value);
    if (list.length) groups.push(list);
  };
  const sources = [unit];
  if (unit.toe && typeof unit.toe === "object") {
    if (Array.isArray(unit.toe)) add(unit.toe);
    else sources.push(unit.toe);
  }
  for (const src of sources) {
    for (const field of ["engineeringEquipment", "engineeringVehicles", "equipment", "vehicles", "vehicle", "gear", "ovt", "assets",
      "vehicleType", "profileId", "combatProfileId", "vehicleProfileId"]) {
      add(src[field]);
    }
  }
  return groups;
}

function deriveBridgeParkStock(unit) {
  const engType = resolveEngineerUnitType(unit);
  const defaults = CROSSING_RULES.defaultBridgeParkStock[engType] ?? CROSSING_RULES.defaultBridgeParkStock.engineer;
  const totals = {};
  for (const group of bridgeInventoryGroups(unit)) {
    const fixed = {};
    const counted = {};
    for (const item of group) {
      const m = bridgeItemMapping(item);
      if (!m) continue;
      const count = bridgeItemCount(item);
      if (count <= 0) continue;
      const key = m.stockKey;
      if (m.useUnitDefault) {
        const legacy = defaults[key];
        const amount = isNum(legacy) && legacy > 0 ? legacy : m.perItem;
        fixed[key] = Math.max(fixed[key] ?? 0, amount);
      } else {
        counted[key] = (counted[key] ?? 0) + m.perItem * count;
      }
    }
    for (const key of Object.keys(CROSSING_RULES.stockLabelsRu)) {
      const amount = Math.max(fixed[key] ?? 0, counted[key] ?? 0);
      if (amount > 0) totals[key] = Math.max(totals[key] ?? 0, amount);
    }
  }
  const out = {};
  for (const key of Object.keys(CROSSING_RULES.stockLabelsRu)) {
    if (totals[key] > 0) out[key] = totals[key];
  }
  return out;
}

export function getBridgeParkStock(unit) {
  if (!unit || typeof unit !== "object") return {};
  if (unit.bridgeParkStock && typeof unit.bridgeParkStock === "object") {
    return clone(unit.bridgeParkStock);
  }
  return deriveBridgeParkStock(unit);
}

export function ensureBridgeParkStock(unit, opts = {}) {
  if (!unit || typeof unit !== "object") return {};
  if (unit.bridgeParkStock && typeof unit.bridgeParkStock === "object") {
    return unit.bridgeParkStock;
  }
  const engType = resolveEngineerUnitType(unit);
  if (!engType && !opts.force) return {};
  const derived = deriveBridgeParkStock(unit);
  if (Object.keys(derived).length === 0) return {};
  unit.bridgeParkStock = clone(derived);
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
  const mappedVehicles = new Set();
  for (const group of bridgeInventoryGroups(unit)) {
    for (const item of group) {
      const m = bridgeItemMapping(item);
      if (!m || bridgeItemCount(item) <= 0) continue;
      for (const e of m.providesEquipment || []) equipSet.add(e);
      for (const v of m.providesVehicles || []) mappedVehicles.add(v);
    }
  }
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
  for (const v of mappedVehicles) vehSet.add(v);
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
  const stockObj = getBridgeParkStock(unit);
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

  if (spec.mapCrossingId != null) {
    if (typeSpecId(spec) !== "bridge_repair" || !isMapCrossingId(state, spec.mapCrossingId, spec)) {
      return { ok: false, reason: "invalid_repair_target", reasonRu: "Восстанавливаемая переправа карты не найдена или указан неверный тип работ", crossing: null };
    }
    initMapCrossings(state, spec);
  }
  {
    const explicit = typeof spec.id === "string" && spec.id.trim() ? spec.id.trim() : null;
    if (explicit && isMapCrossingId(state, explicit, spec)) {
      return { ok: false, reason: "duplicate_crossing_id", reasonRu: "Переправа карты с таким идентификатором уже существует", crossing: null };
    }
  }

  const { unit, side, typeSpec, waterSegment, position, polyline, site, requirements } = v;
  const stockObj = ensureBridgeParkStock(unit);
  stockObj[requirements.stockKey] = Math.max(0, (stockObj[requirements.stockKey] ?? 0) - requirements.stockRequired);

  let id = typeof spec.id === "string" && spec.id.trim()
    ? spec.id.trim()
    : `xing_${typeSpec.id}_${eng.crossings.length + 1}`;
  if (!(typeof spec.id === "string" && spec.id.trim())) {
    let suffix = eng.crossings.length + 1;
    while (isMapCrossingId(state, id, spec)) {
      suffix += 1;
      id = `xing_${typeSpec.id}_${suffix}`;
    }
  }

  const turn = isNum(state.turn) ? state.turn : (eng.turn ?? 0);
  const crossing = {
    id,
    origin: "engineered",
    ...(spec.mapCrossingId != null ? { mapCrossingId: String(spec.mapCrossingId) } : {}),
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
  if (crossing.mapCrossingId && crossing.status === "ready") {
    return { ok: false, reason: "cannot_dismantle", reasonRu: "Восстановленная переправа карты остаётся на месте", crossing: null };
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
  let eng = state?.engineering;
  let hasMap = false;
  if (isDict(state)) {
    hasMap = isDict(eng?.mapCrossingBaseline) || collectMapCrossings(state, opts).entries.size > 0;
    if (hasMap) {
      initMapCrossings(state, opts);
      eng = state.engineering;
    }
  }
  if (!eng || !Array.isArray(eng.crossings) || eng.crossings.length === 0 || (hasMap && eng.crossings.length === 0)) {
    const detections = [];
    if (hasMap && opts.updateFow) {
      const detectionEnv = stepDetectionEnv(opts);
      for (const side of ["zsu", "rf"]) {
        const det = evaluateCrossingDetection(state, side, detectionEnv);
        if (det.newlyDetectedIds.length > 0 || det.changedMapCrossingIds?.length > 0) detections.push(det);
      }
    }
    return {
      turn: isNum(opts.turn) ? opts.turn : (isNum(state?.turn) ? state.turn : 0),
      built: [],
      completed: [],
      dismantled: [],
      halted: [],
      queueAdvanced: [],
      detections,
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
        if (c.mapCrossingId) {
          const restored = restoreMapCrossing(state, c.mapCrossingId, opts);
          c.registered = false;
          completed.push({ crossingId: c.id, type: c.type, registered: null, restoredMapCrossing: restored.crossing ?? null });
          eng.crossingLog.push({
            turn,
            event: "crossing_completed",
            crossingId: c.id,
            type: c.type,
            waterCrossingType: c.waterCrossingType,
          });
          continue;
        }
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
          let stockObj = ensureBridgeParkStock(worker);
          if (!(worker.bridgeParkStock && typeof worker.bridgeParkStock === "object")) {
            worker.bridgeParkStock = {};
            stockObj = worker.bridgeParkStock;
          }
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
      const det = evaluateCrossingDetection(state, side, stepDetectionEnv(opts));
      if (det.newlyDetectedIds.length > 0 || det.changedMapCrossingIds?.length > 0) detections.push(det);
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
  let crossing = eng.crossings.find((c) => c && c.id === crossingId);
  const isMap = !crossing && isMapCrossingId(state, crossingId, opts);
  if (isMap) crossing = materializeMapCrossing(state, crossingId, opts);
  const previousMapStatus = isMap && crossing ? crossing.status : null;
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
    if (isMap) {
      removedFromRegistry = unregisterMapCrossing(state, crossing.id, opts);
    } else if (crossing.registered) {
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

  if (isMap && !destroyed && damageApplied > 0) crossing.status = "damaged";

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

  if (isMap && (damageApplied > 0 || destroyed)) notifyMapCrossing(opts, state, crossing.id, previousMapStatus);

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
  let eng = state?.engineering;
  if (!Array.isArray(impacts) || impacts.length === 0) return { results: [], destroyedIds: [] };
  const mapTargets = [];
  if (isDict(state)) {
    const collected = collectMapCrossings(state, opts);
    if (collected.entries.size > 0 || isDict(eng?.mapCrossingBaseline)) {
      const ids = initMapCrossings(state, opts);
      eng = state.engineering;
      for (const id of ids) {
        if (eng.crossings.some((c) => c && String(c.id) === id)) continue;
        const c = actualMapCrossing(state, id, collected);
        if (c) mapTargets.push(c);
      }
    }
  }
  if (!eng || !Array.isArray(eng.crossings) || (eng.crossings.length === 0 && mapTargets.length === 0)) {
    return { results: [], destroyedIds: [] };
  }
  const dr = CROSSING_RULES.damageRules;
  const results = [];
  const destroyedIds = [];
  const source = spec.source ?? opts.source ?? "artillery";
  const lethality = isNum(spec.lethality) ? spec.lethality : 1;

  for (const c of [...eng.crossings, ...mapTargets]) {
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
// Общеизвестные переправы карты и последние известные сторонам сведения
// ---------------------------------------------------------------------------


function own(o, k) {
  return isDict(o) && Object.prototype.hasOwnProperty.call(o, k);
}

function put(o, k, v) {
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
}

function mapTurn(state, opts = {}) {
  if (isNum(opts?.turn)) return opts.turn;
  return isNum(state?.turn) ? state.turn : (isNum(state?.engineering?.turn) ? state.engineering.turn : 0);
}



function mapPoint(p, frame) {
  if (!isDict(p)) return null;
  const out = {};
  for (const k of ["lat", "lon", "mgrs", "zone", "hemisphere", "eastingM", "northingM", "e", "n", "x", "y"]) {
    if (p[k] !== undefined && (typeof p[k] === "string" || isNum(p[k]))) out[k] = p[k];
  }
  if (!((isNum(out.lat) && isNum(out.lon)) || typeof out.mgrs === "string")) {
    if (out.zone === undefined && out.hemisphere === undefined && Number.isInteger(frame?.zone) &&
        (frame.hemisphere === "N" || frame.hemisphere === "S")) {
      out.zone = frame.zone;
      out.hemisphere = frame.hemisphere;
    }
  }
  return out;
}


function mapCrossingRecord(state, raw, terrain, id) {
  const frame = terrainFrame(state, terrain);
  const out = { id: String(id), origin: "map", type: raw.type ?? raw.kind ?? "crossing", side: null };
  if (isDict(raw.position)) out.position = mapPoint(raw.position, frame);
  for (const k of ["polyline", "polygon"]) {
    if (Array.isArray(raw[k])) out[k] = raw[k].map((p) => mapPoint(p, frame)).filter(Boolean);
  }
  if (!out.position && !out.polyline?.length && !out.polygon?.length) {
    const line = Array.isArray(raw.centerline) ? raw.centerline : (Array.isArray(raw.points) ? raw.points : null);
    if (line) out.polyline = line.map((p) => mapPoint(p, frame)).filter(Boolean);
    else if (isDict(raw.center)) out.position = mapPoint(raw.center, frame);
  }
  for (const k of ["widthM", "depthM", "highway", "surface", "allowedClasses", "allowedProfiles",
    "capacityT", "throughput", "waitTimeS", "labelRu", "source", "waterSegmentId"]) {
    const v = raw[k];
    if (v === null || typeof v === "string" || isNum(v)) out[k] = v;
    else if (Array.isArray(v)) out[k] = v.filter((x) => typeof x === "string");
  }
  if (!out.labelRu) out.labelRu = CROSSING_TYPE_LABELS_RU[out.type] ?? CROSSING_TYPE_LABELS_RU.crossing;

  const fallback = out.type === "ford" ? CROSSING_RULES.types.ford_prep.hp : CROSSING_RULES.types.bridge_repair.hp;
  const maxHp = isNum(raw.maxHp) && raw.maxHp > 0 ? raw.maxHp
    : (isNum(raw.hp) && raw.hp > fallback ? raw.hp : fallback);
  let hp = isNum(raw.hp) ? clamp(raw.hp, 0, maxHp) : maxHp;
  const rawStatus = typeof raw.status === "string" ? raw.status : null;
  let status;
  if (raw.destroyed === true || raw.removed === true || rawStatus === "destroyed" || rawStatus === "removed" || hp <= 0) {
    status = "destroyed";
    hp = 0;
  } else if (rawStatus === "damaged" || hp < maxHp) status = "damaged";
  else if (rawStatus === "repaired") status = "repaired";
  else status = "ready";
  out.status = status;
  out.hp = hp;
  out.maxHp = maxHp;
  return out;
}

function collectMapCrossings(state, opts = {}) {
  const entries = new Map();
  if (!isDict(state)) return { entries, terrain: null };
  const terrain = mapTerrain(state, opts);
  const engineered = new Set((Array.isArray(state.engineering?.crossings) ? state.engineering.crossings : [])
    .filter(Boolean).map((c) => String(c.id)));

  const add = (c, sourceKind, env) => {
    if (!isDict(c) || c.id === undefined || c.id === null || c.id === "") return;
    const id = String(c.id);
    if (engineered.has(id)) return;
    entries.set(id, { raw: c, sourceKind, terrain: env });
  };
  const addList = (list, sourceKind, env, type = null) => {
    if (!Array.isArray(list)) return;
    for (const c of list) {
      if (type && isDict(c)) add({ ...c, type: c.type ?? type }, sourceKind, env);
      else add(c, sourceKind, env);
    }
  };

  addList(state.waterCrossings, "state", null);
  addList(state.water?.crossings, "state", null);
  addList(state.maneuverEnv?.waterCrossings, "state", null);
  if (terrain) {
    addList(terrain.bridges, "terrain", terrain, "bridge");
    addList(terrain.fords, "terrain", terrain, "ford");
    addList(terrain.crossings, "terrain", terrain);
    addList(terrain.water?.crossings, "terrain", terrain);
    addList(terrain.waterCrossings, "terrain", terrain);
  }

  // Динамическая запись реестра MGRSPHYS перекрывает статическую с тем же id.
  const stateKey = state.terrainEnv && typeof state.terrainEnv === "object" ? state.terrainEnv
    : (state.env && typeof state.env === "object" ? state.env : state);
  for (const c of listCrossings(state)) {
    add(c, stateKey === state ? "state" : "terrain", stateKey === state ? null : stateKey);
  }
  if (terrain && terrain !== stateKey) {
    for (const c of listCrossings(terrain)) add(c, "terrain", terrain);
  }
  return { entries, terrain };
}

function knownMapSnapshot(c, turn = null) {
  return { ...clone(c), origin: "map", lastKnownTurn: turn };
}

function sortedMapIds(ids) {
  return [...ids].map(String).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Сохраняет исходное общеизвестное состояние переправ карты для обеих сторон.
 * Повторный вызов добавляет только ранее не сохранённые переправы.
 */
export function initMapCrossings(state, opts = {}) {
  if (!isDict(state)) throw new TypeError("initMapCrossings: требуется объект состояния state");
  const collected = collectMapCrossings(state, opts);
  const existing = state.engineering?.mapCrossingBaseline;
  if (collected.entries.size === 0 && !isDict(existing)) return [];
  const eng = ensureCrossingState(state);
  if (!isDict(eng.mapCrossingBaseline)) eng.mapCrossingBaseline = {};
  if (!isDict(eng.mapCrossingSources)) eng.mapCrossingSources = {};
  if (!isDict(eng.knownMapCrossings)) eng.knownMapCrossings = {};
  for (const side of ["zsu", "rf"]) {
    if (!isDict(eng.knownMapCrossings[side])) eng.knownMapCrossings[side] = {};
  }
  for (const id of sortedMapIds(collected.entries.keys())) {
    const e = collected.entries.get(id);
    if (!own(eng.mapCrossingBaseline, id)) {
      put(eng.mapCrossingBaseline, id, mapCrossingRecord(state, e.raw, e.terrain, id));
      put(eng.mapCrossingSources, id, e.sourceKind);
    }
  }
  for (const id of sortedMapIds(Object.keys(eng.mapCrossingBaseline))) {
    for (const side of ["zsu", "rf"]) {
      if (!own(eng.knownMapCrossings[side], id)) {
        put(eng.knownMapCrossings[side], id, knownMapSnapshot(eng.mapCrossingBaseline[id], null));
      }
    }
  }
  return sortedMapIds(Object.keys(eng.mapCrossingBaseline));
}

function actualMapCrossing(state, id, collected) {
  const eng = state.engineering;
  const overlay = eng.mapCrossings?.[id];
  if (own(eng.mapCrossings, id) && overlay) return clone(overlay);
  const entry = collected.entries.get(String(id));
  if (entry) return mapCrossingRecord(state, entry.raw, entry.terrain, id);
  const base = eng.mapCrossingBaseline?.[id];
  if (!base) return null;
  const source = eng.mapCrossingSources?.[id] ?? "terrain";
  // Местность может быть временно не подключена после загрузки сохранения.
  if (source === "terrain" && !collected.terrain) return clone(base);
  return { ...clone(base), status: "destroyed", hp: 0 };
}

function isMapCrossingId(state, id, opts = {}) {
  if (!isDict(state) || id === undefined || id === null) return false;
  const key = String(id);
  if ((state.engineering?.crossings || []).some((c) => c && String(c.id) === key)) return false;
  return own(state.engineering?.mapCrossingBaseline, key) || collectMapCrossings(state, opts).entries.has(key);
}

function materializeMapCrossing(state, id, opts = {}) {
  initMapCrossings(state, opts);
  const key = String(id);
  const eng = ensureCrossingState(state);
  if (!isDict(eng.mapCrossings)) eng.mapCrossings = {};
  if (!own(eng.mapCrossings, key)) {
    const actual = actualMapCrossing(state, key, collectMapCrossings(state, opts));
    if (!actual) return null;
    put(eng.mapCrossings, key, actual);
  }
  return eng.mapCrossings[key];
}

function notifyMapCrossing(opts, state, id, previousStatus) {
  if (typeof opts?.onMapCrossingChange !== "function") return;
  const c = state.engineering?.mapCrossings?.[id];
  opts.onMapCrossingChange({
    crossingId: String(id),
    previousStatus,
    status: c?.status ?? null,
    crossing: c ? clone(c) : null,
  });
}

function unregisterMapCrossing(state, id, opts = {}) {
  let removed = removeCrossing(state, String(id));
  const terrain = mapTerrain(state, opts);
  if (terrain) removed = removeCrossing(terrain, String(id)) || removed;
  return removed;
}

/** Учёт удаления переправы карты внешним модулем. Вызывать до удаления из данных местности. */
export function removeMapCrossing(state, crossingId, opts = {}) {
  if (!isMapCrossingId(state, crossingId, opts)) {
    return { ok: false, reason: "crossing_not_found", reasonRu: "Переправа карты не найдена", crossingId };
  }
  const c = materializeMapCrossing(state, crossingId, opts);
  const previousStatus = c.status;
  c.status = "destroyed";
  c.hp = 0;
  const removedFromRegistry = unregisterMapCrossing(state, crossingId, opts);
  state.engineering.crossingLog.push({ turn: mapTurn(state, opts), event: "map_crossing_removed", crossingId: c.id });
  notifyMapCrossing(opts, state, c.id, previousStatus);
  return { ok: true, reason: null, reasonRu: null, crossingId: c.id, removedFromRegistry, crossing: clone(c) };
}

/** Завершённое восстановление переправы карты; сведения о нём стороны получают только через обнаружение. */
export function restoreMapCrossing(state, crossingId, opts = {}) {
  if (!isMapCrossingId(state, crossingId, opts)) {
    return { ok: false, reason: "crossing_not_found", reasonRu: "Переправа карты не найдена", crossingId };
  }
  const c = materializeMapCrossing(state, crossingId, opts);
  const previousStatus = c.status;
  c.status = "repaired";
  c.hp = c.maxHp;
  c.repaired = true;

  const key = String(crossingId);
  const staticPresent = (() => {
    const terrain = mapTerrain(state, opts);
    const lists = [
      state.waterCrossings, state.water?.crossings, state.maneuverEnv?.waterCrossings,
      terrain?.waterCrossings, terrain?.water?.crossings, terrain?.crossings, terrain?.bridges, terrain?.fords,
    ];
    return lists.some((list) => Array.isArray(list) && list.some((x) => isDict(x) && String(x.id) === key &&
      !x.destroyed && !x.removed && x.status !== "destroyed" && x.status !== "removed"));
  })();
  if (!staticPresent) {
    const spec = { id: key, type: c.type, labelRu: c.labelRu };
    if (c.position) spec.position = resolveCrossingPoint(c.position, state);
    if (Array.isArray(c.polyline) && c.polyline.length >= 2) spec.polyline = c.polyline.map((p) => resolveCrossingPoint(p, state));
    if (Array.isArray(c.polygon) && c.polygon.length >= 3) spec.polygon = c.polygon.map((p) => resolveCrossingPoint(p, state));
    for (const k of ["allowedClasses", "capacityT", "throughput", "waitTimeS", "widthM", "depthM"]) {
      if (c[k] !== undefined && c[k] !== null) spec[k] = c[k];
    }
    const target = isDict(opts.terrainEnv) ? opts.terrainEnv : state;
    registerCrossing(target, spec);
  }
  state.engineering.crossingLog.push({ turn: mapTurn(state, opts), event: "map_crossing_repaired", crossingId: key });
  notifyMapCrossing(opts, state, key, previousStatus);
  return { ok: true, reason: null, reasonRu: null, crossingId: key, crossing: clone(c) };
}

function bestCrossingDetection(observers, targetProxy, mergedEnv) {
  let bestDet = null;
  for (const obs of observers) {
    const det = evaluateDetection(obs, targetProxy, mergedEnv, null);
    if (!bestDet || det.detectionScore > bestDet.detectionScore) {
      bestDet = { ...det, observerId: obs.id };
    }
  }
  return bestDet;
}

function detectionOpts(env = {}) {
  if (!isDict(env)) return {};
  const out = {};
  if (isDict(env.terrainEnv)) out.terrainEnv = env.terrainEnv;
  else if (isDict(env.terrain) && hasTerrainCrossings(env.terrain)) out.terrainEnv = env.terrain;
  else if (hasTerrainCrossings(env)) out.terrainEnv = env;
  if (isNum(env.turn)) out.turn = env.turn;
  return out;
}

function detectMapCrossings(state, side, env, result) {
  const opts = detectionOpts(env);
  const collected = collectMapCrossings(state, opts);
  if (collected.entries.size === 0 && !isDict(state?.engineering?.mapCrossingBaseline)) return;
  const ids = initMapCrossings(state, opts);
  const eng = state.engineering;
  const engineered = new Set(eng.crossings.filter(Boolean).map((c) => String(c.id)));
  const observers = (state.units || []).filter(
    (u) => u && u.alive !== false && u.side && normalizeSide(u.side) === side && u.position
  );
  const smokeScreens = getActiveSmokeScreens(state);
  const mergedEnv = {
    ...env,
    terrain: env.terrain ?? env.terrainEnv ?? state.terrainEnv ?? state.env ?? undefined,
    smokeClouds: env.smokeClouds ?? smokeScreens,
    smokeScreens: env.smokeScreens ?? smokeScreens,
  };
  const turn = isNum(state.turn) ? state.turn : (eng.turn ?? 0);
  result.changedMapCrossingIds = [];

  for (const id of ids) {
    if (engineered.has(id)) continue;
    const base = eng.mapCrossingBaseline[id];
    let anchor = null;
    try { anchor = crossingAnchorPoint(base, state); } catch { anchor = null; }
    if (!anchor) continue;
    const targetProxy = {
      id,
      side: otherSide(side),
      position: anchor,
      type: "vehicle",
      sizeClass: "vehicle",
      moving: false,
      camouflaged: false,
    };
    const det = bestCrossingDetection(observers, targetProxy, mergedEnv);
    if (!det) continue;
    result.evaluations.push({
      crossingId: id,
      origin: "map",
      observerId: det.observerId,
      canSee: det.canSee,
      level: det.level,
      distanceM: r1(det.distanceM),
      smokeTransmittance: det.smokeTransmittance,
    });
    if (!det.canSee) continue;
    const previous = eng.knownMapCrossings[side][id];
    const snapshot = knownMapSnapshot(actualMapCrossing(state, id, collected), turn);
    const oldData = { ...previous };
    const newData = { ...snapshot };
    delete oldData.lastKnownTurn;
    delete newData.lastKnownTurn;
    put(eng.knownMapCrossings[side], id, snapshot);
    result.detectedIds.push(id);
    if (previous?.lastKnownTurn === null || previous?.lastKnownTurn === undefined) result.newlyDetectedIds.push(id);
    if (JSON.stringify(oldData) !== JSON.stringify(newData)) result.changedMapCrossingIds.push(id);
  }
}


function typeSpecId(spec) {
  return getCrossingTypeSpec(spec.type)?.id ?? null;
}

function stepDetectionEnv(opts) {
  const env = opts.env || {};
  if (isDict(opts.terrainEnv)) return { ...env, terrainEnv: opts.terrainEnv };
  return env;
}

function publicInitialMapCrossing(state, entry, id) {
  const raw = entry.raw;
  const cartographic = {};
  for (const k of ["id", "type", "kind", "position", "polyline", "polygon", "centerline", "points", "center",
    "widthM", "depthM", "highway", "surface", "allowedClasses", "allowedProfiles", "capacityT",
    "throughput", "waitTimeS", "labelRu", "source", "waterSegmentId"]) {
    if (raw[k] !== undefined) cartographic[k] = raw[k];
  }
  return mapCrossingRecord(state, cartographic, entry.terrain, id);
}

// ---------------------------------------------------------------------------
// Туман войны (FOW) и обнаружение переправ через сенсорную модель
// ---------------------------------------------------------------------------

export function evaluateCrossingDetection(state, observerSide, env = {}) {
  const side = normalizeSide(observerSide);
  const eng = state?.engineering;
  if (!eng || !Array.isArray(eng.crossings) || eng.crossings.length === 0) {
    const result = { side, detectedIds: [], newlyDetectedIds: [], evaluations: [] };
    if (isDict(state)) detectMapCrossings(state, side, env || {}, result);
    return result;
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

    const bestDet = bestCrossingDetection(observers, targetProxy, mergedEnv);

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

  const result = { side, detectedIds, newlyDetectedIds, evaluations };
  detectMapCrossings(state, side, env || {}, result);
  return result;
}

/**
 * Возвращает Known-представление переправ для стороны.
 * Противник видит чужую переправу (строящуюся или готовую) только после обнаружения
 * сенсорной моделью (crossing.detectedBy[side] === true), никогда напрямую из Actual.
 */
function knownEngineeredCrossings(state, side, opts = {}) {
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
      const copy = { ...clone(c), origin: "engineered" };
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

/**
 * Known-представление всех переправ: инженерные и общеизвестные переправы карты.
 * Для переправ карты используются только исходная карта и сохранённые результаты обнаружения.
 */
export function getKnownCrossingsForSide(state, side, opts = {}) {
  const engineered = knownEngineeredCrossings(state, side, opts);
  if (!isDict(state) || opts.includeMap === false) return engineered;
  const eng = state.engineering;
  const normSide = side ? normalizeSide(side) : null;
  const fogEnabled = opts.fogEnabled !== false && Boolean(normSide);
  const ownIds = new Set((Array.isArray(eng?.crossings) ? eng.crossings : []).filter(Boolean).map((c) => String(c.id)));
  const baseline = isDict(eng?.mapCrossingBaseline) ? eng.mapCrossingBaseline : {};

  const views = new Map();
  if (!fogEnabled) {
    // Явный просмотр фактического состояния без тумана войны.
    const collected = collectMapCrossings(state, opts);
    for (const id of sortedMapIds(new Set([...Object.keys(baseline), ...collected.entries.keys()]))) {
      let c;
      if (own(baseline, id)) c = actualMapCrossing(state, id, collected);
      else {
        const e = collected.entries.get(id);
        c = mapCrossingRecord(state, e.raw, e.terrain, id);
      }
      if (c && !ownIds.has(id)) views.set(id, knownMapSnapshot(c, mapTurn(state)));
    }
    return [...engineered, ...views.values()];
  }

  // Сохраняем только общеизвестные картографические сведения новых переправ.
  const collectedInitial = collectMapCrossings(state, opts);
  const currentKnown = eng?.knownMapCrossings?.[normSide];
  const missing = [...collectedInitial.entries].filter(([id]) => !own(baseline, id));
  const incomplete = Object.keys(baseline).some((id) => !own(currentKnown, id));
  if (missing.length || incomplete) {
    const target = ensureCrossingState(state);
    if (!isDict(target.mapCrossingBaseline)) target.mapCrossingBaseline = {};
    if (!isDict(target.mapCrossingSources)) target.mapCrossingSources = {};
    if (!isDict(target.knownMapCrossings)) target.knownMapCrossings = {};
    for (const [id, e] of missing) {
      put(target.mapCrossingBaseline, id, publicInitialMapCrossing(state, e, id));
      put(target.mapCrossingSources, id, e.sourceKind);
    }
    for (const sd of ["zsu", "rf"]) {
      if (!isDict(target.knownMapCrossings[sd])) target.knownMapCrossings[sd] = {};
      for (const id of sortedMapIds(Object.keys(target.mapCrossingBaseline))) {
        if (!own(target.knownMapCrossings[sd], id)) {
          put(target.knownMapCrossings[sd], id, knownMapSnapshot(target.mapCrossingBaseline[id], null));
        }
      }
    }
  }
  const storedBaseline = isDict(state.engineering?.mapCrossingBaseline) ? state.engineering.mapCrossingBaseline : {};
  const known = state.engineering?.knownMapCrossings?.[normSide];
  for (const id of sortedMapIds(Object.keys(storedBaseline))) {
    if (ownIds.has(id)) continue;
    views.set(id, own(known, id) ? clone(known[id]) : knownMapSnapshot(storedBaseline[id], null));
  }

  // Публичная карта: ранее не сохранённые переправы доступны в исходном картографическом виде.
  // Текущие повреждения, HP и состояние фактических объектов здесь не читаются.
  const collected = collectMapCrossings(state, opts);
  for (const [id, e] of collected.entries) {
    if (views.has(id) || ownIds.has(id) || own(storedBaseline, id)) continue;
    views.set(id, knownMapSnapshot(publicInitialMapCrossing(state, e, id), null));
  }
  const ids = sortedMapIds(views.keys());
  return [...engineered, ...ids.map((id) => views.get(id))];
}

// ---------------------------------------------------------------------------
// Экспорт для подключения к движку
// ---------------------------------------------------------------------------

/**
 * Записывает известное стороне состояние переправы карты.
 * @param {object} state
 * @param {string} side
 * @param {string|number} id
 * @param {{status: "ready"|"damaged"|"destroyed"|"removed"|"repaired", turn?: number, terrainEnv?: object}} info
 * @returns {{ok: boolean, reason: string|null, reasonRu: string|null, snapshot: object|null}}
 */
export function setKnownMapCrossing(state, side, id, info = {}) {
  const fail = (reason, reasonRu) => ({ ok: false, reason, reasonRu, snapshot: null });
  if (!isDict(state)) return fail("invalid_state", "Не задано состояние партии");

  let normSide = null;
  try {
    if (typeof side === "string") normSide = normalizeSide(side);
  } catch {
    normSide = null;
  }
  if (!normSide) return fail("invalid_side", "Неизвестная сторона");

  const validId = (typeof id === "string" && id.trim() !== "") || (typeof id === "number" && Number.isFinite(id));
  if (!validId) return fail("invalid_id", "Некорректный идентификатор переправы карты");
  const key = String(id);

  if (!isDict(info)) return fail("invalid_status", "Не указано состояние переправы");
  const allowed = ["ready", "damaged", "destroyed", "removed", "repaired"];
  if (!allowed.includes(info.status)) return fail("invalid_status", "Некорректное состояние переправы карты");
  const status = info.status === "removed" ? "destroyed" : info.status;

  if (info.turn !== undefined && (!isNum(info.turn) || info.turn < 0)) {
    return fail("invalid_turn", "Некорректный номер хода");
  }

  const lookup = isDict(info.terrainEnv) ? { terrainEnv: info.terrainEnv } : {};
  if (!isMapCrossingId(state, key, lookup)) {
    return fail("crossing_not_found", "Переправа карты '" + key + "' не найдена");
  }

  initMapCrossings(state, lookup);
  const eng = state.engineering;
  const actual = actualMapCrossing(state, key, collectMapCrossings(state, lookup));
  if (!actual) return fail("crossing_not_found", "Переправа карты '" + key + "' не найдена");

  let data;
  if (actual.status === status) {
    data = actual;
  } else {
    const previous = eng.knownMapCrossings?.[normSide];
    data = clone(own(previous, key) ? previous[key] : eng.mapCrossingBaseline[key]);
    data.status = status;
    if (status === "destroyed") {
      data.hp = 0;
      delete data.repaired;
    } else if (status === "ready") {
      data.hp = data.maxHp;
      delete data.repaired;
    } else if (status === "repaired") {
      data.hp = data.maxHp;
      data.repaired = true;
    } else if (status === "damaged") {
      if (!(data.hp > 0 && data.hp < data.maxHp)) data.hp = r1(data.maxHp / 2);
      delete data.repaired;
    }
  }

  const turn = info.turn !== undefined ? info.turn : mapTurn(state);
  const stored = knownMapSnapshot(data, turn);

  if (!isDict(eng.knownMapCrossings)) eng.knownMapCrossings = {};
  if (!isDict(eng.knownMapCrossings[normSide])) eng.knownMapCrossings[normSide] = {};
  put(eng.knownMapCrossings[normSide], key, stored);
  return { ok: true, reason: null, reasonRu: null, snapshot: clone(stored) };
}

/**
 * Возвращает глубокие копии фактического состояния всех инженерных и картографических переправ.
 * ТОЛЬКО ДЛЯ ДВИЖКА. Никогда не используйте этот результат для построения представления стороны,
 * интерфейса или решений ИИ стороны: для этого предназначена getKnownCrossingsForSide.
 * @param {object} state
 * @param {{terrainEnv?: object}} [opts]
 * @returns {Array<object>}
 */
export function getActualCrossings(state, opts = {}) {
  if (!isDict(state)) return [];
  const options = isDict(opts) ? opts : {};
  const eng = isDict(state.engineering) ? state.engineering : {};
  const engineered = (Array.isArray(eng.crossings) ? eng.crossings : [])
    .filter(Boolean)
    .map((c) => ({ ...clone(c), origin: "engineered" }));
  const ownIds = new Set(engineered.map((c) => String(c.id)));
  const collected = collectMapCrossings(state, options);
  const ids = sortedMapIds(new Set([
    ...Object.keys(isDict(eng.mapCrossingBaseline) ? eng.mapCrossingBaseline : {}),
    ...Object.keys(isDict(eng.mapCrossings) ? eng.mapCrossings : {}),
    ...collected.entries.keys(),
  ]));
  const maps = [];
  for (const id of ids) {
    if (ownIds.has(id)) continue;
    const c = actualMapCrossing({ engineering: eng }, id, collected);
    if (c) maps.push({ ...clone(c), origin: "map" });
  }
  return [...engineered, ...maps];
}

// Расчёт берегов переправ находится в ./crossing_bank_points.js.
