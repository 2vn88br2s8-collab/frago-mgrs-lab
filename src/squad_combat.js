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
import { inflictWound, refreshSoldierMedicalState } from "./soldier_model.js";
import { computeLineOfSight } from "./physical_los.js";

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
    targetStance: targetUnit?.posture ?? (targetProfile ? "mounted" : "standing"),
    obstacles: losObstaclesFor(context, from, to),
  };
  if (context.terrain !== undefined) spec.terrain = context.terrain;
  if (typeof context.earthCurvature === "boolean") spec.earthCurvature = context.earthCurvature;
  try {
    const res = computeLineOfSight(spec);
    return { hasLOS: Boolean(res.hasLOS), visibleFraction: typeof res.visibleFraction === "number" ? res.visibleFraction : (res.hasLOS ? 1 : 0), distanceM: res.distanceM, blockingPoint: res.blockingPoint ?? null };
  } catch {
    return { hasLOS: true, visibleFraction: 1, distanceM: D };
  }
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
    const destroyed = unit.destroyed === true || unit.combat?.destroyed === true || (typeof unit.integrity === "number" && unit.integrity <= 0);
    const gunner = capable.find((s) => /gunner/.test(s.billetId || "")) ?? capable[0] ?? null;
    const commander = capable.find((s) => s !== gunner && /commander/.test(s.billetId || "")) ?? capable.find((s) => s !== gunner) ?? null;
    if (arm.main) out.push({ soldier: gunner, weaponId: arm.main, vehicle: true, unit, role: "main", destroyed, noCrew: !gunner });
    if (arm.coax && commander) out.push({ soldier: commander, weaponId: arm.coax, vehicle: true, unit, role: "coax", destroyed, noCrew: false });
    if (!arm.main && !arm.coax) {
      for (const s of soldiers) for (const w of weaponsForSoldier(s)) out.push({ soldier: s, weaponId: w, vehicle: false, unit });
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
  const combatCapable = all.filter((sh) => sh.soldier && isCombatCapable(sh.soldier) && !sh.destroyed);
  const ableShooters = new Set(combatCapable.map((sh) => sh.soldier.id ?? sh.soldier)).size;
  if (combatCapable.length === 0) {
    return { ok: false, reason: "Нет боеспособных бойцов", rangeM: null, ableShooters: 0 };
  }
  const targetProfile = vehicleProfileOf(targetUnit);
  const targets = (targetUnit.soldiers || []).filter(isAliveTarget);
  const vehicleAlive = targetProfile && targetUnit.destroyed !== true && !(typeof targetUnit.integrity === "number" && targetUnit.integrity <= 0);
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
    const why = reasons.includes("no_ammo") ? "нет боекомплекта" : (reasons.includes("suppressed") ? "стрелки подавлены огнём" : "нет готовых к стрельбе бойцов");
    return { ok: false, reason: `Огонь невозможен: ${why}`, rangeM, ableShooters };
  }
  const inRange = ready.filter((sh) => {
    const d = shooterRange(sh, targetUnit, context);
    const w = weaponProfile(sh.weaponId);
    return d <= maxRangeFor(sh, context) && d >= (w.minRangeM ?? 0);
  });
  if (inRange.length === 0) {
    const maxRangeM = Math.max(...ready.map((sh) => maxRangeFor(sh, context)));
    if (typeof context.maxRangeM === "number" || maxRangeM <= DEFAULT_MAX_RANGE_M || rangeM > maxRangeM) {
      return { ok: false, reason: `Дистанция ${rangeM} м превышает дальность (${maxRangeM} м)`, rangeM, ableShooters };
    }
    return { ok: false, reason: `Дистанция ${rangeM} м вне дальности оружия стрелков`, rangeM, ableShooters };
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

function hitProbability(sh, w, rangeM, targetUnit, victimStance, context, los) {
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
  const cover = typeof context.coverFactor === "number" ? clamp(context.coverFactor, 0.15, 1) : 0.7;
  const targetCover = typeof targetUnit?.cover === "number" ? clamp(1 - targetUnit.cover, 0.15, 1) : 1;
  const vis = los && typeof los.visibleFraction === "number" && los.visibleFraction > 0 ? clamp(0.4 + 0.6 * los.visibleFraction, 0.4, 1) : 1;
  const burst = clamp(1 + 0.12 * (w.rounds - 1), 1, 1.8);
  const p = w.baseHit * rangeFactor * stability * exposure * woundPenalty * supPenalty * moraleFactor * marksFactor * cover * targetCover * vis * burst;
  return clamp(p, 0.02, 0.9);
}

function rollSeverity(rng, w, armorStopped) {
  const r = rng.next();
  const leth = w.lethality ?? 1;
  const pSevere = clamp(0.15 * leth + (w.blast ? 0.1 : 0), 0.05, 0.6);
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

/**
 * Разрешает залп подразделения: каждый боеспособный боец ведёт индивидуальный огонь.
 * @param {object} attackerUnit
 * @param {object} targetUnit
 * @param {object} [context] { rng, seed, rangeM, coverFactor, hasLos, obstacles, terrain, turn }
 */
export function resolveSquadVolley(attackerUnit, targetUnit, context = {}) {
  const check = canSquadEngage(attackerUnit, targetUnit, context);
  if (!check.ok) {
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

  const rng = context.rng || createRng(context.seed ?? 1337);
  const shooters = buildShooters(attackerUnit);
  const targetProfile = vehicleProfileOf(targetUnit);
  const armor = armorOf(targetUnit);
  const aliveTargets = () => (targetUnit.soldiers || []).filter(isAliveTarget);

  const shots = [];
  const skipped = [];
  const casualties = [];
  const logEntries = [];
  let hits = 0;
  let ammoSpent = 0;
  let suppressionAccum = 0;
  let moraleLossAccum = 0;

  const skip = (sh, reason, dist) => {
    skipped.push({ shooterId: sh.soldier?.id ?? null, shooterName: soldierName(sh.soldier), weaponId: sh.weaponId, reason, rangeM: dist == null ? null : Math.round(dist) });
  };

  for (const sh of shooters) {
    const pool = aliveTargets();
    const vehicleTargetAlive = targetProfile && targetUnit.destroyed !== true && !(typeof targetUnit.integrity === "number" && targetUnit.integrity <= 0);
    if (pool.length === 0 && !vehicleTargetAlive) break;

    const w = weaponProfile(sh.weaponId);
    const dist = shooterRange(sh, targetUnit, context);
    const distR = Math.round(dist);
    const name = soldierName(sh.soldier);

    const why = staticSkip(sh);
    if (why) { skip(sh, why, dist); continue; }
    if (dist > maxRangeFor(sh, context)) { skip(sh, "out_of_range", dist); continue; }
    if (dist < (w.minRangeM ?? 0)) { skip(sh, "too_close", dist); continue; }

    const from = shooterPos(sh.soldier, sh.unit);
    const los = checkShooterLos(from, unitAnchor(targetUnit), sh.soldier, targetUnit, context, {
      shooterId: sh.soldier?.id,
      observerStance: stanceOf(sh.soldier, sh.unit),
      observerProfileId: sh.vehicle ? vehicleProfileOf(sh.unit) : "soldier",
      indirect: w.indirect,
    });
    if (!los.hasLOS) { skip(sh, "los_blocked", dist); continue; }

    const rounds = sh.vehicle ? spendVehicleAmmo(sh.unit, sh.weaponId, w.rounds) : spendAmmo(sh.soldier, sh.weaponId, w.rounds);
    ammoSpent += rounds;

    // Выбор конкретной цели: боец (или член экипажа) из живых.
    const victim = pool.length ? pool[Math.floor(rng.next() * pool.length) % pool.length] : null;
    const victimStance = victim ? stanceOf(victim, targetUnit) : "mounted";
    const pHit = hitProbability(sh, w, Math.max(10, dist), targetUnit, victimStance, context, los);
    const hit = rng.next() < pHit;

    const shot = {
      shooterId: sh.soldier?.id ?? null,
      shooterName: name,
      weaponId: sh.weaponId,
      weaponLabelRu: w.labelRu,
      rounds,
      rangeM: distR,
      pHit: r3(pHit),
      hit,
      victimId: null,
      severity: null,
      result: hit ? "hit" : "miss",
    };

    const prefix = `${name} (${w.labelRu}, ${distR} м, ${rounds} ${w.kind === "anti_armor" || w.kind === "tank_gun" || w.kind === "frag" ? "выстр." : "патр."})`;

    if (!hit) {
      // Промах / близкий разрыв: подавление цели.
      const sup = w.suppression * 0.6 + (w.blast ? 3 : 0);
      suppressionAccum += sup;
      if (victim) { addSuppression(victim, sup * 0.5); addMoraleLoss(victim, 1); }
      moraleLossAccum += 1;
      logEntries.push({ kind: "combat", text: `${prefix}: ${w.blast ? "разрыв рядом с целью" : "промах"}, цель подавлена` });
      shots.push(shot);
      continue;
    }

    hits += 1;

    if (armor) {
      // Цель — техника: сравнение пробития оружия и брони.
      const pen = w.penetrationMm ?? 0;
      const penetrates = pen > 0 && pen >= armor.armorMm;
      shot.armorMm = armor.armorMm;
      shot.penetrationMm = pen;
      shot.penetrated = penetrates;
      if (!penetrates) {
        shot.result = "deflected";
        const sup = w.suppression + 4;
        suppressionAccum += sup;
        for (const c of pool) addSuppression(c, sup * 0.4);
        moraleLossAccum += 2;
        logEntries.push({ kind: "combat", text: `${prefix}: попадание в ${armor.labelRu} — броня не пробита (пробитие ${pen} мм против ${armor.armorMm} мм), экипаж подавлен` });
        shots.push(shot);
        continue;
      }
      const dmgBase = { anti_armor: 45, tank_gun: 70, autocannon: 20, hmg: 12, frag: 8, small_arms: 4 }[w.kind] ?? 5;
      const ratio = clamp(pen / Math.max(1, armor.armorMm), 1, 4);
      const dmg = Math.round(dmgBase * clamp(ratio / 2, 0.6, 1.5) * (0.8 + 0.4 * rng.next()));
      const left = damageVehicle(targetUnit, dmg);
      shot.result = "penetrated";
      shot.vehicleDamage = dmg;
      shot.vehicleIntegrity = left;
      suppressionAccum += w.suppression + 6;
      logEntries.push({ kind: "combat", text: `${prefix}: пробитие брони ${armor.labelRu} (пробитие ${pen} мм против ${armor.armorMm} мм), повреждение ${dmg}%, целостность ${left}%${left <= 0 ? " — техника уничтожена" : ""}` });
      if (victim) {
        const severity = left <= 0 ? "severe" : rollSeverity(rng, w, false);
        const location = LOCATIONS[Math.floor(rng.next() * LOCATIONS.length) % LOCATIONS.length];
        applyWound(victim, severity, location, "shrapnel");
        addSuppression(victim, 20);
        addMoraleLoss(victim, 8);
        shot.victimId = victim.id;
        shot.severity = severity;
        casualties.push({ shooterId: shot.shooterId, victimId: victim.id, victimName: victim.fullName || victim.name || victim.id, severity, location, crew: true });
        logEntries.push({ kind: "medical", text: `Экипаж ${armor.labelRu}: ${soldierName(victim)} — ${SEV_RU[severity]} ранение (${LOC_RU[location]}), помощь не оказана` });
      }
      shots.push(shot);
      continue;
    }

    if (!victim) { shots.push(shot); continue; }

    // Пехотная цель: индивидуальная защита (бронежилет) против пробития.
    const bodyArmorMm = typeof victim.armorMm === "number" ? victim.armorMm : (victim.equipment?.armor ? 4 : 0);
    const stopped = w.kind === "small_arms" && bodyArmorMm > (w.penetrationMm ?? 0) && rng.next() < 0.5;
    const severity = rollSeverity(rng, w, stopped);
    const location = LOCATIONS[Math.floor(rng.next() * LOCATIONS.length) % LOCATIONS.length];
    applyWound(victim, severity, location, w.blast ? "shrapnel" : "gunshot");
    addSuppression(victim, 15 + w.suppression);
    addMoraleLoss(victim, severity === "severe" ? 12 : severity === "moderate" ? 8 : 5);
    suppressionAccum += w.suppression + 6;
    moraleLossAccum += 3;
    shot.victimId = victim.id;
    shot.severity = severity;
    shot.location = location;
    shot.result = stopped ? "armor_stopped" : "hit";
    casualties.push({
      shooterId: shot.shooterId,
      victimId: victim.id,
      victimName: victim.fullName || victim.name || victim.id,
      severity,
      location,
    });
    const vName = victim.fullName || victim.name || victim.id;
    logEntries.push({
      kind: "combat",
      text: `${prefix}: попадание в ${vName} — ${SEV_RU[severity]} ранение (${LOC_RU[location]})${stopped ? ", бронежилет частично погасил удар" : ""}`,
    });
    shots.push(shot);
  }

  for (const sk of skipped) {
    logEntries.push({ kind: "combat", text: `${sk.shooterName} (${weaponProfile(sk.weaponId).labelRu}${sk.rangeM != null ? `, ${sk.rangeM} м` : ""}): огонь не вёлся — ${SKIP_REASON_RU[sk.reason] || sk.reason}` });
  }

  const suppressionDelta = Math.min(60, Math.round(suppressionAccum));
  targetUnit.suppression = Math.min(100, (targetUnit.suppression || 0) + suppressionDelta);
  if (typeof targetUnit.morale === "number") targetUnit.morale = clamp(targetUnit.morale - moraleLossAccum, 0, 100);
  else if (moraleLossAccum > 0) targetUnit.morale = clamp(100 - moraleLossAccum, 0, 100);

  const rangeM = check.rangeM;
  const summaryText = `${attackerUnit.name} → ${targetUnit.name} (${rangeM} м): ${shots.length} стрелков, ${ammoSpent} патр., попаданий: ${hits}, подавление +${suppressionDelta}%${skipped.length ? `, не вели огонь: ${skipped.length}` : ""}`;
  logEntries.unshift({ kind: "combat", text: summaryText });
  for (const c of casualties) {
    if (c.crew) continue;
    const sevRu = SEV_RU[c.severity];
    logEntries.push({
      kind: "medical",
      text: `Ранение: ${c.victimName} (${targetUnit.name}) — ${sevRu} (${LOC_RU[c.location] || c.location}), помощь не оказана`,
    });
  }

  return {
    ok: true,
    reason: shots.length ? "Залп выполнен" : "Ни один стрелок не смог вести огонь",
    rangeM,
    shots,
    skipped,
    hits,
    casualties,
    suppressionDelta,
    ammoSpent,
    logEntries,
  };
}
