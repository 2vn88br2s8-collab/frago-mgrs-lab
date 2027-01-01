// tests/squad_engineering_crossings.test.mjs — тесты инженерных переправ (WAR-52, ч. 2).
// Запуск: node tests/squad_engineering_crossings.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as C from "../src/engineering_crossings.js";
import { listCrossings } from "../src/battle_terrain_water.js";
import { spawnLocalSmokeScreen } from "../src/smoke_registry.js";
import { createRng } from "../src/rng.js";
import { latLonToUtm, utmToLatLon } from "../src/mgrs.js";
import { toMetricPoint } from "../src/engineering.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log("  PASS  " + name);
  } catch (e) {
    failed++;
    console.log("  FAIL  " + name + " :: " + String(e && e.stack ? e.stack : e).split("\n").slice(0, 8).join("\n        "));
  }
}

function makePt(lat, lon, dx = 0, dy = 0) {
  const u = latLonToUtm(lat, lon);
  const e = u.eastingM + dx;
  const n = u.northingM + dy;
  const ll = utmToLatLon(u.zone, u.hemisphere, e, n);
  return {
    zone: u.zone,
    hemisphere: u.hemisphere,
    eastingM: e,
    northingM: n,
    lat: ll.lat,
    lon: ll.lon,
  };
}

function makeRiver(id, pA, pB, extra = {}) {
  return {
    id,
    kind: "river",
    geometryType: "line",
    points: [
      { lat: pA.lat, lon: pA.lon },
      { lat: pB.lat, lon: pB.lon },
    ],
    widthM: 35,
    depthM: 2.4,
    currentMps: 1.2,
    bankSlopeDeg: 10,
    ...extra,
  };
}

function makeEngineerUnit(id, side, engType, pos, extra = {}) {
  const defaults = {
    pontoon: {
      engineeringEquipment: ["pontoon_park", "ferry_unit", "assault_boats", "earthmoving_tools", "mechanized_bridge_layer", "bridge_repair_kit"],
      engineeringVehicles: ["pontoon_carrier", "ferry_carrier", "boat_carrier", "engineer_vehicle", "bridge_layer_vehicle", "repair_crane"],
    },
    engineer: {
      engineeringEquipment: ["earthmoving_tools", "assault_boats", "mechanized_bridge_layer", "western_bridge_layer", "bridge_repair_kit"],
      engineeringVehicles: ["engineer_vehicle", "boat_carrier", "bridge_layer_vehicle", "armored_bridge_layer", "repair_crane"],
    },
    sapper: {
      engineeringEquipment: ["earthmoving_tools", "assault_boats"],
      engineeringVehicles: ["engineer_vehicle", "boat_carrier"],
    },
    bridge_layer: {
      engineeringEquipment: ["mechanized_bridge_layer", "western_bridge_layer"],
      engineeringVehicles: ["bridge_layer_vehicle", "armored_bridge_layer"],
    },
  };
  const d = defaults[engType] ?? defaults.engineer;
  return {
    id,
    side,
    alive: true,
    engineerType: engType,
    position: pos,
    suppression: 0,
    underFire: false,
    engineeringEquipment: [...d.engineeringEquipment],
    engineeringVehicles: [...d.engineeringVehicles],
    ...extra,
  };
}

function makeState(centerLat = 48.5, centerLon = 24.5, extra = {}) {
  const p0 = makePt(centerLat, centerLon, 0, 0);
  const seg = makeRiver("riv_1", makePt(centerLat, centerLon, 0, -200), makePt(centerLat, centerLon, 0, 200));
  return {
    turn: 1,
    turnDurationMin: 5,
    rng: createRng(20270101),
    terrainEnv: {
      waterSegments: [seg],
      waterCrossings: [],
    },
    fireSupport: {
      smokeScreens: [],
    },
    units: [],
    ...extra,
    _anchor: p0,
  };
}

// ---------------------------------------------------------------------------
// 1. Проверка таблицы данных data/engineering_crossings.json
// ---------------------------------------------------------------------------
test("Данные engineering_crossings.json содержат все типы переправ, источники/допущения и без запрещённых слов", () => {
  const raw = readFileSync(new URL("../data/engineering_crossings.json", import.meta.url), "utf8");
  const forbidden = "\u0411\u0420\u041e";
  assert.ok(!raw.includes(forbidden), "Найдено запрещённое сокращение в data/engineering_crossings.json");

  const expectedTypes = [
    "ford_prep",
    "assault_boats",
    "ferry",
    "pontoon_bridge",
    "mechanized_bridge",
    "western_bridge_layer",
    "bridge_repair",
  ];
  for (const t of expectedTypes) {
    const spec = C.getCrossingTypeSpec(t);
    assert.ok(spec, "Нет типа " + t);
    assert.ok(spec.labelRu && spec.labelRu.length > 0);
    assert.ok(Array.isArray(spec.requiredUnitTypes) && spec.requiredUnitTypes.length > 0);
    assert.ok(Array.isArray(spec.requiredEquipment) && spec.requiredEquipment.length > 0);
    assert.ok(Array.isArray(spec.requiredVehicles) && spec.requiredVehicles.length > 0);
    assert.ok(spec.maxGapWidthM > 0 && spec.maxCurrentMps > 0 && spec.maxBankSlopeDeg > 0);
    assert.ok(spec.throughputVehPerH > 0 && spec.capacityT > 0 && spec.hp > 0);
    assert.ok(spec.tag === "допущение" || typeof spec.source === "string");
  }
  assert.deepEqual(C.getCrossingTypeSpec("western_bridge_layer").sides, ["zsu"]);
});

// ---------------------------------------------------------------------------
// 2. Успешное наведение понтонного моста до registerCrossing
// ---------------------------------------------------------------------------
test("Успешное наведение понтонного моста: расход запаса, прогресс по ходам и registerCrossing", () => {
  const state = makeState(48.5, 24.5);
  const pos = state._anchor;
  const u = makeEngineerUnit("eng_pmp", "zsu", "pontoon", pos);
  state.units.push(u);

  const req = C.calcCrossingRequirements("pontoon_bridge", 35);
  // 2 береговых + ceil(35 / 6.75) = 2 + 6 = 8 звеньев
  assert.equal(req.stockRequired, 8);
  assert.equal(req.waitTimeS, 30);

  const start = C.startCrossingBuild(state, u.id, {
    type: "pontoon_bridge",
    position: pos,
    waterSegmentId: "riv_1",
  });
  assert.equal(start.ok, true, start.reasonRu || "");
  assert.equal(start.crossing.status, "building");
  assert.equal(u.bridgeParkStock.pontoonSections, 36 - 8);
  assert.equal(listCrossings(state).length, 0);

  // Прокручиваем ходы по 5 мин до завершения (buildTimeMin = 15 + 35*0.22 = 22.7 мин -> 5 ходов)
  let completed = false;
  for (let i = 0; i < 6; i++) {
    state.turn += 1;
    const step = C.stepCrossingsTurn(state);
    if (step.completed.length > 0) {
      completed = true;
      break;
    }
  }
  assert.equal(completed, true);

  const reg = listCrossings(state);
  assert.equal(reg.length, 1);
  assert.equal(reg[0].id, start.crossing.id);
  assert.equal(reg[0].type, "pontoon");
  assert.equal(reg[0].capacityT, 60);
  assert.equal(reg[0].throughput, 120);
  assert.equal(reg[0].waitTimeS, 30);
});

// ---------------------------------------------------------------------------
// 3. Отказы валидации (на русском языке, без расхода запаса)
// ---------------------------------------------------------------------------
test("Отказы на русском: неинженерное подразделение, неверный тип, нет имущества/техники, нет запаса, пределы преграды", () => {
  const state = makeState(48.5, 24.5);
  const pos = state._anchor;

  const inf = { id: "inf_1", side: "zsu", alive: true, role: "infantry", position: pos };
  const sapper = makeEngineerUnit("sap_1", "zsu", "sapper", pos);
  const rfBridge = makeEngineerUnit("rf_bl", "rf", "bridge_layer", pos);
  const noEquip = makeEngineerUnit("eng_noeq", "zsu", "pontoon", pos, { engineeringEquipment: [] });
  const noVeh = makeEngineerUnit("eng_noveh", "zsu", "pontoon", pos, { engineeringVehicles: [] });
  const noStock = makeEngineerUnit("eng_nostk", "zsu", "pontoon", pos, { bridgeParkStock: { pontoonSections: 2 } });
  const okPmp = makeEngineerUnit("eng_ok", "zsu", "pontoon", pos);
  C.ensureBridgeParkStock(okPmp);
  state.units.push(inf, sapper, rfBridge, noEquip, noVeh, noStock, okPmp);

  const r1 = C.startCrossingBuild(state, inf.id, { type: "ford_prep", position: pos, waterSegmentId: "riv_1" });
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, "not_engineer_unit");
  assert.match(r1.reasonRu, /инженерн/i);

  const r2 = C.startCrossingBuild(state, sapper.id, { type: "pontoon_bridge", position: pos, waterSegmentId: "riv_1" });
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, "wrong_engineer_unit_type");
  assert.match(r2.reasonRu, /требуется/i);

  const rSide = C.startCrossingBuild(state, rfBridge.id, { type: "western_bridge_layer", position: pos, widthM: 20, currentMps: 1, bankSlopeDeg: 10 });
  assert.equal(rSide.ok, false);
  assert.equal(rSide.reason, "unavailable_for_side");

  const r3 = C.startCrossingBuild(state, noEquip.id, { type: "pontoon_bridge", position: pos, waterSegmentId: "riv_1" });
  assert.equal(r3.ok, false);
  assert.equal(r3.reason, "missing_equipment");
  assert.match(r3.reasonRu, /имущество/i);

  const r4 = C.startCrossingBuild(state, noVeh.id, { type: "pontoon_bridge", position: pos, waterSegmentId: "riv_1" });
  assert.equal(r4.ok, false);
  assert.equal(r4.reason, "missing_vehicles");
  assert.match(r4.reasonRu, /техника/i);

  const r5 = C.startCrossingBuild(state, noStock.id, { type: "pontoon_bridge", position: pos, waterSegmentId: "riv_1" });
  assert.equal(r5.ok, false);
  assert.equal(r5.reason, "insufficient_stock");
  assert.equal(noStock.bridgeParkStock.pontoonSections, 2);

  // Слишком широкая преграда
  state.terrainEnv.waterSegments.push(makeRiver("riv_wide", pos, pos, { widthM: 300, currentMps: 1.0, bankSlopeDeg: 10, depthM: 2.5 }));
  const r6 = C.startCrossingBuild(state, okPmp.id, { type: "pontoon_bridge", position: pos, waterSegmentId: "riv_wide" });
  assert.equal(r6.ok, false);
  assert.equal(r6.reason, "gap_too_wide");

  // Слишком быстрое течение
  state.terrainEnv.waterSegments.push(makeRiver("riv_fast", pos, pos, { widthM: 30, currentMps: 4.0, bankSlopeDeg: 10, depthM: 2.5 }));
  const r7 = C.startCrossingBuild(state, okPmp.id, { type: "pontoon_bridge", position: pos, waterSegmentId: "riv_fast" });
  assert.equal(r7.ok, false);
  assert.equal(r7.reason, "current_too_fast");

  // Слишком крутой берег
  state.terrainEnv.waterSegments.push(makeRiver("riv_steep", pos, pos, { widthM: 30, currentMps: 1.0, bankSlopeDeg: 32, depthM: 2.5 }));
  const r8 = C.startCrossingBuild(state, okPmp.id, { type: "pontoon_bridge", position: pos, waterSegmentId: "riv_steep" });
  assert.equal(r8.ok, false);
  assert.equal(r8.reason, "bank_too_steep");

  // Слишком глубоко для брода
  const r9 = C.startCrossingBuild(state, okPmp.id, { type: "ford_prep", position: pos, waterSegmentId: "riv_1" });
  assert.equal(r9.ok, false);
  assert.equal(r9.reason, "water_too_deep");

  // Запас не расходовался ни на один отказ
  assert.equal(okPmp.bridgeParkStock.pontoonSections, 36);
});

// ---------------------------------------------------------------------------
// 4. Огонь и подавление замедляют/останавливают работу, дым снижает эффект огня
// ---------------------------------------------------------------------------
test("Огонь и подавление замедляют и останавливают наведение; дым на участке смягчает подавление", () => {
  const sCalm = makeState(48.5, 24.5);
  const sFire = makeState(48.5, 24.5);
  const sSmoke = makeState(48.5, 24.5);
  const sHalt = makeState(48.5, 24.5);

  const uCalm = makeEngineerUnit("u1", "zsu", "pontoon", sCalm._anchor);
  const uFire = makeEngineerUnit("u1", "zsu", "pontoon", sFire._anchor, { suppression: 45, underFire: true });
  const uSmoke = makeEngineerUnit("u1", "zsu", "pontoon", sSmoke._anchor, { suppression: 45, underFire: true });
  const uHalt = makeEngineerUnit("u1", "zsu", "pontoon", sHalt._anchor, { suppression: 80, underFire: true });

  sCalm.units.push(uCalm);
  sFire.units.push(uFire);
  sSmoke.units.push(uSmoke);
  sHalt.units.push(uHalt);

  spawnLocalSmokeScreen(sSmoke.fireSupport, {
    center: sSmoke._anchor,
    radiusM: 60,
    density: 0.9,
    remainingTurns: 3,
  });

  const spec = { type: "pontoon_bridge", position: sCalm._anchor, waterSegmentId: "riv_1" };
  C.startCrossingBuild(sCalm, "u1", spec);
  C.startCrossingBuild(sFire, "u1", spec);
  C.startCrossingBuild(sSmoke, "u1", spec);
  C.startCrossingBuild(sHalt, "u1", spec);

  const rCalm = C.stepCrossingsTurn(sCalm);
  const rFire = C.stepCrossingsTurn(sFire);
  const rSmoke = C.stepCrossingsTurn(sSmoke);
  const rHalt = C.stepCrossingsTurn(sHalt);

  assert.equal(rCalm.built[0].deltaMin, 5);
  assert.ok(rFire.built[0].deltaMin > 0 && rFire.built[0].deltaMin < rCalm.built[0].deltaMin, "Огонь должен замедлять работу");
  assert.ok(rSmoke.built[0].deltaMin > rFire.built[0].deltaMin, "Дым должен снижать влияние вражеского огня");
  assert.equal(rHalt.built.length, 0);
  assert.equal(rHalt.halted.length, 1);
  assert.equal(rHalt.halted[0].reason, "suppressed");
});

// ---------------------------------------------------------------------------
// 5. Уничтожение переправы огнём: removeCrossing, дым и детерминированные потери
// ---------------------------------------------------------------------------
test("Уничтожение переправы вызывает removeCrossing, наносит детерминированные потери по state.rng; дым снижает урон", () => {
  function runDestruction(withSmoke) {
    const state = makeState(48.5, 24.5, { rng: createRng(777) });
    const pos = state._anchor;
    const eng = makeEngineerUnit("eng_1", "zsu", "pontoon", pos);
    const onBridge = {
      id: "sq_crossing",
      side: "zsu",
      alive: true,
      position: pos,
      moverClass: "wheeled",
      suppression: 0,
      soldiers: Array.from({ length: 8 }, (_, i) => ({
        id: "sol_" + i,
        alive: true,
        status: "healthy",
        statuses: { suppression: 0 },
      })),
      vehicles: [{ id: "veh_1", damaged: false, destroyed: false }],
    };
    state.units.push(eng, onBridge);

    const started = C.startCrossingBuild(state, eng.id, { type: "pontoon_bridge", position: pos, waterSegmentId: "riv_1" });
    for (let i = 0; i < 6; i++) C.stepCrossingsTurn(state);
    assert.equal(listCrossings(state).length, 1);

    if (withSmoke) {
      spawnLocalSmokeScreen(state.fireSupport, { center: pos, radiusM: 60, density: 0.85, remainingTurns: 2 });
    }

    const hit1 = C.applyIndirectFireToCrossings(state, [{ position: pos }], { source: "artillery", lethality: 1 });
    const dmg1 = hit1.results[0].damageApplied;

    // Добиваем авиаударом, когда подразделение на переправе
    const crossing = state.engineering.crossings[0];
    crossing.unitsOnCrossing.push(onBridge.id);
    const kill = C.applyCrossingDamage(state, started.crossing.id, { source: "air", damage: 250 }, { ignoreSmoke: true });
    return { dmg1, kill, remainingRegistered: listCrossings(state).length, unitAfter: onBridge };
  }

  const a = runDestruction(false);
  const b = runDestruction(false);
  const smoked = runDestruction(true);

  assert.ok(smoked.dmg1 < a.dmg1, "Дым должен снижать урон по переправе");
  assert.equal(a.kill.destroyed, true);
  assert.equal(a.kill.removedFromRegistry, true);
  assert.equal(a.remainingRegistered, 0);
  assert.equal(a.kill.losses.length, 1);
  assert.ok(a.kill.losses[0].kia + a.kill.losses[0].wounded + a.kill.losses[0].vehiclesDamaged > 0);
  assert.ok(a.unitAfter.suppression > 0);

  // Детерминизм при одинаковом seed
  assert.deepEqual(a.kill.losses, b.kill.losses);
});

// ---------------------------------------------------------------------------
// 6. Разборка переправы возвращает запас после времени свёртывания
// ---------------------------------------------------------------------------
test("Разборка переправы снимает её с реестра и возвращает запас мостового парка после recoveryTimeMin", () => {
  const state = makeState(48.5, 24.5);
  const pos = state._anchor;
  const u = makeEngineerUnit("eng_bl", "zsu", "bridge_layer", pos);
  state.units.push(u);

  const started = C.startCrossingBuild(state, u.id, {
    type: "western_bridge_layer",
    position: pos,
    widthM: 20,
    currentMps: 1.5,
    bankSlopeDeg: 12,
  });
  assert.equal(started.ok, true);
  assert.equal(u.bridgeParkStock.westernBridgeSpans, 1); // было 2, списан 1

  // Сборка ~ 2 + 20*0.2 = 6 мин -> 2 хода по 5 мин
  C.stepCrossingsTurn(state);
  C.stepCrossingsTurn(state);
  assert.equal(listCrossings(state).length, 1);

  const dis = C.startCrossingDismantle(state, u.id, started.crossing.id);
  assert.equal(dis.ok, true);
  assert.equal(dis.crossing.status, "dismantling");
  assert.equal(listCrossings(state).length, 0);
  assert.equal(u.bridgeParkStock.westernBridgeSpans, 1); // пока не возвращён

  // recoveryTimeMin = 8 мин -> 2 хода по 5 мин
  const s1 = C.stepCrossingsTurn(state);
  assert.equal(s1.dismantled.length, 0);
  assert.equal(u.bridgeParkStock.westernBridgeSpans, 1);

  const s2 = C.stepCrossingsTurn(state);
  assert.equal(s2.dismantled.length, 1);
  assert.equal(s2.dismantled[0].stockReturned, 1);
  assert.equal(u.bridgeParkStock.westernBridgeSpans, 2);
});

// ---------------------------------------------------------------------------
// 7. Очередь и пропускная способность (согласовано с waitTimeS)
// ---------------------------------------------------------------------------
test("Очередь на переправе учитывает пропускную способность (waitTimeS), классы техники и грузоподъёмность", () => {
  const state = makeState(48.5, 24.5);
  const pos = state._anchor;
  const eng = makeEngineerUnit("eng_ferry", "zsu", "pontoon", pos);
  const v1 = { id: "v1", side: "zsu", alive: true, moverClass: "tracked", massT: 45, position: pos };
  const v2 = { id: "v2", side: "zsu", alive: true, moverClass: "wheeled", massT: 14, position: pos };
  const vHeavy = { id: "v_heavy", side: "zsu", alive: true, moverClass: "tracked", massT: 75, position: pos };
  state.units.push(eng, v1, v2, vHeavy);

  const started = C.startCrossingBuild(state, eng.id, { type: "ferry", position: pos, waterSegmentId: "riv_1" });
  for (let i = 0; i < 4; i++) C.stepCrossingsTurn(state);

  const reg = listCrossings(state)[0];
  assert.equal(reg.waitTimeS, 300); // 3600 / 12 = 300 с

  const heavyRes = C.enqueueUnitAtCrossing(state, started.crossing.id, vHeavy.id);
  assert.equal(heavyRes.ok, false);
  assert.equal(heavyRes.reason, "exceeds_capacity");

  const q1 = C.enqueueUnitAtCrossing(state, started.crossing.id, v1.id);
  const q2 = C.enqueueUnitAtCrossing(state, started.crossing.id, v2.id);
  assert.equal(q1.ok, true);
  assert.equal(q1.waitTimeS, reg.waitTimeS);
  assert.equal(q1.estimatedWaitS, 300);
  assert.equal(q2.estimatedWaitS, 600);

  // За ход 5 мин при 12 ед./ч проходит ровно 1 единица
  const step1 = C.stepCrossingsTurn(state);
  assert.deepEqual(step1.queueAdvanced[0].crossedUnitIds, ["v1"]);
  assert.equal(step1.queueAdvanced[0].remaining, 1);

  const step2 = C.stepCrossingsTurn(state);
  assert.deepEqual(step2.queueAdvanced[0].crossedUnitIds, ["v2"]);
  assert.equal(step2.queueAdvanced[0].remaining, 0);
});

// ---------------------------------------------------------------------------
// 8. Туман войны (FOW): противник не видит переправу до обнаружения сенсорами
// ---------------------------------------------------------------------------
test("FOW: переправа скрыта от противника до обнаружения сенсорной моделью (Known != Actual)", () => {
  const state = makeState(48.5, 24.5);
  const pos = state._anchor;
  const eng = makeEngineerUnit("eng_zsu", "zsu", "pontoon", pos);
  // Наблюдатель РФ далеко (12 км — за пределами визуального обнаружения)
  const rfFar = {
    id: "rf_obs",
    side: "rf",
    alive: true,
    position: makePt(48.5, 24.5, 12000, 0),
    optics: ["naked_eye"],
  };
  state.units.push(eng, rfFar);

  C.startCrossingBuild(state, eng.id, { type: "pontoon_bridge", position: pos, waterSegmentId: "riv_1" });

  // Свои видят сразу, противник — нет
  assert.equal(C.getKnownCrossingsForSide(state, "zsu").length, 1);
  assert.equal(C.getKnownCrossingsForSide(state, "rf").length, 0);

  // Разведка издалека не обнаруживает
  const detFar = C.evaluateCrossingDetection(state, "rf");
  assert.equal(detFar.detectedIds.length, 0);
  assert.equal(C.getKnownCrossingsForSide(state, "rf").length, 0);

  // Перемещаем наблюдателя РФ на 400 м в прямой видимости
  rfFar.position = makePt(48.5, 24.5, 400, 0);
  const detNear = C.evaluateCrossingDetection(state, "rf");
  assert.equal(detNear.newlyDetectedIds.length, 1);

  const rfKnown = C.getKnownCrossingsForSide(state, "rf");
  assert.equal(rfKnown.length, 1);
  assert.equal(rfKnown[0].stockConsumed, undefined, "Внутренний запас строителя не должен утекать противнику");
});

// ---------------------------------------------------------------------------
// 9. Совместимость со старыми сохранениями без crossings
// ---------------------------------------------------------------------------
test("Совместимость со старыми сохранениями без state.engineering и без crossings", () => {
  const oldSave = { turn: 3, units: [] };
  assert.deepEqual(C.getKnownCrossingsForSide(oldSave, "zsu"), []);
  const step = C.stepCrossingsTurn(oldSave);
  assert.equal(step.completed.length, 0);
  assert.equal(step.built.length, 0);
});

// ---------------------------------------------------------------------------
// 10. Универсальность по району: другие зоны UTM и южное полушарие
// ---------------------------------------------------------------------------
test("Универсальность по району: зоны 18N, 56S и 36S без привязки к зоне 36N", () => {
  const zones = [
    { name: "18N", lat: 40.71, lon: -74.0, expectedZone: 18, expectedHemi: "N" },
    { name: "56S", lat: -33.86, lon: 151.2, expectedZone: 56, expectedHemi: "S" },
    { name: "36S", lat: -20.0, lon: 33.0, expectedZone: 36, expectedHemi: "S" },
  ];
  for (const z of zones) {
    const state = makeState(z.lat, z.lon);
    const pos = state._anchor;
    assert.equal(pos.zone, z.expectedZone, z.name);
    assert.equal(pos.hemisphere, z.expectedHemi, z.name);

    const eng = makeEngineerUnit("eng_" + z.name, "zsu", "bridge_layer", pos);
    state.units.push(eng);

    const start = C.startCrossingBuild(state, eng.id, {
      type: "mechanized_bridge",
      polyline: [makePt(z.lat, z.lon, -10, 0), makePt(z.lat, z.lon, 10, 0)],
      widthM: 20,
      currentMps: 1.0,
      bankSlopeDeg: 10,
      depthM: 2.0,
    });
    assert.equal(start.ok, true, z.name + ": " + (start.reasonRu || ""));
    assert.equal(start.crossing.polyline[0].zone, z.expectedZone);
    assert.equal(start.crossing.polyline[0].hemisphere, z.expectedHemi);

    for (let i = 0; i < 8; i++) C.stepCrossingsTurn(state);
    const reg = listCrossings(state);
    assert.equal(reg.length, 1, z.name);
    assert.equal(reg[0].type, "avlb");

    const dmg = C.applyCrossingDamage(state, start.crossing.id, { source: "air", damage: 300 });
    assert.equal(dmg.destroyed, true, z.name);
    assert.equal(listCrossings(state).length, 0, z.name);
  }
});

test("UTM hemisphere: only explicit N or S is accepted", () => {
  const base = { zone: 18, eastingM: 500000, northingM: 4500000 };
  assert.equal(toMetricPoint({ ...base, hemisphere: "N" }).hemisphere, "N");
  assert.equal(toMetricPoint({ ...base, hemisphere: "S" }).hemisphere, "S");
  for (const bad of ["n", "s", "north", "X", ""]) {
    assert.throws(() => toMetricPoint({ ...base, hemisphere: bad }), /полушарие/, String(bad));
  }
});

console.log(`\n=== squad_engineering_crossings.test.mjs: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
