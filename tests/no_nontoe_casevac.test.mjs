// tests/no_nontoe_casevac.test.mjs — эвакуация только штатными средствами (TOE/ORBAT).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as TE from "../src/turn_engine.js";
import * as CS from "../src/casevac_shuttle.js";
import * as VC from "../src/vehicle_casevac.js";
import { advanceUnitTcccForTurn, isManagedByCasevacShuttle } from "../src/tccc_turn_bridge.js";
import { inflictWound, generatePlatoon } from "../src/soldier_model.js";
import { describePosition } from "../src/mgrs.js";
import { createRng } from "../src/rng.js";

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; console.log("PASS " + name); }
  catch (e) { failures.push(name); console.log("FAIL " + name + ": " + (e.stack || e)); }
}

function generatedSoldiers() {
  return generatePlatoon({ side: "zsu", templateId: "mechanized_platoon", anchorMgrs: describePosition({ lat: 50.6, lon: 30.19 }).mgrs, seed: 11 })
    .soldiers.slice(0, 2).map((s, i) => ({ ...s, id: "s" + (i + 1) }));
}

function world(toe = false) {
  const units = [
    { id: "z1", name: "1-е отделение", side: "zsu", position: { lat: 50.6, lon: 30.19 },
      soldiers: generatedSoldiers() },
    { id: "r1", name: "Противник", side: "rf", position: { lat: 50.65, lon: 30.25 }, soldiers: [{ id: "e1", alive: true }] },
  ];
  if (toe) {
    units.push(
      { id: "med1", name: "Медицинский пункт", side: "zsu", structureRole: "medical", position: { lat: 50.59, lon: 30.18 }, soldiers: [{ id: "m1", alive: true }] },
      { id: "carrier1", name: "Транспорт", side: "zsu", position: { lat: 50.591, lon: 30.181 }, vehicle: { category: "ambulance", count: 1 }, detached: true, detachRole: "evac", soldiers: [{ id: "c1", alive: true }] },
    );
  }
  const w = TE.createGameState({ seed: 21, units, aiEnabled: false });
  for (const s of w.units[0].soldiers) inflictWound(s, { severity: "moderate", location: "leg" });
  return w;
}

function legacy(w, moved = false) {
  const pos = { lat: 50.586, lon: 30.19 };
  const sp = CS.createStabilizationPoint({ id: "stab_rear_zsu", side: "zsu", pos });
  const v = CS.createMedevacVehicle({ id: "medevac_hq_zsu", side: "zsu", pos, homeStabPointId: sp.id });
  w.casevac.stabPoints.push(sp);
  w.casevac.vehicles.push(v);
  w.casevac.staging = { defaultPlacement: !moved, placedTurn: moved ? 1 : null };
  return w;
}

function loadJson(w) {
  const out = JSON.parse(JSON.stringify(TE.serializeGameState(w)));
  out.rng = createRng(out.rng._seed ?? out.seed, out.rng._state, out.rng._calls);
  return out;
}

test("новая партия начинается без стабпункта и медмашины", () => {
  for (const w of [world(), world(true)]) {
    assert.deepEqual(w.casevac.stabPoints, []);
    assert.deepEqual(w.casevac.vehicles, []);
    assert.deepEqual(TE.ensureCasevacState(w).stabPoints, []);
    w.casevac = null;
    const cv = TE.ensureCasevacState(w);
    assert.deepEqual(cv.stabPoints, []);
    assert.deepEqual(cv.vehicles, []);
  }
  const initial = TE.createGameState({ seed: 3 });
  assert.deepEqual(initial.casevac.stabPoints, []);
  assert.deepEqual(initial.casevac.vehicles, []);
});

test("заявка без штатных средств отклоняется и оставляет раненого в TCCC", () => {
  const w = world();
  const u = w.units[0], s = u.soldiers[0];
  inflictWound(s, { severity: "light", location: "arm" });
  const before = JSON.stringify(s);
  const r = TE.submitCasevacRequest(w, { unitId: "z1", soldierIds: ["s1"] });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "no_toe_casevac_assets");
  assert.match(r.reasonRu, /[А-Яа-яЁё]/);
  assert.equal(r.request, null);
  assert.equal(r.queueLength, 0);
  assert.equal(JSON.stringify(s), before);
  assert.equal(isManagedByCasevacShuttle(s), false);
  assert.ok(!s.evacuated);
  advanceUnitTcccForTurn(u, { turnMinutes: 5, rng: createRng(4), turnNumber: 1, casevacState: w.casevac });
  assert.equal(s.tccc.casualty.minute, 5);
});

test("размещение не создаёт средства из ничего; штатные можно разместить явно", () => {
  const w = world();
  for (const spec of [
    { stabilizationPoint: { pos: { lat: 50.59, lon: 30.18 } } },
    { medevacVehicle: { pos: { lat: 50.59, lon: 30.18 } } },
    { medevacVehicle: { id: "unknown", pos: { lat: 50.59, lon: 30.18 } } },
    { medevacVehicle: { id: "z1", pos: { lat: 50.59, lon: 30.18 } } },
  ]) {
    const r = TE.setCasevacStaging(w, spec);
    assert.equal(r.ok, false);
    assert.deepEqual(w.casevac.stabPoints, []);
    assert.deepEqual(w.casevac.vehicles, []);
  }
  const t = world(true);
  const bad = TE.setCasevacStaging(t, { stabilizationPoint: { id: "med1" }, medevacVehicle: { id: "unknown" } });
  assert.equal(bad.ok, false);
  assert.equal(t.casevac.stabPoints.length, 0, "ошибка не оставляет частичного размещения");

  const p = TE.setCasevacStaging(t, { stabilizationPoint: { id: "med1" } });
  assert.equal(p.ok, true, p.reason);
  assert.equal(TE.submitCasevacRequest(t, { unitId: "z1", soldierIds: ["s1"] }).ok, false, "одного пункта недостаточно");
  const v = TE.setCasevacStaging(t, { medevacVehicle: { id: "carrier1" } });
  assert.equal(v.ok, true, v.reason);
  assert.equal(t.casevac.stabPoints[0].sourceUnitId, "med1");
  assert.equal(t.casevac.vehicles[0].sourceUnitId, "carrier1");
  const req = TE.submitCasevacRequest(t, { unitId: "z1", soldierIds: ["s1"] });
  assert.equal(req.ok, true, req.reason);
  assert.ok(!t.units[0].soldiers[0].evacuated);
});

test("узлы и машины существующей сети тыла можно разместить по идентификатору", () => {
  const w = world(true);
  w.logisticsBySide = { zsu: {
    nodes: [{ id: "net-med", kind: "battalion_medical", side: "zsu", position: { lat: 50.59, lon: 30.18 }, hostUnitId: "med1" }],
    carriers: [{ id: "carrier1#0", unitId: "carrier1", side: "zsu", kind: "company_vehicle", detached: true, detachRole: "both" }],
  } };
  const r = TE.setCasevacStaging(w, { stabilizationPoint: { id: "net-med" }, medevacVehicle: { id: "carrier1#0" } });
  assert.equal(r.ok, true, r.reason);
  assert.equal(w.casevac.stabPoints[0].id, "net-med");
  assert.equal(w.casevac.vehicles[0].id, "carrier1#0");
});

for (const moved of [false, true]) {
  test(moved ? "старое сохранение с переставленным нештатным тылом очищается" : "старое сохранение с нештатным тылом очищается", () => {
    const w = legacy(world(), moved);
    const sp = w.casevac.stabPoints[0], v = w.casevac.vehicles[0];
    const first = CS.requestCasevac(w.casevac, { unitId: "z1", soldierIds: ["s1"], pickupPos: w.units[0].position, side: "zsu" });
    assert.equal(first.ok, true);
    const second = CS.requestCasevac(w.casevac, { unitId: "z1", soldierIds: ["s2"], pickupPos: w.units[0].position, side: "zsu" });
    assert.equal(second.ok, true);
    const q = w.casevac.queue.pop();
    q.status = "in_progress";
    q.assignedVehicleId = v.id;
    w.casevac.inProgress.push(q);
    v.onboard = q.casualties.map((c) => ({ ...c }));
    v.stage = "en_route_to_stab";
    w.units[0].soldiers[0].tccc = { ...(w.units[0].soldiers[0].tccc ?? {}), casevac: { status: "requested", shuttle: true } };

    // Запасной путь не использует нештатные средства даже до очистки.
    const out = loadJson(w);
    TE.ensureCasevacState(out);
    assert.equal(out.casevac.stabPoints.some((p) => p.id === sp.id), false);
    assert.equal(out.casevac.vehicles.some((x) => x.id === v.id), false);
    assert.deepEqual(out.casevac.queue, []);
    assert.deepEqual(out.casevac.inProgress, []);
    for (const s of out.units[0].soldiers) {
      assert.equal(isManagedByCasevacShuttle(s), false);
      assert.ok(!s.evacuated);
      assert.notEqual(s.tccc?.casevac?.status, "requested");
    }
    const r = TE.submitCasevacRequest(out, { unitId: "z1", soldierIds: ["s1"] });
    assert.equal(r.ok, false);
    assert.equal(r.reason, "no_toe_casevac_assets");
  });
}

test("очередной ход удаляет нештатный тыл из загруженного состояния", () => {
  const w = legacy(world());
  CS.requestCasevac(w.casevac, { unitId: "z1", soldierIds: ["s1"], pickupPos: w.units[0].position, side: "zsu" });
  const loaded = loadJson(w);
  for (const u of loaded.units) u.holdFire = true;
  TE.resolveTurn(loaded, { ai: false });
  assert.deepEqual(loaded.casevac.stabPoints, []);
  assert.deepEqual(loaded.casevac.vehicles, []);
  assert.deepEqual(loaded.casevac.delivered, []);
  const s = loaded.units[0].soldiers[0];
  assert.equal(isManagedByCasevacShuttle(s), false);
  assert.equal(s.tccc.casualty.minute, loaded.turnDurationMin);
});

test("эвакуация из уничтоженной машины не забирает раненого, если есть только старый нештатный тыл", () => {
  for (const make of [() => world(), () => legacy(world())]) {
    const w = make();
    const u = w.units[0];
    for (const s of u.soldiers) { s.mounted = true; s.dismounted = false; }
    VC.collectVehicleCasualties(w, u, { turnNumber: 1, vehicleState: "destroyed" });
    assert.equal(w.casevac.queue.length, 0);
    for (const s of u.soldiers) assert.equal(isManagedByCasevacShuttle(s), false);
  }
});

test("гигиена нового теста", () => {
  const src = readFileSync(new URL(import.meta.url), "utf8");
  assert.ok(!src.includes(["Math", "random("].join(".")));
  assert.ok(!src.includes(["Б", "Р", "О"].join("")));
});

console.log("no_nontoe_casevac: " + passed + "/" + (passed + failures.length) + " PASS");
if (failures.length) process.exit(1);
