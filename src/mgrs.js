import LEGACY_LOCAL_DATASET from "../data/local_terrain/hostomel.json" with { type: "json" };
// WGS-84 <-> UTM <-> MGRS. Чистые функции без DOM и без случайности.
// Прямая/обратная поперечная проекция Меркатора — ряды Krüger (Karney 2011, порядок n^6),
// точность на уровне миллиметров внутри зоны UTM.
// Правила 100-км квадратов MGRS — DMA TM 8358.1 / NGA: колонки повторяются каждые 3 зоны,
// строки — каждые 2 зоны (сдвиг на 5 букв для чётных зон), повтор строк каждые 2 000 км.

export const WGS84 = Object.freeze({ a: 6378137, f: 1 / 298.257223563 });
const A = WGS84.a;
const F = WGS84.f;
const N_ = F / (2 - F); // третье сжатие
const K0 = 0.9996;
const FALSE_EASTING = 500000;
const FALSE_NORTHING_SOUTH = 10000000;

const DEG = Math.PI / 180;

// Радиус спрямляющей сферы
const A_RECT = (A / (1 + N_)) * (1 + (N_ * N_) / 4 + (N_ ** 4) / 64);
const K0_A_RECT = K0 * A_RECT;
const SQRT_N = Math.sqrt(N_);
const TWO_SQRT_N = (2 * SQRT_N) / (1 + N_);
const ECC = Math.sqrt(F * (2 - F));
const ONE_MINUS_E2 = 1 - ECC * ECC;

// Ограниченный кэш разбора строк MGRS и одноэлементные кэши последнего вызова без строковых ключей.
const MGRS_CACHE_MAX = 8192;
const mgrsToUtmCache = new Map();
let lastLlLat = NaN, lastLlLon = NaN, lastLlZone = 0, lastLlRes = null;
let lastUtmZone = 0, lastUtmHemi = "", lastUtmE = NaN, lastUtmN = NaN, lastUtmLat = 0, lastUtmLon = 0;

export function clearMgrsCaches() {
  mgrsToUtmCache.clear();
  lastLlLat = NaN; lastLlRes = null;
  lastUtmZone = 0; lastUtmHemi = "";
}

export function getMgrsCacheStats() {
  return {
    mgrsToUtm: mgrsToUtmCache.size,
    maxSize: MGRS_CACHE_MAX,
  };
}

// Коэффициенты рядов Krüger
const ALPHA = [
  N_ / 2 - (2 / 3) * N_ ** 2 + (5 / 16) * N_ ** 3 + (41 / 180) * N_ ** 4 - (127 / 288) * N_ ** 5 + (7891 / 37800) * N_ ** 6,
  (13 / 48) * N_ ** 2 - (3 / 5) * N_ ** 3 + (557 / 1440) * N_ ** 4 + (281 / 630) * N_ ** 5 - (1983433 / 1935360) * N_ ** 6,
  (61 / 240) * N_ ** 3 - (103 / 140) * N_ ** 4 + (15061 / 26880) * N_ ** 5 + (167603 / 181440) * N_ ** 6,
  (49561 / 161280) * N_ ** 4 - (179 / 168) * N_ ** 5 + (6601661 / 7257600) * N_ ** 6,
  (34729 / 80640) * N_ ** 5 - (3418889 / 1995840) * N_ ** 6,
  (212378941 / 319334400) * N_ ** 6,
];
const BETA = [
  N_ / 2 - (2 / 3) * N_ ** 2 + (37 / 96) * N_ ** 3 - (1 / 360) * N_ ** 4 - (81 / 512) * N_ ** 5 + (96199 / 604800) * N_ ** 6,
  (1 / 48) * N_ ** 2 + (1 / 15) * N_ ** 3 - (437 / 1440) * N_ ** 4 + (46 / 105) * N_ ** 5 - (1118711 / 3870720) * N_ ** 6,
  (17 / 480) * N_ ** 3 - (37 / 840) * N_ ** 4 - (209 / 4480) * N_ ** 5 + (5569 / 90720) * N_ ** 6,
  (4397 / 161280) * N_ ** 4 - (11 / 504) * N_ ** 5 - (830251 / 7257600) * N_ ** 6,
  (4583 / 161280) * N_ ** 5 - (108847 / 3991680) * N_ ** 6,
  (20648693 / 638668800) * N_ ** 6,
];
const DELTA = [
  2 * N_ - (2 / 3) * N_ ** 2 - 2 * N_ ** 3 + (116 / 45) * N_ ** 4 + (26 / 45) * N_ ** 5 - (2854 / 675) * N_ ** 6,
  (7 / 3) * N_ ** 2 - (8 / 5) * N_ ** 3 - (227 / 45) * N_ ** 4 + (2704 / 315) * N_ ** 5 + (2323 / 945) * N_ ** 6,
  (56 / 15) * N_ ** 3 - (136 / 35) * N_ ** 4 - (1262 / 105) * N_ ** 5 + (73814 / 2835) * N_ ** 6,
  (4279 / 630) * N_ ** 4 - (332 / 35) * N_ ** 5 - (399572 / 14175) * N_ ** 6,
  (4174 / 315) * N_ ** 5 - (144838 / 6237) * N_ ** 6,
  (601676 / 22275) * N_ ** 6,
];

export const NATO_MILS_PER_CIRCLE = 6400;

function assertFinite(v, name) {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new TypeError(`${name} must be a finite number`);
}

/** Номер зоны UTM с исключениями для Норвегии (32V) и Шпицбергена (31X/33X/35X/37X). */
export function utmZoneFor(lat, lon) {
  let l = ((lon + 180) % 360 + 360) % 360 - 180;
  if (l === 180) l = -180;
  let zone = Math.floor((l + 180) / 6) + 1;
  if (zone > 60) zone = 60;
  if (lat >= 56 && lat < 64 && l >= 3 && l < 12) zone = 32;
  if (lat >= 72 && lat < 84) {
    if (l >= 0 && l < 9) zone = 31;
    else if (l >= 9 && l < 21) zone = 33;
    else if (l >= 21 && l < 33) zone = 35;
    else if (l >= 33 && l < 42) zone = 37;
  }
  return zone;
}

export function centralMeridianDeg(zone) {
  return (zone - 1) * 6 - 180 + 3;
}

const BAND_LETTERS = "CDEFGHJKLMNPQRSTUVWX";

/** Буква широтного пояса MGRS (C..X без I и O; X — 72..84°N). */
export function latitudeBand(lat) {
  if (lat < -80 || lat > 84) throw new RangeError(`Latitude ${lat} is outside MGRS/UTM range [-80, 84]`);
  if (lat >= 72) return "X";
  const idx = Math.floor((lat + 80) / 8);
  return BAND_LETTERS[Math.min(idx, BAND_LETTERS.length - 1)];
}

function bandSouthLat(band) {
  const i = BAND_LETTERS.indexOf(band);
  if (i < 0) throw new RangeError(`Invalid latitude band: ${band}`);
  return -80 + 8 * i;
}

/**
 * Широта/долгота (градусы) -> UTM.
 * opts.zone — принудительная зона (для работы у границ зон в одной сетке).
 */
export function latLonToUtm(lat, lon, opts = {}) {
  assertFinite(lat, "lat");
  assertFinite(lon, "lon");
  if (lat < -80 || lat > 84) throw new RangeError(`Latitude ${lat} is outside UTM range [-80, 84]`);
  const zone = opts.zone ?? utmZoneFor(lat, lon);
  if (!Number.isInteger(zone) || zone < 1 || zone > 60) throw new RangeError(`Invalid UTM zone: ${zone}`);
  if (lastLlRes !== null && zone === lastLlZone && lat === lastLlLat && lon === lastLlLon) {
    return { zone: lastLlRes.zone, hemisphere: lastLlRes.hemisphere, eastingM: lastLlRes.eastingM, northingM: lastLlRes.northingM, band: lastLlRes.band };
  }
  const lon0 = centralMeridianDeg(zone);
  let dLon = lon - lon0;
  dLon = ((dLon + 180) % 360 + 360) % 360 - 180;
  const phi = lat * DEG;
  const lam = dLon * DEG;

  const sinPhi = Math.sin(phi);
  const t = Math.sinh(Math.atanh(sinPhi) - TWO_SQRT_N * Math.atanh(TWO_SQRT_N * sinPhi));
  const xiPrime = Math.atan2(t, Math.cos(lam));
  const etaPrime = Math.atanh(Math.sin(lam) / Math.sqrt(1 + t * t));

  let xi = xiPrime;
  let eta = etaPrime;
  for (let j = 1; j <= 6; j++) {
    const a = ALPHA[j - 1];
    const twoJXi = 2 * j * xiPrime;
    const twoJEta = 2 * j * etaPrime;
    xi += a * Math.sin(twoJXi) * Math.cosh(twoJEta);
    eta += a * Math.cos(twoJXi) * Math.sinh(twoJEta);
  }
  const eastingM = FALSE_EASTING + K0_A_RECT * eta;
  let northingM = K0_A_RECT * xi;
  const hemisphere = lat >= 0 ? "N" : "S";
  if (hemisphere === "S") northingM += FALSE_NORTHING_SOUTH;
  const band = latitudeBand(lat);
  lastLlZone = zone; lastLlLat = lat; lastLlLon = lon;
  lastLlRes = { zone, hemisphere, eastingM, northingM, band };
  return { zone, hemisphere, eastingM, northingM, band };
}

/** UTM -> широта/долгота (градусы). */
export function utmToLatLon(zone, hemisphere, eastingM, northingM) {
  if (!Number.isInteger(zone) || zone < 1 || zone > 60) throw new RangeError(`Invalid UTM zone: ${zone}`);
  const hemi = hemisphere === "N" || hemisphere === "S" ? hemisphere
    : (hemisphere === undefined || hemisphere === null ? resolveHemisphere(null) : null);
  if (hemi !== "N" && hemi !== "S") throw new RangeError("Неизвестное полушарие UTM (hemisphere): " + String(hemisphere) + "; допустимы только N или S");
  assertFinite(eastingM, "eastingM");
  assertFinite(northingM, "northingM");
  if (zone === lastUtmZone && hemi === lastUtmHemi && eastingM === lastUtmE && northingM === lastUtmN) {
    return { lat: lastUtmLat, lon: lastUtmLon };
  }
  const x = eastingM - FALSE_EASTING;
  const y = hemi === "S" ? northingM - FALSE_NORTHING_SOUTH : northingM;
  const xi = y / K0_A_RECT;
  const eta = x / K0_A_RECT;
  let xiPrime = xi;
  let etaPrime = eta;
  for (let j = 1; j <= 6; j++) {
    const b = BETA[j - 1];
    const twoJXi = 2 * j * xi;
    const twoJEta = 2 * j * eta;
    xiPrime -= b * Math.sin(twoJXi) * Math.cosh(twoJEta);
    etaPrime -= b * Math.cos(twoJXi) * Math.sinh(twoJEta);
  }
  const sinhEta = Math.sinh(etaPrime);
  const sinXi = Math.sin(xiPrime);
  const cosXi = Math.cos(xiPrime);
  const tauPrime = sinXi / Math.sqrt(sinhEta * sinhEta + cosXi * cosXi);
  // Итерация Ньютона для tau (tan широты) из конформного tau'
  let tau = tauPrime;
  for (let i = 0; i < 8; i++) {
    const tau2 = tau * tau;
    const sqrt1Tau2 = Math.sqrt(1 + tau2);
    const sig = Math.sinh(ECC * Math.atanh((ECC * tau) / sqrt1Tau2));
    const tauA = tau * Math.sqrt(1 + sig * sig) - sig * sqrt1Tau2;
    const dTau = ((tauPrime - tauA) / Math.sqrt(1 + tauA * tauA)) *
      ((1 + ONE_MINUS_E2 * tau2) / (ONE_MINUS_E2 * sqrt1Tau2));
    tau += dTau;
    if (Math.abs(dTau) < 1e-15) break;
  }
  const lat = Math.atan(tau) / DEG;
  const lam = Math.atan2(sinhEta, cosXi);
  let lon = centralMeridianDeg(zone) + lam / DEG;
  lon = ((lon + 180) % 360 + 360) % 360 - 180;
  lastUtmZone = zone; lastUtmHemi = hemi; lastUtmE = eastingM; lastUtmN = northingM;
  lastUtmLat = lat; lastUtmLon = lon;
  return { lat, lon };
}

// ---------- MGRS 100-км квадраты ----------

const COLUMN_SETS = ["ABCDEFGH", "JKLMNPQR", "STUVWXYZ"];
const ROW_SETS = ["ABCDEFGHJKLMNPQRSTUV", "FGHJKLMNPQRSTUVABCDE"];

function columnLettersForZone(zone) {
  return COLUMN_SETS[(zone - 1) % 3];
}
function rowLettersForZone(zone) {
  return ROW_SETS[(zone - 1) % 2];
}

export const MGRS_PRECISIONS = Object.freeze({ 1: 5, 10: 4, 100: 3, 1000: 2, 10000: 1, 100000: 0 });

function digitsForPrecision(precisionMeters) {
  const d = MGRS_PRECISIONS[precisionMeters];
  if (d === undefined) {
    throw new RangeError(`Unsupported MGRS precision ${precisionMeters} m (allowed: 1, 10, 100, 1000, 10000, 100000)`);
  }
  return d;
}

function squareLetters(zone, eastingM, northingM) {
  const cols = columnLettersForZone(zone);
  const colIdx = Math.floor(eastingM / 100000) - 1;
  if (colIdx < 0 || colIdx >= cols.length) {
    throw new RangeError(`Easting ${eastingM} out of MGRS 100 km column range for zone ${zone}`);
  }
  const rows = rowLettersForZone(zone);
  const rowIdx = Math.floor(northingM / 100000) % 20;
  return cols[colIdx] + rows[rowIdx];
}

/** UTM -> строка MGRS. precisionMeters: 1 (5+5), 10 (4+4), 100 (3+3), 1000 (2+2), 10000, 100000. */
export function utmToMgrs(utm, precisionMeters = 1) {
  if (!utm || typeof utm !== "object") throw new TypeError("utmToMgrs expects a UTM object");
  const digits = digitsForPrecision(precisionMeters);
  const { zone, eastingM, northingM } = utm;
  const band = utm.band ?? latitudeBand(utmToLatLon(zone, utm.hemisphere, eastingM, northingM).lat);
  const sq = squareLetters(zone, eastingM, northingM);
  const div = 10 ** (5 - digits);
  const e = Math.floor((eastingM % 100000) / div + 1e-7);
  const n = Math.floor((northingM % 100000) / div + 1e-7);
  const es = digits === 0 ? "" : String(e).padStart(digits, "0");
  const ns = digits === 0 ? "" : String(n).padStart(digits, "0");
  return `${String(zone).padStart(2, "0")}${band}${sq}${es}${ns}`;
}

const MGRS_RE = /^(\d{1,2})\s*([C-HJ-NP-X])\s*([A-HJ-NP-Z])\s*([A-HJ-NP-Z])\s*(\d*)$/;

/** Разбор строки MGRS. */
export function parseMgrs(mgrsStr) {
  if (typeof mgrsStr !== "string") throw new TypeError("MGRS must be a string");
  const s = mgrsStr.toUpperCase().replace(/\s+/g, "");
  const m = MGRS_RE.exec(s);
  if (!m) throw new RangeError(`Invalid MGRS string: ${mgrsStr}`);
  const zone = Number(m[1]);
  if (zone < 1 || zone > 60) throw new RangeError(`Invalid MGRS zone: ${zone}`);
  const digitsAll = m[5];
  if (digitsAll.length % 2 !== 0 || digitsAll.length > 10) {
    throw new RangeError(`MGRS numeric part must have an even length 0..10: ${mgrsStr}`);
  }
  const digits = digitsAll.length / 2;
  return {
    zone,
    band: m[2],
    column: m[3],
    row: m[4],
    eastingDigits: digitsAll.slice(0, digits),
    northingDigits: digitsAll.slice(digits),
    digits,
    precisionM: 10 ** (5 - digits),
    normalized: s,
  };
}

/**
 * MGRS -> UTM. По умолчанию возвращает центр квадрата указанной точности
 * (anchor: "center"); anchor: "sw" — юго-западный угол.
 */
export function mgrsToUtm(mgrsStr, opts = {}) {
  const anchor = opts.anchor === "sw" ? "sw" : "center";
  const cacheKey = typeof mgrsStr === "string" ? anchor + "|" + mgrsStr : null;
  if (cacheKey !== null) {
    const hit = mgrsToUtmCache.get(cacheKey);
    if (hit !== undefined) {
      return {
        zone: hit.zone, hemisphere: hit.hemisphere, eastingM: hit.eastingM, northingM: hit.northingM,
        band: hit.band, precisionM: hit.precisionM, square: hit.square,
      };
    }
  }
  const p = parseMgrs(mgrsStr);
  const cols = columnLettersForZone(p.zone);
  const colIdx = cols.indexOf(p.column);
  if (colIdx < 0) throw new RangeError(`Column letter ${p.column} is not valid in zone ${p.zone}`);
  const rows = rowLettersForZone(p.zone);
  const rowIdx = rows.indexOf(p.row);
  if (rowIdx < 0) throw new RangeError(`Row letter ${p.row} is not valid`);
  const easting100k = (colIdx + 1) * 100000;
  const mult = 10 ** (5 - p.digits);
  const eOff = (p.digits ? Number(p.eastingDigits) : 0) * mult;
  const nOff = (p.digits ? Number(p.northingDigits) : 0) * mult;

  const south = bandSouthLat(p.band);
  const hemisphere = south >= 0 ? "N" : "S";
  const bandSouth = latLonToUtm(south, centralMeridianDeg(p.zone), { zone: p.zone });
  const nBand = Math.floor(bandSouth.northingM / 100000) * 100000;
  const n100k = rowIdx * 100000;
  let n2m = 0;
  while (n2m + n100k + nOff < nBand - 100000) n2m += 2000000;
  // если квадрат лежит чуть южнее низа пояса (пояс не выровнен по 100 км) — оставляем
  let northingM = n2m + n100k + nOff;
  let eastingM = easting100k + eOff;
  if (opts.anchor !== "sw") {
    eastingM += p.precisionM / 2;
    northingM += p.precisionM / 2;
  }
  const out = {
    zone: p.zone,
    hemisphere,
    eastingM,
    northingM,
    band: p.band,
    precisionM: p.precisionM,
    square: p.column + p.row,
  };
  if (cacheKey !== null) {
    if (mgrsToUtmCache.size >= MGRS_CACHE_MAX) {
      mgrsToUtmCache.delete(mgrsToUtmCache.keys().next().value);
    }
    mgrsToUtmCache.set(cacheKey, out);
    return {
      zone: out.zone, hemisphere: out.hemisphere, eastingM: out.eastingM, northingM: out.northingM,
      band: out.band, precisionM: out.precisionM, square: out.square,
    };
  }
  return out;
}

/** Широта/долгота -> MGRS. */
export function latLonToMgrs(lat, lon, precisionMeters = 1, opts = {}) {
  return utmToMgrs(latLonToUtm(lat, lon, opts), precisionMeters);
}

/** MGRS -> широта/долгота (центр квадрата точности, если не указан anchor: "sw"). */
export function mgrsToLatLon(mgrsStr, opts = {}) {
  const u = mgrsToUtm(mgrsStr, opts);
  const ll = utmToLatLon(u.zone, u.hemisphere, u.eastingM, u.northingM);
  return { ...ll, zone: u.zone, hemisphere: u.hemisphere, precisionM: u.precisionM };
}

// ---------- Позиции и метрическая геометрия ----------

/**
 * Полушарие UTM-позиции: явное hemisphere; иначе по широте, если она есть у позиции;
 * иначе ошибка (полушарие по умолчанию не предполагается).
 */
function hemisphereOf(h, pos) {
  if (h === "N" || h === "S") return h;
  if (h !== undefined && h !== null) throw new RangeError("Неизвестное полушарие UTM (hemisphere): " + String(h) + "; допустимы только N или S");
  const lat = typeof pos?.lat === "number" ? pos.lat : (typeof pos?.latitude === "number" ? pos.latitude : null);
  if (lat !== null && Number.isFinite(lat)) return lat < 0 ? "S" : "N";
  throw new RangeError("Не задано полушарие UTM (hemisphere): у позиции нет широты, укажите hemisphere N или S");
}

// Полушарие активной сетки боя; регистрируется terrain_dem (mgrs.js не импортирует terrain_dem).
let ACTIVE_FRAME_HEMISPHERE = null;
export function setActiveFrameHemisphere(hemisphere) {
  ACTIVE_FRAME_HEMISPHERE = hemisphere === "N" || hemisphere === "S" ? hemisphere : null;
}

function inferredHemisphere(o) {
  if (o === null || o === undefined) return null;
  if (o === "N" || o === "S") return o;
  if (typeof o !== "object") throw new RangeError("Неизвестное полушарие UTM (hemisphere): " + String(o) + "; допустимы только N или S");
  const h = o.hemisphere;
  if (h === "N" || h === "S") return h;
  if (h !== undefined && h !== null) return hemisphereOf(h, o);
  if (typeof o.lat === "number" && Number.isFinite(o.lat)) return o.lat < 0 ? "S" : "N";
  if (typeof o.latitude === "number" && Number.isFinite(o.latitude)) return o.latitude < 0 ? "S" : "N";
  if (typeof o.band === "string" && o.band.length === 1) {
    const b = o.band.toUpperCase();
    if (BAND_LETTERS.includes(b)) return b >= "N" ? "N" : "S";
  }
  if (typeof o.mgrs === "string") {
    const mm = o.mgrs.replace(/\s+/g, "").toUpperCase().match(/^\d{1,2}([C-HJ-NP-X])/);
    if (mm) return mm[1] >= "N" ? "N" : "S";
  }
  if (typeof o.centerLat === "number" && Number.isFinite(o.centerLat)) return o.centerLat < 0 ? "S" : "N";
  if (o.utmHemisphere === "N" || o.utmHemisphere === "S") return o.utmHemisphere;
  if (o.aoGridFrame && typeof o.aoGridFrame === "object") {
    const f = o.aoGridFrame.hemisphere;
    if (f === "N" || f === "S") return f;
  }
  return null;
}

/**
 * Полушарие UTM без значения по умолчанию: явное значение, широта или широтная зона MGRS точки,
 * затем контекст (другая точка, среда, сетка), затем активная сетка боя. Иначе — ошибка.
 */
export function resolveHemisphere(first, context = null) {
  if (first !== null && typeof first === "object" && (first.hemisphere === "N" || first.hemisphere === "S")) return first.hemisphere;
  const a = inferredHemisphere(first);
  if (a !== null) return a;
  const b = inferredHemisphere(context);
  if (b !== null) return b;
  if (ACTIVE_FRAME_HEMISPHERE !== null) return ACTIVE_FRAME_HEMISPHERE;
  throw new RangeError("Не задано полушарие UTM (hemisphere): укажите N или S, широту, широтную зону MGRS или задайте сетку района боя");
}

function contextHemisphere(c, depth = 0) {
  if (c === null || c === undefined || depth > 3) return null;
  if (typeof c === "string") {
    if (c === "N" || c === "S") return c;
    const mm = c.replace(/\s+/g, "").toUpperCase().match(/^\d{1,2}([C-HJ-NP-X])[A-Z0-9]*$/);
    if (mm) return mm[1] >= "N" ? "N" : "S";
    return null;
  }
  if (typeof c === "function") {
    const f = c._evalENHemisphere;
    return f === "N" || f === "S" ? f : null;
  }
  if (typeof c !== "object" || Array.isArray(c)) return null;
  const h = inferredHemisphere(c);
  if (h !== null) return h;
  if (c.utm && typeof c.utm === "object") return contextHemisphere(c.utm, depth + 1);
  if (c.pose && typeof c.pose === "object") return contextHemisphere(c.pose, depth + 1);
  if (c.env && typeof c.env === "object") return contextHemisphere(c.env, depth + 1);
  return null;
}

/** UTM-позиция без полушария дополняется полушарием из переданного контекста или активной сетки боя. */
export function withHemisphere(pos, c1 = null, c2 = null) {
  if (pos === null || typeof pos !== "object") return pos;
  if (pos.hemisphere === "N" || pos.hemisphere === "S") return pos;
  if (pos.utm && typeof pos.utm === "object") {
    const inner = pos.utm;
    if (inner.hemisphere === "N" || inner.hemisphere === "S") return pos;
    if (typeof inner.lat !== "number" && typeof pos.lat === "number" && Number.isFinite(pos.lat)) return pos;
    const u = withHemisphere(inner, c1, c2);
    return u === inner ? pos : { ...pos, utm: u };
  }
  if (pos.pose && typeof pos.pose === "object") {
    const u = withHemisphere(pos.pose, c1, c2);
    return u === pos.pose ? pos : { ...pos, pose: u };
  }
  const isUtm = pos.zone !== undefined && (
    (typeof pos.eastingM === "number" && typeof pos.northingM === "number") ||
    (typeof pos.easting === "number" && typeof pos.northing === "number"));
  if (!isUtm) return pos;
  if (typeof pos.lat === "number" && Number.isFinite(pos.lat)) return pos;
  let h = inferredHemisphere(pos);
  if (h === null && c1 !== null && c1 !== undefined) h = contextHemisphere(c1);
  if (h === null && c2 !== null && c2 !== undefined) h = contextHemisphere(c2);
  if (h === null) h = ACTIVE_FRAME_HEMISPHERE;
  return h === null ? pos : { ...pos, hemisphere: h };
}

/** Приводит позицию (строка MGRS, {lat, lon}, UTM или physics.pose) к UTM. */
export function toUtm(pos) {
  if (typeof pos === "string") return mgrsToUtm(pos);
  if (!pos || typeof pos !== "object") throw new TypeError("Position required");
  const u = pos.utm;
  if (u && typeof u === "object") {
    if (!u.utm && !u.pose && typeof u.eastingM === "number" && typeof u.northingM === "number" && u.zone !== undefined) {
      return { zone: u.zone, hemisphere: hemisphereOf(u.hemisphere, typeof u.lat === "number" ? u : pos), eastingM: u.eastingM, northingM: u.northingM };
    }
    return toUtm(u);
  }
  if (pos.pose && typeof pos.pose === "object") return toUtm(pos.pose);
  if (typeof pos.eastingM === "number" && typeof pos.northingM === "number" && pos.zone !== undefined) {
    return {
      zone: pos.zone,
      hemisphere: hemisphereOf(pos.hemisphere, pos),
      eastingM: pos.eastingM,
      northingM: pos.northingM,
    };
  }
  if (typeof pos.lat === "number" && typeof pos.lon === "number") return latLonToUtm(pos.lat, pos.lon);
  if (typeof pos.mgrs === "string") return mgrsToUtm(pos.mgrs);
  throw new TypeError("Unrecognized position format");
}

/** Полное описание позиции: UTM + MGRS 1 м + lat/lon. */
export function describePosition(pos, elevationM = 0) {
  const u = toUtm(pos);
  const ll = utmToLatLon(u.zone, u.hemisphere, u.eastingM, u.northingM);
  const band = latitudeBand(ll.lat);
  const utm = { zone: u.zone, hemisphere: u.hemisphere, eastingM: u.eastingM, northingM: u.northingM };
  return {
    utm,
    band,
    elevationM,
    mgrs: utmToMgrs({ ...utm, band }, 1),
    lat: ll.lat,
    lon: ll.lon,
  };
}

function sameGridDelta(a, b) {
  const A_ = toUtm(a);
  let B_ = toUtm(b);
  if (B_.zone !== A_.zone || B_.hemisphere !== A_.hemisphere) {
    // пересчёт второй точки в сетку первой зоны
    const ll = utmToLatLon(B_.zone, B_.hemisphere, B_.eastingM, B_.northingM);
    const re = latLonToUtm(ll.lat, ll.lon, { zone: A_.zone });
    B_ = { ...re, hemisphere: A_.hemisphere };
    if (A_.hemisphere === "S" && re.hemisphere === "N") B_.northingM = re.northingM + FALSE_NORTHING_SOUTH;
    if (A_.hemisphere === "N" && re.hemisphere === "S") B_.northingM = re.northingM - FALSE_NORTHING_SOUTH;
  }
  return { dE: B_.eastingM - A_.eastingM, dN: B_.northingM - A_.northingM };
}

/** Расстояние по сетке UTM в метрах (для дистанций в пределах района операции отличие от геодезического < 0,1 %). */
export function distanceMeters(posA, posB) {
  const { dE, dN } = sameGridDelta(posA, posB);
  return Math.hypot(dE, dN);
}

/** Дирекционный угол (по сетке) от A к B в градусах [0, 360). */
export function azimuthDeg(posA, posB) {
  const { dE, dN } = sameGridDelta(posA, posB);
  if (dE === 0 && dN === 0) return 0;
  let deg = Math.atan2(dE, dN) / DEG;
  if (deg < 0) deg += 360;
  return deg % 360;
}

/** Дирекционный угол в тысячных НАТО (6400 в окружности). */
export function azimuthMils(posA, posB) {
  return (azimuthDeg(posA, posB) * NATO_MILS_PER_CIRCLE) / 360;
}

/** Смещение позиции на dxEastM (восток) и dyNorthM (север). */
export function offsetMeters(pos, dxEastM, dyNorthM) {
  assertFinite(dxEastM, "dxEastM");
  assertFinite(dyNorthM, "dyNorthM");
  const u = toUtm(pos);
  const elevationM = (pos && typeof pos === "object" && typeof pos.elevationM === "number") ? pos.elevationM : 0;
  return describePosition({
    zone: u.zone,
    hemisphere: u.hemisphere,
    eastingM: u.eastingM + dxEastM,
    northingM: u.northingM + dyNorthM,
  }, elevationM);
}

// ---------- Мост к устаревшей сеточной карте (квадраты 100 м или гексы) ----------
// Устаревшая карта локального набора: северо-западный угол bounds = legacyGridAnchor (из файла данных),
// локальные метры [mx восток, my юг]; квадратная клетка (sx, sy) имеет центр ((sx+0.5)*100, (sy+0.5)*100).
// Гексы flat-top odd-q: центр col -> mx = HEX_S + col*1.5*HEX_S; row -> my = 50 + row*100 + (col нечёт ? 50 : 0).

export const LOCAL_DATASET_LEGACY_ANCHOR = Object.freeze({ lat: LEGACY_LOCAL_DATASET.legacyGridAnchor.lat, lon: LEGACY_LOCAL_DATASET.legacyGridAnchor.lon });
const HEX_D = 100;
const HEX_S = HEX_D / Math.sqrt(3);

// Якорь активной сетки AO (центр района боя). Регистрируется terrain_dem при загрузке и при смене
// активной сетки; mgrs.js не импортирует terrain_dem (обратная зависимость), поэтому регистрация.
let ACTIVE_GRID_ANCHOR = null;

/**
 * Регистрирует якорь активной сетки AO: {lat, lon} центра района боя или null (сброс).
 * Используется мостом устаревшей сетки, если opts.anchor не задан.
 */
export function setActiveGridAnchor(anchor) {
  if (anchor === null || anchor === undefined) { ACTIVE_GRID_ANCHOR = null; return null; }
  if (typeof anchor.lat !== "number" || typeof anchor.lon !== "number" || !Number.isFinite(anchor.lat) || !Number.isFinite(anchor.lon)) {
    throw new TypeError("setActiveGridAnchor: нужен {lat, lon} центра активной сетки AO");
  }
  ACTIVE_GRID_ANCHOR = Object.freeze({ lat: anchor.lat, lon: anchor.lon });
  return ACTIVE_GRID_ANCHOR;
}

export function getActiveGridAnchor() {
  return ACTIVE_GRID_ANCHOR;
}

function anchorUtm(anchor, zone) {
  // Якорь по умолчанию не привязан к месту: без opts.anchor берётся центр активной сетки AO.
  const a = anchor ?? ACTIVE_GRID_ANCHOR;
  if (!a) {
    throw new Error("Якорь сетки не задан: передайте opts.anchor или задайте активную сетку AO (setActiveAoGridFrame)");
  }
  if (typeof a === "string") return mgrsToUtm(a, { anchor: "sw" });
  if (a.mgrs && !a.lat) return mgrsToUtm(a.mgrs, { anchor: "sw" });
  if (typeof a.lat === "number") return latLonToUtm(a.lat, a.lon, zone ? { zone } : {});
  return toUtm(a);
}

function localToPosition(anchor, mx, my) {
  return describePosition({
    zone: anchor.zone,
    hemisphere: anchor.hemisphere,
    eastingM: anchor.eastingM + mx,
    northingM: anchor.northingM - my,
  });
}

function positionToLocal(anchor, pos) {
  const u = toUtm(pos);
  let e = u.eastingM;
  let n = u.northingM;
  if (u.zone !== anchor.zone) {
    const ll = utmToLatLon(u.zone, u.hemisphere, e, n);
    const re = latLonToUtm(ll.lat, ll.lon, { zone: anchor.zone });
    e = re.eastingM;
    n = re.northingM;
  }
  return { mx: e - anchor.eastingM, my: anchor.northingM - n };
}

/**
 * Клетка устаревшей сетки -> позиция (центр клетки) в UTM/MGRS/lat/lon.
 * opts: { anchor, cellSizeM = 100, grid = "square" | "hex" }.
 * Без opts.anchor — центр активной сетки AO; если он не задан, ошибка.
 */
export function gridCellToMgrs(col, row, opts = {}) {
  const cell = opts.cellSizeM ?? 100;
  const anchor = anchorUtm(opts.anchor);
  let mx;
  let my;
  if (opts.grid === "hex") {
    const s = cell / Math.sqrt(3);
    mx = s + col * 1.5 * s;
    my = cell / 2 + row * cell + ((col & 1) ? cell / 2 : 0);
  } else {
    mx = (col + 0.5) * cell;
    my = (row + 0.5) * cell;
  }
  const p = localToPosition(anchor, mx, my);
  return { col, row, grid: opts.grid === "hex" ? "hex" : "square", cellSizeM: cell, ...p };
}

/** Позиция (MGRS/UTM/latLon) -> клетка устаревшей сетки. */
export function mgrsToGridCell(pos, opts = {}) {
  const cell = opts.cellSizeM ?? 100;
  const anchor = anchorUtm(opts.anchor);
  const { mx, my } = positionToLocal(anchor, pos);
  if (opts.grid === "hex") {
    const s = cell / Math.sqrt(3);
    const px = mx - s;
    const py = my - cell / 2;
    const q = ((2 / 3) * px) / s;
    const r = ((-1 / 3) * px + (Math.sqrt(3) / 3) * py) / s;
    const [rq, rr] = cubeRound(q, r);
    const col = rq;
    const row = rr + ((rq - (rq & 1)) / 2);
    return { col, row, grid: "hex", cellSizeM: cell };
  }
  return { col: Math.floor(mx / cell), row: Math.floor(my / cell), grid: "square", cellSizeM: cell };
}

function cubeRound(qf, rf) {
  const x = qf;
  const z = rf;
  const y = -x - z;
  let rx = Math.round(x);
  let ry = Math.round(y);
  let rz = Math.round(z);
  const dx = Math.abs(rx - x);
  const dy = Math.abs(ry - y);
  const dz = Math.abs(rz - z);
  if (dx > dy && dx > dz) rx = -ry - rz;
  else if (dy > dz) ry = -rx - rz;
  else rz = -rx - ry;
  return [rx, rz];
}

export const _internal = { HEX_S, DELTA };

/** @deprecated Устаревшее имя; используйте LOCAL_DATASET_LEGACY_ANCHOR. */
export { LOCAL_DATASET_LEGACY_ANCHOR as HOSTOMEL_LEGACY_ANCHOR };
