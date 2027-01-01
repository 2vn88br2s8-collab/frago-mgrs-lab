// tests/squad_engineering_crossings_known.test.mjs — известные сторонам переправы карты.
// Запуск: node tests/squad_engineering_crossings_known.test.mjs

import assert from "node:assert/strict";
import * as C from "../src/engineering_crossings.js";
import { registerCrossing, removeCrossing, listCrossings } from "../src/battle_terrain_water.js";
import { createRng } from "../src/rng.js";
import { latLonToUtm } from "../src/mgrs.js";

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

function fixture(lat = 40.7, lon = -74.0) {
  const o = latLonToUtm(lat, lon);
  const pt = (dx = 0, dy = 0) => ({ zone: o.zone, hemisphere: o.hemisphere, eastingM: o.eastingM + dx, northingM: o.northingM + dy });
  const far = () => pt(12000, 0);
  const bridge = {
    id: "map_bridge", type: "bridge", polyline: [pt(-15, 0), pt(15, 0)],
    widthM: 30, allowedClasses: ["foot", "wheeled", "tracked"], capacityT: 50, labelRu: "мост",
  };
  const ford = {
    id: "map_ford", type: "ford", position: pt(0, 40),
    widthM: 10, depthM: 0.6, allowedClasses: ["foot", "wheeled", "tracked"], labelRu: "брод",
  };
  const engineer = {
    id: "eng", side: "zsu", alive: true, engineerType: "pontoon", position: pt(-300, -300),
    engineeringEquipment: ["pontoon_park", "bridge_repair_kit"],
    engineeringVehicles: ["pontoon_carrier", "repair_crane"],
    suppression: 0,
    bridgeParkStock: { pontoonSections: 36, bridgeRepairSets: 3 },
  };
  const zsu = { id: "zsu_obs", side: "zsu", alive: true, position: far(), optics: ["naked_eye"] };
  const rf = { id: "rf_obs", side: "rf", alive: true, position: far(), optics: ["naked_eye"] };
  const state = {
    turn: 1,
    turnDurationMin: 30,
    frame: { zone: o.zone, hemisphere: o.hemisphere },
    rng: createRng(52),
    terrainEnv: {
      zone: o.zone, hemisphere: o.hemisphere,
      waterCrossings: [bridge, ford],
      waterSegments: [{ id: "river", widthM: 30, depthM: 2.4, currentMps: 1, bankSlopeDeg: 10 }],
    },
    fireSupport: { smokeScreens: [] },
    units: [engineer, zsu, rf],
  };
  return { state, pt, far, bridge, ford, engineer, zsu, rf, o };
}

function get(state, side, id, opts = {}) {
  return C.getKnownCrossingsForSide(state, side, opts).find((c) => c.id === id);
}

test("Обе стороны изначально знают о мосте и броде карты без обнаружения", () => {
  const { state } = fixture();
  for (const side of ["zsu", "rf"]) {
    const view = C.getKnownCrossingsForSide(state, side);
    assert.deepEqual(view.map((c) => c.id).sort(), ["map_bridge", "map_ford"]);
    for (const c of view) {
      assert.equal(c.origin, "map");
      assert.equal(c.status, "ready");
      assert.equal(c.hp, c.maxHp);
      assert.equal(c.lastKnownTurn, null);
    }
  }
  const copy = get(state, "zsu", "map_bridge");
  copy.hp = 1;
  assert.notEqual(get(state, "zsu", "map_bridge").hp, 1);
});

test("После уничтожения состояние меняется только у стороны, которая его обнаружила", () => {
  const f = fixture();
  const { state } = f;
  C.initMapCrossings(state);
  const changes = [];
  state.turn = 2;
  const hit = C.applyCrossingDamage(state, "map_ford", { damage: 999 }, { onMapCrossingChange: (e) => changes.push(e) });
  assert.equal(hit.ok, true);
  assert.equal(hit.destroyed, true);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].crossingId, "map_ford");
  assert.equal(changes[0].status, "destroyed");

  f.zsu.position = f.pt(100, 40);
  const dz = C.evaluateCrossingDetection(state, "zsu");
  const dr = C.evaluateCrossingDetection(state, "rf");
  assert.ok(dz.detectedIds.includes("map_ford"));
  assert.ok(!dr.detectedIds.includes("map_ford"));

  assert.equal(get(state, "zsu", "map_ford").status, "destroyed");
  assert.equal(get(state, "zsu", "map_ford").hp, 0);
  assert.equal(get(state, "zsu", "map_ford").lastKnownTurn, 2);
  assert.equal(get(state, "rf", "map_ford").status, "ready");
  assert.equal(get(state, "rf", "map_ford").lastKnownTurn, null);

  f.rf.position = f.pt(-100, 40);
  state.turn = 3;
  C.evaluateCrossingDetection(state, "rf");
  assert.equal(get(state, "rf", "map_ford").status, "destroyed");
  assert.equal(get(state, "rf", "map_ford").lastKnownTurn, 3);
});

test("Последнее известное состояние обновляется только при обнаружении: повреждение, уничтожение, восстановление", () => {
  const f = fixture();
  const { state } = f;
  C.initMapCrossings(state);
  f.rf.position = f.pt(0, -100);

  state.turn = 2;
  const damage = C.applyIndirectFireToCrossings(state, [{ position: f.pt(0, 0) }], { source: "artillery" });
  assert.ok(damage.results.some((r) => r.crossingId === "map_bridge" && r.damaged));
  assert.equal(get(state, "rf", "map_bridge").status, "ready");
  C.evaluateCrossingDetection(state, "rf");
  const damaged = get(state, "rf", "map_bridge");
  assert.equal(damaged.status, "damaged");
  assert.equal(damaged.hp, state.engineering.mapCrossings.map_bridge.hp);
  assert.equal(damaged.lastKnownTurn, 2);

  f.rf.position = f.far();
  state.turn = 3;
  C.applyCrossingDamage(state, "map_bridge", { damage: 999 });
  C.evaluateCrossingDetection(state, "rf");
  assert.deepEqual(get(state, "rf", "map_bridge"), damaged);

  f.rf.position = f.pt(0, -100);
  state.turn = 4;
  C.evaluateCrossingDetection(state, "rf");
  assert.equal(get(state, "rf", "map_bridge").status, "destroyed");

  f.rf.position = f.far();
  const repair = C.startCrossingBuild(state, "eng", {
    type: "bridge_repair", mapCrossingId: "map_bridge", position: f.pt(), waterSegmentId: "river",
  });
  assert.equal(repair.ok, true, repair.reasonRu || "");
  for (let i = 0; i < 5; i++) {
    state.turn++;
    C.stepCrossingsTurn(state, { updateFow: true });
  }
  assert.equal(state.engineering.mapCrossings.map_bridge.status, "repaired");
  assert.equal(get(state, "rf", "map_bridge").status, "destroyed");

  f.rf.position = f.pt(0, -100);
  state.turn++;
  C.evaluateCrossingDetection(state, "rf");
  const repaired = get(state, "rf", "map_bridge");
  assert.equal(repaired.status, "repaired");
  assert.equal(repaired.hp, repaired.maxHp);
  assert.equal(repaired.lastKnownTurn, state.turn);
  assert.deepEqual(state.engineering.knownMapCrossings.rf.map_bridge, repaired);
});

test("Удалённые из реестра переправы карты остаются видимыми до обнаружения", () => {
  const f = fixture();
  const { state } = f;
  registerCrossing(state, { id: "external_ferry", type: "ferry", position: f.pt(0, -20), capacityT: 30 });
  C.stepCrossingsTurn(state);
  assert.equal(get(state, "rf", "external_ferry").origin, "map");

  state.terrainEnv.waterCrossings = state.terrainEnv.waterCrossings.filter((c) => c.id !== "map_bridge");
  removeCrossing(state, "external_ferry");
  assert.ok(!listCrossings(state, { includeStatic: true }).some((c) => c.id === "map_bridge"));
  C.evaluateCrossingDetection(state, "rf");
  assert.equal(get(state, "rf", "map_bridge").status, "ready");
  assert.equal(get(state, "rf", "external_ferry").status, "ready");

  f.zsu.position = f.pt(80, 0);
  state.turn = 5;
  C.stepCrossingsTurn(state, { updateFow: true });
  assert.equal(get(state, "zsu", "map_bridge").status, "destroyed");
  assert.equal(get(state, "zsu", "external_ferry").status, "destroyed");
  assert.equal(get(state, "rf", "map_bridge").status, "ready");

  const removed = C.removeMapCrossing(state, "map_ford");
  assert.equal(removed.ok, true);
  assert.equal(get(state, "rf", "map_ford").status, "ready");
});

test("Инженерная переправа среди переправ карты скрыта от противника до обнаружения", () => {
  const f = fixture();
  const { state } = f;
  const started = C.startCrossingBuild(state, "eng", {
    type: "pontoon_bridge", position: f.pt(0, -30), waterSegmentId: "river",
  });
  assert.equal(started.ok, true, started.reasonRu || "");
  const id = started.crossing.id;
  assert.equal(get(state, "zsu", id).origin, "engineered");
  assert.equal(get(state, "rf", id), undefined);
  C.evaluateCrossingDetection(state, "rf");
  assert.equal(get(state, "rf", id), undefined);

  C.stepCrossingsTurn(state);
  assert.equal(get(state, "zsu", id).status, "ready");
  assert.equal(get(state, "rf", id), undefined);
  assert.equal(C.getKnownCrossingsForSide(state, "zsu").filter((c) => c.id === id).length, 1);

  f.rf.position = f.pt(100, -30);
  C.evaluateCrossingDetection(state, "rf");
  assert.equal(get(state, "rf", id).origin, "engineered");
  assert.equal(C.getKnownCrossingsForSide(state, "rf").filter((c) => c.id === id).length, 1);
});

test("Старые сохранения и сохранение известных сведений; южное полушарие", () => {
  const f = fixture(-33.86, 151.2);
  const old = { ...f.state, rng: createRng(3) };
  old.engineering = { turn: 1, fortifications: [], minefields: [], breaches: [], logEntries: [] };
  assert.equal(f.o.hemisphere, "S");
  assert.equal(C.getKnownCrossingsForSide(old, "rf").length, 2);
  assert.equal(get(old, "rf", "map_bridge").polyline[0].zone, 56);

  // Старое сохранение с инженерной переправой без поля origin.
  old.engineering.crossings.push({ id: "legacy", side: "zsu", status: "ready", position: f.pt(), detectedBy: {} });
  assert.equal(get(old, "zsu", "legacy").origin, "engineered");
  assert.equal(get(old, "rf", "legacy"), undefined);

  delete old.engineering.mapCrossingBaseline;
  delete old.engineering.mapCrossingSources;
  delete old.engineering.knownMapCrossings;
  C.applyCrossingDamage(old, "map_ford", { damage: 999 });
  f.zsu.position = f.pt(0, 100);
  C.evaluateCrossingDetection(old, "zsu");

  const saved = JSON.parse(JSON.stringify(old));
  assert.equal(get(saved, "zsu", "map_ford").status, "destroyed");
  assert.equal(get(saved, "rf", "map_ford").status, "ready");

  // Местность передаётся отдельно от сохранённого состояния.
  const terrain = saved.terrainEnv;
  delete saved.terrainEnv;
  assert.equal(get(saved, "rf", "map_bridge", { terrainEnv: terrain }).status, "ready");
  const separate = { turn: 1, units: [] };
  const shown = C.getKnownCrossingsForSide(separate, "zsu", { terrainEnv: terrain });
  assert.equal(shown.length, 2);
});

console.log("squad_engineering_crossings_known: " + passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);
