// Запасной путь эвакуации из машин, когда выделенных эвакомашин нет (MEDMODEL).
// Запуск: node tests/vehicle_casevac_fallback.test.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { suite, test, assert, assertEqual, summarize } from "./harness.mjs";
import * as VC from "../src/vehicle_casevac.js";
import * as CS from "../src/casevac_shuttle.js";
import * as TE from "../src/turn_engine.js";
import { advanceUnitTcccForTurn } from "../src/tccc_turn_bridge.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, describePosition } from "../src/mgrs.js";
import { createVehicleDamageState } from "../src/vehicle_damage_ballistics.js";
import { createRng } from "../src/rng.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ANCHOR = { lat: 50.6025, lon: 30.1895 };

function dead(s) {
  return !s || s.alive === false || s.dead === true || s.statuses?.casualtyStatus === "dead" || s.statuses?.consciousness === "dead";
}

function destroy(u) {
  const ds = createVehicleDamageState({ id: "btr", name: "БТР", hullHp: 0 });
  ds.destroyed = true;
  u.damageState = ds;
  u.vehicle = { name: "БТР", profileId: "btr80", category: "apc", damageState: ds, destroyed: true };
}

function engineState(seed, { carriers = null } = {}) {
  const far = offsetMeters(ANCHOR, 0, 6000);
  const sq = (side, anchor, sd) => generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(anchor).mgrs, seed: sd }).soldiers.filter((s) => s.squadId === "sq1");
  const st = TE.createGameState({
    seed,
    aiEnabled: false,
    units: [
      { id: "z1", name: "БТР-1", side: "zsu", position: { ...ANCHOR }, vehicleProfileId: "btr80", soldiers: sq("zsu", ANCHOR, 11) },
      { id: "z2", name: "БТР-2", side: "zsu", position: { ...offsetMeters(ANCHOR, 300, 0) }, vehicleProfileId: "btr80", soldiers: sq("zsu", ANCHOR, 13) },
      { id: "z3", name: "БТР-3", side: "zsu", position: { ...offsetMeters(ANCHOR, -300, -200) }, vehicleProfileId: "btr80", soldiers: sq("zsu", ANCHOR, 14) },
      { id: "r1", name: "r1", side: "rf", position: { lat: far.lat, lon: far.lon }, soldiers: sq("rf", far, 12) },
    ],
  });
  for (const u of st.units) u.holdFire = true;
  for (const u of st.units.filter((x) => x.side === "zsu" && x.id !== "z3")) {
    for (const s of u.soldiers) { s.mounted = true; s.dismounted = false; s.inVehicle = true; }
    destroy(u);
  }
  if (carriers) st.logisticsBySide = { zsu: { side: "zsu", carriers, nodes: [] } };
  return st;
}

function engineProbe(seed, { api = true, carriers = null } = {}) {
  TE.registerVehicleCasevacApi(api ? VC.vehicleCasevacApi : null);
  const st = engineState(seed, { carriers });
  for (let t = 0; t < 12; t++) TE.resolveTurn(st);
  TE.registerVehicleCasevacApi(null);
  const vc = st.vehicleCasevac ?? { lost: [], delivered: [], casualties: [], fallbackHanded: [] };
  const diedInChain = (vc.lost || []).filter((x) => x.reason === "died_in_chain").length;
  const zsu = st.units.filter((u) => u.side === "zsu").flatMap((u) => u.soldiers || []);
  return {
    diedInChain,
    chainDelivered: (vc.delivered || []).length,
    shuttleDelivered: (st.casevac?.delivered || []).length,
    handed: (vc.fallbackHanded || []).length,
    inChain: (vc.casualties || []).length,
    deadTotal: zsu.filter(dead).length,
    evacuated: zsu.filter((s) => s.evacuated === true).length,
  };
}

// requirement change 2027-01-01: no non-TOE units per user
function withToeCasevac(st) {
  const rear = offsetMeters(ANCHOR, 0, -1500);
  const pos = { lat: rear.lat, lon: rear.lon };
  st.units.push({
    id: "toe-medical", name: "Медицинский пункт батальона", side: "zsu", structureRole: "medical",
    position: { ...pos }, soldiers: [], holdFire: true,
    vehicle: { category: "ambulance", count: 1 },
  });
  // Запасной путь через челнок действует, когда машина не выделена в прямую трёхэтапную цепочку.
  // Штатная санитарная машина батальона явно размещается в челночном CASEVAC.
  st.logisticsBySide = {
    zsu: {
      side: "zsu",
      nodes: [{ id: "toe-medical-point", kind: "battalion_medical", side: "zsu", labelRu: "Медицинский пункт батальона",
        position: { ...pos }, hostUnitId: "toe-medical" }],
      carriers: [{ id: "toe-medical#0", unitId: "toe-medical", side: "zsu", kind: "battalion_medical",
        detached: false, detachRole: null, litterCapacity: 2, ambulatoryCapacity: 4,
        mobilityClass: "wheeled", maxSpeedKmh: 50, armorLevel: 1 }],
    },
  };
  const placed = TE.setCasevacStaging(st, {
    stabilizationPoint: { id: "toe-medical-point", pos: { ...pos } },
    medevacVehicle: { id: "toe-medical#0", pos: { ...pos }, homeStabPointId: "toe-medical-point" },
  });
  assert(placed.ok, "размещение штатных медсредств: " + placed.reason);
  return st;
}

const report = {};

function run() {
  suite("Движок: 12 ходов, уничтоженные БТР");
  test("без выделенных эвакомашин died_in_chain = 0 и не хуже базовой линии без модуля", () => {
    const seeds = [1, 2, 3, 4, 5, 6];
    const sum = (rows, k) => rows.reduce((n, r) => n + r[k], 0);
    const base = seeds.map((s) => engineProbe(s, { api: false }));
    const a = seeds.map((s) => engineProbe(s, { api: true }));
    const b = seeds.map((s) => engineProbe(s, { api: true, carriers: [{ id: "z3#0", unitId: "z3", side: "zsu", kind: "company_vehicle", detached: true, detachRole: "evac", litterCapacity: 2, ambulatoryCapacity: 4 }] }));
    report.baseline = { deadTotal: sum(base, "deadTotal"), shuttleDelivered: sum(base, "shuttleDelivered"), evacuated: sum(base, "evacuated") };
    report.noCarriers = { diedInChain: sum(a, "diedInChain"), chainDelivered: sum(a, "chainDelivered"), shuttleDelivered: sum(a, "shuttleDelivered"), handed: sum(a, "handed"), deadTotal: sum(a, "deadTotal"), evacuated: sum(a, "evacuated") };
    report.withCarrier = { diedInChain: sum(b, "diedInChain"), chainDelivered: sum(b, "chainDelivered"), shuttleDelivered: sum(b, "shuttleDelivered"), deadTotal: sum(b, "deadTotal"), evacuated: sum(b, "evacuated") };
    console.log("    probe " + JSON.stringify(report));
    assertEqual(report.noCarriers.diedInChain, 0, "без выделенных машин никто не гибнет в цепочке");
    assert(report.noCarriers.deadTotal <= report.baseline.deadTotal, "смертей не больше базовой линии: " + report.noCarriers.deadTotal + " vs " + report.baseline.deadTotal);
  });

  suite("Модуль: запасной путь");
  // requirement change 2027-01-01: no non-TOE units per user
  test("есть санитарная машина челнока: раненые передаются в заявку челнока, без managed", () => {
    const st = withToeCasevac(engineState(3));
    const u = st.units[0];
    for (const s of u.soldiers) { s.mounted = false; s.dismounted = true; s.inVehicle = false; }
    const wounded = u.soldiers.filter((s) => !dead(s)).slice(0, 2);
    for (const s of wounded) s.statuses = { ...(s.statuses || {}), woundLevel: "severe", wounds: [{ id: s.id + "_wv", severity: "severe", cause: "vehicle_destroyed" }], casualtyStatus: "wounded_incapacitated" };
    assert(st.casevac.vehicles.length > 0, "штатная санитарная машина есть");
    const r = VC.collectVehicleCasualties(st, u, { turnNumber: 1, vehicleState: "destroyed" });
    assert(r.ok, r.reasonRu);
    assert(r.collected.length >= 1, "раненые собраны");
    for (const c of r.collected) {
      assertEqual(c.route, "shuttle");
      const s = u.soldiers.find((x) => x.id === c.soldierId);
      assert(s.casevacShuttle && s.casevacShuttle.managed !== true, "не помечен managed");
      assertEqual(s.casevacShuttle.status, "queued");
    }
    const queued = st.casevac.queue.flatMap((q) => q.casualties.map((c) => c.soldierId));
    for (const c of r.collected) assert(queued.includes(c.soldierId), "в очереди челнока");
    assertEqual((st.vehicleCasevac.casualties || []).length, 0);
  });

  test("все выделенные эвакомашины заняты, есть санитарная машина челнока: новые раненые передаются в челнок", () => {
    const st = withToeCasevac(engineState(3, {
      carriers: [{ id: "z3#0", unitId: "z3", side: "zsu", kind: "company_vehicle", detached: true, detachRole: "evac", litterCapacity: 2, ambulatoryCapacity: 4 }],
    }));
    const vc = VC.ensureVehicleCasevacState(st);
    vc.transports["z3#0"] = {
      id: "z3#0", side: "zsu", unitId: "z3", detachRole: "evac", phase: "to_destination",
      pos: { x: 0, y: 0 }, onboard: ["busy_1"], trips: 1, distanceTravelledM: 100,
    };
    const u = st.units[0];
    const wounded = u.soldiers.find((x) => !dead(x));
    wounded.statuses = { ...(wounded.statuses || {}), woundLevel: "severe", wounds: [{ id: wounded.id + "_wv", severity: "severe", cause: "vehicle_destroyed" }], casualtyStatus: "wounded_incapacitated" };
    const r = VC.collectVehicleCasualties(st, u, { turnNumber: 1, vehicleState: "destroyed" });
    assert(r.ok, r.reasonRu);
    const c = r.collected.find((x) => x.soldierId === wounded.id);
    assert(c, "раненый собран");
    assertEqual(c.route, "shuttle", "передан в челнок при занятой выделенной машине");
  });

  test("нет ни выделенных, ни санитарных машин: боец не берётся под управление", () => {
    const st = engineState(3);
    st.casevac.vehicles = [];
    const u = st.units[0];
    const s = u.soldiers.find((x) => !dead(x));
    s.statuses = { ...(s.statuses || {}), woundLevel: "severe", wounds: [{ id: s.id + "_wv", severity: "severe", cause: "vehicle_destroyed" }], casualtyStatus: "wounded_incapacitated" };
    const r = VC.collectVehicleCasualties(st, u, { turnNumber: 1, vehicleState: "destroyed" });
    const c = r.collected.find((x) => x.soldierId === s.id);
    assert(c, "раненый учтён");
    assertEqual(c.route, "unmanaged");
    assert(!s.casevacShuttle || s.casevacShuttle.managed !== true, "managed не выставлен");
    assert(!VC.isInVehicleCasevac(st, s.id));
    const g0 = s.tccc?.casualty?.minute ?? 0;
    VC.stepVehicleCasevacTurn(st, { turnMinutes: 5, turnNumber: 1, rng: createRng(1) });
    const res = advanceUnitTcccForTurn(u, { turnMinutes: 5, turnNumber: 1, rng: createRng(1) });
    assert(!res.skippedCasevacShuttle.includes(s.id), "мост ведёт бойца");
    assertEqual((s.tccc?.casualty?.minute ?? 0) - g0, 5);
  });

  test("пункты всех этапов записаны при сборе", () => {
    const st = engineState(3);
    const u = st.units[0];
    st.logisticsBySide = { zsu: { side: "zsu", carriers: [{ id: "z3#0", unitId: "z3", side: "zsu", detached: true, detachRole: "evac" }], nodes: [] } };
    const s = u.soldiers.find((x) => !dead(x));
    s.statuses = { ...(s.statuses || {}), woundLevel: "severe", wounds: [{ id: s.id + "_wv", severity: "severe", cause: "vehicle_destroyed" }], casualtyStatus: "wounded_incapacitated" };
    VC.collectVehicleCasualties(st, u, { turnNumber: 1, vehicleState: "destroyed" });
    const rc = st.vehicleCasevac.casualties.find((c) => c.soldierId === s.id);
    assert(rc, "в цепочке");
    assert(rc.points.platoon && rc.points.company && rc.points.battalion, "все пункты заданы: " + JSON.stringify(rc.points));
  });

  test("челночный CASEVAC не перехватывает бойца цепочки эвакуации из машин", () => {
    const sp = CS.createStabilizationPoint({ id: "stab1", side: "zsu", pos: { x: 0, y: 0 } });
    const v = CS.createMedevacVehicle({ id: "med1", side: "zsu", pos: { x: 0, y: 0 }, homeStabPointId: "stab1" });
    const claimed = { id: "a", statuses: { woundLevel: "severe", wounds: [{ id: "a_w1", severity: "severe" }] },
      casevacShuttle: { managed: true, status: "waiting_platoon", source: "vehicle_casevac" } };
    const free = { id: "b", statuses: { woundLevel: "severe", wounds: [{ id: "b_w1", severity: "severe" }] } };
    const unit = { id: "sq1", side: "zsu", soldiers: [claimed, free] };
    const state = CS.createCasevacShuttleState({ stabPoints: [sp], vehicles: [v], units: [unit] });
    const r = CS.requestCasevac(state, { unitId: "sq1", soldierIds: ["a", "b"], pickupPos: { x: 100, y: 0 } });
    assert(r.rejected.some((x) => x.soldierId === "a" && x.reason === "already_in_vehicle_casevac"), "заявленный отклонён");
    assertEqual(claimed.casevacShuttle.source, "vehicle_casevac");
    assertEqual(claimed.casevacShuttle.managed, true);
    assert(r.ok && r.request.casualties.some((c) => c.soldierId === "b"), "свободный принят");
  });

  suite("Таймлайн");
  test("гибель в цепочке совпадает с обычным мостом (частоты по seed)", () => {
    const mk = (sev, aid) => ({ id: "drv", billetId: "driver_mechanic", alive: true, mounted: true, dismounted: false, inVehicle: true,
      statuses: { woundLevel: sev, wounds: [{ id: "drv_w1", severity: sev, ...(aid ? { ifakApplied: true } : {}) }], casualtyStatus: "wounded_" + sev } });
    const scen = (seed, mode, sev, aid) => {
      const s = mk(sev, aid);
      const veh = { id: "bmp1", side: "zsu", position: { x: 0, y: 3000 }, vehicle: { type: "bmp2", category: "ifv" }, vehicleLost: true, soldiers: [s] };
      const state = { turn: 1, playerSide: "zsu", units: [veh], logisticsBySide: { zsu: { side: "zsu", carriers: [], nodes: [] } } };
      if (mode === "chain") VC.collectVehicleCasualties(state, veh, { turnNumber: 1 });
      for (let t = 1; t <= 12; t++) {
        if (mode === "chain") {
          // Помощь извне между ходами: IFAK на 2-м ходу.
          if (t === 3 && !aid) s.statuses.wounds[0].ifakApplied = true;
          VC.stepVehicleCasevacTurn(state, { turnMinutes: 5, turnNumber: t, rng: createRng(seed).fork("vehicle_casevac") });
        } else {
          if (t === 3 && !aid) s.statuses.wounds[0].ifakApplied = true;
          advanceUnitTcccForTurn(veh, { turnMinutes: 5, turnNumber: t, rng: createRng(seed) });
        }
      }
      return dead(s);
    };
    for (const [sev, aid] of [["severe", false], ["moderate", false], ["light", false], ["severe", true]]) {
      let db = 0, dc = 0;
      const N = 400;
      for (let seed = 1; seed <= N; seed++) { if (scen(seed, "bridge", sev, aid)) db++; if (scen(seed, "chain", sev, aid)) dc++; }
      console.log("    timeline " + sev + (aid ? "+ifak" : "") + ": bridge deaths " + db + "/" + N + ", chain deaths " + dc + "/" + N);
      assert(Math.abs(db - dc) <= Math.max(6, 0.1 * N), sev + ": частоты гибели расходятся " + db + " vs " + dc);
    }
  });

  suite("Гигиена");
  test("0 недетерминированного ГПСЧ, 0 запрещённой аббревиатуры, набор зарегистрирован", () => {
    const needle = ["Math", "random("].join(".");
    const forbidden = ["Б", "Р", "О"].join("");
    for (const f of ["src/vehicle_casevac.js", "src/casevac_shuttle.js", "tests/vehicle_casevac_fallback.test.mjs"]) {
      const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
      assert(!txt.includes(needle), f + ": недетерминированный ГПСЧ");
      assert(!txt.includes(forbidden), f + ": запрещённая аббревиатура");
    }
    assert(fs.readFileSync(path.join(ROOT, "tests/run_all.mjs"), "utf8").includes("./vehicle_casevac_fallback.test.mjs"));
  });
}

run();
const { results, passed, failed, total } = summarize();
let s = "";
for (const r of results) {
  if (r.suite !== s) { s = r.suite; console.log("\n[" + s + "]"); }
  console.log("  " + (r.ok ? "PASS" : "FAIL") + "  " + r.name);
  if (!r.ok) console.log(r.error.split("\n").slice(0, 8).map((l) => "        " + l).join("\n"));
}
console.log("\nИтого: " + passed + "/" + total + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);
