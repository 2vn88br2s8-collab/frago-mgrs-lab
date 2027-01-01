// src/sensor_viz.js — Визуализация зон КБР (контрбатарейная РЛС) и РТР (триангуляция излучателей),
// а также уровней детализации знаков APP-6D по числу подтверждённых источников слияния сенсоров.
// Чистый ES-модуль без DOM: спецификация оверлея, детерминированный SVG и отрисовка на переданном Canvas 2D.
import {
  renderUnitSvg,
  escapeXml,
  normalizeAffiliation,
  UNIT_CLASSES,
  ECHELON_CODES,
} from "./nato_symbol_renderer.js";
import { describePosition, utmToLatLon } from "./mgrs.js";

export const SENSOR_VIZ_CONTRACT_VERSION = "1.0.0";

// ---------- Стили ----------

const PALE_STROKE = "rgba(220, 72, 72, 0.55)";
const PALE_FILL = "rgba(220, 72, 72, 0.12)";
const STRONG_STROKE = "rgba(200, 30, 30, 0.92)";
const STRONG_FILL = "rgba(200, 30, 30, 0.22)";
const CORRIDOR_FILL = "rgba(220, 72, 72, 0.08)";
const CORRIDOR_FILL_STRONG = "rgba(200, 30, 30, 0.14)";
const RAY_STROKE = "rgba(220, 72, 72, 0.32)";
const PRECISE_COLOR = "rgba(190, 20, 20, 0.98)";
const LABEL_COLOR = "rgba(150, 24, 24, 0.95)";

export const SENSOR_ZONE_STYLES = Object.freeze({
  cbrUnconfirmed: Object.freeze({ stroke: PALE_STROKE, fill: PALE_FILL, dash: Object.freeze([8, 6]), strokeWidth: 1.6 }),
  cbrConfirmed: Object.freeze({ stroke: STRONG_STROKE, fill: STRONG_FILL, dash: Object.freeze([8, 4]), strokeWidth: 2.2 }),
  sigint: Object.freeze({ stroke: PALE_STROKE, fill: PALE_FILL, dash: Object.freeze([6, 6]), strokeWidth: 1.6 }),
  bearingRay: Object.freeze({ stroke: RAY_STROKE, fill: "none", dash: Object.freeze([3, 5]), strokeWidth: 1.1 }),
  preciseImpact: Object.freeze({ stroke: PRECISE_COLOR, fill: PRECISE_COLOR, dash: Object.freeze([]), strokeWidth: 2.2 }),
});

/** Коэффициент сужения района вылета после визуального подтверждения прилёта. */
export const CONFIRMED_NARROW_FACTOR = 0.6;

const CBR_TYPES = new Set(["cbr", "kbr", "counter_battery", "counterbattery", "counter-battery", "кбр"]);
const SIGINT_TYPES = new Set(["sigint", "rtr", "triangulation", "df", "ртр", "рэр"]);

// ---------- Утилиты ----------

function fmt(n) {
  const r = Math.round(n * 100) / 100;
  return String(Object.is(r, -0) ? 0 : r);
}

function isNum(v) { return typeof v === "number" && Number.isFinite(v); }

function num(v, fallback) {
  if (isNum(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return fallback;
}

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

function cloneDash(d) { return Array.isArray(d) ? d.slice() : []; }

function deepClone(v) {
  if (Array.isArray(v)) return v.map(deepClone);
  if (v && typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v)) o[k] = deepClone(v[k]);
    return o;
  }
  return v;
}

// ---------- Координаты ----------

/**
 * Приводит точку к метрам плоскости (восток/север) либо к готовым экранным {x, y}.
 * Поддерживаются: {x, y}; {easting|eastingM, northing|northingM}; {lon, lat}; MGRS-строка;
 * { mgrs }, { utm }, { position } / { center } / { point } / { location }.
 */
function readPoint(p, depth = 0) {
  if (p === null || p === undefined || depth > 4) return null;
  if (typeof p === "string") {
    try {
      const d = describePosition(p);
      return { kind: "m", e: d.utm.eastingM, n: d.utm.northingM };
    } catch { return null; }
  }
  if (Array.isArray(p) && p.length >= 2 && isNum(p[0]) && isNum(p[1])) return { kind: "xy", x: p[0], y: p[1] };
  if (typeof p !== "object") return null;
  if (isNum(p.x) && isNum(p.y)) return { kind: "xy", x: p.x, y: p.y };
  const e = num(p.eastingM, num(p.easting, num(p.east, undefined)));
  const n = num(p.northingM, num(p.northing, num(p.north, undefined)));
  if (isNum(e) && isNum(n)) return { kind: "m", e, n };
  if (p.utm && typeof p.utm === "object") {
    const ue = num(p.utm.eastingM, num(p.utm.easting, undefined));
    const un = num(p.utm.northingM, num(p.utm.northing, undefined));
    if (isNum(ue) && isNum(un)) return { kind: "m", e: ue, n: un };
  }
  if (typeof p.mgrs === "string") return readPoint(p.mgrs, depth + 1);
  const lon = num(p.lon, num(p.lng, num(p.longitude, undefined)));
  const lat = num(p.lat, num(p.latitude, undefined));
  if (isNum(lon) && isNum(lat)) {
    try {
      const d = describePosition({ lat, lon });
      return { kind: "m", e: d.utm.eastingM, n: d.utm.northingM, lat, lon };
    } catch { return null; }
  }
  for (const k of ["position", "center", "point", "location", "pos", "estimatedPosition"]) {
    if (p[k] !== undefined && p[k] !== p) {
      const r = readPoint(p[k], depth + 1);
      if (r) return r;
    }
  }
  return null;
}

function makeProjector(options) {
  const project = typeof options.project === "function" ? options.project : null;
  const pxPerMeter = num(options.pxPerMeter, isNum(options.metersPerPixel) && options.metersPerPixel > 0
    ? 1 / options.metersPerPixel
    : num(options.scale, 1));
  const ppm = pxPerMeter > 0 ? pxPerMeter : 1;
  const explicitScale = isNum(options.pxPerMeter) || (isNum(options.metersPerPixel) && options.metersPerPixel > 0) || isNum(options.scale);
  const projectPoint = (p) => {
    const r = readPoint(p);
    if (!r) return null;
    if (project) {
      let src = p;
      if (typeof p === "string") src = { mgrs: p };
      const rp = readPoint(p);
      if (rp && rp.kind === "m") {
        try {
          src = withSensorHemisphere(src, options);
          const d = describePosition(typeof p === "string" ? p : (src.mgrs && !src.utm && src.lat === undefined && src.eastingM === undefined && src.easting === undefined ? src.mgrs : src));
          src = { ...(typeof src === "object" && !Array.isArray(src) ? src : {}), eastingM: d.utm.eastingM, northingM: d.utm.northingM,
            zone: d.utm.zone, hemisphere: d.utm.hemisphere, mgrs: d.mgrs, lat: d.lat, lon: d.lon, utm: { ...d.utm } };
        } catch { /* оставляем исходное представление */ }
      }
      const q = project(src);
      const qr = readPoint(q);
      if (!qr) return null;
      if (qr.kind === "xy") return { x: qr.x, y: qr.y };
      return { x: qr.e * ppm, y: -qr.n * ppm };
    }
    if (r.kind === "xy") return { x: r.x, y: r.y };
    return { x: r.e * ppm, y: -r.n * ppm };
  };
  /** Масштаб «пикселей на метр» в окрестности точки (учитывает project, если он задан). */
  const scaleAt = (p) => {
    if (explicitScale) return ppm;
    if (!project) return ppm;
    const r = readPoint(p);
    if (!r || r.kind !== "m") return ppm;
    const c = projectPoint(p);
    const probe = eastProbe(p, r, 0, options);
    if (!c || !probe) return ppm;
    let q = null;
    try { q = projectPoint(probe); } catch { q = null; }
    if (!q) return ppm;
    const d = Math.hypot(q.x - c.x, q.y - c.y);
    return d > 0 ? d / 100 : ppm;
  };
  return { projectPoint, scaleAt, ppm };
}

/**
 * Полушарие: точка -> вид/параметры -> известная широта точки -> центр вида.
 * src/mgrs.js не определяет полушарие по умолчанию для координат только с зоной,
 * поэтому при отсутствии сведений возвращается null (плоские метры).
 */
function sensorHemisphere(p, options = {}) {
  const view = options?.view ?? options?.viewport ?? null;
  const valid = (h) => {
    if (typeof h !== "string") return null;
    const v = h.toUpperCase();
    return v === "N" || v === "S" ? v : null;
  };
  const fromLat = (lat) => (isNum(lat) ? (lat < 0 ? "S" : "N") : null);
  return valid(p?.hemisphere)
    ?? valid(view?.hemisphere)
    ?? valid(options?.hemisphere)
    ?? fromLat(p?.lat)
    ?? fromLat(p?.latitude)
    ?? fromLat(view?.centerLat)
    ?? fromLat(view?.center?.lat)
    ?? fromLat(options?.centerLat);
}

/** Дополняет копию UTM-точки полушарием из контекста; исходный объект не изменяется. */
function withSensorHemisphere(p, options) {
  if (!p || typeof p !== "object" || Array.isArray(p)) return p;
  if (p.utm && typeof p.utm === "object" && p.utm.zone !== undefined && (p.utm.hemisphere === undefined || p.utm.hemisphere === null)) {
    const h = sensorHemisphere({ ...p.utm, hemisphere: p.hemisphere, lat: p.utm.lat ?? p.lat, latitude: p.utm.latitude ?? p.latitude }, options);
    return h ? { ...p, utm: { ...p.utm, hemisphere: h } } : p;
  }
  if (p.zone !== undefined && (p.hemisphere === undefined || p.hemisphere === null)
      && (p.eastingM !== undefined || p.easting !== undefined)) {
    const h = sensorHemisphere(p, options);
    return h ? { ...p, hemisphere: h } : p;
  }
  for (const k of ["position", "center", "point", "location", "pos", "estimatedPosition"]) {
    if (p.eastingM !== undefined || p.easting !== undefined || p.lat !== undefined || p.mgrs !== undefined || p.utm) break;
    const child = p[k];
    if (child && child !== p && typeof child === "object" && !Array.isArray(child)) {
      const parentHem = p.hemisphere;
      const ctx = parentHem !== undefined && parentHem !== null ? { ...options, hemisphere: parentHem } : options;
      const next = withSensorHemisphere(child, ctx);
      return next === child ? p : { ...p, [k]: next };
    }
  }
  return p;
}

/** Точка, смещённая на 100 м к востоку, в представлении, понятном проекции (UTM с зоной). */
function eastProbe(p, r, depth = 0, options = {}) {
  if (depth > 4 || p === null || p === undefined) return null;
  try {
    if (typeof p === "string") {
      const d = describePosition(p);
      return { ...d.utm, eastingM: r.e + 100 };
    }
    if (typeof p === "object" && !Array.isArray(p)) {
      if (isNum(p.x) && isNum(p.y)) return null;
      const hasUtm = isNum(num(p.eastingM, num(p.easting, undefined))) && isNum(num(p.northingM, num(p.northing, undefined)));
      if (hasUtm) {
        if (p.zone !== undefined) {
          const hemisphere = sensorHemisphere(p, options);
          if (hemisphere) return { zone: p.zone, hemisphere, eastingM: r.e + 100, northingM: r.n };
          return { eastingM: r.e + 100, northingM: r.n, easting: r.e + 100, northing: r.n };
        }
        return { eastingM: r.e + 100, northingM: r.n, easting: r.e + 100, northing: r.n };
      }
      if (p.utm && typeof p.utm === "object") {
        const q = withSensorHemisphere(p, options);
        return { ...q, utm: { ...q.utm, eastingM: r.e + 100, northingM: r.n } };
      }
      if (typeof p.mgrs === "string") {
        const d = describePosition(p.mgrs);
        return { ...d.utm, eastingM: r.e + 100 };
      }
      const lat = num(p.lat, num(p.latitude, undefined));
      const lon = num(p.lon, num(p.lng, num(p.longitude, undefined)));
      if (isNum(lat) && isNum(lon)) {
        const d = describePosition({ lat, lon });
        const ll = utmToLatLon(d.utm.zone, d.utm.hemisphere, r.e + 100, r.n);
        return { lat: ll.lat, lon: ll.lon };
      }
      for (const k of ["position", "center", "point", "location", "pos", "estimatedPosition"]) {
        if (p[k] !== undefined && p[k] !== p) {
          const rr = readPoint(p[k]);
          if (rr) {
            const ctx = p.hemisphere !== undefined && p.hemisphere !== null ? { ...options, hemisphere: p.hemisphere } : options;
            return eastProbe(p[k], rr, depth + 1, ctx);
          }
        }
      }
    }
  } catch { return null; }
  return null;
}

// ---------- Геометрия ----------

function ellipsePoints(cx, cy, rx, ry, rotDeg, steps = 48) {
  const a = (rotDeg * Math.PI) / 180;
  const ca = Math.cos(a);
  const sa = Math.sin(a);
  const out = [];
  for (let i = 0; i < steps; i++) {
    const t = (i / steps) * 2 * Math.PI;
    const x = rx * Math.cos(t);
    const y = ry * Math.sin(t);
    out.push({ x: cx + x * ca - y * sa, y: cy + x * sa + y * ca });
  }
  return out;
}

function centroid(pts) {
  let x = 0;
  let y = 0;
  for (const p of pts) { x += p.x; y += p.y; }
  return { x: x / pts.length, y: y / pts.length };
}

function quadPoint(p0, p1, p2, t) {
  const u = 1 - t;
  return { x: u * u * p0.x + 2 * u * t * p1.x + t * t * p2.x, y: u * u * p0.y + 2 * u * t * p1.y + t * t * p2.y };
}

function quadTangent(p0, p1, p2, t) {
  return { x: 2 * (1 - t) * (p1.x - p0.x) + 2 * t * (p2.x - p1.x), y: 2 * (1 - t) * (p1.y - p0.y) + 2 * t * (p2.y - p1.y) };
}

function sampleCurve(curve, steps = 24) {
  if (curve.kind === "polyline") return curve.points.map((p) => ({ x: p.x, y: p.y }));
  if (curve.kind === "quadratic") {
    const out = [];
    for (let i = 0; i <= steps; i++) out.push(quadPoint(curve.from, curve.control, curve.to, i / steps));
    return out;
  }
  return [{ ...curve.from }, { ...curve.to }];
}

function curveTangents(curve, steps = 24) {
  if (curve.kind === "quadratic") {
    const out = [];
    for (let i = 0; i <= steps; i++) out.push(quadTangent(curve.from, curve.control, curve.to, i / steps));
    return out;
  }
  const pts = sampleCurve(curve, steps);
  return pts.map((p, i) => {
    const a = pts[Math.max(0, i - 1)];
    const b = pts[Math.min(pts.length - 1, i + 1)];
    return { x: b.x - a.x, y: b.y - a.y };
  });
}

/** Коридор погрешности вокруг кривой: полуширины задаются для каждой выборки. */
function corridorPolygon(curve, halfWidths) {
  const pts = sampleCurve(curve);
  const tan = curveTangents(curve);
  const left = [];
  const right = [];
  for (let i = 0; i < pts.length; i++) {
    const t = tan[i];
    const len = Math.hypot(t.x, t.y) || 1;
    const nx = -t.y / len;
    const ny = t.x / len;
    const hw = halfWidths(i / Math.max(1, pts.length - 1));
    left.push({ x: pts[i].x + nx * hw, y: pts[i].y + ny * hw });
    right.push({ x: pts[i].x - nx * hw, y: pts[i].y - ny * hw });
  }
  return left.concat(right.reverse());
}

// ---------- Разбор входа ----------

function eventType(ev) {
  const raw = ev.type ?? ev.kind ?? ev.sensorType ?? ev.source ?? ev.sensor ?? "";
  const t = String(raw).trim().toLowerCase();
  if (CBR_TYPES.has(t)) return "cbr";
  if (SIGINT_TYPES.has(t)) return "sigint";
  if (ev.launch || ev.origin || ev.launchArea || ev.originArea || ev.impact || ev.impactPoint || ev.trajectory) return "cbr";
  if (ev.emitter || ev.emitterArea || ev.estimatedPosition || ev.stations || ev.bearingRays) return "sigint";
  return null;
}

function collectEvents(input) {
  if (input === null || input === undefined) return [];
  if (Array.isArray(input)) return input.flatMap(collectEvents);
  if (typeof input !== "object") return [];
  for (const k of ["events", "contacts", "items", "sensorEvents", "detections"]) {
    if (Array.isArray(input[k])) return input[k].flatMap(collectEvents);
  }
  if (Array.isArray(input.zones) && !input.contractVersion && !eventType(input)) return input.zones.flatMap(collectEvents);
  return [input];
}

function isBuiltSpec(v) {
  return !!v && typeof v === "object" && !Array.isArray(v)
    && v.contractVersion === SENSOR_VIZ_CONTRACT_VERSION
    && Array.isArray(v.zones) && Array.isArray(v.trajectories)
    && Array.isArray(v.impactMarkers) && Array.isArray(v.bearingRays);
}

function areaOf(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "string" || Array.isArray(v)) return { center: v };
  if (typeof v !== "object") return null;
  return v;
}

function polygonOf(area) {
  if (!area || typeof area !== "object") return null;
  const poly = area.polygon ?? area.points ?? area.vertices;
  if (!Array.isArray(poly) || poly.length < 3) return null;
  return poly;
}

function radiusMOf(area, fallback) {
  if (!area || typeof area !== "object") return fallback;
  return num(area.radiusM, num(area.errorRadiusM, num(area.semiMajorM, num(area.semiMajorAxisM,
    num(area.uncertaintyM, num(area.cepM, fallback))))));
}

function rotationOf(area) {
  if (!area || typeof area !== "object") return 0;
  if (isNum(num(area.rotationDeg, undefined))) return num(area.rotationDeg, 0);
  const az = num(area.orientationDeg, num(area.azimuthDeg, num(area.bearingDeg, undefined)));
  if (isNum(az)) return az - 90;
  return 0;
}

function labelOf(...vals) {
  for (const v of vals) if (typeof v === "string" && v !== "") return v;
  return null;
}

function styleFor(kind, extra = {}) {
  const s = SENSOR_ZONE_STYLES[kind];
  return { stroke: s.stroke, fill: s.fill, dash: cloneDash(s.dash), strokeWidth: s.strokeWidth, ...extra };
}

function pt(p) { return { x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100 }; }

// ---------- Построение спецификации ----------

/**
 * Строит детерминированную спецификацию оверлея зон сенсоров.
 * input: событие, массив событий или { events | contacts | items: [...] }.
 * options: { project(pt) => {x,y}, pxPerMeter | metersPerPixel | scale, narrowFactor, width, height }.
 */
export function buildSensorZoneOverlaySpec(input, options = {}) {
  options = options ?? {};
  if (isBuiltSpec(input) && !options.rebuild) return deepClone(input);
  const proj = makeProjector(options);
  const narrowFactor = clamp(num(options.narrowFactor, CONFIRMED_NARROW_FACTOR), 0.05, 1);
  const spec = {
    contractVersion: SENSOR_VIZ_CONTRACT_VERSION,
    zones: [],
    trajectories: [],
    impactMarkers: [],
    bearingRays: [],
  };
  const events = collectEvents(input);
  events.forEach((ev, idx) => {
    if (!ev || typeof ev !== "object") return;
    const type = eventType(ev);
    const id = ev.id !== undefined && ev.id !== null ? String(ev.id) : type + "-" + (idx + 1);
    if (type === "cbr") buildCbr(ev, id, proj, narrowFactor, spec);
    else if (type === "sigint") buildSigint(ev, id, proj, spec);
  });
  spec.bounds = computeBounds(spec);
  return spec;
}

function buildAreaShape(area, center, proj, factor) {
  const poly = polygonOf(area);
  if (poly) {
    const pts = poly.map((p) => proj.projectPoint(p)).filter(Boolean);
    if (pts.length >= 3) {
      const c = center ?? centroid(pts);
      const scaled = pts.map((p) => pt({ x: c.x + (p.x - c.x) * factor, y: c.y + (p.y - c.y) * factor }));
      return { shape: "polygon", points: scaled, center: pt(c) };
    }
  }
  if (!center) return null;
  const scale = proj.scaleAt(area && (area.center ?? area.position ?? area.point) !== undefined ? (area.center ?? area.position ?? area.point) : area);
  const rPx = area && typeof area === "object" ? num(area.radiusPx, num(area.semiMajorPx, undefined)) : undefined;
  let rx;
  let ry;
  if (isNum(rPx)) {
    rx = rPx;
    ry = num(area.semiMinorPx, rPx);
  } else {
    const major = radiusMOf(area, 250);
    const minor = area && typeof area === "object"
      ? num(area.semiMinorM, num(area.semiMinorAxisM, major))
      : major;
    rx = major * scale;
    ry = minor * scale;
  }
  return {
    shape: "ellipse",
    center: pt(center),
    rx: Math.round(Math.max(0.5, rx * factor) * 100) / 100,
    ry: Math.round(Math.max(0.5, ry * factor) * 100) / 100,
    rotationDeg: Math.round(rotationOf(area) * 100) / 100,
  };
}

function buildCbr(ev, id, proj, narrowFactor, spec) {
  const confirmed = ev.impactConfirmed === true || ev.impact?.confirmed === true || ev.confirmed === true;
  const launchArea = areaOf(ev.launch ?? ev.origin ?? ev.launchArea ?? ev.originArea ?? ev.probableLaunchArea
    ?? ev.launchPoint ?? ev.originPoint);
  const impactArea = areaOf(ev.impact ?? ev.impactArea ?? ev.impactZone ?? ev.impactPoint ?? ev.approximateImpact);
  const launchCenterRaw = launchArea ? (launchArea.center ?? launchArea.position ?? launchArea) : null;
  const impactCenterRaw = impactArea ? (impactArea.center ?? impactArea.position ?? impactArea) : null;
  let launchCenter = launchCenterRaw ? proj.projectPoint(launchCenterRaw) : null;
  const impactCenter = impactCenterRaw ? proj.projectPoint(impactCenterRaw) : null;
  if (!launchCenter && launchArea && polygonOf(launchArea)) {
    const pts = polygonOf(launchArea).map((p) => proj.projectPoint(p)).filter(Boolean);
    if (pts.length) launchCenter = centroid(pts);
  }

  const alreadyNarrowed = ev.narrowed === true || ev.tightened === true || launchArea?.narrowed === true;
  const factor = confirmed && !alreadyNarrowed ? narrowFactor : 1;
  const styleKind = confirmed ? "cbrConfirmed" : "cbrUnconfirmed";
  const label = labelOf(ev.label, ev.name);

  if (launchArea && (launchCenter || polygonOf(launchArea))) {
    const shp = buildAreaShape(launchArea, launchCenter, proj, factor);
    if (shp) {
      spec.zones.push({
        id: id + ":launch",
        eventId: id,
        sensorType: "cbr",
        role: "launch",
        ...shp,
        ...styleFor(styleKind),
        confirmed,
        narrowed: confirmed,
        narrowFactor: factor,
        label: label ?? (confirmed ? "КБР: район вылета (уточнён)" : "КБР: вероятный район вылета"),
      });
    }
  }

  // Траектория: явные точки либо дуга от района вылета к прилёту.
  const trajRaw = ev.trajectory;
  let curve = null;
  let trajPoints = null;
  if (Array.isArray(trajRaw)) trajPoints = trajRaw;
  else if (trajRaw && typeof trajRaw === "object" && Array.isArray(trajRaw.points)) trajPoints = trajRaw.points;
  if (trajPoints) {
    const pts = trajPoints.map((p) => proj.projectPoint(p)).filter(Boolean);
    if (pts.length >= 3) curve = { kind: "polyline", points: pts.map(pt) };
    else if (pts.length === 2) curve = arcCurve(pts[0], pts[1]);
  }
  if (!curve) {
    const from = trajRaw && typeof trajRaw === "object" && trajRaw.from ? proj.projectPoint(trajRaw.from) : launchCenter;
    const to = trajRaw && typeof trajRaw === "object" && trajRaw.to ? proj.projectPoint(trajRaw.to) : impactCenter;
    if (from && to) curve = arcCurve(from, to);
  }

  if (curve) {
    const trajObj = trajRaw && typeof trajRaw === "object" && !Array.isArray(trajRaw) ? trajRaw : {};
    const refScale = proj.scaleAt(impactCenterRaw ?? launchCenterRaw ?? {});
    const errM = num(trajObj.errorM, num(trajObj.corridorWidthM, num(ev.trajectoryErrorM, undefined)));
    const errPx = num(trajObj.errorPx, undefined);
    const baseHalf = isNum(errPx) ? errPx : isNum(errM) ? errM * refScale : null;
    const samples = sampleCurve(curve);
    const chord = Math.hypot(samples[samples.length - 1].x - samples[0].x, samples[samples.length - 1].y - samples[0].y);
    const launchRx = launchArea ? (radiusMOf(launchArea, 250) * proj.scaleAt(launchCenterRaw ?? launchArea)) : chord * 0.08;
    const impactRx = impactArea ? (radiusMOf(impactArea, 150) * proj.scaleAt(impactCenterRaw ?? impactArea)) : chord * 0.06;
    const h0 = baseHalf ?? Math.max(2, launchRx * 0.6);
    const h1 = baseHalf ?? Math.max(2, impactRx * 0.6);
    const corridorFactor = confirmed ? factor : 1;
    const corridor = corridorPolygon(curve, (t) => (h0 + (h1 - h0) * t) * corridorFactor).map(pt);
    const st = styleFor(styleKind);
    spec.trajectories.push({
      id: id + ":trajectory",
      eventId: id,
      sensorType: "cbr",
      role: confirmed ? "backtrack" : "trajectory",
      curve: roundCurve(curve),
      corridor,
      stroke: st.stroke,
      fill: confirmed ? CORRIDOR_FILL_STRONG : CORRIDOR_FILL,
      corridorStroke: st.stroke,
      dash: cloneDash(st.dash),
      strokeWidth: confirmed ? 2 : 1.5,
      confirmed,
      narrowed: confirmed,
      errorHalfWidthStart: Math.round(h0 * corridorFactor * 100) / 100,
      errorHalfWidthEnd: Math.round(h1 * corridorFactor * 100) / 100,
      label: confirmed ? "КБР: обратная траектория" : "КБР: траектория с погрешностью",
    });
  }

  if (impactCenter) {
    if (confirmed) {
      spec.impactMarkers.push({
        id: id + ":impact",
        eventId: id,
        sensorType: "cbr",
        role: "impact",
        precise: true,
        x: pt(impactCenter).x,
        y: pt(impactCenter).y,
        size: 9,
        stroke: PRECISE_COLOR,
        fill: PRECISE_COLOR,
        strokeWidth: 2.2,
        label: labelOf(ev.impactLabel, impactArea && typeof impactArea === "object" ? impactArea.label : null) ?? "КБР: подтверждённая точка прилёта",
      });
    } else if (impactArea) {
      const shp = buildAreaShape(impactArea, impactCenter, proj, 1);
      if (shp) {
        spec.zones.push({
          id: id + ":impact-zone",
          eventId: id,
          sensorType: "cbr",
          role: "impact_approx",
          ...shp,
          ...styleFor("cbrUnconfirmed"),
          confirmed: false,
          narrowed: false,
          narrowFactor: 1,
          label: labelOf(impactArea && typeof impactArea === "object" ? impactArea.label : null) ?? "КБР: приблизительный район прилёта",
        });
      }
    }
  }
}

function arcCurve(from, to) {
  const mx = (from.x + to.x) / 2;
  const my = (from.y + to.y) / 2;
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.hypot(dx, dy) || 1;
  // Контрольная точка смещена по нормали — пологая дуга навесной траектории.
  const nx = -dy / len;
  const ny = dx / len;
  const sign = ny > 0 || (ny === 0 && nx > 0) ? -1 : 1;
  const bow = len * 0.18 * sign;
  return { kind: "quadratic", from: pt(from), control: pt({ x: mx + nx * bow, y: my + ny * bow }), to: pt(to) };
}

function roundCurve(c) {
  if (c.kind === "polyline") return { kind: "polyline", points: c.points.map(pt) };
  if (c.kind === "quadratic") return { kind: "quadratic", from: pt(c.from), control: pt(c.control), to: pt(c.to) };
  return { kind: "line", from: pt(c.from), to: pt(c.to) };
}

function buildSigint(ev, id, proj, spec) {
  const area = areaOf(ev.emitter ?? ev.emitterArea ?? ev.area ?? ev.estimatedPosition ?? ev.position ?? ev.center);
  let center = null;
  if (area) {
    const cRaw = area.center ?? area.position ?? area;
    center = proj.projectPoint(cRaw);
    if (!center && polygonOf(area)) {
      const pts = polygonOf(area).map((p) => proj.projectPoint(p)).filter(Boolean);
      if (pts.length) center = centroid(pts);
    }
  }
  if (!area || (!center && !polygonOf(area))) return;
  // Радиус ошибки может лежать на самом событии (finding.errorRadiusM).
  const merged = { ...(typeof area === "object" && !Array.isArray(area) ? area : {}) };
  if (radiusMOf(merged, undefined) === undefined && !isNum(merged.radiusPx)) {
    const r = num(ev.errorRadiusM, num(ev.radiusM, num(ev.uncertaintyM, undefined)));
    if (isNum(r)) merged.radiusM = r;
  }
  const shp = buildAreaShape(merged, center, proj, 1);
  if (!shp) return;
  spec.zones.push({
    id: id + ":emitter",
    eventId: id,
    sensorType: "sigint",
    role: "emitter",
    ...shp,
    ...styleFor("sigint"),
    label: labelOf(ev.label, ev.name) ?? "РТР: приблизительный район источника излучения",
  });
  const target = shp.center ?? center;

  const rays = [];
  if (Array.isArray(ev.bearingRays)) rays.push(...ev.bearingRays);
  if (Array.isArray(ev.stations)) rays.push(...ev.stations);
  if (Array.isArray(ev.bearings)) rays.push(...ev.bearings);
  rays.forEach((st, i) => {
    if (!st || typeof st !== "object") return;
    const fromRaw = st.position ?? st.station ?? st.from ?? st;
    const from = proj.projectPoint(fromRaw);
    if (!from) return;
    let to = st.to ? proj.projectPoint(st.to) : null;
    const bearing = num(st.bearingDeg, num(st.azimuthDeg, num(st.bearing, undefined)));
    if (!to && isNum(bearing)) {
      const scale = proj.scaleAt(fromRaw);
      const lenM = num(st.lengthM, num(st.rangeM, undefined));
      let lenPx;
      if (isNum(lenM)) lenPx = lenM * scale;
      else if (target) {
        const d = Math.hypot(target.x - from.x, target.y - from.y);
        lenPx = d * 1.15;
      } else lenPx = 100;
      const a = (bearing * Math.PI) / 180;
      to = { x: from.x + Math.sin(a) * lenPx, y: from.y - Math.cos(a) * lenPx };
    }
    if (!to && target) {
      const dx = target.x - from.x;
      const dy = target.y - from.y;
      to = { x: from.x + dx * 1.15, y: from.y + dy * 1.15 };
    }
    if (!to) return;
    const rs = SENSOR_ZONE_STYLES.bearingRay;
    spec.bearingRays.push({
      id: id + ":ray-" + (st.id !== undefined ? String(st.id) : String(i + 1)),
      eventId: id,
      sensorType: "sigint",
      stationId: st.id !== undefined ? String(st.id) : null,
      from: pt(from),
      to: pt(to),
      stroke: rs.stroke,
      dash: cloneDash(rs.dash),
      strokeWidth: rs.strokeWidth,
      label: labelOf(st.label, st.name),
    });
  });
}

function zoneOutline(z) {
  if (z.shape === "polygon") return z.points;
  return ellipsePoints(z.center.x, z.center.y, z.rx, z.ry, z.rotationDeg ?? 0, 32);
}

function computeBounds(spec) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const add = (p) => {
    if (!p || !isNum(p.x) || !isNum(p.y)) return;
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  };
  for (const z of spec.zones) for (const p of zoneOutline(z)) add(p);
  for (const t of spec.trajectories) {
    for (const p of t.corridor) add(p);
    for (const p of sampleCurve(t.curve)) add(p);
  }
  for (const m of spec.impactMarkers) {
    add({ x: m.x - m.size * 1.6, y: m.y - m.size * 1.6 });
    add({ x: m.x + m.size * 1.6, y: m.y + m.size * 1.6 });
  }
  for (const r of spec.bearingRays) { add(r.from); add(r.to); }
  if (!Number.isFinite(minX)) return { minX: 0, minY: 0, maxX: 100, maxY: 100 };
  return { minX: Math.round(minX * 100) / 100, minY: Math.round(minY * 100) / 100, maxX: Math.round(maxX * 100) / 100, maxY: Math.round(maxY * 100) / 100 };
}

function resolveSpec(specOrInput, options) {
  if (isBuiltSpec(specOrInput)) return specOrInput;
  return buildSensorZoneOverlaySpec(specOrInput, options);
}

// ---------- SVG ----------

function dashAttr(dash) {
  return Array.isArray(dash) && dash.length ? ' stroke-dasharray="' + dash.map(fmt).join(",") + '"' : "";
}

function pointsAttr(pts) { return pts.map((p) => fmt(p.x) + "," + fmt(p.y)).join(" "); }

function shapeSvg(z, extraAttrs) {
  const common = ' fill="' + escapeXml(z.fill) + '" stroke="' + escapeXml(z.stroke) + '" stroke-width="' + fmt(z.strokeWidth ?? 1.6) + '"'
    + dashAttr(z.dash) + (extraAttrs ?? "");
  if (z.shape === "polygon") return '<polygon points="' + pointsAttr(z.points) + '"' + common + "/>";
  const rot = z.rotationDeg ? ' transform="rotate(' + fmt(z.rotationDeg) + " " + fmt(z.center.x) + " " + fmt(z.center.y) + ')"' : "";
  return '<ellipse cx="' + fmt(z.center.x) + '" cy="' + fmt(z.center.y) + '" rx="' + fmt(z.rx) + '" ry="' + fmt(z.ry) + '"' + rot + common + "/>";
}

function curvePath(c) {
  if (c.kind === "polyline") return "M" + c.points.map((p) => fmt(p.x) + " " + fmt(p.y)).join(" L");
  if (c.kind === "quadratic") return "M" + fmt(c.from.x) + " " + fmt(c.from.y) + " Q" + fmt(c.control.x) + " " + fmt(c.control.y) + " " + fmt(c.to.x) + " " + fmt(c.to.y);
  return "M" + fmt(c.from.x) + " " + fmt(c.from.y) + " L" + fmt(c.to.x) + " " + fmt(c.to.y);
}

function labelAnchor(z) {
  if (z.shape === "polygon") {
    let top = z.points[0];
    for (const p of z.points) if (p.y < top.y) top = p;
    const c = centroid(z.points);
    return { x: c.x, y: top.y - 4 };
  }
  const ext = ellipseExtentY(z);
  return { x: z.center.x, y: z.center.y - ext - 4 };
}

function ellipseExtentY(z) {
  const a = ((z.rotationDeg ?? 0) * Math.PI) / 180;
  return Math.sqrt((z.rx * Math.sin(a)) ** 2 + (z.ry * Math.cos(a)) ** 2);
}

function textSvg(x, y, text, cls) {
  return '<text class="' + cls + '" x="' + fmt(x) + '" y="' + fmt(y) + '" text-anchor="middle" font-family="sans-serif" font-size="11" fill="' + LABEL_COLOR + '">'
    + escapeXml(text) + "</text>";
}

/**
 * Детерминированный самостоятельный SVG оверлея зон сенсоров.
 * specOrInput: спецификация buildSensorZoneOverlaySpec либо сырой вход.
 * options: { width, height, padding = 16, showLabels = true, background }.
 */
export function renderSensorZoneSvg(specOrInput, options = {}) {
  options = options ?? {};
  const spec = resolveSpec(specOrInput, options);
  const pad = num(options.padding, 16);
  const b = spec.bounds ?? computeBounds(spec);
  const vbX = b.minX - pad;
  const vbY = b.minY - pad;
  const vbW = Math.max(1, b.maxX - b.minX + pad * 2);
  const vbH = Math.max(1, b.maxY - b.minY + pad * 2);
  const w = num(options.width, vbW);
  const h = num(options.height, vbH);
  const showLabels = options.showLabels !== false;
  const out = [];
  out.push('<svg xmlns="http://www.w3.org/2000/svg" viewBox="' + fmt(vbX) + " " + fmt(vbY) + " " + fmt(vbW) + " " + fmt(vbH)
    + '" width="' + fmt(w) + '" height="' + fmt(h) + '" role="img" data-contract-version="' + SENSOR_VIZ_CONTRACT_VERSION
    + '" data-layer="sensor-zones">');
  out.push("<title>" + escapeXml(options.title ?? "Зоны сенсоров КБР и РТР") + "</title>");
  if (typeof options.background === "string") {
    out.push('<rect class="sensor-background" x="' + fmt(vbX) + '" y="' + fmt(vbY) + '" width="' + fmt(vbW) + '" height="' + fmt(vbH) + '" fill="' + escapeXml(options.background) + '"/>');
  }
  out.push('<g class="sensor-bearing-rays">');
  for (const r of spec.bearingRays) {
    out.push('<line class="sensor-bearing-ray" data-event-id="' + escapeXml(r.eventId) + '" x1="' + fmt(r.from.x) + '" y1="' + fmt(r.from.y)
      + '" x2="' + fmt(r.to.x) + '" y2="' + fmt(r.to.y) + '" stroke="' + escapeXml(r.stroke) + '" stroke-width="' + fmt(r.strokeWidth) + '"'
      + dashAttr(r.dash) + ' stroke-linecap="round"/>');
  }
  out.push("</g>");
  out.push('<g class="sensor-zones">');
  for (const z of spec.zones) {
    out.push('<g class="sensor-zone sensor-zone-' + escapeXml(z.role) + '" data-sensor-type="' + escapeXml(z.sensorType) + '" data-role="' + escapeXml(z.role)
      + '" data-event-id="' + escapeXml(z.eventId) + '"' + (z.confirmed ? ' data-confirmed="true"' : "") + ">");
    out.push(shapeSvg(z));
    if (showLabels && z.label) {
      const a = labelAnchor(z);
      out.push(textSvg(a.x, a.y, z.label, "sensor-zone-label"));
    }
    out.push("</g>");
  }
  out.push("</g>");
  out.push('<g class="sensor-trajectories">');
  for (const t of spec.trajectories) {
    out.push('<g class="sensor-trajectory" data-role="' + escapeXml(t.role) + '" data-event-id="' + escapeXml(t.eventId) + '"' + (t.confirmed ? ' data-confirmed="true"' : "") + ">");
    out.push('<polygon class="sensor-trajectory-corridor" points="' + pointsAttr(t.corridor) + '" fill="' + escapeXml(t.fill) + '" stroke="' + escapeXml(t.corridorStroke)
      + '" stroke-width="0.8"' + dashAttr(t.dash) + "/>");
    out.push('<path class="sensor-trajectory-line" d="' + curvePath(t.curve) + '" fill="none" stroke="' + escapeXml(t.stroke) + '" stroke-width="' + fmt(t.strokeWidth) + '"'
      + dashAttr(t.dash) + ' stroke-linecap="round"/>');
    out.push("</g>");
  }
  out.push("</g>");
  out.push('<g class="sensor-impact-markers">');
  for (const m of spec.impactMarkers) {
    const s = m.size;
    const col = escapeXml(m.stroke);
    out.push('<g class="sensor-impact-marker precise" data-precise="true" data-event-id="' + escapeXml(m.eventId) + '">');
    out.push('<circle class="impact-ring" cx="' + fmt(m.x) + '" cy="' + fmt(m.y) + '" r="' + fmt(s * 0.62) + '" fill="none" stroke="' + col + '" stroke-width="' + fmt(m.strokeWidth) + '"/>');
    const gap = s * 0.28;
    const arm = s * 1.35;
    const lines = [
      [m.x - arm, m.y, m.x - gap, m.y],
      [m.x + gap, m.y, m.x + arm, m.y],
      [m.x, m.y - arm, m.x, m.y - gap],
      [m.x, m.y + gap, m.x, m.y + arm],
    ];
    for (const [x1, y1, x2, y2] of lines) {
      out.push('<line class="impact-crosshair" x1="' + fmt(x1) + '" y1="' + fmt(y1) + '" x2="' + fmt(x2) + '" y2="' + fmt(y2) + '" stroke="' + col + '" stroke-width="' + fmt(m.strokeWidth) + '" stroke-linecap="butt"/>');
    }
    out.push('<circle class="impact-pin" cx="' + fmt(m.x) + '" cy="' + fmt(m.y) + '" r="' + fmt(s * 0.2) + '" fill="' + escapeXml(m.fill) + '"/>');
    if (showLabels && m.label) out.push(textSvg(m.x, m.y + arm + 12, m.label, "sensor-impact-label"));
    out.push("</g>");
  }
  out.push("</g>");
  out.push("</svg>");
  return out.join("");
}

// ---------- Canvas 2D ----------

function tracePolygon(ctx, pts) {
  if (!pts.length) return;
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.closePath();
}

function traceEllipse(ctx, cx, cy, rx, ry, rotDeg) {
  ctx.beginPath();
  const rot = ((rotDeg ?? 0) * Math.PI) / 180;
  if (typeof ctx.ellipse === "function") {
    ctx.ellipse(cx, cy, Math.max(0, rx), Math.max(0, ry), rot, 0, Math.PI * 2);
    return;
  }
  const pts = ellipsePoints(cx, cy, rx, ry, rotDeg ?? 0, 48);
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.closePath();
}

function setDash(ctx, dash) {
  if (typeof ctx.setLineDash === "function") ctx.setLineDash(Array.isArray(dash) ? dash.slice() : []);
}

function traceCurve(ctx, c) {
  ctx.beginPath();
  if (c.kind === "polyline") {
    ctx.moveTo(c.points[0].x, c.points[0].y);
    for (let i = 1; i < c.points.length; i++) ctx.lineTo(c.points[i].x, c.points[i].y);
  } else if (c.kind === "quadratic") {
    ctx.moveTo(c.from.x, c.from.y);
    if (typeof ctx.quadraticCurveTo === "function") ctx.quadraticCurveTo(c.control.x, c.control.y, c.to.x, c.to.y);
    else {
      const pts = sampleCurve(c);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    }
  } else {
    ctx.moveTo(c.from.x, c.from.y);
    ctx.lineTo(c.to.x, c.to.y);
  }
}

/**
 * Рисует оверлей зон сенсоров на переданном контексте Canvas 2D.
 * Возвращает использованную спецификацию.
 */
export function drawSensorZonesOnCanvas(ctx, specOrInput, options = {}) {
  options = options ?? {};
  if (!ctx || typeof ctx !== "object") throw new TypeError("ctx must be a Canvas 2D context");
  const spec = resolveSpec(specOrInput, options);
  const showLabels = options.showLabels === true;
  ctx.save();
  try {
    for (const r of spec.bearingRays) {
      ctx.save();
      setDash(ctx, r.dash);
      ctx.strokeStyle = r.stroke;
      ctx.lineWidth = r.strokeWidth;
      ctx.beginPath();
      ctx.moveTo(r.from.x, r.from.y);
      ctx.lineTo(r.to.x, r.to.y);
      ctx.stroke();
      ctx.restore();
    }
    for (const z of spec.zones) {
      ctx.save();
      setDash(ctx, z.dash);
      ctx.strokeStyle = z.stroke;
      ctx.fillStyle = z.fill;
      ctx.lineWidth = z.strokeWidth ?? 1.6;
      if (z.shape === "polygon") tracePolygon(ctx, z.points);
      else traceEllipse(ctx, z.center.x, z.center.y, z.rx, z.ry, z.rotationDeg ?? 0);
      ctx.fill();
      ctx.stroke();
      if (showLabels && z.label && typeof ctx.fillText === "function") {
        setDash(ctx, []);
        const a = labelAnchor(z);
        ctx.fillStyle = LABEL_COLOR;
        ctx.textAlign = "center";
        ctx.fillText(z.label, a.x, a.y);
      }
      ctx.restore();
    }
    for (const t of spec.trajectories) {
      ctx.save();
      setDash(ctx, t.dash);
      tracePolygon(ctx, t.corridor);
      ctx.fillStyle = t.fill;
      ctx.fill();
      ctx.strokeStyle = t.corridorStroke;
      ctx.lineWidth = 0.8;
      ctx.stroke();
      traceCurve(ctx, t.curve);
      ctx.strokeStyle = t.stroke;
      ctx.lineWidth = t.strokeWidth;
      ctx.stroke();
      ctx.restore();
    }
    for (const m of spec.impactMarkers) {
      ctx.save();
      setDash(ctx, []);
      const s = m.size;
      ctx.strokeStyle = m.stroke;
      ctx.fillStyle = m.fill;
      ctx.lineWidth = m.strokeWidth;
      traceEllipse(ctx, m.x, m.y, s * 0.62, s * 0.62, 0);
      ctx.stroke();
      const gap = s * 0.28;
      const arm = s * 1.35;
      ctx.beginPath();
      ctx.moveTo(m.x - arm, m.y); ctx.lineTo(m.x - gap, m.y);
      ctx.moveTo(m.x + gap, m.y); ctx.lineTo(m.x + arm, m.y);
      ctx.moveTo(m.x, m.y - arm); ctx.lineTo(m.x, m.y - gap);
      ctx.moveTo(m.x, m.y + gap); ctx.lineTo(m.x, m.y + arm);
      ctx.stroke();
      traceEllipse(ctx, m.x, m.y, s * 0.2, s * 0.2, 0);
      ctx.fill();
      if (showLabels && m.label && typeof ctx.fillText === "function") {
        ctx.fillStyle = LABEL_COLOR;
        ctx.textAlign = "center";
        ctx.fillText(m.label, m.x, m.y + arm + 12);
      }
      ctx.restore();
    }
  } finally {
    ctx.restore();
  }
  return spec;
}

// ---------- Слияние сенсоров: уровни детализации APP-6D ----------

const GENERIC_LEVELS = new Set(["generic", "basic", "general", "обобщённый", "обобщенный"]);
const DETAILED_LEVELS = new Set(["detailed", "refined", "specific", "уточнённый", "уточненный"]);

function sourceCountOf(contact) {
  if (!contact || typeof contact !== "object") return 0;
  const direct = num(contact.sourceCount, num(contact.confirmedSourceCount, num(contact.sensorCount, undefined)));
  if (isNum(direct)) return Math.max(0, Math.floor(direct));
  const cs = contact.confirmedSources;
  if (isNum(num(cs, undefined))) return Math.max(0, Math.floor(num(cs, 0)));
  if (Array.isArray(cs)) return cs.length;
  if (Array.isArray(contact.sources)) {
    const confirmed = contact.sources.filter((s) => !(s && typeof s === "object" && s.confirmed === false));
    return confirmed.length;
  }
  if (Array.isArray(contact.sensors)) return contact.sensors.length;
  return 0;
}

/**
 * Уровень классификации контакта: явный classificationLevel ("generic" | "detailed"),
 * иначе по числу подтверждённых источников: <= 1 → "generic", >= 2 → "detailed".
 */
export function resolveFusionClassificationLevel(contact) {
  if (contact && typeof contact === "object") {
    if (contact.orbatKnown === false) return "generic";
    if (contact.orbatKnown === true) return "detailed";
  }
  if (contact && typeof contact === "object" && typeof contact.classificationLevel === "string") {
    const lv = contact.classificationLevel.trim().toLowerCase();
    if (GENERIC_LEVELS.has(lv)) return "generic";
    if (DETAILED_LEVELS.has(lv)) return "detailed";
  }
  return sourceCountOf(contact) >= 2 ? "detailed" : "generic";
}

const CATEGORY_ALIASES = Object.freeze({
  artillery: "artillery", gun: "artillery", howitzer: "artillery", cannon: "artillery", tube_artillery: "artillery",
  towed_artillery: "artillery", mlrs: "artillery", rocket_artillery: "artillery", "артиллерия": "artillery",
  "пушка": "artillery", "гаубица": "artillery", "пушка/артиллерия": "artillery",
  self_propelled_artillery: "self_propelled_artillery", sp_artillery: "self_propelled_artillery", spg: "self_propelled_artillery",
  sp_howitzer: "self_propelled_artillery", "сау": "self_propelled_artillery",
  mortar: "mortar", "миномёт": "mortar", "миномет": "mortar",
  infantry: "infantry", dismounts: "infantry", soldiers: "infantry", "пехота": "infantry",
  mechanized: "mechanized", mech: "mechanized", mechanized_infantry: "mechanized", bmp: "mechanized", ifv: "mechanized",
  "бмп": "mechanized", "механизированные": "mechanized",
  armor: "armor", armour: "armor", tank: "armor", tanks: "armor", mbt: "armor", "танк": "armor", "бронетехника": "armor",
  vehicle: "armor", vehicles: "armor", apc: "armor", btr: "armor", "бтр": "armor", "техника": "armor",
  reconnaissance: "reconnaissance", recon: "reconnaissance", "разведка": "reconnaissance",
  atgm: "atgm", anti_tank: "atgm", antitank: "atgm", "птрк": "atgm",
  air_defense: "air_defense", air_defence: "air_defense", sam: "air_defense", "пво": "air_defense",
  logistics: "logistics", truck: "logistics", supply: "logistics", "тыл": "logistics",
});

const MODEL_CATEGORY_HINTS = [
  [/д-30|д-20|2а65|мста-б|m777|fh70|д-1|гаубиц|пушк/i, "artillery"],
  [/2с1|2с3|2с19|гвоздика|акация|мста-с|caesar|krab|pzh/i, "self_propelled_artillery"],
  [/2с4|2б11|миномет|миномёт|2б9|василек/i, "mortar"],
  [/т-72|т-80|т-90|т-64|leopard|abrams|танк/i, "armor"],
  [/бмп| Bradley|marder|cv90/i, "mechanized"],
  [/бтр|m113|stryker/i, "armor"],
];

function categoryOf(contact) {
  if (typeof contact === "string") {
    const k = CATEGORY_ALIASES[contact.trim().toLowerCase()];
    return k ?? "infantry";
  }
  const c = contact ?? {};
  for (const v of [c.category, c.vehicleClass, c.vehicleType, c.targetType, c.unitClass, c.unitType, c.targetClass, c.equipmentClass, c.kind, c.type]) {
    if (typeof v !== "string") continue;
    const k = CATEGORY_ALIASES[v.trim().toLowerCase()];
    if (k && UNIT_CLASSES[k]) return k;
  }
  const model = modelOf(c);
  if (model) {
    for (const [re, k] of MODEL_CATEGORY_HINTS) if (re.test(model)) return k;
  }
  return "infantry";
}

function modelOf(contact) {
  if (!contact || typeof contact !== "object") return null;
  for (const k of ["model", "modelLabel", "equipmentModel", "designation", "equipmentLabel", "sample", "equipmentName"]) {
    const v = contact[k];
    if (typeof v === "string" && v.trim() !== "") return v.trim();
    if (v && typeof v === "object") {
      const n = v.label ?? v.name ?? v.model ?? v.id;
      if (typeof n === "string" && n.trim() !== "") return n.trim();
    }
  }
  if (typeof contact.equipment === "string" && contact.equipment.trim() !== "") return contact.equipment.trim();
  return null;
}

function affiliationOf(contact, options) {
  const c = contact && typeof contact === "object" ? contact : {};
  const raw = options.affiliation ?? options.side ?? c.affiliation ?? c.side ?? c.identity;
  if (raw === undefined || raw === null || raw === "") return "hostile";
  try { return normalizeAffiliation(raw, "hostile"); } catch { return "hostile"; }
}

function echelonOfContact(contact) {
  if (!contact || typeof contact !== "object") return null;
  let v = contact.echelon ?? contact.echelonLevel ?? contact.unitEchelon;
  if (typeof v === "string" && ["battery", "btry", "coy"].includes(v.trim().toLowerCase())) v = "company";
  if (v === undefined || v === null || v === "" || v === "none") return null;
  return v;
}

function innerOf(svg) {
  const start = svg.indexOf(">") + 1;
  const end = svg.lastIndexOf("</svg>");
  return svg.slice(start, end);
}

function stripTitle(inner) {
  return inner.replace(/<title>[\s\S]*?<\/title>/, "");
}

const GENERIC_LABEL_RU = Object.freeze({
  artillery: "артиллерия",
  self_propelled_artillery: "самоходная артиллерия",
  mortar: "миномёт",
  infantry: "пехота",
  mechanized: "механизированное подразделение",
  armor: "техника",
  reconnaissance: "разведка",
  atgm: "ПТРК",
  air_defense: "ПВО",
  logistics: "тыловое подразделение",
});

/** Прозрачность потерянного контакта («призрак» последней известной позиции). */
export const GHOST_CONTACT_OPACITY = 0.4;

function isGhostContact(c) {
  if (!c || typeof c !== "object") return false;
  const st = typeof c.status === "string" ? c.status.trim().toLowerCase() : "";
  return st === "ghost" || st === "lost" || st === "stale" || c.lost === true || c.isGhost === true || c.lastKnown === true;
}

function ghostOpacityOf(c, options) {
  const v = num(options.ghostOpacity, num(c.opacity, GHOST_CONTACT_OPACITY));
  return Math.round(clamp(v, 0.35, 0.45) * 100) / 100;
}

function stalenessLabelOf(c) {
  if (typeof c.lastSeenLabel === "string" && c.lastSeenLabel !== "") return c.lastSeenLabel;
  const age = num(c.ageSec, num(c.stalenessSec, num(c.lastSeenAgeSec, undefined)));
  if (!isNum(age) || age < 0) return null;
  if (age < 60) return "−" + Math.round(age) + " с";
  if (age < 3600) return "−" + Math.round(age / 60) + " мин";
  return "−" + (Math.round(age / 360) / 10) + " ч";
}

/** Делает контур рамки пунктирным и приглушённым (для потерянного контакта). */
function muteFrames(inner) {
  return inner.replace(/<(\w+)([^>]*class="frame frame-[a-z_]+"[^>]*)\/>/g, (m, tag, attrs) => {
    let a = attrs;
    if (!/stroke-dasharray=/.test(a)) a += ' stroke-dasharray="4,3"';
    if (!/stroke-opacity=/.test(a)) a += ' stroke-opacity="0.7"';
    return "<" + tag + a + "/>";
  });
}

const CLASS_CAPTION_ALIASES = Object.freeze({
  btr: "БТР", apc: "БТР", "бтр": "БТР",
  bmp: "БМП", ifv: "БМП", "бмп": "БМП",
  tank: "танк", tanks: "танк", mbt: "танк", "танк": "танк",
  gun: "пушка", cannon: "пушка", "пушка": "пушка", howitzer: "гаубица", "гаубица": "гаубица",
  artillery: "артиллерия", "артиллерия": "артиллерия",
  infantry: "пехота", "пехота": "пехота",
  mortar: "миномёт", vehicle: "техника", "техника": "техника",
});

const CATEGORY_CAPTION_RU = Object.freeze({
  artillery: "пушка", self_propelled_artillery: "САУ", mortar: "миномёт", infantry: "пехота",
  mechanized: "БМП", armor: "техника", reconnaissance: "разведка", atgm: "ПТРК", air_defense: "ПВО", logistics: "техника",
});

/** Подпись класса цели (БТР, БМП, танк, пушка, пехота) — без модели и без ОШС. */
function classCaptionOf(contact, category) {
  if (contact && typeof contact === "object") {
    if (typeof contact.classLabel === "string" && contact.classLabel.trim() !== "") return contact.classLabel.trim();
    for (const v of [contact.vehicleClass, contact.vehicleType, contact.targetType, contact.category, contact.unitClass, contact.unitType, contact.equipmentClass, contact.kind, contact.type]) {
      if (typeof v !== "string") continue;
      const k = CLASS_CAPTION_ALIASES[v.trim().toLowerCase()];
      if (k) return k;
    }
  }
  return CATEGORY_CAPTION_RU[category] ?? category;
}

function orbatTextOf(c) {
  const parts = [];
  for (const k of ["unitName", "unitLabel", "unit", "orbatUnit", "parentUnit"]) {
    const v = c[k];
    if (typeof v === "string" && v.trim() !== "") { parts.push(v.trim()); break; }
    if (typeof v === "number") { parts.push(String(v)); break; }
  }
  for (const k of ["unitNumber", "echelonNumber", "number"]) {
    const v = c[k];
    if ((typeof v === "string" && v.trim() !== "") || typeof v === "number") { parts.push("№ " + String(v).trim()); break; }
  }
  for (const k of ["callsign", "callSign", "call_sign"]) {
    const v = c[k];
    if (typeof v === "string" && v.trim() !== "") { parts.push("«" + v.trim() + "»"); break; }
  }
  return parts.length ? parts.join(" ") : null;
}

/**
 * Знак контакта по уровню слияния сенсоров.
 * generic (1 источник): рамка принадлежности + базовый значок рода, без эшелона и без модели.
 * detailed (2–3+ источника): эшелон, подпись образца и бейдж числа подтверждённых сенсоров.
 * options: { size = 64, affiliation | side, showBadge = true }.
 */
export function renderFusedContactSymbolSvg(contact, options = {}) {
  options = options ?? {};
  const size = num(options.size, 64);
  if (!(size > 0)) throw new RangeError("size must be a positive number");
  const level = resolveFusionClassificationLevel(contact);
  const category = categoryOf(contact);
  const aff = affiliationOf(contact, options);
  const count = sourceCountOf(contact);
  const c = contact && typeof contact === "object" ? contact : {};
  const ghost = isGhostContact(c);
  const ghostOpacity = ghost ? ghostOpacityOf(c, options) : 1;
  const stale = ghost ? stalenessLabelOf(c) : null;
  const ghostAttrs = ghost
    ? ' data-status="ghost" data-ghost="true" data-opacity="' + fmt(ghostOpacity) + '"'
    : (typeof c.status === "string" && c.status !== "" ? ' data-status="' + escapeXml(c.status) + '"' : "");
  const idAttr = c.id !== undefined && c.id !== null ? ' data-contact-id="' + escapeXml(String(c.id)) + '"' : "";
  const orbatAttr = ' data-orbat-known="' + (level === "detailed" ? "true" : "false") + '"';

  const openGhost = (extraTop) => ghost
    ? '<g class="fused-ghost" opacity="' + fmt(ghostOpacity) + '" data-outline="dashed">'
    : "";
  const staleText = (x, y) => stale
    ? '<text class="fused-staleness-label" x="' + fmt(x) + '" y="' + fmt(y) + '" text-anchor="middle" font-family="sans-serif" font-size="9" fill="#4B5563">'
      + escapeXml(stale) + "</text>"
    : "";

  if (level === "generic") {
    const caption = classCaptionOf(c, category);
    const base = renderUnitSvg({ unitClass: category }, { affiliation: aff, size: 64, label: caption });
    let inner = stripTitle(innerOf(base));
    if (ghost) inner = muteFrames(inner);
    const vbH = 80 + (stale ? 12 : 0);
    const out = [];
    out.push('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 ' + vbH + '" width="' + fmt(size) + '" height="' + fmt((size * vbH) / 64)
      + '" role="img" class="fused-contact fused-generic' + (ghost ? " fused-ghost-contact" : "") + '" data-classification-level="generic" data-category="' + escapeXml(category)
      + '" data-affiliation="' + escapeXml(aff) + '" data-source-count="' + count + '"' + orbatAttr + ghostAttrs + idAttr + ">");
    out.push("<title>" + escapeXml("Контакт: " + caption + (ghost ? " (последняя известная позиция)" : " (класс цели, ОШС не установлена)")) + "</title>");
    out.push(openGhost());
    out.push('<g class="fused-base">' + inner + "</g>");
    out.push('<text class="fused-class-label" x="32" y="75" text-anchor="middle" font-family="sans-serif" font-size="11" font-weight="bold" fill="#111111">'
      + escapeXml(caption) + "</text>");
    if (stale) out.push(staleText(32, 88));
    if (ghost) out.push("</g>");
    out.push("</svg>");
    return out.join("");
  }

  const echelon = echelonOfContact(c);
  let echKey = null;
  const unitRef = { unitClass: category };
  if (echelon !== null) unitRef.echelon = echelon;
  if (c.isHq === true || c.hq === true) unitRef.isHq = true;
  let base;
  try {
    base = renderUnitSvg(unitRef, { affiliation: aff, size: 64 });
  } catch {
    base = renderUnitSvg({ unitClass: category }, { affiliation: aff, size: 64 });
  }
  const m = /data-sidc="(\d{20})"/.exec(base);
  if (echelon !== null) {
    const cls = /class="echelon echelon-([a-z_]+)"/.exec(base);
    echKey = cls ? cls[1] : null;
  }
  let inner = stripTitle(innerOf(base));
  if (ghost) inner = muteFrames(inner);
  const model = modelOf(c);
  const orbat = orbatTextOf(c);
  let vbH = 64;
  let modelY = 0;
  let orbatY = 0;
  if (model) { modelY = vbH + 11; vbH += 16; }
  if (orbat) { orbatY = vbH + 10; vbH += 14; }
  let staleY = 0;
  if (stale) { staleY = vbH + 9; vbH += 12; }
  const vbW = 96;
  const out = [];
  out.push('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + vbW + " " + vbH + '" width="' + fmt((size * vbW) / 64)
    + '" height="' + fmt((size * vbH) / 64) + '" role="img" class="fused-contact fused-detailed' + (ghost ? " fused-ghost-contact" : "") + '" data-classification-level="detailed"'
    + ' data-category="' + escapeXml(category) + '" data-affiliation="' + escapeXml(aff) + '" data-source-count="' + count + '"'
    + (echKey ? ' data-echelon="' + escapeXml(echKey) + '"' : "") + (m ? ' data-sidc="' + m[1] + '"' : "") + orbatAttr + ghostAttrs + idAttr + ">");
  out.push("<title>" + escapeXml("Уточнённый контакт" + (model ? ": " + model : "") + (orbat ? " " + orbat : "")
    + " (" + count + " источн.)" + (ghost ? ", последняя известная позиция" : "")) + "</title>");
  out.push(openGhost());
  out.push('<g class="fused-base" transform="translate(16 0)">' + inner + "</g>");
  if (model) {
    out.push('<text class="fused-model-label" x="48" y="' + fmt(modelY) + '" text-anchor="middle" font-family="sans-serif" font-size="11" font-weight="bold" fill="#111111">'
      + escapeXml(model) + "</text>");
  }
  if (orbat) {
    out.push('<text class="fused-orbat-label" x="48" y="' + fmt(orbatY) + '" text-anchor="middle" font-family="sans-serif" font-size="10" fill="#111111">'
      + escapeXml(orbat) + "</text>");
  }
  if (stale) out.push(staleText(48, staleY));
  if (options.showBadge !== false) {
    const bx = 84;
    const by = 12;
    out.push('<g class="fused-sensor-badge" data-confirmed-sources="' + count + '">');
    out.push('<circle cx="' + bx + '" cy="' + by + '" r="9" fill="#FFFFFF" stroke="#1F2937" stroke-width="1.6"/>');
    out.push('<text x="' + bx + '" y="' + (by + 3.8) + '" text-anchor="middle" font-family="sans-serif" font-size="10" font-weight="bold" fill="#1F2937">'
      + escapeXml(String(count)) + "</text>");
    out.push("</g>");
  }
  if (ghost) out.push("</g>");
  out.push("</svg>");
  return out.join("");
}

/**
 * Совместная отрисовка нескольких контактов на карте. Каждый контакт рисуется независимо
 * в своей позиции (в т.ч. «призрак» последней известной позиции рядом с новым активным контактом
 * того же типа техники): автоматического слияния одинаковых типов нет.
 * contacts: массив контактов с позицией { x, y } | lastKnownPosition | position.
 * options: { project, pxPerMeter, size = 48, width, height, padding = 8 }.
 */
export function renderFusedContactsSvg(contacts, options = {}) {
  options = options ?? {};
  const list = Array.isArray(contacts) ? contacts : (contacts && Array.isArray(contacts.contacts) ? contacts.contacts : []);
  const proj = makeProjector(options);
  const size = num(options.size, 48);
  const pad = num(options.padding, 8);
  const items = [];
  list.forEach((c, i) => {
    if (!c || typeof c !== "object") return;
    const ghost = isGhostContact(c);
    const posRaw = ghost
      ? (c.lastKnownPosition ?? c.position ?? c.lastSeen ?? c)
      : (c.position ?? c.lastKnownPosition ?? c);
    const p = proj.projectPoint(posRaw) ?? { x: pad + i * (size + 8) + size / 2, y: pad + size / 2 };
    const svg = renderFusedContactSymbolSvg(c, options);
    const vb = /viewBox="0 0 ([0-9.]+) ([0-9.]+)"/.exec(svg);
    const vbW = vb ? Number(vb[1]) : 64;
    const vbH = vb ? Number(vb[2]) : 64;
    const w = (size * vbW) / 64;
    const h = (size * vbH) / 64;
    // Центр рамки знака (точка 32,32 во внутренней системе 64) совмещается с позицией контакта.
    const scale = size / 64;
    const frameCx = (vbW > 64 ? 16 : 0) + 32;
    items.push({ c, i, ghost, p, svg, w, h, x: p.x - frameCx * scale, y: p.y - 32 * scale });
  });
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const it of items) {
    minX = Math.min(minX, it.x);
    minY = Math.min(minY, it.y);
    maxX = Math.max(maxX, it.x + it.w);
    maxY = Math.max(maxY, it.y + it.h);
  }
  if (!Number.isFinite(minX)) { minX = 0; minY = 0; maxX = 100; maxY = 100; }
  const vbX = minX - pad;
  const vbY = minY - pad;
  const vbW = Math.max(1, maxX - minX + pad * 2);
  const vbH = Math.max(1, maxY - minY + pad * 2);
  const out = [];
  out.push('<svg xmlns="http://www.w3.org/2000/svg" viewBox="' + fmt(vbX) + " " + fmt(vbY) + " " + fmt(vbW) + " " + fmt(vbH)
    + '" width="' + fmt(num(options.width, vbW)) + '" height="' + fmt(num(options.height, vbH))
    + '" role="img" class="fused-contacts" data-contact-count="' + items.length + '" data-contract-version="' + SENSOR_VIZ_CONTRACT_VERSION + '">');
  out.push("<title>" + escapeXml(options.title ?? "Контакты слияния сенсоров") + "</title>");
  // «Призраки» рисуются первыми (под активными), но остаются отдельными элементами.
  const ordered = items.filter((it) => it.ghost).concat(items.filter((it) => !it.ghost));
  for (const it of ordered) {
    const id = it.c.id !== undefined && it.c.id !== null ? String(it.c.id) : "contact-" + (it.i + 1);
    const inner = innerOf(it.svg);
    const rootAttrs = it.svg.slice(0, it.svg.indexOf(">"));
    const cls = /data-classification-level="([a-z]+)"/.exec(rootAttrs);
    out.push('<g class="fused-contact-placement' + (it.ghost ? " fused-contact-ghost" : " fused-contact-active") + '" data-contact-id="' + escapeXml(id)
      + '" data-index="' + it.i + '" data-status="' + (it.ghost ? "ghost" : "active") + '"' + (cls ? ' data-classification-level="' + cls[1] + '"' : "")
      + ' data-x="' + fmt(it.p.x) + '" data-y="' + fmt(it.p.y) + '" transform="translate(' + fmt(it.x) + " " + fmt(it.y) + ") scale(" + fmt(size / 64) + ')">'
      + inner + "</g>");
  }
  out.push("</svg>");
  return out.join("");
}

export const FUSION_ECHELON_CODES = ECHELON_CODES;
