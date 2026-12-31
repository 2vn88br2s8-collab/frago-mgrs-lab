// tests/engineering_viz.test.mjs — тесты тактических знаков инженерных сооружений.
// Запуск: node tests/engineering_viz.test.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import * as V from "../src/engineering_viz.js";
import * as E from "../src/engineering.js";
import * as Layer from "../ui/mgrs_map_layer.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name); console.log("      " + String(e && e.stack ? e.stack : e).split("\n").slice(0, 8).join("\n      ")); }
}

// ------------------------------------------------------------- mock canvas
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
    arc(x, y, r, a0, a1) { rec("arc", { x, y, r, a0, a1 }); },
    arcTo() {},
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
    width: w, height: h, clientWidth: w, clientHeight: h,
    style: {},
    getContext(kind) { return kind === "2d" ? ctx : null; },
    getBoundingClientRect() { return { left: 0, top: 0, width: w, height: h }; },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
    setPointerCapture() {}, releasePointerCapture() {},
    classList: { add() {}, remove() {}, contains() { return false; } },
  };
  ctx.canvas = canvas;
  return { canvas, ctx, ops };
}
const texts = (ops) => ops.filter((o) => o.op === "fillText").map((o) => o.text);
const identity = (p) => {
  if (Array.isArray(p)) return { x: p[0], y: -p[1] };
  if (typeof p === "string") return { x: NaN, y: NaN };
  if (p && typeof p.x === "number" && typeof p.y === "number" && p.easting === undefined) return { x: p.x, y: -p.y };
  if (p && typeof p.easting === "number") return { x: p.easting, y: -p.northing };
  if (p && p.position) return identity(p.position);
  return { x: NaN, y: NaN };
};

const ALL_TYPES = ["hasty", "standing_trench", "trench_line", "overhead_cover", "at_minefield", "ap_minefield", "mixed_minefield", "wire", "dragons_teeth", "abatis", "at_ditch"];

test("Контракт 1.0.0 и каталог всех 5 категорий / 11 типов", () => {
  assert.equal(V.ENGINEERING_VIZ_CONTRACT_VERSION, "1.0.0");
  for (const t of ALL_TYPES) assert.ok(V.ENGINEERING_SYMBOL_CATALOG[t], "каталог: " + t);
  const cats = new Set(ALL_TYPES.map((t) => V.ENGINEERING_SYMBOL_CATALOG[t].category));
  assert.deepEqual([...cats].sort(), ["ditches", "dugouts", "minefields", "obstacles", "trenches"]);
});

test("renderEngineeringSvg: детерминированный валидный SVG для каждого типа и стороны", () => {
  for (const t of ALL_TYPES) {
    for (const side of ["zsu", "rf", "neutral"]) {
      const a = V.renderEngineeringSvg(t, { side });
      const b = V.renderEngineeringSvg(t, { side });
      assert.equal(a, b, "детерминизм " + t);
      assert.ok(a.startsWith("<svg xmlns=\"http://www.w3.org/2000/svg\""), "svg " + t);
      assert.ok(a.endsWith("</svg>"));
      assert.ok(a.includes('data-eng-type="' + t + '"'), "тип " + t);
      assert.ok(a.includes('data-side="' + side + '"'), "сторона " + side);
      assert.ok(!/NaN|undefined/.test(a), "без NaN " + t);
    }
  }
  assert.ok(V.renderEngineeringSvg("standing_trench", { side: "zsu" }).includes("#1D6FD8"));
  assert.ok(V.renderEngineeringSvg("standing_trench", { side: "rf" }).includes("#D63636"));
  assert.ok(V.renderEngineeringSvg("wire", {}).includes("#1E8E3E"), "нейтральные заграждения — зелёный");
});

test("renderEngineeringSvg: проход в минном поле, прогресс, экранирование подписи", () => {
  for (const t of ["at_minefield", "ap_minefield", "mixed_minefield"]) {
    const plain = V.renderEngineeringSvg(t, { side: "zsu" });
    const breached = V.renderEngineeringSvg(t, { side: "zsu", breached: true });
    const lane = V.renderEngineeringSvg(t, { side: "zsu", lane: true });
    assert.ok(!plain.includes('data-role="lane"'), "без прохода");
    assert.ok(breached.includes('data-breached="true"') && breached.includes('data-role="lane"'), "breached " + t);
    assert.ok(lane.includes('data-role="lane"'), "lane " + t);
    const susp = V.renderEngineeringSvg(t, { side: "rf", suspected: true });
    assert.ok(susp.includes('data-suspected="true"') && susp.includes("stroke-dasharray"), "предполагаемое — пунктир");
  }
  const prog = V.renderEngineeringSvg("standing_trench", { side: "zsu", progress: 40 });
  assert.ok(prog.includes('data-role="progress"') && prog.includes('data-progress="0.4"'), "прогресс 40%");
  assert.ok(!V.renderEngineeringSvg("standing_trench", { side: "zsu", progress: 100 }).includes('data-role="progress"'));
  const evil = V.renderEngineeringSvg("wire", { label: "<script>&\"'>" });
  assert.ok(!evil.includes("<script>"), "нет сырого script");
  assert.ok(evil.includes("&lt;script&gt;&amp;&quot;&#39;&gt;"), "экранировано: " + evil.slice(-200));
});

test("Классификация объектов src/engineering.js", () => {
  assert.equal(V.classifyEngineeringObject({ stage: "hasty" }), "hasty");
  assert.equal(V.classifyEngineeringObject({ stage: "standing_trench" }), "standing_trench");
  assert.equal(V.classifyEngineeringObject({ stage: "overhead_cover" }), "overhead_cover");
  assert.equal(V.classifyEngineeringObject({ stage: "none", active: true, progress: 5 }), "hasty");
  assert.equal(V.classifyEngineeringObject({ mineType: "at", shape: "circle" }), "at_minefield");
  assert.equal(V.classifyEngineeringObject({ mineType: "ap" }), "ap_minefield");
  assert.equal(V.classifyEngineeringObject({ mineType: "mixed" }), "mixed_minefield");
  assert.equal(V.classifyEngineeringObject({ type: "dragons_teeth" }), "dragons_teeth");
  assert.equal(V.classifyEngineeringObject({ type: "at_ditch" }), "at_ditch");
});

test("Линия фортификации fort.line (фронт 100 м, facingDeg, coverDistanceM 10) для трёх стадий", () => {
  const line = [{ x: 1000, y: 2000 }, { x: 1050, y: 2000 }, { x: 1100, y: 2000 }];
  const opts = { project: identity, pxPerMeter: 1 };
  const res = {};
  for (const stage of ["hasty", "standing_trench", "overhead_cover"]) {
    const fort = { id: "f_" + stage, side: "zsu", stage, line, facingDeg: 0, coverDistanceM: 10, progress: 100 };
    const spec = V.buildEngineeringOverlaySpec({ fortifications: [fort] }, opts);
    assert.equal(spec.items.length, 1, stage);
    const it = spec.items[0];
    assert.equal(it.type, stage);
    assert.equal(it.geometry, "line", "фортификация рисуется линией");
    assert.equal(it.synthesizedLine, false);
    assert.equal(it.lengthPx, 100, "фронт 100 м");
    assert.equal(it.coverDistanceM, 10);
    assert.equal(it.bearingDeg, 0);
    const { ctx, ops } = createMockCanvas();
    V.drawEngineeringOnCanvas(ctx, spec, opts);
    assert.ok(ops.some((o) => o.op === "stroke"), "есть штрихи " + stage);
    res[stage] = ops;
  }
  // hasty: достигнутая стадия рисуется сплошной (пунктир только у stage "none")
  assert.ok(res.hasty.some((o) => o.op === "stroke"), "hasty нарисован");
  assert.ok(res.hasty.every((o) => o.op !== "setLineDash" || o.args.length === 0), "hasty сплошной");
  const noneSpec = V.buildEngineeringOverlaySpec([{ side: "zsu", stage: "none", active: true, progress: 5, line, facingDeg: 0 }], opts);
  const noneCanvas = createMockCanvas();
  V.drawEngineeringOnCanvas(noneCanvas.ctx, noneSpec, opts);
  assert.ok(noneCanvas.ops.some((o) => o.op === "setLineDash" && o.args.length === 2), "stage none пунктир");
  // facingDeg=0 (север, экран вверх): зубцы standing_trench — вершины ломаной вне линии окопа,
  // все по одну сторону, со стороны противника (меньший y); ни одной вершины с тыльной стороны
  const lineY = -2000;
  const offLine = (ops) => ops.filter((o) => (o.op === "moveTo" || o.op === "lineTo") && Math.abs(o.y - lineY) > 1).map((o) => o.y);
  const north = offLine(res.standing_trench);
  assert.ok(north.length >= 4, "зубцы standing_trench найдены: " + north.length);
  assert.ok(north.every((y) => y < lineY), "зубцы в сторону противника (север): " + north.join(","));
  // facingDeg=180 — зубцы на юг
  const south = V.buildEngineeringOverlaySpec([{ side: "rf", stage: "standing_trench", line, facingDeg: 180 }], opts);
  const { ctx, ops } = createMockCanvas();
  V.drawEngineeringOnCanvas(ctx, south, opts);
  const southYs = offLine(ops);
  assert.ok(southYs.length >= 4, "зубцы при facingDeg=180 найдены: " + southYs.length);
  assert.ok(southYs.every((y) => y > lineY), "зубцы на юг при facingDeg=180: " + southYs.join(","));
  // overhead_cover: траншея + знаки перекрытых щелей (залитые полигоны) — больше заливок, чем у standing
  const fills = (o) => o.filter((x) => x.op === "fill").length;
  assert.ok(fills(res.overhead_cover) > fills(res.standing_trench), "блиндажи вдоль линии перекрытой щели");
  // polyline / points как альтернативные ключи
  for (const key of ["polyline", "points"]) {
    const spec = V.buildEngineeringOverlaySpec([{ side: "zsu", stage: "standing_trench", [key]: line, facingDeg: 0 }], opts);
    assert.equal(spec.items[0].lengthPx, 100, key);
  }
});

test("Legacy-фортификация без линии: короткий отрезок поперёк facingDeg через (x, y)", () => {
  const opts = { project: identity, pxPerMeter: 1 };
  const spec = V.buildEngineeringOverlaySpec([{ id: "lg", side: "zsu", stage: "standing_trench", x: 500, y: 600, facingDeg: 90, lengthM: 90 }], opts);
  assert.equal(spec.items.length, 1);
  const it = spec.items[0];
  assert.equal(it.geometry, "line");
  assert.equal(it.synthesizedLine, true);
  assert.equal(it.lengthPx, 90);
  assert.deepEqual(it.points.map((p) => p.x), [500, 500], "при facingDeg=90 линия вдоль север-юг");
  assert.equal(Math.abs(it.points[0].y - it.points[1].y), 90);
  assert.equal((it.points[0].y + it.points[1].y) / 2, -600, "центр в (x, y)");
  // без lengthM — короткий отрезок по умолчанию; реальная фортификация src/engineering.js (position)
  const st = E.createEngineeringState({ turn: 1 });
  E.startDigging(st, { unitId: "u1", side: "zsu", position: { x: 300, y: 400 }, initialProgress: 70 });
  const view = E.getEngineeringView(st, "zsu", true);
  const s2 = V.buildEngineeringOverlaySpec(view, opts);
  assert.equal(s2.items.length, 1);
  assert.equal(s2.items[0].type, "standing_trench");
  assert.equal(s2.items[0].synthesizedLine, false, "src/engineering.js теперь сам генерирует полилинию fort.line");
  assert.ok(s2.items[0].lengthPx > 0);
  const { ctx, ops } = createMockCanvas();
  V.drawEngineeringOnCanvas(ctx, s2, opts);
  assert.ok(ops.some((o) => o.op === "stroke"));
});

test("Прямой массив: все типы линейных заграждений и минные поля (круг, полоса, полигон)", () => {
  const opts = { project: identity, pxPerMeter: 1 };
  const arr = [
    { type: "trench_line", side: "zsu", points: [{ x: 0, y: 0 }, { x: 80, y: 0 }] },
    { type: "wire", side: "rf", start: { x: 0, y: 20 }, end: { x: 80, y: 20 } },
    { type: "dragons_teeth", side: "neutral", vertices: [{ x: 0, y: 40 }, { x: 80, y: 40 }] },
    { type: "abatis", position: { x: 40, y: 60 }, lengthM: 50, bearingDeg: 90 },
    { type: "at_ditch", side: "zsu", points: [{ x: 0, y: 80 }, { x: 80, y: 80 }], progress: 50 },
    { mineType: "at", side: "zsu", shape: "circle", center: { x: 200, y: 0 }, radiusM: 40 },
    { mineType: "ap", side: "rf", shape: "strip", start: { x: 200, y: 100 }, end: { x: 300, y: 100 }, widthM: 30 },
    { mineType: "mixed", side: "zsu", shape: "polygon", polygon: [{ x: 200, y: 200 }, { x: 260, y: 200 }, { x: 230, y: 250 }] },
    { type: "wire", mgrs: "36UUB0185509087", lengthM: 40 },
    { type: "wire", lon: 30.2, lat: 50.6, lengthM: 40 },
  ];
  const spec = V.buildEngineeringOverlaySpec(arr, opts);
  const types = spec.items.map((i) => i.type);
  for (const t of ["trench_line", "wire", "dragons_teeth", "abatis", "at_ditch", "at_minefield", "ap_minefield", "mixed_minefield"]) assert.ok(types.includes(t), "тип " + t + " в " + types.join(","));
  assert.equal(spec.items.find((i) => i.type === "at_ditch").inProgress, true);
  assert.deepEqual(spec.items.filter((i) => i.category === "minefields").map((i) => i.shape), ["circle", "strip", "polygon"]);
  const { ctx, ops } = createMockCanvas();
  V.drawEngineeringOnCanvas(ctx, arr, opts);
  assert.ok(ops.some((o) => o.op === "stroke"));
  assert.ok(texts(ops).some((s) => /МИНЫ/.test(s)), "подписи минных полей");
});

test("Минное поле с проходом: геометрия прохода из breaches", () => {
  const st = E.createEngineeringState({ turn: 1 });
  const mf = E.placeMinefield(st, { side: "zsu", type: "mixed", position: { x: 100, y: 100 }, radiusM: 50 });
  E.startBreaching(st, { minefieldId: mf.id, start: { x: 100, y: 40 }, end: { x: 100, y: 160 }, widthM: 8, method: "vehicle" });
  for (let i = 0; i < 5; i++) E.advanceBreaching(st, {});
  const view = E.getEngineeringView(st, "zsu", true);
  const spec = V.buildEngineeringOverlaySpec(view, { project: identity, pxPerMeter: 1 });
  const item = spec.items.find((i) => i.category === "minefields");
  assert.ok(item.lanes.length >= 1, "проход найден");
  assert.equal(item.lanes[0].cleared, true, "проход проделан");
  assert.equal(item.breached, true);
});

test("FOW: getEngineeringView скрывает необнаруженные минные поля РФ — они не рисуются", () => {
  const st = E.createEngineeringState({ turn: 1 });
  E.placeMinefield(st, { side: "rf", type: "at", position: { x: 100, y: 100 }, radiusM: 50 });
  E.placeMinefield(st, { side: "zsu", type: "ap", position: { x: 300, y: 300 }, radiusM: 40 });
  const opts = { project: identity, pxPerMeter: 1 };
  const fog = V.buildEngineeringOverlaySpec(E.getEngineeringView(st, "zsu", true), opts);
  assert.equal(fog.items.filter((i) => i.side === "rf").length, 0, "скрытое поле РФ не попало");
  assert.equal(fog.items.filter((i) => i.side === "zsu").length, 1);
  const open = V.buildEngineeringOverlaySpec(E.getEngineeringView(st, "zsu", false), opts);
  assert.equal(open.items.filter((i) => i.side === "rf").length, 1, "без тумана видно");
  E.detectMinefield(st, st.minefields[0].id, "zsu");
  const det = V.buildEngineeringOverlaySpec(E.getEngineeringView(st, "zsu", true), opts);
  assert.equal(det.items.filter((i) => i.side === "rf").length, 1, "обнаруженное поле видно");
});

test("findFortificationCoverForPoint: 8 м — укрытие, 15 м — null; ближайшая из нескольких", () => {
  const line = [{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 100, y: 0 }];
  const forts = [
    { id: "f1", side: "zsu", stage: "standing_trench", line, facingDeg: 0, coverDistanceM: 10 },
  ];
  const hit = V.findFortificationCoverForPoint({ x: 40, y: 8 }, forts);
  assert.ok(hit, "8 м — есть укрытие");
  assert.equal(hit.fortification, forts[0]);
  assert.equal(hit.stage, "standing_trench");
  assert.equal(hit.label, "Окоп");
  assert.equal(typeof hit.protectionPct, "number");
  assert.ok(hit.protectionPct > 0);
  assert.equal(hit.distanceM, 8);
  assert.equal(V.findFortificationCoverForPoint({ x: 40, y: 15 }, forts), null, "15 м — нет укрытия");
  assert.equal(V.findFortificationCoverForPoint({ x: 40, y: -10 }, forts).distanceM, 10, "ровно 10 м — граница включена");
  assert.equal(V.findFortificationCoverForPoint({ x: 40, y: 10.5 }, forts), null);
  // за торцом линии расстояние считается до конца отрезка
  assert.equal(V.findFortificationCoverForPoint({ x: 112, y: 0 }, forts), null);
  const multi = [
    { id: "a", stage: "hasty", line: [{ x: 0, y: 0 }, { x: 100, y: 0 }] },
    { id: "b", stage: "overhead_cover", line: [{ x: 0, y: 12 }, { x: 100, y: 12 }] },
  ];
  const near = V.findFortificationCoverForPoint({ x: 20, y: 9 }, multi);
  assert.equal(near.fortification.id, "b", "выбирается ближайшая");
  assert.equal(near.label, "Блиндаж");
  // legacy без линии
  const legacy = [{ id: "l", stage: "hasty", x: 0, y: 0, facingDeg: 0, lengthM: 60 }];
  assert.equal(V.findFortificationCoverForPoint({ x: 10, y: 8 }, legacy).distanceM, 8);
  assert.equal(V.findFortificationCoverForPoint({ x: 10, y: 15 }, legacy), null);
  // проценты защиты согласованы со стадиями
  assert.ok(V.FORTIFICATION_PROTECTION_PCT.hasty < V.FORTIFICATION_PROTECTION_PCT.standing_trench);
  assert.ok(V.FORTIFICATION_PROTECTION_PCT.standing_trench < V.FORTIFICATION_PROTECTION_PCT.overhead_cover);
  // координаты lat/lon
  const geo = [{ id: "g", stage: "standing_trench", line: [{ lat: 50.6, lon: 30.2 }, { lat: 50.6, lon: 30.2014 }] }];
  const g = V.findFortificationCoverForPoint({ lat: 50.60005, lon: 30.2007 }, geo);
  assert.ok(g && g.distanceM < 10, "lat/lon расстояние в метрах: " + JSON.stringify(g && g.distanceM));
});

test("Превью маршрута: подсветка линии окопа и бейдж укрытия в пределах 10 м, иначе нет", () => {
  const forts = [{ id: "f1", side: "zsu", stage: "standing_trench", line: [{ x: 0, y: 0 }, { x: 100, y: 0 }], facingDeg: 0, coverDistanceM: 10 }];
  const opts = { project: identity, pxPerMeter: 1 };
  const a = createMockCanvas();
  const ra = V.drawEngineeringCoverIndicators(a.ctx, { fortifications: forts }, { ...opts, previewPoint: { x: 50, y: 8 } });
  assert.ok(ra.preview && ra.preview.distanceM === 8);
  assert.ok(texts(a.ops).includes("Окоп: укрытие +58%"), "бейдж превью: " + texts(a.ops).join("|"));
  assert.ok(a.ops.some((o) => o.op === "stroke" && /253, 224, 71|#fde047/.test(String(o.strokeStyle))), "яркая подсветка линии");
  const b = createMockCanvas();
  const rb = V.drawEngineeringCoverIndicators(b.ctx, { fortifications: forts }, { ...opts, previewPoint: { x: 50, y: 15 } });
  assert.equal(rb.preview, null);
  assert.equal(texts(b.ops).length, 0, "вне 10 м бейджа нет");
  assert.ok(!b.ops.some((o) => o.op === "stroke"), "вне 10 м подсветки нет");
  // через drawEngineeringOnCanvas с options.previewPoint
  const c = createMockCanvas();
  V.drawEngineeringOnCanvas(c.ctx, { fortifications: forts }, { ...opts, previewPoint: { x: 50, y: -8 } });
  assert.ok(texts(c.ops).includes("Окоп: укрытие +58%"));
});

test("Бейдж укрытия юнита: в пределах 10 м или при unit.fortificationCover; нет при > 10 м", () => {
  const forts = [{ id: "f1", side: "zsu", stage: "hasty", line: [{ x: 0, y: 0 }, { x: 100, y: 0 }], facingDeg: 0, coverDistanceM: 10 }];
  const opts = { project: identity, pxPerMeter: 1 };
  const near = createMockCanvas();
  const rn = V.drawEngineeringCoverIndicators(near.ctx, { fortifications: forts }, { ...opts, units: [{ id: "u1", side: "zsu", position: { x: 30, y: 6 } }] });
  assert.equal(rn.units.length, 1);
  assert.ok(texts(near.ops).includes("Ячейка: укрытие +30%"), texts(near.ops).join("|"));
  const far = createMockCanvas();
  const rf = V.drawEngineeringCoverIndicators(far.ctx, { fortifications: forts }, { ...opts, units: [{ id: "u2", side: "zsu", position: { x: 30, y: 15 } }] });
  assert.equal(rf.units.length, 0);
  assert.equal(texts(far.ops).length, 0, "далеко — без бейджа");
  const forced = createMockCanvas();
  const rr = V.drawEngineeringCoverIndicators(forced.ctx, { fortifications: forts }, { ...opts, units: [{ id: "u3", side: "zsu", position: { x: 30, y: 40 }, fortificationCover: { stage: "overhead_cover" } }] });
  assert.equal(rr.units.length, 1);
  assert.ok(texts(forced.ops).includes("Блиндаж: укрытие +70%"), texts(forced.ops).join("|"));
  const inactive = createMockCanvas();
  V.drawEngineeringCoverIndicators(inactive.ctx, { fortifications: forts }, { ...opts, units: [{ id: "u4", side: "zsu", position: { x: 30, y: 40 }, fortificationCover: { stage: "none" } }] });
  assert.equal(texts(inactive.ops).length, 0);
});

test("Интеграция ui/mgrs_map_layer.js: инженерные объекты, FOW, флаг слоя, превью и бейджи юнитов", () => {
  const st = E.createEngineeringState({ turn: 1 });
  E.startDigging(st, { unitId: "zsu_1", side: "zsu", position: { lat: 50.6025, lon: 30.1895 }, initialProgress: 70 });
  E.placeMinefield(st, { side: "rf", type: "at", position: { lat: 50.606, lon: 30.196 }, radiusM: 50 });
  E.placeMinefield(st, { side: "zsu", type: "mixed", position: { lat: 50.601, lon: 30.188 }, radiusM: 40 });
  const { canvas, ops } = createMockCanvas(800, 600);
  const layer = Layer.createMgrsMapLayer(canvas, { width: 800, height: 600, zoom: 16, centerLat: 50.6025, centerLon: 30.1895 });
  assert.equal(layer.getLayerFlags().engineering, true, "слой инженерии включён по умолчанию");
  const base = { fowEnabled: true, playerSide: "zsu", units: [], engineering: st };
  ops.length = 0;
  layer.render(base);
  const t1 = texts(ops);
  assert.ok(t1.some((s) => /МИНЫ/.test(s)), "своё минное поле нарисовано: " + t1.join("|"));
  assert.equal(t1.filter((s) => /МИНЫ/.test(s)).length, 1, "скрытое поле РФ не нарисовано");
  assert.ok(ops.some((o) => o.op === "stroke" && String(o.strokeStyle) === "#1D6FD8"), "цвет ЗСУ");
  ops.length = 0;
  layer.render({ ...base, engineeringView: E.getEngineeringView(st, "zsu", false) });
  assert.equal(texts(ops).filter((s) => /МИНЫ/.test(s)).length, 2, "готовая сводка без тумана — оба поля");
  assert.ok(ops.some((o) => o.op === "stroke" && String(o.strokeStyle) === "#D63636"), "цвет РФ");
  layer.setLayerFlags({ engineering: false });
  ops.length = 0;
  layer.render(base);
  assert.ok(!texts(ops).some((s) => /МИНЫ/.test(s)), "флаг engineering=false скрывает слой");
  layer.setLayerFlags({ engineering: true });

  // линия окопа в метрах вокруг позиции юнита
  const u = { id: "zsu_1", side: "zsu", position: { lat: 50.6025, lon: 30.1895 } };
  const lineFort = { id: "lf", side: "zsu", stage: "standing_trench", facingDeg: 0, coverDistanceM: 10,
    line: [{ lat: 50.60247, lon: 30.1888 }, { lat: 50.60247, lon: 30.1902 }] };
  const d = V.distanceToFortificationM(u.position, lineFort);
  assert.ok(d < 10, "юнит рядом с линией: " + d);
  ops.length = 0;
  layer.render({ ...base, engineering: null, engineeringView: { fortifications: [lineFort], minefields: [] }, units: [u] });
  assert.ok(texts(ops).includes("Окоп: укрытие +58%"), "бейдж юнита у линии: " + texts(ops).join("|"));
  ops.length = 0;
  layer.render({ ...base, engineering: null, engineeringView: { fortifications: [lineFort], minefields: [] }, units: [u], previewPoint: { lat: 50.6025, lon: 30.1896 } });
  assert.ok(texts(ops).filter((s) => s === "Окоп: укрытие +58%").length >= 2, "бейдж превью + бейдж юнита");
  assert.ok(ops.some((o) => o.op === "stroke" && /253, 224, 71|#fde047/.test(String(o.strokeStyle))), "подсветка превью на карте");
  ops.length = 0;
  layer.render({ ...base, engineering: null, engineeringView: { fortifications: [lineFort], minefields: [] }, units: [u], previewPoint: { lat: 50.6032, lon: 30.1896 } });
  assert.ok(!ops.some((o) => o.op === "stroke" && /253, 224, 71|#fde047/.test(String(o.strokeStyle))), "превью дальше 10 м — без подсветки");
  const farUnit = { id: "zsu_2", side: "zsu", position: { lat: 50.6032, lon: 30.1895 } };
  ops.length = 0;
  layer.render({ ...base, engineering: null, engineeringView: { fortifications: [lineFort], minefields: [] }, units: [farUnit] });
  assert.ok(!texts(ops).some((s) => /укрытие/.test(s)), "юнит дальше 10 м — без бейджа");
  layer.destroy();
});

test("Гигиена: 0 Math." + "random(, 0 запрещённой аббревиатуры, 0 внешних URL, без DOM в src/engineering_viz.js", () => {
  const banned = String.fromCharCode(0x411, 0x420, 0x41e);
  for (const f of ["src/engineering_viz.js", "ui/mgrs_map_layer.js", "tests/engineering_viz.test.mjs"]) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.ok(!src.includes("Math." + "random("), f + ": Math.random");
    assert.ok(!src.includes(banned), f + ": запрещённая аббревиатура");
    const urls = (src.match(/https?:\/\/[^\s"'\\)]+/g) || []).map((u) => u.replace(/\\+$/, ""));
    assert.ok(urls.every((u) => u === "http://www.w3.org/2000/svg"), f + ": внешние URL " + urls.join(","));
    assert.ok(!src.toLowerCase().includes("." + "ppt") && !src.toLowerCase().includes("drive." + "google"), f + ": внешние источники");
  }
  const viz = fs.readFileSync(path.join(ROOT, "src/engineering_viz.js"), "utf8");
  assert.ok(!/\b(document|window|navigator|HTMLElement)\b/.test(viz), "без DOM-глобалов");
});

console.log("\n[engineering_viz] Итого: " + passed + "/" + (passed + failed) + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);
