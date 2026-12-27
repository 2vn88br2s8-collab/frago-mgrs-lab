// src/tccc_turn_bridge.js — Волна A3 (MEDMODEL):
// Мост временной модели TCCC (src/tccc_timeline.js) к пошаговому ходу подразделения
// и эвакуации CASEVAC. Продвигает состояние каждого раненого бойца на длительность
// хода (по умолчанию 5 минут): отсчёт «золотого часа», кровопотеря/шок, ухудшение
// тяжести без помощи, действие и истечение частичного содействия после IFAK,
// стабилизация медиком взвода из CLS bag, возможная гибель до эвакуации.
//
// Чистый ES-модуль без DOM. Все случайные исходы — только через детерминированный
// ГПСЧ (DeterministicRng из ./rng.js); поток каждого бойца отделяется через fork
// по идентификатору бойца и номеру хода, поэтому результат не зависит от порядка
// обработки и от посторонних обращений к общему ГПСЧ.
//
// Инварианты:
//  - раненый боец никогда не возвращается в состояние «здоров» и не становится
//    полностью боеспособным (combatCapable = false), в том числе после эвакуации;
//  - IFAK — строго 1 раз на 1 конкретное ранение (обеспечивает tccc_timeline.js);
//  - тяжёлый после IFAK/CLS остаётся небоеспособным раненым до CASEVAC;
//  - эвакуация выводит бойца из строя с пометкой evacuated без «магического исцеления».
//
// Состояние таймлайна хранится на бойце в поле soldier.tccc (обычный JSON-объект,
// без ссылок и функций) и синхронизируется с soldier.statuses / soldier.wounds.

import { createRng } from "./rng.js";
import {
  GOLDEN_HOUR_MIN,
  CARE_MODES,
  createCasualty,
  addWound,
  applyCare,
  advanceTo,
  casevac,
  snapshotCasualty,
  worstSeverity,
  careKey,
  isPartialAssistActive,
  createTimelineClsBag,
} from "./tccc_timeline.js";
import { normalizeWoundLevel } from "./soldier_model.js";

export const DEFAULT_TURN_MINUTES = 5;
export const DEFAULT_CASEVAC_ETA_MIN = 15;
export const GOLDEN_HOUR_WARNING_MIN = 45;
export { GOLDEN_HOUR_MIN };

const STATE_VERSION = 1;
const ORDER = { none: 0, light: 1, moderate: 2, severe: 3 };
const SEV_RU = { light: "лёгкое", moderate: "среднее", severe: "тяжёлое", none: "нет" };

function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
function r3(v) { return Math.round(v * 1000) / 1000; }
function r4(v) { return Math.round(v * 10000) / 10000; }

function isRng(rng) {
  return Boolean(rng) && typeof rng.next === "function" && typeof rng.chance === "function";
}

function requireRng(rng, what) {
  if (!isRng(rng)) throw new TypeError(what + " requires a deterministic rng (DeterministicRng)");
  return rng;
}

// ---------- доступ к подразделению и бойцу ----------

/** Бойцы подразделения: unit.soldiers | unit.roster | unit.personnel (массив объектов). */
export function listUnitSoldiers(unit) {
  if (!unit || typeof unit !== "object") return [];
  for (const key of ["soldiers", "roster", "personnel"]) {
    const arr = unit[key];
    if (Array.isArray(arr)) return arr.filter((s) => s && typeof s === "object");
  }
  return [];
}

function unitIdOf(unit) {
  if (!unit) return null;
  return unit.id ?? unit.unitId ?? null;
}

function findSoldier(unit, soldierId) {
  return listUnitSoldiers(unit).find((s) => s.id === soldierId) ?? null;
}

function med(s) {
  if (s.statuses && typeof s.statuses === "object") return s.statuses;
  if (s.medical && typeof s.medical === "object") return s.medical;
  return null;
}

function ensureMed(s) {
  const m = med(s);
  if (m) return m;
  s.statuses = { wounds: [], woundLevel: "none", casualtyStatus: "healthy", aidReceived: false };
  return s.statuses;
}

function soldierWounds(s) {
  const m = med(s);
  if (m && Array.isArray(m.wounds)) return m.wounds;
  if (Array.isArray(s.wounds)) return s.wounds;
  return [];
}

function levelOf(w) {
  const raw = w?.severity ?? w?.woundLevel ?? "light";
  try {
    const l = normalizeWoundLevel(raw);
    return l === "none" ? "light" : l;
  } catch {
    return "light";
  }
}

function soldierWorstLevel(s) {
  let worst = 0;
  for (const w of soldierWounds(s)) worst = Math.max(worst, ORDER[levelOf(w)]);
  const m = med(s);
  const declared = m?.woundLevel ?? s.woundLevel ?? null;
  if (declared && ORDER[declared] !== undefined) worst = Math.max(worst, ORDER[declared]);
  if (worst === 0 && (m?.casualtyStatus && String(m.casualtyStatus).startsWith("wounded"))) worst = 1;
  return ["none", "light", "moderate", "severe"][worst];
}

function isDeadSoldier(s) {
  if (!s) return true;
  if (s.alive === false && !s.evacuated) return true;
  const m = med(s);
  if (m && (m.casualtyStatus === "dead" || m.consciousness === "dead")) return true;
  if (s.tccc && s.tccc.casualty && s.tccc.casualty.alive === false) return true;
  return false;
}

function isEvacuatedSoldier(s) {
  return Boolean(s && (s.evacuated === true || (s.tccc && s.tccc.casualty && s.tccc.casualty.evacuated)));
}

function soldierLabel(s) {
  const base = s.shortName || s.fullName || s.name || s.id || "боец";
  return s.callsign ? base + " «" + s.callsign + "»" : base;
}

// ---------- состояние таймлайна на бойце ----------

function woundSpecFromSoldier(s, w, index) {
  return {
    id: w.id ?? (s.id + "_w" + (index + 1)),
    severity: levelOf(w),
    location: w.location ?? "leg",
  };
}

function serializeCasualty(c) {
  return {
    id: c.id,
    minute: c.minute,
    wounds: clone(c.wounds),
    bloodLoss: c.bloodLoss,
    shock: c.shock,
    alive: c.alive,
    diedAtMin: c.diedAtMin,
    deathCause: c.deathCause,
    evacuated: c.evacuated,
    evacuatedAtMin: c.evacuatedAtMin,
    evacOutcome: c.evacOutcome,
    ifakUsesRemaining: c.ifakUsesRemaining,
    partialAssist: clone(c.partialAssist),
    fluidStabilized: Boolean(c.fluidStabilized),
    aidEvents: clone(c.aidEvents),
  };
}

function restoreCasualty(soldier, saved) {
  // createCasualty задаёт корректную форму объекта; сохранённые поля накладываются поверх.
  const c = createCasualty({ id: saved.id ?? soldier.id, severity: "light" });
  const data = clone(saved);
  Object.assign(c, data);
  c.soldier = soldier;
  c.timeline = [];
  c.partialAssist = { granted: false, rolled: false, probability: 0, effectiveness: 0, startMin: null, endMin: null, expired: false, ...(data.partialAssist || {}) };
  c.aidEvents = Array.isArray(c.aidEvents) ? c.aidEvents : [];
  return c;
}

function ensureState(soldier) {
  if (!soldier.tccc || typeof soldier.tccc !== "object") {
    soldier.tccc = {
      version: STATE_VERSION,
      casualty: null,
      casevac: null,
      goldenHourWarningLogged: false,
      goldenHourExpiredLogged: false,
      partialAssistWasActive: false,
      lastTurnNumber: null,
      lastTurnMinutes: null,
    };
  }
  const st = soldier.tccc;
  if (st.casevac === undefined) st.casevac = null;
  return st;
}

/** Переносит помощь, оказанную вне моста (soldier_model / бой), в таймлайн. */
function adoptExternalAid(soldier, c) {
  const sw = soldierWounds(soldier);
  let adopted = false;
  for (const w of sw) {
    const tw = c.wounds.find((x) => x.id === w.id);
    if (!tw) continue;
    if (w.ifakApplied && !tw.ifakApplied) {
      tw.ifakApplied = true;
      tw.ifakMode = w.ifakMode ?? (w.aidMode === "self_aid" ? "self_aid" : "buddy_aid");
      tw.ifakAtMin = tw.ifakAtMin ?? c.minute;
      tw.aidReceived = true;
      tw.bleedingControlled = !(tw.ifakMode === "self_aid" && tw.severity !== "light");
      c.ifakUsesRemaining = Math.max(0, (c.ifakUsesRemaining ?? 1) - 1);
      adopted = true;
    }
    if ((w.clsApplied || w.clsStabilized) && !tw.clsApplied) {
      tw.clsApplied = true;
      tw.clsAtMin = tw.clsAtMin ?? c.minute;
      tw.aidReceived = true;
      tw.bleedingControlled = true;
      c.fluidStabilized = true;
      adopted = true;
    }
  }
  // Частичное содействие, уже разыгранное моделью бойца (wound.outcome === "assist").
  const a = c.partialAssist;
  if (worstSeverity(c) === "light" && !(a.granted && !a.expired)) {
    const assisted = sw.find((w) => w.outcome === "assist" && levelOf(w) === "light");
    const m = med(soldier);
    if (assisted) {
      const dur = Number(assisted.assistDurationMin ?? m?.assistDurationMin ?? 0);
      if (dur > 0) {
        a.granted = true;
        a.rolled = true;
        a.expired = false;
        a.effectiveness = Math.min(Number(assisted.assistEffectiveness ?? 0.35), 0.6);
        a.durationMin = dur;
        a.startMin = c.minute;
        a.endMin = c.minute + dur;
        a.source = "soldier_model";
      }
    }
  }
  return adopted;
}

/** Добавляет в таймлайн новые ранения, появившиеся у бойца после прошлого хода. */
function adoptNewWounds(soldier, c, rng) {
  const sw = soldierWounds(soldier);
  const added = [];
  sw.forEach((w, i) => {
    const id = w.id ?? (soldier.id + "_w" + (i + 1));
    if (c.wounds.some((x) => x.id === id)) return;
    const res = addWound(c, { ...woundSpecFromSoldier(soldier, w, i), id });
    if (res.ok) added.push(id);
  });
  void rng;
  return added;
}

/**
 * Восстанавливает (или создаёт) таймлайн бойца. Возвращает { state, casualty }.
 * casualty.soldier указывает на бойца, поэтому синхронизация пишет в soldier.statuses.
 */
function loadCasualty(soldier) {
  const state = ensureState(soldier);
  let c;
  if (state.casualty) {
    c = restoreCasualty(soldier, state.casualty);
    adoptNewWounds(soldier, c);
  } else {
    const sw = soldierWounds(soldier);
    if (sw.length) {
      c = createCasualty({ id: soldier.id, soldier, wounds: sw.map((w, i) => woundSpecFromSoldier(soldier, w, i)) });
      // createCasualty уже переносит ifakApplied/clsApplied из soldier_model
      for (const w of sw) {
        const tw = c.wounds.find((x) => x.id === w.id);
        if (tw && w.clsStabilized && !tw.clsApplied) { tw.clsApplied = true; tw.clsAtMin = 0; tw.aidReceived = true; tw.bleedingControlled = true; c.fluidStabilized = true; }
      }
    } else {
      const lvl = soldierWorstLevel(soldier);
      c = createCasualty({ id: soldier.id, soldier, severity: lvl === "none" ? "light" : lvl });
    }
    const prior = Number(soldier.goldenHourElapsedMin ?? med(soldier)?.goldenHourElapsedMin ?? 0);
    if (Number.isFinite(prior) && prior > 0) c.minute = prior;
    adoptExternalAid(soldier, c);
    // adoptExternalAid для уже перенесённых флажков: частичное содействие из soldier_model
  }
  adoptExternalAid(soldier, c);
  if (!c.alive || isDeadSoldier(soldier)) {
    if (c.alive) { c.alive = false; c.diedAtMin = c.diedAtMin ?? c.minute; c.deathCause = c.deathCause ?? "died_before_timeline"; }
  }
  if (soldier.evacuated === true && !c.evacuated) { c.evacuated = true; c.evacuatedAtMin = c.evacuatedAtMin ?? c.minute; }
  return { state, casualty: c };
}

function saveCasualty(soldier, state, c) {
  state.casualty = serializeCasualty(c);
  syncSoldierFromTimeline(soldier, state, c);
}

/** Синхронизация полей бойца с таймлайном + жёсткий запрет полного исцеления. */
function syncSoldierFromTimeline(soldier, state, c) {
  const m = ensureMed(soldier);
  const snap = snapshotCasualty(c);
  const wounded = c.wounds.length > 0;

  // ранения бойца
  const sw = soldierWounds(soldier);
  for (const w of c.wounds) {
    let target = sw.find((x) => x.id === w.id);
    if (!target) {
      target = { id: w.id, severity: w.severity, woundLevel: w.severity, location: w.location, ifakApplied: false, clsApplied: false };
      if (!Array.isArray(m.wounds)) m.wounds = sw === soldier.wounds && Array.isArray(soldier.wounds) ? soldier.wounds : [];
      m.wounds.push(target);
    }
    target.severity = w.severity;
    target.woundLevel = w.severity;
    if (w.ifakApplied) target.ifakApplied = true;
    if (w.clsApplied) { target.clsApplied = true; target.stabilized = true; }
  }

  const sources = [];
  if (c.wounds.some((w) => w.ifakApplied)) sources.push("ifak");
  if (c.wounds.some((w) => w.clsApplied)) sources.push("cls_bag");
  m.aidReceived = sources.length > 0;
  m.aidSources = sources.length ? sources : "none";
  soldier.aidReceived = m.aidReceived;

  m.woundLevel = wounded ? snap.severity : (m.woundLevel ?? "none");
  soldier.goldenHourElapsedMin = wounded ? c.minute : (soldier.goldenHourElapsedMin ?? 0);
  m.goldenHourElapsedMin = soldier.goldenHourElapsedMin;
  soldier.bloodLoss = r4(c.bloodLoss);
  soldier.shock = r4(c.shock);

  const assistActive = isPartialAssistActive(c);
  if (!c.alive) {
    m.casualtyStatus = "dead";
    m.consciousness = "dead";
    m.combatEffectiveness = 0;
    m.canAssistSquad = false;
    m.evacRequired = false;
    soldier.alive = false;
  } else if (wounded) {
    m.casualtyStatus = snap.casualtyStatus;
    m.combatEffectiveness = Math.min(snap.combatEffectiveness, 0.6);
    m.canAssistSquad = assistActive;
    m.evacRequired = !c.evacuated;
    m.assistDurationMin = assistActive ? Math.max(0, c.partialAssist.endMin - c.minute) : 0;
  }
  if (c.evacuated) {
    soldier.evacuated = true;
    soldier.outOfAction = true;
    m.evacuated = true;
    m.evacRequired = false;
    if (c.alive) m.casualtyStatus = "evacuated";
  }

  // Инвариант: раненый никогда не здоров и не полностью боеспособен.
  if (wounded || c.evacuated || !c.alive) {
    soldier.combatCapable = false;
    m.combatCapable = false;
    if (m.casualtyStatus === "healthy") m.casualtyStatus = !c.alive ? "dead" : "wounded_" + (snap.severity === "severe" ? "incapacitated" : snap.severity);
    if (!(m.combatEffectiveness < 1)) m.combatEffectiveness = 0;
    if (m.woundLevel === "none" && wounded) m.woundLevel = snap.severity;
  }
  if (snap.severity === "severe" || c.evacuated || !c.alive) {
    m.canAssistSquad = false;
    if (snap.severity === "severe") m.combatEffectiveness = 0;
  }
  soldier.tcccSummary = {
    severity: snap.severity,
    bloodLoss: snap.bloodLoss,
    shock: snap.shock,
    shockStage: snap.shockStage,
    careKey: snap.careKey,
    alive: c.alive,
    evacuated: c.evacuated,
    partialAssistActive: assistActive,
    goldenHourElapsedMin: c.minute,
    withinGoldenHour: c.minute <= GOLDEN_HOUR_MIN,
    casevacRequested: Boolean(state.casevac && state.casevac.status === "requested"),
    casevacEtaRemainingMin: state.casevac && state.casevac.status === "requested" ? state.casevac.etaRemainingMin : null,
  };
}

function soldierRng(rng, soldier, turnNumber, salt) {
  if (isRng(rng) && typeof rng.fork === "function") {
    return rng.fork("tccc_turn:" + turnNumber + ":" + salt + ":" + soldier.id);
  }
  if (isRng(rng)) return rng;
  return createRng("tccc_turn:" + turnNumber + ":" + salt + ":" + soldier.id);
}

function isWoundedSoldier(s) {
  return soldierWorstLevel(s) !== "none" || soldierWounds(s).length > 0 || Boolean(s.tccc && s.tccc.casualty && s.tccc.casualty.wounds.length);
}

// ---------- защита от двойного тика: раненые под управлением челночного CASEVAC ----------

const SHUTTLE_MANAGED_STATUSES = new Set([
  "queued", "queued_partial", "assigned", "loading", "onboard", "in_transit", "en_route",
  "en_route_to_pickup", "en_route_to_stab", "unloading",
]);
const SHUTTLE_DONE_STATUSES = new Set(["delivered", "stabilized_at_stab", "evacuated", "evacuated_died"]);

function addSkipId(set, unitId, id) {
  if (id === undefined || id === null) return;
  const sid = String(id);
  set.add(sid);
  if (unitId !== undefined && unitId !== null && !sid.includes("/")) set.add(String(unitId) + "/" + sid);
}

function collectSkipIds(options, unitId) {
  const set = new Set();
  const addList = (list) => {
    if (!list) return;
    const arr = list instanceof Set ? [...list] : Array.isArray(list) ? list : null;
    if (!arr) return;
    for (const x of arr) {
      if (x && typeof x === "object") addSkipId(set, x.unitId ?? unitId, x.soldierId ?? x.id);
      else addSkipId(set, null, x);
    }
  };
  addList(options.skipSoldierIds);
  addList(options.managedSoldierIds);
  const cs = options.casevacShuttle ?? options.casevacState ?? null;
  if (cs && typeof cs === "object") {
    for (const q of [...(Array.isArray(cs.queue) ? cs.queue : []), ...(Array.isArray(cs.inProgress) ? cs.inProgress : [])]) {
      for (const c of q?.casualties || []) addSkipId(set, c.unitId ?? q.unitId, c.soldierId);
    }
    for (const v of Array.isArray(cs.vehicles) ? cs.vehicles : []) {
      for (const c of [...(v?.loadingPlan || []), ...(v?.onboard || [])]) addSkipId(set, c.unitId, c.soldierId);
    }
    for (const d of Array.isArray(cs.delivered) ? cs.delivered : []) addSkipId(set, d.unitId, d.soldierId);
  }
  return set;
}

/**
 * Раненый находится под управлением челночной эвакуации (src/casevac_shuttle.js):
 * в очереди заявок, на погрузке, в пути, на выгрузке или уже доставлен на стабпункт.
 * Его таймлайн в этом ходе продвигает челночная эвакуация (или он уже вне риска после доставки).
 */
export function isManagedByCasevacShuttle(soldier, unitId, skipIds = null) {
  if (!soldier) return false;
  const cs = soldier.casevacShuttle;
  if (cs && typeof cs === "object") {
    if (cs.managed === true) return true;
    const st = typeof cs.status === "string" ? cs.status : null;
    if (st && (SHUTTLE_MANAGED_STATUSES.has(st) || SHUTTLE_DONE_STATUSES.has(st))) return true;
  }
  if (soldier.casevacRequested === true && cs) return true;
  if (skipIds && skipIds.size) {
    const sid = String(soldier.id);
    if (skipIds.has(sid)) return true;
    if (unitId !== undefined && unitId !== null && skipIds.has(String(unitId) + "/" + sid)) return true;
  }
  return false;
}

// ---------- продвижение хода ----------

/**
 * advanceUnitTcccForTurn(unit, { turnMinutes = 5, rng, turnNumber = 1 })
 */
export function advanceUnitTcccForTurn(unit, options = {}) {
  const { turnMinutes = DEFAULT_TURN_MINUTES, rng, turnNumber = 1 } = options ?? {};
  if (!unit || typeof unit !== "object") throw new TypeError("advanceUnitTcccForTurn: unit required");
  if (rng !== undefined && rng !== null) requireRng(rng, "advanceUnitTcccForTurn");
  const minutes = Number.isFinite(turnMinutes) ? Math.max(0, Math.round(turnMinutes)) : DEFAULT_TURN_MINUTES;
  const unitId = unitIdOf(unit);
  const events = [];
  const logEntries = [];
  const deteriorated = [];
  const stabilized = [];
  const kia = [];
  const needsCasevac = [];
  const processed = [];
  const skippedCasevacShuttle = [];
  const skipIds = collectSkipIds(options ?? {}, unitId);

  const push = (ev, log) => {
    events.push({ turnNumber, unitId, ...ev });
    if (log) logEntries.push(log);
  };

  for (const s of listUnitSoldiers(unit)) {
    if (!isWoundedSoldier(s) && !(s.tccc && s.tccc.casualty)) continue;
    if (!isWoundedSoldier(s)) continue;
    // Двойной тик запрещён: раненого под управлением челночного CASEVAC
    // (очередь, погрузка, путь, выгрузка, доставлен на стабпункт) продвигает
    // stepCasevacShuttleTurn, а не мост.
    if (isManagedByCasevacShuttle(s, unitId, skipIds)) {
      skippedCasevacShuttle.push(s.id);
      continue;
    }
    const label = soldierLabel(s);
    const { state, casualty: c } = loadCasualty(s);

    // Уже эвакуированные не меняются.
    if (c.evacuated) { saveCasualty(s, state, c); continue; }

    // Погибшие ранее: только учёт, без динамики.
    if (!c.alive) { saveCasualty(s, state, c); continue; }

    const before = snapshotCasualty(c);
    const beforeAssist = isPartialAssistActive(c);
    const beforeCare = careKey(c);
    const startMin = c.minute;
    const srng = soldierRng(rng, s, turnNumber, "advance");

    advanceTo(c, startMin + minutes, srng);
    const after = snapshotCasualty(c);
    processed.push(s.id);

    // ухудшение тяжести
    if (ORDER[after.severity] > ORDER[before.severity]) {
      deteriorated.push(s.id);
      push({ type: "severity_worsened", soldierId: s.id, from: before.severity, to: after.severity,
        minute: c.minute, bloodLoss: after.bloodLoss, shock: after.shock, careKey: after.careKey },
      "Ухудшение: " + label + " — ранение " + SEV_RU[before.severity] + " → " + SEV_RU[after.severity]
        + " (кровопотеря " + Math.round(after.bloodLoss * 100) + "%, с момента ранения " + c.minute + " мин).");
    } else if (after.alive && after.bloodLoss > before.bloodLoss + 1e-9 && beforeCare === "none") {
      push({ type: "blood_loss_progress", soldierId: s.id, from: before.bloodLoss, to: after.bloodLoss, minute: c.minute }, null);
    }

    // помощь, появившаяся извне между ходами
    if (beforeCare !== "none" && state.lastTurnNumber !== null && state.lastCareKey === "none") {
      push({ type: "stabilized", soldierId: s.id, careKey: beforeCare, minute: startMin },
        "Стабилизация: " + label + " — оказана помощь (" + careRu(beforeCare) + "), ухудшение замедлено.");
    }

    // частичное содействие
    const afterAssist = isPartialAssistActive(c);
    if (!beforeAssist && afterAssist) {
      push({ type: "partial_assist_started", soldierId: s.id, minute: c.minute, endsAtMin: c.partialAssist.endMin },
        "Частичное содействие: " + label + " после IFAK ограниченно помогает группе до " + c.partialAssist.endMin + "-й минуты.");
    }
    if ((beforeAssist || state.partialAssistWasActive) && !afterAssist && c.alive && c.partialAssist.granted) {
      const reason = c.partialAssist.endReason ?? "expired";
      push({ type: "partial_assist_expired", soldierId: s.id, minute: c.minute, reason },
        "Истечение частичного содействия: " + label + " больше не может помогать группе ("
          + (reason === "expired" ? "время содействия истекло" : reason === "worsened" ? "ранение ухудшилось" : reason === "new_wound" ? "новое ранение" : reason)
          + "), остаётся раненым.");
      state.partialAssistWasActive = false;
    }
    if (afterAssist) state.partialAssistWasActive = true;
    if (!afterAssist && !c.partialAssist.granted) state.partialAssistWasActive = false;

    // золотой час
    if (c.minute >= GOLDEN_HOUR_WARNING_MIN && c.minute < GOLDEN_HOUR_MIN && !state.goldenHourWarningLogged && c.alive) {
      state.goldenHourWarningLogged = true;
      push({ type: "golden_hour_warning", soldierId: s.id, minute: c.minute, remainingMin: GOLDEN_HOUR_MIN - c.minute },
        "Золотой час: " + label + " — с момента ранения " + c.minute + " мин, до конца золотого часа " + (GOLDEN_HOUR_MIN - c.minute) + " мин, нужна эвакуация CASEVAC.");
    }
    if (c.minute >= GOLDEN_HOUR_MIN && !state.goldenHourExpiredLogged && c.alive) {
      state.goldenHourExpiredLogged = true;
      push({ type: "golden_hour_expired", soldierId: s.id, minute: c.minute },
        "Золотой час истёк: " + label + " — с момента ранения " + c.minute + " мин (более " + GOLDEN_HOUR_MIN + "), шанс выжить при задержке эвакуации падает.");
    }

    // гибель
    if (!c.alive) {
      kia.push(s.id);
      push({ type: "kia", soldierId: s.id, minute: c.diedAtMin, cause: c.deathCause, severity: after.severity },
        "Гибель: " + label + " погиб до эвакуации (" + (c.deathCause === "exsanguination" ? "кровопотеря" : "геморрагический шок")
          + ", " + SEV_RU[after.severity] + " ранение, " + c.diedAtMin + " мин с момента ранения).");
    }

    // очередь CASEVAC: обратный отсчёт ETA
    const cv = state.casevac;
    if (cv && cv.status === "requested" && c.alive) {
      const prevEta = cv.etaRemainingMin;
      cv.etaRemainingMin = Math.max(0, prevEta - minutes);
      cv.elapsedMin = (cv.elapsedMin ?? 0) + minutes;
      if (cv.etaRemainingMin === 0 && !cv.arrived) {
        cv.arrived = true;
        cv.arrivedTurn = turnNumber;
        push({ type: "casevac_arrived", soldierId: s.id, minute: c.minute, requestedTurn: cv.requestedTurn },
          "Эвакуация: транспорт CASEVAC прибыл за " + label + ", раненый готов к эвакуации.");
      } else if (cv.etaRemainingMin > 0) {
        push({ type: "casevac_eta", soldierId: s.id, etaRemainingMin: cv.etaRemainingMin, minute: c.minute },
          "Эвакуация: до прибытия CASEVAC за " + label + " осталось " + cv.etaRemainingMin + " мин.");
      }
    }

    if (c.alive) {
      const key = careKey(c);
      if (key !== "none") stabilized.push(s.id);
      if (after.severity === "moderate" || after.severity === "severe" || c.minute >= GOLDEN_HOUR_MIN) {
        if (!(cv && cv.status === "requested")) needsCasevac.push(s.id);
        else needsCasevac.push(s.id);
      }
    }

    state.lastTurnNumber = turnNumber;
    state.lastTurnMinutes = minutes;
    state.lastCareKey = careKey(c);
    saveCasualty(s, state, c);
  }

  return {
    unitId,
    turnNumber,
    turnMinutes: minutes,
    processed,
    skippedCasevacShuttle,
    events,
    deteriorated,
    stabilized,
    kia,
    needsCasevac,
    logEntries,
  };
}

function careRu(key) {
  if (key === "ifak_cls_bag") return "IFAK и CLS bag";
  if (key === "cls_bag") return "CLS bag медика взвода";
  if (key === "ifak") return "IFAK";
  return "без помощи";
}

// ---------- оказание помощи через мост ----------

function findPlatoonMedic(unit) {
  return listUnitSoldiers(unit).find((s) => s.isPlatoonMedic && s.equipment && s.equipment.clsBag && !isDeadSoldier(s) && !isEvacuatedSoldier(s)) ?? null;
}

/**
 * applySoldierTcccCare(unit, soldierId, { mode, woundId, rng, clsBag, provider, turnNumber })
 * mode: "self_aid" | "buddy_aid" | "cls_bag". Для cls_bag сумка берётся из clsBag,
 * либо у provider, либо у медика взвода в составе подразделения.
 */
export function applySoldierTcccCare(unit, soldierId, { mode, woundId = null, rng, clsBag = null, provider = null, turnNumber = 1 } = {}) {
  requireRng(rng, "applySoldierTcccCare");
  const unitId = unitIdOf(unit);
  const s = findSoldier(unit, soldierId);
  const fail = (reason, extra = {}) => ({ ok: false, reason, consumed: false, unitId, soldierId, logEntries: [], ...extra });
  if (!s) return fail("soldier_not_found");
  if (!CARE_MODES.includes(mode)) return fail("unknown_care_mode", { mode });
  if (!isWoundedSoldier(s)) return fail("soldier_not_wounded");
  if (isEvacuatedSoldier(s)) return fail("already_evacuated");
  if (isDeadSoldier(s)) return fail("soldier_dead");

  const { state, casualty: c } = loadCasualty(s);
  if (c.evacuated) return fail("already_evacuated");
  if (!c.alive) return fail("soldier_dead");

  let bag = clsBag;
  let bagProvider = provider;
  if (mode === "cls_bag" && !bag) {
    if (provider && provider.equipment && provider.equipment.clsBag) bag = provider.equipment.clsBag;
    else {
      bagProvider = findPlatoonMedic(unit);
      bag = bagProvider ? bagProvider.equipment.clsBag : null;
    }
  }
  const beforeAssist = isPartialAssistActive(c);
  const srng = typeof rng.fork === "function" ? rng.fork("tccc_turn:" + turnNumber + ":care:" + s.id + ":" + c.aidEvents.length) : rng;
  const res = applyCare(c, { mode, woundId, rng: srng, clsBag: bag, provider: bagProvider });
  const logEntries = [];
  const label = soldierLabel(s);
  let event = null;
  if (res.ok) {
    const key = careKey(c);
    const modeRu = mode === "self_aid" ? "самопомощь (IFAK)" : mode === "buddy_aid" ? "взаимопомощь (IFAK)" : "медик взвода (CLS bag, растворы)";
    event = { type: "care_applied", unitId, soldierId: s.id, turnNumber, mode, woundId: res.woundId, minute: c.minute, careKey: key,
      partialAssist: Boolean(res.partialAssist), chargesRemaining: res.chargesRemaining ?? null };
    logEntries.push("Стабилизация: " + label + " — " + modeRu + ", " + SEV_RU[worstSeverity(c)] + " ранение"
      + (mode === "cls_bag" && res.chargesRemaining !== undefined ? ", в CLS bag осталось зарядов: " + res.chargesRemaining : "") + ".");
    if (!beforeAssist && isPartialAssistActive(c)) {
      state.partialAssistWasActive = true;
      logEntries.push("Частичное содействие: " + label + " после помощи ограниченно помогает группе до " + c.partialAssist.endMin + "-й минуты.");
    }
    if (worstSeverity(c) === "severe") {
      logEntries.push(label + " — тяжёлое ранение: после помощи остаётся небоеспособным раненым до эвакуации.");
    }
    state.lastCareKey = key;
  }
  saveCasualty(s, state, c);
  return { ...res, unitId, soldierId: s.id, event, logEntries, tccc: clone(state.casualty) };
}

// ---------- CASEVAC ----------

/**
 * requestCasevac(unit, soldierId, { turnNumber = 1, etaMinutes = 15 })
 */
export function requestCasevac(unit, soldierId, { turnNumber = 1, etaMinutes = DEFAULT_CASEVAC_ETA_MIN } = {}) {
  const unitId = unitIdOf(unit);
  const s = findSoldier(unit, soldierId);
  const fail = (reason) => ({ ok: false, reason, unitId, soldierId, etaMinutes: null, turnNumber, event: null, logEntries: [] });
  if (!s) return fail("soldier_not_found");
  if (!isWoundedSoldier(s)) return fail("soldier_not_wounded");
  if (isEvacuatedSoldier(s)) return fail("already_evacuated");
  if (isDeadSoldier(s)) return fail("soldier_dead");

  const { state, casualty: c } = loadCasualty(s);
  if (c.evacuated) return fail("already_evacuated");
  if (!c.alive) return fail("soldier_dead");
  if (state.casevac && state.casevac.status === "requested") return fail("already_in_casevac_queue");

  const eta = Number.isFinite(etaMinutes) ? Math.max(0, Math.round(etaMinutes)) : DEFAULT_CASEVAC_ETA_MIN;
  state.casevac = {
    status: "requested",
    requestedTurn: turnNumber,
    etaMinutes: eta,
    etaRemainingMin: eta,
    elapsedMin: 0,
    arrived: eta === 0,
    requestedAtMin: c.minute,
  };
  saveCasualty(s, state, c);
  const label = soldierLabel(s);
  const event = { type: "casevac_requested", unitId, soldierId: s.id, turnNumber, etaMinutes: eta, minute: c.minute,
    severity: worstSeverity(c), withinGoldenHour: c.minute <= GOLDEN_HOUR_MIN };
  return {
    ok: true,
    unitId,
    soldierId: s.id,
    etaMinutes: eta,
    turnNumber,
    event,
    logEntries: ["Эвакуация: запрошен CASEVAC для " + label + " (" + SEV_RU[worstSeverity(c)] + " ранение, с момента ранения "
      + c.minute + " мин), ожидаемое прибытие через " + eta + " мин."],
  };
}

/**
 * completeCasevac(unit, soldierId, { turnNumber, rng })
 * Завершает эвакуацию: боец помечается evacuated и выводится из строя, без исцеления.
 */
export function completeCasevac(unit, soldierId, { turnNumber = 1, rng } = {}) {
  const unitId = unitIdOf(unit);
  const s = findSoldier(unit, soldierId);
  const fail = (reason) => ({ ok: false, reason, unitId, soldierId, status: null, survived: false, goldenHourElapsedMin: null,
    withinGoldenHour: null, event: null, logEntries: [] });
  if (!s) return fail("soldier_not_found");
  if (!isWoundedSoldier(s)) return fail("soldier_not_wounded");
  if (isEvacuatedSoldier(s)) return fail("already_evacuated");
  if (isDeadSoldier(s)) return fail("soldier_dead");

  const { state, casualty: c } = loadCasualty(s);
  if (c.evacuated) return fail("already_evacuated");
  if (!c.alive) return fail("soldier_dead");

  const srng = soldierRng(rng, s, turnNumber, "casevac:" + c.minute);
  const wasQueued = Boolean(state.casevac && state.casevac.status === "requested");
  const res = casevac(c, { rng: srng });
  if (!res.ok) {
    saveCasualty(s, state, c);
    return fail(res.reason ?? "casevac_failed");
  }
  if (state.casevac) {
    state.casevac.status = "completed";
    state.casevac.completedTurn = turnNumber;
  } else {
    state.casevac = { status: "completed", requestedTurn: null, completedTurn: turnNumber, etaMinutes: 0, etaRemainingMin: 0, arrived: true };
  }
  state.casevac.survived = res.survived;
  saveCasualty(s, state, c);
  s.evacuated = true;
  s.outOfAction = true;
  s.combatCapable = false;
  s.evacuationOutcome = res.survived ? "evacuated_alive" : "died_during_evacuation";
  if (!res.survived) s.alive = false;

  const label = soldierLabel(s);
  const t = res.evacuatedAtMin;
  const gh = res.withinGoldenHour ? "в пределах золотого часа" : "после золотого часа";
  const logEntries = [
    "Эвакуация: " + label + " эвакуирован CASEVAC" + (wasQueued ? "" : " (без предварительной заявки)") + " на " + t + "-й минуте с момента ранения (" + gh + "), "
      + (res.survived ? "доставлен живым" : "погиб при эвакуации") + "; выведен из строя, ранение сохраняется.",
  ];
  const event = { type: "casevac_completed", unitId, soldierId: s.id, turnNumber, minute: t, survived: res.survived,
    withinGoldenHour: res.withinGoldenHour, survivalProbability: res.survivalProbability, queued: wasQueued, severity: worstSeverity(c) };
  return {
    ok: true,
    unitId,
    soldierId: s.id,
    status: res.survived ? "evacuated" : "evacuated_died",
    survived: res.survived,
    goldenHourElapsedMin: t,
    withinGoldenHour: res.withinGoldenHour,
    survivalProbability: res.survivalProbability,
    event,
    logEntries,
  };
}

// ---------- сводка ----------

/** Сводка TCCC по подразделению (без изменения состояния, если таймлайн уже создан — читает сохранённое). */
export function getUnitTcccStatus(unit) {
  const out = [];
  for (const s of listUnitSoldiers(unit)) {
    if (!isWoundedSoldier(s) && !(s.tccc && s.tccc.casualty)) continue;
    const saved = s.tccc && s.tccc.casualty ? s.tccc.casualty : null;
    out.push({
      soldierId: s.id,
      severity: saved ? worstSeverity({ wounds: saved.wounds }) : soldierWorstLevel(s),
      goldenHourElapsedMin: saved ? saved.minute : (s.goldenHourElapsedMin ?? 0),
      bloodLoss: saved ? r4(saved.bloodLoss) : null,
      shock: saved ? r4(saved.shock) : null,
      alive: saved ? saved.alive : !isDeadSoldier(s),
      evacuated: isEvacuatedSoldier(s),
      careKey: saved ? careKey({ wounds: saved.wounds }) : null,
      casevac: s.tccc && s.tccc.casevac ? clone(s.tccc.casevac) : null,
    });
  }
  return { unitId: unitIdOf(unit), casualties: out };
}

export { createTimelineClsBag };
void r3;
