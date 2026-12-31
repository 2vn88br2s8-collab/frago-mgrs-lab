// tests/poligon_ui.test.mjs — подключение «Полигона» к интерфейсу: точки входа, запуск, оттенок знаков,
// вторая сторона ЗСУ (цвета, радиостанции, подписи), итог боя и пункт «Редактор ОШС».
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as SL from "../ui/mgrs_symbols_layer.js";
import * as PU from "../ui/poligon_ui.js";
import { mountMenuMdmpUI } from "../ui/mgrs_menu_mdmp.js";
import { buildSandboxScenarioWithPersonnel } from "../src/sandbox_personnel_factory.js";
import { createDefaultSandboxSetup, applySandboxScenarioToState, listSandboxStructures } from "../src/quick_battle.js";
import { evaluateSandboxVictory, getVictoryStatusForSide } from "../src/victory.js";
import { createGameState } from "../src/turn_engine.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + ((e && e.stack) || e)); }
}
function assert(c, msg) { if (!c) throw new Error(msg || "assertion failed"); }
function eq(a, b, msg) { if (a !== b) throw new Error((msg || "не равно") + ": " + JSON.stringify(a) + " !== " + JSON.stringify(b)); }

const scenario = buildSandboxScenarioWithPersonnel(createDefaultSandboxSetup({ seed: 11 }));

// ---------------------------------------------------------------- точки входа
test("1. Точки входа называются «Полигон» и открывают экран «Полигона»", () => {
  const app = read("ui/mgrs_app.js");
  const menu = read("ui/mgrs_menu_mdmp.js");
  assert(!menu.includes("Быстрый бой"), "в ui/mgrs_menu_mdmp.js не осталось подписи «Быстрый бой»");
  assert(/data-qb-entry="1">Полигон<\/button>/.test(app), "кнопка бургер-меню подписана «Полигон»");
  assert(app.includes('import { createQuickBattleModal, createPoligonModal } from "./quick_battle_modal.js";'), "импорт createPoligonModal");
  assert(/const poligonModal = createPoligonModal\(\{[\s\S]*?onLaunch: \(scenario, setup\) => \{ loadPoligonScenario\(scenario, setup\); \}/.test(app), "запуск экрана ведёт в loadPoligonScenario");
  assert(/data-qb-entry\]\"\)\) \{\s*if \(openDrawer\) setDrawer\(null\);\s*poligonModal\.open\(\);/.test(app), "бургер-меню открывает экран «Полигона»");
  assert(/onOpenQuickBattle: \(\) => \{[^}]*poligonModal\.open\(\)/.test(app), "пункт MDMP открывает экран «Полигона»");
  assert(menu.includes('button(doc, "mmd-btn mmd-primary", "Полигон", "quick-battle")'), "кнопка в MDMP подписана «Полигон»");
});

test("2. Запуск: buildSandboxScenarioWithPersonnel, затем applySandboxScenarioToState на свежем fireSupport; кэши боя сброшены", () => {
  const app = read("ui/mgrs_app.js");
  const start = app.indexOf("function loadPoligonScenario(");
  assert(start > 0, "есть loadPoligonScenario");
  const body = app.slice(start, app.indexOf("tacticalPanels = mountTacticalPanels({", start));
  assert(body.includes("buildSandboxScenarioWithPersonnel(setup)"), "сценарий собирается buildSandboxScenarioWithPersonnel");
  const build = app.slice(app.indexOf("function buildPoligonLiveState("), start);
  const iFs = build.indexOf("gs.fireSupport = createFireSupportState(");
  const iApply = build.indexOf("applySandboxScenarioToState(gs, scenario)");
  assert(iFs > 0 && iApply > iFs, "свежий fireSupport создаётся до applySandboxScenarioToState");
  assert(!build.includes("addBattery("), "батареи ставит applySandboxScenarioToState, без батарей прежнего режима");
  for (const s of ["clearTurnSummary()", "invalidateCombatStatusCache()", "radial.close()", "closePreTurnSummary()"]) {
    assert(body.includes(s), "сброс при старте: " + s);
  }
});

test("3. Сценарий «Полигона» переносится в состояние: профили сторон, условия, батареи обеих сторон ЗСУ", () => {
  const gs = createGameState({ units: scenario.units, seed: scenario.seed, playerSide: "zsu" });
  gs.fireSupport = undefined;
  applySandboxScenarioToState(gs, scenario);
  eq(gs.mode, "poligon");
  eq(gs.sideProfiles.rf.faction, "zsu");
  eq(gs.sideProfiles.rf.symbolTone, "dark_blue");
  assert(gs.sandboxVictory && Array.isArray(gs.sandboxVictory.conditions), "условия победы перенесены");
  const rfB = gs.fireSupport.batteries.filter((b) => b.side === "rf");
  assert(rfB.length > 0, "есть батареи второй стороны");
  for (const b of rfB) {
    assert(!/РФ/.test(b.nameRu), "название батареи без «РФ»: " + b.nameRu);
    assert(/ЗСУ/.test(b.nameRu), "название батареи украинской стороны: " + b.nameRu);
  }
  for (const u of gs.units.filter((x) => x.side === "rf")) {
    eq(u.faction, "zsu", "фракция второй стороны " + u.id);
    eq(u.symbolTone, "dark_blue", "оттенок второй стороны " + u.id);
    assert(!/azart/i.test(String(u.radioId)), "радиостанция второй стороны украинская: " + u.radioId);
  }
});

// ---------------------------------------------------------------- оттенок знаков
function viewport(zoom = 14) {
  return { zoom, dpr: 1, width: 800, height: 600, worldToScreen: (lat, lon) => ({ x: 400 + (lon - 30.2) * 40000, y: 300 - (lat - 50.6) * 40000 }) };
}
function mockCtx() {
  const strokes = [];
  const fills = [];
  const ctx = {
    fillStyle: "", strokeStyle: "", lineWidth: 1, font: "", globalAlpha: 1,
    save() {}, restore() {}, beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, arc() {}, ellipse() {},
    rect() {}, roundRect() {}, translate() {}, rotate() {}, setLineDash() {}, drawImage() {},
    measureText(s) { return { width: String(s).length * 6.5 }; },
    fillText() {},
    fill() { fills.push(String(ctx.fillStyle)); },
    stroke() { strokes.push(String(ctx.strokeStyle)); },
  };
  return { ctx, strokes, fills };
}

test("4. Оттенок входит в ключи кэша SVG техники и подразделения; SVG получает data-symbol-tone", () => {
  const base = { id: "u1", side: "rf", unitClass: "infantry", echelon: "squad" };
  const plain = SL.buildUnitSymbolDescriptor(base, {});
  const toned = SL.buildUnitSymbolDescriptor({ ...base, symbolTone: "dark_blue" }, {});
  assert(plain.key !== toned.key, "ключи подразделения различаются по оттенку");
  assert(toned.key.endsWith("|dark_blue"), "ключ содержит оттенок: " + toned.key);
  eq(toned.tone, "dark_blue");
  assert(!plain.buildSvg().includes('data-symbol-tone="dark_blue"'), "без оттенка знака dark_blue нет");
  const svg = toned.buildSvg();
  assert(svg.includes('data-symbol-tone="dark_blue"'), "symbolTone передан в renderUnitSvg");
  assert(svg.includes('<rect') && !svg.includes('<polygon'), "тонированное подразделение второй стороны — прямоугольная дружественная рамка");

  const veh = { id: "v1", side: "rf", kind: "vehicle", profileId: "bmp_2" };
  const vPlain = SL.buildUnitSymbolDescriptor(veh, {});
  const vToned = SL.buildUnitSymbolDescriptor(veh, { symbolTone: "dark_blue" });
  eq(vPlain.kind, "vehicle");
  assert(vPlain.key !== vToned.key && vToned.key.endsWith("|dark_blue"), "ключ техники содержит оттенок");
  assert(vToned.buildSvg().includes('data-symbol-tone="dark_blue"'), "symbolTone передан в renderVehicleSvg");

  const src = read("ui/mgrs_symbols_layer.js");
  const calls = src.match(/natoRenderer\.render(Unit|Vehicle|Soldier)Svg\([^;]*?\)\)?;/gs) || [];
  const renderCalls = src.split(/natoRenderer\.render(?:Unit|Vehicle|Soldier)Svg\(/).slice(1);
  assert(renderCalls.length >= 6, "найдены вызовы рендерера: " + renderCalls.length);
  for (const c of renderCalls) {
    const stmt = c.slice(0, c.indexOf(";"));
    assert(stmt.includes("symbolTone: tone"), "каждый вызов рендерера, включая catch, передаёт symbolTone: " + stmt.slice(0, 120));
  }
  void calls;
});

test("5. Бойцы получают оттенок своего отделения; ключи кэша после отрисовки содержат оттенок", () => {
  SL.clearSymbolCache();
  const soldiers = Array.from({ length: 6 }, (_, i) => ({ id: "s" + i, side: "rf", faction: "zsu", currentWeapon: "ak74", alive: true }));
  const unit = { id: "rf_sq", side: "rf", faction: "zsu", symbolTone: "dark_blue", unitClass: "infantry", echelon: "squad", position: { lat: 50.6, lon: 30.2 }, soldiers, tacticalAction: "attack" };
  const plainUnit = { ...unit, id: "zsu_sq", side: "zsu", symbolTone: "blue", soldiers: soldiers.map((s) => ({ ...s, side: "zsu" })) };
  const { ctx } = mockCtx();
  SL.renderSymbols(ctx, [plainUnit], viewport(17), {});
  const keysPlain = SL.getSymbolCacheKeys();
  SL.renderSymbols(ctx, [unit], viewport(17), {});
  const keys = SL.getSymbolCacheKeys().filter((k) => !keysPlain.includes(k));
  assert(keys.some((k) => k.startsWith("unit|") && k.endsWith("|dark_blue")), "ключ подразделения с оттенком: " + keys.join(", "));
  const soldierKeys = keys.filter((k) => k.startsWith("soldier|"));
  assert(soldierKeys.length > 0, "бойцы попали в кэш: " + keys.join(", "));
  assert(soldierKeys.every((k) => k.endsWith("|dark_blue")), "бойцы получили оттенок отделения: " + soldierKeys.join(", "));
  assert(keysPlain.filter((k) => k.startsWith("soldier|")).every((k) => !k.endsWith("|dark_blue")), "бойцы обычной стороны без оттенка");
});

test("6. Запасная отрисовка и стрелки отделения: тонированный отряд синий, без красного", () => {
  const soldiers = Array.from({ length: 6 }, (_, i) => ({ id: "s" + i, side: "rf", currentWeapon: "ak74", alive: true }));
  const unit = { id: "rf_sq", side: "rf", faction: "zsu", symbolTone: "dark_blue", unitClass: "infantry", echelon: "squad", position: { lat: 50.6, lon: 30.2 }, soldiers, tacticalAction: "attack" };
  SL.clearSymbolCache();
  const a = mockCtx();
  SL.renderSymbols(a.ctx, [unit], viewport(17), {});
  const colors = [...a.strokes, ...a.fills].join(" ").toLowerCase();
  assert(!/#ff8080|#dc2626|#c81e1e|#cc1111|255, 128, 128|248, 113, 113/.test(colors), "нет красных цветов противника: " + colors);
  assert(colors.includes("#4fb3e8"), "есть тёмно-синий цвет тонированного отряда: " + colors);

  const hostile = { ...unit, id: "rf_old", symbolTone: undefined, faction: undefined };
  const b = mockCtx();
  SL.renderSymbols(b.ctx, [hostile], viewport(17), {});
  const hc = [...b.strokes, ...b.fills].join(" ").toLowerCase();
  assert(/#ff8080|#dc2626|#c81e1e|#cc1111|255, 128, 128/.test(hc), "обычный противник по-прежнему красный: " + hc);

  const src = read("ui/mgrs_symbols_layer.js");
  assert(/dark_blue: Object\.freeze\(\{/.test(src), "в SIDE_PALETTE есть синяя палитра для тонированных");
  assert(/function drawFallbackUnitCanvas[\s\S]*?paletteFor\(descriptor\.aff, descriptor\.tone\)/.test(src), "drawFallbackUnitCanvas использует палитру оттенка");
  assert(/function squadArrowStroke\(aff, tone/.test(src), "squadArrowStroke принимает оттенок");
});

// ---------------------------------------------------------------- вторая сторона ЗСУ
test("7. Вторая сторона ЗСУ: не HOSTILE_COLOR, украинская радиостанция КП, подписи из sideProfiles", () => {
  const st = { mode: "poligon", sideProfiles: scenario.sideProfiles };
  const rfUnit = scenario.units.find((u) => u.side === "rf");
  const color = PU.unitSideColor(rfUnit, st, "#93c5fd", "#fca5a5");
  assert(color !== "#fca5a5", "цвет второй стороны не HOSTILE_COLOR");
  eq(color, PU.POLIGON_DARK_BLUE_COLOR);
  eq(PU.unitSideColor({ side: "rf" }, {}, "#93c5fd", "#fca5a5"), "#fca5a5", "вне «Полигона» противник прежний");
  eq(PU.poligonHqRadioId(st, "rf", "azart_r187p1"), "l3harris_falcon3");
  eq(PU.sideLabelRu(st, "rf"), scenario.sideProfiles.rf.labelRu);
  eq(PU.sideLabelRu(st, "zsu"), scenario.sideProfiles.zsu.labelRu);
  eq(PU.sideLabelRu({}, "rf"), "РФ");
  eq(PU.relabelSideText("Управление отрядами РФ запрещено", st), "Управление отрядами " + scenario.sideProfiles.rf.labelRu + " запрещено");
  eq(PU.relabelSideText("ВС РФ: 3", st), scenario.sideProfiles.rf.labelRu + ": 3");
  eq(PU.relabelSideText("Управление отрядами РФ запрещено", {}), "Управление отрядами РФ запрещено");

  const app = read("ui/mgrs_app.js");
  const build = app.slice(app.indexOf("function buildPoligonLiveState("), app.indexOf("function loadPoligonScenario("));
  assert(build.includes("color: unitSideColor("), "цвет отрядов «Полигона» через unitSideColor");
  assert(build.includes('poligonHqRadioId(profState, "rf", "azart_r187p1")'), "КП второй стороны получает украинскую радиостанцию");
  assert(app.includes("flashEl.textContent = relabelSideText(text, state);"), "всплывающие сообщения с подписями сторон");
  assert(app.includes("promptText.textContent = relabelSideText(text, state);"), "подсказки с подписями сторон");
  const roster = read("ui/mgrs_card_roster.js");
  assert(roster.includes("isPoligonState(state) ? sideLabelRu(state"), "карточка берёт подпись стороны из sideProfiles");
});

// ---------------------------------------------------------------- итог боя
test("8. Итог боя: без результата ничего не показывается, результат показывается с подписями сторон", () => {
  const st = { mode: "poligon", sideProfiles: scenario.sideProfiles, sandboxVictory: scenario.sandboxVictory, turn: 1, units: scenario.units };
  eq(PU.readSandboxVictoryResult(st), null, "условия победы — ещё не итог");
  eq(PU.sandboxVictoryBannerText(st), null);
  eq(PU.sandboxVictoryAarHtml(st), "");
  eq(PU.sandboxVictoryBannerText({ turn: 3 }), null, "без sandboxVictory итога нет");

  const withResult = { ...st, turn: 20, sideTasks: scenario.sideTasks, doctrineConfig: scenario.doctrineConfig, maxTurns: scenario.maxTurns, playerSide: "zsu" };
  const text = PU.sandboxVictoryBannerText(withResult);
  assert(text && text.includes(scenario.sideProfiles.zsu.labelRu), "победитель подписан из sideProfiles: " + text);
  assert(!/РФ/.test(text.replace(/ЗСУ/g, "")), "нет подписи «РФ»: " + text);
  assert(PU.sandboxVictoryAarHtml(withResult).includes('data-aar-section="poligon-result"'), "блок итога в разборе боя");

  const shapedText = PU.sandboxVictoryBannerText(withResult);
  assert(shapedText && shapedText.includes(scenario.sideProfiles.zsu.labelRu) && shapedText.startsWith("Победа:"), "итог стороны из getVictoryStatusForSide: " + shapedText);
  assert(!/ход захвата|в процессе|прогресс/i.test(shapedText), "только финальный результат: " + shapedText);
  const onlyStatus = { ...st, victoryStatus: { status: "finished", winnerSide: "rf", result: { winner: "rf" }, reasonRu: "x", turn: 20 } };
  eq(PU.sandboxVictoryBannerText(onlyStatus), null, "state.victoryStatus не источник итога «Полигона»");
  const onlyConditions = { ...st, sandboxVictory: { ...scenario.sandboxVictory, status: "finished", result: { winner: "rf" } } };
  eq(PU.sandboxVictoryBannerText(onlyConditions), null, "state.sandboxVictory не источник итога «Полигона»");
  const injected = { ...st, sandboxVictoryResult: { status: "finished", winnerSide: "draw", result: "sandbox_deadline", reasonRu: "Срок истёк.", turn: 20 } };
  eq(PU.sandboxVictoryBannerText(injected), null, "sandboxVictoryResult сам по себе не источник итога");
  for (const task of ["defense", "attack"]) {
    const drawSetup = createDefaultSandboxSetup({ seed: 11 });
    drawSetup.sides.zsu.task = { type: task };
    drawSetup.sides.rf.task = { type: task };
    const drawScenario = buildSandboxScenarioWithPersonnel(drawSetup);
    const drawState = createGameState({ units: drawScenario.units, seed: 11 });
    applySandboxScenarioToState(drawState, drawScenario);
    drawState.turn = drawState.maxTurns;
    for (const side of ["zsu", "rf"]) {
      const vs = getVictoryStatusForSide(drawState, side);
      assert(vs.status === "finished" && vs.result && vs.result.winner === "draw", "движок даёт ничью для " + side + ": " + JSON.stringify(vs.result));
      const view = { ...drawState, playerSide: side };
      const banner = PU.sandboxVictoryBannerText(view);
      assert(banner && banner.startsWith("Ничья"), "баннер ничьей для " + side + ": " + banner);
      assert(banner.includes(vs.result.reasonRu), "баннер ничьей содержит причину движка для " + side + ": " + banner);
      const aar = PU.sandboxVictoryAarHtml(view);
      assert(aar.includes("Ничья") && aar.includes(vs.result.reasonRu), "разбор боя показывает ничью для " + side + ": " + aar);
    }
  }
  const progress = { ...st, sandboxVictoryResult: { status: "in_progress", result: null } };
  eq(PU.sandboxVictoryBannerText(progress), null, "незавершённый бой без итога");

  const app = read("ui/mgrs_app.js");
  assert(app.includes("const text = sandboxVictoryBannerText(state);"), "баннер читает итог «Полигона»");
  assert(app.includes("const poligonResultHtml = sandboxVictoryAarHtml(state, esc);"), "разбор боя показывает итог «Полигона»");
  void evaluateSandboxVictory;
});

// ---------------------------------------------------------------- редактор ОШС
class MockElement {
  constructor(doc, tag) {
    this.ownerDocument = doc; this.tagName = String(tag).toUpperCase(); this.children = []; this.parentNode = null;
    this.attributes = {}; this.className = ""; this._text = ""; this._listeners = new Map(); this.hidden = false; this.disabled = false;
    this.style = {}; this.dataset = {};
  }
  setAttribute(k, v) { this.attributes[k] = String(v); if (k === "hidden") this.hidden = true; }
  getAttribute(k) { return k in this.attributes ? this.attributes[k] : null; }
  hasAttribute(k) { return k in this.attributes; }
  removeAttribute(k) { delete this.attributes[k]; if (k === "hidden") this.hidden = false; }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  contains(x) { let n = x; while (n) { if (n === this) return true; n = n.parentNode; } return false; }
  set textContent(v) { this._text = v == null ? "" : String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
  set innerHTML(v) { this._html = String(v); }
  get innerHTML() { return this._html || ""; }
  addEventListener(t, fn) { if (!this._listeners.has(t)) this._listeners.set(t, []); this._listeners.get(t).push(fn); }
  removeEventListener(t, fn) { this._listeners.set(t, (this._listeners.get(t) || []).filter((f) => f !== fn)); }
  dispatchEvent(ev) { ev.target = ev.target || this; let n = this; while (n) { for (const fn of [...(n._listeners.get(ev.type) || [])]) fn(ev); n = n.parentNode; } return true; }
  click() { if (!this.disabled) this.dispatchEvent({ type: "click", target: this, preventDefault() {}, stopPropagation() {} }); }
  focus() {}
  matches(sel) {
    return String(sel).split(",").map((s) => s.trim()).filter(Boolean).some((s) => {
      const parts = s.match(/^[a-zA-Z][\w-]*|\.[\w-]+|\[[^\]]+\]/g) || [];
      if (parts.join("") !== s) return false;
      return parts.every((p) => {
        if (p[0] === ".") return this.className.split(/\s+/).includes(p.slice(1));
        if (p[0] === "[") { const m = /^\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]$/.exec(p); if (!m) return false; return m[1] in this.attributes && (m[2] === undefined || this.attributes[m[1]] === m[2]); }
        return this.tagName === p.toUpperCase();
      });
    });
  }
  descendants() { const out = []; const walk = (n) => { for (const c of n.children) { out.push(c); walk(c); } }; walk(this); return out; }
  querySelectorAll(sel) { return this.descendants().filter((n) => n.matches(sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  closest(sel) { let n = this; while (n) { if (n.matches && n.matches(sel)) return n; n = n.parentNode; } return null; }
}

test("9. Главное меню: пункт «Редактор ОШС» открывает редактор со штатами «Полигона»", () => {
  const doc = { createElement: (tag) => new MockElement(doc, tag), body: null, querySelectorAll: () => [], head: null };
  doc.body = new MockElement(doc, "body");
  doc.head = new MockElement(doc, "head");
  doc.documentElement = doc.head;
  const root = new MockElement(doc, "div");
  doc.body.appendChild(root);
  const ctl = mountMenuMdmpUI({ rootEl: root, document: doc, getWorld: () => null });
  ctl.open("main");
  const btn = root.querySelector('[data-mmd="orbat-editor"]');
  assert(btn, "пункт «Редактор ОШС» есть в главном меню");
  assert(btn.textContent.includes("Редактор ОШС"), "подпись пункта");
  btn.click();
  const editor = doc.body.querySelector(".obe-overlay");
  assert(editor, "редактор ОШС открыт в body");
  eq(ctl.isOpen(), false, "меню закрыто на время работы редактора");
  const html = editor.innerHTML + editor.textContent;
  const structures = listSandboxStructures();
  assert(structures.length > 0, "есть штаты");
  assert(structures.some((s) => html.includes(s.name)), "редактор показывает штаты «Полигона»");
  const menu = read("ui/mgrs_menu_mdmp.js");
  assert(menu.includes("structures: listSandboxStructures()"), "structures: listSandboxStructures()");
  assert(!menu.includes("setCustomStructureProvider"), "подключение пользовательских штатов не дублируется в интерфейсе");
});

test("10. Инженерные знаки: оттенки второй стороны ЗСУ передаются только в «Полигоне»", () => {
  const src = read("ui/mgrs_map_layer.js");
  const extract = (name) => {
    const start = src.indexOf("function " + name + "(st) {");
    assert(start >= 0, "есть " + name);
    const end = src.indexOf("\n  }\n", start);
    assert(end > start, "конец " + name);
    return src.slice(start, end + 4);
  };
  const calls = [];
  const deps = {
    ctx: {},
    layerFlags: { engineering: true, units: true },
    engineeringViewOf: () => ({ items: [] }),
    metersPerPixelAt: () => 1,
    centerLat: 50.6,
    zoom: 14,
    projectSensorPoint: () => ({ x: 0, y: 0 }),
    previewPointOf: () => ({ lat: 50.6, lon: 30.2 }),
    visibleUnitsOf: () => [],
    drawEngineeringOnCanvas: (ctx, view, options) => calls.push({ name: "drawEngineeringOnCanvas", options }),
    drawEngineeringCoverIndicators: (ctx, view, options) => calls.push({ name: "drawEngineeringCoverIndicators", options }),
    engineeringSideToneOptions: PU.engineeringSideToneOptions,
  };
  const layer = new Function(...Object.keys(deps), extract("drawEngineeringLayer") + "\n" + extract("drawEngineeringCoverLayer")
    + "\nreturn { drawEngineeringLayer, drawEngineeringCoverLayer };")(...Object.values(deps));
  const run = (st) => {
    calls.length = 0;
    layer.drawEngineeringLayer(st);
    layer.drawEngineeringCoverLayer(st);
    eq(calls.length, 2, "оба инженерных слоя отрисованы");
    eq(calls[0].name, "drawEngineeringOnCanvas");
    eq(calls[1].name, "drawEngineeringCoverIndicators");
    return calls.map((c) => c.options);
  };
  for (const o of run({ mode: "poligon", sideProfiles: scenario.sideProfiles })) {
    eq(JSON.stringify(o.sideTones), JSON.stringify({ rf: "dark_blue" }), "«Полигон»: оттенок второй стороны");
  }
  const outside = [
    { units: [] },
    { mode: "campaign", sideProfiles: { zsu: { faction: "zsu", symbolTone: "blue" } } },
    { mode: "campaign", sideProfiles: { rf: { faction: "rf", symbolTone: "dark_blue" } } },
    { mode: "poligon", sideProfiles: { rf: { faction: "rf" } } },
  ];
  for (const st of outside) {
    for (const o of run(st)) assert(!("sideTones" in o), "sideTones передаётся только для второй стороны ЗСУ в «Полигоне»: " + JSON.stringify(st));
  }
});

// ---------------------------------------------------------------- гигиена
test("10a. Ничья движка (winnerSide null, result draw) показывается как «Ничья» в баннере и разборе боя", () => {
  const st = { mode: "poligon", sideProfiles: scenario.sideProfiles, sandboxVictory: scenario.sandboxVictory, units: scenario.units, sideTasks: scenario.sideTasks, doctrineConfig: scenario.doctrineConfig, maxTurns: scenario.maxTurns, playerSide: "zsu", turn: 20 };
  const text = PU.sandboxVictoryBannerText(st);
  assert(text && text.startsWith("Победа: "), "баннер показывает финальный результат: " + text);
  const aar = PU.sandboxVictoryAarHtml(st);
  assert(aar.includes(text), "разбор боя показывает итог: " + aar);
  assert(!/progress|в процессе|ход захвата/i.test(aar), "разбор без прогресса");
  const early = { ...st, turn: 1 };
  eq(PU.sandboxVictoryBannerText(early), null, "до завершения итога нет");
  const injected = { ...st, turn: 1, sandboxVictoryResult: { status: "finished", winnerSide: "zsu", result: "win", turn: 20 } };
  eq(PU.sandboxVictoryBannerText(injected), null, "сохранённый sandboxVictoryResult не подменяет getVictoryStatusForSide");
  const drawSetup = createDefaultSandboxSetup({ seed: 11 });
  drawSetup.sides.zsu.task = { type: "defense" };
  drawSetup.sides.rf.task = { type: "defense" };
  const drawScenario = buildSandboxScenarioWithPersonnel(drawSetup);
  const drawState = createGameState({ units: drawScenario.units, seed: 11 });
  applySandboxScenarioToState(drawState, drawScenario);
  drawState.turn = drawState.maxTurns;
  for (const side of ["zsu", "rf"]) {
    const vs = getVictoryStatusForSide({ ...drawState, playerSide: side }, side);
    assert(vs.result && vs.result.winner === "draw", "ничья движка для " + side);
    const view = { ...drawState, playerSide: side };
    const banner = PU.sandboxVictoryBannerText(view);
    eq(banner, "Ничья · " + vs.result.reasonRu, "баннер ничьей движка для " + side);
    assert(PU.sandboxVictoryAarHtml(view).includes(banner), "разбор боя показывает ничью движка для " + side);
  }
});

test("11. Гигиена изменённых файлов", () => {
  const needle = ["Math", "random("].join(".");
  for (const f of ["ui/mgrs_app.js", "ui/mgrs_menu_mdmp.js", "ui/mgrs_symbols_layer.js", "ui/mgrs_card_roster.js", "ui/mgrs_map_layer.js", "ui/mgrs_legend_tooltip.js", "ui/poligon_ui.js", "tests/poligon_ui.test.mjs"]) {
    const txt = read(f);
    assert(!txt.includes(needle), f + ": случайность без потока партии");
    assert(!txt.includes("\u0411\u0420\u041e"), f + ": запрещённая аббревиатура");
    assert(!txt.includes("ОО" + "ВТ"), f + ": лишняя О");
  }
});

console.log("\npoligon_ui: " + passed + " passed, " + failed + " failed");
if (failed) process.exitCode = 1;
