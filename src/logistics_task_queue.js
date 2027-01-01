/**
 * Очередь задач логистики Полигона. Автоматической логистики для стороны игрока нет:
 * generateLogisticsRequests создаёт только заявки pending; назначает их игрок через API.
 * Стороны под управлением ИИ назначают заявки сами по замыслу (data/sandbox_logistics_task_queue.json).
 * state.logisticsTasksBySide создаётся лениво: пока очередь пуста, в состояние ничего не пишется.
 */
import DATA from "../data/sandbox_logistics_task_queue.json" with { type: "json" };
import { readLogisticsDashboard } from "./logistics_dashboard.js";
import { DEFAULT_REORDER_THRESHOLD } from "./logistics_economy.js";
import { getLogisticsNetwork } from "./sandbox_logistics_network.js";
import { distanceMeters } from "./mgrs.js";
import PHYSICAL from "../data/physical_profiles.json" with { type: "json" };
import { classifyVehicleState, isVehicleDestroyed, crewLost, donorIsReserve, livingSoldiers, recrewCountFor, VEHICLE_RECOVERY_DATA } from "./vehicle_recovery.js";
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

function addRequest(state, side, q, spec, created, turn = state.turn ?? 0) {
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
    createdTurn: turn,
    status: "pending",
    priority: "normal",
    order,
    reasonRu: spec.reasonRu,
  };
  q.tasks.push(task);
  created.push(task);
  return task;
}

function collectRequestSpecs(state, s) {
  const specs = [];
  const dash = readLogisticsDashboard(state, s);
  const thr = typeof DATA.requestThresholdFraction === "number" ? DATA.requestThresholdFraction : DEFAULT_REORDER_THRESHOLD;
  for (const n of dash.ok ? dash.needs.units : []) {
    const low = (r) => r.norm > 0 && r.current / r.norm < thr;
    if (low(n.ammo)) specs.push({ kind: "supply_ammo", targetUnitId: n.unitId, cargo: { ammoByType: Object.fromEntries(Object.entries(n.ammo.byType).filter(([, v]) => v.shortfall > 0).map(([k, v]) => [k, v.shortfall])) }, reasonRu: "БК ниже порога заявки." });
    if (low(n.fuel)) specs.push({ kind: "supply_fuel", targetUnitId: n.unitId, cargo: { fuelLiters: n.fuel.shortfall }, reasonRu: "Топливо ниже порога заявки." });
    if (low(n.water) || low(n.rations)) specs.push({ kind: "supply_water_rations", targetUnitId: n.unitId, cargo: { waterL: n.water.shortfall, rations: n.rations.shortfall }, reasonRu: "Вода или пайки ниже порога заявки." });
  }
  for (const u of unitsOf(state)) {
    if (!u || normSide(u.side) !== s) continue;
    const st = classifyVehicleState(u);
    if (st === "immobilized") {
      specs.push({ kind: "recover_vehicle", targetUnitId: u.id, reasonRu: "Машина обездвижена: требуется эвакуация или ремонт." });
    }
    // Исполнитель ремонтирует только обездвиженные машины.
    // Полевой ремонт повреждённых, но подвижных машин отложен.
    if (st !== "destroyed" && (st === "crew_lost" || (st === "immobilized" && crewLost(u)))) {
      specs.push({ kind: "recrew_vehicle", targetUnitId: u.id, cargo: { recrewCount: recrewCountFor(u) }, reasonRu: "Замена экипажа: экипаж машины погиб, требуются солдаты резерва." });
    }
  }
  for (const p of dash.ok ? dash.needs.casualtiesAwaitingEvacuation : []) {
    if (p.casualties > 0) specs.push({ kind: "evac_casualties", pointId: p.pointId, cargo: { casualties: p.casualties }, reasonRu: "Раненые ожидают эвакуации." });
  }

  return specs;
}

export function generateLogisticsRequests(state, side, options = {}) {
  const turn = options?.turn ?? null;
  const precomputed = options?.specs ?? null;
  const s = normSide(side);
  if (!SIDES.includes(s)) return fail("Неизвестная сторона.", { created: [] });
  const specs = precomputed ?? collectRequestSpecs(state, s);
  const created = [];
  if (specs.length) {
    const q = ensureQueue(state, s);
    for (const spec of specs) addRequest(state, s, q, spec, created, turn ?? state.turn ?? 0);
  }
  let assigned = [];
  if (!isPlayerControlledSide(state, s)) assigned = aiAssign(state, s);
  refreshPendingReasons(state, s);
  return { ok: true, reasonRu: created.length ? "Создано заявок: " + created.length + "." : "Новых заявок нет.", created: created.map(view), assigned, playerControlled: isPlayerControlledSide(state, s) };
}

/**
 * Раз в ход переводит наблюдаемое состояние обеих сторон в заявки.
 * turn записывается только как номер хода создания новой заявки.
 * Без потребностей состояние не изменяется.
 */
export function stepLogisticsRequestsTurn(state, { turn } = {}) {
  if (!state || typeof state !== "object") return fail("Ожидается состояние боя.", { created: [], assigned: [], bySide: {} });
  const recordedTurn = Number.isFinite(turn) ? turn : (state.turn ?? 0);
  const observed = SIDES.map((s) => ({ side: s, specs: collectRequestSpecs(state, s) }));
  const created = [];
  const assigned = [];
  const bySide = {};
  if (!observed.some((o) => o.specs.length > 0)) {
    for (const s of SIDES) refreshPendingReasons(state, s);
    for (const s of SIDES) bySide[s] = { created: 0, assigned: 0, playerControlled: isPlayerControlledSide(state, s) };
    return { ok: true, reasonRu: "Новых заявок нет.", turn: recordedTurn, created, assigned, bySide };
  }
  for (const { side, specs } of observed) {
    const player = isPlayerControlledSide(state, side);
    const aiPending = !player && tasksOf(state, side).some((t) => t.status === "pending");
    if (!specs.length && !aiPending) {
      refreshPendingReasons(state, side);
      bySide[side] = { created: 0, assigned: 0, playerControlled: player };
      continue;
    }
    if (!player && !networkOf(state, side)) {
      const hidden = [state.logisticsBySide, state.sandboxSetup?.logisticsBySide, state.setup?.logisticsBySide]
        .some((c) => c && c[side] && c[side].hidden);
      if (!hidden) getLogisticsNetwork(state, side, { phase: "battle" });
    }
    const r = generateLogisticsRequests(state, side, { turn: recordedTurn, specs });
    created.push(...r.created);
    assigned.push(...r.assigned.map((a) => ({ side, ...a })));
    bySide[side] = { created: r.created.length, assigned: r.assigned.length, playerControlled: player };
  }
  return { ok: true, reasonRu: created.length ? "Создано заявок: " + created.length + "." : "Новых заявок нет.", turn: recordedTurn, created, assigned, bySide };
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

function recrewContext(state) {
  // Те же группы резерва, что видит recrewVehicle, с учётом запасных хранилищ сети.
  const reserves = [];
  for (const s of SIDES) reserves.push(...(networkOf(state, s)?.reserves ?? []));
  return { reserves };
}

function validateRecrew(state, side, task, asset, selectedGroup = null) {
  const target = unitsOf(state).find((u) => u && String(u.id) === String(task.targetUnitId) && normSide(u.side) === side);
  if (!target) return "Машина для замены экипажа не найдена на своей стороне.";
  if (isVehicleDestroyed(target) || target.destroyed === true) return "Уничтоженной машине экипаж не назначается.";
  const donor = asset?.unit;
  if (!donor || normSide(donor.side) !== side) return "Резервное подразделение не найдено на своей стороне.";
  if (asset.carrier) return "Для замены экипажа назначьте резервное подразделение, а не отдельную машину.";
  if (String(donor.id) === String(target.id)) return "Подразделение не может заменить собственный экипаж.";
  if (donor.destroyed === true) return "Резервное подразделение уничтожено.";

  const net = networkOf(state, side);
  const ownGroups = (net?.reserves ?? []).filter((g) => g && (g.side === undefined || normSide(g.side) === side));
  const allGroups = recrewContext(state).reserves;
  const groups = (selectedGroup ? [selectedGroup] : ownGroups).filter((g) => VEHICLE_RECOVERY_DATA.crew.reserveKinds.includes(g.kind) && (g.memberIds || []).map(String).includes(String(donor.id)));
  if (!donorIsReserve(donor, { reserves: allGroups }) || (donor.designatedReserve !== true && !groups.length)) {
    return "Замену экипажа дают только солдаты ЗВРез или назначенного резерва.";
  }
  const soldiers = Array.isArray(donor.soldiers) ? donor.soldiers : [];
  const living = soldiers.length ? livingSoldiers(donor).length : (Number(donor.personnelCount) || 0);
  if (!(living > 0)) return "В резервном подразделении нет живых солдат для замены экипажа.";

  if (groups.some((g) => g.kind === "zvrez_battalion")) return null;
  const targetCompany = companyOfUnit(state, target.id);
  const companies = [];
  for (const g of groups) {
    const origin = (g.memberOrigins || []).find((o) => o && String(o.unitId) === String(donor.id));
    companies.push(g.companyId ?? origin?.companyId ?? companyOfUnit(state, donor.id));
  }
  if (!groups.length) {
    // Назначенный резерв без группы: подразделение роты — резерв роты, вне рот — резерв батальона.
    const c = companyOfUnit(state, donor.id);
    if (c) companies.push(c);
    else return null;
  }
  if (targetCompany && companies.includes(targetCompany)) return null;
  return "Резерв другой роты не может заменить экипаж этой машины. Резерв роты обслуживает только свою роту; ЗВРез батальона обслуживает любую роту.";
}

function resolveReserveGroup(state, side, task, assetId) {
  if (task.kind !== "recrew_vehicle") return null;
  const net = networkOf(state, side);
  const group = (net?.reserves ?? []).find((g) => g && g.id === assetId && (g.side === undefined || normSide(g.side) === side));
  if (!group) return null;
  if (!VEHICLE_RECOVERY_DATA.crew.reserveKinds.includes(group.kind)) {
    return { error: "Замену экипажа дают только солдаты ЗВРез или назначенного резерва." };
  }
  const target = unitsOf(state).find((u) => u && String(u.id) === String(task.targetUnitId) && normSide(u.side) === side);
  if (!target) return { error: "Машина для замены экипажа не найдена на своей стороне." };
  if (isVehicleDestroyed(target) || target.destroyed === true) return { error: "Уничтоженной машине экипаж не назначается." };
  const need = Math.max(1, recrewCountFor(target));
  const members = [...new Set((group.memberIds ?? []).map(String))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let firstError = null;
  for (const id of members) {
    const donor = unitsOf(state).find((u) => u && String(u.id) === id && normSide(u.side) === side);
    if (!donor) continue;
    const asset = { type: "unit", carrier: null, unit: donor, id: donor.id };
    const err = validateRecrew(state, side, task, asset, group);
    if (err) { firstError ??= err; continue; }
    const soldiers = Array.isArray(donor.soldiers) ? donor.soldiers : [];
    const living = soldiers.length ? livingSoldiers(donor).length : (Number(donor.personnelCount) || 0);
    if (living < need) { firstError ??= "В резервной группе нет подразделения с достаточным числом живых солдат: нужно " + need + "."; continue; }
    return { assetId: donor.id };
  }
  return { error: firstError ?? "В резервной группе нет подходящего подразделения для замены экипажа." };
}

function validateAsset(state, side, task, asset) {
  if (task.kind === "recrew_vehicle") return validateRecrew(state, side, task, asset);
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
  clearPendingReason(task);
  task.assignedAssetId = assetId;
  task.status = "assigned";
}

function clearPendingReason(task) {
  if (!Object.prototype.hasOwnProperty.call(task, "requestReasonRu")) return;
  const original = task.requestReasonRu;
  delete task.requestReasonRu;
  if (original === null) delete task.reasonRu;
  else task.reasonRu = original;
}

/** Причина ожидания для обеих сторон. Ничего не назначает; пишет только при изменении. */
function refreshPendingReasons(state, side) {
  for (const task of tasksOf(state, side)) {
    if (!task || task.status !== "pending") continue;
    let eligible = false;
    let free = false;
    for (const id of candidateAssetIds(state, side, task)) {
      const check = validateLogisticsAssignment(state, side, task.id, id);
      if (!check.ok) continue;
      eligible = true;
      if (!check.busy) { free = true; break; }
    }
    if (free) {
      clearPendingReason(task);
      continue;
    }
    const reasons = DATA.pendingReasonsRu;
    const reason = eligible ? reasons.busy : reasons.byKind[task.kind];
    if (!reason) continue;
    if (Object.prototype.hasOwnProperty.call(task, "requestReasonRu")) {
      if (task.reasonRu !== reason) task.reasonRu = reason;
    } else {
      task.requestReasonRu = task.reasonRu ?? null;
      task.reasonRu = reason;
    }
  }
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
  const donors = [...new Set(unitsOf(state)
    .filter((u) => u && normSide(u.side) === side && donorIsReserve(u, recrewContext(state)))
    .map((u) => u.id))].sort((a, b) => String(a).localeCompare(String(b)));
  for (const t of pending) {
    for (const id of (t.kind === "recrew_vehicle" ? donors : assets)) {
      if (busy.has(id)) continue;
      // ИИ назначает только конкретное средство, которое прошло общую проверку.
      const check = validateLogisticsAssignment(state, side, t.id, id);
      if (!check.ok || String(check.assetId) !== String(id) || check.busy) continue;
      assignInternal(state, side, t, check.assetId);
      busy.add(check.assetId);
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

/** Общая чистая проверка назначения для assignLogisticsTask и listEligibleAssetsForTask. */
function validateLogisticsAssignment(state, side, taskId, assetId) {
  const loc = locateTask(state, side, taskId);
  if (loc.error) return { ok: false, reasonRu: loc.error.reasonRu, error: loc.error, assetId };
  const { s, task } = loc;
  const reject = (reasonRu) => ({ ok: false, reasonRu, error: fail(reasonRu, { task: view(task) }), s, task, assetId });
  if (task.status !== "pending" && task.status !== "assigned") return reject("Назначить средство можно только задаче в состоянии pending или assigned.");
  const resolved = resolveReserveGroup(state, s, task, assetId);
  if (resolved?.error) return reject(resolved.error);
  const finalId = resolved ? resolved.assetId : assetId;
  const asset = findAsset(state, s, finalId);
  const err = validateAsset(state, s, task, asset);
  if (err) return reject(err);
  const busy = tasksOf(state, s).find((t) => t !== task && OPEN.has(t.status) && t.assignedAssetId === finalId) ?? null;
  return {
    ok: true,
    reasonRu: busy ? "Средство назначено; у него уже есть незавершённая задача " + busy.id + "." : "Средство назначено.",
    s, task, assetId: finalId, asset, busy,
  };
}

export function assignLogisticsTask(state, side, taskId, assetId) {
  const check = validateLogisticsAssignment(state, side, taskId, assetId);
  if (!check.ok) return check.error;
  assignInternal(state, check.s, check.task, check.assetId);
  return { ok: true, reasonRu: check.reasonRu, task: view(check.task) };
}

function validPos(p) {
  return Boolean(p && typeof p === "object" && Number.isFinite(p.lat) && Number.isFinite(p.lon));
}

function taskTargetPosition(state, side, task) {
  const ownUnit = (id) => unitsOf(state).find((u) => u && id != null && String(u.id) === String(id) && normSide(u.side) === side) ?? null;
  if (task.targetUnitId != null) {
    const u = ownUnit(task.targetUnitId);
    return validPos(u?.position) ? u.position : null;
  }
  const id = task.pointId;
  if (id == null) return null;
  const net = networkOf(state, side);
  const node = (net?.nodes ?? []).find((n) => n && String(n.id) === String(id));
  if (node) {
    const host = node.hostUnitId ? unitsOf(state).find((u) => u && String(u.id) === String(node.hostUnitId)) : null;
    if (host && normSide(host.side) !== side) return null;
    if (validPos(node.position)) return node.position;
  }
  if (task.kind === "evac_casualties") {
    for (const q of state?.casevac?.queue ?? []) {
      if (q && normSide(q.side) === side && String(q.unitId ?? q.requestId) === String(id) && validPos(q.pickupPos)) return q.pickupPos;
    }
    for (const c of state?.vehicleCasevac?.casualties ?? []) {
      if (!c || normSide(c.side) !== side) continue;
      const stage = c.stage ?? "platoon";
      if ((c.vehicleUnitId ?? c.unitId ?? "unknown") + ":" + stage === String(id)) {
        const p = c.points?.[stage] ?? c.pos;
        if (validPos(p)) return p;
        const u = ownUnit(c.vehicleUnitId ?? c.unitId);
        if (validPos(u?.position)) return u.position;
      }
    }
  }
  const u = ownUnit(id) ?? ownUnit(String(id).split(":")[0]);
  return validPos(u?.position) ? u.position : null;
}

function positive(v) {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

function estimateEtaMin(state, side, task, asset) {
  if (!asset) return undefined;
  const from = asset.unit?.position ?? asset.carrier?.position;
  const to = taskTargetPosition(state, side, task);
  if (!validPos(from) || !validPos(to)) return undefined;
  let speed = null;
  for (const o of [asset.carrier, asset.unit]) {
    if (!o) continue;
    if (positive(o.speedMps)) { speed = o.speedMps; break; }
    if (positive(o.speedKmh)) { speed = o.speedKmh / 3.6; break; }
    if (positive(o.maxSpeedKmh)) { speed = o.maxSpeedKmh / 3.6; break; }
  }
  if (speed === null) {
    const u = asset.unit;
    if (task.kind === "recrew_vehicle" && (!u?.vehicle || asset.unit?.dismounted === true)) {
      speed = PHYSICAL.infantry?.baseWalkMps ?? null;
    } else {
      const profileId = u?.vehicle?.profileId ?? u?.vehicleProfileId ?? u?.profileId
        ?? asset.carrier?.symbol?.equipmentClass ?? null;
      let profile = profileId && Object.prototype.hasOwnProperty.call(PHYSICAL.profiles, profileId) ? PHYSICAL.profiles[profileId] : null;
      if (!profile && asset.carrier) {
        const k = asset.carrier.kind;
        const fallback = k === "battalion_truck" || k === "battalion_medical" ? "ural_4320" : k === "company_vehicle" ? "btr_80" : null;
        const mapped = fallback === "btr_80" ? "btr80" : fallback;
        if (mapped) profile = PHYSICAL.profiles[mapped] ?? null;
      }
      if (profile) speed = profile.maxOffroadSpeedMps;
      else if (task.kind === "recrew_vehicle") speed = PHYSICAL.infantry?.baseWalkMps ?? null;
    }
  }
  if (!positive(speed)) return undefined;
  try {
    const d = distanceMeters(from, to);
    if (!Number.isFinite(d)) return undefined;
    return Math.round((d / speed / 60) * 10) / 10;
  } catch {
    return undefined;
  }
}

function candidateAssetIds(state, s, task) {
  const net = networkOf(state, s);
  const units = unitsOf(state);
  const ownUnit = new Map();
  for (const u of units) if (u && u.id !== undefined && normSide(u.side) === s) ownUnit.set(String(u.id), u);
  const allUnits = new Map();
  for (const u of units) if (u && u.id !== undefined) allUnits.set(String(u.id), u);
  const ids = new Map();
  const add = (id) => { if (id !== undefined && id !== null && !ids.has(String(id))) ids.set(String(id), id); };

  for (const c of net?.carriers ?? []) {
    if (!c || c.id == null) continue;
    if (c.side !== undefined && normSide(c.side) !== s) continue;
    const host = allUnits.get(String(c.unitId));
    if (host && normSide(host.side) !== s) continue;
    add(c.id);
  }
  for (const u of ownUnit.values()) {
    if (task.kind === "recrew_vehicle" || u.structureRole === "maintenance" || u.structureRole === "repair_base") add(u.id);
  }
  if (task.kind === "recrew_vehicle") {
    for (const g of net?.reserves ?? []) {
      if (g && g.id != null && (g.side === undefined || normSide(g.side) === s)) add(g.id);
    }
  }

  return [...ids.values()];
}

/** Средства своей стороны для задачи: сначала допустимые, затем по assetId. Состояние не изменяется. */
export function listEligibleAssetsForTask(state, side, taskId) {
  const loc = locateTask(state, side, taskId);
  if (loc.error) return [];
  const { s, task } = loc;
  const ids = candidateAssetIds(state, s, task);

  const out = [];
  for (const id of ids.values()) {
    const check = validateLogisticsAssignment(state, side, taskId, id);
    const item = { assetId: id, ok: check.ok, reasonRu: check.ok && !check.busy ? "Средство доступно для назначения." : check.reasonRu };
    if (check.ok) {
      const eta = estimateEtaMin(state, side, task, check.asset);
      if (eta !== undefined) item.etaMin = eta;
    }
    out.push(item);
  }
  return out.sort((a, b) => {
    if (a.ok !== b.ok) return a.ok ? -1 : 1;
    const x = String(a.assetId), y = String(b.assetId);
    return x < y ? -1 : x > y ? 1 : 0;
  });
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
