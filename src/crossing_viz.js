// src/crossing_viz.js — знаки переправ через водные преграды на тактической карте MGRS.
// Геометрия знаков, соответствие типов, оформление статусов и цвета задаются в data/crossing_signs.json;
// модуль только интерпретирует эти данные.
//
// Переправы берутся ТОЛЬКО из известной стороны картины: getKnownCrossingsForSide(state, viewerSide).
// Фактический список state.engineering.crossings напрямую не читается.
// Координаты без привязки к зоне: зона и полушарие берутся из самой точки, вида или сетки боя.

import { toUtm, latLonToUtm, utmToLatLon } from "./mgrs.js";
import { getKnownCrossingsForSide } from "./engineering_crossings.js";
import { contextBattleFrame } from "./battle_grid_frame.js";
import SIGN_DATA from "../data/crossing_signs.json" with { type: "json" };

export const CROSSING_VIZ_CONTRACT_VERSION = "1.0.0";
export const CROSSING_SIGN_DATA = SIGN_DATA;

const STYLE = SIGN_DATA.style;

function isNum(v) { return typeof v === "number" && Number.isFinite(v); }
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function r2(v) { return Math.round(v * 100) / 100; }

export function escapeXml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function normalizeCrossingSide(side) {
  const s = String(side ?? "").trim().toLowerCase();
  if (!s) return "neutral";
  if (SIGN_DATA.sides.zsu.includes(s)) return "zsu";
  if (SIGN_DATA.sides.rf.includes(s)) return "rf";
  return "neutral";
}

/** Цвета стороны с учётом options.sideTones: { rf: "dark_blue" }. */
export function crossingSideColors(side, options = {}) {
  const key = normalizeCrossingSide(side);
  const base = STYLE.colors[key] ?? STYLE.colors.neutral;
  const tones = options && typeof options.sideTones === "object" ? options.sideTones : null;
  const tone = tones ? tones[key] : null;
  if (tone && STYLE.tones[tone]) return { ...STYLE.tones[tone], tone };
  return { ...base, tone: null };
}

function typeKeyOf(c) {
  return String(c?.type ?? c?.crossingType ?? c?.kind ?? "").trim().toLowerCase();
}

/** Запись типа из данных: { type, sign, label } — по type, затем по waterCrossingType. */
export function resolveCrossingSignType(c) {
  const t = typeKeyOf(c);
  if (t && SIGN_DATA.types[t]) return { type: t, ...SIGN_DATA.types[t] };
  const w = String(c?.waterCrossingType ?? "").trim().toLowerCase();
  const viaWater = SIGN_DATA.waterTypeFallback[w] ?? SIGN_DATA.waterTypeFallback[t];
  if (viaWater && SIGN_DATA.types[viaWater]) return { type: viaWater, ...SIGN_DATA.types[viaWater] };
  const d = SIGN_DATA.defaultType;
  return { type: d, ...SIGN_DATA.types[d] };
}

/**
 * Статус для отрисовки: building | operational | damaged | destroyed | dismantling | dismantled.
 * Повреждение без отдельного статуса: hp < maxHp при status ready.
 */
export function resolveCrossingStatus(c) {
  const raw = String(c?.status ?? "").trim().toLowerCase();
  let st = SIGN_DATA.statusAliases[raw] ?? (raw ? null : "operational");
  if (!st) st = "operational";
  if (st === "operational" && isNum(c?.hp) && isNum(c?.maxHp) && c.maxHp > 0 && c.hp < c.maxHp) st = "damaged";
  if (st === "operational" && c?.damaged === true) st = "damaged";
  return st;
}

function ratio(done, total) {
  if (!isNum(done) || !isNum(total) || total <= 0) return null;
  return clamp(done / total, 0, 1);
}

function genericProgress(c) {
  let p = isNum(c?.progress) ? c.progress : (isNum(c?.progressPct) ? c.progressPct / 100 : null);
  if (p === null) return null;
  if (p > 1) p = p / 100;
  return clamp(p, 0, 1);
}

/** Прогресс 0..1 для строящейся или разбираемой переправы, иначе null. */
export function crossingProgress(c, status = resolveCrossingStatus(c)) {
  const mode = SIGN_DATA.statuses[status]?.progress ?? null;
  if (mode === "build") {
    const r = ratio(c?.progressMin, c?.totalBuildMin);
    return r ?? genericProgress(c) ?? 0;
  }
  if (mode === "dismantle") {
    const r = ratio(c?.dismantleProgressMin, c?.recoveryTimeMin ?? c?.dismantleTimeMin);
    return r ?? genericProgress(c) ?? 0;
  }
  return null;
}

export function crossingQueueSize(c) {
  if (Array.isArray(c?.queue)) return c.queue.length;
  for (const k of ["queueSize", "queueLength", "queueCount"]) {
    if (isNum(c?.[k])) return Math.max(0, Math.floor(c[k]));
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Координаты
// ---------------------------------------------------------------------------

function frameFromOptions(options) {
  const view = options?.view ?? options?.viewport ?? null;
  const zone = options?.utmZone ?? options?.zone ?? view?.utmZone ?? view?.zone;
  const hemisphere = options?.hemisphere ?? view?.hemisphere;
  if (Number.isInteger(zone) && zone >= 1 && zone <= 60) {
    return { zone, hemisphere: hemisphere === "N" || hemisphere === "S" ? hemisphere : null };
  }
  return null;
}

function stateFrame(state) {
  if (!state) return null;
  try {
    const f = contextBattleFrame(state);
    if (f && Number.isInteger(f.zone)) return f;
  } catch { /* нет сетки */ }
  return null;
}

/** Точка -> { e, n, zone, hemisphere, src } в метрах UTM, либо null. */
function toPlane(p, ctx) {
  if (p === null || p === undefined) return null;
  if (Array.isArray(p) && p.length >= 2 && isNum(p[0]) && isNum(p[1])) return { e: p[0], n: p[1], src: p };
  if (typeof p === "string") {
    try { const u = toUtm(p); return { e: u.eastingM, n: u.northingM, zone: u.zone, hemisphere: u.hemisphere, src: p }; } catch { return null; }
  }
  if (typeof p !== "object") return null;
  if (isNum(p.lat) && isNum(p.lon)) {
    const own = Number.isInteger(p.zone) ? p.zone : null;
    const zone = own ?? ctx.frame?.zone ?? null;
    try {
      const u = latLonToUtm(p.lat, p.lon, zone ? { zone } : {});
      return { e: u.eastingM, n: u.northingM, zone: u.zone, hemisphere: u.hemisphere, lat: p.lat, lon: p.lon, src: p };
    } catch { return null; }
  }
  const e = isNum(p.eastingM) ? p.eastingM : (isNum(p.easting) ? p.easting : (isNum(p.e) ? p.e : null));
  const n = isNum(p.northingM) ? p.northingM : (isNum(p.northing) ? p.northing : (isNum(p.n) ? p.n : null));
  if (e !== null && n !== null) {
    const zone = Number.isInteger(p.zone) ? p.zone : (ctx.frame?.zone ?? null);
    const hemisphere = p.hemisphere === "N" || p.hemisphere === "S" ? p.hemisphere : (ctx.frame?.hemisphere ?? null);
    let lat = isNum(p.lat) ? p.lat : null;
    let lon = isNum(p.lon) ? p.lon : null;
    if ((lat === null || lon === null) && zone && hemisphere) {
      try { const ll = utmToLatLon(zone, hemisphere, e, n); lat = ll.lat; lon = ll.lon; } catch { /* без lat/lon */ }
    }
    return { e, n, zone, hemisphere, lat, lon, src: p };
  }
  if (typeof p.mgrs === "string") {
    try { const u = toUtm(p.mgrs); return { e: u.eastingM, n: u.northingM, zone: u.zone, hemisphere: u.hemisphere, src: p }; } catch { return null; }
  }
  for (const k of ["position", "pos", "center"]) {
    if (p[k] && p[k] !== p) return toPlane(p[k], ctx);
  }
  return null;
}

function makeProjector(options, state) {
  const userProject = typeof options.project === "function" ? options.project : null;
  const ctx = { frame: frameFromOptions(options) ?? stateFrame(state) };
  const project = (p) => {
    const plane = toPlane(p, ctx);
    if (userProject) {
      const candidates = [p];
      if (plane && (isNum(plane.lat) || plane.zone)) {
        candidates.push({
          ...(typeof p === "object" && p && !Array.isArray(p) ? p : {}),
          ...(isNum(plane.lat) ? { lat: plane.lat, lon: plane.lon } : {}),
          eastingM: plane.e, northingM: plane.n,
          ...(plane.zone ? { zone: plane.zone } : {}),
          ...(plane.hemisphere ? { hemisphere: plane.hemisphere } : {}),
        });
      }
      for (const cand of candidates) {
        try {
          const r = userProject(cand);
          if (r && isNum(r.x) && isNum(r.y)) return { x: r.x, y: r.y };
        } catch { /* следующий вариант */ }
      }
    }
    if (!plane) return { x: NaN, y: NaN };
    return { x: plane.e, y: -plane.n };
  };
  return { project, ctx };
}

function geometryOf(c) {
  const line = Array.isArray(c?.polyline) && c.polyline.length >= 2 ? c.polyline
    : Array.isArray(c?.line) && c.line.length >= 2 ? c.line : null;
  if (line) return { kind: "line", pts: line };
  if (c?.start && c?.end) return { kind: "line", pts: [c.start, c.end] };
  if (Array.isArray(c?.polygon) && c.polygon.length >= 3) return { kind: "polygon", pts: c.polygon };
  const pos = c?.position ?? c?.center ?? c?.pos ?? c?.location ?? (c && (isNum(c.lat) || isNum(c.eastingM) || isNum(c.easting) || typeof c.mgrs === "string") ? c : null);
  return pos ? { kind: "point", pts: [pos] } : null;
}

function axisBearingOf(c) {
  for (const k of ["axisDeg", "crossingAxisDeg", "bearingDeg", "directionDeg", "headingDeg"]) {
    if (isNum(c?.[k])) return c[k];
  }
  return null;
}

// ---------------------------------------------------------------------------
// Интерпретатор примитивов
// ---------------------------------------------------------------------------

function detailOf(ppm) {
  const t = STYLE.detailThresholds;
  if (ppm < t.farBelowPxPerMeter) return "far";
  if (ppm < t.midBelowPxPerMeter) return "mid";
  return "near";
}

function localToScreen(u, v, frame) {
  return {
    x: r2(frame.cx + u * frame.ux + v * frame.vx),
    y: r2(frame.cy + u * frame.uy + v * frame.vy),
  };
}

/** Перевод точки примитива в локальные пиксели (вдоль оси, поперёк). */
function primPoint(pt, prim, frame) {
  let u = pt[0];
  let v = pt[1];
  if (prim.space === "span") {
    u = u * frame.halfSpanPx;
    v = v * frame.glyphPx;
  } else {
    u = u * frame.glyphPx;
    v = v * frame.glyphPx;
    if (prim.anchor === "start") u -= frame.halfSpanPx;
    else if (prim.anchor === "end") u += frame.halfSpanPx;
  }
  return [u, v];
}

function instantiate(prim, frame, extra = {}) {
  const out = { role: prim.role ?? "sign", ink: prim.ink ?? "side", ...extra };
  const ws = isNum(prim.widthScale) ? prim.widthScale : 1;
  out.width = r2(clamp(frame.strokePx * ws, STYLE.minStrokePx, STYLE.maxStrokePx * 1.4));
  if (prim.k === "circle") {
    const [u, v] = primPoint(prim.c ?? [0, 0], prim, frame);
    out.k = "circle";
    out.c = localToScreen(u, v, frame);
    out.r = r2((prim.r ?? 1) * frame.glyphPx);
    out.fill = prim.fill ?? "none";
    return out;
  }
  const pts = prim.pts.map((pt) => primPoint(pt, prim, frame));
  if (prim.clipGlyph && frame.clipPx > 0 && pts.length === 2) {
    // укоротить отрезок оси у центрального знака
    const a = pts[0];
    const b = pts[1];
    const inner = Math.abs(a[0]) < Math.abs(b[0]) ? 0 : 1;
    const p = pts[inner];
    const q = pts[1 - inner];
    if (Math.abs(q[0]) > frame.clipPx) {
      p[0] = (p[0] < 0 || (p[0] === 0 && q[0] < 0) ? -1 : 1) * frame.clipPx;
    }
  }
  out.k = prim.k === "polygon" ? "polygon" : "polyline";
  out.pts = pts.map(([u, v]) => localToScreen(u, v, frame));
  out.fill = prim.fill ?? "none";
  return out;
}

function buildFrame(item, options) {
  const ppm = item.pxPerMeter;
  const detail = item.detail;
  const baseR = STYLE.glyphRadiusPx[detail] ?? STYLE.glyphRadiusPx.near;
  const scale = isNum(options.symbolScale) && options.symbolScale > 0 ? options.symbolScale : 1;
  const minDiameter = STYLE.minGlyphDiameterPx?.[detail];
  const minR = isNum(minDiameter) ? Math.max(STYLE.minGlyphRadiusPx, minDiameter / 2) : STYLE.minGlyphRadiusPx;
  const glyphPx = Math.max(minR, clamp(baseR * scale, minR, STYLE.maxGlyphRadiusPx));
  const strokePx = clamp(STYLE.strokeWidthPx * (detail === "far" ? 0.8 : 1), STYLE.minStrokePx, STYLE.maxStrokePx);
  let halfSpanPx;
  if (item.spanPx !== null) {
    halfSpanPx = clamp(item.spanPx / 2, STYLE.spanHalfPx.min, STYLE.spanHalfPx.max);
    halfSpanPx = Math.max(halfSpanPx, glyphPx * 1.6);
  } else {
    halfSpanPx = glyphPx * STYLE.pointSpanFactor;
  }
  const a = item.axisAngleRad;
  const ux = Math.cos(a);
  const uy = Math.sin(a);
  return {
    cx: item.center.x, cy: item.center.y,
    ux, uy, vx: -uy, vy: ux,
    glyphPx, strokePx, halfSpanPx,
    clipPx: glyphPx * 1.15,
  };
}

function progressPrims(frame, progress, direction, sign = {}) {
  const r = r2(frame.glyphPx * STYLE.progressRingScale);
  const off = sign.progressRingOffset ?? STYLE.progressRingOffset ?? [0, 0];
  const c = localToScreen(off[0] * frame.glyphPx, off[1] * frame.glyphPx, frame);
  const start = -Math.PI / 2;
  const sweep = Math.PI * 2 * clamp(progress, 0, 1);
  const a1 = direction === "reverse" ? start - sweep : start + sweep;
  const prims = [{ k: "progress", role: "progress", c, r, a0: r2(Math.min(start, a1)), a1: r2(Math.max(start, a1)), sweep: r2(sweep), direction, width: r2(clamp(frame.strokePx, STYLE.minStrokePx, STYLE.maxStrokePx)), ink: "side" }];
  if (direction === "reverse") {
    // стрелка обратного хода на конце дуги
    const tx = -Math.sin(a1) * -1; // касательная в сторону убывания угла
    const tang = { x: Math.sin(a1), y: -Math.cos(a1) };
    const px = c.x + Math.cos(a1) * r;
    const py = c.y + Math.sin(a1) * r;
    const s = frame.glyphPx * 0.45;
    const nx = -tang.y;
    const ny = tang.x;
    prims.push({
      k: "polygon", role: "reverse", ink: "side", fill: "ink", width: 1,
      pts: [
        { x: r2(px + tang.x * s), y: r2(py + tang.y * s) },
        { x: r2(px - tang.x * s * 0.4 + nx * s * 0.6), y: r2(py - tang.y * s * 0.4 + ny * s * 0.6) },
        { x: r2(px - tang.x * s * 0.4 - nx * s * 0.6), y: r2(py - tang.y * s * 0.4 - ny * s * 0.6) },
      ],
    });
    void tx;
  }
  return prims;
}

function progressLabelPosition(frame, prims, labels, text) {
  const ring = prims.find((p) => p.k === "progress");
  const gap = STYLE.progressLabelGapPx ?? 4;
  const hw = text.length * STYLE.labelFontPx * (STYLE.progressLabelCharWidth ?? 0.34) + 1.3;
  const hh = STYLE.labelFontPx / 2 + 1.3;
  const pad = ring ? ring.r + ring.width / 2 + gap : 0;
  const candidates = [];
  if (ring) {
    candidates.push({ x: ring.c.x + pad + hw, y: ring.c.y });
    candidates.push({ x: ring.c.x, y: ring.c.y + pad + hh });
  }
  const collides = (c) => {
    for (const lb of labels) {
      if (lb.kind !== "queue") continue;
      const dx = Math.max(Math.abs(lb.x - c.x) - hw, 0);
      const dy = Math.max(Math.abs(lb.y - c.y) - hh, 0);
      if (Math.hypot(dx, dy) <= lb.r + 2) return true;
    }
    for (const pr of prims) {
      const margin = (pr.width || 1.5) / 2 + 1;
      if (pr.k === "circle" || pr.k === "progress") {
        const dx = Math.max(Math.abs(pr.c.x - c.x) - hw, 0);
        const dy = Math.max(Math.abs(pr.c.y - c.y) - hh, 0);
        const near = Math.hypot(dx, dy);
        const far = Math.hypot(Math.abs(pr.c.x - c.x) + hw, Math.abs(pr.c.y - c.y) + hh);
        if (near <= pr.r + margin && (far >= pr.r - margin || pr.fill === "bg")) return true;
      } else if (Array.isArray(pr.pts)) {
        const pts = pr.k === "polygon" ? [...pr.pts, pr.pts[0]] : pr.pts;
        const box = { x0: c.x - hw - margin, x1: c.x + hw + margin, y0: c.y - hh - margin, y1: c.y + hh + margin };
        for (let i = 0; i < pts.length; i++) {
          const a = pts[i];
          const b = pts[Math.min(i + 1, pts.length - 1)];
          // отсечение отрезка по прямоугольнику подписи
          let t0 = 0;
          let t1 = 1;
          let hit = true;
          for (const [p, q] of [[a.x - b.x, a.x - box.x0], [b.x - a.x, box.x1 - a.x], [a.y - b.y, a.y - box.y0], [b.y - a.y, box.y1 - a.y]]) {
            if (p === 0) {
              if (q < 0) { hit = false; break; }
            } else {
              const t = q / p;
              if (p < 0) {
                if (t > t1) { hit = false; break; }
                if (t > t0) t0 = t;
              } else {
                if (t < t0) { hit = false; break; }
                if (t < t1) t1 = t;
              }
            }
          }
          if (hit) return true;
        }
      }
    }
    return false;
  };
  let bottom = frame.cy + frame.glyphPx;
  for (const pr of prims) {
    if (pr.k === "circle" || pr.k === "progress") bottom = Math.max(bottom, pr.c.y + pr.r + (pr.width || 0) / 2);
    else if (Array.isArray(pr.pts)) for (const p of pr.pts) {
      if (Math.abs(p.x - frame.cx) <= hw + 2) bottom = Math.max(bottom, p.y + (pr.width || 0) / 2);
    }
  }
  // запасное положение — под центральной частью знака
  candidates.push({ x: frame.cx, y: frame.cy + frame.glyphPx + gap + hh });
  candidates.push({ x: frame.cx, y: bottom + gap + hh });
  for (const c of candidates) {
    if (!collides(c)) return { x: r2(c.x), y: r2(c.y) };
  }
  // если длинная линия идёт через подпись под знаком, опустить подпись ниже всего знака
  let c = { x: frame.cx, y: bottom + gap + hh };
  for (let i = 0; i < 200 && (collides(c)); i++) c = { x: c.x, y: c.y + hh * 2 + gap };
  return { x: r2(c.x), y: r2(c.y) };
}

function buildItemPrims(item, options) {
  const sign = SIGN_DATA.signs[item.sign];
  const st = SIGN_DATA.statuses[item.status] ?? SIGN_DATA.statuses.operational;
  const frame = buildFrame(item, options);
  item.frame = { glyphPx: r2(frame.glyphPx), halfSpanPx: r2(frame.halfSpanPx), strokePx: frame.strokePx };
  const prims = [];
  const dash = st.line === "dashed" ? (st.dashPx ?? [6, 4]) : null;
  for (const prim of sign.primitives) {
    if (Array.isArray(prim.hideAt) && prim.hideAt.includes(item.detail)) continue;
    if (prim.requiresAxis && !(isNum(item.spanPx) && item.spanPx > 0)) continue;
    const statusDash = dash && (!Array.isArray(st.dashRoles) || st.dashRoles.includes(prim.role)) ? dash : null;
    const p = instantiate(prim, frame, { dash: prim.dashPx ?? statusDash });
    prims.push(p);
  }
  if (st.mark && SIGN_DATA.statusMarks[st.mark]) {
    for (const prim of SIGN_DATA.statusMarks[st.mark]) prims.push(instantiate(prim, frame, { dash: null }));
  }
  if (item.progress !== null && st.progress) {
    prims.push(...progressPrims(frame, item.progress, st.progressDirection ?? "forward", sign));
  }
  const labels = [];
  const showLabels = options.showLabels !== false && item.detail !== "far";
  if (item.queueSize > 0) {
    // верхний правый угол знака в экранных координатах, независимо от направления оси
    const [ox, oy] = STYLE.queueBadgeOffset;
    const c = { x: r2(frame.cx + ox * frame.glyphPx), y: r2(frame.cy + oy * frame.glyphPx) };
    const text = String(item.queueSize);
    labels.push({ kind: "queue", text, x: c.x, y: c.y, r: r2(Math.max(6, 3.2 + text.length * 2.6)), fontPx: STYLE.badgeFontPx });
  }
  if (showLabels && item.progress !== null && st.progress) {
    const text = Math.round(item.progress * 100) + "%";
    const c = progressLabelPosition(frame, prims, labels, text);
    labels.push({ kind: "progress", text, x: c.x, y: c.y, fontPx: STYLE.labelFontPx });
  }
  if (showLabels && options.showTypeLabels === true) {
    const c = localToScreen(frame.halfSpanPx + frame.glyphPx * 0.6, frame.glyphPx * 1.2, frame);
    labels.push({ kind: "type", text: item.label, x: c.x, y: c.y, fontPx: STYLE.labelFontPx });
  }
  return { prims, labels, opacity: isNum(st.opacity) ? st.opacity : 1 };
}

// ---------------------------------------------------------------------------
// Спецификация
// ---------------------------------------------------------------------------

function knownCrossings(state, viewerSide, options) {
  const list = getKnownCrossingsForSide(state, viewerSide, { fogEnabled: options.fogEnabled !== false });
  return Array.isArray(list) ? list : [];
}

/**
 * buildCrossingOverlaySpec(state, options)
 * options: {
 *   viewerSide, project(point)->{x,y}, pxPerMeter, sideTones: { rf: "dark_blue" },
 *   showLabels, showTypeLabels, symbolScale, fogEnabled,
 *   view | utmZone/zone + hemisphere
 * }
 */
export function buildCrossingOverlaySpec(state, options = {}) {
  const viewerSide = options.viewerSide ?? state?.viewerSide ?? null;
  const ppm = isNum(options.pxPerMeter) && options.pxPerMeter > 0 ? options.pxPerMeter : 1;
  const detail = detailOf(ppm);
  const { project, ctx } = makeProjector(options, state);
  const known = knownCrossings(state, viewerSide, options);
  const items = [];
  for (const c of known) {
    if (!c || typeof c !== "object") continue;
    const status = resolveCrossingStatus(c);
    if (SIGN_DATA.statuses[status]?.hidden) continue;
    const geom = geometryOf(c);
    if (!geom) continue;
    const projPts = geom.pts.map((p) => project(p)).filter((p) => isNum(p.x) && isNum(p.y));
    if (projPts.length === 0) continue;
    let center;
    let axisAngleRad;
    let spanPx = null;
    if (geom.kind === "line" && projPts.length >= 2) {
      const a = projPts[0];
      const b = projPts[projPts.length - 1];
      let len = 0;
      for (let i = 1; i < projPts.length; i++) len += Math.hypot(projPts[i].x - projPts[i - 1].x, projPts[i].y - projPts[i - 1].y);
      center = projPts[Math.floor((projPts.length - 1) / 2)];
      if (projPts.length % 2 === 0) {
        const m1 = projPts[projPts.length / 2 - 1];
        const m2 = projPts[projPts.length / 2];
        center = { x: (m1.x + m2.x) / 2, y: (m1.y + m2.y) / 2 };
      }
      axisAngleRad = Math.atan2(b.y - a.y, b.x - a.x);
      spanPx = len;
    } else if (geom.kind === "polygon") {
      center = projPts.reduce((acc, p) => ({ x: acc.x + p.x / projPts.length, y: acc.y + p.y / projPts.length }), { x: 0, y: 0 });
      let best = 0;
      let ang = 0;
      for (let i = 0; i < projPts.length; i++) {
        for (let j = i + 1; j < projPts.length; j++) {
          const d = Math.hypot(projPts[j].x - projPts[i].x, projPts[j].y - projPts[i].y);
          if (d > best) { best = d; ang = Math.atan2(projPts[j].y - projPts[i].y, projPts[j].x - projPts[i].x); }
        }
      }
      axisAngleRad = ang;
    } else {
      center = projPts[0];
      const brg = axisBearingOf(c);
      axisAngleRad = brg === null ? 0 : ((brg - 90) * Math.PI) / 180;
      if (brg !== null) {
        // азимут 0 — север (вверх экрана), ось переправы поперёк реки
        const rad = (brg * Math.PI) / 180;
        axisAngleRad = Math.atan2(-Math.cos(rad), Math.sin(rad));
      }
    }
    // привести ось к диапазону (-90°, 90°], чтобы знаки не рисовались перевёрнутыми
    while (axisAngleRad > Math.PI / 2) axisAngleRad -= Math.PI;
    while (axisAngleRad <= -Math.PI / 2) axisAngleRad += Math.PI;
    const t = resolveCrossingSignType(c);
    const side = normalizeCrossingSide(c.side);
    const colors = crossingSideColors(side, options);
    const progress = crossingProgress(c, status);
    const item = {
      id: c.id ?? null,
      type: typeKeyOf(c) || t.type,
      sign: t.sign,
      signName: SIGN_DATA.signs[t.sign]?.name ?? null,
      label: t.label,
      side,
      status,
      progress: progress === null ? null : r2(progress),
      queueSize: crossingQueueSize(c),
      center: { x: r2(center.x), y: r2(center.y) },
      axisAngleRad,
      axisDeg: r2((axisAngleRad * 180) / Math.PI),
      spanPx,
      pxPerMeter: ppm,
      detail,
      color: colors.stroke,
      fill: colors.fill,
      tone: colors.tone,
          };
    const built = buildItemPrims(item, options);
    item.prims = built.prims;
    item.labels = built.labels;
    item.opacity = built.opacity;
    items.push(item);
  }
  void ctx;
  return { contractVersion: CROSSING_VIZ_CONTRACT_VERSION, viewerSide, detail, items };
}

// ---------------------------------------------------------------------------
// Canvas
// ---------------------------------------------------------------------------

function setDash(ctx, dash) {
  if (typeof ctx.setLineDash === "function") ctx.setLineDash(dash || []);
}

function drawPrimCanvas(ctx, pr, item) {
  const ink = pr.ink === "destroyed" ? STYLE.destroyedInk : item.color;
  ctx.save();
  ctx.strokeStyle = ink;
  ctx.fillStyle = ink;
  ctx.lineWidth = pr.width || 1.5;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  setDash(ctx, pr.dash);
  if (pr.k === "progress") {
    setDash(ctx, null);
    ctx.globalAlpha = 0.25 * item.opacity;
    ctx.beginPath();
    ctx.arc(pr.c.x, pr.c.y, pr.r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.globalAlpha = item.opacity;
    if (pr.sweep > 0) {
      ctx.beginPath();
      ctx.arc(pr.c.x, pr.c.y, pr.r, pr.a0, pr.a1);
      ctx.stroke();
    }
    ctx.restore();
    return;
  }
  if (pr.k === "circle") {
    ctx.beginPath();
    ctx.arc(pr.c.x, pr.c.y, pr.r, 0, Math.PI * 2);
    if (pr.fill === "bg") { ctx.fillStyle = STYLE.background; ctx.fill(); }
    else if (pr.fill === "ink") { ctx.fill(); }
    ctx.stroke();
    ctx.restore();
    return;
  }
  ctx.beginPath();
  ctx.moveTo(pr.pts[0].x, pr.pts[0].y);
  for (let i = 1; i < pr.pts.length; i++) ctx.lineTo(pr.pts[i].x, pr.pts[i].y);
  if (pr.k === "polygon") {
    ctx.closePath();
    if (pr.fill === "ink") ctx.fill();
    else if (pr.fill === "bg") { ctx.fillStyle = STYLE.background; ctx.fill(); }
  }
  ctx.stroke();
  ctx.restore();
}

function drawLabelCanvas(ctx, lb, item) {
  if (typeof ctx.fillText !== "function") return;
  ctx.save();
  setDash(ctx, null);
  if (lb.kind === "queue") {
    ctx.beginPath();
    ctx.arc(lb.x, lb.y, lb.r, 0, Math.PI * 2);
    ctx.fillStyle = item.color;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = STYLE.background;
    ctx.stroke();
    ctx.font = "700 " + lb.fontPx + "px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = STYLE.badgeText;
    ctx.fillText(lb.text, lb.x, lb.y + 0.5);
  } else {
    ctx.font = "600 " + lb.fontPx + "px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    if (typeof ctx.strokeText === "function") {
      ctx.lineWidth = 2.6;
      ctx.strokeStyle = STYLE.labelHalo;
      ctx.strokeText(lb.text, lb.x, lb.y);
    }
    ctx.fillStyle = item.color;
    ctx.fillText(lb.text, lb.x, lb.y);
  }
  ctx.restore();
}

/**
 * drawCrossingsOnCanvas(ctx, state, options) — рисует известные стороне viewerSide переправы.
 * Возвращает спецификацию buildCrossingOverlaySpec.
 */
export function drawCrossingsOnCanvas(ctx, state, options = {}) {
  const spec = state && state.contractVersion === CROSSING_VIZ_CONTRACT_VERSION && Array.isArray(state.items)
    ? state
    : buildCrossingOverlaySpec(state, options);
  if (!ctx) return spec;
  for (const item of spec.items) {
    ctx.save();
    ctx.globalAlpha = item.opacity;
    for (const pr of item.prims) drawPrimCanvas(ctx, pr, item);
    ctx.globalAlpha = 1;
    for (const lb of item.labels) drawLabelCanvas(ctx, lb, item);
    ctx.restore();
  }
  return spec;
}

/** Попадание в знак переправы: ближайший элемент в радиусе radiusPx или null. */
export function hitTestCrossings(spec, x, y, radiusPx = 14) {
  if (!spec || !Array.isArray(spec.items)) return null;
  let best = null;
  let bestD = radiusPx;
  for (const item of spec.items) {
    const d = Math.hypot(item.center.x - x, item.center.y - y);
    if (d <= bestD) { bestD = d; best = item; }
  }
  return best;
}

// ---------------------------------------------------------------------------
// SVG
// ---------------------------------------------------------------------------

function primToSvg(pr, item) {
  const ink = pr.ink === "destroyed" ? STYLE.destroyedInk : item.color;
  const dash = pr.dash ? ' stroke-dasharray="' + pr.dash.join(" ") + '"' : "";
  if (pr.k === "progress") {
    const bg = '<circle data-role="progress-track" cx="' + pr.c.x + '" cy="' + pr.c.y + '" r="' + pr.r + '" fill="none" stroke="' + ink + '" stroke-opacity="0.25" stroke-width="' + pr.width + '"/>';
    if (!(pr.sweep > 0)) return bg;
    const x0 = r2(pr.c.x + Math.cos(pr.a0) * pr.r);
    const y0 = r2(pr.c.y + Math.sin(pr.a0) * pr.r);
    const x1 = r2(pr.c.x + Math.cos(pr.a1) * pr.r);
    const y1 = r2(pr.c.y + Math.sin(pr.a1) * pr.r);
    const large = pr.a1 - pr.a0 > Math.PI ? 1 : 0;
    return bg + '<path data-role="progress" data-direction="' + pr.direction + '" d="M ' + x0 + " " + y0 + " A " + pr.r + " " + pr.r + " 0 " + large + " 1 " + x1 + " " + y1 + '" fill="none" stroke="' + ink + '" stroke-width="' + pr.width + '" stroke-linecap="round"/>';
  }
  if (pr.k === "circle") {
    const fill = pr.fill === "bg" ? STYLE.background : (pr.fill === "ink" ? ink : "none");
    return '<circle data-role="' + pr.role + '" cx="' + pr.c.x + '" cy="' + pr.c.y + '" r="' + pr.r + '" fill="' + fill + '" stroke="' + ink + '" stroke-width="' + pr.width + '"' + dash + "/>";
  }
  const pts = pr.pts.map((p) => p.x + "," + p.y).join(" ");
  const tag = pr.k === "polygon" ? "polygon" : "polyline";
  const fill = pr.k === "polygon" && pr.fill === "ink" ? ink : (pr.k === "polygon" && pr.fill === "bg" ? STYLE.background : "none");
  return "<" + tag + ' data-role="' + pr.role + '" points="' + pts + '" fill="' + fill + '" stroke="' + ink + '" stroke-width="' + pr.width + '" stroke-linejoin="round" stroke-linecap="round"' + dash + "/>";
}

function labelToSvg(lb, item) {
  if (lb.kind === "queue") {
    return '<g data-role="queue"><circle cx="' + lb.x + '" cy="' + lb.y + '" r="' + lb.r + '" fill="' + item.color + '" stroke="' + STYLE.background + '" stroke-width="1"/>'
      + '<text x="' + lb.x + '" y="' + r2(lb.y + 0.5) + '" font-family="system-ui, sans-serif" font-size="' + lb.fontPx + '" font-weight="700" text-anchor="middle" dominant-baseline="middle" fill="' + STYLE.badgeText + '">' + escapeXml(lb.text) + "</text></g>";
  }
  return '<text data-role="' + lb.kind + '" x="' + lb.x + '" y="' + lb.y + '" font-family="system-ui, sans-serif" font-size="' + lb.fontPx + '" font-weight="600" text-anchor="middle" dominant-baseline="middle" fill="' + item.color + '" stroke="' + STYLE.labelHalo + '" stroke-width="2.6" paint-order="stroke">' + escapeXml(lb.text) + "</text>";
}

export function crossingItemToSvg(item) {
  const body = item.prims.map((pr) => primToSvg(pr, item)).join("") + item.labels.map((lb) => labelToSvg(lb, item)).join("");
  return '<g data-crossing-id="' + escapeXml(item.id ?? "") + '" data-crossing-type="' + escapeXml(item.type) + '" data-sign="' + escapeXml(item.sign) + '" data-status="' + escapeXml(item.status) + '" data-side="' + escapeXml(item.side) + '"' + (item.tone ? ' data-tone="' + escapeXml(item.tone) + '"' : "") + (item.opacity < 1 ? ' opacity="' + item.opacity + '"' : "") + ">" + body + "</g>";
}

/**
 * renderCrossingsSvg(state, options) — SVG-фрагмент (<g>) всех известных переправ.
 */
export function renderCrossingsSvg(state, options = {}) {
  const spec = buildCrossingOverlaySpec(state, options);
  return '<g data-layer="crossings" data-detail="' + spec.detail + '">' + spec.items.map(crossingItemToSvg).join("") + "</g>";
}

/**
 * renderCrossingSvg(crossingOrType, options) — отдельный знак для легенды / карточки.
 * options: { status, side, size, progress, queue, sideTones, axisDeg }
 */
export function renderCrossingSvg(crossingOrType, options = {}) {
  const size = isNum(options.size) && options.size > 0 ? options.size : 64;
  const base = typeof crossingOrType === "string" ? { type: crossingOrType } : { ...(crossingOrType || {}) };
  const c = {
    ...base,
    id: base.id ?? "legend",
    status: options.status ?? base.status ?? "ready",
    side: options.side ?? base.side ?? "zsu",
    polyline: [[0, 0], [100, 0]],
  };
  if (options.progress !== undefined) { c.progressMin = options.progress; c.totalBuildMin = 1; c.dismantleProgressMin = options.progress; c.recoveryTimeMin = 1; }
  if (options.queue !== undefined) c.queue = Array.isArray(options.queue) ? options.queue : new Array(Math.max(0, options.queue | 0)).fill("u");
  const state = { engineering: { crossings: [c] } };
  const spec = buildCrossingOverlaySpec(state, {
    viewerSide: null, fogEnabled: false, pxPerMeter: 1, showLabels: options.showLabels !== false,
    sideTones: options.sideTones, project: (p) => ({ x: size / 2 + (p[0] - 50) * (size / 140), y: size / 2 }),
  });
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + size + '" height="' + size + '" viewBox="0 0 ' + size + " " + size + '">' + spec.items.map(crossingItemToSvg).join("") + "</svg>";
}
