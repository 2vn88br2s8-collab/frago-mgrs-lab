// Универсальность зон UTM: зоны лесов/застройки и водные преграды получают зону и полушарие своей точки.
import assert from "node:assert/strict";

globalThis.fetch = async () => { throw new Error("Несанкционированный сетевой вызов"); };

const A = await import("../src/battle_terrain_areas.js");
const W = await import("../src/battle_terrain_water.js");
const { latLonToUtm } = await import("../src/mgrs.js");

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS ", name); }
  catch (e) { failed++; console.error("FAIL ", name, e && e.stack ? e.stack : e); }
}

function rect(lat, lon, dLat, dLon) {
  return [{ lat, lon }, { lat, lon: lon + dLon }, { lat: lat + dLat, lon: lon + dLon }, { lat: lat + dLat, lon }, { lat, lon }];
}

function checkPoint(p, expectZone, expectHemi) {
  const u = latLonToUtm(p.lat, p.lon);
  assert.equal(p.zone, expectZone, "зона точки");
  assert.equal(p.zone, u.zone);
  assert.equal(p.hemisphere, expectHemi, "полушарие точки");
  assert.ok(Math.abs(p.eastingM - u.eastingM) < 0.01, "eastingM " + p.eastingM + " vs " + u.eastingM);
  assert.ok(Math.abs(p.northingM - u.northingM) < 0.01, "northingM " + p.northingM + " vs " + u.northingM);
  if ("easting" in p) assert.equal(p.easting, p.eastingM);
  if ("northing" in p) assert.equal(p.northing, p.northingM);
}

const cases = [
  { name: "зона 37 (восток)", bbox: { latMin: 48.48, latMax: 48.70, lonMin: 37.60, lonMax: 38.10 }, zone: 37, hemi: "N" },
  { name: "зона 36", bbox: { latMin: 50.53, latMax: 50.62, lonMin: 30.17, lonMax: 30.34 }, zone: 36, hemi: "N" },
  { name: "южное полушарие, зона 34", bbox: { latMin: -33.95, latMax: -33.85, lonMin: 18.35, lonMax: 18.50 }, zone: 34, hemi: "S" },
];

for (const cs of cases) {
  test("Зоны областей и водные преграды: " + cs.name, () => {
    const lat0 = cs.bbox.latMin + 0.02;
    const lon0 = cs.bbox.lonMin + 0.02;
    const osm = { elements: [
      { type: "way", id: 1, tags: { landuse: "forest" }, geometry: rect(lat0, lon0, 0.01, 0.012) },
      { type: "way", id: 2, tags: { landuse: "residential" }, geometry: rect(lat0 + 0.03, lon0 + 0.03, 0.01, 0.012) },
    ] };
    const zones = A.buildAreaZonesFromOsm(osm, { bbox: cs.bbox });
    assert.equal(zones.length, 2);
    for (const z of zones) for (const p of z.polygon) checkPoint(p, cs.zone, cs.hemi);

    const cover = new Uint8Array(6 * 5).fill(5);
    for (let y = 0; y < 2; y++) for (let x = 0; x < 3; x++) cover[y * 6 + x] = 18;
    const rasterZones = A.coverGridToZones(cover, 6, 5, cs.bbox);
    assert.ok(rasterZones.length >= 1);
    for (const z of rasterZones) for (const p of z.polygon) checkPoint(p, cs.zone, cs.hemi);

    const water = W.parseOsmWaterFeatures({ elements: [
      { type: "way", id: 10, tags: { waterway: "river" }, geometry: [{ lat: lat0, lon: lon0 }, { lat: lat0 + 0.05, lon: lon0 + 0.02 }] },
      { type: "way", id: 11, tags: { natural: "water", water: "lake" }, geometry: rect(lat0 + 0.02, lon0 + 0.05, 0.01, 0.01) },
      { type: "node", id: 12, lat: lat0 + 0.01, lon: lon0 + 0.01, tags: { ford: "yes" } },
    ] }, { bbox: cs.bbox });
    assert.equal(water.segments.length, 2);
    for (const s of water.segments) for (const p of (s.polygon ?? s.points)) checkPoint(p, cs.zone, cs.hemi);
    assert.equal(water.fords.length, 1);
    checkPoint(water.fords[0].position, cs.zone, cs.hemi);

    const waterRaster = new Uint8Array(6 * 5).fill(5);
    waterRaster[2 * 6 + 3] = 80;
    const rSegs = W.waterGridToSegments(waterRaster, 6, 5, cs.bbox);
    assert.equal(rSegs.length, 1);
    for (const p of rSegs[0].polygon) checkPoint(p, cs.zone, cs.hemi);

    const roads = [{ points: [{ lat: lat0, lon: lon0 }, { lat: lat0 + 0.01, lon: lon0 + 0.01 }], highway: "secondary", surface: "asphalt", bridge: true }];
    const bridges = W.extractRoadBridgeCrossings({ elements: [
      { type: "way", id: 20, tags: { highway: "secondary", bridge: "yes" }, geometry: roads[0].points },
    ] }, roads);
    assert.equal(bridges.length, 1);
    for (const p of bridges[0].polyline) checkPoint(p, cs.zone, cs.hemi);

    const dyn = W.registerCrossing({}, { id: "p1", type: "pontoon", position: { lat: lat0, lon: lon0 } });
    checkPoint(dyn.position, cs.zone, cs.hemi);
  });
}

console.log("Итого: " + passed + " пройдено, " + failed + " не пройдено");
if (failed) process.exitCode = 1;
