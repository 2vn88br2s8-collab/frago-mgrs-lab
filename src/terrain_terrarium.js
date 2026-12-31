// Загрузчик рельефа по умолчанию: тайлы Web Mercator с кодировкой высот RGB.
// Только тайлы, пересекающие bbox; сохраняется итоговая сетка, не тайлы.
// Чистый ES-модуль без DOM и без случайности.

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const WEB_MERCATOR_EQUATOR_M = 2 * Math.PI * 6378137;
const WEB_MERCATOR_MAX_LAT = 85.05112878;

export const TERRARIUM_PROVIDER_ID = "terrarium";
export const TERRARIUM_VERSION = "v1";
export const TERRARIUM_TILE_URL = "https://elevation-tiles-prod.s3.amazonaws.com/terrarium/{z}/{x}/{y}.png";
export const TERRARIUM_MAX_ZOOM = 15;

function checkBbox(bbox) {
  if (!bbox || typeof bbox !== "object") throw new TypeError("Требуется корректный bbox");
  const { latMin, latMax, lonMin, lonMax } = bbox;
  if (![latMin, latMax, lonMin, lonMax].every(Number.isFinite) || latMin >= latMax || lonMin >= lonMax) {
    throw new RangeError("Некорректные границы bbox");
  }
  if (latMin < -WEB_MERCATOR_MAX_LAT || latMax > WEB_MERCATOR_MAX_LAT || lonMin < -180 || lonMax > 180) {
    throw new RangeError("Район боя находится за пределами покрытия онлайн-рельефа");
  }
  return { latMin, latMax, lonMin, lonMax };
}

async function inflateZlibBytes(bytes) {
  if (typeof globalThis.DecompressionStream === "function") {
    const ds = new globalThis.DecompressionStream("deflate");
    const writer = ds.writable.getWriter();
    const written = writer.write(bytes.slice()).then(() => writer.close());
    written.catch(() => {});
    const reader = ds.readable.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.byteLength;
        if (total > 4 * 1024 * 1024) {
          await reader.cancel().catch(() => {});
          throw new Error("PNG: слишком большой объём распакованных данных");
        }
      }
    } finally {
      reader.releaseLock();
    }
    await written;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) { out.set(c, offset); offset += c.byteLength; }
    return out;
  }
  const zlib = await import(/* @vite-ignore */ "node:zlib");
  return new Uint8Array(zlib.inflateSync(bytes, { maxOutputLength: 4 * 1024 * 1024 }));
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Декодирует PNG без DOM: 8 бит, RGB или RGBA, без чересстрочности. */
export async function decodePng(input) {
  if (input == null) throw new TypeError("PNG: нет данных");
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 8 || PNG_SIGNATURE.some((v, i) => bytes[i] !== v)) {
    throw new Error("PNG: неверная сигнатура");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 8;
  let ihdr = null;
  const idat = [];
  let sawEnd = false;
  while (pos + 8 <= bytes.length) {
    const len = view.getUint32(pos);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const start = pos + 8;
    if (start + len + 4 > bytes.length) throw new Error("PNG: обрезанный блок " + type);
    if (type === "IHDR") {
      if (len !== 13 || ihdr) throw new Error("PNG: некорректный IHDR");
      ihdr = {
        width: view.getUint32(start),
        height: view.getUint32(start + 4),
        bitDepth: bytes[start + 8],
        colorType: bytes[start + 9],
        compression: bytes[start + 10],
        filter: bytes[start + 11],
        interlace: bytes[start + 12],
      };
    } else if (type === "IDAT") {
      idat.push(bytes.subarray(start, start + len));
    } else if (type === "IEND") {
      sawEnd = true;
      break;
    }
    pos = start + len + 4;
  }
  if (!ihdr) throw new Error("PNG: нет IHDR");
  if (!sawEnd || idat.length === 0) throw new Error("PNG: неполные данные изображения");
  if (ihdr.bitDepth !== 8) throw new Error("PNG: поддерживается только 8 бит на канал");
  if (ihdr.colorType !== 2 && ihdr.colorType !== 6) throw new Error("PNG: поддерживаются только RGB и RGBA");
  if (ihdr.compression !== 0 || ihdr.filter !== 0) throw new Error("PNG: неподдерживаемый метод сжатия или фильтрации");
  if (ihdr.interlace !== 0) throw new Error("PNG: чересстрочные изображения не поддерживаются");
  const { width, height } = ihdr;
  const channels = ihdr.colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const expected = (stride + 1) * height;
  if (!(width > 0 && height > 0) || expected > 4 * 1024 * 1024) throw new Error("PNG: недопустимый размер");
  let zLen = 0;
  for (const c of idat) zLen += c.length;
  const z = new Uint8Array(zLen);
  let zo = 0;
  for (const c of idat) { z.set(c, zo); zo += c.length; }
  const raw = await inflateZlibBytes(z);
  if (raw.length !== expected) throw new Error("PNG: неверный объём распакованных данных");
  const out = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    if (filter > 4) throw new Error("PNG: неизвестный фильтр строки " + filter);
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = dst - stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[src + i];
      const a = i >= channels ? out[dst + i - channels] : 0;
      const b = y > 0 ? out[up + i] : 0;
      const c = y > 0 && i >= channels ? out[up + i - channels] : 0;
      let v = x;
      if (filter === 1) v = x + a;
      else if (filter === 2) v = x + b;
      else if (filter === 3) v = x + ((a + b) >> 1);
      else if (filter === 4) v = x + paethPredictor(a, b, c);
      out[dst + i] = v & 255;
    }
  }
  return { width, height, channels, data: out };
}

/** (R·256 + G + B/256) − 32768. */
export function terrariumElevationM(r, g, b) {
  return r * 256 + g + b / 256 - 32768;
}

/** Размер пикселя на местности (м), Web Mercator, тайлы 256 px. */
export function terrariumPixelSizeM(lat, z) {
  const c = Math.cos(clamp(lat, -WEB_MERCATOR_MAX_LAT, WEB_MERCATOR_MAX_LAT) * Math.PI / 180);
  return (WEB_MERCATOR_EQUATOR_M * c) / (256 * 2 ** z);
}

/** Наименьший масштаб, при котором пиксель на широте центра bbox не крупнее resolutionM. */
export function chooseTerrariumZoom(bbox, resolutionM) {
  const b = checkBbox(bbox);
  const lat = (b.latMin + b.latMax) / 2;
  const res = Number(resolutionM);
  if (!Number.isFinite(res) || res <= 0) throw new RangeError("Некорректный шаг сетки рельефа");
  for (let z = 0; z <= TERRARIUM_MAX_ZOOM; z++) {
    if (terrariumPixelSizeM(lat, z) <= res + 1e-9) return z;
  }
  return TERRARIUM_MAX_ZOOM;
}

export function terrariumProviderVersion(zoom) {
  return "z" + zoom + "-" + TERRARIUM_VERSION;
}

function lonToX(lon, z) {
  return ((lon + 180) / 360) * 2 ** z;
}
function latToY(lat, z) {
  const r = clamp(lat, -WEB_MERCATOR_MAX_LAT, WEB_MERCATOR_MAX_LAT) * Math.PI / 180;
  return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z;
}

/** План загрузки: масштаб и все тайлы, пересекающие bbox. */
export function planTerrariumTiles(request) {
  const b = checkBbox(request.bbox);
  let z;
  if (request.zoom !== undefined && request.zoom !== null) {
    if (!Number.isInteger(request.zoom) || request.zoom < 0 || request.zoom > TERRARIUM_MAX_ZOOM) {
      throw new RangeError("Некорректный масштаб запроса рельефа");
    }
    z = request.zoom;
  } else {
    z = chooseTerrariumZoom(b, request.resolutionM);
  }
  const n = 2 ** z;
  const eps = 1e-9;
  const low = (v) => clamp(Math.floor(v + eps), 0, n - 1);
  const high = (v) => clamp(Math.ceil(v - eps) - 1, 0, n - 1);
  const xMin = low(lonToX(b.lonMin, z));
  const xMax = Math.max(xMin, high(lonToX(b.lonMax, z)));
  const yMin = low(latToY(b.latMax, z));
  const yMax = Math.max(yMin, high(latToY(b.latMin, z)));
  const tiles = [];
  for (let y = yMin; y <= yMax; y++) {
    for (let x = xMin; x <= xMax; x++) tiles.push({ z, x, y });
  }
  return {
    z, xMin, xMax, yMin, yMax, tiles,
    pixelSizeM: terrariumPixelSizeM((b.latMin + b.latMax) / 2, z),
    providerId: TERRARIUM_PROVIDER_ID,
    providerVersion: terrariumProviderVersion(z),
  };
}

export function terrariumTileUrl(z, x, y) {
  return TERRARIUM_TILE_URL.replace("{z}", String(z)).replace("{x}", String(x)).replace("{y}", String(y));
}

export function terrariumReliefLabelRu(bbox, providerVersion) {
  const m = /^z(\d+)-v1$/.exec(String(providerVersion || ""));
  if (!m || !bbox) return "онлайн-рельеф";
  const px = Math.max(1, Math.round(terrariumPixelSizeM((bbox.latMin + bbox.latMax) / 2, Number(m[1]))));
  return "Рельеф: загружен (≈" + px + " м)";
}

/**
 * Загружает только пересекающие bbox тайлы и строит сетку запроса.
 * Сетка равномерна по широте и долготе: строка 0 = latMin, столбец 0 = lonMin.
 * Общий лимит байт действует на все тайлы вместе.
 */
export async function fetchTerrariumDemCrop(request, ctx = {}) {
  const plan = planTerrariumTiles(request);
  const cap = Number.isFinite(ctx.byteCap) && ctx.byteCap > 0 ? Math.floor(ctx.byteCap) : Infinity;
  if (typeof ctx.fetchWithByteCap !== "function") throw new TypeError("Загрузчику рельефа нужна функция fetchWithByteCap");
  const colsT = plan.xMax - plan.xMin + 1;
  const rowsT = plan.yMax - plan.yMin + 1;
  const tiles = new Array(colsT * rowsT);
  const limitError = (err, before) => {
    if (err && err.code === "BYTE_CAP_EXCEEDED") {
      const e = new Error("Превышен лимит объёма загрузки (relief): " + (before + err.receivedBytes) + " > " + cap + " байт");
      e.name = "ByteCapExceededError";
      e.code = "BYTE_CAP_EXCEEDED";
      e.limitBytes = cap;
      e.receivedBytes = before + err.receivedBytes;
      e.layer = "relief";
      return e;
    }
    return err;
  };
  let total = 0;
  for (let i = 0; i < plan.tiles.length; i++) {
    const t = plan.tiles[i];
    if (ctx.signal?.aborted) {
      const err = new Error("Запрос отменён сигналом");
      err.name = "AbortError";
      throw err;
    }
    const remaining = cap - total;
    if (remaining <= 0) {
      const e = new Error("Превышен лимит объёма загрузки (relief)");
      e.name = "ByteCapExceededError";
      e.code = "BYTE_CAP_EXCEEDED";
      e.limitBytes = cap;
      e.receivedBytes = total;
      e.layer = "relief";
      throw e;
    }
    let got;
    try {
      got = await ctx.fetchWithByteCap(
        terrariumTileUrl(t.z, t.x, t.y),
        { method: "GET", headers: { Accept: "image/png" } },
        { byteCap: remaining },
      );
    } catch (err) {
      throw limitError(err, total);
    }
    total += got.byteLength;
    const png = await decodePng(got.bytes);
    if (png.width !== 256 || png.height !== 256) {
      throw new Error("Тайл рельефа имеет неожиданный размер " + png.width + "×" + png.height);
    }
    const elev = new Float32Array(256 * 256);
    const ch = png.channels;
    for (let p = 0; p < elev.length; p++) {
      const j = p * ch;
      elev[p] = terrariumElevationM(png.data[j], png.data[j + 1], png.data[j + 2]);
    }
    tiles[i] = elev;
  }

  const b = checkBbox(request.bbox);
  const cols = Math.max(1, Math.round(request.cols));
  const rows = Math.max(1, Math.round(request.rows));
  const mw = colsT * 256;
  const mh = rowsT * 256;
  // За краем загруженной области (не далее половины пикселя) берётся ближайший пиксель.
  const at = (x, y) => {
    const cx = clamp(x, 0, mw - 1);
    const cy = clamp(y, 0, mh - 1);
    const tile = tiles[Math.floor(cy / 256) * colsT + Math.floor(cx / 256)];
    return tile[(cy % 256) * 256 + (cx % 256)];
  };
  const xs = new Array(cols);
  for (let c = 0; c < cols; c++) {
    const lon = cols > 1 ? b.lonMin + ((b.lonMax - b.lonMin) * c) / (cols - 1) : (b.lonMin + b.lonMax) / 2;
    xs[c] = (lonToX(lon, plan.z) - plan.xMin) * 256 - 0.5;
  }
  const elevations = new Float32Array(cols * rows);
  for (let r = 0; r < rows; r++) {
    const lat = rows > 1 ? b.latMin + ((b.latMax - b.latMin) * r) / (rows - 1) : (b.latMin + b.latMax) / 2;
    const fy = (latToY(lat, plan.z) - plan.yMin) * 256 - 0.5;
    const y0 = Math.floor(fy);
    const ty = fy - y0;
    for (let c = 0; c < cols; c++) {
      const fx = xs[c];
      const x0 = Math.floor(fx);
      const tx = fx - x0;
      const z00 = at(x0, y0);
      const z10 = at(x0 + 1, y0);
      const z01 = at(x0, y0 + 1);
      const z11 = at(x0 + 1, y0 + 1);
      const za = z00 + (z10 - z00) * tx;
      const zb = z01 + (z11 - z01) * tx;
      elevations[r * cols + c] = za + (zb - za) * ty;
    }
  }
  return {
    bbox: b,
    cols,
    rows,
    resolutionM: request.resolutionM,
    elevations,
    providerId: TERRARIUM_PROVIDER_ID,
    providerVersion: plan.providerVersion,
    zoom: plan.z,
    pixelSizeM: plan.pixelSizeM,
    tileCount: plan.tiles.length,
    bytesFetched: total,
  };
}
