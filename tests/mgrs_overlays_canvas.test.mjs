// tests/mgrs_overlays_canvas.test.mjs — оверлеи CASEVAC, COA/FSCM и ISTAR на mock 2D Canvas (нативные MGRS/UTM).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import {
  CASEVAC_OVERLAY_CONTRACT_VERSION,
  drawCasevacOverlay,
  hitTestCasevacOverlay,
  medevacStatusLabelRu,
} from "../ui/mgrs_casevac_overlay.js";
import {
  COA_ISTAR_OVERLAY_CONTRACT_VERSION,
  drawCoaFscmOverlay,
  drawIstarOverlay,
  hitTestCoaIstar,
} from "../ui/mgrs_coa_istar_overlay.js";
import { createCasevacShuttleState, createStabilizationPoint, createMedevacVehicle, requestCasevac } from "../src/casevac_shuttle.js";
import { createCoaPlan, addCoaGraphic, addFscmZone } from "../src/coa_fscm.js";
import { createIstarZone } from "../src/fow_istar.js";
import { latLonToUtm, utmToLatLon } from "../src/mgrs.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed += 1; console.log("PASS " + name); }
  catch (err) { failures.push({ name, err }); console.log("FAIL " + name + ": " + (err && err.stack ? err.stack : err)); }
}

// ---------------------------------------------------------------- mock canvas
function createMockCtx() {
  const calls = [];
  const state = { fillStyle: null, strokeStyle: null, lineWidth: 1, dash: [], font: "", globalAlpha: 1 };
  const stack = [];
  const rec = (op, extra = {}) => calls.push({ op, fillStyle: state.fillStyle, strokeStyle: state.strokeStyle, lineWidth: state.lineWidth, dash: [...state.dash], globalAlpha: state.globalAlpha, ...extra });
  const ctx = {
    get fillStyle() { return state.fillStyle; }, set fillStyle(v) { state.fillStyle = v; },
    get strokeStyle() { return state.strokeStyle; }, set strokeStyle(v) { state.strokeStyle = v; },
    get lineWidth() { return state.lineWidth; }, set lineWidth(v) { state.lineWidth = v; },
    get globalAlpha() { return state.globalAlpha; }, set globalAlpha(v) { state.globalAlpha = v; },
    set lineJoin(v) {}, set lineCap(v) {},
    set font(v) { state.font = v; }, get font() { return state.font; },
    set textAlign(v) {}, set textBaseline(v) {},
    save() { stack.push({ ...state, dash: [...state.dash] }); rec("save"); },
    restore() { const s = stack.pop(); if (s) Object.assign(state, s); rec("restore"); },
    translate(x, y) { rec("translate", { x, y }); },
    rotate(a) { rec("rotate", { a }); },
    beginPath() { rec("beginPath"); },
    closePath() { rec("closePath"); },
    moveTo(x, y) { rec("moveTo", { x, y }); },
    lineTo(x, y) { rec("lineTo", { x, y }); },
    quadraticCurveTo(a, b, c, d) { rec("quadraticCurveTo", { args: [a, b, c, d] }); },
    arc(x, y, r, a0, a1) { rec("arc", { x, y, r, a0, a1 }); },
    rect(...a) { rec("rect", { args: a }); },
    fill() { rec("fill"); },
    stroke() { rec("stroke"); },
    clip() { rec("clip"); },
    fillRect(...a) { rec("fillRect", { args: a }); },
    strokeRect(...a) { rec("strokeRect", { args: a }); },
    setLineDash(d) { state.dash = [...d]; rec("setLineDash", { args: [...d] }); },
    fillText(t, x, y) { rec("fillText", { text: String(t), x, y }); },
    strokeText(t, x, y) { rec("strokeText", { text: String(t), x, y }); },
    measureText(t) { return { width: String(t).length * 6.2 }; },
  };
  return { ctx, calls };
}

const texts = (calls) => calls.filter((c) => c.op === "fillText").map((c) => c.text);
const hasText = (calls, t) => texts(calls).some((s) => s === t || s.includes(t));

// UTM-проекция: 1 px = 1 м, север вверх. Опорная точка — Гостомель.
const ORIGIN = latLonToUtm(50.626, 30.102);
const OX = 300; const OY = 500;
function utmView(extra = {}) {
  return {
    width: 800, height: 900, metersPerPixel: 1,
    worldToScreen(e, n) {
      if (e && typeof e === "object") { e = e.eastingM ?? e.easting ?? e.x; n = n ?? arguments[0].northingM; }
      return { x: OX + (e - ORIGIN.eastingM), y: OY - (n - ORIGIN.northingM) };
    },
    ...extra,
  };
}
// Реальный вид карты: worldToScreen(lat, lon) и есть centerLat/centerLon.
function latLonView() {
  const mPerDegLat = 111320;
  const mPerDegLon = 111320 * Math.cos((50.626 * Math.PI) / 180);
  return {
    width: 390, height: 844, centerLat: 50.626, centerLon: 30.102, metersPerPixel: 1, zoom: 16,
    worldToScreen(lat, lon) {
      if (lat && typeof lat === "object") { lon = lat.lon; lat = lat.lat; }
      return { x: 195 + (lon - 30.102) * mPerDegLon, y: 422 - (lat - 50.626) * mPerDegLat };
    },
  };
}
const P = (dx, dy) => ({ eastingM: ORIGIN.eastingM + dx, northingM: ORIGIN.northingM + dy, zone: ORIGIN.zone, hemisphere: ORIGIN.hemisphere ?? "N" });
const S = (dx, dy) => ({ x: OX + dx, y: OY - dy });

// ---------------------------------------------------------------- CASEVAC
function shuttleState(stage = "en_route_to_pickup") {
  const stab = createStabilizationPoint({ id: "stab1", side: "zsu", pos: P(-200, -150) });
  const veh = createMedevacVehicle({ id: "med1", side: "zsu", pos: P(-60, -40), homeStabPointId: "stab1", mobilityClass: "wheeled" });
  const st = createCasevacShuttleState({ stabPoints: [stab], vehicles: [veh] });
  requestCasevac(st, { unitId: "sq1", soldierIds: ["s1"], pickupPos: P(120, 90) });
  const v = st.vehicles[0];
  v.stage = stage;
  v.assignment = { requestIds: [st.queue[0].requestId], pickupPos: st.queue[0].pickupPos, unitId: "sq1" };
  v.route = stage === "en_route_to_stab"
    ? { from: v.pos, to: st.stabPoints[0].pos, kind: "to_stab" }
    : { from: v.pos, to: st.queue[0].pickupPos, kind: "to_pickup" };
  v.stageRemainingMin = 6;
  st.stabPoints[0].admittedCount = 3;
  return st;
}

test("contract versions", () => {
  assert.equal(CASEVAC_OVERLAY_CONTRACT_VERSION, "1.0.0");
  assert.equal(COA_ISTAR_OVERLAY_CONTRACT_VERSION, "1.0.0");
});

test("CASEVAC: stab point Role 1 rectangle, medical cross, label, delivered counter", () => {
  const { ctx, calls } = createMockCtx();
  const res = drawCasevacOverlay(ctx, utmView(), shuttleState());
  assert.equal(res.stabPoints, 1);
  const s = S(-200, -150);
  const rects = calls.filter((c) => c.op === "strokeRect" && Math.abs(c.args[0] + c.args[2] / 2 - s.x) < 0.01 && Math.abs(c.args[1] + c.args[3] / 2 - s.y) < 0.01);
  assert.ok(rects.length >= 1, "прямоугольная рамка стабпункта");
  assert.ok(rects.some((c) => c.args[2] > c.args[3]), "рамка горизонтальная (дружественная)");
  assert.ok(rects.some((c) => String(c.strokeStyle).toUpperCase() === "#0055CC"), "синий контур дружественной стороны");
  const fills = calls.filter((c) => c.op === "fillRect");
  assert.ok(fills.some((c) => String(c.fillStyle).toUpperCase() === "#D32029"), "красный медицинский крест");
  assert.ok(fills.some((c) => String(c.fillStyle).toUpperCase() === "#FFFFFF"), "белая подложка креста");
  assert.ok(hasText(calls, "Стабпункт"));
  assert.ok(hasText(calls, "Доставлено: 3"));
});

test("CASEVAC: medevac vehicle cross, mobility ticks and Russian trip statuses", () => {
  const map = {
    idle_at_stab: "Ожидание", waiting: "Ожидание", idle: "Ожидание",
    en_route_to_pickup: "В пути к отряду", en_route: "В пути к отряду", to_casualty: "В пути к отряду", outbound: "В пути к отряду", dispatching: "В пути к отряду",
    loading: "Погрузка",
    en_route_to_stab: "Эвакуация", evacuating: "Эвакуация", transporting: "Эвакуация", to_stab: "Эвакуация", returning_with_wounded: "Эвакуация",
    returning: "Возврат", return: "Возврат",
  };
  for (const [stage, ru] of Object.entries(map)) {
    assert.equal(medevacStatusLabelRu(stage), ru, stage);
    const { ctx, calls } = createMockCtx();
    const res = drawCasevacOverlay(ctx, utmView(), shuttleState(stage));
    assert.equal(res.vehicles, 1, stage);
    assert.ok(hasText(calls, ru), stage + " → " + ru + " / " + texts(calls).join("|"));
  }
  assert.equal(medevacStatusLabelRu("Погрузка"), "Погрузка");
  const { ctx, calls } = createMockCtx();
  drawCasevacOverlay(ctx, utmView(), shuttleState());
  const s = S(-60, -40);
  const wheels = calls.filter((c) => c.op === "arc" && Math.abs(c.y - (s.y + 11 + 4)) < 0.01);
  assert.ok(wheels.length >= 2, "колёсные отметки подвижности");
  assert.ok(calls.some((c) => c.op === "fillRect" && String(c.fillStyle).toUpperCase() === "#D32029"), "крест медмашины");
});

test("CASEVAC: active shuttle route dashed, directional arrows, ETA, no orange", () => {
  const { ctx, calls } = createMockCtx();
  const res = drawCasevacOverlay(ctx, utmView(), shuttleState("en_route_to_pickup"));
  assert.ok(res.routes >= 1, "маршрут нарисован");
  assert.ok(calls.some((c) => c.op === "stroke" && c.dash.length === 2 && c.dash[0] > 0 && String(c.strokeStyle).toUpperCase() === "#56D4FF"), "пунктир маршрута цвета #56D4FF");
  const arrows = calls.filter((c) => c.op === "fill" && String(c.fillStyle).toUpperCase() === "#56D4FF");
  assert.ok(arrows.length >= 1, "стрелки направления");
  assert.ok(texts(calls).some((t) => /^ETA ~6 мин$/.test(t)), "ETA: " + texts(calls).join("|"));
  assert.ok(hasText(calls, "Раненые"), "точка погрузки раненых");
  const orange = /(orange|#ff(a5|8c|7f|99|66)00|#f59e0b|#fb923c|#f97316|rgba?\(\s*255\s*,\s*(1[0-9]{2}|[89][0-9])\s*,)/i;
  for (const c of calls) {
    assert.ok(!orange.test(String(c.strokeStyle)), "нет оранжевого stroke");
    assert.ok(!orange.test(String(c.fillStyle)), "нет оранжевого fill");
  }
});

test("CASEVAC: real map view worldToScreen(lat, lon) places stab point correctly", () => {
  const view = latLonView();
  const ll = utmToLatLon(ORIGIN.zone, ORIGIN.hemisphere ?? "N", ORIGIN.eastingM - 200, ORIGIN.northingM - 150);
  const expect = view.worldToScreen(ll.lat, ll.lon);
  const { ctx, calls } = createMockCtx();
  drawCasevacOverlay(ctx, view, shuttleState());
  const ok = calls.some((c) => c.op === "strokeRect" && Math.abs(c.args[0] + c.args[2] / 2 - expect.x) < 0.5 && Math.abs(c.args[1] + c.args[3] / 2 - expect.y) < 0.5);
  assert.ok(ok, "стабпункт в экранной точке реального вида");
  const hit = hitTestCasevacOverlay(expect.x + 3, expect.y - 2, view, shuttleState());
  assert.equal(hit && hit.kind, "stab_point");
});

test("CASEVAC hitTest: stab point, vehicle, pickup, miss, empty", () => {
  const view = utmView();
  const st = shuttleState();
  const a = S(-200, -150);
  const h1 = hitTestCasevacOverlay(a.x + 5, a.y + 4, view, st);
  assert.equal(h1.kind, "stab_point");
  assert.equal(h1.id, "stab1");
  assert.ok(h1.distPx < 7);
  const b = S(-60, -40);
  const h2 = hitTestCasevacOverlay(b.x - 3, b.y + 2, view, st);
  assert.equal(h2.kind, "medevac_vehicle");
  assert.equal(h2.id, "med1");
  const c = S(120, 90);
  const h3 = hitTestCasevacOverlay(c.x, c.y + 6, view, st);
  assert.equal(h3.kind, "pickup_point");
  assert.equal(hitTestCasevacOverlay(b.x + 40, b.y, view, st, 32), null);
  assert.equal(hitTestCasevacOverlay(b.x + 20, b.y, view, st, 10), null);
  for (const empty of [null, undefined, {}, { stabPoints: null }, { vehicles: [{}] }, []]) {
    assert.equal(hitTestCasevacOverlay(10, 10, view, empty), null);
  }
});

// ---------------------------------------------------------------- COA / FSCM
function coaPlan() {
  const plan = createCoaPlan({ id: "coa_t", side: "zsu" });
  addCoaGraphic(plan, { kind: "phase_line", name: "БЕРЕЗА", points: [P(-300, 200), P(300, 220)] });
  // addCoaGraphic не сохраняет name, поэтому LD/LOA задаются напрямую (kind или lineType)
  plan.graphics.push({ id: "ld1", kind: "phase_line", lineType: "LD", shape: "polyline", points: [P(-300, 100), P(300, 110)] });
  plan.graphics.push({ id: "loa1", kind: "LOA", shape: "polyline", points: [P(-300, 350), P(300, 360)] });
  plan.graphics.push({ id: "bnd1", kind: "boundary", echelon: "battalion", leftLabel: "1 мб", rightLabel: "2 мб", shape: "polyline", points: [P(-250, -300), P(-200, 300)] });
  addCoaGraphic(plan, { kind: "axis_of_advance", name: "Ось А", points: [P(-200, -350), P(-50, -100), P(100, 50)] });
  const objRes = addCoaGraphic(plan, { kind: "objective", labelRu: "СОКОЛ", center: P(150, 250), radiusM: 60 });
  assert.ok(objRes.ok);
  addFscmZone({ zones: plan.fscmZones }, { kind: "CFL", points: [P(-320, -50), P(320, -40)] });
  addFscmZone({ zones: plan.fscmZones }, { kind: "FSCL", points: [P(-320, 300), P(320, 310)] });
  addFscmZone({ zones: plan.fscmZones }, { kind: "NFA", center: P(-150, 300), radiusM: 70 });
  plan.fscmZones.push({ id: "rfl1", kind: "RFL", points: [P(200, -300), P(260, 0)] });
  plan.fscmZones.push({ id: "nfa2", kind: "NFA", polygon: [P(200, 150), P(300, 150), P(300, 230), P(200, 230)] });
  plan.fscmZones.push({ id: "aca1", kind: "ACA", name: "СОКОЛ", polygon: [P(-320, -250), P(-200, -250), P(-200, -180), P(-320, -180)], minAltitudeM: 100, maxAltitudeM: 1500 });
  return plan;
}

test("COA/FSCM: PL, LD, LOA, boundary, CFL, FSCL, RFL, NFA hatch, ACA, axis, OBJ", () => {
  const { ctx, calls } = createMockCtx();
  const res = drawCoaFscmOverlay(ctx, utmView(), coaPlan());
  const t = texts(calls);
  assert.ok(t.some((s) => s.startsWith("PL")), "PL: " + t.join("|"));
  assert.ok(t.includes("LD"), "LD");
  assert.ok(t.includes("LOA"), "LOA");
  assert.ok(t.filter((s) => s.startsWith("CFL")).length >= 2, "CFL на обоих концах");
  assert.ok(t.filter((s) => s.startsWith("FSCL")).length >= 2, "FSCL на обоих концах");
  assert.ok(t.some((s) => s.startsWith("RFL")), "RFL");
  assert.ok(t.filter((s) => s.startsWith("NFA")).length >= 2, "две NFA");
  assert.ok(t.some((s) => s.startsWith("ACA") && s.includes("100–1500 м")), "ACA с высотами: " + t.join("|"));
  assert.ok(t.some((s) => s.startsWith("OBJ") && s.includes("СОКОЛ")), "OBJ");
  assert.ok(t.includes("1 мб") && t.includes("2 мб"), "подписи сторон разгранлинии");
  assert.ok(t.includes("||"), "знак эшелона батальона на разгранлинии");
  assert.ok(calls.some((c) => c.op === "clip"), "штриховка NFA с отсечением");
  assert.ok(calls.some((c) => c.op === "setLineDash" && c.args[0] === 12 && c.args[1] === 6), "пунктир CFL");
  assert.ok(calls.some((c) => c.op === "strokeText"), "тёмный ореол подписей");
  assert.ok(res.drawn >= 12, "нарисовано элементов: " + res.drawn + " " + JSON.stringify(res.kinds));
  for (const k of ["PL", "LD", "LOA", "boundary", "axis", "OBJ", "CFL", "FSCL", "RFL", "NFA", "ACA"]) assert.ok(res.kinds[k] >= 1, "тип " + k);
  // координаты нативные: линия PL проходит через спроецированные точки
  const a = S(-300, 200);
  assert.ok(calls.some((c) => c.op === "moveTo" && Math.abs(c.x - a.x) < 0.01 && Math.abs(c.y - a.y) < 0.01), "PL начинается в проекции MGRS");
});

test("COA/FSCM: axis of advance is an open-tail arrow polygon pointing along waypoints", () => {
  const { ctx, calls } = createMockCtx();
  drawCoaFscmOverlay(ctx, utmView(), { graphics: [{ kind: "axis_of_advance", points: [P(0, 0), P(200, 0)] }] });
  const tip = S(200, 0);
  assert.ok(calls.some((c) => c.op === "lineTo" && Math.abs(c.x - tip.x) < 0.01 && Math.abs(c.y - tip.y) < 0.01), "остриё стрелки в конце оси");
  const tail = S(0, 0);
  const closedTail = calls.filter((c) => (c.op === "lineTo" || c.op === "moveTo") && Math.abs(c.x - tail.x) < 0.01 && Math.abs(Math.abs(c.y - tail.y) - 8) < 0.01);
  assert.ok(closedTail.length >= 2, "открытый хвост: две кромки древка");
  const tailJoin = calls.filter((c) => c.op === "lineTo" && Math.abs(c.x - tail.x) < 0.01 && Math.abs(c.y - tail.y) < 0.01);
  assert.equal(tailJoin.length, 0, "хвост открыт: кромки не соединены в центре хвоста");
});

test("COA/FSCM: NFA hatch works without ctx.clip", () => {
  const { ctx, calls } = createMockCtx();
  delete ctx.clip;
  drawCoaFscmOverlay(ctx, utmView(), { fscmZones: [{ kind: "NFA", center: P(0, 0), radiusM: 80 }] });
  assert.ok(hasText(calls, "NFA"));
  assert.ok(calls.filter((c) => c.op === "lineTo").length > 10, "линии штриховки");
});

// ---------------------------------------------------------------- ISTAR
test("ISTAR: NAI / TAI / EA polygons and circles, labels, status, sensor direction", () => {
  const nai = createIstarZone({ id: "NAI-1", kind: "NAI", side: "zsu", center: P(-150, 0), radiusM: 90 });
  const tai = createIstarZone({ id: "TAI-1", kind: "TAI", side: "zsu", vertices: [P(50, -50), P(180, -50), P(180, 60), P(50, 60)] });
  const ea = { id: "EA-1", kind: "EA", polygon: [P(-60, 180), P(60, 180), P(60, 280), P(-60, 280)], status: "confirmed" };
  const state = {
    zones: [{ ...nai, observationStatus: "watched", sensorPosition: P(-320, -120) }, { ...tai, status: "pending", bearingDeg: 45 }, ea,
      { id: "z4", kind: "NAI", center: P(250, -250), radiusM: 40, active: false }],
    uavs: [],
  };
  const { ctx, calls } = createMockCtx();
  const res = drawIstarOverlay(ctx, utmView(), state);
  assert.equal(res.drawn, 4);
  assert.deepEqual(res.labels, ["NAI-1", "TAI-1", "EA-1", "NAI-2"]);
  const t = texts(calls);
  for (const l of ["NAI-1", "TAI-1", "EA-1", "NAI-2"]) assert.ok(t.includes(l), l);
  assert.ok(t.includes("наблюдается"), "статус наблюдения watched");
  assert.ok(t.includes("ожидание"), "статус pending");
  assert.ok(t.includes("подтверждено"), "статус confirmed");
  const c = S(-150, 0);
  assert.ok(calls.some((c0) => c0.op === "arc" && Math.abs(c0.x - c.x) < 0.01 && Math.abs(c0.y - c.y) < 0.01 && Math.abs(c0.r - 90) < 0.5), "круг NAI радиусом 90 px");
  const v = S(50, -50);
  assert.ok(calls.some((c0) => c0.op === "moveTo" && Math.abs(c0.x - v.x) < 0.01 && Math.abs(c0.y - v.y) < 0.01), "полигон TAI");
  assert.equal(res.sensors, 2, "направление сенсора по позиции и по азимуту");
  const sp = S(-320, -120);
  assert.ok(calls.some((c0) => c0.op === "moveTo" && Math.abs(c0.x - sp.x) < 0.01 && Math.abs(c0.y - sp.y) < 0.01), "луч от позиции сенсора");
  assert.ok(calls.some((c0) => c0.op === "setLineDash" && c0.args[0] === 8), "пунктир NAI");
});

test("ISTAR: zone watcher UAV position from state gives sensor ray", () => {
  const z = { ...createIstarZone({ id: "NAI-3", kind: "NAI", side: "zsu", center: P(0, 0), radiusM: 60 }), watchers: ["uav_1"] };
  const state = { zones: [z], uavs: [{ id: "uav_1", status: "on_station", position: P(200, 200) }] };
  const { ctx, calls } = createMockCtx();
  const res = drawIstarOverlay(ctx, utmView(), state);
  assert.equal(res.sensors, 1);
  const sp = S(200, 200);
  assert.ok(calls.some((c) => c.op === "moveTo" && Math.abs(c.x - sp.x) < 0.01 && Math.abs(c.y - sp.y) < 0.01));
});

test("hitTestCoaIstar: COA line, OBJ, ISTAR inside polygon and near border, miss, empty", () => {
  const view = utmView();
  const plan = coaPlan();
  const m = S(0, 210);
  const h1 = hitTestCoaIstar(m.x, m.y + 3, view, { coaState: plan });
  assert.equal(h1 && h1.layer, "coa");
  assert.equal(h1.kind, "PL");
  const o = S(150, 250);
  const h2 = hitTestCoaIstar(o.x + 2, o.y, view, { coaState: plan });
  assert.equal(h2 && h2.kind, "OBJ");
  const n = S(-150, 300);
  const h3 = hitTestCoaIstar(n.x, n.y, view, { coaState: plan });
  assert.equal(h3 && h3.kind, "NFA");
  assert.equal(h3.distPx, 0);

  const tai = createIstarZone({ id: "TAI-1", kind: "TAI", side: "zsu", vertices: [P(50, -50), P(180, -50), P(180, 60), P(50, 60)] });
  const inside = S(110, 0);
  const h4 = hitTestCoaIstar(inside.x, inside.y, view, { istarState: { zones: [tai] } });
  assert.equal(h4 && h4.layer, "istar");
  assert.equal(h4.kind, "TAI");
  assert.equal(h4.label, "TAI-1");
  assert.equal(h4.distPx, 0);
  const near = S(180 + 15, 0);
  const h5 = hitTestCoaIstar(near.x, near.y, view, { istarState: [tai] }, 28);
  assert.equal(h5 && h5.label, "TAI-1");
  assert.ok(Math.abs(h5.distPx - 15) < 0.01);
  const far = S(180 + 60, 0);
  assert.equal(hitTestCoaIstar(far.x, far.y, view, { istarState: [tai] }, 28), null);
  assert.equal(hitTestCoaIstar(700, 880, view, { coaState: plan, istarState: { zones: [tai] } }), null);

  for (const empty of [undefined, {}, { coaState: null, istarState: null }, { coaState: {}, istarState: {} }, { coaState: [], istarState: [] }]) {
    assert.equal(hitTestCoaIstar(10, 10, view, empty), null);
  }
  assert.equal(hitTestCoaIstar(10, 10, view), null);
});

test("edge cases: null / undefined / {} / partial inputs never throw", () => {
  const view = utmView();
  const { ctx } = createMockCtx();
  const partials = [null, undefined, {}, [], { stabPoints: [null, {}] }, { vehicles: [{ stage: "loading" }] }, { graphics: [{}] },
    { fscmZones: [{ kind: "NFA" }, { kind: "CFL", points: [null] }] }, { zones: [{ kind: "NAI" }, null] }, { zones: "bad" }, 42, "x"];
  for (const p of partials) {
    assert.doesNotThrow(() => drawCasevacOverlay(ctx, view, p));
    assert.doesNotThrow(() => drawCoaFscmOverlay(ctx, view, p));
    assert.doesNotThrow(() => drawIstarOverlay(ctx, view, p));
    assert.doesNotThrow(() => hitTestCasevacOverlay(0, 0, view, p));
    assert.doesNotThrow(() => hitTestCoaIstar(0, 0, view, { coaState: p, istarState: p }));
    assert.doesNotThrow(() => drawCasevacOverlay(null, null, p));
    assert.doesNotThrow(() => drawCoaFscmOverlay(ctx, {}, p));
  }
});

test("hygiene: no randomness, no external URLs, no banned abbreviation, no grid-cell math, no orange in CASEVAC", () => {
  const files = ["ui/mgrs_casevac_overlay.js", "ui/mgrs_coa_istar_overlay.js", "tests/mgrs_overlays_canvas.test.mjs"];
  const banned = new RegExp("\u0411\u0420\u041e");
  const gridMath = new RegExp(["odd" + "-q", "axi" + "al", "h" + "ex" + "ToPixel", "h" + "ex"].join("|"), "i");
  for (const f of files) {
    const src = readFileSync(path.join(root, f), "utf8");
    assert.ok(!src.includes("Math." + "random("), f + ": random");
    assert.ok(!/https?:\/\//.test(src), f + ": url");
    assert.ok(!banned.test(src), f + ": banned abbreviation");
    assert.ok(!gridMath.test(src), f + ": grid-cell math");
  }
  const cv = readFileSync(path.join(root, "ui/mgrs_casevac_overlay.js"), "utf8");
  assert.ok(!/orange/i.test(cv), "orange keyword");
  assert.ok(!/#(ffa500|ff8c00|ff7f00|ff9900|ff6600|f59e0b|fb923c|f97316|ffa726|ffb74d)/i.test(cv), "orange colour code");
});

console.log("\n" + passed + " passed, " + failures.length + " failed");
if (failures.length) process.exit(1);
