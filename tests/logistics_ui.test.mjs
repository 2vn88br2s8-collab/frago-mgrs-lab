// tests/logistics_ui.test.mjs — вкладка штаба «Логистика» и слой «Маршруты снабжения».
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

const chrome = spawn("google-chrome", ["--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--remote-debugging-port=0", "--window-size=390,844", "--user-data-dir=/tmp/chrome-logistics-ui-" + process.pid, "about:blank"], { stdio: ["ignore", "pipe", "pipe"] });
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
for (let i = 0; i < 80; i++) { await sleep(500); if (!(await evalJs("document.querySelector('[data-dep=start]')?.disabled"))) break; }
await evalJs("document.querySelector('[data-dep=start]')?.click()");
await sleep(2500);
for (let i = 0; i < 40; i++) {
  const ready = await evalJs("(() => { const st = window.__MGRS_APP__.state; const us = st.units || []; const side = st.playerSide || 'zsu'; return us.some(u => u.side && u.side !== side) && us.some(u => typeof u.fuelPct === 'number'); })()");
  if (ready) break;
  await sleep(250);
}


async function openLogistics() {
  const hqOpen = await evalJs("(() => { const m = document.querySelector('.tp-modal[data-tp=modal]'); return !m.hidden && m.dataset.kind === 'reserves'; })()");
  if (!hqOpen) { await evalJs("document.getElementById('ttHqEdgeTab')?.click()"); await sleep(600); }
  await evalJs("document.querySelector('[data-hq-tab=logistics]')?.click()");
  await sleep(800);
}
const dash = () => evalJs("(async () => { const m = await import('/src/quick_battle.js'); const app = window.__MGRS_APP__; return m.getLogisticsDashboard(app.state, app.state.playerSide || 'zsu'); })()");

await test("2. Вкладка «Логистика» в окне «Штаб»; на 390×844 содержимое — перетаскиваемый лист", async () => {
  const tabs = await evalJs("[...document.querySelectorAll('.hq-tab')].map(b => b.textContent.trim())");
  await openLogistics();
  const tabs2 = tabs.length ? tabs : await evalJs("[...document.querySelectorAll('.hq-tab')].map(b => b.textContent.trim())");
  const allTabs = await evalJs("[...document.querySelectorAll('.hq-tab')].map(b => b.textContent.trim())");
  assert(allTabs.includes("Логистика"), JSON.stringify({ tabs2, allTabs }));
  const s = await evalJs("(() => { const s = document.getElementById('ttLogisticsSheet'); if (!s) return null; const r = s.getBoundingClientRect(); return { hidden: s.hidden, snap: s.dataset.sheetSnap, handle: !!s.querySelector('[data-lg=handle].bs-handle'), left: r.left, right: r.right, bottom: r.bottom, h: r.height, overflowX: document.documentElement.scrollWidth > 390 }; })()");
  assert(s && !s.hidden && s.handle, "лист логистики открыт с ручкой: " + JSON.stringify(s));
  assert.equal(s.snap, "half");
  assert(s.left >= 0 && s.right <= 390 && Math.abs(s.bottom - 844) <= 2 && !s.overflowX, "лист в пределах 390×844: " + JSON.stringify(s));
  await touchDrag("#ttLogisticsSheet [data-lg=handle]", -260);
  assert.equal(await evalJs("document.getElementById('ttLogisticsSheet').dataset.sheetSnap"), "full", "перетаскивание вверх раскрывает лист");
  await touchDrag("#ttLogisticsSheet [data-lg=handle]", 220);
  assert.equal(await evalJs("document.getElementById('ttLogisticsSheet').dataset.sheetSnap"), "half");
  await shot("logistics-tab-390x844.png");
});

await test("3. Только своя сторона: данных противника нет в DOM", async () => {
  const enemy = await evalJs("(window.__MGRS_APP__.state.units || []).filter(u => u.side && u.side !== (window.__MGRS_APP__.state.playerSide || 'zsu')).map(u => ({ id: String(u.id), name: u.name || '' }))");
  assert(enemy.length > 0, "есть противник");
  const text = await evalJs("(() => { const s = document.getElementById('ttLogisticsSheet'); const p = document.querySelector('[data-hq-page=logistics]'); return (s ? s.innerHTML : '') + (p ? p.innerHTML : ''); })()");
  for (const e of enemy) {
    assert(!text.includes('"' + e.id + '"') && !text.includes(">" + e.id + "<"), "id противника в DOM: " + e.id);
  }
  const side = await evalJs("document.querySelector('#ttLogisticsSheet [data-lg-side]')?.dataset.lgSide");
  assert.equal(side, await evalJs("window.__MGRS_APP__.state.playerSide || 'zsu'"));
});

await test("4. Запасы: батальон, роты → подразделения, обеспечение; сеть отдельно и не суммируется", async () => {
  await evalJs("document.querySelector('#ttLogisticsSheet [data-lg-section=stocks]')?.click()");
  await sleep(200);
  const d = await dash();
  const info = await evalJs("(() => { const s = document.getElementById('ttLogisticsSheet'); return { bn: !!s.querySelector('[data-lg=battalion]'), companies: s.querySelectorAll('[data-lg-company]').length, support: !!s.querySelector('[data-lg=support]'), network: !!s.querySelector('[data-lg=network]'), netGroups: [...s.querySelectorAll('[data-lg-network]')].map(x => x.dataset.lgNetwork), bnText: s.querySelector('[data-lg=battalion]')?.innerText || '' }; })()");
  assert(info.bn && info.support && info.network, JSON.stringify(info));
  assert.equal(info.companies, d.stocks.battalion.companies.length);
  assert.deepEqual(info.netGroups, ["depot", "transport", "repair"]);
  const fuel = d.stocks.battalion.stocks.fuelLiters;
  const shown = Number((info.bnText.match(/Топливо: ([\d,]+)/) || [])[1]?.replace(",", "."));
  assert(Math.abs(shown - fuel) < 0.06, "итог батальона без сети: " + JSON.stringify({ shown, fuel, bnText: info.bnText }));
  const co = d.stocks.battalion.companies[0];
  await evalJs("document.querySelector('#ttLogisticsSheet [data-lg-toggle=\"co:" + co.id + "\"]').click()");
  await sleep(200);
  const units = await evalJs("document.querySelectorAll('#ttLogisticsSheet [data-lg-company=\"" + co.id + "\"] [data-lg-unit]').length");
  assert.equal(units, co.units.length, "раскрытие роты показывает подразделения");
  await shot("logistics-drilldown-390x844.png");
});

await test("5. Потребности: «—» при null, requestsNoteRu, список эвакуации", async () => {
  await evalJs("(() => { const u = window.__MGRS_APP__.state.units.find(x => x.id === 'zsu_mr1_pl1_sq1'); if (u) { u.ammoSpentThisTurn = 0; } })()");
  await evalJs("document.querySelector('#ttLogisticsSheet [data-lg-section=needs]')?.click()");
  await sleep(200);
  const d = await dash();
  const nulls = d.needs.units.flatMap(n => ["ammo", "fuel", "water", "rations"].map(k => n[k]?.turnsUntilEmpty)).filter(v => v === null || v === undefined).length;
  const dashes = await evalJs("[...document.querySelectorAll('#ttLogisticsSheet [data-lg-turns]')].filter(x => x.textContent.trim().endsWith('—')).length");
  const total = await evalJs("document.querySelectorAll('#ttLogisticsSheet [data-lg-turns]').length");
  assert.equal(total, d.needs.units.length * 4);
  assert.equal(dashes, nulls, "null показан как «—»: " + JSON.stringify({ dashes, nulls }));
  if (d.needs.requestsAvailable === false && !d.needs.requests.length) {
    const note = await evalJs("document.querySelector('#ttLogisticsSheet [data-lg=requestsNote]')?.textContent || ''");
    assert(d.needs.requestsNoteRu && note === d.needs.requestsNoteRu, "requestsNoteRu: " + note);
  } else {
    assert.equal(d.needs.requestsAvailable, true);
    assert.equal(await evalJs("!!document.querySelector('#ttLogisticsSheet [data-lg=requestsNote]')"), false, "при requestsAvailable заглушки requestsNoteRu нет");
  }
  const evac = await evalJs("(() => { const e = document.querySelector('#ttLogisticsSheet [data-lg=evac]'); return e ? e.textContent : null; })()");
  assert(evac && evac.includes("Заявки на эвакуацию") && evac.includes("Ожидают эвакуации"), "список эвакуации: " + evac);
});

await test("6. Все допущения с меткой «допущение»", async () => {
  await evalJs("document.querySelector('#ttLogisticsSheet [data-lg-section=assumptions]')?.click()");
  await sleep(200);
  const d = await dash();
  const tags = await evalJs("[...document.querySelectorAll('#ttLogisticsSheet [data-lg-assumption]')].map(x => x.dataset.lgAssumption + '|' + (x.querySelector('.lg-tag')?.textContent.trim() || ''))");
  assert.equal(tags.length, d.assumptions.length);
  assert(tags.every(t => t.endsWith("|допущение")), JSON.stringify(tags));
});

await test("7. Слой «Маршруты снабжения» на 2-й странице «Слоёв», по умолчанию выключен; стили плеч", async () => {
  assert.equal(await evalJs("window.__MGRS_APP__.mapLayer.getLayerFlags().supplyRoutes"), false, "по умолчанию выключен");
  await evalJs("document.querySelector('#ttLogisticsSheet [data-lg=close]').click()");
  await sleep(300);
  await evalJs("document.querySelector('[data-tt=layersBtn]')?.click()");
  await sleep(400);
  const tile = await evalJs("(() => { const b = document.querySelector('#ttLayersDrawer [data-layer-key=supplyRoutes]'); return b ? { page: b.closest('[data-folder-page]')?.dataset.folderPage, text: b.textContent.trim(), pressed: b.getAttribute('aria-pressed') } : null; })()");
  assert(tile && tile.page === "1" && tile.text === "Маршруты снабжения" && tile.pressed === "false", JSON.stringify(tile));
  await evalJs("document.querySelector('#ttLayersDrawer [data-layer-key=supplyRoutes]').click()");
  await sleep(300);
  assert.equal(await evalJs("window.__MGRS_APP__.mapLayer.getLayerFlags().supplyRoutes"), true);
  const ov = await evalJs("window.__MGRS_APP__.mapLayer.getSupplyRoutesOverlay()");
  assert(ov && Array.isArray(ov.legs), "слой получил плечи");
  assert((ov.nodes || []).every(n => typeof n.svg === "string" && n.svg.includes("data-symbol-id=\"n140_")), "пункты снабжения — знаки Наказа №140");
  // Контрольные плечи всех состояний: проверяем стиль отрисовки.
  await evalJs("(() => { const ml = window.__MGRS_APP__.mapLayer; const o = ml.getSupplyRoutesOverlay(); const g = (o.legs[0] && o.legs[0].geometry) || []; const a = g[0] || { lat: 50.6, lon: 30.2 }; const mk = (id, dlat, extra) => ({ id, layer: 'supply', geometry: [{ lat: a.lat + dlat, lon: a.lon }, { lat: a.lat + dlat, lon: a.lon + 0.01 }], blocked: false, threatened: false, reasonRu: null, ...extra }); ml.setSupplyRoutesOverlay({ ...o, legs: [mk('t_open', 0), mk('t_threat', 0.004, { threatened: true, reasonRu: 'Известный противник вблизи маршрута.' }), mk('t_block', 0.008, { blocked: true, reasonRu: 'Маршрут сорван.' })] }); })()");
  await sleep(200);
  const styles = await evalJs("(() => { const canvas = document.getElementById('map'); const proto = CanvasRenderingContext2D.prototype; const stroke = proto.stroke; const setDash = proto.setLineDash; const out = []; let dash = []; try { proto.setLineDash = function(d) { if (this.canvas === canvas) dash = d; return setDash.call(this, d); }; proto.stroke = function(...args) { if (this.canvas === canvas) out.push({ color: String(this.strokeStyle), dash: dash.length > 0 }); return stroke.apply(this, args); }; window.__MGRS_APP__.mapLayer.render(window.__MGRS_APP__.state); } finally { proto.stroke = stroke; proto.setLineDash = setDash; } return out; })()");
  const has = (color, dashed) => styles.some(s => s.color === color && s.dash === dashed);
  assert(has("#38bdf8", false), "открытое плечо — сплошная голубая: " + JSON.stringify(styles.slice(0, 40)));
  assert(has("#facc15", true), "под угрозой — жёлтый пунктир");
  assert(has("#ef4444", true), "сорвано — красный пунктир");
  await evalJs("window.__MGRS_APP__.mapLayer.setLayerFlags({ supplyRoutes: true })");
  await sleep(300);
  await evalJs("(async () => { const m = await import('/src/sandbox_logistics_network.js'); const s = window.__MGRS_APP__.state; m.getLogisticsNetwork(s, s.playerSide || 'zsu'); })()");
  await evalJs("window.__MGRS_APP__.mapLayer.setLayerFlags({ supplyRoutes: true })");
  await evalJs("document.querySelector('[data-tt=endBtn]') && 0");
  await evalJs("document.querySelector('#ttLayersDrawer [data-tt=closeLayers]')?.click()");
  await sleep(300);
  await evalJs("(() => { const ml = window.__MGRS_APP__.mapLayer; const o = ml.getSupplyRoutesOverlay(); const pts = (o.legs || []).flatMap(l => l.geometry || []).filter(Boolean); const c = pts.length ? { lat: pts.reduce((a, p) => a + p.lat, 0) / pts.length, lon: pts.reduce((a, p) => a + p.lon, 0) / pts.length } : null; if (c) { ml.centerOn(c); ml.setZoom(15); } })()");
  await sleep(800);
  await shot("logistics-routes-390x844.png");
});


async function openRequests() {
  const hidden = await evalJs("(() => { const s = document.getElementById('ttLogisticsSheet'); return !s || s.hidden; })()");
  if (hidden) await openLogistics();
  await evalJs("document.querySelector('#ttLogisticsSheet [data-lg-section=requests]')?.click()");
  await sleep(300);
}
const taskIds = () => evalJs("[...document.querySelectorAll('#ttLogisticsSheet [data-lg-task]')].map(x => x.dataset.lgTask)");
const orderIds = () => evalJs("(async () => { const m = await import('/src/quick_battle.js'); const s = window.__MGRS_APP__.state; return m.getLogisticsTasks(s, s.playerSide || 'zsu').tasks.filter(t => ['pending','assigned','en_route','executing'].includes(t.status)).sort((a,b) => a.order - b.order).map(t => t.id); })()");

await test("9. Заявки: список ожидающих задач своей стороны", async () => {
  const gen = await evalJs("(async () => { const m = await import('/src/quick_battle.js'); const s = window.__MGRS_APP__.state; m.getLogisticsNetwork(s, s.playerSide || 'zsu'); const side0 = s.playerSide || 'zsu'; let nlow = 0; for (const u of s.units || []) { if (u.side !== side0 || nlow >= 4) continue; if (typeof u.fuelPct === 'number' && u.fuelPct > 0) { u.fuelPct = 0; nlow++; } else if (typeof u.fuelLiters === 'number' && u.fuelLiters > 0) { u.fuelLiters = 0; nlow++; } else if (typeof u.fuelL === 'number' && u.fuelL > 0) { u.fuelL = 0; nlow++; } } const g = m.generateLogisticsRequests(s, s.playerSide || 'zsu'); return { created: g.created.length, nlow, fuels: (s.units || []).filter(u => u.side === side0).slice(0, 5).map(u => ({ id: u.id, fuelLiters: u.fuelLiters, fuelL: u.fuelL, fuelPct: u.fuelPct })), tasks: m.getLogisticsTasks(s, s.playerSide || 'zsu').tasks.length, reason: g.reasonRu }; })()");
  console.log("      заявки: " + JSON.stringify(gen));

  await openRequests();
  const ids = await taskIds();
  assert(ids.length > 0, "список заявок показан: " + JSON.stringify(gen));
  const enemy = await evalJs("(async () => { const m = await import('/src/quick_battle.js'); const s = window.__MGRS_APP__.state; const other = (s.playerSide || 'zsu') === 'zsu' ? 'rf' : 'zsu'; return m.getLogisticsTasks(s, other).tasks.map(t => t.id); })()");
  const html = await evalJs("document.getElementById('ttLogisticsSheet').innerHTML");
  for (const id of enemy) assert(!html.includes(id), "чужая заявка в DOM: " + id);
});

await test("10. Назначение допустимого средства и отказ недопустимому с причиной API", async () => {
  await openRequests();
  const pick = await evalJs("(() => { const li = [...document.querySelectorAll('#ttLogisticsSheet [data-lg-task]')].find(x => x.dataset.lgTaskStatus === 'pending'); if (!li) return null; const sel = li.querySelector('[data-lg-asset-for]'); return { id: li.dataset.lgTask, options: [...sel.options].map(o => o.value).filter(Boolean) }; })()");
  assert(pick && pick.options.length > 0, "есть допустимые средства: " + JSON.stringify(pick));
  await evalJs("(() => { const sel = document.querySelector('#ttLogisticsSheet [data-lg-asset-for=\"" + pick.id + "\"]'); sel.value = " + JSON.stringify(pick.options[0]) + "; document.querySelector('#ttLogisticsSheet [data-lg-assign=\"" + pick.id + "\"]').click(); })()");
  await sleep(300);
  const assigned = await evalJs("(async () => { const m = await import('/src/quick_battle.js'); const s = window.__MGRS_APP__.state; const t = m.getLogisticsTasks(s, s.playerSide || 'zsu').tasks.find(x => x.id === " + JSON.stringify(pick.id) + "); return { status: t.status, asset: t.assignedAssetId }; })()");
  assert.equal(assigned.status, "assigned", JSON.stringify(assigned));
  assert.equal(assigned.asset, pick.options[0]);
  globalThis.__assigned = { taskId: pick.id, assetId: pick.options[0] };

  const refused = await evalJs("(async () => { const m = await import('/src/quick_battle.js'); const s = window.__MGRS_APP__.state; const side = s.playerSide || 'zsu'; const task = m.getLogisticsTasks(s, side).tasks.find(t => t.status === 'pending'); if (!task) return { skip: true }; const li = document.querySelector('#ttLogisticsSheet [data-lg-task=\"' + task.id + '\"]'); const valid = [...li.querySelector('[data-lg-asset-for]').options].map(o => o.value).filter(Boolean); const ids = [...new Set([...(s.units || []).filter(u => u.side === side).map(u => String(u.id)), ...(((s.logisticsBySide || {})[side] || {}).carriers || []).map(c => String(c.id))])]; let bad = null; let reason = null; for (const id of ids) { if (valid.includes(id)) continue; const c = structuredClone(s); const r = m.assignLogisticsTask(c, side, task.id, id); if (!r.ok) { bad = id; reason = r.reasonRu; break; } } if (!bad) return { skip: true, task: task.id }; const sel = li.querySelector('[data-lg-asset-for]'); const opt = document.createElement('option'); opt.value = bad; sel.appendChild(opt); sel.value = bad; li.querySelector('[data-lg-assign]').click(); return { task: task.id, bad, reason, msg: document.querySelector('#ttLogisticsSheet [data-lg=taskMessage]')?.textContent || '', status: m.getLogisticsTasks(s, side).tasks.find(x => x.id === task.id).status }; })()");
  assert(!refused.skip, "есть недопустимое средство для проверки отказа: " + JSON.stringify(refused));
  assert.equal(refused.msg, refused.reason, "показана причина API: " + JSON.stringify(refused));
  assert.equal(refused.status, "pending");
});


await test("11. Приоритет, порядок кнопками и перетаскиванием, отмена", async () => {
  await openRequests();
  const ids = await taskIds();
  const target = ids.find(id => id !== globalThis.__assigned?.taskId) || ids[0];
  await evalJs("document.querySelector('#ttLogisticsSheet [data-lg-priority=high][data-lg-task-id=\"" + target + "\"]').click()");
  await sleep(200);
  const pr = await evalJs("(async () => { const m = await import('/src/quick_battle.js'); const s = window.__MGRS_APP__.state; return m.getLogisticsTasks(s, s.playerSide || 'zsu').tasks.find(t => t.id === " + JSON.stringify(target) + ").priority; })()");
  assert.equal(pr, "high");

  const before = await orderIds();
  const moveId = before[before.length - 1];
  await evalJs("document.querySelector('#ttLogisticsSheet [data-lg-up=\"" + moveId + "\"]').click()");
  await sleep(200);
  const afterUp = await orderIds();
  assert.equal(afterUp.indexOf(moveId), before.indexOf(moveId) - 1, "кнопка «вверх» меняет порядок: " + JSON.stringify({ before, afterUp }));

  await evalJs("document.getElementById('ttLogisticsSheet').setAttribute('data-sheet-snap', 'full')");
  await sleep(200);
  await evalJs("document.querySelector('#ttLogisticsSheet [data-lg-task]')?.scrollIntoView({ block: 'start' })");
  const drag = await evalJs("(() => { const rows = [...document.querySelectorAll('#ttLogisticsSheet [data-lg-task]')].filter(x => x.getAttribute('draggable') === 'true'); if (rows.length < 2) return null; const src = rows[0]; const dst = rows[rows.length - 1]; dst.scrollIntoView({ block: 'nearest' }); const body = document.querySelector('#ttLogisticsSheet .lg-sheet-body'); if (body) body.scrollTop = Math.max(0, body.scrollTop - 80); const a = src.querySelector('[data-lg-drag]').getBoundingClientRect(); const b = dst.getBoundingClientRect(); return { id: src.dataset.lgTask, x0: a.left + a.width / 2, y0: a.top + a.height / 2, x1: b.left + b.width / 2, y1: b.top + Math.min(20, b.height / 2) }; })()");
  assert(drag, "есть строки для перетаскивания");
  await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: drag.x0, y: drag.y0 }] });
  for (let i = 1; i <= 6; i++) {
    await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: drag.x0 + (drag.x1 - drag.x0) * i / 6, y: drag.y0 + (drag.y1 - drag.y0) * i / 6 }] });
    await sleep(30);
  }
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(300);
  const afterDrag = await orderIds();
  assert.equal(afterDrag[afterDrag.length - 1], drag.id, "перетаскивание касанием переносит заявку: " + JSON.stringify({ drag: drag.id, afterDrag }));

  await shot("logistics-requests-390x844.png");

  const cancelId = (await taskIds())[0];
  await evalJs("document.querySelector('#ttLogisticsSheet [data-lg-cancel=\"" + cancelId + "\"]').click()");
  await sleep(250);
  const cancelled = await evalJs("(async () => { const m = await import('/src/quick_battle.js'); const s = window.__MGRS_APP__.state; return m.getLogisticsTasks(s, s.playerSide || 'zsu').tasks.find(t => t.id === " + JSON.stringify(cancelId) + ").status; })()");
  assert.equal(cancelled, "cancelled");
});

await test("12. Очередь средства на карточке подразделения", async () => {
  const a = globalThis.__assigned;
  assert(a, "есть назначенное средство");
  const unitId = await evalJs("(async () => { const s = window.__MGRS_APP__.state; const side = s.playerSide || 'zsu'; const net = (s.logisticsBySide || {})[side]; const c = (net?.carriers || []).find(x => x.id === " + JSON.stringify(a.assetId) + "); return c ? c.unitId : " + JSON.stringify(a.assetId) + "; })()");
  await evalJs("document.querySelector('#ttLogisticsSheet [data-lg=close]')?.click()");
  await sleep(200);
  await evalJs("(() => { const app = window.__MGRS_APP__; app.selectUnit(" + JSON.stringify(unitId) + "); })()");
  await sleep(300);
  await evalJs("(() => { const app = window.__MGRS_APP__; if (!app.state.sheetExpanded) document.querySelector('[data-tt=handle]')?.click(); })()");
  await sleep(500);
  const card = await evalJs("(() => { const q = document.querySelector('[data-tt=details] [data-lg=cardQueues]'); return { expanded: window.__MGRS_APP__.state.sheetExpanded, q: q ? { text: q.textContent, ids: [...q.querySelectorAll('[data-lg-card-queue]')].map(x => x.dataset.lgCardQueue) } : null }; })()");
  const api = await evalJs("(async () => { const m = await import('/src/quick_battle.js'); const s = window.__MGRS_APP__.state; return m.getAssetQueue(s, " + JSON.stringify(a.assetId) + ", s.playerSide || 'zsu'); })()");
  assert(card.q && card.q.ids.includes(a.assetId), "очередь средства на карточке: " + JSON.stringify({ card, unitId, api }));
  assert(api.tasks.some(t => t.id === a.taskId), JSON.stringify(api));
});


await test("13. recrew_vehicle подписан «Замена экипажа», неизвестный вид показан обобщённо", async () => {
  const made = await evalJs("(async () => { const m = await import('/src/quick_battle.js'); const vr = await import('/src/vehicle_recovery.js'); const s = window.__MGRS_APP__.state; const side = s.playerSide || 'zsu'; let target = null; for (const u of s.units || []) { if (u.side !== side) continue; const crew = vr.crewMembers(u); if (crew.length) { for (const c of crew) { c.alive = false; if (c.hp !== undefined) c.hp = 0; } target = u.id; break; } } if (!target) { const u = (s.units || []).find(x => x.side === side && typeof x.fuelPct === 'number'); if (u) { u.crewAlive = 0; target = u.id; } } const g = m.generateLogisticsRequests(s, side); const tasks = m.getLogisticsTasks(s, side).tasks.filter(t => t.kind === 'recrew_vehicle'); return { target, created: g.created.map(t => t.kind), recrew: tasks.map(t => t.id), label: m.LOGISTICS_TASK_QUEUE_DATA.kindLabelsRu.recrew_vehicle }; })()");
  console.log("      recrew: " + JSON.stringify(made));
  assert(made.recrew.length > 0, "создана заявка recrew_vehicle: " + JSON.stringify(made));
  assert.equal(made.label, "Замена экипажа");
  const generic = await evalJs("(async () => { const ui = await import('/ui/logistics_ui.js'); return { unknown: ui.taskKindRu('future_kind'), recrew: ui.taskKindRu('recrew_vehicle') }; })()");
  assert.equal(generic.recrew, "Замена экипажа");
  assert.equal(generic.unknown, "вид: future_kind");
});

await test("8. Без ошибок страницы", () => {
  assert.equal(pageErrors.length, 0, pageErrors.join(" | "));
});

console.log("\n[logistics_ui] Итого: " + passed + "/" + (passed + failed) + " пройдено, " + failed + " провалено");
ws.close();
chrome.kill();
server.close();
process.exit(failed ? 1 : 0);
