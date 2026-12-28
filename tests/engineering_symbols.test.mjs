// tests/engineering_symbols.test.mjs — знаки инженерных сооружений (окопы, блиндаж, перекрытая щель,
// минные поля и проходы, проволока, надолбы, завалы, противотанковые рвы).
// Запуск: node tests/engineering_symbols.test.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import * as V from "../src/engineering_viz.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name); console.log("      " + String(e && e.stack ? e.stack : e).split("\n").slice(0, 8).join("\n      ")); }
}

function createMockCanvas() {
  const ops = [];
  const state = { fillStyle: null, strokeStyle: null, lineWidth: 1, dash: [] };
  const stack = [];
  const rec = (op, extra = {}) => ops.push({ op, strokeStyle: state.strokeStyle, fillStyle: state.fillStyle, lineWidth: state.lineWidth, dash: [...state.dash], ...extra });
  const ctx = {
    get fillStyle() { return state.fillStyle; }, set fillStyle(v) { state.fillStyle = v; },
    get strokeStyle() { return state.strokeStyle; }, set strokeStyle(v) { state.strokeStyle = v; },
    get lineWidth() { return state.lineWidth; }, set lineWidth(v) { state.lineWidth = v; },
    set lineJoin(v) {}, set lineCap(v) {}, set font(v) {}, set textAlign(v) {}, set textBaseline(v) {}, set globalAlpha(v) {},
    save() { stack.push({ ...state, dash: [...state.dash] }); },
    restore() { const s = stack.pop(); if (s) Object.assign(state, s); },
    beginPath() { rec("beginPath"); }, closePath() { rec("closePath"); },
    moveTo(x, y) { rec("moveTo", { x, y }); }, lineTo(x, y) { rec("lineTo", { x, y }); },
    arc(x, y, r, a0, a1) { rec("arc", { x, y, r, a0, a1 }); }, arcTo() {},
    fill() { rec("fill"); }, stroke() { rec("stroke"); },
    setLineDash(d) { state.dash = [...d]; },
    fillText(t, x, y) { rec("fillText", { text: String(t), x, y }); },
    strokeText() {},
    measureText(t) { return { width: String(t).length * 6 }; },
  };
  return { ctx, ops };
}

const identity = (p) => {
  if (Array.isArray(p)) return { x: p[0], y: -p[1] };
  if (p && typeof p.x === "number" && p.easting === undefined) return { x: p.x, y: -p.y };
  if (p && typeof p.easting === "number") return { x: p.easting, y: -p.northing };
  return { x: NaN, y: NaN };
};
const OPTS = { project: identity, pxPerMeter: 1 };
const line = (y = 0, len = 100) => [{ x: 0, y }, { x: len, y }];

function draw(input, opts = OPTS) {
  const { ctx, ops } = createMockCanvas();
  const spec = V.drawEngineeringOnCanvas(ctx, input, opts);
  return { spec, ops };
}
function svgRoles(svg) {
  return [...svg.matchAll(/data-role="([^"]+)"/g)].map((m) => m[1]);
}
function svgPoints(svg, role) {
  const re = new RegExp('data-role="' + role + '" points="([^"]+)"', "g");
  return [...svg.matchAll(re)].map((m) => m[1].split(" ").map((s) => s.split(",").map(Number)));
}
function finiteOps(ops) {
  for (const o of ops) for (const k of ["x", "y", "r"]) if (o[k] !== undefined) assert.ok(Number.isFinite(o[k]), "конечная координата " + k);
}

test("Экспорты модуля сохранены", () => {
  for (const n of ["ENGINEERING_VIZ_CONTRACT_VERSION", "ENGINEERING_CATEGORIES", "ENGINEERING_SYMBOL_CATALOG", "ENGINEERING_SIDE_COLORS",
    "escapeXml", "normalizeEngineeringSide", "normalizeProgress", "classifyEngineeringObject", "buildEngineeringOverlaySpec",
    "drawEngineeringOnCanvas", "renderEngineeringSvg", "FORTIFICATION_PROTECTION_PCT", "FORTIFICATION_COVER_LABELS_RU",
    "DEFAULT_COVER_DISTANCE_M", "fortificationPolylineM", "distanceToFortificationM", "findFortificationCoverForPoint",
    "coverBadgeText", "drawEngineeringCoverIndicators"]) {
    assert.ok(n in V, "экспорт " + n);
  }
  assert.equal(V.ENGINEERING_VIZ_CONTRACT_VERSION, "1.0.0");
  assert.equal(V.drawEngineeringOnCanvas.length, 2);
  assert.equal(V.buildEngineeringOverlaySpec.length, 1);
  assert.equal(V.findFortificationCoverForPoint.length, 2);
  assert.equal(V.renderEngineeringSvg.length, 1);
});

test("Расчёт укрытия findFortificationCoverForPoint не изменён", () => {
  const forts = [{ id: "f1", side: "zsu", stage: "standing_trench", line: line(0), facingDeg: 0, coverDistanceM: 10 }];
  const hit = V.findFortificationCoverForPoint({ x: 40, y: 8 }, forts);
  assert.equal(hit.distanceM, 8);
  assert.equal(hit.protectionPct, 58);
  assert.equal(hit.label, "Окоп");
  assert.equal(V.findFortificationCoverForPoint({ x: 40, y: 15 }, forts), null);
  assert.equal(V.findFortificationCoverForPoint({ x: 40, y: -10 }, forts).distanceM, 10);
  assert.deepEqual(V.FORTIFICATION_PROTECTION_PCT, { none: 0, hasty: 30, standing_trench: 58, overhead_cover: 70 });
});

test("Ячейка для стрельбы лёжа: отдельные скобы без соединительной линии, строящиеся — пунктиром", () => {
  const svg = V.renderEngineeringSvg("hasty", { side: "zsu" });
  assert.ok(svgRoles(svg).includes("foxhole"));
  const { spec, ops } = draw({ fortifications: [{ side: "zsu", stage: "hasty", line: line(), facingDeg: 0, progress: 100 }] });
  assert.equal(spec.items[0].type, "hasty");
  assert.equal(spec.items[0].inProgress, false);
  assert.ok(!ops.some((o) => o.op === "stroke" && o.dash.length === 2), "готовая позиция — сплошные скобы без пунктирной линии");
  // каждая скоба — отдельная ломаная: число beginPath равно числу скоб
  const paths = ops.filter((o) => o.op === "beginPath").length;
  assert.ok(paths >= 2, "несколько отдельных ячеек: " + paths);
  const building = draw({ fortifications: [{ side: "zsu", stage: "none", active: true, line: line(), facingDeg: 0, progress: 40 }] });
  assert.equal(building.spec.items[0].underConstruction, true);
  assert.ok(building.ops.some((o) => o.op === "stroke" && o.dash.length === 2), "строящиеся ячейки пунктиром");
  // скоба шире, чем выше
  const fp = svgPoints(svg, "foxhole")[0];
  const fw = Math.max(...fp.map((q) => q[0])) - Math.min(...fp.map((q) => q[0]));
  const fh = Math.max(...fp.map((q) => q[1])) - Math.min(...fp.map((q) => q[1]));
  assert.ok(fw > fh, "скоба шире, чем выше");
  // facingDeg=0: раскрытие скобы смотрит на юг (больший y), передняя стенка — на север
  const ys = ops.filter((o) => o.op === "lineTo" || o.op === "moveTo").map((o) => o.y);
  assert.ok(Math.max(...ys) > 0 && Math.min(...ys) < 0, "скобы по обе стороны линии");
  finiteOps(ops);
});

test("Окоп полного профиля и траншея: прямоугольная кремальера вдоль fort.line, facingDeg задаёт сторону зубцов", () => {
  for (const [input, type] of [
    [{ fortifications: [{ side: "zsu", stage: "standing_trench", line: line(), facingDeg: 0, progress: 100 }] }, "standing_trench"],
    [[{ type: "trench_line", side: "zsu", points: line(), facingDeg: 0 }], "trench_line"],
  ]) {
    const { spec, ops } = draw(input);
    assert.equal(spec.items[0].type, type);
    if (type === "standing_trench") assert.equal(spec.items[0].lengthPx, 100);
    const pts = ops.filter((o) => o.op === "moveTo" || o.op === "lineTo");
    // кремальера: есть горизонтальные участки на линии и выше неё, соединённые вертикалями
    const onLine = pts.filter((o) => Math.abs(o.y) < 0.01).length;
    const above = pts.filter((o) => o.y < -3).length;
    assert.ok(onLine >= 3 && above >= 3, type + ": прямоугольные зубцы к северу");
    // прямые углы: каждый отрезок либо горизонтальный, либо вертикальный
    let prev = null; let diag = 0; let segs = 0;
    for (const o of ops) {
      if (o.op === "moveTo") prev = o;
      else if (o.op === "lineTo" && prev) { segs++; if (Math.abs(o.x - prev.x) > 0.01 && Math.abs(o.y - prev.y) > 0.01) diag++; prev = o; }
    }
    assert.ok(segs > 5 && diag <= 4, type + ": без волнистой линии, диагоналей " + diag);
  }
  const south = draw({ fortifications: [{ side: "rf", stage: "standing_trench", line: line(), facingDeg: 180, progress: 100 }] });
  const ys = south.ops.filter((o) => o.op === "lineTo").map((o) => o.y);
  assert.ok(ys.some((y) => y > 3) && !ys.some((y) => y < -3), "при facingDeg=180 зубцы на юг");
  assert.ok(south.ops.some((o) => o.strokeStyle === "#D63636"), "цвет РФ");
});

test("Блиндаж и перекрытая щель стоят на линии окопа", () => {
  const slot = draw({ fortifications: [{ side: "zsu", stage: "overhead_cover", line: line(), facingDeg: 0, progress: 100 }] });
  assert.equal(slot.spec.items[0].shelter, "covered_slot");
  const dug = draw({ fortifications: [{ side: "zsu", type: "dugout", stage: "overhead_cover", line: line(), facingDeg: 0, progress: 100 }] });
  assert.equal(dug.spec.items[0].shelter, "dugout");
  for (const [name, r, role] of [["щель", slot, "covered-slot"], ["блиндаж", dug, "dugout"]]) {
    const svg = null;
    void svg;
    // центры залитых фигур перекрытия лежат на линии y=0 (в пределах половины высоты знака)
    const polys = [];
    let cur = null;
    for (const o of r.ops) {
      if (o.op === "beginPath") cur = [];
      if ((o.op === "moveTo" || o.op === "lineTo") && cur) cur.push(o);
      if (o.op === "fill" && cur && cur.length >= 4) polys.push(cur);
    }
    assert.ok(polys.length >= 1, name + ": есть фигуры перекрытия");
    for (const p of polys) {
      const cy = p.reduce((s, q) => s + q.y, 0) / p.length;
      const cx = p.reduce((s, q) => s + q.x, 0) / p.length;
      assert.ok(Math.abs(cy) <= 1.5, name + ": центр на линии, cy=" + cy);
      assert.ok(cx >= -1 && cx <= 101, name + ": в пределах линии");
    }
    void role;
  }
  const svgDug = V.renderEngineeringSvg("overhead_cover", { side: "zsu" });
  assert.ok(svgRoles(svgDug).includes("dugout"), "легенда: блиндаж — залитый квадрат");
  const svgSlot = V.renderEngineeringSvg({ type: "covered_slot" }, { side: "zsu" });
  assert.ok(svgRoles(svgSlot).includes("covered-slot") && svgRoles(svgSlot).includes("slot-roof"), "перекрытая щель с чертой перекрытия");
  const sq = svgPoints(svgDug, "dugout")[0];
  const w = Math.max(...sq.map((p) => p[0])) - Math.min(...sq.map((p) => p[0]));
  const h = Math.max(...sq.map((p) => p[1])) - Math.min(...sq.map((p) => p[1]));
  assert.ok(Math.abs(w - h) < 0.5, "блиндаж — квадрат");
});

test("Минные поля ПТ, ПП и смешанные: рамка и знаки мин; полоса start/end/widthM", () => {
  const strip = (mineType, len) => ({ mineType, side: "zsu", shape: "strip", start: { x: 0, y: 0 }, end: { x: len, y: 0 }, widthM: 20 });
  for (const [mt, type] of [["at", "at_minefield"], ["ap", "ap_minefield"], ["mixed", "mixed_minefield"]]) {
    for (const len of [100, 50]) {
      const spec = V.buildEngineeringOverlaySpec({ minefields: [strip(mt, len)] }, OPTS);
      assert.equal(spec.items.length, 1);
      const it = spec.items[0];
      assert.equal(it.type, type);
      assert.equal(it.shape, "strip");
      const xs = it.boundary.map((p) => p.x); const ys = it.boundary.map((p) => p.y);
      assert.equal(Math.max(...xs) - Math.min(...xs), len, "длина полосы " + len);
      assert.equal(Math.max(...ys) - Math.min(...ys), 20, "ширина полосы");
    }
    const svg = V.renderEngineeringSvg(type, { side: "zsu" });
    const roles = svgRoles(svg);
    if (mt === "at") assert.ok(roles.includes("mine-at") && !roles.includes("mine-ap"));
    if (mt === "ap") assert.ok(roles.includes("mine-ap") && !roles.includes("mine-at"));
    if (mt === "mixed") assert.ok(roles.includes("mine-at") && roles.includes("mine-ap"), "смешанное: ПТ и ПП");
    assert.ok(!/NaN/.test(svg));
  }
  // существующие формы: круг и полигон
  const old = V.buildEngineeringOverlaySpec([
    { mineType: "at", shape: "circle", center: { x: 0, y: 0 }, radiusM: 40 },
    { mineType: "mixed", polygon: [{ x: 0, y: 0 }, { x: 50, y: 0 }, { x: 20, y: 40 }] },
  ], OPTS);
  assert.deepEqual(old.items.map((i) => i.shape), ["circle", "polygon"]);
});

test("Проходы в минном поле: до 6 м — одна линия с вилками, более 6 м — две линии", () => {
  const mk = (widthM, cleared = true) => ({
    minefields: [{ id: "m1", mineType: "at", side: "zsu", shape: "strip", start: { x: 0, y: 0 }, end: { x: 100, y: 0 }, widthM: 20 }],
    breaches: [{ id: "b1", minefieldId: "m1", start: { x: 50, y: -20 }, end: { x: 50, y: 20 }, widthM, cleared, progress: cleared ? 100 : 40 }],
  });
  const narrow = V.renderEngineeringSvg("at_minefield", { side: "zsu", lane: true });
  assert.ok(svgRoles(narrow).includes("lane"));
  const a = draw(mk(4));
  assert.equal(a.spec.items[0].lanes[0].widthM, 4);
  assert.equal(a.spec.items[0].lanes[0].cleared, true);
  const b = draw(mk(8));
  assert.equal(b.spec.items[0].lanes[0].widthM, 8);
  const verticals = (ops) => {
    const xs = new Set(); let prev = null;
    for (const o of ops) {
      if (o.op === "moveTo") prev = o;
      if (o.op === "lineTo" && prev && Math.abs(o.x - prev.x) < 0.01 && Math.abs(o.y - prev.y) > 15 && Math.abs(o.x - 50) < 12) xs.add(Math.round(o.x * 10) / 10);
      if (o.op === "lineTo") prev = o;
    }
    return xs.size;
  };
  assert.equal(verticals(a.ops), 1, "узкий проход — одна линия");
  assert.equal(verticals(b.ops), 2, "широкий проход — две линии");
  const partial = draw(mk(8, false));
  assert.equal(partial.spec.items[0].lanes[0].cleared, false);
  assert.ok(partial.ops.some((o) => o.dash.length === 2), "недоделанный проход — пунктир");
});

test("Проволока из obstacles: obstacleType wire и line; крестики вдоль линии", () => {
  const input = { obstacles: [{ id: "w1", side: "rf", obstacleType: "wire", line: [{ easting: 0, northing: 0 }, { easting: 100, northing: 0 }], facingDeg: 0, lengthM: 100, progress: 100, active: true, ready: true }] };
  const { spec, ops } = draw(input);
  assert.equal(spec.items.length, 1);
  assert.equal(spec.items[0].type, "wire");
  assert.equal(spec.items[0].side, "rf");
  assert.equal(spec.items[0].inProgress, false);
  assert.ok(ops.filter((o) => o.op === "stroke").length >= 5, "линия и крестики");
  const roles = svgRoles(V.renderEngineeringSvg("wire", { side: "zsu" }));
  assert.ok(roles.includes("wire-x"));
  // старые формы
  assert.equal(V.buildEngineeringOverlaySpec([{ type: "wire", start: { x: 0, y: 0 }, end: { x: 40, y: 0 } }], OPTS).items[0].type, "wire");
});

test("Надолбы, завалы и противотанковые рвы рисуются рядами своих знаков", () => {
  assert.ok(svgRoles(V.renderEngineeringSvg("dragons_teeth", { side: "zsu" })).includes("teeth"));
  assert.ok(svgRoles(V.renderEngineeringSvg("abatis", { side: "zsu" })).includes("abatis"));
  assert.ok(svgRoles(V.renderEngineeringSvg("at_ditch", { side: "zsu" })).includes("ditch"));
  const done = V.renderEngineeringSvg("at_ditch", { side: "zsu" });
  const building = V.renderEngineeringSvg("at_ditch", { side: "zsu", progress: 45 });
  const filled = (svg, role) => (svg.match(new RegExp('data-role="' + role + '"[^>]*fill="#', "g")) || []).length;
  assert.ok(filled(done, "ditch") > 0, "оборудованный ров — залитые треугольники");
  assert.equal(filled(building, "ditch"), 0, "ров в процессе — контурные треугольники");
  for (const type of ["dragons_teeth", "abatis", "at_ditch"]) {
    const { spec, ops } = draw([{ type, side: "zsu", points: line(), facingDeg: 0 }]);
    assert.equal(spec.items[0].type, type);
    assert.ok(ops.some((o) => o.op === "stroke"));
    finiteOps(ops);
  }
});

test("Строящиеся объекты: ready: false, progress < 100, мины armed: false", () => {
  const cases = [
    [{ fortifications: [{ side: "zsu", stage: "standing_trench", line: line(), facingDeg: 0, progress: 100, ready: false }] }, false],
    [{ fortifications: [{ side: "zsu", stage: "standing_trench", line: line(), facingDeg: 0, progress: 70 }] }, false],
    [{ fortifications: [{ side: "zsu", stage: "none", active: true, line: line(), facingDeg: 0, progress: 10 }] }, true],
    [{ fortifications: [{ side: "zsu", stage: "standing_trench", line: line(), facingDeg: 0, progress: 100 }] }, false],
    [{ obstacles: [{ obstacleType: "wire", side: "zsu", line: line(), ready: false, progress: 30 }] }, true],
    [{ obstacles: [{ obstacleType: "wire", side: "zsu", line: line(), ready: true, progress: 100 }] }, true === false],
    [{ minefields: [{ mineType: "ap", side: "zsu", shape: "strip", start: { x: 0, y: 0 }, end: { x: 100, y: 0 }, widthM: 20, armed: false, ready: false }] }, true],
    [{ minefields: [{ mineType: "ap", side: "zsu", shape: "strip", start: { x: 0, y: 0 }, end: { x: 100, y: 0 }, widthM: 20, armed: true }] }, false],
  ];
  for (const [input, expected] of cases) {
    const spec = V.buildEngineeringOverlaySpec(input, OPTS);
    assert.equal(spec.items[0].underConstruction, expected, JSON.stringify(input));
  }
  const trench = draw({ fortifications: [{ side: "zsu", stage: "none", active: true, line: line(), facingDeg: 0, progress: 10 }] });
  assert.ok(trench.ops.some((o) => o.dash.length === 2), "позиция stage none — пунктир");
  const mine = V.renderEngineeringSvg("at_minefield", { side: "zsu", progress: 35 });
  assert.ok(mine.includes("stroke-dasharray"), "строящееся минное поле — пунктирная рамка");
  assert.ok(mine.includes('fill="none"'), "мины контуром");
});

test("Компактные подписи: у конца линии с тыльной стороны, у минного поля сбоку от рамки", () => {
  const { ops } = draw({ fortifications: [{ side: "zsu", stage: "standing_trench", line: line(), facingDeg: 0, progress: 60, label: "1 отд" }] });
  const t = ops.find((o) => o.op === "fillText");
  assert.ok(t, "подпись есть");
  assert.ok(t.x >= 95, "подпись у конца линии, x=" + t.x);
  assert.ok(t.y > 0, "подпись с тыльной стороны (юг при facingDeg=0)");
  const m = draw({ minefields: [{ mineType: "at", side: "zsu", shape: "strip", start: { x: 0, y: 0 }, end: { x: 100, y: 0 }, widthM: 20 }] });
  const mt = m.ops.find((o) => o.op === "fillText");
  assert.ok(mt && mt.x >= 100, "подпись минного поля справа от рамки");
  assert.ok(/МИНЫ/.test(mt.text) && /ПТ/.test(mt.text));
  const long = draw({ fortifications: [{ side: "zsu", stage: "hasty", line: line(), facingDeg: 0, progress: 100, label: "очень длинная подпись отделения" }] });
  const lt = long.ops.find((o) => o.op === "fillText");
  assert.ok(lt.text.length <= 10, "длинная подпись сокращена: " + lt.text);
  const none = draw({ minefields: [{ mineType: "at", side: "zsu", shape: "circle", center: { x: 0, y: 0 }, radiusM: 30 }] }, { ...OPTS, showLabels: false });
  assert.equal(none.ops.filter((o) => o.op === "fillText").length, 0);
});

test("Масштаб: на дальнем масштабе знаки упрощаются, полоса мин сохраняет читаемую толщину, штрих ограничен", () => {
  const fort = { fortifications: [{ side: "zsu", stage: "standing_trench", line: line(), facingDeg: 0, progress: 100 }] };
  const near = V.buildEngineeringOverlaySpec(fort, { project: identity, pxPerMeter: 1.5 });
  const far = V.buildEngineeringOverlaySpec(fort, { project: identity, pxPerMeter: 0.1 });
  assert.equal(near.items[0].detail, "near");
  assert.equal(far.items[0].detail, "far");
  const farDraw = draw(fort, { project: identity, pxPerMeter: 0.1 });
  assert.equal(farDraw.ops.filter((o) => o.op === "fillText").length, 0, "на дальнем масштабе без подписей");
  const strip = draw({ minefields: [{ mineType: "at", side: "zsu", shape: "strip", start: { x: 0, y: 0 }, end: { x: 100, y: 0 }, widthM: 20 }] }, { project: identity, pxPerMeter: 0.1 });
  const ys = strip.ops.filter((o) => o.op === "moveTo" || o.op === "lineTo").map((o) => o.y);
  assert.ok(Math.max(...ys) - Math.min(...ys) >= 11, "рамка полосы не тоньше 12 px");
  const all = draw([
    { type: "trench_line", side: "zsu", points: line(), facingDeg: 0 },
    { obstacleType: "wire", line: line(30) },
    { type: "at_ditch", points: line(60) },
  ], { project: identity, pxPerMeter: 4 });
  for (const o of all.ops) if (o.op === "stroke") assert.ok(o.lineWidth >= 1 && o.lineWidth <= 3.2, "толщина штриха " + o.lineWidth);
  finiteOps(all.ops);
});

test("Цвета сторон: ЗСУ синий, РФ красный, без стороны зелёный", () => {
  assert.ok(V.renderEngineeringSvg("wire", { side: "zsu" }).includes("#1D6FD8"));
  assert.ok(V.renderEngineeringSvg("wire", { side: "rf" }).includes("#D63636"));
  assert.ok(V.renderEngineeringSvg("wire", {}).includes("#1E8E3E"));
});

function subpaths(ops) {
  const res = []; let cur = null; let dash = [];
  for (const o of ops) {
    if (o.op === "beginPath") { cur = []; dash = o.dash; }
    if ((o.op === "moveTo" || o.op === "lineTo") && cur) cur.push(o);
    if ((o.op === "stroke" || o.op === "fill") && cur) { res.push({ pts: cur, dash: o.dash, op: o.op, fillStyle: o.fillStyle }); cur = null; }
  }
  return res;
}

test("Окоп полного профиля — отдельные короткие кремальерные участки, траншея — сплошная кремальера; без штрихов бруствера", () => {
  const st = draw({ fortifications: [{ side: "zsu", stage: "standing_trench", line: line(), facingDeg: 0, progress: 100 }] });
  const tl = draw([{ type: "trench_line", side: "zsu", points: line(), facingDeg: 0 }]);
  const stPaths = subpaths(st.ops).filter((p) => p.pts.length >= 4);
  const tlPaths = subpaths(tl.ops).filter((p) => p.pts.length >= 4);
  assert.ok(stPaths.length >= 2, "окоп полного профиля из отдельных участков: " + stPaths.length);
  assert.equal(tlPaths.length, 1, "траншея — одна непрерывная кремальера");
  // нет отдельных штрихов бруствера (двухточечных отрезков)
  assert.equal(subpaths(st.ops).filter((p) => p.pts.length === 2).length, 0, "штрихов бруствера нет");
});

test("Блиндаж — один на позицию в середине линии; перекрытых щелей не больше двух; черта перекрытия на корпусе", () => {
  const fills = (ops) => subpaths(ops).filter((p) => p.op === "fill" && p.pts.length >= 4);
  const dug = draw({ fortifications: [{ side: "zsu", type: "dugout", stage: "overhead_cover", line: line(), facingDeg: 0, progress: 100 }] });
  const df = fills(dug.ops);
  assert.equal(df.length, 1, "один блиндаж");
  const cx = df[0].pts.reduce((a, q) => a + q.x, 0) / df[0].pts.length;
  assert.ok(Math.abs(cx - 50) < 2, "блиндаж в середине линии: " + cx);
  const slot = draw({ fortifications: [{ side: "zsu", stage: "overhead_cover", line: line(), facingDeg: 0, progress: 100 }] });
  const sf = fills(slot.ops);
  assert.ok(sf.length >= 1 && sf.length <= 2, "щелей 1–2: " + sf.length);
  const svg = V.renderEngineeringSvg({ type: "covered_slot" }, { side: "zsu" });
  const body = svgPoints(svg, "covered-slot")[0];
  const roof = svgPoints(svg, "slot-roof")[0];
  const top = Math.min(...body.map((q) => q[1]));
  assert.ok(roof.every((q) => Math.abs(q[1] - top) < 0.01), "черта перекрытия лежит на передней стороне корпуса");
  assert.ok(Math.min(...roof.map((q) => q[0])) < Math.min(...body.map((q) => q[0])), "черта выступает за корпус");
});

test("Надолбы — отдельные треугольники с промежутками; ПТ ров — сплошной ряд, острия от противника", () => {
  const teeth = draw([{ type: "dragons_teeth", side: "zsu", points: line(), facingDeg: 0 }]);
  const tris = subpaths(teeth.ops).filter((p) => p.pts.length >= 3);
  assert.ok(tris.length >= 2);
  const ranges = tris.map((p) => [Math.min(...p.pts.map((q) => q.x)), Math.max(...p.pts.map((q) => q.x))]).sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < ranges.length; i++) {
    const gap = ranges[i][0] - ranges[i - 1][1];
    const w = ranges[i - 1][1] - ranges[i - 1][0];
    assert.ok(gap > w * 0.6, "промежуток между надолбами: " + gap + " при ширине " + w);
  }
  assert.ok(tris.every((p) => Math.min(...p.pts.map((q) => q.y)) < -3), "надолбы вершиной к противнику (север)");
  const ditch = draw([{ type: "at_ditch", side: "zsu", points: line(), facingDeg: 0 }]);
  const dt = subpaths(ditch.ops).filter((p) => p.pts.length >= 3);
  const dr = dt.map((p) => [Math.min(...p.pts.map((q) => q.x)), Math.max(...p.pts.map((q) => q.x))]).sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < dr.length; i++) assert.ok(dr[i][0] - dr[i - 1][1] < 0.5, "треугольники рва стоят вплотную");
  assert.ok(dt.every((p) => Math.max(...p.pts.map((q) => q.y)) > 3 && Math.min(...p.pts.map((q) => q.y)) >= -0.01), "острия рва от противника (на юг)");
});

test("Завал — перекрещенные пары штрихов с полками, без замкнутых петель", () => {
  const svg = V.renderEngineeringSvg("abatis", { side: "zsu" });
  const parts = svgPoints(svg, "abatis");
  assert.ok(parts.length >= 4 && parts.length % 2 === 0, "пары");
  assert.ok(parts.some((p) => p.length >= 6), "ломаная с изломом и полками");
  assert.ok(parts.some((p) => p.length === 2), "перекрещивающее бревно");
  assert.ok(!svg.includes("<polygon"), "без замкнутых фигур");
});

test("Проход: знаки мин по обе стороны прохода, концы прохода выходят за рамку", () => {
  const input = {
    minefields: [{ id: "m1", mineType: "at", side: "zsu", shape: "strip", start: { x: 0, y: 0 }, end: { x: 100, y: 0 }, widthM: 20 }],
    breaches: [{ id: "b1", minefieldId: "m1", start: { x: 50, y: -10 }, end: { x: 50, y: 10 }, widthM: 4, cleared: true }],
  };
  const { ops } = draw(input);
  const circles = ops.filter((o) => o.op === "arc" && Math.abs(o.a1 - o.a0) > 6);
  const mines = circles.filter((o) => o.r > 2 && o.r < 8 && Math.abs(o.y) < 3);
  assert.ok(mines.some((o) => o.x < 45) && mines.some((o) => o.x > 55), "мины слева и справа от прохода: " + mines.map((o) => o.x).join(","));
  assert.ok(mines.every((o) => Math.abs(o.x - 50) > o.r + 2), "мины не перекрывают проход");
  const ys = [];
  let prev = null;
  for (const o of ops) {
    if (o.op === "moveTo") prev = o;
    if (o.op === "lineTo" && prev && Math.abs(o.x - 50) < 0.5 && Math.abs(prev.x - 50) < 0.5) ys.push(o.y, prev.y);
    if (o.op === "lineTo") prev = o;
  }
  assert.ok(Math.max(...ys) > 10.5 && Math.min(...ys) < -10.5, "концы прохода за рамкой: " + Math.min(...ys) + ".." + Math.max(...ys));
});

test("Проволока: крестики расставлены реже и сами не пунктирные при строительстве", () => {
  const svg = V.renderEngineeringSvg("wire", { side: "zsu", progress: 50 });
  const xs = svgPoints(svg, "wire-x");
  assert.ok(xs.length >= 2);
  assert.ok(!/data-role="wire-x"[^>]*stroke-dasharray/.test(svg), "крестики сплошные");
  assert.ok(/data-role="wire"[^>]*stroke-dasharray/.test(svg), "линия пунктирная");
  const centers = xs.map((p) => (p[0][0] + p[1][0]) / 2).sort((a, b) => a - b);
  const uniq = [...new Set(centers.map((v) => Math.round(v)))];
  if (uniq.length >= 2) assert.ok(uniq[1] - uniq[0] >= 18, "шаг крестиков " + (uniq[1] - uniq[0]));
});

test("progress === 1 у объектов со шкалой 0..100 — это 1%, объект строится; normalizeProgress не изменён", () => {
  const f = V.buildEngineeringOverlaySpec({ fortifications: [{ side: "zsu", stage: "none", active: true, line: line(), facingDeg: 0, progress: 1 }] }, OPTS);
  assert.equal(f.items[0].inProgress, true);
  assert.equal(f.items[0].progress, 0.01);
  const w = V.buildEngineeringOverlaySpec({ obstacles: [{ obstacleType: "wire", side: "zsu", line: line(), ready: false, progress: 1 }] }, OPTS);
  assert.equal(w.items[0].inProgress, true);
  assert.equal(V.normalizeProgress({ progress: 1 }), 1, "экспортируемая функция не изменена");
  const done = V.buildEngineeringOverlaySpec({ fortifications: [{ side: "zsu", stage: "standing_trench", line: line(), facingDeg: 0, progress: 100 }] }, OPTS);
  assert.equal(done.items[0].inProgress, false);
});

test("Кольцо прогресса минного поля стоит за краем рамки", () => {
  const { spec, ops } = draw({ minefields: [{ mineType: "at", side: "zsu", shape: "strip", start: { x: 0, y: 0 }, end: { x: 100, y: 0 }, widthM: 20, armed: false, progress: 35 }] });
  const maxX = Math.max(...spec.items[0].boundary.map((p) => p.x));
  const rings = ops.filter((o) => o.op === "arc" && Math.abs(o.r - 4) < 0.01);
  assert.ok(rings.length >= 1, "кольцо есть");
  assert.ok(rings.every((o) => o.x - o.r >= maxX - 0.01), "кольцо за краем рамки");
});

test("Фортификации отделения: достигнутая стадия сплошная, stage none — пунктир; кольцо прогресса пока active === true", () => {
  const dashed = (ops) => ops.some((o) => o.op === "stroke" && o.dash.length === 2);
  const ring = (ops) => ops.some((o) => o.op === "arc");
  for (const stage of ["hasty", "standing_trench", "overhead_cover"]) {
    const r = draw({ fortifications: [{ side: "zsu", stage, active: true, line: line(), facingDeg: 0, progress: 70 }] });
    assert.equal(r.spec.items[0].underConstruction, false, stage + " построен");
    assert.ok(!dashed(r.ops), stage + " без пунктира");
    assert.ok(ring(r.ops), stage + ": кольцо прогресса при active");
    assert.ok(r.ops.some((o) => o.op === "fillText" && /70%/.test(o.text)), stage + ": процент");
    const idle = draw({ fortifications: [{ side: "zsu", stage, active: false, line: line(), facingDeg: 0, progress: 70 }] });
    assert.ok(!ring(idle.ops) && !dashed(idle.ops), stage + ": без active нет кольца и пунктира");
    const svg = V.renderEngineeringSvg({ stage, active: true, progress: 70 }, { side: "zsu" });
    assert.ok(svg.includes('data-role="progress"'), stage + " SVG: кольцо при active");
    assert.ok(!svg.includes("stroke-dasharray"), stage + " SVG: сплошной");
  }
  const none = draw({ fortifications: [{ side: "zsu", stage: "none", active: true, line: line(), facingDeg: 0, progress: 10 }] });
  assert.equal(none.spec.items.length, 1, "активная stage none рисуется");
  assert.equal(none.spec.items[0].type, "hasty");
  assert.ok(dashed(none.ops), "stage none — пунктир");
  assert.ok(ring(none.ops), "stage none active — кольцо");
  const svgNone = V.renderEngineeringSvg({ stage: "none", active: true, progress: 10 }, { side: "zsu" });
  assert.ok(svgNone.includes("stroke-dasharray") && svgNone.includes('data-role="progress"'), "SVG stage none пунктир и кольцо");
  // укрытие не зависит от отрисовки
  // расчёт укрытия не менялся: активная stage none по-прежнему классифицируется как ячейка
  const forts = [{ id: "n", stage: "none", active: true, line: line(), progress: 10 }];
  assert.equal(V.findFortificationCoverForPoint({ x: 10, y: 5 }, forts).stage, "hasty");
});

test("Шкала 0..100 для объектов со stage или ready: любое значение делится на 100; проходы — шкала 0..1", () => {
  const f = V.buildEngineeringOverlaySpec({ fortifications: [{ side: "zsu", stage: "hasty", active: true, line: line(), facingDeg: 0, progress: 0.5 }] }, OPTS);
  assert.equal(f.items[0].progress, 0.005);
  const f2 = V.buildEngineeringOverlaySpec({ fortifications: [{ side: "zsu", stage: "standing_trench", active: true, line: line(), facingDeg: 0, progress: 45 }] }, OPTS);
  assert.equal(f2.items[0].progress, 0.45);
  const w = V.buildEngineeringOverlaySpec({ obstacles: [{ obstacleType: "wire", side: "zsu", line: line(), ready: false, progress: 0.5 }] }, OPTS);
  assert.equal(w.items[0].progress, 0.005);
  const m = V.buildEngineeringOverlaySpec({ minefields: [{ mineType: "at", side: "zsu", shape: "circle", center: { x: 0, y: 0 }, radiusM: 30, progress: 0.5 }] }, OPTS);
  assert.equal(m.items[0].progress, 0.5, "без stage/ready шкала прежняя");
  const b = V.buildEngineeringOverlaySpec({
    minefields: [{ id: "m1", mineType: "at", side: "zsu", shape: "circle", center: { x: 0, y: 0 }, radiusM: 30 }],
    breaches: [{ id: "b", minefieldId: "m1", start: { x: 0, y: -40 }, end: { x: 0, y: 40 }, widthM: 8, progress: 0.5 }],
  }, OPTS);
  assert.equal(b.items[0].lanes[0].progress, 0.5, "проход на шкале 0..1");
  assert.equal(V.normalizeProgress({ progress: 0.5 }), 0.5);
  const svgHalf = V.renderEngineeringSvg({ stage: "none", active: true, progress: 0.5 }, { side: "zsu" });
  assert.ok(svgHalf.includes('data-role="progress"') && svgHalf.includes('data-progress="0.01"'), "SVG та же шкала (0,005 округлено до 0.01 в атрибуте)");
});

test("Проход без геометрии идёт поперёк полосы минного поля", () => {
  const horiz = V.buildEngineeringOverlaySpec({ minefields: [{ mineType: "at", side: "zsu", shape: "strip", start: { x: 0, y: 0 }, end: { x: 100, y: 0 }, widthM: 20, breached: true }] }, OPTS);
  const lh = horiz.items[0].lanes[0];
  assert.ok(Math.abs(lh.start.x - lh.end.x) < 0.01 && Math.abs(lh.start.y - lh.end.y) > 10, "горизонтальная полоса — вертикальный проход");
  const vert = V.buildEngineeringOverlaySpec({ minefields: [{ mineType: "ap", side: "zsu", shape: "strip", start: { x: 0, y: 0 }, end: { x: 0, y: 100 }, widthM: 20, breached: true }] }, OPTS);
  const lv = vert.items[0].lanes[0];
  assert.ok(Math.abs(lv.start.y - lv.end.y) < 0.01 && Math.abs(lv.start.x - lv.end.x) > 10, "вертикальная полоса — горизонтальный проход");
  const diag = V.buildEngineeringOverlaySpec({ minefields: [{ mineType: "ap", side: "zsu", shape: "strip", start: { x: 0, y: 0 }, end: { x: 100, y: 100 }, widthM: 20, status: "lane" }] }, OPTS);
  const ld = diag.items[0].lanes[0];
  const dx = ld.end.x - ld.start.x; const dy = ld.end.y - ld.start.y;
  assert.ok(Math.abs(dx * 1 + dy * -1) < 0.1 && Math.hypot(dx, dy) > 10, "диагональная полоса — проход перпендикулярен оси");
});

test("sideTones: сторона с dark_blue рисуется тёмно-синей, сторона сохраняется; без опции цвета прежние", () => {
  const input = { obstacles: [{ obstacleType: "wire", side: "rf", line: line(), ready: true, progress: 100 }, { obstacleType: "wire", side: "zsu", line: line(30), ready: true, progress: 100 }] };
  const plain = draw(input);
  assert.ok(plain.ops.some((o) => o.strokeStyle === "#D63636") && plain.ops.some((o) => o.strokeStyle === "#1D6FD8"));
  const toned = draw(input, { ...OPTS, sideTones: { rf: "dark_blue" } });
  assert.ok(toned.ops.some((o) => o.strokeStyle === "#003A8C"), "РФ тёмно-синяя");
  assert.ok(!toned.ops.some((o) => o.strokeStyle === "#D63636"), "красного нет");
  assert.ok(toned.ops.some((o) => o.strokeStyle === "#1D6FD8"), "ЗСУ без изменений");
  assert.deepEqual(toned.spec.items.map((i) => i.side), ["rf", "zsu"], "сторона элемента сохранена");
  const unknown = draw(input, { ...OPTS, sideTones: { rf: "purple" } });
  assert.ok(unknown.ops.some((o) => o.strokeStyle === "#D63636"), "неизвестный оттенок — обычный цвет");
  const mf = draw({ minefields: [{ mineType: "at", side: "rf", shape: "circle", center: { x: 0, y: 0 }, radiusM: 30 }] }, { ...OPTS, sideTones: { rf: "dark_blue" } });
  assert.ok(mf.ops.some((o) => o.op === "fill" && o.fillStyle === "rgba(0, 58, 140, 0.14)"), "полупрозрачная заливка оттенка");
  const svg = V.renderEngineeringSvg("wire", { side: "rf", sideTones: { rf: "dark_blue" } });
  assert.ok(svg.includes("#003A8C") && !svg.includes("#D63636") && svg.includes('data-side="rf"'));
  assert.ok(V.renderEngineeringSvg("wire", { side: "rf" }).includes("#D63636"));
  assert.ok(V.renderEngineeringSvg("wire", { side: "rf", sideTones: { rf: "x" } }).includes("#D63636"));
  const spec = V.buildEngineeringOverlaySpec(input, { ...OPTS, sideTones: { zsu: "dark_blue" } });
  assert.equal(spec.items.find((i) => i.side === "zsu").color, "#003A8C");
});

test("sideTones: бейдж укрытия юнита и готовая спецификация тоже учитывают оттенок", () => {
  const forts = [{ id: "f1", side: "rf", stage: "standing_trench", line: line(), facingDeg: 0, coverDistanceM: 10 }];
  const units = [{ id: "rf_1", side: "rf", position: { x: 30, y: 5 } }];
  const badgeStrokes = (opts) => {
    const { ctx, ops } = createMockCanvas();
    const r = V.drawEngineeringCoverIndicators(ctx, { fortifications: forts }, { ...opts, units });
    assert.equal(r.units.length, 1);
    return ops.filter((o) => o.op === "stroke").map((o) => o.strokeStyle);
  };
  assert.ok(badgeStrokes(OPTS).includes("#D63636"), "без sideTones бейдж РФ красный");
  const toned = badgeStrokes({ ...OPTS, sideTones: { rf: "dark_blue" } });
  assert.ok(toned.includes("#003A8C") && !toned.includes("#D63636"), "с sideTones бейдж РФ тёмно-синий: " + toned.join(","));
  assert.ok(badgeStrokes({ ...OPTS, sideTones: { rf: "purple" } }).includes("#D63636"), "неизвестный оттенок — прежний цвет");
  const spec = V.buildEngineeringOverlaySpec({ fortifications: forts }, OPTS);
  const { ctx, ops } = createMockCanvas();
  V.drawEngineeringOnCanvas(ctx, spec, { ...OPTS, sideTones: { rf: "dark_blue" } });
  assert.ok(ops.some((o) => o.strokeStyle === "#003A8C") && !ops.some((o) => o.strokeStyle === "#D63636"), "готовая спецификация перекрашена при отрисовке");
  assert.equal(spec.items[0].color, "#D63636", "сама спецификация не изменена");
  assert.equal(spec.items[0].side, "rf");
});

test("Гигиена: без Math.random, без запрещённой аббревиатуры, без внешних источников", () => {
  const banned = "\u0411\u0420\u041e";
  for (const f of ["src/engineering_viz.js", "tests/engineering_symbols.test.mjs"]) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.ok(!src.includes("Math." + "random("), f);
    assert.ok(!src.includes(banned), f);
    assert.ok(!src.includes("combat-model" + "-plan"), f);
  }
});

console.log("\n[engineering_symbols] Итого: " + passed + "/" + (passed + failed) + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);
