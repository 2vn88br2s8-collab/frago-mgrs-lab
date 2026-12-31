// tests/engineering_wiring.test.mjs — подключение инженерных заграждений отделения в режиме «сразу».
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGameState } from "../src/turn_engine.js";
import { startSquadObstacle, getEngineeringStock, resolveSquadFrontDeg, createEngineeringState, previewSquadObstacle, placeMinefield, startBreaching, toGrid, ENGINEERING_RULES } from "../src/engineering.js";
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
  for (const s of ['mode: "now"', "engineeringState: state", "container: document.body", "applySquadObstacle(live, request)"]) {
    assert(body.includes(s), "в обработчике есть " + s);
  }
  const helper = extractAppFunction(app, "applySquadObstacle");
  for (const item of ["startSquadObstacle(state, live, request)", "res && res.reasonRu", "addLog(", "persistHistory()", "renderAll()"]) {
    assert(helper.includes(item), "в общем запуске заграждения есть " + item);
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


// Выполняет настоящие функции из ui/mgrs_app.js с подготовленным состоянием партии.
function extractAppFunction(app, name) {
  const start = app.indexOf("  function " + name + "(");
  assert(start >= 0, "есть функция " + name);
  const end = app.indexOf("\n  }\n", start);
  assert(end > start, "конец функции " + name);
  return app.slice(start, end + 4);
}

function makeOrderHarness() {
  const state = createGameState();
  const calls = { logs: [], flashes: [], sequence: [], requests: [] };
  const deps = {
    state,
    selectedUnit: () => state.units.find((u) => u.side === "zsu"),
    checkControllable: (u) => u.side === "zsu",
    checkCommsForOrder: () => ({ ok: true }),
    createEngineeringState,
    startBreaching,
    toGrid,
    ENGINEERING_RULES,
    recordCausalEvent: () => {},
    startSquadObstacle: (st, u, request) => {
      calls.requests.push({ ...request });
      return startSquadObstacle(st, u, request);
    },
    placeMinefield: () => { throw new Error("круговое минное поле не должно устанавливаться"); },
    addLog: (kind, text) => calls.logs.push({ kind, text }),
    showFlash: (text) => calls.flashes.push(text),
    persistHistory: () => calls.sequence.push("persist"),
    renderAll: () => calls.sequence.push("render"),
  };
  const app = read("ui/mgrs_app.js");
  const src = extractAppFunction(app, "applySquadObstacle") + "\n" + extractAppFunction(app, "minefieldDistanceM") + "\n" + extractAppFunction(app, "orderEngineering") + "\nreturn orderEngineering;";
  const orderEngineering = new Function(...Object.keys(deps), src)(...Object.values(deps));
  return { state, calls, orderEngineering };
}

test("3. orderEngineering(..., 'mines', pos) ставит перед отделением полосу мин, а не круг", () => {
  const { state, calls, orderEngineering } = makeOrderHarness();
  const unit = state.units.find((u) => u.id === "zsu_2sq");
  assert(unit, "есть отделение zsu_2sq");
  const before = (state.engineering.minefields || []).length;
  const res = orderEngineering("zsu_2sq", "mines", { lat: 50.6045, lon: 30.1880 });
  assert(res && res.ok === true, "приказ принят: " + JSON.stringify(res));
  assert(JSON.stringify(calls.requests) === JSON.stringify([{ kind: "mines", layout: "front", mineType: "ap", distanceM: 30 }]), "запрос по умолчанию");
  const added = state.engineering.minefields.slice(before);
  assert(added.length === 1, "добавлено одно минное поле");
  const mf = added[0];
  assert(mf.shape === "strip", "минное поле — полоса: " + mf.shape);
  assert(mf.shape !== "circle", "минное поле не круговое");
  assert(mf.start && mf.end, "у полосы есть начало и конец");
  assert(mf.placedByUnitId === unit.id, "полосу ставит выбранное отделение");
  assert(res.minefield && res.minefield.shape === "strip", "результат содержит полосу");
  assert(calls.sequence.join(",") === "persist,render", "сохранение и перерисовка: " + calls.sequence.join(","));
  const mineCount = (state.engineering?.minefields || []).length;
  assert(mineCount === before + 1 && mineCount >= 1, "незавершённая полоса учитывается в числе минных полей: " + mineCount);

  const app = read("ui/mgrs_app.js");
  assert(!app.includes('state.pendingAction.type === "mines"'), "ветка выбора точки минного поля удалена");
  assert(!app.includes("radiusM: 60"), "круглый вариант радиусом 60 м удалён");
});

test("3a. Отказ orderEngineering(..., 'mines') записывает reasonRu в журнал и ничего не ставит", () => {
  const { state, calls, orderEngineering } = makeOrderHarness();
  const unit = state.units.find((u) => u.id === "zsu_2sq");
  unit.engineeringStock = { apMines: 0, atMines: 0, wireM: 0 };
  const before = state.engineering.minefields.length;
  const expected = previewSquadObstacle(state, unit, { kind: "mines", layout: "front", mineType: "ap", distanceM: 30 });
  assert(expected.ok === false && expected.reasonRu, "запрос без запаса отклоняется");
  const res = orderEngineering("zsu_2sq", "mines", null);
  assert(res && res.ok === false, "отказ");
  assert(calls.logs.some((l) => l.text.includes(expected.reasonRu)), "причина отказа в журнале: " + JSON.stringify(calls.logs));
  assert(calls.flashes.includes(expected.reasonRu), "причина отказа показана");
  assert(state.engineering.minefields.length === before, "минное поле не добавлено");
  assert(calls.sequence.length === 0, "при отказе нет сохранения");
});


test("3b. (a) Известное минное поле рядом разминируется прежним вызовом движка", () => {
  for (const mode of ["own strip", "detected enemy", "detected own position"]) {
    const { state, calls, orderEngineering } = makeOrderHarness();
    const unit = state.units.find((u) => u.id === "zsu_3sq");
    let mf;
    if (mode === "own strip") {
      const placed = startSquadObstacle(state, unit, { kind: "mines", layout: "front", mineType: "ap", distanceM: 30 });
      assert(placed.ok, "полоса установлена");
      mf = state.engineering.minefields[state.engineering.minefields.length - 1];
    } else {
      const center = { lat: unit.position.lat + (mode === "detected enemy" ? 0.0005 : 0), lon: unit.position.lon };
      mf = placeMinefield(state.engineering, { side: "rf", mineType: "ap", shape: "circle", center, radiusM: 20, detectedBy: { zsu: true } });
    }
    // Неизвестное поле не должно выбираться, даже если оно рядом.
    const before = state.engineering.minefields.length;
    const res = orderEngineering("zsu_3sq", "breach");
    assert(res && res.ok === true, mode + ": разминирование начато: " + JSON.stringify(res));
    assert(state.engineering.breaches.length === 1, mode + ": создан один проход");
    const br = state.engineering.breaches[0];
    assert(br.minefieldId === mf.id && br.unitId === "zsu_3sq" && br.side === "zsu", mode + ": проход в нужном поле");
    const center = mf.center || unit.position;
    const expectedEnd = { lat: (center.lat ?? unit.position.lat) + 0.0004, lon: (center.lon ?? unit.position.lon) + 0.0004 };
    const eg = toGrid(state.engineering, expectedEnd);
    assert(Math.abs(br.end.easting - eg.e) < 0.02 && Math.abs(br.end.northing - eg.n) < 0.02, mode + ": прежняя геометрия прохода");
    assert(state.engineering.minefields.length === before, mode + ": число минных полей не изменилось");
    assert(calls.logs.some((l) => l.text.includes("начато разминирование")), mode + ": запись в журнале");
    assert(calls.sequence.includes("render"), mode + ": перерисовка");
  }
});

test("3c. (b) Без известного минного поля рядом — отказ, минные поля не создаются", () => {
  const refusal = "Нет обнаруженного минного поля рядом";
  const cases = ["none", "unknown nearby", "known far circle", "known far strip", "known cleared"];
  for (const mode of cases) {
    const { state, calls, orderEngineering } = makeOrderHarness();
    const unit = state.units.find((u) => u.id === "zsu_3sq");
    const other = state.units.find((u) => u.id === "zsu_2sq");
    if (mode === "unknown nearby") {
      const mf = placeMinefield(state.engineering, { side: "rf", mineType: "ap", center: unit.position, radiusM: 20 });
      assert(!mf.detectedBy.zsu, "поле неизвестно ЗСУ");
    } else if (mode === "known far circle") {
      placeMinefield(state.engineering, { side: "rf", mineType: "ap", center: { lat: unit.position.lat + 0.003, lon: unit.position.lon }, radiusM: 20, detectedBy: { zsu: true } });
    } else if (mode === "known far strip") {
      const placed = startSquadObstacle(state, other, { kind: "mines", layout: "front", mineType: "ap", distanceM: 30 });
      assert(placed.ok, "дальняя полоса установлена");
    } else if (mode === "known cleared") {
      const mf = placeMinefield(state.engineering, { side: "zsu", mineType: "ap", center: unit.position, radiusM: 20 });
      state.engineering.minefields.find((m) => m.id === mf.id).breached = true;
    }
    const before = state.engineering.minefields.length;
    for (const kind of ["breach", "def_breach"]) {
      calls.logs.length = 0;
      calls.flashes.length = 0;
      const res = orderEngineering("zsu_3sq", kind, { lat: unit.position.lat, lon: unit.position.lon });
      assert(res && res.ok === false, mode + ": отказ");
      assert(calls.logs.length === 1 && calls.logs[0].text === refusal, mode + ": точный текст в журнале: " + JSON.stringify(calls.logs));
      assert(calls.flashes.length === 1 && calls.flashes[0] === refusal, mode + ": точный текст во всплывающем сообщении");
      assert(state.engineering.minefields.length === before, mode + ": число минных полей не изменилось");
      assert(state.engineering.breaches.length === 0, mode + ": проход не создан");
    }
  }
  assert(!/placeMinefield\s*\(/.test(read("ui/mgrs_app.js")), "интерфейс не создаёт минные поля напрямую");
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
