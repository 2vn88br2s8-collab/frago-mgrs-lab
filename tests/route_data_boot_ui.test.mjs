// Запуск HUD и модулей маршрута в браузере без ручной предзагрузки данных о воде и грунте.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
};
const FILES = ["/data/water_crossing_limits.json", "/data/soil_trafficability_params.json"];
const harness = '<!doctype html><html lang="ru"><head><meta charset="utf-8">'
  + '<script type="importmap">{ "imports": { "node:fs": "./src/browser_node_fs.js" } }<\/script>'
  + '</head><body>Проверка загрузки модулей маршрута</body></html>';
const original = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
const hud = original.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (block) =>
  block.includes("preloadFsFiles") && FILES.some((f) => block.includes(path.basename(f))) ? "" : block);
const requests = [];
const server = http.createServer((req, res) => {
  const clean = decodeURIComponent((req.url || "/").split("?")[0]);
  requests.push(clean);
  if (clean === "/__boot_harness.html" || clean === "/__boot_hud.html") {
    res.writeHead(200, { "Content-Type": MIME[".html"], "Cache-Control": "no-store" });
    res.end(clean === "/__boot_harness.html" ? harness : hud);
    return;
  }
  const full = path.resolve(ROOT, "." + clean);
  if (!full.startsWith(ROOT + path.sep) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404); res.end("Не найдено"); return;
  }
  res.writeHead(200, { "Content-Type": MIME[path.extname(full)] || "application/octet-stream", "Cache-Control": "no-store" });
  fs.createReadStream(full).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;
const profile = fs.mkdtempSync("/tmp/route-data-boot-");
const chrome = spawn("google-chrome", [
  "--headless=new", "--no-sandbox", "--disable-gpu", "--remote-debugging-port=0",
  "--user-data-dir=" + profile, "about:blank",
], { stdio: "ignore" });

let ws = null, seq = 1, passed = 0, failed = 0;
const pending = new Map(), errors = [];
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = seq++;
  pending.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
async function evaluate(expression) {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result?.value;
}
async function open(name) {
  requests.length = 0;
  errors.length = 0;
  await send("Network.clearBrowserCache");
  await send("Page.navigate", { url: base + "/" + name });
  for (let i = 0; i < 100; i++) {
    await sleep(100);
    try {
      if (await evaluate("location.pathname === " + JSON.stringify("/" + name) + " && document.readyState === 'complete'")) return;
    } catch {}
  }
  throw new Error("Страница не загрузилась: " + name);
}
async function checkData() {
  const preloaded = await evaluate('(async () => (await import("/src/browser_node_fs.js")).getPreloadedFiles())()');
  for (const f of FILES) {
    assert(requests.includes(f), "браузер должен загрузить " + f);
    assert(!preloaded.some((u) => u.endsWith(f)), "файл не должен предзагружаться: " + f);
  }
  assert.deepEqual(errors, []);
}
async function test(name, fn) {
  try { await fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + ((e && e.stack) || e)); }
}

try {
  let page = null;
  for (let i = 0; i < 100; i++) {
    try {
      const active = path.join(profile, "DevToolsActivePort");
      if (fs.existsSync(active)) {
        const port = Number(fs.readFileSync(active, "utf8").split("\n")[0]);
        if (port) {
          const list = await (await fetch("http://127.0.0.1:" + port + "/json")).json();
          page = list.find((t) => t.type === "page");
          if (page) break;
        }
      }
    } catch {}
    await sleep(100);
  }
  assert(page, "Chrome CDP не запустился");
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = (ev) => {
    const m = JSON.parse(String(ev.data));
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message || JSON.stringify(m.error)));
      else p.resolve(m.result);
    } else if (m.method === "Runtime.exceptionThrown") {
      const d = m.params?.exceptionDetails;
      errors.push(d?.exception?.description || d?.text || "исключение");
    }
  };
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");
  await send("Network.setCacheDisabled", { cacheDisabled: true });
  await send("Page.addScriptToEvaluateOnNewDocument", { source: [
    "(() => { const native = window.fetch.bind(window);",
    "window.fetch = function(input, init) {",
    "const url = new URL(String(input && input.url ? input.url : input), location.href);",
    "if (url.origin === location.origin || url.protocol === 'data:' || url.protocol === 'blob:') return native(input, init);",
    "return Promise.reject(new Error('Внешний запрос отключён в тесте')); }; })();",
  ].join("\n") });

  await test("1. Модули маршрута сами загружают JSON на странице без предзагрузки", async () => {
    for (const f of FILES) assert(!harness.includes(path.basename(f)));
    await open("__boot_harness.html");
    const result = await evaluate([
      "(async () => {",
      "const water = await import('/src/battle_terrain_water.js');",
      "const route = await import('/src/fastest_route.js');",
      "const maneuver = await import('/src/maneuver_modes.js');",
      "const mgrs = await import('/src/mgrs.js');",
      "const start = { lat: 48.5, lon: 24.5 };",
      "const end = mgrs.offsetMeters(start, 200, 0);",
      "const goal = { lat: end.lat, lon: end.lon };",
      "const plan = route.planFastestRoute({ start, goal, profileId: 't72b', routeMode: 'fastest' });",
      "const m = maneuver.planManeuverRoute({ id: 'u', position: start, profileId: 't72b' }, goal, 'contact', { routeMode: 'cross_country' });",
      "return { schema: water.WATER_LIMITS.schema, found: plan.found, maneuver: m.found, reason: plan.reason || m.reason || null };",
      "})()",
    ].join("\n"));
    assert.equal(result.schema, "water_crossing_limits_v1");
    assert.equal(result.found, true, result.reason);
    assert.equal(result.maneuver, true, result.reason);
    await checkData();
  });

  await test("2. HUD запускается без ручной предзагрузки данных о воде и грунте", async () => {
    for (const f of FILES) assert(!hud.includes(path.basename(f)));
    await open("__boot_hud.html");
    for (let i = 0; i < 100; i++) {
      if (await evaluate("Boolean(window.__MGRS_APP__)")) break;
      await sleep(100);
    }
    assert.equal(await evaluate("Boolean(window.__MGRS_APP__)"), true, "HUD не запустился: " + JSON.stringify(errors));
    await checkData();
  });
} catch (e) {
  failed++;
  console.log("FAIL  запуск браузера :: " + ((e && e.stack) || e));
} finally {
  try { ws?.close(); } catch {}
  if (chrome.exitCode === null) {
    const exited = new Promise((r) => chrome.once("exit", r));
    chrome.kill("SIGTERM");
    await Promise.race([exited, sleep(2000)]);
    if (chrome.exitCode === null) chrome.kill("SIGKILL");
  }
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  server.closeAllConnections?.();
  server.close();
}
console.log("Итого: " + passed + " passed, " + failed + " failed");
if (failed) process.exitCode = 1;
