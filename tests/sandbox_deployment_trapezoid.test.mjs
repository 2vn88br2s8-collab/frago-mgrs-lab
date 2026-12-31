// Трапециевидная полоса развёртывания: тыльное основание 10 км на глубине 15 км.
import assert from "node:assert/strict";
import fs from "node:fs";
import * as Q from "../src/quick_battle.js";
import * as D from "../src/sandbox_deployment.js";
import { distanceMeters, azimuthDeg, offsetMeters, latLonToUtm, utmToLatLon, utmZoneFor } from "../src/mgrs.js";
import { createGameState } from "../src/turn_engine.js";

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS ", name); }
  catch (e) { failed++; console.error("FAIL ", name, e && e.stack ? e.stack : e); }
}
const C = { lat: 50.585, lon: 30.235 };
const P = (e, n) => offsetMeters(C, e, n);
const data = JSON.parse(fs.readFileSync(new URL("../data/sandbox_deployment.json", import.meta.url), "utf8"));

function grid(p, origin = C) {
  const u = latLonToUtm(p.lat, p.lon, { zone: utmZoneFor(origin.lat, origin.lon) });
  return { x: u.eastingM, y: u.northingM };
}
function midpoint(a, b) {
  return { lat: (a.lat + b.lat) / 2, lon: (a.lon + b.lon) / 2 };
}
function inside(p, poly) {
  const q = grid(p, poly[0]), pts = poly.map((v) => grid(v, poly[0]));
  let hit = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i], b = pts[j];
    const dx = b.x - a.x, dy = b.y - a.y;
    const t = Math.max(0, Math.min(1, ((q.x - a.x) * dx + (q.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
    if (Math.hypot(q.x - a.x - t * dx, q.y - a.y - t * dy) <= 1.5) return true;
    if ((a.y > q.y) !== (b.y > q.y) && q.x < (b.x - a.x) * (q.y - a.y) / (b.y - a.y) + a.x) hit = !hit;
  }
  return hit;
}
function simple(poly) {
  const p = poly.map((v) => grid(v, poly[0]));
  const cr = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  for (let i = 0; i < p.length; i++) for (let j = i + 2; j < p.length; j++) {
    if (i === 0 && j === p.length - 1) continue;
    const a = p[i], b = p[(i + 1) % p.length], c = p[j], d = p[(j + 1) % p.length];
    if (cr(a, b, c) * cr(a, b, d) < 0 && cr(c, d, a) * cr(c, d, b) < 0) return false;
  }
  return true;
}
function build(axis = null, extra = {}) {
  return Q.buildSandboxScenario(Q.createDefaultSandboxSetup({
    ...(axis ? { contactAxis: axis } : {}),
    sides: { zsu: { task: { type: "defense" }, control: "human" }, rf: { task: { type: "attack" }, control: "ai" } },
    ...extra,
  }));
}
function arcMid(axis) {
  const lengths = axis.slice(1).map((p, i) => {
    const a = grid(axis[i], axis[0]), b = grid(p, axis[0]);
    return Math.hypot(b.x - a.x, b.y - a.y);
  });
  let remain = lengths.reduce((a, b) => a + b, 0) / 2;
  for (let i = 0; i < lengths.length; i++) {
    if (remain <= lengths[i] + 1e-6 || i === lengths.length - 1) {
      const t = remain / lengths[i];
      return { lat: axis[i].lat + (axis[i + 1].lat - axis[i].lat) * t, lon: axis[i].lon + (axis[i + 1].lon - axis[i].lon) * t };
    }
    remain -= lengths[i];
  }
}
function angle(a, b) {
  return Math.abs(((a - b + 540) % 360) - 180);
}
function verify(sc, axis, mid) {
  const v = axis ? D.validateContactAxis(axis) : null;
  for (const side of ["zsu", "rf"]) {
    const z = D.deploymentZone(sc, side);
    assert.equal(z.frontDepthM, 3000);
    assert.equal(z.rearDepthM, 18000);
    assert.equal(z.rearLine.length, 2);
    const frontLength = z.frontLine.slice(1).reduce((sum, pt, i) => sum + distanceMeters(z.frontLine[i], pt), 0);
    assert.ok(Math.abs(distanceMeters(z.rearLine[0], z.rearLine[1]) - 2 * frontLength) <= 1, side + " rear base is twice the front length");
    const fallback = v?.warnings.some((w) => w.code === "zone_self_intersection" && w.side === side);
    if (!fallback) {
      const n = z.frontLine.length;
      assert.deepEqual(z.polygon, [...z.frontLine, z.rearLine[1], z.rearLine[0]], "side lines join corresponding ends");
      assert.deepEqual(z.polygon[n - 1], z.frontLine[n - 1]);
    }
    assert.deepEqual(z.corners, z.polygon);
    // Измеряем в единой сетке UTM исходной точки, в том числе у границы зон.
    const ref = latLonToUtm(mid.lat, mid.lon);
    const proj = (pt) => latLonToUtm(pt.lat, pt.lon, { zone: ref.zone });
    const back = (x, y) => utmToLatLon(ref.zone, ref.hemisphere, x, y);
    const r0 = proj(z.rearLine[0]), r1 = proj(z.rearLine[1]);
    const rear = back((r0.eastingM + r1.eastingM) / 2, (r0.northingM + r1.northingM) / 2);
    // Направление нормали определяем по переднему краю в той же сетке:
    // для прямой оси он перпендикулярен нормали.
    let front;
    if (axis) {
      const m = D.validateContactAxis(axis).midpoint;
      // Используем направление, полученное в исходной сетке оси из середины оси.
      const axisUtm = latLonToUtm(axis[0].lat, axis[0].lon);
      const aa = latLonToUtm(m.lat, m.lon, { zone: axisUtm.zone });
      const sign = Math.sin((z.rearBearingDeg - m.axisBearingDeg) * Math.PI / 180);
      const rad = (m.axisBearingDeg + (sign < 0 ? -90 : 90)) * Math.PI / 180;
      front = utmToLatLon(axisUtm.zone, axisUtm.hemisphere, aa.eastingM + Math.sin(rad) * 3000, aa.northingM + Math.cos(rad) * 3000);
    } else {
      front = offsetMeters(mid, Math.sin(z.rearBearingDeg * Math.PI / 180) * 3000, Math.cos(z.rearBearingDeg * Math.PI / 180) * 3000);
    }
    assert.ok(Math.abs(distanceMeters(front, rear) - 15000) <= 3, side + " depth from front: " + distanceMeters(front, rear));
    // Азимуты сравниваются в сетке UTM самой оси.
    const bearingRef = axis ? latLonToUtm(axis[0].lat, axis[0].lon).zone : latLonToUtm(mid.lat, mid.lon).zone;
    const bearing = (a, b) => {
      const A = latLonToUtm(a.lat, a.lon, { zone: bearingRef });
      const B = latLonToUtm(b.lat, b.lon, { zone: bearingRef });
      return (Math.atan2(B.eastingM - A.eastingM, B.northingM - A.northingM) * 180 / Math.PI + 360) % 360;
    };
    assert.ok(angle(bearing(front, rear), z.rearBearingDeg) < 0.2, side + " base centred on midpoint normal");
    const rearDir = bearing(z.rearLine[0], z.rearLine[1]);
    assert.ok(Math.abs(angle(rearDir, z.rearBearingDeg) - 90) < 0.3, side + " rear base perpendicular to normal");
    assert.ok(Math.abs(distanceMeters(rear, z.rearLine[0]) - distanceMeters(rear, z.rearLine[1])) <= 1);
    if (v) {
      const { deploySide, ...rest } = v.zones[side];
      assert.deepEqual(rest, z, side + " validation and deployment zones are equal");
    }
    assert.deepEqual(sc.deployment.sides[side].zone, z);
  }
}

test("1. Data records the user requirements", () => {
  assert.equal(data.zone.rearBaseFactor, 2);
  assert.equal(data.zone.maxAxisLengthM, 10000);
  assert.equal(data.zone.depthM, 15000);
  assert.equal(data.zone.rearBaseWidthM, undefined);
  for (const k of ["rearBaseFactor", "maxAxisLengthM", "depthM"]) assert.equal(data.zone.sources[k], "user requirement", k);
});

test("2. Default axis: unchanged 5 km front and trapezoidal 10 km rear", () => {
  const sc = build();
  verify(sc, null, sc.location.center);
  for (const side of ["zsu", "rf"]) {
    const z = D.deploymentZone(sc, side);
    const f = D.deploymentFrame(sc, side);
    assert.equal(z.frontLine.length, 2);
    assert.ok(Math.abs(distanceMeters(z.frontLine[0], z.frontLine[1]) - 5000) < 1);
    assert.deepEqual(z.frontLine[0], D.deploymentLatLon(sc, side, -2500, 3000));
    assert.deepEqual(z.frontLine[1], D.deploymentLatLon(sc, side, 2500, 3000));
    assert.ok(angle(z.rearBearingDeg, f.rearBearingDeg) <= 0.05);
  }
});

for (const [label, length] of [["short", 4000], ["long", 8000]]) {
  test("3. " + label + " axis widens toward the rear", () => {
    const axis = [P(-length / 2, 0), P(length / 2, 0)];
    const sc = build(axis);
    verify(sc, axis, arcMid(axis));
    const phase = D.createDeploymentPhase(sc);
    for (const side of ["zsu", "rf"]) {
      const z = D.deploymentZone(sc, side);
      const frontWidth = distanceMeters(z.frontLine[0], z.frontLine[1]);
      assert.ok(Math.abs(frontWidth - length) < 2);
      const rearWidth = distanceMeters(z.rearLine[0], z.rearLine[1]);
      assert.ok(rearWidth > frontWidth);

      const u = sc.units.find((x) => x.side === side);
      const frame = D.deploymentFrame(sc, side);
      const first = sc.units.filter((x) => x.side === side && D.toLocal(frame, x.position).depthM < 3002);
      assert.ok(first.length > 0, side + " first line starts at front edge");

      // Точка на боковой части глубокой зоны: ширина на половине глубины — средняя.
      const localPoint = (across, depth) => {
        const q = offsetMeters(C, Math.sin(frame.rearBearingDeg * Math.PI / 180) * depth, Math.cos(frame.rearBearingDeg * Math.PI / 180) * depth);
        return offsetMeters(q, Math.sin(frame.axisBearingDeg * Math.PI / 180) * across, Math.cos(frame.axisBearingDeg * Math.PI / 180) * across);
      };
      const deepInner = localPoint(length / 2 + 600, 3000 + 10000);
      assert.equal(D.validateDeploymentMove(phase, side, u.id, deepInner).ok, true, side + " deep point inside trapezoid");
      // Точка за боковой границей трапеции.
      const lateral = length + 600;
      const deepOuter = localPoint(lateral, 3000 + 14000);
      const rejected = D.validateDeploymentMove(phase, side, u.id, deepOuter);
      assert.equal(rejected.ok, false, side + " point beyond side rejected");
      const ahead = D.deploymentLatLon(sc, side, 0, 2900);
      assert.equal(D.validateDeploymentMove(phase, side, u.id, ahead).ok, false);
      const beyond = D.deploymentLatLon(sc, side, 0, 18100);
      assert.equal(D.validateDeploymentMove(phase, side, u.id, beyond).ok, false);

      const norms = D.checkDeploymentNorms(phase, side, u.id, deepOuter);
      assert.ok(norms.violations.some((v) => v.code === "outside_deployment_zone"));
      const okNorms = D.checkDeploymentNorms(phase, side, u.id, deepInner);
      assert.equal(okNorms.violations.some((v) => v.code === "outside_deployment_zone"), false);
      for (const unit of sc.units.filter((x) => x.side === side)) assert.ok(inside(unit.position, z.polygon), unit.id);
    }

    // Покрытие задано по обоим фронтам: более глубокие тыльные основания выходят за него.
    const preliminary = D.validateContactAxis(axis, { depthM: 1 });
    const points = ["zsu", "rf"].flatMap((s) => preliminary.zones[s].polygon);
    const bounds = {
      minLat: Math.min(...points.map((p) => p.lat)) - 0.001,
      maxLat: Math.max(...points.map((p) => p.lat)) + 0.001,
      minLon: Math.min(...points.map((p) => p.lon)) - 0.001,
      maxLon: Math.max(...points.map((p) => p.lon)) + 0.001,
    };
    const shallow = D.validateContactAxis(axis, { depthM: 1, coverageBounds: bounds });
    assert.equal(shallow.warnings.some((w) => w.code === "strip_out_of_coverage"), false);
    const full = D.validateContactAxis(axis, { coverageBounds: bounds });
    assert.deepEqual(full.warnings.filter((w) => w.code === "strip_out_of_coverage").map((w) => w.side), ["zsu", "rf"]);
  });
}

test("4. Bent axes are simple or warn and fall back; tasks carry own new lines", () => {
  const axes = [
    [P(-4000, -500), P(-1000, 500), P(1500, -300), P(4000, 500)],
[P(0, -4000), C, P(4000, 0)],
    [P(-1500, 4000), P(-1500, 0), P(1500, 0), P(1500, 2500)],
  ];
  let warned = 0;
  for (const axis of axes) {
    const sc = build(axis);
    const v = D.validateContactAxis(axis);
    const committed = D.commitDeployment(D.createDeploymentPhase(sc)).scenario;
    const gs = createGameState({ ...committed, units: committed.units, turn: 1, playerSide: committed.playerSide });
    Q.applySandboxScenarioToState(gs, committed);
    for (const side of ["zsu", "rf"]) {
      const z = D.deploymentZone(sc, side);
      const warnings = v.warnings.filter((w) => w.code === "zone_self_intersection" && w.side === side);
      warned += warnings.length;
      assert.ok(simple(z.polygon), side + " zone polygon is simple");
      assert.deepEqual(D.deploymentZone(build(axis), side), z, "deterministic zone");
      const { deploySide, ...rest } = v.zones[side];
      assert.deepEqual(rest, z);
      for (const u of sc.units.filter((x) => x.side === side)) assert.ok(inside(u.position, z.polygon), side + " " + u.id + " inside");
      for (const src of [sc, committed, gs]) {
        assert.deepEqual(src.sideTasks[side].area.rearLine, D.deploymentZone(committed, side).rearLine);
        assert.deepEqual(src.sideTasks[side].area.frontLine, D.deploymentZone(committed, side).frontLine);
        assert.equal(src.sideTasks[side].area.rearBearingDeg, z.rearBearingDeg);
      }
    }
    const ao = Q.getAttackerObjectives(gs, "rf");
    assert.equal(ao.length, 1);
    assert.equal(ao[0].labelRu, "AO");
    assert.ok(committed.strongpointsBySide.zsu.length > 0);
  }
  assert.ok(warned > 0, "sharp hook emits zone_self_intersection");
});

test("5. Axis limit: 10 km commits; 10.01 km is an error and blocks commit", () => {
  const o = latLonToUtm(C.lat, C.lon);
  const at = (d) => {
    const p = utmToLatLon(o.zone, o.hemisphere, o.eastingM + d, o.northingM);
    return { lat: Math.round(p.lat * 1e6) / 1e6, lon: Math.round(p.lon * 1e6) / 1e6 };
  };
  const exact = [at(0), at(10000)];
  const ok = D.validateContactAxis(exact);
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.ok(Math.abs(ok.lengthM - 10000) < 0.11);
  assert.equal(ok.errors.length, 0);
  const sc = build(exact);
  verify(sc, sc.location.contactAxis, ok.midpoint);
  assert.doesNotThrow(() => D.commitDeployment(D.createDeploymentPhase(sc)));

  const long = [at(0), at(10010)];
  const bad = D.validateContactAxis(long);
  assert.equal(bad.ok, false);
  const err = bad.errors.find((e) => e.code === "axis_too_long");
  assert.ok(err);
  assert.equal(err.reasonRu, "Линия фронта длиннее 10 км");
  assert.equal(bad.warnings.some((w) => w.code === "axis_too_long"), false);
  assert.equal(Q.validateSandboxSetup(Q.createDefaultSandboxSetup({ contactAxis: long })).ok, false);

  const blocked = (e) => e instanceof RangeError && e.code === "axis_too_long" && e.message === "Линия фронта длиннее 10 км";
  for (const where of ["setup", "scenarioSetup", "location"]) {
    const phase = D.createDeploymentPhase(sc);
    phase.setup = structuredClone(phase.setup);
    phase.scenario = {
      ...phase.scenario,
      setup: structuredClone(phase.scenario.setup),
      location: structuredClone(phase.scenario.location),
    };
    if (where === "setup") phase.setup.contactAxis = long;
    if (where === "scenarioSetup") phase.scenario.setup.contactAxis = long;
    if (where === "location") phase.scenario.location.contactAxis = long;
    assert.throws(() => D.commitDeployment(phase), blocked, where);
    const gs = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
    assert.throws(() => Q.applySandboxScenarioToState(gs, { ...phase.scenario, location: { ...phase.scenario.location, contactAxis: long } }), blocked);
  }

  const short = D.validateContactAxis([at(0), at(4000)]);
  assert.equal(short.ok, true);
  assert.ok(short.warnings.some((w) => w.code === "axis_too_short"));

  const def = D.createDeploymentPhase(build());
  assert.doesNotThrow(() => D.commitDeployment(def));
  for (const side of ["zsu", "rf"]) {
    const z = D.deploymentZone(def.scenario, side);
    assert.ok(distanceMeters(z.frontLine[0], z.frontLine[1]) <= 10000);
  }
});

console.log("Итого: " + passed + " PASS, " + failed + " FAIL");
if (failed) process.exit(1);
