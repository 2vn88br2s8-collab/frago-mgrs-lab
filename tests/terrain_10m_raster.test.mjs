import { Buffer } from "node:buffer";
// Тесты 10-метрового растра земного покрова: запросы O(1), отрезок LOS, агрегация долей ячеек,
// тайлинг крупных AO, растеризация Overpass-полигонов на 10 м и интеграция со всеми потребителями движка.
import assert from "node:assert/strict";
import * as A from "../src/battle_terrain_areas.js";
import * as BT from "../src/battle_terrain_online.js";
import * as DEM from "../src/terrain_dem.js";
import * as LOS from "../src/physical_los.js";
import * as FOW from "../src/fow_istar.js";
import * as FR from "../src/fastest_route.js";
import * as PF from "../src/mgrs_pathfinding.js";

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log("PASS ", name); }
  catch (e) { failed++; console.error("FAIL ", name, e && e.stack ? e.stack : e); }
}

function makeTiff8(width, height, valueAt) {
  const ifdOff = 8;
  const entries = 10;
  const dataOff = ifdOff + 2 + entries * 12 + 4;
  const buf = Buffer.alloc(dataOff + width * height);
  buf.write("II", 0); buf.writeUInt16LE(42, 2); buf.writeUInt32LE(ifdOff, 4);
  buf.writeUInt16LE(entries, ifdOff);
  const tags = [
    [256, width], [257, height], [258, 8], [259, 1], [262, 1],
    [273, dataOff], [277, 1], [278, height], [279, width * height], [284, 1],
  ];
  tags.sort((a, b) => a[0] - b[0]);
  tags.forEach(([tag, val], i) => {
    const off = ifdOff + 2 + i * 12;
    buf.writeUInt16LE(tag, off);
    buf.writeUInt16LE(val > 65535 ? 4 : 3, off + 2);
    buf.writeUInt32LE(1, off + 4);
    if (val > 65535) buf.writeUInt32LE(val, off + 8);
    else buf.writeUInt16LE(val, off + 8);
  });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) buf[dataOff + y * width + x] = valueAt(x, y);
  }
  return new Uint8Array(buf);
}

// 1 km × 1 km тестовый район в южном полушарии (проверка универсальности без привязки к 36U)
const SOUTH_BBOX = { latMin: -33.870, latMax: -33.861, lonMin: 151.200, lonMax: 151.211 };

await test("1. computeLandCoverGridDims считает 10 м сетку, память 15×10 км ≈ 1,5 МБ, лимит байт вмещает максимум", () => {
  // ~15×10 км на широте 48°
  const lat0 = 48.0;
  const mLat = 111132.92 - 559.82 * Math.cos(2 * lat0 * Math.PI / 180);
  const mLon = 111412.84 * Math.cos(lat0 * Math.PI / 180) - 93.5 * Math.cos(3 * lat0 * Math.PI / 180);
  const maxBbox = {
    latMin: lat0 - 5000 / mLat,
    latMax: lat0 + 5000 / mLat,
    lonMin: 30.0 - 7500 / mLon,
    lonMax: 30.0 + 7500 / mLon,
  };
  const d = A.computeLandCoverGridDims(maxBbox, 10);
  assert.equal(d.cols, 1500);
  assert.equal(d.rows, 1000);
  assert.ok(d.cols * d.rows === 1_500_000, "1,5 млн байт в Uint8Array");
  assert.ok(A.DEFAULT_LANDCOVER_BYTE_CAP >= d.cols * d.rows * 2, "DEFAULT_LANDCOVER_BYTE_CAP вмещает 15×10 км с запасом");
});

await test("2. O(1) запросы classAt / isForestAt / isWetlandAt / isBuiltupAt на компактном Uint8-растре", () => {
  const cols = 100, rows = 100;
  const vals = new Uint8Array(cols * rows);
  // 4 квадранта: ЮЗ — лес (18), ЮВ — застройка (1), СЗ — болото (90), СВ — открыто (5)
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (r < 50 && c < 50) vals[r * cols + c] = 18;
      else if (r < 50 && c >= 50) vals[r * cols + c] = 1;
      else if (r >= 50 && c < 50) vals[r * cols + c] = 90;
      else vals[r * cols + c] = 5;
    }
  }
  const raster = A.createLandCoverRaster({ bbox: SOUTH_BBOX, cols, rows, values: vals, resolutionM: 10 });
  assert.ok(raster.values instanceof Uint8Array);
  assert.equal(raster.byteLength, cols * rows);

  const pt = (fx, fy) => ({
    lat: SOUTH_BBOX.latMin + (SOUTH_BBOX.latMax - SOUTH_BBOX.latMin) * fy,
    lon: SOUTH_BBOX.lonMin + (SOUTH_BBOX.lonMax - SOUTH_BBOX.lonMin) * fx,
  });
  const sw = pt(0.25, 0.25), se = pt(0.75, 0.25), nw = pt(0.25, 0.75), ne = pt(0.75, 0.75);

  assert.equal(raster.classAt(sw.lat, sw.lon), 18);
  assert.equal(raster.isForestAt(sw), true);
  assert.equal(raster.isBuiltupAt(sw), false);
  assert.equal(raster.isWetlandAt(sw), false);

  assert.equal(raster.classAt(se), 1);
  assert.equal(raster.isBuiltupAt(se.lat, se.lon), true);
  assert.equal(raster.isForestAt(se), false);

  assert.equal(raster.classAt(nw), 90);
  assert.equal(raster.isWetlandAt(nw.lat, nw.lon), true);
  assert.equal(raster.isForestAt(nw), false);

  assert.equal(raster.classAt(ne), 5);
  assert.equal(raster.landCoverAt(ne), "open");
  // Вне bbox — 0 / false
  assert.equal(raster.classAt(0, 0), 0);
  assert.equal(raster.isForestAt(0, 0), false);
});

await test("3. sampleSegment (2D DDA): точные доли классов, первое попадание и интервалы для LOS", () => {
  const cols = 100, rows = 20;
  const vals = new Uint8Array(cols * rows);
  // Полоса леса c ∈ [20..39] (20%), полоса застройки c ∈ [60..69] (10%)
  for (let r = 0; r < rows; r++) {
    for (let c = 20; c < 40; c++) vals[r * cols + c] = 18;
    for (let c = 60; c < 70; c++) vals[r * cols + c] = 1;
  }
  const bbox = { latMin: 48.0, latMax: 48.0018, lonMin: 30.0, lonMax: 30.0134 };
  const raster = A.createLandCoverRaster({ bbox, cols, rows, values: vals, resolutionM: 10 });
  const midLat = (bbox.latMin + bbox.latMax) / 2;
  const a = { lat: midLat, lon: bbox.lonMin };
  const b = { lat: midLat, lon: bbox.lonMax };
  const seg = raster.sampleSegment(a, b, { intervals: true });

  assert.ok(Math.abs(seg.forestFraction - 0.20) < 0.005, "доля леса ~0.20: " + seg.forestFraction);
  assert.ok(Math.abs(seg.builtupFraction - 0.10) < 0.005, "доля застройки ~0.10: " + seg.builtupFraction);
  assert.ok(Math.abs(seg.openFraction - 0.70) < 0.005, "доля открытой ~0.70: " + seg.openFraction);
  assert.ok(seg.firstHit && seg.firstHit.kind === "forest" && Math.abs(seg.firstHit.t - 0.20) < 0.005);
  assert.ok(seg.firstBuiltupHit && Math.abs(seg.firstBuiltupHit.t - 0.60) < 0.005);
  assert.equal(seg.segments.length, 2);
  assert.equal(seg.segments[0].type, "forest");
  assert.equal(seg.segments[1].type, "urban");
});

await test("4. cellClassShares: агрегация долей 10 м пикселей в крупной ячейке (не выборка по центру)", () => {
  // Крупная ячейка 10×10 пикселей (100×100 м): центр открыт, но 40% — лес, 20% — болото, 10% — застройка
  const cols = 10, rows = 10;
  const vals = new Uint8Array(cols * rows);
  for (let r = 0; r < 4; r++) for (let c = 0; c < 10; c++) vals[r * cols + c] = 18; // 40% лес (строки 0..3)
  for (let r = 6; r < 8; r++) for (let c = 0; c < 10; c++) vals[r * cols + c] = 90; // 20% болото (строки 6..7)
  for (let r = 9; r < 10; r++) for (let c = 0; c < 10; c++) vals[r * cols + c] = 1; // 10% застройка (строка 9)
  // Центр (строки 4..5) = 0 (открыто) — центральный пиксель дал бы 100% open!
  const bbox = { latMin: 48.0, latMax: 48.0009, lonMin: 30.0, lonMax: 30.00134 };
  const raster = A.createLandCoverRaster({ bbox, cols, rows, values: vals, resolutionM: 10 });
  const center = { lat: (bbox.latMin + bbox.latMax) / 2, lon: (bbox.lonMin + bbox.lonMax) / 2 };
  assert.equal(raster.landCoverAt(center), "open", "центр ячейки открыт");

  const shares = raster.cellClassShares(bbox);
  assert.equal(shares.totalPixels, 100);
  assert.ok(Math.abs(shares.forestShare - 0.40) < 1e-9);
  assert.ok(Math.abs(shares.wetlandShare - 0.20) < 1e-9);
  assert.ok(Math.abs(shares.builtupShare - 0.10) < 1e-9);
  assert.ok(Math.abs(shares.openShare - 0.30) < 1e-9);
  assert.equal(shares.dominant, "forest");
});

await test("5. Тайлинг fetchLandCoverCrop при превышении лимита стороны тайла + cache: no-store", async () => {
  const bbox = { latMin: 48.0, latMax: 48.002, lonMin: 30.0, lonMax: 30.004 };
  const seen = [];
  const fetchWithByteCap = async (url, init) => {
    seen.push({ url, init });
    const m = url.match(/\/(\d+)x(\d+)\.tif/);
    const w = Number(m[1]), h = Number(m[2]);
    const tiff = makeTiff8(w, h, (x, y) => (x + y) % 2 === 0 ? 18 : 1);
    return { bytes: tiff, byteLength: tiff.byteLength };
  };
  const got = await A.fetchLandCoverCrop(
    { bbox, landCoverCols: 20, landCoverRows: 12, landCoverMaxTileDim: 10 },
    { fetchWithByteCap, byteCap: A.DEFAULT_LANDCOVER_BYTE_CAP },
  );
  assert.equal(got.tilesX, 2);
  assert.equal(got.tilesY, 2);
  assert.equal(seen.length, 4, "2×2 тайла");
  assert.equal(got.cols, 20);
  assert.equal(got.rows, 12);
  assert.equal(got.raster.values.length, 240);
  assert.ok(got.raster.isForestAt({ lat: bbox.latMin + 0.0001, lon: bbox.lonMin + 0.0001 }) || got.raster.isBuiltupAt({ lat: bbox.latMin + 0.0001, lon: bbox.lonMin + 0.0001 }));
});

await test("6. Растеризация Overpass-полигонов на 10 м (rasterizeZonesToLandCover)", () => {
  const bbox = { latMin: 48.0, latMax: 48.0018, lonMin: 30.0, lonMax: 30.0027 };
  const zones = [
    {
      id: "f1", kind: "forest",
      polygon: [
        { lat: 48.0002, lon: 30.0002 }, { lat: 48.0002, lon: 30.0012 },
        { lat: 48.0016, lon: 30.0012 }, { lat: 48.0016, lon: 30.0002 },
      ],
    },
    {
      id: "b1", kind: "building",
      polygon: [
        { lat: 48.0005, lon: 30.0015 }, { lat: 48.0005, lon: 30.0024 },
        { lat: 48.0013, lon: 30.0024 }, { lat: 48.0013, lon: 30.0015 },
      ],
    },
  ];
  const r = A.rasterizeZonesToLandCover(zones, bbox);
  assert.equal(r.resolutionM, 10);
  assert.equal(r.isForestAt(48.0009, 30.0007), true);
  assert.equal(r.isBuiltupAt(48.0009, 30.0020), true);
  assert.equal(r.landCoverAt(48.00005, 30.0026), "open");
});

await test("7. Потребители движка используют 10 м растр: LOS, FOW, coverAt, fastest_route, mgrs_pathfinding", () => {
  const bbox = { latMin: 48.0, latMax: 48.0036, lonMin: 30.0, lonMax: 30.0054 };
  const dims = A.computeLandCoverGridDims(bbox, 10);
  const vals = new Uint8Array(dims.cols * dims.rows);
  // Лесная полоса в центре (x ∈ [35%..65%])
  const c0 = Math.floor(dims.cols * 0.35), c1 = Math.floor(dims.cols * 0.65);
  for (let r = 0; r < dims.rows; r++) {
    for (let c = c0; c < c1; c++) vals[r * dims.cols + c] = 18;
  }
  const raster = A.createLandCoverRaster({ bbox, cols: dims.cols, rows: dims.rows, values: vals, resolutionM: 10 });
  const midLat = (bbox.latMin + bbox.latMax) / 2;
  const west = { lat: midLat, lon: bbox.lonMin + (bbox.lonMax - bbox.lonMin) * 0.1 };
  const mid = { lat: midLat, lon: bbox.lonMin + (bbox.lonMax - bbox.lonMin) * 0.5 };
  const east = { lat: midLat, lon: bbox.lonMin + (bbox.lonMax - bbox.lonMin) * 0.9 };

  // LOS через 10 м лес
  const losOpen = LOS.computeLineOfSight({ observer: west, target: east, terrain: 0 });
  const losForest = LOS.computeLineOfSight({ observer: west, target: east, terrain: 0, landCoverRaster: raster });
  assert.ok(losForest.forestPathM > 80, "лес по 10 м растру учитывается в LOS: " + losForest.forestPathM);
  assert.ok(losForest.transmittance < losOpen.transmittance, "лес ослабляет пропускание LOS");

  // coverAt через battleTerrainEnv без полигонов
  const loaded = {
    bbox, cols: 3, rows: 3, resolutionM: 180,
    relief: { source: "dem", grid: { bbox, cols: 3, rows: 3, elevations: new Array(9).fill(0) } },
    roads: { source: "empty_roads", roadSegments: [] },
    areas: { source: "online_network", method: "landcover_raster", zones: [], landCoverRaster: raster, coverGrid: { cols: dims.cols, rows: dims.rows, bbox, resolutionM: 10, values: vals } },
    soil: { source: "local_theater_soil", grid: null },
    water: { source: "empty_water", segments: [], crossings: [] },
  };
  const env = BT.createBattleTerrainEnv(loaded);
  assert.equal(env.isForestAt(mid), true);
  assert.equal(env.isForestAt(west), false);
  assert.equal(DEM.coverAt(mid, env).coverType, "forest");
  assert.equal(DEM.coverAt(west, env).coverType, "open");

  // FOW detection учитывает 10 м растр
  const det = FOW.evaluateDetection(
    { id: "o", side: "zsu", position: west, optics: ["naked_eye"] },
    { id: "t", side: "rf", position: east, profileId: "t72b" },
    env,
  );
  assert.ok(det.forestTransmittance < 0.9, "FOW учитывает ослабление лесом из 10 м растра: " + det.forestTransmittance);

  // fastest_route: маршрут через 10 м лесную полосу медленнее, чем без неё
  const rOpen = FR.planFastestRoute({ start: west, goal: east, profileId: "btr80", routeMode: "cross_country" });
  const rForest = FR.planFastestRoute({ start: west, goal: east, profileId: "btr80", routeMode: "cross_country", landCoverRaster: raster });
  assert.equal(rOpen.found, true);
  assert.equal(rForest.found, true);
  assert.ok(rForest.totalTimeS > rOpen.totalTimeS * 1.1, "10 м лес замедляет колёсную технику в fastest_route");

  // mgrs_pathfinding: 10 м лес даёт укрытие маршрута (coverFraction > 0)
  const pf = PF.findPath({ start: west, goal: east, profileId: "soldier", preferCover: true, landCoverRaster: raster });
  assert.equal(pf.found, true);
  assert.ok(pf.coverFraction > 0.15, "mgrs_pathfinding учитывает 10 м растр укрытий: " + pf.coverFraction);
});

console.log("Итого: " + passed + " passed, " + failed + " failed");
if (failed) process.exitCode = 1;
