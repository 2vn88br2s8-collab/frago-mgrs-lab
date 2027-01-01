// ui/mgrs_coa_istar_overlay.js — оверлей графики замысла (COA), мер координации огневой поддержки (FSCM)
// и зон ISTAR (NAI / TAI / EA) на 2D Canvas поверх нативных координат MGRS/UTM.
// Чистая векторная тактическая графика APP-6 / Наказ №40, без DOM-зависимостей, детерминированно.

import {
  normalizeOverlayPosition,
  projectOverlayPoint,
  projectWorld,
  resolveOverlayHemisphere,
} from "./mgrs_casevac_overlay.js";

export const COA_ISTAR_OVERLAY_CONTRACT_VERSION = "1.0.0";

const HALO = "rgba(6, 12, 20, 0.82)";
const FRIENDLY = "#80E0FF";
const HOSTILE = "#FF8080";
const NEUTRAL = "#F2F4F8";
const CONTROL_LINE = "#E8F1FF";
const BOUNDARY = "#111418";
const BOUNDARY_EDGE = "#F4F7FB";
const CFL_COLOR = "#111418";
const FSCL_COLOR = "#111418";
const RFL_COLOR = "#E53935";
const NFA_COLOR = "#E53935";
const ACA_COLOR = "#C792EA";
const AXIS_COLOR = "#80E0FF";
const OBJ_COLOR = "#80E0FF";
const LABEL_LIGHT = "#F4F8FF";

const ISTAR_STYLE = Object.freeze({
  NAI: { stroke: "#4DA3FF", fill: "rgba(77, 163, 255, 0.10)", dash: [8, 5], label: "район разведывательного интереса" },
  TAI: { stroke: "#FFD166", fill: "rgba(255, 209, 102, 0.10)", dash: [3, 4], label: "район целевого интереса" },
  EA: { stroke: "#FF6B6B", fill: "rgba(255, 107, 107, 0.10)", dash: [], label: "зона поражения" },
});

const STATUS_RU = Object.freeze({
  active: "активно",
  watched: "наблюдается",
  observing: "наблюдается",
  observed: "наблюдается",
  pending: "ожидание",
  planned: "запланировано",
  confirmed: "подтверждено",
  triggered: "сработало",
  inactive: "неактивно",
  closed: "закрыто",
});

function isNum(n) { return typeof n === "number" && Number.isFinite(n); }
function safeCall(ctx, name, ...args) { if (ctx && typeof ctx[name] === "function") return ctx[name](...args); return undefined; }
function setDash(ctx, d) { safeCall(ctx, "setLineDash", d || []); }
function asArray(v) { return Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []; }

function sideColor(side, fallback = CONTROL_LINE) {
  const s = String(side ?? "").toLowerCase();
  if (s === "rf" || s === "hostile" || s === "enemy") return HOSTILE;
  if (s === "zsu" || s === "friendly") return FRIENDLY;
  return fallback;
}

// ---------------------------------------------------------------------------
// Геометрия
// ---------------------------------------------------------------------------

function linePoints(item) {
  for (const k of ["points", "line", "polyline", "path", "waypoints"]) {
    if (Array.isArray(item?.[k]) && item[k].length >= 2) return item[k];
  }
  if (item?.from && item?.to) return [item.from, item.to];
  if (item?.start && item?.end) return [item.start, item.end];
  return null;
}

function polygonPoints(item) {
  for (const k of ["polygon", "vertices", "verticesMgrs", "boundary"]) {
    if (Array.isArray(item?.[k]) && item[k].length >= 3) return item[k];
  }
  if (Array.isArray(item?.points) && item.points.length >= 3 && !linePoints({ points: null })) return item.points;
  return null;
}

function circleOf(item) {
  const c = item?.center ?? item?.centerMgrs ?? item?.position ?? null;
  const r = isNum(item?.radiusM) ? item.radiusM : (isNum(item?.radius) ? item.radius : null);
  if (c !== null && r !== null && r > 0) return { center: c, radiusM: r };
  return null;
}

function projectList(list, view, opts) {
  if (!Array.isArray(list)) return [];
  return list.map((p) => projectWorld(p, view, opts)).filter(Boolean);
}

function metersToPx(norm, radiusM, view, opts) {
  if (!norm) return null;
  if (isNum(norm.e) && isNum(norm.n)) {
    const a = projectOverlayPoint(norm, view, opts);
    const b = projectOverlayPoint({ ...norm, e: norm.e + radiusM, lon: null, lat: null, ...(norm.local ? {} : latShift(norm, radiusM, view, opts)) }, view, opts);
    if (a && b) {
      const d = Math.hypot(b.x - a.x, b.y - a.y);
      if (d > 0) return d;
    }
  }
  if (view && isNum(view.metersPerPixel) && view.metersPerPixel > 0) return radiusM / view.metersPerPixel;
  return null;
}

function latShift(norm, radiusM, view, opts) {
  // Для режима lat/lon пересчитываем смещённую на восток точку обратно в lat/lon.
  if (!isNum(norm.lat) || !isNum(norm.lon)) return {};
  // Полушарие: точка, вид, известная широта точки, центр вида. Без него северное не предполагается.
  const hemisphere = resolveOverlayHemisphere(norm, view, opts);
  if (!hemisphere) return {};
  const shifted = normalizeOverlayPosition({ eastingM: norm.e + radiusM, northingM: norm.n, zone: norm.zone, hemisphere }, view, opts);
  return shifted && isNum(shifted.lat) ? { lat: shifted.lat, lon: shifted.lon } : {};
}

function centroid(pts) {
  if (!pts.length) return null;
  let x = 0; let y = 0;
  for (const p of pts) { x += p.x; y += p.y; }
  return { x: x / pts.length, y: y / pts.length };
}

function polylineMid(pts) {
  let total = 0;
  const seg = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const l = Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
    seg.push(l); total += l;
  }
  let half = total / 2;
  for (let i = 0; i < seg.length; i++) {
    if (half <= seg[i] || i === seg.length - 1) {
      const t = seg[i] > 0 ? half / seg[i] : 0;
      const a = pts[i]; const b = pts[i + 1];
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, angle: Math.atan2(b.y - a.y, b.x - a.x), index: i, t };
    }
    half -= seg[i];
  }
  return pts[0] ? { ...pts[0], angle: 0, index: 0, t: 0 } : null;
}

function distToSegment(px, py, a, b) {
  const dx = b.x - a.x; const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((px - a.x) * dx + (py - a.y) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy));
}

function distToPolyline(px, py, pts, closed = false) {
  if (!pts.length) return Infinity;
  if (pts.length === 1) return Math.hypot(px - pts[0].x, py - pts[0].y);
  let best = Infinity;
  for (let i = 0; i + 1 < pts.length; i++) best = Math.min(best, distToSegment(px, py, pts[i], pts[i + 1]));
  if (closed && pts.length >= 3) best = Math.min(best, distToSegment(px, py, pts[pts.length - 1], pts[0]));
  return best;
}

function pointInPolygon(px, py, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i]; const b = pts[j];
    if ((a.y > py) !== (b.y > py) && px < ((b.x - a.x) * (py - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

// ---------------------------------------------------------------------------
// Текст
// ---------------------------------------------------------------------------

function haloText(ctx, text, x, y, fill, font = "700 12px sans-serif", align = "center", baseline = "middle") {
  if (text === undefined || text === null || text === "") return;
  ctx.font = font;
  ctx.textAlign = align;
  ctx.textBaseline = baseline;
  setDash(ctx, []);
  if (typeof ctx.strokeText === "function") {
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = HALO;
    ctx.strokeText(String(text), x, y);
  }
  ctx.fillStyle = fill;
  ctx.fillText(String(text), x, y);
}

function tracePath(ctx, pts, close = false) {
  ctx.beginPath();
  pts.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
  if (close) ctx.closePath();
}

function strokeWithHalo(ctx, pts, color, width, dash, close = false) {
  if (pts.length < 2) return;
  ctx.lineJoin = "round";
  ctx.lineCap = "butt";
  setDash(ctx, []);
  tracePath(ctx, pts, close);
  ctx.lineWidth = width + 3;
  ctx.strokeStyle = HALO;
  ctx.stroke();
  tracePath(ctx, pts, close);
  setDash(ctx, dash || []);
  ctx.lineWidth = width;
  ctx.strokeStyle = color;
  ctx.stroke();
  setDash(ctx, []);
}

// ---------------------------------------------------------------------------
// Классификация элементов COA / FSCM
// ---------------------------------------------------------------------------

function kindToken(item) {
  return String(item?.kind ?? item?.type ?? item?.measure ?? item?.category ?? "").trim();
}

function classifyCoa(item) {
  const raw = kindToken(item);
  const k = raw.toUpperCase().replace(/[\s-]+/g, "_");
  const nameBlob = [item?.labelRu, item?.nameRu, item?.name, item?.label, item?.code, item?.lineType, item?.subtype]
    .filter((s) => typeof s === "string").join(" ").toUpperCase();
  if (k === "LD" || k === "LINE_OF_DEPARTURE") return "LD";
  if (k === "LOA" || k === "LIMIT_OF_ADVANCE") return "LOA";
  if (k === "PL" || k === "PHASE_LINE" || k === "PHASELINE") {
    if (/\bLD\b|ИСХОДНЫЙ РУБЕЖ/.test(nameBlob)) return "LD";
    if (/\bLOA\b|РУБЕЖ ОГРАНИЧЕНИЯ/.test(nameBlob)) return "LOA";
    return "PL";
  }
  if (k === "BOUNDARY" || k === "BOUNDARIES" || k === "РАЗГРАНЛИНИЯ") return "boundary";
  if (k === "CFL") return "CFL";
  if (k === "FSCL") return "FSCL";
  if (k === "RFL") return "RFL";
  if (k === "NFA") return "NFA";
  if (k === "ACA") return "ACA";
  if (k === "RFA") return "RFA";
  if (k === "FFA") return "FFA";
  if (k === "KILL_BOX") return "EA";
  if (k === "AXIS_OF_ADVANCE" || k === "AXIS" || k === "AXES_OF_ADVANCE") return "axis";
  if (k === "OBJECTIVE" || k === "OBJ") return "OBJ";
  if (k === "ENGAGEMENT_AREA" || k === "EA") return "EA";
  if (k === "NAI") return "NAI";
  if (k === "TAI") return "TAI";
  if (k === "ASSEMBLY_AREA") return "AA";
  if (k === "SUPPORT_BY_FIRE") return "SBF";
  if (!k) {
    if (polygonPoints(item) || circleOf(item)) return "OBJ";
    if (linePoints(item)) return "PL";
  }
  return k.toLowerCase();
}

function collectCoaItems(coaState) {
  const out = [];
  const seen = new Set();
  const add = (item, source) => {
    if (!item || typeof item !== "object" || seen.has(item)) return;
    seen.add(item);
    out.push({ item, source });
  };
  const visit = (st, depth = 0) => {
    if (!st || depth > 3) return;
    if (Array.isArray(st)) { st.forEach((x) => { if (x && typeof x === "object" && (x.graphics || x.fscmZones || x.zones || x.phases)) visit(x, depth + 1); else add(x, "list"); }); return; }
    if (typeof st !== "object") return;
    for (const k of ["graphics", "coaGraphics", "controlMeasures"]) asArray(st[k]).forEach((g) => add(g, "graphics"));
    for (const k of ["fscmZones", "fscm", "zones", "fireSupportCoordinationMeasures"]) {
      const v = st[k];
      if (Array.isArray(v)) asArray(v).forEach((g) => add(g, "fscm"));
      else if (v && typeof v === "object") {
        if (Array.isArray(v.zones)) asArray(v.zones).forEach((g) => add(g, "fscm"));
        else if (Array.isArray(v.fscmZones)) asArray(v.fscmZones).forEach((g) => add(g, "fscm"));
      }
    }
    for (const k of ["phaseLines", "lines"]) asArray(st[k]).forEach((g) => add({ kind: g.kind ?? "phase_line", ...g }, "lines"));
    asArray(st.boundaries).forEach((g) => add({ ...g, kind: g.kind ?? "boundary" }, "boundaries"));
    for (const k of ["axes", "axesOfAdvance"]) asArray(st[k]).forEach((g) => add({ ...g, kind: g.kind ?? "axis_of_advance" }, "axes"));
    asArray(st.objectives).forEach((g) => add({ ...g, kind: g.kind ?? "objective" }, "objectives"));
    if (st.plan && typeof st.plan === "object") visit(st.plan, depth + 1);
    if (st.coa && typeof st.coa === "object") visit(st.coa, depth + 1);
    if (Array.isArray(st.plans)) visit(st.plans, depth + 1);
    if (Array.isArray(st.coas)) visit(st.coas, depth + 1);
    // одиночный элемент
    if (!out.length && (kindToken(st) || linePoints(st) || polygonPoints(st)) && !st.graphics && !st.fscmZones) add(st, "single");
  };
  visit(coaState);
  return out;
}

function nameOf(item) {
  const generic = new Set([item?.kindLabelRu].filter((v) => typeof v === "string"));
  for (const k of ["name", "nameRu", "label", "labelRu", "code", "shortName"]) {
    if (k === "labelRu" && generic.has(item.labelRu)) continue;
    if (typeof item?.[k] === "string" && item[k].trim()) return item[k].trim();
  }
  return "";
}

function lineLabel(kind, item) {
  const nm = nameOf(item);
  if (kind === "LD") return nm && !/^LD$/i.test(nm) ? "LD " + nm : "LD";
  if (kind === "LOA") return nm && !/^LOA$/i.test(nm) ? "LOA " + nm : "LOA";
  if (kind === "PL") {
    if (/^PL\b/i.test(nm)) return nm.toUpperCase().startsWith("PL") ? nm : "PL " + nm;
    return nm ? "PL " + nm : "PL";
  }
  return nm || kind;
}

// ---------------------------------------------------------------------------
// Рисование COA / FSCM
// ---------------------------------------------------------------------------

function drawEndLabels(ctx, pts, text, color, offset = 12) {
  if (pts.length < 2) return;
  const a = pts[0]; const b = pts[1];
  const y = pts[pts.length - 1]; const z = pts[pts.length - 2];
  const a1 = Math.atan2(a.y - b.y, a.x - b.x);
  const a2 = Math.atan2(y.y - z.y, y.x - z.x);
  haloText(ctx, text, a.x + Math.cos(a1) * offset, a.y + Math.sin(a1) * offset - 8, color, "700 12px sans-serif");
  haloText(ctx, text, y.x + Math.cos(a2) * offset, y.y + Math.sin(a2) * offset - 8, color, "700 12px sans-serif");
}

function drawControlLine(ctx, pts, kind, item) {
  const label = lineLabel(kind, item);
  const dash = kind === "LD" ? [10, 5] : [];
  strokeWithHalo(ctx, pts, CONTROL_LINE, 2.2, dash);
  // короткие перпендикулярные засечки на концах рубежа (APP-6)
  setDash(ctx, []);
  ctx.strokeStyle = CONTROL_LINE;
  ctx.lineWidth = 2;
  const ends = [[pts[0], pts[1]], [pts[pts.length - 1], pts[pts.length - 2]]];
  for (const [p, q] of ends) {
    const ang = Math.atan2(q.y - p.y, q.x - p.x) + Math.PI / 2;
    ctx.beginPath();
    ctx.moveTo(p.x - Math.cos(ang) * 7, p.y - Math.sin(ang) * 7);
    ctx.lineTo(p.x + Math.cos(ang) * 7, p.y + Math.sin(ang) * 7);
    ctx.stroke();
  }
  drawEndLabels(ctx, pts, label, LABEL_LIGHT, 14);
  if (kind === "PL" && pts.length >= 2) {
    const m = polylineMid(pts);
    if (m) haloText(ctx, label, m.x, m.y - 11, LABEL_LIGHT, "700 12px sans-serif");
  }
}

const ECHELON_MARK = Object.freeze({
  team: "∅", crew: "∅",
  squad: "•", отделение: "•",
  section: "••",
  platoon: "•••", взвод: "•••",
  company: "|", рота: "|", battery: "|", батарея: "|", troop: "|",
  battalion: "||", батальон: "||", squadron: "||", дивизион: "||",
  regiment: "|||", полк: "|||",
  brigade: "X", бригада: "X",
  division: "XX", дивизия: "XX",
});

function echelonMark(item) {
  const e = item?.echelon ?? item?.level ?? item?.echelonMark ?? null;
  if (typeof e === "string") {
    const key = e.trim().toLowerCase();
    if (ECHELON_MARK[key]) return ECHELON_MARK[key];
    if (/^[•|X∅]+$/.test(e.trim())) return e.trim();
  }
  return "||";
}

function drawBoundary(ctx, pts, item) {
  // светлая кромка + тёмная линия, чтобы читалось и на тёмной топооснове, и на спутнике
  setDash(ctx, []);
  tracePath(ctx, pts, false);
  ctx.lineWidth = 5.5;
  ctx.strokeStyle = BOUNDARY_EDGE;
  ctx.stroke();
  tracePath(ctx, pts, false);
  ctx.lineWidth = 2.4;
  ctx.strokeStyle = BOUNDARY;
  ctx.stroke();
  const m = polylineMid(pts);
  if (!m) return;
  const mark = echelonMark(item);
  // знак эшелона поперёк линии
  let ang = m.angle;
  if (ang > Math.PI / 2 || ang < -Math.PI / 2) ang += Math.PI;
  safeCall(ctx, "save");
  safeCall(ctx, "translate", m.x, m.y);
  safeCall(ctx, "rotate", ang);
  if (/^•+$/.test(mark)) {
    const n = mark.length;
    for (let i = 0; i < n; i++) {
      const yy = (i - (n - 1) / 2) * 7;
      ctx.beginPath();
      ctx.arc(0, yy, 2.6, 0, Math.PI * 2);
      ctx.fillStyle = BOUNDARY;
      ctx.fill();
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = BOUNDARY_EDGE;
      ctx.stroke();
    }
  } else {
    haloText(ctx, mark, 0, 0, BOUNDARY_EDGE, "700 13px sans-serif");
  }
  safeCall(ctx, "restore");
  const left = item?.leftLabel ?? item?.left ?? item?.unitLeft ?? null;
  const right = item?.rightLabel ?? item?.right ?? item?.unitRight ?? null;
  const nx = -Math.sin(m.angle); const ny = Math.cos(m.angle);
  if (typeof left === "string") haloText(ctx, left, m.x + nx * 22, m.y + ny * 22, LABEL_LIGHT, "600 11px sans-serif");
  if (typeof right === "string") haloText(ctx, right, m.x - nx * 22, m.y - ny * 22, LABEL_LIGHT, "600 11px sans-serif");
  const nm = nameOf(item);
  if (nm && !left && !right) haloText(ctx, nm, m.x + nx * 20, m.y + ny * 20, LABEL_LIGHT, "600 11px sans-serif");
}

function drawFscmLine(ctx, pts, kind, item) {
  const color = kind === "RFL" ? RFL_COLOR : "#F4F7FB";
  const dash = kind === "CFL" ? [12, 6] : [];
  if (kind !== "RFL") {
    // тёмная линия с светлой кромкой
    setDash(ctx, []);
    tracePath(ctx, pts, false);
    ctx.lineWidth = 6;
    ctx.strokeStyle = "rgba(244, 247, 251, 0.9)";
    ctx.stroke();
  }
  strokeWithHalo(ctx, pts, kind === "RFL" ? RFL_COLOR : CFL_COLOR, kind === "FSCL" ? 3 : 2.4, dash);
  const nm = nameOf(item);
  const text = nm && nm.toUpperCase() !== kind ? kind + " " + nm : kind;
  drawEndLabels(ctx, pts, text, kind === "RFL" ? "#FF8A80" : LABEL_LIGHT, 16);
}

function areaGeometry(item, view, opts) {
  const poly = polygonPoints(item);
  if (poly && item.shape !== "circle") {
    const pts = projectList(poly, view, opts);
    if (pts.length >= 3) return { type: "polygon", pts, center: centroid(pts) };
  }
  const c = circleOf(item);
  if (c) {
    const norm = normalizeOverlayPosition(c.center, view, opts);
    const s = projectOverlayPoint(norm, view, opts);
    const r = metersToPx(norm, c.radiusM, view, opts);
    if (s && r) return { type: "circle", center: s, r, pts: null };
  }
  if (poly) {
    const pts = projectList(poly, view, opts);
    if (pts.length >= 3) return { type: "polygon", pts, center: centroid(pts) };
  }
  return null;
}

function traceArea(ctx, g) {
  if (g.type === "circle") {
    ctx.beginPath();
    ctx.arc(g.center.x, g.center.y, g.r, 0, Math.PI * 2);
    ctx.closePath();
  } else {
    tracePath(ctx, g.pts, true);
  }
}

function areaBounds(g) {
  if (g.type === "circle") return { minX: g.center.x - g.r, maxX: g.center.x + g.r, minY: g.center.y - g.r, maxY: g.center.y + g.r };
  const xs = g.pts.map((p) => p.x); const ys = g.pts.map((p) => p.y);
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) };
}

function insideArea(g, x, y) {
  if (g.type === "circle") return Math.hypot(x - g.center.x, y - g.center.y) <= g.r;
  return pointInPolygon(x, y, g.pts);
}

function drawHatch(ctx, g, color, spacing = 9) {
  const b = areaBounds(g);
  safeCall(ctx, "save");
  traceArea(ctx, g);
  const clipped = typeof ctx.clip === "function";
  if (clipped) ctx.clip();
  setDash(ctx, []);
  ctx.lineWidth = 1.2;
  ctx.strokeStyle = color;
  const h = b.maxY - b.minY;
  ctx.beginPath();
  for (let x = b.minX - h; x <= b.maxX; x += spacing) {
    if (!clipped) {
      // без clip — рисуем только отрезки, середина которых внутри области
      const steps = 24;
      for (let s = 0; s < steps; s++) {
        const t0 = s / steps; const t1 = (s + 1) / steps;
        const x0 = x + h * t0; const y0 = b.maxY - h * t0;
        const x1 = x + h * t1; const y1 = b.maxY - h * t1;
        if (insideArea(g, (x0 + x1) / 2, (y0 + y1) / 2)) { ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); }
      }
    } else {
      ctx.moveTo(x, b.maxY);
      ctx.lineTo(x + h, b.minY);
    }
  }
  ctx.stroke();
  safeCall(ctx, "restore");
}

function drawAreaOutline(ctx, g, color, width, dash, fill) {
  setDash(ctx, []);
  traceArea(ctx, g);
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  traceArea(ctx, g);
  ctx.lineWidth = width + 3;
  ctx.strokeStyle = HALO;
  ctx.stroke();
  traceArea(ctx, g);
  setDash(ctx, dash || []);
  ctx.lineWidth = width;
  ctx.strokeStyle = color;
  ctx.stroke();
  setDash(ctx, []);
}

function drawNfa(ctx, g, item) {
  drawAreaOutline(ctx, g, NFA_COLOR, 2.2, [], "rgba(229, 57, 53, 0.10)");
  drawHatch(ctx, g, "rgba(229, 57, 53, 0.75)", 9);
  const nm = nameOf(item);
  haloText(ctx, nm && nm.toUpperCase() !== "NFA" ? "NFA " + nm : "NFA", g.center.x, g.center.y, "#FF8A80", "800 13px sans-serif");
}

function drawAca(ctx, g, item) {
  drawAreaOutline(ctx, g, ACA_COLOR, 2.2, [10, 4, 2, 4], "rgba(199, 146, 234, 0.08)");
  const parts = ["ACA"];
  const nm = nameOf(item);
  if (nm && nm.toUpperCase() !== "ACA") parts.push(nm);
  const lo = item.minAltitudeM ?? item.minAltM ?? item.altitudeMinM ?? item.floorM;
  const hi = item.maxAltitudeM ?? item.maxAltM ?? item.altitudeMaxM ?? item.ceilingM;
  if (isNum(lo) || isNum(hi)) parts.push((isNum(lo) ? lo : "0") + "–" + (isNum(hi) ? hi : "∞") + " м");
  haloText(ctx, parts.join(" "), g.center.x, g.center.y - 7, "#E6D0FA", "800 13px sans-serif");
  const time = item.timeLabel ?? item.effectiveTime ?? item.time ?? null;
  if (typeof time === "string" && time) haloText(ctx, time, g.center.x, g.center.y + 9, "#E6D0FA", "600 11px sans-serif");
}

function drawGenericArea(ctx, g, item, kind) {
  const color = kind === "RFA" ? "#FFD166" : (kind === "FFA" ? "#7CF29A" : sideColor(item.side));
  drawAreaOutline(ctx, g, color, 2, kind === "RFA" ? [6, 4] : [], "rgba(255, 255, 255, 0.05)");
  const nm = nameOf(item);
  haloText(ctx, nm ? kind + " " + nm : kind, g.center.x, g.center.y, color, "700 12px sans-serif");
}

function drawAxis(ctx, pts, item) {
  if (pts.length < 2) return;
  const color = sideColor(item.side, AXIS_COLOR);
  const width = isNum(item.widthPx) ? item.widthPx : 16;
  const tip = pts[pts.length - 1];
  const prev = pts[pts.length - 2];
  const ang = Math.atan2(tip.y - prev.y, tip.x - prev.x);
  const headLen = width * 1.6;
  const headHalf = width * 1.05;
  const base = { x: tip.x - Math.cos(ang) * headLen, y: tip.y - Math.sin(ang) * headLen };
  const body = pts.slice(0, -1).concat([base]);
  // две параллельные линии древка с открытым хвостом
  const left = []; const right = [];
  for (let i = 0; i < body.length; i++) {
    const p = body[i];
    const a = body[Math.max(0, i - 1)]; const b = body[Math.min(body.length - 1, i + 1)];
    const t = Math.atan2(b.y - a.y, b.x - a.x);
    const nx = -Math.sin(t) * width / 2; const ny = Math.cos(t) * width / 2;
    left.push({ x: p.x + nx, y: p.y + ny });
    right.push({ x: p.x - nx, y: p.y - ny });
  }
  const outline = left.concat([
    { x: base.x - Math.sin(ang) * -headHalf * -1, y: base.y + Math.cos(ang) * -headHalf * -1 },
  ]);
  const lh = { x: base.x + Math.sin(ang) * headHalf, y: base.y - Math.cos(ang) * headHalf };
  const rh = { x: base.x - Math.sin(ang) * headHalf, y: base.y + Math.cos(ang) * headHalf };
  const poly = [...left, lh, tip, rh, ...right.reverse()];
  void outline;
  setDash(ctx, []);
  tracePath(ctx, poly, true);
  ctx.fillStyle = color === HOSTILE ? "rgba(255, 128, 128, 0.22)" : "rgba(128, 224, 255, 0.20)";
  ctx.fill();
  ctx.lineJoin = "round";
  tracePath(ctx, poly, true);
  ctx.lineWidth = 4.5;
  ctx.strokeStyle = HALO;
  ctx.stroke();
  tracePath(ctx, poly, true);
  ctx.lineWidth = 2.2;
  ctx.strokeStyle = color;
  ctx.stroke();
  const nm = nameOf(item);
  const m = polylineMid(body.length >= 2 ? body : pts);
  if (nm && m) haloText(ctx, nm, m.x, m.y, LABEL_LIGHT, "700 11px sans-serif");
}

function ellipsePath(ctx, cx, cy, rx, ry) {
  ctx.beginPath();
  if (typeof ctx.ellipse === "function") {
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
  } else {
    const steps = 40;
    for (let i = 0; i <= steps; i++) {
      const t = (i / steps) * Math.PI * 2;
      const x = cx + Math.cos(t) * rx; const y = cy + Math.sin(t) * ry;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
  }
  ctx.closePath();
}

function drawObjective(ctx, item, view, opts) {
  const color = sideColor(item.side, OBJ_COLOR);
  const nm = nameOf(item);
  const label = /^OBJ\b/i.test(nm) ? nm : (nm ? "OBJ " + nm : "OBJ");
  const poly = polygonPoints(item);
  if (poly && item.shape !== "circle" && item.shape !== "point") {
    const pts = projectList(poly, view, opts);
    if (pts.length < 3) return false;
    drawAreaOutline(ctx, { type: "polygon", pts, center: centroid(pts) }, color, 2.2, [], "rgba(128, 224, 255, 0.06)");
    const c = centroid(pts);
    haloText(ctx, label, c.x, c.y, LABEL_LIGHT, "800 12px sans-serif");
    return true;
  }
  const cpos = item.center ?? item.position ?? item.pos ?? item.mgrs ?? (Array.isArray(item.points) ? item.points[0] : null);
  const s = projectWorld(cpos, view, opts);
  if (!s) return false;
  let rx = 26; let ry = 17;
  const circ = circleOf(item);
  if (circ) {
    const r = metersToPx(normalizeOverlayPosition(circ.center, view, opts), circ.radiusM, view, opts);
    if (r) { rx = r; ry = r * 0.68; }
  }
  setDash(ctx, []);
  ellipsePath(ctx, s.x, s.y, rx, ry);
  ctx.fillStyle = "rgba(128, 224, 255, 0.07)";
  ctx.fill();
  ellipsePath(ctx, s.x, s.y, rx, ry);
  ctx.lineWidth = 5;
  ctx.strokeStyle = HALO;
  ctx.stroke();
  ellipsePath(ctx, s.x, s.y, rx, ry);
  ctx.lineWidth = 2.2;
  ctx.strokeStyle = color;
  ctx.stroke();
  haloText(ctx, label, s.x, s.y, LABEL_LIGHT, "800 12px sans-serif");
  return true;
}

/**
 * drawCoaFscmOverlay(ctx, view, coaState, opts)
 */
export function drawCoaFscmOverlay(ctx, view, coaState, opts = {}) {
  const result = { drawn: 0, kinds: {} };
  if (!ctx || !view || typeof view.worldToScreen !== "function" || !coaState || typeof coaState !== "object") return result;
  opts = opts || {};
  try {
    safeCall(ctx, "save");
    const items = collectCoaItems(coaState);
    // порядок: площадные меры снизу, линии и оси сверху
    const order = { NFA: 0, ACA: 0, RFA: 0, FFA: 0, OBJ: 1, EA: 1, boundary: 2, PL: 3, LD: 3, LOA: 3, CFL: 3, FSCL: 3, RFL: 3, axis: 4 };
    const prepared = items.map((e) => ({ ...e, kind: classifyCoa(e.item) }))
      .sort((a, b) => (order[a.kind] ?? 2) - (order[b.kind] ?? 2));
    for (const { item, kind } of prepared) {
      if (item.hidden === true || item.visible === false) continue;
      if (opts.side && item.side && item.side !== "both" && item.side !== opts.side) continue;
      let ok = false;
      const lp = linePoints(item);
      const pts = lp ? projectList(lp, view, opts) : [];
      if (["PL", "LD", "LOA"].includes(kind) && pts.length >= 2) { drawControlLine(ctx, pts, kind, item); ok = true; }
      else if (kind === "boundary" && pts.length >= 2) { drawBoundary(ctx, pts, item); ok = true; }
      else if (["CFL", "FSCL", "RFL"].includes(kind) && pts.length >= 2) { drawFscmLine(ctx, pts, kind, item); ok = true; }
      else if (kind === "axis" && pts.length >= 2) { drawAxis(ctx, pts, item); ok = true; }
      else if (kind === "NFA" || kind === "ACA" || kind === "RFA" || kind === "FFA") {
        const g = areaGeometry(item, view, opts);
        if (g) {
          if (kind === "NFA") drawNfa(ctx, g, item);
          else if (kind === "ACA") drawAca(ctx, g, item);
          else drawGenericArea(ctx, g, item, kind);
          ok = true;
        } else if (pts.length >= 2 && kind === "ACA") {
          drawFscmLine(ctx, pts, "CFL", { ...item, name: "ACA" }); ok = true;
        }
      } else if (kind === "OBJ") { ok = drawObjective(ctx, item, view, opts); }
      else if (kind === "EA") {
        const g = areaGeometry(item, view, opts);
        if (g) { drawIstarZoneShape(ctx, g, "EA", item, 0); ok = true; }
      }
      if (ok) { result.drawn += 1; result.kinds[kind] = (result.kinds[kind] ?? 0) + 1; }
    }
    safeCall(ctx, "restore");
  } catch {
    safeCall(ctx, "restore");
  }
  return result;
}

// ---------------------------------------------------------------------------
// ISTAR
// ---------------------------------------------------------------------------

function istarKind(z) {
  const blob = [z?.kind, z?.type, z?.zoneType, z?.category, z?.id, z?.name, z?.label]
    .filter((s) => typeof s === "string" || typeof s === "number").join(" ").toUpperCase();
  if (/\bEA\b|EA[-_ ]?\d|ENGAGEMENT|KILL|ЗОНА ПОРАЖ/.test(blob)) return "EA";
  if (/TAI|ЦЕЛЕВ/.test(blob)) return "TAI";
  return "NAI";
}

function collectIstarZones(istarState) {
  const out = [];
  const seen = new Set();
  const add = (z, forcedKind) => {
    if (!z || typeof z !== "object" || seen.has(z)) return;
    seen.add(z);
    out.push(forcedKind && !kindToken(z) ? { ...z, kind: forcedKind } : z);
  };
  const visit = (st, depth = 0) => {
    if (!st || depth > 3) return;
    if (Array.isArray(st)) { st.forEach((z) => add(z)); return; }
    if (typeof st !== "object") return;
    for (const k of ["zones", "istarZones", "areas"]) asArray(st[k]).forEach((z) => add(z));
    asArray(st.nai).forEach((z) => add(z, "NAI"));
    asArray(st.tais).forEach((z) => add(z, "TAI"));
    asArray(st.tai).forEach((z) => add(z, "TAI"));
    for (const k of ["ea", "eas", "engagementAreas"]) asArray(st[k]).forEach((z) => add(z, "EA"));
    if (st.intel && typeof st.intel === "object") visit(st.intel, depth + 1);
    if (st.istar && typeof st.istar === "object") visit(st.istar, depth + 1);
    if (!out.length && (polygonPoints(st) || circleOf(st))) add(st);
  };
  visit(istarState);
  return out;
}

function istarLabel(z, kind, counters) {
  counters[kind] = (counters[kind] ?? 0) + 1;
  for (const k of ["label", "name", "id"]) {
    const v = z?.[k];
    if (typeof v === "string") {
      const m = v.toUpperCase().match(/\b(NAI|TAI|EA)\s*[-_ ]?\s*(\d+)\b/);
      if (m) return m[1] + "-" + m[2];
    }
  }
  if (typeof z?.number === "number") return kind + "-" + z.number;
  return kind + "-" + counters[kind];
}

function observationStatus(z) {
  const raw = z?.observationStatus ?? z?.watchStatus ?? z?.status ?? (z?.active === false ? "inactive" : null);
  if (raw === undefined || raw === null) return null;
  const key = String(raw).toLowerCase();
  return { key, labelRu: STATUS_RU[key] ?? String(raw) };
}

function statusColor(key, base) {
  if (key === "confirmed" || key === "triggered") return "#7CF29A";
  if (key === "pending" || key === "planned") return "#C9D3DF";
  if (key === "inactive" || key === "closed") return "#8A94A3";
  return base;
}

function sensorInfo(z, istarState) {
  const s = z?.sensor ?? z?.uav ?? z?.observer ?? null;
  let pos = z?.sensorPosition ?? z?.uavPosition ?? z?.observerPosition ?? (s && typeof s === "object" ? (s.position ?? s.pos ?? null) : null);
  let bearing = z?.sensorBearingDeg ?? z?.bearingDeg ?? z?.directionDeg ?? z?.bearing ?? (s && typeof s === "object" ? (s.bearingDeg ?? s.headingDeg ?? s.bearing) : null);
  if (!pos && s && typeof s === "string" && istarState && Array.isArray(istarState.uavs)) {
    const u = istarState.uavs.find((x) => x && String(x.id) === s);
    if (u) { pos = u.position ?? u.pos ?? null; if (!isNum(bearing)) bearing = u.headingDeg ?? u.bearingDeg; }
  }
  if (!pos && Array.isArray(z?.watchers) && istarState && Array.isArray(istarState.uavs)) {
    const u = istarState.uavs.find((x) => x && z.watchers.map(String).includes(String(x.id)) && ["transit", "on_station", "returning"].includes(x.status));
    if (u) { pos = u.position ?? null; if (!isNum(bearing)) bearing = u.headingDeg; }
  }
  return { pos, bearing: isNum(bearing) ? bearing : (isNum(Number(bearing)) && bearing !== null && bearing !== "" ? Number(bearing) : null) };
}

function drawSensorDirection(ctx, g, z, istarState, view, opts, color) {
  const info = sensorInfo(z, istarState);
  const c = g.center;
  const sp = info.pos ? projectWorld(info.pos, view, opts) : null;
  let ang = null;
  let from = null;
  if (sp) {
    ang = Math.atan2(c.y - sp.y, c.x - sp.x);
    from = sp;
  } else if (info.bearing !== null) {
    // азимут: 0° — север (вверх экрана), по часовой
    const rad = ((info.bearing - 90) * Math.PI) / 180;
    const ext = g.type === "circle" ? g.r : Math.max(...g.pts.map((p) => Math.hypot(p.x - c.x, p.y - c.y)));
    from = { x: c.x - Math.cos(rad) * (ext + 46), y: c.y - Math.sin(rad) * (ext + 46) };
    ang = rad;
  }
  if (ang === null || !from) return false;
  // сектор обзора сенсора
  const half = (14 * Math.PI) / 180;
  const reach = Math.hypot(c.x - from.x, c.y - from.y) + (g.type === "circle" ? g.r * 0.2 : 6);
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.lineTo(from.x + Math.cos(ang - half) * reach, from.y + Math.sin(ang - half) * reach);
  ctx.lineTo(from.x + Math.cos(ang + half) * reach, from.y + Math.sin(ang + half) * reach);
  ctx.closePath();
  ctx.fillStyle = "rgba(124, 242, 154, 0.10)";
  ctx.fill();
  setDash(ctx, [5, 4]);
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.lineTo(c.x, c.y);
  ctx.lineWidth = 1.6;
  ctx.strokeStyle = color;
  ctx.stroke();
  setDash(ctx, []);
  // наконечник у границы зоны
  const edgeDist = Math.max(0, Math.hypot(c.x - from.x, c.y - from.y) - (g.type === "circle" ? g.r : 0));
  const ax = from.x + Math.cos(ang) * (sp ? edgeDist : Math.hypot(c.x - from.x, c.y - from.y) - (g.type === "circle" ? g.r : 4));
  const ay = from.y + Math.sin(ang) * (sp ? edgeDist : Math.hypot(c.x - from.x, c.y - from.y) - (g.type === "circle" ? g.r : 4));
  ctx.beginPath();
  ctx.moveTo(ax, ay);
  ctx.lineTo(ax - 9 * Math.cos(ang - 0.4), ay - 9 * Math.sin(ang - 0.4));
  ctx.lineTo(ax - 9 * Math.cos(ang + 0.4), ay - 9 * Math.sin(ang + 0.4));
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  if (sp) {
    // условный знак БпЛА в позиции сенсора
    ctx.beginPath();
    ctx.moveTo(sp.x, sp.y - 6); ctx.lineTo(sp.x + 6, sp.y); ctx.lineTo(sp.x, sp.y + 6); ctx.lineTo(sp.x - 6, sp.y);
    ctx.closePath();
    ctx.fillStyle = "#0B1622";
    ctx.fill();
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = color;
    ctx.stroke();
  }
  return true;
}

function drawIstarZoneShape(ctx, g, kind, z, label, status) {
  const st = ISTAR_STYLE[kind] ?? ISTAR_STYLE.NAI;
  const inactive = z?.active === false;
  const color = status ? statusColor(status.key, st.stroke) : st.stroke;
  safeCall(ctx, "save");
  if (inactive) ctx.globalAlpha = 0.5;
  drawAreaOutline(ctx, g, color, kind === "EA" ? 2.4 : 2, inactive ? [2, 4] : st.dash, st.fill);
  if (kind === "EA") {
    // зона поражения: угловые засечки внутрь по вершинам / по кругу
    if (g.type === "polygon") {
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.6;
      for (const p of g.pts) {
        const a = Math.atan2(g.center.y - p.y, g.center.x - p.x);
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x + Math.cos(a) * 8, p.y + Math.sin(a) * 8);
        ctx.stroke();
      }
    }
  }
  const text = typeof label === "string" ? label : kind;
  haloText(ctx, text, g.center.x, g.center.y - (status ? 7 : 0), color, "800 12px sans-serif");
  if (status) haloText(ctx, status.labelRu, g.center.x, g.center.y + 8, LABEL_LIGHT, "600 10px sans-serif");
  safeCall(ctx, "restore");
}

/**
 * drawIstarOverlay(ctx, view, istarState, opts)
 */
export function drawIstarOverlay(ctx, view, istarState, opts = {}) {
  const result = { drawn: 0, labels: [], sensors: 0 };
  if (!ctx || !view || typeof view.worldToScreen !== "function" || !istarState || typeof istarState !== "object") return result;
  opts = opts || {};
  try {
    safeCall(ctx, "save");
    const zones = collectIstarZones(istarState);
    const counters = {};
    for (const z of zones) {
      if (z.hidden === true || z.visible === false) continue;
      if (opts.side && z.side && z.side !== opts.side) continue;
      const kind = istarKind(z);
      const g = areaGeometry(z, view, opts);
      const label = istarLabel(z, kind, counters);
      if (!g) continue;
      const status = observationStatus(z);
      if (opts.showSensors !== false) {
        const col = (ISTAR_STYLE[kind] ?? ISTAR_STYLE.NAI).stroke;
        if (drawSensorDirection(ctx, g, z, Array.isArray(istarState) ? null : istarState, view, opts, col)) result.sensors += 1;
      }
      drawIstarZoneShape(ctx, g, kind, z, label, status);
      result.drawn += 1;
      result.labels.push(label);
    }
    safeCall(ctx, "restore");
  } catch {
    safeCall(ctx, "restore");
  }
  return result;
}

// ---------------------------------------------------------------------------
// Хит-тест
// ---------------------------------------------------------------------------

function hitForArea(g, sx, sy, radius) {
  if (!g) return null;
  if (g.type === "circle") {
    const d = Math.hypot(sx - g.center.x, sy - g.center.y);
    if (d <= g.r) return 0;
    return d - g.r <= radius ? d - g.r : null;
  }
  if (pointInPolygon(sx, sy, g.pts)) return 0;
  const d = distToPolyline(sx, sy, g.pts, true);
  return d <= radius ? d : null;
}

/**
 * hitTestCoaIstar(screenX, screenY, view, { coaState, istarState }, radiusPx = 28)
 */
export function hitTestCoaIstar(screenX, screenY, view, states = {}, radiusPx = 28) {
  if (!isNum(screenX) || !isNum(screenY) || !view || typeof view.worldToScreen !== "function") return null;
  const { coaState = null, istarState = null } = states || {};
  const radius = isNum(radiusPx) && radiusPx > 0 ? radiusPx : 28;
  const hits = [];
  const opts = {};
  try {
    for (const { item } of collectCoaItems(coaState)) {
      if (item.hidden === true || item.visible === false) continue;
      const kind = classifyCoa(item);
      let d = null;
      const lp = linePoints(item);
      if (lp && !["OBJ", "NFA", "ACA", "RFA", "FFA", "EA"].includes(kind)) {
        const pts = projectList(lp, view, opts);
        const dd = distToPolyline(screenX, screenY, pts, false);
        if (dd <= radius) d = dd;
      } else if (kind === "OBJ" && !(polygonPoints(item) && item.shape !== "circle" && item.shape !== "point")) {
        const cpos = item.center ?? item.position ?? item.pos ?? item.mgrs ?? null;
        const s = projectWorld(cpos, view, opts);
        if (s) { const dd = Math.hypot(s.x - screenX, s.y - screenY); if (dd <= radius + 20) d = Math.max(0, dd - 20); }
        if (d === null) d = hitForArea(areaGeometry(item, view, opts), screenX, screenY, radius);
      } else {
        d = hitForArea(areaGeometry(item, view, opts), screenX, screenY, radius);
      }
      if (d !== null) {
        const label = ["PL", "LD", "LOA"].includes(kind) ? lineLabel(kind, item) : (kind === "OBJ" ? ("OBJ " + nameOf(item)).trim() : (nameOf(item) || kind));
        hits.push({ layer: "coa", kind, id: item.id ?? null, label, item, distPx: d, screenX, screenY });
      }
    }
    const counters = {};
    for (const z of collectIstarZones(istarState)) {
      const kind = istarKind(z);
      const label = istarLabel(z, kind, counters);
      if (z.hidden === true || z.visible === false) continue;
      const d = hitForArea(areaGeometry(z, view, opts), screenX, screenY, radius);
      if (d !== null) hits.push({ layer: "istar", kind, id: z.id ?? null, label, item: z, distPx: d, screenX, screenY });
    }
  } catch {
    return null;
  }
  if (!hits.length) return null;
  hits.sort((a, b) => a.distPx - b.distPx);
  const best = hits[0];
  best.distPx = Math.round(best.distPx * 100) / 100;
  return best;
}

export default { COA_ISTAR_OVERLAY_CONTRACT_VERSION, drawCoaFscmOverlay, drawIstarOverlay, hitTestCoaIstar };
