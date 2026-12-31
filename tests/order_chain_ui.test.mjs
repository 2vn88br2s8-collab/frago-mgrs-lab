// tests/order_chain_ui.test.mjs — цепочка приказов на карте: спецификации, постановка звеньев,
// будущие маршруты, подсказка манёвра, кнопки «+» / «−», список для вкладки «Приказы».
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as TE from "../src/turn_engine.js";
import { buildEngineeringOrderPayload } from "../src/engineering.js";
import { offsetMeters, distanceMeters, describePosition } from "../src/mgrs.js";
import { generatePlatoon } from "../src/soldier_model.js";
import {
  chainSpecForRadialAction,
  enqueueChainMove,
  enqueueChainAction,
  buildQueuedRoutesForLayer,
  invalidateQueuedRoutesCache,
  formatManeuverPrompt,
  hasCurrentOrder,
  placeChainControls,
  createOrderChainControls,
  buildChainListModel,
  CHAIN_RADIAL_TO_TACTICAL_ACTION,
  CHAIN_RADIAL_TO_MANEUVER_MODE,
} from "../ui/order_chain_ui.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + (e && e.stack || e)); }
}

const ANCHOR = { lat: 50.6025, lon: 30.1895 };

function squad(side, anchor, seed, squadIds) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(anchor).mgrs, seed });
  return p.soldiers.filter((s) => squadIds.includes(s.squadId));
}

function makeState(seed = 42) {
  const far = offsetMeters(ANCHOR, 0, 6000);
  return TE.createGameState({
    seed,
    aiEnabled: false,
    turnDurationMin: 10,
    units: [
      { id: "z1", name: "1-е отделение", side: "zsu", position: { ...ANCHOR }, soldiers: squad("zsu", ANCHOR, seed + 1, ["hq", "sq1"]) },
      { id: "z2", name: "2-е отделение", side: "zsu", position: offsetMeters(ANCHOR, -300, 0), soldiers: squad("zsu", ANCHOR, seed + 3, ["sq2"]) },
      { id: "r1", name: "1-я группа", side: "rf", position: { lat: far.lat, lon: far.lon }, soldiers: squad("rf", far, seed + 2, ["sq2"]) },
    ],
  });
}

const unitOf = (state, id) => state.units.find((u) => u.id === id);

// ------------------------------------------------------------ минимальный DOM-мок
class MockElement {
  constructor(doc, tag) {
    this.ownerDocument = doc;
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.className = "";
    this._text = "";
    this._listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.style = {};
  }
  setAttribute(k, v) { this.attributes[k] = String(v); if (k === "hidden") this.hidden = true; }
  getAttribute(k) { return k in this.attributes ? this.attributes[k] : null; }
  hasAttribute(k) { return k in this.attributes; }
  removeAttribute(k) { delete this.attributes[k]; if (k === "hidden") this.hidden = false; }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  set textContent(v) { this._text = v == null ? "" : String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
  addEventListener(type, fn) { if (!this._listeners.has(type)) this._listeners.set(type, []); this._listeners.get(type).push(fn); }
  removeEventListener(type, fn) { this._listeners.set(type, (this._listeners.get(type) || []).filter((f) => f !== fn)); }
  listenerCount() { let n = 0; for (const a of this._listeners.values()) n += a.length; return n; }
  dispatchEvent(ev) {
    ev.target = ev.target || this;
    ev.stopped = false;
    ev.stopPropagation = () => { ev.stopped = true; };
    ev.preventDefault = ev.preventDefault || (() => {});
    let n = this;
    while (n && !ev.stopped) {
      for (const fn of [...(n._listeners.get(ev.type) || [])]) fn(ev);
      n = n.parentNode;
    }
    return ev;
  }
}

function createDom() {
  const doc = { createElement: (tag) => new MockElement(doc, tag), body: null };
  doc.body = new MockElement(doc, "body");
  const host = new MockElement(doc, "div");
  doc.body.appendChild(host);
  return { doc, host };
}

console.log("\n[Цепочка приказов на карте — order_chain_ui]");

test("1. chainSpecForRadialAction: манёвры, огонь по цели, мгновенные, недоступные; совпадение с таблицами приложения", () => {
  const moves = { maneuver_fast: "fast", maneuver_stealth: "stealth", maneuver_contact: "contact", maneuver_assault: "assault", maneuver_withdraw: "withdraw" };
  const tactical = { maneuver_assault: "assault", maneuver_withdraw: "withdraw", maneuver_contact: "advance_to_contact" };
  for (const [id, mode] of Object.entries(moves)) {
    const s = chainSpecForRadialAction(id);
    assert.equal(s.kind, "move", id);
    assert.equal(s.maneuverMode, mode, id);
    assert.equal(s.payload.type, "move");
    assert.equal(s.payload.maneuverMode, mode);
    assert.equal(s.payload.tacticalAction, tactical[id] ?? null, id + " tacticalAction");
    assert.ok(typeof s.labelRu === "string" && s.labelRu.length > 0);
  }
  const ft = chainSpecForRadialAction("fire_target");
  assert.equal(ft.kind, "fire_target");
  assert.equal(ft.payload.type, "fire");
  assert.equal(ft.payload.tacticalAction, "attack_by_fire");
  for (const id of ["fire_prep", "def_stealth", "def_combat", "def_dig"]) {
    assert.equal(chainSpecForRadialAction(id).kind, "instant", id);
  }
  assert.equal(chainSpecForRadialAction("fire_prep").payload.tacticalAction, "support_by_fire");
  assert.equal(chainSpecForRadialAction("def_stealth").payload.tacticalAction, "ambush");
  assert.equal(chainSpecForRadialAction("def_combat").payload.tacticalAction, "defend");
  assert.equal(chainSpecForRadialAction("def_dig").payload.digIn, true);
  assert.equal(chainSpecForRadialAction("def_dig").payload.type, "dig_in");
  assert.deepEqual(chainSpecForRadialAction("fire_jfs"), {
    kind: "fire_support",
    payload: { type: "fire_support", ammoType: "he", fireMode: "unplanned", task: "suppress", delayTurns: 0 },
    labelRu: "ОВгП",
  });
  assert.deepEqual(chainSpecForRadialAction("fire_smoke"), {
    kind: "smoke",
    payload: { type: "smoke", ammoType: "smoke", fireMode: "unplanned", task: "suppress", delayTurns: 0 },
    labelRu: "Дымовая завеса",
  });
  for (const id of ["def_breach", "unit_front", "unit_split", "unit_info", "unit_cancel", "unknown", undefined]) {
    const s = chainSpecForRadialAction(id);
    assert.equal(s.kind, "unsupported", String(id));
    assert.equal(s.payload, null);
  }
  const minesSpec = chainSpecForRadialAction("def_mines");
  const minesPayload = buildEngineeringOrderPayload({ kind: "mines", layout: "front", mineType: "ap", distanceM: 30 });
  assert.equal(minesSpec.kind, "engineering");
  assert.equal(minesSpec.payload.type, "engineering");
  assert.deepEqual(minesSpec.payload.engineering, minesPayload.engineering);
  assert.equal(minesSpec.labelRu, minesPayload.labelRu);
  // Сверка с таблицами основного приложения (читаем как текст).
  const app = fs.readFileSync(path.join(ROOT, "ui/mgrs_app.js"), "utf8");
  const grab = (name) => {
    const m = new RegExp("const " + name + " = Object\\.freeze\\(\\{([\\s\\S]*?)\\}\\)").exec(app);
    assert.ok(m, "таблица " + name);
    const out = {};
    for (const mm of m[1].matchAll(/(\w+)\s*:\s*"(\w+)"/g)) out[mm[1]] = mm[2];
    return out;
  };
  assert.deepEqual({ ...CHAIN_RADIAL_TO_MANEUVER_MODE }, grab("RADIAL_TO_MANEUVER_MODE"));
  const appTac = grab("RADIAL_TO_TACTICAL_ACTION");
  for (const [k, v] of Object.entries(CHAIN_RADIAL_TO_TACTICAL_ACTION)) assert.equal(appTac[k], v, "tactical " + k);
});

test("2. enqueueChainMove: проверка маршрута и постановка звена с подписью", () => {
  const state = makeState(11);
  const p1 = offsetMeters(ANCHOR, 400, 0);
  const r = enqueueChainMove(state, "z1", "maneuver_contact", p1);
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.reason, null);
  assert.equal(r.entry.chain, true);
  assert.equal(r.entry.labelRu, "Манёвр (Контакт)");
  assert.equal(r.entry.order.type, "move");
  assert.equal(r.entry.order.maneuverMode, "contact");
  assert.equal(r.entry.order.tacticalAction, "advance_to_contact");
  assert.equal(r.entry.order.waypoints.length, 1);
  const plan = TE.planChainedRoute(state, "z1", offsetMeters(p1, 0, 300), "fast");
  assert.equal(plan.found, true);
  const r2 = enqueueChainMove(state, "z1", "maneuver_fast", offsetMeters(p1, 0, 300));
  assert.equal(r2.ok, true, r2.reason);
  assert.equal(r2.entry.trigger.afterId, r.entry.id);
  assert.equal(r2.entry.order.tacticalAction, null);

  const bad = enqueueChainMove(state, "z1", "maneuver_fast", null);
  assert.equal(bad.ok, false);
  assert.equal(bad.entry, null);
  assert.ok(bad.reason);
  const notMove = enqueueChainMove(state, "z1", "def_dig", p1);
  assert.equal(notMove.ok, false);
  const missing = enqueueChainMove(state, "nope", "maneuver_fast", p1);
  assert.equal(missing.ok, false);
  const enemy = enqueueChainMove(state, "r1", "maneuver_fast", p1);
  assert.equal(enemy.ok, false, "отряд противника не получает приказы");
});

test("3. enqueueChainAction: мгновенные звенья и огонь по цели; недоступные отклоняются", () => {
  const state = makeState(12);
  const a = enqueueChainAction(state, "z1", "def_dig");
  assert.equal(a.ok, true, a.reason);
  assert.equal(a.entry.order.type, "dig_in");
  assert.equal(a.entry.order.digIn, true);
  assert.equal(a.entry.order.tacticalAction, "defend");
  const b = enqueueChainAction(state, "z1", "fire_prep");
  assert.equal(b.ok, true, b.reason);
  assert.equal(b.entry.order.tacticalAction, "support_by_fire");
  const c = enqueueChainAction(state, "z1", "def_stealth");
  assert.equal(c.ok, true, c.reason);
  assert.equal(c.entry.order.tacticalAction, "ambush");
  const d = enqueueChainAction(state, "z1", "def_combat");
  assert.equal(d.ok, true, d.reason);
  assert.equal(d.entry.order.tacticalAction, "defend");

  const noTarget = enqueueChainAction(state, "z1", "fire_target", {});
  assert.equal(noTarget.ok, false);
  const friendly = enqueueChainAction(state, "z1", "fire_target", { fireTargetId: "z2" });
  assert.equal(friendly.ok, true, "движок принимает цель; " + friendly.reason);
  assert.equal(friendly.entry.order.type, "fire");
  assert.equal(friendly.entry.order.fireTargetId, "z2");
  assert.equal(friendly.entry.order.tacticalAction, "attack_by_fire");
  const f = enqueueChainAction(state, "z1", "fire_target", "r1");
  assert.equal(f.ok, true, f.reason);
  assert.equal(f.entry.order.fireTargetId, "r1");

  for (const id of ["fire_jfs", "fire_smoke", "def_breach", "unit_cancel", "maneuver_fast"]) {
    const res = enqueueChainAction(state, "z1", id, {});
    assert.equal(res.ok, false, id);
    assert.equal(res.entry, null);
    assert.ok(res.reason);
  }
  // Без подразделения инженерное звено по-прежнему отклоняется.
  const noUnitMines = enqueueChainAction(state, "missing_unit", "def_mines", {});
  assert.equal(noUnitMines.ok, false);
  assert.equal(noUnitMines.entry, null);
  assert.ok(noUnitMines.reason);
  const queued = state.orderQueue.orders.filter((o) => o.unitId === "z1" && o.status === "queued");
  assert.equal(queued.length, 6);
});

test("4. buildQueuedRoutesForLayer: waitTurns от немаршрутных звеньев и от приказа, выданного в этот ход; кэш", () => {
  const state = makeState(13);
  invalidateQueuedRoutesCache();
  const u = unitOf(state, "z1");
  const p1 = offsetMeters(ANCHOR, 500, 0);
  assert.equal(TE.setUnitRoute(state, "z1", [p1], { maneuverMode: "contact" }).ok, true);
  assert.equal(enqueueChainAction(state, "z1", "def_combat").ok, true);
  assert.equal(enqueueChainAction(state, "z1", "def_dig").ok, true);
  const p2 = offsetMeters(p1, 0, 400);
  assert.equal(enqueueChainMove(state, "z1", "maneuver_stealth", p2).ok, true);
  const p3 = offsetMeters(p2, 300, 0);
  assert.equal(enqueueChainMove(state, "z1", "maneuver_fast", p3).ok, true);

  const list = buildQueuedRoutesForLayer(state, "z1");
  assert.equal(list.length, 2);
  assert.equal(list[0].waitTurns, 2, "два немаршрутных звена перед маршрутом");
  assert.equal(list[1].waitTurns, 0);
  assert.ok(list[0].points.length >= 2);
  assert.equal(list[0].maneuverMode, "stealth");
  assert.equal(list[0].labelRu, "Манёвр (Скрытно)");
  assert.equal(list[0].side, "zsu");
  assert.ok(list[0].maneuverRoute && typeof list[0].maneuverRoute === "object");
  assert.ok(Number.isFinite(list[0].etaMinutes));
  const end1 = u.route.waypoints[u.route.waypoints.length - 1];
  assert.ok(distanceMeters(list[0].points[0], end1) < 5, "первое звено стартует от конца текущего маршрута");

  // Кэш: возвращается копия; изменение подписи без смены ключа не видно до сброса кэша.
  list[0].waitTurns = 99;
  assert.equal(buildQueuedRoutesForLayer(state, "z1")[0].waitTurns, 2, "копия из кэша");
  const link = state.orderQueue.orders.find((o) => o.labelRu === "Манёвр (Скрытно)");
  link.labelRu = "Изменено";
  assert.equal(buildQueuedRoutesForLayer(state, "z1")[0].labelRu, "Манёвр (Скрытно)", "результат взят из кэша");
  invalidateQueuedRoutesCache("z1");
  assert.equal(buildQueuedRoutesForLayer(state, "z1")[0].labelRu, "Изменено");

  // Нет текущего маршрута, текущий приказ выдан в этот ход → waitTurns 1 у первого звена.
  const s2 = makeState(14);
  const v = unitOf(s2, "z1");
  assert.equal(TE.setUnitOrder(s2, "z1", { tacticalAction: "defend" }).ok, true);
  assert.equal(v.order.issuedTurn, s2.turn);
  assert.equal(enqueueChainMove(s2, "z1", "maneuver_contact", offsetMeters(ANCHOR, 300, 200)).ok, true);
  const l2 = buildQueuedRoutesForLayer(s2, "z1");
  assert.equal(l2.length, 1);
  assert.equal(l2[0].waitTurns, 1);

  // Нет приказа вовсе → без ожидания.
  const s3 = makeState(15);
  assert.equal(enqueueChainMove(s3, "z1", "maneuver_contact", offsetMeters(ANCHOR, 300, 200)).ok, true);
  assert.equal(buildQueuedRoutesForLayer(s3, "z1")[0].waitTurns, 0);
  assert.deepEqual(buildQueuedRoutesForLayer(s3, "missing"), []);
});

test("5. formatManeuverPrompt: без повтора режима", () => {
  const contact = { id: "maneuver_contact", label: "Контакт", prompt: "Манёвр (До контакта)" };
  assert.equal(formatManeuverPrompt(contact, "Контакт"), "Манёвр (Контакт) — коснитесь карты");
  assert.equal(formatManeuverPrompt(contact, "Контакт", { queued: true }), "Следующий приказ: Манёвр (Контакт) — коснитесь карты");
  assert.equal(formatManeuverPrompt({ prompt: "Манёвр (Быстро / марш)" }, "Быстро"), "Манёвр (Быстро) — коснитесь карты");
  assert.equal(formatManeuverPrompt({ prompt: "Манёвр (Скрытно)" }, "Скрытно", { queued: false }), "Манёвр (Скрытно) — коснитесь карты");
  assert.equal(formatManeuverPrompt({ prompt: "Отход с прикрытием" }, "Отход"), "Отход с прикрытием — коснитесь карты");
  assert.equal(formatManeuverPrompt({ prompt: "Отход с прикрытием" }, "Отход", { queued: true }), "Следующий приказ: Отход с прикрытием — коснитесь карты");
  assert.equal(formatManeuverPrompt(null, "Штурм"), "Манёвр (Штурм) — коснитесь карты");
});

test("6. hasCurrentOrder", () => {
  assert.equal(hasCurrentOrder(null), false);
  assert.equal(hasCurrentOrder({}), false);
  assert.equal(hasCurrentOrder({ route: {} }), true);
  assert.equal(hasCurrentOrder({ tacticalAction: "defend" }), true);
  assert.equal(hasCurrentOrder({ fireTargetId: "r1" }), true);
  assert.equal(hasCurrentOrder({ order: { issuedTurn: 0 } }), true);
  const state = makeState(16);
  assert.equal(hasCurrentOrder(unitOf(state, "z1")), false);
  TE.setUnitRoute(state, "z1", [offsetMeters(ANCHOR, 200, 0)]);
  assert.equal(hasCurrentOrder(unitOf(state, "z1")), true);
});

function rectOf(b) { return { left: b.left, top: b.top, right: b.left + b.width, bottom: b.top + b.height }; }
function hits(a, b) { return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top; }

test("7. placeChainControls: без перекрытий значка и подписи, в пределах 390×844", () => {
  const vp = { width: 390, height: 844 };
  const spots = [
    [195, 420], [20, 20], [372, 30], [15, 830], [380, 835], [195, 12], [8, 420], [385, 420], [200, 836],
  ];
  for (const [x, y] of spots) {
    for (const canRemove of [true, false]) {
      const unitBox = { left: x - 18, top: y - 18, right: x + 18, bottom: y + 18 };
      const labelBox = { left: x - 30, top: y + 18, right: x + 30, bottom: y + 34 };
      const p = placeChainControls({ x, y, unitBox, labelBox, viewport: vp, canRemove });
      const boxes = [p.add, p.remove].filter(Boolean).map(rectOf);
      assert.equal(Boolean(p.remove), canRemove);
      for (const b of boxes) {
        assert.ok(b.left >= 0 && b.top >= 0 && b.right <= 390 && b.bottom <= 844, "в пределах экрана " + JSON.stringify({ x, y, b, p: p.placement }));
        assert.ok(!hits(b, unitBox), "не перекрывает значок " + JSON.stringify({ x, y, placement: p.placement }));
        assert.ok(!hits(b, labelBox), "не перекрывает подпись " + JSON.stringify({ x, y, placement: p.placement }));
        assert.ok(b.right - b.left >= 44 && b.bottom - b.top >= 44, "зона нажатия ≥ 44");
      }
      if (boxes.length === 2) assert.ok(!hits(boxes[0], boxes[1]), "кнопки не перекрывают друг друга");
    }
  }
  const mid = placeChainControls({ x: 195, y: 420, viewport: vp });
  assert.equal(mid.placement, "right");
  const rightEdge = placeChainControls({ x: 380, y: 420, unitBox: { left: 362, top: 402, right: 390, bottom: 438 }, viewport: vp });
  assert.notEqual(rightEdge.placement, "right");
});

test("8. createOrderChainControls: атрибуты, события не уходят в карту, hide/destroy", () => {
  const { doc, host } = createDom();
  let mapHits = 0;
  for (const t of ["pointerdown", "pointerup", "touchstart", "touchend", "click"]) host.addEventListener(t, () => { mapHits++; });
  const calls = [];
  const ctl = createOrderChainControls({ doc, host, onAdd: () => calls.push("add"), onRemove: () => calls.push("remove") });
  assert.equal(host.children.length, 1);
  assert.ok(ctl.el.hasAttribute("data-chain-controls"));
  assert.equal(ctl.el.hidden, true, "скрыты до первого update");
  const add = ctl.el.children.find((c) => c.hasAttribute("data-chain-add"));
  const rem = ctl.el.children.find((c) => c.hasAttribute("data-chain-remove"));
  assert.ok(add && rem);
  assert.equal(add.getAttribute("aria-label"), "Следующий приказ");
  assert.equal(rem.getAttribute("aria-label"), "Отменить последний приказ");
  assert.equal(add.textContent, "+");
  assert.equal(rem.textContent, "−");

  const placed = ctl.update({ x: 195, y: 420, visible: true, canRemove: true, viewport: { width: 390, height: 844 } });
  assert.equal(ctl.el.hidden, false);
  assert.equal(ctl.isVisible(), true);
  assert.equal(ctl.el.style.left, Math.round(placed.group.left) + "px");
  assert.equal(rem.hidden, false);

  for (const t of ["pointerdown", "pointerup", "touchstart", "touchend", "click"]) {
    add.dispatchEvent({ type: t });
    rem.dispatchEvent({ type: t });
  }
  assert.equal(mapHits, 0, "события кнопок не дошли до карты");
  assert.deepEqual(calls, ["add", "remove"]);

  ctl.update({ x: 195, y: 420, visible: true, canRemove: false, viewport: { width: 390, height: 844 } });
  assert.equal(rem.hidden, true, "«−» скрыта, когда отменять нечего");
  ctl.update({ x: 10, y: 10, visible: false, viewport: { width: 390, height: 844 } });
  assert.equal(ctl.el.hidden, true);
  ctl.hide();
  assert.equal(ctl.isVisible(), false);
  ctl.destroy();
  assert.equal(host.children.length, 0);
  assert.equal(ctl.el.listenerCount() + add.listenerCount() + rem.listenerCount(), 0);
});

test("9. buildChainListModel: текущий приказ первым, затем звенья с этапом, подписью и концом", () => {
  const state = makeState(17);
  assert.deepEqual(buildChainListModel(state, "z1"), []);
  const p1 = offsetMeters(ANCHOR, 450, 0);
  TE.setUnitRoute(state, "z1", [p1], { maneuverMode: "contact" });
  const p2 = offsetMeters(p1, 0, 350);
  enqueueChainMove(state, "z1", "maneuver_fast", p2);
  enqueueChainAction(state, "z1", "def_dig");
  enqueueChainAction(state, "z1", "fire_target", { fireTargetId: "r1" });
  const items = buildChainListModel(state, "z1");
  assert.equal(items.length, 4);
  assert.equal(items[0].current, true);
  assert.equal(items[0].stage, 1);
  assert.equal(items[0].kind, "move");
  assert.ok(distanceMeters(items[0].endPoint, p1) < 5);
  assert.ok(Number.isFinite(items[0].etaMinutes));
  assert.deepEqual(items.map((i) => i.stage), [1, 2, 3, 4]);
  assert.equal(items[1].current, false);
  assert.equal(items[1].labelRu, "Манёвр (Быстро)");
  assert.ok(distanceMeters(items[1].endPoint, p2) < 5);
  assert.ok(Number.isFinite(items[1].etaTurns));
  assert.equal(items[2].labelRu, "Окапывание");
  assert.equal(items[2].kind, "action");
  assert.ok(distanceMeters(items[2].endPoint, p2) < 5, "немаршрутное звено — в конечной точке предыдущего");
  assert.equal(items[3].kind, "fire_target");
  assert.equal(items[3].fireTargetId, "r1");
  assert.ok(items.every((i) => typeof i.labelRu === "string"));
  assert.deepEqual(buildChainListModel(state, "missing"), []);

  // Без текущего приказа нумерация начинается с первого звена.
  const s2 = makeState(18);
  enqueueChainAction(s2, "z1", "def_combat");
  const m2 = buildChainListModel(s2, "z1");
  assert.equal(m2.length, 1);
  assert.equal(m2[0].stage, 1);
  assert.equal(m2[0].current, false);
});

test("10. Статика: гигиена трёх новых файлов и правила CSS", () => {
  const files = ["ui/order_chain_ui.js", "ui/order_chain_ui.css", "tests/order_chain_ui.test.mjs"];
  const rnd = "Math." + "random(";
  const badOvt = "О" + "ОВТ";
  const bad = String.fromCharCode(0x411, 0x420, 0x41e);
  const tvd = String.fromCharCode(0x422, 0x412, 0x414);
  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.ok(!src.includes(rnd), f + ": недетерминированный вызов");
    assert.ok(!src.includes(badOvt), f + ": лишняя буква в «ОВТ»");
    assert.ok(!src.includes(bad), f + ": запрещённая аббревиатура");
    assert.ok(!src.includes(tvd), f + ": вместо трёхбуквенной аббревиатуры используйте AO");
    const hx = "h" + "ex";
    assert.ok(!src.toLowerCase().includes(hx), f + ": упоминание сетки старого типа");
    const hg = "ге" + "кс";
    assert.ok(!src.toLowerCase().includes(hg), f + ": упоминание сетки старого типа (рус.)");
    assert.ok(!src.includes("/" + "workspace") && !src.includes("/" + "tmp/"), f + ": локальный путь");
    assert.ok(!/innerHTML\s*=/.test(src) || f.startsWith("tests/"), f + ": innerHTML");
  }
  const css = fs.readFileSync(path.join(ROOT, "ui/order_chain_ui.css"), "utf8");
  for (const rule of ["body.ux-radial-open", "display: none !important", "min-width: 44px", "min-height: 44px", "-webkit-appearance: none", "pointer-events: auto", "box-sizing: border-box"]) {
    assert.ok(css.includes(rule), "CSS: нет правила «" + rule + "»");
  }
});


test("Инженерное звено: def_mines ставится в цепочку, список показывает labelRu инженерного приказа", () => {
  const state = makeState(31);
  const requests = [
    { kind: "mines", layout: "front", mineType: "at", distanceM: 40 },
    { kind: "wire", layout: "flank_left", distanceM: 20 },
  ];
  for (const request of requests) {
    const payload = buildEngineeringOrderPayload(request);
    const res = enqueueChainAction(state, "z1", "def_mines", { engineering: request });
    assert.equal(res.ok, true, res.reason);
    assert.equal(res.entry.order.type, "engineering");
    assert.deepEqual(res.entry.order.engineering, payload.engineering);
    assert.equal(res.entry.labelRu, payload.labelRu);
    const item = buildChainListModel(state, "z1").find((i) => !i.current && i.id === res.entry.id);
    assert.ok(item);
    assert.equal(item.labelRu, payload.labelRu);

    // Три аргумента движка: запись получает общую подпись, интерфейс восстанавливает подпись из запроса.
    const direct = TE.enqueueChainedOrder(state, "z1", payload);
    assert.equal(direct.ok, true, direct.reason);
    const directItem = buildChainListModel(state, "z1").find((i) => !i.current && i.id === direct.entry.id);
    assert.ok(directItem);
    assert.equal(directItem.labelRu, payload.labelRu);
  }
});

console.log("\norder_chain_ui: " + passed + " passed, " + failed + " failed");
if (failed) process.exit(1);
