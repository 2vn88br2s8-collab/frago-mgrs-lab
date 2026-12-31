// Тесты компактного сохранения истории, дельт, экспорта, гидрации разведки и дебаунса автосохранения.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createHistoryStore,
  recordTurnSnapshot,
  listTurns,
  rewindToTurn,
  exportSaveJson,
  exportSaveJsonChunks,
  importSaveJson,
  saveToStorage,
  loadFromStorage,
  createAutosaveScheduler,
} from "../src/save_history.js";
import {
  COMPACT_FORMAT_VERSION,
  stringifyCompact,
  stringifyCompactChunks,
  computeDelta,
  applyDelta,
} from "../src/save_compact.js";
import { DeterministicRng } from "../src/rng.js";
import {
  saveBattleRecording,
  createReplayController,
} from "../src/battle_replay.js";
import {
  createGameState,
  serializeGameState,
} from "../src/turn_engine.js";
import {
  createDefaultSandboxSetup,
  applySandboxScenarioToState,
} from "../src/quick_battle.js";
import { buildSandboxScenarioWithPersonnel } from "../src/sandbox_personnel_factory.js";
import { buildIntelViewForSide } from "../src/fow_istar.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log("  PASS:", name);
  } catch (err) {
    failed++;
    console.error("  FAIL:", name);
    console.error("   ", err && err.stack ? err.stack : err);
  }
}

function makeRichState(turn, seed = 20220224) {
  const rng = new DeterministicRng(seed + turn);
  rng.next();
  const baseUnits = [
    {
      id: "u_zsu_1",
      name: "1 мб",
      side: "ZSU",
      faction: "ZSU",
      status: "ready",
      position: { lat: 50.60 + turn * 0.001, lon: 30.19 + turn * 0.001 },
      personnel: [
        { id: "s1", status: turn >= 3 ? "WIA" : "OK", hp: Math.max(20, 100 - turn * 15) },
        { id: "s2", status: "OK", hp: 100 },
      ],
    },
    {
      id: "u_rf_1",
      name: "1 бтг",
      side: "RF",
      faction: "RF",
      status: turn >= 4 ? "suppressed" : "ready",
      position: { lat: 50.63 - turn * 0.001, lon: 30.22 - turn * 0.001 },
      personnel: [
        { id: "r1", status: turn >= 2 ? "KIA" : "OK", hp: turn >= 2 ? 0 : 100 },
      ],
    },
  ];
  const initialUnits = [
    {
      id: "u_zsu_1",
      name: "1 мб",
      side: "ZSU",
      faction: "ZSU",
      status: "ready",
      position: { lat: 50.60, lon: 30.19 },
      personnel: [
        { id: "s1", status: "OK", hp: 100 },
        { id: "s2", status: "OK", hp: 100 },
      ],
    },
    {
      id: "u_rf_1",
      name: "1 бтг",
      side: "RF",
      faction: "RF",
      status: "ready",
      position: { lat: 50.63, lon: 30.22 },
      personnel: [
        { id: "r1", status: "OK", hp: 100 },
      ],
    },
  ];
  return {
    turn,
    phase: turn === 0 ? "planning" : "resolution",
    rng,
    createdAt: new Date("2026-12-31T10:00:00.000Z"),
    flags: new Set(["fog", "turn_" + turn]),
    metrics: new Map([["turn", turn], ["kills", turn >= 2 ? 1 : 0]]),
    units: baseUnits,
    initialUnits,
    initialUnitsSnapshot: JSON.parse(JSON.stringify(initialUnits)),
    log: Array.from({ length: turn + 1 }, (_, i) => ({ turn: i, text: "Событие хода " + i })),
    intelViews: {
      ZSU: {
        side: "ZSU",
        turn,
        ownUnits: [baseUnits[0]],
        enemyContacts: [{ id: "u_rf_1", contactLevel: "detected", lastKnownPosition: { ...baseUnits[1].position }, confidence: 0.8 }],
      },
      RF: {
        side: "RF",
        turn,
        ownUnits: [baseUnits[1]],
        enemyContacts: [],
      },
    },
  };
}

function makeMemoryStorage(maxBytes = Infinity) {
  const data = new Map();
  return {
    _data: data,
    getItem(k) { return data.has(k) ? data.get(k) : null; },
    setItem(k, v) {
      const s = String(v);
      if (s.length > maxBytes) {
        const err = new Error("QuotaExceededError: storage limit exceeded");
        err.name = "QuotaExceededError";
        throw err;
      }
      data.set(k, s);
    },
    removeItem(k) { data.delete(k); },
  };
}

console.log("=== sandbox_save_compact.test.mjs ===");

await runTest("1. Round-trip equality of current state + Maps/Sets/Dates/RNG + hydrated intelViews", () => {
  const t0 = makeRichState(0);
  const store = createHistoryStore(t0, { seed: 20220224, summary: "Старт" });
  for (let t = 1; t <= 5; t++) {
    recordTurnSnapshot(store, makeRichState(t), { summary: "Ход " + t });
  }
  const expectedT5 = makeRichState(5);

  const json = exportSaveJson(store);
  assert.ok(!json.includes("\n  "), "exportSaveJson must be compact, not pretty-printed");
  const chunks = exportSaveJsonChunks(store);
  assert.equal(chunks.join(""), json, "exportSaveJsonChunks must match exportSaveJson");

  const parsed = JSON.parse(json);
  assert.equal(parsed.format, COMPACT_FORMAT_VERSION);

  const restored = importSaveJson(json);
  assert.equal(restored.currentTurn, 5);
  assert.equal(listTurns(restored).length, 6);

  const liveT5 = rewindToTurn(restored, 5);
  assert.equal(liveT5.turn, expectedT5.turn);
  assert.equal(liveT5.phase, expectedT5.phase);
  assert.ok(liveT5.createdAt instanceof Date);
  assert.equal(liveT5.createdAt.toISOString(), expectedT5.createdAt.toISOString());
  assert.ok(liveT5.flags instanceof Set);
  assert.deepEqual([...liveT5.flags], [...expectedT5.flags]);
  assert.ok(liveT5.metrics instanceof Map);
  assert.deepEqual([...liveT5.metrics.entries()], [...expectedT5.metrics.entries()]);
  assert.ok(liveT5.rng instanceof DeterministicRng);
  assert.equal(liveT5.rng.next(), expectedT5.rng.next(), "RNG state must match after round-trip");
  assert.deepEqual(liveT5.units, expectedT5.units);
  assert.deepEqual(liveT5.initialUnits, expectedT5.initialUnits);
  assert.deepEqual(liveT5.initialUnitsSnapshot, expectedT5.initialUnitsSnapshot);
  assert.deepEqual(liveT5.log, expectedT5.log);

  // Hydrated intelView non-enumerable aliases from fow_istar.hydrateIntelView
  assert.ok(liveT5.intelViews && liveT5.intelViews.ZSU, "intelViews.ZSU present");
  assert.deepEqual(liveT5.intelViews.ZSU.friendlyUnits, liveT5.intelViews.ZSU.ownUnits, "friendlyUnits alias hydrated");
  assert.deepEqual(liveT5.intelViews.ZSU.enemies, liveT5.intelViews.ZSU.enemyContacts, "enemies alias hydrated");
  assert.deepEqual(liveT5.intelViews.ZSU.contacts, liveT5.intelViews.ZSU.enemyContacts, "contacts alias hydrated");
  assert.equal(liveT5.intelViews.ZSU.detectedEnemies.length, 1, "detectedEnemies alias hydrated");
});

await runTest("2. Replay frames rebuilt from delta store equal frames from full snapshots", () => {
  const fullStates = [];
  for (let t = 0; t <= 4; t++) fullStates.push(makeRichState(t));

  // New delta-backed store
  const deltaStore = createHistoryStore(fullStates[0], { seed: 20220224, summary: "T0" });
  for (let t = 1; t < fullStates.length; t++) {
    recordTurnSnapshot(deltaStore, fullStates[t], { summary: "T" + t });
  }
  const importedStore = importSaveJson(exportSaveJson(deltaStore));

  // Old-style full-snapshot store
  const legacyStore = {
    schemaVersion: "frago-mgrs-save/v1",
    seed: 20220224,
    currentTurn: 4,
    snapshots: fullStates.map((st, idx) => ({
      turn: idx,
      savedAt: "2026-12-31T10:00:00.000Z",
      summary: "T" + idx,
      zsuReady: 1,
      rfReady: 1,
      eventsCount: st.log.length,
      state: JSON.parse(JSON.stringify(st)),
    })),
  };

  const recDelta = saveBattleRecording(importedStore);
  const recLegacy = saveBattleRecording(legacyStore);
  assert.equal(recDelta.snapshots.length, recLegacy.snapshots.length, "same number of replay frames");

  const ctrlDelta = createReplayController(recDelta);
  const ctrlLegacy = createReplayController(recLegacy);
  for (let i = 0; i < recLegacy.snapshots.length; i++) {
    const fDelta = ctrlDelta.seekTurn(i);
    const fLegacy = ctrlLegacy.seekTurn(i);
    assert.equal(fDelta.turn, fLegacy.turn);
    assert.deepEqual(fDelta.units, fLegacy.units, "replay units match at frame " + i);
    assert.deepEqual(fDelta.events, fLegacy.events, "replay events match at frame " + i);
  }
});

await runTest("3. Old-format v1 full-snapshot save loads cleanly and hydrates intelViews", () => {
  const s0 = makeRichState(0);
  const s1 = makeRichState(1);
  const legacyPayload = {
    schemaVersion: "frago-mgrs-save/v1",
    exportedAt: "2026-01-01T00:00:00.000Z",
    seed: 20220224,
    currentTurn: 1,
    snapshots: [
      {
        turn: 0,
        savedAt: "2026-01-01T00:00:00.000Z",
        summary: "Старт",
        zsuReady: 1,
        rfReady: 1,
        eventsCount: 1,
        state: {
          turn: 0,
          units: s0.units,
          initialUnits: s0.initialUnits,
          log: s0.log,
          intelViews: s0.intelViews,
        },
      },
      {
        turn: 1,
        savedAt: "2026-01-01T00:05:00.000Z",
        summary: "Ход 1",
        zsuReady: 1,
        rfReady: 1,
        eventsCount: 2,
        state: {
          turn: 1,
          units: s1.units,
          initialUnits: s1.initialUnits,
          log: s1.log,
          intelViews: s1.intelViews,
        },
      },
    ],
  };

  // Pretty-printed legacy JSON without format field
  const legacyJson = JSON.stringify(legacyPayload, null, 2);
  const store = importSaveJson(legacyJson);
  assert.equal(store.currentTurn, 1);
  assert.equal(listTurns(store).length, 2);

  const st1 = rewindToTurn(store, 1);
  assert.equal(st1.turn, 1);
  assert.deepEqual(st1.units, s1.units);
  assert.deepEqual(st1.intelViews.ZSU.friendlyUnits, st1.intelViews.ZSU.ownUnits, "legacy intelView hydrated");
});

await runTest("4. Synthetic T6 battalion-vs-battalion size & export speed bound (< 60 MB, < 2000 ms)", () => {
  const cfg = createDefaultSandboxSetup();
  cfg.seed = 20260401;
  const scenario = buildSandboxScenarioWithPersonnel(cfg);
  const state = createGameState({ ...scenario, units: scenario.units, turn: 1, playerSide: scenario.playerSide });
  applySandboxScenarioToState(state, scenario);
  const baseSnap = serializeGameState(state);
  baseSnap.initialUnitsSnapshot = JSON.parse(JSON.stringify(baseSnap.initialUnits || baseSnap.units));
  baseSnap.intelViews = {
    zsu: buildIntelViewForSide(state, "zsu"),
    rf: buildIntelViewForSide(state, "rf"),
  };
  baseSnap.log = [{ turn: 0, text: "Начало боя на Полигоне" }];

  function mutateSnapshot(prev, turn) {
    const next = JSON.parse(JSON.stringify(prev));
    next.turn = turn;
    for (let i = 0; i < next.units.length; i++) {
      const u = next.units[i];
      const dir = u.side === "ZSU" ? 1 : -1;
      if (u.position) {
        u.position.lat += dir * 0.0008;
        u.position.lon += dir * 0.0006;
      }
      if (Array.isArray(u.personnel) && u.personnel.length > 0) {
        const sIdx = (turn * 7 + i) % u.personnel.length;
        u.personnel[sIdx].status = turn % 2 === 0 ? "WIA" : "KIA";
      }
    }
    for (let k = 0; k < 25; k++) {
      next.log.push({ turn, text: "Ход " + turn + ": огневой контакт #" + k });
    }
    return next;
  }

  const snaps = [baseSnap];
  for (let t = 1; t <= 6; t++) snaps.push(mutateSnapshot(snaps[t - 1], t));

  const store = createHistoryStore(snaps[0], { seed: cfg.seed, summary: "T0" });
  for (let t = 1; t <= 6; t++) recordTurnSnapshot(store, snaps[t], { summary: "T" + t });

  const t0 = performance.now();
  const json = exportSaveJson(store);
  const elapsedMs = performance.now() - t0;
  const sizeMB = Buffer.byteLength(json, "utf8") / (1024 * 1024);

  console.log(`    [T6 bench] export=${elapsedMs.toFixed(1)} ms, size=${sizeMB.toFixed(2)} MB (7 snapshots)`);
  assert.ok(sizeMB < 60, `Export size ${sizeMB.toFixed(2)} MB must be < 60 MB`);
  assert.ok(elapsedMs < 2000, `Export time ${elapsedMs.toFixed(1)} ms must be < 2000 ms`);

  // Verify T6 round-trip equality on units and log
  const imported = importSaveJson(json);
  const t6 = rewindToTurn(imported, 6);
  assert.equal(t6.turn, 6);
  assert.equal(t6.units.length, snaps[6].units.length);
  assert.equal(t6.log.length, snaps[6].log.length);
  assert.deepEqual(t6.units[0].position, snaps[6].units[0].position);
});

await runTest("5. Storage quota fallback keeps latest state or skips with warning, never throws", () => {
  const store = createHistoryStore(makeRichState(0), { seed: 42, summary: "T0" });
  for (let t = 1; t <= 5; t++) recordTurnSnapshot(store, makeRichState(t), { summary: "T" + t });

  const fullBytes = exportSaveJson(store).length;
  const latestOnlyStore = createHistoryStore(rewindToTurn(store, 5), { seed: 42, summary: "T5" });
  const latestBytes = exportSaveJson(latestOnlyStore).length;
  assert.ok(latestBytes < fullBytes, "latest-only payload is smaller than full history");

  // Cap between latestBytes and fullBytes -> must trim to latest
  const cap = Math.floor((latestBytes + fullBytes) / 2);
  const limitedStorage = makeMemoryStorage(cap);
  const resTrim = saveToStorage(store, limitedStorage, "k_trim");
  assert.equal(resTrim.ok, true);
  assert.equal(resTrim.trimmedToLatest, true);
  assert.ok(typeof resTrim.warning === "string" && resTrim.warning.length > 0);

  const loaded = loadFromStorage(limitedStorage, "k_trim");
  assert.equal(loaded.ok, true);
  assert.equal(loaded.store.currentTurn, 5);
  assert.equal(loaded.store.snapshots.length, 1);

  // Tiny cap (even latest doesn't fit) -> must return ok:false, never throw
  const tinyStorage = makeMemoryStorage(10);
  const resFail = saveToStorage(store, tinyStorage, "k_fail");
  assert.equal(resFail.ok, false);
  assert.ok(typeof resFail.error === "string" && resFail.error.length > 0);
});

await runTest("6. Autosave debounce does not run synchronously inside a turn and coalesces rapid calls", async () => {
  let saveCalls = 0;
  let idleCalls = 0;
  const errors = [];

  const scheduler = createAutosaveScheduler({
    save: () => { saveCalls++; },
    delayMs: 25,
    idleTimeoutMs: 100,
    onError: (e) => errors.push(e),
    scheduleIdle: (fn) => {
      idleCalls++;
      return setTimeout(() => fn(), 5);
    },
  });

  // Simulate end-of-turn calling schedule() multiple times synchronously
  scheduler.schedule();
  scheduler.schedule();
  scheduler.schedule();
  assert.equal(saveCalls, 0, "must NOT run synchronously inside the turn");
  assert.equal(scheduler.isPending(), true);

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(saveCalls, 1, "rapid calls must coalesce into 1 deferred save");
  assert.equal(idleCalls, 1, "must defer through idle scheduler");
  assert.equal(scheduler.isPending(), false);
  assert.equal(errors.length, 0);

  // Error inside save must never throw
  const throwingScheduler = createAutosaveScheduler({
    save: () => { throw new Error("boom"); },
    delayMs: 10,
    onError: (e) => errors.push(e.message),
  });
  throwingScheduler.schedule();
  throwingScheduler.flush();
  assert.deepEqual(errors, ["boom"]);
});

await runTest("7. Static hygiene: no nondeterministic RNG, no forbidden abbreviation, no DOM globals in save modules", () => {
  const rnd = "Math." + "random(";
  const forbidden = "\u0411\u0420\u041e";
  for (const rel of ["src/save_compact.js", "src/save_history.js"]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.ok(!src.includes(rnd), rel + " must not contain " + rnd);
    assert.ok(!src.includes(forbidden), rel + " must not contain forbidden abbreviation");
    assert.ok(!/\b(window|document|localStorage|sessionStorage)\b/.test(src), rel + " must not reference DOM globals");
  }
});

console.log(`\nИтого: ${passed} PASS, ${failed} FAIL`);
if (failed > 0) process.exit(1);
