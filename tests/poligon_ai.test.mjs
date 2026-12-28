// Задача стороны в режиме «Полигон»: наступление и оборона района задачи.
import { suite, test, assert, summarize } from "./harness.mjs";
import { planAiTurn, applyAiOrders } from "../src/ai_commander.js";
import { createGameState } from "../src/turn_engine.js";
import { offsetMeters, distanceMeters } from "../src/mgrs.js";
import { createSoldier } from "../src/soldier_model.js";

const POKROVSK = "37U DQ 00000 00000";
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
    assert(moving.length >= plan.orders.length * 0.8, "большинство получает маршрут: " + moving.length + "/" + plan.orders.length);
    const center = at(0, 0);
    for (const o of moving) {
      const d = distanceMeters(goalOf(o), center);
      assert(d <= 320, "цель маршрута в районе, d=" + Math.round(d));
    }
    const goals = new Set(moving.map((o) => { const g = goalOf(o); return Math.round(g.lat * 1e5) + ":" + Math.round(g.lon * 1e5); }));
    assert(goals.size >= Math.min(6, moving.length), "места разнесены: " + goals.size);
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
  const plan = planAiTurn(s, "rf", { view: { detectedEnemies: [], friendlyUnits: s.units.filter((u) => u.side === "rf") }, task: task("attack"), ao: null, objectives: [], useDefaultObjectives: false });
  const hostomel = "36UUB";
  for (const o of plan.orders) {
    const g = goalOf(o);
    if (g && g.mgrs) assert(!String(g.mgrs).startsWith(hostomel) || String(BASE).startsWith(hostomel), "цель не Гостомель: " + g.mgrs);
  }
});

test("огонь только по известным контактам", () => {
  const s = battle("zsu", 6);
  const contact = { id: "C-1", unitId: "rf_seen", contactLevel: "detected", position: at(-200, 0) };
  const plan = planAiTurn(s, "zsu", { view: { detectedEnemies: [contact], friendlyUnits: s.units.filter((u) => u.side === "zsu") }, task: task("attack") });
  for (const o of plan.orders) {
    if (o.fireTargetId) assert(o.fireTargetId === "rf_seen" || o.fireTargetId === "C-1", "цель " + o.fireTargetId);
    assert(o.fireTargetId !== "rf_hidden");
  }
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

const sum = summarize();
for (const x of sum.results) console.log((x.ok ? "PASS " : "FAIL ") + x.suite + " :: " + x.name + (x.ok ? "" : "\n  " + x.error));
console.log("Итого: " + sum.passed + "/" + sum.total);
process.exit(sum.failed ? 1 : 0);
