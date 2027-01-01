// tests/battle_terrain_restore_ui.test.mjs — повторная загрузка местности боя при восстановлении и повторе (только подменённый fetch).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHOTS_DIR = "/workspace/warno-shots";
fs.mkdirSync(SHOTS_DIR, { recursive: true });

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
let failed = 0;
let cleanupBrowser = null;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log("PASS  " + name);
  } catch (e) {
    if (cleanupBrowser) {
      const cleanup = cleanupBrowser;
      cleanupBrowser = null;
      try { await cleanup(); } catch {}
    }
    failed++;
    console.log("FAIL  " + name + " :: " + ((e && e.stack) || e));
  }
}

await test("1. Статика: гигиена и регистрация", () => {
  const rnd = ["Math", "random("].join(".");
  for (const f of ["ui/mgrs_app.js", "ui/tactical_panels.js", "tests/battle_terrain_restore_ui.test.mjs"]) {
    const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert(!txt.includes(rnd), f + ": запрещённый вызов случайности");
  }
  assert(!fs.readFileSync(path.join(ROOT, "ui/mgrs_app.js"), "utf8").includes("deserializeBattleTerrain"), "интерфейс не восстанавливает снимок местности");
  const runAll = fs.readFileSync(path.join(ROOT, "tests/run_all.mjs"), "utf8");
  for (const n of ["battle_terrain_restore_ui", "sandbox_auto_spread", "sandbox_autosave_idb"]) assert(runAll.includes('name: "' + n + '"'), "run_all регистрирует " + n);
});

const server = http.createServer((req, res) => {
  const clean = (req.url || "/").split("?")[0];
  const rel = clean === "/" ? "index.html" : clean.replace(/^\/+/, "");
  const full = path.join(ROOT, rel);
  if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  res.writeHead(200, { "Content-Type": MIME[path.extname(full)] || "application/octet-stream" });
  fs.createReadStream(full).pipe(res);
});
await new Promise((r, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    server.off("error", reject);
    r(undefined);
  });
});
const baseUrl = "http://127.0.0.1:" + server.address().port + "/index.html";

const STUB = [
  "(() => {",
  "  const log = { calls: [], unexpected: [], mode: (() => { try { return localStorage.getItem('__bt_mode') || 'hang'; } catch { return 'hang'; } })(), release: null };",
  "  const nativeFetch = window.fetch.bind(window);\n  window.__BT_FETCH__ = log;",
  "  const roadsPayload = (bbox) => {",
  "    const lat = (bbox.latMin + bbox.latMax) / 2;",
  "    const lon0 = bbox.lonMin + (bbox.lonMax - bbox.lonMin) * 0.2;",
  "    const lon1 = bbox.lonMin + (bbox.lonMax - bbox.lonMin) * 0.8;",
  "    return { elements: [",
  "      { type: 'way', id: 101, tags: { highway: 'secondary', surface: 'asphalt' }, geometry: [{ lat, lon: lon0 }, { lat: lat + 0.004, lon: (lon0 + lon1) / 2 }, { lat, lon: lon1 }] },",
  "      { type: 'way', id: 102, tags: { highway: 'track' }, geometry: [{ lat: lat - 0.01, lon: lon0 }, { lat: lat - 0.006, lon: lon1 }] },",
  "    ] };",
  "  };",
  "  window.fetch = function(input, init = {}) {",
  "    const url = String(input && input.url ? input.url : input);",
  "    log.calls.push(url);",
  "    let abs = null;",
  "    try { abs = new URL(url, location.href); } catch {}",
  "    if (abs && abs.origin === location.origin) return nativeFetch(input, init);",
  "    const body = decodeURIComponent(String(init && init.body || ''));",
  "    const m = /\\[bbox:([0-9.\\-]+),([0-9.\\-]+),([0-9.\\-]+),([0-9.\\-]+)\\]/.exec(body);",
  "    const bbox = m ? { latMin: +m[1], lonMin: +m[2], latMax: +m[3], lonMax: +m[4] } : { latMin: 50.5, latMax: 50.7, lonMin: 30.1, lonMax: 30.3 };",
  "    const ok = () => new Response(JSON.stringify(roadsPayload(bbox)), { status: 200, headers: { 'Content-Type': 'application/json' } });",
  "    if (log.mode === 'hang') {",
  "      return new Promise((resolve, reject) => {",
  "        log.releases = log.releases || [];",
  "        log.releases.push(() => resolve(ok()));",
  "        log.release = () => { const list = log.releases.splice(0); for (const fn of list) fn(); };",
  "        const sig = init && init.signal;",
  "        if (sig) sig.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); }, { once: true });",
  "      });",
  "    }",
  "    if (log.mode === 'error') return Promise.resolve(new Response('nope', { status: 503 }));",
  "    if (log.mode === 'ok') return Promise.resolve(ok());",
  "    log.unexpected.push(url);",
  "    return Promise.reject(new Error('unexpected fetch ' + url));",
  "  };",
  "})();",
].join("\n");


const SPY = String.raw`(() => {
  const writes = [];
  window.__BT_WRITES__ = writes;
  const setItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function(k, v) { writes.push({ where: 'localStorage', key: String(k), value: String(v) }); return setItem.call(this, k, v); };
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function(v, k) { let s = ''; try { s = typeof v === 'string' ? v : JSON.stringify(v); } catch { s = ''; } writes.push({ where: 'indexedDB', key: String(k), value: s }); return put.call(this, v, k); };
  const add = IDBObjectStore.prototype.add;
  IDBObjectStore.prototype.add = function(v, k) { let s = ''; try { s = typeof v === 'string' ? v : JSON.stringify(v); } catch { s = ''; } writes.push({ where: 'indexedDB', key: String(k), value: s }); return add.call(this, v, k); };
})();`;

let chromeSeq = 0;
async function openPage(width, height) {
  chromeSeq++;
  let cdpPort = 0;
  const profile = "/tmp/chrome-terrain-restore-" + process.pid + "-" + chromeSeq;
  const chrome = spawn("google-chrome", [
    "--headless=new", "--no-sandbox", "--disable-gpu",
    "--remote-debugging-port=0",
    "--window-size=" + width + "," + height,
    "--user-data-dir=" + profile,
    "about:blank",
  ], { stdio: "ignore" });
  let ws = null;
  let seq = 1;
  const pending = new Map();
  let launchError = null;
  chrome.on("error", (e) => { launchError = e; });
  const failPending = (error) => {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(error);
    }
  };
  const dispose = async () => {
    failPending(new Error("Соединение с браузером закрыто"));
    try { if (ws) ws.close(); } catch {}
    if (chrome.exitCode === null && chrome.signalCode === null && chrome.pid) {
      const exited = new Promise((r) => chrome.once("exit", r));
      chrome.kill("SIGKILL");
      await Promise.race([exited, sleep(1000)]);
    }
    await sleep(200);
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  const onExit = () => {
    try { chrome.kill("SIGKILL"); } catch {}
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
  };
  process.once("exit", onExit);
  chrome.on("exit", () => failPending(new Error("Браузер завершился во время теста")));
  const release = async () => {
    cleanupBrowser = null;
    await dispose();
    process.off("exit", onExit);
  };
  cleanupBrowser = release;
  const pageErrors = [];
  const external = [];
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = seq++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("Нет ответа браузера: " + method + (params.expression ? " " + String(params.expression).slice(0, 160) : "")));
    }, 60000);
    pending.set(id, {
      timer,
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    try {
      if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error("Соединение с браузером закрыто");
      ws.send(JSON.stringify({ id, method, params }));
    } catch (e) {
      clearTimeout(timer);
      pending.delete(id);
      reject(e);
    }
  });
  const evalJs = async (expr) => {
    const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error("JS error: " + JSON.stringify(r.exceptionDetails));
    return r.result?.value;
  };
  let page = null;
  try {
    for (let i = 0; i < 60; i++) {
      if (launchError) throw launchError;
      if (chrome.exitCode !== null || chrome.signalCode !== null) throw new Error("Браузер завершился до запуска теста");
      try {
        if (!cdpPort) {
          const active = fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split("\n");
          const value = Number(active[0]);
          if (Number.isInteger(value) && value > 0) cdpPort = value;
        }
        if (cdpPort) {
          const list = await (await fetch("http://127.0.0.1:" + cdpPort + "/json", { signal: AbortSignal.timeout(1000) })).json();
          page = list.find((t) => t.type === "page");
          if (page) break;
        }
      } catch {}
      await sleep(150);
    }
    assert(page, "Chrome CDP не запустился");
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error("Истекло время подключения к браузеру")), 5000);
      ws.onopen = () => { clearTimeout(timer); res(undefined); };
      ws.onerror = (e) => { clearTimeout(timer); rej(e); };
    });
  } catch (e) {
    await release();
    throw e;
  }
  ws.onmessage = (ev) => {
    const m = JSON.parse(String(ev.data));
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) reject(new Error(m.error.message || JSON.stringify(m.error)));
      else resolve(m.result);
    } else if (m.method === "Runtime.exceptionThrown") {
      pageErrors.push(m.params?.exceptionDetails?.text || "exception");
    } else if (m.method === "Fetch.requestPaused") {
      const url = m.params.request.url;
      let local = false;
      try { local = new URL(url).hostname === "127.0.0.1" || url.startsWith("data:") || url.startsWith("blob:"); } catch {}
      if (local) send("Fetch.continueRequest", { requestId: m.params.requestId }).catch(() => {});
      else {
        external.push(url);
        send("Fetch.failRequest", { requestId: m.params.requestId, errorReason: "BlockedByClient" }).catch(() => {});
      }
    }
  };
  ws.onclose = () => failPending(new Error("Соединение с браузером закрыто"));

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: width <= 420 ? 2 : 1, mobile: width <= 420 });
  await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 2 });
  await send("Page.addScriptToEvaluateOnNewDocument", { source: STUB });
  await send("Page.addScriptToEvaluateOnNewDocument", { source: SPY });
  await send("Page.addScriptToEvaluateOnNewDocument", { source: RECORD_JS });
  await send("Page.addScriptToEvaluateOnNewDocument", { source: "import('/src/battle_terrain_online.js').then((mod) => { mod.setDemCropFetcher(async (req) => { const cols = req.cols, rows = req.rows; const elevations = []; const shift = Number(sessionStorage.getItem('__bt_dem_shift') || 0); for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) elevations.push(shift + 110 + ((r * 7 + c * 3) % 40)); return { cols, rows, bbox: req.bbox, resolutionM: req.resolutionM, elevations, bytesFetched: cols * rows * 2 }; }, { providerId: 'test_dem', providerVersion: '1' }); });" });
  const navigate = async () => {
    await evalJs("window.__BT_PREVIOUS_DOCUMENT__ = true; true");
    await send("Page.navigate", { url: baseUrl });
    for (let i = 0; i < 60; i++) {
      await sleep(150);
      try {
        if (await evalJs("Boolean(!window.__BT_PREVIOUS_DOCUMENT__ && window.__MGRS_APP__)")) break;
      } catch (e) {
        if (!/Execution context was destroyed|Cannot find context|execution context/i.test(String(e && e.message))) throw e;
      }
    }
    await sleep(300);
  };

  try {
    await navigate();
  } catch (e) {
    await release();
    throw e;
  }
  const close = async () => {
    await release();
  };
  const externalNonTiles = () => external.filter((u) => !/tile\.opentopomap\.org/.test(u));
  return { send, evalJs, pageErrors, close, navigate, external, externalNonTiles };
}

async function setMode(evalJs, mode) {
  await evalJs("window.__BT_FETCH__.mode = " + JSON.stringify(mode));
}
async function installDem(evalJs) {
  await evalJs("(async () => { const mod = await import('/src/battle_terrain_online.js'); mod.setDemCropFetcher(async (req) => { const cols = req.cols, rows = req.rows; const elevations = []; for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) elevations.push(110 + ((r * 7 + c * 3) % 40)); return { cols, rows, bbox: req.bbox, resolutionM: req.resolutionM, elevations, bytesFetched: cols * rows * 2 }; }, { providerId: 'test_dem', providerVersion: '1' }); return true; })()");
}
async function launchToDeployment(evalJs, button = "default") {
  await evalJs("(() => { window.__MGRS_APP__.poligon.open(); const btn = document.querySelector('#ttPoligonModal [data-pg=\"start\"]'); if (!btn) throw new Error('no start'); btn.click(); })()");
  for (let i = 0; i < 60; i++) {
    await sleep(150);
    if (await evalJs("Boolean(window.__MGRS_APP__.contactAxis?.isActive())")) break;
  }
  if (button === "confirm") {
    await evalJs("document.querySelector('[data-axis=default]')?.click()");
    for (let i = 0; i < 40; i++) {
      await sleep(100);
      if (await evalJs("Boolean(window.__MGRS_APP__.deployment?.isActive())")) break;
    }
    return;
  }
  await evalJs("document.querySelector('[data-axis=\"" + button + "\"]')?.click()");
  for (let i = 0; i < 40; i++) {
    await sleep(150);
    if (await evalJs("Boolean(window.__MGRS_APP__.deployment?.isActive())")) break;
  }
}
async function waitPhase(evalJs, phase, tries = 60) {
  for (let i = 0; i < tries; i++) {
    if ((await evalJs("window.__MGRS_APP__.battleTerrain.getStatus().phase")) === phase) return true;
    await sleep(150);
  }
  return false;
}
const STATUS_JS = "(() => {" +
  "const root = document.getElementById('ttBattleTerrainStatus');" +
  "const q = (s) => root ? root.querySelector(s) : null;" +
  "const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };" +
  "const start = document.querySelector('[data-dep=\"start\"]');" +
  "const startMini = document.querySelector('[data-dep=\"start-mini\"]');" +
  "const row = (kind) => ({ state: q('[data-bt-row=\"' + kind + '\"]') ? q('[data-bt-row=\"' + kind + '\"]').getAttribute('data-bt-state') : null, text: q('[data-bt=\"' + kind + '-state\"]') ? q('[data-bt=\"' + kind + '-state\"]').textContent : null, size: q('[data-bt=\"' + kind + '-size\"]') ? q('[data-bt=\"' + kind + '-size\"]').textContent : null, label: q('[data-bt=\"' + kind + '-label\"]') ? q('[data-bt=\"' + kind + '-label\"]').textContent : null, name: q('[data-bt-row=\"' + kind + '\"] .bt-status-name') ? q('[data-bt-row=\"' + kind + '\"] .bt-status-name').textContent : null });" +
  "return {" +
  " exists: !!root," +
  " visible: !!root && !root.hidden && rect(root).height > 0," +
  " relief: row('relief'), roads: row('roads')," +
  " cancelVisible: !!q('[data-bt=\"cancel\"]') && !q('[data-bt=\"cancel\"]').hidden," +
  " cancelText: q('[data-bt=\"cancel\"]') ? q('[data-bt=\"cancel\"]').textContent : ''," +
  " note: q('[data-bt=\"note\"]') && !q('[data-bt=\"note\"]').hidden ? q('[data-bt=\"note\"]').textContent : ''," +
  " text: root ? root.innerText : ''," +
  " rect: rect(root)," +
  " start: start ? { disabled: start.disabled, text: start.textContent, rect: rect(start) } : null," +
  " startMini: startMini ? { disabled: startMini.disabled, text: startMini.textContent } : null," +
  " deployment: window.__MGRS_APP__.deployment.isActive()," +
  " calls: window.__BT_FETCH__ ? window.__BT_FETCH__.calls.slice() : null," +
  "};" +
  "})()";
async function statusDom(evalJs) { return evalJs(STATUS_JS); }

async function startBattle(evalJs) {
  await evalJs("document.querySelector('[data-dep=\"start\"]').click()");
  for (let i = 0; i < 40; i++) {
    await sleep(150);
    if (await evalJs("!window.__MGRS_APP__.deployment.isActive() && window.__MGRS_APP__.state.mode === 'poligon' && !window.__MGRS_APP__.state.deploymentActive")) break;
  }
}


const DEM = (shift) => "(async () => { const mod = await import('/src/battle_terrain_online.js'); mod.setDemCropFetcher(async (req) => { const cols = req.cols, rows = req.rows; const elevations = []; for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) elevations.push(" + shift + " + 110 + ((r * 7 + c * 3) % 40)); return { cols, rows, bbox: req.bbox, resolutionM: req.resolutionM, elevations, bytesFetched: cols * rows * 2 }; }, { providerId: 'test_dem', providerVersion: '1' }); return true; })()";
async function installDemShift(evalJs, shift) { await evalJs("sessionStorage.setItem('__bt_dem_shift', '" + shift + "')"); await evalJs(DEM(shift)); }

const RECORD_JS = `(() => {
  if (window.__BT_REQS__) return true;
  window.__BT_REQS__ = JSON.parse(sessionStorage.getItem('__bt_reqs') || '[]');
  const log = window.__BT_FETCH__;
  const orig = window.fetch;
  window.fetch = function(input, init = {}) {
    const url = String(input && input.url ? input.url : input);
    let abs = null; try { abs = new URL(url, location.href); } catch {}
    if (!(abs && abs.origin === location.origin)) { window.__BT_REQS__.push({ url, body: String(init && init.body || '') }); sessionStorage.setItem('__bt_reqs', JSON.stringify(window.__BT_REQS__)); }
    return orig.call(this, input, init);
  };
  return true;
})()`;

async function startPoligonBattle(evalJs) {
  await setMode(evalJs, "ok");
  await installDemShift(evalJs, 0);
  await evalJs(RECORD_JS);
  await launchToDeployment(evalJs, "default");
  assert(await waitPhase(evalJs, "done"), "предзагрузка завершена");
  await startBattle(evalJs);
  const st = await evalJs("({ mode: window.__MGRS_APP__.state.mode, req: window.__MGRS_APP__.state.terrainRequest || null, pending: window.__MGRS_APP__.battleTerrain.pending(), reqs: window.__BT_REQS__.slice() })");
  assert.equal(st.mode, "poligon", "бой начат");
  assert(st.req && st.req.format === "battle_terrain_request_v1", "в состоянии есть параметры запроса: " + JSON.stringify(st.req));
  assert.equal(st.pending, false);
  return st;
}

const terrainWrites = (writes) => writes.filter((w) => w.value.length > 0);

async function readStores(evalJs) {
  return evalJs(`(async () => {
    const summarize = (v) => ['"grid"','elevations','roadSegments','battle_terrain_compact_v1','terrainSnapshot'].filter((k) => v.includes(k)).join(' ');
    const out = { ls: [], idb: [] };
    for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); out.ls.push({ key: k, value: summarize(localStorage.getItem(k) || '') }); }
    const dbs = indexedDB.databases ? await Promise.race([indexedDB.databases(), new Promise((r) => setTimeout(() => r([]), 3000))]) : [];
    for (const info of dbs) {
      const db = await new Promise((res) => { const r = indexedDB.open(info.name); r.onsuccess = () => res(r.result); r.onerror = () => res(null); r.onblocked = () => res(null); setTimeout(() => res(null), 3000); });
      if (!db) continue;
      for (const name of Array.from(db.objectStoreNames)) {
        const rows = await new Promise((res) => { try { const tx = db.transaction(name, 'readonly'); const st = tx.objectStore(name); const vals = st.getAll(); const keys = st.getAllKeys(); tx.oncomplete = () => res(vals.result.map((v, i) => ({ key: keys.result[i], v }))); tx.onerror = () => res([]); setTimeout(() => res([]), 3000); } catch { res([]); } });
        for (const row of rows) { let s = ''; try { s = typeof row.v === 'string' ? row.v : JSON.stringify(row.v); } catch {} out.idb.push({ key: info.name + '/' + name + '/' + row.key, value: summarize(s) }); }
      }
      db.close();
    }
    out.writes = window.__BT_WRITES__.map((w) => ({ where: w.where, key: w.key, value: summarize(w.value), bytes: w.value.length }));
    return out;
  })()`);
}

await test("2. Восстановление автосохранения: те же параметры запроса, подключение, ход выполняется", async () => {
  const page = await openPage(390, 844);
  const { evalJs } = page;
  try {
    const orig = await startPoligonBattle(evalJs);
    await sleep(2600);
    await evalJs("localStorage.setItem('__bt_mode', 'ok')");
    const json = await evalJs("window.__MGRS_APP__.exportSaveJson()");
    const origReqs = await evalJs("window.__BT_REQS__.slice()");
    await evalJs("sessionStorage.setItem('__bt_reqs', '[]')");
    await page.navigate();
    await sleep(1800);
    await installDemShift(evalJs, 0);
    await evalJs(RECORD_JS);
    let restored = await evalJs("(async () => { const app = window.__MGRS_APP__; if (app.state.mode !== 'poligon') app.importSaveJson(" + JSON.stringify(json) + "); await app.battleTerrain.whenRestored(); return { mode: app.state.mode, req: app.state.terrainRequest, pending: app.battleTerrain.pending(), reqs: window.__BT_REQS__.slice(), roads: (app.mapLayer.getBattleRoadsOverlay() || []).length, endDisabled: document.querySelector('[data-tt=\"endBtn\"]').disabled }; })()");
    assert.equal(restored.mode, "poligon", "бой восстановлен");
    const strip = (r) => { const { sources, ...rest } = r || {}; return rest; };
    assert.deepEqual(strip(restored.req), strip(orig.req), "параметры запроса совпадают с исходными");
    assert(restored.reqs.length > 0, "восстановление повторно запросило данные: " + JSON.stringify(restored.reqs));
    const norm = (list) => list.map((q) => q.url + " " + decodeURIComponent(q.body)).sort();
    assert.deepEqual(norm(restored.reqs), norm(origReqs), "запросы восстановления совпадают с исходными");
    assert.equal(restored.pending, false, "местность подключена");
    assert(restored.roads > 0, "дороги на карте после восстановления");
    assert.equal(restored.endDisabled, false, "«Следующий ход» доступна после подключения");
    const turnBefore = await evalJs("window.__MGRS_APP__.state.turn");
    const turn = await evalJs("(() => { try { window.__MGRS_APP__.advanceTurn ? window.__MGRS_APP__.advanceTurn() : null; } catch (e) { return { err: String(e && e.code || e) }; } return { ok: true }; })()");
    await evalJs("document.querySelector('[data-tt=\"endBtn\"]').click()");
    await sleep(300);
    await evalJs("document.querySelector('[data-tt=\"confirmEndTurn\"]')?.click()");
    await sleep(1500);
    const after = await evalJs("({ turn: window.__MGRS_APP__.state.turn, pending: window.__MGRS_APP__.battleTerrain.pending() })");
    assert(after.turn > turnBefore, "ход выполнен после восстановления: " + turnBefore + " -> " + after.turn + " " + JSON.stringify(turn));
    assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
    assert.equal(page.externalNonTiles().length, 0, "нет реальных внешних запросов: " + page.externalNonTiles().join(", "));
  } finally { await page.close(); }
});

await test("3. Несовпадение данных: предупреждение, статус восстановления 390×844", async () => {
  const page = await openPage(390, 844);
  const { evalJs } = page;
  try {
    await startPoligonBattle(evalJs);
    await sleep(2600);
    const json = await evalJs("window.__MGRS_APP__.exportSaveJson()");
    await evalJs("localStorage.setItem('__bt_mode', 'hang'); sessionStorage.setItem('__bt_dem_shift', '25')");
    await page.navigate();
    await sleep(1500);
    await installDemShift(evalJs, 25);
    await evalJs("window.__MGRS_APP__.importSaveJson(" + JSON.stringify(json) + "); true");
    await sleep(600);
    const loading = await statusDom(evalJs);
    // requirement change 2027-01-01: weather/terrain summary moved into ISTAR per user
    assert(await evalJs("(async () => { const m = document.querySelector('.tp-modal[data-tp=\"modal\"]'); if (m.hidden || m.dataset.kind !== \"reserves\") document.getElementById(\"ttHqEdgeTab\").click(); document.dispatchEvent(new CustomEvent(\"tt-open-istar-status\")); await Promise.all(m.getAnimations({ subtree: true }).filter(a => a.effect && Number.isFinite(a.effect.getComputedTiming().endTime)).map(a => a.finished.catch(() => {}))); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); const root = document.getElementById(\"ttBattleTerrainStatus\"); const r = root && root.getBoundingClientRect(); return !!root && !m.hidden && !root.hidden && !!root.closest('[data-hq-page=\"istar\"]') && r.height > 0 && [\"static\", \"relative\"].includes(getComputedStyle(root).position); })()") && Object.assign(loading, await statusDom(evalJs)).visible, "статус восстановления виден во время загрузки во вкладке ISTAR");
    assert(loading.cancelVisible && loading.cancelText === "Отмена", "есть «Отмена»");
    const endDisabled = await evalJs("document.querySelector('[data-tt=\"endBtn\"]').disabled");
    assert.equal(endDisabled, true, "«Следующий ход» недоступна, пока местность загружается");
    const shot = await page.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(SHOTS_DIR, "terrain-restore-390x844.png"), Buffer.from(shot.data, "base64"));
    assert(loading.rect.left >= 0 && loading.rect.right <= 390 && loading.rect.top >= 0 && loading.rect.bottom <= 844, "статус в пределах экрана: " + JSON.stringify(loading.rect));
    const endRect = await evalJs("(() => { const r = document.querySelector('[data-tt=\"endBtn\"]').getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; })()");
    const overlap = !(loading.rect.right <= endRect.left || loading.rect.left >= endRect.right || loading.rect.bottom <= endRect.top || loading.rect.top >= endRect.bottom);
    assert(!overlap, "статус не перекрывает «Следующий ход»: " + JSON.stringify({ status: loading.rect, endRect }));
    // Слои грунта и покрова запрашиваются позже, поэтому ожидающие запросы отпускаются до завершения.
    for (let i = 0; i < 60 && (await evalJs("window.__MGRS_APP__.battleTerrain.getStatus().phase")) !== "done"; i++) {
      await evalJs("window.__BT_FETCH__.release && window.__BT_FETCH__.release()");
      await sleep(150);
    }
    await evalJs("window.__MGRS_APP__.battleTerrain.whenRestored()");
    await sleep(300);
    const done = await statusDom(evalJs);
    const res = await evalJs("({ pending: window.__MGRS_APP__.battleTerrain.pending(), result: window.__MGRS_APP__.battleTerrain.restoreResult(), endDisabled: document.querySelector('[data-tt=\"endBtn\"]').disabled })");
    assert(res.result && res.result.warningRu, "результат сообщает о несовпадении");
    assert(done.note.includes(res.result.warningRu), "предупреждение показано: " + done.note);
    assert.equal(res.pending, false, "после несовпадения местность всё же подключена");
    assert.equal(res.endDisabled, false, "«Следующий ход» снова доступна");
    assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
  } finally { await page.close(); }
});

await test("4. Офлайн при восстановлении: локальные данные", async () => {
  const page = await openPage(390, 844);
  const { evalJs } = page;
  try {
    await startPoligonBattle(evalJs);
    await sleep(2600);
    const json = await evalJs("window.__MGRS_APP__.exportSaveJson()");
    await evalJs("Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false })");
    await setMode(evalJs, "reject");
    await evalJs(RECORD_JS);
    await evalJs("window.__BT_REQS__.length = 0; window.__MGRS_APP__.importSaveJson(" + JSON.stringify(json) + "); true");
    await evalJs("window.__MGRS_APP__.battleTerrain.whenRestored()");
    await sleep(300);
    const done = await statusDom(evalJs);
    const res = await evalJs("({ pending: window.__MGRS_APP__.battleTerrain.pending(), reqs: window.__BT_REQS__.slice(), result: window.__MGRS_APP__.battleTerrain.restoreResult() })");
    assert.equal(res.reqs.length, 0, "офлайн без запросов: " + JSON.stringify(res.reqs));
    assert.equal(res.pending, false, "локальные данные подключены");
    assert(done.note.includes("Использованы локальные данные"), "пометка о локальных данных: " + done.note);
    await evalJs("Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true })");
    await setMode(evalJs, "ok");
    await evalJs("Object.defineProperty(window, '__BATTLE_TERRAIN_FETCH__', { configurable: true, get() { window.__btHardErrors = (window.__btHardErrors || 0) + 1; throw new Error('hard restore error'); } }); true");
    try {
      await evalJs("window.__MGRS_APP__.importSaveJson(" + JSON.stringify(json) + "); true");
      await evalJs("window.__MGRS_APP__.battleTerrain.whenRestored()");
      await sleep(300);
    } finally {
      await evalJs("delete window.__BATTLE_TERRAIN_FETCH__");
    }
    const hard = await evalJs("({ errors: window.__btHardErrors || 0, pending: window.__MGRS_APP__.battleTerrain.pending(), endDisabled: document.querySelector('[data-tt=\"endBtn\"]').disabled, note: document.querySelector('#ttBattleTerrainStatus [data-bt=\"note\"]')?.textContent || '', local: window.__MGRS_APP__.battleTerrain.getStatus().loaded?.relief?.source === 'local_terrain_dem' })");
    assert(hard.errors > 0 && hard.local && hard.pending === false && hard.endDisabled === false && hard.note.includes("Использованы локальные данные"), "ошибка восстановления: локальные данные, следующий ход доступен: " + JSON.stringify(hard));
    assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
  } finally { await page.close(); }
});

await test("5. Хранилища не содержат сетку рельефа и точки дорог; «Сохранить бой» в IndexedDB; повтор загружает местность заново", async () => {
  const page = await openPage(390, 844);
  const { evalJs } = page;
  try {
    await startPoligonBattle(evalJs);
    await sleep(2600);
    const saved = await evalJs("(async () => { const panels = window.__MGRS_APP__.tacticalPanels; return { has: !!panels, keys: panels ? Object.keys(panels) : [] }; })()");
    await evalJs("(async () => { const m = await import('/ui/tactical_panels.js'); return true; })()");
    await evalJs("window.__MGRS_APP__.tacticalPanels.manualSave(); true");
    await sleep(800);
    const manual = await evalJs(`(async () => {
      const db = await new Promise((res) => { const r = indexedDB.open('frago_mgrs_autosave_v1'); r.onsuccess = () => res(r.result); r.onerror = () => res(null); });
      const rec = db ? await new Promise((res) => { const tx = db.transaction('current', 'readonly'); const q = tx.objectStore('current').get('battle_recording'); q.onsuccess = () => res(q.result || null); q.onerror = () => res(null); }) : null;
      if (db) db.close(); const mj = rec ? rec.json : ''; return { inIdb: !!rec, bytes: mj.length, terrain: ['"grid"','elevations','roadSegments','terrainSnapshot','battle_terrain_compact_v1'].filter((k) => mj.includes(k)), hasReq: mj.includes('battle_terrain_request_v1'), legacy: localStorage.getItem('frago_mgrs_battle_recording_v1') };
    })()`);
    assert(manual.inIdb, "«Сохранить бой» записан в IndexedDB");
    assert.equal(manual.terrain.length, 0, "запись боя без данных местности: " + manual.terrain.join(", ") + " (" + manual.bytes + " Б)");
    assert(manual.hasReq, "запись боя хранит параметры запроса местности");
    assert(!manual.legacy, "запись боя не пишется в localStorage");
    await evalJs("sessionStorage.setItem('__bt_reqs', '[]')");
    await evalJs("(async () => { await window.__MGRS_APP__.tacticalPanels.startReplay(); return true; })()");
    await sleep(1500);
    const rep = await evalJs("({ reqs: (window.__BT_REQS__ || []).slice(), n: (window.__BT_REQS__ || []).length, pending: window.__MGRS_APP__.battleTerrain.pending(), replaying: window.__MGRS_APP__.tacticalPanels.isReplaying() })"); 
    assert(rep.reqs.length > 0, "повтор заново запрашивает местность: " + JSON.stringify(rep.reqs));
    assert.equal(rep.pending, false, "местность подключена перед повтором");
    assert.equal(rep.replaying, true, "повтор запущен");
    const stores = await readStores(evalJs); 
    const bad = terrainWrites([...stores.ls, ...stores.idb, ...stores.writes]);
    assert.equal(bad.length, 0, "в хранилищах нет данных местности: " + bad.map((b) => b.where + ':' + b.key).join(', '));
    assert(stores.writes.some((w) => w.where === 'indexedDB'), "автосохранение пишет в IndexedDB");
    assert.equal(page.externalNonTiles().length, 0, "нет реальных внешних запросов: " + page.externalNonTiles().join(", "));
  } finally { await page.close(); }
});

console.log("\nИтого: " + passed + " passed, " + failed + " failed");
server.close();
process.exit(failed ? 1 : 0);
