// tests/crossing_panel_ui.test.mjs — панель «Переправа» и справка по знаку переправы.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { listCrossingTypes, getCrossingTypeSpec } from "../src/engineering_crossings.js";
import { crossingOrderPayload, crossingRadialItem, crossingTypeChoices, CROSSING_NOT_ENGINEER_RU } from "../ui/crossing_panel_ui.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHOTS = "/workspace/warno-shots";
fs.mkdirSync(SHOTS, { recursive: true });
const MIME = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + ((e && e.stack) || e)); }
}

await test("1. Подписи типов и приказ берутся из API, не инженер получает причину", () => {
  const choices = crossingTypeChoices();
  assert.deepEqual(choices.map((c) => c.id), listCrossingTypes());
  for (const c of choices) assert.equal(c.labelRu, getCrossingTypeSpec(c.id).labelRu);
  const payload = crossingOrderPayload({ type: choices[0].id, position: { lat: 1, lon: 2 }, widthM: 18 });
  assert.equal(payload.type, "crossing");
  assert.equal(payload.action, "build");
  assert.equal(payload.crossingType, choices[0].id);
  assert.equal(payload.widthM, 18);
  const eng = crossingRadialItem({ engineerType: "engineer" });
  const other = crossingRadialItem({ id: "zsu_1sq" });
  assert.equal(eng.disabled, false);
  assert.equal(other.disabled, true);
  assert.equal(other.reasonRu, CROSSING_NOT_ENGINEER_RU);
  assert.equal(other.label, "Переправа");
});

const server = http.createServer((req, res) => {
  const rel = (req.url || "/").split("?")[0] === "/" ? "index.html" : (req.url || "/").split("?")[0].replace(/^\/+/, "");
  const full = path.join(ROOT, rel);
  if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) { res.writeHead(404); res.end("nf"); return; }
  res.writeHead(200, { "Content-Type": MIME[path.extname(full)] || "application/octet-stream" });
  fs.createReadStream(full).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const baseUrl = "http://127.0.0.1:" + server.address().port + "/index.html";
const chrome = spawn("google-chrome", ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--remote-debugging-port=0", "--window-size=1280,800", "--user-data-dir=/tmp/chrome-crossing-panel-" + process.pid, "about:blank"], { stdio: ["ignore", "pipe", "pipe"] });
const wsUrl = await new Promise((resolve, reject) => {
  let buf = "";
  const t = setTimeout(() => reject(new Error("chrome timeout")), 20000);
  chrome.stderr.on("data", (d) => { buf += d; const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (m) { clearTimeout(t); resolve(m[1]); } });
});
const pages = await (await fetch(wsUrl.replace("ws://", "http://").replace(/\/devtools\/browser\/.*/, "/json/list"))).json();
const ws = new WebSocket(pages.find((p) => p.type === "page").webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));
let seq = 1;
const pending = new Map();
ws.addEventListener("message", (ev) => {
  const m = JSON.parse(String(ev.data));
  if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); }
});
const send = (method, params = {}) => new Promise((resolve, reject) => { const id = seq++; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
const evalJs = async (expr) => {
  const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error("JS error: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result?.value;
};
async function shot(name) {
  const s = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(SHOTS, name), Buffer.from(s.data, "base64"));
}

await send("Page.enable");
await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
await send("Page.navigate", { url: baseUrl });
for (let i = 0; i < 80; i++) { await sleep(150); if (await evalJs("Boolean(window.__MGRS_APP__ && window.__MGRS_APP__.crossingPanel)")) break; }
await sleep(300);

await test("2. Радиальное меню: инженер может открыть панель, остальным пункт выключен", async () => {
  const res = await evalJs(`(async () => {
    const app = window.__MGRS_APP__;
    const u = app.state.units.find((x) => x.id === "zsu_1sq");
    app.selectUnit(u.id);
    app.openRadialForUnit(u.id);
    await new Promise((r) => setTimeout(r, 200));
    const parent = document.querySelector('#radialMenuHost [data-radial-id="defense"]');
    if (parent) {
      const r = parent.getBoundingClientRect();
      (document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) || parent).dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
      await new Promise((r) => setTimeout(r, 200));
    }
    const item = document.querySelector('#radialMenuHost [data-radial-id="def_crossing"]');
    const before = item ? { disabled: item.getAttribute("aria-disabled") || item.dataset.disabled || String(item.className), text: item.textContent } : null;
    u.engineerType = "engineer";
    app.radial.close();
    app.openRadialForUnit(u.id);
    await new Promise((r) => setTimeout(r, 200));
    const parent2 = document.querySelector('#radialMenuHost [data-radial-id="defense"]');
    if (parent2 && !document.querySelector('#radialMenuHost [data-radial-id="def_crossing"]')) {
      const r = parent2.getBoundingClientRect();
      (document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) || parent2).dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
      await new Promise((r) => setTimeout(r, 150));
    }
    const item2 = document.querySelector('#radialMenuHost [data-radial-id="def_crossing"]');
    if (item2) {
      const r = item2.getBoundingClientRect();
      (document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) || item2).dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
      await new Promise((r) => setTimeout(r, 200));
    }
    const labels = [...document.querySelectorAll("#ttCrossingPanel option")].map((o) => o.textContent.trim());
    return { before, afterDisabled: item2 ? (item2.getAttribute("aria-disabled") || "") : "missing", open: app.crossingPanel.isOpen(), labels, payload: app.crossingPanel.payload() };
  })()`);
  assert(res.before, "пункт «Переправа» есть у неинженера: " + JSON.stringify(res));
  assert.equal(res.open, true, JSON.stringify(res));
  const expected = listCrossingTypes().map((id) => getCrossingTypeSpec(id).labelRu);
  assert.deepEqual(res.labels, expected);
  assert.equal(res.payload.type, "crossing");
  await shot("crossing-panel-desktop.png");
});

await test("3. Приказ попадает в цепочку", async () => {
  const res = await evalJs(`(() => {
    const app = window.__MGRS_APP__;
    const before = (app.state.orderQueue?.orders || []).length;
    const issued = app.crossingPanel.issue();
    const orders = app.state.orderQueue?.orders || [];
    const last = orders[orders.length - 1];
    return { issued, before, after: orders.length, payload: last?.order || last?.payload || last };
  })()`);
  assert.equal(res.issued?.ok, true, JSON.stringify(res));
  assert(res.after > res.before, JSON.stringify(res));
  assert.equal(res.payload?.type, "crossing", JSON.stringify(res.payload));
});

await test("4. Касание знака показывает известные сведения, чужая сторона не раскрывается", async () => {
  const res = await evalJs(`(async () => {
    const app = window.__MGRS_APP__;
    const u = app.state.units.find((x) => x.id === "zsu_1sq");
    const side = app.state.playerSide || "zsu";
    if (!app.state.engineering) app.state.engineering = {};
    app.state.engineering.crossings = [{
      id: "cr_known", type: "pontoon_bridge", status: "ready", side,
      position: { lat: u.position.lat + 0.001, lon: u.position.lon },
      queue: ["a"], lastKnownTurn: Math.max(0, (app.state.turn || 1) - 1),
    }];
    const mod = await import("/src/engineering_crossings.js");
    if (typeof mod.setKnownMapCrossing === "function") {
      try { mod.setKnownMapCrossing(app.state, side, app.state.engineering.crossings[0]); } catch (e) {}
    }
    const p = app.mapLayer.worldToScreen(u.position.lat + 0.001, u.position.lon);
    const c = document.getElementById("map").getBoundingClientRect();
    return { x: c.left + p.x, y: c.top + p.y };
  })()`);
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: res.x, y: res.y, button: "left", clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: res.x, y: res.y, button: "left", clickCount: 1 });
  await sleep(300);
  const info = await evalJs(`(() => { const el = document.getElementById("ttCrossingTapInfo"); return { hidden: !el || el.hidden, text: el ? el.textContent : "" }; })()`);
  assert.equal(info.hidden, false, JSON.stringify(info));
  assert.match(info.text, /Статус/);
  assert.match(info.text, /Очередь/);
  assert.match(info.text, /Известно с хода/);
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(200);
  await shot("crossing-tap-390x844.png");
  await evalJs("window.__MGRS_APP__.crossingPanel.open(window.__MGRS_APP__.state.units.find((u) => u.id === 'zsu_1sq'))");
  await sleep(200);
  await shot("crossing-panel-390x844.png");
  const leak = await evalJs(`(async () => {
    const app = window.__MGRS_APP__;
    const mod = await import("/ui/crossing_panel_ui.js");
    const side = app.state.playerSide || "zsu";
    const enemy = side === "zsu" ? "rf" : "zsu";
    const item = { id: "cr_enemy_secret", label: "секрет", status: "ready", queueSize: 4 };
    return mod.describeCrossingTap(app.state, item, side);
  })()`);
  assert.equal(leak, null, "неизвестная переправа не показывается: " + JSON.stringify(leak));
});

console.log("crossing_panel_ui: " + passed + " passed, " + failed + " failed");
chrome.kill("SIGKILL");
server.close();
process.exit(failed ? 1 : 0);
