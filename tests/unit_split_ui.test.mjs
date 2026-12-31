// tests/unit_split_ui.test.mjs — деление и слияние отрядов в интерфейсе.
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
  try { await fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + ((e && e.stack) || e)); }
}

await test("1. Статика: гигиена и регистрация", () => {
  const rnd = ["Math", "random("].join(".");
  for (const f of ["ui/unit_split_ui.js", "ui/unit_split_adapter.js", "ui/mgrs_app.js", "tests/unit_split_ui.test.mjs"]) {
    const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert(!txt.includes(rnd), f + ": запрещённый вызов случайности");
  }
  const app = fs.readFileSync(path.join(ROOT, "ui/mgrs_app.js"), "utf8");
  assert(!app.includes("Деление отряда (в разработке)"), "пометка «в разработке» снята");
  const runAll = fs.readFileSync(path.join(ROOT, "tests/run_all.mjs"), "utf8");
  assert(runAll.includes('name: "unit_split_ui"'), "run_all регистрирует unit_split_ui");
});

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
  const profile = "/tmp/chrome-unit-split-" + process.pid;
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

const CLICK_RADIAL = "(() => {" +
  "const clickText = (txt) => {" +
  "const t = [...document.querySelectorAll('#radialMenuHost text')].find((n) => n.textContent.trim() === txt);" +
  "const g = t && t.closest('g');" +
  "if (g) g.dispatchEvent(new MouseEvent('click', { bubbles: true }));" +
  "return Boolean(g);" +
  "};" +
  "return clickText;" +
  "})()";

async function openUnitMenu(evalJs, unitId) {
  await evalJs("window.__MGRS_APP__.openRadialForUnit(" + JSON.stringify(unitId) + ")");
  await sleep(80);
  await evalJs("(" + CLICK_RADIAL + ")('Отряд')");
  await sleep(80);
}

const MODAL_JS = "(() => {" +
  "const root = document.getElementById('ttUnitSplitModal');" +
  "const btn = root && root.querySelector('[data-us=\"split\"]');" +
  "const reason = root && root.querySelector('[data-us=\"reason\"]');" +
  "const card = root && root.querySelector('.us-card');" +
  "const r = card ? card.getBoundingClientRect() : null;" +
  "return {" +
  "open: !!root && !root.hidden," +
  "disabled: btn ? btn.disabled : null," +
  "reason: reason && !reason.hidden ? reason.textContent : ''," +
  "soldiers: root ? root.querySelectorAll('[data-us-soldier]').length : 0," +
  "blur: card ? (getComputedStyle(card).backdropFilter || getComputedStyle(card).webkitBackdropFilter) : ''," +
  "rect: r ? { left: r.left, top: r.top, right: r.right, bottom: r.bottom } : null," +
  "text: root ? root.innerText : ''," +
  "};" +
  "})()";

async function resolveUiTurn(evalJs) {
  const report = await evalJs("(() => { const r = window.__MGRS_APP__.resolveTurn(); return r ? { turn: r.turn, refusals: r.refusals || [], flash: document.getElementById('flash')?.textContent || '', flashVisible: !!document.getElementById('flash') && getComputedStyle(document.getElementById('flash')).display !== 'none' } : null; })()");
  assert(report, "ход разрешён");
  return report;
}

async function queueSplitFromModal(evalJs, unitId) {
  await evalJs("(() => { const app = window.__MGRS_APP__; app.unitSplit.open(" + JSON.stringify(unitId) + "); const box = document.querySelector('#ttUnitSplitModal [data-us-soldier]'); box.checked = true; box.dispatchEvent(new Event('change', { bubbles: true })); document.querySelector('#ttUnitSplitModal [data-us=\"split\"]').click(); })()");
}

try {
  await test("2. 390×844: «Делить» открывает окно, правила кнопки «Отделить», очередь и исполнение SPLIT_UNIT", async () => {
    const page = await openPage(390, 844);
    const { evalJs, send } = page;
    try {
      const soldiers = await evalJs("window.__MGRS_APP__.state.units.find((u) => u.id === 'zsu_2sq').soldiers.map((s) => s.id)");
      assert(soldiers.length >= 2, "в отделении есть бойцы: " + soldiers.length);
      await openUnitMenu(evalJs, "zsu_2sq");
      const labels = await evalJs("[...document.querySelectorAll('#radialMenuHost text')].map((t) => t.textContent.trim())");
      assert(labels.includes("Делить"), "пункт «Делить» есть: " + labels.join(", "));
      assert(!labels.includes("Слить"), "у обычного отряда нет «Слить»");
      await evalJs("(" + CLICK_RADIAL + ")('Делить')");
      await sleep(120);
      let modal = await evalJs(MODAL_JS);
      assert(modal.open, "окно деления открыто");
      assert.equal(modal.soldiers, soldiers.length, "список бойцов");
      assert.equal(modal.disabled, true, "без выбора «Отделить» недоступна");
      assert(modal.reason.includes("хотя бы одного"), "причина без выбора: " + modal.reason);
      assert(String(modal.blur).includes("blur"), "карточка с размытием: " + modal.blur);
      assert(modal.rect.left >= 0 && modal.rect.right <= 390 && modal.rect.top >= 0 && modal.rect.bottom <= 844, "окно в пределах 390×844: " + JSON.stringify(modal.rect));
      assert(!modal.text.includes("в разработке"), "нет пометки «в разработке»");

      const shot = await send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(SHOTS_DIR, "unit-split-390x844.png"), Buffer.from(shot.data, "base64"));

      await evalJs("[...document.querySelectorAll('#ttUnitSplitModal [data-us-soldier]')].forEach((el) => { el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); })");
      modal = await evalJs(MODAL_JS);
      assert.equal(modal.disabled, true, "если выбраны все, «Отделить» недоступна");
      assert(modal.reason.includes("остаться"), "причина: должен остаться боец: " + modal.reason);

      await evalJs("(() => {" +
        "const boxes = [...document.querySelectorAll('#ttUnitSplitModal [data-us-soldier]')];" +
        "boxes.forEach((el, i) => { el.checked = i === 0; el.dispatchEvent(new Event('change', { bubbles: true })); });" +
        "const share = document.querySelector('#ttUnitSplitModal [data-us=\"share\"]');" +
        "share.value = '25';" +
        "share.dispatchEvent(new Event('input', { bubbles: true }));" +
        "})()");
      modal = await evalJs(MODAL_JS);
      assert.equal(modal.disabled, false, "один из нескольких выбран — кнопка доступна: " + modal.reason);

      await evalJs("document.querySelector('#ttUnitSplitModal [data-us=\"split\"]').click()");
      await sleep(150);
      const queued = await evalJs("(() => { const s = window.__MGRS_APP__.state; return { orders: (s.orderQueue?.orders || []).filter((e) => e.status === 'queued').map((e) => e.order), hasDet: s.units.some((u) => u.id === 'zsu_2sq-d1'), parentLeft: s.units.find((u) => u.id === 'zsu_2sq').soldiers.length, modalOpen: !document.getElementById('ttUnitSplitModal').hidden, flash: document.getElementById('flash')?.textContent || '' }; })()");
      assert.equal(queued.modalOpen, false, "окно закрылось");
      assert.deepEqual(queued.orders.filter((o) => o && o.type === "SPLIT_UNIT"), [{ type: "SPLIT_UNIT", unitId: "zsu_2sq", soldierIds: [String(soldiers[0])], ammoShare: 0.25 }]);
      assert.equal(queued.hasDet, false, "до следующего хода группа не создана");
      assert.equal(queued.parentLeft, soldiers.length, "до следующего хода состав отряда прежний");
      assert.equal(queued.flash, "Приказ на деление принят — выполнится в следующем ходе");

      const report = await resolveUiTurn(evalJs);
      assert.deepEqual(report.refusals, []);
      const after = await evalJs("(() => { const s = window.__MGRS_APP__.state; const i = s.units.findIndex((u) => u.id === 'zsu_2sq'); const det = s.units[i + 1]; return { det: det ? { id: det.id, parentId: det.parentId, isDetachment: det.isDetachment, splitFromId: det.splitFromId, route: det.route ?? null, soldiers: det.soldiers.map((s) => String(s.id)), original: det.soldiers.map((s) => s.originalParentId) } : null, parentLeft: s.units[i].soldiers.length, mockFields: 'pendingUnitSplitOrders' in s || 'unitSplitSeq' in s }; })()");
      assert(after.det && after.det.id === "zsu_2sq-d1", "группа стоит сразу после родителя: " + JSON.stringify(after.det));
      assert.equal(after.det.parentId, "zsu_2sq");
      assert.equal(after.det.splitFromId, "zsu_2sq");
      assert.equal(after.det.isDetachment, true);
      assert(after.det.route === null || (Array.isArray(after.det.route) && after.det.route.length === 0), "у группы нет маршрута: " + JSON.stringify(after.det.route));
      assert.deepEqual(after.det.soldiers, [String(soldiers[0])]);
      assert.equal(after.det.original[0], "zsu_2sq", "originalParentId сохранён");
      assert.equal(after.parentLeft, soldiers.length - 1, "в отряде остались бойцы");
      assert.equal(after.mockFields, false, "временных полей макета нет");
      assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
    } finally { await page.close(); }
  });

  await test("3. Суффикс «-d1», дерево штаба и «Слить» в пределах и дальше порога", async () => {
    const page = await openPage(390, 844);
    const { evalJs } = page;
    try {
      await evalJs("(() => { const s = window.__MGRS_APP__.state; s.aiEnabled = false; })()");
      const initialIds = await evalJs("window.__MGRS_APP__.state.units.find((u) => u.id === 'zsu_1sq').soldiers.map((s) => String(s.id))");
      await queueSplitFromModal(evalJs, "zsu_1sq");
      await queueSplitFromModal(evalJs, "zsu_3sq");
      assert.equal(await evalJs("window.__MGRS_APP__.state.units.some((x) => x.isDetachment)"), false, "до хода групп нет");
      assert.deepEqual((await resolveUiTurn(evalJs)).refusals, []);
      assert.equal(await evalJs("['zsu_1sq-d1', 'zsu_3sq-d1'].every((id) => window.__MGRS_APP__.state.units.some((x) => x.id === id))"), true, "движок создал обе группы");

      const labels = await evalJs("(() => {" +
        "const canvas = document.getElementById('map');" +
        "const proto = CanvasRenderingContext2D.prototype;" +
        "const fillText = proto.fillText;" +
        "const texts = [];" +
        "try {" +
        "proto.fillText = function(text, ...rest) {" +
        "if (this.canvas === canvas) texts.push(String(text));" +
        "return fillText.call(this, text, ...rest);" +
        "};" +
        "window.__MGRS_APP__.renderAll();" +
        "if (window.__MGRS_APP__.mapLayer.render) window.__MGRS_APP__.mapLayer.render(window.__MGRS_APP__.state);" +
        "} finally { proto.fillText = fillText; }" +
        "return texts;" +
        "})()");
      assert(labels.some((t) => t.includes("-d1")), "подпись знака содержит -d1: " + labels.slice(0, 30).join(" | "));

      await evalJs("document.querySelector('[data-tt=\"cycleLabel\"]').click()");
      await sleep(120);
      const tree = await evalJs("[...document.querySelectorAll('#ttUnitCyclerList [data-cycler-pick]')].map((b) => ({ id: b.dataset.cyclerPick, depth: b.dataset.depth, parent: b.dataset.hqParent, text: b.textContent.replace(/\\s+/g, ' ').trim() }))");
      const parentIdx = tree.findIndex((r) => r.id === "zsu_1sq");
      const detIdx = tree.findIndex((r) => r.id === "zsu_1sq-d1");
      assert(parentIdx >= 0 && detIdx === parentIdx + 1, "группа стоит сразу под родителем: " + JSON.stringify(tree));
      assert.equal(tree[detIdx].depth, "1", "группа на уровень ниже");
      assert.equal(tree[detIdx].parent, "zsu_1sq");
      assert(tree[detIdx].text.includes("-d1"), "в дереве есть суффикс: " + tree[detIdx].text);
      await evalJs("document.querySelector('[data-tt=\"cycleLabel\"]').click()");

      await openUnitMenu(evalJs, "zsu_1sq-d1");
      let menu = await evalJs("(() => {" +
        "const node = document.querySelector('#radialMenuHost [data-radial-id=\"unit_merge\"]');" +
        "return {" +
        "labels: [...document.querySelectorAll('#radialMenuHost text')].map((t) => t.textContent.trim())," +
        "disabled: node ? node.getAttribute('aria-disabled') : null," +
        "title: node ? node.getAttribute('title') : null," +
        "};" +
        "})()");
      assert(menu.labels.includes("Слить"), "у группы есть «Слить»: " + menu.labels.join(", "));
      assert.equal(menu.disabled, "false", "рядом с родителем слияние доступно: " + JSON.stringify(menu));
      await evalJs("(" + CLICK_RADIAL + ")('Слить')");
      await sleep(120);
      const combinedIds = await evalJs("window.__MGRS_APP__.state.units.filter((u) => u.id === 'zsu_1sq' || u.id === 'zsu_1sq-d1').flatMap((u) => u.soldiers.map((s) => String(s.id))).sort()");
      const closeDistance = await evalJs("(async () => { const m = await import('/src/mgrs.js'); const s = window.__MGRS_APP__.state; return m.distanceMeters(s.units.find((u) => u.id === 'zsu_1sq-d1').position, s.units.find((u) => u.id === 'zsu_1sq').position); })()");
      assert(closeDistance <= 50, "расстояние для слияния: " + closeDistance);
      const queuedMerge = await evalJs("(() => { const app = window.__MGRS_APP__; return { orders: (app.state.orderQueue?.orders || []).filter((e) => e.status === 'queued' && e.order?.type === 'MERGE_UNIT').map((e) => e.order), still: app.state.units.some((u) => u.id === 'zsu_1sq-d1'), flash: document.getElementById('flash')?.textContent || '' }; })()");
      assert.equal(queuedMerge.still, true, "до следующего хода группа остаётся");
      assert.deepEqual(queuedMerge.orders, [{ type: "MERGE_UNIT", detachmentId: "zsu_1sq-d1", parentId: "zsu_1sq" }]);
      assert.equal(queuedMerge.flash, "Приказ на слияние принят — выполнится в следующем ходе");

      // Второе слияние ставится в очередь, пока группа рядом; до исполнения группа отходит.
      await openUnitMenu(evalJs, "zsu_3sq-d1");
      assert.equal(await evalJs("document.querySelector('#radialMenuHost [data-radial-id=\"unit_merge\"]')?.getAttribute('aria-disabled')"), "false", "слияние второй группы доступно");
      await evalJs("(" + CLICK_RADIAL + ")('Слить')");
      await sleep(80);
      await evalJs("(() => { const app = window.__MGRS_APP__; const det = app.state.units.find((u) => u.id === 'zsu_3sq-d1'); det.position = { lat: det.position.lat + 0.002, lon: det.position.lon }; })()");

      const turn = await resolveUiTurn(evalJs);
      const result = await evalJs("(() => { const s = window.__MGRS_APP__.state; return { near: s.units.some((u) => u.id === 'zsu_1sq-d1'), far: s.units.some((u) => u.id === 'zsu_3sq-d1'), parentCount: s.units.find((u) => u.id === 'zsu_1sq').soldiers.length, originalMarked: s.units.find((u) => u.id === 'zsu_1sq').soldiers.filter((x) => x.originalParentId === 'zsu_1sq').length }; })()");
      assert.equal(result.near, false, "группа в пределах 50 м слита на следующем ходе");
      assert.equal(result.originalMarked, 1, "боец группы вернулся в родительский отряд");
      const returned = await evalJs("(() => { const s = window.__MGRS_APP__.state; return s.units.filter((u) => u.side === 'zsu').flatMap((u) => u.soldiers.map((x) => String(x.id))); })()");
      assert.equal(new Set(returned).size, returned.length, "после слияния бойцы не повторяются");
      const parentIds = await evalJs("window.__MGRS_APP__.state.units.find((u) => u.id === 'zsu_1sq').soldiers.map((s) => String(s.id)).sort()");
      assert.deepEqual(parentIds, combinedIds, "родитель получил всех бойцов обеих частей");
      assert.equal(result.far, true, "дальняя группа не слита");
      assert.equal(turn.refusals.length, 1, "отказ движка: " + JSON.stringify(turn.refusals));
      assert.equal(turn.refusals[0].orderType, "MERGE_UNIT");
      assert.equal(turn.refusals[0].unitId, "zsu_3sq-d1");
      assert.equal(turn.refusals[0].code, "merge_too_far");
      assert(turn.refusals[0].reasonRu.length > 0);
      assert(turn.flash.includes(turn.refusals[0].reasonRu), "отказ показан всплывающим сообщением: " + JSON.stringify(turn));
      assert.equal(turn.flashVisible, true, "всплывающее сообщение видно");

      await openUnitMenu(evalJs, "zsu_3sq-d1");
      menu = await evalJs("(() => { const node = document.querySelector('#radialMenuHost [data-radial-id=\"unit_merge\"]'); return { disabled: node ? node.getAttribute('aria-disabled') : null, title: node ? node.getAttribute('title') : null }; })()");
      assert.equal(menu.disabled, "true", "дальше порога «Слить» недоступно: " + JSON.stringify(menu));
      assert(menu.title && menu.title.includes("Слишком далеко для слияния"), "причина на пункте: " + menu.title);
      await evalJs("(" + CLICK_RADIAL + ")('Слить')");
      await sleep(80);
      const far = await evalJs("(() => ({ flash: document.getElementById('flash')?.textContent || '', still: window.__MGRS_APP__.state.units.some((u) => u.id === 'zsu_3sq-d1'), orders: window.__MGRS_APP__.unitSplit.orders().filter((o) => o.type === 'MERGE_UNIT' && o.detachmentId === 'zsu_3sq-d1') }))()");
      assert.equal(far.still, true, "дальняя группа не слита");
      assert.equal(far.orders.length, 0, "приказ слияния не отправлен");
      assert(far.flash.includes("Слишком далеко для слияния"), "причина показана: " + far.flash);
      assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
    } finally { await page.close(); }
  });
} finally {
  server.close();
}

console.log("\nunit_split_ui: " + passed + " passed, " + failed + " failed");
if (failed) process.exit(1);
