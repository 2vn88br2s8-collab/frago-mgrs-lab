// tests/ux_wave_ui.test.mjs — UX-волна: границы ходов на маршруте, очередь приказов в HUD,
// «3D-здания» на 2D Canvas, подложка «Спутник (Esri)», мобильное сворачивание шторок при радиальном меню.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as Layer from "../ui/mgrs_map_layer.js";
import * as App from "../ui/mgrs_app.js";
import * as Panels from "../ui/tactical_panels.js";
import { planManeuverRoute } from "../src/maneuver_modes.js";
import { createGameState, setUnitRoute } from "../src/turn_engine.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + (e && e.stack || e)); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || "assertion failed"); }

function createMockCanvas(w = 800, h = 600) {
  const ops = [];
  const state = { fillStyle: null, strokeStyle: null, lineWidth: 1, dash: [], font: "" };
  const stack = [];
  const rec = (op, extra = {}) => ops.push({ op, fillStyle: state.fillStyle, strokeStyle: state.strokeStyle, lineWidth: state.lineWidth, dash: [...state.dash], font: state.font, ...extra });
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
  const layer = Layer.createMgrsMapLayer(mock.canvas, { width: 800, height: 600, devicePixelRatio: 1, inertia: false, ...extra });
  return { ...mock, layer };
}
const texts = (ops) => ops.filter((o) => o.op === "fillText").map((o) => o.text);

const A = { lat: 50.6025, lon: 30.1895 };
const FAR = { lat: 50.6125, lon: 30.2095 };
const squad = { id: "zsu_1", side: "zsu", position: { ...A } };

// ---------------------------------------------------------------- 1. Границы ходов
test("splitRouteByTurns: маршрут в пределах одного хода — только сплошной участок, бейдж «1 ход»", () => {
  const s = Layer.splitRouteByTurns([A, { lat: 50.6052, lon: 30.1948 }], {});
  assert(s.totalTurns === 1, "1 ход: " + s.totalTurns);
  assert(s.turnBadgeText === "1 ход", s.turnBadgeText);
  assert(s.turns.length === 1 && s.turns[0].solid === true && s.turns[0].dashed === false, "сплошной участок");
  assert(s.currentTurnPoints.length >= 2, "точки текущего хода");
});

test("splitRouteByTurns: многоходовый маршрут — ход 1 сплошной, ходы 2+ пунктир, маркеры Х1/Х2, склонение", () => {
  const fast = planManeuverRoute(squad, FAR, "fast", {});
  const stealth = planManeuverRoute(squad, FAR, "stealth", {});
  assert(fast.found && stealth.found, "план построен");
  const sf = Layer.splitRouteByTurns(fast, {});
  const ss = Layer.splitRouteByTurns(stealth, {});
  assert(sf.timingSource === "segments" && ss.timingSource === "segments", "честное посегментное время");
  assert(sf.totalTurns >= 2, "быстро — несколько ходов: " + sf.totalTurns);
  assert(ss.totalTurns > sf.totalTurns, "скрытно медленнее быстрого: " + ss.totalTurns + " vs " + sf.totalTurns);
  assert(sf.turns[0].solid && sf.turns.slice(1).every((t) => t.dashed && !t.solid), "ход 1 сплошной, далее пунктир");
  assert(sf.boundaries[0].label === "Х1" && sf.boundaries[1].label === "Х2", "маркеры Х1/Х2");
  assert(sf.boundaries.every((b) => typeof b.lat === "number" && typeof b.lon === "number" && typeof b.mgrs === "string"), "координаты и MGRS границ");
  assert(sf.boundaries[sf.boundaries.length - 1].atRouteEnd === true, "последний маркер — конец маршрута");
  assert(ss.turnBadgeText === ss.totalTurns + " " + (ss.totalTurns % 10 >= 2 && ss.totalTurns % 10 <= 4 && !(ss.totalTurns % 100 >= 12 && ss.totalTurns % 100 <= 14) ? "хода" : "ходов"), "склонение: " + ss.turnBadgeText);
  assert(Math.abs(sf.totalMinutes - fast.etaMinutes) < 1e-6, "суммарное время = etaMinutes плана");
  // Непрерывность: конец участка хода k совпадает с началом участка хода k+1 и с границей Хk.
  for (let k = 0; k + 1 < sf.turns.length; k++) {
    const end = sf.turns[k].points[sf.turns[k].points.length - 1];
    const start = sf.turns[k + 1].points[0];
    assert(Math.abs(end.lat - start.lat) < 1e-12 && Math.abs(end.lon - start.lon) < 1e-12, "участки стыкуются");
    assert(Math.abs(end.lat - sf.boundaries[k].lat) < 1e-12, "граница на стыке");
  }
});

test("splitRouteByTurns: грунт и длительность хода влияют на число ходов; склонения 1/2/5/21", () => {
  const dry = planManeuverRoute(squad, FAR, "contact", { groundState: "dry" });
  const mud = planManeuverRoute(squad, FAR, "contact", { groundState: "mud" });
  const sd = Layer.splitRouteByTurns(dry, {});
  const sm = Layer.splitRouteByTurns(mud, {});
  assert(sm.totalMinutes >= sd.totalMinutes - 1e-9, "грязь не быстрее сухого грунта");
  assert(sm.totalTurns >= sd.totalTurns, "грязь — не меньше ходов");
  const long = Layer.splitRouteByTurns(dry, { turnDurationMin: 5 });
  assert(long.totalTurns >= sd.totalTurns, "короткий ход — не меньше участков");
  assert(Layer.formatTurnsBadgeRu(1) === "1 ход", "1 ход");
  assert(Layer.formatTurnsBadgeRu(2) === "2 хода", "2 хода");
  assert(Layer.formatTurnsBadgeRu(3) === "3 хода", "3 хода");
  assert(Layer.formatTurnsBadgeRu(5) === "5 ходов", "5 ходов");
  assert(Layer.formatTurnsBadgeRu(11) === "11 ходов", "11 ходов");
  assert(Layer.formatTurnsBadgeRu(21) === "21 ход", "21 ход");
  assert(Layer.formatTurnsBadgeRu(22) === "22 хода", "22 хода");
});

test("splitRouteByTurns: unit.route с maneuverRoute и оценка по etaMinutes без сегментов", () => {
  const plan = planManeuverRoute(squad, FAR, "stealth", {});
  const unitRoute = { points: plan.points, maneuverRoute: plan, maneuverMode: "stealth" };
  const s = Layer.splitRouteByTurns(unitRoute, { turnDurationMin: 10 });
  assert(s.timingSource === "segments" && s.totalTurns === Layer.splitRouteByTurns(plan).totalTurns, "unit.route → сегменты плана");
  const eta = Layer.splitRouteByTurns({ points: plan.points, etaMinutes: 25 }, {});
  assert(eta.timingSource === "eta" && eta.totalTurns === 3 && eta.turnBadgeText === "3 хода", "25 мин → 3 хода: " + JSON.stringify([eta.timingSource, eta.totalTurns]));
});

test("Карта: многоходовый маршрут — сплошная линия хода 1, пунктир следующих ходов, пилюли Х1…, бейдж с числом ходов", () => {
  const { layer, ops } = makeLayer({ zoom: 14 });
  const state = createGameState({ seed: 5 });
  const u = state.units.find((x) => x.side === "zsu" && !x.isHq) || state.units.find((x) => x.side === "zsu");
  const dest = { lat: u.position.lat + 0.012, lon: u.position.lon + 0.016 };
  const res = setUnitRoute(state, u.id, [dest], { maneuverMode: "stealth" });
  assert(res.ok, "маршрут задан: " + JSON.stringify(res.error || ""));
  const plan = u.route.maneuverRoute;
  const split = Layer.splitRouteByTurns(u.route, {});
  assert(split.totalTurns >= 2, "маршрут многоходовый: " + split.totalTurns);
  layer.setActiveRoute(u.route.points, { side: "zsu", turnContext: { route: u.route, plan, turnDurationMin: state.turnDurationMin || 10, maneuverMode: "stealth" } });
  ops.length = 0;
  layer.render({ units: state.units, selectedUnitId: u.id });
  const blue = "#38bdf8";
  const solid = ops.filter((o) => o.op === "stroke" && o.strokeStyle === blue && o.lineWidth === 2.8 && o.dash.length === 0);
  const dashed = ops.filter((o) => o.op === "stroke" && o.strokeStyle === blue && o.lineWidth === 2.8 && o.dash.length > 0);
  assert(solid.length >= 1, "сплошная линия текущего хода");
  assert(dashed.length >= 1, "пунктир следующих ходов");
  const t = texts(ops);
  assert(t.includes("Х1"), "маркер Х1: " + t.join("|"));
  if (split.totalTurns >= 3) assert(t.includes("Х2"), "маркер Х2");
  assert(t.some((x) => x.includes(split.turnBadgeText)), "бейдж маршрута с числом ходов «" + split.turnBadgeText + "»: " + t.join("|"));
  const got = layer.getRouteTurnSplit();
  assert(got.totalTurns === split.totalTurns, "слой хранит то же разбиение");
  // Одноходовый маршрут остаётся сплошным без пилюль.
  layer.setActiveRoute([A, { lat: 50.6052, lon: 30.1948 }], { side: "zsu" });
  ops.length = 0;
  layer.render({ units: [] });
  assert(!texts(ops).some((x) => /^Х\d+$/.test(x)), "одноходовый — без маркеров ходов");
  assert(texts(ops).some((x) => x.includes("1 ход")), "бейдж «1 ход»");
  layer.destroy();
});

// ---------------------------------------------------------------- 2. Очередь приказов
test("Очередь приказов HUD: постановка, просмотр этапов, отмена одного, очистка; только тактические приказы", () => {
  const state = { turn: 2, units: [{ id: "z1", name: "1-е отд.", side: "zsu", route: { waypoints: [{ ...FAR }] } }] };
  const a = App.enqueueTacticalOrderForUnit(state, "z1", { type: "move" });
  const b = App.enqueueTacticalOrderForUnit(state, "z1", { type: "dig_in", trigger: "after_previous" });
  const c = App.enqueueTacticalOrderForUnit(state, "z1", { type: "ambush", trigger: { type: "on_turn", turn: 5 } });
  assert(a.ok && b.ok && c.ok, "три приказа поставлены");
  assert(a.entry.trigger.turn === 3, "по умолчанию — следующий ход");
  let view = App.buildUnitOrderQueueView(state, "z1");
  assert(view.count === 3 && view.items[1].triggerRu === "после предыдущего" && view.items[2].summaryRu.includes("ход 5"), "этапы: " + JSON.stringify(view.items));
  assert(App.cancelTacticalQueuedOrder(state, b.entry.id).ok, "отмена одного");
  view = App.buildUnitOrderQueueView(state, "z1");
  assert(view.count === 2 && !view.items.some((i) => i.id === b.entry.id), "осталось 2");
  assert(App.clearUnitOrderQueue(state, "z1").cancelled === 2, "очистка");
  assert(App.buildUnitOrderQueueView(state, "z1").count === 0, "очередь пуста");
  for (const bad of ["deploy", "teleport", "reposition", "placement", "расстановка"]) {
    assert(!App.isTacticalQueueOrderType(bad), "запрещено: " + bad);
    assert(!App.enqueueTacticalOrderForUnit(state, "z1", { type: bad }).ok, "не ставится: " + bad);
  }
  const ids = App.TACTICAL_QUEUE_ORDER_TYPES.map((o) => o.id);
  for (const need of ["move", "fire", "dig_in", "defend", "ambush", "hold"]) assert(ids.includes(need), "есть тактический приказ " + need);
  assert(App.buildUnitOrderQueueView(state, "z1").orderTypes.every((o) => !/deploy|teleport|reposition|расстанов|телепорт|перестанов/i.test(o.id + o.labelRu)), "нет расстановки/телепорта");
  const src = fs.readFileSync(path.join(ROOT, "ui/mgrs_app.js"), "utf8");
  assert(src.includes("renderOrderQueueSection") && src.includes('from "../src/order_queue.js"'), "очередь подключена в HUD");
});

// ---------------------------------------------------------------- 3. 3D-здания и спутник
test("«3D-здания»: выключено по умолчанию; при включении — тень, стены и крыша на 2D Canvas", () => {
  const { layer, ops } = makeLayer({ zoom: 16 });
  assert(layer.getBuildings3d() === false, "по умолчанию выключено");
  const building = {
    id: "b1", heightM: 9,
    polygon: [
      { lat: 50.6030, lon: 30.1910 }, { lat: 50.6030, lon: 30.1916 },
      { lat: 50.6034, lon: 30.1916 }, { lat: 50.6034, lon: 30.1910 },
    ],
  };
  const st = { units: [], scene: { buildings: [building] } };
  ops.length = 0;
  layer.render(st);
  const fillsOff = ops.filter((o) => o.op === "fill").length;
  layer.setBuildings3d(true);
  assert(layer.getBuildings3d() === true, "включено");
  ops.length = 0;
  layer.render(st);
  const fillsOn = ops.filter((o) => o.op === "fill").length;
  // тень + 4 стены + крыша = минимум 6 дополнительных заливок
  assert(fillsOn >= fillsOff + 6, "тень + стены + крыша: " + fillsOff + " → " + fillsOn);
  assert(ops.some((o) => o.op === "fill" && o.fillStyle === "rgba(226, 232, 240, 0.95)"), "крыша");
  assert(ops.some((o) => o.op === "fill" && o.fillStyle === "rgba(2, 6, 12, 0.38)"), "тень");
  layer.destroy();
});

test("Высота здания: height / heightM / tags.height, этажи × 3.2 м, по умолчанию 2 этажа = 6.4 м", () => {
  assert(Layer.buildingHeightM({ heightM: 9 }).heightM === 9, "heightM");
  assert(Layer.buildingHeightM({ height: "12 m" }).heightM === 12, "height строкой");
  assert(Layer.buildingHeightM({ tags: { height: 7 } }).heightM === 7, "tags.height");
  assert(Math.abs(Layer.buildingHeightM({ "building:levels": 3 }).heightM - 9.6) < 1e-9, "3 этажа × 3.2");
  assert(Math.abs(Layer.buildingHeightM({ levels: 1 }).heightM - 3.2) < 1e-9, "levels");
  assert(Math.abs(Layer.buildingHeightM({ tags: { "building:levels": "4" } }).heightM - 12.8) < 1e-9, "tags building:levels");
  assert(Math.abs(Layer.buildingHeightM({}).heightM - 6.4) < 1e-9, "по умолчанию 6.4");
  assert(Layer.BUILDING_FLOOR_HEIGHT_M === 3.2, "3.2 м/этаж");
  assert(Layer.collectBuildingsForMap({}).length >= 1, "здания AO Гостомеля по умолчанию");
});

test("«Спутник (Esri)»: шаблон World_Imagery {z}/{y}/{x}, z19, переключение и офлайн-откат", () => {
  assert(Layer.ESRI_SATELLITE_PROVIDER.template === "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", "шаблон");
  assert(Layer.ESRI_SATELLITE_PROVIDER.maxZoom === 19, "z19");
  assert(Layer.getBasemapTileUrl(17, 100, 200, "esri_satellite") === "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/17/200/100", "y перед x");
  assert(Panels.BASEMAP_OPTIONS.map((b) => b.id).join(",") === "opentopomap,osm,esri_satellite", "три подложки");
  assert(Panels.BASEMAP_OPTIONS.some((b) => b.labelRu === "Спутник (Esri)"), "подпись");
  const { layer } = makeLayer();
  layer.setTopoProvider("esri_satellite");
  assert(layer.getTopoProvider() === "esri_satellite", "провайдер установлен");
  layer.setZoom(18);
  const tiles = layer.getVisibleTiles();
  assert(tiles.length > 0 && tiles.every((t) => t.url.includes("World_Imagery") && t.z === 18), "тайлы Esri на z18");
  layer.setTopoProvider("opentopomap");
  assert(layer.getTopoProvider() === "opentopomap", "возврат на OpenTopoMap");
  let threw = false;
  try { layer.setTopoProvider("nope"); } catch { threw = true; }
  assert(threw, "неизвестный провайдер — ошибка");
  layer.destroy();
  const src = fs.readFileSync(path.join(ROOT, "ui/mgrs_map_layer.js"), "utf8");
  assert(src.includes("drawOfflineBackdrop()"), "офлайн-подложка сохранена");
  assert(src.includes("navigator.onLine === false"), "офлайн-откат при отсутствии сети");
  const panels = fs.readFileSync(path.join(ROOT, "ui/tactical_panels.js"), "utf8");
  assert(panels.includes("data-tp-buildings3d") && panels.includes("3D-здания"), "тумблер в слоях");
});

// ---------------------------------------------------------------- 4. Мобильный UX
test("Мобильный UX: радиальное меню сворачивает шторки на <= 768px; проверка 0px перекрытия в HUD-тесте", () => {
  const app = fs.readFileSync(path.join(ROOT, "ui/mgrs_app.js"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "ui/tactical_tablet.css"), "utf8");
  const hud = fs.readFileSync(path.join(ROOT, "tests/real_hud_shell_ui.mjs"), "utf8");
  assert(app.includes("collapseDrawersForMobileRadial") && app.includes("MOBILE_RADIAL_MAX_WIDTH = 768"), "авто-сворачивание");
  assert(css.includes("@media (max-width: 768px)") && css.includes("ux-radial-open"), "CSS мобильного режима");
  assert(hud.includes("drawer auto-collapsed") || hud.includes("did not auto-collapse"), "HUD-проверка сворачивания");
  assert(hud.includes("getBoundingClientRect") && hud.includes("overlaps"), "HUD-проверка перекрытия");
});


// ---------------------------------------------------------------- UX addendum (iPhone Safari)
test("Addendum: зум округляется (15.49461669 → z15), жест ручки карточки, UTM без NaN", () => {
  assert(App.formatZoomLabel(15.49461669) === "z15", "z15: " + App.formatZoomLabel(15.49461669));
  assert(App.formatZoomLabel(14.5) === "z15" || App.formatZoomLabel(14.5) === "z14", "округление");
  assert(/^z\d+$/.test(App.formatZoomLabel(17.9999)), "целый зум");
  assert(App.resolveSheetHandleGesture(-40) === "expand", "свайп вверх");
  assert(App.resolveSheetHandleGesture(40) === "collapse", "свайп вниз");
  assert(App.resolveSheetHandleGesture(10) === "tap" && App.resolveSheetHandleGesture(-23) === "tap", "тап");
  assert(App.SHEET_SWIPE_THRESHOLD_PX === 24, "порог 24 px");
  const html1 = Panels.buildMapPointCardHtml({ lat: 50.6025, lon: 30.1895 }, {});
  assert(!html1.includes("NaN") && /UTM:[^]*\d+E \/ \d+N/.test(html1), "UTM из lat/lon: " + html1);
  const html2 = Panels.buildMapPointCardHtml({ lat: 50.6025, lon: 30.1895, eastingM: NaN, northingM: NaN, utm: { easting: 300123, northing: 5600456, zone: 36, hemisphere: "N" } }, {});
  assert(!html2.includes("NaN") && html2.includes("300123E / 5600456N"), "UTM из utm.easting/northing: " + html2);
  const html3 = Panels.buildMapPointCardHtml({ easting: NaN, northing: NaN }, {});
  assert(!html3.includes("NaN"), "NaN никогда не выводится");
  const u = Panels.resolvePointUtm({ easting: 1, northing: 2 });
  assert(u && u.eastingM === 1 && u.northingM === 2, "easting/northing");
});

test("Addendum: кнопка «Подробнее/Свернуть» скрыта, свайп ручки, шкалы 4 px, контраст «Слоёв», плашка подсказки", () => {
  const app = fs.readFileSync(path.join(ROOT, "ui/mgrs_app.js"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "ui/tactical_tablet.css"), "utf8");
  const hud = fs.readFileSync(path.join(ROOT, "tests/real_hud_shell_ui.mjs"), "utf8");
  assert(app.includes("bindSheetHandleSwipe") && app.includes('moreBtn.hidden = true'), "ручка + скрытая кнопка");
  assert(!app.includes('"z" + vp.zoom'), "зум не выводится дробным");
  assert(/\.tt-more[^{]*\{[^}]*display:\s*none\s*!important/.test(css), "CSS скрывает .tt-more");
  const track = /\.tt-bar-track\s*\{[^}]*display:\s*block[^}]*\}/.exec(css);
  assert(track && /width:\s*100%/.test(track[0]) && /height:\s*4px/.test(track[0]), "дорожки шкал block/100%/4px");
  assert(css.includes("-webkit-appearance: none") && css.includes("#162235") && css.includes("#f1f5f9") && css.includes("rgba(148, 163, 184, 0.28)"), "контраст меню Слои");
  assert(css.includes("#radialPromptPill.ux-hidden-by-drawer") && app.includes("ux-hidden-by-drawer"), "плашка скрыта при открытых Слоях");
  assert(/#radialPromptCancel\s*\{\s*flex-shrink:\s*0/.test(css), "Отмена flex-shrink 0");
  assert(app.includes("positionMapInfoAboveCycler"), "попап над циклером");
  for (const needle of ["UX addendum", "infoCyclerOverlap", "pillTextCancelOverlap", "expandedAfterSwipeUp", "zoom indicator not rounded"]) {
    assert(hud.includes(needle), "HUD-проверка: " + needle);
  }
});


test("Addendum 2: «Точка AO · MGRS» по long-press по пустой местности, в том числе при выбранном подразделении", () => {
  assert(App.shouldOpenMapPointPopover({ selectedUnitId: null, hitCount: 0, longPress: true }) === true, "long-press без выбора открывает");
  assert(App.shouldOpenMapPointPopover({ selectedUnitId: null, hitCount: 0, longPress: false }) === false, "короткий тап не открывает");
  assert(App.shouldOpenMapPointPopover({ selectedUnitId: "zsu_1", hitCount: 0, longPress: true }) === true, "при выбранном подразделении тоже открывает");
  assert(App.shouldOpenMapPointPopover({ selectedUnitId: null, hitCount: 1, longPress: true }) === false, "по подразделению не открывает");
  assert(App.shouldOpenMapPointPopover({ selectedUnitId: null, hitCount: 0, pendingAction: { type: "move" }, longPress: true }) === false, "при ожидающем приказе не открывает");
  const app = fs.readFileSync(path.join(ROOT, "ui/mgrs_app.js"), "utf8");
  const hud = fs.readFileSync(path.join(ROOT, "tests/real_hud_shell_ui.mjs"), "utf8");
  assert(!/state\.activeSoilLabel[^;]*;\s*showMapInfo\(worldPos\);/.test(app), "короткий тап не вызывает showMapInfo");
  assert(app.includes("shouldOpenMapPointPopover({ selectedUnitId: state.selectedUnitId"), "long-press проверяет выбор");
  for (const needle of ["shortTapNoSelectionOpens", "longPressSelectedOpens", "short tap on empty map opened"]) assert(hud.includes(needle), "HUD-проверка: " + needle);
});

// ---------------------------------------------------------------- статика
test("Статика: 0 Math." + "random(, 0 запрещённой аббревиатуры, карта без гексов и WebGL", () => {
  const files = ["ui/mgrs_map_layer.js", "ui/mgrs_app.js", "ui/tactical_panels.js", "ui/tactical_tablet.css", "tests/ux_wave_ui.test.mjs", "tests/real_hud_shell_ui.mjs"];
  const bro = String.fromCharCode(0x411, 0x420, 0x41e);
  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert(!src.includes("Math." + "random("), f + ": Math.random");
    assert(!src.includes(bro), f + ": запрещённая аббревиатура");
  }
  const map = fs.readFileSync(path.join(ROOT, "ui/mgrs_map_layer.js"), "utf8");
  assert(!/hex/i.test(map), "гексы");
  assert(!/webgl|three\.js|getContext\(["']webgl/i.test(map), "WebGL");
  assert(!/orange|#f97316|#fb923c|#f59e0b/i.test(map), "оранжевый");
});

console.log("\n[ux_wave_ui] Итого: " + passed + "/" + (passed + failed) + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);
