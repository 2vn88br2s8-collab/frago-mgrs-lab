import test from "node:test";
import assert from "node:assert/strict";
import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, describePosition } from "../src/mgrs.js";
import { createVehicleDamageState } from "../src/vehicle_damage_ballistics.js";
import params from "../data/vehicle_fire_casualty_params.json" with { type: "json" };

const ANCHOR = { lat: 50.6025, lon: 30.1895 };

function squad(side, anchor, seed) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(anchor).mgrs, seed });
  return p.soldiers.filter((s) => s.squadId === "sq1");
}

function burningState(seed, { dismounted = false, intensity = 40, hullHp = 80 } = {}) {
  const far = offsetMeters(ANCHOR, 0, 6000);
  const st = TE.createGameState({
    seed,
    aiEnabled: false,
    units: [
      { id: "z1", name: "z1", side: "zsu", position: { ...ANCHOR }, vehicleProfileId: "btr80", soldiers: squad("zsu", ANCHOR, 11) },
      { id: "r1", name: "r1", side: "rf", position: { lat: far.lat, lon: far.lon }, soldiers: squad("rf", far, 12) },
    ],
  });
  const u = st.units[0];
  u.holdFire = true;
  st.units[1].holdFire = true;
  if (dismounted) u.dismounted = true;
  const ds = createVehicleDamageState({ id: "btr", name: "БТР", hullHp, fire: { active: true, intensity } });
  u.damageState = ds;
  u.vehicle = { name: "БТР", profileId: "btr80", damageState: ds };
  return st;
}

function dead(s) {
  return s.alive === false || s.statuses?.casualtyStatus === "dead";
}

test("dismounted soldiers survive their vehicle fire", () => {
  const st = burningState(3, { dismounted: true, intensity: 90, hullHp: 1 });
  const before = st.units[0].soldiers.map((s) => ({ id: s.id, dead: dead(s) }));
  for (let i = 0; i < 3; i++) TE.resolveTurn(st);
  for (const b of before) {
    const s = st.units[0].soldiers.find((x) => x.id === b.id);
    assert.equal(dead(s), b.dead, "dismounted soldier " + b.id + " must not be killed by the vehicle fire");
    assert.equal((s.statuses?.wounds || []).filter((w) => w.cause === "vehicle_fire").length, 0, "dismounted soldier " + b.id + " must not be burned");
  }
});

test("mounted soldiers get mixed fire outcomes across seeds", () => {
  assert.equal(params.tag, "допущение");
  const outcomes = new Set();
  for (let seed = 1; seed <= 30; seed++) {
    const st = burningState(seed, { intensity: 45, hullHp: 70 });
    TE.resolveTurn(st);
    for (const s of st.units[0].soldiers) {
      const burned = (s.statuses?.wounds || []).some((w) => w.cause === "vehicle_fire");
      if (dead(s) && (s.deathCause === "vehicle_fire" || burned)) outcomes.add("killed");
      else if (burned) outcomes.add("wounded");
      else if (s.dismounted === true) outcomes.add("escaped");
    }
  }
  assert.ok(outcomes.has("escaped"), "some mounted soldiers escape unhurt: " + [...outcomes]);
  assert.ok(outcomes.has("wounded"), "some mounted soldiers escape wounded: " + [...outcomes]);
  assert.ok(outcomes.has("killed"), "some mounted soldiers are killed: " + [...outcomes]);
});

test("every death from vehicle fire has a cause record", () => {
  let deaths = 0;
  for (let seed = 1; seed <= 20; seed++) {
    const st = burningState(seed, { intensity: 85, hullHp: 5 });
    TE.resolveTurn(st);
    for (const s of st.units[0].soldiers) {
      if (!dead(s)) continue;
      deaths += 1;
      const wound = (s.statuses?.wounds || []).find((w) => w.cause === "vehicle_fire" && Number.isFinite(w.turn));
      assert.ok(s.deathCause === "vehicle_fire" || wound, "dead soldier " + s.id + " has no vehicle_fire cause");
      assert.ok(wound, "dead soldier " + s.id + " has no vehicle_fire wound record");
      assert.ok(wound.severity && wound.woundLevel, "wound record must use the medical wound shape");
    }
  }
  assert.ok(deaths > 0, "scenario must produce vehicle-fire deaths");
});

test("a vehicle fire is stepped and logged once per turn", () => {
  const st = burningState(5, { intensity: 40, hullHp: 80 });
  const u = st.units[0];
  // Separate copies, as after a JSON load before relinking.
  u.vehicle.damageState = structuredClone(u.damageState);
  assert.notEqual(u.damageState, u.vehicle.damageState);
  const rep = TE.resolveTurn(st);
  const fireLogs = (st.log || []).filter((l) => l.category === "пожар техники" && l.turn === rep.turn);
  const burnLines = fireLogs.filter((l) => /горит \(ход/.test(l.text || ""));
  assert.equal(burnLines.length, 1, "burning step log must appear once, got " + burnLines.length + ": " + fireLogs.map((l) => l.text).join(" | "));
  const vf = (rep.phases || []).flatMap((p) => p.results?.vehicleFires || []).filter((x) => x.unitId === "z1");
  assert.equal(vf.length, 1, "vehicle fire result must be recorded once");
  assert.equal(u.vehicle.damageState, u.damageState, "both references stay on one damage state");
});
