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

/**
 * Прогресс для отрисовки: у объектов со шкалой 0..100 (фортификации со stage,
 * объекты с полем ready) любое значение 0..100 делится на 100 (0.5 → 0,5%).
 * Экспортируемая normalizeProgress не меняется. Проходы (breaches) остаются на шкале 0..1.
 */
function progressForState(obj, progress) {
  if (!obj || typeof obj !== "object") return progress;
  if (obj.stage === undefined && obj.ready === undefined) return progress;
  let p = obj.progress;
  if (!isNum(p) && isNum(obj.progressPct)) p = obj.progressPct;
  if (!isNum(p) && isNum(obj.completion)) p = obj.completion;
  if (!isNum(p)) return progress;
  return clamp(p / 100, 0, 1);
}

/** Цвета стороны с учётом options.sideTones: { rf: "dark_blue" } — тёмно-синий оттенок вместо обычного цвета. */
const DARK_BLUE_TONE_INK = "#003A8C";
const DARK_BLUE_TONE_FILL = "rgba(0, 58, 140, 0.14)";
function sideColorsFor(side, options) {
  const base = ENGINEERING_SIDE_COLORS[side];
  const tones = options && typeof options === "object" ? options.sideTones : null;
  if (tones && typeof tones === "object" && tones[side] === "dark_blue") return { stroke: DARK_BLUE_TONE_INK, fill: DARK_BLUE_TONE_FILL, label: base.label };
  return base;
}

/**
 * Состояние фортификации отделения (объект со stage):
 * достигнутая стадия уже построена — рисуется сплошной; пунктир только при stage "none".
 * Кольцо и процент прогресса показываются, пока active === true.
 */
function fortStateOf(obj, progress) {
  if (!obj || obj.stage === undefined) return null;
  const none = String(obj.stage ?? "").trim().toLowerCase() === "none";
  return { underConstruction: none, showProgress: obj.active === true && progress !== null && progress < 1 };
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

function fallbackProject(p, options = null) {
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
  if (isNum(p.lon) && isNum(p.lat)) {
    // UTM в зоне, заданной видом, либо в зоне самой точки; вне диапазона UTM — приближение.
    if (typeof latLonToUtm === "function") {
      try {
        const view = options?.view ?? options?.viewport ?? null;
        let zone = options?.utmZone ?? view?.utmZone ?? view?.zone;
        if (!(Number.isInteger(zone) && zone >= 1 && zone <= 60)) {
          zone = isNum(view?.centerLat) && isNum(view?.centerLon) ? latLonToUtm(view.centerLat, view.centerLon).zone : null;
        }
        const u = latLonToUtm(p.lat, p.lon, zone ? { zone } : {});
        return { x: u.eastingM, y: -u.northingM };
      } catch { /* ниже приближение */ }
    }
    return { x: p.lon * 111320 * Math.cos((p.lat * Math.PI) / 180), y: -p.lat * 110540 };
  }
  for (const k of ["position", "pos", "center", "location"]) {
    if (p[k] !== undefined && p[k] !== p) return fallbackProject(p[k], options);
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
    return fallbackProject(src, options);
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
    const colors = sideColorsFor(side, options);
    const progress = progressForState(obj, normalizeProgress(obj));
    const bearingDeg = bearingOf(obj);
    const isMine = meta.category === "minefields";
    // строящийся объект: ready: false, progress < 100, либо мины ещё не установлены (armed: false)
    const unfinished = obj.ready === false || (progress !== null && progress < 1) || (isMine && obj.armed === false);
    const stopped = obj.completed !== true && obj.active === false && obj.ready !== false && !(isMine && obj.armed === false);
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
      inProgress: unfinished && !stopped && obj.completed !== true,
      detail: detailOf(ppm),
      label: typeof obj.label === "string" ? obj.label : (typeof obj.nameRu === "string" ? obj.nameRu : null),
      source: obj,
    };

    const fortState = obj.stage !== undefined && hint === "fortification" ? fortStateOf(obj, progress) : (obj.stage !== undefined ? fortStateOf(obj, progress) : null);
    if (fortState) {
      item.underConstruction = fortState.underConstruction;
      item.inProgress = fortState.showProgress;
    } else {
      item.underConstruction = item.inProgress;
    }
    if (type === "overhead_cover") item.shelter = shelterKindOf(obj);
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
      if (shape.axis) { item.axis = shape.axis; item.axisLenPx = shape.axisLenPx; item.crossPx = shape.crossPx; }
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
          widthM: isNum(b.widthM) ? b.widthM : 8,
          widthPx: r2(Math.max(6, (isNum(b.widthM) ? b.widthM : 8) * ppm)),
          cleared: b.cleared === true || prog === 1,
          progress: prog,
        });
      }
      const st = String(obj.status ?? "").toLowerCase();
      item.breached = obj.breached === true || st === "breached" || st === "lane" || obj.lane === true || lanes.some((l) => l.cleared);
      if (!lanes.length && (item.breached || st === "lane")) {
        // проход без геометрии — коридор через центр поперёк поля (для полосы — перпендикулярно её оси)
        const ext = shape.extentPx;
        const ax = shape.axis || { x: 1, y: 0 };
        const px = -ax.y; const py = ax.x;
        const half = shape.kind === "strip" && isNum(shape.crossPx) ? shape.crossPx / 2 + 6 : ext;
        lanes.push({
          id: null,
          start: { x: r2(item.center.x - px * half), y: r2(item.center.y - py * half) },
          end: { x: r2(item.center.x + px * half), y: r2(item.center.y + py * half) },
          widthM: 8,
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
    return { kind: "strip", axis: { x: r2((b.x - a.x) / len), y: r2((b.y - a.y) / len) }, axisLenPx: r2(len), crossPx: r2(w * 2), boundary, center: { x: r2((a.x + b.x) / 2), y: r2((a.y + b.y) / 2) }, extentPx: Math.max(12, Math.max(len / 2, w)) };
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

// ---------------------------------------------------------------------------
// Знаки по Наказу №140 (ВКДП 5(3)-00(01).02, підрозд. 6.7.1) и APP-6D / MIL-STD-2525D:
//   система траншей / fortified line — прямоугольная кремальера;
//   ячейка — открытая к тылу скоба (foxhole);
//   укрытие (блиндаж) — залитый квадрат; перекрытая щель — залитый прямоугольник с чертой перекрытия;
//   минное поле — прямоугольная рамка с минами: ПТ — залитый круг, ПП — залитый круг с двумя усиками;
//   проход — линия (до 6 м) или две линии (более 6 м) с разведёнными концами;
//   проволока — линия с крестиками «x»; надолбы — ряд залитых треугольников;
//   завал — ломаные «деревья» поперёк линии; противотанковый ров — ряд треугольников
//   (залитых — оборудован, контурных — в процессе оборудования).
// Цвет — по стороне, как в остальном модуле: ЗСУ синий, РФ красный, без стороны — зелёный.
// ---------------------------------------------------------------------------

const CONSTRUCTION_DASH = Object.freeze([5, 4]);

/** Вид перекрытого сооружения: блиндаж (залитый квадрат) или перекрытая щель. */
function shelterKindOf(obj) {
  const keys = [obj.shelterType, obj.structureType, obj.vizType, obj.engineeringType, obj.kind, obj.type, obj.fortificationType];
  for (const c of keys) {
    const k = String(c ?? "").trim().toLowerCase();
    if (["covered_slot", "covered_slit", "slit", "covered_trench", "slot"].includes(k)) return "covered_slot";
    if (["dugout", "bunker", "blindage"].includes(k)) return "dugout";
  }
  // стадия overhead_cover в src/engineering.js — «перекрытая щель»
  if (String(obj.stage ?? "").toLowerCase() === "overhead_cover") return "covered_slot";
  return "dugout";
}

function detailOf(ppm) {
  if (!(ppm > 0)) return "near";
  if (ppm < 0.2) return "far";
  if (ppm < 0.6) return "mid";
  return "near";
}

function polylineLengthPx(pts) {
  let l = 0;
  for (let i = 1; i < pts.length; i++) l += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  return l;
}

/** Точка и касательная на расстоянии d от начала ломаной. */
function pointAtDistance(pts, d) {
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]; const b = pts[i];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len <= 0) continue;
    if (acc + len >= d || i === pts.length - 1) {
      const t = clamp((d - acc) / len, 0, 1);
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, tx: (b.x - a.x) / len, ty: (b.y - a.y) / len };
    }
    acc += len;
  }
  return { x: pts[0].x, y: pts[0].y, tx: 1, ty: 0 };
}

function tangentAtMid(pts) {
  return pointAtDistance(pts, polylineLengthPx(pts) / 2);
}

/** Прямоугольная кремальера вдоль ломаной; зубцы выступают в сторону противника. */
function crenelPoints(pts, period, amp, bearingDeg) {
  const total = polylineLengthPx(pts);
  const out = [];
  const at = (d, off) => {
    const q = pointAtDistance(pts, d);
    const n = enemyNormal(q.tx, q.ty, bearingDeg);
    return P(q.x + n.x * off, q.y + n.y * off);
  };
  out.push(at(0, 0));
  let d = 0;
  const low = period * 0.5;
  const high = period * 0.5;
  while (d + low < total - 0.5) {
    const a = d + low;
    out.push(at(a, 0));
    out.push(at(a, amp));
    const b = Math.min(total, a + high);
    out.push(at(b, amp));
    out.push(at(b, 0));
    d = b;
    if (b >= total) break;
  }
  out.push(at(total, 0));
  return out;
}

function frameAt(q, bearingDeg) {
  const n = enemyNormal(q.tx, q.ty, bearingDeg);
  const t = { x: q.tx, y: q.ty };
  return (u, v) => P(q.x + t.x * u + n.x * v, q.y + t.y * u + n.y * v);
}

/** Ячейка: скоба, открытая в тыл (APP-6D foxhole), раскрытие — в тыл. */
function foxholePrims(q, bearingDeg, w, depth, dash, role) {
  const L = frameAt(q, bearingDeg);
  return [{
    k: "polyline", role, width: 1.8, dash,
    pts: [L(-w / 2, -depth * 0.55), L(-w / 2, depth * 0.45), L(w / 2, depth * 0.45), L(w / 2, -depth * 0.55)],
  }];
}

/** Блиндаж: залитый квадрат с центром на линии. */
function dugoutPrims(q, bearingDeg, h, inProgress) {
  const L = frameAt(q, bearingDeg);
  return [{
    k: "polygon", closed: true, fill: !inProgress, width: 1.6, role: "dugout", dash: inProgress ? [3, 2] : null,
    pts: [L(-h / 2, -h / 2), L(h / 2, -h / 2), L(h / 2, h / 2), L(-h / 2, h / 2)],
  }];
}

/** Перекрытая щель: вытянутый вдоль траншеи прямоугольник с чертой перекрытия со стороны противника. */
function coveredSlotPrims(q, bearingDeg, len, wid, inProgress) {
  const L = frameAt(q, bearingDeg);
  const dash = inProgress ? [3, 2] : null;
  return [
    { k: "polygon", closed: true, fill: !inProgress, width: 1.4, role: "covered-slot", dash,
      pts: [L(-len / 2, -wid / 2), L(len / 2, -wid / 2), L(len / 2, wid / 2), L(-len / 2, wid / 2)] },
    // черта перекрытия лежит прямо на передней стороне корпуса и выступает за его края (подземное укрытие)
    { k: "line", role: "slot-roof", width: 2.4, dash, pts: [L(-len * 0.5 - 5, wid * 0.5), L(len * 0.5 + 5, wid * 0.5)] },
  ];
}

function pointPrims(type, center, size, bearingDeg, inProgress, item = null) {
  const s = size / 2;
  const L = localFrame(center, bearingDeg);
  const out = [];
  const dash = inProgress ? [4, 3] : null;
  const q = { x: center.x, y: center.y, tx: -dirOf(bearingDeg).y, ty: dirOf(bearingDeg).x };
  if (type === "hasty") {
    out.push(...foxholePrims(q, bearingDeg, s * 1.5, s * 1.1, dash, "foxhole"));
  } else if (type === "standing_trench") {
    const a = s * 0.55;
    out.push({ k: "polyline", role: "trench", width: 2.2, dash, pts: [
      L(-1.7 * s, 0), L(-1.15 * s, 0), L(-1.15 * s, a), L(-0.35 * s, a), L(-0.35 * s, 0),
      L(0.35 * s, 0), L(0.35 * s, a), L(1.15 * s, a), L(1.15 * s, 0), L(1.7 * s, 0)] });
  } else if (type === "overhead_cover") {
    if (item && item.shelter === "covered_slot") out.push(...coveredSlotPrims(q, bearingDeg, s * 2.2, s * 0.9, inProgress));
    else out.push(...dugoutPrims(q, bearingDeg, s * 1.5, inProgress));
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


/** Подломаная между расстояниями d0..d1 вдоль ломаной. */
function subPolyline(pts, d0, d1) {
  const out = [];
  const a = pointAtDistance(pts, d0);
  out.push({ x: a.x, y: a.y });
  let acc = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    acc += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    if (acc > d0 + 1e-6 && acc < d1 - 1e-6) out.push({ x: pts[i].x, y: pts[i].y });
  }
  const b = pointAtDistance(pts, d1);
  out.push({ x: b.x, y: b.y });
  return out;
}

function fortLinePrims(type, pts, bearingDeg, inProgress, sp, item) {
  const out = [];
  const dash = inProgress ? CONSTRUCTION_DASH : null;
  const len = polylineLengthPx(pts);
  const detail = item && item.detail ? item.detail : "near";
  const amp = detail === "far" ? 4 : 6;
  const period = clamp(sp * (detail === "far" ? 1.6 : 1.2), 12, 30);
  if (type === "hasty") {
    // ячейки для стрельбы лёжа: отдельные скобы (foxhole), шире, чем выше, открытые в тыл; без соединительной линии.
    // строящиеся ячейки — пунктирные скобы
    const w = detail === "far" ? 11 : 14;
    const depth = detail === "far" ? 6 : 8;
    const step = Math.max(w * 1.9, clamp(sp * 1.6, 22, 36));
    let cells = samplePolyline(pts, step);
    if (!cells.length || len < step) cells = [tangentAtMid(pts)];
    if (detail === "far" && cells.length > 3) cells = cells.filter((_, i) => i % 2 === 0);
    for (const q of cells) out.push(...foxholePrims(q, bearingDeg, w, depth, inProgress ? [2.5, 2.5] : null, "pit"));
    return out;
  }
  if (type === "standing_trench") {
    // окоп полного профиля: отдельные короткие кремальерные участки (отдельные окопы) с промежутками
    const secLen = period * 1.5;
    const gap = period * 0.8;
    const n = Math.max(1, Math.floor((len + gap) / (secLen + gap)));
    const used = n * secLen + (n - 1) * gap;
    let d = Math.max(0, (len - used) / 2);
    if (len < secLen * 0.6) {
      out.push({ k: "polyline", pts: crenelPoints(pts, Math.max(6, len / 2), amp, bearingDeg), width: 2.2, dash, role: "trench" });
    } else {
      for (let i = 0; i < n; i++) {
        const sub = subPolyline(pts, d, Math.min(len, d + secLen));
        out.push({ k: "polyline", pts: crenelPoints(sub, secLen / 3, amp, bearingDeg), width: 2.2, dash, role: "trench-section" });
        d += secLen + gap;
      }
    }
  } else if (len < 10) {
    out.push({ k: "polyline", pts: pts.map((p) => P(p.x, p.y)), width: 2.2, dash, role: "trench" });
  } else {
    out.push({ k: "polyline", pts: crenelPoints(pts, period, amp, bearingDeg), width: 2.2, dash, role: "trench" });
  }
  if (type === "overhead_cover") {
    // один блиндаж на позицию отделения — в середине линии; перекрытых щелей — одна или две
    const slot = item && item.shelter === "covered_slot";
    let spots;
    if (slot && len >= 70 && detail !== "far") {
      const q1 = pointAtDistance(pts, len / 3); const q2 = pointAtDistance(pts, (len * 2) / 3);
      spots = [q1, q2];
    } else spots = [tangentAtMid(pts)];
    for (const q of spots) {
      if (slot) out.push(...coveredSlotPrims(q, bearingDeg, detail === "far" ? 14 : 20, detail === "far" ? 5 : 6, inProgress));
      else out.push(...dugoutPrims(q, bearingDeg, detail === "far" ? 8 : 11, inProgress));
    }
  }
  return out;
}

function linePrims(type, pts, bearingDeg, inProgress, spacingPx, item = null) {
  const out = [];
  const dash = inProgress ? CONSTRUCTION_DASH : null;
  const detail = item && item.detail ? item.detail : "near";
  const sp = clamp(spacingPx, 12, 30);
  const len = polylineLengthPx(pts);
  if (type === "hasty" || type === "standing_trench" || type === "overhead_cover") {
    out.push(...fortLinePrims(type, pts, bearingDeg, inProgress, sp, item));
  } else if (type === "trench_line") {
    const period = clamp(sp * (detail === "far" ? 1.6 : 1.2), 12, 30);
    if (len < 10) out.push({ k: "polyline", pts: pts.map((p) => P(p.x, p.y)), width: 2.2, dash, role: "trench" });
    else out.push({ k: "polyline", pts: crenelPoints(pts, period, detail === "far" ? 4 : 6, bearingDeg), width: 2.2, dash, role: "trench" });
  } else if (type === "wire") {
    // однорядное проволочное заграждение: линия с крестиками «x»
    out.push({ k: "polyline", pts: pts.map((p) => P(p.x, p.y)), width: 1.3, dash, role: "wire" });
    const h = detail === "far" ? 3 : 4.2;
    let marks = samplePolyline(pts, clamp(sp * 1.6, 22, 40));
    if (!marks.length) marks = [tangentAtMid(pts)];
    for (const q of marks) {
      const n = { x: -q.ty, y: q.tx };
      out.push({ k: "line", role: "wire-x", width: 1.5, pts: [P(q.x - q.tx * h - n.x * h, q.y - q.ty * h - n.y * h), P(q.x + q.tx * h + n.x * h, q.y + q.ty * h + n.y * h)] });
      out.push({ k: "line", role: "wire-x", width: 1.5, pts: [P(q.x - q.tx * h + n.x * h, q.y - q.ty * h + n.y * h), P(q.x + q.tx * h - n.x * h, q.y + q.ty * h - n.y * h)] });
    }
  } else if (type === "dragons_teeth") {
    // надолбы: ряд залитых треугольников основанием на линии, вершиной к противнику
    const h = detail === "far" ? 6 : 9;
    const w = h * 0.5;
    // отдельные треугольники с промежутком примерно в ширину треугольника
    let marks = samplePolyline(pts, w * 4);
    if (!marks.length) marks = [tangentAtMid(pts)];
    for (const q of marks) {
      const n = enemyNormal(q.tx, q.ty, bearingDeg);
      out.push({ k: "polygon", closed: true, fill: !inProgress, width: 1.3, dash: inProgress ? [3, 2] : null, role: "teeth",
        pts: [P(q.x - q.tx * w, q.y - q.ty * w), P(q.x + q.tx * w, q.y + q.ty * w), P(q.x + n.x * h, q.y + n.y * h)] });
    }
  } else if (type === "abatis") {
    // завал: пары перекрещенных ломаных «деревьев» поперёк линии, с изломом и короткой горизонтальной полкой на концах
    out.push({ k: "polyline", pts: pts.map((p) => P(p.x, p.y)), width: 1.2, dash, role: "abatis-line" });
    const h = detail === "far" ? 7 : 10;
    let marks = samplePolyline(pts, h * (detail === "far" ? 2.4 : 2.8));
    if (!marks.length) marks = [tangentAtMid(pts)];
    for (const q of marks) {
      const n = enemyNormal(q.tx, q.ty, bearingDeg);
      const t = { x: q.tx, y: q.ty };
      const L = (u, v) => P(q.x + t.x * u * h + n.x * v * h, q.y + t.y * u * h + n.y * v * h);
      // дерево: полка сверху, излом-зигзаг, полка снизу
      out.push({ k: "polyline", role: "abatis", width: 1.5, dash, pts: [
        L(-0.75, 0.95), L(-0.2, 0.95), L(0.2, 0.35), L(-0.2, -0.2), L(0.25, -0.75), L(0.25, -0.95), L(0.8, -0.95)] });
      // второе бревно, перекрещивающее первое
      out.push({ k: "line", role: "abatis", width: 1.5, dash, pts: [L(0.55, 0.9), L(-0.5, -0.9)] });
    }
  } else if (type === "at_ditch") {
    // противотанковый ров: ряд треугольников; оборудован — залитые, в процессе — контурные
    const h = detail === "far" ? 6 : 9;
    const w = h * 0.52;
    let marks = samplePolyline(pts, w * 2);
    if (!marks.length) marks = [tangentAtMid(pts)];
    for (const q of marks) {
      const e = enemyNormal(q.tx, q.ty, bearingDeg);
      // острия противотанкового рва направлены от противника
      const n = { x: -e.x, y: -e.y };
      out.push({ k: "polygon", closed: true, fill: !inProgress, width: 1.4, role: "ditch",
        pts: [P(q.x - q.tx * w, q.y - q.ty * w), P(q.x + q.tx * w, q.y + q.ty * w), P(q.x + n.x * h, q.y + n.y * h)] });
    }
  }
  return out;
}

function mineGlyphPrims(kind, c, r, hollow = false) {
  const out = [];
  if (kind === "at") {
    out.push({ k: "circle", c: P(c.x, c.y), r: r2(r), fill: !hollow, width: 1.3, role: "mine-at" });
  } else {
    out.push({ k: "circle", c: P(c.x, c.y), r: r2(r), fill: !hollow, width: 1.3, role: "mine-ap" });
    // два усика вверх от круга (ПП-мина)
    for (const s of [-1, 1]) {
      out.push({ k: "line", role: "mine-ap", width: 1.2,
        pts: [P(c.x + s * r * 0.45, c.y - r * 0.85), P(c.x + s * r * 1.15, c.y - r * 1.75)] });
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

/** Разведённые концы линии прохода («вилка»). */
function forkPrims(end, dirOut, nx, ny, size, role) {
  const bx = end.x + dirOut.x * size; const by = end.y + dirOut.y * size;
  return [-1, 1].map((s) => ({ k: "line", role, width: 1.6,
    pts: [P(end.x, end.y), P(bx + nx * size * 0.7 * s, by + ny * size * 0.7 * s)] }));
}

function minefieldPrims(item) {
  const out = [];
  const under = (item.underConstruction ?? item.inProgress) === true;
  const dash = item.suspected || under ? [6, 4] : null;
  let b = item.boundary;
  if (item.shape === "strip" && item.crossPx !== undefined && item.crossPx < 12 && item.axis) {
    // узкая на экране полоса: минимальная экранная толщина рамки, чтобы знак читался
    const ax = item.axis; const nx = -ax.y; const ny = ax.x;
    const grow = (12 - item.crossPx) / 2;
    const c = item.center;
    b = b.map((p) => {
      const side = (p.x - c.x) * nx + (p.y - c.y) * ny;
      const sg = side >= 0 ? 1 : -1;
      return { x: p.x + nx * grow * sg, y: p.y + ny * grow * sg };
    });
  }
  out.push({ k: "polygon", pts: b, closed: true, fill: !under, width: 1.6, dash, role: "boundary" });
  let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity;
  for (const p of b) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y); }
  const c = item.center;
  const lanes = item.lanes || [];
  // доступная длина вдоль поля
  let span = Math.max(maxX - minX, maxY - minY);
  let axis = { x: 1, y: 0 };
  if (item.axis) { axis = item.axis; span = item.axisLenPx ?? span; }
  const cross = item.crossPx ?? Math.min(maxX - minX, maxY - minY);
  const detail = item.detail || "near";
  const hollow = under;
  const glyph = (kind, p, r) => out.push(...mineGlyphPrims(kind, p, r, hollow));
  const kindAt = (i) => (item.type === "ap_minefield" ? "ap" : item.type === "mixed_minefield" ? (i % 2 === 0 ? "ap" : "at") : "at");
  if (!lanes.length) {
    let count = detail === "far" ? 2 : 3;
    if (span < 26) count = 1;
    else if (span < 48) count = Math.min(count, 2);
    if (detail === "far" && item.type === "mixed_minefield" && span >= 14) count = 2;
    const gr = clamp(Math.min(span / (count * 3.2), Math.max(cross * 0.26, 3)), detail === "far" ? 2.6 : 2.2, detail === "far" ? 3.6 : 6);
    for (let i = 0; i < count; i++) {
      const off = (i - (count - 1) / 2) * gr * 3.4;
      const p = { x: c.x + axis.x * off, y: c.y + axis.y * off };
      let kind = kindAt(i);
      if (item.type === "mixed_minefield" && count === 3) kind = i === 1 ? "at" : "ap";
      glyph(kind, p, gr);
      if (item.type === "mixed_minefield" && count === 1) out.push(...mineGlyphPrims("ap", p, gr, true).slice(1));
    }
  } else {
    // проходы: знаки мин по обе стороны прохода, не перекрывая его
    const gr = clamp(Math.min(span / 10, Math.max(cross * 0.26, 3)), detail === "far" ? 2.4 : 2.2, detail === "far" ? 3.4 : 6);
    const offs = lanes.map((lane) => {
      const mx = (lane.start.x + lane.end.x) / 2; const my = (lane.start.y + lane.end.y) / 2;
      return { o: (mx - c.x) * axis.x + (my - c.y) * axis.y, half: Math.max(lane.widthPx / 2, 3) + gr * 1.9 + 2 };
    }).sort((u, v) => u.o - v.o);
    const cuts = [{ lo: -Infinity, hi: -span / 2 }];
    for (const q of offs) cuts.push({ lo: q.o - q.half, hi: q.o + q.half });
    cuts.push({ lo: span / 2, hi: Infinity });
    let idx = 0;
    for (let i = 1; i < cuts.length; i++) {
      const a0 = cuts[i - 1].hi; const a1 = cuts[i].lo;
      const avail = a1 - a0;
      if (avail < gr * 2.2) continue;
      const n = Math.max(1, Math.min(detail === "far" ? 1 : 2, Math.floor(avail / (gr * 3.4))));
      for (let j = 0; j < n; j++) {
        const off = a0 + (avail * (j + 0.5)) / n;
        glyph(kindAt(idx++), { x: c.x + axis.x * off, y: c.y + axis.y * off }, gr);
      }
    }
    if (idx === 0) glyph(kindAt(0), { x: c.x + axis.x * span * 0.3, y: c.y + axis.y * span * 0.3 }, Math.max(2, gr * 0.8));
  }

  for (const lane of lanes) {
    const len = Math.hypot(lane.end.x - lane.start.x, lane.end.y - lane.start.y) || 1;
    const tx = (lane.end.x - lane.start.x) / len; const ty = (lane.end.y - lane.start.y) / len;
    const nx = -ty; const ny = tx;
    const wide = lane.widthM > 6;
    const hw = clamp(lane.widthPx / 2, 2.5, 9);
    const prog = lane.cleared ? 1 : clamp(lane.progress ?? 0, 0, 1);
    const tipEnd = { x: lane.start.x + (lane.end.x - lane.start.x) * prog, y: lane.start.y + (lane.end.y - lane.start.y) * prog };
    const ld = lane.cleared ? null : [4, 3];
    const lines = wide ? [-1, 1] : [0];
    // концы прохода немного выходят за границу поля
    const ext = clamp(hw * 0.9, 4, 7);
    const laneA = { x: lane.start.x - tx * ext, y: lane.start.y - ty * ext };
    const laneB = lane.cleared ? { x: lane.end.x + tx * ext, y: lane.end.y + ty * ext } : tipEnd;
    for (const s of lines) {
      out.push({ k: "line", role: "lane", width: 1.8, dash: ld,
        pts: [P(laneA.x + nx * hw * s, laneA.y + ny * hw * s), P(laneB.x + nx * hw * s, laneB.y + ny * hw * s)] });
    }
    if (lane.cleared) {
      const fs = clamp(hw * 1.3, 4, 8);
      if (wide) {
        for (const s of [-1, 1]) {
          const e1 = { x: laneB.x + nx * hw * s, y: laneB.y + ny * hw * s };
          const s1 = { x: laneA.x + nx * hw * s, y: laneA.y + ny * hw * s };
          out.push({ k: "line", role: "lane", width: 1.6, pts: [P(e1.x, e1.y), P(e1.x + tx * fs + nx * fs * 0.8 * s, e1.y + ty * fs + ny * fs * 0.8 * s)] });
          out.push({ k: "line", role: "lane", width: 1.6, pts: [P(s1.x, s1.y), P(s1.x - tx * fs + nx * fs * 0.8 * s, s1.y - ty * fs + ny * fs * 0.8 * s)] });
        }
      } else {
        out.push(...forkPrims(laneB, { x: tx, y: ty }, nx, ny, fs, "lane"));
        out.push(...forkPrims(laneA, { x: -tx, y: -ty }, nx, ny, fs, "lane"));
      }
    }
  }
  return out;
}

function progressPrims(item) {
  if (!item.inProgress || item.progress === null) return [];
  const g = item.geometry || ENGINEERING_SYMBOL_CATALOG[item.type].geometry;
  let c;
  if (g === "area") {
    // кольцо прогресса — сразу за правым краем рамки минного поля
    let maxX = -Infinity;
    for (const p of item.boundary || []) maxX = Math.max(maxX, p.x);
    c = { x: maxX + 7, y: item.center.y };
  } else {
    const a = labelAnchor(item, true);
    c = { x: a.x - 9, y: a.y - 3 };
  }
  return [{
    k: "arc", c: P(c.x, c.y), r: 4, a0: -Math.PI / 2, a1: -Math.PI / 2 + Math.PI * 2 * item.progress,
    width: 1.8, role: "progress", track: true,
  }];
}

function labelFor(item, options) {
  if (options.showLabels === false) return null;
  const parts = [];
  if (item.label) parts.push(item.label.length > 10 ? item.label.slice(0, 9) + "…" : item.label);
  else if (item.type.endsWith("minefield")) {
    const kind = item.type === "at_minefield" ? "ПТ" : item.type === "ap_minefield" ? "ПП" : "СМ";
    parts.push(item.breached ? "ПРОХОД" : item.suspected ? "МИНЫ? " + kind : "МИНЫ " + kind);
  }
  if (item.inProgress && item.progress !== null && item.progress < 1) parts.push(Math.round(item.progress * 100) + "%");
  else if (item.inProgress) parts.push("стр.");
  return parts.length ? parts.join(" ") : null;
}

/** Компактная подпись: у конца линии с тыльной стороны, у минного поля — справа от рамки. */
function labelAnchor(item, forProgress = false) {
  const g = item.geometry || ENGINEERING_SYMBOL_CATALOG[item.type].geometry;
  if (g === "point") return { x: r2(item.center.x), y: r2(item.center.y + item.sizePx * 0.6 + 9) };
  if (g === "line" && Array.isArray(item.points) && item.points.length >= 2) {
    const pts = item.points;
    const e = pts[pts.length - 1];
    const p = pts[pts.length - 2];
    const l = Math.hypot(e.x - p.x, e.y - p.y) || 1;
    const tx = (e.x - p.x) / l; const ty = (e.y - p.y) / l;
    const n = enemyNormal(tx, ty, item.bearingDeg);
    const back = 11;
    return { x: r2(e.x + tx * 6 - n.x * back + (forProgress ? 0 : 8)), y: r2(e.y + ty * 6 - n.y * back + 3) };
  }
  const b = item.boundary || [];
  let maxX = -Infinity; let cy = item.center.y;
  for (const p of b) maxX = Math.max(maxX, p.x);
  const ring = item.inProgress && item.progress !== null ? 12 : 0;
  return { x: r2(maxX + 6 + (forProgress ? 0 : 8) + ring), y: r2(cy + 3) };
}

function primsForItem(item, options) {
  const g = item.geometry || ENGINEERING_SYMBOL_CATALOG[item.type].geometry;
  let prims;
  const dashed = item.underConstruction ?? item.inProgress;
  if (g === "point") prims = pointPrims(item.type, item.center, item.sizePx, item.bearingDeg, dashed, item);
  else if (g === "line") prims = linePrims(item.type, item.points, item.bearingDeg, dashed, isNum(options.spacingPx) ? options.spacingPx : 18, item);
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
  const toneOverride = options && options.sideTones && typeof options.sideTones === "object";
  for (const src of spec.items) {
    // готовая спецификация могла быть построена без sideTones — оттенок из options применяется при отрисовке
    const item = toneOverride ? { ...src, color: sideColorsFor(src.side, options).stroke, fill: sideColorsFor(src.side, options).fill } : src;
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
      ctx.lineWidth = clamp(pr.width || 1.5, 1, 3.2);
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
    if (label && typeof ctx.fillText === "function" && item.detail !== "far") {
      const a = labelAnchor(item);
      ctx.font = "600 8.5px system-ui, sans-serif";
      ctx.textAlign = "left";
      if (typeof ctx.strokeText === "function") {
        ctx.lineWidth = 2.4;
        ctx.strokeStyle = "rgba(255, 255, 255, 0.85)";
        setDash(ctx, null);
        ctx.strokeText(label, a.x, a.y);
      }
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
    return '<circle' + (pr.role ? ' data-role="' + pr.role + '"' : "") + ' cx="' + pr.c.x + '" cy="' + pr.c.y + '" r="' + pr.r + '" fill="' + (pr.fill ? color : "none") + '" stroke="' + color + '" stroke-width="' + pr.width + '"' + dash + "/>";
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
  const colors = sideColorsFor(side, options);
  const size = isNum(options.size) ? options.size : 64;
  const merged = { ...obj };
  for (const k of ["bearingDeg", "progress", "breached", "status", "suspected"]) if (options[k] !== undefined) merged[k] = options[k];
  if (options.lane === true) merged.status = "lane";
  const bearingDeg = bearingOf(merged);
  let progress = progressForState(merged, normalizeProgress(merged));
  const svgMine = meta.category === "minefields";
  let inProgress = (merged.ready === false || (progress !== null && progress < 1) || (svgMine && merged.armed === false)) && merged.completed !== true;
  const svgFort = fortStateOf(merged, progress);
  let underConstruction = inProgress;
  if (svgFort) { underConstruction = svgFort.underConstruction; inProgress = svgFort.showProgress; }

  // синтетическая геометрия в квадрате size×size
  const item = {
    id: obj.id ?? null, type, category: meta.category, nameRu: meta.nameRu, side,
    color: colors.stroke, fill: colors.fill, bearingDeg, progress, inProgress, underConstruction,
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
  if (type === "overhead_cover") {
    const k = shelterKindOf(merged);
    item.shelter = options.shelter === "covered_slot" || options.shelter === "dugout" ? options.shelter : (typeof typeOrObject === "string" && typeOrObject === "overhead_cover" ? "dugout" : k);
  }
  item.detail = "near";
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
        drawCoverBadge(ctx, coverBadgeText(hit), up.x + (options.badgeOffsetPx ?? 18), up.y + 14, sideColorsFor(side, options).stroke);
      }
    }
  }
  return result;
}
