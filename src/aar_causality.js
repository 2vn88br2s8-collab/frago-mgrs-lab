// src/aar_causality.js — Журнал причин и разбор после боя (AAR) нативно на MGRS (пакет паритета 3).
// Переносит идеи wargamer-lab/engine/aar_causality.js (объяснимый журнал, «Реальность vs КП») и объединяет
// с индивидуальной моделью бойцов MGRS: ранения TCCC (light/moderate/severe), безвозвратные потери,
// эвакуация CASEVAC и золотой час, личный БК. Очки победы (ОП) и отдельный рейтинг батальона берутся
// напрямую из src/victory.js и хранятся раздельно, без скрытых бонусов.
// Чистый детерминированный ES-модуль без DOM, состояние JSON-сериализуемо.

import {
  computeVictoryPoints, evaluateBattalionRating, buildDoctrineBattleConfig,
} from "./victory.js";
import { listUnitSoldiers } from "./tccc_turn_bridge.js";
import { GOLDEN_HOUR_MIN as TCCC_GOLDEN_HOUR_MIN } from "./tccc_timeline.js";

export const AAR_CAUSALITY_SCHEMA = "frago-mgrs-aar-causality-v1";
export const AAR_CAUSALITY_VERSION = "1.0.0";
export const GOLDEN_HOUR_MIN = Number.isFinite(TCCC_GOLDEN_HOUR_MIN) ? TCCC_GOLDEN_HOUR_MIN : 60;

export const SIDE_LABEL_RU = Object.freeze({ zsu: "ЗСУ", rf: "ВС РФ" });

/** Типы причинных событий и их базовый вес влияния на ход боя. */
export const CAUSAL_EVENT_TYPES = Object.freeze({
  first_contact: { labelRu: "Первое огневое соприкосновение", weight: 40, turning: true },
  contact: { labelRu: "Огневой контакт", weight: 15, turning: false },
  comms_lost: { labelRu: "Потеря связи", weight: 25, turning: false },
  comms_restored: { labelRu: "Восстановление связи", weight: 10, turning: false },
  delayed_reaction: { labelRu: "Запоздалая реакция", weight: 20, turning: false },
  ambush: { labelRu: "Попадание в засаду", weight: 60, turning: true },
  artillery_strike: { labelRu: "Огневой налёт артиллерии", weight: 45, turning: true },
  suppression: { labelRu: "Подавление огнём", weight: 20, turning: false },
  assault_stalled: { labelRu: "Остановка наступления", weight: 35, turning: false },
  commander_kia: { labelRu: "Гибель командира", weight: 70, turning: true },
  casualty: { labelRu: "Потери личного состава", weight: 20, turning: false },
  critical_loss: { labelRu: "Критический уровень потерь", weight: 65, turning: true },
  wound: { labelRu: "Ранение бойца", weight: 10, turning: false },
  tccc_aid: { labelRu: "Оказание помощи по TCCC", weight: 8, turning: false },
  casevac_requested: { labelRu: "Запрос эвакуации CASEVAC", weight: 8, turning: false },
  casevac_completed: { labelRu: "Эвакуация CASEVAC выполнена", weight: 30, turning: false },
  golden_hour_saved: { labelRu: "Раненый эвакуирован в пределах золотого часа", weight: 30, turning: false },
  golden_hour_missed: { labelRu: "Золотой час упущен", weight: 35, turning: false },
  zone_captured: { labelRu: "Захват ключевой зоны", weight: 55, turning: true },
  zone_lost: { labelRu: "Потеря ключевой зоны", weight: 55, turning: true },
  morale_break: { labelRu: "Падение морали / отход", weight: 40, turning: true },
  sop_decision: { labelRu: "Решение по SOP", weight: 10, turning: false },
  order_issued: { labelRu: "Постановка приказа", weight: 5, turning: false },
  ammo_low: { labelRu: "Низкий остаток БК", weight: 15, turning: false },
  custom: { labelRu: "Событие боя", weight: 10, turning: false },
});

const AMMO_KEYS = Object.freeze(["rounds", "magazines", "grenades", "rockets"]);
const AMMO_RU = Object.freeze({ rounds: "патронов", magazines: "магазинов", grenades: "гранат", rockets: "выстрелов РПГ/ПТРК" });

function clone(o) { return o === undefined ? undefined : JSON.parse(JSON.stringify(o)); }
function isNum(n) { return typeof n === "number" && Number.isFinite(n); }
function isInt(n) { return typeof n === "number" && Number.isInteger(n); }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function r1(v) { return Math.round(v * 10) / 10; }
function sideRu(side) { return SIDE_LABEL_RU[side] || side || "сторона не указана"; }
function unitsOf(state) { return Array.isArray(state) ? state : Array.isArray(state?.units) ? state.units : []; }
function unitName(u) { return (u && (u.name || u.labelRu || u.id)) || "подразделение"; }

// ---------------------------------------------------------------------------
// Журнал причин
// ---------------------------------------------------------------------------

/** createCausalityLog(opts) — пустой JSON-сериализуемый журнал причин. */
export function createCausalityLog(opts = {}) {
  return {
    schema: AAR_CAUSALITY_SCHEMA,
    version: AAR_CAUSALITY_VERSION,
    nextSeq: 1,
    battleId: opts.battleId ?? null,
    playerSide: opts.playerSide === "rf" ? "rf" : "zsu",
    events: [],
    logEntries: [],
    meta: clone(opts.meta ?? {}),
  };
}

function ensureLog(log) {
  if (!log || typeof log !== "object") throw new TypeError("Журнал причин не задан.");
  if (!Array.isArray(log.events)) log.events = [];
  if (!Array.isArray(log.logEntries)) log.logEntries = [];
  if (!isInt(log.nextSeq)) log.nextSeq = log.events.length + 1;
  return log;
}

function normalizePart(part, fallbackText) {
  if (part === null || part === undefined) return fallbackText ? { type: null, textRu: fallbackText } : null;
  if (typeof part === "string") return { type: null, textRu: part };
  if (typeof part === "object") {
    return {
      type: part.type ?? null,
      textRu: typeof part.textRu === "string" ? part.textRu : (typeof part.text === "string" ? part.text : (fallbackText ?? "")),
      ...(part.unitId !== undefined ? { unitId: part.unitId } : {}),
      ...(part.soldierId !== undefined ? { soldierId: part.soldierId } : {}),
      ...(isNum(part.value) ? { value: part.value } : {}),
    };
  }
  return { type: null, textRu: String(part) };
}

function normalizeType(t) {
  const s = String(t ?? "custom").toLowerCase().replace(/[^a-z_]/g, "_");
  return CAUSAL_EVENT_TYPES[s] ? s : "custom";
}

/**
 * recordCausalEvent(log, event) — записать причинное событие «причина → следствие → влияние».
 * event: { turn, type, side, unitId, soldierId, cause, effect, impact, causedBy (id | [id]), chainId,
 *          weight, position (MGRS), turningPoint, labelRu, details }
 */
export function recordCausalEvent(log, event = {}) {
  const L = ensureLog(log);
  const type = normalizeType(event.type);
  const def = CAUSAL_EVENT_TYPES[type];
  const id = typeof event.id === "string" && event.id ? event.id : "ce_" + String(L.nextSeq).padStart(4, "0");
  if (L.events.some((e) => e.id === id)) {
    const reason = "Событие с идентификатором " + id + " уже записано в журнал причин.";
    return { ok: false, reason, event: null, logEntries: [{ turn: event.turn ?? null, category: "журнал причин", text: reason }] };
  }
  const causedBy = event.causedBy === undefined || event.causedBy === null ? []
    : (Array.isArray(event.causedBy) ? event.causedBy : [event.causedBy]).filter((x) => typeof x === "string");
  const parents = causedBy.map((pid) => L.events.find((e) => e.id === pid)).filter(Boolean);
  let chainId = event.chainId ?? null;
  if (!chainId && parents.length) chainId = parents[0].chainId;
  if (!chainId) chainId = "ch_" + id.slice(3);
  const turn = isInt(event.turn) ? event.turn : (isNum(event.turn) ? Math.floor(event.turn) : 0);
  const weight = isNum(event.weight) ? clamp(event.weight, 0, 100) : def.weight;
  const labelRu = event.labelRu ?? def.labelRu;
  const rec = {
    id,
    seq: L.nextSeq,
    turn,
    minute: isNum(event.minute) ? event.minute : null,
    type,
    typeLabelRu: def.labelRu,
    labelRu,
    side: event.side ?? null,
    unitId: event.unitId ?? null,
    soldierId: event.soldierId ?? null,
    position: event.position !== undefined ? clone(event.position) : null,
    cause: normalizePart(event.cause, null),
    effect: normalizePart(event.effect, null),
    impact: normalizePart(event.impact, null),
    causedBy,
    chainId,
    weight,
    turningPoint: event.turningPoint === true || (event.turningPoint !== false && def.turning),
    details: clone(event.details ?? {}),
  };
  L.nextSeq += 1;
  L.events.push(rec);
  const chainText = [rec.cause?.textRu, rec.effect?.textRu, rec.impact?.textRu].filter(Boolean).join(" → ");
  const text = "Ход " + turn + ": " + labelRu + (rec.side ? " (" + sideRu(rec.side) + ")" : "") + (chainText ? " — " + chainText : "") + ".";
  const entry = { turn, unitId: rec.unitId, side: rec.side, category: "журнал причин", text, details: { id, chainId, type } };
  L.logEntries.push(entry);
  return { ok: true, event: clone(rec), chainId, logEntries: [clone(entry)] };
}

/** Построить причинные цепочки: события, связанные causedBy/chainId, по порядку записи. */
export function buildCausalChains(log) {
  const L = ensureLog(log);
  const byId = new Map(L.events.map((e) => [e.id, e]));
  const groups = new Map();
  for (const e of L.events.slice().sort((a, b) => a.seq - b.seq)) {
    if (!groups.has(e.chainId)) groups.set(e.chainId, []);
    groups.get(e.chainId).push(e);
  }
  const chains = [];
  for (const [chainId, evs] of groups) {
    const links = evs.map((e) => ({
      id: e.id,
      turn: e.turn,
      type: e.type,
      labelRu: e.labelRu,
      side: e.side,
      unitId: e.unitId,
      cause: clone(e.cause),
      effect: clone(e.effect),
      impact: clone(e.impact),
      causedBy: e.causedBy.filter((p) => byId.has(p)),
      weight: e.weight,
    }));
    const steps = [];
    for (const e of evs) {
      for (const p of [e.cause?.textRu, e.effect?.textRu, e.impact?.textRu]) if (p && steps[steps.length - 1] !== p) steps.push(p);
    }
    const weight = evs.reduce((s, e) => s + e.weight, 0);
    chains.push({
      chainId,
      startTurn: Math.min(...evs.map((e) => e.turn)),
      endTurn: Math.max(...evs.map((e) => e.turn)),
      length: evs.length,
      weight,
      sides: [...new Set(evs.map((e) => e.side).filter(Boolean))],
      unitIds: [...new Set(evs.map((e) => e.unitId).filter(Boolean))],
      links,
      stepsRu: steps,
      summaryRu: "Цепочка (ход " + Math.min(...evs.map((e) => e.turn)) + "–" + Math.max(...evs.map((e) => e.turn)) + "): " +
        (steps.length ? steps.join(" → ") : evs.map((e) => e.labelRu).join(" → ")) + ".",
    });
  }
  chains.sort((a, b) => (a.startTurn - b.startTurn) || (b.weight - a.weight) || a.chainId.localeCompare(b.chainId));
  return chains;
}

// ---------------------------------------------------------------------------
// Индивидуальные потери бойцов (TCCC)
// ---------------------------------------------------------------------------

function med(s) {
  if (s?.statuses && typeof s.statuses === "object") return s.statuses;
  if (s?.medical && typeof s.medical === "object") return s.medical;
  return null;
}

const LEVEL_ORDER = { none: 0, light: 1, moderate: 2, severe: 3 };

export function soldierWorstWound(s) {
  let worst = 0;
  const m = med(s);
  const wounds = (m && Array.isArray(m.wounds)) ? m.wounds : (Array.isArray(s?.wounds) ? s.wounds : []);
  for (const w of wounds) {
    const lv = String(w?.severity ?? w?.woundLevel ?? "light");
    worst = Math.max(worst, LEVEL_ORDER[lv] ?? 1);
  }
  const declared = m?.woundLevel ?? s?.woundLevel ?? null;
  if (declared && LEVEL_ORDER[declared] !== undefined) worst = Math.max(worst, LEVEL_ORDER[declared]);
  const tc = s?.tccc?.casualty;
  if (tc && Array.isArray(tc.wounds)) for (const w of tc.wounds) worst = Math.max(worst, LEVEL_ORDER[String(w?.severity ?? "light")] ?? 1);
  if (worst === 0 && typeof m?.casualtyStatus === "string" && m.casualtyStatus.startsWith("wounded")) worst = 1;
  if (worst === 0 && typeof s?.casualtyStatus === "string" && s.casualtyStatus.startsWith("wounded")) worst = 1;
  return ["none", "light", "moderate", "severe"][worst];
}

export function isSoldierKia(s) {
  if (!s) return false;
  if (s.kia === true) return true;
  const m = med(s);
  if (m && (m.casualtyStatus === "dead" || m.consciousness === "dead")) return true;
  const tc = s.tccc?.casualty;
  if (tc && tc.alive === false) return true;
  if (s.alive === false && !isSoldierEvacuated(s)) return true;
  return false;
}

export function isSoldierEvacuated(s) {
  return Boolean(s && (s.evacuated === true || s.tccc?.casualty?.evacuated === true || med(s)?.casualtyStatus === "evacuated"));
}

function evacuatedAtMin(s) {
  const v = s?.tccc?.casualty?.evacuatedAtMin ?? s?.evacuatedAtMin ?? null;
  return isNum(v) ? v : null;
}

/** Классификация одного бойца для сводки AAR. */
export function classifySoldier(s, opts = {}) {
  const gh = isNum(opts.goldenHourMin) ? opts.goldenHourMin : GOLDEN_HOUR_MIN;
  const kia = isSoldierKia(s);
  const evacuated = !kia && isSoldierEvacuated(s);
  const wound = soldierWorstWound(s);
  const wounded = wound !== "none";
  let goldenHourSaved = false;
  if (evacuated) {
    if (s.goldenHourSaved === true || s.tccc?.goldenHourSaved === true) goldenHourSaved = true;
    else {
      const at = evacuatedAtMin(s);
      goldenHourSaved = at !== null ? at <= gh : (wounded ? false : true);
    }
  }
  const combatCapable = !kia && !evacuated && (wound === "none" || wound === "light") && med(s)?.consciousness !== "unconscious";
  return {
    soldierId: s?.id ?? null,
    kia,
    evacuated,
    wounded: wounded && !kia,
    woundLevel: kia ? "kia" : wound,
    wiaLight: !kia && wound === "light",
    wiaModerate: !kia && wound === "moderate",
    wiaSevere: !kia && wound === "severe",
    goldenHourSaved,
    goldenHourMissed: evacuated && wounded && !goldenHourSaved,
    alive: !kia,
    present: !kia && !evacuated,
    combatCapable,
  };
}

function emptyCasualtyBucket() {
  return {
    initial: 0, alive: 0, present: 0, combatCapable: 0, kia: 0, wia: 0,
    wiaLight: 0, wiaModerate: 0, wiaSevere: 0, evacuated: 0, goldenHourSaved: 0, goldenHourMissed: 0,
    lossPct: 0,
  };
}

function addClass(b, c) {
  b.initial += 1;
  if (c.alive) b.alive += 1;
  if (c.present) b.present += 1;
  if (c.combatCapable) b.combatCapable += 1;
  if (c.kia) b.kia += 1;
  if (c.wounded) b.wia += 1;
  if (c.wiaLight) b.wiaLight += 1;
  if (c.wiaModerate) b.wiaModerate += 1;
  if (c.wiaSevere) b.wiaSevere += 1;
  if (c.evacuated) b.evacuated += 1;
  if (c.goldenHourSaved) b.goldenHourSaved += 1;
  if (c.goldenHourMissed) b.goldenHourMissed += 1;
}

function finishBucket(b) {
  b.lossPct = b.initial > 0 ? r1(((b.kia + b.wiaSevere) / b.initial) * 100) : 0;
  return b;
}

function aggregateCasualtyFallback(u, b) {
  // Подразделение без индивидуального состава: агрегатные поля.
  const p = u.composition?.personnel;
  const total = isNum(u.initialPersonnel) ? u.initialPersonnel
    : (p && isNum(p.initial) ? p.initial : (p && isNum(p.total) ? p.total : (isNum(u.personnel) ? u.personnel : 0)));
  const cb = u.casualtyBreakdown || {};
  const kia = isNum(u.kia) ? u.kia : (isNum(cb.kia) ? cb.kia : 0);
  const light = isNum(u.lightWounded) ? u.lightWounded : (isNum(cb.lightWounded) ? cb.lightWounded : 0);
  const moderate = isNum(cb.moderateWounded) ? cb.moderateWounded : 0;
  const severe = isNum(cb.heavyWounded) ? cb.heavyWounded : (isNum(cb.severeWounded) ? cb.severeWounded : 0);
  const evac = isNum(cb.evacuated) ? cb.evacuated : (isNum(u.evacuated) ? u.evacuated : 0);
  b.initial += total;
  b.kia += kia;
  b.wiaLight += light; b.wiaModerate += moderate; b.wiaSevere += severe;
  b.wia += light + moderate + severe;
  b.evacuated += evac;
  b.goldenHourSaved += isNum(cb.goldenHourSaved) ? cb.goldenHourSaved : 0;
  const alive = Math.max(0, total - kia);
  b.alive += alive;
  b.present += Math.max(0, alive - evac);
  b.combatCapable += Math.max(0, alive - evac - moderate - severe);
  b.aggregate = true;
}

/**
 * summarizeSoldierCasualties(unitsOrState, opts) — сводка индивидуальных потерь по сторонам и подразделениям.
 */
export function summarizeSoldierCasualties(unitsOrState, opts = {}) {
  const units = unitsOf(unitsOrState);
  const bySide = {};
  const byUnit = [];
  const soldiersDetail = [];
  for (const u of units) {
    if (!u) continue;
    const side = u.side ?? "unknown";
    if (!bySide[side]) bySide[side] = { side, sideLabelRu: sideRu(side), ...emptyCasualtyBucket() };
    const b = { unitId: u.id ?? null, name: unitName(u), side, ...emptyCasualtyBucket() };
    const soldiers = listUnitSoldiers(u);
    if (soldiers.length) {
      for (const s of soldiers) {
        const c = classifySoldier(s, opts);
        addClass(b, c);
        addClass(bySide[side], c);
        soldiersDetail.push({ unitId: u.id ?? null, side, ...c });
      }
    } else {
      const tmp = emptyCasualtyBucket();
      aggregateCasualtyFallback(u, tmp);
      for (const k of Object.keys(emptyCasualtyBucket())) { b[k] += tmp[k]; bySide[side][k] += tmp[k]; }
      if (tmp.aggregate) b.aggregate = true;
    }
    byUnit.push(finishBucket(b));
  }
  for (const s of Object.values(bySide)) finishBucket(s);
  return { bySide, byUnit, soldiers: soldiersDetail };
}

// ---------------------------------------------------------------------------
// Личный БК
// ---------------------------------------------------------------------------

function ammoFrom(obj) {
  if (!obj || typeof obj !== "object") return null;
  const cand = [obj.ammo, obj.personalAmmo, obj.equipment?.ammo, obj.loadout?.ammo];
  for (const c of cand) {
    if (isNum(c)) return { rounds: c };
    if (c && typeof c === "object") return c;
  }
  if (isNum(obj.rounds)) return { rounds: obj.rounds };
  return null;
}

function ammoStartFrom(obj) {
  if (!obj || typeof obj !== "object") return null;
  const cand = [obj.ammoStart, obj.startingAmmo, obj.initialAmmo, obj.ammoInitial];
  for (const c of cand) {
    if (isNum(c)) return { rounds: c };
    if (c && typeof c === "object") return c;
  }
  return null;
}

function addAmmo(dst, src, keys) {
  if (!src) return;
  for (const k of keys) if (isNum(src[k])) dst[k] = (dst[k] || 0) + src[k];
}

function ammoKeysOf(...objs) {
  const keys = new Set();
  for (const o of objs) if (o) for (const k of Object.keys(o)) if (isNum(o[k])) keys.add(k);
  return [...keys];
}

function unitAmmoSnapshot(u, initialUnit) {
  const soldiers = listUnitSoldiers(u);
  const initSoldiers = initialUnit ? listUnitSoldiers(initialUnit) : [];
  const remaining = {};
  const starting = {};
  let tracked = false;
  if (soldiers.length) {
    soldiers.forEach((s, i) => {
      const rem = ammoFrom(s);
      const initS = initSoldiers.find((x) => x.id === s.id) ?? initSoldiers[i] ?? null;
      const st = ammoStartFrom(s) ?? (initS ? (ammoStartFrom(initS) ?? ammoFrom(initS)) : null);
      if (rem || st) tracked = true;
      addAmmo(remaining, rem, ammoKeysOf(rem));
      addAmmo(starting, st ?? rem, ammoKeysOf(st ?? rem));
    });
  }
  const uRem = ammoFrom(u);
  const uSt = ammoStartFrom(u) ?? (initialUnit ? (ammoStartFrom(initialUnit) ?? ammoFrom(initialUnit)) : null);
  if (uRem || uSt) {
    tracked = true;
    addAmmo(remaining, uRem, ammoKeysOf(uRem));
    addAmmo(starting, uSt ?? uRem, ammoKeysOf(uSt ?? uRem));
  }
  const keys = ammoKeysOf(starting, remaining);
  const spent = {};
  for (const k of keys) {
    starting[k] = starting[k] || 0;
    remaining[k] = remaining[k] || 0;
    spent[k] = Math.max(0, starting[k] - remaining[k]);
  }
  return { tracked, starting, remaining, spent, keys };
}

function ammoText(a) {
  const parts = [];
  for (const k of Object.keys(a)) parts.push((a[k] || 0) + " " + (AMMO_RU[k] || k));
  return parts.length ? parts.join(", ") : "нет данных";
}

/** summarizeAmmoExpenditure(unitsOrState, initialUnits) — расход личного БК по подразделениям и сторонам. */
export function summarizeAmmoExpenditure(unitsOrState, initialUnits = []) {
  const units = unitsOf(unitsOrState);
  const init = unitsOf(initialUnits);
  const byUnit = [];
  const bySide = {};
  for (const u of units) {
    if (!u) continue;
    const side = u.side ?? "unknown";
    const snap = unitAmmoSnapshot(u, init.find((x) => x && x.id === u.id) ?? null);
    const roundsStart = snap.starting.rounds || 0;
    byUnit.push({
      unitId: u.id ?? null, name: unitName(u), side, tracked: snap.tracked,
      starting: snap.starting, remaining: snap.remaining, spent: snap.spent,
      spentPct: roundsStart > 0 ? r1(((snap.spent.rounds || 0) / roundsStart) * 100) : 0,
    });
    if (!bySide[side]) bySide[side] = { side, sideLabelRu: sideRu(side), tracked: false, starting: {}, remaining: {}, spent: {} };
    const b = bySide[side];
    b.tracked = b.tracked || snap.tracked;
    for (const k of snap.keys) {
      b.starting[k] = (b.starting[k] || 0) + (snap.starting[k] || 0);
      b.remaining[k] = (b.remaining[k] || 0) + (snap.remaining[k] || 0);
      b.spent[k] = (b.spent[k] || 0) + (snap.spent[k] || 0);
    }
  }
  for (const b of Object.values(bySide)) {
    b.spentPct = b.starting.rounds > 0 ? r1(((b.spent.rounds || 0) / b.starting.rounds) * 100) : 0;
  }
  return { bySide, byUnit };
}

// ---------------------------------------------------------------------------
// Переломные моменты
// ---------------------------------------------------------------------------

function criticalThreshold(side, state, cfg) {
  const attacker = cfg?.attackerSide ?? state?.doctrineConfig?.attackerSide ?? null;
  if (attacker) return side === attacker ? 0.4 : 0.6;
  return 0.5;
}

/**
 * extractTurningPoints(log, state, opts) — переломные моменты боя, отсортированные по ходу и весу влияния.
 */
export function extractTurningPoints(log, state = {}, opts = {}) {
  const L = ensureLog(log);
  const cfg = opts.doctrineConfig ?? state?.doctrineConfig ?? null;
  const tps = [];
  const seen = new Set();
  const events = L.events.slice().sort((a, b) => a.seq - b.seq);
  let firstContactDone = false;
  for (const e of events) {
    let kind = null;
    if (e.type === "first_contact" || ((e.type === "contact" || e.type === "ambush") && !firstContactDone)) {
      if (!firstContactDone) { kind = "first_contact"; firstContactDone = true; }
    }
    if (!kind && (e.turningPoint || CAUSAL_EVENT_TYPES[e.type]?.turning)) kind = e.type === "contact" ? null : e.type;
    if (!kind && isNum(opts.minWeight) && e.weight >= opts.minWeight) kind = e.type;
    if (!kind) continue;
    const key = kind + "|" + e.id;
    if (seen.has(key)) continue;
    seen.add(key);
    const label = kind === "first_contact" ? CAUSAL_EVENT_TYPES.first_contact.labelRu : e.labelRu;
    const chain = [e.cause?.textRu, e.effect?.textRu, e.impact?.textRu].filter(Boolean).join(" → ");
    tps.push({
      kind,
      turn: e.turn,
      eventId: e.id,
      chainId: e.chainId,
      side: e.side,
      unitId: e.unitId,
      weight: kind === "first_contact" ? Math.max(e.weight, CAUSAL_EVENT_TYPES.first_contact.weight) : e.weight,
      labelRu: label,
      textRu: "Ход " + e.turn + ": " + label + (e.side ? " (" + sideRu(e.side) + ")" : "") + (chain ? " — " + chain : "") + ".",
      source: "event",
    });
  }
  // Порог критических потерь по индивидуальному составу (если событие не записано явно).
  const units = unitsOf(state);
  if (units.length && opts.deriveCriticalLoss !== false) {
    const cas = summarizeSoldierCasualties(units, opts);
    for (const [side, b] of Object.entries(cas.bySide)) {
      if (!b.initial) continue;
      const frac = (b.kia + b.wiaSevere) / b.initial;
      const thr = criticalThreshold(side, state, cfg);
      const already = tps.some((t) => t.kind === "critical_loss" && t.side === side);
      if (frac >= thr && !already) {
        const turn = isInt(state?.turn) ? state.turn : (events.length ? events[events.length - 1].turn : 0);
        tps.push({
          kind: "critical_loss", turn, eventId: null, chainId: null, side, unitId: null,
          weight: CAUSAL_EVENT_TYPES.critical_loss.weight,
          labelRu: CAUSAL_EVENT_TYPES.critical_loss.labelRu,
          textRu: "Ход " + turn + ": " + sideRu(side) + " — безвозвратные и тяжёлые потери " + r1(frac * 100) + "% личного состава (порог " + Math.round(thr * 100) + "%).",
          source: "derived",
        });
      }
    }
  }
  tps.sort((a, b) => (a.turn - b.turn) || (b.weight - a.weight) || String(a.eventId ?? "").localeCompare(String(b.eventId ?? "")));
  return tps;
}

// ---------------------------------------------------------------------------
// Полный отчёт AAR
// ---------------------------------------------------------------------------

function casualtyLine(b) {
  return sideRu(b.side) + ": в строю " + b.present + " из " + b.initial + " (боеспособны " + b.combatCapable + "), безвозвратные потери " + b.kia +
    ", ранены " + b.wia + " (лёгкие " + b.wiaLight + ", средние " + b.wiaModerate + ", тяжёлые " + b.wiaSevere + "), эвакуированы CASEVAC " + b.evacuated +
    ", из них в пределах золотого часа " + b.goldenHourSaved + ".";
}

/**
 * buildAarReport(log, state, opts) — полный разбор после боя.
 * opts: { doctrineConfig, initialUnits, playerSide, goldenHourMin }
 */
export function buildAarReport(log, state = {}, opts = {}) {
  const L = ensureLog(log);
  const st = state || {};
  const initialUnits = unitsOf(opts.initialUnits ?? st.initialUnits ?? []);
  const cfg = opts.doctrineConfig ?? st.doctrineConfig ?? buildDoctrineBattleConfig({});
  const playerSide = opts.playerSide ?? L.playerSide ?? "zsu";

  const chains = buildCausalChains(L);
  const casualties = summarizeSoldierCasualties(st, opts);
  const ammo = summarizeAmmoExpenditure(st, initialUnits);
  const turningPoints = extractTurningPoints(L, st, { ...opts, doctrineConfig: cfg });

  let victoryPoints = null;
  let victoryError = null;
  try {
    victoryPoints = computeVictoryPoints(st, cfg, initialUnits);
  } catch (err) {
    victoryError = String(err && err.message ? err.message : err);
    victoryPoints = { zsu: 0, rf: 0, breakdown: null, hiddenBonuses: false };
  }
  const battalionRatings = {};
  for (const side of ["zsu", "rf"]) {
    try {
      battalionRatings[side] = evaluateBattalionRating(st, side, cfg, initialUnits);
    } catch (err) {
      battalionRatings[side] = { side, score: null, error: String(err && err.message ? err.message : err), separateFromVictoryPoints: true };
    }
  }

  const timeline = L.events.slice().sort((a, b) => (a.turn - b.turn) || (a.seq - b.seq)).map(clone);
  const summaryLinesRu = [];
  summaryLinesRu.push("Разбор после боя (AAR): записано причинных событий " + L.events.length + ", причинных цепочек " + chains.length + ".");
  for (const side of ["zsu", "rf"]) if (casualties.bySide[side]) summaryLinesRu.push("Потери. " + casualtyLine(casualties.bySide[side]));
  for (const side of ["zsu", "rf"]) {
    const a = ammo.bySide[side];
    if (a && a.tracked) summaryLinesRu.push("Расход БК. " + sideRu(side) + ": израсходовано " + ammoText(a.spent) + "; остаток " + ammoText(a.remaining) + " из " + ammoText(a.starting) + ".");
  }
  for (const tp of turningPoints) summaryLinesRu.push("Переломный момент. " + tp.textRu);
  summaryLinesRu.push("Очки победы (ОП): ЗСУ " + (victoryPoints.zsu || 0) + ", ВС РФ " + (victoryPoints.rf || 0) + ".");
  const pr = battalionRatings[playerSide];
  if (pr && pr.summaryRu) summaryLinesRu.push(pr.summaryRu + " Рейтинг батальона учитывается отдельно от ОП.");
  for (const ch of chains.filter((c) => c.length > 1).slice(0, 5)) summaryLinesRu.push(ch.summaryRu);

  const logEntries = summaryLinesRu.map((text) => ({ turn: isInt(st.turn) ? st.turn : null, category: "AAR", text }));

  return {
    schema: AAR_CAUSALITY_SCHEMA,
    version: AAR_CAUSALITY_VERSION,
    battleId: L.battleId,
    turn: isInt(st.turn) ? st.turn : null,
    playerSide,
    timeline,
    causalChains: chains,
    casualties,
    ammoExpenditure: ammo,
    turningPoints,
    victoryPoints: { zsu: victoryPoints.zsu || 0, rf: victoryPoints.rf || 0, breakdown: clone(victoryPoints.breakdown ?? null), hiddenBonuses: false },
    battalionRatings: clone(battalionRatings),
    battalionRating: clone(battalionRatings[playerSide] ?? null),
    ratingSeparateFromVictoryPoints: true,
    hiddenBonuses: false,
    victoryError,
    summaryLinesRu,
    summaryRu: summaryLinesRu.join(" "),
    logEntries,
  };
}

export function serializeCausalityLog(log) {
  return JSON.stringify(ensureLog(log));
}

export function deserializeCausalityLog(json) {
  const obj = typeof json === "string" ? JSON.parse(json) : clone(json);
  if (!obj || typeof obj !== "object" || !Array.isArray(obj.events)) throw new Error("Некорректный журнал причин.");
  return ensureLog(Object.assign(createCausalityLog(), obj));
}

export default createCausalityLog;
