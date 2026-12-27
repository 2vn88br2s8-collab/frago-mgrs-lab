// src/mdmp_campaign.js — Тактическая подготовка и развёртывание MDMP + состояние кампании нативно на MGRS
// (пакет паритета 3). Переносит идеи wargamer-lab/engine/mdmp.js и campaign.js (бюджет подготовки, доверие
// штаба, перенос состояния между этапами) и объединяет с индивидуальной моделью бойцов MGRS
// (TCCC-ранения, эвакуация CASEVAC, личный БК) и рейтингом батальона из src/victory.js.
// Все эффекты подготовки и пополнения заданы явно в таблицах — скрытых бонусов нет.
// Чистый детерминированный ES-модуль без DOM, состояние JSON-сериализуемо.

import {
  createAoCircle, isInsideAo, isPointInZone, distanceToZoneM, toMetricPoint, unitPosition,
  evaluateBattalionRating, buildDoctrineBattleConfig,
} from "./victory.js";
import { listUnitSoldiers } from "./tccc_turn_bridge.js";
import { classifySoldier, soldierWorstWound, isSoldierKia, isSoldierEvacuated } from "./aar_causality.js";

export const MDMP_CAMPAIGN_SCHEMA = "frago-mgrs-mdmp-campaign-v1";
export const MDMP_CAMPAIGN_VERSION = "1.0.0";

export const CAMPAIGN_MODES = Object.freeze({
  historical: { id: "historical", labelRu: "Исторический" },
  doctrinal: { id: "doctrinal", labelRu: "Доктринальный" },
});

export const MDMP_POSTURES = Object.freeze({
  defend: "Оборона",
  attack: "Наступление",
  ambush: "Засада",
  recon: "Разведка",
  counterattack: "Контратака",
});

/**
 * Виды работ подготовки. costMin — стоимость одной единицы работы в минутах общего бюджета.
 * Эффект описан явно (effectRu) и записывается в план как конкретные ресурсы/готовность.
 */
export const MDMP_PREP_ACTIVITIES = Object.freeze({
  recon: { id: "recon", labelRu: "Разведка местности и противника", costMin: 15, maxUnits: 4, effectRu: "+1 уровень разведанности (макс. 3) за каждые 15 мин" },
  fortification: { id: "fortification", labelRu: "Отрывка окопов и укрытий", costMin: 20, maxUnits: 6, effectRu: "+1 ступень инженерного оборудования позиций (макс. 3) за каждые 20 мин" },
  minefield: { id: "minefield", labelRu: "Установка минных заграждений", costMin: 30, maxUnits: 4, effectRu: "+1 участок минного заграждения за каждые 30 мин" },
  comms_relay: { id: "comms_relay", labelRu: "Развёртывание ретрансляторов связи", costMin: 15, maxUnits: 3, effectRu: "+1 ретранслятор связи за каждые 15 мин" },
  rehearsal: { id: "rehearsal", labelRu: "Рекогносцировка и розыгрыш замысла (COA)", costMin: 20, maxUnits: 3, effectRu: "+1 этап слаженности (макс. 3) за каждые 20 мин" },
  ammo_distribution: { id: "ammo_distribution", labelRu: "Распределение боекомплекта", costMin: 10, maxUnits: 5, effectRu: "+10% выкладки БК на позиции (макс. +30%) за каждые 10 мин" },
  casevac_post: { id: "casevac_post", labelRu: "Организация пункта сбора раненых", costMin: 20, maxUnits: 2, effectRu: "+1 пункт сбора раненых за каждые 20 мин" },
});

export const DEFAULT_PREP_BUDGET_MIN = 120;

const SIDE_RU = Object.freeze({ zsu: "ЗСУ", rf: "ВС РФ" });

function clone(o) { return o === undefined ? undefined : JSON.parse(JSON.stringify(o)); }
function isNum(n) { return typeof n === "number" && Number.isFinite(n); }
function isInt(n) { return typeof n === "number" && Number.isInteger(n); }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function r1(v) { return Math.round(v * 10) / 10; }
function sideRu(s) { return SIDE_RU[s] || s || "сторона"; }
function unitsOf(x) { return Array.isArray(x) ? x : Array.isArray(x?.units) ? x.units : []; }

export function normalizeCampaignMode(mode) {
  const m = String(mode ?? "historical").toLowerCase();
  if (m === "doctrinal" || m === "doctrine" || m === "доктринальный") return "doctrinal";
  return "historical";
}

// ---------------------------------------------------------------------------
// MDMP
// ---------------------------------------------------------------------------

/**
 * createMdmpPlan(opts) — план подготовки и развёртывания.
 * opts: { side, posture, prepBudgetMin, ao, deploymentZone | deploymentZones, doctrineConfig, units }
 */
export function createMdmpPlan(opts = {}) {
  const side = opts.side === "rf" ? "rf" : "zsu";
  const cfg = opts.doctrineConfig ?? null;
  let budget = isNum(opts.prepBudgetMin) ? opts.prepBudgetMin : null;
  if (budget === null && cfg?.prepTimeBudgetMin && isNum(cfg.prepTimeBudgetMin[side])) budget = cfg.prepTimeBudgetMin[side];
  if (budget === null) budget = DEFAULT_PREP_BUDGET_MIN;
  const ao = opts.ao ? (opts.ao.centerPoint ? clone(opts.ao) : createAoCircle(opts.ao.center ?? opts.ao, opts.ao.radiusM)) : (cfg?.ao ? clone(cfg.ao) : createAoCircle());
  const dz = opts.deploymentZones ?? (opts.deploymentZone ? { [side]: opts.deploymentZone } : (cfg?.deploymentZones ? clone(cfg.deploymentZones) : {}));
  const posture = MDMP_POSTURES[opts.posture] ? opts.posture : "defend";
  const plan = {
    schema: MDMP_CAMPAIGN_SCHEMA,
    version: MDMP_CAMPAIGN_VERSION,
    side,
    posture,
    postureLabelRu: MDMP_POSTURES[posture],
    prepBudgetMin: Math.max(0, budget),
    allocations: {},
    prepSpentMin: 0,
    prepRemainingMin: Math.max(0, budget),
    effects: emptyEffects(),
    ao,
    deploymentZones: clone(dz),
    placements: [],
    ammoAllocation: {},
    engineeringAllocation: {},
    commsAllocation: {},
    hiddenBonuses: false,
    logEntries: [],
  };
  plan.logEntries.push({ category: "MDMP", side, text: "MDMP: начата подготовка " + sideRu(side) + ", профиль «" + plan.postureLabelRu + "», бюджет времени " + plan.prepBudgetMin + " мин." });
  return plan;
}

function emptyEffects() {
  return {
    reconLevel: 0,
    fortificationLevel: 0,
    minefieldSections: 0,
    commsRelays: 0,
    rehearsalLevel: 0,
    ammoForwardPct: 0,
    casevacPosts: 0,
  };
}

function recomputeEffects(plan) {
  const a = plan.allocations || {};
  const n = (k) => (isNum(a[k]) ? a[k] : 0);
  plan.effects = {
    reconLevel: Math.min(3, n("recon")),
    fortificationLevel: Math.min(3, n("fortification")),
    minefieldSections: n("minefield"),
    commsRelays: n("comms_relay"),
    rehearsalLevel: Math.min(3, n("rehearsal")),
    ammoForwardPct: Math.min(30, n("ammo_distribution") * 10),
    casevacPosts: n("casevac_post"),
  };
  let spent = 0;
  for (const [k, v] of Object.entries(a)) if (MDMP_PREP_ACTIVITIES[k] && isNum(v)) spent += MDMP_PREP_ACTIVITIES[k].costMin * v;
  plan.prepSpentMin = spent;
  plan.prepRemainingMin = plan.prepBudgetMin - spent;
}

/**
 * allocateMdmpPrep(plan, allocation) — распределить бюджет подготовки.
 * allocation: { activity: units } либо [{ activity, units }]. Превышение бюджета или лимита отклоняется целиком.
 */
export function allocateMdmpPrep(plan, allocation = {}) {
  if (!plan || typeof plan !== "object") throw new TypeError("План MDMP не задан.");
  const items = Array.isArray(allocation) ? allocation : Object.entries(allocation).map(([activity, units]) => ({ activity, units }));
  const logEntries = [];
  const errors = [];
  const next = { ...(plan.allocations || {}) };
  for (const it of items) {
    const act = MDMP_PREP_ACTIVITIES[it.activity];
    if (!act) { errors.push("Неизвестный вид работ подготовки: " + String(it.activity) + "."); continue; }
    const units = it.units === undefined ? 1 : Number(it.units);
    if (!Number.isInteger(units)) { errors.push(act.labelRu + ": количество должно быть целым числом."); continue; }
    const total = (next[it.activity] || 0) + units;
    if (total < 0) { errors.push(act.labelRu + ": нельзя снять больше, чем выделено."); continue; }
    if (total > act.maxUnits) { errors.push(act.labelRu + ": не более " + act.maxUnits + " ед. работ."); continue; }
    next[it.activity] = total;
  }
  let spent = 0;
  for (const [k, v] of Object.entries(next)) if (MDMP_PREP_ACTIVITIES[k]) spent += MDMP_PREP_ACTIVITIES[k].costMin * v;
  if (!errors.length && spent > plan.prepBudgetMin) {
    errors.push("Превышен бюджет подготовки: требуется " + spent + " мин при бюджете " + plan.prepBudgetMin + " мин.");
  }
  if (errors.length) {
    const reason = "Распределение подготовки отклонено: " + errors.join(" ");
    logEntries.push({ category: "MDMP", side: plan.side, text: reason });
    plan.logEntries.push(...logEntries);
    return { ok: false, reason, errors, plan, logEntries };
  }
  plan.allocations = next;
  recomputeEffects(plan);
  for (const it of items) {
    const act = MDMP_PREP_ACTIVITIES[it.activity];
    logEntries.push({ category: "MDMP", side: plan.side, text: "Подготовка: " + act.labelRu + " — " + (it.units ?? 1) + " ед. × " + act.costMin + " мин. Эффект: " + act.effectRu + "." });
  }
  logEntries.push({ category: "MDMP", side: plan.side, text: "Израсходовано " + plan.prepSpentMin + " из " + plan.prepBudgetMin + " мин, остаток " + plan.prepRemainingMin + " мин." });
  plan.logEntries.push(...clone(logEntries));
  return { ok: true, spentMin: plan.prepSpentMin, remainingMin: plan.prepRemainingMin, effects: clone(plan.effects), logEntries };
}

export function setMdmpPosture(plan, posture) {
  if (!MDMP_POSTURES[posture]) return { ok: false, reason: "Неизвестный профиль действий: " + String(posture) + ".", logEntries: [] };
  plan.posture = posture;
  plan.postureLabelRu = MDMP_POSTURES[posture];
  const e = { category: "MDMP", side: plan.side, text: "Выбран профиль действий: «" + plan.postureLabelRu + "»." };
  plan.logEntries.push(e);
  return { ok: true, logEntries: [clone(e)] };
}

/** Распределение ресурсов: ammoAllocation / engineeringAllocation / commsAllocation — явные значения по подразделениям. */
export function setMdmpAllocation(plan, kind, allocation = {}) {
  const key = { ammo: "ammoAllocation", engineering: "engineeringAllocation", comms: "commsAllocation" }[kind];
  if (!key) return { ok: false, reason: "Неизвестный вид распределения: " + String(kind) + ".", logEntries: [] };
  plan[key] = clone(allocation);
  const e = { category: "MDMP", side: plan.side, text: "Распределение (" + { ammo: "БК", engineering: "инженерные средства", comms: "средства связи" }[kind] + ") задано для подразделений: " + Object.keys(allocation).join(", ") + "." };
  plan.logEntries.push(e);
  return { ok: true, logEntries: [clone(e)] };
}

export function placeMdmpUnit(plan, unitId, position, side = null) {
  if (!Array.isArray(plan.placements)) plan.placements = [];
  plan.placements = plan.placements.filter((p) => p.unitId !== unitId);
  const rec = { unitId, side: side ?? plan.side, position: clone(position) };
  plan.placements.push(rec);
  return { ok: true, placement: clone(rec) };
}

function zoneForSide(plan, side) {
  const dz = plan.deploymentZones;
  if (!dz) return null;
  if (Array.isArray(dz)) return dz.find((z) => z && z.side === side) ?? null;
  if (dz[side]) return dz[side];
  if (dz.center !== undefined || dz.polygon || dz.vertices || dz.radiusM !== undefined) return dz;
  return null;
}

function posOfUnit(u) {
  try {
    const p = unitPosition(u);
    if (p !== undefined && p !== null) return p;
  } catch { /* ниже */ }
  return u?.position ?? u?.mgrs ?? null;
}

/**
 * validateMdmpDeployment(plan, units, opts) — проверка расстановки: каждое подразделение стороны внутри
 * своего района развёртывания и внутри круга AO.
 * units — массив подразделений или { placements }.
 */
export function validateMdmpDeployment(plan, units = null, opts = {}) {
  const errors = [];
  const warnings = [];
  const checks = [];
  let list;
  if (Array.isArray(units) && units.length) list = units;
  else if (units && Array.isArray(units.placements)) list = units.placements;
  else list = plan.placements || [];
  const onlySide = opts.side ?? null;
  if (!list.length) warnings.push("Расстановка подразделений не задана.");
  for (const u of list) {
    if (!u) continue;
    const side = u.side ?? plan.side;
    if (onlySide && side !== onlySide) continue;
    const id = u.unitId ?? u.id ?? "подразделение";
    const pos = u.position !== undefined && u.unitId !== undefined ? u.position : posOfUnit(u);
    const rec = { unitId: id, side, insideDeploymentZone: false, insideAo: false, distanceToZoneM: null };
    let valid = true;
    try { toMetricPoint(pos); } catch { valid = false; }
    if (!valid) {
      errors.push(id + ": не задана или некорректна позиция MGRS.");
      checks.push(rec);
      continue;
    }
    rec.insideAo = isInsideAo(pos, plan.ao);
    if (!rec.insideAo) errors.push(id + " (" + sideRu(side) + "): позиция вне круга AO радиусом " + (plan.ao?.radiusM ?? 5000) + " м.");
    const zone = zoneForSide(plan, side);
    if (!zone) {
      warnings.push(id + ": район развёртывания для стороны " + sideRu(side) + " не задан — проверена только принадлежность AO.");
      rec.insideDeploymentZone = null;
    } else {
      try {
        rec.insideDeploymentZone = isPointInZone(pos, zone);
        rec.distanceToZoneM = r1(distanceToZoneM(pos, zone));
      } catch {
        rec.insideDeploymentZone = false;
        errors.push(id + ": район развёртывания задан некорректно.");
      }
      if (rec.insideDeploymentZone === false && !errors.some((e) => e.startsWith(id + ": район развёртывания задан"))) {
        errors.push(id + " (" + sideRu(side) + "): позиция вне района развёртывания своей стороны (" + rec.distanceToZoneM + " м до границы).");
      }
    }
    checks.push(rec);
  }
  if (plan.prepSpentMin > plan.prepBudgetMin) errors.push("Израсходовано больше бюджета подготовки.");
  const ok = errors.length === 0;
  const summaryRu = ok
    ? "Развёртывание проверено: подразделений " + checks.length + ", все в своих районах развёртывания и в пределах AO."
    : "Развёртывание не принято: " + errors.join(" ");
  return { ok, errors, warnings, checks, summaryRu, logEntries: [{ category: "MDMP", text: summaryRu }] };
}

/**
 * applyMdmpPlanToBattle(plan, battleState, opts) — перенести явные результаты подготовки в состояние боя.
 * Никаких скрытых модификаторов: записываются только ресурсы и готовность из plan.effects.
 */
export function applyMdmpPlanToBattle(plan, battleState = {}, opts = {}) {
  const st = battleState || {};
  const side = plan.side;
  const validation = opts.validate === false ? { ok: true, errors: [] } : validateMdmpDeployment(plan, opts.units ?? null, { side });
  const logEntries = [];
  if (!validation.ok && opts.force !== true) {
    logEntries.push({ category: "MDMP", side, text: "План MDMP не применён: " + validation.errors.join(" ") });
    return { ok: false, state: st, validation, logEntries };
  }
  if (!st.mdmp || typeof st.mdmp !== "object") st.mdmp = {};
  st.mdmp[side] = {
    posture: plan.posture,
    postureLabelRu: plan.postureLabelRu,
    prepBudgetMin: plan.prepBudgetMin,
    prepSpentMin: plan.prepSpentMin,
    allocations: clone(plan.allocations),
    effects: clone(plan.effects),
    ammoAllocation: clone(plan.ammoAllocation),
    engineeringAllocation: clone(plan.engineeringAllocation),
    commsAllocation: clone(plan.commsAllocation),
    hiddenBonuses: false,
  };
  if (!st.doctrineMeta || typeof st.doctrineMeta !== "object") st.doctrineMeta = {};
  st.doctrineMeta[side] = { ...(st.doctrineMeta[side] || {}), casevacPosts: Array.from({ length: plan.effects.casevacPosts }, (_, i) => ({ id: "casevac_post_" + (i + 1) })) };
  for (const p of plan.placements || []) {
    if ((p.side ?? side) !== side) continue;
    const u = unitsOf(st).find((x) => x && x.id === p.unitId);
    if (u) u.position = clone(p.position);
  }
  const ef = plan.effects;
  const text = "План MDMP применён (" + sideRu(side) + ", «" + plan.postureLabelRu + "»): разведка " + ef.reconLevel + ", оборудование позиций " + ef.fortificationLevel +
    ", минных участков " + ef.minefieldSections + ", ретрансляторов " + ef.commsRelays + ", слаженность " + ef.rehearsalLevel + ", выкладка БК +" + ef.ammoForwardPct +
    "%, пунктов сбора раненых " + ef.casevacPosts + ". Скрытых бонусов нет.";
  logEntries.push({ category: "MDMP", side, text });
  return { ok: true, state: st, validation, applied: clone(st.mdmp[side]), logEntries };
}

// ---------------------------------------------------------------------------
// Кампания
// ---------------------------------------------------------------------------

function med(s) {
  if (s?.statuses && typeof s.statuses === "object") return s.statuses;
  if (s?.medical && typeof s.medical === "object") return s.medical;
  return null;
}

function setWoundLevel(s, level) {
  const m = med(s);
  if (m) {
    m.woundLevel = level;
    if (Array.isArray(m.wounds)) {
      if (level === "none") m.wounds = [];
      else for (const w of m.wounds) w.severity = level;
    }
    if (level === "none" && typeof m.casualtyStatus === "string" && m.casualtyStatus.startsWith("wounded")) m.casualtyStatus = "healthy";
  }
  if (s.woundLevel !== undefined) s.woundLevel = level;
}

function clearEvacuation(s) {
  s.evacuated = false;
  if (s.tccc && typeof s.tccc === "object") {
    if (s.tccc.casualty) { s.tccc.casualty.evacuated = false; }
    s.tccc.casevac = null;
  }
  const m = med(s);
  if (m && m.casualtyStatus === "evacuated") m.casualtyStatus = "healthy";
  if (s.alive === false && !isSoldierKia(s)) s.alive = true;
}

/** Правила восстановления между этапами (явные, одинаково применяются по режиму). */
export const BETWEEN_STAGE_MEDICAL_RULES_RU = Object.freeze([
  "Безвозвратные потери (KIA) не возвращаются в строй.",
  "Эвакуированные CASEVAC с лёгким ранением возвращаются в строй здоровыми.",
  "Эвакуированные CASEVAC со средним ранением возвращаются с лёгким ранением.",
  "Эвакуированные CASEVAC с тяжёлым ранением остаются на лечении и в следующий этап не возвращаются.",
  "Неэвакуированные легкораненые выздоравливают; средние ранения переходят в лёгкие; тяжёлые остаются тяжёлыми.",
  "Усталость снижается на 30 пунктов, мораль восстанавливается на 15 пунктов (в пределах 0..100).",
]);

function recoverSoldier(s, stats) {
  const kia = isSoldierKia(s);
  if (kia) { stats.kia += 1; return null; }
  const wound = soldierWorstWound(s);
  const evac = isSoldierEvacuated(s);
  if (evac) {
    stats.evacuated += 1;
    if (wound === "severe") { stats.hospitalized += 1; return null; }
    clearEvacuation(s);
    if (wound === "moderate") { setWoundLevel(s, "light"); stats.returnedWounded += 1; }
    else { setWoundLevel(s, "none"); stats.returnedHealthy += 1; }
  } else if (wound === "light") { setWoundLevel(s, "none"); stats.recovered += 1; }
  else if (wound === "moderate") { setWoundLevel(s, "light"); stats.improved += 1; }
  else if (wound === "severe") { stats.severeRemaining += 1; }
  const m = med(s);
  if (m) {
    if (isNum(m.fatigue)) m.fatigue = clamp(m.fatigue - 30, 0, 100);
    if (isNum(m.morale)) m.morale = clamp(m.morale + 15, 0, 100);
  }
  if (isNum(s.fatigue)) s.fatigue = clamp(s.fatigue - 30, 0, 100);
  if (isNum(s.morale)) s.morale = clamp(s.morale + 15, 0, 100);
  stats.available += 1;
  return s;
}

function emptyMedStats() {
  return { kia: 0, evacuated: 0, hospitalized: 0, returnedWounded: 0, returnedHealthy: 0, recovered: 0, improved: 0, severeRemaining: 0, available: 0 };
}

function ammoOf(obj) {
  const c = obj?.ammo ?? obj?.personalAmmo ?? obj?.equipment?.ammo;
  if (isNum(c)) return { holder: obj, key: "ammo", numeric: true, value: { rounds: c } };
  if (c && typeof c === "object") return { holder: c, numeric: false, value: c };
  return null;
}

function forEachAmmoHolder(u, fn) {
  const soldiers = listUnitSoldiers(u);
  let any = false;
  for (const s of soldiers) { const a = ammoOf(s); if (a) { any = true; fn(s, a); } }
  const ua = ammoOf(u);
  if (ua) { any = true; fn(u, ua); }
  return any;
}

function ammoCapacity(holder, key, current) {
  const cap = holder.ammoCapacity ?? holder.ammoMax ?? holder.personalAmmoCapacity;
  if (isNum(cap)) return cap;
  if (cap && typeof cap === "object" && isNum(cap[key])) return cap[key];
  const st = holder.ammoStart ?? holder.startingAmmo;
  if (isNum(st) && key === "rounds") return st;
  if (st && typeof st === "object" && isNum(st[key])) return st[key];
  return current;
}

/**
 * Доля восполнения БК по рейтингу батальона и доверию штаба (прозрачная таблица).
 * Исторический режим: пополнение ограничено исторически доступными запасами (не выше 70%).
 */
export function computeResupplyFraction(rating, trust, mode = "historical") {
  const r = isNum(rating) ? rating : 50;
  const base = r >= 85 ? 1.0 : r >= 70 ? 0.85 : r >= 50 ? 0.65 : r >= 35 ? 0.45 : 0.3;
  const t = isNum(trust) ? trust : 50;
  const trustMult = t < 30 ? 0.7 : t < 55 ? 1.0 : t < 80 ? 1.15 : 1.3;
  let f = clamp(base * trustMult, 0, 1);
  if (normalizeCampaignMode(mode) === "historical") f = Math.min(f, 0.7);
  return Math.round(f * 1000) / 1000;
}

export function computeTrustTier(trust) {
  const t = clamp(Math.round(Number(trust) || 0), 0, 100);
  if (t < 30) return { tier: 1, id: "low", labelRu: "Низкое доверие", resupplyMultiplier: 0.7 };
  if (t < 55) return { tier: 2, id: "base", labelRu: "Базовое доверие", resupplyMultiplier: 1.0 };
  if (t < 80) return { tier: 3, id: "high", labelRu: "Высокое доверие", resupplyMultiplier: 1.15 };
  return { tier: 4, id: "full", labelRu: "Полное доверие", resupplyMultiplier: 1.3 };
}

/**
 * createCampaignState(opts) — состояние кампании.
 * opts: { mode: "historical"|"doctrinal", playerSide, units, trust, stages, titleRu }
 */
export function createCampaignState(opts = {}) {
  const mode = normalizeCampaignMode(opts.mode);
  const playerSide = opts.playerSide === "rf" ? "rf" : "zsu";
  const trust = clamp(isNum(opts.trust) ? opts.trust : 50, 0, 100);
  const state = {
    schema: MDMP_CAMPAIGN_SCHEMA,
    version: MDMP_CAMPAIGN_VERSION,
    mode,
    modeLabelRu: CAMPAIGN_MODES[mode].labelRu,
    titleRu: opts.titleRu ?? "Кампания",
    playerSide,
    stageIndex: 0,
    stagesPlanned: Array.isArray(opts.stages) ? clone(opts.stages) : [],
    trust,
    trustTier: computeTrustTier(trust),
    units: clone(unitsOf(opts.units ?? [])),
    hospitalized: [],
    fallen: [],
    battalionRating: { cumulative: null, last: null, history: [] },
    victoryPoints: { zsu: 0, rf: 0 },
    stageHistory: [],
    hiddenBonuses: false,
    logEntries: [],
  };
  state.logEntries.push({ category: "кампания", text: "Кампания «" + state.titleRu + "»: режим «" + state.modeLabelRu + "», сторона игрока " + sideRu(playerSide) + ", доверие штаба " + trust + " (" + state.trustTier.labelRu + ")." });
  return state;
}

/**
 * completeCampaignStage(campaign, stageResult) — зафиксировать итог этапа и выполнить перенос.
 * stageResult: { stageId, nameRu, state | units, doctrineConfig, initialUnits, battalionRating, victoryPoints, result }
 */
export function completeCampaignStage(campaign, stageResult = {}) {
  if (!campaign || typeof campaign !== "object") throw new TypeError("Состояние кампании не задано.");
  const logEntries = [];
  const side = campaign.playerSide;
  const battleState = stageResult.state ?? (Array.isArray(stageResult.units) ? { units: stageResult.units } : { units: [] });
  const endUnits = clone(unitsOf(stageResult.units ?? battleState));
  const initialUnits = unitsOf(stageResult.initialUnits ?? battleState.initialUnits ?? []);

  let rating = stageResult.battalionRating ?? null;
  if (!rating) {
    try {
      const cfg = stageResult.doctrineConfig ?? battleState.doctrineConfig ?? buildDoctrineBattleConfig({});
      rating = evaluateBattalionRating(battleState, side, cfg, initialUnits);
    } catch { rating = null; }
  }
  const score = isNum(rating?.score) ? rating.score : (isNum(rating) ? rating : 50);
  const trustDelta = isNum(rating?.trustDelta) ? rating.trustDelta : (score >= 80 ? 12 : score >= 65 ? 5 : score >= 45 ? -4 : -12);
  campaign.trust = clamp(campaign.trust + trustDelta, 0, 100);
  campaign.trustTier = computeTrustTier(campaign.trust);

  const vp = stageResult.victoryPoints ?? battleState.victoryPoints ?? null;
  if (vp && typeof vp === "object") {
    campaign.victoryPoints.zsu += isNum(vp.zsu) ? vp.zsu : 0;
    campaign.victoryPoints.rf += isNum(vp.rf) ? vp.rf : 0;
  }

  campaign.stageIndex += 1;
  const stats = emptyMedStats();
  const nextUnits = [];
  for (const u of endUnits) {
    if (!u) continue;
    const soldiers = listUnitSoldiers(u);
    if (u.side !== side || !soldiers.length) { nextUnits.push(u); continue; }
    const kept = [];
    for (const s of soldiers) {
      const before = kept.length;
      const r = recoverSoldier(clone(s), stats);
      if (r) kept.push(r);
      else if (isSoldierKia(s)) campaign.fallen.push({ stage: campaign.stageIndex, unitId: u.id, soldierId: s.id });
      else campaign.hospitalized.push({ stage: campaign.stageIndex, unitId: u.id, soldier: clone(s) });
      void before;
    }
    const key = ["soldiers", "roster", "personnel"].find((k) => Array.isArray(u[k]));
    if (key) u[key] = kept;
    if (isNum(u.fatigue)) u.fatigue = clamp(u.fatigue - 30, 0, 100);
    if (isNum(u.morale)) u.morale = clamp(u.morale + 15, 0, 100);
    nextUnits.push(u);
  }

  // Пополнение БК
  const fraction = computeResupplyFraction(score, campaign.trust, campaign.mode);
  const resupply = { fraction, sides: {} };
  for (const u of nextUnits) {
    const own = u.side === side;
    // Исторический режим: противник получает фиксированное историческое пополнение 50%; доктринальный — по тем же правилам.
    const f = own ? fraction : (campaign.mode === "historical" ? 0.5 : fraction);
    forEachAmmoHolder(u, (holder, a) => {
      const keys = a.numeric ? ["rounds"] : Object.keys(a.value).filter((k) => isNum(a.value[k]));
      for (const k of keys) {
        const cur = a.numeric ? holder.ammo : a.value[k];
        const cap = ammoCapacity(holder, k, cur);
        const add = Math.max(0, Math.round((cap - cur) * f));
        if (a.numeric) holder.ammo = cur + add; else a.value[k] = cur + add;
        const sd = u.side ?? "unknown";
        if (!resupply.sides[sd]) resupply.sides[sd] = { added: 0, fraction: f };
        resupply.sides[sd].added += add;
      }
    });
  }

  campaign.units = nextUnits;
  const hist = campaign.battalionRating.history;
  hist.push({ stage: campaign.stageIndex, score, grade: rating?.grade ?? null, trustDelta });
  campaign.battalionRating.last = score;
  campaign.battalionRating.cumulative = Math.round(hist.reduce((s, h) => s + h.score, 0) / hist.length);

  const stageRec = {
    stage: campaign.stageIndex,
    stageId: stageResult.stageId ?? null,
    nameRu: stageResult.nameRu ?? ("Этап " + campaign.stageIndex),
    result: stageResult.result ?? null,
    battalionRating: score,
    trustDelta,
    trustAfter: campaign.trust,
    victoryPoints: vp ? clone(vp) : null,
    medical: clone(stats),
    resupply: clone(resupply),
  };
  campaign.stageHistory.push(stageRec);

  logEntries.push({ category: "кампания", text: "Этап " + campaign.stageIndex + " «" + stageRec.nameRu + "» завершён: рейтинг батальона " + score + "/100, доверие штаба " + (trustDelta >= 0 ? "+" : "") + trustDelta + " → " + campaign.trust + "." });
  logEntries.push({ category: "кампания", text: "Перенос личного состава: в строю к следующему этапу " + stats.available + ", безвозвратные потери " + stats.kia + ", эвакуированных " + stats.evacuated + " (вернулись здоровыми " + stats.returnedHealthy + ", вернулись с лёгким ранением " + stats.returnedWounded + ", остались на лечении " + stats.hospitalized + ")." });
  logEntries.push({ category: "кампания", text: "Пополнение БК (режим «" + campaign.modeLabelRu + "»): восполнено " + Math.round(fraction * 100) + "% недостающего боекомплекта по рейтингу " + score + " и доверию " + campaign.trust + "." });
  campaign.logEntries.push(...clone(logEntries));
  return { ok: true, stage: clone(stageRec), campaign, logEntries };
}

/** prepareNextStageUnits(campaign, opts) — подразделения для следующего этапа (после переноса). */
export function prepareNextStageUnits(campaign, opts = {}) {
  const side = opts.side ?? null;
  const units = clone(campaign?.units ?? []).filter((u) => !side || u.side === side);
  const logEntries = [{ category: "кампания", text: "Подготовлены подразделения к этапу " + ((campaign?.stageIndex ?? 0) + 1) + ": " + units.length + " (режим «" + (campaign?.modeLabelRu ?? "") + "»)." }];
  return { units, stageIndex: (campaign?.stageIndex ?? 0) + 1, hospitalized: clone(campaign?.hospitalized ?? []), logEntries };
}

export function getCampaignSummary(campaign) {
  const c = campaign || {};
  const lines = [];
  lines.push("Кампания «" + (c.titleRu ?? "") + "», режим «" + (c.modeLabelRu ?? "") + "»: завершено этапов " + (c.stageIndex ?? 0) + ".");
  lines.push("Накопленный рейтинг батальона: " + (c.battalionRating?.cumulative ?? "—") + "/100; доверие штаба " + (c.trust ?? "—") + " (" + (c.trustTier?.labelRu ?? "") + ").");
  lines.push("Очки победы (ОП) за кампанию: ЗСУ " + (c.victoryPoints?.zsu ?? 0) + ", ВС РФ " + (c.victoryPoints?.rf ?? 0) + " (учитываются отдельно от рейтинга батальона).");
  let personnel = 0;
  for (const u of c.units || []) if (u.side === c.playerSide) personnel += listUnitSoldiers(u).length;
  lines.push("Личный состав стороны игрока в строю: " + personnel + "; на лечении " + (c.hospitalized?.length ?? 0) + "; безвозвратные потери " + (c.fallen?.length ?? 0) + ".");
  for (const s of c.stageHistory || []) lines.push("Этап " + s.stage + " «" + s.nameRu + "»: рейтинг " + s.battalionRating + ", доверие " + (s.trustDelta >= 0 ? "+" : "") + s.trustDelta + ".");
  return {
    mode: c.mode, modeLabelRu: c.modeLabelRu, stagesCompleted: c.stageIndex ?? 0,
    cumulativeBattalionRating: c.battalionRating?.cumulative ?? null,
    trust: c.trust, victoryPoints: clone(c.victoryPoints ?? { zsu: 0, rf: 0 }),
    personnelAvailable: personnel, hospitalized: c.hospitalized?.length ?? 0, fallen: c.fallen?.length ?? 0,
    summaryLinesRu: lines, summaryRu: lines.join(" "),
    logEntries: lines.map((text) => ({ category: "кампания", text })),
  };
}

export function serializeCampaignState(campaign) { return JSON.stringify(campaign); }
export function deserializeCampaignState(json) {
  const obj = typeof json === "string" ? JSON.parse(json) : clone(json);
  if (!obj || typeof obj !== "object" || !Array.isArray(obj.units)) throw new Error("Некорректное состояние кампании.");
  return Object.assign(createCampaignState({ mode: obj.mode, playerSide: obj.playerSide }), obj);
}

export { classifySoldier };
export default createMdmpPlan;
