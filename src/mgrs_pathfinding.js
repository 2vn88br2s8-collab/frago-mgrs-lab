// Непрерывная метрическая маршрутизация в координатах UTM/MGRS (без гексов и без сеточной привязки результата).
// Препятствия: здания (полигоны + радиус зазора объекта), заборы/стены, реки (только мосты/броды),
// железные дороги и насыпи (техника — только через переезд), крутые склоны по DEM.
// Поиск: граф видимости по вершинам расширенных препятствий + детерминированная решётка точек для рельефа/укрытий,
// Дейкстра по времени (или по времени с весом открытости при preferCover), затем спрямление пути.
// Полностью детерминировано.

import { readFileSync } from "node:fs";
import { describePosition, toUtm, utmToLatLon, latLonToUtm } from "./mgrs.js";
import { computeMaxSpeedMps, createPhysicalEntity } from "./physics_model.js";
import { effectiveVehicleMass, evaluateSlopePassability } from "./physical_los.js";

const PROFILES = JSON.parse(readFileSync(new URL("../data/physical_profiles.json", import.meta.url), "utf8"));
const PF = PROFILES.pathfinding ?? {};
const EPS = 1e-7;
const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const DEG = Math.PI / 180;

// ------------------------------------------------------------------ геометрия

function normPos(pos) {
  if (pos && typeof pos === "object" && !pos.utm && !pos.pose
      && typeof pos.easting === "number" && typeof pos.northing === "number" && pos.zone !== undefined
      && typeof pos.eastingM !== "number") {
    pos = { zone: pos.zone, hemisphere: pos.hemisphere ?? "N", eastingM: pos.easting, northingM: pos.northing };
  }
  return toUtm(pos);
}

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

function orient(a, b, c) { return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x); }

function onSeg(a, b, p) {
  return Math.min(a.x, b.x) - EPS <= p.x && p.x <= Math.max(a.x, b.x) + EPS
    && Math.min(a.y, b.y) - EPS <= p.y && p.y <= Math.max(a.y, b.y) + EPS;
}

function segmentsIntersect(a, b, c, d) {
  const o1 = orient(a, b, c); const o2 = orient(a, b, d);
  const o3 = orient(c, d, a); const o4 = orient(c, d, b);
  if (((o1 > EPS && o2 < -EPS) || (o1 < -EPS && o2 > EPS)) && ((o3 > EPS && o4 < -EPS) || (o3 < -EPS && o4 > EPS))) return true;
  if (Math.abs(o1) <= EPS && onSeg(a, b, c)) return true;
  if (Math.abs(o2) <= EPS && onSeg(a, b, d)) return true;
  if (Math.abs(o3) <= EPS && onSeg(c, d, a)) return true;
  if (Math.abs(o4) <= EPS && onSeg(c, d, b)) return true;
  return false;
}

/** Параметр t вдоль ab пересечения с cd, либо null. Для коллинеарных — null (касание обрабатывается выборкой). */
function intersectionT(a, b, c, d) {
  const r = { x: b.x - a.x, y: b.y - a.y };
  const s = { x: d.x - c.x, y: d.y - c.y };
  const den = r.x * s.y - r.y * s.x;
  if (Math.abs(den) < 1e-12) return null;
  const t = ((c.x - a.x) * s.y - (c.y - a.y) * s.x) / den;
  const u = ((c.x - a.x) * r.y - (c.y - a.y) * r.x) / den;
  if (t < -EPS || t > 1 + EPS || u < -EPS || u > 1 + EPS) return null;
  return Math.min(1, Math.max(0, t));
}

function pointSegDist(p, a, b) {
  const dx = b.x - a.x; const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2 : 0;
  t = Math.min(1, Math.max(0, t));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function segSegDist(a, b, c, d) {
  if (segmentsIntersect(a, b, c, d)) return 0;
  return Math.min(pointSegDist(a, c, d), pointSegDist(b, c, d), pointSegDist(c, a, b), pointSegDist(d, a, b));
}

function pointInPoly(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]; const b = poly[j];
    if (pointSegDist(p, a, b) <= EPS) return true; // граница считается внутри
    if ((a.y > p.y) !== (b.y > p.y)) {
      const x = a.x + ((p.y - a.y) * (b.x - a.x)) / (b.y - a.y);
      if (p.x < x) inside = !inside;
    }
  }
  return inside;
}

function polyEdges(poly) {
  const e = [];
  for (let i = 0; i < poly.length; i++) e.push([poly[i], poly[(i + 1) % poly.length]]);
  return e;
}

function segPolyDist(a, b, poly) {
  if (pointInPoly(a, poly) || pointInPoly(b, poly)) return 0;
  let m = Infinity;
  for (const [c, d] of polyEdges(poly)) m = Math.min(m, segSegDist(a, b, c, d));
  return m;
}

function distToPolyline(p, line) {
  let m = Infinity;
  for (let i = 0; i + 1 < line.length; i++) m = Math.min(m, pointSegDist(p, line[i], line[i + 1]));
  return m;
}

/** Выпуклая оболочка (Эндрю). */
function convexHull(pts) {
  const p = [...pts].sort((a, b) => a.x - b.x || a.y - b.y);
  if (p.length <= 2) return p;
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower = [];
  for (const q of p) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop(); lower.push(q); }
  const upper = [];
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop(); upper.push(q); }
  lower.pop(); upper.pop();
  return lower.concat(upper);
}

/** Расширение выпуклого полигона на r со скруглёнными углами (описанный многоугольник => зазор не меньше r). */
function offsetConvex(poly, r, arcStepDeg = 15) {
  const hull = convexHull(poly);
  if (r <= 0) return hull;
  // ориентация CCW
  let area = 0;
  for (let i = 0; i < hull.length; i++) { const a = hull[i]; const b = hull[(i + 1) % hull.length]; area += a.x * b.y - b.x * a.y; }
  const h = area < 0 ? [...hull].reverse() : hull;
  const n = h.length;
  const out = [];
  const rr = r / Math.cos((arcStepDeg * DEG) / 2); // радиус описанной дуги
  for (let i = 0; i < n; i++) {
    const prev = h[(i - 1 + n) % n]; const cur = h[i]; const next = h[(i + 1) % n];
    let a1 = Math.atan2(cur.y - prev.y, cur.x - prev.x) - Math.PI / 2; // внешняя нормаль входящего ребра (CCW => правая)
    let a2 = Math.atan2(next.y - cur.y, next.x - cur.x) - Math.PI / 2;
    let delta = a2 - a1;
    while (delta < 0) delta += 2 * Math.PI;
    while (delta >= 2 * Math.PI) delta -= 2 * Math.PI;
    const steps = Math.max(1, Math.ceil((delta / DEG) / arcStepDeg));
    for (let s = 0; s <= steps; s++) {
      const a = a1 + (delta * s) / steps;
      out.push({ x: cur.x + rr * Math.cos(a), y: cur.y + rr * Math.sin(a) });
    }
  }
  return out;
}

// ------------------------------------------------------------------ профили

function moverInfo(profileId) {
  const id = profileId ?? "soldier";
  const p = PROFILES.profiles[id];
  if (!p) throw new RangeError("Unknown physical profile: " + id);
  const isVehicle = p.kind === "vehicle";
  const kin = p.kinematics ?? {};
  const inf = PF.infantry ?? {};
  return {
    id,
    profile: p,
    isVehicle,
    kind: p.kind,
    gear: isVehicle ? (kin.runningGear ?? "tracked") : "foot",
    clearanceM: isVehicle ? (kin.clearanceRadiusM ?? p.widthM / 2 + 0.5) : (p.clearanceRadiusM ?? inf.clearanceRadiusM ?? 0.45),
    maxClimbDeg: isVehicle ? (kin.maxClimbDeg ?? kin.maxSlopeDeg ?? 30) : (p.maxClimbDeg ?? inf.maxClimbDeg ?? 50),
    maxSideSlopeDeg: isVehicle ? (kin.maxSideSlopeDeg ?? 25) : (p.maxSideSlopeDeg ?? inf.maxSideSlopeDeg ?? 45),
  };
}

export function clearanceRadiusM(profileId) { return moverInfo(profileId).clearanceM; }

function fenceRule(fenceType, mover) {
  const f = (PF.fences ?? {})[fenceType];
  if (!f) throw new RangeError("Unknown fence type: " + fenceType);
  if (!mover.isVehicle) return { mode: f.infantry ?? "impassable", def: f };
  return { mode: f[mover.gear] ?? "impassable", def: f };
}

// ------------------------------------------------------------------ подготовка сцены

function toLocalFactory(origin) {
  return (pos) => {
    const u = normPos(pos);
    let e = u.eastingM; let n = u.northingM;
    if (u.zone !== origin.zone || (u.hemisphere ?? "N") !== origin.hemisphere) {
      const ll = utmToLatLon(u.zone, u.hemisphere ?? "N", u.eastingM, u.northingM);
      const re = latLonToUtm(ll.lat, ll.lon, { zone: origin.zone });
      e = re.eastingM; n = re.northingM;
    }
    return { x: e - origin.eastingM, y: n - origin.northingM };
  };
}

function asPolygon(o, toLocal) {
  const pts = o.polygon ?? o.points ?? o;
  return pts.map(toLocal);
}

function asLine(o, toLocal) {
  const pts = o.points ?? o.line ?? o;
  return pts.map(toLocal);
}

// ------------------------------------------------------------------ основной поиск

/**
 * Поиск маршрута.
 * req: {
 *   start, goal, profileId, loadKg, gait, surface,
 *   buildings: [{ id, polygon: [pos] }],
 *   fences: [{ id, type: "light_wood"|"wire"|"concrete_wall", points: [pos] }],
 *   rivers: [{ id, polygon: [pos] }],
 *   crossings: [{ id, type: "bridge"|"ford", polygon | points, widthM, depthM, allowedProfiles }],
 *   railways: [{ id, type: "railway"|"embankment", points }],
 *   levelCrossings: [{ id, points | polygon, widthM }],
 *   coverAreas: [{ id, polygon }], coverLines: [{ id, points, radiusM }],
 *   elevationAt: (eastingM, northingM) => m,
 *   preferCover, cellM, bounds: { minE, minN, maxE, maxN } (локальные смещения не используются — абсолютные UTM)
 * }
 */
export function findPath(req = {}) {
  const mover = moverInfo(req.profileId);
  const surfaceReq = req.surface ?? "dirt";
  // груз техники: payloadKg или loadRatio (по умолчанию 0 — прежнее поведение)
  const loadInfo = mover.isVehicle ? effectiveVehicleMass(mover.id, { surface: surfaceReq, payloadKg: req.payloadKg, loadRatio: req.loadRatio }) : null;
  if (loadInfo) {
    mover.maxClimbDeg = loadInfo.effectiveMaxClimbDeg;
    mover.maxSideSlopeDeg = loadInfo.effectiveMaxSideSlopeDeg;
    mover.massRatio = loadInfo.massRatio;
  }
  const startU = normPos(req.start);
  const origin = { zone: startU.zone, hemisphere: startU.hemisphere ?? "N", eastingM: startU.eastingM, northingM: startU.northingM };
  const toLocal = toLocalFactory(origin);
  const S = { x: 0, y: 0 };
  const Gt = toLocal(req.goal);
  const surface = surfaceReq;

  const buildings = (req.buildings ?? []).map((b, i) => ({ id: b.id ?? "building_" + i, poly: asPolygon(b, toLocal) }));
  const fences = (req.fences ?? []).map((f, i) => ({ id: f.id ?? "fence_" + i, type: f.type ?? "light_wood", line: asLine(f, toLocal) }));
  const rivers = (req.rivers ?? []).map((r, i) => ({ id: r.id ?? "river_" + i, poly: asPolygon(r, toLocal) }));
  const corridorPoly = (c) => {
    if (c.polygon) return asPolygon(c, toLocal);
    const line = asLine(c, toLocal);
    const w = (c.widthM ?? 8) / 2;
    // прямоугольник вокруг отрезка (для ломаной — выпуклая оболочка расширенных точек)
    const pts = [];
    for (let i = 0; i + 1 < line.length; i++) {
      const a = line[i]; const b = line[i + 1];
      const L = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const nx = (-(b.y - a.y) / L) * w; const ny = ((b.x - a.x) / L) * w;
      const ex = ((b.x - a.x) / L) * w; const ey = ((b.y - a.y) / L) * w;
      pts.push({ x: a.x + nx - ex, y: a.y + ny - ey }, { x: a.x - nx - ex, y: a.y - ny - ey }, { x: b.x + nx + ex, y: b.y + ny + ey }, { x: b.x - nx + ex, y: b.y - ny + ey });
    }
    return convexHull(pts);
  };
  const fordLimit = PF.fordMaxDepthM?.[mover.id] ?? (mover.isVehicle ? 1.0 : 1.0);
  const crossings = (req.crossings ?? []).map((c, i) => {
    const depthOk = c.type !== "ford" || (c.depthM ?? 0) <= (c.maxDepthM ?? fordLimit) + EPS && (c.depthM ?? 0) <= fordLimit + EPS;
    const allowed = !c.allowedProfiles || c.allowedProfiles.includes(mover.id) || (!mover.isVehicle && c.allowedProfiles.includes("infantry"));
    return { id: c.id ?? "crossing_" + i, type: c.type ?? "bridge", poly: corridorPoly(c), usable: depthOk && allowed };
  }).filter((c) => c.usable);
  const railways = (req.railways ?? []).map((r, i) => ({ id: r.id ?? "railway_" + i, type: r.type ?? "railway", line: asLine(r, toLocal), poly: r.polygon ? asPolygon(r, toLocal) : null }));
  const levelCrossings = (req.levelCrossings ?? []).map((c, i) => ({ id: c.id ?? "level_crossing_" + i, type: "level_crossing", poly: corridorPoly({ widthM: 10, ...c }) }));
  const coverAreas = (req.coverAreas ?? []).map((c, i) => ({ id: c.id ?? "cover_" + i, poly: asPolygon(c, toLocal) }));
  const coverLines = (req.coverLines ?? []).map((c, i) => ({ id: c.id ?? "coverline_" + i, line: asLine(c, toLocal), radiusM: c.radiusM ?? PF.cover?.corridorRadiusM ?? 10 }));
  const buildingCoverDist = PF.cover?.buildingCoverDistanceM ?? 12;

  const elevationAt = typeof req.elevationAt === "function" ? req.elevationAt : null;
  const elev = (p) => (elevationAt ? elevationAt(origin.eastingM + p.x, origin.northingM + p.y) : 0);

  const clr = mover.clearanceM;

  // --- проверки точек
  const inWater = (p) => rivers.some((r) => pointInPoly(p, r.poly));
  const onCrossing = (p) => crossings.some((c) => pointInPoly(p, c.poly));
  const blockedByBuilding = (p) => buildings.some((b) => {
    if (pointInPoly(p, b.poly)) return true;
    for (const [c, d] of polyEdges(b.poly)) if (pointSegDist(p, c, d) < clr - 1e-6) return true;
    return false;
  });

  const fail = (reason) => ({
    found: false, reason, profileId: mover.id, waypoints: [], totalDistanceM: 0, totalTimeS: 0, etaSec: 0,
    crossedFences: [], usedCrossings: [], crossedObstacles: [], bypassedObstacles: [],
    coverFraction: 0, exposedDistanceM: 0, fuelLiters: 0, fatigueDelta: 0, elevationGainM: 0,
  });

  if (loadInfo && loadInfo.overloaded) return { ...fail("overloaded"), payloadKg: loadInfo.payloadKg, loadRatio: loadInfo.loadRatio, totalMassKg: loadInfo.totalMassKg, overloaded: true };
  if (blockedByBuilding(S) || blockedByBuilding(Gt)) return fail("start or goal inside building clearance");
  if ((inWater(S) && !onCrossing(S)) || (inWater(Gt) && !onCrossing(Gt))) return fail("start or goal in water");

  // --- область поиска
  const allPts = [S, Gt];
  for (const b of buildings) allPts.push(...b.poly);
  for (const f of fences) allPts.push(...f.line);
  for (const r of rivers) allPts.push(...r.poly);
  for (const r of railways) { allPts.push(...r.line); if (r.poly) allPts.push(...r.poly); }
  for (const c of crossings) allPts.push(...c.poly);
  for (const c of levelCrossings) allPts.push(...c.poly);
  for (const c of coverAreas) allPts.push(...c.poly);
  for (const c of coverLines) allPts.push(...c.line);
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (const p of allPts) { minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y); }
  const span = Math.max(maxX - minX, maxY - minY, 1);
  // при наличии DEM запас больше: крутой холм может перекрывать прямой коридор, и объезд идёт в стороне
  const margin = req.marginM ?? (elevationAt ? Math.max(80, span * 0.5) : Math.max(30, span * 0.15));
  minX -= margin; minY -= margin; maxX += margin; maxY += margin;
  if (req.bounds) {
    const b = req.bounds;
    if (typeof b.minEasting === "number") minX = Math.max(minX, b.minEasting - origin.eastingM);
    if (typeof b.maxEasting === "number") maxX = Math.min(maxX, b.maxEasting - origin.eastingM);
    if (typeof b.minNorthing === "number") minY = Math.max(minY, b.minNorthing - origin.northingM);
    if (typeof b.maxNorthing === "number") maxY = Math.min(maxY, b.maxNorthing - origin.northingM);
    minX = Math.min(minX, S.x, Gt.x); maxX = Math.max(maxX, S.x, Gt.x);
    minY = Math.min(minY, S.y, Gt.y); maxY = Math.max(maxY, S.y, Gt.y);
  }

  // --- узлы
  const nodes = [];
  const addNode = (p, tag) => { nodes.push({ x: p.x, y: p.y, tag }); return nodes.length - 1; };
  addNode(S, "start");
  addNode(Gt, "goal");

  const expanded = buildings.map((b) => ({ ...b, exp: offsetConvex(b.poly, clr + 0.02) }));
  for (const b of expanded) for (const v of b.exp) addNode(v, "building");

  // концы заборов: точки обхода за торцами
  const endpointNodes = (line, extra) => {
    const out = [];
    const ends = [[line[0], line[1]], [line[line.length - 1], line[line.length - 2]]];
    for (const [end, inner] of ends) {
      const L = Math.hypot(end.x - inner.x, end.y - inner.y) || 1;
      const ux = (end.x - inner.x) / L; const uy = (end.y - inner.y) / L;
      for (const off of [extra, extra + 3]) {
        out.push({ x: end.x + ux * off, y: end.y + uy * off });
        // боковые точки у торца
        out.push({ x: end.x + ux * off - uy * off, y: end.y + uy * off + ux * off });
        out.push({ x: end.x + ux * off + uy * off, y: end.y + uy * off - ux * off });
      }
    }
    return out;
  };
  for (const f of fences) {
    for (const v of f.line) addNode(v, "fence_vertex");
    for (const p of endpointNodes(f.line, clr + 0.5)) addNode(p, "fence_end");
  }
  for (const r of railways) for (const p of endpointNodes(r.line, clr + 0.5)) addNode(p, "railway_end");
  const portalPoints = (poly) => {
    const c = { x: 0, y: 0 };
    for (const p of poly) { c.x += p.x / poly.length; c.y += p.y / poly.length; }
    const pts = [c];
    for (const v of poly) pts.push({ x: c.x + (v.x - c.x) * 1.15, y: c.y + (v.y - c.y) * 1.15 });
    // середины рёбер, вынесенные наружу
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i]; const b = poly[(i + 1) % poly.length];
      const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      pts.push({ x: c.x + (m.x - c.x) * 1.2, y: c.y + (m.y - c.y) * 1.2 });
    }
    return pts;
  };
  for (const c of crossings) for (const p of portalPoints(c.poly)) addNode(p, "crossing");
  for (const c of levelCrossings) for (const p of portalPoints(c.poly)) addNode(p, "level_crossing");

  // решётка (квадратная, в метрах) — для рельефа, укрытий и обходов
  let cell = req.cellM ?? PF.defaultCellM ?? 4;
  const needLattice = true;
  if (needLattice) {
    const maxNodes = req.maxLatticeNodes ?? 24000;
    while (((maxX - minX) / cell + 1) * ((maxY - minY) / cell + 1) > maxNodes) cell *= 1.5;
    const ox = Math.floor(minX / cell) * cell;
    const oy = Math.floor(minY / cell) * cell;
    for (let x = ox; x <= maxX + EPS; x += cell) {
      for (let y = oy; y <= maxY + EPS; y += cell) addNode({ x, y }, "lattice");
    }
  }

  // фильтрация узлов
  const valid = nodes.map((p) => {
    if (p.x < minX - EPS || p.x > maxX + EPS || p.y < minY - EPS || p.y > maxY + EPS) return false;
    if (blockedByBuilding(p)) return false;
    if (inWater(p) && !onCrossing(p)) return false;
    return true;
  });
  valid[0] = true; valid[1] = true;

  // --- оценка сегмента
  const baseSpeed = (() => {
    if (typeof req.speedMps === "number") return req.speedMps;
    const ent = createPhysicalEntity({ profileId: mover.id });
    const v = computeMaxSpeedMps(ent, surface, 0, { gait: req.gait ?? "walk" });
    const v0 = v > 0 ? v : 1.0;
    // гружёная машина медленнее и на ровном: скорость ~ 1/sqrt(полной массы / базовой)
    return loadInfo ? v0 / Math.sqrt(loadInfo.massRatio) : v0;
  })();

  const sampleStep = Math.min(1, cell / 2);

  function inCover(p) {
    for (const c of coverAreas) if (pointInPoly(p, c.poly)) return true;
    for (const c of coverLines) if (distToPolyline(p, c.line) <= c.radiusM) return true;
    for (const b of buildings) {
      if (pointInPoly(p, b.poly)) return true;
      for (const [c, d] of polyEdges(b.poly)) if (pointSegDist(p, c, d) <= buildingCoverDist) return true;
    }
    return false;
  }

  function slopeCheck(a, b, len) {
    if (!elevationAt) return { ok: true, factor: 1 };
    const n = Math.max(1, Math.ceil(len / 2));
    const ux = (b.x - a.x) / len; const uy = (b.y - a.y) / len;
    let prev = elev(a);
    let worst = 0;
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
      const e = elev(p);
      const horiz = len / n;
      const grade = Math.atan2(e - prev, horiz) / DEG;
      prev = e;
      const pm = { x: a.x + (b.x - a.x) * (t - 0.5 / n), y: a.y + (b.y - a.y) * (t - 0.5 / n) };
      const w = 2;
      const l = elev({ x: pm.x - uy * w, y: pm.y + ux * w });
      const r = elev({ x: pm.x + uy * w, y: pm.y - ux * w });
      const side = Math.atan2(l - r, 2 * w) / DEG;
      if (mover.isVehicle) {
        const ps = evaluateSlopePassability(mover.id, { climbDeg: Math.abs(grade), sideSlopeDeg: side, surface, payloadKg: req.payloadKg, loadRatio: req.loadRatio });
        if (!ps.passable) return { ok: false };
      } else if (Math.abs(grade) > mover.maxClimbDeg + 1e-9) return { ok: false };
      worst = Math.max(worst, grade);
    }
    let factor = 1;
    if (worst > 0) factor = Math.max(0.2, 1 - worst * (mover.isVehicle ? 0.03 : 0.035));
    if (mover.isVehicle && worst > 0) {
      // скорость в гору падает с грузом: запас до эффективного предельного подъёма
      const margin = clamp01(1 - worst / Math.max(mover.maxClimbDeg, 1e-6));
      factor *= Math.max(0.15, 0.4 + 0.6 * margin) / Math.max(0.15, 0.4 + 0.6 * clamp01(1 - worst / 30));
    }
    return { ok: true, factor };
  }

  function evalSegment(a, b) {
    const len = dist(a, b);
    if (len < EPS) return { ok: true, len: 0, time: 0, exposed: 0, fences: [], railways: [], crossings: [], level: [] };
    // здания
    for (const bl of buildings) {
      if (segPolyDist(a, b, bl.poly) < clr - 1e-6) return { ok: false, why: "building" };
    }
    // реки: выборка
    const n = Math.max(2, Math.ceil(len / sampleStep));
    let exposed = 0;
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
      if (inWater(p) && !onCrossing(p)) return { ok: false, why: "river" };
      if (i < n) {
        const tm = (i + 0.5) / n;
        const pm = { x: a.x + (b.x - a.x) * tm, y: a.y + (b.y - a.y) * tm };
        if (!inCover(pm)) exposed += len / n;
      }
    }
    // заборы
    const crossedF = [];
    let extraTime = 0;
    for (const f of fences) {
      let hit = false;
      for (let i = 0; i + 1 < f.line.length; i++) if (segmentsIntersect(a, b, f.line[i], f.line[i + 1])) { hit = true; break; }
      if (!hit) continue;
      const rule = fenceRule(f.type, mover);
      if (rule.mode === "impassable") return { ok: false, why: "fence" };
      crossedF.push({ id: f.id, type: f.type, mode: rule.mode });
      if (!mover.isVehicle) {
        const inf = PF.infantry ?? {};
        extraTime += (inf.fenceVaultTimeS ?? 6) + 1 / (inf.fenceCrossSpeedMps ?? 0.4) - 1 / baseSpeed;
      } else {
        extraTime += (rule.def.breachTimeS ?? 4) + (1 / ((rule.def.breachSpeedFactor ?? 0.35) * baseSpeed) - 1 / baseSpeed) * Math.max(1, clr * 2);
      }
    }
    // железные дороги / насыпи
    const crossedR = [];
    const usedLevel = [];
    for (const r of railways) {
      const hits = [];
      for (let i = 0; i + 1 < r.line.length; i++) {
        const t = intersectionT(a, b, r.line[i], r.line[i + 1]);
        if (t !== null) hits.push(t);
        else if (segmentsIntersect(a, b, r.line[i], r.line[i + 1])) hits.push(0.5);
      }
      if (r.poly && (pointInPoly(a, r.poly) || pointInPoly(b, r.poly) || polyEdges(r.poly).some(([c, d]) => segmentsIntersect(a, b, c, d)))) hits.push(0.5);
      if (!hits.length) continue;
      let viaLevel = true;
      for (const t of hits) {
        const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
        const lc = levelCrossings.find((c) => pointInPoly(p, c.poly));
        if (lc) { if (!usedLevel.includes(lc.id)) usedLevel.push(lc.id); } else viaLevel = false;
      }
      if (viaLevel) continue;
      if (mover.isVehicle) return { ok: false, why: "railway" };
      crossedR.push({ id: r.id, type: r.type });
      const inf = PF.infantry ?? {};
      extraTime += (inf.railwayCrossTimeS ?? 8) + 2 / (inf.railwayCrossSpeedMps ?? 0.5) - 2 / baseSpeed;
    }
    const slope = slopeCheck(a, b, len);
    if (!slope.ok) return { ok: false, why: "slope" };
    const time = len / (baseSpeed * slope.factor) + Math.max(0, extraTime);
    // использованные переправы: сегмент проходит через воду внутри коридора
    const used = [];
    for (const c of crossings) {
      let inC = false; let inW = false;
      for (let i = 0; i <= n; i++) {
        const t = i / n;
        const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
        if (pointInPoly(p, c.poly)) { inC = true; if (inWater(p)) inW = true; }
      }
      if (inC && inW) used.push({ id: c.id, type: c.type });
    }
    return { ok: true, len, time, exposed, fences: crossedF, railways: crossedR, crossings: used, level: usedLevel };
  }

  // --- граф: соседи в радиусе
  const radius = req.neighborRadiusM ?? cell * 2.9;
  const buckets = new Map();
  const key = (ix, iy) => ix + ":" + iy;
  nodes.forEach((p, i) => {
    if (!valid[i]) return;
    const k = key(Math.floor(p.x / radius), Math.floor(p.y / radius));
    if (!buckets.has(k)) buckets.set(k, []);
    buckets.get(k).push(i);
  });
  const neighborsOf = (i) => {
    const p = nodes[i];
    const ix = Math.floor(p.x / radius); const iy = Math.floor(p.y / radius);
    const out = [];
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      const arr = buckets.get(key(ix + dx, iy + dy));
      if (!arr) continue;
      for (const j of arr) {
        if (j === i) continue;
        if (dist(p, nodes[j]) <= radius + EPS) out.push(j);
      }
    }
    // старт/цель могут быть далеко от решётки? нет, решётка покрывает область. Но спец-узлы соединяем в радиусе.
    out.sort((a, b) => a - b);
    return out;
  };

  const preferCover = !!req.preferCover;
  const exposureWeight = req.exposureWeight ?? PF.cover?.exposureWeight ?? 2.5;
  const cache = new Map();
  const segInfo = (i, j) => {
    const a = Math.min(i, j); const b = Math.max(i, j);
    const k = a * nodes.length + b;
    if (!cache.has(k)) cache.set(k, evalSegment(nodes[a], nodes[b]));
    return cache.get(k);
  };
  const edgeCost = (info) => (preferCover ? info.time + exposureWeight * (info.exposed / baseSpeed) : info.time);

  // Дейкстра
  const N = nodes.length;
  const g = new Float64Array(N).fill(Infinity);
  const prev = new Int32Array(N).fill(-1);
  const done = new Uint8Array(N);
  g[0] = 0;
  const heap = [];
  const less = (a, b) => a.c < b.c || (a.c === b.c && a.i < b.i);
  const push = (item) => {
    heap.push(item);
    let k = heap.length - 1;
    while (k > 0) { const par = (k - 1) >> 1; if (less(heap[k], heap[par])) { [heap[k], heap[par]] = [heap[par], heap[k]]; k = par; } else break; }
  };
  const pop = () => {
    const top = heap[0]; const last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let k = 0;
      for (;;) {
        const l = 2 * k + 1; const r = 2 * k + 2; let m = k;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === k) break;
        [heap[k], heap[m]] = [heap[m], heap[k]]; k = m;
      }
    }
    return top;
  };
  push({ c: 0, i: 0 });
  while (heap.length) {
    const { i } = pop();
    if (done[i]) continue;
    done[i] = 1;
    if (i === 1) break;
    for (const j of neighborsOf(i)) {
      if (done[j]) continue;
      const info = segInfo(i, j);
      if (!info.ok) continue;
      const ng = g[i] + edgeCost(info);
      if (ng < g[j] - 1e-12) { g[j] = ng; prev[j] = i; push({ c: ng, i: j }); }
    }
  }
  if (!Number.isFinite(g[1])) return fail("no passable route");

  let idxPath = [];
  for (let i = 1; i !== -1; i = prev[i]) idxPath.push(i);
  idxPath.reverse();
  let pts = idxPath.map((i) => ({ x: nodes[i].x, y: nodes[i].y }));

  // --- спрямление: жадно, если прямой сегмент допустим и не дороже по стоимости поиска
  const pathCost = (arr) => {
    let c = 0;
    for (let i = 0; i + 1 < arr.length; i++) {
      const info = evalSegment(arr[i], arr[i + 1]);
      if (!info.ok) return Infinity;
      c += edgeCost(info);
    }
    return c;
  };
  {
    const out = [pts[0]];
    let i = 0;
    while (i < pts.length - 1) {
      let best = i + 1;
      for (let j = pts.length - 1; j > i + 1; j--) {
        const direct = evalSegment(pts[i], pts[j]);
        if (!direct.ok) continue;
        let sub = 0;
        for (let k = i; k < j; k++) sub += edgeCost(evalSegment(pts[k], pts[k + 1]));
        if (edgeCost(direct) <= sub + 1e-9) { best = j; break; }
      }
      out.push(pts[best]);
      i = best;
    }
    pts = out;
  }
  // удалить дубликаты
  pts = pts.filter((p, i) => i === 0 || dist(p, pts[i - 1]) > 1e-6);

  // --- метрики
  let totalDistanceM = 0; let totalTimeS = 0; let exposedDistanceM = 0; let elevationGainM = 0;
  const crossedFences = []; const usedCrossings = []; const crossedObstacles = [];
  let fenceCrossings = 0; let railCrossings = 0;
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i]; const b = pts[i + 1];
    const info = evalSegment(a, b);
    totalDistanceM += info.len;
    totalTimeS += info.time;
    exposedDistanceM += info.exposed;
    for (const f of info.fences) { fenceCrossings++; if (!crossedFences.includes(f.id)) crossedFences.push(f.id); crossedObstacles.push({ id: f.id, kind: "fence", type: f.type, action: f.mode }); }
    for (const r of info.railways) { railCrossings++; crossedObstacles.push({ id: r.id, kind: r.type, action: "cross" }); }
    for (const c of info.crossings) if (!usedCrossings.some((u) => u.id === c.id)) { usedCrossings.push(c); crossedObstacles.push({ id: c.id, kind: c.type, action: "cross" }); }
    for (const id of info.level) if (!usedCrossings.some((u) => u.id === id)) { usedCrossings.push({ id, type: "level_crossing" }); crossedObstacles.push({ id, kind: "level_crossing", action: "cross" }); }
    if (elevationAt) {
      const n = Math.max(1, Math.ceil(info.len / 1));
      let prevE = elev(a);
      for (let k = 1; k <= n; k++) {
        const t = k / n;
        const e = elev({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
        if (e > prevE) elevationGainM += e - prevE;
        prevE = e;
      }
    }
  }
  const bypassedObstacles = [];
  for (const f of fences) if (!crossedFences.includes(f.id)) bypassedObstacles.push({ id: f.id, kind: "fence", type: f.type, action: "bypass" });
  for (const r of railways) {
    if (!crossedObstacles.some((o) => o.id === r.id)) {
      const lc = usedCrossings.find((u) => u.type === "level_crossing");
      bypassedObstacles.push({ id: r.id, kind: r.type, action: lc ? "via_level_crossing" : "bypass" });
    }
  }
  for (const b of buildings) bypassedObstacles.push({ id: b.id, kind: "building", action: "avoid" });

  const km = totalDistanceM / 1000;
  let fuelLiters = 0;
  let fatigueDelta = 0;
  const surfKey = surface === "asphalt" ? "road" : "offroad";
  if (mover.isVehicle) {
    const kin = mover.profile.kinematics ?? {};
    const rate = surfKey === "road" ? (kin.fuelLitersPerKmRoad ?? 1) : (kin.fuelLitersPerKmOffroad ?? 1.6);
    const grip = PROFILES.surfaceGrip?.[surface];
    const rrFactor = surfKey === "road" ? 1 : (grip?.rollingResistanceFactor ?? 1.4);
    const tonnes = (loadInfo ? loadInfo.totalMassKg : (mover.profile.massKg ?? 0)) / 1000;
    const massRatio = loadInfo ? loadInfo.massRatio : 1;
    fuelLiters = km * rate * massRatio * (surfKey === "road" ? 1 : 1 + 0.15 * (rrFactor - 1)) + elevationGainM * (kin.fuelLitersPerMClimbPerTonne ?? 0.01) * tonnes;
  } else {
    const inf = PF.infantry ?? {};
    const load = req.loadKg ?? 0;
    const loadFactor = 1 + (inf.loadFatiguePerRatio ?? 0.5) * (load / (inf.referenceLoadKg ?? 25));
    const terr = PF.surfaceFatigueFactor?.[surface] ?? 1;
    fatigueDelta = km * (inf.fatiguePerKm ?? 6) * loadFactor * terr
      + elevationGainM * (inf.fatiguePerMClimb ?? 0.25) * loadFactor
      + fenceCrossings * (inf.fenceFatigue ?? 1.5)
      + railCrossings * (inf.railwayFatigue ?? 2);
  }

  const waypoints = pts.map((p) => {
    const e = origin.eastingM + p.x; const nn = origin.northingM + p.y;
    const d = describePosition({ zone: origin.zone, hemisphere: origin.hemisphere, eastingM: e, northingM: nn });
    return {
      easting: e, northing: nn, eastingM: e, northingM: nn,
      zone: origin.zone, hemisphere: origin.hemisphere,
      mgrs: d.mgrs, lat: d.lat, lon: d.lon,
      elevationM: elevationAt ? elevationAt(e, nn) : 0,
    };
  });

  const covered = Math.max(0, totalDistanceM - exposedDistanceM);
  return {
    found: true,
    profileId: mover.id,
    preferCover,
    waypoints,
    totalDistanceM,
    totalTimeS,
    etaSec: totalTimeS,
    crossedFences,
    usedCrossings,
    crossedObstacles,
    bypassedObstacles,
    coverFraction: totalDistanceM > 0 ? covered / totalDistanceM : 0,
    exposedDistanceM,
    coveredDistanceM: covered,
    fuelLiters,
    fatigueDelta,
    elevationGainM,
    clearanceRadiusM: clr,
    speedMps: baseSpeed,
    cellM: cell,
    ...(loadInfo ? {
      payloadKg: loadInfo.payloadKg,
      loadRatio: loadInfo.loadRatio,
      totalMassKg: loadInfo.totalMassKg,
      baseMassKg: loadInfo.baseMassKg,
      overloaded: loadInfo.overloaded,
      driveType: loadInfo.driveType,
      effectiveMaxClimbDeg: loadInfo.effectiveMaxClimbDeg,
      effectiveMaxSideSlopeDeg: loadInfo.effectiveMaxSideSlopeDeg,
    } : {}),
  };
}

export const planRoute = findPath;
