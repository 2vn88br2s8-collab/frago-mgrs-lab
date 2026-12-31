// tests/weather_ui.test.mjs — погода района боя «Полигона» в интерфейсе (только подменённый fetch).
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
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log("PASS  " + name);
  } catch (e) {
    failed++;
    console.log("FAIL  " + name + " :: " + ((e && e.stack) || e));
  }
}

await test("1. Статика: гигиена, регистрация, без названия источника в интерфейсе", () => {
  const rnd = ["Math", "random("].join(".");
  for (const f of ["ui/mgrs_app.js", "ui/battle_terrain_ui.js", "ui/contact_axis_ui.js", "tests/weather_ui.test.mjs"]) {
    const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert(!txt.includes(rnd), f + ": запрещённый вызов случайности");
  }
  for (const f of ["ui/mgrs_app.js", "ui/battle_terrain_ui.js", "ui/contact_axis_ui.js"]) {
    assert(!/open-meteo/i.test(fs.readFileSync(path.join(ROOT, f), "utf8")), f + ": название источника погоды");
  }
  const runAll = fs.readFileSync(path.join(ROOT, "tests/run_all.mjs"), "utf8");
  assert(runAll.includes('name: "weather_ui"'), "run_all регистрирует weather_ui");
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
await new Promise((r) => server.listen(0, "127.0.0.1", r));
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
  "        log.release = () => resolve(ok());",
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
  const cdpPort = 9900 + (process.pid % 80) + chromeSeq;
  const profile = "/tmp/chrome-weather-ui-" + process.pid + "-" + chromeSeq;
  const chrome = spawn("google-chrome", [
    "--headless=new", "--no-sandbox", "--disable-gpu",
    "--remote-debugging-port=" + cdpPort,
    "--window-size=" + width + "," + height,
    "--user-data-dir=" + profile,
    "about:blank",
  ], { stdio: "ignore" });
  let ws = null;
  let seq = 1;
  const pending = new Map();
  const pageErrors = [];
  const external = [];
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = seq++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async (expr) => {
    const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error("JS error: " + JSON.stringify(r.exceptionDetails));
    return r.result?.value;
  };
  let page = null;
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch("http://127.0.0.1:" + cdpPort + "/json")).json();
      page = list.find((t) => t.type === "page");
      if (page) break;
    } catch {}
    await sleep(150);
  }
  assert(page, "Chrome CDP не запустился");
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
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
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: width <= 420 ? 2 : 1, mobile: width <= 420 });
  await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 2 });
  await send("Page.addScriptToEvaluateOnNewDocument", { source: STUB });
  await send("Page.addScriptToEvaluateOnNewDocument", { source: SPY });
  await send("Page.addScriptToEvaluateOnNewDocument", { source: WEATHER_STUB });
  await send("Page.addScriptToEvaluateOnNewDocument", { source: "import('/src/battle_terrain_online.js').then((mod) => { mod.setDemCropFetcher(async (req) => { const cols = req.cols, rows = req.rows; const elevations = []; const shift = Number(sessionStorage.getItem('__bt_dem_shift') || 0); for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) elevations.push(shift + 110 + ((r * 7 + c * 3) % 40)); return { cols, rows, bbox: req.bbox, resolutionM: req.resolutionM, elevations, bytesFetched: cols * rows * 2 }; }, { providerId: 'test_dem', providerVersion: '1' }); });" });
  const navigate = async () => {
    await send("Page.navigate", { url: baseUrl });
    for (let i = 0; i < 60; i++) {
      await sleep(150);
      if (await evalJs("Boolean(window.__MGRS_APP__)")) break;
    }
    await sleep(300);
  };
  await navigate();
  const close = async () => {
    try { ws.close(); } catch {}
    chrome.kill("SIGKILL");
    await sleep(200);
    fs.rmSync(profile, { recursive: true, force: true });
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



const WEATHER_STUB = String.raw`(() => {
  const prev = window.fetch;
  window.__BW_CALLS__ = JSON.parse(sessionStorage.getItem('__bw_calls') || '[]');
  window.fetch = function(input, init = {}) {
    const url = String(input && input.url ? input.url : input);
    if (!/[?&]hourly=/.test(url)) return prev.call(this, input, init);
    window.__BW_CALLS__.push(url);
    sessionStorage.setItem('__bw_calls', JSON.stringify(window.__BW_CALLS__));
    const u = new URL(url);
    const shift = Number(sessionStorage.getItem('__bw_shift') || 0);
    const start = Date.parse(u.searchParams.get('start_date') + 'T00:00:00Z');
    const end = Date.parse(u.searchParams.get('end_date') + 'T00:00:00Z');
    const time = [], t = [], p = [], c = [], v = [], ws = [], wd = [], sd = [];
    for (let ms = start; ms <= end + 23 * 3600000; ms += 3600000) {
      const h = new Date(ms).getUTCHours();
      time.push(new Date(ms).toISOString().slice(0, 16));
      t.push(shift + (h >= 12 ? 6 : 2));
      p.push(h >= 12 ? 2 : 0);
      c.push(h >= 12 ? 90 : 20);
      v.push(h >= 12 ? 4000 : 20000);
      ws.push(5);
      wd.push(315);
      sd.push(0);
    }
    const payload = { hourly: { time, temperature_2m: t, precipitation: p, cloud_cover: c, visibility: v, wind_speed_10m: ws, wind_direction_10m: wd, snow_depth: sd } };
    return Promise.resolve(new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  };
})();`;

async function waitWeather(evalJs, phase = "done", tries = 80) {
  for (let i = 0; i < tries; i++) {
    if ((await evalJs("window.__MGRS_APP__.battleWeather.getStatus().phase")) === phase) return true;
    await sleep(150);
  }
  return false;
}
const weatherRow = (evalJs) => evalJs("(() => { const r = document.querySelector('#ttBattleTerrainStatus [data-bt-row=\"weather\"]'); return r ? { hidden: r.hidden, state: r.getAttribute('data-bt-state'), text: r.innerText } : null; })()");
const hud = (evalJs) => evalJs("(() => { const el = document.getElementById('ttBattleWeatherHud'); if (!el) return null; const r = el.getBoundingClientRect(); return { hidden: el.hidden, text: el.textContent, rect: { left: r.left, right: r.right, top: r.top, bottom: r.bottom } }; })()");

async function toDeployment(evalJs) {
  await setMode(evalJs, "ok");
  await launchToDeployment(evalJs, "default");
  assert(await waitPhase(evalJs, "done"), "предзагрузка местности завершена");
  assert(await waitWeather(evalJs), "загрузка погоды завершена");
}

await test("2. Загрузка вместе с местностью, строка «Погода», подключение, строка HUD и её смена со временем боя; 390×844", async () => {
  const page = await openPage(390, 844);
  const { evalJs, send } = page;
  try {
    await evalJs("localStorage.setItem('__bt_mode', 'ok')");
    await toDeployment(evalJs);
    const row = await weatherRow(evalJs);
    assert(row && !row.hidden, "строка «Погода» есть в панели статуса: " + JSON.stringify(row));
    assert.equal(row.state, "loaded", "погода загружена: " + JSON.stringify(row));
    const toggle = await evalJs("(() => { const i = document.querySelector('[data-axis=\"online-terrain\"]'); return i ? (i.closest('label') || i.parentElement).textContent.trim() : null; })()");
    const st = await evalJs("window.__MGRS_APP__.battleWeather.getStatus()");
    assert(st.request && Number.isFinite(st.request.lat) && Number.isFinite(st.request.lon), "запрос погоды построен: " + JSON.stringify(st.request));
    await startBattle(evalJs);
    await sleep(400);
    const battle = await evalJs("({ req: window.__MGRS_APP__.state.weatherRequest || null, pending: window.__MGRS_APP__.battleWeather.pending(), calls: window.__BW_CALLS__.slice(), mode: window.__MGRS_APP__.state.mode })");
    assert.equal(battle.mode, "poligon");
    assert(battle.req && battle.req.format === "battle_weather_request_v1", "параметры запроса погоды в состоянии: " + JSON.stringify(battle.req));
    assert.equal(battle.pending, false, "погода подключена");
    assert.equal(battle.calls.length, 1, "один запрос погоды: " + battle.calls.length);
    const u = new URL(battle.calls[0]);
    assert.equal(Number(u.searchParams.get("latitude")), battle.req.lat, "широта запроса совпадает");
    assert.equal(Number(u.searchParams.get("longitude")), battle.req.lon, "долгота запроса совпадает");
    const h0 = await hud(evalJs);
    assert(h0 && !h0.hidden && h0.text.length > 0, "строка погоды HUD видна: " + JSON.stringify(h0));
    assert(h0.rect.left >= 0 && h0.rect.right <= 390 && h0.rect.top >= 0, "строка в пределах экрана: " + JSON.stringify(h0.rect));
    const shot = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(SHOTS_DIR, "weather-hud-390x844.png"), Buffer.from(shot.data, "base64"));
    // Сдвигаем время боя на 12 часов вперёд: строка должна показать погоду другого часа.
    await evalJs("(() => { const s = window.__MGRS_APP__.state; s.simTimeMin = (s.simTimeMin || 0) + 12 * 60; window.__MGRS_APP__.renderAll ? window.__MGRS_APP__.renderAll() : null; })()");
    await sleep(300);
    const h1 = await hud(evalJs);
    const startHour = new Date(battle.req.startIso).getUTCHours();
    console.log("      HUD: " + JSON.stringify(h0.text) + " -> " + JSON.stringify(h1 && h1.text) + "; час начала " + startHour + "; переключатель: " + toggle);
    if ((startHour < 12) !== ((startHour + 12) % 24 < 12)) assert.notEqual(h1.text, h0.text, "строка HUD меняется со временем боя");
    assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
    assert.equal(page.externalNonTiles().length, 0, "нет реальных внешних запросов: " + page.externalNonTiles().join(", "));
  } finally { await page.close(); }
});

await test("3. Восстановление: погода запрашивается с теми же параметрами, несовпадение показывает предупреждение", async () => {
  const page = await openPage(390, 844);
  const { evalJs } = page;
  try {
    await evalJs("localStorage.setItem('__bt_mode', 'ok')");
    await toDeployment(evalJs);
    await startBattle(evalJs);
    await sleep(2600);
    const orig = await evalJs("({ req: window.__MGRS_APP__.state.weatherRequest, calls: window.__BW_CALLS__.slice(), json: window.__MGRS_APP__.exportSaveJson() })");
    assert(orig.json.includes("battle_weather_request_v1"), "экспорт хранит параметры запроса погоды");
    await evalJs("sessionStorage.setItem('__bw_calls', '[]'); sessionStorage.setItem('__bw_shift', '7')");
    await page.navigate();
    await sleep(2000);
    const restored = await evalJs("(async () => { const app = window.__MGRS_APP__; if (app.state.mode !== 'poligon' || !app.state.weatherRequest) app.importSaveJson(" + JSON.stringify(orig.json) + "); await app.battleWeather.whenLoaded(); await app.battleTerrain.whenRestored(); return { mode: app.state.mode, req: app.state.weatherRequest, pending: app.battleWeather.pending(), calls: window.__BW_CALLS__.slice(), status: app.battleWeather.getStatus() }; })()");
    assert.equal(restored.mode, "poligon", "бой восстановлен");
    assert(restored.calls.length >= 1, "погода запрошена заново");
    const a = new URL(orig.calls[0]), b = new URL(restored.calls[0]);
    assert.equal(b.search, a.search, "параметры запроса погоды совпадают с исходными");
    assert.equal(b.origin + b.pathname, a.origin + a.pathname, "тот же источник запроса");
    assert.equal(restored.pending, false, "погода подключена после восстановления");
    const note = await evalJs("(() => { const n = document.querySelector('#ttBattleTerrainStatus [data-bt=\"note\"]'); return n && !n.hidden ? n.textContent : ''; })()");
    const warn = restored.status.restoreResult && restored.status.restoreResult.warningRu;
    assert(warn, "результат восстановления сообщает о несовпадении: " + JSON.stringify(restored.status.restoreResult));
    assert(note.includes(warn), "предупреждение показано: " + note);
    assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
  } finally { await page.close(); }
});

await test("4. Офлайн: встроенная погода, без запросов", async () => {
  const page = await openPage(390, 844);
  const { evalJs } = page;
  try {
    await evalJs("localStorage.setItem('__bt_mode', 'ok')");
    await setMode(evalJs, "ok");
    await evalJs("Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false })");
    await launchToDeployment(evalJs, "default");
    assert(await waitWeather(evalJs), "загрузка погоды завершена");
    const row = await weatherRow(evalJs);
    assert.equal(row.state, "fallback", "погода: запасной вариант: " + JSON.stringify(row));
    const calls = await evalJs("window.__BW_CALLS__.slice()");
    assert.equal(calls.length, 0, "офлайн без запросов погоды");
    assert(await waitPhase(evalJs, "done"), "местность завершена");
    await startBattle(evalJs);
    await sleep(300);
    const h = await hud(evalJs);
    assert(h && !h.hidden && /встроенная погода/.test(h.text), "HUD показывает встроенную погоду: " + JSON.stringify(h));
    assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
  } finally { await page.close(); }
});

await test("5. Почасовые данные погоды не попадают в localStorage и IndexedDB", async () => {
  const page = await openPage(390, 844);
  const { evalJs } = page;
  try {
    await evalJs("localStorage.setItem('__bt_mode', 'ok')");
    await toDeployment(evalJs);
    await startBattle(evalJs);
    await sleep(2600);
    await evalJs("window.__MGRS_APP__.tacticalPanels.manualSave()");
    await sleep(800);
    const res = await evalJs(`(async () => {
      const keys = ['temperatureC', 'windSpeedMs', 'cloudCoverPct', 'battle_weather_timeline_v1', 'precipitationMm'];
      const found = [];
      const check = (where, key, v) => { const hit = keys.filter((k) => v.includes(k)); if (hit.length) found.push(where + ':' + key + ':' + hit.join(',')); };
      for (const w of window.__BT_WRITES__) check('write/' + w.where, w.key, w.value);
      for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); check('localStorage', k, localStorage.getItem(k) || ''); }
      const db = await new Promise((r) => { const q = indexedDB.open('frago_mgrs_autosave_v1'); q.onsuccess = () => r(q.result); q.onerror = () => r(null); });
      if (db) {
        for (const name of Array.from(db.objectStoreNames)) {
          const rows = await new Promise((r) => { const tx = db.transaction(name, 'readonly'); const st = tx.objectStore(name); const vals = st.getAll(); const ks = st.getAllKeys(); tx.oncomplete = () => r(vals.result.map((v, i) => ({ k: ks.result[i], v }))); tx.onerror = () => r([]); });
          for (const row of rows) { let s = ''; try { s = typeof row.v === 'string' ? row.v : JSON.stringify(row.v); } catch {} check('indexedDB', name + '/' + row.k, s); }
        }
        db.close();
      }
      const json = window.__MGRS_APP__.exportSaveJson();
      check('export', 'json', json);
      return { found, writes: window.__BT_WRITES__.length, hasReq: json.includes('battle_weather_request_v1') };
    })()`);
    assert(res.writes > 0, "шпион записей сработал");
    assert.equal(res.found.length, 0, "почасовые данные погоды не сохраняются: " + res.found.join('; '));
    assert(res.hasReq, "экспорт содержит параметры запроса погоды");
    assert.equal(page.externalNonTiles().length, 0, "нет реальных внешних запросов: " + page.externalNonTiles().join(", "));
  } finally { await page.close(); }
});

console.log("\nИтого: " + passed + " passed, " + failed + " failed");
server.close();
process.exit(failed ? 1 : 0);
