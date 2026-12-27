// tests/mgrs_legend_tooltip.test.mjs — тест легенды условных знаков и активных слоёв через тултип.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  LEGEND_TOOLTIP_CONTRACT_VERSION,
  describeUnitSymbol,
  describeActiveLayers,
  computeTooltipPosition,
  createLegendTooltip,
} from "../ui/mgrs_legend_tooltip.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

let passed = 0;
let failed = 0;
const pending = [];
function test(name, fn) {
  pending.push(Promise.resolve().then(fn).then(
    () => { passed += 1; console.log("  PASS  " + name); },
    (err) => { failed += 1; console.log("  FAIL  " + name + "\n        " + String(err && err.stack || err).split("\n").slice(0, 6).join("\n        ")); },
  ));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------ минимальный DOM-мок

class MockEventTarget {
  constructor() { this._listeners = new Map(); }
  addEventListener(type, fn, opts) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push({ fn, capture: Boolean(opts && (opts === true || opts.capture)) });
  }
  removeEventListener(type, fn) {
    const arr = this._listeners.get(type);
    if (!arr) return;
    this._listeners.set(type, arr.filter((l) => l.fn !== fn));
  }
  listenerCount() {
    let n = 0;
    for (const arr of this._listeners.values()) n += arr.length;
    return n;
  }
  dispatchEvent(ev) {
    ev.target = ev.target || this;
    const chain = [];
    let n = this;
    while (n) { chain.push(n); n = n.parentNode || null; }
    const call = (node, capture) => {
      for (const l of [...(node._listeners.get(ev.type) || [])]) if (l.capture === capture) l.fn(ev);
    };
    for (let i = chain.length - 1; i >= 0; i -= 1) call(chain[i], true);
    for (const node of chain) call(node, false);
    return true;
  }
}

class MockElement extends MockEventTarget {
  constructor(doc, tag) {
    super();
    this.ownerDocument = doc;
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.className = "";
    this.innerHTML = "";
    this.dataset = {};
    this._w = 0;
    this._h = 0;
    this.style = { cssText: "" };
    Object.defineProperty(this.style, "cssText", {
      get() { return this._css || ""; },
      set(v) {
        this._css = String(v);
        for (const part of this._css.split(";")) {
          const i = part.indexOf(":");
          if (i < 0) continue;
          const k = part.slice(0, i).trim().replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          this[k] = part.slice(i + 1).trim();
        }
      },
    });
  }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return k in this.attributes ? this.attributes[k] : null; }
  appendChild(c) { c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; }
  contains(x) { let n = x; while (n) { if (n === this) return true; n = n.parentNode; } return false; }
  matches(sel) {
    return String(sel).split(",").map((s) => s.trim()).some((s) => {
      let m = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(s);
      if (m) return m[1] in this.attributes && (m[2] === undefined || this.attributes[m[1]] === m[2]);
      m = /^\.([\w-]+)$/.exec(s);
      if (m) return this.className.split(/\s+/).includes(m[1]);
      return false;
    });
  }
  closest(sel) { let n = this; while (n && n.matches) { if (n.matches(sel)) return n; n = n.parentNode; } return null; }
  getBoundingClientRect() { return { left: this._left || 0, top: this._top || 0, width: this._w, height: this._h, right: (this._left || 0) + this._w, bottom: (this._top || 0) + this._h }; }
  get offsetWidth() { return this._w; }
  get offsetHeight() { return this._h; }
}

function createDom(vw = 390, vh = 844) {
  const doc = new MockEventTarget();
  doc.nodeType = 9;
  doc.createElement = (tag) => {
    const el = new MockElement(doc, tag);
    if (tag === "div") { el._w = 260; el._h = 150; }
    return el;
  };
  const win = new MockEventTarget();
  win.innerWidth = vw;
  win.innerHeight = vh;
  doc.defaultView = win;
  const root = new MockElement(doc, "div");
  const canvas = new MockElement(doc, "canvas");
  canvas._left = 0;
  canvas._top = 0;
  root.appendChild(canvas);
  const layerBtn = new MockElement(doc, "button");
  layerBtn.setAttribute("data-layer-key", "soil");
  layerBtn.className = "tt-layer-row";
  root.appendChild(layerBtn);
  return { doc, win, root, canvas, layerBtn };
}

function fire(target, type, props = {}) {
  const ev = { type, pointerType: "mouse", clientX: 0, clientY: 0, preventDefault() {}, ...props };
  target.dispatchEvent(ev);
  return ev;
}

// ------------------------------------------------------------ тесты

test("версия контракта 1.0.0", () => {
  assert.equal(LEGEND_TOOLTIP_CONTRACT_VERSION, "1.0.0");
});

test("describeUnitSymbol: механизированное отделение ЗСУ в обороне", () => {
  const unit = {
    id: "zsu_1sq", name: "1-е отделение (ЗСУ)", shortName: "1-е отд.", side: "zsu",
    tacticalAction: "defend", templateId: "mechanized_platoon", soldiers: [{ id: "a" }, { id: "b" }, { id: "c" }],
  };
  const d = describeUnitSymbol(unit);
  assert.equal(d.kind, "unit");
  assert.ok(d.svg.startsWith("<svg"), "есть SVG подразделения");
  assert.ok(d.svg.includes('data-unit-class="mechanized"'), "класс — механизированная пехота");
  assert.equal(d.affiliationLabel, "ЗСУ");
  assert.equal(d.typeLabel, "Механизированная пехота");
  assert.equal(d.echelonLabel, "Отделение");
  assert.ok(d.mobilityLabel && d.mobilityLabel.length > 0);
  assert.equal(d.action, "defend");
  assert.equal(d.actionLabel, "Оборона / удержание");
  assert.ok(d.actionSvg && d.actionSvg.includes('data-action="defend"'));
  assert.ok(/[А-Яа-я]/.test(d.actionDescription));
  assert.ok(d.summary.includes("ЗСУ") && d.summary.includes("Оборона"));
  assert.equal(d.meaning, d.summary);
  assert.ok(d.details.length >= 4);
});

test("describeUnitSymbol: засада и атака огнём (взвод)", () => {
  const amb = describeUnitSymbol({ side: "zsu", unitClass: "infantry", echelon: "platoon", tacticalAction: "ambush" });
  assert.equal(amb.actionLabel, "Засада");
  assert.equal(amb.echelonLabel, "Взвод");
  assert.ok(amb.actionSvg.includes("<svg"));
  const abf = describeUnitSymbol({ side: "zsu", unitClass: "mechanized", echelon: "squad", action: "attack_by_fire" });
  assert.equal(abf.actionLabel, "Атака огнём");
  const assault = describeUnitSymbol({ side: "rf", name: "взвод", tacticalAction: "assault" });
  assert.equal(assault.action, "attack");
  assert.equal(assault.echelonLabel, "Взвод");
});

test("describeUnitSymbol: вражеский танк / БМП РФ", () => {
  const tank = describeUnitSymbol({ kind: "vehicle", profileId: "t72b", side: "rf" });
  assert.equal(tank.kind, "vehicle");
  assert.equal(tank.affiliationLabel, "РФ");
  assert.equal(tank.affiliation, "hostile");
  assert.equal(tank.typeLabel, "Танк");
  assert.equal(tank.mobilityLabel, "гусеничная");
  assert.ok(tank.svg.includes("<svg") && tank.svg.includes('data-affiliation="hostile"'));
  const bmp = describeUnitSymbol({ vehicleClass: "ifv", side: "rf" });
  assert.equal(bmp.typeLabel, "БМП");
  assert.equal(bmp.affiliationLabel, "РФ");
  const btr = describeUnitSymbol({ profileId: "btr80", affiliation: "hostile" });
  assert.equal(btr.typeLabel, "БТР");
  assert.ok(/колёсная/.test(btr.mobilityLabel));
  const d30 = describeUnitSymbol({ profileId: "d30", side: "zsu" });
  assert.equal(d30.mobilityLabel, "буксируемая");
});

test("describeUnitSymbol: отдельный боец с оружием в руках (hit { unit, soldier })", () => {
  const parent = { id: "zsu_2sq", shortName: "2-е отд.", side: "zsu", tacticalAction: "defend", soldiers: [] };
  const soldier = { id: "s1", billetId: "machine_gunner", side: "zsu", equipment: { primaryWeapon: "pkm" } };
  const d = describeUnitSymbol({ unit: parent, soldier, soldierId: "s1", distPx: 3 });
  assert.equal(d.kind, "soldier");
  assert.ok(d.svg.includes("<svg"));
  assert.ok(/Пулемёт|ПКМ/.test(d.typeLabel), d.typeLabel);
  assert.equal(d.affiliationLabel, "ЗСУ");
  assert.equal(d.echelonLabel, "Отдельный боец");
  assert.equal(d.mobilityLabel, "пеший");
  assert.equal(d.action, "defend");
  assert.equal(d.parentUnitId, "zsu_2sq");
  assert.ok(d.details.some((l) => l.includes("В составе")));
  const rpg = describeUnitSymbol({ kind: "soldier", side: "rf", currentWeapon: "rpg7" });
  assert.ok(/РПГ|гранатомёт/i.test(rpg.typeLabel), rpg.typeLabel);
  assert.equal(rpg.affiliationLabel, "РФ");
  const hitUnitOnly = describeUnitSymbol({ unit: parent, distPx: 2, screenX: 1, screenY: 1 });
  assert.equal(hitUnitOnly.kind, "unit");
});

test("describeUnitSymbol: нейтральные / неизвестные и некорректный ввод без исключений", () => {
  assert.equal(describeUnitSymbol({ unitClass: "infantry", affiliation: "neutral" }).affiliationLabel, "Нейтральные");
  assert.equal(describeUnitSymbol({ unitClass: "infantry", affiliation: "unknown" }).affiliationLabel, "Неизвестные");
  for (const bad of [null, undefined, 42, "???", {}, { side: "martian" }, { unit: null }]) {
    const d = describeUnitSymbol(bad);
    assert.ok(d && typeof d.summary === "string");
  }
  const odd = describeUnitSymbol({ side: "zsu", tacticalAction: "нечто" });
  assert.equal(odd.action, null);
  assert.equal(odd.actionLabel, "нечто");
});

test("describeActiveLayers: пусто / все выключены → []", () => {
  assert.deepEqual(describeActiveLayers(undefined), []);
  assert.deepEqual(describeActiveLayers(null), []);
  assert.deepEqual(describeActiveLayers({}), []);
  assert.deepEqual(describeActiveLayers({ topo: false, mgrsGrid: false, soil: false, units: false, routes: false, los: false }), []);
});

test("describeActiveLayers: частично активные слои", () => {
  const items = describeActiveLayers({ topo: true, mgrsGrid: false, soil: true, units: false, routes: false, los: true });
  assert.deepEqual(items.map((i) => i.key), ["topo", "soil", "los"]);
  for (const it of items) {
    assert.ok(/[А-Яа-я]/.test(it.label));
    assert.ok(/[А-Яа-я]/.test(it.description));
    assert.ok(it.shortLabel && /^#[0-9A-Fa-f]{6}$/.test(it.badgeColor));
  }
});

test("describeActiveLayers: все 5 основных слоёв и псевдонимы", () => {
  const all = describeActiveLayers({ topo: true, mgrsGrid: true, soil: true, los: true, routes: true });
  assert.deepEqual(all.map((i) => i.key), ["topo", "mgrsGrid", "soil", "los", "routes"]);
  assert.ok(all[0].label.includes("OpenTopoMap"));
  assert.ok(all[4].label.includes("стрелк"));
  const alias = describeActiveLayers({ basemap: true, grid: "on", trafficability: true, lineOfSight: true, routeArrows: true, symbols: true });
  assert.deepEqual(alias.map((i) => i.key), ["topo", "mgrsGrid", "soil", "units", "los", "routes"]);
  const alias2 = describeActiveLayers({ osm: true, mgrs: true, passability: true, movementRoutes: true, contours: true });
  assert.deepEqual(alias2.map((i) => i.key), ["topo", "mgrsGrid", "soil", "routes", "contours"]);
  const arr = describeActiveLayers(["topo", "los"]);
  assert.deepEqual(arr.map((i) => i.key), ["topo", "los"]);
});

test("computeTooltipPosition: 390×844, все углы и центр без выхода за края", () => {
  const pts = [[0, 0], [389, 10], [4, 840], [389, 843], [195, 422]];
  for (const [x, y] of pts) {
    for (const [w, h] of [[260, 150], [420, 200], [120, 60]]) {
      const p = computeTooltipPosition({ anchorX: x, anchorY: y, tooltipWidth: w, tooltipHeight: h, viewportWidth: 390, viewportHeight: 844 });
      assert.ok(p.left >= 0, "left " + p.left);
      assert.ok(p.left + p.width <= 390, "right " + (p.left + p.width));
      assert.ok(p.top >= 0, "top " + p.top);
      assert.ok(p.top + p.height <= 844, "bottom " + (p.top + p.height));
      assert.equal(p.overflowX, 0);
      assert.ok(p.width <= p.maxWidth && p.maxWidth === 374);
    }
  }
  const c = computeTooltipPosition({ anchorX: 195, anchorY: 422, tooltipWidth: 200, tooltipHeight: 100, viewportWidth: 390, viewportHeight: 844 });
  // Справа от центра тултип шириной 200 px не помещается — переносится влево и прижимается к полю.
  assert.ok(c.left >= 8 && c.left + c.width <= 382);
  assert.equal(c.top, 434);
  const small = computeTooltipPosition({ anchorX: 100, anchorY: 300, tooltipWidth: 120, tooltipHeight: 60, viewportWidth: 390, viewportHeight: 844 });
  assert.equal(small.left, 112);
  assert.equal(small.top, 312);
});

test("createLegendTooltip: showForUnit / showForLayers / hide / isVisible", () => {
  const { root, canvas } = createDom();
  const tip = createLegendTooltip({ root, canvas });
  assert.equal(tip.isVisible(), false);
  assert.equal(root.children.length, 3);
  const node = root.children[2];
  assert.ok(node.style.cssText.includes("box-sizing:border-box"));
  tip.showForUnit({ side: "zsu", unitClass: "mechanized", echelon: "squad", tacticalAction: "defend" }, 100, 100);
  assert.equal(tip.isVisible(), true);
  assert.ok(node.innerHTML.includes("<svg") && node.innerHTML.includes("Оборона"));
  tip.showForLayers({ topo: true, los: true, soil: false }, 20, 20);
  assert.ok(node.innerHTML.includes("OpenTopoMap") && node.innerHTML.includes("LOS") && !node.innerHTML.includes("Грунты и проходимость"));
  tip.hide();
  assert.equal(tip.isVisible(), false);
  tip.destroy();
});

test("createLegendTooltip: позиция тултипа в 390×844 у краёв", () => {
  const { root, canvas } = createDom(390, 844);
  const tip = createLegendTooltip({ root, canvas });
  const node = root.children[2];
  for (const [x, y] of [[0, 0], [389, 10], [4, 840], [389, 843], [195, 422]]) {
    tip.showForUnit({ side: "rf", vehicleClass: "mbt" }, x, y);
    const left = parseFloat(node.style.left);
    const top = parseFloat(node.style.top);
    assert.ok(left >= 0 && left + 260 <= 390, "x=" + x + " left=" + left);
    assert.ok(top >= 0 && top + 150 <= 844, "y=" + y + " top=" + top);
    assert.equal(node.dataset.overflowX, "0");
  }
  tip.destroy();
});

test("createLegendTooltip: десктоп — наведение с дебаунсом ~180 мс и скрытие при уходе", async () => {
  const { root, canvas } = createDom(1280, 800);
  const unit = { id: "u1", side: "zsu", unitClass: "mechanized", echelon: "squad" };
  const calls = [];
  const tip = createLegendTooltip({
    root, canvas,
    getUnitAtPoint: (x, y, meta) => { calls.push([x, y, meta]); return x >= 90 && x <= 110 ? { unit, distPx: 1 } : []; },
  });
  fire(canvas, "pointermove", { clientX: 100, clientY: 100 });
  await sleep(80);
  assert.equal(tip.isVisible(), false, "до истечения дебаунса не показан");
  await sleep(160);
  assert.equal(tip.isVisible(), true, "после ~180 мс показан");
  assert.deepEqual(calls[0].slice(0, 2), [100, 100]);
  assert.equal(calls[0][2].canvasX, 100);
  fire(canvas, "pointermove", { clientX: 300, clientY: 300 });
  await sleep(240);
  assert.equal(tip.isVisible(), false, "уход со знака скрывает тултип");
  // Быстрое движение не должно показывать тултип (дебаунс сбрасывается).
  fire(canvas, "pointermove", { clientX: 100, clientY: 100 });
  await sleep(100);
  fire(canvas, "pointermove", { clientX: 101, clientY: 100 });
  await sleep(100);
  assert.equal(tip.isVisible(), false);
  await sleep(120);
  assert.equal(tip.isVisible(), true);
  tip.destroy();
});

test("createLegendTooltip: canvas со смещением — координаты относительно canvas", async () => {
  const { root, canvas } = createDom(1280, 800);
  canvas._left = 40;
  canvas._top = 60;
  let got = null;
  const tip = createLegendTooltip({ root, canvas, getUnitAtPoint: (x, y, meta) => { got = { x, y, meta }; return { side: "zsu" }; } });
  fire(canvas, "pointermove", { clientX: 140, clientY: 160 });
  await sleep(230);
  assert.equal(got.x, 100);
  assert.equal(got.y, 100);
  assert.equal(got.meta.clientX, 140);
  tip.destroy();
});

test("createLegendTooltip: наведение на переключатель слоя показывает активные слои", async () => {
  const { root, canvas, layerBtn } = createDom(1280, 800);
  const tip = createLegendTooltip({ root, canvas, getLayerFlags: () => ({ topo: true, mgrsGrid: true, soil: false }) });
  fire(layerBtn, "pointerover", { clientX: 30, clientY: 30 });
  await sleep(230);
  assert.equal(tip.isVisible(), true);
  const node = root.children[2];
  assert.equal(node.getAttribute("data-legend-kind"), "layers");
  assert.ok(node.innerHTML.includes("MGRS") && !node.innerHTML.includes("Грунты и проходимость"));
  fire(layerBtn, "pointerout", { clientX: 300, clientY: 300, relatedTarget: canvas });
  assert.equal(tip.isVisible(), false);
  tip.destroy();
});

test("createLegendTooltip: мобильный долгий тап >= 450 мс показывает тултип", async () => {
  const { root, canvas, win } = createDom(390, 844);
  const tip = createLegendTooltip({ root, canvas, getUnitAtPoint: (x, y) => (x < 200 ? { unit: { side: "zsu", echelon: "squad" }, distPx: 0 } : []) });
  fire(canvas, "pointerdown", { pointerType: "touch", pointerId: 1, clientX: 380, clientY: 830 });
  await sleep(500);
  assert.equal(tip.isVisible(), false, "долгий тап по пустому месту ничего не показывает");
  fire(win, "pointerup", { pointerType: "touch", pointerId: 1, clientX: 380, clientY: 830 });

  fire(canvas, "pointerdown", { pointerType: "touch", pointerId: 2, clientX: 385, clientY: 835 });
  await sleep(300);
  assert.equal(tip.isVisible(), false, "раньше 450 мс не показан");
  // Здесь точка пустая, поэтому проверим на знаке:
  fire(win, "pointerup", { pointerType: "touch", pointerId: 2 });

  fire(canvas, "pointerdown", { pointerType: "touch", pointerId: 3, clientX: 150, clientY: 150 });
  await sleep(300);
  assert.equal(tip.isVisible(), false);
  await sleep(220);
  assert.equal(tip.isVisible(), true, "после 450 мс показан");
  fire(win, "pointerup", { pointerType: "touch", pointerId: 3, clientX: 150, clientY: 150 });
  assert.equal(tip.isVisible(), true, "отпускание после долгого тапа не закрывает тултип");
  // Тап в сторону закрывает.
  fire(canvas, "pointerdown", { pointerType: "touch", pointerId: 4, clientX: 20, clientY: 20 });
  assert.equal(tip.isVisible(), false);
  fire(win, "pointerup", { pointerType: "touch", pointerId: 4, clientX: 20, clientY: 20 });
  tip.destroy();
});

test("createLegendTooltip: сдвиг пальца > 10 px отменяет долгий тап", async () => {
  const { root, canvas, win } = createDom(390, 844);
  const tip = createLegendTooltip({ root, canvas, getUnitAtPoint: () => ({ side: "zsu" }) });
  fire(canvas, "pointerdown", { pointerType: "touch", pointerId: 1, clientX: 100, clientY: 100 });
  await sleep(100);
  fire(canvas, "pointermove", { pointerType: "touch", pointerId: 1, clientX: 112, clientY: 100 });
  await sleep(500);
  assert.equal(tip.isVisible(), false);
  fire(win, "pointerup", { pointerType: "touch", pointerId: 1 });

  // Сдвиг <= 10 px не отменяет.
  fire(canvas, "pointerdown", { pointerType: "touch", pointerId: 2, clientX: 100, clientY: 100 });
  fire(canvas, "pointermove", { pointerType: "touch", pointerId: 2, clientX: 106, clientY: 104 });
  await sleep(500);
  assert.equal(tip.isVisible(), true);
  // Перетаскивание карты закрывает.
  fire(canvas, "pointermove", { pointerType: "touch", pointerId: 2, clientX: 140, clientY: 140 });
  assert.equal(tip.isVisible(), false);
  fire(win, "pointerup", { pointerType: "touch", pointerId: 2 });

  // Раннее отпускание отменяет.
  fire(canvas, "pointerdown", { pointerType: "touch", pointerId: 3, clientX: 100, clientY: 100 });
  await sleep(100);
  fire(win, "pointerup", { pointerType: "touch", pointerId: 3 });
  await sleep(450);
  assert.equal(tip.isVisible(), false);
  tip.destroy();
});

test("createLegendTooltip: Escape и колесо закрывают тултип", async () => {
  const { root, canvas, doc } = createDom(390, 844);
  const tip = createLegendTooltip({ root, canvas });
  tip.showForUnit({ side: "zsu" }, 50, 50);
  fire(doc, "keydown", { key: "Escape" });
  assert.equal(tip.isVisible(), false);
  tip.showForLayers({ topo: true }, 50, 50);
  fire(canvas, "wheel", {});
  assert.equal(tip.isVisible(), false);
  tip.destroy();
});

test("createLegendTooltip: destroy снимает слушатели, таймеры и узел; безопасен без опций", async () => {
  const { root, canvas, doc, win, layerBtn } = createDom(390, 844);
  const before = canvas.listenerCount() + doc.listenerCount() + win.listenerCount() + root.listenerCount();
  const tip = createLegendTooltip({ root, canvas, getUnitAtPoint: () => ({ side: "zsu" }) });
  fire(canvas, "pointerdown", { pointerType: "touch", pointerId: 1, clientX: 100, clientY: 100 });
  tip.destroy();
  await sleep(520);
  assert.equal(root.children.includes(tip.element), false);
  assert.equal(root.children.length, 2, "узел тултипа удалён");
  const after = canvas.listenerCount() + doc.listenerCount() + win.listenerCount() + root.listenerCount();
  assert.equal(after, before, "все слушатели сняты");
  assert.equal(tip.isVisible(), false);
  fire(canvas, "pointermove", { clientX: 100, clientY: 100 });
  fire(layerBtn, "pointerover", {});
  await sleep(230);
  assert.equal(root.children.length, 2);
  tip.destroy();

  const empty = createLegendTooltip();
  empty.showForUnit(null, 0, 0);
  empty.showForLayers(null, 0, 0);
  empty.hide();
  assert.equal(typeof empty.isVisible(), "boolean");
  empty.destroy();
  const noArgs = createLegendTooltip(undefined);
  noArgs.destroy();
});

test("гигиена: 0 Math.random, 0 запрещённой аббревиатуры, 0 внешних источников", () => {
  const files = ["ui/mgrs_legend_tooltip.js", "tests/mgrs_legend_tooltip.test.mjs"];
  const banned = new RegExp("\u0411\u0420\u041e", "i");
  const external = new RegExp(["\\." + "ppt", "google" + "[ ._-]*" + "drive", "drive" + "\\.google", "\u043f\u0440\u0435\u0437\u0435\u043d\u0442\u0430\u0446", "presen" + "tation"].join("|"), "i");
  for (const f of files) {
    const text = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.equal(text.includes("Math." + "random("), false, f + ": Math.random");
    assert.equal(banned.test(text), false, f + ": banned abbreviation");
    assert.equal(external.test(text), false, f + ": external source mention");
  }
});

await Promise.all(pending);
console.log("\nИтого: " + passed + "/" + (passed + failed) + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);
