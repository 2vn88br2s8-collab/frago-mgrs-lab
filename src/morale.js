// src/morale.js — Волна C2: мораль подразделений на MGRS с учётом индивидуальной модели бойцов (TCCC).
//
// Перенос механики /workspace/wargamer-lab/engine/morale.js (подавление, пороги состояний,
// восстановление вне огня и рядом с КП) с объединением с моделью бойцов MGRS:
// индивидуальные ранения light/moderate/severe/kia, гибель командира, подавление,
// усталость, потеря связи, близость союзников (метры MGRS) и укрытие.
//
// Канонические состояния: steady (устойчив) → shaken (потрясён) → pinned (прижат) → routed (отходит в панике).
// Чистый ES-модуль без DOM, состояние сериализуемо в JSON, случайность только через ./rng.js.

import { distanceMeters, toUtm, resolveHemisphere } from "./mgrs.js";
import { createAoGridFrame, toAoGrid } from "./terrain_dem.js";
import { isPlainXY } from "./soldier_model.js";

export const MORALE_VERSION = "1.0.0";

export const MORALE_STATES = Object.freeze(["steady", "shaken", "pinned", "routed"]);

export const MORALE_STATE_RU = Object.freeze({
  steady: "устойчив",
  shaken: "потрясён",
  pinned: "прижат",
  routed: "отходит в панике",
});

/** Соответствие состояниям словаря soldier_model.js (steady/suppressed/withdrawing/incapable). */
export const LEGACY_MORALE_STATE = Object.freeze({
  steady: "steady",
  shaken: "suppressed",
  pinned: "suppressed",
  routed: "withdrawing",
});

export const DEFAULT_MORALE_RULES = Object.freeze({
  start: { morale: 100, suppression: 0 },
  wounds: { light: 2, moderate: 5, severe: 9, kia: 12 },
  commanderShock: { kia: 22, incapacitated: 12 },
  suppression: { moralePerPoint: 0.12, pinnedAt: 60, pinnedExitBelow: 40, decayPerTurn: 20 },
  fire: { underFireMorale: -2, artilleryMorale: -4 },
  fatigue: { threshold: 60, moralePerTurn: -1.5 },
  comms: { lost: -4, degraded: -1.5 },
  friends: { radiusM: 300, maxCounted: 3, shockMitigationPerFriend: 0.08, maxShockMitigation: 0.24, recoveryBonus: 1.5 },
  hq: { radiusM: 800, recoveryBonus: 2 },
  cover: { dugInShockMitigation: 0.35, overheadExtra: 0.15, recoveryBonus: 1.5 },
  recovery: { morale: 4, onlyIfNotUnderFire: true },
  thresholds: {
    shakenBelow: 65,
    shakenExitAt: 72,
    routedBelow: 25,
    routedExitAt: 40,
  },
});

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const r2 = (v) => Math.round(v * 100) / 100;

function rulesOf(options) {
  const r = options?.rules;
  if (!r) return DEFAULT_MORALE_RULES;
  const out = {};
  for (const k of Object.keys(DEFAULT_MORALE_RULES)) out[k] = { ...DEFAULT_MORALE_RULES[k], ...(r[k] || {}) };
  return out;
}

function sideGroup(side) {
  const s = String(side ?? "").trim().toLowerCase();
  if (["zsu", "ua", "ukr", "ukraine", "blue", "friendly"].includes(s)) return "zsu";
  if (["rf", "rus", "russia", "red", "hostile"].includes(s)) return "rf";
  return s || null;
}

export function listSoldiers(unit) {
  if (!unit) return [];
  for (const k of ["soldiers", "roster", "crew", "personnel"]) {
    if (Array.isArray(unit[k])) return unit[k].filter((s) => s && typeof s === "object");
  }
  return [];
}

export function isSoldierDead(s) {
  if (!s) return true;
  if (s.alive === false || s.dead === true || s.kia === true) return true;
  const st = s.statuses || s.medical || {};
  return st.casualtyStatus === "dead" || st.consciousness === "dead" || st.woundLevel === "kia";
}

function woundLevelOf(s) {
  if (isSoldierDead(s)) return "kia";
  const st = s.statuses || s.medical || {};
  const lvl = st.woundLevel ?? s.woundLevel ?? "none";
  return ["light", "moderate", "severe"].includes(lvl) ? lvl : "none";
}

const COMMANDER_RE = /(leader|commander|командир)/i;

export function isCommander(s) {
  if (!s) return false;
  if (s.isCommander === true || s.commander === true) return true;
  return COMMANDER_RE.test(String(s.billetId ?? "")) || COMMANDER_RE.test(String(s.role ?? ""));
}

function isIncapacitated(s) {
  if (isSoldierDead(s)) return true;
  const st = s.statuses || {};
  if (st.consciousness === "unconscious") return true;
  return woundLevelOf(s) === "severe";
}

function unitAlive(u) {
  if (!u || u.destroyed === true || u.alive === false) return false;
  const ss = listSoldiers(u);
  if (ss.length) return ss.some((s) => !isSoldierDead(s));
  return true;
}

/**
 * Сетка AO боя для позиций: context.aoGridFrame, state.aoGridFrame или unit.aoGridFrame
 * (результат createAoGridFrame, bbox, центр или { zone, hemisphere }). Без сетки — null.
 */
function moraleFrameOf(unit, state, context) {
  const cand = context?.aoGridFrame ?? state?.aoGridFrame ?? unit?.aoGridFrame ?? null;
  if (!cand || typeof cand !== "object") return null;
  if (typeof cand.toGrid === "function" && Number.isInteger(cand.zone)) return cand;
  try { return createAoGridFrame(cand); } catch { return null; }
}

/**
 * Позиция подразделения -> UTM { zone, hemisphere, eastingM, northingM }.
 * Географические позиции сохраняют собственную зону и полушарие.
 * Плоские { x, y } — координаты сетки AO боя, если она задана; иначе зона берётся у самой точки
 * (p.zone / u.zone). Без сетки и без зоны точка остаётся плоской ({ plain: true }): расстояние до
 * другой плоской точки считается напрямую, а до географической — в зоне этой географической точки.
 */
function posOf(u, frame = null) {
  const p = u?.position ?? u?.pos ?? u?.mgrs;
  if (!p) return null;
  try {
    if (isPlainXY(p)) {
      if (frame) {
        const g = toAoGrid(p, frame);
        return { zone: frame.zone, hemisphere: frame.hemisphere, eastingM: g.e, northingM: g.n };
      }
      const ownZone = Number.isInteger(p.zone) ? p.zone : (Number.isInteger(u?.zone) ? u.zone : null);
      if (ownZone) {
        const h = p.hemisphere ?? u?.hemisphere;
        return { zone: ownZone, hemisphere: h === "N" || h === "S" ? h : resolveHemisphere({ ...p, hemisphere: h }, u), eastingM: p.x, northingM: p.y };
      }
      return { plain: true, x: p.x, y: p.y };
    }
    if (frame && typeof p === "object" && (typeof p.eastingM === "number" || typeof p.easting === "number")
        && p.zone === undefined && typeof p.lat !== "number" && typeof p.mgrs !== "string" && p.utm === undefined) {
      // UTM без зоны: принадлежит сетке AO боя
      const g = toAoGrid({ ...p, zone: frame.zone, hemisphere: p.hemisphere ?? frame.hemisphere }, frame);
      return { zone: frame.zone, hemisphere: frame.hemisphere, eastingM: g.e, northingM: g.n };
    }
    return toUtm(p);
  } catch { return null; }
}

/** Расстояние между результатами posOf с учётом плоских { x, y }. */
function posDistanceM(a, b) {
  if (!a || !b) return Infinity;
  if (a.plain && b.plain) return Math.hypot(a.x - b.x, a.y - b.y);
  if (a.plain || b.plain) {
    const flat = a.plain ? a : b;
    const geo = a.plain ? b : a;
    return Math.hypot(geo.eastingM - flat.x, geo.northingM - flat.y); // плоская точка в сетке географической точки пары
  }
  return distanceMeters(a, b);
}

function coverOf(unit, state) {
  const ss = listSoldiers(unit).filter((s) => !isSoldierDead(s));
  const coverMap = state?.coverBySoldierId || {};
  let dug = 0;
  let overhead = 0;
  const check = (cover, posture, oh) => {
    const c = String(cover ?? "").toLowerCase();
    const p = String(posture ?? "").toLowerCase();
    const isOver = Boolean(oh) || ["dugout", "overhead_cover", "bunker", "перекрытая щель"].includes(c);
    const isDug = isOver || p === "dug_in" || ["trench", "окоп", "shell_hole"].includes(c);
    return { isDug, isOver };
  };
  if (!ss.length) {
    const r = check(unit.cover, unit.posture ?? unit.stance, unit.overheadCover || unit.dugIn);
    return { dugShare: r.isDug ? 1 : 0, overheadShare: r.isOver ? 1 : 0 };
  }
  for (const s of ss) {
    const r = check(coverMap[s.id] ?? s.cover, s.posture ?? s.stance ?? s.physics?.posture, s.overheadCover);
    if (r.isDug) dug++;
    if (r.isOver) overhead++;
  }
  return { dugShare: dug / ss.length, overheadShare: overhead / ss.length };
}

function commsStatusOf(unit, state, context) {
  const net = context?.commsState ?? state?.commsNetwork;
  const e = net?.units?.[unit.id];
  const raw = e?.status ?? unit?.comms?.status ?? "ok";
  if (raw === "linked" || raw === "ok") return "ok";
  if (raw === "degraded") return "degraded";
  if (raw === "lost" || raw === "jammed") return "lost";
  return "ok";
}

function ensureMoraleFields(unit) {
  if (typeof unit.morale !== "number") unit.morale = 100;
  if (typeof unit.suppression !== "number") unit.suppression = 0;
  if (!MORALE_STATES.includes(unit.moraleState)) {
    // перевод старых состояний
    const map = { suppressed: "pinned", withdrawing: "routed", incapable: "routed" };
    unit.moraleState = map[unit.moraleState] ?? "steady";
  }
}

/** Снимок учитываемых потерь, чтобы одно и то же ранение не било по морали каждый ход. */
function casualtySnapshot(unit) {
  const snap = {};
  for (const s of listSoldiers(unit)) snap[s.id ?? ""] = woundLevelOf(s);
  return snap;
}

const LEVEL_RANK = { none: 0, light: 1, moderate: 2, severe: 3, kia: 4 };

/**
 * Оценка факторов морали подразделения без изменения состояния.
 */
export function assessMoraleFactors(unit, state = null, context = {}) {
  const rules = rulesOf(context);
  const soldiers = listSoldiers(unit);
  const prev = unit.moraleCasualties ?? null;
  const now = casualtySnapshot(unit);
  const newWounds = { light: 0, moderate: 0, severe: 0, kia: 0 };
  {
    for (const id of Object.keys(now)) {
      const a = prev ? (LEVEL_RANK[prev[id] ?? "none"] ?? 0) : 0;
      const b = LEVEL_RANK[now[id]] ?? 0;
      if (b > a && now[id] !== "none") newWounds[now[id]] += 1;
    }
  }
  const commanders = soldiers.filter(isCommander);
  const cmdState = {};
  for (const c of commanders) cmdState[c.id ?? ""] = isSoldierDead(c) ? "kia" : isIncapacitated(c) ? "incapacitated" : "ok";
  const live = soldiers.filter((s) => !isSoldierDead(s));
  const fatigue = live.length ? live.reduce((a, s) => a + (s.statuses?.fatigue ?? 0), 0) / live.length : (unit.fatigue ?? 0);
  const personalSup = live.length ? Math.max(...live.map((s) => s.statuses?.suppression ?? 0)) : 0;
  const suppression = Math.max(unit.suppression ?? 0, personalSup);

  // близость союзников
  const friends = [];
  let nearHq = false;
  const frame = moraleFrameOf(unit, state, context);
  const p = posOf(unit, frame);
  const side = sideGroup(unit.side);
  if (p && state) {
    for (const o of state.units || []) {
      if (!o || o === unit || o.id === unit.id || sideGroup(o.side) !== side || !unitAlive(o)) continue;
      const q = posOf(o, frame);
      if (!q) continue;
      const d = posDistanceM(p, q);
      if (o.isHq && d <= rules.hq.radiusM) nearHq = true;
      if (d <= rules.friends.radiusM && !["routed"].includes(o.moraleState)) friends.push({ id: o.id, distanceM: r2(d) });
    }
    for (const h of state.hq || []) {
      if (!h || sideGroup(h.side) !== side || !h.position) continue;
      const q = posOf(h, frame);
      if (q && posDistanceM(p, q) <= rules.hq.radiusM) nearHq = true;
    }
  }
  return {
    soldiers: soldiers.length,
    alive: live.length,
    newWounds,
    casualtySnapshot: now,
    commanderState: cmdState,
    fatigue: r2(fatigue),
    suppression: r2(suppression),
    underFire: Boolean(unit.underFireThisTurn || context.underFire),
    artillery: Boolean(unit.underArtilleryThisTurn || unit.underFireSupportThisTurn || context.artillery),
    comms: commsStatusOf(unit, state, context),
    friends,
    nearHq,
    cover: coverOf(unit, state),
  };
}

/**
 * Определение состояния морали с гистерезисом.
 */
export function evaluateMoraleState(unit, factors, rules = DEFAULT_MORALE_RULES) {
  const th = rules.thresholds;
  const prev = MORALE_STATES.includes(unit.moraleState) ? unit.moraleState : "steady";
  const m = unit.morale;
  const sup = factors.suppression;
  if (prev === "routed") {
    if (!(m >= th.routedExitAt && sup < rules.suppression.pinnedExitBelow && !factors.underFire)) return "routed";
  } else if (m < th.routedBelow) {
    return "routed";
  }
  if (sup >= rules.suppression.pinnedAt) return "pinned";
  if (prev === "pinned" && sup >= rules.suppression.pinnedExitBelow) return "pinned";
  if (prev === "shaken" || prev === "pinned" || prev === "routed") {
    return m >= th.shakenExitAt ? "steady" : "shaken";
  }
  return m < th.shakenBelow ? "shaken" : "steady";
}

/**
 * Расчёт морали одного подразделения за ход. Изменяет unit на месте.
 * Возвращает { unitId, moraleBefore, moraleAfter, stateBefore, stateAfter, factors, logEntries }.
 */
export function updateUnitMorale(unit, state = null, context = {}) {
  const rules = rulesOf(context);
  ensureMoraleFields(unit);
  const logEntries = [];
  const turn = context.turn ?? state?.turn ?? null;
  const name = unit.name ?? unit.id;
  const moraleBefore = unit.morale;
  const stateBefore = unit.moraleState;
  const f = assessMoraleFactors(unit, state, context);
  const breakdown = {};

  const mitigation = clamp(
    Math.min(rules.friends.maxShockMitigation, f.friends.length * rules.friends.shockMitigationPerFriend)
    + rules.cover.dugInShockMitigation * f.cover.dugShare
    + rules.cover.overheadExtra * f.cover.overheadShare,
    0, 0.7,
  );

  let shock = 0;
  for (const lvl of ["light", "moderate", "severe", "kia"]) shock += f.newWounds[lvl] * rules.wounds[lvl];
  if (shock > 0) breakdown.wounds = -r2(shock * (1 - mitigation));

  // Командир
  const prevCmd = unit.moraleCommanders ?? null;
  let cmdShock = 0;
  const cmdEvents = [];
  for (const [id, st] of Object.entries(f.commanderState)) {
    const before = prevCmd ? (prevCmd[id] ?? "ok") : "ok";
    if (st === "kia" && before !== "kia") { cmdShock += rules.commanderShock.kia; cmdEvents.push({ id, kind: "kia" }); }
    else if (st === "incapacitated" && before === "ok") { cmdShock += rules.commanderShock.incapacitated; cmdEvents.push({ id, kind: "incapacitated" }); }
  }
  if (cmdShock > 0) breakdown.commander = -r2(cmdShock * (1 - mitigation * 0.5));

  let delta = (breakdown.wounds ?? 0) + (breakdown.commander ?? 0);
  if (f.suppression > 0 && (f.underFire || f.artillery)) {
    breakdown.suppression = -r2(f.suppression * rules.suppression.moralePerPoint * (f.artillery ? 1.3 : 1) * (1 - mitigation * 0.5));
    delta += breakdown.suppression;
  }
  if (f.artillery) { breakdown.artillery = rules.fire.artilleryMorale; delta += breakdown.artillery; }
  else if (f.underFire) { breakdown.underFire = rules.fire.underFireMorale; delta += breakdown.underFire; }
  if (f.fatigue > rules.fatigue.threshold) { breakdown.fatigue = rules.fatigue.moralePerTurn; delta += breakdown.fatigue; }
  if (f.comms === "lost") { breakdown.comms = rules.comms.lost; delta += breakdown.comms; }
  else if (f.comms === "degraded") { breakdown.comms = rules.comms.degraded; delta += breakdown.comms; }

  const shocked = shock > 0 || cmdShock > 0 || delta < 0;
  if (!f.underFire && !f.artillery && !shocked && rules.recovery.onlyIfNotUnderFire) {
    let rec = rules.recovery.morale;
    if (f.friends.length) rec += rules.friends.recoveryBonus * Math.min(f.friends.length, rules.friends.maxCounted) / rules.friends.maxCounted;
    if (f.nearHq) rec += rules.hq.recoveryBonus;
    if (f.cover.dugShare > 0) rec += rules.cover.recoveryBonus * f.cover.dugShare;
    if (f.comms === "lost") rec *= 0.5;
    breakdown.recovery = r2(rec);
    delta += rec;
    // спад подавления вне огня
    unit.suppression = r2(Math.max(0, unit.suppression - rules.suppression.decayPerTurn));
    for (const s of listSoldiers(unit)) {
      if (s.statuses && typeof s.statuses.suppression === "number") s.statuses.suppression = r2(Math.max(0, s.statuses.suppression - rules.suppression.decayPerTurn));
    }
    f.suppression = r2(Math.max(unit.suppression, ...listSoldiers(unit).filter((s) => !isSoldierDead(s)).map((s) => s.statuses?.suppression ?? 0), 0));
  }

  unit.morale = r2(clamp(unit.morale + delta, 0, 100));
  unit.moraleCasualties = f.casualtySnapshot;
  unit.moraleCommanders = f.commanderState;
  const stateAfter = evaluateMoraleState(unit, f, rules);
  unit.moraleState = stateAfter;
  unit.moraleStateLegacy = LEGACY_MORALE_STATE[stateAfter];
  unit.moraleFactors = {
    turn,
    delta: r2(unit.morale - moraleBefore),
    breakdown,
    newWounds: f.newWounds,
    commanderEvents: cmdEvents,
    suppression: f.suppression,
    fatigue: f.fatigue,
    comms: f.comms,
    friendsNearby: f.friends.length,
    nearHq: f.nearHq,
    cover: f.cover,
    mitigation: r2(mitigation),
  };
  // Синхронизация личной морали бойцов (движок берёт минимум из unit.morale и средней личной).
  for (const s of listSoldiers(unit)) {
    if (isSoldierDead(s) || !s.statuses) continue;
    s.statuses.morale = unit.morale;
    s.statuses.moraleState = unit.moraleStateLegacy;
  }

  const base = { turn, unitId: unit.id ?? null, side: unit.side ?? null, category: "мораль" };
  for (const ev of cmdEvents) {
    logEntries.push({ ...base, text: name + ": " + (ev.kind === "kia" ? "командир погиб" : "командир выведен из строя") + " — резкий удар по боевому духу (" + breakdown.commander + ")." });
  }
  if (breakdown.wounds) {
    const w = f.newWounds;
    logEntries.push({ ...base, text: name + ": потери среди бойцов (лёгких " + w.light + ", средних " + w.moderate + ", тяжёлых " + w.severe + ", погибших " + w.kia + ") снизили мораль на " + (-breakdown.wounds) + "." });
  }
  if (stateAfter !== stateBefore) {
    let text;
    if (stateAfter === "steady") text = name + ": восстановил боевой дух — состояние «устойчив» (мораль " + unit.morale + ").";
    else if (stateAfter === "shaken") text = name + ": потрясён — мораль " + unit.morale + ", боеспособность снижена.";
    else if (stateAfter === "pinned") text = name + ": прижат огнём (подавление " + f.suppression + ") — залёг, продвижение невозможно.";
    else text = name + ": отходит в панике — мораль " + unit.morale + ", приказы не выполняются, разрыв контакта.";
    logEntries.push({ ...base, text, details: { from: stateBefore, to: stateAfter, morale: unit.morale } });
  }
  return {
    unitId: unit.id ?? null,
    moraleBefore,
    moraleAfter: unit.morale,
    stateBefore,
    stateAfter,
    factors: unit.moraleFactors,
    logEntries,
  };
}

/**
 * Модификаторы боеспособности по морали.
 */
export function getMoraleCombatModifiers(unitOrMorale) {
  let st = null;
  let morale = 100;
  if (typeof unitOrMorale === "string") st = unitOrMorale;
  else if (typeof unitOrMorale === "number") morale = unitOrMorale;
  else if (unitOrMorale && typeof unitOrMorale === "object") {
    morale = typeof unitOrMorale.morale === "number" ? unitOrMorale.morale : 100;
    st = unitOrMorale.moraleState ?? unitOrMorale.state ?? null;
  }
  const legacy = { suppressed: "pinned", withdrawing: "routed", incapable: "routed" };
  st = legacy[st] ?? st;
  if (!st || !MORALE_STATES.includes(st)) {
    st = morale < 25 ? "routed" : morale < 65 ? "shaken" : "steady";
  }
  const table = {
    steady: { fireAccuracy: 1, movement: 1, orderCompliance: 1, breakContact: false, canFire: true, effectiveness: 1 },
    shaken: { fireAccuracy: 0.85, movement: 0.85, orderCompliance: 0.85, breakContact: false, canFire: true, effectiveness: 0.85 },
    pinned: { fireAccuracy: 0.6, movement: 0.2, orderCompliance: 0.5, breakContact: false, canFire: true, effectiveness: 0.55 },
    routed: { fireAccuracy: 0.2, movement: 1.1, orderCompliance: 0, breakContact: true, canFire: false, effectiveness: 0.15 },
  };
  return { state: st, stateRu: MORALE_STATE_RU[st], morale, ...table[st] };
}

/**
 * Обновление морали всех подразделений состояния.
 * options: { rules, turn, rng, commsState, sides }
 */
export function updateMorale(state, options = {}) {
  const results = [];
  const logEntries = [];
  for (const u of state?.units || []) {
    if (!unitAlive(u)) continue;
    const r = updateUnitMorale(u, state, { ...options, turn: options.turn ?? state.turn });
    results.push(r);
    logEntries.push(...r.logEntries);
  }
  const summary = {};
  for (const side of ["zsu", "rf"]) {
    const us = (state?.units || []).filter((u) => sideGroup(u.side) === side && unitAlive(u));
    summary[side] = us.length ? r2(us.reduce((a, u) => a + (u.morale ?? 100), 0) / us.length) : 0;
  }
  if (state) {
    state.morale = summary;
    state.moraleStates = {};
    for (const r of results) state.moraleStates[r.unitId] = r.stateAfter;
    if (Array.isArray(state.log)) {
      for (const l of logEntries) state.log.push({ time: state.clock ?? null, phase: "tccc", ...l });
    }
  }
  return { results, summary, logEntries };
}

/**
 * Фабрика хука морали для src/turn_engine.js: resolveTurn(state, { moraleHook }).
 * Сигнатура хука: moraleHook(state, { turn, rng }).
 */
export function createMoraleHook(options = {}) {
  const hook = (state, ctx = {}) => updateMorale(state, { ...options, turn: ctx.turn ?? state?.turn, rng: ctx.rng ?? state?.rng });
  hook.moraleHookOptions = { ...options };
  return hook;
}

/** Хук морали по умолчанию, совместимый с src/turn_engine.js. */
export function moraleHook(state, ctx = {}) {
  return updateMorale(state, { turn: ctx.turn ?? state?.turn, rng: ctx.rng ?? state?.rng });
}
