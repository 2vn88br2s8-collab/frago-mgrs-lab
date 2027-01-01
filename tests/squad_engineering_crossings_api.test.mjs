// tests/squad_engineering_crossings_api.test.mjs — API переправ для подключения к движку.
import assert from "node:assert/strict";
import * as C from "../src/engineering_crossings.js";
import { createRng } from "../src/rng.js";
import { latLonToUtm, utmToLatLon, utmToMgrs } from "../src/mgrs.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log("  PASS  " + name);
  } catch (e) {
    failed++;
    console.log("  FAIL  " + name + " :: " + String(e && e.stack ? e.stack : e));
  }
}

function fixture(lat = 40.7, lon = -74) {
  const o = latLonToUtm(lat, lon);
  const pt = (dx = 0, dy = 0) => ({ zone: o.zone, hemisphere: o.hemisphere, eastingM: o.eastingM + dx, northingM: o.northingM + dy });
  const ll = (p) => utmToLatLon(p.zone, p.hemisphere, p.eastingM, p.northingM);
  const river = { id: "river", geometryType: "line", points: [pt(0, -200), pt(0, 200)], widthM: 40, depthM: 2.5, currentMps: 1, bankSlopeDeg: 10 };
  const state = {
    turn: 1,
    rng: createRng(7),
    terrainEnv: {
      zone: o.zone, hemisphere: o.hemisphere,
      waterSegments: [river],
      waterCrossings: [
        { id: "bridge", type: "bridge", polyline: [pt(-20, 0), pt(20, 0)], waterSegmentId: "river" },
        { id: "ford", type: "ford", position: pt(0, 60), waterSegmentId: "river" },
      ],
    },
    units: [{ id: "obs", side: "rf", alive: true, position: pt(-100, 0), optics: ["naked_eye"] }],
  };
  return { state, pt, ll, river, o };
}

function near(p, expected, f, tol = 0.2) {
  let xy;
  if (typeof p.lat === "number" && typeof p.lon === "number") {
    const u = latLonToUtm(p.lat, p.lon, { zone: f.o.zone });
    xy = { e: u.eastingM, n: u.northingM };
  } else if (typeof p.mgrs === "string") {
    const u = C.resolveCrossingPoint(p);
    xy = { e: u.eastingM, n: u.northingM };
  } else {
    xy = { e: p.eastingM ?? p.e ?? p.x, n: p.northingM ?? p.n ?? p.y };
  }
  const d = Math.hypot(xy.e - expected.eastingM, xy.n - expected.northingM);
  assert.ok(d <= tol, "Расстояние " + d + ": " + JSON.stringify(p) + " вместо " + JSON.stringify(expected));
}

test("setKnownMapCrossing записывает тот же снимок, что и обнаружение", () => {
  const f = fixture();
  const g = fixture();
  C.applyCrossingDamage(f.state, "bridge", { damage: 30 });
  C.applyCrossingDamage(g.state, "bridge", { damage: 30 });

  // Запись в сохранение без полей знаний.
  delete f.state.engineering.mapCrossingBaseline;
  delete f.state.engineering.mapCrossingSources;
  delete f.state.engineering.knownMapCrossings;
  const res = C.setKnownMapCrossing(f.state, "rf", "bridge", { status: "damaged", turn: 4 });
  assert.equal(res.ok, true, res.reasonRu || "");
  assert.equal(res.reason, null);
  g.state.turn = 4;
  C.evaluateCrossingDetection(g.state, "rf");
  assert.deepEqual(res.snapshot, g.state.engineering.knownMapCrossings.rf.bridge);
  assert.deepEqual(f.state.engineering.knownMapCrossings.rf.bridge, res.snapshot);
  assert.equal(f.state.engineering.knownMapCrossings.zsu.bridge.lastKnownTurn, null);

  res.snapshot.polyline[0].eastingM = 0;
  assert.notEqual(f.state.engineering.knownMapCrossings.rf.bridge.polyline[0].eastingM, 0);

  const fresh = fixture().state;
  const reported = C.setKnownMapCrossing(fresh, "zsu", "ford", { status: "removed", turn: 2 });
  assert.equal(reported.ok, true);
  assert.equal(reported.snapshot.status, "destroyed");
  assert.equal(reported.snapshot.hp, 0);
  assert.equal(reported.snapshot.origin, "map");
  assert.equal(C.getActualCrossings(fresh).find((c) => c.id === "ford").status, "ready");
});

test("setKnownMapCrossing отклоняет неверные данные без изменения состояния", () => {
  const { state } = fixture();
  const cases = [
    ["unknown", "bridge", { status: "ready", turn: 1 }],
    ["rf", "missing", { status: "ready", turn: 1 }],
    ["rf", "", { status: "ready", turn: 1 }],
    ["rf", "__proto__", { status: "ready", turn: 1 }],
    ["rf", "bridge", { status: "building", turn: 1 }],
    ["rf", "bridge", { status: "ready", turn: -1 }],
  ];
  for (const [side, id, info] of cases) {
    const r = C.setKnownMapCrossing(state, side, id, info);
    assert.equal(r.ok, false);
    assert.equal(typeof r.reason, "string");
    assert.equal(typeof r.reasonRu, "string");
    assert.equal(r.snapshot, null);
  }
  assert.equal(state.engineering, undefined);
});

test("getActualCrossings возвращает независимые копии всех фактических переправ", () => {
  const f = fixture();
  f.state.engineering = {
    crossings: [{ id: "built", side: "zsu", status: "destroyed", polyline: [f.pt(-20, -50), f.pt(20, -50)] }],
  };
  const initial = C.getActualCrossings(f.state);
  assert.deepEqual(initial.map((c) => [c.id, c.origin]), [["built", "engineered"], ["bridge", "map"], ["ford", "map"]]);
  assert.equal(f.state.engineering.mapCrossingBaseline, undefined);

  C.getKnownCrossingsForSide(f.state, "zsu");
  C.applyCrossingDamage(f.state, "ford", { damage: 999 });
  f.state.terrainEnv.waterCrossings = f.state.terrainEnv.waterCrossings.filter((c) => c.id !== "bridge");
  const actual = C.getActualCrossings(f.state);
  assert.equal(actual.find((c) => c.id === "ford").status, "destroyed");
  assert.equal(actual.find((c) => c.id === "bridge").status, "destroyed");
  assert.equal(C.getKnownCrossingsForSide(f.state, "zsu").find((c) => c.id === "ford").status, "ready");

  actual[0].polyline[0].eastingM = -1;
  actual[1].polyline[0].eastingM = -1;
  actual[2].status = "ready";
  assert.notEqual(f.state.engineering.crossings[0].polyline[0].eastingM, -1);
  assert.notEqual(f.state.engineering.mapCrossingBaseline.bridge.polyline[0].eastingM, -1);
  assert.equal(f.state.engineering.mapCrossings.ford.status, "destroyed");
  assert.deepEqual(C.getActualCrossings({ turn: 1 }), []);
});

for (const [name, lat, lon] of [["18N", 40.7, -74], ["56S", -33.86, 151.2]]) {
  test("getCrossingBankPoints: линия, полигон и точка, " + name, () => {
    const f = fixture(lat, lon);
    const west = f.pt(-20, 0);
    const east = f.pt(20, 0);

    const line = C.getCrossingBankPoints(f.state.terrainEnv.waterCrossings[0]);
    assert.deepEqual(line, { a: west, b: east });
    const reversed = C.getCrossingBankPoints(f.state.terrainEnv.waterCrossings[0], { from: f.pt(100, 0) });
    assert.deepEqual(reversed, { a: east, b: west });

    const polygon = [f.pt(-20, -3), f.pt(20, -3), f.pt(20, 3), f.pt(-20, 3), f.pt(-20, -3)];
    const poly = C.getCrossingBankPoints({ polygon }, { from: f.pt(-100, 0) });
    near(poly.a, west, f);
    near(poly.b, east, f);

    const point = C.getCrossingBankPoints({ position: f.pt(20, 0), waterSegmentId: "river" }, { state: f.state });
    near(point.a, east, f);
    near(point.b, west, f);

    const byTerrain = C.getCrossingBankPoints({ position: f.ll(f.pt(0, 0)), waterSegmentId: "river" }, { terrainEnv: f.state.terrainEnv, from: west });
    assert.deepEqual(Object.keys(byTerrain.a).sort(), ["lat", "lon"]);
    assert.deepEqual(Object.keys(byTerrain.b).sort(), ["lat", "lon"]);
    near(byTerrain.a, west, f);
    near(byTerrain.b, east, f);

    const waterPoly = { id: "lake", geometryType: "polygon", polygon: [f.pt(-20, -200), f.pt(20, -200), f.pt(20, 200), f.pt(-20, 200)] };
    const inside = C.getCrossingBankPoints({ position: f.pt(-5, 0), waterSegment: waterPoly });
    near(inside.a, west, f);
    near(inside.b, east, f);
    const outside = C.getCrossingBankPoints({ position: f.pt(50, 0), waterSegment: waterPoly });
    near(outside.a, east, f);
    near(outside.b, west, f);

    const full = { ...f.pt(0, 0), ...f.ll(f.pt(0, 0)) };
    const fullBanks = C.getCrossingBankPoints({ position: full, waterSegment: f.river });
    assert.deepEqual(Object.keys(fullBanks.a).sort(), Object.keys(full).sort());
    near(fullBanks.a, west, f);

    const short = { zone: f.o.zone, hemisphere: f.o.hemisphere, e: f.o.eastingM, n: f.o.northingM };
    const shortBanks = C.getCrossingBankPoints({ position: short, waterSegment: f.river });
    assert.deepEqual(Object.keys(shortBanks.a).sort(), ["e", "hemisphere", "n", "zone"]);
    near(shortBanks.b, east, f);

    const mgrs = { mgrs: utmToMgrs(f.pt(0, 0), 1) };
    const mgrsBanks = C.getCrossingBankPoints({ position: mgrs, waterSegment: f.river }, { from: west });
    assert.deepEqual(Object.keys(mgrsBanks.a), ["mgrs"]);
    near(mgrsBanks.a, west, f, 2);
    near(mgrsBanks.b, east, f, 2);
  });
}

test("getCrossingBankPoints возвращает отказ, если берега определить нельзя", () => {
  const f = fixture();
  for (const c of [
    null,
    {},
    { position: f.pt(), waterSegmentId: "missing" },
    { position: f.pt() },
    { polyline: [f.pt(), f.pt()] },
    { position: { eastingM: 500000, northingM: 4500000 } },
    { position: { zone: 18, hemisphere: "X", eastingM: 500000, northingM: 4500000 }, waterSegment: f.river },
  ]) {
    const r = C.getCrossingBankPoints(c, { state: f.state });
    assert.equal(r.ok, false);
    assert.equal(typeof r.reasonRu, "string");
  }
});

console.log("squad_engineering_crossings_api: " + passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);
