// tests/concentrated_fire.test.mjs — Полный набор тестов для Блока 9.7
// (ЗСО/НЗО/ПЗО, TOT, автосрабатывание с ROE, режимы/интенсивность/норма БК/длительность/периодичность)
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONCENTRATED_FIRE_SCHEMA,
  CONCENTRATED_FIRE_VERSION,
  FIRE_ZONE_TYPES,
  FIRE_ZONE_TYPE_LIST,
  TRIGGER_MODES,
  TRIGGER_MODE_LIST,
  ARTILLERY_FIRE_REGIMES,
  ARTILLERY_FIRE_REGIME_LIST,
  ARTILLERY_INTENSITY_MODES,
  ARTILLERY_INTENSITY_MODE_LIST,
  UNIT_ROLE_SPECS,
  BALLISTIC_ASSET_PRESETS,
  normalizeCoordinate,
  computePolygonAreaM2,
  computePolygonCentroid,
  computePolygonBounds,
  isPointInPolygon,
  computeFlightTimeSec,
  computeTotSchedule,
  createFireZonesState,
  createFireZone,
  assignUnitsToFireZone,
  unassignUnitFromFireZone,
  advancePzoLine,
  triggerFireZoneManual,
  planArtilleryFireMission,
  stepFireZonesTurn,
  serializeFireZones,
  deserializeFireZones,
} from "../src/concentrated_fire.js";
import { latLonToMgrs, latLonToUtm } from "../src/mgrs.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_PATH = path.resolve(__dirname, "../src/concentrated_fire.js");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log("PASS:", name);
  } catch (err) {
    failed += 1;
    console.error("FAIL:", name);
    console.error("  ", err && err.stack ? err.stack : err);
  }
}

// ---------------------------------------------------------------------------
// 1. Типы зон (ЗСО/НЗО/ПЗО), координаты (UTM / lat-lon / MGRS), геометрия полигонов и ПЗО
// ---------------------------------------------------------------------------
test("1. FIRE_ZONE_TYPES (ЗСО/НЗО/ПЗО), геометрия UTM/lat-lon/MGRS и перенос ПЗО", () => {
  assert.deepEqual(FIRE_ZONE_TYPE_LIST, ["zso", "nzo", "pzo"]);
  assert.equal(FIRE_ZONE_TYPES.zso.codeRu, "ЗСО");
  assert.equal(FIRE_ZONE_TYPES.nzo.codeRu, "НЗО");
  assert.equal(FIRE_ZONE_TYPES.pzo.codeRu, "ПЗО");

  const state = createFireZonesState({ seed: 101 });

  // 1a. ЗСО в UTM-метрах (прямоугольник 400 x 300 м = 120 000 м²)
  const baseUtm = latLonToUtm(48.59, 37.98);
  const e0 = Math.round(baseUtm.eastingM);
  const n0 = Math.round(baseUtm.northingM);
  const zso = createFireZone(state, {
    id: "zso_1",
    nameRu: "ЗСО-1 «Дуб»",
    type: "zso",
    triggerMode: "manual",
    vertices: [
      { zone: baseUtm.zone, hemisphere: baseUtm.hemisphere, eastingM: e0, northingM: n0 },
      { zone: baseUtm.zone, hemisphere: baseUtm.hemisphere, eastingM: e0 + 400, northingM: n0 },
      { zone: baseUtm.zone, hemisphere: baseUtm.hemisphere, eastingM: e0 + 400, northingM: n0 + 300 },
      { zone: baseUtm.zone, hemisphere: baseUtm.hemisphere, eastingM: e0, northingM: n0 + 300 },
    ],
  });
  assert.equal(zso.type, "zso");
  assert.equal(zso.areaM2, 120000);
  assert.equal(Math.round(zso.centroid.eastingM), e0 + 200);
  assert.equal(Math.round(zso.centroid.northingM), n0 + 150);
  assert.ok(typeof zso.centroid.mgrs === "string" && zso.centroid.mgrs.length > 8);
  assert.equal(zso.bounds.widthM, 400);
  assert.equal(zso.bounds.heightM, 300);

  // Проверка isPointInPolygon: внутри, снаружи, на границе
  assert.equal(isPointInPolygon({ eastingM: e0 + 200, northingM: n0 + 150 }, zso.vertices), true);
  assert.equal(isPointInPolygon({ eastingM: e0, northingM: n0 + 150 }, zso.vertices), true);
  assert.equal(isPointInPolygon({ eastingM: e0 + 500, northingM: n0 + 150 }, zso.vertices), false);

  // 1b. НЗО в координатах lat/lon
  const nzo = createFireZone(state, {
    id: "nzo_1",
    nameRu: "НЗО-1 «Берёза»",
    type: "nzo",
    triggerMode: "enemy_entry",
    vertices: [
      { lat: 48.590, lon: 37.980 },
      { lat: 48.590, lon: 37.986 },
      { lat: 48.592, lon: 37.986 },
      { lat: 48.592, lon: 37.980 },
    ],
  });
  assert.equal(nzo.type, "nzo");
  assert.ok(nzo.areaM2 > 50000 && nzo.areaM2 < 200000);
  assert.equal(isPointInPolygon({ lat: 48.591, lon: 37.983 }, nzo.vertices), true);
  assert.equal(isPointInPolygon({ lat: 48.595, lon: 37.983 }, nzo.vertices), false);

  // 1c. ПЗО в координатах MGRS с 2 последовательными рубежами
  const m1 = latLonToMgrs(48.600, 37.990, 1);
  const m2 = latLonToMgrs(48.600, 37.995, 1);
  const m3 = latLonToMgrs(48.602, 37.995, 1);
  const m4 = latLonToMgrs(48.602, 37.990, 1);
  const m5 = latLonToMgrs(48.597, 37.990, 1);
  const m6 = latLonToMgrs(48.597, 37.995, 1);
  const m7 = latLonToMgrs(48.599, 37.995, 1);
  const m8 = latLonToMgrs(48.599, 37.990, 1);

  const pzo = createFireZone(state, {
    id: "pzo_1",
    nameRu: "ПЗО-1 «Клён»",
    type: "pzo",
    triggerMode: "manual",
    lines: [
      [m1, m2, m3, m4],
      [m5, m6, m7, m8],
    ],
  });
  assert.equal(pzo.currentLineIndex, 0);
  const firstCentroidY = pzo.centroid.northingM;
  const shift1 = advancePzoLine(state, "pzo_1");
  assert.equal(shift1.shifted, true);
  assert.equal(pzo.currentLineIndex, 1);
  assert.ok(pzo.centroid.northingM < firstCentroidY - 200, "ПЗО должен сместиться на южный рубеж");
  const shift2 = advancePzoLine(state, "pzo_1");
  assert.equal(shift2.shifted, false);
  assert.equal(shift2.reason, "max_shifts_reached");
});

// ---------------------------------------------------------------------------
// 2. Назначение подразделений разных родов (артиллерия, миномёты, ПТ, пехота) и контроль дальности
// ---------------------------------------------------------------------------
test("2. assignUnitsToFireZone: артиллерия, миномёты, ПТ/пехота, дальность и снятие", () => {
  // requirement change 2027-01-01: universal sandbox — explicit battle frame
  const state = createFireZonesState({ seed: 202, frame: { kind: "utm", zone: 36, hemisphere: "N" } });
  createFireZone(state, {
    id: "z_mix",
    type: "zso",
    triggerMode: "manual",
    vertices: [
      { x: 5000, y: 5000 },
      { x: 5300, y: 5000 },
      { x: 5300, y: 5300 },
      { x: 5000, y: 5300 },
    ],
  });

  const assigned = assignUnitsToFireZone(state, "z_mix", [
    { id: "bat_152", role: "artillery", assetId: "howitzer_152", position: { x: 5150, y: -3000 }, ammoRemaining: 40 },
    { id: "mort_120", role: "mortar", assetId: "mortar_120", position: { x: 5150, y: 1500 }, ammoRemaining: 30 },
    { id: "at_sqd", role: "at", position: { x: 5150, y: 3800 }, ammoRemaining: 12 },
    { id: "inf_far", role: "infantry", position: { x: 5150, y: 2000 }, ammoRemaining: 50 }, // > 900м — вне дальности
  ]);

  assert.equal(assigned.length, 4);
  const byId = Object.fromEntries(assigned.map((u) => [u.unitId, u]));
  assert.equal(byId.bat_152.inRange, true);
  assert.equal(byId.bat_152.readiness, "ready");
  assert.equal(byId.mort_120.inRange, true);
  assert.equal(byId.at_sqd.inRange, true);
  assert.equal(byId.inf_far.inRange, false);
  assert.equal(byId.inf_far.readiness, "out_of_range");
  assert.equal(byId.inf_far.outOfRangeReason, "above_max_range");

  assert.equal(unassignUnitFromFireZone(state, "z_mix", "inf_far"), true);
  assert.equal(state.zones.z_mix.assignedUnits.length, 3);
});

// ---------------------------------------------------------------------------
// 3. Режим manual: ожидание команды командира и открытие огня после триггера
// ---------------------------------------------------------------------------
test("3. triggerMode: manual — ждёт команду, затем открывает огонь", () => {
  // requirement change 2027-01-01: universal sandbox — explicit battle frame
  const state = createFireZonesState({ seed: 303, frame: { kind: "utm", zone: 36, hemisphere: "N" } });
  createFireZone(state, {
    id: "z_man",
    type: "zso",
    triggerMode: "manual",
    vertices: [
      { x: 4000, y: 4000 },
      { x: 4200, y: 4000 },
      { x: 4200, y: 4200 },
      { x: 4000, y: 4200 },
    ],
  });
  assignUnitsToFireZone(state, "z_man", [
    { id: "b1", role: "artillery", assetId: "howitzer_122", position: { x: 4100, y: 0 }, ammoRemaining: 30 },
  ]);
  planArtilleryFireMission(state, "z_man", {
    regime: "raid",
    intensity: "normal",
    ammoNormRounds: 16,
    durationTurns: 2,
    intervalTurns: 1,
    roundsPerBurst: 8,
  });

  // Ход 1: без команды — огонь не открывается
  const r1 = stepFireZonesTurn(state, { turn: 1 });
  assert.equal(r1.totalRoundsFired, 0);
  assert.equal(state.zones.z_man.status, "armed");

  // Подаём команду командира перед ходом 2
  triggerFireZoneManual(state, "z_man", 2);
  const r2 = stepFireZonesTurn(state, { turn: 2 });
  assert.equal(r2.totalRoundsFired, 8);
  assert.equal(r2.zoneReports[0].fired, true);
  assert.ok(r2.zoneReports[0].areaCoverageRatio > 0);
  assert.ok(r2.zoneReports[0].suppressionApplied > 0);
});

// ---------------------------------------------------------------------------
// 4. Режим TOT (Time-on-Target): 3 разные батареи, разные подлёты, одновременный приход
// ---------------------------------------------------------------------------
test("4. triggerMode: tot — 3 батареи на разных дальностях приходят строго одновременно в totSec", () => {
  const targetCentroid = { x: 10000, y: 10000 };
  const batteries = [
    { id: "mort_120", role: "mortar", assetId: "mortar_120", position: { x: 10000, y: 6500 } }, // 3500 м
    { id: "how_122", role: "artillery", assetId: "howitzer_122", position: { x: 10000, y: 2000 } }, // 8000 м
    { id: "how_152", role: "artillery", assetId: "howitzer_152", position: { x: 10000, y: -3000 } }, // 13000 м
  ];

  const totSec = 600;
  // requirement change 2027-01-01: universal sandbox — explicit battle frame
  const sched = computeTotSchedule(batteries, targetCentroid, totSec, { frame: { kind: "utm", zone: 36, hemisphere: "N" } });
  assert.equal(sched.totSec, 600);
  assert.equal(sched.schedule.length, 3);

  // Все 3 батареи имеют разное время подлёта и разную задержку выстрела
  const flights = new Set(sched.schedule.map((s) => s.flightTimeSec));
  const delays = new Set(sched.schedule.map((s) => s.fireDelaySec));
  assert.equal(flights.size, 3, "Подлётные времена трёх разных батарей должны различаться");
  assert.equal(delays.size, 3, "Задержки выстрела должны различаться");

  // Самая дальняя/долгая батарея стреляет первой с задержкой 0
  assert.equal(sched.schedule[0].fireDelaySec, 0);
  assert.equal(sched.schedule[0].flightTimeSec, sched.maxFlightTimeSec);

  // Все первые разрывы ложатся строго в totSec (погрешность 0)
  for (const s of sched.schedule) {
    assert.equal(s.impactSec, totSec);
    assert.equal(s.simultaneousOffsetSec, 0);
    assert.equal(Math.round((s.fireCommandSec + s.flightTimeSec) * 100) / 100, totSec);
  }

  // Интеграция с stepFireZonesTurn: ждёт totTurn = 2, затем бьёт синхронным налётом
  // requirement change 2027-01-01: universal sandbox — explicit battle frame
  const state = createFireZonesState({ seed: 404, frame: { kind: "utm", zone: 36, hemisphere: "N" } });
  createFireZone(state, {
    id: "z_tot",
    type: "zso",
    triggerMode: "tot",
    totTurn: 2,
    totSec: 600,
    vertices: [
      { x: 9850, y: 9850 },
      { x: 10150, y: 9850 },
      { x: 10150, y: 10150 },
      { x: 9850, y: 10150 },
    ],
  });
  assignUnitsToFireZone(state, "z_tot", batteries);
  planArtilleryFireMission(state, "z_tot", {
    regime: "raid",
    intensity: "normal",
    durationTurns: 1,
    roundsPerBurst: 4,
    ammoNormRounds: 12,
  });

  const t1 = stepFireZonesTurn(state, { turn: 1 });
  assert.equal(t1.totalRoundsFired, 0, "До totTurn огонь не приходит");
  assert.ok(t1.zoneReports[0].totSchedule, "График TOT рассчитан заранее");

  const t2 = stepFireZonesTurn(state, { turn: 2 });
  assert.equal(t2.totalRoundsFired, 12, "В totTurn приходят синхронные залпы всех 3 батарей");
  assert.equal(t2.zoneReports[0].firingUnitIds.length, 3);
  assert.equal(t2.zoneReports[0].status, "completed");
});

// ---------------------------------------------------------------------------
// 5. Режим enemy_entry + ROE (weapons_hold / weapons_tight / weapons_free) + приоритеты
// ---------------------------------------------------------------------------
test("5. triggerMode: enemy_entry — полигон, ROE (weapons_hold/tight/free) и приоритет целей", () => {
  const poly = [
    { x: 2000, y: 2000 },
    { x: 2400, y: 2000 },
    { x: 2400, y: 2400 },
    { x: 2000, y: 2400 },
  ];

  // 5a. Вне полигона — не стреляет; weapons_hold — блокирует; weapons_tight — ждёт подтверждённого
  // requirement change 2027-01-01: universal sandbox — explicit battle frame
  const state = createFireZonesState({ seed: 505, frame: { kind: "utm", zone: 36, hemisphere: "N" } });
  createFireZone(state, { id: "nzo_auto", type: "nzo", triggerMode: "enemy_entry", vertices: poly });
  assignUnitsToFireZone(state, "nzo_auto", [
    { id: "m1", role: "mortar", assetId: "mortar_120", position: { x: 2200, y: 0 }, ammoRemaining: 40 },
  ]);
  planArtilleryFireMission(state, "nzo_auto", {
    regime: "barrage",
    intensity: "normal",
    ammoNormRounds: 24,
    durationTurns: 4,
    roundsPerBurst: 6,
  });

  // Противник вне полигона
  const rOut = stepFireZonesTurn(state, {
    turn: 1,
    roe: "weapons_tight",
    enemies: [{ id: "e_out", side: "rf", position: { x: 3000, y: 2200 }, confirmed: true, targetClass: "tank" }],
  });
  assert.equal(rOut.totalRoundsFired, 0);

  // Противник в полигоне, но ROE = weapons_hold -> блокировка
  const rHold = stepFireZonesTurn(state, {
    turn: 2,
    roe: "weapons_hold",
    enemies: [{ id: "e_in", side: "rf", position: { x: 2200, y: 2200 }, confirmed: true, targetClass: "tank" }],
  });
  assert.equal(rHold.totalRoundsFired, 0);
  assert.equal(rHold.zoneReports[0].triggerBlockedReason, "roe_weapons_hold");

  // Неподтверждённый контакт в полигоне при weapons_tight -> блокировка
  const rUnconf = stepFireZonesTurn(state, {
    turn: 3,
    roe: "weapons_tight",
    enemies: [{ id: "e_unk", side: "rf", position: { x: 2200, y: 2200 }, confirmed: false, unidentified: true }],
  });
  assert.equal(rUnconf.totalRoundsFired, 0);
  assert.equal(rUnconf.zoneReports[0].triggerBlockedReason, "unconfirmed_under_weapons_tight");

  // Подтверждённый противник (танк + грузовик) в полигоне при weapons_tight -> автосрабатывание, танк выше по приоритету
  const rFire = stepFireZonesTurn(state, {
    turn: 4,
    roe: "weapons_tight",
    enemies: [
      { id: "e_truck", side: "rf", position: { x: 2150, y: 2150 }, confirmed: true, targetClass: "truck_soft" },
      { id: "e_tank", side: "rf", position: { x: 2250, y: 2250 }, confirmed: true, targetClass: "tank" },
    ],
  });
  assert.equal(rFire.totalRoundsFired, 6);
  assert.equal(rFire.targetEffects.length, 2);
  assert.equal(rFire.targetEffects[0].targetId, "e_tank", "Более приоритетная цель (танк) идёт первой");

  // 5b. weapons_free с engageAmbiguous: true — стреляет по неопознанному контакту
  // requirement change 2027-01-01: universal sandbox — explicit battle frame
  const stateFree = createFireZonesState({ seed: 506, frame: { kind: "utm", zone: 36, hemisphere: "N" } });
  createFireZone(stateFree, { id: "z_free", type: "zso", triggerMode: "enemy_entry", vertices: poly });
  assignUnitsToFireZone(stateFree, "z_free", [
    { id: "m2", role: "mortar", assetId: "mortar_120", position: { x: 2200, y: 0 }, ammoRemaining: 20 },
  ]);
  const rFree = stepFireZonesTurn(stateFree, {
    turn: 1,
    roe: { mode: "weapons_free", engageAmbiguous: true },
    enemies: [{ id: "e_amb", position: { x: 2200, y: 2200 }, confirmed: false, unidentified: true }],
  });
  assert.ok(rFree.totalRoundsFired > 0, "weapons_free должен открывать огонь по неопознанному контакту");
});

// ---------------------------------------------------------------------------
// 6. Все 3 режима (raid / methodical / barrage) x все 3 интенсивности (economical / normal / intensive)
// ---------------------------------------------------------------------------
test("6. Матрица 3 режима x 3 интенсивности: расход БК economical < normal < intensive", () => {
  assert.deepEqual(ARTILLERY_FIRE_REGIME_LIST, ["raid", "methodical", "barrage"]);
  assert.deepEqual(ARTILLERY_INTENSITY_MODE_LIST, ["economical", "normal", "intensive"]);

  const poly = [
    { x: 3000, y: 3000 },
    { x: 3300, y: 3000 },
    { x: 3300, y: 3300 },
    { x: 3000, y: 3300 },
  ];

  for (const regime of ARTILLERY_FIRE_REGIME_LIST) {
    const burns = {};
    const supps = {};
    for (const intensity of ARTILLERY_INTENSITY_MODE_LIST) {
      // requirement change 2027-01-01: universal sandbox — explicit battle frame
      const s = createFireZonesState({ seed: 600, frame: { kind: "utm", zone: 36, hemisphere: "N" } });
      createFireZone(s, { id: "z", type: "zso", triggerMode: "manual", vertices: poly });
      assignUnitsToFireZone(s, "z", [
        { id: "h1", role: "artillery", assetId: "howitzer_152", position: { x: 3150, y: -3000 }, ammoRemaining: 100 },
      ]);
      planArtilleryFireMission(s, "z", { regime, intensity, ammoNormRounds: 100, durationTurns: 2, intervalTurns: 1 });
      triggerFireZoneManual(s, "z", 1);
      const rep = stepFireZonesTurn(s, { turn: 1 });
      burns[intensity] = rep.totalRoundsFired;
      supps[intensity] = rep.zoneReports[0].suppressionApplied;
      assert.ok(rep.zoneReports[0].areaCoverageRatio > 0 && rep.zoneReports[0].areaCoverageRatio <= 1);
      assert.ok(rep.zoneReports[0].suppressionApplied > 0);
    }
    assert.ok(
      burns.economical < burns.normal && burns.normal < burns.intensive,
      `Режим ${regime}: ожидается economical (${burns.economical}) < normal (${burns.normal}) < intensive (${burns.intensive})`
    );
    assert.ok(
      supps.economical < supps.normal && supps.normal < supps.intensive,
      `Режим ${regime}: подавление должно расти с интенсивностью`
    );
  }
});

// ---------------------------------------------------------------------------
// 7. Норма расхода БК (ammoNormRounds), длительность (durationTurns) и периодичность (intervalTurns)
// ---------------------------------------------------------------------------
test("7. Жёсткий лимит ammoNormRounds (с обрезкой последнего залпа), durationTurns и intervalTurns", () => {
  const poly = [
    { x: 1000, y: 1000 },
    { x: 1200, y: 1000 },
    { x: 1200, y: 1200 },
    { x: 1000, y: 1200 },
  ];

  // 7a. Лимит нормы БК = 10 при залпе 6 -> ход 1: 6 сн., ход 2: обрезано до 4 сн., завершение ammo_norm_exhausted
  // requirement change 2027-01-01: universal sandbox — explicit battle frame
  const sNorm = createFireZonesState({ seed: 701, frame: { kind: "utm", zone: 36, hemisphere: "N" } });
  createFireZone(sNorm, { id: "z_norm", type: "zso", triggerMode: "manual", vertices: poly });
  assignUnitsToFireZone(sNorm, "z_norm", [
    { id: "h1", role: "artillery", assetId: "howitzer_122", position: { x: 1100, y: -2000 }, ammoRemaining: 50 },
  ]);
  planArtilleryFireMission(sNorm, "z_norm", {
    regime: "raid",
    intensity: "normal",
    roundsPerBurst: 6,
    ammoNormRounds: 10,
    durationTurns: 5,
    intervalTurns: 1,
  });
  triggerFireZoneManual(sNorm, "z_norm", 1);

  const n1 = stepFireZonesTurn(sNorm, { turn: 1 });
  assert.equal(n1.totalRoundsFired, 6);
  assert.equal(n1.zoneReports[0].ammoRemainingInNorm, 4);
  assert.equal(n1.zoneReports[0].status, "active");

  const n2 = stepFireZonesTurn(sNorm, { turn: 2 });
  assert.equal(n2.totalRoundsFired, 4, "Последний залп должен быть ровно обрезан до остатка нормы БК");
  assert.equal(n2.zoneReports[0].ammoRemainingInNorm, 0);
  assert.equal(n2.zoneReports[0].status, "completed");
  assert.equal(n2.zoneReports[0].completionReason, "ammo_norm_exhausted");

  const n3 = stepFireZonesTurn(sNorm, { turn: 3 });
  assert.equal(n3.totalRoundsFired, 0, "После исчерпания нормы БК стрельба не возобновляется");

  // 7b. Периодичность intervalTurns = 2 и длительность durationTurns = 4 (методический огонь)
  // requirement change 2027-01-01: universal sandbox — explicit battle frame
  const sMeth = createFireZonesState({ seed: 702, frame: { kind: "utm", zone: 36, hemisphere: "N" } });
  createFireZone(sMeth, { id: "z_meth", type: "zso", triggerMode: "manual", vertices: poly });
  assignUnitsToFireZone(sMeth, "z_meth", [
    { id: "h2", role: "artillery", assetId: "howitzer_122", position: { x: 1100, y: -2000 }, ammoRemaining: 50 },
  ]);
  planArtilleryFireMission(sMeth, "z_meth", {
    regime: "methodical",
    intensity: "normal",
    roundsPerBurst: 3,
    ammoNormRounds: 30,
    durationTurns: 4,
    intervalTurns: 2,
  });
  triggerFireZoneManual(sMeth, "z_meth", 1);

  const m1 = stepFireZonesTurn(sMeth, { turn: 1 }); // elapsed 0 % 2 === 0 -> залп (3)
  const m2 = stepFireZonesTurn(sMeth, { turn: 2 }); // elapsed 1 % 2 === 1 -> пауза (0)
  const m3 = stepFireZonesTurn(sMeth, { turn: 3 }); // elapsed 2 % 2 === 0 -> залп (3)
  const m4 = stepFireZonesTurn(sMeth, { turn: 4 }); // elapsed 3 % 2 === 1 -> пауза (0) + завершение duration_elapsed

  assert.equal(m1.totalRoundsFired, 3);
  assert.equal(m2.totalRoundsFired, 0);
  assert.equal(m2.zoneReports[0].isBurstTurn, false);
  assert.equal(m3.totalRoundsFired, 3);
  assert.equal(m4.totalRoundsFired, 0);
  assert.equal(m4.zoneReports[0].status, "completed");
  assert.equal(m4.zoneReports[0].completionReason, "duration_elapsed");
});

// ---------------------------------------------------------------------------
// 8. Детерминизм по seed и JSON round-trip (serializeFireZones / deserializeFireZones)
// ---------------------------------------------------------------------------
test("8. 100% детерминизм по seed и lossless JSON round-trip", () => {
  function runScenario(seed, useRoundTrip) {
    // requirement change 2027-01-01: universal sandbox — explicit battle frame
    let s = createFireZonesState({ seed, frame: { kind: "utm", zone: 36, hemisphere: "N" } });
    createFireZone(s, {
      id: "z_det",
      type: "pzo",
      triggerMode: "manual",
      vertices: [
        { x: 5000, y: 5000 },
        { x: 5300, y: 5000 },
        { x: 5300, y: 5200 },
        { x: 5000, y: 5200 },
      ],
      shiftVectorM: { dx: 0, dy: -200 },
      maxShifts: 2,
    });
    assignUnitsToFireZone(s, "z_det", [
      { id: "b1", role: "artillery", assetId: "howitzer_152", position: { x: 5150, y: -1000 }, ammoRemaining: 40 },
      { id: "m1", role: "mortar", assetId: "mortar_120", position: { x: 5150, y: 2000 }, ammoRemaining: 40 },
    ]);
    planArtilleryFireMission(s, "z_det", {
      regime: "barrage",
      intensity: "intensive",
      ammoNormRounds: 40,
      durationTurns: 3,
      intervalTurns: 1,
      pzoAutoShiftTurns: 1,
    });
    triggerFireZoneManual(s, "z_det", 1);

    const r1 = stepFireZonesTurn(s, {
      turn: 1,
      enemies: [{ id: "e1", side: "rf", position: { x: 5150, y: 5100 }, confirmed: true, targetClass: "ifv_apc" }],
    });

    if (useRoundTrip) {
      const json = serializeFireZones(s);
      s = deserializeFireZones(json);
      assert.equal(s.schema, CONCENTRATED_FIRE_SCHEMA);
      assert.equal(s.version, CONCENTRATED_FIRE_VERSION);
    }

    const r2 = stepFireZonesTurn(s, {
      turn: 2,
      enemies: [{ id: "e1", side: "rf", position: { x: 5150, y: 4900 }, confirmed: true, targetClass: "ifv_apc" }],
    });

    return { r1, r2, finalState: serializeFireZones(s) };
  }

  const runA = runScenario(4242, false);
  const runB = runScenario(4242, false);
  const runRoundTrip = runScenario(4242, true);

  assert.deepEqual(runA, runB, "Два прогона с одним seed должны быть побайтово идентичны");
  assert.deepEqual(runA, runRoundTrip, "JSON round-trip в середине сценария не должен менять детерминизм");
});

// ---------------------------------------------------------------------------
// 9. Статическая гигиена исходного кода
// ---------------------------------------------------------------------------
test("9. Статическая гигиена: 0 Math.random, 0 DOM, 0 запрещённой аббревиатуры", () => {
  const code = fs.readFileSync(SRC_PATH, "utf8");
  assert.equal(code.includes("Math." + "random("), false, "Запрещён Math.random");
  assert.equal(/\bwindow\b/.test(code), false, "Запрещён DOM (window)");
  assert.equal(/\bdocument\b/.test(code), false, "Запрещён DOM (document)");
  const forbidden = String.fromCharCode(83, 86, 79); // проверка без литерала в тесте
  const forbiddenRu = String.fromCharCode(1057, 1042, 1054);
  assert.equal(code.includes(forbidden), false, "Запрещённая латинская аббревиатура");
  assert.equal(code.includes(forbiddenRu), false, "Запрещённая кириллическая аббревиатура");
});

console.log(`\nИТОГО: ${passed} PASS, ${failed} FAIL`);
if (failed > 0) process.exit(1);
