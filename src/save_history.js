/**
 * src/save_history.js — сохранение и загрузка партии с полной историей ходов.
 *
 * Чистое ядро без DOM и без глобального браузерного хранилища: хранилище передаётся снаружи.
 * Базовый снимок хранится целиком, последующие ходы — в виде компактных дельт (src/save_compact.js).
 * Откат без обрезки позволяет просматривать прошлые ходы, а новый ход с откатанной позиции
 * чисто отрезает «хвост» будущих ходов (ветвление).
 */

import {
  COMPACT_FORMAT_VERSION,
  NO_CHANGE,
  fastClone,
  hydrateStateIntelViews,
  computeDelta,
  applyDeltaInPlace,
  deduplicateBaseState,
  restoreBaseStateRefs,
  stringifyCompactChunks,
  decodeJsonInPlace,
  createAutosaveScheduler,
} from "./save_compact.js";

import { sanitizeHigherHqState } from "./higher_hq_reserves.js";

export { createAutosaveScheduler };

export const SAVE_HISTORY_SCHEMA_VERSION = "frago-mgrs-save/v1";
export const DEFAULT_STORAGE_KEY = "frago_mgrs_save_history_v1";

const EPOCH_ISO = "1970-01-01T00:00:00.000Z";

// Кэш последнего развёрнутого состояния для каждого хранилища (не попадает в сериализацию).
const tailStateCache = new WeakMap();

/** Глубокая независимая копия значения. */
export function deepClone(value) {
  return fastClone(value);
}

// ---------------------------------------------------------------------------
// Вспомогательные функции анализа состояния
// ---------------------------------------------------------------------------

function isPlainObject(v) {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

function isObjectLike(v) {
  return v !== null && typeof v === "object";
}

function nowIso() {
  return new Date().toISOString();
}

function normalizeTurn(value) {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return value;
  return null;
}

const ZSU_SIDES = new Set(["zsu", "ua", "ukr", "ukraine", "blue", "friendly", "всу", "зсу"]);
const RF_SIDES = new Set(["rf", "rus", "russia", "red", "hostile", "рф"]);

function sideGroup(side) {
  if (side === null || side === undefined) return null;
  const s = String(side).trim().toLowerCase();
  if (ZSU_SIDES.has(s)) return "zsu";
  if (RF_SIDES.has(s)) return "rf";
  return null;
}

/** Боеспособен ли отдельный боец (жив, в сознании, не выведен из строя тяжёлым ранением). */
export function isSoldierCombatReady(s) {
  if (!isObjectLike(s)) return false;
  if (s.alive === false || s.dead === true || s.isDead === true) return false;
  const st = isObjectLike(s.statuses) ? s.statuses : {};
  const casualty = st.casualtyStatus ?? s.casualtyStatus;
  const consciousness = st.consciousness ?? s.consciousness;
  if (casualty === "dead" || consciousness === "dead") return false;
  if (consciousness === "unconscious") return false;
  if (casualty === "wounded_incapacitated" || casualty === "incapacitated" || casualty === "kia") return false;
  const level = st.woundLevel ?? s.woundLevel ?? s.wound;
  if (level === "severe") return false;
  if (s.combatReady === false) return false;
  return true;
}

function isUnitReady(u) {
  if (!isObjectLike(u)) return false;
  if (u.destroyed === true || u.alive === false || u.dead === true) return false;
  if (typeof u.status === "string" && ["destroyed", "dead", "routed", "surrendered"].includes(u.status)) return false;
  if (typeof u.strength === "number" && u.strength <= 0) return false;
  return true;
}

function countReady(state) {
  const counts = { zsu: 0, rf: 0 };
  if (!isObjectLike(state)) return counts;
  const seen = new Set();
  const addSoldier = (s, fallbackSide) => {
    if (!isObjectLike(s) || seen.has(s)) return;
    seen.add(s);
    const grp = sideGroup(s.side ?? fallbackSide);
    if (grp && isSoldierCombatReady(s)) counts[grp] += 1;
  };

  const units = Array.isArray(state.units)
    ? state.units
    : isObjectLike(state.units) && state.units instanceof Map
      ? [...state.units.values()]
      : null;

  if (units) {
    for (const u of units) {
      if (!isObjectLike(u)) continue;
      if (Array.isArray(u.soldiers)) {
        for (const s of u.soldiers) addSoldier(s, u.side);
        if (isObjectLike(u.medic) && !u.soldiers.includes(u.medic)) addSoldier(u.medic, u.side);
      } else if (Array.isArray(u.crew)) {
        for (const s of u.crew) addSoldier(s, u.side);
      } else {
        const grp = sideGroup(u.side);
        if (grp && isUnitReady(u)) counts[grp] += 1;
      }
    }
    return counts;
  }

  const soldiers = Array.isArray(state.soldiers) ? state.soldiers : null;
  if (soldiers) for (const s of soldiers) addSoldier(s, state.side);
  return counts;
}

function eventsCountOf(state) {
  if (!isObjectLike(state)) return 0;
  for (const key of ["combatLog", "logEntries", "events", "log", "battleLog", "journal"]) {
    const v = state[key];
    if (Array.isArray(v)) return v.length;
  }
  return 0;
}

function simTimeOf(state) {
  if (!isObjectLike(state)) return null;
  for (const key of ["simTime", "clock", "time", "simTimeSec", "elapsedSec"]) {
    if (state[key] !== undefined && state[key] !== null) return deepClone(state[key]);
  }
  return null;
}

function summaryText(summary) {
  if (summary === null || summary === undefined) return "";
  if (typeof summary === "string") return summary;
  if (isObjectLike(summary) && typeof summary.text === "string") return summary.text;
  if (isObjectLike(summary) && typeof summary.summary === "string") return summary.summary;
  return String(summary);
}

function makeFullSnapshot(turn, state, summary, recordedAt) {
  const ready = countReady(state);
  return {
    turn,
    simTime: simTimeOf(state),
    zsuReady: ready.zsu,
    rfReady: ready.rf,
    summary: summaryText(summary),
    eventsCount: eventsCountOf(state),
    recordedAt,
    state,
  };
}

function hasOwnStateData(snap) {
  if (!snap || typeof snap !== "object") return false;
  const desc = Object.getOwnPropertyDescriptor(snap, "state");
  return Boolean(desc && "value" in desc && isObjectLike(desc.value));
}

function reconstructStateAt(store, targetIdx) {
  const snaps = store.snapshots;
  if (targetIdx < 0 || targetIdx >= snaps.length) {
    throw new Error("Индекс снимка вне диапазона истории.");
  }
  const baseSnap = snaps[0];
  if (!baseSnap || !isObjectLike(baseSnap.state)) {
    throw new Error("Базовый снимок истории повреждён.");
  }
  let acc = deepClone(baseSnap.state);
  for (let i = 1; i <= targetIdx; i += 1) {
    const s = snaps[i];
    if (hasOwnStateData(s)) {
      acc = deepClone(s.state);
    } else if (s._materialized !== undefined) {
      acc = deepClone(s._materialized);
    } else if (s._delta !== undefined) {
      acc = applyDeltaInPlace(acc, s._delta);
    }
  }
  return hydrateStateIntelViews(acc);
}

function makeDeltaSnapshot(store, turn, state, delta, summary, recordedAt) {
  const ready = countReady(state);
  const snap = {
    turn,
    simTime: simTimeOf(state),
    zsuReady: ready.zsu,
    rfReady: ready.rf,
    summary: summaryText(summary),
    eventsCount: eventsCountOf(state),
    recordedAt,
  };
  Object.defineProperty(snap, "_delta", {
    value: delta === NO_CHANGE ? {} : delta,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(snap, "_materialized", {
    value: undefined,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(snap, "state", {
    enumerable: true,
    configurable: true,
    get() {
      if (snap._materialized === undefined) {
        const idx = store.snapshots.indexOf(snap);
        if (idx >= 0) snap._materialized = reconstructStateAt(store, idx);
      }
      return snap._materialized;
    },
    set(val) {
      snap._materialized = val;
    },
  });
  return snap;
}

function publicEntry(snap, currentTurn) {
  return {
    turn: snap.turn,
    simTime: deepClone(snap.simTime),
    zsuReady: snap.zsuReady,
    rfReady: snap.rfReady,
    summary: snap.summary,
    eventsCount: snap.eventsCount,
    recordedAt: snap.recordedAt,
    isCurrent: snap.turn === currentTurn,
  };
}

// ---------------------------------------------------------------------------
// Проверка хранилища истории
// ---------------------------------------------------------------------------

function assertStore(store) {
  if (!isObjectLike(store) || Array.isArray(store)) {
    throw new Error("Хранилище истории не задано или имеет неверный тип.");
  }
  if (store.schemaVersion !== SAVE_HISTORY_SCHEMA_VERSION) {
    throw new Error(`Хранилище истории имеет неверную версию схемы: ожидалась "${SAVE_HISTORY_SCHEMA_VERSION}".`);
  }
  if (!Array.isArray(store.snapshots) || store.snapshots.length === 0) {
    throw new Error("Хранилище истории повреждено: отсутствует список снимков ходов.");
  }
  return store;
}

function findSnapshotIndex(store, turn) {
  return store.snapshots.findIndex((s) => s && s.turn === turn);
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

/**
 * Создаёт хранилище истории с начальным снимком (ход initialState.turn ?? 0).
 */
export function createHistoryStore(initialState, meta = {}) {
  if (!isObjectLike(initialState)) {
    throw new Error("Начальное состояние партии не задано или имеет неверный тип.");
  }
  const m = isObjectLike(meta) ? meta : {};
  const createdAt = typeof m.createdAt === "string" && m.createdAt ? m.createdAt : nowIso();
  const turn = normalizeTurn(initialState.turn) ?? 0;
  const state = sanitizeHigherHqState(deepClone(initialState));
  const snap = makeFullSnapshot(turn, state, m.summary ?? "", createdAt);
  const seed = m.seed !== undefined ? m.seed : (initialState.seed !== undefined ? initialState.seed : null);
  const store = {
    schemaVersion: SAVE_HISTORY_SCHEMA_VERSION,
    meta: {
      seed,
      createdAt,
      updatedAt: typeof m.updatedAt === "string" && m.updatedAt ? m.updatedAt : createdAt,
      ...deepClone(m),
    },
    snapshots: [snap],
    currentTurn: turn,
  };
  tailStateCache.set(store, { idx: 0, turn, state });
  return store;
}

function getPreviousStateForDelta(store, prevIdx) {
  const cached = tailStateCache.get(store);
  const prevSnap = store.snapshots[prevIdx];
  if (cached && cached.idx === prevIdx && cached.turn === prevSnap.turn && !hasOwnStateData(prevSnap) && prevSnap._materialized === undefined) {
    return cached.state;
  }
  return reconstructStateAt(store, prevIdx);
}

/**
 * Записывает снимок состояния хода. Возвращает краткую запись хода (копию).
 */
export function recordTurnSnapshot(store, state, summary = "") {
  assertStore(store);
  if (!isObjectLike(state)) {
    throw new Error("Состояние хода не задано или имеет неверный тип.");
  }

  let turn;
  if (state.turn === undefined || state.turn === null) {
    turn = (normalizeTurn(store.currentTurn) ?? 0) + 1;
  } else {
    turn = normalizeTurn(state.turn);
    if (turn === null) {
      throw new Error(`Номер хода должен быть целым числом >= 0, получено: ${String(state.turn)}.`);
    }
  }

  // Ветвление: если мы откатились назад без обрезки и делаем новый ход — отрезаем хвост.
  const cursor = normalizeTurn(store.currentTurn);
  if (cursor !== null) {
    store.snapshots = store.snapshots.filter((s) => s.turn <= cursor);
  }

  const cloned = sanitizeHigherHqState(deepClone(state));
  if (cloned.turn === undefined || cloned.turn === null) cloned.turn = turn;
  const recordedAt = nowIso();

  const sameIdx = findSnapshotIndex(store, turn);
  let snap;
  if (sameIdx === 0) {
    // Перезапись самого первого снимка — он остаётся полным базовым снимком.
    snap = makeFullSnapshot(turn, cloned, summary, recordedAt);
    store.snapshots = [snap];
    tailStateCache.set(store, { idx: 0, turn, state: cloned });
  } else if (sameIdx > 0) {
    store.snapshots = store.snapshots.filter((s) => s.turn < turn);
    const prevIdx = store.snapshots.length - 1;
    const prevState = getPreviousStateForDelta(store, prevIdx);
    const delta = computeDelta(prevState, cloned);
    snap = makeDeltaSnapshot(store, turn, cloned, delta, summary, recordedAt);
    store.snapshots.push(snap);
    tailStateCache.set(store, { idx: store.snapshots.length - 1, turn, state: cloned });
  } else {
    const insertAt = store.snapshots.findIndex((s) => s.turn > turn);
    if (insertAt === 0) {
      snap = makeFullSnapshot(turn, cloned, summary, recordedAt);
      store.snapshots = [snap];
      tailStateCache.set(store, { idx: 0, turn, state: cloned });
    } else {
      if (insertAt !== -1) store.snapshots = store.snapshots.slice(0, insertAt);
      const prevIdx = store.snapshots.length - 1;
      const prevState = getPreviousStateForDelta(store, prevIdx);
      const delta = computeDelta(prevState, cloned);
      snap = makeDeltaSnapshot(store, turn, cloned, delta, summary, recordedAt);
      store.snapshots.push(snap);
      tailStateCache.set(store, { idx: store.snapshots.length - 1, turn, state: cloned });
    }
  }

  store.currentTurn = turn;
  if (!isObjectLike(store.meta)) store.meta = {};
  store.meta.updatedAt = recordedAt;
  return publicEntry(snap, store.currentTurn);
}

/**
 * Краткий список ходов для HUD (копии, без состояния).
 */
export function listTurns(store) {
  assertStore(store);
  return store.snapshots.map((snap) => ({
    turn: snap.turn,
    simTime: deepClone(snap.simTime),
    zsuReady: snap.zsuReady,
    rfReady: snap.rfReady,
    summary: snap.summary,
    eventsCount: snap.eventsCount,
    isCurrent: snap.turn === store.currentTurn,
  }));
}

/**
 * Возвращает независимую глубокую копию состояния выбранного хода
 * (с гидрацией проекций разведки intelViews).
 */
export function rewindToTurn(store, turnNumber, { truncateFuture = false } = {}) {
  assertStore(store);
  const turn = normalizeTurn(turnNumber);
  const idx = turn === null ? -1 : findSnapshotIndex(store, turn);
  if (idx < 0) {
    throw new Error(`Ход ${String(turnNumber)} не найден в истории партии.`);
  }
  if (truncateFuture === true) {
    store.snapshots = store.snapshots.filter((s) => s.turn <= turn);
  }
  store.currentTurn = turn;
  return sanitizeHigherHqState(reconstructStateAt(store, idx));
}

const HIGHER_HQ_SAVE_MARKERS = /"(?:brigadeEngineerSupport|higherHqTemplateId|higherHqSupport|engineeringSupport|higher_fire_salvo|higher_recon|higher_engineering)"/;
const higherHqSaveText = (v) => JSON.stringify(v, (k, x) => typeof x === "bigint" ? String(x) : x);

/** Перестраивает историю только тогда, когда в ней остались средства старшего начальника. */
function cleanHigherHqHistory(store) {
  const markers = store.snapshots.some((snap) =>
    HIGHER_HQ_SAVE_MARKERS.test(higherHqSaveText(snap.state ?? snap._materialized ?? snap.delta ?? snap._delta ?? {}) ?? ""));
  if (!markers) return store;
  const original = [];
  let changed = false;
  for (let i = 0; i < store.snapshots.length; i++) {
    const st = reconstructStateAt(store, i);
    const before = higherHqSaveText(st);
    sanitizeHigherHqState(st);
    if (before !== higherHqSaveText(st)) changed = true;
    original.push(st);
  }
  if (!changed) return store;
  let previous = null;
  const snapshots = store.snapshots.map((snap, i) => {
    const st = original[i];
    const next = i === 0
      ? makeFullSnapshot(snap.turn, st, snap.summary ?? "", snap.recordedAt)
      : makeDeltaSnapshot(store, snap.turn, st, computeDelta(previous, st), snap.summary ?? "", snap.recordedAt);
    previous = st;
    return next;
  });
  store.snapshots = snapshots;
  const last = snapshots.length - 1;
  tailStateCache.set(store, { idx: last, turn: snapshots[last].turn, state: original[last] });
  return store;
}

function buildCompactExportPayload(store) {
  cleanHigherHqHistory(store);
  const snaps = store.snapshots;
  const outSnaps = new Array(snaps.length);
  const baseSnap = snaps[0];
  const baseState = baseSnap.state;
  outSnaps[0] = {
    turn: baseSnap.turn,
    simTime: baseSnap.simTime,
    zsuReady: baseSnap.zsuReady,
    rfReady: baseSnap.rfReady,
    summary: baseSnap.summary,
    eventsCount: baseSnap.eventsCount,
    recordedAt: baseSnap.recordedAt,
    state: deduplicateBaseState(baseState),
  };

  // Если ни один из последующих снимков не был материализован/заменён снаружи,
  // просто отдаём уже готовые дельты без повторного обхода состояний.
  let runningPrev = null;
  const ensureRunningPrev = (upToIdx) => {
    if (runningPrev === null) {
      runningPrev = reconstructStateAt(store, upToIdx);
    }
    return runningPrev;
  };

  for (let i = 1; i < snaps.length; i += 1) {
    const s = snaps[i];
    let delta;
    if (hasOwnStateData(s) || s._materialized !== undefined) {
      const liveState = hasOwnStateData(s) ? s.state : s._materialized;
      const prev = ensureRunningPrev(i - 1);
      const d = computeDelta(prev, liveState);
      delta = d === NO_CHANGE ? {} : d;
      runningPrev = deepClone(liveState);
    } else {
      delta = s._delta !== undefined ? s._delta : {};
      if (runningPrev !== null) {
        runningPrev = applyDeltaInPlace(runningPrev, delta);
      }
    }
    outSnaps[i] = {
      turn: s.turn,
      simTime: s.simTime,
      zsuReady: s.zsuReady,
      rfReady: s.rfReady,
      summary: s.summary,
      eventsCount: s.eventsCount,
      recordedAt: s.recordedAt,
      delta,
    };
  }

  return {
    schemaVersion: SAVE_HISTORY_SCHEMA_VERSION,
    format: COMPACT_FORMAT_VERSION,
    meta: store.meta ?? {},
    currentTurn: store.currentTurn,
    snapshots: outSnaps,
  };
}

/**
 * Сериализует хранилище истории в массив чанков компактного JSON (без отступов).
 */
export function exportSaveJsonChunks(store) {
  assertStore(store);
  const payload = buildCompactExportPayload(store);
  return stringifyCompactChunks(payload);
}

/**
 * Сериализует хранилище истории в компактный JSON (без отступов, сборка чанками).
 */
export function exportSaveJson(store) {
  return exportSaveJsonChunks(store).join("");
}

/**
 * Разбирает и строго проверяет JSON сохранения (поддерживает и компактный дельта-формат,
 * и старый формат с полными снимками). Возвращает новое независимое хранилище.
 */
export function importSaveJson(jsonText) {
  if (typeof jsonText !== "string" || jsonText.trim() === "") {
    throw new Error("Файл сохранения пуст или не является текстом JSON.");
  }
  let raw;
  try {
    raw = JSON.parse(jsonText);
  } catch (e) {
    throw new Error(`Файл сохранения повреждён: некорректный JSON (${e && e.message ? e.message : "ошибка разбора"}).`);
  }
  if (!isPlainObject(raw)) {
    throw new Error("Файл сохранения повреждён: ожидался объект JSON с историей партии.");
  }
  if (raw.schemaVersion === undefined || raw.schemaVersion === null) {
    throw new Error(`В файле сохранения не указана версия схемы (ожидалась "${SAVE_HISTORY_SCHEMA_VERSION}").`);
  }
  if (raw.schemaVersion !== SAVE_HISTORY_SCHEMA_VERSION) {
    throw new Error(`Чужая или неподдерживаемая версия схемы сохранения: "${String(raw.schemaVersion)}" (ожидалась "${SAVE_HISTORY_SCHEMA_VERSION}").`);
  }
  if (!Array.isArray(raw.snapshots) || raw.snapshots.length === 0) {
    throw new Error("Файл сохранения повреждён: список снимков ходов пуст или отсутствует.");
  }

  const isCompact = raw.format === COMPACT_FORMAT_VERSION;
  const data = decodeJsonInPlace(raw);

  const store = {
    schemaVersion: SAVE_HISTORY_SCHEMA_VERSION,
    meta: null,
    snapshots: [],
    currentTurn: 0,
  };

  let prevTurn = -1;
  let runningState = null;

  for (let i = 0; i < data.snapshots.length; i += 1) {
    const snap = data.snapshots[i];
    if (!isPlainObject(snap)) {
      throw new Error(`Файл сохранения повреждён: снимок №${i + 1} не является объектом.`);
    }
    const turn = normalizeTurn(snap.turn);
    if (turn === null) {
      throw new Error(`Файл сохранения повреждён: у снимка №${i + 1} неверный номер хода (${String(snap.turn)}).`);
    }
    if (turn === prevTurn) {
      throw new Error(`Файл сохранения повреждён: номер хода ${turn} повторяется.`);
    }
    if (turn < prevTurn) {
      throw new Error(`Файл сохранения повреждён: номера ходов не возрастают (${prevTurn} → ${turn}).`);
    }
    prevTurn = turn;
    const recordedAt = typeof snap.recordedAt === "string" ? snap.recordedAt : null;

    if (i === 0) {
      if (!isObjectLike(snap.state) || Array.isArray(snap.state)) {
        throw new Error(`Файл сохранения повреждён: у хода ${turn} отсутствует состояние.`);
      }
      const baseState = hydrateStateIntelViews(restoreBaseStateRefs(snap.state));
      const fullSnap = makeFullSnapshot(turn, baseState, snap.summary ?? "", recordedAt);
      store.snapshots.push(fullSnap);
      runningState = deepClone(baseState);
    } else if (isCompact && isObjectLike(snap.delta) && !Array.isArray(snap.delta)) {
      const delta = snap.delta;
      runningState = hydrateStateIntelViews(applyDeltaInPlace(runningState, delta));
      const dSnap = makeDeltaSnapshot(store, turn, runningState, delta, snap.summary ?? "", recordedAt);
      store.snapshots.push(dSnap);
    } else if (isObjectLike(snap.state) && !Array.isArray(snap.state)) {
      const fullState = hydrateStateIntelViews(snap.state);
      const delta = computeDelta(runningState, fullState);
      const dSnap = makeDeltaSnapshot(store, turn, fullState, delta, snap.summary ?? "", recordedAt);
      store.snapshots.push(dSnap);
      runningState = deepClone(fullState);
    } else {
      throw new Error(`Файл сохранения повреждён: у хода ${turn} отсутствует состояние.`);
    }
  }

  let currentTurn;
  if (data.currentTurn === undefined || data.currentTurn === null) {
    currentTurn = store.snapshots[store.snapshots.length - 1].turn;
  } else {
    currentTurn = normalizeTurn(data.currentTurn);
    if (currentTurn === null || !store.snapshots.some((s) => s.turn === currentTurn)) {
      throw new Error(`Файл сохранения повреждён: текущий ход ${String(data.currentTurn)} отсутствует в истории.`);
    }
  }

  let meta;
  if (data.meta === undefined || data.meta === null) {
    meta = { seed: null, createdAt: EPOCH_ISO, updatedAt: EPOCH_ISO };
  } else if (isPlainObject(data.meta)) {
    meta = deepClone(data.meta);
    if (meta.seed === undefined) meta.seed = null;
    if (typeof meta.createdAt !== "string") meta.createdAt = EPOCH_ISO;
    if (typeof meta.updatedAt !== "string") meta.updatedAt = meta.createdAt;
  } else {
    throw new Error("Файл сохранения повреждён: метаданные имеют неверный тип.");
  }

  store.meta = meta;
  store.currentTurn = currentTurn;
  tailStateCache.set(store, {
    idx: store.snapshots.length - 1,
    turn: store.snapshots[store.snapshots.length - 1].turn,
    state: runningState,
  });
  return cleanHigherHqHistory(store);
}

function isQuotaError(err) {
  if (!err) return false;
  if (err.name === "QuotaExceededError" || err.name === "NS_ERROR_DOM_QUOTA_REACHED") return true;
  if (err.code === 22 || err.code === 1014) return true;
  const msg = String(err.message || "");
  return /quota|квот/i.test(msg);
}

/**
 * Автосохранение в переданное хранилище (интерфейс Storage). Не бросает исключений.
 * При превышении квоты пытается сохранить только состояние текущего хода.
 */
export function saveToStorage(store, storage, key = DEFAULT_STORAGE_KEY) {
  try {
    if (!storage || typeof storage.setItem !== "function") {
      return { ok: false, error: "Хранилище недоступно: не передан объект с методом setItem." };
    }
    const json = exportSaveJson(store);
    try {
      storage.setItem(key, json);
      const bytes = new TextEncoder().encode(json).length;
      return { ok: true, key, bytes };
    } catch (writeErr) {
      if (isQuotaError(writeErr) && Array.isArray(store.snapshots) && store.snapshots.length > 1) {
        try {
          const latestState = rewindToTurn(store, store.currentTurn);
          const curIdx = findSnapshotIndex(store, store.currentTurn);
          const curSnap = curIdx >= 0 ? store.snapshots[curIdx] : null;
          const latestStore = createHistoryStore(latestState, {
            ...(store.meta || {}),
            summary: curSnap ? curSnap.summary : "",
          });
          const smallJson = exportSaveJson(latestStore);
          storage.setItem(key, smallJson);
          const bytes = new TextEncoder().encode(smallJson).length;
          return {
            ok: true,
            key,
            bytes,
            trimmedToLatest: true,
            warning: "Превышена квота хранилища: сохранено только состояние текущего хода.",
          };
        } catch (fallbackErr) {
          return {
            ok: false,
            error: `Не удалось сохранить партию: ${fallbackErr && fallbackErr.message ? fallbackErr.message : String(fallbackErr)}`,
          };
        }
      }
      throw writeErr;
    }
  } catch (e) {
    return { ok: false, error: `Не удалось сохранить партию: ${e && e.message ? e.message : String(e)}` };
  }
}

/**
 * Загрузка автосохранения из переданного хранилища. Не бросает исключений.
 */
export function loadFromStorage(storage, key = DEFAULT_STORAGE_KEY) {
  if (!storage || typeof storage.getItem !== "function") {
    return { ok: false, empty: true, store: null, error: null };
  }
  let raw;
  try {
    raw = storage.getItem(key);
  } catch (e) {
    return { ok: false, empty: false, store: null, error: `Не удалось прочитать сохранение: ${e && e.message ? e.message : String(e)}` };
  }
  if (raw === null || raw === undefined || raw === "") {
    return { ok: false, empty: true, store: null, error: null };
  }
  if (typeof raw !== "string") {
    return { ok: false, empty: false, store: null, error: "Сохранённое значение не является строкой JSON." };
  }
  try {
    const store = importSaveJson(raw);
    return { ok: true, empty: false, store, error: null };
  } catch (e) {
    return { ok: false, empty: false, store: null, error: e && e.message ? e.message : String(e) };
  }
}
