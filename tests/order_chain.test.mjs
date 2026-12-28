// tests/order_chain.test.mjs — цепочки тактических приказов («следующий приказ») в движке хода.
import assert from "node:assert/strict";
import * as TE from "../src/turn_engine.js";
import * as OQ from "../src/order_queue.js";
import {
  createHistoryStore,
  recordTurnSnapshot,
  exportSaveJson,
  importSaveJson,
  rewindToTurn,
} from "../src/save_history.js";
import { offsetMeters, distanceMeters, describePosition } from "../src/mgrs.js";
import { generatePlatoon } from "../src/soldier_model.js";

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log("  PASS  " + name);
  } catch (e) {
    failed += 1;
    failures.push(name + ": " + (e && e.stack ? e.stack.split("\n").slice(0, 4).join(" | ") : e));
    console.log("  FAIL  " + name + "\n        " + (e && e.message ? e.message : e));
  }
}

const ANCHOR = { lat: 50.6025, lon: 30.1895 };

function squad(side, anchor, seed, squadIds) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(anchor).mgrs, seed });
  return p.soldiers.filter((s) => squadIds.includes(s.squadId));
}

function makeIsolatedState(seed = 42) {
  const far = offsetMeters(ANCHOR, 0, 6000);
  return TE.createGameState({
    seed,
    aiEnabled: false,
    turnDurationMin: 10,
    units: [
      { id: "z1", name: "1-е отделение (ЗСУ)", side: "zsu", position: { ...ANCHOR }, soldiers: squad("zsu", ANCHOR, seed + 1, ["hq", "sq1"]) },
      { id: "r1", name: "1-я группа (РФ)", side: "rf", position: { lat: far.lat, lon: far.lon }, soldiers: squad("rf", far, seed + 2, ["sq2"]) },
    ],
  });
}

function unitById(state, id) {
  return state.units.find((u) => u.id === id);
}

console.log("\n[Цепочки тактических приказов — order_chain]");

// 1. Длинный текущий маршрут + звено цепочки не запускается до прибытия; после прибытия отряд идёт дальше без телепортации
test("длинный текущий маршрут + звено цепочки: ждёт прибытия, затем выдаёт полноценный route и идёт дальше", () => {
  const state = makeIsolatedState(101);
  const p1 = offsetMeters(ANCHOR, 1400, 0);   // ~2+ хода в режиме contact (~10 мин/ход)
  const p2 = offsetMeters(p1, 0, 600);

  const r0 = TE.setUnitRoute(state, "z1", [p1], { maneuverMode: "contact" });
  assert.equal(r0.ok, true, "начальный маршрут задан");
  assert.ok(r0.etaTurns >= 2, "текущий маршрут должен быть многоходовым, получено etaTurns=" + r0.etaTurns);

  const enq = TE.enqueueChainedOrder(state, "z1", { type: "move", waypoints: [p2], maneuverMode: "fast" }, { planned: true });
  assert.equal(enq.ok, true, "звено поставлено: " + enq.reason);
  assert.equal(enq.entry.trigger.type, "after_previous");
  assert.equal(enq.entry.trigger.chain, true);
  assert.equal(enq.entry.chain, true);

  // Ход 0: отряд ещё идёт к p1 — звено НЕ должно сработать.
  TE.resolveTurn(state);
  const u = unitById(state, "z1");
  const qEntryAfterT0 = state.orderQueue.orders.find((o) => o.id === enq.entry.id);
  assert.ok(u.route !== null, "после хода 0 длинный маршрут ещё не завершён");
  assert.equal(qEntryAfterT0.status, "queued", "звено не должно сработать пока текущий маршрут не пройден");

  // Докручиваем до момента, когда звено сработает.
  let firedTurn = null;
  let routeShapeChecked = false;
  let maxStepM = 0;
  for (let i = 0; i < 12; i += 1) {
    const prevPos = { ...u.position };
    TE.resolveTurn(state);
    const moved = distanceMeters(prevPos, u.position);
    if (moved > maxStepM) maxStepM = moved;
    const cur = state.orderQueue.orders.find((o) => o.id === enq.entry.id);
    if (cur.status === "executed" && firedTurn === null) {
      firedTurn = cur.executedTurn;
      assert.ok(firedTurn >= 2, "звено сработало только после прибытия по первому маршруту (ход " + firedTurn + ")");
      if (u.route) {
        assert.ok(Array.isArray(u.route.waypoints) && u.route.waypoints.length === 1, "route.waypoints задан");
        assert.equal(typeof u.route.nextIndex, "number", "route.nextIndex задан");
        assert.equal(typeof u.route.totalM, "number", "route.totalM задан");
        assert.ok(u.route.totalM > 100, "route.totalM > 100");
        assert.ok(u.route.maneuverRoute && Array.isArray(u.route.points), "maneuverRoute и points заданы");
        routeShapeChecked = true;
      }
    }
    if (firedTurn !== null && u.route === null && distanceMeters(u.position, p2) < 35) break;
  }

  assert.notEqual(firedTurn, null, "звено цепочки должно было исполниться");
  assert.ok(distanceMeters(u.position, p2) < 35, "отряд физически пришёл в p2, осталось " + Math.round(distanceMeters(u.position, p2)) + " м");
  assert.ok(maxStepM < 1200, "нет телепортации (макс. шаг за ход " + Math.round(maxStepM) + " м)");
  // Если маршрут p2 был длиннее 1 хода, проверяем форму маршрута. Если прошёл за 1 ход — проверим форму на отдельном длинном звене ниже.
  assert.equal(u.maneuverMode, "fast", "режим манёвра из звена применён");
  void routeShapeChecked;
});

// 2. Три звена подряд (маршрут → немаршрутный приказ → маршрут), не более 1 звена за ход, минимум 1 ход на немаршрутный
test("три звена подряд: маршрут -> окопаться/оборона (>=1 ход) -> маршрут; не более одного звена за ход", () => {
  const state = makeIsolatedState(202);
  const p1 = offsetMeters(ANCHOR, 350, 0);
  const p2 = offsetMeters(p1, 0, 900); // многоходовое звено для проверки полной формы unit.route

  const l1 = TE.enqueueChainedOrder(state, "z1", { type: "move", waypoints: [p1], maneuverMode: "contact" }, { planned: true });
  const l2 = TE.enqueueChainedOrder(state, "z1", { type: "defend", tacticalAction: "defend", digIn: true }, { planned: true });
  const l3 = TE.enqueueChainedOrder(state, "z1", { type: "move", waypoints: [p2], maneuverMode: "stealth" }, { planned: true });

  assert.ok(l1.ok && l2.ok && l3.ok, "все 3 звена поставлены");
  assert.equal(l1.entry.trigger.afterId, null, "первое звено привязано к текущему состоянию");
  assert.equal(l2.entry.trigger.afterId, l1.entry.id, "второе звено привязано к первому");
  assert.equal(l3.entry.trigger.afterId, l2.entry.id, "третье звено привязано ко второму");

  const u = unitById(state, "z1");
  let l2ActionVerified = false;
  let l3RouteVerified = false;
  for (let i = 0; i < 20; i += 1) {
    const beforeExecuted = state.orderQueue.orders.filter((o) => o.unitId === "z1" && o.status === "executed").length;
    TE.resolveTurn(state);
    const afterExecuted = state.orderQueue.orders.filter((o) => o.unitId === "z1" && o.status === "executed").length;
    assert.ok(afterExecuted - beforeExecuted <= 1, "за один ход исполняется не более одного нового звена цепочки");

    const e2cur = state.orderQueue.orders.find((o) => o.id === l2.entry.id);
    const e3 = state.orderQueue.orders.find((o) => o.id === l3.entry.id);
    if (e2cur.status === "executed" && e3.status === "queued" && u.tacticalAction === "defend") l2ActionVerified = true;
    if (e3.status === "executed" && !l3RouteVerified && u.route) {
      assert.ok(Array.isArray(u.route.waypoints) && u.route.waypoints.length === 1);
      assert.equal(u.route.nextIndex, 0);
      assert.equal(u.route.waypointsReached, 0);
      assert.ok(typeof u.route.totalM === "number" && u.route.totalM > 500);
      assert.ok(typeof u.route.remainingM === "number" && u.route.remainingM > 0);
      assert.ok(Array.isArray(u.route.points) && u.route.points.length >= 2);
      assert.ok(u.route.maneuverRoute && typeof u.route.etaTurns === "number");
      assert.equal(u.route.maneuverMode, "stealth");
      l3RouteVerified = true;
    }
    if (e3.status === "executed" && u.route === null && distanceMeters(u.position, p2) < 35) break;
  }

  const e1 = state.orderQueue.orders.find((o) => o.id === l1.entry.id);
  const e2 = state.orderQueue.orders.find((o) => o.id === l2.entry.id);
  const e3 = state.orderQueue.orders.find((o) => o.id === l3.entry.id);
  assert.equal(e1.status, "executed", "звено 1 исполнено");
  assert.equal(e2.status, "executed", "звено 2 исполнено");
  assert.equal(e3.status, "executed", "звено 3 исполнено");
  assert.ok(e2.executedTurn > e1.executedTurn, "звено 2 сработало позже звена 1");
  assert.ok(e3.executedTurn >= e2.executedTurn + 1, "немаршрутное звено 2 отработало минимум 1 ход перед звеном 3");
  assert.equal(l3RouteVerified, true, "для звена 3 проверена полная форма unit.route");
  assert.equal(l2ActionVerified, true, "тактическое действие «defend» из звена 2 применилось на своём ходе");
  assert.ok(distanceMeters(u.position, p2) < 35, "отряд дошёл до конечной точки 3-го звена");
});

// 3. getUnitChainEnd и planChainedRoute (без мутации состояния)
test("getUnitChainEnd и planChainedRoute возвращают корректный конец цепочки и планируют без мутации", () => {
  const state = makeIsolatedState(303);
  const u = unitById(state, "z1");

  // Без маршрута и цепочки -> unit.position
  const end0 = TE.getUnitChainEnd(state, "z1");
  assert.ok(distanceMeters(end0, u.position) < 1, "без маршрута конец цепочки = unit.position");

  // С текущим маршрутом -> конец unit.route
  const p1 = offsetMeters(ANCHOR, 400, 100);
  TE.setUnitRoute(state, "z1", [p1]);
  const end1 = TE.getUnitChainEnd(state, "z1");
  assert.ok(distanceMeters(end1, p1) < 2, "с маршрутом конец цепочки = конец unit.route");

  // Со звеном маршрута + последующим немаршрутным звеном -> конец последнего маршрута в цепочке
  const p2 = offsetMeters(p1, 300, 200);
  TE.enqueueChainedOrder(state, "z1", { type: "move", waypoints: [p2] }, { planned: true });
  TE.enqueueChainedOrder(state, "z1", { type: "dig_in" }, { planned: true });
  const end2 = TE.getUnitChainEnd(state, "z1");
  assert.ok(distanceMeters(end2, p2) < 2, "немаршрутное звено не сбивает конец маршрута цепочки");

  // planChainedRoute от end2 до p3 без мутации state
  const p3 = offsetMeters(p2, 250, -150);
  const beforeSnap = JSON.stringify(TE.serializeGameState(state));
  const planned = TE.planChainedRoute(state, "z1", p3, "stealth");
  const afterSnap = JSON.stringify(TE.serializeGameState(state));

  assert.equal(beforeSnap, afterSnap, "planChainedRoute не мутирует состояние");
  assert.equal(planned.found, true, "маршрут построен: " + planned.reason);
  assert.equal(planned.route.maneuverMode, "stealth");
  assert.ok(planned.route.totalM > 200 && planned.route.totalM < 600, "дистанция от p2 до p3 (~291 м): " + planned.route.totalM);
  assert.ok(distanceMeters(planned.route.points[0], p2) < 30, "маршрут начинается от getUnitChainEnd (p2)");
  assert.ok(distanceMeters(planned.route.waypoints[0], p3) < 2, "маршрут заканчивается в p3");
  assert.equal(TE.getUnitChainEnd(state, "missing_unit"), null, "неизвестное подразделение -> null");
});

// 4. Отклонение нетактических типов и некорректных вызовов
test("enqueueChainedOrder отклоняет нетактические типы (телепортация, расстановка) и вражеские отряды", () => {
  const state = makeIsolatedState(404);
  for (const bad of ["teleport", "deploy", "placement", "reposition", "spawn", "расстановка", "телепорт", "перестановка", "unknown_xyz", ""]) {
    const res = TE.enqueueChainedOrder(state, "z1", { type: bad });
    assert.equal(res.ok, false, "должен отклонить тип: " + bad);
    assert.equal(res.entry, null);
    assert.ok(typeof res.reason === "string" && res.reason.length > 0);
  }
  const noWp = TE.enqueueChainedOrder(state, "z1", { type: "move" });
  assert.equal(noWp.ok, false, "move без waypoints отклоняется");

  const enemy = TE.enqueueChainedOrder(state, "r1", { type: "defend" });
  assert.equal(enemy.ok, false, "приказ вражескому подразделению отклоняется");
});

// 5. cancelLastChainOrder: отмена последнего запланированного звена и очистка текущего приказа
test("cancelLastChainOrder отменяет последнее запланированное звено, а при пустой цепочке снимает текущий приказ", () => {
  const state = makeIsolatedState(505);
  const p1 = offsetMeters(ANCHOR, 500, 0);
  const p2 = offsetMeters(p1, 400, 0);
  const p3 = offsetMeters(p2, 400, 0);

  TE.setUnitRoute(state, "z1", [p1]);
  TE.setUnitOrder(state, "z1", { tacticalAction: "recon" });
  const l1 = TE.enqueueChainedOrder(state, "z1", { type: "move", waypoints: [p2] }, { planned: true });
  const l2 = TE.enqueueChainedOrder(state, "z1", { type: "move", waypoints: [p3] }, { planned: true });
  assert.ok(l1.ok && l2.ok);

  // Отменяем последнее звено (l2)
  const c1 = TE.cancelLastChainOrder(state, "z1");
  assert.equal(c1.ok, true);
  assert.equal(c1.removed, "queued");
  assert.equal(c1.entry.id, l2.entry.id);
  assert.equal(c1.entry.status, "cancelled");
  assert.ok(distanceMeters(TE.getUnitChainEnd(state, "z1"), p2) < 2, "после отмены l2 конец цепочки вернулся к p2");

  // Отменяем l1
  const c2 = TE.cancelLastChainOrder(state, "z1");
  assert.equal(c2.ok, true);
  assert.equal(c2.removed, "queued");
  assert.equal(c2.entry.id, l1.entry.id);

  // Теперь запланированных звеньев нет -> снимается текущий приказ (route + tacticalAction)
  const c3 = TE.cancelLastChainOrder(state, "z1");
  assert.equal(c3.ok, true);
  assert.equal(c3.removed, "current");
  const u = unitById(state, "z1");
  assert.equal(u.route, null, "текущий маршрут снят");
  assert.equal(u.tacticalAction, null, "текущее тактическое действие снято");

  // Отряд остаётся на месте на следующем ходу
  const posBefore = { ...u.position };
  TE.resolveTurn(state);
  assert.ok(distanceMeters(posBefore, u.position) < 0.5, "отряд остался на месте после отмены текущего приказа");

  // Повторный вызов при отсутствии приказов -> removed: null
  const c4 = TE.cancelLastChainOrder(state, "z1");
  assert.equal(c4.ok, true);
  assert.equal(c4.removed, null);
});

// 6. Обратная совместимость старых after_previous без признака цепочки
test("обратная совместимость: старые after_previous без chain работают как раньше", () => {
  const q = OQ.createOrderQueue();
  const a = OQ.enqueueOrder(q, { unitId: "z1", order: { type: "move" }, trigger: { type: "on_turn", turn: 2 } }, { turn: 0 });
  const b = OQ.enqueueOrder(q, { unitId: "z1", order: { type: "dig_in" }, trigger: { type: "after_previous" } }, { turn: 0 });
  assert.ok(a.ok && b.ok);
  assert.equal(b.entry.chain, undefined);
  assert.equal(b.entry.trigger.chain, undefined);

  // Без признака chain оба могут сработать на ходу 2 (chainSameTurn по умолчанию !== false)
  const pop = OQ.popDueOrders(q, 2, { units: [{ id: "z1", route: { waypoints: [ANCHOR] } }] });
  assert.equal(pop.count, 2, "legacy after_previous сохраняет прежнее поведение");
});

// 7. Round-trip сохранения через src/save_history.js
test("round-trip сохранения через save_history.js сохраняет цепочку и продолжает исполнение", () => {
  const state = makeIsolatedState(606);
  const p1 = offsetMeters(ANCHOR, 900, 0);
  const p2 = offsetMeters(p1, 0, 450);

  TE.setUnitRoute(state, "z1", [p1], { maneuverMode: "contact" });
  const l1 = TE.enqueueChainedOrder(state, "z1", { type: "move", waypoints: [p2], maneuverMode: "fast" }, { planned: true });
  assert.ok(l1.ok);

  const hist = createHistoryStore(state);
  TE.resolveTurn(state); // ход 0 (отряд в пути к p1, звено ещё queued)
  recordTurnSnapshot(hist, state, { summary: "после хода 0" });

  const json = exportSaveJson(hist);
  const loadedHist = importSaveJson(json);
  const restored = rewindToTurn(loadedHist, state.turn);

  assert.equal(restored.orderQueue.orders.length, 1);
  assert.equal(restored.orderQueue.orders[0].status, "queued");
  assert.equal(restored.orderQueue.orders[0].chain, true);
  assert.equal(restored.orderQueue.orders[0].trigger.chain, true);

  // Докручиваем обе копии (исходную и восстановленную) и сравниваем результат
  for (let i = 0; i < 8; i += 1) {
    TE.resolveTurn(state);
    TE.resolveTurn(restored);
  }
  const uOrig = unitById(state, "z1");
  const uRest = unitById(restored, "z1");
  assert.equal(uRest.mgrs, uOrig.mgrs, "MGRS после round-trip идентичен");
  assert.ok(distanceMeters(uRest.position, p2) < 35, "восстановленный отряд дошёл до p2");
  assert.equal(restored.orderQueue.orders[0].status, "executed");
  assert.equal(restored.orderQueue.orders[0].executedTurn, state.orderQueue.orders[0].executedTurn);
});

// 8. Детерминизм
test("детерминизм: два запуска с одним seed дают идентичные позиции и ходы исполнения цепочки", () => {
  const run = () => {
    const s = makeIsolatedState(707);
    const p1 = offsetMeters(ANCHOR, 500, 100);
    const p2 = offsetMeters(p1, 200, 350);
    TE.setUnitRoute(s, "z1", [p1], { maneuverMode: "contact" });
    TE.enqueueChainedOrder(s, "z1", { type: "ambush", tacticalAction: "ambush" }, { planned: true });
    TE.enqueueChainedOrder(s, "z1", { type: "move", waypoints: [p2], maneuverMode: "fast" }, { planned: true });
    const trace = [];
    for (let i = 0; i < 8; i += 1) {
      TE.resolveTurn(s);
      const u = unitById(s, "z1");
      trace.push({ turn: s.turn, mgrs: u.mgrs, action: u.tacticalAction, statuses: s.orderQueue.orders.map((o) => [o.id, o.status, o.executedTurn]) });
    }
    return trace;
  };
  assert.deepEqual(run(), run(), "трассы исполнения двух запусков должны совпадать побитово");
});

// 9. getUnitChainPlan: порядок звеньев, бегущая точка, non-route -> route: null, без мутации, копии, после сохранения
test("getUnitChainPlan возвращает [{ entry, route }] без мутации, копии и работает после загрузки сохранения", () => {
  const state = makeIsolatedState(808);
  const p1 = offsetMeters(ANCHOR, 350, 0);
  const p2 = offsetMeters(p1, 250, 200);
  const p3 = offsetMeters(p2, 0, 300);

  TE.setUnitRoute(state, "z1", [p1], { maneuverMode: "contact" });
  const l1 = TE.enqueueChainedOrder(state, "z1", { type: "move", waypoints: [p2], maneuverMode: "fast" }, { planned: true });
  const l2 = TE.enqueueChainedOrder(state, "z1", { type: "dig_in" }, { planned: true });
  const l3 = TE.enqueueChainedOrder(state, "z1", { type: "move", waypoints: [p3], maneuverMode: "stealth" }, { planned: true });
  assert.ok(l1.ok && l2.ok && l3.ok);

  const before = JSON.stringify(TE.serializeGameState(state));
  const plan = TE.getUnitChainPlan(state, "z1");
  const after = JSON.stringify(TE.serializeGameState(state));
  assert.equal(before, after, "getUnitChainPlan не мутирует state");
  assert.equal(plan.length, 3);

  assert.equal(plan[0].entry.id, l1.entry.id);
  assert.ok(plan[0].route && Array.isArray(plan[0].route.points) && plan[0].route.maneuverMode === "fast");
  assert.ok(distanceMeters(plan[0].route.points[0], p1) < 30, "1-е звено стартует от конца текущего unit.route (p1)");
  assert.ok(distanceMeters(plan[0].route.waypoints[0], p2) < 2, "1-е звено ведёт в p2");

  assert.equal(plan[1].entry.id, l2.entry.id);
  assert.equal(plan[1].route, null, "немаршрутное звено имеет route: null");

  assert.equal(plan[2].entry.id, l3.entry.id);
  assert.ok(plan[2].route && plan[2].route.maneuverMode === "stealth");
  assert.ok(distanceMeters(plan[2].route.points[0], p2) < 30, "3-е звено стартует от p2 (немаршрутное звено не сдвигает точку)");
  assert.ok(distanceMeters(plan[2].route.waypoints[0], p3) < 2, "3-е звено ведёт в p3");

  // Возвращаются копии: мутация результата не меняет очередь
  plan[0].entry.status = "cancelled";
  assert.equal(state.orderQueue.orders.find((o) => o.id === l1.entry.id).status, "queued");

  // Работает после round-trip сохранения
  const hist = createHistoryStore(state);
  const restored = rewindToTurn(importSaveJson(exportSaveJson(hist)), state.turn);
  const planRestored = TE.getUnitChainPlan(restored, "z1");
  assert.equal(planRestored.length, 3);
  assert.equal(planRestored[1].route, null);
  assert.ok(distanceMeters(planRestored[2].route.points[0], p2) < 30);
  assert.deepEqual(TE.getUnitChainPlan(state, "missing"), [], "неизвестное подразделение -> []");
});

// 10. Текущий немаршрутный приказ, выданный на этом же ходу, задерживает первое звено даже если afterId указывает на старое исполненное звено
test("текущий немаршрутный приказ на этом ходу (issuedTurn >= t) задерживает звено даже при старом executed afterId", () => {
  const state = makeIsolatedState(809);
  const p1 = offsetMeters(ANCHOR, 300, 0);

  // Старое звено, уже исполненное на ходу 1
  const oldLink = TE.enqueueChainedOrder(state, "z1", { type: "hold" }, { planned: true });
  assert.ok(oldLink.ok);
  TE.resolveTurn(state); // ход 1 -> oldLink исполняется (executedTurn = 1), state.turn становится 2
  assert.equal(state.orderQueue.orders.find((o) => o.id === oldLink.entry.id).status, "executed");

  // На ходу 2 игрок выдаёт новый текущий немаршрутный приказ (defend, issuedTurn = 2) и ставит звено цепочки (afterId = oldLink.id)
  const ord = TE.setUnitOrder(state, "z1", { tacticalAction: "defend" });
  assert.equal(ord.ok, true);
  const nextLink = TE.enqueueChainedOrder(state, "z1", { type: "move", waypoints: [p1], maneuverMode: "fast" }, { planned: true });
  assert.ok(nextLink.ok);
  assert.equal(nextLink.entry.trigger.afterId, oldLink.entry.id);

  // Разрешаем ход 2: текущий defend должен отработать этот ход, nextLink НЕ должен сработать на ходу 2
  TE.resolveTurn(state);
  assert.equal(state.orderQueue.orders.find((o) => o.id === nextLink.entry.id).status, "queued", "звено должно подождать пока отработает текущий приказ хода 2");

  // Разрешаем ход 3: теперь nextLink срабатывает
  TE.resolveTurn(state);
  const st3 = state.orderQueue.orders.find((o) => o.id === nextLink.entry.id);
  assert.equal(st3.status, "executed", "звено срабатывает на следующем ходу");
  assert.equal(st3.executedTurn, 3);
});

// 11. afterId === null и fallback после отменённого afterId не зависят от нецепочечных записей очереди
test("afterId === null и fallback после отменённого afterId игнорируют нецепочечные записи очереди", () => {
  const q = OQ.createOrderQueue();
  // Посторонняя нецепочечная запись в очереди, которая ещё не исполнена (on_turn: 99)
  const unrelated = OQ.enqueueOrder(q, { unitId: "z1", order: { type: "ambush" }, trigger: { type: "on_turn", turn: 99 } }, { turn: 0 });
  assert.ok(unrelated.ok);

  // Первое звено цепочки с afterId: null — не должно блокироваться посторонней записью
  const c1 = OQ.enqueueOrder(q, { unitId: "z1", chain: true, order: { type: "hold" }, trigger: { type: "after_previous", afterId: null, chain: true } }, { turn: 0 });
  assert.ok(c1.ok);
  const pop1 = OQ.popDueOrders(q, 1, { units: [{ id: "z1", route: null }] });
  assert.equal(pop1.count, 1, "afterId: null не зависит от посторонней нецепочечной записи");
  assert.equal(pop1.due[0].id, c1.entry.id);

  // Вторая пара: c2 отменяется, c3 ссылается на c2 (отменён), но перед c2 есть посторонняя неисполненная запись u2 -> fallback смотрит только на chain (c1, executed@1)
  const u2 = OQ.enqueueOrder(q, { unitId: "z1", order: { type: "observe" }, trigger: { type: "on_turn", turn: 99 } }, { turn: 1 });
  const c2 = OQ.enqueueOrder(q, { unitId: "z1", chain: true, order: { type: "defend" }, trigger: { type: "after_previous", afterId: c1.entry.id, chain: true } }, { turn: 1 });
  const c3 = OQ.enqueueOrder(q, { unitId: "z1", chain: true, order: { type: "dig_in" }, trigger: { type: "after_previous", afterId: c2.entry.id, chain: true } }, { turn: 1 });
  assert.ok(u2.ok && c2.ok && c3.ok);
  OQ.cancelQueuedOrder(q, c2.entry.id, { turn: 1 });

  const pop2 = OQ.popDueOrders(q, 2, { units: [{ id: "z1", route: null }] });
  assert.equal(pop2.count, 1, "fallback после отменённого afterId игнорирует нецепочечную запись u2");
  assert.equal(pop2.due[0].id, c3.entry.id);
});

// 12. Связь: проверка при постановке в цепочку, но исполнение заранее полученного звена при последующей потере связи
test("связь: потеря связи блокирует живую постановку звена, но уже принятое звено исполняется локально при потере связи", () => {
  const state = makeIsolatedState(812);
  const p1 = offsetMeters(ANCHOR, 350, 0);
  const p2 = offsetMeters(p1, 300, 0);

  // При потерянной связи живая постановка (planned !== true) отклоняется
  state.commsNetwork = { units: { z1: { status: "lost", reason: "ew" } } };
  const blocked = TE.enqueueChainedOrder(state, "z1", { type: "move", waypoints: [p2] });
  assert.equal(blocked.ok, false, "живая постановка при потере связи отклоняется");

  // При нормальной связи ставим текущий маршрут и живое звено цепочки (planned: false)
  state.commsNetwork = { units: { z1: { status: "connected" } } };
  TE.setUnitRoute(state, "z1", [p1], { maneuverMode: "fast" });
  const liveLink = TE.enqueueChainedOrder(state, "z1", { type: "move", waypoints: [p2], maneuverMode: "fast" });
  assert.equal(liveLink.ok, true, "при наличии связи живое звено принимается");
  assert.equal(liveLink.entry.planned, false);

  // Ход 1: отряд приходит в p1
  TE.resolveTurn(state);
  // Теперь связь потеряна! Принудительно держим связь потерянной на следующем ходу через commsNetwork (и проверяем, что звено не сгорело)
  const u = unitById(state, "z1");
  u.comms = { status: "lost", reason: "ew", implicit: false };
  // Запускаем ходы — даже если comms потеряна, ранее полученное звено цепочки должно реально применить маршрут к p2
  for (let i = 0; i < 6; i += 1) {
    state.commsNetwork = { units: { z1: { status: "lost", reason: "ew" } } };
    TE.resolveTurn(state);
    if (distanceMeters(u.position, p2) < 35) break;
  }
  const ent = state.orderQueue.orders.find((o) => o.id === liveLink.entry.id);
  assert.equal(ent.status, "executed");
  assert.ok(distanceMeters(u.position, p2) < 35, "ранее принятое звено цепочки не сгорело при потере связи и довело отряд до p2");
});

// 13. cancelLastChainOrder сбрасывает fireTargetId и считает назначенный fireTargetId текущим приказом
test("cancelLastChainOrder сбрасывает fireTargetId и считает только fireTargetId текущим приказом", () => {
  const state = makeIsolatedState(813);
  const u = unitById(state, "z1");
  const ft = TE.setUnitFireTarget(state, "z1", "r1");
  assert.equal(ft.ok, true);
  assert.equal(u.fireTargetId, "r1");
  assert.equal(u.route, null);
  assert.equal(u.tacticalAction, null);

  const c1 = TE.cancelLastChainOrder(state, "z1");
  assert.equal(c1.ok, true);
  assert.equal(c1.removed, "current", "наличие fireTargetId считается текущим приказом");
  assert.equal(u.fireTargetId, null, "fireTargetId сброшен");

  const c2 = TE.cancelLastChainOrder(state, "z1");
  assert.equal(c2.ok, true);
  assert.equal(c2.removed, null);
});

// 14. clearUnitChain отменяет все запланированные звенья цепочки, не трогая текущий приказ и нецепочечные записи
test("clearUnitChain отменяет все запланированные звенья, не трогает текущий приказ и нецепочечные записи", () => {
  const state = makeIsolatedState(814);
  const p1 = offsetMeters(ANCHOR, 400, 0);
  const p2 = offsetMeters(p1, 300, 0);

  TE.setUnitRoute(state, "z1", [p1]);
  TE.setUnitOrder(state, "z1", { tacticalAction: "recon" });
  TE.setUnitFireTarget(state, "z1", "r1");

  // Нецепочечная запись в очереди
  const nonChain = OQ.enqueueOrder(state.orderQueue, { unitId: "z1", order: { type: "observe" }, trigger: { type: "on_turn", turn: 10 }, planned: true }, { turn: state.turn });
  // Два звена цепочки
  const l1 = TE.enqueueChainedOrder(state, "z1", { type: "move", waypoints: [p2] }, { planned: true });
  const l2 = TE.enqueueChainedOrder(state, "z1", { type: "dig_in" }, { planned: true });
  assert.ok(nonChain.ok && l1.ok && l2.ok);

  const cleared = TE.clearUnitChain(state, "z1");
  assert.equal(cleared.ok, true);
  assert.equal(cleared.cancelled, 2);

  // Текущий приказ не тронут
  const u = unitById(state, "z1");
  assert.ok(u.route !== null, "текущий маршрут сохранился");
  assert.equal(u.tacticalAction, "recon", "текущее тактическое действие сохранилось");
  assert.equal(u.fireTargetId, "r1", "текущая цель огня сохранилась");

  // Нецепочечная запись не тронута
  assert.equal(state.orderQueue.orders.find((o) => o.id === nonChain.entry.id).status, "queued");
  assert.equal(state.orderQueue.orders.find((o) => o.id === l1.entry.id).status, "cancelled");
  assert.equal(state.orderQueue.orders.find((o) => o.id === l2.entry.id).status, "cancelled");

  // Повторная очистка -> cancelled: 0
  const cleared2 = TE.clearUnitChain(state, "z1");
  assert.equal(cleared2.ok, true);
  assert.equal(cleared2.cancelled, 0);

  // Вражеский юнит -> ok: false
  const bad = TE.clearUnitChain(state, "r1");
  assert.equal(bad.ok, false);
  assert.equal(bad.cancelled, 0);
  assert.ok(typeof bad.reason === "string" && bad.reason.length > 0);
});

console.log("\nИтог: " + passed + " PASS, " + failed + " FAIL");
if (failed > 0) {
  console.error("Провалы:\n" + failures.join("\n"));
  process.exit(1);
}
