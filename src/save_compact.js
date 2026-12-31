/**
 * src/save_compact.js — компактное дельта-хранение истории ходов, потоковая
 * сериализация JSON чанками, гидрация проекций разведки и планировщик автосохранения.
 *
 * Чистый модуль без ссылок на DOM и хранилище браузера, детерминированный.
 */

import { DeterministicRng, createRng } from "./rng.js";
import { hydrateIntelView } from "./fow_istar.js";

export const COMPACT_FORMAT_VERSION = "compact-delta-v1";
export const TYPE_KEY = "__fragoSaveType";
export const NO_CHANGE = Symbol("fragoSaveNoChange");

const DEL_MARKER = Object.freeze({ [TYPE_KEY]: "Del" });

// ---------------------------------------------------------------------------
// Проверка типов и быстрое глубокое клонирование (без defineProperty на каждый ключ)
// ---------------------------------------------------------------------------

export function isRngLike(v) {
  if (!v || typeof v !== "object") return false;
  if (v instanceof DeterministicRng) return true;
  if (typeof v._state !== "number" || typeof v._seed !== "number") return false;
  const proto = Object.getPrototypeOf(v);
  if (proto && proto.constructor && proto.constructor.name === "DeterministicRng") return true;
  if (proto === Object.prototype || proto === null) {
    const keys = Object.keys(v);
    return keys.length > 0 && keys.every((k) => k === "_seed" || k === "_state" || k === "_calls") && typeof v._calls === "number";
  }
  return false;
}

export function reviveRng(v) {
  return createRng(v._seed, v._state, v._calls ?? 0);
}

export function isPlainObject(v) {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
}

function fastCloneValue(value, seen) {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);

  if (Array.isArray(value)) {
    const len = value.length;
    const arr = new Array(len);
    seen.set(value, arr);
    for (let i = 0; i < len; i += 1) {
      arr[i] = fastCloneValue(value[i], seen);
    }
    return arr;
  }

  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    if (isRngLike(value)) {
      const r = reviveRng(value);
      seen.set(value, r);
      return r;
    }
    const out = proto === null ? Object.create(null) : {};
    seen.set(value, out);
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      out[k] = fastCloneValue(value[k], seen);
    }
    return out;
  }

  if (value instanceof Date) {
    const d = new Date(value.getTime());
    seen.set(value, d);
    return d;
  }
  if (isRngLike(value)) {
    const r = reviveRng(value);
    seen.set(value, r);
    return r;
  }
  if (value instanceof Map) {
    const m = new Map();
    seen.set(value, m);
    for (const [k, v] of value) m.set(fastCloneValue(k, seen), fastCloneValue(v, seen));
    return m;
  }
  if (value instanceof Set) {
    const s = new Set();
    seen.set(value, s);
    for (const v of value) s.add(fastCloneValue(v, seen));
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

  const out = Object.create(proto);
  seen.set(value, out);
  for (const k of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, k);
    if (!desc) continue;
    if ("value" in desc) {
      Object.defineProperty(out, k, {
        value: fastCloneValue(desc.value, seen),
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

export function fastClone(value) {
  return fastCloneValue(value, new Map());
}

// ---------------------------------------------------------------------------
// Гидрация проекций разведки после загрузки / восстановления снимка
// ---------------------------------------------------------------------------

function isIntelViewLike(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v) && (Array.isArray(v.ownUnits) || Array.isArray(v.enemyContacts)));
}

export function hydrateStateIntelViews(state) {
  if (!state || typeof state !== "object") return state;
  if (state.intelViews && typeof state.intelViews === "object") {
    for (const k of Object.keys(state.intelViews)) {
      const v = state.intelViews[k];
      if (isIntelViewLike(v)) hydrateIntelView(v);
    }
  }
  if (isIntelViewLike(state.intelView)) {
    hydrateIntelView(state.intelView);
  }
  return state;
}

// ---------------------------------------------------------------------------
// Структурное сравнение и расчёт/применение дельт
// ---------------------------------------------------------------------------

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (isRngLike(a) && isRngLike(b)) {
    return a._seed === b._seed && a._state === b._state && (a._calls ?? 0) === (b._calls ?? 0);
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false;
    for (const [k, v] of a) {
      if (!b.has(k) || !deepEqual(v, b.get(k))) return false;
    }
    return true;
  }
  if (a instanceof Set && b instanceof Set) {
    if (a.size !== b.size) return false;
    for (const v of a) if (!b.has(v)) return false;
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (let i = 0; i < ka.length; i += 1) {
      const k = ka[i];
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
      if (!deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

/**
 * Вычисляет компактную дельту от prev к next.
 * Возвращает NO_CHANGE, если значения структурно равны.
 * Все значения внутри дельты — независимые копии (изменение next не портит дельту).
 */
export function computeDelta(prev, next) {
  if (Object.is(prev, next)) return NO_CHANGE;
  if (next === null || typeof next !== "object") return next;

  if (next instanceof Date) {
    if (prev instanceof Date && prev.getTime() === next.getTime()) return NO_CHANGE;
    return new Date(next.getTime());
  }
  if (isRngLike(next)) {
    if (isRngLike(prev) && prev._seed === next._seed && prev._state === next._state && (prev._calls ?? 0) === (next._calls ?? 0)) {
      return NO_CHANGE;
    }
    return reviveRng(next);
  }
  if (next instanceof Map || next instanceof Set || ArrayBuffer.isView(next) || next instanceof ArrayBuffer) {
    if (deepEqual(prev, next)) return NO_CHANGE;
    return fastClone(next);
  }

  if (Array.isArray(next)) {
    if (!Array.isArray(prev) || prev.length === 0 || next.length === 0) {
      if (Array.isArray(prev) && prev.length === 0 && next.length === 0) return NO_CHANGE;
      return fastClone(next);
    }
    const minLen = Math.min(prev.length, next.length);
    const set = {};
    let changed = 0;
    let hasStructured = false;
    for (let i = 0; i < minLen; i += 1) {
      const d = computeDelta(prev[i], next[i]);
      if (d !== NO_CHANGE) {
        set[i] = d;
        changed += 1;
        if (next[i] !== null && typeof next[i] === "object") hasStructured = true;
      }
    }
    for (let i = minLen; i < next.length; i += 1) {
      set[i] = fastClone(next[i]);
      changed += 1;
    }
    if (changed === 0 && prev.length === next.length) return NO_CHANGE;
    // Если массив примитивов изменился почти целиком — проще заменить массив целиком.
    if (!hasStructured && changed >= next.length && prev.length !== next.length) {
      return fastClone(next);
    }
    return { [TYPE_KEY]: "ArrDelta", len: next.length, set };
  }

  if (isPlainObject(next)) {
    if (Object.prototype.hasOwnProperty.call(next, TYPE_KEY)) {
      if (deepEqual(prev, next)) return NO_CHANGE;
      return { [TYPE_KEY]: "Replace", v: fastClone(next) };
    }
    if (!isPlainObject(prev)) {
      return { [TYPE_KEY]: "Replace", v: fastClone(next) };
    }
    const patch = {};
    let hasChanges = false;
    const nextKeys = Object.keys(next);
    for (let i = 0; i < nextKeys.length; i += 1) {
      const k = nextKeys[i];
      const nv = next[k];
      if (typeof nv === "function" || typeof nv === "symbol" || nv === undefined) continue;
      if (!Object.prototype.hasOwnProperty.call(prev, k) || prev[k] === undefined) {
        patch[k] = fastClone(nv);
        hasChanges = true;
      } else {
        const d = computeDelta(prev[k], nv);
        if (d !== NO_CHANGE) {
          patch[k] = d;
          hasChanges = true;
        }
      }
    }
    const prevKeys = Object.keys(prev);
    for (let i = 0; i < prevKeys.length; i += 1) {
      const k = prevKeys[i];
      const pv = prev[k];
      if (typeof pv === "function" || typeof pv === "symbol" || pv === undefined) continue;
      if (!Object.prototype.hasOwnProperty.call(next, k) || next[k] === undefined) {
        patch[k] = DEL_MARKER;
        hasChanges = true;
      }
    }
    return hasChanges ? patch : NO_CHANGE;
  }

  if (deepEqual(prev, next)) return NO_CHANGE;
  return fastClone(next);
}

/**
 * Применяет дельту на месте к target (target должен быть независимой копией prev).
 * Возвращает обновлённое значение.
 */
export function applyDeltaInPlace(target, delta) {
  if (delta === NO_CHANGE) return target;
  if (delta === null || typeof delta !== "object") return delta;
  if (delta instanceof Date) return new Date(delta.getTime());
  if (isRngLike(delta)) return reviveRng(delta);
  if (delta instanceof Map || delta instanceof Set || ArrayBuffer.isView(delta) || delta instanceof ArrayBuffer) {
    return fastClone(delta);
  }
  if (Array.isArray(delta)) return fastClone(delta);

  const tag = delta[TYPE_KEY];
  if (tag === "Replace") return fastClone(delta.v);
  if (tag === "ArrDelta") {
    const arr = Array.isArray(target) ? target : [];
    const oldLen = arr.length;
    arr.length = delta.len;
    const set = delta.set;
    if (set && typeof set === "object") {
      const keys = Object.keys(set);
      for (let i = 0; i < keys.length; i += 1) {
        const idx = Number(keys[i]);
        if (idx < oldLen) {
          arr[idx] = applyDeltaInPlace(arr[idx], set[keys[i]]);
        } else {
          arr[idx] = fastClone(set[keys[i]]);
        }
      }
    }
    return arr;
  }

  if (!isPlainObject(target)) {
    return fastClone(delta);
  }
  const keys = Object.keys(delta);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    const dv = delta[k];
    if (dv && typeof dv === "object" && dv[TYPE_KEY] === "Del") {
      delete target[k];
    } else if (Object.prototype.hasOwnProperty.call(target, k)) {
      target[k] = applyDeltaInPlace(target[k], dv);
    } else {
      target[k] = applyDeltaInPlace(undefined, dv);
    }
  }
  return target;
}

export function applyDelta(prev, delta) {
  return applyDeltaInPlace(fastClone(prev), delta);
}

// ---------------------------------------------------------------------------
// Дедупликация неизменяемых блоков базового снимка (initialUnits / initialUnitsSnapshot)
// ---------------------------------------------------------------------------

/**
 * Возвращает поверхностную копию baseState, в которой initialUnits и initialUnitsSnapshot
 * заменены на ссылки { __fragoSaveType: "Ref", path }, если они совпадают с units/initialUnits.
 */
export function deduplicateBaseState(baseState) {
  if (!isPlainObject(baseState)) return baseState;
  let copy = null;
  const ensureCopy = () => {
    if (!copy) copy = { ...baseState };
    return copy;
  };
  if (Array.isArray(baseState.units) && Array.isArray(baseState.initialUnits) && deepEqual(baseState.units, baseState.initialUnits)) {
    ensureCopy().initialUnits = { [TYPE_KEY]: "Ref", path: "units" };
  }
  if (Array.isArray(baseState.initialUnitsSnapshot)) {
    if (Array.isArray(baseState.units) && deepEqual(baseState.units, baseState.initialUnitsSnapshot)) {
      ensureCopy().initialUnitsSnapshot = { [TYPE_KEY]: "Ref", path: "units" };
    } else if (Array.isArray(baseState.initialUnits) && deepEqual(baseState.initialUnits, baseState.initialUnitsSnapshot)) {
      ensureCopy().initialUnitsSnapshot = { [TYPE_KEY]: "Ref", path: "initialUnits" };
    }
  }
  return copy || baseState;
}

export function restoreBaseStateRefs(baseState) {
  if (!isPlainObject(baseState)) return baseState;
  for (const field of ["initialUnits", "initialUnitsSnapshot"]) {
    const v = baseState[field];
    if (v && typeof v === "object" && v[TYPE_KEY] === "Ref" && typeof v.path === "string") {
      const src = baseState[v.path];
      if (src !== undefined) baseState[field] = fastClone(src);
    }
  }
  return baseState;
}

// ---------------------------------------------------------------------------
// Компактная сериализация JSON чанками (без defineProperty и без отступов)
// ---------------------------------------------------------------------------

const DEFAULT_CHUNK_SIZE = 65536;

export function stringifyCompactChunks(value, chunkSize = DEFAULT_CHUNK_SIZE) {
  const chunks = [];
  let buf = "";
  const stack = new Set();

  const push = (str) => {
    buf += str;
    if (buf.length >= chunkSize) {
      chunks.push(buf);
      buf = "";
    }
  };

  const emit = (val) => {
    if (val === null) { push("null"); return; }
    const t = typeof val;
    if (t === "string") { push(JSON.stringify(val)); return; }
    if (t === "number") { push(Number.isFinite(val) ? String(val) : "null"); return; }
    if (t === "boolean") { push(val ? "true" : "false"); return; }
    if (t !== "object") { push("null"); return; }

    if (stack.has(val)) {
      throw new Error("Сохранение невозможно: в состоянии есть циклическая ссылка.");
    }
    stack.add(val);
    try {
      if (Array.isArray(val)) {
        push("[");
        for (let i = 0; i < val.length; i += 1) {
          if (i > 0) push(",");
          const item = val[i];
          if (item === undefined || typeof item === "function" || typeof item === "symbol") {
            push("null");
          } else {
            emit(item);
          }
        }
        push("]");
        return;
      }

      if (val instanceof Date) {
        push('{"' + TYPE_KEY + '":"Date","value":' + JSON.stringify(val.toISOString()) + "}");
        return;
      }
      if (isRngLike(val)) {
        const st = typeof val.getState === "function"
          ? val.getState()
          : { seed: val._seed, state: val._state, calls: val._calls };
        push('{"' + TYPE_KEY + '":"DeterministicRng","seed":' + String(st.seed) + ',"state":' + String(st.state) + ',"calls":' + String(st.calls ?? 0) + "}");
        return;
      }
      if (val instanceof Map) {
        push('{"' + TYPE_KEY + '":"Map","entries":[');
        let first = true;
        for (const [k, v] of val) {
          if (!first) push(",");
          first = false;
          push("[");
          emit(k);
          push(",");
          emit(v);
          push("]");
        }
        push("]}");
        return;
      }
      if (val instanceof Set) {
        push('{"' + TYPE_KEY + '":"Set","values":[');
        let first = true;
        for (const v of val) {
          if (!first) push(",");
          first = false;
          emit(v);
        }
        push("]}");
        return;
      }
      if (ArrayBuffer.isView(val) || val instanceof ArrayBuffer) {
        push(JSON.stringify(val));
        return;
      }

      push("{");
      const keys = Object.keys(val);
      let first = true;
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i];
        const v = val[k];
        if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
        if (!first) push(",");
        first = false;
        push(JSON.stringify(k));
        push(":");
        emit(v);
      }
      push("}");
    } finally {
      stack.delete(val);
    }
  };

  emit(value);
  if (buf.length > 0) chunks.push(buf);
  return chunks;
}

export function stringifyCompact(value, chunkSize = DEFAULT_CHUNK_SIZE) {
  return stringifyCompactChunks(value, chunkSize).join("");
}

/**
 * Быстрое декодирование JSON-дерева на месте (без Object.defineProperty).
 * Восстанавливает Map / Set / Date / DeterministicRng.
 */
export function decodeJsonInPlace(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      value[i] = decodeJsonInPlace(value[i]);
    }
    return value;
  }
  const tag = value[TYPE_KEY];
  if (tag === "Map" && Array.isArray(value.entries)) {
    const m = new Map();
    for (let i = 0; i < value.entries.length; i += 1) {
      const pair = value.entries[i];
      m.set(decodeJsonInPlace(pair[0]), decodeJsonInPlace(pair[1]));
    }
    return m;
  }
  if (tag === "Set" && Array.isArray(value.values)) {
    const s = new Set();
    for (let i = 0; i < value.values.length; i += 1) {
      s.add(decodeJsonInPlace(value.values[i]));
    }
    return s;
  }
  if (tag === "Date") return new Date(value.value);
  if (tag === "DeterministicRng") return createRng(value.seed ?? 1, value.state, value.calls ?? 0);
  if (tag === undefined && isRngLike(value)) return reviveRng(value);
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    value[k] = decodeJsonInPlace(value[k]);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Планировщик отложенного автосохранения (debounce + idle)
// ---------------------------------------------------------------------------

/**
 * Создаёт планировщик автосохранения с debounce и отложенным запуском в idle-окне
 * (requestIdleCallback при наличии, иначе setTimeout(0)). Никогда не выполняется
 * синхронно внутри хода и не бросает исключений наружу.
 */
export function createAutosaveScheduler({
  save,
  delayMs = 400,
  idleTimeoutMs = 2000,
  onError = null,
  scheduleIdle = null,
} = {}) {
  let debounceTimer = null;
  let idleHandle = null;
  let idleUsesRic = false;

  const cancelIdle = () => {
    if (idleHandle === null) return;
    if (idleUsesRic && typeof globalThis.cancelIdleCallback === "function") {
      try { globalThis.cancelIdleCallback(idleHandle); } catch {}
    } else {
      clearTimeout(idleHandle);
    }
    idleHandle = null;
    idleUsesRic = false;
  };

  const runSave = () => {
    idleHandle = null;
    idleUsesRic = false;
    if (typeof save !== "function") return;
    try {
      save();
    } catch (err) {
      if (typeof onError === "function") {
        try { onError(err); } catch {}
      }
    }
  };

  const enqueueIdle = () => {
    debounceTimer = null;
    if (typeof scheduleIdle === "function") {
      idleUsesRic = false;
      idleHandle = scheduleIdle(runSave);
      return;
    }
    if (typeof globalThis.requestIdleCallback === "function") {
      idleUsesRic = true;
      idleHandle = globalThis.requestIdleCallback(runSave, { timeout: idleTimeoutMs });
    } else {
      idleUsesRic = false;
      idleHandle = setTimeout(runSave, 0);
    }
  };

  return {
    schedule() {
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      cancelIdle();
      debounceTimer = setTimeout(enqueueIdle, delayMs);
    },
    flush() {
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      cancelIdle();
      runSave();
    },
    cancel() {
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      cancelIdle();
    },
    isPending() {
      return debounceTimer !== null || idleHandle !== null;
    },
  };
}


// ---------------------------------------------------------------------------
// Автосохранение в IndexedDB. Онлайн-данные (рельеф, дороги, подложка) в сохранения
// не пишутся: остаётся только state.terrainRequest (параметры запроса и хэши).
// ---------------------------------------------------------------------------

export const AUTOSAVE_POINTER_FORMAT = "frago-autosave-pointer-v1";
export const AUTOSAVE_RECORD_FORMAT = "frago-autosave-idb-v1";
const AUTOSAVE_STORES = Object.freeze({ current: "current" });
const AUTOSAVE_CURRENT_KEY = "autosave";

function fnv1a(str, seed) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Детерминированный 64-битный хэш строки (два FNV-1a с разными начальными значениями). */
export function stableHash64(str) {
  const s = String(str);
  return fnv1a(s, 0x811c9dc5).toString(16).padStart(8, "0") + fnv1a(s, 0x811c9dc5 ^ 0x5bd1e995).toString(16).padStart(8, "0");
}

function utf8Bytes(str) {
  return new TextEncoder().encode(String(str)).length;
}

function isDelMarker(v) {
  return Boolean(v && typeof v === "object" && v[TYPE_KEY] === "Del");
}

function unwrapReplace(v) {
  return v && typeof v === "object" && v[TYPE_KEY] === "Replace" ? v.v : v;
}

/** Полный снимок рельефа боя (а не частичная дельта и не метка удаления). */
function fullTerrainSnapshot(v) {
  const t = unwrapReplace(v);
  if (!t || typeof t !== "object" || isDelMarker(t)) return null;
  return t.format || t.relief || t.roads ? t : null;
}

/**
 * Параметры запроса онлайн-данных боя и хэши содержимого, без самих данных.
 * Существующий state.terrainRequest (если движок его ведёт) сохраняется, из него
 * удаляются поля с данными, недостающие хэши дописываются.
 */
export function terrainRequestFromSnapshot(snapshot, existing = null) {
  const snap = snapshot && typeof snapshot === "object" ? snapshot : null;
  const base = existing && typeof existing === "object" && !Array.isArray(existing) ? { ...existing } : {};
  for (const k of ["relief", "roads", "grid", "roadSegments", "compactRoads", "elevations", "elevationsInt16B64", "tiles", "basemap"]) {
    if (k in base && base[k] && typeof base[k] === "object") {
      const v = base[k];
      if (k === "relief" || k === "roads") {
        if (base[k + "Source"] === undefined && typeof v.source === "string") base[k + "Source"] = v.source;
      }
      delete base[k];
    }
  }
  if (!snap) return Object.keys(base).length ? base : null;
  const relief = snap.relief && typeof snap.relief === "object" ? snap.relief : {};
  const roads = snap.roads && typeof snap.roads === "object" ? snap.roads : {};
  const out = {
    ...base,
    bbox: base.bbox ?? snap.bbox ?? null,
    resolutionM: base.resolutionM ?? snap.resolutionM ?? null,
    cols: base.cols ?? snap.cols ?? null,
    rows: base.rows ?? snap.rows ?? null,
    layers: base.layers ?? ["relief", "roads"],
    reliefProviderId: base.reliefProviderId ?? relief.providerId ?? null,
    reliefProviderVersion: base.reliefProviderVersion ?? relief.providerVersion ?? null,
    roadsProviderId: base.roadsProviderId ?? roads.providerId ?? null,
    reliefHash: base.reliefHash ?? stableHash64(JSON.stringify([snap.bbox, snap.cols, snap.rows, snap.resolutionM, relief])),
    roadsHash: base.roadsHash ?? stableHash64(JSON.stringify(roads)),
  };
  return out;
}

function stripRoadsFromEnv(holder, hadBattleTerrain) {
  const envRaw = holder.maneuverEnv;
  if (!envRaw || typeof envRaw !== "object") return;
  const env = unwrapReplace(envRaw);
  if (!env || typeof env !== "object") return;
  if ((env.battleTerrainRoads === true || hadBattleTerrain) && Object.prototype.hasOwnProperty.call(env, "roadSegments") && !isDelMarker(env.roadSegments)) {
    delete env.roadSegments;
  }
}

/**
 * Убирает онлайн-данные из JSON сохранения (история ходов или запись боя):
 * state.terrainSnapshot и копию дорог боя в maneuverEnv.roadSegments. В базовое состояние
 * записывается state.terrainRequest. Возвращает новую строку JSON.
 */
export function stripOnlineTerrainFromSaveJson(json) {
  const payload = JSON.parse(json);
  let found = null;
  let hadBattleTerrain = false;
  const holders = [];
  const collect = (holder) => {
    if (!holder || typeof holder !== "object") return;
    holders.push(holder);
    const t = fullTerrainSnapshot(holder.terrainSnapshot);
    if (t && !found) found = t;
    const env = unwrapReplace(holder.maneuverEnv);
    if (env && typeof env === "object" && env.battleTerrainRoads === true) hadBattleTerrain = true;
  };
  if (Array.isArray(payload?.snapshots)) {
    for (const snap of payload.snapshots) {
      if (!snap || typeof snap !== "object") continue;
      if (snap.state !== undefined) collect(snap.state);
      if (snap.delta !== undefined) collect(snap.delta);
      if (snap.state === undefined && snap.delta === undefined) collect(snap);
    }
  } else {
    collect(payload);
  }
  if (!found && !hadBattleTerrain) return json;
  for (const holder of holders) {
    if (Object.prototype.hasOwnProperty.call(holder, "terrainSnapshot") && !isDelMarker(holder.terrainSnapshot)) {
      delete holder.terrainSnapshot;
    }
    stripRoadsFromEnv(holder, hadBattleTerrain || Boolean(found));
  }
  const first = holders[0];
  if (first && found && !(first.terrainRequest && typeof first.terrainRequest === "object")) {
    first.terrainRequest = terrainRequestFromSnapshot(found, null);
  } else if (first && first.terrainRequest) {
    first.terrainRequest = terrainRequestFromSnapshot(found, first.terrainRequest);
  }
  return JSON.stringify(payload);
}

/** Копия состояния без онлайн-данных (для ручного сохранения через историю ходов). */
export function stripOnlineTerrainFromState(state) {
  if (!state || typeof state !== "object") return state;
  const had = Boolean(fullTerrainSnapshot(state.terrainSnapshot)) || state.maneuverEnv?.battleTerrainRoads === true;
  if (!had && !state.terrainRequest) return state;
  const out = { ...state };
  const snap = fullTerrainSnapshot(state.terrainSnapshot);
  if (snap) out.terrainRequest = terrainRequestFromSnapshot(snap, state.terrainRequest || null);
  delete out.terrainSnapshot;
  if (state.maneuverEnv && typeof state.maneuverEnv === "object" && state.maneuverEnv.battleTerrainRoads === true && state.maneuverEnv.roadSegments) {
    out.maneuverEnv = { ...state.maneuverEnv };
    delete out.maneuverEnv.roadSegments;
  }
  return out;
}

/**
 * Представление истории ходов без онлайн-данных для «Сохранить бой».
 * Исходное хранилище не меняется; снимки разворачиваются в полные состояния.
 */
export function historyStoreWithoutOnlineTerrain(store, reconstruct) {
  if (!store || !Array.isArray(store.snapshots)) return store;
  const snapshots = store.snapshots.map((snap, idx) => {
    const st = typeof reconstruct === "function" ? reconstruct(store, snap.turn) : snap.state;
    return {
      turn: snap.turn,
      simTime: snap.simTime,
      zsuReady: snap.zsuReady,
      rfReady: snap.rfReady,
      summary: snap.summary,
      eventsCount: snap.eventsCount,
      recordedAt: snap.recordedAt,
      state: stripOnlineTerrainFromState(st),
      idx,
    };
  });
  for (const s of snapshots) delete s.idx;
  return { schemaVersion: store.schemaVersion, meta: store.meta, currentTurn: store.currentTurn, snapshots };
}

function requestToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB request failed"));
  });
}

function openAutosaveDb(idb, dbName, dbVersion) {
  return new Promise((resolve, reject) => {
    let req;
    try {
      req = idb.open(dbName, dbVersion);
    } catch (err) {
      reject(err);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of Object.values(AUTOSAVE_STORES)) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
    req.onblocked = () => reject(new Error("IndexedDB blocked"));
  });
}

function idbTx(db, storeNames, mode, fn) {
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(storeNames, mode);
    } catch (err) {
      reject(err);
      return;
    }
    const stores = {};
    for (const n of storeNames) stores[n] = tx.objectStore(n);
    let result;
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error || new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
    try {
      result = fn(stores);
      if (result && typeof result.then === "function") {
        result.then((v) => { result = v; }, (err) => { try { tx.abort(); } catch {} reject(err); });
      }
    } catch (err) {
      try { tx.abort(); } catch {}
      reject(err);
    }
  });
}

export function isStorageQuotaError(err) {
  if (!err) return false;
  if (err.name === "QuotaExceededError" || err.name === "NS_ERROR_DOM_QUOTA_REACHED") return true;
  if (err.code === 22 || err.code === 1014) return true;
  return /quota|квот/i.test(String(err.message || ""));
}

export function makeAutosavePointer(battleId, savedAt) {
  return JSON.stringify({ format: AUTOSAVE_POINTER_FORMAT, battleId, savedAt });
}

export function parseAutosavePointer(raw) {
  if (typeof raw !== "string" || !raw.includes(AUTOSAVE_POINTER_FORMAT)) return null;
  try {
    const v = JSON.parse(raw);
    return v && v.format === AUTOSAVE_POINTER_FORMAT ? v : null;
  } catch {
    return null;
  }
}

/**
 * Хранилище автосохранения: IndexedDB — основное, fallbackStorage — только для небольших записей.
 * Все обращения к браузерным хранилищам передаются снаружи.
 *
 * fallbackStorage:
 *  - небольшое автосохранение (<= smallSaveMaxBytes) — полная самодостаточная запись с battleId;
 *  - большое — только указатель {format, battleId, savedAt} на запись в IndexedDB.
 * Если запись не удалась, прежнее автосохранение (в том числе другой партии) удаляется.
 */
export function createAutosaveStorage({
  indexedDB = null,
  fallbackStorage = null,
  config = {},
  demCacheIdOf = null,
} = {}) {
  const cfg = config && config.autosave ? config.autosave : config || {};
  const dbName = cfg.dbName || "frago_mgrs_autosave_v1";
  const dbVersion = Number(cfg.dbVersion) || 1;
  const threshold = Number.isFinite(cfg.smallSaveMaxBytes) ? cfg.smallSaveMaxBytes : 1500000;
  const quotaMessageRu = cfg.quotaMessageRu || "Автосохранение не удалось: недостаточно места в хранилище браузера";
  const failedMessageRu = cfg.failedMessageRu || "Автосохранение не удалось: хранилище браузера недоступно";
  let dbPromise = null;
  let writeChain = Promise.resolve();
  let seq = 0;

  const db = () => {
    if (!indexedDB || typeof indexedDB.open !== "function") return Promise.resolve(null);
    if (!dbPromise) {
      dbPromise = openAutosaveDb(indexedDB, dbName, dbVersion).catch(() => null);
    }
    return dbPromise;
  };

  const lsGet = () => {
    try { return fallbackStorage && typeof fallbackStorage.getItem === "function" ? fallbackStorage.getItem(cfg.storageKey || "frago_mgrs_save_history_v1") : null; } catch { return null; }
  };
  const lsSet = (value) => {
    if (!fallbackStorage || typeof fallbackStorage.setItem !== "function") return { ok: false, error: null };
    try {
      fallbackStorage.setItem(cfg.storageKey || "frago_mgrs_save_history_v1", value);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err };
    }
  };
  const lsRemove = () => {
    try { if (fallbackStorage && typeof fallbackStorage.removeItem === "function") fallbackStorage.removeItem(cfg.storageKey || "frago_mgrs_save_history_v1"); } catch {}
  };

  async function idbRead() {
    const d = await db();
    if (!d) return { available: false, current: null };
    const current = await idbTx(d, [AUTOSAVE_STORES.current], "readonly", (s) => requestToPromise(s[AUTOSAVE_STORES.current].get(AUTOSAVE_CURRENT_KEY)));
    return { available: true, current: current || null };
  }

  async function idbWrite(record) {
    const d = await db();
    if (!d) return { ok: false, unavailable: true };
    try {
      await idbTx(d, [AUTOSAVE_STORES.current], "readwrite", (s) => {
        s[AUTOSAVE_STORES.current].put(record, AUTOSAVE_CURRENT_KEY);
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err, quota: isStorageQuotaError(err) };
    }
  }

  async function idbClearCurrent() {
    const d = await db();
    if (!d) return;
    try {
      await idbTx(d, [AUTOSAVE_STORES.current], "readwrite", (s) => s[AUTOSAVE_STORES.current].delete(AUTOSAVE_CURRENT_KEY));
    } catch {}
  }

  async function clearAll() {
    lsRemove();
    await idbClearCurrent();
  }

  async function writeNow({ json, battleId }) {
    const savedAt = ++seq;
    json = stripOnlineTerrainFromSaveJson(json);
    const bytes = utf8Bytes(json);
    const record = {
      format: AUTOSAVE_RECORD_FORMAT,
      battleId,
      savedAt,
      json,
      bytes,
    };
    // Пока идёт запись, прежний указатель не должен вести на запись другой партии.
    const prevRaw = lsGet();
    const prevPointer = parseAutosavePointer(prevRaw);
    if (prevPointer && prevPointer.battleId !== battleId) lsRemove();

    const idbRes = await idbWrite(record);
    const small = utf8Bytes(json) <= threshold;
    let lsOk = false;
    if (small) {
      const wrapped = JSON.stringify({ format: AUTOSAVE_RECORD_FORMAT, battleId, savedAt, json });
      const r = lsSet(wrapped);
      lsOk = r.ok;
      if (!r.ok && !idbRes.ok) {
        await clearAll();
        return { ok: false, quota: isStorageQuotaError(r.error), messageRu: isStorageQuotaError(r.error) ? quotaMessageRu : failedMessageRu, error: r.error };
      }
      if (!r.ok && idbRes.ok) lsSet(makeAutosavePointer(battleId, savedAt));
    } else if (idbRes.ok) {
      lsSet(makeAutosavePointer(battleId, savedAt));
    }
    if (idbRes.ok || lsOk) {
      if (!idbRes.ok && lsOk) {
        // IndexedDB недоступна: небольшое автосохранение лежит в fallbackStorage.
      }
      if (!small && idbRes.ok) {
        const check = lsGet();
        const p = parseAutosavePointer(check);
        if (!p || p.battleId !== battleId) lsRemove();
      }
      return { ok: true, backend: idbRes.ok ? "indexedDB" : "fallbackStorage", bytes, battleId };
    }
    await clearAll();
    const quota = Boolean(idbRes.quota);
    return { ok: false, quota, messageRu: quota ? quotaMessageRu : failedMessageRu, error: idbRes.error || null };
  }

  async function readNow({ expectedBattleId = null } = {}) {
    const raw = lsGet();
    const pointer = parseAutosavePointer(raw);
    let lsRecord = null;
    if (!pointer && typeof raw === "string" && raw) {
      try {
        const v = JSON.parse(raw);
        if (v && v.format === AUTOSAVE_RECORD_FORMAT && typeof v.json === "string") lsRecord = v;
        else if (v && typeof v === "object") lsRecord = { legacy: true, json: raw, battleId: null };
      } catch {
        lsRecord = null;
      }
    }
    let idb = { available: false, current: null };
    try { idb = await idbRead(); } catch { idb = { available: false, current: null }; }

    let chosen = null;
    let source = null;
    if (pointer) {
      // Указатель: действительно только если запись IndexedDB принадлежит той же партии.
      if (idb.current && idb.current.battleId === pointer.battleId) {
        chosen = idb.current;
        source = "indexedDB";
      } else {
        return { ok: false, empty: !idb.current, stale: Boolean(idb.current), source: "indexedDB", json: null };
      }
    } else if (lsRecord && !lsRecord.legacy) {
      // Небольшое автосохранение: fallbackStorage записан последним и самодостаточен.
      chosen = lsRecord;
      source = "fallbackStorage";
    } else if (lsRecord && lsRecord.legacy) {
      chosen = lsRecord;
      source = "fallbackStorage";
    } else if (idb.current) {
      chosen = idb.current;
      source = "indexedDB";
    }
    if (!chosen) return { ok: false, empty: true, json: null };

    if (expectedBattleId !== null && chosen.battleId !== null && chosen.battleId !== undefined && chosen.battleId !== expectedBattleId) {
      return { ok: false, stale: true, json: null, battleId: chosen.battleId };
    }
    // Старые автосохранения могли содержать онлайн-данные: при чтении они тоже убираются.
    const json = stripOnlineTerrainFromSaveJson(chosen.json);
    return { ok: true, json, battleId: chosen.battleId ?? null, source, legacy: Boolean(chosen.legacy) };
  }

  return {
    /** Ставит запись в очередь; возвращает Promise результата. */
    write(args) {
      const run = () => writeNow(args).catch(async (err) => {
        await clearAll();
        return { ok: false, quota: isStorageQuotaError(err), messageRu: isStorageQuotaError(err) ? quotaMessageRu : failedMessageRu, error: err };
      });
      const p = writeChain.then(run, run);
      writeChain = p.then(() => undefined, () => undefined);
      return p;
    },
    read(opts) {
      return writeChain.then(() => readNow(opts || {}), () => readNow(opts || {}));
    },
    clear() {
      const p = writeChain.then(clearAll, clearAll);
      writeChain = p.then(() => undefined, () => undefined);
      return p;
    },
    /** Есть ли в fallbackStorage указатель на IndexedDB (тогда синхронное восстановление невозможно). */
    localPointer() {
      return parseAutosavePointer(lsGet());
    },
    messages: { quotaMessageRu, failedMessageRu },
  };
}
