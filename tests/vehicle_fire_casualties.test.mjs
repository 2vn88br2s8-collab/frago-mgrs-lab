import test from "node:test";
import assert from "node:assert/strict";
import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { enqueueOrder } from "../src/order_queue.js";
import { offsetMeters, describePosition, distanceMeters } from "../src/mgrs.js";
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

test("a soldier who escapes wounded and later dies of the wound keeps a death cause", () => {
  const st = burningState(5, { intensity: 85, hullHp: 5 });
  TE.resolveTurn(st);
  const s = st.units[0].soldiers.find((x) => x.id.endsWith("sq1_2"));
  assert.equal(s.alive, false);
  assert.equal(s.dismounted, true, "seed 5 soldier escaped the vehicle wounded");
  assert.ok(s.deathCause, "later death in the same turn must keep a cause, got " + s.deathCause);
  assert.equal(s.deathCause, "hemorrhagic_shock");
  const wound = (s.statuses?.wounds || []).find((w) => w.cause === "vehicle_fire");
  assert.ok(wound, "the wound that led to death keeps cause vehicle_fire");
});

function mountState() {
  const far = offsetMeters(ANCHOR, 0, 6000);
  return TE.createGameState({
    seed: 7,
    aiEnabled: false,
    units: [
      { id: "z1", name: "z1", side: "zsu", position: { ...ANCHOR }, vehicleProfileId: "btr80", soldiers: squad("zsu", ANCHOR, 11) },
      { id: "r1", name: "r1", side: "rf", position: { lat: far.lat, lon: far.lon }, soldiers: squad("rf", far, 12) },
    ],
  });
}

const CREW = new Set(["driver_mechanic", "gunner_operator", "vehicle_commander_bmp", "vehicle_commander_btr", "btr_driver"]);

test("defend and dig-in dismount infantry and leave the crew mounted", () => {
  const st = mountState();
  const u = st.units[0];
  const res = TE.setUnitOrder(st, "z1", { tacticalAction: "defend" });
  assert.equal(res.ok, true, res.error);
  for (const s of u.soldiers) {
    if (CREW.has(s.billetId)) assert.equal(s.mounted, true, s.billetId + " stays mounted");
    else assert.equal(s.dismounted, true, s.billetId + " dismounts on defend");
  }
  const st2 = mountState();
  const dug = TE.setUnitOrder(st2, "z1", { type: "dig_in", digIn: true });
  assert.equal(dug.ok, true, dug.error);
  for (const s of st2.units[0].soldiers) {
    if (CREW.has(s.billetId)) assert.equal(s.mounted, true, s.billetId + " stays mounted on dig-in");
    else assert.equal(s.dismounted, true, s.billetId + " dismounts on dig-in");
  }
});

test("a march order mounts the squad again", () => {
  const st = mountState();
  TE.setUnitOrder(st, "z1", { tacticalAction: "defend" });
  const dest = offsetMeters(ANCHOR, 80, 0);
  const moved = TE.setUnitRoute(st, "z1", [dest]);
  assert.equal(moved.ok, true, moved.error);
  for (const s of st.units[0].soldiers) {
    assert.equal(s.mounted, true, s.billetId + " is mounted after march");
    assert.equal(s.dismounted, false);
  }
});

test("vehicle fire spares infantry dismounted by a defend order", () => {
  const st = mountState();
  TE.setUnitOrder(st, "z1", { tacticalAction: "defend" });
  const u = st.units[0];
  u.holdFire = true;
  st.units[1].holdFire = true;
  const ds = createVehicleDamageState({ id: "btr", name: "БТР", hullHp: 1, fire: { active: true, intensity: 90 } });
  u.damageState = ds;
  u.vehicle = { name: "БТР", profileId: "btr80", damageState: ds };
  TE.resolveTurn(st);
  for (const s of u.soldiers) {
    if (CREW.has(s.billetId)) continue;
    const burned = (s.statuses?.wounds || []).some((w) => w.cause === "vehicle_fire");
    assert.equal(burned, false, s.billetId + " was dismounted and must not be burned");
    assert.notEqual(s.deathCause, "vehicle_fire", s.billetId + " was dismounted and must not die in the vehicle fire");
  }
});

test("a hold order dismounts infantry and leaves the crew mounted", () => {
  for (const order of [{ type: "hold" }, "hold"]) {
    const st = mountState();
    const marched = TE.setUnitRoute(st, "z1", [offsetMeters(ANCHOR, 80, 0)]);
    assert.equal(marched.ok, true, marched.error);
    const res = TE.setUnitOrder(st, "z1", order);
    assert.equal(res.ok, true, res.error);
    for (const s of st.units[0].soldiers) {
      if (CREW.has(s.billetId)) assert.equal(s.mounted, true, s.billetId + " stays mounted");
      else assert.equal(s.dismounted, true, s.billetId + " dismounts on hold");
    }
  }

  const st = mountState();
  st.units[0].holdFire = true;
  st.units[1].holdFire = true;
  const q = enqueueOrder(st.orderQueue, { unitId: "z1", order: { type: "hold" }, executeTurn: st.turn, planned: true }, { state: st });
  assert.equal(q.ok, true, JSON.stringify(q));
  TE.resolveTurn(st);
  for (const s of st.units[0].soldiers) {
    if (CREW.has(s.billetId)) assert.equal(s.mounted, true, s.billetId + " stays mounted");
    else assert.equal(s.dismounted, true, s.billetId + " dismounts on queued hold");
  }
});

const UNUSABLE_VEHICLES = [
  ["damageState destroyed", (u) => { u.damageState = createVehicleDamageState({ hullHp: 80 }); u.damageState.destroyed = true; }],
  ["damageState burning", (u) => { u.damageState = createVehicleDamageState({ hullHp: 80, fire: { active: true, intensity: 40 } }); }],
  ["vehicle damageState destroyed", (u) => { u.vehicle = { profileId: "btr80", damageState: { destroyed: true } }; }],
  ["vehicle damageState burning", (u) => { u.vehicle = { profileId: "btr80", damageState: { fire: { active: true, intensity: 40 } } }; }],
  ["unit destroyed", (u) => { u.destroyed = true; }],
  ["vehicle destroyed", (u) => { u.vehicle = { profileId: "btr80", destroyed: true }; }],
  ["unit integrity", (u) => { u.integrity = 0; }],
  ["vehicle integrity", (u) => { u.vehicle = { profileId: "btr80", integrity: 0 }; }],
  ["damageState integrity", (u) => { u.damageState = createVehicleDamageState({ hullHp: 80 }); u.damageState.integrity = -1; }],
  ["hull destroyed", (u) => { u.damageState = createVehicleDamageState({ hullHp: 0 }); }],
];

test("soldiers do not remount a destroyed or burning vehicle", () => {
  for (const [label, disable] of UNUSABLE_VEHICLES) {
    for (const kind of ["mount", "route"]) {
      const st = mountState();
      const u = st.units[0];
      TE.setUnitOrder(st, "z1", { tacticalAction: "defend" });
      disable(u);
      const res = kind === "mount"
        ? TE.setUnitOrder(st, "z1", { type: "mount" })
        : TE.setUnitRoute(st, "z1", [offsetMeters(ANCHOR, 1500, 0)]);
      assert.equal(res.ok, true, label + ": " + res.error);
      for (const s of u.soldiers) {
        assert.notEqual(s.mounted, true, label + " / " + kind + ": " + s.billetId + " remounted");
        assert.equal(s.dismounted, true, label + " / " + kind + ": " + s.billetId + " must stay dismounted");
      }
    }
  }
});

test("dismounted infantry marches on foot when its vehicle is unusable", () => {
  const dest = offsetMeters(ANCHOR, 3000, 0);
  const run = (setup, afterRoute = false) => {
    const st = mountState();
    const u = st.units[0];
    u.holdFire = true;
    u.haltOnContact = false;
    st.units[1].holdFire = true;
    st.useTerrainDem = false;
    TE.setUnitOrder(st, "z1", { tacticalAction: "defend" });
    u.tacticalAction = null;
    if (!afterRoute) setup(u);
    const res = TE.setUnitRoute(st, "z1", [dest]);
    assert.equal(res.ok, true, res.error);
    if (afterRoute) setup(u);
    TE.resolveTurn(st);
    return { moved: distanceMeters(ANCHOR, u.position), lastMove: u.lastMove, u };
  };

  const riding = run(() => {});
  const foot = run((u) => {
    delete u.vehicleProfileId;
    for (const s of u.soldiers) { delete s.mounted; delete s.dismounted; delete s.inVehicle; }
  });
  assert.ok(foot.moved > 0, "infantry reference moves");
  assert.ok(riding.moved > foot.moved, "vehicle is faster than infantry: " + riding.moved + " vs " + foot.moved);

  const cases = [
    ["vehicle destroyed", (u) => { u.vehicle = { profileId: "btr80", destroyed: true }; }],
    ["unit destroyed", (u) => { u.destroyed = true; u.damageState = { ...createVehicleDamageState({ hullHp: 80 }), destroyed: true }; }],
    ["burning", (u) => { u.damageState = createVehicleDamageState({ hullHp: 80, fire: { active: true, intensity: 40 } }); }],
  ];
  for (const [label, setup] of cases) {
    for (const afterRoute of [false, true]) {
      const r = run(setup, afterRoute);
      const name = label + (afterRoute ? " (route planned before damage)" : " (route planned after damage)");
      assert.ok(r.moved > 0, name + " must still move");
      assert.ok(Math.abs(r.moved - foot.moved) <= 2, name + ": moved " + r.moved + " m, infantry " + foot.moved + " m, vehicle " + riding.moved + " m");
      assert.equal(r.lastMove?.fuelL ?? 0, 0, name + " uses no fuel");
      for (const s of r.u.soldiers) {
        if (dead(s)) continue;
        assert.equal(s.dismounted, true, name + ": " + s.billetId + " walks dismounted");
      }
    }
  }
});
