// Блок 5 — Оружие, баллистика, боевые части, взрыватели и покомпонентные повреждения техники.
// Автономный чистый ES-модуль: без DOM, 100% детерминизм через ./rng.js.
// Все объекты состояния — простые данные (JSON round-trip без потерь).

import { createRng, hashSeed } from "./rng.js";
import { computeSoldierTraining } from "./soldier_model.js";

// ---------------------------------------------------------------------------
// Утилиты
// ---------------------------------------------------------------------------

const COMPONENTS = Object.freeze(["optics", "weapons", "mobility", "comms"]);
const COMPONENT_LABELS = Object.freeze({
  optics: "оптика/сенсоры",
  weapons: "вооружение",
  mobility: "ходовая/двигатель",
  comms: "связь",
});

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
function num(v, dflt) { const n = Number(v); return Number.isFinite(n) ? n : dflt; }
function r3(v) { return Math.round(v * 1000) / 1000; }
function r2(v) { return Math.round(v * 100) / 100; }
function clone(o) { return JSON.parse(JSON.stringify(o)); }

/** Приводит переданный ГПСЧ/seed к объекту с next()/chance(). */
function resolveRng(rngOrSeed, fallbackLabel = "ballistics") {
  if (rngOrSeed && typeof rngOrSeed === "object" && typeof rngOrSeed.next === "function") return rngOrSeed;
  if (rngOrSeed !== undefined && rngOrSeed !== null) return createRng(rngOrSeed);
  return createRng(fallbackLabel);
}

function rollChance(rng, p) {
  if (!(p > 0)) return false;
  if (p >= 1) return true;
  return rng.next() < p;
}

// ---------------------------------------------------------------------------
// 1. Покомпонентные повреждения техники
// ---------------------------------------------------------------------------

export const COMPONENT_IDS = COMPONENTS;
export const COMPONENT_STATUS = Object.freeze(["ok", "damaged", "destroyed"]);

/** Статус узла по его hp: hp > 60 → ok, 1..60 → damaged, 0 → destroyed. */
export function componentStatusFromHp(hp) {
  const h = clamp(num(hp, 100), 0, 100);
  if (h <= 0) return "destroyed";
  if (h <= 60) return "damaged";
  return "ok";
}

function makeComponent(src) {
  let hp = 100;
  if (typeof src === "number") hp = src;
  else if (src && typeof src === "object") {
    if (src.hp !== undefined) hp = num(src.hp, 100);
    else if (src.status === "destroyed") hp = 0;
    else if (src.status === "damaged") hp = 40;
  } else if (src === "destroyed") hp = 0;
  else if (src === "damaged") hp = 40;
  hp = r2(clamp(hp, 0, 100));
  return { status: componentStatusFromHp(hp), hp };
}

function normalizeDefense(spec = {}) {
  const smoke = spec.smokeLaunchers;
  let smokeCharges = 0;
  if (typeof smoke === "number") smokeCharges = smoke;
  else if (smoke && typeof smoke === "object") smokeCharges = num(smoke.charges, 0);
  else if (smoke === true) smokeCharges = 6;

  const koep = spec.koep;
  let koepState = { installed: false, name: null, charges: null };
  if (koep === true) koepState = { installed: true, name: "КОЭП", charges: null };
  else if (koep && typeof koep === "object") {
    koepState = {
      installed: koep.installed !== false,
      name: koep.name ?? "КОЭП",
      charges: koep.charges === undefined || koep.charges === null ? null : Math.max(0, Math.floor(num(koep.charges, 0))),
    };
  }

  const aps = spec.hardKillAps;
  let apsState = { installed: false, name: null, ammo: 0 };
  if (aps === true) apsState = { installed: true, name: "КАЗ", ammo: 4 };
  else if (aps && typeof aps === "object") {
    apsState = {
      installed: aps.installed === true,
      name: aps.name ?? "КАЗ",
      ammo: Math.max(0, Math.floor(num(aps.ammo, aps.installed === true ? 4 : 0))),
    };
    // Необязательные ограничения КАЗ из профиля машины; при отсутствии не сохраняются.
    if (Array.isArray(aps.sectors)) apsState.sectors = [...aps.sectors];
    if (typeof aps.sectorDeg === "number" && Number.isFinite(aps.sectorDeg)) apsState.sectorDeg = aps.sectorDeg;
    if (typeof aps.maxSpeedMps === "number" && Number.isFinite(aps.maxSpeedMps)) apsState.maxSpeedMps = aps.maxSpeedMps;
    if (typeof aps.interceptTopAttack === "boolean") apsState.interceptTopAttack = aps.interceptTopAttack;
  }
  return {
    smokeLaunchers: { charges: Math.max(0, Math.floor(smokeCharges)) },
    koep: koepState,
    hardKillAps: apsState,
  };
}

/**
 * Правило mission kill (машина функционально выведена из строя):
 *  - корпус уничтожен (hullHp <= 0);
 *  - вооружение уничтожено;
 *  - оптика/сенсоры уничтожены;
 *  - ходовая уничтожена (обездвижена);
 *  - ходовая повреждена И одновременно повреждены/уничтожены связь или вооружение.
 */
export function computeMissionKill(state) {
  const reasons = [];
  const c = state.components ?? state;
  if (num(state.hullHp, 100) <= 0) reasons.push("hull_destroyed");
  if (c.weapons.status === "destroyed") reasons.push("weapons_destroyed");
  if (c.optics.status === "destroyed") reasons.push("optics_destroyed");
  if (c.mobility.status === "destroyed") reasons.push("mobility_destroyed");
  if (c.mobility.status === "damaged" && (c.comms.status !== "ok" || c.weapons.status !== "ok")) {
    reasons.push("mobility_impaired_with_comms_or_weapons");
  }
  return { missionKill: reasons.length > 0, missionKillReasons: reasons };
}

function refreshDerived(state) {
  for (const k of COMPONENTS) {
    state.components[k].hp = r2(clamp(num(state.components[k].hp, 0), 0, 100));
    state.components[k].status = componentStatusFromHp(state.components[k].hp);
  }
  state.hullHp = r2(clamp(num(state.hullHp, 0), 0, 100));
  state.destroyed = state.hullHp <= 0;
  const mk = computeMissionKill(state);
  state.missionKill = mk.missionKill;
  state.missionKillReasons = mk.missionKillReasons;
  return state;
}

/**
 * Создаёт единое JSON-сериализуемое состояние повреждений машины.
 * spec: { id, name, hullHp, armorMm, components: { optics, weapons, mobility, comms } (hp или {hp}),
 *         optics/weapons/mobility/comms на верхнем уровне, fire, smokeLaunchers, koep, hardKillAps,
 *         crew, crewTrainingScore }
 */
export function createVehicleDamageState(spec = {}) {
  const compSrc = spec.components ?? {};
  const components = {};
  for (const k of COMPONENTS) components[k] = makeComponent(compSrc[k] ?? spec[k]);
  const defense = normalizeDefense(spec.defense ?? spec);
  const fireSrc = spec.fire ?? {};
  const state = {
    id: spec.id ?? null,
    name: spec.name ?? "машина",
    armorMm: Math.max(0, num(spec.armorMm, 30)),
    hullHp: clamp(num(spec.hullHp, 100), 0, 100),
    destroyed: false,
    components,
    missionKill: false,
    missionKillReasons: [],
    fire: {
      active: fireSrc.active === true,
      intensity: r2(clamp(num(fireSrc.intensity, fireSrc.active ? 40 : 0), 0, 100)),
      turnsBurning: Math.max(0, Math.floor(num(fireSrc.turnsBurning, 0))),
    },
    defense,
    crewTrainingScore: spec.crewTrainingScore === undefined ? null : spec.crewTrainingScore,
  };
  if (Array.isArray(spec.crew)) state.crew = clone(spec.crew);
  if (!state.fire.active) state.fire.intensity = 0;
  return refreshDerived(state);
}

/** Нормализует произвольный вход (состояние или spec) в состояние повреждений (копия). */
function toDamageState(input) {
  if (input && typeof input === "object" && input.components && input.defense && input.fire && "hullHp" in input) {
    const s = clone(input);
    for (const k of COMPONENTS) if (!s.components[k]) s.components[k] = makeComponent(100);
    return refreshDerived(s);
  }
  if (input && typeof input === "object" && input.damageState) return toDamageState(input.damageState);
  return createVehicleDamageState(input ?? {});
}

// ---------------------------------------------------------------------------
// 2. Взрыватели
// ---------------------------------------------------------------------------

export const FUZE_TYPES = Object.freeze({
  contact: Object.freeze({
    id: "contact",
    label: "контактный",
    description: "Подрыв при касании поверхности или цели; базовое осколочно-фугасное действие.",
    weaponClasses: Object.freeze(["artillery", "mortar", "rocket"]),
  }),
  airburst: Object.freeze({
    id: "airburst",
    label: "воздушный подрыв",
    description: "Подрыв над целью: осколки сверху поражают пехоту в открытых окопах, но слабо действуют против перекрытий.",
    weaponClasses: Object.freeze(["artillery", "mortar"]),
  }),
  delayed: Object.freeze({
    id: "delayed",
    label: "замедленный",
    description: "Подрыв с задержкой после пробития перекрытий блиндажей и зданий; на открытом мягком грунте часть энергии уходит в воронку.",
    weaponClasses: Object.freeze(["artillery", "mortar", "rocket"]),
  }),
  proximity: Object.freeze({
    id: "proximity",
    label: "неконтактный радиовзрыватель",
    description: "Подрыв при пролёте рядом с целью; для зенитных пушек против медленных БпЛА. 5 градаций сферы поражения по калибру и скорости цели.",
    weaponClasses: Object.freeze(["aa_gun", "autocannon"]),
  }),
});

const OPEN_TRENCH_COVERS = new Set(["standing_trench", "hasty", "open", "prone_open", "none", "foxhole_open"]);
const OVERHEAD_COVERS = new Set(["overhead_cover", "dugout", "bunker", "building", "reinforced_building", "fortified"]);

export const PROXIMITY_SPHERE_TIERS = Object.freeze([
  Object.freeze({ tier: 1, label: "минимальная сфера поражения", lethalRadiusM: 1.5, pkBonus: 0.0 }),
  Object.freeze({ tier: 2, label: "малая сфера поражения", lethalRadiusM: 2.5, pkBonus: 0.08 }),
  Object.freeze({ tier: 3, label: "средняя сфера поражения", lethalRadiusM: 4.0, pkBonus: 0.16 }),
  Object.freeze({ tier: 4, label: "большая сфера поражения", lethalRadiusM: 6.0, pkBonus: 0.24 }),
  Object.freeze({ tier: 5, label: "максимальная сфера поражения", lethalRadiusM: 8.5, pkBonus: 0.32 }),
]);

/** Индекс калибра: 23 мм → ~1.0, 57+ мм → ~2.8. */
function caliberIndex(caliberMm) {
  const c = clamp(num(caliberMm, 30), 12, 100);
  if (c < 23) return 0.6 + (c - 12) * (0.4 / 11);
  if (c < 57) return 1.0 + (c - 23) * (1.8 / 34);
  return 2.8 + Math.min(0.4, (c - 57) * 0.01);
}

/** Фактор скорости цели: медленный БпЛА повышает градацию, быстрая цель понижает. */
function targetSpeedFactor(speedMps) {
  const v = Math.max(0, num(speedMps, 30));
  if (v <= 15) return 1.35;
  if (v <= 30) return 1.35 - (v - 15) * (0.2 / 15);
  if (v <= 60) return 1.15 - (v - 30) * (0.3 / 30);
  if (v <= 120) return 0.85 - (v - 60) * (0.25 / 60);
  if (v <= 250) return 0.6 - (v - 120) * (0.2 / 130);
  return 0.4;
}

/** 5 градаций сферы поражения неконтактного взрывателя зенитной пушки. */
export function computeProximitySphere(caliberMm = 30, targetSpeedMps = 30) {
  const idx = caliberIndex(caliberMm) * targetSpeedFactor(targetSpeedMps);
  let tier;
  if (idx < 0.85) tier = 1;
  else if (idx < 1.25) tier = 2;
  else if (idx < 1.75) tier = 3;
  else if (idx < 2.35) tier = 4;
  else tier = 5;
  const t = PROXIMITY_SPHERE_TIERS[tier - 1];
  return {
    sphereTier: tier,
    sphereLabel: t.label,
    lethalRadiusM: t.lethalRadiusM,
    triggerRadiusM: r2(t.lethalRadiusM * 1.25),
    pkBonus: t.pkBonus,
    sphereIndex: r3(idx),
    caliberMm: num(caliberMm, 30),
    targetSpeedMps: num(targetSpeedMps, 30),
  };
}

/**
 * evaluateFuzeEffect(fuzeType, ctx) — множители действия взрывателя.
 * ctx: { targetCover, caliberMm, targetSpeedMps, groundSoft }
 * Возвращает { fuzeType, label, effectMultiplier, radiusMultiplier, coverClass, proximity, logEntries }.
 */
export function evaluateFuzeEffect(fuzeType = "contact", ctx = {}) {
  const type = FUZE_TYPES[fuzeType] ? fuzeType : "contact";
  const cover = String(ctx.targetCover ?? "open");
  const isOpenTrench = OPEN_TRENCH_COVERS.has(cover);
  const isOverhead = OVERHEAD_COVERS.has(cover);
  const coverClass = isOverhead ? "overhead" : isOpenTrench ? "open_trench" : "other";
  const logEntries = [];
  let effectMultiplier = 1;
  let radiusMultiplier = 1;
  let proximity = null;

  if (type === "contact") {
    effectMultiplier = 1;
    if (isOverhead) effectMultiplier = 0.6;
    logEntries.push(`Контактный взрыватель: подрыв на поверхности, укрытие «${cover}».`);
  } else if (type === "airburst") {
    if (isOpenTrench) effectMultiplier = 2.6;
    else if (isOverhead) effectMultiplier = 0.25;
    else effectMultiplier = 1.4;
    radiusMultiplier = 1.15;
    logEntries.push(isOpenTrench
      ? `Воздушный подрыв: осколки сверху накрывают пехоту в открытом окопе («${cover}»), множитель ×${effectMultiplier}.`
      : isOverhead
        ? `Воздушный подрыв: перекрытие («${cover}») защищает цель, множитель ×${effectMultiplier}.`
        : `Воздушный подрыв: повышенное осколочное действие, множитель ×${effectMultiplier}.`);
  } else if (type === "delayed") {
    if (isOverhead) effectMultiplier = cover === "reinforced_building" || cover === "bunker" ? 2.2 : 2.8;
    else if (isOpenTrench) effectMultiplier = 0.9;
    else effectMultiplier = 0.85;
    radiusMultiplier = isOverhead ? 0.9 : 0.8;
    logEntries.push(isOverhead
      ? `Замедленный взрыватель: снаряд пробивает перекрытие («${cover}») и подрывается внутри, множитель ×${effectMultiplier}.`
      : `Замедленный взрыватель: часть энергии уходит в воронку, радиус осколков уменьшен.`);
  } else if (type === "proximity") {
    proximity = computeProximitySphere(ctx.caliberMm ?? 30, ctx.targetSpeedMps ?? 30);
    effectMultiplier = r3(1 + proximity.pkBonus);
    radiusMultiplier = r3(proximity.lethalRadiusM / 4);
    logEntries.push(`Неконтактный радиовзрыватель: калибр ${proximity.caliberMm} мм, скорость цели ${proximity.targetSpeedMps} м/с — градация ${proximity.sphereTier} (${proximity.sphereLabel}), радиус поражения ${proximity.lethalRadiusM} м.`);
  }

  return {
    fuzeType: type,
    label: FUZE_TYPES[type].label,
    effectMultiplier: r3(effectMultiplier),
    radiusMultiplier: r3(radiusMultiplier),
    coverClass,
    targetCover: cover,
    proximity,
    sphereTier: proximity ? proximity.sphereTier : null,
    logEntries,
  };
}

// ---------------------------------------------------------------------------
// 3. Боевые части
// ---------------------------------------------------------------------------

export const WARHEAD_TYPES = Object.freeze({
  HE: Object.freeze({ id: "HE", label: "фугасная", description: "Резкий пик избыточного давления в эпицентре и быстрое падение с дистанцией.", effectiveRadiusM: 25 }),
  HEAT: Object.freeze({ id: "HEAT", label: "кумулятивная", description: "Почти бесполезна при промахе; сильное пробитие и внутренние повреждения при прямом попадании.", effectiveRadiusM: 2 }),
  AP: Object.freeze({ id: "AP", label: "бронебойная", description: "Кинетическое пробитие брони при прямом попадании, минимальное действие рядом.", effectiveRadiusM: 1.5 }),
  FAE: Object.freeze({ id: "FAE", label: "термобарическая", description: "Ровное избыточное давление по облаку топливовоздушной смеси и высокий риск пожара; деградирует в сильный дождь.", effectiveRadiusM: 18 }),
  cluster: Object.freeze({ id: "cluster", label: "кассетная", description: "Широкое накрытие площади суббоеприпасами, повышенный урон внешним хрупким системам.", effectiveRadiusM: 45 }),
  superfrag: Object.freeze({ id: "superfrag", label: "суперосколочная (вольфрамовые шарики)", description: "Плотное поле вольфрамовых готовых поражающих элементов, повышенный урон оптике, антеннам и сенсорам.", effectiveRadiusM: 35 }),
  incendiary: Object.freeze({ id: "incendiary", label: "зажигательная", description: "Высокий шанс поджога и сильное подавление.", effectiveRadiusM: 15 }),
});

const WARHEAD_ALIASES = Object.freeze({
  he: "HE", frag: "HE", of: "HE", heat: "HEAT", shaped_charge: "HEAT", ap: "AP", kinetic: "AP",
  fae: "FAE", thermobaric: "FAE", tb: "FAE", cluster: "cluster", submunition: "cluster",
  superfrag: "superfrag", tungsten: "superfrag", incendiary: "incendiary", inc: "incendiary",
});

export function normalizeWarheadType(t) {
  if (WARHEAD_TYPES[t]) return t;
  const a = WARHEAD_ALIASES[String(t ?? "").toLowerCase()];
  return a ?? "HE";
}

function weatherKey(weather) {
  if (!weather) return "clear";
  if (typeof weather === "string") return weather.toLowerCase();
  return String(weather.precipitation ?? weather.weather ?? weather.type ?? weather.condition ?? "clear").toLowerCase();
}

/** Погодный модификатор для термобарических БЧ. */
export function faeWeatherModifier(weather) {
  const w = weatherKey(weather);
  if (w === "storm" || w === "thunderstorm" || w === "ливень") return 0.5;
  if (w === "heavy_rain" || w === "heavy rain" || w === "сильный дождь") return 0.6;
  if (w === "rain" || w === "дождь") return 0.85;
  if (w === "snow" || w === "heavy_snow") return 0.9;
  return 1;
}

function fragFalloff(d, radius) {
  if (d >= radius) return 0;
  const x = d / radius;
  return Math.pow(1 - x, 1.3);
}

/**
 * evaluateWarheadImpact(warheadType, params)
 * params: { distanceM, directHit, targetArmorMm, targetCover, fuzeType, weather, caliberMm, targetSpeedMps,
 *           chargeKg, penetrationMm }
 */
export function evaluateWarheadImpact(warheadType = "HE", params = {}) {
  const type = normalizeWarheadType(warheadType);
  const meta = WARHEAD_TYPES[type];
  const d = Math.max(0, num(params.distanceM, 0));
  const directHit = params.directHit === true || d <= 0.5;
  const armor = Math.max(0, num(params.targetArmorMm, 0));
  const caliber = Math.max(1, num(params.caliberMm, type === "HEAT" || type === "AP" ? 100 : 122));
  const fuze = evaluateFuzeEffect(params.fuzeType ?? "contact", {
    targetCover: params.targetCover, caliberMm: caliber, targetSpeedMps: params.targetSpeedMps,
  });
  const fuzeMult = fuze.fuzeType === "proximity" ? 1 : fuze.effectMultiplier;
  const logEntries = [];

  let effectiveRadiusM = meta.effectiveRadiusM * (fuze.fuzeType === "proximity" ? 1 : fuze.radiusMultiplier);
  let overpressureKpa = 0;
  let effectiveDamage = 0;
  let hullPenetrationMm = 0;
  let penetrated = false;
  let fireChance = 0;
  let suppressionDelta = 0;
  let weatherModifier = 1;
  const comp = { optics: 0, weapons: 0, mobility: 0, comms: 0 };
  const external = type === "cluster" || type === "superfrag" || type === "HE" || type === "incendiary" || fuze.fuzeType === "proximity";

  if (type === "HE") {
    const scale = Math.pow(caliber / 122, 1.2);
    const peak = 900 * scale;
    overpressureKpa = peak / Math.pow(1 + d / (2.5 * scale), 2.4);
    const frag = fragFalloff(d, effectiveRadiusM);
    effectiveDamage = (directHit ? 70 : 0) + 45 * frag;
    suppressionDelta = 60 * frag + (directHit ? 30 : 0);
    fireChance = 0.08 * frag + (directHit ? 0.1 : 0);
    hullPenetrationMm = directHit ? 25 * scale : 0;
    penetrated = directHit && hullPenetrationMm > armor;
    const ext = frag * (fuze.fuzeType === "delayed" && fuze.coverClass !== "overhead" ? 0.8 : 1);
    comp.optics = 55 * ext;
    comp.comms = 50 * ext;
    comp.mobility = 35 * ext;
    comp.weapons = 25 * ext;
    if (directHit) { comp.weapons += 40; comp.optics += 30; }
  } else if (type === "HEAT" || type === "AP") {
    effectiveRadiusM = meta.effectiveRadiusM;
    const basePen = type === "HEAT" ? Math.max(300, caliber * 6) : Math.max(150, caliber * 3.2 * (num(params.muzzleVelocityFactor, 1)));
    if (directHit) {
      hullPenetrationMm = num(params.penetrationMm, basePen);
      penetrated = hullPenetrationMm > armor;
      const margin = penetrated ? clamp((hullPenetrationMm - armor) / Math.max(1, hullPenetrationMm), 0.2, 1) : 0.15;
      effectiveDamage = penetrated ? 60 + 40 * margin : 18;
      overpressureKpa = 150;
      fireChance = penetrated ? (type === "HEAT" ? 0.55 : 0.35) : 0.08;
      suppressionDelta = 50;
      const inner = penetrated ? 1 : 0.25;
      comp.weapons = 70 * inner + 10;
      comp.optics = 60 * inner + 10;
      comp.mobility = 55 * inner;
      comp.comms = 50 * inner;
    } else {
      const splash = d <= effectiveRadiusM ? (1 - d / effectiveRadiusM) * 0.3 : 0;
      hullPenetrationMm = 0;
      penetrated = false;
      effectiveDamage = 6 * splash;
      overpressureKpa = 40 * splash;
      fireChance = 0.01 * splash;
      suppressionDelta = 10 * splash;
      comp.optics = 8 * splash;
      comp.comms = 6 * splash;
      comp.mobility = 4 * splash;
      comp.weapons = 3 * splash;
    }
  } else if (type === "FAE") {
    weatherModifier = faeWeatherModifier(params.weather);
    const cloudR = effectiveRadiusM;
    if (d <= cloudR) overpressureKpa = 320 * (1 - 0.15 * (d / cloudR));
    else if (d <= cloudR * 1.6) overpressureKpa = 320 * 0.85 * (1 - (d - cloudR) / (cloudR * 0.6));
    else overpressureKpa = 0;
    overpressureKpa *= weatherModifier;
    const inCloud = d <= cloudR * 1.6 ? clamp(overpressureKpa / 320, 0, 1) : 0;
    effectiveDamage = 85 * inCloud;
    suppressionDelta = 70 * inCloud;
    fireChance = 0.7 * inCloud * weatherModifier;
    hullPenetrationMm = 0;
    penetrated = false;
    comp.optics = 45 * inCloud;
    comp.comms = 40 * inCloud;
    comp.weapons = 30 * inCloud;
    comp.mobility = 25 * inCloud;
  } else if (type === "cluster" || type === "superfrag") {
    const frag = fragFalloff(d, effectiveRadiusM) * (d <= effectiveRadiusM ? 1 : 0);
    const density = type === "superfrag" ? 1.0 : 0.85;
    const coverage = d <= effectiveRadiusM ? Math.max(frag, 0.35 * (1 - d / effectiveRadiusM) + 0.15) : 0;
    effectiveDamage = 40 * coverage * density + (directHit ? 15 : 0);
    overpressureKpa = 60 * coverage;
    suppressionDelta = 55 * coverage;
    fireChance = 0.06 * coverage;
    hullPenetrationMm = type === "superfrag" ? 4 : 12 * (directHit ? 1 : coverage);
    penetrated = hullPenetrationMm > armor && armor < 15;
    const extBoost = type === "superfrag" ? 1.6 : 1.4;
    comp.optics = 60 * coverage * extBoost;
    comp.comms = 58 * coverage * extBoost;
    comp.mobility = 38 * coverage;
    comp.weapons = 22 * coverage;
  } else if (type === "incendiary") {
    const f = fragFalloff(d, effectiveRadiusM);
    effectiveDamage = 30 * f + (directHit ? 15 : 0);
    overpressureKpa = 30 * f;
    suppressionDelta = 80 * f + (directHit ? 15 : 0);
    fireChance = 0.85 * f + (directHit ? 0.1 : 0);
    hullPenetrationMm = 0;
    penetrated = false;
    comp.optics = 40 * f;
    comp.weapons = 20 * f;
    comp.mobility = 25 * f;
    comp.comms = 30 * f;
  }

  // Взрыватель модулирует осколочно-фугасное действие (кроме прямого пробития HEAT/AP и proximity-сферы).
  if (type !== "HEAT" && type !== "AP" && fuze.fuzeType !== "proximity") {
    effectiveDamage *= fuzeMult;
    suppressionDelta *= fuzeMult;
    for (const k of COMPONENTS) comp[k] *= fuzeMult;
  }
  if (fuze.fuzeType === "proximity" && fuze.proximity) {
    effectiveRadiusM = fuze.proximity.lethalRadiusM;
  }

  for (const k of COMPONENTS) comp[k] = r2(clamp(comp[k], 0, 100));
  effectiveDamage = r2(clamp(effectiveDamage, 0, 200));
  fireChance = r3(clamp(fireChance, 0, 0.98));
  suppressionDelta = r2(clamp(suppressionDelta, 0, 100));

  logEntries.push(`Боевая часть «${meta.label}»: дистанция ${r2(d)} м${directHit ? ", прямое попадание" : ""}, урон ${effectiveDamage}, избыточное давление ${r2(overpressureKpa)} кПа${penetrated ? ", броня пробита" : ""}.`);
  if (type === "FAE" && weatherModifier < 1) {
    logEntries.push(`Термобарическая БЧ: погода «${weatherKey(params.weather)}» рассеивает аэрозоль, эффективность ×${weatherModifier}.`);
  }
  if ((type === "cluster" || type === "superfrag") && (comp.optics > 0 || comp.comms > 0)) {
    logEntries.push(`${meta.label} БЧ: осколки поражают внешние системы — оптика ${comp.optics}, связь/антенны ${comp.comms}.`);
  }
  logEntries.push(...fuze.logEntries);

  return {
    warheadType: type,
    warheadLabel: meta.label,
    distanceM: r2(d),
    directHit,
    effectiveDamage,
    hullPenetrationMm: r2(hullPenetrationMm),
    penetrated,
    componentDamage: comp,
    externalFragmentation: external,
    fireChance,
    suppressionDelta,
    overpressureKpa: r2(overpressureKpa),
    effectiveRadiusM: r2(effectiveRadiusM),
    weatherModifier,
    fuzeEffect: fuze,
    logEntries,
  };
}

// ---------------------------------------------------------------------------
// Применение попадания к машине
// ---------------------------------------------------------------------------

function igniteFire(state, intensity, logEntries, cause) {
  const f = state.fire;
  if (f.active) {
    f.intensity = r2(clamp(f.intensity + intensity * 0.5, 0, 100));
    logEntries.push(`Пожар на «${state.name}» усилился (${cause}), интенсивность ${f.intensity}.`);
  } else {
    f.active = true;
    f.intensity = r2(clamp(intensity, 5, 100));
    f.turnsBurning = 0;
    logEntries.push(`На «${state.name}» возник пожар (${cause}), интенсивность ${f.intensity}.`);
  }
}

/**
 * applyVehicleHit(state, hit, opts)
 * hit: { warheadType, distanceM, directHit, fuzeType, weather, caliberMm, targetCover, impact (готовый результат evaluateWarheadImpact),
 *        forceIgnite }
 * Возвращает { state, hullPenetrated, impact, componentDamageApplied, hullDamage, ignited, missionKill, logEntries }.
 * Входное состояние не мутируется.
 */
export function applyVehicleHit(state, hit = {}, opts = {}) {
  const s = toDamageState(state);
  const rng = resolveRng(hit.rng ?? opts.rng ?? hit.seed ?? opts.seed, "vehicle-hit|" + (s.id ?? s.name));
  const logEntries = [];
  const type = normalizeWarheadType(hit.warheadType ?? hit.impact?.warheadType ?? "HE");
  const distanceM = Math.max(0, num(hit.distanceM, hit.impact?.distanceM ?? 0));
  const impact = hit.impact && hit.impact.componentDamage
    ? hit.impact
    : evaluateWarheadImpact(type, { ...hit, distanceM, targetArmorMm: hit.targetArmorMm ?? s.armorMm });

  if (hit.dud === true || impact.dud === true) {
    logEntries.push(`Неразрыв: боеприпас попал в «${s.name}», но не сработал — повреждений нет.`);
    return { state: s, hullPenetrated: false, impact, componentDamageApplied: { optics: 0, weapons: 0, mobility: 0, comms: 0 }, hullDamage: 0, ignited: false, missionKill: s.missionKill, logEntries };
  }

  const directHit = hit.directHit === true || impact.directHit === true || distanceM <= 0.5;
  const armor = Math.max(0, num(hit.targetArmorMm, s.armorMm));
  const kinetic = type === "HEAT" || type === "AP";
  const hullPenetrated = kinetic ? (directHit && impact.hullPenetrationMm > armor) : (directHit && impact.penetrated && impact.hullPenetrationMm > armor);

  const before = {};
  for (const k of COMPONENTS) before[k] = s.components[k].hp;
  const hullBefore = s.hullHp;
  const applied = { optics: 0, weapons: 0, mobility: 0, comms: 0 };

  if (kinetic && !directHit) {
    // Промах кумулятивного/бронебойного боеприпаса — минимальное действие.
    for (const k of COMPONENTS) applied[k] = impact.componentDamage[k] * 0.5;
  } else if (hullPenetrated) {
    for (const k of COMPONENTS) applied[k] = Math.max(impact.componentDamage[k], 20);
  } else {
    // Внешнее осколочное действие без пробития брони корпуса.
    const armorResist = clamp(1 - armor / 400, 0.55, 1);
    for (const k of COMPONENTS) {
      const extFactor = (k === "optics" || k === "comms") ? 1 : (k === "mobility" ? 0.9 : 0.6);
      applied[k] = impact.componentDamage[k] * extFactor * armorResist;
    }
  }

  for (const k of COMPONENTS) {
    applied[k] = r2(clamp(applied[k], 0, 100));
    s.components[k].hp = clamp(s.components[k].hp - applied[k], 0, 100);
  }

  let hullDamage = 0;
  if (hullPenetrated) hullDamage = Math.max(10, impact.effectiveDamage * 0.6);
  else if (directHit && !kinetic) hullDamage = Math.min(6, impact.effectiveDamage * 0.05);
  else if (directHit && kinetic) hullDamage = Math.min(4, impact.effectiveDamage * 0.1);
  hullDamage = r2(hullDamage);
  s.hullHp = clamp(s.hullHp - hullDamage, 0, 100);

  const where = directHit ? "прямое попадание" : `разрыв в ${r2(distanceM)} м`;
  logEntries.push(`«${s.name}»: ${where}, БЧ «${WARHEAD_TYPES[type].label}», ${hullPenetrated ? "броня корпуса пробита" : "броня корпуса не пробита"}.`);
  for (const k of COMPONENTS) {
    if (applied[k] > 0.05) {
      const st = componentStatusFromHp(s.components[k].hp);
      const stLabel = st === "ok" ? "исправен" : st === "damaged" ? "повреждён" : "уничтожен";
      logEntries.push(`  Узел «${COMPONENT_LABELS[k]}»: −${applied[k]} hp (${r2(before[k])} → ${r2(s.components[k].hp)}), ${stLabel}.`);
    }
  }
  if (hullDamage > 0) logEntries.push(`  Корпус: −${hullDamage} hp (${r2(hullBefore)} → ${r2(s.hullHp)}).`);

  let ignited = false;
  let fireChance = impact.fireChance;
  if (hullPenetrated) fireChance = Math.max(fireChance, type === "HEAT" ? 0.55 : 0.35);
  if (hit.forceIgnite === true) fireChance = 1;
  if (fireChance > 0 && rollChance(rng, fireChance)) {
    ignited = true;
    const base = type === "FAE" || type === "incendiary" ? 60 : type === "HEAT" ? 50 : 35;
    igniteFire(s, base + impact.effectiveDamage * 0.2, logEntries, `${WARHEAD_TYPES[type].label} БЧ`);
  }

  refreshDerived(s);
  if (s.destroyed) logEntries.push(`«${s.name}» уничтожена.`);
  else if (s.missionKill) logEntries.push(`«${s.name}»: mission kill (${s.missionKillReasons.join(", ")}).`);

  return {
    state: s,
    hullPenetrated,
    impact,
    componentDamageApplied: applied,
    hullDamage,
    ignited,
    missionKill: s.missionKill,
    logEntries,
  };
}

// ---------------------------------------------------------------------------
// 4. CEP, надёжность и случайное попадание
// ---------------------------------------------------------------------------

const CEP_SIGMA_FACTOR = 1 / Math.sqrt(2 * Math.LN2); // медиана Рэлея = sigma*sqrt(2 ln 2) = CEP

/** Точка падения вокруг цели: 2D-гаусс, откалиброванный так, что медиана радиальной ошибки = CEP. */
export function sampleImpactPoint(targetX, targetY, cepM, rngOrSeed) {
  const rng = resolveRng(rngOrSeed, "cep");
  const cep = Math.max(0, num(cepM, 0));
  if (cep === 0) return { impactX: targetX, impactY: targetY, radialErrorM: 0 };
  const u1 = Math.max(rng.next(), 1e-12);
  const u2 = rng.next();
  const mag = Math.sqrt(-2 * Math.log(u1)) * cep * CEP_SIGMA_FACTOR;
  const ang = 2 * Math.PI * u2;
  const dx = mag * Math.cos(ang);
  const dy = mag * Math.sin(ang);
  return { impactX: targetX + dx, impactY: targetY + dy, radialErrorM: mag };
}

function unitRadius(u, dflt) { return Math.max(0, num(u?.radiusM, dflt)); }

/**
 * resolveBallisticShot(shot)
 * shot: { targetX, targetY, target: { id, name, x, y, radiusM, ... }, cepM, reliability, warheadType, fuzeType,
 *         weather, caliberMm, nearbyUnits: [{ id, name, x, y, radiusM }], rng | seed, targetRadiusM }
 */
export function resolveBallisticShot(shot = {}) {
  const logEntries = [];
  const target = shot.target ?? {};
  const tx = num(shot.targetX, num(target.x, 0));
  const ty = num(shot.targetY, num(target.y, 0));
  const cep = Math.max(0, num(shot.cepM ?? shot.cep, 0));
  const reliability = clamp(num(shot.reliability ?? shot.pk, 0.95), 0, 1);
  const baseRng = resolveRng(shot.rng ?? shot.seed, "ballistic-shot");
  const cepRng = typeof baseRng.fork === "function" ? baseRng.fork("cep") : baseRng;
  const relRng = typeof baseRng.fork === "function" ? baseRng.fork("reliability") : baseRng;
  const fxRng = typeof baseRng.fork === "function" ? baseRng.fork("effects") : baseRng;

  const type = normalizeWarheadType(shot.warheadType ?? "HE");
  const { impactX, impactY, radialErrorM } = sampleImpactPoint(tx, ty, cep, cepRng);

  const targetR = unitRadius(target, num(shot.targetRadiusM, 3));
  const distToTarget = Math.hypot(impactX - tx, impactY - ty);
  const directHit = distToTarget <= targetR;

  // Надёжность — отдельный бросок, независимый от КВО.
  const functioned = reliability >= 1 ? true : reliability <= 0 ? false : relRng.next() < reliability;
  const dud = !functioned;

  const impact = evaluateWarheadImpact(type, {
    distanceM: distToTarget, directHit, targetArmorMm: shot.targetArmorMm ?? target.armorMm,
    targetCover: shot.targetCover ?? target.cover, fuzeType: shot.fuzeType, weather: shot.weather,
    caliberMm: shot.caliberMm, targetSpeedMps: shot.targetSpeedMps,
    ...(shot.penetrationMm !== undefined ? { penetrationMm: shot.penetrationMm } : {}),
  });
  const effR = impact.effectiveRadiusM;
  const kinetic = type === "HEAT" || type === "AP";

  logEntries.push(`Выстрел (${WARHEAD_TYPES[type].label} БЧ): КВО ${cep} м, точка падения (${r2(impactX)}, ${r2(impactY)}), отклонение ${r2(radialErrorM)} м.`);

  let primaryHit = false;
  let primaryDamage = 0;
  if (dud) {
    logEntries.push("Неразрыв: боеприпас не сработал, взрыва нет, ущерб нулевой.");
  } else {
    primaryHit = directHit || (!kinetic && distToTarget <= effR);
    primaryDamage = primaryHit ? impact.effectiveDamage : 0;
    if (directHit) logEntries.push(`Прямое попадание в основную цель «${target.name ?? target.id ?? "цель"}».`);
    else if (primaryHit) logEntries.push(`Основная цель «${target.name ?? target.id ?? "цель"}» в зоне поражения (${r2(distToTarget)} м).` + "");
    else logEntries.push(`Промах по основной цели «${target.name ?? target.id ?? "цель"}» (${r2(distToTarget)} м).`);
  }

  const strayHits = [];
  const nearby = Array.isArray(shot.nearbyUnits) ? shot.nearbyUnits : [];
  if (!dud && !directHit) {
    for (const u of nearby) {
      if (!u || (target.id !== undefined && u.id === target.id)) continue;
      const ux = num(u.x, 0);
      const uy = num(u.y, 0);
      const dist = Math.hypot(impactX - ux, impactY - uy);
      const reach = unitRadius(u, 3) + (kinetic ? Math.max(0.5, Math.min(effR, 1.0)) : effR);
      if (dist <= reach) {
        const imp = evaluateWarheadImpact(type, {
          distanceM: dist, directHit: dist <= unitRadius(u, 3), targetArmorMm: u.armorMm, targetCover: u.cover,
          fuzeType: shot.fuzeType, weather: shot.weather, caliberMm: shot.caliberMm, targetSpeedMps: u.speedMps,
        });
        strayHits.push({
          id: u.id ?? null,
          name: u.name ?? null,
          distanceM: r2(dist),
          directHit: dist <= unitRadius(u, 3),
          damage: imp.effectiveDamage,
          impact: imp,
        });
        logEntries.push(`Случайное попадание: «${u.name ?? u.id ?? "соседний юнит"}» поражён в ${r2(dist)} м от точки падения, урон ${imp.effectiveDamage}.`);
      }
    }
  }
  void fxRng;

  return {
    impactX: r3(impactX),
    impactY: r3(impactY),
    radialErrorM: r3(radialErrorM),
    cepM: cep,
    reliability,
    dud,
    warheadType: type,
    distanceToTargetM: r3(distToTarget),
    directHit: dud ? false : directHit,
    primaryHit,
    primaryDamage: r2(primaryDamage),
    effectiveRadiusM: effR,
    impact: dud ? { ...impact, effectiveDamage: 0, dud: true } : impact,
    strayHits,
    logEntries,
  };
}

// ---------------------------------------------------------------------------
// 5. Вторичный пожар техники
// ---------------------------------------------------------------------------

function normalizeTrainingScore(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return clamp(n > 1 ? n / 100 : n, 0, 1);
}

/** Выучка экипажа: computeSoldierTraining по бойцам, иначе числовой crewTrainingScore, иначе 0.5. */
export function resolveCrewTraining(vehicleOrState, opts = {}) {
  const crew = opts.crew ?? vehicleOrState?.crew ?? vehicleOrState?.damageState?.crew;
  if (Array.isArray(crew) && crew.length > 0) {
    let sum = 0;
    let n = 0;
    for (const m of crew) {
      if (!m) continue;
      try {
        const t = computeSoldierTraining(m);
        if (t && Number.isFinite(t.trainingScore)) { sum += t.trainingScore; n++; continue; }
      } catch { /* неизвестный тип службы — fallback ниже */ }
      const fb = normalizeTrainingScore(m.trainingScore);
      if (fb !== null) { sum += fb; n++; }
    }
    if (n > 0) return { trainingFactor: r3(sum / n), source: "computeSoldierTraining" };
  } else if (crew && typeof crew === "object") {
    try {
      const t = computeSoldierTraining(crew);
      if (t && Number.isFinite(t.trainingScore)) return { trainingFactor: r3(t.trainingScore), source: "computeSoldierTraining" };
    } catch { /* fallback */ }
  }
  const fb = normalizeTrainingScore(opts.crewTrainingScore ?? vehicleOrState?.crewTrainingScore ?? vehicleOrState?.damageState?.crewTrainingScore);
  if (fb !== null) return { trainingFactor: r3(fb), source: "crewTrainingScore" };
  return { trainingFactor: 0.5, source: "default" };
}

/** Поджечь машину (детерминированно, без броска). */
export function igniteVehicleFire(state, intensity = 40) {
  const s = toDamageState(state);
  const logs = [];
  igniteFire(s, intensity, logs, "внешний источник");
  return { state: s, logEntries: logs };
}

/**
 * stepVehicleFireTurn(vehicleOrState, opts)
 * opts: { dtMinutes, crew, crewTrainingScore, rng | seed, extinguishers, firefighting }
 * firefighting: false — экипаж не борется с огнём (покинул машину / нет средств), пожар развивается свободно.
 */
export function stepVehicleFireTurn(vehicleOrState, opts = {}) {
  const wrapped = vehicleOrState && typeof vehicleOrState === "object" && !vehicleOrState.components && vehicleOrState.damageState;
  const s = toDamageState(vehicleOrState);
  const logEntries = [];
  const dt = Math.max(0, num(opts.dtMinutes, 10));
  const dtFactor = dt / 10;
  const { trainingFactor, source } = resolveCrewTraining(vehicleOrState, opts);
  const rng = resolveRng(opts.rng ?? opts.seed, "vehicle-fire|" + (s.id ?? s.name) + "|" + s.fire.turnsBurning);
  const damageApplied = { hullHp: 0, optics: 0, weapons: 0, mobility: 0, comms: 0 };
  let extinguished = false;
  let localized = false;

  if (!s.fire.active) {
    logEntries.push(`«${s.name}»: пожара нет.`);
    const out = { extinguished: false, localized: false, stillBurning: false, trainingFactor, trainingSource: source, damageApplied, state: s, logEntries };
    if (wrapped) out.vehicle = { ...clone(vehicleOrState), damageState: s };
    return out;
  }

  s.fire.turnsBurning += 1;
  const intensity = s.fire.intensity;

  // Урон от огня за ход.
  damageApplied.hullHp = r2(intensity * 0.06 * dtFactor);
  damageApplied.mobility = r2(intensity * 0.05 * dtFactor);
  damageApplied.weapons = r2(intensity * 0.04 * dtFactor);
  damageApplied.optics = r2(intensity * 0.035 * dtFactor);
  damageApplied.comms = r2(intensity * 0.035 * dtFactor);
  s.hullHp = clamp(s.hullHp - damageApplied.hullHp, 0, 100);
  for (const k of COMPONENTS) s.components[k].hp = clamp(s.components[k].hp - damageApplied[k], 0, 100);
  logEntries.push(`«${s.name}» горит (ход ${s.fire.turnsBurning}, интенсивность ${r2(intensity)}): корпус −${damageApplied.hullHp}, ходовая −${damageApplied.mobility}, вооружение −${damageApplied.weapons}.`);

  // Борьба экипажа с огнём.
  const equipBonus = opts.extinguishers === false ? -0.1 : 0;
  const fights = opts.firefighting !== false;
  const pExtinguish = fights ? clamp(0.05 + 0.6 * trainingFactor + equipBonus - intensity * 0.002, 0.02, 0.95) : 0;
  const pLocalize = fights ? clamp(0.15 + 0.55 * trainingFactor + equipBonus, 0.05, 0.95) : 0;
  if (s.hullHp > 0 && rollChance(rng, pExtinguish)) {
    extinguished = true;
    s.fire.active = false;
    s.fire.intensity = 0;
    logEntries.push(`Экипаж «${s.name}» (выучка ${trainingFactor}) потушил пожар.`);
  } else if (s.hullHp > 0 && rollChance(rng, pLocalize)) {
    localized = true;
    s.fire.intensity = r2(Math.max(0, intensity * (0.6 - 0.25 * trainingFactor)));
    logEntries.push(`Экипаж «${s.name}» (выучка ${trainingFactor}) локализовал пожар, интенсивность снижена до ${s.fire.intensity}.`);
    if (s.fire.intensity <= 3) {
      extinguished = true;
      s.fire.active = false;
      s.fire.intensity = 0;
      logEntries.push(`Очаг на «${s.name}» окончательно погас.`);
    }
  } else {
    s.fire.intensity = r2(clamp(intensity + 6 * dtFactor, 0, 100));
    logEntries.push(`Экипажу «${s.name}» (выучка ${trainingFactor}) не удалось сбить пламя, интенсивность выросла до ${s.fire.intensity}.`);
  }

  if (s.fire.active && s.hullHp <= 0) {
    logEntries.push(`«${s.name}» выгорела и уничтожена.`);
  }
  refreshDerived(s);
  if (s.destroyed) s.fire.active = false;

  const result = {
    extinguished,
    localized,
    stillBurning: s.fire.active,
    trainingFactor,
    trainingSource: source,
    extinguishChance: r3(pExtinguish),
    localizeChance: r3(pLocalize),
    damageApplied,
    state: s,
    logEntries,
  };
  if (wrapped) result.vehicle = { ...clone(vehicleOrState), damageState: s };
  return result;
}

// ---------------------------------------------------------------------------
// 6. Защита техники против ПТУР
// ---------------------------------------------------------------------------

const KOEP_EFFECTIVE_GUIDANCE = new Set(["laser", "saclos_ir", "ir", "saclos", "beam_riding", "laser_beam"]);
const KOEP_WEAK_GUIDANCE = new Set(["wire", "optical", "manual", "radar", "fiber", "tv", "fire_and_forget_ir"]);

// Типы наведения, корректирующие полёт боеприпаса после пуска (поле guidance каталога).
// "manual" в каталоге означает ручное прицеливание до выстрела (РПГ-7), а не управление в полёте.
const GUIDED_IN_FLIGHT = new Set([
  "saclos", "saclos_ir", "saclos_wire", "saclos_beam", "wire", "fiber",
  "beam_riding", "laser_beam", "laser", "salh",
  "ir", "iir", "ir_f_and_f", "fire_and_forget_ir", "tv", "optical",
  "mclos", "radio", "command", "radar", "active_radar",
  "gnss", "gps", "inertial", "guided",
]);

/** Отсутствующее, manual, unguided или неизвестное guidance — неуправляемый боеприпас. */
export function isGuidedInFlight(spec = {}) {
  if (!spec || spec.guided === false || typeof spec.guidance !== "string") return false;
  return GUIDED_IN_FLIGHT.has(spec.guidance.trim().toLowerCase());
}

// sectors — допустимые проекции; sectorDeg — полная ширина сектора по курсу машины.
// Направление проверяется, когда вызывающий код его передал.
function hardKillLimitReason(aps, threat) {
  const topAttack = Boolean(threat.topAttack) || threat.aspect === "top";
  const aspect = topAttack ? "top" : threat.aspect;
  if (topAttack && aps.interceptTopAttack === false) return "атака сверху";
  if (Array.isArray(aps.sectors) && aspect != null && !aps.sectors.includes(aspect)) return "вне сектора";
  if (typeof aps.sectorDeg === "number" && Number.isFinite(aps.sectorDeg)
      && typeof threat.relativeAzimuthDeg === "number" && Number.isFinite(threat.relativeAzimuthDeg)) {
    const rel = Math.abs(((threat.relativeAzimuthDeg % 360) + 540) % 360 - 180);
    if (aps.sectorDeg < 360 && rel > Math.max(0, aps.sectorDeg) / 2) return "вне сектора";
  }
  if (typeof aps.maxSpeedMps === "number" && Number.isFinite(aps.maxSpeedMps)
      && num(threat.speedMps, 0) > aps.maxSpeedMps) return "скорость цели выше предела";
  return null;
}

/**
 * evaluateAtgmDefense(vehicleOrState, threat, opts)
 * threat: { type: "atgm" | "rpg", guidance, name, topAttack, speedMps, aspect, relativeAzimuthDeg }
 * Порядок: soft-kill (дым → КОЭП, только управляемые боеприпасы), затем hard-kill (КАЗ).
 * Маскировка до пуска учитывается при расчёте видимости и вероятности попадания, а не здесь.
 */
export function evaluateAtgmDefense(vehicleOrState, threat = {}, opts = {}) {
  const wrapped = vehicleOrState && typeof vehicleOrState === "object" && !vehicleOrState.components && vehicleOrState.damageState;
  const s = toDamageState(vehicleOrState);
  const rng = resolveRng(opts.rng ?? opts.seed ?? threat.rng ?? threat.seed, "atgm-defense|" + (s.id ?? s.name));
  const logEntries = [];
  const guidance = threat.guidance == null ? "unguided" : String(threat.guidance).trim().toLowerCase();
  const guidedInFlight = isGuidedInFlight(threat);
  const threatName = threat.name ?? (threat.type === "rpg" ? "граната РПГ" : "ПТУР");
  const def = s.defense;

  let defeated = false;
  let outcome = "hit";
  let softKillTriggered = false;
  let hardKillTriggered = false;
  let smokeUsed = false;
  let koepUsed = false;
  let apsAmmoUsed = false;

  logEntries.push(`«${s.name}»: атака — ${threatName}, наведение «${guidance}».`);

  // Soft-kill: дымовые гранатомёты — только против управляемых боеприпасов.
  if (guidedInFlight && !defeated && def.smokeLaunchers.charges > 0 && opts.useSmoke !== false) {
    softKillTriggered = true;
    smokeUsed = true;
    def.smokeLaunchers.charges -= 1;
    let pSmoke = guidance === "radar" ? 0.25 : guidance === "wire" ? 0.4 : 0.6;
    if (threat.topAttack) pSmoke *= 0.7;
    if (rollChance(rng, pSmoke)) {
      defeated = true;
      outcome = "obscured_smoke";
      logEntries.push(`Дымовые гранатомёты «${s.name}»: поставлена аэрозольная завеса, ${threatName} потеряла цель (осталось зарядов: ${def.smokeLaunchers.charges}).`);
    } else {
      logEntries.push(`Дымовые гранатомёты «${s.name}»: завеса поставлена, но ${threatName} продолжает наведение (осталось зарядов: ${def.smokeLaunchers.charges}).`);
    }
  }

  // Soft-kill: КОЭП — только против управляемых боеприпасов.
  if (guidedInFlight && !defeated && def.koep.installed && (def.koep.charges === null || def.koep.charges > 0) && opts.useKoep !== false) {
    softKillTriggered = true;
    koepUsed = true;
    if (def.koep.charges !== null) def.koep.charges -= 1;
    let pKoep;
    if (KOEP_EFFECTIVE_GUIDANCE.has(guidance)) pKoep = 0.65;
    else if (KOEP_WEAK_GUIDANCE.has(guidance)) pKoep = 0.08;
    else pKoep = 0.3;
    if (threat.topAttack) pKoep *= 0.6;
    if (rollChance(rng, pKoep)) {
      defeated = true;
      outcome = "decoyed_koep";
      logEntries.push(`${def.koep.name ?? "КОЭП"} «${s.name}»: сорвано наведение «${guidance}», ${threatName} уведена с курса.`);
    } else {
      logEntries.push(`${def.koep.name ?? "КОЭП"} «${s.name}»: противодействие против наведения «${guidance}» не дало результата.`);
    }
  }

  // Hard-kill: штатный КАЗ — против управляемых и неуправляемых боеприпасов.
  const apsLimit = !defeated && def.hardKillAps.installed && def.hardKillAps.ammo > 0
    ? hardKillLimitReason(def.hardKillAps, threat)
    : null;
  if (apsLimit) {
    logEntries.push(`КАЗ «${s.name}»: перехват невозможен (${apsLimit}), ${threatName} прошла.`);
  } else if (!defeated && def.hardKillAps.installed && def.hardKillAps.ammo > 0) {
    hardKillTriggered = true;
    apsAmmoUsed = true;
    def.hardKillAps.ammo -= 1;
    let pAps = threat.type === "rpg" ? 0.85 : 0.75;
    if (threat.topAttack) pAps *= 0.6;
    if (num(threat.speedMps, 0) > 900) pAps *= 0.5;
    if (rollChance(rng, pAps)) {
      defeated = true;
      outcome = "intercepted_hard_kill";
      logEntries.push(`КАЗ ${def.hardKillAps.name ?? ""} «${s.name}»: ${threatName} перехвачена на подлёте (осталось боезапаса КАЗ: ${def.hardKillAps.ammo}).`.replace("  ", " "));
    } else {
      logEntries.push(`КАЗ «${s.name}»: перехват не удался, ${threatName} прошла (осталось боезапаса КАЗ: ${def.hardKillAps.ammo}).`);
    }
  } else if (!defeated && def.hardKillAps.installed && def.hardKillAps.ammo <= 0) {
    logEntries.push(`КАЗ «${s.name}»: боезапас исчерпан, перехват невозможен.`);
  }

  if (!defeated) {
    outcome = "hit";
    logEntries.push(`«${s.name}»: защита не отвела ${threatName} — попадание.`);
  }

  const result = {
    defeated,
    outcome,
    softKillTriggered,
    hardKillTriggered,
    smokeUsed,
    koepUsed,
    apsAmmoUsed,
    remainingDefense: clone(def),
    state: s,
    logEntries,
  };
  if (wrapped) result.vehicle = { ...clone(vehicleOrState), damageState: s };
  return result;
}
