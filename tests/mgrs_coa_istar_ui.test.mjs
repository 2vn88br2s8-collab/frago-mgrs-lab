// tests/mgrs_coa_istar_ui.test.mjs — COA / FSCM быстрое меню + редактор зон ISTAR (NAI / TAI / EA),
// cache-busting index.html, QA-001 нейтральный циклер, мобильная гигиена.
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import * as UI from "../ui/mgrs_coa_istar_ui.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + (e && e.stack || e)); }
}

// ---------------------------------------------------------------- минимальный DOM
class CL {
  constructor(el) { this.el = el; }
  _set() { return new Set(String(this.el.className || "").split(/\s+/).filter(Boolean)); }
  _write(s) { this.el.className = [...s].join(" "); }
  add(...c) { const s = this._set(); c.forEach((x) => s.add(x)); this._write(s); }
  remove(...c) { const s = this._set(); c.forEach((x) => s.delete(x)); this._write(s); }
  contains(c) { return this._set().has(c); }
  toggle(c, force) { const on = force === undefined ? !this.contains(c) : !!force; if (on) this.add(c); else this.remove(c); return on; }
}
class El {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.className = "";
    this.hidden = false;
    this.listeners = {};
    this._text = "";
    this.value = "";
    this.classList = new CL(this);
  }
  setAttribute(k, v) { this.attributes[k] = String(v); if (k.startsWith("data-")) this.dataset[dataKey(k.slice(5))] = String(v); }
  getAttribute(k) { return this.attributes[k] ?? null; }
  appendChild(c) { c.parentNode = this; this.children.push(c); return c; }
  append(...cs) { cs.forEach((c) => this.appendChild(typeof c === "string" ? Object.assign(new El("#text", this.ownerDocument), { _text: c }) : c)); }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this); this.parentNode = null; }
  addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
  removeEventListener(t, fn) { this.listeners[t] = (this.listeners[t] || []).filter((f) => f !== fn); }
  dispatch(t) { const ev = { type: t, target: this }; let n = this; while (n) { (n.listeners[t] || []).forEach((f) => f(ev)); n = n.parentNode; } }
  click() { this.dispatch("click"); }
  contains(n) { let x = n; while (x) { if (x === this) return true; x = x.parentNode; } return false; }
  closest(sel) { let x = this; while (x) { if (matches(x, sel)) return x; x = x.parentNode; } return null; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
  set textContent(v) { this.children = []; this._text = String(v); }
  set innerHTML(v) { if (v === "") this.children = []; else throw new Error("mock innerHTML only supports clearing"); }
  get innerHTML() { return ""; }
  descendants() { const out = []; const walk = (n) => n.children.forEach((c) => { out.push(c); walk(c); }); walk(this); return out; }
  querySelectorAll(sel) { return this.descendants().filter((d) => matches(d, sel)); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  get options() { return this.descendants().filter((d) => d.tagName === "OPTION"); }
}
function dataKey(s) { return s.replace(/-([a-z])/g, (_, c) => c.toUpperCase()); }
function matches(el, sel) {
  if (sel.startsWith("[")) {
    const m = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(sel);
    const attr = m[1];
    const has = attr.startsWith("data-") ? dataKey(attr.slice(5)) in el.dataset : attr in el.attributes;
    if (!has) return false;
    if (m[2] === undefined) return true;
    const v = attr.startsWith("data-") ? el.dataset[dataKey(attr.slice(5))] : el.attributes[attr];
    return v === m[2];
  }
  if (sel.startsWith(".")) return el.classList.contains(sel.slice(1));
  return el.tagName === sel.toUpperCase();
}
function installDom() {
  const doc = { createElement: (t) => new El(t, doc) };
  doc.body = new El("body", doc);
  globalThis.document = doc;
  return doc;
}

const P1 = "36UUB0129709498";
const P2 = "36UUB0149709498";
const P3 = "36UUB0130009000";

function setup() {
  const doc = installDom();
  const coa = { graphics: [], fscmZones: [] };
  const istar = { zones: [], units: [{ id: "zsu_1sq", name: "1-е отд." }], uavs: [{ id: "uav_1", name: "БпЛА Лелека", isUav: true }] };
  const log = { overlay: [], picks: [], coa: [], istar: [], fly: [] };
  const ctl = UI.mountCoaIstarUI({
    rootEl: doc.body,
    getCoaState: () => coa,
    getIstarState: () => istar,
    onCoaChange: (s, d) => log.coa.push(d.action),
    onIstarChange: (s, d) => log.istar.push(d.action),
    onRequestMapPick: (req) => log.picks.push(req),
    onOverlayToggle: (v) => log.overlay.push(v),
    onFlyTo: (t) => log.fly.push(t),
  });
  const panel = ctl.element;
  const q = (sel) => panel.querySelector(sel);
  return { doc, coa, istar, log, ctl, panel, q };
}

test("mount: панель скрыта, API контроллера полный", () => {
  const { ctl, panel } = setup();
  assert.equal(panel.hidden, true);
  for (const k of ["open", "close", "isOpen", "refresh", "destroy", "deliverMapPick"]) assert.equal(typeof ctl[k], "function", k);
  assert.equal(ctl.isOpen(), false);
  assert.equal(panel.querySelectorAll("[data-mci-tool]").length, 7);
});

test("onOverlayToggle(true/false) при открытии и закрытии", () => {
  const { ctl, log, panel } = setup();
  ctl.open("coa");
  assert.equal(ctl.isOpen(), true);
  assert.equal(panel.hidden, false);
  ctl.open("istar");
  assert.equal(ctl.getTab(), "istar");
  ctl.close();
  ctl.close();
  assert.deepEqual(log.overlay, [true, false]);
  assert.equal(panel.hidden, true);
});

test("COA/FSCM: создание PL, OBJ, Axis, CFL, FSCL, RFL, NFA через выбор точек на карте", () => {
  const { ctl, coa, log, q } = setup();
  ctl.open("coa");
  const pickTool = (id, pts) => {
    q('[data-mci-tool="' + id + '"]').click();
    assert.equal(ctl.isPicking(), true, id + " picking");
    pts.forEach((p) => ctl.deliverMapPick({ mgrs: p }));
  };
  pickTool("PL", [P1, P2]);
  pickTool("OBJ", [P3]);
  pickTool("Axis", [P2, P3]);
  pickTool("CFL", [P1, P3]);
  pickTool("FSCL", [P1, P2]);
  pickTool("RFL", [P2, P3]);
  pickTool("NFA", [P1]);
  assert.equal(log.picks.length, 7);
  assert.equal(ctl.isPicking(), false);
  assert.deepEqual(coa.graphics.map((g) => g.kind), ["phase_line", "objective", "axis_of_advance"]);
  assert.deepEqual(coa.graphics[0].points, [P1, P2]);
  assert.equal(coa.graphics[0].shape, "polyline");
  assert.equal(coa.graphics[1].position, P3);
  assert.deepEqual(coa.fscmZones.map((z) => z.kind), ["CFL", "FSCL", "RFL", "NFA"]);
  assert.equal(coa.fscmZones[0].shape, "polyline");
  assert.equal(coa.fscmZones[3].shape, "circle");
  assert.equal(coa.fscmZones[3].center, P1);
  assert.equal(coa.fscmZones[3].radiusM, 300);
  assert.equal(log.coa.filter((a) => a === "create").length, 7);
  const rows = q('[data-mci="coaList"]').querySelectorAll("[data-mci-id]");
  assert.equal(rows.length, 7);
});

test("COA/FSCM: линейный элемент ждёт вторую точку; удаление из списка", () => {
  const { ctl, coa, q } = setup();
  ctl.open("coa");
  q('[data-mci-tool="PL"]').click();
  const r = ctl.deliverMapPick(P1);
  assert.equal(r.done, false);
  assert.equal(coa.graphics.length, 0);
  ctl.deliverMapPick(P2);
  assert.equal(coa.graphics.length, 1);
  q('[data-mci-tool="OBJ"]').click();
  ctl.cancelPick();
  assert.equal(ctl.isPicking(), false);
  const id = coa.graphics[0].id;
  q('[data-mci-del-coa="' + id + '"]').click();
  assert.equal(coa.graphics.length, 0);
  assert.equal(q('[data-mci="coaList"]').querySelectorAll("[data-mci-id]").length, 0);
});

test("ISTAR: создание NAI / TAI / EA с MGRS, радиусом и наблюдателем/БпЛА; перелёт; удаление", () => {
  const { ctl, istar, log, q } = setup();
  ctl.open("istar");
  assert.equal(ctl.getTab(), "istar");
  const f = ctl.fields;
  const obsValues = f.obsSelect.options.map((o) => o.value);
  assert.ok(obsValues.includes("zsu_1sq") && obsValues.includes("uav_1"), "кандидаты наблюдателей: " + obsValues);

  f.mgrsInput.value = "36U UB 01297 09498";
  f.radiusInput.value = "300";
  f.obsSelect.value = "uav_1";
  q('[data-mci="addZone"]').click();

  q('[data-mci-zone-kind="TAI"]').click();
  q('[data-mci="pickZoneCenter"]').click();
  assert.equal(ctl.isPicking(), true);
  ctl.deliverMapPick({ mgrs: P2 });
  assert.equal(f.mgrsInput.value, P2);
  f.radiusInput.value = "150";
  f.obsSelect.value = "zsu_1sq";
  ctl.addZoneFromForm();

  q('[data-mci-zone-kind="EA"]').click();
  f.mgrsInput.value = P3;
  f.radiusInput.value = "400";
  f.obsSelect.value = "";
  ctl.addZoneFromForm();

  assert.deepEqual(istar.zones.map((z) => z.kind), ["NAI", "TAI", "EA"]);
  assert.equal(istar.zones[0].centerMgrs, P1);
  assert.equal(istar.zones[0].radiusM, 300);
  assert.equal(istar.zones[0].observerId, "uav_1");
  assert.deepEqual(istar.zones[0].watchers, ["uav_1"]);
  assert.equal(istar.zones[1].observerId, "zsu_1sq");
  assert.equal(istar.zones[2].radiusM, 400);
  assert.equal(istar.zones[2].observerId, null);

  const rows = q('[data-mci="zoneList"]').querySelectorAll("[data-mci-id]");
  assert.equal(rows.length, 3);

  const tai = istar.zones[1];
  q('[data-mci-fly-zone="' + tai.id + '"]').click();
  assert.equal(log.fly.length, 1);
  assert.equal(log.fly[0].mgrs, P2);
  assert.ok(log.istar.includes("fly"));

  // перепривязка наблюдателя в строке списка
  const sel = q('[data-mci-bind-zone="' + istar.zones[2].id + '"]');
  sel.value = "uav_1";
  sel.dispatch("change");
  assert.equal(istar.zones[2].observerId, "uav_1");

  q('[data-mci-del-zone="' + istar.zones[0].id + '"]').click();
  assert.deepEqual(istar.zones.map((z) => z.kind), ["TAI", "EA"]);
  assert.deepEqual(log.overlay, [true]);
});

test("ISTAR: некорректный MGRS или радиус отклоняются", () => {
  const { ctl, istar } = setup();
  ctl.open("istar");
  ctl.fields.mgrsInput.value = "не координата";
  ctl.fields.radiusInput.value = "100";
  assert.equal(ctl.addZoneFromForm().ok, false);
  ctl.fields.mgrsInput.value = P1;
  ctl.fields.radiusInput.value = "0";
  assert.equal(ctl.addZoneFromForm().ok, false);
  assert.equal(istar.zones.length, 0);
});

test("destroy снимает панель и вызывает onOverlayToggle(false)", () => {
  const { ctl, doc, log } = setup();
  ctl.open();
  ctl.destroy();
  assert.equal(doc.body.children.length, 0);
  assert.deepEqual(log.overlay, [true, false]);
});

test("cache-busting ?v=20270101-r17 на всех 5 ресурсах index.html", () => {
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  for (const a of ["ui/tactical_tablet.css", "ui/menu.css", "ui/radial_menu.css", "./ui/mgrs_app.js", "ui/mgrs_coa_istar_ui.css"]) {
    // release bump r18
    // requirement change 2027-01-01: r19 dark basemap per user
    // requirement change 2027-01-01: r20 cache bump for 10 m terrain per user
    assert.ok(html.includes('"' + a + '?v=20270101-r20"'), "нет cache-busting для " + a);
  }
});

test("QA-001: циклер нейтрален до выбора отряда; интеграция COA / ISTAR в mgrs_app", () => {
  const app = fs.readFileSync(path.join(ROOT, "ui/mgrs_app.js"), "utf8");
  assert.ok(app.includes("if (!state.selectedUnitId) {"), "проверка selectedUnitId === null");
  assert.ok(/Отряды \(\$\{list\.length\}\)/.test(app), "нейтральный бейдж «Отряды (N)»");
  assert.ok(app.includes("mountCoaIstarUI"));
  assert.ok(app.includes("COA / ISTAR"));
  assert.ok(app.includes("coaIstarUi.deliverMapPick(worldPos)"));
  assert.ok(app.includes('".mci-panel"'), "панель учитывается в ux-overlay-open");
  // кнопки циклера: при отсутствии выбора «>» выбирает первый, «<» — последний
  assert.ok(app.includes("idx = delta >= 0 ? 0 : list.length - 1;"));
});

test("CSS: pointer-events, iOS touch-scroll, [hidden], тач-цели, appearance", () => {
  const css = fs.readFileSync(path.join(ROOT, "ui/mgrs_coa_istar_ui.css"), "utf8");
  for (const needle of ["pointer-events: auto;", "flex: 1 1 auto;", "min-height: 0;", "overflow-y: auto;",
    "-webkit-overflow-scrolling: touch;", "touch-action: pan-y;", "overscroll-behavior: contain;",
    "display: none !important;", "-webkit-appearance: none;", "appearance: none;", "min-height: 44px;",
    "@media (max-width: 768px)"]) {
    assert.ok(css.includes(needle), "нет " + needle);
  }
});

test("статические ограничения: без случайности и без запрещённой аббревиатуры", () => {
  const files = ["ui/mgrs_coa_istar_ui.js", "ui/mgrs_coa_istar_ui.css", "ui/mgrs_app.js", "index.html", "tests/mgrs_coa_istar_ui.test.mjs"];
  const rnd = "Math." + "random(";
  const banned = "Б" + "РО";
  for (const f of files) {
    const s = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.equal(s.split(rnd).length - 1, 0, f + ": случайность");
    assert.equal(s.split(banned).length - 1, 0, f + ": запрещённая аббревиатура");
    assert.equal(s.split("О" + "О" + "ВТ").length - 1, 0, f + ": неверное написание ОВТ");
  }
});

console.log("\n" + passed + " passed, " + failed + " failed");
if (failed) process.exit(1);
