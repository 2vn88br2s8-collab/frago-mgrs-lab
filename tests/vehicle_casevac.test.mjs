// Автономный тест этапов эвакуации экипажей и пассажиров подбитых машин (MEDMODEL).
// Запуск: node tests/vehicle_casevac.test.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { suite, test, assert, assertEqual, summarize } from "./harness.mjs";
import * as VC from "../src/vehicle_casevac.js";
import { advanceUnitTcccForTurn } from "../src/tccc_turn_bridge.js";
import { classifyVehicleState } from "../src/vehicle_recovery.js";
import { CASEVAC_SHUTTLE_DEFAULTS } from "../src/casevac_shuttle.js";
import { createRng } from "../src/rng.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function soldier(id, billetId, severity, extra = {}) {
  const s = {
    id, billetId, alive: true, mounted: true, dismounted: false, inVehicle: true,
    combatCapable: severity ? false : true,
    statuses: severity
      ? { woundLevel: severity, wounds: [{ id: id + "_w1", severity }], casualtyStatus: "wounded_" + severity }
      : { woundLevel: "none", wounds: [], casualtyStatus: "healthy" },
    ...extra,
  };
  return s;
}

function bmp(id, side, pos, soldiers, flags = {}) {
  return { id, name: id, side, position: pos, vehicle: { type: "bmp2", category: "ifv" }, soldiers, ...flags };
}

function evacCarrier(id, unitId, side, role, extra = {}) {
  return { id, unitId, side, kind: "company_vehicle", detached: role !== null, detachRole: role,
    litterCapacity: CASEVAC_SHUTTLE_DEFAULTS.litterCapacity, ambulatoryCapacity: CASEVAC_SHUTTLE_DEFAULTS.ambulatoryCapacity, ...extra };
}

/** Сценарий в локальных метрах: подбитая БМП в (0, 3000), медпост роты (0, 2000), медпункт батальона (0, 0). */
function world({ soldiers, flags = { vehicleLost: true }, carriers = [], side = "zsu" } = {}) {
  const crew = soldiers ?? [
    soldier("drv", "driver_mechanic", "severe"),
    soldier("gun", "gunner_operator", null),
    soldier("cmd", "vehicle_commander_bmp", "moderate", { alive: false, statuses: { woundLevel: "moderate", wounds: [{ id: "cmd_w1", severity: "moderate" }], casualtyStatus: "dead", consciousness: "dead" } }),
    soldier("p1", "rifleman", "light"),
    soldier("p2", "rifleman", null, { mounted: false, dismounted: true, inVehicle: false, statuses: { woundLevel: "severe", wounds: [{ id: "p2_w1", severity: "severe" }], casualtyStatus: "wounded_severe" } }),
  ];
  const veh = bmp("bmp1", side, { x: 0, y: 3000 }, crew, flags);
  const ev = bmp("evac1", side, { x: 0, y: 0 }, [soldier("ed", "driver_mechanic", null)]);
  const state = {
    turn: 1,
    playerSide: "zsu",
    units: [veh, ev],
    logisticsBySide: { [side]: { side, carriers: carriers, nodes: [] } },
  };
  VC.ensureVehicleCasevacState(state);
  VC.setVehicleCasevacPoints(state, side, { company: { x: 0, y: 2000 }, battalion: { x: 0, y: 0 } });
  return { state, veh, ev };
}

function gh(s) {
  return s.tccc?.casualty?.minute ?? s.goldenHourElapsedMin ?? 0;
}

function rec(state, sid) {
  return state.vehicleCasevac.casualties.find((c) => c.soldierId === sid) ?? null;
}

function run() {
  suite("Сбор раненых экипажа и пассажиров");
  test("уничтоженная машина: раненые экипаж и пассажиры собраны, погибший — нет, нераненые спешены", () => {
    const { state, veh } = world();
    assertEqual(classifyVehicleState(veh), "destroyed");
    const r = VC.collectVehicleCasualties(state, veh, { turnNumber: 1 });
    assert(r.ok, r.reasonRu);
    const ids = r.collected.map((c) => c.soldierId).sort();
    assertEqual(JSON.stringify(ids), JSON.stringify(["drv", "p1"]), "собраны drv и p1");
    assertEqual(r.collected.find((c) => c.soldierId === "p1").role, "passenger");
    assertEqual(r.collected.find((c) => c.soldierId === "drv").role, "crew");
    assert(r.dead.some((d) => d.soldierId === "cmd"), "погибший учтён как погибший");
    assert(!rec(state, "cmd"), "погибший не в цепочке");
    assert(r.dismounted.some((d) => d.soldierId === "gun"), "нераненый экипаж спешен");
    assert(!rec(state, "gun"), "нераненый не эвакуируется");
    assert(!rec(state, "p2"), "спешенный до поражения пассажир не собирается");
    const d = veh.soldiers.find((s) => s.id === "drv");
    assertEqual(d.casevacShuttle.managed, true);
    assertEqual(d.casevacShuttle.source, "vehicle_casevac");
    assertEqual(rec(state, "drv").stage, "platoon");
    assert(VC.isInVehicleCasevac(state, "drv"));
    assert(!VC.isInVehicleCasevac(state, "gun"));
  });

  test("обездвиженная машина: экипаж и пассажиры собираются (состояние вычисляется само)", () => {
    const { state, veh } = world({ flags: { damageState: { components: { mobility: { status: "destroyed" } } } } });
    assertEqual(classifyVehicleState(veh), "immobilized");
    const r = VC.collectVehicleCasualties(state, veh, { turnNumber: 2 });
    assert(r.ok, r.reasonRu);
    assertEqual(r.vehicleState, "immobilized");
    assertEqual(r.collected.length, 2);
  });

  test("исправная машина: отказ с причиной", () => {
    const { state, veh } = world({ flags: {} });
    const r = VC.collectVehicleCasualties(state, veh, { turnNumber: 1 });
    assertEqual(r.ok, false);
    assert(typeof r.reasonRu === "string" && r.reasonRu.length > 0);
    assertEqual(state.vehicleCasevac.casualties.length, 0);
  });

  test("идемпотентность: повторный сбор не дублирует записи", () => {
    const { state, veh } = world();
    VC.collectVehicleCasualties(state, veh, { turnNumber: 1 });
    const n = state.vehicleCasevac.casualties.length;
    const r2 = VC.collectVehicleCasualties(state, veh, { turnNumber: 2 });
    assert(r2.ok);
    assertEqual(r2.collected.length, 0);
    assertEqual(r2.alreadyCollected.length, 2);
    assertEqual(state.vehicleCasevac.casualties.length, n);
  });

  suite("Три этапа эвакуации");
  test("выделенная машина evac: взвод → медпост роты → медпункт батальона, ЗЧ останавливается на медпункте батальона", () => {
    const { state, veh } = world({ carriers: [evacCarrier("evac1#0", "evac1", "zsu", "evac")] });
    VC.collectVehicleCasualties(state, veh, { turnNumber: 1 });
    const drv = veh.soldiers.find((s) => s.id === "drv");
    const stages = new Set();
    let deliveredTurn = null;
    for (let t = 1; t <= 60 && deliveredTurn === null; t++) {
      const out = VC.stepVehicleCasevacTurn(state, { turnMinutes: 5, turnNumber: t, rng: createRng(5) });
      const rc = rec(state, "drv");
      if (rc) stages.add(rc.stage);
      // Доставка на медпункт батальона завершает цепочку: выжил или погиб при эвакуации.
      const done = out.delivered.some((d) => d.soldierId === "drv")
        || state.vehicleCasevac.lost.some((d) => d.soldierId === "drv" && d.reason === "died_during_evacuation");
      if (done) deliveredTurn = t;
      for (const e of out.events) assert(typeof e.text === "string" && e.text.length > 0);
    }
    assert(deliveredTurn !== null, "drv доставлен на медпункт батальона");
    assert(stages.has("platoon") && stages.has("company"), "прошёл место сбора взвода и медпост роты: " + [...stages]);
    const dl = state.vehicleCasevac.delivered.find((d) => d.soldierId === "drv");
    if (dl) {
      assertEqual(dl.stage, "battalion");
      assertEqual(dl.healed, false);
      assertEqual(drv.evacuated, true);
    } else {
      assert(state.vehicleCasevac.lost.some((d) => d.soldierId === "drv" && d.reason === "died_during_evacuation"));
    }
    assertEqual(drv.combatCapable, false);
    const before = gh(drv);
    VC.stepVehicleCasevacTurn(state, { turnMinutes: 5, turnNumber: 61, rng: createRng(5) });
    assertEqual(gh(drv), before, "после доставки ЗЧ не тикает");
    assert(VC.isInVehicleCasevac(state, "drv"), "доставленный остаётся исключённым из экипажа");
  });

  test("роль both работает, роль supply игнорируется", () => {
    const a = world({ carriers: [evacCarrier("evac1#0", "evac1", "zsu", "both")] });
    VC.collectVehicleCasualties(a.state, a.veh, { turnNumber: 1 });
    let movedBoth = false;
    for (let t = 1; t <= 40; t++) {
      VC.stepVehicleCasevacTurn(a.state, { turnMinutes: 5, turnNumber: t, rng: createRng(1) });
      const rc = rec(a.state, "drv");
      if (!rc || rc.stage !== "platoon") { movedBoth = true; break; }
    }
    assert(movedBoth, "both перевозит");
    const b = world({ carriers: [evacCarrier("evac1#0", "evac1", "zsu", "supply")] });
    VC.collectVehicleCasualties(b.state, b.veh, { turnNumber: 1 });
    for (let t = 1; t <= 6; t++) VC.stepVehicleCasevacTurn(b.state, { turnMinutes: 5, turnNumber: t, rng: createRng(1) });
    assertEqual(rec(b.state, "drv").stage, "platoon", "supply не перевозит лежачего");
    assertEqual(rec(b.state, "drv").status, "waiting_platoon");
  });

  test("превышение вместимости: остаток уходит вторым рейсом", () => {
    const soldiers = [
      soldier("a", "driver_mechanic", "severe"),
      soldier("b", "gunner_operator", "severe"),
      soldier("c", "vehicle_commander_bmp", "moderate"),
      soldier("d", "rifleman", "moderate"),
    ];
    const { state, veh } = world({ soldiers, carriers: [evacCarrier("evac1#0", "evac1", "zsu", "evac", { litterCapacity: 2 })] });
    VC.collectVehicleCasualties(state, veh, { turnNumber: 1 });
    assertEqual(state.vehicleCasevac.casualties.length, 4);
    const leftPlatoonTurn = {};
    for (let t = 1; t <= 80; t++) {
      VC.stepVehicleCasevacTurn(state, { turnMinutes: 5, turnNumber: t, rng: createRng(2) });
      for (const s of ["a", "b", "c", "d"]) {
        const rc = rec(state, s);
        if (leftPlatoonTurn[s] === undefined && (!rc || rc.stage !== "platoon")) leftPlatoonTurn[s] = t;
      }
    }
    const first = Math.min(...Object.values(leftPlatoonTurn));
    const later = Object.values(leftPlatoonTurn).filter((t) => t > first + 1);
    assertEqual(Object.keys(leftPlatoonTurn).length, 4, "все четверо покинули место сбора");
    assert(later.length >= 2, "часть ушла вторым рейсом: " + JSON.stringify(leftPlatoonTurn));
    assert(state.vehicleCasevac.transports["evac1#0"].trips >= 3, "несколько рейсов");
  });

  test("приоритет: severe раньше moderate и light при нехватке мест", () => {
    const soldiers = [
      soldier("l1", "rifleman", "light"),
      soldier("m1", "gunner_operator", "moderate"),
      soldier("s1", "driver_mechanic", "severe"),
    ];
    const { state, veh } = world({ soldiers, carriers: [evacCarrier("evac1#0", "evac1", "zsu", "evac", { litterCapacity: 1, ambulatoryCapacity: 0 })] });
    VC.collectVehicleCasualties(state, veh, { turnNumber: 1 });
    let firstOut = null;
    for (let t = 1; t <= 40 && !firstOut; t++) {
      VC.stepVehicleCasevacTurn(state, { turnMinutes: 5, turnNumber: t, rng: createRng(2) });
      const out = ["l1", "m1", "s1"].filter((s) => { const rc = rec(state, s); return !rc || rc.stage !== "platoon"; });
      if (out.length) firstOut = out;
    }
    assertEqual(JSON.stringify(firstOut), JSON.stringify(["s1"]), "первым увезён тяжёлый");
  });

  test("нет эвакомашины: лежачие ждут, ЗЧ тикает ровно на turnMinutes; легкораненый идёт пешком к медпосту роты", () => {
    const { state, veh } = world();
    VC.collectVehicleCasualties(state, veh, { turnNumber: 1 });
    const drv = veh.soldiers.find((s) => s.id === "drv");
    const p1 = veh.soldiers.find((s) => s.id === "p1");
    const g0 = gh(drv);
    for (let t = 1; t <= 3; t++) VC.stepVehicleCasevacTurn(state, { turnMinutes: 5, turnNumber: t, rng: createRng(4) });
    assertEqual(gh(drv) - g0, 15, "ЗЧ +" + (gh(drv) - g0));
    assertEqual(rec(state, "drv").stage, "platoon");
    let reached = false;
    for (let t = 4; t <= 30 && !reached; t++) {
      VC.stepVehicleCasevacTurn(state, { turnMinutes: 5, turnNumber: t, rng: createRng(4) });
      reached = rec(state, "p1")?.stage === "company";
    }
    assert(reached, "легкораненый дошёл до медпоста роты пешком");
    assertEqual(rec(state, "p1").status, "waiting_company");
    assert(p1.alive !== false);
    assertEqual(rec(state, "drv").stage, "platoon", "тяжёлый без машины ждёт");
  });

  suite("TCCC");
  test("нет двойного тика с advanceUnitTcccForTurn", () => {
    const { state, veh } = world();
    VC.collectVehicleCasualties(state, veh, { turnNumber: 1 });
    const drv = veh.soldiers.find((s) => s.id === "drv");
    const g0 = gh(drv);
    VC.stepVehicleCasevacTurn(state, { turnMinutes: 5, turnNumber: 1, rng: createRng(9) });
    const res = advanceUnitTcccForTurn(veh, { turnMinutes: 5, turnNumber: 1, rng: createRng(9) });
    assert(res.skippedCasevacShuttle.includes("drv"), "мост пропускает бойца цепочки");
    assertEqual(gh(drv) - g0, 5, "за ход ЗЧ сдвинулся ровно на 5");
  });

  test("нет полного исцеления; возможна гибель по таймлайну", () => {
    const { state, veh } = world({ carriers: [evacCarrier("evac1#0", "evac1", "zsu", "evac")] });
    VC.collectVehicleCasualties(state, veh, { turnNumber: 1 });
    for (let t = 1; t <= 60; t++) VC.stepVehicleCasevacTurn(state, { turnMinutes: 5, turnNumber: t, rng: createRng(3) });
    for (const s of veh.soldiers.filter((x) => ["drv", "p1"].includes(x.id))) {
      assertEqual(s.combatCapable, false, s.id + " не боеспособен");
      assert(s.statuses.woundLevel !== "none", s.id + " остаётся раненым");
      assert(s.statuses.casualtyStatus !== "healthy");
    }
    const w = world({ soldiers: [soldier("z", "driver_mechanic", "severe", { goldenHourElapsedMin: 50 })] });
    VC.collectVehicleCasualties(w.state, w.veh, { turnNumber: 1 });
    let died = false;
    for (let t = 1; t <= 80 && !died; t++) {
      const out = VC.stepVehicleCasevacTurn(w.state, { turnMinutes: 5, turnNumber: t, rng: createRng(11) });
      died = out.kia.some((k) => k.soldierId === "z") || w.veh.soldiers[0].alive === false;
    }
    assert(died, "тяжёлый без помощи и эвакуации может погибнуть");
    assert(!rec(w.state, "z"), "погибший снят с цепочки");
  });

  suite("Детерминизм и сериализация");
  test("одинаковый seed даёт одинаковый результат; JSON round-trip сохраняет ход", () => {
    const runOnce = (seed) => {
      const { state, veh } = world({ carriers: [evacCarrier("evac1#0", "evac1", "zsu", "evac")] });
      VC.collectVehicleCasualties(state, veh, { turnNumber: 1 });
      const log = [];
      for (let t = 1; t <= 30; t++) log.push(VC.stepVehicleCasevacTurn(state, { turnMinutes: 5, turnNumber: t, rng: createRng(seed) }).logEntries);
      return JSON.stringify({ vc: state.vehicleCasevac, units: state.units, log });
    };
    assertEqual(runOnce(21), runOnce(21));
    const { state, veh } = world({ carriers: [evacCarrier("evac1#0", "evac1", "zsu", "evac")] });
    VC.collectVehicleCasualties(state, veh, { turnNumber: 1 });
    for (let t = 1; t <= 4; t++) VC.stepVehicleCasevacTurn(state, { turnMinutes: 5, turnNumber: t, rng: createRng(8) });
    const copy = JSON.parse(JSON.stringify(state));
    assertEqual(JSON.stringify(copy.vehicleCasevac), JSON.stringify(state.vehicleCasevac));
    const la = [], lb = [];
    for (let t = 5; t <= 30; t++) {
      la.push(VC.stepVehicleCasevacTurn(state, { turnMinutes: 5, turnNumber: t, rng: createRng(8) }).logEntries);
      lb.push(VC.stepVehicleCasevacTurn(copy, { turnMinutes: 5, turnNumber: t, rng: createRng(8) }).logEntries);
    }
    assertEqual(JSON.stringify(lb), JSON.stringify(la), "после round-trip журнал совпадает");
    assertEqual(JSON.stringify(copy.vehicleCasevac), JSON.stringify(state.vehicleCasevac));
  });

  suite("Интеграция с turn_engine");
  test("vehicleCasevacApi содержит три функции для registerVehicleCasevacApi", () => {
    const api = VC.vehicleCasevacApi;
    assert(api && typeof api === "object");
    for (const k of ["collectVehicleCasualties", "stepVehicleCasevacTurn", "isInVehicleCasevac"]) {
      assertEqual(typeof api[k], "function", k);
      assertEqual(api[k], VC[k], k + " — та же функция");
    }
  });

  test("уничтоженная машина после спешивания движком: пассажир с ранением vehicle_destroyed собран, погибший с deathCause учтён, ранее спешенный — нет", () => {
    const p = soldier("p1", "rifleman", "moderate", { mounted: false, dismounted: true, inVehicle: false });
    p.statuses.wounds[0].cause = "vehicle_destroyed";
    const dead = soldier("p3", "rifleman", "severe", { mounted: false, dismounted: true, inVehicle: false, alive: false, deathCause: "vehicle_destroyed" });
    dead.statuses.casualtyStatus = "dead";
    const early = soldier("p2", "rifleman", "severe", { mounted: false, dismounted: true, inVehicle: false });
    const drv = soldier("drv", "driver_mechanic", "severe", { mounted: false, dismounted: true, inVehicle: false });
    const veh = bmp("bmp1", "zsu", { x: 0, y: 3000 }, [drv, p, dead, early], { vehicleLost: true, vehicleOccupantsResolved: true });
    const state = { turn: 3, playerSide: "zsu", units: [veh] };
    const woundsBefore = JSON.stringify(veh.soldiers.map((x) => x.statuses.wounds.map((w) => w.id)));
    const r = VC.collectVehicleCasualties(state, veh, { turnNumber: 3, vehicleState: "destroyed" });
    assert(r.ok, r.reasonRu);
    const ids = r.collected.map((c) => c.soldierId).sort();
    assertEqual(JSON.stringify(ids), JSON.stringify(["drv", "p1"]), "собраны экипаж и пассажир из машины");
    assert(r.dead.some((d) => d.soldierId === "p3"), "погибший учтён");
    assert(!VC.isInVehicleCasevac(state, "p2"), "ранее спешенный не собран");
    assertEqual(JSON.stringify(veh.soldiers.map((x) => x.statuses.wounds.map((w) => w.id))), woundsBefore, "новые ранения не создаются");
    const out = VC.stepVehicleCasevacTurn(state, { turnMinutes: 5, turnNumber: 3, rng: createRng(1).fork("vehicle_casevac") });
    assert(Array.isArray(out.events));
  });

  suite("Видимость и гигиена");
  test("представление стороны не раскрывает другую сторону", () => {
    const { state, veh } = world({ carriers: [evacCarrier("evac1#0", "evac1", "zsu", "evac")] });
    VC.collectVehicleCasualties(state, veh, { turnNumber: 1 });
    const enemy = bmp("bmpE", "rf", { x: 5000, y: 5000 }, [soldier("e1", "driver_mechanic", "severe")], { vehicleLost: true });
    state.units.push(enemy);
    VC.collectVehicleCasualties(state, enemy, { turnNumber: 1 });
    VC.stepVehicleCasevacTurn(state, { turnMinutes: 5, turnNumber: 1, rng: createRng(1) });
    const own = JSON.stringify(VC.getVehicleCasevacView(state, "zsu"));
    assert(own.includes("drv"), "своя сторона видит своих");
    assert(!own.includes("e1") && !own.includes("bmpE"), "чужие раненые скрыты");
    const foe = JSON.stringify(VC.getVehicleCasevacView(state, "rf"));
    assert(foe.includes("e1"));
    assert(!foe.includes("drv") && !foe.includes("evac1"), "свои скрыты от противника");
  });

  test("0 недетерминированного ГПСЧ, 0 запрещённой аббревиатуры, без DOM, набор зарегистрирован", () => {
    const needle = ["Math", "random("].join(".");
    const forbidden = ["Б", "Р", "О"].join("");
    for (const f of ["src/vehicle_casevac.js", "tests/vehicle_casevac.test.mjs"]) {
      const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
      assert(!txt.includes(needle), f + ": недетерминированный ГПСЧ");
      assert(!txt.includes(forbidden), f + ": запрещённая аббревиатура");
    }
    const src = fs.readFileSync(path.join(ROOT, "src/vehicle_casevac.js"), "utf8");
    assert(!/\bdocument\b|\bwindow\b/.test(src), "без DOM");
    const runAll = fs.readFileSync(path.join(ROOT, "tests/run_all.mjs"), "utf8");
    assert(runAll.includes("./vehicle_casevac.test.mjs"), "набор зарегистрирован в run_all.mjs");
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
