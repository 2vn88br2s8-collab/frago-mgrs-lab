import test from "node:test";
import assert from "node:assert/strict";
import * as Q from "../src/quick_battle.js";
import { createGameState } from "../src/turn_engine.js";
import { distanceMeters, utmZoneFor } from "../src/mgrs.js";
import { DEFAULT_TERRAIN_COVERAGE_BOUNDS } from "../src/sandbox_deployment.js";
import PLACES from "../data/sandbox_places.json" with { type: "json" };

const PLACES_UNDER_TEST = [
  { name: "другая зона UTM (Берлин, зона 33)", point: { lat: 52.5, lon: 13.4 } },
  { name: "южное полушарие (Кейптаун)", point: { lat: -33.9, lon: 18.4 } },
  { name: "у границы зон 31/32", point: { lat: 50.6, lon: 6.1 } },
  { name: "южное полушарие у границы зон 33/34", point: { lat: -33.9, lon: 17.99 } },
];

function build(point) {
  const setup = Q.createDefaultSandboxSetup();
  if (point) setup.location = { ...setup.location, mode: "point", point };
  const scenario = Q.buildSandboxScenario(setup);
  const state = createGameState({ ...scenario, units: scenario.units, turn: 1, playerSide: scenario.playerSide });
  Q.applySandboxScenarioToState(state, scenario);
  return { scenario, state };
}

function centroid(units) {
  return {
    lat: units.reduce((a, u) => a + u.position.lat, 0) / units.length,
    lon: units.reduce((a, u) => a + u.position.lon, 0) / units.length,
  };
}

function summary(point) {
  const { scenario, state } = build(point);
  const sep = distanceMeters(centroid(scenario.units.filter((u) => u.side === "zsu")), centroid(scenario.units.filter((u) => u.side === "rf")));
  return { scenario, state, sep };
}

const base = summary(null);

for (const place of PLACES_UNDER_TEST) {
  test("универсальность: " + place.name, () => {
    const { scenario, state, sep } = summary(place.point);
    assert.equal(scenario.units.length, base.scenario.units.length);
    assert.ok(scenario.units.every((u) => Number.isFinite(u.position.lat) && Number.isFinite(u.position.lon) && typeof u.mgrs === "string"));
    assert.ok(Math.abs(sep - base.sep) < 50, "расстояние между сторонами " + sep + " vs " + base.sep);

    for (const side of ["zsu", "rf"]) {
      const zone = scenario.deployment.sides[side].zone;
      assert.equal(zone.corners.length, 4, "трапеция " + side);
      for (let i = 0; i < zone.corners.length; i++) {
        const a = zone.corners[i];
        const b = zone.corners[(i + 1) % zone.corners.length];
        const d = distanceMeters(a, b);
        assert.ok(d > 100 && d < 60000, "сторона трапеции " + d);
      }
      const ao = Q.getSideAO(scenario, side);
      assert.ok(ao && Array.isArray(ao.polygon) && ao.polygon.length >= 3, "AO " + side);
      for (const p of ao.polygon) assert.ok(distanceMeters(p, place.point) < 60000, "AO далеко от точки");
      const net = state.logisticsBySide[side];
      assert.equal(net.nodes.length, base.state.logisticsBySide[side].nodes.length);
      assert.equal(net.carriers.length, base.state.logisticsBySide[side].carriers.length);
      for (const n of net.nodes) assert.ok(distanceMeters(n.position, place.point) < 60000, "узел логистики далеко от точки");
    }
    const support = scenario.units.filter((u) => u.side === "zsu" && ["depot", "transport", "repair_base", "medical"].includes(u.structureRole));
    assert.equal(support.length, 4);
    for (const u of support) assert.ok(distanceMeters(u.position, place.point) < 60000);
  });
}

test("граница зон: подразделения по обе стороны границы остаются рядом", () => {
  const { scenario } = build({ lat: 50.6, lon: 6.0 });
  const zones = new Set(scenario.units.map((u) => utmZoneFor(u.position.lat, u.position.lon)));
  assert.ok(zones.size >= 1);
  const lons = scenario.units.map((u) => u.position.lon);
  assert.ok(Math.max(...lons) - Math.min(...lons) < 1);
  assert.ok(zones.size >= 2, "бой должен пересекать границу зон");
  for (const side of Object.keys(scenario.attackerObjectivesBySide || {})) {
    for (const obj of scenario.attackerObjectivesBySide[side] || []) {
      for (const p of obj.polygon || []) assert.ok(distanceMeters(p, { lat: 50.6, lon: 6.0 }) < 30000, "цель наступающего далеко от района");
    }
  }
});

test("границы покрытия рельефа по умолчанию берутся из данных", () => {
  assert.deepEqual({ ...DEFAULT_TERRAIN_COVERAGE_BOUNDS }, PLACES.terrainCoverageBounds);
});

test("секторы и профиль Гостомеля остаются доступны из данных", () => {
  assert.ok(Q.FLOT_SECTORS.some((s) => s.id === "chasiv_yar_bakhmut"));
  assert.ok(PLACES.aoProfiles.hostomel_5km);
  const setup = Q.createDefaultSandboxSetup();
  assert.equal(setup.location.layoutId, "gostomel");
});

test("логистика: выборки маршрута через границу зон UTM и экватор лежат на отрезке", async () => {
  const LE = await import("../src/logistics_economy.js");
  const cases = [
    { name: "граница зон 31/32", a: { lat: 50.6, lon: 5.99 }, b: { lat: 50.6, lon: 6.01 } },
    { name: "граница зон 33/34, юг", a: { lat: -33.9, lon: 17.99 }, b: { lat: -33.9, lon: 18.01 } },
    { name: "экватор", a: { lat: -0.007, lon: 30.0 }, b: { lat: 0.007, lon: 30.0 } },
  ];
  for (const c of cases) {
    const mid = { lat: (c.a.lat + c.b.lat) / 2, lon: (c.a.lon + c.b.lon) / 2 };
    const env = { threatZones: [{ center: mid, radiusM: 300, intensity: 1 }] };
    const r = LE.assessRouteThreat([c.a, c.b], env, "zsu");
    assert.ok(r.samples >= 10, c.name + ": выборок " + r.samples);
    assert.ok(r.max > 0.5, c.name + ": угроза посередине маршрута видна, max=" + r.max);
    assert.ok(r.exposedFraction > 0 && r.exposedFraction < 1, c.name + ": под угрозой только часть маршрута");
  }
});
