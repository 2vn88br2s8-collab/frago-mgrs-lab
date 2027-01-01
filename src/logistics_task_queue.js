/**
 * Очередь задач логистики Полигона. Автоматической логистики для стороны игрока нет:
 * generateLogisticsRequests создаёт только заявки pending; назначает их игрок через API.
 * Стороны под управлением ИИ назначают заявки сами по замыслу (data/sandbox_logistics_task_queue.json).
 * state.logisticsTasksBySide создаётся лениво: пока очередь пуста, в состояние ничего не пишется.
 */
import DATA from "../data/sandbox_logistics_task_queue.json" with { type: "json" };
import { getLogisticsDashboard } from "./logistics_dashboard.js";
import { classifyVehicleState } from "./vehicle_recovery.js";
import LOGISTICS_DATA from "../data/sandbox_logistics.json" with { type: "json" };

export const LOGISTICS_TASK_QUEUE_DATA = DATA;

const SIDES = ["zsu", "rf"];
const OPEN = new Set(["pending", "assigned", "en_route", "executing"]);
const PRIORITY_RANK = { high: 0, normal: 1, low: 2 };

function normSide(side) {
  const s = String(side ?? "").toLowerCase();
  if (s === "blue" || s === "ua") return "zsu";
  if (s === "red") return "rf";
  return s;
}

function fail(reasonRu, extra = {}) {
  return { ok: false, reasonRu, ...extra };
}

function unitsOf(state) {
  if (Array.isArray(state?.units)) return state.units;
  if (state?.units && typeof state.units === "object") return Object.values(state.units);
  return [];
}

function networkOf(state, side) {
  for (const c of [state?.logisticsBySide, state?.sandboxSetup?.logisticsBySide, state?.setup?.logisticsBySide]) {
    const n = c && c[side];
    if (n && typeof n === "object" && !n.hidden) return n;
  }
  return null;
}

/** Сторона под управлением человека. Без controllers — state.playerSide; иначе ИИ. */
export function isPlayerControlledSide(state, side) {
  const s = normSide(side);
  const c = state?.controllers ?? state?.sandboxSetup?.controllers;
  if (c && typeof c === "object" && c[s] !== undefined) return c[s] === "human";
  if (state?.playerSide !== undefined) return normSide(state.playerSide) === s;
  return false;
}

function postureOf(state, side) {
  const t = state?.sideTasks?.[side]?.type ?? state?.sandboxSetup?.sides?.[side]?.task?.type ?? null;
  return t === "attack" ? "attack" : "defence";
}

function queueOf(state, side) {
  const q = state?.logisticsTasksBySide?.[side];
  return q && Array.isArray(q.tasks) ? q : null;
}

function ensureQueue(state, side) {
  if (!state.logisticsTasksBySide || typeof state.logisticsTasksBySide !== "object") state.logisticsTasksBySide = {};
  if (!queueOf(state, side)) state.logisticsTasksBySide[side] = { side, nextSeq: 1, tasks: [] };
  return state.logisticsTasksBySide[side];
}

function tasksOf(state, side) {
  return queueOf(state, side)?.tasks ?? [];
}

function companyOfUnit(state, unitId) {
  const u = unitsOf(state).find((x) => x && String(x.id) === String(unitId));
  if (!u) return null;
  if (typeof u.companyId === "string") return u.companyId;
  const p = typeof u.parentNodeId === "string" ? u.parentNodeId : "";
  const m = /^(.*)_pl\d+$/.exec(p);
  if (m) return m[1];
  // Штаб роты: parentNodeId — рота, если есть взводы этой роты.
  if (p && unitsOf(state).some((x) => x && typeof x.parentNodeId === "string" && x.parentNodeId.startsWith(p + "_pl"))) return p;
  return null;
}

function targetOf(task) {
  return task.targetUnitId ?? task.pointId ?? null;
}

function sortedTasks(tasks) {
  return [...tasks].sort((a, b) => (PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]) || (a.order - b.order) || a.id.localeCompare(b.id));
}

function view(task) {
  return { ...task, ...(task.cargo !== undefined ? { cargo: JSON.parse(JSON.stringify(task.cargo)) } : {}) };
}

// ------------------------------------------------------------------ генерация заявок

function addRequest(state, side, q, spec, created) {
  const target = spec.targetUnitId ?? spec.pointId;
  const dup = q.tasks.find((t) => t.kind === spec.kind && String(targetOf(t)) === String(target) && OPEN.has(t.status));
  if (dup) return null;
  const id = side + "_lt_" + String(q.nextSeq++).padStart(4, "0");
  const order = q.tasks.reduce((m, t) => Math.max(m, t.order), 0) + 1;
  const task = {
    id,
    kind: spec.kind,
    ...(spec.targetUnitId ? { targetUnitId: spec.targetUnitId } : { pointId: spec.pointId }),
    ...(spec.cargo !== undefined ? { cargo: spec.cargo } : {}),
    createdTurn: state.turn ?? 0,
    status: "pending",
    priority: "normal",
    order,
    reasonRu: spec.reasonRu,
  };
  q.tasks.push(task);
  created.push(task);
  return task;
}

export function generateLogisticsRequests(state, side) {
  const s = normSide(side);
  if (!SIDES.includes(s)) return fail("Неизвестная сторона.", { created: [] });
  const specs = [];
  const dash = getLogisticsDashboard(state, s);
  const thr = DATA.requestThresholdFraction;
  for (const n of dash.ok ? dash.needs.units : []) {
    const low = (r) => r.norm > 0 && r.current / r.norm < thr;
    if (low(n.ammo)) specs.push({ kind: "supply_ammo", targetUnitId: n.unitId, cargo: { ammoByType: Object.fromEntries(Object.entries(n.ammo.byType).filter(([, v]) => v.shortfall > 0).map(([k, v]) => [k, v.shortfall])) }, reasonRu: "БК ниже порога заявки." });
    if (low(n.fuel)) specs.push({ kind: "supply_fuel", targetUnitId: n.unitId, cargo: { fuelLiters: n.fuel.shortfall }, reasonRu: "Топливо ниже порога заявки." });
    if (low(n.water) || low(n.rations)) specs.push({ kind: "supply_water_rations", targetUnitId: n.unitId, cargo: { waterL: n.water.shortfall, rations: n.rations.shortfall }, reasonRu: "Вода или пайки ниже порога заявки." });
  }
  for (const u of unitsOf(state)) {
    if (!u || normSide(u.side) !== s) continue;
    const st = classifyVehicleState(u);
    if (st === "immobilized" || st === "crew_lost") {
      specs.push({ kind: st === "immobilized" ? "recover_vehicle" : "repair", targetUnitId: u.id, reasonRu: st === "immobilized" ? "Машина обездвижена: требуется эвакуация или ремонт." : "Экипаж машины выбыл: требуется восстановление." });
    }
  }
  for (const p of dash.ok ? dash.needs.casualtiesAwaitingEvacuation : []) {
    if (p.casualties > 0) specs.push({ kind: "evac_casualties", pointId: p.pointId, cargo: { casualties: p.casualties }, reasonRu: "Раненые ожидают эвакуации." });
  }

  const created = [];
  if (specs.length) {
    const q = ensureQueue(state, s);
    for (const spec of specs) addRequest(state, s, q, spec, created);
    // Если всё оказалось дублями и очередь была пустой — не оставлять пустую запись.
  }
  let assigned = [];
  if (!isPlayerControlledSide(state, s)) assigned = aiAssign(state, s);
  return { ok: true, reasonRu: created.length ? "Создано заявок: " + created.length + "." : "Новых заявок нет.", created: created.map(view), assigned, playerControlled: isPlayerControlledSide(state, s) };
}

// ------------------------------------------------------------------ средства

function findAsset(state, side, assetId) {
  const net = networkOf(state, side);
  const carrier = net?.carriers?.find((c) => c.id === assetId) ?? null;
  if (carrier) return { type: "carrier", carrier, unit: unitsOf(state).find((u) => u && String(u.id) === String(carrier.unitId)) ?? null, id: carrier.id };
  const unit = unitsOf(state).find((u) => u && String(u.id) === String(assetId)) ?? null;
  if (unit && normSide(unit.side) === side) return { type: "unit", carrier: null, unit, id: unit.id };
  return null;
}

function armourGroupOf(state, side, carrier) {
  if (!carrier || carrier.kind !== "company_vehicle") return null;
  const net = networkOf(state, side);
  return (net?.reserves ?? []).find((g) => g && Array.isArray(g.memberIds) && g.memberIds.includes(carrier.unitId) && LOGISTICS_DATA.reserveKinds?.[g.kind]?.servesAnyCompany === true) ?? null;
}

function assetState(asset) {
  if (asset.carrier) {
    if (asset.carrier.vehicleState === "destroyed") return "destroyed";
    if (asset.carrier.vehicleState === "crew_lost") return "crew_lost";
  }
  return asset.unit ? classifyVehicleState(asset.unit) : "operational";
}

function validateAsset(state, side, task, asset) {
  if (!asset) return "Средство не найдено на своей стороне.";
  const st = assetState(asset);
  if (st === "destroyed") return "Средство уничтожено и не может выполнять задачу.";
  if (st === "crew_lost") return "Экипаж средства выбыл: задача не назначается.";
  const role = asset.unit?.structureRole ?? null;
  const kind = asset.carrier?.kind ?? null;
  const repairAsset = role === "maintenance" || role === "repair_base";
  if (task.kind === "repair" || task.kind === "recover_vehicle") {
    return repairAsset ? null : "Ремонт и эвакуацию техники выполняют ремонтные подразделения.";
  }
  if (repairAsset && !kind) return "Ремонтное подразделение не выполняет задачи снабжения и эвакуации раненых.";
  const companyVehicle = kind === "company_vehicle";
  if (companyVehicle && !asset.carrier.detached) return "Машина роты должна быть выделена для эвакуации или снабжения.";
  if (task.kind === "evac_casualties") {
    if (kind !== "battalion_medical" && !companyVehicle) return "Эвакуацию раненых выполняет санитарный транспорт или выделенная машина роты.";
  } else if (kind !== "battalion_truck" && !companyVehicle) {
    return "Снабжение выполняют машины обеспечения или выделенная машина роты.";
  }
  if (companyVehicle) {
    const group = armourGroupOf(state, side, asset.carrier);
    if (!group) {
      const targetUnit = task.targetUnitId ?? String(task.pointId ?? "").split(":")[0];
      let targetCompany = companyOfUnit(state, targetUnit);
      if (!targetCompany) {
        const m = /_(mr\d+|tr\d+|[a-z]+\d+)(?:_|$)/.exec(String(task.pointId ?? ""));
        if (m) targetCompany = m[1];
      }
      if (targetCompany && asset.carrier.companyId !== targetCompany) return "Машина другой роты не может обслуживать эту роту. Машины бронегруппы батальона могут обслуживать любую роту.";
    }
  }
  return null;
}

function assignInternal(state, side, task, assetId) {
  task.assignedAssetId = assetId;
  task.status = "assigned";
}

function aiAssign(state, side) {
  const q = queueOf(state, side);
  if (!q) return [];
  const orderKinds = DATA.aiAutoAssign[postureOf(state, side)] ?? DATA.aiAutoAssign.defence;
  const pending = q.tasks.filter((t) => t.status === "pending").sort((a, b) =>
    (orderKinds.indexOf(a.kind) - orderKinds.indexOf(b.kind)) || (PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]) || (a.order - b.order) || a.id.localeCompare(b.id));
  const busy = new Set(q.tasks.filter((t) => OPEN.has(t.status) && t.assignedAssetId).map((t) => t.assignedAssetId));
  const net = networkOf(state, side);
  const assets = [
    ...(net?.carriers ?? []).map((c) => c.id),
    ...unitsOf(state).filter((u) => u && normSide(u.side) === side && (u.structureRole === "maintenance" || u.structureRole === "repair_base")).map((u) => u.id),
  ].sort((a, b) => String(a).localeCompare(String(b)));
  const out = [];
  for (const t of pending) {
    for (const id of assets) {
      if (busy.has(id)) continue;
      const asset = findAsset(state, side, id);
      if (validateAsset(state, side, t, asset)) continue;
      assignInternal(state, side, t, id);
      busy.add(id);
      out.push({ taskId: t.id, assetId: id });
      break;
    }
  }
  return out;
}

// ------------------------------------------------------------------ API игрока

function locateTask(state, side, taskId) {
  const s = normSide(side);
  if (!SIDES.includes(s)) return { error: fail("Неизвестная сторона.") };
  const task = tasksOf(state, s).find((t) => t.id === taskId);
  if (!task) return { error: fail("Задача не найдена на своей стороне.") };
  return { s, task };
}

export function assignLogisticsTask(state, side, taskId, assetId) {
  const loc = locateTask(state, side, taskId);
  if (loc.error) return loc.error;
  const { s, task } = loc;
  if (task.status !== "pending" && task.status !== "assigned") return fail("Назначить средство можно только задаче в состоянии pending или assigned.", { task: view(task) });
  const asset = findAsset(state, s, assetId);
  const err = validateAsset(state, s, task, asset);
  if (err) return fail(err, { task: view(task) });
  const busy = tasksOf(state, s).find((t) => t !== task && OPEN.has(t.status) && t.assignedAssetId === assetId);
  assignInternal(state, s, task, assetId);
  return { ok: true, reasonRu: busy ? "Средство назначено; у него уже есть незавершённая задача " + busy.id + "." : "Средство назначено.", task: view(task) };
}

export function setLogisticsTaskPriority(state, side, taskId, priority) {
  const loc = locateTask(state, side, taskId);
  if (loc.error) return loc.error;
  if (!DATA.priorities.includes(priority)) return fail("Приоритет должен быть high, normal или low.");
  if (!OPEN.has(loc.task.status)) return fail("Задача уже закрыта.");
  loc.task.priority = priority;
  return { ok: true, reasonRu: "Приоритет изменён.", task: view(loc.task) };
}

/** newOrder — позиция среди открытых задач своей стороны, начиная с 1. */
export function reorderLogisticsTask(state, side, taskId, newOrder) {
  const loc = locateTask(state, side, taskId);
  if (loc.error) return loc.error;
  const pos = Number(newOrder);
  if (!Number.isInteger(pos) || pos < 1) return fail("Позиция должна быть целым числом от 1.");
  if (!OPEN.has(loc.task.status)) return fail("Задача уже закрыта.");
  const q = queueOf(state, loc.s);
  const open = [...q.tasks.filter((t) => OPEN.has(t.status))].sort((a, b) => (a.order - b.order) || a.id.localeCompare(b.id));
  const rest = open.filter((t) => t !== loc.task);
  rest.splice(Math.min(pos - 1, rest.length), 0, loc.task);
  rest.forEach((t, i) => { t.order = i + 1; });
  return { ok: true, reasonRu: "Порядок изменён.", task: view(loc.task), order: rest.map((t) => t.id) };
}

export function cancelLogisticsTask(state, side, taskId, reasonRu = null) {
  const loc = locateTask(state, side, taskId);
  if (loc.error) return loc.error;
  if (!OPEN.has(loc.task.status)) return fail("Задача уже закрыта.", { task: view(loc.task) });
  loc.task.status = "cancelled";
  delete loc.task.assignedAssetId;
  if (reasonRu) loc.task.reasonRu = String(reasonRu);
  return { ok: true, reasonRu: "Задача отменена.", task: view(loc.task) };
}

export function getLogisticsTasks(state, side) {
  const s = normSide(side);
  if (!SIDES.includes(s)) return fail("Неизвестная сторона.", { tasks: [] });
  return { ok: true, reasonRu: null, side: s, tasks: sortedTasks(tasksOf(state, s)).map(view) };
}

export function getAssetQueue(state, assetId, viewerSide = null) {
  let owner = null;
  for (const s of SIDES) {
    if (findAsset(state, s, assetId)) { owner = s; break; }
  }
  if (!owner) return fail("Средство не найдено.", { tasks: [] });
  const viewer = viewerSide !== null ? normSide(viewerSide) : SIDES.find((s) => isPlayerControlledSide(state, s)) ?? null;
  if (viewer && viewer !== owner) return fail("Средство другой стороны недоступно.", { tasks: [] });
  const tasks = tasksOf(state, owner).filter((t) => t.assignedAssetId === assetId && OPEN.has(t.status));
  return { ok: true, reasonRu: null, assetId, side: owner, tasks: sortedTasks(tasks).map(view) };
}

/** Сводка для вкладки «Логистика»: задачи своей стороны и очереди средств. */
export function getLogisticsTaskBoard(state, side) {
  const s = normSide(side);
  const tasks = tasksOf(state, s);
  const queues = {};
  for (const t of tasks) {
    if (!t.assignedAssetId || !OPEN.has(t.status)) continue;
    (queues[t.assignedAssetId] ??= []).push(t);
  }
  const assetQueues = Object.keys(queues).sort().map((assetId) => ({ assetId, tasks: sortedTasks(queues[assetId]).map(view) }));
  return { tasks: sortedTasks(tasks).map(view), assetQueues };
}
