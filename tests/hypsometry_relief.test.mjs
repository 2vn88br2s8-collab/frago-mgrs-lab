// Тесты гипсометрии, швейцарского рельефа и горизонталей.
import { readFileSync } from "node:fs";
import { suite, test, assert, assertEqual, assertNear, summarize } from "./harness.mjs";
import {
  sampleElevationField, sampleElevationFieldAsync, sampleBilinear, createElevationField,
  renderSwissReliefPixels, extractContours, contourStepsForZoom, HYPSOMETRY_LEGEND_STOPS, normalizeBounds,
} from "../src/hypsometry_relief.js";
import { latLonToUtm } from "../src/mgrs.js";
import { elevationAt, createLocalDatasetTerrainEnv } from "../src/terrain_dem.js";
import { createTerrainProviderRegistry } from "../src/terrain_providers.js";

const HOSTOMEL = { minEasting: 299000, maxEasting: 309000, minNorthing: 5603000, maxNorthing: 5613000, zone: "36U" };

function planeField(fn, cols = 33, rows = 33, spanM = 3200) {
  const g = new Float32Array(cols * rows);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const x = (c / (cols - 1)) * spanM;
    const y = -(r / (rows - 1)) * spanM; // север вверх
    g[r * cols + c] = fn(x, y);
  }
  return createElevationField(g, cols, rows, { minEasting: 0, maxEasting: spanM, minNorthing: 0, maxNorthing: spanM });
}

function pixel(img, w, x, y) { const o = (y * w + x) * 4; return { r: img[o], g: img[o + 1], b: img[o + 2], a: img[o + 3] }; }
const lumOf = (p) => 0.299 * p.r + 0.587 * p.g + 0.114 * p.b;

const asyncFab = await sampleElevationFieldAsync(HOSTOMEL, { cols: 8, rows: 8, registry: createTerrainProviderRegistry({ fetchers: { fabdem_v1_2: async () => 210 } }) });

suite("Поле высот и билинейная интерполяция");

test("sampleElevationField: размеры, Float32Array, min/max, север сверху", () => {
  const f = sampleElevationField(HOSTOMEL);
  assertEqual(f.cols, 96); assertEqual(f.rows, 96);
  assert(f.grid instanceof Float32Array);
  assertEqual(f.grid.length, 96 * 96);
  assert(f.maxM >= f.minM && Math.abs(f.spanM - (f.maxM - f.minM)) < 1e-9);
  assertNear(f.dxM, 10000 / 95, 1e-6);
  let mn = Infinity, mx = -Infinity;
  for (const z of f.grid) { mn = Math.min(mn, z); mx = Math.max(mx, z); }
  assertEqual(f.minM, mn); assertEqual(f.maxM, mx);
  // строка 0 соответствует северной кромке
  assertNear(f.grid[0], elevationAt(HOSTOMEL.minEasting, HOSTOMEL.maxNorthing), 0.02);
  assertNear(f.grid[95 * 96], elevationAt(HOSTOMEL.minEasting, HOSTOMEL.minNorthing), 0.02);
  const s = sampleElevationField(HOSTOMEL, { size: 32 });
  assertEqual(s.cols, 32); assertEqual(s.rows, 32);
});

test("sampleBilinear: точная на наклонной плоскости, без ступеней", () => {
  const f = planeField((x, y) => 100 + 0.01 * x + 0.004 * y);
  for (let i = 0; i <= 200; i++) {
    const u = i / 200, v = (i * 7 % 201) / 200;
    const x = u * 3200, y = -v * 3200;
    assertNear(sampleBilinear(f, u, v), 100 + 0.01 * x + 0.004 * y, 1e-3, "плоскость");
  }
  // соседние подпиксельные выборки отличаются плавно
  let prev = sampleBilinear(f, 0, 0.37);
  let maxJump = 0;
  for (let i = 1; i <= 3200; i++) {
    const z = sampleBilinear(f, i / 3200, 0.37);
    maxJump = Math.max(maxJump, Math.abs(z - prev));
    prev = z;
  }
  assert(maxJump < 0.02, "скачок " + maxJump);
  assertEqual(sampleBilinear(f, -5, 2), sampleBilinear(f, 0, 1), "ограничение диапазона");
});

test("sampleBilinear на DEM Гостомеля гладкая", () => {
  const f = sampleElevationField(HOSTOMEL, { cols: 48, rows: 48 });
  let prev = sampleBilinear(f, 0, 0.5);
  let maxJump = 0;
  for (let i = 1; i <= 4800; i++) {
    const z = sampleBilinear(f, i / 4800, 0.5);
    maxJump = Math.max(maxJump, Math.abs(z - prev));
    prev = z;
  }
  assert(maxJump < 0.1, "ступенька на DEM: " + maxJump);
});

suite("Границы области");

test("bounds в UTM и в широте/долготе согласованы", () => {
  const sw = { lat: 50.55, lon: 30.15 };
  const ne = { lat: 50.63, lon: 30.28 };
  const a = latLonToUtm(sw.lat, sw.lon, { zone: 36 });
  const b = latLonToUtm(ne.lat, ne.lon, { zone: 36 });
  const c = latLonToUtm(sw.lat, ne.lon, { zone: 36 });
  const d = latLonToUtm(ne.lat, sw.lon, { zone: 36 });
  // Изменение требования: универсальный код без места, зоны и полушария по умолчанию: UTM-bounds без зоны больше не получают зону 36 по умолчанию — зона и полушарие задаются явно.
  const utm = {
    zone: 36, hemisphere: "N",
    minEasting: Math.min(a.eastingM, b.eastingM, c.eastingM, d.eastingM),
    maxEasting: Math.max(a.eastingM, b.eastingM, c.eastingM, d.eastingM),
    minNorthing: Math.min(a.northingM, b.northingM, c.northingM, d.northingM),
    maxNorthing: Math.max(a.northingM, b.northingM, c.northingM, d.northingM),
  };
  const f1 = sampleElevationField(utm, { cols: 24, rows: 24 });
  const f2 = sampleElevationField({ minLat: sw.lat, maxLat: ne.lat, minLon: sw.lon, maxLon: ne.lon }, { cols: 24, rows: 24 });
  assertNear(f2.bounds.minEasting, utm.minEasting, 1e-6);
  assertNear(f2.bounds.maxNorthing, utm.maxNorthing, 1e-6);
  assertEqual(f2.bounds.zone, 36);
  for (let i = 0; i < f1.grid.length; i++) assertNear(f1.grid[i], f2.grid[i], 1e-3);
  const alt = normalizeBounds({ eastingMin: 10, eastingMax: 20, northingMin: 5, northingMax: 15 });
  assertEqual(alt.minEasting, 10); assertEqual(alt.maxNorthing, 15);
});

suite("Швейцарский рельеф");

test("склон к северо-западу светлее и теплее склона к юго-востоку (азимут 315°)", () => {
  // z = x - y: растёт на восток и юг, склон обращён на северо-запад
  const nw = planeField((x, y) => 150 + 0.02 * x - 0.02 * y);
  // z = -x + y: склон обращён на юго-восток
  const se = planeField((x, y) => 150 - 0.02 * x + 0.02 * y);
  const W = 64;
  const a = renderSwissReliefPixels(nw, { width: W, height: W });
  const b = renderSwissReliefPixels(se, { width: W, height: W });
  assert(a instanceof Uint8ClampedArray);
  assertEqual(a.length, W * W * 4);
  const pa = pixel(a, W, 32, 32);
  const pb = pixel(b, W, 32, 32);
  assert(lumOf(pa) > lumOf(pb) + 20, "яркость NW " + lumOf(pa) + " vs SE " + lumOf(pb));
  assert((pa.r - pa.b) > (pb.r - pb.b) + 20, "теплота NW " + (pa.r - pa.b) + " vs SE " + (pb.r - pb.b));
});

test("пирамида: северо-западный скат освещён, юго-восточный в тени", () => {
  const pyr = planeField((x, y) => 200 - 0.03 * Math.hypot(x - 1600, y + 1600));
  const W = 80;
  const img = renderSwissReliefPixels(pyr, { width: W, height: W });
  const nwPix = pixel(img, W, 24, 24);
  const sePix = pixel(img, W, 56, 56);
  assert(lumOf(nwPix) > lumOf(sePix) + 20, "NW " + lumOf(nwPix) + " SE " + lumOf(sePix));
  assert((nwPix.r - nwPix.b) > (sePix.r - sePix.b));
});

test("выраженный объём на перепаде 20 м, полупрозрачность 135..165, легенда", () => {
  // овраг глубиной 20 м
  const rav = planeField((x, y) => 140 - 20 * Math.exp(-((x - 1600) ** 2) / (2 * 250 ** 2)), 65, 65);
  assertNear(rav.spanM, 20, 0.5);
  const W = 160;
  const img = renderSwissReliefPixels(rav, { width: W, height: W, zFactor: 3.0 });
  let lo = 255, hi = 0;
  for (let i = 0; i < W * W; i++) { const l = lumOf(pixel(img, W, i % W, Math.floor(i / W))); lo = Math.min(lo, l); hi = Math.max(hi, l); }
  assert(hi - lo > 40, "контраст объёма мал: " + (hi - lo));
  for (let i = 3; i < img.length; i += 4) assert(img[i] >= 135 && img[i] <= 165, "alpha " + img[i]);
  const custom = renderSwissReliefPixels(rav, { alpha: 160 });
  assertEqual(custom[3], 160);
  assert(Array.isArray(HYPSOMETRY_LEGEND_STOPS) && HYPSOMETRY_LEGEND_STOPS.length >= 5);
  assertEqual(HYPSOMETRY_LEGEND_STOPS[0].t, 0);
  assertEqual(HYPSOMETRY_LEGEND_STOPS[HYPSOMETRY_LEGEND_STOPS.length - 1].t, 1);
  for (const s of HYPSOMETRY_LEGEND_STOPS) {
    assert(typeof s.css === "string" && typeof s.labelRu === "string");
    assert(s.r >= 0 && s.r <= 255 && s.g >= 0 && s.b <= 255);
  }
  // низины прохладнее гребней
  const low = HYPSOMETRY_LEGEND_STOPS[0], top = HYPSOMETRY_LEGEND_STOPS[HYPSOMETRY_LEGEND_STOPS.length - 1];
  assert(low.b - low.r > top.b - top.r);
  console.log("    контраст яркости на перепаде 20 м: " + (hi - lo).toFixed(1));
});

suite("Горизонтали");

test("Marching Squares: конический холм даёт окружности нужного радиуса", () => {
  // вершина 100 м в центре, спад 0.02 м/м; уровень L — окружность радиуса (100-L)/0.02
  const cone = planeField((x, y) => 100 - 0.02 * Math.hypot(x - 1600, y + 1600), 65, 65);
  const res = extractContours(cone, { minorStepM: 5, majorStepM: 20 });
  assertEqual(res.minorStepM, 5); assertEqual(res.majorStepM, 20);
  const c80 = res.contours.find((c) => c.elevationM === 80);
  assert(c80 && c80.segments.length > 20, "нет горизонтали 80 м");
  assertEqual(c80.isMajor, true);
  for (const s of c80.segments) {
    for (const [uu, vv] of [[s[0], s[1]], [s[2], s[3]]]) {
      const rr = Math.hypot(uu * 3200 - 1600, vv * 3200 - 1600);
      assertNear(rr, 1000, 12, "радиус");
    }
  }
  const c75 = res.contours.find((c) => c.elevationM === 75);
  assert(c75 && c75.isMajor === false);
  assert(c80.labels.length >= 1 && c80.labels.every((l) => / м$/.test(l.text) && l.text.startsWith("80")));
});

test("Marching Squares: линейный скат — вертикальные прямые", () => {
  const ramp = planeField((x) => 100 + x * 0.01, 41, 41); // 100..132 м
  const res = extractContours(ramp, { minorStepM: 2.5, majorStepM: 10 });
  const c = res.contours.find((q) => q.elevationM === 112.5);
  assert(c, "нет 112.5");
  for (const s of c.segments) { assertNear(s[0], 0.390625, 1e-4); assertNear(s[2], 0.390625, 1e-4); }
});

test("адаптивный шаг по масштабу и явные шаги", () => {
  assertEqual(contourStepsForZoom(16, 30).minorStepM, 2.5);
  assertEqual(contourStepsForZoom(15, 30).majorStepM, 10);
  assertEqual(contourStepsForZoom(16, 120).minorStepM, 5);
  assertEqual(contourStepsForZoom(14, 30).minorStepM, 5);
  assertEqual(contourStepsForZoom(13, 30).majorStepM, 20);
  assertEqual(contourStepsForZoom(12, 30).minorStepM, 10);
  assertEqual(contourStepsForZoom(10, 30).majorStepM, 50);
  const f = sampleElevationField(HOSTOMEL, { cols: 64, rows: 64 });
  const r15 = extractContours(f, { zoom: 15 });
  assert([2.5, 5].includes(r15.minorStepM)); assertEqual(r15.majorStepM, 10);
  const r13 = extractContours(f, { zoom: 13 });
  assertEqual(r13.minorStepM, 5); assertEqual(r13.majorStepM, 20);
  const r11 = extractContours(f, { zoom: 11 });
  assertEqual(r11.minorStepM, 10); assertEqual(r11.majorStepM, 50);
  const ex = extractContours(f, { zoom: 11, minorStepM: 2.5, majorStepM: 10 });
  assertEqual(ex.minorStepM, 2.5); assertEqual(ex.majorStepM, 10);
  for (const c of ex.contours) {
    for (const s of c.segments) for (const q of s) assert(Number.isFinite(q) && q >= 0 && q <= 1, "u,v вне [0,1]");
    if (c.isMajor) assert(c.labels.length >= 1 && c.labels.every((l) => l.text.endsWith(" м")), "подпись");
  }
});

suite("Интеграция с terrain_dem и terrain_providers");

test("реальная DEM Гостомеля и terrainEnv", () => {
  const f = sampleElevationField(HOSTOMEL, { cols: 32, rows: 32 });
  assert(f.spanM > 5, "перепад высот Гостомеля " + f.spanM);
  const env = createLocalDatasetTerrainEnv("hostomel");
  const g = sampleElevationField(HOSTOMEL, { cols: 16, rows: 16, useProviders: false, terrainEnv: env });
  assertEqual(g.source, "terrain_env");
  assertNear(g.grid[5 * 16 + 3], f.grid.length ? sampleBilinear(f, 3 / 15, 5 / 15) : 0, 0.5);
  const custom = sampleElevationField(HOSTOMEL, { cols: 8, rows: 8, getElevationM: (e, n) => 100 + (e - 299000) / 1000 });
  assertEqual(custom.source, "custom");
  assertNear(custom.minM, 100, 1e-4);
  assertNear(custom.maxM, 110, 1e-3);
});

test("провайдеры: офлайн-откат и мок FABDEM / GLO-30", () => {
  const off = sampleElevationField(HOSTOMEL, { cols: 12, rows: 12, registry: createTerrainProviderRegistry() });
  assertEqual(off.source, "offline_terrain_dem");
  const fab = createTerrainProviderRegistry({ fetchers: { fabdem_v1_2: () => 200, copernicus_glo30: () => 180 } });
  const ff = sampleElevationField(HOSTOMEL, { cols: 8, rows: 8, registry: fab });
  assertEqual(ff.source, "fabdem_v1_2");
  assertNear(ff.minM, 200, 1e-3);
  const glo = createTerrainProviderRegistry({ fetchers: { copernicus_glo30: () => ({ elevationM: 180 }) } });
  const gf = sampleElevationField(HOSTOMEL, { cols: 8, rows: 8, registry: glo });
  assertEqual(gf.source, "copernicus_glo30");
  assertNear(gf.maxM, 180, 1e-3);
  const broken = createTerrainProviderRegistry({ fetchers: { fabdem_v1_2: () => { throw new Error("нет сети"); } } });
  const bf = sampleElevationField(HOSTOMEL, { cols: 8, rows: 8, registry: broken });
  assertEqual(bf.source, "offline_terrain_dem");
    assert(asyncFab && asyncFab.source === "fabdem_v1_2", "async FABDEM");
  assertNear(asyncFab.minM, 210, 1e-3);
});

suite("Производительность, детерминизм, гигиена");

test("рендер 160×160 + горизонтали 64×64 быстрее 100 мс", () => {
  const f = sampleElevationField(HOSTOMEL, { cols: 64, rows: 64 });
  renderSwissReliefPixels(f, { width: 160, height: 160 });
  extractContours(f, { zoom: 15 });
  let best = Infinity;
  for (let k = 0; k < 5; k++) {
    const t0 = performance.now();
    renderSwissReliefPixels(f, { width: 160, height: 160 });
    extractContours(f, { zoom: 15 });
    best = Math.min(best, performance.now() - t0);
  }
  console.log("    производительность: " + best.toFixed(2) + " мс (лучшее из 5)");
  assert(best < 100, "слишком медленно: " + best);
});

test("детерминизм: повторные прогоны байт-в-байт совпадают", () => {
  const a = sampleElevationField(HOSTOMEL, { cols: 40, rows: 40 });
  const b = sampleElevationField(HOSTOMEL, { cols: 40, rows: 40 });
  assertEqual(Buffer.from(a.grid.buffer).toString("base64"), Buffer.from(b.grid.buffer).toString("base64"));
  const ra = renderSwissReliefPixels(a, { width: 90, height: 70 });
  const rb = renderSwissReliefPixels(b, { width: 90, height: 70 });
  assertEqual(Buffer.from(ra.buffer).toString("base64"), Buffer.from(rb.buffer).toString("base64"));
  assertEqual(JSON.stringify(extractContours(a, { zoom: 15 })), JSON.stringify(extractContours(b, { zoom: 15 })));
});

test("гигиена исходников", () => {
  const files = ["../src/hypsometry_relief.js", "./hypsometry_relief.test.mjs"];
  const forbidden = String.fromCharCode(0x411, 0x420, 0x41e);
  for (const f of files) {
    const s = readFileSync(new URL(f, import.meta.url), "utf8");
    assert(!s.includes("Math." + "random("), f + ": Math.random");
    assert(!/https?:\/\//.test(s), f + ": ссылка");
    assert(!new RegExp("h" + "ex", "i").test(s), f + ": сеточный термин");
    assert(!new RegExp("г" + "екс", "i").test(s), f + ": сеточный термин (рус.)");
    assert(!s.includes(forbidden), f + ": запрещённая аббревиатура");
    assert(!/\b(" + "docu" + "ment|win" + "dow|navig" + "ator)\b/.test(s), f + ": DOM");
    const imports = [...s.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]);
    for (const i of imports) assert(i.startsWith("./") || i.startsWith("../") || i.startsWith("node:"), f + ": внешняя библиотека " + i);
  }
});

const pending = [];
for (const c of pending) { await c; }

const { results, passed, failed, total } = summarize();
let cur = "";
for (const r of results) {
  if (r.suite !== cur) { cur = r.suite; console.log("\n[" + cur + "]"); }
  console.log("  " + (r.ok ? "PASS" : "FAIL") + "  " + r.name);
  if (!r.ok) console.log(String(r.error).split("\n").slice(0, 8).map((l) => "        " + l).join("\n"));
}
console.log("\n[hypsometry_relief] Итого: " + passed + "/" + total + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);
