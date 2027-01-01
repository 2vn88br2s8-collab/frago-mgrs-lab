// Универсальные полушария, широтные зоны MGRS и грунт вне покрытия региональной карты.
import assert from "node:assert/strict";

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS ", name); }
  catch (e) { failed++; console.error("FAIL ", name, e && e.stack ? e.stack : e); }
}

const LOCAL = await import("../src/local_terrain_data.js");
const M = await import("../src/mgrs.js");
const SOIL = await import("../src/theater_soil_map.js");
const MAP = await import("../ui/mgrs_map_layer.js");

test("1. Южный набор данных и южный вид карты: полушарие S и правильная широтная зона", () => {
  const a = M.latLonToUtm(-33.45, -70.66);
  const b = M.latLonToUtm(-33.44, -70.65);
  const ds = {
    id: "south_synthetic",
    grid: { zone: 19 },
    referencePoints: [{ lat: -33.45, lon: -70.66 }],
    elevationFeatures: { runway: { a: { e: a.eastingM, n: a.northingM }, b: { e: b.eastingM, n: b.northingM } } },
  };
  assert.equal(LOCAL.localDatasetHemisphere(ds), "S");
  const cov = LOCAL.computeLocalDatasetCoverage(ds, 0);
  assert.ok(Math.abs(cov.latMin + 33.45) < 1e-7 && Math.abs(cov.latMax + 33.44) < 1e-7, JSON.stringify(cov));

  assert.equal(MAP.mapLatitudeBand(-33.45), "H");
  assert.equal(MAP.mapLatitudeBand(-80), "C");
  assert.equal(MAP.mapLatitudeBand(-0.1), "M");
  assert.equal(MAP.mapLatitudeBand(0), "N");
  assert.equal(MAP.mapLatitudeBand(50.6), "U");
  assert.equal(MAP.mapLatitudeBand(80), "X");
  assert.equal(MAP.mapPointHemisphere({}, -33.45), "S");
  assert.equal(MAP.mapPointHemisphere({ lat: -33.45 }, 50.6), "S");
  assert.equal(MAP.mapPointHemisphere({ band: "U" }, -33.45), "N");
  assert.equal(MAP.mapPointHemisphere({ band: "H" }, 50.6), "S");

  assert.throws(() => LOCAL.computeLocalDatasetCoverage({
    id: "unknown", grid: { zone: 19 },
    elevationFeatures: { runway: { a: { e: a.eastingM, n: a.northingM }, b: { e: b.eastingM, n: b.northingM } } },
  }), /полушарие набора/);
  assert.equal(LOCAL.localDatasetHemisphere({ id: "explicit", grid: { zone: 19, hemisphere: "S" } }), "S");
});

test("2. Точка вне покрытия карты грунтов получает общий грунт с флагом", () => {
  const def = SOIL.SOIL_DATA.defaultSoil;
  assert.equal(def.tagRu, "допущение");
  for (const [lat, lon] of [[-33.45, -70.66], [40.0, -75.0], [60.0, 10.0]]) {
    const s = SOIL.getSoilAtLatLon(lat, lon);
    assert.equal(s.soilClass, def.soilClass);
    assert.equal(s.source, "default_outside_coverage");
    assert.equal(s.soilSource, "default_outside_coverage");
    assert.equal(s.regionId, null);
    assert.equal(s.assumptionRu, "допущение");
    assert.equal(s.nearestSampleId, null);
    assert.ok(Number.isFinite(s.trafficability.dry.wheeled));
    const lite = SOIL.getSoilLiteAtLatLon(lat, lon);
    assert.equal(lite.soilClass, def.soilClass);
    assert.equal(lite.source, "default_outside_coverage");
  }
  const inside = SOIL.getSoilAtLatLon(50.6035, 30.1919);
  assert.notEqual(inside.soilSource, "default_outside_coverage");
  assert.ok(inside.regionId);
});

console.log("Итого: " + passed + " passed, " + failed + " failed");
if (failed) process.exitCode = 1;
