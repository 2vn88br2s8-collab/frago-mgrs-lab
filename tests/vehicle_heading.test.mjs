// tests/vehicle_heading.test.mjs — курс корпуса техники для ракурса попадания в прямом огне.
import test from "node:test";
import assert from "node:assert/strict";
import { createGameState, setUnitFireTarget, setUnitRoute, resolveTurn } from "../src/turn_engine.js";
import { resolveSquadVolley, resolveVehicleHullHeading } from "../src/squad_combat.js";
import { offsetMeters } from "../src/mgrs.js";

const O = { lat: 50.59, lon: 30.22 };
const at = (e, n) => offsetMeters(O, e, n);

function crew(prefix) {
  return ["gunner", "commander", "driver"].map((b, i) => ({
    id: prefix + "_s" + (i + 1),
    billetId: b,
    primaryWeaponId: "ak74",
    statuses: { casualtyStatus: "healthy", consciousness: "conscious", suppression: 0, morale: 90, fatigue: 0, wounds: [] },
    ammo: { ak74: 120 },
  }));
}
function rpgTeam(prefix) {
  return [{
    id: prefix + "_s1",
    billetId: "grenadier",
    primaryWeaponId: "rpg7",
    statuses: { casualtyStatus: "healthy", consciousness: "conscious", suppression: 0, morale: 95, fatigue: 0, wounds: [] },
    ammo: { rpg7: 6 },
  }];
}
function tank(id, side, e, n, extra = {}) {
  return { id, name: id, side, vehicleProfileId: "t72b", kind: "vehicle", position: at(e, n), soldiers: crew(id), ...extra };
}
function rpg(id, side, e, n) {
  return { id, name: id, side, position: at(e, n), soldiers: rpgTeam(id) };
}
function makeState(units, seed = 11) {
  return createGameState({ seed, playerSide: "zsu", aiEnabled: false, useTerrainDem: false, turnDurationMin: 10, units });
}
const near = (a, b, tol = 3) => Math.abs(((a - b + 540) % 360) - 180) <= tol;

/** Выстрелы по технике из журнала хода: строки с ракурсом «(лоб|борт|корма|крыша, …)». */
function vehicleHitLogs(state) {
  return (state.log || []).map((l) => String(l.text ?? "")).filter((t) => /\((лоб|борт|корма|крыша), пробитие/.test(t) || /\((лоб|борт|корма|крыша)\) — броня не пробита/.test(t));
}

test("stationary T-72B with a detected RPG team to the south faces south; RPG hits deflect", () => {
  const state = makeState([
    tank("rf_tank", "rf", 0, 150),
    rpg("zsu_rpg", "zsu", 0, 0),
  ], 12);
  setUnitFireTarget(state, "zsu_rpg", "rf_tank");
  let hits = 0;
  for (let t = 0; t < 3; t++) {
    resolveTurn(state);
    const rfKnown = state.intel?.contacts?.rf ?? {};
    assert.ok(Object.values(rfKnown).some((c) => c && !c.expired && (c.level === "detected" || c.level === "identified")), "РФ обнаружила расчёт РПГ");
    for (const line of vehicleHitLogs(state)) {
      hits++;
      assert.match(line, /\(лоб[,)]/, "попадание в лоб: " + line);
      assert.doesNotMatch(line, /пробитие брони/, "РПГ-7 не пробивает лоб Т-72Б: " + line);
    }
  }
  assert.ok(hits > 0, "были попадания РПГ по танку");
  const tk = state.units.find((u) => u.id === "rf_tank");
  const h = resolveVehicleHullHeading(tk, { knownThreatsBySide: { rf: [{ id: "c", position: at(0, 0) }] } });
  assert.equal(h.source, "known_threat");
  assert.ok(near(h.headingDeg, 180), "курс на юг, получено " + h.headingDeg);
});

test("the same tank moving east takes a side hit from the RPG team to the south", () => {
  // Расчёт РПГ стоит южнее точки, где танк останавливается по встречному контакту, — стрелок строго к югу.
  const state = makeState([
    tank("zsu_tank", "zsu", 0, 150),
    rpg("rf_rpg", "rf", 300, 0),
  ], 12);
  const tk = state.units.find((u) => u.id === "zsu_tank");
  const rr = setUnitRoute(state, "zsu_tank", [at(3000, 250)], { maneuverMode: "contact" });
  assert.equal(rr.ok, true, JSON.stringify(rr));
  state.units.find((u) => u.id === "rf_rpg").fireTargetId = "zsu_tank";
  let hits = 0;
  for (let t = 0; t < 3; t++) {
    resolveTurn(state);
    assert.ok(tk.movedThisTurn || tk.lastMoveHeadingDeg !== undefined, "танк двигался");
    for (const line of vehicleHitLogs(state)) {
      hits++;
      assert.match(line, /\(борт[,)]/, "попадание в борт: " + line);
    }
  }
  assert.ok(near(tk.lastMoveHeadingDeg, 90), "направление последнего движения — восток: " + tk.lastMoveHeadingDeg);
  assert.ok(hits > 0, "были попадания РПГ по движущемуся танку");
});

test("heading priority 1: explicit headingDeg, then facingDeg, over route, sector and threats", () => {
  const u = { ...tank("t", "rf", 0, 0), headingDeg: 45, facingDeg: 10, sectorBearingDeg: 300, route: { points: [at(0, 0), at(500, 0)] } };
  const ctx = { knownThreatsBySide: { rf: [{ id: "c", position: at(0, -300) }] } };
  assert.deepEqual(resolveVehicleHullHeading(u, ctx), { headingDeg: 45, source: "explicit_heading" });
  delete u.headingDeg;
  assert.deepEqual(resolveVehicleHullHeading(u, ctx), { headingDeg: 10, source: "explicit_facing" });
});

test("heading priority 2: current route, then last movement direction, over sector and threats", () => {
  const ctx = { knownThreatsBySide: { rf: [{ id: "c", position: at(0, -300) }] } };
  const routed = { ...tank("t", "rf", 0, 0), sectorBearingDeg: 300, route: { points: [at(0, 0), at(500, 0)] } };
  const r = resolveVehicleHullHeading(routed, ctx);
  assert.equal(r.source, "route");
  assert.ok(near(r.headingDeg, 90), "маршрут на восток: " + r.headingDeg);
  const moved = { ...tank("t", "rf", 0, 0), sectorBearingDeg: 300, lastMoveHeadingDeg: 90 };
  assert.deepEqual(resolveVehicleHullHeading(moved, ctx), { headingDeg: 90, source: "last_move" });
  const movedBearing = { ...tank("t", "rf", 0, 0), bearingDeg: 270, lastMove: { movedM: 120 } };
  assert.deepEqual(resolveVehicleHullHeading(movedBearing, ctx), { headingDeg: 270, source: "last_move" });
});

test("heading priority 3: assigned sector/front with resolveSquadFrontDeg priority, over known threat", () => {
  const ctx = { knownThreatsBySide: { rf: [{ id: "c", position: at(0, -300) }] } };
  const a = { ...tank("t", "rf", 0, 0), sectorBearingDeg: 300, observationSector: { bearingDeg: 20 } };
  assert.deepEqual(resolveVehicleHullHeading(a, ctx), { headingDeg: 300, source: "sector" });
  const b = { ...tank("t", "rf", 0, 0), observationSector: { bearingDeg: 20 }, sector: { bearingDeg: 45 } };
  assert.deepEqual(resolveVehicleHullHeading(b, ctx), { headingDeg: 20, source: "sector" });
  const c = { ...tank("t", "rf", 0, 0), bearingDeg: 135 };
  assert.deepEqual(resolveVehicleHullHeading(c, ctx), { headingDeg: 135, source: "sector" });
});

test("heading priority 4: stationary vehicle faces nearest known threat; unknown actual enemies are ignored", () => {
  const u = tank("t", "rf", 0, 0);
  const ctx = { knownThreatsBySide: { rf: [{ id: "far", position: at(900, 0) }, { id: "near", position: at(0, -200) }] } };
  const h = resolveVehicleHullHeading(u, ctx);
  assert.equal(h.source, "known_threat");
  assert.ok(near(h.headingDeg, 180), "ближайшая известная угроза на юге: " + h.headingDeg);
  // Actual-противник рядом, но не в Known: не учитывается.
  const withActual = { ...ctx, units: [{ id: "x", side: "zsu", position: at(100, 0) }] };
  assert.deepEqual(resolveVehicleHullHeading(u, withActual), h);
});

test("heading priority 5: side default only when nothing is known", () => {
  assert.deepEqual(resolveVehicleHullHeading(tank("t", "rf", 0, 0), {}), { headingDeg: 270, source: "side_default" });
  assert.deepEqual(resolveVehicleHullHeading(tank("t", "zsu", 0, 0), { knownThreatsBySide: { zsu: [] } }), { headingDeg: 90, source: "side_default" });
});

test("direct squad volley records hull heading and source on vehicle shots", () => {
  const shooter = rpg("r", "zsu", 0, 0);
  const target = tank("t", "rf", 0, 200);
  const ctx = { seed: 3, knownThreatsBySide: { rf: [{ id: "c", position: at(0, 0) }] } };
  const res = resolveSquadVolley(shooter, target, ctx);
  const vs = res.shots.filter((s) => s.aspect);
  assert.ok(vs.length > 0);
  for (const s of vs) {
    assert.equal(s.targetHeadingSource, "known_threat");
    assert.ok(near(s.targetHeadingDeg, 180));
    assert.equal(s.aspect, "front");
  }
});
