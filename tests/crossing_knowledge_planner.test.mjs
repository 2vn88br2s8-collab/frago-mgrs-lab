// Планировщик маршрута использует известные стороне сведения о переправах,
// а проверка движения — фактическое состояние. Только новые проверки.
import assert from "node:assert/strict";
import * as FR from "../src/fastest_route.js";
import * as W from "../src/battle_terrain_water.js";
import * as C from "../src/engineering_crossings.js";
import { utmToLatLon } from "../src/mgrs.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS ", name); }
  catch (e) { failed++; console.error("FAIL ", name, e && e.stack ? e.stack : e); }
}

const ZONE = 36;
const HEMI = "N";
const E0 = 300000;
const N0 = 5600000;
const pt = (dx, dy) => {
  const ll = utmToLatLon(ZONE, HEMI, E0 + dx, N0 + dy);
  return { zone: ZONE, hemisphere: HEMI, eastingM: E0 + dx, northingM: N0 + dy, lat: ll.lat, lon: ll.lon };
};

const river = {
  id: "river", kind: "river", geometryType: "line",
  points: [{ lat: pt(500, -400).lat, lon: pt(500, -400).lon }, { lat: pt(500, 1800).lat, lon: pt(500, 1800).lon }],
  widthM: 30, depthClass: "deep", depthM: 2.5, bankSlopeDeg: 18, bottom: "loam", currentMps: 0.9,
};
const bridge = {
  id: "br_main", type: "bridge", polyline: [pt(460, 300), pt(540, 300)],
  allowedClasses: ["foot", "wheeled", "tracked"], capacityT: 60, widthM: 8, labelRu: "мост",
};
const ford = {
  id: "ford_north", type: "ford", polyline: [pt(470, 900), pt(530, 900)],
  allowedClasses: ["foot", "wheeled", "tracked"], depthM: 0.5, widthM: 10, labelRu: "брод",
};
const base = {
  start: pt(100, 300), goal: pt(900, 300), profileId: "t72b", routeMode: "cross_country",
  waterSegments: [river], waterCrossings: [bridge, ford],
};

function usedIds(route) {
  return (route.usedCrossings ?? []).map((c) => c.id);
}

test("без опции поведение планировщика прежнее: маршрут идёт через мост", () => {
  const route = FR.planFastestRoute(base);
  assert.equal(route.found, true);
  assert.ok(usedIds(route).includes("br_main"));
});

test("Known цел, Actual разрушен: план идёт через мост, помощник даёт остановку на берегу", () => {
  const state = {
    turn: 2,
    engineering: {
      mapCrossings: {
        br_main: { ...bridge, status: "destroyed", hp: 0 },
        ford_north: { ...ford, status: "ready" },
      },
      knownMapCrossings: {
        zsu: {
          br_main: { ...bridge, status: "ready", origin: "map" },
          ford_north: { ...ford, status: "ready", origin: "map" },
        },
      },
    },
  };
  const planned = FR.planFastestRoute({ ...base, side: "zsu", state });
  assert.equal(planned.found, true);
  assert.ok(usedIds(planned).includes("br_main"), "сторона ещё не знает о разрушении и планирует через мост");

  const viaView = FR.planFastestRoute({
    ...base,
    crossingView: C.getKnownCrossingsForSide(state, "zsu"),
  });
  assert.equal(viaView.found, true);
  assert.ok(usedIds(viaView).includes("br_main"));

  const stop = W.findFirstImpassableCrossing(planned, state);
  assert.ok(stop);
  assert.equal(stop.crossingId, "br_main");
  assert.equal(stop.reason, "переправа разрушена");
  assert.ok(stop.segmentIndex >= 0);
  const bankE = stop.stopPoint.eastingM - E0;
  assert.ok(Math.abs(bankE - 460) < 2, "остановка на берегу перед мостом, получено " + bankE);
  assert.equal(FR.findFirstImpassableCrossing(planned, state.engineering.mapCrossings).crossingId, "br_main");
});

test("Known разрушен: маршрут обходит мост через брод", () => {
  const planned = FR.planFastestRoute({
    ...base,
    crossingView: [
      { ...bridge, status: "destroyed" },
      { ...ford, status: "ready" },
    ],
  });
  assert.equal(planned.found, true);
  assert.ok(!usedIds(planned).includes("br_main"), "известный разрушенный мост не используется");
  assert.ok(usedIds(planned).includes("ford_north"), "обход через брод");
});

test("после восстановления мост снова проходим и для плана, и для проверки маршрута", () => {
  const repaired = FR.planFastestRoute({
    ...base,
    crossingView: [
      { ...bridge, status: "repaired" },
      { ...ford, status: "ready" },
    ],
  });
  assert.equal(repaired.found, true);
  assert.ok(usedIds(repaired).includes("br_main"));
  const stop = W.findFirstImpassableCrossing(repaired, [
    { ...bridge, status: "repaired" },
    { ...ford, status: "ready" },
  ]);
  assert.equal(stop, null);
});

console.log("Итого: " + passed + " passed, " + failed + " failed");
if (failed) process.exitCode = 1;
