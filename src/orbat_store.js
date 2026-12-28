// src/orbat_store.js — хранилище пользовательских штатов редактора ОШС.
// Ключ localStorage: frago.orbat.custom.v1. В Node без подмены хранилища список пуст,
// а сохранения держатся в памяти процесса. Встроенные штаты здесь не хранятся и не перезаписываются:
// сохранение штата без пользовательского id создаёт копию с id user_*.

import { deepClone, validateStructure, applyCatalogProfiles } from "./orbat_model.js";

export const ORBAT_STORAGE_KEY = "frago.orbat.custom.v1";

let overrideStorage = undefined;
let memoryList = [];

function defaultStorage() {
  try {
    if (typeof globalThis.localStorage !== "undefined" && globalThis.localStorage) return globalThis.localStorage;
  } catch {
    // хранилище недоступно
  }
  return null;
}

function activeStorage() {
  if (overrideStorage !== undefined) return overrideStorage;
  return defaultStorage();
}

// Подмена хранилища { getItem, setItem, removeItem }. null возвращает поведение по умолчанию.
export function setOrbatStorage(storage) {
  overrideStorage = storage === undefined ? undefined : storage;
  memoryList = [];
}

function readList() {
  const st = activeStorage();
  if (!st) return deepClone(memoryList);
  let raw = null;
  try { raw = st.getItem(ORBAT_STORAGE_KEY); } catch { return []; }
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.structures) ? parsed.structures : [];
    return list.filter((s) => s && typeof s === "object" && typeof s.id === "string" && s.id.startsWith("user_"));
  } catch {
    return [];
  }
}

function writeList(list) {
  const st = activeStorage();
  if (!st) { memoryList = deepClone(list); return true; }
  try {
    if (list.length === 0 && typeof st.removeItem === "function") st.removeItem(ORBAT_STORAGE_KEY);
    else st.setItem(ORBAT_STORAGE_KEY, JSON.stringify(list));
    return true;
  } catch {
    return false;
  }
}

export function listCustomStructures() {
  return readList().map((s) => ({ ...deepClone(s), custom: true }));
}

export function getCustomStructure(id) {
  if (typeof id !== "string") return null;
  const found = readList().find((s) => s.id === id);
  return found ? { ...deepClone(found), custom: true } : null;
}

function slugify(text) {
  const s = String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return s || "structure";
}

function allocateUserId(structure, list) {
  const base = structure.clonedFrom || (typeof structure.id === "string" ? structure.id : "") || structure.name;
  const stem = "user_" + slugify(String(base).replace(/^user_/, ""));
  const taken = new Set(list.map((s) => s.id));
  if (!taken.has(stem)) return stem;
  let n = 2;
  while (taken.has(`${stem}_${n}`)) n += 1;
  return `${stem}_${n}`;
}

// Сохраняет пользовательский штат. Штат с id user_*, уже лежащий в хранилище, обновляется;
// любой другой (встроенный, импортированный, новый) сохраняется как новая пользовательская копия.
// Возвращает { ok, structure, errors }.
export function saveCustomStructure(structure) {
  if (!structure || typeof structure !== "object" || Array.isArray(structure)) {
    return { ok: false, structure: null, errors: [{ code: "INVALID_STRUCTURE", message: "Штат не является объектом." }] };
  }
  const copy = deepClone(structure);
  delete copy.custom;
  const list = readList();
  const isExistingCustom = typeof copy.id === "string" && copy.id.startsWith("user_") && list.some((s) => s.id === copy.id);
  if (!isExistingCustom) {
    if (typeof copy.id === "string" && copy.id && !copy.id.startsWith("user_") && !copy.clonedFrom) copy.clonedFrom = copy.id;
    copy.id = allocateUserId(copy, list);
  }
  if (copy.faction === undefined) copy.faction = "zsu";
  if (copy.variantLabel === undefined || copy.variantLabel === null) copy.variantLabel = "Пользовательский штат";

  const check = validateStructure(copy);
  if (!check.valid) return { ok: false, structure: copy, errors: check.errors };

  applyCatalogProfiles(copy);
  const stored = deepClone(copy);
  const idx = list.findIndex((s) => s.id === stored.id);
  if (idx >= 0) list[idx] = stored; else list.push(stored);
  if (!writeList(list)) {
    return { ok: false, structure: copy, errors: [{ code: "STORAGE_WRITE_FAILED", message: "Не удалось записать штат в хранилище." }] };
  }
  return { ok: true, structure: { ...deepClone(stored), custom: true }, errors: [] };
}

export function deleteCustomStructure(id) {
  if (typeof id !== "string" || !id.startsWith("user_")) return false;
  const list = readList();
  const next = list.filter((s) => s.id !== id);
  if (next.length === list.length) return false;
  return writeList(next);
}

// Разбор JSON штата: сам штат или файл { structures: [...] } (берётся первый).
export function parseStructureJson(text) {
  const parsed = JSON.parse(text);
  if (parsed && Array.isArray(parsed.structures) && !parsed.root) return parsed.structures[0] ?? null;
  return parsed;
}
