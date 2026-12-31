// tests/sensor_fusion_perf.test.mjs — Проверка слияния треков, истечения «призраков»,
// ограниченных буферов, компактного intelView и ограничения размера за 20 ходов «Полигона».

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
  CONTACT_CLASSIFICATION_TIER_RU,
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
import { offsetMeters } from "../src/mgrs.js";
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

// Бюджеты JSON-сериализации заданы схемой записи, а не измерениями сценария:
// число — не более 24 символов, идентификатор/метка — до 32 байт UTF-8,
// текстовое описание — до 128 байт UTF-8 (64 символа кириллицы).
const NUM_BYTES = 24;
const TOKEN_BYTES = 32 + 2;
const TEXT_BYTES = 128 + 2;
const SENSOR_KINDS = ["acoustic", "radar", "gmti", "cbr", "sigint", "uav", "optics"];
const L = Object.fromEntries(Object.entries(TRACKER_PARAMS.tracker).map(([k, v]) => [k, v.value]));
const bytesOf = (v) => Buffer.byteLength(JSON.stringify(v) || "");

const objectBudget = (fields) => 2 + Object.entries(fields).reduce(
  (sum, [key, value]) => sum + bytesOf(key) + 1 + value + 1, 0,
);
const arrayBudget = (n, each) => 2 + n * (each + 1);
const fieldsOf = (keys, value) => Object.fromEntries(keys.split(" ").filter(Boolean).map((k) => [k, value]));

const POSITION_BUDGET = objectBudget({
  ...fieldsOf("eastingM northingM easting northing zone lat lon", NUM_BYTES),
  ...fieldsOf("hemisphere mgrs", TOKEN_BYTES),
});
// Одно наблюдение: источник, наблюдатель, цель, время, измерение и опознание.
// Поля-псевдонимы (например, source/sourceType) описывают тот же атрибут.
const OBSERVATION_BUDGET = objectBudget({
  ...fieldsOf("sourceType observerId targetId side classificationTier", TOKEN_BYTES),
  ...fieldsOf("confidence uncertaintyRadiusM turn speedMPerTurn", NUM_BYTES),
  ...fieldsOf("vehicleType targetClass model orbatAffiliation exactIdentity", TEXT_BYTES),
  position: POSITION_BUDGET,
});
// 256 байт UTF-8: до 128 символов кириллицы вместе с идентификаторами.
const DESCRIPTION_BYTES = 256;
const CLASSIFICATION_BUDGET = objectBudget({
  turn: NUM_BYTES,
  ...fieldsOf("fromTier toTier observerId sensorType", TOKEN_BYTES),
  reasonRu: DESCRIPTION_BYTES,
});
const OBSERVER_SOURCE_BUDGET = objectBudget({ observerId: TOKEN_BYTES, sensorType: TOKEN_BYTES });
const HISTORY_ENTRY_BUDGET = objectBudget({
  turn: NUM_BYTES,
  ...fieldsOf("contactId sensorType tier", TOKEN_BYTES),
  position: POSITION_BUDGET,
  summaryRu: DESCRIPTION_BYTES,
});
const RETIRED_BUDGET = objectBudget({
  ...fieldsOf("trackId status side targetId vehicleType targetClass mergedIntoTrackId", TOKEN_BYTES),
  ...fieldsOf("firstSeenTurn lastSeenTurn lostAtTurn retiredAtTurn expiredAtTurn", NUM_BYTES),
  lastKnownPosition: POSITION_BUDGET,
});
const TRACK_BASE_BUDGET = objectBudget({
  ...fieldsOf("trackId status side targetId unitId vehicleType targetClass classificationLevel echelon orbatEchelon classificationTier renderStyle markerStatus lastKnownMarker", TOKEN_BYTES),
  ...fieldsOf("lostAtTurn firstSeenTurn lastSeenTurn observerCount orbatKnown baseAouM aouRadiusM speedMPerTurn independentSourceCount multiSensorConfirmed aouElapsedTurns aouCollapsedTurn crossCorrelated", NUM_BYTES),
  ...fieldsOf("targetClassRu model orbatAffiliation orbatEchelonRu callsign exactIdentity classificationTierRu", TEXT_BYTES),
  position: POSITION_BUDGET,
  lastKnownPosition: POSITION_BUDGET,
  previousKnownPosition: POSITION_BUDGET,
  lastSeenAt: objectBudget({ turn: NUM_BYTES, lostAtTurn: NUM_BYTES, position: POSITION_BUDGET, mgrs: TOKEN_BYTES }),
  sourceTypes: arrayBudget(SENSOR_KINDS.length, TOKEN_BYTES),
});

// Текущие наблюдатели перечисляются без повторов; источники накапливаются по одному
// на пару (наблюдатель, тип датчика). Число ссылок ограничено составом участников.
const trackReferenceBudget = (tr) =>
  objectBudget({
    observerIds: arrayBudget((tr.observerIds || []).length, TOKEN_BYTES),
    sources: arrayBudget((tr.sources || []).length, OBSERVER_SOURCE_BUDGET),
  });
const TRACK_FIXED_AND_RINGS_BUDGET =
  TRACK_BASE_BUDGET
  + objectBudget({
    observations: arrayBudget(L.maxTrackObservations, OBSERVATION_BUDGET),
    classificationHistory: arrayBudget(L.maxClassificationHistoryPerTrack, CLASSIFICATION_BUDGET),
    correlatedGhostIds: arrayBudget(L.maxCorrelatedGhostsPerTrack, TOKEN_BYTES),
  });
const trackByteCap = (tr) => TRACK_FIXED_AND_RINGS_BUDGET + trackReferenceBudget(tr);

const activeSet = (tracker) => JSON.stringify(
  tracker.tracks.filter((x) => x.status === "active")
    .map((x) => JSON.stringify([x.side ?? null, x.targetId ?? x.trackId]))
    .sort(),
);

// Колебание длины записи координат и номеров ходов: не более 8 байт на изменяемую
// запись (координаты перемещающейся цели, переход счётчика через степень 10).
const SERIALIZATION_JITTER_BYTES = 8;
const trackSerializationEpsilon = (tr) => SERIALIZATION_JITTER_BYTES * (
  1 + (tr.observations || []).length + (tr.classificationHistory || []).length
);

function assertTrackerBounds(tracker, participants, label) {
  assert.ok(Array.isArray(tracker.tracks), label + ": tracks");
  const activeKeys = new Set();
  for (const tr of tracker.tracks) {
    const where = label + ", " + tr.trackId;
    assert.ok((tr.observations || []).length <= L.maxTrackObservations, where + ": observations");
    assert.ok((tr.classificationHistory || []).length <= L.maxClassificationHistoryPerTrack, where + ": classificationHistory");
    assert.ok((tr.correlatedGhostIds || []).length <= L.maxCorrelatedGhostsPerTrack, where + ": correlatedGhostIds");

    const observerIds = tr.observerIds || [];
    assert.equal(new Set(observerIds).size, observerIds.length, where + ": повтор наблюдателя");
    assert.ok(observerIds.length <= participants.size, where + ": число наблюдателей");
    const sources = tr.sources || [];
    const sourceKeys = sources.map((s) => JSON.stringify([s.observerId, s.sensorType]));
    assert.equal(new Set(sourceKeys).size, sources.length, where + ": повтор источника");
    assert.ok(sources.length <= participants.size * SENSOR_KINDS.length, where + ": число источников");
    assert.ok((tr.sourceTypes || []).length <= SENSOR_KINDS.length, where + ": типы источников");

    const size = bytesOf(tr);
    assert.ok(size <= trackByteCap(tr), where + ": размер трека " + size + " > " + trackByteCap(tr));
    for (const o of tr.observations || []) {
      assert.ok(bytesOf(o) <= OBSERVATION_BUDGET, where + ": размер наблюдения " + bytesOf(o));
    }
    for (const o of tr.classificationHistory || []) {
      assert.ok(bytesOf(o) <= CLASSIFICATION_BUDGET, where + ": размер записи опознания");
    }

    if (tr.status === "active" && tr.targetId != null) {
      const key = JSON.stringify([tr.side, tr.targetId]);
      assert.equal(activeKeys.has(key), false, where + ": дубликат активного трека (сторона, цель)");
      activeKeys.add(key);
    }
    if (tr.status === "ghost") {
      const since = tr.lostAtTurn ?? tr.lastSeenTurn;
      assert.ok(Number.isFinite(since), where + ": у призрака нет времени потери контакта");
      assert.ok(tracker.turn - since < L.ghostExpireTurns,
        where + ": призрак не истёк: ход " + tracker.turn + ", потерян на " + since);
    }
  }

  const histories = Object.entries(tracker.observerHistories || {});
  for (const [observerId, history] of histories) {
    assert.ok(participants.has(observerId),
      label + ": история неизвестного наблюдателя " + observerId);
    assert.ok(Array.isArray(history), label + ": история " + observerId);
    assert.ok(history.length <= L.maxObserverHistoryPerObserver, label + ": история " + observerId + " = " + history.length);
    for (const e of history) {
      assert.ok(bytesOf(e) <= HISTORY_ENTRY_BUDGET, label + ": размер записи истории " + observerId + " = " + bytesOf(e));
    }
  }
  const retired = tracker.retiredTracks || [];
  assert.ok(retired.length <= L.maxRetiredTracks, label + ": retiredTracks = " + retired.length);
  for (const r of retired) {
    assert.ok(bytesOf(r) <= RETIRED_BUDGET, label + ": размер снятого трека " + r.trackId);
  }
  assert.equal((tracker.logEntries || []).length, 0, label + ": журнал не должен накапливаться в сохранённом трекере");
  const trackerCap =
    tracker.tracks.reduce((sum, tr) => sum + trackByteCap(tr) + 1, 0)
    + arrayBudget(L.maxRetiredTracks, RETIRED_BUDGET)
    + histories.reduce((sum, [id]) => sum + bytesOf(id) + 2 + arrayBudget(L.maxObserverHistoryPerObserver, HISTORY_ENTRY_BUDGET), 0)
    + objectBudget(fieldsOf("version kind correlationRadiusM nextTrackSeq turn tracks retiredTracks logEntries observerHistories", TEXT_BYTES))
    ;
  assert.ok(bytesOf(tracker) <= trackerCap, label + ": общий размер трекера превышает сумму ограничений");
}

function assertGhostTransitions(prev, cur, label) {
  if (!prev) return;
  const now = new Map(cur.tracks.map((tr) => [tr.trackId, tr]));
  for (const old of prev.tracks) {
    if (old.status !== "ghost") continue;
    const since = old.lostAtTurn ?? old.lastSeenTurn;
    if (cur.turn - since < L.ghostExpireTurns) continue;
    const remaining = now.get(old.trackId);
    if (remaining) {
      // Истёкший призрак может остаться только если контакт был восстановлен.
      assert.ok(
        remaining.status !== "ghost" || (remaining.lostAtTurn ?? remaining.lastSeenTurn) > since,
        label + ": истёкший призрак " + old.trackId + " остался в трекере",
      );
    } else {
      const retired = (cur.retiredTracks || []).find((r) => r.trackId === old.trackId);
      if (retired) {
        assert.ok(["expired", "retired"].includes(retired.status), label + ": статус снятого призрака");
      } else {
        assert.equal((cur.retiredTracks || []).length, L.maxRetiredTracks,
          label + ": исчезнувший призрак " + old.trackId + " не записан в retiredTracks");
      }
    }
  }
}

// Размер тела трека без списков наблюдателей: состав наблюдателей может меняться
// от хода к ходу, а сами списки проверяются отдельно на уникальность.
const trackBody = (tr) => {
  const { observerIds, observerCount, sources, ...body } = tr;
  return body;
};
const shapeOf = (v) => {
  if (Array.isArray(v)) return "[" + [...new Set(v.map(shapeOf))].sort().join("|") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).filter((k) => v[k] !== undefined).sort()
    .map((k) => k + ":" + shapeOf(v[k])).join(",") + "}";
  return typeof v;
};
const fullTrack = (tr) => tr.status === "active" && (tr.observations || []).length >= L.maxTrackObservations;
// Классификация монотонна, но записи перекрёстной корреляции тоже заполняют буфер.
// Трек считается установившимся, если состав его полей и ступень опознания не менялись.
const comparableTracks = (a, b) => a && b
  && fullTrack(a) && fullTrack(b)
  && a.classificationTier === b.classificationTier
  && shapeOf(trackBody(a)) === shapeOf(trackBody(b))
  && (a.classificationHistory || []).length === (b.classificationHistory || []).length
  && (a.correlatedGhostIds || []).length === (b.correlatedGhostIds || []).length;

// Возвращает число выполненных сравнений между последовательными ходами.
function assertStableTransition(prev, cur, label) {
  let comparisons = 0;
  if (!prev) return { comparisons, whole: false };

  const prevTracks = new Map(prev.tracks.map((tr) => [tr.trackId, tr]));
  for (const tr of cur.tracks) {
    const old = prevTracks.get(tr.trackId);
    if (!comparableTracks(old, tr)) continue;
    const before = bytesOf(trackBody(old));
    const after = bytesOf(trackBody(tr));
    const eps = trackSerializationEpsilon(tr);
    assert.ok(after <= before + eps, label + ": заполненный трек " + tr.trackId + " вырос с " + before + " до " + after + " (допуск " + eps + ")");
    comparisons++;
  }

  for (const [id, history] of Object.entries(cur.observerHistories || {})) {
    const old = prev.observerHistories?.[id];
    if (!old || old.length < L.maxObserverHistoryPerObserver || history.length < L.maxObserverHistoryPerObserver) continue;
    // Выравниваем переменные значения: сравнивается объём хранимых записей.
    // Поля, добавленные в запись, сохраняются и увеличивают нормализованный размер.
    const normalized = (h) => bytesOf(h.map((e) => {
      let summaryRu = e.summaryRu || "";
      // Из пояснения исключаем переменные идентификатор, ход и название ступени.
      const parts = [e.contactId, CONTACT_CLASSIFICATION_TIER_RU[e.tier] ?? e.tier].filter((x) => x != null).sort((a, b) => String(b).length - String(a).length);
      for (const part of parts) {
        if (part != null && String(part).length) summaryRu = summaryRu.replace(String(part), "");
      }
      summaryRu = summaryRu.replace("ход " + e.turn, "ход ");
      return { ...e, turn: 0, contactId: null, sensorType: null, tier: null, position: null, summaryRu };
    }));
    const before = normalized(old);
    const after = normalized(history);
    const eps = 2 * L.maxObserverHistoryPerObserver;
    assert.ok(after <= before + eps, label + ": заполненная история " + id + " выросла с " + before + " до " + after);
    comparisons++;
  }

  const prevActive = prev.tracks.filter((tr) => tr.status === "active");
  const curActive = cur.tracks.filter((tr) => tr.status === "active");
  const whole = curActive.length > 0
    && activeSet(prev) === activeSet(cur)
    && curActive.every((tr) => comparableTracks(prevTracks.get(tr.trackId), tr));
  if (whole) {
    const before = prevActive.reduce((s, tr) => s + bytesOf(trackBody(tr)), 0);
    const after = curActive.reduce((s, tr) => s + bytesOf(trackBody(tr)), 0);
    const eps = curActive.reduce((s, tr) => s + trackSerializationEpsilon(tr), 0);
    assert.ok(after <= before + eps, label + ": стабильный набор треков вырос с " + before + " до " + after);
  }
  return { comparisons, whole };
}

test("5. Полигон 20 ходов (оба ИИ, seed 20220224): ограниченные треки, истории, призраки и размер contactTracker + intelViews", async (t) => {
  for (const [name, entry] of Object.entries(TRACKER_PARAMS.tracker)) {
    assert.ok(Number.isInteger(entry.value) && entry.value > 0, name);
    assert.equal(SENSOR_FUSION_TRACKER_LIMITS[name], entry.value, name + " совпадает с data/sensor_fusion_params.json");
  }
  const setup = createDefaultSandboxSetup();
  setup.sides.zsu.control = "ai";
  setup.sides.rf.control = "ai";
  const sc = buildSandboxScenarioWithPersonnel(setup);
  const gs = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  applySandboxScenarioToState(gs, sc);
  assert.equal(gs.seed, 20220224);

  // Один общий прогон 20 ходов для всех проверок ниже.
  const participants = new Set(gs.units.map((u) => String(u.id)));
  const initialSoldiers = gs.units.reduce((s, u) => s + (u.soldiers || []).length, 0);
  const snapshots = [];
  let firstTurnHash = null;
  for (let turn = 1; turn <= 20; turn++) {
    resolveTurn(gs, { returnFire: true });
    for (const u of gs.units) participants.add(String(u.id));
    const views = Object.values(gs.intelViews || {});
    snapshots.push({
      turn,
      trackerTurn: gs.contactTracker.turn,
      tracker: JSON.stringify(gs.contactTracker),
      trackerBytes: bytesOf(gs.contactTracker),
      intelBytes: bytesOf(gs.intelViews),
      unitCount: gs.units.length,
      views: views.map((v) => ({
        ownUnits: (v.ownUnits || []).length,
        enemyContacts: (v.enemyContacts || []).length,
        soldiers: (v.ownUnits || []).reduce((s, u) => s + (u.soldiers || []).length, 0),
        ownBytes: bytesOf(v.ownUnits || []),
      })),
    });
    if (turn === 1) {
      firstTurnHash = crypto.createHash("sha256").update(JSON.stringify({ ct: gs.contactTracker, iv: gs.intelViews })).digest("hex");
    }
  }
  assert.equal(snapshots.length, 20);
  const decoded = snapshots.map((s) => ({ ...s, tracker: JSON.parse(s.tracker) }));

  await t.test("абсолютный размер и компактность intelViews на каждом ходу", () => {
    for (const s of decoded) {
      const combined = s.trackerBytes + s.intelBytes;
      assert.ok(combined <= 5 * 1024 * 1024, "ход " + s.turn + ": contactTracker+intelViews=" + (combined / 1e6).toFixed(2) + " MB > 5 MB");
      assert.ok(s.tracker.tracks.length <= 250, "ход " + s.turn + ": слишком много треков: " + s.tracker.tracks.length);
      for (const v of s.views) {
        assert.ok(v.ownUnits <= s.unitCount, "ход " + s.turn + ": ownUnits");
        assert.ok(v.enemyContacts <= s.unitCount, "ход " + s.turn + ": enemyContacts");
      }
      assert.ok(s.views.reduce((sum, v) => sum + v.soldiers, 0) <= Math.max(initialSoldiers, gs.units.reduce((sum, u) => sum + (u.soldiers || []).length, 0)),
        "ход " + s.turn + ": бойцы не должны дублироваться в intelViews");
    }
  });

  await t.test("размер каждого трека и ограниченность кольцевых буферов", () => {
    for (const s of decoded) {
      assert.equal(s.trackerTurn, s.turn, "трекер обновлён на ходу " + s.turn);
      assertTrackerBounds(s.tracker, participants, "ход " + s.turn);
    }
    assert.ok(decoded.some((s) => s.tracker.tracks.some((tr) => tr.status === "active")), "сценарий должен содержать контакты");
  });

  await t.test("призраки истекают через ghostExpireTurns независимо от времени контакта", () => {
    for (let i = 0; i < decoded.length; i++) {
      assertGhostTransitions(i ? decoded[i - 1].tracker : null, decoded[i].tracker, "ход " + decoded[i].turn);
    }
  });

  await t.test("размер не растёт при стабильном сопровождении и заполненных буферах", () => {
    let comparisons = 0;
    for (let i = 1; i < decoded.length; i++) {
      comparisons += assertStableTransition(decoded[i - 1].tracker, decoded[i].tracker,
        "ходы " + decoded[i - 1].turn + "–" + decoded[i].turn).comparisons;
    }
    assert.ok(comparisons > 0, "в сценарии должны быть сравнения заполненных буферов");
  });

  await t.test("детерминизм первого хода", () => {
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
    assert.equal(run1Hash(), firstTurnHash, "результаты contactTracker и intelViews должны быть детерминированы");
  });
});

test("5a. Стабильный набор целей не увеличивает трекер при любом времени первого контакта", () => {
  const participants = new Set(["obs_a", "obs_b", "tgt_a", "tgt_b"]);
  const fillTurns = Math.max(L.maxTrackObservations, L.maxObserverHistoryPerObserver, L.maxClassificationHistoryPerTrack);
  for (const firstContact of [1, 1 + L.ghostExpireTurns * 2]) {
    let tr = createContactTracker();
    const step = (turn, observations) => {
      tr = trackContacts(tr, observations, turn);
      // Как в движке ходов: журнал передаётся дальше и не хранится в трекере.
      tr.logEntries = [];
      assertTrackerBounds(tr, participants, "ход " + turn);
    };
    const observations = (turn) => [
      { sourceType: "ground_observer", observerId: "obs_a", targetId: "tgt_a", side: "zsu", position: P1, confidence: 0.9, vehicleType: "БТР-80", turn },
      { sourceType: "radar", observerId: "obs_a", targetId: "tgt_a", side: "zsu", position: P1, confidence: 0.9, turn },
      { sourceType: "ground_observer", observerId: "obs_b", targetId: "tgt_b", side: "rf", position: P2, confidence: 0.9, vehicleType: "БТР-80", turn },
      { sourceType: "radar", observerId: "obs_b", targetId: "tgt_b", side: "rf", position: P2, confidence: 0.9, turn },
    ];
    for (let turn = 1; turn < firstContact; turn++) step(turn, []);
    const stableFrom = firstContact + fillTurns;
    const duration = fillTurns * 4 + L.maxRetiredTracks;
    let anchor = null;
    let prev = null;
    let wholeComparisons = 0;
    for (let turn = firstContact; turn <= stableFrom + duration; turn++) {
      step(turn, observations(turn));
      assert.equal(tr.tracks.filter((x) => x.status === "active").length, 2);
      if (turn === stableFrom) anchor = structuredClone(tr);
      if (turn > stableFrom) {
        const result = assertStableTransition(prev, tr, "ход " + turn);
        if (result.whole) wholeComparisons++;
        // Допуск от начального стабильного состояния, чтобы малый прирост не накапливался.
        const eps = tr.tracks.reduce((s, x) => s + trackSerializationEpsilon(x), 0)
          + participants.size * SERIALIZATION_JITTER_BYTES * L.maxObserverHistoryPerObserver;
        assert.ok(bytesOf(tr) <= bytesOf(anchor) + eps,
          "ход " + turn + ": трекер вырос относительно стабильного состояния: " + bytesOf(anchor) + " -> " + bytesOf(tr));
      }
      prev = structuredClone(tr);
    }
    assert.equal(wholeComparisons, duration, "каждый ход стабильного периода должен проверяться");

    const lostAt = stableFrom + duration + 1;
    for (let age = 0; age < L.ghostExpireTurns; age++) {
      step(lostAt + age, []);
      assert.equal(tr.tracks.filter((x) => x.status === "ghost").length, 2, "возраст призрака " + age);
    }
    const beforeExpiry = structuredClone(tr);
    step(lostAt + L.ghostExpireTurns, []);
    assert.equal(tr.tracks.length, 0, "призраки истекают через ghostExpireTurns");
    assertGhostTransitions(beforeExpiry, tr, "истечение");
    assert.equal(tr.retiredTracks.filter((r) => r.status === "expired").length, 2);
  }
});

test("5b. Повторная связь «призраков» с одним треком хранит только последние maxCorrelatedGhostsPerTrack", () => {
  let tr = createContactTracker();
  const main = { sourceType: "uav", observerId: "obs_a", targetId: "main", side: "zsu", position: P1, vehicleType: "БТР-80" };
  const linked = [];
  let turn = 0;
  for (let i = 0; i < L.maxCorrelatedGhostsPerTrack * 3; i++) {
    tr = trackContacts(tr, [main, { ...main, targetId: "ghost_" + i, position: { lat: 50.62, lon: 30.20 } }], ++turn);
    tr = trackContacts(tr, [main], ++turn);
    const ghost = tr.tracks.find((x) => x.status === "ghost");
    const active = tr.tracks.find((x) => x.status === "active" && x.targetId === "main");
    assert.ok(ghost && active);
    linked.push(ghost.trackId);
    tr = trackContacts(tr, [main, {
      sourceType: "sigint", sourceId: "rtr", side: "zsu", trackId: active.trackId,
      position: P1, confirmCorrelation: true, ghostTrackId: ghost.trackId,
    }], ++turn);
    const current = tr.tracks.find((x) => x.trackId === active.trackId);
    assert.deepEqual(current.correlatedGhostIds, linked.slice(-L.maxCorrelatedGhostsPerTrack));
  }
  assert.equal(TRACKER_PARAMS.tracker.maxCorrelatedGhostsPerTrack.tag, "допущение");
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

test("7. Дегидратация intelView (JSON round-trip и { ...view }): planAiTurn видит тот же близкий контакт, что и по живому view", () => {
  // Минимальное состояние с ручным близким контактом: не зависит от начальной расстановки «Полигона».
  const at = (eastM, northM = 0) => {
    const p = offsetMeters(P1, eastM, northM);
    return { lat: p.lat, lon: p.lon, mgrs: p.mgrs };
  };
  const close = [
    { id: "rf-close-c", side: "rf", name: "Близкая цель 1", type: "t72b", position: at(40, 0) },
    { id: "rf-close-a", side: "rf", name: "Близкая цель 2", type: "t72b", position: at(70, 30) },
    { id: "rf-close-b", side: "rf", name: "Близкая цель 3", type: "t72b", position: at(90, -30) },
  ];
  for (const e of close) e.soldiers = [{ id: e.id + "-s1", alive: true }];
  const hidden = { id: "rf-hidden-far", side: "rf", name: "Далёкая скрытая цель", type: "infantry", position: at(20000, 0) };
  const observer = {
    id: "zsu-observer",
    side: "zsu",
    name: "Наблюдатель",
    type: "infantry",
    position: at(0, 0),
    soldiers: [{ id: "zsu-observer-s1", alive: true, weaponId: "ak74" }],
    detectedEnemyIds: [...close.map((e) => e.id), hidden.id],
  };
  const gs = { seed: 7, turn: 1, intel: createIntelState({ seed: 7 }), units: [observer, ...close, hidden] };
  updateFogOfWar(gs, 1, { light: "day", weather: "clear", sides: ["zsu"] });

  const idsOf = (list) => list.map((e) => e.id);
  const copies = (v) => [
    ["live", v],
    ["JSON.parse(JSON.stringify(view))", JSON.parse(JSON.stringify(v))],
    ["{ ...view }", { ...v }],
  ];

  const live = buildIntelViewForSide(gs, "zsu", { turn: 1 });
  const expectedIds = idsOf(live.detectedEnemies);
  const expectedCount = expectedIds.length;
  assert.ok(expectedCount > 0, "близкие цели должны быть обнаружены наблюдателем ЗСУ");
  const liveAiIds = idsOf(aiViewFor(gs, "zsu", { view: live }).detectedEnemies);
  assert.equal(liveAiIds.length, expectedCount, "ИИ должен видеть все обнаруженные контакты живого view");

  const checkKnownIds = (view, label) => {
    const known = view.ownUnits.find((u) => u.id === observer.id).detectedEnemyIds;
    assert.deepEqual(known, view.detectedEnemies.map((c) => c.id), label + ": ownUnits[].detectedEnemyIds — только известные стороне идентификаторы");
    assert.ok(!JSON.stringify(view).includes(hidden.id), label + ": скрытый противник не должен утекать");
  };

  const plans = [];
  for (const [label, v] of copies(live)) {
    assert.ok(Array.isArray(v.detectedEnemies), label + ": detectedEnemies должен сохраняться");
    assert.deepEqual(idsOf(v.detectedEnemies), expectedIds, label + ": те же идентификаторы в том же порядке");
    assert.deepEqual(v.detectedEnemies, live.detectedEnemies, label + ": те же данные контактов");
    checkKnownIds(v, label);

    const ai = aiViewFor(gs, "zsu", { view: v }).detectedEnemies;
    assert.ok(ai.length > 0, label + ": viewFor должен видеть врагов");
    assert.equal(ai.length, expectedCount, label + ": viewFor должен видеть столько же врагов");
    assert.deepEqual(idsOf(ai), liveAiIds, label + ": viewFor должен видеть те же идентификаторы в том же порядке");

    const plan = planAiTurn(gs, "zsu", { view: v });
    assert.ok(plan.viewSummary.detectedEnemyCount > 0, label + ": planAiTurn должен видеть врагов");
    assert.equal(plan.viewSummary.detectedEnemyCount, expectedCount, label + ": planAiTurn должен видеть столько же врагов");
    assert.deepEqual(plan.viewSummary.detectedEnemyIds, liveAiIds, label + ": planAiTurn должен видеть те же идентификаторы в том же порядке");
    plans.push(plan);
  }
  for (const plan of plans.slice(1)) assert.equal(plan.orders.length, plans[0].orders.length);

  // Проверка отсутствия поля soldiers в компактном detectedEnemies
  for (const e of JSON.parse(JSON.stringify(live)).detectedEnemies) {
    assert.equal("soldiers" in e, false, "detectedEnemies не должен дублировать массив soldiers");
  }

  // Неопознанный контакт остаётся обезличенным и после копирования view
  const anon = structuredClone(gs);
  const anonContact = anon.intel.contacts.zsu[close[0].id];
  assert.ok(anonContact, "близкая цель должна иметь контакт");
  anonContact.level = "detected";
  const anonLive = buildIntelViewForSide(anon, "zsu", { turn: 1 });
  const anonIds = idsOf(anonLive.detectedEnemies);
  assert.ok(anonIds.includes(anonContact.contactId));
  for (const [label, v] of copies(anonLive)) {
    assert.deepEqual(idsOf(v.detectedEnemies), anonIds, label + ": обезличенный контакт сохраняется");
    checkKnownIds(v, label);
    assert.ok(!JSON.stringify(v).includes(close[0].id), label + ": Actual ID неопознанного контакта не должен утекать");
  }
});
