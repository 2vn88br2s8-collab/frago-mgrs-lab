// Южное полушарие в поиске маршрута и LOS; отсутствующее полушарие не подменяется северным.
import assert from "node:assert/strict";
import * as M from "../src/mgrs.js";
import * as DEM from "../src/terrain_dem.js";
import * as BT from "../src/battle_terrain_online.js";
import * as PF from "../src/mgrs_pathfinding.js";
import * as FR from "../src/fastest_route.js";
import * as LOS from "../src/physical_los.js";

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS ", name); }
  catch (e) { failed++; console.error("FAIL ", name, e && e.stack ? e.stack : e); }
  finally { DEM.setActiveAoGridFrame(null); }
}

test("Южная сетка: путь и LOS работают, маршрут остаётся в южном полушарии", () => {
  const bbox = { latMin: -33.47, latMax: -33.44, lonMin: -70.68, lonMax: -70.64 };
  const env = BT.createBattleTerrainEnv({ bbox, roads: { roadSegments: [] } });
  const frame = env.aoGridFrame;
  assert.equal(frame.hemisphere, "S");
  DEM.setActiveAoGridFrame(frame);
  assert.equal(DEM.createAoGridFrame({ zone: 19 }).hemisphere, "S");

  const a = frame.toGrid({ lat: -33.46, lon: -70.67 });
  const b = frame.toGrid({ lat: -33.45, lon: -70.66 });
  const start = { eastingM: a.e, northingM: a.n, zone: frame.zone, hemisphere: "S" };
  // Цель без полушария берёт его из активной южной сетки.
  const goal = { eastingM: b.e, northingM: b.n, zone: frame.zone };

  const legacy = PF.findPath({ start, goal, profileId: "bmp2", elevationAt: env.elevationAt, env });
  assert.ok(legacy.found);
  const fast = FR.planFastestRoute({ start, goal, profileId: "bmp2", elevationAt: env.elevationAt, env, routeMode: "fastest" });
  assert.ok(fast.found);
  assert.ok(Math.abs(fast.totalDistanceM - Math.hypot(b.e - a.e, b.n - a.n)) < 100, String(fast.totalDistanceM));

  const los = LOS.computeLineOfSight({ observer: start, target: goal, terrain: env.terrainBetween({ lat: -33.46, lon: -70.67 }, { lat: -33.45, lon: -70.66 }) });
  assert.equal(los.hasLOS, true);
  assert.equal(LOS.normalizePosition({ easting: b.e, northing: b.n, zone: frame.zone }).hemisphere, "S");
  assert.ok(M.utmToLatLon(frame.zone, "S", b.e, b.n).lat < 0);

  DEM.setActiveAoGridFrame(null);
  assert.throws(() => DEM.createAoGridFrame({ zone: 19 }), /Не задано полушарие UTM/);
  assert.throws(() => LOS.normalizePosition({ easting: b.e, northing: b.n, zone: frame.zone }), /Не задано полушарие UTM/);
});

console.log("Итого: " + passed + " passed, " + failed + " failed");
if (failed) process.exitCode = 1;
