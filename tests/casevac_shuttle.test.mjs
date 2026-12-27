// Автономный тест физической челночной механики CASEVAC (MEDMODEL).
// Запуск: node tests/casevac_shuttle.test.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { suite, test, assert, assertEqual, summarize } from "./harness.mjs";
import * as C from "../src/casevac_shuttle.js";
import { createRng } from "../src/rng.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function soldier(id, severity, gh = 0) {
  return {
    id,
    goldenHourElapsedMin: gh,
    combatCapable: false,
    statuses: { woundLevel: severity, wounds: [{ id: id + "_w1", severity }], casualtyStatus: "wounded_" + severity },
  };
}

function scenario({ litter = 2, amb = 4, mobility = "wheeled", armor = 0, soldiers = [], pickup = { x: 2000, y: 0 }, speed = null } = {}) {
  const sp = C.createStabilizationPoint({ id: "stab1", side: "blue", name: "Стабпункт «Север»", pos: { x: 0, y: 0 }, capacity: 30 });
  const v = C.createMedevacVehicle({ id: "med1", side: "blue", pos: { x: 0, y: 0 }, homeStabPointId: "stab1",
    litterCapacity: litter, ambulatoryCapacity: amb, mobilityClass: mobility, armorLevel: armor, maxSpeedKmh: speed ?? undefined });
  const unit = { id: "sq1", side: "blue", soldiers };
  const state = C.createCasevacShuttleState({ stabPoints: [sp], vehicles: [v], units: [unit] });
  return { state, unit, sp, v };
}

function runTurns(state, n, opts = {}) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(C.stepCasevacShuttleTurn(state, { rng: opts.rng ?? createRng(opts.seed ?? 7), ...opts }));
  return out;
}

function stagesSeen(state, n, opts = {}) {
  const seen = [state.vehicles[0].stage];
  for (let i = 0; i < n; i++) {
    C.stepCasevacShuttleTurn(state, { rng: createRng(opts.seed ?? 7), ...opts });
    const st = state.vehicles[0].stage;
    if (seen[seen.length - 1] !== st) seen.push(st);
  }
  return seen;
}

function turnsUntilDelivered(opts, maxTurns = 200) {
  const { state } = scenario({ soldiers: [soldier("a", "severe", 0)], ...opts.scenario });
  C.requestCasevac(state, { unitId: "sq1", soldierIds: ["a"], pickupPos: { x: 3000, y: 0 }, requestedTurn: 0 });
  for (let t = 1; t <= maxTurns; t++) {
    C.stepCasevacShuttleTurn(state, { rng: createRng(3), weather: opts.weather ?? null, terrain: opts.terrain ?? null });
    if (state.delivered.length) return t;
  }
  return Infinity;
}

function run() {
  suite("Заявка CASEVAC — не мгновенная эвакуация");
  test("заявка ставит в очередь, не стабилизирует и не эвакуирует; ЗЧ тикает в очереди и в пути", () => {
    const s1 = soldier("a", "severe", 10);
    const { state } = scenario({ soldiers: [s1], speed: 12 });
    const res = C.requestCasevac(state, { unitId: "sq1", soldierIds: ["a"], pickupPos: { x: 4000, y: 0 }, requestedTurn: 0 });
    assert(res.ok, "заявка принята");
    assertEqual(state.queue.length, 1);
    assert(!s1.evacuated, "не эвакуирован заявкой");
    assert(!s1.stabilizedAtStab, "не стабилизирован заявкой");
    assertEqual(s1.statuses.casualtyStatus, "wounded_severe");
    assertEqual(s1.goldenHourElapsedMin, 10);
    const gh = [s1.goldenHourElapsedMin];
    let sawTransit = false;
    for (let t = 0; t < 6; t++) {
      C.stepCasevacShuttleTurn(state, { rng: createRng(1), turnMinutes: 5 });
      gh.push(s1.goldenHourElapsedMin);
      if (["en_route_to_pickup", "loading", "en_route_to_stab"].includes(state.vehicles[0].stage)) sawTransit = true;
      assert(!s1.evacuated, "пока не выгружен — не эвакуирован, ход " + t);
    }
    assert(sawTransit, "машина была в пути");
    for (let i = 1; i < gh.length; i++) assertEqual(gh[i] - gh[i - 1], 5, "ЗЧ +5 мин за ход");
    assertEqual(state.delivered.length, 0);
  });

  suite("Приоритет очереди");
  test("severe → moderate → light, затем больший ЗЧ, затем FIFO", () => {
    const soldiers = [
      soldier("l1", "light", 50), soldier("m1", "moderate", 5), soldier("s_low", "severe", 10),
      soldier("s_high", "severe", 40), soldier("m2", "moderate", 5), soldier("m3", "moderate", 20),
    ];
    const { state } = scenario({ soldiers });
    for (const s of soldiers) C.requestCasevac(state, { unitId: "sq1", soldierIds: [s.id], pickupPos: { x: 1000, y: 0 } });
    const order = C.getCasevacQueue(state).map((q) => q.casualties[0].soldierId);
    assertEqual(JSON.stringify(order), JSON.stringify(["s_high", "s_low", "m3", "m1", "m2", "l1"]), "порядок " + order.join(","));
  });
  test("групповая заявка ранжируется по самому тяжёлому раненому; явный приоритет — тай-брейк", () => {
    const soldiers = [soldier("g1", "light", 0), soldier("g2", "severe", 0), soldier("x1", "moderate", 7), soldier("x2", "moderate", 7)];
    const { state } = scenario({ soldiers });
    C.requestCasevac(state, { unitId: "sq1", soldierIds: ["x1"], pickupPos: { x: 500, y: 0 }, priority: 1 });
    C.requestCasevac(state, { unitId: "sq1", soldierIds: ["x2"], pickupPos: { x: 500, y: 0 }, priority: 5 });
    C.requestCasevac(state, { unitId: "sq1", soldierIds: ["g1", "g2"], pickupPos: { x: 500, y: 0 } });
    const order = C.getCasevacQueue(state).map((q) => q.requestId);
    assertEqual(state.queue[0].casualties.length, 2, "группа с тяжёлым первая");
    assertEqual(state.queue[1].casualties[0].soldierId, "x2");
    assertEqual(state.queue[2].casualties[0].soldierId, "x1");
    assertEqual(order.length, 3);
  });
  test("повторная заявка на того же бойца отклоняется", () => {
    const { state } = scenario({ soldiers: [soldier("a", "light")] });
    assert(C.requestCasevac(state, { unitId: "sq1", soldierIds: ["a"], pickupPos: { x: 1, y: 0 } }).ok);
    const r = C.requestCasevac(state, { unitId: "sq1", soldierIds: ["a"], pickupPos: { x: 1, y: 0 } });
    assert(!r.ok);
    assertEqual(state.queue.length, 1);
  });

  suite("Полный физический цикл");
  test("idle → en_route_to_pickup → loading → en_route_to_stab → unloading → idle; доставка на стабпункт", () => {
    const s1 = soldier("a", "severe", 5);
    const s2 = soldier("b", "light", 5);
    const { state } = scenario({ soldiers: [s1, s2], speed: 30 });
    C.requestCasevac(state, { unitId: "sq1", soldierIds: ["a", "b"], pickupPos: { x: 2500, y: 0 } });
    const seen = stagesSeen(state, 40, { turnMinutes: 2 });
    const idx = (st) => seen.indexOf(st);
    for (const st of ["idle_at_stab", "en_route_to_pickup", "loading", "en_route_to_stab", "unloading"]) assert(idx(st) >= 0, "стадия " + st + " в " + seen.join(">"));
    assert(idx("en_route_to_pickup") < idx("loading") && idx("loading") < idx("en_route_to_stab") && idx("en_route_to_stab") < idx("unloading"), seen.join(">"));
    assertEqual(seen[seen.length - 1], "idle_at_stab");
    assertEqual(state.delivered.length, 2);
    for (const s of [s1, s2]) {
      assertEqual(s.evacuated, true);
      assertEqual(s.stabilizedAtStab, true);
      assertEqual(s.combatCapable, false, "без полного исцеления");
      assert(s.statuses.casualtyStatus !== "healthy", "не здоров");
      assertEqual(s.statuses.woundLevel === "none", false);
    }
    assertEqual(state.stabPoints[0].admitted.length, 2);
    const ghAtDelivery = s1.goldenHourElapsedMin;
    runTurns(state, 3);
    assertEqual(s1.goldenHourElapsedMin, ghAtDelivery, "после доставки ЗЧ больше не тикает");
    const texts = state.events.map((e) => e.text).join("\n");
    for (const frag of ["Заявка CASEVAC", "Выезд медмашины", "Прибытие к точке погрузки", "Погрузка завершена", "Движение на стабпункт", "Доставлен на стабпункт", "стабилизирован на стабпункте"]) {
      assert(texts.includes(frag), "журнал содержит: " + frag);
    }
    assert(/[А-Яа-я]/.test(texts));
  });
  test("машина физически перемещается по маршруту", () => {
    const { state } = scenario({ soldiers: [soldier("a", "moderate")], speed: 12 });
    C.requestCasevac(state, { unitId: "sq1", soldierIds: ["a"], pickupPos: { x: 5000, y: 0 } });
    C.stepCasevacShuttleTurn(state, { rng: createRng(1) });
    const x1 = state.vehicles[0].pos.x;
    assert(x1 > 0 && x1 < 5000, "промежуточная позиция " + x1);
    C.stepCasevacShuttleTurn(state, { rng: createRng(1) });
    assert(state.vehicles[0].pos.x > x1, "движется дальше");
  });

  suite("Вместимость и второй рейс");
  test("отделение больше вместимости: остаток в очереди, автоматический второй рейс", () => {
    const soldiers = [soldier("s1", "severe", 10), soldier("s2", "severe", 8), soldier("s3", "moderate", 6), soldier("l1", "light", 3), soldier("l2", "light", 2)];
    const { state } = scenario({ soldiers, litter: 1, amb: 1, speed: 40 });
    C.requestCasevac(state, { unitId: "sq1", soldierIds: soldiers.map((s) => s.id), pickupPos: { x: 1500, y: 0 } });
    let maxOnboard = 0;
    let sawRemainder = false;
    let secondSortieLogged = false;
    for (let t = 0; t < 80 && state.delivered.length < 5; t++) {
      const r = C.stepCasevacShuttleTurn(state, { rng: createRng(5), turnMinutes: 3 });
      const v = state.vehicles[0];
      maxOnboard = Math.max(maxOnboard, v.onboard.length + (v.stage === "loading" ? v.loadingPlan.length : 0));
      const litterOn = [...v.onboard, ...v.loadingPlan].filter((c) => c.severity !== "light").length;
      const ambOn = [...v.onboard, ...v.loadingPlan].filter((c) => c.severity === "light").length;
      assert(litterOn <= 1 && ambOn <= 1, "вместимость соблюдена");
      if (v.onboard.length && state.queue.some((q) => q.casualties.length)) sawRemainder = true;
      if (r.events.some((e) => e.type === "vehicle_auto_sortie")) secondSortieLogged = true;
    }
    assert(sawRemainder, "остаток оставался в очереди");
    assert(secondSortieLogged, "журнал: автоматический второй рейс");
    assertEqual(state.delivered.length, 5, "все доставлены");
    assert(state.vehicles[0].completedSorties >= 3, "несколько рейсов: " + state.vehicles[0].completedSorties);
    assertEqual(state.delivered[0].soldierId, "s1", "первым увезён самый тяжёлый с наибольшим ЗЧ");
    assert(maxOnboard <= 2);
  });

  suite("Грунт, распутица, погода и класс подвижности");
  test("распутица увеличивает время доставки; гусеничная быстрее колёсной в распутицу", () => {
    const dryW = turnsUntilDelivered({ weather: "dry" });
    const mudW = turnsUntilDelivered({ weather: "rasputitsa" });
    const rainW = turnsUntilDelivered({ weather: "rain" });
    assert(mudW > dryW, "распутица дольше: " + mudW + " vs " + dryW);
    assert(rainW > dryW, "дождь дольше: " + rainW + " vs " + dryW);
    const mudTracked = turnsUntilDelivered({ weather: "mud", scenario: { mobility: "tracked", speed: 40 } });
    const mudWheeled = turnsUntilDelivered({ weather: "mud", scenario: { mobility: "wheeled", speed: 40 } });
    assert(mudTracked < mudWheeled, "гусеничная в грязи быстрее: " + mudTracked + " vs " + mudWheeled);
    const terrainMud = turnsUntilDelivered({ terrain: { ground: "mud" } });
    assert(terrainMud > dryW, "terrain.ground=mud дольше");
  });
  test("скорость по MGRS учитывает грунт театра", () => {
    const sp = C.createStabilizationPoint({ id: "stab1", side: "blue", mgrs: "36UTB9503512244" });
    const v = C.createMedevacVehicle({ id: "m", side: "blue", mgrs: "36UTB9503512244", homeStabPointId: "stab1", mobilityClass: "wheeled" });
    const dry = C.effectiveVehicleSpeedKmh(v, { weather: "dry" });
    const mud = C.effectiveVehicleSpeedKmh(v, { weather: "mud" });
    assert(dry.kmh > mud.kmh, "MGRS: сухой быстрее распутицы " + dry.kmh + " / " + mud.kmh);
    assert(typeof sp.mgrs === "string" && sp.pos.mgrs, "стабпункт хранит MGRS");
  });

  suite("Огонь противника по маршруту");
  function fireRun(seed, armor, turns = 30) {
    const { state } = scenario({ soldiers: [soldier("a", "severe", 0)], armor, speed: 20 });
    C.requestCasevac(state, { unitId: "sq1", soldierIds: ["a"], pickupPos: { x: 3000, y: 0 } });
    const rng = createRng(seed);
    const zones = [{ id: "fz1", pos: { x: 1500, y: 0 }, radiusM: 1600, intensity: 1, side: "red" }];
    for (let t = 0; t < turns; t++) C.stepCasevacShuttleTurn(state, { rng, enemyFireZones: zones, turnMinutes: 3 });
    return state;
  }
  test("детерминированные исходы под огнём; броня снижает урон", () => {
    const a = fireRun(11, 0), b = fireRun(11, 0);
    assertEqual(JSON.stringify(a), JSON.stringify(b), "одинаковый seed — одинаковый исход");
    const types = new Set(a.events.map((e) => e.type));
    assert(types.has("vehicle_under_fire"), "есть событие под огнём");
    assert(types.has("vehicle_suppressed") || types.has("vehicle_damaged") || types.has("vehicle_immobilized") || types.has("vehicle_destroyed"), "есть подавление/повреждение");
    let dmgSoft = 0, dmgArm = 0, fired = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const soft = fireRun(seed, 0), arm = fireRun(seed, 4);
      dmgSoft += 100 - soft.vehicles[0].hp;
      dmgArm += 100 - arm.vehicles[0].hp;
      if (soft.events.some((e) => e.type === "vehicle_under_fire")) fired++;
    }
    assert(fired > 0);
    assert(dmgSoft > dmgArm, "броня снижает суммарный урон: " + dmgSoft.toFixed(1) + " vs " + dmgArm.toFixed(1));
    const ru = a.events.filter((e) => /fire|suppress|damag|immobil|destroy/.test(e.type));
    assert(ru.every((e) => /[А-Яа-я]/.test(e.text)), "журнал огня по-русски");
  });
  test("зона огня своей стороны или вне маршрута не действует", () => {
    const { state } = scenario({ soldiers: [soldier("a", "severe")], speed: 20 });
    C.requestCasevac(state, { unitId: "sq1", soldierIds: ["a"], pickupPos: { x: 3000, y: 0 } });
    const zones = [
      { id: "friendly", pos: { x: 1500, y: 0 }, radiusM: 5000, intensity: 1, side: "blue" },
      { id: "far", pos: { x: 1500, y: 20000 }, radiusM: 500, intensity: 1, side: "red" },
    ];
    for (let t = 0; t < 30; t++) C.stepCasevacShuttleTurn(state, { rng: createRng(2), enemyFireZones: zones });
    assertEqual(state.vehicles[0].hp, 100);
    assert(!state.events.some((e) => e.type === "vehicle_under_fire"));
  });

  suite("Детерминизм и сериализация");
  test("одинаковый seed — одинаковый итог; JSON round-trip посреди рейса", () => {
    function build() {
      const soldiers = [soldier("s1", "severe", 10), soldier("s2", "moderate", 8), soldier("l1", "light", 3)];
      const { state } = scenario({ soldiers, litter: 1, amb: 1, speed: 25 });
      C.requestCasevac(state, { unitId: "sq1", soldierIds: soldiers.map((s) => s.id), pickupPos: { x: 2200, y: 300 } });
      return state;
    }
    const zones = [{ id: "fz", pos: { x: 1100, y: 150 }, radiusM: 900, intensity: 0.6, side: "red" }];
    const A = build(), B = build();
    const rngA = createRng(99), rngB = createRng(99);
    for (let t = 0; t < 4; t++) {
      C.stepCasevacShuttleTurn(A, { rng: rngA, enemyFireZones: zones });
      C.stepCasevacShuttleTurn(B, { rng: rngB, enemyFireZones: zones });
    }
    const restored = JSON.parse(JSON.stringify(A));
    assertEqual(JSON.stringify(restored), JSON.stringify(A), "round-trip");
    const snapA = rngA.getState();
    const rngR = createRng(1);
    rngR.setState(snapA);
    for (let t = 0; t < 60; t++) {
      C.stepCasevacShuttleTurn(A, { rng: rngA, enemyFireZones: zones });
      C.stepCasevacShuttleTurn(B, { rng: rngB, enemyFireZones: zones });
      C.stepCasevacShuttleTurn(restored, { rng: rngR, enemyFireZones: zones });
    }
    assertEqual(JSON.stringify(A), JSON.stringify(B));
    assertEqual(JSON.stringify(restored), JSON.stringify(A), "продолжение после round-trip с тем же состоянием ГПСЧ идентично");
    assert(A.delivered.length === 3, "все доставлены к концу прогона");
    // restored продолжается со своим rng — сравним без огня отдельно
    const C1 = build(), C2 = build();
    for (let t = 0; t < 3; t++) { C.stepCasevacShuttleTurn(C1, { rng: createRng(1) }); C.stepCasevacShuttleTurn(C2, { rng: createRng(1) }); }
    const R = JSON.parse(JSON.stringify(C1));
    for (let t = 0; t < 60; t++) { C.stepCasevacShuttleTurn(C1, { rng: createRng(1) }); C.stepCasevacShuttleTurn(R, { rng: createRng(1) }); }
    assertEqual(JSON.stringify(C1), JSON.stringify(R), "продолжение после round-trip идентично");
  });
  test("интеграция с таймлайном TCCC: ухудшение/гибель возможны до доставки, доставка без исцеления", () => {
    const s = soldier("a", "severe", 0);
    s.tccc = { version: 1, casualty: { id: "a", minute: 0, wounds: [{ id: "a_w1", severity: "severe", location: "leg", bleedingControlled: false }],
      bloodLoss: 0.3, shock: 0.2, alive: true, diedAtMin: null, deathCause: null, evacuated: false, evacuatedAtMin: null, evacOutcome: null,
      ifakUsesRemaining: 1, partialAssist: {}, aidEvents: [] }, casevac: null };
    const s0tccc = JSON.parse(JSON.stringify(s.tccc));
    const { state } = scenario({ soldiers: [s], speed: 10 });
    C.requestCasevac(state, { unitId: "sq1", soldierIds: ["a"], pickupPos: { x: 3000, y: 0 } });
    C.stepCasevacShuttleTurn(state, { rng: createRng(4) });
    assert(s.tccc.casualty.minute >= 5, "минута таймлайна растёт");
    assert(s.tccc.casualty.bloodLoss >= 0.3, "кровопотеря не уменьшается");
    for (let t = 0; t < 60 && !state.delivered.length; t++) C.stepCasevacShuttleTurn(state, { rng: createRng(4) });
    // Без помощи тяжёлый может погибнуть в пути — это допустимый исход; доставка проверяется быстрой машиной ниже.
    assert(state.delivered.length + state.lost.length === 1, "раненый либо доставлен, либо погиб в ожидании");
    assertEqual(s.combatCapable, false);
    assert(s.statuses.casualtyStatus !== "healthy");
    if (state.delivered.length) assertEqual(s.evacuated, true);
    else assertEqual(state.lost[0].reason, "died_waiting");

    const fast = soldier("f", "severe", 0);
    fast.tccc = JSON.parse(JSON.stringify(s0tccc));
    const sp2 = C.createStabilizationPoint({ id: "stab1", side: "blue", pos: { x: 0, y: 0 } });
    const v2 = C.createMedevacVehicle({ id: "med1", side: "blue", pos: { x: 0, y: 0 }, homeStabPointId: "stab1", maxSpeedKmh: 60 });
    const st2 = C.createCasevacShuttleState({ stabPoints: [sp2], vehicles: [v2], units: [{ id: "sq1", side: "blue", soldiers: [fast] }] });
    C.requestCasevac(st2, { unitId: "sq1", soldierIds: ["f"], pickupPos: { x: 1500, y: 0 } });
    for (let t = 0; t < 40 && !st2.delivered.length && !st2.lost.length; t++) C.stepCasevacShuttleTurn(st2, { rng: createRng(4) });
    assertEqual(st2.delivered.length, 1, "быстрая машина доставляет тяжёлого");
    assertEqual(fast.evacuated, true);
    // исход выживания при эвакуации разыгрывается таймлайном TCCC; в любом случае исцеления нет
    assert(["stabilized_at_stab", "evacuated_died"].includes(st2.delivered[0].status));
    assertEqual(fast.stabilizedAtStab, st2.delivered[0].survived);
    assertEqual(st2.delivered[0].healed, false);
    assertEqual(fast.combatCapable, false);
    assertEqual(fast.statuses.woundLevel, "severe", "тяжесть сохраняется — без исцеления");
    assert(fast.statuses.casualtyStatus !== "healthy");
    assertEqual(fast.tccc.casualty.evacuated, true);
  });

  suite("Гигиена");
  test("0 недетерминированного ГПСЧ, 0 запрещённой аббревиатуры, без DOM", () => {
    const needle = ["Math", "random("].join(".");
    const forbidden = ["Б", "Р", "О"].join("");
    for (const f of ["src/casevac_shuttle.js", "tests/casevac_shuttle.test.mjs"]) {
      const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
      assert(!txt.includes(needle), f + ": недетерминированный ГПСЧ");
      assert(!txt.includes(forbidden), f + ": запрещённая аббревиатура");
    }
    const src = fs.readFileSync(path.join(ROOT, "src/casevac_shuttle.js"), "utf8");
    assert(!/\bdocument\b|\bwindow\b/.test(src), "без DOM");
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
