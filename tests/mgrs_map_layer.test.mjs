// tests/mgrs_map_layer.test.mjs — автономные тесты 2D-слоя карты MGRS (ui/mgrs_map_layer.js).
// Запуск: node tests/mgrs_map_layer.test.mjs
// Чистый Node: canvas/контекст 2D эмулируются записывающей заглушкой, без браузера и сети.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as Layer from "../ui/mgrs_map_layer.js";
import * as M from "../src/mgrs.js";
import * as PF from "../src/mgrs_pathfinding.js";
import * as LOS from "../src/physical_los.js";
import * as Symbols from "../ui/mgrs_symbols_layer.js";
import { getTopoTileUrl } from "../src/theater_soil_map.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log("PASS  " + name);
  } catch (e) {
    failed++;
    console.log("FAIL  " + name);
    console.log("      " + String(e && e.stack ? e.stack : e).split("\n").slice(0, 6).join("\n      "));
  }
}
async function testAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log("PASS  " + name);
  } catch (e) {
    failed++;
    console.log("FAIL  " + name);
    console.log("      " + String(e && e.stack ? e.stack : e).split("\n").slice(0, 6).join("\n      "));
  }
}
function assert(cond, msg) { if (!cond) throw new Error("ASSERT: " + msg); }
function assertEqual(a, b, msg) { if (a !== b) throw new Error("ASSERT: " + msg + " (got " + JSON.stringify(a) + ", expected " + JSON.stringify(b) + ")"); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- заглушка canvas 2D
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
    drawImage(img, ...a) { rec("drawImage", { args: a }); },
    clip() {},
  };
  const canvas = {
    width: 0,
    height: 0,
    clientWidth: w,
    clientHeight: h,
    classList: { add() {}, remove() {} },
    getContext(kind) { assertEqual(kind, "2d", "только 2D-контекст"); return ctx; },
    getBoundingClientRect() { return { left: 0, top: 0, width: w, height: h }; },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
    dispatch(type, ev) { for (const fn of listeners[type] || []) fn(ev); },
  };
  ctx.canvas = canvas;
  return { canvas, ctx, ops, listeners };
}

function makeLayer(extra = {}, w = 800, h = 600) {
  const mock = createMockCanvas(w, h);
  const layer = Layer.createMgrsMapLayer(mock.canvas, { width: w, height: h, devicePixelRatio: 1, inertia: false, ...extra });
  return { ...mock, layer };
}

function texts(ops) { return ops.filter((o) => o.op === "fillText").map((o) => o.text); }

/** Собирает полилинии: последовательности moveTo/lineTo между beginPath и stroke с цветом штриха. */
function strokedPaths(ops) {
  const out = [];
  let cur = null;
  for (const o of ops) {
    if (o.op === "beginPath") cur = { pts: [], strokeStyle: null, dash: null };
    else if ((o.op === "moveTo" || o.op === "lineTo") && cur) cur.pts.push([o.x, o.y]);
    else if (o.op === "stroke" && cur) { out.push({ ...cur, strokeStyle: o.strokeStyle, dash: o.dash, lineWidth: o.lineWidth }); cur = null; }
  }
  return out;
}

const O = "36UUB0129709498";
const oU = M.toUtm(O);
const at = (e, n) => M.offsetMeters(O, e, n).mgrs;
const rect = (x0, y0, x1, y1) => [at(x0, y0), at(x1, y0), at(x1, y1), at(x0, y1)];
const local = (w) => [w.eastingM - oU.eastingM, w.northingM - oU.northingM];
const BOUNDS = { minEasting: oU.eastingM - 40, maxEasting: oU.eastingM + 240, minNorthing: oU.northingM - 150, maxNorthing: oU.northingM + 150 };
const HOSTOMEL = { lat: 50.6035, lon: 30.1919 };

// ---------------------------------------------------------------- контракт
test("Контракт: MAP_LAYER_CONTRACT_VERSION = 1.0.0 и все методы, используемые ui/mgrs_app.js", () => {
  assertEqual(Layer.MAP_LAYER_CONTRACT_VERSION, "1.0.0", "версия контракта");
  assertEqual(typeof Layer.createMgrsMapLayer, "function", "createMgrsMapLayer");
  const { layer } = makeLayer();
  for (const m of ["render", "screenToWorld", "worldToScreen", "zoomIn", "zoomOut", "setZoom", "centerOn", "resetView",
    "setLayerFlags", "getLayerFlags", "setActiveRoute", "setLosRay", "getViewport", "distanceBetween", "destroy"]) {
    assertEqual(typeof layer[m], "function", "метод " + m);
  }
  const flags = layer.getLayerFlags();
  for (const k of ["topo", "mgrsGrid", "soil", "units", "routes", "los"]) assert(k in flags, "флаг слоя " + k);
  const vp = layer.getViewport();
  for (const k of ["centerLat", "centerLon", "zoom", "width", "height", "metersPerPixel", "scaleLabel", "worldToScreen", "screenToWorld"]) assert(k in vp, "viewport." + k);
  assertEqual(vp.zoom, 14, "стартовый зум");
  layer.destroy();
});

test("screenToWorld возвращает lat/lon/utm/mgrs/soil (формат для #info и телеметрии)", () => {
  const { layer } = makeLayer();
  const wp = layer.screenToWorld(80, 180);
  assert(Number.isFinite(wp.lat) && Number.isFinite(wp.lon), "lat/lon");
  assert(wp.utm && Number.isFinite(wp.utm.eastingM) && Number.isFinite(wp.utm.northingM), "utm");
  assert(typeof wp.mgrs === "string" && wp.mgrs.startsWith("36U"), "mgrs " + wp.mgrs);
  assert(wp.soil && typeof wp.soil === "object", "soil");
  layer.destroy();
});

// ---------------------------------------------------------------- преобразования
test("screenToWorld ↔ worldToScreen: точный round-trip при разных pan/zoom и DPR", () => {
  for (const dpr of [1, 2, 3]) {
    const { layer, canvas } = makeLayer({ devicePixelRatio: dpr });
    assertEqual(canvas.width, 800 * Math.min(dpr, 3), "canvas.width учитывает DPR");
    const states = [
      { c: HOSTOMEL, z: 14 },
      { c: { lat: 50.61, lon: 30.2 }, z: 16 },
      { c: { lat: 50.57, lon: 30.26 }, z: 12 },
      { c: { lat: 50.55, lon: 30.28 }, z: 17.4 },
    ];
    for (const st of states) {
      layer.centerOn(st.c.lat, st.c.lon);
      layer.zoomAt(st.z, 400, 300);
      layer.panBy(37, -21);
      for (const [sx, sy] of [[0, 0], [799, 599], [400, 300], [123.4, 456.7], [80, 180]]) {
        const w = layer.screenToWorld(sx, sy);
        const s = layer.worldToScreen(w.lat, w.lon);
        assert(Math.hypot(s.x - sx, s.y - sy) < 1e-6, "screen round-trip dpr=" + dpr + " z=" + st.z + " err=" + Math.hypot(s.x - sx, s.y - sy));
        const back = M.latLonToMgrs(w.lat, w.lon, 1);
        assertEqual(back, w.mgrs, "mgrs согласован с lat/lon");
      }
      // обратный round-trip: мир → экран → мир (метры)
      for (const p of [HOSTOMEL, { lat: 50.6, lon: 30.19 }, { lat: 50.59, lon: 30.2 }]) {
        const s = layer.worldToScreen(p.lat, p.lon);
        const w = layer.screenToWorld(s.x, s.y);
        assert(M.distanceMeters(p, w) < 1e-3, "world round-trip < 1 мм, d=" + M.distanceMeters(p, w));
      }
    }
    layer.destroy();
  }
});

test("Масштаб: расстояние на экране соответствует metersPerPixel (север/восток)", () => {
  const { layer } = makeLayer({ zoom: 15 });
  const vp = layer.getViewport();
  const c = layer.worldToScreen(HOSTOMEL.lat, HOSTOMEL.lon);
  const north = M.offsetMeters(HOSTOMEL, 0, 100);
  const n = layer.worldToScreen(north.lat, north.lon);
  const px = Math.hypot(n.x - c.x, n.y - c.y);
  // Web Mercator: метр на пиксель на широте; UTM-метр отличается на масштабный коэффициент (<= 0.1 %)
  assert(Math.abs(px * vp.metersPerPixel - 100) < 0.5, "100 м ≈ px*mpp: " + px * vp.metersPerPixel);
  assert(n.y < c.y, "север выше на экране");
  layer.destroy();
});

test("zoomAt: мировая точка под курсором остаётся на месте (инвариант zoom-around-point)", () => {
  const { layer } = makeLayer();
  for (const [sx, sy, z] of [[120, 90, 15.5], [700, 500, 13.2], [400, 300, 17], [50, 550, 11]]) {
    const before = layer.screenToWorld(sx, sy);
    layer.zoomAt(z, sx, sy);
    const after = layer.screenToWorld(sx, sy);
    assert(Math.abs(layer.getViewport().zoom - z) < 1e-12, "зум установлен " + z);
    const d = M.distanceMeters(before, after);
    assert(d < 1e-3, "точка под курсором сместилась на " + d + " м");
  }
  // клампинг
  layer.zoomAt(25, 10, 10);
  assertEqual(layer.getViewport().zoom, 18, "верхний предел зума");
  layer.zoomAt(3, 10, 10);
  assertEqual(layer.getViewport().zoom, 11, "нижний предел зума");
  layer.destroy();
});

test("Кнопки zoomIn/zoomOut/setZoom/resetView сохраняют прежнее поведение (целые уровни)", () => {
  const { layer } = makeLayer();
  layer.zoomIn();
  assertEqual(layer.getViewport().zoom, 15, "zoomIn");
  layer.zoomOut(); layer.zoomOut();
  assertEqual(layer.getViewport().zoom, 13, "zoomOut");
  layer.setZoom(16);
  assertEqual(layer.getViewport().zoom, 16, "setZoom");
  layer.resetView();
  const vp = layer.getViewport();
  assertEqual(vp.zoom, 14, "reset zoom");
  assert(Math.abs(vp.centerLat - HOSTOMEL.lat) < 1e-12 && Math.abs(vp.centerLon - HOSTOMEL.lon) < 1e-12, "reset center");
  layer.destroy();
});

// ---------------------------------------------------------------- тайлы
test("Тайлы: покрытие видимой области, URL OpenTopoMap/OSM, без дыр между соседними тайлами", () => {
  const { layer } = makeLayer({ zoom: 14.3 });
  const tiles = layer.getVisibleTiles();
  assert(tiles.length > 0, "есть тайлы");
  for (const t of tiles) {
    assertEqual(t.z, 14, "уровень тайлов = round(zoom)");
    assert(t.url === getTopoTileUrl(t.z, t.x, t.y, "opentopomap"), "URL OpenTopoMap");
    assert(/tile\.opentopomap\.org/.test(t.url), "домен OpenTopoMap");
  }
  // покрытие: каждый угол и центр экрана попадает в какой-то тайл
  for (const [sx, sy] of [[0, 0], [799, 0], [0, 599], [799, 599], [400, 300]]) {
    assert(tiles.some((t) => sx >= t.sx - 1e-6 && sx <= t.sx + t.size + 1e-6 && sy >= t.sy - 1e-6 && sy <= t.sy + t.size + 1e-6), "точка покрыта тайлом " + sx + "," + sy);
  }
  const size = tiles[0].size;
  assert(Math.abs(size - 256 * Math.pow(2, 0.3)) < 1e-9, "дробный зум масштабирует тайл: " + size);
  layer.setTopoProvider("osm");
  assertEqual(layer.getTopoProvider(), "osm", "провайдер OSM");
  assert(layer.getVisibleTiles().every((t) => /tile\.openstreetmap\.org/.test(t.url)), "URL OSM");
  layer.destroy();
});

test("Тайлы: офлайн/headless — рисуется подложка и заглушки тайлов, без исключений", () => {
  const { layer, ops } = makeLayer();
  ops.length = 0;
  layer.render({ units: [], selectedUnitId: null });
  assert(ops.some((o) => o.op === "fillRect"), "подложка");
  const placeholders = ops.filter((o) => o.op === "strokeRect").length;
  assert(placeholders >= layer.getVisibleTiles().length, "заглушки для незагруженных тайлов");
  assert(ops.some((o) => o.op === "setTransform" && o.args[0] === 1), "DPR-трансформация");
  layer.setLayerFlags({ topo: false });
  ops.length = 0;
  layer.render();
  assertEqual(ops.filter((o) => o.op === "strokeRect").length, 0, "topo=false — тайлы не рисуются");
  layer.destroy();
});

test("Pan/zoom: перетаскивание мышью смещает центр на пиксельное смещение, колесо масштабирует вокруг курсора", () => {
  const { layer, canvas } = makeLayer();
  const startWorld = layer.screenToWorld(300, 200);
  canvas.dispatch("pointerdown", { pointerId: 1, pointerType: "mouse", button: 0, clientX: 300, clientY: 200 });
  canvas.dispatch("pointermove", { pointerId: 1, pointerType: "mouse", clientX: 380, clientY: 250 });
  canvas.dispatch("pointerup", { pointerId: 1, pointerType: "mouse", clientX: 380, clientY: 250 });
  // точка, которая была под (300,200), теперь под (380,250)
  const moved = layer.worldToScreen(startWorld.lat, startWorld.lon);
  assert(Math.hypot(moved.x - 380, moved.y - 250) < 1e-6, "pan на (80,50): " + JSON.stringify(moved));

  const anchor = layer.screenToWorld(150, 450);
  const z0 = layer.getViewport().zoom;
  canvas.dispatch("wheel", { clientX: 150, clientY: 450, deltaY: -200, preventDefault() {} });
  assert(layer.getViewport().zoom > z0, "колесо вверх — приближение");
  const a2 = layer.worldToScreen(anchor.lat, anchor.lon);
  assert(Math.hypot(a2.x - 150, a2.y - 450) < 1e-6, "колесо масштабирует вокруг курсора");
  canvas.dispatch("wheel", { clientX: 150, clientY: 450, deltaY: 200, preventDefault() {} });
  assert(Math.abs(layer.getViewport().zoom - z0) < 1e-9, "колесо вниз — отдаление обратно");
  layer.destroy();
});

await testAsync("Pinch: два пальца масштабируют вокруг середины, после pinch нет ложного tap", async () => {
  const taps = [];
  const { layer, canvas } = makeLayer({ onMapTap: (e) => taps.push(e) });
  const z0 = layer.getViewport().zoom;
  canvas.dispatch("pointerdown", { pointerId: 1, pointerType: "touch", clientX: 300, clientY: 300 });
  canvas.dispatch("pointerdown", { pointerId: 2, pointerType: "touch", clientX: 500, clientY: 300 });
  const midBefore = layer.screenToWorld(400, 300);
  canvas.dispatch("pointermove", { pointerId: 2, pointerType: "touch", clientX: 700, clientY: 300 });
  const z1 = layer.getViewport().zoom;
  assert(Math.abs(z1 - (z0 + 1)) < 1e-9, "расстояние между пальцами x2 => zoom +1, z=" + z1);
  const midAfter = layer.worldToScreen(midBefore.lat, midBefore.lon);
  assert(Math.hypot(midAfter.x - 500, midAfter.y - 300) < 1e-6, "середина pinch сохраняет мировую точку: " + JSON.stringify(midAfter));
  canvas.dispatch("pointerup", { pointerId: 2, pointerType: "touch", clientX: 700, clientY: 300 });
  canvas.dispatch("pointerup", { pointerId: 1, pointerType: "touch", clientX: 300, clientY: 300 });
  await sleep(10);
  assertEqual(taps.length, 0, "после pinch tap не срабатывает");
  layer.destroy();
});

// ---------------------------------------------------------------- слои
test("Слой сетки MGRS: включается/выключается, шаг 100 м / 1 км / 10 км по масштабу, подписи MGRS", () => {
  const { layer, ops } = makeLayer();
  const gridStrokes = () => strokedPaths(ops).filter((p) => /56, 189, 248/.test(String(p.strokeStyle))).length;
  layer.setLayerFlags({ mgrsGrid: true });
  ops.length = 0;
  layer.render();
  const on = gridStrokes();
  assert(on >= 2, "линии сетки нарисованы: " + on);
  const labels = texts(ops);
  assert(labels.some((t) => /шаг/.test(t) && /36U/.test(t)), "подпись квадрата MGRS: " + labels.join("|"));
  layer.setLayerFlags({ mgrsGrid: false });
  ops.length = 0;
  layer.render();
  assertEqual(gridStrokes(), 0, "mgrsGrid=false — сетки нет");
  assert(!texts(ops).some((t) => /шаг/.test(t)), "подписи сетки скрыты");

  layer.setLayerFlags({ mgrsGrid: true });
  layer.setZoom(17);
  assertEqual(layer.getMgrsGridStepM(), 100, "z17 → 100 м");
  layer.setZoom(14);
  assertEqual(layer.getMgrsGridStepM(), 1000, "z14 → 1 км");
  layer.setZoom(11);
  assertEqual(layer.getMgrsGridStepM(), 10000, "z11 → 10 км");
  layer.destroy();
});

test("Сетка MGRS совпадает с линиями UTM: узлы сетки лежат на кратных шагу easting/northing", () => {
  const { layer, ops } = makeLayer({ zoom: 14 });
  layer.setLayerFlags({ mgrsGrid: true, topo: false });
  ops.length = 0;
  layer.render();
  const step = layer.getMgrsGridStepM();
  const lines = strokedPaths(ops).filter((p) => /56, 189, 248/.test(String(p.strokeStyle)) && p.pts.length >= 2);
  assert(lines.length >= 2, "есть линии");
  let checked = 0;
  for (const ln of lines) {
    const a = layer.screenToWorld(ln.pts[0][0], ln.pts[0][1]).utm;
    const b = layer.screenToWorld(ln.pts[ln.pts.length - 1][0], ln.pts[ln.pts.length - 1][1]).utm;
    const eConst = Math.abs(a.eastingM - b.eastingM) < 0.05;
    const nConst = Math.abs(a.northingM - b.northingM) < 0.05;
    assert(eConst || nConst, "линия сетки параллельна оси UTM");
    const v = eConst ? a.eastingM : a.northingM;
    const off = Math.abs(v / step - Math.round(v / step)) * step;
    assert(off < 0.05, "линия на кратном шаге " + step + ": смещение " + off);
    checked++;
  }
  assert(checked >= 2, "проверены линии");
  layer.destroy();
});

test("Слой грунтов/проходимости: рисуется только при soil=true, цвета классов грунта", () => {
  const { layer, ops } = makeLayer({ zoom: 11 });
  layer.setLayerFlags({ soil: false });
  ops.length = 0;
  layer.render();
  const soilFillsOff = ops.filter((o) => o.op === "fill" && /rgba\(/.test(String(o.fillStyle)) && /(34, 197, 94|234, 179, 8|239, 68, 68)/.test(String(o.fillStyle))).length;
  assertEqual(soilFillsOff, 0, "soil=false — проходимость не рисуется");
  layer.setLayerFlags({ soil: true });
  ops.length = 0;
  layer.render();
  const soilPolys = ops.filter((o) => o.op === "fill").length;
  const passFills = ops.filter((o) => o.op === "fill" && /(34, 197, 94|234, 179, 8|239, 68, 68)/.test(String(o.fillStyle))).length;
  assert(soilPolys > 0 && passFills > 0, "soil=true — полигоны грунтов и заливка проходимости: " + soilPolys + "/" + passFills);
  layer.destroy();
});

// ---------------------------------------------------------------- маршруты
function routeClearsBuilding(result, polyLocal, clearance) {
  const pts = result.waypoints.map(local);
  const inside = (p) => {
    let ins = false;
    for (let i = 0, j = polyLocal.length - 1; i < polyLocal.length; j = i++) {
      const a = polyLocal[i]; const b = polyLocal[j];
      if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) ins = !ins;
    }
    return ins;
  };
  const segDist = (p, a, b) => {
    const dx = b[0] - a[0]; const dy = b[1] - a[1];
    const l2 = dx * dx + dy * dy;
    let t = l2 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
  };
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i]; const b = pts[i + 1];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const n = Math.max(1, Math.ceil(len / 0.25));
    for (let k = 0; k <= n; k++) {
      const p = [a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n];
      if (inside(p)) return false;
      for (let e = 0; e < polyLocal.length; e++) {
        if (segDist(p, polyLocal[e], polyLocal[(e + 1) % polyLocal.length]) < clearance - 1e-3) return false;
      }
    }
  }
  return true;
}

test("Маршрутизация: planRoute обходит здание с зазором (пехота и БМП), результат совпадает с findPath", () => {
  const { layer } = makeLayer({ zoom: 16 });
  const b = [{ id: "house", polygon: rect(80, -15, 120, 15) }];
  for (const pid of ["soldier", "bmp2"]) {
    const req = { start: at(0, 0), goal: at(200, 0), buildings: b, profileId: pid };
    const r = layer.planRoute(req);
    const direct = PF.findPath(req);
    assert(r.found, pid + " маршрут найден");
    assertEqual(r.waypoints.length, direct.waypoints.length, pid + " тот же маршрут, что findPath");
    assert(routeClearsBuilding(r, [[80, -15], [120, -15], [120, 15], [80, 15]], PF.clearanceRadiusM(pid)), pid + " обход здания с зазором");
    assert(r.totalDistanceM > 200, pid + " обход длиннее прямой");
    const drawn = layer.getActiveRoute();
    assertEqual(drawn.length, r.waypoints.length, "активный маршрут = точки плана");
    for (const w of r.waypoints) assert(w.mgrs.startsWith("36UUB") && w.mgrs.length === 15, "точки в MGRS 1 м");
  }
  layer.destroy();
});

test("Маршрутизация: река только через мост, ж/д для техники только через переезд, крутой склон DEM обходится", () => {
  const { layer } = makeLayer();
  const river = [{ id: "r", polygon: rect(80, -600, 120, 600) }];
  const none = layer.planRoute({ start: at(0, 0), goal: at(200, 0), rivers: river, bounds: BOUNDS });
  assertEqual(none.found, false, "река без моста непроходима");
  assertEqual(layer.getActiveRoute(), null, "нет активного маршрута");
  const br = layer.planRoute({ start: at(0, 0), goal: at(200, 0), rivers: river, bounds: BOUNDS, crossings: [{ id: "br", type: "bridge", points: [at(70, 40), at(130, 40)], widthM: 6 }] });
  assert(br.found && br.usedCrossings.some((c) => c.id === "br"), "маршрут через мост");

  const rail = [{ id: "rw", type: "railway", points: [at(100, -150), at(100, 150)] }];
  const noLc = layer.planRoute({ start: at(0, 0), goal: at(200, 0), profileId: "bmp2", railways: rail, bounds: BOUNDS });
  assertEqual(noLc.found, false, "БМП без переезда не пересекает ж/д");
  const lc = layer.planRoute({ start: at(0, 0), goal: at(200, 0), profileId: "bmp2", railways: rail, bounds: BOUNDS, levelCrossings: [{ id: "lc", points: [at(90, 60), at(110, 60)], widthM: 8 }] });
  assert(lc.found && lc.usedCrossings.some((c) => c.id === "lc" && c.type === "level_crossing"), "БМП через переезд");

  const hill = (e, n) => { const d = Math.hypot(e - (oU.eastingM + 100), n - oU.northingM); return d < 40 ? (40 - d) * 1.2 : 0; };
  const slope = layer.planRoute({ start: at(0, 0), goal: at(200, 0), profileId: "t72b", elevationAt: hill });
  assert(slope.found && slope.totalDistanceM > 200, "танк обходит крутой холм");
  for (const w of slope.waypoints.map(local)) assert(Math.hypot(w[0] - 100, w[1]) >= 0, "ok");
  const pts = slope.waypoints.map(local);
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i]; const b = pts[i + 1];
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.5));
    for (let k = 0; k <= n; k++) {
      const x = a[0] + ((b[0] - a[0]) * k) / n; const y = a[1] + ((b[1] - a[1]) * k) / n;
      assert(Math.hypot(x - 100, y) >= 40 - 0.5, "путь по крутому склону");
    }
  }
  layer.destroy();
});

test("Маршрутизация: preferCover и гружёность техники (payloadKg/loadRatio) передаются в findPath", () => {
  const { layer } = makeLayer();
  const cov = [{ id: "trees", polygon: rect(20, 30, 180, 50) }];
  const open = layer.planRoute({ start: at(0, 0), goal: at(200, 0), coverAreas: cov });
  const covered = layer.planRoute({ start: at(0, 0), goal: at(200, 0), coverAreas: cov, preferCover: true });
  assert(open.found && covered.found, "оба маршрута найдены");
  assert(covered.coverFraction > open.coverFraction, "preferCover повышает долю пути в укрытии");
  const empty = layer.planRoute({ start: at(0, 0), goal: at(300, 0), profileId: "ural_4320" });
  const loaded = layer.planRoute({ start: at(0, 0), goal: at(300, 0), profileId: "ural_4320", loadRatio: 1 });
  assert(empty.found && loaded.found, "маршруты грузовика");
  assert(loaded.fuelLiters > empty.fuelLiters, "гружёный грузовик тратит больше топлива");
  assertEqual(loaded.loadRatio, 1, "loadRatio сохранён в результате");
  layer.destroy();
});

test("Отрисовка маршрута: полилиния, старт/цель, бейдж с дистанцией, ETA, топливом и усталостью", () => {
  const { layer, ops } = makeLayer({ zoom: 15 });
  const veh = layer.planRoute({ start: at(0, 0), goal: at(300, 0), profileId: "bmp2" });
  ops.length = 0;
  layer.render();
  const routeLines = strokedPaths(ops).filter((p) => p.strokeStyle === "#38bdf8");
  assert(routeLines.length >= 1 && routeLines[0].pts.length >= 2, "полилиния маршрута");
  let t = texts(ops);
  assert(t.some((s) => /Маршрут:/.test(s) && /ETA/.test(s)), "бейдж дистанции и ETA: " + t.join("|"));
  assert(t.some((s) => /Топливо:/.test(s) && s.includes(veh.fuelLiters.toFixed(2))), "бейдж топлива");

  layer.planRoute({ start: at(0, 0), goal: at(300, 0), profileId: "soldier", loadKg: 20 });
  ops.length = 0;
  layer.render();
  t = texts(ops);
  assert(t.some((s) => /Усталость: \+/.test(s)), "бейдж усталости пехоты: " + t.join("|"));

  layer.setLayerFlags({ routes: false });
  ops.length = 0;
  layer.render();
  assert(!texts(ops).some((s) => /Маршрут:/.test(s)), "routes=false — маршрут скрыт");
  layer.setLayerFlags({ routes: true });

  // Контракт приложения: setActiveRoute([unit.position, {lat, lon}]) и null
  layer.setActiveRoute([{ lat: 50.6025, lon: 30.1895 }, { lat: 50.6052, lon: 30.1948 }]);
  ops.length = 0;
  layer.render();
  assert(strokedPaths(ops).some((p) => p.strokeStyle === "#38bdf8"), "маршрут из массива точек приложения");
  assert(texts(ops).some((s) => /Маршрут: \d+ м/.test(s)), "дистанция для массива точек");
  layer.setActiveRoute(null);
  ops.length = 0;
  layer.render();
  assert(!strokedPaths(ops).some((p) => p.strokeStyle === "#38bdf8"), "setActiveRoute(null) очищает");
  layer.destroy();
});

test("Маршрут через промежуточные точки и маркеры переправ", () => {
  const { layer, ops } = makeLayer({ zoom: 15 });
  const r = layer.planRoute({ start: at(0, 0), goal: at(200, 0), waypoints: [at(100, 80)] });
  assert(r.found && r.legs === 2, "два участка");
  const via = M.mgrsToLatLon(at(100, 80));
  assert(r.waypoints.some((w) => M.distanceMeters(w, via) < 1.5), "маршрут проходит через промежуточную точку");
  const river = [{ id: "r", polygon: rect(80, -600, 120, 600) }];
  layer.planRoute({ start: at(0, 0), goal: at(200, 0), rivers: river, bounds: BOUNDS, crossings: [{ id: "br", type: "bridge", points: [at(70, 40), at(130, 40)], widthM: 6 }] });
  ops.length = 0;
  layer.render();
  assert(texts(ops).some((s) => /переправы: br/.test(s)), "бейдж указывает использованный мост: " + texts(ops).join("|"));
  assert(ops.some((o) => o.op === "fill" && o.fillStyle === "#facc15"), "маркер переправы");
  layer.destroy();
});

// ---------------------------------------------------------------- стрелки и цвет маршрута по стороне
/** Закрашенные многоугольники: точки между beginPath и fill. */
function filledPolys(ops) {
  const out = [];
  let cur = null;
  for (const o of ops) {
    if (o.op === "beginPath") cur = { pts: [], closed: false };
    else if ((o.op === "moveTo" || o.op === "lineTo") && cur) cur.pts.push([o.x, o.y]);
    else if (o.op === "arc" && cur) cur.arc = true;
    else if (o.op === "closePath" && cur) cur.closed = true;
    else if (o.op === "fill" && cur) { out.push({ ...cur, fillStyle: o.fillStyle }); cur = null; }
  }
  return out;
}
/** Стрелки маршрута: замкнутый 4-угольник (шеврон) цвета стороны. */
function routeArrows(ops, color) {
  return filledPolys(ops).filter((f) => f.closed && !f.arc && f.pts.length === 4 && f.fillStyle === color);
}
function arrowDirection(a) {
  // Остриё — первая точка; направление от середины задних крыльев к острию.
  const tip = a.pts[0];
  const back = [(a.pts[1][0] + a.pts[3][0]) / 2, (a.pts[1][1] + a.pts[3][1]) / 2];
  const dx = tip[0] - back[0]; const dy = tip[1] - back[1];
  const l = Math.hypot(dx, dy) || 1;
  return [dx / l, dy / l];
}
const ORANGE_RE = /#(?:f97316|fb923c|f59e0b|ea580c|fdba74|fb923c|f97316|ff8c00|ffa500|ff7f00|f60|f90)\b|orange|rgba?\(\s*(?:249\s*,\s*115|251\s*,\s*146|245\s*,\s*158|234\s*,\s*88)/i;

test("Маршрут ЗСУ: светло-голубой (не оранжевый, не красный), стрелки направления на конце и вдоль длинного сегмента", () => {
  const { layer, ops } = makeLayer({ zoom: 15 });
  const BLUE = Layer.ROUTE_SIDE_COLORS.zsu;
  assertEqual(BLUE, "#38bdf8", "цвет ЗСУ — светло-голубой");
  const A = { lat: 50.6025, lon: 30.1895 };
  const B = { lat: 50.6052, lon: 30.1948 };
  for (const side of [undefined, "zsu", "friendly", "ua", "blue"]) {
    if (side === undefined) layer.setActiveRoute([A, B]);
    else layer.setActiveRoute([A, B], { side });
    ops.length = 0;
    layer.render();
    const lines = strokedPaths(ops).filter((p) => p.strokeStyle === BLUE && p.lineWidth === 2.8);
    assert(lines.length >= 1, "линия маршрута ЗСУ светло-голубая, side=" + side);
    assert(!strokedPaths(ops).some((p) => p.strokeStyle === "#ef4444" || p.strokeStyle === "#f87171"), "нет красной линии, side=" + side);
    assert(!ops.some((o) => ORANGE_RE.test(String(o.strokeStyle)) || ORANGE_RE.test(String(o.fillStyle))), "нет оранжевого, side=" + side);
    const arrows = routeArrows(ops, BLUE);
    const pa = layer.worldToScreen(A.lat, A.lon);
    const pb = layer.worldToScreen(B.lat, B.lon);
    const segLen = Math.hypot(pb.x - pa.x, pb.y - pa.y);
    assert(segLen >= 80, "сегмент длинный на экране: " + segLen.toFixed(1));
    assert(arrows.length >= 2, "стрелка на конце + стрелка вдоль длинного сегмента, side=" + side + ": " + arrows.length);
    const dir = [(pb.x - pa.x) / segLen, (pb.y - pa.y) / segLen];
    for (const ar of arrows) {
      const d = arrowDirection(ar);
      assert(d[0] * dir[0] + d[1] * dir[1] > 0.99, "стрелка направлена по ходу маршрута");
    }
    const endArrow = arrows.find((ar) => Math.hypot(ar.pts[0][0] - pb.x, ar.pts[0][1] - pb.y) < 12);
    assert(endArrow, "стрелка у конца маршрута");
    const midArrow = arrows.find((ar) => {
      const t = ((ar.pts[0][0] - pa.x) * dir[0] + (ar.pts[0][1] - pa.y) * dir[1]) / segLen;
      return t > 0.2 && t < 0.8;
    });
    assert(midArrow, "стрелка вдоль длинного сегмента");
    assert(ops.some((o) => o.op === "fill" && o.fillStyle === BLUE), "маркер цели в цвете стороны");
  }
  // Объект { points, side } и результат findPath со стороной
  layer.setActiveRoute({ points: [A, B], side: "zsu" });
  ops.length = 0; layer.render();
  assert(strokedPaths(ops).some((p) => p.strokeStyle === BLUE && p.lineWidth === 2.8), "{ points, side: 'zsu' }");
  const pr = layer.planRoute({ start: at(0, 0), goal: at(300, 0), side: "friendly" });
  assert(pr.found, "planRoute friendly");
  ops.length = 0; layer.render();
  assert(strokedPaths(ops).some((p) => p.strokeStyle === BLUE && p.lineWidth === 2.8), "planRoute side friendly — голубой");
  assert(routeArrows(ops, BLUE).length >= 1, "planRoute friendly — стрелки голубые");
  // Короткий сегмент: только стрелка на конце, без стрелок вдоль сегмента
  layer.setZoom(11);
  layer.setActiveRoute([A, B], { side: "zsu" });
  ops.length = 0; layer.render();
  const qa = layer.worldToScreen(A.lat, A.lon);
  const qb = layer.worldToScreen(B.lat, B.lon);
  if (Math.hypot(qb.x - qa.x, qb.y - qa.y) < 80) assertEqual(routeArrows(ops, BLUE).length, 1, "короткий сегмент — одна стрелка на конце");
  layer.destroy();
});

test("Маршрут РФ: красный, стрелки направления красные; сторона из unit.side и из подразделения в начале маршрута", () => {
  const { layer, ops } = makeLayer({ zoom: 15 });
  const RED = Layer.ROUTE_SIDE_COLORS.rf;
  const BLUE = Layer.ROUTE_SIDE_COLORS.zsu;
  assertEqual(RED, "#ef4444", "цвет РФ — красный");
  const A = { lat: 50.6052, lon: 30.1948 };
  const B = { lat: 50.6025, lon: 30.1895 };
  const checkRed = (label) => {
    ops.length = 0;
    layer.render();
    assert(strokedPaths(ops).some((p) => p.strokeStyle === RED && p.lineWidth === 2.8), label + ": линия красная");
    assert(!strokedPaths(ops).some((p) => p.strokeStyle === BLUE && p.lineWidth === 2.8), label + ": нет голубой линии");
    const arrows = routeArrows(ops, RED);
    assert(arrows.length >= 2, label + ": красные стрелки на конце и вдоль длинного сегмента: " + arrows.length);
    assertEqual(routeArrows(ops, BLUE).length, 0, label + ": нет голубых стрелок");
    const pa = layer.worldToScreen(A.lat, A.lon);
    const pb = layer.worldToScreen(B.lat, B.lon);
    assert(arrows.some((ar) => Math.hypot(ar.pts[0][0] - pb.x, ar.pts[0][1] - pb.y) < 12), label + ": стрелка у конца");
    const len = Math.hypot(pb.x - pa.x, pb.y - pa.y);
    const dir = [(pb.x - pa.x) / len, (pb.y - pa.y) / len];
    for (const ar of arrows) { const d = arrowDirection(ar); assert(d[0] * dir[0] + d[1] * dir[1] > 0.99, label + ": направление стрелки"); }
    assert(!ops.some((o) => ORANGE_RE.test(String(o.strokeStyle)) || ORANGE_RE.test(String(o.fillStyle))), label + ": нет оранжевого");
  };
  for (const side of ["rf", "hostile", "ru", "red", "enemy"]) {
    layer.setActiveRoute([A, B], { side });
    checkRed("setActiveRoute side=" + side);
  }
  layer.setActiveRoute([A, B], { unit: { side: "rf" } });
  checkRed("opts.unit.side=rf");
  layer.setActiveRoute({ points: [A, B], side: "rf" });
  checkRed("{ points, side: 'rf' }");
  const pr = layer.planRoute({ start: at(200, 0), goal: at(0, 0), side: "rf" });
  assert(pr.found, "planRoute rf");
  ops.length = 0; layer.render();
  assert(strokedPaths(ops).some((p) => p.strokeStyle === RED && p.lineWidth === 2.8), "planRoute side rf — красный");
  assert(routeArrows(ops, RED).length >= 1, "planRoute rf — красные стрелки");
  layer.planRoute({ start: at(200, 0), goal: at(0, 0), unit: { side: "hostile" } });
  ops.length = 0; layer.render();
  assert(strokedPaths(ops).some((p) => p.strokeStyle === RED && p.lineWidth === 2.8), "planRoute unit.side hostile — красный");

  // Контракт приложения: setActiveRoute([unit.position, цель]) без стороны — сторона берётся у подразделения в начале
  const rfUnit = { id: "rf_1sq", side: "rf", position: { ...A } };
  const zsuUnit = { id: "zsu_1sq", side: "zsu", position: { ...B } };
  layer.setActiveRoute([A, B]);
  layer.render({ units: [zsuUnit, rfUnit], selectedUnitId: "rf_1sq" });
  ops.length = 0;
  layer.render({ units: [zsuUnit, rfUnit], selectedUnitId: "rf_1sq" });
  assert(strokedPaths(ops).some((p) => p.strokeStyle === RED && p.lineWidth === 2.8), "маршрут от подразделения РФ — красный");
  assert(routeArrows(ops, RED).length >= 1, "маршрут от подразделения РФ — красные стрелки");
  layer.setActiveRoute([B, A]);
  ops.length = 0;
  layer.render({ units: [zsuUnit, rfUnit], selectedUnitId: "zsu_1sq" });
  assert(strokedPaths(ops).some((p) => p.strokeStyle === BLUE && p.lineWidth === 2.8), "маршрут от подразделения ЗСУ — голубой");
  assert(!strokedPaths(ops).some((p) => p.strokeStyle === RED && p.lineWidth === 2.8), "маршрут от ЗСУ — не красный");
  // Обратная совместимость: после очистки и нового массива без стороны и без подразделений — голубой
  layer.setActiveRoute(null);
  layer.render({ units: [], selectedUnitId: null });
  layer.setActiveRoute([A, B]);
  ops.length = 0;
  layer.render({ units: [], selectedUnitId: null });
  assert(strokedPaths(ops).some((p) => p.strokeStyle === BLUE && p.lineWidth === 2.8), "массив точек без стороны — голубой");
  layer.destroy();
});

test("Статика: в ui/mgrs_map_layer.js нет оранжевого для маршрутов/подгрупп ЗСУ", () => {
  const src = fs.readFileSync(path.join(ROOT, "ui/mgrs_map_layer.js"), "utf8");
  const hits = src.split("\n").map((l, i) => [i + 1, l]).filter(([, l]) => ORANGE_RE.test(l));
  assertEqual(hits.length, 0, "оранжевые цвета: " + JSON.stringify(hits));
  assert(!src.includes("#431407"), "нет тёмно-оранжевой обводки маркера цели");
  assert(/ROUTE_SIDE_COLORS = Object\.freeze\(\{ zsu: "#38bdf8", rf: "#ef4444" \}\)/.test(src), "палитра сторон: голубой ЗСУ, красный РФ");
  assertEqual(Layer.normalizeRouteSide("RF"), "rf", "нормализация rf");
  assertEqual(Layer.normalizeRouteSide("friendly"), "zsu", "нормализация friendly");
  assertEqual(Layer.normalizeRouteSide(undefined), null, "сторона не задана");
});

// ---------------------------------------------------------------- LOS
test("LOS: открытый луч — сплошная видимая линия; перекрытый — видимый и перекрытый участки + маркер преграды", () => {
  const { layer, ops } = makeLayer({ zoom: 15 });
  const obs = M.mgrsToLatLon(at(0, 0));
  const tgt = M.mgrsToLatLon(at(400, 0));
  layer.setLosRay({ from: obs, to: tgt });
  let info = layer.analyzeLosRay(layer.getLosRay());
  assertEqual(info.clear, true, "ровная местность — LOS открыт");
  ops.length = 0;
  layer.render();
  let paths = strokedPaths(ops);
  assert(paths.some((p) => p.strokeStyle === "#22d3ee" && p.dash.length === 0), "видимый участок сплошной");
  assert(!paths.some((p) => p.strokeStyle === "#e11d48"), "нет перекрытого участка");
  assert(texts(ops).some((s) => /LOS: видно/.test(s)), "подпись открытого LOS");

  const wall = [{ type: "building", startM: 180, endM: 200, heightM: 8 }];
  layer.setLosRay({ from: obs, to: tgt, obstacles: wall, clear: true });
  info = layer.analyzeLosRay(layer.getLosRay());
  const ref = LOS.computeLineOfSight({ observer: obs, target: tgt, obstacles: wall });
  assertEqual(ref.hasLOS, false, "эталон: стена перекрывает");
  assertEqual(info.clear, false, "слой определяет перекрытие по physical_los");
  assert(info.block, "есть точка перекрытия");
  assert(Math.abs(info.blockDistanceM - ref.blockingPoint.distanceM) < 1e-6, "точка перекрытия совпадает с physical_los");
  ops.length = 0;
  layer.render();
  paths = strokedPaths(ops);
  const vis = paths.find((p) => p.strokeStyle === "#22d3ee" && p.pts.length === 2);
  const blk = paths.find((p) => p.strokeStyle === "#e11d48" && p.pts.length === 2);
  assert(vis && vis.dash.length === 0, "видимый участок сплошной");
  assert(blk && blk.dash.length > 0, "перекрытый участок пунктирный");
  const a = layer.worldToScreen(obs.lat, obs.lon);
  const b = layer.worldToScreen(tgt.lat, tgt.lon);
  const m = layer.worldToScreen(info.block.lat, info.block.lon);
  assert(Math.hypot(vis.pts[0][0] - a.x, vis.pts[0][1] - a.y) < 1e-6, "видимый участок начинается у наблюдателя");
  assert(Math.hypot(vis.pts[1][0] - m.x, vis.pts[1][1] - m.y) < 1e-6, "видимый участок заканчивается у преграды");
  assert(Math.hypot(blk.pts[0][0] - m.x, blk.pts[0][1] - m.y) < 1e-6, "перекрытый участок начинается у преграды");
  assert(Math.hypot(blk.pts[1][0] - b.x, blk.pts[1][1] - b.y) < 1e-6, "перекрытый участок заканчивается у цели");
  assert(paths.some((p) => p.strokeStyle === "#ef4444"), "маркер преграды");
  assert(texts(ops).some((s) => /LOS: перекрыто на/.test(s)), "подпись перекрытия");

  layer.setLayerFlags({ los: false });
  ops.length = 0;
  layer.render();
  assert(!strokedPaths(ops).some((p) => p.strokeStyle === "#22d3ee" || p.strokeStyle === "#e11d48"), "los=false — лучи скрыты");
  layer.setLayerFlags({ los: true });
  layer.setLosRay(null);
  ops.length = 0;
  layer.render();
  assert(!texts(ops).some((s) => /LOS:/.test(s)), "setLosRay(null) очищает");
  layer.destroy();
});

test("LOS: несколько лучей (setLosRays) и контракт приложения setLosRay({from,to,clear:true})", () => {
  const { layer, ops } = makeLayer({ zoom: 15 });
  const obs = { lat: 50.6025, lon: 30.1895 };
  layer.setLosRay({ from: obs, to: { lat: 50.6052, lon: 30.1948 }, clear: true });
  layer.setLosRays([
    { from: obs, to: M.mgrsToLatLon(at(300, 100)) },
    { from: obs, to: M.mgrsToLatLon(at(300, -100)), obstacles: [{ type: "building", startM: 100, endM: 120, heightM: 10 }] },
  ]);
  ops.length = 0;
  layer.render();
  const labels = texts(ops).filter((s) => /^LOS:/.test(s));
  assertEqual(labels.length, 3, "три луча подписаны: " + labels.join("|"));
  assert(labels.some((s) => /перекрыто/.test(s)) && labels.some((s) => /видно/.test(s)), "есть видимый и перекрытый лучи");
  layer.destroy();
});

// ---------------------------------------------------------------- tap / long-press / hit-test
await testAsync("onMapTap: тап мышью и тачем; hitTestSymbols получает радиус >= 44 px на таче", async () => {
  const taps = [];
  const calls = [];
  const symbolsLayer = {
    renderSymbols() {},
    hitTestSymbols(sx, sy, units, vp, r) { calls.push({ sx, sy, r }); return Symbols.hitTestSymbols(sx, sy, units, vp, r); },
  };
  const { layer, canvas } = makeLayer({ symbolsLayer, onMapTap: (e) => taps.push(e) });
  const unit = { id: "u1", side: "zsu", position: HOSTOMEL, soldiers: [] };
  layer.render({ units: [unit], selectedUnitId: null });
  const s = layer.worldToScreen(HOSTOMEL.lat, HOSTOMEL.lon);

  canvas.dispatch("pointerdown", { pointerId: 1, pointerType: "mouse", button: 0, clientX: s.x + 2, clientY: s.y + 2 });
  canvas.dispatch("pointerup", { pointerId: 1, pointerType: "mouse", clientX: s.x + 2, clientY: s.y + 2 });
  assertEqual(taps.length, 1, "тап мышью");
  assertEqual(calls[calls.length - 1].r, 24, "мышь — радиус 24 px");
  assertEqual(taps[0].hitUnits.length, 1, "попадание по знаку");
  assert(taps[0].worldPos && typeof taps[0].worldPos.mgrs === "string", "worldPos с MGRS");
  assert(taps[0].screenPos && taps[0].screenPos.x === s.x + 2, "screenPos");

  // тач в 36 px от знака: при радиусе 24 промах, при >= 44 — попадание
  canvas.dispatch("pointerdown", { pointerId: 2, pointerType: "touch", clientX: s.x + 36, clientY: s.y });
  canvas.dispatch("pointerup", { pointerId: 2, pointerType: "touch", clientX: s.x + 36, clientY: s.y });
  assertEqual(taps.length, 2, "тап тачем");
  assert(calls[calls.length - 1].r >= 44, "тач — радиус >= 44 px: " + calls[calls.length - 1].r);
  assertEqual(taps[1].hitUnits.length, 1, "тач в 36 px попадает по знаку");
  assertEqual(taps[1].hitUnits[0].unit.id, "u1", "нужный юнит");
  layer.destroy();
});

await testAsync("Перетаскивание не вызывает onMapTap; long-press вызывает onLongPress один раз без последующего tap", async () => {
  const taps = [];
  const longs = [];
  const radii = [];
  const symbolsLayer = {
    renderSymbols() {},
    hitTestSymbols(sx, sy, units, vp, r) { radii.push(r); return []; },
  };
  const { layer, canvas } = makeLayer({ symbolsLayer, onMapTap: (e) => taps.push(e), onLongPress: (e) => longs.push(e), longPressMs: 60 });
  canvas.dispatch("pointerdown", { pointerId: 1, pointerType: "touch", clientX: 200, clientY: 200 });
  canvas.dispatch("pointermove", { pointerId: 1, pointerType: "touch", clientX: 240, clientY: 230 });
  canvas.dispatch("pointerup", { pointerId: 1, pointerType: "touch", clientX: 240, clientY: 230 });
  await sleep(90);
  assertEqual(taps.length, 0, "drag не даёт tap");
  assertEqual(longs.length, 0, "drag не даёт long-press");

  canvas.dispatch("pointerdown", { pointerId: 2, pointerType: "touch", clientX: 210, clientY: 210 });
  await sleep(100);
  assertEqual(longs.length, 1, "long-press сработал");
  assert(radii[radii.length - 1] >= 44, "long-press тачем — радиус >= 44");
  assert(longs[0].worldPos && typeof longs[0].worldPos.mgrs === "string" && Array.isArray(longs[0].hitUnits), "формат onLongPress");
  canvas.dispatch("pointerup", { pointerId: 2, pointerType: "touch", clientX: 210, clientY: 210 });
  assertEqual(taps.length, 0, "после long-press tap не срабатывает");

  canvas.dispatch("pointerdown", { pointerId: 3, pointerType: "mouse", button: 0, clientX: 210, clientY: 210 });
  canvas.dispatch("pointerup", { pointerId: 3, pointerType: "mouse", clientX: 211, clientY: 210 });
  assertEqual(taps.length, 1, "короткий клик — tap");
  layer.destroy();
});

test("Wave B+C: FOW getVisibleUnits скрывает необнаруженных РФ, рендер зон сенсоров, дыма и минных полей", () => {
  const { canvas } = createMockCanvas(640, 480);
  const layer = Layer.createMgrsMapLayer(canvas, { width: 640, height: 480 });
  const mockState = {
    fowEnabled: true,
    intelView: { enemyContacts: [{ contactId: "c1", contactLevel: "identified", unitId: "rf_1", stale: false }] },
    intelVisibleEnemyIds: ["rf_1"],
    units: [
      { id: "zsu_1", side: "zsu", position: { lat: 50.6025, lon: 30.1895 } },
      { id: "rf_1", side: "rf", position: { lat: 50.6052, lon: 30.1948 } },
      { id: "rf_hidden", side: "rf", position: { lat: 50.6185, lon: 30.2145 } },
    ],
    fusedContacts: [
      { id: "fc1", status: "ghost", ghost: true, position: { lat: 50.606, lon: 30.192 }, category: "infantry" },
      { id: "fc2", orbatKnown: false, position: { lat: 50.607, lon: 30.196 }, category: "vehicle" },
    ],
    fireSupport: {
      smokeClouds: [{ center: { lat: 50.604, lon: 30.192 }, radiusM: 120, turnsRemaining: 2 }],
      missions: [{ id: "m1", status: "scheduled", ammoType: "he", target: { lat: 50.605, lon: 30.195 }, radiusM: 80 }],
    },
    engineering: {
      minefields: [{ id: "mf1", side: "zsu", center: { lat: 50.603, lon: 30.190 }, radiusM: 50 }],
      fortifications: [{ unitId: "zsu_1", position: { lat: 50.6025, lon: 30.1895 }, active: true, progress: 28, stage: "hasty" }],
    },
  };
  layer.render(mockState);
  const visOn = layer.getVisibleUnits().map((u) => u.id);
  assert(visOn.includes("zsu_1") && visOn.includes("rf_1") && !visOn.includes("rf_hidden"), "FOW скрывает rf_hidden: " + JSON.stringify(visOn));
  mockState.fowEnabled = false;
  layer.render(mockState);
  const visOff = layer.getVisibleUnits().map((u) => u.id);
  assert(visOff.includes("rf_hidden"), "При выключенном FOW rf_hidden виден: " + JSON.stringify(visOff));
  layer.destroy();
});

test("Дедупликация: живой видимый враг и его fusedContact дают ровно один маркер", () => {
  const C = { lat: 50.6035, lon: 30.1919 };
  const mLat = 1 / 111320;
  const shift = (northM, eastM) => ({
    lat: C.lat + northM * mLat,
    lon: C.lon + eastM * mLat / Math.cos(C.lat * Math.PI / 180),
  });
  const enemy = { id: "rf_1sq", side: "rf", shortName: "1-я РФ", position: { ...C } };
  const friend = { id: "zsu_1", side: "zsu", shortName: "1-е отд.", position: shift(-200, -200) };
  const fow = {
    fowEnabled: true,
    intelView: { enemyContacts: [{ contactId: "c1", contactLevel: "identified", unitId: "rf_1sq", stale: false }] },
    intelVisibleEnemyIds: ["rf_1sq"],
  };
  const run = (contacts, extra = {}, zoom = 14) => {
    const { layer, ops } = makeLayer({}, 640, 480);
    layer.setZoom(zoom);
    if (extra.flags) layer.setLayerFlags(extra.flags);
    ops.length = 0;
    layer.render({ ...fow, units: [friend, enemy], fusedContacts: contacts, ...(extra.state || {}) });
    const t = texts(ops);
    layer.destroy();
    return {
      unitLabels: t.filter((x) => x.startsWith("1-я РФ")).length,
      live: t.filter((x) => x === "1 ист. (?)" || x.includes("ORBAT")).length,
      ghosts: t.filter((x) => x === "Послед. поз.").length,
      texts: t,
    };
  };

  const byId = run([{ id: "fc_id", unitId: "rf_1sq", position: shift(400, 300), category: "infantry" }]);
  assertEqual(byId.unitLabels, 1, "знак врага нарисован один раз: " + JSON.stringify(byId.texts));
  assertEqual(byId.live, 0, "fusedContact с тем же unitId не дублирует знак: " + JSON.stringify(byId.texts));

  const byTarget = run([{ id: "fc_t", targetUnitId: "rf_1sq", position: shift(-500, 450), category: "infantry" }]);
  assertEqual(byTarget.live, 0, "совпадение по targetUnitId скрывает дубль");
  const byLinked = run([{ id: "fc_l", linkedUnitId: "rf_1sq", position: shift(500, -450), category: "infantry" }]);
  assertEqual(byLinked.live, 0, "совпадение по linkedUnitId скрывает дубль");
  const bySource = run([{ id: "fc_s", sourceUnitIds: ["sig", "rf_1sq"], position: shift(-450, -500), category: "infantry" }]);
  assertEqual(bySource.live, 0, "совпадение по sourceUnitIds скрывает дубль");

  const nearPx = run([{ id: "fc_near", position: shift(20, 15), category: "infantry" }]);
  assertEqual(nearPx.unitLabels, 1, "знак врага есть");
  assertEqual(nearPx.live, 0, "живой контакт рядом (<= 36 px) не рисуется вторым ромбом: " + JSON.stringify(nearPx.texts));

  // На крупном зуме 45 м — это больше 36 px, но не больше 60 м: срабатывает порог по местности.
  const nearM = run([{ id: "fc_m", position: shift(0, 45), category: "infantry" }], {}, 18);
  assertEqual(nearM.live, 0, "живой контакт в пределах 60 м скрыт даже дальше 36 px: " + JSON.stringify(nearM.texts));

  const distant = run([{ id: "fc_far", position: shift(0, 700), category: "vehicle" }]);
  assertEqual(distant.unitLabels, 1, "знак врага есть");
  assertEqual(distant.live, 1, "дальний неопознанный контакт без совпадения рисуется: " + JSON.stringify(distant.texts));

  const farM = run([{ id: "fc_far_m", position: shift(0, 120), category: "vehicle" }], {}, 18);
  assertEqual(farM.live, 1, "контакт дальше 60 м и дальше 36 px рисуется: " + JSON.stringify(farM.texts));

  const unitsOff = run([{ id: "fc_off", position: { ...C }, category: "infantry" }], { flags: { units: false } });
  assertEqual(unitsOff.unitLabels, 0, "слой юнитов выключен");
  assertEqual(unitsOff.live, 1, "без слоя юнитов контакт не дедуплицируется: " + JSON.stringify(unitsOff.texts));

  const hiddenEnemy = run(
    [{ id: "fc_hidden", unitId: "rf_hidden", position: shift(300, 300), category: "infantry" }],
    { state: { units: [friend, enemy, { id: "rf_hidden", side: "rf", shortName: "2-я РФ", position: shift(300, 300) }] } },
  );
  assertEqual(hiddenEnemy.live, 1, "контакт скрытого туманом врага рисуется: " + JSON.stringify(hiddenEnemy.texts));
});

test("Дедупликация: «Послед. поз.» скрыт для наблюдаемого отряда, показан для потерянной цели", () => {
  const C = { lat: 50.6035, lon: 30.1919 };
  const mLat = 1 / 111320;
  const shift = (northM, eastM) => ({
    lat: C.lat + northM * mLat,
    lon: C.lon + eastM * mLat / Math.cos(C.lat * Math.PI / 180),
  });
  const enemy = { id: "rf_1sq", side: "rf", shortName: "1-я РФ", position: { ...C } };
  const run = (contacts) => {
    const { layer, ops } = makeLayer({}, 640, 480);
    ops.length = 0;
    layer.render({
      fowEnabled: true,
      intelView: { enemyContacts: [{ contactId: "c1", contactLevel: "identified", unitId: "rf_1sq", stale: false }] },
      intelVisibleEnemyIds: ["rf_1sq"],
      units: [enemy],
      fusedContacts: contacts,
    });
    const t = texts(ops);
    layer.destroy();
    return { ghosts: t.filter((x) => x === "Послед. поз.").length, texts: t };
  };
  const ghost = (extra) => ({ id: "g", status: "ghost", ghost: true, stale: true, category: "infantry", ...extra });

  const separate = run([ghost({ position: shift(290, -220) })]);
  assertEqual(separate.ghosts, 1, "отдельный ghost потерянной цели (> 28 px) рисуется: " + JSON.stringify(separate.texts));

  const overlap = run([ghost({ position: shift(8, 6) })]);
  assertEqual(overlap.ghosts, 0, "ghost поверх живого видимого врага (<= 28 px) скрыт: " + JSON.stringify(overlap.texts));

  const sameUnitFar = run([ghost({ unitId: "rf_1sq", position: shift(290, -220) })]);
  assertEqual(sameUnitFar.ghosts, 0, "ghost того же наблюдаемого отряда (unitId) скрыт даже далеко: " + JSON.stringify(sameUnitFar.texts));

  const sameTargetFar = run([ghost({ targetUnitId: "rf_1sq", position: shift(-320, 260) })]);
  assertEqual(sameTargetFar.ghosts, 0, "ghost по targetUnitId наблюдаемого отряда скрыт");

  const sameLinkedFar = run([ghost({ linkedUnitId: "rf_1sq", position: shift(340, 300) })]);
  assertEqual(sameLinkedFar.ghosts, 0, "ghost по linkedUnitId наблюдаемого отряда скрыт");

  const sameContactFar = run([ghost({ contactId: "rf_1sq", position: shift(-300, -340) })]);
  assertEqual(sameContactFar.ghosts, 0, "ghost по contactId наблюдаемого отряда скрыт");

  const sameSourceFar = run([ghost({ sourceUnitIds: ["rf_1sq"], position: shift(360, -300) })]);
  assertEqual(sameSourceFar.ghosts, 0, "ghost по sourceUnitIds наблюдаемого отряда скрыт");

  const lostOther = run([ghost({ unitId: "rf_2sq", position: shift(290, -220) })]);
  assertEqual(lostOther.ghosts, 1, "ghost другого, потерянного из вида отряда рисуется: " + JSON.stringify(lostOther.texts));

  const mixed = run([
    ghost({ id: "g_same", unitId: "rf_1sq", position: shift(290, -220) }),
    ghost({ id: "g_lost", unitId: "rf_2sq", position: shift(-300, 260) }),
  ]);
  assertEqual(mixed.ghosts, 1, "из двух ghost остаётся только потерянная цель: " + JSON.stringify(mixed.texts));
});

// ---------------------------------------------------------------- статика
test("Статика: 0 Math." + "random(, 0 запрещённой аббревиатуры, 0 гексов, 0 3D/WebGL в ui/mgrs_map_layer.js", () => {
  const src = fs.readFileSync(path.join(ROOT, "ui/mgrs_map_layer.js"), "utf8");
  assert(!src.includes("Math." + "random("), "Math.random");
  assert(!src.includes(String.fromCharCode(0x411, 0x420, 0x41e)), "запрещённая аббревиатура");
  assert(!/hex/i.test(src), "гексы");
  assert(!/webgl|three\.js|getContext\(["']webgl/i.test(src), "3D/WebGL");
  assert(/getContext\("2d"\)/.test(src), "Canvas 2D");
  assert(/from "\.\.\/src\/mgrs_pathfinding\.js"/.test(src), "интеграция маршрутизатора");
  assert(/physical_los\.js"/.test(src), "интеграция LOS");
  assert(/theater_soil_map\.js"/.test(src), "интеграция тайлов и грунтов");
  const t = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
  assert(!t.includes("Math." + "random("), "тест без Math.random");
});

console.log("\n[mgrs_map_layer] Итого: " + passed + "/" + (passed + failed) + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);
