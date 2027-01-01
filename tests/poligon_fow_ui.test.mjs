// tests/contact_axis_ui.test.mjs — шаг «Выбор поля боя»: рисование оси соприкосновения.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildSandboxScenarioWithPersonnel } from "../src/sandbox_personnel_factory.js";
import { createDefaultSandboxSetup } from "../src/quick_battle.js";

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

await test("1. Статика: гигиена, кэш r12, регистрация тестов", () => {
  const rnd = ["Math", "random("].join(".");
  const files = [
    "ui/contact_axis_ui.js",
    "ui/contact_axis_ui.css",
    "ui/mgrs_app.js",
    "ui/mgrs_map_layer.js",
    "index.html",
    "tests/contact_axis_ui.test.mjs",
    "tests/run_all.mjs",
  ];
  for (const f of files) {
    const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert(!txt.includes(rnd), f + ": запрещённый вызов случайности");
    assert(!txt.includes("\u0411\u0420\u041e"), f + ": запрещённая аббревиатура");
    assert(!txt.includes("ОО" + "ВТ"), f + ": лишняя О в аббревиатуре");
  }
  const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  // release bump r18
  // requirement change 2027-01-01: r19 dark basemap per user
  // requirement change 2027-01-01: r20 cache bump for 10 m terrain per user
  assert(html.includes('href="ui/contact_axis_ui.css?v=20270101-r20"'), "contact_axis_ui.css подключён с r14");
  // release bump r18
  // requirement change 2027-01-01: r19 dark basemap per user
  // requirement change 2027-01-01: r20 cache bump for 10 m terrain per user
  assert(!/contact_axis_ui\.css\?v=(?!20270101-r20)/.test(html), "версия кэша не поднята");
  const css = fs.readFileSync(path.join(ROOT, "ui/contact_axis_ui.css"), "utf8");
  assert(css.includes("-webkit-overflow-scrolling: touch"), "iOS scroll");
  assert(css.includes("overscroll-behavior: contain"), "overscroll-behavior");
  assert(css.includes("backdrop-filter: blur("), "blur плавающей панели");
  const runAll = fs.readFileSync(path.join(ROOT, "tests/run_all.mjs"), "utf8");
  for (const name of ["deployment_ui", "company_aggregation", "contact_axis_ui"]) {
    assert(runAll.includes('name: "' + name + '"'), "run_all регистрирует " + name);
  }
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

async function openPage(width, height) {
  const cdpPort = 9710 + (process.pid % 120) + (width === 390 ? 1 : 3);
  const profile = "/tmp/chrome-axis-ui-" + process.pid + "-" + width;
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
  await send("Page.addScriptToEvaluateOnNewDocument", { source: "(() => { const native = window.fetch.bind(window); window.__BT_BLOCKED__ = []; window.fetch = function(input, init) { const url = String(input && input.url ? input.url : input); let abs = null; try { abs = new URL(url, location.href); } catch {} if (!abs || abs.origin === location.origin || url.startsWith('data:') || url.startsWith('blob:')) return native(input, init); window.__BT_BLOCKED__.push(url); return Promise.reject(new Error('blocked external fetch')); }; })();" });

  await send("Emulation.setDeviceMetricsOverride", {
    width, height, deviceScaleFactor: width <= 420 ? 2 : 1, mobile: width <= 420,
  });
  await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 2 });
  await send("Page.navigate", { url: baseUrl });
  for (let i = 0; i < 60; i++) {
    await sleep(150);
    if (await evalJs("Boolean(window.__MGRS_APP__)")) break;
  }
  await sleep(300);
  const close = async () => {
    try { ws.close(); } catch {}
    chrome.kill("SIGKILL");
    await sleep(200);
    fs.rmSync(profile, { recursive: true, force: true });
  };
  return { send, evalJs, pageErrors, close };
}

async function launchPoligon(evalJs, attacker) {
  await evalJs(`(() => {
    window.__MGRS_APP__.poligon.open();
    if (${attacker ? "true" : "false"}) {
      const human = document.querySelector('#ttPoligonModal [data-pg-control="rf"][data-value="human"]');
      if (!human) throw new Error("нет выбора человека для тёмно-синих");
      human.click();
    }
    const btn = document.querySelector('#ttPoligonModal [data-pg="start"]');
    if (!btn) throw new Error("Кнопка запуска Полигона не найдена");
    btn.click();
  })()`);
  for (let i = 0; i < 60; i++) {
    await sleep(150);
    if (await evalJs("Boolean(window.__MGRS_APP__.contactAxis?.isActive())")) break;
  }
  await evalJs("document.querySelector('[data-axis=default]')?.click()");
  for (let i = 0; i < 40; i++) {
    await sleep(150);
    if (await evalJs("Boolean(window.__MGRS_APP__.deployment?.isActive())")) break;
  }
}

async function recordMap(evalJs) {
  return await evalJs(`(() => {
    const canvas = document.getElementById("map");
    const proto = CanvasRenderingContext2D.prototype;
    const fill = proto.fillText, stroke = proto.strokeText, move = proto.moveTo, line = proto.lineTo;
    const labels = [], pts = [];
    try {
      proto.fillText = function(text, x, y, ...rest) {
        if (this.canvas === canvas) labels.push(String(text));
        return fill.call(this, text, x, y, ...rest);
      };
      proto.strokeText = function(text, x, y, ...rest) {
        if (this.canvas === canvas) labels.push(String(text));
        return stroke.call(this, text, x, y, ...rest);
      };
      proto.moveTo = function(x, y) {
        if (this.canvas === canvas) pts.push({ x, y });
        return move.call(this, x, y);
      };
      proto.lineTo = function(x, y) {
        if (this.canvas === canvas) pts.push({ x, y });
        return line.call(this, x, y);
      };
      window.__MGRS_APP__.mapLayer.render(window.__MGRS_APP__.state);
    } finally {
      proto.fillText = fill; proto.strokeText = stroke; proto.moveTo = move; proto.lineTo = line;
    }
    const app = window.__MGRS_APP__;
    return {
      labels,
      pts,
      dom: document.body.innerText || "",
      overlay: app.mapLayer.getPoligonObjectiveOverlay ? app.mapLayer.getPoligonObjectiveOverlay() : null,
      side: app.state.playerSide,
      tasks: app.state.sideTasks || null,
      deployment: app.deployment.isActive(),
    };
  })()`);
}

await test("1. Источник ui/* не читает strongpointsBySide", () => {
  const files = fs.readdirSync(path.join(ROOT, "ui")).filter((f) => /\\.(js|css)$/.test(f));
  for (const f of files) {
    const txt = fs.readFileSync(path.join(ROOT, "ui", f), "utf8");
    assert(!txt.includes("strongpointsBySide"), f + ": strongpointsBySide");
  }
});

await test("2. Наступающий видит AO «AO» на развёртывании и на карте боя, без точных опорных пунктов обороны", async () => {
  const page = await openPage(390, 844);
  const { send, evalJs } = page;
  try {
    await launchPoligon(evalJs, true);
    const dep = await recordMap(evalJs);
    assert.equal(dep.deployment, true, "развёртывание активно");
    assert.equal(dep.side, "rf", "игрок — наступающая сторона, получено " + dep.side);
    assert(dep.overlay && dep.overlay.ao && dep.overlay.ao.labelRu === "AO", "AO на развёртывании: " + JSON.stringify(dep.overlay && dep.overlay.ao && dep.overlay.ao.labelRu));
    assert(dep.labels.includes("AO"), "подпись AO нарисована на развёртывании: " + dep.labels.filter((t) => t === "AO").length);
    assert.equal((dep.overlay.strongpoints || []).length, 0, "наступающему не рисуются опорные пункты");

    const aoFit = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      const ao = app.mapLayer.getPoligonObjectiveOverlay().ao;
      const canvas = document.getElementById('map').getBoundingClientRect();
      const p = app.mapLayer.worldToScreen(ao.centre.lat, ao.centre.lon);
      const rect = (id) => {
        const el = document.getElementById(id);
        if (!el || el.hidden || getComputedStyle(el).display === 'none') return null;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom } : null;
      };
      return {
        x: p.x + canvas.left, y: p.y + canvas.top,
        map: { left: canvas.left, right: canvas.right, top: canvas.top, bottom: canvas.bottom },
        panel: rect('ttDeploymentPanel') || rect('ttDeploymentBar'),
        toast: rect('flash'),
        zoom: app.mapLayer.getViewport().zoom,
      };
    })()`);
    assert(aoFit.panel, 'нижняя панель развёртывания видима');
    assert(aoFit.toast, 'подсказка развёртывания видима после подбора масштаба');
    const visibleMap = {
      left: Math.max(0, aoFit.map.left),
      right: Math.min(390, aoFit.map.right),
      top: Math.max(0, aoFit.map.top, aoFit.toast ? aoFit.toast.bottom : 0),
      bottom: Math.min(844, aoFit.map.bottom, aoFit.panel.top),
    };
    assert(aoFit.x > visibleMap.left && aoFit.x < visibleMap.right && aoFit.y > visibleMap.top && aoFit.y < visibleMap.bottom,
      'центр AO находится на видимой карте, не под панелью и не под подсказкой: ' + JSON.stringify({ aoFit, visibleMap }));
    for (const [name, r] of [['панель', aoFit.panel], ['подсказка', aoFit.toast]]) {
      if (r) assert(!(aoFit.x >= r.left && aoFit.x <= r.right && aoFit.y >= r.top && aoFit.y <= r.bottom), 'центр AO не перекрыт: ' + name);
    }
    assert(dep.labels.includes('Зона развёртывания · 3 км от оси, глубина 15 км'), 'подпись зоны указывает отступ от оси и глубину: ' + dep.labels.filter((t) => t.startsWith('Зона развёртывания')).join(' | '));

    const shot = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(SHOTS_DIR, "deploy-attacker-ao-390x844.png"), Buffer.from(shot.data, "base64"));

    await evalJs("document.querySelector('[data-dep=start]')?.click()");
    for (let i = 0; i < 40; i++) {
      await sleep(150);
      if (await evalJs("!window.__MGRS_APP__.deployment.isActive() && window.__MGRS_APP__.state.mode === 'poligon' && !window.__MGRS_APP__.state.deploymentActive")) break;
    }
    const battle = await recordMap(evalJs);
    assert.equal(battle.deployment, false, "бой начат");
    assert(battle.overlay && battle.overlay.ao && battle.overlay.ao.labelRu === "AO", "AO на карте боя");
    assert(battle.labels.includes("AO"), "подпись AO на карте боя");
    assert.equal((battle.overlay.strongpoints || []).length, 0, "на карте боя наступающему нет опорных пунктов");
    const defender = buildSandboxScenarioWithPersonnel(createDefaultSandboxSetup());
    const exact = defender.sideTasks.zsu.strongpoints || [];
    assert(exact.length > 0, "есть точные опорные пункты обороны для проверки утечки");
    const forbidden = exact.flatMap((sp) => [sp.centre, ...(sp.polygon || [])].filter(Boolean).map((pt) => ({ lat: pt.lat, lon: pt.lon })));
    const ids = exact.map((sp) => sp.id);
    const names = exact.map((sp) => sp.nameRu).filter(Boolean);
    for (const snap of [dep, battle]) {
      const projected = await evalJs(`(() => {
        const pts = ${JSON.stringify(forbidden)};
        return pts.map((p) => window.__MGRS_APP__.mapLayer.worldToScreen(p.lat, p.lon));
      })()`);
      const mpp = await evalJs("window.__MGRS_APP__.mapLayer.getViewport().metersPerPixel");
      const tolPx = Math.min(3, 25 / Math.max(mpp, 0.1));
      for (const f of projected) {
        const hit = snap.pts.some((q) => Math.hypot(q.x - f.x, q.y - f.y) <= tolPx);
        assert(!hit, "координата отрисовки совпала с точным опорным пунктом обороны " + (snap === battle ? "battle" : "dep") + " " + JSON.stringify(f));
      }
      const text = snap.dom + "\n" + snap.labels.join("\n");
      for (const id of ids) assert(!text.includes(id), "id опорного пункта в тексте: " + id);
      for (const name of names) assert(!text.includes(name), "подпись опорного пункта в тексте: " + name);
    }


    const leaks = [];
    for (const snap of [dep, battle]) {
      const text = snap.dom + "\\n" + snap.labels.join("\\n");
      if (/\\bРФ\\b/.test(text) || text.includes("ВСУ")) leaks.push("сторона");
      if (/ВОП|РОП/.test(text)) leaks.push("подпись опорного пункта: " + text.match(/ВОП[^\\n]*|РОП[^\\n]*/)?.[0]);
    }
    assert.equal(leaks.length, 0, "утечки: " + leaks.join("; "));
    assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
  } finally {
    await page.close();
  }
});

await test("3. Обороняющийся видит свои опорные пункты на развёртывании и на карте боя", async () => {
  const page = await openPage(390, 844);
  const { evalJs } = page;
  try {
    await launchPoligon(evalJs, false);
    const dep = await recordMap(evalJs);
    assert.equal(dep.side, "zsu", "игрок обороняется");
    const names = (dep.overlay?.strongpoints || []).map((s) => s.nameRu);
    assert(names.length > 0, "свои опорные пункты на развёртывании");
    assert(names.some((n) => dep.labels.includes(n)), "подпись опорного пункта нарисована: " + names.join(", "));
    assert(!dep.overlay?.ao, "обороняющемуся AO не показывается");

    await evalJs("document.querySelector('[data-dep=start]')?.click()");
    for (let i = 0; i < 40; i++) {
      await sleep(150);
      if (await evalJs("!window.__MGRS_APP__.deployment.isActive() && window.__MGRS_APP__.state.mode === 'poligon'")) break;
    }
    const battle = await recordMap(evalJs);
    const bnames = (battle.overlay?.strongpoints || []).map((s) => s.nameRu);
    assert(bnames.length > 0, "свои опорные пункты на карте боя");
    assert(bnames.some((n) => battle.labels.includes(n)), "подпись своего опорного пункта на карте боя");
    assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
  } finally {
    await page.close();
  }
});

server.close();
console.log("\\nИтого: " + passed + " passed, " + failed + " failed");
if (failed) process.exit(1);
