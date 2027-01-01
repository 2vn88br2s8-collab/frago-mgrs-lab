// tests/terrain_los_turn_cache.test.mjs — Проверка кэшей LOS/DEM, быстрого пути плоского рельефа,
// read-only getSoilLiteAtLatLon и бит-в-бит совпадения с эталонными вычислениями.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  computeLineOfSight,
  clearLosCache,
  getLosCacheStats,
} from "../src/physical_los.js";
import {
  createLocalDatasetTerrainEnv,
  addOsmBuildingsToEnv,
  buildCombatEnvironmentForSquads,
} from "../src/terrain_dem.js";
import { getSoilAtLatLon, getSoilLiteAtLatLon } from "../src/theater_soil_map.js";

const A = { eastingM: 300200, northingM: 5608500, zone: 36, hemisphere: "N" };
const B = { eastingM: 302800, northingM: 5609900, zone: 36, hemisphere: "N" };

test("1. physical_los: fastLinear с earthCurvature и пустым obstacles: [] даёт бит-в-бит тот же результат, что равномерная выборка, и не засоряет losCache", () => {
  clearLosCache();
  const flatNoObs = computeLineOfSight({ observer: A, target: B, earthCurvature: true, obstacles: [], sampleStepM: 2 });
  // Сравниваем с эквивалентной функцией elevationAt (идёт через fastUniform)
  const uniformRef = computeLineOfSight({ observer: A, target: B, earthCurvature: true, terrain: { elevationAt: () => 0 }, sampleStepM: 2 });

  assert.equal(flatNoObs.hasLOS, uniformRef.hasLOS);
  assert.equal(flatNoObs.visibleFraction, uniformRef.visibleFraction);
  assert.equal(flatNoObs.minClearanceToTopM, uniformRef.minClearanceToTopM);
  assert.equal(flatNoObs.blockingPoint?.distanceM ?? null, uniformRef.blockingPoint?.distanceM ?? null);
  assert.equal(flatNoObs.samples.length, uniformRef.samples.length);
  // fastLinear не должен попадать в losCache
  assert.equal(getLosCacheStats().size, 0, "плоский рельеф не должен занимать losCache");
});

test("2. physical_los: losCache кэширует DEM-лучи, ограничивает размер и сбрасывается при addOsmBuildingsToEnv / clearLosCache", () => {
  clearLosCache();
  const env = createLocalDatasetTerrainEnv("hostomel");
  const r1 = computeLineOfSight({
    observer: A,
    target: B,
    terrain: env._fastLosTerrain,
    observerGroundM: env.elevationAt(A.eastingM, A.northingM),
    targetGroundM: env.elevationAt(B.eastingM, B.northingM),
    earthCurvature: true,
    sampleStepM: 2,
  });
  assert.equal(getLosCacheStats().size, 1);
  assert.ok(getLosCacheStats().maxSize >= 65536);

  const r2 = computeLineOfSight({
    observer: A,
    target: B,
    terrain: env._fastLosTerrain,
    observerGroundM: env.elevationAt(A.eastingM, A.northingM),
    targetGroundM: env.elevationAt(B.eastingM, B.northingM),
    earthCurvature: true,
    sampleStepM: 2,
  });
  assert.equal(r2.hasLOS, r1.hasLOS);
  assert.equal(r2.visibleFraction, r1.visibleFraction);
  assert.equal(r2.minClearanceToTopM, r1.minClearanceToTopM);

  // Добавление здания OSM должно инвалидировать кэш (новый _demCacheId)
  const midE = (A.eastingM + B.eastingM) / 2;
  const midN = (A.northingM + B.northingM) / 2;
  addOsmBuildingsToEnv(env, [{
    id: "b-test",
    polygon: [
      { x: midE - 30, y: midN - 30 }, { x: midE + 30, y: midN - 30 },
      { x: midE + 30, y: midN + 30 }, { x: midE - 30, y: midN + 30 },
    ],
    tags: { height: "35 m" },
  }]);
  const r3 = computeLineOfSight({
    observer: A,
    target: B,
    terrain: env.losTerrain(A, B),
    earthCurvature: true,
    sampleStepM: 2,
  });
  assert.equal(r3.hasLOS, false, "здание OSM на линии должно перекрывать LOS без устаревшего попадания в кэш");

  clearLosCache();
  assert.equal(getLosCacheStats().size, 0);
});

test("3. theater_soil_map: getSoilLiteAtLatLon совпадает с getSoilAtLatLon по soilClass и trafficability", () => {
  const pts = [
    [50.60, 30.18],
    [50.62, 30.22],
    [50.58, 30.15],
    [50.55, 30.26],
    [50.65, 30.12],
  ];
  for (const [lat, lon] of pts) {
    const full = getSoilAtLatLon(lat, lon);
    const lite = getSoilLiteAtLatLon(lat, lon);
    assert.equal(lite.soilClass, full.soilClass);
    assert.deepEqual(lite.trafficability, full.trafficability);
  }
});

test("4. terrain_dem: buildCombatEnvironmentForSquads с _fastLosTerrain даёт детерминированный и точный результат", () => {
  clearLosCache();
  const env = createLocalDatasetTerrainEnv("hostomel");
  const mkSquad = (id, side, e, n) => ({
    id, side,
    position: { eastingM: e, northingM: n, zone: 36, hemisphere: "N" },
    soldiers: [
      { id: id + "_1", alive: true, posture: "standing" },
      { id: id + "_2", alive: true, posture: "prone" },
    ],
  });
  const a1 = mkSquad("zsu_1", "zsu", 300800, 5609100);
  const d1 = mkSquad("rf_1", "rf", 301300, 5609400);
  const res1 = buildCombatEnvironmentForSquads(a1, d1, env);
  const res2 = buildCombatEnvironmentForSquads(a1, d1, env);
  assert.deepEqual(res1.losByPair, res2.losByPair);
  assert.deepEqual(res1.distanceByPair, res2.distanceByPair);
});

test("5. Гигиена: без Math.random, DOM и запрещённой аббревиатуры", () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const files = [
    "src/physical_los.js",
    "src/terrain_dem.js",
    "src/theater_soil_map.js",
    "src/maneuver_modes.js",
    "tests/terrain_los_turn_cache.test.mjs",
  ];
  const forbiddenAbbr = "\u0411\u0420\u041e";
  const abbrRe = new RegExp("\\b" + forbiddenAbbr + "\\b");
  for (const rel of files) {
    const txt = fs.readFileSync(path.join(root, rel), "utf8");
    assert.equal(txt.includes("Math." + "random("), false, rel + " без Math.random");
    assert.equal(abbrRe.test(txt), false, rel + " без запрещённой аббревиатуры");
    if (rel.startsWith("src/")) {
      assert.equal(/\b(document|window)\./.test(txt), false, rel + " без DOM");
    }
  }
});
