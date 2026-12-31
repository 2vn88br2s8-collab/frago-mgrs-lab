// Ограничение размера состояния: кольцо журнала, последнее донесение по цели, компактный итог хода,
// casevac.units и повторное состояние повреждений не сохраняются и восстанавливаются при загрузке.
import test from "node:test";
import assert from "node:assert/strict";
import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, describePosition } from "../src/mgrs.js";
import { createVehicleDamageState } from "../src/vehicle_damage_ballistics.js";
import { ensureVehicleDamageState } from "../src/combat_ballistics_bridge.js";
import retention from "../data/state_retention_params.json" with { type: "json" };

const ANCHOR = { lat: 50.6025, lon: 30.1895 };

function squad(side, anchor, seed) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(anchor).mgrs, seed });
  return p.soldiers.filter((s) => s.squadId === "sq1");
}

function contactState(seed = 5) {
  const rf = offsetMeters(ANCHOR, 0, 250);
  return TE.createGameState({
    seed,
    aiEnabled: false,
    units: [
      { id: "z1", name: "z1", side: "zsu", position: { ...ANCHOR }, soldiers: squad("zsu", ANCHOR, 21) },
      { id: "r1", name: "r1", side: "rf", position: { lat: rf.lat, lon: rf.lon }, soldiers: squad("rf", rf, 22) },
    ],
  });
}

test("live log is a ring capped by data/state_retention_params.json", () => {
  assert.equal(retention.tag, "допущение");
  const cap = retention.logMaxEntries;
  assert.ok(Number.isInteger(cap) && cap > 0);
  const st = contactState();
  st.log = Array.from({ length: cap + 25 }, (_, i) => ({ turn: 0, text: "old " + i }));
  TE.resolveTurn(st);
  assert.ok(st.log.length <= cap, "log length " + st.log.length + " exceeds cap " + cap);
  assert.equal(st.log.length, cap);
  assert.ok(st.log.some((e) => e.turn === 1), "current turn entries remain");
  assert.equal(st.log.some((e) => e.text === "old 0"), false, "oldest entries are dropped");
});

test("side intel keeps the latest ordinary report per kind and target", () => {
  const st = contactState(7);
  for (let i = 0; i < 4; i++) TE.resolveTurn(st);
  for (const side of ["zsu", "rf"]) {
    const arr = st.sideIntel?.[side] || [];
    const seen = new Set();
    for (const item of arr) {
      if (!item || item.delayedReport === true || item.capturedRadioId != null || item.targetId == null) continue;
      const key = (item.kind ?? "contact") + "|" + item.targetId;
      assert.equal(seen.has(key), false, side + " has duplicate latest intel for " + key);
      seen.add(key);
    }
  }
  const zsu = st.sideIntel?.zsu || [];
  assert.ok(zsu.some((x) => x && x.targetId === "r1"), "latest contact for r1 is kept");
});

test("stored lastTurnReport is compact and omits copied logs and side intel", () => {
  const st = contactState(9);
  const report = TE.resolveTurn(st);
  assert.ok(Array.isArray(report.logEntries) && report.logEntries.length > 0, "returned report still carries the turn log");
  assert.ok(st.lastTurnReport);
  assert.equal(st.lastTurnReport.logEntries, undefined);
  assert.equal(st.lastTurnReport.sideIntel, undefined);
  assert.equal(st.lastTurnReport.phases, undefined);
  assert.ok(Array.isArray(st.lastTurnReport.engagements));
  assert.equal(typeof st.lastTurnReport.summary, "string");
  assert.equal(st.lastTurnReport.turn, report.turn);
});

test("save omits casevac.units and duplicate vehicle damage state, load relinks them", () => {
  const st = contactState(11);
  TE.ensureCasevacState(st);
  assert.equal(st.casevac.units, st.units);
  const veh = st.units[0];
  veh.vehicle = { name: "БТР", ...(veh.vehicle || {}) };
  ensureVehicleDamageState(veh);
  assert.equal(veh.vehicle.damageState, veh.damageState);
  assert.ok(Array.isArray(veh.damageState.crew));
  assert.ok(veh.damageState.crew.every((m) => typeof m === "string" || m == null), "crew is stored as soldier ids");
  const ids = veh.soldiers.map((s) => s.id);
  assert.deepEqual(veh.damageState.crew, ids);

  const snap = TE.serializeGameState(st);
  assert.equal(Object.prototype.hasOwnProperty.call(snap.casevac, "units"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(snap.units[0].vehicle, "damageState"), false);
  assert.deepEqual(snap.units[0].damageState.crew, ids);

  const loaded = JSON.parse(JSON.stringify(snap));
  loaded.rng = st.rng;
  assert.equal(loaded.casevac.units, undefined);
  TE.resolveTurn(loaded);
  assert.equal(loaded.casevac.units, loaded.units);
  const lv = loaded.units.find((u) => u.id === veh.id);
  assert.equal(lv.vehicle.damageState, lv.damageState);
});

test("vehicle-only damage state is not promoted onto the unit", () => {
  const st = contactState(13);
  st.units[1].vehicle = { name: "БТР", damageState: createVehicleDamageState({ id: "btr", name: "БТР", hullHp: 80 }) };
  assert.equal(st.units[1].damageState, undefined);
  TE.resolveTurn(st);
  assert.equal(st.units[1].damageState, undefined);
  assert.ok(st.units[1].vehicle.damageState);
});
