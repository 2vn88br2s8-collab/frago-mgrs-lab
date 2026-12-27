// Автономные тесты Блока 6, Часть 1 — Миссии, опорные точки, зоны, карусель БпЛА (1/3),
// планировщик операций (Время «Ч» + AND/OR), челночные грузовые рейсы, разделение и слияние подразделений.
// Запуск: node tests/mission_planner.test.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { suite, test, assert, assertEqual, assertNear, assertThrows, summarize } from "./harness.mjs";
import { createRng } from "../src/rng.js";
import * as M from "../src/mission_planner.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_PATH = path.resolve(__dirname, "../src/mission_planner.js");

// ---------------------------------------------------------------- 1. Опорные точки и зоны
suite("1. Опорные точки (Reference Points) и зоны на карте");

test("статические полигоны, окружности и запретные зоны (no_nav / exclusion)", () => {
  const rp1 = M.createReferencePoint({ id: "rp1", x: 0, y: 0 });
  const rp2 = M.createReferencePoint({ id: "rp2", x: 1000, y: 0 });
  const rp3 = M.createReferencePoint({ id: "rp3", x: 1000, y: 1000 });
  const rp4 = M.createReferencePoint({ id: "rp4", eastingM: 0, northingM: 1000 });
  const rps = [rp1, rp2, rp3, rp4];

  const patrolZone = M.createZone({
    id: "z_patrol",
    labelRu: "Сектор Альфа",
    kind: "patrol",
    pointIds: ["rp1", "rp2", "rp3", "rp4"],
  });

  const noNavZone = M.createZone({
    id: "z_nonav",
    labelRu: "Гражданский квартал",
    kind: "no_nav",
    center: { x: 500, y: 500 },
    radiusM: 120,
  });

  const geom = M.resolveZoneGeometry(patrolZone, { referencePoints: rps });
  assertEqual(geom.shape, "polygon");
  assertEqual(geom.vertices.length, 4);
  assertNear(geom.centroid.x, 500, 1e-3);
  assertNear(geom.centroid.y, 500, 1e-3);

  assertEqual(M.isPointInZone({ x: 250, y: 250 }, patrolZone, { referencePoints: rps }), true);
  assertEqual(M.isPointInZone({ x: 0, y: 500 }, patrolZone, { referencePoints: rps }), true); // граница
  assertEqual(M.isPointInZone({ x: 1200, y: 500 }, patrolZone, { referencePoints: rps }), false);

  const checkIn = M.isPointInNoNavZone({ x: 550, y: 500 }, [patrolZone, noNavZone], { referencePoints: rps });
  assertEqual(checkIn.blocked, true);
  assertEqual(checkIn.zoneIds[0], "z_nonav");
  assert(/Гражданский квартал/.test(checkIn.reasonRu));

  const checkOut = M.isPointInNoNavZone({ x: 100, y: 100 }, [patrolZone, noNavZone], { referencePoints: rps });
  assertEqual(checkOut.blocked, false);
  assertEqual(checkOut.zoneIds.length, 0);
});

test("привязка опорных точек и зоны прикрытия/РЭБ к движущейся колонне (attachedUnitId + headingDeg)", () => {
  const rpFrontLeft = M.createReferencePoint({
    id: "rp_fl",
    attachedUnitId: "convoy_1",
    bearingOffsetDeg: -45,
    offsetM: 200,
  });
  const rpFrontRight = M.createReferencePoint({
    id: "rp_fr",
    attachedUnitId: "convoy_1",
    bearingOffsetDeg: 45,
    offsetM: 200,
  });
  const rpRearRight = M.createReferencePoint({
    id: "rp_rr",
    attachedUnitId: "convoy_1",
    bearingOffsetDeg: 135,
    offsetM: 200,
  });
  const rpRearLeft = M.createReferencePoint({
    id: "rp_rl",
    attachedUnitId: "convoy_1",
    bearingOffsetDeg: -135,
    offsetM: 200,
  });

  const ewBubble = M.createZone({
    id: "z_ew_convoy",
    labelRu: "Купол РЭБ колонны",
    kind: "support",
    pointIds: ["rp_fl", "rp_fr", "rp_rr", "rp_rl"],
  });

  const rps = [rpFrontLeft, rpFrontRight, rpRearRight, rpRearLeft];

  // Шаг 1: колонна в (1000, 1000), курс 0° (Север)
  const unitsStep1 = [{ id: "convoy_1", x: 1000, y: 1000, headingDeg: 0 }];
  const g1 = M.resolveZoneGeometry(ewBubble, { referencePoints: rps, units: unitsStep1 });
  assertNear(g1.centroid.x, 1000, 1e-2);
  assertNear(g1.centroid.y, 1000, 1e-2);
  assertEqual(M.isPointInZone({ x: 1050, y: 1050 }, ewBubble, { referencePoints: rps, units: unitsStep1 }), true);
  assertEqual(M.isPointInZone({ x: 2500, y: 1000 }, ewBubble, { referencePoints: rps, units: unitsStep1 }), false);

  // Шаг 2: колонна продвинулась на восток в (2500, 1000) с курсом 90°
  const unitsStep2 = [{ id: "convoy_1", x: 2500, y: 1000, headingDeg: 90 }];
  const g2 = M.resolveZoneGeometry(ewBubble, { referencePoints: rps, units: unitsStep2 });
  assertNear(g2.centroid.x, 2500, 1e-2);
  assertNear(g2.centroid.y, 1000, 1e-2);
  // Старая точка (1050, 1050) теперь вне зоны, а новая (2550, 1050) — внутри!
  assertEqual(M.isPointInZone({ x: 1050, y: 1050 }, ewBubble, { referencePoints: rps, units: unitsStep2 }), false);
  assertEqual(M.isPointInZone({ x: 2550, y: 1050 }, ewBubble, { referencePoints: rps, units: unitsStep2 }), true);
});

// ---------------------------------------------------------------- 2. Типы миссий
suite("2. Типы миссий (MISSION_TYPES и createMission)");

test("все 7 канонических типов миссий создаются с русскими подписями и корректными флагами боя", () => {
  const expected = ["patrol", "strike", "support", "mining", "mine_clearing", "ferry", "cargo"];
  assertEqual(JSON.stringify(M.MISSION_TYPE_LIST), JSON.stringify(expected));

  for (const type of expected) {
    const m = M.createMission({ id: `m_${type}`, type, side: "ua" });
    assertEqual(m.type, type);
    assert(typeof m.labelRu === "string" && m.labelRu.length > 0, `нет labelRu для ${type}`);
    assertEqual(m.status, "planned");
    assertEqual(m.statusRu, "Запланирована");
  }

  // support по умолчанию не ввязывается в бой, patrol и strike — разрешают бой
  assertEqual(M.createMission({ id: "m_sup", type: "support" }).allowCombat, false);
  assertEqual(M.createMission({ id: "m_pat", type: "patrol" }).allowCombat, true);
  assertEqual(M.createMission({ id: "m_str", type: "strike" }).allowCombat, true);

  assertThrows(() => M.createMission({ id: "bad", type: "orbital_laser" }));
});

// ---------------------------------------------------------------- 3. Двойная зона (Patrol + Prosecution)
suite("3. Двойная зона патрулирования (Patrol + Prosecution, maxUnitsPerContact, EMCON)");

test("преследование в зоне преследования, автовозврат при выходе цели, лимит maxUnitsPerContact и EMCON", () => {
  const patrolZone = M.createZone({
    id: "z_pat",
    kind: "patrol",
    points: [
      { x: 0, y: 0 },
      { x: 1000, y: 0 },
      { x: 1000, y: 1000 },
      { x: 0, y: 1000 },
    ],
  });
  const prosecutionZone = M.createZone({
    id: "z_pros",
    kind: "prosecution",
    points: [
      { x: -500, y: -500 },
      { x: 1500, y: -500 },
      { x: 1500, y: 1500 },
      { x: -500, y: 1500 },
    ],
  });

  const mission = M.createMission({
    id: "m_patrol_1",
    type: "patrol",
    side: "ua",
    status: "active",
    assignedUnitIds: ["ua_1", "ua_2", "ua_3"],
    patrolZoneId: "z_pat",
    prosecutionZoneId: "z_pros",
    maxUnitsPerContact: 1,
    emconOutsidePatrolZone: true,
  });

  // 1 разведчик РФ внутри prosecutionZone (вне patrolZone), 3 наших юнита (ua_3 находится вне patrolZone и раньше гнал другую цель)
  const units = [
    { id: "ua_1", side: "ua", x: 900, y: 500 }, // внутри patrol, ближайший к цели
    { id: "ua_2", side: "ua", x: 400, y: 500 }, // внутри patrol
    { id: "ua_3", side: "ua", x: 1300, y: 1300, pursuingContactId: "rf_escaped" }, // вне patrol -> EMCON silent + цель убежала!
  ];
  const contacts = [
    { id: "rf_scout", side: "rf", x: 1200, y: 500 }, // внутри prosecutionZone
    { id: "rf_escaped", side: "rf", x: 2200, y: 2200 }, // вышел за пределы prosecutionZone!
  ];

  const evalRes = M.evaluatePatrolMission(mission, {
    units,
    contacts,
    zones: [patrolZone, prosecutionZone],
  });

  // Лимит maxUnitsPerContact=1: только ближайший ua_1 преследует rf_scout, ua_2 остаётся на патруле!
  assertEqual(evalRes.contactAssignments.rf_scout.length, 1);
  assertEqual(evalRes.contactAssignments.rf_scout[0], "ua_1");
  assertEqual(evalRes.unitOrders.ua_1.action, "pursue");
  assertEqual(evalRes.unitOrders.ua_1.targetContactId, "rf_scout");
  assertEqual(evalRes.unitOrders.ua_2.action, "patrol");

  // ua_3 преследовал rf_escaped, но цель вышла за prosecutionZone -> автоматический возврат в patrolZone
  assertEqual(evalRes.unitOrders.ua_3.action, "return_to_patrol");
  assert(/вышла за пределы зоны преследования/.test(evalRes.unitOrders.ua_3.reasonRu));

  // EMCON: внутри patrolZone (ua_1, ua_2) излучение разрешено, вне patrolZone (ua_3) — радиомолчание!
  assertEqual(evalRes.emconByUnit.ua_1.emitAllowed, true);
  assertEqual(evalRes.emconByUnit.ua_2.emitAllowed, true);
  assertEqual(evalRes.emconByUnit.ua_3.emitAllowed, false);
  assert(/радиомолчания/.test(evalRes.emconByUnit.ua_3.reasonRu));
});

// ---------------------------------------------------------------- 4. Карусель БпЛА по правилу 1/3
suite("4. Авторотация БпЛА по правилу 1/3 («Карусель»)");

test("пул из 3 БпЛА держит непрерывное дежурство 15 ходов с 0 разрывов покрытия", () => {
  let carousel = M.createUavCarousel({
    id: "uav_sq_1",
    poolSize: 3,
    desiredOnStation: 1,
    transitTurns: 1,
    drainPerTurnOnStation: 20,
    drainPerTurnTransit: 10,
    returnReservePct: 10,
    rechargePerTurnPct: 40,
    minLaunchBatteryPct: 95,
  });

  // Проверка расчётных порогов: rtbThreshold = 10 + 10 = 20%, reliefTrigger = 20 + 20 = 40%
  assertEqual(carousel.rtbThresholdPct, 20);
  assertEqual(carousel.reliefTriggerBatteryPct, 40);

  let totalLaunches = 0;
  let totalRtb = 0;
  for (let t = 0; t < 15; t++) {
    const step = M.stepUavCarousel(carousel);
    carousel = step.carousel;
    assertEqual(step.coverageActive, true, `разрыв покрытия на ходу ${step.turn}`);
    assertEqual(step.coverageGap, false);
    assert(step.onStationCount >= 1, `на ходу ${step.turn} нет БпЛА на дежурстве`);
    totalLaunches += step.launchedIds.length;
    totalRtb += step.rtbIds.length;
  }

  assertEqual(carousel.stats.totalTurns, 15);
  assertEqual(carousel.stats.coveredTurns, 15);
  assertEqual(carousel.stats.gapTurns, 0);
  assert(totalLaunches >= 3, `ожидалось >= 3 вылетов смены, получено ${totalLaunches}`);
  assert(totalRtb >= 3, `ожидалось >= 3 возвратов на базу, получено ${totalRtb}`);
});

// ---------------------------------------------------------------- 5. Планировщик операций
suite("5. Планировщик операций с триггерами (Время «Ч», AND/OR, освобождение юнитов)");

test("Время «Ч» (Ч+N), зависимости AND vs OR и автоосвобождение подразделений (releaseUnitsOnComplete)", () => {
  const plan0 = M.createOperationPlan({
    id: "op_hostomel",
    hHourTurn: 2,
    availableUnitIds: ["reserve_1"],
    missions: [
      {
        id: "artillery_prep",
        type: "strike",
        nameRu: "Артподготовка",
        hOffsetTurns: 0, // Ч+0 -> ход 2
        assignedUnitIds: ["arty_1", "recon_1"],
        releaseUnitsOnComplete: true,
      },
      {
        id: "mine_breach",
        type: "mine_clearing",
        nameRu: "Проделывание прохода",
        hOffsetTurns: 1, // Ч+1 -> ход 3
        assignedUnitIds: ["eng_1"],
        releaseUnitsOnComplete: true,
      },
      {
        id: "assault_and",
        type: "strike",
        nameRu: "Штурм (AND)",
        requestedUnitIds: ["recon_1", "eng_1"],
        triggers: {
          logic: "AND",
          dependsOn: [
            { missionId: "artillery_prep", status: "satisfied" },
            { missionId: "mine_breach", status: "satisfied" },
          ],
        },
      },
      {
        id: "ew_cover_or",
        type: "support",
        nameRu: "Прикрытие РЭБ (OR)",
        requestedUnitIds: ["reserve_1"],
        triggers: {
          logic: "OR",
          dependsOn: [
            { missionId: "artillery_prep", status: "satisfied" },
            { missionId: "mine_breach", status: "satisfied" },
          ],
        },
      },
    ],
  });

  // Ход 1 (Ч-1): ничего не запускается
  const s1 = M.stepOperationPlanner(plan0, { currentTurn: 1 });
  assertEqual(s1.hLabel, "Ч-1");
  assertEqual(s1.activatedMissionIds.length, 0);

  // Ход 2 (Ч+0): запускается artillery_prep
  const s2 = M.stepOperationPlanner(s1.plan, { currentTurn: 2 });
  assertEqual(s2.hLabel, "Ч+0");
  assertEqual(JSON.stringify(s2.activatedMissionIds), JSON.stringify(["artillery_prep"]));

  // Ход 3 (Ч+1): запускается mine_breach, одновременно artillery_prep завершается (Satisfied)!
  // -> освобождаются arty_1, recon_1; OR-миссия ew_cover_or запускается сразу, а AND-миссия assault_and ещё ждёт mine_breach!
  const s3 = M.stepOperationPlanner(s2.plan, {
    currentTurn: 3,
    completedMissionIds: ["artillery_prep"],
  });
  assertEqual(s3.hLabel, "Ч+1");
  assert(s3.releasedUnitIds.includes("arty_1"));
  assert(s3.releasedUnitIds.includes("recon_1"));
  assert(s3.activatedMissionIds.includes("mine_breach"));
  assert(s3.activatedMissionIds.includes("ew_cover_or"));
  assert(!s3.activatedMissionIds.includes("assault_and"), "AND-миссия не должна запускаться до завершения обеих зависимостей");

  // Ход 4 (Ч+2): завершается mine_breach -> освобождается eng_1 -> AND-миссия assault_and запускается и забирает recon_1 и eng_1!
  const s4 = M.stepOperationPlanner(s3.plan, {
    currentTurn: 4,
    completedMissionIds: ["mine_breach"],
  });
  assertEqual(s4.hLabel, "Ч+2");
  assert(s4.releasedUnitIds.includes("eng_1"));
  assertEqual(JSON.stringify(s4.activatedMissionIds), JSON.stringify(["assault_and"]));

  const assault = s4.plan.missions.find((m) => m.id === "assault_and");
  assertEqual(assault.status, "active");
  assert(assault.assignedUnitIds.includes("recon_1"));
  assert(assault.assignedUnitIds.includes("eng_1"));
  // arty_1 остался свободным в availableUnitIds
  assert(s4.plan.availableUnitIds.includes("arty_1"));
});

// ---------------------------------------------------------------- 6. Челночные грузовые рейсы
suite("6. Челночные грузовые рейсы (Cargo Sequence: вес + объём + сохранение массы)");

test("цикл depot -> position -> depot соблюдает лимиты maxWeightKg и maxVolumeM3 без потери груза", () => {
  // Лимит: 500 кг и 2.0 м³
  // Ящики БК: 120 кг, 0.4 м³ (по весу влезет 4 = 480 кг, 1.6 м³; 5-й превысит вес)
  // Коробки IFAK: 20 кг, 0.3 м³ (после 4 ящиков БК осталось 20 кг и 0.4 м³ -> влезет 1 коробка!)
  const initialStock = [
    { id: "ammo_box", labelRu: "Ящик БК", count: 7, unitWeightKg: 120, unitVolumeM3: 0.4 },
    { id: "ifak_box", labelRu: "Коробка IFAK", count: 3, unitWeightKg: 20, unitVolumeM3: 0.3 },
  ];

  let shuttle = M.createCargoShuttle({
    id: "shuttle_1",
    transportUnitId: "ural_1",
    depotId: "depot_rear",
    positionId: "op_alpha",
    maxWeightKg: 500,
    maxVolumeM3: 2.0,
    transitTurns: 1,
    depotStock: initialStock,
  });

  const totalById = (st, itemId) => {
    const sumList = (arr) => arr.filter((x) => x.id === itemId).reduce((a, b) => a + b.count, 0);
    return sumList(st.depotStock) + sumList(st.inTransitCargo) + sumList(st.deliveredStock);
  };

  for (let stepIdx = 0; stepIdx < 20 && shuttle.state !== "idle_complete"; stepIdx++) {
    const res = M.stepCargoShuttle(shuttle);
    shuttle = res.shuttle;

    // Проверка лимитов текущей загрузки на каждом шаге
    const curW = shuttle.inTransitCargo.reduce((a, b) => a + b.count * b.unitWeightKg, 0);
    const curV = shuttle.inTransitCargo.reduce((a, b) => a + b.count * b.unitVolumeM3, 0);
    assert(curW <= shuttle.maxWeightKg + 1e-6, `превышен вес: ${curW} > ${shuttle.maxWeightKg}`);
    assert(curV <= shuttle.maxVolumeM3 + 1e-6, `превышен объём: ${curV} > ${shuttle.maxVolumeM3}`);

    // Строгое сохранение количества каждого груза на каждом шаге
    assertEqual(totalById(shuttle, "ammo_box"), 7);
    assertEqual(totalById(shuttle, "ifak_box"), 3);
  }

  assertEqual(shuttle.state, "idle_complete");
  assertEqual(shuttle.tripsCompleted, 2);
  assertEqual(shuttle.deliveredStock.find((x) => x.id === "ammo_box").count, 7);
  assertEqual(shuttle.deliveredStock.find((x) => x.id === "ifak_box").count, 3);
  assertNear(shuttle.totalWeightDeliveredKg, 7 * 120 + 3 * 20, 1e-6);
  assertNear(shuttle.totalVolumeDeliveredM3, 7 * 0.4 + 3 * 0.3, 1e-6);
});

// ---------------------------------------------------------------- 7. Разделение и слияние подразделений
suite("7. Разделение и слияние наземных подразделений (splitUnit, mergeUnits)");

test("splitUnit и mergeUnits строго сохраняют ID бойцов, БК и ресурсы (0 клонирования, 0 потерь)", () => {
  const squad = {
    id: "ua_sq_1",
    nameRu: "1-е стрелковое отделение",
    side: "ua",
    unitType: "infantry",
    strength: 6,
    soldiers: [
      { id: "s1", role: "commander" },
      { id: "s2", role: "rifleman" },
      { id: "s3", role: "mg" },
      { id: "s4", role: "at" },
      { id: "s5", role: "scout" },
      { id: "s6", role: "scout" },
    ],
    ammo: { rifle: 1800, mg: 600, rpg: 6 },
    resources: { ifak: 6, grenades: 12 },
  };

  // Выделяем дозор из двух разведчиков по роли
  const { parent, detachment, reasonRu } = M.splitUnit(squad, {
    detachmentId: "ua_sq_1_scout",
    detachmentNameRu: "Дозор 1-го отделения",
    roles: ["scout"],
  });

  assertEqual(parent.soldiers.length, 4);
  assertEqual(detachment.soldiers.length, 2);
  assertEqual(parent.strength, 4);
  assertEqual(detachment.strength, 2);
  assert(/разделено/.test(reasonRu));

  // Проверка отсутствия клонирования и потерь бойцов
  const allSplitIds = [...parent.soldiers.map((s) => s.id), ...detachment.soldiers.map((s) => s.id)].sort();
  assertEqual(JSON.stringify(allSplitIds), JSON.stringify(["s1", "s2", "s3", "s4", "s5", "s6"]));

  // Проверка строгого сохранения БК и ресурсов
  assertEqual(parent.ammo.rifle + detachment.ammo.rifle, 1800);
  assertEqual(parent.ammo.mg + detachment.ammo.mg, 600);
  assertEqual(parent.ammo.rpg + detachment.ammo.rpg, 6);
  assertEqual(parent.resources.ifak + detachment.resources.ifak, 6);
  assertEqual(parent.resources.grenades + detachment.resources.grenades, 12);

  // Обратное слияние (split -> merge round-trip)
  const { merged, totalSoldiers } = M.mergeUnits(parent, detachment);
  assertEqual(totalSoldiers, 6);
  assertEqual(merged.soldiers.length, 6);
  assertEqual(JSON.stringify(merged.soldiers.map((s) => s.id).sort()), JSON.stringify(["s1", "s2", "s3", "s4", "s5", "s6"]));
  assertEqual(merged.ammo.rifle, 1800);
  assertEqual(merged.ammo.mg, 600);
  assertEqual(merged.ammo.rpg, 6);
  assertEqual(merged.resources.ifak, 6);
  assertEqual(merged.resources.grenades, 12);

  // Запрет некорректных разделений и слияний
  assertThrows(() => M.splitUnit(squad, { count: 0 }));
  assertThrows(() => M.splitUnit(squad, { count: 6 }));
  assertThrows(() => M.mergeUnits(parent, { ...detachment, side: "rf" })); // разные стороны
  assertThrows(() => M.mergeUnits(parent, { ...detachment, unitType: "armor" })); // неоднородные классы
  assertThrows(() => M.mergeUnits(parent, { ...detachment, soldiers: [{ id: "s1", role: "clone" }] })); // дубликат бойца!
});

// ---------------------------------------------------------------- 8. JSON round-trip, детерминизм и чистота кода
suite("8. JSON round-trip, детерминизм и чистота модуля");

test("JSON round-trip через serializeMissionPlannerState / deserializeMissionPlannerState", () => {
  const snapshot = {
    rp: M.createReferencePoint({ id: "rp_a", attachedUnitId: "u1", bearingOffsetDeg: 30, offsetM: 150 }),
    zone: M.createZone({ id: "z_a", kind: "patrol", center: { x: 100, y: 200 }, radiusM: 300 }),
    carousel: M.createUavCarousel({ id: "c1", poolSize: 3 }),
    plan: M.createOperationPlan({ id: "p1", hHourTurn: 1, missions: [{ id: "m1", type: "patrol", hOffsetTurns: 0 }] }),
    shuttle: M.createCargoShuttle({ id: "sh1", depotStock: [{ id: "ammo", count: 5, unitWeightKg: 50, unitVolumeM3: 0.2 }] }),
  };

  const json = M.serializeMissionPlannerState(snapshot);
  const restored = M.deserializeMissionPlannerState(json);
  assertEqual(JSON.stringify(restored), JSON.stringify(snapshot));
});

test("100% детерминизм при одинаковом seed src/rng.js", () => {
  const patrolZone = M.createZone({ id: "zp", kind: "patrol", center: { x: 0, y: 0 }, radiusM: 500 });
  const mission = M.createMission({
    id: "m_det",
    type: "patrol",
    side: "ua",
    status: "active",
    assignedUnitIds: ["u1", "u2"],
    patrolZoneId: "zp",
    prosecutionZoneId: "zp",
    maxUnitsPerContact: 1,
  });
  // Два юнита на одинаковой дистанции до цели — тай-брейк через rng
  const units = [
    { id: "u1", side: "ua", x: -100, y: 0 },
    { id: "u2", side: "ua", x: 100, y: 0 },
  ];
  const contacts = [{ id: "c1", side: "rf", x: 0, y: 0 }];

  const r1 = M.evaluatePatrolMission(mission, { units, contacts, zones: [patrolZone], rng: createRng(2026) });
  const r2 = M.evaluatePatrolMission(mission, { units, contacts, zones: [patrolZone], rng: createRng(2026) });
  assertEqual(JSON.stringify(r1), JSON.stringify(r2));
});

test("исходник модуля не содержит Math.random, DOM-ссылок и запрещённой аббревиатуры", () => {
  const src = fs.readFileSync(SRC_PATH, "utf8");
  assert(!new RegExp(["Math", "random"].join("\\.") + "\\s*\\(").test(src), "запрещён недетерминированный ГПСЧ");
  assert(!new RegExp("\\b(" + ["win" + "dow", "doc" + "ument"].join("|") + ")\\b").test(src), "запрещены DOM-ссылки");
  const forbidden = new RegExp("\\b" + String.fromCharCode(65, 79, 82) + "\\b");
  assert(!forbidden.test(src), "запрещена 3-буквенная аббревиатура — использовать AO");
});


test("no_nav зона блокирует преследование контакта внутри запретной зоны", () => {
  const patrolZone = M.createZone({ id: "zp2", kind: "patrol", center: { x: 0, y: 0 }, radiusM: 500 });
  const prosZone = M.createZone({ id: "zpr2", kind: "prosecution", center: { x: 0, y: 0 }, radiusM: 1200 });
  const exclusionZone = M.createZone({ id: "zex2", kind: "exclusion", center: { x: 800, y: 0 }, radiusM: 150 });
  const mission = M.createMission({
    id: "m_pat_ex",
    type: "patrol",
    side: "ua",
    status: "active",
    assignedUnitIds: ["u1"],
    patrolZoneId: "zp2",
    prosecutionZoneId: "zpr2",
  });
  const units = [{ id: "u1", side: "ua", x: 100, y: 0 }];
  const contacts = [{ id: "rf_in_ex", side: "rf", x: 800, y: 0 }];
  const res = M.evaluatePatrolMission(mission, { units, contacts, zones: [patrolZone, prosZone, exclusionZone] });
  assertEqual(res.unitOrders.u1.action, "patrol");
  assertEqual(res.contactAssignments.rf_in_ex, undefined);
});

test("карусель БпЛА с 1 дроном фиксирует разрыв покрытия при уходе на зарядку", () => {
  let c = M.createUavCarousel({ id: "c_single", poolSize: 1, desiredOnStation: 1, transitTurns: 1, drainPerTurnOnStation: 40, drainPerTurnTransit: 10, returnReservePct: 10 });
  let sawGap = false;
  for (let i = 0; i < 5; i++) {
    const step = M.stepUavCarousel(c);
    c = step.carousel;
    if (step.coverageGap) sawGap = true;
  }
  assertEqual(sawGap, true);
  assert(c.stats.gapTurns >= 1);
});

test("челночный рейс, ограниченный объёмом (maxVolumeM3), и splitUnit по soldierIds + ammoOverrides", () => {
  // Лёгкий, но объёмный груз: 10 кг и 1.5 м³ при лимите 1000 кг и 3.0 м³ -> не более 2 шт. за рейс!
  let sh = M.createCargoShuttle({
    id: "sh_vol",
    maxWeightKg: 1000,
    maxVolumeM3: 3.0,
    transitTurns: 0,
    depotStock: [{ id: "foam_med", labelRu: "Медкомплект", count: 5, unitWeightKg: 10, unitVolumeM3: 1.5 }],
  });
  const s1 = M.stepCargoShuttle(sh);
  assertEqual(s1.loadedThisTurn[0].count, 2); // строго ограничено объёмом (2 * 1.5 = 3.0 м³)

  const unit = {
    id: "u_alpha",
    side: "ua",
    unitType: "recon",
    soldiers: [{ id: "a1", role: "cmd" }, { id: "a2", role: "scout" }, { id: "a3", role: "sniper" }],
    ammo: { rifle: 300, sniper: 40 },
  };
  const { parent, detachment } = M.splitUnit(unit, {
    detachmentId: "u_alpha_snp",
    soldierIds: ["a3"],
    ammoOverrides: { rifle: 50, sniper: 40 },
  });
  assertEqual(parent.soldiers.map((s) => s.id).join(","), "a1,a2");
  assertEqual(detachment.soldiers.map((s) => s.id).join(","), "a3");
  assertEqual(parent.ammo.rifle, 250);
  assertEqual(detachment.ammo.rifle, 50);
  assertEqual(parent.ammo.sniper, 0);
  assertEqual(detachment.ammo.sniper, 40);
  assertThrows(() => M.mergeUnits(parent, parent)); // самослияние запрещено
});

const s = summarize();
console.log(`[mission_planner] ${s.passed}/${s.total} PASS, ${s.failed} FAIL`);
if (s.failed > 0) {
  for (const r of s.results.filter((x) => !x.ok)) {
    console.error(`FAIL [${r.suite}] ${r.name}: ${r.error}`);
  }
  process.exit(1);
}
