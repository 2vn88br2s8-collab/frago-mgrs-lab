/**
 * src/battle_replay.js — Ручное сохранение боя (Блок 10.2) и 2D-повтор без тумана войны (Блок 10.3).
 *
 * Построен поверх формата snapshots[] из src/save_history.js.
 * Принципиальное правило: никаких автосейвов — только явное ручное сохранение (saveMode: "manual").
 * 100% детерминизм, без DOM, без Math.random, чистый ES-модуль.
 */

import { deepClone, isSoldierCombatReady } from "./save_history.js";

export const BATTLE_RECORDING_SCHEMA = "frago-mgrs-battle-replay";
export const BATTLE_RECORDING_VERSION = "1.0.0";
export const BATTLE_SAVE_MODE = "manual";
export const REPLAY_PLAYBACK_SPEEDS = Object.freeze([1, 2, 4]);

const JSON_TAG_KEY = "__fragoReplayType";

const ZSU_SIDES = new Set(["zsu", "ua", "ukr", "ukraine", "blue", "friendly", "зсу", "всу"]);
const RF_SIDES = new Set(["rf", "ru", "rus", "russia", "red", "enemy", "рф", "вс рф"]);

const FIRE_EVENT_TYPES = new Set([
  "fire",
  "combat",
  "shot",
  "salvo",
  "artillery",
  "mortar",
  "barrage",
  "airstrike",
  "uav_strike",
  "fpv_strike",
  "atgm",
  "ambush",
  "engagement",
  "contact",
  "first_contact",
  "suppression",
  "hit",
  "kill",
  "destruction",
]);

const CASUALTY_EVENT_TYPES = new Set([
  "casualty",
  "wound",
  "wounded",
  "kia",
  "killed",
  "dead",
  "tccc",
  "medevac",
  "unit_destroyed",
  "destroyed",
]);

// ---------------------------------------------------------------------------
// Вспомогательные функции
// ---------------------------------------------------------------------------

function isObjectLike(v) {
  return v !== null && typeof v === "object";
}

function isPlainObject(v) {
  if (!isObjectLike(v) || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function normalizeTurn(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const n = Math.floor(value);
  return n >= 0 ? n : null;
}

function classifySide(side) {
  if (typeof side !== "string") return "other";
  const s = side.trim().toLowerCase();
  if (ZSU_SIDES.has(s)) return "zsu";
  if (RF_SIDES.has(s)) return "rf";
  return "other";
}

function extractUnitsArray(state) {
  if (!isObjectLike(state)) return [];
  if (Array.isArray(state.units)) return state.units;
  if (state.units instanceof Map) return [...state.units.values()];
  return [];
}

function encodeJsonValue(value, seen) {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) {
    throw new Error("Невозможно сериализовать запись боя: обнаружена циклическая ссылка.");
  }
  if (value instanceof Date) {
    return { [JSON_TAG_KEY]: "Date", value: value.toISOString() };
  }
  if (value instanceof Map) {
    seen.add(value);
    const entries = [...value.entries()].map(([k, v]) => [
      encodeJsonValue(k, seen),
      encodeJsonValue(v, seen),
    ]);
    seen.delete(value);
    return { [JSON_TAG_KEY]: "Map", entries };
  }
  if (value instanceof Set) {
    seen.add(value);
    const values = [...value.values()].map((v) => encodeJsonValue(v, seen));
    seen.delete(value);
    return { [JSON_TAG_KEY]: "Set", values };
  }
  if (Array.isArray(value)) {
    seen.add(value);
    const out = value.map((v) => encodeJsonValue(v, seen));
    seen.delete(value);
    return out;
  }
  seen.add(value);
  const out = {};
  for (const key of Object.keys(value)) {
    const v = value[key];
    if (typeof v === "function" || v === undefined) continue;
    out[key] = encodeJsonValue(v, seen);
  }
  seen.delete(value);
  return out;
}

function decodeJsonValue(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => decodeJsonValue(v));
  if (Object.prototype.hasOwnProperty.call(value, JSON_TAG_KEY)) {
    const tag = value[JSON_TAG_KEY];
    if (tag === "Date" && typeof value.value === "string") {
      return new Date(value.value);
    }
    if (tag === "Map" && Array.isArray(value.entries)) {
      return new Map(value.entries.map(([k, v]) => [decodeJsonValue(k), decodeJsonValue(v)]));
    }
    if (tag === "Set" && Array.isArray(value.values)) {
      return new Set(value.values.map((v) => decodeJsonValue(v)));
    }
  }
  const out = {};
  for (const key of Object.keys(value)) {
    out[key] = decodeJsonValue(value[key]);
  }
  return out;
}

function deriveStatusRu(outcome, state) {
  if (isObjectLike(state?.victory)) {
    if (typeof state.victory.statusRu === "string" && state.victory.statusRu) return state.victory.statusRu;
    if (typeof state.victory.summaryRu === "string" && state.victory.summaryRu) return state.victory.summaryRu;
    if (typeof state.victory.labelRu === "string" && state.victory.labelRu) return state.victory.labelRu;
  }
  if (typeof outcome === "string" && outcome.trim()) {
    const o = outcome.trim().toLowerCase();
    if (o === "zsu_victory" || o === "victory_zsu" || o === "zsu") return "Победа ЗСУ";
    if (o === "rf_victory" || o === "victory_rf" || o === "rf") return "Победа РФ";
    if (o === "draw" || o === "stalemate") return "Боевая ничья";
    if (o === "in_progress" || o === "ongoing" || o === "active") return "Бой продолжается";
    return outcome;
  }
  return "Бой сохранён вручную";
}

function analyzeSoldierTccc(soldier) {
  if (!isObjectLike(soldier)) return { ready: false, wounded: false, severe: false, kia: false, tcccActive: false };
  const st = isObjectLike(soldier.statuses) ? soldier.statuses : {};
  const casualty = st.casualtyStatus ?? soldier.casualtyStatus ?? soldier.status ?? "";
  const consciousness = st.consciousness ?? soldier.consciousness ?? "";
  const woundLevel = st.woundLevel ?? soldier.woundLevel ?? soldier.wound ?? "none";

  const kia =
    soldier.alive === false ||
    soldier.dead === true ||
    soldier.isDead === true ||
    casualty === "dead" ||
    casualty === "kia" ||
    consciousness === "dead";

  if (kia) {
    return { ready: false, wounded: false, severe: false, kia: true, tcccActive: false };
  }

  const severe =
    woundLevel === "severe" ||
    woundLevel === "critical" ||
    casualty === "wounded_incapacitated" ||
    casualty === "incapacitated" ||
    consciousness === "unconscious";

  const wounded =
    severe ||
    (typeof woundLevel === "string" && woundLevel !== "" && woundLevel !== "none" && woundLevel !== "healthy") ||
    casualty === "wounded" ||
    casualty === "wounded_walking" ||
    soldier.wounded === true ||
    (Array.isArray(soldier.wounds) && soldier.wounds.length > 0);

  const tcccActive = Boolean(
    soldier.tccc &&
      (soldier.tccc.tourniquetApplied ||
        soldier.tccc.inCare ||
        soldier.tccc.bleeding ||
        soldier.tccc.stage ||
        soldier.tccc.active)
  );

  const ready = isSoldierCombatReady(soldier);
  return { ready, wounded, severe, kia: false, tcccActive };
}

function summarizeUnitTccc(unit) {
  const soldiers = Array.isArray(unit.soldiers)
    ? unit.soldiers
    : Array.isArray(unit.crew)
      ? unit.crew
      : null;

  if (soldiers) {
    let combatReady = 0;
    let wounded = 0;
    let severeWounded = 0;
    let kia = 0;
    let tcccActive = 0;
    for (const s of soldiers) {
      const a = analyzeSoldierTccc(s);
      if (a.ready) combatReady += 1;
      if (a.wounded) wounded += 1;
      if (a.severe) severeWounded += 1;
      if (a.kia) kia += 1;
      if (a.tcccActive) tcccActive += 1;
    }
    return {
      totalSoldiers: soldiers.length,
      combatReady,
      wounded,
      severeWounded,
      kia,
      tcccActive,
    };
  }

  const cas = isObjectLike(unit.casualties) ? unit.casualties : {};
  const wounded = Number.isFinite(cas.wounded) ? cas.wounded : (Number.isFinite(unit.wounded) ? unit.wounded : 0);
  const kia = Number.isFinite(cas.kia) ? cas.kia : (Number.isFinite(unit.kia) ? unit.kia : 0);
  const total = Number.isFinite(unit.initialStrength)
    ? unit.initialStrength
    : Number.isFinite(unit.strength)
      ? unit.strength + wounded + kia
      : 1;
  const destroyed = unit.destroyed === true || unit.alive === false || unit.dead === true || unit.strength === 0;
  const combatReady = Number.isFinite(unit.strength) ? Math.max(0, unit.strength) : (destroyed ? 0 : 1);
  return {
    totalSoldiers: total,
    combatReady,
    wounded,
    severeWounded: Number.isFinite(cas.severeWounded) ? cas.severeWounded : 0,
    kia,
    tcccActive: Boolean(unit.tccc?.active || unit.tccc?.inCare) ? 1 : 0,
  };
}

function countSideReadiness(state) {
  const out = {
    zsu: { ready: 0, wounded: 0, severeWounded: 0, kia: 0, total: 0, units: 0 },
    rf: { ready: 0, wounded: 0, severeWounded: 0, kia: 0, total: 0, units: 0 },
  };
  for (const u of extractUnitsArray(state)) {
    if (!isObjectLike(u)) continue;
    const grp = classifySide(u.side);
    if (grp !== "zsu" && grp !== "rf") continue;
    const s = summarizeUnitTccc(u);
    out[grp].units += 1;
    out[grp].ready += s.combatReady;
    out[grp].wounded += s.wounded;
    out[grp].severeWounded += s.severeWounded;
    out[grp].kia += s.kia;
    out[grp].total += s.totalSoldiers;
  }
  return out;
}

function extractTurnEvents(state, turn) {
  const collected = [];
  const seen = new Set();

  const pushEvent = (ev) => {
    if (!ev) return;
    if (typeof ev === "string") {
      const key = "str:" + ev;
      if (!seen.has(key)) {
        seen.add(key);
        collected.push({ type: "info", textRu: ev, turn });
      }
      return;
    }
    if (!isObjectLike(ev)) return;
    const evTurn = normalizeTurn(ev.turn);
    if (evTurn !== null && turn !== null && evTurn !== turn) return;
    const textRu =
      ev.textRu ?? ev.text ?? ev.summaryRu ?? ev.summary ?? ev.messageRu ?? ev.message ?? ev.labelRu ?? "";
    const type = typeof ev.type === "string" ? ev.type : (typeof ev.category === "string" ? ev.category : "event");
    const sig = type + "|" + String(evTurn ?? "") + "|" + String(textRu) + "|" + String(ev.id ?? "");
    if (seen.has(sig)) return;
    seen.add(sig);
    collected.push({
      ...deepClone(ev),
      type,
      turn: evTurn ?? turn,
      textRu: String(textRu),
    });
  };

  if (isObjectLike(state)) {
    for (const key of ["events", "combatLog", "logEntries", "log", "battleLog", "journal"]) {
      if (Array.isArray(state[key])) {
        for (const ev of state[key]) pushEvent(ev);
      }
    }
    if (Array.isArray(state.lastTurnReport?.events)) {
      for (const ev of state.lastTurnReport.events) pushEvent(ev);
    }
    if (Array.isArray(state.lastTurnReport?.artilleryEvents)) {
      for (const ev of state.lastTurnReport.artilleryEvents) pushEvent({ type: "artillery", ...ev });
    }
    if (Array.isArray(state.aar?.events)) {
      for (const ev of state.aar.events) pushEvent(ev);
    }
  }

  return collected;
}

function isFireEvent(ev) {
  if (!isObjectLike(ev)) return false;
  const t = String(ev.type ?? "").toLowerCase();
  if (FIRE_EVENT_TYPES.has(t)) return true;
  if (t.includes("fire") || t.includes("artillery") || t.includes("salvo") || t.includes("combat") || t.includes("strike")) {
    return true;
  }
  const txt = String(ev.textRu ?? "").toLowerCase();
  return /огонь|залп|выстрел|арт|мином[её]т|обстрел|поражен|контакт/.test(txt);
}

function isCasualtyEvent(ev) {
  if (!isObjectLike(ev)) return false;
  const t = String(ev.type ?? "").toLowerCase();
  if (CASUALTY_EVENT_TYPES.has(t)) return true;
  const txt = String(ev.textRu ?? "").toLowerCase();
  return /ранен|погиб|потер|tccc|жгут|эвакуац|уничтожен/.test(txt);
}

function extractFortifications(state) {
  const list = [];
  if (Array.isArray(state?.fortifications)) {
    for (const f of state.fortifications) list.push(deepClone(f));
  }
  if (Array.isArray(state?.engineering?.fortifications)) {
    for (const f of state.engineering.fortifications) list.push(deepClone(f));
  }
  return list;
}

function extractSmoke(state) {
  const list = [];
  if (Array.isArray(state?.smoke)) {
    for (const s of state.smoke) list.push(deepClone(s));
  }
  if (Array.isArray(state?.smokeClouds)) {
    for (const s of state.smokeClouds) list.push(deepClone(s));
  }
  if (Array.isArray(state?.fireSupport?.smokeScreens)) {
    for (const s of state.fireSupport.smokeScreens) list.push(deepClone(s));
  }
  return list;
}

function extractEnvironment(state) {
  const env = isObjectLike(state?.environment) ? deepClone(state.environment) : {};
  const weather = env.weather ?? state?.weather ?? "clear";
  const light = env.light ?? env.timeOfDay ?? state?.light ?? "day";
  const season = env.season ?? state?.season ?? "summer";
  return {
    ...env,
    weather,
    light,
    season,
  };
}

function wasUnitHiddenInBattle(unit) {
  if (!isObjectLike(unit)) return false;
  if (unit.hidden === true || unit.fogHidden === true || unit.fowHidden === true) return true;
  if (unit.visible === false || unit.detected === false || unit.spotted === false) return true;
  if (typeof unit.intelLevel === "string") {
    const lvl = unit.intelLevel.toLowerCase();
    if (lvl === "none" || lvl === "unknown" || lvl === "hidden" || lvl === "undetected") return true;
  }
  return false;
}

function extractUnitPosition(unit) {
  if (isObjectLike(unit.position)) return deepClone(unit.position);
  const pos = {};
  if (Number.isFinite(unit.x)) pos.x = unit.x;
  if (Number.isFinite(unit.y)) pos.y = unit.y;
  if (Number.isFinite(unit.eastingM)) pos.eastingM = unit.eastingM;
  if (Number.isFinite(unit.northingM)) pos.northingM = unit.northingM;
  if (Number.isFinite(unit.lat)) pos.lat = unit.lat;
  if (Number.isFinite(unit.lon)) pos.lon = unit.lon;
  if (typeof unit.mgrs === "string") pos.mgrs = unit.mgrs;
  return Object.keys(pos).length > 0 ? pos : null;
}

function extractUnitRoute(unit) {
  if (Array.isArray(unit.route)) return deepClone(unit.route);
  if (Array.isArray(unit.waypoints)) return deepClone(unit.waypoints);
  if (Array.isArray(unit.plannedRoute)) return deepClone(unit.plannedRoute);
  if (Array.isArray(unit.path)) return deepClone(unit.path);
  return [];
}

function liftUnitForReplay(unit, fogOfWarLifted) {
  const cloned = deepClone(unit);
  const hiddenInBattle = wasUnitHiddenInBattle(cloned);
  const sideGroup = classifySide(cloned.side);
  const tcccSummary = summarizeUnitTccc(cloned);
  const position = extractUnitPosition(cloned);
  const route = extractUnitRoute(cloned);

  if (fogOfWarLifted) {
    cloned.visible = true;
    cloned.detected = true;
    cloned.spotted = true;
    cloned.hidden = false;
    cloned.fogHidden = false;
    cloned.fowHidden = false;
    cloned.intelLevel = "identified";
    cloned.revealedByReplay = true;
    cloned.wasHiddenInBattle = hiddenInBattle;
  } else {
    cloned.revealedByReplay = false;
    cloned.wasHiddenInBattle = hiddenInBattle;
  }

  cloned.sideGroup = sideGroup;
  if (position && !cloned.position) cloned.position = position;
  if (!Array.isArray(cloned.route)) cloned.route = route;
  cloned.tcccSummary = tcccSummary;
  return cloned;
}

function normalizeSnapshotItem(item, fallbackTurn) {
  if (!isObjectLike(item) || Array.isArray(item)) {
    throw new Error("Некорректный снимок хода: ожидался объект.");
  }
  if (isObjectLike(item.state) && !Array.isArray(item.state)) {
    const turn = normalizeTurn(item.turn) ?? normalizeTurn(item.state.turn) ?? fallbackTurn;
    const state = deepClone(item.state);
    if (normalizeTurn(state.turn) === null) state.turn = turn;
    const counts = countSideReadiness(state);
    return {
      turn,
      simTime: item.simTime !== undefined ? deepClone(item.simTime) : (state.simTime ?? state.simTimeMin ?? state.clock ?? null),
      zsuReady: Number.isFinite(item.zsuReady) ? item.zsuReady : counts.zsu.ready,
      rfReady: Number.isFinite(item.rfReady) ? item.rfReady : counts.rf.ready,
      summary: typeof item.summary === "string" ? item.summary : "",
      eventsCount: Number.isFinite(item.eventsCount) ? item.eventsCount : extractTurnEvents(state, turn).length,
      recordedAt: typeof item.recordedAt === "string" ? item.recordedAt : null,
      state,
    };
  }

  const state = deepClone(item);
  const turn = normalizeTurn(state.turn) ?? fallbackTurn;
  if (normalizeTurn(state.turn) === null) state.turn = turn;
  const counts = countSideReadiness(state);
  return {
    turn,
    simTime: state.simTime ?? state.simTimeMin ?? state.clock ?? null,
    zsuReady: counts.zsu.ready,
    rfReady: counts.rf.ready,
    summary: typeof state.summaryRu === "string" ? state.summaryRu : (typeof state.summary === "string" ? state.summary : ""),
    eventsCount: extractTurnEvents(state, turn).length,
    recordedAt: null,
    state,
  };
}

function validateRecordingObject(rec) {
  if (!isObjectLike(rec) || Array.isArray(rec)) {
    throw new Error("Запись боя повреждена: ожидался объект записи.");
  }
  if (rec.schema !== BATTLE_RECORDING_SCHEMA) {
    throw new Error(
      "Неподдерживаемая схема записи боя: \"" + String(rec.schema) + "\" (ожидалась \"" + BATTLE_RECORDING_SCHEMA + "\")."
    );
  }
  if (rec.version !== BATTLE_RECORDING_VERSION) {
    throw new Error(
      "Неподдерживаемая версия формата записи боя: \"" + String(rec.version) + "\" (ожидалась \"" + BATTLE_RECORDING_VERSION + "\")."
    );
  }
  if (rec.saveMode !== BATTLE_SAVE_MODE) {
    throw new Error(
      "Недопустимый режим сохранения \"" + String(rec.saveMode) + "\": разрешено только ручное сохранение (\"manual\")."
    );
  }
  if (!Array.isArray(rec.snapshots) || rec.snapshots.length === 0) {
    throw new Error("Запись боя повреждена: список ходов (snapshots) пуст или отсутствует.");
  }
  let prevTurn = -1;
  for (let i = 0; i < rec.snapshots.length; i += 1) {
    const snap = rec.snapshots[i];
    if (!isObjectLike(snap) || Array.isArray(snap)) {
      throw new Error("Запись боя повреждена: снимок №" + String(i + 1) + " не является объектом.");
    }
    const turn = normalizeTurn(snap.turn);
    if (turn === null) {
      throw new Error("Запись боя повреждена: у снимка №" + String(i + 1) + " некорректный номер хода.");
    }
    if (turn <= prevTurn) {
      throw new Error("Запись боя повреждена: номера ходов должны строго возрастать (" + String(prevTurn) + " -> " + String(turn) + ").");
    }
    if (!isObjectLike(snap.state) || Array.isArray(snap.state)) {
      throw new Error("Запись боя повреждена: у хода " + String(turn) + " отсутствует состояние боя.");
    }
    prevTurn = turn;
  }
  if (!isObjectLike(rec.meta) || Array.isArray(rec.meta)) {
    throw new Error("Запись боя повреждена: отсутствуют метаданные боя.");
  }
}

// ---------------------------------------------------------------------------
// 1. Ручное сохранение и загрузка записи боя (Блок 10.2)
// ---------------------------------------------------------------------------

/**
 * Вручную сохраняет запись боя (все ходы + метаданные) для последующего 2D-повтора.
 * Принимает:
 *  - объект истории из createHistoryStore() / createSaveHistory() (с полем snapshots или методом getSnapshots()),
 *  - массив снимков snapshots[] (или массив состояний),
 *  - одиночный объект состояния боя state.
 */
export function saveBattleRecording(historyOrState, meta = {}) {
  if (!isObjectLike(historyOrState)) {
    throw new Error("Невозможно сохранить бой: не переданы история ходов или состояние.");
  }
  const customMeta = isObjectLike(meta) && !Array.isArray(meta) ? deepClone(meta) : {};

  let rawSnapshots = null;
  let historyMeta = {};

  if (Array.isArray(historyOrState)) {
    rawSnapshots = historyOrState;
  } else if (typeof historyOrState.getSnapshots === "function") {
    rawSnapshots = historyOrState.getSnapshots();
    if (isObjectLike(historyOrState.meta)) historyMeta = deepClone(historyOrState.meta);
  } else if (Array.isArray(historyOrState.snapshots)) {
    rawSnapshots = historyOrState.snapshots;
    if (isObjectLike(historyOrState.meta)) historyMeta = deepClone(historyOrState.meta);
  } else {
    rawSnapshots = [historyOrState];
  }

  if (!Array.isArray(rawSnapshots) || rawSnapshots.length === 0) {
    throw new Error("Невозможно сохранить бой: отсутствуют снимки ходов.");
  }

  const byTurn = new Map();
  for (let i = 0; i < rawSnapshots.length; i += 1) {
    const normalized = normalizeSnapshotItem(rawSnapshots[i], i);
    byTurn.set(normalized.turn, normalized);
  }
  const snapshots = [...byTurn.values()].sort((a, b) => a.turn - b.turn);

  const firstState = snapshots[0].state;
  const lastState = snapshots[snapshots.length - 1].state;

  const sectorId =
    customMeta.sectorId ??
    historyMeta.sectorId ??
    lastState.sectorId ??
    lastState.flot?.sectorId ??
    null;

  const sectorNameRu =
    customMeta.sectorNameRu ??
    historyMeta.sectorNameRu ??
    lastState.sectorNameRu ??
    lastState.flot?.nameRu ??
    null;

  const titleRu =
    customMeta.titleRu ??
    customMeta.title ??
    historyMeta.titleRu ??
    historyMeta.title ??
    (sectorNameRu ? "Бой: " + sectorNameRu : "Сохранённый бой");

  const outcome =
    customMeta.outcome ??
    lastState.victory?.outcome ??
    lastState.victory?.winner ??
    lastState.outcome ??
    null;

  const statusRu =
    customMeta.statusRu ??
    deriveStatusRu(outcome, lastState);

  const score = deepClone(
    customMeta.score ??
      lastState.victory?.score ??
      lastState.score ??
      null
  );

  const seed =
    customMeta.seed !== undefined
      ? customMeta.seed
      : historyMeta.seed !== undefined
        ? historyMeta.seed
        : firstState.seed !== undefined
          ? firstState.seed
          : lastState.seed !== undefined
            ? lastState.seed
            : null;

  const savedAt =
    typeof customMeta.savedAt === "string" && customMeta.savedAt.trim() !== ""
      ? customMeta.savedAt
      : new Date().toISOString();

  const mergedMeta = {
    ...historyMeta,
    ...customMeta,
    saveMode: BATTLE_SAVE_MODE,
    titleRu,
    sectorId,
    sectorNameRu,
    savedAt,
    outcome,
    statusRu,
    score,
    totalTurns: snapshots.length,
    firstTurn: snapshots[0].turn,
    lastTurn: snapshots[snapshots.length - 1].turn,
    seed,
  };

  return {
    schema: BATTLE_RECORDING_SCHEMA,
    version: BATTLE_RECORDING_VERSION,
    saveMode: BATTLE_SAVE_MODE,
    meta: mergedMeta,
    snapshots,
  };
}

/**
 * Сериализует запись боя в детерминированный JSON.
 */
export function serializeBattleRecording(recording) {
  validateRecordingObject(recording);
  const encoded = encodeJsonValue(recording, new Set());
  return JSON.stringify(encoded, null, 2);
}

/**
 * Загружает и валидирует запись боя из JSON-строки или объекта.
 * Возвращает независимую глубокую копию без потери данных.
 */
export function loadBattleRecording(jsonOrObj) {
  let raw;
  if (typeof jsonOrObj === "string") {
    if (jsonOrObj.trim() === "") {
      throw new Error("Файл записи боя пуст.");
    }
    try {
      raw = JSON.parse(jsonOrObj);
    } catch (err) {
      throw new Error("Файл записи боя повреждён: некорректный JSON (" + (err?.message ?? "ошибка разбора") + ").");
    }
  } else if (isPlainObject(jsonOrObj)) {
    raw = jsonOrObj;
  } else {
    throw new Error("Ожидалась строка JSON или объект записи боя.");
  }

  const decoded = decodeJsonValue(raw);
  validateRecordingObject(decoded);

  return {
    schema: decoded.schema,
    version: decoded.version,
    saveMode: decoded.saveMode,
    meta: deepClone(decoded.meta),
    snapshots: decoded.snapshots.map((snap, i) => normalizeSnapshotItem(snap, i)),
  };
}

// ---------------------------------------------------------------------------
// 2. Контроллер 2D-повтора без тумана войны (Блок 10.3)
// ---------------------------------------------------------------------------

/**
 * Создаёт контроллер 2D-повтора сохранённого боя.
 * По умолчанию fogOfWarLifted: true — туман войны снят, видны все подразделения ЗСУ и РФ.
 */
export function createReplayController(recording, opts = {}) {
  validateRecordingObject(recording);
  const internalRecording = loadBattleRecording(recording);
  const snapshots = internalRecording.snapshots;
  const totalTurns = snapshots.length;

  let fogOfWarLifted = opts.fogOfWarLifted !== false;
  let playbackSpeed = 1;
  if (opts.playbackSpeed !== undefined) {
    if (!REPLAY_PLAYBACK_SPEEDS.includes(opts.playbackSpeed)) {
      throw new Error(
        "Недопустимая скорость воспроизведения: " + String(opts.playbackSpeed) + ". Допустимые значения: 1, 2 или 4."
      );
    }
    playbackSpeed = opts.playbackSpeed;
  }

  let currentIndex = 0;
  if (Number.isFinite(opts.initialIndex)) {
    currentIndex = Math.max(0, Math.min(totalTurns - 1, Math.floor(opts.initialIndex)));
  }
  let isPlaying = false;

  function clampIndex(idx) {
    if (!Number.isFinite(idx)) return currentIndex;
    return Math.max(0, Math.min(totalTurns - 1, Math.floor(idx)));
  }

  function buildFrame(idx) {
    const safeIdx = clampIndex(idx);
    const snap = snapshots[safeIdx];
    const state = deepClone(snap.state);

    const rawUnits = extractUnitsArray(state);
    const liftedUnits = rawUnits.map((u) => liftUnitForReplay(u, fogOfWarLifted));

    if (fogOfWarLifted) {
      state.fowEnabled = false;
      state.fogOfWarLifted = true;
      if (isObjectLike(state.fow)) {
        state.fow.enabled = false;
        state.fow.lifted = true;
      }
      if (Array.isArray(state.units)) {
        state.units = liftedUnits.map((u) => deepClone(u));
      } else if (state.units instanceof Map) {
        const nextMap = new Map();
        const keys = [...state.units.keys()];
        for (let i = 0; i < keys.length; i += 1) {
          nextMap.set(keys[i], deepClone(liftedUnits[i]));
        }
        state.units = nextMap;
      }
    }

    const unitsBySide = {
      zsu: liftedUnits.filter((u) => u.sideGroup === "zsu"),
      rf: liftedUnits.filter((u) => u.sideGroup === "rf"),
    };

    const events = extractTurnEvents(state, snap.turn);
    const fireEvents = events.filter(isFireEvent);
    const casualties = countSideReadiness(state);
    const fortifications = extractFortifications(state);
    const smoke = extractSmoke(state);
    const environment = extractEnvironment(state);

    const summaryRu =
      snap.summary ||
      (fireEvents.length > 0
        ? "Ход " + String(snap.turn) + ": огневых событий — " + String(fireEvents.length)
        : "Ход " + String(snap.turn) + ": обстановка без огневых контактов");

    return {
      index: safeIdx,
      turn: snap.turn,
      totalTurns,
      recordedAt: snap.recordedAt ?? null,
      simTime: deepClone(snap.simTime),
      summaryRu,
      fogOfWarLifted,
      fowEnabled: !fogOfWarLifted,
      units: liftedUnits,
      unitsBySide,
      events,
      fireEvents,
      casualties,
      fortifications,
      engineering: state.engineering ? deepClone(state.engineering) : null,
      smoke,
      environment,
      score: deepClone(state.victory?.score ?? state.score ?? internalRecording.meta.score ?? null),
      victory: state.victory ? deepClone(state.victory) : null,
      state,
    };
  }

  function getFrame(turnIndex) {
    const idx = turnIndex === undefined || turnIndex === null ? currentIndex : clampIndex(turnIndex);
    return buildFrame(idx);
  }

  function seekTurn(idx) {
    currentIndex = clampIndex(idx);
    if (currentIndex >= totalTurns - 1) isPlaying = false;
    return buildFrame(currentIndex);
  }

  function stepForward() {
    if (currentIndex < totalTurns - 1) {
      currentIndex += 1;
    }
    if (currentIndex >= totalTurns - 1) {
      isPlaying = false;
    }
    return buildFrame(currentIndex);
  }

  function stepBackward() {
    if (currentIndex > 0) {
      currentIndex -= 1;
    }
    return buildFrame(currentIndex);
  }

  function setPlaybackSpeed(speed) {
    if (!REPLAY_PLAYBACK_SPEEDS.includes(speed)) {
      throw new Error(
        "Недопустимая скорость воспроизведения: " + String(speed) + ". Допустимые значения: 1, 2 или 4."
      );
    }
    playbackSpeed = speed;
    return playbackSpeed;
  }

  function play() {
    isPlaying = totalTurns > 1 && currentIndex < totalTurns - 1;
    return getState();
  }

  function pause() {
    isPlaying = false;
    return getState();
  }

  function tickPlayback() {
    if (!isPlaying) return buildFrame(currentIndex);
    currentIndex = Math.min(totalTurns - 1, currentIndex + playbackSpeed);
    if (currentIndex >= totalTurns - 1) {
      isPlaying = false;
    }
    return buildFrame(currentIndex);
  }

  function setFogOfWarLifted(lifted) {
    fogOfWarLifted = Boolean(lifted);
    return fogOfWarLifted;
  }

  function getState() {
    return {
      currentIndex,
      currentTurn: snapshots[currentIndex].turn,
      totalTurns,
      isPlaying,
      playbackSpeed,
      fogOfWarLifted,
      meta: deepClone(internalRecording.meta),
    };
  }

  function getTimelineSummary() {
    return snapshots.map((snap, index) => {
      const events = extractTurnEvents(snap.state, snap.turn);
      const fireEvents = events.filter(isFireEvent);
      const casualtyEvents = events.filter(isCasualtyEvent);
      const readiness = countSideReadiness(snap.state);
      const totalCasualties =
        readiness.zsu.wounded + readiness.zsu.kia + readiness.rf.wounded + readiness.rf.kia;

      const keyEventsRu = [];
      for (const ev of events) {
        if (keyEventsRu.length >= 5) break;
        if (ev.textRu && (isFireEvent(ev) || isCasualtyEvent(ev) || ev.important === true)) {
          keyEventsRu.push(ev.textRu);
        }
      }
      if (keyEventsRu.length === 0 && snap.summary) {
        keyEventsRu.push(snap.summary);
      }

      const highlight =
        fireEvents.length > 0 ||
        casualtyEvents.length > 0 ||
        Boolean(snap.state?.victory);

      let labelRu;
      if (snap.summary) {
        labelRu = "Ход " + String(snap.turn) + " — " + snap.summary;
      } else if (fireEvents.length > 0) {
        labelRu = "Ход " + String(snap.turn) + " — Огневой контакт (" + String(fireEvents.length) + ")";
      } else if (index === 0) {
        labelRu = "Ход " + String(snap.turn) + " — Начальная обстановка";
      } else {
        labelRu = "Ход " + String(snap.turn) + " — Манёвр и разведка";
      }

      return {
        index,
        turn: snap.turn,
        labelRu,
        eventsCount: events.length,
        fireEventsCount: fireEvents.length,
        casualtiesCount: totalCasualties,
        zsuReady: readiness.zsu.ready,
        rfReady: readiness.rf.ready,
        keyEventsRu,
        highlight,
      };
    });
  }

  return {
    getFrame,
    seekTurn,
    stepForward,
    stepBackward,
    setPlaybackSpeed,
    play,
    pause,
    tickPlayback,
    setFogOfWarLifted,
    getState,
    getTimelineSummary,
  };
}
