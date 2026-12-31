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
    tank("rf_tank", "rf", 0, 50, { doctrine: { roe: "weapons_hold" } }),
    { ...rpg("zsu_rpg", "zsu", 0, 0), soldiers: [1, 2].map((i) => ({ ...rpgTeam("zsu_rpg")[0], id: "zsu_rpg_s" + i })) },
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
  const rr = setUnitRoute(state, "zsu_tank", [at(3000, 150)], { maneuverMode: "contact" });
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

test("moving vehicle keeps its route bearing over sector and known threat", () => {
  const ctx = { knownThreatsBySide: { rf: [{ id: "c", position: at(0, -300) }] } };
  const routed = { ...tank("t", "rf", 0, 0), sectorBearingDeg: 0, lastMoveHeadingDeg: 270, route: { points: [at(0, 0), at(500, 0)] } };
  const r = resolveVehicleHullHeading(routed, ctx);
  assert.equal(r.source, "route");
  assert.ok(near(r.headingDeg, 90), "маршрут на восток: " + r.headingDeg);
  delete routed.sectorBearingDeg;
  assert.deepEqual(resolveVehicleHullHeading(routed, ctx), r);
  routed.headingDeg = 0;
  assert.deepEqual(resolveVehicleHullHeading(routed, ctx), { headingDeg: 0, source: "explicit_heading" });
});

test("stopped vehicle that previously moved east faces a detected threat to the south", () => {
  const state = makeState([tank("zsu_tank", "zsu", 0, 150)], 12);
  const tk = state.units[0];
  const rr = setUnitRoute(state, tk.id, [at(200, 150)], { maneuverMode: "contact" });
  assert.equal(rr.ok, true, JSON.stringify(rr));
  resolveTurn(state);
  assert.ok(!tk.route, "маршрут завершён");
  assert.ok(near(tk.lastMoveHeadingDeg, 90), "ранее двигался на восток: " + tk.lastMoveHeadingDeg);
  assert.deepEqual(resolveVehicleHullHeading(tk, {}), { headingDeg: tk.lastMoveHeadingDeg, source: "last_move" });

  const south = offsetMeters(tk.position, 0, -150);
  state.units.push({ ...rpg("rf_rpg", "rf", 0, 0), position: { lat: south.lat, lon: south.lon }, detectedEnemyIds: [] });
  resolveTurn(state);
  const known = Object.values(state.intel?.contacts?.zsu ?? {})
    .filter((c) => c && !c.expired && (c.level === "detected" || c.level === "identified"));
  assert.ok(known.some((c) => c.targetId === "rf_rpg"), "ЗСУ обнаружила расчёт РПГ");
  const ctx = { knownThreatsBySide: { zsu: known.map((c) => ({ id: c.contactId, position: c.estimatedPosition })) } };
  const h = resolveVehicleHullHeading(tk, ctx);
  assert.equal(h.source, "known_threat");
  assert.ok(near(h.headingDeg, 180), "после остановки лицом на юг: " + h.headingDeg);

  const movedBearing = { ...tank("t", "rf", 0, 0), bearingDeg: 90, movedThisTurn: true, lastMove: { movedM: 120 } };
  const within = { knownThreatsBySide: { rf: [{ id: "c", position: at(300, 0) }] } };
  const northEast = { knownThreatsBySide: { rf: [{ id: "c", position: at(300 * Math.sin(Math.PI / 3), 300 * Math.cos(Math.PI / 3)) }] } };
  assert.ok(near(resolveVehicleHullHeading(movedBearing, within).headingDeg, 90));
  const hb = resolveVehicleHullHeading(movedBearing, northEast);
  assert.equal(hb.source, "known_threat");
  assert.ok(near(hb.headingDeg, 60), "направление прошлого движения не считается сектором: " + hb.headingDeg);
});

test("explicit heading still wins for a stopped vehicle over sector, threat and last movement", () => {
  const ctx = { knownThreatsBySide: { rf: [{ id: "c", position: at(0, -300) }] } };
  const u = { ...tank("t", "rf", 0, 0), headingDeg: 45, sectorBearingDeg: 0, lastMoveHeadingDeg: 90, bearingDeg: 90 };
  assert.deepEqual(resolveVehicleHullHeading(u, ctx), { headingDeg: 45, source: "explicit_heading" });
  delete u.headingDeg;
  u.facingDeg = 10;
  assert.deepEqual(resolveVehicleHullHeading(u, ctx), { headingDeg: 10, source: "explicit_facing" });
});

test("sector north with a threat 30 degrees off: faces the sector", () => {
  const u = { ...tank("t", "rf", 0, 0), sectorBearingDeg: 0, observationSector: { bearingDeg: 20 }, lastMoveHeadingDeg: 90, bearingDeg: 90 };
  const threatAt = (deg) => ({ knownThreatsBySide: { rf: [{ id: "c", position: at(300 * Math.sin(deg * Math.PI / 180), 300 * Math.cos(deg * Math.PI / 180)) }] } });
  assert.deepEqual(resolveVehicleHullHeading(u, threatAt(30)), { headingDeg: 0, source: "sector_within_tolerance" });
  assert.deepEqual(resolveVehicleHullHeading(u, threatAt(-30)), { headingDeg: 0, source: "sector_within_tolerance" });
  const outside = resolveVehicleHullHeading(u, threatAt(75));
  assert.equal(outside.source, "known_threat_outside_sector");
  assert.ok(near(outside.headingDeg, 75));
});

test("sector north with the threat to the south: faces the threat", () => {
  const ctx = { knownThreatsBySide: { rf: [{ id: "c", position: at(0, -300) }] } };
  const u = { ...tank("t", "rf", 0, 0), sectorBearingDeg: 0, lastMoveHeadingDeg: 90, bearingDeg: 90 };
  const h = resolveVehicleHullHeading(u, ctx);
  assert.equal(h.source, "known_threat_outside_sector");
  assert.ok(near(h.headingDeg, 180), "лицом к угрозе на юге: " + h.headingDeg);
});

test("without known threats, stationary vehicle uses assigned sector, then last movement", () => {
  const ctx = {};
  const a = { ...tank("t", "rf", 0, 0), sectorBearingDeg: 300, observationSector: { bearingDeg: 20 }, lastMoveHeadingDeg: 90 };
  assert.deepEqual(resolveVehicleHullHeading(a, ctx), { headingDeg: 300, source: "sector" });
  const b = { ...tank("t", "rf", 0, 0), observationSector: { bearingDeg: 20 }, sector: { bearingDeg: 45 } };
  assert.deepEqual(resolveVehicleHullHeading(b, ctx), { headingDeg: 20, source: "sector" });
  const c = { ...tank("t", "rf", 0, 0), bearingDeg: 135 };
  assert.deepEqual(resolveVehicleHullHeading(c, ctx), { headingDeg: 135, source: "sector" });
  const d = { ...tank("t", "rf", 0, 0), lastMoveHeadingDeg: 90, bearingDeg: 90 };
  assert.deepEqual(resolveVehicleHullHeading(d, ctx), { headingDeg: 90, source: "last_move" });
  const e = { ...tank("t", "rf", 0, 0), bearingDeg: 270, lastMove: { movedM: 120 } };
  assert.deepEqual(resolveVehicleHullHeading(e, ctx), { headingDeg: 270, source: "last_move" });
});

test("heading priority: stationary vehicle without sector faces nearest known threat; unknown actual enemies are ignored", () => {
  const u = tank("t", "rf", 0, 0);
  const ctx = { knownThreatsBySide: { rf: [{ id: "far", position: at(900, 0) }, { id: "near", position: at(0, -200) }] } };
  const h = resolveVehicleHullHeading(u, ctx);
  assert.equal(h.source, "known_threat");
  assert.ok(near(h.headingDeg, 180), "ближайшая известная угроза на юге: " + h.headingDeg);
  // Actual-противник рядом, но не в Known: не учитывается.
  const withActual = { ...ctx, units: [{ id: "x", side: "zsu", position: at(100, 0) }] };
  assert.deepEqual(resolveVehicleHullHeading(u, withActual), h);
});

test("heading fallback 5: side default only when nothing is known", () => {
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
