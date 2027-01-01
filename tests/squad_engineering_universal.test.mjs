// tests/squad_engineering_universal.test.mjs — инженерное обеспечение не зависит от зоны UTM и полушария.
// Запуск: node tests/squad_engineering_universal.test.mjs

import assert from "node:assert/strict";
import * as E from "../src/engineering.js";
import { latLonToUtm, toUtm, distanceMeters } from "../src/mgrs.js";
import { resolveBattleFrame } from "../src/battle_grid_frame.js";
import { createLocalTerrainEnv } from "../src/terrain_dem.js";
import { getSoilAtLatLon } from "../src/theater_soil_map.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log("  PASS  " + name);
  } catch (e) {
    failed++;
    console.log("  FAIL  " + name + " :: " + String(e && e.stack ? e.stack : e).split("\n").slice(0, 8).join("\n        "));
  }
}

const LOCATIONS = [
  { name: "36N", center: { lat: 50.6025, lon: 30.1895 }, zone: 36, hemisphere: "N" },
  { name: "18N", center: { lat: 40.7, lon: -74.0 }, zone: 18, hemisphere: "N" },
  { name: "56S", center: { lat: -33.86, lon: 151.2 }, zone: 56, hemisphere: "S" },
  { name: "36S", center: { lat: -20.0, lon: 33.0 }, zone: 36, hemisphere: "S" },
];

function near(a, b, tol = 0.05, label = "") {
  assert.ok(Math.abs(a - b) <= tol, label + " ожидалось " + b + ", получено " + a);
}

function locator(loc) {
  const o = latLonToUtm(loc.center.lat, loc.center.lon);
  return {
    o,
    utm(dx = 0, dy = 0) {
      return { zone: o.zone, hemisphere: o.hemisphere, eastingM: o.eastingM + dx, northingM: o.northingM + dy };
    },
  };
}

function squad(id, side, position, extra = {}) {
  return { id, side, position, alive: true, suppression: 0, soldiers: [], ...extra };
}

function scenario(loc, form) {
  const L = locator(loc);
  const point = (dx = 0, dy = 0) => {
    const u = L.utm(dx, dy);
    if (form === "utm") return u;
    const d = E.describeGrid({ frame: { kind: "utm", zone: u.zone, hemisphere: u.hemisphere } }, { e: u.eastingM, n: u.northingM });
    if (form === "mgrs") return d.mgrs;
    return { lat: d.lat, lon: d.lon };
  };
  const rel = (p) => [p.easting - L.o.eastingM, p.northing - L.o.northingM];
  const distance = (a, b) => Math.hypot(a.easting - b.easting, a.northing - b.northing);

  const trenchState = E.createEngineeringState({ seed: 3 });
  const soldiers = [-20, -10, 0, 10, 20].map((t, i) => ({ id: "s" + i, alive: true, position: point(t, t) }));
  const digger = squad("dig", "zsu", point(), { facingDeg: 90, soldiers });
  const dug = E.startDigging(trenchState, { soilClass: "loam" }, digger);
  assert.equal(dug.ok, true);
  const trench = dug.fortification;

  const explicitUnit = squad("explicit", "zsu", point(400, 0));
  const explicit = E.startDigging(trenchState, {
    soilClass: "loam", line: [point(380, -15), point(420, 25)],
  }, explicitUnit).fortification;

  const cover = E.getFortificationCoverAt(trenchState, trench.position.mgrs);
  assert.equal(cover.found, true);

  const result = {
    trenches: [trench, explicit].map((f) => ({
      line: f.line.map(rel),
      lengthM: f.lengthM,
      facingDeg: f.facingDeg,
      actual: f.line.length === 2 ? distance(f.line[0], f.line[1]) : null,
    })),
    obstacles: [],
  };

  for (const f of [trench, explicit]) {
    for (const p of f.line) {
      const decoded = toUtm(p.mgrs);
      assert.equal(decoded.zone, loc.zone);
      assert.equal(decoded.hemisphere, loc.hemisphere);
      near(decoded.eastingM, p.easting, 1.1, loc.name + " MGRS east");
      near(decoded.northingM, p.northing, 1.1, loc.name + " MGRS north");
      assert.equal(p.lat < 0 ? "S" : "N", loc.hemisphere);
    }
  }
  assert.deepEqual(trenchState.frame, { kind: "utm", zone: loc.zone, hemisphere: loc.hemisphere });
  assert.equal(explicit.lengthM > 0, true);
  near(Math.hypot(40 * 1, 40), explicit.lengthM, 1.0, loc.name + " explicit length");

  const requests = [
    { kind: "mines", layout: "front", mineType: "ap", distanceM: 30 },
    { kind: "mines", layout: "front", mineType: "at", distanceM: 50 },
    { kind: "mines", layout: "flanks_both", mineType: "at", distanceM: 40 },
    { kind: "wire", layout: "front", distanceM: 30 },
    { kind: "wire", layout: "flank_left", distanceM: 20 },
    { kind: "wire", layout: "flank_right", distanceM: 45 },
    { kind: "wire", layout: "flanks_both", distanceM: 35 },
  ];

  for (const request of requests) {
    const es = E.createEngineeringState({ seed: 11 });
    const game = { engineering: es };
    const u = squad("u", "zsu", point(), { facingDeg: 90 });
    const before = JSON.stringify(game);
    const preview = E.previewSquadObstacle(game, u, request);
    assert.equal(preview.ok, true, loc.name + " " + JSON.stringify(request) + " " + preview.reason);
    assert.equal(JSON.stringify(game), before, "предпросмотр не меняет состояние");

    const payload = E.buildEngineeringOrderPayload(request);
    const started = E.startSquadObstacle(game, u, payload.engineering);
    assert.equal(started.ok, true);
    assert.deepEqual(es.frame, { kind: "utm", zone: loc.zone, hemisphere: loc.hemisphere });
    assert.deepEqual(E.getEngineeringStock(u), preview.stockAfter);

    for (const item of [...es.minefields, ...es.obstacles]) {
      assert.equal(item.ready, false);
      const a = item.start ?? item.line[0];
      const b = item.end ?? item.line[1];
      near(distance(a, b), item.lengthM, 0.1, loc.name + " object length");
    }

    const crossings = [];
    for (const seg of preview.segments) {
      const mid = { e: (seg.start.easting + seg.end.easting) / 2, n: (seg.start.northing + seg.end.northing) / 2 };
      const dx = seg.end.easting - seg.start.easting;
      const dy = seg.end.northing - seg.start.northing;
      const len = Math.hypot(dx, dy);
      const nx = -dy / len, ny = dx / len;
      const at = (k) => ({ zone: loc.zone, hemisphere: loc.hemisphere, eastingM: mid.e + nx * k, northingM: mid.n + ny * k });
      crossings.push({ from: at(-20), to: at(20) });
    }

    const enemy = squad("enemy", "rf", point(1000, 1000));
    for (const c of crossings) {
      assert.equal(E.evaluateObstacleTransit(game, enemy, c.from, c.to).crossed, false);
    }
    assert.equal(E.hasEngineeringWork(game), true);
    for (let i = 0; i < 4; i++) E.stepEngineeringTurn(game, { units: [u], turnDurationMin: 10 });

    const transits = crossings.map((c) => {
      const t = request.kind === "wire"
        ? E.evaluateObstacleTransit(game, enemy, c.from, c.to)
        : E.evaluateMinefieldTransit(es, enemy, c.from, c.to, { forceCross: true });
      if (request.kind === "wire") {
        assert.equal(t.crossed, true);
        assert.equal(t.speedMult, E.ENGINEERING_RULES.wireTransit.infantry.speedMult);
        return { crossed: t.crossed, speedMult: t.speedMult, delayMin: t.delayMin, count: t.obstacleIds.length };
      }
      assert.equal(t.crossed.length, 1);
      return { crossed: t.crossed.length, halted: t.haltMovement };
    });

    const missFrom = point(-100, -100);
    const missTo = point(-150, -100);
    assert.equal(E.evaluateObstacleTransit(game, enemy, missFrom, missTo).crossed, false);

    const view = E.getEngineeringView(game, "zsu", false);
    result.obstacles.push({
      request,
      segments: preview.segments.map((seg) => {
        const mid = { easting: (seg.start.easting + seg.end.easting) / 2, northing: (seg.start.northing + seg.end.northing) / 2 };
        return {
          start: rel(seg.start),
          end: rel(seg.end),
          lengthM: seg.lengthM,
          facingDeg: seg.facingDeg,
          fromUnit: Math.hypot(mid.easting - L.o.eastingM, mid.northing - L.o.northingM),
        };
      }),
      cost: preview.cost,
      durationMin: preview.durationMin,
      ready: [...view.minefields, ...view.obstacles].map((x) => x.ready),
      transits,
    });
  }

  // Геодезическое расстояние между концами окопа учитывает масштаб проекции.
  const a = trench.line[0], b = trench.line[1];
  near(distanceMeters({ lat: a.lat, lon: a.lon }, { lat: b.lat, lon: b.lon }), trench.lengthM, 0.5, loc.name + " geodesic");
  return result;
}

function compare(a, b, path = "") {
  if (typeof a === "number" && typeof b === "number") {
    // MGRS с точностью 1 м задаёт положение с небольшим отклонением.
    near(b, a, 1.6, path);
  } else if (Array.isArray(a) && Array.isArray(b)) {
    assert.equal(b.length, a.length, path + " length");
    a.forEach((v, i) => compare(v, b[i], path + "[" + i + "]"));
  } else if (a && b && typeof a === "object" && typeof b === "object") {
    assert.deepEqual(Object.keys(b).sort(), Object.keys(a).sort(), path + " keys");
    for (const k of Object.keys(a)) compare(a[k], b[k], path + "." + k);
  } else {
    assert.deepEqual(b, a, path);
  }
}

for (const form of ["utm", "latlon", "mgrs"]) {
  test("окопы, мины, проволока и проход совпадают в разных зонах и южном полушарии (" + form + ")", () => {
    const base = scenario(LOCATIONS[0], form);
    near(base.obstacles[0].segments[0].lengthM, 100, 0.001);
    near(base.obstacles[0].segments[0].fromUnit, 30, 1.6);
    for (const loc of LOCATIONS.slice(1)) {
      const other = scenario(loc, form);
      compare(base, other, loc.name + "/" + form);
      for (let i = 0; i < base.obstacles.length; i++) {
        assert.deepEqual(
          other.obstacles[i].segments.map((s) => s.lengthM),
          base.obstacles[i].segments.map((s) => s.lengthM),
        );
      }
    }
  });
}

test("полушарие UTM без явного значения берётся из боя, подразделения или местности", () => {
  for (const loc of LOCATIONS) {
    const L = locator(loc);
    const o = L.utm();
    const bare = { zone: o.zone, eastingM: o.eastingM, northingM: o.northingM };
    const expected = { kind: "utm", zone: loc.zone, hemisphere: loc.hemisphere };
    const env = createLocalTerrainEnv({
      latMin: loc.center.lat - 0.01, latMax: loc.center.lat + 0.01,
      lonMin: loc.center.lon - 0.01, lonMax: loc.center.lon + 0.01,
    });
    const resolved = resolveBattleFrame({ env, required: false });
    assert.equal(resolved.zone, loc.zone);
    assert.equal(resolved.hemisphere, loc.hemisphere);

    const fromEnv = E.createEngineeringState({ env });
    assert.deepEqual(fromEnv.frame, expected);

    const es = E.createEngineeringState();
    const game = { engineering: es, aoGridFrame: { zone: loc.zone, hemisphere: loc.hemisphere } };
    const u = squad("u", "zsu", bare);
    const preview = E.previewSquadObstacle(game, u, { kind: "wire", layout: "front", distanceM: 30 });
    assert.equal(preview.ok, true);
    assert.equal(es.frame, null);
    assert.equal(E.startSquadObstacle(game, u, { kind: "wire", layout: "front", distanceM: 30 }).ok, true);
    assert.deepEqual(es.frame, expected);
    assert.equal(es.obstacles[0].line[0].lat < 0 ? "S" : "N", loc.hemisphere);

    const dig = E.createEngineeringState();
    const d = E.startDigging(dig, { soilClass: "loam" }, squad("d", "zsu", bare, { mgrs: E.describeGrid({ frame: expected }, { e: o.eastingM, n: o.northingM }).mgrs }));
    assert.equal(d.ok, true);
    assert.deepEqual(dig.frame, expected);

    assert.equal(E.toMetricPoint({ utm: bare, lat: loc.center.lat }).hemisphere, loc.hemisphere);
  }

  const L = locator(LOCATIONS[2]);
  const o = L.utm();
  assert.throws(
    () => E.toMetricPoint({ zone: o.zone, eastingM: o.eastingM, northingM: o.northingM }),
    /полушарие/,
  );
});

test("перенос между соседними зонами и через экватор сохраняет расстояние", () => {
  for (const lat of [20, -20, 0.0001, -0.0001]) {
    const west = { lat, lon: -72.0002 };
    const east = { lat, lon: -71.9998 };
    const es = E.createEngineeringState();
    const mf = E.placeMinefield(es, { side: "zsu", mineType: "ap", shape: "strip", start: west, end: east, widthM: 12 });
    near(Math.hypot(mf.end.easting - mf.start.easting, mf.end.northing - mf.start.northing), distanceMeters(west, east), 0.2);
  }
  const south = { lat: -0.0002, lon: 151 };
  const north = { lat: 0.0002, lon: 151 };
  const es = E.createEngineeringState();
  const mf = E.placeMinefield(es, { side: "zsu", mineType: "at", shape: "strip", start: south, end: north, widthM: 12 });
  assert.equal(es.frame.hemisphere, "S");
  near(Math.hypot(mf.end.easting - mf.start.easting, mf.end.northing - mf.start.northing), distanceMeters(south, north), 0.2);
  assert.ok(mf.end.lat > 0);
});

test("грунт определяется по местности боя; региональная карта действует только в своём покрытии", () => {
  const inside = E.createEngineeringState();
  const p = LOCATIONS[0].center;
  const f = E.startDigging(inside, {}, squad("a", "zsu", p)).fortification;
  assert.equal(f.soilClass, getSoilAtLatLon(p.lat, p.lon).soilClass);
  assert.equal(f.soilSource, "theater_soil_map");

  for (const loc of LOCATIONS.slice(1)) {
    const es = E.createEngineeringState();
    const d = E.startDigging(es, {}, squad("a", "zsu", loc.center)).fortification;
    assert.equal(d.soilSource, "default");
    assert.equal(d.soilClass, E.ENGINEERING_RULES.soilDigRates.defaultSoilClass);

    const supplied = E.createEngineeringState();
    supplied.terrainEnv = { soilAt: () => ({ soilClass: "clay", soilClassRu: "глина" }) };
    const t = E.startDigging(supplied, {}, squad("b", "zsu", loc.center)).fortification;
    assert.equal(t.soilClass, "clay");
    assert.equal(t.soilSource, "battle_terrain");

    const override = E.createEngineeringState();
    override.terrainEnv = supplied.terrainEnv;
    const o = E.startDigging(override, { soilClass: "sand" }, squad("c", "zsu", loc.center)).fortification;
    assert.equal(o.soilClass, "sand");
    assert.equal(o.soilSource, "override");
  }

  const local = E.createEngineeringState();
  const m = E.startDigging(local, {}, squad("m", "zsu", { x: 0, y: 0 })).fortification;
  assert.equal(local.frame, null);
  assert.equal(m.position.mgrs, null);
});

console.log("\n[squad_engineering_universal] Итого: " + passed + "/" + (passed + failed) + " пройдено, " + failed + " провалено");
if (failed > 0) process.exit(1);
