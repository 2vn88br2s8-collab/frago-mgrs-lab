// tests/evac_task_queue.test.mjs — очередь задач evac_casualties (MEDMODEL).
// Запуск: node tests/evac_task_queue.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as TE from "../src/turn_engine.js";
import * as TQ from "../src/logistics_task_queue.js";
import * as VC from "../src/vehicle_casevac.js";
import { handleEvacCasualtiesTask, getCasualtiesAwaitingEvac } from "../src/evac_task_executor.js";
import { generatePlatoon, inflictWound } from "../src/soldier_model.js";
import { createVehicleDamageState } from "../src/vehicle_damage_ballistics.js";
import { offsetMeters, distanceMeters, describePosition } from "../src/mgrs.js";
import { createRng } from "../src/rng.js";

const ANCHOR = { lat: 50.6025, lon: 30.1895 };
const at = (e, n) => {
  const p = offsetMeters(ANCHOR, e, n);
  return { lat: p.lat, lon: p.lon };
};

function squad(side, anchor, seed, sq = "sq1") {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(anchor).mgrs, seed });
  return p.soldiers.filter((s) => s.squadId === sq);
}

const gh = (s) => (typeof s.goldenHourElapsedMin === "number" ? s.goldenHourElapsedMin : s.tccc?.casualty?.minute ?? 0);

function makeBattle({ seed = 41, turnDurationMin = 5, controllers = { zsu: "human", rf: "ai" } } = {}) {
  const zsuRear = at(0, -4800);
  const zsuCoPos = at(400, -900);
  const rfPos = at(0, 7000);
  const rfRear = at(0, 9600);
  const units = [
    {
      id: "zsu_mr1_pl1_sq1", name: "1-е отделение (ЗСУ)", side: "zsu", companyId: "zsu_mr1",
      position: { ...ANCHOR }, soldiers: squad("zsu", ANCHOR, seed + 1), holdFire: true,
    },
    {
      id: "zsu_mr1_pl1_sq2", name: "БТР роты (ЗСУ)", side: "zsu", companyId: "zsu_mr1",
      position: { ...zsuCoPos }, vehicleProfileId: "btr80",
      vehicle: { name: "БТР-80", profileId: "btr80", category: "apc" },
      soldiers: squad("zsu", zsuCoPos, seed + 2, "sq2"), holdFire: true,
    },
    {
      id: "zsu_bn_med_unit", name: "Медпункт батальона (ЗСУ)", side: "zsu", structureRole: "medical",
      position: { ...zsuRear }, vehicle: { name: "Санитарная машина", category: "ambulance", count: 1 },
      soldiers: [], holdFire: true,
    },
    {
      id: "rf_mr1_pl1_sq1", name: "1-е отделение (РФ)", side: "rf", companyId: "rf_mr1",
      position: { ...rfPos }, soldiers: squad("rf", rfPos, seed + 3), holdFire: true,
    },
    {
      id: "rf_bn_med_unit", name: "Медпункт батальона (РФ)", side: "rf", structureRole: "medical",
      position: { ...rfRear }, vehicle: { name: "Санитарный транспорт", category: "ambulance", count: 1 },
      soldiers: [], holdFire: true,
    },
  ];
  const st = TE.createGameState({ seed, units, turnDurationMin, aiEnabled: false, controllers, playerSide: "zsu" });
  st.logisticsBySide = {
    zsu: {
      side: "zsu",
      nodes: [
        { id: "zsu_bn_medical", kind: "battalion_medical", side: "zsu", labelRu: "Медпункт батальона ЗСУ", position: { ...zsuRear }, hostUnitId: "zsu_bn_med_unit" },
      ],
      carriers: [
        {
          id: "zsu_bn_med#0", unitId: "zsu_bn_med_unit", side: "zsu", kind: "battalion_medical",
          detached: false, detachRole: "evac", litterCapacity: 2, ambulatoryCapacity: 2,
          mobilityClass: "wheeled", maxSpeedKmh: 45, armorLevel: 1,
        },
        {
          id: "zsu_mr1_pl1_sq2#0", unitId: "zsu_mr1_pl1_sq2", side: "zsu", kind: "company_vehicle", companyId: "zsu_mr1",
          detached: true, detachRole: "evac", litterCapacity: 1, ambulatoryCapacity: 2,
          mobilityClass: "wheeled", maxSpeedKmh: 45, armorLevel: 2,
        },
      ],
      routes: [],
      reserves: [],
    },
    rf: {
      side: "rf",
      nodes: [
        { id: "rf_bn_medical", kind: "battalion_medical", side: "rf", labelRu: "Медпункт батальона РФ", position: { ...rfRear }, hostUnitId: "rf_bn_med_unit" },
      ],
      carriers: [
        {
          id: "rf_bn_med#0", unitId: "rf_bn_med_unit", side: "rf", kind: "battalion_medical",
          detached: true, detachRole: "evac", litterCapacity: 2, ambulatoryCapacity: 2,
          mobilityClass: "wheeled", maxSpeedKmh: 45, armorLevel: 1,
        },
      ],
      routes: [],
      reserves: [],
    },
  };
  return st;
}

const U = (st, id) => st.units.find((u) => u && u.id === id);

function woundSoldiers(unit, count, severity = "moderate") {
  const list = unit.soldiers.filter((s) => s && !s.isPlatoonMedic).slice(0, count);
  for (const s of list) inflictWound(s, { severity, location: "leg" });
  return list;
}

function runUntilDone(st, task, maxTurns = 30) {
  const seen = [task.status];
  for (let i = 0; i < maxTurns; i++) {
    TE.resolveTurn(st, { ai: false });
    if (seen[seen.length - 1] !== task.status) seen.push(task.status);
    if (task.status === "done" || task.status === "failed" || task.status === "cancelled") break;
  }
  return seen;
}

test("сторона игрока: раненый создаёт pending-задачу, без назначения ни одна машина не движется, ЗЧ тикает", () => {
  const st = makeBattle();
  const sq = U(st, "zsu_mr1_pl1_sq1");
  const [s1] = woundSoldiers(sq, 1, "moderate");
  const req = TE.submitCasevacRequest(st, { unitId: sq.id, soldierIds: [s1.id] });
  assert.equal(req.ok, true, req.reason);

  const tasks = TQ.getLogisticsTasks(st, "zsu").tasks;
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].kind, "evac_casualties");
  assert.equal(tasks[0].status, "pending");
  assert.equal(tasks[0].pointId, sq.id);
  assert.equal(tasks[0].assignedAssetId ?? null, null);

  const medStart = { ...U(st, "zsu_bn_med_unit").position };
  const coStart = { ...U(st, "zsu_mr1_pl1_sq2").position };
  for (let t = 1; t <= 3; t++) {
    TE.resolveTurn(st, { ai: false });
    assert.equal(gh(s1), t * st.turnDurationMin, "ЗЧ тикает ровно по turnDurationMin без двойного тика");
  }
  assert.equal(distanceMeters(U(st, "zsu_bn_med_unit").position, medStart), 0);
  assert.equal(distanceMeters(U(st, "zsu_mr1_pl1_sq2").position, coStart), 0);
  assert.equal(st.logisticsTasksBySide.zsu.tasks[0].status, "pending");
  assert.ok(!s1.evacuated);
});

test("назначение штатного санитарного транспорта: assigned -> en_route -> executing -> done, доставка и стоп ЗЧ", () => {
  const st = makeBattle();
  const sq = U(st, "zsu_mr1_pl1_sq1");
  const [s1] = woundSoldiers(sq, 1, "moderate");
  TE.submitCasevacRequest(st, { unitId: sq.id, soldierIds: [s1.id] });
  const task = st.logisticsTasksBySide.zsu.tasks[0];

  const asg = TQ.assignLogisticsTask(st, "zsu", task.id, "zsu_bn_med#0");
  assert.equal(asg.ok, true, asg.reasonRu);
  assert.equal(task.status, "assigned");

  const startPos = { ...U(st, "zsu_bn_med_unit").position };
  TE.resolveTurn(st, { ai: false });
  assert.equal(task.status, "en_route");
  assert.ok(distanceMeters(U(st, "zsu_bn_med_unit").position, startPos) > 50, "санитарная машина физически выдвинулась");

  const seen = runUntilDone(st, task, 30);
  assert.ok(seen.includes("executing"), "пройдена стадия executing: " + seen.join(" -> "));
  assert.equal(task.status, "done", task.reasonRu);
  assert.equal(task.assignedAssetId, "zsu_bn_med#0");
  assert.match(task.reasonRu, /[А-Яа-яЁё]/);
  assert.equal(s1.evacuated, true);
  assert.ok((s1.statuses?.woundLevel && s1.statuses.woundLevel !== "none") || (s1.wounds?.length ?? 0) > 0 || (s1.tccc?.casualty?.wounds?.length ?? 0) > 0, "инвариант: без полного исцеления");

  const ghAfterDelivery = gh(s1);
  TE.resolveTurn(st, { ai: false });
  assert.equal(gh(s1), ghAfterDelivery, "после доставки ЗЧ остановлен");
});

test("выделенная машина роты и переполнение вместимости: доставляет сколько влезло, done с остатком, новая заявка на остаток", () => {
  const st = makeBattle();
  const sq = U(st, "zsu_mr1_pl1_sq1");
  // Машина роты: litterCapacity = 1, раним двоих лежачих (moderate).
  const [s1, s2] = woundSoldiers(sq, 2, "moderate");
  TE.submitCasevacRequest(st, { unitId: sq.id, soldierIds: [s1.id, s2.id] });
  const task1 = st.logisticsTasksBySide.zsu.tasks[0];
  assert.equal(TQ.assignLogisticsTask(st, "zsu", task1.id, "zsu_mr1_pl1_sq2#0").ok, true);

  runUntilDone(st, task1, 30);
  assert.equal(task1.status, "done", task1.reasonRu);
  assert.match(task1.reasonRu, /следующего рейса: 1/);
  const deliveredCount = [s1, s2].filter((s) => s.evacuated === true).length;
  assert.equal(deliveredCount, 1);

  const awaiting = getCasualtiesAwaitingEvac(st, "zsu");
  assert.equal(awaiting.length, 1);
  assert.equal(awaiting[0].casualties, 1);

  const gen = TQ.generateLogisticsRequests(st, "zsu");
  assert.equal(gen.created.length, 1);
  assert.equal(gen.created[0].kind, "evac_casualties");
  assert.equal(gen.created[0].status, "pending");
});

test("уничтожение средства на маршруте -> failed с русским reasonRu и сохранением assignedAssetId", () => {
  const st = makeBattle();
  const sq = U(st, "zsu_mr1_pl1_sq1");
  const [s1] = woundSoldiers(sq, 1, "moderate");
  TE.submitCasevacRequest(st, { unitId: sq.id, soldierIds: [s1.id] });
  const task = st.logisticsTasksBySide.zsu.tasks[0];
  TQ.assignLogisticsTask(st, "zsu", task.id, "zsu_bn_med#0");
  TE.resolveTurn(st, { ai: false });
  assert.equal(task.status, "en_route");

  // Уничтожаем медмашину на маршруте.
  U(st, "zsu_bn_med_unit").vehicleLost = true;
  TE.resolveTurn(st, { ai: false });
  assert.equal(task.status, "failed");
  assert.equal(task.assignedAssetId, "zsu_bn_med#0");
  assert.match(task.reasonRu, /потеряно|выбыло/i);
  assert.ok(!s1.evacuated);
});

test("null assetUnit -> failed с русским reasonRu", () => {
  const st = makeBattle();
  const task = {
    id: "zsu_lt_9999", kind: "evac_casualties", pointId: "zsu_mr1_pl1_sq1",
    createdTurn: 0, status: "assigned", priority: "normal", order: 1,
    assignedAssetId: "missing_asset", reasonRu: "",
  };
  handleEvacCasualtiesTask(st, task, { turnNumber: 1, turnMinutes: 5, assetUnit: null });
  assert.equal(task.status, "failed");
  assert.equal(task.assignedAssetId, "missing_asset");
  assert.match(task.reasonRu, /[А-Яа-яЁё]/);
});

test("раненые погибли до погрузки -> failed (не cancelled)", () => {
  const st = makeBattle();
  const sq = U(st, "zsu_mr1_pl1_sq1");
  const [s1] = woundSoldiers(sq, 1, "severe");
  TE.submitCasevacRequest(st, { unitId: sq.id, soldierIds: [s1.id] });
  const task = st.logisticsTasksBySide.zsu.tasks[0];
  TQ.assignLogisticsTask(st, "zsu", task.id, "zsu_bn_med#0");
  TE.resolveTurn(st, { ai: false });
  assert.equal(task.status, "en_route");

  // Боец погибает до прибытия машины.
  s1.alive = false;
  s1.status = "dead";
  if (s1.statuses) s1.statuses.alive = false;
  if (s1.tccc?.casualty) s1.tccc.casualty.alive = false;
  for (const v of st.casevac.vehicles) v.loadingPlan = [];
  st.casevac.queue = [];

  TE.resolveTurn(st, { ai: false });
  assert.equal(task.status, "failed");
  assert.notEqual(task.status, "cancelled");
  assert.match(task.reasonRu, /[А-Яа-яЁё]/);
});

test("отсутствие штатного медпункта -> failed без создания нештатного пункта", () => {
  const st = makeBattle();
  st.logisticsBySide.zsu.nodes = [];
  U(st, "zsu_bn_med_unit").structureRole = "none";
  const sq = U(st, "zsu_mr1_pl1_sq1");
  woundSoldiers(sq, 1, "moderate");
  const task = {
    id: "zsu_lt_0050", kind: "evac_casualties", pointId: sq.id,
    createdTurn: 0, status: "assigned", priority: "normal", order: 1,
    assignedAssetId: "zsu_bn_med#0", reasonRu: "",
  };
  handleEvacCasualtiesTask(st, task, { turnNumber: 1, turnMinutes: 5, assetUnit: U(st, "zsu_bn_med_unit") });
  assert.equal(task.status, "failed");
  assert.match(task.reasonRu, /штатный медицинский пункт/i);
  assert.equal(st.casevac.stabPoints.length, 0);
});

test("задача evac_casualties за более приоритетной задачей на том же средстве ждёт и не делает двойной шаг позже", () => {
  const st = makeBattle({ turnDurationMin: 5 });
  const sq = U(st, "zsu_mr1_pl1_sq1");
  const [s1] = woundSoldiers(sq, 1, "moderate");
  TE.submitCasevacRequest(st, { unitId: sq.id, soldierIds: [s1.id] });
  const evacTask = st.logisticsTasksBySide.zsu.tasks[0];
  TQ.assignLogisticsTask(st, "zsu", evacTask.id, "zsu_mr1_pl1_sq2#0");

  // Ставим более приоритетную задачу снабжения (high) на ту же выделенную машину роты.
  const sq2 = U(st, "zsu_mr1_pl1_sq1");
  sq2.fuelLiters = 0;
  sq2.fuelCapacityLiters = 300;
  const highSupply = {
    id: "zsu_lt_0099", kind: "supply_fuel", targetUnitId: sq2.id,
    cargo: { fuelLiters: 40 }, createdTurn: 0, status: "assigned",
    priority: "high", order: 2, assignedAssetId: "zsu_mr1_pl1_sq2#0", reasonRu: "Топливо",
  };
  st.logisticsTasksBySide.zsu.tasks.push(highSupply);

  // Пока highSupply не завершена, evacTask остаётся assigned и не движется.
  TE.resolveTurn(st, { ai: false });
  assert.equal(evacTask.status, "assigned", "evac ждёт за high-задачей");
  assert.ok(highSupply.status === "en_route" || highSupply.status === "executing" || highSupply.status === "done");

  // Доводим highSupply до done.
  let guard = 0;
  while (highSupply.status !== "done" && guard++ < 25) {
    TE.resolveTurn(st, { ai: false });
    if (highSupply.status !== "done") assert.equal(evacTask.status, "assigned");
  }
  assert.equal(highSupply.status, "done");

  // Теперь на следующем ходе стартует evacTask и делает ровно один шаг (без двойного продвижения).
  const beforeDist = st.casevac.vehicles.find((v) => v.id === "zsu_mr1_pl1_sq2#0")?.distanceTravelledM ?? 0;
  TE.resolveTurn(st, { ai: false });
  assert.ok(evacTask.status === "en_route" || evacTask.status === "executing" || evacTask.status === "done");
  const v = st.casevac.vehicles.find((x) => x.id === "zsu_mr1_pl1_sq2#0");
  assert.ok(v, "машина создана для задачи эвакуации");
  const maxStepM = (45 * 1000 / 60) * st.turnDurationMin + 50;
  assert.ok((v.distanceTravelledM - beforeDist) <= maxStepM, "дистанция за ход не превышает один шаг");

  runUntilDone(st, evacTask, 30);
  assert.equal(evacTask.status, "done", evacTask.reasonRu);
  assert.equal(s1.evacuated, true);
});

test("сторона ИИ автоматически назначает санитарный транспорт и завершает эвакуацию без действий игрока", () => {
  const st = makeBattle();
  const rfSq = U(st, "rf_mr1_pl1_sq1");
  const [r1] = woundSoldiers(rfSq, 1, "moderate");
  const req = TE.submitCasevacRequest(st, { unitId: rfSq.id, soldierIds: [r1.id] });
  assert.equal(req.ok, true, req.reason);

  // Никаких действий игрока: только ходы.
  for (let i = 0; i < 30; i++) {
    TE.resolveTurn(st, { ai: false });
    const t = st.logisticsTasksBySide?.rf?.tasks?.find((x) => x.kind === "evac_casualties");
    if (t && t.status === "done") break;
  }
  const rfTask = st.logisticsTasksBySide?.rf?.tasks?.find((x) => x.kind === "evac_casualties");
  assert.ok(rfTask, "у ИИ создана задача evac_casualties");
  assert.equal(rfTask.assignedAssetId, "rf_bn_med#0");
  assert.equal(rfTask.status, "done", rfTask.reasonRu);
  assert.equal(r1.evacuated, true);
  // Задачи другой стороны (игрока) не затронуты.
  assert.equal(st.logisticsTasksBySide?.zsu, undefined);
});

test("отмена задачи игроком (cancelLogisticsTask) останавливает машину и возвращает непогруженных в очередь", () => {
  const st = makeBattle();
  const sq = U(st, "zsu_mr1_pl1_sq1");
  const [s1] = woundSoldiers(sq, 1, "moderate");
  TE.submitCasevacRequest(st, { unitId: sq.id, soldierIds: [s1.id] });
  const task = st.logisticsTasksBySide.zsu.tasks[0];
  TQ.assignLogisticsTask(st, "zsu", task.id, "zsu_bn_med#0");

  TE.resolveTurn(st, { ai: false });
  assert.equal(task.status, "en_route");
  const posAtCancel = { ...U(st, "zsu_bn_med_unit").position };

  const c = TQ.cancelLogisticsTask(st, "zsu", task.id, "Отмена по приказу");
  assert.equal(c.ok, true);
  assert.equal(task.status, "cancelled");

  TE.resolveTurn(st, { ai: false });
  TE.resolveTurn(st, { ai: false });
  assert.equal(distanceMeters(U(st, "zsu_bn_med_unit").position, posAtCancel), 0, "после отмены машина стоит на месте");
  assert.ok(!s1.evacuated);
  assert.equal(st.casevac.queue.reduce((n, q) => n + q.casualties.length, 0), 1, "непогруженный раненый возвращён в очередь");
});

test("детерминизм по seed и JSON round-trip посреди задачи", () => {
  function runFresh(roundTripAtTurn = null) {
    let st = makeBattle({ seed: 77 });
    const sq = U(st, "zsu_mr1_pl1_sq1");
    const [s1] = woundSoldiers(sq, 1, "moderate");
    TE.submitCasevacRequest(st, { unitId: sq.id, soldierIds: [s1.id] });
    const taskId = st.logisticsTasksBySide.zsu.tasks[0].id;
    TQ.assignLogisticsTask(st, "zsu", taskId, "zsu_bn_med#0");
    for (let i = 1; i <= 25; i++) {
      TE.resolveTurn(st, { ai: false });
      if (roundTripAtTurn === i) {
        const snap = JSON.parse(JSON.stringify(TE.serializeGameState(st)));
        snap.rng = createRng(snap.rng._seed ?? snap.seed, snap.rng._state, snap.rng._calls);
        st = snap;
      }
      const curTask = st.logisticsTasksBySide.zsu.tasks.find((t) => t.id === taskId);
      if (curTask.status === "done") break;
    }
    const finalTask = st.logisticsTasksBySide.zsu.tasks.find((t) => t.id === taskId);
    const finalSoldier = U(st, "zsu_mr1_pl1_sq1").soldiers.find((s) => s.id === s1.id);
    return {
      status: finalTask.status,
      reasonRu: finalTask.reasonRu,
      turn: st.turn,
      evacuated: finalSoldier.evacuated,
      gh: gh(finalSoldier),
      medPos: U(st, "zsu_bn_med_unit").position,
    };
  }
  const a = runFresh(null);
  const b = runFresh(null);
  const c = runFresh(2);
  assert.deepEqual(a, b);
  assert.equal(a.status, "done");
  assert.equal(c.status, "done");
  assert.equal(c.evacuated, true);
  assert.equal(c.gh, a.gh);
});

test("цепочка vehicle_casevac: сторона игрока не двигает машину без задачи и выполняет доставку по задаче", () => {
  const st = makeBattle();
  const sq = U(st, "zsu_mr1_pl1_sq1");
  sq.vehicle = { name: "БТР-80", profileId: "btr80", category: "apc" };
  const ds = createVehicleDamageState({ id: "btr_sq1", name: "БТР-80", hullHp: 60 });
  ds.hullHp = 0; ds.destroyed = true;
  sq.damageState = ds;
  const [s1] = woundSoldiers(sq, 1, "moderate");
  s1.mounted = true;
  s1.dismounted = false;

  VC.collectVehicleCasualties(st, sq, { turnNumber: 0, vehicleState: "destroyed" });
  const awaiting = getCasualtiesAwaitingEvac(st, "zsu");
  const vcPoint = awaiting.find((p) => String(p.pointId).endsWith(":platoon"));
  assert.ok(vcPoint, "getCasualtiesAwaitingEvac видит точку vehicle_casevac");
  st.logisticsTasksBySide = {
    zsu: {
      side: "zsu", nextSeq: 2,
      tasks: [{
        id: "zsu_lt_0001", kind: "evac_casualties", pointId: vcPoint.pointId,
        cargo: { casualties: vcPoint.casualties }, createdTurn: 0,
        status: "pending", priority: "normal", order: 1, reasonRu: "Раненые ожидают эвакуации.",
      }],
    },
  };
  const vcTask = st.logisticsTasksBySide.zsu.tasks[0];
  assert.ok(vcTask, "создана pending-задача для точки vehicle_casevac");
  assert.equal(vcTask.status, "pending");

  const startPos = { ...U(st, "zsu_mr1_pl1_sq2").position };
  TE.resolveTurn(st, { ai: false });
  assert.equal(distanceMeters(U(st, "zsu_mr1_pl1_sq2").position, startPos), 0, "без назначения машина не движется");

  assert.equal(TQ.assignLogisticsTask(st, "zsu", vcTask.id, "zsu_mr1_pl1_sq2#0").ok, true);
  runUntilDone(st, vcTask, 30);
  assert.equal(vcTask.status, "done", vcTask.reasonRu);
});

function stageBattalionMedical(st) {
  const med = at(-300, -4800);
  const car = at(200, -4600);
  const r = TE.setCasevacStaging(st, {
    stabilizationPoint: { id: "zsu_bn_medical", pos: med },
    medevacVehicle: { id: "zsu_bn_med#0", pos: car, homeStabPointId: "zsu_bn_medical" },
  });
  assert.equal(r.ok, true, r.reason);
  return { med, car };
}

function assertValidVehiclePosition(v) {
  assert.ok(v, "медмашина существует");
  assert.ok(Number.isFinite(v.pos?.lat) && Number.isFinite(v.pos?.lon), "действительная позиция медмашины: " + JSON.stringify(v.pos));
}

test("заранее размещённая через setCasevacStaging медмашина сохраняет позицию и проходит assigned -> done", () => {
  const st = makeBattle({ turnDurationMin: 2 });
  const { med, car } = stageBattalionMedical(st);
  const sq = U(st, "zsu_mr1_pl1_sq1");
  const [s1] = woundSoldiers(sq, 1, "moderate");
  assert.equal(TE.submitCasevacRequest(st, { unitId: sq.id, soldierIds: [s1.id] }).ok, true);
  const task = st.logisticsTasksBySide.zsu.tasks.find((x) => x.kind === "evac_casualties");
  assert.equal(TQ.assignLogisticsTask(st, "zsu", task.id, "zsu_bn_med#0").ok, true);

  TE.resolveTurn(st, { ai: false });
  assert.equal(task.status, "en_route", task.reasonRu);
  const v = st.casevac.vehicles[0];
  assertValidVehiclePosition(v);
  assert.ok(distanceMeters(v.assignment.pickupPos, ANCHOR) < 5);
  assert.ok(distanceMeters(v.route.from, car) < 5, "выезд с размещённой позиции, а не с позиции подразделения");
  assert.ok(distanceMeters(v.pos, car) > 50, "машина движется");
  assert.ok(distanceMeters(v.pos, car) <= 45000 / 60 * st.turnDurationMin + 5);
  assert.equal(st.casevac.vehicles.length, 1);

  const seen = runUntilDone(st, task, 40);
  assertValidVehiclePosition(v);
  assert.equal(task.status, "done", task.reasonRu);
  assert.ok(seen.includes("executing"), seen.join(","));
  assert.equal(s1.evacuated, true);
  assert.ok(distanceMeters(v.pos, med) < 5, "выгрузка на размещённом медпункте");
});

test("частичные рейсы размещённой медмашины: остаток вывозится следующими рейсами без ошибки вместимости", () => {
  const st = makeBattle();
  stageBattalionMedical(st);
  const sq = U(st, "zsu_mr1_pl1_sq1");
  const ws = woundSoldiers(sq, 5, "moderate");
  assert.equal(TE.submitCasevacRequest(st, { unitId: sq.id, soldierIds: ws.map((s) => s.id) }).ok, true);

  for (let i = 0; i < 40 && !ws.every((s) => s.evacuated); i++) {
    const open = st.logisticsTasksBySide.zsu.tasks.some((x) => x.kind === "evac_casualties" && ["pending", "assigned", "en_route", "executing"].includes(x.status));
    if (!open) TQ.generateLogisticsRequests(st, "zsu");
    for (const x of st.logisticsTasksBySide.zsu.tasks) {
      if (x.kind === "evac_casualties" && x.status === "pending") {
        assert.equal(TQ.assignLogisticsTask(st, "zsu", x.id, "zsu_bn_med#0").ok, true);
      }
    }
    TE.resolveTurn(st, { ai: false });
    assertValidVehiclePosition(st.casevac.vehicles[0]);
  }
  const tasks = st.logisticsTasksBySide.zsu.tasks.filter((x) => x.kind === "evac_casualties");
  for (const x of tasks) {
    assert.doesNotMatch(x.reasonRu, /Недостаточно вместимости/);
    assert.equal(x.status, "done", x.reasonRu);
  }
  assert.equal(tasks.length, 3);
  assert.ok(ws.every((s) => s.evacuated === true));
  assert.equal(st.casevac.vehicles[0].loadingPlan.length, 0);
});

for (const afterStart of [false, true]) {
  test("ошибка обработчика освобождает план погрузки (" + (afterStart ? "в пути" : "при выезде") + "), следующий рейс выполняется", () => {
    const st = makeBattle();
    stageBattalionMedical(st);
    const sq = U(st, "zsu_mr1_pl1_sq1");
    const ws = woundSoldiers(sq, 3, "moderate");
    assert.equal(TE.submitCasevacRequest(st, { unitId: sq.id, soldierIds: ws.map((s) => s.id) }).ok, true);
    const task = st.logisticsTasksBySide.zsu.tasks.find((x) => x.kind === "evac_casualties");
    assert.equal(TQ.assignLogisticsTask(st, "zsu", task.id, "zsu_bn_med#0").ok, true);
    if (afterStart) {
      TE.resolveTurn(st, { ai: false });
      assert.equal(task.status, "en_route", task.reasonRu);
    }

    const fork = st.rng.fork;
    st.rng.fork = () => { throw new Error("тестовая ошибка"); };
    try {
      handleEvacCasualtiesTask(st, task, { turnNumber: st.turn, turnMinutes: st.turnDurationMin, assetUnit: U(st, "zsu_bn_med_unit") });
    } finally {
      delete st.rng.fork;
      if (st.rng.fork !== fork) st.rng.fork = fork;
    }
    const v = st.casevac.vehicles[0];
    assert.equal(task.status, "failed");
    assert.match(task.reasonRu, /тестовая ошибка/);
    assert.equal(task.assignedAssetId, "zsu_bn_med#0");
    assert.equal(v.loadingPlan.length, 0);
    assert.equal(v.onboard.length, 0);
    assert.equal(v.stage, "idle_at_stab");
    assert.equal(st.casevac.queue.flatMap((q) => q.casualties).length, 3, "все раненые возвращены в очередь без дублей");

    for (let i = 0; i < 30 && !ws.every((s) => s.evacuated); i++) {
      TQ.generateLogisticsRequests(st, "zsu");
      for (const x of st.logisticsTasksBySide.zsu.tasks) {
        if (x.kind === "evac_casualties" && x.status === "pending") {
          assert.equal(TQ.assignLogisticsTask(st, "zsu", x.id, "zsu_bn_med#0").ok, true);
        }
      }
      TE.resolveTurn(st, { ai: false });
    }
    for (const x of st.logisticsTasksBySide.zsu.tasks) assert.doesNotMatch(x.reasonRu, /Недостаточно вместимости/);
    assert.ok(ws.every((s) => s.evacuated === true), JSON.stringify(st.logisticsTasksBySide.zsu.tasks.map((x) => [x.status, x.reasonRu])));
  });
}

test("гигиена: без Math.random и запрещённой аббревиатуры", () => {
  for (const rel of ["../src/evac_task_executor.js", "./evac_task_queue.test.mjs"]) {
    const src = readFileSync(new URL(rel, import.meta.url), "utf8");
    assert.ok(!src.includes(["Math", "random("].join(".")), rel + " не должен содержать Math.random");
    assert.ok(!src.includes(["Б", "Р", "О"].join("")), rel + " не должен содержать запрещённую аббревиатуру");
  }
});
