// tests/quick_battle_ui.test.mjs — unit-тесты чистой логики UI генератора быстрых боёв.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeFlotBounds,
  projectLatLon,
  unprojectSvg,
  createQuickBattleUiState,
  selectNamedSector,
  selectClickPoint,
  selectRandomSector,
  buildQuickBattleOptions,
  previewEnemyForce,
  buildFlotMapSvg,
  QB_MAP_WIDTH,
  QB_MAP_HEIGHT,
} from "../ui/quick_battle_modal.js";
import { FLOT_POLYLINE, FLOT_SECTORS, generateQuickBattle, QUICK_BATTLE_TASKS } from "../src/quick_battle.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + (e && e.stack || e)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || "assertion failed"); }

test("1. Границы карты покрывают всю полилинию ЛБС и все именные участки", () => {
  const b = computeFlotBounds();
  for (const p of [...FLOT_POLYLINE, ...FLOT_SECTORS]) {
    assert(p.lat > b.minLat && p.lat < b.maxLat && p.lon > b.minLon && p.lon < b.maxLon, "точка вне границ: " + p.id);
    const s = projectLatLon(p.lat, p.lon, b);
    assert(s.x >= 0 && s.x <= QB_MAP_WIDTH && s.y >= 0 && s.y <= QB_MAP_HEIGHT, "проекция вне SVG: " + p.id);
  }
});

test("2. Проекция ↔ обратная проекция (клик → lat/lon) обратимы", () => {
  const b = computeFlotBounds();
  for (const p of FLOT_POLYLINE) {
    const s = projectLatLon(p.lat, p.lon, b);
    const ll = unprojectSvg(s.x, s.y, b);
    assert(Math.abs(ll.lat - p.lat) < 1e-3 && Math.abs(ll.lon - p.lon) < 1e-3, "roundtrip " + p.id);
  }
});

test("3. Клик по карте проецируется на линию ЛБС и даёт регион, MGRS, грунт, азимут", () => {
  const ui = createQuickBattleUiState();
  selectClickPoint(ui, 49.0, 37.9);
  assert(ui.selectionMode === "click", "режим клика");
  assert(ui.picked.source === "flot_click", "источник flot_click");
  assert(ui.picked.regionRu && ui.picked.mgrs && ui.picked.soilClassRu, "сводка участка");
  assert(Number.isFinite(ui.picked.flotBearingDeg), "азимут ЛБС");
  const opts = buildQuickBattleOptions(ui);
  assert(opts.clickPoint && !opts.sectorId, "опции с clickPoint");
  const sc = generateQuickBattle(opts);
  assert(sc.mode === "doctrinal" && sc.units.length > 0, "сценарий сгенерирован");
  assert(sc.sector.mgrs === ui.picked.mgrs, "MGRS сценария совпадает с выбранной точкой");
});

test("4. Именной сектор и «Случайный участок» детерминированы", () => {
  const ui = createQuickBattleUiState();
  selectNamedSector(ui, "pokrovsk");
  assert(ui.picked.mgrs === FLOT_SECTORS.find((s) => s.id === "pokrovsk").mgrs, "именной сектор");
  assert(buildQuickBattleOptions(ui).sectorId === "pokrovsk", "sectorId в опциях");
  const a = createQuickBattleUiState();
  const b = createQuickBattleUiState();
  const seqA = [1, 2, 3, 4].map(() => selectRandomSector(a).sectorId);
  const seqB = [1, 2, 3, 4].map(() => selectRandomSector(b).sectorId);
  assert(JSON.stringify(seqA) === JSON.stringify(seqB), "случайный участок детерминирован");
  assert(seqA.every((id) => FLOT_SECTORS.some((s) => s.id === id)), "случайный участок из FLOT_SECTORS");
});

test("5. Автоподбор противника и ручная правка (enemyAuto / enemyOverride)", () => {
  const ui = createQuickBattleUiState();
  ui.playerEchelon = "squad";
  ui.taskId = "prepared_defense";
  const auto = previewEnemyForce(ui);
  assert(auto.autoSelected === true && auto.echelon, "автоподбор");
  assert(buildQuickBattleOptions(ui).enemyAuto === true, "enemyAuto по умолчанию");
  ui.enemyAuto = false;
  ui.enemyEchelon = "company";
  ui.enemyReinforcements = ["ew", "armor"];
  const man = previewEnemyForce(ui);
  assert(man.autoSelected === false && man.echelon === "company", "ручной масштаб");
  const opts = buildQuickBattleOptions(ui);
  assert(opts.enemyAuto === false && opts.enemyOverride.echelon === "company", "enemyOverride");
  assert(JSON.stringify(opts.enemyOverride.reinforcements) === JSON.stringify(["armor", "ew"]), "порядок усилений");
  const sc = generateQuickBattle(opts);
  assert(sc.enemyAuto === false && sc.enemySelection.echelon === "company", "сценарий с ручным противником");
});

test("6. Все 6 доктринальных задач проходят через опции генератора", () => {
  const ids = Object.keys(QUICK_BATTLE_TASKS);
  assert(ids.length === 6, "6 задач");
  for (const id of ids) {
    const ui = createQuickBattleUiState();
    ui.taskId = id;
    const sc = generateQuickBattle(buildQuickBattleOptions(ui));
    assert(sc.task.id === id, "задача " + id);
  }
});

test("7. SVG карты содержит линию ЛБС, маркеры секторов и метку выбора", () => {
  const ui = createQuickBattleUiState();
  const svg = buildFlotMapSvg(ui);
  assert(svg.includes('data-qb="flotLine"'), "линия ЛБС");
  assert((svg.match(/data-qb-sector=/g) || []).length === FLOT_SECTORS.length, "маркеры секторов");
  assert(svg.includes('data-qb="pin"'), "метка выбора");
  selectClickPoint(ui, 50.5, 36.0);
  assert(buildFlotMapSvg(ui).includes(`data-lat="${ui.picked.lat}"`), "метка на выбранной точке");
});

test("8. Гигиена: 0 Math.random, 0 запрещённой аббревиатуры в файлах UI", () => {
  const files = ["ui/quick_battle_modal.js", "ui/mgrs_app.js", "ui/tactical_tablet.css", "index.html", "tests/quick_battle_ui.test.mjs", "tests/real_hud_shell_ui.mjs"];
  for (const f of files) {
    const needle = ["Math", "random("].join(".");
    const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert(!txt.includes(needle), f + ": Math.random");
    assert(!txt.includes("\u0411\u0420\u041e"), f + ": запрещённая аббревиатура");
  }
});

console.log(`\nquick_battle_ui: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
