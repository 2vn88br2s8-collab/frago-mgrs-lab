// tests/terrain_areas_ui.test.mjs — погода района боя «Полигона» в интерфейсе (только подменённый fetch).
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
  for (const f of ["ui/mgrs_app.js", "ui/battle_terrain_ui.js", "ui/contact_axis_ui.js", "tests/terrain_areas_ui.test.mjs"]) {
    const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert(!txt.includes(rnd), f + ": запрещённый вызов случайности");
  }
  for (const f of ["ui/mgrs_app.js", "ui/battle_terrain_ui.js", "ui/contact_axis_ui.js"]) {
    assert(!/open-meteo/i.test(fs.readFileSync(path.join(ROOT, f), "utf8")), f + ": название источника погоды");
  }
  const runAll = fs.readFileSync(path.join(ROOT, "tests/run_all.mjs"), "utf8");
  assert(runAll.includes('name: "terrain_areas_ui"'), "run_all регистрирует terrain_areas_ui");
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
  "      { type: 'way', id: 201, tags: { landuse: 'forest' }, geometry: [{ lat: lat + 0.01, lon: lon0 }, { lat: lat + 0.02, lon: lon0 }, { lat: lat + 0.02, lon: lon0 + 0.02 }, { lat: lat + 0.01, lon: lon0 + 0.02 }, { lat: lat + 0.01, lon: lon0 }] },",
  "      { type: 'way', id: 202, tags: { landuse: 'residential' }, geometry: [{ lat: lat - 0.02, lon: lon1 - 0.02 }, { lat: lat - 0.01, lon: lon1 - 0.02 }, { lat: lat - 0.01, lon: lon1 }, { lat: lat - 0.02, lon: lon1 }, { lat: lat - 0.02, lon: lon1 - 0.02 }] },",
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
const AREA_SHIFT = String.raw`(() => {
  const prev = window.fetch;
  window.fetch = async function(input, init = {}) {
    const res = await prev.call(this, input, init);
    const url = String(input && input.url ? input.url : input);
    if (!/overpass/.test(url) || sessionStorage.getItem('__areas_shift') !== '1') return res;
    const data = await res.clone().json();
    for (const el of data.elements || []) if (el.tags && el.tags.landuse === 'forest') for (const g of el.geometry || []) g.lat += 0.003;
    return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
})();`;

async function openPage(width, height) {
  chromeSeq++;
  const cdpPort = 9900 + (process.pid % 80) + chromeSeq;
  const profile = "/tmp/chrome-areas-ui-" + process.pid + "-" + chromeSeq;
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
  await send("Page.addScriptToEvaluateOnNewDocument", { source: AREA_SHIFT });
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
async function toDeployment(evalJs) {
  await setMode(evalJs, "ok");
  await launchToDeployment(evalJs, "default");
  assert(await waitPhase(evalJs, "done"), "предзагрузка местности завершена");
}
const rowsJs = "(() => { const out = {}; for (const k of ['areas', 'soil', 'surfaces']) { const r = document.querySelector('#ttBattleTerrainStatus [data-bt-row=\"' + k + '\"]'); out[k] = r ? { hidden: r.hidden, state: r.getAttribute('data-bt-state'), text: r.innerText.replace(/\\s+/g, ' ').trim() } : null; } const l = window.__MGRS_APP__.battleTerrain.getStatus().loaded; out.loaded = l ? { areas: l.areas && { source: l.areas.source, zones: (l.areas.zones || []).map((z) => z.kind) }, soil: l.soil && l.soil.source, labelsRu: l.labelsRu } : null; return out; })()";
const drawCounts = (evalJs) => evalJs("(() => { const canvas = document.getElementById('map'); const proto = CanvasRenderingContext2D.prototype; const fill = proto.fill; let forest = 0, built = 0; try { proto.fill = function(...args) { if (this.canvas === canvas) { const st = String(this.fillStyle); if (/74, 140, 74/.test(st)) forest++; if (/120, 126, 136/.test(st)) built++; } return fill.apply(this, args); }; window.__MGRS_APP__.mapLayer.render(window.__MGRS_APP__.state); } finally { proto.fill = fill; } const ov = window.__MGRS_APP__.mapLayer.getBattleAreasOverlay(); return { forest, built, zones: ov && ov.zones ? ov.zones.length : 0, flags: { f: window.__MGRS_APP__.mapLayer.getLayerFlags().battleForests, b: window.__MGRS_APP__.mapLayer.getLayerFlags().battleBuiltUp } }; })()");
async function openLayers(evalJs) {
  await evalJs("document.querySelector('[data-tt=\"layersBtn\"]').click()");
  await sleep(250);
  await evalJs("(() => { const b = document.querySelector('#ttLayersDrawer [data-layer-key=\"battleForests\"]'); const pages = b && b.closest('.tt-folder-pages'); if (pages) pages.scrollLeft = pages.clientWidth; })()");
  await sleep(150);
}

await test("2. Строки статуса «Леса и застройка», «Грунт», «Покрытия»; слои рисуются и переключаются; 390×844", async () => {
  const page = await openPage(390, 844);
  const { evalJs, send } = page;
  try {
    await evalJs("localStorage.setItem('__bt_mode', 'ok')");
    await toDeployment(evalJs);
    for (let i = 0; i < 60 && (await evalJs("window.__MGRS_APP__.battleWeather.getStatus().phase")) === "loading"; i++) await sleep(150);
    const collapseInfo = () => evalJs("(() => { const root = document.getElementById('ttBattleTerrainStatus'); const b = root.querySelector('[data-bt=\"toggle\"]'); const r = root.getBoundingClientRect(); return { collapsed: root.classList.contains('bt-status-collapsed'), expanded: b ? b.getAttribute('aria-expanded') : null, summary: b ? b.textContent.trim() : '', toggleVisible: !!b && b.getBoundingClientRect().height > 0, visibleRows: Array.from(root.querySelectorAll('.bt-status-row')).filter((x) => x.getBoundingClientRect().height > 0).length, height: r.height, left: r.left, right: r.right }; })()");
    const compact = await collapseInfo();
    // requirement change 2027-01-01: weather/terrain summary moved into ISTAR per user
    assert(await evalJs("(async () => { const m = document.querySelector('.tp-modal[data-tp=\"modal\"]'); if (m.hidden || m.dataset.kind !== \"reserves\") document.getElementById(\"ttHqEdgeTab\").click(); document.dispatchEvent(new CustomEvent(\"tt-open-istar-status\")); await Promise.all(m.getAnimations({ subtree: true }).filter(a => a.effect && Number.isFinite(a.effect.getComputedTiming().endTime)).map(a => a.finished.catch(() => {}))); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); const root = document.getElementById(\"ttBattleTerrainStatus\"); const r = root && root.getBoundingClientRect(); return !!root && !m.hidden && !root.hidden && !!root.closest('[data-hq-page=\"istar\"]') && r.height > 0 && [\"static\", \"relative\"].includes(getComputedStyle(root).position); })()") && (Object.assign(compact, await collapseInfo()), compact.collapsed && compact.toggleVisible && compact.expanded === "false"), "после загрузки на мобильном экране статус свёрнут во вкладке ISTAR: " + JSON.stringify(compact));
    assert.equal(compact.visibleRows, 0, "в свёрнутом статусе подробные строки скрыты");
    assert(compact.height <= 44 && compact.left >= 0 && compact.right <= 390, "свёрнутый статус — одна строка в пределах экрана: " + JSON.stringify(compact));
    const states = await evalJs("Array.from(document.querySelectorAll('#ttBattleTerrainStatus .bt-status-row')).filter((x) => !x.hidden).map((x) => x.getAttribute('data-bt-row') + ':' + x.getAttribute('data-bt-state'))");
    const hasFallback = states.some((x) => x.endsWith(":fallback"));
    assert(!states.some((x) => x.endsWith(":loading")), "все строки в конечном состоянии: " + JSON.stringify(states));
    assert.equal(compact.summary, hasFallback ? "Местность и погода: запасной вариант" : "Местность и погода: загружено", "сводка соответствует строкам статуса: " + JSON.stringify({ states, summary: compact.summary }));
    assert(states.includes("areas:loaded"), "леса и застройка загружены до раскрытия: " + JSON.stringify(states));
    await evalJs("document.querySelector('#ttBattleTerrainStatus [data-bt=\"toggle\"]').click()");
    const details = await collapseInfo();
    assert(!details.collapsed && details.expanded === "true" && details.visibleRows === 6, "нажатие раскрывает все строки статуса: " + JSON.stringify(details));
    const rows = await evalJs(rowsJs);
    console.log("      строки: " + JSON.stringify(rows));
    for (const [k, name] of [["areas", "Леса и застройка"], ["soil", "Грунт"], ["surfaces", "Покрытия"]]) {
      assert(rows[k] && !rows[k].hidden, "строка «" + name + "» показана: " + JSON.stringify(rows[k]));
      assert(["loaded", "fallback"].includes(rows[k].state), "строка «" + name + "» в конечном состоянии");
    }
    assert(rows.areas.text.includes("Леса и застройка"), "подпись лесов и застройки: " + rows.areas.text);
    assert(rows.soil.text.includes("Грунт"), "подпись грунта: " + rows.soil.text);
    assert(rows.surfaces.text.includes("Покрытия"), "подпись покрытий: " + rows.surfaces.text);
    assert.equal(rows.areas.state, "loaded", "леса и застройка загружены");
    await evalJs("window.__MGRS_APP__.mapLayer.render(window.__MGRS_APP__.state)");
    assert((await collapseInfo()).expanded === "true", "раскрытый статус остаётся раскрытым");
    await evalJs("document.querySelector('#ttBattleTerrainStatus [data-bt=\"toggle\"]').click()");
    const compactAgain = await collapseInfo();
    assert(compactAgain.collapsed && compactAgain.visibleRows === 0, "повторное нажатие сворачивает статус: " + JSON.stringify(compactAgain));
    const dep = await drawCounts(evalJs);
    assert(dep.zones >= 2, "зоны переданы на карту: " + JSON.stringify(dep));
    assert(dep.forest > 0 && dep.built > 0, "леса и застройка рисуются на развёртывании: " + JSON.stringify(dep));
    await startBattle(evalJs);
    await sleep(400);
    const battle = await drawCounts(evalJs);
    assert(battle.forest > 0 && battle.built > 0, "леса и застройка рисуются в бою: " + JSON.stringify(battle));
    assert.equal(battle.flags.f, true, "«Леса» включены по умолчанию");
    assert.equal(battle.flags.b, true, "«Застройка» включена по умолчанию");
    await openLayers(evalJs);
    const tiles = await evalJs("(() => ['battleForests', 'battleBuiltUp'].map((k) => { const b = document.querySelector('#ttLayersDrawer [data-layer-key=\"' + k + '\"]'); return b ? { text: b.textContent.trim(), pressed: b.getAttribute('aria-pressed') } : null; }))()");
    assert(tiles[0] && tiles[0].text === "Леса" && tiles[0].pressed === "true", "переключатель «Леса»: " + JSON.stringify(tiles[0]));
    assert(tiles[1] && tiles[1].text === "Застройка" && tiles[1].pressed === "true", "переключатель «Застройка»: " + JSON.stringify(tiles[1]));
    const shot = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(SHOTS_DIR, "areas-layers-390x844.png"), Buffer.from(shot.data, "base64"));
    await evalJs("document.querySelector('#ttLayersDrawer [data-layer-key=\"battleForests\"]').click()");
    await sleep(150);
    const noForest = await drawCounts(evalJs);
    assert.equal(noForest.forest, 0, "выключенные «Леса» не рисуются");
    assert(noForest.built > 0, "застройка остаётся");
    await evalJs("document.querySelector('#ttLayersDrawer [data-layer-key=\"battleBuiltUp\"]').click()");
    await sleep(150);
    const none = await drawCounts(evalJs);
    assert.equal(none.built, 0, "выключенная «Застройка» не рисуется");
    await evalJs("document.querySelector('#ttLayersDrawer [data-layer-key=\"battleForests\"]').click(); document.querySelector('#ttLayersDrawer [data-layer-key=\"battleBuiltUp\"]').click()");
    await sleep(150);
    const back = await drawCounts(evalJs);
    assert(back.forest > 0 && back.built > 0, "повторное включение");
    assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
    assert.equal(page.externalNonTiles().length, 0, "нет реальных внешних запросов: " + page.externalNonTiles().join(", "));
  } finally { await page.close(); }
});

await test("3. Восстановление заново загружает зоны; изменение зон показывает предупреждение", async () => {
  const page = await openPage(390, 844);
  const { evalJs } = page;
  try {
    await evalJs("localStorage.setItem('__bt_mode', 'ok')");
    await toDeployment(evalJs);
    await startBattle(evalJs);
    await sleep(2600);
    const json = await evalJs("window.__MGRS_APP__.exportSaveJson()");
    await evalJs("sessionStorage.setItem('__areas_shift', '1')");
    await page.navigate();
    await sleep(2000);
    const restored = await evalJs("(async () => { const app = window.__MGRS_APP__; if (app.state.mode !== 'poligon' || !app.state.terrainRequest) app.importSaveJson(" + JSON.stringify(json) + "); await app.battleTerrain.whenRestored(); const ov = app.mapLayer.getBattleAreasOverlay(); return { mode: app.state.mode, pending: app.battleTerrain.pending(), zones: ov && ov.zones ? ov.zones.length : 0, result: app.battleTerrain.restoreResult() }; })()");
    assert.equal(restored.mode, "poligon", "бой восстановлен");
    assert.equal(restored.pending, false, "местность подключена");
    assert(restored.zones >= 2, "зоны снова на карте после восстановления: " + restored.zones);
    const note = await evalJs("(() => { const n = document.querySelector('#ttBattleTerrainStatus [data-bt=\"note\"]'); return n && !n.hidden ? n.textContent : ''; })()");
    const res = restored.result || {};
    console.log("      восстановление: " + JSON.stringify({ mismatch: res.mismatch, note }));
    assert(res.mismatch && res.mismatch.areas, "несовпадение зон обнаружено: " + JSON.stringify(res.mismatch));
    assert(res.warningRu && note.includes(res.warningRu), "предупреждение показано: " + note);
    const warningUi = await evalJs("(() => { const root = document.getElementById('ttBattleTerrainStatus'); const b = root.querySelector('[data-bt=\"toggle\"]'); const n = root.querySelector('[data-bt=\"note\"]'); const summary = root.classList.contains('bt-status-collapsed') && b ? b.textContent : ''; if (root.classList.contains('bt-status-collapsed')) b.click(); return { summary, noteVisible: getComputedStyle(n).display !== 'none' && n.getBoundingClientRect().height > 0 }; })()");
    assert(warningUi.summary.includes("Внимание") || warningUi.summary.includes("данные изменились"), "свёрнутая сводка сообщает о несовпадении: " + JSON.stringify(warningUi));
    // requirement change 2027-01-01: weather/terrain summary moved into ISTAR per user
    assert(await evalJs("(async () => { const m = document.querySelector('.tp-modal[data-tp=\"modal\"]'); if (m.hidden || m.dataset.kind !== \"reserves\") document.getElementById(\"ttHqEdgeTab\").click(); document.dispatchEvent(new CustomEvent(\"tt-open-istar-status\")); await Promise.all(m.getAnimations({ subtree: true }).filter(a => a.effect && Number.isFinite(a.effect.getComputedTiming().endTime)).map(a => a.finished.catch(() => {}))); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); const root = document.getElementById(\"ttBattleTerrainStatus\"); const r = root && root.getBoundingClientRect(); return !!root && !m.hidden && !root.hidden && !!root.closest('[data-hq-page=\"istar\"]') && r.height > 0 && [\"static\", \"relative\"].includes(getComputedStyle(root).position); })()") && await evalJs("(() => { const n = document.querySelector('[data-hq-page=\"istar\"] #ttBattleTerrainStatus [data-bt=\"note\"]'); return !!n && getComputedStyle(n).display !== 'none' && n.getBoundingClientRect().height > 0; })()"), "полное предупреждение видно после раскрытия статуса во вкладке ISTAR");
    assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
  } finally { await page.close(); }
});

await test("4. Офлайн: запасной вариант для лесов, застройки и грунта", async () => {
  const page = await openPage(390, 844);
  const { evalJs } = page;
  try {
    await evalJs("localStorage.setItem('__bt_mode', 'ok')");
    await setMode(evalJs, "ok");
    await evalJs("Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false })");
    await launchToDeployment(evalJs, "default");
    assert(await waitPhase(evalJs, "done"), "предзагрузка завершена");
    const rows = await evalJs(rowsJs);
    assert.equal(rows.areas.state, "fallback", "леса и застройка: запасной вариант " + JSON.stringify(rows.areas));
    assert.equal(rows.soil.state, "fallback", "грунт: запасной вариант " + JSON.stringify(rows.soil));
    const calls = await evalJs("window.__BT_FETCH__.calls.filter((u) => /^https?:/.test(u) && !/127\\.0\\.0\\.1/.test(u))");
    assert.equal(calls.length, 0, "офлайн без внешних запросов: " + calls.join(", "));
    assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
  } finally { await page.close(); }
});

await test("5. Зоны и грунт не попадают в localStorage и IndexedDB", async () => {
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
      const keys = ['cover_forest', 'cover_builtup', 'coverGrid', '"kind":"forest"', '"kind":"building"', 'builtUpAreas', '"values":['];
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
      check('export', 'json', window.__MGRS_APP__.exportSaveJson());
      const json = window.__MGRS_APP__.exportSaveJson(); const ctx = []; for (const k of ['eastingM', '"zones"', '"polygon"', '"soil":{']) { let i = json.indexOf(k); let n = 0; while (i >= 0 && n < 2) { ctx.push(k + " => " + json.slice(Math.max(0, i - 160), i + 120)); i = json.indexOf(k, i + 1); n++; } } return { found, writes: window.__BT_WRITES__.length, ctx };
    })()`);
    assert(res.writes > 0, "шпион записей сработал");
    assert.equal(res.found.length, 0, "зоны и грунт не сохраняются: " + res.found.join('; '));
  } finally { await page.close(); }
});

console.log("\nИтого: " + passed + " passed, " + failed + " failed");
server.close();
process.exit(failed ? 1 : 0);
