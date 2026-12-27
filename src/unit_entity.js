// Unit Entity (паритет 1): 5 агрегированных шкал подразделения с причинными цепочками на русском
// + профили поведения. Объединяет прозрачность причин из wargamer-lab/engine/unit_entity.js
// с нативной моделью MGRS: отдельные бойцы TCCC (soldier_model.js), личный БК, усталость,
// связь/РЭБ (comms_ew.js), мораль (morale.js), фортификация (engineering.js), режимы манёвра.
// Чистый детерминированный ES-модуль без DOM. Входные объекты не изменяются.

import { listSoldiers, isSoldierDead, isCommander, MORALE_STATE_RU } from "./morale.js";
import { canReceiveNewOrder, getReportDelayTurns } from "./comms_ew.js";
import { getFortificationCoverAt, FORTIFICATION_STAGE_INFO } from "./engineering.js";
import { distanceMeters } from "./mgrs.js";

export const UNIT_ENTITY_VERSION = "1.0.0";
export const UNIT_ENTITY_SCHEMA = "frago-mgrs-unit-entity-v1";

export const SCALE_IDS = Object.freeze(["readiness", "controllability", "resilience", "awareness", "signature"]);

export const SCALE_LABELS_RU = Object.freeze({
  readiness: "Готовность",
  controllability: "Управляемость",
  resilience: "Устойчивость",
  awareness: "Информированность",
  signature: "Заметность",
});

export const SCALE_BASELINES = Object.freeze({
  readiness: 100,
  controllability: 100,
  resilience: 50,
  awareness: 60,
  signature: 30,
});

/** Доля боеспособности бойца по уровню ранения TCCC. */
export const WOUND_EFFECTIVENESS = Object.freeze({ none: 1, light: 0.8, moderate: 0.45, severe: 0.1, kia: 0 });

const WOUND_RU = Object.freeze({ light: "лёгких", moderate: "средних", severe: "тяжёлых", kia: "погибших" });

const COMMS_RU = Object.freeze({ ok: "устойчива", degraded: "неустойчива", lost: "потеряна" });

const POSTURE_SIGNATURE = Object.freeze({
  standing: 10, kneeling: 2, crouching: 2, prone: -8, dug_in: -15,
});
const POSTURE_RU = Object.freeze({
  standing: "стоя", kneeling: "с колена", crouching: "пригнувшись", prone: "лёжа", dug_in: "в окопе",
});

const MANEUVER_SIGNATURE = Object.freeze({ fast: 18, assault: 22, contact: 4, withdraw: 6, stealth: -15, march: 12 });
const MANEUVER_RU = Object.freeze({
  fast: "быстро", assault: "штурм", contact: "к контакту", withdraw: "отход", stealth: "скрытно", march: "марш",
});

/** Профили поведения (согласованы с wargamer-lab/engine/sop_engine.js + recon/hold). */
export const BEHAVIOR_PROFILES = Object.freeze({
  standard: Object.freeze({
    id: "standard", nameRu: "Стандарт", maneuverMode: "contact", camouflage: false, fireIntensity: "normal",
    openFireRangeM: 600, holdFireUntilRange: false, suppressionWithdrawPct: 75, casualtiesWithdrawPct: 40,
    ammoLowPct: 25, observationSectorDeg: 120, commsLossMode: "continue_last_order",
  }),
  assault: Object.freeze({
    id: "assault", nameRu: "Штурм", maneuverMode: "assault", camouflage: false, fireIntensity: "suppressive",
    openFireRangeM: 800, holdFireUntilRange: false, suppressionWithdrawPct: 85, casualtiesWithdrawPct: 55,
    ammoLowPct: 20, observationSectorDeg: 90, commsLossMode: "continue_last_order",
  }),
  ambush: Object.freeze({
    id: "ambush", nameRu: "Засада", maneuverMode: "stealth", camouflage: true, fireIntensity: "suppressive",
    openFireRangeM: 300, holdFireUntilRange: true, suppressionWithdrawPct: 65, casualtiesWithdrawPct: 30,
    ammoLowPct: 30, observationSectorDeg: 60, commsLossMode: "act_by_sop",
  }),
  defend: Object.freeze({
    id: "defend", nameRu: "Оборона", maneuverMode: "contact", camouflage: true, fireIntensity: "normal",
    openFireRangeM: 500, holdFireUntilRange: false, suppressionWithdrawPct: 80, casualtiesWithdrawPct: 45,
    ammoLowPct: 30, observationSectorDeg: 150, commsLossMode: "transition_defense",
  }),
  recon: Object.freeze({
    id: "recon", nameRu: "Разведка", maneuverMode: "stealth", camouflage: true, fireIntensity: "low",
    openFireRangeM: 250, holdFireUntilRange: true, suppressionWithdrawPct: 50, casualtiesWithdrawPct: 20,
    ammoLowPct: 30, observationSectorDeg: 180, commsLossMode: "act_by_sop",
  }),
  hold: Object.freeze({
    id: "hold", nameRu: "Удержание", maneuverMode: "contact", camouflage: true, fireIntensity: "normal",
    openFireRangeM: 450, holdFireUntilRange: false, suppressionWithdrawPct: 85, casualtiesWithdrawPct: 60,
    ammoLowPct: 25, observationSectorDeg: 160, commsLossMode: "transition_defense",
  }),
  autonomous: Object.freeze({
    id: "autonomous", nameRu: "Автономно", maneuverMode: "stealth", camouflage: true, fireIntensity: "low",
    openFireRangeM: 400, holdFireUntilRange: false, suppressionWithdrawPct: 60, casualtiesWithdrawPct: 25,
    ammoLowPct: 35, observationSectorDeg: 180, commsLossMode: "act_by_sop",
  }),
});

export const BEHAVIOR_PROFILE_IDS = Object.freeze(Object.keys(BEHAVIOR_PROFILES));

const PROFILE_ALIASES = Object.freeze({
  defense: "defend", defence: "defend", оборона: "defend", штурм: "assault", attack: "assault",
  засада: "ambush", разведка: "recon", reconnaissance: "recon", удержание: "hold", стандарт: "standard",
});

// ------------------------------------------------------------------ утилиты

function num(v, d) { return typeof v === "number" && Number.isFinite(v) ? v : d; }
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function r1(v) { return Math.round(v * 10) / 10; }
function clone(o) { return o === undefined ? undefined : JSON.parse(JSON.stringify(o)); }
function pct(v) { return r1(v) + "%"; }

export function getBehaviorProfile(id = "standard") {
  const key = String(id ?? "standard").trim().toLowerCase();
  const resolved = BEHAVIOR_PROFILES[key] ? key : (PROFILE_ALIASES[key] || "standard");
  return clone(BEHAVIOR_PROFILES[resolved]);
}

export function listBehaviorProfiles() {
  return BEHAVIOR_PROFILE_IDS.map((id) => clone(BEHAVIOR_PROFILES[id]));
}

function soldiersOf(unit) {
  return listSoldiers(unit);
}

function woundLevelOf(s) {
  if (isSoldierDead(s)) return "kia";
  const st = s.statuses || s.medical || {};
  const lvl = st.woundLevel ?? s.woundLevel ?? "none";
  return ["light", "moderate", "severe"].includes(lvl) ? lvl : "none";
}

function soldierEffectiveness(s) {
  if (isSoldierDead(s)) return 0;
  const st = s.statuses || {};
  if (st.consciousness === "unconscious") return 0;
  // Уровень ранения TCCC — основной источник: combatEffectiveness в soldier_model.js
  // не различает лёгкое и среднее ранение, поэтому используется только как дополнение
  // для нераненых бойцов (истощение, шок).
  const lvl = woundLevelOf(s);
  let e = WOUND_EFFECTIVENESS[lvl];
  if (lvl === "none" && typeof st.combatEffectiveness === "number" && Number.isFinite(st.combatEffectiveness)) {
    e = Math.min(e, clamp(st.combatEffectiveness, 0, 1));
  }
  return e;
}

function avg(list, fallback) {
  if (!list.length) return fallback;
  return list.reduce((a, b) => a + b, 0) / list.length;
}

function unitName(unit) { return unit?.name ?? unit?.id ?? "подразделение"; }

function unitPos(u) {
  if (!u) return null;
  return u.position ?? u.pos ?? u.mgrs ?? null;
}

function distSafe(a, b) {
  try { return distanceMeters(a, b); } catch { return Infinity; }
}

/** Сводка по личному составу: живые, раненые по уровням, боеспособность. */
export function summarizePersonnel(unit) {
  const ss = soldiersOf(unit);
  const counts = { none: 0, light: 0, moderate: 0, severe: 0, kia: 0 };
  let effSum = 0;
  let alive = 0;
  let unconscious = 0;
  const commanders = [];
  for (const s of ss) {
    const lvl = woundLevelOf(s);
    counts[lvl] += 1;
    if (lvl !== "kia") alive += 1;
    if (lvl !== "kia" && s.statuses?.consciousness === "unconscious") unconscious += 1;
    effSum += soldierEffectiveness(s);
    if (isCommander(s)) commanders.push({ id: s.id ?? null, state: lvl === "kia" ? "kia" : (soldierEffectiveness(s) <= 0.1 ? "incapacitated" : "ok") });
  }
  const total = ss.length || Math.max(0, num(unit?.personnelStart, num(unit?.maxManpower, 0)));
  let ratio;
  if (ss.length) ratio = effSum / ss.length;
  else {
    const mp = num(unit?.manpower, total);
    ratio = total > 0 ? clamp(mp / total, 0, 1) : 1;
  }
  let commanderState = "none";
  if (unit?.commanderKia === true) commanderState = "kia";
  else if (commanders.length) {
    commanderState = commanders.some((c) => c.state === "ok") ? "ok"
      : commanders.some((c) => c.state === "incapacitated") ? "incapacitated" : "kia";
  }
  return {
    total, alive, unconscious, counts,
    wounded: counts.light + counts.moderate + counts.severe,
    effectiveness: r1(clamp(ratio, 0, 1) * 1000) / 1000,
    commanderState,
    commanders,
  };
}

/** Личный БК, % от штатного. */
export function personalAmmoPct(unit) {
  if (typeof unit?.ammoPct === "number") return clamp(unit.ammoPct, 0, 100);
  if (typeof unit?.ammo === "number" && typeof unit?.ammoMax === "number" && unit.ammoMax > 0) return clamp((unit.ammo / unit.ammoMax) * 100, 0, 100);
  const ss = soldiersOf(unit);
  const vals = [];
  for (const s of ss) {
    if (isSoldierDead(s)) continue;
    if (typeof s.ammoPct === "number") { vals.push(clamp(s.ammoPct, 0, 100)); continue; }
    const w = s.equipment?.primaryWeapon;
    const cur = num(s.ammo, num(w?.ammoRemaining, num(w?.roundsRemaining, NaN)));
    const max = num(s.ammoMax, num(w?.ammoCapacity, num(w?.ammoMax, NaN)));
    if (Number.isFinite(cur) && Number.isFinite(max) && max > 0) vals.push(clamp((cur / max) * 100, 0, 100));
    else if (Number.isFinite(cur) && cur >= 0 && cur <= 100 && !Number.isFinite(max) && typeof s.ammoPct !== "number" && s.ammoIsPct) vals.push(cur);
  }
  return vals.length ? avg(vals, 100) : 100;
}

export function unitFatigue(unit) {
  if (typeof unit?.fatigue === "number") return clamp(unit.fatigue, 0, 100);
  const vals = soldiersOf(unit).filter((s) => !isSoldierDead(s)).map((s) => num(s.statuses?.fatigue, NaN)).filter(Number.isFinite);
  return vals.length ? clamp(avg(vals, 0), 0, 100) : 0;
}

export function unitSuppression(unit) {
  const own = num(unit?.suppression, NaN);
  const vals = soldiersOf(unit).filter((s) => !isSoldierDead(s)).map((s) => num(s.statuses?.suppression, NaN)).filter(Number.isFinite);
  const sAvg = vals.length ? avg(vals, 0) : NaN;
  if (Number.isFinite(own) && Number.isFinite(sAvg)) return clamp(Math.max(own, sAvg), 0, 100);
  if (Number.isFinite(own)) return clamp(own, 0, 100);
  return Number.isFinite(sAvg) ? clamp(sAvg, 0, 100) : 0;
}

function commsStatusOf(unit, ctx) {
  const cs = ctx?.commsState ?? ctx?.comms ?? null;
  if (cs) {
    const chk = canReceiveNewOrder(unit, cs);
    if (chk && chk.status) return chk.status;
  }
  const raw = unit?.comms?.status ?? unit?.commsStatus ?? (typeof unit?.comms === "string" ? unit.comms : null);
  if (raw === "lost" || raw === "jammed" || raw === "silent") return "lost";
  if (raw === "degraded") return "degraded";
  return "ok";
}

function commsEntryOf(unit, ctx) {
  const cs = ctx?.commsState ?? ctx?.comms ?? null;
  if (!cs || typeof cs !== "object") return null;
  const id = unit?.id;
  if (id !== undefined && cs[id] && typeof cs[id] === "object" && cs[id].status) return cs[id];
  if (cs.units && id !== undefined && cs.units[id]) return cs.units[id];
  if (typeof cs.status === "string" && !cs.units) return cs;
  return null;
}

function moraleOf(unit) {
  const morale = clamp(num(unit?.morale, 100), 0, 100);
  let st = unit?.moraleState;
  if (!["steady", "shaken", "pinned", "routed"].includes(st)) {
    st = morale >= 70 ? "steady" : morale >= 45 ? "shaken" : morale >= 25 ? "pinned" : "routed";
    if (unitSuppression(unit) >= 60 && st !== "routed") st = "pinned";
  }
  return { morale, state: st };
}

function postureOfSoldier(s, unit) {
  return s.posture ?? s.stance ?? s.physics?.posture ?? unit?.posture ?? unit?.stance ?? "standing";
}

/** Укрытие: фортификация из engineering.js или стойки бойцов. */
export function coverOf(unit, ctx = {}) {
  let fort = ctx.fortification ?? null;
  const eng = ctx.engineering ?? ctx.engineeringState ?? null;
  if (!fort && eng) {
    try { fort = getFortificationCoverAt(eng, unit); } catch { fort = null; }
  }
  if (!fort && unit?.fortification && typeof unit.fortification === "object") fort = unit.fortification;
  const stage = fort?.stage ?? "none";
  const info = FORTIFICATION_STAGE_INFO[stage] || FORTIFICATION_STAGE_INFO.none;
  const ss = soldiersOf(unit).filter((s) => !isSoldierDead(s));
  const postures = ss.length ? ss.map((s) => postureOfSoldier(s, unit)) : [unit?.posture ?? unit?.stance ?? "standing"];
  const counts = {};
  for (const p of postures) counts[p] = (counts[p] || 0) + 1;
  const dugShare = postures.filter((p) => p === "dug_in").length / postures.length;
  const proneShare = postures.filter((p) => p === "prone").length / postures.length;
  const standingShare = postures.filter((p) => p === "standing").length / postures.length;
  const fortDug = stage === "standing_trench" || stage === "overhead_cover";
  return {
    stage,
    stageRu: info.nameRu,
    overheadCover: Boolean(fort?.overheadCover ?? info.overheadCover),
    dugIn: fortDug || dugShare >= 0.5 || unit?.dugIn === true,
    dugShare: r1(Math.max(dugShare, fortDug ? 1 : 0) * 100) / 100,
    proneShare: r1(proneShare * 100) / 100,
    standingShare: r1(standingShare * 100) / 100,
    hasty: stage === "hasty",
    postureCounts: counts,
    terrainCover: clamp(num(ctx.terrainCover, num(unit?.terrainCover, 0)), 0, 100),
  };
}

function friendsNearby(unit, ctx) {
  if (typeof ctx.friendsNearby === "number") return Math.max(0, ctx.friendsNearby);
  if (typeof unit?.moraleFactors?.friendsNearby === "number") return unit.moraleFactors.friendsNearby;
  const list = Array.isArray(ctx.units) ? ctx.units : (Array.isArray(ctx.state?.units) ? ctx.state.units : null);
  const p = unitPos(unit);
  if (!list || !p) return 0;
  const radius = num(ctx.friendRadiusM, 300);
  let n = 0;
  for (const o of list) {
    if (!o || o === unit || o.id === unit.id || o.isHq) continue;
    if (o.side !== unit.side) continue;
    if (o.destroyed || o.alive === false) continue;
    const q = unitPos(o);
    if (q && distSafe(p, q) <= radius) n += 1;
  }
  return n;
}

function makeScale(id, reasons) {
  const baseline = SCALE_BASELINES[id];
  const out = [];
  let sum = 0;
  for (const r of reasons) {
    const d = r1(num(r.delta, 0));
    if (d === 0) continue;
    sum += d;
    out.push({ factor: r.factor, delta: d, text: r.text, source: r.source ?? null });
  }
  const value = r1(clamp(baseline + sum, 0, 100));
  return {
    id,
    label: SCALE_LABELS_RU[id],
    value,
    baseline,
    delta: r1(value - baseline),
    reasons: out,
    chainRu: SCALE_LABELS_RU[id] + " " + value + " (база " + baseline + ")" +
      (out.length ? ": " + out.map((r) => r.text + " (" + (r.delta > 0 ? "+" : "") + r.delta + ")").join("; ") : ": без изменений"),
  };
}

// ------------------------------------------------------------------ шкалы

export function computeReadiness(unit, ctx = {}) {
  const reasons = [];
  const p = summarizePersonnel(unit);
  if (p.total > 0 && p.effectiveness < 1) {
    const c = p.counts;
    const parts = ["light", "moderate", "severe", "kia"].filter((k) => c[k] > 0).map((k) => WOUND_RU[k] + " " + c[k]);
    if (p.unconscious) parts.push("без сознания " + p.unconscious);
    reasons.push({
      factor: "personnel_tccc",
      delta: -(1 - p.effectiveness) * 55,
      text: "Боеспособность личного состава " + pct(p.effectiveness * 100) + " (живых " + p.alive + " из " + p.total +
        (parts.length ? "; " + parts.join(", ") : "") + ")",
      source: "soldiers[].statuses.woundLevel",
    });
  }
  const ammo = personalAmmoPct(unit);
  if (ammo < 100) {
    reasons.push({ factor: "personal_ammo", delta: -(100 - ammo) * 0.25, text: "Личный БК " + pct(ammo), source: "ammoPct" });
  }
  const fat = unitFatigue(unit);
  if (fat > 0) reasons.push({ factor: "fatigue", delta: -fat * 0.2, text: "Усталость личного состава " + pct(fat), source: "statuses.fatigue" });
  const veh = num(unit?.vehicles, 0);
  const integ = num(unit?.vehicleIntegrityPct, num(unit?.equipmentIntegrityPct, NaN));
  if (Number.isFinite(integ) && integ < 100) {
    reasons.push({
      factor: veh > 0 ? "vehicle_integrity" : "equipment_integrity",
      delta: -(100 - clamp(integ, 0, 100)) * 0.2,
      text: (veh > 0 ? "Исправность техники " : "Исправность снаряжения ") + pct(clamp(integ, 0, 100)),
      source: "vehicleIntegrityPct",
    });
  }
  const sup = unitSuppression(unit);
  if (sup > 0) reasons.push({ factor: "suppression", delta: -sup * 0.15, text: "Огневое подавление " + pct(sup), source: "suppression" });
  return makeScale("readiness", reasons);
}

export function computeControllability(unit, ctx = {}) {
  const reasons = [];
  const cs = commsStatusOf(unit, ctx);
  if (cs === "lost") reasons.push({ factor: "comms_lost", delta: -45, text: "Связь с КП " + COMMS_RU.lost + " — новые приказы не доводятся", source: "comms_ew" });
  else if (cs === "degraded") reasons.push({ factor: "comms_degraded", delta: -15, text: "Связь с КП " + COMMS_RU.degraded, source: "comms_ew" });
  const entry = commsEntryOf(unit, ctx);
  const jam = num(entry?.jamming, num(entry?.jamLevel, num(ctx.jamming, num(unit?.comms?.jamming, 0))));
  if (jam > 0 && cs !== "lost") reasons.push({ factor: "ew_jamming", delta: -clamp(jam, 0, 1) * 20, text: "Помехи РЭБ на линии связи " + pct(clamp(jam, 0, 1) * 100), source: "comms_ew.jamming" });
  const p = summarizePersonnel(unit);
  if (p.commanderState === "kia") reasons.push({ factor: "commander_kia", delta: -30, text: "Командир подразделения погиб", source: "soldiers[].billetId" });
  else if (p.commanderState === "incapacitated") reasons.push({ factor: "commander_incapacitated", delta: -18, text: "Командир выведен из строя", source: "soldiers[].billetId" });
  const m = moraleOf(unit);
  const mDelta = { steady: 0, shaken: -10, pinned: -25, routed: -50 }[m.state] ?? 0;
  if (mDelta) reasons.push({ factor: "morale_state", delta: mDelta, text: "Мораль: «" + (MORALE_STATE_RU[m.state] || m.state) + "»", source: "morale.moraleState" });
  const sup = unitSuppression(unit);
  if (sup > 0) reasons.push({ factor: "suppression", delta: -sup * 0.3, text: "Подавление огнём " + pct(sup) + " мешает управлению", source: "suppression" });
  const fat = unitFatigue(unit);
  if (fat > 40) reasons.push({ factor: "fatigue", delta: -(fat - 40) * 0.2, text: "Утомление управления (усталость " + pct(fat) + ")", source: "statuses.fatigue" });
  if (unit?.radioSilence || ctx.radioSilence) reasons.push({ factor: "radio_silence", delta: -8, text: "Режим радиомолчания", source: "radioSilence" });
  return makeScale("controllability", reasons);
}

export function computeResilience(unit, ctx = {}) {
  const reasons = [];
  const m = moraleOf(unit);
  if (m.morale !== 50) {
    reasons.push({
      factor: m.morale >= 50 ? "morale_support" : "morale_erosion",
      delta: (m.morale - 50) * 0.5,
      text: (m.morale >= 50 ? "Боевой дух " : "Подрыв боевого духа, мораль ") + r1(m.morale),
      source: "morale.morale",
    });
  }
  const mDelta = { steady: 0, shaken: -8, pinned: -18, routed: -35 }[m.state] ?? 0;
  if (mDelta) reasons.push({ factor: "morale_state", delta: mDelta, text: "Состояние морали «" + (MORALE_STATE_RU[m.state] || m.state) + "»", source: "morale.moraleState" });
  const sup = unitSuppression(unit);
  if (sup > 0) reasons.push({ factor: "suppression", delta: -sup * 0.3, text: "Давление огня противника (подавление " + pct(sup) + ")", source: "suppression" });
  const cov = coverOf(unit, ctx);
  if (cov.stage === "overhead_cover") reasons.push({ factor: "fortification", delta: 22, text: "Перекрытая щель — защита сверху", source: "engineering" });
  else if (cov.stage === "standing_trench" || cov.dugIn) reasons.push({ factor: "fortification", delta: 15, text: "Окоп / положение «в окопе»", source: "engineering/posture" });
  else if (cov.stage === "hasty") reasons.push({ factor: "fortification", delta: 7, text: "Ячейка для стрельбы лёжа", source: "engineering" });
  else if (cov.proneShare >= 0.5) reasons.push({ factor: "posture_prone", delta: 5, text: "Личный состав залёг", source: "posture" });
  if (cov.terrainCover > 0) reasons.push({ factor: "terrain_cover", delta: cov.terrainCover * 0.1, text: "Укрытие местности " + pct(cov.terrainCover), source: "terrainCover" });
  const fr = friendsNearby(unit, ctx);
  if (fr > 0) reasons.push({ factor: "friendly_support", delta: Math.min(12, fr * 4), text: "Соседние союзные подразделения рядом: " + fr, source: "units" });
  const p = summarizePersonnel(unit);
  if (p.total > 0 && p.effectiveness < 1) reasons.push({ factor: "casualties", delta: -(1 - p.effectiveness) * 25, text: "Истощение от потерь и ранений (боеспособность " + pct(p.effectiveness * 100) + ")", source: "soldiers" });
  const fat = unitFatigue(unit);
  if (fat > 0) reasons.push({ factor: "fatigue", delta: -fat * 0.15, text: "Усталость " + pct(fat), source: "statuses.fatigue" });
  return makeScale("resilience", reasons);
}

export function computeAwareness(unit, ctx = {}) {
  const reasons = [];
  const cs = commsStatusOf(unit, ctx);
  const entry = commsEntryOf(unit, ctx);
  const delay = num(ctx.reportDelayTurns, num(entry?.reportDelayTurns, getReportDelayTurns(cs)));
  if (cs === "lost") reasons.push({ factor: "hq_link_lost", delta: -30, text: "Нет связи с КП — донесения и обстановка не поступают", source: "comms_ew" });
  else if (delay > 0) reasons.push({ factor: "report_delay", delta: -Math.min(24, delay * 8), text: "Задержка донесений " + delay + " ход(а/ов) — обстановка у КП устаревает", source: "comms_ew.reportDelayTurns" });
  const optics = ctx.optics ?? unit?.optics ?? null;
  if (optics === "thermal" || optics === "night_vision" || unit?.hasThermal) reasons.push({ factor: "optics", delta: 12, text: "Оптика / тепловизор", source: "optics" });
  else if (optics === "binoculars") reasons.push({ factor: "optics", delta: 6, text: "Бинокли наблюдателей", source: "optics" });
  if (ctx.reconSupport || unit?.reconSupport || ctx.uavSupport) reasons.push({ factor: "recon_support", delta: 10, text: "Данные разведки / БпЛА", source: "recon" });
  if (ctx.observationSector || unit?.observationSector || unit?.observeSector) reasons.push({ factor: "observation_sector", delta: 8, text: "Назначен сектор наблюдения", source: "observationSector" });
  const contacts = num(ctx.spottedCount, Array.isArray(ctx.contacts) ? ctx.contacts.length : num(unit?.spottedCount, 0));
  if (contacts > 0) reasons.push({ factor: "active_contacts", delta: Math.min(15, contacts * 5), text: "Наблюдаемые контакты противника: " + contacts, source: "contacts" });
  const smoke = num(ctx.smokeDensity, num(unit?.smokeDensity, ctx.inSmoke || unit?.inSmoke ? 1 : 0));
  if (smoke > 0) reasons.push({ factor: "smoke", delta: -clamp(smoke, 0, 1) * 25, text: "Дымовая завеса ограничивает обзор", source: "fire_support.smoke" });
  const night = ctx.night ?? unit?.night ?? (ctx.timeOfDay === "night");
  if (night && !(optics === "thermal" || optics === "night_vision" || unit?.hasThermal)) reasons.push({ factor: "night", delta: -15, text: "Ночь без приборов ночного видения", source: "timeOfDay" });
  const sup = unitSuppression(unit);
  if (sup > 0) reasons.push({ factor: "suppression", delta: -sup * 0.25, text: "Сужение обзора под огнём (подавление " + pct(sup) + ")", source: "suppression" });
  const fat = unitFatigue(unit);
  if (fat > 30) reasons.push({ factor: "fatigue", delta: -(fat - 30) * 0.2, text: "Снижение бдительности от усталости " + pct(fat), source: "statuses.fatigue" });
  return makeScale("awareness", reasons);
}

export function computeSignature(unit, ctx = {}) {
  const reasons = [];
  const cov = coverOf(unit, ctx);
  const ss = soldiersOf(unit).filter((s) => !isSoldierDead(s));
  const postures = ss.length ? ss.map((s) => postureOfSoldier(s, unit)) : [unit?.posture ?? unit?.stance ?? "standing"];
  const pSig = avg(postures.map((p) => POSTURE_SIGNATURE[p] ?? 0), 0);
  if (Math.abs(pSig) >= 0.05) {
    const main = Object.entries(cov.postureCounts).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0];
    reasons.push({ factor: "posture", delta: pSig, text: "Положение личного состава: преимущественно " + (POSTURE_RU[main] || main), source: "posture" });
  }
  if (cov.stage === "overhead_cover") reasons.push({ factor: "fortification", delta: -12, text: "Перекрытая щель маскирует позицию", source: "engineering" });
  else if (cov.stage === "standing_trench") reasons.push({ factor: "fortification", delta: -8, text: "Окоп полного профиля", source: "engineering" });
  else if (cov.stage === "hasty") reasons.push({ factor: "fortification", delta: -4, text: "Ячейка для стрельбы лёжа", source: "engineering" });
  const mode = ctx.maneuverMode ?? unit?.maneuverMode ?? null;
  if (mode && MANEUVER_SIGNATURE[mode] !== undefined) {
    reasons.push({ factor: "maneuver_mode", delta: MANEUVER_SIGNATURE[mode], text: "Режим манёвра «" + (MANEUVER_RU[mode] || mode) + "»", source: "maneuverMode" });
  }
  const moving = ctx.moving ?? unit?.moving ?? (unit?.state === "moving");
  if (moving && !mode) reasons.push({ factor: "moving", delta: 15, text: "Подразделение в движении", source: "state" });
  const firing = ctx.firing ?? unit?.firing ?? (unit?.state === "engaging" || Boolean(unit?.fireTargetId && unit?.firedThisTurn));
  if (firing) reasons.push({ factor: "firing", delta: 30, text: "Ведение огня — вспышки и звук выстрелов", source: "firing" });
  const radioActive = ctx.radioActive ?? unit?.radioActive ?? false;
  if (radioActive && !(unit?.radioSilence || ctx.radioSilence)) reasons.push({ factor: "radio_emission", delta: 8, text: "Активный радиообмен", source: "radioActive" });
  if (unit?.radioSilence || ctx.radioSilence) reasons.push({ factor: "radio_silence", delta: -6, text: "Радиомолчание снижает радиотехническую заметность", source: "radioSilence" });
  if (ctx.radarActive ?? unit?.radarActive) reasons.push({ factor: "radar_emission", delta: 15, text: "Излучение РЛС", source: "radarActive" });
  const veh = num(unit?.vehicles, Array.isArray(unit?.vehicleIds) ? unit.vehicleIds.length : 0);
  if (veh > 0) reasons.push({ factor: "vehicles", delta: Math.min(25, veh * 8), text: "Техника: " + veh + " ед. (шум, тепловой след)", source: "vehicles" });
  const smoke = num(ctx.smokeDensity, num(unit?.smokeDensity, ctx.inSmoke || unit?.inSmoke ? 1 : 0));
  if (smoke > 0) reasons.push({ factor: "smoke", delta: -clamp(smoke, 0, 1) * 30, text: "Дымовая завеса скрывает подразделение", source: "fire_support.smoke" });
  if (cov.terrainCover > 0) reasons.push({ factor: "terrain_cover", delta: -cov.terrainCover * 0.15, text: "Маскировка местностью " + pct(cov.terrainCover), source: "terrainCover" });
  if (ctx.camouflage ?? unit?.camouflage) reasons.push({ factor: "camouflage", delta: -8, text: "Маскировка позиции", source: "camouflage" });
  return makeScale("signature", reasons);
}

function profileFor(unit, ctx) {
  return getBehaviorProfile(ctx.profileId ?? unit?.behaviorProfile ?? unit?.sopProfile ?? unit?.profileId ?? "standard");
}

/**
 * computeUnitEntity(unit, ctx) — 5 шкал с причинными цепочками, сводка и профиль.
 */
export function computeUnitEntity(unit, ctx = {}) {
  const u = unit || {};
  const c = ctx || {};
  const scales = {
    readiness: computeReadiness(u, c),
    controllability: computeControllability(u, c),
    resilience: computeResilience(u, c),
    awareness: computeAwareness(u, c),
    signature: computeSignature(u, c),
  };
  const combatPower = r1((scales.readiness.value * 0.4 + scales.controllability.value * 0.25 + scales.resilience.value * 0.2 + scales.awareness.value * 0.15));
  const profile = profileFor(u, c);
  const personnel = summarizePersonnel(u);
  return {
    schema: UNIT_ENTITY_SCHEMA,
    version: UNIT_ENTITY_VERSION,
    unitId: u.id ?? null,
    side: u.side ?? null,
    name: unitName(u),
    turn: num(c.turn, num(c.state?.turn, null)),
    scales,
    readiness: scales.readiness,
    controllability: scales.controllability,
    resilience: scales.resilience,
    awareness: scales.awareness,
    signature: scales.signature,
    combatPower,
    profile,
    personnel,
    commsStatus: commsStatusOf(u, c),
    morale: moraleOf(u),
    summaryRu: SCALE_IDS.map((id) => scales[id].label + " " + scales[id].value).join(", "),
  };
}

/** JSON-снимок сущности (глубокая копия без ссылок на входные объекты). */
export function buildUnitEntitySnapshot(unit, ctx = {}) {
  return clone(computeUnitEntity(unit, ctx));
}

export function computeUnitEntities(units, ctx = {}) {
  const list = Array.isArray(units) ? units : (units && Array.isArray(units.units) ? units.units : []);
  return list.map((u) => {
    const per = ctx.byUnit && u && ctx.byUnit[u.id] ? ctx.byUnit[u.id] : null;
    return computeUnitEntity(u, per ? Object.assign({}, ctx, per) : ctx);
  });
}

export default computeUnitEntity;
