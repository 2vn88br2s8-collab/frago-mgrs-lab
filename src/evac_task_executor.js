/**
 * src/evac_task_executor.js — обработчик задач evac_casualties очереди логистики (MEDMODEL).
 *
 * Контракт: /workspace/combat-model-plan/logistics_task_queue_contract.md.
 * - Автоматической логистики для стороны игрока нет: машина движется только по назначенной задаче.
 * - Переходы статусов: assigned -> en_route -> executing -> done | failed (с русским reasonRu).
 * - assignedAssetId никогда не очищается; статус cancelled выставляет только игрок.
 * - Никаких нештатных медпунктов и медмашин: доставка только на штатный медпункт (TOE/ORBAT).
 * - Без Math.random: только DeterministicRng.
 */

import {
  CASEVAC_SHUTTLE_DEFAULTS,
  createStabilizationPoint,
  createMedevacVehicle,
  createCasevacShuttleState,
  requestCasevac,
  dispatchShuttleVehicleForPoint,
  stepSingleShuttleVehicle,
  releaseShuttleLoadingPlan,
  effectiveVehicleSpeedKmh,
  normalizeShuttlePosition,
  CasevacHemisphereError,
  CASEVAC_FIRE_PARAMS,
} from "./casevac_shuttle.js";
import {
  ensureVehicleCasevacState,
  compareVehicleCasevacCasualties,
  finalizeVehicleCasevacDelivery,
} from "./vehicle_casevac.js";
import { classifyVehicleState } from "./vehicle_recovery.js";
import { distanceMeters, describePosition } from "./mgrs.js";
import { createRng } from "./rng.js";

const GOLDEN_HOUR_MIN = 60;
const EPS = 1e-6;
const OPEN_STATUSES = new Set(["assigned", "en_route", "executing"]);

/** Транзиентный учёт машин, уже шагнувших в этом ходе через обработчик (не сериализуется в state). */
const STEPPED_BY_STATE = new WeakMap();

function markVehicleStepped(state, vehicleId) {
  if (!state || typeof state !== "object" || vehicleId == null) return;
  let set = STEPPED_BY_STATE.get(state);
  if (!set) {
    set = new Set();
    STEPPED_BY_STATE.set(state, set);
  }
  set.add(String(vehicleId));
}

/** Возвращает и очищает множество id машин, уже шагнувших в текущем ходе через обработчик. */
export function consumeSteppedEvacVehicleIds(state) {
  if (!state || typeof state !== "object") return null;
  const set = STEPPED_BY_STATE.get(state) ?? null;
  if (set) STEPPED_BY_STATE.delete(state);
  return set;
}

/** Множество id средств (carrierId и unitId), занятых открытой задачей evac_casualties. */
export function getOpenEvacTaskAssetIds(state) {
  const out = new Set();
  const store = state?.logisticsTasksBySide;
  if (!store || typeof store !== "object") return out;
  for (const side of Object.keys(store)) {
    const tasks = store[side]?.tasks;
    if (!Array.isArray(tasks)) continue;
    for (const t of tasks) {
      if (!t || t.kind !== "evac_casualties" || !OPEN_STATUSES.has(t.status) || t.assignedAssetId == null) continue;
      out.add(String(t.assignedAssetId));
      const net = networkOf(state, normSide(side));
      const c = net?.carriers?.find((x) => x && String(x.id) === String(t.assignedAssetId));
      if (c?.unitId != null) out.add(String(c.unitId));
    }
  }
  return out;
}

function normSide(side) {
  const s = String(side ?? "").toLowerCase();
  if (s === "blue" || s === "ua" || s === "zsu") return "zsu";
  if (s === "red" || s === "rf") return "rf";
  return s;
}

function clone(x) {
  return x === undefined ? undefined : JSON.parse(JSON.stringify(x));
}

function unitsOf(state) {
  if (Array.isArray(state?.units)) return state.units;
  if (state?.units && typeof state.units === "object") return Object.values(state.units);
  return [];
}

function findUnit(state, id) {
  if (id == null) return null;
  const sid = String(id);
  return unitsOf(state).find((u) => u && (String(u.id) === sid || String(u.unitId) === sid)) ?? null;
}

function networkOf(state, side) {
  const s = normSide(side);
  for (const c of [state?.logisticsBySide, state?.sandboxSetup?.logisticsBySide, state?.setup?.logisticsBySide]) {
    const n = c && c[s];
    if (n && typeof n === "object" && !n.hidden) return n;
  }
  return null;
}

function unitAlive(u) {
  if (!u || typeof u !== "object") return false;
  if (u.alive === false || u.destroyed === true || u.status === "destroyed" || u.vehicleLost === true) return false;
  return true;
}

function soldierDead(s) {
  if (!s) return true;
  if (s.alive === false || s.dead === true || s.status === "dead" || s.status === "kia") return true;
  if (s.statuses?.alive === false || s.statuses?.woundLevel === "dead") return true;
  if (s.tccc?.casualty && s.tccc.casualty.alive === false) return true;
  return false;
}

function soldierWounded(s) {
  if (!s || soldierDead(s) || s.evacuated === true) return false;
  if (s.tccc?.casualty?.evacuated === true) return false;
  const c = s.tccc?.casualty;
  if (c && Array.isArray(c.wounds) && c.wounds.length > 0) return true;
  const wl = s.statuses?.woundLevel ?? s.woundLevel;
  if (wl && wl !== "none") return true;
  if (Array.isArray(s.statuses?.wounds) && s.statuses.wounds.length > 0) return true;
  if (Array.isArray(s.wounds) && s.wounds.length > 0) return true;
  return false;
}

function validLatLon(p) {
  return Boolean(p && typeof p === "object" && typeof p.lat === "number" && Number.isFinite(p.lat) && typeof p.lon === "number" && Number.isFinite(p.lon));
}

function posOf(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (validLatLon(obj)) return { lat: obj.lat, lon: obj.lon };
  if (validLatLon(obj.position)) return { lat: obj.position.lat, lon: obj.position.lon };
  if (validLatLon(obj.pos)) return { lat: obj.pos.lat, lon: obj.pos.lon };
  return null;
}

function distM(a, b) {
  const pa = posOf(a);
  const pb = posOf(b);
  if (!pa || !pb) return Infinity;
  return distanceMeters(pa, pb);
}

function stepPosAlong(from, to, meters) {
  const d = distanceMeters(from, to);
  if (d <= EPS || meters >= d) return { lat: to.lat, lon: to.lon };
  const f = meters / d;
  return { lat: from.lat + (to.lat - from.lat) * f, lon: from.lon + (to.lon - from.lon) * f };
}

function syncAssetPosition(assetUnit, pos) {
  if (!assetUnit || !validLatLon(pos)) return;
  const next = { lat: pos.lat, lon: pos.lon };
  try {
    const desc = describePosition(next);
    if (desc?.mgrs) next.mgrs = desc.mgrs;
  } catch { /* без MGRS */ }
  assetUnit.position = next;
}

function findCarrier(state, side, assetId, assetUnit) {
  const net = networkOf(state, side);
  if (!net || !Array.isArray(net.carriers)) return null;
  if (assetId != null) {
    const byId = net.carriers.find((c) => c && String(c.id) === String(assetId));
    if (byId) return byId;
  }
  if (assetUnit?.id != null) {
    return net.carriers.find((c) => c && String(c.unitId) === String(assetUnit.id)) ?? null;
  }
  return null;
}

function isAssetLost(assetUnit, carrier, shuttleVehicle = null) {
  if (!assetUnit) return true;
  if (!unitAlive(assetUnit)) return true;
  const vs = classifyVehicleState(assetUnit);
  if (vs === "destroyed" || vs === "crew_lost") return true;
  if (carrier && (carrier.vehicleState === "destroyed" || carrier.vehicleState === "crew_lost")) return true;
  if (shuttleVehicle && (shuttleVehicle.stage === "destroyed" || shuttleVehicle.stage === "immobilized")) return true;
  return false;
}

/**
 * Проверяет наличие штатных медицинских средств стороны в сети логистики (TOE/ORBAT):
 * узел battalion_medical / company_medical_post (или подразделение structureRole === "medical")
 * и хотя бы один штатный санитарный транспорт (battalion_medical) или выделенная машина роты.
 */
export function hasToeLogisticsMedicalAssets(state, side) {
  const s = normSide(side);
  const net = networkOf(state, s);
  const hasNode = Boolean(
    net?.nodes?.some((n) => n && (n.kind === "battalion_medical" || n.kind === "company_medical_post") && validLatLon(n.position))
    || unitsOf(state).some((u) => u && normSide(u.side) === s && u.structureRole === "medical" && unitAlive(u) && validLatLon(u.position))
  );
  if (!hasNode) return false;
  const hasCarrier = Boolean(
    net?.carriers?.some((c) => {
      if (!c || c.vehicleState === "destroyed" || c.vehicleState === "crew_lost") return false;
      const u = findUnit(state, c.unitId);
      if (u && isAssetLost(u, c)) return false;
      return c.kind === "battalion_medical" || (c.kind === "company_vehicle" && c.detached === true);
    })
  );
  return hasCarrier;
}

/**
 * Возвращает список точек с ранеными, ожидающими эвакуации на стороне side
 * (единая выборка поверх state.casevac.queue и state.vehicleCasevac.casualties).
 */
export function getCasualtiesAwaitingEvac(state, side) {
  const s = normSide(side);
  const byPoint = new Map();
  const bump = (pointId, kind, position, n) => {
    const key = kind + ":" + pointId;
    if (!byPoint.has(key)) byPoint.set(key, { pointId, kind, position: position ? clone(position) : null, casualties: 0 });
    byPoint.get(key).casualties += n;
  };
  for (const q of state?.casevac?.queue ?? []) {
    if (!q || normSide(q.side) !== s || q.status === "completed") continue;
    const waiting = (q.casualties ?? []).filter((c) => c && c.status !== "delivered" && c.status !== "dead").length;
    if (waiting > 0) bump(String(q.unitId ?? q.requestId), "casevac_pickup", posOf(q.pickupPos), waiting);
  }
  for (const c of state?.vehicleCasevac?.casualties ?? []) {
    if (!c || normSide(c.side) !== s) continue;
    if (typeof c.status === "string" && !c.status.startsWith("waiting")) continue;
    const stage = c.stage ?? "platoon";
    const pos = posOf(c.points?.[stage] ?? c.pos);
    bump(String(c.vehicleUnitId ?? c.unitId ?? "unknown") + ":" + stage, "vehicle_casevac_" + stage, pos, 1);
  }
  return [...byPoint.values()].sort((a, b) => String(a.pointId).localeCompare(String(b.pointId)));
}

function ensureCasevacContainer(state) {
  if (!state.casevac || typeof state.casevac !== "object") {
    state.casevac = createCasevacShuttleState({ stabPoints: [], vehicles: [], units: unitsOf(state), turnNumber: state.turn ?? 0 });
  } else {
    state.casevac.units = unitsOf(state);
    if (!Array.isArray(state.casevac.stabPoints)) state.casevac.stabPoints = [];
    if (!Array.isArray(state.casevac.vehicles)) state.casevac.vehicles = [];
    if (!Array.isArray(state.casevac.queue)) state.casevac.queue = [];
    if (!Array.isArray(state.casevac.inProgress)) state.casevac.inProgress = [];
    if (!Array.isArray(state.casevac.delivered)) state.casevac.delivered = [];
    if (!Array.isArray(state.casevac.events)) state.casevac.events = [];
  }
  return state.casevac;
}

/**
 * Находит реальный штатный медицинский пункт стороны (TOE/ORBAT).
 * Никогда не создаёт нештатный пункт по умолчанию.
 */
function ensureToeStabPoint(state, side, refPos = null) {
  const s = normSide(side);
  const cv = ensureCasevacContainer(state);
  const existing = cv.stabPoints.filter((p) => p && (!p.side || normSide(p.side) === s) && posOf(p.pos));
  if (existing.length) {
    if (!refPos) return existing[0];
    return [...existing].sort((a, b) => distM(a.pos, refPos) - distM(b.pos, refPos) || String(a.id).localeCompare(String(b.id)))[0];
  }
  const net = networkOf(state, s);
  if (net && Array.isArray(net.nodes)) {
    const bn = net.nodes.filter((n) => n && n.kind === "battalion_medical" && validLatLon(n.position));
    const co = net.nodes.filter((n) => n && n.kind === "company_medical_post" && validLatLon(n.position));
    const pool = bn.length ? bn : co;
    if (pool.length) {
      const pick = refPos
        ? [...pool].sort((a, b) => distM(a.position, refPos) - distM(b.position, refPos) || String(a.id).localeCompare(String(b.id)))[0]
        : pool[0];
      const sp = createStabilizationPoint({
        id: String(pick.id),
        side: s,
        name: pick.labelRu ?? pick.name ?? (pick.kind === "battalion_medical" ? "Медицинский пункт батальона" : "Медицинский пост роты"),
        pos: { lat: pick.position.lat, lon: pick.position.lon },
      });
      sp.toeNodeId = String(pick.id);
      if (pick.hostUnitId) sp.sourceUnitId = String(pick.hostUnitId);
      cv.stabPoints.push(sp);
      return sp;
    }
  }
  const medUnits = unitsOf(state).filter((u) => u && normSide(u.side) === s && u.structureRole === "medical" && unitAlive(u) && validLatLon(u.position));
  if (medUnits.length) {
    const pick = refPos
      ? [...medUnits].sort((a, b) => distM(a.position, refPos) - distM(b.position, refPos) || String(a.id).localeCompare(String(b.id)))[0]
      : medUnits[0];
    const sp = createStabilizationPoint({
      id: String(pick.id),
      side: s,
      name: pick.name ?? "Медицинский пункт",
      pos: { lat: pick.position.lat, lon: pick.position.lon },
    });
    sp.sourceUnitId = String(pick.id);
    cv.stabPoints.push(sp);
    return sp;
  }
  return null;
}

function inferMobilityClass(assetUnit, carrier) {
  if (carrier?.mobilityClass === "tracked" || carrier?.mobilityClass === "wheeled") return carrier.mobilityClass;
  const cat = String(assetUnit?.vehicle?.category ?? assetUnit?.vehicleProfileId ?? "").toLowerCase();
  if (cat.includes("bmp") || cat.includes("mtlb") || cat.includes("tracked") || cat.includes("tank")) return "tracked";
  return "wheeled";
}

function ensureToeShuttleVehicle(state, side, task, assetUnit, carrier, homeStabPointId) {
  const cv = ensureCasevacContainer(state);
  const aid = String(task.assignedAssetId ?? assetUnit.id);
  let v = cv.vehicles.find((x) => x && (String(x.id) === aid || (assetUnit?.id && String(x.sourceUnitId) === String(assetUnit.id))));
  if (!v) {
    const p = posOf(assetUnit);
    if (!p) return null;
    v = createMedevacVehicle({
      id: aid,
      side: normSide(side),
      name: assetUnit.name ?? carrier?.labelRu ?? aid,
      model: carrier?.vehicleName ?? assetUnit.vehicle?.name ?? "Штатная эвакомашина",
      pos: p,
      homeStabPointId,
      litterCapacity: carrier?.litterCapacity ?? CASEVAC_SHUTTLE_DEFAULTS.litterCapacity,
      ambulatoryCapacity: carrier?.ambulatoryCapacity ?? CASEVAC_SHUTTLE_DEFAULTS.ambulatoryCapacity,
      mobilityClass: inferMobilityClass(assetUnit, carrier),
      maxSpeedKmh: carrier?.maxSpeedKmh ?? CASEVAC_SHUTTLE_DEFAULTS.maxSpeedKmh,
      armorLevel: carrier?.armorLevel ?? CASEVAC_SHUTTLE_DEFAULTS.armorLevel,
    });
    v.sourceUnitId = String(assetUnit.id);
    cv.vehicles.push(v);
  } else {
    if (!v.sourceUnitId && assetUnit?.id) v.sourceUnitId = String(assetUnit.id);
    if (!v.homeStabPointId && homeStabPointId) v.homeStabPointId = homeStabPointId;
    const assetPos = posOf(assetUnit);
    const existing = safeShuttleNorm(v.pos);
    // Размещение через setCasevacStaging меняет только позицию челночной машины,
    // поэтому её действующую позицию сохраняем, если само подразделение не перемещалось.
    const assetMoved = Boolean(assetPos && validLatLon(v.assetSyncPos)
      && (v.assetSyncPos.lat !== assetPos.lat || v.assetSyncPos.lon !== assetPos.lon));
    if (assetPos && (!existing || (v.stage === "idle_at_stab" && assetMoved))) {
      const n = safeShuttleNorm(assetPos);
      let next = null;
      if (n?.frame === "utm") {
        next = { lat: assetPos.lat, lon: assetPos.lon };
        try {
          const d = describePosition(assetPos);
          next.mgrs = d.mgrs;
          next.utm = d.utm;
        } catch { /* достаточно lat/lon */ }
      } else if (n?.frame === "local") {
        next = { x: n.x, y: n.y };
      }
      if (next && safeShuttleNorm(next)) {
        v.pos = next;
        v.frame = n.frame;
        v.mgrs = next.mgrs ?? null;
      }
    }
    if (!safeShuttleNorm(v.pos)) return null;
    if (v.stage === "idle_at_stab") {
      const owner = v.logisticsTaskId ? findTaskById(state, v.logisticsTaskId) : null;
      if (!owner || !OPEN_STATUSES.has(owner.status)) {
        if (Array.isArray(v.loadingPlan) && v.loadingPlan.length) releaseShuttleLoadingPlan(cv, v, "aborted");
      }
    }
  }
  return v;
}

/** Нормализованная позиция челнока ({ frame: "utm" | "local" }) или null, если позиция недействительна. */
function safeShuttleNorm(pos) {
  if (!pos || typeof pos !== "object") return null;
  try {
    const n = normalizeShuttlePosition(pos);
    if (n?.frame === "utm" && Number.isFinite(n.eastingM) && Number.isFinite(n.northingM)) return n;
    if (n?.frame === "local" && Number.isFinite(n.x) && Number.isFinite(n.y)) return n;
  } catch (e) {
    if (e instanceof CasevacHemisphereError) throw e;
    /* недействительная позиция */
  }
  return null;
}

function buildEnemyFireZones(state, side) {
  const s = normSide(side);
  const zones = [];
  for (const u of unitsOf(state)) {
    if (!u || !unitAlive(u) || normSide(u.side) === s || u.holdFire === true) continue;
    const p = posOf(u);
    if (!p) continue;
    const live = Array.isArray(u.soldiers) ? u.soldiers.filter((x) => x && !soldierDead(x)).length : 1;
    if (live <= 0) continue;
    zones.push({ pos: p, radiusM: u.fireRangeM ?? CASEVAC_FIRE_PARAMS.enemyFireRangeFallbackM, intensity: CASEVAC_FIRE_PARAMS.enemyFireIntensityFallback, side: normSide(u.side) });
  }
  return zones;
}

function taskRng(state, task, turnNumber) {
  const key = "evac_task_" + String(task.id) + "_" + String(turnNumber ?? state.turn ?? 0);
  if (state?.rng && typeof state.rng.fork === "function") return state.rng.fork(key);
  const baseSeed = typeof state?.seed === "number" ? state.seed : 20220224;
  return createRng(baseSeed).fork(key);
}

function recordTaskEvents(state, events, fallbackSide) {
  if (!Array.isArray(events) || !events.length) return;
  if (!Array.isArray(state.events)) state.events = [];
  const pending = PENDING_LOG_BY_STATE.get(state) ?? [];
  for (const ev of events) pending.push({ ...ev, side: ev.side ?? fallbackSide ?? null });
  PENDING_LOG_BY_STATE.set(state, pending);
  for (const e of events) {
    state.events.push({
      turn: state.turn ?? 0,
      phase: "tccc",
      side: e.side ?? fallbackSide ?? null,
      unitId: e.unitId ?? null,
      category: "эвакуация",
      text: e.text,
      type: e.type,
      vehicleId: e.vehicleId ?? null,
      soldierId: e.soldierId ?? null,
    });
  }
}

const PENDING_LOG_BY_STATE = new WeakMap();

/** События обработчика, которые движок ещё должен записать в журнал боя. */
export function consumePendingEvacLog(state) {
  const pending = PENDING_LOG_BY_STATE.get(state) ?? [];
  PENDING_LOG_BY_STATE.delete(state);
  return pending;
}

function updateDeliveredSoldiers(state, delivered) {
  for (const d of delivered || []) {
    const u = findUnit(state, d.unitId);
    const s = u && (u.soldiers || []).find((x) => x && x.id === d.soldierId);
    if (!s) continue;
    s.needsCasevac = false;
    s.casevacPriority = null;
    if (s.statuses) s.statuses.evacRequired = false;
    if (typeof s.goldenHourElapsedMin === "number") s.goldenHourRemainingMin = Math.max(0, GOLDEN_HOUR_MIN - s.goldenHourElapsedMin);
  }
}

function findTaskById(state, taskId) {
  const store = state?.logisticsTasksBySide;
  if (!store || typeof store !== "object" || taskId == null) return null;
  for (const side of Object.keys(store)) {
    const hit = store[side]?.tasks?.find((t) => t && t.id === taskId);
    if (hit) return hit;
  }
  return null;
}

/**
 * Останавливает машины, чьи задачи evac_casualties были отменены игроком (status === "cancelled").
 * Непогруженные раненые возвращаются в очередь. Вызывается до stepCasevacShuttleTurn.
 */
export function reconcileCancelledEvacTasks(state) {
  const cv = state?.casevac;
  if (!cv || !Array.isArray(cv.vehicles)) return;
  for (const v of cv.vehicles) {
    if (!v || !v.logisticsTaskId) continue;
    const t = findTaskById(state, v.logisticsTaskId);
    if (t && OPEN_STATUSES.has(t.status)) continue;
    // Задача отменена (или завершена/провалена) — остановить машину.
    if (v.evacMode === "vehicle_casevac") {
      const vc = state.vehicleCasevac;
      if (vc && Array.isArray(vc.casualties)) {
        for (const rec of vc.casualties) {
          if (rec && rec.transportId === v.id) {
            rec.transportId = null;
            rec.status = rec.stage === "company" ? "waiting_company" : "waiting_platoon";
          }
        }
      }
      v.vcCasualtyIds = [];
      v.vcTargetStage = null;
      v.vcDestPos = null;
      v.evacMode = null;
    } else {
      if (Array.isArray(v.loadingPlan) && v.loadingPlan.length > 0) {
        releaseShuttleLoadingPlan(cv, v, t?.status === "cancelled" ? "cancelled" : "aborted");
      }
      if (Array.isArray(v.onboard) && v.onboard.length > 0) {
        // Возвращаем бортовых в очередь по текущей позиции машины, чтобы никого не потерять.
        const byUnit = new Map();
        for (const c of v.onboard) {
          const uid = String(c.unitId ?? "unknown");
          if (!byUnit.has(uid)) byUnit.set(uid, []);
          byUnit.get(uid).push({ ...c, status: "waiting" });
        }
        for (const [uid, list] of byUnit.entries()) {
          cv.queue.push({
            requestId: "ret_" + v.id + "_" + (cv.nextRequestSeq = (cv.nextRequestSeq ?? 1) + 1),
            unitId: uid,
            side: v.side ?? null,
            pickupPos: clone(v.pos),
            priority: 1,
            requestedTurn: state.turn ?? 0,
            seq: cv.nextRequestSeq,
            status: "queued",
            casualties: list,
          });
        }
        v.onboard = [];
      }
    }
    v.stage = "idle_at_stab";
    v.assignment = null;
    v.route = null;
    v.stageRemainingMin = 0;
    v.stageTotalMin = 0;
    v.logisticsTaskId = null;
  }
}

function setTask(task, status, reasonRu) {
  task.status = status;
  if (reasonRu !== undefined) task.reasonRu = reasonRu;
}

function releaseVehicleCasevacLoad(state, v) {
  const vc = state?.vehicleCasevac;
  if (vc && Array.isArray(vc.casualties)) {
    for (const rec of vc.casualties) {
      if (rec && (rec.transportId === v.id || (Array.isArray(v.vcCasualtyIds) && v.vcCasualtyIds.includes(rec.soldierId)))) {
        rec.transportId = null;
        if (rec.status === "in_transit") rec.status = rec.stage === "company" ? "waiting_company" : "waiting_platoon";
      }
    }
  }
  v.vcCasualtyIds = [];
  v.vcTargetStage = null;
  v.vcDestPos = null;
  v.evacMode = null;
}

/**
 * Выполнение задачи evac_casualties для точки vehicle_casevac ("<unitId>:platoon" | "<unitId>:company").
 */
function handleVehicleCasevacTask(state, task, side, assetUnit, carrier, unitId, stage, turnNumber, turnMinutes) {
  const vc = ensureVehicleCasevacState(state);
  const sp = ensureToeStabPoint(state, side, posOf(assetUnit));
  if (!sp) {
    setTask(task, "failed", "Отсутствует штатный медицинский пункт для доставки раненых.");
    return;
  }
  const v = ensureToeShuttleVehicle(state, side, task, assetUnit, carrier, sp.id);
  if (!v) {
    setTask(task, "failed", "Не удалось определить позицию эвакуационного средства.");
    return;
  }

  const failAndRelease = (reasonRu) => {
    releaseVehicleCasevacLoad(state, v);
    v.stage = "idle_at_stab";
    v.assignment = null;
    v.route = null;
    v.logisticsTaskId = null;
    setTask(task, "failed", reasonRu);
  };

  if (isAssetLost(assetUnit, carrier, v)) {
    failAndRelease("Эвакуационное средство потеряно или выбыло из строя.");
    return;
  }

  const matchWaiting = () => vc.casualties
    .filter((c) => c && normSide(c.side) === side
      && String(c.vehicleUnitId ?? c.unitId) === unitId
      && c.stage === stage
      && typeof c.status === "string" && c.status.startsWith("waiting")
      && (c.transportId == null || c.transportId === v.id))
    .sort(compareVehicleCasevacCasualties);

  if (task.status === "assigned" || v.logisticsTaskId !== task.id || v.stage === "idle_at_stab") {
    const waiting = matchWaiting();
    if (!waiting.length) {
      failAndRelease("На точке эвакуации не осталось живых раненых.");
      return;
    }
    let freeLitter = v.litterCapacity ?? CASEVAC_SHUTTLE_DEFAULTS.litterCapacity;
    let freeAmb = v.ambulatoryCapacity ?? CASEVAC_SHUTTLE_DEFAULTS.ambulatoryCapacity;
    const picked = [];
    for (const rec of waiting) {
      const lit = rec.severity !== "light";
      if (lit) {
        if (freeLitter > 0) { freeLitter--; picked.push(rec); }
      } else {
        if (freeAmb > 0) { freeAmb--; picked.push(rec); }
        else if (freeLitter > 0) { freeLitter--; picked.push(rec); }
      }
    }
    if (!picked.length) {
      failAndRelease("Недостаточно вместимости эвакуационного средства.");
      return;
    }
    const primary = picked[0];
    const pickupPos = posOf(primary.points?.[stage]) ?? posOf(primary.pos) ?? posOf(findUnit(state, unitId));
    if (!pickupPos) {
      failAndRelease("Не определены координаты точки сбора раненых.");
      return;
    }
    let targetStage = "battalion";
    let destPos = posOf(sp.pos);
    if (stage === "platoon" && validLatLon(primary.points?.company) && distM(primary.points.company, destPos) > 50) {
      targetStage = "company";
      destPos = { lat: primary.points.company.lat, lon: primary.points.company.lon };
    }
    v.evacMode = "vehicle_casevac";
    v.logisticsTaskId = task.id;
    v.vcCasualtyIds = picked.map((r) => r.soldierId);
    v.vcTargetStage = targetStage;
    v.vcDestPos = destPos;
    v.assignment = { pickupPos, pointId: task.pointId, taskId: task.id };
    v.route = { from: clone(v.pos), to: clone(pickupPos), kind: "to_pickup" };
    v.stage = "en_route_to_pickup";
    v.stageRemainingMin = 0;
    v.stageTotalMin = 0;
    setTask(task, "en_route", "Эвакуационное средство выдвинулось к точке сбора раненых.");
  }

  // Продвижение по стадиям на turnMinutes.
  markVehicleStepped(state, v.id);
  const rng = taskRng(state, task, turnNumber);
  const weather = state.weather ?? null;
  const terrain = state.terrain ?? null;
  let remaining = Math.max(0, Number(turnMinutes) || CASEVAC_SHUTTLE_DEFAULTS.turnMinutes);
  let guard = 0;
  let deliveredCount = 0;

  while (guard++ < 16) {
    const activeRecs = () => (v.vcCasualtyIds || [])
      .map((sid) => vc.casualties.find((c) => c && c.soldierId === sid))
      .filter(Boolean);

    if (v.stage === "en_route_to_pickup" || v.stage === "loading") {
      if (activeRecs().length === 0) {
        failAndRelease("Раненые на точке погибли или уже эвакуированы до завершения погрузки.");
        return;
      }
    }
    if (v.stage === "en_route_to_stab" || v.stage === "unloading") {
      if (activeRecs().length === 0) {
        failAndRelease("Раненые погибли в ходе эвакуации до доставки на медпункт.");
        return;
      }
    }
    if (remaining <= EPS) break;

    if (v.stage === "en_route_to_pickup" || v.stage === "en_route_to_stab") {
      const toPickup = v.stage === "en_route_to_pickup";
      const cur = posOf(v.pos) ?? posOf(assetUnit);
      const dest = toPickup ? posOf(v.assignment?.pickupPos) : posOf(v.vcDestPos ?? sp.pos);
      if (!cur || !dest) { failAndRelease("Маршрут эвакуации недоступен."); return; }
      const d = distanceMeters(cur, dest);
      const spd = effectiveVehicleSpeedKmh(v, { weather, terrain, atPos: cur });
      const mPerMin = Math.max(1e-3, spd.kmh * 1000 / 60);
      const needMin = d / mPerMin;
      const travel = Math.min(remaining, needMin);
      const next = needMin <= remaining + EPS ? dest : stepPosAlong(cur, dest, mPerMin * remaining);
      v.pos = { lat: next.lat, lon: next.lon };
      syncAssetPosition(assetUnit, v.pos);
      v.distanceTravelledM = Math.round(((v.distanceTravelledM ?? 0) + Math.min(d, mPerMin * travel)) * 100) / 100;
      remaining -= travel;
      if (needMin <= travel + EPS) {
        const recs = activeRecs();
        const lit = recs.filter((r) => r.severity !== "light").length;
        const amb = recs.length - lit;
        const D = CASEVAC_SHUTTLE_DEFAULTS;
        if (toPickup) {
          v.stage = "loading";
          v.stageTotalMin = recs.length ? D.loadBaseMin + D.loadLitterMin * lit + D.loadAmbulatoryMin * amb : 0;
          v.stageRemainingMin = v.stageTotalMin;
          setTask(task, "executing", "Средство прибыло к точке сбора, идёт погрузка раненых.");
        } else {
          v.stage = "unloading";
          v.stageTotalMin = recs.length ? D.unloadBaseMin + D.unloadLitterMin * lit + D.unloadAmbulatoryMin * amb : 0;
          v.stageRemainingMin = v.stageTotalMin;
          setTask(task, "executing", "Средство прибыло на медицинский пункт, идёт выгрузка раненых.");
        }
        continue;
      }
      break;
    }

    if (v.stage === "loading") {
      const use = Math.min(remaining, v.stageRemainingMin);
      v.stageRemainingMin = Math.max(0, Math.round((v.stageRemainingMin - use) * 1000) / 1000);
      remaining -= use;
      if (v.stageRemainingMin > EPS) break;
      const recs = activeRecs();
      for (const r of recs) { r.status = "in_transit"; r.transportId = v.id; }
      v.stage = "en_route_to_stab";
      v.route = { from: clone(v.pos), to: clone(v.vcDestPos ?? sp.pos), kind: "to_stab" };
      setTask(task, "executing", "Раненые на борту (" + recs.length + "), движение на медицинский пункт.");
      continue;
    }

    if (v.stage === "unloading") {
      const use = Math.min(remaining, v.stageRemainingMin);
      v.stageRemainingMin = Math.max(0, Math.round((v.stageRemainingMin - use) * 1000) / 1000);
      remaining -= use;
      if (v.stageRemainingMin > EPS) break;
      const recs = activeRecs();
      const targetStage = v.vcTargetStage ?? "battalion";
      for (const r of recs) {
        const res = finalizeVehicleCasevacDelivery(state, r, {
          targetStage,
          destPos: v.vcDestPos ?? sp.pos,
          transportId: v.id,
          turnNumber,
          rng,
          tickMinutes: targetStage === "battalion" ? (Number(turnMinutes) || CASEVAC_SHUTTLE_DEFAULTS.turnMinutes) : 0,
        });
        recordTaskEvents(state, res.events, side);
        if (res.ok) deliveredCount++;
      }
      releaseVehicleCasevacLoad(state, v);
      v.completedSorties = (v.completedSorties ?? 0) + 1;
      v.stage = "idle_at_stab";
      v.assignment = null;
      v.route = null;
      v.logisticsTaskId = null;
      const rem = matchWaiting().length;
      if (deliveredCount > 0) {
        const destRu = targetStage === "company" ? "медицинский пост роты" : sp.name;
        setTask(task, "done", rem > 0
          ? "Доставлено на " + destRu + ": " + deliveredCount + " раненых; ожидают следующего рейса: " + rem + "."
          : "Эвакуация завершена: доставлено " + deliveredCount + " раненых на " + destRu + ".");
      } else {
        setTask(task, "failed", "Раненые погибли до завершения выгрузки на медицинском пункте.");
      }
      return;
    }
    break;
  }

  syncAssetPosition(assetUnit, v.pos);
  if (v.stage === "en_route_to_pickup") setTask(task, "en_route", "Эвакуационное средство следует к точке погрузки раненых.");
  else if (v.stage === "loading") setTask(task, "executing", "Идёт погрузка раненых на точке сбора.");
  else if (v.stage === "en_route_to_stab") setTask(task, "executing", "Раненые на борту, движение на медицинский пункт.");
  else if (v.stage === "unloading") setTask(task, "executing", "Идёт выгрузка раненых на медицинском пункте.");
}

/**
 * Основной обработчик задач evac_casualties для registerLogisticsEvacHandler (OPORD).
 * Вызывается один раз на средство за ход для текущей задачи этого средства.
 */
function executeEvacCasualtiesTask(state, task, { turnNumber = null, turnMinutes = null, assetUnit = null } = {}) {
  try {
    if (!state || !task) return;
    const tn = turnNumber ?? state.turn ?? 0;
    const tm = Number.isFinite(turnMinutes) ? turnMinutes : (state.turnDurationMin ?? CASEVAC_SHUTTLE_DEFAULTS.turnMinutes);
    const side = normSide(assetUnit?.side ?? String(task.id ?? "").split("_lt_")[0]);
    if (!assetUnit) {
      setTask(task, "failed", "Назначенное эвакуационное средство не найдено.");
      return;
    }
    const carrier = findCarrier(state, side, task.assignedAssetId, assetUnit);

    // 1. Проверка: точка цепочки эвакуации из машин ("<unitId>:platoon" | "<unitId>:company")?
    const vcMatch = /^(.+):(platoon|company)$/.exec(String(task.pointId ?? ""));
    if (vcMatch) {
      handleVehicleCasevacTask(state, task, side, assetUnit, carrier, vcMatch[1], vcMatch[2], tn, tm);
      return;
    }

    // 2. Обычный челночный CASEVAC (очередь state.casevac.queue или подразделение-цель).
    const cv = ensureCasevacContainer(state);
    const sp = ensureToeStabPoint(state, side, posOf(assetUnit));
    if (!sp) {
      setTask(task, "failed", "Отсутствует штатный медицинский пункт для доставки раненых.");
      return;
    }
    const v = ensureToeShuttleVehicle(state, side, task, assetUnit, carrier, sp.id);
    if (!v) {
      setTask(task, "failed", "Не удалось определить позицию эвакуационного средства.");
      return;
    }

    const failShuttle = (reasonRu) => {
      if (v.loadingPlan && v.loadingPlan.length > 0) releaseShuttleLoadingPlan(cv, v, "failed");
      v.assignment = null;
      v.route = null;
      v.logisticsTaskId = null;
      if (v.stage !== "destroyed" && v.stage !== "immobilized") v.stage = "idle_at_stab";
      setTask(task, "failed", reasonRu);
    };

    if (isAssetLost(assetUnit, carrier, v)) {
      failShuttle("Эвакуационное средство потеряно или выбыло из строя.");
      return;
    }

    const pointId = String(task.pointId ?? task.targetUnitId ?? "");
    if (!pointId) {
      failShuttle("Не указана точка эвакуации раненых.");
      return;
    }

    if (task.status === "assigned" || v.logisticsTaskId !== task.id || v.stage === "idle_at_stab") {
      // Если заявка ещё не в state.casevac.queue, но в подразделении есть раненые — ставим в очередь.
      const hasQueued = cv.queue.some((q) => q && (!q.side || normSide(q.side) === side) && q.casualties.length > 0
        && (String(q.unitId) === pointId || String(q.requestId) === pointId));
      if (!hasQueued) {
        const tgtUnit = findUnit(state, pointId);
        const soldiers = Array.isArray(tgtUnit?.soldiers) ? tgtUnit.soldiers : [];
        const woundedIds = soldiers.filter((s) => soldierWounded(s)).map((s) => s.id);
        if (tgtUnit && woundedIds.length > 0 && posOf(tgtUnit)) {
          requestCasevac(cv, { unitId: tgtUnit.id, soldierIds: woundedIds, pickupPos: posOf(tgtUnit), requestedTurn: tn, side });
        }
      }

      const disp = dispatchShuttleVehicleForPoint(cv, v, { pointId, stabPointId: sp.id, taskId: task.id });
      recordTaskEvents(state, disp.events, side);
      if (!disp.ok) {
        failShuttle(disp.reason === "no_capacity"
          ? "Недостаточно вместимости эвакуационного средства."
          : "На точке эвакуации не осталось живых раненых.");
        return;
      }
      v.logisticsTaskId = task.id;
      v.evacMode = "shuttle";
      setTask(task, "en_route", "Эвакуационное средство выдвинулось к точке сбора раненых.");
    }

    // Проверка: остались ли живые раненые до погрузки / на борту?
    if ((v.stage === "en_route_to_pickup" || v.stage === "loading") && (!v.loadingPlan || v.loadingPlan.length === 0)) {
      failShuttle("Раненые на точке погибли или уже эвакуированы до завершения погрузки.");
      return;
    }
    if ((v.stage === "en_route_to_stab" || v.stage === "unloading") && (!v.onboard || v.onboard.length === 0)) {
      failShuttle("Раненые погибли в ходе эвакуации до доставки на медпункт.");
      return;
    }

    markVehicleStepped(state, v.id);
    const rng = taskRng(state, task, tn);
    const stepRes = stepSingleShuttleVehicle(cv, v, {
      turnMinutes: tm,
      weather: state.weather ?? null,
      terrain: state.terrain ?? null,
      enemyFireZones: buildEnemyFireZones(state, side),
      rng,
      turnNumber: tn,
      allowAutoDispatch: false,
      tickOnDeliver: true,
    });
    syncAssetPosition(assetUnit, v.pos);
    recordTaskEvents(state, stepRes.events, side);
    updateDeliveredSoldiers(state, stepRes.delivered);

    if (v.stage === "destroyed" || v.stage === "immobilized") {
      if (v.stage === "destroyed") assetUnit.vehicleLost = true;
      v.logisticsTaskId = null;
      setTask(task, "failed", v.stage === "destroyed"
        ? "Эвакуационное средство уничтожено огнём противника на маршруте."
        : "Эвакуационное средство обездвижено на маршруте.");
      return;
    }
    if (v.stage === "en_route_to_pickup") {
      setTask(task, "en_route", "Эвакуационное средство следует к точке погрузки раненых.");
      return;
    }
    if (v.stage === "loading") {
      setTask(task, "executing", "Средство прибыло к точке сбора, идёт погрузка раненых.");
      return;
    }
    if (v.stage === "en_route_to_stab") {
      setTask(task, "executing", "Раненые на борту (" + v.onboard.length + "), движение на медицинский пункт.");
      return;
    }
    if (v.stage === "unloading") {
      setTask(task, "executing", "Средство прибыло на медицинский пункт, идёт выгрузка раненых.");
      return;
    }
    if (v.stage === "idle_at_stab") {
      v.logisticsTaskId = null;
      if (stepRes.delivered.length > 0) {
        const rem = cv.queue
          .filter((q) => q && (!q.side || normSide(q.side) === side) && (String(q.unitId) === pointId || String(q.requestId) === pointId))
          .reduce((n, q) => n + (q.casualties?.length ?? 0), 0);
        setTask(task, "done", rem > 0
          ? "Эвакуация завершена: доставлено " + stepRes.delivered.length + " раненых; ожидают следующего рейса: " + rem + "."
          : "Эвакуация завершена: доставлено " + stepRes.delivered.length + " раненых на " + sp.name + ".");
      } else {
        setTask(task, "failed", "Раненые погибли до завершения выгрузки на медицинском пункте.");
      }
    }
  } catch (err) {
    if (task && typeof task === "object") {
      setTask(task, "failed", "Ошибка выполнения задачи эвакуации: " + String(err?.message ?? err));
    }
  }
}

/** Обработчик evac_casualties: после провала возвращает непогруженных и бортовых раненых в ожидание. */
export function handleEvacCasualtiesTask(state, task, options = {}) {
  if (!state || !task) return executeEvacCasualtiesTask(state, task, options ?? {});
  const opts = options ?? {};
  const wasOpen = OPEN_STATUSES.has(task.status);
  const cvBefore = state.casevac;
  const assetUnit = opts.assetUnit ?? null;
  const side = normSide(assetUnit?.side ?? String(task.id ?? "").split("_lt_")[0]);

  executeEvacCasualtiesTask(state, task, opts);
  if (!wasOpen) return;

  try {
    const cv = state.casevac ?? cvBefore;
    if (!cv || !Array.isArray(cv.vehicles)) return;
    for (const v of cv.vehicles) {
      if (!v) continue;
      const byTask = v.logisticsTaskId === task.id || v.assignment?.taskId === task.id;
      const byAsset = (task.assignedAssetId != null && String(v.id) === String(task.assignedAssetId))
        || (assetUnit?.id != null && v.sourceUnitId != null && String(v.sourceUnitId) === String(assetUnit.id));
      if (!byTask && !byAsset) continue;
      if (!byTask && v.logisticsTaskId) {
        const other = findTaskById(state, v.logisticsTaskId);
        if (other && other.id !== task.id && OPEN_STATUSES.has(other.status)) continue;
      }
      if (normSide(v.side ?? side) !== side) continue;

      if (task.status === "done") {
        if (byAsset && Array.isArray(v.loadingPlan) && v.loadingPlan.length) releaseShuttleLoadingPlan(cv, v, "partial");
      } else if (task.status === "failed") {
        if (v.evacMode === "vehicle_casevac") {
          releaseVehicleCasevacLoad(state, v);
        } else {
          if (Array.isArray(v.loadingPlan) && v.loadingPlan.length) releaseShuttleLoadingPlan(cv, v, "failed");
          if (Array.isArray(v.onboard) && v.onboard.length) {
            const pickup = safeShuttleNorm(v.pos) ? clone(v.pos)
              : (safeShuttleNorm(v.assignment?.pickupPos) ? clone(v.assignment.pickupPos) : posOf(assetUnit));
            const byUnit = new Map();
            for (const c of v.onboard) {
              const uid = String(c.unitId ?? "unknown");
              if (!byUnit.has(uid)) byUnit.set(uid, []);
              const { requestId, ...rest } = c;
              void requestId;
              byUnit.get(uid).push({ ...rest, status: "queued" });
            }
            for (const [uid, list] of byUnit.entries()) {
              cv.queue.push({
                requestId: "ret_" + v.id + "_" + (cv.nextRequestSeq = (cv.nextRequestSeq ?? 1) + 1),
                unitId: uid,
                side: v.side ?? side,
                pickupPos: clone(pickup),
                priority: 1,
                requestedTurn: state.turn ?? 0,
                seq: cv.nextRequestSeq,
                status: "queued",
                casualties: list,
              });
            }
            v.onboard = [];
          }
        }
        if (v.stage !== "destroyed" && v.stage !== "immobilized") v.stage = "idle_at_stab";
        v.assignment = null;
        v.route = null;
        v.stageRemainingMin = 0;
        v.stageTotalMin = 0;
        v.logisticsTaskId = null;
      }

      const ap = posOf(assetUnit);
      if (ap) v.assetSyncPos = { lat: ap.lat, lon: ap.lon };
    }
  } catch {
    // Исходная причина провала задачи сохраняется.
  }
}
