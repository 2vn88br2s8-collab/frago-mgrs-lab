// Числовая прочность переправы: hp <= 0 делает её непроходимой при любом статусе.
import assert from "node:assert/strict";
import * as FR from "../src/fastest_route.js";
import * as W from "../src/battle_terrain_water.js";
import { utmToLatLon } from "../src/mgrs.js";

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

try {
  for (const status of ["ready", "damaged", "repaired", undefined]) {
    for (const hp of [0, -1, -100]) {
      assert.equal(W.isCrossingImpassable({ ...bridge, status, hp }), true);
    }
  }
  assert.equal(W.isCrossingImpassable({ ...bridge }), false);
  assert.equal(W.isCrossingImpassable({ ...bridge, status: "ready", hp: 1 }), false);
  for (const hp of [undefined, null, "0", "-1", false, [], {}, NaN]) {
    assert.equal(W.isCrossingImpassable({ ...bridge, status: "ready", hp }), false);
    assert.equal(W.isCrossingImpassable({ ...bridge, status: "destroyed", hp }), true);
  }
  assert.equal(W.isCrossingImpassable(null), false);

  const broken = { ...bridge, status: "ready", hp: 0 };
  for (const sources of [[broken, ford], []]) {
    const view = [broken, { ...ford, status: "ready" }];
    const route = FR.planFastestRoute({ ...base, waterCrossings: sources, crossingView: view });
    assert.equal(route.found, true, route.reason);
    assert.ok(!usedIds(route).includes("br_main"));
    assert.ok(usedIds(route).includes("ford_north"));
  }

  const planned = FR.planFastestRoute(base);
  assert.ok(usedIds(planned).includes("br_main"));
  const stop = W.findFirstImpassableCrossing(planned, [broken, ford]);
  assert.ok(stop);
  assert.equal(stop.crossingId, "br_main");

  for (const hp of [10, null, "0"]) {
    const route = FR.planFastestRoute({ ...base, waterCrossings: [{ ...bridge, status: "ready", hp }, ford] });
    assert.ok(usedIds(route).includes("br_main"));
    assert.equal(W.findFirstImpassableCrossing(planned, [{ ...bridge, status: "ready", hp }, ford]), null);
  }
  console.log("PASS  переправа с числовым hp <= 0 непроходима при любом статусе");
  console.log("Итого: 1 passed, 0 failed");
} catch (e) {
  console.error("FAIL ", e && e.stack ? e.stack : e);
  console.log("Итого: 0 passed, 1 failed");
  process.exitCode = 1;
}
