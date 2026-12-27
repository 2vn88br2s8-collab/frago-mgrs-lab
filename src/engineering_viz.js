// src/engineering_viz.js — тактические знаки инженерных и фортификационных сооружений
// (APP-6D / Наказ №40): окопы (ячейка для стрельбы лёжа, окоп полного профиля, траншея),
// перекрытые щели / блиндажи, минные поля (ПТ / ПП / смешанные, проходы), невзрывные
// заграждения (проволока, надолбы «зубы дракона», лесные завалы) и противотанковые рвы.
//
// 100% офлайн: чистый ES-модуль без DOM, детерминированный SVG (легенда / карточки)
// и Canvas 2D (тактическая карта MGRS). Принимает сводку getEngineeringView(...)
// из ./engineering.js либо прямой массив инженерных объектов.

import { toUtm, latLonToUtm } from "./mgrs.js";

export const ENGINEERING_VIZ_CONTRACT_VERSION = "1.0.0";

// ---------------------------------------------------------------------------
// Каталог
// ---------------------------------------------------------------------------

export const ENGINEERING_CATEGORIES = Object.freeze({
  trenches: "Окопы",
  dugouts: "Блиндажи / перекрытые щели",
  minefields: "Минные заграждения",
  obstacles: "Невзрывные заграждения",
  ditches: "Противотанковые рвы",
});

export const ENGINEERING_SYMBOL_CATALOG = Object.freeze({
  hasty: Object.freeze({ id: "hasty", category: "trenches", nameRu: "Ячейка для стрельбы лёжа", geometry: "point" }),
  standing_trench: Object.freeze({ id: "standing_trench", category: "trenches", nameRu: "Окоп полного профиля", geometry: "point" }),
  trench_line: Object.freeze({ id: "trench_line", category: "trenches", nameRu: "Линия окопов (траншея)", geometry: "line" }),
  overhead_cover: Object.freeze({ id: "overhead_cover", category: "dugouts", nameRu: "Перекрытая щель / блиндаж", geometry: "point" }),
  at_minefield: Object.freeze({ id: "at_minefield", category: "minefields", nameRu: "Противотанковое минное поле", geometry: "area" }),
  ap_minefield: Object.freeze({ id: "ap_minefield", category: "minefields", nameRu: "Противопехотное минное поле", geometry: "area" }),
  mixed_minefield: Object.freeze({ id: "mixed_minefield", category: "minefields", nameRu: "Смешанное минное поле", geometry: "area" }),
  wire: Object.freeze({ id: "wire", category: "obstacles", nameRu: "Проволочное заграждение", geometry: "line" }),
  dragons_teeth: Object.freeze({ id: "dragons_teeth", category: "obstacles", nameRu: "Надолбы («зубы дракона»)", geometry: "line" }),
  abatis: Object.freeze({ id: "abatis", category: "obstacles", nameRu: "Лесной завал", geometry: "line" }),
  at_ditch: Object.freeze({ id: "at_ditch", category: "ditches", nameRu: "Противотанковый ров", geometry: "line" }),
});

export const ENGINEERING_SIDE_COLORS = Object.freeze({
  zsu: Object.freeze({ stroke: "#1D6FD8", fill: "rgba(29, 111, 216, 0.14)", label: "ЗСУ" }),
  rf: Object.freeze({ stroke: "#D63636", fill: "rgba(214, 54, 54, 0.14)", label: "РФ" }),
  neutral: Object.freeze({ stroke: "#1E8E3E", fill: "rgba(30, 142, 62, 0.14)", label: "Нейтральные / инженерные" }),
});

const TYPE_ALIASES = Object.freeze({
  hasty: "hasty", hasty_position: "hasty", prone: "hasty", fighting_pit: "hasty",
  standing_trench: "standing_trench", trench: "standing_trench", standing: "standing_trench", full_profile_trench: "standing_trench",
  trench_line: "trench_line", trenchline: "trench_line", communication_trench: "trench_line",
  overhead_cover: "overhead_cover", dugout: "overhead_cover", bunker: "overhead_cover", covered_slot: "overhead_cover",
  at_minefield: "at_minefield", at: "at_minefield", antitank_minefield: "at_minefield",
  ap_minefield: "ap_minefield", ap: "ap_minefield", antipersonnel_minefield: "ap_minefield",
  mixed_minefield: "mixed_minefield", mixed: "mixed_minefield",
  wire: "wire", wire_obstacle: "wire", barbed_wire: "wire", concertina: "wire",
  dragons_teeth: "dragons_teeth", dragon_teeth: "dragons_teeth", dragonsteeth: "dragons_teeth",
  abatis: "abatis", abattis: "abatis",
  at_ditch: "at_ditch", antitank_ditch: "at_ditch", anti_tank_ditch: "at_ditch",
});

// ---------------------------------------------------------------------------
// Утилиты
// ---------------------------------------------------------------------------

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

export function normalizeEngineeringSide(side) {
  const s = String(side ?? "").trim().toLowerCase();
  if (["zsu", "ua", "ukr", "friendly", "blue", "friend", "own"].includes(s)) return "zsu";
  if (["rf", "ru", "rus", "hostile", "red", "enemy", "opfor"].includes(s)) return "rf";
  return "neutral";
}

/** Прогресс 0..1 из поля progress (0..1 или 0..100) либо null, если прогресса нет. */
export function normalizeProgress(obj) {
  if (!obj || typeof obj !== "object") return null;
  let p = obj.progress;
  if (!isNum(p) && isNum(obj.progressPct)) p = obj.progressPct;
  if (!isNum(p) && isNum(obj.completion)) p = obj.completion;
  if (!isNum(p)) return null;
  if (p > 1) p = p / 100;
  return clamp(p, 0, 1);
}

function bearingOf(obj) {
  for (const k of ["bearingDeg", "facingDeg", "directionDeg", "orientationDeg", "bearing", "facing"]) {
    if (isNum(obj?.[k])) return ((obj[k] % 360) + 360) % 360;
  }
  return 0;
}

function rawTypeOf(obj) {
  return String(obj?.vizType ?? obj?.engineeringType ?? obj?.obstacleType ?? obj?.kind ?? obj?.type ?? obj?.mineType ?? obj?.stage ?? "").trim().toLowerCase();
}

/** Канонический тип знака для инженерного объекта или null. */
export function classifyEngineeringObject(obj, hint = null) {
  if (!obj || typeof obj !== "object") return null;
  const cands = [obj.vizType, obj.engineeringType, obj.obstacleType, obj.type, obj.kind, obj.mineType];
  for (const c of cands) {
    const k = String(c ?? "").trim().toLowerCase();
    if (TYPE_ALIASES[k]) return TYPE_ALIASES[k];
  }
  if (hint === "minefield" || obj.mineType !== undefined || obj.shape === "circle" || obj.shape === "strip" || Array.isArray(obj.polygon) || obj.radiusM !== undefined && obj.center) {
    const mt = String(obj.mineType ?? obj.type ?? "mixed").toLowerCase();
    return TYPE_ALIASES[mt] && TYPE_ALIASES[mt].endsWith("minefield") ? TYPE_ALIASES[mt] : "mixed_minefield";
  }
  if (hint === "fortification" || obj.stage !== undefined) {
    const st = String(obj.stage ?? "").toLowerCase();
    if (st === "overhead_cover") return "overhead_cover";
    if (st === "standing_trench") return "standing_trench";
    if (st === "hasty") return "hasty";
    // stage "none": работы начаты, но ячейка ещё не готова — показываем ячейку в процессе
    if (obj.active || (isNum(obj.progress) && obj.progress > 0)) return "hasty";
    return null;
  }
  const t = rawTypeOf(obj);
  return TYPE_ALIASES[t] || null;
}

// ---------------------------------------------------------------------------
// Координаты и проекция
// ---------------------------------------------------------------------------

/** Нормализует точку: возвращает исходный объект/строку, пригодный для project. */
function pointOf(obj) {
  if (obj === null || obj === undefined) return null;
  if (typeof obj === "string" || Array.isArray(obj)) return obj;
  if (typeof obj !== "object") return null;
  return obj;
}

function fallbackProject(p) {
  if (p === null || p === undefined) return { x: NaN, y: NaN };
  if (Array.isArray(p) && p.length >= 2 && isNum(p[0]) && isNum(p[1])) return { x: p[0], y: -p[1] };
  if (typeof p === "string") {
    try { const u = toUtm(p); return { x: u.eastingM, y: -u.northingM }; } catch { return { x: NaN, y: NaN }; }
  }
  if (typeof p !== "object") return { x: NaN, y: NaN };
  if (isNum(p.x) && isNum(p.y) && !(isNum(p.easting) || isNum(p.northing))) return { x: p.x, y: p.y };
  if (isNum(p.easting)) {
    const n = isNum(p.northing) ? p.northing : p.northingM;
    if (isNum(n)) return { x: p.easting, y: -n };
  }
  if (isNum(p.eastingM) && isNum(p.northingM)) return { x: p.eastingM, y: -p.northingM };
  if (isNum(p.x) && isNum(p.y)) return { x: p.x, y: p.y };
  if (typeof p.mgrs === "string") {
    try { const u = toUtm(p.mgrs); return { x: u.eastingM, y: -u.northingM }; } catch { /* дальше */ }
  }
  if (isNum(p.lon) && isNum(p.lat)) return { x: p.lon * 111320 * Math.cos((p.lat * Math.PI) / 180), y: -p.lat * 110540 };
  for (const k of ["position", "pos", "center", "location"]) {
    if (p[k] !== undefined && p[k] !== p) return fallbackProject(p[k]);
  }
  return { x: NaN, y: NaN };
}

function makeProjector(options) {
  const userProject = typeof options.project === "function" ? options.project : null;
  return (p) => {
    const src = pointOf(p);
    if (src === null) return { x: NaN, y: NaN };
    if (userProject) {
      try {
        const r = userProject(src);
        if (r && isNum(r.x) && isNum(r.y)) return { x: r.x, y: r.y };
      } catch { /* fallback */ }
      if (typeof src === "object" && !Array.isArray(src)) {
        // точка могла прийти обёрнутой
        for (const k of ["position", "pos"]) {
          if (src[k]) {
            try { const r = userProject(src[k]); if (r && isNum(r.x) && isNum(r.y)) return { x: r.x, y: r.y }; } catch { /* ignore */ }
          }
        }
      }
    }
    return fallbackProject(src);
  };
}

function finitePt(p) { return p && isNum(p.x) && isNum(p.y); }

function polylineOf(obj) {
  const arr = Array.isArray(obj.line) ? obj.line : Array.isArray(obj.polyline) ? obj.polyline
    : Array.isArray(obj.points) ? obj.points : Array.isArray(obj.vertices) ? obj.vertices
    : Array.isArray(obj.path) ? obj.path : null;
  if (arr && arr.length >= 2) return arr;
  if (obj.start && obj.end) return [obj.start, obj.end];
  if (obj.from && obj.to) return [obj.from, obj.to];
  return null;
}

function anchorOf(obj) {
  return obj.position ?? obj.center ?? obj.pos ?? obj.location ?? (isNum(obj.x) || isNum(obj.easting) || isNum(obj.lat) || typeof obj.mgrs === "string" ? obj : null);
}

// Экранный базис: направление «на противника» по азимуту (0 — север, по часовой).
function dirOf(bearingDeg) {
  const a = (bearingDeg * Math.PI) / 180;
  return { x: Math.sin(a), y: -Math.cos(a) };
}

// ---------------------------------------------------------------------------
// Сбор объектов
// ---------------------------------------------------------------------------

function collectEngineeringObjects(input) {
  const out = [];
  if (!input) return out;
  if (Array.isArray(input)) {
    for (const o of input) if (o && typeof o === "object") out.push({ obj: o, hint: null });
    return out;
  }
  if (typeof input !== "object") return out;
  const push = (arr, hint) => { if (Array.isArray(arr)) for (const o of arr) if (o && typeof o === "object") out.push({ obj: o, hint }); };
  push(input.fortifications, "fortification");
  push(input.minefields, "minefield");
  push(input.obstacles, "obstacle");
  push(input.nonExplosiveObstacles, "obstacle");
  push(input.ditches, "obstacle");
  push(input.trenchLines, "obstacle");
  push(input.objects, null);
  push(input.items, null);
  if (Array.isArray(input.breaches)) out.breaches = input.breaches;
  return out;
}

// ---------------------------------------------------------------------------
// Спецификация оверлея
// ---------------------------------------------------------------------------

/**
 * buildEngineeringOverlaySpec(input, options)
 * input: сводка getEngineeringView(...) | состояние engineering | массив объектов.
 * options: { project(point)->{x,y}, pxPerMeter, viewerSide, showLabels, defaultSizePx }
 * Возвращает { contractVersion, items: [...] } в экранных координатах.
 */
export function buildEngineeringOverlaySpec(input, options = {}) {
  const project = makeProjector(options);
  const ppm = isNum(options.pxPerMeter) && options.pxPerMeter > 0 ? options.pxPerMeter : 1;
  const baseSize = isNum(options.defaultSizePx) ? options.defaultSizePx : 28;
  const collected = collectEngineeringObjects(input);
  const breaches = collected.breaches || (input && !Array.isArray(input) && Array.isArray(input.breaches) ? input.breaches : []);
  const items = [];

  for (const { obj, hint } of collected) {
    const type = classifyEngineeringObject(obj, hint);
    if (!type) continue;
    if (obj.hidden === true || obj.visible === false) continue;
    const meta = ENGINEERING_SYMBOL_CATALOG[type];
    const side = normalizeEngineeringSide(obj.side ?? obj.affiliation ?? obj.owner);
    const colors = ENGINEERING_SIDE_COLORS[side];
    const progress = normalizeProgress(obj);
    const bearingDeg = bearingOf(obj);
    const item = {
      id: obj.id ?? null,
      type,
      category: meta.category,
      nameRu: meta.nameRu,
      side,
      color: colors.stroke,
      fill: colors.fill,
      bearingDeg,
      progress,
      inProgress: progress !== null && progress < 1 && obj.active !== false && obj.completed !== true,
      label: typeof obj.label === "string" ? obj.label : (typeof obj.nameRu === "string" ? obj.nameRu : null),
      source: obj,
    };

    const isFortStage = type === "hasty" || type === "standing_trench" || type === "overhead_cover";
    if (isFortStage) {
      // Фортификация отделения — линия окопов вдоль фронта (fort.line / polyline / points),
      // либо legacy-точка: синтезируем короткий отрезок поперёк facingDeg.
      const raw = polylineOf(obj);
      let pts = raw ? raw.map(project).filter(finitePt) : null;
      item.synthesizedLine = false;
      if (!pts || pts.length < 2) {
        const a = anchorOf(obj);
        const c = a ? project(a) : { x: NaN, y: NaN };
        if (!finitePt(c)) continue;
        const lenM = isNum(obj.lengthM) ? obj.lengthM : isNum(obj.length) ? obj.length : isNum(obj.frontM) ? obj.frontM : 40;
        const half = (lenM * ppm) / 2;
        const d = dirOf(bearingDeg);
        const t = { x: -d.y, y: d.x };
        pts = [{ x: c.x - t.x * half, y: c.y - t.y * half }, { x: c.x + t.x * half, y: c.y + t.y * half }];
        item.synthesizedLine = true;
      }
      item.geometry = "line";
      item.points = pts.map((q) => ({ x: r2(q.x), y: r2(q.y) }));
      item.center = midpointOfPolyline(item.points);
      item.coverDistanceM = isNum(obj.coverDistanceM) ? obj.coverDistanceM : 10;
      item.coverDistancePx = r2(Math.max(3, item.coverDistanceM * ppm));
      let lenPx = 0;
      for (let i = 1; i < item.points.length; i++) lenPx += Math.hypot(item.points[i].x - item.points[i - 1].x, item.points[i].y - item.points[i - 1].y);
      item.lengthPx = r2(lenPx);
    } else if (meta.geometry === "point") {
      item.geometry = "point";
      const c = project(anchorOf(obj));
      if (!finitePt(c)) continue;
      const radiusM = isNum(obj.radiusM) ? obj.radiusM : null;
      let size = baseSize;
      if (radiusM && options.scaleToRadius) size = clamp(radiusM * ppm * 1.2, 16, 72);
      item.center = { x: r2(c.x), y: r2(c.y) };
      item.sizePx = r2(size);
    } else if (meta.geometry === "line") {
      item.geometry = "line";
      let pts = null;
      const raw = polylineOf(obj);
      if (raw) {
        pts = raw.map(project).filter(finitePt);
      } else {
        const a = anchorOf(obj);
        const c = a ? project(a) : { x: NaN, y: NaN };
        if (finitePt(c)) {
          const lenM = isNum(obj.lengthM) ? obj.lengthM : isNum(obj.length) ? obj.length : 60;
          const half = (lenM * ppm) / 2;
          // линия перпендикулярна направлению на противника
          const d = dirOf(bearingDeg);
          const t = { x: -d.y, y: d.x };
          pts = [{ x: c.x - t.x * half, y: c.y - t.y * half }, { x: c.x + t.x * half, y: c.y + t.y * half }];
        }
      }
      if (!pts || pts.length < 2) continue;
      item.points = pts.map((p) => ({ x: r2(p.x), y: r2(p.y) }));
      item.center = midpointOfPolyline(item.points);
    } else {
      // минное поле
      item.geometry = "area";
      const shape = buildMinefieldShape(obj, project, ppm);
      if (!shape) continue;
      item.shape = shape.kind;
      item.boundary = shape.boundary;
      item.center = shape.center;
      const suspected = obj.suspected === true || obj.confirmed === false
        || ["suspected", "unconfirmed", "probable", "detected_unconfirmed"].includes(String(obj.status ?? "").toLowerCase())
        || String(obj.confidence ?? "").toLowerCase() === "low";
      item.suspected = suspected;
      const ownBreaches = [];
      for (const b of Array.isArray(obj.breaches) ? obj.breaches : []) ownBreaches.push(b);
      for (const b of breaches) if (b && obj.id !== undefined && b.minefieldId === obj.id && !ownBreaches.some((x) => x && x.id === b.id)) {
        const full = breaches.find((x) => x && x.id === b.id);
        ownBreaches.push(full || b);
      }
      const lanes = [];
      for (const b of ownBreaches) {
        if (!b || !b.start || !b.end) continue;
        const s = project(b.start);
        const e = project(b.end);
        if (!finitePt(s) || !finitePt(e)) continue;
        const prog = normalizeProgress(b);
        lanes.push({
          id: b.id ?? null,
          start: { x: r2(s.x), y: r2(s.y) },
          end: { x: r2(e.x), y: r2(e.y) },
          widthPx: r2(Math.max(6, (isNum(b.widthM) ? b.widthM : 8) * ppm)),
          cleared: b.cleared === true || prog === 1,
          progress: prog,
        });
      }
      const st = String(obj.status ?? "").toLowerCase();
      item.breached = obj.breached === true || st === "breached" || st === "lane" || obj.lane === true || lanes.some((l) => l.cleared);
      if (!lanes.length && (item.breached || st === "lane")) {
        // проход без геометрии — вертикальный коридор через центр
        const ext = shape.extentPx;
        lanes.push({
          id: null,
          start: { x: item.center.x, y: r2(item.center.y + ext) },
          end: { x: item.center.x, y: r2(item.center.y - ext) },
          widthPx: r2(Math.max(8, ext * 0.3)),
          cleared: true,
          progress: 1,
        });
      }
      item.lanes = lanes;
      item.armed = obj.armed !== false;
    }
    items.push(item);
  }
  return { contractVersion: ENGINEERING_VIZ_CONTRACT_VERSION, pxPerMeter: ppm, items };
}

function midpointOfPolyline(pts) {
  let total = 0;
  const seg = [];
  for (let i = 1; i < pts.length; i++) {
    const l = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    seg.push(l);
    total += l;
  }
  let half = total / 2;
  for (let i = 0; i < seg.length; i++) {
    if (half <= seg[i] || i === seg.length - 1) {
      const t = seg[i] > 0 ? half / seg[i] : 0;
      return { x: r2(pts[i].x + (pts[i + 1].x - pts[i].x) * t), y: r2(pts[i].y + (pts[i + 1].y - pts[i].y) * t) };
    }
    half -= seg[i];
  }
  return { x: pts[0].x, y: pts[0].y };
}

function buildMinefieldShape(obj, project, ppm) {
  const shape = obj.shape || (Array.isArray(obj.polygon) ? "polygon" : obj.start && obj.end ? "strip" : "circle");
  if (shape === "polygon" && Array.isArray(obj.polygon) && obj.polygon.length >= 3) {
    const pts = obj.polygon.map(project).filter(finitePt);
    if (pts.length < 3) return null;
    let cx = 0; let cy = 0;
    for (const p of pts) { cx += p.x; cy += p.y; }
    cx /= pts.length; cy /= pts.length;
    let ext = 0;
    for (const p of pts) ext = Math.max(ext, Math.hypot(p.x - cx, p.y - cy));
    return { kind: "polygon", boundary: pts.map((p) => ({ x: r2(p.x), y: r2(p.y) })), center: { x: r2(cx), y: r2(cy) }, extentPx: Math.max(12, ext) };
  }
  if (shape === "strip" && obj.start && obj.end) {
    const a = project(obj.start);
    const b = project(obj.end);
    if (!finitePt(a) || !finitePt(b)) return null;
    const w = Math.max(4, (isNum(obj.widthM) ? obj.widthM : 40) * ppm) / 2;
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const nx = -(b.y - a.y) / len; const ny = (b.x - a.x) / len;
    const boundary = [
      { x: a.x + nx * w, y: a.y + ny * w }, { x: b.x + nx * w, y: b.y + ny * w },
      { x: b.x - nx * w, y: b.y - ny * w }, { x: a.x - nx * w, y: a.y - ny * w },
    ].map((p) => ({ x: r2(p.x), y: r2(p.y) }));
    return { kind: "strip", boundary, center: { x: r2((a.x + b.x) / 2), y: r2((a.y + b.y) / 2) }, extentPx: Math.max(12, Math.max(len / 2, w)) };
  }
  const c = project(obj.center ?? obj.position ?? obj);
  if (!finitePt(c)) return null;
  const rM = isNum(obj.radiusM) ? obj.radiusM : isNum(obj.radius) ? obj.radius : 50;
  const r = Math.max(10, rM * ppm);
  const boundary = [];
  for (let i = 0; i < 32; i++) {
    const a = (i / 32) * Math.PI * 2;
    boundary.push({ x: r2(c.x + Math.cos(a) * r), y: r2(c.y + Math.sin(a) * r) });
  }
  return { kind: "circle", boundary, center: { x: r2(c.x), y: r2(c.y) }, extentPx: r, radiusPx: r2(r) };
}

// ---------------------------------------------------------------------------
// Общий набор примитивов (SVG и Canvas)
// ---------------------------------------------------------------------------
// Примитив: { k: "line"|"polyline"|"polygon"|"circle"|"arc", pts, closed, fill, stroke, width, dash, opacity }

function P(x, y) { return { x: r2(x), y: r2(y) }; }

/** Локальная система: u — вдоль фронта (вправо от направления на противника), v — к противнику. */
function localFrame(center, bearingDeg) {
  const f = dirOf(bearingDeg); // к противнику
  const r = { x: -f.y, y: f.x }; // вправо
  return (u, v) => P(center.x + r.x * u + f.x * v, center.y + r.y * u + f.y * v);
}

function pointPrims(type, center, size, bearingDeg, inProgress) {
  const s = size / 2;
  const L = localFrame(center, bearingDeg);
  const out = [];
  const dash = inProgress ? [4, 3] : null;
  if (type === "hasty") {
    // открытая скоба / U-образная ячейка, открытая в тыл
    out.push({ k: "polyline", pts: [L(-0.8 * s, -0.55 * s), L(-0.8 * s, 0.45 * s), L(0.8 * s, 0.45 * s), L(0.8 * s, -0.55 * s)], width: 2, dash });
  } else if (type === "standing_trench") {
    out.push({ k: "polyline", pts: [L(-0.85 * s, -0.6 * s), L(-0.85 * s, 0.4 * s), L(0.85 * s, 0.4 * s), L(0.85 * s, -0.6 * s)], width: 2.2, dash });
    // бруствер: утолщённая передняя линия + зубцы в сторону противника
    out.push({ k: "line", pts: [L(-0.95 * s, 0.62 * s), L(0.95 * s, 0.62 * s)], width: 3.4, dash });
    for (const u of [-0.6, -0.2, 0.2, 0.6]) out.push({ k: "line", pts: [L(u * s, 0.62 * s), L(u * s, 0.9 * s)], width: 1.6 });
  } else if (type === "overhead_cover") {
    // блиндаж: трапеция с двойной линией перекрытия и поперечными накатами
    out.push({ k: "polygon", pts: [L(-0.9 * s, -0.6 * s), L(0.9 * s, -0.6 * s), L(0.7 * s, 0.55 * s), L(-0.7 * s, 0.55 * s)], closed: true, fill: true, width: 2, dash });
    out.push({ k: "line", pts: [L(-0.78 * s, 0.3 * s), L(0.78 * s, 0.3 * s)], width: 2.4 });
    for (const u of [-0.45, -0.15, 0.15, 0.45]) out.push({ k: "line", pts: [L(u * s, 0.55 * s), L(u * s * 1.15, -0.6 * s)], width: 1 });
    // вход в тыл
    out.push({ k: "line", pts: [L(-0.2 * s, -0.6 * s), L(-0.2 * s, -0.9 * s)], width: 1.4 });
    out.push({ k: "line", pts: [L(0.2 * s, -0.6 * s), L(0.2 * s, -0.9 * s)], width: 1.4 });
  }
  return out;
}

function samplePolyline(pts, spacing) {
  const res = [];
  let carry = spacing / 2;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]; const b = pts[i];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len <= 0) continue;
    const tx = (b.x - a.x) / len; const ty = (b.y - a.y) / len;
    let d = carry;
    while (d <= len) {
      res.push({ x: a.x + tx * d, y: a.y + ty * d, tx, ty, seg: i - 1, d });
      d += spacing;
    }
    carry = d - len;
  }
  return res;
}

function enemyNormal(tx, ty, bearingDeg) {
  let nx = -ty; let ny = tx;
  const f = dirOf(bearingDeg);
  if (nx * f.x + ny * f.y < 0) { nx = -nx; ny = -ny; }
  return { x: nx, y: ny };
}


// Линия фортификации отделения: ячейки / траншея / траншея с перекрытыми щелями.
function fortLinePrims(type, pts, bearingDeg, inProgress, sp, item) {
  const out = [];
  const coverPx = isNum(item && item.coverDistancePx) ? item.coverDistancePx : sp * 0.55;
  const pitStep = Math.max(8, Math.min(sp * 1.4, coverPx * 1.2));
  if (type === "hasty") {
    // пунктирная линия + отдельные неглубокие ячейки (открытые скобы) лицом к противнику
    out.push({ k: "polyline", pts: pts.map((p) => P(p.x, p.y)), width: 1.4, dash: [4, 3], role: "hasty-line" });
    for (const q of samplePolyline(pts, pitStep)) {
      const n = enemyNormal(q.tx, q.ty, bearingDeg);
      const t = { x: q.tx, y: q.ty };
      const w = pitStep * 0.26;
      const depth = Math.max(3, coverPx * 0.45);
      const L = (u, v) => P(q.x + t.x * u + n.x * v, q.y + t.y * u + n.y * v);
      out.push({ k: "polyline", role: "pit", width: 1.8, dash: inProgress ? [3, 2] : null,
        pts: [L(-w, -depth), L(-w, depth * 0.6), L(w, depth * 0.6), L(w, -depth)] });
    }
    return out;
  }
  // standing_trench / overhead_cover: сплошная траншея-кремальера + зубцы бруствера к противнику
  const zig = [];
  const samples = samplePolyline(pts, sp * 0.6);
  zig.push(P(pts[0].x, pts[0].y));
  samples.forEach((q, i) => {
    const n = enemyNormal(q.tx, q.ty, bearingDeg);
    const sgn = i % 2 === 0 ? 1 : -0.35;
    zig.push(P(q.x + n.x * sp * 0.22 * sgn, q.y + n.y * sp * 0.22 * sgn));
  });
  zig.push(P(pts[pts.length - 1].x, pts[pts.length - 1].y));
  out.push({ k: "polyline", pts: zig, width: 2.4, dash: inProgress ? [5, 4] : null, role: "trench" });
  const tickBase = Math.max(2.5, coverPx * 0.35);
  for (const q of samplePolyline(pts, sp)) {
    const n = enemyNormal(q.tx, q.ty, bearingDeg);
    out.push({ k: "line", role: "parapet", width: 1.5,
      pts: [P(q.x + n.x * tickBase, q.y + n.y * tickBase), P(q.x + n.x * (tickBase + Math.max(3, coverPx * 0.4)), q.y + n.y * (tickBase + Math.max(3, coverPx * 0.4)))] });
  }
  if (type === "overhead_cover") {
    // перекрытые щели / блиндажи в тылу линии (противоположно facingDeg)
    const dugStep = Math.max(sp * 1.6, coverPx * 3);
    const back = Math.max(5, coverPx * 0.9);
    const h = Math.max(3.5, coverPx * 0.45);
    for (const q of samplePolyline(pts, dugStep)) {
      const n = enemyNormal(q.tx, q.ty, bearingDeg);
      const t = { x: q.tx, y: q.ty };
      const cx = q.x - n.x * back; const cy = q.y - n.y * back;
      const L = (u, v) => P(cx + t.x * u + n.x * v, cy + t.y * u + n.y * v);
      out.push({ k: "polygon", closed: true, fill: true, width: 1.6, role: "dugout", dash: inProgress ? [3, 2] : null,
        pts: [L(-h * 1.3, -h * 0.8), L(h * 1.3, -h * 0.8), L(h, h * 0.8), L(-h, h * 0.8)] });
      out.push({ k: "line", role: "dugout-roof", width: 1.8, pts: [L(-h * 1.05, h * 0.4), L(h * 1.05, h * 0.4)] });
    }
  }
  return out;
}

function linePrims(type, pts, bearingDeg, inProgress, spacingPx, item = null) {
  const out = [];
  const dash = inProgress ? [5, 4] : null;
  const sp = spacingPx;
  if (type === "hasty" || type === "standing_trench" || type === "overhead_cover") {
    out.push(...fortLinePrims(type, pts, bearingDeg, inProgress, sp, item));
  } else if (type === "trench_line") {
    // зигзаг / кремальера вдоль ломаной
    const zig = [];
    const samples = samplePolyline(pts, sp * 0.6);
    zig.push(P(pts[0].x, pts[0].y));
    samples.forEach((q, i) => {
      const n = enemyNormal(q.tx, q.ty, bearingDeg);
      const sgn = i % 2 === 0 ? 1 : -0.35;
      zig.push(P(q.x + n.x * sp * 0.28 * sgn, q.y + n.y * sp * 0.28 * sgn));
    });
    zig.push(P(pts[pts.length - 1].x, pts[pts.length - 1].y));
    out.push({ k: "polyline", pts: zig, width: 2.2, dash });
    for (const q of samplePolyline(pts, sp)) {
      const n = enemyNormal(q.tx, q.ty, bearingDeg);
      out.push({ k: "line", pts: [P(q.x + n.x * sp * 0.36, q.y + n.y * sp * 0.36), P(q.x + n.x * sp * 0.62, q.y + n.y * sp * 0.62)], width: 1.4 });
    }
  } else if (type === "wire") {
    out.push({ k: "polyline", pts: pts.map((p) => P(p.x, p.y)), width: 1.2, dash });
    const h = sp * 0.3;
    for (const q of samplePolyline(pts, sp * 0.8)) {
      const n = { x: -q.ty, y: q.tx };
      const a = P(q.x - q.tx * h - n.x * h, q.y - q.ty * h - n.y * h);
      const b = P(q.x + q.tx * h + n.x * h, q.y + q.ty * h + n.y * h);
      const c = P(q.x - q.tx * h + n.x * h, q.y - q.ty * h + n.y * h);
      const d = P(q.x + q.tx * h - n.x * h, q.y + q.ty * h - n.y * h);
      out.push({ k: "line", pts: [a, b], width: 1.6 });
      out.push({ k: "line", pts: [c, d], width: 1.6 });
    }
  } else if (type === "dragons_teeth") {
    out.push({ k: "polyline", pts: pts.map((p) => P(p.x, p.y)), width: 1.4, dash });
    const h = sp * 0.32;
    for (const q of samplePolyline(pts, sp * 0.85)) {
      const n = enemyNormal(q.tx, q.ty, bearingDeg);
      out.push({
        k: "polygon", closed: true, fill: true, width: 1.2,
        pts: [P(q.x - q.tx * h, q.y - q.ty * h), P(q.x + q.tx * h, q.y + q.ty * h), P(q.x + n.x * h * 1.6, q.y + n.y * h * 1.6)],
      });
    }
  } else if (type === "abatis") {
    out.push({ k: "polyline", pts: pts.map((p) => P(p.x, p.y)), width: 1.4, dash });
    const h = sp * 0.34;
    for (const q of samplePolyline(pts, sp * 0.9)) {
      const n = enemyNormal(q.tx, q.ty, bearingDeg);
      const tip = P(q.x + n.x * h * 1.2, q.y + n.y * h * 1.2);
      out.push({ k: "polyline", pts: [P(q.x - q.tx * h - n.x * h * 0.6, q.y - q.ty * h - n.y * h * 0.6), tip, P(q.x + q.tx * h - n.x * h * 0.6, q.y + q.ty * h - n.y * h * 0.6)], width: 1.6 });
      // ветви
      out.push({ k: "line", pts: [P(tip.x - q.tx * h * 0.5, tip.y - q.ty * h * 0.5), P(tip.x + q.tx * h * 0.5 + n.x * h * 0.3, tip.y + q.ty * h * 0.5 + n.y * h * 0.3)], width: 1 });
    }
  } else if (type === "at_ditch") {
    out.push({ k: "polyline", pts: pts.map((p) => P(p.x, p.y)), width: 2.4, dash });
    const h = sp * 0.3;
    for (const q of samplePolyline(pts, sp * 0.7)) {
      const n = enemyNormal(q.tx, q.ty, bearingDeg);
      out.push({
        k: "polygon", closed: true, fill: true, width: 1,
        pts: [P(q.x - q.tx * h, q.y - q.ty * h), P(q.x + q.tx * h, q.y + q.ty * h), P(q.x + n.x * h * 1.5, q.y + n.y * h * 1.5)],
      });
    }
  }
  return out;
}

function mineGlyphPrims(kind, c, r) {
  const out = [];
  if (kind === "at") {
    // ПТ-мина: залитый круг
    out.push({ k: "circle", c: P(c.x, c.y), r: r2(r), fill: true, width: 1.4 });
  } else {
    // ПП-мина: круг с расходящимися усиками
    out.push({ k: "circle", c: P(c.x, c.y), r: r2(r * 0.8), fill: true, width: 1.2 });
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2 + Math.PI / 6;
      out.push({ k: "line", pts: [P(c.x + Math.cos(a) * r * 0.8, c.y + Math.sin(a) * r * 0.8), P(c.x + Math.cos(a) * r * 1.6, c.y + Math.sin(a) * r * 1.6)], width: 1.2 });
    }
  }
  return out;
}

function arrowHead(tip, from, size) {
  const len = Math.hypot(tip.x - from.x, tip.y - from.y) || 1;
  const tx = (tip.x - from.x) / len; const ty = (tip.y - from.y) / len;
  const nx = -ty; const ny = tx;
  return {
    k: "polygon", closed: true, fill: true, width: 1,
    pts: [P(tip.x, tip.y), P(tip.x - tx * size + nx * size * 0.5, tip.y - ty * size + ny * size * 0.5), P(tip.x - tx * size - nx * size * 0.5, tip.y - ty * size - ny * size * 0.5)],
  };
}

function minefieldPrims(item) {
  const out = [];
  out.push({ k: "polygon", pts: item.boundary, closed: true, fill: true, width: 1.8, dash: item.suspected ? [6, 5] : null, role: "boundary" });
  // «зубцы» минного поля APP-6D по границе (короткие наружные штрихи)
  const b = item.boundary;
  const per = [];
  for (let i = 0; i < b.length; i++) per.push(b[i]);
  per.push(b[0]);
  const spacing = Math.max(10, Math.min(26, item.shape === "circle" ? (item.boundary.length ? Math.hypot(b[0].x - item.center.x, b[0].y - item.center.y) * 0.45 : 16) : 16));
  for (const q of samplePolyline(per, spacing)) {
    let nx = -q.ty; let ny = q.tx;
    if ((q.x - item.center.x) * nx + (q.y - item.center.y) * ny < 0) { nx = -nx; ny = -ny; }
    out.push({ k: "line", pts: [P(q.x, q.y), P(q.x + nx * 4, q.y + ny * 4)], width: 1.2, role: "boundary" });
  }
  const ext = Math.max(10, Math.hypot(b[0].x - item.center.x, b[0].y - item.center.y));
  const gr = clamp(ext * 0.16, 3.5, 8);
  const c = item.center;
  const lanes = item.lanes || [];
  const shift = lanes.length ? ext * 0.42 : 0;
  if (item.type === "at_minefield") out.push(...mineGlyphPrims("at", { x: c.x - shift, y: c.y }, gr));
  else if (item.type === "ap_minefield") out.push(...mineGlyphPrims("ap", { x: c.x - shift, y: c.y }, gr));
  else {
    out.push(...mineGlyphPrims("at", { x: c.x - shift - gr * 1.9, y: c.y }, gr));
    out.push(...mineGlyphPrims("ap", { x: c.x - shift + gr * 1.9, y: c.y }, gr));
  }
  for (const lane of lanes) {
    const len = Math.hypot(lane.end.x - lane.start.x, lane.end.y - lane.start.y) || 1;
    const tx = (lane.end.x - lane.start.x) / len; const ty = (lane.end.y - lane.start.y) / len;
    const nx = -ty; const ny = tx;
    const hw = lane.widthPx / 2;
    const tipEnd = lane.cleared ? lane.end : { x: lane.start.x + (lane.end.x - lane.start.x) * (lane.progress ?? 0), y: lane.start.y + (lane.end.y - lane.start.y) * (lane.progress ?? 0) };
    for (const s of [-1, 1]) {
      out.push({
        k: "line", role: "lane", width: 2, dash: lane.cleared ? null : [4, 3],
        pts: [P(lane.start.x + nx * hw * s, lane.start.y + ny * hw * s), P(tipEnd.x + nx * hw * s, tipEnd.y + ny * hw * s)],
      });
    }
    if (lane.cleared) {
      out.push({ ...arrowHead(P(lane.end.x, lane.end.y), lane.start, Math.max(6, hw * 1.2)), role: "lane" });
      out.push({ ...arrowHead(P(lane.start.x, lane.start.y), lane.end, Math.max(6, hw * 1.2)), role: "lane" });
    }
  }
  return out;
}

function progressPrims(item) {
  if (!item.inProgress || item.progress === null) return [];
  const c = item.center;
  if (!c) return [];
  const meta = { geometry: item.geometry || ENGINEERING_SYMBOL_CATALOG[item.type].geometry };
  const rad = meta.geometry === "point" ? item.sizePx * 0.72 : 11;
  const cx = meta.geometry === "point" ? c.x : c.x;
  const cy = meta.geometry === "point" ? c.y : c.y + (meta.geometry === "line" ? 0 : 0);
  return [{
    k: "arc", c: P(cx, cy), r: r2(rad), a0: -Math.PI / 2, a1: -Math.PI / 2 + Math.PI * 2 * item.progress,
    width: 2.2, role: "progress", track: true,
  }];
}

function labelFor(item, options) {
  if (options.showLabels === false) return null;
  const parts = [];
  if (item.label) parts.push(item.label);
  else if (item.type.endsWith("minefield")) parts.push(item.breached ? "ПРОХОД" : item.suspected ? "МИНЫ?" : "МИНЫ");
  if (item.inProgress && item.progress !== null) parts.push(Math.round(item.progress * 100) + "%");
  return parts.length ? parts.join(" ") : null;
}

function labelAnchor(item) {
  const meta = { geometry: item.geometry || ENGINEERING_SYMBOL_CATALOG[item.type].geometry };
  if (meta.geometry === "point") return { x: item.center.x, y: r2(item.center.y + item.sizePx * 0.72 + 11) };
  if (meta.geometry === "line") return { x: item.center.x, y: r2(item.center.y + 16) };
  const b = item.boundary;
  let maxY = -Infinity;
  for (const p of b) maxY = Math.max(maxY, p.y);
  return { x: item.center.x, y: r2(maxY + 12) };
}

function primsForItem(item, options) {
  const g = item.geometry || ENGINEERING_SYMBOL_CATALOG[item.type].geometry;
  let prims;
  if (g === "point") prims = pointPrims(item.type, item.center, item.sizePx, item.bearingDeg, item.inProgress);
  else if (g === "line") prims = linePrims(item.type, item.points, item.bearingDeg, item.inProgress, isNum(options.spacingPx) ? options.spacingPx : 18, item);
  else prims = minefieldPrims(item);
  prims = prims.concat(progressPrims(item));
  return prims;
}

// ---------------------------------------------------------------------------
// Canvas 2D
// ---------------------------------------------------------------------------

function setDash(ctx, dash) {
  if (typeof ctx.setLineDash === "function") ctx.setLineDash(dash || []);
}

/**
 * drawEngineeringOnCanvas(ctx, input, options)
 * input — спецификация buildEngineeringOverlaySpec, сводка getEngineeringView или массив объектов.
 * Возвращает спецификацию отрисованного.
 */
export function drawEngineeringOnCanvas(ctx, input, options = {}) {
  const spec = input && !Array.isArray(input) && Array.isArray(input.items) && input.contractVersion === ENGINEERING_VIZ_CONTRACT_VERSION
    ? input
    : buildEngineeringOverlaySpec(input, options);
  if (!ctx) return spec;
  for (const item of spec.items) {
    const prims = primsForItem(item, options);
    ctx.save();
    ctx.strokeStyle = item.color;
    ctx.fillStyle = item.color;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    for (const pr of prims) {
      ctx.save();
      if (pr.role === "progress") {
        ctx.strokeStyle = item.color;
        ctx.lineWidth = pr.width;
        setDash(ctx, null);
        ctx.globalAlpha = 0.25;
        ctx.beginPath();
        ctx.arc(pr.c.x, pr.c.y, pr.r, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 0.95;
        ctx.beginPath();
        ctx.arc(pr.c.x, pr.c.y, pr.r, pr.a0, pr.a1);
        ctx.stroke();
        ctx.restore();
        continue;
      }
      ctx.lineWidth = pr.width || 1.5;
      setDash(ctx, pr.dash);
      if (pr.k === "circle") {
        ctx.beginPath();
        ctx.arc(pr.c.x, pr.c.y, pr.r, 0, Math.PI * 2);
        if (pr.fill) { ctx.fillStyle = item.color; ctx.fill(); }
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.moveTo(pr.pts[0].x, pr.pts[0].y);
        for (let i = 1; i < pr.pts.length; i++) ctx.lineTo(pr.pts[i].x, pr.pts[i].y);
        if (pr.closed) ctx.closePath();
        if (pr.fill && pr.closed) {
          ctx.fillStyle = pr.role === "boundary" ? item.fill : item.color;
          ctx.fill();
        }
        ctx.stroke();
      }
      ctx.restore();
    }
    const label = labelFor(item, options);
    if (label && typeof ctx.fillText === "function") {
      const a = labelAnchor(item);
      ctx.font = "600 10px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.fillStyle = item.color;
      ctx.fillText(label, a.x, a.y);
    }
    setDash(ctx, null);
    ctx.restore();
  }
  if (options.previewPoint || Array.isArray(options.units)) {
    spec.coverIndicators = drawEngineeringCoverIndicators(ctx, input && !Array.isArray(input) && Array.isArray(input.items) ? [] : input, options);
  }
  return spec;
}

// ---------------------------------------------------------------------------
// SVG
// ---------------------------------------------------------------------------

function primToSvg(pr, color, fill) {
  const dash = pr.dash ? ' stroke-dasharray="' + pr.dash.join(" ") + '"' : "";
  if (pr.k === "arc") {
    const bg = '<circle cx="' + pr.c.x + '" cy="' + pr.c.y + '" r="' + pr.r + '" fill="none" stroke="' + color + '" stroke-opacity="0.25" stroke-width="' + pr.width + '"/>';
    const span = pr.a1 - pr.a0;
    if (span >= Math.PI * 2 - 1e-6) return bg;
    const x0 = r2(pr.c.x + Math.cos(pr.a0) * pr.r); const y0 = r2(pr.c.y + Math.sin(pr.a0) * pr.r);
    const x1 = r2(pr.c.x + Math.cos(pr.a1) * pr.r); const y1 = r2(pr.c.y + Math.sin(pr.a1) * pr.r);
    const large = span > Math.PI ? 1 : 0;
    return bg + '<path data-role="progress" d="M ' + x0 + " " + y0 + " A " + pr.r + " " + pr.r + " 0 " + large + " 1 " + x1 + " " + y1 + '" fill="none" stroke="' + color + '" stroke-width="' + pr.width + '" stroke-linecap="round"/>';
  }
  if (pr.k === "circle") {
    return '<circle cx="' + pr.c.x + '" cy="' + pr.c.y + '" r="' + pr.r + '" fill="' + (pr.fill ? color : "none") + '" stroke="' + color + '" stroke-width="' + pr.width + '"' + dash + "/>";
  }
  const pts = pr.pts.map((p) => p.x + "," + p.y).join(" ");
  const tag = pr.closed ? "polygon" : "polyline";
  const f = pr.fill && pr.closed ? (pr.role === "boundary" ? fill : color) : "none";
  return "<" + tag + (pr.role ? ' data-role="' + pr.role + '"' : "") + ' points="' + pts + '" fill="' + f + '" stroke="' + color + '" stroke-width="' + pr.width + '" stroke-linejoin="round" stroke-linecap="round"' + dash + "/>";
}

/**
 * renderEngineeringSvg(typeOrObject, options)
 * Знак для легенды / карточки. typeOrObject — строка типа или инженерный объект.
 * options: { side, size, bearingDeg, progress, label, breached, lane, suspected, status, showLabels }
 */
export function renderEngineeringSvg(typeOrObject, options = {}) {
  const obj = typeof typeOrObject === "string" ? { type: typeOrObject } : (typeOrObject || {});
  let type = typeof typeOrObject === "string" ? (TYPE_ALIASES[typeOrObject.trim().toLowerCase()] || null) : classifyEngineeringObject(obj, null);
  if (!type && typeof typeOrObject !== "string") type = classifyEngineeringObject(obj, obj.stage !== undefined ? "fortification" : null);
  if (!type) type = "standing_trench";
  const meta = ENGINEERING_SYMBOL_CATALOG[type];
  const side = normalizeEngineeringSide(options.side ?? obj.side ?? obj.affiliation);
  const colors = ENGINEERING_SIDE_COLORS[side];
  const size = isNum(options.size) ? options.size : 64;
  const merged = { ...obj };
  for (const k of ["bearingDeg", "progress", "breached", "status", "suspected"]) if (options[k] !== undefined) merged[k] = options[k];
  if (options.lane === true) merged.status = "lane";
  const bearingDeg = bearingOf(merged);
  let progress = normalizeProgress(merged);
  const inProgress = progress !== null && progress < 1;

  // синтетическая геометрия в квадрате size×size
  const item = {
    id: obj.id ?? null, type, category: meta.category, nameRu: meta.nameRu, side,
    color: colors.stroke, fill: colors.fill, bearingDeg, progress, inProgress,
    label: typeof options.label === "string" ? options.label : null,
  };
  const c = { x: size / 2, y: size / 2 - size * 0.04 };
  if (meta.geometry === "point") {
    item.center = c;
    item.sizePx = size * 0.62;
  } else if (meta.geometry === "line") {
    item.points = [{ x: size * 0.08, y: c.y }, { x: size * 0.92, y: c.y }];
    item.center = c;
  } else {
    const rx = size * 0.42; const ry = size * 0.32;
    const boundary = [];
    for (let i = 0; i < 32; i++) {
      const a = (i / 32) * Math.PI * 2;
      boundary.push(P(c.x + Math.cos(a) * rx, c.y + Math.sin(a) * ry));
    }
    item.shape = "circle";
    item.boundary = boundary;
    item.center = c;
    const st = String(merged.status ?? "").toLowerCase();
    item.suspected = merged.suspected === true || merged.confirmed === false || ["suspected", "unconfirmed", "probable"].includes(st);
    item.breached = merged.breached === true || st === "breached" || st === "lane" || merged.lane === true;
    item.lanes = [];
    if (item.breached) {
      item.lanes.push({ id: null, start: P(c.x + rx * 0.25, c.y + ry * 1.25), end: P(c.x + rx * 0.25, c.y - ry * 1.25), widthPx: size * 0.12, cleared: true, progress: 1 });
    } else if (Array.isArray(merged.breaches)) {
      for (const b of merged.breaches) {
        const prog = normalizeProgress(b);
        item.lanes.push({ id: b?.id ?? null, start: P(c.x + rx * 0.25, c.y + ry * 1.25), end: P(c.x + rx * 0.25, c.y - ry * 1.25), widthPx: size * 0.12, cleared: b?.cleared === true, progress: prog });
      }
    }
  }
  const prims = primsForItem(item, { spacingPx: size * 0.2 });
  const body = prims.map((p) => primToSvg(p, colors.stroke, colors.fill)).join("");
  let text = "";
  const label = item.label ?? (options.showLabel === true ? meta.nameRu : null);
  if (label) {
    text = '<text x="' + r2(size / 2) + '" y="' + r2(size - 2) + '" text-anchor="middle" font-family="system-ui, sans-serif" font-size="' + r2(size * 0.13) + '" fill="' + colors.stroke + '">' + escapeXml(label) + "</text>";
  }
  const pct = inProgress ? ' data-progress="' + r2(progress) + '"' : "";
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + size + " " + size + '" width="' + size + '" height="' + size + '"'
    + ' data-eng-type="' + type + '" data-category="' + meta.category + '" data-side="' + side + '"'
    + (item.breached ? ' data-breached="true"' : "") + (item.suspected ? ' data-suspected="true"' : "") + pct
    + ' role="img" aria-label="' + escapeXml(meta.nameRu) + '">'
    + "<title>" + escapeXml(meta.nameRu + " — " + colors.label) + "</title>"
    + body + text + "</svg>";
}

// ---------------------------------------------------------------------------
// Укрытие фортификации для точки (превью маршрута / приказа, бейдж юнита)
// ---------------------------------------------------------------------------

// Защита (%) по стадиям src/engineering.js: снижение подавления
// suppressionMultiplier hasty 0.7 / standing_trench 0.42 / overhead_cover 0.3.
export const FORTIFICATION_PROTECTION_PCT = Object.freeze({
  none: 0,
  hasty: 30,
  standing_trench: 58,
  overhead_cover: 70,
});

export const FORTIFICATION_COVER_LABELS_RU = Object.freeze({
  hasty: "Ячейка",
  standing_trench: "Окоп",
  overhead_cover: "Блиндаж",
  trench_line: "Траншея",
});

export const DEFAULT_COVER_DISTANCE_M = 10;

/** Метрическая точка { e, n } в метрах (локальные x/y, easting/northing, UTM, lat/lon, MGRS). */
function toMetricXY(p) {
  if (p === null || p === undefined) return null;
  if (Array.isArray(p) && p.length >= 2 && isNum(p[0]) && isNum(p[1])) return { e: p[0], n: p[1] };
  if (typeof p === "string") {
    try { const u = toUtm(p); return { e: u.eastingM, n: u.northingM }; } catch { return null; }
  }
  if (typeof p !== "object") return null;
  if (isNum(p.x) && isNum(p.y) && !isNum(p.easting) && !isNum(p.northing) && !isNum(p.lat)) return { e: p.x, n: p.y };
  if (isNum(p.easting)) {
    const n = isNum(p.northing) ? p.northing : p.northingM;
    if (isNum(n)) return { e: p.easting, n };
  }
  if (isNum(p.eastingM) && isNum(p.northingM)) return { e: p.eastingM, n: p.northingM };
  if (isNum(p.lat) && isNum(p.lon)) {
    try { const u = latLonToUtm(p.lat, p.lon); return { e: u.eastingM, n: u.northingM }; } catch { return null; }
  }
  if (typeof p.mgrs === "string") {
    try { const u = toUtm(p.mgrs); return { e: u.eastingM, n: u.northingM }; } catch { return null; }
  }
  if (isNum(p.x) && isNum(p.y)) return { e: p.x, n: p.y };
  for (const k of ["position", "pos", "location"]) {
    if (p[k] !== undefined && p[k] !== p) return toMetricXY(p[k]);
  }
  return null;
}

function fortStageOf(f) {
  const t = classifyEngineeringObject(f, "fortification");
  return t;
}

/** Ломаная фортификации в метрах: line / polyline / points, иначе legacy-отрезок поперёк facingDeg. */
export function fortificationPolylineM(f) {
  if (!f || typeof f !== "object") return [];
  const raw = polylineOf(f);
  if (raw) {
    const pts = raw.map(toMetricXY).filter(Boolean);
    if (pts.length >= 2) return pts;
  }
  const c = toMetricXY(anchorOf(f));
  if (!c) return [];
  const lenM = isNum(f.lengthM) ? f.lengthM : isNum(f.length) ? f.length : isNum(f.frontM) ? f.frontM : 40;
  const b = (bearingOf(f) * Math.PI) / 180;
  // перпендикуляр к направлению на противника
  const tx = Math.cos(b); const ty = -Math.sin(b);
  const h = lenM / 2;
  return [{ e: c.e - tx * h, n: c.n - ty * h }, { e: c.e + tx * h, n: c.n + ty * h }];
}

function pointSegmentDistanceM(p, a, b) {
  const dx = b.e - a.e; const dy = b.n - a.n;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((p.e - a.e) * dx + (p.n - a.n) * dy) / l2 : 0;
  t = clamp(t, 0, 1);
  return Math.hypot(p.e - (a.e + dx * t), p.n - (a.n + dy * t));
}

export function distanceToFortificationM(pos, f) {
  const p = toMetricXY(pos);
  if (!p) return Infinity;
  const line = fortificationPolylineM(f);
  let best = Infinity;
  for (let i = 1; i < line.length; i++) best = Math.min(best, pointSegmentDistanceM(p, line[i - 1], line[i]));
  return best;
}

function fortListOf(fortifications) {
  if (!fortifications) return [];
  if (Array.isArray(fortifications)) return fortifications;
  if (Array.isArray(fortifications.fortifications)) return fortifications.fortifications;
  return [];
}

/**
 * findFortificationCoverForPoint(pos, fortifications)
 * Ближайшая фортификация, чья линия окопов не дальше (fort.coverDistanceM ?? 10) м от точки.
 * Возвращает { fortification, stage, label, protectionPct, distanceM } либо null.
 */
export function findFortificationCoverForPoint(pos, fortifications) {
  let best = null;
  for (const f of fortListOf(fortifications)) {
    if (!f || typeof f !== "object" || f.hidden === true || f.visible === false) continue;
    const stage = fortStageOf(f);
    if (!stage || !(stage === "hasty" || stage === "standing_trench" || stage === "overhead_cover" || stage === "trench_line")) continue;
    const limit = isNum(f.coverDistanceM) ? f.coverDistanceM : DEFAULT_COVER_DISTANCE_M;
    const d = distanceToFortificationM(pos, f);
    if (!(d <= limit + 1e-9)) continue;
    if (!best || d < best.distanceM - 1e-9) {
      best = {
        fortification: f,
        stage,
        label: FORTIFICATION_COVER_LABELS_RU[stage] || "Окоп",
        protectionPct: FORTIFICATION_PROTECTION_PCT[stage] ?? 0,
        distanceM: Math.round(d * 100) / 100,
      };
    }
  }
  return best;
}

export function coverBadgeText(hit) {
  if (!hit) return "";
  return hit.label + ": укрытие +" + Math.round(hit.protectionPct) + "%";
}

function coverFromUnitField(unit, fortifications) {
  const fc = unit && unit.fortificationCover;
  if (!fc) return null;
  if (typeof fc === "object") {
    if (fc.found === false || fc.active === false) return null;
    const stage = String(fc.stage ?? fc.type ?? "standing_trench");
    if (stage === "none") return null;
    const fort = fc.fortification ?? (fc.fortificationId !== undefined ? fortListOf(fortifications).find((f) => f && f.id === fc.fortificationId) : null) ?? null;
    return {
      fortification: fort,
      stage,
      label: FORTIFICATION_COVER_LABELS_RU[stage] || "Окоп",
      protectionPct: isNum(fc.protectionPct) ? fc.protectionPct : (FORTIFICATION_PROTECTION_PCT[stage] ?? 0),
      distanceM: isNum(fc.distanceM) ? fc.distanceM : 0,
    };
  }
  const stage = typeof fc === "string" ? fc : "standing_trench";
  return { fortification: null, stage, label: FORTIFICATION_COVER_LABELS_RU[stage] || "Окоп", protectionPct: FORTIFICATION_PROTECTION_PCT[stage] ?? 0, distanceM: 0 };
}

function roundRectPath(ctx, x, y, w, h, r) {
  ctx.beginPath();
  if (typeof ctx.arcTo === "function") {
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
  } else {
    ctx.moveTo(x, y); ctx.lineTo(x + w, y); ctx.lineTo(x + w, y + h); ctx.lineTo(x, y + h);
  }
  ctx.closePath();
}

function drawCoverBadge(ctx, text, x, y, accent) {
  ctx.save();
  ctx.font = "700 10.5px system-ui, sans-serif";
  const w = (typeof ctx.measureText === "function" ? ctx.measureText(text).width : text.length * 6) + 20;
  const h = 16;
  roundRectPath(ctx, x, y - h / 2, w, h, 4);
  ctx.fillStyle = "rgba(15, 23, 42, 0.88)";
  ctx.fill();
  ctx.strokeStyle = accent;
  ctx.lineWidth = 1.4;
  setDash(ctx, null);
  ctx.stroke();
  // мини-значок окопа
  ctx.beginPath();
  ctx.moveTo(x + 4, y + 3); ctx.lineTo(x + 4, y - 2); ctx.lineTo(x + 12, y - 2); ctx.lineTo(x + 12, y + 3);
  ctx.stroke();
  ctx.fillStyle = "#f8fafc";
  ctx.textAlign = "left";
  if (typeof ctx.fillText === "function") ctx.fillText(text, x + 16, y + 3.5);
  ctx.restore();
  return { x, y, w, h };
}

function highlightFortLine(ctx, item) {
  if (!item || !Array.isArray(item.points) || item.points.length < 2) return;
  const pts = item.points;
  ctx.save();
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  setDash(ctx, null);
  for (const [w, color] of [[11, "rgba(253, 224, 71, 0.28)"], [6.5, "rgba(253, 224, 71, 0.55)"], [2.4, "#fde047"]]) {
    ctx.strokeStyle = color;
    ctx.lineWidth = w;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.stroke();
  }
  ctx.restore();
}

/**
 * drawEngineeringCoverIndicators(ctx, input, options)
 * options: { project, pxPerMeter, previewPoint, units, badgeOffsetPx }
 * Подсветка линии окопа и бейдж у превью-точки; бейджи укрытия у юнитов.
 * Возвращает { preview: hit|null, units: [{ unitId, hit }] }.
 */
export function drawEngineeringCoverIndicators(ctx, input, options = {}) {
  const forts = fortListOf(input);
  const project = makeProjector(options);
  const result = { preview: null, units: [] };
  const spec = buildEngineeringOverlaySpec(forts.filter((f) => f && fortStageOf(f)), options);
  const itemFor = (f) => spec.items.find((it) => it.source === f) || null;

  const preview = options.previewPoint ?? null;
  if (preview) {
    const hit = findFortificationCoverForPoint(preview, forts);
    if (hit) {
      result.preview = hit;
      if (ctx) {
        highlightFortLine(ctx, itemFor(hit.fortification));
        const pp = project(preview);
        if (finitePt(pp)) drawCoverBadge(ctx, coverBadgeText(hit), pp.x + 14, pp.y - 18, "#fde047");
      }
    }
  }

  const units = Array.isArray(options.units) ? options.units : [];
  for (const u of units) {
    if (!u) continue;
    const pos = u.position ?? u.pos ?? u;
    let hit = findFortificationCoverForPoint(pos, forts);
    if (!hit) hit = coverFromUnitField(u, forts);
    if (!hit) continue;
    result.units.push({ unitId: u.id ?? null, hit });
    if (ctx) {
      const up = project(pos);
      if (finitePt(up)) {
        const side = normalizeEngineeringSide(u.side);
        drawCoverBadge(ctx, coverBadgeText(hit), up.x + (options.badgeOffsetPx ?? 18), up.y + 14, ENGINEERING_SIDE_COLORS[side].stroke);
      }
    }
  }
  return result;
}
