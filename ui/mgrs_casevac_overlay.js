// ui/mgrs_casevac_overlay.js — оверлей челночной медицинской эвакуации (CASEVAC) на 2D Canvas
// поверх нативных координат MGRS/UTM. Стабпункт (Role 1), эвакуационная медмашина со статусом рейса,
// активный челночный маршрут (пунктир, стрелки направления, ETA). Без DOM-зависимостей, детерминированно.

import { latLonToUtm, utmToLatLon, mgrsToUtm } from "../src/mgrs.js";

export const CASEVAC_OVERLAY_CONTRACT_VERSION = "1.0.0";

const FRIENDLY_FILL = "rgba(128, 224, 255, 0.92)";
const FRIENDLY_STROKE = "#0055CC";
const FRIENDLY_LINE = "#80E0FF";
const HALO = "rgba(6, 12, 20, 0.85)";
const CROSS_RED = "#D32029";
const CROSS_WHITE = "#FFFFFF";
const ROUTE_COLOR = "#56D4FF";
const ROUTE_HALO = "rgba(6, 12, 20, 0.7)";
const PICKUP_COLOR = "#FFFFFF";
const LABEL_TEXT = "#EAF8FF";
const PILL_BG = "rgba(8, 18, 30, 0.9)";

const HOSTILE_STROKE_RF = "#C62828";

export const MEDEVAC_STATUS_RU = Object.freeze({
  idle: "Ожидание",
  waiting: "Ожидание",
  idle_at_stab: "Ожидание",
  standby: "Ожидание",
  en_route: "В пути к отряду",
  to_casualty: "В пути к отряду",
  outbound: "В пути к отряду",
  dispatching: "В пути к отряду",
  en_route_to_pickup: "В пути к отряду",
  loading: "Погрузка",
  evacuating: "Эвакуация",
  transporting: "Эвакуация",
  to_stab: "Эвакуация",
  returning_with_wounded: "Эвакуация",
  en_route_to_stab: "Эвакуация",
  unloading: "Эвакуация",
  returning: "Возврат",
  return: "Возврат",
  rtb: "Возврат",
  immobilized: "Обездвижена",
  destroyed: "Уничтожена",
});

const KNOWN_RU = ["Ожидание", "В пути к отряду", "Погрузка", "Эвакуация", "Возврат", "Обездвижена", "Уничтожена"];

/** Русская подпись статуса рейса медмашины. */
export function medevacStatusLabelRu(status) {
  if (status === undefined || status === null) return "Ожидание";
  const raw = String(status).trim();
  if (!raw) return "Ожидание";
  const hit = KNOWN_RU.find((s) => s.toLowerCase() === raw.toLowerCase());
  if (hit) return hit;
  const key = raw.toLowerCase().replace(/[\s-]+/g, "_");
  if (MEDEVAC_STATUS_RU[key]) return MEDEVAC_STATUS_RU[key];
  if (/[\u0400-\u04FF]/.test(raw)) return raw;
  return raw;
}

// ---------------------------------------------------------------------------
// Координаты и проекция
// ---------------------------------------------------------------------------

function isNum(n) { return typeof n === "number" && Number.isFinite(n); }

function validZone(z) { return Number.isInteger(z) && z >= 1 && z <= 60; }

function hemOf(h) {
  if (typeof h !== "string") return null;
  const v = h.toUpperCase();
  return v === "N" || v === "S" ? v : null;
}

function hemFromLat(lat) { return isNum(lat) ? (lat < 0 ? "S" : "N") : null; }

function viewCenterLat(view) {
  if (isNum(view?.centerLat)) return view.centerLat;
  if (isNum(view?.center?.lat)) return view.center.lat;
  return null;
}

/**
 * Полушарие UTM: полушарие точки -> полушарие параметров/вида -> известная широта точки -> центр вида.
 * src/mgrs.js не задаёт полушарие по умолчанию для ввода только с зоной (требует N или S),
 * поэтому при неизвестном полушарии возвращается null, и точка считается плоской метрической.
 */
export function resolveOverlayHemisphere(p, view = null, opts = {}) {
  return hemOf(p?.hemisphere)
    ?? hemOf(opts?.hemisphere)
    ?? hemOf(view?.hemisphere)
    ?? hemFromLat(p?.lat)
    ?? hemFromLat(p?.latitude)
    ?? hemFromLat(viewCenterLat(view));
}

/** Зона UTM вида или null, если зона не задана и не выводится из центра вида. */
function utmZoneForView(view, opts) {
  const z = opts?.utmZone ?? view?.utmZone ?? view?.zone;
  if (validZone(z)) {
    return { zone: z, hemisphere: resolveOverlayHemisphere(null, view, opts) };
  }
  if (view && isNum(view.centerLat) && isNum(view.centerLon)) {
    try {
      const u = latLonToUtm(view.centerLat, view.centerLon);
      return { zone: u.zone, hemisphere: u.hemisphere ?? null };
    } catch { /* ниже */ }
  }
  // Зона неизвестна: не подставляем зону какого-либо района; easting/northing без зоны
  // остаются метрическими без географической привязки.
  return { zone: null, hemisphere: resolveOverlayHemisphere(null, view, opts) };
}

/**
 * Нормализует позицию в { lat, lon, e, n, local }.
 * Поддерживает строку MGRS, { lat, lon }, { eastingM|easting, northingM|northing }, { utm }, { pos }, { position },
 * локальные метры { x, y } / { frame: "local" }.
 */
export function normalizeOverlayPosition(p, view = null, opts = {}) {
  if (p === undefined || p === null) return null;
  try {
    if (typeof p === "string") {
      const u = mgrsToUtm(p);
      const hemisphere = resolveOverlayHemisphere(u, view, opts);
      const ll = utmToLatLon(u.zone, hemisphere, u.eastingM, u.northingM);
      return { lat: ll.lat, lon: ll.lon, e: u.eastingM, n: u.northingM, zone: u.zone, hemisphere, local: false };
    }
    if (Array.isArray(p) && p.length >= 2 && isNum(p[0]) && isNum(p[1])) {
      return normalizeOverlayPosition({ easting: p[0], northing: p[1] }, view, opts);
    }
    if (typeof p !== "object") return null;
    if (isNum(p.lat) && isNum(p.lon)) {
      let e = null; let n = null; let zone; let hemisphere = hemFromLat(p.lat);
      try { const u = latLonToUtm(p.lat, p.lon); e = u.eastingM; n = u.northingM; zone = u.zone; hemisphere = u.hemisphere; } catch { /* вне UTM */ }
      return { lat: p.lat, lon: p.lon, e, n, zone, hemisphere, local: false };
    }
    if (p.utm && typeof p.utm === "object") {
      let inner = p.utm;
      if (inner !== p && !Array.isArray(inner) && hemOf(inner.hemisphere) === null) {
        const outerHem = hemOf(p.hemisphere);
        if (outerHem) inner = { ...inner, hemisphere: outerHem };
        else {
          const outerLat = isNum(p.lat) ? p.lat : p.latitude;
          if (isNum(outerLat) && !isNum(inner.lat) && !isNum(inner.latitude)) inner = { ...inner, latitude: outerLat };
        }
      }
      return normalizeOverlayPosition(inner, view, opts);
    }
    const eRaw = isNum(p.eastingM) ? p.eastingM : (isNum(p.easting) ? p.easting : null);
    const nRaw = isNum(p.northingM) ? p.northingM : (isNum(p.northing) ? p.northing : null);
    if (eRaw !== null && nRaw !== null) {
      const ref = utmZoneForView(view, opts);
      const zone = validZone(p.zone) ? p.zone : (ref ? ref.zone : null);
      const hemisphere = resolveOverlayHemisphere(p, view, opts);
      // Без зоны или полушария координаты остаются плоскими метрами, как в локальном пути.
      if (!validZone(zone) || !hemisphere) {
        return { lat: null, lon: null, e: eRaw, n: nRaw, zone: validZone(zone) ? zone : null, hemisphere: hemisphere ?? null, local: true };
      }
      let lat = null; let lon = null;
      if (zone !== null) {
        try { const ll = utmToLatLon(zone, hemisphere, eRaw, nRaw); lat = ll.lat; lon = ll.lon; } catch { /* пропуск */ }
      }
      return { lat, lon, e: eRaw, n: nRaw, zone, hemisphere, local: false };
    }
    if (typeof p.mgrs === "string") return normalizeOverlayPosition(p.mgrs, view, opts);
    if (isNum(p.x) && isNum(p.y)) {
      const local = p.frame === "local" || (Math.abs(p.x) < 100000 && Math.abs(p.y) < 100000);
      if (!local) return normalizeOverlayPosition({ easting: p.x, northing: p.y, zone: p.zone, hemisphere: p.hemisphere, latitude: p.latitude }, view, opts);
      const origin = opts?.localOrigin ?? view?.localOrigin ?? null;
      if (origin) {
        const o = normalizeOverlayPosition(origin, view, opts);
        if (o && isNum(o.e) && isNum(o.n)) {
          return normalizeOverlayPosition({ easting: o.e + p.x, northing: o.n + p.y, zone: o.zone, hemisphere: o.hemisphere }, view, opts);
        }
      }
      return { lat: null, lon: null, e: p.x, n: p.y, local: true };
    }
    for (const k of ["pos", "position", "location", "center"]) {
      if (p[k] && p[k] !== p) {
        const outerHem = hemOf(p.hemisphere);
        const nested = p[k];
        const hasMetric = typeof nested === "object" && (
          (isNum(nested.eastingM) || isNum(nested.easting) || Array.isArray(nested)) &&
          (isNum(nested.northingM) || isNum(nested.northing) || Array.isArray(nested))
        );
        let target = nested;
        if (outerHem && hasMetric) {
          if (Array.isArray(nested)) target = { easting: nested[0], northing: nested[1], hemisphere: outerHem };
          else if (!hemOf(nested.hemisphere)) target = { ...nested, hemisphere: outerHem };
        }
        const r = normalizeOverlayPosition(target, view, opts);
        if (r) return r;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function projectionMode(view, opts) {
  const hint = String(opts?.projection ?? view?.projection ?? view?.worldSpace ?? "").toLowerCase();
  if (hint === "utm" || hint === "mgrs" || hint === "metric") return "utm";
  if (hint === "latlon" || hint === "geo") return "latlon";
  if (view && isNum(view.centerLat) && isNum(view.centerLon)) return "latlon";
  return "utm";
}

/** Проецирует нормализованную позицию на экран. */
export function projectOverlayPoint(norm, view, opts = {}) {
  if (!norm || !view || typeof view.worldToScreen !== "function") return null;
  const mode = projectionMode(view, opts);
  let s = null;
  try {
    if (mode === "latlon") {
      if (isNum(norm.lat) && isNum(norm.lon)) s = view.worldToScreen(norm.lat, norm.lon);
      else if (isNum(norm.e) && isNum(norm.n)) s = view.worldToScreen({ eastingM: norm.e, northingM: norm.n, zone: norm.zone ?? null, hemisphere: norm.hemisphere ?? null });
    } else if (isNum(norm.e) && isNum(norm.n)) {
      s = view.worldToScreen(norm.e, norm.n);
    } else if (isNum(norm.lat) && isNum(norm.lon)) {
      s = view.worldToScreen(norm.lat, norm.lon);
    }
  } catch {
    s = null;
  }
  if (!s || !isNum(s.x) || !isNum(s.y)) return null;
  return { x: s.x, y: s.y };
}

export function projectWorld(p, view, opts = {}) {
  return projectOverlayPoint(normalizeOverlayPosition(p, view, opts), view, opts);
}

/** Масштаб: пикселей на метр. */
export function pixelsPerMeter(view, opts = {}) {
  if (view && isNum(view.metersPerPixel) && view.metersPerPixel > 0) return 1 / view.metersPerPixel;
  if (view && isNum(view.pixelsPerMeter) && view.pixelsPerMeter > 0) return view.pixelsPerMeter;
  return 1;
}

// ---------------------------------------------------------------------------
// Извлечение сущностей CASEVAC
// ---------------------------------------------------------------------------

function asArray(v) { return Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []; }

function stabPointsOf(st) {
  if (!st || typeof st !== "object") return [];
  if (Array.isArray(st)) return asArray(st);
  const out = [];
  for (const k of ["stabPoints", "stabilizationPoints", "stab_points", "role1"]) {
    if (Array.isArray(st[k])) out.push(...asArray(st[k]));
    else if (st[k] && typeof st[k] === "object") out.push(st[k]);
  }
  if (!out.length && st.stabPoint && typeof st.stabPoint === "object") out.push(st.stabPoint);
  return out;
}

function vehiclesOf(st) {
  if (!st || typeof st !== "object") return [];
  const out = [];
  for (const k of ["vehicles", "medevacVehicles", "medevac", "ambulances"]) {
    if (Array.isArray(st[k])) out.push(...asArray(st[k]));
    else if (st[k] && typeof st[k] === "object") out.push(st[k]);
  }
  if (!out.length && st.vehicle && typeof st.vehicle === "object") out.push(st.vehicle);
  return out;
}

function posOf(item) {
  if (!item) return null;
  for (const k of ["pos", "position", "location", "mgrs", "center"]) {
    if (item[k] !== undefined && item[k] !== null) return item[k];
  }
  if (isNum(item.lat) || isNum(item.eastingM) || isNum(item.easting) || isNum(item.x) || item.utm) return item;
  return null;
}

function deliveredCountFor(st, sp, stabCount) {
  if (isNum(sp?.deliveredCount)) return sp.deliveredCount;
  if (isNum(sp?.admittedCount)) return sp.admittedCount;
  if (Array.isArray(sp?.admitted)) return sp.admitted.length;
  if (Array.isArray(sp?.delivered)) return sp.delivered.length;
  const delivered = Array.isArray(st?.delivered) ? st.delivered : null;
  if (delivered) {
    const tagged = delivered.filter((d) => d && typeof d === "object" && d.stabPointId !== undefined && d.stabPointId !== null);
    if (tagged.length && sp?.id !== undefined) return tagged.filter((d) => d.stabPointId === sp.id).length;
    if (stabCount <= 1) return delivered.length;
  }
  if (isNum(st?.deliveredCount) && stabCount <= 1) return st.deliveredCount;
  return 0;
}

function pickupPointsOf(st) {
  const out = [];
  const seen = new Set();
  const push = (pos, id, item) => {
    if (pos === undefined || pos === null) return;
    const key = JSON.stringify(pos);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ pos, id: id ?? null, item });
  };
  if (!st || typeof st !== "object") return out;
  for (const k of ["pickupPoints", "pickups", "casualtyPoints", "woundedPoints"]) {
    for (const p of asArray(st[k])) push(posOf(p), p.id ?? p.requestId ?? null, p);
  }
  for (const k of ["queue", "requests", "inProgress"]) {
    for (const q of asArray(st[k])) {
      if (q.status === "completed" || q.status === "delivered" || q.status === "cancelled") continue;
      push(q.pickupPos ?? q.pickup ?? null, q.requestId ?? q.id ?? null, q);
    }
  }
  for (const v of vehiclesOf(st)) {
    const a = v.assignment;
    if (a && typeof a === "object") push(a.pickupPos ?? a.pickup ?? null, a.requestIds?.[0] ?? v.id ?? null, a);
    if (v.route && typeof v.route === "object" && v.route.kind === "to_pickup") push(v.route.to ?? null, v.id ?? null, v.route);
  }
  return out;
}

function etaMinutesOf(v, st) {
  for (const src of [v, v?.route, st]) {
    if (!src || typeof src !== "object") continue;
    for (const k of ["etaMin", "etaMinutes", "eta"]) {
      if (isNum(src[k]) && src[k] >= 0) return src[k];
    }
  }
  if (isNum(v?.stageRemainingMin) && v.stageRemainingMin > 0) return v.stageRemainingMin;
  if (v?.route && isNum(v.route.remainingMin) && v.route.remainingMin > 0) return v.route.remainingMin;
  return null;
}

function formatEta(min) {
  const m = Math.max(0, min);
  const rounded = m >= 10 ? Math.round(m) : Math.round(m * 10) / 10;
  return "ETA ~" + String(rounded).replace(".", ",") + " мин";
}

function routePointsFor(v, st, view, opts) {
  const pts = [];
  const add = (p) => {
    const s = projectWorld(p, view, opts);
    if (!s) return;
    const last = pts[pts.length - 1];
    if (last && Math.hypot(last.x - s.x, last.y - s.y) < 0.5) return;
    pts.push(s);
  };
  const r = v?.route;
  if (Array.isArray(r)) { r.forEach(add); return pts; }
  if (r && typeof r === "object") {
    const wp = r.waypoints ?? r.points ?? r.path;
    if (Array.isArray(wp) && wp.length >= 2) { wp.forEach(add); return pts; }
  }
  if (Array.isArray(v?.routePoints) && v.routePoints.length >= 2) { v.routePoints.forEach(add); return pts; }
  const stabList = stabPointsOf(st);
  const stabId = v?.targetStabPointId ?? v?.homeStabPointId ?? null;
  const stab = (stabId !== null && stabList.find((s) => s.id === stabId)) || stabList[0] || null;
  const pickup = v?.assignment?.pickupPos ?? (r && typeof r === "object" && r.kind === "to_pickup" ? r.to : null) ?? null;
  if (stab) add(posOf(stab));
  add(posOf(v));
  if (pickup) add(pickup);
  else if (r && typeof r === "object" && r.to && r.kind !== "to_stab") add(r.to);
  if (pts.length < 2 && r && typeof r === "object" && r.from && r.to) {
    pts.length = 0;
    add(r.from); add(r.to);
  }
  return pts;
}

function vehicleIsActive(v) {
  const stage = String(v?.stage ?? v?.status ?? v?.tripStatus ?? "").toLowerCase();
  if (["destroyed", "immobilized"].includes(stage)) return false;
  if (v?.route) return true;
  if (Array.isArray(v?.routePoints) && v.routePoints.length >= 2) return true;
  return ["en_route", "en_route_to_pickup", "en_route_to_stab", "loading", "evacuating", "transporting", "returning", "outbound", "to_casualty", "to_stab"].includes(stage);
}

// ---------------------------------------------------------------------------
// Примитивы рисования
// ---------------------------------------------------------------------------

function safeCall(ctx, name, ...args) {
  if (ctx && typeof ctx[name] === "function") return ctx[name](...args);
  return undefined;
}

function setDash(ctx, d) { safeCall(ctx, "setLineDash", d); }

function haloText(ctx, text, x, y, fill, font, align = "center", baseline = "middle") {
  ctx.font = font;
  ctx.textAlign = align;
  ctx.textBaseline = baseline;
  if (typeof ctx.strokeText === "function") {
    ctx.lineWidth = 3;
    ctx.strokeStyle = HALO;
    setDash(ctx, []);
    ctx.strokeText(text, x, y);
  }
  ctx.fillStyle = fill;
  ctx.fillText(text, x, y);
}

function textWidth(ctx, text, font) {
  ctx.font = font;
  if (typeof ctx.measureText === "function") {
    const m = ctx.measureText(text);
    if (m && isNum(m.width)) return m.width;
  }
  return String(text).length * 6.2;
}

function roundRectPath(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  if (typeof ctx.quadraticCurveTo === "function") ctx.quadraticCurveTo(x + w, y, x + w, y + rr); else ctx.lineTo(x + w, y + rr);
  ctx.lineTo(x + w, y + h - rr);
  if (typeof ctx.quadraticCurveTo === "function") ctx.quadraticCurveTo(x + w, y + h, x + w - rr, y + h); else ctx.lineTo(x + w, y + h);
  ctx.lineTo(x + rr, y + h);
  if (typeof ctx.quadraticCurveTo === "function") ctx.quadraticCurveTo(x, y + h, x, y + h - rr); else ctx.lineTo(x, y + h);
  ctx.lineTo(x, y + rr);
  if (typeof ctx.quadraticCurveTo === "function") ctx.quadraticCurveTo(x, y, x + rr, y); else ctx.lineTo(x, y);
  ctx.closePath();
}

function pill(ctx, text, cx, cy, color, font = "600 11px sans-serif") {
  const w = textWidth(ctx, text, font) + 12;
  const h = 16;
  roundRectPath(ctx, cx - w / 2, cy - h / 2, w, h, 5);
  ctx.fillStyle = PILL_BG;
  ctx.fill();
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = color;
  setDash(ctx, []);
  ctx.stroke();
  haloText(ctx, text, cx, cy + 0.5, color, font);
  return { w, h };
}

function medicalCross(ctx, cx, cy, size, withWhiteBg = true) {
  const a = size; // половина длины плеча
  const t = size * 0.36; // половина толщины
  if (withWhiteBg) {
    ctx.fillStyle = CROSS_WHITE;
    ctx.fillRect(cx - a - 1.5, cy - a - 1.5, 2 * a + 3, 2 * a + 3);
  }
  ctx.fillStyle = CROSS_RED;
  ctx.fillRect(cx - t, cy - a, 2 * t, 2 * a);
  ctx.fillRect(cx - a, cy - t, 2 * a, 2 * t);
}

function sideStroke(item, opts) {
  const side = String(item?.side ?? opts?.side ?? "zsu").toLowerCase();
  return side === "rf" ? HOSTILE_STROKE_RF : FRIENDLY_STROKE;
}

function sideFill(item, opts) {
  const side = String(item?.side ?? opts?.side ?? "zsu").toLowerCase();
  return side === "rf" ? "rgba(255, 128, 128, 0.9)" : FRIENDLY_FILL;
}

function drawStabPoint(ctx, s, sp, delivered, opts) {
  const w = opts.symbolWidthPx ?? 40;
  const h = opts.symbolHeightPx ?? 26;
  const x = s.x - w / 2;
  const y = s.y - h / 2;
  setDash(ctx, []);
  // тёмная подложка-ореол для читаемости на спутнике
  ctx.lineWidth = 5;
  ctx.strokeStyle = HALO;
  ctx.strokeRect(x, y, w, h);
  ctx.fillStyle = sideFill(sp, opts);
  ctx.fillRect(x, y, w, h);
  ctx.lineWidth = 2;
  ctx.strokeStyle = sideStroke(sp, opts);
  ctx.strokeRect(x, y, w, h);
  medicalCross(ctx, s.x, s.y, Math.min(h * 0.34, 9), true);
  const label = typeof sp.name === "string" && /стабпункт/i.test(sp.name) ? "Стабпункт" : (opts.stabLabel ?? "Стабпункт");
  haloText(ctx, label, s.x, y - 9, LABEL_TEXT, "700 12px sans-serif");
  if (opts.showDelivered !== false) {
    pill(ctx, "Доставлено: " + delivered, s.x, y + h + 11, FRIENDLY_LINE, "600 11px sans-serif");
  }
}

function drawMedevacVehicle(ctx, s, v, opts) {
  const w = opts.vehicleWidthPx ?? 34;
  const h = opts.vehicleHeightPx ?? 22;
  const x = s.x - w / 2;
  const y = s.y - h / 2;
  setDash(ctx, []);
  ctx.lineWidth = 5;
  ctx.strokeStyle = HALO;
  ctx.strokeRect(x, y, w, h);
  ctx.fillStyle = sideFill(v, opts);
  ctx.fillRect(x, y, w, h);
  ctx.lineWidth = 2;
  ctx.strokeStyle = sideStroke(v, opts);
  ctx.strokeRect(x, y, w, h);
  medicalCross(ctx, s.x, s.y, Math.min(h * 0.34, 7.5), true);
  // признак подвижности под рамкой: колёсная — кружки, гусеничная — полоса-овал
  const tracked = String(v.mobilityClass ?? v.mobility ?? "").toLowerCase() === "tracked";
  ctx.lineWidth = 1.6;
  ctx.strokeStyle = sideStroke(v, opts);
  if (tracked) {
    ctx.beginPath();
    ctx.moveTo(x + 3, y + h + 4);
    ctx.lineTo(x + w - 3, y + h + 4);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(x + 3, y + h + 4, 2.2, Math.PI / 2, Math.PI * 1.5);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(x + w - 3, y + h + 4, 2.2, -Math.PI / 2, Math.PI / 2);
    ctx.stroke();
  } else {
    for (const fx of [0.25, 0.75]) {
      ctx.beginPath();
      ctx.arc(x + w * fx, y + h + 4, 2.6, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
  const status = medevacStatusLabelRu(v.stage ?? v.status ?? v.tripStatus ?? v.statusRu);
  const onboard = Array.isArray(v.onboard) ? v.onboard.length : (isNum(v.onboard) ? v.onboard : 0);
  const text = onboard > 0 ? status + " · " + onboard : status;
  if (opts.hideStatusPill !== true) pill(ctx, text, s.x, y - 12, "#FFFFFF", "600 11px sans-serif");
  return status;
}

function drawPickup(ctx, s) {
  setDash(ctx, []);
  ctx.lineWidth = 4;
  ctx.strokeStyle = HALO;
  ctx.beginPath();
  ctx.arc(s.x, s.y, 7, 0, Math.PI * 2);
  ctx.stroke();
  ctx.lineWidth = 2;
  ctx.strokeStyle = PICKUP_COLOR;
  ctx.beginPath();
  ctx.arc(s.x, s.y, 7, 0, Math.PI * 2);
  ctx.stroke();
  medicalCross(ctx, s.x, s.y, 4, false);
  haloText(ctx, "Раненые", s.x, s.y + 17, LABEL_TEXT, "600 10px sans-serif");
}

function arrowHead(ctx, x, y, angle, size, color) {
  ctx.save();
  setDash(ctx, []);
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x - size * Math.cos(angle - 0.42), y - size * Math.sin(angle - 0.42));
  ctx.lineTo(x - size * Math.cos(angle + 0.42), y - size * Math.sin(angle + 0.42));
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();
}

function drawRoute(ctx, pts, etaMin, opts) {
  if (pts.length < 2) return;
  ctx.save();
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  // ореол
  setDash(ctx, []);
  ctx.beginPath();
  pts.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
  ctx.lineWidth = 5.5;
  ctx.strokeStyle = ROUTE_HALO;
  ctx.stroke();
  // пунктир медэвакуации
  ctx.beginPath();
  pts.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
  setDash(ctx, opts.routeDash ?? [9, 6]);
  ctx.lineWidth = 2.4;
  ctx.strokeStyle = ROUTE_COLOR;
  ctx.stroke();
  setDash(ctx, []);
  // стрелки направления на каждом сегменте
  let longest = { len: -1, mid: null };
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i]; const b = pts[i + 1];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 14) continue;
    const ang = Math.atan2(b.y - a.y, b.x - a.x);
    const t = len > 60 ? 0.62 : 0.7;
    arrowHead(ctx, a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, ang, 9, ROUTE_COLOR);
    if (len > longest.len) longest = { len, mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, ang };
  }
  if (etaMin !== null && longest.mid && opts.showEta !== false) {
    const nx = -Math.sin(longest.ang) * 16;
    const ny = Math.cos(longest.ang) * 16;
    pill(ctx, formatEta(etaMin), longest.mid.x + nx, longest.mid.y + ny, ROUTE_COLOR, "700 11px sans-serif");
  }
  ctx.restore();
}


// ---------------------------------------------------------------------------
// Видимость медицинских пунктов на карте (MED-6)
// Правила включаются, только если вызывающий передал контекст мира (opts.world):
// 1) до боя (выбор поля боя, развёртывание, подготовка) медицинские пункты не рисуются;
// 2) в бою рисуются только реальные пункты своей стороны; автосозданный движком
//    тыл по умолчанию (casevac.staging.defaultPlacement === true) — заглушка и не рисуется никогда;
// 3) плашки статуса и «Доставлено» — только при раненых/эвакуациях, иначе только
//    знак медицинского пункта по Наказу №140;
// 4) пункты противника видны только при выключенном тумане войны или обнаружении.
// ---------------------------------------------------------------------------

const HOSTILE_TOKENS = new Set(["rf", "hostile", "ru", "rus", "red", "enemy", "opfor"]);
const FRIENDLY_TOKENS = new Set(["zsu", "friendly", "ua", "ukr", "blue", "friend", "allied"]);

function normSide(side) {
  if (side === undefined || side === null) return null;
  const t = String(side).trim().toLowerCase();
  if (HOSTILE_TOKENS.has(t)) return "rf";
  if (FRIENDLY_TOKENS.has(t)) return "zsu";
  return t || null;
}

/** До боя: выбор поля боя (ось соприкосновения), развёртывание, подготовка. */
export function isPreBattleWorld(world, opts = {}) {
  if (opts && opts.deploymentOverlay) return true;
  if (!world || typeof world !== "object") return false;
  if (world.deploymentActive === true) return true;
  const label = String(world.phaseLabel ?? "");
  if (/Выбор поля боя/i.test(label)) return true;
  if (/^\s*Разв[её]ртывание/i.test(label)) return true;
  if (/Планирование|Бой|Ход/i.test(label)) return false;
  return world.contactAxisActive === true;
}

/** Автосозданный движком тыловой стабпункт/медмашина по умолчанию (заглушка). */
export function isDefaultCasevacPlacement(st) {
  if (!st || typeof st !== "object") return false;
  const staging = st.staging;
  if (staging && typeof staging === "object" && typeof staging.defaultPlacement === "boolean") return staging.defaultPlacement;
  // Старые сохранения без staging: узнаём заглушку по идентификаторам движка.
  const sps = stabPointsOf(st);
  const vs = vehiclesOf(st);
  const all = [...sps, ...vs];
  return all.length > 0 && all.every((x) => /^(stab_rear_|medevac_hq_)/.test(String(x.id ?? "")));
}

function detectedIdsOf(world) {
  const ids = new Set();
  for (const c of world?.intelView?.enemyContacts || []) {
    if (!c || c.stale) continue;
    if (c.contactLevel === "identified" && (c.unitId || c.id)) ids.add(c.unitId || c.id);
  }
  if (Array.isArray(world?.intelVisibleEnemyIds)) for (const id of world.intelVisibleEnemyIds) ids.add(id);
  return ids;
}

function enemyItemDetected(item, world, viewer, detectedIds) {
  if (item?.detected === true) return true;
  const d = item?.detectedBy;
  if (Array.isArray(d) && d.map(normSide).includes(viewer)) return true;
  if (d && typeof d === "object" && !Array.isArray(d) && d[viewer]) return true;
  for (const k of [item?.id, item?.unitId, item?.vehicleUnitId]) {
    if (k !== undefined && k !== null && detectedIds.has(k)) return true;
  }
  return false;
}

function countCasualties(list) {
  if (!Array.isArray(list)) return 0;
  return list.reduce((n, r) => {
    if (!r || typeof r !== "object") return n;
    if (r.status === "cancelled") return n;
    if (Array.isArray(r.casualties)) return n + r.casualties.length;
    if (Array.isArray(r.soldierIds)) return n + r.soldierIds.length;
    return n + 1;
  }, 0);
}

/** Есть ли у пункта/машины раненые или эвакуации: в очереди, в пути, на борту, доставлено > 0. */
export function casevacHasActivity(st, item = null) {
  if (!st || typeof st !== "object") return false;
  if (countCasualties(st.queue) > 0 || countCasualties(st.inProgress) > 0) return true;
  if (Array.isArray(st.delivered) && st.delivered.length > 0) return true;
  if (isNum(st.deliveredCount) && st.deliveredCount > 0) return true;
  for (const sp of stabPointsOf(st)) {
    if (deliveredCountFor(st, sp, stabPointsOf(st).length) > 0) return true;
  }
  for (const v of vehiclesOf(st)) {
    const onboard = Array.isArray(v.onboard) ? v.onboard.length : (isNum(v.onboard) ? v.onboard : 0);
    if (onboard > 0) return true;
    if (v.assignment) return true;
    if (vehicleIsActive(v)) return true;
  }
  if (item) {
    const onboard = Array.isArray(item.onboard) ? item.onboard.length : (isNum(item.onboard) ? item.onboard : 0);
    if (onboard > 0 || item.assignment) return true;
  }
  return false;
}

function drawNakazMedicalPoint(ctx, s, item, opts) {
  // Наказ №140, 6.10-002 «Медичний пункт»: рамка принадлежности, разделённая
  // вертикалью и горизонталью на четыре части (см. src/nato_symbol_renderer.js).
  const side = normSide(item?.side ?? opts?.side ?? "zsu");
  const hostile = side === "rf";
  const size = opts.nakazSizePx ?? 40;
  const k = size / 64;
  const X = (x) => s.x + (x - 32) * k;
  const Y = (y) => s.y + (y - 32) * k;
  setDash(ctx, []);
  ctx.lineJoin = "round";
  const frame = () => {
    ctx.beginPath();
    if (hostile) {
      ctx.moveTo(X(32), Y(6)); ctx.lineTo(X(58), Y(32)); ctx.lineTo(X(32), Y(58)); ctx.lineTo(X(6), Y(32)); ctx.closePath();
    } else {
      ctx.rect(X(6), Y(15), 52 * k, 34.67 * k);
    }
  };
  frame();
  ctx.lineWidth = 5 * k + 1.5;
  ctx.strokeStyle = "rgba(255, 255, 255, 0.9)";
  ctx.stroke();
  frame();
  ctx.fillStyle = hostile ? "rgba(255, 128, 128, 0.95)" : FRIENDLY_FILL;
  ctx.fill();
  ctx.lineWidth = Math.max(1.4, 2.2 * k);
  ctx.strokeStyle = "#000000";
  ctx.stroke();
  ctx.beginPath();
  if (hostile) {
    ctx.moveTo(X(32), Y(6)); ctx.lineTo(X(32), Y(58));
    ctx.moveTo(X(6), Y(32)); ctx.lineTo(X(58), Y(32));
  } else {
    ctx.moveTo(X(32), Y(14.99)); ctx.lineTo(X(32), Y(49.67));
    ctx.moveTo(X(6), Y(32.33)); ctx.lineTo(X(58), Y(32.33));
  }
  ctx.lineWidth = Math.max(1.2, 2.3 * k);
  ctx.strokeStyle = "#000000";
  ctx.stroke();
}

// ---------------------------------------------------------------------------
// Публичный API
// ---------------------------------------------------------------------------

/**
 * drawCasevacOverlay(ctx, view, casevacState, opts)
 * view: { worldToScreen, centerLat?, centerLon?, metersPerPixel?, width?, height? }.
 */
export function drawCasevacOverlay(ctx, view, casevacState, opts = {}) {
  const result = { stabPoints: 0, vehicles: 0, routes: 0, pickupPoints: 0 };
  if (!ctx || !view || typeof view.worldToScreen !== "function" || !casevacState || typeof casevacState !== "object") return result;
  opts = opts || {};
  const world = opts.world && typeof opts.world === "object" ? opts.world : null;
  const rules = Boolean(world) || opts.visibilityRules === true;
  if (rules) {
    result.hidden = null;
    result.pills = 0;
    result.nakazSigns = 0;
    if (isPreBattleWorld(world, opts)) {
      result.hidden = "pre_battle";
      return result;
    }
  }
  try {
    safeCall(ctx, "save");
    let stabs = stabPointsOf(casevacState);
    let vehicles = vehiclesOf(casevacState);
    let pickups = pickupPointsOf(casevacState);
    let showPills = true;
    if (rules) {
      if (isDefaultCasevacPlacement(casevacState)) {
        result.hidden = "default_placement";
        safeCall(ctx, "restore");
        return result;
      }
      const legacyDefault = (item) => /^(stab_rear_|medevac_hq_)/.test(String(item.id ?? ""));
      stabs = stabs.filter((sp) => sp.placeholder !== true && sp.isDefault !== true && !legacyDefault(sp));
      vehicles = vehicles.filter((v) => v.placeholder !== true && v.isDefault !== true && !legacyDefault(v));
      const viewer = normSide(world?.viewerSide ?? world?.playerSide ?? opts.viewerSide ?? "zsu") ?? "zsu";
      const fog = world ? (world.fowEnabled !== false && world.fogEnabled !== false) : true;
      const detectedIds = detectedIdsOf(world);
      const visibleToViewer = (item) => {
        const side = normSide(item?.side ?? casevacState.side ?? null);
        if (side === null || side === viewer) return true;
        if (!fog) return true;
        return enemyItemDetected(item, world ?? {}, viewer, detectedIds);
      };
      stabs = stabs.filter(visibleToViewer);
      vehicles = vehicles.filter(visibleToViewer);
      if (!stabs.length && !vehicles.length) pickups = [];
      showPills = casevacHasActivity(casevacState);
    }

    // 1. Маршруты — под знаками.
    if (opts.showRoutes !== false) {
      const drawn = new Set();
      for (const r of asArray(casevacState.routes)) {
        const wp = r.waypoints ?? r.points ?? r.path ?? (r.from && r.to ? [r.from, r.to] : null);
        if (!Array.isArray(wp)) continue;
        const pts = wp.map((p) => projectWorld(p, view, opts)).filter(Boolean);
        drawRoute(ctx, pts, etaMinutesOf(r, null), opts);
        if (pts.length >= 2) result.routes += 1;
      }
      for (const v of vehicles) {
        if (!vehicleIsActive(v)) continue;
        const pts = routePointsFor(v, casevacState, view, opts);
        if (pts.length < 2) continue;
        const key = pts.map((p) => Math.round(p.x) + "," + Math.round(p.y)).join(";");
        if (drawn.has(key)) continue;
        drawn.add(key);
        drawRoute(ctx, pts, etaMinutesOf(v, casevacState), opts);
        result.routes += 1;
      }
    }

    // 2. Точки погрузки раненых.
    if (opts.showPickupPoints !== false) {
      for (const p of pickups) {
        const s = projectWorld(p.pos, view, opts);
        if (!s) continue;
        drawPickup(ctx, s);
        result.pickupPoints += 1;
      }
    }

    // 3. Стабпункты.
    for (const sp of stabs) {
      const s = projectWorld(posOf(sp), view, opts);
      if (!s) continue;
      if (rules) {
        drawNakazMedicalPoint(ctx, s, sp, opts);
        result.nakazSigns += 1;
        if (showPills && opts.showDelivered !== false) {
          const h = (opts.nakazSizePx ?? 40) * 34.67 / 64;
          pill(ctx, "Доставлено: " + deliveredCountFor(casevacState, sp, stabs.length), s.x, s.y + h / 2 + 11, FRIENDLY_LINE, "600 11px sans-serif");
          result.pills += 1;
        }
      } else {
        drawStabPoint(ctx, s, sp, deliveredCountFor(casevacState, sp, stabs.length), opts);
      }
      result.stabPoints += 1;
    }

    // 4. Медмашины.
    for (const v of vehicles) {
      const s = projectWorld(posOf(v), view, opts);
      if (!s) continue;
      if (rules && !showPills) drawMedevacVehicle(ctx, s, v, { ...opts, hideStatusPill: true });
      else drawMedevacVehicle(ctx, s, v, opts);
      if (rules && showPills) result.pills += 1;
      result.vehicles += 1;
    }
    safeCall(ctx, "restore");
  } catch {
    safeCall(ctx, "restore");
  }
  return result;
}

/**
 * hitTestCasevacOverlay(screenX, screenY, view, casevacState, radiusPx = 32)
 * → { kind: "stab_point" | "medevac_vehicle" | "pickup_point", id, item, distPx, screenX, screenY } | null
 */
export function hitTestCasevacOverlay(screenX, screenY, view, casevacState, radiusPx = 32) {
  if (!isNum(screenX) || !isNum(screenY) || !view || typeof view.worldToScreen !== "function") return null;
  if (!casevacState || typeof casevacState !== "object") return null;
  const radius = isNum(radiusPx) && radiusPx > 0 ? radiusPx : 32;
  const candidates = [];
  const consider = (kind, item, pos, id, priority) => {
    const s = projectWorld(pos, view, {});
    if (!s) return;
    const d = Math.hypot(s.x - screenX, s.y - screenY);
    if (d <= radius) candidates.push({ kind, id: id ?? null, item, distPx: d, screenX: s.x, screenY: s.y, priority });
  };
  try {
    vehiclesOf(casevacState).forEach((v) => consider("medevac_vehicle", v, posOf(v), v.id, 0));
    stabPointsOf(casevacState).forEach((sp) => consider("stab_point", sp, posOf(sp), sp.id, 1));
    pickupPointsOf(casevacState).forEach((p) => consider("pickup_point", p.item, p.pos, p.id, 2));
  } catch {
    return null;
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => (a.distPx - b.distPx) || (a.priority - b.priority));
  const { priority, ...hit } = candidates[0];
  hit.distPx = Math.round(hit.distPx * 100) / 100;
  return hit;
}

export default { CASEVAC_OVERLAY_CONTRACT_VERSION, drawCasevacOverlay, hitTestCasevacOverlay, medevacStatusLabelRu };
