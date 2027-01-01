import test from "node:test";
import assert from "node:assert/strict";
import * as Q from "../src/quick_battle.js";
import * as D from "../src/sandbox_deployment.js";
import { LOCAL_TERRAIN_DATASETS, localTerrainDatasetsForBbox } from "../src/local_terrain_data.js";
import { offsetMeters, latLonToUtm } from "../src/mgrs.js";
import DEPLOY from "../data/sandbox_deployment.json" with { type: "json" };

function build(point = null) {
  const setup = Q.createDefaultSandboxSetup();
  if (point) setup.location = { ...setup.location, mode: "point", point };
  return Q.buildSandboxScenario(setup);
}

const hostomel = LOCAL_TERRAIN_DATASETS.find((d) => d.id === "hostomel");
const outside = [
  { name: "другая зона UTM", point: { lat: 52.5, lon: 13.4 } },
  { name: "южное полушарие", point: { lat: -33.9, lon: 18.4 } },
  { name: "та же зона UTM, другое полушарие", point: { lat: -50.586, lon: 30.242 } },
];

test("бой в bbox Гостомеля выбирает этот локальный набор", () => {
  const sc = build({ lat: 50.586, lon: 30.242 });
  const resolved = D.resolveSandboxLocalTerrain(sc);
  assert.equal(resolved.datasetId, hostomel.id);
  assert.deepEqual(resolved.datasetIds, [hostomel.id]);
  assert.equal(resolved.source, "local");
  assert.deepEqual(D.getSandboxReliefRequest(sc).localTerrain, resolved);

  const initial = build();
  assert.equal(D.resolveSandboxLocalTerrain(initial).datasetId, hostomel.id);

  const small = { latMin: 50.584, latMax: 50.588, lonMin: 30.238, lonMax: 30.246 };
  const local = D.resolveSandboxLocalTerrain(small);
  assert.equal(local.datasetId, hostomel.id);
  assert.equal(local.fullyCovered, true);
  assert.equal(local.onlineRequired, false);
  assert.equal(local.offlineFallback, null);
});

for (const { name, point } of outside) {
  test("бой без локального набора: " + name, () => {
    const sc = build(point);
    const resolved = D.resolveSandboxLocalTerrain(sc);
    assert.deepEqual(localTerrainDatasetsForBbox(resolved.bbox), []);
    assert.equal(resolved.datasetId, null);
    assert.deepEqual(resolved.datasetIds, []);
    assert.equal(resolved.coverageBounds, null);
    assert.equal(resolved.source, "online");
    assert.equal(resolved.fullyCovered, false);
    assert.equal(resolved.onlineRequired, true);
    assert.deepEqual(resolved.offlineFallback, { source: "neutral", elevationM: DEPLOY.reliefRequest.neutralElevationM });

    const req = D.getSandboxReliefRequest(sc);
    assert.deepEqual(req.localTerrain, resolved);
    assert.equal(req.onlineRequired, true);
    assert.deepEqual(req.infos.map((i) => i.code), ["relief_online_required", "relief_online_required"]);

    assert.equal(sc.units.length, build().units.length);
    for (const u of sc.units) {
      assert.ok(Number.isFinite(u.position.lat) && Number.isFinite(u.position.lon));
    }
    const actual = latLonToUtm(point.lat, point.lon);
    assert.equal(actual.hemisphere, point.lat >= 0 ? "N" : "S");

    for (const side of ["zsu", "rf"]) {
      const norms = D.evaluateDeploymentNorms(sc, side);
      assert.ok(norms.checks.observation.length > 0);
      const [first, second] = sc.units.filter((u) => u.side === side);
      assert.ok(first && second);
      for (const pair of norms.checks.observation) assert.equal(typeof pair.ok, "boolean");
    }

    const a = { lat: point.lat, lon: point.lon };
    const b = offsetMeters(a, 200, 100);
    const observed = D.mutualObservation(a, b);
    assert.equal(observed, true);
    assert.deepEqual(
      D.resolveSandboxLocalTerrain({ latMin: point.lat - 0.002, latMax: point.lat + 0.002, lonMin: point.lon - 0.002, lonMax: point.lon + 0.002 }).datasetId,
      null,
    );
  });
}

test("выбор локального рельефа детерминирован и не меняет сценарий", () => {
  for (const point of [null, ...outside.map((o) => o.point)]) {
    const sc = build(point);
    const before = structuredClone(sc);
    const first = D.resolveSandboxLocalTerrain(sc);
    assert.deepEqual(D.resolveSandboxLocalTerrain(sc), first);
    assert.deepEqual(D.resolveSandboxLocalTerrain(build(point)), first);
    assert.deepEqual(D.getSandboxReliefRequest(sc).localTerrain, first);
    assert.deepEqual(sc, before);
  }
});

test("границы по умолчанию для UI выводятся из реестра", () => {
  const b = D.DEFAULT_TERRAIN_COVERAGE_BOUNDS;
  assert.ok(Object.isFrozen(b));
  const def = LOCAL_TERRAIN_DATASETS.find((d) => d.defaultOffline === true) ?? LOCAL_TERRAIN_DATASETS[0];
  assert.equal(b.utmZone, def.grid.zone);
  assert.equal(b.hemisphere, def.grid.hemisphere);
  for (const p of def.controlPoints) {
    assert.ok(p.eastingM >= b.minE - 0.1 && p.eastingM <= b.maxE + 0.1);
    assert.ok(p.northingM >= b.minN - 0.1 && p.northingM <= b.maxN + 0.1);
  }
  assert.equal(D.resolveSandboxLocalTerrain(null).datasetId, null);
});
