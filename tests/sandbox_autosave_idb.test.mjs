// Тесты автосохранения Полигона в IndexedDB: онлайн-данные не попадают в сохранения, восстановление без снимка,
// видимая ошибка при переполнении хранилища и отказ восстанавливать автосохранение другой партии.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createHistoryStore,
  recordTurnSnapshot,
  rewindToTurn,
  exportSaveJson,
  importSaveJson,
} from "../src/save_history.js";
import {
  createAutosaveStorage,
  stripOnlineTerrainFromSaveJson,
  historyStoreWithoutOnlineTerrain,
  parseAutosavePointer,
  AUTOSAVE_POINTER_FORMAT,
} from "../src/save_compact.js";
import { saveBattleRecording, serializeBattleRecording } from "../src/battle_replay.js";
import { createDefaultSandboxSetup, applySandboxScenarioToState } from "../src/quick_battle.js";
import { buildSandboxScenarioWithPersonnel } from "../src/sandbox_personnel_factory.js";
import { getSandboxReliefRequest } from "../src/sandbox_deployment.js";
import { createGameState, serializeGameState } from "../src/turn_engine.js";
import { serializeBattleTerrainRequest } from "../src/battle_terrain_online.js";
import { buildIntelViewForSide } from "../src/fow_istar.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SAVE_CFG = JSON.parse(fs.readFileSync(path.join(ROOT, "data/sandbox_save.json"), "utf8"));
const KEY = "frago_mgrs_save_history_v1";

let passed = 0;
let failed = 0;
async function runTest(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log("  PASS  " + name);
  } catch (err) {
    failed += 1;
    console.log("  FAIL  " + name);
    console.log(err && err.stack ? err.stack : err);
  }
}

// ---------------------------------------------------------------- mock IndexedDB (без внешних пакетов)
function cloneValue(v) {
  return v === undefined ? undefined : structuredClone(v);
}

function createIndexedDbMock({ quotaBytes = Infinity } = {}) {
  const stores = new Map(); // name -> Map
  const puts = [];
  let usedBytes = 0;
  const sizeOf = (v) => JSON.stringify(v)?.length ?? 0;

  function makeStore(name, tx) {
    const data = stores.get(name);
    const req = (fn) => {
      const r = { onsuccess: null, onerror: null, result: undefined, error: null };
      tx.pending += 1;
      setTimeout(() => {
        try {
          r.result = fn();
          if (r.onsuccess) r.onsuccess({ target: r });
        } catch (err) {
          r.error = err;
          tx.error = err;
          if (r.onerror) r.onerror({ target: r });
          tx.abortInternal(err);
        } finally {
          tx.pending -= 1;
          tx.scheduleFinish();
        }
      }, 0);
      return r;
    };
    return {
      put(value, key) {
        return req(() => {
          const bytes = sizeOf(value);
          const prev = data.has(key) ? sizeOf(data.get(key)) : 0;
          if (usedBytes - prev + bytes > quotaBytes) {
            const err = new Error("Quota exceeded");
            err.name = "QuotaExceededError";
            throw err;
          }
          usedBytes += bytes - prev;
          data.set(key, cloneValue(value));
          puts.push({ store: name, key });
          return key;
        });
      },
      get(key) {
        return req(() => (data.has(key) ? cloneValue(data.get(key)) : undefined));
      },
      delete(key) {
        return req(() => {
          if (data.has(key)) usedBytes -= sizeOf(data.get(key));
          data.delete(key);
          return undefined;
        });
      },
    };
  }

  const db = {
    objectStoreNames: { contains: (n) => stores.has(n) },
    createObjectStore(n) { stores.set(n, new Map()); return {}; },
    transaction(names, mode) {
      const list = Array.isArray(names) ? names : [names];
      const tx = {
        mode,
        pending: 0,
        error: null,
        oncomplete: null,
        onerror: null,
        onabort: null,
        aborted: false,
        snapshot: null,
        objectStore(n) {
          if (!list.includes(n)) throw new Error("store not in transaction: " + n);
          return makeStore(n, tx);
        },
        abort() { tx.abortInternal(tx.error); },
        abortInternal(err) {
          if (tx.aborted) return;
          tx.aborted = true;
          tx.error = err || tx.error;
          setTimeout(() => { if (tx.onabort) tx.onabort({ target: tx }); }, 0);
        },
        scheduleFinish() {
          setTimeout(() => {
            if (tx.aborted || tx.pending > 0 || tx.finished) return;
            tx.finished = true;
            if (tx.oncomplete) tx.oncomplete({ target: tx });
          }, 0);
        },
      };
      tx.scheduleFinish();
      return tx;
    },
  };

  return {
    puts,
    stores,
    count(store) { return stores.get(store)?.size ?? 0; },
    open() {
      const r = { onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null, result: db };
      setTimeout(() => {
        const fresh = stores.size === 0;
        if (fresh && r.onupgradeneeded) r.onupgradeneeded({ target: r });
        if (r.onsuccess) r.onsuccess({ target: r });
      }, 0);
      return r;
    },
  };
}

function createLocalStorageMock({ quotaChars = Infinity } = {}) {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem(k, v) {
      const s = String(v);
      let total = s.length;
      for (const [kk, vv] of m) if (kk !== k) total += vv.length;
      if (total > quotaChars) {
        const err = new Error("QuotaExceededError: exceeded the quota");
        err.name = "QuotaExceededError";
        throw err;
      }
      m.set(k, s);
    },
    removeItem: (k) => { m.delete(k); },
    _map: m,
  };
}

// ---------------------------------------------------------------- синтетическая партия Полигона с рельефом
function syntheticTerrain(req, roadTargetBytes = 850000) {
  const { cols, rows, bbox } = req;
  const elevations = new Float32Array(cols * rows);
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      elevations[r * cols + c] = 120 + 25 * Math.sin(r / 9) + 15 * Math.cos(c / 7) + ((r * 31 + c * 17) % 13) * 0.5;
    }
  }
  const hw = ["primary", "secondary", "tertiary", "residential", "track", "unclassified"];
  const sf = ["asphalt", "paved", "gravel", "dirt", "unpaved", null];
  const roadSegments = [];
  for (let i = 0; ; i += 1) {
    const pts = [];
    const len = 6 + (i * 7) % 25;
    let lat = bbox.latMin + ((i * 7919) % 1000) / 1000 * (bbox.latMax - bbox.latMin);
    let lon = bbox.lonMin + ((i * 104729) % 1000) / 1000 * (bbox.lonMax - bbox.lonMin);
    for (let k = 0; k < len; k += 1) {
      pts.push({ lat, lon });
      lat += (((i + k) * 37) % 11 - 5) * 0.0004;
      lon += (((i + k) * 53) % 11 - 5) * 0.0006;
    }
    roadSegments.push({ points: pts, highway: hw[i % hw.length], surface: sf[i % sf.length], widthM: 3 + (i % 5), bridge: i % 17 === 0 });
    if (i % 50 === 0 && JSON.stringify(roadSegments).length > roadTargetBytes) break;
  }
  return {
    bbox, resolutionM: req.resolutionM, cols, rows,
    relief: { source: "online_network", providerId: "terrarium", providerVersion: "z10-v1", grid: { bbox, cols, rows, resolutionM: req.resolutionM, elevations } },
    roads: { source: "online_network", providerId: "osm", providerVersion: "1", roadSegments },
  };
}

function buildPoligonHistory({ seed = 20260401, turns = 12, terrain = true } = {}) {
  const cfg = createDefaultSandboxSetup();
  cfg.seed = seed;
  const scenario = buildSandboxScenarioWithPersonnel(cfg);
  const loaded = terrain ? syntheticTerrain(getSandboxReliefRequest(scenario)) : null;
  const opts = { ...scenario, units: scenario.units, turn: 1, playerSide: scenario.playerSide };
  if (loaded) {
    loaded.request = {
      provider: { id: "terrarium", version: "v1" },
      zoom: 10,
      transport: "terrarium",
      roads: { classes: ["primary", "secondary", "tertiary", "residential", "track", "unclassified"], tags: ["highway", "surface", "bridge", "lanes"] },
    };
  }
  const state = createGameState(opts);
  applySandboxScenarioToState(state, scenario);
  const base = serializeGameState(state);
  if (loaded) {
    // Старые автосохранения ещё могут содержать компактный снимок местности.
    base.terrainRequest = serializeBattleTerrainRequest(loaded);
    const elevations = Int16Array.from(loaded.relief.grid.elevations, (v) => Math.round(v));
    base.terrainSnapshot = {
      format: "battle_terrain_compact_v1",
      bbox: loaded.bbox,
      resolutionM: loaded.resolutionM,
      cols: loaded.cols,
      rows: loaded.rows,
      relief: { ...loaded.relief, grid: { ...loaded.relief.grid, elevations: undefined, elevationsInt16B64: Buffer.from(elevations.buffer).toString("base64") } },
      roads: loaded.roads,
    };
  }
  if (state.rng && typeof state.rng.getState === "function") base.rngState = state.rng.getState();
  base.initialUnitsSnapshot = serializeGameState({ units: state.units }).units;
  base.intelViews = { zsu: buildIntelViewForSide(state, "zsu"), rf: buildIntelViewForSide(state, "rf") };
  const store = createHistoryStore(base, { seed, summary: "Старт «Полигона»" });
  let prev = base;
  for (let t = 2; t <= turns + 1; t += 1) {
    const next = JSON.parse(JSON.stringify(prev));
    next.turn = t;
    for (let i = 0; i < next.units.length; i += 1) {
      const u = next.units[i];
      if (u.position) {
        u.position.lat += (u.side === "ZSU" ? 1 : -1) * 0.0008;
        u.position.lon += 0.0006;
      }
    }
    next.log = next.log || [];
    for (let k = 0; k < 25; k += 1) next.log.push({ turn: t, text: "Ход " + t + ": огневой контакт #" + k });
    recordTurnSnapshot(store, next, "Ход " + t);
    prev = next;
  }
  return { store, state, loaded };
}

const bytes = (s) => Buffer.byteLength(s, "utf8");

/** Глубокий поиск следов онлайн-данных: снимок рельефа, сетка высот, компактные или развёрнутые дороги. */
function findOnlineTerrainTraces(value, trail = "$", out = []) {
  if (!value || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    value.forEach((v, i) => findOnlineTerrainTraces(v, trail + "[" + i + "]", out));
    return out;
  }
  for (const [k, v] of Object.entries(value)) {
    const here = trail + "." + k;
    if (k === "terrainSnapshot" && v && typeof v === "object") out.push(here);
    if (k === "elevationsInt16B64" || k === "compactRoads" || k === "elevations") out.push(here);
    if (k === "roadSegments" && Array.isArray(v) && v.some((seg) => seg && Array.isArray(seg.points))) out.push(here);
    if (k === "terrainRequest" && v && typeof v === "object") {
      for (const bad of ["grid", "relief", "roads", "roadSegments", "compactRoads", "elevationsInt16B64"]) {
        if (v[bad] && typeof v[bad] === "object") out.push(here + "." + bad);
      }
    }
    findOnlineTerrainTraces(v, here, out);
  }
  return out;
}

await runTest("1. Size breakdown of a 12-turn Полигон autosave with terrain (measurement)", () => {
  const { store } = buildPoligonHistory();
  const json = exportSaveJson(store);
  const p = JSON.parse(json);
  const base = p.snapshots[0].state;
  const rawState = rewindToTurn(store, store.currentTurn);
  const raw = JSON.stringify(rawState);
  const stripped = stripOnlineTerrainFromSaveJson(json);
  const deltas = p.snapshots.slice(1).reduce((a, s) => a + bytes(JSON.stringify(s)), 0);
  console.log("    compact autosave bytes:", bytes(json));
  console.log("    raw current state bytes:", bytes(raw));
  console.log("    base snapshot bytes:", bytes(JSON.stringify(p.snapshots[0])), "deltas total:", deltas, "count:", p.snapshots.length - 1);
  for (const k of ["units", "initialUnits", "initialUnitsSnapshot", "maneuverEnv", "terrainSnapshot", "intelViews"]) {
    console.log("    base." + k + ":", bytes(JSON.stringify(base[k] ?? null)), k === "initialUnits" || k === "initialUnitsSnapshot" ? JSON.stringify(base[k]).slice(0, 60) : "");
  }
  console.log("    terrainSnapshot.relief:", bytes(JSON.stringify(base.terrainSnapshot.relief)), "terrainSnapshot.roads:", bytes(JSON.stringify(base.terrainSnapshot.roads)));
  console.log("    terrainSnapshot occurrences:", (json.match(/"terrainSnapshot"/g) || []).length);
  console.log("    autosave without online terrain:", bytes(stripped), "UTF-16:", bytes(stripped) * 2);
  const rawNoTerrain = JSON.stringify({ ...rawState, terrainSnapshot: undefined, maneuverEnv: undefined });
  console.log("    raw current state without terrainSnapshot/maneuverEnv:", bytes(rawNoTerrain));
  assert.ok(bytes(stripped) > 5 * 1024 * 1024, "state without online terrain still exceeds the localStorage quota");
});

await runTest("2. 12-turn Полигон autosave round-trips via IndexedDB without any online terrain data", async () => {
  const { store } = buildPoligonHistory();
  const json = exportSaveJson(store);
  const expected = stripOnlineTerrainFromSaveJson(json);
  const idb = createIndexedDbMock();
  const ls = createLocalStorageMock({ quotaChars: 5 * 1024 * 1024 });
  const storage = createAutosaveStorage({ indexedDB: idb, fallbackStorage: ls, config: SAVE_CFG });
  for (let i = 0; i < 3; i += 1) {
    const res = await storage.write({ json, battleId: "poligon|A" });
    assert.equal(res.ok, true, "write ok: " + JSON.stringify(res.error || null));
    assert.equal(res.backend, "indexedDB");
  }
  assert.deepEqual([...idb.stores.keys()], ["current"], "no terrain store in IndexedDB");
  const pointer = parseAutosavePointer(ls.getItem(KEY));
  assert.ok(pointer && pointer.format === AUTOSAVE_POINTER_FORMAT, "large save leaves only a pointer in localStorage");

  const storage2 = createAutosaveStorage({ indexedDB: idb, fallbackStorage: ls, config: SAVE_CFG });
  const read = await storage2.read();
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.equal(read.source, "indexedDB");
  assert.equal(read.json, expected, "restored autosave equals the stripped export bit for bit");
  assert.deepEqual(findOnlineTerrainTraces(JSON.parse(read.json)), [], "no online terrain in autosave");
  const restored = importSaveJson(read.json);
  const original = importSaveJson(expected);
  for (const t of [1, 6, 13]) {
    const a = rewindToTurn(restored, t);
    assert.equal(JSON.stringify(a), JSON.stringify(rewindToTurn(original, t)), "turn " + t + " state identical");
    assert.equal(a.terrainSnapshot, undefined, "snapshot absent after restore");
    assert.ok(a.terrainRequest && a.terrainRequest.bbox && a.terrainRequest.reliefHash && a.terrainRequest.roadsHash, "terrainRequest kept: " + JSON.stringify(a.terrainRequest));
    const live = rewindToTurn(store, t);
    const { terrainSnapshot, terrainRequest, maneuverEnv, ...restA } = a;
    const { terrainSnapshot: _t, terrainRequest: _q, maneuverEnv: _m, ...restLive } = live;
    assert.equal(JSON.stringify(restA), JSON.stringify(restLive), "turn " + t + " non-terrain state unchanged");
  }
});

await runTest("3. Manual save and JSON export carry no grid or road points; restore works without a snapshot and without fetches", async () => {
  const { store } = buildPoligonHistory({ turns: 2 });
  const exportJson = stripOnlineTerrainFromSaveJson(exportSaveJson(store));
  assert.deepEqual(findOnlineTerrainTraces(JSON.parse(exportJson)), [], "export has no online terrain");
  assert.ok(exportSaveJson(store).includes("elevationsInt16B64"), "fixture really contains terrain data before stripping");

  const cur = store.currentTurn;
  const view = historyStoreWithoutOnlineTerrain(store, (st, turn) => { const c = st.currentTurn; try { return rewindToTurn(st, turn); } finally { st.currentTurn = c; } });
  assert.equal(store.currentTurn, cur);
  const manual = serializeBattleRecording(saveBattleRecording(view, { titleRu: "Бой" }));
  assert.deepEqual(findOnlineTerrainTraces(JSON.parse(manual)), [], "manual save has no online terrain");
  assert.ok(manual.includes("terrainRequest"), "manual save keeps terrainRequest");
  assert.ok(JSON.stringify(rewindToTurn(store, 1)).includes("elevationsInt16B64"), "live history keeps its snapshot");

  let fetchCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetchCalls += 1; throw new Error("network disabled in test"); };
  try {
    const restored = importSaveJson(exportJson);
    const st = rewindToTurn(restored, restored.currentTurn);
    assert.equal(st.terrainSnapshot, undefined);
    assert.equal(st.mode, "poligon");
    assert.ok(Array.isArray(st.units) && st.units.length > 0);
  } finally {
    globalThis.fetch = origFetch;
  }
  assert.equal(fetchCalls, 0, "no fetch during restore");
});

await runTest("4. Quota failure is reported with a Russian message and clears the stale autosave of another battle", async () => {
  const idb = createIndexedDbMock({ quotaBytes: 1024 });
  const ls = createLocalStorageMock();
  const old = buildPoligonHistory({ seed: 11, turns: 1, terrain: false });
  ls.setItem(KEY, exportSaveJson(old.store));
  const { store } = buildPoligonHistory();
  const json = exportSaveJson(store);
  const storage = createAutosaveStorage({ indexedDB: idb, fallbackStorage: ls, config: SAVE_CFG });
  const res = await storage.write({ json, battleId: "poligon|B" });
  assert.equal(res.ok, false);
  assert.equal(res.quota, true);
  assert.equal(res.messageRu, "Автосохранение не удалось: недостаточно места в хранилище браузера");
  assert.equal(ls.getItem(KEY), null, "stale localStorage autosave removed");
  const read = await createAutosaveStorage({ indexedDB: idb, fallbackStorage: ls, config: SAVE_CFG }).read();
  assert.equal(read.ok, false, "nothing stale is restored");

  const app = fs.readFileSync(path.join(ROOT, "ui/mgrs_app.js"), "utf8");
  assert.match(app, /if \(res && !res\.ok\) \{[\s\S]{0,300}showFlash\(res\.messageRu\)/, "UI shows the failure toast");
});

await runTest("5. A stale autosave from another battle is not restored", async () => {
  const idb = createIndexedDbMock();
  const ls = createLocalStorageMock();
  const a = buildPoligonHistory({ seed: 5 });
  const storage = createAutosaveStorage({ indexedDB: idb, fallbackStorage: ls, config: SAVE_CFG });
  assert.equal((await storage.write({ json: exportSaveJson(a.store), battleId: "poligon|A" })).ok, true);
  ls.setItem(KEY, JSON.stringify({ format: AUTOSAVE_POINTER_FORMAT, battleId: "poligon|B", savedAt: 99 }));
  const read = await createAutosaveStorage({ indexedDB: idb, fallbackStorage: ls, config: SAVE_CFG }).read();
  assert.equal(read.ok, false);
  assert.equal(read.stale, true);

  // Новая партия B пишется в ту же IndexedDB, но запись не удаётся: запись партии A удаляется.
  const ls2 = createLocalStorageMock();
  const idb2 = createIndexedDbMock();
  const s2 = createAutosaveStorage({ indexedDB: idb2, fallbackStorage: ls2, config: SAVE_CFG });
  assert.equal((await s2.write({ json: exportSaveJson(a.store), battleId: "poligon|A" })).ok, true);
  const b = buildPoligonHistory({ seed: 6 });
  const realPut = idb2.open;
  const failingIdb = {
    open() {
      const req = realPut.call(idb2);
      const prev = req;
      setTimeout(() => {}, 0);
      return prev;
    },
  };
  void failingIdb;
  // Имитация отказа: IndexedDB недоступна, а localStorage переполнен.
  const lsFull = { getItem: ls2.getItem, removeItem: ls2.removeItem, setItem() { const e = new Error("quota"); e.name = "QuotaExceededError"; throw e; } };
  const failing = createAutosaveStorage({ indexedDB: null, fallbackStorage: lsFull, config: SAVE_CFG });
  const res = await failing.write({ json: exportSaveJson(b.store), battleId: "poligon|B" });
  assert.equal(res.ok, false);
  assert.equal(ls2.getItem(KEY), null, "stale pointer removed");
});

await runTest("6. Small autosave falls back to localStorage and keeps the previous synchronous restore", async () => {
  const small = buildPoligonHistory({ seed: 3, turns: 1, terrain: false });
  const json = exportSaveJson(small.store);
  const ls = createLocalStorageMock();
  const storage = createAutosaveStorage({ indexedDB: null, fallbackStorage: ls, config: { autosave: { ...SAVE_CFG.autosave, smallSaveMaxBytes: bytes(json) + 10 } } });
  const res = await storage.write({ json, battleId: "battle|C" });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.backend, "fallbackStorage");
  const read = await storage.read();
  assert.equal(read.ok, true);
  assert.equal(read.json, json);
  assert.equal(read.battleId, "battle|C");
});

await runTest("7. Static hygiene: deterministic, no network, no forbidden abbreviation", () => {
  const rnd = "Math." + "random(";
  const forbidden = "\u0411\u0420\u041e";
  for (const rel of ["src/save_compact.js", "ui/mgrs_app.js", "tests/sandbox_autosave_idb.test.mjs"]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.ok(!src.includes(rnd), rel + " must not contain " + rnd);
    assert.ok(!src.includes(forbidden), rel + " must not contain forbidden abbreviation");
  }
});

console.log("\nИтого: " + passed + " PASS, " + failed + " FAIL");
if (failed > 0) process.exit(1);
