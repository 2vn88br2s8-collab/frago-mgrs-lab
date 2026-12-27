// tests/battle_replay.test.mjs — Автотесты Блока 10.2 (ручное «Сохранить бой»)
// и Блока 10.3 (контроллер 2D-повтора без тумана войны).

import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

import { createHistoryStore, recordTurnSnapshot } from "../src/save_history.js";
import {
  BATTLE_RECORDING_SCHEMA,
  BATTLE_RECORDING_VERSION,
  BATTLE_SAVE_MODE,
  REPLAY_PLAYBACK_SPEEDS,
  saveBattleRecording,
  serializeBattleRecording,
  loadBattleRecording,
  createReplayController,
} from "../src/battle_replay.js";

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log("PASS: " + name);
  } catch (err) {
    failed += 1;
    console.error("FAIL: " + name);
    console.error(err && err.stack ? err.stack : err);
  }
}

function makeBattleStates() {
  const turn0 = {
    turn: 0,
    seed: 20261227,
    simTimeMin: 0,
    clock: "05:30",
    fowEnabled: true,
    fow: { enabled: true, lifted: false },
    sectorId: "pokrovsk",
    sectorNameRu: "Покровский участок",
    weather: "fog",
    light: "dawn",
    season: "autumn",
    environment: { weather: "fog", light: "dawn", season: "autumn", temperatureC: 6, windSpeedMs: 4 },
    units: [
      {
        id: "zsu-1",
        nameRu: "1-е мех. отделение ЗСУ",
        side: "zsu",
        visible: true,
        detected: true,
        spotted: true,
        hidden: false,
        position: { x: 1000, y: 2000, eastingM: 365100, northingM: 5342000, lat: 48.282, lon: 37.181, mgrs: "37UCP6510042000" },
        route: [{ x: 1000, y: 2000 }, { x: 1200, y: 2150 }],
        tacticalAction: "defend",
        soldiers: [
          { id: "z1", side: "zsu", alive: true, statuses: { casualtyStatus: "healthy", woundLevel: "none" } },
          { id: "z2", side: "zsu", alive: true, statuses: { casualtyStatus: "healthy", woundLevel: "none" } },
        ],
      },
      {
        id: "rf-1",
        nameRu: "Штурмовая группа РФ",
        side: "rf",
        visible: false,
        detected: false,
        spotted: false,
        hidden: true,
        intelLevel: "none",
        position: { x: 1850, y: 2600, eastingM: 365950, northingM: 5342600, lat: 48.287, lon: 37.192, mgrs: "37UCP6595042600" },
        route: [{ x: 1850, y: 2600 }, { x: 1500, y: 2350 }],
        tacticalAction: "advance",
        soldiers: [
          { id: "r1", side: "rf", alive: true, statuses: { casualtyStatus: "healthy", woundLevel: "none" } },
          { id: "r2", side: "rf", alive: true, statuses: { casualtyStatus: "healthy", woundLevel: "none" } },
        ],
      },
      {
        id: "rf-ambush",
        nameRu: "Скрытый расчёт ПТРК РФ",
        side: "rf",
        visible: false,
        detected: false,
        spotted: false,
        hidden: true,
        fogHidden: true,
        intelLevel: "unknown",
        position: { x: 1700, y: 2100, eastingM: 365800, northingM: 5342100, lat: 48.283, lon: 37.190, mgrs: "37UCP6580042100" },
        route: [],
        tacticalAction: "ambush",
        soldiers: [
          { id: "r3", side: "rf", alive: true, statuses: { casualtyStatus: "healthy", woundLevel: "none" } },
        ],
      },
    ],
    engineering: {
      fortifications: [{ id: "fort-1", unitId: "zsu-1", stage: "standing_trench", position: { x: 1000, y: 2000 } }],
      minefields: [{ id: "mine-1", side: "zsu", position: { x: 1300, y: 2200 } }],
    },
    fireSupport: { smokeScreens: [] },
    events: [{ turn: 0, type: "init", textRu: "Развёртывание на Покровском участке." }],
    score: { zsu: 0, rf: 0 },
  };

  const turn1 = {
    ...structuredClone(turn0),
    turn: 1,
    simTimeMin: 5,
    clock: "05:35",
    fireSupport: {
      smokeScreens: [{ id: "smoke-1", position: { x: 1450, y: 2300 }, radiusM: 80, turnsLeft: 2 }],
    },
    events: [
      { turn: 1, type: "first_contact", textRu: "Обнаружено выдвижение штурмовой группы РФ в секторе 37UCP6595042600." },
      { turn: 1, type: "artillery", textRu: "Миномётный залп ЗСУ по рубежу выдвижения противника." },
    ],
    score: { zsu: 15, rf: 5 },
  };
  turn1.units[1].position.x = 1600;
  turn1.units[1].position.y = 2400;
  turn1.units[1].soldiers[1] = {
    id: "r2",
    side: "rf",
    alive: true,
    statuses: { casualtyStatus: "wounded", woundLevel: "moderate" },
    tccc: { tourniquetApplied: true, inCare: true, stage: "C" },
  };

  const turn2 = {
    ...structuredClone(turn1),
    turn: 2,
    simTimeMin: 10,
    clock: "05:40",
    weather: "rain",
    environment: { weather: "rain", light: "day", season: "autumn", temperatureC: 7, windSpeedMs: 6 },
    events: [
      { turn: 2, type: "fire", textRu: "Огневой контакт на опорном пункте: расчёт ПТРК РФ подавлен." },
      { turn: 2, type: "tccc", textRu: "TCCC: наложен турникет бойцу z2 (ЗСУ)." },
    ],
    victory: { outcome: "zsu_victory", statusRu: "Победа ЗСУ: рубеж удержан", score: { zsu: 82, rf: 24 } },
    score: { zsu: 82, rf: 24 },
  };
  turn2.units[0].soldiers[1] = {
    id: "z2",
    side: "zsu",
    alive: true,
    statuses: { casualtyStatus: "wounded_walking", woundLevel: "light" },
    tccc: { tourniquetApplied: true, inCare: true, stage: "M" },
  };
  turn2.units[1].soldiers[0] = {
    id: "r1",
    side: "rf",
    alive: false,
    statuses: { casualtyStatus: "dead", woundLevel: "severe" },
  };

  return { turn0, turn1, turn2 };
}

test("1. saveBattleRecording: поддержка createHistoryStore, getSnapshots, snapshots[] и одиночного state + saveMode=manual", () => {
  const { turn0, turn1, turn2 } = makeBattleStates();
  const fixedSavedAt = "2026-12-27T20:00:00.000Z";

  // 1a. Из createHistoryStore (src/save_history.js)
  const history = createHistoryStore(turn0, { seed: 20261227, createdAt: fixedSavedAt, summary: "Начало боя" });
  recordTurnSnapshot(history, turn1, "Залп миномётов");
  recordTurnSnapshot(history, turn2, "Рубеж удержан");

  const recFromHistory = saveBattleRecording(history, {
    titleRu: "Оборона под Покровском",
    savedAt: fixedSavedAt,
  });
  assert.equal(recFromHistory.schema, BATTLE_RECORDING_SCHEMA);
  assert.equal(recFromHistory.version, BATTLE_RECORDING_VERSION);
  assert.equal(recFromHistory.saveMode, BATTLE_SAVE_MODE);
  assert.equal(recFromHistory.saveMode, "manual");
  assert.equal(recFromHistory.meta.saveMode, "manual");
  assert.equal(recFromHistory.meta.titleRu, "Оборона под Покровском");
  assert.equal(recFromHistory.meta.sectorId, "pokrovsk");
  assert.equal(recFromHistory.meta.sectorNameRu, "Покровский участок");
  assert.equal(recFromHistory.meta.savedAt, fixedSavedAt);
  assert.equal(recFromHistory.meta.statusRu, "Победа ЗСУ: рубеж удержан");
  assert.deepEqual(recFromHistory.meta.score, { zsu: 82, rf: 24 });
  assert.equal(recFromHistory.meta.totalTurns, 3);
  assert.equal(recFromHistory.meta.seed, 20261227);
  assert.equal(recFromHistory.snapshots.length, 3);

  // 1b. Из объекта с getSnapshots()
  const wrapper = { meta: { seed: 20261227 }, getSnapshots: () => history.snapshots };
  const recFromGetter = saveBattleRecording(wrapper, { savedAt: fixedSavedAt });
  assert.equal(recFromGetter.snapshots.length, 3);
  assert.equal(recFromGetter.meta.titleRu, "Бой: Покровский участок");

  // 1c. Из сырого массива snapshots[] (включая неотсортированный порядок)
  const recFromArray = saveBattleRecording([turn2, turn0, turn1], { savedAt: fixedSavedAt });
  assert.deepEqual(recFromArray.snapshots.map((s) => s.turn), [0, 1, 2]);
  assert.equal(recFromArray.meta.totalTurns, 3);

  // 1d. Из одиночного объекта state
  const recFromSingle = saveBattleRecording(turn1, { titleRu: "Снимок хода 1", savedAt: fixedSavedAt });
  assert.equal(recFromSingle.snapshots.length, 1);
  assert.equal(recFromSingle.snapshots[0].turn, 1);
  assert.equal(recFromSingle.meta.totalTurns, 1);
  assert.equal(recFromSingle.saveMode, "manual");
});

test("2. serializeBattleRecording / loadBattleRecording: lossless JSON round-trip и строгая валидация формата", () => {
  const { turn0, turn1, turn2 } = makeBattleStates();
  turn1.extraMap = new Map([["sector", "pokrovsk"]]);
  turn1.extraSet = new Set(["zsu-1", "rf-1"]);
  turn1.extraDate = new Date("2026-12-27T18:30:00.000Z");

  const rec = saveBattleRecording([turn0, turn1, turn2], {
    titleRu: "Тест сериализации",
    savedAt: "2026-12-27T20:05:00.000Z",
  });
  const json = serializeBattleRecording(rec);
  assert.equal(typeof json, "string");

  const loaded = loadBattleRecording(json);
  assert.equal(loaded.schema, BATTLE_RECORDING_SCHEMA);
  assert.equal(loaded.version, BATTLE_RECORDING_VERSION);
  assert.equal(loaded.saveMode, "manual");
  assert.equal(loaded.snapshots.length, 3);
  assert.equal(loaded.snapshots[1].state.extraMap.get("sector"), "pokrovsk");
  assert.equal(loaded.snapshots[1].state.extraSet.has("rf-1"), true);
  assert.equal(loaded.snapshots[1].state.extraDate.toISOString(), "2026-12-27T18:30:00.000Z");
  assert.equal(serializeBattleRecording(loaded), json);

  // Проверка ошибок валидации
  assert.throws(() => loadBattleRecording(""), /пуст/i);
  assert.throws(() => loadBattleRecording("{broken"), /JSON/i);
  assert.throws(() => loadBattleRecording({ ...rec, schema: "other-schema" }), /схема/i);
  assert.throws(() => loadBattleRecording({ ...rec, version: "9.9.9" }), /версия/i);
  assert.throws(() => loadBattleRecording({ ...rec, saveMode: "auto" }), /ручное сохранение/i);
  assert.throws(() => loadBattleRecording({ ...rec, snapshots: [] }), /пуст/i);
});

test("3. 2D-повтор без тумана войны (fogOfWarLifted: true): скрытые юниты РФ полностью раскрываются со всеми слоями", () => {
  const { turn0, turn1, turn2 } = makeBattleStates();
  const rec = saveBattleRecording([turn0, turn1, turn2], { savedAt: "2026-12-27T20:10:00.000Z" });
  const ctrl = createReplayController(rec);

  assert.equal(ctrl.getState().fogOfWarLifted, true);

  const f0 = ctrl.getFrame(0);
  assert.equal(f0.fogOfWarLifted, true);
  assert.equal(f0.fowEnabled, false);
  assert.equal(f0.state.fowEnabled, false);
  assert.equal(f0.state.fow.enabled, false);
  assert.equal(f0.units.length, 3);
  assert.equal(f0.unitsBySide.zsu.length, 1);
  assert.equal(f0.unitsBySide.rf.length, 2);

  // Оба скрытых в бою юнита РФ видны на кадре повтора
  for (const rfUnit of f0.unitsBySide.rf) {
    assert.equal(rfUnit.visible, true);
    assert.equal(rfUnit.detected, true);
    assert.equal(rfUnit.spotted, true);
    assert.equal(rfUnit.hidden, false);
    assert.equal(rfUnit.intelLevel, "identified");
    assert.equal(rfUnit.revealedByReplay, true);
    assert.equal(rfUnit.wasHiddenInBattle, true);
    assert.ok(rfUnit.position && typeof rfUnit.position.mgrs === "string");
  }
  // Проверка state.units тоже раскрыт
  assert.equal(f0.state.units.find((u) => u.id === "rf-ambush").visible, true);
  assert.equal(f0.state.units.find((u) => u.id === "rf-ambush").hidden, false);

  // Проверка маршрутов, фортификаций, дымов, TCCC и погоды на ходах 1 и 2
  const f1 = ctrl.getFrame(1);
  assert.equal(f1.smoke.length, 1);
  assert.equal(f1.fortifications.length, 1);
  assert.equal(f1.fireEvents.length, 2);
  assert.equal(f1.casualties.rf.wounded, 1);
  assert.equal(f1.units.find((u) => u.id === "rf-1").tcccSummary.tcccActive, 1);
  assert.equal(f1.units.find((u) => u.id === "rf-1").route.length, 2);
  assert.equal(f1.environment.weather, "fog");

  const f2 = ctrl.getFrame(2);
  assert.equal(f2.environment.weather, "rain");
  assert.equal(f2.casualties.zsu.wounded, 1);
  assert.equal(f2.casualties.rf.kia, 1);
  assert.equal(f2.victory.outcome, "zsu_victory");

  // Переключение fogOfWarLifted = false возвращает исходную скрытость
  ctrl.setFogOfWarLifted(false);
  const f0Fow = ctrl.getFrame(0);
  assert.equal(f0Fow.fogOfWarLifted, false);
  assert.equal(f0Fow.fowEnabled, true);
  assert.equal(f0Fow.units.find((u) => u.id === "rf-1").hidden, true);
  assert.equal(f0Fow.units.find((u) => u.id === "rf-1").visible, false);
});

test("4. Строгая иммутабельность: мутации live-истории и возвращённых кадров не портят исходные снимки", () => {
  const { turn0, turn1 } = makeBattleStates();
  const history = createHistoryStore(turn0, { seed: 777, createdAt: "2026-12-27T20:15:00.000Z" });
  recordTurnSnapshot(history, turn1, "Ход 1");

  const rec = saveBattleRecording(history, { savedAt: "2026-12-27T20:15:00.000Z" });

  // Мутируем live history после сохранения
  history.snapshots[0].state.units[1].position.x = 99999;
  assert.equal(rec.snapshots[0].state.units[1].position.x, 1850);

  // Берём кадр и агрессивно мутируем его
  const ctrl = createReplayController(rec);
  const frame = ctrl.getFrame(0);
  frame.units[1].position.x = -500;
  frame.units[1].hidden = true;
  frame.events.push({ type: "hack", textRu: "Постороннее событие" });
  frame.state.units[0].nameRu = "Испорчено";

  // Исходный recording.snapshots не мутирован (РФ всё ещё скрыта как в реальном бою!)
  assert.equal(rec.snapshots[0].state.fowEnabled, true);
  assert.equal(rec.snapshots[0].state.units[1].hidden, true);
  assert.equal(rec.snapshots[0].state.units[1].visible, false);
  assert.equal(rec.snapshots[0].state.units[1].position.x, 1850);

  // Повторный getFrame(0) возвращает чистый неиспорченный кадр
  const fresh = ctrl.getFrame(0);
  assert.equal(fresh.units[1].position.x, 1850);
  assert.equal(fresh.units[1].visible, true);
  assert.equal(fresh.state.units[0].nameRu, "1-е мех. отделение ЗСУ");
  assert.equal(fresh.events.some((e) => e.type === "hack"), false);
});

test("5. Навигация по таймлайну: seekTurn, stepForward, stepBackward, setPlaybackSpeed(1|2|4), play/pause и getTimelineSummary", () => {
  const { turn0, turn1, turn2 } = makeBattleStates();
  const turn3 = { ...structuredClone(turn2), turn: 3, events: [{ turn: 3, type: "info", textRu: "Закрепление на рубеже." }] };
  const turn4 = { ...structuredClone(turn3), turn: 4, events: [{ turn: 4, type: "info", textRu: "Бой завершён." }] };

  const rec = saveBattleRecording([turn0, turn1, turn2, turn3, turn4], { savedAt: "2026-12-27T20:20:00.000Z" });
  const ctrl = createReplayController(rec);

  assert.deepEqual([...REPLAY_PLAYBACK_SPEEDS], [1, 2, 4]);
  assert.equal(ctrl.getState().currentIndex, 0);
  assert.equal(ctrl.getState().isPlaying, false);

  // stepForward / stepBackward
  assert.equal(ctrl.stepForward().turn, 1);
  assert.equal(ctrl.stepForward().turn, 2);
  assert.equal(ctrl.stepBackward().turn, 1);

  // seekTurn с зажимом границ
  assert.equal(ctrl.seekTurn(-10).index, 0);
  assert.equal(ctrl.seekTurn(999).index, 4);
  assert.equal(ctrl.seekTurn(0).index, 0);

  // setPlaybackSpeed: только 1, 2, 4
  assert.equal(ctrl.setPlaybackSpeed(2), 2);
  assert.equal(ctrl.setPlaybackSpeed(4), 4);
  assert.equal(ctrl.setPlaybackSpeed(1), 1);
  assert.throws(() => ctrl.setPlaybackSpeed(0), /скорость/i);
  assert.throws(() => ctrl.setPlaybackSpeed(3), /скорость/i);
  assert.throws(() => ctrl.setPlaybackSpeed(8), /скорость/i);
  assert.throws(() => ctrl.setPlaybackSpeed("2"), /скорость/i);

  // play / pause / tickPlayback
  ctrl.setPlaybackSpeed(2);
  ctrl.play();
  assert.equal(ctrl.getState().isPlaying, true);
  assert.equal(ctrl.tickPlayback().index, 2);
  ctrl.pause();
  assert.equal(ctrl.getState().isPlaying, false);
  assert.equal(ctrl.tickPlayback().index, 2);
  ctrl.play();
  const endFrame = ctrl.tickPlayback();
  assert.equal(endFrame.index, 4);
  assert.equal(ctrl.getState().isPlaying, false);

  // getTimelineSummary для полосы прокрутки
  const timeline = ctrl.getTimelineSummary();
  assert.equal(timeline.length, 5);
  assert.equal(timeline[0].turn, 0);
  assert.equal(timeline[1].fireEventsCount, 2);
  assert.equal(timeline[1].highlight, true);
  assert.ok(timeline[1].keyEventsRu.length >= 1);
  assert.ok(timeline[2].casualtiesCount >= 2);
  assert.equal(timeline[2].highlight, true);
});

test("6. 100% детерминизм при повторных запусках", () => {
  const runOnce = () => {
    const { turn0, turn1, turn2 } = makeBattleStates();
    const rec = saveBattleRecording([turn0, turn1, turn2], {
      titleRu: "Детерминизм",
      savedAt: "2026-12-27T20:30:00.000Z",
    });
    const json = serializeBattleRecording(rec);
    const loaded = loadBattleRecording(json);
    const ctrl = createReplayController(loaded);
    return {
      json,
      frame1: ctrl.getFrame(1),
      timeline: ctrl.getTimelineSummary(),
    };
  };

  const a = runOnce();
  const b = runOnce();
  assert.equal(a.json, b.json);
  assert.deepEqual(a.frame1, b.frame1);
  assert.deepEqual(a.timeline, b.timeline);
});

test("7. Статическая гигиена: 0 Math.random(, 0 DOM, 0 запрещённой аббревиатуры", () => {
  const src = readFileSync(new URL("../src/battle_replay.js", import.meta.url), "utf8");
  const tst = readFileSync(new URL("./battle_replay.test.mjs", import.meta.url), "utf8");
  const forbiddenAcronym = new RegExp("\\b" + String.fromCharCode(65, 79, 82) + "\\b", "i");
  const domPattern = new RegExp("\\b(" + "win" + "dow|" + "docu" + "ment)\\b");
  const mathRandPattern = new RegExp("Math\\." + "random\\(");

  assert.equal(mathRandPattern.test(src), false, "src/battle_replay.js не должен использовать Math.random");
  assert.equal(domPattern.test(src), false, "src/battle_replay.js не должен обращаться к DOM");
  assert.equal(forbiddenAcronym.test(src), false, "src/battle_replay.js не должен содержать запрещённую аббревиатуру");
  assert.equal(forbiddenAcronym.test(tst), false, "tests/battle_replay.test.mjs не должен содержать запрещённую аббревиатуру");
});

console.log("\nИТОГО: " + String(passed) + " PASS, " + String(failed) + " FAIL");
if (failed > 0) process.exit(1);
