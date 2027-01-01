// src/logistics_economy.js — Метрическое снабжение на MGRS и экономика подготовки (Пакет паритета 2).
// Объединяет wargamer-lab/engine/logistics.js (топливные баки, расход, носимый запас),
// wargamer-lab/engine/supply_casevac.js (роли перевозчиков ВМТО / бронерезерв, состояния челнока,
// погрузка/разгрузка с учётом грузоподъёмности) и wargamer-lab/engine/economy.js (очки снабжения,
// прозрачный журнал операций и его сверка) с непрерывными маршрутами MGRS
// (src/maneuver_modes.js + src/mgrs_pathfinding.js + грунты src/theater_soil_map.js),
// личным БК бойцов (src/squad_combat.js: s.combat.ammo / s.ammo) и IFAK/CLS (src/soldier_model.js).
// Чистый ES-модуль без DOM. Состояние JSON-сериализуемо. Случайность — только src/rng.js.

import PROFILES from "../data/physical_profiles.json" with { type: "json" };
import PLACES_DATA from "../data/sandbox_places.json" with { type: "json" };
import { createRng } from "./rng.js";
import { describePosition, distanceMeters, latLonToUtm, resolveHemisphere } from "./mgrs.js";
import { planManeuverRoute } from "./maneuver_modes.js";
import { createIfak, createClsBag, resupplyClsBag, recomputeSoldierMass } from "./soldier_model.js";
import { soldierAmmoFor, WEAPON_PROFILES } from "./squad_combat.js";

export const LOGISTICS_CONTRACT_VERSION = "1.0.0";

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const r1 = (v) => Math.round(v * 10) / 10;
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;

function sideOf(s) {
  const v = String(s ?? "").toLowerCase();
  if (["zsu", "ua", "ukr", "friendly", "blue"].includes(v)) return "zsu";
  if (["rf", "ru", "hostile", "red"].includes(v)) return "rf";
  return v || null;
}

export function worldPos(pos) {
  let p = pos;
  if (p && typeof p === "object" && !p.utm && !p.pose && typeof p.mgrs !== "string" && typeof p.lat !== "number"
      && typeof p.eastingM !== "number" && typeof p.easting !== "number" && p.position) p = p.position;
  if (p && typeof p === "object" && typeof p.easting === "number" && p.eastingM === undefined) {
    p = { zone: p.zone, hemisphere: resolveHemisphere(p), eastingM: p.easting, northingM: p.northing };
  }
  const d = describePosition(p);
  return { lat: d.lat, lon: d.lon, utm: { ...d.utm }, mgrs: d.mgrs };
}


/**
 * Точка на отрезке a→b с долей f. Интерполяция идёт в сетке зоны точки a: b перепроецируется
 * в ту же зону (и приводится к полушарию a), поэтому работает у границ зон UTM и у экватора.
 */
function lerpWorld(a, b, f) {
  const z = a.utm.zone;
  const hemi = a.utm.hemisphere;
  const bb = latLonToUtm(b.lat, b.lon, { zone: z });
  let bn = bb.northingM;
  if (bb.hemisphere !== hemi) bn += hemi === "S" ? 10000000 : -10000000;
  return worldPos({ zone: z, hemisphere: hemi, eastingM: a.utm.eastingM + (bb.eastingM - a.utm.eastingM) * f, northingM: a.utm.northingM + (bn - a.utm.northingM) * f });
}

// ------------------------------------------------------------------ нормы

/** Ёмкость топливных баков, л (bmp/btr — из wargamer-lab logistics.js; остальные — допущение). */
export const FUEL_TANK_LITERS = Object.freeze({
  bmp2: 460, btr80: 300, t72b: 1200, ural_4320: 300,
});

/** Перевозчики снабжения (supply_casevac.js: vmto_truck / company_armored_reserve + пешие подносчики). */
export const CARRIER_TYPES = Object.freeze({
  ural_4320: Object.freeze({ id: "ural_4320", role: "vmto_truck", labelRu: "Урал-4320 (машина ВМТО)", profileId: "ural_4320", maxCargoKg: 5000, armored: false, loadMin: 10, unloadMin: 10, fuelTankL: 300 }),
  btr_80: Object.freeze({ id: "btr_80", role: "company_armored_reserve", labelRu: "БТР-80 (бронерезерв роты)", profileId: "btr80", maxCargoKg: 600, armored: true, loadMin: 8, unloadMin: 8, fuelTankL: 300 }),
  foot_porters: Object.freeze({ id: "foot_porters", role: "foot_porters", labelRu: "Пешие подносчики", profileId: "soldier", maxCargoKg: 120, armored: false, loadMin: 5, unloadMin: 5, fuelTankL: 0 }),
});

const CARRIER_ALIASES = Object.freeze({
  ural_4320: "ural_4320", ural: "ural_4320", truck: "ural_4320", vmto_truck: "ural_4320",
  btr_80: "btr_80", btr80: "btr_80", btr: "btr_80", company_armored_reserve: "btr_80",
  foot_porters: "foot_porters", foot: "foot_porters", porters: "foot_porters", infantry: "foot_porters",
});

/** Масса единицы груза, кг (боеприпасы — по массе боекомплекта оружия из справочника, приблизительно). */
export const CARGO_UNIT_MASS_KG = Object.freeze({ fuelLiterKg: 0.84, ifakKg: 0.8, clsKg: 6.0 });

export const RUN_STATES = Object.freeze([
  "planned", "loading_at_depot", "en_route_to_target", "unloading_at_target", "returning_to_depot", "completed", "failed",
]);

function weaponMassPerRound(weaponId) {
  const w = WEAPON_PROFILES?.[weaponId];
  const table = { ak74: 0.016, ak74m: 0.016, aks74u: 0.016, rpk74: 0.016, pkm: 0.022, nsv: 0.13, svd: 0.022, pm_pistol: 0.01, rpg7: 2.2, rpg7_pg7vl: 2.6, rpg26: 2.9, gp25: 0.25, ags17: 0.35, fagot: 13, stugna: 29, javelin: 15.9 };
  if (table[weaponId]) return table[weaponId];
  if (w && typeof w.ammoMassKg === "number") return w.ammoMassKg;
  return 0.02;
}

export function combatLoadFor(weaponId) {
  const w = WEAPON_PROFILES?.[weaponId];
  return w && typeof w.ammo === "number" ? w.ammo : 0;
}

// ------------------------------------------------------------------ состояние логистики

export function createLogisticsState(opts = {}) {
  const seed = opts.seed ?? 1;
  return {
    schema: "frago-mgrs-logistics-v1",
    contractVersion: LOGISTICS_CONTRACT_VERSION,
    seed,
    rng: createRng(seed).getState(),
    timeMin: 0,
    seq: 0,
    depots: [],
    carriers: [],
    runs: [],
    logEntries: [],
  };
}

function rngOf(state) {
  const r = createRng(state.seed ?? 1);
  if (state.rng) r.setState(state.rng);
  return r;
}

function log(state, side, category, text, details = {}) {
  const e = { seq: ++state.seq, timeMin: r2(state.timeMin), side: side ?? null, category, text, details };
  state.logEntries.push(e);
  return e;
}

function normalizeStocks(s = {}) {
  return {
    ammo: { ...(s.ammo || {}) },
    fuelLiters: Number(s.fuelLiters ?? s.fuelL ?? 0) || 0,
    ifak: Number(s.ifak ?? s.ifakKits ?? 0) || 0,
    cls: Number(s.cls ?? s.clsKits ?? 0) || 0,
  };
}

/** Тыловой склад / пункт снабжения: { id?, side, position, stocks: { ammo:{weaponId: rounds}, fuelLiters, ifak, cls } } */
export function addSupplyDepot(state, spec = {}) {
  const depot = {
    id: spec.id ? String(spec.id) : "depot_" + (++state.seq),
    side: sideOf(spec.side ?? "zsu"),
    name: spec.name ?? "Пункт снабжения",
    position: worldPos(spec.position ?? spec.mgrs),
    stocks: normalizeStocks(spec.stocks),
  };
  depot.mgrs = depot.position.mgrs;
  state.depots.push(depot);
  return clone(depot);
}

/** Перевозчик: { id?, type: ural_4320 | btr_80 | foot_porters, side, depotId?, position? } */
export function addSupplyCarrier(state, spec = {}) {
  const typeId = CARRIER_ALIASES[String(spec.type ?? spec.role ?? "ural_4320").toLowerCase()];
  if (!typeId) throw new RangeError("Неизвестный тип перевозчика: " + (spec.type ?? spec.role));
  const t = CARRIER_TYPES[typeId];
  const depot = spec.depotId ? state.depots.find((d) => d.id === String(spec.depotId)) : null;
  const carrier = {
    id: spec.id ? String(spec.id) : "carrier_" + (++state.seq),
    type: typeId,
    role: t.role,
    name: spec.name ?? t.labelRu,
    side: sideOf(spec.side ?? depot?.side ?? "zsu"),
    profileId: t.profileId,
    maxCargoKg: spec.maxCargoKg ?? t.maxCargoKg,
    armored: t.armored,
    depotId: depot ? depot.id : null,
    position: worldPos(spec.position ?? depot?.position ?? PLACES_DATA.defaultDepotPositionMgrs),
    fuelLiters: t.fuelTankL > 0 ? (spec.fuelLiters ?? t.fuelTankL) : 0,
    fuelTankL: t.fuelTankL,
    cargo: normalizeStocks({}),
    status: "idle",
    runId: null,
    stats: { deliveredRuns: 0, distanceM: 0, fuelUsedLiters: 0 },
  };
  state.carriers.push(carrier);
  return clone(carrier);
}

export function cargoMassKg(cargo = {}) {
  const c = normalizeStocks(cargo);
  let kg = c.fuelLiters * CARGO_UNIT_MASS_KG.fuelLiterKg + c.ifak * CARGO_UNIT_MASS_KG.ifakKg + c.cls * CARGO_UNIT_MASS_KG.clsKg;
  for (const [w, n] of Object.entries(c.ammo)) kg += Math.max(0, n) * weaponMassPerRound(w);
  return r2(kg);
}

// ------------------------------------------------------------------ угроза огня

function posOf(u) { return worldPos(u.position ?? u.mgrs ?? u); }

function pointThreat(p, env, side) {
  let threat = 0;
  const zones = env.threatZones ?? [];
  for (const z of zones) {
    const c = worldPos(z.center ?? z.centerMgrs ?? z.position);
    const d = distanceMeters(p.utm, c.utm);
    const rr = z.radiusM ?? 500;
    if (d <= rr) threat += (z.intensity ?? 0.5) * (1 - 0.5 * (d / rr));
  }
  const enemies = env.enemyUnits ?? [];
  for (const e of enemies) {
    if (!e || e.alive === false || e.destroyed === true) continue;
    if (side && sideOf(e.side) === side) continue;
    const ep = posOf(e);
    const range = e.fireRangeM ?? (e.kind === "vehicle" || /bmp|btr|tank|t72/i.test(String(e.profileId ?? e.type ?? "")) ? 1500 : 600);
    const d = distanceMeters(p.utm, ep.utm);
    if (d <= range) threat += (e.threatWeight ?? 0.35) * (1 - 0.6 * (d / range));
  }
  return clamp(threat, 0, 1);
}

/** Средняя и максимальная угроза огня вдоль маршрута (выборки каждые ~100 м). */
export function assessRouteThreat(points, env = {}, side = null) {
  if (!Array.isArray(points) || points.length === 0) return { mean: 0, max: 0, samples: 0, exposedFraction: 0 };
  const samples = [];
  for (let i = 0; i < points.length; i++) {
    samples.push(worldPos(points[i]));
    if (i + 1 < points.length) {
      const a = worldPos(points[i]); const b = worldPos(points[i + 1]);
      const d = distanceMeters(a.utm, b.utm);
      const n = Math.floor(d / 100);
      for (let k = 1; k <= n; k++) {
        const f = k / (n + 1);
        samples.push(lerpWorld(a, b, f));
      }
    }
  }
  const vals = samples.map((s) => pointThreat(s, env, side));
  const mean = vals.reduce((s, v) => s + v, 0) / vals.length;
  return { mean: r3(mean), max: r3(Math.max(...vals)), samples: vals.length, exposedFraction: r3(vals.filter((v) => v > 0.05).length / vals.length) };
}

// ------------------------------------------------------------------ планирование рейса

function findById(list, x) {
  if (x && typeof x === "object") return x;
  return list.find((q) => q.id === String(x)) ?? null;
}

/**
 * Спланировать рейс снабжения со склада к подразделению.
 * cargo: { ammo: { weaponId: rounds }, fuelLiters, ifak, cls }
 * Возвращает план (не меняет склад); dispatchSupplyRun ставит рейс в исполнение.
 */
export function planSupplyRun(depot, targetUnit, cargo = {}, env = {}, state = null) {
  const d = state ? findById(state.depots, depot) : depot;
  if (!d) return { ok: false, reason: "depot_not_found" };
  const carrier = env.carrier ? (state ? findById(state.carriers, env.carrier) : env.carrier) : null;
  const typeId = carrier ? carrier.type : (CARRIER_ALIASES[String(env.carrierType ?? "ural_4320").toLowerCase()] ?? "ural_4320");
  const ctype = CARRIER_TYPES[typeId];
  const want = normalizeStocks(cargo);
  const massKg = cargoMassKg(want);
  const maxCargo = carrier?.maxCargoKg ?? ctype.maxCargoKg;
  if (massKg > maxCargo + 1e-9) {
    return { ok: false, reason: "cargo_exceeds_capacity", cargoMassKg: massKg, maxCargoKg: maxCargo };
  }
  const depotPos = worldPos(d.position);
  const targetPos = worldPos(targetUnit.position ?? targetUnit);
  const mover = { position: depotPos, profileId: ctype.profileId, side: d.side, payloadKg: massKg };
  const routeEnv = { ...(env.routeEnv ?? {}), payloadKg: massKg };
  for (const k of ["season", "groundState", "weather", "temperatureC", "elevationAt", "buildings", "rivers", "crossings", "bridges", "railways", "levelCrossings", "fences", "surface"]) {
    if (env[k] !== undefined && routeEnv[k] === undefined) routeEnv[k] = env[k];
  }
  const route = planManeuverRoute(mover, targetPos, env.mode ?? "fast", routeEnv);
  if (!route.ok) return { ok: false, reason: "no_route", routeReason: route.reason };
  const threat = assessRouteThreat(route.points, env, sideOf(d.side));
  const delayFactor = 1 + 0.8 * threat.mean + 0.4 * threat.max;
  const oneWayMin = route.etaMinutes * delayFactor;
  const loadMin = ctype.loadMin;
  const unloadMin = ctype.unloadMin;
  const fuelOneWay = ctype.fuelTankL > 0 ? route.fuelLiters * (1 + 0.1 * massKg / Math.max(1, maxCargo)) : 0;
  const risk = r3(clamp(threat.mean * 0.6 + threat.max * 0.3, 0, 0.95) * (ctype.armored ? 0.5 : 1));
  return {
    ok: true,
    depotId: d.id ?? null,
    targetUnitId: targetUnit.id ?? null,
    carrierId: carrier?.id ?? null,
    carrierType: typeId,
    cargo: want,
    cargoMassKg: massKg,
    from: depotPos,
    to: targetPos,
    points: route.points,
    distanceM: r1(route.distanceM),
    routeEtaMinutes: r2(route.etaMinutes),
    etaMinutes: r2(loadMin + oneWayMin),
    etaLabel: Math.round(loadMin + oneWayMin) + " мин",
    roundTripMinutes: r2(loadMin + 2 * oneWayMin + unloadMin),
    loadMin, unloadMin,
    fuelLiters: r2(fuelOneWay * 2),
    fuelOneWayLiters: r2(fuelOneWay),
    soilFactor: route.soilFactor,
    soilClass: route.soilClass,
    groundState: route.groundState,
    threat,
    risk,
    mode: route.mode,
  };
}

function takeFromDepot(depot, want) {
  const loaded = normalizeStocks({});
  const s = depot.stocks;
  for (const [w, n] of Object.entries(want.ammo)) {
    const give = Math.max(0, Math.min(Math.floor(n), Math.floor(s.ammo[w] ?? 0)));
    if (give > 0) { s.ammo[w] -= give; loaded.ammo[w] = give; }
  }
  loaded.fuelLiters = Math.max(0, Math.min(want.fuelLiters, s.fuelLiters));
  s.fuelLiters = r2(s.fuelLiters - loaded.fuelLiters);
  loaded.ifak = Math.max(0, Math.min(want.ifak, s.ifak));
  s.ifak -= loaded.ifak;
  loaded.cls = Math.max(0, Math.min(want.cls, s.cls));
  s.cls -= loaded.cls;
  return loaded;
}

/** Поставить рейс в исполнение: груз списывается со склада (сколько есть) и грузится на перевозчик. */
export function dispatchSupplyRun(state, depot, targetUnit, cargo = {}, env = {}) {
  const d = findById(state.depots, depot);
  if (!d) return { ok: false, reason: "depot_not_found" };
  let carrier = env.carrier ? findById(state.carriers, env.carrier) : state.carriers.find((c) => c.status === "idle" && c.side === d.side && (!c.depotId || c.depotId === d.id));
  if (!carrier) {
    const created = addSupplyCarrier(state, { type: env.carrierType ?? "ural_4320", side: d.side, depotId: d.id });
    carrier = state.carriers.find((c) => c.id === created.id);
  }
  if (carrier.status !== "idle") return { ok: false, reason: "carrier_busy" };
  const plan = planSupplyRun(d, targetUnit, cargo, { ...env, carrier }, null);
  if (!plan.ok) return plan;
  const loaded = takeFromDepot(d, plan.cargo);
  carrier.cargo = loaded;
  carrier.status = "loading_at_depot";
  carrier.position = clone(d.position);
  const run = {
    id: "run_" + (++state.seq),
    depotId: d.id,
    carrierId: carrier.id,
    targetUnitId: targetUnit.id ?? null,
    targetPosition: plan.to,
    side: d.side,
    state: "loading_at_depot",
    phaseMinLeft: plan.loadMin,
    cargo: loaded,
    cargoMassKg: cargoMassKg(loaded),
    delivered: null,
    outbound: { points: plan.points, distanceM: plan.distanceM, etaMinutes: r2(plan.etaMinutes - plan.loadMin), progressM: 0, fuelLiters: plan.fuelOneWayLiters },
    plan: { distanceM: plan.distanceM, etaMinutes: plan.etaMinutes, roundTripMinutes: plan.roundTripMinutes, fuelLiters: plan.fuelLiters, soilFactor: plan.soilFactor, threat: plan.threat, risk: plan.risk, unloadMin: plan.unloadMin },
    delayMin: 0,
    suppressed: false,
    lost: false,
    interdictionChecked: false,
    options: clone(env.resupplyOptions ?? {}),
    targetSnapshot: null,
  };
  carrier.runId = run.id;
  state.runs.push(run);
  log(state, d.side, "снабжение", "Со склада «" + d.name + "» (" + d.position.mgrs + ") отправлен рейс " + run.id + " (" + carrier.name + ") к " + (targetUnit.name ?? targetUnit.id ?? "подразделению") + " в " + plan.to.mgrs + ": " + describeCargo(loaded) + ", " + r1(plan.distanceM) + " м, ETA " + plan.etaLabel + ", угроза огня " + r2(plan.threat.mean) + ".", { runId: run.id, cargo: loaded });
  return { ok: true, run: clone(run), plan };
}

function describeCargo(c) {
  const parts = [];
  const ammo = Object.entries(c.ammo || {}).filter(([, n]) => n > 0).map(([w, n]) => w + " × " + n);
  if (ammo.length) parts.push("БК: " + ammo.join(", "));
  if (c.fuelLiters > 0) parts.push("топливо " + r1(c.fuelLiters) + " л");
  if (c.ifak > 0) parts.push("IFAK " + c.ifak);
  if (c.cls > 0) parts.push("сумки CLS " + c.cls);
  return parts.length ? parts.join("; ") : "без груза";
}

// ------------------------------------------------------------------ выдача

function isKia(s) {
  if (!s) return true;
  if (s.alive === false) return true;
  const st = String(s.status ?? "").toLowerCase();
  if (st === "kia" || st === "dead") return true;
  if (String(s.tcccStatus ?? "").toLowerCase() === "kia") return true;
  const m = s.statuses || {};
  return m.casualtyStatus === "dead" || m.consciousness === "dead" || String(m.casualtyStatus ?? "").toLowerCase() === "kia";
}

function primaryWeaponId(s) {
  return s?.primaryWeaponId ?? s?.weaponId ?? s?.loadout?.primaryWeaponId ?? s?.equipment?.primaryWeapon?.weaponId ?? s?.physics?.weaponId ?? null;
}

function readSoldierAmmo(s, weaponId) {
  if (typeof s.ammo === "number" && weaponId === primaryWeaponId(s)) return s.ammo;
  if (s.ammo && typeof s.ammo === "object" && typeof s.ammo[weaponId] === "number") return s.ammo[weaponId];
  if (s.combat?.ammo && typeof s.combat.ammo[weaponId] === "number") return s.combat.ammo[weaponId];
  return null;
}

function writeSoldierAmmo(s, weaponId, value) {
  if (typeof s.ammo === "number" && weaponId === primaryWeaponId(s)) { s.ammo = value; return; }
  if (s.ammo && typeof s.ammo === "object" && typeof s.ammo[weaponId] === "number") { s.ammo[weaponId] = value; return; }
  if (!s.combat || typeof s.combat !== "object") s.combat = {};
  if (!s.combat.ammo || typeof s.combat.ammo !== "object") s.combat.ammo = {};
  s.combat.ammo[weaponId] = value;
}

function refillIfak(s) {
  const eq = s.equipment;
  if (!eq) return 0;
  const full = createIfak();
  if (!eq.ifak) { eq.ifak = full; recomputeSoldierMass(s); return 1; }
  let missing = 0;
  for (const it of full.items) {
    const cur = eq.ifak.items.find((x) => x.itemId === it.itemId);
    if (!cur) { eq.ifak.items.push({ ...it }); missing += it.remaining; }
    else if (cur.remaining < it.count) { missing += it.count - cur.remaining; cur.remaining = it.count; }
  }
  if (missing > 0) recomputeSoldierMass(s);
  return missing > 0 ? 1 : 0;
}

function clsNeedsRefill(s) {
  const bag = s.equipment?.clsBag;
  if (!bag) return false;
  const full = createClsBag();
  if (typeof bag.chargesRemaining === "number" && bag.chargesRemaining < full.chargesRemaining) return true;
  return full.items.some((it) => {
    const cur = bag.items?.find((x) => x.itemId === it.itemId);
    return !cur || cur.remaining < it.count;
  });
}

export function vehicleFuelCapacity(unit) {
  if (typeof unit.fuelCapacityLiters === "number") return unit.fuelCapacityLiters;
  if (typeof unit.fuelTankL === "number") return unit.fuelTankL;
  if (typeof unit.vehicle?.fuelTankL === "number") return unit.vehicle.fuelTankL;
  const pid = unit.profileId ?? unit.vehicle?.profileId ?? unit.vehicleType ?? unit.type;
  const alias = { bmp: "bmp2", "bmp-2": "bmp2", btr: "btr80", "btr-80": "btr_80", btr_80: "btr80", tank: "t72b", t72: "t72b", ural: "ural_4320", truck: "ural_4320" };
  const key = alias[pid] ?? pid;
  if (FUEL_TANK_LITERS[key]) return FUEL_TANK_LITERS[key];
  if (key && PROFILES.profiles[key]?.kind === "vehicle") return 300;
  return null;
}

function fuelFieldOf(unit) {
  if (typeof unit.fuelLiters === "number") return { obj: unit, key: "fuelLiters" };
  if (typeof unit.fuel === "number") return { obj: unit, key: "fuel" };
  if (typeof unit.vehicle?.fuelLiters === "number") return { obj: unit.vehicle, key: "fuelLiters" };
  return null;
}

/**
 * Выдать груз подразделению.
 * delivery: { ammo: { weaponId: rounds } | { rounds }, fuelLiters, ifak, cls }
 * Личный БК пополняется каждому живому бойцу до штатного боекомплекта (KIA пропускаются),
 * IFAK — каждому живому бойцу с неполной аптечкой, CLS — медикам, топливо — до ёмкости бака.
 * options.mutate === false — работать на копии.
 */
export function executeResupply(targetUnit, delivery = {}, options = {}) {
  const unit = options.mutate === false ? clone(targetUnit) : targetUnit;
  const pool = normalizeStocks(delivery.cargo ?? delivery);
  const genericRounds = Number((delivery.cargo ?? delivery).rounds ?? 0) || 0;
  const report = { ammoBySoldier: {}, ammoIssued: {}, fuelLiters: 0, ifakIssued: 0, clsIssued: 0, skippedKia: [], soldiersServed: 0 };
  const soldiers = Array.isArray(unit.soldiers) ? unit.soldiers : [];
  const served = new Set();

  // 1) личный БК
  for (const s of soldiers) {
    if (isKia(s)) { report.skippedKia.push(s?.id ?? null); continue; }
    const wid = primaryWeaponId(s);
    if (!wid) continue;
    const cap = options.combatLoad?.[wid] ?? combatLoadFor(wid);
    if (!(cap > 0)) continue;
    const cur = readSoldierAmmo(s, wid) ?? soldierAmmoFor(s, wid);
    let need = Math.max(0, cap - cur);
    if (need <= 0) continue;
    let avail = 0;
    let key = null;
    if (typeof pool.ammo[wid] === "number") { avail = pool.ammo[wid]; key = wid; }
    else if (genericRounds > 0) { avail = genericRounds; key = "*"; }
    const give = Math.floor(Math.min(need, avail));
    if (give <= 0) continue;
    writeSoldierAmmo(s, wid, cur + give);
    if (key === "*") pool.ammo.__generic = undefined;
    if (key === wid) pool.ammo[wid] -= give;
    report.ammoBySoldier[s.id] = (report.ammoBySoldier[s.id] || 0) + give;
    report.ammoIssued[wid] = (report.ammoIssued[wid] || 0) + give;
    served.add(s.id);
  }
  // generic rounds support
  if (genericRounds > 0) {
    let left = genericRounds - Object.values(report.ammoIssued).reduce((a, b) => a + b, 0);
    for (const s of soldiers) {
      if (left <= 0) break;
      if (isKia(s)) continue;
      const wid = primaryWeaponId(s);
      if (!wid || typeof pool.ammo[wid] === "number") continue;
      const cap = combatLoadFor(wid);
      const cur = readSoldierAmmo(s, wid) ?? 0;
      const give = Math.floor(Math.min(Math.max(0, cap - cur), left));
      if (give <= 0) continue;
      writeSoldierAmmo(s, wid, cur + give);
      left -= give;
      report.ammoBySoldier[s.id] = (report.ammoBySoldier[s.id] || 0) + give;
      report.ammoIssued[wid] = (report.ammoIssued[wid] || 0) + give;
      served.add(s.id);
    }
    pool.roundsLeft = left;
  }

  // 2) бортовой БК техники
  if (unit.combat?.ammoByWeapon && typeof unit.combat.ammoByWeapon === "object") {
    for (const [wid, have] of Object.entries(pool.ammo)) {
      if (typeof unit.combat.ammoByWeapon[wid] !== "number" || !(have > 0)) continue;
      const cap = options.vehicleAmmoCapacity?.[wid] ?? combatLoadFor(wid);
      const give = Math.floor(Math.min(have, Math.max(0, cap - unit.combat.ammoByWeapon[wid])));
      if (give > 0) {
        unit.combat.ammoByWeapon[wid] += give;
        pool.ammo[wid] -= give;
        report.ammoIssued[wid] = (report.ammoIssued[wid] || 0) + give;
      }
    }
  }

  // 3) IFAK / CLS
  for (const s of soldiers) {
    if (isKia(s)) continue;
    if (pool.ifak > 0 && s.equipment && refillIfak(s)) { pool.ifak -= 1; report.ifakIssued += 1; served.add(s.id); }
    if (pool.cls > 0 && s.equipment?.clsBag && clsNeedsRefill(s)) { resupplyClsBag(s); pool.cls -= 1; report.clsIssued += 1; served.add(s.id); }
  }

  // 4) топливо техники
  if (pool.fuelLiters > 0) {
    const cap = vehicleFuelCapacity(unit);
    if (cap !== null) {
      const f = fuelFieldOf(unit);
      let cur;
      if (f) cur = f.obj[f.key];
      else if (typeof unit.fuelPct === "number") cur = (unit.fuelPct / 100) * cap;
      else cur = 0;
      const give = Math.max(0, Math.min(pool.fuelLiters, cap - cur));
      if (give > 0) {
        const next = r2(cur + give);
        if (f) f.obj[f.key] = next;
        else unit.fuelLiters = next;
        if (typeof unit.fuelPct === "number") unit.fuelPct = r1((next / cap) * 100);
        pool.fuelLiters = r2(pool.fuelLiters - give);
        report.fuelLiters = r2(give);
      }
      report.fuelCapacityLiters = cap;
    }
  }
  report.soldiersServed = served.size;
  const leftover = normalizeStocks(pool);
  const logEntries = [];
  const where = (() => { try { return worldPos(unit.position ?? unit).mgrs; } catch { return "—"; } })();
  logEntries.push({
    side: sideOf(unit.side), category: "снабжение",
    text: "Подразделение " + (unit.name ?? unit.id ?? "") + " в " + where + " получило: " + describeCargo({ ammo: report.ammoIssued, fuelLiters: report.fuelLiters, ifak: report.ifakIssued, cls: report.clsIssued }) + (report.skippedKia.length ? "; погибшие бойцы не пополнялись: " + report.skippedKia.length : "") + ".",
    details: clone(report),
  });
  return { ok: true, unit, report, leftover, logEntries };
}

// ------------------------------------------------------------------ движение рейсов

function polylineLength(pts) {
  let L = 0;
  for (let i = 1; i < pts.length; i++) L += distanceMeters(worldPos(pts[i]).utm, worldPos(pts[i - 1]).utm);
  return L;
}

function pointAlong(pts, distM) {
  if (!pts.length) return null;
  let left = distM;
  for (let i = 1; i < pts.length; i++) {
    const a = worldPos(pts[i - 1]); const b = worldPos(pts[i]);
    const seg = distanceMeters(a.utm, b.utm);
    if (left <= seg || i === pts.length - 1) {
      const f = seg > 0 ? clamp(left / seg, 0, 1) : 1;
      return lerpWorld(a, b, f);
    }
    left -= seg;
  }
  return worldPos(pts[pts.length - 1]);
}

function reversed(pts) { return [...pts].reverse(); }

/**
 * Продвинуть рейсы снабжения на dtMinutes.
 * env: { units: [...], threatZones, enemyUnits, ... } — units нужны для выдачи груза по прибытии.
 */
export function stepSupplyRuns(state, dtMinutes, env = {}) {
  if (!(dtMinutes >= 0)) throw new RangeError("dtMinutes must be >= 0");
  const rng = rngOf(state);
  const events = [];
  const steps = Math.max(1, Math.ceil(dtMinutes));
  const h = dtMinutes / steps;
  for (let i = 0; i < steps; i++) {
    state.timeMin += h;
    for (const run of state.runs) stepRun(state, run, h, env, rng, events);
  }
  state.rng = rng.getState();
  return { state, events, timeMin: r2(state.timeMin) };
}

function stepRun(state, run, h, env, rng, events) {
  if (["completed", "failed"].includes(run.state)) return;
  const carrier = state.carriers.find((c) => c.id === run.carrierId);
  const depot = state.depots.find((d) => d.id === run.depotId);
  let t = h;
  let guard = 0;
  while (t > 1e-9 && guard++ < 16 && !["completed", "failed"].includes(run.state)) {
    if (run.state === "loading_at_depot" || run.state === "unloading_at_target") {
      const use = Math.min(t, run.phaseMinLeft);
      run.phaseMinLeft -= use;
      t -= use;
      if (run.phaseMinLeft <= 1e-9) {
        if (run.state === "loading_at_depot") {
          run.state = "en_route_to_target";
          if (carrier) carrier.status = run.state;
        } else {
          // выдача
          const units = env.units ?? [];
          const target = units.find((u) => u && String(u.id) === String(run.targetUnitId));
          if (target) {
            const res = executeResupply(target, run.cargo, run.options || {});
            run.delivered = res.report;
            // невыданное возвращается на склад вместе с перевозчиком
            run.cargo = res.leftover;
            for (const e of res.logEntries) log(state, run.side, e.category, "Рейс " + run.id + ": " + e.text, { runId: run.id, ...e.details });
          } else {
            run.delivered = null;
            log(state, run.side, "снабжение", "Рейс " + run.id + ": получатель " + run.targetUnitId + " не найден в " + run.targetPosition.mgrs + ", груз возвращается на склад.", { runId: run.id });
          }
          run.state = "returning_to_depot";
          run.returnProgressM = 0;
          if (carrier) carrier.status = run.state;
          events.push({ type: "delivered", runId: run.id });
        }
      }
      continue;
    }
    if (run.state === "en_route_to_target" || run.state === "returning_to_depot") {
      const leg = run.outbound;
      const total = leg.distanceM;
      const speedMpm = leg.etaMinutes > 0 ? total / leg.etaMinutes : total;
      const key = run.state === "en_route_to_target" ? "progressM" : "returnProgressM";
      if (typeof run[key] !== "number") run[key] = 0;
      // угроза огня: однократная проверка перехвата на середине пути туда
      if (run.state === "en_route_to_target" && !run.interdictionChecked && run[key] >= total * 0.5) {
        run.interdictionChecked = true;
        const risk = run.plan.risk;
        if (risk > 0 && rng.chance(risk * 0.25)) {
          run.lost = true;
          run.state = "failed";
          if (carrier) { carrier.status = "lost"; carrier.cargo = normalizeStocks({}); }
          log(state, run.side, "снабжение", "Рейс " + run.id + " (" + (carrier?.name ?? "перевозчик") + ") уничтожен огнём противника в " + (carrier?.position?.mgrs ?? "—") + ", груз потерян.", { runId: run.id });
          events.push({ type: "run_lost", runId: run.id });
          return;
        }
        if (risk > 0 && rng.chance(risk)) {
          const delay = r1(5 + 15 * risk);
          run.delayMin += delay;
          run.suppressed = true;
          run.phaseHoldMin = delay;
          log(state, run.side, "снабжение", "Рейс " + run.id + " попал под огонь противника в " + (carrier?.position?.mgrs ?? "—") + " и задержан на " + delay + " мин.", { runId: run.id, delay });
        }
      }
      if (run.phaseHoldMin > 0) {
        const use = Math.min(t, run.phaseHoldMin);
        run.phaseHoldMin -= use;
        t -= use;
        continue;
      }
      const remainM = total - run[key];
      const needMin = speedMpm > 0 ? remainM / speedMpm : 0;
      const use = Math.min(t, needMin);
      run[key] += speedMpm * use;
      t -= use;
      if (carrier) {
        const pts = run.state === "en_route_to_target" ? leg.points : reversed(leg.points);
        carrier.position = pointAlong(pts, run[key]) ?? carrier.position;
        carrier.stats.distanceM = r1(carrier.stats.distanceM + speedMpm * use);
      }
      if (total - run[key] <= 1e-6 || needMin <= 1e-9) {
        if (carrier && carrier.fuelTankL > 0) {
          carrier.fuelLiters = r2(Math.max(0, carrier.fuelLiters - leg.fuelLiters));
          carrier.stats.fuelUsedLiters = r2(carrier.stats.fuelUsedLiters + leg.fuelLiters);
        }
        if (run.state === "en_route_to_target") {
          run.state = "unloading_at_target";
          run.phaseMinLeft = run.plan.unloadMin;
          if (carrier) carrier.status = run.state;
        } else {
          run.state = "completed";
          if (depot) {
            // вернуть невыданный остаток
            const c = run.cargo || normalizeStocks({});
            for (const [w, n] of Object.entries(c.ammo)) depot.stocks.ammo[w] = (depot.stocks.ammo[w] ?? 0) + n;
            depot.stocks.fuelLiters = r2(depot.stocks.fuelLiters + c.fuelLiters);
            depot.stocks.ifak += c.ifak;
            depot.stocks.cls += c.cls;
          }
          if (carrier) {
            carrier.status = "idle";
            carrier.runId = null;
            carrier.cargo = normalizeStocks({});
            if (depot) carrier.position = clone(depot.position);
            carrier.stats.deliveredRuns += 1;
          }
          log(state, run.side, "снабжение", "Рейс " + run.id + " завершён: перевозчик вернулся на склад " + (depot?.position?.mgrs ?? "—") + ".", { runId: run.id });
          events.push({ type: "run_completed", runId: run.id });
        }
      }
      continue;
    }
    break;
  }
}

// ------------------------------------------------------------------ экономика подготовки

/**
 * Прозрачный бюджет подготовки: время (мин) и очки ресурсов по направлениям
 * (supply, engineering, istar, fireSupport). Никаких скрытых бонусов: обе стороны
 * получают одинаковые правила, все изменения фиксируются в журнале.
 */
export const PREP_RESOURCE_KEYS = Object.freeze(["supply", "engineering", "istar", "fireSupport"]);

export const DEFAULT_PREP_ACTIONS = Object.freeze({
  recon_patrol: Object.freeze({ labelRu: "Разведка маршрута / наблюдение", timeMin: 30, cost: Object.freeze({ istar: 5 }) }),
  uav_sortie_prep: Object.freeze({ labelRu: "Подготовка вылета БпЛА", timeMin: 15, cost: Object.freeze({ istar: 3 }) }),
  dig_trench: Object.freeze({ labelRu: "Оборудование окопа", timeMin: 60, cost: Object.freeze({ engineering: 8 }) }),
  lay_mines: Object.freeze({ labelRu: "Установка минного поля", timeMin: 45, cost: Object.freeze({ engineering: 10 }) }),
  ammo_resupply_prep: Object.freeze({ labelRu: "Подвоз боеприпасов", timeMin: 20, cost: Object.freeze({ supply: 10 }) }),
  fuel_resupply_prep: Object.freeze({ labelRu: "Подвоз топлива", timeMin: 20, cost: Object.freeze({ supply: 6 }) }),
  fire_plan: Object.freeze({ labelRu: "Планирование огневой поддержки", timeMin: 15, cost: Object.freeze({ fireSupport: 4 }) }),
  register_targets: Object.freeze({ labelRu: "Пристрелка рубежей", timeMin: 25, cost: Object.freeze({ fireSupport: 6 }) }),
});

export function createEconomyState(config = {}) {
  const sides = config.sides ?? ["zsu", "rf"];
  const econ = {
    schema: "frago-mgrs-prep-economy-v1",
    contractVersion: LOGISTICS_CONTRACT_VERSION,
    actions: clone(config.actions ?? DEFAULT_PREP_ACTIONS),
    sides: {},
    ledger: [],
    seq: 0,
    allocations: [],
  };
  for (const s of sides) {
    const key = sideOf(s);
    const c = config.budgets?.[key] ?? config.budgets?.[s] ?? config.defaultBudget ?? {};
    const resources = {};
    for (const k of PREP_RESOURCE_KEYS) resources[k] = Number(c.resources?.[k] ?? config.defaultResources?.[k] ?? 50);
    econ.sides[key] = { timeBudgetMin: Number(c.timeBudgetMin ?? config.defaultTimeBudgetMin ?? 480), resources };
    econ.ledger.push({ seq: ++econ.seq, side: key, type: "initial", category: "budget", timeMin: econ.sides[key].timeBudgetMin, resources: { ...resources }, balanceAfter: snapshotBalance(econ.sides[key]), label: "Начальный бюджет подготовки" });
  }
  return econ;
}

function snapshotBalance(s) {
  return { timeBudgetMin: r2(s.timeBudgetMin), resources: Object.fromEntries(Object.entries(s.resources).map(([k, v]) => [k, r2(v)])) };
}

function normalizeCost(cost = {}) {
  const out = { timeMin: Math.max(0, Number(cost.timeMin ?? 0) || 0), resources: {} };
  for (const k of PREP_RESOURCE_KEYS) out.resources[k] = Math.max(0, Number(cost.resources?.[k] ?? cost[k] ?? 0) || 0);
  return out;
}

export function canAfford(econ, side, cost = {}) {
  const s = econ.sides[sideOf(side)];
  if (!s) return { ok: false, reason: "unknown_side" };
  const c = normalizeCost(cost);
  const missing = {};
  if (s.timeBudgetMin + 1e-9 < c.timeMin) missing.timeMin = r2(c.timeMin - s.timeBudgetMin);
  for (const k of PREP_RESOURCE_KEYS) if (s.resources[k] + 1e-9 < c.resources[k]) missing[k] = r2(c.resources[k] - s.resources[k]);
  return { ok: Object.keys(missing).length === 0, missing, balance: snapshotBalance(s) };
}

/** Списать бюджет. При нехватке — отказ без изменений. */
export function spendBudget(econ, side, cost = {}, meta = {}) {
  const key = sideOf(side);
  const chk = canAfford(econ, key, cost);
  if (!chk.ok) return { ok: false, reason: chk.reason ?? "insufficient_budget", missing: chk.missing, balance: chk.balance };
  const s = econ.sides[key];
  const c = normalizeCost(cost);
  s.timeBudgetMin = r2(s.timeBudgetMin - c.timeMin);
  for (const k of PREP_RESOURCE_KEYS) s.resources[k] = r2(s.resources[k] - c.resources[k]);
  const entry = { seq: ++econ.seq, side: key, type: "expense", category: meta.category ?? "prep", timeMin: c.timeMin, resources: { ...c.resources }, balanceAfter: snapshotBalance(s), label: meta.label ?? "Расход бюджета подготовки", turn: meta.turn ?? null };
  econ.ledger.push(entry);
  return { ok: true, spent: c, balance: snapshotBalance(s), entry: clone(entry) };
}

/** Начислить бюджет (пополнение/доход) с записью в журнал. */
export function creditBudget(econ, side, amount = {}, meta = {}) {
  const key = sideOf(side);
  const s = econ.sides[key];
  if (!s) return { ok: false, reason: "unknown_side" };
  const c = normalizeCost(amount);
  s.timeBudgetMin = r2(s.timeBudgetMin + c.timeMin);
  for (const k of PREP_RESOURCE_KEYS) s.resources[k] = r2(s.resources[k] + c.resources[k]);
  const entry = { seq: ++econ.seq, side: key, type: "income", category: meta.category ?? "credit", timeMin: c.timeMin, resources: { ...c.resources }, balanceAfter: snapshotBalance(s), label: meta.label ?? "Пополнение бюджета подготовки", turn: meta.turn ?? null };
  econ.ledger.push(entry);
  return { ok: true, credited: c, balance: snapshotBalance(s) };
}

/** Назначить действие подготовки из каталога (стоимость одинакова для обеих сторон). */
export function allocatePrepAction(econ, side, actionId, opts = {}) {
  const a = econ.actions[actionId];
  if (!a) return { ok: false, reason: "unknown_action" };
  const count = Math.max(1, Math.floor(opts.count ?? 1));
  const cost = { timeMin: a.timeMin * count, resources: Object.fromEntries(Object.entries(a.cost || {}).map(([k, v]) => [k, v * count])) };
  const r = spendBudget(econ, side, cost, { category: "action", label: a.labelRu + (count > 1 ? " × " + count : ""), turn: opts.turn ?? null });
  if (!r.ok) return r;
  const alloc = { id: "alloc_" + econ.seq, side: sideOf(side), actionId, count, cost: r.spent, unitId: opts.unitId ?? null, position: opts.position ? worldPos(opts.position) : null };
  econ.allocations.push(alloc);
  return { ok: true, allocation: clone(alloc), balance: r.balance };
}

export function getLedger(econ, side = null) {
  const k = side ? sideOf(side) : null;
  return clone(k ? econ.ledger.filter((e) => e.side === k) : econ.ledger);
}

/** Сверка журнала: баланс = начальный + доходы − расходы по времени и каждому ресурсу. */
export function verifyLedger(econ) {
  const bal = {};
  for (const e of econ.ledger) {
    const b = bal[e.side] ?? (bal[e.side] = { timeBudgetMin: 0, resources: Object.fromEntries(PREP_RESOURCE_KEYS.map((k) => [k, 0])) });
    const sign = e.type === "expense" ? -1 : 1;
    b.timeBudgetMin = r2(b.timeBudgetMin + sign * e.timeMin);
    for (const k of PREP_RESOURCE_KEYS) b.resources[k] = r2(b.resources[k] + sign * (e.resources?.[k] ?? 0));
    if (Math.abs(b.timeBudgetMin - e.balanceAfter.timeBudgetMin) > 0.011) return { ok: false, at: e.seq };
    for (const k of PREP_RESOURCE_KEYS) if (Math.abs(b.resources[k] - e.balanceAfter.resources[k]) > 0.011) return { ok: false, at: e.seq, key: k };
  }
  for (const [side, s] of Object.entries(econ.sides)) {
    const b = bal[side];
    if (!b) continue;
    if (Math.abs(b.timeBudgetMin - s.timeBudgetMin) > 0.011) return { ok: false, side };
    for (const k of PREP_RESOURCE_KEYS) if (Math.abs(b.resources[k] - s.resources[k]) > 0.011) return { ok: false, side, key: k };
  }
  return { ok: true };
}

// ==================================================================
// Блок 6, Часть 2 — Глубокая логистика, пополнение, Readying/Surge БпЛА,
// двухуровневый ремонт техники и автономность пехоты.
// 100% детерминизм через src/rng.js, без DOM, JSON-сериализуемое состояние.
// ==================================================================

function metricDistanceM(a, b) {
  const pa = a && typeof a === "object" && a.position ? a.position : a;
  const pb = b && typeof b === "object" && b.position ? b.position : b;
  if (!pa || !pb) return Infinity;
  if (typeof pa.x === "number" && typeof pa.y === "number" && typeof pb.x === "number" && typeof pb.y === "number") {
    return Math.hypot(pa.x - pb.x, pa.y - pb.y);
  }
  if (typeof pa.eastingM === "number" && typeof pa.northingM === "number" && typeof pb.eastingM === "number" && typeof pb.northingM === "number") {
    return Math.hypot(pa.eastingM - pb.eastingM, pa.northingM - pb.northingM);
  }
  if (pa.utm && pb.utm && typeof pa.utm.eastingM === "number" && typeof pb.utm.eastingM === "number") {
    return Math.hypot(pa.utm.eastingM - pb.utm.eastingM, pa.utm.northingM - pb.utm.northingM);
  }
  return distanceMeters(worldPos(pa), worldPos(pb));
}

function normalizePosInput(pos) {
  if (!pos) return { x: 0, y: 0 };
  if (typeof pos.x === "number" && typeof pos.y === "number") return { x: r2(pos.x), y: r2(pos.y) };
  return worldPos(pos);
}

// ------------------------------------------------------------------ 1. Двухуровневый боекомплект (ready vs magazine)

export function createTwoTierAmmo(spec = {}) {
  const readyMax = Math.max(0, Math.floor(spec.readyMax ?? spec.ready ?? 30));
  const ready = clamp(Math.floor(spec.ready ?? readyMax), 0, readyMax);
  const magazineMax = Math.max(0, Math.floor(spec.magazineMax ?? spec.magazine ?? 120));
  const magazine = clamp(Math.floor(spec.magazine ?? magazineMax), 0, magazineMax);
  const reloadDurationTurns = Math.max(1, Math.floor(spec.reloadDurationTurns ?? spec.reloadTurns ?? 1));
  const reloadDurationMin = Math.max(1, r1(spec.reloadDurationMin ?? spec.reloadMinutes ?? reloadDurationTurns * 5));
  return {
    schema: "frago-two-tier-ammo-v1",
    weaponId: String(spec.weaponId ?? "generic"),
    labelRu: String(spec.labelRu ?? "Боекомплект"),
    ready,
    readyMax,
    magazine,
    magazineMax,
    fired: 0,
    initialTotal: ready + magazine,
    reloadDurationTurns,
    reloadDurationMin,
    reloadingFromMagazine: false,
    reloadRemainingTurns: 0,
    reloadRemainingMin: 0,
    pendingTransferRounds: 0,
    emergencyFireMult: clamp(Number(spec.emergencyFireMult ?? 0), 0, 0.25),
    logEntries: [],
  };
}

export function canConductIntensiveFire(ammoState) {
  if (!ammoState || typeof ammoState !== "object") {
    return { allowed: false, canIntensiveFire: false, fireRateMultiplier: 0, reasonRu: "Состояние боекомплекта не задано" };
  }
  if (ammoState.reloadingFromMagazine) {
    return {
      allowed: false,
      canIntensiveFire: false,
      fireRateMultiplier: ammoState.emergencyFireMult ?? 0,
      reasonRu: "Идёт перегрузка БК из возимого запаса в боеукладку первой очереди — интенсивный огонь заблокирован",
    };
  }
  if ((ammoState.ready ?? 0) <= 0) {
    return {
      allowed: false,
      canIntensiveFire: false,
      fireRateMultiplier: 0,
      reasonRu: "Боеукладка первой очереди пуста — требуется перезарядка из возимого запаса",
    };
  }
  return {
    allowed: true,
    canIntensiveFire: true,
    fireRateMultiplier: 1,
    reasonRu: "Готов к ведению интенсивного огня",
  };
}

export function consumeReadyAmmo(ammoState, rounds, opts = {}) {
  const wanted = Math.max(0, Math.floor(rounds ?? 0));
  if (ammoState.reloadingFromMagazine) {
    if (opts.emergency && (ammoState.emergencyFireMult ?? 0) > 0 && ammoState.ready > 0) {
      const cap = Math.max(1, Math.floor(wanted * ammoState.emergencyFireMult));
      const actual = Math.min(cap, ammoState.ready);
      ammoState.ready -= actual;
      ammoState.fired += actual;
      const reasonRu = `Ограниченный аварийный огонь во время перегрузки БК: израсходовано ${actual} ед.`;
      ammoState.logEntries.push(reasonRu);
      return {
        ok: true,
        fired: actual,
        intensiveBlocked: true,
        remainingReady: ammoState.ready,
        remainingMagazine: ammoState.magazine,
        needsReload: ammoState.ready < ammoState.readyMax && ammoState.magazine > 0,
        reasonRu,
      };
    }
    const reasonRu = "Интенсивный огонь невозможен: идёт перегрузка БК из возимого запаса";
    return {
      ok: false,
      fired: 0,
      intensiveBlocked: true,
      remainingReady: ammoState.ready,
      remainingMagazine: ammoState.magazine,
      needsReload: false,
      reasonRu,
    };
  }
  if (ammoState.ready <= 0) {
    return {
      ok: false,
      fired: 0,
      intensiveBlocked: false,
      remainingReady: 0,
      remainingMagazine: ammoState.magazine,
      needsReload: ammoState.magazine > 0,
      reasonRu: "Боеукладка первой очереди пуста",
    };
  }
  const actual = Math.min(wanted, ammoState.ready);
  ammoState.ready -= actual;
  ammoState.fired += actual;
  return {
    ok: true,
    fired: actual,
    intensiveBlocked: false,
    remainingReady: ammoState.ready,
    remainingMagazine: ammoState.magazine,
    needsReload: ammoState.ready < ammoState.readyMax && ammoState.magazine > 0,
    reasonRu: `Израсходовано из боеукладки первой очереди: ${actual} ед. (осталось ${ammoState.ready}/${ammoState.readyMax})`,
  };
}

export function startReloadFromMagazine(ammoState, opts = {}) {
  if (ammoState.reloadingFromMagazine) {
    return { ok: false, reloadingFromMagazine: true, reasonRu: "Перегрузка БК из возимого запаса уже выполняется" };
  }
  const space = Math.max(0, ammoState.readyMax - ammoState.ready);
  if (space <= 0) {
    return { ok: false, reloadingFromMagazine: false, reasonRu: "Боеукладка первой очереди уже полностью заполнена" };
  }
  if (ammoState.magazine <= 0) {
    return { ok: false, reloadingFromMagazine: false, reasonRu: "Возимый запас БК (magazine) исчерпан" };
  }
  const requested = opts.rounds != null ? Math.max(0, Math.floor(opts.rounds)) : space;
  const transfer = Math.min(requested, space, ammoState.magazine);
  if (transfer <= 0) {
    return { ok: false, reloadingFromMagazine: false, reasonRu: "Нет доступных боеприпасов для перегрузки" };
  }
  ammoState.reloadingFromMagazine = true;
  ammoState.pendingTransferRounds = transfer;
  ammoState.reloadRemainingTurns = Math.max(1, Math.floor(opts.turns ?? ammoState.reloadDurationTurns));
  ammoState.reloadRemainingMin = Math.max(1, r1(opts.minutes ?? ammoState.reloadDurationMin));
  const reasonRu = `Начата перегрузка БК (${transfer} ед.) из возимого запаса в боеукладку первой очереди (${ammoState.reloadRemainingTurns} ход.)`;
  ammoState.logEntries.push(reasonRu);
  return {
    ok: true,
    reloadingFromMagazine: true,
    pendingTransferRounds: transfer,
    reloadRemainingTurns: ammoState.reloadRemainingTurns,
    reloadRemainingMin: ammoState.reloadRemainingMin,
    reasonRu,
  };
}

export function stepAmmoReload(ammoState, step = {}) {
  if (!ammoState.reloadingFromMagazine) {
    return {
      completed: false,
      reloadingFromMagazine: false,
      transferred: 0,
      ready: ammoState.ready,
      magazine: ammoState.magazine,
      reasonRu: "Перегрузка БК не активна",
    };
  }
  const byMinutes = typeof step === "object" && step !== null && typeof step.minutes === "number";
  if (byMinutes) {
    ammoState.reloadRemainingMin = Math.max(0, r1(ammoState.reloadRemainingMin - Math.max(0, step.minutes)));
    if (ammoState.reloadRemainingMin <= 0) ammoState.reloadRemainingTurns = 0;
  } else {
    const dtTurns = typeof step === "number" ? Math.max(0, step) : Math.max(0, step.turns ?? 1);
    ammoState.reloadRemainingTurns = Math.max(0, ammoState.reloadRemainingTurns - dtTurns);
    if (ammoState.reloadRemainingTurns <= 0) ammoState.reloadRemainingMin = 0;
  }

  if (ammoState.reloadRemainingTurns <= 0 || ammoState.reloadRemainingMin <= 0) {
    const transferred = Math.min(ammoState.pendingTransferRounds, ammoState.magazine, ammoState.readyMax - ammoState.ready);
    ammoState.magazine -= transferred;
    ammoState.ready += transferred;
    ammoState.reloadingFromMagazine = false;
    ammoState.pendingTransferRounds = 0;
    ammoState.reloadRemainingTurns = 0;
    ammoState.reloadRemainingMin = 0;
    const reasonRu = `Перегрузка БК завершена: пополнено ${transferred} ед. (ready ${ammoState.ready}/${ammoState.readyMax}, запас ${ammoState.magazine})`;
    ammoState.logEntries.push(reasonRu);
    return {
      completed: true,
      reloadingFromMagazine: false,
      transferred,
      ready: ammoState.ready,
      magazine: ammoState.magazine,
      reasonRu,
    };
  }

  const reasonRu = `Перегрузка БК продолжается: осталось ${ammoState.reloadRemainingTurns} ход. (${ammoState.reloadRemainingMin} мин)`;
  return {
    completed: false,
    reloadingFromMagazine: true,
    transferred: 0,
    reloadRemainingTurns: ammoState.reloadRemainingTurns,
    reloadRemainingMin: ammoState.reloadRemainingMin,
    ready: ammoState.ready,
    magazine: ammoState.magazine,
    reasonRu,
  };
}

// ------------------------------------------------------------------ 2. Физическое пополнение с машины снабжения (Land Replenishment)

export const SUPPLY_NODE_TYPES = Object.freeze({
  supply_truck: Object.freeze({
    id: "supply_truck",
    labelRu: "Машина снабжения (ВМТО)",
    replenishRadiusM: 50,
    transferRateKgPerTurn: 400,
    transferRateRoundsPerTurn: 60,
    transferRateFuelLPerTurn: 120,
    armored: false,
  }),
  ammo_depot: Object.freeze({
    id: "ammo_depot",
    labelRu: "Полевой склад БК/ГСМ",
    replenishRadiusM: 60,
    transferRateKgPerTurn: 800,
    transferRateRoundsPerTurn: 120,
    transferRateFuelLPerTurn: 240,
    armored: false,
  }),
});

export function createSupplyNode(spec = {}) {
  const kind = SUPPLY_NODE_TYPES[spec.kind] ? spec.kind : "supply_truck";
  const base = SUPPLY_NODE_TYPES[kind];
  const stockIn = spec.stock ?? {};
  const stock = {
    ammoRounds: Math.max(0, Math.floor(stockIn.ammoRounds ?? 300)),
    fuelL: Math.max(0, r2(stockIn.fuelL ?? 600)),
    waterL: Math.max(0, r2(stockIn.waterL ?? 100)),
    rations: Math.max(0, Math.floor(stockIn.rations ?? 60)),
    batteriesPct: Math.max(0, r1(stockIn.batteriesPct ?? 400)),
  };
  return {
    schema: "frago-supply-node-v1",
    id: String(spec.id ?? "supply_node_1"),
    kind,
    labelRu: String(spec.labelRu ?? base.labelRu),
    side: sideOf(spec.side ?? "zsu"),
    position: normalizePosInput(spec.position),
    replenishRadiusM: Math.max(1, r1(spec.replenishRadiusM ?? base.replenishRadiusM)),
    transferRateKgPerTurn: Math.max(1, r1(spec.transferRateKgPerTurn ?? base.transferRateKgPerTurn)),
    transferRateRoundsPerTurn: Math.max(1, Math.floor(spec.transferRateRoundsPerTurn ?? base.transferRateRoundsPerTurn)),
    transferRateFuelLPerTurn: Math.max(1, r1(spec.transferRateFuelLPerTurn ?? base.transferRateFuelLPerTurn)),
    ammoMassPerRoundKg: Math.max(0.01, Number(spec.ammoMassPerRoundKg ?? 0.5)),
    armored: Boolean(spec.armored ?? base.armored),
    stock,
    maxStock: clone(spec.maxStock ?? stock),
    active: spec.active !== false,
    destroyed: Boolean(spec.destroyed ?? false),
    channelLost: Boolean(spec.channelLost ?? false),
    immobilizedForReplenishment: false,
    activeTransferTargetId: null,
    logEntries: [],
  };
}

export function stepLandReplenishment(supplier, recipient, request = {}, opts = {}) {
  const radiusM = Math.max(1, r1(opts.replenishRadiusM ?? supplier.replenishRadiusM ?? 50));
  const dtTurns = Math.max(0.1, Number(opts.turns ?? 1));
  const clearImmobilization = () => {
    supplier.immobilizedForReplenishment = false;
    supplier.activeTransferTargetId = null;
    recipient.immobilizedForReplenishment = false;
  };

  if (!supplier.active || supplier.destroyed || supplier.channelLost) {
    clearImmobilization();
    const reasonRu = "Пополнение невозможно: узел снабжения уничтожен или канал потерян";
    return { ok: false, active: false, completed: false, inRange: false, distanceM: Infinity, radiusM, immobilizedForReplenishment: false, transferred: { ammoRounds: 0, fuelL: 0, waterL: 0, rations: 0, totalKg: 0 }, reasonRu };
  }

  if (opts.interrupt) {
    clearImmobilization();
    const reasonRu = "Перегрузка снабжения прервана";
    return { ok: false, active: false, completed: false, inRange: true, distanceM: r1(metricDistanceM(supplier, recipient)), radiusM, immobilizedForReplenishment: false, transferred: { ammoRounds: 0, fuelL: 0, waterL: 0, rations: 0, totalKg: 0 }, reasonRu };
  }

  const distM = metricDistanceM(supplier, recipient);
  if (distM > radiusM + 1e-6) {
    clearImmobilization();
    const reasonRu = `Машина снабжения вне радиуса перегрузки: ${r1(distM)} м > ${radiusM} м`;
    return { ok: false, active: false, completed: false, inRange: false, distanceM: r1(distM), radiusM, immobilizedForReplenishment: false, transferred: { ammoRounds: 0, fuelL: 0, waterL: 0, rations: 0, totalKg: 0 }, reasonRu };
  }

  // Вычисляем потребности получателя
  const ammoCapLeft = recipient.twoTierAmmo
    ? Math.max(0, recipient.twoTierAmmo.magazineMax - recipient.twoTierAmmo.magazine)
    : recipient.ammoMax != null
      ? Math.max(0, recipient.ammoMax - (recipient.ammoRounds ?? 0))
      : Infinity;
  const wantAmmo = Math.min(Math.max(0, Math.floor(request.ammoRounds ?? (ammoCapLeft === Infinity ? 0 : ammoCapLeft))), ammoCapLeft);

  const fuelCapLeft = recipient.fuelMaxL != null ? Math.max(0, recipient.fuelMaxL - (recipient.fuelL ?? 0)) : Infinity;
  const wantFuel = Math.min(Math.max(0, r2(request.fuelL ?? (fuelCapLeft === Infinity ? 0 : fuelCapLeft))), fuelCapLeft);

  const waterCapLeft = recipient.endurance ? Math.max(0, recipient.endurance.waterMaxL - recipient.endurance.waterL) : Infinity;
  const wantWater = Math.min(Math.max(0, r2(request.waterL ?? 0)), waterCapLeft);

  const rationsCapLeft = recipient.endurance ? Math.max(0, recipient.endurance.rationsMax - recipient.endurance.rations) : Infinity;
  const wantRations = Math.min(Math.max(0, Math.floor(request.rations ?? 0)), rationsCapLeft);

  // Ограничение пропускной способности за ход (не мгновенно)
  const kgBudget = (supplier.transferRateKgPerTurn ?? 400) * dtTurns;
  const roundRateCap = Math.floor((supplier.transferRateRoundsPerTurn ?? 60) * dtTurns);
  const fuelRateCap = r2((supplier.transferRateFuelLPerTurn ?? 120) * dtTurns);
  const roundKg = supplier.ammoMassPerRoundKg ?? 0.5;

  let kgLeft = kgBudget;
  const availAmmo = Math.max(0, Math.floor(supplier.stock.ammoRounds ?? 0));
  const maxAmmoByKg = Math.floor(kgLeft / roundKg);
  const giveAmmo = Math.min(wantAmmo, availAmmo, roundRateCap, maxAmmoByKg);
  kgLeft = Math.max(0, r2(kgLeft - giveAmmo * roundKg));

  const availFuel = Math.max(0, r2(supplier.stock.fuelL ?? 0));
  const maxFuelByKg = r2(kgLeft / CARGO_UNIT_MASS_KG.fuelLiterKg);
  const giveFuel = r2(Math.min(wantFuel, availFuel, fuelRateCap, maxFuelByKg));
  kgLeft = Math.max(0, r2(kgLeft - giveFuel * CARGO_UNIT_MASS_KG.fuelLiterKg));

  const availWater = Math.max(0, r2(supplier.stock.waterL ?? 0));
  const giveWater = r2(Math.min(wantWater, availWater, kgLeft));
  kgLeft = Math.max(0, r2(kgLeft - giveWater));

  const availRations = Math.max(0, Math.floor(supplier.stock.rations ?? 0));
  const giveRations = Math.min(wantRations, availRations, Math.floor(kgLeft / 0.8));
  kgLeft = Math.max(0, r2(kgLeft - giveRations * 0.8));

  const totalKg = r2(giveAmmo * roundKg + giveFuel * CARGO_UNIT_MASS_KG.fuelLiterKg + giveWater + giveRations * 0.8);

  // Строгое сохранение массы/количества между складом и получателем
  supplier.stock.ammoRounds -= giveAmmo;
  supplier.stock.fuelL = r2(supplier.stock.fuelL - giveFuel);
  supplier.stock.waterL = r2(supplier.stock.waterL - giveWater);
  supplier.stock.rations -= giveRations;

  if (giveAmmo > 0) {
    if (recipient.twoTierAmmo) {
      recipient.twoTierAmmo.magazine += giveAmmo;
      recipient.twoTierAmmo.initialTotal += giveAmmo;
    } else {
      recipient.ammoRounds = (recipient.ammoRounds ?? 0) + giveAmmo;
    }
  }
  if (giveFuel > 0) recipient.fuelL = r2((recipient.fuelL ?? 0) + giveFuel);
  if (giveWater > 0) {
    if (recipient.endurance) recipient.endurance.waterL = r2(recipient.endurance.waterL + giveWater);
    else recipient.waterL = r2((recipient.waterL ?? 0) + giveWater);
  }
  if (giveRations > 0) {
    if (recipient.endurance) recipient.endurance.rations += giveRations;
    else recipient.rations = (recipient.rations ?? 0) + giveRations;
  }

  const remainingAmmoNeed = Math.max(0, wantAmmo - giveAmmo);
  const remainingFuelNeed = Math.max(0, r2(wantFuel - giveFuel));
  const remainingWaterNeed = Math.max(0, r2(wantWater - giveWater));
  const remainingRationsNeed = Math.max(0, wantRations - giveRations);

  const moreCanTransfer =
    (remainingAmmoNeed > 0 && supplier.stock.ammoRounds > 0) ||
    (remainingFuelNeed > 0 && supplier.stock.fuelL > 0) ||
    (remainingWaterNeed > 0 && supplier.stock.waterL > 0) ||
    (remainingRationsNeed > 0 && supplier.stock.rations > 0);

  const didTransfer = giveAmmo > 0 || giveFuel > 0 || giveWater > 0 || giveRations > 0;
  const completed = !moreCanTransfer;

  if (moreCanTransfer) {
    supplier.immobilizedForReplenishment = true;
    supplier.activeTransferTargetId = recipient.id ?? null;
    recipient.immobilizedForReplenishment = true;
  } else {
    clearImmobilization();
  }

  const reasonRu = moreCanTransfer
    ? `Идёт перегрузка снабжения (${totalKg} кг за ход): оба подразделения неподвижны`
    : didTransfer
      ? `Перегрузка снабжения завершена (${totalKg} кг передано)`
      : "Пополнение не требуется или запас исчерпан";

  if (didTransfer) supplier.logEntries.push(reasonRu);

  return {
    ok: didTransfer || completed,
    active: moreCanTransfer,
    completed,
    inRange: true,
    distanceM: r1(distM),
    radiusM,
    immobilizedForReplenishment: moreCanTransfer,
    wasImmobilizedDuringTurn: didTransfer,
    transferred: { ammoRounds: giveAmmo, fuelL: giveFuel, waterL: giveWater, rations: giveRations, totalKg },
    remainingNeed: { ammoRounds: remainingAmmoNeed, fuelL: remainingFuelNeed, waterL: remainingWaterNeed, rations: remainingRationsNeed },
    reasonRu,
  };
}

// ------------------------------------------------------------------ 3. Порог автозапроса и привязка к тылу

export const DEFAULT_REORDER_THRESHOLD = 0.35;

export function assignSupplySource(unit, sourceId) {
  unit.supplySourceId = sourceId ?? null;
  const reasonRu = unit.supplySourceId
    ? `Подразделение ${unit.id ?? ""} привязано к узлу снабжения ${unit.supplySourceId}`.trim()
    : `Привязка подразделения ${unit.id ?? ""} к узлу снабжения снята (автоподбор)`.trim();
  return { ok: true, unitId: unit.id ?? null, supplySourceId: unit.supplySourceId, reasonRu };
}

function nodeHasResource(node, resource) {
  if (!node || !node.active || node.destroyed || node.channelLost || !node.stock) return false;
  if (resource === "ammo") return (node.stock.ammoRounds ?? 0) > 0;
  if (resource === "fuel") return (node.stock.fuelL ?? 0) > 0;
  if (resource === "water") return (node.stock.waterL ?? 0) > 0;
  if (resource === "rations") return (node.stock.rations ?? 0) > 0;
  if (resource === "batteries") return (node.stock.batteriesPct ?? 0) > 0;
  return false;
}

export function evaluateSupplyRequests(units = [], supplyNodes = [], opts = {}) {
  const defaultThreshold = clamp(Number(opts.reorderThreshold ?? DEFAULT_REORDER_THRESHOLD), 0.05, 0.95);
  const requests = [];
  const logEntries = [];

  const resourceLabelsRu = {
    ammo: "БК",
    fuel: "топливо",
    water: "вода",
    rations: "пайки",
    batteries: "батареи",
  };

  for (const unit of units) {
    if (!unit || unit.destroyed) continue;
    const uSide = sideOf(unit.side ?? "zsu");
    const uThresh = unit.reorderThreshold ?? {};
    const getThresh = (res) => clamp(
      Number(typeof uThresh === "number" ? uThresh : (uThresh[res] ?? defaultThreshold)),
      0.05,
      0.95,
    );

    const checks = [];
    if (unit.twoTierAmmo) {
      const cur = unit.twoTierAmmo.ready + unit.twoTierAmmo.magazine;
      const max = unit.twoTierAmmo.readyMax + unit.twoTierAmmo.magazineMax;
      if (max > 0) checks.push({ resource: "ammo", current: cur, max });
    } else if (unit.ammoMax > 0) {
      checks.push({ resource: "ammo", current: unit.ammoRounds ?? 0, max: unit.ammoMax });
    }
    if (unit.fuelMaxL > 0) {
      checks.push({ resource: "fuel", current: unit.fuelL ?? 0, max: unit.fuelMaxL });
    }
    const end = unit.endurance;
    if (end) {
      if (end.waterMaxL > 0) checks.push({ resource: "water", current: end.waterL, max: end.waterMaxL });
      if (end.rationsMax > 0) checks.push({ resource: "rations", current: end.rations, max: end.rationsMax });
      checks.push({ resource: "batteries", current: end.batteriesPct, max: 100 });
    } else {
      if (unit.waterMaxL > 0) checks.push({ resource: "water", current: unit.waterL ?? 0, max: unit.waterMaxL });
      if (unit.rationsMax > 0) checks.push({ resource: "rations", current: unit.rations ?? 0, max: unit.rationsMax });
      if (typeof unit.batteriesPct === "number") checks.push({ resource: "batteries", current: unit.batteriesPct, max: 100 });
    }

    for (const c of checks) {
      const threshold = getThresh(c.resource);
      const currentPct = c.max > 0 ? clamp(c.current / c.max, 0, 1) : 1;
      if (currentPct >= threshold) continue;

      const neededAmount = r2(Math.max(0, c.max - c.current));
      const priority = currentPct < 0.15 ? "critical" : currentPct < 0.25 ? "high" : "normal";
      const priorityScore = priority === "critical" ? 3 : priority === "high" ? 2 : 1;

      let assignedSourceId = null;
      let sourceSelection = "none";
      let distanceM = null;
      let boundSourceUnavailable = false;

      if (unit.supplySourceId) {
        const bound = supplyNodes.find((n) => n.id === unit.supplySourceId);
        if (bound && sideOf(bound.side) === uSide && nodeHasResource(bound, c.resource)) {
          assignedSourceId = bound.id;
          sourceSelection = "bound";
          distanceM = r1(metricDistanceM(unit, bound));
        } else {
          boundSourceUnavailable = true;
          sourceSelection = "bound_unavailable";
        }
      } else {
        let best = null;
        let bestDist = Infinity;
        for (const n of supplyNodes) {
          if (sideOf(n.side) !== uSide) continue;
          if (!nodeHasResource(n, c.resource)) continue;
          const d = metricDistanceM(unit, n);
          if (d < bestDist || (d === bestDist && best && String(n.id) < String(best.id))) {
            bestDist = d;
            best = n;
          }
        }
        if (best) {
          assignedSourceId = best.id;
          sourceSelection = "auto_nearest";
          distanceM = r1(bestDist);
        }
      }

      const pctLabel = Math.round(currentPct * 100);
      const thrLabel = Math.round(threshold * 100);
      const resLabel = resourceLabelsRu[c.resource] ?? c.resource;
      const srcNote = assignedSourceId
        ? (sourceSelection === "bound" ? `привязанный узел ${assignedSourceId}` : `ближайший узел ${assignedSourceId} (${distanceM} м)`)
        : (boundSourceUnavailable ? `привязанный узел ${unit.supplySourceId} недоступен` : "подходящий узел снабжения не найден");
      const reasonRu = `Автозапрос (${resLabel}): остаток ${pctLabel}% ниже порога ${thrLabel}% (нужно ${neededAmount}); ${srcNote}`;

      requests.push({
        unitId: unit.id ?? null,
        side: uSide,
        resource: c.resource,
        priority,
        priorityScore,
        currentPct: r3(currentPct),
        threshold: r3(threshold),
        neededAmount,
        assignedSourceId,
        sourceSelection,
        boundSourceUnavailable,
        distanceM,
        reasonRu,
      });
      logEntries.push(reasonRu);
    }
  }

  requests.sort((a, b) =>
    (b.priorityScore - a.priorityScore) ||
    (a.currentPct - b.currentPct) ||
    String(a.unitId ?? "").localeCompare(String(b.unitId ?? "")) ||
    String(a.resource).localeCompare(String(b.resource)),
  );

  return { requests, totalRequests: requests.length, logEntries };
}

// ------------------------------------------------------------------ 4. Уязвимость тылового узла (вторичная детонация / cook-off)

const HIT_SEVERITY_WEIGHT = Object.freeze({
  light: 0.2,
  moderate: 0.45,
  heavy: 0.75,
  direct_hit: 0.92,
});

export function evaluateSupplyHitAndCookoff(supplyNode, hit = {}, opts = {}) {
  const rng = opts.rng ?? hit.rng ?? createRng(opts.seed ?? hit.seed ?? 1);
  const severityRaw = hit.severity ?? "moderate";
  const severityWeight = typeof severityRaw === "number"
    ? clamp(severityRaw, 0, 1)
    : (HIT_SEVERITY_WEIGHT[severityRaw] ?? 0.45);

  const ammoRounds = Math.max(0, supplyNode.stock?.ammoRounds ?? 0);
  const fuelL = Math.max(0, supplyNode.stock?.fuelL ?? 0);
  const ammoKg = ammoRounds * (supplyNode.ammoMassPerRoundKg ?? 0.5);
  const fuelKg = fuelL * CARGO_UNIT_MASS_KG.fuelLiterKg;
  const volatileKg = r2(ammoKg + fuelKg);

  const loadFactor = volatileKg <= 0 ? 0 : clamp(0.25 + Math.min(1, volatileKg / 1200) * 0.75, 0, 1);
  const armorFactor = supplyNode.armored ? 0.6 : 1.0;
  const cookoffProbability = volatileKg <= 0 ? 0 : r3(clamp(severityWeight * loadFactor * armorFactor, 0, 0.98));

  const roll = rng.next();
  const secondaryDetonation = cookoffProbability > 0 && roll < cookoffProbability;
  const logEntries = [];
  const affectedUnits = [];
  const invalidatedUnitIds = [];

  if (secondaryDetonation) {
    const blastRadiusM = r1(clamp(25 + Math.sqrt(volatileKg) * 2.2, 25, 130));
    const baseBlastDamage = r1(clamp(35 + volatileKg * 0.04, 35, 120));
    const stockLost = clone(supplyNode.stock);

    supplyNode.stock = { ammoRounds: 0, fuelL: 0, waterL: 0, rations: 0, batteriesPct: 0 };
    supplyNode.destroyed = true;
    supplyNode.active = false;
    supplyNode.channelLost = true;
    supplyNode.immobilizedForReplenishment = false;
    supplyNode.activeTransferTargetId = null;

    const nearby = opts.nearbyUnits ?? opts.allUnits ?? [];
    for (const u of nearby) {
      if (!u || u.id === supplyNode.id) continue;
      const distM = metricDistanceM(supplyNode, u);
      if (distM <= blastRadiusM) {
        const falloff = clamp(1 - distM / blastRadiusM, 0, 1);
        const blastDamage = r1(baseBlastDamage * (0.25 + 0.75 * falloff * falloff));
        const suppressed = falloff >= 0.3;
        const casualtyRisk = r3(clamp(falloff * 0.65, 0, 0.85));
        affectedUnits.push({
          unitId: u.id ?? null,
          distanceM: r1(distM),
          falloff: r3(falloff),
          blastDamage,
          suppressed,
          casualtyRisk,
          reasonRu: `Попадание в зону вторичной детонации (${r1(distM)} м <= ${blastRadiusM} м): урон ${blastDamage}`,
        });
      }
    }

    const allUnits = opts.allUnits ?? opts.nearbyUnits ?? [];
    for (const u of allUnits) {
      if (u && u.supplySourceId === supplyNode.id) {
        u.supplySourceId = null;
        invalidatedUnitIds.push(u.id ?? null);
      }
    }

    const msg = `Вторичная детонация (cook-off) узла ${supplyNode.id} (${supplyNode.labelRu}): радиус поражения ${blastRadiusM} м, уничтожены запасы (${stockLost.ammoRounds} БК, ${stockLost.fuelL} л ГСМ), канал снабжения потерян`;
    logEntries.push(msg);
    supplyNode.logEntries.push(msg);
    if (invalidatedUnitIds.length > 0) {
      logEntries.push(`Потеряна привязка к тылу у подразделений: ${invalidatedUnitIds.join(", ")}`);
    }

    return {
      secondaryDetonation: true,
      cookoffProbability,
      roll: r3(roll),
      blastRadiusM,
      stockLost,
      channelLost: true,
      invalidatedUnitIds,
      affectedUnits,
      rngState: rng.getState(),
      logEntries,
    };
  }

  // Без детонации — частичные потери груза от попадания
  const lossFrac = r3(clamp(severityWeight * 0.25, 0.05, 0.25));
  const lostAmmo = Math.floor(ammoRounds * lossFrac);
  const lostFuel = r2(fuelL * lossFrac);
  supplyNode.stock.ammoRounds = Math.max(0, ammoRounds - lostAmmo);
  supplyNode.stock.fuelL = Math.max(0, r2(fuelL - lostFuel));
  const stockLost = { ammoRounds: lostAmmo, fuelL: lostFuel, waterL: 0, rations: 0, batteriesPct: 0 };
  const msg = `Попадание по узлу ${supplyNode.id} без вторичной детонации: потеряно ${lostAmmo} БК и ${lostFuel} л ГСМ`;
  logEntries.push(msg);
  supplyNode.logEntries.push(msg);

  return {
    secondaryDetonation: false,
    cookoffProbability,
    roll: r3(roll),
    blastRadiusM: 0,
    stockLost,
    channelLost: false,
    invalidatedUnitIds: [],
    affectedUnits: [],
    rngState: rng.getState(),
    logEntries,
  };
}

// ------------------------------------------------------------------ 5. Подготовка вылетов БпЛА (Readying) и темп Sustained vs Surge

export const UAV_TEMPO_MODES = Object.freeze({
  sustained: Object.freeze({
    id: "sustained",
    labelRu: "Штатный темп (Sustained)",
    timeMultiplier: 1.0,
    fatigueDeltaPerTurn: -4,
    fatiguePerReadying: 0,
  }),
  surge: Object.freeze({
    id: "surge",
    labelRu: "Форсированный темп (Surge)",
    timeMultiplier: 0.5,
    fatigueDeltaPerTurn: 16,
    fatiguePerReadying: 14,
  }),
});

export function createUavReadyingState(spec = {}) {
  const tempoMode = UAV_TEMPO_MODES[spec.tempoMode] ? spec.tempoMode : "sustained";
  const phase = spec.phase ?? "ready";
  return {
    schema: "frago-uav-readying-v1",
    uavId: String(spec.uavId ?? "uav_1"),
    labelRu: String(spec.labelRu ?? "Расчёт БпЛА"),
    baseReadyingTurns: Math.max(1, Math.floor(spec.baseReadyingTurns ?? 3)),
    tempoMode,
    phase,
    readyForSortie: phase === "ready",
    readyingRemainingTurns: phase === "readying" ? Math.max(1, Math.floor(spec.readyingRemainingTurns ?? spec.baseReadyingTurns ?? 3)) : 0,
    crewFatigue: clamp(r1(spec.crewFatigue ?? 0), 0, 100),
    surgeFatigueThreshold: clamp(r1(spec.surgeFatigueThreshold ?? 70), 30, 95),
    surgeExhausted: Boolean(spec.surgeExhausted ?? false),
    cooldownTurnsRemaining: Math.max(0, Math.floor(spec.cooldownTurnsRemaining ?? 0)),
    sortieReadinessMult: clamp(r2(spec.sortieReadinessMult ?? 1), 0.5, 1),
    sortiesCompleted: Math.max(0, Math.floor(spec.sortiesCompleted ?? 0)),
    logEntries: [],
  };
}

export function startUavReadying(uavState, opts = {}) {
  if (opts.tempoMode && UAV_TEMPO_MODES[opts.tempoMode]) {
    uavState.tempoMode = opts.tempoMode;
  }
  const mode = UAV_TEMPO_MODES[uavState.tempoMode] ?? UAV_TEMPO_MODES.sustained;
  const base = uavState.baseReadyingTurns;
  let neededTurns = base;
  if (mode.id === "surge" && !uavState.surgeExhausted) {
    neededTurns = base >= 2 ? Math.max(1, Math.min(base - 1, Math.round(base * mode.timeMultiplier))) : 1;
    uavState.crewFatigue = clamp(r1(uavState.crewFatigue + mode.fatiguePerReadying), 0, 100);
  } else if (uavState.surgeExhausted) {
    neededTurns = base + 2;
  }

  uavState.phase = "readying";
  uavState.readyForSortie = false;
  uavState.readyingRemainingTurns = neededTurns;
  const msg = `БпЛА ${uavState.uavId} на земле: начата подготовка к вылету (${neededTurns} ход., режим: ${mode.labelRu})`;
  uavState.logEntries.push(msg);
  return {
    ok: true,
    phase: uavState.phase,
    readyForSortie: false,
    readyingRemainingTurns: neededTurns,
    tempoMode: mode.id,
    surgeExhausted: uavState.surgeExhausted,
    reasonRu: msg,
  };
}

export function stepUavReadying(uavState, opts = {}) {
  if (opts.tempoMode && UAV_TEMPO_MODES[opts.tempoMode]) {
    uavState.tempoMode = opts.tempoMode;
  }
  if (opts.landed) {
    uavState.sortiesCompleted += 1;
    startUavReadying(uavState, { tempoMode: uavState.tempoMode });
  }

  const turns = Math.max(1, Math.floor(opts.turns ?? 1));
  const mode = UAV_TEMPO_MODES[uavState.tempoMode] ?? UAV_TEMPO_MODES.sustained;
  const stepLogs = [];

  for (let i = 0; i < turns; i++) {
    if (uavState.surgeExhausted) {
      // Во время отката усталость снижается, даже если игрок держит surge, но скорость подготовки штрафуется
      uavState.cooldownTurnsRemaining = Math.max(0, uavState.cooldownTurnsRemaining - 1);
      if (mode.id === "sustained") {
        uavState.crewFatigue = clamp(r1(uavState.crewFatigue - 6), 0, 100);
      } else {
        uavState.crewFatigue = clamp(r1(uavState.crewFatigue + 4), 0, 100);
      }
      if (uavState.cooldownTurnsRemaining <= 0 && uavState.crewFatigue <= uavState.surgeFatigueThreshold * 0.6) {
        uavState.surgeExhausted = false;
        uavState.sortieReadinessMult = 1;
        const recMsg = `Расчёт БпЛА ${uavState.uavId} восстановился после форсированного темпа (Surge)`;
        stepLogs.push(recMsg);
        uavState.logEntries.push(recMsg);
      }
    } else {
      uavState.crewFatigue = clamp(r1(uavState.crewFatigue + mode.fatigueDeltaPerTurn), 0, 100);
      if (mode.id === "surge" && uavState.crewFatigue >= uavState.surgeFatigueThreshold) {
        uavState.surgeExhausted = true;
        uavState.cooldownTurnsRemaining = 2;
        uavState.sortieReadinessMult = 0.7;
        if (uavState.phase === "readying") {
          uavState.readyingRemainingTurns += 1;
        }
        const exMsg = `Расчёт БпЛА ${uavState.uavId} истощён форсированным темпом (Surge): откат готовности (x${uavState.sortieReadinessMult}) и штраф к подготовке`;
        stepLogs.push(exMsg);
        uavState.logEntries.push(exMsg);
      }
    }

    if (uavState.phase === "readying") {
      uavState.readyingRemainingTurns = Math.max(0, uavState.readyingRemainingTurns - 1);
      if (uavState.readyingRemainingTurns <= 0) {
        uavState.phase = "ready";
        uavState.readyForSortie = true;
        const doneMsg = `БпЛА ${uavState.uavId} прошёл подготовку (Readying) и готов к вылету`;
        stepLogs.push(doneMsg);
        uavState.logEntries.push(doneMsg);
      }
    }
  }

  return {
    uavId: uavState.uavId,
    phase: uavState.phase,
    readyForSortie: uavState.readyForSortie,
    readyingRemainingTurns: uavState.readyingRemainingTurns,
    tempoMode: uavState.tempoMode,
    tempoLabelRu: mode.labelRu,
    crewFatigue: uavState.crewFatigue,
    surgeExhausted: uavState.surgeExhausted,
    cooldownTurnsRemaining: uavState.cooldownTurnsRemaining,
    sortieReadinessMult: uavState.sortieReadinessMult,
    logEntries: stepLogs,
  };
}

// ------------------------------------------------------------------ 6. Двухуровневый ремонт техники (field vs rear_arv)

export const REPAIR_TIERS = Object.freeze({
  field: Object.freeze({
    id: "field",
    labelRu: "Полевой ремонт экипажем",
    allowedModules: Object.freeze(["mobility", "comms", "optics"]),
    maxIntegrityPct: 75,
    minRepairableIntegrityPct: 35,
    repairRatePerTurn: 15,
    canRepairHeavy: false,
    canRepairHull: false,
  }),
  rear_arv: Object.freeze({
    id: "rear_arv",
    labelRu: "Капитальный ремонт (БРЭМ / рембат)",
    allowedModules: Object.freeze(["mobility", "comms", "optics", "weapon", "hull"]),
    maxIntegrityPct: 100,
    minRepairableIntegrityPct: 0,
    repairRatePerTurn: 30,
    canRepairHeavy: true,
    canRepairHull: true,
  }),
});

export function createVehicleDamageState(spec = {}) {
  const m = spec.modules ?? {};
  return {
    schema: "frago-vehicle-damage-v1",
    unitId: String(spec.unitId ?? "veh_1"),
    labelRu: String(spec.labelRu ?? "Бронетехника"),
    modules: {
      mobility: clamp(r1(m.mobility ?? 100), 0, 100),
      comms: clamp(r1(m.comms ?? 100), 0, 100),
      optics: clamp(r1(m.optics ?? 100), 0, 100),
      weapon: clamp(r1(m.weapon ?? 100), 0, 100),
      hull: clamp(r1(m.hull ?? 100), 0, 100),
    },
    onFire: Boolean(spec.onFire ?? false),
    underFire: Boolean(spec.underFire ?? false),
    repairBlocked: false,
    lastBlockReasonRu: null,
    logEntries: [],
  };
}

export function stepVehicleRepair(vehicleState, tier = "field", opts = {}) {
  const onFire = Boolean(opts.onFire ?? vehicleState.onFire);
  const underFire = Boolean(opts.underFire ?? vehicleState.underFire);

  // Жёсткое правило: ремонт запрещён при пожаре или под прямым огнём
  if (onFire) {
    const reasonRu = "Ремонт запрещён: активный пожар";
    vehicleState.repairBlocked = true;
    vehicleState.lastBlockReasonRu = reasonRu;
    vehicleState.logEntries.push(reasonRu);
    return {
      ok: false,
      repaired: false,
      repairBlocked: true,
      blockReason: "on_fire",
      reasonRu,
      repairedModules: {},
      skippedModules: {},
      modules: clone(vehicleState.modules),
      logEntries: [reasonRu],
    };
  }
  if (underFire) {
    const reasonRu = "Ремонт приостановлен: техника под прямым огнём";
    vehicleState.repairBlocked = true;
    vehicleState.lastBlockReasonRu = reasonRu;
    vehicleState.logEntries.push(reasonRu);
    return {
      ok: false,
      repaired: false,
      repairBlocked: true,
      blockReason: "under_fire",
      reasonRu,
      repairedModules: {},
      skippedModules: {},
      modules: clone(vehicleState.modules),
      logEntries: [reasonRu],
    };
  }

  vehicleState.repairBlocked = false;
  vehicleState.lastBlockReasonRu = null;

  const cfg = REPAIR_TIERS[tier];
  if (!cfg) {
    return {
      ok: false,
      repaired: false,
      repairBlocked: false,
      reasonRu: `Неизвестный уровень ремонта: ${tier}`,
      repairedModules: {},
      skippedModules: {},
      modules: clone(vehicleState.modules),
      logEntries: [],
    };
  }

  const turns = Math.max(1, Math.floor(opts.turns ?? 1));
  const rate = cfg.repairRatePerTurn * turns;
  const targetKeys = opts.module ? [opts.module] : Object.keys(vehicleState.modules);
  const repairedModules = {};
  const skippedModules = {};
  const stepLogs = [];

  for (const key of targetKeys) {
    if (!(key in vehicleState.modules)) continue;
    const cur = vehicleState.modules[key];
    if (cur >= cfg.maxIntegrityPct) continue;

    if (!cfg.allowedModules.includes(key)) {
      skippedModules[key] = `Модуль ${key} недоступен для уровня "${cfg.labelRu}" — требуется БРЭМ / рембат`;
      continue;
    }
    if (cur < cfg.minRepairableIntegrityPct) {
      skippedModules[key] = `Тяжёлое повреждение модуля ${key} (${cur}%) не подлежит полевому ремонту — требуется БРЭМ / рембат`;
      continue;
    }

    const next = clamp(r1(cur + rate), cur, cfg.maxIntegrityPct);
    const delta = r1(next - cur);
    if (delta > 0) {
      vehicleState.modules[key] = next;
      repairedModules[key] = { before: cur, after: next, delta };
      const msg = `${cfg.labelRu}: модуль ${key} восстановлен ${cur}% -> ${next}%`;
      stepLogs.push(msg);
      vehicleState.logEntries.push(msg);
    }
  }

  const repaired = Object.keys(repairedModules).length > 0;
  const reasonRu = repaired
    ? `${cfg.labelRu}: восстановлены модули (${Object.keys(repairedModules).join(", ")})`
    : Object.keys(skippedModules).length > 0
      ? Object.values(skippedModules)[0]
      : "Техника не требует ремонта в пределах данного уровня";

  return {
    ok: true,
    repaired,
    repairBlocked: false,
    tier: cfg.id,
    tierLabelRu: cfg.labelRu,
    repairedModules,
    skippedModules,
    modules: clone(vehicleState.modules),
    reasonRu,
    logEntries: stepLogs,
  };
}

// ------------------------------------------------------------------ 7. Автономность пехоты — вода, пайки, батареи

export function createInfantryEndurance(spec = {}) {
  const soldierCount = Math.max(1, Math.floor(spec.soldierCount ?? 8));
  const waterMaxL = Math.max(0.5, r2(spec.waterMaxL ?? soldierCount * 2));
  const waterL = clamp(r2(spec.waterL ?? waterMaxL), 0, waterMaxL);
  const rationsMax = Math.max(1, Math.floor(spec.rationsMax ?? soldierCount * 3));
  const rations = clamp(r2(spec.rations ?? rationsMax), 0, rationsMax);
  const batteriesPct = clamp(r1(spec.batteriesPct ?? 100), 0, 100);
  const batteriesDepleted = batteriesPct <= 0;
  return {
    schema: "frago-infantry-endurance-v1",
    unitId: String(spec.unitId ?? "inf_1"),
    labelRu: String(spec.labelRu ?? "Пехотное отделение"),
    soldierCount,
    waterL,
    waterMaxL,
    rations,
    rationsMax,
    batteriesPct,
    fatigue: clamp(r1(spec.fatigue ?? 0), 0, 100),
    combatEffectivenessMult: 1,
    nvgActive: !batteriesDepleted,
    thermalActive: !batteriesDepleted,
    radioAvailable: !batteriesDepleted,
    radioRangeMult: batteriesDepleted ? 0.15 : 1,
    dehydrated: waterL <= 0,
    hungry: rations <= 0,
    batteriesDepleted,
    logEntries: [],
  };
}

export function stepInfantryEndurance(endurance, opts = {}) {
  const dtMinutes = Math.max(1, Number(opts.dtMinutes ?? ((opts.turns ?? 1) * 10)));
  const hours = dtMinutes / 60;
  const soldiers = Math.max(1, endurance.soldierCount ?? 8);

  const weather = String(opts.weather ?? "normal").toLowerCase();
  const tempC = Number(opts.ambientTempC ?? (weather === "hot" ? 34 : weather === "cold" ? -5 : 18));
  const hotMult = (weather === "hot" || tempC >= 30) ? 2.0 : tempC >= 25 ? 1.4 : 1.0;

  const maneuverMode = String(opts.maneuverMode ?? (opts.moving ? "march" : "hold")).toLowerCase();
  const moving = Boolean(opts.moving || maneuverMode === "march" || maneuverMode === "assault");
  const moveWaterMult = maneuverMode === "assault" ? 2.1 : moving ? 1.7 : 1.0;
  const moveRationMult = moving ? 1.25 : 1.0;

  // Расход воды (л) и пайков
  const waterConsumed = r3(soldiers * 0.18 * hotMult * moveWaterMult * hours);
  const rationsConsumed = r3(soldiers * 0.125 * moveRationMult * hours);

  // Расход батарей (%): ПНВ, тепловизор, рации, планшеты
  const nightOps = Boolean(opts.nightOps ?? false);
  const thermalOn = opts.thermalOn !== false;
  const radioActive = opts.radioActive !== false;
  const tabletActive = opts.tabletActive !== false;
  const batteryDrainPerHour = 1.5
    + (nightOps ? 2.5 : 0)
    + (thermalOn ? 3.0 : 0)
    + (radioActive ? 2.0 : 0)
    + (tabletActive ? 1.0 : 0);
  const batteriesConsumed = r2(batteryDrainPerHour * hours);

  const prevDehydrated = endurance.dehydrated;
  const prevHungry = endurance.hungry;
  const prevBatteriesDepleted = endurance.batteriesDepleted;

  endurance.waterL = Math.max(0, r3(endurance.waterL - waterConsumed));
  endurance.rations = Math.max(0, r3(endurance.rations - rationsConsumed));
  endurance.batteriesPct = Math.max(0, r2(endurance.batteriesPct - batteriesConsumed));

  endurance.dehydrated = endurance.waterL <= 0;
  endurance.hungry = endurance.rations <= 0;
  endurance.batteriesDepleted = endurance.batteriesPct <= 0;

  // Последствия истощения: усталость и боеспособность
  const baseFatigueGain = moving ? 3 * hours * hotMult : 0;
  const dehydrationFatigue = endurance.dehydrated ? 14 * hours * hotMult : 0;
  const hungerFatigue = endurance.hungry ? 7 * hours : 0;
  const fatigueDelta = r2(baseFatigueGain + dehydrationFatigue + hungerFatigue);
  endurance.fatigue = clamp(r2(endurance.fatigue + fatigueDelta), 0, 100);

  let eff = 1.0;
  if (endurance.dehydrated) eff -= 0.25;
  if (endurance.hungry) eff -= 0.15;
  eff -= 0.25 * (endurance.fatigue / 100);
  endurance.combatEffectivenessMult = clamp(r3(eff), 0.25, 1.0);

  // Последствия разряда батарей: ПНВ, тепловизор, радиосвязь
  if (endurance.batteriesDepleted) {
    endurance.nvgActive = false;
    endurance.thermalActive = false;
    endurance.radioAvailable = false;
    endurance.radioRangeMult = 0.15;
  } else if (endurance.batteriesPct <= 15) {
    endurance.nvgActive = true;
    endurance.thermalActive = true;
    endurance.radioAvailable = true;
    endurance.radioRangeMult = 0.65;
  } else {
    endurance.nvgActive = true;
    endurance.thermalActive = true;
    endurance.radioAvailable = true;
    endurance.radioRangeMult = 1.0;
  }

  const stepLogs = [];
  if (endurance.dehydrated && !prevDehydrated) {
    stepLogs.push(`Вода исчерпана (${endurance.unitId}): ускоренный рост усталости и падение боеспособности`);
  }
  if (endurance.hungry && !prevHungry) {
    stepLogs.push(`Пайки исчерпаны (${endurance.unitId}): рост усталости и снижение боеспособности`);
  }
  if (endurance.batteriesDepleted && !prevBatteriesDepleted) {
    stepLogs.push(`Батареи разряжены (${endurance.unitId}): отключены ПНВ и тепловизоры, радиосвязь потеряна/ограничена`);
  }
  for (const m of stepLogs) endurance.logEntries.push(m);

  return {
    consumed: { waterL: waterConsumed, rations: rationsConsumed, batteriesPct: batteriesConsumed },
    waterL: endurance.waterL,
    rations: endurance.rations,
    batteriesPct: endurance.batteriesPct,
    fatigue: endurance.fatigue,
    fatigueDelta,
    combatEffectivenessMult: endurance.combatEffectivenessMult,
    dehydrated: endurance.dehydrated,
    hungry: endurance.hungry,
    batteriesDepleted: endurance.batteriesDepleted,
    sensorsAndComms: {
      nvgActive: endurance.nvgActive,
      thermalActive: endurance.thermalActive,
      radioAvailable: endurance.radioAvailable,
      radioRangeMult: endurance.radioRangeMult,
    },
    logEntries: stepLogs,
  };
}

export default {
  createLogisticsState, addSupplyDepot, addSupplyCarrier, planSupplyRun, dispatchSupplyRun, stepSupplyRuns,
  executeResupply, assessRouteThreat, createEconomyState, canAfford, spendBudget, creditBudget,
  allocatePrepAction, getLedger, verifyLedger,
  createTwoTierAmmo, canConductIntensiveFire, consumeReadyAmmo, startReloadFromMagazine, stepAmmoReload,
  SUPPLY_NODE_TYPES, createSupplyNode, stepLandReplenishment,
  DEFAULT_REORDER_THRESHOLD, assignSupplySource, evaluateSupplyRequests,
  evaluateSupplyHitAndCookoff,
  UAV_TEMPO_MODES, createUavReadyingState, startUavReadying, stepUavReadying,
  REPAIR_TIERS, createVehicleDamageState, stepVehicleRepair,
  createInfantryEndurance, stepInfantryEndurance,
};
