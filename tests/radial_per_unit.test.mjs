// tests/radial_per_unit.test.mjs — пункты радиального меню в зависимости от подразделения.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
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
  try { await fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + ((e && e.stack) || e)); }
}

const server = http.createServer((req, res) => {
  const clean = (req.url || "/").split("?")[0];
  const rel = clean === "/" ? "index.html" : clean.replace(/^\/+/, "");
  const full = path.join(ROOT, rel);
  if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404); res.end("Not found"); return;
  }
  res.writeHead(200, { "Content-Type": MIME[path.extname(full)] || "application/octet-stream" });
  fs.createReadStream(full).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const baseUrl = "http://127.0.0.1:" + server.address().port + "/index.html";

async function openPage(width, height) {
  const cdpPort = 9400 + (process.pid % 200);
  const profile = "/tmp/chrome-radial-per-unit-" + process.pid;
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
    }
  };
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: width <= 420 ? 2 : 1, mobile: width <= 420 });
  await send("Page.navigate", { url: baseUrl });
  for (let i = 0; i < 80; i++) {
    await sleep(150);
    if (await evalJs("Boolean(window.__MGRS_APP__ && window.__MGRS_APP__.state)")) break;
  }
  await sleep(400);
  const close = async () => {
    try { ws.close(); } catch {}
    chrome.kill("SIGKILL");
    await sleep(200);
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  };
  return { send, evalJs, pageErrors, close };
}


try {
  await test("1. По умолчанию и для обычного отряда пункты, углы и размеры совпадают", async () => {
    const page = await openPage(390, 844);
    const { evalJs } = page;
    try {
      const result = await evalJs("(async () => {" +
        "const { createRadialMenu, RADIAL_SCHEMA } = await import('/ui/radial_menu.js');" +
        "const app = window.__MGRS_APP__;" +
        "const unit = app.state.units.find((u) => u.id === 'zsu_1sq');" +
        "const schemaBefore = JSON.stringify(RADIAL_SCHEMA);" +
        "const host = document.getElementById('radialMenuHost');" +
        "const snap = () => ({ html: host.querySelector('svg')?.outerHTML || '', items: [...host.querySelectorAll('.radial-sector.outer')].map((g) => g.getAttribute('data-radial-id')), left: host.style.left, top: host.style.top, crossing: [...host.querySelectorAll('.radial-sector.outer')].filter((g) => g.getAttribute('data-radial-id') === 'def_crossing').map((g) => ({ disabled: g.getAttribute('aria-disabled') === 'true', reason: g.getAttribute('title') || '' }))[0] || null });" +
        "const def = createRadialMenu({});" +
        "const same = createRadialMenu({ getItems: (u, group) => group.items });" +
        "const fallback = createRadialMenu({ getItems: () => undefined });" +
        "const groups = [];" +
        "for (const g of RADIAL_SCHEMA) {" +
        " def.open(unit, 195, 420, g.id); const a = snap(); def.close(false);" +
        " same.open(unit, 195, 420, g.id); const b = snap(); same.close(false);" +
        " fallback.open(unit, 195, 420, g.id); const c = snap(); fallback.close(false);" +
        " app.radial.open(unit, 195, 420, g.id); const d = snap(); app.radial.close(false);" +
        " groups.push({ id: g.id, expected: g.items.map((i) => i.id), a, b, c, d });" +
        "}" +
        "return { groups, unchanged: schemaBefore === JSON.stringify(RADIAL_SCHEMA) };" +
        "})()");
      assert(result.unchanged, "общая схема не изменилась");
      for (const g of result.groups) {
        assert.deepEqual(g.a.items, g.expected, g.id + ": пункты по умолчанию");
        assert.deepEqual(g.b, g.a, g.id + ": те же пункты через getItems");
        assert.deepEqual(g.c, g.a, g.id + ": возврат к схеме по умолчанию");
        // requirement change 2027-01-01: «Переправа» visible, disabled for non-engineers
        if (g.id === "defense") {
          assert.deepEqual(g.d.items, [...g.expected, "def_crossing"], g.id + ": обычный отряд в игре");
          assert(g.d.crossing && g.d.crossing.disabled, "def_crossing недоступен обычному отряду");
          assert(typeof g.d.crossing.reason === "string" && g.d.crossing.reason.trim().length > 0 && /[А-Яа-яЁё]/.test(g.d.crossing.reason), "def_crossing: есть причина недоступности на русском");
        } else {
          assert.deepEqual(g.d.items, g.expected, g.id + ": обычный отряд в игре");
        }
        assert.equal(g.d.left, g.a.left);
        assert.equal(g.d.top, g.a.top);
        const paths = (html) => [...html.matchAll(/<path class="sector-bg" d="([^"]+)"/g)].map((m) => m[1]);
        assert(paths(g.a.html).length > 0, "секторы нарисованы");
        assert.deepEqual(paths(g.d.html), paths(g.a.html), g.id + ": углы и размеры секторов обычного отряда");
      }
      assert.deepEqual(page.pageErrors, []);
    } finally { await page.close(); }
  });

  await test("2. Недоступный пункт затемнён, показывает причину и не вызывает onAction", async () => {
    const page = await openPage(390, 844);
    const { evalJs } = page;
    try {
      const result = await evalJs("(async () => {" +
        "const { createRadialMenu, RADIAL_SCHEMA } = await import('/ui/radial_menu.js');" +
        "const host = document.getElementById('radialMenuHost');" +
        "const actions = []; const custom = []; const calls = [];" +
        "let blocked = true;" +
        "const menu = createRadialMenu({" +
        " getItems(u, group) { calls.push([u.id, group.id]); if (u.id !== 'special' || group.id !== 'unit') return group.items; return [{ id: 'blocked', label: 'Нельзя', icon: 'unit', disabled: true, reasonRu: blocked ? 'Нет связи' : '' }, { id: 'ok', label: 'Можно', icon: 'unit', disabled: false }, ...(blocked ? [{ id: 'dynamic', label: 'После', icon: 'unit', disabled: false }] : [])]; }," +
        " onAction(item, u) { actions.push([item.id, u.id]); }" +
        "});" +
        "const click = (id) => host.querySelector('[data-radial-id=\"' + id + '\"]').dispatchEvent(new MouseEvent('click', { bubbles: true }));" +
        "menu.open({ id: 'special' }, 195, 420, 'unit');" +
        "const node = host.querySelector('[data-radial-id=\"blocked\"]');" +
        "const style = getComputedStyle(node);" +
        "const disabled = { opacity: Number(style.opacity), pointerEvents: style.pointerEvents, aria: node.getAttribute('aria-disabled'), title: node.querySelector('title')?.textContent };" +
        "click('blocked');" +
        "const toast = document.querySelector('.radial-disabled-toast');" +
        "const afterDisabled = { actions: [...actions], toast: toast?.textContent, hidden: toast?.hidden, display: toast ? getComputedStyle(toast).display : null };" +
        "menu.open({ id: 'special' }, 195, 420, 'unit');" +
        "click('ok');" +
        "menu.open({ id: 'special' }, 195, 420, 'unit');" +
        "blocked = false;" +
        "menu.open({ id: 'special' }, 195, 420, 'unit');" +
        "menu.close(false);" +
        "let later = false;" +
        "const customMenu = createRadialMenu({" +
        " getItems(u, group) { return group.items.map((it) => ({ ...it, disabled: later, reasonRu: 'Позднее изменение' })); }," +
        " onDisabled(reason, item) { custom.push([reason, item.id]); }," +
        " onAction(item, u) { actions.push([item.id, u.id]); }" +
        "});" +
        "customMenu.open({ id: 'normal' }, 195, 420, 'unit');" +
        "later = true;" +
        "click('unit_info');" +
        "customMenu.open({ id: 'normal' }, 195, 420, 'unit');" +
        "const legacyItems = [...host.querySelectorAll('.radial-sector.outer')].map((g) => g.getAttribute('data-radial-id'));" +
        "customMenu.close(false);" +
        "menu.open({ id: 'normal' }, 195, 420, 'unit');" +
        "const normalAttributes = [...host.querySelectorAll('.radial-sector.outer')].map((g) => g.getAttribute('aria-disabled'));" +
        "click('unit_info');" +
        "const def = createRadialMenu({ onAction(item, u) { actions.push(['default:' + item.id, u.id]); } });" +
        "def.open({ id: 'normal' }, 195, 420, 'unit');" +
        "click('unit_info');" +
        "return { disabled, afterDisabled, actions, custom, calls, legacyItems, normalAttributes, defaultCount: RADIAL_SCHEMA.find((g) => g.id === 'unit').items.length };" +
        "})()");
      assert(result.disabled.opacity < 1, "недоступный пункт затемнён");
      assert.notEqual(result.disabled.pointerEvents, "none", "недоступный пункт принимает нажатие");
      assert.equal(result.disabled.aria, "true");
      assert.equal(result.disabled.title, "Нет связи");
      assert.deepEqual(result.afterDisabled.actions, [], "onAction не вызван");
      assert.equal(result.afterDisabled.toast, "Нет связи");
      assert.equal(result.afterDisabled.hidden, false);
      assert.notEqual(result.afterDisabled.display, "none");
      assert.deepEqual(result.custom, [["Позднее изменение", "unit_info"]], "состояние проверяется при нажатии");
      assert.deepEqual(result.actions, [["ok", "special"], ["unit_info", "normal"], ["default:unit_info", "normal"]]);
      assert(result.calls.some(([u, g]) => u === "special" && g === "unit"));
      assert.equal(result.normalAttributes.length, result.defaultCount);
      assert(result.normalAttributes.every((a) => a === null));
      assert.deepEqual(page.pageErrors, []);
    } finally { await page.close(); }
  });

  await test("3. «Слить» зависит от текущего отряда и не меняет общую схему", async () => {
    const page = await openPage(390, 844);
    const { evalJs } = page;
    try {
      const result = await evalJs("(async () => {" +
        "const { RADIAL_SCHEMA } = await import('/ui/radial_menu.js');" +
        "const app = window.__MGRS_APP__;" +
        "app.unitSplit.open('zsu_1sq');" +
        "const box = document.querySelector('#ttUnitSplitModal [data-us-soldier]');" +
        "box.checked = true; box.dispatchEvent(new Event('change', { bubbles: true }));" +
        "document.querySelector('#ttUnitSplitModal [data-us=\"split\"]').click();" +
        "app.resolveTurn();" +
        "const open = (id) => { app.openRadialForUnit(id, { x: 195, y: 420 }); const u = app.state.units.find((x) => x.id === id); app.radial.open(u, 195, 420, 'unit'); return [...document.querySelectorAll('#radialMenuHost .radial-sector.outer')].map((g) => g.getAttribute('data-radial-id')); };" +
        "const det = app.state.units.find((u) => u.id === 'zsu_1sq-d1');" +
        "const near = open('zsu_1sq-d1');" +
        "const nearDisabled = document.querySelector('#radialMenuHost [data-radial-id=\"unit_merge\"]')?.getAttribute('aria-disabled');" +
        "det.position = { lat: det.position.lat + 0.002, lon: det.position.lon };" +
        "const far = open('zsu_1sq-d1');" +
        "const farNode = document.querySelector('#radialMenuHost [data-radial-id=\"unit_merge\"]');" +
        "const farOpacity = farNode ? Number(getComputedStyle(farNode).opacity) : null;" +
        "if (farNode) farNode.dispatchEvent(new MouseEvent('click', { bubbles: true }));" +
        "const flash = document.getElementById('flash')?.textContent || '';" +
        "const queue = app.unitSplit.orders();" +
        "const normal = open('zsu_2sq');" +
        "app.radial.close(false);" +
        "return { exists: !!det, near, nearDisabled, far, farOpacity, flash, queue, normal, schema: RADIAL_SCHEMA.flatMap((g) => g.items.map((i) => i.id)) };" +
        "})()");
      assert(result.exists, "группа создана");
      assert.deepEqual(result.near, ["unit_front", "unit_split", "unit_merge", "unit_info", "unit_cancel"]);
      assert.equal(result.nearDisabled, "false");
      assert(result.far.includes("unit_merge"));
      assert(result.farOpacity < 1);
      assert(result.flash.includes("Слишком далеко для слияния"), result.flash);
      assert.deepEqual(result.queue, []);
      assert.deepEqual(result.normal, ["unit_front", "unit_split", "unit_info", "unit_cancel"]);
      assert(!result.schema.includes("unit_merge"), "общая схема не содержит «Слить»");
      assert.deepEqual(page.pageErrors, []);
    } finally { await page.close(); }
  });
} finally {
  server.close();
}
console.log("\nradial_per_unit: " + passed + " passed, " + failed + " failed");
if (failed) process.exit(1);
