// tests/company_aggregation.test.mjs — агрегация своих рот ниже порога масштаба.
import fs from "node:fs";
import UI_DISPLAY_PARAMS from "../data/ui_display_params.json" with { type: "json" };
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDefaultSandboxSetup } from "../src/quick_battle.js";
import { buildSandboxScenarioWithPersonnel } from "../src/sandbox_personnel_factory.js";
import {
  buildCompanyAggregation,
  companyAggregationZoomBelow,
} from "../ui/mgrs_symbols_layer.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + ((e && e.stack) || e)); }
}
function assert(c, msg) { if (!c) throw new Error(msg || "assertion failed"); }

const scenario = buildSandboxScenarioWithPersonnel(createDefaultSandboxSetup({ seed: 11 }));
const own = scenario.units.filter((u) => u.side === "zsu").map((u) => ({ ...u, position: { ...u.position } }));
const enemy = scenario.units.filter((u) => u.side === "rf").map((u) => ({ ...u, position: { ...u.position } }));

function companyMembers(units, companyId) {
  return units.filter((u) => {
    const node = u.structureNodeId || "";
    const parent = u.parentNodeId || "";
    return node === companyId || parent === companyId || node.startsWith(companyId + "_") || parent.startsWith(companyId + "_");
  });
}

test("1. Порог задан параметром data/ui_display_params.json", () => {
  const params = JSON.parse(fs.readFileSync(path.join(ROOT, "data/ui_display_params.json"), "utf8"));
  assert(Number.isFinite(params.companyAggregationZoomBelow), "порог в файле параметров");
  assert(companyAggregationZoomBelow() === params.companyAggregationZoomBelow, "слой читает порог из параметров");
  const src = fs.readFileSync(path.join(ROOT, "ui/mgrs_symbols_layer.js"), "utf8");
  assert(src.includes('from "../data/ui_display_params.json"'), "параметр загружается из файла данных");
});

test("2. Ниже порога свои роты собираются в знак роты, на пороге и выше — отдельные знаки", () => {
  const threshold = companyAggregationZoomBelow();
  const below = buildCompanyAggregation(own, threshold - 0.5, { playerSide: "zsu" });
  assert(below.active === true, "агрегация включена ниже порога");
  const mr1 = below.aggregates.find((a) => a.companyId === "mr1");
  assert(mr1, "есть агрегат 1мр");
  assert(mr1.echelon === "company", "эшелон роты");
  assert(mr1.unitClass === "mechanized", "преобладающий тип — механизированный: " + mr1.unitClass);
  const members = companyMembers(own, "mr1");
  assert(members.length >= 10, "в роте есть подразделения: " + members.length);
  for (const m of members) assert(below.hiddenIds.has(m.id), "подразделение скрыто под агрегатом: " + m.id);
  assert(!below.units.some((u) => members.some((m) => m.id === u.id)), "отдельные знаки роты не рисуются");

  const at = buildCompanyAggregation(own, threshold, { playerSide: "zsu" });
  assert(at.active === false && at.aggregates.length === 0, "на пороге агрегации нет");
  assert(at.units.length === own.length, "на пороге все отдельные знаки");
  const above = buildCompanyAggregation(own, threshold + 1, { playerSide: "zsu" });
  assert(above.active === false && above.units.length === own.length, "выше порога отдельные знаки");
});

test("3. Центр агрегата — среднее положение живых подразделений роты", () => {
  const threshold = companyAggregationZoomBelow();
  const members = companyMembers(own, "mr1");
  const dead = members.find((u) => u.echelon === "squad");
  dead.alive = false;
  const living = members.filter((u) => u.alive !== false);
  const lat = living.reduce((s, u) => s + u.position.lat, 0) / living.length;
  const lon = living.reduce((s, u) => s + u.position.lon, 0) / living.length;
  const res = buildCompanyAggregation(own, threshold - 1, { playerSide: "zsu" });
  const agg = res.aggregates.find((a) => a.companyId === "mr1");
  assert(agg, "агрегат есть");
  assert(Math.abs(agg.position.lat - lat) < 1e-9 && Math.abs(agg.position.lon - lon) < 1e-9, "центр по живым");
  assert(!agg.subunitIds.includes(dead.id), "погибшее подразделение не входит в центр");
  dead.alive = true;
});

test("4. Рота без живых подразделений не рисуется", () => {
  const threshold = companyAggregationZoomBelow();
  const members = companyMembers(own, "mr2");
  for (const u of members) u.alive = false;
  const res = buildCompanyAggregation(own, threshold - 1, { playerSide: "zsu" });
  assert(!res.aggregates.some((a) => a.companyId === "mr2"), "уничтоженная рота не агрегируется");
  for (const u of members) assert(!res.units.some((x) => x.id === u.id), "погибшие подразделения роты не рисуются: " + u.id);
  assert(res.aggregates.some((a) => a.companyId === "mr1"), "живая рота остаётся");
  for (const u of members) u.alive = true;
});

test("5. Противник не агрегируется по фактическим данным", () => {
  const threshold = companyAggregationZoomBelow();
  const mixed = own.concat(enemy);
  const res = buildCompanyAggregation(mixed, threshold - 1, { playerSide: "zsu" });
  assert(res.aggregates.every((a) => a.side === "zsu"), "все агрегаты свои");
  const enemyShown = res.units.filter((u) => u.side === "rf");
  assert(enemyShown.length === enemy.length, "знаки противника не заменены агрегатом");
  assert(enemyShown.every((u) => !u.isCompanyAggregate), "среди противника нет агрегатов");
  const src = fs.readFileSync(path.join(ROOT, "ui/mgrs_symbols_layer.js"), "utf8");
  assert(!/enemyContacts[\s\S]{0,80}companyId/.test(src), "контакты не используются для угадывания роты");
});

test("6. Заголовок «Полигона» — «Полигон», сценарий Гостомеля не переименован", () => {
  const app = fs.readFileSync(path.join(ROOT, "ui/mgrs_app.js"), "utf8");
  assert(app.includes('state.scenarioName = "Полигон";'), "во время развёртывания заголовок «Полигон»");
  assert(app.includes('gs.scenarioName = "Полигон";'), "после начала боя заголовок «Полигон»");
  // requirement change 2027-01-01: universal code, place-bound defaults moved to data per user
  assert(app.includes("scenarioName: UI_DISPLAY_PARAMS.defaultScenarioNameRu"), "заголовок сценария берётся из data/ui_display_params.json: " + UI_DISPLAY_PARAMS.defaultScenarioNameRu);
  const roster = fs.readFileSync(path.join(ROOT, "ui/mgrs_card_roster.js"), "utf8");
  // requirement change 2027-01-01: universal code, place-bound defaults moved to data per user
  assert(roster.includes('state.scenarioName || "—"'), "запасной заголовок без названия района");
});


import http from "node:http";
import { spawn } from "node:child_process";

const MIME = { ".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png" };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await (async () => {
  const name = "7. Chrome 390×844: развёртывание показывает агрегаты рот и заголовок «Полигон»";
  const server = http.createServer((req, res) => {
    const clean = (req.url || "/").split("?")[0];
    const rel = clean === "/" ? "index.html" : clean.replace(/^\/+/, "");
    const full = path.join(ROOT, rel);
    if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) { res.writeHead(404); res.end("Not found"); return; }
    res.writeHead(200, { "Content-Type": MIME[path.extname(full)] || "application/octet-stream" });
    fs.createReadStream(full).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = "http://127.0.0.1:" + server.address().port + "/index.html";
  const profile = "/tmp/chrome-company-agg-" + process.pid;
  const cdpPort = 9710 + (process.pid % 80);
  const chrome = spawn("google-chrome", ["--headless=new","--no-sandbox","--disable-gpu","--remote-debugging-port="+cdpPort,"--window-size=390,844","--user-data-dir="+profile,"about:blank"], { stdio: "ignore" });
  let ws = null;
  try {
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
    let seq = 1;
    const pending = new Map();
    const pageErrors = [];
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id); pending.delete(m.id);
        if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result);
      } else if (m.method === "Runtime.exceptionThrown") pageErrors.push(m.params?.exceptionDetails?.text || "exception");
    };
    const send = (method, params = {}) => new Promise((resolve, reject) => {
      const id = seq++; pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
    const evalJs = async (expr) => {
      const r = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
      return r.result?.value;
    };
    await send("Page.enable");
    await send("Runtime.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", { source: "(() => { const native = window.fetch.bind(window); window.__BT_BLOCKED__ = []; window.fetch = function(input, init) { const url = String(input && input.url ? input.url : input); let abs = null; try { abs = new URL(url, location.href); } catch {} if (!abs || abs.origin === location.origin || url.startsWith('data:') || url.startsWith('blob:')) return native(input, init); window.__BT_BLOCKED__.push(url); return Promise.reject(new Error('blocked external fetch')); }; })();" });

    await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await send("Page.navigate", { url: baseUrl });
    for (let i = 0; i < 60; i++) { await sleep(150); if (await evalJs("Boolean(window.__MGRS_APP__)")) break; }
    await evalJs(`(() => { window.__MGRS_APP__.poligon.open(); document.querySelector('#ttPoligonModal [data-pg="start"]').click(); })()`);
    for (let i = 0; i < 60; i++) { await sleep(150); if (await evalJs("Boolean(window.__MGRS_APP__.contactAxis?.isActive())")) {
      await evalJs("document.querySelector('[data-axis=default]')?.click()");
    }
    if (await evalJs("Boolean(window.__MGRS_APP__.deployment?.isActive())")) break; }
    await sleep(500);
    const info = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      const vp = app.mapLayer.getViewport();
      const title = document.querySelector('[data-tt="scenario"]')?.textContent || "";
      return { zoom: vp.zoom, title, active: app.deployment.isActive(), turn: app.state.turn, scenarioName: app.state.scenarioName };
    })()`);
    assert(info.active, "развёртывание активно");
    assert(info.title === "Полигон", "заголовок: " + info.title);
    assert(info.zoom < companyAggregationZoomBelow(), "масштаб развёртывания ниже порога: " + info.zoom);
    fs.mkdirSync("/workspace/warno-shots", { recursive: true });
    const shot = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync("/workspace/warno-shots/deploy-agg-390x844.png", Buffer.from(shot.data, "base64"));
    assert(pageErrors.length === 0, "ошибки страницы: " + pageErrors.join(" | "));
    passed++; console.log("PASS  " + name + " zoom=" + info.zoom.toFixed(2));
  } catch (e) {
    failed++; console.log("FAIL  " + name + " :: " + ((e && e.stack) || e));
  } finally {
    if (ws) try { ws.close(); } catch {}
    chrome.kill("SIGKILL");
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    server.close();
  }
})();

console.log("\ncompany_aggregation: " + passed + " passed, " + failed + " failed");
if (failed) process.exitCode = 1;
