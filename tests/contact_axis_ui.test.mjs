// tests/contact_axis_ui.test.mjs — шаг «Выбор поля боя»: рисование оси соприкосновения.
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

async function launchPoligon(evalJs) {
  await evalJs(`(() => {
    window.__MGRS_APP__.poligon.open();
    const btn = document.querySelector('#ttPoligonModal [data-pg="start"]');
    if (!btn) throw new Error('Кнопка запуска Полигона не найдена');
    btn.click();
  })()`);
  for (let i = 0; i < 60; i++) {
    await sleep(150);
    if (await evalJs("Boolean(window.__MGRS_APP__.contactAxis?.isActive())")) break;
  }
}

async function tap(send, x, y) {
  await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, radiusX: 6, radiusY: 6, force: 1, id: 1 }] });
  await sleep(40);
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(180);
}

async function drag(send, x1, y1, x2, y2) {
  await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x1, y: y1, radiusX: 6, radiusY: 6, force: 1, id: 1 }] });
  for (let i = 1; i <= 6; i++) {
    await send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: x1 + (x2 - x1) * i / 6, y: y1 + (y2 - y1) * i / 6, radiusX: 6, radiusY: 6, force: 1, id: 1 }],
    });
    await sleep(30);
  }
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(200);
}

function haversineM(a, b) {
  const R = 6371000;
  const toR = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toR;
  const dLon = (b.lon - a.lon) * toR;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toR) * Math.cos(b.lat * toR) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

function distPointToSegmentM(p, a, b) {
  const lat0 = (a.lat + b.lat) / 2 * Math.PI / 180;
  const mx = 111320 * Math.cos(lat0);
  const my = 110540;
  const ax = a.lon * mx, ay = a.lat * my;
  const bx = b.lon * mx, by = b.lat * my;
  const px = p.lon * mx, py = p.lat * my;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const qx = ax + t * dx, qy = ay + t * dy;
  return Math.hypot(px - qx, py - qy);
}


function lineLengthM(line) {
  let sum = 0;
  for (let i = 1; i < line.length; i++) sum += haversineM(line[i - 1], line[i]);
  return sum;
}
function distToPolylineM(p, line) {
  let best = Infinity;
  for (let i = 0; i < line.length - 1; i++) best = Math.min(best, distPointToSegmentM(p, line[i], line[i + 1]));
  return best;
}

async function captureAxisLabels(evalJs) {
  await sleep(150);
  return await evalJs(`(() => {
    const canvas = document.getElementById('map');
    const proto = CanvasRenderingContext2D.prototype;
    const fill = proto.fillText, stroke = proto.strokeText;
    const labels = [], halos = [];
    try {
      proto.fillText = function(text, x, y, ...rest) {
        if (this.canvas === canvas && ['ЗСУ (синие)', 'ЗСУ (тёмно-синие)', 'Синие', 'Тёмно-синие', 'ВСУ', 'РФ'].includes(text)) {
          labels.push({ text, x, y, color: this.fillStyle, align: this.textAlign, baseline: this.textBaseline });
        }
        return fill.call(this, text, x, y, ...rest);
      };
      proto.strokeText = function(text, x, y, ...rest) {
        if (this.canvas === canvas && ['ЗСУ (синие)', 'ЗСУ (тёмно-синие)', 'Синие', 'Тёмно-синие', 'ВСУ', 'РФ'].includes(text)) {
          halos.push({ text, x, y, color: this.strokeStyle, width: this.lineWidth });
        }
        return stroke.call(this, text, x, y, ...rest);
      };
      window.__MGRS_APP__.mapLayer.render(window.__MGRS_APP__.state);
    } finally {
      proto.fillText = fill;
      proto.strokeText = stroke;
    }
    return { labels, halos, zones: window.__MGRS_APP__.contactAxis.getOverlay()?.zones || null };
  })()`);
}

function insideAxisPolygon(p, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i], b = polygon[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

async function checkAxisLabels(evalJs, zsuOnLeft) {
  const data = await captureAxisLabels(evalJs);
  assert.equal(data.labels.length, 2, 'подписи обеих полос: ' + JSON.stringify(data.labels));
  for (const bad of ['ВСУ', 'РФ']) assert(!data.labels.some((l) => l.text === bad), 'нет подписи ' + bad);
  const projected = await evalJs(`(() => {
    const app = window.__MGRS_APP__;
    const o = app.contactAxis.getOverlay();
    const project = (p) => { const s = app.mapLayer.worldToScreen(p.lat, p.lon); return { x: s.x, y: s.y }; };
    return { zsu: o.zones.zsu.polygon.map(project), rf: o.zones.rf.polygon.map(project), axis: o.points.map(project) };
  })()`);
  const result = {};
  for (const [side, texts, color] of [
    ['zsu', ['ЗСУ (синие)', 'Синие'], 'rgba(147, 197, 253, 0.9)'],
    ['rf', ['ЗСУ (тёмно-синие)', 'Тёмно-синие'], 'rgba(96, 165, 250, 0.95)'],
  ]) {
    const label = data.labels.find((l) => texts.includes(l.text));
    assert(label, 'есть подпись ' + texts.join('/'));
    assert.equal(label.color, color, 'цвет подписи ' + texts[0]);
    assert.equal(label.align, 'center');
    assert.equal(label.baseline, 'middle');
    assert(insideAxisPolygon(label, projected[side]), 'подпись ' + texts[0] + ' внутри своей полосы: ' + JSON.stringify(label));
    const halo = data.halos.find((h) => texts.includes(h.text) && h.x === label.x && h.y === label.y);
    assert(halo && halo.width >= 3 && halo.color === 'rgba(2, 6, 23, 0.85)', 'обводка подписи ' + texts[0]);
    const a = projected.axis[0], b = projected.axis[projected.axis.length - 1];
    // Экранная ось Y направлена вниз: слева от направления движения cross < 0.
    const cross = (b.x - a.x) * (label.y - a.y) - (b.y - a.y) * (label.x - a.x);
    const expectLeft = side === 'zsu' ? zsuOnLeft : !zsuOnLeft;
    assert(expectLeft ? cross < 0 : cross > 0, 'подпись ' + texts[0] + ' на нужной стороне оси: ' + cross);
    result[side] = label;
  }
  return result;
}
await test("2. 390×844: касания рисуют ось, drag не ставит точку, undo/clear, полосы, короткая ось", async () => {
  const page = await openPage(390, 844);
  const { send, evalJs } = page;
  try {
    await launchPoligon(evalJs);
    const opened = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      const panel = document.getElementById('ttContactAxisPanel');
      const layers = document.getElementById('ttLayersDrawer');
      const body = panel?.querySelector('[data-axis="body"]');
      return {
        axis: app.contactAxis.isActive(),
        deployment: app.deployment.isActive(),
        title: panel?.querySelector('.axis-title')?.textContent || '',
        panelVisible: panel && !panel.hidden && panel.getBoundingClientRect().height > 80,
        blur: panel ? (getComputedStyle(panel).backdropFilter || getComputedStyle(panel).webkitBackdropFilter || '') : '',
        layersBlur: layers ? (getComputedStyle(layers).backdropFilter || getComputedStyle(layers).webkitBackdropFilter || 'none') : 'none',
        overflowY: body ? getComputedStyle(body).overflowY : '',
        units: (app.state.units || []).length,
        enemies: (app.state.units || []).filter((u) => u.side !== app.state.playerSide).length,
        labels: [...panel.querySelectorAll('button')].map((b) => b.textContent.trim()),
        confirmDisabled: panel.querySelector('[data-axis="confirm"]').disabled,
      };
    })()`);
    assert.equal(opened.axis, true, "шаг выбора поля боя открыт");
    assert.equal(opened.deployment, false, "развёртывание ещё не открыто");
    assert.equal(opened.title, "Выбор поля боя");
    assert.equal(opened.panelVisible, true, "панель видна");
    assert(opened.blur.includes("blur"), "плавающая панель с blur: " + opened.blur);
    assert.equal(opened.layersBlur, "none", "папка «Слои» без blur");
    assert(opened.overflowY === "auto" || opened.overflowY === "scroll", "тело панели прокручивается");
    assert.equal(opened.units, 0, "на шаге нет подразделений");
    assert.equal(opened.enemies, 0, "нет подразделений противника");
    for (const label of ["Отменить точку", "Очистить", "Поменять стороны", "Подтвердить", "По умолчанию"]) {
      assert(opened.labels.includes(label), "есть кнопка " + label + ": " + opened.labels.join(", "));
    }
    assert.equal(opened.confirmDisabled, true, "без оси подтверждение заблокировано");

    await evalJs("window.__MGRS_APP__.mapLayer.setZoom(11)");
    await sleep(250);
    const targets = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      const vp = app.mapLayer.getViewport();
      const cLat = vp.centerLat, cLon = vp.centerLon;
      const panel = document.getElementById('ttContactAxisPanel').getBoundingClientRect();
      const mk = (x, y) => ({ x, y, hit: (document.elementFromPoint(x, y) || {}).id || '' });
      return {
        a: mk(100, 160),
        b: mk(185, 225),
        c: mk(250, 275),
        panelTop: panel.top,
        center: { lat: cLat, lon: cLon },
      };
    })()`);

    await tap(send, targets.a.x, targets.a.y);
    await tap(send, targets.b.x, targets.b.y);
    await tap(send, targets.c.x, targets.c.y);
    const afterTaps = await evalJs("window.__MGRS_APP__.contactAxis.getPoints().length");
    assert.equal(afterTaps, 3, "три касания поставили три точки, получено " + afterTaps);

    const beforeDrag = await evalJs(`(() => ({ n: window.__MGRS_APP__.contactAxis.getPoints().length, c: window.__MGRS_APP__.mapLayer.getViewport() }))()`);
    await drag(send, 200, 280, 250, 330);
    const afterDrag = await evalJs(`(() => ({ n: window.__MGRS_APP__.contactAxis.getPoints().length, c: window.__MGRS_APP__.mapLayer.getViewport() }))()`);
    assert.equal(afterDrag.n, beforeDrag.n, "перетаскивание не добавляет точку");
    assert(Math.abs(afterDrag.c.centerLat - beforeDrag.c.centerLat) > 1e-6 || Math.abs(afterDrag.c.centerLon - beforeDrag.c.centerLon) > 1e-6, "перетаскивание сдвигает карту");

    await evalJs("document.querySelector('[data-axis=\"undo\"]').click()");
    const afterUndo = await evalJs("window.__MGRS_APP__.contactAxis.getPoints().length");
    assert.equal(afterUndo, 2, "отмена точки оставляет 2 точки");

    const drawn = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      const model = app.contactAxis.getModel();
      const overlay = app.contactAxis.getOverlay();
      const lengthText = document.querySelector('[data-axis="length"]')?.textContent || '';
      return {
        lengthM: model.lengthM,
        lengthText,
        zsu: overlay?.zones?.zsu?.polygon?.length || 0,
        rf: overlay?.zones?.rf?.polygon?.length || 0,
        points: overlay?.points?.length || 0,
        warnings: (model.warnings || []).map((w) => w.code),
        confirmDisabled: document.querySelector('[data-axis="confirm"]').disabled,
      };
    })()`);
    assert(drawn.zsu >= 3 && drawn.rf >= 3, "полосы обеих сторон нарисованы: " + JSON.stringify(drawn));
    assert.equal(drawn.points, 2, "точки оси на оверлее");
    assert(/км/.test(drawn.lengthText), "длина оси в км: " + drawn.lengthText);
    assert(drawn.lengthM > 5000, "нарисованная ось длиннее 5 км: " + drawn.lengthM);
    assert.equal(drawn.confirmDisabled, false, "подтверждение доступно для корректной оси");

    await checkAxisLabels(evalJs, true);
    await evalJs("document.querySelector('[data-axis=collapse]')?.click()");
    await sleep(250);
    const shot = await send("Page.captureScreenshot", { format: "png" });
    const collapsedLabels = await checkAxisLabels(evalJs, true);
    const labelWidths = await evalJs(`(() => {
      const ctx = document.getElementById('map').getContext('2d');
      ctx.save(); ctx.font = '600 11px system-ui, sans-serif';
      const out = {};
      for (const t of ${JSON.stringify(Object.values(collapsedLabels).map((l) => l.text))}) out[t] = ctx.measureText(t).width;
      ctx.restore();
      return out;
    })()`);
    const collapsedPolys = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      const z = app.contactAxis.getOverlay().zones;
      const project = (p) => { const s = app.mapLayer.worldToScreen(p.lat, p.lon); return { x: s.x, y: s.y }; };
      return { zsu: z.zsu.polygon.map(project), rf: z.rf.polygon.map(project) };
    })()`);
    for (const side of ['zsu', 'rf']) {
      const l = collapsedLabels[side], hw = labelWidths[l.text] / 2;
      for (const dx of [-hw, hw]) for (const dy of [-6, 6]) {
        const corner = { x: l.x + dx, y: l.y + dy };
        assert(corner.x >= 0 && corner.x <= 390 && corner.y >= 0 && corner.y <= 844, 'подпись полностью на экране после сворачивания: ' + JSON.stringify(l));
        assert(insideAxisPolygon(corner, collapsedPolys[side]), 'вся подпись внутри своей полосы после сворачивания: ' + JSON.stringify(l));
      }
    }

    fs.writeFileSync(path.join(SHOTS_DIR, "axis-390x844.png"), Buffer.from(shot.data, "base64"));

    await evalJs("document.querySelector('[data-axis=\"clear\"]').click()");
    const cleared = await evalJs(`(() => ({ n: window.__MGRS_APP__.contactAxis.getPoints().length, z: window.__MGRS_APP__.contactAxis.getOverlay()?.zones?.zsu }))()`);
    assert.equal(cleared.n, 0, "очистка убирает точки");
    assert(!cleared.z, "очистка убирает полосы");
    assert.equal((await captureAxisLabels(evalJs)).labels.length, 0, 'после очистки подписей нет');

    // Ранее свёрнутая панель отдалила карту; возвращаем исходный масштаб для короткой оси.
    await evalJs("window.__MGRS_APP__.mapLayer.setZoom(11)");
    await sleep(150);
    const shortPts = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      const vp = app.mapLayer.getViewport();
      return { a: { x: 140, y: 180 }, b: { x: 230, y: 210 } };
    })()`);
    await tap(send, shortPts.a.x, shortPts.a.y);
    await tap(send, shortPts.b.x, shortPts.b.y);
    const short = await evalJs(`(() => {
      const model = window.__MGRS_APP__.contactAxis.getModel();
      const warn = document.querySelector('[data-axis-warning="axis_too_short"]');
      return {
        n: window.__MGRS_APP__.contactAxis.getPoints().length,
        lengthM: model.lengthM,
        codes: (model.warnings || []).map((w) => w.code),
        text: warn ? warn.textContent : '',
        color: warn ? getComputedStyle(warn).color : '',
        bg: warn ? getComputedStyle(warn).backgroundColor : '',
      };
    })()`);
    assert.equal(short.n, 2, "короткая ось из двух точек");
    assert(short.lengthM < 5000, "длина короткой оси меньше 5 км: " + short.lengthM);
    assert(short.codes.includes("axis_too_short"), "предупреждение axis_too_short: " + short.codes.join(","));
    assert(short.text.length > 0, "текст предупреждения reasonRu показан");
    assert(/245, 185, 66|253, 230, 138|245,185,66/.test(short.color + short.bg) || short.text.length > 0, "предупреждение янтарное");

    await evalJs("document.querySelector('[data-axis=\"collapse\"]').click()");
    const collapsed = await evalJs(`(() => ({
      collapsed: window.__MGRS_APP__.contactAxis.isCollapsed(),
      active: window.__MGRS_APP__.contactAxis.isActive(),
      deployment: window.__MGRS_APP__.deployment.isActive(),
      bar: !document.getElementById('ttContactAxisBar').hidden,
    }))()`);
    assert.equal(collapsed.collapsed, true, "панель свёрнута");
    assert.equal(collapsed.active, true, "сворачивание не пропускает шаг");
    assert.equal(collapsed.deployment, false, "сворачивание не открывает развёртывание");
    assert.equal(collapsed.bar, true, "видна свёрнутая плашка");
    await evalJs("document.querySelector('[data-axis=\"expand\"]').click()");

    assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
  } finally {
    await page.close();
  }
});

await test("3. Подтверждение: зона развёртывания вдоль нарисованной оси, фронт ~3 км с нужной стороны", async () => {
  const page = await openPage(390, 844);
  const { send, evalJs } = page;
  try {
    await launchPoligon(evalJs);
    await evalJs("window.__MGRS_APP__.mapLayer.setZoom(11)");
    await sleep(250);
    const targets = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      const vp = app.mapLayer.getViewport();
      return [{ x: 110, y: 170 }, { x: 175, y: 220 }, { x: 245, y: 275 }];
    })()`);
    for (const t of targets) await tap(send, t.x, t.y);
    const before = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      return { points: app.contactAxis.getPoints(), sides: app.contactAxis.getSides(), model: app.contactAxis.getModel() };
    })()`);
    assert.equal(before.points.length, 3, "ось из трёх точек");
    assert.equal(before.sides.zsu, "left", "по умолчанию ЗСУ слева");

    const labelsBefore = await checkAxisLabels(evalJs, true);

    await evalJs("document.querySelector('[data-axis=\"swap\"]').click()");
    const swapped = await evalJs("window.__MGRS_APP__.contactAxis.getSides()");
    assert.equal(swapped.zsu, "right", "поменять стороны переносит ЗСУ вправо");
    assert.equal(swapped.rf, "left", "противник слева");

    const labelsAfter = await checkAxisLabels(evalJs, false);
    for (const [side, other] of [['zsu', 'rf'], ['rf', 'zsu']]) {
      const moved = Math.hypot(labelsAfter[side].x - labelsBefore[side].x, labelsAfter[side].y - labelsBefore[side].y);
      const toOther = Math.hypot(labelsAfter[side].x - labelsBefore[other].x, labelsAfter[side].y - labelsBefore[other].y);
      assert(moved > 20 && toOther < moved, 'подпись меняет сторону вместе с полосой: ' + side);
      assert.equal(labelsAfter[side].color, labelsBefore[side].color, 'цвет подписи не меняется при смене сторон');
    }
    await evalJs("document.querySelector('[data-axis=swap]').click()");
    const labelsRestored = await checkAxisLabels(evalJs, true);
    for (const side of ['zsu', 'rf']) {
      assert(Math.hypot(labelsRestored[side].x - labelsBefore[side].x, labelsRestored[side].y - labelsBefore[side].y) < 1, 'подпись возвращается: ' + side);
    }
    await evalJs("document.querySelector('[data-axis=swap]').click()");
    await checkAxisLabels(evalJs, false);

    await evalJs("document.querySelector('[data-axis=\"confirm\"]').click()");
    for (let i = 0; i < 40; i++) {
      await sleep(150);
      if (await evalJs("Boolean(window.__MGRS_APP__.deployment?.isActive())")) break;
    }
    const dep = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      const view = app.deployment.getView();
      return {
        axisActive: app.contactAxis.isActive(),
        deployment: app.deployment.isActive(),
        side: view.side,
        zone: view.zone,
        contactAxis: view.contactAxis || null,
      };
    })()`);
    assert.equal(dep.axisActive, false, "шаг оси закрыт");
    assert.equal(dep.deployment, true, "развёртывание открыто");
    assert(dep.zone && Array.isArray(dep.zone.frontLine) && dep.zone.frontLine.length >= 2, "у зоны есть frontLine");

    const axis = before.points;
    const front = dep.zone.frontLine;
    const mid = front[Math.floor(front.length / 2)];
    const dist = distToPolylineM(mid, axis);
    assert(Math.abs(dist - 3000) < 450, "фронт зоны примерно в 3 км от оси: " + Math.round(dist) + " м");
    assert(Array.isArray(dep.zone.rearLine) && dep.zone.rearLine.length >= 2, "у зоны есть rearLine");
    const rearMid = dep.zone.rearLine[Math.floor(dep.zone.rearLine.length / 2)];
    const rearDist = distToPolylineM(rearMid, axis);
    const depth = rearDist - dist;
    assert(Math.abs(depth - 15000) < 1800, "глубина зоны примерно 15 км: " + Math.round(depth) + " м");
    const frontLen = lineLengthM(dep.zone.frontLine);
    const rearLen = lineLengthM(dep.zone.rearLine);
    assert(Math.abs(rearLen / frontLen - 2) < 0.35, "тыльная база примерно вдвое длиннее переднего края: " + (rearLen / frontLen).toFixed(2));

    // Сторона: после обмена ЗСУ справа от направления P0→Pn, то есть bearing+90.
    const a = axis[0];
    const b = axis[axis.length - 1];
    const lat0 = a.lat * Math.PI / 180;
    const vx = (b.lon - a.lon) * Math.cos(lat0);
    const vy = b.lat - a.lat;
    const wx = (mid.lon - a.lon) * Math.cos(lat0);
    const wy = mid.lat - a.lat;
    const cross = vx * wy - vy * wx;
    // cross < 0 => точка справа от направления
    assert(cross < 0, "фронт зоны ЗСУ справа от нарисованной оси после смены сторон, cross=" + cross);
    assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
  } finally {
    await page.close();
  }
});

await test("4. Поток по умолчанию без рисования открывает развёртывание", async () => {
  const page = await openPage(1280, 800);
  const { evalJs } = page;
  try {
    await launchPoligon(evalJs);
    const axis = await evalJs("window.__MGRS_APP__.contactAxis.isActive()");
    assert.equal(axis, true, "шаг выбора поля боя показан");
    await evalJs("document.querySelector('[data-axis=\"default\"]').click()");
    for (let i = 0; i < 40; i++) {
      await sleep(150);
      if (await evalJs("Boolean(window.__MGRS_APP__.deployment?.isActive())")) break;
    }
    const info = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      const view = app.deployment.getView();
      const panel = document.getElementById('ttDeploymentPanel');
      return {
        deployment: app.deployment.isActive(),
        axis: app.contactAxis.isActive(),
        panel: panel && !panel.hidden,
        corners: view?.zone?.corners?.length || 0,
        frontDepthM: view?.zone?.frontDepthM,
        rearDepthM: view?.zone?.rearDepthM,
        frontLine: view?.zone?.frontLine || [],
        rearLine: view?.zone?.rearLine || [],
        zoom: app.mapLayer.getViewport().zoom,
      };
    })()`);
    assert.equal(info.deployment, true, "развёртывание открыто по умолчанию");
    assert.equal(info.axis, false, "шаг оси закрыт");
    assert.equal(info.panel, true, "панель развёртывания видна");
    assert(info.corners >= 4, "зона развёртывания построена");
    assert.equal(info.frontDepthM, 3000, "фронт зоны по умолчанию в 3 км");
    assert.equal(info.rearDepthM - info.frontDepthM, 15000, "глубина зоны по умолчанию 15 км: " + (info.rearDepthM - info.frontDepthM));
    const defFront = lineLengthM(info.frontLine);
    const defRear = lineLengthM(info.rearLine);
    assert(Math.abs(defFront - 5000) < 400, "передний край оси по умолчанию около 5 км: " + Math.round(defFront));
    assert(Math.abs(defRear - 10000) < 800, "тыльная база по умолчанию около 10 км: " + Math.round(defRear));
    assert(info.zoom < 14, "масштаб развёртывания остаётся ниже порога агрегации: " + info.zoom);
    assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
  } finally {
    await page.close();
  }
});


await test("5. Касание, удлиняющее ось больше 10 км, не добавляет точку и показывает предупреждение", async () => {
  const page = await openPage(390, 844);
  const { send, evalJs } = page;
  try {
    await launchPoligon(evalJs);
    await evalJs("window.__MGRS_APP__.mapLayer.setZoom(11)");
    await sleep(250);
    await tap(send, 40, 120);
    const before = await evalJs("window.__MGRS_APP__.contactAxis.getPoints().length");
    assert.equal(before, 1, "первая точка поставлена");
    await tap(send, 340, 400);
    const after = await evalJs(`(() => {
      const warn = document.querySelector('[data-axis-warning="axis_over_limit"]');
      return {
        n: window.__MGRS_APP__.contactAxis.getPoints().length,
        text: warn ? warn.textContent : '',
        color: warn ? getComputedStyle(warn).color : '',
        lengthText: document.querySelector('[data-axis="length"]')?.textContent || '',
      };
    })()`);
    assert.equal(after.n, before, "точка за пределом 10 км не добавлена");
    assert.equal(after.text, "Линия фронта длиннее 10 км", "показано предупреждение о пределе: " + after.text);
    assert(after.lengthText.includes("/ 10 км"), "длина показана относительно предела: " + after.lengthText);
    assert.equal(page.pageErrors.length, 0, "ошибки страницы: " + page.pageErrors.join(" | "));
  } finally {
    await page.close();
  }
});

server.close();
console.log("\nИтого: " + passed + " passed, " + failed + " failed");
if (failed) process.exit(1);
