// tests/terrain_perf.test.mjs — Эквивалентность, детерминизм, ограниченность и инвалидация кэшей
// модулей src/terrain_dem.js, src/physical_los.js, src/mgrs_pathfinding.js, src/theater_soil_map.js.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  createLocalDatasetTerrainEnv,
  addOsmBuildingsToEnv,
  coverAt,
  elevationAt,
  slopeAt,
  clearTerrainDemCaches,
  getTerrainDemCacheStats,
} from "../src/terrain_dem.js";
import {
  computeLineOfSight,
  clearLosCache,
  getLosCacheStats,
} from "../src/physical_los.js";
import { findPath } from "../src/mgrs_pathfinding.js";
import {
  getSoilAtLatLon,
  getSoilAtMgrs,
  clearSoilCache,
  getSoilCacheStats,
} from "../src/theater_soil_map.js";
import { describePosition } from "../src/mgrs.js";

const P_A = { zone: 36, hemisphere: "N", eastingM: 301100, northingM: 5608500 };
const P_B = { zone: 36, hemisphere: "N", eastingM: 302200, northingM: 5609100 };

test("1. physical_los: кэш LOS работает, изолирован от мутаций и инвалидируется при смене входов", () => {
  clearLosCache();
  assert.equal(getLosCacheStats().size, 0);

  const env = createLocalDatasetTerrainEnv("hostomel");
  const r1 = computeLineOfSight({
    observer: P_A,
    target: P_B,
    terrain: env.losTerrain(P_A, P_B),
    sampleStepM: 5,
  });
  assert.equal(getLosCacheStats().size, 1);

  // Повторный запрос попадает в кэш и даёт бит-в-бит идентичный результат (включая ленивые samples и blockingPoint.mgrs)
  const r2 = computeLineOfSight({
    observer: P_A,
    target: P_B,
    terrain: env.losTerrain(P_A, P_B),
    sampleStepM: 5,
  });
  assert.equal(getLosCacheStats().size, 1);
  assert.equal(JSON.stringify(r1), JSON.stringify(r2));

  // Мутация результата не портит кэш
  r1.hasLOS = !r1.hasLOS;
  if (r1.blockingPoint) r1.blockingPoint.distanceM = -999;
  const r3 = computeLineOfSight({
    observer: P_A,
    target: P_B,
    terrain: env.losTerrain(P_A, P_B),
    sampleStepM: 5,
  });
  assert.equal(JSON.stringify(r3), JSON.stringify(r2));

  // Инвалидация при добавлении здания OSM в окружение на линии видимости
  const midE = (P_A.eastingM + P_B.eastingM) / 2;
  const midN = (P_A.northingM + P_B.northingM) / 2;
  const ll = (e, n) => describePosition({ zone: 36, hemisphere: "N", eastingM: e, northingM: n });
  const poly = [
    ll(midE - 25, midN - 25),
    ll(midE + 25, midN - 25),
    ll(midE + 25, midN + 25),
    ll(midE - 25, midN + 25),
  ].map((p) => ({ lat: p.lat, lon: p.lon }));
  addOsmBuildingsToEnv(env, [{ id: "perf_test_bldg", heightM: 40, polygon: poly }]);

  const rBlocked = computeLineOfSight({
    observer: P_A,
    target: P_B,
    terrain: env.losTerrain(P_A, P_B),
    sampleStepM: 5,
  });
  assert.equal(rBlocked.hasLOS, false, "добавленное здание OSM должно перекрыть LOS без попадания в старый кэш");
  assert.ok(rBlocked.blockingPoint && typeof rBlocked.blockingPoint.mgrs === "string");

  // Недетерминированная / произвольная функция terrain не кэшируется
  let calls = 0;
  const customTerrain = { elevationAt: () => { calls++; return 120; } };
  const sizeBefore = getLosCacheStats().size;
  computeLineOfSight({ observer: P_A, target: P_B, terrain: customTerrain, sampleStepM: 50 });
  const callsAfterFirst = calls;
  computeLineOfSight({ observer: P_A, target: P_B, terrain: customTerrain, sampleStepM: 50 });
  assert.ok(calls > callsAfterFirst, "произвольная функция elevationAt не должна подменяться кэшем");
  assert.equal(getLosCacheStats().size, sizeBefore);
});

test("2. terrain_dem: кэш укрытий, очистка, инвалидация при addOsmBuildingsToEnv и точные высоты", () => {
  clearTerrainDemCaches();
  const env = createLocalDatasetTerrainEnv("hostomel");

  // Соглашения вызова elevationAt эквивалентны
  const z1 = env.elevationAt(P_A.eastingM, P_A.northingM);
  const z2 = env.elevationAt(P_A);
  const z3 = elevationAt(P_A.eastingM, P_A.northingM);
  assert.equal(z1, z2);
  assert.equal(z1, z3);
  assert.ok(Number.isFinite(slopeAt(P_A).slopeDeg));

  // Инвалидация кэша naturalCover при добавлении здания OSM в открытой точке
  const openPt = { zone: 36, hemisphere: "N", eastingM: 300900, northingM: 5608200 };
  const cBefore = coverAt(openPt, env);
  assert.equal(cBefore.coverType, "open");
  assert.equal(cBefore.mgrs, describePosition(openPt).mgrs);

  const ll = (e, n) => describePosition({ zone: 36, hemisphere: "N", eastingM: e, northingM: n });
  addOsmBuildingsToEnv(env, [{
    id: "perf_cover_bldg",
    heightM: 12,
    polygon: [
      ll(openPt.eastingM - 20, openPt.northingM - 20),
      ll(openPt.eastingM + 20, openPt.northingM - 20),
      ll(openPt.eastingM + 20, openPt.northingM + 20),
      ll(openPt.eastingM - 20, openPt.northingM + 20),
    ].map((p) => ({ lat: p.lat, lon: p.lon })),
  }]);
  const cAfter = coverAt(openPt, env);
  assert.equal(cAfter.coverType, "building", "кэш естественных укрытий должен инвалидироваться при addOsmBuildingsToEnv");

  // Статистика и очистка кэша по умолчанию работают без ошибок
  coverAt(openPt);
  const stats = getTerrainDemCacheStats();
  assert.ok(stats.naturalCoverSize >= 1);
  assert.ok(stats.naturalCoverSize <= stats.naturalCoverMaxSize);
  clearTerrainDemCaches();
  assert.equal(getTerrainDemCacheStats().naturalCoverSize, 0);
});

test("3. theater_soil_map: кэш грунта, ленивые поля MGRS/текстуры и изоляция trafficability", () => {
  clearSoilCache();
  assert.equal(getSoilCacheStats().size, 0);

  const s1 = getSoilAtLatLon(50.603, 30.191);
  assert.equal(getSoilCacheStats().size, 1);
  assert.equal(typeof s1.soilClass, "string");
  assert.equal(typeof s1.trafficability.dry.wheeled, "number");

  // Мутация trafficability не портит кэш
  const origDry = s1.trafficability.dry.wheeled;
  s1.trafficability.dry.wheeled = 999;

  const s2 = getSoilAtLatLon(50.603, 30.191);
  assert.equal(getSoilCacheStats().size, 1);
  assert.equal(s2.trafficability.dry.wheeled, origDry);

  // Ленивые геттеры отдают валидные поля и сериализуются в JSON
  assert.ok(typeof s2.mgrs === "string" && s2.mgrs.startsWith("36U"));
  assert.ok(typeof s2.mgrs10 === "string" && typeof s2.mgrs100 === "string" && typeof s2.mgrs1000 === "string");
  assert.equal(s2.mgrsZone, s2.mgrs.slice(0, 3));
  assert.ok(Number.isFinite(s2.clayPct) && Number.isFinite(s2.sandPct) && Number.isFinite(s2.siltPct));
  assert.equal(typeof s2.usdaTexture, "string");

  const snap = JSON.parse(JSON.stringify(s2));
  assert.equal(snap.mgrs, s2.mgrs);
  assert.equal(snap.clayPct, s2.clayPct);
  assert.equal(snap.soilClass, s2.soilClass);

  const sm = getSoilAtMgrs(s2.mgrs);
  assert.equal(sm.soilClass, s2.soilClass);
  assert.equal(sm.queryMgrs, s2.mgrs);
});

test("4. mgrs_pathfinding: детерминизм и инвалидация WeakMap-кэша полигонов при изменении препятствий", () => {
  const env = createLocalDatasetTerrainEnv("hostomel");
  const start = { zone: 36, hemisphere: "N", eastingM: 301000, northingM: 5608500 };
  const goal = { zone: 36, hemisphere: "N", eastingM: 301250, northingM: 5608500 };

  const bPoly = [
    { zone: 36, hemisphere: "N", eastingM: 301100, northingM: 5608460 },
    { zone: 36, hemisphere: "N", eastingM: 301150, northingM: 5608460 },
    { zone: 36, hemisphere: "N", eastingM: 301150, northingM: 5608540 },
    { zone: 36, hemisphere: "N", eastingM: 301100, northingM: 5608540 },
  ];
  const req = {
    start,
    goal,
    profileId: "bmp2",
    buildings: [{ id: "b1", polygon: bPoly }],
    elevationAt: env.elevationAt,
    cellM: 10,
  };

  const p1 = findPath(req);
  const p2 = findPath(req);
  assert.equal(p1.found, true);
  assert.equal(JSON.stringify(p1), JSON.stringify(p2), "повторный поиск маршрута должен быть детерминирован");
  assert.ok(p1.totalDistanceM > 250, "маршрут должен обходить здание");

  // Замена элемента полигона на том же массиве должна инвалидировать WeakMap-кэш
  bPoly[0] = { zone: 36, hemisphere: "N", eastingM: 301100, northingM: 5608800 };
  bPoly[1] = { zone: 36, hemisphere: "N", eastingM: 301150, northingM: 5608800 };
  bPoly[2] = { zone: 36, hemisphere: "N", eastingM: 301150, northingM: 5608880 };
  bPoly[3] = { zone: 36, hemisphere: "N", eastingM: 301100, northingM: 5608880 };
  const p3 = findPath(req);
  assert.equal(p3.found, true);
  assert.ok(p3.totalDistanceM < p1.totalDistanceM - 5, "после сдвига полигона здания маршрут должен спрямиться");
});

test("5. Гигиена: нет Math.random, запрещённой аббревиатуры, DOM в src/ и 3D/hex-токенов в terrain_dem.js", () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const files = [
    "src/mgrs_pathfinding.js",
    "src/terrain_dem.js",
    "src/physical_los.js",
    "src/theater_soil_map.js",
    "tests/terrain_perf.test.mjs",
  ];
  const forbiddenAbbr = "\u0411\u0420\u041e";
  const abbrRe = new RegExp("\\b" + forbiddenAbbr + "\\b");
  for (const rel of files) {
    const txt = fs.readFileSync(path.join(root, rel), "utf8");
    assert.equal(txt.includes("Math." + "random("), false, rel + " не должен содержать недетерминированный ГПСЧ");
    assert.equal(abbrRe.test(txt), false, rel + " не должен содержать запрещённую аббревиатуру");
    if (rel.startsWith("src/")) {
      assert.equal(/\b(document|window)\./.test(txt), false, rel + " не должен обращаться к DOM");
    }
  }
  const demTxt = fs.readFileSync(path.join(root, "src/terrain_dem.js"), "utf8");
  assert.equal(/\b(THREE|WebGL|hexGrid|axialToPixel)\b/.test(demTxt), false, "src/terrain_dem.js без 3D/hex-токенов");
});

test("6. Точное совпадение с исходными формулами: Покровск, зона 37U", () => {
  const P = (x, y) => ({ zone: 37, hemisphere: "N", eastingM: 380000 + x, northingM: 5345000 + y });
  const req = { start: P(0, 0), goal: P(123.4, 56.7), cellM: 10, preferCover: true };
  const fast = findPath(req);
  assert.equal(fast.found, true);
  assert.equal(fast.waypoints.length, 2);
  const len = fast.totalDistanceM;
  const n = Math.max(2, Math.ceil(len / 1));
  let exposed = 0;
  for (let i = 0; i < n; i++) exposed += len / n;
  assert.equal(fast.exposedDistanceM, exposed);

  const poly = [P(40, -20), P(80, -20), P(80, 20), P(40, 20), P(40, 10)];
  const routeReq = { start: P(0, 0), goal: P(120, 0), cellM: 10, buildings: [{ polygon: poly }] };
  const detour = findPath(routeReq);
  assert.equal(detour.found, true);
  assert.ok(detour.totalDistanceM > 120);
  for (let i = 1; i + 1 < poly.length; i++) poly[i].northingM += 200;
  // Изменяем координаты существующих объектов, не заменяя элементы массива.
  poly[0].northingM += 200;
  poly[4].northingM += 200;
  const straight = findPath(routeReq);
  assert.equal(straight.found, true);
  assert.equal(straight.totalDistanceM, 120);

  clearLosCache();
  const spec = { observer: P(0, 0), target: P(300, 100), terrain: 150, sampleStepM: 50 };
  const a = computeLineOfSight(spec);
  const b = computeLineOfSight(spec);
  for (const r of [a, b]) {
    assert.equal(r.samples.length, Math.max(2, Math.ceil(r.distanceM / 50)) + 1);
    const sample = r.samples[1];
    assert.deepEqual(Object.keys(sample), [
      "distanceM", "terrainM", "obstacleTopM", "obstacleType", "canopyTopM", "losToTopM", "clearanceToTopM",
    ]);
    assert.equal(sample.clearanceToTopM, sample.losToTopM - sample.obstacleTopM);
  }
  const keys = Object.keys(getSoilAtLatLon(48.282, 37.182));
  assert.ok(keys.indexOf("trafficability") < keys.indexOf("mobilityNote"));
});
