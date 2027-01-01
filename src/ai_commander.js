// src/ai_commander.js — Волна B1: честный тактический ИИ-командир нативно под MGRS.
//
// Принципы:
//   * ИИ планирует ИСКЛЮЧИТЕЛЬНО по честному представлению viewFor(state, side): свои подразделения
//     полностью, противник — только подтверждённые/обнаруженные контакты (state.intel,
//     unit.detectedBy, detectedEnemyIds / spottedEnemyIds своих подразделений, options.view).
//     Скрытые подразделения противника никогда не попадают в решения.
//   * Боеспособность считается по реальному составу бойцов (soldier_model: ранения TCCC,
//     сознание, личный БК), без абстрактного «ХП отряда».
//   * Маршруты — непрерывные, через src/mgrs_pathfinding.js; LOS — src/physical_los.js
//     (через checkShooterLos из src/squad_combat.js, чтобы учитывать полигоны зданий сцены).
//   * Каждое решение сопровождается короткой русскоязычной причиной (Explainable AI).
//   * Чистый ES-модуль без DOM; детерминированный ГПСЧ src/rng.js; вывод JSON-сериализуем.

import { createRng, hashSeed } from "./rng.js";
import {
  describePosition as describeMgrsPosition,
  distanceMeters as distanceMgrsMeters,
  azimuthDeg as azimuthMgrsDeg,
  offsetMeters as offsetMgrsMeters,
} from "./mgrs.js";
import { positionWithHemisphere } from "./victory.js";

function describePosition(p) {
  return describeMgrsPosition(positionWithHemisphere(p));
}
function aiCoordinatePair(a, b) {
  const A = positionWithHemisphere(a, null, [b]);
  const B = positionWithHemisphere(b, null, [A]);
  return [A, B];
}
function distanceMeters(a, b) {
  const [A, B] = aiCoordinatePair(a, b);
  return distanceMgrsMeters(A, B);
}
function azimuthDeg(a, b) {
  const [A, B] = aiCoordinatePair(a, b);
  return azimuthMgrsDeg(A, B);
}
function offsetMeters(p, eastM, northM) {
  return offsetMgrsMeters(positionWithHemisphere(p), eastM, northM);
}
import { findPath } from "./mgrs_pathfinding.js";
import {
  sideGroup,
  isPlayerControllable,
  MANEUVER_MODES,
  TACTICAL_ACTIONS,
  soilSeasonFor,
} from "./turn_engine.js";
import {
  startDigging,
  startSquadObstacle,
  getEngineeringStock,
} from "./engineering.js";
import {
  checkShooterLos,
  squadWeaponRangeCheck,
  weaponProfile,
  vehicleProfileOf,
  VEHICLE_ARMAMENT,
} from "./squad_combat.js";
import {
  buildDoctrineBattleConfig,
  applyAoProfile,
  isPointInZone,
  distanceToZoneM,
  normalizeZone,
} from "./victory.js";
import { getSoilAtLatLon } from "./theater_soil_map.js";
import FIRE_SUPPORT_PARAMS from "../data/fire_support_params.json" with { type: "json" };
import AI_TASK_RULES from "../data/ai_task_rules.json" with { type: "json" };
import { submitFireMission, previewFireMission, knownContactsForSide, normalizeFireSide } from "./fire_mission_api.js";
import * as SandboxDeployment from "./sandbox_deployment.js";

export const AI_COMMANDER_VERSION = "1.0.0";

/** Доктринальные пороги ИИ (реальный состав бойцов, шкалы 0..100). */
export const AI_DOCTRINE = Object.freeze({
  withdrawSuppression: 65,
  withdrawMorale: 20,
  withdrawReadyRatio: 0.4,
  withdrawSevereRatio: 0.5,
  farFromObjectiveM: 1500,
  approachObjectiveContactM: 1500,
  flankOffsetM: 220,
  withdrawDistanceM: 450,
  defensiveSectorWidthDeg: 90,
});

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const r1 = (v) => Math.round(v * 10) / 10;
const r2 = (v) => Math.round(v * 100) / 100;
import ENGINE_AREA_DEFAULTS from "../data/engine_area_defaults.json" with { type: "json" };

function deepClone(v) {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(deepClone);
  if (typeof v.next === "function" && typeof v.getState === "function") return undefined;
  const out = {};
  for (const k of Object.keys(v)) {
    if (typeof v[k] === "function" || v[k] === undefined) continue;
    const c = deepClone(v[k]);
    if (c !== undefined) out[k] = c;
  }
  return out;
}

function sideRu(side) {
  const g = sideGroup(side);
  return g === "zsu" ? "ЗСУ" : g === "rf" ? "РФ" : String(side ?? "?");
}

function opposingSide(side) {
  const g = sideGroup(side);
  return g === "rf" ? "zsu" : g === "zsu" ? "rf" : null;
}

// ------------------------------------------------------------------ позиции

function posOf(p) {
  if (!p) return null;
  if (typeof p === "object" && p.position && !p.lat && !p.mgrs && p.eastingM === undefined) p = p.position;
  try {
    const d = describePosition(p);
    return { lat: d.lat, lon: d.lon, mgrs: d.mgrs };
  } catch {
    return null;
  }
}

function unitPos(u) {
  if (!u) return null;
  return posOf(u.position) ?? posOf(u.mgrs) ?? posOf(u.pos) ?? (typeof u.lat === "number" ? posOf({ lat: u.lat, lon: u.lon }) : null);
}

function dist(a, b) {
  try { return distanceMeters(a, b); } catch { return Infinity; }
}

function offsetPoint(p, eastM, northM) {
  const o = offsetMeters(p, eastM, northM);
  return { lat: o.lat, lon: o.lon, mgrs: o.mgrs };
}

/** Точка на расстоянии distM от from в направлении azimuthDeg. */
function pointAlong(from, azDeg, distM) {
  const rad = (azDeg * Math.PI) / 180;
  return offsetPoint(from, Math.sin(rad) * distM, Math.cos(rad) * distM);
}

// ------------------------------------------------------------------ бойцы

function med(s) { return s?.statuses || s?.medical || {}; }

function soldierDead(s) {
  if (!s) return true;
  if (s.alive === false || s.dead === true) return true;
  const m = med(s);
  return m.casualtyStatus === "dead" || m.consciousness === "dead";
}

function woundLevelOf(s) {
  const m = med(s);
  if (m.woundLevel) return m.woundLevel;
  if (m.worstWound) return m.worstWound;
  const order = { none: 0, light: 1, moderate: 2, severe: 3 };
  let worst = "none";
  for (const w of m.wounds || []) {
    const lv = w?.severity ?? w?.woundLevel ?? "none";
    if ((order[lv] ?? 0) > order[worst]) worst = lv;
  }
  return worst;
}

function soldierReady(s) {
  if (soldierDead(s)) return false;
  const m = med(s);
  if (m.consciousness === "unconscious") return false;
  if (woundLevelOf(s) === "severe") return false;
  if (m.combatEffectiveness === 0 && woundLevelOf(s) !== "none") return false;
  return true;
}

function unitAlive(unit) {
  if (!unit || unit.destroyed === true || unit.alive === false) return false;
  const soldiers = Array.isArray(unit.soldiers) ? unit.soldiers : null;
  if (soldiers && soldiers.length) return soldiers.some((s) => !soldierDead(s));
  if (typeof unit.integrity === "number" && unit.integrity <= 0) return false;
  return true;
}

function primaryWeaponId(s) {
  return s?.weaponId ?? s?.loadout?.primaryWeaponId ?? s?.primaryWeaponId ?? s?.equipment?.primaryWeapon?.weaponId ?? "ak74";
}

function sumAmmoObject(o) {
  let n = 0;
  for (const k of Object.keys(o)) if (typeof o[k] === "number" && Number.isFinite(o[k])) n += Math.max(0, o[k]);
  return n;
}

/** Личный БК бойца без мутации (до первого выстрела БК ещё не инициализирован — берём штатную норму). */
function soldierAmmoRead(s) {
  const wid = primaryWeaponId(s);
  if (typeof s.ammo === "number") return { current: Math.max(0, s.ammo), initial: weaponProfile(wid).ammo };
  if (s.ammo && typeof s.ammo === "object") return { current: sumAmmoObject(s.ammo), initial: weaponProfile(wid).ammo };
  const store = s.combat?.ammo;
  if (store && typeof store === "object" && Object.keys(store).length) {
    let initial = 0;
    for (const k of Object.keys(store)) initial += weaponProfile(k).ammo ?? 0;
    return { current: sumAmmoObject(store), initial: initial || weaponProfile(wid).ammo };
  }
  const nominal = weaponProfile(wid).ammo ?? 0;
  return { current: nominal, initial: nominal };
}

function vehicleAmmoRead(unit, profile) {
  const arm = VEHICLE_ARMAMENT[profile] || {};
  const ids = [arm.main, arm.coax].filter(Boolean);
  if (!ids.length) return null;
  const store = unit.combat?.ammo ?? (unit.ammo && typeof unit.ammo === "object" ? unit.ammo : null);
  let current = 0; let initial = 0;
  for (const id of ids) {
    const nom = weaponProfile(id).ammo ?? 0;
    initial += nom;
    current += store && typeof store[id] === "number" ? Math.max(0, store[id]) : nom;
  }
  return { current, initial };
}

function unitWeapons(unit) {
  const profile = vehicleProfileOf(unit);
  const ids = [];
  if (profile) {
    const arm = VEHICLE_ARMAMENT[profile] || {};
    if (arm.main) ids.push(arm.main);
    if (arm.coax) ids.push(arm.coax);
  }
  if (!ids.length) {
    for (const s of unit.soldiers || []) {
      if (!s) continue;
      ids.push(primaryWeaponId(s));
      const sec = s.secondaryWeaponId ?? s.loadout?.secondaryWeaponId;
      if (sec) ids.push(sec);
      if (Array.isArray(s.extraWeapons)) ids.push(...s.extraWeapons);
    }
  }
  if (Array.isArray(unit.weapons)) for (const w of unit.weapons) ids.push(typeof w === "string" ? w : w?.weaponId);
  if (unit.weaponId) ids.push(unit.weaponId);
  return ids.filter(Boolean);
}

function moverClass(unit) {
  const prof = vehicleProfileOf(unit);
  if (!prof) return "infantry";
  if (prof === "btr80" || prof === "ural_4320") return "wheeled";
  return "tracked";
}

function unitRole(unit) {
  const raw = String(unit?.role ?? unit?.type ?? unit?.unitType ?? unit?.kind ?? "").toLowerCase();
  const name = String(unit?.name ?? "").toLowerCase();
  const profile = vehicleProfileOf(unit);
  if (/recon|развед|scout/.test(raw) || /развед/.test(name)) return "recon";
  if (profile === "t72b" || /tank|танк/.test(raw)) return "tank";
  if (profile) return "vehicle";
  if (/atgm|птрк|anti.?tank|противотанк/.test(raw)) return "anti_tank";
  if (/mortar|artillery|мином|артилл/.test(raw)) return "fire_support";
  return "infantry";
}

// ------------------------------------------------------------------ оценка боеспособности

/**
 * Реальная боеспособность подразделения по составу бойцов (без абстрактного ХП).
 */
export function assessUnitCombatStatus(unit) {
  const soldiers = Array.isArray(unit?.soldiers) ? unit.soldiers.filter(Boolean) : [];
  const totalSoldiers = soldiers.length;
  let aliveCount = 0; let readyCount = 0; let woundedCount = 0; let severeWoundedCount = 0;
  let ammoCur = 0; let ammoInit = 0; let fatigueSum = 0; let moraleSum = 0; let moraleN = 0; let maxPersonalSup = 0;
  for (const s of soldiers) {
    const dead = soldierDead(s);
    if (!dead) {
      aliveCount += 1;
      const m = med(s);
      fatigueSum += typeof m.fatigue === "number" ? m.fatigue : 0;
      if (typeof m.morale === "number") { moraleSum += m.morale; moraleN += 1; }
      maxPersonalSup = Math.max(maxPersonalSup, typeof m.suppression === "number" ? m.suppression : 0);
    }
    if (soldierReady(s)) readyCount += 1;
    const wl = woundLevelOf(s);
    if (!dead && wl !== "none") woundedCount += 1;
    if (wl === "severe" || dead) severeWoundedCount += 1;
    if (!dead) {
      const a = soldierAmmoRead(s);
      ammoCur += a.current;
      ammoInit += a.initial;
    }
  }
  const profile = vehicleProfileOf(unit);
  if (profile) {
    const va = vehicleAmmoRead(unit, profile);
    if (va) { ammoCur = va.current; ammoInit = va.initial; }
  } else if (!soldiers.length && typeof unit?.ammo === "number") {
    ammoCur = Math.max(0, unit.ammo);
    ammoInit = typeof unit.ammoInitial === "number" ? unit.ammoInitial : ammoCur;
  }
  const denom = totalSoldiers || 1;
  const casualtyRatio = totalSoldiers ? r3c((totalSoldiers - readyCount) / totalSoldiers) : (unitAlive(unit) ? 0 : 1);
  const ammoRatio = ammoInit > 0 ? r3c(ammoCur / ammoInit) : (ammoCur > 0 ? 1 : 0);
  const outOfAmmo = !(ammoCur > 0);
  const suppression = Math.max(typeof unit?.suppression === "number" ? unit.suppression : 0, maxPersonalSup);
  const personalMorale = moraleN ? moraleSum / moraleN : 100;
  const morale = Math.min(typeof unit?.morale === "number" ? unit.morale : 100, personalMorale);
  const fatigue = aliveCount ? fatigueSum / aliveCount : (typeof unit?.fatigue === "number" ? unit.fatigue : 0);
  const fuel = typeof unit?.fuelPct === "number" ? unit.fuelPct : null;
  const weapons = unitWeapons(unit || {});
  let maxRangeM = 0; let effectiveRangeM = 0; let hasAntiArmor = false;
  for (const w of weapons) {
    const p = weaponProfile(w);
    if (p.kind === "aa") continue;
    maxRangeM = Math.max(maxRangeM, p.maxRangeM ?? 0);
    effectiveRangeM = Math.max(effectiveRangeM, p.effectiveRangeM ?? 0);
    if (p.kind === "anti_armor" || p.kind === "tank_gun" || (p.penetrationMm ?? 0) >= 40) hasAntiArmor = true;
  }
  if (!maxRangeM) { maxRangeM = 600; effectiveRangeM = 400; }
  const readyRatio = totalSoldiers ? readyCount / totalSoldiers : (unitAlive(unit) ? 1 : 0);
  const severeRatio = severeWoundedCount / denom;
  const reasons = [];
  if (suppression >= AI_DOCTRINE.withdrawSuppression) reasons.push("подавление " + Math.round(suppression) + " ≥ " + AI_DOCTRINE.withdrawSuppression);
  if (morale <= AI_DOCTRINE.withdrawMorale) reasons.push("мораль " + Math.round(morale) + " ≤ " + AI_DOCTRINE.withdrawMorale);
  if (totalSoldiers && readyRatio <= AI_DOCTRINE.withdrawReadyRatio) reasons.push("боеспособно лишь " + readyCount + " из " + totalSoldiers + " бойцов");
  if (totalSoldiers && severeRatio >= AI_DOCTRINE.withdrawSevereRatio && readyRatio < 0.6) reasons.push("тяжёлые потери: " + severeWoundedCount + " из " + totalSoldiers);
  if (outOfAmmo) reasons.push("боекомплект израсходован");
  return {
    unitId: unit?.id ?? null,
    totalSoldiers,
    aliveCount,
    readyCount,
    woundedCount,
    severeWoundedCount,
    casualtyRatio,
    totalAmmo: ammoCur,
    ammoRatio,
    outOfAmmo,
    suppression: r1(suppression),
    morale: r1(morale),
    fatigue: r1(fatigue),
    fuel,
    effectiveRangeM,
    maxRangeM,
    hasAntiArmor,
    weapons: [...new Set(weapons)],
    shouldWithdraw: reasons.length > 0,
    withdrawReasons: reasons,
  };
}

function r3c(v) { return Math.round(v * 1000) / 1000; }

// ------------------------------------------------------------------ честное представление

function contactConfirmed(c, side) {
  if (!c || typeof c !== "object") return false;
  if (c.hidden === true || c.visible === false || c.confirmed === false || c.detected === false) return false;
  const g = sideGroup(side);
  if (Array.isArray(c.visibleTo) && !c.visibleTo.some((x) => sideGroup(x) === g)) return false;
  if (c.observerSide !== undefined && sideGroup(c.observerSide) !== g) return false;
  if (c.forSide !== undefined && sideGroup(c.forSide) !== g) return false;
  return true;
}

function intelContactsFor(intel, side) {
  if (!intel || typeof intel !== "object") return [];
  const g = sideGroup(side);
  const out = [];
  const push = (arr) => { if (Array.isArray(arr)) for (const c of arr) out.push(c); };
  if (Array.isArray(intel)) push(intel);
  push(intel.contacts);
  push(intel.detectedEnemies);
  const keys = new Set([g, side]);
  for (const k of Object.keys(intel)) if (sideGroup(k) === g) keys.add(k);
  for (const k of keys) {
    const bag = intel[k];
    if (!bag) continue;
    if (Array.isArray(bag)) push(bag);
    else if (typeof bag === "object") { push(bag.contacts); push(bag.detectedEnemies); push(bag.detected); }
  }
  if (intel.bySide && typeof intel.bySide === "object") {
    for (const k of Object.keys(intel.bySide)) {
      if (sideGroup(k) !== g) continue;
      const bag = intel.bySide[k];
      if (Array.isArray(bag)) push(bag); else if (bag) { push(bag.contacts); push(bag.detectedEnemies); }
    }
  }
  return out.filter((c) => contactConfirmed(c, side));
}

function spottedIdsOf(u) {
  const ids = [];
  for (const k of ["detectedEnemyIds", "spottedEnemyIds", "visibleEnemyIds"]) {
    if (Array.isArray(u?.[k])) for (const id of u[k]) ids.push(typeof id === "object" ? (id?.id ?? id?.unitId) : id);
  }
  return ids.filter((x) => x !== undefined && x !== null);
}

function detectedBySide(enemy, side, friendlyIds) {
  const g = sideGroup(side);
  const list = [];
  for (const k of ["detectedBy", "spottedBy", "visibleTo"]) if (Array.isArray(enemy?.[k])) list.push(...enemy[k]);
  for (const x of list) {
    const id = typeof x === "object" ? (x?.id ?? x?.unitId ?? x?.side) : x;
    if (id === undefined || id === null) continue;
    if (sideGroup(id) === g && (String(id).toLowerCase() === String(side).toLowerCase() || sideGroup(id) === g && !friendlyIds.has(id) && ["zsu", "rf", "ua", "rus"].includes(String(id).toLowerCase()))) return true;
    if (friendlyIds.has(id)) return true;
  }
  if (enemy?.detected === true && enemy?.detectedBySide !== undefined && sideGroup(enemy.detectedBySide) === g) return true;
  return false;
}

function threatOf(u) {
  const profile = vehicleProfileOf(u);
  if (profile === "t72b") return 5;
  if (profile === "bmp2") return 4;
  if (profile) return 3;
  const weapons = unitWeapons(u);
  let t = 1;
  for (const w of weapons) {
    const p = weaponProfile(w);
    if (p.kind === "anti_armor") t = Math.max(t, 3);
    if (w === "pkm" || p.kind === "hmg") t = Math.max(t, 2);
  }
  return t;
}

/** Уничтожение цели только по данным, известным стороне. */
function contactObservedDestroyed(c) {
  if (!c || typeof c !== "object") return false;
  if (c.destroyed === true || c.reportedDestroyed === true || c.knownDestroyed === true || c.targetDestroyed === true || c.alive === false) return true;
  for (const st of [c.status, c.reportedStatus]) {
    if (st === "destroyed") return true;
    if (st && typeof st === "object" && !Array.isArray(st) && (st.destroyed === true || st.status === "destroyed")) return true;
  }
  if (typeof c.aliveCount === "number" && c.aliveCount <= 0) return true;
  if (typeof c.reportedAliveCount === "number" && c.reportedAliveCount <= 0) return true;
  const soldiers = Array.isArray(c.reportedSoldiers) ? c.reportedSoldiers : c.soldiers;
  if (Array.isArray(soldiers) && soldiers.length > 0 && soldiers.every((x) => x && x.alive === false)) return true;
  const b = c.bda;
  if (b && typeof b === "object" && (b.targetDestroyed === true || b.destroyed === true)) return true;
  return false;
}

/** Доставленные BDA только своей стороны. */
function deliveredBdaDestroyed(state, g) {
  const out = new Set();
  const store = state?.sideIntel?.[g];
  const list = Array.isArray(store) ? store : Array.isArray(store?.bda) ? store.bda : [];
  for (const b of list) {
    if (b && (b.kind === undefined || b.kind === "bda") && b.targetId != null && b.targetDestroyed === true) out.add(String(b.targetId));
  }
  return out;
}

function viewBdaDestroyed(external) {
  const out = new Set();
  for (const list of [external?.bda, external?.bdaReports]) {
    if (!Array.isArray(list)) continue;
    for (const b of list) if (b && b.targetId != null && b.targetDestroyed === true) out.add(String(b.targetId));
  }
  return out;
}

/** Наблюдаемые поля контакта — без приказов, маршрутов и скрытых резервов противника. */
function contactView(enemy, contact, side) {
  const src = enemy || contact || {};
  const position = unitPos(contact) ?? unitPos(enemy) ?? posOf(contact?.lastKnownPosition) ?? posOf(enemy?.lastKnownPosition);
  const soldiers = Array.isArray(enemy?.soldiers) ? enemy.soldiers : null;
  const alive = soldiers ? soldiers.filter((s) => !soldierDead(s)).length : null;
  const est = contact?.estimatedStrength ?? contact?.strength ?? (alive !== null ? alive : null);
  const profile = vehicleProfileOf(src);
  return {
    id: contact?.unitId ?? contact?.targetId ?? contact?.id ?? enemy?.id ?? null,
    side: sideGroup(src.side ?? contact?.side) ?? opposingSide(side),
    type: src.type ?? src.kind ?? (profile ? "vehicle" : "infantry"),
    role: unitRole(src),
    vehicleProfileId: profile ?? null,
    name: src.name ?? contact?.name ?? null,
    position,
    mgrs: position?.mgrs ?? null,
    estimatedStrength: est,
    threat: contact?.threat ?? threatOf(src),
    cover: contact?.cover ?? enemy?.cover ?? null,
    posture: contact?.posture ?? enemy?.posture ?? null,
    suppression: typeof contact?.suppression === "number" ? contact.suppression : (typeof enemy?.suppression === "number" ? r1(enemy.suppression) : null),
    visibility: contact?.visibility ?? "confirmed",
    confidence: typeof contact?.confidence === "number" ? contact.confidence : 1,
    source: contact ? "intel" : "detection",
    ...(contact && contactObservedDestroyed(contact) ? { knownDestroyed: true } : {}),
  };
}

function friendlyView(u) {
  const status = assessUnitCombatStatus(u);
  const position = unitPos(u);
  return {
    id: u.id,
    name: u.name ?? u.id,
    side: sideGroup(u.side),
    type: u.type ?? u.kind ?? (vehicleProfileOf(u) ? "vehicle" : "infantry"),
    role: unitRole(u),
    vehicleProfileId: vehicleProfileOf(u) ?? null,
    isHq: u.isHq === true,
    position,
    mgrs: position?.mgrs ?? u.mgrs ?? null,
    maneuverMode: u.maneuverMode ?? "contact",
    tacticalAction: u.tacticalAction ?? null,
    fireTargetId: u.fireTargetId ?? null,
    route: u.route ? deepClone(u.route) : null,
    sector: u.sector ? deepClone(u.sector) : null,
    cover: u.cover ?? null,
    detectedEnemyIds: spottedIdsOf(u),
    status,
    soldiers: (u.soldiers || []).filter(Boolean).map((s) => ({
      id: s.id,
      billetId: s.billetId ?? null,
      weaponId: primaryWeaponId(s),
      alive: !soldierDead(s),
      ready: soldierReady(s),
      woundLevel: woundLevelOf(s),
      consciousness: med(s).consciousness ?? "conscious",
      suppression: med(s).suppression ?? 0,
      morale: med(s).morale ?? 100,
      ammo: soldierAmmoRead(s).current,
      position: posOf(s.position) ?? null,
      cover: s.cover ?? null,
    })),
  };
}

function zoneCenter(z) {
  if (!z) return null;
  if (z.center !== undefined) { const p = posOf(z.center); if (p) return p; }
  if (typeof z.mgrs === "string") { const p = posOf(z.mgrs); if (p) return p; }
  const verts = z.polygon || z.vertices || z.points;
  if (Array.isArray(verts) && verts.length) {
    const pts = verts.map(posOf).filter(Boolean);
    if (pts.length) {
      // среднее в локальных смещениях относительно первой вершины
      let e = 0; let n = 0;
      for (const p of pts.slice(1)) {
        const d = dist(pts[0], p);
        const az = azimuthDeg(pts[0], p) * Math.PI / 180;
        e += Math.sin(az) * d; n += Math.cos(az) * d;
      }
      return offsetPoint(pts[0], e / pts.length, n / pts.length);
    }
  }
  return posOf(z);
}

function objectiveView(z, i) {
  const center = zoneCenter(z);
  return {
    id: z.id ?? "obj_" + (i + 1),
    name: z.name ?? z.labelRu ?? z.id ?? "Цель " + (i + 1),
    shape: z.shape ?? (z.polygon ? "polygon" : "circle"),
    center,
    radiusM: typeof z.radiusM === "number" ? z.radiusM : (typeof z.radius === "number" ? z.radius : null),
    polygon: Array.isArray(z.polygon) ? deepClone(z.polygon) : null,
    isKeyTerrain: z.isKeyTerrain === true,
    priority: typeof z.priority === "number" ? z.priority : (typeof z.pointsPerTurn === "number" ? z.pointsPerTurn : 10),
    stage: z.stage ?? null,
    holder: z.holder ?? z.capturedBy ?? z.controlledBy ?? null,
    raw: deepClone(z),
  };
}

function collectObjectives(state, options) {
  const cands = [];
  const add = (arr) => { if (Array.isArray(arr)) for (const z of arr) if (z && typeof z === "object") cands.push(z); };
  add(options?.objectives);
  if (options?.objectives && !Array.isArray(options.objectives) && Array.isArray(options.objectives.objectiveZones)) add(options.objectives.objectiveZones);
  add(state?.objectives);
  add(state?.keyTerrain);
  add(state?.keyTerrainZones);
  add(state?.objectiveZones);
  for (const cfg of [state?.doctrine, state?.doctrineConfig, state?.scenario?.doctrine, state?.victory?.doctrine]) {
    if (cfg && typeof cfg === "object") {
      if (Array.isArray(cfg.keyTerrainZones) && cfg.keyTerrainZones.length) add(cfg.keyTerrainZones);
      else add(cfg.objectiveZones);
    }
  }
  if (!cands.length && state?.scenario && typeof state.scenario === "object") {
    add(state.scenario.objectives);
    add(state.scenario.keyTerrain);
  }
  // Публичная геометрия сценария: если цели не заданы явно, берём ключевую местность
  // профиля района операции по умолчанию (или цели доктрины по умолчанию) из src/victory.js.
  const poligon = state?.mode === "poligon" || Boolean(state?.sideTasks) || Boolean(state?.sandboxSetup);
  if (!cands.length && !poligon && options?.useDefaultObjectives !== false) {
    try {
      const cfg = state?.doctrine && typeof state.doctrine === "object" && Array.isArray(state.doctrine.objectiveZones)
        ? state.doctrine
        : applyAoProfile(buildDoctrineBattleConfig({ aoProfile: ENGINE_AREA_DEFAULTS.defaultAoProfileId }), ENGINE_AREA_DEFAULTS.defaultAoProfileId);
      if (Array.isArray(cfg.keyTerrainZones) && cfg.keyTerrainZones.length) add(cfg.keyTerrainZones);
      else add(cfg.objectiveZones);
    } catch { /* без целей */ }
  }
  const seen = new Set();
  const out = [];
  cands.forEach((z, i) => {
    const o = objectiveView(z, i);
    if (!o.center) return;
    const key = String(o.id);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(o);
  });
  return out;
}

function aoOf(state, options) {
  const ao = options?.ao ?? state?.ao ?? state?.doctrine?.ao ?? state?.scenario?.ao ?? null;
  if (!ao) return null;
  const center = posOf(ao.center ?? ao.centerPoint ?? ao);
  if (!center) return null;
  return { center, radiusM: typeof ao.radiusM === "number" ? ao.radiusM : 5000 };
}

function sceneGeometry(state) {
  const sc = state?.scene && typeof state.scene === "object" ? state.scene : {};
  const out = {};
  for (const k of ["buildings", "fences", "rivers", "crossings", "railways", "coverAreas", "coverLines", "forests", "obstacles", "losObstacles"]) {
    if (Array.isArray(sc[k])) out[k] = deepClone(sc[k]);
  }
  if (Array.isArray(state?.obstacles)) out.obstacles = [...(out.obstacles || []), ...deepClone(state.obstacles)];
  if (Array.isArray(state?.losObstacles)) out.losObstacles = [...(out.losObstacles || []), ...deepClone(state.losObstacles)];
  return out;
}

function buildViewFromState(state, side, options) {
  const g = sideGroup(side);
  const units = Array.isArray(state?.units) ? state.units.filter(Boolean) : [];
  const friendly = units.filter((u) => sideGroup(u.side) === g);
  const friendlyIds = new Set(friendly.map((u) => u.id));
  const spotted = new Set();
  for (const u of friendly) for (const id of spottedIdsOf(u)) spotted.add(id);
  const intelContacts = intelContactsFor(state?.intel, side);
  const intelById = new Map();
  for (const c of intelContacts) {
    const id = c.unitId ?? c.targetId ?? c.id;
    if (id !== undefined && id !== null && !intelById.has(id)) intelById.set(id, c);
  }
  const detected = [];
  const used = new Set();
  for (const e of units) {
    if (sideGroup(e.side) === g) continue;
    if (!unitAlive(e)) continue;
    const ok = spotted.has(e.id) || detectedBySide(e, side, friendlyIds) || intelById.has(e.id);
    if (!ok) continue;
    detected.push(contactView(e, intelById.get(e.id) ?? null, side));
    used.add(e.id);
  }
  // Контакты разведки, для которых нет (или уже нет) подразделения в state — последнее известное положение.
  for (const [id, c] of intelById) {
    if (used.has(id)) continue;
    if (friendlyIds.has(id)) continue;
    if (c.side !== undefined && sideGroup(c.side) === g) continue;
    const cv = contactView(null, c, side);
    if (!cv.position) continue;
    detected.push(cv);
  }
  detected.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return {
    friendlyUnits: friendly.filter(unitAlive).map(friendlyView),
    detectedEnemies: detected,
    hq: [
      ...(Array.isArray(state?.hq) ? state.hq.filter((h) => h && sideGroup(h.side) === g) : []),
      ...friendly.filter((u) => u.isHq && unitAlive(u)),
    ].map((h) => ({ id: h.id ?? null, position: unitPos(h) })).filter((h) => h.position),
  };
}

function normalizeExternalView(view, state, side, options) {
  const g = sideGroup(side);
  const friendlySrc = view.friendlyUnits ?? view.ownUnits ?? view.friendlies ?? null;
  let friendlyUnits;
  if (Array.isArray(friendlySrc)) {
    friendlyUnits = friendlySrc.filter((u) => u && (u.side === undefined || sideGroup(u.side) === g)).map((u) => (u.status && u.status.readyCount !== undefined ? deepClone(u) : friendlyView(u)));
  } else if (Array.isArray(view.units)) {
    friendlyUnits = view.units.filter((u) => u && sideGroup(u.side) === g && unitAlive(u)).map(friendlyView);
  } else {
    friendlyUnits = buildViewFromState(state, side, options).friendlyUnits;
  }
  const enemySrc = view.detectedEnemies ?? view.contacts ?? view.visibleEnemies ?? view.knownEnemies ?? null;
  let detectedEnemies = [];
  if (Array.isArray(enemySrc)) {
    detectedEnemies = enemySrc.filter((c) => c && contactConfirmed(c, side) && (c.side === undefined || sideGroup(c.side) !== g)).map((c) => contactView(null, c, side)).filter((c) => c.position);
  } else if (Array.isArray(view.units)) {
    // Представление в форме состояния: применяем те же правила честности.
    detectedEnemies = buildViewFromState({ units: view.units, intel: view.intel }, side, options).detectedEnemies;
  }
  detectedEnemies.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const hq = Array.isArray(view.hq) ? view.hq.map((h) => ({ id: h.id ?? null, position: unitPos(h) })).filter((h) => h.position) : buildViewFromState(state, side, options).hq;
  return { friendlyUnits, detectedEnemies, hq };
}

/**
 * Честное представление стороны: свои подразделения полностью, противник — только обнаруженные контакты.
 * options.view — готовое представление (будущий src/fow_istar.js); тогда скрытые юниты state не читаются.
 */
const firingContext = new WeakMap();

function detachedShooterUnit(u, viewUnit) {
  const src = u ?? viewUnit;
  if (!src) return null;
  const copyCombat = (c) => {
    if (!c || typeof c !== "object") return c;
    const out = { ...c };
    if (c.ammo && typeof c.ammo === "object") out.ammo = { ...c.ammo };
    if (c.ammoByWeapon && typeof c.ammoByWeapon === "object") out.ammoByWeapon = { ...c.ammoByWeapon };
    return out;
  };
  const out = { ...src };
  if (src.combat !== undefined) out.combat = copyCombat(src.combat);
  out.soldiers = (src.soldiers || []).filter(Boolean).map((x) => {
    const c = { ...x };
    if (x.combat !== undefined) c.combat = copyCombat(x.combat);
    return c;
  });
  if (!(out.position && typeof out.position.lat === "number" && typeof out.position.lon === "number")) {
    out.position = unitPos(out) ?? posOf(viewUnit?.position) ?? out.position;
  }
  return out;
}

function fireAllowedByKnowledge(view, unit, enemy) {
  if (!enemy || enemy.knownDestroyed === true || contactObservedDestroyed(enemy)) return false;
  const fc = firingContext.get(view);
  if (fc?.destroyed.has(String(enemy.id))) return false;
  if (!fc) return dist(unit.position, enemy.position) <= (unit.status?.maxRangeM ?? 0);
  const key = String(unit.id);
  if (!fc.shooters.has(key)) {
    const raw = (fc.state?.units || []).find((u) => u && String(u.id) === key && sideGroup(u.side) === view.side);
    fc.shooters.set(key, detachedShooterUnit(raw, unit));
  }
  const shooter = fc.shooters.get(key);
  // Только известное положение цели; фактическое состояние противника не читается.
  return squadWeaponRangeCheck(shooter, { id: enemy.id, side: enemy.side, position: posOf(enemy.position) });
}

export function viewFor(state, side = "rf", options = {}) {
  const g = sideGroup(side) ?? side;
  const base = options && options.view && typeof options.view === "object"
    ? normalizeExternalView(options.view, state, g, options)
    : buildViewFromState(state || {}, g, options);
  const objectives = collectObjectives(state || {}, options || {});
  const viewObjectives = options?.view && Array.isArray(options.view.objectives) && options.view.objectives.length
    ? options.view.objectives.map(objectiveView).filter((o) => o.center)
    : objectives;
  const destroyed = deliveredBdaDestroyed(state, g);
  for (const id of viewBdaDestroyed(options?.view)) destroyed.add(id);
  if (destroyed.size) {
    for (const e of base.detectedEnemies) {
      if (destroyed.has(String(e.id))) e.knownDestroyed = true;
    }
  }
  const ao = aoOf(state, options);
  const scene = sceneGeometry(state || {});
  const result = deepClone({
    version: AI_COMMANDER_VERSION,
    side: g,
    turn: state?.turn ?? 1,
    simTimeMin: state?.simTimeMin ?? 0,
    clock: state?.clock ?? null,
    season: state?.season ?? "summer",
    playerSide: sideGroup(state?.playerSide ?? "zsu"),
    ao,
    bounds: state?.bounds ? deepClone(state.bounds) : (ao ? { center: ao.center, radiusM: ao.radiusM } : null),
    friendlyUnits: base.friendlyUnits,
    detectedEnemies: base.detectedEnemies,
    hq: base.hq,
    objectives: viewObjectives,
    keyTerrain: viewObjectives.filter((o) => o.isKeyTerrain),
    terrain: state?.terrain ? deepClone(state.terrain) : null,
    scene,
    obstacles: [...(scene.obstacles || []), ...(scene.losObstacles || []), ...(scene.buildings || [])],
  });
  firingContext.set(result, { state, destroyed, shooters: new Map() });
  return result;
}

// ------------------------------------------------------------------ маршруты и LOS

function losContext(view) {
  const ctx = { scene: view.scene || {} };
  if (Array.isArray(view.scene?.obstacles)) ctx.obstacles = view.scene.obstacles;
  if (Array.isArray(view.scene?.losObstacles)) ctx.losObstacles = view.scene.losObstacles;
  if (view.terrain !== null && view.terrain !== undefined) ctx.terrain = view.terrain;
  return ctx;
}

function losBetween(view, a, b, target) {
  if (!a || !b) return false;
  try {
    const r = checkShooterLos(a, b, null, target || null, losContext(view), {});
    return Boolean(r.hasLOS);
  } catch {
    return true;
  }
}

function pathScene(view) {
  const sc = view.scene || {};
  const out = {};
  for (const k of ["buildings", "fences", "rivers", "crossings", "railways", "coverAreas", "coverLines"]) if (Array.isArray(sc[k])) out[k] = sc[k];
  return out;
}

function profileFor(unit) {
  return vehicleProfileOf(unit) ?? "soldier";
}

function pathLength(points) {
  let t = 0;
  for (let i = 1; i < points.length; i++) t += dist(points[i - 1], points[i]);
  return t;
}

/** Непрерывный маршрут от позиции подразделения к цели; при неудаче пробует соседние точки. */
function planRoute(view, unit, goal, maneuverMode) {
  if (!unit.position || !goal) return null;
  const attempts = [goal];
  for (const r of [15, 30, 60]) for (const az of [0, 90, 180, 270, 45, 135, 225, 315]) attempts.push(pointAlong(goal, az, r));
  const fc = roadContextOf(view);
  const be = fc ? battleTerrainOf(fc.state) : null;
  const pref = be ? roadPreferenceFor(fc.state, view, unit, genericAttacker(fc.state, view.side, maneuverMode)) : null;
  const env = pathScene(view);
  let terrainEnv = null;
  if (be) {
    terrainEnv = { ...env };
    if (be.elevationAt) terrainEnv.elevationAt = be.elevationAt;
    terrainEnv.roadSegments = be.roadSegments;
    if (pref?.preferRoads) terrainEnv.preferRoads = true;
    if (pref?.avoidRoads) { terrainEnv.avoidRoads = true; terrainEnv.preferCover = true; }
  }
  for (const gp of attempts) {
    let res;
    try {
      res = findPath({ start: unit.position, goal: gp, profileId: profileFor(unit), ...(terrainEnv ?? env) });
    } catch {
      res = null;
    }
    if (!res || !res.found || !Array.isArray(res.waypoints) || !res.waypoints.length) continue;
    const points = res.waypoints.map((w) => ({ lat: w.lat, lon: w.lon, mgrs: w.mgrs }));
    const here = unit.position;
    let nextIndex = 0;
    if (points.length && dist(points[0], here) < 0.5) nextIndex = 1;
    const totalM = r1(pathLength([here, ...points.slice(nextIndex)]));
    return {
      waypoints: [{ ...gp }],
      points,
      nextIndex,
      maneuverMode,
      totalM,
      remainingM: totalM,
      etaMin: 0,
      etaTurns: 0,
      assignedTurn: view.turn,
      source: "ai",
      ...(pref ?? {}),
    };
  }
  return null;
}

// ------------------------------------------------------------------ дороги и рельеф боевой местности

/**
 * Боевая местность (createBattleTerrainEnv): state.maneuverEnv, вложенное окружение местности
 * или окружение времени выполнения state.battleTerrainEnv. Нет местности — null, планы не меняются.
 */
function battleTerrainOf(state) {
  if (!state || typeof state !== "object") return null;
  const me = state.maneuverEnv && typeof state.maneuverEnv === "object" ? state.maneuverEnv : null;
  let elevationAt = null;
  let roadSegments = null;
  for (const c of [me, me?.terrainEnv, me?.battleTerrain, me?.battleTerrainEnv, state.battleTerrainEnv, state.battleTerrain, state.terrainEnv]) {
    if (!c || typeof c !== "object") continue;
    if (!elevationAt && typeof c.elevationAt === "function") elevationAt = c.elevationAt;
    if (!roadSegments && Array.isArray(c.roadSegments)) roadSegments = c.roadSegments;
  }
  if (!elevationAt && !roadSegments) return null;
  return { elevationAt, roadSegments: roadSegments ?? [] };
}

function roadContextOf(view) {
  const fc = firingContext.get(view);
  return fc ?? null;
}

function genericAttackAreas(state, g, view) {
  const fc = firingContext.get(view);
  if (fc && Object.prototype.hasOwnProperty.call(fc, "roadArea")) return fc.roadArea ? [fc.roadArea] : [];
  if (fc?.roadGenericAreas) return fc.roadGenericAreas;
  const areas = [];
  const st = state?.sideTasks?.[g];
  if (state?.mode === "poligon" || st) {
    const task = st ?? { type: "attack" };
    const a = poligonTaskArea(state, g, task, view);
    if (a && a.id !== "own_positions") areas.push(a);
  } else {
    for (const o of view.objectives || []) {
      if (!o) continue;
      const a = areaFromObjective(o, "objective");
      if (a) areas.push(a);
    }
  }
  if (fc) fc.roadGenericAreas = areas;
  return areas;
}

/**
 * Дороги — для техники при выдвижении к рубежу перехода в атаку и при перегруппировке.
 * Наступающий у зоны контакта (Known противник или АО ближе roadAvoidNearContactM) выбирает укрытия.
 */
function roadPreferenceFor(state, view, unit, attacker) {
  const be = battleTerrainOf(state);
  if (!be || !unit?.position) return null;
  const vehicle = Boolean(vehicleProfileOf(unit));
  const nearM = AI_TASK_RULES.roadAvoidNearContactM;
  if (attacker) {
    let near = knownContacts(view).some((e) => e.knownDestroyed !== true && dist(unit.position, e.position) <= nearM);
    if (!near) {
      for (const a of genericAttackAreas(state, view.side, view)) {
        if (distanceToTaskArea(unit.position, a) <= nearM) { near = true; break; }
      }
    }
    if (near) return { preferRoads: false, avoidRoads: true };
  }
  return vehicle && be.roadSegments.length ? { preferRoads: true, avoidRoads: false } : null;
}

function genericAttacker(state, side, mode = null) {
  if (mode === "withdraw") return false;
  const t = state?.sideTasks?.[side];
  if (t) return t.type === "attack";
  return true;
}

/** Помечает маршруты подсказкой для фазы движения; путь строится один раз, в фазе движения. */
function tagRoadPreferences(state, g, view, orders, attacker) {
  const be = battleTerrainOf(state);
  if (!be) return;
  const byId = new Map((view.friendlyUnits || []).filter(Boolean).map((u) => [String(u.id), u]));
  for (const o of orders || []) {
    if (!o || !o.route || typeof o.route !== "object" || Array.isArray(o.route)) continue;
    const unit = byId.get(String(o.unitId));
    const mode = o.maneuverMode ?? o.route.maneuverMode;
    const pref = roadPreferenceFor(state, view, unit, attacker && mode !== "withdraw");
    const route = o.route;
    const changed = Boolean(route.preferRoads) !== Boolean(pref?.preferRoads) || Boolean(route.avoidRoads) !== Boolean(pref?.avoidRoads);
    if (pref?.avoidRoads && route.maneuverRoute && changed && (route.preferRoads || route.taskGoal)) {
      // Вход в зону контакта: оставшийся путь построит фаза движения уже с учётом укрытий.
      const rest = Array.isArray(route.waypoints) ? route.waypoints.slice(route.waypointsReached ?? 0) : [];
      const goal = route.taskGoal ?? rest[rest.length - 1] ?? routeGoal(route);
      if (goal) {
        route.waypoints = rest.length ? rest : [deepClone(goal)];
        route.waypointsReached = 0;
        delete route.maneuverRoute;
        route.points = [];
        route.nextIndex = 0;
      }
    }
    delete route.preferRoads;
    delete route.avoidRoads;
    if (pref) {
      route.preferRoads = pref.preferRoads;
      route.avoidRoads = pref.avoidRoads;
    }
  }
}

// ------------------------------------------------------------------ вспомогательное

function zoneGeom(o) {
  if (o.polygon && o.polygon.length >= 3) return { polygon: o.polygon };
  if (o.center && o.radiusM) return { center: o.center, radiusM: o.radiusM };
  return o.raw ?? null;
}

function insideObjective(pos, o) {
  const z = zoneGeom(o);
  if (!z || !pos) return false;
  try { return isPointInZone(pos, z); } catch { return dist(pos, o.center) <= (o.radiusM ?? 300); }
}

function distToObjective(pos, o) {
  const z = zoneGeom(o);
  if (!z || !pos) return Infinity;
  try { return distanceToZoneM(pos, z); } catch { return Math.max(0, dist(pos, o.center) - (o.radiusM ?? 0)); }
}

function isRecon(u) { return u.role === "recon"; }
function isArmored(u) { return u.role === "tank" || u.role === "vehicle" || Boolean(u.vehicleProfileId); }
function isManeuver(u) { return ["infantry", "recon", "tank", "vehicle"].includes(u.role); }

function seedFor(state, side, options) {
  if (options && options.seed !== undefined) return hashSeed(options.seed);
  const base = state?.seed ?? 1;
  return hashSeed(String(base) + "|" + String(side) + "|" + String(state?.turn ?? 1) + "|ai");
}

function nearestOf(pos, list) {
  let best = null;
  for (const x of list) {
    const p = x.position;
    if (!p) continue;
    const d = dist(pos, p);
    if (!best || d < best.d - 1e-9) best = { x, d };
  }
  return best;
}

function centroid(list) {
  const pts = list.map((u) => u.position).filter(Boolean);
  if (!pts.length) return null;
  let e = 0; let n = 0;
  for (const p of pts.slice(1)) {
    const d = dist(pts[0], p);
    const az = azimuthDeg(pts[0], p) * Math.PI / 180;
    e += Math.sin(az) * d; n += Math.cos(az) * d;
  }
  return offsetPoint(pts[0], e / pts.length, n / pts.length);
}

// ------------------------------------------------------------------ планирование

function scoreTarget(view, unit, enemy) {
  const d = dist(unit.position, enemy.position);
  const los = losBetween(view, unit.position, enemy.position, enemy);
  const st = unit.status;
  const inRange = fireAllowedByKnowledge(view, unit, enemy);
  const inEffective = d <= st.effectiveRangeM;
  let score = 0;
  if (los && inRange) score += 1000;
  else if (los) score += 300;
  else if (inRange) score += 100;
  score += (enemy.threat ?? 1) * 25;
  if (inEffective) score += 40;
  score -= d / 20;
  if ((enemy.threat ?? 1) >= 3 && st.hasAntiArmor) score += 60;
  // Близость к ключевой местности повышает приоритет цели.
  let nearObj = Infinity;
  for (const o of view.objectives) nearObj = Math.min(nearObj, dist(enemy.position, o.center));
  if (Number.isFinite(nearObj)) score += Math.max(0, 30 - nearObj / 100);
  if (enemy.cover && enemy.cover !== "open") score -= 10;
  if (typeof enemy.suppression === "number" && enemy.suppression >= 50) score -= 15;
  return { enemy, d, los, inRange, score: r2(score) };
}

function flankPoint(unit, target, index) {
  const az = azimuthDeg(unit.position, target.position);
  const sign = index % 2 === 0 ? 1 : -1;
  const d = dist(unit.position, target.position);
  const off = Math.min(AI_DOCTRINE.flankOffsetM, Math.max(120, d * 0.6));
  // точка сбоку от цели, на дистанции эффективного огня
  const side = pointAlong(target.position, az + 180 + sign * 70, Math.max(150, Math.min(d, unit.status.effectiveRangeM || 300)));
  void off;
  return side;
}

function fallbackPoint(view, unit, threat) {
  const from = unit.position;
  let awayAz;
  if (threat) {
    awayAz = (azimuthDeg(from, threat.position) + 180) % 360;
  } else if (view.hq.length) {
    awayAz = azimuthDeg(from, view.hq[0].position);
    if (dist(from, view.hq[0].position) < 50) awayAz = (awayAz + 180) % 360;
  } else {
    const c = centroid(view.friendlyUnits) ?? from;
    const objs = view.objectives;
    if (objs.length) awayAz = (azimuthDeg(objs[0].center, from) ) % 360;
    else awayAz = azimuthDeg(c, from) || 180;
    if (objs.length && dist(objs[0].center, from) < 30) awayAz = 180;
  }
  if (threat && view.hq.length) {
    // если КП находится примерно в тылу — отходим к нему
    const hqAz = azimuthDeg(from, view.hq[0].position);
    let diff = Math.abs(hqAz - awayAz) % 360;
    if (diff > 180) diff = 360 - diff;
    if (diff <= 60 && dist(from, view.hq[0].position) > 80) return { point: view.hq[0].position, az: hqAz, toHq: true };
  }
  return { point: pointAlong(from, awayAz, AI_DOCTRINE.withdrawDistanceM), az: awayAz, toHq: false };
}

function chooseObjective(view, unit, side) {
  const objs = view.objectives;
  if (!objs.length) return null;
  const g = sideGroup(side);
  const scored = objs.map((o) => {
    const inside = view.friendlyUnits.filter((f) => f.position && insideObjective(f.position, o)).length;
    const enemyInside = view.detectedEnemies.filter((e) => e.position && insideObjective(e.position, o)).length;
    const heldByUs = o.holder !== null && o.holder !== undefined && sideGroup(o.holder) === g && enemyInside === 0;
    const d = dist(unit.position, o.center);
    let score = (o.priority ?? 10) * 10 + (o.isKeyTerrain ? 150 : 0);
    if (heldByUs && inside === 0) score -= 80;
    if (enemyInside) score += 60;
    score -= d / 50;
    score -= inside * 25;
    return { o, score, d };
  });
  scored.sort((a, b) => (b.score - a.score) || String(a.o.id).localeCompare(String(b.o.id)));
  return scored[0]?.o ?? null;
}

function sectorFacing(from, to, labelRu) {
  const az = from && to && dist(from, to) > 1 ? azimuthDeg(from, to) : 0;
  return { azimuthDeg: r1(az), widthDeg: AI_DOCTRINE.defensiveSectorWidthDeg, labelRu: labelRu ?? "сектор обороны" };
}


// ------------------------------------------------------------------ задача стороны в режиме «Полигон»

function hasAreaPolygon(area) {
  return Array.isArray(area?.polygon) && area.polygon.length >= 3;
}

function localEN(origin, q) {
  const d = dist(origin, q);
  if (!Number.isFinite(d) || d < 1e-6) return { e: 0, n: 0 };
  const az = azimuthDeg(origin, q) * Math.PI / 180;
  return { e: Math.sin(az) * d, n: Math.cos(az) * d };
}

function polygonNearestBoundary(p, polygon) {
  const pts = polygon.map((q) => localEN(p, q));
  let best = { e: 0, n: 0, d: Infinity };
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[j];
    const b = pts[i];
    const de = b.e - a.e;
    const dn = b.n - a.n;
    const len2 = de * de + dn * dn;
    const t = len2 > 0 ? clamp(-(a.e * de + a.n * dn) / len2, 0, 1) : 0;
    const e = a.e + de * t;
    const n = a.n + dn * t;
    const d = Math.hypot(e, n);
    if (d < best.d) best = { e, n, d };
  }
  return best;
}

/** Точка в районе задачи: многоугольник, если задан; иначе круг центр + радиус. */
function insideTaskArea(p, area) {
  if (!p || !area) return false;
  if (hasAreaPolygon(area)) {
    return pointInRing(p, area.polygon) || polygonNearestBoundary(p, area.polygon).d <= 0.5;
  }
  return dist(p, area.center) <= (area.radiusM ?? 300);
}

function distanceToTaskArea(p, area) {
  if (!p || !area) return Infinity;
  if (!hasAreaPolygon(area)) return Math.max(0, dist(p, area.center) - (area.radiusM ?? 300));
  return insideTaskArea(p, area) ? 0 : polygonNearestBoundary(p, area.polygon).d;
}

function clampToPolygon(p, polygon, center = null) {
  if (!p) return p;
  if (pointInRing(p, polygon)) return p;
  const b = polygonNearestBoundary(p, polygon);
  const edge = offsetPoint(p, b.e, b.n);
  if (b.d <= 0.5) return edge;
  // Сдвиг внутрь, чтобы цель не лежала на самой границе.
  const inset = AI_TASK_RULES.slotNudgeM ?? 20;
  const candidates = [];
  if (center && pointInRing(center, polygon)) {
    candidates.push(pointAlong(edge, azimuthDeg(edge, center), Math.min(inset, dist(edge, center))));
    candidates.push(center);
  }
  const inward = Math.atan2(b.e, b.n) * 180 / Math.PI;
  candidates.unshift(pointAlong(edge, inward, Math.min(inset, 5)));
  for (const c of candidates) if (c && pointInRing(c, polygon)) return c;
  return edge;
}

function normalizeTaskArea(a, fallbackId, defR, related = null) {
  if (!a || typeof a !== "object") return null;
  let src = a;
  if (!hasAreaPolygon(a) && related && hasAreaPolygon(related)) src = { ...a, polygon: related.polygon };
  let polygon = null;
  if (hasAreaPolygon(src)) {
    const pts = src.polygon.map(posOf);
    if (pts.every(Boolean)) polygon = pts;
  }
  let center = posOf(a.center ?? (polygon ? null : a));
  if (!center && polygon) center = zoneCenter({ polygon });
  if (!center) return null;
  if (polygon && !pointInRing(center, polygon)) {
    const avg = zoneCenter({ polygon });
    center = avg && pointInRing(avg, polygon) ? avg : clampToPolygon(center, polygon);
  }
  const out = {
    id: a.id ?? fallbackId ?? "task_area",
    name: a.name ?? a.nameRu ?? "район задачи",
    center,
    radiusM: typeof a.radiusM === "number" && a.radiusM > 0 ? a.radiusM : defR,
  };
  if (polygon) {
    out.polygon = polygon;
    if (src.ownerSide !== undefined || related?.ownerSide !== undefined) out.ownerSide = src.ownerSide ?? related.ownerSide;
    if (src.kind !== undefined || related?.kind !== undefined) out.kind = src.kind ?? related.kind;
  }
  return out;
}

function taskAreaOf(state, side, task, view) {
  const defR = AI_TASK_RULES.defaultAreaRadiusM ?? 300;
  const pools = [];
  const add = (a) => { if (a && typeof a === "object") pools.push(a); };
  const st = state?.sideTasks?.[side];
  add(st?.area);
  add(state?.objectivesBySide?.[side]);
  add(state?.scenario?.objectivesBySide?.[side]);
  for (const bag of [state?.defensiveAreas, state?.scenario?.defensiveAreas]) {
    if (bag && typeof bag === "object") add(bag[side]);
  }
  const defaultPools = [];
  if (st?.area) defaultPools.push(st.area);
  const same = (id) => pools.find((a) => id !== undefined && id !== null && String(a.id) === String(id) && hasAreaPolygon(a)) ?? null;

  if (task?.area && typeof task.area === "object") {
    const id = task.area.id ?? task.areaId;
    const related = hasAreaPolygon(task.area) ? null : same(id);
    const norm = normalizeTaskArea(task.area, task.areaId ?? "task_area", defR, related);
    if (norm) {
      norm.id = task.area.id ?? task.areaId ?? "task_area";
      return norm;
    }
  }
  if (task?.areaId) {
    for (const a of pools) {
      if (a && String(a.id) === String(task.areaId)) {
        const norm = normalizeTaskArea(a, "task_area", defR);
        if (norm) return norm;
      }
    }
    for (const a of defaultPools) {
      if (a && String(a.id) === String(task.areaId)) {
        const norm = normalizeTaskArea(a, "task_area", defR);
        if (norm) return norm;
      }
    }
  }
  const sideObjective = state?.objectivesBySide?.[side] ?? state?.scenario?.objectivesBySide?.[side];
  if (!st?.area && sideObjective) {
    const norm = normalizeTaskArea(sideObjective, "task_area", defR);
    if (norm) return norm;
  }
  for (const a of defaultPools) {
    const norm = normalizeTaskArea(a, "task_area", defR);
    if (norm) return norm;
  }
  if (view.ao?.center) {
    const cap = AI_TASK_RULES.aoFallbackRadiusM ?? 400;
    return { id: "ao", name: "центр района операции", center: view.ao.center, radiusM: Math.min(cap, view.ao.radiusM ?? cap) };
  }
  const own = view.friendlyUnits.filter((u) => u.position);
  const c = centroid(own);
  if (c) return { id: "own_positions", name: "свои позиции", center: c, radiusM: defR };
  return null;
}

function pointInRing(p, ring) {
  if (!p || !Array.isArray(ring) || ring.length < 3) return false;
  const pts = ring.map(posOf).filter(Boolean);
  if (pts.length < 3) return false;
  // локальная проверка в метрах относительно первой вершины
  const loc = (q) => {
    const d = dist(pts[0], q);
    const az = azimuthDeg(pts[0], q) * Math.PI / 180;
    return { x: Math.sin(az) * d, y: Math.cos(az) * d };
  };
  const P = loc(p);
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = loc(pts[i]);
    const b = loc(pts[j]);
    if ((a.y > P.y) !== (b.y > P.y) && P.x < ((b.x - a.x) * (P.y - a.y)) / ((b.y - a.y) || 1e-9) + a.x) inside = !inside;
  }
  return inside;
}

function slotBlocked(scene, p) {
  if (!scene) return false;
  for (const b of scene.buildings || []) if (pointInRing(p, b?.polygon ?? b?.points ?? b)) return true;
  for (const w of scene.rivers || []) if (pointInRing(p, w?.polygon ?? w?.points ?? w)) return true;
  return false;
}

/** Места, разнесённые по району: сетка, порядок — по углу от центра, затем по удалению. */
function taskSlotPool(area, scene) {
  const spacing = AI_TASK_RULES.slotSpacingM ?? 55;
  const radius = Math.max(spacing, (area.radiusM ?? 300) * (AI_TASK_RULES.slotRadiusFraction ?? 0.8));
  const cells = [];
  const n = Math.ceil(radius / spacing);
  const poly = hasAreaPolygon(area);
  let i0 = -n; let i1 = n; let j0 = -n; let j1 = n;
  if (poly) {
    const loc = area.polygon.map((q) => localEN(area.center, q));
    i0 = Math.floor(Math.min(...loc.map((q) => q.e)) / spacing);
    i1 = Math.ceil(Math.max(...loc.map((q) => q.e)) / spacing);
    j0 = Math.floor(Math.min(...loc.map((q) => q.n)) / spacing);
    j1 = Math.ceil(Math.max(...loc.map((q) => q.n)) / spacing);
  }
  for (let i = i0; i <= i1; i++) {
    for (let j = j0; j <= j1; j++) {
      const e = i * spacing;
      const nn = j * spacing;
      const d = Math.hypot(e, nn);
      const inside = poly ? pointInRing(offsetPoint(area.center, e, nn), area.polygon) : d <= radius;
      if (inside) cells.push({ e, n: nn, d, ang: (Math.atan2(e, nn) * 180 / Math.PI + 360) % 360 });
    }
  }
  // Разнос: сначала внешнее кольцо, затем внутренние, по углу.
  cells.sort((a, b) => (Math.round(b.d / spacing) - Math.round(a.d / spacing)) || (a.ang - b.ang) || (a.e - b.e));
  const out = [];
  for (const c of cells) {
    let p = offsetPoint(area.center, c.e, c.n);
    if (slotBlocked(scene, p)) {
      const nudge = AI_TASK_RULES.slotNudgeM ?? 20;
      let alt = null;
      for (const az of [0, 90, 180, 270]) {
        const q = pointAlong(p, az, nudge);
        if (!slotBlocked(scene, q) && insideTaskArea(q, area)) { alt = q; break; }
      }
      if (!alt) continue;
      p = alt;
    }
    out.push(p);
  }
  if (!out.length) out.push(area.center);
  return out;
}

function hashId(id) {
  let h = 2166136261;
  const s = String(id);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/**
 * Устойчивое назначение мест: сохранённое на отряде место (unit.aiTaskSlot) сохраняется,
 * остальные получают место по хэшу id с детерминированным разрешением коллизий.
 */
function assignTaskSlots(state, area, units, scene) {
  const pool = taskSlotPool(area, scene);
  const taken = new Set();
  const result = new Map();
  const rawById = new Map((state?.units || []).filter(Boolean).map((u) => [String(u.id), u]));
  const pending = [];
  for (const u of units) {
    const saved = rawById.get(String(u.id))?.aiTaskSlot;
    if (saved && String(saved.areaId) === String(area.id) && Number.isInteger(saved.index) && saved.index >= 0 && saved.index < pool.length && !taken.has(saved.index)) {
      taken.add(saved.index);
      result.set(u.id, { index: saved.index, point: pool[saved.index] });
    } else pending.push(u);
  }
  for (const u of pending) {
    let idx = hashId(u.id) % pool.length;
    let guard = 0;
    while (taken.has(idx) && guard < pool.length) { idx = (idx + 1) % pool.length; guard++; }
    if (guard >= pool.length) {
      // Мест меньше, чем отрядов: повтор внутри района со смещением, без выхода за границу.
      const base = pool[hashId(u.id) % pool.length];
      const k = Math.floor(pending.indexOf(u) / pool.length) + 1;
      const toward = pointAlong(base, azimuthDeg(base, area.center), Math.min(AI_TASK_RULES.slotNudgeM ?? 20, dist(base, area.center)) * Math.min(1, k / 4));
      result.set(u.id, { index: hashId(u.id) % pool.length, point: toward });
      continue;
    }
    taken.add(idx);
    result.set(u.id, { index: idx, point: pool[idx] });
  }
  return result;
}

function routeGoal(route) {
  if (!route || typeof route !== "object") return null;
  const w = Array.isArray(route.waypoints) && route.waypoints.length ? route.waypoints[route.waypoints.length - 1] : null;
  const p = Array.isArray(route.points) && route.points.length ? route.points[route.points.length - 1] : null;
  return posOf(w) ?? posOf(p);
}

function rawUnitOf(state, id) {
  return (state?.units || []).find((u) => u && String(u.id) === String(id)) ?? null;
}

function rawRoleOf(state, unit) {
  const raw = rawUnitOf(state, unit.id);
  return String(raw?.structureRole ?? raw?.role ?? unit.role ?? "").toLowerCase();
}

function isSupportRole(role) {
  const list = Array.isArray(AI_TASK_RULES.supportRoles) ? AI_TASK_RULES.supportRoles : [];
  return list.some((r) => role === r || role.startsWith(r + "_")) || /штаб|мином|тыл|медиц|связ/.test(role);
}

/** Устойчивое направление тыла стороны: по сектору развёртывания, иначе от района к своим. */
function taskRearBearing(state, unit, area, ownCentroid) {
  const raw = rawUnitOf(state, unit.id);
  const saved = raw?.aiTaskSlot;
  if (saved && String(saved.areaId) === String(area.id) && Number.isFinite(saved.rearDeg)) return saved.rearDeg;
  if (raw && Number.isFinite(raw.sectorBearingDeg)) return (raw.sectorBearingDeg + 180) % 360;
  if (ownCentroid && dist(ownCentroid, area.center) > 30) return azimuthDeg(area.center, ownCentroid);
  return null;
}

function clampInsideArea(p, area) {
  if (hasAreaPolygon(area)) return clampToPolygon(p, area.polygon, area.center);
  const r = (area.radiusM ?? 300) * (AI_TASK_RULES.slotRadiusFraction ?? 0.8);
  return dist(p, area.center) > r ? pointAlong(area.center, azimuthDeg(area.center, p), r) : p;
}

function taskWaypointRoute(goal, mode, turn, extra = {}) {
  return {
    waypoints: [{ lat: goal.lat, lon: goal.lon, mgrs: goal.mgrs }],
    points: [],
    nextIndex: 0,
    maneuverMode: mode,
    assignedTurn: turn,
    source: "ai",
    taskGoal: { lat: goal.lat, lon: goal.lon, mgrs: goal.mgrs },
    ...extra,
  };
}

/** Если прошлый маршрут к той же цели не получил пути, пробуем соседнюю точку (ограниченно). */
function adjustUnreachable(state, unit, goal, area) {
  const raw = rawUnitOf(state, unit.id);
  const r = raw?.route;
  if (!r || !r.taskGoal) return { goal, tries: 0 };
  const prevGoal = posOf(r.taskGoal);
  if (!prevGoal || dist(prevGoal, goal) > (AI_TASK_RULES.reuseRouteGoalM ?? 40) * 3) return { goal, tries: 0 };
  // Путь строится в фазе движения, поэтому неудачей считается только маршрут прошлого хода.
  const failed = (r.maneuverRoute === undefined || r.maneuverRoute === null) && Number.isFinite(r.assignedTurn) && r.assignedTurn < (state?.turn ?? 0);
  const tries = Number.isInteger(r.taskRouteTries) ? r.taskRouteTries : 0;
  if (!failed || tries >= (AI_TASK_RULES.unreachableRetryLimit ?? 4)) return { goal, tries };
  const off = (AI_TASK_RULES.unreachableOffsetM ?? 30) * (tries + 1);
  const az = [0, 90, 180, 270][tries % 4];
  let p = pointAlong(goal, az, off);
  if (area && !insideTaskArea(p, area)) p = pointAlong(goal, (az + 180) % 360, off);
  return { goal: p, tries: tries + 1 };
}

function knownContacts(view) {
  return view.detectedEnemies.filter((e) => e && e.position && e.id !== null && e.id !== undefined);
}

/** Цель огня: только контакты в пределах дальности, LOS проверяется только для них. */
function knownFireTarget(view, unit) {
  const inRange = knownContacts(view).filter((e) => fireAllowedByKnowledge(view, unit, e));
  if (!inRange.length) return null;
  const scored = inRange.map((e) => {
    const d = dist(unit.position, e.position);
    const los = losBetween(view, unit.position, e.position, e);
    return { enemy: e, d, los, score: (los ? 1000 : 0) + (e.threat ?? 1) * 25 - d / 20 };
  }).sort((a, b) => (b.score - a.score) || String(a.enemy.id).localeCompare(String(b.enemy.id)));
  const fireable = scored.find((s) => s.los);
  return fireable ? fireable.enemy : null;
}

function relevantContact(view, unit, area) {
  const nearUnit = AI_TASK_RULES.contactNearUnitM ?? 700;
  const nearArea = AI_TASK_RULES.contactNearAreaM ?? 400;
  let best = null;
  for (const e of knownContacts(view)) {
    const d = dist(unit.position, e.position);
    const da = area ? dist(e.position, area.center) : Infinity;
    const nearAreaContact = area && (hasAreaPolygon(area) ? distanceToTaskArea(e.position, area) <= nearArea : da <= (area.radiusM ?? 300) + nearArea);
    if (d <= nearUnit || nearAreaContact) {
      if (!best || d < best.d) best = { e, d };
    }
  }
  return best;
}

function defenseFacingPoint(state, g, view, unit, area, task, forwardDeg = null) {
  const known = knownContacts(view);
  if (known.length) return nearestOf(unit.position, known).x.position;
  const raw = rawUnitOf(state, unit.id);
  const probe = AI_TASK_RULES.facingProbeM ?? 500;
  if (raw && typeof raw.sectorBearingDeg === "number" && Number.isFinite(raw.sectorBearingDeg)) return pointAlong(unit.position, raw.sectorBearingDeg, probe);
  if (Number.isFinite(forwardDeg)) return pointAlong(unit.position, forwardDeg, probe);
  const own = view.friendlyUnits.filter((u) => u.position);
  const c = centroid(own);
  if (c && dist(c, area.center) > 30) return pointAlong(area.center, azimuthDeg(c, area.center), probe);
  const dep = task?.deploySide === "right" ? 90 : 270;
  return pointAlong(area.center, dep, probe);
}

function initialUnitOf(state, id) {
  if (!Array.isArray(state?.initialUnits)) return null;
  return state.initialUnits.find((u) => u && String(u.id) === String(id)) ?? null;
}

function initialPosOf(state, unit) {
  const raw = rawUnitOf(state, unit.id);
  if (raw?.aiDefenseAnchor) {
    const p = posOf(raw.aiDefenseAnchor);
    if (p) return p;
  }
  if (raw?.aiInitialPos) {
    const p = posOf(raw.aiInitialPos);
    if (p) return p;
  }
  const init = initialUnitOf(state, unit.id);
  if (init) {
    const p = posOf(init.position ?? init);
    if (p) return p;
  }
  return unit.position;
}

function axisProject(pos, origin, forwardDeg) {
  if (!pos || !origin) return { alongM: 0, acrossM: 0 };
  const d = dist(origin, pos);
  if (d < 0.01) return { alongM: 0, acrossM: 0 };
  const az = azimuthDeg(origin, pos);
  const rad = ((az - forwardDeg) * Math.PI) / 180;
  return { alongM: d * Math.cos(rad), acrossM: d * Math.sin(rad) };
}

function axisPoint(origin, forwardDeg, alongM, acrossM) {
  let p = origin;
  if (Math.abs(alongM) >= 0.5) {
    p = pointAlong(p, alongM >= 0 ? forwardDeg : (forwardDeg + 180) % 360, Math.abs(alongM));
  }
  if (Math.abs(acrossM) >= 0.5) {
    p = pointAlong(p, acrossM >= 0 ? (forwardDeg + 90) % 360 : (forwardDeg + 270) % 360, Math.abs(acrossM));
  }
  return p;
}

function clearPoint(scene, p, fallbackCenter, maxRadiusM = Infinity) {
  if (!slotBlocked(scene, p)) return p;
  const nudge = AI_TASK_RULES.slotNudgeM ?? 25;
  for (let step = 1; step <= 4; step++) {
    for (const az of [0, 90, 180, 270, 45, 135, 225, 315]) {
      const q = pointAlong(p, az, nudge * step);
      if (!slotBlocked(scene, q) && (!fallbackCenter || dist(q, fallbackCenter) <= maxRadiusM)) return q;
    }
  }
  return p;
}

function companyKeyOf(raw, unit) {
  const src = String(raw?.parentNodeId ?? raw?.structureNodeId ?? unit?.id ?? "");
  const m = src.match(/(?:^|_)(mr\d+|co\d+|coy\d+|trk\d+|tr\d+)(?:_|$)/i);
  return m ? m[1].toLowerCase() : null;
}

function isReconTaskUnit(state, unit) {
  const role = rawRoleOf(state, unit);
  return role === "recon" || isRecon(unit);
}

function isEngineerTaskUnit(state, unit) {
  const role = rawRoleOf(state, unit);
  return role === "engineer" || role === "engineering" || /сап|инж/.test(role);
}

function isDirectFireSupportUnit(state, unit) {
  const role = rawRoleOf(state, unit);
  return role === "fire_support" || role === "antitank";
}

function hasActiveObstacleForUnit(state, unitId) {
  const eng = state?.engineering;
  if (!eng) return false;
  const id = String(unitId);
  if (Array.isArray(eng.minefields) && eng.minefields.some((m) => m && String(m.placedByUnitId) === id && (m.active || m.ready))) return true;
  if (Array.isArray(eng.obstacles) && eng.obstacles.some((o) => o && String(o.placedByUnitId) === id && (o.active || o.ready))) return true;
  return false;
}

function hasActiveOrDoneFort(state, unitId) {
  const eng = state?.engineering;
  if (!eng || !Array.isArray(eng.fortifications)) return false;
  const id = String(unitId);
  return eng.fortifications.some((f) => f && String(f.unitId) === id && (f.active || f.stage === "overhead_cover"));
}

function pickDefenseObstacle(state, unit, defRules) {
  if (!state?.engineering) return null;
  if (hasActiveObstacleForUnit(state, unit.id)) return null;
  const raw = rawUnitOf(state, unit.id);
  const stock = getEngineeringStock(raw ?? unit);
  const order = Array.isArray(defRules.obstacleOrder) && defRules.obstacleOrder.length
    ? defRules.obstacleOrder
    : ["mines_at", "wire", "mines_ap"];
  const distM = defRules.obstacleDistanceM ?? 35;
  const layout = defRules.obstacleLayout ?? "front";
  const startIdx = hashId(unit.id) % order.length;
  for (let k = 0; k < order.length; k++) {
    const choice = order[(startIdx + k) % order.length];
    if (choice === "mines_at" && stock.atMines >= 10) return { kind: "mines", mineType: "at", layout, distanceM: distM };
    if (choice === "wire" && stock.wireM >= 100) return { kind: "wire", layout, distanceM: distM };
    if (choice === "mines_ap" && stock.apMines >= 20) return { kind: "mines", mineType: "ap", layout, distanceM: distM };
  }
  return null;
}

function shouldDefenderWithdraw(unit, nearestEnemyD, defRules) {
  const w = defRules?.withdraw || {};
  const sup = unit.status?.suppression ?? 0;
  const mor = unit.status?.morale ?? 100;
  const ready = unit.status?.readyRatio ?? 1;
  const severe = unit.status?.severeRatio ?? 0;
  const reasons = [];
  if (sup >= (w.suppression ?? 70)) reasons.push("высокое подавление (" + Math.round(sup) + ")");
  if (mor <= (w.morale ?? 20)) reasons.push("низкий моральный дух (" + Math.round(mor) + ")");
  if (ready <= (w.readyRatio ?? 0.4)) reasons.push("высокие потери (" + Math.round(ready * 100) + "% боеспособных)");
  if (severe >= (w.severeRatio ?? 0.5)) reasons.push("тяжёлые ранения (" + Math.round(severe * 100) + "%)");
  if (Number.isFinite(nearestEnemyD) && nearestEnemyD <= (w.overrunDistanceM ?? 250) && ready <= (w.overrunReadyRatio ?? 0.65)) {
    reasons.push("прорыв противника вплотную (" + Math.round(nearestEnemyD) + " м) при ослаблении подразделения");
  }
  return { withdraw: reasons.length > 0, reasons };
}

function gs0FrontDistance(state, side) {
  const d = state?.sandboxSetup?.sides?.[side]?.distanceFromContactAxisM;
  if (Number.isFinite(d) && d > 0) return d;
  return AI_TASK_RULES.defense?.patrolFrontDistanceM ?? 3000;
}

function boundDistanceM(state, unit, mode, atkRules) {
  const raw = rawUnitOf(state, unit.id);
  const turnMin = Number.isFinite(state?.turnDurationMin) && state.turnDurationMin > 0 ? state.turnDurationMin : 10;
  const hasVehicle = Boolean(raw?.vehicle || unit?.vehicle || raw?.moverClass === "wheeled" || raw?.moverClass === "tracked");
  const baseMPerMin = hasVehicle
    ? (atkRules.baseSpeedVehicleMPerMin ?? 200)
    : (atkRules.baseSpeedInfantryMPerMin ?? 65);
  const speedFactor = MANEUVER_MODES[mode]?.speedFactor ?? 0.78;
  const util = atkRules.boundUtilization ?? 0.85;
  return Math.max(120, Math.round(baseMPerMin * speedFactor * turnMin * util));
}


// ------------------------------------------------------------------ район задачи Полигона по оси и опорным пунктам


function polygonCentroidOf(polygon) {
  const pts = (polygon || []).map(posOf).filter(Boolean);
  if (pts.length < 3) return null;
  const o = pts[0];
  const loc = pts.map((p) => localEN(o, p));
  let a2 = 0; let ce = 0; let cn = 0;
  for (let i = 0, j = loc.length - 1; i < loc.length; j = i++) {
    const f = loc[j].e * loc[i].n - loc[i].e * loc[j].n;
    a2 += f;
    ce += (loc[j].e + loc[i].e) * f;
    cn += (loc[j].n + loc[i].n) * f;
  }
  if (Math.abs(a2) < 1e-6) return centroid(pts.map((position) => ({ position })));
  return offsetPoint(o, ce / (3 * a2), cn / (3 * a2));
}

function convexHullOf(points) {
  const pts = [];
  const seen = new Set();
  for (const q of points) {
    const p = posOf(q);
    if (!p) continue;
    const k = p.lat.toFixed(7) + "," + p.lon.toFixed(7);
    if (seen.has(k)) continue;
    seen.add(k);
    pts.push(p);
  }
  if (pts.length < 3) return pts;
  const o = pts[0];
  const loc = pts.map((p) => ({ p, ...localEN(o, p) })).sort((a, b) => a.e - b.e || a.n - b.n);
  const cross = (a, b, c) => (b.e - a.e) * (c.n - a.n) - (b.n - a.n) * (c.e - a.e);
  const lower = [];
  for (const pt of loc) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], pt) <= 0) lower.pop();
    lower.push(pt);
  }
  const upper = [];
  for (let i = loc.length - 1; i >= 0; i--) {
    const pt = loc[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], pt) <= 0) upper.pop();
    upper.push(pt);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper).map((x) => x.p);
}

function axisMidpointOf(state) {
  const axis = Array.isArray(state?.contactAxis) ? state.contactAxis : (Array.isArray(state?.sandboxSetup?.contactAxis) ? state.sandboxSetup.contactAxis : null);
  if (!axis || axis.length < 2 || typeof SandboxDeployment.validateContactAxis !== "function") return null;
  try {
    const v = SandboxDeployment.validateContactAxis(axis);
    return v?.ok && v.midpoint ? posOf(v.midpoint) : null;
  } catch {
    return null;
  }
}

function areaFromObjective(o, fallbackId) {
  if (!o || typeof o !== "object") return null;
  const polygon = Array.isArray(o.polygon) ? o.polygon.map(posOf).filter(Boolean) : null;
  let center = posOf(o.center ?? o.centre) ?? (polygon && polygon.length >= 3 ? polygonCentroidOf(polygon) : posOf(o));
  if (!center) return null;
  const out = {
    id: o.id ?? fallbackId,
    name: o.name ?? o.nameRu ?? o.labelRu ?? "район задачи",
    center,
    radiusM: typeof o.radiusM === "number" && o.radiusM > 0 ? o.radiusM : (AI_TASK_RULES.defaultAreaRadiusM ?? 300),
  };
  if (polygon && polygon.length >= 3) out.polygon = polygon;
  if (Array.isArray(o.frontLine)) out.frontLine = o.frontLine;
  if (Array.isArray(o.rearLine)) out.rearLine = o.rearLine;
  if (Number.isFinite(o.rearBearingDeg)) out.rearBearingDeg = o.rearBearingDeg;
  if (o.ownerSide !== undefined) out.ownerSide = o.ownerSide;
  if (o.kind !== undefined) out.kind = o.kind;
  return out;
}

/**
 * Район задачи стороны в Полигоне.
 * Наступающий против обороны — огрублённый «Объект 1» из getAttackerObjectives(state.scenario, side).
 * Обороняющийся — свои опорные пункты sideTasks[side].strongpoints (точные).
 * Встречный бой — круг в середине оси.
 */
function poligonTaskArea(state, g, task, view) {
  const enemy = opposingSide(g);
  const enemyType = state?.sideTasks?.[enemy]?.type ?? null;
  const type = task?.type === "defense" ? "defense" : "attack";
  if (type === "attack" && enemyType === "attack") {
    const base = taskAreaOf(state, g, task, view);
    const mid = axisMidpointOf(state);
    if (!mid) return base;
    const radiusM = base && !hasAreaPolygon(base) && base.radiusM ? base.radiusM : 600;
    return { id: base?.id ?? "axis_midpoint", name: base?.name ?? "середина оси", center: mid, radiusM, kind: "axis_key_terrain" };
  }
  if (type === "attack") {
    const fn = SandboxDeployment.getAttackerObjectives;
    if (typeof fn === "function") {
      const res = state?.scenario ? fn(state.scenario, g) : [];
      const list = Array.isArray(res) ? res : [];
      // Первая цель — «Объект 1»: все ВОП первого эшелона.
      const first = list.find((o) => o && (o.id === "obj_1" || o.number === 1)) ?? list[0];
      const area = areaFromObjective(first, "attacker_objective");
      if (area) return area;
    } else {
      // Совместимость только при отсутствии экспорта: открытые огрублённые данные своей задачи.
      const ownObjectives = state?.sideTasks?.[g]?.objectives;
      if (Array.isArray(ownObjectives) && ownObjectives.length) {
        const first = ownObjectives.find((o) => o && (o.id === "obj_1" || o.number === 1)) ?? ownObjectives[0];
        const area = areaFromObjective(first, "attacker_objective");
        if (area) return area;
      }
    }
    // Старые состояния без сценария или пустой список целей: только центр и радиус своей задачи.
    const src = task?.area && typeof task.area === "object" ? task.area : state?.sideTasks?.[g]?.area;
    const center = posOf(src?.center ?? src?.centre);
    if (center) {
      return {
        id: src.id ?? task?.areaId ?? "task_area",
        name: src.name ?? src.nameRu ?? src.labelRu ?? "район задачи",
        center,
        radiusM: typeof src.radiusM === "number" && src.radiusM > 0 ? src.radiusM : (AI_TASK_RULES.defaultAreaRadiusM ?? 300),
        ...(src.kind !== undefined ? { kind: src.kind } : {}),
      };
    }
    if (view.ao?.center) {
      const cap = AI_TASK_RULES.aoFallbackRadiusM ?? 400;
      return { id: "ao", name: "центр района операции", center: view.ao.center, radiusM: Math.min(cap, view.ao.radiusM ?? cap) };
    }
    const own = view.friendlyUnits.filter((u) => u.position);
    const c = centroid(own);
    return c ? { id: "own_positions", name: "свои позиции", center: c, radiusM: AI_TASK_RULES.defaultAreaRadiusM ?? 300 } : null;
  }
  // Оборона: свои опорные пункты.
  const own = state?.sideTasks?.[g]?.strongpoints;
  const spsAll = Array.isArray(own) ? own.filter((sp) => sp && Array.isArray(sp.polygon) && sp.polygon.length >= 3) : [];
  // Район обороны стороны строится по взводным опорным пунктам и КСП рот;
  // ротные опорные пункты шире этого района, поэтому в оболочку не входят.
  const platoons = spsAll.filter((sp) => sp.kind === "platoon" || !spsAll.some((x) => x.kind === "platoon"));
  const sps = platoons.length ? platoons : spsAll;
  if (sps.length) {
    const hull = convexHullOf([
      ...sps.flatMap((sp) => sp.polygon),
      ...spsAll.flatMap((sp) => (Array.isArray(sp.cpArea?.polygon) ? sp.cpArea.polygon : [])),
    ]);
    if (hull.length >= 3) {
      const src = state?.sideTasks?.[g]?.area ?? task?.area ?? null;
      // Центр и радиус своего района сохраняются, если район задан: на прямой оси поведение прежнее.
      const srcCenter = posOf(src?.center ?? src?.centre);
      const center = srcCenter ?? polygonCentroidOf(hull) ?? centroid(hull.map((position) => ({ position })));
      let radiusM = 0;
      for (const q of hull) radiusM = Math.max(radiusM, dist(center, q));
      if (srcCenter && typeof src.radiusM === "number" && src.radiusM > 0) radiusM = src.radiusM;
      const out = {
        id: src?.id ?? task?.areaId ?? ("strongpoints_" + g),
        name: src?.name ?? "район обороны",
        center,
        radiusM: Math.max(1, Math.round(radiusM)),
        polygon: hull,
        ownerSide: g,
        kind: "defensive_area",
      };
      const lines = src && sideGroup(src.ownerSide) === g ? src : null;
      if (lines && Array.isArray(lines.frontLine)) out.frontLine = lines.frontLine;
      if (lines && Array.isArray(lines.rearLine)) out.rearLine = lines.rearLine;
      if (lines && Number.isFinite(lines.rearBearingDeg)) out.rearBearingDeg = lines.rearBearingDeg;
      return out;
    }
  }
  const area = taskAreaOf(state, g, task, view);
  if (area && hasAreaPolygon(area)) {
    const c = polygonCentroidOf(area.polygon);
    if (c && !posOf(state?.sideTasks?.[g]?.area?.center ?? task?.area?.center)) area.center = c;
    const src = state?.sideTasks?.[g]?.area;
    if (src && Array.isArray(src.frontLine)) area.frontLine = src.frontLine;
    if (src && Array.isArray(src.rearLine)) area.rearLine = src.rearLine;
  }
  return area;
}

function buildSideTaskContext(state, g, view, area, units, task) {
  const atkRules = AI_TASK_RULES.attack || {};
  const initOwn = Array.isArray(state?.initialUnits)
    ? state.initialUnits.filter((u) => u && sideGroup(u.side) === g && posOf(u.position))
    : [];
  const savedOrigin = units.map((u) => rawUnitOf(state, u.id)?.aiSideOrigin).find((p) => p && posOf(p));
  const originUnits = initOwn.length
    ? initOwn.map((u) => ({ position: posOf(u.position) }))
    : units.filter((u) => u.position);
  const ownOrigin = savedOrigin ? posOf(savedOrigin) : (centroid(originUnits) ?? area?.center ?? null);

  let forwardDeg = null;
  if (ownOrigin && area?.center && dist(ownOrigin, area.center) > 30) {
    forwardDeg = azimuthDeg(ownOrigin, area.center);
  } else {
    const rawWithSec = units.map((u) => rawUnitOf(state, u.id)).find((r) => r && Number.isFinite(r.sectorBearingDeg));
    if (rawWithSec) forwardDeg = rawWithSec.sectorBearingDeg;
    else forwardDeg = task?.deploySide === "right" ? 270 : 90;
  }
  // Своя полоса обороны: передний и тыльный края — ломаные frontLine/rearLine
  // (смещённые вдоль гнутой оси). Для прежнего четырёхугольника без ломаных —
  // передний край (0, 1), тыльный край (2, 3).
  if (task?.type === "defense" && hasAreaPolygon(area) && area.kind === "defensive_area" && sideGroup(area.ownerSide) === g) {
    const linePts = (line) => (Array.isArray(line) ? line.map(posOf).filter(Boolean) : []);
    const frontLine = linePts(area.frontLine);
    const rearLine = linePts(area.rearLine);
    let front = null;
    let back = null;
    if (frontLine.length && rearLine.length) {
      front = centroid(frontLine.map((position) => ({ position })));
      back = centroid(rearLine.map((position) => ({ position })));
    } else if (area.polygon.length === 4) {
      front = centroid([{ position: area.polygon[0] }, { position: area.polygon[1] }]);
      back = centroid([{ position: area.polygon[2] }, { position: area.polygon[3] }]);
    }
    if (front && back && dist(front, back) > 1) forwardDeg = azimuthDeg(back, front);
  }
  const rearDeg = (forwardDeg + 180) % 360;

  // Классификация подразделений (устойчиво по исходному составу, без чтения врага)
  const deployEch = state?.deployment?.sides?.[g]?.echelonByUnit || null;
  const roster = initOwn.length ? initOwn : units;
  const rosterCombat = roster.filter((u) => {
    const role = String(u.structureRole ?? u.role ?? "").toLowerCase();
    return !isSupportRole(role) && role !== "recon" && role !== "engineer" && role !== "engineering" && role !== "fire_support" && role !== "antitank";
  });
  const companies = [...new Set(rosterCombat.map((u) => companyKeyOf(u, u)).filter(Boolean))].sort();
  const reserveCompany = companies.length >= 2 ? companies[companies.length - 1] : null;

  const reserveIds = new Set();
  if (reserveCompany) {
    for (const u of rosterCombat) {
      if (companyKeyOf(u, u) === reserveCompany) reserveIds.add(String(u.id));
    }
  } else if (deployEch) {
    for (const u of rosterCombat) {
      if (deployEch[u.id]?.echelon === 2) reserveIds.add(String(u.id));
    }
  }
  if (reserveIds.size === 0 && rosterCombat.length >= 4) {
    const sorted = [...rosterCombat].sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const count = Math.max(1, Math.floor(sorted.length * (atkRules.reserveFractionFallback ?? 0.25)));
    for (const u of sorted.slice(sorted.length - count)) reserveIds.add(String(u.id));
  }

  // Группировка взводов (по parentNodeId или по 3 отделения) для поочерёдного переката (fire-and-move)
  const platoonRoster = new Map();
  const sortedRosterCombat = [...rosterCombat].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  for (let i = 0; i < sortedRosterCombat.length; i++) {
    const u = sortedRosterCombat[i];
    const pKey = u.parentNodeId ? String(u.parentNodeId) : ("pl_" + Math.floor(i / 3));
    if (!platoonRoster.has(pKey)) platoonRoster.set(pKey, []);
    platoonRoster.get(pKey).push(String(u.id));
  }
  const platoonInfoById = new Map();
  const platoonKeys = [...platoonRoster.keys()].sort();
  for (let pi = 0; pi < platoonKeys.length; pi++) {
    const key = platoonKeys[pi];
    const members = platoonRoster.get(key);
    for (let mi = 0; mi < members.length; mi++) {
      platoonInfoById.set(members[mi], { platoonKey: key, platoonIdx: pi, memberIdx: mi, platoonSize: members.length });
    }
  }

  const effortSign = (hashSeed(state?.seed ?? 1, g, "main_effort") % 2 === 0) ? 1 : -1;
  return {
    ownOrigin,
    forwardDeg,
    rearDeg,
    deployEch,
    companies,
    reserveCompany,
    reserveIds,
    platoonInfoById,
    effortSign,
    axisDistToArea: ownOrigin && area?.center ? dist(ownOrigin, area.center) : 0,
  };
}

function planAiTaskTurn(state, g, options, task) {
  const viewOpts = { ...(options || {}), useDefaultObjectives: false };
  if ((viewOpts.ao === undefined || viewOpts.ao === null) && !state?.ao && state?.doctrineConfig?.ao) viewOpts.ao = state.doctrineConfig.ao;
  const view = viewFor(state, g, viewOpts);
  if (view.ao?.center && Array.isArray(view.objectives)) {
    view.objectives = view.objectives.filter((o) => o.center && dist(o.center, view.ao.center) <= (view.ao.radiusM ?? Infinity));
  }
  if (view.detectedEnemies.some((e) => e.knownDestroyed === true)) {
    view.detectedEnemies = view.detectedEnemies.filter((e) => e.knownDestroyed !== true);
  }
  const type = task.type === "defense" ? "defense" : "attack";
  const poligon = state?.mode === "poligon" || Boolean(state?.sideTasks);
  const area = poligon && state?.sideTasks?.[g] ? poligonTaskArea(state, g, task, view) : taskAreaOf(state, g, task, view);
  if (type === "attack" && firingContext.has(view) && battleTerrainOf(state)) firingContext.get(view).roadArea = area ?? null;
  const units = [...view.friendlyUnits].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const orders = [];
  const arrive = AI_TASK_RULES.arriveSlotM ?? 40;
  const reuseM = AI_TASK_RULES.reuseRouteGoalM ?? 45;
  const defRules = AI_TASK_RULES.defense || {};
  const atkRules = AI_TASK_RULES.attack || {};
  const ctx = buildSideTaskContext(state, g, view, area, units, task);
  const contacts = knownContacts(view);

  // =========================================================================
  // ОБОРОНА: удержание и инженерное оборудование занятых позиций, наблюдение,
  // контратака вторым эшелоном при прорыве, отход только по порогам из JSON.
  // =========================================================================
  if (type === "defense") {
    const activeUnits = units.filter((u) => u.position && u.status.readyCount > 0);
    const firstLineAlong = activeUnits
      .filter((u) => !isSupportRole(rawRoleOf(state, u)) && !ctx.reserveIds.has(String(u.id)))
      .map((u) => axisProject(u.position, ctx.ownOrigin, ctx.forwardDeg).alongM);
    const defForwardAlongM = firstLineAlong.length ? Math.max(...firstLineAlong) : 0;

    // Проверка прорыва противника (ТОЛЬКО по известным контактам view.detectedEnemies)
    let penetratingContact = null;
    let bestPenDist = Infinity;
    const triggerM = defRules.counterattackTriggerM ?? 900;
    const penMarginM = defRules.penetrationDepthMarginM ?? 300;
    const maxCaRangeM = defRules.counterattackMaxRangeM ?? 2500;
    for (const e of contacts) {
      const nearOwn = nearestOf(e.position, activeUnits);
      const dOwn = nearOwn ? nearOwn.d : Infinity;
      const eProj = ctx.ownOrigin ? axisProject(e.position, ctx.ownOrigin, ctx.forwardDeg) : null;
      const dOrigin = ctx.ownOrigin ? dist(e.position, ctx.ownOrigin) : Infinity;
      const penetrated = dOwn <= triggerM || (eProj && eProj.alongM <= defForwardAlongM + penMarginM && dOrigin <= maxCaRangeM);
      if (penetrated && dOwn < bestPenDist) {
        bestPenDist = dOwn;
        penetratingContact = e;
      }
    }

    const caReserveUnits = activeUnits.filter((u) => ctx.reserveIds.has(String(u.id)) && !isSupportRole(rawRoleOf(state, u)));

    for (const unit of units) {
      if (!unit.position) continue;
      const name = unit.name ?? unit.id;
      const raw = rawUnitOf(state, unit.id);
      const support = isSupportRole(rawRoleOf(state, unit));
      const engineer = isEngineerTaskUnit(state, unit);
      const isReserve = ctx.reserveIds.has(String(unit.id)) && !support;
      const base = {
        unitId: unit.id,
        side: g,
        tacticalAction: null,
        maneuverMode: unit.maneuverMode ?? "contact",
        fireTargetId: null,
        route: null,
        waypoints: [],
        targetObjectiveId: area?.id ?? null,
        sector: null,
        role: "hold",
        reason: "",
        taskType: type,
        taskSlot: null,
        digIn: false,
        obstacle: null,
      };
      if (unit.status.readyCount <= 0) {
        orders.push({ ...base, role: "incapable", reason: name + ": нет боеспособных бойцов — подразделение не получает задач." });
        continue;
      }

      const nearEnemy = contacts.length ? nearestOf(unit.position, contacts) : null;
      const wd = shouldDefenderWithdraw(unit, nearEnemy ? nearEnemy.d : Infinity, defRules);
      if (wd.withdraw) {
        const fbDist = defRules.withdraw?.fallbackDistanceM ?? 450;
        const fbGoal = clearPoint(view.scene, pointAlong(unit.position, ctx.rearDeg, fbDist), null);
        const existing = unit.route;
        const prevGoal = posOf(existing?.taskGoal) ?? routeGoal(existing);
        const route = (existing && existing.maneuverMode === "withdraw" && prevGoal && dist(prevGoal, fbGoal) <= reuseM * 3)
          ? deepClone(existing)
          : taskWaypointRoute(fbGoal, "withdraw", view.turn);
        orders.push({
          ...base,
          tacticalAction: "withdraw",
          maneuverMode: "withdraw",
          route,
          waypoints: route.waypoints,
          role: "withdraw",
          reason: name + ": организованный отход из обороны — " + wd.reasons.join(", ") + ".",
        });
        continue;
      }

      const fire = knownFireTarget(view, unit);
      const face = defenseFacingPoint(state, g, view, unit, area, task, ctx.forwardDeg);
      const sec = sectorFacing(unit.position, face, "сектор обороны");

      // Локальная контратака второго эшелона / резерва при прорыве противника
      if (isReserve && penetratingContact) {
        const caIdx = caReserveUnits.findIndex((u) => u.id === unit.id);
        const spread = defRules.counterattackSpreadM ?? 110;
        const latOffset = (caIdx - (caReserveUnits.length - 1) / 2) * spread;
        const boundM = defRules.counterattackBoundM ?? 650;
        const dToPen = dist(unit.position, penetratingContact.position);
        const azToPen = azimuthDeg(unit.position, penetratingContact.position);
        const stepM = Math.min(Math.max(0, dToPen - 120), boundM);
        let caGoal = stepM > arrive ? pointAlong(unit.position, azToPen, stepM) : unit.position;
        if (Math.abs(latOffset) >= 1) caGoal = pointAlong(caGoal, (azToPen + 90) % 360, latOffset);
        caGoal = clearPoint(view.scene, caGoal, null);
        const caMode = defRules.counterattackMode ?? "assault";
        const existing = unit.route;
        const prevGoal = posOf(existing?.taskGoal) ?? routeGoal(existing);
        const route = (existing && existing.taskGoal && prevGoal && dist(prevGoal, caGoal) <= reuseM && existing.maneuverRoute)
          ? deepClone(existing)
          : taskWaypointRoute(caGoal, caMode, view.turn);
        orders.push({
          ...base,
          tacticalAction: "assault",
          maneuverMode: caMode,
          fireTargetId: fire ? fire.id : null,
          route,
          waypoints: route.waypoints,
          sector: sec,
          role: "counterattack",
          reason: name + ": контратака второго эшелона по прорвавшемуся противнику (" + Math.round(dToPen) + " м).",
        });
        continue;
      }

      // Оборона против обороны: разведка ведёт поиск вперёд до переднего края своей зоны, остальные удерживают позиции.
      const enemySideKey = opposingSide(g);
      const enemyTaskType = state?.sideTasks?.[enemySideKey]?.type ?? null;
      if (isReconTaskUnit(state, unit) && enemyTaskType === "defense" && contacts.length === 0 && ctx.ownOrigin && area?.center) {
        const axisDist = dist(ctx.ownOrigin, area.center);
        const fwdDeg = azimuthDeg(ctx.ownOrigin, area.center);
        const frontDist = gs0FrontDistance(state, g);
        const limitAlong = Math.max(0, axisDist - frontDist);
        const curAlong = axisProject(unit.position, ctx.ownOrigin, fwdDeg).alongM;
        const curAcross = axisProject(unit.position, ctx.ownOrigin, fwdDeg).acrossM;
        const step = boundDistanceM(state, unit, defRules.patrolMode ?? "stealth", atkRules);
        const nextAlong = Math.min(limitAlong, curAlong + step);
        if (nextAlong - curAlong > arrive) {
          const goal = clearPoint(view.scene, axisPoint(ctx.ownOrigin, fwdDeg, nextAlong, curAcross), null);
          const mode = defRules.patrolMode ?? "stealth";
          const route = taskWaypointRoute(goal, mode, view.turn);
          orders.push({
            ...base,
            tacticalAction: "recon",
            maneuverMode: mode,
            route,
            waypoints: route.waypoints,
            sector: sec,
            role: "patrol",
            reason: name + ": оборона против обороны — разведывательный поиск вперёд до переднего края своей зоны (" + Math.round(nextAlong - curAlong) + " м).",
          });
          continue;
        }
      }

      // Удержание и инженерное оборудование занятой позиции (без броска к центру)
      let anchor = posOf(raw?.aiDefenseAnchor) ?? unit.position;
      // Первый эшелон обороны удерживает позиции внутри многоугольника; резерв и обеспечение остаются в глубине.
      if (hasAreaPolygon(area)) {
        const depthElement = support || engineer || isReserve || isReconTaskUnit(state, unit) || ctx.deployEch?.[unit.id]?.echelon === 2;
        if (!depthElement && !insideTaskArea(anchor, area)) {
          const projected = clampInsideArea(anchor, area);
          anchor = clearPoint(view.scene, projected, null);
          anchor = clampInsideArea(anchor, area);
        }
      }
      const dAnchor = dist(unit.position, anchor);
      const holdTol = defRules.holdToleranceM ?? 45;
      const mustEnterPolygon = hasAreaPolygon(area) && !insideTaskArea(unit.position, area) && insideTaskArea(anchor, area)
        && !(support || engineer || isReserve || isReconTaskUnit(state, unit) || ctx.deployEch?.[unit.id]?.echelon === 2);

      if (dAnchor > holdTol || (mustEnterPolygon && dAnchor > 0.5)) {
        const repMode = defRules.repositionMode ?? "contact";
        const existing = unit.route;
        const prevGoal = posOf(existing?.taskGoal) ?? routeGoal(existing);
        const route = (existing && existing.taskGoal && prevGoal && dist(prevGoal, anchor) <= reuseM && existing.maneuverRoute)
          ? deepClone(existing)
          : taskWaypointRoute(anchor, repMode, view.turn);
        orders.push({
          ...base,
          tacticalAction: "defend",
          maneuverMode: repMode,
          fireTargetId: fire ? fire.id : null,
          route,
          waypoints: route.waypoints,
          sector: sec,
          role: support ? "support_rear" : isReserve ? "reserve" : "occupy",
          reason: name + ": возврат на подготовленную позицию обороны (" + Math.round(dAnchor) + " м).",
        });
        continue;
      }

      const canEng = (unit.status.suppression ?? 0) < (defRules.engineeringMaxSuppression ?? 45);
      const wantsDig = Boolean(defRules.digInEnabled !== false && canEng && !hasActiveOrDoneFort(state, unit.id));
      const isForwardEng = (!support && !isReserve && !isReconTaskUnit(state, unit)) || engineer;
      const obstacle = (canEng && isForwardEng) ? pickDefenseObstacle(state, unit, defRules) : null;
      const defRole = support ? "support_rear" : isReserve ? "reserve" : (isReconTaskUnit(state, unit) || isDirectFireSupportUnit(state, unit)) ? "overwatch" : "defend";
      const engNote = [wantsDig ? "окапывание" : null, obstacle ? (obstacle.kind === "wire" ? "проволока" : "мины " + obstacle.mineType.toUpperCase()) : null].filter(Boolean).join(" + ");

      orders.push({
        ...base,
        tacticalAction: "defend",
        maneuverMode: "contact",
        fireTargetId: fire ? fire.id : null,
        route: null,
        waypoints: [],
        sector: sec,
        role: defRole,
        digIn: wantsDig,
        obstacle,
        reason: name + ": удерживает занятую позицию обороны, сектор " + Math.round(sec.azimuthDeg) + "°" + (engNote ? " (" + engNote + ")" : "") + (fire ? ", огонь по цели " + (fire.name ?? fire.id) : "") + ".",
      });
    }

    tagRoadPreferences(state, g, view, orders, false);
    return JSON.parse(JSON.stringify({
      version: AI_COMMANDER_VERSION,
      side: g,
      turn: view.turn,
      task: { type, areaId: area?.id ?? task.areaId ?? null },
      viewSummary: {
        friendlyCount: view.friendlyUnits.length,
        detectedEnemyCount: view.detectedEnemies.length,
        detectedEnemyIds: view.detectedEnemies.map((e) => e.id),
        objectiveCount: view.objectives.length,
      },
      orders,
    }));
  }

  // =========================================================================
  // НАСТУПЛЕНИЕ: разведка впереди, движение скачками под прикрытием,
  // сосредоточение на направлении главного удара, перекат на уровне взвода,
  // штурм после обнаружения противника, резерв в тылу до штурма, обеспечение сзади.
  // =========================================================================
  const activeUnits = units.filter((u) => u.position && u.status.readyCount > 0);
  const reconUnits = activeUnits.filter((u) => isReconTaskUnit(state, u));
  const mainBodyUnits = activeUnits.filter((u) => {
    const role = rawRoleOf(state, u);
    return !isSupportRole(role) && !isReconTaskUnit(state, u) && !isEngineerTaskUnit(state, u) && !isDirectFireSupportUnit(state, u) && !ctx.reserveIds.has(String(u.id));
  });

  const alongOf = (u) => ctx.ownOrigin ? axisProject(u.position, ctx.ownOrigin, ctx.forwardDeg).alongM : 0;
  const reconFrontAlongM = reconUnits.length ? Math.max(...reconUnits.map(alongOf)) : Infinity;
  const mainFrontAlongM = mainBodyUnits.length ? Math.max(...mainBodyUnits.map(alongOf)) : 0;
  const mainMeanAlongM = mainBodyUnits.length ? mainBodyUnits.reduce((a, u) => a + alongOf(u), 0) / mainBodyUnits.length : 0;
  const mainReadyRatio = mainBodyUnits.length
    ? mainBodyUnits.reduce((a, u) => a + (u.status?.readyRatio ?? 1), 0) / mainBodyUnits.length
    : 1;

  // Фаза штурма и ввод резерва — ТОЛЬКО по известным контактам
  let nearestEnemyToMainM = Infinity;
  let primaryContact = null;
  for (const e of contacts) {
    const nearM = mainBodyUnits.length ? nearestOf(e.position, mainBodyUnits) : nearestOf(e.position, activeUnits);
    if (nearM && nearM.d < nearestEnemyToMainM) {
      nearestEnemyToMainM = nearM.d;
      primaryContact = e;
    }
  }
  const anyDirectFire = activeUnits.some((u) => Boolean(knownFireTarget(view, u)));
  const assaultPhase = contacts.length >= (atkRules.assaultMinContacts ?? 1)
    && (nearestEnemyToMainM <= (atkRules.assaultTriggerRangeM ?? 1600) || anyDirectFire);
  const reserveCommitted = assaultPhase
    && (nearestEnemyToMainM <= (atkRules.reserveCommitDistanceM ?? 1200) || mainReadyRatio < (atkRules.reserveCommitLossRatio ?? 0.85));

  const mainEffortCenter = ctx.effortSign * (atkRules.mainEffortLateralM ?? 350);
  const mainEffortHalfW = atkRules.mainEffortHalfWidthM ?? 450;
  const supEffortCenter = -ctx.effortSign * (atkRules.supportingEffortLateralM ?? 550);
  const supEffortHalfW = atkRules.supportingEffortHalfWidthM ?? 350;
  const reconLeadMinM = atkRules.reconLeadMinM ?? 250;
  const reconLeadTargetAheadM = atkRules.reconLeadTargetAheadM ?? 1200;
  const reconAheadReady = reconUnits.length === 0 || reconFrontAlongM >= mainFrontAlongM + reconLeadMinM || assaultPhase;

  // Назначение разнесённой полосы движения для подразделения (без общей сетки 55 м)
  function laneAcrossFor(unit, kind) {
    const initPos = initialPosOf(state, unit);
    const initAcross = ctx.ownOrigin ? axisProject(initPos, ctx.ownOrigin, ctx.forwardDeg).acrossM : 0;
    const plInfo = ctx.platoonInfoById.get(String(unit.id));
    const sqStep = atkRules.squadSpacingM ?? 95;
    const plStep = atkRules.platoonSpacingM ?? 210;
    if (kind === "recon") {
      const idx = reconUnits.findIndex((u) => u.id === unit.id);
      return idx === 0 ? mainEffortCenter * 0.85 : supEffortCenter * 0.65;
    }
    if (kind === "supporting") {
      const h = ((hashId(unit.id) % 5) - 2) * sqStep;
      return clamp(supEffortCenter + h, supEffortCenter - supEffortHalfW, supEffortCenter + supEffortHalfW);
    }
    // Главный удар: стягиваем исходную ширину к оси главного удара, сохраняя взводный и отделенческий разнос
    const plOffset = plInfo ? ((plInfo.platoonIdx % 3) - 1) * plStep + (plInfo.memberIdx - (plInfo.platoonSize - 1) / 2) * sqStep : 0;
    const blended = mainEffortCenter + (initAcross - mainEffortCenter) * 0.35 + plOffset * 0.55;
    return clamp(blended, mainEffortCenter - mainEffortHalfW, mainEffortCenter + mainEffortHalfW);
  }

  for (const unit of units) {
    if (!unit.position) continue;
    const name = unit.name ?? unit.id;
    const roleStr = rawRoleOf(state, unit);
    const support = isSupportRole(roleStr) || isEngineerTaskUnit(state, unit);
    const recon = isReconTaskUnit(state, unit);
    const fireSup = isDirectFireSupportUnit(state, unit);
    const isReserve = ctx.reserveIds.has(String(unit.id)) && !support && !recon && !fireSup;

    const base = {
      unitId: unit.id,
      side: g,
      tacticalAction: null,
      maneuverMode: unit.maneuverMode ?? "contact",
      fireTargetId: null,
      route: null,
      waypoints: [],
      targetObjectiveId: area?.id ?? null,
      sector: null,
      role: "hold",
      reason: "",
      taskType: type,
      taskSlot: null,
    };

    if (unit.status.readyCount <= 0) {
      orders.push({ ...base, role: "incapable", reason: name + ": нет боеспособных бойцов — подразделение не получает задач." });
      continue;
    }

    if (unit.status.shouldWithdraw) {
      const near = nearestOf(unit.position, contacts);
      const fb = fallbackPoint(view, unit, near?.x ?? null);
      const existing = unit.route;
      const goal = posOf(existing?.taskGoal) ?? routeGoal(existing);
      const route = (existing && existing.maneuverMode === "withdraw" && goal && dist(goal, fb.point) <= reuseM * 3)
        ? deepClone(existing)
        : taskWaypointRoute(fb.point, "withdraw", view.turn);
      orders.push({ ...base, tacticalAction: "withdraw", maneuverMode: "withdraw", route, waypoints: route.waypoints, role: "withdraw", reason: name + ": отход — " + unit.status.withdrawReasons.join(", ") + "." });
      continue;
    }

    if (!area || !ctx.ownOrigin) {
      orders.push({ ...base, tacticalAction: "defend", role: "overwatch", reason: name + ": район задачи не определён — наблюдение на месте." });
      continue;
    }

    const fire = knownFireTarget(view, unit);
    const contact = relevantContact(view, unit, area);
    const curProj = axisProject(unit.position, ctx.ownOrigin, ctx.forwardDeg);
    const facePt = fire ? fire.position : primaryContact ? primaryContact.position : pointAlong(unit.position, ctx.forwardDeg, AI_TASK_RULES.facingProbeM ?? 500);
    const sec = sectorFacing(unit.position, facePt, fire ? "сектор огня" : "сектор наблюдения");

    // 1) Подразделения обеспечения остаются в тылу
    if (support) {
      const maxLag = atkRules.supportMaxLagM ?? 2200;
      const trail = atkRules.supportTrailBehindMainM ?? 1200;
      const lag = mainMeanAlongM - curProj.alongM;
      if (lag <= maxLag) {
        orders.push({
          ...base,
          tacticalAction: "defend",
          maneuverMode: "contact",
          fireTargetId: fire ? fire.id : null,
          route: null,
          waypoints: [],
          sector: sec,
          role: "support_rear",
          reason: name + ": обеспечение остаётся в тылу (" + Math.round(Math.max(0, lag)) + " м за главными силами).",
        });
        continue;
      }
      const step = Math.min(atkRules.supportStepM ?? 450, Math.max(0, mainMeanAlongM - trail - curProj.alongM));
      const supGoal = clearPoint(view.scene, axisPoint(ctx.ownOrigin, ctx.forwardDeg, curProj.alongM + step, curProj.acrossM), null);
      const supMode = AI_TASK_RULES.supportMoveMode ?? "contact";
      const route = taskWaypointRoute(supGoal, supMode, view.turn);
      orders.push({
        ...base,
        maneuverMode: supMode,
        fireTargetId: fire ? fire.id : null,
        route,
        waypoints: route.waypoints,
        sector: sec,
        role: "follow",
        reason: name + ": подтягивание обеспечения в тыловом эшелоне (" + Math.round(step) + " м).",
      });
      continue;
    }

    // 2) Резерв остаётся в тылу до начала штурма
    if (isReserve && !reserveCommitted) {
      orders.push({
        ...base,
        tacticalAction: "defend",
        maneuverMode: "contact",
        fireTargetId: fire ? fire.id : null,
        route: null,
        waypoints: [],
        sector: sec,
        role: "reserve",
        reason: name + ": в резерве до начала штурма и ввода в прорыв.",
      });
      continue;
    }

    // 3) Разведка идёт впереди главных сил
    if (recon) {
      const nearKnown = contacts.length ? nearestOf(unit.position, contacts) : null;
      const haltM = atkRules.reconHaltContactM ?? 700;
      if (nearKnown && nearKnown.d <= haltM) {
        orders.push({
          ...base,
          tacticalAction: "defend",
          maneuverMode: "stealth",
          fireTargetId: fire ? fire.id : null,
          route: null,
          waypoints: [],
          sector: sectorFacing(unit.position, nearKnown.x.position, "сектор разведки"),
          role: "recon_overwatch",
          reason: name + ": разведка обнаружила противника (" + Math.round(nearKnown.d) + " м) — наблюдение с места.",
        });
        continue;
      }
      // Разведка продолжает поиск за осью соприкосновения до вскрытия обороны противника
      const catchingUp = curProj.alongM < mainFrontAlongM;
      const recMode = catchingUp ? (atkRules.reconCatchupMode ?? "fast") : (atkRules.reconScreenMode ?? "stealth");
      const recStepM = boundDistanceM(state, unit, recMode, atkRules);
      const searchPastM = atkRules.reconSearchDepthPastAxisM ?? 3500;
      const maxReconAlong = ctx.axisDistToArea + searchPastM;
      const leadTarget = mainFrontAlongM + reconLeadTargetAheadM;
      const desiredRecAlong = catchingUp
        ? Math.min(leadTarget, curProj.alongM + recStepM * 1.4)
        : Math.max(curProj.alongM + recStepM, leadTarget);
      const nextAlong = Math.min(maxReconAlong, desiredRecAlong);
      const recAcross = laneAcrossFor(unit, "recon");
      const recGoal = clearPoint(view.scene, axisPoint(ctx.ownOrigin, ctx.forwardDeg, nextAlong, recAcross), null);
      if (dist(unit.position, recGoal) <= arrive) {
        orders.push({
          ...base,
          tacticalAction: "defend",
          maneuverMode: "stealth",
          fireTargetId: fire ? fire.id : null,
          route: null,
          waypoints: [],
          sector: sec,
          role: "recon_overwatch",
          reason: name + ": разведка вышла на рубеж наблюдения.",
        });
        continue;
      }
      const route = taskWaypointRoute(recGoal, recMode, view.turn);
      orders.push({
        ...base,
        tacticalAction: "recon",
        maneuverMode: recMode,
        fireTargetId: fire ? fire.id : null,
        route,
        waypoints: route.waypoints,
        sector: sec,
        role: "recon",
        reason: name + ": разведка выдвигается впереди главных сил (" + Math.round(dist(unit.position, recGoal)) + " м, режим «" + recMode + "»).",
      });
      continue;
    }

    // 4) Главные силы, вспомогательное направление и введённый резерв
    const laneKind = fireSup ? "supporting" : "main";
    const targetAcross = laneAcrossFor(unit, laneKind);
    const areaProj = axisProject(area.center, ctx.ownOrigin, ctx.forwardDeg);
    const objGoalAlong = areaProj.alongM;
    const rawFinalGoal = clearPoint(
      view.scene,
      axisPoint(
        ctx.ownOrigin,
        ctx.forwardDeg,
        objGoalAlong,
        clamp(targetAcross, -(area.radiusM ?? 300) * 0.85, (area.radiusM ?? 300) * 0.85)
      ),
      area.center,
      area.radiusM ?? 300
    );
    const finalGoal = hasAreaPolygon(area) ? clampInsideArea(rawFinalGoal, area) : rawFinalGoal;
    const slotKey = hashId(unit.id) % 10000;
    base.taskSlot = { areaId: area.id, index: slotKey };

    if (dist(unit.position, finalGoal) <= arrive) {
      orders.push({
        ...base,
        tacticalAction: fire ? "attack_by_fire" : "defend",
        maneuverMode: "contact",
        fireTargetId: fire ? fire.id : null,
        route: null,
        waypoints: [],
        sector: sec,
        role: fire ? "engage" : "occupy",
        reason: name + (fire ? ": ведёт огонь с захваченного рубежа по цели " + (fire.name ?? fire.id) : ": закрепился на рубеже в районе задачи «" + area.name + "»") + ".",
      });
      continue;
    }

    // Ожидание выхода разведки вперёд (на первом этапе до контакта)
    if (!reconAheadReady) {
      orders.push({
        ...base,
        tacticalAction: "defend",
        maneuverMode: "contact",
        fireTargetId: fire ? fire.id : null,
        route: null,
        waypoints: [],
        sector: sec,
        role: "overwatch",
        reason: name + ": главные силы ожидают выхода разведки вперёд, готовность к перекату.",
      });
      continue;
    }

    // Взводный перекат (fire-and-move): часть отделений взвода прикрывает, другая делает скачок;
    // незавершённый скачок доводится до рубежа (не бросает отряд на открытом участке и сохраняет маршрут).
    const existingBound = unit.route;
    const existingBoundGoal = posOf(existingBound?.taskGoal) ?? routeGoal(existingBound);
    const hasUnfinishedBound = Boolean(
      existingBound && existingBound.taskGoal && existingBoundGoal &&
      dist(unit.position, existingBoundGoal) > arrive &&
      dist(existingBoundGoal, area.center) < dist(unit.position, area.center) + arrive
    );
    // Перекат без привязки к номеру хода: во взводе вперёд идут отставшие отделения,
    // передние прикрывают; если все отделения взвода на одном рубеже — вперёд идёт половина по устойчивому делению.
    const plInfo = ctx.platoonInfoById.get(String(unit.id));
    const gap = atkRules.boundTrailGapM ?? 80;
    let boundsNow = true;
    if (!isReserve && plInfo && plInfo.platoonSize >= 2) {
      const members = activeUnits.filter((u) => {
        const pi = ctx.platoonInfoById.get(String(u.id));
        return pi && pi.platoonKey === plInfo.platoonKey && !ctx.reserveIds.has(String(u.id));
      });
      if (members.length >= 2) {
        const alongs = members.map(alongOf);
        const front = Math.max(...alongs);
        const rear = Math.min(...alongs);
        if (front - rear <= gap) boundsNow = (plInfo.memberIdx + plInfo.platoonIdx) % 2 === 0;
        else boundsNow = alongOf(unit) < front - gap;
        if (assaultPhase && !fire && alongOf(unit) >= front - gap) boundsNow = true;
      }
    } else if (fireSup) {
      boundsNow = mainMeanAlongM - alongOf(unit) > gap || hashId(unit.id) % 2 === 0;
    }
    const isOverwatchThisTurn = !hasUnfinishedBound && !boundsNow;

    if (isOverwatchThisTurn) {
      orders.push({
        ...base,
        tacticalAction: fire ? "attack_by_fire" : "defend",
        maneuverMode: "contact",
        fireTargetId: fire ? fire.id : null,
        route: null,
        waypoints: [],
        sector: sec,
        role: "overwatch",
        reason: name + ": прикрытие переката взвода" + (fire ? ", подавляющий огонь по " + (fire.name ?? fire.id) : " — наблюдение по направлению удара") + ".",
      });
      continue;
    }

    // Определяем режим и длину скачка из длительности хода (state.turnDurationMin) и скорости режима манёвра
    let plannedMode;
    if (assaultPhase || fire) plannedMode = atkRules.assaultMode ?? "assault";
    else if (contact) plannedMode = atkRules.approachContactMode ?? "assault";
    else plannedMode = atkRules.approachMode ?? "contact";
    if (MANEUVER_MODES[plannedMode]?.haltOnContact && (contact || fire || contacts.length > 0 || (unit.detectedEnemyIds || []).length)) {
      plannedMode = atkRules.assaultMode ?? "assault";
    }
    const boundM = boundDistanceM(state, unit, plannedMode, atkRules);

    // Целевой рубеж: при обнаружении противника — к вскрытой позиции противника; до контакта — к району задачи (не обгоняя разведку)
    let desiredAlong;
    if (primaryContact) {
      const eProj = axisProject(primaryContact.position, ctx.ownOrigin, ctx.forwardDeg);
      const targetAlong = Math.max(eProj.alongM - 150, objGoalAlong);
      desiredAlong = Math.min(curProj.alongM + boundM, targetAlong);
    } else {
      desiredAlong = Math.min(objGoalAlong, curProj.alongM + boundM);
      if (reconUnits.length > 0 && !assaultPhase) {
        desiredAlong = Math.min(desiredAlong, reconFrontAlongM - reconLeadMinM);
      }
    }

    // Если расстояние до итоговой точки меньше одного скачка и контактов нет — идём на итоговую точку
    let goal;
    if (!primaryContact && desiredAlong >= objGoalAlong - arrive && !assaultPhase) {
      goal = finalGoal;
    } else {
      const stepAlong = Math.max(curProj.alongM, desiredAlong);
      const denom = Math.max(1, Math.abs((primaryContact ? stepAlong : objGoalAlong) - curProj.alongM));
      const frac = Math.min(1, Math.max(0.3, (stepAlong - curProj.alongM) / denom));
      const stepAcross = curProj.acrossM + (targetAcross - curProj.acrossM) * frac;
      goal = clearPoint(view.scene, axisPoint(ctx.ownOrigin, ctx.forwardDeg, stepAlong, stepAcross), null);
    }

    if (hasAreaPolygon(area) && goal && !insideTaskArea(goal, area)) {
      const nearEdge = Math.min(...area.polygon.map((q) => axisProject(q, ctx.ownOrigin, ctx.forwardDeg).alongM));
      if (axisProject(goal, ctx.ownOrigin, ctx.forwardDeg).alongM >= nearEdge) goal = clampInsideArea(goal, area);
    }

    if (dist(unit.position, goal) <= arrive) {
      orders.push({
        ...base,
        tacticalAction: fire ? "attack_by_fire" : "defend",
        maneuverMode: "contact",
        fireTargetId: fire ? fire.id : null,
        route: null,
        waypoints: [],
        sector: sec,
        role: "overwatch",
        reason: name + ": удерживает достигнутый рубеж, прикрывая манёвр.",
      });
      continue;
    }

    const mode = plannedMode;

    const existing = unit.route;
    const prevGoal = posOf(existing?.taskGoal) ?? routeGoal(existing);
    const keepUnfinishedBound = Boolean(
      existing && existing.taskGoal && prevGoal &&
      dist(unit.position, prevGoal) > arrive &&
      !assaultPhase &&
      dist(prevGoal, area.center) < dist(unit.position, area.center) + arrive
    );
    let route;
    let tries = 0;
    if (keepUnfinishedBound || (existing && existing.taskGoal && prevGoal && dist(prevGoal, goal) <= reuseM && existing.maneuverRoute)) {
      route = deepClone(existing);
      route.maneuverMode = mode;
      if (route.maneuverRoute) route.maneuverRoute.mode = mode;
    } else {
      const adj = adjustUnreachable(state, unit, goal, null);
      tries = adj.tries;
      if (existing && existing.taskGoal && prevGoal && dist(prevGoal, adj.goal) <= reuseM && !tries) route = deepClone(existing);
      else route = taskWaypointRoute(adj.goal, mode, view.turn, tries ? { taskRouteTries: tries } : {});
    }

    const role = isReserve ? "assault" : assaultPhase ? "assault" : fireSup ? "supporting_effort" : "advance";
    orders.push({
      ...base,
      tacticalAction: assaultPhase ? "assault" : null,
      maneuverMode: mode,
      fireTargetId: fire ? fire.id : null,
      route,
      waypoints: route.waypoints,
      sector: sec,
      role,
      reason: name + ": " + (assaultPhase ? "штурм рубежа" : fireSup ? "выдвижение на вспомогательном направлении" : "скачок на направлении главного удара") + " (" + Math.round(dist(unit.position, goal)) + " м, режим «" + mode + "»)" + (fire ? ", огонь по цели " + (fire.name ?? fire.id) : "") + ".",
    });
  }

  tagRoadPreferences(state, g, view, orders, type === "attack");
  return JSON.parse(JSON.stringify({
    version: AI_COMMANDER_VERSION,
    side: g,
    turn: view.turn,
    task: { type, areaId: area?.id ?? task.areaId ?? null },
    viewSummary: {
      friendlyCount: view.friendlyUnits.length,
      detectedEnemyCount: view.detectedEnemies.length,
      detectedEnemyIds: view.detectedEnemies.map((e) => e.id),
      objectiveCount: view.objectives.length,
    },
    orders,
  }));
}

/**
 * Планирует ход стороны side по честному представлению.
 */
export function planAiTurn(state, side = "rf", options = {}) {
  const g = sideGroup(side) ?? side;
  const task = options?.task && typeof options.task === "object" ? options.task : null;
  if (task && (task.type === "attack" || task.type === "defense")) return planAiTaskTurn(state, g, options, task);
  const view = viewFor(state, g, options);
  const rng = options?.rng && typeof options.rng.next === "function" ? options.rng : createRng(seedFor(state, g, options));
  const orders = [];
  const units = [...view.friendlyUnits].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const pinned = new Map(); // enemyId -> unitId, который его подавляет
  let flankIndex = 0;

  for (const unit of units) {
    if (!unit.position) continue;
    const st = unit.status;
    const name = unit.name ?? unit.id;
    const base = {
      unitId: unit.id,
      side: g,
      tacticalAction: null,
      maneuverMode: unit.maneuverMode ?? "contact",
      fireTargetId: null,
      route: null,
      waypoints: [],
      targetObjectiveId: null,
      sector: null,
      role: "hold",
      reason: "",
    };
    if (st.readyCount <= 0) {
      orders.push({ ...base, role: "incapable", reason: name + ": нет боеспособных бойцов — подразделение не получает задач." });
      continue;
    }
    const threats = view.detectedEnemies.filter((e) => e.position && e.knownDestroyed !== true);
    const nearThreat = nearestOf(unit.position, threats);

    // 1. Отход
    if (st.shouldWithdraw) {
      const fb = fallbackPoint(view, unit, nearThreat?.x ?? null);
      const route = planRoute(view, unit, fb.point, "withdraw");
      const why = st.withdrawReasons.join(", ");
      const where = nearThreat
        ? "от ближайшей обнаруженной угрозы " + (nearThreat.x.name ?? nearThreat.x.id) + " (" + Math.round(nearThreat.d) + " м)"
        : fb.toHq ? "к своему КП" : "в тыл";
      orders.push({
        ...base,
        tacticalAction: route ? "withdraw" : "defend",
        maneuverMode: "withdraw",
        fireTargetId: null,
        route,
        waypoints: route ? route.waypoints : [],
        role: "withdraw",
        reason: name + ": отход " + where + " — " + why + (route ? "." : "; маршрут отхода не найден, занимает укрытие на месте."),
      });
      continue;
    }

    // 2. Боевой контакт
    if (threats.length) {
      const scored = threats.map((e) => scoreTarget(view, unit, e)).sort((a, b) => (b.score - a.score) || String(a.enemy.id).localeCompare(String(b.enemy.id)));
      const fireable = scored.filter((s) => s.los && s.inRange);
      if (fireable.length) {
        const best = fireable[0];
        const tid = best.enemy.id;
        const tname = best.enemy.name ?? tid;
        const pinner = pinned.get(tid);
        const canFlank = pinner && pinner !== unit.id && isManeuver(unit) && !isArmored(unit) ? true : Boolean(pinner && pinner !== unit.id && isManeuver(unit));
        if (canFlank) {
          const fp = flankPoint(unit, best.enemy, flankIndex++);
          const route = planRoute(view, unit, fp, "assault");
          orders.push({
            ...base,
            tacticalAction: "assault",
            maneuverMode: "assault",
            fireTargetId: tid,
            route,
            waypoints: route ? route.waypoints : [],
            role: "flank",
            reason: name + ": фланговый обход — " + tname + " (" + Math.round(best.d) + " м, LOS есть) уже скована огнём подразделения " + pinner + "; выход во фланг с ведением огня." ,
          });
          continue;
        }
        const suppress = threats.length >= 1 && units.length > 1 && isManeuver(unit) === false ? true : units.filter((u) => u.status.readyCount > 0 && !u.status.shouldWithdraw).length > 1;
        if (!pinned.has(tid)) pinned.set(tid, unit.id);
        orders.push({
          ...base,
          tacticalAction: suppress ? "suppress" : "attack_by_fire",
          maneuverMode: "contact",
          fireTargetId: tid,
          role: suppress ? "suppress" : "engage",
          sector: sectorFacing(unit.position, best.enemy.position, "сектор огня"),
          reason: name + ": " + (suppress ? "подавление" : "огневое поражение") + " цели " + tname + " — дистанция " + Math.round(best.d) + " м, LOS открыта, в пределах дальности " + st.maxRangeM + " м" + (fireable.length < scored.length ? " (цели без LOS или вне дальности пропущены)" : "") + ".",
        });
        continue;
      }
      // Обнаружен, но вне дальности или LOS перекрыта — сближение.
      const approach = scored.find((s) => s.los) ?? scored[0];
      const mode = isRecon(unit) ? "stealth" : isArmored(unit) ? "assault" : "contact";
      // Цель сближения: если LOS перекрыта — точка сбоку, откуда вероятна видимость; иначе — на дистанцию эффективного огня.
      let goal = approach.enemy.position;
      if (approach.los && approach.d > st.effectiveRangeM) {
        const back = Math.max(50, st.effectiveRangeM * 0.8);
        goal = pointAlong(approach.enemy.position, (azimuthDeg(approach.enemy.position, unit.position)) % 360, back);
      } else if (!approach.los) {
        const az = azimuthDeg(unit.position, approach.enemy.position);
        goal = pointAlong(approach.enemy.position, az + 180 + 60, Math.max(120, Math.min(approach.d * 0.5, st.effectiveRangeM || 300)));
      }
      const route = planRoute(view, unit, goal, mode);
      orders.push({
        ...base,
        tacticalAction: isRecon(unit) ? "recon" : null,
        maneuverMode: mode,
        fireTargetId: approach.los && approach.inRange ? approach.enemy.id : null,
        route,
        waypoints: route ? route.waypoints : [],
        role: "approach",
        reason: name + ": сближение с обнаруженной целью " + (approach.enemy.name ?? approach.enemy.id) + " (" + Math.round(approach.d) + " м, " + (approach.los ? "вне дальности " + st.maxRangeM + " м" : "LOS перекрыта") + "), режим «" + MANEUVER_MODES[mode].labelRu + "»" + (route ? "." : "; маршрут не найден."),
      });
      continue;
    }

    // 3. Нет обнаруженного противника — ключевая местность
    let obj = chooseObjective(view, unit, g);
    if (obj) {
      // Уже удерживаемая ключевая местность не покидается ради соседней зоны.
      const held = view.objectives.filter((o) => insideObjective(unit.position, o))
        .sort((a, b) => (Number(b.isKeyTerrain) - Number(a.isKeyTerrain)) || ((b.priority ?? 0) - (a.priority ?? 0)) || String(a.id).localeCompare(String(b.id)));
      if (held.length) obj = held[0];
      if (insideObjective(unit.position, obj)) {
        const enemies = view.detectedEnemies;
        const faceTo = enemies.length ? nearestOf(unit.position, enemies).x.position
          : (view.ao?.center && dist(unit.position, view.ao.center) > 50 ? null : null);
        let facing = faceTo;
        if (!facing) {
          // ожидаемое направление подхода — от центра AO наружу к вероятному рубежу развёртывания противника,
          // либо от своей позиции наружу, если AO неизвестен
          const c = centroid(units.filter((u) => u.id !== unit.id)) ;
          if (view.ao?.center && dist(obj.center, view.ao.center) > 50) facing = view.ao.center;
          else if (c && dist(c, unit.position) > 30) facing = pointAlong(unit.position, (azimuthDeg(c, unit.position)) % 360, 500);
          else facing = pointAlong(unit.position, 180, 500);
        }
        orders.push({
          ...base,
          tacticalAction: isRecon(unit) ? "defend" : "defend",
          maneuverMode: "contact",
          fireTargetId: null,
          targetObjectiveId: obj.id,
          sector: sectorFacing(unit.position, facing, "сектор наблюдения"),
          role: isRecon(unit) ? "overwatch" : "defend",
          reason: name + ": удерживает ключевую местность «" + obj.name + "» — оборона, сектор наблюдения " + Math.round(sectorFacing(unit.position, facing).azimuthDeg) + "°.",
        });
        continue;
      }
      const dObj = distToObjective(unit.position, obj);
      const mode = isRecon(unit) ? "stealth" : dObj > AI_DOCTRINE.farFromObjectiveM ? "fast" : "contact";
      const route = planRoute(view, unit, obj.center, mode);
      orders.push({
        ...base,
        tacticalAction: isRecon(unit) ? "recon" : null,
        maneuverMode: mode,
        route,
        waypoints: route ? route.waypoints : [],
        targetObjectiveId: obj.id,
        role: isRecon(unit) ? "recon" : "advance",
        reason: name + ": выдвижение к ключевой местности «" + obj.name + "» (" + Math.round(dObj) + " м), противник не обнаружен, режим «" + MANEUVER_MODES[mode].labelRu + "»" + (route ? ", маршрут " + Math.round(route.totalM) + " м." : "; маршрут не найден."),
      });
      continue;
    }

    // 4. Нет целей и ключевых объектов — наблюдение / разведка
    const probe = view.ao?.center ?? null;
    if (probe && dist(unit.position, probe) > 300) {
      const mode = isRecon(unit) ? "stealth" : "contact";
      const route = planRoute(view, unit, probe, mode);
      orders.push({
        ...base,
        tacticalAction: "recon",
        maneuverMode: mode,
        route,
        waypoints: route ? route.waypoints : [],
        role: "recon",
        reason: name + ": противник не обнаружен, ключевых объектов нет — разведка к центру AO, режим «" + MANEUVER_MODES[mode].labelRu + "».",
      });
    } else {
      void rng;
      orders.push({
        ...base,
        tacticalAction: "defend",
        role: "overwatch",
        sector: sectorFacing(unit.position, pointAlong(unit.position, 180, 500), "сектор наблюдения"),
        reason: name + ": противник не обнаружен — наблюдение с занимаемой позиции.",
      });
    }
  }

  const plan = {
    version: AI_COMMANDER_VERSION,
    side: g,
    turn: view.turn,
    viewSummary: {
      friendlyCount: view.friendlyUnits.length,
      detectedEnemyCount: view.detectedEnemies.length,
      detectedEnemyIds: view.detectedEnemies.map((e) => e.id),
      objectiveCount: view.objectives.length,
    },
    orders,
  };
  tagRoadPreferences(state, g, view, orders, genericAttacker(state, g));
  return JSON.parse(JSON.stringify(plan));
}

// ------------------------------------------------------------------ применение

function soilSeason(season) {
  const s = String(season ?? "summer").trim().toLowerCase();
  if (["frozen", "winter", "зима", "мороз"].includes(s)) return "frozen";
  if (["wet_rasputitsa", "rasputitsa", "spring", "autumn", "fall", "весна", "осень", "распутица"].includes(s)) return "wet_rasputitsa";
  return "dry";
}

function estimateSpeedMps(state, unit) {
  const cls = moverClass(unit);
  const base = cls === "infantry" ? 1.26 : cls === "wheeled" ? 8.3 : 7.3;
  const mode = MANEUVER_MODES[unit.maneuverMode] ?? MANEUVER_MODES.contact;
  let factor = 1;
  try {
    const soil = getSoilAtLatLon(unit.position.lat, unit.position.lon);
    const f = soil?.trafficability?.[soilSeason(state.season)]?.[cls];
    if (typeof f === "number" && f > 0) factor = f;
  } catch { /* default */ }
  return Math.max(0.05, base * mode.speedMul * factor);
}

function normalizeRouteForUnit(state, unit, order, view) {
  const r = order.route;
  if (r && typeof r === "object" && !Array.isArray(r) && Array.isArray(r.points) && r.points.length) {
    const route = deepClone(r);
    route.points = route.points.map((p) => posOf(p)).filter(Boolean);
    route.maneuverMode = order.maneuverMode ?? route.maneuverMode ?? unit.maneuverMode;
    route.assignedTurn = state.turn;
    const here = unitPos(unit);
    route.nextIndex = route.points.length && dist(route.points[0], here) < 0.5 ? 1 : 0;
    return route;
  }
  const wps = Array.isArray(r) && r.length ? r : Array.isArray(order.waypoints) && order.waypoints.length ? order.waypoints : null;
  if (!wps) return null;
  const goal = posOf(wps[wps.length - 1]?.position ?? wps[wps.length - 1]);
  if (!goal) return null;
  const built = planRoute(view, { ...unit, position: unitPos(unit) }, goal, order.maneuverMode ?? unit.maneuverMode);
  return built;
}

function recomputeEta(state, unit) {
  const route = unit.route;
  if (!route || !Array.isArray(route.points) || route.nextIndex >= route.points.length) {
    unit.etaMin = 0;
    unit.etaTurns = 0;
    if (route) { route.remainingM = 0; route.etaMin = 0; route.etaTurns = 0; }
    return;
  }
  const remaining = pathLength([unitPos(unit), ...route.points.slice(route.nextIndex)]);
  const speed = estimateSpeedMps(state, unit);
  const etaMin = remaining / speed / 60;
  route.remainingM = r1(remaining);
  route.etaMin = r1(etaMin);
  route.etaTurns = Math.ceil(etaMin / (state.turnDurationMin || 10) - 1e-9);
  unit.etaMin = route.etaMin;
  unit.etaTurns = route.etaTurns;
}

/**
 * Применяет приказы ИИ только к подразделениям стороны side; подразделения игрока не изменяются.
 */
function resolveContactTargetId(state, side, contactId) {
  const bags = [];
  const intel = state?.intel;
  if (intel && typeof intel === "object") {
    if (intel.contacts && typeof intel.contacts === "object") {
      for (const k of Object.keys(intel.contacts)) if (sideGroup(k) === side) bags.push(intel.contacts[k]);
    }
    for (const k of Object.keys(intel)) if (sideGroup(k) === side) bags.push(intel[k]);
  }
  for (const bag of bags) {
    const list = Array.isArray(bag) ? bag : bag && typeof bag === "object" ? (Array.isArray(bag.contacts) ? bag.contacts : Object.values(bag)) : [];
    for (const c of list) {
      if (!c || typeof c !== "object") continue;
      if (String(c.contactId ?? "") === String(contactId) || String(c.id ?? "") === String(contactId)) {
        const t = c.targetId ?? c.unitId ?? null;
        if (t !== null && t !== undefined) return t;
      }
    }
  }
  return null;
}

function knownDestroyedBySide(state, side, targetId) {
  const id = String(targetId);
  if (deliveredBdaDestroyed(state, side).has(id)) return true;
  const contacts = state?.intel?.contacts?.[side];
  const list = contacts && typeof contacts === "object" ? Object.values(contacts) : [];
  for (const c of list) {
    if (!c || c.expired) continue;
    const lvl = c.level ?? c.contactLevel;
    if (lvl !== undefined && lvl !== "identified") continue;
    if (String(c.targetId ?? c.unitId ?? c.id ?? "") === id && contactObservedDestroyed(c)) return true;
  }
  return false;
}

export function applyAiOrders(state, planOrOrders, options = {}) {
  const plan = planOrOrders && !Array.isArray(planOrOrders) && typeof planOrOrders === "object" ? planOrOrders : null;
  const orders = Array.isArray(planOrOrders) ? planOrOrders : Array.isArray(plan?.orders) ? plan.orders : [];
  const side = sideGroup(plan?.side ?? options?.side ?? orders.find((o) => o && o.side)?.side ?? "rf") ?? "rf";
  const playerSide = sideGroup(state?.playerSide ?? "zsu");
  const applied = [];
  const skipped = [];
  if (!state || !Array.isArray(state.units)) return { ok: false, side, applied, skipped, error: "Некорректное состояние." };
  const view = { turn: state.turn, scene: sceneGeometry(state), terrain: state.terrain ?? null };
  if (!Array.isArray(state.log)) state.log = [];

  for (const o of orders) {
    if (!o || o.unitId === undefined) { skipped.push({ unitId: o?.unitId ?? null, reason: "Приказ без unitId." }); continue; }
    const unit = state.units.find((u) => u && u.id === o.unitId);
    if (!unit) { skipped.push({ unitId: o.unitId, reason: "Подразделение не найдено." }); continue; }
    if (sideGroup(unit.side) !== side) {
      skipped.push({ unitId: o.unitId, reason: "Подразделение не принадлежит стороне " + sideRu(side) + " — приказ ИИ отклонён." });
      continue;
    }
    const taskOrder = Boolean(plan?.task) || o.taskType !== undefined;
    const unitSide = sideGroup(unit.side);
    const controllers = state.controllers && typeof state.controllers === "object" ? state.controllers : null;
    if (controllers) {
      // При state.controllers сторона под ИИ определяется только им (как в движке), playerSide не учитывается.
      if (controllers[unitSide] !== "ai") {
        skipped.push({ unitId: o.unitId, reason: "Сторона " + sideRu(unitSide) + " не под управлением ИИ (controllers) — приказ ИИ отклонён." });
        continue;
      }
    } else if (unitSide === playerSide && isPlayerControllable(unit, playerSide)) {
      skipped.push({ unitId: o.unitId, reason: "Подразделение игрока — ИИ не управляет подразделениями игрока." });
      continue;
    }
    if (!unitAlive(unit)) { skipped.push({ unitId: o.unitId, reason: "Подразделение небоеспособно." }); continue; }
    if (o.maneuverMode !== undefined && o.maneuverMode !== null && !MANEUVER_MODES[o.maneuverMode]) {
      skipped.push({ unitId: o.unitId, reason: "Неизвестный режим манёвра: " + o.maneuverMode });
      continue;
    }
    let fireTargetId = o.fireTargetId;
    if (fireTargetId !== undefined && fireTargetId !== null) {
      let t = state.units.find((u) => u && u.id === fireTargetId);
      if (!t && taskOrder) {
        const resolved = resolveContactTargetId(state, side, fireTargetId);
        t = resolved ? state.units.find((u) => u && u.id === resolved) : null;
        if (t) fireTargetId = resolved;
        else {
          fireTargetId = null;
          t = null;
        }
      }
      if (fireTargetId !== null && (!t || sideGroup(t.side) === sideGroup(unit.side))) {
        skipped.push({ unitId: o.unitId, reason: "Недопустимая цель огня." });
        continue;
      }
      if (fireTargetId !== null && knownDestroyedBySide(state, side, fireTargetId)) {
        fireTargetId = null;
      }
    }
    if (o.maneuverMode) unit.maneuverMode = o.maneuverMode;
    if (o.tacticalAction !== undefined) unit.tacticalAction = o.tacticalAction;
    if (o.fireTargetId !== undefined) unit.fireTargetId = fireTargetId;
    if (o.sector !== undefined) unit.sector = o.sector ? deepClone(o.sector) : null;
    if (o.targetObjectiveId !== undefined) unit.targetObjectiveId = o.targetObjectiveId;
    const wantsRoute = (o.route !== undefined && o.route !== null) || (Array.isArray(o.waypoints) && o.waypoints.length > 0);
    if (wantsRoute) {
      let route;
      if (taskOrder && o.route && typeof o.route === "object" && !Array.isArray(o.route) && o.route.taskGoal) {
        route = deepClone(o.route);
        if (!Array.isArray(route.waypoints) || !route.waypoints.length) route.waypoints = [deepClone(route.taskGoal)];
        route.waypoints = route.waypoints.map((p) => posOf(p)).filter(Boolean);
        route.maneuverMode = o.maneuverMode ?? route.maneuverMode ?? unit.maneuverMode;
        if (route.maneuverRoute && route.maneuverRoute.mode && route.maneuverRoute.mode !== route.maneuverMode) {
          // Путь тот же, меняется только режим движения по нему.
          route.maneuverRoute.mode = route.maneuverMode;
        }
        if (!route.maneuverRoute) {
          route.points = Array.isArray(route.points) ? route.points : [];
          route.waypointsReached = 0;
        }
      } else route = normalizeRouteForUnit(state, unit, o, view);
      if (route) {
        unit.route = route;
        recomputeEta(state, unit);
      }
    } else if (o.route === null || o.waypoints === undefined || (Array.isArray(o.waypoints) && !o.waypoints.length)) {
      // удержание / огневая задача без маршрута — прежний маршрут снимается
      if (o.route === null) {
        unit.route = null;
        unit.etaMin = 0;
        unit.etaTurns = 0;
      }
    }
    if (taskOrder && o.taskSlot && Number.isInteger(o.taskSlot.index)) unit.aiTaskSlot = { areaId: o.taskSlot.areaId ?? null, index: o.taskSlot.index, ...(Number.isFinite(o.taskSlot.rearDeg) ? { rearDeg: o.taskSlot.rearDeg } : {}) };
    if (taskOrder && !unit.aiInitialPos && unit.position) {
      unit.aiInitialPos = deepClone(posOf(unit.position));
    }
    if (taskOrder && o.taskType === "defense" && !unit.aiDefenseAnchor && unit.position) {
      unit.aiDefenseAnchor = deepClone(posOf(unit.position));
    }
    if (taskOrder && state?.engineering) {
      if (o.digIn === true) {
        try { startDigging(state.engineering, { unitId: unit.id, position: unit.position, season: soilSeasonFor(state.season) }, unit); } catch { /* ignore */ }
      }
      if (o.obstacle && typeof o.obstacle === "object") {
        try { startSquadObstacle(state, unit, o.obstacle); } catch { /* ignore */ }
      }
    }
    unit.order = {
      maneuverMode: unit.maneuverMode,
      tacticalAction: unit.tacticalAction ?? null,
      fireTargetId: unit.fireTargetId ?? null,
      issuedTurn: state.turn,
      source: "ai",
    };
    const reason = o.reason ?? "";
    state.log.push({
      turn: state.turn,
      time: typeof state.clock === "string" ? state.clock : null,
      simTimeMin: state.simTimeMin ?? 0,
      phase: "ai",
      unitId: unit.id,
      side: unit.side,
      category: "ИИ",
      text: "ИИ " + sideRu(side) + ": " + (reason || ((unit.name ?? unit.id) + ": приказ принят.")),
      details: { tacticalAction: unit.tacticalAction ?? null, maneuverMode: unit.maneuverMode, fireTargetId: unit.fireTargetId ?? null, role: o.role ?? null, reason },
    });
    applied.push({ unitId: unit.id, tacticalAction: unit.tacticalAction ?? null, maneuverMode: unit.maneuverMode, fireTargetId: unit.fireTargetId ?? null, role: o.role ?? null, reason });
  }
  return { ok: true, side, applied, skipped };
}

// ------------------------------------------------------------------ артиллерия ИИ (только по Known)

/**
 * planAiFireSupport(state, side, { view, params }) — план огневой поддержки стороны side.
 * view — только разведкартина стороны (buildIntelViewForSide). Без view огонь не планируется.
 * Цели — контакты detected/identified из view; батареи — свои батареи стороны.
 * Возвращает { side, requests: [{ batteryId, target, targetContactId, ammoType, fireMode, task, taiId, reason }], skipped: [{ contactId, reason }] }.
 */
export function planAiFireSupport(state, side = "rf", options = {}) {
  const g = normalizeFireSide(side) ?? "rf";
  const requests = [];
  const skipped = [];
  const view = options && options.view && typeof options.view === "object" ? options.view : null;
  if (!view) return { side: g, requests, skipped: [{ contactId: null, reason: "no_view" }], reason: "Разведкартина не передана — артиллерия не вызывается." };
  const viewSide = normalizeFireSide(view.side ?? view.observerSide ?? null);
  if (viewSide && viewSide !== g) return { side: g, requests, skipped: [{ contactId: null, reason: "view_side_mismatch" }], reason: "Разведкартина принадлежит другой стороне." };
  const fs = state?.fireSupport;
  if (!fs || !Array.isArray(fs.batteries)) return { side: g, requests, skipped, reason: "Нет батарей." };
  const params = options.params ?? FIRE_SUPPORT_PARAMS.ai ?? {};
  const contacts = knownContactsForSide(state, g, view);
  const own = Array.isArray(view.ownUnits) ? view.ownUnits : Array.isArray(view.friendlyUnits) ? view.friendlyUnits : [];
  const batteries = fs.batteries.filter((b) => b && normalizeFireSide(b.side) === g).sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const scored = [];
  for (const c of contacts) {
    if (c.stale && params.staleAllowed !== true) { skipped.push({ contactId: c.contactId, reason: "stale" }); continue; }
    if (Number.isFinite(c.ageTurns) && c.ageTurns > (params.maxAgeTurns ?? 2)) { skipped.push({ contactId: c.contactId, reason: "too_old" }); continue; }
    if (Number.isFinite(c.uncertaintyRadiusM) && c.uncertaintyRadiusM > (params.maxUncertaintyM ?? 150)) { skipped.push({ contactId: c.contactId, reason: "uncertain" }); continue; }
    let nearOwn = Infinity;
    for (const o of own) {
      const p = o?.position ?? o?.worldPosition;
      if (!p) continue;
      try { nearOwn = Math.min(nearOwn, distanceMeters(p, c.position)); } catch { /* позиция не разбирается */ }
    }
    if (nearOwn < (params.minFriendlyDistanceM ?? 300)) { skipped.push({ contactId: c.contactId, reason: "friendly_near" }); continue; }
    const cls = String(c.reportedClass ?? "unknown").toLowerCase();
    const w = params.classWeight?.[cls] ?? params.classWeight?.unknown ?? 1;
    const score = w * (c.level === "identified" ? 1.2 : 1) / (1 + (c.ageTurns || 0));
    scored.push({ c, score });
  }
  scored.sort((a, b) => (b.score - a.score) || String(a.c.contactId).localeCompare(String(b.c.contactId)));
  const maxReq = params.maxRequestsPerTurn ?? 1;
  const used = new Set();
  for (const { c } of scored) {
    if (requests.length >= maxReq) break;
    let chosen = null;
    for (const b of batteries) {
      if (used.has(b.id)) continue;
      if ((b.ammo?.he ?? 0) <= 0) continue;
      const doctrineSet = Boolean(state?.doctrines?.[g] ?? state?.doctrine?.[g]);
      const allowDetected = doctrineSet ? false : (params.fireOnDetectedUnidentified === true);
      const prev = previewFireMission(state, {
        side: g,
        batteryId: b.id,
        target: c.position,
        ammoType: "he",
        fireMode: c.level === "identified" ? "planned" : "unplanned",
        task: "suppress",
        confirmed: c.level === "identified" || (c.level === "detected" && allowDetected),
        uncertaintyRadiusM: c.level === "identified" || allowDetected ? (allowDetected && c.level !== "identified" ? 0 : (c.uncertaintyRadiusM ?? 0)) : (c.uncertaintyRadiusM ?? 0),
      });
      if (!prev.ok) continue;
      const score = (prev.roundsAllowedThisTurn ?? 0) * 1000 + (b.ammo?.he ?? 0) - (prev.rangeM ?? 0) / 1000;
      if (!chosen || score > chosen.score) chosen = { b, prev, score };
    }
    if (!chosen) { skipped.push({ contactId: c.contactId, reason: "no_battery" }); continue; }
    used.add(chosen.b.id);
    requests.push({
      side: g,
      batteryId: chosen.b.id,
      target: deepClone(c.position),
      targetContactId: c.contactId,
      ammoType: "he",
      fireMode: c.level === "identified" ? "planned" : "unplanned",
      task: "suppress",
      taiId: null,
      confirmed: c.level === "identified" || (c.level === "detected" && (Boolean(state?.doctrines?.[g] ?? state?.doctrine?.[g]) ? false : params.fireOnDetectedUnidentified === true)),
      uncertaintyRadiusM: c.uncertaintyRadiusM ?? 0,
      reason: "Контакт " + c.contactId + " (" + c.level + ") — огонь батареи " + chosen.b.id + ".",
    });
  }
  return { side: g, requests, skipped };
}

/**
 * applyAiFireSupport(state, plan) — подаёт заявки плана через submitFireMission (те же проверки, что у игрока).
 */
export function applyAiFireSupport(state, plan) {
  const applied = [];
  const rejected = [];
  const side = normalizeFireSide(plan?.side ?? "rf");
  for (const req of Array.isArray(plan?.requests) ? plan.requests : []) {
    const res = submitFireMission(state, { ...req, side });
    if (res.ok) applied.push({ batteryId: req.batteryId, targetContactId: req.targetContactId, missionIds: res.missionIds });
    else rejected.push({ batteryId: req.batteryId, targetContactId: req.targetContactId, reason: res.reason });
  }
  return { ok: true, side, applied, rejected };
}
