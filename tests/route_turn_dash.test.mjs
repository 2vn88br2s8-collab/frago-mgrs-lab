// tests/route_turn_dash.test.mjs — регрессия пунктира будущих ходов на реальном маршруте движка
// после 1–2 ходов и сквозная отрисовка очереди приказов (setQueuedRoutes / getQueuedRouteSplit).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as Layer from "../ui/mgrs_map_layer.js";
import { planManeuverRoute } from "../src/maneuver_modes.js";
import { createGameState, setUnitRoute, resolveTurn } from "../src/turn_engine.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + (e && e.stack || e)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || "assertion failed"); }
function assertEqual(a, b, msg) {
  if (a !== b) throw new Error((msg ? msg + ": " : "") + JSON.stringify(a) + " !== " + JSON.stringify(b));
}

function createMockCanvas(w = 900, h = 700) {
  const ops = [];
  const state = { fillStyle: null, strokeStyle: null, lineWidth: 1, dash: [], lineDashOffset: 0, lineCap: "butt", font: "" };
  const stack = [];
  const rec = (op, extra = {}) => ops.push({
    op,
    fillStyle: state.fillStyle,
    strokeStyle: state.strokeStyle,
    lineWidth: state.lineWidth,
    dash: [...state.dash],
    lineDashOffset: state.lineDashOffset,
    lineCap: state.lineCap,
    ...extra,
  });
  const ctx = {
    canvas: null,
    get fillStyle() { return state.fillStyle; }, set fillStyle(v) { state.fillStyle = v; },
    get strokeStyle() { return state.strokeStyle; }, set strokeStyle(v) { state.strokeStyle = v; },
    get lineWidth() { return state.lineWidth; }, set lineWidth(v) { state.lineWidth = v; },
    get lineDashOffset() { return state.lineDashOffset; }, set lineDashOffset(v) { state.lineDashOffset = v; },
    get lineCap() { return state.lineCap; }, set lineCap(v) { state.lineCap = v; },
    set lineJoin(v) {},
    set font(v) { state.font = v; }, get font() { return state.font; },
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
    width: 0, height: 0, clientWidth: w, clientHeight: h,
    classList: { add() {}, remove() {} },
    getContext(kind) { assert(kind === "2d", "только 2D"); return ctx; },
    getBoundingClientRect() { return { left: 0, top: 0, width: w, height: h }; },
    addEventListener() {}, removeEventListener() {},
  };
  ctx.canvas = canvas;
  return { canvas, ctx, ops };
}

function makeLayer(extra = {}) {
  const mock = createMockCanvas();
  const layer = Layer.createMgrsMapLayer(mock.canvas, { width: 900, height: 700, devicePixelRatio: 1, inertia: false, zoom: 14, ...extra });
  return { ...mock, layer };
}

function strokedPaths(ops) {
  const out = [];
  let cur = null;
  for (const o of ops) {
    if (o.op === "beginPath") cur = { pts: [] };
    else if ((o.op === "moveTo" || o.op === "lineTo") && cur) cur.pts.push([o.x, o.y]);
    else if (o.op === "stroke" && cur) {
      out.push({ pts: cur.pts, strokeStyle: o.strokeStyle, lineWidth: o.lineWidth, dash: o.dash, lineCap: o.lineCap });
      cur = null;
    }
  }
  return out;
}

function filledDiamonds(ops, fillStyle) {
  const out = [];
  let cur = null;
  for (const o of ops) {
    if (o.op === "beginPath") cur = { pts: [], closed: false };
    else if ((o.op === "moveTo" || o.op === "lineTo") && cur) cur.pts.push([o.x, o.y]);
    else if (o.op === "closePath" && cur) cur.closed = true;
    else if (o.op === "fill" && cur) {
      if (cur.closed && cur.pts.length === 4 && (!fillStyle || o.fillStyle === fillStyle)) out.push({ ...cur, fillStyle: o.fillStyle });
      cur = null;
    }
  }
  return out;
}

const texts = (ops) => ops.filter((o) => o.op === "fillText").map((o) => o.text);
const BLUE = "#38bdf8";
const UNDERLAY = "rgba(11, 17, 26, 0.7)";

/** Строит turnContext точно в том виде, как ui/mgrs_app.js (syncActiveRouteForUnit). */
function appTurnContext(state, unit) {
  const mr = unit.route && typeof unit.route === "object" ? unit.route.maneuverRoute : null;
  return {
    route: unit.route,
    plan: mr || null,
    turnDurationMin: Number.isFinite(state.turnDurationMin) && state.turnDurationMin > 0 ? state.turnDurationMin : 10,
    maneuverMode: unit.maneuverMode || unit.route?.maneuverMode || "contact",
    etaMinutes: Number.isFinite(Number(unit.etaMin)) ? Number(unit.etaMin) : undefined,
    groundState: state.groundState || state.ground || undefined,
  };
}

function assertUnderlaysMatchColored(paths, color, label) {
  const underlays = paths.filter((p) => p.strokeStyle === UNDERLAY && p.lineWidth === 5.5);
  const colored = paths.filter((p) => p.strokeStyle === color && p.lineWidth === 2.8);
  assertEqual(underlays.length, colored.length, label + ": число подложек равно числу цветных участков");
  for (let i = 0; i < colored.length; i++) {
    assertEqual(
      JSON.stringify(underlays[i].dash),
      JSON.stringify(colored[i].dash),
      label + " участок #" + i + ": подложка имеет тот же пунктир, что цветная линия"
    );
    if (colored[i].dash.length > 0) {
      assertEqual(underlays[i].lineCap, "butt", label + " участок #" + i + ": плоские концы штрихов подложки");
      assertEqual(colored[i].lineCap, "butt", label + " участок #" + i + ": плоские концы штрихов линии");
    }
  }
  return { underlays, colored };
}

// ---------------------------------------------------------------- 1. Реальный маршрут движка после 1 и 2 ходов
test("Реальный маршрут движка после 1-го и 2-го ходов: сплошной текущий ход, пунктирные следующие, пунктирная подложка, без плотных точек", () => {
  const state = createGameState({ seed: 5 });
  // Убираем противника, чтобы отделение прошло 2 хода без остановки встречным контактом.
  state.units = state.units.filter((x) => x.side === "zsu");
  const u = state.units.find((x) => !x.isHq) || state.units[0];
  const dest = { lat: u.position.lat - 0.022, lon: u.position.lon - 0.026 };
  const setRes = setUnitRoute(state, u.id, [dest], { maneuverMode: "contact" });
  assert(setRes.ok, "маршрут задан: " + JSON.stringify(setRes.error || ""));

  const { layer, ops } = makeLayer({ centerLat: u.position.lat - 0.01, centerLon: u.position.lon - 0.012, zoom: 14 });

  for (const stepLabel of ["до хода 1", "после хода 1", "после хода 2"]) {
    if (stepLabel !== "до хода 1") resolveTurn(state);
    const cur = state.units.find((x) => x.id === u.id);
    assert(cur && cur.route && Array.isArray(cur.route.points) && cur.route.points.length >= 2, stepLabel + ": маршрут активен");
    if (stepLabel !== "до хода 1") {
      // Движок после resolveTurn заменяет route.points на плотную выборку (~5 м).
      assert(cur.route.points.length > 50, stepLabel + ": плотная полилиния из stepUnitAlongRoute (" + cur.route.points.length + ")");
    }
    layer.setActiveRoute(cur.route.points, { side: cur.side, turnContext: appTurnContext(state, cur) });
    ops.length = 0;
    layer.render({ units: state.units, selectedUnitId: cur.id });

    const split = layer.getRouteTurnSplit();
    assert(split && split.totalTurns >= 3, stepLabel + ": осталось >= 3 ходов (" + (split && split.totalTurns) + ")");
    assert(split.turns[0].solid && !split.turns[0].dashed, stepLabel + ": ход 1 сплошной");
    assert(split.turns.slice(1).every((t) => t.dashed && !t.solid), stepLabel + ": ходы 2+ пунктирные");

    const paths = strokedPaths(ops);
    const { colored } = assertUnderlaysMatchColored(paths, BLUE, stepLabel);
    assertEqual(colored.length, split.turns.length, stepLabel + ": отрисованы все участки ходов");
    assertEqual(colored[0].dash.length, 0, stepLabel + ": участок хода 1 сплошной");
    assert(colored[1].dash.length === 2 && colored[1].dash[0] > 0 && colored[1].dash[1] > 0, stepLabel + ": участок хода 2 пунктирный");
    assert(colored[2].dash.length === 2 && colored[2].dash[0] < colored[1].dash[0], stepLabel + ": ход 3+ имеет более мелкий пунктир");

    // Метки границ ходов Х1, Х2 (и Х3 при >= 4 ходах).
    const t = texts(ops);
    assert(t.includes("Х1"), stepLabel + ": метка Х1");
    assert(t.includes("Х2"), stepLabel + ": метка Х2");
    if (split.totalTurns >= 4) assert(t.includes("Х3"), stepLabel + ": метка Х3");

    // На плотной полилинии не должно быть россыпи точек вершин (r=3.2), перекрывающих пунктир.
    const vertexDots = ops.filter((o) => o.op === "arc" && o.r === 3.2 && o.fillStyle === "#bae6fd");
    assertEqual(vertexDots.length, 0, stepLabel + ": нет точек на каждой вершине поверх пунктира");
  }

  layer.destroy();
});

// ---------------------------------------------------------------- 2. Защита от устаревшего turnContext
test("computeRouteTurnSplit: при несовпадении геометрии turnContext.route с activeRoute делит саму отображаемую линию", () => {
  const { layer, ops } = makeLayer({ zoom: 14 });
  const A = { lat: 50.6025, lon: 30.1895 };
  const B = { lat: 50.6100, lon: 30.2000 };
  const C = { lat: 50.6200, lon: 30.2140 };
  const stalePlan = planManeuverRoute({ id: "z1", side: "zsu", position: A }, C, "stealth", {});
  assert(stalePlan.found, "план построен");
  // Отображаемая линия — уже только отрезок B → C, а turnContext содержит старый план A → C.
  layer.setActiveRoute([B, C], {
    side: "zsu",
    turnContext: { route: { points: stalePlan.points, maneuverRoute: stalePlan }, plan: stalePlan, maneuverMode: "stealth", turnDurationMin: 10 },
  });
  ops.length = 0;
  layer.render({ units: [] });
  const split = layer.getRouteTurnSplit();
  assert(split && split.turns.length >= 2, "остаток разбит на ходы");
  const startPt = split.turns[0].points[0];
  assert(Math.abs(startPt.lat - B.lat) < 1e-4 && Math.abs(startPt.lon - B.lon) < 1e-4, "разбиение начинается от B, а не от устаревшего A");
  layer.destroy();
});

// ---------------------------------------------------------------- 3. Очередь маршрутов: сквозное время, Х1/Х2/Х3, стыки этапов
test("Очередь маршрутов (setQueuedRoutes / getQueuedRouteSplit): сквозная нумерация Х1/Х2/Х3, пунктир, маркеры стыков, очистка", () => {
  const { layer, ops } = makeLayer({ zoom: 13.5 });
  const P0 = { lat: 50.6025, lon: 30.1895 };
  const P1 = { lat: 50.6085, lon: 30.1975 }; // ~860 м (~12 мин в contact → 2 хода, Х1 внутри активного)
  const P2 = { lat: 50.6145, lon: 30.2055 }; // ~860 м (~12 мин)
  const P3 = { lat: 50.6205, lon: 30.2135 }; // ~860 м (~12 мин)
  const u = { id: "z1", side: "zsu", position: P0 };

  const activePlan = planManeuverRoute(u, P1, "contact", {});
  const q1Plan = planManeuverRoute({ ...u, position: P1 }, P2, "contact", {});
  const q2Plan = planManeuverRoute({ ...u, position: P2 }, P3, "stealth", {});
  assert(activePlan.found && q1Plan.found && q2Plan.found, "все 3 звена спланированы");

  layer.setActiveRoute(activePlan.points, {
    side: "zsu",
    turnContext: { route: { points: activePlan.points, maneuverRoute: activePlan }, plan: activePlan, maneuverMode: "contact", turnDurationMin: 10 },
  });
  layer.setQueuedRoutes([
    { points: q1Plan.points, maneuverRoute: q1Plan, maneuverMode: "contact", labelRu: "Этап 2" },
    { points: q2Plan.points, maneuverRoute: q2Plan, maneuverMode: "stealth", labelRu: "Этап 3" },
  ]);

  ops.length = 0;
  layer.render({ units: [] });

  const activeSplit = layer.getRouteTurnSplit();
  const qSplit = layer.getQueuedRouteSplit();
  assert(qSplit !== null, "getQueuedRouteSplit() возвращает разбиение очереди");
  assert(Math.abs(qSplit.activeOffsetMin - activeSplit.totalMinutes) < 1e-6, "время очереди начинается с конца активного маршрута");
  assert(qSplit.totalMinutes > activeSplit.totalMinutes + 20, "сквозное время суммируется: " + qSplit.totalMinutes);
  assert(qSplit.totalTurns >= 4, "сквозных ходов >= 4: " + qSplit.totalTurns);
  assert(qSplit.turns.every((t) => t.turn >= 2 && t.dashed && !t.solid), "все участки очереди в будущих ходах — пунктирные");
  assertEqual(qSplit.joints.length, 2, "два стыка этапов (активный→очередь[0] и очередь[0]→очередь[1])");
  assertEqual(qSplit.routes.length, 2, "два звена в routes");

  // Проверяем отрисовку на Canvas: подложки совпадают, метки Х1, Х2, Х3 присутствуют, маркеры стыков нарисованы.
  const paths = strokedPaths(ops);
  assertUnderlaysMatchColored(paths, BLUE, "активный + очередь");
  const t = texts(ops);
  assert(t.includes("Х1") && t.includes("Х2") && t.includes("Х3"), "сквозные метки Х1, Х2, Х3: " + t.join("|"));
  const diamonds = filledDiamonds(ops, "#fde68a");
  assertEqual(diamonds.length, 2, "2 маркера стыков этапов на карте");

  // Очистка очереди: [] и null
  layer.setQueuedRoutes([]);
  assertEqual(layer.getQueuedRouteSplit(), null, "setQueuedRoutes([]) очищает");
  layer.setQueuedRoutes([{ points: q1Plan.points, maneuverMode: "contact" }]);
  assert(layer.getQueuedRouteSplit() !== null, "очередь снова задана");
  layer.setQueuedRoutes(null);
  assertEqual(layer.getQueuedRouteSplit(), null, "setQueuedRoutes(null) очищает");

  layer.destroy();
});

// ---------------------------------------------------------------- 4. Очередь без активного маршрута и состыковка разрыва
test("Очередь без активного маршрута: рисуется от начала, ход 1 сплошной, ходы 2+ пунктир, состыковка разрыва", () => {
  const { layer, ops } = makeLayer({ zoom: 13.5 });
  const P0 = { lat: 50.6025, lon: 30.1895 };
  const P1 = { lat: 50.6095, lon: 30.1995 };
  const P1Gap = { lat: 50.6105, lon: 30.2005 }; // небольшой разрыв ~130 м от P1
  const P2 = { lat: 50.6175, lon: 30.2105 };

  layer.setActiveRoute(null);
  layer.setQueuedRoutes([
    { points: [P0, P1], maneuverMode: "contact", labelRu: "Выдвижение" },
    { points: [P1Gap, P2], maneuverMode: "stealth", labelRu: "Выход на рубеж" },
  ]);

  ops.length = 0;
  layer.render({ units: [] });

  const qSplit = layer.getQueuedRouteSplit();
  assert(qSplit !== null && qSplit.activeOffsetMin === 0, "очередь без активного начинается с 0 мин");
  assert(qSplit.turns[0].turn === 1 && qSplit.turns[0].solid && !qSplit.turns[0].dashed, "ход 1 очереди сплошной");
  assert(qSplit.turns.some((t) => t.turn >= 2 && t.dashed), "будущие ходы очереди пунктирные");
  assertEqual(qSplit.joints.length, 1, "один стык между 1-м и 2-м звеном (в самом начале стыка нет)");
  // Проверяем, что 2-е звено соединено от P1 без разрыва.
  const link2FirstPt = qSplit.routes[1].turns[0].points[0];
  assert(Math.abs(link2FirstPt.lat - P1.lat) < 1e-4 && Math.abs(link2FirstPt.lon - P1.lon) < 1e-4, "второе звено плавно соединено от P1");

  const paths = strokedPaths(ops);
  const { colored } = assertUnderlaysMatchColored(paths, BLUE, "только очередь");
  assert(colored.some((p) => p.dash.length === 0), "сплошной участок нарисован");
  assert(colored.some((p) => p.dash.length > 0), "пунктирный участок нарисован");
  const t = texts(ops);
  assert(t.includes("Х1") && t.includes("Х2"), "метки Х1 и Х2 в режиме только-очередь: " + t.join("|"));
  assertEqual(filledDiamonds(ops, "#fde68a").length, 1, "один маркер этапа на стыке звеньев");

  layer.destroy();
});


// ---------------------------------------------------------------- 5. Привязка звеньев очереди к границе хода и отсутствие дублей Хn на стыке
test("Очередь: привязка старта каждого звена к Math.ceil(tCursor / turnMin) * turnMin, Хn на стыке без дублей", () => {
  const { layer, ops } = makeLayer({ zoom: 13.5 });
  const P0 = { lat: 50.6025, lon: 30.1895 };
  const P1 = { lat: 50.6085, lon: 30.1975 };
  const P2 = { lat: 50.6145, lon: 30.2055 };
  const P3 = { lat: 50.6205, lon: 30.2135 };

  // Активный маршрут 12.5 мин (ход = 10 мин): Х1 на 10 мин, финиш на 12.5 мин.
  // Звено 0 (14 мин): должно стартовать на границе 20 мин (ход 3), Х2 на стыке, финиш на 34 мин (Х3 на 30 мин).
  // Звено 1 (8 мин): должно стартовать на границе 40 мин (ход 5), Х4 на стыке, финиш на 48 мин.
  layer.setActiveRoute([P0, P1], {
    side: "zsu",
    turnContext: { turnDurationMin: 10, etaMinutes: 12.5 },
  });
  layer.setQueuedRoutes([
    { points: [P1, P2], etaMinutes: 14, labelRu: "Звено 1" },
    { points: [P2, P3], etaMinutes: 8, labelRu: "Звено 2" },
  ]);

  ops.length = 0;
  layer.render({ units: [] });

  const q = layer.getQueuedRouteSplit();
  assertEqual(q.routes[0].startMin, 20, "звено 0 стартует на 20 мин (ceil(12.5/10)*10)");
  assertEqual(q.routes[0].endMin, 34, "звено 0 заканчивается на 34 мин");
  assertEqual(q.routes[0].turns[0].turn, 3, "звено 0 начинается с хода 3");
  assertEqual(q.routes[1].startMin, 40, "звено 1 стартует на 40 мин (ceil(34/10)*10)");
  assertEqual(q.routes[1].endMin, 48, "звено 1 заканчивается на 48 мин");
  assertEqual(q.routes[1].turns[0].turn, 5, "звено 1 начинается с хода 5");
  assertEqual(q.totalTurns, 5, "всего 5 ходов");

  // Метки Х2 и Х4 сидят на стыках P1 и P2, и ни одна метка Хn не дублируется на Canvas.
  const b2 = q.boundaries.find((b) => b.label === "Х2" && !b.atRouteEnd);
  const b4 = q.boundaries.find((b) => b.label === "Х4" && !b.atRouteEnd);
  assert(b2 && Math.abs(b2.lat - P1.lat) < 1e-5 && Math.abs(b2.lon - P1.lon) < 1e-5, "Х2 сидит на стыке P1");
  assert(b4 && Math.abs(b4.lat - P2.lat) < 1e-5 && Math.abs(b4.lon - P2.lon) < 1e-5, "Х4 сидит на стыке P2");

  const t = texts(ops).filter((s) => /^Х\d+$/.test(s));
  for (const lbl of ["Х1", "Х2", "Х3", "Х4"]) {
    assertEqual(t.filter((x) => x === lbl).length, 1, "метка " + lbl + " нарисована ровно 1 раз: " + t.join("|"));
  }

  // Точное окончание активного маршрута на границе хода (10.0 мин): звено 0 стартует на 10 мин, Х1 ровно 1 раз.
  layer.setActiveRoute([P0, P1], { side: "zsu", turnContext: { turnDurationMin: 10, etaMinutes: 10 } });
  layer.setQueuedRoutes([{ points: [P1, P2], etaMinutes: 12 }]);
  ops.length = 0;
  layer.render({ units: [] });
  const qExact = layer.getQueuedRouteSplit();
  assertEqual(qExact.routes[0].startMin, 10, "при точном окончании на 10 мин звено 0 стартует на 10 мин");
  const tExact = texts(ops).filter((s) => /^Х\d+$/.test(s));
  assertEqual(tExact.filter((x) => x === "Х1").length, 1, "Х1 на стыке ровно 1 раз: " + tExact.join("|"));
  assertEqual(tExact.filter((x) => x === "Х2").length, 1, "Х2 внутри звена ровно 1 раз: " + tExact.join("|"));

  layer.destroy();
});

// ---------------------------------------------------------------- 6. waitTurns (ожидание немаршрутных приказов) и невалидные значения
test("Очередь: waitTurns сдвигает старт звена на waitTurns * turnMin; отрицательные/невалидные → 0; без дублей на стыке", () => {
  const { layer, ops } = makeLayer({ zoom: 13.5 });
  const P0 = { lat: 50.6025, lon: 30.1895 };
  const P1 = { lat: 50.6085, lon: 30.1975 };
  const P2 = { lat: 50.6145, lon: 30.2055 };
  const P3 = { lat: 50.6205, lon: 30.2135 };

  // Активный: 12.5 мин → граница 20 мин. Звено 0 с waitTurns=2 → старт 40 мин, длительность 10 мин → финиш 50 мин.
  // Звено 1 с waitTurns=2 → старт 50 + 20 = 70 мин (на стыке только Х7, без Х5).
  layer.setActiveRoute([P0, P1], { side: "zsu", turnContext: { turnDurationMin: 10, etaMinutes: 12.5 } });
  layer.setQueuedRoutes([
    { points: [P1, P2], etaMinutes: 10, waitTurns: 2 },
    { points: [P2, P3], etaMinutes: 6, waitTurns: 2 },
  ]);
  ops.length = 0;
  layer.render({ units: [] });

  const q = layer.getQueuedRouteSplit();
  assertEqual(q.routes[0].waitTurns, 2, "waitTurns сохранён в routes[0]");
  assertEqual(q.routes[0].startMin, 40, "звено 0 стартует на 40 мин (20 + 2*10)");
  assertEqual(q.routes[1].startMin, 70, "звено 1 стартует на 70 мин (50 + 2*10)");
  assertEqual(q.joints[0].waitTurns, 2, "waitTurns в joints[0]");
  const t = texts(ops).filter((s) => /^Х\d+$/.test(s));
  assert(t.includes("Х1") && t.includes("Х4") && t.includes("Х7"), "метки Х1, Х4, Х7: " + t.join("|"));
  assert(!t.includes("Х5"), "на стыке звено0→звено1 нет дублирующей метки Х5 под Х7: " + t.join("|"));

  // Отрицательные и невалидные waitTurns трактуются как 0.
  layer.setQueuedRoutes([
    { points: [P1, P2], etaMinutes: 8, waitTurns: -3 },
    { points: [P2, P3], etaMinutes: 8, waitTurns: "bad" },
  ]);
  const qBad = layer.getQueuedRouteSplit();
  assertEqual(qBad.routes[0].waitTurns, 0, "отрицательный waitTurns → 0");
  assertEqual(qBad.routes[1].waitTurns, 0, "невалидный waitTurns → 0");
  assertEqual(qBad.routes[0].startMin, 20, "старт звена 0 без сдвига (20 мин)");
  assertEqual(qBad.routes[1].startMin, 30, "старт звена 1 на ближайшей границе (30 мин)");

  // Без активного маршрута: waitTurns на первом элементе сдвигает всю очередь.
  layer.setActiveRoute(null, { side: "zsu", turnContext: { turnDurationMin: 10 } });
  layer.setQueuedRoutes([{ points: [P0, P1], etaMinutes: 12, waitTurns: 2 }]);
  ops.length = 0;
  layer.render({ units: [] });
  const qWaitOnly = layer.getQueuedRouteSplit();
  assertEqual(qWaitOnly.routes[0].startMin, 20, "без активного waitTurns=2 → старт на 20 мин (ход 3)");
  assert(qWaitOnly.turns.every((seg) => seg.turn >= 3 && seg.dashed && !seg.solid), "все участки пунктирные начиная с хода 3");
  const tWait = texts(ops).filter((s) => /^Х\d+$/.test(s));
  assert(tWait.includes("Х2") && tWait.includes("Х3"), "метки Х2 и Х3: " + tWait.join("|"));

  layer.destroy();
});

// ---------------------------------------------------------------- 7. Без активного маршрута: setActiveRoute(null, { side, turnContext })
test("Без активного маршрута: setActiveRoute(null, { side, turnContext }) передаёт turnDurationMin, groundState и цвет стороны в очередь", () => {
  const { layer, ops } = makeLayer({ zoom: 13.5 });
  const P0 = { lat: 50.6025, lon: 30.1895 };
  const P1 = { lat: 50.6145, lon: 30.2055 }; // ~1700 м
  const RED = Layer.ROUTE_SIDE_COLORS.rf;

  layer.setActiveRoute(null, { side: "rf", turnContext: { turnDurationMin: 15, groundState: "dry" } });
  layer.setQueuedRoutes([{ points: [P0, P1], maneuverMode: "contact" }]);
  const drySplit = layer.getQueuedRouteSplit();
  assertEqual(drySplit.turnDurationMin, 15, "turnDurationMin=15 из setActiveRoute(null, ...)");

  layer.setActiveRoute(null, { side: "rf", turnContext: { turnDurationMin: 15, groundState: "mud" } });
  ops.length = 0;
  layer.render({ units: [] });
  const mudSplit = layer.getQueuedRouteSplit();
  assertEqual(mudSplit.turnDurationMin, 15, "turnDurationMin=15 сохранён");
  assert(mudSplit.totalMinutes > drySplit.totalMinutes * 1.5, "groundState=mud замедляет очередь: " + mudSplit.totalMinutes + " vs " + drySplit.totalMinutes);

  const paths = strokedPaths(ops);
  const redStrokes = paths.filter((p) => p.strokeStyle === RED && p.lineWidth === 2.8);
  const blueStrokes = paths.filter((p) => p.strokeStyle === BLUE && p.lineWidth === 2.8);
  assert(redStrokes.length >= 2, "очередь рисуется красным цветом стороны rf");
  assertEqual(blueStrokes.length, 0, "нет голубой линии при side=rf");
  assertUnderlaysMatchColored(paths, RED, "очередь rf без активного");

  layer.destroy();
});

// ---------------------------------------------------------------- 8. Гигиена
test("Гигиена ui/mgrs_map_layer.js и теста: без Math.random, без запрещённой аббревиатуры, без WebGL и внешних URL", () => {
  const layerSrc = fs.readFileSync(path.join(ROOT, "ui/mgrs_map_layer.js"), "utf8");
  const testFile = fs.readFileSync(fileURLToPath(import.meta.url), "utf8");
  const forbidden = String.fromCharCode(0x411, 0x420, 0x41e);
  const urlLit = "https:" + "//";
  assert(!layerSrc.includes("Math." + "random("), "layer: Math.random");
  assert(!layerSrc.includes(forbidden), "layer: запрещённая аббревиатура");
  assert(!/hex/i.test(layerSrc), "layer: без гексов");
  assert(!/webgl|three\.js|getContext\(["']webgl/i.test(layerSrc), "layer: без WebGL");
  assert(!layerSrc.includes(urlLit), "layer: без литерала внешнего URL");
  assert(!testFile.includes("Math." + "random("), "test: Math.random");
  assert(!testFile.includes(forbidden), "test: запрещённая аббревиатура");
});

console.log("\nИтого route_turn_dash: " + passed + " PASS, " + failed + " FAIL");
if (failed > 0) process.exit(1);
