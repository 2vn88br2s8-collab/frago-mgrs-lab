// ui/unit_split_adapter.js — адаптер между интерфейсом и очередью приказов деления и слияния движка.

import SPLIT_PARAMS from "../data/unit_split_params.json" with { type: "json" };
import { distanceMeters } from "../src/mgrs.js";
import { queueSplitOrder, queueMergeOrder } from "../src/turn_engine.js";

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
  const list = Array.isArray(unit && unit.vehicles) ? unit.vehicles.filter(Boolean) : [];
  if (unit && unit.vehicle && typeof unit.vehicle === "object" && unit.vehicle !== unit) list.push(unit.vehicle);
  return list;
}

export function vehicleIdOf(v) {
  return v && typeof v === "object" ? String(v.id ?? v.vehicleId ?? "") : String(v ?? "");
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

/** Поставить SPLIT_UNIT в очередь движка; исполняется в фазе приказов следующего хода. */
export function dispatchSplitOrder(state, order) {
  const spec = { unitId: order.unitId, soldierIds: [...order.soldierIds], ammoShare: order.ammoShare };
  if (Array.isArray(order.vehicleIds)) spec.vehicleIds = [...order.vehicleIds];
  const res = queueSplitOrder(state, spec);
  return { ...res, order };
}

/** Поставить MERGE_UNIT в очередь движка; исполняется в фазе приказов следующего хода. */
export function dispatchMergeOrder(state, order) {
  const res = queueMergeOrder(state, { detachmentId: order.detachmentId, parentId: order.parentId });
  return { ...res, order };
}

export function queuedSplitMergeOrders(state) {
  const orders = state && state.orderQueue && Array.isArray(state.orderQueue.orders) ? state.orderQueue.orders : [];
  return orders
    .filter((e) => e && e.status === "queued" && e.order && (e.order.type === "SPLIT_UNIT" || e.order.type === "MERGE_UNIT"))
    .map((e) => ({ ...e.order }));
}

export function turnRefusalMessages(report) {
  const refusals = report && Array.isArray(report.refusals) ? report.refusals : [];
  return refusals
    .filter(Boolean)
    .map((r) => r.reasonRu || "Приказ отклонён");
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
