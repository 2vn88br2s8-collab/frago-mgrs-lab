// Тесты модулей HUD боевой модели: доктрина, заявка ОВгП, зоны огня, дым и освещение на карте.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as Doc from "../ui/doctrine_ui.js";
import * as FM from "../ui/fire_mission_ui.js";
import * as Layer from "../ui/mgrs_map_layer.js";
import { resolveEffectiveDoctrine, createDoctrineNode } from "../src/doctrine_roe_wra.js";
import { createFireSupportState, addBattery, requestFireMission, advanceFireSupportTurn } from "../src/fire_support.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed += 1; console.log("PASS  " + name); }
  catch (e) { failed += 1; console.log("FAIL  " + name + "\n      " + (e && e.stack ? e.stack : e)); }
}
function assert(c, msg) { if (!c) throw new Error("ASSERT: " + msg); }
function assertEqual(a, b, msg) { if (a !== b) throw new Error("ASSERT: " + msg + " (got " + JSON.stringify(a) + ", expected " + JSON.stringify(b) + ")"); }

// ---------------------------------------------------------------- заглушка контейнера
function fakeContainer() {
  const listeners = {};
  return {
    innerHTML: "",
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
    contains() { return true; },
    click(dataset) {
      const btn = { dataset, closest() { return btn; } };
      for (const fn of listeners.click || []) fn({ target: btn });
    },
    change(dataset, value) {
      for (const fn of listeners.change || []) fn({ target: { dataset, value } });
    },
    listenerCount() { return Object.values(listeners).reduce((a, l) => a + l.length, 0); },
  };
}

// ---------------------------------------------------------------- доктрина
test("Доктрина: patch из пути поля", () => {
  assertEqual(JSON.stringify(Doc.doctrinePatchFromField("roe", "weapons_hold")), JSON.stringify({ roe: "weapons_hold" }), "скаляр");
  assertEqual(JSON.stringify(Doc.doctrinePatchFromField("wra.atgm.tank.allowed", false)), JSON.stringify({ wra: { atgm: { tank: { allowed: false } } } }), "WRA");
});

test("Доктрина стороны: модель и отрисовка ROE, EMCON, WRA", () => {
  const view = resolveEffectiveDoctrine({ side: createDoctrineNode({ roe: "weapons_hold" }, "side") });
  const m = Doc.buildSideDoctrineModel(view);
  assertEqual(m.scope, "side", "scope");
  assertEqual(m.roe.value, "weapons_hold", "ROE стороны");
  assert(m.roe.options.some((o) => o.id === "weapons_hold" && o.active), "активная кнопка ROE");
  assertEqual(m.emcon.length, 5, "переключатели EMCON");
  assertEqual(m.wra.classes.length, 5, "классы целей WRA");
  const html = Doc.renderSideDoctrineHtml(m);
  assert(html.includes("Доктрина стороны"), "заголовок");
  assert(html.includes('data-doc-roe="weapons_free"'), "кнопки ROE");
  assert(!html.includes("Наследовать"), "у стороны нет наследования");
  assert(!/overflow-x:\s*(auto|scroll)/.test(html), "без горизонтальной прокрутки");
});

test("Доктрина отряда: источник и кнопка наследования", () => {
  const view = resolveEffectiveDoctrine({
    side: createDoctrineNode({ roe: "weapons_free" }, "side"),
    unit: createDoctrineNode({ roe: "weapons_hold" }, "unit"),
  });
  const m = Doc.buildUnitDoctrineModel(view);
  assertEqual(m.roe.sourceLevel, "unit", "источник ROE — отряд");
  assert(m.roe.overridden, "переопределено отрядом");
  const html = Doc.renderUnitDoctrineHtml(m);
  assert(html.includes("источник: отряд"), "подпись источника");
  assert(html.includes('data-doc-clear="roe"'), "кнопка наследования");
});

test("Доктрина: экранирование строк", () => {
  const m = Doc.buildSideDoctrineModel(null, { message: '<img src=x onerror="a">', error: true });
  const html = Doc.renderDoctrineHtml(m);
  assert(!html.includes("<img"), "тег экранирован");
  assert(html.includes("&lt;img"), "экранированная строка");
});

test("Доктрина: подключение вызывает зависимости с patch", () => {
  const calls = [];
  const state = {};
  const deps = {
    getEffectiveUnitDoctrine: (s, id) => { calls.push(["get", id]); return resolveEffectiveDoctrine({ unit: createDoctrineNode({ roe: "weapons_tight" }, "unit") }); },
    setUnitDoctrine: (s, id, patch) => { calls.push(["set", id, patch]); return { ok: true }; },
    clearUnitDoctrine: (s, id, field) => { calls.push(["clear", id, field]); return { ok: true }; },
    setSideDoctrine: (s, side, patch) => { calls.push(["side", side, patch]); return { ok: true }; },
  };
  const c = fakeContainer();
  const ctl = Doc.mountUnitDoctrineSection(c, deps, { state, unitId: "u1" });
  assert(c.innerHTML.includes("Доктрина отряда"), "отрисовано");
  c.click({ docRoe: "weapons_hold" });
  const set = calls.find((x) => x[0] === "set");
  assert(set && set[1] === "u1" && set[2].roe === "weapons_hold", "setUnitDoctrine(state, unitId, patch): " + JSON.stringify(calls));
  c.click({ docEmcon: "radio", docNext: "0" });
  assert(calls.some((x) => x[0] === "set" && x[2].emcon && x[2].emcon.radio === false), "patch EMCON");
  c.click({ docClear: "roe" });
  assert(calls.some((x) => x[0] === "clear" && x[2] === "roe"), "clearUnitDoctrine");
  ctl.destroy();
  assertEqual(c.listenerCount(), 0, "слушатели сняты");

  const c2 = fakeContainer();
  Doc.mountSideDoctrineSection(c2, { ...deps, getSideDoctrine: () => resolveEffectiveDoctrine({}) }, { state, side: "zsu" });
  c2.click({ docPriority: "armor" });
  assert(calls.some((x) => x[0] === "side" && x[1] === "zsu" && x[2].targetingPriority === "armor"), "setSideDoctrine(state, side, patch)");
});

test("Доктрина: отказ движка показывается сообщением", () => {
  const c = fakeContainer();
  Doc.mountSideDoctrineSection(c, { setSideDoctrine: () => ({ ok: false, reasonRu: "Нет связи с КП" }) }, { state: {}, side: "zsu", view: resolveEffectiveDoctrine({}) });
  c.click({ docRoe: "weapons_free" });
  assert(c.innerHTML.includes("Нет связи с КП"), "причина отказа");
});

// ---------------------------------------------------------------- заявка ОВгП
const batteries = [
  { id: "b1", batteryId: "b1", nameRu: "Миномётная батарея", ammo: { he: 10, smoke: 4, illum: 2 }, reachable: true, rangeM: 1200, roundsRemainingThisTurn: 6 },
  { id: "b2", batteryId: "b2", nameRu: "Дальняя батарея", ammo: { he: 10, smoke: 0, illum: 0 }, reachable: false, rangeM: 9000 },
];

test("Заявка ОВгП: модель батарей и выбор", () => {
  const m = FM.buildFireMissionPanelModel({ batteries, draft: { batteryId: "b2" } });
  assertEqual(m.batteries.length, 2, "две батареи");
  assert(m.batteries[1].unavailable && m.batteries[1].reasonRu === "вне досягаемости", "недоступная батарея");
  assert(!m.canSubmit, "недоступная батарея не отправляется");
  const html = FM.renderFireMissionPanelHtml(m);
  assert(html.includes('data-fm-battery="b1"') && html.includes("Плановый огонь"), "батареи и режимы");
});

test("Заявка ОВгП: выбор батареи и режима доходит до preview и submit", () => {
  const calls = [];
  const deps = {
    listFireSupportBatteries: () => batteries,
    previewFireMission: (s, req) => { calls.push(["preview", req]); return { ok: true, reasons: [], fscm: { status: "ok", allowed: true }, firstSalvoTurn: 3 }; },
    submitFireMission: (s, req) => { calls.push(["submit", req]); return { ok: true, missionIds: ["fm_1"] }; },
  };
  const c = fakeContainer();
  const ctl = FM.mountFireMissionPanel(c, deps, { state: {}, side: "zsu", requesterUnitId: "u1", target: { lat: 50.6, lon: 30.19 } });
  assertEqual(ctl.getDraft().batteryId, "b1", "первая доступная батарея выбрана");
  c.click({ fmMode: "planned" });
  c.click({ fmAmmo: "smoke" });
  c.click({ fmDelay: "1" });
  assert(c.innerHTML.includes("Первый залп: ход 3"), "предпросмотр");
  c.click({ fmAction: "submit" });
  const sub = calls.find((x) => x[0] === "submit");
  assert(sub, "submit вызван");
  assertEqual(sub[1].batteryId, "b1", "батарея");
  assertEqual(sub[1].fireMode, "planned", "плановый режим");
  assertEqual(sub[1].ammoType, "smoke", "боеприпас");
  assertEqual(sub[1].delayTurns, 1, "задержка");
  assertEqual(sub[1].requesterUnitId, "u1", "заявитель");
  assert(c.innerHTML.includes("Заявка ОВгП принята"), "сообщение");
});

test("Заявка ОВгП: отказ NFA", () => {
  let submits = 0;
  const deps = {
    listFireSupportBatteries: () => batteries,
    previewFireMission: () => ({ ok: false, reasons: ["Цель в запретной зоне огня"], fscm: { status: "blocked", allowed: false, requiresClearance: false, reason: "Запретная зона огня (NFA)", matchedZones: [{ id: "nfa1", labelRu: "NFA-1" }] } }),
    submitFireMission: () => { submits += 1; return { ok: true }; },
  };
  const c = fakeContainer();
  FM.mountFireMissionPanel(c, deps, { state: {}, side: "zsu", target: { lat: 50.6, lon: 30.19 } });
  assert(c.innerHTML.includes('data-fm="nfaRefusal"'), "показан отказ NFA");
  assert(c.innerHTML.includes("NFA-1"), "название зоны");
  assert(/data-fm-action="submit" disabled/.test(c.innerHTML), "кнопка запроса недоступна");
  assert(!c.innerHTML.includes('data-fm="rfaConfirm"'), "нет подтверждения RFA");
  assertEqual(submits, 0, "без отправки");
});

test("Заявка ОВгП: подтверждение RFA", () => {
  const submits = [];
  const deps = {
    listFireSupportBatteries: () => batteries,
    previewFireMission: (s, req) => (req.clearance?.approved
      ? { ok: true, reasons: [], fscm: { status: "warning", allowed: true, requiresClearance: false } }
      : { ok: false, reasons: [], fscm: { status: "warning", allowed: false, requiresClearance: true, reason: "Зона ограничения огня (RFA)", matchedZones: [] } }),
    submitFireMission: (s, req) => {
      submits.push(req);
      return req.clearance?.approved ? { ok: true, missionIds: ["fm_2"] } : { ok: false, fscm: { status: "warning", requiresClearance: true, reason: "Зона ограничения огня (RFA)" } };
    },
  };
  const c = fakeContainer();
  FM.mountFireMissionPanel(c, deps, { state: {}, side: "zsu", target: { lat: 50.6, lon: 30.19 } });
  assert(c.innerHTML.includes('data-fm="rfaConfirm"'), "показано требование согласования");
  assert(c.innerHTML.includes('data-fm-action="confirmClearance"'), "кнопка согласования");
  c.click({ fmAction: "confirmClearance" });
  assertEqual(submits.length, 1, "одна отправка");
  assertEqual(submits[0].clearance.approved, true, "clearance.approved");
  assert(c.innerHTML.includes("Заявка ОВгП принята"), "после согласования заявка принята");
});

// ---------------------------------------------------------------- зоны огня
test("Зоны огня: модель списка и TOT", () => {
  const fireZones = { zones: { zso_1: { id: "zso_1", nameRu: "ЗСО-1", side: "zsu", type: "zso", triggerMode: "manual", status: "armed", assignedUnits: [{ id: "b1" }] }, nzo_1: { id: "nzo_1", side: "zsu", type: "nzo", triggerMode: "tot", totTurn: 5, status: "armed" } } };
  const m = FM.buildFireZoneSectionModel({ fireZones, side: "zsu", batteries, draft: { triggerMode: "tot", totTurn: 4 } });
  assertEqual(m.zones.length, 2, "две зоны");
  assert(m.zones[0].canTrigger, "ручная зона открывается командой");
  assert(!m.zones[1].canTrigger, "зона TOT не открывается вручную");
  const html = FM.renderFireZoneSectionHtml(m);
  assert(html.includes("TOT ход 5"), "ход TOT в списке");
  assert(html.includes('data-fz-tot="1"'), "поле хода TOT");
  assert(html.includes(">ПЗО<"), "тип ПЗО");
});

test("Зоны огня: создание, пуск, отмена и согласование", () => {
  const calls = [];
  const state = { fireZones: { zones: { zso_1: { id: "zso_1", side: "zsu", type: "zso", triggerMode: "manual", status: "armed" } } } };
  let planAnswer = { ok: true, zoneId: "zso_2", fscm: { status: "ok" } };
  const deps = {
    listFireSupportBatteries: () => batteries,
    planFireZone: (s, spec) => { calls.push(["plan", spec]); return planAnswer; },
    triggerFireZone: (s, id, o) => { calls.push(["trigger", id, o]); return { ok: true }; },
    cancelFireZone: (s, id, o) => { calls.push(["cancel", id, o]); return { ok: true, refundedRounds: 0 }; },
  };
  const c = fakeContainer();
  const ctl = FM.mountFireZoneSection(c, deps, { state, side: "zsu" });
  c.click({ fzType: "pzo" });
  c.click({ fzTriggerMode: "tot" });
  c.change({ fzTot: "1" }, "6");
  c.click({ fzBattery: "b1" });
  ctl.setGeometry({ lines: [[{ lat: 50.6, lon: 30.19 }, { lat: 50.601, lon: 30.19 }, { lat: 50.601, lon: 30.191 }]] });
  c.click({ fzAction: "plan" });
  const plan = calls.find((x) => x[0] === "plan");
  assert(plan, "planFireZone вызван");
  assertEqual(plan[1].type, "pzo", "тип");
  assertEqual(plan[1].triggerMode, "tot", "TOT");
  assertEqual(plan[1].totTurn, 6, "ход TOT");
  assertEqual(plan[1].batteryIds.join(","), "b1", "батареи");
  assertEqual(plan[1].lines.length, 1, "рубежи ПЗО");
  c.click({ fzTrigger: "zso_1" });
  assert(calls.some((x) => x[0] === "trigger" && x[1] === "zso_1" && x[2].side === "zsu"), "triggerFireZone(state, zoneId, { side })");
  c.click({ fzCancel: "zso_1" });
  assert(calls.some((x) => x[0] === "cancel" && x[1] === "zso_1"), "cancelFireZone");

  planAnswer = { ok: false, fscm: { status: "blocked", allowed: false, reason: "Зона пересекает NFA" } };
  ctl.setGeometry({ lines: [[{ lat: 50.6, lon: 30.19 }, { lat: 50.601, lon: 30.19 }, { lat: 50.601, lon: 30.191 }]] });
  c.click({ fzType: "zso" });
  ctl.setGeometry({ vertices: [{ lat: 50.6, lon: 30.19 }, { lat: 50.601, lon: 30.19 }, { lat: 50.601, lon: 30.191 }] });
  c.click({ fzAction: "plan" });
  assert(c.innerHTML.includes('data-fz="nfaRefusal"'), "отказ NFA для зоны");

  planAnswer = { ok: false, fscm: { status: "warning", requiresClearance: true, reason: "RFA" } };
  c.click({ fzAction: "plan" });
  assert(c.innerHTML.includes('data-fz="rfaConfirm"'), "подтверждение RFA для зоны");
  planAnswer = { ok: true, zoneId: "zso_3" };
  c.click({ fzAction: "confirmClearance" });
  const last = calls.filter((x) => x[0] === "plan").pop();
  assertEqual(last[1].clearance.approved, true, "согласование передано");
});

// ---------------------------------------------------------------- карта: дым и освещение
function createMockCanvas(w = 640, h = 480) {
  const ops = [];
  const state = { fillStyle: null, strokeStyle: null };
  const ctx = new Proxy({}, {
    get(t, k) {
      if (k === "fillStyle") return state.fillStyle;
      if (k === "strokeStyle") return state.strokeStyle;
      if (k === "measureText") return (s) => ({ width: String(s).length * 6 });
      if (k === "createLinearGradient") return () => ({ addColorStop() {} });
      if (k === "canvas") return null;
      return (...a) => { ops.push({ op: k, args: a, fillStyle: state.fillStyle, strokeStyle: state.strokeStyle }); };
    },
    set(t, k, v) { if (k === "fillStyle" || k === "strokeStyle") state[k] = v; return true; },
  });
  const canvas = {
    width: 0, height: 0, clientWidth: w, clientHeight: h,
    classList: { add() {}, remove() {} },
    getContext() { return ctx; },
    getBoundingClientRect() { return { left: 0, top: 0, width: w, height: h }; },
    addEventListener() {}, removeEventListener() {},
  };
  return { canvas, ops };
}
const texts = (ops) => ops.filter((o) => o.op === "fillText").map((o) => String(o.args[0]));

function engineSmokeState() {
  const fs = createFireSupportState({ turn: 1 });
  addBattery(fs, { id: "b1", side: "zsu", asset: "mortar_120", position: { lat: 50.598, lon: 30.182 }, ammo: { he: 24, smoke: 12, illum: 4 } });
  const a = requestFireMission(fs, { batteryId: "b1", target: { lat: 50.604, lon: 30.192 }, ammoType: "smoke", salvos: 1 }, []);
  const b = requestFireMission(fs, { batteryId: "b1", target: { lat: 50.606, lon: 30.196 }, ammoType: "illum", salvos: 1 }, []);
  assert(a.ok && b.ok, "заявки приняты: " + (a.reason || "") + (b.reason || ""));
  for (let i = 0; i < 4 && !(fs.smokeScreens.length && fs.illuminationZones.length); i++) advanceFireSupportTurn(fs, [], {});
  return fs;
}

test("Карта: дым из smokeScreens и освещение из illuminationZones движка", () => {
  const fs = engineSmokeState();
  assert(fs.smokeScreens.length > 0, "движок создал smokeScreens");
  assert(fs.illuminationZones.length > 0, "движок создал illuminationZones");
  assertEqual(fs.smokeClouds, undefined, "поля smokeClouds у движка нет");
  const { canvas, ops } = createMockCanvas();
  const layer = Layer.createMgrsMapLayer(canvas, { width: 640, height: 480 });
  layer.render({ units: [], fireSupport: fs });
  const t = texts(ops);
  assert(t.some((x) => x.startsWith("ДЫМ") && !x.includes("заявка")), "дым нарисован: " + JSON.stringify(t));
  assert(t.some((x) => x.startsWith("ОСВЕЩЕНИЕ")), "освещение нарисовано: " + JSON.stringify(t));
  layer.destroy();
});

test("Карта: запасной smokeClouds, remainingTurns и density", () => {
  const { canvas, ops } = createMockCanvas();
  const layer = Layer.createMgrsMapLayer(canvas, { width: 640, height: 480 });
  layer.render({ units: [], fireSupport: { smokeClouds: [{ center: { lat: 50.604, lon: 30.192 }, radiusM: 120, turnsRemaining: 2 }] } });
  assert(texts(ops).includes("ДЫМ · 2 х."), "старый формат: " + JSON.stringify(texts(ops)));
  layer.destroy();

  const m2 = createMockCanvas();
  const l2 = Layer.createMgrsMapLayer(m2.canvas, { width: 640, height: 480 });
  l2.render({ units: [], fireSupport: { smokeScreens: [
    { center: { lat: 50.604, lon: 30.192 }, radiusM: 80, density: 0.9, remainingTurns: 3 },
    { center: { lat: 50.605, lon: 30.193 }, radiusM: 80, density: 0.2, remainingTurns: 0 },
  ] } });
  const t2 = texts(m2.ops).filter((x) => x.startsWith("ДЫМ") && !x.includes("заявка"));
  assertEqual(t2.length, 1, "рассеявшаяся завеса не рисуется");
  assertEqual(t2[0], "ДЫМ · 3 х.", "остаток ходов из remainingTurns");
  const fills = m2.ops.filter((o) => o.op === "fill" && /rgba\(203, 213, 225/.test(String(o.fillStyle)));
  assert(fills.length >= 1, "заливка дыма");
  l2.destroy();

  const m3 = createMockCanvas();
  const l3 = Layer.createMgrsMapLayer(m3.canvas, { width: 640, height: 480 });
  l3.render({ units: [], fireSupport: { smokeScreens: [
    { center: { lat: 50.604, lon: 30.192 }, radiusM: 80, density: 0.2, remainingTurns: 3 },
  ] } });
  const alphaOf = (st) => Number((String(st).match(/,\s*([0-9.]+)\)/) || [])[1]);
  const a1 = alphaOf(fills[0].fillStyle);
  const f3 = m3.ops.find((o) => o.op === "fill" && /rgba\(203, 213, 225/.test(String(o.fillStyle)));
  const a2 = alphaOf(f3.fillStyle);
  assert(a1 > a2, "плотность влияет на прозрачность: " + a1 + " > " + a2);
  l3.destroy();
});

// ---------------------------------------------------------------- статика
test("Статика: ограничения новых модулей и слоя карты", () => {
  const files = ["ui/doctrine_ui.js", "ui/fire_mission_ui.js", "ui/combat_hud.css", "ui/mgrs_map_layer.js", "tests/combat_hud_ui.test.mjs"];
  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert(!src.includes("Math." + "random("), f + ": без недетерминированного RNG");
    assert(!src.includes(String.fromCharCode(0x411, 0x420, 0x41e)), f + ": запрещённая аббревиатура");
    assert(!src.includes("О" + "ОВТ"), f + ": ОВТ");
    assert(!/https?:\/\//.test(src), f + ": без внешних адресов");
  }
  const map = fs.readFileSync(path.join(ROOT, "ui/mgrs_map_layer.js"), "utf8");
  assert(!/hex/i.test(map), "слой карты без гексов");
  assert(!/webgl|three\.js/i.test(map), "слой карты без 3D");
  const css = fs.readFileSync(path.join(ROOT, "ui/combat_hud.css"), "utf8");
  assert(/min-height:\s*44px/.test(css), "цели касания 44 px");
});


test("Доктрина: числовое поле WRA идёт через атрибут с префиксом wra.", () => {
  const view = resolveEffectiveDoctrine({
    side: createDoctrineNode({}, "side"),
    unit: createDoctrineNode({}, "unit"),
  });
  const c = fakeContainer();
  const calls = [];
  Doc.mountUnitDoctrineSection(c, {
    getEffectiveUnitDoctrine: () => view,
    setUnitDoctrine: (s, id, patch) => { calls.push(["set", patch]); return { ok: true }; },
    clearUnitDoctrine: (s, id, field) => { calls.push(["clear", field]); return { ok: true }; },
  }, { state: {}, unitId: "u1" });
  c.click({ docWraOpen: "atgm.tank" });
  const m = /data-doc-wra-num="([^"]+)"/.exec(c.innerHTML);
  assert(m, "поле отрисовано: " + c.innerHTML.slice(0, 200));
  assert(m[1].startsWith("wra."), "префикс wra.: " + m[1]);
  c.change({ docWraNum: m[1] }, "3");
  const set = calls.find((x) => x[0] === "set");
  assert(set && set[1].wra && set[1].wra.atgm && set[1].wra.atgm.tank, "patch с wra: " + JSON.stringify(calls));
  c.change({ docWraNum: m[1] }, "");
  const cleared = calls.find((x) => x[0] === "clear");
  assert(cleared && String(cleared[1]).startsWith("wra."), "очистка с префиксом wra.: " + JSON.stringify(calls));
});

test("Доктрина отряда: Наследовать у WRA, если переопределено любое свойство ячейки", () => {
  const view = resolveEffectiveDoctrine({
    side: createDoctrineNode({}, "side"),
    unit: createDoctrineNode({ wra: { atgm: { tank: { maxSalvoPerTarget: 2 } } } }, "unit"),
  });
  const model = Doc.buildUnitDoctrineModel(view);
  const cell = model.wra.classes.find((c) => c.targetClass === "tank");
  assert(cell && cell.overridden, "ячейка переопределена числовым свойством");
  const html = Doc.renderUnitDoctrineHtml(model);
  assert(html.includes('data-doc-clear="wra.atgm.tank"'), "кнопка наследования ячейки");
});

test("Доктрина стороны: без getSideDoctrine читается state.doctrines", () => {
  const state = { doctrines: { zsu: createDoctrineNode({ roe: "weapons_hold" }, "side") } };
  const c = fakeContainer();
  Doc.mountSideDoctrineSection(c, {
    setSideDoctrine: (s, side, patch) => { s.doctrines[side] = createDoctrineNode({ ...s.doctrines[side], ...patch }, "side"); return { ok: true }; },
  }, { state, side: "zsu" });
  assert(c.innerHTML.includes('data-doc-roe="weapons_hold"') && /data-doc-roe="weapons_hold"[^>]*aria-checked="true"|is-active[^>]*data-doc-roe="weapons_hold"/.test(c.innerHTML) || c.innerHTML.includes("weapons_hold"), "начальное ROE");
  c.click({ docRoe: "weapons_free" });
  assertEqual(state.doctrines.zsu.roe, "weapons_free", "состояние изменено");
  assert(/data-doc-roe="weapons_free"[^>]*(is-active|aria-checked="true")|is-active[^>]*data-doc-roe="weapons_free"/.test(c.innerHTML), "изменение видно: " + c.innerHTML.match(/data-doc-roe="[^"]+"[^>]*/g));
});

test("ОВгП: warning без requiresClearance не требует согласования", () => {
  const c = FM.classifyFscm({ status: "warning", allowed: true, requiresClearance: false, reason: "NFA перекрыта" });
  assertEqual(c.kind, "none", "без согласования");
  const r = FM.classifyFscm({ status: "warning", allowed: false, requiresClearance: true });
  assertEqual(r.kind, "clearance", "с requiresClearance");
});

test("ОВгП: согласование сбрасывается при смене цели и после отправки", () => {
  const submits = [];
  let clearanceNeeded = true;
  const deps = {
    listFireSupportBatteries: () => batteries,
    previewFireMission: (s, req) => (clearanceNeeded && !req.clearance?.approved
      ? { ok: false, reasons: [], fscm: { status: "warning", allowed: false, requiresClearance: true, reason: "RFA" } }
      : { ok: true, reasons: [], fscm: { status: "ok", allowed: true } }),
    submitFireMission: (s, req) => { submits.push(req); return { ok: true, missionIds: ["fm"] }; },
  };
  const c = fakeContainer();
  const ctl = FM.mountFireMissionPanel(c, deps, { state: {}, side: "zsu", target: { lat: 50.6, lon: 30.19 } });
  c.click({ fmAction: "confirmClearance" });
  assertEqual(submits.length, 1, "согласованная отправка");
  assert(!ctl.getDraft().clearance, "после успеха согласование снято");
  ctl.update({ target: { lat: 50.61, lon: 30.2 } });
  assert(!ctl.getDraft().clearance, "смена цели снимает согласование");
  assert(c.innerHTML.includes('data-fm-action="confirmClearance"'), "новая цель снова требует согласования");
});

test("ОВгП: недоступная батарея не согласуется и не отправляется", () => {
  let submits = 0;
  const deps = {
    listFireSupportBatteries: () => batteries,
    previewFireMission: () => ({ ok: false, reasons: [], fscm: { status: "warning", allowed: false, requiresClearance: true, reason: "RFA" } }),
    submitFireMission: () => { submits += 1; return { ok: true }; },
  };
  const c = fakeContainer();
  const ctl = FM.mountFireMissionPanel(c, deps, { state: {}, side: "zsu", target: { lat: 50.6, lon: 30.19 } });
  c.click({ fmBattery: "b2" });
  assert(!c.innerHTML.includes('data-fm-action="confirmClearance"'), "кнопка согласования скрыта");
  const res = ctl.submit(true);
  assert(res && res.ok === false, "submit отказан");
  assertEqual(submits, 0, "движок не вызван");
});

test("ОВгП: сторона берётся у заявителя", () => {
  const sides = [];
  const state = { playerSide: "zsu", units: [{ id: "rf1", side: "rf" }] };
  FM.mountFireMissionPanel(fakeContainer(), {
    listFireSupportBatteries: (s, side) => { sides.push(side); return batteries; },
    previewFireMission: () => ({ ok: true, reasons: [], fscm: { status: "ok" } }),
  }, { state, requesterUnitId: "rf1", target: { lat: 50.6, lon: 30.19 } });
  assertEqual(sides[0], "rf", "сторона заявителя");
});

test("Зоны огня: ПЗО требует три вершины и ход TOT", () => {
  const short = FM.buildFireZoneSectionModel({ draft: { type: "pzo", lines: [[{ lat: 1, lon: 1 }, { lat: 2, lon: 2 }]], triggerMode: "manual" } });
  assert(!short.geometryReady, "две вершины недостаточно");
  const ok = FM.buildFireZoneSectionModel({ draft: { type: "pzo", lines: [[{ lat: 1, lon: 1 }, { lat: 2, lon: 2 }, { lat: 3, lon: 3 }]], triggerMode: "tot", totTurn: null } });
  assert(ok.geometryReady, "три вершины");
  assert(!ok.totReady, "TOT без хода");
  const html = FM.renderFireZoneSectionHtml(ok);
  assert(html.includes("Укажите ход TOT"), "подсказка TOT");
  assert(/data-fz-action="plan" disabled/.test(html), "создание недоступно");
});

test("Карта: setCombatStatuses передаёт статусы в значки", () => {
  const { canvas, ops } = createMockCanvas();
  const layer = Layer.createMgrsMapLayer(canvas, { width: 640, height: 480 });
  const state = { playerSide: "zsu", units: [{ id: "u1", side: "zsu", position: { lat: 50.6025, lon: 30.1895 } }] };
  layer.render(state);
  assert(!texts(ops).includes("СТОП"), "без статусов значка нет");
  layer.setCombatStatuses({ u1: { unitId: "u1", status: "halted", halted: true, haltReasonRu: "контакт", fire: { mode: "auto", canFire: true } } });
  assert(texts(ops).includes("СТОП"), "статус передан: " + JSON.stringify(texts(ops)));
  assert(typeof layer.hitTestCombatStatus === "function", "хит-тест доступен на слое");
  layer.setCombatStatuses(null);
  layer.destroy();
});

test("Стили: поля 16px и индикатор итога хода", () => {
  const css = fs.readFileSync(path.join(ROOT, "ui/combat_hud.css"), "utf8");
  const block = css.slice(css.indexOf(".chu-input {"), css.indexOf(".chu-input {") + 280);
  assert(/font-size:\s*16px/.test(block) && !/font-size:\s*13px/.test(block), "поля 16px: " + block);
  assert(css.includes(".chu-turn-summary > summary::before"), "индикатор раскрытия");
});


test("Карта: подсказка маршрута марша показывает реакцию на контакт", () => {
  const route = { waypoints: [{ lat: 50.6025, lon: 30.1895 }, { lat: 50.606, lon: 30.194 }] };
  const unit = { id: "u1", side: "zsu", position: { lat: 50.6025, lon: 30.1895 }, route };
  const state = { playerSide: "zsu", selectedUnitId: "u1", units: [unit] };
  const pts = route.waypoints;
  const { canvas, ops } = createMockCanvas();
  const layer = Layer.createMgrsMapLayer(canvas, { width: 640, height: 480 });
  layer.render(state);
  layer.setActiveRoute(pts, { side: "zsu", modeLabel: "Быстро", etaLabel: "ETA 4 мин", turnContext: { route, maneuverMode: "fast" } });
  const before = texts(ops).slice();
  assert(!before.some((x) => x.startsWith("При контакте:")), "без статусов строки нет");

  ops.length = 0;
  layer.setCombatStatuses({ u1: { unitId: "u1", marchContactReaction: "engage" } });
  assert(texts(ops).includes("При контакте: Вступить в бой"), "реакция в подсказке: " + JSON.stringify(texts(ops).filter((x) => x.includes("При") || x.includes("Маршрут") || x.includes("Быстро"))));
  assert(texts(ops).some((x) => x.startsWith("Маршрут:")), "строка маршрута сохранена");

  ops.length = 0;
  layer.setCombatStatuses({ u1: { unitId: "u1", marchContactReaction: "breakthrough" } });
  assert(texts(ops).includes("При контакте: Прорываться"), "прорыв");

  ops.length = 0;
  layer.setCombatStatuses({ u1: { unitId: "u1", marchContactReaction: null } });
  const after = texts(ops);
  assert(!after.some((x) => x.startsWith("При контакте:")), "null — прежний вывод");
  assertEqual(JSON.stringify(after.filter((x) => x.startsWith("Маршрут:") || x.startsWith("Быстро"))), JSON.stringify(before.filter((x) => x.startsWith("Маршрут:") || x.startsWith("Быстро"))), "прежние строки бейджа");
  layer.destroy();
});

test("Карта: реакция на контакт только у своего подразделения маршрута", () => {
  const route = { waypoints: [{ lat: 50.6052, lon: 30.1948 }, { lat: 50.606, lon: 30.196 }] };
  const enemy = { id: "e1", side: "rf", position: { lat: 50.6052, lon: 30.1948 }, route };
  const other = { id: "u1", side: "zsu", position: { lat: 50.6025, lon: 30.1895 }, route: { waypoints: [] } };
  const { canvas, ops } = createMockCanvas();
  const layer = Layer.createMgrsMapLayer(canvas, { width: 640, height: 480 });
  layer.render({ playerSide: "zsu", selectedUnitId: "u1", units: [other, enemy] });
  layer.setCombatStatuses({ e1: { unitId: "e1", marchContactReaction: "engage" }, u1: { unitId: "u1", marchContactReaction: "breakthrough" } });
  layer.setActiveRoute(route.waypoints, { side: "rf", turnContext: { route, maneuverMode: "fast" } });
  assert(!texts(ops).some((x) => x.startsWith("При контакте:")), "чужой маршрут и выбранный с другим маршрутом: " + JSON.stringify(texts(ops).filter((x) => x.startsWith("При"))));
  layer.destroy();
});


test("Карта: реакция на контакт не теряется при трёх строках бейджа маршрута", () => {
  const { canvas, ops } = createMockCanvas();
  const layer = Layer.createMgrsMapLayer(canvas, { width: 640, height: 480, zoom: 15 });
  const route = { maneuverMode: "fast" };
  const veh = layer.planRoute({
    start: { lat: 50.6025, lon: 30.1895 },
    goal: { lat: 50.6025, lon: 30.1938 },
    profileId: "bmp2",
    preferCover: true,
    turnContext: { route, maneuverMode: "fast" },
  });
  assert(veh && veh.found, "маршрут найден");
  const unit = { id: "u1", side: "zsu", position: { lat: 50.6025, lon: 30.1895 }, route };
  layer.render({ playerSide: "zsu", selectedUnitId: "u1", units: [unit] });
  const base = texts(ops);
  const badgeLines = base.filter((s) => /^(Маршрут:|Топливо:|Усталость:|набор |укрытие )/.test(s) || s.includes("укрытие "));
  assert(badgeLines.some((s) => s.includes("укрытие")), "третья строка бейджа нарисована: " + JSON.stringify(badgeLines));
  ops.length = 0;
  layer.setCombatStatuses(new Map([["u1", { unitId: "u1", marchContactReaction: "engage" }]]));
  const t = texts(ops);
  assert(t.includes("При контакте: Вступить в бой"), "строка реакции есть при полном бейдже: " + JSON.stringify(t.filter((s) => /Маршрут|Топливо|Усталость|укрытие|набор|При контакте/.test(s))) + " base=" + JSON.stringify(badgeLines));
  for (const s of base.filter((s) => s.startsWith("Маршрут:") || s.startsWith("Топливо:") || s.startsWith("Усталость:"))) {
    assert(t.includes(s), "прежняя строка сохранена: " + s);
  }
  layer.destroy();
});

console.log("[combat_hud_ui] " + passed + "/" + (passed + failed) + " PASS, " + failed + " FAIL");
if (failed) process.exitCode = 1;
