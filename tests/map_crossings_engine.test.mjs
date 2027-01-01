import test from "node:test";
import assert from "node:assert/strict";
import * as TE from "../src/turn_engine.js";
import * as C from "../src/engineering_crossings.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, describePosition, latLonToUtm } from "../src/mgrs.js";

const ANCHOR = { lat: 48.5, lon: 24.5 };
const at = (e, n) => {
  const p = offsetMeters(ANCHOR, e, n);
  return { lat: p.lat, lon: p.lon };
};
const utm = (e, n) => {
  const p = offsetMeters(ANCHOR, e, n);
  const u = latLonToUtm(p.lat, p.lon);
  return { zone: u.zone, hemisphere: u.hemisphere, eastingM: u.eastingM, northingM: u.northingM, lat: p.lat, lon: p.lon };
};

function squad(side, anchor, seed) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(anchor).mgrs, seed });
  return p.soldiers.filter((s) => s.squadId === "sq1");
}

function bridge() {
  return {
    id: "map_bridge",
    type: "bridge",
    polyline: [utm(-20, 0), utm(20, 0)],
    points: [utm(-20, 0), utm(20, 0)],
    widthM: 12,
    allowedClasses: ["foot", "wheeled", "tracked"],
    capacityT: 50,
    labelRu: "мост",
  };
}

function terrain() {
  const o = latLonToUtm(ANCHOR.lat, ANCHOR.lon);
  return {
    zone: o.zone,
    hemisphere: o.hemisphere,
    bridges: [bridge()],
    fords: [],
    waterCrossings: [bridge()],
    waterSegments: [{ id: "river", widthM: 20, points: [at(-200, 0), at(200, 0)], polyline: [at(-200, 0), at(200, 0)] }],
  };
}

function unit(id, side, pos, seed, extra = {}) {
  return { id, side, position: pos, soldiers: squad(side, pos, seed), ...extra };
}

test("map crossings initialize at battle start and lazily for an old save", () => {
  const fresh = TE.createGameState({
    seed: 8,
    aiEnabled: false,
    terrain: terrain(),
    units: [unit("z1", "zsu", at(0, -80), 1)],
  });
  assert.ok(fresh.engineering?.mapCrossingBaseline?.map_bridge, JSON.stringify(Object.keys(fresh.engineering || {})));
  assert.equal(fresh.engineering.knownMapCrossings.zsu.map_bridge.status, "ready");
  assert.equal(fresh.engineering.knownMapCrossings.rf.map_bridge.status, "ready");

  const plain = TE.createGameState({ seed: 8, aiEnabled: false, units: [unit("z1", "zsu", at(0, -80), 1)] });
  assert.equal(plain.engineering?.mapCrossingBaseline, undefined);

  const old = TE.createGameState({ seed: 8, aiEnabled: false, units: [unit("z1", "zsu", at(0, -80), 1)] });
  old.terrainEnv = terrain();
  delete old.engineering.mapCrossingBaseline;
  delete old.engineering.knownMapCrossings;
  TE.resolveTurn(old);
  assert.ok(old.engineering?.mapCrossingBaseline?.map_bridge, JSON.stringify(Object.keys(old.engineering || {})));
});

test("destroyed bridge believed intact stops the unit at the near bank and updates Known", () => {
  const st = TE.createGameState({
    seed: 9,
    aiEnabled: false,
    terrain: terrain(),
    units: [unit("z1", "zsu", at(0, -60), 2, { vehicleProfileId: "btr80" })],
  });
  C.initMapCrossings(st, { terrainEnv: st.terrain });
  const hit = C.applyCrossingDamage(st, "map_bridge", { damage: 999 }, { terrainEnv: st.terrain });
  assert.equal(hit.destroyed, true, hit.reasonRu);
  st.engineering.knownMapCrossings.zsu.map_bridge.status = "ready";
  st.engineering.knownMapCrossings.zsu.map_bridge.hp = st.engineering.knownMapCrossings.zsu.map_bridge.maxHp;
  TE.setUnitRoute(st, "z1", [at(0, 80)]);
  for (let i = 0; i < 4; i++) TE.resolveTurn(st);
  const u = st.units.find((x) => x.id === "z1");
  const north = at(0, 40);
  assert.ok(u.position.lat < north.lat, JSON.stringify({ pos: u.position, north, route: u.route }));
  assert.equal(u.route ?? null, null);
  const known = C.getKnownCrossingsForSide(st, "zsu", { terrainEnv: st.terrain }).find((c) => c.id === "map_bridge");
  assert.equal(known.status, "destroyed");
  const log = (st.log || []).map((l) => l.text).join("\n");
  assert.match(log, /ближнего берега/);
});

test("detection updates Known through the turn fog-of-war step", () => {
  const st = TE.createGameState({
    seed: 10,
    aiEnabled: false,
    terrain: terrain(),
    units: [
      unit("z1", "zsu", at(0, -30), 3),
      unit("r1", "rf", at(8000, 0), 4),
    ],
  });
  C.applyCrossingDamage(st, "map_bridge", { damage: 999 }, { terrainEnv: st.terrain });
  assert.equal(C.getKnownCrossingsForSide(st, "zsu", { terrainEnv: st.terrain }).find((c) => c.id === "map_bridge").status, "ready");
  TE.resolveTurn(st);
  const zsu = C.getKnownCrossingsForSide(st, "zsu", { terrainEnv: st.terrain }).find((c) => c.id === "map_bridge");
  const rf = C.getKnownCrossingsForSide(st, "rf", { terrainEnv: st.terrain }).find((c) => c.id === "map_bridge");
  assert.equal(zsu.status, "destroyed");
  assert.equal(rf.status, "ready");
});

test("indirect fire logs a map crossing change in Russian", () => {
  const st = TE.createGameState({
    seed: 11,
    aiEnabled: false,
    terrain: terrain(),
    units: [unit("z1", "zsu", at(400, 400), 5)],
  });
  const center = utm(0, 0);
  st.fireSupport = st.fireSupport || { missions: [] };
  st.fireSupport.missions = [{
    id: "m1",
    impacts: [{ turn: st.turn, impacts: [{ lat: center.lat, lon: center.lon, position: { lat: center.lat, lon: center.lon } }] }],
  }];
  TE.resolveTurn(st);
  const actual = C.getKnownCrossingsForSide(st, null, { fogEnabled: false, terrainEnv: st.terrain }).find((c) => c.id === "map_bridge");
  const log = (st.log || []).filter((l) => l.category === "переправа").map((l) => l.text).join("\n");
  assert.match(log, /состояние изменилось/, JSON.stringify({ actual, log, all: (st.log || []).slice(-8) }));
});

test("AI crossing planning uses Known rather than Actual", () => {
  const st = TE.createGameState({
    seed: 12,
    aiEnabled: true,
    playerSide: "zsu",
    terrain: terrain(),
    units: [
      unit("e1", "rf", at(0, -80), 6, {
        engineerType: "engineer",
        engineeringEquipment: ["earthmoving_tools", "mechanized_bridge_layer", "assault_boats", "bridge_repair_kit"],
        engineeringVehicles: ["engineer_vehicle", "bridge_layer_vehicle", "boat_carrier", "repair_crane"],
      }),
      unit("z1", "zsu", at(200, 200), 7),
    ],
  });
  C.applyCrossingDamage(st, "map_bridge", { damage: 999 }, { terrainEnv: st.terrain });
  assert.equal(C.getKnownCrossingsForSide(st, "rf", { terrainEnv: st.terrain }).find((c) => c.id === "map_bridge").status, "ready");
  const actual = C.getKnownCrossingsForSide(st, null, { fogEnabled: false, terrainEnv: st.terrain }).find((c) => c.id === "map_bridge");
  assert.equal(actual.status, "destroyed");
  const engineer = st.units.find((u) => u.id === "e1");
  engineer.route = { points: [at(0, -80), at(0, 80)], maneuverRoute: { points: [at(0, -80), at(0, 80)] } };
  assert.equal(C.getKnownCrossingsForSide(st, "rf", { terrainEnv: st.terrain }).find((c) => c.id === "map_bridge").status, "ready");
  TE.resolveTurn(st, { runAi: false });
  const built = (st.engineering?.crossings || []).filter((c) => c.id !== "map_bridge" && c.origin !== "map");
  assert.equal(built.length, 0, JSON.stringify({ built, log: (st.log || []).filter((l) => l.category === "переправа") }));
});
