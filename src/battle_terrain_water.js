// Водные преграды (реки, ручьи, каналы, озёра), мосты, броды и реестр динамических переправ.
// Чистый ES-модуль без DOM, детерминированный, без Math.random.
// Онлайн-данные не кэшируются и не сохраняются: в сохранениях хранятся только параметры запроса и контрольная сумма.

import WATER_LIMITS_DATA from "../data/water_crossing_limits.json" with { type: "json" };
import { withHemisphere, resolveHemisphere, latLonToUtm, utmToLatLon, toUtm } from "./mgrs.js";
import { clipRingToBbox, simplifyRing } from "./battle_terrain_areas.js";

export const WATER_LIMITS = Object.freeze(
  WATER_LIMITS_DATA,
);

export const WATER_SIMPLIFY_M = 15;
export const WATER_RASTER_CLASSES = Object.freeze([31, 32, 80, 210]);

export function isWaterCoverClass(c) {
  return c === 80 || c === 31 || c === 32 || c === 210;
}

export const WATER_LABELS_RU = Object.freeze({
  loaded: (n) => "Водные преграды: загружено (" + n + ")",
  empty: "Водные преграды: в районе боя не найдено",
  offline: "Водные преграды: офлайн — слой пуст",
  failed: "Водные преграды: не загружено — слой пуст",
  partial: (kept, total) => "Водные преграды: частично (" + kept + " из " + total + " участков)",
});

export const CROSSING_TYPE_LABELS_RU = Object.freeze({
  ...WATER_LIMITS.crossingTypeLabelsRu,
});

const r1 = (v) => Math.round(v * 10) / 10;
const r2 = (v) => Math.round(v * 100) / 100;
const r6 = (v) => Math.round(v * 1e6) / 1e6;
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

function localFrame(bbox) {
  const lat0 = (bbox.latMin + bbox.latMax) * 0.5;
  const lon0 = (bbox.lonMin + bbox.lonMax) * 0.5;
  const mPerLat = 111132;
  const mPerLon = 111320 * Math.cos((lat0 * Math.PI) / 180);
  return {
    toXY: (p) => ({ x: (p.lon - lon0) * mPerLon, y: (p.lat - lat0) * mPerLat }),
    mPerLat,
    mPerLon,
  };
}

function validPt(p) {
  return p && Number.isFinite(p.lat) && Number.isFinite(p.lon);
}

function bboxOfPoints(pts) {
  let latMin = Infinity, latMax = -Infinity, lonMin = Infinity, lonMax = -Infinity;
  for (const p of pts) {
    if (p.lat < latMin) latMin = p.lat;
    if (p.lat > latMax) latMax = p.lat;
    if (p.lon < lonMin) lonMin = p.lon;
    if (p.lon > lonMax) lonMax = p.lon;
  }
  return { latMin: r6(latMin), latMax: r6(latMax), lonMin: r6(lonMin), lonMax: r6(lonMax) };
}

function clipLineSeg(a, b, box) {
  let t0 = 0, t1 = 1;
  const dx = b.lon - a.lon, dy = b.lat - a.lat;
  for (const [p, q] of [
    [-dx, a.lon - box.lonMin], [dx, box.lonMax - a.lon],
    [-dy, a.lat - box.latMin], [dy, box.latMax - a.lat],
  ]) {
    if (p === 0) {
      if (q < 0) return null;
    } else {
      const t = q / p;
      if (p < 0) {
        if (t > t1) return null;
        if (t > t0) t0 = t;
      } else {
        if (t < t0) return null;
        if (t < t1) t1 = t;
      }
    }
  }
  const at = (t) => (t === 0 ? { lat: r6(a.lat), lon: r6(a.lon) }
    : t === 1 ? { lat: r6(b.lat), lon: r6(b.lon) }
    : { lat: r6(a.lat + dy * t), lon: r6(a.lon + dx * t) });
  return [at(t0), at(t1)];
}

function clipPolylineToBbox(geom, box) {
  const parts = [];
  let cur = null;
  const finish = () => {
    if (cur && cur.length >= 2) parts.push(cur);
    cur = null;
  };
  for (let i = 0; i + 1 < geom.length; i++) {
    const a = geom[i], b = geom[i + 1];
    const cl = validPt(a) && validPt(b) ? clipLineSeg(a, b, box) : null;
    if (!cl || (cl[0].lat === cl[1].lat && cl[0].lon === cl[1].lon)) {
      finish();
      continue;
    }
    if (cur && cur[cur.length - 1].lat === cl[0].lat && cur[cur.length - 1].lon === cl[0].lon) {
      cur.push(cl[1]);
    } else {
      finish();
      cur = [cl[0], cl[1]];
    }
  }
  finish();
  return parts;
}

// ------------------------------------------------------------------ Overpass запросы для воды

/**
 * Фрагмент Overpass-запроса для водных преград и бродов (без landuse и relation — безопасно
 * разделяет тайлы дорог и не увеличивает число HTTP-запросов).
 */
export function buildOverpassWaterClause(bbox) {
  const s = bbox.latMin.toFixed(6), w = bbox.lonMin.toFixed(6);
  const n = bbox.latMax.toFixed(6), e = bbox.lonMax.toFixed(6);
  const bb = "(" + s + "," + w + "," + n + "," + e + ")";
  return [
    'way["waterway"~"^(river|stream|canal|riverbank)$"]' + bb + ";",
    'way["natural"="water"]' + bb + ";",
    'way["water"~"^(river|lake|pond|reservoir|canal)$"]' + bb + ";",
    'node["ford"]' + bb + ";",
    'way["ford"]' + bb + ";",
  ].join("");
}

/**
 * Автономный Overpass-запрос водных преград (для отдельного загрузчика или тестов).
 */
export function buildOverpassWaterQuery(request) {
  const b = request.queryBbox || request.bbox;
  const s = b.latMin.toFixed(6), w = b.lonMin.toFixed(6);
  const n = b.latMax.toFixed(6), e = b.lonMax.toFixed(6);
  const bb = "(" + s + "," + w + "," + n + "," + e + ")";
  return "[out:json][timeout:25];("
    + buildOverpassWaterClause(b)
    + 'relation["natural"="water"]' + bb + ";"
    + ");out geom qt;";
}

// ------------------------------------------------------------------ парсинг тегов OSM

export function parseNumericMetres(raw) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase().replace(",", ".");
  const m = /^([0-9]+(?:\.[0-9]+)?)\s*(m|м|km|км|cm|см)?$/.exec(s);
  if (!m) return null;
  let val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = m[2] || "m";
  if (unit === "km" || unit === "км") val *= 1000;
  else if (unit === "cm" || unit === "см") val /= 100;
  return val;
}

export function parseMaxWeightTonnes(tags = {}, highway = null) {
  const raw = tags?.maxweight ?? tags?.["maxweight:signed"] ?? tags?.["maxweight:hgv"] ?? null;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return { capacityT: r1(raw), source: "osm_tag" };
  }
  if (typeof raw === "string") {
    const s = raw.trim().toLowerCase().replace(",", ".");
    const m = /^([0-9]+(?:\.[0-9]+)?)\s*(t|т|tonnes?|tons?|kg|кг)?$/.exec(s);
    if (m) {
      let val = Number(m[1]);
      if (Number.isFinite(val) && val > 0) {
        const unit = m[2] || "t";
        if (unit === "kg" || unit === "кг") val /= 1000;
        return { capacityT: r1(val), source: "osm_tag" };
      }
    }
  }
  const defs = WATER_LIMITS.bridgeDefaultCapacityT || {};
  const fallback = (highway && typeof defs[highway] === "number") ? defs[highway] : (defs.default ?? 30);
  return { capacityT: fallback, source: "допущение" };
}

function classifyWaterKind(tags = {}) {
  const ww = typeof tags.waterway === "string" ? tags.waterway.trim().toLowerCase() : "";
  const nat = typeof tags.natural === "string" ? tags.natural.trim().toLowerCase() : "";
  const wat = typeof tags.water === "string" ? tags.water.trim().toLowerCase() : "";
  const lu = typeof tags.landuse === "string" ? tags.landuse.trim().toLowerCase() : "";

  if (ww === "river" || ww === "stream" || ww === "canal") return { kind: ww, geometryType: "line" };
  if (ww === "riverbank") return { kind: "riverbank", geometryType: "polygon" };
  if (nat === "water" || lu === "reservoir" || wat) {
    if (wat === "river") return { kind: "riverbank", geometryType: "polygon" };
    if (wat === "lake" || wat === "pond" || wat === "reservoir" || wat === "canal") {
      return { kind: wat, geometryType: "polygon" };
    }
    if (lu === "reservoir") return { kind: "reservoir", geometryType: "polygon" };
    return { kind: "water", geometryType: "polygon" };
  }
  return null;
}

function depthClassFromMetres(depthM) {
  if (depthM <= 0.9) return "shallow";
  if (depthM <= 1.8) return "medium";
  return "deep";
}

function normalizeBottomTag(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const s = raw.trim().toLowerCase();
  if (/rock|stone|cobble|bedrock/.test(s)) return "rock";
  if (/gravel|pebble/.test(s)) return "gravel";
  if (/sand/.test(s)) return "sand";
  if (/peat|bog|marsh/.test(s)) return "peat";
  if (/silt|mud|ooze/.test(s)) return "silt";
  if (/clay/.test(s)) return "clay";
  if (/loam|earth|dirt/.test(s)) return "loam";
  return s;
}

function sampleElevationSafe(elevationAt, lat, lon) {
  if (typeof elevationAt !== "function") return null;
  try {
    const v = elevationAt({ lat, lon });
    if (Number.isFinite(v)) return v;
  } catch {
    // try 2-arg form
  }
  try {
    const v2 = elevationAt(lat, lon);
    if (Number.isFinite(v2)) return v2;
  } catch {
    // ignore
  }
  return null;
}

function sampleSoilClassSafe(soilAt, lat, lon) {
  if (typeof soilAt !== "function") return null;
  try {
    const r = soilAt(lat, lon);
    if (typeof r === "string" && r) return r;
    if (r && typeof r === "object") {
      if (typeof r.soilClass === "string" && r.soilClass) return r.soilClass;
      if (typeof r.soil === "string" && r.soil) return r.soil;
    }
  } catch {
    // ignore
  }
  return null;
}

function estimateBankSlopeDeg(points, geometryType, frame, elevationAt, defaultDeg) {
  if (typeof elevationAt !== "function" || !points || points.length < 2) {
    return { bankSlopeDeg: defaultDeg, source: "допущение" };
  }
  const midIdx = Math.floor(points.length / 2);
  const a = points[Math.max(0, midIdx - 1)];
  const b = points[Math.min(points.length - 1, midIdx)];
  const midLat = (a.lat + b.lat) * 0.5;
  const midLon = (a.lon + b.lon) * 0.5;
  const dLatM = (b.lat - a.lat) * frame.mPerLat;
  const dLonM = (b.lon - a.lon) * frame.mPerLon;
  const segLen = Math.hypot(dLatM, dLonM);
  const nx = segLen > 1e-3 ? -dLatM / segLen : 1;
  const ny = segLen > 1e-3 ? dLonM / segLen : 0;
  const probeM = 30;
  const eCenter = sampleElevationSafe(elevationAt, midLat, midLon);
  const eLeft = sampleElevationSafe(elevationAt, midLat + (ny * probeM) / frame.mPerLat, midLon + (nx * probeM) / frame.mPerLon);
  const eRight = sampleElevationSafe(elevationAt, midLat - (ny * probeM) / frame.mPerLat, midLon - (nx * probeM) / frame.mPerLon);
  if (eCenter === null || (eLeft === null && eRight === null)) {
    return { bankSlopeDeg: defaultDeg, source: "допущение" };
  }
  const dhLeft = eLeft !== null ? Math.abs(eLeft - eCenter) : 0;
  const dhRight = eRight !== null ? Math.abs(eRight - eCenter) : 0;
  const dh = Math.max(dhLeft, dhRight);
  const deg = (Math.atan2(dh, probeM) * 180) / Math.PI;
  void geometryType;
  return { bankSlopeDeg: r1(clamp(deg, 0, 60)), source: "dem_slope" };
}

function estimateCurrentMps(points, kind, frame, elevationAt, defaultCurrent) {
  const standing = kind === "lake" || kind === "pond" || kind === "reservoir" || kind === "water";
  if (standing) return { currentMps: 0, source: "допущение" };
  if (typeof elevationAt !== "function" || !points || points.length < 2) {
    return { currentMps: r2(defaultCurrent), source: "допущение" };
  }
  const first = points[0];
  const last = points[points.length - 1];
  let lenM = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    const dx = (points[i + 1].lon - points[i].lon) * frame.mPerLon;
    const dy = (points[i + 1].lat - points[i].lat) * frame.mPerLat;
    lenM += Math.hypot(dx, dy);
  }
  const e0 = sampleElevationSafe(elevationAt, first.lat, first.lon);
  const e1 = sampleElevationSafe(elevationAt, last.lat, last.lon);
  if (e0 === null || e1 === null || lenM < 10) {
    return { currentMps: r2(defaultCurrent), source: "допущение" };
  }
  const grad = Math.abs(e1 - e0) / lenM;
  const v = clamp(defaultCurrent + Math.sqrt(grad) * 3.0, 0.1, 3.0);
  return { currentMps: r2(v), source: "dem_gradient_допущение" };
}

function polygonMinorWidthM(ring, frame) {
  if (!ring || ring.length < 3) return null;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  let area2 = 0;
  let perim = 0;
  const xy = ring.map((p) => frame.toXY(p));
  for (let i = 0; i < xy.length; i++) {
    const a = xy[i], b = xy[(i + 1) % xy.length];
    if (a.x < minX) minX = a.x;
    if (a.x > maxX) maxX = a.x;
    if (a.y < minY) minY = a.y;
    if (a.y > maxY) maxY = a.y;
    area2 += a.x * b.y - b.x * a.y;
    perim += Math.hypot(b.x - a.x, b.y - a.y);
  }
  const area = Math.abs(area2) * 0.5;
  const bboxShort = Math.min(maxX - minX, maxY - minY);
  if (perim > 1 && area > 1) {
    const hydraulicW = (2 * area) / (perim * 0.5);
    return r1(Math.max(2, Math.min(bboxShort, hydraulicW)));
  }
  return bboxShort > 1 ? r1(bboxShort) : null;
}

// ------------------------------------------------------------------ пределы брода по классу / профилю

export function getWaterCrossingLimits(moverOrProfileId) {
  const id = typeof moverOrProfileId === "string"
    ? moverOrProfileId
    : (moverOrProfileId?.id ?? moverOrProfileId?.profileId ?? null);
  const mc = typeof moverOrProfileId === "object" && moverOrProfileId?.moverClass
    ? moverOrProfileId.moverClass
    : (WATER_LIMITS.profiles?.[id]?.moverClass ?? (id === "soldier" ? "foot" : "wheeled"));
  const clsRec = WATER_LIMITS.moverClasses?.[mc] ?? WATER_LIMITS.moverClasses.wheeled;
  const profRec = id ? WATER_LIMITS.profiles?.[id] : null;
  return {
    profileId: id,
    moverClass: mc,
    maxDepthM: profRec?.maxDepthM ?? clsRec.maxDepthM,
    maxBankSlopeDeg: profRec?.maxBankSlopeDeg ?? clsRec.maxBankSlopeDeg,
    maxCurrentMps: profRec?.maxCurrentMps ?? clsRec.maxCurrentMps,
    massT: profRec?.massT ?? clsRec.defaultMassT,
  };
}

export function isWaterFordableForMover(waterSeg, moverOrProfileId) {
  if (!waterSeg) return false;
  const est = WATER_LIMITS.estimatedFord || {};
  const maxW = est.maxWidthM ?? 15;
  if (!(waterSeg.widthM <= maxW)) return false;
  const lim = getWaterCrossingLimits(moverOrProfileId);
  const softSet = est.softBottomClasses || ["peat", "silt", "marsh", "mud"];
  const softPenalty = softSet.includes(waterSeg.bottom) ? (est.softBottomDepthPenaltyM ?? 0.25) : 0;
  const effMaxDepth = Math.max(0.1, lim.maxDepthM - softPenalty);
  const depthM = Number.isFinite(waterSeg.depthM)
    ? waterSeg.depthM
    : (WATER_LIMITS.depthClassM?.[waterSeg.depthClass] ?? 2.5);
  if (depthM > effMaxDepth + 1e-6) return false;
  if (Number.isFinite(waterSeg.bankSlopeDeg) && waterSeg.bankSlopeDeg > lim.maxBankSlopeDeg + 1e-6) return false;
  if (Number.isFinite(waterSeg.currentMps) && waterSeg.currentMps > lim.maxCurrentMps + 1e-6) return false;
  return true;
}

/**
 * Параметры плавания профиля. amphibious=false, если профиль не плавающий или неизвестен.
 */
export function getAmphibiousProfile(profileId) {
  const id = typeof profileId === "string" ? profileId : (profileId?.id ?? profileId?.profileId ?? null);
  const rec = id ? WATER_LIMITS.amphibious?.profiles?.[id] : null;
  if (!rec || rec.amphibious !== true) {
    return { profileId: id, amphibious: false };
  }
  const speedKmh = Number(rec.waterSpeedKmh) > 0 ? Number(rec.waterSpeedKmh) : 5;
  return {
    profileId: id,
    amphibious: true,
    maxCurrentMps: Number.isFinite(rec.maxCurrentMps) ? rec.maxCurrentMps : 1.0,
    maxEntryBankSlopeDeg: Number.isFinite(rec.maxEntryBankSlopeDeg) ? rec.maxEntryBankSlopeDeg : 20,
    maxExitBankSlopeDeg: Number.isFinite(rec.maxExitBankSlopeDeg) ? rec.maxExitBankSlopeDeg : 15,
    waterSpeedKmh: speedKmh,
    waterSpeedMps: speedKmh / 3.6,
    entryTimeS: Number.isFinite(rec.entryTimeS) ? rec.entryTimeS : 30,
    exitTimeS: Number.isFinite(rec.exitTimeS) ? rec.exitTimeS : 30,
    preparationTimeS: Number.isFinite(rec.preparationTimeS) ? rec.preparationTimeS : 120,
  };
}

/**
 * Можно ли преодолеть водный участок вплавь: плавающий профиль, течение и крутизна берега в пределах.
 * Глубина не ограничивается.
 */
export function isWaterSwimmableForProfile(waterSeg, profileId) {
  const a = getAmphibiousProfile(profileId);
  if (!a.amphibious || !waterSeg) return false;
  if (Number.isFinite(waterSeg.currentMps) && waterSeg.currentMps > a.maxCurrentMps + 1e-6) return false;
  if (Number.isFinite(waterSeg.bankSlopeDeg)) {
    if (waterSeg.bankSlopeDeg > a.maxEntryBankSlopeDeg + 1e-6) return false;
    if (waterSeg.bankSlopeDeg > a.maxExitBankSlopeDeg + 1e-6) return false;
  }
  return true;
}

// Дополняет точку {lat, lon} координатами UTM её собственной зоны и полушария.
export function withUtmZone(p) {
  if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) return p;
  const u = latLonToUtm(p.lat, p.lon);
  return {
    ...p,
    eastingM: r2(u.eastingM),
    northingM: r2(u.northingM),
    zone: u.zone,
    hemisphere: ((u.hemisphere === "N" || u.hemisphere === "S") ? u.hemisphere : resolveHemisphere(u.hemisphere ?? null, { lat: p.lat })),
  };
}

function withUtmZoneList(list) {
  return Array.isArray(list) ? list.map((p) => withUtmZone(p)) : list;
}

function buildWaterSegmentRecord({ id, kind, geometryType, points, polygon, tags = {}, frame, elevationAt, soilAt, widthFromRasterM = null }) {
  const defs = WATER_LIMITS.waterwayDefaults?.[kind] ?? WATER_LIMITS.waterwayDefaults.river;
  const geomPts = geometryType === "polygon" ? polygon : points;
  const assumptions = [];
  const sources = {};

  // 1. Ширина
  let widthM = parseNumericMetres(tags.width);
  if (widthM !== null) {
    widthM = r1(widthM);
    sources.widthM = "osm_tag";
  } else if (widthFromRasterM !== null && widthFromRasterM > 0) {
    widthM = r1(widthFromRasterM);
    sources.widthM = "raster";
  } else if (geometryType === "polygon") {
    const pw = polygonMinorWidthM(polygon, frame);
    if (pw !== null) {
      widthM = pw;
      sources.widthM = "geometry";
    } else {
      widthM = defs.widthM;
      sources.widthM = "допущение";
      assumptions.push("widthM");
    }
  } else {
    widthM = defs.widthM;
    sources.widthM = "допущение";
    assumptions.push("widthM");
  }

  // 2. Глубина и класс глубины
  let depthM = parseNumericMetres(tags.depth);
  let depthClass;
  if (depthM !== null) {
    depthM = r2(depthM);
    depthClass = depthClassFromMetres(depthM);
    sources.depthM = "osm_tag";
    sources.depthClass = "osm_tag";
  } else {
    if (kind === "stream" || (geometryType === "line" && widthM <= 6)) {
      depthClass = "shallow";
      depthM = defs.depthClass === "shallow" ? defs.depthM : 0.6;
    } else if (kind === "canal" || kind === "pond" || (geometryType === "line" && widthM <= 15)) {
      depthClass = "medium";
      depthM = defs.depthClass === "medium" ? defs.depthM : 1.5;
    } else {
      depthClass = defs.depthClass || "deep";
      depthM = defs.depthM || 2.5;
    }
    sources.depthM = "допущение";
    sources.depthClass = "допущение";
    assumptions.push("depthClass", "depthM");
  }

  // 3. Крутизна берега из DEM
  const bank = estimateBankSlopeDeg(geomPts, geometryType, frame, elevationAt, defs.defaultBankSlopeDeg ?? 12);
  sources.bankSlopeDeg = bank.source;
  if (bank.source.includes("допущение")) assumptions.push("bankSlopeDeg");

  // 4. Дно / грунт
  const midPt = geomPts[Math.floor(geomPts.length / 2)];
  const osmBottom = normalizeBottomTag(tags.bottom ?? tags.surface ?? tags["waterway:bottom"]);
  let bottom;
  if (osmBottom) {
    bottom = osmBottom;
    sources.bottom = "osm_tag";
  } else {
    const soilCls = sampleSoilClassSafe(soilAt, midPt.lat, midPt.lon);
    if (soilCls) {
      bottom = soilCls;
      sources.bottom = "soil_layer";
    } else {
      bottom = "loam";
      sources.bottom = "допущение";
      assumptions.push("bottom");
    }
  }

  // 5. Течение
  const cur = estimateCurrentMps(geomPts, kind, frame, elevationAt, defs.currentMps ?? 0.5);
  sources.currentMps = cur.source;
  if (cur.source.includes("допущение")) assumptions.push("currentMps");

  const rec = {
    id,
    kind,
    geometryType,
    ...(geometryType === "polygon" ? { polygon: withUtmZoneList(polygon) } : { points: withUtmZoneList(points) }),
    bbox: bboxOfPoints(geomPts),
    widthM,
    depthClass,
    depthM,
    bankSlopeDeg: bank.bankSlopeDeg,
    bottom,
    currentMps: cur.currentMps,
    sources,
    assumptions,
  };
  rec.fordableBy = {
    foot: isWaterFordableForMover(rec, { moverClass: "foot" }),
    wheeled: isWaterFordableForMover(rec, { moverClass: "wheeled" }),
    tracked: isWaterFordableForMover(rec, { moverClass: "tracked" }),
  };
  return rec;
}

// ------------------------------------------------------------------ разбор OSM-воды, мостов и бродов

function stitchOuterRings(members = []) {
  const segs = [];
  for (const m of members) {
    if ((m.role && m.role !== "outer") || !Array.isArray(m.geometry) || m.geometry.length < 2) continue;
    segs.push(m.geometry.filter(validPt).map((p) => ({ lat: r6(p.lat), lon: r6(p.lon) })));
  }
  const rings = [];
  const used = new Uint8Array(segs.length);
  const same = (a, b) => Math.abs(a.lat - b.lat) < 1e-6 && Math.abs(a.lon - b.lon) < 1e-6;
  for (let i = 0; i < segs.length; i++) {
    if (used[i] || segs[i].length < 2) continue;
    used[i] = 1;
    const chain = [...segs[i]];
    let progressed = true;
    while (progressed && !same(chain[0], chain[chain.length - 1])) {
      progressed = false;
      for (let j = 0; j < segs.length; j++) {
        if (used[j] || segs[j].length < 2) continue;
        const s = segs[j];
        if (same(chain[chain.length - 1], s[0])) {
          chain.push(...s.slice(1)); used[j] = 1; progressed = true; break;
        }
        if (same(chain[chain.length - 1], s[s.length - 1])) {
          chain.push(...s.slice(0, -1).reverse()); used[j] = 1; progressed = true; break;
        }
      }
    }
    if (chain.length >= 3) rings.push(chain);
  }
  return rings;
}

/**
 * Разбирает элементы OSM в массив водных преград и список OSM-бродов (ford=yes).
 */
export function parseOsmWaterFeatures(payload, request, opts = {}) {
  const bbox = request?.bbox;
  if (!bbox) return { segments: [], fords: [] };
  const elements = Array.isArray(payload) ? payload : Array.isArray(payload?.elements) ? payload.elements : [];
  const frame = localFrame(bbox);
  const simplifyM = opts.simplifyM ?? WATER_SIMPLIFY_M;
  const elevationAt = opts.elevationAt ?? null;
  const soilAt = opts.soilAt ?? null;

  const segments = [];
  const fords = [];
  const seen = new Set();

  for (const el of elements) {
    if (!el || typeof el !== "object") continue;
    const key = (el.type || "el") + ":" + String(el.id ?? segments.length + fords.length);
    if (el.id !== undefined && el.id !== null) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    const tags = el.tags || {};

    // OSM-брод на узле или пути (ford=yes / stepping_stones / ...)
    const fordTag = typeof tags.ford === "string" ? tags.ford.trim().toLowerCase() : "";
    if (fordTag && fordTag !== "no") {
      const depthM = parseNumericMetres(tags.depth) ?? 0.6;
      const depthSource = parseNumericMetres(tags.depth) !== null ? "osm_tag" : "допущение";
      const widthM = parseNumericMetres(tags.width) ?? 8;
      if (el.type === "node" && Number.isFinite(el.lat) && Number.isFinite(el.lon)) {
        if (el.lat >= bbox.latMin && el.lat <= bbox.latMax && el.lon >= bbox.lonMin && el.lon <= bbox.lonMax) {
          fords.push({
            id: "osm_ford_node_" + String(el.id ?? fords.length),
            type: "ford",
            position: withUtmZone({ lat: r6(el.lat), lon: r6(el.lon) }),
            widthM: r1(widthM),
            depthM: r2(depthM),
            depthSource,
            allowedClasses: ["foot", "wheeled", "tracked"],
            throughput: null,
            capacityT: null,
            labelRu: CROSSING_TYPE_LABELS_RU.ford,
            source: "osm_ford",
          });
        }
      } else if (Array.isArray(el.geometry) && el.geometry.length >= 2) {
        const clipped = clipPolylineToBbox(el.geometry, bbox);
        for (let pi = 0; pi < clipped.length; pi++) {
          fords.push({
            id: "osm_ford_way_" + String(el.id ?? fords.length) + (clipped.length > 1 ? "_" + pi : ""),
            type: "ford",
            polyline: withUtmZoneList(clipped[pi]),
            widthM: r1(widthM),
            depthM: r2(depthM),
            depthSource,
            allowedClasses: ["foot", "wheeled", "tracked"],
            throughput: null,
            capacityT: null,
            labelRu: CROSSING_TYPE_LABELS_RU.ford,
            source: "osm_ford",
          });
        }
      }
    }

    // Водные линии и полигоны
    const cls = classifyWaterKind(tags);
    if (!cls) continue;

    if (cls.geometryType === "line" && Array.isArray(el.geometry) && el.geometry.length >= 2) {
      const parts = clipPolylineToBbox(el.geometry, bbox);
      for (let pi = 0; pi < parts.length; pi++) {
        const id = "water_" + cls.kind + "_" + String(el.id ?? segments.length) + (parts.length > 1 ? "_" + pi : "");
        segments.push(buildWaterSegmentRecord({
          id,
          kind: cls.kind,
          geometryType: "line",
          points: parts[pi],
          tags,
          frame,
          elevationAt,
          soilAt,
        }));
      }
    } else if (cls.geometryType === "polygon") {
      const rawRings = [];
      if (el.type === "relation" && Array.isArray(el.members)) {
        rawRings.push(...stitchOuterRings(el.members));
      } else if (Array.isArray(el.geometry) && el.geometry.length >= 3) {
        rawRings.push(el.geometry.filter(validPt).map((p) => ({ lat: r6(p.lat), lon: r6(p.lon) })));
      }
      for (let ri = 0; ri < rawRings.length; ri++) {
        const clipped = clipRingToBbox(rawRings[ri], bbox);
        if (!clipped || clipped.length < 3) continue;
        const simplified = simplifyM > 0 ? simplifyRing(clipped, simplifyM, frame) : clipped;
        if (!simplified || simplified.length < 3) continue;
        const poly = simplified.map((p) => ({ lat: r6(p.lat), lon: r6(p.lon) }));
        const id = "water_" + cls.kind + "_" + String(el.id ?? segments.length) + (rawRings.length > 1 ? "_" + ri : "");
        segments.push(buildWaterSegmentRecord({
          id,
          kind: cls.kind,
          geometryType: "polygon",
          polygon: poly,
          tags,
          frame,
          elevationAt,
          soilAt,
        }));
      }
    }
  }

  return { segments, fords };
}

/**
 * Обогащает roadSegments сведениями о грузоподъёмности мостов (maxweight) и бродах на дорогах (ford=yes),
 * и формирует статические переправы-мосты для планировщика.
 */
export function extractRoadBridgeCrossings(payload, roadSegments) {
  const elements = Array.isArray(payload) ? payload : Array.isArray(payload?.elements) ? payload.elements : [];
  const tagByKey = new Map();
  const ptKey = (p) => Math.round(p.lat * 1e5) + "," + Math.round(p.lon * 1e5);

  for (const el of elements) {
    if (!el || (el.type !== undefined && el.type !== "way" && el.type !== "road")) continue;
    const tags = el.tags || el;
    if (!tags.highway || !Array.isArray(el.geometry) || el.geometry.length < 2) continue;
    const isBridge = typeof tags.bridge === "string" && tags.bridge !== "" && tags.bridge !== "no";
    const isFord = typeof tags.ford === "string" && tags.ford !== "" && tags.ford !== "no";
    if (!isBridge && !isFord) continue;
    const info = {
      id: el.id ?? null,
      highway: tags.highway,
      bridge: isBridge,
      bridgeClass: typeof tags.bridge === "string" ? tags.bridge : null,
      ford: isFord,
      maxweight: parseMaxWeightTonnes(tags, tags.highway),
      depthM: isFord ? (parseNumericMetres(tags.depth) ?? 0.6) : null,
    };
    for (let i = 0; i + 1 < el.geometry.length; i++) {
      const a = el.geometry[i], b = el.geometry[i + 1];
      if (!validPt(a) || !validPt(b)) continue;
      tagByKey.set(ptKey(a) + "|" + ptKey(b), info);
      tagByKey.set(ptKey(b) + "|" + ptKey(a), info);
    }
  }

  const crossings = [];
  for (let si = 0; si < (roadSegments || []).length; si++) {
    const seg = roadSegments[si];
    const pts = seg?.points;
    if (!Array.isArray(pts) || pts.length < 2) continue;
    let info = null;
    for (let i = 0; i + 1 < pts.length; i++) {
      info = tagByKey.get(ptKey(pts[i]) + "|" + ptKey(pts[i + 1]));
      if (info) break;
    }
    const isBridge = Boolean(seg.bridge || info?.bridge);
    const isFord = Boolean(seg.ford || info?.ford);
    if (isBridge) {
      const cap = info?.maxweight ?? (Number.isFinite(seg.capacityT)
        ? { capacityT: seg.capacityT, source: seg.capacitySource ?? "osm_tag" }
        : parseMaxWeightTonnes({}, seg.highway));
      seg.bridge = true;
      seg.capacityT = cap.capacityT;
      seg.capacitySource = cap.source;
      if (info?.bridgeClass) seg.bridgeClass = info.bridgeClass;
      crossings.push({
        id: "bridge_" + (info?.id !== null && info?.id !== undefined ? String(info.id) + "_" : "") + si,
        type: "bridge",
        polyline: withUtmZoneList(pts),
        widthM: Number(seg.widthM) > 0 ? Number(seg.widthM) : 7,
        highway: seg.highway ?? null,
        surface: seg.surface ?? "asphalt",
        allowedClasses: ["foot", "wheeled", "tracked"],
        capacityT: cap.capacityT,
        capacitySource: cap.source,
        throughput: null,
        labelRu: CROSSING_TYPE_LABELS_RU.bridge,
        source: "osm_bridge",
      });
    }
    if (isFord) {
      seg.ford = true;
      seg.fordDepthM = info?.depthM ?? seg.fordDepthM ?? 0.6;
      crossings.push({
        id: "road_ford_" + (info?.id !== null && info?.id !== undefined ? String(info.id) + "_" : "") + si,
        type: "ford",
        polyline: withUtmZoneList(pts),
        widthM: Number(seg.widthM) > 0 ? Number(seg.widthM) : 6,
        highway: seg.highway ?? null,
        surface: seg.surface ?? "dirt_road",
        depthM: seg.fordDepthM,
        allowedClasses: ["foot", "wheeled", "tracked"],
        capacityT: null,
        throughput: null,
        labelRu: CROSSING_TYPE_LABELS_RU.ford,
        source: "osm_ford",
      });
    }
  }
  return crossings;
}

/**
 * Преобразует водные ячейки растра земного покрова (классы isWaterCoverClass)
 * в объединённые прямоугольные водные полигоны.
 */
export function waterGridToSegments(values, cols, rows, bbox, opts = {}) {
  if (!values || !cols || !rows || !bbox) return [];
  const dLat = (bbox.latMax - bbox.latMin) / rows;
  const dLon = (bbox.lonMax - bbox.lonMin) / cols;
  const frame = localFrame(bbox);
  const visited = new Uint8Array(cols * rows);
  const segments = [];
  let seq = 0;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      if (visited[idx] || !isWaterCoverClass(values[idx])) continue;
      let cEnd = c;
      while (cEnd + 1 < cols && !visited[r * cols + cEnd + 1] && isWaterCoverClass(values[r * cols + cEnd + 1])) {
        cEnd++;
      }
      let rEnd = r;
      outer: while (rEnd + 1 < rows) {
        for (let cc = c; cc <= cEnd; cc++) {
          const k = (rEnd + 1) * cols + cc;
          if (visited[k] || !isWaterCoverClass(values[k])) break outer;
        }
        rEnd++;
      }
      for (let rr = r; rr <= rEnd; rr++) {
        for (let cc = c; cc <= cEnd; cc++) visited[rr * cols + cc] = 1;
      }
      // Строка 0 — север (latMax), строка rows-1 — юг (latMin)
      const latMax = r6(bbox.latMax - r * dLat);
      const latMin = r6(bbox.latMax - (rEnd + 1) * dLat);
      const lonMin = r6(bbox.lonMin + c * dLon);
      const lonMax = r6(bbox.lonMin + (cEnd + 1) * dLon);
      const polygon = [
        { lat: latMin, lon: lonMin },
        { lat: latMin, lon: lonMax },
        { lat: latMax, lon: lonMax },
        { lat: latMax, lon: lonMin },
      ];
      const wM = Math.min((latMax - latMin) * frame.mPerLat, (lonMax - lonMin) * frame.mPerLon);
      segments.push(buildWaterSegmentRecord({
        id: "water_raster_" + seq++,
        kind: "water",
        geometryType: "polygon",
        polygon,
        tags: {},
        frame,
        elevationAt: opts.elevationAt ?? null,
        soilAt: opts.soilAt ?? null,
        widthFromRasterM: Math.max(2, wM),
      }));
    }
  }
  return segments;
}

// ------------------------------------------------------------------ реестр динамических переправ

const DYNAMIC_CROSSINGS = new WeakMap();

function resolveRegistryKey(envOrState) {
  if (!envOrState || typeof envOrState !== "object") {
    throw new TypeError("registerCrossing/removeCrossing: требуется объект env или state");
  }
  if (envOrState.terrainEnv && typeof envOrState.terrainEnv === "object") return envOrState.terrainEnv;
  if (envOrState.env && typeof envOrState.env === "object") return envOrState.env;
  return envOrState;
}

function getBucket(envOrState, create = false) {
  const key = resolveRegistryKey(envOrState);
  let bucket = DYNAMIC_CROSSINGS.get(key);
  if (!bucket && create) {
    bucket = { map: new Map(), version: 0 };
    DYNAMIC_CROSSINGS.set(key, bucket);
  }
  return bucket || null;
}

export function normalizeCrossingSpec(spec) {
  if (!spec || typeof spec !== "object") throw new TypeError("Переправа должна быть объектом");
  const id = typeof spec.id === "string" && spec.id.trim() ? spec.id.trim() : null;
  if (!id) throw new TypeError("Переправе требуется строковый идентификатор id");
  const type = typeof spec.type === "string" && spec.type.trim() ? spec.type.trim().toLowerCase() : "crossing";
  const hasPos = spec.position != null;
  const hasLine = Array.isArray(spec.polyline) && spec.polyline.length >= 2;
  const hasPoly = Array.isArray(spec.polygon) && spec.polygon.length >= 3;
  if (!hasPos && !hasLine && !hasPoly) {
    throw new TypeError("Переправе '" + id + "' требуется position, polyline или polygon");
  }
  const rawClasses = Array.isArray(spec.allowedClasses) && spec.allowedClasses.length > 0
    ? spec.allowedClasses
    : ["foot", "wheeled", "tracked"];
  const allowedClasses = [...new Set(rawClasses.map((c) => String(c).toLowerCase()))].sort();

  const throughput = Number.isFinite(spec.throughput) && spec.throughput > 0 ? Number(spec.throughput) : null;
  const explicitPenaltyS = Number.isFinite(spec.timePenaltyS) && spec.timePenaltyS >= 0
    ? Number(spec.timePenaltyS)
    : (Number.isFinite(spec.waitTimeS) && spec.waitTimeS >= 0 ? Number(spec.waitTimeS) : null);
  const waitTimeS = explicitPenaltyS !== null ? r1(explicitPenaltyS)
    : (throughput !== null ? r1(3600 / throughput) : 0);

  const capacityT = Number.isFinite(spec.capacityT) && spec.capacityT > 0 ? r1(Number(spec.capacityT)) : null;
  const widthM = Number.isFinite(spec.widthM) && spec.widthM > 0 ? r1(Number(spec.widthM)) : (hasLine ? 8 : 14);
  const depthM = Number.isFinite(spec.depthM) && spec.depthM >= 0 ? r2(Number(spec.depthM)) : null;
  const labelRu = typeof spec.labelRu === "string" && spec.labelRu.trim()
    ? spec.labelRu.trim()
    : (CROSSING_TYPE_LABELS_RU[type] ?? CROSSING_TYPE_LABELS_RU.crossing);

  return Object.freeze({
    id,
    type,
    ...(hasPos ? { position: withUtmZone(spec.position) } : {}),
    ...(hasLine ? { polyline: withUtmZoneList(spec.polyline) } : {}),
    ...(hasPoly ? { polygon: withUtmZoneList(spec.polygon) } : {}),
    allowedClasses: Object.freeze(allowedClasses),
    throughput,
    waitTimeS,
    capacityT,
    widthM,
    ...(depthM !== null ? { depthM } : {}),
    labelRu,
    dynamic: true,
  });
}

/**
 * Регистрирует или обновляет динамическую переправу (понтон, ТММ/AVLB, паром, брод, восстановленный мост).
 * Инвалидирует только кэш водных преград/переправ через счётчик версии, не затрагивая дорожный граф.
 */
export function registerCrossing(envOrState, spec) {
  const norm = normalizeCrossingSpec(spec);
  const bucket = getBucket(envOrState, true);
  bucket.map.set(norm.id, norm);
  bucket.version += 1;
  return norm;
}

/**
 * Удаляет динамическую переправу по id. Возвращает true, если переправа существовала.
 */
export function removeCrossing(envOrState, id) {
  const bucket = getBucket(envOrState, false);
  if (!bucket || typeof id !== "string") return false;
  const existed = bucket.map.delete(id);
  if (existed) bucket.version += 1;
  return existed;
}

/**
 * Возвращает детерминированный (отсортированный по id) список переправ.
 * По умолчанию — динамические; с { includeStatic: true } — статические + динамические.
 */
export function listCrossings(envOrState, opts = {}) {
  const key = resolveRegistryKey(envOrState);
  const bucket = DYNAMIC_CROSSINGS.get(key);
  const dyn = bucket ? [...bucket.map.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) : [];
  if (!opts.includeStatic) return dyn;
  const stat = Array.isArray(key.waterCrossings) ? key.waterCrossings : [];
  const byId = new Map();
  for (const c of stat) if (c && c.id) byId.set(c.id, c);
  for (const c of dyn) byId.set(c.id, c);
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Текущая версия динамических переправ для инвалидации кэша переправ в планировщике.
 */
export function getCrossingsVersion(envOrState) {
  if (!envOrState || typeof envOrState !== "object") return 0;
  const bucket = getBucket(envOrState, false);
  return bucket ? bucket.version : 0;
}

export function pointToUtmSafe(p, zone, hemisphere = null) {
  if (!p) return null;
  if (typeof p.lat === "number" && typeof p.lon === "number") {
    const u = latLonToUtm(p.lat, p.lon, zone);
    return { e: u.eastingM, n: u.northingM };
  }
  const u = toUtm(withHemisphere(p, (hemisphere === "N" || hemisphere === "S") ? hemisphere : null));
  const h = resolveHemisphere(u);
  // Без явного полушария целевая сетка остаётся в полушарии самой точки.
  const targetH = ((hemisphere === "N" || hemisphere === "S") ? hemisphere : resolveHemisphere(hemisphere ?? null, h));
  if (u.zone === zone && h === targetH) {
    return { e: u.eastingM, n: u.northingM };
  }
  const ll = utmToLatLon(u.zone, h, u.eastingM, u.northingM);
  const proj = latLonToUtm(ll.lat, ll.lon, zone);
  return { e: proj.eastingM, n: proj.northingM };
}
