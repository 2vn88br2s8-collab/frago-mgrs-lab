// Универсальность оверлеев: произвольные зоны UTM, южное полушарие и плоские метры без зоны.
import assert from "node:assert/strict";
import test from "node:test";
import { latLonToUtm, utmToLatLon, latLonToMgrs } from "../src/mgrs.js";
import { normalizeOverlayPosition, projectWorld, drawCasevacOverlay, hitTestCasevacOverlay } from "../ui/mgrs_casevac_overlay.js";
import { drawCoaFscmOverlay, hitTestCoaIstar } from "../ui/mgrs_coa_istar_overlay.js";
import { buildSensorZoneOverlaySpec, renderSensorZoneSvg } from "../src/sensor_viz.js";
import { buildEngineeringOverlaySpec, drawEngineeringOnCanvas, findFortificationCoverForPoint } from "../src/engineering_viz.js";

function canvas() {
  const calls = [];
  const state = {};
  const ctx = new Proxy(state, {
    get(t, k) {
      if (k in t) return t[k];
      if (k === "measureText") return (s) => ({ width: String(s).length * 6 });
      if (k === "createLinearGradient" || k === "createRadialGradient") return () => ({ addColorStop() {} });
      return (...args) => { calls.push([k, ...args]); };
    },
    set(t, k, v) { t[k] = v; return true; },
  });
  return { ctx, calls };
}
function near(a, b, tol = 1.5, msg = "") {
  assert.ok(Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol, msg + " " + a + " != " + b);
}
function nearPoint(p, x, y, tol = 1.5) {
  assert.ok(p, "point missing");
  near(p.x, x, tol, "x:");
  near(p.y, y, tol, "y:");
}

const AREAS = [
  { name: "33N", lat: 45.5, lon: 15.0, zone: 33, hemisphere: "N" },
  { name: "56S", lat: -34.0, lon: 151.0, zone: 56, hemisphere: "S" },
];

for (const area of AREAS) {
  const origin = latLonToUtm(area.lat, area.lon);
  const U = (dx = 0, dy = 0, extra = {}) => ({ eastingM: origin.eastingM + dx, northingM: origin.northingM + dy, zone: area.zone, ...extra });
  const full = (dx = 0, dy = 0) => U(dx, dy, { hemisphere: area.hemisphere });
  const ll = (e, n) => utmToLatLon(area.zone, area.hemisphere, e, n);
  const fromGeo = (lat, lon) => {
    const u = latLonToUtm(lat, lon, { zone: area.zone });
    return { x: 400 + (u.eastingM - origin.eastingM), y: 400 - (u.northingM - origin.northingM) };
  };
  const metric = () => ({
    width: 800, height: 800, metersPerPixel: 1,
    worldToScreen(e, n) { return { x: 400 + e - origin.eastingM, y: 400 - (n - origin.northingM) }; },
  });
  const geo = (extra = {}) => ({
    width: 800, height: 800, centerLat: area.lat, centerLon: area.lon,
    worldToScreen(lat, lon) {
      assert.equal(typeof lat, "number");
      assert.equal(typeof lon, "number");
      return fromGeo(lat, lon);
    },
    ...extra,
  });

  test(area.name + ": UTM, MGRS and lat/lon positions resolve to the same place", () => {
    assert.equal(origin.zone, area.zone);
    assert.equal(origin.hemisphere, area.hemisphere);
    const p = full(60, 30);
    const g = ll(p.eastingM, p.northingM);
    for (const input of [p, latLonToMgrs(g.lat, g.lon), g]) {
      const n = normalizeOverlayPosition(input, geo());
      assert.equal(n.zone, area.zone);
      assert.equal(n.hemisphere, area.hemisphere);
      nearPoint(projectWorld(input, geo()), 460, 370);
    }
    const bare = { eastingM: p.eastingM, northingM: p.northingM };
    nearPoint(projectWorld(bare, geo()), 460, 370);
    for (const [v, o] of [
      [geo({ utmZone: area.zone }), {}],
      [geo({ zone: area.zone }), {}],
      [geo(), { utmZone: area.zone }],
    ]) {
      const n = normalizeOverlayPosition(bare, v, o);
      assert.equal(n.zone, area.zone);
      assert.equal(n.hemisphere, area.hemisphere);
    }
  });

  test(area.name + ": hemisphere comes from point, view, latitude or view centre", () => {
    const p = U(60, 30);
    const other = area.hemisphere === "N" ? "S" : "N";
    assert.equal(normalizeOverlayPosition(full(), { ...metric(), hemisphere: other }).hemisphere, area.hemisphere);
    assert.equal(normalizeOverlayPosition(p, { ...metric(), hemisphere: area.hemisphere }).hemisphere, area.hemisphere);
    assert.equal(normalizeOverlayPosition(p, metric(), { hemisphere: area.hemisphere }).hemisphere, area.hemisphere);
    assert.equal(normalizeOverlayPosition({ ...p, latitude: area.lat }, metric()).hemisphere, area.hemisphere);
    assert.equal(normalizeOverlayPosition(p, { ...metric(), centerLat: area.lat }).hemisphere, area.hemisphere);
    const unknown = normalizeOverlayPosition(p, metric());
    assert.equal(unknown.lat, null);
    assert.equal(unknown.lon, null);
    assert.equal(unknown.hemisphere, null);
    assert.equal(unknown.local, true);
  });

  test(area.name + ": CASEVAC and COA render and hit-test in geographic view", () => {
    const view = geo();
    const casualty = { stabPoints: [{ id: "stab", side: "zsu", pos: U(60, 30) }] };
    const c = canvas();
    assert.equal(drawCasevacOverlay(c.ctx, view, casualty).stabPoints, 1);
    assert.ok(c.calls.some(([k, x, y, w, h]) => k === "strokeRect" && Math.abs(x + w / 2 - 460) < 1.5 && Math.abs(y + h / 2 - 370) < 1.5));
    assert.equal(hitTestCasevacOverlay(460, 370, view, casualty)?.id, "stab");
    assert.equal(hitTestCasevacOverlay(100, 100, view, casualty), null);

    const g = ll(origin.eastingM, origin.northingM);
    for (const center of [U(), full(), g]) {
      const coa = { fscmZones: [{ id: "circle", kind: "NFA", shape: "circle", center, radiusM: 100 }] };
      const d = canvas();
      assert.equal(drawCoaFscmOverlay(d.ctx, view, coa).drawn, 1);
      const hit = hitTestCoaIstar(480, 400, view, { coaState: coa }, 2);
      assert.ok(hit, "inside circle");
      assert.equal(hitTestCoaIstar(530, 400, view, { coaState: coa }, 2), null);
    }
  });

  test(area.name + ": sensor and engineering overlays use the derived hemisphere", () => {
    const seen = [];
    const project = (p) => {
      seen.push(p);
      let e = p.eastingM ?? p.easting;
      let n = p.northingM ?? p.northing;
      if (p.utm) { e = p.utm.eastingM; n = p.utm.northingM; }
      return { x: 2 * (e - origin.eastingM), y: -2 * (n - origin.northingM) };
    };
    const input = { type: "cbr", launch: { center: U(), radiusM: 100 }, impact: { center: U(200, 100), radiusM: 50 } };
    const frozen = JSON.stringify(input);
    for (const opts of [
      { project, view: { hemisphere: area.hemisphere } },
      { project, view: { centerLat: area.lat, centerLon: area.lon } },
    ]) {
      seen.length = 0;
      const spec = buildSensorZoneOverlaySpec(input, opts);
      const z = spec.zones.find((q) => q.role === "launch");
      nearPoint(z.center, 0, 0);
      near(z.rx, 200);
      assert.ok(seen.length >= 2);
      for (const p of seen) {
        assert.equal(p.zone, area.zone);
        assert.equal(p.hemisphere, area.hemisphere);
      }
      assert.ok(renderSensorZoneSvg(spec).includes("<svg"));
    }
    seen.length = 0;
    buildSensorZoneOverlaySpec({ type: "cbr", launch: { center: U(), radiusM: 100 } }, { project });
    assert.ok(seen.every((p) => p.hemisphere === undefined), "unknown hemisphere is not invented");
    assert.equal(JSON.stringify(input), frozen);

    const a = ll(origin.eastingM - 50, origin.northingM);
    const b = ll(origin.eastingM + 50, origin.northingM);
    const fort = { id: "trench", type: "trench_line", stage: "standing_trench", side: "zsu", line: [a, b] };
    const spec = buildEngineeringOverlaySpec({ fortifications: [fort] });
    assert.equal(spec.items.length, 1);
    const ua = latLonToUtm(a.lat, a.lon);
    const ub = latLonToUtm(b.lat, b.lon);
    nearPoint(spec.items[0].points[0], ua.eastingM, -ua.northingM, 0.02);
    nearPoint(spec.items[0].points[1], ub.eastingM, -ub.northingM, 0.02);
    const mgrsSpec = buildEngineeringOverlaySpec({ fortifications: [{ ...fort, line: [latLonToMgrs(a.lat, a.lon), latLonToMgrs(b.lat, b.lon)] }] });
    nearPoint(mgrsSpec.items[0].points[0], ua.eastingM, -ua.northingM, 2);
    const c = canvas();
    drawEngineeringOnCanvas(c.ctx, { fortifications: [fort] }, { project: (p) => fromGeo(p.lat, p.lon), pxPerMeter: 1 });
    assert.ok(c.calls.length > 0);
    assert.ok(findFortificationCoverForPoint(ll(origin.eastingM, origin.northingM + 3), [fort]));
  });
}

test("easting/northing without any zone stays planar metric and never assumes a UTM zone", () => {
  for (const [e, n] of [[120, 80], [320000, 5050000]]) {
    const p = { eastingM: e, northingM: n };
    const norm = normalizeOverlayPosition(p);
    assert.deepEqual(norm, { lat: null, lon: null, e, n, zone: null, hemisphere: null, local: true });
    assert.deepEqual(normalizeOverlayPosition([e, n]), norm);

    const args = [];
    const view = {
      width: 800, height: 800, metersPerPixel: 0.5,
      worldToScreen(x, y) { args.push([x, y]); return { x: 300 + 2 * (x - e), y: 300 - 2 * (y - n) }; },
    };
    nearPoint(projectWorld(p, view), 300, 300);
    assert.deepEqual(args[0], [e, n]);
    const localView = { ...view, worldToScreen(x, y) { return { x: 300 + 2 * x, y: 300 - 2 * y }; } };
    nearPoint(projectWorld({ x: 0, y: 0, frame: "local" }, localView), 300, 300);

    const casualty = { stabPoints: [{ id: "planar", side: "zsu", pos: p }] };
    const c = canvas();
    assert.equal(drawCasevacOverlay(c.ctx, view, casualty).stabPoints, 1);
    assert.equal(hitTestCasevacOverlay(300, 300, view, casualty)?.id, "planar");

    const coa = { fscmZones: [{ id: "planar-circle", kind: "NFA", shape: "circle", center: p, radiusM: 50 }] };
    assert.equal(drawCoaFscmOverlay(canvas().ctx, view, coa).drawn, 1);
    assert.ok(hitTestCoaIstar(380, 300, view, { coaState: coa }, 2));
    assert.equal(hitTestCoaIstar(430, 300, view, { coaState: coa }, 2), null);

    const received = [];
    const latlonMode = {
      projection: "latlon",
      worldToScreen(q) {
        assert.equal(typeof q, "object");
        received.push(q);
        return { x: q.eastingM, y: -q.northingM };
      },
    };
    nearPoint(projectWorld(p, latlonMode), e, -n);
    assert.equal(received[0].zone, null);
    assert.equal(received[0].hemisphere, null);

    const sensor = buildSensorZoneOverlaySpec({ type: "cbr", launch: { center: p, radiusM: 50 } });
    nearPoint(sensor.zones[0].center, e, -n);
    const sensorPoints = [];
    buildSensorZoneOverlaySpec({ type: "cbr", launch: { center: p, radiusM: 50 } }, {
      project(q) { sensorPoints.push(q); return { x: q.eastingM ?? q.easting, y: -(q.northingM ?? q.northing) }; },
    });
    assert.ok(sensorPoints.length > 0);
    assert.ok(sensorPoints.every((q) => q.zone === undefined && q.hemisphere === undefined));

    const eng = buildEngineeringOverlaySpec({
      fortifications: [{ id: "f", type: "trench_line", side: "zsu", line: [p, { eastingM: e + 20, northingM: n }] }],
    });
    nearPoint(eng.items[0].points[0], e, -n);
    nearPoint(eng.items[0].points[1], e + 20, -n);
  }
});

test("engineering lat/lon outside UTM range keeps the metric approximation", () => {
  const lat = 88, lon = 10;
  const spec = buildEngineeringOverlaySpec({
    fortifications: [{ id: "polar", type: "trench_line", side: "zsu", line: [{ lat, lon }, { lat, lon: lon + 1 }] }],
  });
  assert.equal(spec.items.length, 1);
  nearPoint(spec.items[0].points[0], lon * 111320 * Math.cos(lat * Math.PI / 180), -lat * 110540, 0.02);
});
