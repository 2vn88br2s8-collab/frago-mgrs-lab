// tests/sensor_fusion_perf.test.mjs — Проверка слияния треков, истечения «призраков»,
// ограниченных буферов, компактного intelView и ограничения размера за 12 ходов «Полигона».

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

import {
  createContactTracker,
  trackContacts,
  fuseSensorContacts,
  SENSOR_FUSION_TRACKER_LIMITS,
} from "../src/sensor_fusion.js";
import {
  createIntelState,
  updateFogOfWar,
  buildIntelViewForSide,
  hydrateIntelView,
} from "../src/fow_istar.js";
import { createDefaultSandboxSetup, applySandboxScenarioToState } from "../src/quick_battle.js";
import { buildSandboxScenarioWithPersonnel } from "../src/sandbox_personnel_factory.js";
import { createGameState, resolveTurn } from "../src/turn_engine.js";
import { planAiTurn, viewFor as aiViewFor } from "../src/ai_commander.js";
import TRACKER_PARAMS from "../data/sensor_fusion_params.json" with { type: "json" };

const P1 = { lat: 50.60, lon: 30.18 };
const P2 = { lat: 50.61, lon: 30.20 };

test("1. Один трек на пару (сторона наблюдения, цель) с объединением одновременных наблюдателей", () => {
  let tr = createContactTracker();
  const obs = [];
  for (let i = 1; i <= 48; i++) {
    obs.push({ sourceType: "ground_observer", observerId: "zsu_" + i, targetId: "rf_1", side: "zsu", position: P1, confidence: 0.9, turn: 1, vehicleType: "БТР-80" });
    obs.push({ sourceType: "ground_observer", observerId: "rf_" + i, targetId: "zsu_1", side: "rf", position: P2, confidence: 0.9, turn: 1, vehicleType: "БТР-80" });
  }
  tr = trackContacts(tr, obs, 1);
  assert.equal(tr.tracks.length, 2, "должно быть ровно 2 трека (по одному на сторону и цель)");
  const zsuTrack = tr.tracks.find((x) => x.side === "zsu" && x.targetId === "rf_1");
  const rfTrack = tr.tracks.find((x) => x.side === "rf" && x.targetId === "zsu_1");
  assert.ok(zsuTrack && rfTrack);
  assert.equal(zsuTrack.observerCount, 48);
  assert.equal(rfTrack.observerCount, 48);

  // Повторный ход с одновременными наблюдателями не плодит треки
  tr = trackContacts(tr, obs.map((o) => ({ ...o, turn: 2 })), 2);
  assert.equal(tr.tracks.length, 2);
  assert.equal(tr.tracks.filter((x) => x.status === "active").length, 2);
});

test("2. Истечение «призраков» спустя ghostExpireTurns ходов (значение из data/sensor_fusion_params.json с тегом допущение)", () => {
  assert.equal(TRACKER_PARAMS.tracker.ghostExpireTurns.tag, "допущение");
  const N = SENSOR_FUSION_TRACKER_LIMITS.ghostExpireTurns;
  assert.ok(Number.isInteger(N) && N >= 2);

  let tr = createContactTracker();
  tr = trackContacts(tr, [{ sourceType: "uav", observerId: "uav_1", targetId: "rf_t1", side: "zsu", position: P1, vehicleType: "БТР-80" }], 1);
  assert.equal(tr.tracks.length, 1);
  assert.equal(tr.tracks[0].status, "active");

  // Ход 2: потеря контакта -> ghost (lostAtTurn = 2)
  tr = trackContacts(tr, [], 2);
  assert.equal(tr.tracks.length, 1);
  assert.equal(tr.tracks[0].status, "ghost");
  assert.equal(tr.tracks[0].lostAtTurn, 2);

  // Ходы 3 .. 2+N-1: ещё остаётся ghost
  for (let t = 3; t < 2 + N; t++) {
    tr = trackContacts(tr, [], t);
    assert.equal(tr.tracks.length, 1, "на ходу " + t + " призрак ещё не истёк");
    assert.equal(tr.tracks[0].status, "ghost");
  }

  // Ход 2+N: призрак истекает и снимается из tracks
  tr = trackContacts(tr, [], 2 + N);
  assert.equal(tr.tracks.length, 0, "призрак должен истечь на ходу " + (2 + N));
  assert.equal(tr.retiredTracks.length, 1);
  assert.equal(tr.retiredTracks[0].status, "expired");
  assert.equal(tr.retiredTracks[0].expiredAtTurn, 2 + N);
});

test("3. Ограниченные кольцевые буферы (observations, observerHistories, classificationHistory, retiredTracks) и отсутствие спама", () => {
  let tr = createContactTracker();
  for (let t = 1; t <= 40; t++) {
    tr = trackContacts(tr, [
      { sourceType: "ground_observer", observerId: "obs_1", targetId: "tgt_1", side: "zsu", position: P1, vehicleType: "БТР-80", turn: t },
      { sourceType: "ground_observer", observerId: "obs_2", targetId: "tgt_1", side: "zsu", position: P1, vehicleType: "БТР-80", turn: t },
    ], t);
  }
  assert.equal(tr.tracks.length, 1);
  assert.ok(tr.tracks[0].observations.length <= SENSOR_FUSION_TRACKER_LIMITS.maxTrackObservations);
  assert.ok(tr.tracks[0].classificationHistory.length <= SENSOR_FUSION_TRACKER_LIMITS.maxClassificationHistoryPerTrack);
  assert.ok(tr.observerHistories.obs_1.length <= SENSOR_FUSION_TRACKER_LIMITS.maxObserverHistoryPerObserver);
  assert.ok(tr.observerHistories.obs_2.length <= SENSOR_FUSION_TRACKER_LIMITS.maxObserverHistoryPerObserver);
  // На стабильном сопровождении журнал не растёт каждый ход
  assert.ok(tr.logEntries.length <= 5, "журнал не должен спамить на сопровождении: " + tr.logEntries.length);

  // Ограничение retiredTracks и списка похожих призраков в журнале
  let tr2 = createContactTracker();
  for (let i = 1; i <= 80; i++) {
    tr2 = trackContacts(tr2, [{ sourceType: "uav", observerId: "u1", targetId: "t_" + i, side: "zsu", position: { lat: 50.6 + i * 0.004, lon: 30.18 }, vehicleType: "БТР-80" }], i * 2 - 1, { ghostExpireTurns: 2 });
    tr2 = trackContacts(tr2, [], i * 2, { ghostExpireTurns: 2 });
  }
  assert.ok(tr2.retiredTracks.length <= SENSOR_FUSION_TRACKER_LIMITS.maxRetiredTracks);
  for (const line of tr2.logEntries) {
    assert.ok(line.length < 512, "запись журнала должна быть короткой, получено " + line.length);
  }
});

test("4. Компактный intelView без дублирования массивов в JSON, с сохранением Known vs Actual и hydrateIntelView", () => {
  const intel = createIntelState({ seed: 7 });
  const bigUnit = {
    id: "zsu-1",
    side: "zsu",
    name: "1-е отделение",
    position: P1,
    damageState: { huge: "x".repeat(50000) },
    vehicle: { profileId: "btr80", type: "БТР-80", heavyCache: "y".repeat(50000) },
    soldiers: [{ id: "s1", alive: true, weaponId: "ak74", loadout: { primaryWeaponId: "ak74", gear: "z".repeat(20000) } }],
  };
  bigUnit.detectedEnemyIds = ["rf-hidden-999", "rf-detected-only"];
  const hiddenEnemy = { id: "rf-hidden-999", side: "rf", name: "Скрытая цель", position: { lat: 50.68, lon: 30.30 }, type: "t72b" };
  const detEnemy = { id: "rf-detected-only", side: "rf", name: "Неопознанная цель", position: { lat: 50.602, lon: 30.202 }, type: "btr82a" };
  updateFogOfWar({ intel, units: [bigUnit, hiddenEnemy, detEnemy] }, 1, {});
  // Принудительно понижаем контакт detEnemy до уровня detected, чтобы проверить Known vs Actual в ownUnits[].detectedEnemyIds
  if (intel.contacts.zsu["rf-detected-only"]) {
    intel.contacts.zsu["rf-detected-only"].level = "detected";
  }
  const view = buildIntelViewForSide({ intel, units: [bigUnit, hiddenEnemy, detEnemy], turn: 1 }, "zsu", { turn: 1 });

  // Алиасы доступны в рантайме
  assert.equal(view.friendlyUnits, view.ownUnits);
  assert.equal(view.enemies, view.enemyContacts);
  assert.equal(view.contacts, view.enemyContacts);
  assert.ok(Array.isArray(view.detectedEnemies));

  // В JSON массивы не дублируются, тяжёлые поля отсутствуют, скрытый противник не утёк
  const js = JSON.stringify(view);
  assert.ok(!js.includes('"friendlyUnits"'), "friendlyUnits не должен дублироваться в JSON");
  assert.ok(!js.includes('"enemies"'), "enemies не должен дублироваться в JSON");
  assert.ok(!js.includes('"contacts"'), "contacts не должен дублироваться в JSON");
  assert.ok(js.includes('"detectedEnemies"'), "компактный detectedEnemies должен переживать JSON-сериализацию для ИИ");
  assert.ok(!js.includes("rf-hidden-999"), "скрытый противник не должен утекать ни в enemyContacts, ни в ownUnits[].detectedEnemyIds");
  assert.ok(!js.includes("rf-detected-only"), "Actual ID неопознанного (detected) контакта не должен утекать в ownUnits[].detectedEnemyIds");
  const detContact = view.enemyContacts.find((c) => c.contactLevel === "detected");
  if (detContact) {
    assert.deepEqual(view.ownUnits[0].detectedEnemyIds, [detContact.contactId], "ownUnits[].detectedEnemyIds должен содержать обезличенный contactId");
  }
  assert.ok(!js.includes("heavyCache") && !js.includes("damageState"), "тяжёлые внутренние поля не должны попадать в intelView");
  assert.ok(js.length < 4000, "размер проекции должен быть компактным: " + js.length);

  // Восстановление алиасов после JSON round-trip
  const restored = hydrateIntelView(JSON.parse(js));
  assert.equal(restored.friendlyUnits, restored.ownUnits);
  assert.equal(restored.contacts, restored.enemyContacts);
  assert.ok(Array.isArray(restored.detectedEnemies));
});

test("5. Полигон 12 ходов (оба ИИ, seed 20220224): contactTracker + intelViews <= 5 MB и не растёт, детерминизм", () => {
  const setup = createDefaultSandboxSetup();
  setup.sides.zsu.control = "ai";
  setup.sides.rf.control = "ai";
  const sc = buildSandboxScenarioWithPersonnel(setup);
  const gs = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  applySandboxScenarioToState(gs, sc);

  const bytesOf = (v) => Buffer.byteLength(JSON.stringify(v) || "");
  let sizeT6 = 0;
  let sizeT12 = 0;
  for (let t = 1; t <= 12; t++) {
    resolveTurn(gs, { returnFire: true });
    const combined = bytesOf(gs.contactTracker) + bytesOf(gs.intelViews);
    if (t === 6) sizeT6 = combined;
    if (t === 12) sizeT12 = combined;
    assert.ok(combined <= 5 * 1024 * 1024, "ход " + t + ": contactTracker+intelViews=" + (combined / 1e6).toFixed(2) + " MB > 5 MB");
    assert.ok(gs.contactTracker.tracks.length <= 250, "ход " + t + ": слишком много треков: " + gs.contactTracker.tracks.length);
  }
  assert.ok(sizeT12 <= sizeT6 * 1.15, "размер к 12-му ходу не должен расти: T6=" + (sizeT6 / 1e6).toFixed(2) + " MB, T12=" + (sizeT12 / 1e6).toFixed(2) + " MB");

  // Проверка детерминизма на 1-м ходе
  const run1Hash = () => {
    const s2 = createDefaultSandboxSetup();
    s2.sides.zsu.control = "ai";
    s2.sides.rf.control = "ai";
    const sc2 = buildSandboxScenarioWithPersonnel(s2);
    const g2 = createGameState({ ...sc2, units: sc2.units, turn: 1, playerSide: sc2.playerSide });
    applySandboxScenarioToState(g2, sc2);
    resolveTurn(g2, { returnFire: true });
    return crypto.createHash("sha256").update(JSON.stringify({ ct: g2.contactTracker, iv: g2.intelViews })).digest("hex");
  };
  assert.equal(run1Hash(), run1Hash(), "результаты contactTracker и intelViews должны быть детерминированы");
});

test("6. Гигиена: без Math.random, DOM и запрещённой аббревиатуры в изменённых файлах", () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const files = [
    "src/sensor_fusion.js",
    "src/fow_istar.js",
    "src/physical_los.js",
    "data/sensor_fusion_params.json",
    "tests/sensor_fusion_perf.test.mjs",
  ];
  const forbiddenAbbr = "\u0411\u0420\u041e";
  const abbrRe = new RegExp("\\b" + forbiddenAbbr + "\\b");
  for (const rel of files) {
    const txt = fs.readFileSync(path.join(root, rel), "utf8");
    assert.equal(txt.includes("Math." + "random("), false, rel + " без Math.random");
    assert.equal(abbrRe.test(txt), false, rel + " без запрещённой аббревиатуры");
    if (rel.startsWith("src/")) {
      assert.equal(/\b(document|window)\./.test(txt), false, rel + " без DOM");
    }
  }
});

test("7. Дегидратация intelView (JSON round-trip и { ...view }): planAiTurn видит столько же врагов, что и по живому view (Полигон T1 = 48)", () => {
  const setup = createDefaultSandboxSetup();
  setup.sides.zsu.control = "ai";
  setup.sides.rf.control = "ai";
  const sc = buildSandboxScenarioWithPersonnel(setup);
  const gs = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  applySandboxScenarioToState(gs, sc);
  resolveTurn(gs, { returnFire: true });

  const live = gs.intelViews.zsu;
  const jsonCopy = JSON.parse(JSON.stringify(live));
  const spreadCopy = { ...live };

  const liveCount = aiViewFor(gs, "zsu", { view: live }).detectedEnemies.length;
  const jsonCount = aiViewFor(gs, "zsu", { view: jsonCopy }).detectedEnemies.length;
  const spreadCount = aiViewFor(gs, "zsu", { view: spreadCopy }).detectedEnemies.length;
  assert.equal(liveCount, 48, "ожидается 48 обнаруженных врагов у ЗСУ на Полигоне T1");
  assert.equal(jsonCount, liveCount, "JSON.parse(JSON.stringify(view)) должен сохранять все контакты для ИИ");
  assert.equal(spreadCount, liveCount, "{ ...view } должен сохранять все контакты для ИИ");

  const planLive = planAiTurn(gs, "zsu", { view: live });
  const planJson = planAiTurn(gs, "zsu", { view: jsonCopy });
  const planSpread = planAiTurn(gs, "zsu", { view: spreadCopy });
  assert.equal(planJson.viewSummary.detectedEnemyCount, planLive.viewSummary.detectedEnemyCount);
  assert.equal(planSpread.viewSummary.detectedEnemyCount, planLive.viewSummary.detectedEnemyCount);
  assert.equal(planJson.orders.length, planLive.orders.length);
  assert.equal(planSpread.orders.length, planLive.orders.length);

  // Проверка отсутствия поля soldiers в компактном detectedEnemies
  for (const e of jsonCopy.detectedEnemies) {
    assert.equal("soldiers" in e, false, "detectedEnemies не должен дублировать массив soldiers");
  }
});
