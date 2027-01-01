// tests/casevac_engine.test.mjs — интеграция челночного CASEVAC в движок хода (MEDMODEL).
// Запуск: node tests/casevac_engine.test.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { suite, test, assert, assertEqual, summarize } from "./harness.mjs";
import * as TE from "../src/turn_engine.js";
import * as TB from "../src/tccc_turn_bridge.js";
import * as SH from "../src/save_history.js";
import { generatePlatoon, inflictWound } from "../src/soldier_model.js";
import { offsetMeters, distanceMeters, describePosition } from "../src/mgrs.js";
import { createRng } from "../src/rng.js";
import { assignLogisticsTask, generateLogisticsRequests, getLogisticsTasks } from "../src/logistics_task_queue.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ANCHOR = { lat: 50.6025, lon: 30.1895 };

function squad(side, anchor, seed, squadIds) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(anchor).mgrs, seed });
  return p.soldiers.filter((s) => squadIds.includes(s.squadId));
}

function isolatedUnits() {
  const far = offsetMeters(ANCHOR, 0, 6000);
  return [
    { id: "z1", name: "1-е отделение (ЗСУ)", side: "zsu", position: { ...ANCHOR }, soldiers: squad("zsu", ANCHOR, 11, ["hq", "sq1"]) },
    { id: "r1", name: "1-я группа (РФ)", side: "rf", position: { lat: far.lat, lon: far.lon }, soldiers: squad("rf", far, 12, ["sq2"]) },
  ];
}

function world(seed = 107, extra = {}) {
  return TE.createGameState({ seed, units: isolatedUnits(), turnDurationMin: 10, ...extra });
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
  st.logisticsBySide = {
    zsu: {
      side: "zsu",
      nodes: [{ id: "toe-medical-point", kind: "battalion_medical", side: "zsu", labelRu: "Медицинский пункт батальона",
        position: { ...pos }, hostUnitId: "toe-medical" }],
      carriers: [{ id: "toe-medical#0", unitId: "toe-medical", side: "zsu", kind: "battalion_medical",
        detached: true, detachRole: "evac", litterCapacity: 2, ambulatoryCapacity: 4,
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
function toeWorld(seed = 107, extra = {}) {
  return withToeCasevac(world(seed, extra));
}

function woundedOf(unit, n) {
  const list = unit.soldiers.filter((s) => !s.isPlatoonMedic).slice(0, n);
  for (const s of list) inflictWound(s, { severity: "moderate", location: "leg" });
  return list;
}

// requirement change 2027-01-01: no automatic logistics for player per user
// Игрок назначает размещённую штатную медмашину на ожидающую задачу эвакуации (в том числе на новый рейс для остатка).
function assignPlayerEvac(st) {
  const side = "zsu";
  const find = () => getLogisticsTasks(st, side).tasks.find((t) => t.kind === "evac_casualties" && t.status === "pending");
  let task = find();
  if (!task) {
    const open = getLogisticsTasks(st, side).tasks.some((t) => t.kind === "evac_casualties" && ["assigned", "en_route", "executing"].includes(t.status));
    if (open || !st.casevac.queue.some((q) => q.casualties.length > 0)) return;
    generateLogisticsRequests(st, side);
    task = find();
  }
  if (!task) throw new Error("нет ожидающей задачи evac_casualties");
  const r = assignLogisticsTask(st, side, task.id, st.casevac.vehicles[0].id);
  if (!r.ok) throw new Error("назначение эвакуации: " + r.reasonRu);
}

const gh = (s) => (typeof s.goldenHourElapsedMin === "number" ? s.goldenHourElapsedMin : s.tccc?.casualty?.minute ?? 0);

suite("Стабпункт и медмашина по умолчанию");
// requirement change 2027-01-01: no non-TOE units per user
test("createGameState не создаёт нештатный тыловой стабпункт и медмашину старшего начальника", () => {
  const st = world();
  assert(st.casevac && typeof st.casevac === "object", "world.casevac создан");
  assertEqual(st.casevac.stabPoints.length, 0);
  assertEqual(st.casevac.vehicles.length, 0);
  JSON.parse(JSON.stringify(TE.serializeGameState(st)));
});

// requirement change 2027-01-01: no non-TOE units per user
test("setCasevacStaging переставляет стабпункт и машину, проверяет координаты и не портит состояние при ошибке", () => {
  const st = toeWorld();
  const target = offsetMeters(ANCHOR, -800, -2200);
  const r = TE.setCasevacStaging(st, { stabilizationPoint: { pos: { lat: target.lat, lon: target.lon }, name: "Стабпункт «Запад»" } });
  assert(r.ok, "перестановка принята: " + r.reason);
  const sp = st.casevac.stabPoints[0];
  const v = st.casevac.vehicles[0];
  assert(distanceMeters(sp.pos, target) < 2, "стабпункт перенесён");
  assertEqual(sp.name, "Стабпункт «Запад»");
  assert(distanceMeters(v.pos, sp.pos) < 2, "ожидающая машина перенесена вместе со стабпунктом");
  assertEqual(v.mgrs, sp.mgrs);
  const byMgrs = TE.setCasevacStaging(st, { stabilizationPoint: { mgrs: describePosition(offsetMeters(ANCHOR, 300, -1800)).mgrs } });
  assert(byMgrs.ok, "перестановка по MGRS: " + byMgrs.reason);
  const before = JSON.stringify(st.casevac.stabPoints) + JSON.stringify(st.casevac.vehicles);
  for (const bad of [{ pos: { lat: Number.NaN, lon: 30 } }, { pos: { lat: "abc", lon: 30 } }, { mgrs: "НЕ КООРДИНАТА" }, { pos: { x: 5 } }, { pos: { lat: 120, lon: 30 } }]) {
    const rb = TE.setCasevacStaging(st, { stabilizationPoint: bad });
    assert(!rb.ok && typeof rb.reason === "string", "отклонены неверные координаты " + JSON.stringify(bad));
  }
  const rv = TE.setCasevacStaging(st, { medevacVehicle: { pos: { lat: Infinity, lon: 30 } } });
  assert(!rv.ok, "неверные координаты машины отклонены");
  assertEqual(JSON.stringify(st.casevac.stabPoints) + JSON.stringify(st.casevac.vehicles), before, "состояние не испорчено");
  const bounded = toeWorld(5, { scene: { bounds: { minLat: 50.5, maxLat: 50.7, minLon: 30.0, maxLon: 30.3 } } });
  const out = TE.setCasevacStaging(bounded, { stabilizationPoint: { pos: { lat: 49.0, lon: 30.1 } } });
  assert(!out.ok, "за пределами AO отклонено");
  const cap = TE.setCasevacStaging(st, { medevacVehicle: { litterCapacity: 3, mobilityClass: "tracked" } });
  assert(cap.ok, "параметры машины обновлены");
  assertEqual(st.casevac.vehicles[0].litterCapacity, 3);
  assertEqual(st.casevac.vehicles[0].mobilityClass, "tracked");
  st.planningPhase = false;
  const np = TE.setCasevacStaging(st, { stabilizationPoint: { pos: { lat: target.lat, lon: target.lon } } });
  assert(!np.ok && np.reason === "not_planning_phase", "вне планирования отклонено");
  assert(st.log.some((l) => /Планирование CASEVAC/.test(l.text)), "русская запись о размещении");
});

suite("Заявка CASEVAC");
// requirement change 2027-01-01: no non-TOE units per user
test("submitCasevacRequest ставит реальную заявку и не лечит/не эвакуирует/не телепортирует", () => {
  const st = toeWorld();
  const z1 = st.units[0];
  const [a, b] = woundedOf(z1, 2);
  const posBefore = JSON.stringify(a.position);
  const lvlBefore = a.statuses.woundLevel;
  const r = TE.submitCasevacRequest(st, { unitId: "z1", soldierIds: [a.id, b.id], priority: "urgent" });
  assert(r.ok, "заявка принята: " + r.reason);
  assert(r.request && r.request.requestId, "возвращена заявка");
  assertEqual(r.queueLength, 2);
  assertEqual(r.reason, null);
  assert(!a.evacuated && !b.evacuated, "не эвакуированы");
  assert(!a.stabilizedAtStab, "не стабилизированы");
  assertEqual(a.statuses.woundLevel, lvlBefore, "тяжесть не изменилась");
  assertEqual(JSON.stringify(a.position), posBefore, "позиция не изменилась");
  assertEqual(st.casevac.queue.length, 1);
  assert(st.casevac.queue[0].pickupPos && distanceMeters(st.casevac.queue[0].pickupPos, z1.position) < 2, "точка погрузки — позиция подразделения");
  assertEqual(st.casevac.vehicles[0].stage, "idle_at_stab", "машина ещё не выехала до хода");
  assert(st.log.some((l) => /Заявка CASEVAC/.test(l.text)), "русская запись о заявке в журнале");
  assert(st.events.some((e) => e.type === "casevac_requested"), "событие заявки в world.events");
  const dup = TE.submitCasevacRequest(st, { unitId: "z1", soldierIds: [a.id] });
  assert(!dup.ok, "повторная заявка отклонена");
  const nous = TE.submitCasevacRequest(st, { unitId: "нет", soldierIds: [a.id] });
  assert(!nous.ok && nous.reason === "unit_not_found");
  const healthy = z1.soldiers.find((s) => s !== a && s !== b && (s.statuses?.woundLevel ?? "none") === "none");
  if (healthy) {
    const rh = TE.submitCasevacRequest(st, { unitId: "z1", soldierIds: [healthy.id] });
    assert(!rh.ok, "здоровый боец не ставится в очередь эвакуации");
  }
});

suite("Челночный цикл через resolveTurn");
// requirement change 2027-01-01: no non-TOE units per user
// requirement change 2027-01-01: no automatic logistics for player per user
test("выезд → погрузка → доставка → автоматический второй рейс при превышении вместимости", () => {
  const st = toeWorld();
  const z1 = st.units[0];
  const ws = woundedOf(z1, 3);
  assert(TE.submitCasevacRequest(st, { unitId: "z1", soldierIds: ws.map((s) => s.id) }).ok);
  assignPlayerEvac(st);
  const stages = [st.casevac.vehicles[0].stage];
  const deliveredByTurn = [];
  for (let t = 0; t < 6; t++) {
    if (t > 0) assignPlayerEvac(st);
    TE.resolveTurn(st);
    const s = st.casevac.vehicles[0].stage;
    if (stages[stages.length - 1] !== s) stages.push(s);
    deliveredByTurn.push(st.casevac.delivered.length);
    for (const w of ws) assert(w.statuses.woundLevel !== "none", "нет полного исцеления");
  }
  const texts = st.log.map((l) => l.text).join("\n");
  assert(/Выезд медмашины/.test(texts), "выезд со стабпункта");
  assert(/Прибытие к точке погрузки/.test(texts), "прибытие и погрузка");
  assert(/Погрузка завершена/.test(texts));
  assert(/Доставлен на стабпункт/.test(texts), "доставка на стабпункт");
  // requirement change 2027-01-01: no automatic logistics for player per user
  assert(/Выезд медмашины по задаче: .* к точке погрузки за 1 ранеными/.test(texts), "второй рейс по назначению игрока");
  // requirement change 2027-01-01: no automatic logistics for player per user
  assert(st.events.filter((e) => e.type === "vehicle_dispatched").length === 2, "событие второго рейса в world.events");
  assertEqual(st.casevac.delivered.length, 3, "все трое доставлены");
  assert(deliveredByTurn[0] < 3, "за первый ход доставлены не все (вместимость лежачих 2)");
  const turns = new Set(st.casevac.delivered.map((d) => d.deliveredTurn));
  assert(turns.size >= 2, "доставка в два рейса: " + [...turns].join(","));
  for (const w of ws) {
    assert(w.evacuated === true, "доставленный помечен evacuated");
    assert(w.combatCapable === false, "остаётся небоеспособным");
  }
  assertEqual(st.casevac.vehicles[0].completedSorties, 2);
  assertEqual(st.casevac.vehicles[0].stage, "idle_at_stab");
  assert(Array.isArray(st.casevac.queue) && st.casevac.queue.length === 0);
  assert(st.casevac.stabPoints[0].admittedCount === 3);
});

// requirement change 2027-01-01: no non-TOE units per user
// requirement change 2027-01-01: no automatic logistics for player per user
test("наблюдаются стадии движения к точке погрузки, погрузки, движения на стабпункт и выгрузки", () => {
  const st = toeWorld(21);
  const z1 = st.units[0];
  const [a] = woundedOf(z1, 1);
  const far = offsetMeters(ANCHOR, 0, -4500);
  assert(TE.setCasevacStaging(st, { stabilizationPoint: { pos: { lat: far.lat, lon: far.lon } } }).ok);
  assert(TE.submitCasevacRequest(st, { unitId: "z1", soldierIds: [a.id] }).ok);
  assignPlayerEvac(st);
  const seen = new Set([st.casevac.vehicles[0].stage]);
  let evSeen = 0;
  const evStage = { vehicle_dispatched: "en_route_to_pickup", vehicle_auto_sortie: "en_route_to_pickup", vehicle_arrived_pickup: "loading",
    vehicle_en_route_to_stab: "en_route_to_stab", vehicle_arrived_stab: "unloading", unloading_completed: "idle_at_stab" };
  let moved = false;
  for (let t = 0; t < 30 && !st.casevac.delivered.length; t++) {
    TE.resolveTurn(st);
    const v = st.casevac.vehicles[0];
    seen.add(v.stage);
    // Стадии внутри хода восстанавливаются по событиям челнока (снимок в конце хода может их не застать).
    for (const e of st.casevac.events.slice(evSeen)) if (evStage[e.type]) seen.add(evStage[e.type]);
    evSeen = st.casevac.events.length;
    if (v.distanceTravelledM > 1000) moved = true;
    assert(!a.evacuated || st.casevac.delivered.length > 0, "эвакуация только после доставки");
  }
  for (const s of ["en_route_to_pickup", "loading", "en_route_to_stab", "unloading"]) assert(seen.has(s), "стадия " + s + " среди " + [...seen].join(","));
  assert(moved, "машина физически проехала маршрут (distanceTravelledM)");
  assertEqual(st.casevac.delivered.length, 1);
});

suite("Нет двойного тика TCCC");
// requirement change 2027-01-01: no non-TOE units per user
// requirement change 2027-01-01: no automatic logistics for player per user
test("управляемый челноком раненый: ровно turnMinutes за ход; неуправляемый тоже; после доставки ЗЧ стоит", () => {
  const st = toeWorld();
  const z1 = st.units[0];
  const [m1, m2, m3, free] = woundedOf(z1, 4);
  assert(TE.submitCasevacRequest(st, { unitId: "z1", soldierIds: [m1.id, m2.id, m3.id] }).ok);
  assignPlayerEvac(st);
  const managed = [m1, m2, m3];
  let prevM = managed.map(gh);
  let prevF = gh(free);
  const deliveredAt = new Map();
  for (let t = 1; t <= 6; t++) {
    if (t > 1) assignPlayerEvac(st);
    TE.resolveTurn(st);
    managed.forEach((s, i) => {
      const cur = gh(s);
      if (deliveredAt.has(s.id)) {
        assertEqual(cur, prevM[i], "после доставки на стабпункт ЗЧ не тикает, ход " + t + " " + s.id);
      } else {
        assertEqual(cur - prevM[i], 10, "управляемый челноком: +10 мин (не 20), ход " + t + " " + s.id + " " + prevM[i] + "→" + cur);
        if (s.evacuated) deliveredAt.set(s.id, t);
      }
      if (s.tccc?.casualty) assertEqual(s.tccc.casualty.minute, cur, "tccc.casualty.minute согласован");
    });
    assertEqual(gh(free) - prevF, 10, "неуправляемый раненый: +10 мин через мост, ход " + t);
    prevM = managed.map(gh);
    prevF = gh(free);
  }
  assertEqual(deliveredAt.size, 3, "все управляемые доставлены");
  assert(!free.evacuated);
});

test("мост пропускает бойцов по флагу soldier.casevacShuttle и по явному списку/состоянию челнока", () => {
  const mk = () => {
    const u = { id: "u1", side: "zsu", soldiers: squad("zsu", ANCHOR, 11, ["sq1"]).map((s) => ({ ...s })) };
    const [a, b] = u.soldiers.filter((s) => !s.isPlatoonMedic);
    inflictWound(a, { severity: "moderate", location: "leg" });
    inflictWound(b, { severity: "moderate", location: "leg" });
    return { u, a, b };
  };
  {
    const { u, a, b } = mk();
    a.casevacShuttle = { status: "queued", requestedTurn: 1 };
    TB.advanceUnitTcccForTurn(u, { turnMinutes: 10, rng: createRng(1), turnNumber: 1 });
    assertEqual(gh(a), 0, "по флагу casevacShuttle мост не тикает");
    assertEqual(gh(b), 10, "сосед тикает");
  }
  {
    const { u, a, b } = mk();
    TB.advanceUnitTcccForTurn(u, { turnMinutes: 10, rng: createRng(1), turnNumber: 1, skipSoldierIds: ["u1/" + a.id] });
    assertEqual(gh(a), 0, "по skipSoldierIds мост не тикает");
    assertEqual(gh(b), 10);
  }
  {
    const { u, a, b } = mk();
    const cs = { queue: [{ unitId: "u1", casualties: [{ soldierId: a.id }] }], vehicles: [] };
    TB.advanceUnitTcccForTurn(u, { turnMinutes: 10, rng: createRng(1), turnNumber: 1, casevacShuttle: cs });
    assertEqual(gh(a), 0, "по состоянию челнока мост не тикает");
    assertEqual(gh(b), 10);
  }
  {
    const { u, a, b } = mk();
    TB.advanceUnitTcccForTurn(u, { turnMinutes: 10, rng: createRng(1), turnNumber: 1 });
    assertEqual(gh(a), 10);
    assertEqual(gh(b), 10);
  }
});

suite("Детерминизм и сохранение");
test("одинаковый seed → одинаковые world.casevac, события и состояния бойцов", () => {
  const run = (seed) => {
    const st = world(seed);
    const z1 = st.units[0];
    const ws = woundedOf(z1, 3);
    TE.submitCasevacRequest(st, { unitId: "z1", soldierIds: ws.map((s) => s.id) });
    for (let i = 0; i < 5; i++) TE.resolveTurn(st);
    const snap = TE.serializeGameState(st);
    return JSON.stringify({ casevac: { ...snap.casevac, units: undefined }, events: snap.events, soldiers: snap.units.map((u) => u.soldiers), log: snap.log });
  };
  assertEqual(run(77), run(77), "детерминизм по seed");
});

// requirement change 2027-01-01: no non-TOE units per user
// requirement change 2027-01-01: no automatic logistics for player per user
test("сохранение/загрузка JSON: после round-trip челнок работает с актуальными бойцами мира", () => {
  const st = toeWorld(9);
  const z1 = st.units[0];
  const ws = woundedOf(z1, 3);
  TE.submitCasevacRequest(st, { unitId: "z1", soldierIds: ws.map((s) => s.id) });
  assignPlayerEvac(st);
  TE.resolveTurn(st);
  const loaded = JSON.parse(JSON.stringify(TE.serializeGameState(st)));
  loaded.rng = createRng(loaded.rng._seed ?? loaded.seed, loaded.rng._state, loaded.rng._calls);
  for (let i = 0; i < 4; i++) { assignPlayerEvac(st); assignPlayerEvac(loaded); TE.resolveTurn(st); TE.resolveTurn(loaded); }
  const ids = ws.map((s) => s.id);
  const got = ids.map((id) => { const s = loaded.units[0].soldiers.find((x) => x.id === id); return Boolean(s.evacuated); });
  assert(got.every(Boolean), "после загрузки доставка отмечается на бойцах мира: " + got.join(","));
  assertEqual(loaded.casevac.delivered.length, st.casevac.delivered.length);
  const store = SH.createHistoryStore(st, { seed: 9 });
  assert(store, "история сохранений создаётся");
});

suite("Гигиена");
test("0 Math.random и 0 запрещённой аббревиатуры", () => {
  const bad = ["Math", "random("].join(".");
  const abbr = ["Б", "Р", "О"].join("");
  for (const f of ["src/turn_engine.js", "src/tccc_turn_bridge.js", "tests/casevac_engine.test.mjs"]) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert(!src.includes(bad), f + " содержит недетерминированный вызов");
    assert(!src.includes(abbr), f + " содержит запрещённую аббревиатуру");
  }
});

const sum = summarize();
for (const r of sum.results) {
  console.log((r.ok ? "  PASS  " : "  FAIL  ") + r.name + (r.ok ? "" : "\n        " + r.error.split("\n").slice(0, 5).join("\n        ")));
}
console.log("casevac_engine: " + sum.passed + "/" + sum.total + " PASS");
if (sum.failed) process.exit(1);
