// src/poligon_structures.js — подключение пользовательских штатов редактора ОШС к «Полигону».
// orbat_store.js не импортирует quick_battle.js; связывает их этот модуль.
import { setCustomStructureProvider } from "./quick_battle.js";
import { listCustomStructures } from "./orbat_store.js";

export function connectOrbatStructures() {
  setCustomStructureProvider(listCustomStructures);
}

connectOrbatStructures();
