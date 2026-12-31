// Задача стороны в режиме «Полигон»: наступление и оборона района задачи.
import { suite, test, assert, summarize } from "./harness.mjs";
import { planAiTurn, applyAiOrders } from "../src/ai_commander.js";
import { createGameState, resolveTurn } from "../src/turn_engine.js";
import { offsetMeters, distanceMeters } from "../src/mgrs.js";
import { createSoldier } from "../src/soldier_model.js";

function anchor() {
  try { return offsetMeters("37UDQ1000010000", 0, 0).mgrs; } catch { return offsetMeters("36UUB0129709498", 0, 0).mgrs; }
}
const BASE = anchor();
const at = (dx, dy) => offsetMeters(BASE, dx, dy).mgrs;

function squad(id, side, pos) {
  return { id, side, position: pos, soldiers: Array.from({ length: 6 }, (_, i) => createSoldier({ side, id: id + "_s" + i, seed: i + 1, position: pos })) };
}

function battle(side, count = 12) {
  const units = [];
  const sign = side === "zsu" ? -1 : 1;
  for (let i = 0; i < count; i++) {
    units.push(squad(side + "_" + i, side, at(sign * 1200, (i - count / 2) * 40)));
  }
  const other = side === "zsu" ? "rf" : "zsu";
  units.push(squad(other + "_hidden", other, at(-sign * 1400, 0)));
  return createGameState({ seed: 3, turn: 1, turnDurationMin: 10, units, playerSide: "zsu" });
}

function task(type, deploySide = "left") {
  return {
    type,
    areaId: "obj_main",
    area: { id: "obj_main", name: "Район задачи", shape: "circle", center: at(0, 0), radiusM: 300 },
    enemySide: null,
    structureId: null,
    deploySide,
  };
}

function goalOf(order) {
  const r = order.route;
  if (r && Array.isArray(r.waypoints) && r.waypoints.length) return r.waypoints[r.waypoints.length - 1];
  if (r && Array.isArray(r.points) && r.points.length) return r.points[r.points.length - 1];
  return null;
}

suite("poligon ai");

for (const side of ["zsu", "rf"]) {
  test("наступление " + side + " выдвигается к району без контакта", () => {
    const s = battle(side);
    const plan = planAiTurn(s, side, { view: { detectedEnemies: [], friendlyUnits: s.units.filter((u) => u.side === side) }, task: task("attack"), ao: null, objectives: [], useDefaultObjectives: false });
    const moving = plan.orders.filter((o) => goalOf(o));
    const holding = plan.orders.filter((o) => !goalOf(o));
    assert(moving.length >= 1 && holding.length >= 1, "перекат и резерв: движутся " + moving.length + ", прикрытие/резерв " + holding.length);
    const center = at(0, 0);
    for (const o of moving) {
      const u = s.units.find((x) => x.id === o.unitId);
      const dBefore = distanceMeters(u.position, center);
      const dGoal = distanceMeters(goalOf(o), center);
      assert(dGoal < dBefore - 50, "скачок приближает к району, было " + Math.round(dBefore) + ", цель " + Math.round(dGoal));
    }
    const goals = new Set(moving.map((o) => { const g = goalOf(o); return Math.round(g.lat * 1e5) + ":" + Math.round(g.lon * 1e5); }));
    assert(goals.size === moving.length, "цели скачков разнесены: " + goals.size + "/" + moving.length);
    assert(plan.orders.every((o) => !o.fireTargetId), "без контакта огня нет");
  });

  test("оборона " + side + " занимает район и не наступает всем батальоном", () => {
    const s = battle(side, 8);
    const own = s.units.filter((u) => u.side === side);
    own.forEach((u, i) => { u.position = at((i - 4) * 30, (i % 3) * 25); });
    const plan = planAiTurn(s, side, { view: { detectedEnemies: [], friendlyUnits: own }, task: task("defense", "right"), ao: null, objectives: [], useDefaultObjectives: false });
    assert(plan.task && plan.task.type === "defense");
    const leaving = plan.orders.filter((o) => {
      const g = goalOf(o);
      return g && distanceMeters(g, at(0, 0)) > 320;
    });
    assert(leaving.length === 0, "оборона не уходит из района: " + leaving.length);
    assert(plan.orders.every((o) => o.role !== "advance"), "нет общего наступления");
  });
}

test("на чужой карте нет запасных точек Гостомеля", () => {
  const s = battle("rf");
  assert(!String(BASE).startsWith("36UUB"), "карта теста не Гостомель: " + BASE);
  const plan = planAiTurn(s, "rf", { view: { detectedEnemies: [], friendlyUnits: s.units.filter((u) => u.side === "rf") }, task: task("attack"), ao: null, objectives: [] });
  for (const o of plan.orders) {
    const g = goalOf(o);
    if (g && g.mgrs) assert(!String(g.mgrs).startsWith("36UUB"), "цель не Гостомель: " + g.mgrs);
  }
  assert(plan.viewSummary.objectiveCount === 0, "цели Гостомеля не попали в представление: " + plan.viewSummary.objectiveCount);
});

test("огонь только по известным контактам", () => {
  const s = battle("zsu", 6);
  const contact = { id: "C-1", contactId: "C-1", contactLevel: "detected", position: at(-1150, 0) };
  const plan = planAiTurn(s, "zsu", { view: { detectedEnemies: [contact], friendlyUnits: s.units.filter((u) => u.side === "zsu") }, task: task("attack") });
  for (const o of plan.orders) {
    if (o.fireTargetId) assert(o.fireTargetId === "C-1", "цель " + o.fireTargetId);
    assert(o.fireTargetId !== "rf_hidden");
  }
  assert(plan.orders.some((o) => o.fireTargetId === "C-1"), "хотя бы один отряд ведёт огонь по контакту в дальности");
});

test("план детерминирован и не меняет состояние", () => {
  const s = battle("rf", 10);
  const before = JSON.stringify(s);
  const opts = { view: { detectedEnemies: [], friendlyUnits: s.units.filter((u) => u.side === "rf") }, task: task("attack") };
  const a = planAiTurn(s, "rf", opts);
  const b = planAiTurn(s, "rf", opts);
  assert(JSON.stringify(a) === JSON.stringify(b));
  assert(JSON.stringify(s) === before, "планирование без побочных эффектов");
});

test("без задачи поведение прежнее", () => {
  const s = battle("rf", 4);
  const a = planAiTurn(s, "rf", { ao: null, objectives: [], useDefaultObjectives: false });
  const b = planAiTurn(s, "rf", { ao: null, objectives: [], useDefaultObjectives: false, task: null });
  assert(JSON.stringify(a) === JSON.stringify(b));
  assert(a.task === undefined);
});

test("приказ наступления сохраняет маршрут на подразделении", () => {
  const s = battle("rf", 4);
  s.playerSide = "zsu";
  const plan = planAiTurn(s, "rf", { view: { detectedEnemies: [], friendlyUnits: s.units.filter((u) => u.side === "rf") }, task: task("attack") });
  const res = applyAiOrders(s, plan);
  assert(res.applied.length > 0, JSON.stringify(res.skipped));
  const moved = s.units.filter((u) => u.side === "rf" && u.route);
  assert(moved.length > 0, "маршрут записан");
});


test("приказы zsu применяются, когда controllers.zsu = ai", () => {
  const s = battle("zsu", 4);
  s.playerSide = "zsu";
  s.controllers = { zsu: "ai", rf: "ai" };
  const plan = planAiTurn(s, "zsu", { view: { detectedEnemies: [], friendlyUnits: s.units.filter((u) => u.side === "zsu") }, task: task("attack") });
  const res = applyAiOrders(s, plan);
  assert(res.applied.length === 4, JSON.stringify(res.skipped));
  assert(s.units.filter((u) => u.side === "zsu" && u.route).length >= 1, "маршрут переката записан");
  const s2 = battle("zsu", 4);
  s2.playerSide = "zsu";
  const plain = planAiTurn(s2, "zsu", { ao: null, objectives: [], useDefaultObjectives: false });
  const res2 = applyAiOrders(s2, plain);
  assert(res2.applied.length === 0, "без задачи подразделения игрока по-прежнему не управляются ИИ");
});

test("обнаруженный контакт C-... разрешается при применении", () => {
  const s = battle("zsu", 4);
  s.controllers = { zsu: "ai", rf: "ai" };
  s.units.push(squad("rf_seen", "rf", at(-1150, 0)));
  s.intel = { contacts: { zsu: { rf_seen: { contactId: "C-1", targetId: "rf_seen", level: "detected" } } } };
  const view = { detectedEnemies: [{ id: "C-1", contactId: "C-1", contactLevel: "detected", position: at(-1150, 0) }], friendlyUnits: s.units.filter((u) => u.side === "zsu") };
  const plan = planAiTurn(s, "zsu", { view, task: task("attack") });
  assert(plan.orders.some((o) => o.fireTargetId === "C-1"), "план использует id контакта из представления");
  const res = applyAiOrders(s, plan);
  assert(res.applied.length === 4, JSON.stringify(res.skipped));
  assert(s.units.some((u) => u.side === "zsu" && u.fireTargetId === "rf_seen"), "контакт разрешён в id подразделения");
  const s3 = battle("zsu", 2);
  s3.controllers = { zsu: "ai" };
  const plan3 = planAiTurn(s3, "zsu", { view: { detectedEnemies: [{ id: "C-9", contactLevel: "detected", position: at(-1150, 0) }], friendlyUnits: s3.units.filter((u) => u.side === "zsu") }, task: task("attack") });
  const res3 = applyAiOrders(s3, plan3);
  assert(res3.applied.length === 2, "нераспознанный контакт не отбрасывает приказ: " + JSON.stringify(res3.skipped));
  assert(s3.units.filter((u) => u.side === "zsu").every((u) => !u.fireTargetId), "цель огня снята");
});

test("несколько ходов: наступающий сближается, маршрут сохраняет maneuverRoute", () => {
  const s = battle("rf", 6);
  const own = () => s.units.filter((u) => u.side === "rf");
  const mean = () => own().reduce((a, u) => a + distanceMeters(u.position, at(0, 0)), 0) / own().length;
  const start = mean();
  let kept = false;
  for (let t = 0; t < 4; t++) {
    const plan = planAiTurn(s, "rf", { view: { detectedEnemies: [], friendlyUnits: own() }, task: task("attack") });
    const before = new Map(own().map((u) => [u.id, u.route?.maneuverRoute ?? null]));
    applyAiOrders(s, plan);
    for (const u of own()) {
      const prev = before.get(u.id);
      if (prev && u.route?.maneuverRoute === prev) kept = true;
      if (prev && u.route?.maneuverRoute && JSON.stringify(u.route.maneuverRoute) === JSON.stringify(prev)) kept = true;
    }
    resolveTurn(s, { runAi: false });
  }
  assert(start - mean() >= 300, "сближение " + Math.round(start - mean()));
  assert(kept, "повторно использованный маршрут сохраняет maneuverRoute");
});

test("места устойчивы после потери одного отряда", () => {
  const s = battle("rf", 10);
  const own = () => s.units.filter((u) => u.side === "rf");
  const plan = planAiTurn(s, "rf", { view: { detectedEnemies: [], friendlyUnits: own() }, task: task("attack") });
  applyAiOrders(s, plan);
  const slots = new Map(own().map((u) => [u.id, JSON.stringify(u.aiTaskSlot)]));
  const goals = new Map(plan.orders.map((o) => [o.unitId, goalOf(o)]));
  s.units = s.units.filter((u) => u.id !== "rf_3");
  const plan2 = planAiTurn(s, "rf", { view: { detectedEnemies: [], friendlyUnits: own() }, task: task("attack") });
  for (const o of plan2.orders) {
    if (!goals.has(o.unitId)) continue;
    const u = s.units.find((x) => x.id === o.unitId);
    assert(JSON.stringify(u.aiTaskSlot) === slots.get(o.unitId), "место сохранено " + o.unitId);
    const prevG = goals.get(o.unitId);
    if (prevG) assert(goalOf(o) && distanceMeters(goalOf(o), prevG) < 1, "цель маршрута прежняя " + o.unitId);
  }
  assert(plan2.orders.length === 9);
});

test("после контакта наступающий не останавливается режимом ожидания", () => {
  const s = battle("rf", 6);
  const own = s.units.filter((u) => u.side === "rf");
  const contact = { id: "C-2", contactId: "C-2", contactLevel: "detected", position: at(0, 0) };
  const plan = planAiTurn(s, "rf", { view: { detectedEnemies: [contact], friendlyUnits: own }, task: task("attack") });
  const moving = plan.orders.filter((o) => goalOf(o));
  assert(moving.length >= 1, "штурмовые подразделения продолжают выдвижение: " + moving.length);
  assert(moving.every((o) => o.maneuverMode !== "contact"), "нет режима с остановкой при контакте");
});

test("обеспечение обороны остаётся в районе и держит своё место", () => {
  const s = battle("zsu", 6);
  const own = s.units.filter((u) => u.side === "zsu");
  own[0].structureRole = "mortar";
  own[0].sectorBearingDeg = 90;
  s.controllers = { zsu: "ai", rf: "ai" };
  const opts = () => ({ view: { detectedEnemies: [], friendlyUnits: own }, task: task("defense") });
  const plan = planAiTurn(s, "zsu", opts());
  const o1 = plan.orders.find((o) => o.unitId === own[0].id);
  assert(o1 && o1.role === "support_rear" && !goalOf(o1), "обеспечение обороны удерживает занятую позицию в тылу");
  applyAiOrders(s, plan);
  for (const u of own.slice(1)) u.position = at(0, 200);
  const o2 = planAiTurn(s, "zsu", opts()).orders.find((o) => o.unitId === own[0].id);
  assert(o2 && o2.role === "support_rear" && !goalOf(o2), "обеспечение обороны не смещается вслед за перемещением других");
});

test("controllers: сторона под ИИ получает приказы и без задачи, сторона человека — нет; без controllers прежнее поведение", () => {
  const plainPlan = (s, side) => planAiTurn(s, side, { ao: null, objectives: [], useDefaultObjectives: false });
  // zsu под ИИ, без задачи, playerSide = zsu и с временной подменой playerSide движком
  for (const ps of ["zsu", "__ai_none__"]) {
    const s = battle("zsu", 4);
    s.playerSide = ps;
    s.controllers = { zsu: "ai", rf: "ai" };
    const res = applyAiOrders(s, plainPlan(s, "zsu"));
    assert(res.applied.length === 4, ps + ": " + JSON.stringify(res.skipped));
  }
  // rf под человеком при controllers — приказы ИИ отклоняются
  const h = battle("rf", 4);
  h.playerSide = "zsu";
  h.controllers = { zsu: "human", rf: "human" };
  const before = JSON.stringify(h.units);
  const rh = applyAiOrders(h, plainPlan(h, "rf"));
  assert(rh.applied.length === 0 && rh.skipped.length === 4, JSON.stringify(rh));
  assert(JSON.stringify(h.units) === before, "подразделения стороны человека не изменены");
  // rf под ИИ, playerSide = rf (человек играет за РФ): приказы применяются
  const r = battle("rf", 4);
  r.playerSide = "rf";
  r.controllers = { zsu: "human", rf: "ai" };
  const rr = applyAiOrders(r, plainPlan(r, "rf"));
  assert(rr.applied.length === 4, JSON.stringify(rr.skipped));
  // без controllers: rf применяется, zsu (игрок) отклоняется
  const d = battle("zsu", 4);
  d.units.push(...battle("rf", 4).units.filter((u) => u.side === "rf"));
  d.playerSide = "zsu";
  const dz = applyAiOrders(d, plainPlan(d, "zsu"));
  assert(dz.applied.length === 0, "без controllers игрок zsu не управляется ИИ");
  const dr = applyAiOrders(d, plainPlan(d, "rf"));
  assert(dr.applied.length === 5, JSON.stringify(dr.skipped));
});

const sum = summarize();
for (const x of sum.results) console.log((x.ok ? "PASS " : "FAIL ") + x.suite + " :: " + x.name + (x.ok ? "" : "\n  " + x.error));
console.log("Итого: " + sum.passed + "/" + sum.total);
process.exit(sum.failed ? 1 : 0);
