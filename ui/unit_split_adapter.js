// ui/unit_split_adapter.js — адаптер приказов деления и слияния отрядов.
// Движковая часть ещё не подключена: здесь временная модель состояния по черновому контракту.
// Когда появится движок, достаточно заменить dispatchSplitOrder / dispatchMergeOrder и чтение связи.

import SPLIT_PARAMS from "../data/unit_split_params.json" with { type: "json" };
import { distanceMeters } from "../src/mgrs.js";

export const DEFAULT_MERGE_MAX_DISTANCE_M = 50;

export function mergeMaxDistanceM(params = SPLIT_PARAMS) {
  const n = Number(params && params.mergeMaxDistanceM);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MERGE_MAX_DISTANCE_M;
}

export const SPLIT_REASONS_RU = Object.freeze({
  too_few: "Для деления нужно не меньше двух бойцов",
  none_selected: "Отметьте хотя бы одного бойца для отделения",
  none_left: "Хотя бы один боец должен остаться в отряде",
  not_detachment: "Слияние доступно только выделенной группе",
  no_parent: "Родительский отряд не найден",
  dead: "Слияние возможно только для живых подразделений",
  side: "Слияние возможно только между подразделениями одной стороны",
});

export function unitAlive(u) {
  if (!u) return false;
  if (u.alive === false || u.destroyed === true) return false;
  const soldiers = Array.isArray(u.soldiers) ? u.soldiers : [];
  if (!soldiers.length) return true;
  return soldiers.some((s) => s && s.alive !== false);
}

export function soldiersOf(unit) {
  return (Array.isArray(unit && unit.soldiers) ? unit.soldiers : []).filter((s) => s && s.id != null);
}

export function vehiclesOf(unit) {
  if (Array.isArray(unit && unit.vehicles)) return unit.vehicles.filter((v) => v && (typeof v !== "object" || v.id != null));
  if (Array.isArray(unit && unit.vehicleIds)) return unit.vehicleIds.map((id) => ({ id }));
  return [];
}

export function vehicleIdOf(v) {
  return typeof v === "object" ? String(v.id) : String(v);
}

export function isDetachmentUnit(unit) {
  return Boolean(unit && (unit.isDetachment === true || unit.parentId));
}

/** Суффикс знака «-d1», «-d2» берётся из идентификатора выделенной группы. */
export function detachmentSuffixOf(unit) {
  const m = /-d(\d+)$/.exec(String(unit && unit.id || ""));
  if (!m) return "";
  if (unit && unit.isDetachment === false) return "";
  return "-d" + m[1];
}

export function parentOfDetachment(state, unit) {
  if (!unit || !unit.parentId) return null;
  return (state.units || []).find((u) => u && u.id === unit.parentId) || null;
}

export function distanceBetweenUnitsM(a, b) {
  if (!a || !b || !a.position || !b.position) return Infinity;
  return distanceMeters(a.position, b.position);
}

export function splitCheck(unit, soldierIds) {
  const soldiers = soldiersOf(unit);
  if (soldiers.length < 2) return { ok: false, code: "too_few", reasonRu: SPLIT_REASONS_RU.too_few };
  const ids = new Set((soldierIds || []).map(String));
  const chosen = soldiers.filter((s) => ids.has(String(s.id)));
  if (chosen.length < 1) return { ok: false, code: "none_selected", reasonRu: SPLIT_REASONS_RU.none_selected };
  if (chosen.length >= soldiers.length) return { ok: false, code: "none_left", reasonRu: SPLIT_REASONS_RU.none_left };
  return { ok: true, code: null, reasonRu: "" };
}

export function mergeCheck(state, detachment, params) {
  const maxM = mergeMaxDistanceM(params);
  if (!isDetachmentUnit(detachment)) return { ok: false, code: "not_detachment", reasonRu: SPLIT_REASONS_RU.not_detachment, maxM };
  const parent = parentOfDetachment(state, detachment);
  if (!parent) return { ok: false, code: "no_parent", reasonRu: SPLIT_REASONS_RU.no_parent, maxM };
  if (!unitAlive(detachment) || !unitAlive(parent)) return { ok: false, code: "dead", reasonRu: SPLIT_REASONS_RU.dead, maxM, parent };
  if (String(detachment.side) !== String(parent.side)) return { ok: false, code: "side", reasonRu: SPLIT_REASONS_RU.side, maxM, parent };
  const d = distanceBetweenUnitsM(detachment, parent);
  if (!(d <= maxM)) {
    return {
      ok: false,
      code: "merge_too_far",
      reasonRu: "Слишком далеко для слияния (>" + maxM + " м)",
      distanceM: d,
      maxM,
      parent,
    };
  }
  return { ok: true, code: null, reasonRu: "", distanceM: d, maxM, parent };
}

export function buildSplitOrder(unitId, soldierIds, vehicleIds, ammoShare) {
  const share = Math.max(0, Math.min(1, Number(ammoShare)));
  const order = {
    type: "SPLIT_UNIT",
    unitId,
    soldierIds: (soldierIds || []).map(String),
    ammoShare: Number.isFinite(share) ? share : 0.5,
  };
  if (Array.isArray(vehicleIds) && vehicleIds.length) order.vehicleIds = vehicleIds.map(String);
  return order;
}

export function buildMergeOrder(detachmentId, parentId) {
  return { type: "MERGE_UNIT", detachmentId, parentId };
}

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function nextDetachmentIndex(state, parentId) {
  let max = 0;
  const re = new RegExp("^" + parentId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "-d(\\d+)$");
  for (const u of state.units || []) {
    const m = re.exec(String(u && u.id || ""));
    if (m) max = Math.max(max, Number(m[1]));
  }
  const hist = state.unitSplitSeq && Number(state.unitSplitSeq[parentId]);
  if (Number.isFinite(hist)) max = Math.max(max, hist);
  return max + 1;
}

function splitPool(value, share) {
  if (typeof value === "number") {
    const det = value * share;
    return [value - det, det];
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const a = {};
    const b = {};
    for (const k of Object.keys(value)) {
      const [x, y] = splitPool(value[k], share);
      a[k] = x;
      b[k] = y;
    }
    return [a, b];
  }
  return [value, value];
}

function refusal(order, unitId, code, reasonRu) {
  return { orderType: order.type, unitId, code, reasonRu };
}

function recordOrder(state, order) {
  if (!Array.isArray(state.pendingUnitSplitOrders)) state.pendingUnitSplitOrders = [];
  state.pendingUnitSplitOrders.push(clone(order));
}

function recordRefusal(state, entry) {
  if (!state.lastTurnReport || typeof state.lastTurnReport !== "object") state.lastTurnReport = {};
  if (!Array.isArray(state.lastTurnReport.refusals)) state.lastTurnReport.refusals = [];
  state.lastTurnReport.refusals.push(entry);
}

/** Временное исполнение SPLIT_UNIT до появления движкового обработчика. */
export function dispatchSplitOrder(state, order) {
  recordOrder(state, order);
  const unit = (state.units || []).find((u) => u && u.id === order.unitId);
  const check = splitCheck(unit, order.soldierIds);
  if (!unit || !check.ok) {
    const entry = refusal(order, order.unitId, check.code || "no_unit", check.reasonRu || "Отряд не найден");
    recordRefusal(state, entry);
    return { ok: false, refusal: entry };
  }
  const ids = new Set(order.soldierIds.map(String));
  const moving = unit.soldiers.filter((s) => s && ids.has(String(s.id)));
  const staying = unit.soldiers.filter((s) => !(s && ids.has(String(s.id))));
  const n = nextDetachmentIndex(state, unit.id);
  if (!state.unitSplitSeq || typeof state.unitSplitSeq !== "object") state.unitSplitSeq = {};
  state.unitSplitSeq[unit.id] = n;
  const detId = unit.id + "-d" + n;
  const detachment = clone(unit);
  detachment.id = detId;
  detachment.parentId = unit.id;
  detachment.isDetachment = true;
  detachment.soldiers = moving.map((s) => {
    const c = clone(s);
    if (c.originalParentId == null) c.originalParentId = unit.id;
    return c;
  });
  const vIds = new Set((order.vehicleIds || []).map(String));
  if (Array.isArray(unit.vehicles)) {
    detachment.vehicles = unit.vehicles.filter((v) => vIds.has(vehicleIdOf(v))).map(clone);
    unit.vehicles = unit.vehicles.filter((v) => !vIds.has(vehicleIdOf(v)));
  }
  const share = order.ammoShare;
  if (unit.ammo !== undefined) {
    const [pa, da] = splitPool(unit.ammo, share);
    unit.ammo = pa;
    detachment.ammo = da;
  }
  if (typeof unit.ammoPct === "number") detachment.ammoPct = unit.ammoPct;
  unit.soldiers = staying;
  // Смещение около 15 м, чтобы знак группы был виден отдельно и оставался в пределах слияния.
  const lat = Number(unit.position.lat);
  const lon = Number(unit.position.lon);
  detachment.position = { lat, lon: lon + 15 / (111320 * Math.cos(lat * Math.PI / 180)) };
  const idx = state.units.indexOf(unit);
  state.units.splice(idx + 1, 0, detachment);
  return { ok: true, order, detachmentId: detId };
}

/** Временное исполнение MERGE_UNIT до появления движкового обработчика. */
export function dispatchMergeOrder(state, order) {
  recordOrder(state, order);
  const det = (state.units || []).find((u) => u && u.id === order.detachmentId);
  const check = mergeCheck(state, det);
  if (!check.ok || (check.parent && check.parent.id !== order.parentId)) {
    const code = check.ok ? "wrong_parent" : check.code;
    const reasonRu = check.ok ? "Слияние возможно только с родительским отрядом" : check.reasonRu;
    const entry = refusal(order, order.detachmentId, code, reasonRu);
    recordRefusal(state, entry);
    return { ok: false, refusal: entry };
  }
  const parent = check.parent;
  parent.soldiers = [...(parent.soldiers || []), ...(det.soldiers || [])];
  if (Array.isArray(det.vehicles)) parent.vehicles = [...(parent.vehicles || []), ...det.vehicles];
  if (det.ammo !== undefined || parent.ammo !== undefined) {
    if (typeof parent.ammo === "number" || typeof det.ammo === "number") {
      parent.ammo = (Number(parent.ammo) || 0) + (Number(det.ammo) || 0);
    }
  }
  state.units = state.units.filter((u) => u !== det);
  return { ok: true, order, parentId: parent.id };
}

/** Дерево штаба: свои отряды, выделенные группы стоят сразу под родителем. */
export function hqTreeRows(state, side) {
  const units = (state.units || []).filter((u) => u && (!side || u.side === side));
  const ids = new Set(units.map((u) => u.id));
  const rows = [];
  const placed = new Set();
  for (const u of units) {
    if (isDetachmentUnit(u) && ids.has(u.parentId)) continue;
    rows.push({ id: u.id, depth: 0, suffix: detachmentSuffixOf(u), parentId: null });
    placed.add(u.id);
    for (const c of units) {
      if (isDetachmentUnit(c) && c.parentId === u.id) {
        rows.push({ id: c.id, depth: 1, suffix: detachmentSuffixOf(c), parentId: u.id });
        placed.add(c.id);
      }
    }
  }
  for (const u of units) {
    if (!placed.has(u.id)) rows.push({ id: u.id, depth: 0, suffix: detachmentSuffixOf(u), parentId: u.parentId || null });
  }
  return rows;
}
