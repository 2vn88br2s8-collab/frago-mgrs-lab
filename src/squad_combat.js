// src/squad_combat.js — Волна 2 (@WARNO):
// Поиндивидуальная стрельба каждого бойца в составе подразделения.
// Чистый ES-модуль без DOM и только детерминированный RNG.
//
// Каждый боеспособный боец ведёт огонь отдельно из своего штатного оружия:
// собственная дальность, стойка, подавление и мораль, личный боекомплект,
// непрерывная метрическая LOS. Экипаж техники ведёт огонь из вооружения машины
// (основное орудие / крупнокалиберный пулемёт и спаренный пулемёт).
// Попадания распределяются по конкретным бойцам (экипажу) цели; ранения
// накладываются моделью TCCC (light / moderate / severe, aidReceived = false).

import { createRng } from "./rng.js";
import { distanceMeters, toUtm } from "./mgrs.js";
import { resolveAssignedSquadFrontDeg } from "./engineering.js";
import VEHICLE_HEADING_PARAMS from "../data/vehicle_heading_params.json" with { type: "json" };
import DIRECT_FIRE_RULES from "../data/direct_fire_rules.json" with { type: "json" };
export { DIRECT_FIRE_RULES };
import {
  inflictWound, refreshSoldierMedicalState,
  computeSoldierTraining, computeUnitOodaSeconds, canOperateWeaponWithoutPenalty, ownWeaponIds,
} from "./soldier_model.js";
import { computeLineOfSight } from "./physical_los.js";
import {
  ensureVehicleDamageState,
  resolveAntiVehicleEngagementShot,
  getVehicleComponentModifiers,
  rollHitLocation,
  evaluatePersonalArmor,
  resolveInfantryBlastSplash,
} from "./combat_ballistics_bridge.js";

export const SQUAD_COMBAT_CONTRACT_VERSION = "1.0.0";

const DEFAULT_MAX_RANGE_M = 600;
export const SUPPRESSION_FIRE_THRESHOLD = 70;
export const MORALE_BREAK_THRESHOLD = 10;

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function r3(v) { return Math.round(v * 1000) / 1000; }

// ------------------------------------------------------------------ оружие

// kind: small_arms | frag | anti_armor | autocannon | tank_gun | hmg | aa | none
// penetrationMm — бронепробиваемость по катаной гомогенной броне (мм).
export const WEAPON_PROFILES = Object.freeze({
  ak74: { labelRu: "АК-74", kind: "small_arms", effectiveRangeM: 400, maxRangeM: 600, rounds: 3, baseHit: 0.30, penetrationMm: 6, lethality: 1.0, suppression: 5, ammo: 120 },
  ak74m: { labelRu: "АК-74М", kind: "small_arms", effectiveRangeM: 400, maxRangeM: 600, rounds: 3, baseHit: 0.30, penetrationMm: 6, lethality: 1.0, suppression: 5, ammo: 120 },
  aks74u: { labelRu: "АКС-74У", kind: "small_arms", effectiveRangeM: 200, maxRangeM: 400, rounds: 3, baseHit: 0.26, penetrationMm: 5, lethality: 0.9, suppression: 4, ammo: 120 },
  rpk74: { labelRu: "РПК-74", kind: "small_arms", effectiveRangeM: 600, maxRangeM: 800, rounds: 6, baseHit: 0.28, penetrationMm: 6, lethality: 1.0, suppression: 8, ammo: 180 },
  pkm: { labelRu: "ПКМ", kind: "small_arms", effectiveRangeM: 800, maxRangeM: 1000, rounds: 8, baseHit: 0.30, penetrationMm: 8, lethality: 1.15, suppression: 10, ammo: 300 },
  nsv: { labelRu: "НСВ-12,7", kind: "hmg", effectiveRangeM: 1000, maxRangeM: 1500, rounds: 6, baseHit: 0.26, penetrationMm: 20, lethality: 1.6, suppression: 12, ammo: 150 },
  svd: { labelRu: "СВД", kind: "small_arms", effectiveRangeM: 800, maxRangeM: 1200, rounds: 1, baseHit: 0.55, penetrationMm: 8, lethality: 1.3, suppression: 6, ammo: 40 },
  pm_pistol: { labelRu: "ПМ", kind: "small_arms", effectiveRangeM: 25, maxRangeM: 50, rounds: 2, baseHit: 0.30, penetrationMm: 2, lethality: 0.7, suppression: 2, ammo: 16 },
  rpg7: { labelRu: "РПГ-7", kind: "anti_armor", effectiveRangeM: 300, maxRangeM: 500, rounds: 1, baseHit: 0.45, penetrationMm: 300, lethality: 1.5, suppression: 12, ammo: 3, blast: true },
  rpg7_pg7vl: { labelRu: "РПГ-7 (ПГ-7ВЛ)", kind: "anti_armor", effectiveRangeM: 300, maxRangeM: 500, rounds: 1, baseHit: 0.45, penetrationMm: 500, lethality: 1.5, suppression: 12, ammo: 3, blast: true },
  rpg26: { labelRu: "РПГ-26", kind: "anti_armor", effectiveRangeM: 170, maxRangeM: 250, rounds: 1, baseHit: 0.45, penetrationMm: 440, lethality: 1.4, suppression: 10, ammo: 1, blast: true },
  gp25: { labelRu: "ГП-25", kind: "frag", effectiveRangeM: 300, maxRangeM: 400, minRangeM: 30, rounds: 1, baseHit: 0.30, penetrationMm: 0, lethality: 1.1, suppression: 10, ammo: 10, blast: true },
  ags17: { labelRu: "АГС-17", kind: "frag", effectiveRangeM: 800, maxRangeM: 1700, rounds: 4, baseHit: 0.22, penetrationMm: 0, lethality: 1.2, suppression: 12, ammo: 60, blast: true },
  fagot: { labelRu: "ПТРК «Фагот»", kind: "anti_armor", effectiveRangeM: 2000, maxRangeM: 2500, rounds: 1, baseHit: 0.70, penetrationMm: 460, lethality: 1.5, suppression: 10, ammo: 3, guided: true },
  stugna: { labelRu: "ПТРК «Стугна-П»", kind: "anti_armor", effectiveRangeM: 2500, maxRangeM: 5000, rounds: 1, baseHit: 0.75, penetrationMm: 800, lethality: 1.5, suppression: 10, ammo: 3, guided: true },
  javelin: { labelRu: "FGM-148 Javelin", kind: "anti_armor", effectiveRangeM: 2500, maxRangeM: 4000, rounds: 1, baseHit: 0.80, penetrationMm: 750, lethality: 1.5, suppression: 10, ammo: 1, guided: true },
  igla: { labelRu: "ПЗРК «Игла»", kind: "aa", effectiveRangeM: 3000, maxRangeM: 5000, rounds: 0, baseHit: 0, penetrationMm: 0, lethality: 0, suppression: 0, ammo: 1 },
  stinger: { labelRu: "FIM-92 Stinger", kind: "aa", effectiveRangeM: 3000, maxRangeM: 4800, rounds: 0, baseHit: 0, penetrationMm: 0, lethality: 0, suppression: 0, ammo: 1 },
  mortar82: { labelRu: "82-мм миномёт", kind: "frag", effectiveRangeM: 3000, maxRangeM: 4000, minRangeM: 85, rounds: 2, baseHit: 0.18, penetrationMm: 0, lethality: 1.3, suppression: 14, ammo: 20, blast: true, indirect: true },
  // Вооружение техники
  "2a46_125mm": { labelRu: "125-мм пушка 2А46", kind: "tank_gun", effectiveRangeM: 2000, maxRangeM: 4000, rounds: 1, baseHit: 0.55, penetrationMm: 450, lethality: 2.0, suppression: 18, ammo: 39, blast: true },
  "2a42_30mm": { labelRu: "30-мм пушка 2А42", kind: "autocannon", effectiveRangeM: 1500, maxRangeM: 2000, rounds: 6, baseHit: 0.32, penetrationMm: 45, lethality: 1.5, suppression: 14, ammo: 500, blast: true },
  kpvt_14_5: { labelRu: "14,5-мм КПВТ", kind: "hmg", effectiveRangeM: 1000, maxRangeM: 2000, rounds: 8, baseHit: 0.28, penetrationMm: 30, lethality: 1.5, suppression: 12, ammo: 500 },
  pkt_coax: { labelRu: "7,62-мм спаренный ПКТ", kind: "small_arms", effectiveRangeM: 800, maxRangeM: 1000, rounds: 10, baseHit: 0.30, penetrationMm: 8, lethality: 1.1, suppression: 10, ammo: 2000 },
});

// Вооружение машин: основное оружие и спаренный пулемёт.
export const VEHICLE_ARMAMENT = Object.freeze({
  t72b: { labelRu: "Т-72Б", main: "2a46_125mm", coax: "pkt_coax" },
  bmp2: { labelRu: "БМП-2", main: "2a42_30mm", coax: "pkt_coax" },
  btr80: { labelRu: "БТР-80", main: "kpvt_14_5", coax: "pkt_coax" },
  ural_4320: { labelRu: "Урал-4320", main: null, coax: null },
});

// armorMm — эквивалент брони против средств поражения; crew — штатный экипаж.
export const VEHICLE_ARMOR = Object.freeze({
  t72b: { labelRu: "Т-72Б", armorMm: 500, integrity: 100 },
  bmp2: { labelRu: "БМП-2", armorMm: 33, integrity: 100 },
  btr80: { labelRu: "БТР-80", armorMm: 12, integrity: 100 },
  ural_4320: { labelRu: "Урал-4320", armorMm: 0, integrity: 60 },
});

const PROFILE_ALIASES = {
  t72: "t72b", t_72: "t72b", t72b: "t72b", tank: "t72b", mbt: "t72b",
  bmp: "bmp2", bmp2: "bmp2", bmp_2: "bmp2", ifv: "bmp2",
  btr: "btr80", btr80: "btr80", btr_80: "btr80", apc: "btr80",
  ural: "ural_4320", ural_4320: "ural_4320", ural4320: "ural_4320", truck: "ural_4320",
};

export function vehicleProfileOf(unit) {
  if (!unit) return null;
  const raw = unit.vehicleProfileId ?? unit.profileId ?? unit.vehicle?.profileId ?? unit.vehicleType ?? unit.vehicleClass ?? null;
  if (raw) {
    const k = String(raw).toLowerCase();
    if (PROFILE_ALIASES[k]) return PROFILE_ALIASES[k];
  }
  if (unit.kind === "vehicle" || unit.isVehicle) return "btr80";
  return null;
}

export function weaponProfile(weaponId) {
  if (weaponId && WEAPON_PROFILES[weaponId]) return { weaponId, ...WEAPON_PROFILES[weaponId] };
  return { weaponId: weaponId || "ak74", ...WEAPON_PROFILES.ak74, labelRu: weaponId ? String(weaponId) : "АК-74" };
}

const STANCE_STABILITY = { prone: 1.15, kneeling: 1.05, standing: 0.9, dug_in: 1.1, mounted: 1.0 };
const STANCE_EXPOSURE = { prone: 0.45, kneeling: 0.7, standing: 1.0, dug_in: 0.35, mounted: 1.0 };
const SEV_RU = { light: "лёгкое", moderate: "среднее", severe: "тяжёлое" };
const LOC_RU = { leg: "нога", arm: "рука", torso: "туловище", shoulder: "плечо", head: "голова" };
const LOCATIONS = ["leg", "arm", "torso", "shoulder", "head"];

export const SKIP_REASON_RU = Object.freeze({
  dead: "выбыл из строя",
  severe: "тяжёлое ранение — небоеспособен",
  unconscious: "без сознания",
  suppressed: "подавлен огнём",
  morale_broken: "мораль сломлена",
  no_ammo: "нет боекомплекта",
  out_of_range: "цель вне дальности оружия",
  too_close: "цель ближе минимальной дальности",
  los_blocked: "линия огня перекрыта (нет LOS)",
  aa_no_air_target: "ПЗРК — нет воздушной цели",
  no_weapon: "нет вооружения",
  vehicle_destroyed: "техника выведена из строя",
  weapon_disabled: "основное вооружение выведено из строя",
  no_visible_target: "нет видимой цели в пределах дальности",
  no_target: "живых целей не осталось",
  already_fired: "боевой ресурс ствола уже израсходован в этом ходу (1 ствол = 1 ресурс за ход)",
  not_assigned: "ствол распределён на другое атакующее отделение",
  target_not_known: "цель не входит в Known стороны",
});

// ------------------------------------------------------------------ состояние бойца

function med(s) { return s?.statuses || s?.medical || {}; }

function isDead(s) {
  if (!s) return true;
  if (s.alive === false) return true;
  const m = med(s);
  return m.casualtyStatus === "dead" || m.consciousness === "dead";
}

function woundLevelOf(s) {
  const m = med(s);
  return m.woundLevel ?? m.worstWound ?? "none";
}

function isAliveTarget(s) {
  return Boolean(s) && !isDead(s);
}

/** Причина, по которой боец не может вести огонь (по состоянию), либо null. */
export function shooterInability(s) {
  if (!s) return "dead";
  if (isDead(s)) return "dead";
  const m = med(s);
  if (m.consciousness === "unconscious") return "unconscious";
  if (woundLevelOf(s) === "severe") return "severe";
  if (m.combatEffectiveness === 0 && woundLevelOf(s) !== "none") return "severe";
  return null;
}

function isCombatCapable(s) { return shooterInability(s) === null; }

function suppressionOf(s, unit) {
  const personal = med(s).suppression;
  const u = unit?.suppression;
  return Math.max(typeof personal === "number" ? personal : 0, typeof u === "number" ? u : 0);
}

function moraleOf(s) {
  const m = med(s).morale;
  return typeof m === "number" ? m : 100;
}

function stanceOf(s, unit) {
  return s?.posture ?? s?.stance ?? s?.physics?.posture ?? unit?.posture ?? "standing";
}

function soldierName(s) {
  if (!s) return "боец";
  const base = s.shortName || s.fullName || s.name || s.id || "боец";
  return s.callsign ? `${base} «${s.callsign}»` : base;
}

function unitAnchor(unit) {
  if (!unit) return null;
  if (unit.position && typeof unit.position.lat === "number" && typeof unit.position.lon === "number") return unit.position;
  if (typeof unit.lat === "number" && typeof unit.lon === "number") return { lat: unit.lat, lon: unit.lon };
  if (unit.pos && typeof unit.pos.lat === "number") return unit.pos;
  return null;
}

// Индивидуальная позиция бойца учитывается, только если она задана явно
// (position / combatPosition): физическая поза при генерации взвода привязана
// к якорю шаблона и не обязана совпадать с позицией подразделения на карте.
function shooterPos(s, unit) {
  const p = s?.combatPosition ?? s?.position;
  if (p && typeof p.lat === "number" && typeof p.lon === "number") return p;
  if (typeof s?.lat === "number" && typeof s?.lon === "number") return { lat: s.lat, lon: s.lon };
  return unitAnchor(unit);
}

function primaryWeaponId(s) {
  return s?.weaponId ?? s?.loadout?.primaryWeaponId ?? s?.primaryWeaponId ?? s?.equipment?.primaryWeapon?.weaponId ?? "ak74";
}

function secondaryWeaponId(s) {
  return s?.secondaryWeaponId ?? s?.loadout?.secondaryWeaponId ?? s?.equipment?.secondaryWeapon?.weaponId ?? null;
}

// ------------------------------------------------------------------ боекомплект

function ensureAmmoStore(s) {
  if (!s.combat || typeof s.combat !== "object") s.combat = {};
  if (!s.combat.ammo || typeof s.combat.ammo !== "object") s.combat.ammo = {};
  return s.combat.ammo;
}

/** Остаток личного БК бойца для оружия (инициализируется штатной нормой). */
export function soldierAmmoFor(s, weaponId) {
  if (!s) return 0;
  if (typeof s.ammo === "number" && (weaponId === primaryWeaponId(s))) return s.ammo;
  if (s.ammo && typeof s.ammo === "object" && typeof s.ammo[weaponId] === "number") return s.ammo[weaponId];
  const store = ensureAmmoStore(s);
  if (typeof store[weaponId] !== "number") store[weaponId] = weaponProfile(weaponId).ammo;
  return store[weaponId];
}

function spendAmmo(s, weaponId, n) {
  if (typeof s.ammo === "number" && weaponId === primaryWeaponId(s)) {
    const spent = Math.min(n, s.ammo);
    s.ammo -= spent;
    return spent;
  }
  if (s.ammo && typeof s.ammo === "object" && typeof s.ammo[weaponId] === "number") {
    const spent = Math.min(n, s.ammo[weaponId]);
    s.ammo[weaponId] -= spent;
    return spent;
  }
  const store = ensureAmmoStore(s);
  const cur = soldierAmmoFor(s, weaponId);
  const spent = Math.min(n, cur);
  store[weaponId] = cur - spent;
  return spent;
}

function vehicleAmmoFor(unit, weaponId) {
  if (!unit.combat || typeof unit.combat !== "object") unit.combat = {};
  if (!unit.combat.ammoByWeapon || typeof unit.combat.ammoByWeapon !== "object") unit.combat.ammoByWeapon = {};
  if (typeof unit.combat.ammoByWeapon[weaponId] !== "number") unit.combat.ammoByWeapon[weaponId] = weaponProfile(weaponId).ammo;
  return unit.combat.ammoByWeapon[weaponId];
}

function spendVehicleAmmo(unit, weaponId, n) {
  const cur = vehicleAmmoFor(unit, weaponId);
  const spent = Math.min(n, cur);
  unit.combat.ammoByWeapon[weaponId] = cur - spent;
  return spent;
}

// ------------------------------------------------------------------ LOS

function xy(p) {
  const u = toUtm(p);
  return { x: u.eastingM, y: u.northingM };
}

function segIntersectT(a, b, c, d) {
  const rx = b.x - a.x; const ry = b.y - a.y;
  const sx = d.x - c.x; const sy = d.y - c.y;
  const den = rx * sy - ry * sx;
  if (Math.abs(den) < 1e-12) return null;
  const t = ((c.x - a.x) * sy - (c.y - a.y) * sx) / den;
  const u = ((c.x - a.x) * ry - (c.y - a.y) * rx) / den;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return t;
}

function pointInPoly(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]; const b = poly[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/** Интервалы [startM, endM] прохождения отрезка через полигон. */
function polygonIntervals(a, b, poly) {
  const D = Math.hypot(b.x - a.x, b.y - a.y);
  const ts = [0, 1];
  for (let i = 0; i < poly.length; i++) {
    const t = segIntersectT(a, b, poly[i], poly[(i + 1) % poly.length]);
    if (t !== null) ts.push(t);
  }
  ts.sort((x, y) => x - y);
  const out = [];
  for (let i = 0; i + 1 < ts.length; i++) {
    const mid = (ts[i] + ts[i + 1]) / 2;
    const p = { x: a.x + (b.x - a.x) * mid, y: a.y + (b.y - a.y) * mid };
    if (pointInPoly(p, poly) && ts[i + 1] - ts[i] > 1e-9) out.push([ts[i] * D, ts[i + 1] * D]);
  }
  return out;
}

function losObstaclesFor(context, from, to) {
  const list = [];
  const src = [];
  if (Array.isArray(context.obstacles)) src.push(...context.obstacles);
  if (Array.isArray(context.losObstacles)) src.push(...context.losObstacles);
  const polys = [];
  for (const b of context.scene?.buildings ?? []) polys.push({ ...b, type: b.type ?? "building" });
  for (const f of context.scene?.forests ?? []) polys.push({ ...f, type: f.type ?? "forest" });
  for (const o of src) if (Array.isArray(o?.polygon)) polys.push(o); else list.push(o);
  if (polys.length) {
    const a = xy(from); const b = xy(to);
    for (const pg of polys) {
      const poly = pg.polygon.map((p) => xy(p));
      for (const [s0, s1] of polygonIntervals(a, b, poly)) {
        list.push({ id: pg.id, type: pg.type ?? "building", startM: s0, endM: s1, heightM: pg.heightM, density: pg.density });
      }
    }
  }
  return list;
}

/**
 * Непрерывная метрическая LOS между стрелком и целью.
 * Возвращает { hasLOS, visibleFraction, distanceM }.
 */
export function checkShooterLos(from, to, shooter, targetUnit, context = {}, opts = {}) {
  if (context.hasLos === false) return { hasLOS: false, visibleFraction: 0, distanceM: null };
  if (opts.indirect) return { hasLOS: true, visibleFraction: 1, distanceM: null, indirect: true };
  const override = context.losByShooter?.[opts.shooterId];
  if (override === false) return { hasLOS: false, visibleFraction: 0, distanceM: null };
  if (!from || !to) return { hasLOS: context.hasLos !== false, visibleFraction: 1, distanceM: null };
  let D = 0;
  try { D = distanceMeters(from, to); } catch { D = 0; }
  if (!(D > 0.5)) return { hasLOS: true, visibleFraction: 1, distanceM: D };
  const targetProfile = vehicleProfileOf(targetUnit);
  const spec = {
    observer: from,
    target: to,
    observerStance: opts.observerStance ?? "standing",
    observerProfileId: opts.observerProfileId ?? "soldier",
    targetProfileId: targetProfile ?? "soldier",
    targetStance: opts.targetStance ?? targetUnit?.posture ?? (targetProfile ? "mounted" : "standing"),
    obstacles: losObstaclesFor(context, from, to),
  };
  if (context.landCoverRaster) spec.landCoverRaster = context.landCoverRaster;
  if (context.terrain !== undefined) spec.terrain = context.terrain;
  if (typeof context.earthCurvature === "boolean") spec.earthCurvature = context.earthCurvature;
  try {
    const res = computeLineOfSight(spec);
    return { hasLOS: Boolean(res.hasLOS), visibleFraction: typeof res.visibleFraction === "number" ? res.visibleFraction : (res.hasLOS ? 1 : 0), distanceM: res.distanceM, blockingPoint: res.blockingPoint ?? null };
  } catch {
    return { hasLOS: true, visibleFraction: 1, distanceM: D };
  }
}


// ------------------------------------------------------------------ курс корпуса техники

function isDeg(v) { return typeof v === "number" && Number.isFinite(v); }
function normDeg(v) { return ((v % 360) + 360) % 360; }

function utmEN(p) {
  if (!p) return null;
  try {
    const u = toUtm(p);
    const e = u?.eastingM ?? u?.easting;
    const n = u?.northingM ?? u?.northing;
    return isDeg(e) && isDeg(n) ? { e, n } : null;
  } catch {
    return null;
  }
}

/** Азимут a -> b, градусы от севера по часовой; null, если точки совпадают или не разобраны. */
function bearingBetween(a, b) {
  const A = utmEN(a); const B = utmEN(b);
  if (!A || !B) return null;
  const de = B.e - A.e; const dn = B.n - A.n;
  if (Math.hypot(de, dn) < 0.5) return null;
  return normDeg(Math.atan2(de, dn) * 180 / Math.PI);
}

function routePointsOf(unit) {
  const r = unit?.route;
  if (!r || typeof r !== "object") return null;
  if (Array.isArray(r.maneuverRoute?.points) && r.maneuverRoute.points.length) return r.maneuverRoute.points;
  if (Array.isArray(r.points) && r.points.length) return r.points;
  if (Array.isArray(r.waypoints) && r.waypoints.length) return r.waypoints;
  return null;
}

/** Направление текущего маршрута: от позиции к ближайшей следующей точке маршрута впереди. */
function currentRouteHeadingDeg(unit) {
  const pts = routePointsOf(unit);
  const here = unitAnchor(unit);
  if (!pts || !here) return null;
  const H = utmEN(here);
  if (!H) return null;
  let best = -1; let bestD = Infinity;
  const en = pts.map(utmEN);
  for (let i = 0; i < en.length; i++) {
    if (!en[i]) continue;
    const d = Math.hypot(en[i].e - H.e, en[i].n - H.n);
    if (d < bestD) { bestD = d; best = i; }
  }
  if (best < 0) return null;
  for (let j = best + 1; j < pts.length; j++) {
    const b = bearingBetween(here, pts[j]);
    if (b !== null) return b;
  }
  // Позиция на конце маршрута: направление последнего отрезка.
  for (let j = best - 1; j >= 0; j--) {
    const b = bearingBetween(pts[j], here);
    if (b !== null) return b;
  }
  return null;
}

function nearestKnownThreat(unit, context) {
  const rawSide = String(unit?.side ?? "zsu").trim().toLowerCase();
  const side = ["rf", "rus", "russia", "red", "hostile"].includes(rawSide) ? "rf" : (["zsu", "ua", "ukr", "ukraine", "blue", "friendly"].includes(rawSide) ? "zsu" : rawSide);
  const list = context?.knownThreatsBySide?.[side] ?? null;
  const here = unitAnchor(unit);
  if (!Array.isArray(list) || !here) return null;
  let best = null;
  for (const t of list) {
    const p = t?.position ?? t;
    const b = bearingBetween(here, p);
    if (b === null) continue;
    const A = utmEN(here); const B = utmEN(p);
    const d = Math.hypot(B.e - A.e, B.n - A.n);
    const id = String(t?.id ?? "");
    if (!best || d < best.d - 1e-6 || (Math.abs(d - best.d) <= 1e-6 && id < best.id)) best = { d, b, id };
  }
  return best ? best.b : null;
}

/**
 * Курс корпуса техники для расчёта ракурса попадания (0° = север, по часовой). Детерминированно, без RNG.
 * Башня отдельно не моделируется: один курс описывает корпус, экипаж ориентирует лобовую броню
 * по этому курсу (считается, что башня развёрнута по корпусу).
 * Порядок:
 *  1. Явный headingDeg, затем facingDeg.
 *  2. Движущаяся техника (есть активный маршрут): направление к следующей точке маршрута.
 *  3. Неподвижная техника (нет активного маршрута):
 *     a. Назначенный сектор / фронт (resolveAssignedSquadFrontDeg, тот же список приоритетов,
 *        что resolveSquadFrontDeg в src/engineering.js) и ближайшая ИЗВЕСТНАЯ угроза в пределах
 *        ±sectorThreatToleranceDeg от него — лицом по сектору; если угроза вне конуса — лицом к угрозе.
 *     b. Иначе, при наличии известной угрозы, — лицом к ближайшей известной угрозе
 *        (context.knownThreatsBySide, заполняет turn_engine из Known стороны; Actual не используется).
 *     c. Иначе — назначенный сектор / фронт, затем направление последнего движения
 *        (lastMoveHeadingDeg, записывается phaseMovement; иначе bearingDeg после движения).
 *     d. Иначе — значение по умолчанию для стороны: 270° для rf, 90° для остальных.
 * Возвращает { headingDeg, source }.
 */
export function resolveVehicleHullHeading(unit, context = {}) {
  if (isDeg(unit?.headingDeg)) return { headingDeg: normDeg(unit.headingDeg), source: "explicit_heading" };
  if (isDeg(unit?.facingDeg)) return { headingDeg: normDeg(unit.facingDeg), source: "explicit_facing" };

  const routeH = currentRouteHeadingDeg(unit);
  if (routeH !== null) return { headingDeg: routeH, source: "route" };

  const bearingFromMove = isDeg(unit?.bearingDeg)
    && (isDeg(unit?.lastMoveHeadingDeg) || unit?.movedThisTurn === true || Number(unit?.lastMove?.movedM) > 0);
  const lastMove = isDeg(unit?.lastMoveHeadingDeg) ? normDeg(unit.lastMoveHeadingDeg)
    : bearingFromMove ? normDeg(unit.bearingDeg)
      : null;

  // bearingDeg, записанный движением, — это направление последнего движения, а не назначенный сектор.
  const front = unit ? resolveAssignedSquadFrontDeg(bearingFromMove ? { ...unit, bearingDeg: undefined } : unit) : null;
  const hasFront = front !== null && front !== undefined;
  const threat = nearestKnownThreat(unit, context);

  if (threat !== null) {
    if (hasFront) {
      const diff = Math.abs(((threat - front + 540) % 360) - 180);
      if (diff <= VEHICLE_HEADING_PARAMS.sectorThreatToleranceDeg + 1e-9) {
        return { headingDeg: front, source: "sector_within_tolerance" };
      }
      return { headingDeg: threat, source: "known_threat_outside_sector" };
    }
    return { headingDeg: threat, source: "known_threat" };
  }
  if (hasFront) return { headingDeg: front, source: "sector" };
  if (lastMove !== null) return { headingDeg: lastMove, source: "last_move" };
  return { headingDeg: unit?.side === "rf" ? 270 : 90, source: "side_default" };
}

// ------------------------------------------------------------------ стрелки

function weaponsForSoldier(s) {
  const list = [primaryWeaponId(s)];
  const sec = secondaryWeaponId(s);
  if (sec && sec !== list[0] && WEAPON_PROFILES[sec] && !["pm_pistol"].includes(sec)) list.push(sec);
  if (Array.isArray(s?.extraWeapons)) for (const w of s.extraWeapons) if (!list.includes(w)) list.push(w);
  return list;
}

/**
 * Формирует список стрелков подразделения: каждый боец — отдельный стрелок
 * со своим оружием; экипаж техники — наводчик основного вооружения и
 * оператор спаренного пулемёта.
 */
function buildShooters(unit) {
  const soldiers = (unit.soldiers || []).filter(Boolean);
  const profile = vehicleProfileOf(unit);
  const out = [];
  if (profile) {
    const arm = VEHICLE_ARMAMENT[profile];
    const capable = soldiers.filter(isCombatCapable);
    const vMod = getVehicleComponentModifiers(unit);
    const destroyed = unit.destroyed === true || unit.combat?.destroyed === true || unit.damageState?.destroyed === true || (typeof unit.integrity === "number" && unit.integrity <= 0);
    const mainDisabled = !destroyed && !vMod.canFireMain;
    const gunner = capable.find((s) => /gunner/.test(s.billetId || "")) ?? capable[0] ?? null;
    const commander = capable.find((s) => s !== gunner && /commander/.test(s.billetId || "")) ?? capable.find((s) => s !== gunner) ?? null;
    if (arm.main) out.push({ soldier: gunner, weaponId: arm.main, vehicle: true, unit, role: "main", destroyed, weaponDisabled: mainDisabled, noCrew: !gunner });
    if (arm.coax && commander) out.push({ soldier: commander, weaponId: arm.coax, vehicle: true, unit, role: "coax", destroyed, weaponDisabled: false, noCrew: false });
    if (!arm.main && !arm.coax) {
      for (const s of soldiers) for (const w of weaponsForSoldier(s)) out.push({ soldier: s, weaponId: w, vehicle: false, unit });
    } else if (destroyed) {
      // Машина потеряна: спешенные живые бойцы ведут огонь из личного оружия.
      for (const s of soldiers) {
        if (!s || s.dismounted !== true) continue;
        for (const w of weaponsForSoldier(s)) out.push({ soldier: s, weaponId: w, vehicle: false, unit });
      }
    }
    return out;
  }
  for (const s of soldiers) for (const w of weaponsForSoldier(s)) out.push({ soldier: s, weaponId: w, vehicle: false, unit });
  return out;
}

function shooterRange(sh, targetUnit, context) {
  if (typeof context.rangeM === "number" && !(sh.soldier && (sh.soldier.combatPosition || sh.soldier.position))) return context.rangeM;
  const a = shooterPos(sh.soldier, sh.unit);
  const b = unitAnchor(targetUnit);
  if (a && b) {
    try { return distanceMeters(a, b); } catch { /* fallthrough */ }
  }
  return typeof context.rangeM === "number" ? context.rangeM : 250;
}

function staticSkip(sh) {
  if (sh.destroyed) return "vehicle_destroyed";
  if (sh.weaponDisabled) return "weapon_disabled";
  if (sh.vehicle && sh.noCrew) return "dead";
  const why = shooterInability(sh.soldier);
  if (why) return why;
  const w = weaponProfile(sh.weaponId);
  if (w.kind === "aa") return "aa_no_air_target";
  if (suppressionOf(sh.soldier, sh.unit) >= SUPPRESSION_FIRE_THRESHOLD) return "suppressed";
  if (moraleOf(sh.soldier) <= MORALE_BREAK_THRESHOLD) return "morale_broken";
  const ammo = sh.vehicle ? vehicleAmmoFor(sh.unit, sh.weaponId) : soldierAmmoFor(sh.soldier, sh.weaponId);
  if (!(ammo > 0)) return "no_ammo";
  return null;
}

function maxRangeFor(sh, context) {
  if (typeof context.maxRangeM === "number") return context.maxRangeM;
  return weaponProfile(sh.weaponId).maxRangeM ?? DEFAULT_MAX_RANGE_M;
}

function filterShootersInWeaponRange(ready, targetUnit, context) {
  return ready.filter((sh) => {
    const d = shooterRange(sh, targetUnit, context);
    const w = weaponProfile(sh.weaponId);
    return d <= maxRangeFor(sh, context) && d >= (w.minRangeM ?? 0);
  });
}

/** Та же проверка дальности, по которой canSquadEngage отказывает в огне из-за дальности. */
export function squadWeaponRangeCheck(attackerUnit, targetUnit, context = {}) {
  if (!attackerUnit || !targetUnit) return false;
  const ready = buildShooters(attackerUnit).filter((sh) => !staticSkip(sh));
  return filterShootersInWeaponRange(ready, targetUnit, context).length > 0;
}

/**
 * Проверяет, может ли подразделение открыть огонь по цели.
 * @param {object} attackerUnit
 * @param {object} targetUnit
 * @param {object} [context]
 */
export function canSquadEngage(attackerUnit, targetUnit, context = {}) {
  if (!attackerUnit || !targetUnit) {
    return { ok: false, reason: "Нет стрелка или цели", rangeM: null, ableShooters: 0 };
  }
  if (attackerUnit.id === targetUnit.id || attackerUnit.side === targetUnit.side) {
    return { ok: false, reason: "Нельзя вести огонь по своим", rangeM: 0, ableShooters: 0 };
  }
  const all = buildShooters(attackerUnit);
  const combatCapable = all.filter((sh) => sh.soldier && isCombatCapable(sh.soldier) && !sh.destroyed && !sh.weaponDisabled);
  const ableShooters = new Set(combatCapable.map((sh) => sh.soldier.id ?? sh.soldier)).size;
  if (combatCapable.length === 0) {
    const onlyWeaponDisabled = all.some((sh) => sh.weaponDisabled && sh.soldier && isCombatCapable(sh.soldier) && !sh.destroyed);
    return { ok: false, reason: onlyWeaponDisabled ? "Основное вооружение выведено из строя" : "Нет боеспособных бойцов", rangeM: null, ableShooters: 0 };
  }
  const targetProfile = vehicleProfileOf(targetUnit);
  const targets = (targetUnit.soldiers || []).filter(isAliveTarget);
  const vehicleAlive = targetProfile && targetUnit.destroyed !== true && targetUnit.damageState?.destroyed !== true && !(typeof targetUnit.integrity === "number" && targetUnit.integrity <= 0);
  if (targets.length === 0 && !vehicleAlive) {
    return { ok: false, reason: "Цель уже выведена из строя", rangeM: null, ableShooters };
  }
  const posA = unitAnchor(attackerUnit);
  const posB = unitAnchor(targetUnit);
  const rangeM = typeof context.rangeM === "number"
    ? context.rangeM
    : (posA && posB ? Math.round(distanceMeters(posA, posB)) : 250);
  if (context.hasLos === false) {
    return { ok: false, reason: "Нет прямой видимости (LOS перекрыта)", rangeM, ableShooters };
  }
  const ready = all.filter((sh) => !staticSkip(sh));
  if (ready.length === 0) {
    const reasons = all.map(staticSkip).filter(Boolean);
    const why = reasons.includes("no_ammo") ? "нет боекомплекта" : (reasons.includes("weapon_disabled") ? "основное вооружение выведено из строя" : (reasons.includes("suppressed") ? "стрелки подавлены огнём" : "нет готовых к стрельбе бойцов"));
    return { ok: false, reason: `Огонь невозможен: ${why}`, rangeM, ableShooters };
  }
  const inRange = filterShootersInWeaponRange(ready, targetUnit, context);
  if (inRange.length === 0) {
    const maxRangeM = Math.max(...ready.map((sh) => maxRangeFor(sh, context)));
    if (typeof context.maxRangeM === "number" || maxRangeM <= DEFAULT_MAX_RANGE_M || rangeM > maxRangeM) {
      return { ok: false, reason: `Дистанция ${rangeM} м превышает дальность (${maxRangeM} м)`, rangeM, ableShooters };
    }
    return { ok: false, reason: `Дистанция ${rangeM} м вне дальности оружия стрелков`, rangeM, ableShooters };
  }
  if (context.skipLosCheck === true) {
    return { ok: true, reason: "Огонь разрешён", rangeM, ableShooters };
  }
  const withLos = inRange.filter((sh) => checkShooterLos(shooterPos(sh.soldier, sh.unit), unitAnchor(targetUnit), sh.soldier, targetUnit, context, {
    shooterId: sh.soldier?.id, observerStance: stanceOf(sh.soldier, sh.unit), observerProfileId: sh.vehicle ? vehicleProfileOf(sh.unit) : "soldier", indirect: weaponProfile(sh.weaponId).indirect,
  }).hasLOS);
  if (withLos.length === 0) {
    return { ok: false, reason: "Нет прямой видимости (LOS перекрыта)", rangeM, ableShooters };
  }
  return { ok: true, reason: "Огонь разрешён", rangeM, ableShooters };
}

// ------------------------------------------------------------------ попадания

// ------------------------------------------------------------------ индивидуальное укрытие бойца

// hit — множитель вероятности попадания; suppression — множитель входящего подавления;
// severity — множитель вероятности тяжёлого ранения; exposure — заметность цели для выбора стрелком.
export const COVER_PROFILES = Object.freeze({
  open: { id: "open", labelRu: "открытое место", hit: 1.0, suppression: 1.0, severity: 1.0, exposure: 1.0 },
  fold: { id: "fold", labelRu: "складка местности", hit: 0.65, suppression: 0.75, severity: 0.75, exposure: 0.65 },
  crater: { id: "crater", labelRu: "воронка", hit: 0.62, suppression: 0.72, severity: 0.72, exposure: 0.62 },
  forest: { id: "forest", labelRu: "лес", hit: 0.60, suppression: 0.70, severity: 0.70, exposure: 0.55 },
  building: { id: "building", labelRu: "здание", hit: 0.40, suppression: 0.50, severity: 0.45, exposure: 0.40 },
  trench: { id: "trench", labelRu: "окоп", hit: 0.28, suppression: 0.38, severity: 0.30, exposure: 0.28 },
  dugout: { id: "dugout", labelRu: "блиндаж", hit: 0.22, suppression: 0.30, severity: 0.25, exposure: 0.22 },
  armor: { id: "armor", labelRu: "за бронёй", hit: 0.35, suppression: 0.45, severity: 0.40, exposure: 0.35 },
});

const COVER_ALIASES = {
  open: "open", none: "open", field: "open", "открыто": "open", "открытое место": "open",
  fold: "fold", terrain_fold: "fold", depression: "fold", "складка": "fold",
  crater: "crater", shell_hole: "crater", "воронка": "crater",
  forest: "forest", woods: "forest", wood: "forest", trees: "forest", "лес": "forest",
  building: "building", urban: "building", house: "building", ruins: "building", "здание": "building",
  trench: "trench", foxhole: "trench", "окоп": "trench",
  dugout: "dugout", bunker: "dugout", dug_in: "dugout", "блиндаж": "dugout",
  armor: "armor", vehicle: "armor", "броня": "armor",
};

const COVER_RANK = { open: 0, fold: 1, crater: 1, forest: 2, armor: 3, building: 4, trench: 5, dugout: 6 };

function coverFromFraction(v) {
  // Числовое укрытие 0..1: 0 — открыто, 1 — полное укрытие.
  const c = clamp(v, 0, 1);
  const hit = clamp(1 - c, 0.15, 1);
  return { id: "custom", labelRu: `укрытие ${Math.round(c * 100)}%`, hit, suppression: clamp(1 - 0.65 * c, 0.3, 1), severity: clamp(1 - 0.7 * c, 0.25, 1), exposure: hit, fraction: c };
}

/** Нормализует описание укрытия (строка / число / объект) в профиль укрытия либо null. */
export function normalizeCover(desc) {
  if (desc === undefined || desc === null || desc === "") return null;
  if (typeof desc === "number") return Number.isFinite(desc) ? coverFromFraction(desc > 1 ? desc / 100 : desc) : null;
  if (typeof desc === "string") {
    const k = COVER_ALIASES[desc.toLowerCase().trim()];
    return k ? { ...COVER_PROFILES[k] } : null;
  }
  if (typeof desc === "object") {
    const t = desc.type ?? desc.kind ?? desc.cover ?? desc.id ?? desc.name;
    if (typeof t === "string") {
      const base = normalizeCover(t);
      if (base) {
        if (typeof desc.hitMultiplier === "number") base.hit = clamp(desc.hitMultiplier, 0.05, 1.5);
        return base;
      }
    }
    if (typeof desc.factor === "number") return coverFromFraction(desc.factor);
    if (typeof desc.value === "number") return coverFromFraction(desc.value);
    if (typeof t === "number") return coverFromFraction(t);
  }
  return null;
}

function lookupById(map, id) {
  if (!map || id == null) return undefined;
  if (typeof map.get === "function") return map.get(id);
  return map[id];
}

function coverAreasOf(context) {
  const areas = [];
  const push = (o, fallbackType) => {
    if (o && Array.isArray(o.polygon) && o.polygon.length >= 3) areas.push({ polygon: o.polygon, type: o.cover ?? o.coverType ?? o.type ?? fallbackType });
  };
  if (Array.isArray(context.coverAreas)) for (const a of context.coverAreas) push(a);
  if (Array.isArray(context.obstacles)) for (const o of context.obstacles) push(o);
  for (const b of context.scene?.buildings ?? []) push(b, "building");
  for (const f of context.scene?.forests ?? []) push(f, "forest");
  for (const t of context.scene?.trenches ?? []) push(t, "trench");
  const terr = context.terrain;
  if (terr && typeof terr === "object" && !Array.isArray(terr)) {
    if (Array.isArray(terr.coverAreas)) for (const a of terr.coverAreas) push(a);
    if (Array.isArray(terr.areas)) for (const a of terr.areas) push(a);
  }
  return areas;
}

function localCoverAt(position, context) {
  if (!position) return null;
  if (typeof context.coverAtPosition === "function") {
    try {
      const v = normalizeCover(context.coverAtPosition(position));
      if (v) return v;
    } catch { /* ignore */ }
  }
  const areas = coverAreasOf(context);
  if (!areas.length) return null;
  let p;
  try { p = xy(position); } catch { return null; }
  let best = null;
  for (const a of areas) {
    let poly;
    try { poly = a.polygon.map((q) => xy(q)); } catch { continue; }
    if (!pointInPoly(p, poly)) continue;
    const c = normalizeCover(a.type);
    if (!c) continue;
    if (!best || (COVER_RANK[c.id] ?? 0) > (COVER_RANK[best.id] ?? 0)) best = c;
  }
  return best;
}

function hasExplicitPos(s) {
  const p = s?.combatPosition ?? s?.position;
  return Boolean((p && typeof p.lat === "number" && typeof p.lon === "number") || (typeof s?.lat === "number" && typeof s?.lon === "number"));
}

/**
 * Персональное укрытие конкретного бойца:
 * context.coverBySoldierId → soldier.cover → локальное укрытие в точке бойца → укрытие подразделения.
 * Возвращает { cover, source }; cover = null, если укрытие не задано.
 */
export function resolveSoldierCover(soldier, unit, context = {}) {
  const byId = normalizeCover(lookupById(context.coverBySoldierId, soldier?.id));
  if (byId) return { cover: byId, source: "context.coverBySoldierId" };
  const own = normalizeCover(soldier?.cover ?? soldier?.coverType ?? soldier?.inCover);
  if (own) return { cover: own, source: "soldier.cover" };
  if (hasExplicitPos(soldier)) {
    const local = localCoverAt(shooterPos(soldier, unit), context);
    if (local) return { cover: local, source: "position" };
  } else if (!(unit?.soldiers || []).some((s) => s && s !== soldier && hasExplicitPos(s))) {
    // Ни у кого в подразделении нет своих координат — локальное укрытие по точке подразделения.
    const local = localCoverAt(unitAnchor(unit), context);
    if (local) return { cover: local, source: "position" };
  }
  const unitCover = normalizeCover(unit?.coverType ?? (typeof unit?.cover === "string" || (unit?.cover && typeof unit.cover === "object") ? unit.cover : undefined));
  if (unitCover) return { cover: unitCover, source: "unit" };
  return { cover: null, source: "none" };
}

function threatOf(s) {
  const role = String(s?.billetId ?? s?.role ?? "").toLowerCase();
  const w = String(primaryWeaponId(s) ?? "");
  let t = 1.0;
  if (/machine_gun|machinegun/.test(role) || w === "pkm" || w === "rpk74" || w === "nsv") t = Math.max(t, 1.6);
  if (/grenadier/.test(role) || /^rpg/.test(w) || w === "gp25" || w === "ags17") t = Math.max(t, 1.55);
  if (/atgm/.test(role) || ["fagot", "stugna", "javelin"].includes(w)) t = Math.max(t, 1.6);
  if (/sniper/.test(role) || w === "svd") t = Math.max(t, 1.7);
  if (/leader|commander|sergeant|officer/.test(role)) t = Math.max(t, 1.4);
  if (/gunner/.test(role)) t = Math.max(t, 1.45);
  return t;
}

function exposureOf(soldier, unit, cover) {
  const stanceExp = STANCE_EXPOSURE[stanceOf(soldier, unit)] ?? 1;
  const coverExp = cover ? cover.exposure : 0.85;
  return clamp(stanceExp * coverExp, 0.03, 1.2);
}

function pairDistance(sh, targetSoldier, targetUnit, context) {
  const shooterHas = sh.soldier && (sh.soldier.combatPosition || sh.soldier.position);
  const targetHas = targetSoldier && (targetSoldier.combatPosition || targetSoldier.position);
  if (typeof context.rangeM === "number" && !shooterHas && !targetHas) return context.rangeM;
  const a = shooterPos(sh.soldier, sh.unit);
  const b = targetSoldier ? shooterPos(targetSoldier, targetUnit) : unitAnchor(targetUnit);
  if (a && b) {
    try { return distanceMeters(a, b); } catch { /* fallthrough */ }
  }
  return typeof context.rangeM === "number" ? context.rangeM : 250;
}

function pairLosOverride(context, shooterId, targetId) {
  const m = context.losByPair;
  if (!m || shooterId == null || targetId == null) return undefined;
  const get = (k) => (typeof m.get === "function" ? m.get(k) : m[k]);
  for (const k of [`${shooterId}|${targetId}`, `${shooterId}->${targetId}`, `${shooterId}:${targetId}`]) {
    const v = get(k);
    if (v !== undefined) return v;
  }
  const row = get(shooterId);
  if (row && typeof row === "object") {
    const v = typeof row.get === "function" ? row.get(targetId) : row[targetId];
    if (v !== undefined) return v;
  }
  return undefined;
}

function losOverrideValue(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return { hasLOS: v, visibleFraction: v ? 1 : 0, distanceM: null, override: true };
  if (typeof v === "number") return { hasLOS: v > 0, visibleFraction: clamp(v, 0, 1), distanceM: null, override: true };
  if (typeof v === "object") {
    const has = v.hasLOS ?? v.visible ?? v.los;
    const frac = typeof v.visibleFraction === "number" ? v.visibleFraction : (has ? 1 : 0);
    return { hasLOS: Boolean(has ?? frac > 0), visibleFraction: frac, distanceM: null, override: true };
  }
  return null;
}

/** Индивидуальная LOS стрелок → конкретный боец цели. */
function checkPairLos(sh, targetSoldier, targetUnit, context, w) {
  if (context.hasLos === false) return { hasLOS: false, visibleFraction: 0 };
  if (w?.indirect) return { hasLOS: true, visibleFraction: 1, indirect: true };
  const sid = sh.soldier?.id;
  const pair = losOverrideValue(pairLosOverride(context, sid, targetSoldier?.id ?? null));
  if (pair) return pair;
  const byShooter = losOverrideValue(sid != null ? lookupById(context.losByShooter, sid) : undefined);
  if (byShooter) return byShooter;
  const from = shooterPos(sh.soldier, sh.unit);
  const to = targetSoldier ? shooterPos(targetSoldier, targetUnit) : unitAnchor(targetUnit);
  return checkShooterLos(from, to, sh.soldier, targetUnit, context, {
    observerStance: stanceOf(sh.soldier, sh.unit),
    observerProfileId: sh.vehicle ? vehicleProfileOf(sh.unit) : "soldier",
    targetStance: targetSoldier ? stanceOf(targetSoldier, targetUnit) : undefined,
  });
}

function weightedPick(cands, rng) {
  const total = cands.reduce((s, c) => s + c.weight, 0);
  let r = rng.next() * total;
  for (const c of cands) {
    r -= c.weight;
    if (r <= 0) return c;
  }
  return cands[cands.length - 1];
}


// ------------------------------------------------------------------ выучка бойца и нештатное оружие

export const NON_ORGANIC_ACCURACY_MULT = 0.65;
export const NON_ORGANIC_ROF_MULT = 0.7;

/** Множители выучки бойца (accuracyMult, suppressionResistMult) из модели бойца. */
export function soldierTrainingModifiers(soldier) {
  if (!soldier || typeof soldier !== "object") return { accuracyMult: 1, suppressionResistMult: 1, trainingScore: null, trainingTier: null };
  let t = null;
  try { t = computeSoldierTraining(soldier); } catch { t = null; }
  const m = t?.modifiers ?? soldier.trainingModifiers ?? {};
  const acc = typeof m.accuracyMult === "number" && m.accuracyMult > 0 ? m.accuracyMult : 1;
  const res = typeof m.suppressionResistMult === "number" && m.suppressionResistMult > 0 ? m.suppressionResistMult : 1;
  return { accuracyMult: acc, suppressionResistMult: res, trainingScore: t?.trainingScore ?? null, trainingTier: t?.trainingTier ?? null };
}

/**
 * Проверка нештатного оружия. Проверка выполняется, если боец/контекст помечен nonOrganicWeapon
 * или задан перечень оружия подразделения (unitWeapons) и оружие не входит в закреплённое за бойцом.
 * Офицер (и боец со своим оружием) — без штрафа; остальные — штраф точности и скорострельности.
 */
export function nonOrganicWeaponCheck(soldier, weaponId, unit, context = {}) {
  const none = { checked: false, nonOrganic: false, withoutPenalty: true, accuracyMult: 1, rofMult: 1 };
  if (!soldier || !weaponId) return none;
  const unitWeapons = context.unitWeapons ?? unit?.unitWeapons ?? soldier.unitWeapons;
  const flagged = soldier.nonOrganicWeapon === true || context.nonOrganicWeapon === true;
  let foreign = false;
  if (unitWeapons !== undefined && unitWeapons !== null) {
    let own;
    try { own = ownWeaponIds(soldier); } catch { own = new Set(); }
    foreign = !own.has(weaponId);
  }
  if (!flagged && !foreign) return none;
  let ok;
  try { ok = canOperateWeaponWithoutPenalty(soldier, weaponId, unitWeapons); } catch { ok = false; }
  if (flagged && ok) {
    // Явная пометка «нештатное оружие»: текущий weaponId уже может быть подменён на чужое оружие,
    // поэтому допуск определяется квалификацией бойца (офицер / proficientWithAllSubordinateWeapons).
    let t = null;
    try { t = computeSoldierTraining(soldier); } catch { t = null; }
    ok = t?.rankGroup === "officer" || t?.proficientWithAllSubordinateWeapons === true || soldier.proficientWithAllSubordinateWeapons === true;
    if (ok && unitWeapons !== undefined && unitWeapons !== null) {
      const list = unitWeapons instanceof Set ? [...unitWeapons] : Array.isArray(unitWeapons) ? unitWeapons : [unitWeapons];
      ok = list.map((w) => (typeof w === "string" ? w : w?.weaponId ?? w?.id)).includes(weaponId);
    }
  }
  if (ok) return { checked: true, nonOrganic: flagged || foreign, withoutPenalty: true, accuracyMult: 1, rofMult: 1 };
  return { checked: true, nonOrganic: true, withoutPenalty: false, accuracyMult: NON_ORGANIC_ACCURACY_MULT, rofMult: NON_ORGANIC_ROF_MULT };
}

function hitProbability(sh, w, rangeM, targetUnit, victimStance, context, los, coverProfile = null) {
  const eff = w.effectiveRangeM;
  let rangeFactor;
  if (w.guided) rangeFactor = rangeM <= eff ? 1 : clamp(1 - 0.5 * (rangeM - eff) / Math.max(1, w.maxRangeM - eff), 0.4, 1);
  else if (rangeM <= eff) rangeFactor = clamp(Math.sqrt(Math.max(100, eff * 0.25) / Math.max(60, rangeM)), 0.75, 1.25) * (rangeM <= 100 ? 1 : 1 - 0.25 * (rangeM - 100) / Math.max(1, eff - 100) * (rangeM > 100 ? 1 : 0));
  else rangeFactor = clamp(0.75 * (1 - (rangeM - eff) / Math.max(1, w.maxRangeM - eff)) , 0.08, 0.75) * (eff / Math.max(eff, rangeM)) ** 0.5 + 0.05;
  const shooter = sh.soldier;
  const stance = sh.vehicle ? "mounted" : stanceOf(shooter, sh.unit);
  const stability = w.guided ? 1 : (STANCE_STABILITY[stance] ?? 1);
  const exposure = targetUnit && vehicleProfileOf(targetUnit) ? 1.6 : (STANCE_EXPOSURE[victimStance] ?? 1);
  const wl = woundLevelOf(shooter);
  const woundPenalty = wl === "moderate" ? 0.55 : (wl === "light" ? 0.85 : 1);
  const sup = suppressionOf(shooter, sh.unit);
  const supPenalty = clamp(1 - sup / 100, 0.3, 1);
  const morale = moraleOf(shooter);
  const moraleFactor = clamp(0.6 + 0.4 * morale / 100, 0.6, 1);
  const marks = shooter?.attributes?.marksmanship;
  const marksFactor = typeof marks === "number" ? clamp(0.7 + 0.6 * marks / 100, 0.7, 1.3) : 1;
  let cover;
  let targetCover;
  if (coverProfile) {
    // Индивидуальное укрытие конкретного бойца.
    cover = coverProfile.hit;
    targetCover = typeof context.coverFactor === "number" ? clamp(context.coverFactor, 0.15, 1) : 1;
  } else {
    cover = typeof context.coverFactor === "number" ? clamp(context.coverFactor, 0.15, 1) : 0.7;
    targetCover = typeof targetUnit?.cover === "number" ? clamp(1 - targetUnit.cover, 0.15, 1) : 1;
  }
  const vis = los && typeof los.visibleFraction === "number" && los.visibleFraction > 0 ? clamp(0.4 + 0.6 * los.visibleFraction, 0.4, 1) : 1;
  const burst = clamp(1 + 0.12 * (w.rounds - 1), 1, 1.8);
  const p = w.baseHit * rangeFactor * stability * exposure * woundPenalty * supPenalty * moraleFactor * marksFactor * cover * targetCover * vis * burst;
  return clamp(p, 0.02, 0.9);
}

function rollSeverity(rng, w, armorStopped, coverSeverityMul = 1) {
  const r = rng.next();
  const leth = w.lethality ?? 1;
  const pSevere = clamp(0.15 * leth + (w.blast ? 0.1 : 0), 0.05, 0.6) * coverSeverityMul;
  const pModerate = clamp(0.35 * leth, 0.1, 0.5);
  if (armorStopped) return r < 0.7 ? "light" : "moderate";
  if (r < pSevere) return "severe";
  if (r < pSevere + pModerate) return "moderate";
  return "light";
}

function applyWound(victim, severity, location, woundType) {
  inflictWound(victim, { severity, location, woundType });
  refreshSoldierMedicalState(victim);
  if (victim.statuses) victim.statuses.aidReceived = false;
  if (victim.medical) victim.medical.aidReceived = false;
}

function addSuppression(s, amount) {
  if (!s) return;
  if (!s.statuses && s.medical) {
    s.medical.suppression = clamp((s.medical.suppression || 0) + amount, 0, 100);
    return;
  }
  if (!s.statuses) s.statuses = {};
  s.statuses.suppression = clamp((s.statuses.suppression || 0) + amount, 0, 100);
  if (s.statuses.suppression >= 50 && s.statuses.moraleState === "steady") s.statuses.moraleState = "suppressed";
}

function addMoraleLoss(s, amount) {
  if (!s) return;
  const st = s.statuses || s.medical;
  if (!st) return;
  if (typeof st.morale !== "number") st.morale = 100;
  st.morale = clamp(st.morale - amount, 0, 100);
}

function armorOf(targetUnit) {
  const p = vehicleProfileOf(targetUnit);
  if (!p) return null;
  const base = VEHICLE_ARMOR[p];
  const armorMm = typeof targetUnit.armorMm === "number" ? targetUnit.armorMm : base.armorMm;
  return { profileId: p, labelRu: targetUnit.name || base.labelRu, armorMm };
}

function vehicleIntegrity(unit) {
  if (typeof unit.integrity === "number") return unit.integrity;
  if (typeof unit.combat?.integrity === "number") return unit.combat.integrity;
  return VEHICLE_ARMOR[vehicleProfileOf(unit)]?.integrity ?? 100;
}

function damageVehicle(unit, dmg) {
  const cur = vehicleIntegrity(unit);
  const next = Math.max(0, cur - dmg);
  unit.integrity = next;
  if (!unit.combat || typeof unit.combat !== "object") unit.combat = {};
  unit.combat.integrity = next;
  if (next <= 0) { unit.destroyed = true; unit.combat.destroyed = true; }
  return next;
}

const STRUCTURAL_FAIL = /Нет стрелка|по своим|Нет боеспособных|выведена из строя/;

/**
 * Выбирает для стрелка конкретного живого бойца цели: индивидуальная дистанция,
 * индивидуальная LOS, приоритет открытых и опасных целей, взвешенный детерминированный выбор.
 */

// ------------------------------------------------------------------ очереди и темп огня (data/direct_fire_rules.json)

/** Точное биномиальное распределение B(n, p) с одним обращением к детерминированному RNG. */
export function sampleBinomial(n, p, rng) {
  if (!(n > 0) || !(p > 0)) return 0;
  if (p >= 1) return n;
  const u = rng.next();
  const q = 1 - p;
  let prob = Math.pow(q, n);
  let cdf = prob;
  if (u <= cdf) return 0;
  const ratio = p / q;
  for (let k = 1; k <= n; k++) {
    prob *= ((n - k + 1) / k) * ratio;
    cdf += prob;
    if (u <= cdf) return k;
  }
  return n;
}

export function directFireRuleFor(weaponId) {
  if (!weaponId) return null;
  const k = String(weaponId).toLowerCase().trim();
  const weapons = DIRECT_FIRE_RULES.weapons || {};
  const id = weapons[k] ? k : ROF_ALIASES[k];
  return id && weapons[id] ? { weaponId: id, ...weapons[id] } : null;
}

/**
 * План очередей бойца/орудия на ход по data/direct_fire_rules.json с учётом длительности хода,
 * интенсивности огня, ROE, собственного подавления, штрафа нештатного оружия и остатка БК.
 */
export function resolveBurstPlan(weaponId, opts = {}) {
  const defs = DIRECT_FIRE_RULES.defaults || {};
  const stopThr = defs.suppressionStopThreshold ?? SUPPRESSION_FIRE_THRESHOLD;
  const rapidCap = defs.suppressionRapidCap ?? 30;
  const tempoFloor = defs.suppressionTempoFloor ?? 0.5;
  const sup = typeof opts.suppression === "number" && Number.isFinite(opts.suppression) ? Math.max(0, opts.suppression) : 0;
  const intensity = fireIntensityOf(opts.fireIntensity);
  const turnDurationMin = typeof opts.turnDurationMin === "number" && opts.turnDurationMin > 0 ? opts.turnDurationMin : (defs.turnDurationMin ?? TURN_DURATION_MIN);
  const duty = typeof opts.contactDutyFactor === "number" && opts.contactDutyFactor >= 0 ? opts.contactDutyFactor : (defs.contactDutyFactor ?? CONTACT_DUTY_FACTOR);
  const rofMult = typeof opts.rofMult === "number" && opts.rofMult > 0 ? opts.rofMult : 1;
  const calibrated = opts.calibratedAmmo !== false;
  const rule = directFireRuleFor(weaponId);
  const w = weaponProfile(weaponId);
  const roundsPerBurst = Math.max(1, Math.round(rule?.roundsPerBurst ?? w.rounds ?? 1));
  const maxBursts = Math.max(1, Math.round(rule?.maxBurstsPerTurn ?? defs.maxBurstsPerTurn ?? 24));

  // Режим темпа: устойчивый (sustained) vs беглый (rapid) по интенсивности, ROE и подавлению.
  let rateMode = (defs.intensityRateMode && defs.intensityRateMode[intensity.id]) || (intensity.id === "intensive" ? "rapid" : "sustained");
  const roeKey = typeof opts.roeMode === "string" ? opts.roeMode.toLowerCase().trim() : null;
  if (roeKey && defs.roeRateCaps && defs.roeRateCaps[roeKey] === "sustained") rateMode = "sustained";
  if (sup >= rapidCap) rateMode = "sustained";

  const baseSustained = rule?.sustainedRpm ?? (w.rounds / Math.max(0.01, (defs.turnDurationMin ?? TURN_DURATION_MIN) * (defs.contactDutyFactor ?? CONTACT_DUTY_FACTOR)));
  const baseRapid = rule?.rapidRpm ?? baseSustained * 2;
  const refRoundsRaw = calibrated && rule
    ? baseSustained * (defs.turnDurationMin ?? TURN_DURATION_MIN) * (defs.contactDutyFactor ?? CONTACT_DUTY_FACTOR)
    : w.rounds;
  const refRounds = Math.max(1, Math.round(refRoundsRaw));
  const refBursts = clamp(Math.ceil(refRounds / roundsPerBurst), 1, maxBursts);

  if (sup >= stopThr) {
    return {
      weaponId: rule?.weaponId ?? weaponId,
      rounds: 0,
      burstCount: 0,
      roundsPerBurst,
      refBursts,
      rateMode: "sustained",
      stopReason: "suppressed",
    };
  }

  let effectiveRpm;
  if (intensity.id === "economical") effectiveRpm = baseSustained * intensity.ammoFactor;
  else if (rateMode === "rapid") effectiveRpm = baseRapid;
  else effectiveRpm = baseSustained;

  const supTempo = 1 - (1 - tempoFloor) * clamp(sup / stopThr, 0, 1);
  let rawRounds;
  if (calibrated && rule) {
    rawRounds = effectiveRpm * turnDurationMin * duty * supTempo * rofMult;
  } else {
    rawRounds = w.rounds * intensity.ammoFactor * supTempo * rofMult;
  }
  let rounds = rawRounds > 0 ? Math.max(1, Math.round(rawRounds)) : 0;
  if (typeof rule?.barrelLimit === "number") {
    rounds = Math.min(rounds, Math.round(rule.barrelLimit * turnDurationMin / (defs.turnDurationMin ?? TURN_DURATION_MIN)));
  }
  if (typeof opts.remainingAmmo === "number") {
    rounds = Math.min(rounds, Math.max(0, Math.floor(opts.remainingAmmo)));
  }
  const burstCount = rounds > 0 ? clamp(Math.ceil(rounds / roundsPerBurst), 1, maxBursts) : 0;
  return {
    weaponId: rule?.weaponId ?? weaponId,
    rounds,
    burstCount,
    roundsPerBurst,
    refBursts,
    rateMode,
    stopReason: rounds <= 0 ? "no_ammo" : null,
  };
}

function normSideKey(side) {
  const s = String(side ?? "zsu").trim().toLowerCase();
  if (["rf", "rus", "russia", "red", "hostile"].includes(s)) return "rf";
  if (["zsu", "ua", "ukr", "ukraine", "blue", "friendly"].includes(s)) return "zsu";
  return s;
}

function knownTargetSetFor(side, context) {
  if (!context || typeof context !== "object") return null;
  if (context.knownTargetIds instanceof Set) return context.knownTargetIds;
  if (Array.isArray(context.knownTargetIds)) return new Set(context.knownTargetIds.map(String));
  const bySide = context.knownTargetIdsBySide;
  if (bySide && typeof bySide === "object") {
    const k = normSideKey(side);
    const v = bySide[k] ?? bySide[side];
    if (v instanceof Set) return v;
    if (Array.isArray(v)) return new Set(v.map(String));
  }
  return null;
}

function isTargetUnitKnown(targetUnit, attackerSide, context) {
  const set = knownTargetSetFor(attackerSide, context);
  if (!set) return true;
  return set.has(String(targetUnit?.id ?? ""));
}

function buildTargetCandidates(sh, w, targetUnit, context, includeDead = false) {
  const pool = (targetUnit.soldiers || []).filter(includeDead ? Boolean : isAliveTarget);
  const maxR = maxRangeFor(sh, context);
  const minR = w.minRangeM ?? 0;
  const cands = [];
  let anyInRange = false;
  let anyTooFar = false;
  let anyTooClose = false;
  let anyLosBlocked = false;
  for (const t of pool) {
    const d = pairDistance(sh, t, targetUnit, context);
    if (d > maxR) { anyTooFar = true; continue; }
    if (d < minR) { anyTooClose = true; continue; }
    anyInRange = true;
    const los = checkPairLos(sh, t, targetUnit, context, w);
    if (!los.hasLOS) { anyLosBlocked = true; continue; }
    const { cover, source } = resolveSoldierCover(t, targetUnit, context);
    const exposure = exposureOf(t, targetUnit, cover);
    const threat = threatOf(t);
    const rangeScore = clamp(1.2 - d / Math.max(200, maxR) * 0.6, 0.5, 1.2);
    const vis = typeof los.visibleFraction === "number" && los.visibleFraction > 0 ? clamp(los.visibleFraction, 0.2, 1) : 1;
    const score = exposure * threat * rangeScore * (0.6 + 0.4 * vis);
    cands.push({ soldier: t, distM: d, los, cover, coverSource: source, exposure, threat, score, weight: Math.max(1e-4, score) ** 2.2 });
  }
  let reason = "no_visible_target";
  if (pool.length === 0) reason = "no_target";
  else if (!anyInRange && anyTooFar && !anyTooClose) reason = "out_of_range";
  else if (!anyInRange && anyTooClose && !anyTooFar) reason = "too_close";
  else if (anyInRange && anyLosBlocked) reason = "los_blocked";
  return { cands, reason, poolSize: pool.length };
}

function perBurstHitProb(pTurn, refBursts) {
  if (!(pTurn > 0)) return 0;
  if (pTurn >= 1) return 1;
  if (!(refBursts > 1)) return pTurn;
  return 1 - Math.pow(1 - pTurn, 1 / refBursts);
}

function selectIndividualTarget(sh, w, targetUnit, context, rng) {
  const pool = (targetUnit.soldiers || []).filter(isAliveTarget);
  const maxR = maxRangeFor(sh, context);
  const minR = w.minRangeM ?? 0;
  const cands = [];
  let anyInRange = false;
  let anyTooFar = false;
  let anyTooClose = false;
  let anyLosBlocked = false;
  for (const t of pool) {
    const d = pairDistance(sh, t, targetUnit, context);
    if (d > maxR) { anyTooFar = true; continue; }
    if (d < minR) { anyTooClose = true; continue; }
    anyInRange = true;
    const los = checkPairLos(sh, t, targetUnit, context, w);
    if (!los.hasLOS) { anyLosBlocked = true; continue; }
    const { cover, source } = resolveSoldierCover(t, targetUnit, context);
    const exposure = exposureOf(t, targetUnit, cover);
    const threat = threatOf(t);
    const rangeScore = clamp(1.2 - d / Math.max(200, maxR) * 0.6, 0.5, 1.2);
    const vis = typeof los.visibleFraction === "number" && los.visibleFraction > 0 ? clamp(los.visibleFraction, 0.2, 1) : 1;
    const score = exposure * threat * rangeScore * (0.6 + 0.4 * vis);
    cands.push({ soldier: t, distM: d, los, cover, coverSource: source, exposure, threat, score, weight: Math.max(1e-4, score) ** 2.2 });
  }
  if (!cands.length) {
    let reason = "no_visible_target";
    if (pool.length === 0) reason = "no_target";
    else if (!anyInRange && anyTooFar && !anyTooClose) reason = "out_of_range";
    else if (!anyInRange && anyTooClose && !anyTooFar) reason = "too_close";
    else if (anyInRange && anyLosBlocked) reason = "los_blocked";
    return { chosen: null, reason, candidates: 0, poolSize: pool.length };
  }
  const chosen = weightedPick(cands, rng);
  return { chosen, candidates: cands.length, poolSize: pool.length };
}

function failedVolley(attackerUnit, check) {
  return {
    ok: false,
    reason: check.reason,
    rangeM: check.rangeM,
    shots: [],
    skipped: [],
    hits: 0,
    casualties: [],
    suppressionDelta: 0,
    ammoSpent: 0,
    logEntries: [{ kind: "combat", text: `${attackerUnit?.name || "Отряд"}: ${check.reason}` }],
  };
}

/**
 * Разрешает залп подразделения: каждый боеспособный боец выбирает конкретного живого
 * видимого бойца цели и ведёт по нему индивидуальный огонь с учётом его личного укрытия.
 * context.returnFire === true — после залпа уцелевшие бойцы цели ведут ответный огонь.
 * @param {object} attackerUnit
 * @param {object} targetUnit
 * @param {object} [context] { rng, seed, rangeM, coverFactor, hasLos, obstacles, terrain, turn, coverBySoldierId, losByPair, returnFire }
 */
export function resolveSquadVolley(attackerUnit, targetUnit, context = {}) {
  const result = resolveOneWayVolley(attackerUnit, targetUnit, context);
  if (!context.returnFire) return result;
  const retCtx = { ...context, returnFire: false };
  if (typeof context.defenderMoraleAccuracyMult === "number") retCtx.moraleAccuracyMult = context.defenderMoraleAccuracyMult;
  else delete retCtx.moraleAccuracyMult;
  if (context.defenderRoeMode !== undefined) retCtx.roeMode = context.defenderRoeMode;
  else delete retCtx.roeMode;
  // Ответный огонь перенацеливается только по Known обороняющейся стороны.
  retCtx.retargetUnits = Array.isArray(context.defenderRetargetUnits) ? context.defenderRetargetUnits : [];
  if (context.rng) retCtx.rng = context.rng;
  else retCtx.rng = createRng(`${context.seed ?? 1337}:return`);
  const ret = resolveOneWayVolley(targetUnit, attackerUnit, retCtx, { returnFire: true });
  result.returnFire = ret;
  result.logEntries = [...result.logEntries, ...ret.logEntries];
  if (ret.debugLogEntries?.length) result.debugLogEntries = [...(result.debugLogEntries || []), ...ret.debugLogEntries];
  return result;
}

function resolveOneWayVolley(attackerUnit, targetUnit, context = {}, opts = {}) {
  const isReturn = Boolean(opts.returnFire);
  const tag = isReturn ? "Ответный огонь: " : "";
  const check = canSquadEngage(attackerUnit, targetUnit, context);
  if (!check.ok && STRUCTURAL_FAIL.test(check.reason || "")) return failedVolley(attackerUnit, check);
  if (!attackerUnit || !targetUnit) return failedVolley(attackerUnit, check);

  const rng = context.rng || createRng(context.seed ?? 1337);
  const shooters = buildShooters(attackerUnit);
  const targetProfile = vehicleProfileOf(targetUnit);
  const armor = armorOf(targetUnit);
  if (armor) ensureVehicleDamageState(targetUnit);
  const attackerVehMod = vehicleProfileOf(attackerUnit) ? getVehicleComponentModifiers(attackerUnit) : null;
  const aliveTargets = () => (targetUnit.soldiers || []).filter(isAliveTarget);

  const shots = [];
  const skipped = [];
  const casualties = [];
  const logEntries = [];
  const debugLogEntries = [];
  const destroyedDuringVolley = new Set();
  let hits = 0;
  let ammoSpent = 0;
  let suppressionAccum = 0;
  let moraleLossAccum = 0;

  const skip = (sh, reason, dist) => {
    skipped.push({ shooterId: sh.soldier?.id ?? null, shooterName: soldierName(sh.soldier), weaponId: sh.weaponId, reason, rangeM: dist == null ? null : Math.round(dist) });
  };

  // Честный ресурс огня «1 ствол = 1 ресурс за ход»: снимок уже отстрелявших на начало залпа.
  const firedSet = normalizeFiredIds(context.firedSoldierIds);
  const firedBefore = firedSet ? new Set(firedSet) : null;
  const firedNow = [];
  const allowed = context.allowedShooterIds ? new Set([...context.allowedShooterIds].map(String)) : null;
  const intensity = fireIntensityOf(context.fireIntensity);
  const calibratedAmmo = context.calibratedAmmo !== false;

  const nearMissSupFrac = DIRECT_FIRE_RULES.defaults?.nearMissSuppressionFraction ?? 0.6;
  const visMult = typeof context.visibilityMult === "number" && Number.isFinite(context.visibilityMult) ? clamp(context.visibilityMult, 0.1, 1.5) : 1;
  const retargetPool = Array.isArray(context.retargetUnits) ? context.retargetUnits : [];

  for (const sh of shooters) {
    const pool = aliveTargets();
    const vehicleTargetAlive = targetProfile && targetUnit.destroyed !== true && targetUnit.damageState?.destroyed !== true && !(typeof targetUnit.integrity === "number" && targetUnit.integrity <= 0);
    // Подразделение, уничтоженное ранее в этом ходу, но ещё числящееся живым в Known, продолжает
    // получать огонь впустую (см. fireAtDestroyedTarget ниже), пока есть Known-кандидаты для перенацеливания.
    const destroyedPrimaryStillEngaged = !targetProfile && pool.length === 0 && retargetPool.some((u) => u && u !== targetUnit);
    if (pool.length === 0 && !vehicleTargetAlive && !destroyedPrimaryStillEngaged) break;

    const w = weaponProfile(sh.weaponId);
    const unitDist = shooterRange(sh, targetUnit, context);

    const sid = sh.soldier?.id != null ? String(sh.soldier.id) : null;
    if (allowed && (sid == null || !allowed.has(sid))) { skip(sh, "not_assigned", unitDist); continue; }
    if (firedBefore && sid != null && firedBefore.has(sid)) { skip(sh, "already_fired", unitDist); continue; }
    const why = staticSkip(sh);
    if (why) { skip(sh, why, unitDist); continue; }

    // Отдельный детерминированный fork RNG на каждого стрелка (из state.rng).
    const shooterRng = typeof rng.fork === "function"
      ? rng.fork(`burst|${context.turn ?? 0}|${attackerUnit.id ?? "atk"}|${targetUnit.id ?? "tgt"}|${sid ?? sh.weaponId}|${sh.weaponId}`)
      : rng;

    if (!isTargetUnitKnown(targetUnit, attackerUnit.side, context)) {
      skip(sh, "target_not_known", unitDist);
      continue;
    }

    const handling = sh.vehicle ? { checked: false, nonOrganic: false, withoutPenalty: true, accuracyMult: 1, rofMult: 1 } : nonOrganicWeaponCheck(sh.soldier, sh.weaponId, sh.unit, context);
    const remainingBefore = sh.vehicle ? vehicleAmmoFor(sh.unit, sh.weaponId) : soldierAmmoFor(sh.soldier, sh.weaponId);
    const burstPlan = resolveBurstPlan(sh.weaponId, {
      fireIntensity: intensity.id,
      roeMode: context.roeMode ?? null,
      suppression: suppressionOf(sh.soldier, sh.unit),
      turnDurationMin: context.turnDurationMin,
      contactDutyFactor: context.contactDutyFactor,
      remainingAmmo: remainingBefore,
      rofMult: handling.rofMult,
      calibratedAmmo,
    });
    if (burstPlan.burstCount <= 0 || burstPlan.rounds <= 0) {
      skip(sh, burstPlan.stopReason || "no_ammo", unitDist);
      continue;
    }

    const shooterTraining = soldierTrainingModifiers(sh.soldier);
    const moraleModMult = typeof context?.moraleAccuracyMult === "number" && context.moraleAccuracyMult >= 0 ? context.moraleAccuracyMult : 1;
    let vehAccMult = 1;
    if (sh.vehicle && attackerVehMod) {
      if (sh.role === "main") vehAccMult = attackerVehMod.fireAccuracyMult;
      else if (sh.role === "coax") {
        vehAccMult = attackerVehMod.canFireMain
          ? attackerVehMod.fireAccuracyMult
          : (attackerVehMod.opticsRangeMult <= 0.5 ? 0.35 : attackerVehMod.opticsRangeMult < 1 ? 0.75 : 1);
      }
    }
    const resistOf = (v) => 1 / soldierTrainingModifiers(v).suppressionResistMult;
    const name = soldierName(sh.soldier);

    // -------------------- Ветка 1: цель — техника (мост баллистики) --------------------
    if (armor) {
      const dist = pairDistance(sh, null, targetUnit, context);
      if (dist > maxRangeFor(sh, context)) { skip(sh, "out_of_range", dist); continue; }
      if (dist < (w.minRangeM ?? 0)) { skip(sh, "too_close", dist); continue; }
      const los = checkPairLos(sh, null, targetUnit, context, w);
      if (!los.hasLOS) { skip(sh, "los_blocked", dist); continue; }
      const victim = pool.length ? pool[Math.floor(shooterRng.next() * pool.length) % pool.length] : null;
      const distR = Math.round(dist);
      const pTurn = vehAccMult <= 0 ? 0 : clamp(hitProbability(sh, w, Math.max(10, dist), targetUnit, "mounted", context, los, null) * shooterTraining.accuracyMult * handling.accuracyMult * moraleModMult * vehAccMult * visMult, 0.01, 0.95);
      const pBurst = perBurstHitProb(pTurn, burstPlan.refBursts);
      const kHits = sampleBinomial(burstPlan.burstCount, pBurst, shooterRng);

      let burstsFired = 0;
      let actualHits = 0;
      let stopReason = "turn_complete";
      let totalVehDmg = 0;
      let lastAvRes = null;
      let decisiveAvRes = null;
      let firstVictimId = null;
      let firstSeverity = null;
      const allCrewCasualties = [];
      const allStrayHits = [];

      const missedBursts = burstPlan.burstCount - kHits;
      const supPerBurst = (w.suppression + (w.blast ? 3 : 0)) / Math.max(1, burstPlan.refBursts);
      const preparedMul = preparedDefenseSuppressionFactor(victim, targetUnit, null, w);
      const coverMul = preparedMul * intensity.suppressionFactor;

      const hullHeading = resolveVehicleHullHeading(targetUnit, context);
      const targetHeadingDeg = hullHeading.headingDeg;
      const weaponSpec = { weaponId: sh.weaponId, ...w };

      if (kHits === 0) {
        burstsFired = burstPlan.burstCount;
        const missAv = resolveAntiVehicleEngagementShot({
          attackerUnit,
          shooter: sh.soldier ?? attackerUnit,
          attackerPos: shooterPos(sh.soldier, sh.unit),
          targetUnit,
          targetPos: unitAnchor(targetUnit),
          targetHeadingDeg,
          weaponSpec,
          ammoType: context.ammoType ?? null,
          rangeM: dist,
          hitRollPassed: false,
          nearbyUnits: context.nearbyUnits ?? [],
          weather: context.weather ?? null,
          rng: typeof shooterRng.fork === "function" ? shooterRng.fork("av|miss") : shooterRng,
          onSpawnSmoke: context.onSpawnSmoke ?? null,
        });
        lastAvRes = missAv;
        if (Array.isArray(missAv.strayHits) && missAv.strayHits.length) allStrayHits.push(...missAv.strayHits);
        const sup = supPerBurst * nearMissSupFrac * burstsFired * coverMul;
        const vr = victim ? resistOf(victim) : 1;
        suppressionAccum += sup * vr;
        if (victim) { addSuppression(victim, sup * 0.5 * vr); addMoraleLoss(victim, 1 * coverMul); }
        moraleLossAccum += 1 * coverMul;
      } else {
        // Промахнувшиеся очереди дают подавление от близких разрывов/очередей.
        if (missedBursts > 0) {
          const missSup = supPerBurst * nearMissSupFrac * missedBursts * coverMul;
          const vr = victim ? resistOf(victim) : 1;
          suppressionAccum += missSup * vr;
          if (victim) addSuppression(victim, missSup * 0.4 * vr);
        }
        const soldiersById = new Map((targetUnit.soldiers || []).filter(Boolean).map((s) => [s.id, s]));

        for (let hi = 0; hi < kHits; hi++) {
          if (targetUnit.destroyed || targetUnit.damageState?.destroyed || (typeof targetUnit.integrity === "number" && targetUnit.integrity <= 0)) {
            stopReason = "target_lost";
            break;
          }
          burstsFired += 1;
          const shotRng = typeof shooterRng.fork === "function"
            ? shooterRng.fork(`av|${hi}`)
            : shooterRng;
          const avRes = resolveAntiVehicleEngagementShot({
            attackerUnit,
            shooter: sh.soldier ?? attackerUnit,
            attackerPos: shooterPos(sh.soldier, sh.unit),
            targetUnit,
            targetPos: unitAnchor(targetUnit),
            targetHeadingDeg,
            weaponSpec,
            ammoType: context.ammoType ?? null,
            rangeM: dist,
            hitRollPassed: true,
            nearbyUnits: context.nearbyUnits ?? [],
            weather: context.weather ?? null,
            rng: shotRng,
            onSpawnSmoke: context.onSpawnSmoke ?? null,
          });
          lastAvRes = avRes;
          if (!decisiveAvRes || avRes.hullPenetrated) decisiveAvRes = avRes;
          if (Array.isArray(avRes.strayHits) && avRes.strayHits.length) allStrayHits.push(...avRes.strayHits);
          totalVehDmg += avRes.vehicleDamage ?? 0;

          if (avRes.intercepted) {
            const sup = w.suppression * 0.5;
            suppressionAccum += sup;
            for (const c of pool) addSuppression(c, sup * 0.3 * resistOf(c));
          } else if (avRes.result === "dud" || avRes.result === "miss") {
            suppressionAccum += w.suppression * 0.4;
          } else {
            actualHits += 1;
            hits += 1;
            if (!avRes.hullPenetrated) {
              const sup = w.suppression + 4;
              const avgR = pool.length ? pool.reduce((a, c) => a + resistOf(c), 0) / pool.length : 1;
              suppressionAccum += sup * avgR;
              for (const c of pool) addSuppression(c, sup * 0.4 * resistOf(c));
              moraleLossAccum += 2;
            } else {
              suppressionAccum += w.suppression + 6;
              moraleLossAccum += avRes.ignited ? 10 : 5;
              const crewList = Array.isArray(avRes.crewCasualties) ? avRes.crewCasualties : [];
              for (const cc of crewList) {
                allCrewCasualties.push(cc);
                const member = soldiersById.get(cc.soldierId) ?? victim;
                if (!member || isDead(member)) continue;
                const loc = LOCATIONS.includes(cc.location) ? cc.location : "torso";
                applyWound(member, cc.severity, loc, "shrapnel");
                addSuppression(member, 20 * resistOf(member));
                addMoraleLoss(member, 8);
                if (!firstVictimId) { firstVictimId = member.id; firstSeverity = cc.severity; }
                casualties.push({ shooterId: sh.soldier?.id ?? null, victimId: member.id, victimName: member.fullName || member.name || member.id, severity: cc.severity, location: loc, crew: true });
                logEntries.push({ kind: "medical", text: `${tag}Экипаж ${armor.labelRu}: ${soldierName(member)} — ${SEV_RU[cc.severity]} ранение (${LOC_RU[loc]}), помощь не оказана` });
              }
            }
          }
        }
        burstsFired = Math.min(burstPlan.burstCount, burstsFired + missedBursts);
      }

      const wantRounds = burstsFired >= burstPlan.burstCount
        ? burstPlan.rounds
        : Math.min(burstPlan.rounds, burstsFired * burstPlan.roundsPerBurst);
      const rounds = sh.vehicle ? spendVehicleAmmo(sh.unit, sh.weaponId, wantRounds) : spendAmmo(sh.soldier, sh.weaponId, wantRounds);
      ammoSpent += rounds;
      if (firedSet && sid != null && !firedSet.has(sid)) { firedSet.add(sid); firedNow.push(sh.soldier.id); }
      if (stopReason === "turn_complete" && (sh.vehicle ? vehicleAmmoFor(sh.unit, sh.weaponId) : soldierAmmoFor(sh.soldier, sh.weaponId)) <= 0 && burstPlan.rounds < Math.round(burstPlan.refBursts * burstPlan.roundsPerBurst)) {
        stopReason = "no_ammo";
      }

      const repAv = decisiveAvRes || lastAvRes;
      const shot = {
        shooterId: sh.soldier?.id ?? null,
        shooterName: name,
        weaponId: sh.weaponId,
        weaponLabelRu: w.labelRu,
        rounds,
        rangeM: distR,
        distM: distR,
        pHit: r3(pTurn),
        pBurst: r3(pBurst),
        burstsFired,
        burstHits: actualHits,
        rateMode: burstPlan.rateMode,
        stopReason,
        retargetedCount: 0,
        hit: actualHits > 0,
        targetSoldierId: victim?.id ?? null,
        targetSoldierName: victim ? soldierName(victim) : null,
        targetCover: "armor",
        targetCoverSource: "vehicle",
        victimId: firstVictimId,
        severity: firstSeverity,
        result: repAv ? repAv.result : "miss",
        returnFire: isReturn,
        trainingAccuracyMult: r3(shooterTraining.accuracyMult),
        trainingTier: shooterTraining.trainingTier,
      };
      if (handling.checked) {
        shot.nonOrganicWeapon = handling.nonOrganic;
        shot.weaponHandlingPenalty = !handling.withoutPenalty;
        shot.weaponHandlingAccuracyMult = handling.accuracyMult;
        shot.weaponHandlingRofMult = handling.rofMult;
      }
      if (repAv) {
        shot.armorMm = repAv.armorMm;
        shot.penetrationMm = repAv.penetrationMm;
        shot.penetrated = repAv.hullPenetrated;
        shot.vehicleDamage = totalVehDmg;
        shot.vehicleIntegrity = Math.round(targetUnit.damageState?.hullHp ?? targetUnit.integrity ?? repAv.vehicleIntegrity);
        shot.intercepted = repAv.intercepted;
        shot.defenseResult = repAv.defenseResult;
        shot.ballisticResult = repAv.ballisticResult;
        shot.vehicleHit = repAv.hitResult;
        shot.aspect = repAv.aspect;
        shot.obliquityDeg = repAv.obliquityDeg;
        shot.effectiveArmorMm = repAv.effectiveArmorMm;
        shot.eraBonusMm = repAv.eraBonusMm;
        shot.hullPenetrated = repAv.hullPenetrated;
        shot.ignited = repAv.ignited;
        shot.missionKill = Boolean(targetUnit.damageState?.missionKill ?? repAv.missionKill);
        shot.crewCasualties = allCrewCasualties;
        shot.strayHits = allStrayHits;
        shot.targetHeadingDeg = hullHeading.headingDeg;
        shot.targetHeadingSource = hullHeading.source;
      }

      const prefix = `${tag}${name} (${w.labelRu}, ${distR} м, ${rounds} ${w.kind === "anti_armor" || w.kind === "tank_gun" || w.kind === "frag" ? "выстр." : "патр."})`;
      const ASPECT_RU = { front: "лоб", side: "борт", rear: "корма", top: "крыша" };
      if (!repAv) {
        logEntries.push({ kind: "combat", text: `${prefix}: ${w.blast ? "разрыв рядом с целью" : "промах"}, цель подавлена` });
      } else if (repAv.intercepted) {
        logEntries.push({ kind: "combat", text: `${prefix}: перехват/срыв наведения защитой ${armor.labelRu}` });
      } else if (repAv.result === "dud" || repAv.result === "miss") {
        logEntries.push({ kind: "combat", text: `${prefix}: ${repAv.result === "dud" ? "боеприпас не сработал по " : "промах по "}${armor.labelRu}` });
      } else if (!repAv.hullPenetrated) {
        const aspRu = ASPECT_RU[repAv.aspect] ?? repAv.aspect ?? "лоб";
        logEntries.push({ kind: "combat", text: `${prefix}: попадание в ${armor.labelRu} (${aspRu}) — броня не пробита (пробитие ${repAv.penetrationMm} мм против ${Math.round(repAv.armorMm)} мм), экипаж подавлен` });
      } else {
        const aspRu = ASPECT_RU[repAv.aspect] ?? repAv.aspect ?? "лоб";
        const killedText = targetUnit.destroyed ? " — техника уничтожена" : (repAv.ignited ? " — пожар" : "");
        logEntries.push({ kind: "combat", text: `${prefix}: пробитие брони ${armor.labelRu} (${aspRu}, пробитие ${repAv.penetrationMm} мм против ${Math.round(repAv.armorMm)} мм), повреждение ${totalVehDmg}%, целостность ${shot.vehicleIntegrity}%${killedText}` });
      }
      shots.push(shot);
      continue;
    }

    // -------------------- Ветка 2: цель — пехота (очереди с перенацеливанием по Known) --------------------
    let curTargetUnit = targetUnit;
    let candState = buildTargetCandidates(sh, w, curTargetUnit, context);
    const primaryActuallyDestroyed = !targetProfile && (targetUnit.soldiers || []).length > 0 && !(targetUnit.soldiers || []).some(isAliveTarget);
    if (!candState.cands.length && !(primaryActuallyDestroyed && destroyedPrimaryStillEngaged)) {
      const d = pool.length ? Math.min(...pool.map((t) => pairDistance(sh, t, targetUnit, context))) : unitDist;
      skip(sh, candState.reason, d);
      continue;
    }

    if (!candState.cands.length) {
      // Основная цель фактически уничтожена. Если она погибла в этом же залпе, стрелок переходит к следующей Known-цели;
      // если стрелок не видел её гибели и по Known она ещё жива, огонь ведётся впустую.
      const ghostCands = buildTargetCandidates(sh, w, targetUnit, context, true);
      if (destroyedDuringVolley.has(targetUnit)) {
        candState = { cands: [{ soldier: (targetUnit.soldiers || [])[0] ?? null, distM: unitDist, los: { hasLOS: true }, cover: null, coverSource: "none", score: 0, weight: 1 }], reason: "target_lost", poolSize: 0 };
      } else if (ghostCands.cands.length) {
        candState = { cands: [ghostCands.cands[0]], reason: "target_already_destroyed", poolSize: 0 };
      } else {
        skip(sh, ghostCands.reason, unitDist);
        continue;
      }
    }
    let curEntry = weightedPick(candState.cands, shooterRng);
    let firstEntry = curEntry;
    const initialCandidatesCount = candState.cands.length;

    let burstsLeft = burstPlan.burstCount;
    let roundsBudget = burstPlan.rounds;
    let burstsFired = 0;
    let roundsSpent = 0;
    let burstHits = 0;
    let retargetedCount = 0;
    let stopReason = "turn_complete";
    let firstPTurn = null;
    let firstPBurst = null;
    let firstVictimId = null;
    let firstSeverity = null;
    let firstLocation = null;
    let anyArmorStopped = false;
    let lastVictim = curEntry.soldier;
    const engagedTargetIds = new Set([curTargetUnit.id]);
    const engagedTargetUnitIds = [curTargetUnit.id];
    let wastedBursts = 0;
    let wastedRounds = 0;

    const unitActuallyDestroyed = (u) => Boolean(u) && !vehicleProfileOf(u) && Array.isArray(u.soldiers) && u.soldiers.length > 0 && !u.soldiers.some(isAliveTarget);

    // Огонь по цели, которая фактически уничтожена, но по Known считается живой: БК тратится,
    // урона/подавления нет, стрелок останавливается с stopReason = target_already_destroyed.
    const fireAtDestroyedTarget = () => {
      const n = burstsLeft;
      const spent = spendForBursts(n, true);
      burstsFired += n;
      wastedBursts += n;
      wastedRounds += spent;
      burstsLeft = 0;
      stopReason = "target_already_destroyed";
    };

    const tryRetarget = () => {
      // Сначала ищем другую живую видимую цель в текущем подразделении (если оно в Known).
      if (isTargetUnitKnown(curTargetUnit, attackerUnit.side, context)) {
        const aliveCands = candState.cands.filter((c) => isAliveTarget(c.soldier) && shooterInability(c.soldier) === null);
        if (aliveCands.length > 0) {
          curEntry = weightedPick(aliveCands, shooterRng);
          retargetedCount += 1;
          return true;
        }
      }
      // Затем — среди других Known-подразделений противника, если передан retargetPool.
      for (const altUnit of retargetPool) {
        if (!altUnit || altUnit.id === curTargetUnit.id || engagedTargetIds.has(altUnit.id)) continue;
        if (!isTargetUnitKnown(altUnit, attackerUnit.side, context)) continue;
        if (vehicleProfileOf(altUnit)) continue;
        if (unitActuallyDestroyed(altUnit)) {
          if (destroyedDuringVolley.has(altUnit)) continue;
          // По Known цель ещё жива (иначе её бы не было в списке), фактически уничтожена: огонь впустую,
          // только если она проходит те же проверки дальности и LOS, что и живая цель.
          const ghostCands = buildTargetCandidates(sh, w, altUnit, context, true);
          if (!ghostCands.cands.length) continue;
          curTargetUnit = altUnit;
          engagedTargetIds.add(altUnit.id);
          engagedTargetUnitIds.push(altUnit.id);
          candState = { cands: [], reason: "target_already_destroyed", poolSize: 0 };
          curEntry = ghostCands.cands[0];
          retargetedCount += 1;
          return true;
        }
        const altCands = buildTargetCandidates(sh, w, altUnit, context);
        if (altCands.cands.length > 0) {
          curTargetUnit = altUnit;
          engagedTargetIds.add(altUnit.id);
          engagedTargetUnitIds.push(altUnit.id);
          candState = altCands;
          curEntry = weightedPick(altCands.cands, shooterRng);
          retargetedCount += 1;
          return true;
        }
      }
      return false;
    };

    const spendForBursts = (nBursts, isFinal) => {
      if (roundsBudget <= 0) return 0;
      const want = isFinal ? roundsBudget : Math.min(roundsBudget, nBursts * burstPlan.roundsPerBurst);
      const spent = sh.vehicle ? spendVehicleAmmo(sh.unit, sh.weaponId, want) : spendAmmo(sh.soldier, sh.weaponId, want);
      roundsBudget = Math.max(0, roundsBudget - spent);
      roundsSpent += spent;
      ammoSpent += spent;
      return spent;
    };

    const supPerBurst = (w.suppression + (w.blast ? 3 : 0)) / Math.max(1, burstPlan.refBursts);

    while (burstsLeft > 0) {
      if (suppressionOf(sh.soldier, sh.unit) >= SUPPRESSION_FIRE_THRESHOLD) {
        stopReason = "suppressed";
        break;
      }
      const curAmmo = sh.vehicle ? vehicleAmmoFor(sh.unit, sh.weaponId) : soldierAmmoFor(sh.soldier, sh.weaponId);
      if (curAmmo <= 0 || roundsBudget <= 0) {
        stopReason = "no_ammo";
        break;
      }
      if (unitActuallyDestroyed(curTargetUnit) && !destroyedDuringVolley.has(curTargetUnit)) {
        fireAtDestroyedTarget();
        break;
      }
      if (!isTargetUnitKnown(curTargetUnit, attackerUnit.side, context) || !curEntry || !isAliveTarget(curEntry.soldier) || shooterInability(curEntry.soldier) !== null) {
        if (!tryRetarget()) {
          stopReason = "target_lost";
          break;
        }
        continue;
      }

      if (burstsFired === 0) firstEntry = curEntry;
      const victim = curEntry.soldier;
      lastVictim = victim;
      const dist = curEntry.distM;
      const los = curEntry.los;
      const coverProfile = curEntry.cover;
      const victimStance = stanceOf(victim, curTargetUnit);
      const pTurn = vehAccMult <= 0 ? 0 : clamp(hitProbability(sh, w, Math.max(10, dist), curTargetUnit, victimStance, context, los, coverProfile) * shooterTraining.accuracyMult * handling.accuracyMult * moraleModMult * vehAccMult * visMult, 0.01, 0.95);
      const pBurst = perBurstHitProb(pTurn, burstPlan.refBursts);
      if (firstPTurn === null) { firstPTurn = pTurn; firstPBurst = pBurst; }

      const preparedMul = preparedDefenseSuppressionFactor(victim, curTargetUnit, coverProfile, w);
      const coverMul = (coverProfile ? coverProfile.suppression : 1) * preparedMul * intensity.suppressionFactor;
      const sevMul = coverProfile ? coverProfile.severity : 1;
      const coverId = coverProfile ? coverProfile.id : null;
      const vr = resistOf(victim);

      // Аналитическая биномиальная выборка по оставшейся пачке очередей по текущей цели.
      const kHits = sampleBinomial(burstsLeft, pBurst, shooterRng);
      if (kHits === 0) {
        // Все оставшиеся очереди — близкие промахи с подавлением цели.
        spendForBursts(burstsLeft, true);
        const sup = supPerBurst * nearMissSupFrac * burstsLeft * coverMul;
        suppressionAccum += sup * vr;
        addSuppression(victim, sup * 0.5 * vr);
        addMoraleLoss(victim, 1 * coverMul);
        moraleLossAccum += 1 * coverMul;
        burstsFired += burstsLeft;
        burstsLeft = 0;
        break;
      }

      // Есть попадание в текущей пачке: определяем номер очереди первого попадания,
      // начисляем подавление за предшествующие промахи и применяем ранение.
      const maxSpan = Math.max(1, Math.floor(burstsLeft / kHits));
      const hitStep = clamp(1 + Math.floor(shooterRng.next() * maxSpan), 1, burstsLeft);
      const priorMisses = hitStep - 1;
      const isFinalBatch = hitStep >= burstsLeft;
      spendForBursts(hitStep, isFinalBatch);
      burstsFired += hitStep;
      burstsLeft -= hitStep;

      if (priorMisses > 0) {
        const missSup = supPerBurst * nearMissSupFrac * priorMisses * coverMul;
        suppressionAccum += missSup * vr;
        addSuppression(victim, missSup * 0.5 * vr);
      }

      burstHits += 1;
      hits += 1;
      const location = rollHitLocation(shooterRng, { stance: victimStance, coverId, blast: Boolean(w.blast) });
      const armorRes = evaluatePersonalArmor(victim, location, { weaponId: sh.weaponId, ...w }, Math.max(10, dist), shooterRng);
      const stopped = Boolean(armorRes.stopped);
      if (stopped) anyArmorStopped = true;
      const severity = armorRes.stopped && armorRes.bluntTrauma
        ? "light"
        : rollSeverity(shooterRng, w, stopped, sevMul);
      applyWound(victim, severity, location, w.blast ? "shrapnel" : "gunshot");
      if (unitActuallyDestroyed(curTargetUnit)) destroyedDuringVolley.add(curTargetUnit);
      addSuppression(victim, (15 + w.suppression) * coverMul * vr);
      addMoraleLoss(victim, (severity === "severe" ? 12 : severity === "moderate" ? 8 : 5) * coverMul);
      suppressionAccum += (w.suppression + 6) * coverMul * vr;
      moraleLossAccum += 3 * coverMul;
      if (!firstVictimId) { firstVictimId = victim.id; firstSeverity = severity; firstLocation = location; }
      casualties.push({
        shooterId: sh.soldier?.id ?? null,
        victimId: victim.id,
        victimName: victim.fullName || victim.name || victim.id,
        severity,
        location,
        targetCover: coverId,
        armorStopped: stopped,
        armorClassId: armorRes.armorClassId ?? null,
      });
      if (w.blast && (victim.position || curTargetUnit?.position)) {
        const splashRes = resolveInfantryBlastSplash({
          impactPoint: victim.position ?? curTargetUnit.position,
          targetUnit: curTargetUnit,
          nearbyUnits: Array.isArray(context?.nearbyUnits) ? context.nearbyUnits : [],
          weaponSpec: { weaponId: sh.weaponId, ...w },
          rng: shooterRng,
        });
        const allSplashUnits = [curTargetUnit, ...(Array.isArray(context?.nearbyUnits) ? context.nearbyUnits : [])].filter(Boolean);
        for (const af of splashRes.affected || []) {
          if (!af || af.soldierId === victim.id) continue;
          const uMatch = allSplashUnits.find((u) => (u.id ?? null) === af.unitId) || curTargetUnit;
          const sMatch = (uMatch?.soldiers || []).find((s) => s && s.id === af.soldierId);
          if (!sMatch) continue;
          if (af.suppressionDelta > 0) addSuppression(sMatch, af.suppressionDelta);
          if (af.wounded && af.severity) {
            const sLoc = af.location || rollHitLocation(shooterRng, { stance: stanceOf(sMatch, uMatch), coverId: af.coverId, blast: true });
            applyWound(sMatch, af.severity, sLoc, "shrapnel");
            addMoraleLoss(sMatch, (af.severity === "severe" ? 10 : af.severity === "moderate" ? 7 : 4) * coverMul);
            casualties.push({
              shooterId: sh.soldier?.id ?? null,
              victimId: sMatch.id,
              victimName: sMatch.fullName || sMatch.name || sMatch.id,
              unitId: uMatch?.id ?? null,
              side: uMatch?.side ?? null,
              severity: af.severity,
              location: sLoc,
              targetCover: af.coverId ?? coverId,
              splash: true,
              armorStopped: Boolean(af.armorStopped),
            });
          }
        }
      }
    }

    if (firedSet && sid != null && !firedSet.has(sid)) { firedSet.add(sid); firedNow.push(sh.soldier.id); }

    const distR = Math.round(firstEntry.distM);
    const firstCover = firstEntry.cover;
    const coverId = firstCover ? firstCover.id : null;
    const coverRu = firstCover ? firstCover.labelRu : "без указанного укрытия";
    const shot = {
      shooterId: sh.soldier?.id ?? null,
      shooterName: name,
      weaponId: sh.weaponId,
      weaponLabelRu: w.labelRu,
      rounds: roundsSpent,
      rangeM: distR,
      distM: distR,
      pHit: r3(firstPTurn ?? 0),
      pBurst: r3(firstPBurst ?? 0),
      burstsFired,
      burstHits,
      rateMode: burstPlan.rateMode,
      stopReason,
      retargetedCount,
      engagedTargetUnitIds: [...engagedTargetUnitIds],
      wastedBursts,
      wastedRounds,
      hit: burstHits > 0,
      targetSoldierId: firstEntry.soldier?.id ?? null,
      targetSoldierName: firstEntry.soldier ? soldierName(firstEntry.soldier) : null,
      targetCover: coverId,
      targetCoverSource: firstEntry.coverSource,
      victimId: firstVictimId,
      severity: firstSeverity,
      location: firstLocation,
      result: burstHits > 0 ? (anyArmorStopped ? "armor_stopped" : "hit") : "miss",
      returnFire: isReturn,
      trainingAccuracyMult: r3(shooterTraining.accuracyMult),
      trainingTier: shooterTraining.trainingTier,
      targetScore: r3(firstEntry.score),
      visibleCandidates: initialCandidatesCount,
    };
    if (handling.checked) {
      shot.nonOrganicWeapon = handling.nonOrganic;
      shot.weaponHandlingPenalty = !handling.withoutPenalty;
      shot.weaponHandlingAccuracyMult = handling.accuracyMult;
      shot.weaponHandlingRofMult = handling.rofMult;
    }

    const aimedRu = firstEntry.soldier ? ` по ${soldierName(firstEntry.soldier)} (${distR} м, укрытие: ${coverRu})` : ` по ${targetUnit.name} (${distR} м)`;
    const prefix = `${tag}${name} (${w.labelRu}, ${distR} м, ${roundsSpent} ${w.kind === "anti_armor" || w.kind === "tank_gun" || w.kind === "frag" ? "выстр." : "патр."})${aimedRu}`;
    if (stopReason === "target_already_destroyed") {
      logEntries.push({ kind: "combat", text: `${prefix}: огонь по последней известной позиции ${curTargetUnit.name ?? curTargetUnit.id} — видимого эффекта нет` });
      const debugEntry = { kind: "debug", shooterUnitId: attackerUnit.id ?? null, shooterId: sh.soldier?.id ?? null, targetUnitId: curTargetUnit.id ?? null, wastedBursts, wastedRounds, text: `${prefix}: цель ${curTargetUnit.name ?? curTargetUnit.id} фактически уже уничтожена, но по данным разведки считалась живой — ${wastedBursts} очеред. (${wastedRounds} патр.) израсходовано впустую, урона нет` };
      debugLogEntries.push(debugEntry);
      if (typeof context.onCombatDebug === "function") context.onCombatDebug(debugEntry);
      if (burstHits > 0) {
        const hitTarget = (targetUnit.soldiers || []).find((s) => s && s.id === firstVictimId) || firstEntry.soldier;
        const vName = hitTarget ? (hitTarget.fullName || hitTarget.name || hitTarget.id) : firstVictimId;
        logEntries.push({ kind: "combat", text: `${prefix}: попадание в ${vName} — ${SEV_RU[firstSeverity]} ранение (${LOC_RU[firstLocation]})${anyArmorStopped ? ", бронежилет частично погасил удар" : ""}` });
      }
    } else if (burstHits === 0) {
      logEntries.push({ kind: "combat", text: `${prefix}: ${w.blast ? "разрыв рядом с целью" : "промах"}, цель подавлена` });
    } else {
      const hitTarget = [targetUnit, curTargetUnit, ...retargetPool].filter(Boolean).flatMap((u) => u.soldiers || []).find((s) => s && s.id === firstVictimId) || lastVictim || firstEntry.soldier;
      const vName = hitTarget ? (hitTarget.fullName || hitTarget.name || hitTarget.id) : firstVictimId;
      logEntries.push({
        kind: "combat",
        text: `${prefix}: попадание в ${vName} — ${SEV_RU[firstSeverity]} ранение (${LOC_RU[firstLocation]})${anyArmorStopped ? ", бронежилет частично погасил удар" : ""}`,
      });
    }
    shots.push(shot);
  }

  if (!check.ok && shots.length === 0) return failedVolley(attackerUnit, check);
  if (shots.length === 0 && skipped.length > 0 && skipped.every((s) => ["los_blocked", "out_of_range", "too_close", "no_visible_target"].includes(s.reason)) && !check.ok) {
    return failedVolley(attackerUnit, check);
  }

  const penalized = shots.filter((x) => x.weaponHandlingPenalty);
  if (penalized.length) {
    logEntries.push({ kind: "combat", text: `${tag}Нештатное оружие без допуска: ${penalized.map((x) => `${x.shooterName} (${x.weaponLabelRu})`).join(", ")} — штраф точности ×${NON_ORGANIC_ACCURACY_MULT} и скорострельности ×${NON_ORGANIC_ROF_MULT}` });
  }
  for (const sk of skipped) {
    logEntries.push({ kind: "combat", text: `${tag}${sk.shooterName} (${weaponProfile(sk.weaponId).labelRu}${sk.rangeM != null ? `, ${sk.rangeM} м` : ""}): огонь не вёлся — ${SKIP_REASON_RU[sk.reason] || sk.reason}` });
  }

  const suppressionDelta = Math.min(60, Math.round(suppressionAccum));
  targetUnit.suppression = Math.min(100, (targetUnit.suppression || 0) + suppressionDelta);
  if (typeof targetUnit.morale === "number") targetUnit.morale = clamp(targetUnit.morale - moraleLossAccum, 0, 100);
  else if (moraleLossAccum > 0) targetUnit.morale = clamp(100 - moraleLossAccum, 0, 100);

  const rangeM = check.rangeM;
  const summaryText = `${tag}${attackerUnit.name} → ${targetUnit.name} (${rangeM} м): ${shots.length} стрелков, ${ammoSpent} патр., попаданий: ${hits}, подавление +${suppressionDelta}%${skipped.length ? `, не вели огонь: ${skipped.length}` : ""}`;
  logEntries.unshift({ kind: "combat", text: summaryText + (intensity.id !== "normal" ? `, режим огня: ${intensity.labelRu.toLowerCase()}` : "") });
  for (const c of casualties) {
    if (c.crew) continue;
    const sevRu = SEV_RU[c.severity];
    logEntries.push({
      kind: "medical",
      text: `${tag}Ранение: ${c.victimName} (${targetUnit.name}) — ${sevRu} (${LOC_RU[c.location] || c.location}), помощь не оказана`,
    });
  }

  return {
    ok: true,
    reason: shots.length ? (isReturn ? "Ответный огонь выполнен" : "Залп выполнен") : "Ни один стрелок не смог вести огонь",
    rangeM,
    shots,
    skipped,
    hits,
    casualties,
    suppressionDelta,
    ammoSpent,
    fireIntensity: intensity.id,
    firedSoldierIds: firedNow,
    logEntries,
    ...(debugLogEntries.length ? { debugLogEntries } : {}),
  };
}

/**
 * Двусторонний огневой контакт: залп стороны A по конкретным бойцам стороны B,
 * затем ответный огонь уцелевших боеспособных бойцов B по конкретным бойцам A.
 */

// ------------------------------------------------------------------ калибровка БК за 10-мин ход и режимы интенсивности огня

export const TURN_DURATION_MIN = 10;
// Доля 10-мин хода, в течение которой стрелок реально ведёт огонь по цели (огневой контакт).
export const CONTACT_DUTY_FACTOR = 0.036;

// Справочные ТТХ боевой скорострельности (выстр./мин). Диапазоны хранятся как [min, max].
export const WEAPON_COMBAT_ROF = Object.freeze({
  ak74: { labelRu: "АК-74", combatRofSingle: 40, combatRofBurst: 100, magSize: 30, carryAmmo: 180 },
  ak74m: { labelRu: "АК-74М", combatRofSingle: 40, combatRofBurst: 100, magSize: 30, carryAmmo: 180 },
  akm: { labelRu: "АКМ", combatRofSingle: 40, combatRofBurst: 100, magSize: 30, carryAmmo: 180 },
  aks74u: { labelRu: "АКС-74У", combatRofSingle: 40, combatRofBurst: 100, magSize: 30, carryAmmo: 180 },
  rpk74: { labelRu: "РПК-74", combatRofSingle: 50, combatRofBurst: 150, magSize: 45, carryAmmo: 450, machineGun: true },
  pk: { labelRu: "ПК", combatRofBurst: 250, magSize: 200, carryAmmo: 600, barrelLimit: 500, machineGun: true },
  pkm: { labelRu: "ПКМ", combatRofBurst: 250, magSize: 100, carryAmmo: 600, barrelLimit: 400, machineGun: true },
  pkt: { labelRu: "ПКТ", combatRofBurst: 250, magSize: 250, carryAmmo: 2000, barrelLimit: 500, machineGun: true },
  pkt_coax: { labelRu: "ПКТ спаренный", combatRofBurst: 250, magSize: 250, carryAmmo: 2000, barrelLimit: 500, machineGun: true },
  m249: { labelRu: "M249", combatRofBurst: 150, combatRofBurstRange: [100, 200], magSize: 200, carryAmmo: 600, barrelLimit: 400, machineGun: true },
  m240b: { labelRu: "M240B", combatRofBurst: 160, combatRofBurstRange: [120, 200], magSize: 100, carryAmmo: 800, barrelLimit: 500, machineGun: true },
  mg3: { labelRu: "MG-3", combatRofBurst: 200, combatRofBurstRange: [150, 250], magSize: 100, carryAmmo: 800, barrelLimit: 500, machineGun: true },
  mg42: { labelRu: "MG-42", combatRofBurst: 75, combatRofBurstRange: [50, 100], magSize: 50, carryAmmo: 500, barrelLimit: 400, machineGun: true },
  m4a1: { labelRu: "M4A1", combatRofSingle: 45, combatRofBurst: 90, magSize: 30, carryAmmo: 210 },
  m16a2: { labelRu: "M16A2", combatRofSingle: 45, combatRofBurst: 90, magSize: 30, carryAmmo: 210 },
  uar15: { labelRu: "UAR-15", combatRofSingle: 45, combatRofBurst: 90, magSize: 30, carryAmmo: 210 },
  scar_l: { labelRu: "SCAR-L", combatRofSingle: 45, combatRofBurst: 90, magSize: 30, carryAmmo: 210 },
  scar_h: { labelRu: "SCAR-H", combatRofSingle: 40, combatRofBurst: 90, magSize: 20, carryAmmo: 160 },
  hk416: { labelRu: "HK416", combatRofSingle: 45, combatRofBurst: 90, magSize: 30, carryAmmo: 210 },
  sig516: { labelRu: "SIG 516", combatRofSingle: 45, combatRofBurst: 90, magSize: 30, carryAmmo: 210 },
  rpg7: { labelRu: "РПГ-7", combatRofSingle: 5, combatRofBurst: 5, combatRofRange: [4, 6], magSize: 1, carryAmmo: 3 },
  rpg7_pg7vl: { labelRu: "РПГ-7 (ПГ-7ВЛ)", combatRofSingle: 5, combatRofBurst: 5, combatRofRange: [4, 6], magSize: 1, carryAmmo: 3 },
  lmp2017: { labelRu: "60-мм миномёт LMP-2017", combatRofSingle: 10, combatRofBurst: 10, magSize: 1, carryAmmo: 20, indirect: true },
  mortar60: { labelRu: "60-мм миномёт", combatRofSingle: 10, combatRofBurst: 10, magSize: 1, carryAmmo: 20, indirect: true },
});

const ROF_ALIASES = {
  ak_74: "ak74", "ак-74": "ak74", ak74m_: "ak74m", "ак-74м": "ak74m", "акм": "akm",
  rpk: "rpk74", "рпк-74": "rpk74", "пк": "pk", "пкм": "pkm", "пкт": "pkt",
  m249_saw: "m249", saw: "m249", m240: "m240b", mg_3: "mg3", mg_42: "mg42",
  m4: "m4a1", m16: "m16a2", uar_15: "uar15", scarl: "scar_l", scarh: "scar_h", hk_416: "hk416", sig_516: "sig516",
  rpg_7: "rpg7", "рпг-7": "rpg7", lmp_2017: "lmp2017", "lmp-2017": "lmp2017", mortar_60: "mortar60", "60mm_mortar": "mortar60",
};

/** ТТХ боевой скорострельности оружия либо null, если для оружия калибровка не задана. */
export function combatRofFor(weaponId) {
  if (!weaponId) return null;
  const k = String(weaponId).toLowerCase().trim();
  const id = WEAPON_COMBAT_ROF[k] ? k : ROF_ALIASES[k];
  return id ? { weaponId: id, ...WEAPON_COMBAT_ROF[id] } : null;
}

export const FIRE_INTENSITY_MODES = Object.freeze({
  economical: Object.freeze({ id: "economical", labelRu: "Экономный", ammoFactor: 0.5, suppressionFactor: 0.7 }),
  normal: Object.freeze({ id: "normal", labelRu: "Обычный", ammoFactor: 1.0, suppressionFactor: 1.0 }),
  intensive: Object.freeze({ id: "intensive", labelRu: "Интенсивный-подавляющий", ammoFactor: 2.0, suppressionFactor: 1.5 }),
});

const INTENSITY_ALIASES = {
  economical: "economical", economy: "economical", eco: "economical", "экономный": "economical", "экономно": "economical",
  normal: "normal", standard: "normal", "обычный": "normal", "обычный огонь": "normal",
  intensive: "intensive", suppressive: "intensive", intense: "intensive", "интенсивный": "intensive", "интенсивный-подавляющий": "intensive", "подавляющий": "intensive",
};

/** Режим интенсивности огня по строке (англ./рус.) либо объект режима; по умолчанию «Обычный». */
export function fireIntensityOf(mode) {
  if (mode && typeof mode === "object" && FIRE_INTENSITY_MODES[mode.id]) return FIRE_INTENSITY_MODES[mode.id];
  if (typeof mode === "string") {
    const k = INTENSITY_ALIASES[mode.toLowerCase().trim()];
    if (k) return FIRE_INTENSITY_MODES[k];
  }
  return FIRE_INTENSITY_MODES.normal;
}

/**
 * Расход БК за ход: боевая скорострельность × длительность хода × коэффициент огневого контакта × режим интенсивности,
 * с ограничением по остатку БК и пределу непрерывного огня ствола (пулемёты).
 * fireMode: "burst" (по умолчанию) | "single".
 */
export function computeTurnAmmoExpenditure(weaponId, opts = {}) {
  const ttx = combatRofFor(weaponId);
  const intensity = fireIntensityOf(opts.fireIntensity);
  const turnDurationMin = typeof opts.turnDurationMin === "number" && opts.turnDurationMin > 0 ? opts.turnDurationMin : TURN_DURATION_MIN;
  const duty = typeof opts.contactDutyFactor === "number" && opts.contactDutyFactor >= 0 ? opts.contactDutyFactor : CONTACT_DUTY_FACTOR;
  if (!ttx) {
    const legacy = weaponProfile(weaponId).rounds;
    const rounds = typeof opts.remainingAmmo === "number" ? Math.min(legacy, Math.max(0, opts.remainingAmmo)) : legacy;
    return { weaponId, rounds, rawRounds: legacy, fireIntensity: intensity.id, turnDurationMin, calibrated: false };
  }
  const rof = opts.fireMode === "single" && typeof ttx.combatRofSingle === "number" ? ttx.combatRofSingle : (ttx.combatRofBurst ?? ttx.combatRofSingle);
  const raw = rof * turnDurationMin * duty * intensity.ammoFactor;
  let rounds = Math.round(raw);
  if (typeof ttx.barrelLimit === "number") rounds = Math.min(rounds, Math.round(ttx.barrelLimit * turnDurationMin / TURN_DURATION_MIN));
  if (typeof opts.remainingAmmo === "number") rounds = Math.min(rounds, Math.max(0, Math.floor(opts.remainingAmmo)));
  return {
    weaponId: ttx.weaponId, rounds, rawRounds: r3(raw), combatRof: rof, contactDutyFactor: duty,
    fireIntensity: intensity.id, fireIntensityLabelRu: intensity.labelRu, turnDurationMin, carryAmmo: ttx.carryAmmo, calibrated: true,
  };
}

function normalizeFiredIds(v) {
  if (!v) return null;
  if (v instanceof Set) return v;
  if (Array.isArray(v)) {
    // Массив: синхронизируем через обёртку Set, которая дописывает новые id в массив.
    const set = new Set(v.map(String));
    return {
      has: (x) => set.has(x),
      add: (x) => { if (!set.has(x)) { set.add(x); v.push(x); } },
      [Symbol.iterator]: () => set[Symbol.iterator](),
    };
  }
  return null;
}

// Подготовленная оборона: боец в стойке dug_in в окопе / блиндаже / укрытии.
export const PREPARED_DEFENSE_SUPPRESSION_FACTOR = 0.65;
const PREPARED_COVER_IDS = new Set(["trench", "dugout", "building"]);

function preparedDefenseSuppressionFactor(victim, targetUnit, coverProfile, w) {
  if (!w || w.kind !== "small_arms") return 1;
  const stance = victim ? stanceOf(victim, targetUnit) : (targetUnit?.posture ?? "standing");
  const unitDug = targetUnit?.posture === "dug_in" || targetUnit?.dugIn === true;
  if (stance !== "dug_in" && !unitDug) return 1;
  const coverId = coverProfile?.id ?? null;
  const covered = coverId ? PREPARED_COVER_IDS.has(coverId) || (coverProfile.fraction ?? 0) >= 0.5 : false;
  if (!covered) return 1;
  return PREPARED_DEFENSE_SUPPRESSION_FACTOR;
}

function firedIdsOut(v) {
  if (!v) return [];
  if (v instanceof Set) return [...v];
  if (Array.isArray(v)) return [...v];
  return [];
}

/**
 * Двусторонний огневой контакт: залп стороны A по конкретным бойцам стороны B,
 * затем ответный огонь уцелевших боеспособных бойцов B по конкретным бойцам A.
 * context.firedSoldierIds (Set | Array) — стволы, уже израсходовавшие ресурс огня в этом ходу;
 * они не стреляют повторно, а отстрелявшие в этом контакте дописываются в набор.
 * context.fireIntensity / attackerFireIntensity / defenderFireIntensity — режим интенсивности огня.
 */
export function resolveSquadEngagement(unitA, unitB, context = {}) {
  const rng = context.rng || createRng(context.seed ?? 1337);
  const aCtx = { ...context, returnFire: false, rng, fireIntensity: context.attackerFireIntensity ?? context.fireIntensity };
  const bCtx = { ...context, returnFire: false, rng, fireIntensity: context.defenderFireIntensity ?? context.fireIntensity };
  delete bCtx.nearbyUnits;
  if (typeof context.defenderMoraleAccuracyMult === "number") bCtx.moraleAccuracyMult = context.defenderMoraleAccuracyMult;
  else delete bCtx.moraleAccuracyMult;
  if (context.defenderRoeMode !== undefined) bCtx.roeMode = context.defenderRoeMode;
  else delete bCtx.roeMode;
  // Ответный огонь перенацеливается только по Known обороняющейся стороны.
  bCtx.retargetUnits = Array.isArray(context.defenderRetargetUnits) ? context.defenderRetargetUnits : [];
  aCtx.retargetUnits = Array.isArray(context.retargetUnits) ? context.retargetUnits : [];
  if (context.defenderAllowedShooterIds) delete aCtx.allowedShooterIds;
  if (context.defenderAllowedShooterIds) bCtx.allowedShooterIds = context.defenderAllowedShooterIds;
  // Инициатива первого залпа по циклу OODA — только по явному запросу useOodaInitiative: true.
  let ooda = null;
  let defenderFirst = false;
  if (context.useOodaInitiative === true) {
    const oodaA = oodaSecondsOf(computeUnitOodaSeconds(unitA, context.oodaCtxA ?? {}));
    const oodaB = oodaSecondsOf(computeUnitOodaSeconds(unitB, context.oodaCtxB ?? {}));
    defenderFirst = oodaB < oodaA;
    const first = defenderFirst ? unitB : unitA;
    ooda = {
      oodaA,
      oodaB,
      firstShooterId: first?.id ?? null,
      firstShooter: defenderFirst ? "defender" : "attacker",
      attackerId: unitA?.id ?? null,
      defenderId: unitB?.id ?? null,
      advantageSec: Math.round(Math.abs(oodaA - oodaB) * 100) / 100,
    };
  }
  let attackerVolley;
  let returnFireVolley;
  if (defenderFirst) {
    returnFireVolley = resolveOneWayVolley(unitB, unitA, bCtx);
    attackerVolley = resolveOneWayVolley(unitA, unitB, aCtx, { returnFire: true });
  } else {
    attackerVolley = resolveOneWayVolley(unitA, unitB, aCtx);
    returnFireVolley = resolveOneWayVolley(unitB, unitA, bCtx, { returnFire: true });
  }
  const ammoA = attackerVolley.ammoSpent;
  const ammoB = returnFireVolley.ammoSpent;
  const logEntries = defenderFirst
    ? [...returnFireVolley.logEntries, ...attackerVolley.logEntries]
    : [...attackerVolley.logEntries, ...returnFireVolley.logEntries];
  const shots = defenderFirst
    ? [...returnFireVolley.shots, ...attackerVolley.shots]
    : [...attackerVolley.shots, ...returnFireVolley.shots];
  const casualties = [
    ...attackerVolley.casualties.map((c) => ({ ...c, side: c.side ?? unitB?.side ?? null, unitId: c.unitId ?? unitB?.id ?? null })),
    ...returnFireVolley.casualties.map((c) => ({ ...c, side: c.side ?? unitA?.side ?? null, unitId: c.unitId ?? unitA?.id ?? null, returnFire: true })),
  ];
  let summary = `${unitA?.name || "A"} ↔ ${unitB?.name || "B"}: залп A — ${attackerVolley.shots.length} стрелков, ${attackerVolley.hits} попаданий; ответный огонь B — ${returnFireVolley.shots.length} стрелков, ${returnFireVolley.hits} попаданий`;
  if (ooda) {
    const nameA = unitA?.name || "A";
    const nameB = unitB?.name || "B";
    const firstName = defenderFirst ? nameB : nameA;
    const secondName = defenderFirst ? nameA : nameB;
    const firstSec = defenderFirst ? ooda.oodaB : ooda.oodaA;
    const secondSec = defenderFirst ? ooda.oodaA : ooda.oodaB;
    const text = ooda.advantageSec > 0
      ? "Инициатива по циклу OODA: " + firstName + " реагирует быстрее (" + firstSec + " с против " + secondSec + " с у " + secondName + ", преимущество " + ooda.advantageSec + " с) и открывает огонь первым; " + secondName + " отвечает уже под огнём, после потерь и подавления."
      : "Инициатива по циклу OODA: время реакции сторон равно (" + firstSec + " с); первым открывает огонь " + firstName + " (атакующая сторона).";
    logEntries.unshift({ kind: "combat", text });
    summary += "; первым открыл огонь " + firstName;
  }
  const out = {
    ok: attackerVolley.ok || returnFireVolley.ok,
    contractVersion: SQUAD_COMBAT_CONTRACT_VERSION,
    rangeM: attackerVolley.rangeM ?? returnFireVolley.rangeM,
    attackerVolley,
    defenderVolley: returnFireVolley,
    initialVolley: attackerVolley,
    returnFireVolley,
    shots,
    wounds: casualties,
    casualties,
    ammoSpent: { attacker: ammoA, defender: ammoB, total: ammoA + ammoB },
    firedSoldierIds: firedIdsOut(context.firedSoldierIds),
    firedThisEngagement: [...(attackerVolley.firedSoldierIds || []), ...(returnFireVolley.firedSoldierIds || [])],
    logEntries,
    summary: { text: summary, attackerShots: attackerVolley.shots.length, returnFireShots: returnFireVolley.shots.length, attackerHits: attackerVolley.hits, returnFireHits: returnFireVolley.hits },
  };
  const debugEntries = [...(attackerVolley.debugLogEntries || []), ...(returnFireVolley.debugLogEntries || [])];
  if (debugEntries.length) out.debugLogEntries = debugEntries;
  if (ooda) {
    out.ooda = ooda;
    out.firstShooterId = ooda.firstShooterId;
    out.fireOrder = defenderFirst ? [unitB?.id ?? null, unitA?.id ?? null] : [unitA?.id ?? null, unitB?.id ?? null];
  }
  return out;
}

function oodaSecondsOf(v) {
  const n = typeof v === "number" ? v : (v && typeof v === "object" ? (v.seconds ?? v.oodaSec ?? v.oodaSeconds) : NaN);
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 14;
}

/**
 * Встречный бой с инициативой первого залпа по циклу OODA: сторона с меньшим временем OODA
 * (computeUnitOodaSeconds) открывает огонь первой. unitA — атакующая сторона, unitB — обороняющаяся;
 * соответствие сохраняется в полях attackerVolley / returnFireVolley и в ooda.attackerId / ooda.defenderId.
 */
export function resolveMeetingEngagementWithOoda(unitA, unitB, opts = {}) {
  return resolveSquadEngagement(unitA, unitB, { ...opts, useOodaInitiative: true, returnFire: true });
}

function shooterIdsOf(unit) {
  const ids = [];
  for (const sh of buildShooters(unit || {})) {
    const id = sh.soldier?.id;
    if (id != null && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * Один 10-мин ход: несколько атакующих отделений против одного обороняющегося.
 * Стволы обороняющегося честно распределяются между атакующими (по кругу), поэтому каждый
 * ствол обороны ведёт ответный огонь не более одного раза за ход. Уже отстрелявшие в этом ходу
 * стволы (opts.firedSoldierIds) повторно не стреляют.
 */
export function resolveMultiSquadEngagement(attackers, defender, opts = {}) {
  const list = (Array.isArray(attackers) ? attackers : [attackers]).filter(Boolean);
  const fired = opts.firedSoldierIds ?? new Set();
  const rng = opts.rng || createRng(opts.seed ?? 1337);
  const defIds = shooterIdsOf(defender);
  const already = new Set(firedIdsOut(fired).map(String));
  const available = defIds.filter((id) => !already.has(String(id)));
  const assignment = list.map(() => []);
  available.forEach((id, i) => { if (list.length) assignment[i % list.length].push(id); });

  const engagements = [];
  const logEntries = [];
  let attackerShots = 0; let defenderShots = 0; let attackerHits = 0; let defenderHits = 0;
  let attackerAmmo = 0; let defenderAmmo = 0;
  const casualtiesOnDefense = []; const casualtiesOnAttackers = [];

  list.forEach((atk, i) => {
    const ctx = {
      ...opts,
      rng,
      firedSoldierIds: fired,
      defenderAllowedShooterIds: assignment[i],
      fireIntensity: opts.fireIntensity,
      attackerFireIntensity: opts.attackerFireIntensity ?? opts.fireIntensity,
      defenderFireIntensity: opts.defenderFireIntensity ?? opts.fireIntensity,
    };
    const e = resolveSquadEngagement(atk, defender, ctx);
    engagements.push({ attackerId: atk?.id ?? null, assignedDefenderIds: [...assignment[i]], result: e });
    attackerShots += e.attackerVolley.shots.length;
    defenderShots += e.returnFireVolley.shots.length;
    attackerHits += e.attackerVolley.hits;
    defenderHits += e.returnFireVolley.hits;
    attackerAmmo += e.ammoSpent.attacker;
    defenderAmmo += e.ammoSpent.defender;
    casualtiesOnDefense.push(...e.attackerVolley.casualties);
    casualtiesOnAttackers.push(...e.returnFireVolley.casualties);
    logEntries.push(...e.logEntries);
  });

  const summaryText = `${defender?.name || "Оборона"} против ${list.length} атакующих отделений: огонь атакующих — ${attackerShots} стрелков, ${attackerHits} попаданий, расход ${attackerAmmo} патр.; ответный огонь обороны — ${defenderShots} стволов (каждый ствол не более одного раза за ход), ${defenderHits} попаданий, расход ${defenderAmmo} патр.; потери обороны: ${casualtiesOnDefense.length}, потери атакующих: ${casualtiesOnAttackers.length}`;
  logEntries.push({ kind: "combat", text: summaryText });
  return {
    ok: engagements.some((x) => x.result.ok),
    contractVersion: SQUAD_COMBAT_CONTRACT_VERSION,
    engagements,
    defenderAssignment: assignment.map((ids, i) => ({ attackerId: list[i]?.id ?? null, defenderIds: [...ids] })),
    shots: { attackers: attackerShots, defender: defenderShots },
    hits: { attackers: attackerHits, defender: defenderHits },
    ammoSpent: { attackers: attackerAmmo, defender: defenderAmmo, total: attackerAmmo + defenderAmmo },
    casualties: { defense: casualtiesOnDefense, attackers: casualtiesOnAttackers },
    firedSoldierIds: firedIdsOut(fired),
    firedSoldierIdsRef: fired,
    logEntries,
    summary: { text: summaryText },
  };
}
