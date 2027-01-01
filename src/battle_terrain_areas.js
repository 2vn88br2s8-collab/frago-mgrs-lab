// Леса, застройка, классы почв и покрытия дорог для района боя.
// Чистый ES-модуль без DOM, детерминированный, без Math.random и без ключей API.
// Покров: основной источник — растровая карта классов земного покрова (вырезка bbox на сетку рельефа);
// запасной — полигоны землепользования из того же запроса Overpass, что и дороги.
// Почвы: растровая карта наиболее вероятного типа почв (вырезка bbox), запасной — встроенная карта театра.
// Онлайн-данные нигде не сохраняются: хранятся только параметры запроса и контрольные суммы.
// Застройка: отдельные здания не загружаются; зоны жилой/промышленной/коммерческой застройки и
// населённых пунктов считаются зонами kind "building" с плотностью urban_light — допущение.

import { resolveHemisphere, latLonToUtm, utmToLatLon, mgrsToUtm, describePosition } from "./mgrs.js";
import { getSoilLiteAtLatLon, SOIL_DATA } from "./theater_soil_map.js";
import {
  localTerrainDatasetsForBbox, localAreaZonesForBbox as localAreaZonesFromData,
  defaultLocalTerrainDataset,
} from "./local_terrain_data.js";

export const LANDCOVER_PROVIDER_ID = "landcover_raster_10m";
export const LANDCOVER_PROVIDER_VERSION = "ghlc10m-2020-v1";
export const SOIL_PROVIDER_ID = "soil_raster_250m";
export const SOIL_PROVIDER_VERSION = "wrb-v2";
export const AREAS_SIMPLIFY_M = 15;
export const DEFAULT_AREAS_BYTE_CAP = 4 * 1024 * 1024;
export const DEFAULT_LANDCOVER_BYTE_CAP = 2 * 1024 * 1024;
export const DEFAULT_SOIL_BYTE_CAP = 2 * 1024 * 1024;

const LANDCOVER_COG = "https://ceph.opengeohub.org/arco/lclu/ghlc_lcvmcdt_c_10m_sg_20200101_20201231_go01_epsg4326_v1.2.0_srl04.tif";
export const LANDCOVER_CROP_ENDPOINT = "https://titiler.opengeohub.org/cog/bbox";
export const SOIL_WCS_ENDPOINT = "https://maps.isric.org/mapserv";

export const ROAD_EXTRA_TAGS = Object.freeze(["smoothness", "tracktype"]);

// Классы земного покрова: 1 — застройка; 13..26 — древесный покров; 27..30 и 90 — болота/заболоченность; 255 — нет данных.
export const LANDCOVER_BUILTUP_CLASS = 1;
export function isForestClass(c) { return c >= 13 && c <= 26; }
export function isBuiltupClass(c) { return c === LANDCOVER_BUILTUP_CLASS; }
export function isWetlandClass(c) { return c === 90 || (c >= 27 && c <= 30); }
export function isWaterClass(c) { return c === 80 || c === 31 || c === 32 || c === 210; }

export const AREA_FOREST_TAGS = Object.freeze({ landuse: ["forest"], natural: ["wood"] });
export const AREA_BUILTUP_TAGS = Object.freeze({
  landuse: ["residential", "industrial", "commercial", "retail"],
  place: ["village", "hamlet"],
});
export const AREA_WETLAND_TAGS = Object.freeze({ natural: ["wetland"] });

// Протяжённость зон встроенного локального набора (из data/local_terrain/*.json).
export const LOCAL_DATASET_ZONES_EXTENT = Object.freeze({ ...(defaultLocalTerrainDataset()?.extent ?? {}) });

export const BATTLE_AREAS_LABELS_RU = Object.freeze({
  areas: Object.freeze({
    loaded: (n) => "Леса и застройка: загружено (" + n + ")",
    empty: "Леса и застройка: в районе боя не найдено",
    offline: "Леса и застройка: офлайн — слой пуст",
    failed: "Леса и застройка: не загружено — слой пуст",
    local: "Леса и застройка: локальные зоны района",
  }),
  soil: Object.freeze({
    online: "Грунты: загружены",
    local: "Грунты: встроенная карта театра",
    offline: "Грунты: офлайн — встроенная карта театра",
  }),
  surfaces: Object.freeze({
    online: (n) => "Покрытия дорог: загружено (" + n + ")",
    empty: "Покрытия дорог: без дорожной сети",
  }),
});

const r2 = (v) => Math.round(v * 100) / 100;
const r6 = (v) => Math.round(v * 1e6) / 1e6;
const fmt6 = (v) => Number(v).toFixed(6);

// ------------------------------------------------------------------ TIFF (8/16 бит, без сжатия или deflate, полосы или тайлы)

async function inflateZlib(bytes) {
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
        if (total > 32 * 1024 * 1024) {
          await reader.cancel().catch(() => {});
          throw new Error("TIFF: слишком большой объём распакованных данных");
        }
      }
    } finally {
      reader.releaseLock();
    }
    await written;
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.byteLength; }
    return out;
  }
  const zlib = await import(/* @vite-ignore */ "node:zlib");
  return new Uint8Array(zlib.inflateSync(bytes, { maxOutputLength: 32 * 1024 * 1024 }));
}

/**
 * Декодирует одноканальный (или первый канал многоканального) TIFF.
 * Возвращает { width, height, samples, data: Float64Array первого канала, georef }.
 */
export async function decodeClassTiff(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length < 8) throw new Error("TIFF: пустой ответ");
  const le = bytes[0] === 0x49 && bytes[1] === 0x49;
  if (!le && !(bytes[0] === 0x4d && bytes[1] === 0x4d)) throw new Error("TIFF: неизвестный порядок байт");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint16(2, le) !== 42) throw new Error("TIFF: поддерживается только классический TIFF");
  const ifd = dv.getUint32(4, le);
  const n = dv.getUint16(ifd, le);
  const typeSize = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 11: 4, 12: 8 };
  const tags = new Map();
  for (let i = 0; i < n; i++) {
    const off = ifd + 2 + i * 12;
    const tag = dv.getUint16(off, le);
    const typ = dv.getUint16(off + 2, le);
    const cnt = dv.getUint32(off + 4, le);
    const size = (typeSize[typ] ?? 1) * cnt;
    const p = size <= 4 ? off + 8 : dv.getUint32(off + 8, le);
    const vals = [];
    for (let k = 0; k < cnt; k++) {
      const q = p + k * (typeSize[typ] ?? 1);
      if (typ === 3) vals.push(dv.getUint16(q, le));
      else if (typ === 4) vals.push(dv.getUint32(q, le));
      else if (typ === 1 || typ === 7 || typ === 2) vals.push(dv.getUint8(q));
      else if (typ === 12) vals.push(dv.getFloat64(q, le));
      else vals.push(0);
    }
    tags.set(tag, vals);
  }
  const one = (t, d) => (tags.has(t) ? tags.get(t)[0] : d);
  const width = one(256, 0);
  const height = one(257, 0);
  const bits = tags.get(258) ?? [8];
  const compression = one(259, 1);
  const spp = one(277, 1);
  const planar = one(284, 1);
  const predictor = one(317, 1);
  if (!(width > 0 && height > 0) || width * height > 16e6) throw new RangeError("TIFF: некорректный размер");
  if (planar !== 1) throw new Error("TIFF: планарное хранение не поддерживается");
  if (![1, 8].includes(compression)) throw new Error("TIFF: сжатие не поддерживается");
  const bps = bits[0];
  if (bps !== 8 && bps !== 16) throw new Error("TIFF: поддерживаются 8 и 16 бит");
  if (bits.some((b) => b !== bps)) throw new Error("TIFF: разная разрядность каналов");
  const sampleFormat = one(339, 1);
  const bytesPer = bps / 8;

  const readBlock = async (off, len) => {
    const raw = bytes.subarray(off, off + len);
    return compression === 8 ? inflateZlib(raw) : raw;
  };
  const sampleAt = (buf, idx) => {
    const p = idx * bytesPer;
    if (bps === 8) return buf[p];
    const v = le ? buf[p] | (buf[p + 1] << 8) : (buf[p] << 8) | buf[p + 1];
    return sampleFormat === 2 && v >= 0x8000 ? v - 0x10000 : v;
  };
  const undoPredictor = (buf, rowSamples) => {
    if (predictor !== 2) return;
    const rows = Math.floor(buf.length / (rowSamples * bytesPer));
    for (let r = 0; r < rows; r++) {
      for (let i = spp; i < rowSamples; i++) {
        const p = (r * rowSamples + i) * bytesPer;
        const q = (r * rowSamples + i - spp) * bytesPer;
        if (bps === 8) buf[p] = (buf[p] + buf[q]) & 255;
        else {
          const cur = le ? buf[p] | (buf[p + 1] << 8) : (buf[p] << 8) | buf[p + 1];
          const prev = le ? buf[q] | (buf[q + 1] << 8) : (buf[q] << 8) | buf[q + 1];
          const s = (cur + prev) & 0xffff;
          if (le) { buf[p] = s & 255; buf[p + 1] = s >> 8; } else { buf[p] = s >> 8; buf[p + 1] = s & 255; }
        }
      }
    }
  };

  const data = new Float64Array(width * height);
  if (tags.has(324)) {
    const tw = one(322, 0);
    const th = one(323, 0);
    const offs = tags.get(324);
    const lens = tags.get(325);
    const across = Math.ceil(width / tw);
    for (let k = 0; k < offs.length; k++) {
      const buf = await readBlock(offs[k], lens[k]);
      undoPredictor(buf, tw * spp);
      const x0 = (k % across) * tw;
      const y0 = Math.floor(k / across) * th;
      for (let y = 0; y < th && y0 + y < height; y++) {
        for (let x = 0; x < tw && x0 + x < width; x++) {
          data[(y0 + y) * width + x0 + x] = sampleAt(buf, (y * tw + x) * spp);
        }
      }
    }
  } else {
    const rps = one(278, height);
    const offs = tags.get(273) ?? [];
    const lens = tags.get(279) ?? [];
    for (let k = 0; k < offs.length; k++) {
      const buf = await readBlock(offs[k], lens[k]);
      undoPredictor(buf, width * spp);
      const y0 = k * rps;
      for (let y = 0; y < rps && y0 + y < height; y++) {
        for (let x = 0; x < width; x++) data[(y0 + y) * width + x] = sampleAt(buf, (y * width + x) * spp);
      }
    }
  }
  const scale = tags.get(33550) ?? null;
  const tie = tags.get(33922) ?? null;
  return { width, height, samples: spp, data, pixelScale: scale, tiepoint: tie };
}

// ------------------------------------------------------------------ вырезки растров

export function buildLandCoverCropUrl(request) {
  const b = request.bbox;
  const cols = Math.max(1, Math.round(request.cols));
  const rows = Math.max(1, Math.round(request.rows));
  return LANDCOVER_CROP_ENDPOINT + "/" + fmt6(b.lonMin) + "," + fmt6(b.latMin) + "," + fmt6(b.lonMax) + "," + fmt6(b.latMax)
    + "/" + cols + "x" + rows + ".tif?url=" + encodeURIComponent(LANDCOVER_COG);
}

export function buildSoilCropUrl(request) {
  const b = request.bbox;
  const cols = Math.max(1, Math.round(request.cols));
  const rows = Math.max(1, Math.round(request.rows));
  return SOIL_WCS_ENDPOINT + "?map=/map/wrb.map&SERVICE=WCS&VERSION=2.0.1&REQUEST=GetCoverage&COVERAGEID=MostProbable"
    + "&SUBSET=Long(" + fmt6(b.lonMin) + "," + fmt6(b.lonMax) + ")&SUBSET=Lat(" + fmt6(b.latMin) + "," + fmt6(b.latMax) + ")"
    + "&FORMAT=image/tiff&SCALESIZE=Long(" + cols + "),Lat(" + rows + ")";
}

/** Растр (строка 0 — север) → сетка запроса (строка 0 — latMin), ближайший сосед по центрам ячеек. */
export function rasterToRequestGrid(raster, cols, rows) {
  const out = new Array(cols * rows);
  for (let r = 0; r < rows; r++) {
    const fy = (r + 0.5) / rows; // доля от юга
    const sy = Math.min(raster.height - 1, Math.max(0, Math.floor((1 - fy) * raster.height)));
    for (let c = 0; c < cols; c++) {
      const sx = Math.min(raster.width - 1, Math.max(0, Math.floor(((c + 0.5) / cols) * raster.width)));
      out[r * cols + c] = raster.data[sy * raster.width + sx];
    }
  }
  return out;
}

async function fetchRasterCrop(url, request, ctx, layer) {
  const { bytes, byteLength } = await ctx.fetchWithByteCap(url, { method: "GET", headers: { Accept: "image/tiff" } });
  const raster = await decodeClassTiff(bytes);
  const cols = Math.max(1, Math.round(request.cols));
  const rows = Math.max(1, Math.round(request.rows));
  return { cols, rows, values: rasterToRequestGrid(raster, cols, rows), bytesFetched: byteLength, layer };
}

export async function fetchLandCoverCrop(request, ctx) {
  return fetchRasterCrop(buildLandCoverCropUrl(request), request, ctx, "landcover");
}

export async function fetchSoilCrop(request, ctx) {
  return fetchRasterCrop(buildSoilCropUrl(request), request, ctx, "soil");
}

// ------------------------------------------------------------------ геометрия полигонов (локальные метры)

function localFrame(bbox) {
  const lat0 = (bbox.latMin + bbox.latMax) / 2;
  const lon0 = (bbox.lonMin + bbox.lonMax) / 2;
  const mLat = 111132.92 - 559.82 * Math.cos(2 * lat0 * Math.PI / 180);
  const mLon = 111412.84 * Math.cos(lat0 * Math.PI / 180) - 93.5 * Math.cos(3 * lat0 * Math.PI / 180);
  return {
    toXY: (p) => ({ x: (p.lon - lon0) * mLon, y: (p.lat - lat0) * mLat }),
    toLL: (q) => ({ lat: lat0 + q.y / mLat, lon: lon0 + q.x / mLon }),
  };
}

function samePt(a, b) { return Math.abs(a.lat - b.lat) < 1e-9 && Math.abs(a.lon - b.lon) < 1e-9; }

function dropClosing(ring) {
  const out = ring.filter((p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lon)).map((p) => ({ lat: p.lat, lon: p.lon }));
  while (out.length > 1 && samePt(out[0], out[out.length - 1])) out.pop();
  return out;
}

/** Sutherland–Hodgman: обрезка кольца прямоугольником bbox. */
export function clipRingToBbox(ring, b) {
  const edges = [
    (p) => p.lon >= b.lonMin, (p) => p.lon <= b.lonMax, (p) => p.lat >= b.latMin, (p) => p.lat <= b.latMax,
  ];
  const cut = [
    (a, c) => ({ lon: b.lonMin, lat: a.lat + ((c.lat - a.lat) * (b.lonMin - a.lon)) / (c.lon - a.lon) }),
    (a, c) => ({ lon: b.lonMax, lat: a.lat + ((c.lat - a.lat) * (b.lonMax - a.lon)) / (c.lon - a.lon) }),
    (a, c) => ({ lat: b.latMin, lon: a.lon + ((c.lon - a.lon) * (b.latMin - a.lat)) / (c.lat - a.lat) }),
    (a, c) => ({ lat: b.latMax, lon: a.lon + ((c.lon - a.lon) * (b.latMax - a.lat)) / (c.lat - a.lat) }),
  ];
  let poly = dropClosing(ring);
  for (let e = 0; e < 4 && poly.length; e++) {
    const out = [];
    for (let i = 0; i < poly.length; i++) {
      const cur = poly[i];
      const prev = poly[(i + poly.length - 1) % poly.length];
      const curIn = edges[e](cur);
      const prevIn = edges[e](prev);
      if (curIn) {
        if (!prevIn) out.push(cut[e](prev, cur));
        out.push(cur);
      } else if (prevIn) {
        out.push(cut[e](prev, cur));
      }
    }
    poly = out;
  }
  return poly;
}

/** Дуглас–Пекер для замкнутого кольца, допуск в метрах. */
export function simplifyRing(ring, toleranceM, frame) {
  if (ring.length <= 4) return ring;
  const pts = ring.map(frame.toXY);
  const n = pts.length;
  // делим кольцо на две цепи по самой удалённой от первой точке
  let far = 1;
  let best = -1;
  for (let i = 1; i < n; i++) {
    const d = (pts[i].x - pts[0].x) ** 2 + (pts[i].y - pts[0].y) ** 2;
    if (d > best) { best = d; far = i; }
  }
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[far] = 1;
  const dp = (chain) => {
    const stack = [[0, chain.length - 1]];
    const kept = new Uint8Array(chain.length);
    kept[0] = 1;
    kept[chain.length - 1] = 1;
    while (stack.length) {
      const [s, e] = stack.pop();
      const a = pts[chain[s]];
      const b = pts[chain[e]];
      let idx = -1;
      let maxD = toleranceM;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      for (let i = s + 1; i < e; i++) {
        const p = pts[chain[i]];
        const d = len < 1e-9 ? Math.hypot(p.x - a.x, p.y - a.y) : Math.abs(dy * p.x - dx * p.y + b.x * a.y - b.y * a.x) / len;
        if (d > maxD) { maxD = d; idx = i; }
      }
      if (idx >= 0) {
        kept[idx] = 1;
        stack.push([s, idx], [idx, e]);
      }
    }
    return chain.filter((_, i) => kept[i]);
  };
  const c1 = [];
  for (let i = 0; i <= far; i++) c1.push(i);
  const c2 = [];
  for (let i = far; i < n; i++) c2.push(i);
  c2.push(0);
  const out = [...dp(c1).slice(0, -1), ...dp(c2).slice(0, -1)];
  return out.length >= 3 ? out.map((i) => ring[i]) : ring;
}

function ringAreaM2(ring, frame) {
  const pts = ring.map(frame.toXY);
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    s += a.x * b.y - b.x * a.y;
  }
  return Math.abs(s) / 2;
}

// ------------------------------------------------------------------ Overpass: полигоны землепользования

export function buildOverpassAreasClause(bbox) {
  const s = fmt6(bbox.latMin) + "," + fmt6(bbox.lonMin) + "," + fmt6(bbox.latMax) + "," + fmt6(bbox.lonMax);
  const parts = [];
  for (const [k, vals] of Object.entries(AREA_FOREST_TAGS)) {
    for (const v of vals) parts.push('way["' + k + '"="' + v + '"](' + s + ");relation[" + '"' + k + '"="' + v + '"](' + s + ");");
  }
  for (const [k, vals] of Object.entries(AREA_BUILTUP_TAGS)) {
    const pat = "^(" + vals.join("|") + ")$";
    parts.push('way["' + k + '"~"' + pat + '"](' + s + ");relation[" + '"' + k + '"~"' + pat + '"](' + s + ");");
  }
  for (const [k, vals] of Object.entries(AREA_WETLAND_TAGS)) {
    for (const v of vals) parts.push('way["' + k + '"="' + v + '"](' + s + ");relation[" + '"' + k + '"="' + v + '"](' + s + ");");
  }
  return parts.join("");
}

function areaKindOfTags(tags) {
  if (!tags) return null;
  if (tags.landuse === "forest" || tags.natural === "wood") return "forest";
  if (tags.natural === "wetland") return "wetland";
  if (AREA_BUILTUP_TAGS.landuse.includes(tags.landuse) || AREA_BUILTUP_TAGS.place.includes(tags.place)) return "building";
  return null;
}

function stitchRings(members) {
  const segs = members.filter((m) => Array.isArray(m.geometry) && m.geometry.length >= 2 && (m.role === "outer" || m.role === "" || m.role === undefined))
    .map((m) => m.geometry.map((p) => ({ lat: p.lat, lon: p.lon })));
  const rings = [];
  const used = new Array(segs.length).fill(false);
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    used[i] = true;
    let ring = segs[i].slice();
    let guard = 0;
    while (!samePt(ring[0], ring[ring.length - 1]) && guard++ < segs.length + 1) {
      const end = ring[ring.length - 1];
      let joined = false;
      for (let j = 0; j < segs.length; j++) {
        if (used[j]) continue;
        const s = segs[j];
        if (samePt(s[0], end)) { ring = ring.concat(s.slice(1)); used[j] = true; joined = true; break; }
        if (samePt(s[s.length - 1], end)) { ring = ring.concat(s.slice(0, -1).reverse()); used[j] = true; joined = true; break; }
      }
      if (!joined) break;
    }
    if (ring.length >= 4 && samePt(ring[0], ring[ring.length - 1])) rings.push(ring);
  }
  return rings;
}

// Зона и полушарие берутся из самой точки (без принудительной зоны), поэтому координаты
// корректны в любой зоне UTM и в обоих полушариях.
function zonePoint(lat, lon) {
  const u = latLonToUtm(lat, lon);
  const hemisphere = ((u.hemisphere === "N" || u.hemisphere === "S") ? u.hemisphere : resolveHemisphere(u.hemisphere ?? null, { lat }));
  const d = describePosition({ zone: u.zone, hemisphere, eastingM: u.eastingM, northingM: u.northingM });
  return {
    eastingM: r2(u.eastingM), northingM: r2(u.northingM), easting: r2(u.eastingM), northing: r2(u.northingM),
    zone: u.zone, hemisphere, mgrs: d.mgrs, lat: r6(lat), lon: r6(lon),
  };
}

function makeZone(id, kind, ringLL, extra = {}) {
  const forest = kind === "forest";
  const wetland = kind === "wetland" || kind === "swamp";
  return {
    id,
    kind,
    labelRu: forest ? "Лес" : wetland ? "Болото" : "Застройка (urban_light, допущение)",
    heightM: forest ? 15 : wetland ? 0 : 8,
    density: forest ? 1 : wetland ? 0 : 0.5,
    ...(wetland ? { surface: "wetland" } : forest ? {} : { surface: "urban_light", assumption: "допущение" }),
    polygon: ringLL.map((p) => zonePoint(p.lat, p.lon)),
    ...extra,
  };
}

/**
 * Полигоны Overpass → зоны kind forest / building в форме зон terrain_dem (UTM + MGRS).
 */
export function buildAreaZonesFromOsm(payload, request, opts = {}) {
  const bbox = request.bbox;
  const frame = localFrame(bbox);
  const tol = Number(opts.simplifyM) > 0 ? Number(opts.simplifyM) : AREAS_SIMPLIFY_M;
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.elements) ? payload.elements : [];
  const zones = [];
  const sorted = list.filter((el) => el && (el.type === "way" || el.type === "relation"))
    .slice().sort((a, b) => (a.type === b.type ? Number(a.id) - Number(b.id) : a.type < b.type ? -1 : 1));
  for (const el of sorted) {
    const kind = areaKindOfTags(el.tags);
    if (!kind) continue;
    let rings = [];
    if (el.type === "way") {
      if (Array.isArray(el.geometry) && el.geometry.length >= 4) rings = [el.geometry];
    } else if (Array.isArray(el.members)) {
      rings = stitchRings(el.members);
    }
    rings.forEach((ring, ri) => {
      const clipped = clipRingToBbox(ring, bbox);
      if (clipped.length < 3) return;
      if (ringAreaM2(clipped, frame) < 400) return;
      const simp = simplifyRing(clipped, tol, frame);
      if (simp.length < 3) return;
      const id = "osm_area_" + el.type + "_" + el.id + (rings.length > 1 ? "_" + ri : "");
      zones.push(makeZone(id, kind, simp, { source: "osm_areas", osmType: el.type, osmId: el.id ?? null }));
    });
  }
  return zones;
}

// ------------------------------------------------------------------ растр → зоны (объединение ячеек в прямоугольники)

function cellEdges(b, cols, rows) {
  const lonAt = (c) => (cols > 1 ? b.lonMin + ((b.lonMax - b.lonMin) * c) / (cols - 1) : b.lonMin);
  const latAt = (r) => (rows > 1 ? b.latMin + ((b.latMax - b.latMin) * r) / (rows - 1) : b.latMin);
  const lonEdge = (i) => (i <= 0 ? b.lonMin : i >= cols ? b.lonMax : (lonAt(i - 1) + lonAt(i)) / 2);
  const latEdge = (j) => (j <= 0 ? b.latMin : j >= rows ? b.latMax : (latAt(j - 1) + latAt(j)) / 2);
  return { lonEdge, latEdge };
}

/** Жадное объединение соседних ячеек одного класса в прямоугольники. */
export function coverGridToZones(values, cols, rows, bbox) {
  const { lonEdge, latEdge } = cellEdges(bbox, cols, rows);
  const cls = (r, c) => {
    const v = values[r * cols + c];
    return isForestClass(v) ? 1 : isBuiltupClass(v) ? 2 : isWetlandClass(v) ? 3 : 0;
  };
  const used = new Uint8Array(cols * rows);
  const zones = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const k = cls(r, c);
      if (!k || used[r * cols + c]) continue;
      let c1 = c;
      while (c1 + 1 < cols && cls(r, c1 + 1) === k && !used[r * cols + c1 + 1]) c1++;
      let r1 = r;
      grow: while (r1 + 1 < rows) {
        for (let cc = c; cc <= c1; cc++) if (cls(r1 + 1, cc) !== k || used[(r1 + 1) * cols + cc]) break grow;
        r1++;
      }
      for (let rr = r; rr <= r1; rr++) for (let cc = c; cc <= c1; cc++) used[rr * cols + cc] = 1;
      const w = lonEdge(c);
      const e = lonEdge(c1 + 1);
      const s = latEdge(r);
      const nn = latEdge(r1 + 1);
      const ring = [{ lat: s, lon: w }, { lat: s, lon: e }, { lat: nn, lon: e }, { lat: nn, lon: w }];
      const kindName = k === 1 ? "forest" : k === 2 ? "building" : "wetland";
      const idTag = k === 1 ? "forest" : k === 2 ? "builtup" : "wetland";
      zones.push(makeZone("cover_" + idTag + "_" + r + "_" + c, kindName, ring, { source: "landcover_raster" }));
    }
  }
  return zones;
}

// ------------------------------------------------------------------ локальные наборы данных

/** Пересекает ли bbox extent хотя бы одного локального набора данных (выбор по bbox, не по названию места). */
export function bboxOverlapsLocalTerrain(b) {
  return localTerrainDatasetsForBbox(b).length > 0;
}

/** Локальные зоны леса/застройки всех наборов, пересекающих bbox. */
export function localAreaZonesForBbox(b) {
  return localAreaZonesFromData(b);
}

/** Пересечение с любым локальным набором данных. */
export function overlapsLocalDataset(b) {
  return bboxOverlapsLocalTerrain(b);
}

/** Зоны леса/застройки переданного списка зон встроенного набора. */
export function localDatasetZones(zones) {
  return (zones ?? []).filter((z) => z.kind === "forest" || z.kind === "treeline" || z.kind === "building")
    .map((z) => ({ ...z, polygon: z.polygon.map((p) => ({ ...p })), source: "local_" + (defaultLocalTerrainDataset()?.id ?? "local") }));
}

// ------------------------------------------------------------------ покрытия дорог

const SURFACE_MAP = Object.freeze({
  asphalt: "asphalt", paved: "asphalt", concrete: "asphalt", "concrete:plates": "asphalt", "concrete:lanes": "asphalt",
  paving_stones: "asphalt", sett: "asphalt", cobblestone: "asphalt", chipseal: "asphalt", metal: "asphalt",
  gravel: "gravel", fine_gravel: "gravel", compacted: "gravel", pebblestone: "gravel",
  dirt: "dirt_road", unpaved: "dirt_road", ground: "dirt_road", earth: "dirt_road", grass: "dirt_road",
  mud: "dirt_road", sand: "dirt_road", wood: "dirt_road", woodchips: "dirt_road",
});
const HIGHWAY_DEFAULT_SURFACE = Object.freeze({
  motorway: "asphalt", motorway_link: "asphalt", trunk: "asphalt", trunk_link: "asphalt", primary: "asphalt",
  primary_link: "asphalt", secondary: "asphalt", secondary_link: "asphalt", tertiary: "asphalt", tertiary_link: "asphalt",
  unclassified: "gravel", residential: "asphalt", living_street: "asphalt", service: "gravel", track: "dirt_road",
});
const TRACKTYPE_SURFACE = Object.freeze({ grade1: "gravel", grade2: "dirt_road", grade3: "dirt_road", grade4: "dirt_road", grade5: "dirt_road" });
const BAD_SMOOTHNESS = new Set(["bad", "very_bad"]);
const VERY_BAD_SMOOTHNESS = new Set(["horrible", "very_horrible", "impassable"]);

/**
 * surface / tracktype / smoothness → класс покрытия дороги: asphalt | gravel | dirt_road.
 */
export function mapRoadSurfaceClass(tags = {}, highway = tags?.highway) {
  const raw = typeof tags.surface === "string" ? tags.surface.split(";")[0].trim().toLowerCase() : null;
  let surface = raw && SURFACE_MAP[raw] ? SURFACE_MAP[raw] : null;
  let basis = surface ? "surface" : null;
  const tt = typeof tags.tracktype === "string" ? tags.tracktype.trim().toLowerCase() : null;
  if (!surface && tt && TRACKTYPE_SURFACE[tt]) { surface = TRACKTYPE_SURFACE[tt]; basis = "tracktype"; }
  if (!surface) { surface = HIGHWAY_DEFAULT_SURFACE[highway] ?? "dirt_road"; basis = "highway"; }
  const sm = typeof tags.smoothness === "string" ? tags.smoothness.trim().toLowerCase() : null;
  if (sm && VERY_BAD_SMOOTHNESS.has(sm)) { surface = "dirt_road"; basis = "smoothness"; }
  else if (sm && BAD_SMOOTHNESS.has(sm) && surface === "asphalt") { surface = "gravel"; basis = "smoothness"; }
  return { surface, basis };
}

function wayKey(geom) {
  return geom.map((p) => Math.round(p.lat * 1e6) + "," + Math.round(p.lon * 1e6)).join(";");
}

/**
 * Переписывает tags.surface дорог по surface/tracktype/smoothness, чтобы существующее
 * преобразование дорог выдало итоговый класс. Возвращает новый payload и индекс тегов по геометрии.
 */
export function applyRoadSurfaceTags(payload) {
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.elements) ? payload.elements : [];
  const index = new Map();
  const elements = list.map((el) => {
    if (!el || typeof el !== "object") return el;
    const tags = { ...(el.tags ?? {}) };
    if (!tags.highway || !Array.isArray(el.geometry)) return { ...el, tags };
    const m = mapRoadSurfaceClass(tags, tags.highway);
    const key = wayKey(el.geometry);
    if (!index.has(key)) index.set(key, { surface: m.surface, basis: m.basis, smoothness: tags.smoothness ?? null, tracktype: tags.tracktype ?? null });
    return { ...el, tags: { ...tags, surface: m.surface === "dirt_road" ? "dirt" : m.surface } };
  });
  return { payload: { elements }, index };
}

/** Сопоставляет готовые сегменты дорог с исходными линиями и уточняет покрытие. */
export function refineRoadSegmentSurfaces(segments, index) {
  if (!index || !index.size) return segments;
  return segments.map((seg) => {
    const key = wayKey(seg.points);
    let hit = index.get(key) ?? null;
    if (!hit) {
      // обрезанный по bbox сегмент — часть исходной линии
      const first = Math.round(seg.points[0].lat * 1e6) + "," + Math.round(seg.points[0].lon * 1e6);
      for (const [k, v] of index) {
        if (k.includes(first)) { hit = v; break; }
      }
    }
    return hit ? { ...seg, surface: hit.surface } : seg;
  });
}

// ------------------------------------------------------------------ почвы

// Тип почв (WRB) → класс грунта встроенной карты театра.
export const WRB_TO_SOIL_CLASS = Object.freeze({
  0: "gray_forest_loam", 1: "polissia_sandy_peat", 2: "gray_forest_loam", 3: "gray_forest_loam", 4: "polissia_sandy_peat",
  5: "steppe_chestnut_loam", 6: "gray_forest_loam", 7: "chernozem_clay_loam", 8: "polissia_sandy_peat", 9: "steppe_chestnut_loam",
  10: "gray_forest_loam", 11: "river_floodplain_alluvial", 12: "polissia_sandy_peat", 13: "steppe_chestnut_loam",
  14: "polissia_sandy_peat", 15: "steppe_chestnut_loam", 16: "gray_forest_loam", 17: "gray_forest_loam", 18: "gray_forest_loam",
  19: "gray_forest_loam", 20: "chernozem_clay_loam", 21: "polissia_sandy_peat", 22: "gray_forest_loam", 23: "polissia_sandy_peat",
  24: "gray_forest_loam", 25: "steppe_chestnut_loam", 26: "steppe_chestnut_loam", 27: "polissia_sandy_peat",
  28: "gray_forest_loam", 29: "chernozem_clay_loam",
});

export function soilClassForWrb(code) {
  return WRB_TO_SOIL_CLASS[code] ?? null;
}

export function pointToLatLon(p, zone, hemi) {
  if (p === null || p === undefined) return null;
  if (typeof p === "string") { const u = mgrsToUtm(p); return utmToLatLon(u.zone, u.hemisphere, u.eastingM, u.northingM); }
  if (typeof p !== "object") return null;
  if (typeof p.lat === "number" && typeof p.lon === "number") return { lat: p.lat, lon: p.lon };
  if (p.position && p.position !== p) return pointToLatLon(p.position, zone, hemi);
  if (typeof p.mgrs === "string") return pointToLatLon(p.mgrs, zone, hemi);
  const e = typeof p.eastingM === "number" ? p.eastingM : p.easting;
  const n = typeof p.northingM === "number" ? p.northingM : p.northing;
  if (typeof e === "number" && typeof n === "number") return utmToLatLon(p.zone ?? zone, ((p.hemisphere === "N" || p.hemisphere === "S") ? p.hemisphere : resolveHemisphere(p.hemisphere ?? null, hemi ?? null)), e, n);
  return null;
}

export function soilRecordForClass(soilClass) {
  const src = SOIL_DATA.soilClasses?.[soilClass];
  if (!src) return null;
  const t = src.trafficability;
  return {
    soilClass,
    trafficability: {
      dry: { ...t.dry }, wet_rasputitsa: { ...t.wet_rasputitsa }, frozen: { ...t.frozen },
    },
  };
}

export { getSoilLiteAtLatLon };
