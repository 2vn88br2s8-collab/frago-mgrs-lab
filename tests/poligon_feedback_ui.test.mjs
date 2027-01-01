// tests/poligon_feedback_ui.test.mjs — правки по отзыву с телефона: нижние листы с ручкой,
// погода и статус местности во вкладке ISTAR, перерисовка ВОП/РОП после смены шаблона, ЗВРез в «Резерве».
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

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

await test("1. Статика: без запрещённого вызова случайности в новых и изменённых файлах", () => {
  const rnd = ["Math", "random("].join(".");
  for (const f of ["ui/bottom_sheet.js", "ui/bottom_sheet.css", "ui/deployment_ui.js", "ui/contact_axis_ui.js", "ui/mgrs_app.js", "ui/battle_terrain_ui.js", "ui/battle_terrain_ui.css", "tests/poligon_feedback_ui.test.mjs"]) {
    const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert(!txt.includes(rnd), f);
  }
  const layer = fs.readFileSync(path.join(ROOT, "ui/mgrs_map_layer.js"), "utf8");
  assert(layer.length > 0);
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

const chrome = spawn("google-chrome", ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--remote-debugging-port=0", "--window-size=390,844", "--user-data-dir=/tmp/chrome-poligon-feedback-" + process.pid, "about:blank"], { stdio: ["ignore", "pipe", "pipe"] });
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
async function touchDrag(sel, dy) {
  const box = await evalJs("(() => { const e = document.querySelector(" + JSON.stringify(sel) + "); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()");
  assert(box, "нет элемента " + sel);
  await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x, y: box.y }] });
  for (let i = 1; i <= 6; i++) { await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: box.x, y: box.y + (dy * i) / 6 }] }); await sleep(20); }
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(450);
}
const depState = () => evalJs("(() => { const p = document.getElementById('ttDeploymentPanel'); const b = document.getElementById('ttDeploymentBar'); return { snap: p.dataset.sheetSnap, hidden: p.hidden, barHidden: b.hidden, h: Math.round(p.getBoundingClientRect().height), collapsed: window.__MGRS_APP__.deployment.isCollapsed() }; })()");
const zonesJson = () => evalJs("JSON.stringify((window.__MGRS_APP__.mapLayer.getPoligonObjectiveOverlay() || {}).strongpoints || [])");

await send("Page.enable");
await send("Runtime.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 2 });
await send("Page.navigate", { url: baseUrl });
for (let i = 0; i < 60; i++) { await sleep(150); if (await evalJs("Boolean(window.__MGRS_APP__)")) break; }
await sleep(300);

await evalJs("window.__MGRS_APP__.poligon.open()");
await sleep(400);
await evalJs("document.querySelector('#ttPoligonModal [data-pg=\"start\"]')?.click()");
for (let i = 0; i < 60; i++) {
  await sleep(200);
  if (await evalJs("Boolean(window.__MGRS_APP__.contactAxis?.isActive?.())")) await evalJs("document.querySelector('[data-axis=default]')?.click()");
  if (await evalJs("Boolean(window.__MGRS_APP__.deployment?.isActive())")) break;
}
await sleep(800);

await test("2. «Развёртывание»: тонкая ручка вместо крупных кнопок, прежние data-dep сохранены", async () => {
  const info = await evalJs("(() => { const c = document.querySelector('[data-dep=collapse]'); const e = document.querySelector('[data-dep=expand]'); return { cTag: c.tagName, cText: c.textContent.trim(), cHandle: c.classList.contains('bs-handle'), eHandle: e.classList.contains('bs-handle'), eText: e.textContent.trim(), touch: getComputedStyle(c).touchAction, bar: !!document.getElementById('ttDeploymentBar') }; })()");
  assert.equal(info.cHandle, true, JSON.stringify(info));
  assert.equal(info.eHandle, true, JSON.stringify(info));
  assert.equal(info.cText, "", "ручка без надписи «Свернуть»");
  assert.equal(info.eText, "", "ручка без надписи «Развернуть»");
  assert.equal(info.touch, "none");
  const s = await depState();
  assert.equal(s.snap, "half", JSON.stringify(s));
  await shot("feedback-sheet-390x844.png");
});

await test("3. Перетаскивание касанием: половина → полностью → половина → свёрнуто → половина", async () => {
  await touchDrag("#ttDeploymentPanel [data-dep=collapse]", -260);
  let s = await depState();
  assert.equal(s.snap, "full", "вверх: " + JSON.stringify(s));
  assert(s.h > 600, "полная высота: " + JSON.stringify(s));
  await touchDrag("#ttDeploymentPanel [data-dep=collapse]", 220);
  s = await depState();
  assert.equal(s.snap, "half", "вниз: " + JSON.stringify(s));
  await touchDrag("#ttDeploymentPanel [data-dep=collapse]", 300);
  s = await depState();
  assert(s.snap === "collapsed" && s.collapsed && s.hidden && !s.barHidden, "свёрнуто: " + JSON.stringify(s));
  await touchDrag("#ttDeploymentBar [data-dep=expand]", -140);
  s = await depState();
  assert(s.snap === "half" && !s.collapsed && !s.hidden, "из свёрнутого вверх: " + JSON.stringify(s));
});

await test("4. Касание ручки по-прежнему сворачивает и разворачивает (совместимость с data-dep)", async () => {
  await evalJs("document.querySelector('[data-dep=collapse]').click()");
  let s = await depState();
  assert(s.collapsed && s.hidden && !s.barHidden, "collapse: " + JSON.stringify(s));
  await evalJs("document.querySelector('[data-dep=expand]').click()");
  s = await depState();
  assert(!s.collapsed && !s.hidden && s.barHidden, "expand: " + JSON.stringify(s));
});

await test("5. ВОП/РОП перерисовываются после смены шаблона взвода на «1 эшелон (в линию)»", async () => {
  const before = await zonesJson();
  assert(JSON.parse(before).length > 0, "контуры есть до смены");
  await evalJs("[...document.querySelectorAll('[data-dep-level=platoon]')].find(b => b.dataset.depTemplate === 'line').click()");
  await sleep(500);
  const after = await zonesJson();
  assert.notEqual(after, before, "полигоны ВОП/РОП изменились");
  const tpl = await evalJs("window.__MGRS_APP__.deployment.getView().templates.platoon");
  assert.equal(tpl, "line");
  await evalJs("document.querySelector('[data-dep=collapse]').click()");
  await sleep(400);
  await shot("feedback-zones-line-390x844.png");
  await evalJs("document.querySelector('[data-dep=expand]').click()");
  await sleep(300);
});

await test("6. ВОП/РОП перерисовываются и после смены шаблона роты и батальона", async () => {
  for (const level of ["company", "battalion"]) {
    const before = await zonesJson();
    const cur = await evalJs("window.__MGRS_APP__.deployment.getView().templates." + level);
    const next = cur === "line" ? "two_echelons" : "line";
    await evalJs("window.__MGRS_APP__.deployment.setTemplate(" + JSON.stringify(level) + ", " + JSON.stringify(next) + ")");
    await sleep(400);
    const after = await zonesJson();
    assert.notEqual(after, before, level + ": полигоны изменились");
  }
});

for (let i = 0; i < 80; i++) { await sleep(500); if (!(await evalJs("document.querySelector('[data-dep=start]')?.disabled"))) break; }
await sleep(300);
await test("6a. Статус местности на развёртывании находится в ISTAR, подробности раскрываются там же", async () => {
  for (let i = 0; i < 40; i++) {
    if (await evalJs("document.getElementById('ttBattleTerrainStatus').classList.contains('bt-status-collapsed')")) break;
    await sleep(250);
  }
  const closed = await evalJs("(() => { const s = document.getElementById('ttBattleTerrainStatus'); const b = document.getElementById('ttBattleTerrainLoading'); return { hidden: s.hidden, inIstar: !!s.closest('[data-hq-page=istar], [data-mci-pane=istar]'), height: s.getBoundingClientRect().height, spinnerVisible: !!b && !b.hidden && b.getBoundingClientRect().height > 0 }; })()");
  assert(!closed.hidden && closed.inIstar && closed.height === 0 && !closed.spinnerVisible, JSON.stringify(closed));
  await evalJs("document.getElementById('ttHqEdgeTab').click()");
  await sleep(500);
  await evalJs("document.querySelector('[data-hq-tab=istar]').click()");
  await sleep(700);
  const compact = await evalJs("(() => { const s = document.getElementById('ttBattleTerrainStatus'); const r = s.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return { inIstar: !!s.closest('[data-hq-page=istar]'), collapsed: s.classList.contains('bt-status-collapsed'), height: r.height, hit: !!hit && s.contains(hit) }; })()");
  assert(compact.inIstar && compact.collapsed && compact.height > 0 && compact.hit, JSON.stringify(compact));
  const expanded = await evalJs("(() => { const s = document.getElementById('ttBattleTerrainStatus'); s.querySelector('[data-bt=toggle]').click(); const n = s.querySelector('[data-bt=note]'); return { expanded: s.querySelector('[data-bt=toggle]').getAttribute('aria-expanded'), rows: [...s.querySelectorAll('.bt-status-row')].filter(x => x.getBoundingClientRect().height > 0).length, noteOk: n.hidden || n.getBoundingClientRect().height > 0 }; })()");
  assert(expanded.expanded === "true" && expanded.rows > 0 && expanded.noteOk, JSON.stringify(expanded));
  await evalJs("document.querySelector('#ttBattleTerrainStatus [data-bt=toggle]').click()");
  await evalJs("document.querySelector('.tp-modal [data-tp=modalClose]').click()");
  await sleep(400);
});

await evalJs("document.querySelector('[data-dep=start]')?.click()");
await sleep(2500);

await test("7. Погода не плавает над картой, а показана строкой во вкладке ISTAR; подробности по касанию", async () => {
  assert.equal(await evalJs("window.__MGRS_APP__.deployment.isActive()"), false, "бой начат");
  const w = await evalJs("(() => { const w = document.getElementById('ttBattleWeatherHud'); if (!w) return null; const host = w.closest('[data-ux=istarWeather]'); return { inIstar: !!host, inHqIstar: !!w.closest('[data-hq-page=istar], [data-mci-pane=istar]'), position: getComputedStyle(w).position, text: w.textContent, short: w.querySelector('.bw-istar-text')?.getAttribute('data-short') || '', open: w.getAttribute('aria-expanded') }; })()");
  assert(w && w.inIstar && w.inHqIstar, JSON.stringify(w));
  assert.notEqual(w.position, "fixed");
  assert(w.text.length > 0 && w.short.length > 0, JSON.stringify(w));
  assert(w.text.includes(w.short.split(" · ")[0]), "краткий текст — часть полной строки");
  await evalJs("document.getElementById('ttHqEdgeTab')?.click()");
  await sleep(600);
  await evalJs("document.querySelector('[data-hq-tab=istar]')?.click()");
  await sleep(700);
  const vis = await evalJs("(() => { const w = document.getElementById('ttBattleWeatherHud'); const r = w.getBoundingClientRect(); return { w: r.width, h: r.height }; })()");
  assert(vis.w > 0 && vis.h > 0, "строка видна в открытой вкладке ISTAR: " + JSON.stringify(vis));
  await evalJs("document.getElementById('ttBattleWeatherHud').click()");
  await sleep(200);
  assert.equal(await evalJs("document.getElementById('ttBattleWeatherHud').getAttribute('aria-expanded')"), "true", "подробности раскрыты");
  await shot("feedback-istar-weather-390x844.png");
});

await test("8. Статус «Местность и погода» находится во вкладке ISTAR; предупреждения восстановления доступны", async () => {
  const s = await evalJs("(() => { const s = document.getElementById('ttBattleTerrainStatus'); const b = s.querySelector('[data-bt=toggle]'); return { inIstar: !!s.closest('[data-hq-page=istar] [data-ux=istarWeather]'), position: getComputedStyle(s).position, note: !!s.querySelector('[data-bt=note]'), toggle: !!b }; })()");
  assert(s.inIstar && s.position === "static" && s.note && s.toggle, JSON.stringify(s));
  const floating = await evalJs("[...document.querySelectorAll('.bw-hud, .bt-status')].filter(e => ['fixed', 'absolute'].includes(getComputedStyle(e).position) && !e.hidden).length");
  assert.equal(floating, 0, "плавающих строк погоды и статуса нет");
});

await test("9. Лист «Заявка ОВгП»: ручка и точки привязки касанием", async () => {
  await evalJs("document.querySelector('.tp-modal [data-tp=modalClose], .tp-modal .tp-close')?.click()");
  const opened = await evalJs("(() => { const app = window.__MGRS_APP__; const u = app.state.units.find(x => x.side === (app.state.playerSide || 'zsu')); app.openFireMissionSheet(u.id, { lat: u.position.lat + 0.004, lon: u.position.lon + 0.004 }, { ammoType: 'he' }); const s = document.querySelector('#ttFireMissionSheet .fm-sheet'); return { hidden: document.getElementById('ttFireMissionSheet').hidden, snap: s.dataset.sheetSnap, handle: !!s.querySelector('[data-fm-sheet-handle].bs-handle') }; })()");
  assert(opened.handle && !opened.hidden, JSON.stringify(opened));
  const h0 = await evalJs("Math.round(document.querySelector('#ttFireMissionSheet .fm-sheet').getBoundingClientRect().height)");
  await touchDrag("#ttFireMissionSheet [data-fm-sheet-handle]", -300);
  const up = await evalJs("(() => { const s = document.querySelector('#ttFireMissionSheet .fm-sheet'); return { snap: s.dataset.sheetSnap, h: Math.round(s.getBoundingClientRect().height) }; })()");
  assert.equal(up.snap, "full", JSON.stringify({ h0, up }));
  assert(up.h > h0, "лист стал выше");
  await touchDrag("#ttFireMissionSheet [data-fm-sheet-handle]", 300);
  assert.equal(await evalJs("document.querySelector('#ttFireMissionSheet .fm-sheet').dataset.sheetSnap"), "half");
  await evalJs("window.__MGRS_APP__.closeFireMissionSheet()");
});

await test("10. ЗВРез: создание с предупреждением, состав в списке", async () => {
  await evalJs("document.getElementById('ttHqEdgeTab')?.click()");
  await sleep(500);
  await evalJs("document.querySelector('[data-hq-tab=reserve]')?.click()");
  await sleep(600);
  assert(await evalJs("!!document.querySelector('[data-ux=reserveGroups] [data-rg=create-open]')"), "кнопка «Создать ЗВРез»");
  assert.equal(await evalJs("document.querySelector('[data-ux=reserveGroups] [data-rg=create-open]').textContent.trim()"), "Создать ЗВРез");
  await evalJs("document.querySelector('[data-rg=create-open]').click()");
  await sleep(300);
  const n = await evalJs("document.querySelectorAll('[data-rg-pick]').length");
  assert(n > 0, "есть отделения для выбора");
  globalThis.__pick = await evalJs("document.querySelector('[data-rg-pick]').dataset.rgPick");
  await evalJs("(() => { const c = document.querySelector('[data-rg-pick]'); c.checked = true; c.dispatchEvent(new Event('change')); })()");
  await evalJs("document.querySelector('[data-rg=create-submit]').click()");
  await sleep(400);
  const res = await evalJs("(() => { const card = document.querySelector('[data-rg-group]'); return card ? { id: card.dataset.rgGroup, text: card.innerText, warn: !!card.querySelector('.rg-warning'), members: card.querySelectorAll('[data-rg-member]').length, disband: card.querySelector('[data-rg-disband]')?.textContent.trim() } : null; })()");
  assert(res, "группа в списке");
  assert(res.warn, "предупреждение API показано: " + res.text);
  assert(/меньше усиленного взвода/.test(res.text), res.text);
  assert(res.members >= 1, "состав показан");
  assert.equal(res.disband, "Расформировать");
  await shot("feedback-reserve-390x844.png");
});

await test("11. ЗВРез принимает приказ на движение (член группы управляем)", async () => {
  const id = globalThis.__pick;
  const r = await evalJs("(() => { const app = window.__MGRS_APP__; const u = app.state.units.find(x => x.id === " + JSON.stringify(id) + "); app.selectUnit(u.id); const t = { lat: u.position.lat + 0.0015, lon: u.position.lon + 0.001 }; const res = app.setUnitRoute(u.id, [t]); return { assigned: u.reserveAssignment || null, ok: !!(res && res.ok !== false), route: !!u.route, res }; })()");
  assert(r.assigned, "отделение выделено в группу: " + JSON.stringify(r));
  assert(r.route, "маршрут задан: " + JSON.stringify(r));
});

await test("12. «Расформировать» возвращает членов к исходным родителям", async () => {
  const id = globalThis.__pick;
  const before = await evalJs("(() => { const u = window.__MGRS_APP__.state.units.find(x => x.id === " + JSON.stringify(id) + "); return { parent: u.parentNodeId ?? null, assigned: u.reserveAssignment ?? null }; })()");
  await evalJs("document.querySelector('[data-rg-disband]').click()");
  await sleep(400);
  const after = await evalJs("(() => { const u = window.__MGRS_APP__.state.units.find(x => x.id === " + JSON.stringify(id) + "); return { parent: u.parentNodeId ?? null, assigned: u.reserveAssignment ?? null, groups: document.querySelectorAll('[data-rg-group]').length }; })()");
  assert.equal(after.assigned, null, JSON.stringify(after));
  assert.equal(after.parent, before.parent, "родитель сохранён");
  assert.equal(after.groups, 0, "группа убрана из списка");
});

await test("13. Без ошибок страницы", () => {
  assert.equal(pageErrors.length, 0, pageErrors.join(" | "));
});

console.log("\n[poligon_feedback_ui] Итого: " + passed + "/" + (passed + failed) + " пройдено, " + failed + " провалено");
ws.close();
chrome.kill();
server.close();
process.exit(failed ? 1 : 0);
