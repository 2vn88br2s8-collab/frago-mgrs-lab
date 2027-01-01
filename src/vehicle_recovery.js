// src/vehicle_recovery.js — потери, перегрузка груза, ремонт и замена экипажа любой машины.
// Состояния читаются из существующих флагов: unit.vehicleLost, vehicle.destroyed, damageState.destroyed,
// damageState.hullHp, damageState.components.mobility.status, stage челнока эвакуации.
// Модуль не двигает машины и не бросает случайные числа.

import DATA from "../data/sandbox_vehicle_recovery.json" with { type: "json" };
import { distanceMeters } from "./mgrs.js";

export const VEHICLE_RECOVERY_DATA = DATA;

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function fail(reasonRu, extra = {}) {
  return { ok: false, reasonRu, ...extra };
}

function vehicleObject(unit) {
  return unit && unit.vehicle && typeof unit.vehicle === "object" && unit.vehicle !== unit ? unit.vehicle : null;
}

function damageStates(unit) {
  const v = vehicleObject(unit);
  return [unit?.damageState, v?.damageState].filter((ds) => ds && typeof ds === "object");
}

function stages(unit) {
  const v = vehicleObject(unit);
  return [unit?.stage, v?.stage].filter((s) => typeof s === "string");
}

export function isVehicleDestroyed(unit) {
  if (!unit) return false;
  if (unit.vehicleLost === true) return true;
  const v = vehicleObject(unit);
  if (v && v.destroyed === true) return true;
  for (const ds of damageStates(unit)) {
    if (ds.destroyed === true) return true;
    if (typeof ds.hullHp === "number" && ds.hullHp <= 0) return true;
  }
  return stages(unit).includes("destroyed");
}

function isVehicleImmobilized(unit) {
  if (stages(unit).includes("immobilized")) return true;
  return damageStates(unit).some((ds) => ds.components?.mobility?.status === "destroyed");
}

function soldierDead(s) {
  if (!s) return true;
  if (s.alive === false || s.dead === true) return true;
  const st = s.statuses || {};
  return st.casualtyStatus === "dead" || st.consciousness === "dead";
}

function billetOf(s) {
  return String(s?.billetId ?? s?.role ?? s?.crewRole ?? "");
}

/** Члены экипажа: записи unit.crew / damageState.crew, иначе бойцы на должностях экипажа, иначе все бойцы машинного подразделения. */
export function crewMembers(unit) {
  const soldiers = Array.isArray(unit?.soldiers) ? unit.soldiers.filter(Boolean) : [];
  const byId = new Map(soldiers.filter((s) => s.id != null).map((s) => [s.id, s]));
  const records = [unit?.crew, ...damageStates(unit).map((ds) => ds.crew)]
    .find((c) => Array.isArray(c) && c.length);
  if (records) {
    return records.map((m) => (m && typeof m === "object" ? m : byId.get(m))).filter(Boolean);
  }
  const billets = new Set(DATA.crew.crewBillets);
  const crew = soldiers.filter((s) => billets.has(billetOf(s)) || s.replacementCrew === true);
  if (crew.length) return crew;
  if (soldiers.length && unit?.armourGroupVehiclesOnly === true) return soldiers;
  return [];
}

export function crewSizeFor(unit) {
  const v = vehicleObject(unit);
  const type = v?.type || unit?.vehicleProfileId || v?.profileId || unit?.equipment?.[0]?.id || null;
  if (type && DATA.crew.sizeByType[type] !== undefined) return DATA.crew.sizeByType[type];
  const cat = v?.category || unit?.equipment?.[0]?.category || null;
  if (cat && DATA.crew.sizeByCategory[cat] !== undefined) return DATA.crew.sizeByCategory[cat];
  if (typeof unit?.equipment?.[0]?.crew === "number") return unit.equipment[0].crew;
  return null;
}

export function crewLost(unit) {
  const crew = crewMembers(unit);
  if (crew.length) return crew.every(soldierDead);
  if (typeof unit?.crewAlive === "number") return unit.crewAlive <= 0;
  return false;
}

export function classifyVehicleState(unit) {
  if (isVehicleDestroyed(unit)) return "destroyed";
  if (isVehicleImmobilized(unit)) return "immobilized";
  if (crewLost(unit)) return "crew_lost";
  return "operational";
}

function posOf(unit) {
  const p = unit?.position;
  return p && Number.isFinite(p.lat) && Number.isFinite(p.lon) ? p : null;
}

function distanceBetween(a, b) {
  const pa = posOf(a);
  const pb = posOf(b);
  if (!pa || !pb) return null;
  return distanceMeters(pa, pb);
}

function cargoOf(unit) {
  if (unit?.cargo && typeof unit.cargo === "object") return unit.cargo;
  const v = vehicleObject(unit);
  if (v?.cargo && typeof v.cargo === "object") return v.cargo;
  return null;
}

function cargoAmount(cargo) {
  if (!cargo) return 0;
  if (typeof cargo.amountKg === "number") return cargo.amountKg;
  if (typeof cargo.amount === "number") return cargo.amount;
  if (Array.isArray(cargo.items)) return cargo.items.length;
  return cargo.kind ? 1 : 0;
}

/**
 * Перегрузка груза с обездвиженной машины на другую машину в пределах радиуса.
 * from / to — подразделения с машиной. Груз хранится в unit.cargo (или vehicle.cargo).
 */
export function transferCargoFromImmobilized(from, to, opts = {}) {
  if (!from || !to) return fail("Нужны обездвиженная машина и машина-приёмщик.");
  if (from === to || (from.id && from.id === to.id)) return fail("Машина не может передать груз самой себе.");
  const fromState = classifyVehicleState(from);
  if (fromState === "destroyed") return fail("Машина уничтожена: её груз потерян, забрать его нельзя.", { fromState });
  if (fromState !== "immobilized") return fail("Груз передаётся только с обездвиженной, но не уничтоженной машины.", { fromState });
  const toState = classifyVehicleState(to);
  if (toState !== "operational") return fail("Машина-приёмщик не может двигаться или не имеет экипажа.", { toState });
  if (from.side && to.side && from.side !== to.side) return fail("Груз можно передать только машине своей стороны.");
  const cargo = cargoOf(from);
  if (!cargo || cargoAmount(cargo) <= 0 || cargo.lost === true) return fail("На обездвиженной машине нет груза для передачи.", { fromState });
  const d = distanceBetween(from, to);
  const radius = DATA.pickup.radiusM;
  if (d === null) return fail("Нет позиции одной из машин, расстояние не определено.");
  if (d > radius) return fail("Машина-приёмщик дальше радиуса перегрузки " + radius + " м (" + Math.round(d) + " м).");
  const capacity = typeof to.capacityKg === "number" ? to.capacityKg : (typeof opts.capacityKg === "number" ? opts.capacityKg : null);
  const existing = cargoOf(to);
  const load = cargoAmount(existing);
  if (capacity !== null && typeof cargo.amountKg === "number" && load + cargo.amountKg > capacity) {
    return fail("Груз не помещается в машину-приёмщик.");
  }
  const moved = clone(cargo);
  if (existing && cargoAmount(existing) > 0) {
    if (existing.kind !== moved.kind) return fail("Машина-приёмщик уже везёт другой груз.");
    if (typeof existing.amountKg === "number" && typeof moved.amountKg === "number") existing.amountKg += moved.amountKg;
    else if (Array.isArray(existing.items) && Array.isArray(moved.items)) existing.items.push(...moved.items);
  } else if (from.cargo && typeof from.cargo === "object") {
    to.cargo = moved;
  } else {
    vehicleObject(to).cargo = moved;
  }
  cargo.transferredTo = to.id ?? null;
  if (typeof cargo.amountKg === "number") cargo.amountKg = 0;
  if (typeof cargo.amount === "number") cargo.amount = 0;
  if (Array.isArray(cargo.items)) cargo.items = [];
  cargo.availableForPickup = false;
  return { ok: true, reasonRu: "Груз перегружен с обездвиженной машины.", cargo: clone(moved), distanceM: d, fromState, toState };
}

function maintenanceRole(unit) {
  return unit?.structureRole || unit?.role || null;
}

export function requestRepair(vehicle, maintenanceUnit, opts = {}) {
  if (!vehicle || !maintenanceUnit) return fail("Нужны машина и ремонтное подразделение.");
  const state = classifyVehicleState(vehicle);
  if (state === "destroyed") return fail("Уничтоженную машину отремонтировать нельзя.", { state });
  if (state !== "immobilized") return fail("Ремонт назначается обездвиженной машине.", { state });
  if (!DATA.repair.maintenanceRoles.includes(maintenanceRole(maintenanceUnit))) {
    return fail("Ремонт выполняют ремонтные подразделения (ремонт, ремонтная база).");
  }
  if (vehicle.side && maintenanceUnit.side && vehicle.side !== maintenanceUnit.side) return fail("Ремонтное подразделение другой стороны.");
  const d = distanceBetween(vehicle, maintenanceUnit);
  if (d === null) return fail("Нет позиции машины или ремонтников, расстояние не определено.");
  if (d > DATA.repair.rangeM) return fail("Ремонтники дальше " + DATA.repair.rangeM + " м от машины (" + Math.round(d) + " м).");
  if (vehicle.repair && vehicle.repair.status === "in_progress") return fail("Ремонт этой машины уже идёт.", { repair: clone(vehicle.repair) });
  const v = vehicleObject(vehicle);
  const cat = v?.category || vehicle.equipment?.[0]?.category || null;
  const duration = DATA.repair.durationMinByCategory[cat] ?? DATA.repair.defaultDurationMin;
  vehicle.repair = {
    status: "in_progress",
    maintenanceUnitId: maintenanceUnit.id ?? null,
    durationMin: duration,
    elapsedMin: 0,
    remainingMin: duration,
    tag: DATA.repair.tag,
  };
  return { ok: true, reasonRu: "Ремонт назначен, длительность " + duration + " мин.", repair: clone(vehicle.repair), state };
}

function restoreMobility(vehicle) {
  for (const ds of damageStates(vehicle)) {
    if (ds.components?.mobility?.status === "destroyed") ds.components.mobility.status = DATA.repair.restoredMobilityStatus;
  }
  const v = vehicleObject(vehicle);
  for (const o of [vehicle, v]) {
    if (o && o.stage === "immobilized") {
      o.stage = o.stageBeforeStop && o.stageBeforeStop !== "immobilized" ? o.stageBeforeStop : "idle_at_stab";
      o.stageBeforeStop = null;
    }
  }
}

export function advanceRepair(vehicle, elapsedMin, opts = {}) {
  if (!vehicle?.repair || vehicle.repair.status !== "in_progress") return fail("У машины нет начатого ремонта.");
  const state = classifyVehicleState(vehicle);
  if (state === "destroyed") {
    vehicle.repair.status = "cancelled";
    return fail("Машина уничтожена во время ремонта: ремонт прекращён.", { state, repair: clone(vehicle.repair) });
  }
  const dt = Number(elapsedMin);
  if (!Number.isFinite(dt) || dt < 0) return fail("Время ремонта должно быть неотрицательным числом минут.");
  const r = vehicle.repair;
  r.elapsedMin = Math.min(r.durationMin, r.elapsedMin + dt);
  r.remainingMin = Math.max(0, r.durationMin - r.elapsedMin);
  if (r.remainingMin > 0) return { ok: true, reasonRu: "Ремонт продолжается, осталось " + r.remainingMin + " мин.", repair: clone(r), state };
  r.status = "completed";
  restoreMobility(vehicle);
  return { ok: true, reasonRu: "Машина отремонтирована и снова может двигаться.", repair: clone(r), state: classifyVehicleState(vehicle), completed: true };
}

function reserveGroupsOf(context) {
  if (!context) return [];
  if (Array.isArray(context)) return context;
  if (Array.isArray(context.reserves)) return context.reserves;
  const out = [];
  for (const side of ["zsu", "rf"]) {
    const n = context.logisticsBySide?.[side] || context.setup?.logisticsBySide?.[side] || context.sandboxSetup?.logisticsBySide?.[side];
    if (Array.isArray(n?.reserves)) out.push(...n.reserves);
  }
  return out;
}

export function donorIsReserve(donor, context) {
  if (donor?.designatedReserve === true) return true;
  return reserveGroupsOf(context).some((g) => DATA.crew.reserveKinds.includes(g.kind) && (g.memberIds || []).includes(donor?.id));
}

export function livingSoldiers(unit) {
  return (Array.isArray(unit?.soldiers) ? unit.soldiers : []).filter((s) => s && !soldierDead(s));
}

/** Число солдат резерва, нужное для замены экипажа: погибшие члены экипажа или численность экипажа. */
export function recrewCountFor(unit) {
  const dead = crewMembers(unit).filter(soldierDead).length;
  return dead || crewSizeFor(unit) || 0;
}

/**
 * Замена погибшего экипажа солдатами из резерва. Солдаты переходят из резервного подразделения,
 * общая численность не растёт. Без списка бойцов переносится personnelCount.
 */
export function recrewVehicle(vehicle, donor, context = null, opts = {}) {
  if (!vehicle || !donor) return fail("Нужны машина и резервное подразделение.");
  const state = classifyVehicleState(vehicle);
  if (state === "destroyed") return fail("Уничтоженной машине экипаж не назначается.", { state });
  // Обездвиженной машине с погибшим экипажем тоже можно назначить экипаж: после ремонта она сразу готова.
  if (!crewLost(vehicle)) return fail("Замена экипажа нужна, когда экипаж погиб.", { state });
  if (vehicle.side && donor.side && vehicle.side !== donor.side) return fail("Резерв другой стороны.");
  if (!donorIsReserve(donor, context)) return fail("Замену экипажа дают только солдаты ЗВРез или назначенного резерва.");
  const size = crewSizeFor(vehicle);
  if (!size) return fail("Для этого типа машины численность экипажа не задана.");
  const dead = crewMembers(vehicle).filter(soldierDead);
  const need = dead.length || size;
  const donorSoldiers = Array.isArray(donor.soldiers) ? donor.soldiers : [];
  if (donorSoldiers.length) {
    const available = livingSoldiers(donor);
    if (available.length < need) return fail("В резерве недостаточно живых солдат: нужно " + need + ", есть " + available.length + ".");
    const moving = available.slice(0, need);
    const ids = new Set(moving.map((s) => s.id));
    donor.soldiers = donorSoldiers.filter((s) => !ids.has(s?.id));
    if (!Array.isArray(vehicle.soldiers)) vehicle.soldiers = [];
    for (const s of moving) {
      s.replacementCrew = true;
      s.mounted = true;
      s.dismounted = false;
      s.inVehicle = true;
      vehicle.soldiers.push(s);
    }
    for (const ds of damageStates(vehicle)) {
      if (Array.isArray(ds.crew)) ds.crew = moving.map((s) => s.id ?? s);
    }
    if (Array.isArray(vehicle.crew)) vehicle.crew = moving.map((s) => s.id ?? s);
    if (typeof donor.personnelCount === "number") donor.personnelCount = Math.max(0, donor.personnelCount - moving.length);
    if (typeof vehicle.personnelCount === "number") vehicle.personnelCount += moving.length;
    vehicle.crewAlive = moving.length;
    return { ok: true, reasonRu: "Экипаж заменён солдатами резерва: " + moving.length + " чел.", moved: moving.length, soldierIds: moving.map((s) => s.id ?? null), state: classifyVehicleState(vehicle) };
  }
  const have = Number(donor.personnelCount) || 0;
  if (have < need) return fail("В резерве недостаточно личного состава: нужно " + need + ", есть " + have + ".");
  donor.personnelCount = have - need;
  vehicle.personnelCount = (Number(vehicle.personnelCount) || 0) + need;
  vehicle.crewAlive = need;
  vehicle.replacementCrewCount = (Number(vehicle.replacementCrewCount) || 0) + need;
  return { ok: true, reasonRu: "Экипаж заменён личным составом резерва: " + need + " чел.", moved: need, state: classifyVehicleState(vehicle) };
}
