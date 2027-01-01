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
