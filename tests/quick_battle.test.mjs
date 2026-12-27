// tests/quick_battle.test.mjs — Полный набор тестов для Блока 10 (Quick Battle Generator)
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  QUICK_BATTLE_SCHEMA,
  QUICK_BATTLE_VERSION,
  FLOT_POLYLINE,
  FLOT_SECTORS,
  FORCE_ECHELONS,
  REINFORCEMENT_OPTIONS,
  REINFORCEMENT_IDS,
  QUICK_BATTLE_TASKS,
  WEATHER_PRESETS,
  TIME_OF_DAY_PRESETS,
  pickFlotPoint,
  pickFlotPointByClick,
  pickFlotSector,
  buildQuickBattleForce,
  autoSelectEnemyForce,
  generateQuickBattle,
  serializeQuickBattle,
  deserializeQuickBattle,
} from "../src/quick_battle.js";
import { parseMgrs, latLonToMgrs } from "../src/mgrs.js";
import { getSoilAtLatLon } from "../src/theater_soil_map.js";
import { createGameState } from "../src/turn_engine.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_PATH = path.resolve(__dirname, "../src/quick_battle.js");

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
// 1. FLOT_SECTORS и pickFlotSector (random, named, customCenter)
// ---------------------------------------------------------------------------
test("1. FLOT_SECTORS: валидные MGRS, lat/lon и согласованность грунтов с theater_soil_map", () => {
  assert.ok(FLOT_SECTORS.length >= 9, "Ожидается не менее 9 участков ЛБС");
  for (const s of FLOT_SECTORS) {
    assert.ok(typeof s.id === "string" && s.id.length > 0);
    assert.ok(typeof s.nameRu === "string" && s.nameRu.length > 0);
    assert.ok(Number.isFinite(s.lat) && Number.isFinite(s.lon));
    const parsed = parseMgrs(s.mgrs);
    assert.equal(parsed.normalized, s.mgrs);
    assert.equal(latLonToMgrs(s.lat, s.lon, 1), s.mgrs);
    const soil = getSoilAtLatLon(s.lat, s.lon);
    assert.equal(s.soilType, soil.soilClass, `Грунт участка ${s.id} должен совпадать с theater_soil_map`);
    assert.ok(s.aoWidthM >= 5000 && s.aoDepthM >= 4000);
    assert.ok(s.flotBearingDeg >= 0 && s.flotBearingDeg < 360);
  }
});

test("2. pickFlotSector: random детерминирован по seed, named и customCenter ({lat,lon}, {mgrs}, string)", () => {
  const r1 = pickFlotSector({ sectorId: "random", seed: 777 });
  const r2 = pickFlotSector({ sectorId: "random", seed: 777 });
  assert.deepEqual(r1, r2);
  assert.equal(r1.source, "random_sector");

  // Разные seed должны выбирать разные участки хотя бы на серии
  const seen = new Set();
  for (let i = 1; i <= 25; i++) seen.add(pickFlotSector({ sectorId: "random", seed: i * 97 }).id);
  assert.ok(seen.size >= 4, "Случайный выбор должен покрывать разные участки ЛБС");

  const named = pickFlotSector({ sectorId: "pokrovsk" });
  assert.equal(named.id, "pokrovsk");
  assert.equal(named.source, "named_sector");

  const customLL = pickFlotSector({ customCenter: { lat: 48.45, lon: 37.55 } });
  assert.equal(customLL.source, "custom_center");
  assert.equal(customLL.mgrs, latLonToMgrs(48.45, 37.55, 1));
  assert.equal(customLL.soilType, getSoilAtLatLon(48.45, 37.55).soilClass);

  const customMgrsObj = pickFlotSector({ customCenter: { mgrs: customLL.mgrs } });
  assert.equal(customMgrsObj.mgrs, customLL.mgrs);
  assert.equal(customMgrsObj.soilType, customLL.soilType);

  const customMgrsStr = pickFlotSector({ customCenter: customLL.mgrs });
  assert.equal(customMgrsStr.mgrs, customLL.mgrs);

  assert.throws(() => pickFlotSector({ sectorId: "nonexistent_sector" }), RangeError);
});

// ---------------------------------------------------------------------------
// 2. FLOT_POLYLINE и pickFlotPoint / pickFlotPointByClick
// ---------------------------------------------------------------------------
test("3. FLOT_POLYLINE непрерывность и pickFlotPoint / pickFlotPointByClick по всей линии от севера до юга", () => {
  assert.ok(FLOT_POLYLINE.length >= 12, "Полилиния ЛБС должна покрывать северную границу и всю ЛБС");
  assert.equal(pickFlotPointByClick, pickFlotPoint);

  for (const wp of FLOT_POLYLINE) {
    assert.equal(parseMgrs(wp.mgrs).normalized, wp.mgrs);
  }

  // Произвольные клики по карте: Житомирщина, Черниговщина, Сумщина, Харьковщина, Покровск, Запорожье, Херсон
  const clicks = [
    { label: "Северная граница (Житомир/Киев)", lat: 51.25, lon: 29.30, expectSegMax: 2 },
    { label: "Северная граница (Чернигов)", lat: 51.80, lon: 32.10, expectSegMax: 4 },
    { label: "Сумское направление", lat: 51.05, lon: 34.80, expectSegMin: 3, expectSegMax: 5 },
    { label: "Харьков — Купянск", lat: 49.95, lon: 37.10, expectSegMin: 4, expectSegMax: 7 },
    { label: "Донбасс (Покровск — Угледар)", lat: 48.05, lon: 37.10, expectSegMin: 8, expectSegMax: 10 },
    { label: "Запорожье (Орехов)", lat: 47.65, lon: 35.75, expectSegMin: 10, expectSegMax: 12 },
    { label: "Херсон / Днепр", lat: 46.85, lon: 32.85, expectSegMin: 11, expectSegMax: 12 },
  ];

  for (const c of clicks) {
    const p = pickFlotPointByClick(c.lat, c.lon);
    assert.equal(p.source, "flot_click");
    assert.ok(Number.isFinite(p.lat) && Number.isFinite(p.lon));
    assert.equal(parseMgrs(p.mgrs).normalized, p.mgrs);
    assert.ok(p.flotBearingDeg >= 0 && p.flotBearingDeg < 360);
    assert.ok(p.distanceToFlotM >= 0 && p.distanceToFlotM < 120000, `Слишком большая дистанция для ${c.label}: ${p.distanceToFlotM}`);
    assert.ok(p.t >= 0 && p.t <= 1);
    assert.equal(p.soilType, getSoilAtLatLon(p.lat, p.lon).soilClass);
    assert.ok(typeof p.regionRu === "string" && p.regionRu.length > 0);
    if (c.expectSegMin !== undefined) assert.ok(p.segmentIndex >= c.expectSegMin, `${c.label}: seg ${p.segmentIndex}`);
    if (c.expectSegMax !== undefined) assert.ok(p.segmentIndex <= c.expectSegMax, `${c.label}: seg ${p.segmentIndex}`);
  }

  // Интеграция с pickFlotSector({ clickPoint })
  const viaSector = pickFlotSector({ clickPoint: { lat: 48.10, lon: 37.05 } });
  assert.equal(viaSector.source, "flot_click");
  assert.equal(viaSector.mgrs, pickFlotPoint(48.10, 37.05).mgrs);
});

// ---------------------------------------------------------------------------
// 3. Все 3 масштаба (FORCE_ECHELONS) и живые бойцы soldier_model.js
// ---------------------------------------------------------------------------
test("4. FORCE_ECHELONS (squad, platoon, company) для ЗСУ и ВС РФ: бойцы soldier_model.js без портретов и скрытых бонусов", () => {
  const expectedMinUnits = { squad: 1, platoon: 4, company: 10 };
  for (const side of ["zsu", "rf"]) {
    for (const echelon of ["squad", "platoon", "company"]) {
      const f = buildQuickBattleForce({
        side,
        echelon,
        reinforcements: [],
        anchor: { lat: 48.25, lon: 37.38 },
        flotBearingDeg: 215,
        seed: 42,
      });
      assert.equal(f.side, side);
      assert.equal(f.echelon, echelon);
      assert.equal(f.hiddenBonuses, false);
      assert.equal(f.units.length, expectedMinUnits[echelon]);
      assert.ok(f.totalSoldiers > 0);

      for (const u of f.units) {
        assert.equal(u.side, side);
        assert.equal(u.hiddenBonuses, false);
        assert.ok(u.oodaSec > 0 && Number.isFinite(u.oodaSec), "OODA должен быть вычислен");
        assert.ok(Number.isFinite(u.eastingM) && Number.isFinite(u.northingM), "Координаты UTM должны быть конечными числами");
        assert.ok(Array.isArray(u.soldiers) && u.soldiers.length > 0);
        for (const s of u.soldiers) {
          assert.ok(s.rankId && s.rankTitleRu, "Звание бойца обязательно");
          assert.ok(s.equipment && s.equipment.ifak && typeof s.equipment.ifak === "object", "IFAK обязателен");
          if (s.isPlatoonMedic) assert.ok(s.equipment.clsBag && typeof s.equipment.clsBag === "object", "CLS-сумка медика обязательна");
          assert.ok(s.serviceType, "serviceType обязателен");
          assert.equal(s.portrait, undefined, "Портреты запрещены");
          assert.equal(s.avatar, undefined, "Аватары запрещены");
        }
      }
    }
  }
});

// ---------------------------------------------------------------------------
// 4. Все 5 модульных усилений (REINFORCEMENT_OPTIONS)
// ---------------------------------------------------------------------------
test("5. REINFORCEMENT_OPTIONS (armor, artillery, uav, ew, engineering) по отдельности и вместе", () => {
  assert.deepEqual([...REINFORCEMENT_IDS].sort(), ["armor", "artillery", "engineering", "ew", "uav"]);

  for (const rId of REINFORCEMENT_IDS) {
    const f = buildQuickBattleForce({
      side: "zsu",
      echelon: "squad",
      reinforcements: [rId],
      anchor: { lat: 48.59, lon: 37.85 },
      flotBearingDeg: 205,
      seed: 101,
    });
    assert.equal(f.units.length, 2, `Отделение + ${rId} должно давать 2 юнита`);
    const reinfUnit = f.units.find((u) => u.reinforcementType === rId);
    assert.ok(reinfUnit, `Юнит усиления ${rId} не найден`);
    assert.ok(reinfUnit.soldiers.length > 0);
  }

  const allReinf = buildQuickBattleForce({
    side: "rf",
    echelon: "platoon",
    reinforcements: [...REINFORCEMENT_IDS],
    anchor: { lat: 48.59, lon: 37.85 },
    flotBearingDeg: 205,
    seed: 102,
  });
  assert.equal(allReinf.units.length, 4 + 5);
  assert.equal(allReinf.reinforcements.length, 5);
});

// ---------------------------------------------------------------------------
// 5. Автоподбор противника (autoSelectEnemyForce, enemyAuto: true) и ручной override
// ---------------------------------------------------------------------------
test("6. autoSelectEnemyForce и enemyAuto: true по умолчанию + ручной enemyOverride / enemyAuto: false", () => {
  const steppeSector = pickFlotSector({ sectorId: "zaporizhzhia_orikhiv" });
  const urbanSector = pickFlotSector({ sectorId: "chasiv_yar_bakhmut" });

  // Подготовленная оборона: противник-наступающий крупнее игрока (до 3:1) с броней и артиллерией
  const defEnemy = autoSelectEnemyForce(
    { side: "zsu", echelon: "platoon", reinforcements: ["engineering"] },
    steppeSector,
    "prepared_defense",
    55
  );
  assert.equal(defEnemy.side, "rf");
  assert.equal(defEnemy.echelon, "company");
  assert.equal(defEnemy.ratioTarget, "3:1");
  assert.ok(defEnemy.reinforcements.includes("armor"));
  assert.ok(defEnemy.reinforcements.includes("artillery"));
  assert.equal(defEnemy.hiddenBonuses, false);

  // Встречный бой: паритет 1:1
  const meetEnemy = autoSelectEnemyForce(
    { side: "zsu", echelon: "platoon", reinforcements: ["uav"] },
    urbanSector,
    "meeting_engagement",
    55
  );
  assert.equal(meetEnemy.echelon, "platoon");
  assert.equal(meetEnemy.ratioTarget, "1:1");

  // Планомерное наступление: противник в обороне с инженеркой и артиллерией
  const atkEnemy = autoSelectEnemyForce(
    { side: "zsu", echelon: "platoon", reinforcements: ["armor", "uav"] },
    urbanSector,
    "deliberate_attack",
    55
  );
  assert.ok(atkEnemy.reinforcements.includes("engineering"));
  assert.ok(atkEnemy.reinforcements.includes("artillery"));

  // Детерминизм autoSelectEnemyForce
  assert.deepEqual(
    autoSelectEnemyForce({ side: "zsu", echelon: "squad", reinforcements: [] }, steppeSector, "recon_in_force", 99),
    autoSelectEnemyForce({ side: "zsu", echelon: "squad", reinforcements: [] }, steppeSector, "recon_in_force", 99)
  );

  // В generateQuickBattle по умолчанию enemyAuto === true
  const autoBattle = generateQuickBattle({
    seed: 55,
    sectorId: "zaporizhzhia_orikhiv",
    playerSide: "zsu",
    playerEchelon: "platoon",
    playerReinforcements: ["engineering"],
    taskId: "prepared_defense",
  });
  assert.equal(autoBattle.enemyAuto, true);
  assert.equal(autoBattle.forces.rf.echelon, "company");

  // Ручное переопределение через enemyAuto: false + enemyOverride
  const manualBattle = generateQuickBattle({
    seed: 55,
    sectorId: "zaporizhzhia_orikhiv",
    playerSide: "zsu",
    playerEchelon: "platoon",
    playerReinforcements: ["engineering"],
    enemyAuto: false,
    enemyOverride: { echelon: "squad", reinforcements: ["ew"] },
    taskId: "prepared_defense",
  });
  assert.equal(manualBattle.enemyAuto, false);
  assert.equal(manualBattle.forces.rf.echelon, "squad");
  assert.deepEqual(manualBattle.forces.rf.reinforcements, ["ew"]);
  assert.equal(manualBattle.enemySelection.autoSelected, false);
});

// ---------------------------------------------------------------------------
// 6. Все 6 доктринальных задач (QUICK_BATTLE_TASKS) + погода + время суток
// ---------------------------------------------------------------------------
test("7. Все 6 доктринальных задач (QUICK_BATTLE_TASKS), равные правила подготовки и MDMP-интеграция", () => {
  const expectedTasks = [
    "meeting_engagement",
    "deliberate_attack",
    "hasty_attack",
    "prepared_defense",
    "hasty_defense",
    "recon_in_force",
  ];
  assert.deepEqual(Object.keys(QUICK_BATTLE_TASKS).sort(), expectedTasks.sort());

  for (const taskId of expectedTasks) {
    const sc = generateQuickBattle({
      seed: 303,
      sectorId: "kupiansk",
      playerSide: "zsu",
      playerEchelon: "squad",
      taskId,
    });
    assert.equal(sc.mode, "doctrinal");
    assert.equal(sc.task.id, taskId);
    assert.equal(sc.hiddenBonuses, false);
    assert.equal(sc.prepBudget.equalRules, true);
    assert.equal(sc.prepBudget.bySide.zsu, sc.prepBudget.bySide.rf);
    assert.equal(sc.mdmpConfig.plans.zsu.prepBudgetMin, sc.mdmpConfig.plans.rf.prepBudgetMin);
    assert.equal(sc.mdmpConfig.plans.zsu.hiddenBonuses, false);
    assert.ok(sc.summaryRu.includes(QUICK_BATTLE_TASKS[taskId].labelRu));
  }
});

test("8. Все 7 пресетов погоды + все 4 времени суток + moonPhase / ветер / температура", () => {
  const weathers = ["clear", "overcast", "fog", "rain", "heavy_rain", "snow", "storm"];
  const tods = ["dawn", "day", "dusk", "night"];
  assert.deepEqual(Object.keys(WEATHER_PRESETS).sort(), [...weathers].sort());
  assert.deepEqual(Object.keys(TIME_OF_DAY_PRESETS).sort(), [...tods].sort());

  for (const w of weathers) {
    const sc = generateQuickBattle({ seed: 11, sectorId: "pokrovsk", playerEchelon: "squad", weather: w });
    assert.equal(sc.environment.weatherId, w);
    assert.equal(sc.weather, w);
    assert.ok(sc.environment.visibilityMult > 0 && sc.environment.visibilityMult <= 1);
  }

  for (const tod of tods) {
    const sc = generateQuickBattle({
      seed: 12,
      sectorId: "pokrovsk",
      playerEchelon: "squad",
      timeOfDay: tod,
      moonPhase: 0.85,
      windSpeedMs: 7.5,
      windDirDeg: 270,
      temperatureC: -2,
    });
    assert.equal(sc.environment.timeOfDay, tod);
    assert.equal(sc.light, tod);
    assert.equal(sc.environment.moonPhase, 0.85);
    assert.equal(sc.environment.windSpeedMs, 7.5);
    assert.equal(sc.environment.windDirDeg, 270);
    assert.equal(sc.environment.temperatureC, -2);
  }
});

// ---------------------------------------------------------------------------
// 7. Расстановка по разные стороны ЛБС + загрузка в turn_engine (createGameState)
// ---------------------------------------------------------------------------
test("9. Расстановка ЗСУ и ВС РФ строго по разные стороны ЛБС + совместимость с createGameState", () => {
  const sectorsToCheck = ["northern_chernihiv", "pokrovsk", "kherson_dnipro"];
  for (const secId of sectorsToCheck) {
    const sc = generateQuickBattle({
      seed: 2026,
      sectorId: secId,
      playerSide: "zsu",
      playerEchelon: "platoon",
      playerReinforcements: ["uav", "artillery"],
      taskId: "meeting_engagement",
    });

    const center = sc.flot.center;
    const rad = (sc.flot.normalZsuDeg * Math.PI) / 180;
    const nx = Math.sin(rad);
    const ny = Math.cos(rad);
    const cosLat = Math.cos((center.lat * Math.PI) / 180);

    for (const u of sc.units) {
      const dx = (u.position.lon - center.lon) * cosLat * 111319.49;
      const dy = (u.position.lat - center.lat) * 111132.92;
      const signedDist = dx * nx + dy * ny;
      if (u.side === "zsu") {
        assert.ok(signedDist > 100, `Юнит ЗСУ ${u.id} на участке ${secId} должен быть на стороне ЗСУ (dist=${signedDist})`);
      } else {
        assert.ok(signedDist < -100, `Юнит ВС РФ ${u.id} на участке ${secId} должен быть на стороне РФ (dist=${signedDist})`);
      }
      assert.equal(parseMgrs(u.mgrs).normalized, u.mgrs);
    }

    // Smoke-проверка прямой загрузки в turn_engine.createGameState
    const gs = createGameState(sc);
    assert.equal(gs.units.length, sc.units.length);
    assert.equal(gs.playerSide, "zsu");
    assert.ok(gs.doctrineConfig && gs.doctrineState);
  }
});

// ---------------------------------------------------------------------------
// 8. Детерминизм, JSON round-trip и гигиена исходного кода
// ---------------------------------------------------------------------------
test("10. 100% детерминизм по seed + JSON round-trip (serializeQuickBattle / deserializeQuickBattle)", () => {
  const a = generateQuickBattle({
    seed: 987654,
    sectorId: "random",
    playerSide: "zsu",
    playerEchelon: "platoon",
    playerReinforcements: ["armor", "uav"],
    taskId: "deliberate_attack",
    weather: "rain",
    timeOfDay: "dusk",
  });
  const b = generateQuickBattle({
    seed: 987654,
    sectorId: "random",
    playerSide: "zsu",
    playerEchelon: "platoon",
    playerReinforcements: ["armor", "uav"],
    taskId: "deliberate_attack",
    weather: "rain",
    timeOfDay: "dusk",
  });
  assert.deepEqual(a, b, "Одинаковый seed должен давать побайтово одинаковый сценарий");

  const c = generateQuickBattle({
    seed: 123456,
    sectorId: "random",
    playerSide: "zsu",
    playerEchelon: "platoon",
    playerReinforcements: ["armor", "uav"],
    taskId: "deliberate_attack",
    weather: "rain",
    timeOfDay: "dusk",
  });
  assert.notEqual(serializeQuickBattle(a), serializeQuickBattle(c), "Разные seed должны давать разные сценарии");

  const json = serializeQuickBattle(a);
  const restored = deserializeQuickBattle(json);
  assert.deepEqual(restored, a, "JSON round-trip должен сохранять сценарий без потерь");
  assert.equal(restored.schema, QUICK_BATTLE_SCHEMA);
  assert.equal(restored.version, QUICK_BATTLE_VERSION);

  assert.throws(() => deserializeQuickBattle('{"schema":"bad"}'), TypeError);
});

test("11. Статическая гигиена src/quick_battle.js: 0 Math.random, 0 DOM, 0 запрещённой аббревиатуры", () => {
  const src = fs.readFileSync(SRC_PATH, "utf8");
  assert.equal(/Math\.random\s*\(/.test(src), false, "Обнаружен Math.random(");
  assert.equal(/\b(window|document)\b/.test(src), false, "Обнаружен DOM (window/document)");
  // Проверка отсутствия запрещённой 3-буквенной аббревиатуры (везде AO)
  const forbidden = new RegExp("\\b" + String.fromCharCode(65, 79, 82) + "\\b", "i");
  assert.equal(forbidden.test(src), false, "Обнаружена запрещённая аббревиатура — использовать только AO");
});

console.log(`\nИтого: ${passed} PASS, ${failed} FAIL`);
if (failed > 0) process.exit(1);
