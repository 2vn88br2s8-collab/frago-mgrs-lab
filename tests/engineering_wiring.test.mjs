// tests/engineering_wiring.test.mjs — подключение инженерных заграждений отделения в режиме «сразу».
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGameState } from "../src/turn_engine.js";
import { startSquadObstacle, getEngineeringStock, resolveSquadFrontDeg } from "../src/engineering.js";
import { renderEngineeringStock } from "../ui/engineering_ui.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + ((e && e.stack) || e)); }
}
function assert(c, msg) { if (!c) throw new Error(msg || "assertion failed"); }

test("1. «Мины» радиального меню открывает панель заграждений в режиме «сразу»", () => {
  const app = read("ui/mgrs_app.js");
  assert(app.includes('import { openEngineeringPanel } from "./engineering_ui.js";'), "импорт панели");
  assert(/if \(actionId === "def_mines"\) \{\s*openSquadEngineeringPanel\(unit\);/.test(app), "def_mines открывает панель");
  const start = app.indexOf("function openSquadEngineeringPanel(");
  const body = app.slice(start, app.indexOf("function orderEngineering(", start));
  for (const s of ['mode: "now"', "engineeringState: state", "container: document.body", "startSquadObstacle(state, live, request)", "res.reasonRu", "persistHistory()", "renderAll()"]) {
    assert(body.includes(s), "в обработчике есть " + s);
  }
  assert(!body.includes('mode: "chain"'), "режим цепочки пока не подключён");
  assert(read("ui/radial_menu.js").includes('{ id: "def_mines", label: "Мины"'), "пункт «Мины» — def_mines");
});

test("2. startSquadObstacle: успех списывает запас и создаёт полосу, отказ возвращает reasonRu", () => {
  const state = createGameState();
  const unit = state.units.find((u) => u.side === "zsu");
  const before = getEngineeringStock(unit);
  const ok = startSquadObstacle(state, unit, { kind: "mines", layout: "front", mineType: "ap", distanceM: 30 });
  assert(ok.ok === true, "установка принята: " + JSON.stringify(ok.reasonRu));
  assert(Array.isArray(ok.objects) && ok.objects.length >= 1, "создан объект заграждения");
  const after = getEngineeringStock(unit);
  assert(after.apMines < before.apMines, "запас ПП мин уменьшился");
  const bad = startSquadObstacle(state, unit, { kind: "mines", layout: "front", mineType: "ap", distanceM: 500 });
  assert(bad.ok === false && typeof bad.reasonRu === "string" && bad.reasonRu.length > 0, "отказ с причиной: " + JSON.stringify(bad));
});

test("3. Прежний orderEngineering(..., 'mines') по-прежнему ставит круговое минное поле", () => {
  const app = read("ui/mgrs_app.js");
  const start = app.indexOf("function orderEngineering(");
  const body = app.slice(start, app.indexOf("if (kind === \"breach\"", start));
  assert(body.includes('if (kind === "mines" || kind === "def_mines")'), "ветка mines сохранена");
  assert(body.includes("placeMinefield(state.engineering"), "placeMinefield сохранён");
  assert(body.includes("radiusM: 60"), "круговое поле радиусом 60 м сохранено");
});

test("4. Остаток инженерного запаса в раскрытой карточке на странице «Состояние»", () => {
  const state = createGameState();
  const unit = state.units.find((u) => u.side === "zsu");
  const html = renderEngineeringStock(unit);
  assert(html.includes('data-component="engineering-stock"'), "блок запаса");
  for (const k of ["apMines", "atMines", "wireM"]) assert(html.includes('data-stock-key="' + k + '"'), k);
  const roster = read("ui/mgrs_card_roster.js");
  assert(roster.includes("const engStockHtml = renderEngineeringStock(unit);") && roster.includes("${engStockHtml}"), "карточка выводит запас");
  assert(read("ui/mgrs_app.js").includes(".mgrs-eng-status, .eng-stock-card,"), "запас попадает на страницу «Состояние»");
});

test("5. Фронт отделения в слое знаков берётся из resolveSquadFrontDeg", () => {
  const src = read("ui/mgrs_symbols_layer.js");
  assert(src.includes('import { resolveSquadFrontDeg } from "../src/engineering.js";'), "импорт");
  const fn = src.slice(src.indexOf("function unitBearingDeg("), src.indexOf("function fallbackActionSvg("));
  assert(fn.includes("resolveSquadFrontDeg(unit)"), "unitBearingDeg использует resolveSquadFrontDeg");
  assert(resolveSquadFrontDeg({ side: "zsu", facingDeg: 10, sectorBearingDeg: 200 }) === 10, "facingDeg важнее sectorBearingDeg");
  assert(resolveSquadFrontDeg({ side: "rf" }) === 270 && resolveSquadFrontDeg({ side: "zsu" }) === 90, "значения по умолчанию");
});

test("6. index.html подключает стиль панели и все локальные ресурсы с версией 20261231-r10", () => {
  const html = read("index.html");
  assert(html.includes('"ui/engineering_ui.css?v=20261231-r10"'), "стиль инженерной панели подключён");
  const refs = [...html.matchAll(/(?:href|src)="([^"]+)"/g)].map((m) => m[1]).filter((u) => !/^(https?:)?\/\//.test(u) && !u.startsWith("data:"));
  assert(refs.length >= 9, "локальные ресурсы найдены: " + refs.length);
  for (const u of refs) assert(u.includes("?v=20261231-r10"), "версия кэша: " + u);
  assert(!html.includes("20261231-r9"), "прежней версии нет");
});

test("7. Гигиена", () => {
  const needle = ["Math", "random("].join(".");
  for (const f of ["ui/mgrs_app.js", "ui/mgrs_card_roster.js", "ui/mgrs_symbols_layer.js", "ui/poligon_ui.js", "index.html", "tests/engineering_wiring.test.mjs", "tests/poligon_ui.test.mjs"]) {
    const txt = read(f);
    assert(!txt.includes(needle), f + ": случайность без потока партии");
    assert(!txt.includes("\u0411\u0420\u041e"), f + ": запрещённая аббревиатура");
    assert(!txt.includes("ОО" + "ВТ"), f + ": лишняя О");
  }
});

console.log("\nengineering_wiring: " + passed + " passed, " + failed + " failed");
if (failed) process.exitCode = 1;
