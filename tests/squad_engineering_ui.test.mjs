// tests/squad_engineering_ui.test.mjs — тесты панели выбора заграждений (ui/engineering_ui.js)
// и блока остатка инженерного запаса (renderEngineeringStock, ui/engineering_ui.css).
// Запуск: node tests/squad_engineering_ui.test.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as E from "../src/engineering.js";
import { openEngineeringPanel, renderEngineeringStock } from "../ui/engineering_ui.js";
const FORBIDDEN_ABBR = "\u0411\u0420\u041E";
const FORBIDDEN_ABBR_RE = new RegExp("(?<![\\p{L}\\p{N}_])" + FORBIDDEN_ABBR + "(?![\\p{L}\\p{N}_])", "u");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ANCHOR = { lat: 50.6025, lon: 30.1895 };

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log("  PASS  " + name);
  } catch (e) {
    failed++;
    console.log("  FAIL  " + name + " :: " + String(e && e.stack ? e.stack : e).split("\n").slice(0, 6).join("\n        "));
  }
}

// Минимальный DOM-мок в стиле tests/order_chain_ui.test.mjs
class MockElement {
  constructor(doc, tag) {
    this.ownerDocument = doc;
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.className = "";
    this._text = "";
    this._listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.type = "";
    this.value = "";
    this.style = {};
  }
  setAttribute(k, v) { this.attributes[k] = String(v); if (k === "hidden") this.hidden = true; }
  getAttribute(k) { return k in this.attributes ? this.attributes[k] : null; }
  hasAttribute(k) { return k in this.attributes; }
  removeAttribute(k) { delete this.attributes[k]; if (k === "hidden") this.hidden = false; }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  set textContent(v) { this._text = v == null ? "" : String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
  addEventListener(type, fn) { if (!this._listeners.has(type)) this._listeners.set(type, []); this._listeners.get(type).push(fn); }
  removeEventListener(type, fn) { if (!this._listeners.has(type)) return; this._listeners.set(type, this._listeners.get(type).filter((x) => x !== fn)); }
  dispatchEvent(ev) { for (const fn of (this._listeners.get(ev.type) || [])) fn(ev); }
  click() { if (!this.disabled) this.dispatchEvent({ type: "click", target: this }); }
  findAll(pred, out = []) {
    if (pred(this)) out.push(this);
    for (const c of this.children) c.findAll(pred, out);
    return out;
  }
  find(pred) { return this.findAll(pred)[0] || null; }
}

function createMockDoc() {
  const doc = {
    _listeners: new Map(),
    createElement(tag) { return new MockElement(doc, tag); },
    addEventListener(type, fn) { if (!this._listeners.has(type)) this._listeners.set(type, []); this._listeners.get(type).push(fn); },
    removeEventListener(type, fn) { if (!this._listeners.has(type)) return; this._listeners.set(type, this._listeners.get(type).filter((x) => x !== fn)); },
    dispatchEvent(ev) { for (const fn of (this._listeners.get(ev.type) || [])) fn(ev); },
  };
  doc.body = doc.createElement("body");
  return doc;
}

function makeUnit(stock) {
  const u = { id: "z1", name: "1-е отделение", side: "zsu", alive: true, position: ANCHOR };
  if (stock) u.engineeringStock = { ...stock };
  return u;
}

const byAttr = (root, attr, val) => root.find((el) => el.getAttribute(attr) === val);

test("renderEngineeringStock: выводит остаток ПП, ПТ и проволоки без изменения unit", () => {
  const u = makeUnit();
  const html = renderEngineeringStock(u);
  assert.equal("engineeringStock" in u, false, "renderEngineeringStock не должен мутировать unit");
  assert.ok(html.includes("ПП мины") && html.includes("30 шт."));
  assert.ok(html.includes("ПТ мины") && html.includes("12 шт."));
  assert.ok(html.includes("Проволока") && html.includes("150 м"));

  const emptyHtml = renderEngineeringStock(makeUnit({ apMines: 0, atMines: 4, wireM: 0 }));
  assert.ok(emptyHtml.includes("is-empty"), "нулевой остаток должен подсвечиваться");
});

test("openEngineeringPanel (mode='now'): выбор мин/проволоки, ПТ/ПП, расположения, удаления, сводка и onConfirm", () => {
  const doc = createMockDoc();
  const container = doc.createElement("div");
  const es = E.createEngineeringState({ seed: 5 });
  const u = makeUnit();
  let confirmed = null;

  const panel = openEngineeringPanel({
    doc,
    container,
    unit: u,
    engineeringState: { engineering: es }, // проверяем поддержку полного state игры
    mode: "now",
    onConfirm: (req) => { confirmed = req; },
  });

  assert.equal(container.children.length, 1);
  assert.equal(panel.element, container.children[0]);

  const confirmBtn = byAttr(panel.element, "data-action", "confirm");
  assert.equal(confirmBtn.textContent, "Установить");
  assert.equal(confirmBtn.disabled, false);

  // Сводка показывает остаток, расход, остаток после и время установки
  assert.ok(byAttr(panel.element, "data-field", "stock-before").textContent.includes("30 шт."));
  assert.ok(byAttr(panel.element, "data-field", "cost").textContent.includes("20 шт."));
  assert.ok(byAttr(panel.element, "data-field", "stock-after").textContent.includes("10 шт."));
  assert.ok(byAttr(panel.element, "data-field", "duration").textContent.includes("20 мин"));

  // Переключаем на ПТ мины, оба фланга, удаление 40 м
  byAttr(panel.element, "data-mine-type", "at").click();
  byAttr(panel.element, "data-layout", "flanks_both").click();
  byAttr(panel.element, "data-distance", "40").click();

  assert.ok(byAttr(panel.element, "data-field", "stock-before").textContent.includes("12 шт."));
  assert.ok(byAttr(panel.element, "data-field", "cost").textContent.includes("8 шт."));
  assert.ok(byAttr(panel.element, "data-field", "duration").textContent.includes("30 мин"));

  confirmBtn.click();
  assert.deepEqual(confirmed, { kind: "mines", layout: "flanks_both", mineType: "at", distanceM: 40 });
  assert.equal(container.children.length, 0, "после подтверждения панель закрывается");
});

test("openEngineeringPanel (mode='chain'): кнопка «В цепочку» и запрос для проволоки без mineType", () => {
  const doc = createMockDoc();
  const container = doc.createElement("div");
  const es = E.createEngineeringState({ seed: 6 });
  const u = makeUnit();
  let confirmed = null;

  const panel = openEngineeringPanel({
    doc,
    container,
    unit: u,
    engineeringState: es, // проверяем поддержку прямого engineeringState
    mode: "chain",
    onConfirm: (req) => { confirmed = req; },
  });

  const confirmBtn = byAttr(panel.element, "data-action", "confirm");
  assert.equal(confirmBtn.textContent, "В цепочку");

  // Переключаем на проволоку — секция выбора типа мин скрывается
  byAttr(panel.element, "data-kind", "wire").click();
  const mineSec = byAttr(panel.element, "data-section", "mine-type");
  assert.equal(mineSec.hidden, true);

  byAttr(panel.element, "data-layout", "flank_left").click();
  const range = byAttr(panel.element, "data-field", "distance-range");
  range.value = "25";
  range.dispatchEvent({ type: "input", target: range });
  assert.equal(byAttr(panel.element, "data-field", "distance-value").textContent, "25 м");

  confirmBtn.click();
  assert.deepEqual(confirmed, { kind: "wire", layout: "flank_left", distanceM: 25 });
  assert.equal("mineType" in confirmed, false);
});

test("недоступные варианты выключены с причиной; закрытие вызывает onClose", () => {
  const doc = createMockDoc();
  const container = doc.createElement("div");
  const es = E.createEngineeringState({ seed: 7 });
  // ПП мин хватает только на фланг (10), на фронт (20) — нет; ПТ мин 0; проволоки 0
  const u = makeUnit({ apMines: 10, atMines: 0, wireM: 0 });
  let closedCount = 0;

  const panel = openEngineeringPanel({
    doc,
    container,
    unit: u,
    engineeringState: es,
    mode: "now",
    onClose: () => { closedCount++; },
  });

  const wireBtn = byAttr(panel.element, "data-kind", "wire");
  assert.equal(wireBtn.disabled, true);
  assert.ok(wireBtn.getAttribute("data-disabled-reason").includes("Недостаточно"));

  const atBtn = byAttr(panel.element, "data-mine-type", "at");
  assert.equal(atBtn.disabled, true);
  assert.ok(atBtn.getAttribute("data-disabled-reason").includes("Недостаточно"));

  const frontBtn = byAttr(panel.element, "data-layout", "front");
  assert.equal(frontBtn.disabled, true);
  assert.ok(frontBtn.getAttribute("data-disabled-reason").includes("20"));

  // Автоматически должен выбраться доступный фланг, подтверждение активно
  const leftBtn = byAttr(panel.element, "data-layout", "flank_left");
  assert.equal(leftBtn.disabled, false);
  assert.equal(byAttr(panel.element, "data-action", "confirm").disabled, false);

  byAttr(panel.element, "data-action", "close").click();
  assert.equal(closedCount, 1);
  assert.equal(container.children.length, 0);

  // Повторный close() идемпотентен
  panel.close();
  assert.equal(closedCount, 1);
});

test("полностью пустой запас выключает кнопку подтверждения и показывает причину", () => {
  const doc = createMockDoc();
  const container = doc.createElement("div");
  const panel = openEngineeringPanel({
    doc,
    container,
    unit: makeUnit({ apMines: 0, atMines: 0, wireM: 0 }),
    engineeringState: E.createEngineeringState({ seed: 8 }),
    mode: "now",
  });
  const confirmBtn = byAttr(panel.element, "data-action", "confirm");
  assert.equal(confirmBtn.disabled, true);
  const reasonEl = byAttr(panel.element, "data-field", "reason");
  assert.equal(reasonEl.hidden, false);
  assert.ok(reasonEl.textContent.includes("Недостаточно"));
  panel.close();
});

test("ui/engineering_ui.css: тёмный тактический стиль, крупные кнопки для 390×844, без горизонтальной прокрутки и без запрещённого сокращения", () => {
  const css = fs.readFileSync(path.join(ROOT, "ui/engineering_ui.css"), "utf8");
  assert.ok(css.includes("#12161c"), "тёмный фон");
  assert.ok(css.includes("overflow-x: hidden"), "без горизонтальной прокрутки");
  assert.ok(css.includes("min-height: 44px") || css.includes("min-height: 48px"), "крупные кнопки для касания");
  assert.ok(css.includes("@media (max-width: 420px)"), "адаптация под экран 390×844");
  assert.equal(FORBIDDEN_ABBR_RE.test(css), false, "не использовать запрещённое сокращение");
});

console.log("\n[squad_engineering_ui] Итого: " + passed + "/" + (passed + failed) + " пройдено, " + failed + " провалено");
if (failed > 0) process.exit(1);
