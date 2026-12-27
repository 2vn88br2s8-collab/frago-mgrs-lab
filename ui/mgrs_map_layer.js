// ui/mgrs_map_layer.js — 2D-карта MGRS (Волна 2, @MGRSPHYS):
// чистый 2D-рендер OpenTopoMap / OSM (Canvas 2D, без 3D), непрерывные координаты MGRS без гексов,
// плавный pan/zoom (мышь, колесо, тач + pinch), переключаемые слои сетки MGRS и грунтов/проходимости,
// непрерывные маршруты MGRS (src/mgrs_pathfinding.js) с телеметрией топлива/усталости,
// лучи метрической видимости LOS (src/physical_los.js) с видимым и перекрытым участками,
// точные screenToWorld / worldToScreen и тач-дружелюбный хит-тест знаков (>= 44 px на таче).

import {
  latLonToMgrs, latLonToUtm, utmToLatLon, utmToMgrs, distanceMeters, toUtm, describePosition,
} from "../src/mgrs.js";
import { HOSTOMEL_AO_REFERENCE_POINTS, computeLineOfSight } from "../src/physical_los.js";
import {
  getSoilAtLatLon, getTopoTileUrl, latLonToTileFraction, tileToLatLon, SOIL_DATA, TOPO_PROVIDERS,
} from "../src/theater_soil_map.js";
import { findPath } from "../src/mgrs_pathfinding.js";
import * as defaultSymbolsLayer from "./mgrs_symbols_layer.js";
import { drawSensorZonesOnCanvas, renderFusedContactSymbolSvg, GHOST_CONTACT_OPACITY } from "../src/sensor_viz.js";
import { drawEngineeringOnCanvas, drawEngineeringCoverIndicators } from "../src/engineering_viz.js";
import { getEngineeringView } from "../src/engineering.js";
import { describeUnitStatusBadges } from "./mgrs_card_roster.js";

export const MAP_LAYER_CONTRACT_VERSION = "1.0.0";

const TILE_SIZE = 256;
const MIN_ZOOM = 11;
const MAX_ZOOM = 18;
const TAP_SLOP_MOUSE_PX = 6;
const TAP_SLOP_TOUCH_PX = 10;
const LONG_PRESS_MS = 450;
const MOUSE_HIT_RADIUS_PX = 24;
export const TOUCH_HIT_RADIUS_PX = 48;

const DEFAULT_CENTER = { lat: 50.6035, lon: 30.1919 };

const ROUTE_COLORS = {
  line: "#38bdf8",
  cover: "#a3e635",
  start: "#22c55e",
  goal: "#38bdf8",
  waypoint: "#e0f2fe",
  crossing: "#facc15",
  obstacle: "#fb7185",
};

const LOS_COLORS = {
  visible: "#22d3ee",
  blocked: "#e11d48",
  marker: "#ef4444",
};

// Сторона маршрута: единый светло-голубой для ЗСУ (своих), красный для РФ (противника).
export const ROUTE_SIDE_COLORS = Object.freeze({ zsu: "#38bdf8", rf: "#ef4444" });
const HOSTILE_SIDE_TOKENS = new Set(["rf", "hostile", "ru", "red", "enemy", "opfor"]);
const FRIENDLY_SIDE_TOKENS = new Set(["zsu", "friendly", "ua", "ukr", "blue", "friend", "allied"]);
const ROUTE_ARROW_LEN_PX = 11;
const ROUTE_ARROW_HALF_W_PX = 5;
const ROUTE_ARROW_LONG_SEGMENT_PX = 80;
const ROUTE_ARROW_SPACING_PX = 110;

/** Нормализует обозначение стороны: "rf" | "zsu" | null (не задано / неизвестно). */
export function normalizeRouteSide(side) {
  if (side == null) return null;
  const t = String(side).trim().toLowerCase();
  if (HOSTILE_SIDE_TOKENS.has(t)) return "rf";
  if (FRIENDLY_SIDE_TOKENS.has(t)) return "zsu";
  return null;
}

/** Сторона из объекта маршрута / запроса / опций: side, unit.side, affiliation. */
function sideFromSource(src) {
  if (!src || typeof src !== "object" || Array.isArray(src)) return null;
  return normalizeRouteSide(src.side)
    ?? normalizeRouteSide(src.unit && typeof src.unit === "object" ? src.unit.side : null)
    ?? normalizeRouteSide(src.affiliation);
}

function scaleLabelForZoom(z) {
  if (z >= 17) return "1:5 000";
  if (z >= 15) return "1:10 000";
  if (z >= 14) return "1:25 000";
  if (z >= 12) return "1:50 000";
  return "1:100 000";
}

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

function isFiniteNum(v) { return typeof v === "number" && Number.isFinite(v); }

/** Приводит точку (lat/lon, MGRS-строка, UTM, {mgrs}) к { lat, lon }. */
function toLatLon(p) {
  if (!p) return null;
  if (typeof p === "string") {
    const d = describePosition(p);
    return { lat: d.lat, lon: d.lon };
  }
  if (typeof p === "object") {
    if (isFiniteNum(p.lat) && isFiniteNum(p.lon)) return { lat: p.lat, lon: p.lon };
    if (p.position) return toLatLon(p.position);
    try {
      const d = describePosition(p);
      return { lat: d.lat, lon: d.lon };
    } catch {
      return null;
    }
  }
  return null;
}

function colorStringToRgba(color, alpha) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(color || ""));
  if (!m) return "rgba(160, 140, 90, " + alpha + ")";
  const n = parseInt(m[1], 16);
  return "rgba(" + ((n >> 16) & 255) + ", " + ((n >> 8) & 255) + ", " + (n & 255) + ", " + alpha + ")";
}

function fmtDist(m) {
  if (!isFiniteNum(m)) return "—";
  return m >= 1000 ? (m / 1000).toFixed(2) + " км" : Math.round(m) + " м";
}

function fmtTime(s) {
  if (!isFiniteNum(s)) return "—";
  if (s < 60) return Math.round(s) + " с";
  const mm = Math.floor(s / 60);
  const ss = Math.round(s % 60);
  return mm + " мин " + String(ss).padStart(2, "0") + " с";
}

/**
 * Создаёт контроллер 2D-карты MGRS.
 * @param {HTMLCanvasElement} canvas
 * @param {object} [options]
 */
export function createMgrsMapLayer(canvas, options = {}) {
  const ctx = canvas.getContext("2d");
  let opts = options;
  const symbolsLayer = opts.symbolsLayer || defaultSymbolsLayer;
  const onMapTap = typeof opts.onMapTap === "function" ? opts.onMapTap : () => {};
  const onLongPress = typeof opts.onLongPress === "function" ? opts.onLongPress : () => {};
  const onViewportChange = typeof opts.onViewportChange === "function" ? opts.onViewportChange : () => {};
  const onRoutePlanned = typeof opts.onRoutePlanned === "function" ? opts.onRoutePlanned : () => {};
  const win = typeof window !== "undefined" ? window : null;
  const requestFrame = (win && typeof win.requestAnimationFrame === "function")
    ? (cb) => win.requestAnimationFrame(cb)
    : (cb) => setTimeout(cb, 16);
  const cancelFrame = (win && typeof win.cancelAnimationFrame === "function")
    ? (id) => win.cancelAnimationFrame(id)
    : (id) => clearTimeout(id);

  let centerLat = opts.centerLat ?? DEFAULT_CENTER.lat;
  let centerLon = opts.centerLon ?? DEFAULT_CENTER.lon;
  let zoom = clamp(opts.zoom ?? 14, MIN_ZOOM, MAX_ZOOM);
  let width = 0;
  let height = 0;
  let dpr = 1;
  let lastState = { units: [], selectedUnitId: null };
  let topoProvider = TOPO_PROVIDERS[opts.topoProvider] ? opts.topoProvider : "opentopomap";
  let destroyed = false;

  // Маршрут: массив точек (контракт setActiveRoute) + необязательный результат findPath.
  let activeRoute = null; // массив {lat, lon, ...} для отрисовки
  let routeResult = null; // результат src/mgrs_pathfinding.js
  let routeRequest = null; // исходный запрос (препятствия для отрисовки)
  let routeWaypoints = []; // промежуточные точки пользователя
  let routeSideExplicit = null;
  let activeRouteMeta = null; // явно заданная сторона маршрута ("zsu" | "rf") или null

  // LOS: один луч или несколько.
  let losRay = null;
  let losRays = [];

  const layerFlags = {
    topo: true,
    mgrsGrid: true,
    soil: false,
    units: true,
    routes: true,
    los: true,
    sensors: true,
    engineering: true,
    ...(opts.layerFlags || {}),
  };

  const tileCache = new Map();
  const TILE_CACHE_LIMIT = 512;

  // ------------------------------------------------------------------ размеры

  function resize() {
    const winDpr = win ? (win.devicePixelRatio || 1) : 1;
    dpr = Math.max(1, Math.min(3, opts.devicePixelRatio ?? winDpr));
    const fallbackW = win ? win.innerWidth : 800;
    const fallbackH = win ? win.innerHeight : 600;
    width = Math.max(1, opts.width ?? (canvas.clientWidth || fallbackW));
    height = Math.max(1, opts.height ?? (canvas.clientHeight || fallbackH));
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }

  function setSize(w, h, pixelRatio) {
    if (isFiniteNum(w) && w > 0) opts = { ...opts, width: w };
    if (isFiniteNum(h) && h > 0) opts = { ...opts, height: h };
    if (isFiniteNum(pixelRatio) && pixelRatio > 0) opts = { ...opts, devicePixelRatio: pixelRatio };
    resize();
    render(lastState);
    onViewportChange(getViewport());
  }

  // ------------------------------------------------------------------ преобразования координат

  function worldToScreen(lat, lon) {
    if (lat && typeof lat === "object" && lon === undefined) {
      const ll = toLatLon(lat);
      if (!ll) return { x: NaN, y: NaN };
      lat = ll.lat;
      lon = ll.lon;
    }
    const c = latLonToTileFraction(centerLat, centerLon, zoom);
    const p = latLonToTileFraction(lat, lon, zoom);
    return {
      x: width / 2 + (p.x - c.x) * TILE_SIZE,
      y: height / 2 + (p.y - c.y) * TILE_SIZE,
    };
  }

  function screenToLatLon(sx, sy) {
    const c = latLonToTileFraction(centerLat, centerLon, zoom);
    const tx = c.x + (sx - width / 2) / TILE_SIZE;
    const ty = c.y + (sy - height / 2) / TILE_SIZE;
    return tileToLatLon(tx, ty, zoom);
  }

  function screenToWorld(sx, sy) {
    const ll = screenToLatLon(sx, sy);
    const lat = ll.lat;
    const lon = ll.lon;
    const utm = latLonToUtm(lat, lon);
    const mgrs = latLonToMgrs(lat, lon, 1);
    const soil = getSoilAtLatLon(lat, lon);
    return { lat, lon, utm, eastingM: utm.eastingM, northingM: utm.northingM, mgrs, soil };
  }

  function metersPerPixelAt(lat, z) {
    return (156543.03392 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, z);
  }

  function getViewport() {
    return {
      centerLat,
      centerLon,
      zoom,
      width,
      height,
      dpr,
      metersPerPixel: metersPerPixelAt(centerLat, zoom),
      scaleLabel: scaleLabelForZoom(zoom),
      worldToScreen,
      screenToWorld,
    };
  }

  // ------------------------------------------------------------------ вид: pan / zoom

  function notifyViewport() {
    onViewportChange(getViewport());
  }

  function setCenterLatLon(lat, lon) {
    centerLat = clamp(lat, -80, 80);
    centerLon = clamp(lon, -179.999, 179.999);
  }

  /** Ставит мировую точку world ровно под экранную точку (sx, sy). */
  function anchorWorldAtScreen(world, sx, sy) {
    const p = latLonToTileFraction(world.lat, world.lon, zoom);
    const cx = p.x - (sx - width / 2) / TILE_SIZE;
    const cy = p.y - (sy - height / 2) / TILE_SIZE;
    const ll = tileToLatLon(cx, cy, zoom);
    setCenterLatLon(ll.lat, ll.lon);
  }

  function panBy(dxPx, dyPx) {
    const c = latLonToTileFraction(centerLat, centerLon, zoom);
    const ll = tileToLatLon(c.x - dxPx / TILE_SIZE, c.y - dyPx / TILE_SIZE, zoom);
    setCenterLatLon(ll.lat, ll.lon);
    render(lastState);
    notifyViewport();
  }

  /** Масштабирование вокруг экранной точки: мировая точка под (sx, sy) остаётся на месте. */
  function zoomAt(nextZ, sx = width / 2, sy = height / 2) {
    const clamped = clamp(nextZ, MIN_ZOOM, MAX_ZOOM);
    if (Math.abs(clamped - zoom) < 1e-12) return;
    const anchor = screenToLatLon(sx, sy);
    zoom = clamped;
    anchorWorldAtScreen(anchor, sx, sy);
    render(lastState);
    notifyViewport();
  }

  function setZoom(nextZ) {
    const clamped = clamp(Math.round(nextZ), MIN_ZOOM, MAX_ZOOM);
    if (clamped === zoom) return;
    zoom = clamped;
    render(lastState);
    notifyViewport();
  }

  function zoomIn() { setZoom(Math.floor(zoom + 1e-9) + 1); }
  function zoomOut() { setZoom(Math.ceil(zoom - 1e-9) - 1); }

  function centerOn(lat, lon) {
    const ll = (lat && typeof lat === "object") ? toLatLon(lat) : { lat, lon };
    if (ll) setCenterLatLon(ll.lat, ll.lon);
    render(lastState);
    notifyViewport();
  }

  function resetView() {
    centerLat = DEFAULT_CENTER.lat;
    centerLon = DEFAULT_CENTER.lon;
    zoom = 14;
    render(lastState);
    notifyViewport();
  }

  // ------------------------------------------------------------------ тайлы

  function tileZoomLevel() {
    return Math.max(MIN_ZOOM, Math.min(17, Math.round(zoom)));
  }

  /** Список тайлов, покрывающих текущий вид (детерминированный порядок). */
  function getVisibleTiles() {
    const zInt = tileZoomLevel();
    const c = latLonToTileFraction(centerLat, centerLon, zInt);
    const scale = Math.pow(2, zoom - zInt);
    const ts = TILE_SIZE * scale;
    const minTx = Math.floor(c.x - width / (2 * ts));
    const maxTx = Math.floor(c.x + width / (2 * ts));
    const minTy = Math.floor(c.y - height / (2 * ts));
    const maxTy = Math.floor(c.y + height / (2 * ts));
    const maxIdx = Math.pow(2, zInt);
    const tiles = [];
    for (let tx = minTx; tx <= maxTx; tx++) {
      if (tx < 0 || tx >= maxIdx) continue;
      for (let ty = minTy; ty <= maxTy; ty++) {
        if (ty < 0 || ty >= maxIdx) continue;
        tiles.push({
          z: zInt,
          x: tx,
          y: ty,
          sx: width / 2 + (tx - c.x) * ts,
          sy: height / 2 + (ty - c.y) * ts,
          size: ts,
          url: getTopoTileUrl(zInt, tx, ty, topoProvider),
        });
      }
    }
    return tiles;
  }

  function requestTile(z, tx, ty) {
    const key = topoProvider + "/" + z + "/" + tx + "/" + ty;
    let entry = tileCache.get(key);
    if (entry) return entry;
    entry = { img: null, loaded: false, failed: false };
    tileCache.set(key, entry);
    if (tileCache.size > TILE_CACHE_LIMIT) {
      const first = tileCache.keys().next().value;
      if (first !== key) tileCache.delete(first);
    }
    if (typeof Image !== "function" || opts.disableTiles === true) {
      entry.failed = true; // headless/Node: без сети — остаётся офлайн-подложка
      return entry;
    }
    const img = new Image();
    img.crossOrigin = "anonymous";
    entry.img = img;
    img.onload = () => { entry.loaded = true; if (!destroyed) render(lastState); };
    img.onerror = () => { entry.failed = true; };
    img.src = getTopoTileUrl(z, tx, ty, topoProvider);
    return entry;
  }

  function drawTiles() {
    const tiles = getVisibleTiles();
    let drewAny = 0;
    for (const t of tiles) {
      const entry = requestTile(t.z, t.x, t.y);
      if (entry.loaded && !entry.failed && entry.img) {
        ctx.drawImage(entry.img, t.sx, t.sy, t.size + 0.5, t.size + 0.5);
        drewAny++;
      } else {
        // Заглушка незагруженного/недоступного тайла: рамка и индекс тайла.
        ctx.save();
        ctx.strokeStyle = "rgba(148, 163, 184, 0.14)";
        ctx.lineWidth = 1;
        ctx.strokeRect(t.sx + 0.5, t.sy + 0.5, t.size, t.size);
        if (t.size >= 96) {
          ctx.fillStyle = "rgba(148, 163, 184, 0.28)";
          ctx.font = "500 10px system-ui, sans-serif";
          ctx.fillText(t.z + "/" + t.x + "/" + t.y, t.sx + 6, t.sy + 14);
        }
        ctx.restore();
      }
    }
    return drewAny;
  }

  function drawOfflineBackdrop() {
    const grad = ctx.createLinearGradient(0, 0, width, height);
    grad.addColorStop(0, "#101720");
    grad.addColorStop(1, "#16202a");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);

    // Опорные ориентиры района операции AO (Гостомель)
    ctx.save();
    for (const ref of HOSTOMEL_AO_REFERENCE_POINTS) {
      const pt = worldToScreen(ref.lat, ref.lon);
      if (pt.x < -80 || pt.y < -80 || pt.x > width + 80 || pt.y > height + 80) continue;
      ctx.fillStyle = "rgba(148, 163, 184, 0.55)";
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 3, 0, Math.PI * 2);
      ctx.fill();
      ctx.font = "500 10.5px system-ui, sans-serif";
      ctx.fillStyle = "rgba(203, 213, 225, 0.72)";
      ctx.fillText(ref.nameRu || ref.id, pt.x + 6, pt.y + 3);
    }
    ctx.restore();
  }

  // ------------------------------------------------------------------ сетка MGRS

  /** Шаг сетки MGRS в метрах: 100 м / 1 км / 10 км в зависимости от масштаба. */
  function mgrsGridStepM() {
    const mpp = metersPerPixelAt(centerLat, zoom);
    for (const step of [100, 1000, 10000]) {
      if (step / mpp >= 44) return step;
    }
    return 100000;
  }

  function gridLabel(zone, hemisphere, e, n, stepM) {
    const precision = stepM >= 100000 ? 100000 : stepM >= 10000 ? 10000 : stepM >= 1000 ? 1000 : stepM >= 100 ? 100 : 10;
    try {
      return utmToMgrs({ zone, hemisphere, eastingM: e + stepM * 0.001, northingM: n + stepM * 0.001 }, precision);
    } catch {
      return "";
    }
  }

  function drawMgrsGrid() {
    const stepM = mgrsGridStepM();
    const cu = latLonToUtm(centerLat, centerLon);
    const zone = cu.zone;
    const hemi = cu.hemisphere;
    // Охват вида в UTM по углам и серединам сторон (с запасом).
    const probes = [[0, 0], [width, 0], [0, height], [width, height], [width / 2, 0], [width / 2, height], [0, height / 2], [width, height / 2]];
    let minE = Infinity; let maxE = -Infinity; let minN = Infinity; let maxN = -Infinity;
    for (const [sx, sy] of probes) {
      const ll = screenToLatLon(sx, sy);
      const u = latLonToUtm(clamp(ll.lat, -79.9, 83.9), ll.lon, { zone });
      minE = Math.min(minE, u.eastingM); maxE = Math.max(maxE, u.eastingM);
      minN = Math.min(minN, u.northingM); maxN = Math.max(maxN, u.northingM);
    }
    const pad = stepM;
    minE -= pad; maxE += pad; minN -= pad; maxN += pad;
    const e0 = Math.ceil(minE / stepM) * stepM;
    const n0 = Math.ceil(minN / stepM) * stepM;
    const samples = 12;
    const majorEvery = stepM * 10;

    const toScreenUtm = (e, n) => {
      const ll = utmToLatLon(zone, hemi, e, n);
      return worldToScreen(ll.lat, ll.lon);
    };

    ctx.save();
    ctx.lineWidth = 1;
    const eastingLines = [];
    const northingLines = [];
    for (let e = e0; e <= maxE; e += stepM) {
      const major = Math.abs(e / majorEvery - Math.round(e / majorEvery)) < 1e-6;
      ctx.strokeStyle = major ? "rgba(56, 189, 248, 0.42)" : "rgba(56, 189, 248, 0.2)";
      ctx.lineWidth = major ? 1.4 : 1;
      ctx.beginPath();
      for (let i = 0; i <= samples; i++) {
        const n = minN + ((maxN - minN) * i) / samples;
        const s = toScreenUtm(e, n);
        if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
      }
      ctx.stroke();
      eastingLines.push(e);
    }
    for (let n = n0; n <= maxN; n += stepM) {
      const major = Math.abs(n / majorEvery - Math.round(n / majorEvery)) < 1e-6;
      ctx.strokeStyle = major ? "rgba(56, 189, 248, 0.42)" : "rgba(56, 189, 248, 0.2)";
      ctx.lineWidth = major ? 1.4 : 1;
      ctx.beginPath();
      for (let i = 0; i <= samples; i++) {
        const e = minE + ((maxE - minE) * i) / samples;
        const s = toScreenUtm(e, n);
        if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
      }
      ctx.stroke();
      northingLines.push(n);
    }

    // Подписи: восточные (easting) — вдоль верхнего края, северные (northing) — вдоль левого края.
    ctx.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textBaseline = "top";
    const topLL = screenToLatLon(0, 14);
    const topU = latLonToUtm(clamp(topLL.lat, -79.9, 83.9), topLL.lon, { zone });
    for (const e of eastingLines) {
      const s = toScreenUtm(e, topU.northingM);
      if (s.x < 2 || s.x > width - 30) continue;
      const full = gridLabel(zone, hemi, e, topU.northingM, stepM);
      const digits = stepM >= 1000 ? 2 : 3;
      const label = full.length >= 5 + digits ? full.slice(5, 5 + digits) : full;
      ctx.fillStyle = "rgba(11, 17, 26, 0.7)";
      const tw = ctx.measureText(label).width;
      ctx.fillRect(s.x + 2, 3, tw + 4, 13);
      ctx.fillStyle = "rgba(186, 230, 253, 0.92)";
      ctx.fillText(label, s.x + 4, 4);
    }
    ctx.textBaseline = "middle";
    const leftLL = screenToLatLon(4, height / 2);
    const leftU = latLonToUtm(clamp(leftLL.lat, -79.9, 83.9), leftLL.lon, { zone });
    for (const n of northingLines) {
      const s = toScreenUtm(leftU.eastingM, n);
      if (s.y < 18 || s.y > height - 6) continue;
      const full = gridLabel(zone, hemi, leftU.eastingM, n, stepM);
      const digits = stepM >= 1000 ? 2 : 3;
      const label = full.length >= 5 + 2 * digits ? full.slice(5 + digits, 5 + 2 * digits) : full;
      ctx.fillStyle = "rgba(11, 17, 26, 0.7)";
      const tw = ctx.measureText(label).width;
      ctx.fillRect(2, s.y - 12, tw + 4, 12);
      ctx.fillStyle = "rgba(186, 230, 253, 0.92)";
      ctx.fillText(label, 4, s.y - 6);
    }

    // Обозначение квадрата MGRS (зона + 100-км квадрат) в левом верхнем углу.
    const sq = latLonToMgrs(centerLat, centerLon, 100000);
    ctx.font = "700 11px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.textBaseline = "bottom";
    const tag = sq + " · шаг " + (stepM >= 1000 ? stepM / 1000 + " км" : stepM + " м");
    const tw = ctx.measureText(tag).width;
    ctx.fillStyle = "rgba(11, 17, 26, 0.72)";
    ctx.fillRect(2, height - 18, tw + 8, 16);
    ctx.fillStyle = "rgba(186, 230, 253, 0.95)";
    ctx.fillText(tag, 6, height - 4);
    ctx.restore();
    return { stepM, eastingLines, northingLines };
  }

  // ------------------------------------------------------------------ грунты / проходимость

  function traceLonLatPolygon(poly) {
    ctx.beginPath();
    poly.forEach(([lon, lat], i) => {
      const s = worldToScreen(lat, lon);
      if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
    });
    ctx.closePath();
  }

  function traceLonLatLine(line) {
    ctx.beginPath();
    line.forEach(([lon, lat], i) => {
      const s = worldToScreen(lat, lon);
      if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
    });
  }

  function passabilityTint(cls, season) {
    const t = cls?.trafficability?.[season];
    if (!t) return null;
    const v = Math.min(t.wheeled ?? 1, t.tracked ?? 1);
    if (v >= 0.8) return "rgba(34, 197, 94, 0.16)";
    if (v >= 0.5) return "rgba(234, 179, 8, 0.18)";
    return "rgba(239, 68, 68, 0.2)";
  }

  function drawSoilLayer() {
    const season = opts.soilSeason || "dry";
    const classes = SOIL_DATA.soilClasses || {};
    ctx.save();
    for (const r of SOIL_DATA.regions || []) {
      if (!Array.isArray(r.polygon) || r.polygon.length < 3) continue;
      const cls = classes[r.soilClass];
      traceLonLatPolygon(r.polygon);
      ctx.fillStyle = colorStringToRgba(cls?.color, 0.26);
      ctx.fill();
      ctx.strokeStyle = colorStringToRgba(cls?.color, 0.7);
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    for (const o of SOIL_DATA.overlays || []) {
      if (!Array.isArray(o.polygon) || o.polygon.length < 3) continue;
      const cls = classes[o.soilClass];
      traceLonLatPolygon(o.polygon);
      ctx.fillStyle = colorStringToRgba(cls?.color, 0.34);
      ctx.fill();
      ctx.strokeStyle = colorStringToRgba(cls?.color, 0.8);
      ctx.stroke();
    }
    // Проходимость техники: полупрозрачная заливка по классу (зелёный/жёлтый/красный).
    for (const r of [...(SOIL_DATA.regions || []), ...(SOIL_DATA.overlays || [])]) {
      if (!Array.isArray(r.polygon) || r.polygon.length < 3) continue;
      const tint = passabilityTint(classes[r.soilClass], season);
      if (!tint) continue;
      traceLonLatPolygon(r.polygon);
      ctx.fillStyle = tint;
      ctx.fill();
    }
    // Поймы рек — пониженная проходимость.
    const riverCls = classes.river_floodplain_alluvial;
    for (const river of SOIL_DATA.rivers || []) {
      if (!Array.isArray(river.line) || river.line.length < 2) continue;
      const mid = river.line[Math.floor(river.line.length / 2)];
      const mpp = metersPerPixelAt(mid[1], zoom);
      traceLonLatLine(river.line);
      ctx.strokeStyle = colorStringToRgba(riverCls?.color, 0.55);
      ctx.lineWidth = Math.max(2, ((river.bufferKm ?? 1) * 2000) / mpp);
      ctx.lineCap = "round";
      ctx.stroke();
      traceLonLatLine(river.line);
      ctx.strokeStyle = "rgba(59, 130, 246, 0.75)";
      ctx.lineWidth = Math.max(1.2, 60 / mpp);
      ctx.stroke();
    }
    ctx.restore();
  }

  // ------------------------------------------------------------------ маршруты

  function normalizeRoutePoints(points) {
    if (!Array.isArray(points)) return null;
    const out = [];
    for (const p of points) {
      const ll = toLatLon(p);
      if (ll) out.push({ ...ll, mgrs: typeof p === "object" && p && typeof p.mgrs === "string" ? p.mgrs : undefined });
    }
    return out;
  }

  function polylineLengthM(pts) {
    let d = 0;
    for (let i = 0; i + 1 < pts.length; i++) d += distanceMeters(pts[i], pts[i + 1]);
    return d;
  }

  function drawSceneObstacles(req) {
    if (!req) return;
    ctx.save();
    const polyOf = (o) => (Array.isArray(o) ? o : (o.polygon ?? o.points ?? o.line ?? []));
    const toLL = (p) => toLatLon(p);
    const drawPoly = (pts, fill, stroke) => {
      const ll = pts.map(toLL).filter(Boolean);
      if (ll.length < 3) return;
      ctx.beginPath();
      ll.forEach((p, i) => { const s = worldToScreen(p.lat, p.lon); if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y); });
      ctx.closePath();
      ctx.fillStyle = fill; ctx.fill();
      ctx.strokeStyle = stroke; ctx.lineWidth = 1.2; ctx.stroke();
    };
    const drawLine = (pts, stroke, dash, lw) => {
      const ll = pts.map(toLL).filter(Boolean);
      if (ll.length < 2) return;
      ctx.beginPath();
      ll.forEach((p, i) => { const s = worldToScreen(p.lat, p.lon); if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y); });
      ctx.setLineDash(dash);
      ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke();
      ctx.setLineDash([]);
    };
    for (const c of req.coverAreas ?? []) drawPoly(polyOf(c), "rgba(163, 230, 53, 0.12)", "rgba(163, 230, 53, 0.5)");
    for (const b of req.buildings ?? []) drawPoly(polyOf(b), "rgba(148, 163, 184, 0.35)", "rgba(226, 232, 240, 0.8)");
    for (const r of req.rivers ?? []) drawPoly(polyOf(r), "rgba(37, 99, 235, 0.35)", "rgba(96, 165, 250, 0.9)");
    for (const f of req.fences ?? []) drawLine(polyOf(f), "#d6b36a", [3, 3], 2);
    for (const r of req.railways ?? []) drawLine(polyOf(r), "#e2e8f0", [10, 4], 2.4);
    for (const c of req.crossings ?? []) drawLine(polyOf(c), ROUTE_COLORS.crossing, [], 4);
    for (const c of req.levelCrossings ?? []) drawLine(polyOf(c), ROUTE_COLORS.crossing, [], 4);
    ctx.restore();
  }

  function crossingMarkerPositions() {
    // Точки пересечения маршрута с использованными переправами/переездами — середины участков,
    // где маршрут проходит рядом с соответствующей переправой (по данным запроса).
    const out = [];
    if (!routeResult || !routeRequest || !Array.isArray(activeRoute)) return out;
    const used = routeResult.usedCrossings || [];
    const all = [...(routeRequest.crossings ?? []), ...(routeRequest.levelCrossings ?? [])];
    for (const u of used) {
      const def = all.find((c) => c.id === u.id);
      if (!def) continue;
      const pts = (def.polygon ?? def.points ?? def.line ?? []).map(toLatLon).filter(Boolean);
      if (!pts.length) continue;
      const lat = pts.reduce((s, p) => s + p.lat, 0) / pts.length;
      const lon = pts.reduce((s, p) => s + p.lon, 0) / pts.length;
      out.push({ lat, lon, id: u.id, type: u.type });
    }
    return out;
  }

  function routeBadgeLines() {
    const lines = [];
    if (routeResult && routeResult.found === false) {
      lines.push("Маршрут не найден: " + (routeResult.reason || "нет проходимого пути"));
      return lines;
    }
    const dist = routeResult ? routeResult.totalDistanceM : (activeRoute ? polylineLengthM(activeRoute) : 0);
    lines.push("Маршрут: " + fmtDist(dist) + (routeResult ? " · ETA " + fmtTime(routeResult.etaSec) : ""));
    if (routeResult) {
      const isVehicle = isFiniteNum(routeResult.totalMassKg) || (routeResult.profileId && routeResult.profileId !== "soldier" && routeResult.fatigueDelta === 0 && routeResult.fuelLiters > 0);
      if (isVehicle) {
        let s = "Топливо: " + routeResult.fuelLiters.toFixed(2) + " л";
        if (isFiniteNum(routeResult.loadRatio)) s += " · загрузка " + Math.round(routeResult.loadRatio * 100) + "%";
        lines.push(s);
      } else {
        lines.push("Усталость: +" + routeResult.fatigueDelta.toFixed(2) + (routeResult.profileId ? " · " + routeResult.profileId : ""));
      }
      const extra = [];
      if (isFiniteNum(routeResult.elevationGainM)) extra.push("набор " + routeResult.elevationGainM.toFixed(1) + " м");
      if (routeResult.preferCover) extra.push("укрытие " + Math.round((routeResult.coverFraction || 0) * 100) + "%");
      const used = (routeResult.usedCrossings || []).map((c) => c.id);
      if (used.length) extra.push("переправы: " + used.join(", "));
      if (extra.length) lines.push(extra.join(" · "));
    }
    return lines;
  }

  function drawBadge(lines, x, y, accent) {
    if (!lines.length) return;
    ctx.save();
    ctx.font = "600 11px system-ui, -apple-system, sans-serif";
    let tw = 0;
    for (const l of lines) tw = Math.max(tw, ctx.measureText(l).width);
    const w = tw + 14;
    const h = lines.length * 15 + 8;
    const bx = clamp(x, 4, Math.max(4, width - w - 4));
    const by = clamp(y, 4, Math.max(4, height - h - 4));
    ctx.fillStyle = "rgba(11, 17, 26, 0.88)";
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.rect(bx, by, w, h);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#e6edf3";
    ctx.textBaseline = "top";
    lines.forEach((l, i) => ctx.fillText(l, bx + 7, by + 5 + i * 15));
    ctx.restore();
  }

  /**
   * Сторона активного маршрута: явная (route.side / req.side / opts.side / unit.side),
   * иначе — сторона подразделения, стоящего в начале маршрута (контракт приложения
   * setActiveRoute([unit.position, цель]) не передаёт сторону), иначе "zsu".
   */
  function activeRouteSide() {
    if (routeSideExplicit) return routeSideExplicit;
    if (Array.isArray(activeRoute) && activeRoute.length) {
      const units = Array.isArray(lastState && lastState.units) ? lastState.units : [];
      const start = activeRoute[0];
      const atStart = units.filter((u) => {
        const ll = u && toLatLon(u.position ?? u);
        return ll && distanceMeters(start, ll) <= 1.5 && normalizeRouteSide(u.side);
      });
      if (atStart.length) {
        const sel = atStart.find((u) => u.id != null && u.id === lastState.selectedUnitId);
        return normalizeRouteSide((sel || atStart[0]).side);
      }
    }
    return "zsu";
  }

  function routeSideColor() {
    return ROUTE_SIDE_COLORS[activeRouteSide()] || ROUTE_SIDE_COLORS.zsu;
  }

  /** Небольшая аккуратная стрелка направления: остриё в (tipX, tipY), направление angle (рад). */
  function drawRouteArrow(tipX, tipY, angle, color) {
    const ux = Math.cos(angle);
    const uy = Math.sin(angle);
    const bx = tipX - ux * ROUTE_ARROW_LEN_PX;
    const by = tipY - uy * ROUTE_ARROW_LEN_PX;
    const nx = -uy * ROUTE_ARROW_HALF_W_PX;
    const ny = ux * ROUTE_ARROW_HALF_W_PX;
    ctx.beginPath();
    ctx.moveTo(tipX, tipY);
    ctx.lineTo(bx + nx, by + ny);
    ctx.lineTo(tipX - ux * ROUTE_ARROW_LEN_PX * 0.72, tipY - uy * ROUTE_ARROW_LEN_PX * 0.72);
    ctx.lineTo(bx - nx, by - ny);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = "rgba(11, 17, 26, 0.85)";
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  /** Стрелки направления: на конце маршрута и вдоль длинных сегментов (>= 80 px на экране). */
  function drawRouteArrows(pts, color) {
    const segs = [];
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      if (len > 0.5) segs.push({ a, b, len });
    }
    if (!segs.length) return;
    for (const sg of segs) {
      if (sg.len < ROUTE_ARROW_LONG_SEGMENT_PX) continue;
      const angle = Math.atan2(sg.b.y - sg.a.y, sg.b.x - sg.a.x);
      const n = Math.max(1, Math.round(sg.len / ROUTE_ARROW_SPACING_PX));
      for (let k = 1; k <= n; k++) {
        const t = k / (n + 1);
        // Не ставим стрелку вплотную к концам сегмента.
        if (t * sg.len < ROUTE_ARROW_LEN_PX || (1 - t) * sg.len < ROUTE_ARROW_LEN_PX * 1.5) continue;
        drawRouteArrow(sg.a.x + (sg.b.x - sg.a.x) * t, sg.a.y + (sg.b.y - sg.a.y) * t, angle, color);
      }
    }
    // Конец маршрута: по направлению последнего ненулевого сегмента; остриё у края маркера цели.
    const last = segs[segs.length - 1];
    const angle = Math.atan2(last.b.y - last.a.y, last.b.x - last.a.x);
    const back = Math.min(7, last.len * 0.5);
    drawRouteArrow(last.b.x - Math.cos(angle) * back, last.b.y - Math.sin(angle) * back, angle, color);
  }

  function drawRoute() {
    if (!layerFlags.routes) return;
    if (routeRequest) drawSceneObstacles(routeRequest);
    if (!Array.isArray(activeRoute) || activeRoute.length === 0) {
      if (routeResult && routeResult.found === false) drawBadge(routeBadgeLines(), 10, 22, ROUTE_COLORS.obstacle);
      return;
    }
    const pts = activeRoute.map((p) => worldToScreen(p.lat, p.lon));
    const sideColor = routeSideColor();
    const color = sideColor;
    ctx.save();
    if (pts.length >= 2) {
      ctx.strokeStyle = "rgba(11, 17, 26, 0.7)";
      ctx.lineWidth = 5.5;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.beginPath();
      pts.forEach((s, i) => { if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y); });
      ctx.stroke();
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.8;
      ctx.beginPath();
      pts.forEach((s, i) => { if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y); });
      ctx.stroke();
    }
    // Промежуточные точки маршрута.
    for (let i = 1; i + 1 < pts.length; i++) {
      ctx.fillStyle = ROUTE_COLORS.waypoint;
      ctx.strokeStyle = "#0b111a";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(pts[i].x, pts[i].y, 3.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    // Пользовательские промежуточные точки.
    for (const wp of routeWaypoints) {
      const s = worldToScreen(wp.lat, wp.lon);
      ctx.strokeStyle = "#fde68a";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.rect(s.x - 5, s.y - 5, 10, 10);
      ctx.stroke();
    }
    // Старт и цель (цель — в цвете стороны маршрута).
    const s0 = pts[0];
    ctx.fillStyle = ROUTE_COLORS.start;
    ctx.strokeStyle = "#052e16";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(s0.x, s0.y, 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    if (pts.length >= 2) {
      const sg = pts[pts.length - 1];
      ctx.fillStyle = sideColor;
      ctx.strokeStyle = "#0b111a";
      ctx.beginPath();
      ctx.arc(sg.x, sg.y, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    // Переправы / переезды / преодолённые препятствия.
    for (const c of crossingMarkerPositions()) {
      const s = worldToScreen(c.lat, c.lon);
      ctx.fillStyle = ROUTE_COLORS.crossing;
      ctx.strokeStyle = "#422006";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(s.x, s.y - 7);
      ctx.lineTo(s.x + 7, s.y);
      ctx.lineTo(s.x, s.y + 7);
      ctx.lineTo(s.x - 7, s.y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
    // Стрелки направления поверх линии и маркеров.
    if (pts.length >= 2) drawRouteArrows(pts, sideColor);
    if (pts.length >= 2 && activeRouteMeta && activeRouteMeta.etaLabel) {
      const sg = pts[pts.length - 1];
      const lbl = activeRouteMeta.modeLabel
        ? activeRouteMeta.modeLabel + " · " + activeRouteMeta.etaLabel
        : activeRouteMeta.etaLabel;
      ctx.font = "700 11px system-ui, -apple-system, sans-serif";
      const tw = ctx.measureText(lbl).width;
      const bx = Math.max(8, Math.min(width - tw - 18, sg.x + 10));
      const by = Math.max(76, Math.min(height - 30, sg.y - 22));
      ctx.fillStyle = "rgba(11, 17, 26, 0.92)";
      ctx.strokeStyle = sideColor;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.rect(bx, by, tw + 12, 20);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#e6edf3";
      ctx.fillText(lbl, bx + 6, by + 14);
    }
    ctx.restore();

    const anchorIdx = Math.floor(pts.length / 2);
    const a = pts[anchorIdx];
    drawBadge(routeBadgeLines(), a.x + 12, a.y - 40, color);
  }

  /**
   * Планирует непрерывный маршрут MGRS через src/mgrs_pathfinding.js и отображает его.
   * req — запрос findPath (start, goal, profileId, buildings, fences, rivers, crossings, railways,
   * levelCrossings, coverAreas, elevationAt, preferCover, payloadKg, loadRatio, ...).
   * req.waypoints — необязательные промежуточные точки (маршрут строится по участкам).
   */
  function planRoute(req = {}) {
    routeRequest = req;
    const via = Array.isArray(req.waypoints) ? req.waypoints : [];
    routeWaypoints = via.map(toLatLon).filter(Boolean);
    let result;
    if (via.length === 0) {
      result = findPath(req);
    } else {
      const chain = [req.start, ...via, req.goal];
      const legs = [];
      result = null;
      for (let i = 0; i + 1 < chain.length; i++) {
        const leg = findPath({ ...req, start: chain[i], goal: chain[i + 1], waypoints: undefined });
        if (!leg.found) { result = leg; break; }
        legs.push(leg);
      }
      if (!result) {
        const waypoints = [];
        legs.forEach((leg, i) => {
          for (const w of leg.waypoints) {
            const prev = waypoints[waypoints.length - 1];
            if (i > 0 && prev && Math.abs(prev.eastingM - w.eastingM) < 1e-6 && Math.abs(prev.northingM - w.northingM) < 1e-6) continue;
            waypoints.push(w);
          }
        });
        const sum = (k) => legs.reduce((s, l) => s + (l[k] || 0), 0);
        const totalDistanceM = sum("totalDistanceM");
        result = {
          ...legs[0],
          found: true,
          waypoints,
          legs: legs.length,
          totalDistanceM,
          totalTimeS: sum("totalTimeS"),
          etaSec: sum("etaSec"),
          fuelLiters: sum("fuelLiters"),
          fatigueDelta: sum("fatigueDelta"),
          elevationGainM: sum("elevationGainM"),
          exposedDistanceM: sum("exposedDistanceM"),
          coveredDistanceM: sum("coveredDistanceM"),
          coverFraction: totalDistanceM > 0 ? sum("coveredDistanceM") / totalDistanceM : 0,
          usedCrossings: legs.flatMap((l) => l.usedCrossings || []),
          crossedObstacles: legs.flatMap((l) => l.crossedObstacles || []),
          bypassedObstacles: legs.flatMap((l) => l.bypassedObstacles || []),
        };
      }
    }
    routeResult = result;
    activeRoute = result.found ? normalizeRoutePoints(result.waypoints) : null;
    routeSideExplicit = sideFromSource(req) ?? sideFromSource(result);
    render(lastState);
    onRoutePlanned(result);
    return result;
  }

  /**
   * Задаёт активный маршрут.
   * points — массив точек; результат findPath ({ waypoints, ... }); либо { points, side }.
   * opts — { side } / { unit: { side } }. Без явной стороны сторона определяется по
   * подразделению в начале маршрута (иначе ЗСУ — светло-голубой).
   */
  function setActiveRoute(points, opts = {}) {
    routeWaypoints = [];
    let objSide = null;
    if (points && !Array.isArray(points) && typeof points === "object" && Array.isArray(points.waypoints)) {
      // Результат findPath.
      routeResult = points;
      routeRequest = null;
      activeRoute = points.found === false ? null : normalizeRoutePoints(points.waypoints);
      objSide = sideFromSource(points);
    } else if (points && !Array.isArray(points) && typeof points === "object" && Array.isArray(points.points)) {
      routeResult = points.result && typeof points.result === "object" ? points.result : null;
      routeRequest = null;
      activeRoute = normalizeRoutePoints(points.points);
      objSide = sideFromSource(points);
    } else {
      routeResult = null;
      routeRequest = null;
      activeRoute = normalizeRoutePoints(points);
    }
    routeSideExplicit = sideFromSource(opts) ?? objSide;
    activeRouteMeta = opts && (opts.etaLabel || opts.modeLabel) ? { etaLabel: opts.etaLabel || null, modeLabel: opts.modeLabel || null } : null;
    render(lastState);
  }

  // ------------------------------------------------------------------ LOS

  function lerpLL(a, b, t) {
    // Интерполяция в UTM-метрах (метрически корректно).
    const ua = toUtm(a);
    const ub = toUtm(b);
    let eb = ub.eastingM; let nb = ub.northingM;
    if (ub.zone !== ua.zone) {
      const ll = utmToLatLon(ub.zone, ub.hemisphere ?? "N", ub.eastingM, ub.northingM);
      const re = latLonToUtm(ll.lat, ll.lon, { zone: ua.zone });
      eb = re.eastingM; nb = re.northingM;
    }
    const d = describePosition({ zone: ua.zone, hemisphere: ua.hemisphere ?? "N", eastingM: ua.eastingM + (eb - ua.eastingM) * t, northingM: ua.northingM + (nb - ua.northingM) * t });
    return { lat: d.lat, lon: d.lon };
  }

  /** Вычисляет геометрию луча LOS: видимый участок, перекрытый участок, точка перекрытия. */
  function analyzeLosRay(ray) {
    if (!ray || !ray.from || !ray.to) return null;
    const from = toLatLon(ray.from);
    const to = toLatLon(ray.to);
    if (!from || !to) return null;
    let result = ray.result && typeof ray.result === "object" ? ray.result : null;
    const dist = distanceMeters(from, to);
    if (!result && dist > 0.01) {
      try {
        result = computeLineOfSight({
          observer: ray.from,
          target: ray.to,
          observerStance: ray.observerStance,
          targetStance: ray.targetStance,
          observerProfileId: ray.observerProfileId,
          targetProfileId: ray.targetProfileId,
          observerEyeHeightM: ray.observerEyeHeightM,
          targetSilhouetteHeightM: ray.targetSilhouetteHeightM,
          terrain: ray.terrain,
          obstacles: ray.obstacles,
        });
      } catch {
        result = null;
      }
    }
    let clear;
    if (result && typeof result.hasLOS === "boolean") clear = result.hasLOS;
    else if (typeof ray.clear === "boolean") clear = ray.clear;
    else clear = true;
    let block = null;
    let blockDistanceM = null;
    if (!clear) {
      const bp = ray.blockingPoint ?? result?.blockingPoint ?? null;
      if (bp) {
        const ll = toLatLon(bp);
        if (ll) {
          block = ll;
          blockDistanceM = isFiniteNum(bp.distanceM) ? bp.distanceM : distanceMeters(from, ll);
        }
      }
      if (!block && isFiniteNum(ray.blockedFromM) && dist > 0) {
        blockDistanceM = clamp(ray.blockedFromM, 0, dist);
        block = lerpLL(from, to, blockDistanceM / dist);
      }
      if (!block && result && Array.isArray(result.samples)) {
        const s = result.samples.find((q) => q.distanceM > 0 && q.distanceM < dist && q.clearanceToTopM < 0);
        if (s) {
          blockDistanceM = s.distanceM;
          block = lerpLL(from, to, s.distanceM / dist);
        }
      }
      if (!block) {
        // Перекрытие без локализованной точки (например, лес): считаем перекрытой дальнюю половину.
        blockDistanceM = dist * 0.5;
        block = lerpLL(from, to, 0.5);
      }
    }
    return {
      from,
      to,
      clear,
      block,
      distanceM: dist,
      blockDistanceM,
      visibleFraction: result ? result.visibleFraction : (clear ? 1 : 0),
      blockingType: (ray.blockingPoint ?? result?.blockingPoint)?.obstacleType ?? null,
      forestBlocked: !!(result && result.forestBlocked),
      result,
    };
  }

  function drawOneLosRay(info) {
    const a = worldToScreen(info.from.lat, info.from.lon);
    const b = worldToScreen(info.to.lat, info.to.lon);
    ctx.save();
    ctx.lineCap = "round";
    if (info.clear || !info.block) {
      ctx.strokeStyle = LOS_COLORS.visible;
      ctx.lineWidth = 2.4;
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    } else {
      const m = worldToScreen(info.block.lat, info.block.lon);
      // Видимый участок: наблюдатель → точка перекрытия.
      ctx.strokeStyle = LOS_COLORS.visible;
      ctx.lineWidth = 2.6;
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(m.x, m.y);
      ctx.stroke();
      // Перекрытый участок: точка перекрытия → цель.
      ctx.strokeStyle = LOS_COLORS.blocked;
      ctx.lineWidth = 2.2;
      ctx.setLineDash([7, 5]);
      ctx.beginPath();
      ctx.moveTo(m.x, m.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      ctx.setLineDash([]);
      // Маркер препятствия.
      ctx.strokeStyle = LOS_COLORS.marker;
      ctx.lineWidth = 2.4;
      ctx.beginPath();
      ctx.moveTo(m.x - 6, m.y - 6); ctx.lineTo(m.x + 6, m.y + 6);
      ctx.moveTo(m.x + 6, m.y - 6); ctx.lineTo(m.x - 6, m.y + 6);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(m.x, m.y, 9, 0, Math.PI * 2);
      ctx.stroke();
    }
    // Наблюдатель и цель.
    ctx.fillStyle = "#e0f2fe";
    ctx.beginPath();
    ctx.arc(a.x, a.y, 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = info.clear ? LOS_COLORS.visible : LOS_COLORS.blocked;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(b.x, b.y, 5, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    const lines = [];
    if (info.clear) {
      lines.push("LOS: видно · " + fmtDist(info.distanceM));
    } else {
      lines.push("LOS: перекрыто на " + fmtDist(info.blockDistanceM) + " из " + fmtDist(info.distanceM));
      const why = info.forestBlocked ? "лес" : info.blockingType;
      lines.push("видно " + Math.round((info.visibleFraction || 0) * 100) + "% силуэта" + (why ? " · преграда: " + why : ""));
    }
    const mid = info.clear || !info.block ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } : worldToScreen(info.block.lat, info.block.lon);
    drawBadge(lines, mid.x + 12, mid.y + 10, info.clear ? LOS_COLORS.visible : LOS_COLORS.blocked);
  }

  function drawLosRays() {
    if (!layerFlags.los) return [];
    const rays = [];
    if (losRay) rays.push(losRay);
    for (const r of losRays) rays.push(r);
    const infos = [];
    for (const r of rays) {
      const info = analyzeLosRay(r);
      if (!info) continue;
      infos.push(info);
      drawOneLosRay(info);
    }
    return infos;
  }

  function setLosRay(ray) {
    losRay = ray || null;
    render(lastState);
  }

  function setLosRays(rays) {
    losRays = Array.isArray(rays) ? rays.filter(Boolean) : [];
    render(lastState);
  }

  // ------------------------------------------------------------------ Wave B+C: FOW, сенсоры, ОВгП, дымы, инженерка

  const fusedIconCache = new Map();

  function projectSensorPoint(pt) {
    if (!pt) return { x: NaN, y: NaN };
    if (typeof pt === "string") {
      const ll = toLatLon(pt);
      return ll ? worldToScreen(ll.lat, ll.lon) : { x: NaN, y: NaN };
    }
    if (isFiniteNum(pt.lat) && isFiniteNum(pt.lon)) {
      return worldToScreen(pt.lat, pt.lon);
    }
    if (pt.position) return projectSensorPoint(pt.position);
    const e = isFiniteNum(pt.eastingM) ? pt.eastingM : (isFiniteNum(pt.easting) ? pt.easting : (isFiniteNum(pt.x) && pt.x > 100000 ? pt.x : null));
    const n = isFiniteNum(pt.northingM) ? pt.northingM : (isFiniteNum(pt.northing) ? pt.northing : (isFiniteNum(pt.y) && pt.y > 100000 ? pt.y : null));
    if (e !== null && n !== null) {
      try {
        const ll = utmToLatLon({ zone: pt.zone || 36, band: pt.band || "U", eastingM: e, northingM: n });
        return worldToScreen(ll.lat, ll.lon);
      } catch {
        return { x: NaN, y: NaN };
      }
    }
    if (pt.mgrs) {
      const ll = toLatLon(pt.mgrs);
      return ll ? worldToScreen(ll.lat, ll.lon) : { x: NaN, y: NaN };
    }
    return { x: NaN, y: NaN };
  }

  function visibleUnitsOf(st) {
    const units = Array.isArray(st?.units) ? st.units : [];
    if (!st || !st.fowEnabled || !st.intelView) return units;
    const detectedIds = new Set();
    for (const c of st.intelView.enemyContacts || []) {
      if (!c || c.stale) continue;
      if (c.contactLevel === "identified" && (c.unitId || c.id)) {
        detectedIds.add(c.unitId || c.id);
      }
    }
    if (Array.isArray(st.intelVisibleEnemyIds)) {
      for (const id of st.intelVisibleEnemyIds) detectedIds.add(id);
    }
    return units.filter((u) => {
      if (!u) return false;
      const side = normalizeRouteSide(u.side);
      if (side !== "rf") return true;
      return detectedIds.has(u.id);
    });
  }

  function drawSensorOverlays(st) {
    if (!layerFlags.sensors || !st) return;
    const events = Array.isArray(st.sensorEvents) ? st.sensorEvents : [];
    if (!events.length) return;
    const mpp = metersPerPixelAt(centerLat, zoom);
    const pxPerMeter = 1 / Math.max(0.01, mpp);
    try {
      drawSensorZonesOnCanvas(ctx, events, {
        project: projectSensorPoint,
        pxPerMeter,
        showLabels: true,
      });
    } catch {
      // не ломаем рендер при неполной геометрии сенсорного события
    }
  }

  function drawFusedContacts(st) {
    if (!layerFlags.sensors || !st) return;
    const contacts = Array.isArray(st.fusedContacts) ? st.fusedContacts : [];
    if (!contacts.length) return;
    const size = 46;
    for (const c of contacts) {
      if (!c) continue;
      const pt = projectSensorPoint(c.position || c.estimatedPosition || c.lastKnownPosition);
      if (!isFiniteNum(pt.x) || !isFiniteNum(pt.y)) continue;
      const isGhost = c.status === "ghost" || c.ghost === true || c.stale === true;
      const alpha = isGhost ? GHOST_CONTACT_OPACITY : 1;
      let svgStr = null;
      try {
        svgStr = renderFusedContactSymbolSvg(c, { size, affiliation: "hostile", showBadge: true });
      } catch {
        svgStr = null;
      }

      ctx.save();
      ctx.globalAlpha = alpha;
      let drawnImg = false;
      if (svgStr && typeof Image !== "undefined") {
        let entry = fusedIconCache.get(svgStr);
        if (!entry) {
          const img = new Image();
          entry = { img, loaded: false };
          img.onload = () => { entry.loaded = true; if (!destroyed) render(lastState); };
          img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svgStr);
          if (fusedIconCache.size > 128) fusedIconCache.clear();
          fusedIconCache.set(svgStr, entry);
        }
        if (entry.loaded && typeof ctx.drawImage === "function") {
          ctx.drawImage(entry.img, pt.x - size / 2, pt.y - size / 2, size, size);
          drawnImg = true;
        }
      }
      if (!drawnImg) {
        // Fallback векторный маркер контакта до загрузки SVG или в headless canvas-mock
        ctx.strokeStyle = isGhost ? "rgba(248, 113, 113, 0.75)" : "#ef4444";
        ctx.fillStyle = isGhost ? "rgba(248, 113, 113, 0.16)" : "rgba(239, 68, 68, 0.24)";
        ctx.lineWidth = 2;
        if (isGhost && typeof ctx.setLineDash === "function") ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(pt.x, pt.y - 14);
        ctx.lineTo(pt.x + 14, pt.y);
        ctx.lineTo(pt.x, pt.y + 14);
        ctx.lineTo(pt.x - 14, pt.y);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        if (typeof ctx.setLineDash === "function") ctx.setLineDash([]);
      }
      if (typeof ctx.fillText === "function") {
        const cap = isGhost
          ? "Послед. поз."
          : (c.orbatKnown ? (c.orbatLabel || "2+ ист. (ORBAT)") : "1 ист. (?)");
        ctx.font = "600 10px system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.fillStyle = isGhost ? "#fca5a5" : "#fecaca";
        ctx.fillText(cap, pt.x, pt.y + size / 2 + 10);
      }
      ctx.restore();
    }
  }

  function drawFireSupportAndEngineering(st) {
    if (!st) return;
    const mpp = metersPerPixelAt(centerLat, zoom);
    const fs = st.fireSupport || null;
    if (fs) {
      // Дымовые завесы
      for (const cloud of fs.smokeClouds || []) {
        if (!cloud || (isFiniteNum(cloud.turnsRemaining) && cloud.turnsRemaining <= 0)) continue;
        const pt = projectSensorPoint(cloud.center || cloud.position);
        if (!isFiniteNum(pt.x) || !isFiniteNum(pt.y)) continue;
        const rPx = Math.max(18, Math.min(180, (cloud.radiusM || 150) / Math.max(0.05, mpp)));
        ctx.save();
        ctx.fillStyle = "rgba(203, 213, 225, 0.34)";
        ctx.strokeStyle = "rgba(226, 232, 240, 0.72)";
        ctx.lineWidth = 1.6;
        if (typeof ctx.setLineDash === "function") ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, rPx, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        if (typeof ctx.setLineDash === "function") ctx.setLineDash([]);
        if (typeof ctx.fillText === "function") {
          ctx.font = "700 10px system-ui, sans-serif";
          ctx.textAlign = "center";
          ctx.fillStyle = "#f1f5f9";
          ctx.fillText("ДЫМ", pt.x, pt.y + 3);
        }
        ctx.restore();
      }
      // Огневые задачи ОВгП
      for (const m of fs.missions || []) {
        if (!m || m.status === "cancelled" || m.status === "completed") continue;
        const pt = projectSensorPoint(m.target || m.targetGrid);
        if (!isFiniteNum(pt.x) || !isFiniteNum(pt.y)) continue;
        const rPx = Math.max(16, Math.min(140, (m.radiusM || 80) / Math.max(0.05, mpp)));
        const isSmoke = m.ammoType === "smoke";
        ctx.save();
        ctx.strokeStyle = isSmoke ? "rgba(226, 232, 240, 0.85)" : "rgba(239, 68, 68, 0.88)";
        ctx.fillStyle = isSmoke ? "rgba(203, 213, 225, 0.16)" : "rgba(239, 68, 68, 0.16)";
        ctx.lineWidth = 1.8;
        if (typeof ctx.setLineDash === "function") ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, rPx, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        if (typeof ctx.setLineDash === "function") ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(pt.x - 8, pt.y); ctx.lineTo(pt.x + 8, pt.y);
        ctx.moveTo(pt.x, pt.y - 8); ctx.lineTo(pt.x, pt.y + 8);
        ctx.stroke();
        if (typeof ctx.fillText === "function") {
          ctx.font = "700 10px system-ui, sans-serif";
          ctx.textAlign = "center";
          ctx.fillStyle = isSmoke ? "#e2e8f0" : "#fecaca";
          ctx.fillText(isSmoke ? "ДЫМ (заявка)" : "ОВгП", pt.x, pt.y - rPx - 4);
        }
        ctx.restore();
      }
    }

    drawEngineeringLayer(st);
  }

  // Инженерные сооружения (окопы, перекрытые щели, минные поля с проходами, заграждения, ПТ-рвы).
  // Источник: state.engineeringView (готовая сводка) либо state.engineering — сырое состояние
  // src/engineering.js, которое фильтруется через getEngineeringView(state, viewerSide, fogEnabled).
  function engineeringViewOf(st) {
    if (st.engineeringView && typeof st.engineeringView === "object") return st.engineeringView;
    const eng = st.engineering;
    if (!eng || typeof eng !== "object") return null;
    const viewerSide = st.viewerSide || st.playerSide || opts.viewerSide || "zsu";
    const fog = st.fogEnabled ?? st.fowEnabled ?? true;
    const rawLike = eng.kind === "mgrs_engineering" || eng.rng !== undefined
      || (Array.isArray(eng.minefields) && eng.minefields.some((m) => m && m.detectedBy && !Array.isArray(m.detectedBy)));
    if (rawLike) {
      try {
        const view = getEngineeringView(eng, viewerSide, Boolean(fog));
        if (Array.isArray(eng.obstacles)) view.obstacles = eng.obstacles;
        return view;
      } catch {
        // ниже — безопасная ручная фильтрация
      }
    }
    if (!fog) return eng;
    const minefields = (Array.isArray(eng.minefields) ? eng.minefields : []).filter((mf) => {
      if (!mf) return false;
      if (normalizeRouteSide(mf.side) === normalizeRouteSide(viewerSide)) return true;
      const d = mf.detectedBy;
      if (Array.isArray(d)) return d.includes(viewerSide);
      if (d && typeof d === "object") return Boolean(d[viewerSide]);
      return mf.side === undefined || mf.side === null;
    });
    return { ...eng, minefields };
  }

  function drawEngineeringLayer(st) {
    if (!st || layerFlags.engineering === false) return;
    const view = engineeringViewOf(st);
    if (!view) return;
    const mpp = metersPerPixelAt(centerLat, zoom);
    try {
      drawEngineeringOnCanvas(ctx, view, {
        project: projectSensorPoint,
        pxPerMeter: 1 / Math.max(0.01, mpp),
        showLabels: true,
      });
    } catch {
      // не ломаем рендер карты при неполной геометрии инженерного объекта
    }
  }

  // ------------------------------------------------------------------ рендер


  // ------------------------------------------------------------------ Блок 9: тактические слои (все выключены по умолчанию)
  const tacticalFlags = {
    losField: false,
    elevation: false,
    rangeRings: false,
    fireSectors: false,
    fireVectors: false,
    commsNet: false,
    cbr: false,
    ruler: false,
    ...(opts.tacticalLayers || {}),
  };
  let tacticalData = {};

  function utmToScreen(x, y) {
    try {
      const ll = utmToLatLon(36, "N", x, y);
      return worldToScreen(ll.lat, ll.lon);
    } catch {
      return { x: NaN, y: NaN };
    }
  }

  function pxPerMeter() {
    const mpp = metersPerPixelAt(centerLat, zoom);
    return mpp > 0 ? 1 / mpp : 0;
  }

  function llScreen(p) {
    if (!p) return null;
    const s = worldToScreen(p);
    return s && Number.isFinite(s.x) && Number.isFinite(s.y) ? s : null;
  }

  function drawElevationLayer() {
    const g = tacticalData.elevationGrid;
    if (!tacticalFlags.elevation || !g || !Array.isArray(g.cells)) return;
    const size = Math.max(1, g.stepM * pxPerMeter()) + 0.6;
    ctx.save();
    ctx.globalAlpha = 0.38;
    for (const c of g.cells) {
      const s = utmToScreen(c.x, c.y);
      if (!Number.isFinite(s.x)) continue;
      if (s.x < -size || s.y < -size || s.x > width + size || s.y > height + size) continue;
      ctx.fillStyle = c.tint || "#66a83e";
      ctx.fillRect(s.x - size / 2, s.y - size / 2, size, size);
    }
    ctx.restore();
  }

  function drawLosFieldLayer() {
    const f = tacticalData.losField;
    if (!tacticalFlags.losField || !f || !Array.isArray(f.cells)) return;
    const size = Math.max(1, f.stepM * pxPerMeter()) + 0.6;
    ctx.save();
    for (const c of f.cells) {
      const s = utmToScreen(c.x, c.y);
      if (!Number.isFinite(s.x)) continue;
      if (s.x < -size || s.y < -size || s.x > width + size || s.y > height + size) continue;
      ctx.fillStyle = c.visible ? "rgba(74, 222, 128, 0.26)" : "rgba(239, 68, 68, 0.16)";
      ctx.fillRect(s.x - size / 2, s.y - size / 2, size, size);
    }
    if (f.observer) {
      const o = utmToScreen(f.observer.x, f.observer.y);
      if (Number.isFinite(o.x)) {
        ctx.strokeStyle = "#fde047";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(o.x, o.y, 9, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  function drawTacticalLabel(text, x, y, color) {
    if (typeof ctx.fillText !== "function") return;
    ctx.save();
    ctx.font = "600 11px system-ui, sans-serif";
    ctx.lineWidth = 3;
    ctx.strokeStyle = "rgba(2, 6, 23, 0.85)";
    ctx.strokeText(text, x, y);
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
    ctx.restore();
  }

  function drawRangeRingsLayer() {
    if (!tacticalFlags.rangeRings || !Array.isArray(tacticalData.rangeRings)) return;
    const k = pxPerMeter();
    ctx.save();
    ctx.lineWidth = 1.3;
    for (const ring of tacticalData.rangeRings) {
      const s = llScreen(ring);
      if (!s) continue;
      const r = ring.radiusM * k;
      if (!(r > 1)) continue;
      const enemy = ring.side === "rf";
      ctx.setLineDash(enemy ? [6, 5] : []);
      ctx.strokeStyle = enemy
        ? (ring.kind === "weapon" ? "rgba(248, 113, 113, 0.85)" : "rgba(250, 204, 21, 0.7)")
        : (ring.kind === "weapon" ? "rgba(147, 197, 253, 0.9)" : "rgba(56, 189, 248, 0.6)");
      ctx.beginPath();
      ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawFireSectorsLayer() {
    if (!tacticalFlags.fireSectors || !Array.isArray(tacticalData.fireSectors)) return;
    const k = pxPerMeter();
    ctx.save();
    for (const sec of tacticalData.fireSectors) {
      const s = llScreen(sec);
      if (!s) continue;
      const r = sec.rangeM * k;
      if (!(r > 1)) continue;
      const half = ((sec.arcDeg || 60) / 2) * Math.PI / 180;
      const mid = (sec.bearingDeg - 90) * Math.PI / 180;
      const enemy = sec.side === "rf";
      ctx.beginPath();
      ctx.moveTo(s.x, s.y);
      ctx.arc(s.x, s.y, r, mid - half, mid + half);
      ctx.closePath();
      ctx.fillStyle = enemy ? "rgba(248, 113, 113, 0.14)" : (sec.kind === "observation" ? "rgba(250, 204, 21, 0.12)" : "rgba(96, 165, 250, 0.16)");
      ctx.fill();
      ctx.strokeStyle = enemy ? "rgba(248, 113, 113, 0.8)" : (sec.kind === "observation" ? "rgba(250, 204, 21, 0.8)" : "rgba(96, 165, 250, 0.85)");
      ctx.lineWidth = 1.4;
      ctx.setLineDash(sec.kind === "observation" ? [4, 4] : []);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawArrowHead(from, to, color) {
    const ang = Math.atan2(to.y - from.y, to.x - from.x);
    const len = 10;
    ctx.save();
    ctx.setLineDash([]);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(to.x, to.y);
    ctx.lineTo(to.x - len * Math.cos(ang - 0.4), to.y - len * Math.sin(ang - 0.4));
    ctx.lineTo(to.x - len * Math.cos(ang + 0.4), to.y - len * Math.sin(ang + 0.4));
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  function drawFireVectorsLayer() {
    if (!tacticalFlags.fireVectors || !Array.isArray(tacticalData.fireVectors)) return;
    ctx.save();
    ctx.lineWidth = 2;
    for (const v of tacticalData.fireVectors) {
      const a = llScreen(v.from);
      const b = llScreen(v.to);
      if (!a || !b) continue;
      const color = v.side === "rf" ? "rgba(248, 113, 113, 0.9)" : "rgba(251, 191, 36, 0.95)";
      ctx.strokeStyle = color;
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      drawArrowHead(a, b, color);
    }
    ctx.restore();
  }

  function drawCommsNetLayer() {
    if (!tacticalFlags.commsNet || !Array.isArray(tacticalData.commsLines)) return;
    ctx.save();
    ctx.lineWidth = 1.5;
    for (const l of tacticalData.commsLines) {
      const a = llScreen(l.from);
      const b = llScreen(l.to);
      if (!a || !b) continue;
      ctx.strokeStyle = l.lost ? "rgba(248, 113, 113, 0.85)" : (l.side === "rf" ? "rgba(252, 165, 165, 0.6)" : "rgba(167, 139, 250, 0.85)");
      ctx.setLineDash(l.lost ? [2, 5] : [8, 4]);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    const drawn = new Set();
    for (const l of tacticalData.commsLines) {
      const key = l.from.lat + "," + l.from.lon;
      if (drawn.has(key)) continue;
      drawn.add(key);
      const a = llScreen(l.from);
      if (!a) continue;
      ctx.setLineDash([]);
      ctx.fillStyle = l.side === "rf" ? "#fca5a5" : "#c4b5fd";
      ctx.fillRect(a.x - 5, a.y - 5, 10, 10);
      drawTacticalLabel("КП", a.x + 7, a.y - 6, "#ede9fe");
    }
    ctx.restore();
  }

  function drawCbrLayer() {
    if (!tacticalFlags.cbr || !Array.isArray(tacticalData.cbr)) return;
    const k = pxPerMeter();
    ctx.save();
    for (const c of tacticalData.cbr) {
      const s = llScreen(c);
      if (!s) continue;
      if (c.kind === "radar") {
        ctx.strokeStyle = "rgba(45, 212, 191, 0.75)";
        ctx.lineWidth = 1.4;
        ctx.setLineDash([10, 6]);
        ctx.beginPath();
        ctx.arc(s.x, s.y, Math.min(c.radiusM * k, 4000), 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = "#2dd4bf";
        ctx.fillRect(s.x - 4, s.y - 4, 8, 8);
        drawTacticalLabel(c.labelRu || "КБР", s.x + 7, s.y + 14, "#99f6e4");
      } else {
        const r = Math.max(6, c.radiusM * k);
        ctx.strokeStyle = "rgba(251, 113, 133, 0.95)";
        ctx.lineWidth = 2;
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(s.x - r - 4, s.y); ctx.lineTo(s.x + r + 4, s.y);
        ctx.moveTo(s.x, s.y - r - 4); ctx.lineTo(s.x, s.y + r + 4);
        ctx.stroke();
        drawTacticalLabel(c.labelRu || "Засечка КБР", s.x + r + 6, s.y - 4, "#fecdd3");
      }
    }
    ctx.restore();
  }

  function drawRulerLayer() {
    const rl = tacticalData.ruler;
    if (!tacticalFlags.ruler || !rl || !rl.a) return;
    const a = llScreen(rl.a);
    if (!a) return;
    ctx.save();
    ctx.fillStyle = "#fef08a";
    ctx.beginPath(); ctx.arc(a.x, a.y, 4, 0, Math.PI * 2); ctx.fill();
    drawTacticalLabel("А", a.x + 6, a.y - 6, "#fef08a");
    if (rl.b) {
      const b = llScreen(rl.b);
      if (b) {
        ctx.strokeStyle = "#fef08a";
        ctx.lineWidth = 2;
        ctx.setLineDash([]);
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
        ctx.fillStyle = "#fef08a";
        ctx.beginPath(); ctx.arc(b.x, b.y, 4, 0, Math.PI * 2); ctx.fill();
        drawTacticalLabel("Б", b.x + 6, b.y - 6, "#fef08a");
        const label = (rl.distanceM ?? "") + " м · " + String(rl.azimuthDeg ?? "").padStart(3, "0") + "°";
        drawTacticalLabel(label, (a.x + b.x) / 2 + 8, (a.y + b.y) / 2 - 8, "#fef9c3");
      }
    }
    ctx.restore();
  }

  function drawTacticalUnderUnits() {
    drawElevationLayer();
    drawLosFieldLayer();
    drawRangeRingsLayer();
    drawFireSectorsLayer();
    drawCommsNetLayer();
    drawCbrLayer();
    drawFireVectorsLayer();
  }

  function render(state = lastState) {
    lastState = state || lastState;
    if (width === 0 || height === 0) resize();
    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    drawOfflineBackdrop();
    if (layerFlags.topo) {
      drawTiles();
    }
    if (layerFlags.soil) {
      drawSoilLayer();
    }
    if (layerFlags.mgrsGrid) {
      drawMgrsGrid();
    }
    drawSensorOverlays(lastState);
    drawFireSupportAndEngineering(lastState);
    drawRoute();
    drawLosRays();
    drawFusedContacts(lastState);
    drawTacticalUnderUnits();

    if (layerFlags.units && symbolsLayer && typeof symbolsLayer.renderSymbols === "function") {
      symbolsLayer.renderSymbols(ctx, visibleUnitsOf(lastState), getViewport(), {
        selectedUnitId: lastState.selectedUnitId || null,
        showLabels: true,
        showIndividualSoldiers: zoom >= 16,
      });
    }
    drawEngineeringCoverLayer(lastState);
    if (layerFlags.units) drawUnitLinkBadges(lastState);
    drawRulerLayer();
    ctx.restore();
  }

  // Блок 3B: бейджи NOCOMM (с причиной) и NOGNSS справа от знака подразделения.
  function drawUnitLinkBadges(st) {
    const units = visibleUnitsOf(st);
    if (!units.length) return;
    const logicalUnitSize = clamp(Math.round(36 + (zoom - 13) * 2), 34, 46);
    ctx.save();
    ctx.font = "700 9px system-ui, -apple-system, sans-serif";
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    for (const u of units) {
      if (!u || !u.position) continue;
      const badges = describeUnitStatusBadges(u, st);
      if (!badges.length) continue;
      const pt = worldToScreen(u.position.lat, u.position.lon);
      if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
      const x0 = pt.x + logicalUnitSize * 0.5 + 3;
      const bh = 12;
      const gap = 2;
      const totalH = badges.length * bh + (badges.length - 1) * gap;
      let y = pt.y - totalH / 2;
      for (const b of badges) {
        const tw = ctx.measureText(b.text).width;
        const bw = tw + 8;
        const bx = clamp(x0, 2, Math.max(2, width - bw - 2));
        const by = clamp(y, 2, Math.max(2, height - bh - 2));
        ctx.fillStyle = "rgba(11, 17, 26, 0.9)";
        ctx.strokeStyle = b.kind === "nocomm" ? "#f87171" : "#fbbf24";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.rect(bx, by, bw, bh);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = b.kind === "nocomm" ? "#fecaca" : "#fde68a";
        ctx.fillText(b.text, bx + 4, by + bh / 2 + 0.5);
        y += bh + gap;
      }
    }
    ctx.restore();
  }

  // Превью точки маршрута / приказа и бейджи укрытия юнитов у линий окопов.
  function previewPointOf(st) {
    if (!st) return null;
    if (st.previewPoint) return st.previewPoint;
    if (st.orderPreviewPoint) return st.orderPreviewPoint;
    const rp = st.routePreview;
    if (rp) {
      if (Array.isArray(rp)) return rp.length ? rp[rp.length - 1] : null;
      if (rp.endpoint) return rp.endpoint;
      if (rp.previewPoint) return rp.previewPoint;
      if (Array.isArray(rp.points) && rp.points.length) return rp.points[rp.points.length - 1];
      if (rp.destination) return rp.destination;
    }
    return null;
  }

  function drawEngineeringCoverLayer(st) {
    if (!st || layerFlags.engineering === false) return;
    const view = engineeringViewOf(st);
    if (!view) return;
    const previewPoint = previewPointOf(st);
    const units = layerFlags.units ? visibleUnitsOf(st) : [];
    if (!previewPoint && !units.length) return;
    const mpp = metersPerPixelAt(centerLat, zoom);
    try {
      drawEngineeringCoverIndicators(ctx, view, {
        project: projectSensorPoint,
        pxPerMeter: 1 / Math.max(0.01, mpp),
        previewPoint,
        units,
      });
    } catch {
      // индикаторы укрытия не должны ломать рендер карты
    }
  }

  // ------------------------------------------------------------------ указатель: pan / tap / long-press / pinch

  const pointers = new Map(); // pointerId -> { x, y, type }
  let gesture = null; // { kind: "pan"|"pinch", moved, ... }
  let longPressTimer = null;
  let suppressTap = false;
  let inertiaId = null;

  function clearLongPress() {
    if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = null; }
  }

  function stopInertia() {
    if (inertiaId !== null) { cancelFrame(inertiaId); inertiaId = null; }
  }

  function localXY(ev) {
    const rect = typeof canvas.getBoundingClientRect === "function" ? canvas.getBoundingClientRect() : { left: 0, top: 0 };
    return { x: ev.clientX - (rect.left || 0), y: ev.clientY - (rect.top || 0) };
  }

  function isTouchLike(type) { return type === "touch" || type === "pen"; }

  function hitRadiusFor(type) {
    return isTouchLike(type) ? Math.max(TOUCH_HIT_RADIUS_PX, MOUSE_HIT_RADIUS_PX) : MOUSE_HIT_RADIUS_PX;
  }

  function hitTest(sx, sy, type) {
    if (!symbolsLayer || typeof symbolsLayer.hitTestSymbols !== "function") return [];
    const hits = symbolsLayer.hitTestSymbols(sx, sy, visibleUnitsOf(lastState), getViewport(), hitRadiusFor(type));
    return Array.isArray(hits) ? hits : [];
  }

  function setDragClass(on) {
    if (!canvas.classList) return;
    if (on) canvas.classList.add("drag"); else canvas.classList.remove("drag");
  }

  function startPan(p, id) {
    gesture = {
      kind: "pan",
      pointerId: id,
      type: p.type,
      startX: p.x,
      startY: p.y,
      lastX: p.x,
      lastY: p.y,
      startCenter: latLonToTileFraction(centerLat, centerLon, zoom),
      moved: false,
      samples: [{ x: p.x, y: p.y }],
    };
  }

  function startPinch() {
    const pts = [...pointers.values()];
    if (pts.length < 2) return;
    const [a, b] = pts;
    gesture = {
      kind: "pinch",
      moved: true,
      startDist: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)),
      startZoom: zoom,
      anchor: screenToLatLon((a.x + b.x) / 2, (a.y + b.y) / 2),
    };
    suppressTap = true;
    clearLongPress();
  }

  function onPointerDown(ev) {
    if (ev.button !== undefined && ev.button !== 0 && ev.pointerType !== "touch") return;
    stopInertia();
    const id = ev.pointerId ?? 1;
    const p = { ...localXY(ev), type: ev.pointerType || "mouse" };
    pointers.set(id, p);
    if (typeof canvas.setPointerCapture === "function" && ev.pointerId !== undefined) {
      try { canvas.setPointerCapture(ev.pointerId); } catch {}
    }
    if (pointers.size === 1) {
      suppressTap = false;
      startPan(p, id);
      setDragClass(true);
      clearLongPress();
      const sx = p.x; const sy = p.y; const type = p.type;
      const clientX = ev.clientX; const clientY = ev.clientY;
      longPressTimer = setTimeout(() => {
        longPressTimer = null;
        if (!gesture || gesture.kind !== "pan" || gesture.moved || pointers.size !== 1) return;
        const hitUnits = hitTest(sx, sy, type);
        suppressTap = true;
        onLongPress({ worldPos: screenToWorld(sx, sy), screenPos: { x: clientX, y: clientY }, hitUnits, pointerType: type });
      }, opts.longPressMs ?? LONG_PRESS_MS);
    } else if (pointers.size === 2) {
      startPinch();
    }
  }

  function onPointerMove(ev) {
    const id = ev.pointerId ?? 1;
    if (!pointers.has(id) || !gesture) return;
    const p = pointers.get(id);
    const lp = localXY(ev);
    p.x = lp.x; p.y = lp.y;

    if (gesture.kind === "pinch") {
      const pts = [...pointers.values()];
      if (pts.length < 2) return;
      const [a, b] = pts;
      const d = Math.max(1, Math.hypot(b.x - a.x, b.y - a.y));
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      zoom = clamp(gesture.startZoom + Math.log2(d / gesture.startDist), MIN_ZOOM, MAX_ZOOM);
      anchorWorldAtScreen(gesture.anchor, mid.x, mid.y);
      render(lastState);
      notifyViewport();
      return;
    }

    if (gesture.pointerId !== id) return;
    const dx = p.x - gesture.startX;
    const dy = p.y - gesture.startY;
    const slop = isTouchLike(gesture.type) ? TAP_SLOP_TOUCH_PX : TAP_SLOP_MOUSE_PX;
    if (!gesture.moved && Math.hypot(dx, dy) > slop) {
      gesture.moved = true;
      clearLongPress();
    }
    if (!gesture.moved) return;
    const ll = tileToLatLon(gesture.startCenter.x - dx / TILE_SIZE, gesture.startCenter.y - dy / TILE_SIZE, zoom);
    setCenterLatLon(ll.lat, ll.lon);
    gesture.samples.push({ x: p.x, y: p.y });
    if (gesture.samples.length > 5) gesture.samples.shift();
    gesture.lastX = p.x; gesture.lastY = p.y;
    render(lastState);
    notifyViewport();
  }

  function startInertia(vx, vy) {
    if (opts.inertia === false) return;
    let speed = Math.hypot(vx, vy);
    if (speed < 0.5) return;
    const step = () => {
      inertiaId = null;
      if (destroyed) return;
      vx *= 0.9; vy *= 0.9;
      speed = Math.hypot(vx, vy);
      const c = latLonToTileFraction(centerLat, centerLon, zoom);
      const ll = tileToLatLon(c.x - vx / TILE_SIZE, c.y - vy / TILE_SIZE, zoom);
      setCenterLatLon(ll.lat, ll.lon);
      render(lastState);
      notifyViewport();
      if (speed >= 0.3) inertiaId = requestFrame(step);
    };
    inertiaId = requestFrame(step);
  }

  function finishPointer(ev, cancelled) {
    const id = ev.pointerId ?? 1;
    if (!pointers.has(id)) return;
    const wasPinch = gesture && gesture.kind === "pinch";
    pointers.delete(id);
    clearLongPress();

    if (wasPinch) {
      if (pointers.size === 1) {
        const [rid, rp] = [...pointers.entries()][0];
        startPan(rp, rid);
        gesture.moved = true; // после pinch тап не генерируется
      } else if (pointers.size === 0) {
        gesture = null;
        setDragClass(false);
      }
      return;
    }

    if (!gesture || gesture.kind !== "pan" || gesture.pointerId !== id) {
      if (pointers.size === 0) { gesture = null; setDragClass(false); }
      return;
    }
    const g = gesture;
    gesture = null;
    setDragClass(false);
    if (cancelled) return;
    if (g.moved) {
      if (g.samples.length >= 2) {
        const a = g.samples[0];
        const b = g.samples[g.samples.length - 1];
        const n = g.samples.length - 1;
        startInertia((b.x - a.x) / n, (b.y - a.y) / n);
      }
      return;
    }
    if (suppressTap) { suppressTap = false; return; }
    const lp = localXY(ev);
    const hitUnits = hitTest(lp.x, lp.y, g.type);
    onMapTap({ worldPos: screenToWorld(lp.x, lp.y), screenPos: { x: ev.clientX, y: ev.clientY }, hitUnits, pointerType: g.type });
  }

  function onPointerUp(ev) { finishPointer(ev, false); }
  function onPointerCancel(ev) { finishPointer(ev, true); }

  function onWheel(ev) {
    if (typeof ev.preventDefault === "function") ev.preventDefault();
    stopInertia();
    const lp = localXY(ev);
    const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? height : 1;
    const dy = (ev.deltaY || 0) * unit;
    const dz = clamp(-dy * 0.0025, -1, 1);
    zoomAt(zoom + dz, lp.x, lp.y);
  }

  const onResize = () => { resize(); render(lastState); notifyViewport(); };
  const moveTarget = win || canvas;
  const upTarget = win || canvas;
  if (typeof canvas.addEventListener === "function") {
    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    canvas.addEventListener("pointercancel", onPointerCancel);
  }
  if (typeof moveTarget.addEventListener === "function") moveTarget.addEventListener("pointermove", onPointerMove);
  if (typeof upTarget.addEventListener === "function") upTarget.addEventListener("pointerup", onPointerUp);
  if (win) win.addEventListener("resize", onResize);

  resize();

  return {
    render,
    screenToWorld,
    worldToScreen,
    zoomIn,
    zoomOut,
    setZoom,
    zoomAt,
    panBy,
    centerOn,
    resetView,
    resize: () => { resize(); render(lastState); },
    setSize,
    setLayerFlags(patch) { Object.assign(layerFlags, patch || {}); render(lastState); },
    getLayerFlags() { return { ...layerFlags }; },
    setTacticalLayers(patch) { Object.assign(tacticalFlags, patch || {}); render(lastState); },
    getTacticalLayers() { return { ...tacticalFlags }; },
    setTacticalOverlayData(patch) { tacticalData = { ...tacticalData, ...(patch || {}) }; render(lastState); },
    getTacticalOverlayData() { return { ...tacticalData }; },
    setTopoProvider(id) {
      if (!TOPO_PROVIDERS[id]) throw new RangeError("Unknown topo provider: " + id);
      topoProvider = id;
      render(lastState);
    },
    getTopoProvider() { return topoProvider; },
    getVisibleTiles,
    getMgrsGridStepM: mgrsGridStepM,
    setActiveRoute,
    getActiveRoute() { return activeRoute ? activeRoute.map((p) => ({ ...p })) : null; },
    planRoute,
    getRouteResult() { return routeResult; },
    setLosRay,
    setLosRays,
    getLosRay() { return losRay; },
    analyzeLosRay,
    getViewport,
    getVisibleUnits() { return visibleUnitsOf(lastState); },
    distanceBetween(a, b) { return distanceMeters(a, b); },
    destroy() {
      destroyed = true;
      clearLongPress();
      stopInertia();
      if (typeof canvas.removeEventListener === "function") {
        canvas.removeEventListener("pointerdown", onPointerDown);
        canvas.removeEventListener("wheel", onWheel);
        canvas.removeEventListener("pointercancel", onPointerCancel);
      }
      if (typeof moveTarget.removeEventListener === "function") moveTarget.removeEventListener("pointermove", onPointerMove);
      if (typeof upTarget.removeEventListener === "function") upTarget.removeEventListener("pointerup", onPointerUp);
      if (win) win.removeEventListener("resize", onResize);
    },
  };
}
