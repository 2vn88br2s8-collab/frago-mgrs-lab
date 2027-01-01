import assertNode from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { suite, test, assert, assertEqual, assertNear, assertThrows, summarize } from "./harness.mjs";
import * as M from "../src/mgrs.js";

// Эталоны получены независимо: mgrs 1.5/1.7 (Geotrans, NGA) и pyproj 3.8 (PROJ), WGS-84.
const REF = [
  { lat: 50.6035, lon: 30.1919, mgrs: "36UUB0129709498", e: 301297.5273000917, n: 5609498.29429055, zone: 36, hemi: "N" },
  { lat: 50.626, lon: 30.102, mgrs: "36UTB9503512244", e: 295035.0641639099, n: 5612244.541753387, zone: 36, hemi: "N" },
  { lat: 50.4501, lon: 30.5234, mgrs: "36UUA2418291607" },
  { lat: 0, lon: 3, mgrs: "31NEA0000000000", e: 500000, n: 0, zone: 31, hemi: "N" },
  { lat: -33.8568, lon: 151.2153, mgrs: "56HLH3490052288", e: 334900.56965226424, n: 6252288.752888294, zone: 56, hemi: "S" },
  { lat: 60, lon: 5.9, mgrs: "32VLM2713155462", e: 327131.36387748364, n: 6655462.683925023, zone: 32, hemi: "N" },
  { lat: -0.1, lon: -0.1, mgrs: "30MZE2283588932" },
  { lat: 40, lon: -75, mgrs: "18TWK0000027757", e: 500000, n: 4427757.218738374, zone: 18, hemi: "N" },
  { lat: -34.6, lon: -58.4, mgrs: "21HUB7162470423", e: 371624.54419030336, n: 6170423.240398882, zone: 21, hemi: "S" },
  { lat: 10, lon: 10, mgrs: "32PPS0960005578" },
  { lat: 51.5, lon: -0.1, mgrs: "30UYC0127709417" },
  { lat: 0, lon: 30.5, mgrs: "36NTF2172300000" },
  { lat: -45, lon: 30.5, mgrs: "36GUR0296114008" },
  { lat: 70, lon: 25, mgrs: "35WMT2366967125" },
  { lat: 48, lon: 30.2, mgrs: "36UTU9114120094" },
  { lat: 56, lon: 30.2, mgrs: "36VUH2539609617" },
  { lat: -79.9, lon: 10, mgrs: "32CNS1957629407" },
  { lat: 83.9, lon: 10, mgrs: "33XVP4075419502" },
  { lat: 61, lon: 3.2, mgrs: "32VJN8658676679" },
  { lat: 61, lon: 4.8, mgrs: "32VKN7294770070", e: 272947.3534368994, n: 6770070.662521965, zone: 32, hemi: "N" },
  { lat: 78.2, lon: 15.6, mgrs: "33XWG1369680760" },
  { lat: -10, lon: -140, mgrs: "07LFJ0960094421" },
  { lat: 50.6035, lon: 31.9999, mgrs: "36UVB2922706211" },
  { lat: 50.6035, lon: 32.0001, mgrs: "36UVB2924106211" },
];

// Независимый некэшируемый эталон преобразования MGRS -> UTM.
function uncachedMgrsToUtm(mgrsStr, opts = {}) {
  const p = M.parseMgrs(mgrsStr);
  const cols = ["ABCDEFGH", "JKLMNPQR", "STUVWXYZ"][(p.zone - 1) % 3];
  const colIdx = cols.indexOf(p.column);
  if (colIdx < 0) throw new RangeError("Invalid column: " + p.column);
  const rowIdx = ["ABCDEFGHJKLMNPQRSTUV", "FGHJKLMNPQRSTUVABCDE"][(p.zone - 1) % 2].indexOf(p.row);
  const mult = 10 ** (5 - p.digits);
  const eOff = p.digits ? Number(p.eastingDigits) * mult : 0;
  const nOff = p.digits ? Number(p.northingDigits) * mult : 0;
  const south = -80 + 8 * "CDEFGHJKLMNPQRSTUVWX".indexOf(p.band);
  M.clearMgrsCaches();
  const bandSouth = M.latLonToUtm(south, M.centralMeridianDeg(p.zone), { zone: p.zone });
  const nBand = Math.floor(bandSouth.northingM / 100000) * 100000;
  let northingM = rowIdx * 100000 + nOff;
  while (northingM < nBand - 100000) northingM += 2000000;
  let eastingM = (colIdx + 1) * 100000 + eOff;
  if (opts.anchor !== "sw") {
    eastingM += p.precisionM / 2;
    northingM += p.precisionM / 2;
  }
  return {
    zone: p.zone,
    hemisphere: south >= 0 ? "N" : "S",
    eastingM,
    northingM,
    band: p.band,
    precisionM: p.precisionM,
    square: p.column + p.row,
  };
}

export function run() {
  suite("mgrs");
  const startIndex = summarize().results.length;

  test("WGS-84 -> UTM совпадает с PROJ до миллиметра", () => {
    for (const r of REF.filter((x) => x.e !== undefined)) {
      const u = M.latLonToUtm(r.lat, r.lon);
      assertEqual(u.zone, r.zone, `zone ${r.lat},${r.lon}`);
      assertEqual(u.hemisphere, r.hemi, "hemisphere");
      assertNear(u.eastingM, r.e, 0.001, `easting ${r.lat},${r.lon}`);
      assertNear(u.northingM, r.n, 0.001, `northing ${r.lat},${r.lon}`);
    }
  });

  test("WGS-84 -> MGRS 1 м совпадает с GeoTrans (включая южное полушарие, Норвегию, Шпицберген, зоны 1..9)", () => {
    for (const r of REF) assertEqual(M.latLonToMgrs(r.lat, r.lon, 1), r.mgrs, `${r.lat},${r.lon}`);
  });

  test("Гостомель: аэропорт в зоне 36U, квадрат UB (36U UA — центр Киева)", () => {
    const h = M.latLonToMgrs(50.6035, 30.1919, 1);
    assert(h.startsWith("36UUB"), h);
    assert(M.latLonToMgrs(50.4501, 30.5234, 1).startsWith("36UUA"));
  });

  test("UTM -> WGS-84 обратное преобразование < 1 мм", () => {
    for (const r of REF) {
      const u = M.latLonToUtm(r.lat, r.lon);
      const ll = M.utmToLatLon(u.zone, u.hemisphere, u.eastingM, u.northingM);
      assertNear(ll.lat, r.lat, 1e-8, "lat");
      assertNear(ll.lon, r.lon, 1e-8, "lon");
    }
  });

  test("MGRS -> lat/lon: центр квадрата 1 м, ошибка <= 0.71 м", () => {
    for (const r of REF) {
      const back = M.mgrsToLatLon(r.mgrs);
      const d = M.distanceMeters({ lat: r.lat, lon: r.lon }, back);
      assert(d <= Math.SQRT1_2 + 0.01, `${r.mgrs} roundtrip ${d}`);
    }
  });

  test("Точность 1 м / 10 м / 100 м / 1 км: усечение и длина", () => {
    const full = "36UUB0129709498";
    assertEqual(M.latLonToMgrs(50.6035, 30.1919, 1), full);
    assertEqual(M.latLonToMgrs(50.6035, 30.1919, 10), "36UUB01290949");
    assertEqual(M.latLonToMgrs(50.6035, 30.1919, 100), "36UUB012094");
    assertEqual(M.latLonToMgrs(50.6035, 30.1919, 1000), "36UUB0109");
    assertEqual(M.latLonToMgrs(50.6035, 30.1919, 100000), "36UUB");
    for (const [prec, tol] of [[1, 1], [10, 10], [100, 100], [1000, 1000]]) {
      const s = M.latLonToMgrs(50.6035, 30.1919, prec);
      const back = M.mgrsToLatLon(s);
      assertEqual(back.precisionM, prec);
      const d = M.distanceMeters({ lat: 50.6035, lon: 30.1919 }, back);
      assert(d <= prec * Math.SQRT1_2 + 0.01, `precision ${prec}: ${d}`);
      const sw = M.mgrsToUtm(s, { anchor: "sw" });
      const c = M.mgrsToUtm(s);
      assertNear(c.eastingM - sw.eastingM, prec / 2, 1e-6);
    }
    assertThrows(() => M.latLonToMgrs(50, 30, 7), "unsupported precision must throw");
  });

  test("Разбор MGRS: пробелы, отказ на неверных строках", () => {
    const a = M.mgrsToUtm("36U UB 01297 09498");
    const b = M.mgrsToUtm("36UUB0129709498");
    assertNear(a.eastingM, b.eastingM, 1e-9);
    assertThrows(() => M.mgrsToUtm("36UIB0129709498"));
    assertThrows(() => M.mgrsToUtm("36UUB012970949"));
    assertThrows(() => M.mgrsToUtm("99UUB0129709498"));
    assertThrows(() => M.latLonToMgrs(85, 10));
  });

  test("Южное полушарие: northing со смещением 10 000 км, полушарие S", () => {
    const u = M.mgrsToUtm("56HLH3490052288");
    assertEqual(u.hemisphere, "S");
    assert(u.northingM > 6000000 && u.northingM < 7000000);
    const ll = M.mgrsToLatLon("21HUB7162470423");
    assert(ll.lat < 0 && ll.lon < 0);
  });

  test("Границы зон: 36/37 по 36°E и принудительная зона", () => {
    assertEqual(M.utmZoneFor(50.6, 35.9999), 36);
    assertEqual(M.utmZoneFor(50.6, 36.0), 37);
    assertEqual(M.utmZoneFor(50.6, 31.9999), 36);
    const forced = M.latLonToUtm(50.6035, 32.0001, { zone: 36 });
    assertEqual(forced.zone, 36);
    const ll = M.utmToLatLon(36, "N", forced.eastingM, forced.northingM);
    assertNear(ll.lon, 32.0001, 1e-8);
  });

  test("Расстояние и дирекционный угол в градусах и тысячных НАТО", () => {
    const a = { lat: 50.6035, lon: 30.1919 };
    const north = M.offsetMeters(a, 0, 1000);
    const east = M.offsetMeters(a, 1000, 0);
    const west = M.offsetMeters(a, -500, 0);
    const south = M.offsetMeters(a, 0, -250);
    assertNear(M.distanceMeters(a, north), 1000, 1e-6);
    assertNear(M.distanceMeters(a, east), 1000, 1e-6);
    assertNear(M.azimuthDeg(a, north), 0, 1e-9);
    assertNear(M.azimuthDeg(a, east), 90, 1e-9);
    assertNear(M.azimuthDeg(a, south), 180, 1e-9);
    assertNear(M.azimuthDeg(a, west), 270, 1e-9);
    assertNear(M.azimuthMils(a, east), 1600, 1e-9);
    assertNear(M.azimuthMils(a, south), 3200, 1e-9);
    const ne = M.offsetMeters(a, 100, 100);
    assertNear(M.azimuthMils(a, ne), 800, 1e-6);
    assertNear(M.distanceMeters(a, ne), Math.hypot(100, 100), 1e-6);
    // 1° широты ~ 111.2 км
    assertNear(M.distanceMeters({ lat: 50, lon: 30 }, { lat: 51, lon: 30 }), 111229, 60);
  });

  test("offsetMeters возвращает обновлённые UTM + MGRS + lat/lon", () => {
    const p = M.offsetMeters("36UUB0129709498", 100, 0);
    assertEqual(p.mgrs, "36UUB0139709498");
    assert(p.utm.zone === 36 && typeof p.lat === "number" && typeof p.lon === "number");
    const back = M.offsetMeters(p, -100, 0);
    assertNear(M.distanceMeters(back, "36UUB0129709498"), 0, 1e-6);
  });

  test("Мост к устаревшей сетке: квадраты 100 м и гексы odd-q, обратимость", () => {
    // Изменение требования: универсальный код без места, зоны и полушария по умолчанию: якорь устаревшей сетки задаётся явно (раньше — неявный якорь Гостомеля).
    const legacyAnchor = { anchor: M.LOCAL_DATASET_LEGACY_ANCHOR };
    for (const [col, row] of [[0, 0], [10, 20], [92, 60], [184, 119]]) {
      const c = M.gridCellToMgrs(col, row, { ...legacyAnchor, cellSizeM: 100 });
      const back = M.mgrsToGridCell(c.mgrs, { ...legacyAnchor, cellSizeM: 100 });
      assertEqual(back.col, col, "square col");
      assertEqual(back.row, row, "square row");
    }
    const origin = M.gridCellToMgrs(0, 0, { ...legacyAnchor, grid: "hex" });
    // центр гекса (0,0): 57.735 м на восток и 50 м на юг от СЗ угла -> MGRS 36UTB
    assert(origin.mgrs.startsWith("36UTB"), origin.mgrs);
    assertNear(origin.utm.eastingM, 295035.064 + 57.735, 0.05);
    assertNear(origin.utm.northingM, 5612244.542 - 50, 0.05);
    for (const [col, row] of [[0, 0], [1, 0], [3, 5], [50, 77], [184, 119]]) {
      const c = M.gridCellToMgrs(col, row, { ...legacyAnchor, grid: "hex" });
      const back = M.mgrsToGridCell(c, { ...legacyAnchor, grid: "hex" });
      assertEqual(back.col, col, "hex col");
      assertEqual(back.row, row, "hex row");
      const byStr = M.mgrsToGridCell(c.mgrs, { ...legacyAnchor, grid: "hex" });
      assertEqual(byStr.col, col);
      assertEqual(byStr.row, row);
    }
    // сосед по горизонтали в гекс-сетке — ровно 100 м
    const h1 = M.gridCellToMgrs(4, 4, { ...legacyAnchor, grid: "hex" });
    const h2 = M.gridCellToMgrs(4, 5, { ...legacyAnchor, grid: "hex" });
    assertNear(M.distanceMeters(h1, h2), 100, 0.01);
  });
  test("Кэш MGRS -> UTM: полный результат, порядок полей и изоляция мутаций", () => {
    const same = (actual, expected, label) => {
      assertNode.deepStrictEqual(actual, expected, label);
      assertNode.deepStrictEqual(Object.keys(actual), Object.keys(expected), label + ": порядок полей");
      assertNode.notStrictEqual(actual, expected, label + ": отдельный объект");
    };
    const mutate = (obj) => {
      for (const k of Object.keys(obj)) obj[k] = null;
      obj.extra = true;
    };
    M.clearMgrsCaches();
    const known = {
      zone: 36, hemisphere: "N", eastingM: 301297.5, northingM: 5609498.5,
      band: "U", precisionM: 1, square: "UB",
    };
    same(M.mgrsToUtm("36UUB0129709498"), known, "36UUB0129709498 первый вызов");
    same(M.mgrsToUtm("36UUB0129709498"), known, "36UUB0129709498 вызов из кэша");
    for (const r of REF) {
      for (const precision of [1, 10, 100, 1000, 100000]) {
        const g = M.latLonToMgrs(r.lat, r.lon, precision);
        for (const opts of [{}, { anchor: "center" }, { anchor: "sw" }]) {
          const expected = uncachedMgrsToUtm(g, opts);
          const label = g + " " + (opts.anchor ?? "default");
          M.clearMgrsCaches();
          const first = M.mgrsToUtm(g, opts);
          same(first, expected, label + " первый вызов");
          const cached = M.mgrsToUtm(g, opts);
          same(cached, expected, label + " вызов из кэша");
          assertNode.notStrictEqual(first, cached);
          mutate(first);
          const afterFirst = M.mgrsToUtm(g, opts);
          same(afterFirst, expected, label + " после изменения первого результата");
          mutate(cached);
          mutate(afterFirst);
          same(M.mgrsToUtm(g, opts), expected, label + " после изменения кэшированного результата");
        }
        const expected = uncachedMgrsToUtm(g);
        same(M.toUtm(g), expected, g + " toUtm строка");
      }
    }
  });

  test("Кэши и быстрые пути latLonToUtm, utmToLatLon и toUtm возвращают полные независимые объекты", () => {
    const check = (call, expected, label) => {
      M.clearMgrsCaches();
      const first = call();
      const cached = call();
      for (const actual of [first, cached]) {
        assertNode.deepStrictEqual(actual, expected, label);
        assertNode.deepStrictEqual(Object.keys(actual), Object.keys(expected), label + ": порядок полей");
      }
      assertNode.notStrictEqual(first, cached, label);
      for (const k of Object.keys(first)) first[k] = null;
      assertNode.deepStrictEqual(call(), expected, label + ": изменение первого результата");
      for (const k of Object.keys(cached)) cached[k] = null;
      assertNode.deepStrictEqual(call(), expected, label + ": изменение повторного результата");
    };
    for (const r of REF) {
      const label = r.lat + "," + r.lon;
      M.clearMgrsCaches();
      const u = M.latLonToUtm(r.lat, r.lon);
      const zone = M.utmZoneFor(r.lat, r.lon);
      const expectedU = {
        zone,
        hemisphere: r.lat >= 0 ? "N" : "S",
        eastingM: u.eastingM,
        northingM: u.northingM,
        band: M.latitudeBand(r.lat),
      };
      if (r.e !== undefined) {
        assertNear(u.eastingM, r.e, 0.001, label);
        assertNear(u.northingM, r.n, 0.001, label);
      }
      check(() => M.latLonToUtm(r.lat, r.lon), expectedU, label + " latLonToUtm");

      M.clearMgrsCaches();
      const ll = M.utmToLatLon(u.zone, u.hemisphere, u.eastingM, u.northingM);
      assertNear(ll.lat, r.lat, 1e-8, label);
      assertNear(ll.lon, r.lon, 1e-8, label);
      check(() => M.utmToLatLon(u.zone, u.hemisphere, u.eastingM, u.northingM),
        { lat: ll.lat, lon: ll.lon }, label + " utmToLatLon");

      const input = { utm: { ...u, square: "ignored" } };
      check(() => M.toUtm(input), M.toUtm({ ...u }), label + " toUtm");
      // Изменение требования: универсальный код без места, зоны и полушария по умолчанию: полушарие без широты задаётся явно ("N"), раньше подставлялось "N" по умолчанию.
      const noHemi = { zone: u.zone, hemisphere: "N", eastingM: u.eastingM, northingM: u.northingM };
      check(() => M.toUtm({ utm: { ...noHemi } }),
        { zone: u.zone, hemisphere: "N", eastingM: u.eastingM, northingM: u.northingM },
        label + " toUtm без полушария");
    }
  });

  return summarize().results.slice(startIndex);

}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const results = run();
  for (const r of results) {
    console.log((r.ok ? "PASS" : "FAIL") + " [" + r.suite + "] " + r.name + (r.ok ? "" : "\n" + r.error));
  }
  const passed = results.filter((r) => r.ok).length;
  console.log(passed + "/" + results.length);
  if (passed !== results.length) process.exitCode = 1;
}
