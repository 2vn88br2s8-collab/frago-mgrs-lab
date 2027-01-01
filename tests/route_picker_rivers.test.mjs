// Подписи режимов, разбивка маршрута, реки-полигоны и точка остановки у разрушенной переправы.
import assert from "node:assert/strict";
import * as FR from "../src/fastest_route.js";
import * as PF from "../src/mgrs_pathfinding.js";
import * as MM from "../src/maneuver_modes.js";
import * as W from "../src/battle_terrain_water.js";
import { utmToLatLon } from "../src/mgrs.js";

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + ((e && e.stack) || e)); }
}
const Z = 35, H = "S", E = 400000, N = 6000000;
const pt = (x, y) => {
  const ll = utmToLatLon(Z, H, E + x, N + y);
  return { zone: Z, hemisphere: H, eastingM: E + x, northingM: N + y, lat: ll.lat, lon: ll.lon };
};
const river = { id: "rv", polygon: [pt(-600, -12), pt(600, -12), pt(600, 12), pt(-600, 12)] };
const bridge = (id, x, extra = {}) => ({
  id, type: "bridge", polyline: [pt(x, -16), pt(x, 16)], widthM: 12, labelRu: "мост", ...extra,
});
const main = bridge("main_bridge", 0, { status: "destroyed" });
const alt = bridge("alt_bridge", 250, { status: "ready" });
const unit = (profileId = "t72b") => ({ id: "u", position: pt(0, -80), vehicleProfileId: profileId });

function wetSamples(points) {
  const out = [];
  for (let i = 0; i + 1 < points.length; i++) {
    const conv = (p) => {
      if (Number.isFinite(p.eastingM)) return { x: p.eastingM - E, y: p.northingM - N };
      if (p.utm) return { x: (p.utm.eastingM ?? p.utm.easting) - E, y: (p.utm.northingM ?? p.utm.northing) - N };
      throw new Error("нет координат UTM");
    };
    const a = conv(points[i]), b = conv(points[i + 1]);
    const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 2));
    for (let k = 0; k <= n; k++) {
      const x = a.x + (b.x - a.x) * k / n, y = a.y + (b.y - a.y) * k / n;
      if (x > -600 && x < 600 && y > -12 && y < 12) out.push({ x, y });
    }
  }
  return out;
}
function assertViaAlt(route) {
  assert.equal(route.found, true, route.reason);
  const wet = wetSamples(route.points ?? route.waypoints);
  assert(wet.length > 0, "маршрут должен перейти реку");
  for (const p of wet) assert(Math.abs(p.x - 250) <= 8, "маршрут в воде вне известной переправы: " + JSON.stringify(p));
}

test("режим участка straight имеет русскую и украинскую подписи", () => {
  assert.equal(PF.ROUTE_MODES.straight.id, "straight");
  assert.equal(PF.ROUTE_MODES.straight.label, "Напрямую");
  assert.equal(PF.ROUTE_MODES.straight.labelUk, "Навпростець");
  assert.equal(typeof PF.ROUTE_MODES.straight.descriptionRu, "string");
  assert.equal(PF.ROUTE_LEG_MODES.straight, PF.ROUTE_MODES.straight);
  assert.deepEqual([...PF.ROUTE_MODE_IDS], ["fastest", "roads_only", "cross_country", "manual"]);
  assert.equal(PF.isKnownRouteMode("straight"), false);
});

test("разбивка принимает lengthM и distanceM, без двойного счёта", () => {
  const a = FR.formatRouteBreakdown([{ kind: "road", surface: "asphalt", lengthM: 300, timeS: 30 }]);
  const b = FR.formatRouteBreakdown([{ kind: "road", surface: "asphalt", distanceM: 300, timeS: 30 }]);
  const c = FR.formatRouteBreakdown([{ kind: "road", surface: "asphalt", lengthM: 300, distanceM: 300, timeS: 30 }]);
  assert.deepEqual(b, a);
  assert.deepEqual(c, a);
  assert.equal(a.breakdownRu, "асфальт 0,3 км");
});

test("участки planManeuverRoute содержат одинаковые distanceM и lengthM", () => {
  const route = MM.planManeuverRoute(unit(), pt(200, -80), "contact", {});
  assert.equal(route.found, true, route.reason);
  assert(route.segments.length > 0);
  for (const s of route.segments) assert.equal(s.lengthM, s.distanceM);
  const old = route.segments.map(({ lengthM, ...s }) => s);
  const now = FR.formatRouteBreakdown(route.segments);
  assert(now.breakdownRu.length > 0);
  assert(Math.abs(now.breakdown.reduce((v, s) => v + s.lengthM, 0) - 200) <= 1);
  assert.deepEqual(FR.formatRouteBreakdown(old), now);
});

test("roads_only без дорог отказывает с понятной русской причиной", () => {
  for (const extra of [{}, { roadSegments: [] }, { roadSegments: [{ points: [pt(0, -80)] }] }]) {
    const base = { start: pt(0, -80), goal: pt(200, -80), profileId: "t72b", routeMode: "roads_only", ...extra };
    for (const fn of [
      () => FR.planFastestRoute(base),
      () => PF.findPath(base),
      () => MM.planManeuverRoute(unit(), pt(200, -80), "contact", { routeMode: "roads_only", ...extra }),
    ]) {
      let r;
      assert.doesNotThrow(() => { r = fn(); });
      assert.equal(r.found, false);
      assert.match(r.reason, /на карте нет дорог/);
      assert.doesNotMatch(r.reason, /[A-Za-z]{3,}/);
    }
  }
});

for (const routeMode of ["fastest", "cross_country"]) {
  test(routeMode + ": река-полигон, маршрут манёвра идёт через известный целый мост", () => {
    const r = MM.planManeuverRoute(unit(), pt(0, 80), "contact", {
      routeMode, rivers: [river], crossings: [], bridges: [alt],
    });
    assertViaAlt(r);
  });

  test(routeMode + ": планировщик учитывает Known-представление переправ через реку-полигон", () => {
    const base = { start: pt(0, -80), goal: pt(0, 80), profileId: "t72b", routeMode, rivers: [river], waterCrossings: [main, alt] };
    assertViaAlt(FR.planFastestRoute({ ...base, crossingView: [main, alt] }));
  });

  test(routeMode + ": переправа, заданная полигоном, используется для перехода реки", () => {
    const polyBridge = {
      id: "poly_bridge", type: "bridge", widthM: 12,
      polygon: [pt(244, -16), pt(256, -16), pt(256, 16), pt(244, 16)],
    };
    const r = MM.planManeuverRoute(unit(), pt(0, 80), "contact", {
      routeMode, rivers: [river], bridges: [polyBridge],
    });
    assertViaAlt(r);
  });

  test(routeMode + ": плавающий транспорт преодолевает реку вплавь по правилам плавания", () => {
    const base = { start: pt(0, -80), goal: pt(0, 80), profileId: "btr80", routeMode, rivers: [river] };
    const swim = FR.planFastestRoute(base);
    assert.equal(swim.found, true, swim.reason);
    assert(swim.usedCrossings.some((c) => c.type === "swim"), JSON.stringify(swim.usedCrossings));
    const fastCurrent = FR.planFastestRoute({ ...base, rivers: [{ ...river, currentMps: 3 }] });
    assert.equal(fastCurrent.found, false);
    const tank = FR.planFastestRoute({ ...base, profileId: "t72b" });
    assert.equal(tank.found, false);
  });
}

test("ручной прямой участок пересекает реку-полигон только по известному мосту", () => {
  const base = { start: pt(250, -80), goal: pt(250, 80), profileId: "t72b", routeMode: "manual", legMode: "straight", rivers: [river] };
  const over = FR.planFastestRoute({ ...base, crossings: [alt] });
  assertViaAlt(over);
  const blocked = FR.planFastestRoute({ ...base, start: pt(0, -80), goal: pt(0, 80), crossings: [alt] });
  assert.equal(blocked.found, false);
});

test("roads_only не позволяет обычной дороге пересечь реку-полигон", () => {
  const road = (isBridge) => ({ points: [pt(0, -80), pt(0, 80)], surface: "asphalt", widthM: 6, bridge: isBridge });
  const base = { start: pt(0, -80), goal: pt(0, 80), profileId: "t72b", routeMode: "roads_only", rivers: [river] };
  assert.equal(FR.planFastestRoute({ ...base, roadSegments: [road(false)] }).found, false);
  assert.equal(FR.planFastestRoute({ ...base, roadSegments: [road(true)] }).found, true);
});

test("манёвр передаёт отдельные водные участки и переправы среды", () => {
  const water = { ...river, id: "water_rv", geometryType: "polygon" };
  const r = MM.planManeuverRoute(unit(), pt(0, 80), "contact", {
    routeMode: "fastest", waterSegments: [water], waterCrossings: [alt],
  });
  assertViaAlt(r);
});

const destroyed = {
  id: "narrow", type: "bridge", status: "destroyed", widthM: 6,
  polyline: [pt(500, 297), pt(500, 303), pt(500, 303)], labelRu: "мост",
};
const eastWest = { ...destroyed, polyline: [pt(490, 300), pt(510, 300)] };

test("длинный участок через переправу обнаруживается по всей геометрии", () => {
  const route = { segments: [{ points: [pt(100, 300), pt(1500, 300)] }] };
  assert.equal(W.routeSegmentMatchesCrossing(
    { e: E + 100, n: N + 300 }, { e: E + 1500, n: N + 300 }, eastWest, Z, H,
  ), false, "середина участка находится далеко от переправы");
  const hit = W.findFirstImpassableCrossing(route, [eastWest]);
  assert(hit);
  assert.equal(hit.crossingId, "narrow");
  assert.equal(hit.segmentIndex, 0);

  const polygon = { id: "poly", type: "bridge", status: "destroyed",
    polygon: [pt(490, 295), pt(510, 295), pt(510, 305), pt(490, 305)] };
  assert.equal(W.findFirstImpassableCrossing([pt(100, 300), pt(1500, 300)], [polygon])?.crossingId, "poly");
  assert.equal(W.findFirstImpassableCrossing([pt(100, 330), pt(1500, 330)], [eastWest]), null);
  assert.equal(W.findFirstImpassableCrossing([pt(100, 300), pt(1500, 300)], [{ ...eastWest, status: "repaired" }]), null);
});

test("из нескольких переправ на одном участке выбирается первая по ходу движения", () => {
  const second = { ...eastWest, id: "second", polyline: [pt(900, 300), pt(920, 300)] };
  assert.equal(W.findFirstImpassableCrossing([pt(100, 300), pt(1500, 300)], [second, eastWest]).crossingId, "narrow");
  assert.equal(W.findFirstImpassableCrossing([pt(1500, 300), pt(100, 300)], [second, eastWest]).crossingId, "second");
});

test("точка остановки — берег со стороны подхода в обоих направлениях", () => {
  const forward = W.findFirstImpassableCrossing([pt(100, 300), pt(1500, 300)], [eastWest]);
  const backward = W.findFirstImpassableCrossing([pt(1500, 300), pt(100, 300)], [eastWest]);
  assert.deepEqual(forward.stopPoint, eastWest.polyline[0]);
  assert.deepEqual(backward.stopPoint, eastWest.polyline[1]);

  const latlon = (p) => ({ lat: p.lat, lon: p.lon });
  const reverseBridge = { ...eastWest, polyline: [...eastWest.polyline].reverse().map(latlon) };
  const geo = W.findFirstImpassableCrossing([latlon(pt(1500, 300)), latlon(pt(100, 300))], [reverseBridge]);
  assert.deepEqual(geo.stopPoint, latlon(eastWest.polyline[1]));

  const polygon = { id: "poly", status: "destroyed",
    polygon: [pt(490, 295), pt(510, 295), pt(510, 305), pt(490, 305)] };
  const pg = W.findFirstImpassableCrossing([pt(1500, 300), pt(100, 300)], [polygon]);
  assert(Math.abs(pg.stopPoint.lat - pt(510, 300).lat) < 1e-6);
  assert(Math.abs(pg.stopPoint.lon - pt(510, 300).lon) < 1e-6);
});

test("без данных о берегах точка остановки — начало участка", () => {
  const pointCrossing = { id: "point", type: "bridge", status: "destroyed", widthM: 10, position: pt(500, 300) };
  const start = pt(100, 300);
  const hit = W.findFirstImpassableCrossing([start, pt(1500, 300)], [pointCrossing]);
  assert(hit);
  assert.deepEqual(hit.stopPoint, start);
  assert.equal(hit.reason, "переправа разрушена");
});

console.log("Итого: " + passed + " passed, " + failed + " failed");
if (failed) process.exitCode = 1;
