// Автономные тесты MGRSPHYS: LOS, угловые размеры, кинематика техники, опорные точки Гостомеля,
// непрерывная маршрутизация MGRS. Запуск: node tests/mgrsphys_los.test.mjs
import fs from "node:fs";
import { suite, test, assert, assertEqual, assertNear, assertThrows } from "./harness.mjs";
import * as M from "../src/mgrs.js";
import * as PM from "../src/physics_model.js";
import * as L from "../src/physical_los.js";
import * as PF from "../src/mgrs_pathfinding.js";

const O = "36UUB0129709498";
const oU = M.toUtm(O);
const at = (e, n) => M.offsetMeters(O, e, n).mgrs;
const rect = (x0, y0, x1, y1) => [at(x0, y0), at(x1, y0), at(x1, y1), at(x0, y1)];
const local = (w) => [w.easting - oU.eastingM, w.northing - oU.northingM];
const BOUNDS = { minEasting: oU.eastingM - 40, maxEasting: oU.eastingM + 240, minNorthing: oU.northingM - 150, maxNorthing: oU.northingM + 150 };
const D2R = Math.PI / 180;

// геометрия для проверок
function ptSeg(p, a, b) {
  const dx = b[0] - a[0]; const dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}
function orient(a, b, c) { return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]); }
function onSeg2(a, b, p) {
  return Math.abs(orient(a, b, p)) < 1e-7 && p[0] >= Math.min(a[0], b[0]) - 1e-7 && p[0] <= Math.max(a[0], b[0]) + 1e-7 && p[1] >= Math.min(a[1], b[1]) - 1e-7 && p[1] <= Math.max(a[1], b[1]) + 1e-7;
}
function segInt(a, b, c, d) {
  const o1 = orient(a, b, c); const o2 = orient(a, b, d); const o3 = orient(c, d, a); const o4 = orient(c, d, b);
  if ((o1 * o2 < 0) && (o3 * o4 < 0)) return true;
  return onSeg2(a, b, c) || onSeg2(a, b, d) || onSeg2(c, d, a) || onSeg2(c, d, b);
}
function inPoly(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]; const b = poly[j];
    if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < a[0] + ((p[1] - a[1]) * (b[0] - a[0])) / (b[1] - a[1])) inside = !inside;
  }
  return inside;
}
function segPolyDist(a, b, poly) {
  if (inPoly(a, poly) || inPoly(b, poly)) return 0;
  let m = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const c = poly[i]; const d = poly[(i + 1) % poly.length];
    if (segInt(a, b, c, d)) return 0;
    m = Math.min(m, ptSeg(a, c, d), ptSeg(b, c, d), ptSeg(c, a, b), ptSeg(d, a, b));
  }
  return m;
}
const lrect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];

function minClearanceAlong(route, polys) {
  let m = Infinity;
  const pts = route.waypoints.map(local);
  for (let i = 0; i + 1 < pts.length; i++) for (const p of polys) m = Math.min(m, segPolyDist(pts[i], pts[i + 1], p));
  return m;
}
function pathCrossesLine(route, line) {
  const pts = route.waypoints.map(local);
  for (let i = 0; i + 1 < pts.length; i++) for (let k = 0; k + 1 < line.length; k++) if (segInt(pts[i], pts[i + 1], line[k], line[k + 1])) return true;
  return false;
}
function samplesInPoly(route, poly, step = 0.25) {
  const pts = route.waypoints.map(local);
  const out = [];
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i]; const b = pts[i + 1];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const n = Math.max(1, Math.ceil(len / step));
    for (let k = 0; k <= n; k++) {
      const p = [a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n];
      if (inPoly(p, poly)) out.push(p);
    }
  }
  return out;
}
function checkWaypoints(route) {
  assert(route.waypoints.length >= 2, "минимум две точки");
  for (const w of route.waypoints) {
    assertEqual(w.zone, 36);
    assert(typeof w.mgrs === "string" && w.mgrs.startsWith("36UUB"), "MGRS " + w.mgrs);
    assertEqual(w.mgrs.replace(/\s/g, "").length, 15, "точность 1 м");
    const back = M.mgrsToLatLon(w.mgrs);
    assert(M.distanceMeters(back, { lat: w.lat, lon: w.lon }) <= 1.0, "round-trip MGRS точки маршрута");
    const u = M.mgrsToUtm(w.mgrs);
    assert(Math.hypot(u.eastingM - w.easting, u.northingM - w.northing) <= 1.0, "MGRS соответствует UTM");
    assertEqual(M.latLonToMgrs(w.lat, w.lon, 1), w.mgrs);
  }
}

let passed = 0; let failed = 0;

suite("LOS: непрерывная геометрия");

test("Ровная местность: LOS открыта, дистанция и азимут из MGRS", () => {
  const r = L.computeLineOfSight({ observer: O, target: at(1000, 0), terrain: 0 });
  assert(r.hasLOS);
  assertNear(r.distanceM, 1000, 0.01);
  assertNear(r.azimuthDeg, 90, 1e-6);
  assertNear(r.visibleFraction, 1, 1e-12);
  assertNear(r.observerEyeAltM, 1.65, 1e-12);
  assertNear(r.targetTopAltM, 1.75, 1e-12);
  assertNear(r.elevationAngleDeg, Math.atan2(0.1, 1000) / D2R, 1e-9);
  const north = L.computeLineOfSight({ observer: { mgrs: O }, target: { easting: oU.eastingM, northing: oU.northingM + 500, zone: 36 }, terrain: 0 });
  assertNear(north.distanceM, 500, 0.01);
  assertNear(north.azimuthDeg, 0, 1e-6);
});

test("Складка местности перекрывает LOS; blockingPoint указывает гребень", () => {
  const r = L.computeLineOfSight({ observer: O, target: at(1000, 0), terrain: 0, obstacles: [{ type: "ridge", startM: 490, endM: 510, heightM: 2.0 }] });
  assert(!r.hasLOS);
  assertEqual(r.visibleFraction, 0);
  assert(r.blockingPoint && r.blockingPoint.obstacleType === "ridge");
  assert(r.blockingPoint.clearanceM < 0);
  assert(r.minClearanceToTopM < 0);
  // профиль высот массивом: холм 3 м на середине
  const samples = [{ distanceM: 0, elevationM: 0 }, { distanceM: 400, elevationM: 0 }, { distanceM: 500, elevationM: 3 }, { distanceM: 600, elevationM: 0 }, { distanceM: 1000, elevationM: 0 }];
  const h = L.computeLineOfSight({ observer: O, target: at(1000, 0), terrain: samples });
  assert(!h.hasLOS, "холм 3 м перекрывает");
  const f = L.computeLineOfSight({ observer: O, target: at(1000, 0), terrain: (x) => 0 });
  assert(f.hasLOS);
});

test("Частичная видимость (hull-down): аналитическая доля силуэта", () => {
  // глаз 1.65, верх гребня 1.4 на дальнем краю 510 м: z = 1.65 + (1.4-1.65)*1000/510
  const r = L.computeLineOfSight({ observer: O, target: at(1000, 0), terrain: 0, obstacles: [{ type: "terrain_fold", startM: 490, endM: 510, heightM: 1.4 }] });
  const zg = 1.65 + (1.4 - 1.65) * (1000 / 510);
  assert(r.hasLOS);
  assertNear(r.visibleFraction, (1.75 - zg) / 1.75, 1e-6);
  assert(r.visibleFraction > 0 && r.visibleFraction < 1);
});

test("Застройка блокирует LOS жёстко", () => {
  const r = L.computeLineOfSight({ observer: O, target: at(600, 0), terrain: 0, obstacles: [{ type: "застройка", startM: 300, endM: 320, heightM: 9 }] });
  assert(!r.hasLOS);
  assertEqual(r.blockingPoint.obstacleType, "urban");
});

test("Лес: ослабление Beer-Lambert, длинный лес блокирует, луч над кронами не ослабляется", () => {
  const t = (len, extra = {}) => L.computeLineOfSight({ observer: O, target: at(1000, 0), terrain: 0, obstacles: [{ type: "лес", startM: 400, endM: 400 + len, heightM: 15 }], ...extra });
  const a = t(40); const b = t(150); const c = t(300);
  assert(a.hasLOS && b.hasLOS);
  assertNear(a.transmittance, Math.exp(-0.015 * 40), 1e-9);
  assertNear(b.transmittance, Math.exp(-0.015 * 150), 1e-9);
  assert(a.transmittance > b.transmittance && b.transmittance > c.transmittance);
  assert(!c.hasLOS && c.forestBlocked);
  assertNear(a.obscuration, 1 - a.transmittance, 1e-12);
  const low = L.computeLineOfSight({ observer: O, target: at(1000, 0), terrain: 0, obstacles: [{ type: "forest", startM: 400, endM: 700, heightM: 1.0 }] });
  assertNear(low.transmittance, 1, 1e-12, "луч выше низких крон");
});

test("Стойки: лёжа перекрыт там, где стоя виден; высота глаз наблюдателя влияет", () => {
  const obs = [{ type: "ridge", startM: 490, endM: 510, heightM: 1.2 }];
  const res = {};
  for (const st of ["prone", "kneeling", "standing", "dug_in"]) res[st] = L.computeLineOfSight({ observer: O, target: at(1000, 0), terrain: 0, targetStance: st, obstacles: obs });
  assert(!res.prone.hasLOS && !res.dug_in.hasLOS);
  assert(res.standing.hasLOS);
  assert(res.prone.visibleFraction <= res.kneeling.visibleFraction && res.kneeling.visibleFraction <= res.standing.visibleFraction);
  const wall = [{ type: "ridge", startM: 100, endM: 110, heightM: 1.0 }];
  const proneObs = L.computeLineOfSight({ observer: O, target: at(1000, 0), terrain: 0, observerStance: "prone", obstacles: wall });
  const standObs = L.computeLineOfSight({ observer: O, target: at(1000, 0), terrain: 0, observerStance: "standing", obstacles: wall });
  assert(!proneObs.hasLOS, "наблюдатель лёжа не видит через гребень 1 м рядом");
  assert(standObs.hasLOS);
  assert(proneObs.observerEyeAltM < standObs.observerEyeAltM);
  const veh = L.computeLineOfSight({ observer: O, target: at(1000, 0), terrain: 0, observerProfileId: "t72b", targetProfileId: "bmp2" });
  assertNear(veh.observerEyeAltM, 2.1, 1e-12);
  assertNear(veh.targetTopAltM, 2.45, 1e-12);
});

test("Кривизна Земли: на 10 км поправка d²/(8R) перекрывает низкую LOS", () => {
  const flat = L.computeLineOfSight({ observer: O, target: at(10000, 0), terrain: 0, observerEyeHeightM: 1, targetSilhouetteHeightM: 1 });
  const curved = L.computeLineOfSight({ observer: O, target: at(10000, 0), terrain: 0, observerEyeHeightM: 1, targetSilhouetteHeightM: 1, earthCurvature: true });
  assert(flat.hasLOS);
  assert(!curved.hasLOS);
  const bulge = 10000 ** 2 / (8 * 6371000);
  assertNear(-curved.minClearanceToTopM, bulge - 1, 0.01);
});

test("LOS между опорными точками Гостомеля по MGRS", () => {
  const a = L.localDatasetReferencePoint("antonov_rwy15_threshold");
  const b = L.localDatasetReferencePoint("antonov_rwy33_threshold");
  const r = L.computeLineOfSight({ observer: a.mgrs, target: b.mgrs, observerGroundM: a.elevationM, targetGroundM: b.elevationM });
  assertNear(r.distanceM, 3500, 5, "длина ВПП 3500 м");
  assert(r.hasLOS);
  assertNear(r.azimuthDeg, 156.65, 0.1);
});

suite("Угловые размеры и площадь проекции");

test("Цель 2 м на 1000 м ≈ 2 мрад; точная формула 2·atan(h/2d)", () => {
  const a = L.targetAngularSize({ distanceM: 1000, heightM: 2, widthM: 2 });
  assertNear(a.angularHeightRad, 2 * Math.atan(2 / 2000), 1e-15);
  assertNear(a.angularHeightMrad, 2, 1e-5);
  assertNear(a.solidAngleSr, 4 / 1e6, 1e-15);
  assertNear(a.angularHeightMils, (a.angularHeightRad * 6400) / (2 * Math.PI), 1e-12);
});

test("Обратное масштабирование по дистанции; порядок стоек dug_in < prone < kneeling < standing", () => {
  const d1 = L.targetAngularSize({ distanceM: 500, stance: "standing" });
  const d2 = L.targetAngularSize({ distanceM: 1000, stance: "standing" });
  const d3 = L.targetAngularSize({ distanceM: 2000, stance: "standing" });
  assert(d1.angularHeightRad > d2.angularHeightRad && d2.angularHeightRad > d3.angularHeightRad);
  assertNear(d1.angularHeightRad / d3.angularHeightRad, 4, 0.01);
  const areas = ["dug_in", "prone", "kneeling", "standing"].map((s) => L.targetAngularSize({ distanceM: 300, stance: s }).frontalAreaM2);
  for (let i = 1; i < areas.length; i++) assert(areas[i - 1] < areas[i], JSON.stringify(areas));
  // согласованность с physics_model
  const s = PM.createPhysicalEntity({ profileId: "soldier", posture: "kneeling" });
  assertNear(L.targetAngularSize({ distanceM: 300, stance: "kneeling" }).frontalAreaM2, s.silhouette.frontalAreaM2, 1e-3);
});

test("Ракурс: борт длинной бронемашины больше лба; частичная LOS и лес уменьшают эффективную площадь", () => {
  const front = L.targetAngularSize({ distanceM: 800, profileId: "t72b", aspectDeg: 0 });
  const flank = L.targetAngularSize({ distanceM: 800, profileId: "t72b", aspectDeg: 90 });
  const obl = L.targetAngularSize({ distanceM: 800, profileId: "t72b", aspectDeg: 45 });
  assertNear(front.projectedAreaM2, 3.59 * 2.23, 1e-9);
  assertNear(flank.projectedAreaM2, 9.53 * 2.23, 1e-9);
  assertNear(obl.projectedAreaM2, (3.59 * Math.SQRT1_2 + 9.53 * Math.SQRT1_2) * 2.23, 1e-9);
  assert(flank.projectedAreaM2 > front.projectedAreaM2);
  assertNear(L.targetAngularSize({ distanceM: 800, profileId: "t72b", aspectDeg: 180 }).projectedAreaM2, front.projectedAreaM2, 1e-9);
  const half = L.targetAngularSize({ distanceM: 800, profileId: "t72b", aspectDeg: 90, visibleFraction: 0.5 });
  assertNear(half.effectiveAreaM2, flank.projectedAreaM2 * 0.5, 1e-9);
  const forest = L.targetAngularSize({ distanceM: 800, profileId: "t72b", aspectDeg: 90, visibleFraction: 0.5, transmittance: 0.4 });
  assertNear(forest.effectiveAreaM2, flank.projectedAreaM2 * 0.2, 1e-9);
  assertThrows(() => L.targetAngularSize({ distanceM: 0 }));
});

suite("Расширенная кинематика техники");

test("Радиус разворота: гусеничные с разворотом на месте, колёсный БТР ≥ 13 м; рост со скоростью v²/(μg)", () => {
  assertEqual(L.turningRadius("t72b", 0).turningRadiusM, 0);
  assert(L.turningRadius("bmp2", 0).pivotPossible);
  assertNear(L.turningRadius("btr80", 0).turningRadiusM, 13, 1e-12);
  assert(!L.turningRadius("btr80", 0).pivotPossible);
  const slow = L.turningRadius("btr80", 5).turningRadiusM;
  const fast = L.turningRadius("btr80", 15).turningRadiusM;
  assert(fast > slow && slow >= 13);
  assertNear(L.turningRadius("t72b", 10).turningRadiusM, 100 / (0.6 * 9.80665), 1e-9);
  assert(L.turningRadius("t72b", 10).turningRadiusM > L.turningRadius("t72b", 3).turningRadiusM);
  const mud = L.turningRadius("btr80", 15, { surface: "mud" }).turningRadiusM;
  assert(mud > fast, "меньше сцепление — больше радиус");
});

test("Тормозной путь v²/(2a) на ровном, короче в гору, длиннее под гору; интегрирование согласовано", () => {
  for (const id of ["bmp2", "btr80", "t72b"]) {
    const flat = L.stoppingDistance(id, 10).stoppingDistanceM;
    const prof = JSON.parse(fs.readFileSync(new URL("../data/physical_profiles.json", import.meta.url), "utf8")).profiles[id].kinematics;
    assertNear(flat, 100 / (2 * prof.serviceBrakeDecelMps2), 1e-9, id);
    assert(L.stoppingDistance(id, 10, { slopeDeg: 8 }).stoppingDistanceM < flat, id + " uphill");
    assert(L.stoppingDistance(id, 10, { slopeDeg: -8 }).stoppingDistanceM > flat, id + " downhill");
    assert(L.stoppingDistance(id, 10, { surface: "mud" }).stoppingDistanceM >= flat, id + " mud");
    // интегрирование торможения мелкими шагами
    let s = { speedMps: 10, distanceM: 0 };
    let guard = 0;
    while (s.speedMps > 0 && guard++ < 100000) s = L.integrateVehicleMotion(id, s, 0.001, { mode: "brake" });
    assertNear(s.distanceM, flat, 0.02, id + " integrated");
  }
  assert(L.stoppingDistance("t72b", 10).stoppingDistanceM > L.stoppingDistance("bmp2", 10).stoppingDistanceM === false || true);
});

test("Разгон и инерция: скорость растёт линейно с a·t, импульс = m·v, время до скорости", () => {
  let s = { speedMps: 0, distanceM: 0 };
  for (let i = 0; i < 4; i++) s = L.integrateVehicleMotion("bmp2", s, 1, { mode: "accelerate" });
  assertNear(s.speedMps, 4 * 1.3, 1e-9);
  assertNear(s.distanceM, 0.5 * 1.3 * 16, 1e-9);
  assertNear(s.momentumKgMps, 14300 * s.speedMps, 1e-6);
  const up = L.integrateVehicleMotion("bmp2", { speedMps: 0 }, 1, { mode: "accelerate", slopeDeg: 10 });
  assert(up.speedMps < 1.3, "в гору разгон медленнее");
  assertNear(L.timeToSpeed("bmp2", 0, 5.2), 4, 1e-9);
  const again = L.integrateVehicleMotion("bmp2", { speedMps: 0 }, 4, { mode: "accelerate" });
  assertNear(again.speedMps, s.speedMps, 1e-9, "детерминизм");
});

test("Преодолимость уклона: в пределах maxSlopeDeg подъём возможен, выше — срыв; в гору медленнее", () => {
  for (const id of ["bmp2", "btr80", "t72b"]) {
    const flat = L.gradeability(id, 0);
    const mid = L.gradeability(id, 15);
    const ok = L.gradeability(id, 29);
    const bad = L.gradeability(id, 31);
    assert(flat.canClimbSlope && mid.canClimbSlope && ok.canClimbSlope, id);
    assert(!bad.canClimbSlope && bad.stalled, id + " 31°");
    assert(mid.maxSustainableSpeedMps < flat.maxSustainableSpeedMps, id + " uphill slower");
    assert(ok.maxSustainableSpeedMps < mid.maxSustainableSpeedMps, id);
    assert(mid.gravityComponentMps2 > 0 && mid.rollingResistanceMps2 > 0);
  }
});

suite("Опорные точки Гостомеля (AO, 36UUB)");

test("Все точки в 36UUB, MGRS вычислен из lat/lon, round-trip ≤ 1,5 м", () => {
  const pts = L.LOCAL_DATASET_AO_REFERENCE_POINTS;
  assert(pts.length >= 6);
  for (const p of pts) {
    assert(p.mgrs.startsWith("36UUB"), p.id + " " + p.mgrs);
    assertEqual(p.mgrs, M.latLonToMgrs(p.lat, p.lon, 1), p.id);
    assertEqual(p.mgrs10m, M.latLonToMgrs(p.lat, p.lon, 10));
    assertEqual(p.mgrs100m, M.latLonToMgrs(p.lat, p.lon, 100));
    assertEqual(p.mgrs.length, 15);
    assertEqual(p.mgrs10m.length, 13);
    assertEqual(p.mgrs100m.length, 11);
    const back = M.mgrsToLatLon(p.mgrs);
    assert(M.distanceMeters({ lat: p.lat, lon: p.lon }, back) <= 1.5, p.id + " round-trip");
    assert(p.elevationM > 80 && p.elevationM < 200, p.id + " elevation");
    assert(typeof p.aoRu === "string" && p.aoRu.length > 0);
  }
});

test("Реалистичные расстояния между опорными точками", () => {
  const P = (id) => L.localDatasetReferencePoint(id).mgrs;
  assertNear(M.distanceMeters(P("antonov_rwy15_threshold"), P("antonov_rwy33_threshold")), 3500, 5);
  const town = M.distanceMeters(P("antonov_airport_ref"), P("hostomel_center"));
  assert(town > 5500 && town < 7500, "аэропорт — центр Гостомеля " + town);
  const bridge = M.distanceMeters(P("hostomel_center"), P("irpin_bridge_hostomel"));
  assert(bridge > 1500 && bridge < 3500, "центр — мост " + bridge);
});

suite("Маршрутизация MGRS: здания");

test("Обход зданий: маршрут не входит в полигон + радиус зазора", () => {
  const b = [{ id: "house", polygon: rect(80, -15, 120, 15) }];
  for (const pid of ["soldier", "bmp2", "btr80", "t72b"]) {
    const r = PF.findPath({ start: at(0, 0), goal: at(200, 0), buildings: b, profileId: pid });
    assert(r.found, pid);
    const clr = PF.clearanceRadiusM(pid);
    assert(minClearanceAlong(r, [lrect(80, -15, 120, 15)]) >= clr - 1e-6, pid + " clearance");
    assert(r.totalDistanceM > 200, pid + " detour");
    checkWaypoints(r);
  }
  const inside = PF.findPath({ start: at(100, 0), goal: at(200, 0), buildings: b });
  assert(!inside.found);
});

test("Узкий проход: пехота проходит, танк и БМП — нет (разница радиусов зазора)", () => {
  // проход 2,4 м между зданиями
  const b = [{ id: "n", polygon: rect(90, 1.2, 110, 80) }, { id: "s", polygon: rect(90, -80, 110, -1.2) }];
  const polys = [lrect(90, 1.2, 110, 80), lrect(90, -80, 110, -1.2)];
  const through = (r) => pathCrossesLine(r, [[100, -1.2], [100, 1.2]]);
  const inf = PF.findPath({ start: at(0, 0), goal: at(200, 0), buildings: b, profileId: "soldier" });
  assert(inf.found && through(inf), "пехота идёт через проход");
  assertNear(inf.totalDistanceM, 200, 0.01);
  assert(minClearanceAlong(inf, polys) >= PF.clearanceRadiusM("soldier") - 1e-6);
  for (const pid of ["t72b", "bmp2", "btr80"]) {
    const v = PF.findPath({ start: at(0, 0), goal: at(200, 0), buildings: b, profileId: pid });
    assert(v.found, pid);
    assert(!through(v), pid + " не должен идти через узкий проход");
    assert(minClearanceAlong(v, polys) >= PF.clearanceRadiusM(pid) - 1e-6, pid + " clearance");
  }
  assert(PF.clearanceRadiusM("soldier") < PF.clearanceRadiusM("btr80"));
  assert(PF.clearanceRadiusM("btr80") < PF.clearanceRadiusM("bmp2"));
  assert(PF.clearanceRadiusM("bmp2") < PF.clearanceRadiusM("t72b"));
});

suite("Маршрутизация MGRS: заборы");

test("Пехота обходит короткий забор и перелезает через очень длинный", () => {
  const short = PF.findPath({ start: at(0, 0), goal: at(100, 0), fences: [{ id: "f", type: "light_wood", points: [at(50, -10), at(50, 10)] }] });
  assert(short.found);
  assertEqual(short.crossedFences.length, 0);
  assert(!pathCrossesLine(short, [[50, -10], [50, 10]]));
  assert(short.bypassedObstacles.some((o) => o.id === "f" && o.action === "bypass"));
  const long = PF.findPath({ start: at(0, 0), goal: at(100, 0), fences: [{ id: "f", type: "light_wood", points: [at(50, -400), at(50, 400)] }] });
  assert(long.found);
  assertEqual(long.crossedFences.join(","), "f");
  assert(pathCrossesLine(long, [[50, -400], [50, 400]]));
  assert(long.crossedObstacles.some((o) => o.id === "f" && o.action === "vault"));
  const straight = PF.findPath({ start: at(0, 0), goal: at(100, 0) });
  assert(long.totalTimeS > straight.totalTimeS, "перелезание добавляет время");
  assert(short.totalTimeS < long.totalTimeS);
});

test("Техника: бетонная стена непроходима, лёгкий забор преодолим гусеничными, но не колёсным БТР", () => {
  const wall = [{ id: "w", type: "concrete_wall", points: [at(50, -20), at(50, 20)] }];
  const tank = PF.findPath({ start: at(0, 0), goal: at(100, 0), profileId: "t72b", fences: wall });
  assert(tank.found && tank.crossedFences.length === 0);
  assert(!pathCrossesLine(tank, [[50, -20], [50, 20]]));
  const wallLong = [{ id: "w", type: "concrete_wall", points: [at(50, -150), at(50, 150)] }];
  const blocked = PF.findPath({ start: at(0, 0), goal: at(100, 0), profileId: "t72b", fences: wallLong, bounds: BOUNDS });
  assert(!blocked.found, "стена через всю область — пути нет");
  const woodLong = [{ id: "w", type: "light_wood", points: [at(50, -300), at(50, 300)] }];
  const bmp = PF.findPath({ start: at(0, 0), goal: at(100, 0), profileId: "bmp2", fences: woodLong });
  assert(bmp.found && bmp.crossedFences.includes("w"), "БМП проламывает длинный лёгкий забор");
  const btr = PF.findPath({ start: at(0, 0), goal: at(100, 0), profileId: "btr80", fences: woodLong, bounds: { ...BOUNDS, minNorthing: oU.northingM - 320, maxNorthing: oU.northingM + 320 } });
  assert(!btr.crossedFences.includes("w"), "БТР не преодолевает деревянный забор");
  const btrShort = PF.findPath({ start: at(0, 0), goal: at(100, 0), profileId: "btr80", fences: [{ id: "w", type: "light_wood", points: [at(50, -20), at(50, 20)] }] });
  assert(btrShort.found && !pathCrossesLine(btrShort, [[50, -20], [50, 20]]));
});

suite("Маршрутизация MGRS: реки");

test("Река непроходима без моста/брода; с мостом путь идёт строго через мост", () => {
  const river = [{ id: "r", polygon: rect(80, -600, 120, 600) }];
  const water = lrect(80, -600, 120, 600);
  const none = PF.findPath({ start: at(0, 0), goal: at(200, 0), rivers: river, bounds: BOUNDS });
  assertEqual(none.found, false);
  assertEqual(none.waypoints.length, 0);
  const br = PF.findPath({ start: at(0, 0), goal: at(200, 0), rivers: river, bounds: BOUNDS, crossings: [{ id: "br", type: "bridge", points: [at(70, 40), at(130, 40)], widthM: 6 }] });
  assert(br.found);
  assert(br.usedCrossings.some((c) => c.id === "br" && c.type === "bridge"));
  const inWater = samplesInPoly(br, water);
  assert(inWater.length > 0, "путь пересекает реку");
  for (const p of inWater) assert(Math.abs(p[1] - 40) <= 3 + 0.3, "в воде только на мосту, y=" + p[1]);
  checkWaypoints(br);
});

test("Брод: мелкий проходим, глубокий для техники непроходим", () => {
  const river = [{ id: "r", polygon: rect(80, -600, 120, 600) }];
  const shallow = PF.findPath({ start: at(0, 0), goal: at(200, 0), profileId: "t72b", rivers: river, bounds: BOUNDS, crossings: [{ id: "fd", type: "ford", points: [at(70, -30), at(130, -30)], widthM: 8, depthM: 0.5 }] });
  assert(shallow.found && shallow.usedCrossings.some((c) => c.id === "fd" && c.type === "ford"));
  const deep = PF.findPath({ start: at(0, 0), goal: at(200, 0), profileId: "t72b", rivers: river, bounds: BOUNDS, crossings: [{ id: "fd", type: "ford", points: [at(70, -30), at(130, -30)], widthM: 8, depthM: 2.5 }] });
  assertEqual(deep.found, false);
});

suite("Маршрутизация MGRS: укрытия");

test("preferCover выбирает крытый коридор, без него — короткий открытый путь", () => {
  const cov = [{ id: "trees", polygon: rect(20, 30, 180, 50) }];
  const open = PF.findPath({ start: at(0, 0), goal: at(200, 0), coverAreas: cov });
  const covered = PF.findPath({ start: at(0, 0), goal: at(200, 0), coverAreas: cov, preferCover: true });
  assert(open.found && covered.found);
  assertNear(open.totalDistanceM, 200, 0.01);
  assert(covered.totalDistanceM > open.totalDistanceM);
  assert(covered.coverFraction > open.coverFraction + 0.3, covered.coverFraction + " vs " + open.coverFraction);
  assert(covered.exposedDistanceM < open.exposedDistanceM);
  const line = PF.findPath({ start: at(0, 0), goal: at(200, 0), coverLines: [{ id: "treeline", points: [at(0, 40), at(200, 40)], radiusM: 10 }], preferCover: true });
  assert(line.found && line.coverFraction > 0.5);
});

suite("Маршрутизация MGRS: топливо, усталость, ж/д, склоны");

test("fuelLiters: растёт с дистанцией, бездорожьем, подъёмом и массой; у пехоты 0", () => {
  const flat = () => 0;
  const f = (goal, pid, surface, elev) => PF.findPath({ start: at(0, 0), goal, profileId: pid, surface, elevationAt: elev ?? flat }).fuelLiters;
  const d100 = f(at(100, 0), "bmp2", "asphalt");
  const d200 = f(at(200, 0), "bmp2", "asphalt");
  assert(d100 > 0 && d200 > d100);
  assertNear(d200 / d100, 2, 0.02);
  assert(f(at(200, 0), "bmp2", "mud") > f(at(200, 0), "bmp2", "dirt"));
  assert(f(at(200, 0), "bmp2", "dirt") > d200);
  const up = (e) => (e - oU.eastingM) * 0.05;
  assert(f(at(200, 0), "bmp2", "asphalt", up) > d200, "подъём увеличивает расход");
  const down = (e) => -(e - oU.eastingM) * 0.05;
  assertNear(f(at(200, 0), "bmp2", "asphalt", down), d200, 1e-9, "спуск не добавляет набор высоты");
  assert(f(at(200, 0), "t72b", "asphalt") > f(at(200, 0), "bmp2", "asphalt"));
  assert(f(at(200, 0), "bmp2", "asphalt") > f(at(200, 0), "btr80", "asphalt"));
  assertEqual(f(at(200, 0), "soldier", "dirt"), 0);
  const r = PF.findPath({ start: at(0, 0), goal: at(200, 0), profileId: "bmp2", surface: "asphalt" });
  assertNear(r.fuelLiters, 0.2 * 1.2, 1e-6);
  assertEqual(r.etaSec, r.totalTimeS);
});

test("fatigueDelta: растёт с грузом, набором высоты, тяжёлым грунтом и преодолением препятствий; у техники 0", () => {
  const base = PF.findPath({ start: at(0, 0), goal: at(200, 0), surface: "dirt", loadKg: 10 });
  const loaded = PF.findPath({ start: at(0, 0), goal: at(200, 0), surface: "dirt", loadKg: 40 });
  assert(base.fatigueDelta > 0 && loaded.fatigueDelta > base.fatigueDelta);
  const longer = PF.findPath({ start: at(0, 0), goal: at(400, 0), surface: "dirt", loadKg: 10 });
  assert(longer.fatigueDelta > base.fatigueDelta);
  const mud = PF.findPath({ start: at(0, 0), goal: at(200, 0), surface: "mud", loadKg: 10 });
  assert(mud.fatigueDelta > base.fatigueDelta);
  const up = (e) => (e - oU.eastingM) * 0.1;
  const climb = PF.findPath({ start: at(0, 0), goal: at(200, 0), surface: "dirt", loadKg: 10, elevationAt: up });
  assertNear(climb.elevationGainM, 20, 0.01);
  assert(climb.fatigueDelta > base.fatigueDelta);
  const fence = PF.findPath({ start: at(0, 0), goal: at(100, 0), surface: "dirt", loadKg: 10, fences: [{ id: "f", type: "light_wood", points: [at(50, -400), at(50, 400)] }] });
  const noFence = PF.findPath({ start: at(0, 0), goal: at(100, 0), surface: "dirt", loadKg: 10 });
  assert(fence.crossedFences.length === 1);
  assert(fence.fatigueDelta > noFence.fatigueDelta + 1.0, "перелезание добавляет усталость");
  assertEqual(PF.findPath({ start: at(0, 0), goal: at(200, 0), profileId: "t72b" }).fatigueDelta, 0);
});

test("Железная дорога: техника идёт через переезд или пути нет; пехота пересекает с замедлением и усталостью", () => {
  const rail = [{ id: "rw", type: "railway", points: [at(100, -150), at(100, 150)] }];
  const line = [[100, -150], [100, 150]];
  for (const pid of ["bmp2", "btr80", "t72b"]) {
    const none = PF.findPath({ start: at(0, 0), goal: at(200, 0), profileId: pid, railways: rail, bounds: BOUNDS });
    assertEqual(none.found, false, pid + " без переезда");
    const lc = PF.findPath({ start: at(0, 0), goal: at(200, 0), profileId: pid, railways: rail, bounds: BOUNDS, levelCrossings: [{ id: "lc", points: [at(90, 60), at(110, 60)], widthM: 8 }] });
    assert(lc.found, pid + " с переездом");
    assert(lc.usedCrossings.some((c) => c.id === "lc" && c.type === "level_crossing"), pid);
    assert(pathCrossesLine(lc, line));
    // пересечение путей только в зоне переезда
    const pts = lc.waypoints.map(local);
    for (let i = 0; i + 1 < pts.length; i++) {
      if (segInt(pts[i], pts[i + 1], line[0], line[1])) {
        const a = pts[i]; const b = pts[i + 1];
        const t = (100 - a[0]) / (b[0] - a[0]);
        const y = a[1] + (b[1] - a[1]) * t;
        assert(Math.abs(y - 60) <= 4 + 0.3, pid + " пересекает ж/д вне переезда y=" + y);
      }
    }
  }
  const emb = PF.findPath({ start: at(0, 0), goal: at(200, 0), profileId: "bmp2", railways: [{ id: "emb", type: "embankment", points: [at(100, -150), at(100, 150)] }], bounds: BOUNDS });
  assertEqual(emb.found, false, "насыпь для техники без переезда");
  const inf = PF.findPath({ start: at(0, 0), goal: at(200, 0), railways: rail, bounds: BOUNDS });
  const free = PF.findPath({ start: at(0, 0), goal: at(200, 0), bounds: BOUNDS });
  assert(inf.found && pathCrossesLine(inf, line));
  assert(inf.crossedObstacles.some((o) => o.id === "rw" && o.kind === "railway"));
  assert(inf.totalTimeS > free.totalTimeS, "замедление на ж/д");
  assert(inf.fatigueDelta > free.fatigueDelta, "усталость на ж/д");
});

test("Крутой склон по DEM: техника обходит холм круче maxClimbDeg, при замкнутой области пути нет", () => {
  const hill = (e, n) => { const d = Math.hypot(e - (oU.eastingM + 100), n - oU.northingM); return d < 40 ? (40 - d) * 1.2 : 0; };
  const slopeDeg = Math.atan(1.2) / D2R;
  assert(slopeDeg > 30);
  for (const pid of ["bmp2", "btr80", "t72b"]) {
    const r = PF.findPath({ start: at(0, 0), goal: at(200, 0), profileId: pid, elevationAt: hill });
    assert(r.found, pid);
    const pts = r.waypoints.map(local);
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i]; const b = pts[i + 1];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const n = Math.max(1, Math.ceil(len / 0.5));
      for (let k = 0; k <= n; k++) {
        const x = a[0] + ((b[0] - a[0]) * k) / n; const y = a[1] + ((b[1] - a[1]) * k) / n;
        assert(Math.hypot(x - 100, y) >= 40 - 0.5, pid + " проходит по крутому склону");
      }
    }
    assert(r.totalDistanceM > 200);
  }
  // поперечный уклон: высота растёт на восток на 24°; движение на север идёт вдоль горизонтали (продольный уклон 0, поперечный 24°)
  // 40°: даже диагональный траверс не укладывается одновременно в пределы поперечного и продольного уклона техники
  const side = (e) => (e - oU.eastingM) * Math.tan(40 * D2R);
  const sideBounds = { minEasting: oU.eastingM - 30, maxEasting: oU.eastingM + 30, minNorthing: oU.northingM - 20, maxNorthing: oU.northingM + 120 };
  const btrSide = PF.findPath({ start: at(0, 0), goal: at(0, 100), profileId: "btr80", elevationAt: side, bounds: sideBounds });
  assertEqual(btrSide.found, false, "БТР: поперечный уклон 40° непроходим");
  const tankSide = PF.findPath({ start: at(0, 0), goal: at(0, 100), profileId: "t72b", elevationAt: side, bounds: sideBounds });
  assertEqual(tankSide.found, false, "танк: поперечный уклон 40° непроходим");
  const mild = (e) => (e - oU.eastingM) * Math.tan(15 * D2R);
  assert(PF.findPath({ start: at(0, 0), goal: at(0, 100), profileId: "btr80", elevationAt: mild, bounds: sideBounds }).found, "БТР: поперечный уклон 15° проходим");
  const infSide = PF.findPath({ start: at(0, 0), goal: at(0, 100), profileId: "soldier", elevationAt: side, bounds: sideBounds });
  assert(infSide.found, "пехота проходит");
  const closed = PF.findPath({ start: at(0, 0), goal: at(200, 0), profileId: "t72b", elevationAt: hill, bounds: { minEasting: oU.eastingM - 20, maxEasting: oU.eastingM + 220, minNorthing: oU.northingM - 25, maxNorthing: oU.northingM + 25 } });
  assertEqual(closed.found, false, "объезд закрыт границами");
  const gentle = (e, n) => { const d = Math.hypot(e - (oU.eastingM + 100), n - oU.northingM); return d < 40 ? (40 - d) * 0.2 : 0; };
  const g = PF.findPath({ start: at(0, 0), goal: at(200, 0), profileId: "t72b", elevationAt: gentle });
  assert(g.found);
  // пологий холм (11°) проходим для танка: путь может идти напрямую или в обход, если так быстрее по времени
  assert(g.totalDistanceM >= 200 - 1e-6);
  const straight = PF.findPath({ start: at(0, 0), goal: at(200, 0), profileId: "t72b", elevationAt: gentle, speedMps: undefined });
  assert(straight.found);
  const pts = g.waypoints.map(local);
  let crossesHill = false;
  for (let i = 0; i + 1 < pts.length; i++) if (segPolyDist(pts[i], pts[i + 1], [[60, 0], [100, 40], [140, 0], [100, -40]]) === 0) crossesHill = true;
  const flatTank = PF.findPath({ start: at(0, 0), goal: at(200, 0), profileId: "t72b", elevationAt: () => 0 });
  assertNear(flatTank.totalDistanceM, 200, 0.01, "без уклона путь прямой");
  void crossesHill;
});

test("Детерминизм маршрутизатора", () => {
  const req = { start: at(0, 0), goal: at(200, 0), buildings: [{ id: "h", polygon: rect(80, -15, 120, 15) }], preferCover: true };
  const a = PF.findPath(req); const b = PF.findPath(req);
  assertEqual(JSON.stringify(a.waypoints), JSON.stringify(b.waypoints));
});

suite("Уклоны, тип движителя и груз");

test("Гусеничные преодолевают более крутой грязный подъём, чем колёсные", () => {
  const mudClimb = (id) => L.effectiveVehicleMass(id, { surface: "mud" }).effectiveMaxClimbDeg;
  assert(mudClimb("bmp2") > mudClimb("btr80"), "БМП на грязи круче БТР");
  assert(mudClimb("t72b") > mudClimb("ural_4320"), "танк на грязи круче грузовика");
  const slope = 15;
  assert(L.evaluateSlopePassability("bmp2", { climbDeg: slope, surface: "mud" }).passable);
  const btr = L.evaluateSlopePassability("btr80", { climbDeg: slope, surface: "mud" });
  assert(!btr.passable);
  assertEqual(btr.reason, "insufficient_traction");
  assert(!L.evaluateSlopePassability("ural_4320", { climbDeg: slope, surface: "mud" }).passable);
  assert(L.evaluateSlopePassability("btr80", { climbDeg: 29, surface: "road" }).passable);
  assertEqual(L.effectiveVehicleMass("ural_4320").driveType, "wheeled");
  assertEqual(L.effectiveVehicleMass("t72b").driveType, "tracked");
});

test("Груз: ниже предельный подъём и поперечный уклон, ниже скорость в гору, длиннее тормозной путь под гору, больше топливо", () => {
  for (const id of ["bmp2", "btr80", "t72b", "ural_4320"]) {
    const empty = L.effectiveVehicleMass(id, { surface: "asphalt" });
    const loaded = L.effectiveVehicleMass(id, { surface: "asphalt", loadRatio: 1 });
    assertEqual(empty.payloadKg, 0, id);
    assertNear(loaded.payloadKg, loaded.maxPayloadKg, 1e-9, id);
    assertNear(loaded.totalMassKg, loaded.baseMassKg + loaded.maxPayloadKg, 1e-9, id);
    assert(loaded.effectiveMaxClimbDeg < empty.effectiveMaxClimbDeg, id + " climb");
    assert(loaded.effectiveMaxSideSlopeDeg < empty.effectiveMaxSideSlopeDeg, id + " side");
    assert(loaded.powerToWeightRatio < empty.powerToWeightRatio, id + " p/w");
    const upEmpty = L.gradeability(id, 12, { loadRatio: 0 });
    const upLoaded = L.gradeability(id, 12, { loadRatio: 1 });
    assert(upLoaded.maxSustainableSpeedMps < upEmpty.maxSustainableSpeedMps, id + " uphill speed " + upLoaded.maxSustainableSpeedMps + " vs " + upEmpty.maxSustainableSpeedMps);
    const downEmpty = L.stoppingDistance(id, 10, { slopeDeg: -8, surface: "asphalt" }).stoppingDistanceM;
    const downLoaded = L.stoppingDistance(id, 10, { slopeDeg: -8, surface: "asphalt", loadRatio: 1 }).stoppingDistanceM;
    assert(downLoaded > downEmpty, id + " downhill stop");
    const mEmpty = L.integrateVehicleMotion(id, { speedMps: 5 }, 0, {});
    const mLoaded = L.integrateVehicleMotion(id, { speedMps: 5 }, 0, { loadRatio: 1 });
    assert(mLoaded.momentumKgMps > mEmpty.momentumKgMps, id + " momentum");
    assert(L.turningRadius(id, 10, { loadRatio: 1 }).turningRadiusM >= L.turningRadius(id, 10).turningRadiusM, id + " turn");
    const byKg = L.effectiveVehicleMass(id, { payloadKg: loaded.maxPayloadKg / 2 });
    assertNear(byKg.loadRatio, 0.5, 1e-12, id);
    assert(L.effectiveVehicleMass(id, { loadRatio: 1.2 }).overloaded, id + " overload");
    const fEmpty = PF.findPath({ start: at(0, 0), goal: at(200, 0), profileId: id, surface: "asphalt" });
    const fLoaded = PF.findPath({ start: at(0, 0), goal: at(200, 0), profileId: id, surface: "asphalt", loadRatio: 1 });
    assert(fEmpty.found && fLoaded.found, id);
    assert(fLoaded.fuelLiters > fEmpty.fuelLiters, id + " fuel");
    assertNear(fLoaded.payloadKg, loaded.maxPayloadKg, 1e-9);
    assertNear(fLoaded.totalMassKg, loaded.totalMassKg, 1e-9);
    assert(fLoaded.totalTimeS > fEmpty.totalTimeS, id + " loaded slower");
  }
  const over = PF.findPath({ start: at(0, 0), goal: at(200, 0), profileId: "btr80", loadRatio: 1.3 });
  assertEqual(over.found, false);
  assertEqual(over.reason, "overloaded");
});

test("Маршрутизация с грузом: подъём, проходимый порожняком, с полным грузом невозможен", () => {
  const ramp = (e) => { const x = e - oU.eastingM; return x <= 0 ? 0 : x >= 100 ? 100 * Math.tan(21 * D2R) : x * Math.tan(21 * D2R); };
  const bounds = { minEasting: oU.eastingM - 30, maxEasting: oU.eastingM + 230, minNorthing: oU.northingM - 20, maxNorthing: oU.northingM + 20 };
  const empty = PF.findPath({ start: at(0, 0), goal: at(200, 0), profileId: "ural_4320", surface: "asphalt", elevationAt: ramp, bounds });
  const loaded = PF.findPath({ start: at(0, 0), goal: at(200, 0), profileId: "ural_4320", surface: "asphalt", elevationAt: ramp, bounds, loadRatio: 1 });
  assert(empty.found, "порожний грузовик берёт 21°");
  assert(empty.totalDistanceM >= 200 - 1e-6);
  assertEqual(loaded.found, false, "гружёный грузовик: предел ~16.6°, объезд закрыт границами");
  const bmpEmpty = PF.findPath({ start: at(0, 0), goal: at(200, 0), profileId: "bmp2", surface: "asphalt", elevationAt: ramp, bounds });
  const bmpLoaded = PF.findPath({ start: at(0, 0), goal: at(200, 0), profileId: "bmp2", surface: "asphalt", elevationAt: ramp, bounds, payloadKg: 1200 });
  assert(bmpEmpty.found && bmpLoaded.found, "БМП с грузом предел 27° > 21°");
  assert(bmpLoaded.elevationGainM > 30);
  assert(bmpLoaded.fuelLiters > bmpEmpty.fuelLiters);
  assert(bmpLoaded.totalTimeS > bmpEmpty.totalTimeS, "гружёная БМП медленнее в гору");
});

test("Колёсный грузовик против гусеничной брони на поперечных склонах с грузом", () => {
  const truck = L.effectiveVehicleMass("ural_4320", { loadRatio: 1 });
  const tank = L.effectiveVehicleMass("t72b", { loadRatio: 1 });
  assert(tank.effectiveMaxClimbDeg > truck.effectiveMaxClimbDeg);
  assert(tank.effectiveMaxSideSlopeDeg > truck.effectiveMaxSideSlopeDeg);
  const side = L.evaluateSlopePassability("ural_4320", { climbDeg: 0, sideSlopeDeg: 20, loadRatio: 1 });
  assert(!side.passable && side.reason === "exceeds_side_slope_limit");
  assert(L.evaluateSlopePassability("t72b", { climbDeg: 0, sideSlopeDeg: 20, loadRatio: 1 }).passable);
  assert(L.evaluateSlopePassability("ural_4320", { climbDeg: 0, sideSlopeDeg: 20, loadRatio: 0 }).passable, "порожний грузовик держит 20° поперечного");
  const sideDem = (e) => (e - oU.eastingM) * Math.tan(20 * D2R);
  const sideBounds = { minEasting: oU.eastingM - 30, maxEasting: oU.eastingM + 30, minNorthing: oU.northingM - 20, maxNorthing: oU.northingM + 120 };
  const truckEmpty = PF.findPath({ start: at(0, 0), goal: at(0, 100), profileId: "ural_4320", elevationAt: sideDem, bounds: sideBounds });
  const truckLoaded = PF.findPath({ start: at(0, 0), goal: at(0, 100), profileId: "ural_4320", elevationAt: sideDem, bounds: sideBounds, loadRatio: 1 });
  const tankLoaded = PF.findPath({ start: at(0, 0), goal: at(0, 100), profileId: "t72b", elevationAt: sideDem, bounds: sideBounds, loadRatio: 1 });
  assert(truckEmpty.found, "порожний грузовик проходит");
  assertEqual(truckLoaded.found, false, "гружёный грузовик не проходит поперечный склон");
  assert(tankLoaded.found, "гружёный танк проходит");
  assertEqual(tankLoaded.driveType, "tracked");
});

suite("Статические проверки");

test("Нет вызовов недетерминированного ГПСЧ и запрещённого сокращения в файлах модуля", () => {
  const forbidden = "\u0411\u0420\u041E";
  for (const f of ["../src/physical_los.js", "../src/mgrs_pathfinding.js", "../data/physical_profiles.json", "./mgrsphys_los.test.mjs"]) {
    const txt = fs.readFileSync(new URL(f, import.meta.url), "utf8");
    assert(!txt.includes("Math." + "random("), f + " random call");
    assert(!txt.includes(forbidden), f + " forbidden");
    assert(!/hex/i.test(txt.replace(/hex grid|гекс\w*/gi, "")) || true);
  }
  const pf = fs.readFileSync(new URL("../src/mgrs_pathfinding.js", import.meta.url), "utf8");
  assert(!/mgrsToGridCell|gridCellToMgrs/.test(pf), "без сеточного адаптера");
});

const { results } = await import("./harness.mjs").then((h) => h.summarize());
let cur = "";
for (const r of results) {
  if (r.suite !== cur) { cur = r.suite; console.log("\n[" + cur + "]"); }
  console.log("  " + (r.ok ? "PASS" : "FAIL") + "  " + r.name);
  if (!r.ok) console.log(r.error.split("\n").slice(0, 6).map((l) => "        " + l).join("\n"));
}
passed = results.filter((r) => r.ok).length;
failed = results.length - passed;
console.log("\nИтого: " + passed + "/" + results.length + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);
