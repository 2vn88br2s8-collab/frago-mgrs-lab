// src/sandbox_personnel_factory.js — генератор личного состава «Полигона» по умолчанию.
// Адаптер связывает src/quick_battle.js (SANDBOX) и src/sandbox_personnel.js (PERSONNEL):
// quick_battle.js не импортирует sandbox_personnel.js, sandbox_personnel.js не импортирует quick_battle.js.
// Личности (ФИО, позывные, характеристики) создаются заново для каждого боя от seed партии
// и не хранятся в данных штатов.
import "./poligon_structures.js";
import { createPersonnelGenerator } from "./sandbox_personnel.js";
import { buildSandboxScenario } from "./quick_battle.js";

/**
 * personnelFactory по умолчанию: createPersonnelGenerator({ seed, side, faction: "zsu", serviceType }).
 * buildSandboxScenario вызывает её один раз на сторону с seed, производным от seed партии и стороны.
 */
export const defaultSandboxPersonnelFactory = createPersonnelGenerator;

/**
 * Собрать сценарий «Полигона» с личным составом.
 * options.personnelFactory не задан — используется defaultSandboxPersonnelFactory;
 * options.personnelFactory === null — отряды без бойцов (personnelPending: true), как в buildSandboxScenario без фабрики;
 * иначе используется переданная фабрика.
 */
export function buildSandboxScenarioWithPersonnel(setup, options = {}) {
  const factory = options.personnelFactory === undefined ? defaultSandboxPersonnelFactory : options.personnelFactory;
  return buildSandboxScenario(setup, { ...options, personnelFactory: factory });
}
