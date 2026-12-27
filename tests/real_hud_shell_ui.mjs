// tests/real_hud_shell_ui.mjs — Проверка боевой оболочки Dark Tactical Command HUD
// в headless Chrome на 390×844 и 1280×800 + проверка детерминированного src/squad_combat.js.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveSquadVolley, canSquadEngage } from "../src/squad_combat.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { createRng } from "../src/rng.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHOTS_DIR = "/tmp/mgrs-real-hud";
fs.mkdirSync(SHOTS_DIR, { recursive: true });

function assert(cond, msg) {
  if (!cond) throw new Error("ASSERT FAILED: " + msg);
}

// 1. Pure-JS deterministic test for src/squad_combat.js
{
  const pA = generatePlatoon({ side: "zsu", templateId: "mechanized_platoon", anchorMgrs: "36UUB0129709498", seed: 11 });
  const pB = generatePlatoon({ side: "rf", templateId: "mechanized_platoon", anchorMgrs: "36UUB0149709498", seed: 22 });
  const uA = { id: "a", name: "1-е ЗСУ", side: "zsu", position: { lat: 50.5945, lon: 30.1955 }, soldiers: pA.soldiers.slice(0, 6) };
  const uB = { id: "b", name: "1-я РФ", side: "rf", position: { lat: 50.5960, lon: 30.1975 }, soldiers: pB.soldiers.slice(0, 6) };
  const chk = canSquadEngage(uA, uB);
  assert(chk.ok && chk.ableShooters === 6, "canSquadEngage failed: " + JSON.stringify(chk));
  const res1 = resolveSquadVolley(uA, structuredClone(uB), { rng: createRng(777) });
  const res2 = resolveSquadVolley(uA, structuredClone(uB), { rng: createRng(777) });
  assert(res1.ok && res1.shots.length === 6, "resolveSquadVolley shots mismatch");
  assert(res1.hits === res2.hits && res1.ammoSpent === res2.ammoSpent && res1.suppressionDelta === res2.suppressionDelta, "squad_combat must be deterministic");
  console.log(`PASS  src/squad_combat.js deterministic volley (${res1.shots.length} shooters, ${res1.hits} hits, ${res1.ammoSpent} rounds)`);
}

// 2. Local static HTTP server (tracks local 404s strictly)
function contentType(file) {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".js") || file.endsWith(".mjs")) return "text/javascript; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".json")) return "application/json; charset=utf-8";
  if (file.endsWith(".svg")) return "image/svg+xml";
  if (file.endsWith(".png")) return "image/png";
  return "application/octet-stream";
}

const local404s = [];
const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
  const rel = urlPath === "/" ? "/index.html" : urlPath;
  const file = path.normalize(path.join(ROOT, rel));
  if (!file.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, buf) => {
    if (err) {
      local404s.push(urlPath);
      res.writeHead(404);
      res.end("not found");
      return;
    }
    res.writeHead(200, { "content-type": contentType(file) });
    res.end(buf);
  });
});

await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}/index.html`;

function parseRgb(str) {
  const m = String(str || "").match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}
function relLum([r, g, b]) {
  const f = (c) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function contrastRatio(fg, bg) {
  const l1 = relLum(parseRgb(fg));
  const l2 = relLum(parseRgb(bg));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}
function rectOverlapArea(a, b) {
  const x = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const y = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return x * y;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function verifyViewport(label, width, height) {
  const cdpPort = 9500 + (process.pid % 200) + (width === 390 ? 1 : 2);
  const profile = `/tmp/chrome-mgrs-hud-${process.pid}-${width}`;
  const chrome = spawn("google-chrome", [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    `--remote-debugging-port=${cdpPort}`,
    `--window-size=${width},${height}`,
    `--user-data-dir=${profile}`,
    "about:blank",
  ], { stdio: "ignore" });

  let ws;
  try {
    let page = null;
    for (let i = 0; i < 60; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
        page = list.find((t) => t.type === "page");
        if (page) break;
      } catch {}
      await sleep(150);
    }
    assert(page, `Chrome CDP did not start for ${label}`);

    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });

    let id = 0;
    const pending = new Map();
    const pageErrors = [];
    const consoleErrors = [];

    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
      if (m.method === "Runtime.exceptionThrown") {
        pageErrors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text || "exception");
      }
      if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
        const msg = m.params.args.map((a) => a.value ?? a.description).join(" ");
        if (!/opentopomap|openstreetmap|Failed to load resource/i.test(msg)) {
          consoleErrors.push(msg);
        }
      }
    };

    const send = (method, params = {}) => new Promise((r) => {
      const i = ++id;
      pending.set(i, r);
      ws.send(JSON.stringify({ id: i, method, params }));
    });
    const evalJs = async (expression) => {
      const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (r.result?.exceptionDetails) {
        throw new Error("Eval error: " + (r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text));
      }
      return r.result?.result?.value;
    };

    await send("Runtime.enable");
    await send("Page.enable");
    await send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: width <= 600,
    });
    await send("Page.navigate", { url: baseUrl });

    let ready = false;
    for (let i = 0; i < 40; i++) {
      await sleep(150);
      ready = await evalJs("Boolean(window.__MGRS_APP__)");
      if (ready) break;
    }
    assert(ready, `__MGRS_APP__ did not initialize on ${label}`);
    await sleep(300);

    // 1. Topbar height <= 72px and zero horizontal overflow
    const baseMetrics = await evalJs(`(() => {
      const topbar = document.querySelector('.tt-topbar').getBoundingClientRect();
      const sheet = document.querySelector('.tt-unit-sheet').getBoundingClientRect();
      const overflowX = document.documentElement.scrollWidth - window.innerWidth;
      return { topbarH: Math.round(topbar.height), sheetH: Math.round(sheet.height), overflowX };
    })()`);
    assert(baseMetrics.topbarH > 0 && baseMetrics.topbarH <= 72, `${label}: topbar height ${baseMetrics.topbarH}px > 72px`);
    assert(baseMetrics.overflowX <= 0, `${label}: horizontal overflow ${baseMetrics.overflowX}px`);

    // Capture baseline screenshot
    const shot1 = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(SHOTS_DIR, `hud_${width}x${height}_base.png`), Buffer.from(shot1.result.data, "base64"));

    // 2. 2-state mobile unit card (collapsed -> expanded -> collapsed)
    const sheetCheck = await evalJs(`(() => {
      const sheet = document.querySelector('.tt-unit-sheet');
      const h1 = Math.round(sheet.getBoundingClientRect().height);
      const exp1 = sheet.classList.contains('expanded');
      document.querySelector('[data-tt="more"]').click();
      const h2 = Math.round(sheet.getBoundingClientRect().height);
      const exp2 = sheet.classList.contains('expanded');
      const rosterRows = document.querySelectorAll('.mgrs-soldier-row').length;
      document.querySelector('[data-tt="more"]').click();
      const exp3 = sheet.classList.contains('expanded');
      return { h1, h2, exp1, exp2, exp3, rosterRows };
    })()`);
    assert(!sheetCheck.exp1 && sheetCheck.exp2 && !sheetCheck.exp3, `${label}: 2-state card toggle failed: ${JSON.stringify(sheetCheck)}`);
    assert(sheetCheck.h2 > sheetCheck.h1 && sheetCheck.rosterRows >= 5, `${label}: expanded card roster check failed: ${JSON.stringify(sheetCheck)}`);

    // 3. Drawers (Слои and Журнал)
    const drawerCheck = await evalJs(`(() => {
      document.querySelector('[data-tt="layersBtn"]').click();
      const layersOpen = !document.getElementById('ttLayersDrawer').hidden;
      const layerCount = document.querySelectorAll('#ttLayersDrawer .tt-layer-row').length;
      document.querySelector('[data-tt="logBtn"]').click();
      const logOpen = !document.getElementById('ttLogDrawer').hidden;
      const logCount = document.querySelectorAll('#ttLogDrawer .tt-log-item').length;
      document.querySelector('[data-tt="closeLog"]').click();
      const allClosed = document.getElementById('ttLayersDrawer').hidden && document.getElementById('ttLogDrawer').hidden;
      return { layersOpen, layerCount, logOpen, logCount, allClosed };
    })()`);
    assert(drawerCheck.layersOpen && drawerCheck.layerCount >= 5 && drawerCheck.logOpen && drawerCheck.logCount >= 1 && drawerCheck.allClosed,
      `${label}: drawers failed: ${JSON.stringify(drawerCheck)}`);

    // 4. Radial menu (unmodified ui/radial_menu.js)
    const radialCheck = await evalJs(`(() => {
      window.__MGRS_APP__.openRadialForUnit('zsu_1sq');
      const isOpen = window.__MGRS_APP__.radial.isOpen();
      const svgSectors = document.querySelectorAll('.radial-menu-root svg path, #radialMenu svg path, .rm-root svg path, svg.radial-svg path').length;
      const anyRadialDom = document.querySelectorAll('[class*="radial"], [id*="radial"]').length;
      return { isOpen, svgSectors, anyRadialDom };
    })()`);
    assert(radialCheck.isOpen, `${label}: radial menu failed to open`);
    await sleep(150);
    const shotRad = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(SHOTS_DIR, `hud_${width}x${height}_radial.png`), Buffer.from(shotRad.result.data, "base64"));
    await evalJs("window.__MGRS_APP__.radial.close()");

    // 5. Dark #info panel on empty map tap + contrast >= 7:1 + 0px overlap with #tacRightControls
    const infoCheck = await evalJs(`(() => {
      const wp = window.__MGRS_APP__.mapLayer.screenToWorld(80, 180);
      window.__MGRS_APP__.showMapInfo(wp);
      const info = document.getElementById('info');
      const zoom = document.getElementById('tacRightControls');
      const cs = getComputedStyle(info);
      const ir = info.getBoundingClientRect();
      const zr = zoom.getBoundingClientRect();
      return {
        visible: cs.display !== 'none',
        color: cs.color,
        bg: cs.backgroundColor,
        infoRect: { left: ir.left, right: ir.right, top: ir.top, bottom: ir.bottom },
        zoomRect: { left: zr.left, right: zr.right, top: zr.top, bottom: zr.bottom },
      };
    })()`);
    assert(infoCheck.visible, `${label}: #info not visible`);
    const cr = contrastRatio(infoCheck.color, infoCheck.bg);
    const overlap = rectOverlapArea(infoCheck.infoRect, infoCheck.zoomRect);
    assert(cr >= 7, `${label}: #info contrast ${cr.toFixed(2)}:1 < 7:1`);
    assert(overlap === 0, `${label}: #info overlaps #tacRightControls by ${overlap}px^2`);

    // 6. Состав: механизированный взвод ЗСУ = 3 отделения, единый светло-голубой цвет, tacticalAction
    const orgCheck = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      const zsu = app.state.units.filter((u) => u.side === 'zsu');
      const medicUnits = zsu.filter((u) => (u.soldiers || []).some((s) => s.isPlatoonMedic && s.equipment && s.equipment.clsBag)).map((u) => u.id);
      const bad = app.setUnitTacticalAction('zsu_2sq', 'not_an_action');
      const set = app.setUnitTacticalAction('zsu_2sq', 'ambush');
      const after = app.state.units.find((u) => u.id === 'zsu_2sq').tacticalAction;
      app.setUnitTacticalAction('zsu_2sq', null);
      return {
        ids: zsu.map((u) => u.id), names: zsu.map((u) => u.name), colors: zsu.map((u) => u.color),
        sizes: zsu.map((u) => (u.soldiers || []).length), medicUnits,
        actions: app.state.units.map((u) => u.tacticalAction), badRejected: bad === null, after,
        actionsList: app.tacticalActions,
      };
    })()`);
    assert(JSON.stringify(orgCheck.ids) === JSON.stringify(['zsu_1sq', 'zsu_2sq', 'zsu_3sq']), `${label}: ZSU platoon must be 3 squads: ${JSON.stringify(orgCheck)}`);
    assert(orgCheck.names.every((n, i) => n.startsWith(`${i + 1}-е отделение`)), `${label}: squad names ${JSON.stringify(orgCheck.names)}`);
    assert(new Set(orgCheck.colors).size === 1 && /^#93c5fd$/i.test(orgCheck.colors[0]), `${label}: unified friendly color ${JSON.stringify(orgCheck.colors)}`);
    assert(orgCheck.medicUnits.length === 1 && orgCheck.medicUnits[0] === 'zsu_1sq', `${label}: medic placement ${JSON.stringify(orgCheck.medicUnits)}`);
    assert(orgCheck.badRejected && orgCheck.after === 'ambush', `${label}: setUnitTacticalAction ${JSON.stringify(orgCheck)}`);
    assert(orgCheck.actionsList.length === 9, `${label}: tacticalActions list`);

    // 7. Радиальное меню задаёт tacticalAction
    const radialAction = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      app.openRadialForUnit('zsu_3sq');
      const inner = [...document.querySelectorAll('#radialMenuHost [data-sector-id], #radialMenuHost g')];
      return { open: app.radial.isOpen(), labels: [...document.querySelectorAll('#radialMenuHost text')].map((t) => t.textContent) };
    })()`);
    await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      // Вызов обработчика через клик по секторам: Оборона → Скрытно (засада)
      const clickText = (txt) => {
        const t = [...document.querySelectorAll('#radialMenuHost text')].find((n) => n.textContent.trim() === txt);
        const g = t && (t.closest('[data-id]') || t.parentElement);
        if (g) g.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        return Boolean(g);
      };
      window.__clickRadial = clickText;
      clickText('Оборона');
    })()`);
    await sleep(100);
    const ambushClick = await evalJs(`(() => { const ok = window.__clickRadial('Скрытно'); return { ok, action: window.__MGRS_APP__.state.units.find((u) => u.id === 'zsu_3sq').tacticalAction }; })()`);
    assert(ambushClick.action === 'ambush', `${label}: radial defense/stealth should set ambush ${JSON.stringify({ radialAction, ambushClick })}`);
    await evalJs(`(() => { const app = window.__MGRS_APP__; if (app.radial.isOpen()) app.radial.close(); app.setUnitTacticalAction('zsu_3sq', null); app.selectUnit('zsu_1sq'); })()`);

    // 8. Сетка 4 шкал в .tt-peek: одна/две ровные строки, без обрезки и без горизонтального переполнения
    const barsCheck = await evalJs(`(() => {
      const bars = [...document.querySelectorAll('.tt-peek .tt-bars .tt-bar')];
      const rects = bars.map((b) => b.getBoundingClientRect());
      const rows = new Set(rects.map((r) => Math.round(r.top))).size;
      const clipped = bars.filter((b) => { const l = b.querySelector('.tt-bar-label'); return l && l.scrollWidth > l.clientWidth + 1; }).map((b) => b.dataset.kind);
      const widths = rects.map((r) => Math.round(r.width));
      const cols = getComputedStyle(document.querySelector('.tt-peek .tt-bars')).gridTemplateColumns;
      const overflowX = document.documentElement.scrollWidth - window.innerWidth;
      const sheet = document.querySelector('.tt-unit-sheet');
      const sheetOverflow = sheet.scrollWidth - sheet.clientWidth;
      return { count: bars.length, rows, clipped, widths, cols, overflowX, sheetOverflow, labels: bars.map((b) => b.querySelector('.tt-bar-label')?.textContent) };
    })()`);
    assert(barsCheck.count === 4, `${label}: expected 4 bars ${JSON.stringify(barsCheck)}`);
    assert(barsCheck.rows <= 2, `${label}: bars rows ${barsCheck.rows}`);
    assert(barsCheck.clipped.length === 0, `${label}: clipped bar labels ${JSON.stringify(barsCheck)}`);
    assert(Math.max(...barsCheck.widths) - Math.min(...barsCheck.widths) <= 1, `${label}: unequal bar widths ${JSON.stringify(barsCheck)}`);
    assert(barsCheck.overflowX <= 0 && barsCheck.sheetOverflow <= 0, `${label}: overflow ${JSON.stringify(barsCheck)}`);

    // 9. CLS на обычном раненом бойце другого отделения: 2/2 → 1/2 → 0/2 через санинструктора 1-го отделения
    const clsFlow = [];
    for (const uid of ['zsu_2sq', 'zsu_3sq']) {
      const step = await evalJs(`(() => {
        const app = window.__MGRS_APP__;
        app.selectUnit('${uid}');
        app.toggleSheetExpanded(true);
        const host = document.querySelector('[data-tt="details"]');
        const before = host.querySelector('.mgrs-cls-summary')?.dataset.clsCharges;
        const btn = [...host.querySelectorAll('.mgrs-cls-btn')].find((b) => !b.disabled);
        const sid = btn?.dataset.soldierId;
        const patient = app.state.units.find((u) => u.id === '${uid}').soldiers.find((s) => s.id === sid);
        const patientIsMedic = Boolean(patient && patient.isPlatoonMedic);
        if (btn) btn.click();
        const after = document.querySelector('[data-tt="details"] .mgrs-cls-summary')?.dataset.clsCharges;
        const treated = Boolean(patient && patient.statuses.wounds.some((w) => w.clsApplied));
        const medic = app.state.units.find((u) => u.id === 'zsu_1sq').soldiers.find((s) => s.isPlatoonMedic);
        return { uid: '${uid}', sid, patientIsMedic, before, after, treated, medicCharges: medic.equipment.clsBag.chargesRemaining, log: app.state.log[app.state.log.length - 1]?.text };
      })()`);
      clsFlow.push(step);
    }
    assert(clsFlow[0].before === '2/2' && clsFlow[0].after === '1/2' && clsFlow[0].treated && !clsFlow[0].patientIsMedic, `${label}: CLS 2/2 → 1/2 failed ${JSON.stringify(clsFlow)}`);
    assert(clsFlow[1].before === '1/2' && clsFlow[1].after === '0/2' && clsFlow[1].treated && !clsFlow[1].patientIsMedic, `${label}: CLS 1/2 → 0/2 failed ${JSON.stringify(clsFlow)}`);
    const shotCls = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(SHOTS_DIR, `hud_${width}x${height}_cls.png`), Buffer.from(shotCls.result.data, "base64"));
    await evalJs(`(() => { const app = window.__MGRS_APP__; app.toggleSheetExpanded(false); app.selectUnit('zsu_1sq'); })()`);

    assert(pageErrors.length === 0, `${label}: pageErrors: ${pageErrors.join(" | ")}`);
    assert(consoleErrors.length === 0, `${label}: consoleErrors: ${consoleErrors.join(" | ")}`);

    console.log(`PASS  Chrome ${label}: header=${baseMetrics.topbarH}px (<=72), overflowX=${baseMetrics.overflowX}, card2State=OK (${sheetCheck.rosterRows} soldiers), drawers=OK, radial=OK, #info contrast=${cr.toFixed(2)}:1 overlap=${overlap}px, squads=${orgCheck.ids.join("/")}, bars=${barsCheck.cols} rows=${barsCheck.rows}, CLS ${clsFlow[0].before}→${clsFlow[0].after}→${clsFlow[1].after}, radial→ambush`);
  } finally {
    if (ws) try { ws.close(); } catch {}
    chrome.kill("SIGKILL");
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

try {
  await verifyViewport("390x844", 390, 844);
  await verifyViewport("1280x800", 1280, 800);
  assert(local404s.length === 0, "Local HTTP 404s detected: " + local404s.join(", "));
  console.log("PASS  0 local HTTP 404s across both viewports");
} finally {
  server.close();
}
