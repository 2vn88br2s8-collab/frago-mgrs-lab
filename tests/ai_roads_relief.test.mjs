// tests/ai_roads_relief.test.mjs — дороги и рельеф боевой местности в маршрутах ИИ.
import fs from "node:fs";
import assertFull from "node:assert/strict";
import { suite, test, assert, summarize } from "./harness.mjs";
import { planAiTurn, applyAiOrders } from "../src/ai_commander.js";
import { createGameState, attachBattleTerrain } from "../src/turn_engine.js";
import { planManeuverRoute } from "../src/maneuver_modes.js";
import { findPath } from "../src/mgrs_pathfinding.js";
import { latLonToUtm, utmToLatLon } from "../src/mgrs.js";
import { createSoldier } from "../src/soldier_model.js";
import { createBattleTerrainEnv } from "../src/battle_terrain_online.js";

const O = latLonToUtm(50.6, 30.2);
function P(e, n) {
  const p = utmToLatLon(O.zone, O.hemisphere ?? "N", O.eastingM + e, O.northingM + n);
  return { lat: p.lat, lon: p.lon };
}
function XY(p) {
  const u = latLonToUtm(p.lat, p.lon, { zone: O.zone });
  return [u.eastingM - O.eastingM, u.northingM - O.northingM];
}
function segDist(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const l = dx * dx + dy * dy;
  const t = l ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}
const START = P(0, 0), GOAL = P(300, 0);
// Синтетическая сетка дорог: основная дорога проходит в 30 м к северу от прямой, поперечные дороги пересекают её.
const detour = [
  [[-20, 30], [320, 30]],
  [[160, -80], [160, 100]],
  [[-80, -80], [-80, 100]],
];
const openRoad = [
  [[-20, 0], [320, 0]],
  [[150, -70], [150, -10]],
];
function roadData(grid) {
  return grid.map((line) => ({ points: line.map(([e, n]) => P(e, n)), surface: "asphalt", widthM: 8 }));
}
function terrain(grid = detour) {
  return createBattleTerrainEnv({
    bbox: { latMin: 50.5, latMax: 50.7, lonMin: 30.1, lonMax: 30.3 },
    roads: { source: "snapshot", roadSegments: roadData(grid) },
  });
}
function flatEnv(grid = detour) {
  const be = terrain(grid);
  return { elevationAt: () => 100, roadSegments: be.roadSegments };
}
function fraction(points, grid, width = 4.5) {
  let total = 0, on = 0;
  for (let i = 1; i < points.length; i++) {
    const a = XY(points[i - 1]), b = XY(points[i]);
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const n = Math.max(1, Math.ceil(l / 2));
    for (let k = 0; k < n; k++) {
      const t = (k + 0.5) / n;
      const p = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      total += l / n;
      if (grid.some((line) => segDist(p, line[0], line[1]) <= width)) on += l / n;
    }
  }
  return total ? on / total : 0;
}

function makeState(aoEast = 6000) {
  const ids = ["rf_v1", "rf_v2"];
  const units = ids.map((id, i) => {
    const pos = P(0, -i * 4);
    return {
      id, side: "rf", kind: "vehicle", role: "vehicle", vehicleProfileId: "btr80",
      position: pos,
      soldiers: [createSoldier({ side: "rf", id: id + "_s", seed: i + 1, position: pos })],
    };
  });
  const hidden = P(aoEast, 0);
  units.push({
    id: "zsu_hidden", side: "zsu", position: hidden,
    soldiers: [createSoldier({ side: "zsu", id: "zsu_hidden_s", seed: 9, position: hidden })],
  });
  const s = createGameState({ seed: 3, turn: 1, turnDurationMin: 10, units, playerSide: "zsu", ground: "dry" });
  s.controllers = { rf: "ai" };
  s.scene = { ...(s.scene || {}), soilAt: () => 0.8 };
  return s;
}
const task = (type, aoEast) => ({ type, areaId: "ao", area: { id: "ao", name: "AO", center: P(aoEast, 0), radiusM: 200 } });
function plan(s, type = "attack", aoEast = 6000, contacts = []) {
  return planAiTurn(s, "rf", {
    task: task(type, aoEast),
    ao: { center: P(0, 0), radiusM: 20000 },
    view: { detectedEnemies: contacts, friendlyUnits: s.units.filter((u) => u.side === "rf") },
    useDefaultObjectives: false,
    objectives: [],
  });
}
const routeHints = (pl) => pl.orders.filter((o) => o.route).map((o) => [o.unitId, o.route.preferRoads ?? null, o.route.avoidRoads ?? null]);

// Та же передача маршрута, что в фазе движения: цель из приказа ИИ, путь строится один раз.
function movementRoute(s, order, goal = GOAL) {
  const u = s.units.find((x) => x.id === order.unitId);
  const r = { ...order.route, waypoints: [goal], taskGoal: goal };
  return planManeuverRoute({ ...u, route: r }, goal, order.maneuverMode ?? "contact", {
    ...(s.scene || {}), ...(s.maneuverEnv || {}),
  });
}

suite("ai roads relief");

test("колонна техники идёт по синтетической сетке дорог и прибывает раньше", () => {
  const s = makeState();
  s.maneuverEnv = { roadSegments: terrain().roadSegments };
  const pl = plan(s);
  const moved = pl.orders.filter((o) => o.route);
  assert(moved.length > 0, "есть маршруты: " + JSON.stringify(pl.orders.map((o) => [o.unitId, o.role, o.reason])));
  for (const o of moved) {
    assert(o.route.preferRoads === true && o.route.avoidRoads === false, "подсказка дорог " + JSON.stringify(routeHints(pl)));
    assert(Array.isArray(o.route.points) && o.route.points.length === 0 && !o.route.maneuverRoute, "ИИ выдаёт только цель");
  }
  const applied = applyAiOrders(s, pl);
  assert(applied.applied.length > 0, JSON.stringify(applied));
  for (const o of moved) {
    const u = s.units.find((x) => x.id === o.unitId);
    assert(u.route?.preferRoads === true, "подсказка сохранена на подразделении");
    const road = movementRoute(s, o);
    // Сравнение с прямым маршрутом без предпочтения дорог.
    const directHint = { waypoints: [GOAL], preferRoads: false, avoidRoads: false };
    const direct = planManeuverRoute({ ...u, route: directHint }, GOAL, o.maneuverMode ?? "contact", {
      ...(s.scene || {}), ...s.maneuverEnv,
    });
    assert(road.found && direct.found, "маршруты найдены");
    const f = fraction(road.points, detour);
    assert(f > 0.65, "маршрут следует дороге: " + f.toFixed(2) + " " + JSON.stringify(road.points.map(XY)));
    assert(road.etaSec < direct.etaSec, "по дороге раньше: " + road.etaSec.toFixed(1) + " < " + direct.etaSec.toFixed(1));
  }
});

test("обороняющаяся техника использует дороги при перегруппировке; явный план ИИ тоже следует дороге", () => {
  const s = makeState(1000);
  const env = flatEnv();
  // Рельеф без крутых склонов; проверяем сам вызов ИИ.
  delete env.elevationAt;
  s.maneuverEnv = env;
  const pl = planAiTurn(s, "rf", {
    view: { detectedEnemies: [], friendlyUnits: s.units.filter((u) => u.side === "rf") },
    task: task("defense", 1000), useDefaultObjectives: false,
  });
  for (const o of pl.orders.filter((x) => x.route)) {
    assert(o.route.preferRoads === true, "оборона перегруппировывается по дорогам");
  }
  const far = makeState();
  far.maneuverEnv = env;
  far.sideTasks = { rf: { type: "defense" } };
  const farPlan = planAiTurn(far, "rf", {
    ao: null,
    objectives: [{ id: "goal", center: GOAL, radiusM: 20 }],
    view: { detectedEnemies: [], friendlyUnits: far.units.filter((u) => u.side === "rf") },
  });
  const explicit = farPlan.orders.filter((o) => o.route && o.route.points?.length);
  assert(explicit.length > 0, "общий планировщик выдал маршрут: " + JSON.stringify(farPlan.orders.map((o) => [o.role, o.reason])));
  for (const o of explicit) {
    assert(o.route.preferRoads === true, "явный маршрут ИИ предпочитает дороги");
    assert(fraction(o.route.points, detour) > 0.55, "явный маршрут по дороге: " + JSON.stringify(o.route.points.map(XY)));
  }
});

test("у AO наступающий не идёт колонной по открытой дороге, а использует укрытие", () => {
  const s = makeState(1800);
  s.maneuverEnv = flatEnv(openRoad);
  s.scene.coverAreas = [{ polygon: [P(-10, 12), P(310, 12), P(310, 48), P(-10, 48)] }];
  const pl = plan(s, "attack", 1800);
  const moved = pl.orders.filter((o) => o.route);
  assert(moved.length > 0, "есть маршруты");
  for (const o of moved) assert(o.route.avoidRoads === true && o.route.preferRoads === false, JSON.stringify(routeHints(pl)));
  for (const o of moved.slice(0, 1)) {
    const r = movementRoute(s, o, GOAL);
    assert(r.found, "маршрут найден");
    assert(fraction(r.points, openRoad) < 0.4, "наступающий избегает открытой дороги: " + JSON.stringify(r.points.map(XY)));
    let coveredLen = 0, totalLen = 0;
    for (let i = 1; i < r.points.length; i++) {
      const a = XY(r.points[i - 1]), b = XY(r.points[i]);
      const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const n = Math.max(1, Math.ceil(l));
      for (let k = 0; k < n; k++) {
        const t = (k + 0.5) / n;
        const x = a[0] + (b[0] - a[0]) * t, y = a[1] + (b[1] - a[1]) * t;
        totalLen += l / n;
        if (x >= -10 && x <= 310 && y >= 12 - 0.01 && y <= 48 + 0.01) coveredLen += l / n;
      }
    }
    const covered = coveredLen / totalLen;
    assert(covered > 0.5, "использует укрытие: " + covered + " " + JSON.stringify(r.points.map(XY)));
  }
});

test("только Known противник включает избегание дорог; переход к зоне контакта сбрасывает старый путь", () => {
  const s = makeState();
  s.maneuverEnv = { roadSegments: terrain(openRoad).roadSegments };
  const hiddenNear = makeState();
  hiddenNear.maneuverEnv = s.maneuverEnv;
  hiddenNear.units.find((u) => u.side === "zsu").position = P(500, 500);
  const far = plan(s);
  const hidden = plan(hiddenNear);
  assert(hidden.orders.some((o) => o.route?.preferRoads), "скрытый противник не меняет предпочтение дорог");

  const known = plan(s, "attack", 6000, [{ id: "C-1", contactLevel: "detected", position: P(1500, 0) }]);
  assert(known.orders.some((o) => o.route), "есть маршрут при известном контакте");
  for (const o of known.orders.filter((x) => x.route)) assert(o.route.avoidRoads === true, "Known противник: укрытия");

  applyAiOrders(s, far);
  const o = far.orders.find((x) => x.route);
  const u = s.units.find((x) => x.id === o.unitId);
  u.route.maneuverRoute = planManeuverRoute(u, u.route.waypoints[u.route.waypoints.length - 1], u.route.maneuverMode, s.maneuverEnv);
  assert(u.route.maneuverRoute.found, "прежний путь построен");
  const next = plan(s, "attack", 6000, [{ id: "C-1", contactLevel: "detected", position: P(1500, 0) }]);
  const n = next.orders.find((x) => x.unitId === u.id);
  if (n?.route) {
    assert(n.route.avoidRoads === true, "новое предпочтение");
    assert(!n.route.maneuverRoute, "старый дорожный путь сброшен для однократного построения");
  }

  const rules = JSON.parse(fs.readFileSync(new URL("../data/ai_task_rules.json", import.meta.url), "utf8"));
  assert(rules.roadAvoidNearContactM === 2000 && rules.roadAvoidNearContactMNote?.tag === "допущение" && rules.roadAvoidNearContactMNote.rationaleRu.length > 10, "порог помечен допущением");
});

test("снимок боевой местности передаёт рельеф и дороги в план ИИ", () => {
  const s = makeState();
  const aiLoaded = {
    bbox: { latMin: 50.59, latMax: 50.61, lonMin: 30.19, lonMax: 30.21 },
    resolutionM: 180, cols: 2, rows: 2,
    request: { provider: { id: "synthetic", version: "1" }, roads: { classes: ["primary"], tags: ["highway"] } },
    roads: { source: "snapshot", roadSegments: roadData(detour) },
  };
  assertFull.equal(attachBattleTerrain(s, aiLoaded).ok, true);
  // Прямой вызов планировщика ИИ получает среду времени выполнения.
  Object.defineProperty(s, "battleTerrainEnv", { value: createBattleTerrainEnv(aiLoaded), enumerable: false, configurable: true });
  const pl = plan(s);
  assert(pl.orders.some((o) => o.route?.preferRoads === true), "дороги снимка учтены");

  // Рельеф боевой местности передаётся в поиск пути ИИ и в фазу движения.
  let aiCalls = 0, moveCalls = 0;
  const r = makeState();
  r.sideTasks = { rf: { type: "defense" } };
  r.units = r.units.filter((u) => u.id !== "rf_v2");
  r.maneuverEnv = { terrainEnv: { elevationAt: () => { aiCalls++; return 100; }, roadSegments: terrain().roadSegments } };
  const gp = planAiTurn(r, "rf", {
    ao: null, objectives: [{ id: "goal", center: P(60, 0), radiusM: 5 }],
    view: { detectedEnemies: [], friendlyUnits: r.units.filter((u) => u.side === "rf") },
  });
  assert(gp.orders.some((o) => o.route?.points?.length) && aiCalls > 0, "ИИ учитывает рельеф");

  const u = s.units[0];
  const ridge = (e, n) => {
    moveCalls++;
    const x = e - O.eastingM, y = n - O.northingM;
    if (y > 40) return 100;
    return 100 + Math.max(0, 30 - Math.abs(x - 50) * 3);
  };
  const relief = planManeuverRoute({ ...u, route: null }, P(100, 0), "fast", { terrainEnv: { elevationAt: ridge, roadSegments: [] } });
  assert(relief.found && moveCalls > 0, "обход хребта найден: " + relief.reason);
  assert(relief.points.some((p) => XY(p)[1] > 25), "маршрут учитывает рельеф");
});

test("без боевой местности планы совпадают с планированием без окружения", () => {
  for (const type of ["attack", "defense"]) {
    const base = plan(makeState(), type);
    for (const env of [undefined, null, {}, { season: "summer" }]) {
      const s = makeState();
      if (env !== undefined) s.maneuverEnv = env;
      assertFull.deepEqual(plan(s, type), base);
    }
    for (const o of base.orders) {
      assert(!o.route || (!("preferRoads" in o.route) && !("avoidRoads" in o.route)), "нет новых полей маршрута");
    }
  }
  const ga = planAiTurn(makeState(), "rf", { objectives: [{ id: "goal", center: GOAL }] });
  const s2 = makeState(); s2.maneuverEnv = null;
  assertFull.deepEqual(planAiTurn(s2, "rf", { objectives: [{ id: "goal", center: GOAL }] }), ga);

  const u = makeState().units[0];
  const plain = planManeuverRoute({ ...u, route: null }, GOAL, "contact", {});
  const hinted = planManeuverRoute({ ...u, route: { waypoints: [GOAL], preferRoads: true, avoidRoads: false } }, GOAL, "contact", {});
  assertFull.deepEqual(hinted, plain);
  const fp = { start: START, goal: GOAL, profileId: "btr80" };
  assertFull.deepEqual(findPath({ ...fp, roadSegments: roadData(detour) }), findPath(fp));
});

const sum = summarize();
for (const x of sum.results) console.log((x.ok ? "PASS " : "FAIL ") + x.suite + " :: " + x.name + (x.ok ? "" : "\n  " + x.error));
console.log("Итого: " + sum.passed + "/" + sum.total);
process.exit(sum.failed ? 1 : 0);
