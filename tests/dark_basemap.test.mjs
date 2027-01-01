// tests/dark_basemap.test.mjs — тёмная подложка: настройка, кэш и запасной путь.
import assert from "node:assert/strict";
import fs from "node:fs";
import * as Layer from "../ui/mgrs_map_layer.js";

let drawn = [];
let filterSupported = true;
let offDraws = 0;
let pixelReads = 0;
let pixelWrites = 0;
let surfaces = [];
const memory = new Map();
const storage = {
  getItem(k) { return memory.has(k) ? memory.get(k) : null; },
  setItem(k, v) { memory.set(k, String(v)); },
};
globalThis.window = {
  localStorage: storage,
  addEventListener() {}, removeEventListener() {},
  requestAnimationFrame() { return 0; }, cancelAnimationFrame() {},
};
globalThis.Image = class {
  constructor() { this.naturalWidth = 2; this.naturalHeight = 1; }
  set src(v) { this.url = v; queueMicrotask(() => this.onload?.()); }
  get src() { return this.url; }
};
globalThis.OffscreenCanvas = class {
  constructor(w, h) {
    this.width = w; this.height = h;
    surfaces.push(this);
    const self = this;
    this.context = {
      drawImage(img) {
        offDraws++;
        self.appliedFilter = this.filter;
        self.pixels = new Uint8ClampedArray([255, 255, 255, 255, 20, 120, 200, 128]);
      },
      getImageData() { pixelReads++; return { data: self.pixels }; },
      putImageData(p) { pixelWrites++; self.pixels = p.data; },
    };
    if (filterSupported) this.context.filter = "none";
  }
  getContext(kind) { assert.equal(kind, "2d"); return this.context; }
};
function createMockCanvas(w = 800, h = 600) {
  const ops = [];
  const listeners = {};
  const state = { fillStyle: null, strokeStyle: null, lineWidth: 1, dash: [], font: "" };
  const stack = [];
  const rec = (op, extra = {}) => ops.push({ op, fillStyle: state.fillStyle, strokeStyle: state.strokeStyle, lineWidth: state.lineWidth, dash: [...state.dash], ...extra });
  const ctx = {
    canvas: null,
    get fillStyle() { return state.fillStyle; }, set fillStyle(v) { state.fillStyle = v; },
    get strokeStyle() { return state.strokeStyle; }, set strokeStyle(v) { state.strokeStyle = v; },
    get lineWidth() { return state.lineWidth; }, set lineWidth(v) { state.lineWidth = v; },
    set lineJoin(v) {}, set lineCap(v) {}, set font(v) { state.font = v; }, get font() { return state.font; },
    set textAlign(v) {}, set textBaseline(v) {}, set globalAlpha(v) {},
    save() { stack.push({ ...state, dash: [...state.dash] }); rec("save"); },
    restore() { const s = stack.pop(); if (s) Object.assign(state, s); rec("restore"); },
    setTransform(...a) { rec("setTransform", { args: a }); },
    createLinearGradient() { return { addColorStop() {} }; },
    fillRect(...a) { rec("fillRect", { args: a }); },
    strokeRect(...a) { rec("strokeRect", { args: a }); },
    clearRect() {},
    beginPath() { rec("beginPath"); },
    closePath() { rec("closePath"); },
    moveTo(x, y) { rec("moveTo", { x, y }); },
    lineTo(x, y) { rec("lineTo", { x, y }); },
    arc(x, y, r) { rec("arc", { x, y, r }); },
    rect(...a) { rec("rect", { args: a }); },
    fill() { rec("fill"); },
    stroke() { rec("stroke"); },
    setLineDash(d) { state.dash = [...d]; rec("setLineDash", { args: [...d] }); },
    fillText(t, x, y) { rec("fillText", { text: String(t), x, y }); },
    measureText(t) { return { width: String(t).length * 6 }; },
    drawImage(img, ...a) { drawn.push(img); rec("drawImage", { args: a }); },
    clip() {},
  };
  const canvas = {
    width: 0,
    height: 0,
    clientWidth: w,
    clientHeight: h,
    classList: { add() {}, remove() {} },
    getContext(kind) { assert.equal(kind, "2d"); return ctx; },
    getBoundingClientRect() { return { left: 0, top: 0, width: w, height: h }; },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
    dispatch(type, ev) { for (const fn of listeners[type] || []) fn(ev); },
  };
  ctx.canvas = canvas;
  return { canvas, ctx, ops, listeners };
}


let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + "\n" + (e.stack || e)); }
}
function make(extra = {}) {
  const m = createMockCanvas(256, 256);
  const layer = Layer.createMgrsMapLayer(m.canvas, { width: 256, height: 256, devicePixelRatio: 1, inertia: false, zoom: 14, ...extra });
  return { ...m, layer };
}
async function load(layer) {
  layer.render({ units: [] });
  await Promise.resolve();
  await Promise.resolve();
  drawn = [];
  layer.render({ units: [] });
}
function mainDraws() {
  return drawn.filter((x) => x instanceof globalThis.Image || x instanceof globalThis.OffscreenCanvas);
}

await test("по умолчанию включено", async () => {
  memory.clear();
  const { layer } = make();
  assert.equal(layer.getDarkBasemap(), true);
  await load(layer);
  assert(mainDraws().length > 0);
  assert(mainDraws().every((x) => x instanceof globalThis.OffscreenCanvas));
  layer.destroy();
});

await test("каждый тайл затемняется один раз, кэш ограничен и сбрасывается", async () => {
  memory.clear();
  for (const provider of ["osm", "opentopomap"]) {
    memory.clear();
    offDraws = 0; surfaces = []; pixelReads = 0;
    const { layer } = make({ topoProvider: provider });
    await load(layer);
    const count = mainDraws().length;
    assert(count > 0);
    assert.equal(offDraws, count);
    assert(surfaces.every((s) => s.appliedFilter.includes("invert(1) hue-rotate(180deg)")));
    assert.equal(pixelReads, 0);
    layer.render({ units: [] });
    layer.render({ units: [] });
    assert.equal(offDraws, count);
    for (let i = 0; i < 50; i++) { layer.panBy(768, 0); await Promise.resolve(); await Promise.resolve(); }
    assert(offDraws > 96);
    assert(layer.getDarkBasemapCacheSize() <= 96);
    assert(surfaces.some((s) => s.width === 0), "вытесненные холсты освобождены");

    drawn = [];
    layer.setDarkBasemap(false);
    assert.equal(layer.getDarkBasemapCacheSize(), 0);
    assert(mainDraws().length > 0);
    assert(mainDraws().every((x) => x instanceof globalThis.Image));
    const before = offDraws;
    layer.setDarkBasemap(true);
    assert(offDraws > before);
    layer.destroy();
  }
});

await test("настройка сохраняется", async () => {
  memory.clear();
  let m = make();
  m.layer.setDarkBasemap(false);
  assert.equal(storage.getItem(Layer.DARK_BASEMAP_STORAGE_KEY), "0");
  m.layer.destroy();
  m = make();
  assert.equal(m.layer.getDarkBasemap(), false);
  m.layer.setDarkBasemap(true);
  m.layer.destroy();
  m = make();
  assert.equal(m.layer.getDarkBasemap(), true);
  m.layer.destroy();
});

await test("спутниковые снимки не затемняются", async () => {
  memory.clear();
  offDraws = 0;
  const { layer } = make({ topoProvider: "esri_satellite" });
  await load(layer);
  assert.equal(layer.getDarkBasemap(), true);
  assert(mainDraws().length > 0);
  assert(mainDraws().every((x) => x instanceof globalThis.Image));
  assert.equal(offDraws, 0);
  layer.destroy();
});

await test("без фильтра холста выполняется однократная обработка пикселей", async () => {
  memory.clear();
  filterSupported = false;
  offDraws = 0; pixelReads = 0; pixelWrites = 0; surfaces = [];
  const { layer } = make({ topoProvider: "osm" });
  await load(layer);
  const count = mainDraws().length;
  assert(count > 0);
  assert.equal(pixelReads, count);
  assert.equal(pixelWrites, count);
  const p = surfaces[0].pixels;
  assert(p[0] < 40 && p[1] < 40 && p[2] < 40);
  assert.equal(p[3], 255);
  assert.equal(p[7], 128);
  assert(p[6] > p[4], "синий оттенок сохранён");
  layer.render({ units: [] });
  assert.equal(pixelReads, count);
  assert.equal(offDraws, count);
  layer.destroy();
  filterSupported = true;
});

await test("переключатель есть в панели слоёв", () => {
  const panel = fs.readFileSync(new URL("../ui/tactical_panels.js", import.meta.url), "utf8");
  assert.match(panel, /data-tp-dark-basemap[^>]*>\s*<span class="tt-layer-txt"><strong>Тёмная карта<\/strong>/);
  assert.match(panel, /folderHead[\s\S]*setAttribute\("data-tp-dark-basemap", ""\)[\s\S]*Тёмная карта/);
  assert.match(panel, /bindDarkBasemap\(host\)/);
  assert.match(panel, /bindDarkBasemap\(folderHead\)/);
  assert.match(panel, /mapLayer\.setDarkBasemap\(!mapLayer\.getDarkBasemap\(\)\)/);
});

console.log("dark_basemap: " + passed + " passed, " + failed + " failed");
process.exit(failed ? 1 : 0);
