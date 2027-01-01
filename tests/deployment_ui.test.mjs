// tests/deployment_ui.test.mjs — Проверка экрана фазы развёртывания «Полигона» (390×844 и 1280×800).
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

await test("1. Статика: гигиена новых и изменённых файлов, кэш r11 сохранён", () => {
  const rnd = ["Math", "random("].join(".");
  const files = [
    "ui/deployment_ui.js",
    "ui/deployment_ui.css",
    "ui/mgrs_app.js",
    "ui/mgrs_map_layer.js",
    "index.html",
    "tests/deployment_ui.test.mjs",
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
  assert(html.includes('href="ui/deployment_ui.css?v=20270101-r20"'), "deployment_ui.css подключён с r14");
  const css = fs.readFileSync(path.join(ROOT, "ui/deployment_ui.css"), "utf8");
  assert(css.includes("-webkit-overflow-scrolling: touch"), "iOS scroll в CSS");
  assert(css.includes("overscroll-behavior: contain"), "overscroll-behavior в CSS");
  assert(css.includes("touch-action: pan-y"), "touch-action в CSS");
  assert(css.includes("backdrop-filter: blur("), "backdrop-filter на плавающей панели");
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
  const ext = path.extname(full);
  res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
  fs.createReadStream(full).pipe(res);
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const baseUrl = "http://127.0.0.1:" + port + "/index.html";

async function runViewport(label, width, height, shotName) {
  const cdpPort = 9620 + (process.pid % 150) + (width === 390 ? 1 : 2);
  const profile = "/tmp/chrome-deploy-ui-" + process.pid + "-" + width;
  const chrome = spawn("google-chrome", [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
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
    if (r.exceptionDetails) throw new Error(label + " JS error: " + JSON.stringify(r.exceptionDetails));
    return r.result?.value;
  };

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
    assert(page, label + ": Chrome CDP не запустился");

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
      width,
      height,
      deviceScaleFactor: width <= 420 ? 2 : 1,
      mobile: width <= 420,
    });
    await send("Page.navigate", { url: baseUrl });
    for (let i = 0; i < 60; i++) {
      await sleep(150);
      if (await evalJs("Boolean(window.__MGRS_APP__)")) break;
    }
    await sleep(300);

    // Запускаем «Полигон» через штатное окно настройки.
    await evalJs(`(() => {
      window.__MGRS_APP__.poligon.open();
      const btn = document.querySelector('#ttPoligonModal [data-pg="start"]');
      if (!btn) throw new Error('Кнопка запуска Полигона не найдена');
      btn.click();
    })()`);
    for (let i = 0; i < 60; i++) {
      await sleep(150);
      if (await evalJs("Boolean(window.__MGRS_APP__.contactAxis?.isActive())")) {
      await evalJs("document.querySelector('[data-axis=default]')?.click()");
    }
    if (await evalJs("Boolean(window.__MGRS_APP__.deployment?.isActive())")) break;
    }
    await sleep(450);

    // Снимок экрана фазы развёртывания.
    const shot = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(SHOTS_DIR, shotName), Buffer.from(shot.data, "base64"));

    // 1. Проверка стилей панели, прокрутки, backdrop-filter, отсутствия blur у Layers и отсутствия данных противника.
    const initial = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      const panel = document.getElementById('ttDeploymentPanel');
      const body = panel?.querySelector('[data-dep="body"]');
      const layers = document.getElementById('ttLayersDrawer');
      const pStyle = getComputedStyle(panel);
      const bStyle = getComputedStyle(body);
      const lStyle = layers ? getComputedStyle(layers) : null;
      const view = app.deployment.getView();
      const overlay = app.mapLayer.getDeploymentOverlay();
      const drawn = app.mapLayer.getVisibleUnits();
      const domText = panel.textContent || '';
      return {
        active: app.deployment.isActive(),
        turn: app.state.turn,
        panelVisible: !panel.hidden && panel.getBoundingClientRect().height > 100,
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
        panelBlur: pStyle.backdropFilter || pStyle.webkitBackdropFilter || '',
        layersBlur: lStyle ? (lStyle.backdropFilter || lStyle.webkitBackdropFilter || 'none') : 'none',
        bodyOverflowY: bStyle.overflowY,
        bodyOverscroll: bStyle.overscrollBehaviorY || bStyle.overscrollBehavior || '',
        bodyTouchAction: bStyle.touchAction,
        frontDepthM: view.zone.frontDepthM,
        zoneCorners: view.zone.corners.length,
        overlaySide: overlay?.side,
        drawnCount: drawn.length,
        drawnEnemyCount: drawn.filter((u) => u.side !== view.side).length,
        stateEnemyCount: (app.state.units || []).filter((u) => u.side !== view.side).length,
        hasEnemyWord: /противник|враг|тёмно-синие|rf_/i.test(domText),
        templates: view.templates,
      };
    })()`);

    assert.equal(initial.active, true, label + ": фаза развёртывания активна");
    assert.equal(initial.turn, 0, label + ": до хода 1 (turn=0)");
    assert.equal(initial.panelVisible, true, label + ": панель видна");
    assert(initial.overflowX <= 1, label + ": нет горизонтального переполнения: " + initial.overflowX);
    assert(initial.panelBlur.includes("blur"), label + ": плавающая панель с backdrop blur: " + initial.panelBlur);
    assert.equal(initial.layersBlur, "none", label + ": папка «Слои» без blur: " + initial.layersBlur);
    assert(initial.bodyOverflowY === "auto" || initial.bodyOverflowY === "scroll", label + ": прокрутка тела панели");
    assert(initial.bodyOverscroll.includes("contain"), label + ": overscroll-behavior contain");
    assert(initial.bodyTouchAction.includes("pan-y"), label + ": touch-action pan-y");
    assert.equal(initial.frontDepthM, 3000, label + ": 3 км от оси ЛБС");
    assert.equal(initial.zoneCorners, 4, label + ": 4 угла зоны");
    assert.equal(initial.overlaySide, "zsu", label + ": на карте только зона стороны игрока");
    assert(initial.drawnCount > 0 && initial.drawnEnemyCount === 0, label + ": на карте только свои отряды");
    assert.equal(initial.stateEnemyCount, 0, label + ": в state нет отрядов противника во время развёртывания");
    assert.equal(initial.hasEnemyWord, false, label + ": в DOM панели нет данных о противнике");

    // 2. Переключение шаблона на всех уровнях (1 / 2 эшелона) обновляет позиции в своей зоне.
    const tplCheck = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      const beforePos = app.deployment.getView().units.map((u) => u.id + ':' + u.position.lat + ',' + u.position.lon).join('|');
      document.querySelector('[data-dep-level="platoon"][data-dep-template="line"]').click();
      document.querySelector('[data-dep-level="company"][data-dep-template="line"]').click();
      document.querySelector('[data-dep-level="battalion"][data-dep-template="line"]').click();
      const v = app.deployment.getView();
      const afterPos = v.units.map((u) => u.id + ':' + u.position.lat + ',' + u.position.lon).join('|');
      const allInside = v.units.every((u) => u.local.depthM >= v.zone.frontDepthM - 2 && u.local.depthM <= v.zone.rearDepthM + 2);
      return { templates: v.templates, changed: beforePos !== afterPos, allInside };
    })()`);
    assert.deepEqual(tplCheck.templates, { battalion: "line", company: "line", platoon: "line" }, label + ": шаблоны выбраны");
    assert.equal(tplCheck.changed, true, label + ": авторасстановка обновилась");
    assert.equal(tplCheck.allInside, true, label + ": все свои отряды внутри своей зоны");

    // 3. Сворачивание / разворачивание не пропускает развёртывание.
    const collapseCheck = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      document.querySelector('[data-dep="collapse"]').click();
      const c = {
        active: app.deployment.isActive(),
        collapsed: app.deployment.isCollapsed(),
        panelHidden: document.getElementById('ttDeploymentPanel').hidden,
        barVisible: !document.getElementById('ttDeploymentBar').hidden,
      };
      document.querySelector('[data-dep="expand"]').click();
      const e = {
        active: app.deployment.isActive(),
        collapsed: app.deployment.isCollapsed(),
        panelVisible: !document.getElementById('ttDeploymentPanel').hidden,
        barHidden: document.getElementById('ttDeploymentBar').hidden,
      };
      return { c, e };
    })()`);
    assert(collapseCheck.c.active && collapseCheck.c.collapsed && collapseCheck.c.panelHidden && collapseCheck.c.barVisible, label + ": сворачивание");
    assert(collapseCheck.e.active && !collapseCheck.e.collapsed && collapseCheck.e.panelVisible && collapseCheck.e.barHidden, label + ": разворачивание");

    // 4. Перетаскивание на карте (touch/mouse) по своему отряду двигает отряд (не панорамирует карту),
    //    а перетаскивание по пустой карте панорамирует карту; нарушение нормы предупреждает, но не блокирует;
    //    выход за зону отклоняется по API.
    // Сначала свернём панель, чтобы карта была полностью свободна для жестов.
    await evalJs(`document.querySelector('[data-dep="collapse"]').click()`);
    await sleep(150);

    const dragTarget = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      const view = app.deployment.getView();
      // Выбираем наиболее уединённый свой отряд и приближаем карту, чтобы хит-тест попал точно в него.
      let u = view.units[0];
      let bestMinD = -1;
      for (const a of view.units) {
        let minD = Infinity;
        for (const b of view.units) {
          if (a.id === b.id) continue;
          const d = Math.hypot(a.position.lat - b.position.lat, a.position.lon - b.position.lon);
          if (d < minD) minD = d;
        }
        if (minD > bestMinD) { bestMinD = minD; u = a; }
      }
      app.mapLayer.setZoom(15);
      app.mapLayer.centerOn(u.position.lat, u.position.lon);
      const vp = app.mapLayer.getViewport();
      const pt = vp.worldToScreen(u.position.lat, u.position.lon);
      const rect = document.getElementById('map').getBoundingClientRect();
      const c = view.zone.corners;
      const mid = { lat: (c[0].lat + c[1].lat + c[2].lat + c[3].lat) / 4, lon: (c[0].lon + c[1].lon + c[2].lon + c[3].lon) / 4 };
      const midPt = vp.worldToScreen(mid.lat, mid.lon);
      const dx = midPt.x - pt.x;
      const dy = midPt.y - pt.y;
      const len = Math.max(1, Math.hypot(dx, dy));
      const tx = pt.x + (dx / len) * 60;
      const ty = pt.y + (dy / len) * 60;
      return {
        unitId: u.id,
        before: u.position,
        sx: rect.left + pt.x,
        sy: rect.top + pt.y,
        tx: rect.left + tx,
        ty: rect.top + ty,
        mapCenterBefore: { lat: vp.centerLat, lon: vp.centerLon },
        emptyX: rect.left + Math.round(rect.width * 0.72),
        emptyY: rect.top + 115,
      };
    })()`);

    // Жест перетаскивания по отряду (touch на 390×844, mouse на 1280×800).
    if (width <= 420) {
      await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: dragTarget.sx, y: dragTarget.sy, radiusX: 8, radiusY: 8, force: 1, id: 1 }] });
      await sleep(30);
      await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: dragTarget.tx, y: dragTarget.ty, radiusX: 8, radiusY: 8, force: 1, id: 1 }] });
      await sleep(30);
      await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    } else {
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x: dragTarget.sx, y: dragTarget.sy, button: "left", clickCount: 1 });
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: dragTarget.tx, y: dragTarget.ty, button: "left", buttons: 1 });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: dragTarget.tx, y: dragTarget.ty, button: "left", clickCount: 1 });
    }
    await sleep(200);

    const afterDrag = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      const vp = app.mapLayer.getViewport();
      const u = app.deployment.getView().units.find((x) => x.id === ${JSON.stringify(dragTarget.unitId)});
      return {
        pos: u.position,
        manuallyMoved: u.manuallyMoved,
        centerAfter: { lat: vp.centerLat, lon: vp.centerLon },
      };
    })()`);
    assert.equal(afterDrag.manuallyMoved, true, label + ": отряд перетащен на карте");
    assert(Math.abs(afterDrag.pos.lat - dragTarget.before.lat) > 1e-5 || Math.abs(afterDrag.pos.lon - dragTarget.before.lon) > 1e-5, label + ": координаты отряда изменились");
    assert(Math.abs(afterDrag.centerAfter.lat - dragTarget.mapCenterBefore.lat) < 1e-6, label + ": карта не сдвинулась при перетаскивании отряда");

    // Перетаскивание по пустой карте должно панорамировать карту.
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: dragTarget.emptyX, y: dragTarget.emptyY, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: dragTarget.emptyX + 60, y: dragTarget.emptyY + 40, button: "left", buttons: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: dragTarget.emptyX + 60, y: dragTarget.emptyY + 40, button: "left", clickCount: 1 });
    await sleep(150);
    const panAfter = await evalJs("(() => { const vp = window.__MGRS_APP__.mapLayer.getViewport(); return { lat: vp.centerLat, lon: vp.centerLon }; })()");
    assert(Math.abs(panAfter.lat - afterDrag.centerAfter.lat) > 1e-5 || Math.abs(panAfter.lon - afterDrag.centerAfter.lon) > 1e-5, label + ": панорамирование пустой карты работает");

    // Проверка нарушения нормы (сдвиг в дальний угол своей зоны: предупреждение есть, перемещение НЕ блокируется)
    // и выхода за зону (API отклоняет).
    await evalJs(`document.querySelector('[data-dep="expand"]').click()`);
    await sleep(100);
    const normAndOut = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      const v = app.deployment.getView();
      const u = v.units.find((x) => x.echelon === 'squad') || v.units[0];
      // Внутренняя точка около дальнего угла зоны (90% к углу 3 от центра зоны) — гарантированно в зоне и далеко от соседей.
      const c = v.zone.corners;
      const mid = { lat: (c[0].lat + c[1].lat + c[2].lat + c[3].lat) / 4, lon: (c[0].lon + c[1].lon + c[2].lon + c[3].lon) / 4 };
      const farIn = { lat: mid.lat + (c[3].lat - mid.lat) * 0.85, lon: mid.lon + (c[3].lon - mid.lon) * 0.85 };
      const moveWarn = app.deployment.moveUnit(u.id, farIn);
      const warnText = document.querySelector('[data-dep="warnings"]')?.textContent || '';
      const warnClass = document.querySelector('[data-dep="warnings"]')?.className || '';
      const posAfterWarn = app.deployment.getView().units.find((x) => x.id === u.id).position;
      // Вне зоны: центр оси соприкосновения (в 3 км перед зоной).
      const outPos = v.contactAxis.center;
      const moveOut = app.deployment.moveUnit(u.id, outPos);
      const errText = document.querySelector('[data-dep="error"]')?.textContent || '';
      const posAfterOut = app.deployment.getView().units.find((x) => x.id === u.id).position;
      return {
        unitId: u.id,
        warnOk: moveWarn.ok,
        warnCount: (moveWarn.check?.warnings || []).length,
        warnClass,
        warnText,
        posAfterWarn,
        outOk: moveOut.ok,
        outReason: moveOut.reasonRu,
        errText,
        posAfterOut,
      };
    })()`);
    assert.equal(normAndOut.warnOk, true, label + ": нарушение нормы не блокирует перемещение");
    assert(normAndOut.warnCount > 0 && normAndOut.warnClass.includes("warn"), label + ": показано предупреждение по норме");
    assert.equal(normAndOut.outOk, false, label + ": выход за зону отклонён по API");
    assert(normAndOut.errText.includes("вне зоны"), label + ": показано сообщение о выходе за зону: " + normAndOut.errText);
    assert.deepEqual(normAndOut.posAfterOut, normAndOut.posAfterWarn, label + ": при выходе за зону позиция не изменилась");

    // 5. Нажатие «Начать бой» вызывает commitDeployment и запускает ход 1.
    await evalJs(`document.querySelector('[data-dep="start"]').click()`);
    await sleep(300);
    const battle = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      const u = (app.state.units || []).find((x) => x.id === ${JSON.stringify(normAndOut.unitId)});
      const rfCount = (app.state.units || []).filter((x) => x.side === 'rf').length;
      const zsuCount = (app.state.units || []).filter((x) => x.side === 'zsu').length;
      return {
        deployActive: app.deployment.isActive(),
        panelHidden: document.getElementById('ttDeploymentPanel').hidden,
        bodyHasClass: document.body.classList.contains('deployment-active'),
        turn: app.state.turn,
        zsuCount,
        rfCount,
        movedUnitPos: u?.position || null,
      };
    })()`);
    assert.equal(battle.deployActive, false, label + ": фаза развёртывания завершена");
    assert.equal(battle.panelHidden, true, label + ": панель скрыта");
    assert.equal(battle.bodyHasClass, false, label + ": класс deployment-active снят");
    assert.equal(battle.turn, 1, label + ": запущен ход 1");
    assert(battle.zsuCount > 0 && battle.rfCount > 0, label + ": обе стороны в бою после старта");
    assert(
      Math.abs(battle.movedUnitPos.lat - normAndOut.posAfterWarn.lat) < 1e-4 &&
      Math.abs(battle.movedUnitPos.lon - normAndOut.posAfterWarn.lon) < 1e-4,
      label + ": ручная позиция перенесена в ход 1",
    );
    assert.equal(pageErrors.length, 0, label + ": без ошибок страницы: " + pageErrors.join(" | "));
  } finally {
    if (ws) try { ws.close(); } catch {}
    chrome.kill("SIGKILL");
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
}

try {
  await test("2. Chrome 390×844: развёртывание, шаблоны, перетаскивание, нормы, ФОВ и старт боя", () =>
    runViewport("390x844", 390, 844, "deploy-390x844.png"));
  await test("3. Chrome 1280×800: развёртывание, шаблоны, перетаскивание, нормы, ФОВ и старт боя", () =>
    runViewport("1280x800", 1280, 800, "deploy-1280x800.png"));
} finally {
  server.close();
}

console.log("\ndeployment_ui: " + passed + " passed, " + failed + " failed");
if (failed) process.exit(1);
