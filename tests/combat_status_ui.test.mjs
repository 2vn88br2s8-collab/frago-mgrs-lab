// Тесты статуса отряда: значок на карте, блок в карточке, итог хода.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as Sym from "../ui/mgrs_symbols_layer.js";
import * as CS from "../ui/combat_status_ui.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed += 1; console.log("PASS  " + name); }
  catch (e) { failed += 1; console.log("FAIL  " + name + "\n      " + (e && e.stack ? e.stack : e)); }
}
function assert(c, msg) { if (!c) throw new Error("ASSERT: " + msg); }
function assertEqual(a, b, msg) { if (a !== b) throw new Error("ASSERT: " + msg + " (got " + JSON.stringify(a) + ", expected " + JSON.stringify(b) + ")"); }

function createMockCtx() {
  const ops = [];
  const state = { fillStyle: null, strokeStyle: null };
  const ctx = new Proxy({}, {
    get(t, k) {
      if (k === "fillStyle") return state.fillStyle;
      if (k === "strokeStyle") return state.strokeStyle;
      if (k === "measureText") return (s) => ({ width: String(s).length * 6 });
      if (k === "createLinearGradient") return () => ({ addColorStop() {} });
      return (...a) => { ops.push({ op: k, args: a, fillStyle: state.fillStyle, strokeStyle: state.strokeStyle }); };
    },
    set(t, k, v) { if (k === "fillStyle" || k === "strokeStyle") state[k] = v; return true; },
  });
  return { ctx, ops };
}
const vp = { zoom: 14, dpr: 1, width: 800, height: 600, worldToScreen: (lat, lon) => ({ x: 400 + (lon - 30.2) * 5000, y: 300 - (lat - 50.6) * 8000 }) };
const texts = (ops) => ops.filter((o) => o.op === "fillText").map((o) => String(o.args[0]));

const status = (over = {}) => ({
  unitId: "u1", suppression: 30, suppressionThreshold: 70, halted: false, haltReasonRu: null,
  fire: { mode: "auto", canFire: true, reason: null, reasonRu: null },
  noAmmo: false, noComms: false, status: null, statusRu: null, ...over,
});

test("Полоска подавления: отметка порога 70 и красный цвет от 70", () => {
  assertEqual(Sym.SUPPRESSION_MARK_RATIO, 0.7, "порог 0.7");
  const a = createMockCtx();
  Sym.renderSymbols(a.ctx, [{ id: "u1", side: "zsu", position: { lat: 50.6, lon: 30.2 }, suppression: 67 }], vp, {});
  const bars = a.ops.filter((o) => o.op === "fillRect" && (o.fillStyle === "#EF4444" || o.fillStyle === "#F59E0B"));
  assert(bars.length >= 1, "полоска нарисована");
  assertEqual(bars[0].fillStyle, "#F59E0B", "67 % — ещё не красный");
  assert(a.ops.some((o) => o.op === "fillRect" && o.fillStyle === "rgba(241, 245, 249, 0.9)"), "риска порога");
  const b = createMockCtx();
  Sym.renderSymbols(b.ctx, [{ id: "u1", side: "zsu", position: { lat: 50.6, lon: 30.2 }, suppression: 72 }], vp, {});
  const bars2 = b.ops.filter((o) => o.op === "fillRect" && (o.fillStyle === "#EF4444" || o.fillStyle === "#F59E0B"));
  assertEqual(bars2[0].fillStyle, "#EF4444", "72 % — красный");
});

test("Значок статуса: один статус у своего подразделения, причина доступна", () => {
  const m = createMockCtx();
  const units = [
    { id: "u1", side: "zsu", position: { lat: 50.6, lon: 30.2 } },
    { id: "e1", side: "rf", position: { lat: 50.604, lon: 30.204 } },
  ];
  const combatStatusByUnitId = {
    u1: status({ halted: true, haltReasonRu: "контакт с противником", status: "halted", statusRu: "остановлен" }),
    e1: status({ unitId: "e1", status: "no_ammo", noAmmo: true }),
  };
  Sym.renderSymbols(m.ctx, units, vp, { combatStatusByUnitId });
  const t = texts(m.ops);
  assert(t.includes("СТОП"), "значок остановки: " + JSON.stringify(t));
  assert(!t.includes("БК"), "статус противника не рисуется");
  const info = Sym.getDrawnUnitCombatStatus("u1");
  assert(info && info.status === "halted", "статус доступен");
  assertEqual(info.haltReasonRu, "контакт с противником", "причина остановки у значка");
  assertEqual(Sym.getDrawnUnitCombatStatus("e1"), null, "у противника нет данных статуса");
});

test("Значок статуса: без статуса ничего не рисуется, Map поддерживается", () => {
  const m = createMockCtx();
  Sym.renderSymbols(m.ctx, [{ id: "u1", side: "zsu", position: { lat: 50.6, lon: 30.2 } }], vp, { combatStatusByUnitId: new Map([["u1", status()]]) });
  assertEqual(Sym.getDrawnUnitCombatStatus("u1"), null, "status null — значка нет");
  const m2 = createMockCtx();
  Sym.renderSymbols(m2.ctx, [{ id: "u2", side: "zsu", position: { lat: 50.6, lon: 30.2 } }], vp, { combatStatusByUnitId: new Map([["u2", status({ status: "no_comms", noComms: true })]]) });
  assert(texts(m2.ops).includes("НЕТ СВЯЗИ"), "нет связи");
  Sym.renderSymbols(m2.ctx, [], vp, {});
  assertEqual(Sym.getDrawnUnitCombatStatus("u2"), null, "после перерисовки без подразделения данные очищены");
});

test("Карточка: два вида, режим огня, причина ROE и причина остановки", () => {
  const s = status({
    halted: true, haltReasonRu: "подавлено огнём — залегло в укрытие",
    fire: { mode: "off", canFire: false, reason: "roe", reasonRu: "ROE «Огонь запрещён»" },
    status: "halted", statusRu: "остановлен",
  });
  const model = CS.buildUnitCombatStatusModel(s);
  const compact = CS.renderUnitCombatStatusHtml(model, "compact");
  const expanded = CS.renderUnitCombatStatusHtml(model, "expanded");
  for (const html of [compact, expanded]) {
    assert(html.includes("Огонь: <b>выключен</b>"), "режим огня");
    assert(html.includes("ROE «Огонь запрещён»"), "причина ROE");
    assert(html.includes("подавлено огнём"), "причина остановки");
    assert(html.includes('data-fire-reason="roe"'), "код причины");
  }
  assert(compact.includes('data-combat-status="compact"') && !compact.includes("Подавление:"), "свёрнутый вид компактный");
  assert(expanded.includes('data-combat-status="expanded"') && expanded.includes("порог 70"), "развёрнутый вид");
  assertEqual(CS.renderUnitCombatStatusHtml(CS.buildUnitCombatStatusModel(null)), "", "без данных пусто");
  const auto = CS.renderUnitCombatStatusHtml(CS.buildUnitCombatStatusModel(status()), "compact");
  assert(auto.includes("Огонь: <b>авто</b>") && !auto.includes("Не ведёт огонь"), "авто без причины");
});

test("Карточка: обёртка вызывает getUnitCombatStatus и экранирует", () => {
  const calls = [];
  const html = CS.renderUnitCombatStatusForCard({ getUnitCombatStatus: (s, id) => { calls.push(id); return status({ fire: { mode: "off", canFire: false, reason: "wra", reasonRu: "<b>WRA</b>" } }); } }, {}, "u1", "expanded");
  assertEqual(calls[0], "u1", "вызов");
  assert(html.includes("&lt;b&gt;WRA&lt;/b&gt;") && !html.includes("<b>WRA"), "экранирование");
});

test("Итог хода: строки своих и противника только из enemy", () => {
  const summary = {
    turn: 4,
    own: [{ unitId: "u1", nameRu: "1-е отделение", haltReasonRu: "контакт", fireReasonRu: null, movedM: 120, ammoSpent: 30, wounded: 1, kia: 0, suppression: 45, textRu: "Вышло к рубежу" }],
    enemy: [{ contactId: "c1", labelRu: "БМП", contactLevel: "classified", bdaRu: "обездвижена", textRu: "Наблюдается" }],
    actualEnemy: [{ unitId: "rf_secret", nameRu: "скрытый" }],
  };
  const html = CS.renderTurnSummaryHtml(CS.buildTurnSummaryModel(summary));
  assert(html.includes("<details") && html.includes("Итог хода 4"), "сворачиваемая панель");
  assert(html.includes('data-turn-unit="u1"') && html.includes("пройдено 120 м"), "строка своего");
  assert(html.includes('data-turn-contact="c1"') && html.includes("обездвижена"), "строка контакта");
  assert(!html.includes("rf_secret"), "Actual противника не показывается");

  const c = { innerHTML: "", querySelector: () => null };
  const calls = [];
  const ctl = CS.mountTurnSummary(c, { buildTurnSummary: (s, r, side) => { calls.push([r, side]); return summary; } }, { state: { playerSide: "zsu" } });
  ctl.update({ turn: 4 });
  assertEqual(calls[0][1], "zsu", "сторона");
  assert(c.innerHTML.includes("1-е отделение"), "панель обновлена");
});

test("Статика: ограничения модулей статуса", () => {
  for (const f of ["ui/combat_status_ui.js", "ui/combat_hud.css", "tests/combat_status_ui.test.mjs"]) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert(!src.includes("Math." + "random("), f + ": без недетерминированного RNG");
    assert(!src.includes(String.fromCharCode(0x411, 0x420, 0x41e)), f + ": запрещённая аббревиатура");
    assert(!/https?:\/\//.test(src), f + ": без внешних адресов");
  }
});


// --- review fixes and march contact reaction ---

function fakeBox() {
  const listeners = {};
  return {
    innerHTML: "",
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
    contains() { return true; },
    clickTarget(el) { for (const fn of listeners.click || []) fn({ target: el, preventDefault() {}, stopPropagation() {} }); },
    listenerCount() { return Object.values(listeners).reduce((a, l) => a + l.length, 0); },
  };
}

test("Значок статуса: читаемые подписи, хит-тест и причина у выбранного", () => {
  const m = createMockCtx();
  const units = [{ id: "u1", side: "zsu", position: { lat: 50.6, lon: 30.2 } }];
  Sym.renderSymbols(m.ctx, units, vp, {
    selectedUnitId: "u1",
    combatStatusByUnitId: { u1: status({ halted: true, haltReasonRu: "контакт с противником", status: "halted", statusRu: "остановлен" }) },
  });
  const t = texts(m.ops);
  assert(t.includes("СТОП"), "подпись остановки");
  assert(t.includes("контакт с противником"), "причина у выбранного: " + JSON.stringify(t));

  let hit = null;
  for (let x = 250; x <= 450 && !hit; x += 2) {
    for (let y = 250; y <= 360 && !hit; y += 2) {
      const h = Sym.hitTestCombatStatus(x, y);
      if (h) hit = h;
    }
  }
  assert(hit && hit.unitId === "u1" && hit.status === "halted", "хит-тест находит значок");
  assertEqual(hit.haltReasonRu, "контакт с противником", "причина в хит-тесте");
  assertEqual(Sym.hitTestCombatStatus(-50, -50), null, "мимо значка");

  const m2 = createMockCtx();
  Sym.renderSymbols(m2.ctx, units, vp, { combatStatusByUnitId: { u1: status({ status: "no_fire", fire: { mode: "off", canFire: false, reason: "roe", reasonRu: "запрет" } }) } });
  const t2 = texts(m2.ops);
  assert(t2.includes("НЕ СТРЕЛЯЕТ"), "читаемая подпись отказа от огня: " + JSON.stringify(t2));
  assert(!t2.includes("ОГ−"), "старая короткая подпись не используется");
  assert(!t2.includes("запрет"), "без выбора причина у значка не рисуется");

  const m3 = createMockCtx();
  Sym.renderSymbols(m3.ctx, units, vp, { combatStatusByUnitId: { u1: status({ status: "no_ammo", noAmmo: true }) } });
  assert(texts(m3.ops).includes("НЕТ БК"), "читаемая подпись нет БК");
});

test("Значок статуса: нет связи не дублируется с бейджем NOCOMM", () => {
  const m = createMockCtx();
  Sym.renderSymbols(m.ctx, [{ id: "u2", side: "zsu", position: { lat: 50.6, lon: 30.2 }, comms: { nocomm: true } }], vp, {
    combatStatusByUnitId: { u2: status({ unitId: "u2", status: "no_comms", noComms: true }) },
  });
  assert(!texts(m.ops).includes("НЕТ СВЯЗИ"), "дубль нет связи не рисуется");
  assert(Sym.getDrawnUnitCombatStatus("u2")?.status === "no_comms", "данные статуса сохранены");

  const m2 = createMockCtx();
  Sym.renderSymbols(m2.ctx, [{ id: "u3", side: "zsu", position: { lat: 50.6, lon: 30.2 } }], vp, {
    combatStatusByUnitId: { u3: status({ unitId: "u3", status: "no_comms", noComms: true }) },
  });
  assert(texts(m2.ops).includes("НЕТ СВЯЗИ"), "без бейджа связи статус показывается");
});

test("Карточка: причина огня только если огонь не ведётся, ROE подписан", () => {
  const firing = CS.renderUnitCombatStatusHtml(CS.buildUnitCombatStatusModel(status({
    fire: { mode: "auto", canFire: true, reason: "roe", reasonRu: "можно" },
  })), "expanded");
  assert(!firing.includes("Не ведёт огонь"), "при canFire причина не показывается");

  const roe = CS.renderUnitCombatStatusHtml(CS.buildUnitCombatStatusModel(status({
    fire: { mode: "off", canFire: false, reason: "roe", reasonRu: "огонь запрещён приказом" },
  })), "expanded");
  assert(roe.includes("Не ведёт огонь: ROE: огонь запрещён приказом"), "ROE подписан: " + roe);

  const already = CS.renderUnitCombatStatusHtml(CS.buildUnitCombatStatusModel(status({
    fire: { mode: "off", canFire: false, reason: "roe", reasonRu: "ROE «Огонь запрещён»" },
  })), "compact");
  assert(already.includes("Не ведёт огонь: ROE «Огонь запрещён»") && !already.includes("ROE: ROE"), "повторной подписи нет");
});

test("Марш: выбор реакции на контакт только когда статус её возвращает", () => {
  const march = CS.buildUnitCombatStatusModel(status({ marchContactReaction: "breakthrough" }));
  assertEqual(march.marchContactReaction, "breakthrough", "значение из статуса");
  const html = CS.renderUnitCombatStatusHtml(march, "expanded");
  assert(html.includes("Прорываться") && html.includes("Вступить в бой"), "оба варианта");
  assert(html.includes('data-march-reaction-set="breakthrough"') && html.includes('aria-pressed="true"'), "выбран прорыв");
  assert(html.includes('data-march-reaction="breakthrough"'), "текущее значение");

  const engage = CS.renderUnitCombatStatusHtml(CS.buildUnitCombatStatusModel(status({ marchContactReaction: "engage" })), "compact");
  assert(/data-march-reaction-set="engage"[^>]*aria-pressed="true"/.test(engage), "выбран бой");

  const none = CS.renderUnitCombatStatusHtml(CS.buildUnitCombatStatusModel(status({ marchContactReaction: null })), "expanded");
  assert(!none.includes("data-march-reaction"), "не марш — выбора нет");
  const missing = CS.renderUnitCombatStatusHtml(CS.buildUnitCombatStatusModel(status()), "expanded");
  assert(!missing.includes("Прорываться"), "без поля выбора нет");
});

test("Марш: подключение карточки передаёт выбор в setMarchContactReaction", () => {
  const state = { units: [{ id: "u1", route: { marchContactReaction: "breakthrough" } }] };
  const calls = [];
  const deps = {
    getState: () => state,
    getUnitCombatStatus: (s, id) => status({ unitId: id, marchContactReaction: s.units[0].route.marchContactReaction }),
    setMarchContactReaction: (s, id, value) => { calls.push([id, value]); s.units[0].route.marchContactReaction = value; return { ok: true }; },
  };
  const c = fakeBox();
  const ctl = CS.mountUnitCombatStatus(c, deps, { unitId: "u1", view: "expanded" });
  assert(c.innerHTML.includes("Прорываться"), "выбор отрисован");
  const btn = {
    getAttribute(name) { return name === "data-march-reaction-set" ? "engage" : (name === "data-march-unit" ? "u1" : null); },
    closest(sel) { return sel === "[data-march-reaction-set]" || sel === "[data-march-unit]" ? btn : null; },
  };
  c.clickTarget(btn);
  assertEqual(calls.length, 1, "один вызов");
  assertEqual(calls[0][0], "u1", "подразделение");
  assertEqual(calls[0][1], "engage", "значение");
  assert(c.innerHTML.includes('data-march-reaction="engage"'), "после смены показан бой");
  ctl.unmount();
  assertEqual(c.listenerCount(), 0, "слушатель снят");
});

test("Повреждения узлов техники показываются только при наличии повреждений или missionKill", () => {
  const okHtml = CS.renderUnitCombatStatusHtml(CS.buildUnitCombatStatusModel(status({
    vehicleComponents: { optics: "ok", weapons: "ok", mobility: "ok", comms: "ok", missionKill: false },
  })), "expanded");
  assert(!okHtml.includes("data-vehicle-components"), "исправная машина не показывает блок узлов");

  const dmgModel = CS.buildUnitCombatStatusModel(status({
    vehicleComponents: { optics: "damaged", weapons: "ok", mobility: "destroyed", comms: "ok", missionKill: true },
  }));
  const dmgHtml = CS.renderUnitCombatStatusHtml(dmgModel, "expanded");
  assert(dmgHtml.includes('data-vehicle-components="1"'), "блок узлов показан");
  assert(dmgHtml.includes("оптика: повреждено"), "оптика");
  assert(dmgHtml.includes("ход: выведено"), "ход");
  assert(dmgHtml.includes("потеря боеспособности"), "missionKill");
  assert(!dmgHtml.includes("вооружение: исправно"), "исправные узлы не загромождают строку");
});

test("Карточка батареи/взвода показывает автосмену, сворачивание и разворачивание", () => {
  const s = status({
    batteryControl: {
      batteryId: "zsu_bty_1",
      nameRu: "Миномётная батарея",
      posture: "stowed",
      postureReadyTurn: null,
      autoDisplace: true,
      displaceMin: 4,
      marchMin: 3,
      emplaceMin: 4,
    },
  });
  const model = CS.buildUnitCombatStatusModel(s);
  const compact = CS.renderUnitCombatStatusHtml(model, "compact");
  const expanded = CS.renderUnitCombatStatusHtml(model, "expanded");
  assert(!compact.includes("data-card-battery"), "компактная карточка не перегружена");
  assert(expanded.includes('data-card-battery="zsu_bty_1"'), "блок батареи в развёрнутой карточке");
  assert(expanded.includes("Автосмена: ВКЛ (4/4 мин)"), "кнопка автосмены с временами");
  assert(expanded.includes("Свернуть (4 мин)"), "кнопка свернуть");
  assert(expanded.includes("Развернуть (4 мин)"), "кнопка развернуть");
  assert(expanded.includes('data-battery-action="relocateBattery"'), "кнопка смены позиции батареи");
  assert(/data-battery-action="stowBattery"[^>]*disabled/.test(expanded), "свёрнутую нельзя свернуть повторно");
});

test("Погрузка/выгрузка юнита: кнопки По машинам и Спешиться", () => {
  const mHtml = CS.renderUnitCombatStatusHtml(CS.buildUnitCombatStatusModel(status({
    mountControl: { hasVehicle: true, dismounted: false, status: "mounted", statusRu: "По машинам", canMount: true, canDismount: true },
  })), "expanded");
  assert(mHtml.includes('data-mount-status="mounted"'), "статус в машине");
  assert(mHtml.includes("По машинам"), "текст статуса");
  assert(mHtml.includes('data-mount-action="dismount"') && mHtml.includes("Спешиться"), "кнопка спешиться");

  const dHtml = CS.renderUnitCombatStatusHtml(CS.buildUnitCombatStatusModel(status({
    mountControl: { hasVehicle: true, dismounted: true, status: "dismounted", statusRu: "Спешились", canMount: true, canDismount: true },
  })), "compact");
  assert(dHtml.includes('data-mount-status="dismounted"'), "статус спешены");
  assert(dHtml.includes('data-mount-action="mount"') && dHtml.includes("По машинам"), "кнопка по машинам");

  const disHtml = CS.renderUnitCombatStatusHtml(CS.buildUnitCombatStatusModel(status({
    mountControl: { hasVehicle: true, dismounted: true, status: "dismounted", statusRu: "Спешились", canMount: false, canDismount: true },
  })), "expanded");
  assert(/data-mount-action="mount"[^>]*disabled/.test(disHtml), "в выведенную машину посадка недоступна");
});

test("Марш: подсказка маршрута показывает выбранную реакцию", () => {
  assertEqual(CS.formatMarchRouteHint("Манёвр (Быстро) — коснитесь карты", "breakthrough"), "Манёвр (Быстро) — коснитесь карты · при контакте: Прорываться", "прорыв");
  assertEqual(CS.formatMarchRouteHint("Манёвр (Быстро) — коснитесь карты", "engage"), "Манёвр (Быстро) — коснитесь карты · при контакте: Вступить в бой", "бой");
  assertEqual(CS.formatMarchRouteHint("Манёвр (Штурм) — коснитесь карты", null), "Манёвр (Штурм) — коснитесь карты", "не марш — текст без изменений");
  const hint = CS.marchRouteHintForUnit({ getUnitCombatStatus: () => status({ marchContactReaction: "engage" }) }, {}, "u1", "Маршрут");
  assertEqual(hint, "Маршрут · при контакте: Вступить в бой", "подсказка из статуса");
  const hint2 = CS.marchRouteHintForUnit({ getUnitCombatStatus: () => status({ marchContactReaction: null }) }, {}, "u1", "Маршрут");
  assertEqual(hint2, "Маршрут", "null не добавляет реакцию");
});


test("Марш: подсказка до маршрута берёт breakthrough по умолчанию для fast", () => {
  const base = "Манёвр (Быстро) — коснитесь карты";
  const none = { getUnitCombatStatus: () => status({ marchContactReaction: null }) };
  assertEqual(CS.marchRouteHintForUnit(none, {}, "u1", base, { maneuverMode: "fast" }), base + " · при контакте: Прорываться", "fast без реакции — прорыв");
  assertEqual(CS.marchRouteHintForUnit(none, {}, "u1", base, { maneuverMode: "contact" }), base, "не fast — без добавления");
  assertEqual(CS.marchRouteHintForUnit(none, {}, "u1", base), base, "без режима — без добавления");
  const engage = { getUnitCombatStatus: () => status({ marchContactReaction: "engage" }) };
  assertEqual(CS.marchRouteHintForUnit(engage, {}, "u1", base, { maneuverMode: "fast" }), base + " · при контакте: Вступить в бой", "заданная реакция важнее значения по умолчанию");
  assertEqual(CS.marchRouteHintForUnit(engage, {}, "u1", base, { maneuverMode: "contact" }), base, "другой режим не показывает реакцию марша");
});

test("Стили: переменные кнопок заданы для блока статуса и итога хода", () => {
  const css = fs.readFileSync(path.join(ROOT, "ui/combat_hud.css"), "utf8");
  const m = /\.chu-status,\s*\.chu-turn-summary\s*\{([^}]*)\}/.exec(css);
  assert(m, "общий блок переменных");
  for (const v of ["--chu-surface", "--chu-border-strong", "--chu-text", "--chu-accent", "--chu-muted"]) {
    assert(m[1].includes(v + ":"), "переменная " + v);
  }
});

console.log("[combat_status_ui] " + passed + "/" + (passed + failed) + " PASS, " + failed + " FAIL");
if (failed) process.exitCode = 1;
