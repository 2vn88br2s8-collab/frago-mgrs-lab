// Гипсометрия, «швейцарский рельеф» (hillshade) и горизонтали (Marching Squares).
// Чистый детерминированный ES-модуль без DOM и внешних библиотек.
//
// Соглашение о координатах (единое для всех функций модуля):
//   u ∈ [0, 1] — слева направо (запад → восток), easting = minEasting + u * (maxEasting - minEasting);
//   v ∈ [0, 1] — сверху вниз (север → юг),       northing = maxNorthing - v * (maxNorthing - minNorthing).
//   Строка 0 матрицы grid — северная кромка (maxNorthing), столбец 0 — западная (minEasting).
//   Узлы сетки лежат на кромках: узел (col, row) имеет u = col / (cols - 1), v = row / (rows - 1).
//   Свет «с северо-запада» (азимут 315°) приходит из левого верхнего угла изображения.

import { resolveHemisphere, latLonToUtm } from "./mgrs.js";
import { createLocalDatasetTerrainEnv, elevationAt as demElevationAt, getActiveAoGridFrame } from "./terrain_dem.js";
import { queryTerrainSampleSync, queryTerrainSample } from "./terrain_providers.js";

const DEG = Math.PI / 180;
// Зона UTM по умолчанию не фиксирована: без явной зоны берётся зона активной сетки AO.
function activeZone() {
  const f = getActiveAoGridFrame();
  return f && Number.isInteger(f.zone) ? f.zone : null;
}

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const isNum = (v) => typeof v === "number" && Number.isFinite(v);

function firstNum(...vals) {
  for (const v of vals) if (isNum(v)) return v;
  return undefined;
}

function parseZone(z) {
  if (Number.isInteger(z) && z >= 1 && z <= 60) return z;
  if (typeof z === "string") {
    const m = z.trim().match(/^(\d{1,2})/);
    if (m) {
      const n = Number(m[1]);
      if (n >= 1 && n <= 60) return n;
    }
  }
  return null;
}

/**
 * Приводит bounds к прямоугольнику UTM { minEasting, maxEasting, minNorthing, maxNorthing, zone }.
 * Поддерживает ключи minEasting/…, eastingMin/…, minE/maxE/minN/maxN и широту/долготу minLat/maxLat/minLon/maxLon.
 */
export function normalizeBounds(bounds, opts = {}) {
  if (!bounds || typeof bounds !== "object") throw new TypeError("bounds: ожидается объект с границами области");
  let zone = parseZone(opts.zone ?? bounds.zone ?? bounds.gridZone);
  let minE = firstNum(bounds.minEasting, bounds.eastingMin, bounds.minEastingM, bounds.eastingMinM, bounds.minE, bounds.west);
  let maxE = firstNum(bounds.maxEasting, bounds.eastingMax, bounds.maxEastingM, bounds.eastingMaxM, bounds.maxE, bounds.east);
  let minN = firstNum(bounds.minNorthing, bounds.northingMin, bounds.minNorthingM, bounds.northingMinM, bounds.minN, bounds.south);
  let maxN = firstNum(bounds.maxNorthing, bounds.northingMax, bounds.maxNorthingM, bounds.northingMaxM, bounds.maxN, bounds.north);
  let kind = "utm";
  if (!(isNum(minE) && isNum(maxE) && isNum(minN) && isNum(maxN))) {
    const minLat = firstNum(bounds.minLat, bounds.latMin, bounds.south);
    const maxLat = firstNum(bounds.maxLat, bounds.latMax, bounds.north);
    const minLon = firstNum(bounds.minLon, bounds.lonMin, bounds.west);
    const maxLon = firstNum(bounds.maxLon, bounds.lonMax, bounds.east);
    if (!(isNum(minLat) && isNum(maxLat) && isNum(minLon) && isNum(maxLon))) {
      throw new RangeError("bounds: нужны minEasting/maxEasting/minNorthing/maxNorthing или minLat/maxLat/minLon/maxLon");
    }
    kind = "latlon";
    // зона по центру bounds, если зона не задана явно
    if (zone === null) zone = latLonToUtm((minLat + maxLat) / 2, (minLon + maxLon) / 2).zone;
    const corners = [
      latLonToUtm(minLat, minLon, { zone }),
      latLonToUtm(minLat, maxLon, { zone }),
      latLonToUtm(maxLat, minLon, { zone }),
      latLonToUtm(maxLat, maxLon, { zone }),
    ];
    minE = Math.min(...corners.map((c) => c.eastingM));
    maxE = Math.max(...corners.map((c) => c.eastingM));
    minN = Math.min(...corners.map((c) => c.northingM));
    maxN = Math.max(...corners.map((c) => c.northingM));
  }
  if (zone === null) zone = activeZone();
  // UTM-bounds без зоны и без активной сетки: зона неизвестна (null), координаты уже в метрах сетки.
  if (maxE < minE) [minE, maxE] = [maxE, minE];
  if (maxN < minN) [minN, maxN] = [maxN, minN];
  if (!(maxE > minE) || !(maxN > minN)) throw new RangeError("bounds: область должна иметь ненулевую ширину и высоту");
  // Полушарие: явное, по широтной зоне в строке зоны (номер + буква MGRS), по широте bounds, иначе активная сетка AO, иначе null.
  let hemisphere = null;
  const hRaw = opts.hemisphere ?? bounds.hemisphere;
  if (hRaw === "N" || hRaw === "S") hemisphere = hRaw;
  else if (hRaw !== undefined && hRaw !== null) hemisphere = resolveHemisphere(hRaw);
  if (!hemisphere) {
    for (const z of [opts.zone, bounds.zone, bounds.gridZone]) {
      const m = typeof z === "string" ? z.trim().match(/^\d{1,2}\s*([C-HJ-NP-X])/i) : null;
      if (m) { hemisphere = m[1].toUpperCase() >= "N" ? "N" : "S"; break; }
    }
  }
  if (!hemisphere && kind === "latlon") {
    const cLat = (firstNum(bounds.minLat, bounds.latMin, bounds.south) + firstNum(bounds.maxLat, bounds.latMax, bounds.north)) / 2;
    hemisphere = resolveHemisphere({ lat: cLat });
  }
  if (!hemisphere) { const f = getActiveAoGridFrame(); if (f) hemisphere = f.hemisphere; }
  return { minEasting: minE, maxEasting: maxE, minNorthing: minN, maxNorthing: maxN, zone, hemisphere, inputKind: kind };
}

function gridDims(opts) {
  const size = isNum(opts.size) ? opts.size : undefined;
  let cols = Math.round(firstNum(opts.cols, size, 96));
  let rows = Math.round(firstNum(opts.rows, size, 96));
  cols = clamp(cols, 2, 4096);
  rows = clamp(rows, 2, 4096);
  return { cols, rows };
}

function nodeEN(b, cols, rows, col, row) {
  const e = b.minEasting + (col / (cols - 1)) * (b.maxEasting - b.minEasting);
  const n = b.maxNorthing - (row / (rows - 1)) * (b.maxNorthing - b.minNorthing);
  return [e, n];
}

function finishField(b, cols, rows, grid, source, sourceCounts) {
  let minM = Infinity;
  let maxM = -Infinity;
  for (let i = 0; i < grid.length; i++) {
    const z = grid[i];
    if (z < minM) minM = z;
    if (z > maxM) maxM = z;
  }
  return {
    cols,
    rows,
    grid,
    minM,
    maxM,
    spanM: maxM - minM,
    dxM: (b.maxEasting - b.minEasting) / (cols - 1),
    dyM: (b.maxNorthing - b.minNorthing) / (rows - 1),
    widthM: b.maxEasting - b.minEasting,
    heightM: b.maxNorthing - b.minNorthing,
    source,
    sourceCounts,
    bounds: { minEasting: b.minEasting, maxEasting: b.maxEasting, minNorthing: b.minNorthing, maxNorthing: b.maxNorthing, zone: b.zone },
    orientation: "north_up",
  };
}

function summarizeSources(counts, fallback) {
  const keys = Object.keys(counts).sort();
  if (keys.length === 0) return fallback;
  if (keys.length === 1) return keys[0];
  keys.sort((a, b) => counts[b] - counts[a] || (a < b ? -1 : 1));
  return "mixed:" + keys.join("+");
}

function demFromEnv(opts) {
  if (opts.terrainEnv && typeof opts.terrainEnv.elevationAt === "function") {
    return { fn: (e, n) => opts.terrainEnv.elevationAt(e, n), source: "terrain_env" };
  }
  if (opts.terrainEnv && typeof opts.terrainEnv.terrain?.elevationAt === "function") {
    return { fn: (e, n) => opts.terrainEnv.terrain.elevationAt(e, n), source: "terrain_env" };
  }
  return { fn: (e, n) => demElevationAt(e, n), source: "offline_terrain_dem" };
}

function safeZ(z, fallbackFn, e, n) {
  if (isNum(z)) return z;
  const f = fallbackFn(e, n);
  return isNum(f) ? f : 0;
}

/**
 * Регулярная матрица высот Float32Array (cols × rows, по умолчанию 96 × 96).
 * Приоритет источника высот:
 *   1) opts.getElevationM(easting, northing);
 *   2) провайдеры src/terrain_providers.js (FABDEM v1.2 → Copernicus GLO-30 → офлайн terrain_dem),
 *      синхронно через queryTerrainSampleSync (opts.registry — свой реестр; opts.useProviders === false — пропустить);
 *   3) opts.terrainEnv.elevationAt или createLocalDatasetTerrainEnv(id набора) из src/terrain_dem.js.
 */
export function sampleElevationField(bounds, opts = {}) {
  const b = normalizeBounds(bounds, opts);
  const { cols, rows } = gridDims(opts);
  const grid = new Float32Array(cols * rows);
  const counts = {};
  const bump = (k) => { counts[k] = (counts[k] ?? 0) + 1; };
  const env = demFromEnv(opts);

  let mode = "providers";
  if (typeof opts.getElevationM === "function") mode = "custom";
  else if (opts.useProviders === false && !opts.registry) mode = "dem";

  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const [e, n] = nodeEN(b, cols, rows, col, row);
      let z;
      if (mode === "custom") {
        z = opts.getElevationM(e, n);
        bump("custom");
        z = safeZ(z, env.fn, e, n);
      } else if (mode === "providers") {
        let s = null;
        try {
          s = opts.registry && typeof opts.registry.queryTerrainSampleSync === "function"
            ? opts.registry.queryTerrainSampleSync({ eastingM: e, northingM: n, zone: b.zone ?? undefined, hemisphere: b.hemisphere ?? undefined })
            : queryTerrainSampleSync({ eastingM: e, northingM: n, zone: b.zone ?? undefined, hemisphere: b.hemisphere ?? undefined });
        } catch { s = null; }
        if (s && isNum(s.elevationM)) {
          z = s.elevationM;
          bump(s.demSource ?? "terrain_providers");
        } else {
          z = safeZ(NaN, env.fn, e, n);
          bump(env.source);
        }
      } else {
        z = safeZ(env.fn(e, n), (ee, nn) => demElevationAt(ee, nn), e, n);
        bump(env.source);
      }
      grid[row * cols + col] = z;
    }
  }
  return finishField(b, cols, rows, grid, summarizeSources(counts, env.source), counts);
}

/**
 * Асинхронный вариант: использует асинхронные загрузчики провайдеров (queryTerrainSample),
 * если они заданы; иначе ведёт себя как sampleElevationField.
 */
export async function sampleElevationFieldAsync(bounds, opts = {}) {
  if (typeof opts.getElevationM === "function" || (opts.useProviders === false && !opts.registry)) {
    return sampleElevationField(bounds, opts);
  }
  const b = normalizeBounds(bounds, opts);
  const { cols, rows } = gridDims(opts);
  const grid = new Float32Array(cols * rows);
  const counts = {};
  const env = demFromEnv(opts);
  const reg = opts.registry;
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const [e, n] = nodeEN(b, cols, rows, col, row);
      let s = null;
      try {
        s = reg && typeof reg.queryTerrainSample === "function"
          ? await reg.queryTerrainSample({ eastingM: e, northingM: n, zone: b.zone ?? undefined, hemisphere: b.hemisphere ?? undefined })
          : await queryTerrainSample({ eastingM: e, northingM: n, zone: b.zone ?? undefined, hemisphere: b.hemisphere ?? undefined });
      } catch { s = null; }
      let z;
      let key;
      if (s && isNum(s.elevationM)) { z = s.elevationM; key = s.demSource ?? "terrain_providers"; }
      else { z = safeZ(NaN, env.fn, e, n); key = env.source; }
      counts[key] = (counts[key] ?? 0) + 1;
      grid[row * cols + col] = z;
    }
  }
  return finishField(b, cols, rows, grid, summarizeSources(counts, env.source), counts);
}

/** Создаёт поле высот из готовой матрицы (для синтетических поверхностей и тестов). */
export function createElevationField(grid, cols, rows, bounds = null, extra = {}) {
  const b = bounds ? normalizeBounds(bounds) : { minEasting: 0, maxEasting: cols - 1, minNorthing: 0, maxNorthing: rows - 1, zone: activeZone(), hemisphere: getActiveAoGridFrame()?.hemisphere ?? null };
  const g = grid instanceof Float32Array ? grid : Float32Array.from(grid);
  if (g.length !== cols * rows) throw new RangeError("createElevationField: длина матрицы не равна cols × rows");
  return finishField(b, cols, rows, g, extra.source ?? "custom", { [extra.source ?? "custom"]: cols * rows });
}

function assertField(field) {
  if (!field || !field.grid || !(field.cols >= 2) || !(field.rows >= 2)) throw new TypeError("field: ожидается поле высот sampleElevationField");
}

/**
 * Гладкая билинейная интерполяция высоты в нормализованной точке (u, v).
 * u, v ограничиваются диапазоном [0, 1].
 */
export function sampleBilinear(field, u, v) {
  assertField(field);
  const { cols, rows, grid } = field;
  const uu = clamp(isNum(u) ? u : 0, 0, 1);
  const vv = clamp(isNum(v) ? v : 0, 0, 1);
  const gx = uu * (cols - 1);
  const gy = vv * (rows - 1);
  let c0 = Math.floor(gx);
  let r0 = Math.floor(gy);
  if (c0 > cols - 2) c0 = cols - 2;
  if (r0 > rows - 2) r0 = rows - 2;
  const tx = gx - c0;
  const ty = gy - r0;
  const i00 = r0 * cols + c0;
  const z00 = grid[i00];
  const z10 = grid[i00 + 1];
  const z01 = grid[i00 + cols];
  const z11 = grid[i00 + cols + 1];
  const a = z00 + (z10 - z00) * tx;
  const b = z01 + (z11 - z01) * tx;
  return a + (b - a) * ty;
}

// ------------------------------------------------------------------ гипсометрическая шкала

function byteToCss(n) {
  const s = Math.round(clamp(n, 0, 255)).toString(16);
  return s.length < 2 ? "0" + s : s;
}
function cssOf(r, g, b) { return "#" + byteToCss(r) + byteToCss(g) + byteToCss(b); }

const RAW_STOPS = [
  { t: 0.0, r: 62, g: 112, b: 104, labelRu: "Поймы и низины (прохладный сине-зелёный)" },
  { t: 0.15, r: 78, g: 116, b: 82, labelRu: "Низины (глубокий оливковый)" },
  { t: 0.3, r: 122, g: 134, b: 80, labelRu: "Нижние склоны (светло-оливковый)" },
  { t: 0.45, r: 168, g: 156, b: 96, labelRu: "Средние склоны (песочно-охристый)" },
  { t: 0.6, r: 196, g: 164, b: 100, labelRu: "Верхние склоны (тёплая охра)" },
  { t: 0.75, r: 196, g: 132, b: 82, labelRu: "Господствующие высоты (янтарно-терракотовый)" },
  { t: 0.9, r: 214, g: 170, b: 124, labelRu: "Гребни (светлый терракотовый)" },
  { t: 1.0, r: 240, g: 226, b: 196, labelRu: "Вершины гребней (светло-кремовый)" },
];

/** Цветовые стопы компактной легенды «min м — max м». */
export const HYPSOMETRY_LEGEND_STOPS = Object.freeze(RAW_STOPS.map((s) => Object.freeze({ ...s, css: cssOf(s.r, s.g, s.b) })));

const LUT_N = 256;
const LUT_R = new Float32Array(LUT_N);
const LUT_G = new Float32Array(LUT_N);
const LUT_B = new Float32Array(LUT_N);
for (let i = 0; i < LUT_N; i++) {
  const t = i / (LUT_N - 1);
  let k = 0;
  while (k < RAW_STOPS.length - 2 && t > RAW_STOPS[k + 1].t) k++;
  const a = RAW_STOPS[k];
  const c = RAW_STOPS[k + 1];
  const f = clamp((t - a.t) / (c.t - a.t), 0, 1);
  LUT_R[i] = a.r + (c.r - a.r) * f;
  LUT_G[i] = a.g + (c.g - a.g) * f;
  LUT_B[i] = a.b + (c.b - a.b) * f;
}

/** Цвет гипсометрической шкалы для нормированной высоты t ∈ [0, 1]. */
export function hypsometricColor(t) {
  const x = clamp(isNum(t) ? t : 0, 0, 1) * (LUT_N - 1);
  const i = Math.min(LUT_N - 2, Math.floor(x));
  const f = x - i;
  const r = LUT_R[i] + (LUT_R[i + 1] - LUT_R[i]) * f;
  const g = LUT_G[i] + (LUT_G[i + 1] - LUT_G[i]) * f;
  const b = LUT_B[i] + (LUT_B[i + 1] - LUT_B[i]) * f;
  return { r, g, b, css: cssOf(r, g, b) };
}

// ------------------------------------------------------------------ швейцарский рельеф

export const SWISS_RELIEF_DEFAULTS = Object.freeze({
  azimuthDeg: 315,
  altitudeDeg: 38,
  zFactor: 3.0,
  alpha: 150,
  contrast: 2.4,
  shadeStrength: 0.55,
  tintStrength: 0.42,
});

// Тёплая золотисто-кремовая подсветка и холодная серо-синяя тень.
const WARM = [255, 236, 190];
const COOL = [70, 84, 116];

/**
 * Рендер гипсометрии + косой отмывки рельефа в RGBA.
 * Возвращает Uint8ClampedArray длиной width × height × 4 (готово для ImageData).
 * У результата дополнительно заданы свойства width, height, alpha.
 */
export function renderSwissReliefPixels(field, opts = {}) {
  assertField(field);
  const width = Math.max(1, Math.round(firstNum(opts.width, field.cols)));
  const height = Math.max(1, Math.round(firstNum(opts.height, field.rows)));
  const azimuthDeg = firstNum(opts.azimuthDeg, SWISS_RELIEF_DEFAULTS.azimuthDeg);
  const altitudeDeg = clamp(firstNum(opts.altitudeDeg, SWISS_RELIEF_DEFAULTS.altitudeDeg), 1, 89);
  const zFactor = firstNum(opts.zFactor, SWISS_RELIEF_DEFAULTS.zFactor);
  const alpha = Math.round(clamp(firstNum(opts.alpha, SWISS_RELIEF_DEFAULTS.alpha), 0, 255));
  const contrast = Math.max(0, firstNum(opts.contrast, SWISS_RELIEF_DEFAULTS.contrast));
  const shadeStrength = clamp(firstNum(opts.shadeStrength, SWISS_RELIEF_DEFAULTS.shadeStrength), 0, 1);
  const tintStrength = clamp(firstNum(opts.tintStrength, SWISS_RELIEF_DEFAULTS.tintStrength), 0, 1);

  const { cols, rows, grid, dxM, dyM } = field;
  const span = field.spanM > 1e-9 ? field.spanM : 1;
  const minM = field.minM;
  const flatSpan = !(field.spanM > 1e-9);

  const zenith = (90 - altitudeDeg) * DEG;
  const cosZ = Math.cos(zenith);
  const sinZ = Math.sin(zenith);
  const az = azimuthDeg * DEG;
  const lightE = Math.sin(az); // направление, ОТКУДА светит источник
  const lightN = Math.cos(az);

  // Предрасчёт производных в узлах сетки (центральные разности), м/м.
  const gxArr = new Float32Array(cols * rows);
  const gyArr = new Float32Array(cols * rows); // dz/dNorthing
  for (let r = 0; r < rows; r++) {
    const rm = r > 0 ? r - 1 : 0;
    const rp = r < rows - 1 ? r + 1 : rows - 1;
    for (let c = 0; c < cols; c++) {
      const cm = c > 0 ? c - 1 : 0;
      const cp = c < cols - 1 ? c + 1 : cols - 1;
      gxArr[r * cols + c] = (grid[r * cols + cp] - grid[r * cols + cm]) / ((cp - cm) * dxM || 1);
      // рост номера строки = на юг, поэтому dz/dNorthing = -(z_ниже - z_выше)
      gyArr[r * cols + c] = -(grid[rp * cols + c] - grid[rm * cols + c]) / ((rp - rm) * dyM || 1);
    }
  }

  const out = new Uint8ClampedArray(width * height * 4);
  const maxShade = cosZ + sinZ; // теоретический максимум
  for (let py = 0; py < height; py++) {
    const v = height > 1 ? py / (height - 1) : 0.5;
    const gy = v * (rows - 1);
    let r0 = Math.floor(gy);
    if (r0 > rows - 2) r0 = rows - 2;
    const ty = gy - r0;
    for (let px = 0; px < width; px++) {
      const u = width > 1 ? px / (width - 1) : 0.5;
      const gx = u * (cols - 1);
      let c0 = Math.floor(gx);
      if (c0 > cols - 2) c0 = cols - 2;
      const tx = gx - c0;
      const i00 = r0 * cols + c0;
      const i10 = i00 + 1;
      const i01 = i00 + cols;
      const i11 = i01 + 1;
      const w00 = (1 - tx) * (1 - ty);
      const w10 = tx * (1 - ty);
      const w01 = (1 - tx) * ty;
      const w11 = tx * ty;
      const z = grid[i00] * w00 + grid[i10] * w10 + grid[i01] * w01 + grid[i11] * w11;
      const dzdx = gxArr[i00] * w00 + gxArr[i10] * w10 + gxArr[i01] * w01 + gxArr[i11] * w11;
      const dzdy = gyArr[i00] * w00 + gyArr[i10] * w10 + gyArr[i01] * w01 + gyArr[i11] * w11;

      // Нормаль поверхности (-dz/dx, -dz/dy, 1), освещённость = N·L.
      const sx = -dzdx * zFactor;
      const sy = -dzdy * zFactor;
      const invLen = 1 / Math.sqrt(sx * sx + sy * sy + 1);
      let shade = (sx * lightE * sinZ + sy * lightN * sinZ + cosZ) * invLen;
      if (shade < 0) shade = 0;

      // Отклонение от освещённости горизонтальной поверхности, усиленное контрастом.
      let d = (shade - cosZ) / Math.max(1e-6, maxShade - cosZ > sinZ ? sinZ : 1e-6);
      d = clamp(d * contrast, -1, 1);

      const t = flatSpan ? 0.5 : clamp((z - minM) / span, 0, 1);
      const li = t * (LUT_N - 1);
      const k = Math.min(LUT_N - 2, Math.floor(li));
      const f = li - k;
      let R = LUT_R[k] + (LUT_R[k + 1] - LUT_R[k]) * f;
      let G = LUT_G[k] + (LUT_G[k + 1] - LUT_G[k]) * f;
      let B = LUT_B[k] + (LUT_B[k + 1] - LUT_B[k]) * f;

      // Яркостная модуляция.
      const lum = 1 + d * shadeStrength;
      R *= lum; G *= lum; B *= lum;

      // Швейцарская цветовая модуляция.
      if (d > 0) {
        const w = d * tintStrength;
        R += (WARM[0] - R) * w; G += (WARM[1] - G) * w; B += (WARM[2] - B) * w;
      } else if (d < 0) {
        const w = -d * tintStrength;
        R += (COOL[0] - R) * w; G += (COOL[1] - G) * w; B += (COOL[2] - B) * w;
      }

      const o = (py * width + px) * 4;
      out[o] = R;
      out[o + 1] = G;
      out[o + 2] = B;
      out[o + 3] = alpha;
    }
  }
  Object.defineProperty(out, "width", { value: width, enumerable: false });
  Object.defineProperty(out, "height", { value: height, enumerable: false });
  Object.defineProperty(out, "alpha", { value: alpha, enumerable: false });
  return out;
}

// ------------------------------------------------------------------ горизонтали

/** Адаптивный шаг горизонталей по масштабу (zoom) карты. */
export function contourStepsForZoom(zoom, spanM = 0, opts = {}) {
  const z = isNum(zoom) ? zoom : 14;
  let minorStepM;
  let majorStepM;
  if (z >= 15) {
    minorStepM = spanM > 80 ? 5 : 2.5;
    majorStepM = 10;
  } else if (z >= 13) {
    minorStepM = 5;
    majorStepM = 20;
  } else {
    minorStepM = 10;
    majorStepM = 50;
  }
  if (isNum(opts.minorStepM) && opts.minorStepM > 0) minorStepM = opts.minorStepM;
  if (isNum(opts.majorStepM) && opts.majorStepM > 0) majorStepM = opts.majorStepM;
  return { minorStepM, majorStepM };
}

function formatElevationLabel(e) {
  const r = Math.round(e * 10) / 10;
  return (Number.isInteger(r) ? String(r) : r.toFixed(1)) + " м";
}

const isMultiple = (value, step) => {
  const q = value / step;
  return Math.abs(q - Math.round(q)) < 1e-6;
};

/**
 * Извлечение горизонталей методом Marching Squares.
 * Возвращает { minorStepM, majorStepM, contours: [{ elevationM, isMajor, segments, labels }] },
 * координаты сегментов и подписей — нормализованные u, v ∈ [0, 1].
 */
export function extractContours(field, opts = {}) {
  assertField(field);
  const { cols, rows, grid } = field;
  const { minorStepM, majorStepM } = contourStepsForZoom(opts.zoom, field.spanM, opts);
  const contours = [];
  const su = 1 / (cols - 1);
  const sv = 1 / (rows - 1);

  const kStart = Math.ceil(field.minM / minorStepM - 1e-9);
  const kEnd = Math.floor(field.maxM / minorStepM + 1e-9);
  const maxLevels = isNum(opts.maxLevels) ? opts.maxLevels : 400;
  const labelSpacing = isNum(opts.labelSpacing) && opts.labelSpacing > 0 ? opts.labelSpacing : 0.35;
  const labelMinor = opts.labelMinor === true;

  for (let k = kStart; k <= kEnd && contours.length < maxLevels; k++) {
    const level = Math.round(k * minorStepM * 1000) / 1000;
    // Уровень ровно на минимуме/максимуме даёт вырожденные линии по узлам — пропускаем минимум.
    const segments = [];
    for (let r = 0; r < rows - 1; r++) {
      const vTop = r * sv;
      const vBot = (r + 1) * sv;
      for (let c = 0; c < cols - 1; c++) {
        const i = r * cols + c;
        const tl = grid[i];
        const tr = grid[i + 1];
        const br = grid[i + cols + 1];
        const bl = grid[i + cols];
        let code = 0;
        if (tl >= level) code |= 1;
        if (tr >= level) code |= 2;
        if (br >= level) code |= 4;
        if (bl >= level) code |= 8;
        if (code === 0 || code === 15) continue;
        const uL = c * su;
        const uR = (c + 1) * su;
        // Точки пересечения на рёбрах: верхнее, правое, нижнее, левое.
        const lerp = (a, b) => {
          const d = b - a;
          if (Math.abs(d) < 1e-12) return 0.5;
          return clamp((level - a) / d, 0, 1);
        };
        const top = [uL + lerp(tl, tr) * su, vTop];
        const right = [uR, vTop + lerp(tr, br) * sv];
        const bottom = [uL + lerp(bl, br) * su, vBot];
        const left = [uL, vTop + lerp(tl, bl) * sv];
        const push = (p, q) => { segments.push([p[0], p[1], q[0], q[1]]); };
        switch (code) {
          case 1: case 14: push(left, top); break;
          case 2: case 13: push(top, right); break;
          case 3: case 12: push(left, right); break;
          case 4: case 11: push(right, bottom); break;
          case 6: case 9: push(top, bottom); break;
          case 7: case 8: push(left, bottom); break;
          case 5: {
            const center = (tl + tr + br + bl) * 0.25;
            if (center >= level) { push(left, bottom); push(top, right); }
            else { push(left, top); push(right, bottom); }
            break;
          }
          case 10: {
            const center = (tl + tr + br + bl) * 0.25;
            if (center >= level) { push(left, top); push(right, bottom); }
            else { push(left, bottom); push(top, right); }
            break;
          }
          default: break;
        }
      }
    }
    if (segments.length === 0) continue;
    const isMajor = isMultiple(level, majorStepM);
    const labels = [];
    if ((isMajor || labelMinor) && segments.length > 0) {
      // Подписи вдоль линии с шагом labelSpacing (в нормализованных единицах), детерминированно.
      const total = segments.length;
      const stride = Math.max(1, Math.round(total * labelSpacing));
      const start = Math.floor(Math.min(total - 1, stride / 2));
      for (let s = start; s < total; s += stride) {
        const sg = segments[s];
        labels.push({ u: (sg[0] + sg[2]) * 0.5, v: (sg[1] + sg[3]) * 0.5, text: formatElevationLabel(level) });
      }
      if (labels.length === 0) {
        const sg = segments[Math.floor(total / 2)];
        labels.push({ u: (sg[0] + sg[2]) * 0.5, v: (sg[1] + sg[3]) * 0.5, text: formatElevationLabel(level) });
      }
    }
    contours.push({ elevationM: level, isMajor, segments, labels });
  }
  return { minorStepM, majorStepM, contours };
}
