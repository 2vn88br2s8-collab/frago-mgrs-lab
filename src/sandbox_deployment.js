// src/sandbox_deployment.js — Полигон: фаза развёртывания до хода 1.
// Шаблоны строи по эшелонам (батальон, рота, взвод), зоны развёртывания сторон,
// проверка ручного перемещения и представление развёртывания для одной стороны без данных противника.
// Чистый детерминированный модуль без DOM. Числа — из data/sandbox_deployment.json.

import {
  describePosition,
  offsetMeters,
  distanceMeters,
  azimuthDeg,
  mgrsToLatLon,
  latLonToUtm,
  utmToLatLon,
  utmZoneFor,
  resolveHemisphere,
} from "./mgrs.js";
import { DeterministicRng, hashSeed } from "./rng.js";
import DEPLOY_DATA from "../data/sandbox_deployment.json" with { type: "json" };
import OVT from "../data/ovt_combat_profiles.json" with { type: "json" };
import { computeLineOfSight } from "./physical_los.js";
import { elevationAt } from "./terrain_dem.js";
import PLACES_DATA from "../data/sandbox_places.json" with { type: "json" };
import { normalizeLatLonBbox, localTerrainDatasetsForBbox, defaultLocalTerrainDataset } from "./local_terrain_data.js";
import STRUCTURES_DATA from "../data/sandbox_structures.json" with { type: "json" };
import THEATER_DATA from "../data/theater_regions_soil.json" with { type: "json" };

function lookupStructure(id, setup) {
  const b = STRUCTURES_DATA.structures.find((s) => s.id === id);
  if (b) return b;
  const raw = setup?.customStructures;
  const list = Array.isArray(raw) ? raw : (raw && typeof raw === "object" ? Object.values(raw) : []);
  const c = list.find((s) => s && s.id === id);
  if (!c) throw new RangeError("Неизвестная структура: " + id);
  return c;
}

export const SANDBOX_DEPLOYMENT_SCHEMA = "frago-sandbox-deployment-v1";
export const DEPLOYMENT_LEVELS = Object.freeze(["battalion", "company", "platoon"]);
const SIDES = Object.freeze(["zsu", "rf"]);

const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));
const r6 = (v) => Math.round(v * 1e6) / 1e6;
const r1 = (v) => Math.round(v * 10) / 10;
const norm = (d) => ((d % 360) + 360) % 360;
function bearingOffsetMeters(anchor, bearingDeg, distM) {
  const rad = (norm(bearingDeg) * Math.PI) / 180;
  return offsetMeters(anchor, Math.sin(rad) * distM, Math.cos(rad) * distM);
}
const other = (s) => (s === "zsu" ? "rf" : "zsu");

export const SANDBOX_DEPLOYMENT_DATA = Object.freeze(clone(DEPLOY_DATA));

export function defaultDistanceFromContactAxisM() {
  return DEPLOY_DATA.start.distanceFromContactAxisM;
}

export function listDeploymentTemplates(level = null) {
  if (level) return clone(DEPLOY_DATA.templates[level] || []);
  return clone(DEPLOY_DATA.templates);
}

export function postureOfTask(taskType) {
  return taskType === "attack" ? "offense" : "defense";
}

function templateDef(level, id) {
  return (DEPLOY_DATA.templates[level] || []).find((t) => t.id === id) || null;
}

/** Шаблоны стороны: заданные в setup.deployment[side].templates, иначе по её задаче (оборона/наступление). */
export function resolveSideTemplates(setup, side) {
  const posture = postureOfTask(setup?.sides?.[side]?.task?.type);
  const byPosture = DEPLOY_DATA.postureTemplates[posture];
  const chosen = setup?.deployment?.[side]?.templates || {};
  const byCompanyRaw = setup?.deployment?.[side]?.companyTemplates || {};
  const byCompany = {};
  for (const [cid, tid] of Object.entries(byCompanyRaw)) {
    if (templateDef("company", tid)) byCompany[cid] = tid;
  }
  const out = { posture, source: {}, ...(Object.keys(byCompany).length ? { byCompany } : {}) };
  for (const lvl of DEPLOYMENT_LEVELS) {
    if (chosen[lvl] && templateDef(lvl, chosen[lvl])) {
      out[lvl] = chosen[lvl];
      out.source[lvl] = "setup";
    } else {
      out[lvl] = byPosture[lvl];
      out.source[lvl] = "posture";
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Ось соприкосновения (полилиния), офсет-полосы и живая валидация для UI
// ---------------------------------------------------------------------------

const DEGENERATE_SEGMENT_M = 10;
const MITER_LIMIT = 1.35;
const ARC_STEP_RAD = Math.PI / 8;

const DATASET_COVERAGE = new Map();

function coverageOfDataset(ds) {
  if (!ds) return null;
  if (DATASET_COVERAGE.has(ds)) return DATASET_COVERAGE.get(ds);
  const extent = normalizeLatLonBbox(ds.extent);
  let zone = ds.grid?.zone;
  let hemisphere = ds.grid?.hemisphere;
  if ((!Number.isFinite(zone) || !hemisphere) && extent) {
    const lat = (extent.latMin + extent.latMax) / 2;
    zone = Number.isFinite(zone) ? zone : utmZoneFor(lat, (extent.lonMin + extent.lonMax) / 2);
    hemisphere = hemisphere === "N" || hemisphere === "S" ? hemisphere : resolveHemisphere(hemisphere ? { hemisphere, lat } : { lat });
  }
  let minE = Infinity, maxE = -Infinity, minN = Infinity, maxN = -Infinity;
  const add = (e, n) => {
    if (!Number.isFinite(e) || !Number.isFinite(n)) return;
    if (e < minE) minE = e;
    if (e > maxE) maxE = e;
    if (n < minN) minN = n;
    if (n > maxN) maxN = n;
  };
  for (const p of ds.controlPoints || []) add(p.eastingM, p.northingM);
  for (const z of ds.zones || []) {
    for (const v of z.polygon || []) add(v.e ?? v.eastingM, v.n ?? v.northingM);
  }
  let bounds = null;
  if (Number.isFinite(zone) && hemisphere && Number.isFinite(minE) && Number.isFinite(maxE) && Number.isFinite(minN) && Number.isFinite(maxN)) {
    const sw = utmToLatLon(zone, hemisphere, minE, minN);
    const ne = utmToLatLon(zone, hemisphere, maxE, maxN);
    bounds = Object.freeze({
      utmZone: zone,
      hemisphere,
      minE: r1(minE),
      maxE: r1(maxE),
      minN: r1(minN),
      maxN: r1(maxN),
      minLat: r6(sw.lat),
      maxLat: r6(ne.lat),
      minLon: r6(sw.lon),
      maxLon: r6(ne.lon),
    });
  } else if (extent) {
    bounds = Object.freeze({ ...extent });
  }
  DATASET_COVERAGE.set(ds, bounds);
  return bounds;
}

// Совместимость с UI: границы выводятся из набора реестра по умолчанию.
// Для выбора рельефа боя этот экспорт не используется: набор выбирается по bbox.
export const DEFAULT_TERRAIN_COVERAGE_BOUNDS = coverageOfDataset(defaultLocalTerrainDataset())
  ?? Object.freeze({ ...PLACES_DATA.terrainCoverageBounds });

function terrainBboxOfPoints(points) {
  let latMin = Infinity, latMax = -Infinity, lonMin = Infinity, lonMax = -Infinity;
  for (const p of points || []) {
    if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) continue;
    latMin = Math.min(latMin, p.lat);
    latMax = Math.max(latMax, p.lat);
    lonMin = Math.min(lonMin, p.lon);
    lonMax = Math.max(lonMax, p.lon);
  }
  return Number.isFinite(latMin) ? { latMin, latMax, lonMin, lonMax } : null;
}

function inDatasetCoverage(p, ds) {
  const bounds = coverageOfDataset(ds);
  if (!bounds || !p) return false;
  if (Number.isFinite(bounds.utmZone) && bounds.hemisphere
      && resolveHemisphere({ lat: p.lat }) !== bounds.hemisphere) return false;
  return pointInCoverage(p, bounds);
}

function selectLocalDataset(bbox, points) {
  if (!bbox) return { dataset: null, datasets: [], fullyCovered: false };
  const datasets = localTerrainDatasetsForBbox(bbox);
  const pts = points || [
    { lat: bbox.latMin, lon: bbox.lonMin }, { lat: bbox.latMin, lon: bbox.lonMax },
    { lat: bbox.latMax, lon: bbox.lonMin }, { lat: bbox.latMax, lon: bbox.lonMax },
  ];
  const full = datasets.find((ds) => pts.length > 0 && pts.every((p) => inDatasetCoverage(p, ds))) || null;
  return { dataset: full || datasets[0] || null, datasets, fullyCovered: Boolean(full) };
}

function neutralElevationM() {
  return DEPLOY_DATA.reliefRequest.neutralElevationM;
}

function describeTerrainSelection(bbox, selection) {
  const ds = selection.dataset;
  return {
    datasetId: ds ? ds.id : null,
    datasetIds: selection.datasets.map((d) => d.id),
    source: ds ? "local" : "online",
    fullyCovered: selection.fullyCovered,
    onlineRequired: !selection.fullyCovered,
    bbox: bbox ? { ...bbox } : null,
    coverageBounds: ds ? { ...coverageOfDataset(ds) } : null,
    offlineFallback: selection.fullyCovered ? null : { source: "neutral", elevationM: neutralElevationM() },
  };
}

function terrainBboxOfInput(input) {
  if (Array.isArray(input)) return terrainBboxOfPoints(input);
  if (!input || typeof input !== "object") return null;
  if (input.bbox) return normalizeLatLonBbox(input.bbox);
  const direct = normalizeLatLonBbox(input);
  if (direct) return direct;
  if (input.deployment) {
    const request = getSandboxReliefRequest(input);
    if (request) return { ...request.bbox };
  }
  if (Array.isArray(input.units)) {
    const b = terrainBboxOfPoints(input.units.map((u) => u?.position));
    if (b) return b;
  }
  if (input.location?.center) return terrainBboxOfPoints([input.location.center]);
  return terrainBboxOfPoints([input]);
}

/**
 * Выбор локального набора рельефа по bbox района боя.
 * input — bbox, массив точек, сценарий или запрос рельефа.
 * Без подходящего набора: онлайн-рельеф, а без сети — нейтральная плоская местность.
 */
export function resolveSandboxLocalTerrain(input) {
  const bbox = terrainBboxOfInput(input);
  return describeTerrainSelection(bbox, selectLocalDataset(bbox, Array.isArray(input) && input.length ? input : null));
}

function terrainPositionLatLon(p) {
  if (p && typeof p === "object" && Number.isFinite(p.lat) && Number.isFinite(p.lon)) return { lat: p.lat, lon: p.lon };
  try {
    const d = describePosition(p);
    return Number.isFinite(d.lat) && Number.isFinite(d.lon) ? { lat: d.lat, lon: d.lon } : null;
  } catch {
    return null;
  }
}

/**
 * Разобрать точку оси соприкосновения: MGRS-строку, { lat, lon } или { mgrs }.
 * Возвращает { lat, lon, mgrs } или null при ошибке.
 */
export function parseContactAxisPoint(pt) {
  try {
    if (typeof pt === "string") {
      const s = pt.trim();
      if (!s) return null;
      const ll = mgrsToLatLon(s);
      if (!ll || !Number.isFinite(ll.lat) || !Number.isFinite(ll.lon)) return null;
      const d = describePosition(ll);
      return { lat: r6(d.lat), lon: r6(d.lon), mgrs: d.mgrs };
    }
    if (pt && typeof pt === "object") {
      if (Number.isFinite(pt.lat) && Number.isFinite(pt.lon)) {
        if (pt.lat < -80 || pt.lat > 84 || pt.lon < -180 || pt.lon > 180) return null;
        const d = describePosition({ lat: pt.lat, lon: pt.lon });
        return { lat: r6(d.lat), lon: r6(d.lon), mgrs: d.mgrs };
      }
      if (typeof pt.mgrs === "string" && pt.mgrs.trim()) {
        const ll = mgrsToLatLon(pt.mgrs.trim());
        if (!ll || !Number.isFinite(ll.lat) || !Number.isFinite(ll.lon)) return null;
        const d = describePosition(ll);
        return { lat: r6(d.lat), lon: r6(d.lon), mgrs: d.mgrs };
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Нормализовать соответствие сторон к левой/правой стороне направленной полилинии.
 * По умолчанию: слева от направления линии (P0 -> Pn-1) — zsu, справа — rf.
 * Принимает { left, right } или { zsu: "left"|"right", rf: "right"|"left" }.
 */
export function normalizeAxisSides(axisSides) {
  if (axisSides === undefined || axisSides === null) return { left: "zsu", right: "rf" };
  if (typeof axisSides !== "object") return null;
  if (SIDES.includes(axisSides.left) && SIDES.includes(axisSides.right) && axisSides.left !== axisSides.right) {
    return { left: axisSides.left, right: axisSides.right };
  }
  if ((axisSides.zsu === "left" || axisSides.zsu === "right")
    && (axisSides.rf === "left" || axisSides.rf === "right")
    && axisSides.zsu !== axisSides.rf) {
    return axisSides.zsu === "left" ? { left: "zsu", right: "rf" } : { left: "rf", right: "zsu" };
  }
  return null;
}

function pointToGrid(p, refZone) {
  const u = latLonToUtm(p.lat, p.lon, { zone: refZone });
  return { e: u.eastingM, n: u.northingM };
}

function mgrsNumericOk(mgrs) {
  const m = /^\d{1,2}[C-X][A-Z]{2}(\d*)$/.exec(String(mgrs || "").replace(/\s+/g, ""));
  return Boolean(m) && m[1].length % 2 === 0 && m[1].length <= 10;
}

function gridToLatLon(g, refZone, refHemisphere) {
  const ll = utmToLatLon(refZone, refHemisphere, g.e, g.n);
  const d = describePosition(ll);
  let mgrs = d.mgrs;
  if (!mgrsNumericOk(mgrs)) {
    // Ровно на границе 100-км квадрата формат MGRS даёт лишнюю цифру; берём точку на 1 м внутрь квадрата.
    const inward = describePosition(utmToLatLon(refZone, refHemisphere, g.e - 1, g.n - 1));
    mgrs = inward.mgrs;
  }
  return { lat: r6(d.lat), lon: r6(d.lon), mgrs };
}

function vectorBearingDeg(dx, dy) {
  return norm((Math.atan2(dx, dy) * 180) / Math.PI);
}

function segmentsIntersect2D(a1, a2, b1, b2, eps = 1e-6) {
  const dax = a2.e - a1.e, day = a2.n - a1.n;
  const dbx = b2.e - b1.e, dby = b2.n - b1.n;
  const denom = dax * dby - day * dbx;
  const qpx = b1.e - a1.e, qpy = b1.n - a1.n;
  if (Math.abs(denom) < eps) {
    if (Math.abs(qpx * day - qpy * dax) > eps * Math.max(1, Math.hypot(dax, day))) return null;
    const len2 = dax * dax + day * day;
    if (len2 < eps) return null;
    const t0 = ((b1.e - a1.e) * dax + (b1.n - a1.n) * day) / len2;
    const t1 = ((b2.e - a1.e) * dax + (b2.n - a1.n) * day) / len2;
    const lo = Math.max(0, Math.min(t0, t1));
    const hi = Math.min(1, Math.max(t0, t1));
    if (hi < lo - eps) return null;
    const tm = (lo + hi) / 2;
    return { e: a1.e + tm * dax, n: a1.n + tm * day, t: tm, u: 0.5 };
  }
  const t = (qpx * dby - qpy * dbx) / denom;
  const u = (qpx * day - qpy * dax) / denom;
  if (t >= -eps && t <= 1 + eps && u >= -eps && u <= 1 + eps) {
    return { e: a1.e + t * dax, n: a1.n + t * day, t, u };
  }
  return null;
}

function lineLineIntersect2D(a, ta, b, tb) {
  const denom = ta.e * tb.n - ta.n * tb.e;
  if (Math.abs(denom) < 1e-9) return null;
  const dx = b.e - a.e, dy = b.n - a.n;
  const u = (dx * tb.n - dy * tb.e) / denom;
  return { e: a.e + u * ta.e, n: a.n + u * ta.n, u };
}

function distPointSeg2D(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 1e-12 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const qx = ax + t * dx, qy = ay + t * dy;
  return { dist: Math.hypot(px - qx, py - qy), t, qx, qy };
}

function pointInPolygon2D(px, py, poly, tol = 1) {
  if (!poly || poly.length < 3) return false;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[j], b = poly[i];
    if (distPointSeg2D(px, py, a.e, a.n, b.e, b.n).dist <= tol) return true;
    const intersects = (a.n > py) !== (b.n > py)
      && px < ((b.e - a.e) * (py - a.n)) / (b.n - a.n) + a.e;
    if (intersects) inside = !inside;
  }
  return inside;
}

function buildPolylineModel(points) {
  const refZone = utmZoneFor(points[0].lat, points[0].lon);
  const refHemisphere = resolveHemisphere({ lat: points[0].lat });
  const rawGrid = points.map((p) => pointToGrid(p, refZone));
  const rawSegmentLengths = [];
  for (let i = 0; i < rawGrid.length - 1; i++) {
    rawSegmentLengths.push(Math.hypot(rawGrid[i + 1].e - rawGrid[i].e, rawGrid[i + 1].n - rawGrid[i].n));
  }

  const grid = [rawGrid[0]];
  for (let i = 1; i < rawGrid.length; i++) {
    const prev = grid[grid.length - 1];
    if (Math.hypot(rawGrid[i].e - prev.e, rawGrid[i].n - prev.n) >= 0.01) grid.push(rawGrid[i]);
  }
  const segments = [];
  let cum = 0;
  for (let i = 0; i < grid.length - 1; i++) {
    const a = grid[i], b = grid[i + 1];
    const dx = b.e - a.e, dy = b.n - a.n;
    const len = Math.hypot(dx, dy);
    if (len < 0.01) continue;
    const tx = dx / len, ty = dy / len;
    segments.push({
      index: segments.length,
      a,
      b,
      len,
      tx,
      ty,
      bearingDeg: vectorBearingDeg(tx, ty),
      cumStart: cum,
      cumEnd: cum + len,
    });
    cum += len;
  }
  const totalLengthM = cum;
  let midpoint = null;
  if (segments.length) {
    const half = totalLengthM / 2;
    const seg = segments.find((s) => half <= s.cumEnd + 1e-6) || segments[segments.length - 1];
    const t = Math.max(0, Math.min(1, (half - seg.cumStart) / seg.len));
    const me = seg.a.e + t * (seg.b.e - seg.a.e);
    const mn = seg.a.n + t * (seg.b.n - seg.a.n);
    const ll = gridToLatLon({ e: me, n: mn }, refZone, refHemisphere);
    midpoint = { ...ll, e: me, n: mn, axisBearingDeg: r1(seg.bearingDeg), segmentIndex: seg.index };
  }
  return { refZone, refHemisphere, rawGrid, rawSegmentLengths, grid, segments, totalLengthM, midpoint };
}

function removeOffsetSelfIntersections(pts) {
  let out = [];
  for (const p of pts) {
    if (!out.length || Math.hypot(p.e - out[out.length - 1].e, p.n - out[out.length - 1].n) > 0.05) {
      out.push(p);
    }
  }
  let changed = true;
  let guard = 0;
  while (changed && out.length >= 4 && guard++ < 64) {
    changed = false;
    outer: for (let i = 0; i < out.length - 3; i++) {
      for (let j = i + 2; j < out.length - 1; j++) {
        const hit = segmentsIntersect2D(out[i], out[i + 1], out[j], out[j + 1], 1e-4);
        if (hit) {
          out = [...out.slice(0, i + 1), { e: hit.e, n: hit.n }, ...out.slice(j + 1)];
          changed = true;
          break outer;
        }
      }
    }
  }
  return out;
}

/**
 * Построить офсетную полилинию на расстоянии depthM в сторону sideSign (-1 = left, +1 = right)
 * с корректными сопряжениями (miter с ограничением / дуга на внешнем изгибе, подрезка и схлопывание на внутреннем).
 */
function buildOffsetPolyline(model, sideSign, depthM) {
  const segs = model.segments;
  if (!segs.length) return [];
  const offSegs = segs.map((s) => {
    const nx = sideSign * s.ty;
    const ny = sideSign * (-s.tx);
    return {
      a: { e: s.a.e + depthM * nx, n: s.a.n + depthM * ny },
      b: { e: s.b.e + depthM * nx, n: s.b.n + depthM * ny },
      len: s.len,
      tx: s.tx,
      ty: s.ty,
      nx,
      ny,
      uStart: 0,
      uEnd: s.len,
    };
  });

  const joins = [];
  for (let i = 0; i < offSegs.length - 1; i++) {
    const s1 = offSegs[i];
    const s2 = offSegs[i + 1];
    const pivot = segs[i].b;
    const cross = s1.tx * s2.ty - s1.ty * s2.tx;
    const dot = Math.max(-1, Math.min(1, s1.tx * s2.tx + s1.ty * s2.ty));
    if (Math.abs(cross) < 1e-7 && dot > 0) {
      joins.push({ kind: "collinear", pts: [s1.b] });
      continue;
    }
    const isOuter = cross * sideSign > 0;
    if (isOuter) {
      const alpha = Math.atan2(Math.abs(cross), dot);
      const miterRatio = 1 / Math.max(0.01, Math.cos(alpha / 2));
      if (miterRatio <= MITER_LIMIT) {
        const hit = lineLineIntersect2D(s1.a, { e: s1.tx, n: s1.ty }, s2.a, { e: s2.tx, n: s2.ty });
        joins.push({ kind: "outer", pts: hit ? [{ e: hit.e, n: hit.n }] : [s1.b, s2.a] });
      } else {
        const a0 = Math.atan2(s1.ny, s1.nx);
        const steps = Math.max(2, Math.ceil(alpha / ARC_STEP_RAD));
        const arc = [s1.b];
        for (let k = 1; k < steps; k++) {
          const theta = a0 + sideSign * (alpha * k) / steps;
          arc.push({ e: pivot.e + depthM * Math.cos(theta), n: pivot.n + depthM * Math.sin(theta) });
        }
        arc.push(s2.a);
        joins.push({ kind: "outer", pts: arc });
      }
    } else {
      const hit = lineLineIntersect2D(s1.a, { e: s1.tx, n: s1.ty }, s2.a, { e: s2.tx, n: s2.ty });
      if (hit) {
        const u1 = hit.u;
        const u2 = (hit.e - s2.a.e) * s2.tx + (hit.n - s2.a.n) * s2.ty;
        s1.uEnd = Math.min(s1.uEnd, u1);
        s2.uStart = Math.max(s2.uStart, u2);
        joins.push({ kind: "inner", pt: { e: hit.e, n: hit.n } });
      } else {
        joins.push({ kind: "inner", pt: { e: (s1.b.e + s2.a.e) / 2, n: (s1.b.n + s2.a.n) / 2 } });
      }
    }
  }

  const pts = [];
  const pushPt = (p) => {
    if (!pts.length || Math.hypot(p.e - pts[pts.length - 1].e, p.n - pts[pts.length - 1].n) > 0.05) {
      pts.push(p);
    }
  };
  for (let i = 0; i < offSegs.length; i++) {
    const s = offSegs[i];
    if (s.uEnd > s.uStart + 0.05) {
      pushPt({ e: s.a.e + s.uStart * s.tx, n: s.a.n + s.uStart * s.ty });
      pushPt({ e: s.a.e + s.uEnd * s.tx, n: s.a.n + s.uEnd * s.ty });
    }
    if (i < joins.length) {
      const j = joins[i];
      if (j.kind === "outer" || j.kind === "collinear") {
        for (const p of j.pts) pushPt(p);
      } else if (j.pt) {
        pushPt(j.pt);
      }
    }
  }
  return removeOffsetSelfIntersections(pts);
}

function buildStripFromModel(model, sideSign, frontDepthM, rearDepthM) {
  const frontGrid = buildOffsetPolyline(model, sideSign, frontDepthM);
  const rearGrid = buildOffsetPolyline(model, sideSign, rearDepthM);
  const polygonGrid = [...frontGrid, ...rearGrid.slice().reverse()];
  const toGeo = (g) => gridToLatLon(g, model.refZone, model.refHemisphere);
  const frontLine = frontGrid.map(toGeo);
  const rearLine = rearGrid.map(toGeo);
  const corners = [...frontLine, ...rearLine.slice().reverse()];
  return { frontGrid, rearGrid, polygonGrid, frontLine, rearLine, corners };
}

// Простой многоугольник: несоседние рёбра не пересекаются и не касаются.
function deploymentPolygonSimple(poly) {
  const n = poly.length;
  if (n < 3) return false;
  const cross = (a, b, c) => (b.e - a.e) * (c.n - a.n) - (b.n - a.n) * (c.e - a.e);
  const on = (a, b, c) => Math.abs(cross(a, b, c)) <= 1e-5 * Math.max(1, Math.hypot(b.e - a.e, b.n - a.n))
    && c.e >= Math.min(a.e, b.e) - 1e-6 && c.e <= Math.max(a.e, b.e) + 1e-6
    && c.n >= Math.min(a.n, b.n) - 1e-6 && c.n <= Math.max(a.n, b.n) + 1e-6;
  let area = 0;
  for (let i = 0; i < n; i++) {
    const a = poly[i], b = poly[(i + 1) % n], c = poly[(i + 2) % n];
    if (Math.hypot(b.e - a.e, b.n - a.n) < 1e-6) return false;
    // Соседние рёбра не должны возвращаться одно по другому.
    if (on(a, b, c) || on(b, c, a)) return false;
    area += a.e * b.n - b.e * a.n;
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const d = poly[j], e = poly[(j + 1) % n];
      const o1 = cross(a, b, d), o2 = cross(a, b, e), o3 = cross(d, e, a), o4 = cross(d, e, b);
      if ((((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0)))
          || on(a, b, d) || on(a, b, e) || on(d, e, a) || on(d, e, b)) return false;
    }
  }
  return Math.abs(area) > 1e-3;
}

/**
 * Трапециевидная полоса: передний край следует оси, тыльный — прямой отрезок длиной rearBaseFactor × длина переднего края.
 * Тыльный край перпендикулярен нормали в середине оси по дуге.
 * При самопересечении validateContactAxis выдаёт zone_self_intersection;
 * запасной простой полигон — детерминированная выпуклая оболочка обоих краёв.
 */
function trapezoidZoneGrid(frontGrid, center, tangent, normal, frontDepthM, rearDepthM, refZone, refHemisphere, preservedFront = null) {
  const toGeo = (g) => gridToLatLon(g, refZone, refHemisphere);
  const frontLine = preservedFront || frontGrid.map(toGeo);
  const measured = frontLine.map((p) => pointToGrid(p, refZone));
  let frontLength = 0;
  for (let i = 1; i < frontLine.length; i++) {
    frontLength += distanceMeters(frontLine[i - 1], frontLine[i]);
  }
  const rearWidth = DEPLOY_DATA.zone.rearBaseFactor * frontLength;
  const rearCenter = { e: center.e + normal.e * rearDepthM, n: center.n + normal.n * rearDepthM };
  const makeRear = (width) => [
    { e: rearCenter.e - tangent.e * width / 2, n: rearCenter.n - tangent.n * width / 2 },
    { e: rearCenter.e + tangent.e * width / 2, n: rearCenter.n + tangent.n * width / 2 },
  ];
  let rearGrid = makeRear(rearWidth);
  // Длина основания на местности равна удвоенной длине переднего края.
  const actual = distanceMeters(toGeo(rearGrid[0]), toGeo(rearGrid[1]));
  if (actual > 0) rearGrid = makeRear(rearWidth * rearWidth / actual);
  const rearLine = rearGrid.map(toGeo);
  let polygonGrid = [...measured, ...rearGrid.slice().reverse()];
  let corners = [...frontLine, ...rearLine.slice().reverse()];
  const fallback = !deploymentPolygonSimple(polygonGrid);
  if (fallback) {
    const unique = [];
    const byKey = new Map();
    for (const pt of [...frontLine, ...rearLine]) {
      const g = pointToGrid(pt, refZone);
      byKey.set(g.e + "," + g.n, pt);
      unique.push(g);
    }
    polygonGrid = convexHull2D(unique);
    corners = polygonGrid.map((g) => byKey.get(g.e + "," + g.n));
  }
  const frontCenter = { e: center.e + normal.e * frontDepthM, n: center.n + normal.n * frontDepthM };
  return { frontGrid, rearGrid, polygonGrid, frontLine, rearLine, corners, fallback, refZone, refHemisphere, frontCenter, rearCenter };
}

function buildTrapezoidFromModel(model, sideSign, frontDepthM, rearDepthM) {
  const frontGrid = buildOffsetPolyline(model, sideSign, frontDepthM);
  const seg = model.segments[model.midpoint.segmentIndex];
  const mid = { e: model.midpoint.e, n: model.midpoint.n };
  const normal = { e: sideSign * seg.ty, n: -sideSign * seg.tx };
  // Глубина 15 км на местности от точки переднего края по нормали.
  const front = gridToLatLon({ e: mid.e + normal.e * frontDepthM, n: mid.n + normal.n * frontDepthM }, model.refZone, model.refHemisphere);
  const rearDepth = frontDepthM + (rearDepthM - frontDepthM);
  const rear = gridToLatLon({ e: mid.e + normal.e * rearDepth, n: mid.n + normal.n * rearDepth }, model.refZone, model.refHemisphere);
  const groundDepth = distanceMeters(front, rear);
  const adjustedRear = groundDepth > 0
    ? frontDepthM + (rearDepthM - frontDepthM) * (rearDepthM - frontDepthM) / groundDepth
    : rearDepthM;
  return trapezoidZoneGrid(
    frontGrid, mid, { e: seg.tx, n: seg.ty }, normal,
    frontDepthM, adjustedRear, model.refZone, model.refHemisphere,
  );
}

function buildDefaultTrapezoid(frame, frontDepthM, rearDepthM) {
  const w = DEPLOY_DATA.zone.halfWidthM;
  const refZone = utmZoneFor(frame.center.lat, frame.center.lon);
  const refHemisphere = resolveHemisphere({ lat: frame.center.lat });
  const frontLine = [toLatLon(frame, -w, frontDepthM), toLatLon(frame, w, frontDepthM)];
  const frontGrid = frontLine.map((p) => pointToGrid(p, refZone));
  const frontMid = bearingOffsetMeters(frame.center, frame.rearBearingDeg, frontDepthM);
  const rearMid = bearingOffsetMeters(frontMid, frame.rearBearingDeg, rearDepthM - frontDepthM);
  const rearLeft = bearingOffsetMeters(rearMid, frame.axisBearingDeg + 180, 100);
  const rearRight = bearingOffsetMeters(rearMid, frame.axisBearingDeg, 100);
  const f = pointToGrid(frontMid, refZone);
  const b = pointToGrid(rearMid, refZone);
  const l = pointToGrid(rearLeft, refZone);
  const rr = pointToGrid(rearRight, refZone);
  const dl = Math.hypot(b.e - f.e, b.n - f.n) || 1;
  const normal = { e: (b.e - f.e) / dl, n: (b.n - f.n) / dl };
  const tl = Math.hypot(rr.e - l.e, rr.n - l.n) || 1;
  const tangent = { e: (rr.e - l.e) / tl, n: (rr.n - l.n) / tl };
  return trapezoidZoneGrid(frontGrid, f, tangent, normal, 0, dl, refZone, refHemisphere, frontLine);
}

function axisLengthError(lengthM) {
  const limit = DEPLOY_DATA.zone.maxAxisLengthM;
  // Допуск только на погрешность вычислений; 10 км включительно допустимы.
  if (lengthM <= limit + 1e-6) return null;
  return { code: "axis_too_long", valueM: r1(lengthM), limitM: limit, reasonRu: "Линия фронта длиннее 10 км" };
}

/** Запретить подтверждение развёртывания, если линия фронта длиннее допустимой. */
export function assertDeploymentAxisLength(scenario, setup = scenario?.setup) {
  const axes = [scenario?.location?.contactAxis, scenario?.setup?.contactAxis, setup?.contactAxis];
  let custom = false;
  for (const raw of axes) {
    if (!Array.isArray(raw) || raw.length < 2) continue;
    custom = true;
    const pts = raw.map(parseContactAxisPoint);
    if (pts.some((p) => !p)) continue;
    const err = axisLengthError(buildPolylineModel(pts).totalLengthM);
    if (err) {
      const e = new RangeError(err.reasonRu);
      e.code = err.code;
      e.reasonRu = err.reasonRu;
      throw e;
    }
  }
  if (!custom) {
    const err = axisLengthError(2 * DEPLOY_DATA.zone.halfWidthM);
    if (err) {
      const e = new RangeError(err.reasonRu);
      e.code = err.code;
      throw e;
    }
  }
}

function sampleOffsetPolylineAt(gridPts, sideSign, acrossM, centerRefLengthM, refZone, refHemisphere) {
  if (!gridPts.length) return null;
  if (gridPts.length === 1) {
    const ll = gridToLatLon(gridPts[0], refZone, refHemisphere);
    return { ...ll, facingBearingDeg: 0, rearBearingDeg: 180 };
  }
  const cum = [0];
  for (let i = 0; i < gridPts.length - 1; i++) {
    cum.push(cum[i] + Math.hypot(gridPts[i + 1].e - gridPts[i].e, gridPts[i + 1].n - gridPts[i].n));
  }
  const totalLen = cum[cum.length - 1];
  const scale = totalLen < centerRefLengthM && centerRefLengthM > 0 ? totalLen / centerRefLengthM : 1;
  const s = Math.max(0, Math.min(totalLen, totalLen / 2 + acrossM * scale));
  let idx = 0;
  while (idx < gridPts.length - 2 && cum[idx + 1] < s) idx++;
  const segLen = Math.max(1e-6, cum[idx + 1] - cum[idx]);
  const t = Math.max(0, Math.min(1, (s - cum[idx]) / segLen));
  const a = gridPts[idx], b = gridPts[idx + 1];
  const e = a.e + t * (b.e - a.e);
  const n = a.n + t * (b.n - a.n);
  const segBearing = vectorBearingDeg(b.e - a.e, b.n - a.n);
  const rearBearingDeg = norm(segBearing + sideSign * 90);
  const facingBearingDeg = norm(rearBearingDeg + 180);
  const ll = gridToLatLon({ e, n }, refZone, refHemisphere);
  return { ...ll, facingBearingDeg: r1(facingBearingDeg), rearBearingDeg: r1(rearBearingDeg) };
}

function pointInCoverage(p, bounds) {
  if (!bounds) return true;
  if (Number.isFinite(bounds.utmZone) && Number.isFinite(bounds.minE) && Number.isFinite(bounds.maxE) && Number.isFinite(bounds.minN) && Number.isFinite(bounds.maxN)) {
    const u = latLonToUtm(p.lat, p.lon, { zone: bounds.utmZone });
    return u.eastingM >= bounds.minE && u.eastingM <= bounds.maxE && u.northingM >= bounds.minN && u.northingM <= bounds.maxN;
  }
  if (Number.isFinite(bounds.latMin) && Number.isFinite(bounds.latMax) && Number.isFinite(bounds.lonMin) && Number.isFinite(bounds.lonMax)) {
    return p.lat >= bounds.latMin && p.lat <= bounds.latMax && p.lon >= bounds.lonMin && p.lon <= bounds.lonMax;
  }
  if (Number.isFinite(bounds.minLat) && Number.isFinite(bounds.maxLat) && Number.isFinite(bounds.minLon) && Number.isFinite(bounds.maxLon)) {
    return p.lat >= bounds.minLat && p.lat <= bounds.maxLat && p.lon >= bounds.minLon && p.lon <= bounds.maxLon;
  }
  return true;
}

const THEATER_COVERAGE_BOUNDS = Object.freeze({
  latMin: THEATER_DATA.theaterBounds.latMin,
  latMax: THEATER_DATA.theaterBounds.latMax,
  lonMin: THEATER_DATA.theaterBounds.lonMin,
  lonMax: THEATER_DATA.theaterBounds.lonMax,
});

function reliefInfoForZone(side, points) {
  const selection = selectLocalDataset(terrainBboxOfPoints(points), points);
  if (selection.fullyCovered) return null;
  return {
    code: "relief_online_required",
    level: "info",
    side,
    reasonRu: "Рельеф для полосы стороны «" + STRUCTURES_DATA.sideProfiles[side].labelRu + "» будет подгружен онлайн.",
  };
}

/**
 * Чистая быстрая валидация оси соприкосновения для UI во время рисования (без LOS и семплинга рельефа).
 * Возвращает геометрию полос обеих сторон и предупреждения (reasonRu + code).
 */
export function validateContactAxis(contactAxis, opts = {}) {
  const errors = [];
  const warnings = [];
  const infos = [];
  let coverageBounds = opts.coverageBounds || THEATER_COVERAGE_BOUNDS;
  const depthM = Number.isFinite(opts.depthM) && opts.depthM > 0 ? opts.depthM : DEPLOY_DATA.zone.depthM;
  const minLengthM = Number.isFinite(opts.minLengthM) && opts.minLengthM >= 0 ? opts.minLengthM : DEPLOY_DATA.norms.battalion.frontageMaxM;
  const axisSides = normalizeAxisSides(opts.axisSides);
  if (!axisSides) {
    errors.push({ code: "invalid_axis_sides", reasonRu: "Некорректное соответствие сторон оси (ожидаются противоположные left/right для zsu и rf)." });
  }
  const distFor = (side) => {
    const d = opts.distanceFromContactAxisM;
    if (Number.isFinite(d)) return d;
    if (d && typeof d === "object" && Number.isFinite(d[side])) return d[side];
    return defaultDistanceFromContactAxisM();
  };

  const failOut = () => ({
    ok: false,
    errors,
    warnings,
    infos,
    points: [],
    lengthM: 0,
    midpoint: null,
    axisSides: axisSides || { left: "zsu", right: "rf" },
    zones: { zsu: null, rf: null },
    coverageBounds,
  });

  if (!Array.isArray(contactAxis)) {
    errors.push({ code: "axis_not_array", reasonRu: "Ось соприкосновения должна быть массивом точек." });
    return failOut();
  }
  if (contactAxis.length < 2) {
    errors.push({ code: "axis_too_few_points", reasonRu: "Ось соприкосновения должна содержать не менее 2 точек." });
    return failOut();
  }

  const points = [];
  for (let i = 0; i < contactAxis.length; i++) {
    const parsed = parseContactAxisPoint(contactAxis[i]);
    if (!parsed) {
      errors.push({ code: "invalid_point", index: i, reasonRu: "Некорректная точка оси #" + (i + 1) + ": ожидается строка MGRS или { lat, lon }." });
    } else {
      points.push(parsed);
    }
  }
  if (errors.length) return failOut();

  if (opts.coverageBounds === DEFAULT_TERRAIN_COVERAGE_BOUNDS) {
    // UI передаёт совместимый экспорт: границы выбираются по bbox самой оси.
    const selected = localTerrainDatasetsForBbox(terrainBboxOfPoints(points))[0] || null;
    if (!selected) coverageBounds = THEATER_COVERAGE_BOUNDS;
    else if (selected !== defaultLocalTerrainDataset()) coverageBounds = coverageOfDataset(selected);
  }

  const model = buildPolylineModel(points);
  if (model.totalLengthM < 1 || !model.segments.length) {
    errors.push({ code: "axis_zero_length", reasonRu: "Ось соприкосновения имеет нулевую длину (все точки совпадают)." });
    return failOut();
  }

  for (let i = 0; i < model.rawSegmentLengths.length; i++) {
    const segLen = model.rawSegmentLengths[i];
    if (segLen < DEGENERATE_SEGMENT_M) {
      warnings.push({
        code: "degenerate_segment",
        segments: [i, i + 1],
        valueM: r1(segLen),
        limitM: DEGENERATE_SEGMENT_M,
        reasonRu: "Вырожденный сегмент оси между точками " + (i + 1) + " и " + (i + 2) + " (" + r1(segLen) + " м < " + DEGENERATE_SEGMENT_M + " м).",
      });
    }
  }

  for (let i = 0; i < model.segments.length; i++) {
    for (let j = i + 2; j < model.segments.length; j++) {
      const hit = segmentsIntersect2D(model.segments[i].a, model.segments[i].b, model.segments[j].a, model.segments[j].b);
      if (hit) {
        warnings.push({
          code: "self_intersection",
          segments: [i, j],
          reasonRu: "Ось соприкосновения самопересекается (сегменты " + (i + 1) + " и " + (j + 1) + ").",
        });
      }
    }
  }

  if (model.totalLengthM < minLengthM - 1) {
    warnings.push({
      code: "axis_too_short",
      valueM: r1(model.totalLengthM),
      limitM: minLengthM,
      reasonRu: "Длина оси соприкосновения " + Math.round(model.totalLengthM) + " м меньше нормы фронта батальона (" + minLengthM + " м).",
    });
  }

  const tooLong = axisLengthError(model.totalLengthM);
  if (tooLong) errors.push(tooLong);

  const zones = {};
  for (const side of SIDES) {
    const deploySide = axisSides.left === side ? "left" : "right";
    const sideSign = deploySide === "right" ? 1 : -1;
    const d0 = distFor(side);
    const d1 = d0 + depthM;
    const strip = buildTrapezoidFromModel(model, sideSign, d0, d1);
    const rearBearingDeg = r1(norm(model.midpoint.axisBearingDeg + sideSign * 90));
    zones[side] = {
      side,
      deploySide,
      frontDepthM: d0,
      rearDepthM: d1,
      halfWidthM: r1(model.totalLengthM / 2),
      rearBearingDeg,
      corners: strip.corners,
      polygon: strip.corners,
      frontLine: strip.frontLine,
      rearLine: strip.rearLine,
    };
    if (strip.fallback) {
      warnings.push({
        code: "zone_self_intersection",
        side,
        reasonRu: "Граница полосы развёртывания стороны «" + STRUCTURES_DATA.sideProfiles[side].labelRu + "» пересекает сама себя; использована выпуклая оболочка переднего и тыльного краёв.",
      });
    }
    const outOfBounds = strip.corners.some((p) => !pointInCoverage(p, coverageBounds));
    if (outOfBounds) {
      warnings.push({
        code: "strip_out_of_coverage",
        side,
        reasonRu: "Полоса развёртывания стороны «" + STRUCTURES_DATA.sideProfiles[side].labelRu + "» выходит за границы театра боевых действий.",
      });
    }
  }

  for (const side of SIDES) {
    const info = reliefInfoForZone(side, zones[side].polygon);
    if (info) infos.push(info);
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    infos,
    points,
    lengthM: r1(model.totalLengthM),
    midpoint: {
      lat: model.midpoint.lat,
      lon: model.midpoint.lon,
      mgrs: model.midpoint.mgrs,
      axisBearingDeg: model.midpoint.axisBearingDeg,
    },
    axisSides,
    zones,
    coverageBounds,
  };
}

// ---------------------------------------------------------------------------
// Опорные пункты (ВОП / РОП) по фактическим позициям развёртывания
// ---------------------------------------------------------------------------

function convexHull2D(points) {
  if (points.length <= 1) return points.slice();
  const pts = points.slice().sort((a, b) => (a.e !== b.e ? a.e - b.e : a.n - b.n));
  const cross = (o, a, b) => (a.e - o.e) * (b.n - o.n) - (a.n - o.n) * (b.e - o.e);
  const lower = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/** Расширить выпуклую оболочку набора точек в метрах на запас marginM (выпуклый многоугольник). */
function bufferedEnvelope2D(gridPoints, marginM) {
  const hull = convexHull2D(gridPoints);
  if (!hull.length) return [];
  if (hull.length === 1) {
    const c = hull[0];
    const poly = [];
    for (let k = 0; k < 8; k++) {
      const th = (k * Math.PI) / 4;
      poly.push({ e: c.e + marginM * Math.cos(th), n: c.n + marginM * Math.sin(th) });
    }
    return poly;
  }
  if (hull.length === 2) {
    const a = hull[0], b = hull[1];
    const dx = b.e - a.e, dy = b.n - a.n;
    const len = Math.max(1e-6, Math.hypot(dx, dy));
    const tx = dx / len, ty = dy / len;
    const nx = -ty, ny = tx;
    return [
      { e: a.e - marginM * tx - marginM * nx, n: a.n - marginM * ty - marginM * ny },
      { e: b.e + marginM * tx - marginM * nx, n: b.n + marginM * ty - marginM * ny },
      { e: b.e + marginM * tx + marginM * nx, n: b.n + marginM * ty + marginM * ny },
      { e: a.e - marginM * tx + marginM * nx, n: a.n - marginM * ty + marginM * ny },
    ];
  }
  // Для выпуклого многоугольника (CCW): смещаем каждое ребро наружу и пересекаем соседние прямые с ограничением фаски
  const out = [];
  const n = hull.length;
  for (let i = 0; i < n; i++) {
    const prev = hull[(i - 1 + n) % n];
    const curr = hull[i];
    const next = hull[(i + 1) % n];
    const d1x = curr.e - prev.e, d1y = curr.n - prev.n;
    const l1 = Math.max(1e-6, Math.hypot(d1x, d1y));
    const t1x = d1x / l1, t1y = d1y / l1;
    const n1x = t1y, n1y = -t1x; // внешняя нормаль для CCW
    const d2x = next.e - curr.e, d2y = next.n - curr.n;
    const l2 = Math.max(1e-6, Math.hypot(d2x, d2y));
    const t2x = d2x / l2, t2y = d2y / l2;
    const n2x = t2y, n2y = -t2x;
    const a1 = { e: curr.e + marginM * n1x, n: curr.n + marginM * n1y };
    const a2 = { e: curr.e + marginM * n2x, n: curr.n + marginM * n2y };
    const hit = lineLineIntersect2D(a1, { e: t1x, n: t1y }, a2, { e: t2x, n: t2y });
    if (hit && Math.hypot(hit.e - curr.e, hit.n - curr.n) <= marginM * 1.6) {
      out.push({ e: hit.e, n: hit.n });
    } else {
      out.push(a1, a2);
    }
  }
  return out;
}

function makeZoneFromGrid(polyGrid, vpGrid, refZone, refHemisphere) {
  const polygon = polyGrid.map((g) => gridToLatLon(g, refZone, refHemisphere));
  let se = 0, sn = 0;
  for (const g of polyGrid) { se += g.e; sn += g.n; }
  const cGrid = { e: se / polyGrid.length, n: sn / polyGrid.length };
  const centre = gridToLatLon(cGrid, refZone, refHemisphere);
  const victoryPoint = vpGrid ? gridToLatLon(vpGrid, refZone, refHemisphere) : clone(centre);
  let maxR = 0;
  for (const g of polyGrid) {
    const d = Math.hypot(g.e - cGrid.e, g.n - cGrid.n);
    if (d > maxR) maxR = d;
  }
  return { polygon, centre, center: centre.mgrs, radiusM: Math.round(maxR), victoryPoint };
}

/**
 * Построить опорные пункты стороны (ВОП взводов и РОП рот с КСП) по фактическим позициям отрядов.
 * Вызывается после commitDeployment (и при сборке сценария как начальное приближение).
 */
export function buildSideStrongpoints(scenario, side) {
  const cfg = DEPLOY_DATA.strongpoints || { platoonMarginM: 120, companyMarginM: 150, cpMarginM: 120 };
  const units = (scenario.units || []).filter((u) => u && u.side === side && u.position && Number.isFinite(u.position.lat));
  if (!units.length) return { strongpoints: [], envelope: null };

  const refZone = utmZoneFor(units[0].position.lat, units[0].position.lon);
  const refHemisphere = resolveHemisphere({ lat: units[0].position.lat });
  const structure = lookupStructure(scenario.setup.sides[side].structureId, scenario.setup);
  const eb = scenario.deployment?.sides?.[side]?.echelonByUnit || {};

  const nodeOf = new Map();
  const parentOf = new Map();
  walkNodes(structure.root, (n, parent) => { nodeOf.set(n.id, n); if (parent) parentOf.set(n.id, parent.id); });
  const ancestorAt = (nodeId, echelons) => {
    let cur = nodeId;
    while (cur) {
      const n = nodeOf.get(cur);
      if (n && echelons.includes(n.echelon)) return cur;
      cur = parentOf.get(cur);
    }
    return null;
  };

  // Группируем боевые отделения по взводам и ротам + находим КСП рот
  const platoons = new Map();
  const companies = new Map();
  const ensureCompany = (cid) => {
    if (!companies.has(cid)) companies.set(cid, { id: cid, platoons: [], cpUnits: [], allGrid: [] });
    return companies.get(cid);
  };

  for (const u of units) {
    const meta = eb[u.id] || {};
    const cid = meta.companyId || ancestorAt(u.structureNodeId, ["company", "battery"]);
    const pid = meta.platoonId || (u.echelon === "platoon" ? u.structureNodeId : ancestorAt(u.structureNodeId, ["platoon"]));
    if (meta.kind === "cp" || (cid && !pid && (u.isHq || u.structureRole === "hq"))) {
      if (cid) ensureCompany(cid).cpUnits.push(u);
      continue;
    }
    if (meta.level === "support") continue;
    if (!pid) continue;
    if (!platoons.has(pid)) {
      platoons.set(pid, {
        id: pid,
        companyId: cid || null,
        units: [],
        platoonEchelon: meta.platoonEchelon ?? (meta.echelon === 2 ? 2 : 1),
        companyEchelon: meta.companyEchelon ?? 1,
      });
    }
    const rec = platoons.get(pid);
    rec.units.push(u);
    if (meta.platoonEchelon !== undefined) rec.platoonEchelon = Math.min(rec.platoonEchelon, meta.platoonEchelon);
  }

  const strongpoints = [];
  const allEnvelopeGrid = [];

  // 1. Взводные опорные пункты (ВОП)
  for (const [pid, rec] of platoons) {
    const pts = rec.units.map((u) => pointToGrid(u.position, refZone));
    let se = 0, sn = 0;
    for (const p of pts) { se += p.e; sn += p.n; }
    const vpGrid = { e: se / pts.length, n: sn / pts.length };
    const polyGrid = bufferedEnvelope2D(pts, cfg.platoonMarginM);
    const geom = makeZoneFromGrid(polyGrid, vpGrid, refZone, refHemisphere);
    const pNode = nodeOf.get(pid);
    const vop = {
      id: "vop_" + side + "_" + pid,
      kind: "platoon",
      nameRu: "ВОП · " + (pNode?.shortName || pNode?.name || pid),
      unitId: pid,
      companyId: rec.companyId,
      echelon: rec.platoonEchelon === 2 ? 2 : 1,
      companyEchelon: rec.companyEchelon === 2 ? 2 : 1,
      ownerSide: side,
      shape: "polygon",
      polygon: geom.polygon,
      centre: geom.centre,
      center: geom.center,
      radiusM: geom.radiusM,
      victoryPoint: geom.victoryPoint,
      unitIds: rec.units.map((u) => u.id),
    };
    strongpoints.push(vop);
    for (const g of polyGrid) allEnvelopeGrid.push(g);
    if (rec.companyId) {
      const co = ensureCompany(rec.companyId);
      co.platoons.push(vop);
      for (const g of polyGrid) co.allGrid.push(g);
    }
  }

  // 2. Ротные опорные пункты (РОП) = объединение ВОП роты + КСП роты
  for (const [cid, co] of companies) {
    if (!co.platoons.length) continue;
    let cpArea = null;
    let cpVpGrid = null;
    if (co.cpUnits.length) {
      const cpPts = co.cpUnits.map((u) => pointToGrid(u.position, refZone));
      let se = 0, sn = 0;
      for (const p of cpPts) { se += p.e; sn += p.n; }
      cpVpGrid = { e: se / cpPts.length, n: sn / cpPts.length };
      const cpPolyGrid = bufferedEnvelope2D(cpPts, cfg.cpMarginM);
      const cpGeom = makeZoneFromGrid(cpPolyGrid, cpVpGrid, refZone, refHemisphere);
      cpArea = {
        id: "cp_" + side + "_" + cid,
        kind: "company_cp",
        companyId: cid,
        ownerSide: side,
        shape: "polygon",
        polygon: cpGeom.polygon,
        centre: cpGeom.centre,
        center: cpGeom.center,
        radiusM: cpGeom.radiusM,
        victoryPoint: cpGeom.victoryPoint,
        unitIds: co.cpUnits.map((u) => u.id),
      };
      for (const g of cpPolyGrid) {
        co.allGrid.push(g);
        allEnvelopeGrid.push(g);
      }
    }
    const ropHull = convexHull2D(co.allGrid);
    const ropPolyGrid = bufferedEnvelope2D(ropHull, Math.max(0, cfg.companyMarginM - cfg.platoonMarginM));
    let vpGrid = cpVpGrid;
    if (!vpGrid) {
      let se = 0, sn = 0;
      for (const p of co.platoons) {
        const g = pointToGrid(p.victoryPoint, refZone);
        se += g.e; sn += g.n;
      }
      vpGrid = { e: se / co.platoons.length, n: sn / co.platoons.length };
    }
    const geom = makeZoneFromGrid(ropPolyGrid, vpGrid, refZone, refHemisphere);
    const cNode = nodeOf.get(cid);
    const coEch = Math.min(...co.platoons.map((p) => p.companyEchelon || 1));
    strongpoints.push({
      id: "rop_" + side + "_" + cid,
      kind: "company",
      nameRu: "РОП · " + (cNode?.shortName || cNode?.name || cid),
      unitId: cid,
      companyId: cid,
      echelon: coEch === 2 ? 2 : 1,
      ownerSide: side,
      shape: "polygon",
      polygon: geom.polygon,
      centre: geom.centre,
      center: geom.center,
      radiusM: geom.radiusM,
      victoryPoint: geom.victoryPoint,
      platoonIds: co.platoons.map((p) => p.id),
      cpArea,
      unitIds: [...new Set([...co.platoons.flatMap((p) => p.unitIds), ...co.cpUnits.map((u) => u.id)])],
    });
  }

  let envelope = null;
  if (allEnvelopeGrid.length) {
    const envHull = convexHull2D(allEnvelopeGrid);
    const envGeom = makeZoneFromGrid(envHull, null, refZone, refHemisphere);
    envelope = {
      id: "def_area_" + side,
      name: "Район обороны",
      shape: "polygon",
      polygon: envGeom.polygon,
      centre: envGeom.centre,
      center: envGeom.center,
      radiusM: envGeom.radiusM,
      ownerSide: side,
      kind: "defensive_area",
      strongpointIds: strongpoints.map((s) => s.id),
    };
  }
  return { strongpoints, envelope };
}

/**
 * Обновить цели сценария, задачи сторон и опорные пункты по фактическим позициям отрядов.
 * Вызывается в commitDeployment (после ручных перемещений и смены шаблонов) и при сборке сценария.
 */
function attackerObjectiveCfg() {
  const c = DEPLOY_DATA.attackerObjectives || {};
  return {
    inflateM: c.inflateM ?? 300,
    blurMinM: c.blurMinM ?? 0,
    blurMaxM: c.blurMaxM ?? 800,
    resampleSpacingM: c.resampleSpacingM ?? 300,
    smoothingIterations: c.smoothingIterations ?? 0,
    streamKey: c.streamKey || "attacker_objective_blur",
    label: c.label || "AO",
  };
}

function gridOfLatLon(p, refZone) {
  const u = latLonToUtm(p.lat, p.lon, { zone: refZone });
  return { e: u.eastingM, n: u.northingM };
}

/** Скруглённый контур, лежащий не ближе radiusM к выпуклой оболочке hull (CCW). */
function roundedHullContour(hull, radiusM) {
  const n = hull.length;
  const step = Math.PI / 12;
  const out = [];
  const arc = (p, a0, sweep) => {
    const k = Math.max(1, Math.ceil(sweep / step));
    for (let j = 0; j <= k; j++) {
      const a = a0 + (sweep * j) / k;
      out.push({ e: p.e + radiusM * Math.cos(a), n: p.n + radiusM * Math.sin(a), de: Math.cos(a), dn: Math.sin(a) });
    }
  };
  if (n === 1) {
    arc(hull[0], 0, 2 * Math.PI);
    out.pop();
    return out;
  }
  for (let i = 0; i < n; i++) {
    const prev = hull[(i - 1 + n) % n];
    const curr = hull[i];
    const next = hull[(i + 1) % n];
    const a0 = Math.atan2(curr.n - prev.n, curr.e - prev.e) - Math.PI / 2;
    const a1 = Math.atan2(next.n - curr.n, next.e - curr.e) - Math.PI / 2;
    let sweep = a1 - a0;
    while (sweep < -1e-9) sweep += 2 * Math.PI;
    if (sweep < 0) sweep = 0;
    arc(curr, a0, sweep);
  }
  return out;
}

/** Равномерная разбивка замкнутого контура с шагом, близким к spacingM. */
function resampleClosedContour(contour, spacingM) {
  const cum = [0];
  for (let i = 0; i < contour.length; i++) {
    const a = contour[i], b = contour[(i + 1) % contour.length];
    cum.push(cum[i] + Math.hypot(b.e - a.e, b.n - a.n));
  }
  const total = cum[cum.length - 1];
  const count = Math.max(3, Math.round(total / spacingM));
  const out = [];
  let i = 0;
  for (let k = 0; k < count; k++) {
    const s = (k * total) / count;
    while (i < contour.length - 1 && cum[i + 1] <= s) i++;
    const a = contour[i], b = contour[(i + 1) % contour.length];
    const len = cum[i + 1] - cum[i];
    const t = len > 1e-9 ? (s - cum[i]) / len : 0;
    let de = a.de + (b.de - a.de) * t;
    let dn = a.dn + (b.dn - a.dn) * t;
    const dl = Math.hypot(de, dn) || 1;
    de /= dl; dn /= dl;
    out.push({ e: a.e + (b.e - a.e) * t, n: a.n + (b.n - a.n) * t, de, dn });
  }
  return out;
}

function nearestOnHull(p, hull) {
  if (hull.length === 1) return hull[0];
  let best = hull[0], bestD = Infinity;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    const dx = b.e - a.e, dy = b.n - a.n, l = dx * dx + dy * dy;
    const t = l ? Math.max(0, Math.min(1, ((p.e - a.e) * dx + (p.n - a.n) * dy) / l)) : 0;
    const q = { e: a.e + t * dx, n: a.n + t * dy };
    const d = Math.hypot(p.e - q.e, p.n - q.n);
    if (d < bestD) { bestD = d; best = q; }
  }
  return best;
}

function blurContourSimple(poly) {
  const n = poly.length;
  const orient = (a, b, c) => (b.e - a.e) * (c.n - a.n) - (b.n - a.n) * (c.e - a.e);
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const a = poly[i], b = poly[(i + 1) % n], c = poly[j], d = poly[(j + 1) % n];
      const o1 = orient(a, b, c), o2 = orient(a, b, d), o3 = orient(c, d, a), o4 = orient(c, d, b);
      if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) return false;
    }
  }
  return true;
}

/** Контур содержит всю выпуклую оболочку, и его граница не ближе clearanceM к ней. */
function blurContourClearsHull(poly, hull, clearanceM) {
  if (!hull.every((p) => pointInPolygon2D(p.e, p.n, poly, 0))) return false;
  // Расстояние между двумя отрезками: минимальное из расстояний концов до другого отрезка,
  // если отрезки не пересекаются. Пересечение исключено предыдущей проверкой, если весь hull внутри.
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    if (hull.length === 1) {
      if (distPointSeg2D(hull[0].e, hull[0].n, a.e, a.n, b.e, b.n).dist < clearanceM) return false;
      continue;
    }
    for (let j = 0; j < hull.length; j++) {
      const c = hull[j], d = hull[(j + 1) % hull.length];
      const m = Math.min(
        distPointSeg2D(c.e, c.n, a.e, a.n, b.e, b.n).dist,
        distPointSeg2D(d.e, d.n, a.e, a.n, b.e, b.n).dist,
        distPointSeg2D(a.e, a.n, c.e, c.n, d.e, d.n).dist,
        distPointSeg2D(b.e, b.n, c.e, c.n, d.e, d.n).dist,
      );
      if (m < clearanceM) return false;
    }
  }
  return true;
}

/**
 * Единый размытый контур всего батальона обороны.
 * 1) выпуклая оболочка всех ВОП, РОП и КСП;
 * 2) скруглённое расширение на inflateM;
 * 3) равномерные вершины по периметру;
 * 4) каждая вершина сдвигается наружу по нормали на случайные blurMinM..blurMaxM
 *    отдельного потока ГПСЧ от seed сценария.
 * Результат хранится в сценарии; чтение и загрузка его не пересчитывают.
 */
function buildCoarseAttackerObjectives(strongpoints, seed) {
  const list = Array.isArray(strongpoints) ? strongpoints : [];
  const sample = list.find((s) => s && Array.isArray(s.polygon) && s.polygon.length);
  if (!sample) return [];
  const refZone = utmZoneFor(sample.polygon[0].lat, sample.polygon[0].lon);
  const refHemisphere = resolveHemisphere({ lat: sample.polygon[0].lat });
  const cfg = attackerObjectiveCfg();
  const grid = [];
  const addPoly = (poly) => {
    for (const p of poly || []) {
      if (p && Number.isFinite(p.lat) && Number.isFinite(p.lon)) grid.push(gridOfLatLon(p, refZone));
    }
  };
  for (const s of list) {
    if (!s) continue;
    addPoly(s.polygon);
    if (s.cpArea) addPoly(s.cpArea.polygon);
  }
  const hull = convexHull2D(grid);
  if (!hull.length) return [];

  const rng = new DeterministicRng(hashSeed(String(seed ?? 1) + ":" + cfg.streamKey));
  let base = resampleClosedContour(roundedHullContour(hull, cfg.inflateM), cfg.resampleSpacingM).map((p) => {
    // Точка на расширенном контуре: ровно inflateM от выпуклой оболочки.
    const q = nearestOnHull(p, hull);
    const dx = p.e - q.e, dy = p.n - q.n, d = Math.hypot(dx, dy);
    if (d < 1e-9) return p;
    return { e: q.e + dx / d * cfg.inflateM, n: q.n + dy / d * cfg.inflateM, de: dx / d, dn: dy / d };
  });
  for (let it = 0; it < cfg.smoothingIterations; it++) {
    const prev = base;
    base = prev.map((p, i) => {
      const a = prev[(i - 1 + prev.length) % prev.length], b = prev[(i + 1) % prev.length];
      return { ...p, e: (a.e + 2 * p.e + b.e) / 4, n: (a.n + 2 * p.n + b.n) / 4 };
    });
  }

  // Одно значение ГПСЧ на вершину.
  const draws = base.map(() => rng.next());
  const centreGrid = {
    e: hull.reduce((s, p) => s + p.e, 0) / hull.length,
    n: hull.reduce((s, p) => s + p.n, 0) / hull.length,
  };
  const signedDistance = (p) => {
    const q = nearestOnHull(p, hull);
    const d = Math.hypot(p.e - q.e, p.n - q.n);
    return hull.length >= 3 && pointInPolygon2D(p.e, p.n, hull, 0) ? -d : d;
  };
  const orient = (p, q, r) => (q.e - p.e) * (r.n - p.n) - (q.n - p.n) * (r.e - p.e);
  const edgeSafe = (a, b) => {
    if (signedDistance(a) < cfg.inflateM || signedDistance(b) < cfg.inflateM) return false;
    if (hull.length === 1) return distPointSeg2D(hull[0].e, hull[0].n, a.e, a.n, b.e, b.n).dist >= cfg.inflateM;
    for (let j = 0; j < hull.length; j++) {
      const c = hull[j], d = hull[(j + 1) % hull.length];
      const o1 = orient(a, b, c), o2 = orient(a, b, d), o3 = orient(c, d, a), o4 = orient(c, d, b);
      if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) return false;
      const m = Math.min(
        distPointSeg2D(c.e, c.n, a.e, a.n, b.e, b.n).dist,
        distPointSeg2D(d.e, d.n, a.e, a.n, b.e, b.n).dist,
        distPointSeg2D(a.e, a.n, c.e, c.n, d.e, d.n).dist,
        distPointSeg2D(b.e, b.n, c.e, c.n, d.e, d.n).dist,
      );
      if (m < cfg.inflateM) return false;
    }
    return true;
  };

  // Сохраняем случайный сдвиг каждой исходной вершины.
  // Если хорда срезает обязательный отступ, добавляем только на этом участке промежуточные вершины.
  const initial = base.map((p, i) => {
    const extra = cfg.blurMinM + (cfg.blurMaxM - cfg.blurMinM) * draws[i];
    return { e: p.e + p.de * extra, n: p.n + p.dn * extra, base: p, extra };
  });
  const repair = (a, b, depth, out) => {
    if (edgeSafe(a, b) || depth >= 8) {
      out.push(b);
      return;
    }
    let de = a.base.de + b.base.de, dn = a.base.dn + b.base.dn;
    const dl = Math.hypot(de, dn) || 1;
    de /= dl; dn /= dl;
    const midBase = { e: (a.base.e + b.base.e) / 2, n: (a.base.n + b.base.n) / 2 };
    let q = nearestOnHull(midBase, hull);
    if (hull.length >= 3 && pointInPolygon2D(midBase.e, midBase.n, hull, 0)) {
      // Средняя точка хорды внутри оболочки: берём опорную точку в среднем направлении.
      let support = -Infinity;
      for (const h of hull) {
        const v = h.e * de + h.n * dn;
        if (v > support) { support = v; q = h; }
      }
    } else {
      const d = Math.hypot(midBase.e - q.e, midBase.n - q.n);
      if (d > 1e-9) { de = (midBase.e - q.e) / d; dn = (midBase.n - q.n) / d; }
    }
    const mb = { e: q.e + de * cfg.inflateM, n: q.n + dn * cfg.inflateM, de, dn };
    const midPoints = (extra) => ({ e: mb.e + de * extra, n: mb.n + dn * extra, base: mb, extra });
    // Минимальное добавочное смещение, обеспечивающее безопасные соседние хорды.
    let chosen = null;
    const nominal = Math.max(cfg.blurMinM, Math.min(cfg.blurMaxM, (a.extra + b.extra) / 2));
    const options = [nominal, ...[10, 20, 40, 80, 160, 320, 640, cfg.blurMaxM].map((x) => Math.min(cfg.blurMaxM, Math.max(cfg.blurMinM, x)))];
    for (const extra of options) {
      const m = midPoints(extra);
      if (edgeSafe(a, m) && edgeSafe(m, b)) { chosen = m; break; }
    }
    if (!chosen) chosen = midPoints(Math.max(cfg.blurMinM, Math.min(cfg.blurMaxM, Math.max(nominal, 40))));
    repair(a, chosen, depth + 1, out);
    repair(chosen, b, depth + 1, out);
  };

  const repaired = [initial[0]];
  for (let i = 0; i < initial.length; i++) repair(initial[i], initial[(i + 1) % initial.length], 0, repaired);
  repaired.pop();
  let finalGrid = repaired.map(({ e, n }) => ({ e, n }));

  for (let attempt = 1; attempt <= 4 && !(blurContourSimple(finalGrid) && blurContourClearsHull(finalGrid, hull, cfg.inflateM)); attempt++) {
    // Если контур всё же пересекает себя, уменьшаем разброс, сохраняя направление наружу.
    const scale = Math.pow(0.75, attempt);
    const reduced = initial.map((p, i) => {
      const extra = cfg.blurMinM + (cfg.blurMaxM - cfg.blurMinM) * draws[i] * scale;
      return { e: p.base.e + p.base.de * extra, n: p.base.n + p.base.dn * extra, base: p.base, extra };
    });
    const out = [reduced[0]];
    for (let i = 0; i < reduced.length; i++) repair(reduced[i], reduced[(i + 1) % reduced.length], 0, out);
    out.pop();
    finalGrid = out.map(({ e, n }) => ({ e, n }));
  }

  if (!(blurContourSimple(finalGrid) && blurContourClearsHull(finalGrid, hull, cfg.inflateM))) {
    // Запасной описанный многоугольник: пересечение полуплоскостей, касательных к расширенной оболочке.
    const limit = 100000;
    let poly = [
      { e: centreGrid.e - limit, n: centreGrid.n - limit },
      { e: centreGrid.e + limit, n: centreGrid.n - limit },
      { e: centreGrid.e + limit, n: centreGrid.n + limit },
      { e: centreGrid.e - limit, n: centreGrid.n + limit },
    ];
    const count = Math.max(12, base.length);
    for (let i = 0; i < count; i++) {
      const angle = (2 * Math.PI * i) / count;
      const de = Math.cos(angle), dn = Math.sin(angle);
      const support = Math.max(...hull.map((h) => h.e * de + h.n * dn)) + cfg.inflateM + 1;
      const next = [];
      for (let j = 0; j < poly.length; j++) {
        const a = poly[j], b = poly[(j + 1) % poly.length];
        const da = a.e * de + a.n * dn - support, db = b.e * de + b.n * dn - support;
        if (da <= 0) next.push(a);
        if ((da < 0 && db > 0) || (da > 0 && db < 0)) {
          const t = da / (da - db);
          next.push({ e: a.e + (b.e - a.e) * t, n: a.n + (b.n - a.n) * t });
        }
      }
      poly = next;
    }
    finalGrid = poly;
  }

  const polygon = finalGrid.map((g) => gridToLatLon(g, refZone, refHemisphere));
  const c = gridToLatLon(centreGrid, refZone, refHemisphere);
  const radiusM = Math.ceil(Math.max(...finalGrid.map((g) => Math.hypot(g.e - centreGrid.e, g.n - centreGrid.n))));
  return [{
    id: "obj_1",
    number: 1,
    labelRu: cfg.label,
    labelUk: cfg.label,
    name: cfg.label,
    shape: "polygon",
    polygon,
    centre: c,
    center: c.mgrs,
    radiusM,
  }];
}

function publicCoarse(area) {
  if (!area) return null;
  return {
    id: area.id,
    number: area.number,
    labelRu: attackerObjectiveCfg().label,
    labelUk: attackerObjectiveCfg().label,
    polygon: clone(area.polygon),
    centre: clone(area.centre),
    radiusM: area.radiusM,
  };
}

// Каждая сторона получает только линии своей зоны развёртывания.
export function copyDeploymentZoneLinesToTasks(scenario, sideTasks) {
  if (!sideTasks) return;
  for (const side of SIDES) {
    const task = sideTasks[side];
    if (!task || !task.area || typeof task.area !== "object") continue;
    const area = task.area;
    delete area.frontLine;
    delete area.rearLine;
    delete area.rearBearingDeg;
    const stored = scenario.deployment?.sides?.[side]?.zone;
    if (!stored && !(scenario.setup?.sides?.[side] && scenario.location)) continue;
    const zone = stored || deploymentZone(scenario, side);
    let frontLine = zone.frontLine;
    let rearLine = zone.rearLine;
    if ((!Array.isArray(frontLine) || !Array.isArray(rearLine)) && Array.isArray(zone.corners) && zone.corners.length === 4) {
      // Прямая зона: углы идут по переднему краю и обратно по тыльному.
      frontLine = [zone.corners[0], zone.corners[1]];
      rearLine = [zone.corners[3], zone.corners[2]];
    }
    if (Array.isArray(frontLine)) area.frontLine = clone(frontLine);
    if (Array.isArray(rearLine)) area.rearLine = clone(rearLine);
    if (Number.isFinite(zone.rearBearingDeg)) area.rearBearingDeg = zone.rearBearingDeg;
  }
}

function scenarioSidesTasks(scenario) {
  return scenario?.sideTasks || null;
}

/**
 * Сохранённый размытый контур всей обороны противника (один район AO). Не пересчитывается при чтении.
 * Если side не наступает против обороны, возвращает [].
 */
export function getAttackerObjectives(scenario, side) {
  if (!scenario || !SIDES.includes(side)) return [];
  const tasks = scenarioSidesTasks(scenario);
  const combo = scenario.sandboxVictory?.taskCombo;
  if (!tasks || !tasks[side] || tasks[side].type !== "attack") return [];
  if (combo === "attack_attack") return [];
  const stored = scenario.attackerObjectivesBySide?.[side]
    || scenario.sandboxVictory?.attackerObjectivesBySide?.[side]
    || tasks[side].objectives;
  if (Array.isArray(stored)) return stored.map(publicCoarse);
  return [];
}

/**
 * Обновить цели сценария, задачи сторон и опорные пункты по фактическим позициям отрядов.
 * Точные опорные пункты остаются у обороняющейся стороны и в engineStrongpointsBySide.
 * Наступающий получает только огрублённые районы приказа.
 */
export function assignStrongpointObjectives(scenario) {
  if (!scenario || !scenario.sandboxVictory || !scenario.sideTasks) return scenario;
  const taskCombo = scenario.sandboxVictory.taskCombo || "attack_defense";
  const axis = (scenario.sandboxVictory.areas || [])[0] || null;
  const strongpointsBySide = {};
  const areas = {};
  for (const side of SIDES) {
    const built = buildSideStrongpoints(scenario, side);
    strongpointsBySide[side] = built.strongpoints;
    if (built.envelope) {
      areas[side] = built.envelope;
    } else {
      const strip = deploymentStripPolygon(scenario, side, defaultDistanceFromContactAxisM(), defaultDistanceFromContactAxisM() + 1200);
      areas[side] = {
        id: "def_area_" + side,
        name: "Район обороны",
        shape: "polygon",
        polygon: strip.polygon,
        centre: strip.center,
        center: strip.center.mgrs,
        radiusM: strip.radiusM,
        ownerSide: side,
        kind: "defensive_area",
        strongpointIds: [],
      };
    }
  }
  const attackers = SIDES.filter((s) => scenario.sideTasks[s]?.type === "attack");
  const singleAttacker = taskCombo === "attack_defense" && attackers.length === 1 ? attackers[0] : null;
  const defender = singleAttacker ? other(singleAttacker) : null;
  const coarseByAttacker = {};
  if (singleAttacker && defender) {
    coarseByAttacker[singleAttacker] = buildCoarseAttackerObjectives(strongpointsBySide[defender], scenario.seed ?? scenario.setup?.seed);
  }

  const objectivesBySide = {};
  for (const side of SIDES) {
    const enemy = other(side);
    const task = scenario.sideTasks[side].type;
    if (taskCombo === "attack_attack" && axis) {
      const obj = { ...clone(axis), kind: "axis_key_terrain" };
      objectivesBySide[side] = obj;
      scenario.sideTasks[side].areaId = obj.id;
      scenario.sideTasks[side].area = clone(obj);
      scenario.sideTasks[side].objectiveId = obj.id;
      delete scenario.sideTasks[side].strongpoints;
      delete scenario.sideTasks[side].objectives;
      continue;
    }
    if (singleAttacker && side === singleAttacker) {
      const coarse = coarseByAttacker[side] || [];
      const primary = coarse[0] ? clone(coarse[0]) : clone(areas[enemy]);
      objectivesBySide[side] = primary;
      scenario.sideTasks[side].areaId = primary.id;
      scenario.sideTasks[side].area = clone(primary);
      scenario.sideTasks[side].objectiveId = primary.id;
      scenario.sideTasks[side].objectives = coarse.map(publicCoarse);
      scenario.sideTasks[side].strongpoints = coarse.map(publicCoarse);
      continue;
    }
    const own = areas[side];
    objectivesBySide[side] = clone(own);
    scenario.sideTasks[side].areaId = own.id;
    scenario.sideTasks[side].area = clone(own);
    scenario.sideTasks[side].objectiveId = own.id;
    scenario.sideTasks[side].strongpoints = clone(strongpointsBySide[side]);
    delete scenario.sideTasks[side].objectives;
  }

  scenario.strongpointsBySide = clone(strongpointsBySide);
  scenario.objectivesBySide = objectivesBySide;
  const sharedAreas = {};
  for (const side of SIDES) {
    if (singleAttacker && side === defender && coarseByAttacker[singleAttacker]?.[0]) {
      sharedAreas[side] = clone(coarseByAttacker[singleAttacker][0]);
    } else {
      sharedAreas[side] = clone(areas[side]);
    }
  }
  scenario.defensiveAreas = sharedAreas;
  copyDeploymentZoneLinesToTasks(scenario, scenario.sideTasks);
  scenario.attackerObjectivesBySide = clone(coarseByAttacker);
  const union = [];
  for (const side of SIDES) {
    let o = objectivesBySide[side];
    if (singleAttacker && side === defender && coarseByAttacker[singleAttacker]?.[0]) {
      o = coarseByAttacker[singleAttacker][0];
    }
    if (o && !union.some((x) => x.id === o.id)) union.push(clone(o));
  }
  scenario.objectives = union;
  scenario.sandboxVictory.engineStrongpointsBySide = clone(strongpointsBySide);
  if (scenario.sandboxVictory.rules === "doctrinal") {
    scenario.sandboxVictory.attackerObjectivesBySide = clone(coarseByAttacker);
    scenario.sandboxVictory.objectivesBySide = clone(objectivesBySide);
    scenario.sandboxVictory.defensiveAreas = clone(sharedAreas);
    scenario.sandboxVictory.strongpointsBySide = clone(strongpointsBySide);
    if (scenario.doctrineConfig) {
      scenario.doctrineConfig.objectiveZones = union.map((o) => ({
        ...clone(o),
        holdTurnsRequired: scenario.sandboxVictory.doctrinal?.objectiveHoldTurns || 2,
        stage: "immediate",
      }));
    }
  }
  return scenario;
}

// ---------------------------------------------------------------------------
// Геометрия: локальные координаты стороны (across — вдоль фронта, depth — от оси в тыл стороны)
// ---------------------------------------------------------------------------

function resolveScenarioContactAxis(scenario) {
  const raw = scenario?.location?.contactAxis || scenario?.setup?.contactAxis;
  if (!Array.isArray(raw) || raw.length < 2) return null;
  const pts = [];
  for (const p of raw) {
    const parsed = parseContactAxisPoint(p);
    if (!parsed) return null;
    pts.push(parsed);
  }
  const model = buildPolylineModel(pts);
  return model.segments.length ? { points: pts, model } : null;
}

export function deploymentFrame(scenario, side) {
  const setup = scenario.setup;
  const deploySide = setup.sides[side].deploySide;
  const d = setup.sides[side].distanceFromContactAxisM;
  const distM = Number.isFinite(d) ? d : defaultDistanceFromContactAxisM();
  const custom = resolveScenarioContactAxis(scenario);
  if (custom) {
    const sideSign = deploySide === "right" ? 1 : -1;
    const axis = custom.model.midpoint.axisBearingDeg;
    const rearDeg = norm(axis + sideSign * 90);
    const z = DEPLOY_DATA.zone;
    const strip = buildTrapezoidFromModel(custom.model, sideSign, distM, distM + z.depthM);
    return {
      side,
      isPolyline: true,
      sideSign,
      polyline: custom.model,
      contactAxisPoints: custom.points,
      strip,
      center: { lat: custom.model.midpoint.lat, lon: custom.model.midpoint.lon },
      axisBearingDeg: axis,
      rearBearingDeg: rearDeg,
      distanceFromContactAxisM: distM,
      halfWidthM: r1(custom.model.totalLengthM / 2),
    };
  }
  const axis = scenario.location.axisBearingDeg;
  const rearDeg = deploySide === "left" ? norm(axis - 90) : norm(axis + 90);
  return {
    side,
    isPolyline: false,
    center: { lat: scenario.location.center.lat, lon: scenario.location.center.lon },
    axisBearingDeg: axis,
    rearBearingDeg: rearDeg,
    distanceFromContactAxisM: distM,
  };
}

function frameDeploymentZone(frame) {
  if (!frame.strip) {
    // Внутренний кэш геометрии кадра не должен попадать в сохраняемые данные.
    Object.defineProperty(frame, "strip", {
      value: buildDefaultTrapezoid(frame, frame.distanceFromContactAxisM, frame.distanceFromContactAxisM + DEPLOY_DATA.zone.depthM),
      configurable: true,
      enumerable: false,
    });
  }
  return frame.strip;
}

/** Знак оси «across» для направления вправо, если смотреть в сторону противника. */
function rightSign(frame) {
  const facing = norm(frame.rearBearingDeg + 180);
  const right = norm(facing + 90);
  const diff = Math.abs(((right - frame.axisBearingDeg + 540) % 360) - 180);
  return diff < 90 ? 1 : -1;
}

/** Позиция по смещению вправо (rightM) и глубине от оси (depthM). */
function toLatLonRight(frame, rightM, depthM) {
  return toLatLon(frame, rightSign(frame) * rightM, depthM);
}

function toLocalRight(frame, pos) {
  const l = toLocal(frame, pos);
  return { rightM: rightSign(frame) * l.acrossM, depthM: l.depthM };
}

function toLatLon(frame, acrossM, depthM) {
  if (frame.isPolyline) {
    const model = frame.polyline;
    const offGrid = buildOffsetPolyline(model, frame.sideSign, depthM);
    const sampled = sampleOffsetPolylineAt(offGrid, frame.sideSign, acrossM, model.totalLengthM, model.refZone, model.refHemisphere);
    return {
      lat: sampled.lat,
      lon: sampled.lon,
      mgrs: sampled.mgrs,
      facingBearingDeg: sampled.facingBearingDeg,
      rearBearingDeg: sampled.rearBearingDeg,
    };
  }
  const a = bearingOffsetMeters(frame.center, frame.axisBearingDeg, acrossM);
  const b = bearingOffsetMeters(a, frame.rearBearingDeg, depthM);
  const p = describePosition(b);
  return { lat: r6(p.lat), lon: r6(p.lon), mgrs: p.mgrs };
}

/** Локальные координаты точки: depth — расстояние от оси в сторону тыла стороны (м), across — вдоль оси (м). */
export function toLocal(frame, pos) {
  if (frame.isPolyline) {
    const model = frame.polyline;
    const g = pointToGrid(pos, model.refZone);
    let bestDist = Infinity;
    let bestSeg = model.segments[0];
    let bestT = 0;
    let bestQx = bestSeg.a.e, bestQy = bestSeg.a.n;
    for (const seg of model.segments) {
      const hit = distPointSeg2D(g.e, g.n, seg.a.e, seg.a.n, seg.b.e, seg.b.n);
      if (hit.dist < bestDist) {
        bestDist = hit.dist;
        bestSeg = seg;
        bestT = hit.t;
        bestQx = hit.qx;
        bestQy = hit.qy;
      }
    }
    const vx = g.e - bestQx, vy = g.n - bestQy;
    const nx = frame.sideSign * bestSeg.ty;
    const ny = frame.sideSign * (-bestSeg.tx);
    const dotN = vx * nx + vy * ny;
    const signedDepth = dotN >= 0 ? bestDist : -bestDist;
    const s = bestSeg.cumStart + bestT * bestSeg.len;
    return { acrossM: s - model.totalLengthM / 2, depthM: signedDepth };
  }
  const dist = distanceMeters(frame.center, pos);
  if (dist < 1e-6) return { acrossM: 0, depthM: 0 };
  const az = azimuthDeg(frame.center, pos);
  const rel = ((az - frame.axisBearingDeg) * Math.PI) / 180;
  const rearRel = ((frame.rearBearingDeg - frame.axisBearingDeg) * Math.PI) / 180;
  const along = dist * Math.cos(rel);
  const perp = dist * Math.sin(rel);
  const sign = Math.sin(rearRel) >= 0 ? 1 : -1;
  return { acrossM: along, depthM: perp * sign };
}

/** Точка стороны по смещению вдоль оси (acrossM) и глубине от оси в тыл стороны (depthM). */
export function deploymentLatLon(scenario, side, acrossM, depthM) {
  const p = toLatLon(deploymentFrame(scenario, side), acrossM, depthM);
  return { lat: p.lat, lon: p.lon, mgrs: p.mgrs };
}

/**
 * Построить полосу (полигон) стороны между глубинами frontDepthM и rearDepthM.
 * Работает и для стандартной прямой оси, и для пользовательской ломаной оси.
 */
export function deploymentStripPolygon(scenario, side, frontDepthM, rearDepthM) {
  const frame = deploymentFrame(scenario, side);
  if (frame.isPolyline) {
    const strip = buildStripFromModel(frame.polyline, frame.sideSign, frontDepthM, rearDepthM);
    const c = toLatLon(frame, 0, (frontDepthM + rearDepthM) / 2);
    let maxR = 0;
    for (const v of strip.corners) {
      const d = distanceMeters(c, v);
      if (d > maxR) maxR = d;
    }
    return {
      polygon: strip.corners,
      frontLine: strip.frontLine,
      rearLine: strip.rearLine,
      center: { lat: c.lat, lon: c.lon, mgrs: c.mgrs },
      radiusM: Math.round(maxR),
    };
  }
  const w = DEPLOY_DATA.zone.halfWidthM;
  const frontLine = [toLatLon(frame, -w, frontDepthM), toLatLon(frame, w, frontDepthM)];
  const rearLine = [toLatLon(frame, -w, rearDepthM), toLatLon(frame, w, rearDepthM)];
  const polygon = [frontLine[0], frontLine[1], rearLine[1], rearLine[0]];
  const c = toLatLon(frame, 0, (frontDepthM + rearDepthM) / 2);
  return {
    polygon,
    frontLine,
    rearLine,
    center: { lat: c.lat, lon: c.lon, mgrs: c.mgrs },
    radiusM: Math.round(Math.hypot(w, (rearDepthM - frontDepthM) / 2)),
  };
}

export function deploymentZone(scenario, side) {
  const frame = deploymentFrame(scenario, side);
  const z = DEPLOY_DATA.zone;
  const d0 = frame.distanceFromContactAxisM;
  const strip = frameDeploymentZone(frame);
  return {
    side,
    frontDepthM: d0,
    rearDepthM: d0 + z.depthM,
    halfWidthM: frame.isPolyline ? frame.halfWidthM : z.halfWidthM,
    rearBearingDeg: r1(frame.rearBearingDeg),
    corners: strip.corners,
    polygon: strip.corners,
    frontLine: strip.frontLine,
    rearLine: strip.rearLine,
  };
}

function insideFrameZone(frame, pos) {
  const strip = frameDeploymentZone(frame);
  const refZone = strip.refZone;
  const g = pointToGrid(pos, refZone);
  return pointInPolygon2D(g.e, g.n, strip.polygonGrid, DEPLOY_DATA.zone.toleranceM);
}

function zoneContains(scenario, side, pos) {
  const frame = deploymentFrame(scenario, side);
  const l = toLocal(frame, pos);
  return { inside: insideFrameZone(frame, pos), local: l };
}

/** Детерминированно перенести автоматическую позицию внутрь трапеции.
 * Первая линия остаётся на переднем крае; остальные отряды по возможности сохраняют глубину. */
function fitAutoPosition(frame, pos, acrossRight, depthM) {
  if (insideFrameZone(frame, pos)) return pos;
  const across = rightSign(frame) * acrossRight;
  const candidates = [];
  for (let i = 1; i <= 20; i++) candidates.push(across * (1 - i / 20));
  const extent = frame.isPolyline ? frame.polyline.totalLengthM / 2 : DEPLOY_DATA.zone.halfWidthM;
  for (let i = -10; i <= 10; i++) candidates.push(extent * i / 10);
  for (const a of candidates) {
    const q = toLatLon(frame, a, depthM);
    if (insideFrameZone(frame, q)) return q;
  }

  const strip = frameDeploymentZone(frame);
  const geo = (g) => gridToLatLon(g, strip.refZone, strip.refHemisphere);
  if (depthM <= frame.distanceFromContactAxisM + 1e-6) {
    for (const q of strip.frontLine) if (insideFrameZone(frame, q)) return q;
  }
  // Запасная внутренняя точка ищется от середины тыльного основания к переднему краю.
  let anchor = null;
  for (const t of [0.5, 0.75, 0.9, 0.25, 0.99, 0.1]) {
    const q = {
      e: strip.frontCenter.e + (strip.rearCenter.e - strip.frontCenter.e) * t,
      n: strip.frontCenter.n + (strip.rearCenter.n - strip.frontCenter.n) * t,
    };
    if (pointInPolygon2D(q.e, q.n, strip.polygonGrid, 0)) { anchor = q; break; }
  }
  if (!anchor) {
    const poly = strip.polygonGrid;
    anchor = {
      e: poly.reduce((sum, p) => sum + p.e, 0) / poly.length,
      n: poly.reduce((sum, p) => sum + p.n, 0) / poly.length,
    };
  }
  const start = pointToGrid(pos, strip.refZone);
  // Ищем первую точку внутри полигона на пути к внутренней опорной точке.
  let prev = 0;
  for (let i = 1; i <= 40; i++) {
    let hi = i / 40;
    const at = (t) => ({ e: start.e + (anchor.e - start.e) * t, n: start.n + (anchor.n - start.n) * t });
    if (pointInPolygon2D(at(hi).e, at(hi).n, strip.polygonGrid, 0)) {
      let lo = prev;
      for (let k = 0; k < 12; k++) {
        const mid = (lo + hi) / 2;
        if (pointInPolygon2D(at(mid).e, at(mid).n, strip.polygonGrid, 0)) hi = mid;
        else lo = mid;
      }
      return geo(at(Math.min(1, hi + 1 / 400)));
    }
    prev = hi;
  }
  return geo(anchor);
}

/**
 * Минимальный запрос рельефа для боя: общий ограничивающий прямоугольник зон обеих сторон
 * с небольшим запасом. Чистая функция, без сетевых запросов.
 * Содержит границы зон обеих сторон; предназначена для движка, не для представления стороны.
 */
export function getSandboxReliefRequest(scenario) {
  if (!scenario) return null;
  const cfg = DEPLOY_DATA.reliefRequest;
  let latMin = Infinity, latMax = -Infinity, lonMin = Infinity, lonMax = -Infinity;
  const infos = [];
  for (const side of SIDES) {
    const zone = scenario.deployment?.sides?.[side]?.zone || deploymentZone(scenario, side);
    const points = [...(zone.polygon || zone.corners || []), ...(zone.frontLine || []), ...(zone.rearLine || [])];
    if (!points.length) return null;
    for (const p of points) {
      latMin = Math.min(latMin, p.lat);
      latMax = Math.max(latMax, p.lat);
      lonMin = Math.min(lonMin, p.lon);
      lonMax = Math.max(lonMax, p.lon);
    }
    const info = reliefInfoForZone(side, zone.polygon || zone.corners || []);
    if (info) infos.push(info);
  }

  // Консервативный перевод градусов сохраняет заданный запас на местности.
  const dLat = cfg.marginM / 110500;
  const a = latMin - dLat, b = latMax + dLat;
  const maxAbsLat = Math.min(89, Math.max(Math.abs(a), Math.abs(b)));
  const dLon = cfg.marginM / (110500 * Math.cos(maxAbsLat * Math.PI / 180));
  const down = (v) => Math.floor(v * 1e6) / 1e6;
  const up = (v) => Math.ceil(v * 1e6) / 1e6;
  const bbox = {
    latMin: down(a),
    latMax: up(b),
    lonMin: down(lonMin - dLon),
    lonMax: up(lonMax + dLon),
  };

  const centerLat = (bbox.latMin + bbox.latMax) / 2;
  const heightM = (bbox.latMax - bbox.latMin) * 111320;
  const widthM = (bbox.lonMax - bbox.lonMin) * 111320 * Math.cos(centerLat * Math.PI / 180);
  let resolutionM = cfg.resolutionM;
  const dims = (step) => ({
    cols: Math.ceil(widthM / step) + 1,
    rows: Math.ceil(heightM / step) + 1,
  });
  let { cols, rows } = dims(resolutionM);
  let k = 1;
  while (cols * rows > cfg.maxSamples) {
    k += 1;
    resolutionM = cfg.resolutionM * k;
    ({ cols, rows } = dims(resolutionM));
  }

  const corners = [
    { lat: bbox.latMin, lon: bbox.lonMin }, { lat: bbox.latMin, lon: bbox.lonMax },
    { lat: bbox.latMax, lon: bbox.lonMin }, { lat: bbox.latMax, lon: bbox.lonMax },
  ];
  const selection = selectLocalDataset(bbox, corners);
  const onlineRequired = infos.length > 0 || !selection.fullyCovered;
  const localTerrain = describeTerrainSelection(bbox, selection);
  localTerrain.onlineRequired = onlineRequired;
  if (onlineRequired && !localTerrain.offlineFallback) {
    localTerrain.offlineFallback = { source: "neutral", elevationM: neutralElevationM() };
  }
  const rc = cfg.roads;
  const areaKm2 = widthM * heightM / 1e6;
  const roadPoints = Math.ceil(areaKm2 * rc.estimate.roadKmPerKm2 * 1000 / rc.estimate.segmentSpacingM);
  const reliefBytes = onlineRequired ? cols * rows * cfg.estimate.demBytesPerSample : 0;
  const roadWays = Math.ceil(roadPoints / rc.estimate.pointsPerWay);
  const roadsBytes = onlineRequired ? roadPoints * rc.estimate.bytesPerPoint + roadWays * rc.estimate.bytesPerSegment : 0;
  return {
    bbox,
    localTerrain,
    marginM: cfg.marginM,
    widthM: Math.ceil(widthM),
    heightM: Math.ceil(heightM),
    resolutionM,
    cols,
    rows,
    sampleCount: cols * rows,
    onlineRequired,
    infos,
    roads: {
      providerId: rc.providerId,
      bbox: { ...bbox },
      elementType: "way",
      highways: Object.keys(rc.classes),
      tags: [...rc.tags],
      geometryOnly: true,
      onlineRequired,
      output: "roadSegments",
      segmentShape: {
        points: "Array<{ lat: number, lon: number }>",
        surface: "asphalt | gravel | dirt_road",
        widthM: "number",
        highway: "string",
        bridge: "boolean (optional)"
      }
    },
    estimatedBytes: {
      relief: reliefBytes,
      roads: roadsBytes,
      total: reliefBytes + roadsBytes,
      tag: "допущение"
    },
  };
}

export { buildSandboxRoadSegments } from "./sandbox_road_segments.js";

// ---------------------------------------------------------------------------
// Шаблоны
// ---------------------------------------------------------------------------

const MANEUVER = new Set(DEPLOY_DATA.maneuverRoles);

function subtreeHasPersonnel(n) {
  if ((Number(n.personnel?.current) || 0) > 0) return true;
  return (n.children || []).some(subtreeHasPersonnel);
}

function isManeuverCompany(n) {
  return (n.echelon === "company" || n.echelon === "battery") && MANEUVER.has(n.role) && subtreeHasPersonnel(n);
}

function isTwoEchelons(level, templates) {
  const t = templateDef(level, templates[level]) || templateDef(level, "line");
  return t.echelons === 2;
}

const placementFrontCache = new WeakMap();

/** Передний край зоны и локальные нормали в тыл стороны. */
function placementFront(frame) {
  if (placementFrontCache.has(frame)) return placementFrontCache.get(frame);
  const strip = frameDeploymentZone(frame);
  const cfg = DEPLOY_DATA.placement.spread;
  const pts = [];
  for (const p of strip.frontLine) {
    const g = pointToGrid(p, strip.refZone);
    if (!pts.length || Math.hypot(g.e - pts[pts.length - 1].e, g.n - pts[pts.length - 1].n) > 0.05) pts.push({ e: g.e, n: g.n });
  }
  // Промежуточные точки одного прямого участка не меняют нормаль.
  const simple = [];
  for (const p of pts) {
    while (simple.length >= 2) {
      const a = simple[simple.length - 2], b = simple[simple.length - 1];
      const ax = b.e - a.e, ay = b.n - a.n, bx = p.e - b.e, by = p.n - b.n;
      const cross = ax * by - ay * bx, dot = ax * bx + ay * by;
      if (dot > 0 && Math.abs(Math.atan2(cross, dot)) < cfg.collinearToleranceRad) simple.pop();
      else break;
    }
    simple.push(p);
  }
  const sideSign = frame.isPolyline ? frame.sideSign : (norm(frame.rearBearingDeg - frame.axisBearingDeg) < 180 ? 1 : -1);
  const segments = [];
  let total = 0;
  for (let i = 0; i + 1 < simple.length; i++) {
    const a = simple[i], b = simple[i + 1];
    const len = Math.hypot(b.e - a.e, b.n - a.n);
    const tx = (b.e - a.e) / len, ty = (b.n - a.n) / len;
    segments.push({ a, b, len, tx, ty, nx: sideSign * ty, ny: -sideSign * tx, start: total, end: total + len });
    total += len;
  }
  const result = { strip, segments, total };
  placementFrontCache.set(frame, result);
  return result;
}

function frontPlacement(frame, rightM, depthM, anchorM = null) {
  const F = placementFront(frame);
  if (!F.segments.length) return toLatLonRight(frame, rightM, frame.distanceFromContactAxisM + depthM);
  const baseM = Number.isFinite(anchorM) ? anchorM : rightM;
  const along = F.total / 2 + rightSign(frame) * baseM;
  let idx = F.segments.findIndex((seg) => along <= seg.end);
  if (idx < 0) idx = F.segments.length - 1;
  const seg = F.segments[idx];
  const u = along - seg.start;
  let nx = seg.nx, ny = seg.ny;
  if (idx + 1 < F.segments.length && Math.abs(along - seg.end) < 1e-6) {
    const next = F.segments[idx + 1];
    const x = nx + next.nx, y = ny + next.ny, len = Math.hypot(x, y);
    if (len > 1e-6) { nx = x / len; ny = y / len; }
  }
  const lateral = rightSign(frame) * (rightM - baseM);
  let tx = seg.tx, ty = seg.ty;
  if (lateral !== 0) {
    // Нормаль получена поворотом касательной: (tx, ty) -> sideSign * (ty, -tx).
    const sideSign = frame.isPolyline ? frame.sideSign : (norm(frame.rearBearingDeg - frame.axisBearingDeg) < 180 ? 1 : -1);
    tx = -sideSign * ny;
    ty = sideSign * nx;
  }
  const g = { e: seg.a.e + seg.tx * u + tx * lateral + nx * depthM, n: seg.a.n + seg.ty * u + ty * lateral + ny * depthM };
  const p = gridToLatLon(g, F.strip.refZone, F.strip.refHemisphere);
  if (!frame.isPolyline) return { lat: p.lat, lon: p.lon, mgrs: p.mgrs };
  const rearBearingDeg = vectorBearingDeg(nx, ny);
  return { ...p, facingBearingDeg: r1(norm(rearBearingDeg + 180)), rearBearingDeg: r1(rearBearingDeg) };
}

function frontLocalRight(frame, pos) {
  if (!frame.isPolyline) return toLocalRight(frame, pos);
  const F = placementFront(frame);
  if (!F.segments.length) return toLocalRight(frame, pos);
  const g = pointToGrid(pos, F.strip.refZone);
  let best = null;
  F.segments.forEach((seg, i) => {
    const dx = g.e - seg.a.e, dy = g.n - seg.a.n;
    let u = dx * seg.tx + dy * seg.ty;
    if (i > 0) u = Math.max(0, u);
    if (i + 1 < F.segments.length) u = Math.min(seg.len, u);
    const e = seg.a.e + seg.tx * u, n = seg.a.n + seg.ty * u;
    const dist = Math.hypot(g.e - e, g.n - n);
    if (!best || dist < best.dist - 1e-6) best = { seg, u, dist, signed: (g.e - e) * seg.nx + (g.n - n) * seg.ny };
  });
  const { seg, u, dist, signed } = best;
  return {
    rightM: rightSign(frame) * (seg.start + u - F.total / 2),
    depthM: frame.distanceFromContactAxisM + (signed >= 0 ? dist : -dist),
  };
}

function assignPlacementAnchors(placed) {
  for (const p of placed.values()) {
    if (p.depth === 0) continue;
    let peers;
    if (p.kind === "support") {
      continue;
    } else if (p.companyEchelon === 2) {
      peers = [...placed.values()].filter((q) => q.companyId === p.companyId && q.kind === "squad");
    } else if (p.platoonId) {
      peers = [...placed.values()].filter((q) => q.platoonId === p.platoonId && q.kind === "squad");
    } else {
      peers = [...placed.values()].filter((q) => q.companyId === p.companyId && q.kind === "squad");
    }
    if (!peers.length) continue;
    const firstDepth = Math.min(...peers.map((q) => q.depth));
    const front = peers.filter((q) => Math.abs(q.depth - firstDepth) < 1e-6);
    p.anchorAcross = (Math.min(...front.map((q) => q.across)) + Math.max(...front.map((q) => q.across))) / 2;
  }
  return placed;
}


function distanceToFrontM(F, g) {
  let best = Infinity;
  for (const seg of F.segments) {
    const dx = g.e - seg.a.e, dy = g.n - seg.a.n;
    const u = Math.max(0, Math.min(seg.len, dx * seg.tx + dy * seg.ty));
    const e = seg.a.e + seg.tx * u, n = seg.a.n + seg.ty * u;
    best = Math.min(best, Math.hypot(g.e - e, g.n - n));
  }
  return best;
}

/** Кривая на заданной глубине за передним краем: скругление внешнего излома и срез внутреннего. */
function offsetCurve(frame, depthM) {
  const F = placementFront(frame);
  const key = depthM;
  if (!F.offsetCache) F.offsetCache = new Map();
  if (F.offsetCache.has(key)) return F.offsetCache.get(key);
  const sideSign = frame.isPolyline ? frame.sideSign : (norm(frame.rearBearingDeg - frame.axisBearingDeg) < 180 ? 1 : -1);
  const pts = [];
  const push = (e, n) => {
    if (!pts.length || Math.hypot(e - pts[pts.length - 1].e, n - pts[pts.length - 1].n) > 0.05) pts.push({ e, n });
  };
  const step = 15;
  for (let i = 0; i < F.segments.length; i++) {
    const seg = F.segments[i];
    const n = Math.max(1, Math.ceil(seg.len / step));
    for (let k = 0; k <= n; k++) {
      const u = seg.len * k / n;
      const g = { e: seg.a.e + seg.tx * u + seg.nx * depthM, n: seg.a.n + seg.ty * u + seg.ny * depthM };
      if (depthM > 1 && distanceToFrontM(F, g) < depthM - 1) continue;
      push(g.e, g.n);
    }
    if (i + 1 < F.segments.length && depthM > 1) {
      const next = F.segments[i + 1];
      const cross = seg.tx * next.ty - seg.ty * next.tx;
      const outer = cross * sideSign > 1e-9;
      if (outer) {
        const a0 = Math.atan2(seg.ny, seg.nx);
        const a1 = Math.atan2(next.ny, next.nx);
        let delta = a1 - a0;
        while (delta > Math.PI) delta -= 2 * Math.PI;
        while (delta < -Math.PI) delta += 2 * Math.PI;
        const steps = Math.max(1, Math.ceil(Math.abs(delta) * depthM / step));
        const v = seg.b;
        for (let k = 1; k < steps; k++) {
          const a = a0 + delta * k / steps;
          push(v.e + Math.cos(a) * depthM, v.n + Math.sin(a) * depthM);
        }
      }
    }
  }
  let total = 0;
  const samples = pts.map((p, i) => {
    if (i) total += Math.hypot(p.e - pts[i - 1].e, p.n - pts[i - 1].n);
    return { ...p, s: total };
  });
  const result = { F, samples, total };
  F.offsetCache.set(key, result);
  return result;
}

function placeOnOffsetCurve(frame, rightM, depthM) {
  const F = placementFront(frame);
  if (!F.segments.length || !frame.isPolyline) return frontPlacement(frame, rightM, depthM, null);
  const C = offsetCurve(frame, depthM);
  if (C.samples.length < 2) return frontPlacement(frame, rightM, depthM, null);
  const target = C.total / 2 + rightSign(frame) * rightM;
  let i = 1;
  while (i < C.samples.length - 1 && C.samples[i].s < target) i++;
  const a = C.samples[i - 1], b = C.samples[i];
  const span = b.s - a.s || 1;
  const t = (target - a.s) / span;
  const g = { e: a.e + (b.e - a.e) * t, n: a.n + (b.n - a.n) * t };
  const p = gridToLatLon(g, C.F.strip.refZone, C.F.strip.refHemisphere);
  const tx = b.e - a.e, ty = b.n - a.n;
  const sideSign = frame.sideSign;
  const nx = sideSign * ty, ny = -sideSign * tx;
  const len = Math.hypot(nx, ny) || 1;
  const rearBearingDeg = vectorBearingDeg(nx / len, ny / len);
  return { ...p, facingBearingDeg: r1(norm(rearBearingDeg + 180)), rearBearingDeg: r1(rearBearingDeg) };
}

function placeSpreadUnit(frame, p) {
  const depthCap = p.supportClass === "rear" ? SUPPORT_PLACEMENT.rear.maxDepthM
    : p.supportClass === "uav" ? SUPPORT_PLACEMENT.uav.depthMaxM
    : DEPLOY_DATA.norms.battalion.depthMaxM;
  const depth = Math.max(0, Math.min(p.depth, depthCap));
  const pos = p.supportClass
    ? placeOnOffsetCurve(frame, p.across, depth)
    : frontPlacement(frame, p.across, depth, p.anchorAcross ?? null);
  if (insideFrameZone(frame, pos)) return pos;
  // Сохраняем глубину и сдвигаем отряд вдоль переднего края к центру.
  const F = placementFront(frame);
  const steps = DEPLOY_DATA.placement.spread.fitSteps;
  for (let i = 1; i <= steps; i++) {
    const across = p.across * (1 - i / steps);
    const q = p.supportClass ? placeOnOffsetCurve(frame, across, depth) : frontPlacement(frame, across, depth);
    if (!insideFrameZone(frame, q)) continue;
    let outside = p.across * (1 - (i - 1) / steps), inside = across;
    for (let j = 0; j < DEPLOY_DATA.placement.spread.iterations; j++) {
      const mid = (outside + inside) / 2;
      const midPos = p.supportClass ? placeOnOffsetCurve(frame, mid, depth) : frontPlacement(frame, mid, depth);
      if (insideFrameZone(frame, midPos)) inside = mid;
      else outside = mid;
    }
    return p.supportClass ? placeOnOffsetCurve(frame, inside, depth) : frontPlacement(frame, inside, depth);
  }
  if (p.supportClass === "rear") {
    const fitted = fitAutoPosition(frame, pos, p.across, frame.distanceFromContactAxisM + depth);
    if (insideFrameZone(frame, fitted)) return fitted;
    const depthBehind = depthBehindFrontM(frame, pos);
    if (depthBehind >= SUPPORT_PLACEMENT.rear.minDepthM - 1 && depthBehind <= SUPPORT_PLACEMENT.rear.maxDepthM + 1) return pos;
  }
  if (F.segments.length) {
    const q = fitAutoPosition(frame, pos, p.across, frame.distanceFromContactAxisM + depth);
    return q;
  }
  return pos;
}

function frontWidthOf(placed) {
  let min = Infinity, max = -Infinity;
  for (const v of placed.values()) {
    if (v.kind !== "support" && (v.companyEchelon ?? 1) === 1 && v.depth === 0) {
      min = Math.min(min, v.across);
      max = Math.max(max, v.across);
    }
  }
  if (!Number.isFinite(min)) return 0;
  return max - min + DEPLOY_DATA.norms.squad.frontageMinM;
}

function spreadFactorFor(structure, templates, frame) {
  const N = DEPLOY_DATA.norms;
  const length = placementFront(frame).total;
  const available = Math.min(length, N.battalion.frontageMaxM);
  const width = (t) => frontWidthOf(layoutStructure(structure, templates, { spreadT: t }));
  let lo = 0, hi = 1;
  if (width(1) <= available + 1e-6) lo = 1;
  else if (width(0) < available) {
    for (let i = 0; i < DEPLOY_DATA.placement.spread.iterations; i++) {
      const mid = (lo + hi) / 2;
      if (width(mid) <= available) lo = mid;
      else hi = mid;
    }
  }
  return { t: lo };
}

/**
 * Разложить структуру стороны по нормам. Позиции раскладываются справа налево вдоль фронта.
 * params: { squadFrontageM, intervalBetweenPlatoonsM, intervalBetweenCompaniesM,
 *           platoonSecondLineDepthM, companySecondEchelonDepthM, battalionSecondEchelonDepthM, companyCpDepthM }
 * Возвращает { placed: Map nodeId -> { across, depth, echelon, level, kind, companyId, platoonId }, companies, platoons }
 * across — смещение вправо от центра (взгляд в сторону противника), м; depth — в тыл от первой линии, м.
 */

const SUPPORT_PLACEMENT = DEPLOY_DATA.supportPlacement;

function structureIndex(structure) {
  const nodeOf = new Map();
  const parentOf = new Map();
  walkNodes(structure.root, (n, parent) => {
    nodeOf.set(n.id, n);
    if (parent) parentOf.set(n.id, parent.id);
  });
  return { nodeOf, parentOf };
}

function ancestorRole(nodeId, index, roles) {
  let cur = index.parentOf.get(nodeId);
  while (cur) {
    const n = index.nodeOf.get(cur);
    if (n && roles.includes(n.role)) return n;
    cur = index.parentOf.get(cur);
  }
  return null;
}

/** Класс размещения отряда по role / unitTypeRef и роли родителя. */
export function classifySupportUnit(unit, structure) {
  const cfg = SUPPORT_PLACEMENT;
  // Выделенные старшим начальником бригадные инженерные подразделения двигаются как тыл.
  if (unit && unit.brigadeEngineerSupport === true) {
    return { group: "rear", firing: false, rearClass: null };
  }
  const index = structureIndex(structure);
  const node = index.nodeOf.get(unit.structureNodeId) || unit;
  const role = node.role || unit.structureRole;
  const ref = node.unitTypeRef;
  if (cfg.mortar.roles.includes(role)) {
    const firing = (Number(node.personnel?.current) || unit.personnelCount || 0) > 0;
    return { group: "mortar", firing, rearClass: null };
  }
  if (ancestorRole(unit.structureNodeId, index, cfg.mortar.batteryParentRoles)) {
    return { group: "mortar", firing: false, rearClass: null };
  }
  if (cfg.uav.roles.includes(role) || ancestorRole(unit.structureNodeId, index, cfg.uav.companyRoles)) {
    return { group: "uav", firing: false, rearClass: null };
  }
  const rear = cfg.rear;
  let rearClass = rear.roles[role] || rear.unitTypeRefs[ref] || null;
  if (!rearClass) {
    const parentId = index.parentOf.get(unit.structureNodeId);
    const parent = parentId ? index.nodeOf.get(parentId) : null;
    if (parent && rear.parentRoles[parent.role]) rearClass = rear.parentRoles[parent.role];
  }
  if (rearClass) return { group: "rear", firing: false, rearClass };
  return { group: "company", firing: false, rearClass: null };
}

function depthBehindFrontM(frame, pos) {
  if (!frame.isPolyline) {
    const l = frontLocalRight(frame, pos);
    return l.depthM - frame.distanceFromContactAxisM;
  }
  const F = placementFront(frame);
  if (!F.segments.length) {
    const l = frontLocalRight(frame, pos);
    return l.depthM - frame.distanceFromContactAxisM;
  }
  const g = pointToGrid(pos, F.strip.refZone);
  let best = null;
  for (const seg of F.segments) {
    const dx = g.e - seg.a.e, dy = g.n - seg.a.n;
    const u = Math.max(0, Math.min(seg.len, dx * seg.tx + dy * seg.ty));
    const e = seg.a.e + seg.tx * u, n = seg.a.n + seg.ty * u;
    const dist = Math.hypot(g.e - e, g.n - n);
    const signed = (g.e - e) * seg.nx + (g.n - n) * seg.ny;
    if (!best || dist < best.dist - 1e-6) best = { dist, signed };
  }
  return best.signed >= 0 ? best.dist : -best.dist;
}

function spreadAcross(count, spacingM) {
  if (count <= 1) return [0];
  const start = -((count - 1) * spacingM) / 2;
  return Array.from({ length: count }, (_, i) => start + i * spacingM);
}

function applySupportPlacement(placed, structure) {
  const cfg = SUPPORT_PLACEMENT;
  const index = structureIndex(structure);
  const items = [];
  for (const [id, p] of placed) {
    const node = index.nodeOf.get(id);
    if (!node) continue;
    const cls = classifySupportUnit({ structureNodeId: id, structureRole: node.role, personnelCount: node.personnel?.current }, structure);
    if (cls.group === "company") continue;
    items.push({ id, p, node, cls });
  }
  const mortars = items.filter((x) => x.cls.group === "mortar");
  const firing = mortars.filter((x) => x.cls.firing).sort((a, b) => b.p.across - a.p.across || String(a.id).localeCompare(String(b.id)));
  const mortarXs = spreadAcross(firing.length, cfg.mortar.platoonSpacingM);
  firing.forEach((x, i) => {
    x.p.across = mortarXs[i];
    x.p.depth = cfg.mortar.depthM;
    x.p.anchorAcross = null;
    x.p.supportClass = "mortar";
  });
  const escorts = mortars.filter((x) => !x.cls.firing && x.node.role !== "recon").sort((a, b) => String(a.id).localeCompare(String(b.id)));
  escorts.forEach((x, i) => {
    const host = firing.length ? firing[Math.min(i, firing.length - 1)] : null;
    x.p.across = host ? host.p.across : 0;
    x.p.depth = Math.min(cfg.mortar.depthMaxM, cfg.mortar.depthM + cfg.mortar.tubeSpacingM * 2);
    x.p.anchorAcross = null;
    x.p.supportClass = "mortar";
  });

  const uavs = items.filter((x) => x.cls.group === "uav").sort((a, b) => b.p.across - a.p.across || String(a.id).localeCompare(String(b.id)));
  const uavXs = spreadAcross(uavs.length, cfg.uav.spacingTargetM);
  uavs.forEach((x, i) => {
    x.p.across = uavXs[i];
    x.p.depth = cfg.uav.depthM;
    x.p.anchorAcross = null;
    x.p.supportClass = "uav";
  });

  const rear = items.filter((x) => x.cls.group === "rear");
  const combat = rear.filter((x) => x.cls.rearClass !== "field_trains").sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const field = rear.filter((x) => x.cls.rearClass === "field_trains").sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const combatXs = spreadAcross(combat.length, cfg.rear.lateralSpacingM);
  combat.forEach((x, i) => {
    x.p.across = combatXs[i];
    x.p.depth = x.cls.rearClass === "company_casualty" ? Math.min(cfg.rear.companyCasualtyDepthMaxM, cfg.rear.combatDepthM) : cfg.rear.combatDepthM;
    x.p.anchorAcross = null;
    x.p.supportClass = "rear";
    x.p.rearClass = x.cls.rearClass;
  });
  const fieldXs = spreadAcross(field.length, cfg.rear.lateralSpacingM);
  field.forEach((x, i) => {
    x.p.across = fieldXs[i];
    x.p.depth = cfg.rear.fieldDepthM;
    x.p.anchorAcross = null;
    x.p.supportClass = "rear";
    x.p.rearClass = x.cls.rearClass;
  });
  return placed;
}

function tubePositionsFor(frame, unit, center) {
  const cfg = SUPPORT_PLACEMENT.mortar;
  const tubes = (unit.weapons || []).filter((w) => String(w.id || "").startsWith("mortar")).reduce((n, w) => n + (Number(w.count) || 0), 0);
  if (tubes <= 0) return [];
  const local = frontLocalRight(frame, center);
  const depth = local.depthM - frame.distanceFromContactAxisM;
  const xs = spreadAcross(tubes, cfg.tubeSpacingM);
  return xs.map((dx) => {
    const pos = frontPlacement(frame, local.rightM + dx, depth, local.rightM);
    return { lat: r6(pos.lat), lon: r6(pos.lon) };
  });
}

/** AO стороны — полигон её зоны развёртывания. */
export function getSideAO(scenario, side) {
  if (!SIDES.includes(side)) throw new RangeError("Неизвестная сторона: " + side);
  const zone = deploymentZone(scenario, side);
  return {
    id: SUPPORT_PLACEMENT.ao.idPrefix + side,
    labelRu: SUPPORT_PLACEMENT.ao.labelRu,
    polygon: zone.polygon.map((p) => ({ lat: p.lat, lon: p.lon, ...(p.mgrs !== undefined ? { mgrs: p.mgrs } : {}) })),
  };
}

function supportMoveCheck(scenario, side, unit, position) {
  const structure = lookupStructure(scenario.setup.sides[side].structureId, scenario.setup);
  const cls = classifySupportUnit(unit, structure);
  const frame = deploymentFrame(scenario, side);
  const depth = depthBehindFrontM(frame, position);
  const inside = insideFrameZone(frame, position);
  if (cls.group === "mortar" || cls.group === "uav") {
    if (!inside) {
      return { ok: false, reasonRu: (cls.group === "mortar" ? "Миномёты" : "Расчёты БпЛА") + " можно ставить только внутри своего AO." };
    }
    return { ok: true, cls, depth };
  }
  if (cls.group === "rear") {
    if (depth < SUPPORT_PLACEMENT.rear.minDepthM - 1) {
      return { ok: false, reasonRu: "Тыловое подразделение нельзя ставить впереди переднего края." };
    }
    if (depth > SUPPORT_PLACEMENT.rear.maxDepthM + 1) {
      return { ok: false, reasonRu: "Тыловое подразделение нельзя ставить дальше " + Math.round(SUPPORT_PLACEMENT.rear.maxDepthM / 1000) + " км за передним краем." };
    }
    return { ok: true, cls, depth };
  }
  if (!inside) return { ok: false, reasonRu: "Позиция вне зоны развёртывания стороны." };
  return { ok: true, cls, depth };
}

function supportWarnings(scenario, side, units) {
  const structure = lookupStructure(scenario.setup.sides[side].structureId, scenario.setup);
  const frame = deploymentFrame(scenario, side);
  const cfg = SUPPORT_PLACEMENT;
  const warnings = [];
  const classified = units.map((u) => ({ u, cls: classifySupportUnit(u, structure), depth: depthBehindFrontM(frame, u.position), local: frontLocalRight(frame, u.position) }));
  for (const x of classified) {
    if (x.cls.group === "mortar" && (x.depth < cfg.mortar.depthMinM - 1 || x.depth > cfg.mortar.depthMaxM + 1)) {
      warnings.push((x.u.shortName || x.u.id) + ": миномёты в " + Math.round(x.depth) + " м от переднего края, норма " + cfg.mortar.depthMinM + "–" + cfg.mortar.depthMaxM + " м.");
    }
    if (x.cls.group === "uav" && (x.depth < cfg.uav.depthMinM - 1 || x.depth > cfg.uav.depthMaxM + 1)) {
      warnings.push((x.u.shortName || x.u.id) + ": расчёт БпЛА в " + Math.round(x.depth) + " м от переднего края, норма " + cfg.uav.depthMinM + "–" + cfg.uav.depthMaxM + " м.");
    }
    if (x.cls.group === "rear") {
      const band = cfg.rear.classes[x.cls.rearClass];
      if (band && (x.depth < band.depthMinM - 1 || x.depth > band.depthMaxM + 1)) {
        warnings.push((x.u.shortName || x.u.id) + ": " + band.labelRu + " в " + Math.round(x.depth) + " м от переднего края, норма " + band.depthMinM + "–" + band.depthMaxM + " м.");
      }
    }
  }
  const firing = classified.filter((x) => x.cls.group === "mortar" && x.cls.firing).sort((a, b) => b.local.rightM - a.local.rightM);
  for (let i = 0; i + 1 < firing.length; i++) {
    const gap = Math.abs(firing[i].local.rightM - firing[i + 1].local.rightM);
    if (gap > cfg.mortar.platoonSeparationMaxM + 1) {
      warnings.push("Миномётные взводы " + firing[i].u.id + " и " + firing[i + 1].u.id + ": расстояние " + Math.round(gap) + " м больше " + cfg.mortar.platoonSeparationMaxM + " м.");
    }
  }
  const uavs = classified.filter((x) => x.cls.group === "uav").sort((a, b) => b.local.rightM - a.local.rightM);
  for (let i = 0; i + 1 < uavs.length; i++) {
    const gap = distanceMeters(uavs[i].u.position, uavs[i + 1].u.position);
    if (gap < cfg.uav.spacingMinM - 1) {
      warnings.push("Расчёты БпЛА " + uavs[i].u.id + " и " + uavs[i + 1].u.id + ": расстояние " + Math.round(gap) + " м меньше " + cfg.uav.spacingMinM + " м.");
    }
  }
  return warnings;
}

export function layoutStructure(structure, templates, params = {}) {
  const P = { ...DEPLOY_DATA.placement, ...params };
  const N = DEPLOY_DATA.norms;
  const spreading = Number.isFinite(P.spreadT);
  const T = spreading ? Math.max(0, Math.min(1, P.spreadT)) : 0;
  const lerp = (a, b, t) => a + (b - a) * t;
  if (spreading) {
    const gap = lerp(N.platoon.intervalBetweenPlatoonsMinM, N.platoon.intervalBetweenPlatoonsMaxM, T);
    P.intervalBetweenPlatoonsM = gap;
    P.intervalBetweenCompaniesM = gap;
    P.squadFrontageM = N.squad.frontageMinM;
  }
  const sqF = Math.min(N.squad.frontageMaxM, Math.max(N.squad.frontageMinM, P.squadFrontageM));
  const inPlatoonStep = sqF + N.squad.intervalInPlatoonM;
  const placed = new Map();
  const companiesOut = [];
  const platoonsOut = [];
  const put = (n, across, depth, echelon, level, kind, companyId, platoonId) => {
    placed.set(n.id, { across, depth, echelon, level, kind, companyId: companyId ?? null, platoonId: platoonId ?? null });
  };

  // Взвод: возвращает { items, left, right } в координатах от правого края (across уменьшается влево).
  const layoutPlatoon = (pl, companyId, t = T) => {
    const squads = (pl.children || []).filter((c) => subtreeHasPersonnel(c));
    const items = [];
    const two = isTwoEchelons("platoon", templates) && squads.length >= 3;
    let squadStep = inPlatoonStep;
    const plSquadF = spreading ? lerp(N.squad.frontageMinM, N.squad.frontageMaxM, t) : sqF;
    if (spreading && squads.length) {
      const k = two ? squads.length - 1 : squads.length;
      if (k > 1) {
        const w = Math.max(N.platoon.frontageMinM, k * plSquadF + (k - 1) * N.squad.intervalInPlatoonM);
        squadStep = (Math.min(w, Math.max(N.platoon.frontageMaxM, (k - 1) * (sqF + N.squad.intervalInPlatoonM) + sqF)) - plSquadF) / (k - 1);
      }
    }
    if (!squads.length) {
      // Взвод — сам отряд (например, танковый): одна позиция.
      const leaves = [];
      const collect = (n) => { if ((Number(n.personnel?.current) || 0) > 0) leaves.push(n); for (const k of n.children || []) collect(k); };
      collect(pl);
      leaves.forEach((n, i) => items.push({ node: n, across: -i * inPlatoonStep, depth: 0, echelon: 1, kind: "squad", platoonId: pl.id }));
    } else {
      const forward = two ? squads.slice(0, squads.length - 1) : squads;
      forward.forEach((sq, i) => items.push({ node: sq, across: -i * squadStep, depth: 0, echelon: 1, kind: "squad", platoonId: pl.id }));
      if (two) {
        const rear = squads.slice(squads.length - 1);
        const mid = -((forward.length - 1) / 2) * squadStep;
        rear.forEach((sq, j) => items.push({ node: sq, across: mid - j * inPlatoonStep, depth: P.platoonSecondLineDepthM, echelon: 2, kind: "squad", platoonId: pl.id }));
      }
    }
    if ((Number(pl.personnel?.current) || 0) > 0 && squads.length) {
      // Управление взвода — за центром своих отделений, в пределах глубины взвода.
      const f0 = items.filter((x) => x.depth === 0);
      const c0 = (Math.max(...f0.map((x) => x.across)) + Math.min(...f0.map((x) => x.across))) / 2;
      const maxD = Math.max(...items.map((x) => x.depth));
      items.push({ node: pl, across: c0, depth: Math.min(maxD + 60, N.platoon.depthMaxM), echelon: 1, kind: "platoon_hq", platoonId: pl.id });
    }
    const fwd = items.filter((x) => x.depth === 0);
    // Границы для интервалов соответствуют проверке норм: расстояние между центрами минус 50 м.
    const right = Math.max(...fwd.map((x) => x.across)) + sqF / 2;
    const left = Math.min(...fwd.map((x) => x.across)) - sqF / 2;
    return { items, right, left, id: pl.id, companyId };
  };

  const layoutCompany = (co, t = T) => {
    const kids = (co.children || []).filter(subtreeHasPersonnel);
    const pls = kids.filter((c) => c.echelon === "platoon" && MANEUVER.has(c.role));
    const hqs = kids.filter((c) => !pls.includes(c));
    const items = [];
    if ((Number(co.personnel?.current) || 0) > 0) items.push({ node: co, across: 0, depth: 0, echelon: 1, kind: "squad", platoonId: null });
    const blocks = pls.map((pl) => layoutPlatoon(pl, co.id, t));
    let companyPlatoonGap = spreading
      ? lerp(N.platoon.intervalBetweenPlatoonsMinM, N.platoon.intervalBetweenPlatoonsMaxM, t)
      : P.intervalBetweenPlatoonsM;
    const coTplId = templates.byCompany?.[co.id] || templates.company;
    const two = (templateDef("company", coTplId)?.echelons === 2) && blocks.length >= 3;
    const forward = two ? blocks.slice(0, blocks.length - 1) : blocks;
    const rear = two ? blocks.slice(blocks.length - 1) : [];
    if (spreading && forward.length > 1) {
      const inner = forward.reduce((sum, b) => sum + b.right - b.left, 0);
      const gaps = forward.length - 1;
      if (inner + gaps * companyPlatoonGap > N.company.frontageMaxM + 1e-6) {
        const availableGap = (N.company.frontageMaxM - inner) / gaps;
        if (availableGap >= N.platoon.intervalBetweenPlatoonsMinM) {
          companyPlatoonGap = availableGap;
        } else if (t > 0) {
          let lo = 0, hi = t;
          for (let i = 0; i < DEPLOY_DATA.placement.spread.iterations; i++) {
            const mid = (lo + hi) / 2;
            const w = pls.filter((pl) => forward.some((b) => b.id === pl.id))
              .reduce((sum, pl) => { const b = layoutPlatoon(pl, co.id, mid); return sum + b.right - b.left; }, 0);
            if (w + gaps * N.platoon.intervalBetweenPlatoonsMinM <= N.company.frontageMaxM) lo = mid;
            else hi = mid;
          }
          return layoutCompany(co, lo);
        }
      }
    }
    let cursor = 0; // правый край следующего взвода
    let fwdRight = null;
    let fwdLeft = null;
    forward.forEach((b, i) => {
      const shift = cursor - b.right;
      b.items.forEach((it) => items.push({ ...it, across: it.across + shift }));
      if (fwdRight === null) fwdRight = cursor;
      fwdLeft = b.left + shift;
      cursor = fwdLeft - companyPlatoonGap;
    });
    if (fwdRight === null) { fwdRight = sqF / 2; fwdLeft = -sqF / 2; }
    const center = (fwdRight + fwdLeft) / 2;
    rear.forEach((b) => {
      // Второй эшелон роты — за промежутком между передовыми взводами, ближе к центру роты.
      const bc = (b.right + b.left) / 2;
      b.items.forEach((it) => items.push({ ...it, across: it.across + (center - bc), depth: it.depth + P.companySecondEchelonDepthM, echelon: 2, rearPlatoon: true }));
    });
    // КСП роты — за центром передовых взводов.
    const hqLeaves = [];
    for (const h of hqs) {
      const collect = (n) => { if ((Number(n.personnel?.current) || 0) > 0) hqLeaves.push(n); for (const k of n.children || []) collect(k); };
      collect(h);
    }
    hqLeaves.forEach((n, i) => items.push({ node: n, across: center + (i - (hqLeaves.length - 1) / 2) * DEPLOY_DATA.support.lateralStepM, depth: P.companyCpDepthM, echelon: 1, kind: "cp", platoonId: null }));
    items.forEach((it) => { it.companyId = co.id; });
    return { id: co.id, items, right: fwdRight, left: fwdLeft, blocks: blocks.map((b) => b.id) };
  };

  const support = [];
  const root = structure.root;
  const kids = (root.children || []).filter(subtreeHasPersonnel);
  const companies = kids.filter(isManeuverCompany);
  if (companies.length) {
    const blocks = companies.map((co) => layoutCompany(co));
    const two = isTwoEchelons("battalion", templates) && blocks.length >= 3;
    const forward = two ? blocks.slice(0, blocks.length - 1) : blocks;
    const rear = two ? blocks.slice(blocks.length - 1) : [];
    let cursor = 0;
    let fwdRight = null;
    let fwdLeft = null;
    let previousFirstLineLeft = null;
    forward.forEach((b) => {
      let shift = cursor - b.right;
      const firstLine = b.items.filter((it) => it.kind === "squad" && it.depth === 0);
      if (spreading && previousFirstLineLeft !== null && firstLine.length) {
        // Соседние взводы первой линии соблюдают общий интервал и на границе рот.
        const rightmost = Math.max(...firstLine.map((it) => it.across));
        const gap = previousFirstLineLeft - (rightmost + shift) - N.squad.frontageMinM;
        const bounded = Math.max(N.platoon.intervalBetweenPlatoonsMinM, Math.min(N.platoon.intervalBetweenPlatoonsMaxM, gap));
        shift += gap - bounded;
      }
      if (firstLine.length) previousFirstLineLeft = Math.min(...firstLine.map((it) => it.across)) + shift;
      b.items.forEach((it) => placed.set(it.node.id, { across: it.across + shift, depth: it.depth, echelon: it.echelon, platoonEchelon: it.rearPlatoon ? 2 : 1, companyEchelon: 1, level: it.kind === "cp" ? "company" : "platoon", kind: it.kind, companyId: it.companyId, platoonId: it.platoonId }));
      if (fwdRight === null) fwdRight = cursor;
      fwdLeft = b.left + shift;
      const companyGap = spreading
        ? Math.max(N.platoon.intervalBetweenPlatoonsMinM, Math.min(N.platoon.intervalBetweenPlatoonsMaxM, P.intervalBetweenCompaniesM))
        : P.intervalBetweenCompaniesM;
      cursor = fwdLeft - companyGap;
      companiesOut.push({ id: b.id, echelon: 1 });
    });
    const center = ((fwdRight ?? 0) + (fwdLeft ?? 0)) / 2;
    // Второй эшелон роты передней линии сдвигаем к центру батальона, чтобы между ротами сохранялся интервал.
    const rearShift = new Map();
    (!spreading && forward.length === 2 ? forward : []).forEach((b) => {
      const items = b.items.filter((it) => it.rearPlatoon);
      if (!items.length) return;
      const xs = items.map((it) => placed.get(it.node.id).across);
      const c = (Math.max(...xs) + Math.min(...xs)) / 2;
      const half = (Math.max(...xs) - Math.min(...xs)) / 2;
      const sign = c > center ? 1 : -1;
      const target = center + sign * (half + P.intervalBetweenCompaniesM / 2);
      rearShift.set(b.id, target - c);
    });
    if (!spreading && forward.length >= 3) {
      const centers = forward.map((b) => {
        const xs = b.items.filter((it) => !it.rearPlatoon && it.kind === "squad" && it.depth === 0).map((it) => placed.get(it.node.id).across);
        return { b, c: xs.length ? (Math.max(...xs) + Math.min(...xs)) / 2 : 0 };
      });
      for (const { b, c } of centers) {
        if (Math.abs(c - center) < 1) continue;
        const items = b.items.filter((it) => it.rearPlatoon);
        if (!items.length) continue;
        const dir = c > center ? -1 : 1;
        for (const it of items) placed.get(it.node.id).across += dir * P.intervalBetweenCompaniesM;
      }
    }
    for (const b of forward) {
      const sh = rearShift.get(b.id);
      if (sh === undefined) continue;
      for (const it of b.items) if (it.rearPlatoon) placed.get(it.node.id).across += sh;
    }
    const rearTotal = rear.reduce((sum, b) => sum + b.right - b.left, 0) + Math.max(0, rear.length - 1) * P.intervalBetweenCompaniesM;
    let rearCursor = rearTotal / 2;
    rear.forEach((b) => {
      let bc = (b.right + b.left) / 2;
      if (spreading && rear.length > 1) {
        const w = b.right - b.left;
        bc -= rearCursor - w / 2;
        rearCursor -= w + P.intervalBetweenCompaniesM;
      }
      b.items.forEach((it) => placed.set(it.node.id, { across: it.across + (center - bc), depth: it.depth + P.battalionSecondEchelonDepthM, echelon: Math.max(2, it.echelon), platoonEchelon: it.rearPlatoon ? 2 : 1, companyEchelon: 2, level: it.kind === "cp" ? "company" : "platoon", kind: it.kind, companyId: it.companyId, platoonId: it.platoonId }));
      companiesOut.push({ id: b.id, echelon: 2 });
    });
    for (const c of kids) if (!companies.includes(c)) support.push(c);
    if ((Number(root.personnel?.current) || 0) > 0) support.unshift(root);
    // Центрировать: середина фронта батальона в 0.
    for (const v of placed.values()) v.across -= center;
    var bnRight = (fwdRight ?? 0) - center;
    var bnLeft = (fwdLeft ?? 0) - center;
  } else {
    const b = root.echelon === "platoon" ? null : layoutCompany(root);
    if (b) {
      const center = (b.right + b.left) / 2;
      b.items.forEach((it) => placed.set(it.node.id, { across: it.across - center, depth: it.depth, echelon: it.echelon, level: "platoon", kind: it.kind, companyId: it.companyId, platoonId: it.platoonId }));
    } else {
      const pb = layoutPlatoon(root, null);
      const center = (pb.right + pb.left) / 2;
      pb.items.forEach((it) => placed.set(it.node.id, { across: it.across - center, depth: it.depth, echelon: it.echelon, level: "platoon", kind: it.kind, companyId: null, platoonId: it.platoonId }));
    }
  }

  // Обеспечение — за последним эшелоном, в пределах глубины батальона.
  let combatMax = 0;
  for (const v of placed.values()) if (v.kind === "squad" && v.depth > combatMax) combatMax = v.depth;
  const rows = new Map();
  for (const c of support) {
    const extra = DEPLOY_DATA.support.depthBehindLastEchelonM[c.role] ?? DEPLOY_DATA.support.defaultDepthBehindLastEchelonM;
    if (!rows.has(extra)) rows.set(extra, []);
    rows.get(extra).push(c);
  }
  const bnDepthMax = N.battalion.depthMaxM;
  for (const [extra, list] of rows) {
    list.forEach((c, i) => {
      const base = (i - (list.length - 1) / 2) * DEPLOY_DATA.support.lateralStepM * 2;
      const leaves = [];
      const collect = (n) => { if ((Number(n.personnel?.current) || 0) > 0) leaves.push(n); for (const k of n.children || []) collect(k); };
      collect(c);
      leaves.forEach((n, j) => placed.set(n.id, {
        across: base + (j - (leaves.length - 1) / 2) * DEPLOY_DATA.support.lateralStepM,
        depth: Math.min(combatMax + extra, bnDepthMax),
        echelon: 3, level: "support", kind: "support", companyId: null, platoonId: null,
      }));
    });
  }
  if (spreading) {
    const combat = [...placed.values()].filter((v) => v.kind !== "support");
    if (combat.length) {
      const right = Math.max(...combat.map((v) => v.across));
      const left = Math.min(...combat.map((v) => v.across));
      const width = Math.min(right - left, N.battalion.frontageMaxM);
      for (const list of rows.values()) {
        const leaves = [];
        const collect = (n) => { if ((Number(n.personnel?.current) || 0) > 0) leaves.push(n); for (const k of n.children || []) collect(k); };
        list.forEach(collect);
        const span = Math.max(
          Math.min(width, Math.max(0, leaves.length - 1) * DEPLOY_DATA.support.lateralStepM),
          width * DEPLOY_DATA.placement.spread.supportWidthFraction,
        );
        const bounded = Math.min(span, N.battalion.frontageMaxM - sqF);
        leaves.forEach((n, i) => {
          const v = placed.get(n.id);
          if (v) v.across = leaves.length > 1 ? (i / (leaves.length - 1) - 0.5) * bounded : 0;
        });
      }
    }
  }
  if (!spreading) adjustIntervals(placed, structure);
  applySupportPlacement(placed, structure);
  return placed;
}

// ---------------------------------------------------------------------------
// Применение к сценарию
// ---------------------------------------------------------------------------

function structureFor(setup, side, getStructure) {
  return getStructure(setup.sides[side].structureId, setup);
}

function moveUnit(u, pos) {
  const old = { lat: u.position.lat, lon: u.position.lon };
  const dEast = distanceMeters(old, { lat: old.lat, lon: pos.lon }) * (pos.lon >= old.lon ? 1 : -1);
  const dNorth = distanceMeters(old, { lat: pos.lat, lon: old.lon }) * (pos.lat >= old.lat ? 1 : -1);
  for (const s of u.soldiers || []) {
    if (!s) continue;
    const sp = s.position && Number.isFinite(s.position.lat) ? s.position : (Number.isFinite(s.lat) && Number.isFinite(s.lon) ? { lat: s.lat, lon: s.lon } : null);
    if (!sp) continue;
    const np = describePosition(bearingOffsetMeters(bearingOffsetMeters(sp, 90, dEast), 0, dNorth));
    const npos = { lat: r6(np.lat), lon: r6(np.lon) };
    if (s.position && typeof s.position === "object") s.position = { ...s.position, ...npos, ...(s.position.mgrs !== undefined ? { mgrs: np.mgrs } : {}) };
    if (Number.isFinite(s.lat) && Number.isFinite(s.lon)) { s.lat = npos.lat; s.lon = npos.lon; }
    if (s.mgrs !== undefined) s.mgrs = np.mgrs;
  }
  const desc = describePosition(pos);
  u.position = { lat: r6(desc.lat), lon: r6(desc.lon) };
  u.mgrs = desc.mgrs;
  if (u.eastingM !== undefined) u.eastingM = r1(desc.utm.eastingM);
  if (u.northingM !== undefined) u.northingM = r1(desc.utm.northingM);
  if (Number.isFinite(pos.facingBearingDeg)) u.sectorBearingDeg = r1(norm(pos.facingBearingDeg));
}

/**
 * Структурно разделяемое клонирование одного отряда при перемещении:
 * клонируются только поля позиции отряда и бойцов; тяжёлые поля бойцов (снаряжение, физика, символы) разделяются.
 */
function cloneUnitForMove(u) {
  const copy = {
    ...u,
    position: u.position ? { ...u.position } : u.position,
    soldiers: Array.isArray(u.soldiers)
      ? u.soldiers.map((s) => (s ? { ...s, ...(s.position && typeof s.position === "object" ? { position: { ...s.position } } : {}) } : s))
      : u.soldiers,
  };
  return copy;
}

function clonePhaseShallow(phase) {
  const sc = phase.scenario;
  const nextSc = {
    ...sc,
    units: Array.isArray(sc.units) ? sc.units.slice() : [],
    forces: sc.forces
      ? {
          ...sc.forces,
          zsu: sc.forces.zsu ? { ...sc.forces.zsu } : sc.forces.zsu,
          rf: sc.forces.rf ? { ...sc.forces.rf } : sc.forces.rf,
        }
      : sc.forces,
    deployment: sc.deployment
      ? {
          ...sc.deployment,
          sides: sc.deployment.sides ? { ...sc.deployment.sides } : {},
        }
      : sc.deployment,
  };
  return {
    schema: phase.schema,
    scenario: nextSc,
    setup: clone(phase.setup),
    zones: { zsu: phase.zones.zsu, rf: phase.zones.rf },
    manualMoves: {
      zsu: { ...(phase.manualMoves?.zsu || {}) },
      rf: { ...(phase.manualMoves?.rf || {}) },
    },
  };
}

/**
 * Расставить силы обеих сторон по шаблонам и применить ручные перемещения из setup.deployment.
 * scenario изменяется на месте и возвращается. getStructure(id, setup) — поиск штата.
 */

/**
 * Поставить выделенные бригадные инженерные подразделения в тыл своей стороны,
 * внутри её AO (трапеции развёртывания), рассредоточенно по данным supportPlacement.brigadeEngineer.
 * Глубина считается от переднего края стороны. Возвращает записи echelonByUnit.
 */
export function placeBrigadeEngineerSupport(scenario, side, units) {
  const cfg = SUPPORT_PLACEMENT.brigadeEngineer || {};
  const frame = deploymentFrame(scenario, side);
  const spacing = Number(cfg.lateralSpacingM) || SUPPORT_PLACEMENT.rear.lateralSpacingM;
  const depthMin = Number.isFinite(cfg.depthMinM) ? cfg.depthMinM : SUPPORT_PLACEMENT.rear.fieldDepthMinM;
  const depthMax = Number.isFinite(cfg.depthMaxM) ? cfg.depthMaxM : SUPPORT_PLACEMENT.rear.maxDepthM;
  const depthPref = Number.isFinite(cfg.depthM) ? cfg.depthM : (depthMin + depthMax) / 2;
  const others = scenario.units.filter((u) => u.side === side && !units.includes(u));
  const xs = spreadAcross(units.length, spacing);
  const records = {};
  const placedPos = [];
  units.forEach((u, i) => {
    const depths = [depthPref];
    for (let d = depthMin; d <= depthMax + 1e-6; d += 250) depths.push(d);
    const laterals = [xs[i]];
    for (let k = 1; k <= 12; k++) {
      laterals.push(xs[i] + k * spacing);
      laterals.push(xs[i] - k * spacing);
    }
    let chosen = null;
    outer: for (const depth of depths) {
      if (depth < depthMin - 1 || depth > depthMax + 1) continue;
      for (const across of laterals) {
        const pos = deploymentLatLon(scenario, side, across, frame.distanceFromContactAxisM + depth);
        if (!insideFrameZone(frame, pos)) continue;
        const behind = depthBehindFrontM(frame, pos);
        if (behind < depthMin - 1 || behind > depthMax + 1) continue;
        const crowded = [...others, ...placedPos.map((p) => ({ position: p }))].some((o) => distanceMeters(o.position, pos) < spacing * 0.75);
        if (crowded) continue;
        chosen = { pos, across, depth: behind };
        break outer;
      }
    }
    if (!chosen) {
      for (const depth of depths) {
        for (const across of laterals) {
          const pos = deploymentLatLon(scenario, side, across, frame.distanceFromContactAxisM + depth);
          if (!insideFrameZone(frame, pos)) continue;
          chosen = { pos, across, depth: depthBehindFrontM(frame, pos) };
          break;
        }
        if (chosen) break;
      }
    }
    if (!chosen) {
      const pos = deploymentLatLon(scenario, side, xs[i], frame.distanceFromContactAxisM + depthPref);
      chosen = { pos, across: xs[i], depth: depthBehindFrontM(frame, pos) };
    }
    moveUnit(u, chosen.pos);
    placedPos.push({ lat: u.position.lat, lon: u.position.lon });
    records[u.id] = {
      supportGroup: "rear",
      echelon: u.echelon,
      platoonEchelon: 2,
      companyEchelon: 2,
      level: "battalion",
      kind: "brigade_engineer",
      companyId: null,
      platoonId: null,
    };
  });
  return records;
}

export function applyBrigadeEngineerManualPositions(scenario, side, units) {
  const manual = scenario.setup?.deployment?.[side]?.positions || {};
  const rejected = [];
  for (const u of units) {
    const pos = manual[u.id];
    if (!pos) continue;
    const move = supportMoveCheck(scenario, side, u, pos);
    if (!move.ok) { rejected.push({ unitId: u.id, reasonRu: move.reasonRu }); continue; }
    moveUnit(u, pos);
  }
  return rejected;
}

export function applyDeploymentToScenario(scenario, getStructure) {
  const setup = scenario.setup;
  const deployment = { schema: SANDBOX_DEPLOYMENT_SCHEMA, sides: {} };
  for (const side of SIDES) {
    const frame = deploymentFrame(scenario, side);
    const templates = resolveSideTemplates(setup, side);
    const structure = structureFor(setup, side, getStructure);
    const units = scenario.units.filter((u) => u.side === side);
    const echelonByUnit = {};
    const placeWith = (placed) => {
      for (const u of units) {
        const p = placed.get(u.structureNodeId);
        if (!p) continue;
        const frontCoords = placeRecordedUnit(scenario, side, frame, u, p);
        const cls = classifySupportUnit(u, structure);
        const tubes = cls.group === "mortar" && cls.firing ? tubePositionsFor(frame, u, u.position) : null;
        echelonByUnit[u.id] = {
          ...frontCoords,
          ...(tubes && tubes.length ? { tubePositions: tubes } : {}),
          supportGroup: cls.group,
          ...(cls.rearClass ? { rearClass: cls.rearClass } : {}),
          echelon: p.echelon,
          platoonEchelon: p.platoonEchelon ?? (p.echelon === 2 ? 2 : 1),
          companyEchelon: p.companyEchelon ?? 1,
          level: p.level,
          kind: p.kind ?? null,
          companyId: p.companyId ?? null,
          platoonId: p.platoonId ?? null,
        };
      }
      separateUavByDepth(scenario, side, frame, structure, units, placed, echelonByUnit);
    };
    const search = searchPlacement(scenario, side, structure, templates, placeWith);
    const manual = setup.deployment?.[side]?.positions || {};
    const rejected = [];
    for (const [unitId, pos] of Object.entries(manual)) {
      const u = units.find((x) => x.id === unitId);
      if (!u) { rejected.push({ unitId, reasonRu: "Отряд не найден на этой стороне." }); continue; }
      const move = supportMoveCheck(scenario, side, u, pos);
      if (!move.ok) { rejected.push({ unitId, reasonRu: move.reasonRu }); continue; }
      moveUnit(u, pos);
    }
    deployment.sides[side] = {
      templates: { battalion: templates.battalion, company: templates.company, platoon: templates.platoon },
      templateSource: templates.source,
      posture: templates.posture,
      distanceFromContactAxisM: frame.distanceFromContactAxisM,
      zone: deploymentZone(scenario, side),
      echelonByUnit,
      rejectedManualMoves: rejected,
      placementParams: search.params,
      candidatesTried: search.tried,
    };
  }
  scenario.units = [...scenario.units.filter((u) => u.side === "zsu"), ...scenario.units.filter((u) => u.side === "rf")];
  scenario.forces.zsu.units = scenario.units.filter((u) => u.side === "zsu");
  scenario.forces.rf.units = scenario.units.filter((u) => u.side === "rf");
  scenario.deployment = deployment;
  return scenario;
}

// ---------------------------------------------------------------------------
// Фаза развёртывания для UI
// ---------------------------------------------------------------------------

/**
 * Создать фазу развёртывания из сценария (buildSandboxScenario).
 * Возвращает объект фазы; сценарий внутри не меняется до commitDeployment.
 */
export function createDeploymentPhase(scenario) {
  if (!scenario || !scenario.setup) throw new TypeError("createDeploymentPhase: ожидается сценарий Полигона.");
  const scShallow = {
    ...scenario,
    units: Array.isArray(scenario.units) ? scenario.units.slice() : [],
    forces: scenario.forces
      ? {
          ...scenario.forces,
          zsu: scenario.forces.zsu ? { ...scenario.forces.zsu } : scenario.forces.zsu,
          rf: scenario.forces.rf ? { ...scenario.forces.rf } : scenario.forces.rf,
        }
      : scenario.forces,
    deployment: scenario.deployment
      ? {
          ...scenario.deployment,
          sides: scenario.deployment.sides ? { ...scenario.deployment.sides } : {},
        }
      : scenario.deployment,
  };
  const phase = {
    schema: SANDBOX_DEPLOYMENT_SCHEMA,
    scenario: scShallow,
    setup: clone(scenario.setup),
    zones: { zsu: deploymentZone(scenario, "zsu"), rf: deploymentZone(scenario, "rf") },
    manualMoves: { zsu: clone(scenario.setup.deployment?.zsu?.positions || {}), rf: clone(scenario.setup.deployment?.rf?.positions || {}) },
  };
  return phase;
}

function findUnit(phase, unitId) {
  return phase.scenario.units.find((u) => u.id === unitId) || null;
}

/**
 * Проверка ручного перемещения (вызывается при перетаскивании). Ничего не меняет.
 * side — сторона, которая двигает; чужой отряд двигать нельзя.
 * → { ok, reasonRu, unitId, side, position, local: { acrossM, depthM } | null }
 */
export function validateDeploymentMove(phase, side, unitId, position) {
  const fail = (reasonRu) => ({ ok: false, reasonRu, unitId, side, position: position ?? null, local: null, warnings: [], normViolations: [] });
  if (!SIDES.includes(side)) return fail("Неизвестная сторона.");
  const u = findUnit(phase, unitId);
  if (!u) return fail("Отряд не найден.");
  if (u.side !== side) return fail("Можно перемещать только свои отряды.");
  if (!position || !Number.isFinite(position.lat) || !Number.isFinite(position.lon)) return fail("Нужна позиция { lat, lon }.");
  const chk = zoneContains(phase.scenario, side, position);
  const local = { acrossM: r1(chk.local.acrossM), depthM: r1(chk.local.depthM) };
  const move = supportMoveCheck(phase.scenario, side, u, position);
  if (!move.ok) return { ok: false, reasonRu: move.reasonRu, unitId, side, position: { lat: position.lat, lon: position.lon }, local, warnings: [], normViolations: [] };
  const norms = checkDeploymentNorms(phase, side, unitId, position);
  return { ok: true, reasonRu: null, unitId, side, position: { lat: r6(position.lat), lon: r6(position.lon) }, local, warnings: norms.warnings, normViolations: norms.violations };
}

/**
 * Пересчитать ВОП/РОП и районы задач по текущим позициям фазы (идемпотентно).
 * Объекты, которые assignStrongpointObjectives меняет на месте, сначала копируются,
 * чтобы исходная фаза оставалась нетронутой.
 */
function refreshPhaseStrongpoints(next) {
  const sc = next.scenario;
  if (!sc || !sc.sandboxVictory || !sc.sideTasks) return next;
  sc.sideTasks = clone(sc.sideTasks);
  sc.sandboxVictory = clone(sc.sandboxVictory);
  if (sc.doctrineConfig) sc.doctrineConfig = clone(sc.doctrineConfig);
  assignStrongpointObjectives(sc);
  return next;
}

/**
 * Ручное перемещение. Возвращает { ok, reasonRu, phase, check }; при отказе phase — исходная.
 * Использует структурное разделение (клонируется только перемещённый отряд; исходная phase не мутируется).
 */
export function moveDeploymentUnit(phase, side, unitId, position) {
  const check = validateDeploymentMove(phase, side, unitId, position);
  if (!check.ok) return { ok: false, reasonRu: check.reasonRu, phase, check };
  const next = clonePhaseShallow(phase);
  const idx = next.scenario.units.findIndex((x) => x.id === unitId);
  if (idx >= 0) {
    const moved = cloneUnitForMove(next.scenario.units[idx]);
    moveUnit(moved, check.position);
    next.scenario.units[idx] = moved;
  }
  next.manualMoves[side][unitId] = { lat: check.position.lat, lon: check.position.lon };
  refreshPhaseStrongpoints(next);
  return { ok: true, reasonRu: null, phase: next, check };
}

/**
 * Выбрать шаблон стороны на уровне level. Ручные перемещения этой стороны сбрасываются.
 * Обновляет и setup.deployment[side].templates, и scenario.deployment.sides[side] (templates, echelonByUnit).
 * Возвращает новую фазу без мутации исходной (структурное разделение для неизменённых отрядов).
 */
export function setDeploymentTemplate(phase, side, level, templateId) {
  if (!SIDES.includes(side)) throw new RangeError("Неизвестная сторона: " + side);
  if (!DEPLOYMENT_LEVELS.includes(level)) throw new RangeError("Уровень: battalion | company | platoon.");
  if (!templateDef(level, templateId)) throw new RangeError("Неизвестный шаблон " + templateId + " для уровня " + level);
  const next = clonePhaseShallow(phase);
  if (!next.setup.deployment) next.setup.deployment = {};
  if (!next.setup.deployment[side]) next.setup.deployment[side] = {};
  if (!next.setup.deployment[side].templates) next.setup.deployment[side].templates = {};
  next.setup.deployment[side].templates[level] = templateId;
  next.manualMoves[side] = {};
  next.setup.deployment[side].positions = {};

  // Клонируем только отряды выбранной стороны; отряды другой стороны разделяются без клонирования.
  const sideUnits = [];
  for (let i = 0; i < next.scenario.units.length; i++) {
    const u = next.scenario.units[i];
    if (u.side === side) {
      const cu = cloneUnitForMove(u);
      next.scenario.units[i] = cu;
      sideUnits.push(cu);
    }
  }

  const setup = next.setup;
  next.scenario.setup = clone(setup);
  const frame = deploymentFrame(next.scenario, side);
  const templates = resolveSideTemplates(setup, side);
  const structure = lookupStructure(setup.sides[side].structureId, setup);
  const echelonByUnit = {};
  const placeWith = (placed) => {
    for (const u of sideUnits) {
      const p = placed.get(u.structureNodeId);
      if (!p) continue;
      const frontCoords = placeRecordedUnit(next.scenario, side, frame, u, p);
      const cls = classifySupportUnit(u, structure);
      const tubes = cls.group === "mortar" && cls.firing ? tubePositionsFor(frame, u, u.position) : null;
      echelonByUnit[u.id] = {
        ...frontCoords,
        ...(tubes && tubes.length ? { tubePositions: tubes } : {}),
        supportGroup: cls.group,
        ...(cls.rearClass ? { rearClass: cls.rearClass } : {}),
        echelon: p.echelon,
        platoonEchelon: p.platoonEchelon ?? (p.echelon === 2 ? 2 : 1),
        companyEchelon: p.companyEchelon ?? 1,
        level: p.level,
        kind: p.kind ?? null,
        companyId: p.companyId ?? null,
        platoonId: p.platoonId ?? null,
      };
    }
    separateUavByDepth(next.scenario, side, frame, structure, sideUnits, placed, echelonByUnit);
  };
  const search = searchPlacement(next.scenario, side, structure, templates, placeWith);
  if (!next.scenario.deployment) next.scenario.deployment = { schema: SANDBOX_DEPLOYMENT_SCHEMA, sides: {} };
  if (!next.scenario.deployment.sides) next.scenario.deployment.sides = {};
  const prevSideDep = next.scenario.deployment.sides[side] || {};
  next.scenario.deployment.sides[side] = {
    ...prevSideDep,
    templates: { battalion: templates.battalion, company: templates.company, platoon: templates.platoon },
    templateSource: templates.source,
    posture: templates.posture,
    distanceFromContactAxisM: frame.distanceFromContactAxisM,
    zone: deploymentZone(next.scenario, side),
    echelonByUnit,
    rejectedManualMoves: [],
    placementParams: search.params,
    candidatesTried: search.tried,
  };
  refreshPhaseStrongpoints(next);
  return next;
}

/**
 * Внутренний (движковый) аксессор дистанции противника от оси — не включается в представление игрока.
 */
export function getEnemyAxisDistanceM(phase, side) {
  if (!SIDES.includes(side)) throw new RangeError("Неизвестная сторона: " + side);
  const enemy = other(side);
  const d = phase?.setup?.sides?.[enemy]?.distanceFromContactAxisM;
  return Number.isFinite(d) ? d : defaultDistanceFromContactAxisM();
}

/**
 * Представление развёртывания для одной стороны: своя зона, свои отряды, свои шаблоны.
 * Никаких данных противника в представлении игрока нет.
 */
export function getDeploymentView(phase, side) {
  if (!SIDES.includes(side)) throw new RangeError("Неизвестная сторона: " + side);
  const sc = phase.scenario;
  const frame = deploymentFrame(sc, side);
  const units = sc.units.filter((u) => u.side === side).map((u) => {
    const l = toLocal(frame, u.position);
    return {
      id: u.id,
      name: u.name,
      shortName: u.shortName,
      echelon: u.echelon,
      structureRole: u.structureRole,
      structureNodeId: u.structureNodeId,
      parentNodeId: u.parentNodeId,
      personnelCount: u.personnelCount,
      position: { lat: u.position.lat, lon: u.position.lon },
      mgrs: u.mgrs,
      local: { acrossM: r1(l.acrossM), depthM: r1(l.depthM) },
      deploymentEchelon: sc.deployment?.sides?.[side]?.echelonByUnit?.[u.id]?.echelon ?? null,
      manuallyMoved: Boolean(phase.manualMoves?.[side]?.[unitIdOf(u)]),
    };
  });
  const t = resolveSideTemplates(phase.setup, side);
  return {
    side,
    zone: deploymentZone(sc, side),
    units,
    templates: { battalion: t.battalion, company: t.company, platoon: t.platoon },
    posture: t.posture,
    availableTemplates: listDeploymentTemplates(),
    norms: (() => { const n = evaluateDeploymentNorms(sc, side); return { ok: n.ok, violations: n.violations, observation: n.checks.observation, cover: n.checks.cover }; })(),
    contactAxis: {
      center: clone(sc.location.center),
      axisBearingDeg: sc.location.axisBearingDeg,
      ...(Array.isArray(sc.location.contactAxis) ? { points: clone(sc.location.contactAxis) } : {}),
    },
  };
}
function unitIdOf(u) { return u.id; }

/**
 * Завершить развёртывание: настройка с ручными перемещениями и сценарий с итоговыми позициями
 * и пересчитанными по фактическим позициям опорными пунктами (ВОП/РОП).
 * → { setup, scenario }
 */
export function commitDeployment(phase) {
  assertDeploymentAxisLength(phase.scenario, phase.setup);
  const setup = clone(phase.setup);
  if (!setup.deployment) setup.deployment = {};
  for (const side of SIDES) {
    const pos = phase.manualMoves?.[side] || {};
    if (!setup.deployment[side]) setup.deployment[side] = {};
    if (Object.keys(pos).length) setup.deployment[side].positions = clone(pos);
    else delete setup.deployment[side].positions;
    if (!Object.keys(setup.deployment[side]).length) delete setup.deployment[side];
  }
  if (!Object.keys(setup.deployment).length) delete setup.deployment;
  const sc = phase.scenario;
  const units = sc.units.slice();
  const scenario = {
    ...sc,
    setup: clone(setup),
    units,
    forces: {
      ...sc.forces,
      zsu: { ...sc.forces.zsu, units: units.filter((u) => u.side === "zsu") },
      rf: { ...sc.forces.rf, units: units.filter((u) => u.side === "rf") },
    },
    sideTasks: sc.sideTasks ? clone(sc.sideTasks) : sc.sideTasks,
    sandboxVictory: sc.sandboxVictory ? clone(sc.sandboxVictory) : sc.sandboxVictory,
    doctrineConfig: sc.doctrineConfig ? clone(sc.doctrineConfig) : sc.doctrineConfig,
    deployment: sc.deployment ? clone(sc.deployment) : sc.deployment,
  };
  assignStrongpointObjectives(scenario);
  return { setup, scenario };
}

// ---------------------------------------------------------------------------
// Нормы, наблюдение и огневая связь
// ---------------------------------------------------------------------------

let losProvider = null;
let losCalls = 0;
const losCache = new Map();
const LOS_CACHE_LIMIT = 20000;
let defaultElev = null;

/**
 * Поставщик LOS для развёртывания: fn(observerPos, targetPos) → boolean.
 * null — реальная местность (модель рельефа по умолчанию + computeLineOfSight).
 */
export function setDeploymentLosProvider(fn) {
  if (fn !== null && fn !== undefined && typeof fn !== "function") throw new TypeError("setDeploymentLosProvider: ожидается функция или null.");
  losProvider = fn || null;
  losCache.clear();
}

export function getDeploymentLosStats() {
  return { calls: losCalls, cached: losCache.size };
}

function datasetElevation(ds, p) {
  if (!ds) return neutralElevationM();
  if (ds === defaultLocalTerrainDataset()) {
    if (!defaultElev) defaultElev = elevationAt;
    return defaultElev(p);
  }
  const ll = terrainPositionLatLon(p);
  const bounds = coverageOfDataset(ds);
  const points = (ds.controlPoints || []).filter((c) => Number.isFinite(c.elevationM) && Number.isFinite(c.eastingM) && Number.isFinite(c.northingM));
  if (!ll || !bounds || !Number.isFinite(bounds.utmZone) || !points.length) return neutralElevationM();
  const u = latLonToUtm(ll.lat, ll.lon, { zone: bounds.utmZone });
  let sum = 0, weights = 0;
  for (const c of points) {
    const d2 = (u.eastingM - c.eastingM) ** 2 + (u.northingM - c.northingM) ** 2;
    if (d2 < 1e-8) return c.elevationM;
    const w = 1 / (d2 * Math.sqrt(d2));
    sum += w * c.elevationM;
    weights += w;
  }
  return sum / weights;
}

function pairDataset(a, b) {
  const bbox = terrainBboxOfPoints([terrainPositionLatLon(a), terrainPositionLatLon(b)]);
  return bbox ? (localTerrainDatasetsForBbox(bbox)[0] || null) : null;
}

function realLos(a, b, ds) {
  if (ds === undefined) ds = pairDataset(a, b);
  if (!ds) {
    const flat = neutralElevationM();
    return Boolean(computeLineOfSight({
      observer: a,
      target: b,
      terrain: { elevationM: flat },
      observerGroundM: flat,
      targetGroundM: flat,
      observerStance: "prone",
      targetStance: "prone",
    }).hasLOS);
  }
  if (ds === defaultLocalTerrainDataset()) {
    if (!defaultElev) defaultElev = elevationAt;
    const res = computeLineOfSight({
      observer: a,
      target: b,
      terrain: { elevationAt: (x, y) => defaultElev(x, y) },
      observerGroundM: defaultElev(a),
      targetGroundM: defaultElev(b),
      observerStance: "prone",
      targetStance: "prone",
    });
    return Boolean(res.hasLOS);
  }
  const res = computeLineOfSight({
    observer: a,
    target: b,
    terrain: { elevationAt: (x, y) => (y ? datasetElevation(ds, y) : neutralElevationM()) },
    observerGroundM: datasetElevation(ds, a),
    targetGroundM: datasetElevation(ds, b),
    observerStance: "prone",
    targetStance: "prone",
  });
  return Boolean(res.hasLOS);
}

function posKey(p) {
  const q = DEPLOY_DATA.placement.search.losCachePrecisionM;
  return p.lat.toFixed(6) + "," + p.lon.toFixed(6) + "/" + q;
}

function observeWithTerrain(a, b, ds) {
  const ka = posKey(a), kb = posKey(b);
  const key = (losProvider ? "p|" : "r|" + (ds ? ds.id : "neutral") + "|") + (ka < kb ? ka + "|" + kb : kb + "|" + ka);
  if (losCache.has(key)) return losCache.get(key);
  const fn = losProvider || ((x, y) => realLos(x, y, ds));
  losCalls += 1;
  let ok = false;
  try { ok = Boolean(fn(a, b)) && Boolean(fn(b, a)); } catch { ok = false; }
  if (losCache.size >= LOS_CACHE_LIMIT) losCache.clear();
  losCache.set(key, ok);
  return ok;
}

/** Взаимное наблюдение: LOS в обе стороны, с кэшем. */
export function mutualObservation(a, b) {
  return observeWithTerrain(a, b, losProvider ? null : pairDataset(a, b));
}

function effectiveRangeOf(unit) {
  let best = 0;
  for (const w of unit.weapons || []) {
    if (!(Number(w.count) > 0)) continue;
    const prof = OVT.weapons[w.combatProfileId] || OVT.weapons[w.id];
    if (prof && Number.isFinite(prof.effectiveRangeM)) best = Math.max(best, prof.effectiveRangeM);
  }
  return best;
}

const SQUAD_ECHELONS = new Set(["squad", "platoon", "fireteam", "section"]);

function isSquadUnit(u, units = null) {
  if (!(u.structureRole && MANEUVER.has(u.structureRole) && SQUAD_ECHELONS.has(u.echelon))) return false;
  // Управление взвода (сам взвод с отделениями) — не позиция отделения.
  if (u.echelon === "platoon" && units && units.some((x) => x.parentNodeId === u.structureNodeId && x.echelon === "squad")) return false;
  return true;
}

/**
 * Проверка норм развёртывания стороны по текущим позициям.
 * units — отряды стороны с полями structureNodeId, echelon, structureRole, position, weapons.
 * meta — echelonByUnit из scenario.deployment (необязательно).
 * → { ok, violations: [{ code, unitIds, valueM?, limitM?, reasonRu }], checks: { observation: [...], cover: [...] } }
 */
export function evaluateDeploymentNorms(scenario, side, unitsOverride = null) {
  const frame = deploymentFrame(scenario, side);
  const N = DEPLOY_DATA.norms;
  const units = (unitsOverride || scenario.units.filter((u) => u.side === side));
  const structure = lookupStructure(scenario.setup.sides[side].structureId, scenario.setup);
  const parentOf = new Map();
  const nodeOf = new Map();
  walkNodes(structure.root, (n, parent) => { nodeOf.set(n.id, n); if (parent) parentOf.set(n.id, parent.id); });
  const ancestorAt = (nodeId, echelons) => {
    let cur = nodeId;
    while (cur) {
      const n = nodeOf.get(cur);
      if (n && echelons.includes(n.echelon)) return cur;
      cur = parentOf.get(cur);
    }
    return null;
  };
  const loc = new Map();
  for (const u of units) loc.set(u.id, knownPlacementCoordinate(scenario, side, frame, u) || frontLocalRight(frame, u.position));
  const squads = units.filter((u) => isSquadUnit(u, units));
  const violations = [];
  const observation = [];
  const cover = [];
  const battleTerrain = localTerrainDatasetsForBbox(terrainBboxOfInput(scenario));
  const battleDataset = battleTerrain[0] || null;
  const observe = (a, b) => observeWithTerrain(a, b, battleDataset);
  const add = (code, unitIds, reasonRu, valueM, limitM) => violations.push({ code, unitIds, reasonRu, ...(valueM !== undefined ? { valueM: r1(valueM) } : {}), ...(limitM !== undefined ? { limitM } : {}) });
  for (const u of units) {
    if (u.position && !insideFrameZone(frame, u.position)) {
      const cls = classifySupportUnit(u, structure);
      const depth = depthBehindFrontM(frame, u.position);
      const rearAllowed = cls.group === "rear" && depth >= SUPPORT_PLACEMENT.rear.minDepthM - 1 && depth <= SUPPORT_PLACEMENT.rear.maxDepthM + 1;
      if (!rearAllowed) add("outside_deployment_zone", [u.id], (u.shortName || u.id) + ": позиция вне зоны развёртывания стороны.");
    }
  }
  if (!squads.length) return { ok: violations.length === 0, violations, checks: { observation, cover } };

  const frontDepth = Math.min(...squads.map((u) => loc.get(u.id).depthM));
  const rights = squads.map((u) => loc.get(u.id).rightM);
  const bnFront = Math.max(...rights) - Math.min(...rights) + N.squad.frontageMinM;
  if (bnFront > N.battalion.frontageMaxM + 1) add("battalion_frontage", squads.map((u) => u.id), "Фронт батальона " + Math.round(bnFront) + " м больше " + N.battalion.frontageMaxM + " м.", bnFront, N.battalion.frontageMaxM);
  for (const u of units) {
    const d = loc.get(u.id).depthM - frontDepth;
    const cls = classifySupportUnit(u, structure);
    const depthLimit = cls.group === "rear" ? SUPPORT_PLACEMENT.rear.maxDepthM : cls.group === "uav" ? SUPPORT_PLACEMENT.uav.depthMaxM : N.battalion.depthMaxM;
    if (d > depthLimit + 1) add("battalion_depth", [u.id], (u.shortName || u.id) + ": глубина " + Math.round(d) + " м от передовых отделений больше " + depthLimit + " м.", d, depthLimit);
  }

  // Группы: роты и взводы.
  const byCompany = new Map();
  const byPlatoon = new Map();
  for (const u of squads) {
    const co = ancestorAt(u.structureNodeId, ["company", "battery"]);
    const pl = u.echelon === "platoon" ? u.structureNodeId : ancestorAt(u.structureNodeId, ["platoon"]);
    if (co) { if (!byCompany.has(co)) byCompany.set(co, []); byCompany.get(co).push(u); }
    if (pl) { if (!byPlatoon.has(pl)) byPlatoon.set(pl, []); byPlatoon.get(pl).push(u); }
  }
  const span = (list) => Math.max(...list.map((u) => loc.get(u.id).rightM)) - Math.min(...list.map((u) => loc.get(u.id).rightM));

  for (const [pl, list] of byPlatoon) {
    const f = span(list) + N.squad.frontageMinM;
    if (list.length > 1 && f < N.platoon.frontageMinM - 1) add("platoon_frontage_min", list.map((u) => u.id), "Взвод " + pl + ": фронт " + Math.round(f) + " м меньше " + N.platoon.frontageMinM + " м.", f, N.platoon.frontageMinM);
    if (f > N.platoon.frontageMaxM + 1) add("platoon_frontage_max", list.map((u) => u.id), "Взвод " + pl + ": фронт " + Math.round(f) + " м больше " + N.platoon.frontageMaxM + " м.", f, N.platoon.frontageMaxM);
    const depths = list.map((u) => loc.get(u.id).depthM);
    const dep = Math.max(...depths) - Math.min(...depths);
    if (dep > N.platoon.depthMaxM + 1) add("platoon_depth", list.map((u) => u.id), "Взвод " + pl + ": глубина " + Math.round(dep) + " м больше " + N.platoon.depthMaxM + " м.", dep, N.platoon.depthMaxM);
    // Интервал между отделениями одного взвода в одной линии.
    const sorted = [...list].sort((a, b) => loc.get(b.id).rightM - loc.get(a.id).rightM);
    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i], b = sorted[i + 1];
      if (Math.abs(loc.get(a.id).depthM - loc.get(b.id).depthM) > 1) continue;
      const gap = loc.get(a.id).rightM - loc.get(b.id).rightM - N.squad.frontageMinM;
      if (gap < N.squad.intervalInPlatoonM - 1) add("squad_interval", [a.id, b.id], "Отделения " + (a.shortName || a.id) + " и " + (b.shortName || b.id) + " одного взвода: интервал " + Math.round(gap) + " м меньше " + N.squad.intervalInPlatoonM + " м.", gap, N.squad.intervalInPlatoonM);
    }
  }

  for (const [co, list] of byCompany) {
    const f = span(list) + N.squad.frontageMinM;
    if (f > N.company.frontageMaxM + 1) add("company_frontage", list.map((u) => u.id), "Рота " + co + ": фронт " + Math.round(f) + " м больше " + N.company.frontageMaxM + " м.", f, N.company.frontageMaxM);
    const depths = list.map((u) => loc.get(u.id).depthM);
    const dep = Math.max(...depths) - Math.min(...depths);
    if (dep > N.company.depthMaxM + 1) add("company_depth", list.map((u) => u.id), "Рота " + co + ": глубина " + Math.round(dep) + " м больше " + N.company.depthMaxM + " м.", dep, N.company.depthMaxM);
    const coFront = Math.min(...depths);
    const fwd = list.filter((u) => loc.get(u.id).depthM <= coFront + 1);
    for (const cp of units.filter((u) => ancestorAt(u.structureNodeId, ["company", "battery"]) === co && (u.structureRole === "hq" || u.isHq))) {
      const d = Math.min(...fwd.map((s) => distanceMeters(cp.position, s.position)));
      if (d > N.company.cpMaxDistanceM + 1) add("company_cp", [cp.id], "КСП роты " + co + " в " + Math.round(d) + " м от передовых отделений, больше " + N.company.cpMaxDistanceM + " м.", d, N.company.cpMaxDistanceM);
    }
  }

  // Исключение только для двух тыловых групп, расположенных за разными передовыми подразделениями.
  // Первая линия, в том числе границы соседних рот, проверяется без исключений.
  const rearSupportGroup = (u) => {
    const d = loc.get(u.id).depthM;
    if (d <= frontDepth + 1) return null;
    const pl = u.echelon === "platoon" ? u.structureNodeId : ancestorAt(u.structureNodeId, ["platoon"]);
    if (!pl) return null;
    if ((byPlatoon.get(pl) || []).some((v) => loc.get(v.id).depthM < d - 50)) return "platoon:" + pl;
    const co = ancestorAt(u.structureNodeId, ["company", "battery"]);
    if (co && (byCompany.get(co) || []).some((v) => loc.get(v.id).depthM < d - 50)) return "company:" + co;
    return null;
  };

  // Интервалы между отделениями разных взводов одной линии и взаимное наблюдение соседей по фронту.
  const lineKey = (u) => Math.round(loc.get(u.id).depthM / 25);
  const lines = new Map();
  for (const u of squads) {
    const k = lineKey(u);
    if (!lines.has(k)) lines.set(k, []);
    lines.get(k).push(u);
  }
  for (const list of lines.values()) {
    const sorted = [...list].sort((a, b) => loc.get(b.id).rightM - loc.get(a.id).rightM);
    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i], b = sorted[i + 1];
      const plA = a.echelon === "platoon" ? a.structureNodeId : ancestorAt(a.structureNodeId, ["platoon"]);
      const plB = b.echelon === "platoon" ? b.structureNodeId : ancestorAt(b.structureNodeId, ["platoon"]);
      const gap = loc.get(a.id).rightM - loc.get(b.id).rightM - N.squad.frontageMinM;
      const supportA = rearSupportGroup(a), supportB = rearSupportGroup(b);
      const separatedRear = plA !== plB && supportA !== null && supportB !== null && supportA !== supportB;
      if (plA !== plB) {
        if (gap < N.platoon.intervalBetweenPlatoonsMinM - 1) add("platoon_interval_min", [a.id, b.id], "Соседние отделения разных взводов: интервал " + Math.round(gap) + " м меньше " + N.platoon.intervalBetweenPlatoonsMinM + " м.", gap, N.platoon.intervalBetweenPlatoonsMinM);
        if (!separatedRear && gap > N.platoon.intervalBetweenPlatoonsMaxM + 1) add("platoon_interval_max", [a.id, b.id], "Соседние отделения разных взводов: интервал " + Math.round(gap) + " м больше " + N.platoon.intervalBetweenPlatoonsMaxM + " м.", gap, N.platoon.intervalBetweenPlatoonsMaxM);
      }
      if (separatedRear) continue;
      const seen = observe(a.position, b.position);
      observation.push({ a: a.id, b: b.id, ok: seen });
      if (!seen) add("observation", [a.id, b.id], "Соседние отделения " + (a.shortName || a.id) + " и " + (b.shortName || b.id) + " не видят друг друга.");
    }
  }

  // Вторая линия: видит и достаёт огнём поддерживаемые отделения первой линии.
  for (const u of squads) {
    const du = loc.get(u.id).depthM;
    if (du <= frontDepth + 50) continue;
    const pl = u.echelon === "platoon" ? u.structureNodeId : ancestorAt(u.structureNodeId, ["platoon"]);
    const co = ancestorAt(u.structureNodeId, ["company", "battery"]);
    let supported = squads.filter((s) => s.id !== u.id && loc.get(s.id).depthM < du - 50 && (s.echelon === "platoon" ? s.structureNodeId : ancestorAt(s.structureNodeId, ["platoon"])) === pl);
    if (!supported.length) supported = squads.filter((s) => s.id !== u.id && loc.get(s.id).depthM < du - 50 && ancestorAt(s.structureNodeId, ["company", "battery"]) === co);
    if (!supported.length) supported = squads.filter((s) => s.id !== u.id && loc.get(s.id).depthM <= frontDepth + 50);
    const range = effectiveRangeOf(u);
    let seenAny = false;
    let coverAny = false;
    for (const s of supported) {
      const seen = observe(u.position, s.position);
      const d = distanceMeters(u.position, s.position);
      if (seen) seenAny = true;
      if (seen && d <= range) coverAny = true;
    }
    cover.push({ unitId: u.id, observes: seenAny, covers: coverAny, effectiveRangeM: range });
    if (!seenAny) add("second_line_observation", [u.id], (u.shortName || u.id) + " во второй линии не видит первую линию.");
    else if (!coverAny) add("second_line_cover", [u.id], (u.shortName || u.id) + " во второй линии не достаёт первую линию огнём (дальность основного вооружения " + range + " м).");
  }
  const compression = shortFrontViolation(scenario, side, frame, structure);
  if (compression) violations.push(compression);
  return { ok: violations.length === 0, violations, checks: { observation, cover } };
}

function shortFrontViolation(scenario, side, frame, structure) {
  const N = DEPLOY_DATA.norms;
  const length = placementFront(frame).total;
  const templates = resolveSideTemplates(scenario.setup.sides ? scenario.setup : {}, side);
  const nominal = Math.min(N.battalion.frontageMaxM, frontWidthOf(layoutStructure(structure, templates, { spreadT: 1 })));
  if (!(nominal > length + 1)) return null;
  const profile = STRUCTURES_DATA.sideProfiles[side];
  const units = scenario.units.filter((u) => u.side === side && isSquadUnit(u));
  return {
    code: "front_too_short",
    unitIds: units.map((u) => u.id),
    valueM: r1(length),
    limitM: r1(Math.min(nominal, N.battalion.frontageMaxM)),
    reasonRu: "Сторона «" + profile.labelRu + "»: передний край " + Math.round(length) + " м короче требуемого фронта батальона ("
      + Math.round(nominal) + " м); построение уплотнено в пределах норм.",
  };
}

function walkNodes(n, fn, parent = null) {
  fn(n, parent);
  for (const c of n.children || []) walkNodes(c, fn, n);
}

/**
 * Подогнать интервалы между соседними позициями разных взводов в одной линии:
 * если интервал больше нормы, внешняя группа (взвод второй линии роты) сдвигается к центру.
 */
function adjustIntervals(placed, structure) {
  const N = DEPLOY_DATA.norms;
  const parentOf = new Map();
  const nodeOf = new Map();
  walkNodes(structure.root, (n, p) => { nodeOf.set(n.id, n); if (p) parentOf.set(n.id, p.id); });
  const anc = (id, echs) => { let c = id; while (c) { const n = nodeOf.get(c); if (n && echs.includes(n.echelon)) return c; c = parentOf.get(c); } return null; };
  const isSq = (id) => {
    const n = nodeOf.get(id);
    if (!n || !MANEUVER.has(n.role) || !SQUAD_ECHELONS.has(n.echelon)) return false;
    if (n.echelon === "platoon" && (n.children || []).some((c) => c.echelon === "squad")) return false;
    return true;
  };
  for (let iter = 0; iter < 6; iter++) {
    let changed = false;
    const lines = new Map();
    for (const [id, p] of placed) {
      if (!isSq(id) || p.kind !== "squad") continue;
      const k = Math.round(p.depth / 25);
      if (!lines.has(k)) lines.set(k, []);
      lines.get(k).push(id);
    }
    for (const ids of lines.values()) {
      ids.sort((a, b) => placed.get(b).across - placed.get(a).across);
      for (let i = 0; i < ids.length - 1; i++) {
        const a = ids[i], b = ids[i + 1];
        const pa = placed.get(a), pb = placed.get(b);
        const plA = anc(a, ["platoon"]) ?? a, plB = anc(b, ["platoon"]) ?? b;
        if (plA === plB) continue;
        const gap = pa.across - pb.across - N.squad.frontageMinM;
        if (gap <= N.platoon.intervalBetweenPlatoonsMaxM + 0.5) continue;
        const excess = gap - N.platoon.intervalBetweenPlatoonsMaxM;
        // Сдвигаем группу второй линии (echelon 2 на уровне роты) к соседу.
        const moveGroup = (anchorId, dir) => {
          const p0 = placed.get(anchorId);
          const pl = anc(anchorId, ["platoon"]) ?? anchorId;
          for (const [id, p] of placed) {
            if ((anc(id, ["platoon"]) ?? id) === pl && Math.abs(p.depth - p0.depth) < 400 && p.kind !== "support") p.across += dir * excess;
          }
        };
        if (pa.echelon >= 2 && Math.abs(pa.across) >= Math.abs(pb.across)) moveGroup(a, -1);
        else if (pb.echelon >= 2) moveGroup(b, 1);
        else if (pa.echelon >= 2) moveGroup(a, -1);
        else continue;
        changed = true;
      }
    }
    if (!changed) break;
  }
}

/**
 * Предупреждения о нарушении норм при ручном перемещении. Ничего не меняет и не отклоняет.
 * → { warnings: [reasonRu], violations: [...] }
 */
export function checkDeploymentNorms(phase, side, unitId, position) {
  if (!SIDES.includes(side)) return { warnings: [], violations: [] };
  const units = phase.scenario.units.filter((u) => u.side === side).map((u) => (u.id === unitId && position && Number.isFinite(position.lat)
    ? { ...u, position: { lat: position.lat, lon: position.lon } }
    : u));
  const res = evaluateDeploymentNorms(phase.scenario, side, units);
  const mine = res.violations.filter((v) => v.unitIds.includes(unitId));
  const extra = supportWarnings(phase.scenario, side, units).filter((w) => w.includes(unitId) || units.some((u) => u.id === unitId && w.includes(u.shortName || u.id)));
  return { warnings: [...mine.map((v) => v.reasonRu), ...extra], violations: mine };
}

function candidateParams() {
  const P = DEPLOY_DATA.placement;
  const N = DEPLOY_DATA.norms;
  const S = P.search;
  const base = {
    squadFrontageM: P.squadFrontageM,
    intervalBetweenPlatoonsM: P.intervalBetweenPlatoonsM,
    intervalBetweenCompaniesM: P.intervalBetweenCompaniesM,
    platoonSecondLineDepthM: P.platoonSecondLineDepthM,
    companySecondEchelonDepthM: P.companySecondEchelonDepthM,
    battalionSecondEchelonDepthM: P.battalionSecondEchelonDepthM,
    companyCpDepthM: P.companyCpDepthM,
  };
  const out = [base];
  const variants = [];
  for (let d = S.frontStepM; d <= N.platoon.intervalBetweenPlatoonsMaxM; d += S.frontStepM) {
    for (const sgn of [-1, 1]) {
      const v = base.intervalBetweenPlatoonsM + sgn * d;
      if (v >= N.platoon.intervalBetweenPlatoonsMinM && v <= N.platoon.intervalBetweenPlatoonsMaxM) variants.push({ intervalBetweenPlatoonsM: v });
    }
  }
  for (let d = S.depthStepM; d <= N.platoon.depthMaxM; d += S.depthStepM) {
    for (const sgn of [-1, 1]) {
      const v = base.platoonSecondLineDepthM + sgn * d;
      if (v >= 50 && v <= N.platoon.depthMaxM) variants.push({ platoonSecondLineDepthM: v });
    }
  }
  for (let d = S.depthStepM; d <= N.company.depthMaxM; d += S.depthStepM) {
    for (const sgn of [-1, 1]) {
      const v = base.companySecondEchelonDepthM + sgn * d;
      if (v >= 100 && v <= N.company.depthMaxM) variants.push({ companySecondEchelonDepthM: v });
    }
  }
  for (let d = S.frontStepM; d <= 300; d += S.frontStepM) {
    for (const sgn of [-1, 1]) {
      const v = base.intervalBetweenCompaniesM + sgn * d;
      if (v >= N.platoon.intervalBetweenPlatoonsMinM && v <= N.platoon.intervalBetweenPlatoonsMaxM) variants.push({ intervalBetweenCompaniesM: v });
    }
  }
  for (const v of variants) out.push({ ...base, ...v });
  return out.slice(0, S.maxCandidates);
}

const activePlacementCoords = new WeakMap();

function recordPlacementCoordinate(scenario, side, frame, u, p, map) {
  if (!frame.isPolyline) return;
  map.set(u.id, {
    lat: u.position.lat, lon: u.position.lon,
    rightM: p.across, depthM: frame.distanceFromContactAxisM + p.depth,
  });
}

function coordinateMapFor(scenario, side) {
  if (!activePlacementCoords.has(scenario)) activePlacementCoords.set(scenario, new Map());
  const sides = activePlacementCoords.get(scenario);
  if (!sides.has(side)) sides.set(side, new Map());
  return sides.get(side);
}

function knownPlacementCoordinate(scenario, side, frame, u) {
  if (!frame.isPolyline || !u?.position) return null;
  const active = activePlacementCoords.get(scenario)?.get(side);
  let c = active?.get(u.id);
  if (!active) {
    const saved = scenario.deployment?.sides?.[side]?.echelonByUnit?.[u.id]?.frontCoords;
    if (Array.isArray(saved) && saved.length === 4) c = { rightM: saved[0], depthM: saved[1], lat: saved[2], lon: saved[3] };
  }
  if (!c || c.lat !== u.position.lat || c.lon !== u.position.lon) return null;
  return { rightM: c.rightM, depthM: c.depthM };
}


function uavAdjacentMin(units) {
  let min = Infinity;
  for (let i = 0; i + 1 < units.length; i++) min = Math.min(min, distanceMeters(units[i].position, units[i + 1].position));
  return min;
}

/** Если излом сжимает интервал расчётов БпЛА, разнести их по глубине внутри 1,5–4 км. */
function separateUavByDepth(scenario, side, frame, structure, units, placed, echelonByUnit) {
  const cfg = SUPPORT_PLACEMENT.uav;
  const list = units.filter((u) => {
    const p = placed.get(u.structureNodeId);
    return p && p.supportClass === "uav";
  }).sort((a, b) => placed.get(b.structureNodeId).across - placed.get(a.structureNodeId).across || String(a.id).localeCompare(String(b.id)));
  if (list.length < 2 || uavAdjacentMin(list) >= cfg.spacingMinM - 1) return;
  const patterns = [];
  const lo = cfg.depthMinM, hi = cfg.depthMaxM, mid = cfg.depthM;
  for (let delta = 200; delta <= hi - lo; delta += 100) {
    const a = Math.max(lo, mid - delta / 2), b = Math.min(hi, mid + delta / 2);
    patterns.push(list.map((_, i) => (i % 2 === 0 ? a : b)));
    patterns.push(list.map((_, i) => (i % 2 === 0 ? b : a)));
  }
  let best = null;
  for (const depths of patterns) {
    const saved = list.map((u) => ({ u, pos: { ...u.position }, depth: placed.get(u.structureNodeId).depth }));
    let inside = true;
    list.forEach((u, i) => {
      const p = placed.get(u.structureNodeId);
      p.depth = depths[i];
      const pos = placeSpreadUnit(frame, p);
      if (!insideFrameZone(frame, pos)) inside = false;
      moveUnit(u, pos);
    });
    const score = uavAdjacentMin(list);
    const better = !best
      || (score >= cfg.spacingMinM - 1 && best.score < cfg.spacingMinM - 1)
      || (score >= cfg.spacingMinM - 1 && best.score >= cfg.spacingMinM - 1 && Math.abs(score - cfg.spacingTargetM) < Math.abs(best.score - cfg.spacingTargetM) - 1e-6)
      || (score < cfg.spacingMinM - 1 && best.score < cfg.spacingMinM - 1 && score > best.score + 1e-6);
    if (inside && better) {
      best = { score, depths: depths.slice(), positions: list.map((u) => ({ lat: u.position.lat, lon: u.position.lon })) };
    }
    saved.forEach((s) => {
      placed.get(s.u.structureNodeId).depth = s.depth;
      moveUnit(s.u, s.pos);
    });
    if (best && best.score >= cfg.spacingMinM - 1 && best.score <= cfg.spacingTargetM + 200) break;
  }
  if (!best || best.score <= uavAdjacentMin(list) + 1) return;
  list.forEach((u, i) => {
    const p = placed.get(u.structureNodeId);
    p.depth = best.depths[i];
    moveUnit(u, best.positions[i]);
    const prev = echelonByUnit[u.id] || {};
    echelonByUnit[u.id] = { ...prev, frontCoords: [r1(p.across), r1(frame.distanceFromContactAxisM + p.depth), u.position.lat, u.position.lon] };
  });
}

function placeRecordedUnit(scenario, side, frame, u, p) {
  const pos = placeSpreadUnit(frame, p);
  moveUnit(u, pos);
  const map = coordinateMapFor(scenario, side);
  map.delete(u.id);
  const expected = frontPlacement(frame, p.across, p.depth, p.anchorAcross ?? null);
  if (distanceMeters(u.position, expected) <= 0.3) {
    recordPlacementCoordinate(scenario, side, frame, u, p, map);
  }
  return map.has(u.id)
    ? { frontCoords: [r1(p.across), r1(frame.distanceFromContactAxisM + p.depth), u.position.lat, u.position.lon] }
    : {};
}

/** Детерминированный перебор: первый вариант без нарушений; иначе вариант с наименьшим числом нарушений. */
function searchPlacement(scenario, side, structure, templates, placeWith) {
  const previous = activePlacementCoords.get(scenario);
  activePlacementCoords.set(scenario, new Map([[side, new Map()]]));
  try {
    return searchSpreadPlacement(scenario, side, structure, templates, placeWith);
  } finally {
    if (previous) activePlacementCoords.set(scenario, previous);
    else activePlacementCoords.delete(scenario);
  }
}

function searchSpreadPlacement(scenario, side, structure, templates, placeWith) {
  const cands = candidateParams();
  const frame = deploymentFrame(scenario, side);
  const spread = spreadFactorFor(structure, templates, frame);
  let best = null;
  let tried = 0;
  const seen = new Set();
  for (let i = 0; i < cands.length; i++) {
    const candidate = cands[i];
    // Дополнительные варианты меняют глубину, сохраняя распределение по фронту.
    const spreadT = spread.t;
    const pl = DEPLOY_DATA.norms.platoon;
    const gap = pl.intervalBetweenPlatoonsMinM + (pl.intervalBetweenPlatoonsMaxM - pl.intervalBetweenPlatoonsMinM) * spreadT;
    const params = { ...candidate, intervalBetweenPlatoonsM: gap, intervalBetweenCompaniesM: gap, spreadT };
    const key = JSON.stringify(params);
    if (seen.has(key)) continue;
    seen.add(key);
    tried += 1;
    const placed = assignPlacementAnchors(layoutStructure(structure, templates, params));
    placeWith(placed);
    const res = evaluateDeploymentNorms(scenario, side);
    const violations = res.violations.filter((v) => v.code !== "front_too_short");
    if (!violations.length) return { params, tried, violations: [] };
    if (!best || violations.length < best.count) best = { params, count: violations.length, placed };
  }
  if (best) placeWith(best.placed);
  return { params: best ? best.params : cands[0], tried, violations: best ? best.count : 0 };
}
