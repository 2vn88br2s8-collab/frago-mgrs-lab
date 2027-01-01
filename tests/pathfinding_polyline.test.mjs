import assert from "node:assert/strict";
import { findPath } from "../src/mgrs_pathfinding.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS ", name); }
  catch (e) { failed++; console.error("FAIL ", name, e && e.stack ? e.stack : e); }
}

function scene(zone = 35) {
  const p = (x, y) => ({ zone, hemisphere: "N", eastingM: 300000 + x, northingM: 5300000 + y });
  const river = { id: "rv", polygon: [p(-600, -12), p(600, -12), p(600, 12), p(-600, 12)] };
  const base = { start: p(0, -80), goal: p(0, 80), profileId: "t72b", rivers: [river] };
  return { p, base };
}

const { p, base } = scene();
const axis = () => [p(120, -30), p(120, 0), p(120, 30)];
const bridge = (geometry) => ({ id: "b", type: "bridge", widthM: 12, ...geometry });
const ids = (r) => (r.usedCrossings ?? []).map((c) => c.id);

test("переправа в виде polyline даёт тот же маршрут, что points и line", () => {
  const expected = findPath({ ...base, crossings: [bridge({ points: axis() })] });
  assert.equal(expected.found, true);
  assert.deepEqual(ids(expected), ["b"]);
  for (const geometry of [
    { polyline: axis() },
    { line: axis() },
    { points: [], polyline: axis() },
    { points: [p(300, 300)], polyline: axis() },
    { polygon: [], polyline: axis() },
    { points: axis(), polyline: [p(400, -30), p(400, 30)] },
  ]) {
    const r = findPath({ ...base, crossings: [bridge(geometry)] });
    assert.equal(r.found, true, r.reason);
    assert.deepEqual(ids(r), ["b"]);
    assert.deepEqual(r.waypoints, expected.waypoints);
    assert.equal(r.totalDistanceM, expected.totalDistanceM);
  }
  const direct = findPath({ ...base, crossings: [Object.assign(axis(), { widthM: 12 })] });
  assert.equal(direct.found, true, direct.reason);
  assert.equal(direct.totalDistanceM, expected.totalDistanceM);
});

test("polyline работает в другой зоне и через известные стороне переправы", () => {
  const s = scene(18);
  const c = bridge({ polyline: [s.p(0, -30), s.p(0, 30)] });
  const r = findPath({ ...s.base, crossings: [c] });
  assert.equal(r.found, true, r.reason);
  assert.deepEqual(ids(r), ["b"]);
  const known = findPath({ ...s.base, crossings: [], crossingView: [{ ...c, status: "ready" }] });
  assert.equal(known.found, true, known.reason);
  assert.deepEqual(ids(known), ["b"]);
  const destroyed = findPath({ ...s.base, crossings: [], crossingView: [{ ...c, status: "destroyed" }] });
  assert.equal(ids(destroyed).includes("b"), false);
});

test("переправа по полигону, по одной точке положения и по единственной точке polyline", () => {
  const square = [p(-20, -20), p(20, -20), p(20, 20), p(-20, 20)];
  const expected = findPath({ ...base, crossings: [bridge({ polygon: square, widthM: 40 })] });
  assert.equal(expected.found, true, expected.reason);
  for (const geometry of [
    { position: p(0, 0) },
    { points: [], position: p(0, 0) },
    { polyline: [p(0, 0)] },
    { polyline: [], position: p(0, 0) },
  ]) {
    const r = findPath({ ...base, crossings: [bridge({ ...geometry, widthM: 40 })] });
    assert.equal(r.found, true, r.reason);
    assert.deepEqual(ids(r), ["b"]);
    assert.deepEqual(r.waypoints, expected.waypoints);
  }
  const narrow = findPath({ ...base, crossings: [{ id: "b", type: "bridge", position: p(0, 0) }] });
  assert.equal(ids(narrow).includes("b"), false, "ширина по умолчанию 12 м не перекрывает реку шириной 24 м");
});

test("забор и железнодорожный переезд читают polyline", () => {
  const straight = { start: p(0, -80), goal: p(0, 80), profileId: "t72b" };
  const wall = [p(-200, 0), p(200, 0)];
  const a = findPath({ ...straight, fences: [{ id: "f", type: "light_wood", points: wall }] });
  const b = findPath({ ...straight, fences: [{ id: "f", type: "light_wood", polyline: wall }] });
  assert.deepEqual(b, a);

  const rail = { id: "rail", points: [p(-800, 0), p(800, 0)] };
  const cross = [p(150, -30), p(150, 30)];
  const r1 = findPath({ ...straight, railways: [rail], levelCrossings: [{ id: "lc", points: cross }] });
  const r2 = findPath({ ...straight, railways: [{ id: "rail", polyline: rail.points }], levelCrossings: [{ id: "lc", polyline: cross }] });
  assert.equal(r1.found, true, r1.reason);
  assert.deepEqual(r2, r1);
});

test("исходные данные переправ не изменяются", () => {
  const c = bridge({ points: [], polyline: axis() });
  const before = structuredClone(c);
  findPath({ ...base, crossings: [c] });
  assert.deepEqual(c, before);
});

test("некорректная геометрия возвращает понятную ошибку на русском", () => {
  const cases = [
    { crossings: [bridge({})] },
    { crossings: [bridge({ polyline: "bad" })] },
    { crossings: [bridge({ polyline: [null, p(0, 30)] })] },
    { crossings: [bridge({ points: [{}, p(0, 30)] })] },
    { crossings: [bridge({ polyline: [p(NaN, 0), p(0, 30)] })] },
    { crossings: [bridge({ polygon: "bad" })] },
    { crossings: [bridge({ position: {} })] },
    { crossings: [bridge({ position: p(0, 0), widthM: -5 })] },
    { crossings: [null] },
    { fences: [{ id: "f", polyline: 5 }] },
    { fences: [null] },
    { railways: [{ id: "r", line: {} }] },
    { coverLines: [{ id: "c", points: [undefined] }] },
    { levelCrossings: [null] },
  ];
  for (const extra of cases) {
    let r;
    assert.doesNotThrow(() => { r = findPath({ ...base, ...extra }); });
    assert.equal(r.found, false);
    assert.equal(r.code, "INVALID_GEOMETRY");
    assert.match(r.reason, /^Некорректная геометрия/);
    assert.doesNotMatch(r.reason, /TypeError|undefined|Cannot read|reading/);
    assert.deepEqual(r.waypoints, []);
  }
});

console.log("Итого: " + passed + " пройдено, " + failed + " не пройдено");
if (failed) process.exitCode = 1;
