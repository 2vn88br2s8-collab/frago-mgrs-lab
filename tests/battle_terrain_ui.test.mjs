// tests/battle_terrain_ui.test.mjs — предзагрузка рельефа и дорог района боя «Полигона» (только подменённый fetch).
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

await test("1. Статика: гигиена, регистрация, без сторонних названий в тексте статуса", () => {
  const rnd = ["Math", "random("].join(".");
  for (const f of ["ui/battle_terrain_ui.js", "ui/battle_terrain_ui.css", "ui/mgrs_app.js", "tests/battle_terrain_ui.test.mjs"]) {
    const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert(!txt.includes(rnd), f + ": запрещённый вызов случайности");
    assert(!txt.includes("\u0411\u0420\u041e"), f + ": запрещённая аббревиатура");
  }
  const ui = fs.readFileSync(path.join(ROOT, "ui/battle_terrain_ui.js"), "utf8");
  for (const bad of ["Overpass", "OpenStreetMap", "OSM", "FABDEM", "Copernicus", "Esri"]) {
    assert(!ui.includes(bad), "стороннее название в статусе: " + bad);
  }
  const css = fs.readFileSync(path.join(ROOT, "ui/battle_terrain_ui.css"), "utf8");
  assert(!/backdrop-filter/.test(css), "статус без размытия");
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  assert(html.includes("ui/battle_terrain_ui.css?v="), "стиль статуса подключён");
  const runAll = fs.readFileSync(path.join(ROOT, "tests/run_all.mjs"), "utf8");
  assert(runAll.includes('name: "battle_terrain_ui"'), "run_all регистрирует battle_terrain_ui");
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

let chromeSeq = 0;
async function openPage(width, height) {
  chromeSeq++;
  const cdpPort = 9900 + (process.pid % 80) + chromeSeq;
  const profile = "/tmp/chrome-terrain-ui-" + process.pid + "-" + chromeSeq;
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

await test("2. 390×844: загрузка → загружено, «Начать бой» ждёт, статус не перекрывает кнопку, снимок в состоянии", async () => {
  const page = await openPage(390, 844);
  const { send, evalJs } = page;
  try {
    await setMode(evalJs, "hang");
    await installDem(evalJs);
    await launchToDeployment(evalJs, "default");
    const loading = await statusDom(evalJs);
    assert.equal(loading.deployment, true, "развёртывание открыто сразу");
    // requirement change 2027-01-01: weather/terrain summary moved into ISTAR per user
    assert(await evalJs("(async () => { const m = document.querySelector('.tp-modal[data-tp=\"modal\"]'); if (m.hidden || m.dataset.kind !== \"reserves\") document.getElementById(\"ttHqEdgeTab\").click(); document.dispatchEvent(new CustomEvent(\"tt-open-istar-status\")); await Promise.all(m.getAnimations({ subtree: true }).filter(a => a.effect && Number.isFinite(a.effect.getComputedTiming().endTime)).map(a => a.finished.catch(() => {}))); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); const root = document.getElementById(\"ttBattleTerrainStatus\"); const r = root && root.getBoundingClientRect(); return !!root && !m.hidden && !root.hidden && !!root.closest('[data-hq-page=\"istar\"]') && r.height > 0 && [\"static\", \"relative\"].includes(getComputedStyle(root).position); })()") && Object.assign(loading, await statusDom(evalJs)).visible, "статус виден во вкладке ISTAR");
    assert.equal(loading.relief.name, "Рельеф");
    assert.equal(loading.roads.name, "Дороги");
    assert.equal(loading.relief.text, "загрузка", "рельеф: загрузка " + JSON.stringify(loading.relief));
    assert.equal(loading.roads.text, "загрузка", "дороги: загрузка");
    assert(loading.cancelVisible && loading.cancelText === "Отмена", "кнопка «Отмена»");
    assert(loading.start.disabled && loading.start.text === "Ждём рельеф…", "«Начать бой» ждёт: " + JSON.stringify(loading.start));
    assert(loading.startMini.disabled && loading.startMini.text === "Ждём рельеф…", "кнопка свёрнутой плашки ждёт");
    assert(loading.rect.left >= 0 && loading.rect.right <= 390 && loading.rect.top >= 0, "статус в пределах экрана: " + JSON.stringify(loading.rect));
    const s = loading.start.rect;
    const overlap = !(loading.rect.right <= s.left || loading.rect.left >= s.right || loading.rect.bottom <= s.top || loading.rect.top >= s.bottom);
    assert(!overlap, "статус не перекрывает «Начать бой»");
    const panel = await evalJs("(() => { const r = document.getElementById('ttDeploymentPanel').getBoundingClientRect(); return { top: r.top }; })()");
    assert(loading.rect.bottom <= panel.top, "статус выше панели развёртывания: " + JSON.stringify({ status: loading.rect, panel }));

    const shot = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(SHOTS_DIR, "terrain-preload-390x844.png"), Buffer.from(shot.data, "base64"));

    // Слои грунта и покрова запрашиваются после дорог, поэтому ожидающие запросы отпускаются, пока загрузка не завершится.
    for (let i = 0; i < 60; i++) {
      await evalJs("window.__BT_FETCH__.release && window.__BT_FETCH__.release()");
      if ((await evalJs("window.__MGRS_APP__.battleTerrain.getStatus().phase")) === "done") break;
      await sleep(150);
    }
    assert(await waitPhase(evalJs, "done"), "предзагрузка завершилась");
    const done = await statusDom(evalJs);
    assert.equal(done.relief.state, "loaded", "рельеф загружен: " + JSON.stringify(done.relief));
    assert.equal(done.relief.text, "загружено");
    assert.equal(done.roads.state, "loaded", "дороги загружены: " + JSON.stringify(done.roads));
    assert.equal(done.roads.text, "загружено");
    assert(/точ(ка|ки|ек)/.test(done.relief.size), "размер рельефа в точках: " + done.relief.size);
    assert(/сегмент/.test(done.roads.size) && !/^0 /.test(done.roads.size), "размер дорог в сегментах: " + done.roads.size);
    assert(done.relief.label.length > 0 && done.roads.label.length > 0, "подписи labelRu показаны");
    // Погода грузится тем же переключателем: пока она не завершена, «Отмена» остаётся доступной.
    for (let i = 0; i < 40 && (await evalJs("window.__MGRS_APP__.battleWeather.getStatus().phase")) === "loading"; i++) {
      await evalJs("window.__BT_FETCH__.release && window.__BT_FETCH__.release()");
      await sleep(150);
    }
    const doneAfterWeather = await statusDom(evalJs);
    assert(!doneAfterWeather.cancelVisible, "после загрузки местности и погоды «Отмена» скрыта: " + JSON.stringify(await evalJs("window.__MGRS_APP__.battleWeather.getStatus().phase")));
    assert(!done.start.disabled && done.start.text === "Начать бой", "«Начать бой» доступна");
    for (const bad of ["Overpass", "OpenStreetMap", "OSM", "FABDEM", "Copernicus"]) assert(!done.text.includes(bad), "стороннее название: " + bad);

    const roads = await evalJs("(() => { const s = window.__MGRS_APP__.mapLayer.getBattleRoadsOverlay(); return { n: Array.isArray(s) ? s.length : 0, on: window.__MGRS_APP__.mapLayer.getLayerFlags().battleRoads }; })()");
    assert(roads.n > 0, "дороги переданы на карту: " + roads.n);
    assert.equal(roads.on, true, "слой дорог включён по умолчанию");

    await startBattle(evalJs);
    const battle = await evalJs("(() => { const app = window.__MGRS_APP__; const req = app.state.terrainRequest; return { deployment: app.deployment.isActive(), format: req && req.format, reliefSource: req && req.sources && req.sources.relief, hasGrid: !!(req && req.relief && req.relief.grid), hasSnapshot: !!app.state.terrainSnapshot, pending: app.battleTerrain.pending(), roadsOnMap: (app.mapLayer.getBattleRoadsOverlay() || []).length, statusHidden: document.getElementById('ttBattleTerrainStatus').hidden }; })()");
    assert.equal(battle.deployment, false, "бой начат");
    assert.equal(battle.format, "battle_terrain_request_v1", "параметры запроса местности подключены: " + JSON.stringify(battle));
    assert.equal(battle.reliefSource, "online_network");
    assert(!battle.hasGrid && !battle.hasSnapshot, "в состоянии нет сетки рельефа");
    assert.equal(battle.pending, false, "местность подключена во время выполнения");
    assert(battle.roadsOnMap > 0, "дороги на карте боя");
    assert.equal(battle.statusHidden, true, "статус скрыт после начала боя");

    await evalJs("document.querySelector('[data-tt=\"layersBtn\"]').click()");
    await sleep(250);
    const tile = await evalJs("(() => { const b = document.querySelector('#ttLayersDrawer [data-layer-key=\"battleRoads\"]'); if (!b) return null; const pages = b.closest('.tt-folder-pages'); if (pages) pages.scrollLeft = pages.clientWidth; return { pressed: b.getAttribute('aria-pressed'), text: b.textContent.trim() }; })()");
    assert(tile, "в папке «Слои» есть переключатель «Дороги»");
    assert.equal(tile.text, "Дороги");
    assert.equal(tile.pressed, "true", "слой дорог включён по умолчанию");
    const countRoadStrokes = () => evalJs("(() => { const canvas = document.getElementById('map'); const proto = CanvasRenderingContext2D.prototype; const stroke = proto.stroke; let n = 0; try { proto.stroke = function(...args) { if (this.canvas === canvas && /222, 226, 230|198, 202, 206/.test(String(this.strokeStyle))) n++; return stroke.apply(this, args); }; window.__MGRS_APP__.mapLayer.render(window.__MGRS_APP__.state); } finally { proto.stroke = stroke; } return n; })()");
    assert((await countRoadStrokes()) > 0, "дороги рисуются при включённом слое");
    await evalJs("document.querySelector('#ttLayersDrawer [data-layer-key=\"battleRoads\"]').click()");
    await sleep(150);
    const off = await evalJs("(() => ({ on: window.__MGRS_APP__.mapLayer.getLayerFlags().battleRoads, pressed: document.querySelector('#ttLayersDrawer [data-layer-key=\"battleRoads\"]').getAttribute('aria-pressed') }))()");
    assert.equal(off.on, false, "переключатель выключает слой дорог");
    assert.equal(off.pressed, "false");
    assert.equal(await countRoadStrokes(), 0, "при выключенном слое дороги не рисуются");
    await evalJs("document.querySelector('#ttLayersDrawer [data-layer-key=\"battleRoads\"]').click()");
    await sleep(150);
    assert.equal(await evalJs("window.__MGRS_APP__.mapLayer.getLayerFlags().battleRoads"), true, "повторное включение");

    await sleep(2600);
    const saves = await evalJs("(async () => { const app = window.__MGRS_APP__; const auto = localStorage.getItem('frago_mgrs_save_history_v1') || ''; const json = app.exportSaveJson(); return { autoHas: auto.includes('battle_terrain_compact_v1') || auto.includes('grid'), jsonHas: json.includes('battle_terrain_compact_v1') || json.includes('terrainSnapshot'), jsonReq: json.includes('battle_terrain_request_v1') }; })()");
    assert(!saves.autoHas, "автосохранение не содержит данных рельефа");
    assert(!saves.jsonHas, "экспорт JSON не содержит снимка рельефа боя");
    assert(saves.jsonReq, "экспорт JSON содержит параметры запроса местности");

    await evalJs("window.__BT_SAVED_JSON__ = window.__MGRS_APP__.exportSaveJson()");
    const savedJson = await evalJs("window.__BT_SAVED_JSON__");
    await evalJs("localStorage.setItem('__bt_mode', 'ok')");
    await page.navigate();
    await sleep(1500);
    await setMode(evalJs, "ok");
    await installDem(evalJs);
    const restored = await evalJs("(async () => { const app = window.__MGRS_APP__; if (app.state.mode !== 'poligon') app.importSaveJson(" + JSON.stringify(savedJson) + "); await app.battleTerrain.whenRestored(); return { mode: app.state.mode, format: app.state.terrainRequest && app.state.terrainRequest.format, pending: app.battleTerrain.pending(), calls: window.__BT_FETCH__.calls.slice(), roadsOnMap: (app.mapLayer.getBattleRoadsOverlay() || []).length }; })()");
    assert.equal(restored.mode, "poligon", "бой восстановлен");
    assert.equal(restored.format, "battle_terrain_request_v1", "параметры запроса восстановлены");
    assert.equal(restored.pending, false, "местность заново подключена после восстановления");
    assert(restored.calls.some((u) => /^https?:\/\//.test(String(u)) && !/^https?:\/\/127\.0\.0\.1/.test(String(u))), "восстановление заново запрашивает местность: " + restored.calls.join(", "));
    assert(restored.roadsOnMap > 0, "дороги снова на карте после восстановления");
    assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
    console.log("      подложка (заблокирована): " + page.external.filter((u) => /tile\.opentopomap/.test(u)).length + ", прочие внешние: " + page.externalNonTiles().length);
    assert.equal(page.externalNonTiles().length, 0, "нет реальных внешних запросов кроме подложки: " + page.externalNonTiles().join(", "));
  } finally {
    await page.close();
  }
});

await test("3. Повторная загрузка: без кэша рельеф и дороги загружаются заново", async () => {
  const page = await openPage(390, 844);
  const { evalJs } = page;
  try {
    await setMode(evalJs, "ok");
    await installDem(evalJs);
    await launchToDeployment(evalJs, "default");
    assert(await waitPhase(evalJs, "done"), "первая загрузка завершена");
    const first = await statusDom(evalJs);
    assert.equal(first.roads.state, "loaded", "первая загрузка дорог из сети: " + JSON.stringify(first.roads));
    await sleep(400);
    await launchToDeployment(evalJs, "default");
    assert(await waitPhase(evalJs, "done"), "вторая загрузка завершена");
    const second = await statusDom(evalJs);
    assert.equal(second.relief.state, "loaded", "рельеф загружен заново, кэша нет: " + JSON.stringify(second.relief));
    assert.equal(second.relief.text, "загружено");
    assert.equal(second.roads.state, "loaded", "дороги загружены заново, кэша нет: " + JSON.stringify(second.roads));
    assert.equal(second.roads.text, "загружено");
    assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
  } finally {
    await page.close();
  }
});

await test("4. Отмена ведёт к запасному варианту, бой всё равно начинается", async () => {
  const page = await openPage(390, 844);
  const { evalJs } = page;
  try {
    await setMode(evalJs, "hang");
    await launchToDeployment(evalJs, "default");
    const loading = await statusDom(evalJs);
    assert.equal(loading.roads.text, "загрузка");
    await evalJs("document.querySelector('#ttBattleTerrainStatus [data-bt=\"cancel\"]').click()");
    assert(await waitPhase(evalJs, "done"), "после отмены предзагрузка завершена");
    const cancelled = await statusDom(evalJs);
    assert.equal(cancelled.roads.state, "fallback", "дороги: запасной вариант: " + JSON.stringify(cancelled.roads));
    assert.equal(cancelled.roads.text, "запасной вариант");
    assert.equal(cancelled.relief.state, "fallback", "рельеф: запасной вариант");
    assert(!cancelled.start.disabled && cancelled.start.text === "Начать бой", "после отмены «Начать бой» доступна");
    await startBattle(evalJs);
    const battle = await evalJs("(() => ({ dep: window.__MGRS_APP__.deployment.isActive(), req: window.__MGRS_APP__.state.terrainRequest || null, pending: window.__MGRS_APP__.battleTerrain.pending() }))()");
    assert.equal(battle.dep, false, "бой начат после отмены");
    assert(battle.req && battle.req.format === "battle_terrain_request_v1", "параметры запроса запасного варианта подключены: " + JSON.stringify(battle));
    assert.equal(battle.pending, false, "запасной вариант подключён");
    assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
  } finally {
    await page.close();
  }
});

await test("5. Ошибка сети: запасной вариант, «Начать бой» доступна", async () => {
  const page = await openPage(390, 844);
  const { evalJs } = page;
  try {
    await setMode(evalJs, "error");
    await launchToDeployment(evalJs, "default");
    assert(await waitPhase(evalJs, "done"), "загрузка завершилась ошибкой и перешла к запасному варианту");
    const st = await statusDom(evalJs);
    assert.equal(st.roads.state, "fallback", "дороги: запасной вариант после ошибки: " + JSON.stringify(st.roads));
    assert.equal(st.relief.state, "fallback", "рельеф: запасной вариант");
    assert(!st.start.disabled && st.start.text === "Начать бой", "ошибка не блокирует «Начать бой»");
    assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
  } finally {
    await page.close();
  }
});

await test("6. Офлайн: сразу запасной вариант с пометкой, без запросов", async () => {
  const page = await openPage(390, 844);
  const { evalJs } = page;
  try {
    await setMode(evalJs, "reject");
    await evalJs("Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false })");
    await launchToDeployment(evalJs, "default");
    assert(await waitPhase(evalJs, "done"), "офлайн-предзагрузка завершена сразу");
    const st = await statusDom(evalJs);
    assert.equal(st.relief.state, "fallback", "рельеф: запасной вариант");
    assert.equal(st.roads.state, "fallback", "дороги: запасной вариант");
    assert.equal(st.note, "Офлайн: используется встроенный рельеф", "пометка об офлайне: " + st.note);
    const externalCalls = st.calls.filter((u) => /^https?:\/\//.test(String(u)) && !/^https?:\/\/127\.0\.0\.1/.test(String(u)));
    assert.equal(externalCalls.length, 0, "офлайн без внешнего fetch: " + st.calls.join(", "));
    assert(!st.start.disabled, "«Начать бой» доступна");
    assert.equal(page.externalNonTiles().length, 0, "нет внешних запросов: " + page.externalNonTiles().join(", "));
    assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
  } finally {
    await page.close();
  }
});


await test("7. Переключатель «Загружать рельеф и дороги онлайн» выключен: без fetch, кэш или локальные данные, сохраняется с боем", async () => {
  const page = await openPage(390, 844);
  const { evalJs } = page;
  try {
    await setMode(evalJs, "reject");
    await evalJs("(() => { window.__MGRS_APP__.poligon.open(); document.querySelector('#ttPoligonModal [data-pg=\"start\"]').click(); })()");
    for (let i = 0; i < 60; i++) {
      await sleep(150);
      if (await evalJs("Boolean(window.__MGRS_APP__.contactAxis?.isActive())")) break;
    }
    const toggle = await evalJs("(() => { const el = document.querySelector('[data-axis=\"online-terrain\"]'); return el ? { checked: el.checked, label: el.closest('label') ? el.closest('label').textContent.trim() : '' } : null; })()");
    assert(toggle && toggle.checked === true, "переключатель есть и включён по умолчанию: " + JSON.stringify(toggle));
    assert.equal(toggle.label, "Загружать местность и погоду онлайн");
    await evalJs("document.querySelector('[data-axis=\"online-terrain\"]').click()");
    await evalJs("document.querySelector('[data-axis=default]')?.click()");
    for (let i = 0; i < 40; i++) {
      await sleep(150);
      if (await evalJs("Boolean(window.__MGRS_APP__.deployment?.isActive())")) break;
    }
    assert(await waitPhase(evalJs, "done"), "предзагрузка без сети завершена");
    const st = await statusDom(evalJs);
    const status = await evalJs("window.__MGRS_APP__.battleTerrain.getStatus()");
    assert.equal(status.onlineEnabled, false, "переключатель выключен");
    assert.equal(st.relief.state, "fallback", "рельеф: локальные данные: " + JSON.stringify(st.relief));
    assert.equal(st.roads.state, "fallback", "дороги: локальные данные: " + JSON.stringify(st.roads));
    assert(/Онлайн-загрузка выключена/.test(st.note), "пометка о выключенной загрузке: " + st.note);
    const externalCalls = st.calls.filter((u) => /^https?:\/\//.test(String(u)) && !/^https?:\/\/127\.0\.0\.1/.test(String(u)));
    assert.equal(externalCalls.length, 0, "выключенный переключатель без внешнего fetch: " + st.calls.join(", "));
    assert.equal(page.externalNonTiles().length, 0, "нет внешних запросов: " + page.externalNonTiles().join(", "));
    assert(!st.start.disabled, "«Начать бой» доступна");
    await startBattle(evalJs);
    const saved = await evalJs("(() => ({ online: window.__MGRS_APP__.state.battleTerrainOnline, setup: window.__MGRS_APP__.state.sandboxSetup && window.__MGRS_APP__.state.sandboxSetup.battleTerrainOnline, json: window.__MGRS_APP__.exportSaveJson().includes('\\\"battleTerrainOnline\\\":false') }))()");
    assert.equal(saved.online, false, "настройка сохранена в состоянии боя: " + JSON.stringify(saved));
    assert.equal(saved.setup, false, "настройка сохранена в setup боя: " + JSON.stringify(saved));
    assert.equal(saved.json, true, "экспорт JSON сохраняет выключенный переключатель");
    assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
  } finally {
    await page.close();
  }
});

server.close();
console.log("\nИтого: " + passed + " passed, " + failed + " failed");
if (failed) process.exit(1);
