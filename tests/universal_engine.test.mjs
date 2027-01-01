import test from "node:test";
import assert from "node:assert/strict";
import { createGameState, resolveTurn, serializeGameState } from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { describePosition, offsetMeters, toUtm } from "../src/mgrs.js";
import { buildDoctrineBattleConfig, applyAoProfile } from "../src/victory.js";
import defaults from "../data/engine_area_defaults.json" with { type: "json" };

function squad(side, anchor, seed) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(anchor).mgrs, seed });
  return p.soldiers.filter((s) => s.squadId === "sq1");
}

function battleAt(anchor) {
  const enemy = offsetMeters(anchor, 280, 40);
  const st = createGameState({
    seed: 7,
    aiEnabled: false,
    units: [
      { id: "z1", name: "z1", side: "zsu", position: { lat: anchor.lat, lon: anchor.lon }, soldiers: squad("zsu", anchor, 3) },
      { id: "r1", name: "r1", side: "rf", position: { lat: enemy.lat, lon: enemy.lon }, soldiers: squad("rf", enemy, 4) },
    ],
  });
  st.units[0].fireTargetId = "r1";
  return st;
}

function assertSoldiersNear(state, anchor, label) {
  const frame = toUtm(anchor);
  for (const u of state.units) {
    for (const s of u.soldiers || []) {
      const p = s.position;
      if (!p || typeof p.lat !== "number") continue;
      const z = toUtm(p);
      assert.equal(z.hemisphere, frame.hemisphere, label + " hemisphere " + s.id);
      assert.ok(Math.abs(p.lat - anchor.lat) < 0.2, label + " lat " + p.lat);
      assert.ok(Math.abs(p.lon - anchor.lon) < 0.3, label + " lon " + p.lon);
    }
  }
}

test("default units use anchors from data", () => {
  const st = createGameState({ seed: 3, aiEnabled: false });
  const z = st.units.find((u) => u.side === "zsu");
  const r = st.units.find((u) => u.side === "rf");
  assert.ok(Math.abs(z.position.lat - defaults.defaultUnitAnchors.zsu.lat) < 1e-6);
  assert.ok(Math.abs(z.position.lon - defaults.defaultUnitAnchors.zsu.lon) < 1e-6);
  assert.ok(Math.abs(r.position.lat - defaults.defaultUnitAnchors.rf.lat) < 1e-6);
  assert.ok(Math.abs(r.position.lon - defaults.defaultUnitAnchors.rf.lon) < 1e-6);
});

test("AO profile geometry comes from data", () => {
  const cfg = buildDoctrineBattleConfig({ aoProfile: defaults.defaultAoProfileId });
  const profile = defaults.aoProfiles[defaults.defaultAoProfileId];
  assert.equal(cfg.keyTerrainZones.length, profile.keyTerrain.length);
  assert.equal(cfg.titleRu, profile.titleRu);
  const other = applyAoProfile(buildDoctrineBattleConfig({ aoCenter: describePosition({ lat: 52.52, lon: 13.405 }).mgrs }), defaults.defaultAoProfileId);
  assert.equal(other.keyTerrainZones.length, profile.keyTerrain.length);
  const c = toUtm(other.aoCenter);
  assert.equal(c.zone, 33);
});

for (const [label, anchor, zone, hemi] of [
  ["zone 33", { lat: 52.5200, lon: 13.4050 }, 33, "N"],
  ["zone 38", { lat: 48.7000, lon: 44.5000 }, 38, "N"],
  ["southern hemisphere", { lat: -33.9249, lon: 18.4241 }, 34, "S"],
]) {
  test("area independence: " + label + " keeps soldier positions in that area", () => {
    const frame = toUtm(anchor);
    assert.equal(frame.zone, zone);
    assert.equal(frame.hemisphere, hemi);
    const st = battleAt(anchor);
    for (let i = 0; i < 2; i++) resolveTurn(st);
    assertSoldiersNear(st, anchor, label);
    const saved = JSON.parse(JSON.stringify(serializeGameState(st)));
    assert.equal(saved.units.length, 2);
  });
}

test("no turn-number-driven events or spawns", () => {
  const st = battleAt({ lat: 52.52, lon: 13.405 });
  const ids = st.units.map((u) => u.id).sort();
  const counts = [];
  for (let i = 0; i < 6; i++) {
    resolveTurn(st);
    counts.push(st.units.length);
    assert.deepEqual(st.units.map((u) => u.id).sort(), ids);
  }
  assert.ok(counts.every((n) => n === ids.length));
  const texts = (st.log || []).map((e) => String(e.text || e.message || "")).join("\n");
  assert.equal(/подкреплени|волн[аы] подкреп|spawn/i.test(texts), false);
});

import { createDoctrineState, evaluateDoctrinalVictory } from "../src/victory.js";
import { offsetMeters as offsetAt } from "../src/mgrs.js";

test("AO outside built-in DEM coverage uses flat terrain and reports it", () => {
  const outside = { lat: 52.52, lon: 13.405 };
  const box = listLocalDatasets().find((d) => d.id === defaults.defaultLocalTerrainDatasetId).bbox;
  assert.ok(outside.lat < box.latMin || outside.lat > box.latMax || outside.lon < box.lonMin || outside.lon > box.lonMax);
  const st = battleAt(outside);
  assert.equal(st.terrainStatus, undefined);
  resolveTurn(st);
  assert.equal(st.terrainStatus?.loaded, false);
  assert.equal(st.terrainStatus?.labelRu, "рельеф не загружен");
  assert.ok((st.log || []).some((e) => e.text === "рельеф не загружен"));

  const inside = battleAt({ lat: 50.6025, lon: 30.1895 });
  resolveTurn(inside);
  assert.equal(inside.terrainStatus, undefined);
  assert.equal((inside.log || []).some((e) => e.text === "рельеф не загружен"), false);
});

function ktPos(z) {
  if (z.shape === "circle") return z.center;
  return z.polygon[0];
}

function ktUnit(id, side, position, faction) {
  return {
    id, side, faction, alive: true, position,
    composition: { personnel: { authorized: 30, current: 30 }, equipment: [{ id: "bmp", count: 3, present: 3 }] },
  };
}

function evalKt(cfg, units, extra = {}) {
  const state = { turn: cfg.maxTurns, units, doctrineState: createDoctrineState(cfg), ...extra };
  state.doctrineState.lastUpdatedTurn = cfg.maxTurns - 1;
  return evaluateDoctrinalVictory(state, cfg, units);
}

test("key terrain outcomes unchanged for the existing profile", () => {
  const cfg = buildDoctrineBattleConfig({ aoProfile: defaults.defaultAoProfileId, attackerSide: "rf" });
  const kt = cfg.keyTerrainZones;
  const fullUnits = kt.map((z, i) => ktUnit("r" + i, "rf", ktPos(z), "rf")).concat([ktUnit("z1", "zsu", offsetAt(cfg.aoCenter, -6000, 0), "zsu")]);
  const full = evalKt(cfg, fullUnits);
  assert.equal(full.result.winner, "rf");
  assert.equal(full.result.code, "hostomel_rf_key_terrain_full_control");
  assert.equal(full.result.reason, defaults.aoProfiles[defaults.defaultAoProfileId].keyTerrainOutcomes.fullControl.reason);

  const deniedUnits = fullUnits.concat([ktUnit("z2", "zsu", ktPos(kt[1]), "zsu")]);
  const denied = evalKt(cfg, deniedUnits);
  assert.equal(denied.result.winner, "zsu");
  assert.equal(denied.result.code, "hostomel_zsu_denies_il76");
  assert.equal(denied.result.reason, defaults.aoProfiles[defaults.defaultAoProfileId].keyTerrainOutcomes.denied.reason);

  const incompleteUnits = fullUnits.filter((u) => u.id !== "r2");
  const incomplete = evalKt(cfg, incompleteUnits);
  assert.equal(incomplete.result.winner, "zsu");
  assert.equal(incomplete.result.code, "hostomel_rf_key_terrain_incomplete");
  assert.equal(incomplete.result.reason, defaults.aoProfiles[defaults.defaultAoProfileId].keyTerrainOutcomes.incomplete.reason);
});

test("key terrain outcomes follow attacker and defender roles when both sides are the same faction", () => {
  const cfg = buildDoctrineBattleConfig({ aoProfile: defaults.defaultAoProfileId, attackerSide: "zsu" });
  assert.equal(cfg.attackerSide, "zsu");
  assert.equal(cfg.defenderSide, "rf");
  const kt = cfg.keyTerrainZones;
  const attackers = kt.map((z, i) => ktUnit("a" + i, "zsu", ktPos(z), "zsu"));
  const defenderFar = ktUnit("d1", "rf", offsetAt(cfg.aoCenter, -6000, 0), "zsu");
  const full = evalKt(cfg, attackers.concat([defenderFar]), {
    sideTasks: { zsu: { type: "attack" }, rf: { type: "defense" } },
  });
  assert.equal(full.keyTerrain.attackerSide, "zsu");
  assert.equal(full.keyTerrain.defenderSide, "rf");
  assert.equal(full.result.winner, "zsu");
  assert.equal(full.result.code, "hostomel_rf_key_terrain_full_control");

  const denied = evalKt(cfg, attackers.concat([defenderFar, ktUnit("d2", "rf", ktPos(kt[1]), "zsu")]), {
    sideTasks: { zsu: { type: "attack" }, rf: { type: "defense" } },
  });
  assert.equal(denied.result.winner, "rf");
  assert.equal(denied.result.code, "hostomel_zsu_denies_il76");

  const incomplete = evalKt(cfg, attackers.filter((u) => u.id !== "a2").concat([defenderFar]), {
    sideTasks: { zsu: { type: "attack" }, rf: { type: "defense" } },
  });
  assert.equal(incomplete.result.winner, "rf");
  assert.equal(incomplete.result.code, "hostomel_rf_key_terrain_incomplete");
});

import { statusAoFrame, casevacTerrain } from "../src/turn_engine.js";

test("status grid frame follows the area for another UTM zone", () => {
  const anchor = { lat: 52.52, lon: 13.405 };
  const st = battleAt(anchor);
  const frame = statusAoFrame(st, anchor);
  assert.equal(frame.zone, 33);
  assert.equal(frame.hemisphere, "N");
  const south = battleAt({ lat: -33.9249, lon: 18.4241 });
  const sf = statusAoFrame(south, { lat: -33.9249, lon: 18.4241 });
  assert.equal(sf.zone, 34);
  assert.equal(sf.hemisphere, "S");
  const home = battleAt({ lat: 50.6025, lon: 30.1895 });
  assert.equal(statusAoFrame(home, { lat: 50.6025, lon: 30.1895 }).zone, 36);
});

import { attachBattleTerrain } from "../src/turn_engine.js";
import { utmToLatLon, latLonToUtm, distanceMeters } from "../src/mgrs.js";
import { toAoGrid, listLocalDatasets } from "../src/terrain_dem.js";

function mapCasevacLocal(terrain, local) {
  const g = terrain.georef;
  const o = latLonToUtm(g.origin.lat, g.origin.lon);
  const ol = g.originLocal ?? { x: 0, y: 0 };
  const dx = local.x - ol.x;
  const dy = (local.y - ol.y) * (g.ySign ?? 1);
  const a = ((g.xAxisBearingDeg ?? 90) * Math.PI) / 180;
  const east = dx * Math.sin(a) - dy * Math.cos(a);
  const north = dx * Math.cos(a) + dy * Math.sin(a);
  return utmToLatLon(o.zone, o.hemisphere, o.eastingM + east, o.northingM + north);
}

function attachFlatBattleTerrain(st, center) {
  const sw = offsetMeters(center, -4000, -4000);
  const ne = offsetMeters(center, 4000, 4000);
  const bbox = { latMin: sw.lat, latMax: ne.lat, lonMin: sw.lon, lonMax: ne.lon };
  const cols = 5, rows = 5;
  const res = attachBattleTerrain(st, {
    bbox,
    request: {
      provider: { id: "synthetic", version: "1" },
      zoom: null,
      transport: "endpoint",
      roads: { classes: [], tags: [] },
    },
    resolutionM: 50,
    cols,
    rows,
    relief: { source: "synthetic", providerId: "synthetic", providerVersion: "1", grid: { bbox, cols, rows, elevations: Array(cols * rows).fill(120) } },
    roads: { source: "synthetic", providerId: "synthetic", providerVersion: "1", roadSegments: [] },
  });
  assert.equal(res.ok, true, JSON.stringify(res));
}

for (const [kind, anchor, zone, hemisphere] of [
  ["builtin", { lat: 50.6025, lon: 30.1895 }, 36, "N"],
  ["battle", { lat: 52.52, lon: 13.405 }, 33, "N"],
  ["battle", { lat: -33.9249, lon: 18.4241 }, 34, "S"],
  ["battle", { lat: 50.6025, lon: 30.1895 }, 36, "N"],
  ["flat", { lat: 48.7, lon: 44.5 }, 38, "N"],
  ["flat", { lat: -33.9249, lon: 18.4241 }, 34, "S"],
]) {
  test("casevac georeference round-trip: " + kind + ", zone " + zone + hemisphere, () => {
    const st = battleAt(anchor);
    if (kind === "battle") attachFlatBattleTerrain(st, anchor);
    const frame = statusAoFrame(st, anchor);
    assert.equal(frame.zone, zone);
    assert.equal(frame.hemisphere, hemisphere);
    const terrain = casevacTerrain(st);
    assert.ok(terrain.georef);
    assert.equal(terrain.bbox, undefined);
    assert.equal(toUtm(terrain.georef.origin).zone, zone);
    for (const [east, north] of [[0, 0], [350, -220], [-800, 640]]) {
      const known = offsetMeters(st.units[0].position, east, north);
      const g = toAoGrid({ lat: known.lat, lon: known.lon }, frame);
      const back = mapCasevacLocal(terrain, { x: g.e, y: g.n });
      const err = distanceMeters({ lat: known.lat, lon: known.lon }, back);
      assert.ok(err < 3, "round-trip error " + err + " m");
    }
  });
}

test("outside coverage the built-in dataset is not used", () => {
  const st = battleAt({ lat: 48.7, lon: 44.5 });
  resolveTurn(st);
  assert.equal(st.terrainStatus?.labelRu, "рельеф не загружен");
  const flat = battleAt({ lat: 48.7, lon: 44.5 });
  flat.useTerrainDem = false;
  resolveTurn(flat);
  assert.equal(flat.terrainStatus, undefined);
});
