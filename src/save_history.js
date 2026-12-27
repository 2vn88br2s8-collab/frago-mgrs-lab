/**
 * src/save_history.js — сохранение и загрузка партии с полной историей ходов.
 *
 * Чистое ядро без DOM и без глобального браузерного хранилища: хранилище передаётся снаружи.
 * Снимки ходов иммутабельны (глубокие копии на запись и на чтение), откат без
 * обрезки позволяет просматривать прошлые ходы, а новый ход с откатанной позиции
 * чисто отрезает «хвост» будущих ходов (ветвление).
 */

import { DeterministicRng, createRng } from "./rng.js";

export const SAVE_HISTORY_SCHEMA_VERSION = "frago-mgrs-save/v1";
export const DEFAULT_STORAGE_KEY = "frago_mgrs_save_history_v1";

const TYPE_KEY = "__fragoSaveType";
const EPOCH_ISO = "1970-01-01T00:00:00.000Z";

// ---------------------------------------------------------------------------
// Глубокое клонирование (Map / Set / Date / экземпляры классов / циклы)
// ---------------------------------------------------------------------------

function cloneValue(value, seen) {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);

  if (value instanceof Date) {
    const d = new Date(value.getTime());
    seen.set(value, d);
    return d;
  }
  if (!Array.isArray(value) && isRngLike(value)) {
    const r = reviveRng(value);
    seen.set(value, r);
    return r;
  }
  if (value instanceof Map) {
    const m = new Map();
    seen.set(value, m);
    for (const [k, v] of value) m.set(cloneValue(k, seen), cloneValue(v, seen));
    return m;
  }
  if (value instanceof Set) {
    const s = new Set();
    seen.set(value, s);
    for (const v of value) s.add(cloneValue(v, seen));
    return s;
  }
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    const t = new value.constructor(value);
    seen.set(value, t);
    return t;
  }
  if (value instanceof ArrayBuffer) {
    const b = value.slice(0);
    seen.set(value, b);
    return b;
  }
  if (Array.isArray(value)) {
    const arr = [];
    seen.set(value, arr);
    for (const v of value) arr.push(cloneValue(v, seen));
    // Разреженные/дополнительные свойства массива
    for (const k of Object.keys(value)) {
      if (!/^\d+$/.test(k)) arr[k] = cloneValue(value[k], seen);
    }
    return arr;
  }

  const proto = Object.getPrototypeOf(value);
  const out = proto === null || proto === Object.prototype ? {} : Object.create(proto);
  seen.set(value, out);
  for (const k of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, k);
    if (!desc) continue;
    if ("value" in desc) {
      Object.defineProperty(out, k, {
        value: cloneValue(desc.value, seen),
        writable: desc.writable,
        enumerable: desc.enumerable,
        configurable: desc.configurable,
      });
    } else {
      Object.defineProperty(out, k, desc);
    }
  }
  return out;
}

/** Глубокая независимая копия значения. */
export function deepClone(value) {
  return cloneValue(value, new Map());
}

// ---------------------------------------------------------------------------
// JSON-кодирование Map / Set / Date / ГПСЧ
// ---------------------------------------------------------------------------

function isRngLike(v) {
  if (v instanceof DeterministicRng) return true;
  if (typeof v._state !== "number" || typeof v._seed !== "number") return false;
  const proto = Object.getPrototypeOf(v);
  if (proto && proto.constructor && proto.constructor.name === "DeterministicRng") return true;
  // structuredClone() снимает прототип: остаётся простой объект {_seed, _state, _calls}.
  if (proto === Object.prototype || proto === null) {
    const keys = Object.keys(v);
    return keys.length > 0 && keys.every((k) => k === "_seed" || k === "_state" || k === "_calls") && typeof v._calls === "number";
  }
  return false;
}

function reviveRng(v) {
  return createRng(v._seed, v._state, v._calls ?? 0);
}

function encodeForJson(value, stack) {
  if (value === null || typeof value !== "object") return value;
  if (stack.has(value)) throw new Error("Сохранение невозможно: в состоянии есть циклическая ссылка.");
  stack.add(value);
  try {
    if (value instanceof Date) return { [TYPE_KEY]: "Date", value: value.toISOString() };
    if (isRngLike(value)) {
      const st = typeof value.getState === "function"
        ? value.getState()
        : { seed: value._seed, state: value._state, calls: value._calls };
      return { [TYPE_KEY]: "DeterministicRng", seed: st.seed, state: st.state, calls: st.calls };
    }
    if (value instanceof Map) {
      return { [TYPE_KEY]: "Map", entries: [...value.entries()].map(([k, v]) => [encodeForJson(k, stack), encodeForJson(v, stack)]) };
    }
    if (value instanceof Set) {
      return { [TYPE_KEY]: "Set", values: [...value.values()].map((v) => encodeForJson(v, stack)) };
    }
    if (Array.isArray(value)) return value.map((v) => encodeForJson(v, stack));
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
    const out = {};
    for (const k of Object.keys(value)) {
      const v = value[k];
      if (typeof v === "function" || typeof v === "symbol" || v === undefined) continue;
      Object.defineProperty(out, k, { value: encodeForJson(v, stack), enumerable: true, writable: true, configurable: true });
    }
    return out;
  } finally {
    stack.delete(value);
  }
}

function decodeFromJson(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(decodeFromJson);
  const tag = value[TYPE_KEY];
  if (tag === "Map" && Array.isArray(value.entries)) {
    return new Map(value.entries.map(([k, v]) => [decodeFromJson(k), decodeFromJson(v)]));
  }
  if (tag === "Set" && Array.isArray(value.values)) {
    return new Set(value.values.map(decodeFromJson));
  }
  if (tag === "Date") return new Date(value.value);
  if (tag === "DeterministicRng") {
    return createRng(value.seed ?? 1, value.state, value.calls ?? 0);
  }
  if (tag === undefined && isRngLike(value)) return reviveRng(value);
  const out = {};
  for (const k of Object.keys(value)) {
    Object.defineProperty(out, k, { value: decodeFromJson(value[k]), enumerable: true, writable: true, configurable: true });
  }
  return out;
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

function makeSnapshot(turn, state, summary, recordedAt) {
  return {
    turn,
    simTime: simTimeOf(state),
    zsuReady: countReady(state).zsu,
    rfReady: countReady(state).rf,
    summary: summaryText(summary),
    eventsCount: eventsCountOf(state),
    recordedAt,
    state,
  };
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
  const state = deepClone(initialState);
  const snap = makeSnapshot(turn, state, m.summary ?? "", createdAt);
  const seed = m.seed !== undefined ? m.seed : (initialState.seed !== undefined ? initialState.seed : null);
  return {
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

  const cloned = deepClone(state);
  if (cloned.turn === undefined || cloned.turn === null) cloned.turn = turn;
  const recordedAt = nowIso();
  const snap = makeSnapshot(turn, cloned, summary, recordedAt);

  const sameIdx = findSnapshotIndex(store, turn);
  if (sameIdx >= 0) {
    // Повторная запись того же хода — заменяем без дублей.
    store.snapshots[sameIdx] = snap;
    // Ход с меньшим номером, записанный заново, отрезает всё, что было после него.
    store.snapshots = store.snapshots.filter((s) => s.turn <= turn);
  } else {
    const insertAt = store.snapshots.findIndex((s) => s.turn > turn);
    if (insertAt === -1) store.snapshots.push(snap);
    else store.snapshots.splice(insertAt, 0, snap);
    if (insertAt !== -1) store.snapshots = store.snapshots.filter((s) => s.turn <= turn);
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
 * Возвращает независимую глубокую копию состояния выбранного хода.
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
  return deepClone(store.snapshots[idx].state);
}

/**
 * Сериализует хранилище истории в читаемый JSON.
 */
export function exportSaveJson(store) {
  assertStore(store);
  const payload = {
    schemaVersion: SAVE_HISTORY_SCHEMA_VERSION,
    meta: store.meta ?? {},
    currentTurn: store.currentTurn,
    snapshots: store.snapshots,
  };
  return JSON.stringify(encodeForJson(payload, new Set()), null, 2);
}

/**
 * Разбирает и строго проверяет JSON сохранения. Возвращает новое независимое хранилище.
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

  const data = decodeFromJson(raw);
  const snapshots = [];
  let prev = -1;
  data.snapshots.forEach((snap, i) => {
    if (!isPlainObject(snap)) {
      throw new Error(`Файл сохранения повреждён: снимок №${i + 1} не является объектом.`);
    }
    const turn = normalizeTurn(snap.turn);
    if (turn === null) {
      throw new Error(`Файл сохранения повреждён: у снимка №${i + 1} неверный номер хода (${String(snap.turn)}).`);
    }
    if (turn === prev) {
      throw new Error(`Файл сохранения повреждён: номер хода ${turn} повторяется.`);
    }
    if (turn < prev) {
      throw new Error(`Файл сохранения повреждён: номера ходов не возрастают (${prev} → ${turn}).`);
    }
    if (!isObjectLike(snap.state) || Array.isArray(snap.state)) {
      throw new Error(`Файл сохранения повреждён: у хода ${turn} отсутствует состояние.`);
    }
    prev = turn;
    const rebuilt = makeSnapshot(turn, snap.state, snap.summary ?? "", typeof snap.recordedAt === "string" ? snap.recordedAt : null);
    snapshots.push(rebuilt);
  });

  let currentTurn;
  if (data.currentTurn === undefined || data.currentTurn === null) {
    currentTurn = snapshots[snapshots.length - 1].turn;
  } else {
    currentTurn = normalizeTurn(data.currentTurn);
    if (currentTurn === null || !snapshots.some((s) => s.turn === currentTurn)) {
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

  return {
    schemaVersion: SAVE_HISTORY_SCHEMA_VERSION,
    meta,
    snapshots,
    currentTurn,
  };
}

/**
 * Автосохранение в переданное хранилище (интерфейс Storage). Не бросает исключений.
 */
export function saveToStorage(store, storage, key = DEFAULT_STORAGE_KEY) {
  try {
    if (!storage || typeof storage.setItem !== "function") {
      return { ok: false, error: "Хранилище недоступно: не передан объект с методом setItem." };
    }
    const json = exportSaveJson(store);
    storage.setItem(key, json);
    const bytes = new TextEncoder().encode(json).length;
    return { ok: true, key, bytes };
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
