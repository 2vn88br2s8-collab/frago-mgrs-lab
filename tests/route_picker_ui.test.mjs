// tests/route_picker_ui.test.mjs — выбор режима маршрута для приказа на движение.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ROUTE_MODES, ROUTE_MODE_IDS, ROUTE_LEG_MODES } from "../src/mgrs_pathfinding.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHOTS_DIR = "/workspace/warno-shots";
fs.mkdirSync(SHOTS_DIR, { recursive: true });
const MIME = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".mjs": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + ((e && e.stack) || e)); }
}

await test("1. Подписи режимов берутся из ROUTE_MODES, без захардкоженных строк", () => {
  const src = fs.readFileSync(path.join(ROOT, "ui/route_picker_ui.js"), "utf8");
  assert(src.includes("ROUTE_MODES[id].label"), "подписи должны читаться из ROUTE_MODES[id].label");
  assert(src.includes("ROUTE_MODE_IDS"), "список режимов должен браться из ROUTE_MODE_IDS");
  assert(src.includes("isKnownRouteMode") && src.includes("normalizeRouteMode"), "проверка режима через isKnownRouteMode и normalizeRouteMode");
  for (const id of ROUTE_MODE_IDS) {
    assert(!src.includes(ROUTE_MODES[id].label), "подпись «" + ROUTE_MODES[id].label + "» не должна быть записана в коде");
  }
  const rnd = ["Math", "random("].join(".");
  assert(!src.includes(rnd), "нет литерала случайности");
  assert(!fs.readFileSync(path.join(ROOT, "ui/mgrs_app.js"), "utf8").includes(rnd));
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

const chrome = spawn("google-chrome", ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--remote-debugging-port=0", "--window-size=1280,800", "--user-data-dir=/tmp/chrome-route-picker-" + process.pid, "about:blank"], { stdio: ["ignore", "pipe", "pipe"] });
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
const pageErrors = [];
ws.addEventListener("message", (ev) => {
  const m = JSON.parse(String(ev.data));
  if (m.id && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); }
  else if (m.method === "Runtime.exceptionThrown") pageErrors.push(m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text);
});
const send = (method, params = {}) => new Promise((resolve, reject) => { const id = seq++; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
const evalJs = async (expr) => {
  const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error("JS error: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result?.value;
};
async function shot(name) {
  const s = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(SHOTS_DIR, name), Buffer.from(s.data, "base64"));
}
async function tap(x, y) {
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  await sleep(250);
}

await send("Page.enable");
await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
await send("Page.navigate", { url: baseUrl });
for (let i = 0; i < 60; i++) { await sleep(150); if (await evalJs("Boolean(window.__MGRS_APP__ && window.__MGRS_APP__.routePicker)")) break; }
await sleep(400);

async function placeMove(unitId, dx, dy) {
  return evalJs(`(async () => {
    const app = window.__MGRS_APP__;
    if (app.radial.isOpen()) app.radial.close();
    app.selectUnit(${JSON.stringify(unitId)});
    const u = app.state.units.find((x) => x.id === ${JSON.stringify(unitId)});
    app.state.pendingAction = { type: "move", unitId: ${JSON.stringify(unitId)}, maneuverMode: "contact" };
    const p = app.mapLayer.worldToScreen(u.position.lat, u.position.lon);
    const c = document.getElementById("map").getBoundingClientRect();
    return { x: c.left + p.x + ${dx}, y: c.top + p.y + ${dy} };
  })()`);
}

await test("2. После указания цели открывается выбор, по умолчанию fastest, подписи из API", async () => {
  const pt = await placeMove("zsu_1sq", 0, -140);
  await tap(pt.x, pt.y);
  await sleep(300);
  const info = await evalJs(`(() => {
    const app = window.__MGRS_APP__;
    const sheet = document.getElementById("ttRoutePicker");
    const labels = [...document.querySelectorAll("#ttRoutePicker [data-rp-mode]")].map((b) => ({ id: b.dataset.rpMode, text: b.textContent.trim(), active: b.classList.contains("is-active") }));
    const u = app.state.units.find((x) => x.id === "zsu_1sq");
    return {
      open: app.routePicker.isOpen(),
      hidden: !sheet || sheet.hidden,
      labels,
      mode: app.routePicker.session()?.routeMode,
      routeMode: u.route?.routeMode || u.order?.routeMode || null,
      hasRoute: !!u.route,
      pending: app.state.pendingAction,
      eta: document.querySelector("#ttRoutePicker [data-rp=eta]")?.textContent || "",
      breakdown: document.querySelector("#ttRoutePicker [data-rp=breakdown]")?.textContent || "",
    };
  })()`);
  assert.equal(info.open, true, JSON.stringify(info));
  assert.equal(info.hidden, false);
  assert.deepEqual(info.labels.map((x) => x.id), [...ROUTE_MODE_IDS]);
  for (const row of info.labels) assert.equal(row.text, ROUTE_MODES[row.id].label, row.id);
  assert.equal(info.mode, "fastest");
  assert.equal(info.labels.find((x) => x.id === "fastest")?.active, true);
  assert.equal(info.hasRoute, true, "маршрут по умолчанию задан");
  assert.equal(info.routeMode, "fastest", JSON.stringify(info));
  assert.match(info.eta, /ETA/);
  await shot("route-picker-desktop.png");
});

await test("3. Вручную: точки и режимы участков попадают в приказ", async () => {
  await evalJs("window.__MGRS_APP__.routePicker.setMode('manual')");
  await sleep(150);
  const added = await evalJs(`(() => {
    const app = window.__MGRS_APP__;
    const u = app.state.units.find((x) => x.id === "zsu_1sq");
    const dest = app.routePicker.session().points[0];
    const mid = { lat: (u.position.lat + dest.lat) / 2 + 0.0004, lon: (u.position.lon + dest.lon) / 2, mgrs: dest.mgrs };
    app.routePicker.addWaypoint(mid);
    const sels = [...document.querySelectorAll("#ttRoutePicker [data-rp-leg-mode]")];
    sels[0].value = "cross_country";
    sels[0].dispatchEvent(new Event("change", { bubbles: true }));
    const sels2 = [...document.querySelectorAll("#ttRoutePicker [data-rp-leg-mode]")];
    sels2[1].value = "straight";
    sels2[1].dispatchEvent(new Event("change", { bubbles: true }));
    return { n: app.routePicker.session().points.length, legs: app.routePicker.session().legs.slice(), payload: app.routePicker.payload() };
  })()`);
  assert.equal(added.n, 2, JSON.stringify(added));
  const straightLabel = await evalJs(`[...document.querySelectorAll("#ttRoutePicker [data-rp-leg-mode] option[value=straight]")].map((o) => o.textContent.trim())`);
  assert(straightLabel.length > 0 && straightLabel.every((t) => t === ROUTE_LEG_MODES.straight.label), "подпись straight: " + JSON.stringify(straightLabel));
  assert.equal(ROUTE_LEG_MODES.straight.label, ROUTE_MODES.straight.label);
  assert.deepEqual(added.legs, ["cross_country", "straight"]);
  assert.equal(added.payload.routeMode, "manual");
  assert.equal(added.payload.waypoints.length, 2);
  assert.equal(added.payload.waypoints[0].mode, "cross_country");
  assert.equal(added.payload.waypoints[1].mode, "straight");
  const res = await evalJs("window.__MGRS_APP__.routePicker.confirm()");
  await sleep(200);
  const order = await evalJs(`(() => {
    const u = window.__MGRS_APP__.state.units.find((x) => x.id === "zsu_1sq");
    return { routeMode: u.order?.routeMode || u.route?.routeMode, waypoints: u.order?.waypoints || u.route?.waypoints, straightLegs: u.order?.straightLegs ?? u.route?.straightLegs, legMode: u.order?.legMode ?? u.route?.legMode };
  })()`);
  assert.equal(res?.ok, true, JSON.stringify(res));
  assert.equal(order.routeMode, "manual", JSON.stringify(order));
  const modes = (order.waypoints || []).map((p) => p.mode);
  assert(modes.includes("cross_country") && modes.includes("straight"), JSON.stringify(order));
});

await test("4. Неизвестный режим отклоняется, отказ виден по коду INVALID_*", async () => {
  const pt = await placeMove("zsu_1sq", 80, -120);
  await tap(pt.x, pt.y);
  await sleep(250);
  const bad = await evalJs(`(() => {
    const app = window.__MGRS_APP__;
    const before = (app.state.log || []).length;
    const ui = app.routePicker.setMode("teleport");
    const issued = app.setUnitRoute("zsu_1sq", [{ ...app.routePicker.session().points[0] }], { maneuverMode: "contact", routeMode: "teleport" });
    const logs = (app.state.log || []).slice(before);
    const codes = logs.map((e) => e.details?.code).filter(Boolean);
    const text = document.querySelector("#ttRoutePicker [data-rp=error]")?.textContent || "";
    return { ui, issued, codes, text, logs: logs.map((e) => e.text || e.messageRu || "") };
  })()`);
  assert.equal(bad.ui.ok, false);
  assert.equal(bad.issued, null);
  assert(bad.codes.includes("INVALID_ROUTE_MODE"), JSON.stringify(bad));
  assert(bad.text.length > 0, "отказ показан в выборе: " + JSON.stringify(bad));
});

await test("5. Противнику выбор маршрута не показывается", async () => {
  await evalJs("window.__MGRS_APP__.routePicker.close(false)");
  const enemy = await evalJs(`(() => {
    const app = window.__MGRS_APP__;
    const side = app.state.playerSide || "zsu";
    const u = app.state.units.find((x) => x.side && x.side !== side);
    if (!u) return { missing: true };
    const opened = app.routePicker.open(u, { lat: u.position.lat + 0.001, lon: u.position.lon, mgrs: u.position.mgrs });
    const sheet = document.getElementById("ttRoutePicker");
    return { id: u.id, opened, open: app.routePicker.isOpen(), hidden: !sheet || sheet.hidden };
  })()`);
  assert.equal(enemy.missing, undefined, JSON.stringify(enemy));
  assert.equal(enemy.opened, false, JSON.stringify(enemy));
  assert.equal(enemy.open, false);
  assert.equal(enemy.hidden, true);
});

await test("6. Движение из радиального меню по-прежнему задаёт маршрут", async () => {
  await evalJs("window.__MGRS_APP__.routePicker.close(true)");
  const opened = await evalJs(`(async () => {
    const app = window.__MGRS_APP__;
    app.selectUnit("zsu_1sq");
    app.openRadialForUnit("zsu_1sq");
    await new Promise((r) => setTimeout(r, 200));
    const parent = document.querySelector('#radialMenuHost [data-radial-id="maneuver"]');
    if (parent && !document.querySelector('#radialMenuHost [data-radial-id="maneuver_contact"]')) {
      const r = parent.getBoundingClientRect();
      (document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) || parent).dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
      await new Promise((r) => setTimeout(r, 200));
    }
    const item = document.querySelector('#radialMenuHost [data-radial-id="maneuver_contact"]');
    if (!item) return { radial: app.radial.isOpen(), item: false };
    const r = item.getBoundingClientRect();
    (document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) || item).dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
    await new Promise((r) => setTimeout(r, 200));
    const u = app.state.units.find((x) => x.id === "zsu_1sq");
    const p = app.mapLayer.worldToScreen(u.position.lat, u.position.lon);
    const c = document.getElementById("map").getBoundingClientRect();
    return { pending: app.state.pendingAction, x: c.left + p.x - 90, y: c.top + p.y - 110, before: JSON.stringify(u.route || null) };
  })()`);
  assert.equal(opened.pending?.type, "move", JSON.stringify(opened));
  await tap(opened.x, opened.y);
  await sleep(300);
  const after = await evalJs(`(() => {
    const app = window.__MGRS_APP__;
    const u = app.state.units.find((x) => x.id === "zsu_1sq");
    return { sel: app.state.selectedUnitId, pending: app.state.pendingAction, hasRoute: !!u.route, route: JSON.stringify(u.route || null), picker: app.routePicker.isOpen() };
  })()`);
  assert.equal(after.sel, "zsu_1sq", JSON.stringify(after));
  assert.equal(after.pending, null);
  assert.equal(after.hasRoute, true, JSON.stringify(after));
  assert.notEqual(after.route, opened.before);
});

await test("7. Мобильный лист 390×844", async () => {
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(300);
  const pt = await placeMove("zsu_1sq", 40, -160);
  await tap(pt.x, pt.y);
  await sleep(300);
  const sheet = await evalJs(`(() => {
    const s = document.getElementById("ttRoutePicker");
    const r = s.getBoundingClientRect();
    return { hidden: s.hidden, snap: s.dataset.sheetSnap, handle: !!s.querySelector("[data-rp=handle]"), bottom: Math.round(r.bottom), width: Math.round(r.width), left: Math.round(r.left) };
  })()`);
  assert.equal(sheet.hidden, false, JSON.stringify(sheet));
  assert.equal(sheet.handle, true);
  assert(sheet.width >= 380 && sheet.left <= 1, JSON.stringify(sheet));
  await shot("route-picker-390x844.png");
});

if (pageErrors.length) console.log("page errors", pageErrors.slice(0, 5));
console.log("route_picker_ui: " + passed + " passed, " + failed + " failed");
chrome.kill("SIGKILL");
server.close();
process.exit(failed ? 1 : 0);
