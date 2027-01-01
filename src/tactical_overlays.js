// Блок 9 (9.1, 9.3, 9.5, 9.6). Чистое детерминированное ядро тактических слоёв HUD/карты:
// LOS-заливка и гипсометрический слой высот, справка по точке карты, 2-колоночный состав сил
// «горячие точки» и разбор причин отказа огня (жёсткие физические / мягкие доктринальные).
// Чистый ES-модуль без DOM, без случайности, все результаты JSON-сериализуемы.

import {
  toAoGrid,
  elevationAt as demElevationAt,
  slopeAt as demSlopeAt,
  obstacleHeightAt as demObstacleHeightAt,
  coverAt as demCoverAt,
} from "./terrain_dem.js";
import {
  getLandCoverProfile,
  evaluateSkylineLos,
  resolveEnvironmentAtPoint,
  computeHorizonDistanceM,
} from "./environment_weather.js";
import { describePosition, mgrsToLatLon } from "./mgrs.js";
import { createAoGridFrame } from "./terrain_dem.js";
import { battleHemisphere, asBattleFrame, frameOfPoint, missingBattleFrame, resolveBattleFrame, currentBattleFrame, withBattleFrame, scopedBattleFrame } from "./battle_grid_frame.js";
import { getSoilAtLatLon } from "./theater_soil_map.js";
import { localTerrainDatasetsForBbox, normalizeLatLonBbox } from "./local_terrain_data.js";
import { utmToLatLon } from "./mgrs.js";
import { canEngageByRoe, evaluateWra, ROE_MODES } from "./doctrine_roe_wra.js";

export const TACTICAL_OVERLAYS_CONTRACT_VERSION = "1.0.0";

function overlayFrame() {
  const f = currentBattleFrame();
  if (f && Number.isInteger(f.zone)) return { zone: f.zone, hemisphere: battleHemisphere(f, null, "tactical_overlays") };
  return null;
}

function withOverlayFrame(opts, state, points, fn) {
  return withBattleFrame({
    opts: [opts],
    states: [state],
    sources: [...points, ...(Array.isArray(opts?.friendlyUnits) ? opts.friendlyUnits : []), ...(Array.isArray(opts?.contacts) ? opts.contacts : [])],
  }, fn);
}

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
const r1 = (v) => Math.round(v * 10) / 10;
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;
const r4 = (v) => Math.round(v * 10000) / 10000;
const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const num = (v, d = 0) => (isNum(v) ? v : d);

function deepFreeze(o) {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

// ------------------------------------------------------------------ позиции

/**
 * Любая позиция -> точка сетки AO { x, y } (UTM района боя, метры): { x, y }, { e, n },
 * { eastingM, northingM }, { lat, lon }, строка MGRS, { mgrs }, юнит с .position/.pos.
 */
function overlayContext(context, p = null) {
  if (!context) {
    const current = scopedBattleFrame();
    return current ? { opts: { frame: current } } : { sources: [p] };
  }
  const direct = asBattleFrame(context);
  return direct ? { opts: { frame: direct } } : { opts: context, sources: [p] };
}

export function toOverlayPoint(p, context = null) {
  const f = resolveBattleFrame({ ...overlayContext(context, p), required: false });
  const frame = f ? (typeof f.toGrid === "function" ? f : createAoGridFrame({ zone: f.zone, hemisphere: f.hemisphere })) : null;
  const convert = (q) => {
    if (!frame) {
      const own = frameOfPoint(q);
      if (!own) missingBattleFrame("tactical_overlays");
      return toAoGrid(q, createAoGridFrame({ zone: own.zone, hemisphere: own.hemisphere }));
    }
    return toAoGrid(q, frame);
  };
  if (typeof p === "string") {
    const g = convert(p);
    return { x: g.e, y: g.n };
  }
  if (!p || typeof p !== "object") throw new TypeError("Позиция не задана");
  if (isNum(p.x) && isNum(p.y) && !isNum(p.lat)) return { x: p.x, y: p.y };
  if (isNum(p.e) && isNum(p.n) && !isNum(p.lat)) return { x: p.e, y: p.n };
  if (isNum(p.eastingM) && isNum(p.northingM) && p.zone === undefined && !isNum(p.lat)) return { x: p.eastingM, y: p.northingM };
  if (isNum(p.easting) && isNum(p.northing) && p.zone === undefined && !isNum(p.lat) && !p.utm) return { x: p.easting, y: p.northing };
  if (isNum(p.lat) && isNum(p.lon)) { const g = convert({ lat: p.lat, lon: p.lon }); return { x: g.e, y: g.n }; }
  if (typeof p.mgrs === "string") { const g = convert(p.mgrs); return { x: g.e, y: g.n }; }
  for (const k of ["position", "pos", "location", "coords", "worldPoint"]) {
    if (p[k] !== undefined && p[k] !== null && p[k] !== p) {
      try { return toOverlayPoint(p[k], context ?? f); } catch { /* следующий вариант */ }
    }
  }
  if (p.utm) { const g = convert(p.utm); return { x: g.e, y: g.n }; }
  throw new TypeError("Неизвестный формат позиции");
}

function tryPoint(p) {
  try { return toOverlayPoint(p); } catch { return null; }
}

/** Точка сетки AO -> { x, y, mgrs, lat, lon } (MGRS с точностью 1 м). */
export function describeOverlayPoint(x, y, elevationM = 0, context = null) {
  try {
    const explicit = context ? resolveBattleFrame({ ...overlayContext(context), required: false }) : null;
    const f = explicit ? { zone: explicit.zone, hemisphere: explicit.hemisphere } : overlayFrame();
    if (!f) return { x: r2(x), y: r2(y), mgrs: null, lat: null, lon: null };
    const d = describePosition({ zone: f.zone, hemisphere: f.hemisphere, eastingM: x, northingM: y }, elevationM);
    return { x: r2(x), y: r2(y), mgrs: d.mgrs, lat: d.lat, lon: d.lon };
  } catch {
    // локальные модельные координаты вне сетки MGRS зоны 36: возвращаем только метры
    return { x: r2(x), y: r2(y), mgrs: null, lat: null, lon: null };
  }
}

function cameraTargetFor(x, y) {
  const d = describeOverlayPoint(x, y);
  return { x: d.x, y: d.y, mgrs: d.mgrs };
}

// ------------------------------------------------------------------ рельеф / препятствия

function callSurface(fn, x, y) {
  if (typeof fn !== "function") return null;
  let v;
  try { v = fn(x, y); } catch { v = null; }
  if (v === null || v === undefined) { try { v = fn({ x, y }); } catch { v = null; } }
  if (isNum(v)) return v;
  if (v && typeof v === "object") {
    if (isNum(v.elevationM)) return v.elevationM;
    if (isNum(v.obstacleHeightM)) return v.obstacleHeightM;
    if (isNum(v.heightM)) return v.heightM;
  }
  return null;
}

function terrainOf(opts, state) {
  return opts?.terrainEnv ?? state?.terrainEnv ?? state?.terrain ?? null;
}

function makeElevationFn(opts = {}, state = null) {
  if (typeof opts.elevationAt === "function") return (x, y) => callSurface(opts.elevationAt, x, y) ?? 0;
  const t = terrainOf(opts, state);
  if (typeof t === "function") return (x, y) => callSurface(t, x, y) ?? 0;
  if (t && typeof t.elevationAt === "function") return (x, y) => callSurface(t.elevationAt, x, y) ?? 0;
  return (x, y) => { const v = demElevationAt(x, y); return isNum(v) ? v : 0; };
}

function makeObstacleFn(opts = {}, state = null) {
  if (typeof opts.obstacleHeightAt === "function") return (x, y) => Math.max(0, callSurface(opts.obstacleHeightAt, x, y) ?? 0);
  const t = terrainOf(opts, state);
  if (t && typeof t.obstacleHeightAt === "function") return (x, y) => Math.max(0, callSurface(t.obstacleHeightAt, x, y) ?? 0);
  if (t && (Array.isArray(t._zones) || Array.isArray(t.zones) || Array.isArray(t.obstacles))) {
    return (x, y) => Math.max(0, demObstacleHeightAt(x, y, t) ?? 0);
  }
  if (opts.useDefaultObstacles === false) return () => 0;
  return (x, y) => Math.max(0, demObstacleHeightAt(x, y) ?? 0);
}

// ================================================================== 9.1 LOS-заливка

export const LOS_TARGET_HEIGHT_PRESETS = deepFreeze({
  infantry: { id: "infantry", labelRu: "Пехота", heightM: 1.7 },
  vehicle: { id: "vehicle", labelRu: "Техника", heightM: 2.8 },
  uav: { id: "uav", labelRu: "БпЛА", heightM: 120 },
});

export const LOS_BLOCK_LABELS_RU = deepFreeze({
  terrain: "рельеф",
  skyline: "линия горизонта (лес/застройка)",
  obstacle: "препятствие",
  horizon: "радиогоризонт / кривизна Земли",
});

function resolveTargetHeight(opts) {
  const presetId = typeof opts.targetHeightPreset === "string" ? opts.targetHeightPreset : "infantry";
  const preset = LOS_TARGET_HEIGHT_PRESETS[presetId] ?? null;
  if (isNum(opts.targetHeightM)) {
    return { presetId: preset ? presetId : "custom", heightM: Math.max(0, opts.targetHeightM), labelRu: preset ? preset.labelRu : "Заданная высота" };
  }
  if (preset) return { presetId, heightM: preset.heightM, labelRu: preset.labelRu };
  return { presetId: "infantry", heightM: LOS_TARGET_HEIGHT_PRESETS.infantry.heightM, labelRu: LOS_TARGET_HEIGHT_PRESETS.infantry.labelRu };
}

function classifyBlock(bp, useCurv) {
  if (!bp) return "terrain";
  const ray = bp.rayHeightM;
  const drop = useCurv ? num(bp.curvatureDropM, 0) : 0;
  if (ray < bp.elevationM) return "terrain";
  if (bp.obstacleHeightM > 0 && ray < bp.skylineM) return "skyline";
  if (drop > 0 && ray < bp.skylineM + drop) return "horizon";
  return bp.obstacleHeightM > 0 ? "skyline" : "terrain";
}

/**
 * 2D-сетка видимости вокруг наблюдателя с учётом рельефа и линии горизонта (рельеф + препятствия).
 * observerPoint: { x, y } | { lat, lon } | MGRS | юнит с .position.
 * opts: { radiusM, stepM, targetHeightPreset, targetHeightM, observerEyeHeightM, terrainEnv, elevationAt,
 *         obstacleHeightAt, curvatureBand, earthCurvature, sampleStepM, includeOutsideRadius, maxCells }
 */
export function computeLosField(observerPoint, opts = {}) {
  return withOverlayFrame(opts, opts?.state ?? null, [observerPoint], () => computeLosFieldInFrame(observerPoint, opts));
}

function computeLosFieldInFrame(observerPoint, opts = {}) {
  const o = toOverlayPoint(observerPoint);
  const radiusM = Math.max(1, num(opts.radiusM, 1000));
  const stepM = Math.max(0.5, num(opts.stepM, 50));
  const th = resolveTargetHeight(opts);
  const eyeM = Math.max(0, num(opts.observerEyeHeightM, num(observerPoint?.eyeHeightM, num(observerPoint?.observerEyeHeightM, 1.7))));
  const elevFn = makeElevationFn(opts);
  const obstFn = makeObstacleFn(opts);
  const useCurv = opts.earthCurvature === true;
  const band = opts.curvatureBand ?? opts.band ?? "optics";
  const losEnv = {
    elevationAt: elevFn,
    obstacleHeightAt: obstFn,
    earthCurvature: useCurv,
    band,
    sampleStepM: isNum(opts.sampleStepM) ? opts.sampleStepM : Math.max(1, Math.min(5, stepM / 4)),
    endpointClearM: num(opts.endpointClearM, 1),
  };
  const n = Math.floor(radiusM / stepM + 1e-9);
  const maxCells = Math.max(1, Math.floor(num(opts.maxCells, 250000)));
  if ((2 * n + 1) * (2 * n + 1) > maxCells) {
    throw new RangeError("Сетка LOS слишком велика: увеличьте stepM или уменьшите radiusM");
  }
  const obsGround = elevFn(o.x, o.y);
  const cells = [];
  let visibleCount = 0;
  const blockedByCount = { terrain: 0, skyline: 0, obstacle: 0, horizon: 0 };
  for (let j = -n; j <= n; j++) {
    for (let i = -n; i <= n; i++) {
      const x = o.x + i * stepM;
      const y = o.y + j * stepM;
      const dist = Math.hypot(i * stepM, j * stepM);
      if (dist > radiusM + 1e-6 && opts.includeOutsideRadius !== true) continue;
      let visible = true;
      let blockedBy = null;
      let clearanceM = null;
      if (dist > 1e-6) {
        const res = evaluateSkylineLos(
          { x: o.x, y: o.y, eyeHeightM: eyeM },
          { x, y, heightM: th.heightM },
          losEnv,
        );
        visible = res.visible;
        clearanceM = res.clearanceM;
        if (!visible) {
          blockedBy = classifyBlock(res.blockingPoint, useCurv);
          blockedByCount[blockedBy] = (blockedByCount[blockedBy] ?? 0) + 1;
        }
      }
      if (visible) visibleCount++;
      cells.push({
        x: r2(x),
        y: r2(y),
        i,
        j,
        visible,
        blockedBy,
        blockedByRu: blockedBy ? LOS_BLOCK_LABELS_RU[blockedBy] : null,
        distM: r2(dist),
        elevationM: r2(elevFn(x, y)),
        obstacleHeightM: r2(obstFn(x, y)),
        clearanceM,
      });
    }
  }
  const totalCells = cells.length;
  const deadZoneCount = totalCells - visibleCount;
  const visiblePct = totalCells ? r2((visibleCount / totalCells) * 100) : 0;
  const deadZonePct = totalCells ? r2(100 - visiblePct) : 0;
  const obsDesc = describeOverlayPoint(o.x, o.y, obsGround);
  return {
    observer: { ...obsDesc, eyeHeightM: eyeM, groundElevationM: r2(obsGround), absEyeM: r2(obsGround + eyeM) },
    radiusM,
    stepM,
    targetHeightPreset: th.presetId,
    targetHeightPresetLabelRu: th.labelRu,
    targetHeightM: th.heightM,
    earthCurvature: useCurv,
    curvatureBand: band,
    cells,
    totalCells,
    visibleCount,
    deadZoneCount,
    visiblePct,
    deadZonePct,
    blockedByCount,
    logEntries: [
      "Поле видимости для цели «" + th.labelRu + "» (высота " + th.heightM + " м): видно " + visibleCount + " из " + totalCells
        + " ячеек (" + visiblePct + " %), мёртвая зона " + deadZonePct + " %",
    ],
  };
}

// ------------------------------------------------------------------ гипсометрия

export const HYPSOMETRIC_PALETTE = Object.freeze([
  "#2e7d32", "#66a83e", "#a5c94f", "#d9d24e", "#e0b341", "#c98a34", "#a8652a", "#8a4b2a", "#b9a394", "#f5f5f5",
]);

function normalizeBounds(bounds = {}, opts = {}) {
  const b = bounds ?? {};
  if (isNum(b.minX) && isNum(b.maxX) && isNum(b.minY) && isNum(b.maxY)) {
    return { minX: Math.min(b.minX, b.maxX), maxX: Math.max(b.minX, b.maxX), minY: Math.min(b.minY, b.maxY), maxY: Math.max(b.minY, b.maxY) };
  }
  if (b.bounds) return normalizeBounds(b.bounds, opts);
  let c = null;
  if (isNum(b.centerX) && isNum(b.centerY)) c = { x: b.centerX, y: b.centerY };
  else if (b.center) c = tryPoint(b.center);
  else if (isNum(b.x) && isNum(b.y)) c = { x: b.x, y: b.y };
  const radiusM = num(b.radiusM, num(opts.radiusM, NaN));
  if (c && isNum(radiusM)) return { minX: c.x - radiusM, maxX: c.x + radiusM, minY: c.y - radiusM, maxY: c.y + radiusM };
  throw new TypeError("Границы сетки высот не заданы: нужны { minX, maxX, minY, maxY } или { centerX, centerY, radiusM }");
}

/**
 * Гипсометрическая сетка высот рельефа: commanding heights выделяются верхними цветами шкалы.
 * bounds: { minX, maxX, minY, maxY } | { centerX, centerY, radiusM }
 * opts: { stepM, bands, terrainEnv, elevationAt, palette, maxCells }
 */
export function computeElevationColorGrid(bounds, opts = {}) {
  return withOverlayFrame(opts, opts?.state ?? null, [bounds?.center], () => computeElevationColorGridInFrame(bounds, opts));
}

function computeElevationColorGridInFrame(bounds, opts = {}) {
  const bb = normalizeBounds(bounds, opts);
  const stepM = Math.max(0.5, num(opts.stepM, 50));
  const bandCount = Math.max(2, Math.floor(num(opts.bands, Array.isArray(opts.palette) ? opts.palette.length : 8)));
  const palette = Array.isArray(opts.palette) && opts.palette.length ? opts.palette.slice() : HYPSOMETRIC_PALETTE.slice();
  const elevFn = makeElevationFn(opts);
  const nx = Math.floor((bb.maxX - bb.minX) / stepM + 1e-9);
  const ny = Math.floor((bb.maxY - bb.minY) / stepM + 1e-9);
  const maxCells = Math.max(1, Math.floor(num(opts.maxCells, 250000)));
  if ((nx + 1) * (ny + 1) > maxCells) throw new RangeError("Сетка высот слишком велика: увеличьте stepM");
  const raw = [];
  let minElevM = Infinity;
  let maxElevM = -Infinity;
  for (let j = 0; j <= ny; j++) {
    for (let i = 0; i <= nx; i++) {
      const x = bb.minX + i * stepM;
      const y = bb.minY + j * stepM;
      const e = elevFn(x, y);
      raw.push({ x, y, i, j, e });
      if (e < minElevM) minElevM = e;
      if (e > maxElevM) maxElevM = e;
    }
  }
  if (!raw.length) { minElevM = 0; maxElevM = 0; }
  const span = maxElevM - minElevM;
  const colorForBand = (bi) => {
    if (bandCount === 1) return palette[palette.length - 1];
    const idx = Math.round((bi * (palette.length - 1)) / (bandCount - 1));
    return palette[clamp(idx, 0, palette.length - 1)];
  };
  const bands = [];
  for (let b = 0; b < bandCount; b++) {
    const lo = minElevM + (span * b) / bandCount;
    const hi = b === bandCount - 1 ? maxElevM : minElevM + (span * (b + 1)) / bandCount;
    bands.push({
      bandIndex: b,
      minElevM: r2(lo),
      maxElevM: r2(hi),
      colorHex: colorForBand(b),
      labelRu: b === 0 ? "низина" : b === bandCount - 1 ? "господствующая высота" : "склон, ярус " + (b + 1),
    });
  }
  const cells = raw.map((c) => {
    const norm = span > 1e-9 ? clamp((c.e - minElevM) / span, 0, 1) : 0;
    const bandIndex = Math.min(bandCount - 1, Math.floor(norm * bandCount));
    return {
      x: r2(c.x),
      y: r2(c.y),
      i: c.i,
      j: c.j,
      elevationM: r2(c.e),
      norm01: r4(norm),
      bandIndex,
      colorHex: bands[bandIndex].colorHex,
    };
  });
  return {
    bounds: { minX: r2(bb.minX), maxX: r2(bb.maxX), minY: r2(bb.minY), maxY: r2(bb.maxY) },
    stepM,
    cols: nx + 1,
    rows: ny + 1,
    minElevM: r2(minElevM),
    maxElevM: r2(maxElevM),
    reliefM: r2(span),
    bandCount,
    bands,
    cells,
    totalCells: cells.length,
  };
}

// ================================================================== 9.3 Справка по точке карты

const ZONE_KIND_TO_LAND_COVER = Object.freeze({
  forest: "forest",
  treeline: "forest",
  building: "urban_light",
  river: "water",
  marsh: "marsh_wetland",
  trench: "trench_field",
});

function registryDatasetsAt(x, y, opts, state, t) {
  let point = null;
  try {
    const f = overlayFrame();
    if (f) {
      const ll = utmToLatLon(f.zone, f.hemisphere, x, y);
      if (isNum(ll.lat) && isNum(ll.lon)) point = { latMin: ll.lat, latMax: ll.lat, lonMin: ll.lon, lonMax: ll.lon };
    }
  } catch { point = null; }
  if (!point) return [];
  const candidates = [
    opts?.bbox, opts?.aoBbox, t?.bbox, t?.extent,
    state?.bbox, state?.aoBbox,
    opts?.maneuverEnv?.bbox, state?.maneuverEnv?.bbox,
    state?.ao, state?.scenario?.bbox,
  ];
  const explicit = candidates.map(normalizeLatLonBbox).find(Boolean);
  const atPoint = localTerrainDatasetsForBbox(point);
  if (!explicit) return atPoint;
  const inArea = new Set(localTerrainDatasetsForBbox(explicit));
  return atPoint.filter((ds) => inArea.has(ds));
}

function registryDatasetFrame(ds, active) {
  const grid = ds.grid;
  const extent = normalizeLatLonBbox(ds.extent ?? ds.bbox ?? grid);
  const ownExtent = ds.extent ?? ds.bbox ?? grid;
  const center = extent && Number.isFinite(ownExtent?.latMin ?? ownExtent?.minLat ?? ownExtent?.south)
    && Number.isFinite(ownExtent?.latMax ?? ownExtent?.maxLat ?? ownExtent?.north)
    ? { lat: (extent.latMin + extent.latMax) / 2, lon: (extent.lonMin + extent.lonMax) / 2 }
    : null;
  const hemisphere = grid.hemisphere === "N" || grid.hemisphere === "S" ? grid.hemisphere
    : battleHemisphere(grid, center ?? active ?? null, "tactical_overlays");
  return resolveBattleFrame({ opts: { frame: { zone: grid.zone, hemisphere } }, where: "tactical_overlays" });
}

function registryZonesAt(datasets) {
  const f = overlayFrame();
  const out = [];
  for (const ds of datasets) {
    const dz = ds.grid?.zone;
    const datasetFrame = Number.isInteger(dz) ? registryDatasetFrame(ds, f) : null;
    const dh = datasetFrame?.hemisphere;
    const same = !f || !datasetFrame || (datasetFrame.zone === f.zone && dh === f.hemisphere);
    for (const z of ds.zones ?? []) {
      if (same || !Array.isArray(z.polygon)) { out.push(z); continue; }
      const frame = { zone: f.zone, hemisphere: f.hemisphere };
      const polygon = z.polygon.map((q) => {
        const g = isNum(q.lat) && isNum(q.lon)
          ? toAoGrid({ lat: q.lat, lon: q.lon }, frame)
          : toAoGrid({ ...q, zone: q.zone ?? dz, hemisphere: q.hemisphere ?? dh }, frame);
        return { e: g.e, n: g.n };
      });
      out.push({ ...z, polygon });
    }
  }
  return out;
}

function landCoverFromTerrain(x, y, opts, state) {
  const t = terrainOf(opts, state);
  const hasEnvZones = Boolean(t && Array.isArray(t.zones) && t.zones.length);
  const datasets = hasEnvZones ? null : registryDatasetsAt(x, y, opts, state, t);
  const zones = hasEnvZones ? t.zones : registryZonesAt(datasets);
  if (zones) {
    for (const z of zones) {
      if (!ZONE_KIND_TO_LAND_COVER[z.kind]) continue;
      if (!demObstacleHeightAtPointInZone(x, y, z)) continue;
      let type = ZONE_KIND_TO_LAND_COVER[z.kind];
      if (z.kind === "building" && /ангар|склад|промышл/i.test(z.labelRu ?? "")) type = "industrial";
      else if (z.kind === "building" && (z.heightM ?? 0) >= 20) type = "urban_dense";
      return { type, source: "terrain_zone", zoneId: z.id, zoneLabelRu: z.labelRu ?? null };
    }
  }
  let cover = null;
  let coverCompatibility = false;
  const activeCover = overlayFrame();
  if (!(t && (t._zones || (Array.isArray(t.zones) && t.zones.length))) && activeCover) {
    coverCompatibility = (datasets ?? registryDatasetsAt(x, y, opts, state, t)).some((ds) => {
      if (!ds.grid || ds.grid.zone !== activeCover.zone) return false;
      const datasetFrame = registryDatasetFrame(ds, activeCover);
      return datasetFrame.hemisphere === activeCover.hemisphere;
    });
  }
  try {
    const env = t && (t._zones || (Array.isArray(t.zones) && t.zones.length)) ? t : null;
    // Стандартное окружение DEM относится к встроенному набору: используем его только при пересечении районов.
    const compatibleDefault = coverCompatibility;
    if (env) cover = demCoverAt({ x, y }, env);
    else if (compatibleDefault) cover = demCoverAt({ x, y }, null);
  } catch { cover = null; }
  const ct = cover?.coverType ?? "open";
  if (ct === "forest") return { type: "forest", source: "terrain_cover", zoneId: null, zoneLabelRu: cover?.labelRu ?? null };
  if (ct === "building") return { type: "urban_light", source: "terrain_cover", zoneId: null, zoneLabelRu: cover?.labelRu ?? null };
  if (ct === "trench" || ct === "overhead_cover") return { type: "trench_field", source: "terrain_cover", zoneId: null, zoneLabelRu: cover?.labelRu ?? null };
  return { type: "open_field", source: "default", zoneId: null, zoneLabelRu: null, coverType: ct };
}

function pointInPolyEN(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]; const b = poly[j];
    if ((a.n > y) !== (b.n > y)) {
      const xi = a.e + ((y - a.n) * (b.e - a.e)) / (b.n - a.n);
      if (x < xi) inside = !inside;
    }
  }
  return inside;
}

function demObstacleHeightAtPointInZone(x, y, z) {
  if (!Array.isArray(z.polygon) || z.polygon.length < 3) return false;
  const poly = z.polygon.map((q) => ({ e: q.eastingM ?? q.easting ?? q.e ?? q.x, n: q.northingM ?? q.northing ?? q.n ?? q.y }));
  return pointInPolyEN(x, y, poly);
}

function resolveLandCover(x, y, state, opts) {
  const explicit = opts.landCover ?? opts.landCoverType ?? null;
  if (explicit) {
    const t = typeof explicit === "object" ? explicit.type : explicit;
    return { type: t, source: "opts", zoneId: null, zoneLabelRu: null };
  }
  const fn = opts.landCoverAt ?? state?.landCoverAt ?? null;
  if (typeof fn === "function") {
    let lc = null;
    try { lc = fn(x, y); } catch { lc = null; }
    if (lc) return { type: typeof lc === "object" ? lc.type ?? lc.id : lc, source: "landCoverAt", zoneId: null, zoneLabelRu: null };
  }
  if (typeof state?.landCover === "string") return { type: state.landCover, source: "state", zoneId: null, zoneLabelRu: null };
  return landCoverFromTerrain(x, y, opts, state);
}

function slopeDegAt(x, y, opts, state, elevFn) {
  if (typeof opts.slopeAt === "function") {
    const s = opts.slopeAt(x, y);
    if (isNum(s)) return s;
    if (s && isNum(s.slopeDeg)) return s.slopeDeg;
  }
  const t = terrainOf(opts, state);
  if (t && typeof t.slopeAt === "function" && typeof opts.elevationAt !== "function") {
    const s = t.slopeAt(x, y);
    if (s && isNum(s.slopeDeg)) return s.slopeDeg;
  }
  if (typeof opts.elevationAt !== "function" && !t) {
    const s = demSlopeAt(x, y);
    if (s && isNum(s.slopeDeg)) return s.slopeDeg;
  }
  const h = num(opts.slopeStepM, 5);
  const dzDx = (elevFn(x + h, y) - elevFn(x - h, y)) / (2 * h);
  const dzDy = (elevFn(x, y + h) - elevFn(x, y - h)) / (2 * h);
  return Math.atan(Math.hypot(dzDx, dzDy)) * 180 / Math.PI;
}

/**
 * Полная справка по точке карты (по клику / long-press), строго по запросу.
 * worldPoint: { x, y } | { lat, lon } | строка MGRS | { mgrs }.
 */
export function inspectMapPoint(worldPoint, state = {}, opts = {}) {
  return withOverlayFrame(opts, state, [worldPoint], () => inspectMapPointInFrame(worldPoint, state, opts));
}

function inspectMapPointInFrame(worldPoint, state = {}, opts = {}) {
  const S = state && typeof state === "object" ? state : {};
  const p = toOverlayPoint(worldPoint);
  if (!overlayFrame() && p.x >= 100000 && p.x <= 900000 && p.y >= 100000 && p.y <= 10000000) {
    missingBattleFrame("tactical_overlays");
  }
  const elevFn = makeElevationFn(opts, S);
  const obstFn = makeObstacleFn(opts, S);
  const elevationM = elevFn(p.x, p.y);
  const obstacleHeightM = obstFn(p.x, p.y);
  const desc = describeOverlayPoint(p.x, p.y, elevationM);

  const lcInfo = resolveLandCover(p.x, p.y, S, opts);
  const prof = getLandCoverProfile(lcInfo.type);

  let soil = null;
  try {
    const s = getSoilAtLatLon(desc.lat, desc.lon);
    soil = {
      soilClass: s.soilClass,
      soilClassRu: s.soilClassRu,
      labelRu: s.soilClassRu,
      regionId: s.regionId,
      regionName: s.regionName,
      soilSource: s.soilSource,
      feature: s.feature,
      drainage: s.drainage,
      usdaTexture: s.usdaTexture,
      clayPct: s.clayPct,
      sandPct: s.sandPct,
      siltPct: s.siltPct,
      trafficability: s.trafficability,
      mobilityNote: s.mobilityNote,
      inTheater: s.inTheater,
      source: "theater_soil_map",
    };
  } catch {
    soil = { soilClass: null, soilClassRu: "нет данных о грунте", labelRu: "нет данных о грунте", trafficability: null, source: "unavailable" };
  }

  const slopeDeg = slopeDegAt(p.x, p.y, opts, S, elevFn);

  const baseWeather = opts.weather ?? opts.baseEnv ?? S.weather ?? S.environment ?? S.baseWeather ?? {};
  const zones = opts.zones ?? opts.environmentZones ?? S.environmentZones ?? S.weatherZones ?? [];
  const weather = resolveEnvironmentAtPoint(p.x, p.y, baseWeather && typeof baseWeather === "object" ? baseWeather : {}, Array.isArray(zones) ? zones : []);

  return {
    point: { x: desc.x, y: desc.y, lat: desc.lat, lon: desc.lon, mgrs: desc.mgrs },
    x: desc.x,
    y: desc.y,
    lat: desc.lat,
    lon: desc.lon,
    mgrs: desc.mgrs,
    elevationM: r2(elevationM),
    obstacleHeightM: r2(obstacleHeightM),
    skylineElevationM: r2(elevationM + obstacleHeightM),
    landCover: {
      type: prof.id,
      labelRu: prof.labelRu,
      mobilityMult: { ...prof.mobilityMult },
      coverFactor: prof.coverFactor,
      concealmentOptics: prof.concealmentOptics,
      concealmentThermal: prof.concealmentThermal,
      concealmentRadar: prof.concealmentRadar,
      obstacleHeightM: prof.obstacleHeightM,
      source: lcInfo.source,
      zoneId: lcInfo.zoneId ?? null,
      zoneLabelRu: lcInfo.zoneLabelRu ?? null,
    },
    soil,
    slopeDeg: r2(slopeDeg),
    weather,
    logEntries: [
      "Точка " + desc.mgrs + ": высота " + r1(elevationM) + " м, препятствие " + r1(obstacleHeightM)
        + " м, линия горизонта " + r1(elevationM + obstacleHeightM) + " м; местность — " + prof.labelRu
        + "; грунт — " + (soil.soilClassRu ?? "нет данных") + "; уклон " + r1(slopeDeg) + "°",
      ...(weather.logEntries ?? []),
    ],
  };
}

// ================================================================== 9.5 Состав сил «горячие точки»

const FRIENDLY_SIDE_ALIASES = Object.freeze({
  blue: "blue", friendly: "blue", own: "blue", us: "blue", nato: "blue", ua: "blue", ukraine: "blue", defender: "blue",
  red: "red", enemy: "red", hostile: "red", opfor: "red", ru: "red", attacker: "red",
});

function sideOf(u) {
  const raw = u?.side ?? u?.faction ?? u?.affiliation ?? u?.team ?? u?.force ?? null;
  if (raw === null || raw === undefined) return null;
  const k = String(raw).toLowerCase();
  return FRIENDLY_SIDE_ALIASES[k] ?? k;
}

function isDetectedContact(c) {
  if (!c || typeof c !== "object") return false;
  if (c.detected === false || c.isDetected === false || c.known === false) return false;
  const lvl = c.contactLevel ?? c.detectionLevel ?? c.level ?? null;
  if (typeof lvl === "string" && ["undetected", "none", "unknown_lost", "lost"].includes(lvl.toLowerCase())) return false;
  if (lvl === 0) return false;
  return true;
}

function entityId(e, fallback) {
  const id = e?.id ?? e?.unitId ?? e?.contactId ?? e?.uid ?? e?.name;
  return id === undefined || id === null ? fallback : String(id);
}

function cmpStr(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

function collectForces(S, opts) {
  const friendlySide = FRIENDLY_SIDE_ALIASES[String(opts.friendlySide ?? S.friendlySide ?? S.playerSide ?? "blue").toLowerCase()]
    ?? String(opts.friendlySide ?? "blue").toLowerCase();
  const enemySide = friendlySide === "blue" ? "red" : "blue";
  const units = Array.isArray(opts.units) ? opts.units : Array.isArray(S.units) ? S.units : (S.units && typeof S.units === "object" ? Object.values(S.units) : []);
  const friendly = [];
  const enemyUnits = [];
  units.forEach((u, idx) => {
    const s = sideOf(u);
    const p = tryPoint(u);
    if (!p) return;
    if (s === friendlySide || (s === null && u?.friendly === true)) friendly.push({ raw: u, p, id: entityId(u, "unit_" + idx) });
    else if (s === enemySide || u?.hostile === true) enemyUnits.push({ raw: u, p, id: entityId(u, "unit_" + idx) });
  });
  if (Array.isArray(opts.friendlyUnits)) {
    opts.friendlyUnits.forEach((u, idx) => { const p = tryPoint(u); if (p) friendly.push({ raw: u, p, id: entityId(u, "friendly_" + idx) }); });
  }
  let contactSrc = opts.contacts ?? S.contacts ?? S.enemyContacts ?? S.intel?.contacts ?? S.intel?.enemyContacts ?? null;
  if (contactSrc && !Array.isArray(contactSrc) && typeof contactSrc === "object") contactSrc = Object.values(contactSrc);
  const contacts = [];
  if (Array.isArray(contactSrc)) {
    contactSrc.forEach((c, idx) => {
      if (!isDetectedContact(c)) return;
      const s = sideOf(c);
      if (s === friendlySide) return;
      const p = tryPoint(c);
      if (!p) return;
      contacts.push({ raw: c, p, id: entityId(c, "contact_" + idx) });
    });
  } else {
    // контактов разведки нет — используем обнаруженные вражеские юниты, помеченные как обнаруженные
    enemyUnits.forEach((e) => {
      if (e.raw.detected === true || e.raw.isDetected === true || e.raw.known === true || e.raw.contactLevel !== undefined) {
        if (isDetectedContact(e.raw)) contacts.push(e);
      }
    });
  }
  friendly.sort((a, b) => cmpStr(a.id, b.id));
  contacts.sort((a, b) => cmpStr(a.id, b.id));
  return { friendly, contacts, friendlySide };
}

function friendlyView(f) {
  return {
    id: f.id,
    name: f.raw.name ?? f.raw.labelRu ?? f.raw.label ?? f.id,
    side: sideOf(f.raw),
    x: r2(f.p.x),
    y: r2(f.p.y),
    cameraTarget: cameraTargetFor(f.p.x, f.p.y),
  };
}

function contactView(c, distM = null) {
  const lvl = c.raw.contactLevel ?? c.raw.detectionLevel ?? c.raw.level ?? "detected";
  const out = {
    id: c.id,
    labelRu: c.raw.labelRu ?? c.raw.name ?? c.raw.label ?? ("Контакт " + c.id),
    contactLevel: lvl,
    x: r2(c.p.x),
    y: r2(c.p.y),
    cameraTarget: cameraTargetFor(c.p.x, c.p.y),
  };
  if (distM !== null) out.distanceM = r2(distM);
  return out;
}

/**
 * 2-колоночный состав сил: горячие точки (свои ↔ обнаруженный противник), свои вне контакта,
 * обнаруженные контакты противника без наших сил рядом.
 */
export function buildOobHotspotView(state = {}, opts = {}) {
  return withOverlayFrame(opts, state, [], () => buildOobHotspotViewInFrame(state, opts));
}

function buildOobHotspotViewInFrame(state = {}, opts = {}) {
  const S = state && typeof state === "object" ? state : {};
  const contactRadiusM = Math.max(0, num(opts.contactRadiusM, 700));
  const { friendly, contacts, friendlySide } = collectForces(S, opts);

  const dist = (a, b) => Math.hypot(a.p.x - b.p.x, a.p.y - b.p.y);
  const fLinks = friendly.map(() => []);
  const cLinks = contacts.map(() => []);
  friendly.forEach((f, fi) => {
    contacts.forEach((c, ci) => {
      if (dist(f, c) <= contactRadiusM + 1e-9) { fLinks[fi].push(ci); cLinks[ci].push(fi); }
    });
  });

  // связные компоненты двудольного графа «свои — контакты»
  const fSeen = friendly.map(() => false);
  const cSeen = contacts.map(() => false);
  const hotspots = [];
  for (let fi0 = 0; fi0 < friendly.length; fi0++) {
    if (fSeen[fi0] || fLinks[fi0].length === 0) continue;
    const fIdx = [];
    const cIdx = [];
    const stack = [{ kind: "f", i: fi0 }];
    fSeen[fi0] = true;
    while (stack.length) {
      const cur = stack.pop();
      if (cur.kind === "f") {
        fIdx.push(cur.i);
        for (const ci of fLinks[cur.i]) if (!cSeen[ci]) { cSeen[ci] = true; stack.push({ kind: "c", i: ci }); }
      } else {
        cIdx.push(cur.i);
        for (const fj of cLinks[cur.i]) if (!fSeen[fj]) { fSeen[fj] = true; stack.push({ kind: "f", i: fj }); }
      }
    }
    fIdx.sort((a, b) => cmpStr(friendly[a].id, friendly[b].id));
    cIdx.sort((a, b) => cmpStr(contacts[a].id, contacts[b].id));
    let minD = Infinity;
    let best = null;
    for (const fi of fIdx) for (const ci of cIdx) {
      const d = dist(friendly[fi], contacts[ci]);
      if (d <= contactRadiusM + 1e-9 && (d < minD - 1e-9)) { minD = d; best = [fi, ci]; }
    }
    const members = [...fIdx.map((i) => friendly[i].p), ...cIdx.map((i) => contacts[i].p)];
    const cx = members.reduce((s, p) => s + p.x, 0) / members.length;
    const cy = members.reduce((s, p) => s + p.y, 0) / members.length;
    const fNames = fIdx.map((i) => friendly[i].raw.name ?? friendly[i].id);
    const cNames = cIdx.map((i) => contacts[i].raw.labelRu ?? contacts[i].raw.name ?? contacts[i].id);
    hotspots.push({
      id: "hotspot_" + friendly[fIdx[0]].id,
      labelRu: "Контакт: " + fNames.join(", ") + " ↔ " + cNames.join(", "),
      friendly: fIdx.map((i) => {
        const v = friendlyView(friendly[i]);
        let nd = Infinity;
        for (const ci of cIdx) nd = Math.min(nd, dist(friendly[i], contacts[ci]));
        v.nearestContactDistanceM = r2(nd);
        return v;
      }),
      enemyContacts: cIdx.map((i) => {
        let nd = Infinity;
        for (const fi of fIdx) nd = Math.min(nd, dist(friendly[fi], contacts[i]));
        return contactView(contacts[i], nd);
      }),
      friendlyCount: fIdx.length,
      enemyContactCount: cIdx.length,
      minDistanceM: r2(minD),
      nearestPair: best ? { friendlyId: friendly[best[0]].id, contactId: contacts[best[1]].id } : null,
      cameraTarget: cameraTargetFor(cx, cy),
    });
  }
  hotspots.sort((a, b) => (a.minDistanceM - b.minDistanceM) || cmpStr(a.id, b.id));

  const friendlyIdle = [];
  friendly.forEach((f, fi) => {
    if (fLinks[fi].length) return;
    let nd = null;
    for (const c of contacts) { const d = dist(f, c); if (nd === null || d < nd) nd = d; }
    friendlyIdle.push({
      ...friendlyView(f),
      labelRu: (f.raw.name ?? f.id) + " — вне контакта",
      nearestContactDistanceM: nd === null ? null : r2(nd),
    });
  });

  const unengagedEnemyContacts = [];
  contacts.forEach((c, ci) => {
    if (cLinks[ci].length) return;
    let nd = null;
    for (const f of friendly) { const d = dist(f, c); if (nd === null || d < nd) nd = d; }
    unengagedEnemyContacts.push({
      ...contactView(c),
      nearestFriendlyDistanceM: nd === null ? null : r2(nd),
    });
  });

  return {
    friendlySide,
    contactRadiusM,
    hotspots,
    friendlyIdle,
    unengagedEnemyContacts,
    summary: {
      hotspotCount: hotspots.length,
      friendlyIdleCount: friendlyIdle.length,
      unengagedEnemyCount: unengagedEnemyContacts.length,
      friendlyTotal: friendly.length,
      detectedContactTotal: contacts.length,
    },
    logEntries: [
      "Состав сил: горячих точек " + hotspots.length + ", своих вне контакта " + friendlyIdle.length
        + ", необстрелянных контактов противника " + unengagedEnemyContacts.length + " (радиус контакта " + contactRadiusM + " м)",
    ],
  };
}

// ================================================================== 9.6 Разбор причин отказа огня

function firstNum(...vals) { for (const v of vals) if (isNum(v)) return v; return null; }

function weaponOf(attacker, opts) {
  if (opts.weapon && typeof opts.weapon === "object") return opts.weapon;
  if (attacker?.weapon && typeof attacker.weapon === "object") return attacker.weapon;
  if (Array.isArray(attacker?.weapons) && attacker.weapons.length) {
    if (typeof opts.weaponId === "string") {
      const w = attacker.weapons.find((q) => q && (q.id === opts.weaponId || q.type === opts.weaponId));
      if (w) return w;
    }
    return attacker.weapons[0];
  }
  return {};
}

const WEAPON_TYPE_ALIASES = Object.freeze({
  atgm: "atgm", ptrk: "atgm", atgm_launcher: "atgm", heat_missile: "atgm",
  rpg: "rpg", rpg7: "rpg", at4: "rpg",
  autocannon: "autocannon", cannon: "autocannon", chaingun: "autocannon",
  small_arms: "small_arms", rifle: "small_arms", mg: "small_arms", machine_gun: "small_arms",
  mortar: "mortar",
});

function weaponTypeOf(attacker, weapon, opts) {
  const raw = opts.weaponType ?? weapon.type ?? weapon.weaponType ?? weapon.kind ?? attacker?.weaponType ?? null;
  if (raw === null || raw === undefined) return null;
  const k = String(raw).toLowerCase().replace(/[\s-]+/g, "_");
  return WEAPON_TYPE_ALIASES[k] ?? k;
}

function targetClassOf(target, opts) {
  const raw = opts.targetClass ?? target?.targetClass ?? target?.wraClass ?? null;
  if (raw) return String(raw);
  const t = String(target?.type ?? target?.kind ?? target?.unitType ?? target?.category ?? "").toLowerCase();
  if (!t) return null;
  if (/tank|mbt|танк/.test(t)) return "tank";
  if (/ifv|apc|bmp|btr|бмп|бтр/.test(t)) return "ifv_apc";
  if (/truck|soft|unarmored|logistic|груз|авто/.test(t)) return "truck_soft";
  if (/infantry|squad|soldier|пехот/.test(t)) return "infantry_cover";
  if (/radar|sam|рлс/.test(t)) return "radar_atgm";
  return null;
}

function ammoOf(attacker, weapon) {
  const direct = firstNum(weapon.ammo, weapon.ammoRemaining, weapon.roundsRemaining, weapon.rounds, weapon.ammoCount);
  if (direct !== null) return direct;
  if (weapon.magazine && typeof weapon.magazine === "object") {
    const m = firstNum(weapon.magazine.ammo, weapon.magazine.rounds, weapon.magazine.remaining);
    const reserve = firstNum(weapon.magazine.reserve, weapon.reserveAmmo, weapon.reserve);
    if (m !== null) return m + (reserve ?? 0);
  }
  if (isNum(weapon.magazine) && isNum(weapon.reserveAmmo)) return weapon.magazine + weapon.reserveAmmo;
  const a = attacker ?? {};
  const ua = firstNum(a.ammo, a.ammoRemaining, a.roundsRemaining);
  if (ua !== null) return ua;
  if (a.ammo && typeof a.ammo === "object") {
    const v = firstNum(a.ammo.remaining, a.ammo.current, a.ammo.rounds);
    if (v !== null) return v;
  }
  if (isNum(a.ammoPct) && a.ammoPct <= 0) return 0;
  return null;
}

function reloadInfo(attacker, weapon) {
  const a = attacker ?? {};
  const checks = [
    [weapon.reloading === true || a.reloading === true, "идёт перезарядка"],
    [num(weapon.magazineReloadTurns, 0) > 0 || num(a.magazineReloadTurns, 0) > 0, "перезарядка магазина"],
    [num(weapon.reloadRemainingSec, 0) > 0 || num(a.reloadRemainingSec, 0) > 0, "перезарядка"],
    [num(weapon.reloadRemainingTurns, 0) > 0 || num(a.reloadRemainingTurns, 0) > 0, "перезарядка"],
    [num(weapon.reloadTurnsRemaining, 0) > 0 || num(a.reloadTurnsRemaining, 0) > 0, "перезарядка"],
  ];
  if (weapon.magazine && typeof weapon.magazine === "object") {
    if (weapon.magazine.reloading === true || num(weapon.magazine.reloadRemainingSec, 0) > 0) checks.push([true, "перезарядка магазина"]);
  }
  for (const [c, label] of checks) if (c) return label;
  return null;
}

function weaponDestroyedInfo(attacker, weapon) {
  const a = attacker ?? {};
  const ds = a.damageState ?? a.damage ?? null;
  const statuses = [
    ds?.weapons?.status, ds?.components?.weapons?.status, a.components?.weapons?.status,
    a.weaponStatus, weapon.status, a.weapons?.status,
  ].map((s) => (typeof s === "string" ? s.toLowerCase() : null));
  if (statuses.some((s) => s === "destroyed" || s === "disabled" || s === "knocked_out")) return "destroyed";
  if (a.weaponsDestroyed === true || weapon.destroyed === true || a.weaponDestroyed === true) return "destroyed";
  if (ds?.components?.weapons?.hp === 0 || ds?.weapons?.hp === 0) return "destroyed";
  if (a.weaponDisabled === true || weapon.disabled === true) return "disabled";
  return null;
}

function doctrineOf(attacker, state, opts) {
  return opts.doctrine ?? attacker?.doctrine ?? state?.doctrine ?? null;
}

function roeOf(attacker, state, opts) {
  const d = doctrineOf(attacker, state, opts);
  const cands = [opts.roe, attacker?.roe, attacker?.roeMode, d?.roe, d?.effective?.roe, state?.roe];
  for (const c of cands) {
    if (typeof c === "string" && c !== "inherited") return c.toLowerCase();
    if (c && typeof c === "object" && typeof c.mode === "string") return c.mode.toLowerCase();
  }
  return null;
}

function isUnidentifiedTarget(target) {
  if (!target) return false;
  if (target.unidentified === true || target.identified === false || target.ambiguous === true) return true;
  const aff = target.affiliation ?? target.identification ?? null;
  if (typeof aff === "string" && ["unknown", "unidentified", "neutral_unknown"].includes(aff.toLowerCase())) return true;
  const lvl = target.contactLevel ?? target.identificationLevel ?? null;
  if (typeof lvl === "string" && ["detected", "unknown", "unidentified"].includes(lvl.toLowerCase())) return true;
  return false;
}

function emconStateOf(attacker, state, opts) {
  const d = doctrineOf(attacker, state, opts);
  const cands = [opts.emcon, attacker?.emcon, state?.emcon, d?.emcon, d?.effective?.emcon];
  for (const c of cands) {
    if (typeof c === "string") {
      const k = c.toLowerCase();
      if (["silent", "receive_only", "emcon", "strict", "full"].includes(k)) return { active: true, mode: k };
      if (["off", "none", "normal", "active"].includes(k)) return { active: false, mode: k };
    }
    if (c === true) return { active: true, mode: "silent" };
    if (c && typeof c === "object") {
      if (c.active === true || c.silent === true) return { active: true, mode: c.mode ?? "silent" };
      if (typeof c.mode === "string" && ["silent", "receive_only"].includes(c.mode.toLowerCase())) return { active: true, mode: c.mode.toLowerCase() };
    }
  }
  if (opts.emconActive === true || attacker?.emconActive === true || state?.emconActive === true) return { active: true, mode: "silent" };
  return { active: false, mode: null };
}

function weaponNeedsEmission(attacker, weapon, wType, opts) {
  if (opts.weaponRequiresEmission === true || weapon.requiresEmission === true || weapon.activeSeeker === true || weapon.radarGuided === true) return true;
  if (opts.weaponRequiresEmission === false || weapon.requiresEmission === false || weapon.passive === true) return false;
  const g = String(weapon.guidance ?? weapon.seeker ?? "").toLowerCase();
  if (/radar|active|рлс/.test(g)) return true;
  if (wType && /radar|sam|active/.test(wType)) return true;
  return null;
}

function block(code, category, reasonRu, extra = {}) {
  return { code, category, reasonRu, ...extra };
}

/**
 * Разбор возможности открытия огня: жёсткие физические запреты (hardBlocks) и мягкие
 * доктринальные ограничения (softBlocks), допускающие ручное подтверждение «Всё равно выстрелить».
 */
export function evaluateFireOrderAllocation(attacker, target, state = {}, opts = {}) {
  return withOverlayFrame(opts, state, [attacker, target], () => evaluateFireOrderAllocationInFrame(attacker, target, state, opts));
}

function evaluateFireOrderAllocationInFrame(attacker, target, state = {}, opts = {}) {
  const S = state && typeof state === "object" ? state : {};
  const A = attacker ?? {};
  const Tg = target ?? {};
  const weapon = weaponOf(A, opts);
  const wType = weaponTypeOf(A, weapon, opts);
  const hardBlocks = [];
  const softBlocks = [];

  const ap = tryPoint(A);
  const tp = tryPoint(Tg);
  let distanceM = firstNum(opts.distanceM, A.distanceToTargetM);
  if (distanceM === null && ap && tp) distanceM = Math.hypot(tp.x - ap.x, tp.y - ap.y);

  // --- дальность
  const maxRangeM = firstNum(opts.maxRangeM, weapon.maxRangeM, weapon.rangeM, weapon.effectiveRangeM, A.maxRangeM, A.weaponRangeM, A.rangeM);
  const minRangeM = firstNum(opts.minRangeM, weapon.minRangeM, A.minRangeM);
  if (distanceM !== null && maxRangeM !== null && distanceM > maxRangeM + 1e-9) {
    hardBlocks.push(block("out_of_range", "hard", "Цель за пределами дальности оружия: " + Math.round(distanceM) + " м > " + Math.round(maxRangeM) + " м", { distanceM: r2(distanceM), maxRangeM }));
  }
  if (distanceM !== null && minRangeM !== null && distanceM < minRangeM - 1e-9) {
    hardBlocks.push(block("below_min_range", "hard", "Цель ближе минимальной дальности оружия: " + Math.round(distanceM) + " м < " + Math.round(minRangeM) + " м", { distanceM: r2(distanceM), minRangeM }));
  }

  // --- прямая видимость
  let los = null;
  const indirect = opts.indirectFire === true || weapon.indirect === true || weapon.indirectFire === true || wType === "mortar" || wType === "artillery";
  const explicitLos = typeof opts.hasLos === "boolean" ? opts.hasLos
    : typeof A.hasLos === "boolean" ? A.hasLos
      : typeof Tg.hasLos === "boolean" ? Tg.hasLos : null;
  if (explicitLos !== null) {
    los = { checked: true, visible: explicitLos, source: "explicit", blockedBy: explicitLos ? null : (opts.losBlockedBy ?? "terrain") };
  } else if (!indirect && opts.checkLos !== false && ap && tp) {
    const eyeM = num(opts.observerEyeHeightM, num(A.eyeHeightM, num(A.observerEyeHeightM, 2)));
    const tgtH = num(opts.targetHeightM, num(Tg.heightM, num(Tg.targetHeightM, 1.7)));
    const res = evaluateSkylineLos(
      { x: ap.x, y: ap.y, eyeHeightM: eyeM },
      { x: tp.x, y: tp.y, heightM: tgtH },
      {
        elevationAt: makeElevationFn(opts, S),
        obstacleHeightAt: makeObstacleFn(opts, S),
        earthCurvature: opts.earthCurvature === true,
        band: opts.curvatureBand ?? "optics",
        sampleStepM: num(opts.sampleStepM, 2),
      },
    );
    let blockedBy = null;
    if (!res.visible) blockedBy = classifyBlock(res.blockingPoint, opts.earthCurvature === true);
    let horizonBlocked = false;
    if (opts.earthCurvature === true) {
      const hd = computeHorizonDistanceM(makeElevationFn(opts, S)(ap.x, ap.y) + eyeM, makeElevationFn(opts, S)(tp.x, tp.y) + tgtH, opts.curvatureBand ?? "optics");
      const hdm = isNum(hd) ? hd : (hd && isNum(hd.horizonDistanceM) ? hd.horizonDistanceM : null);
      if (hdm !== null && res.distanceM > hdm) horizonBlocked = true;
    }
    const visible = res.visible && !horizonBlocked;
    if (!visible && !blockedBy) blockedBy = "horizon";
    los = {
      checked: true,
      visible,
      source: "skyline",
      blockedBy,
      blockedByRu: blockedBy ? LOS_BLOCK_LABELS_RU[blockedBy] : null,
      clearanceM: res.clearanceM,
      blockingPoint: res.blockingPoint ? { x: res.blockingPoint.x, y: res.blockingPoint.y, distanceM: res.blockingPoint.distanceM } : null,
    };
  } else {
    los = { checked: false, visible: null, source: indirect ? "indirect_fire" : "not_checked", blockedBy: null };
  }
  if (los.checked && los.visible === false) {
    const why = los.blockedBy === "skyline" ? "линией горизонта (лес/застройка)"
      : los.blockedBy === "horizon" ? "радиогоризонтом"
        : los.blockedBy === "obstacle" ? "препятствием" : "рельефом";
    hardBlocks.push(block("no_los", "hard", "Нет прямой видимости: луч перекрыт " + why, { blockedBy: los.blockedBy }));
  }

  // --- боекомплект
  const ammo = ammoOf(A, weapon);
  if (ammo !== null && ammo <= 0) hardBlocks.push(block("no_ammo", "hard", "Нет боекомплекта: стрелять нечем", { ammo }));

  // --- перезарядка
  const rl = reloadInfo(A, weapon);
  if (rl) hardBlocks.push(block("reloading", "hard", "Оружие на перезарядке (" + rl + "): огонь невозможен до её завершения"));

  // --- вооружение выведено из строя
  const wd = weaponDestroyedInfo(A, weapon);
  if (wd) hardBlocks.push(block("weapon_destroyed", "hard", wd === "destroyed" ? "Вооружение уничтожено: огонь невозможен" : "Вооружение выведено из строя: огонь невозможен"));
  if (A.destroyed === true || A.damageState?.destroyed === true) hardBlocks.push(block("attacker_destroyed", "hard", "Подразделение уничтожено: огонь невозможен"));

  // --- ROE
  const roe = roeOf(A, S, opts);
  if (roe === "weapons_hold") {
    softBlocks.push(block("roe_weapons_hold", "soft", "ROE «" + (ROE_MODES.weapons_hold?.labelRu ?? "Держать огонь") + "» (держать огонь): огонь только по прямому приказу командира"));
  } else if (roe === "weapons_tight" && isUnidentifiedTarget(Tg)) {
    softBlocks.push(block("roe_weapons_tight_unidentified", "soft", "ROE «" + (ROE_MODES.weapons_tight?.labelRu ?? "Огонь по опознанным") + "»: цель не опознана как противник"));
  } else if (roe && doctrineOf(A, S, opts)) {
    try {
      const r = canEngageByRoe(doctrineOf(A, S, opts), Tg, { shooterSide: sideOf(A) });
      if (r && r.allowed === false && r.contactStatus !== "confirmed_friendly") {
        softBlocks.push(block("roe_doctrine", "soft", "ROE: " + (r.reasonRu ?? "огонь ограничен правилами открытия огня")));
      }
    } catch { /* доктрина без ROE — пропускаем */ }
  }

  // --- WRA
  const wraExplicit = opts.wraBlocked === true || A.wraBlocked === true || weapon.wraBlocked === true;
  const tClass = targetClassOf(Tg, opts);
  let wraChecked = false;
  if (wraExplicit) {
    softBlocks.push(block("wra_blocked", "soft", "Запрет WRA: " + (opts.wraReasonRu ?? "применение этого боеприпаса по данной цели ограничено правилами расхода")));
    wraChecked = true;
  } else {
    const doctrine = doctrineOf(A, S, opts);
    if (wType && tClass && distanceM !== null) {
      try {
        const w = evaluateWra(doctrine ?? {}, wType, tClass, Math.max(0, distanceM), {});
        wraChecked = true;
        const rangeOnly = w.allowed === false && /дальн|дистанц/i.test(w.reasonRu ?? "") && !/запрещ|не разреш/i.test(w.reasonRu ?? "");
        if (w.allowed === false && !rangeOnly && !/боекомплект/i.test(w.reasonRu ?? "")) {
          softBlocks.push(block("wra_restricted", "soft", "Запрет WRA: " + (w.reasonRu ?? "боеприпас не разрешён по данной цели"), { weaponType: wType, targetClass: tClass }));
        } else if (w.allowed === false && rangeOnly && w.effectiveMaxRangeM < (maxRangeM ?? Infinity)) {
          softBlocks.push(block("wra_range_limit", "soft", "Ограничение WRA по дальности: " + (w.reasonRu ?? ""), { weaponType: wType, targetClass: tClass }));
        }
      } catch { /* неизвестный класс/оружие — ниже эвристика */ }
    }
    if (!wraChecked && wType === "atgm" && tClass && ["truck_soft", "infantry_cover"].includes(tClass)) {
      softBlocks.push(block("wra_restricted", "soft", "Запрет WRA: не тратить ПТУР по малоценной цели (" + (tClass === "truck_soft" ? "небронированный грузовик" : "пехота") + ")", { weaponType: wType, targetClass: tClass }));
    }
  }

  // --- EMCON
  const em = emconStateOf(A, S, opts);
  if (em.active) {
    const needs = weaponNeedsEmission(A, weapon, wType, opts);
    if (needs !== false) {
      softBlocks.push(block("emcon_active", "soft", "Активный EMCON (" + (em.mode === "receive_only" ? "только приём" : "радиомолчание") + "): огонь средствами с активным излучением ограничен", { emconMode: em.mode }));
    }
  }

  const manual = opts.manualOverride === true;
  const canFire = hardBlocks.length === 0 && (softBlocks.length === 0 || manual);
  const allowManualOverride = hardBlocks.length === 0 && softBlocks.length > 0;
  const manualOverrideApplied = manual && allowManualOverride;
  let summaryRu;
  if (hardBlocks.length) {
    summaryRu = "Огонь невозможен: " + hardBlocks.map((b) => b.reasonRu).join("; ")
      + (softBlocks.length ? ". Дополнительно доктринальные ограничения: " + softBlocks.map((b) => b.reasonRu).join("; ") : "");
  } else if (softBlocks.length && !manual) {
    summaryRu = "Огонь ограничен доктриной: " + softBlocks.map((b) => b.reasonRu).join("; ") + ". Доступно ручное подтверждение «Всё равно выстрелить»";
  } else if (softBlocks.length && manual) {
    summaryRu = "Огонь разрешён ручным подтверждением «Всё равно выстрелить» вопреки ограничениям: " + softBlocks.map((b) => b.reasonRu).join("; ");
  } else {
    summaryRu = "Огонь разрешён: физических и доктринальных запретов нет";
  }

  return {
    attackerId: A.id ?? null,
    targetId: Tg.id ?? null,
    weaponType: wType,
    targetClass: tClass,
    distanceM: distanceM === null ? null : r2(distanceM),
    maxRangeM,
    minRangeM,
    los,
    hardBlocks,
    softBlocks,
    canFire,
    allowManualOverride,
    manualOverrideApplied,
    overrideButtonLabelRu: allowManualOverride ? "Всё равно выстрелить" : null,
    summaryRu,
    logEntries: [summaryRu],
  };
}

export default {
  TACTICAL_OVERLAYS_CONTRACT_VERSION,
  toOverlayPoint,
  describeOverlayPoint,
  LOS_TARGET_HEIGHT_PRESETS,
  computeLosField,
  HYPSOMETRIC_PALETTE,
  computeElevationColorGrid,
  inspectMapPoint,
  buildOobHotspotView,
  evaluateFireOrderAllocation,
};
