// tests/engineering_wiring.test.mjs — подключение инженерных заграждений отделения в режиме «сразу».
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGameState, enqueueChainedOrder } from "../src/turn_engine.js";
import { chainSpecForRadialAction, buildChainListModel, invalidateQueuedRoutesCache } from "../ui/order_chain_ui.js";
import { startSquadObstacle, getEngineeringStock, resolveSquadFrontDeg, createEngineeringState, previewSquadObstacle, placeMinefield, startBreaching, toGrid, buildEngineeringOrderPayload } from "../src/engineering.js";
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
  for (const s of ['function openSquadEngineeringPanel(unit, mode = "now")', 'mode: mode === "chain" ? "chain" : "now"', "engineeringState: state", "container: document.body", "applySquadObstacle(live, request)"]) {
    assert(body.includes(s), "в обработчике есть " + s);
  }
  const helper = extractAppFunction(app, "applySquadObstacle");
  for (const item of ["startSquadObstacle(state, live, request)", "res && res.reasonRu", "addLog(", "persistHistory()", "renderAll()"]) {
    assert(helper.includes(item), "в общем запуске заграждения есть " + item);
  }
  const h = makeChainHarness();
  h.openSquadEngineeringPanel(h.unit);
  assert(h.getPanel().mode === "now", "обычный вызов открывает режим «сразу»");
  h.getPanel().onConfirm({ kind: "mines", layout: "front", mineType: "ap", distanceM: 30 });
  assert(h.state.engineering.minefields.length === 1, "в режиме «сразу» установка начинается");
  assert((h.state.orderQueue?.orders || []).filter((o) => o.chain).length === 0, "в режиме «сразу» цепочка не пополняется");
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
  const calls = { logs: [], flashes: [], sequence: [], requests: [], breaches: [] };
  const deps = {
    state,
    selectedUnit: () => state.units.find((u) => u.side === "zsu"),
    checkControllable: (u) => u.side === "zsu",
    checkCommsForOrder: () => ({ ok: true }),
    createEngineeringState,
    startBreaching: (eng, spec, unit) => {
      const result = startBreaching(eng, spec, unit);
      calls.breaches.push({ spec: { ...spec }, result });
      return result;
    },
    toGrid,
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

function makeChainHarness() {
  const state = createGameState();
  const unit = state.units.find((u) => u.id === "zsu_2sq");
  if (!state.engineering) state.engineering = createEngineeringState({ turn: state.turn });
  const calls = { logs: [], flashes: [], sequence: [], panels: [] };
  const deps = {
    state,
    engineering: null,
    document: { body: {} },
    selectedUnit: () => unit,
    checkControllable: (u) => u.side === "zsu",
    checkCommsForOrder: () => ({ ok: true }),
    createEngineeringState,
    toggleSheetExpanded: () => {},
    setPrompt: () => {},
    startSquadObstacle,
    openEngineeringPanel: (opts) => { calls.panels.push(opts); return { close() {} }; },
    chainSpecForRadialAction,
    buildEngineeringOrderPayload,
    enqueueChainedOrder: (...args) => deps.refuse ? deps.refuse : enqueueChainedOrder(...args),
    invalidateQueuedRoutesCache,
    syncActiveRouteForUnit: () => {},
    addLog: (kind, text) => calls.logs.push({ kind, text }),
    showFlash: (text) => calls.flashes.push(text),
    persistHistory: () => calls.sequence.push("persist"),
    renderAll: () => calls.sequence.push("render"),
  };
  delete deps.engineering;
  const app = read("ui/mgrs_app.js");
  const src = "let engineeringPanel = null;\n"
    + ["applySquadObstacle", "openSquadEngineeringPanel", "handleQueuedRadialChoice"].map((n) => extractAppFunction(app, n)).join("\n")
    + "\nreturn { openSquadEngineeringPanel, handleQueuedRadialChoice };";
  const fns = new Function(...Object.keys(deps), src)(...Object.values(deps));
  return { state, unit, calls, deps, ...fns, getPanel: () => calls.panels[calls.panels.length - 1] };
}

test("3c. (b) Отказы в разминировании; минные поля не создаются", () => {
  const cases = {
    "none": null,
    "unknown nearby": null,
    "known far circle": "too_far",
    "known far strip": "too_far",
    "known cleared": null,
  };
  for (const [mode, expectedReason] of Object.entries(cases)) {
    const { state, calls, orderEngineering } = makeOrderHarness();
    const unit = state.units.find((u) => u.id === "zsu_3sq");
    const other = state.units.find((u) => u.id === "zsu_2sq");
    let expectedMf = null;
    if (mode === "unknown nearby") {
      placeMinefield(state.engineering, { side: "rf", mineType: "ap", center: { lat: unit.position.lat + 0.004, lon: unit.position.lon }, radiusM: 20 });
      expectedMf = placeMinefield(state.engineering, { side: "rf", mineType: "ap", center: unit.position, radiusM: 20 });
      assert(!expectedMf.detectedBy.zsu, "поле неизвестно ЗСУ");
    } else if (mode === "known far circle") {
      placeMinefield(state.engineering, { side: "rf", mineType: "ap", center: unit.position, radiusM: 20 });
      placeMinefield(state.engineering, { side: "rf", mineType: "ap", center: { lat: unit.position.lat + 0.006, lon: unit.position.lon }, radiusM: 20, detectedBy: { zsu: true } });
      expectedMf = placeMinefield(state.engineering, { side: "rf", mineType: "ap", center: { lat: unit.position.lat + 0.003, lon: unit.position.lon }, radiusM: 20, detectedBy: { zsu: true } });
    } else if (mode === "known far strip") {
      const placed = startSquadObstacle(state, other, { kind: "mines", layout: "front", mineType: "ap", distanceM: 30 });
      assert(placed.ok, "дальняя полоса установлена");
      expectedMf = placed.objects[0];
    } else if (mode === "known cleared") {
      const mf = placeMinefield(state.engineering, { side: "zsu", mineType: "ap", center: unit.position, radiusM: 20 });
      state.engineering.minefields.find((m) => m.id === mf.id).breached = true;
    }
    const before = state.engineering.minefields.length;
    for (const kind of ["breach", "def_breach"]) {
      calls.logs.length = 0;
      calls.flashes.length = 0;
      calls.breaches.length = 0;
      const res = orderEngineering("zsu_3sq", kind, { lat: unit.position.lat, lon: unit.position.lon });
      assert(res && res.ok === false, mode + ": отказ");
      let refusal = "Нет обнаруженного минного поля рядом";
      if (expectedReason) {
        assert(calls.breaches.length === 1, mode + ": вызван движок");
        const call = calls.breaches[0];
        assert(call.spec.minefieldId === expectedMf.id, mode + ": выбрано ближайшее подходящее поле");
        assert(res === call.result, mode + ": возвращён ответ движка");
        assert(res.reason === expectedReason, mode + ": причина движка " + res.reason);
        assert(typeof res.reasonRu === "string" && res.reasonRu.length > 0, mode + ": текст движка");
        refusal = res.reasonRu;
        assert(refusal !== "Нет обнаруженного минного поля рядом", mode + ": текст не подменён интерфейсом");
      } else {
        assert(calls.breaches.length === 0, mode + ": без известного поля движок не вызывается");
      }
      assert(calls.logs.length === 1 && calls.logs[0].text === refusal, mode + ": точный текст в журнале: " + JSON.stringify(calls.logs));
      assert(calls.flashes.length === 1 && calls.flashes[0] === refusal, mode + ": точный текст во всплывающем сообщении");
      assert(state.engineering.minefields.length === before, mode + ": число минных полей не изменилось");
      assert(state.engineering.breaches.length === 0, mode + ": проход не создан");
    }
  }
  assert(!/placeMinefield\s*\(/.test(read("ui/mgrs_app.js")), "интерфейс не создаёт минные поля напрямую");
});

test("3c1. Только необнаруженное поле противника: отказ интерфейса не раскрывает поле и не вызывает движок", () => {
  const refusal = "Нет обнаруженного минного поля рядом";
  for (const shape of ["circle", "strip"]) {
    for (const kind of ["breach", "def_breach"]) {
      const { state, calls, orderEngineering } = makeOrderHarness();
      const unit = state.units.find((u) => u.id === "zsu_3sq");
      const spec = shape === "circle"
        ? { shape, center: unit.position, radiusM: 27 }
        : { shape, start: unit.position, end: { lat: unit.position.lat + 0.0007, lon: unit.position.lon }, widthM: 13 };
      const mf = placeMinefield(state.engineering, { id: "hidden_enemy_field_731", side: "rf", mineType: "at", ...spec });
      assert(state.engineering.minefields.length === 1 && !mf.detectedBy.zsu, "есть одно необнаруженное поле противника");
      const before = JSON.stringify(state.engineering);
      const empty = makeOrderHarness();
      const emptyRes = empty.orderEngineering("zsu_3sq", kind);

      const res = orderEngineering("zsu_3sq", kind, { lat: unit.position.lat, lon: unit.position.lon });
      assert(res && res.ok === false, "отказ");
      assert(calls.breaches.length === 0, "startBreaching не вызывался");
      assert(calls.logs.length === 1 && calls.logs[0].text === refusal, "точный текст в журнале");
      assert(calls.flashes.length === 1 && calls.flashes[0] === refusal, "точный текст во всплывающем сообщении");
      assert(JSON.stringify(res) === JSON.stringify(emptyRes), "ответ совпадает с ответом при отсутствии полей");
      const shown = JSON.stringify({ res, logs: calls.logs, flashes: calls.flashes });
      const point = mf.center || mf.start;
      for (const detail of [mf.id, "rf", "противотанк", "не обнаружено разведкой", String(point.easting), String(point.northing), String(point.lat), String(point.lon)]) {
        assert(!shown.includes(detail), "ответ не раскрывает сведения о поле: " + detail);
      }
      assert(state.engineering.minefields.length === 1, "число минных полей не изменилось");
      assert(JSON.stringify(state.engineering) === before, "инженерное состояние не изменилось");
    }
  }
});

test("3d. Разминирование: ближайшее известное поле имеет приоритет над неизвестными и дальними", () => {
  const { state, orderEngineering } = makeOrderHarness();
  const unit = state.units.find((u) => u.id === "zsu_3sq");
  placeMinefield(state.engineering, { side: "rf", mineType: "ap", center: { lat: unit.position.lat + 0.002, lon: unit.position.lon }, radiusM: 20, detectedBy: { zsu: true } });
  const cleared = placeMinefield(state.engineering, { side: "zsu", mineType: "ap", center: unit.position, radiusM: 10 });
  state.engineering.minefields.find((m) => m.id === cleared.id).breached = true;
  placeMinefield(state.engineering, { side: "rf", mineType: "ap", center: { lat: unit.position.lat + 0.0001, lon: unit.position.lon }, radiusM: 5 });
  const near = placeMinefield(state.engineering, { side: "rf", mineType: "ap", center: { lat: unit.position.lat + 0.0005, lon: unit.position.lon }, radiusM: 20, detectedBy: { zsu: true } });
  const res = orderEngineering("zsu_3sq", "breach");
  assert(res.ok === true, JSON.stringify(res));
  assert(res.breach.minefieldId === near.id, "начат проход в ближайшем известном поле");
});

test("3e. Цепочка: «Мины» открывает панель chain и ставит выбранное заграждение в очередь", () => {
  for (const request of [
    { kind: "mines", layout: "flank_right", mineType: "at", distanceM: 40 },
    { kind: "wire", layout: "front", distanceM: 20 },
  ]) {
    const h = makeChainHarness();
    const stock = JSON.stringify(getEngineeringStock(h.unit));
    h.handleQueuedRadialChoice(h.unit, "def_mines", { label: "Мины" });
    assert(h.calls.panels.length === 1, "панель открыта");
    const panel = h.getPanel();
    assert(panel.mode === "chain", "режим цепочки");
    assert(panel.unit === h.unit && panel.engineeringState === h.state, "переданы отделение и состояние");
    assert(typeof panel.onClose === "function", "обработчик закрытия");
    assert((h.state.orderQueue?.orders || []).filter((o) => o.chain).length === 0, "до подтверждения приказа нет");
    const res = panel.onConfirm(request);
    assert(res && res.ok === true, "приказ поставлен: " + JSON.stringify(res));
    const payload = buildEngineeringOrderPayload(request);
    const orders = h.state.orderQueue.orders.filter((o) => o.unitId === h.unit.id && o.status === "queued");
    assert(orders.length === 1, "одно звено в цепочке");
    assert(orders[0].order.type === "engineering", "тип engineering");
    assert(JSON.stringify(orders[0].order.engineering) === JSON.stringify(payload.engineering), "сохранился выбранный запрос");
    assert(h.state.engineering.minefields.length === 0 && (h.state.engineering.obstacles || []).length === 0, "установка ещё не началась");
    assert(JSON.stringify(getEngineeringStock(h.unit)) === stock, "запас не списан заранее");
    const item = buildChainListModel(h.state, h.unit.id).find((i) => !i.current && i.id === orders[0].id);
    assert(item && item.labelRu === payload.labelRu, "подпись звена: " + JSON.stringify(item));
    assert(h.calls.sequence.indexOf("persist") >= 0 && h.calls.sequence.indexOf("render") > h.calls.sequence.indexOf("persist"), "сохранение и перерисовка");
  }
});

test("3f. Цепочка: отказ движка показывается, ничего не сохраняется и не ставится", () => {
  const h = makeChainHarness();
  h.handleQueuedRadialChoice(h.unit, "def_mines", { label: "Мины" });
  const panel = h.getPanel();

  // Настоящий отказ движка: подразделение удалено до подтверждения.
  h.state.units = h.state.units.filter((u) => u.id !== h.unit.id);
  const real = panel.onConfirm({ kind: "mines", layout: "front", mineType: "ap", distanceM: 30 });
  assert(real.ok === false && real.reason, "движок отказал");
  assert(h.calls.flashes.includes(real.reason), "показана причина движка");
  assert((h.state.orderQueue?.orders || []).filter((o) => o.chain).length === 0, "звено не добавлено");

  h.deps.refuse = { ok: false, entry: null, reason: "refused", reasonRu: "Нельзя поставить это заграждение в цепочку." };
  h.calls.logs.length = 0;
  h.calls.flashes.length = 0;
  const res = panel.onConfirm({ kind: "wire", layout: "front", distanceM: 30 });
  assert(res.ok === false, "отказ возвращён");
  assert(h.calls.flashes.length === 1 && h.calls.flashes[0] === h.deps.refuse.reasonRu, "показан reasonRu");
  assert(h.calls.logs.length === 1 && h.calls.logs[0].text.includes(h.deps.refuse.reasonRu), "reasonRu записан в журнал");
  assert(h.calls.sequence.length === 0, "нет сохранения при отказе");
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

test("6. index.html подключает стиль панели и все локальные ресурсы с версией 20270101-r17", () => {
  const html = read("index.html");
  // release bump r18
  // requirement change 2027-01-01: r19 dark basemap per user
  // requirement change 2027-01-01: r20 cache bump for 10 m terrain per user
  assert(html.includes('"ui/engineering_ui.css?v=20270101-r20"'), "стиль инженерной панели подключён");
  const refs = [...html.matchAll(/(?:href|src)="([^"]+)"/g)].map((m) => m[1]).filter((u) => !/^(https?:)?\/\//.test(u) && !u.startsWith("data:"));
  assert(refs.length >= 9, "локальные ресурсы найдены: " + refs.length);
  // release bump r18
  // requirement change 2027-01-01: r19 dark basemap per user
  // requirement change 2027-01-01: r20 cache bump for 10 m terrain per user
  for (const u of refs) assert(u.includes("?v=20270101-r20"), "версия кэша: " + u);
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
