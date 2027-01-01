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
// requirement change 2027-01-01 06:23: higher-HQ grants are disabled; only the selected battalion's TOE is available
const hqRefusalRu = JSON.parse(fs.readFileSync(path.join(ROOT, "data/orbat_catalog.json"), "utf8")).higherHqSupport.refusalReasonsRu.notInStructure;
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
  await send("Page.addScriptToEvaluateOnNewDocument", { source: "(() => { const native = window.fetch.bind(window); window.__BT_BLOCKED__ = []; window.fetch = function(input, init) { const url = String(input && input.url ? input.url : input); let abs = null; try { abs = new URL(url, location.href); } catch {} if (!abs || abs.origin === location.origin || url.startsWith('data:') || url.startsWith('blob:')) return native(input, init); window.__BT_BLOCKED__.push(url); return Promise.reject(new Error('blocked external fetch')); }; })();" });

    await send("Page.enable");
    await send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: width <= 600,
    });
    if (width <= 600) {
      await send("Emulation.setTouchEmulationEnabled", {
        enabled: true,
        maxTouchPoints: 5,
      });
    }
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
        infoText: info.textContent || '',
        color: cs.color,
        bg: cs.backgroundColor,
        infoRect: { left: ir.left, right: ir.right, top: ir.top, bottom: ir.bottom },
        zoomRect: { left: zr.left, right: zr.right, top: zr.top, bottom: zr.bottom },
      };
    })()`);
    assert(infoCheck.visible, `${label}: #info not visible`);
    assert(infoCheck.infoText.trim().length > 0 && !infoCheck.infoText.includes("NaN"),
      `${label}: #info contains NaN or is empty: ${JSON.stringify(infoCheck.infoText)}`);
    assert(/UTM:\s*(?:\d+[NS]\s+)?\d+E\s*\/\s*\d+N/.test(infoCheck.infoText),
      `${label}: #info missing numeric UTM coordinates: ${JSON.stringify(infoCheck.infoText)}`);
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
    assert(orgCheck.actionsList.length === 10, `${label}: tacticalActions list`);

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
      const bars = [...document.querySelectorAll('.tt-peek .tt-bars .tt-bar')].filter((b) => getComputedStyle(b).display !== 'none');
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
    assert(barsCheck.count === 3 && !barsCheck.labels.includes('Топливо'), `${label}: expected 3 visible bars (no Fuel for pure infantry) ${JSON.stringify(barsCheck)}`);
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


    // 10. Векторные SVG-иконки действий из renderActionSvg в радиальном меню и карточке отряда
    const actionIconsCheck = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      app.selectUnit('zsu_1sq');
      app.toggleSheetExpanded(true);
      const btns = [...document.querySelectorAll('#ttHudRoot .mgrs-action-btn[data-tactical-action]')];
      const cardActions = btns.map((b) => {
        const svg = b.querySelector('svg[data-symbol-id][data-action]');
        const r = b.getBoundingClientRect();
        return {
          key: b.dataset.tacticalAction,
          hasSvg: !!svg,
          symbolId: svg?.getAttribute('data-symbol-id') || null,
          primitives: svg ? svg.querySelectorAll('path, line, polyline, polygon, circle, rect').length : 0,
          w: Math.round(r.width),
          h: Math.round(r.height),
        };
      });
      const overflowExpanded = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
      return { count: btns.length, cardActions, overflowExpanded };
    })()`);
    assert(actionIconsCheck.count === 9, `${label}: expected 9 action buttons in unit card, got ${actionIconsCheck.count}`);
    assert(actionIconsCheck.cardActions.every((a) => a.hasSvg && a.primitives > 0 && a.w >= 44 && a.h >= 44),
      `${label}: invalid card action SVG/touch target ${JSON.stringify(actionIconsCheck.cardActions)}`);
    assert(actionIconsCheck.overflowExpanded === 0, `${label}: expanded card horizontal overflow=${actionIconsCheck.overflowExpanded}px`);

    const shotsActionDir = "/tmp/mgrs-action-icons";
    fs.mkdirSync(shotsActionDir, { recursive: true });
    await sleep(100);
    const shotCardActions = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(shotsActionDir, `card_actions_${width}x${height}.png`), Buffer.from(shotCardActions.result.data, "base64"));

    // Проверка SVG-иконок в секторах внешнего кольца радиального меню (Манёвр, Огонь, Оборона)
    const radialSvgCheck = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      app.toggleSheetExpanded(false);
      const found = {};
      for (const innerId of ['maneuver', 'fire', 'defense']) {
        app.openRadialForUnit('zsu_1sq');
        const innerG = document.querySelector('#radialMenuHost .radial-sector[data-radial-id="' + innerId + '"]');
        if (innerG) innerG.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        const outerSvgs = [...document.querySelectorAll('#radialMenuHost .radial-sector.outer svg.radial-action-svg')];
        found[innerId] = outerSvgs.map((s) => ({
          action: s.getAttribute('data-action'),
          symbolId: s.getAttribute('data-symbol-id'),
          primitives: s.querySelectorAll('path, line, polyline, polygon, circle, rect').length,
          w: Number(s.getAttribute('width')),
          h: Number(s.getAttribute('height')),
        }));
      }
      return found;
    })()`);
    const allRadialSvgs = [...(radialSvgCheck.maneuver || []), ...(radialSvgCheck.fire || []), ...(radialSvgCheck.defense || [])];
    assert(allRadialSvgs.length === 10, `${label}: expected 10 outer radial SVG action icons, got ${allRadialSvgs.length} ${JSON.stringify(radialSvgCheck)}`);
    assert(allRadialSvgs.every((s) => s.symbolId && s.primitives > 0 && s.w >= 20 && s.h >= 20),
      `${label}: invalid radial SVG icons ${JSON.stringify(allRadialSvgs)}`);
    await sleep(100);
    const shotRadSvg = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(shotsActionDir, `radial_defense_svg_${width}x${height}.png`), Buffer.from(shotRadSvg.result.data, "base64"));
    await evalJs("window.__MGRS_APP__.radial.close()");

    // 11. Сектор засады (ambush): инициализация 60°, переориентация тапом по карте и setUnitAmbushSector
    const ambushSectorCheck = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      app.selectUnit('zsu_1sq');
      const u = app.setUnitTacticalAction('zsu_1sq', 'ambush', { promptOrient: true });
      const initArc = u.sectorArcDeg;
      const initBearing = u.sectorBearingDeg;
      const promptVisible = getComputedStyle(document.getElementById('radialPromptPill')).display !== 'none';
      // Симулируем тап строго к востоку от позиции юнита
      const vp = app.mapLayer.getViewport();
      const uPt = vp.worldToScreen(u.position.lat, u.position.lon);
      const eastX = Math.min(window.innerWidth - 20, uPt.x + 80);
      const eastY = uPt.y;
      const canvas = document.getElementById('map');
      const rect = canvas.getBoundingClientRect();
      const cx = rect.left + eastX;
      const cy = rect.top + eastY;
      canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: cx, clientY: cy, pointerId: 1, isPrimary: true, button: 0 }));
      canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: cx, clientY: cy, pointerId: 1, isPrimary: true, button: 0 }));
      const afterTapBearing = u.sectorBearingDeg;
      const promptHiddenAfter = getComputedStyle(document.getElementById('radialPromptPill')).display === 'none';
      app.setUnitAmbushSector('zsu_1sq', { bearingDeg: 405, arcDeg: 90 });
      const apiBearing = u.sectorBearingDeg;
      const apiArc = u.sectorArcDeg;
      return { initArc, initBearing, promptVisible, afterTapBearing, promptHiddenAfter, apiBearing, apiArc };
    })()`);
    assert(ambushSectorCheck.initArc === 60 && Number.isFinite(ambushSectorCheck.initBearing),
      `${label}: ambush init failed ${JSON.stringify(ambushSectorCheck)}`);
    assert(ambushSectorCheck.promptVisible && ambushSectorCheck.promptHiddenAfter,
      `${label}: ambush prompt lifecycle failed ${JSON.stringify(ambushSectorCheck)}`);
    assert(Math.abs(ambushSectorCheck.afterTapBearing - 90) <= 5,
      `${label}: ambush tap east expected ~90°, got ${ambushSectorCheck.afterTapBearing}`);
    assert(ambushSectorCheck.apiBearing === 45 && ambushSectorCheck.apiArc === 90,
      `${label}: setUnitAmbushSector normalization failed ${JSON.stringify(ambushSectorCheck)}`);

    // 12. Сектор наблюдения (observationSector): API + переориентация тапом по карте + очистка
    const obsSectorCheck = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      const u = app.setUnitObservationSector('zsu_1sq', { bearingDeg: 215, arcDeg: 90, rangeM: 850 });
      const setObj = { ...u.observationSector };
      app.beginObservationOrientation('zsu_1sq');
      const promptVisible = getComputedStyle(document.getElementById('radialPromptPill')).display !== 'none';
      const vp = app.mapLayer.getViewport();
      const uPt = vp.worldToScreen(u.position.lat, u.position.lon);
      // Тап к югу от юнита
      const southX = uPt.x;
      const southY = Math.min(window.innerHeight - 160, uPt.y + 70);
      const canvas = document.getElementById('map');
      const rect = canvas.getBoundingClientRect();
      const cx = rect.left + southX;
      const cy = rect.top + southY;
      canvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: cx, clientY: cy, pointerId: 2, isPrimary: true, button: 0 }));
      canvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: cx, clientY: cy, pointerId: 2, isPrimary: true, button: 0 }));
      const afterTap = { ...u.observationSector };
      // Снимем скриншот раскрытой карточки с активными секторами
      app.toggleSheetExpanded(true);
      return { setObj, promptVisible, afterTap };
    })()`);
    assert(obsSectorCheck.setObj.bearingDeg === 215 && obsSectorCheck.setObj.arcDeg === 90 && obsSectorCheck.setObj.rangeM === 850,
      `${label}: setUnitObservationSector failed ${JSON.stringify(obsSectorCheck)}`);
    assert(obsSectorCheck.promptVisible && Math.abs(obsSectorCheck.afterTap.bearingDeg - 180) <= 5 && obsSectorCheck.afterTap.rangeM >= 150,
      `${label}: observation tap south expected ~180°, got ${JSON.stringify(obsSectorCheck)}`);
    await sleep(100);
    const shotSectors = await send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(shotsActionDir, `card_sectors_${width}x${height}.png`), Buffer.from(shotSectors.result.data, "base64"));

    const obsCleared = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      app.setUnitObservationSector('zsu_1sq', null);
      app.setUnitTacticalAction('zsu_1sq', null);
      app.toggleSheetExpanded(false);
      return app.state.units.find((u) => u.id === 'zsu_1sq').observationSector;
    })()`);
    assert(obsCleared === null, `${label}: clearing observationSector failed`);

    // 11. P1: запись обычного маршрута на unit.route → Приказы: 0/3 → 1/3 + статус «Маршрут» + сброс
    const p1Check = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      app.selectUnit('zsu_1sq');
      app.toggleSheetExpanded(false);
      const orders0 = document.querySelector('[data-tt="orders"]')?.textContent?.trim();
      const origPos = { ...app.state.units.find((u) => u.id === 'zsu_1sq').position };
      app.setUnitRoute('zsu_1sq', [{ lat: origPos.lat + 0.0012, lon: origPos.lon + 0.0015 }]);
      const u1 = app.state.units.find((u) => u.id === 'zsu_1sq');
      const routeLen = Array.isArray(u1.route) ? u1.route.length : (u1.route?.points?.length || 0);
      const orders1 = document.querySelector('[data-tt="orders"]')?.textContent?.trim();
      const status1 = document.querySelector('[data-tt="status"]')?.textContent?.trim();
      app.setUnitRoute('zsu_1sq', null);
      const routeAfterClear = u1.route;
      const ordersClear = document.querySelector('[data-tt="orders"]')?.textContent?.trim();
      return { orders0, routeLen, orders1, status1, routeAfterClear, ordersClear };
    })()`);
    assert(p1Check.orders0 === 'Приказы: 0/3', `${label}: expected Приказы: 0/3 initially, got ${JSON.stringify(p1Check)}`);
    assert(p1Check.routeLen >= 2, `${label}: expected >=2 route points on unit.route, got ${JSON.stringify(p1Check)}`);
    assert(p1Check.orders1 === 'Приказы: 1/3', `${label}: expected Приказы: 1/3 after route, got ${JSON.stringify(p1Check)}`);
    assert(p1Check.status1 && p1Check.status1.includes('Маршрут'), `${label}: expected Маршрут status, got ${JSON.stringify(p1Check)}`);
    assert(p1Check.routeAfterClear === null && p1Check.ordersClear === 'Приказы: 0/3', `${label}: clearing route failed ${JSON.stringify(p1Check)}`);

    // 12. P0: история ходов, откат на ход 1, экспорт/импорт JSON, контролы в #ttLogDrawer без переполнения
    const p0Check = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      const startTurns = app.history.listTurns();
      const u1 = app.state.units.find((u) => u.id === 'zsu_1sq');
      const posTurn1 = { ...u1.position };
      app.setUnitRoute('zsu_1sq', [{ lat: posTurn1.lat + 0.0011, lon: posTurn1.lon + 0.0014 }]);
      document.querySelector('[data-tt="endBtn"]').click();
      const preTurnOpen = !document.getElementById('ttPreTurnModal')?.hidden;
      if (preTurnOpen) document.querySelector('[data-tt="confirmEndTurn"]').click();
      const afterEndTurns = app.history.listTurns();
      const turnAfterEnd = app.state.turn;
      const posTurn2 = { ...app.state.units.find((u) => u.id === 'zsu_1sq').position };
      const unitAfterAdvance = app.state.units.find((u) => u.id === 'zsu_1sq');
      const routeStillPresent = unitAfterAdvance.route != null;
      const haltedBySopAfterTurn = unitAfterAdvance.haltedBySop;
      const ordersAfterAdvance = document.querySelector('[data-tt="orders"]')?.textContent?.trim();

      // Открываем шторку журнала с панелью «История и сохранение»
      app.setDrawer('log');
      const drawer = document.getElementById('ttLogDrawer');
      const histBox = drawer.querySelector('[data-tt="historyBox"]');
      const drawerOverflowX = drawer.scrollWidth - drawer.clientWidth;
      const docOverflowX = document.documentElement.scrollWidth - window.innerWidth;
      const topbarH = Math.round(document.querySelector('.tt-topbar').getBoundingClientRect().height);
      const hasExportBtn = !!histBox.querySelector('[data-history-action="export"]');
      const hasImportBtn = !!histBox.querySelector('[data-history-action="import"]');
      const hasResetBtn = !!histBox.querySelector('[data-history-action="reset"]');
      const rowCount = histBox.querySelectorAll('[data-history-turn]').length;

      // Экспорт JSON (на ходе 2)
      const exported = app.history.exportSaveJson();

      // Откат на ход 1 через кнопку в UI
      histBox.querySelector('[data-rewind-turn="1"]').click();
      const turnAfterRewind = app.state.turn;
      const posAfterRewind = { ...app.state.units.find((u) => u.id === 'zsu_1sq').position };

      // Сброс партии и импорт JSON обратно
      app.history.resetCampaign();
      const turnsAfterReset = app.history.listTurns().length;
      app.history.importSaveJson(exported);
      const turnsAfterImport = app.history.listTurns().length;
      const turnAfterImport = app.state.turn;
      const posAfterImport = { ...app.state.units.find((u) => u.id === 'zsu_1sq').position };

      // Возврат в чистое состояние и закрытие шторки
      app.history.resetCampaign();
      app.setDrawer(null);

      return {
        startCount: startTurns.length,
        afterEndCount: afterEndTurns.length,
        turnAfterEnd,
        movedOnTurn2: Math.hypot(posTurn2.lat - posTurn1.lat, posTurn2.lon - posTurn1.lon) > 0.0005,
        routeStillPresent,
        haltedBySop: haltedBySopAfterTurn,
        ordersAfterAdvance,
        drawerOverflowX,
        docOverflowX,
        topbarH,
        hasExportBtn,
        hasImportBtn,
        hasResetBtn,
        rowCount,
        exportedLen: exported.length,
        turnAfterRewind,
        restoredPos1: Math.hypot(posAfterRewind.lat - posTurn1.lat, posAfterRewind.lon - posTurn1.lon) < 1e-6,
        turnsAfterReset,
        turnsAfterImport,
        turnAfterImport,
        restoredPos2: Math.hypot(posAfterImport.lat - posTurn2.lat, posAfterImport.lon - posTurn2.lon) < 1e-6,
      };
    })()`);
    assert(p0Check.startCount === 1 && p0Check.afterEndCount === 2 && p0Check.turnAfterEnd === 2, `${label}: P0 turn snapshot failed ${JSON.stringify(p0Check)}`);
    assert(p0Check.movedOnTurn2 && p0Check.routeStillPresent && /контакт/.test(String(p0Check.haltedBySop ?? '')) && p0Check.ordersAfterAdvance === 'Приказы: 1/3', `${label}: P1 route execution on turn end failed ${JSON.stringify(p0Check)}`);
    assert(p0Check.hasExportBtn && p0Check.hasImportBtn && p0Check.hasResetBtn && p0Check.rowCount === 2, `${label}: P0 history UI missing controls ${JSON.stringify(p0Check)}`);
    assert(p0Check.drawerOverflowX <= 0 && p0Check.docOverflowX <= 0 && p0Check.topbarH <= 72, `${label}: P0 overflow/header ${JSON.stringify(p0Check)}`);
    assert(p0Check.turnAfterRewind === 1 && p0Check.restoredPos1, `${label}: P0 rewind to turn 1 failed ${JSON.stringify(p0Check)}`);
    assert(p0Check.turnsAfterReset === 1 && p0Check.turnsAfterImport === 2 && p0Check.turnAfterImport === 2 && p0Check.restoredPos2, `${label}: P0 export/import failed ${JSON.stringify(p0Check)}`);

    // 13. P2: легенда-тултип (наведение на десктопе / долгий тап >=450 мс на мобильном) в границах экрана
    const p2UnitCheck = await evalJs(`(async () => {
      const app = window.__MGRS_APP__;
      const canvas = document.getElementById('map');
      const rect = canvas.getBoundingClientRect();
      const u = app.state.units.find((x) => x.id === 'zsu_1sq');
      const vp = app.mapLayer.getViewport();
      const pt = vp.worldToScreen(u.position.lat, u.position.lon);
      const clientX = rect.left + pt.x;
      const clientY = rect.top + pt.y;
      const isMobile = window.innerWidth < 700;
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));

      if (isMobile) {
        canvas.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 91, pointerType: 'touch', clientX, clientY, bubbles: true }));
        await wait(520);
      } else {
        canvas.dispatchEvent(new PointerEvent('pointermove', { pointerId: 91, pointerType: 'mouse', clientX, clientY, bubbles: true }));
        await wait(260);
      }

      const tip = document.querySelector('[data-legend-tooltip="1"]');
      const visible = !!(tip && app.legendTooltip.isVisible() && getComputedStyle(tip).display !== 'none');
      const r = tip ? tip.getBoundingClientRect() : null;
      const inBounds = !!(r && r.width > 20 && r.height > 20 && r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth + 0.5 && r.bottom <= window.innerHeight + 0.5);
      const kind = tip?.getAttribute('data-legend-kind');
      const radialOpenDuringTooltip = app.radial.isOpen();

      if (isMobile) {
        window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 91, pointerType: 'touch', clientX, clientY, bubbles: true }));
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      } else {
        canvas.dispatchEvent(new PointerEvent('pointerleave', { pointerId: 91, pointerType: 'mouse', clientX: 0, clientY: 0, bubbles: false }));
      }
      const hiddenAfter = !app.legendTooltip.isVisible();
      return { isMobile, visible, inBounds, kind, radialOpenDuringTooltip, hiddenAfter, rect: r ? { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom) } : null };
    })()`);
    assert(p2UnitCheck.visible && p2UnitCheck.inBounds && p2UnitCheck.kind === 'unit', `${label}: P2 unit tooltip failed ${JSON.stringify(p2UnitCheck)}`);
    assert(!p2UnitCheck.radialOpenDuringTooltip, `${label}: P2 long-press conflicted with radial menu ${JSON.stringify(p2UnitCheck)}`);
    assert(p2UnitCheck.hiddenAfter, `${label}: P2 unit tooltip did not hide ${JSON.stringify(p2UnitCheck)}`);

    // P2 на переключателе слоёв в #ttLayersDrawer
    const p2LayerCheck = await evalJs(`(async () => {
      const app = window.__MGRS_APP__;
      app.setDrawer('layers');
      const row = document.querySelector('#ttLayersDrawer .tt-layer-row');
      const rr = row.getBoundingClientRect();
      const clientX = rr.left + rr.width / 2;
      const clientY = rr.top + rr.height / 2;
      const isMobile = window.innerWidth < 700;
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));

      if (isMobile) {
        row.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 92, pointerType: 'touch', clientX, clientY, bubbles: true }));
        await wait(520);
      } else {
        row.dispatchEvent(new PointerEvent('pointerover', { pointerId: 92, pointerType: 'mouse', clientX, clientY, bubbles: true }));
        await wait(260);
      }

      const tip = document.querySelector('[data-legend-tooltip="1"]');
      const visible = !!(tip && app.legendTooltip.isVisible() && getComputedStyle(tip).display !== 'none');
      const r = tip ? tip.getBoundingClientRect() : null;
      const inBounds = !!(r && r.width > 20 && r.height > 20 && r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth + 0.5 && r.bottom <= window.innerHeight + 0.5);
      const kind = tip?.getAttribute('data-legend-kind');

      if (isMobile) {
        window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 92, pointerType: 'touch', clientX, clientY, bubbles: true }));
      }
      app.legendTooltip.hide();
      app.setDrawer(null);
      const hiddenAfter = !app.legendTooltip.isVisible();
      return { visible, inBounds, kind, hiddenAfter };
    })()`);
    assert(p2LayerCheck.visible && p2LayerCheck.inBounds && p2LayerCheck.kind === 'layers' && p2LayerCheck.hiddenAfter,
      `${label}: P2 layer tooltip failed ${JSON.stringify(p2LayerCheck)}`);


    // 14. HUD Quality Standard: первичные хитбоксы >= 48 px и циклер подразделений ЗСУ (пропускает РФ)
    const hudStdCheck = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      app.history.resetCampaign();
      app.selectUnit('zsu_1sq');
      app.toggleSheetExpanded(false);
      const sels = [
        '.tt-menu-btn',
        '[data-tt="layersBtn"]',
        '[data-tt="logBtn"]',
        '[data-tt="endBtn"]',
        '#tacZoomIn',
        '#tacZoomOut',
        '#tacBtnCenter',
        '[data-tt="cyclePrev"]',
        '[data-tt="cycleNext"]',
      ];
      const boxes = sels.map((s) => {
        const el = document.querySelector(s);
        const r = el ? el.getBoundingClientRect() : { width: 0, height: 0 };
        return { sel: s, w: Math.round(r.width), h: Math.round(r.height) };
      });
      const visited = [app.state.selectedUnitId];
      for (let i = 0; i < 4; i++) {
        document.querySelector('[data-tt="cycleNext"]').click();
        visited.push(app.state.selectedUnitId);
      }
      document.querySelector('[data-tt="cyclePrev"]').click();
      const prevId = app.state.selectedUnitId;
      const cyclerRect = document.getElementById('ttUnitCycler').getBoundingClientRect();
      const rightRect = document.getElementById('tacRightControls').getBoundingClientRect();
      const overlapX = Math.max(0, Math.min(cyclerRect.right, rightRect.right) - Math.max(cyclerRect.left, rightRect.left));
      const overlapY = Math.max(0, Math.min(cyclerRect.bottom, rightRect.bottom) - Math.max(cyclerRect.top, rightRect.top));
      return { boxes, visited, prevId, cyclerOverlap: overlapX * overlapY };
    })()`);
    assert(hudStdCheck.boxes.every((b) => b.w >= 48 && b.h >= 48), `${label}: primary HUD hitboxes < 48px: ${JSON.stringify(hudStdCheck.boxes)}`);
    assert(JSON.stringify(hudStdCheck.visited) === JSON.stringify(['zsu_1sq', 'zsu_2sq', 'zsu_3sq', 'zsu_1sq', 'zsu_2sq']),
      `${label}: unit cycler failed or did not skip RF: ${JSON.stringify(hudStdCheck.visited)}`);
    assert(hudStdCheck.prevId === 'zsu_1sq' && hudStdCheck.cyclerOverlap === 0, `${label}: unit cycler prev/overlap failed: ${JSON.stringify(hudStdCheck)}`);

    // 15. Волна A4: 5 режимов манёвра + ETA + реальное движение отряда и бойцов + предходовая сводка
    const moveCheck = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      app.history.resetCampaign();
      app.selectUnit('zsu_1sq');
      app.toggleSheetExpanded(true);
      const modeBtns = [...document.querySelectorAll('[data-maneuver-mode]')].map((b) => b.dataset.maneuverMode);
      const u = app.state.units.find((x) => x.id === 'zsu_1sq');
      const pos0 = { ...u.position };
      const s0Pos = u.soldiers[0]?.position ? { ...u.soldiers[0].position } : null;
      const dest = { lat: pos0.lat + 0.0025, lon: pos0.lon + 0.0025 };

      app.setManeuverMode('zsu_1sq', 'fast');
      app.setUnitRoute('zsu_1sq', [dest], { maneuverMode: 'fast' });
      const etaFast = u.etaMin;
      const etaTextFast = document.querySelector('[data-tt-route-eta]')?.textContent?.trim() || '';

      app.setManeuverMode('zsu_1sq', 'stealth');
      const etaStealth = u.etaMin;
      app.setManeuverMode('zsu_1sq', 'fast');

      // Предходовая сводка → подтверждение хода
      app.toggleSheetExpanded(false);
      document.querySelector('[data-tt="endBtn"]').click();
      const preTurnVisible = !document.getElementById('ttPreTurnModal').hidden;
      const preTurnText = document.querySelector('[data-tt="preTurnBody"]')?.textContent || '';
      document.querySelector('[data-tt="confirmEndTurn"]').click();
      const preTurnHiddenAfter = document.getElementById('ttPreTurnModal').hidden;

      const uAfter = app.state.units.find((x) => x.id === 'zsu_1sq');
      const movedDist = Math.hypot(uAfter.position.lat - pos0.lat, uAfter.position.lon - pos0.lon);
      const sAfterPos = uAfter.soldiers[0]?.position ? { ...uAfter.soldiers[0].position } : null;
      const soldierMoved = s0Pos && sAfterPos
        ? Math.hypot(sAfterPos.lat - s0Pos.lat, sAfterPos.lon - s0Pos.lon) > 0.0001
        : false;
      return {
        modeBtns,
        etaFast,
        etaStealth,
        etaTextFast,
        preTurnVisible,
        preTurnHasRoute: preTurnText.includes('Маршрут'),
        preTurnHiddenAfter,
        turnAfter: app.state.turn,
        movedDist,
        soldierMoved,
      };
    })()`);
    assert(JSON.stringify(moveCheck.modeBtns) === JSON.stringify(['fast', 'stealth', 'contact', 'assault', 'withdraw']),
      `${label}: expected 5 maneuver mode buttons, got ${JSON.stringify(moveCheck.modeBtns)}`);
    assert(moveCheck.etaFast > 0 && moveCheck.etaStealth > moveCheck.etaFast && moveCheck.etaTextFast.includes('ETA'),
      `${label}: maneuver ETA check failed: ${JSON.stringify(moveCheck)}`);
    assert(moveCheck.preTurnVisible && moveCheck.preTurnHasRoute && moveCheck.preTurnHiddenAfter && moveCheck.turnAfter === 2,
      `${label}: pre-turn summary flow failed: ${JSON.stringify(moveCheck)}`);
    assert(moveCheck.movedDist > 0.0003 && moveCheck.soldierMoved,
      `${label}: real unit/soldier movement failed: ${JSON.stringify(moveCheck)}`);

    // 16. Волна A4: строгий запрет управления отрядами РФ
    const rfBanCheck = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      app.selectUnit('rf_1sq');
      app.toggleSheetExpanded(true);
      const radialRes = app.openRadialForUnit('rf_1sq');
      const radialOpen = app.radial.isOpen();
      const routeRes = app.setUnitRoute('rf_1sq', [{ lat: 50.606, lon: 30.196 }]);
      const modeRes = app.setManeuverMode('rf_1sq', 'fast');
      const actRes = app.setUnitTacticalAction('rf_1sq', 'assault');
      const hasReadonly = !!document.querySelector('[data-rf-readonly="true"]');
      const actionBtnCount = document.querySelectorAll('[data-tactical-action]').length;
      const radialBtnCount = document.querySelectorAll('[data-roster-radial]').length;
      app.toggleSheetExpanded(false);
      return {
        controllable: app.isPlayerControllable('rf_1sq'),
        radialRes,
        radialOpen,
        routeRes,
        modeOk: modeRes.ok,
        actRes,
        hasReadonly,
        actionBtnCount,
        radialBtnCount,
      };
    })()`);
    assert(!rfBanCheck.controllable && rfBanCheck.radialRes === false && !rfBanCheck.radialOpen,
      `${label}: RF radial ban failed: ${JSON.stringify(rfBanCheck)}`);
    assert(rfBanCheck.routeRes === null && !rfBanCheck.modeOk && rfBanCheck.actRes === null,
      `${label}: RF order/route ban failed: ${JSON.stringify(rfBanCheck)}`);
    assert(rfBanCheck.hasReadonly && rfBanCheck.actionBtnCount === 0 && rfBanCheck.radialBtnCount === 0,
      `${label}: RF card must be read-only: ${JSON.stringify(rfBanCheck)}`);

    // 17. Волна A4: выбор цели огня тапом + двусторонний залп (returnFire) + спад подавления
    const fireTargetPt = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      app.history.resetCampaign();
      // Сближаем 1-е отделение и РФ до уверенной дистанции стрелкового боя (~250 м)
      const zsu1 = app.state.units.find((u) => u.id === 'zsu_1sq');
      const rf1 = app.state.units.find((u) => u.id === 'rf_1sq');
      app.mapLayer.centerOn(rf1.position.lat, rf1.position.lon);
      app.beginFireTargetSelection('zsu_1sq');
      const promptVisible = document.getElementById('radialPromptPill').classList.contains('show');
      const vp = app.mapLayer.getViewport();
      const pt = vp.worldToScreen(rf1.position.lat, rf1.position.lon);
      return { promptVisible, x: pt.x, y: pt.y, zsuPos: zsu1.position, rfPos: rf1.position };
    })()`);
    assert(fireTargetPt.promptVisible, `${label}: #radialPromptPill did not appear for fire_target`);
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: fireTargetPt.x, y: fireTargetPt.y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: fireTargetPt.x, y: fireTargetPt.y, button: "left", clickCount: 1 });
    await sleep(100);
    const combatCheck = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      const zsu1 = app.state.units.find((u) => u.id === 'zsu_1sq');
      const promptHiddenAfter = !document.getElementById('radialPromptPill').classList.contains('show');
      const assignedTarget = zsu1.fireTargetId;
      const rep1 = app.resolveTurn();
      const eng = (rep1.engagements || [])[0] || null;

      // Проверяем спад подавления на следующем ходу без огня
      app.setFireTarget('zsu_1sq', null);
      zsu1.suppression = 35;
      for (const s of zsu1.soldiers || []) { if (s?.statuses) s.statuses.suppression = 35; }
      const supBefore = zsu1.suppression;
      const rep2 = app.resolveTurn();
      const supAfter = zsu1.suppression;
      return {
        promptHiddenAfter,
        assignedTarget,
        engagementsCount: (rep1.engagements || []).length,
        returnFire: eng?.returnFire === true,
        shots: eng?.shots || 0,
        returnShots: eng?.returnShots || 0,
        supBefore,
        supAfter,
        decayCount: (rep2.suppressionDecay || []).length,
      };
    })()`);
    assert(combatCheck.promptHiddenAfter && combatCheck.assignedTarget === 'rf_1sq',
      `${label}: tap fire-target selection failed: ${JSON.stringify(combatCheck)}`);
    assert(combatCheck.engagementsCount >= 1 && combatCheck.returnFire && combatCheck.shots > 0 && combatCheck.returnShots > 0,
      `${label}: two-way returnFire volley failed: ${JSON.stringify(combatCheck)}`);
    assert(combatCheck.supAfter < combatCheck.supBefore && combatCheck.decayCount >= 1,
      `${label}: suppression decay failed: ${JSON.stringify(combatCheck)}`);

    // 18. Волна A4: таймлайн TCCC + CASEVAC + русскоязычный журнал + честные кнопки Волны C
    const tcccAndWaveCCheck = await evalJs(`(async () => {
      const app = window.__MGRS_APP__;
      app.history.resetCampaign();
      app.selectUnit('zsu_1sq');
      app.toggleSheetExpanded(true);
      const waveCCardBtns = [...document.querySelectorAll('[data-wave-c-action]')].map((b) => ({
        id: b.dataset.waveCAction,
        disabled: b.disabled,
      }));
      // requirement change 2027-01-01: no automatic player logistics / no non-TOE units per user
      const cvEngine = await import(new URL('./src/turn_engine.js', location.href).href);
      const cvQueue = await import(new URL('./src/logistics_task_queue.js', location.href).href);
      const cvMgrs = await import(new URL('./src/mgrs.js', location.href).href);
      const cvState = app.state;
      const cvRear = cvMgrs.offsetMeters(cvState.units.find((u) => u.id === 'zsu_1sq').position, 0, -1500);
      const cvPos = { lat: cvRear.lat, lon: cvRear.lon };
      cvState.units.push({
        id: 'toe-medical', name: 'Медицинский пункт батальона', side: 'zsu', structureRole: 'medical',
        position: { ...cvPos }, soldiers: [], holdFire: true,
        vehicle: { category: 'ambulance', count: 1 },
      });
      cvState.logisticsBySide = {
        ...(cvState.logisticsBySide || {}),
        zsu: {
          side: 'zsu',
          nodes: [{ id: 'toe-medical-point', kind: 'battalion_medical', side: 'zsu', labelRu: 'Медицинский пункт батальона',
            position: { ...cvPos }, hostUnitId: 'toe-medical' }],
          carriers: [{ id: 'toe-medical#0', unitId: 'toe-medical', side: 'zsu', kind: 'battalion_medical',
            detached: true, detachRole: 'evac', litterCapacity: 2, ambulatoryCapacity: 4,
            mobilityClass: 'wheeled', maxSpeedKmh: 50, armorLevel: 1 }],
        },
      };
      const cvPlaced = cvEngine.setCasevacStaging(cvState, {
        stabilizationPoint: { id: 'toe-medical-point', pos: { ...cvPos } },
        medevacVehicle: { id: 'toe-medical#0', pos: { ...cvPos }, homeStabPointId: 'toe-medical-point' },
      });
      if (!cvPlaced.ok) throw new Error('Размещение штатных медсредств: ' + (cvPlaced.reasonRu || cvPlaced.reason));
      const cvBtn = document.querySelector('[data-casevac-action]');
      const cvBtnPresent = !!cvBtn;
      if (cvBtn) cvBtn.click();
      // Игрок назначает штатную медмашину на ожидающую задачу эвакуации.
      cvQueue.generateLogisticsRequests(app.state, 'zsu');
      const cvTask = cvQueue.getLogisticsTasks(app.state, 'zsu').tasks.find((t) =>
        t.kind === 'evac_casualties' && t.status === 'pending' && String(t.pointId) === 'zsu_1sq');
      if (!cvTask) throw new Error('Нет ожидающей задачи эвакуации evac_casualties');
      const cvAssigned = cvQueue.assignLogisticsTask(app.state, 'zsu', cvTask.id, 'toe-medical#0');
      if (!cvAssigned.ok) throw new Error('Назначение эвакуации: ' + cvAssigned.reasonRu);
      const turnDurationMin = Number(app.state.turnDurationMin) || 10;
      const tcccBefore = app.getUnitTcccStatus('zsu_1sq');
      const queuedBefore = (tcccBefore.casualties || []).some((c) => c.casevac?.status === 'requested');
      const trackedBefore = (tcccBefore.casualties || []).find((c) => c.alive && !c.evacuated) || null;
      const goldenBefore = trackedBefore ? Number(trackedBefore.goldenHourElapsedMin ?? 0) : null;

      // Ход 1: проверяем, что goldenHourElapsedMin растёт ровно на turnDurationMin (без двойного тика 2x)
      const rep1Tccc = app.resolveTurn();
      const tcccAfter1 = app.getUnitTcccStatus('zsu_1sq');
      const trackedAfter1 = trackedBefore
        ? (tcccAfter1.casualties || []).find((c) => c.soldierId === trackedBefore.soldierId) || null
        : null;
      const goldenAfter1 = trackedAfter1 ? Number(trackedAfter1.goldenHourElapsedMin ?? 0) : null;
      const goldenDelta1 = (goldenBefore !== null && goldenAfter1 !== null) ? (goldenAfter1 - goldenBefore) : null;

      // Ход 2 (20 мин > 15 мин CASEVAC ETA): проверяем завершение CASEVAC и русскоязычный журнал TCCC
      app.resolveTurn();
      const tcccAfter = app.getUnitTcccStatus('zsu_1sq');
      const hasEvacOrTick = (tcccAfter.casualties || []).some((c) => c.evacuated || c.goldenHourElapsedMin >= turnDurationMin);
      const hasRuTcccLog = app.state.log.some((e) => /CASEVAC|эвакуац|ранен|кровопотер|золот/i.test(String(e.text || '')));
      const tcccEventsTurn1 = Array.isArray(rep1Tccc?.tcccEvents) ? rep1Tccc.tcccEvents.length : 0;

      // Проверяем пометку Волны C в радиальном меню
      app.toggleSheetExpanded(false);
      app.openRadialForUnit('zsu_1sq');
      document.querySelector('#radialMenuHost [data-radial-id="fire"]')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      const jfsPending = document.querySelector('#radialMenuHost [data-radial-id="fire_jfs"]')?.getAttribute('data-wave-pending');
      const smokePending = document.querySelector('#radialMenuHost [data-radial-id="fire_smoke"]')?.getAttribute('data-wave-pending');
      app.radial.close();

      const topbarH = Math.round(document.querySelector('.tt-topbar').getBoundingClientRect().height);
      const overflowX = document.documentElement.scrollWidth - window.innerWidth;
      app.history.resetCampaign();
      return {
        waveCCardBtns,
        cvBtnPresent,
        turnDurationMin,
        queuedBefore,
        goldenBefore,
        goldenAfter1,
        goldenDelta1,
        tcccEventsTurn1,
        hasEvacOrTick,
        hasRuTcccLog,
        jfsPending,
        smokePending,
        topbarH,
        overflowX,
      };
    })()`);
    assert(tcccAndWaveCCheck.waveCCardBtns.length >= 5 && tcccAndWaveCCheck.waveCCardBtns.every((b) => !b.disabled),
      `${label}: Wave C card buttons must now be ENABLED: ${JSON.stringify(tcccAndWaveCCheck.waveCCardBtns)}`);
    assert(tcccAndWaveCCheck.cvBtnPresent && tcccAndWaveCCheck.queuedBefore && tcccAndWaveCCheck.hasEvacOrTick && tcccAndWaveCCheck.hasRuTcccLog,
      `${label}: TCCC turn bridge / CASEVAC check failed: ${JSON.stringify(tcccAndWaveCCheck)}`);
    assert(tcccAndWaveCCheck.goldenDelta1 === tcccAndWaveCCheck.turnDurationMin,
      `${label}: TCCC goldenHourElapsedMin must advance by exactly turnDurationMin (${tcccAndWaveCCheck.turnDurationMin}), got delta=${tcccAndWaveCCheck.goldenDelta1}: ${JSON.stringify(tcccAndWaveCCheck)}`);
    assert(tcccAndWaveCCheck.jfsPending === null && tcccAndWaveCCheck.smokePending === null,
      `${label}: radial Wave C fire_jfs/fire_smoke must be ENABLED (not pending C): ${JSON.stringify(tcccAndWaveCCheck)}`);

    // 19. Волны B+C: Туман войны (FOW), слияние сенсоров, КБР/РТР и ИИ противника (RF AI)
    const fowAndAiCheck = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      app.history.resetCampaign();
      const fowDefault = app.state.fowEnabled === true;
      const visOn = app.mapLayer.getVisibleUnits().map((u) => u.id);
      const rf2HiddenOn = !visOn.includes('rf_2sq');
      app.selectUnit('rf_2sq');
      const rf2BlockedSelect = app.state.selectedUnitId !== 'rf_2sq';
      app.setFowEnabled(false);
      const visOff = app.mapLayer.getVisibleUnits().map((u) => u.id);
      const rf2VisibleOff = visOff.includes('rf_2sq');
      app.setFowEnabled(true);
      const sensorEventsCount = (app.state.sensorEvents || []).length;
      const fusedContacts = app.state.fusedContacts || [];
      const hasGhost = fusedContacts.some((c) => c.ghost || c.status === 'ghost');
      const hasSingleOrMulti = fusedContacts.length >= 2;
      const turnRep = app.resolveTurn();
      const aiRan = Boolean(turnRep.aiPlan && turnRep.aiApplied && turnRep.aiApplied.ok !== false);
      return {
        fowDefault,
        rf2HiddenOn,
        rf2BlockedSelect,
        rf2VisibleOff,
        sensorEventsCount,
        hasGhost,
        hasSingleOrMulti,
        aiRan,
      };
    })()`);
    assert(fowAndAiCheck.fowDefault && fowAndAiCheck.rf2HiddenOn && fowAndAiCheck.rf2BlockedSelect && fowAndAiCheck.rf2VisibleOff,
      `${label}: FOW hiding/toggle check failed: ${JSON.stringify(fowAndAiCheck)}`);
    assert(fowAndAiCheck.hasGhost && fowAndAiCheck.hasSingleOrMulti && fowAndAiCheck.aiRan,
      `${label}: Sensor fusion / RF AI check failed: ${JSON.stringify(fowAndAiCheck)}`);

    // 20. Волны B+C: 5 шкал Unit Entity с причинной цепочкой + Мораль + Блокировка приказа при потере связи
    const ueAndCommsCheck = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      app.history.resetCampaign();
      app.selectUnit('zsu_1sq');
      app.toggleSheetExpanded(true);
      const scaleBtns = [...document.querySelectorAll('[data-ue-scale]')];
      const scaleIds = scaleBtns.map((b) => b.dataset.ueScale);
      const chainBefore = document.querySelector('[data-ue-chain="readiness"]')?.hidden;
      scaleBtns.find((b) => b.dataset.ueScale === 'readiness')?.click();
      const chainAfter = document.querySelector('[data-ue-chain="readiness"]')?.hidden;
      const overflowAfterExpand = document.documentElement.scrollWidth - window.innerWidth;
      const commsBadge = document.querySelector('[data-comms-status]')?.getAttribute('data-comms-status');
      const moraleBadge = document.querySelector('[data-morale-state]')?.getAttribute('data-morale-state');

      // Проверяем блокировку нового приказа при потере связи (comms.status === 'lost')
      app.setUnitCommsStatus('zsu_1sq', 'lost');
      const blockedRoute = app.setUnitRoute('zsu_1sq', [{ lat: 50.603, lon: 30.191 }]);
      const blockedMode = app.setManeuverMode('zsu_1sq', 'fast');
      const flashMsg = document.getElementById('flash')?.textContent || '';
      const commsBadgeLost = document.querySelector('[data-comms-status]')?.getAttribute('data-comms-status');
      app.setUnitCommsStatus('zsu_1sq', 'ok');
      app.toggleSheetExpanded(false);
      return {
        scaleIds,
        chainBefore,
        chainAfter,
        overflowAfterExpand,
        commsBadge,
        moraleBadge,
        blockedRoute,
        blockedModeOk: blockedMode?.ok,
        blockedReason: blockedMode?.reason,
        flashMsg,
        commsBadgeLost,
      };
    })()`);
    assert(ueAndCommsCheck.scaleIds.length === 5 && ueAndCommsCheck.chainBefore === true && ueAndCommsCheck.chainAfter === false && ueAndCommsCheck.overflowAfterExpand <= 0,
      `${label}: 5 Unit Entity bars / causal chain check failed: ${JSON.stringify(ueAndCommsCheck)}`);
    assert(Boolean(ueAndCommsCheck.commsBadge) && Boolean(ueAndCommsCheck.moraleBadge) && ueAndCommsCheck.commsBadgeLost === 'lost',
      `${label}: Comms/Morale badges check failed: ${JSON.stringify(ueAndCommsCheck)}`);
    assert(ueAndCommsCheck.blockedRoute === null && ueAndCommsCheck.blockedModeOk === false && ueAndCommsCheck.blockedReason === 'comms_lost' && /Нет связи/i.test(ueAndCommsCheck.flashMsg),
      `${label}: Comms lost order blocking failed: ${JSON.stringify(ueAndCommsCheck)}`);

    // 21. Волны B+C: ОВгП (артиллерия + КБР + дымы) и Инженерка (окопаться / мины / разминирование)
    const waveCActionsCheck = await evalJs(`(async () => {
      const app = window.__MGRS_APP__;
      app.history.resetCampaign();
      const arty = app.callArtilleryStrike('zsu_1sq', { lat: 50.6052, lon: 30.1948 });
      const hasCbrEvent = (app.state.sensorEvents || []).some((e) => e.type === 'cbr');
      const smoke = app.deploySmoke('zsu_1sq', { lat: 50.6040, lon: 30.1920 });
      const dig = app.orderEngineering('zsu_1sq', 'dig');
      const mines = app.orderEngineering('zsu_2sq', 'mines', { lat: 50.6045, lon: 30.1880 });
      // Разминирование: только известное минное поле не дальше 50 м от отделения.
      const engApi = await import(new URL('./src/engineering.js', location.href).href);
      const mgrsApi = await import(new URL('./src/mgrs.js', location.href).href);
      const breachBeforeKnown = app.orderEngineering('zsu_3sq', 'breach');
      const fieldsBeforeEnemy = (app.state.engineering?.minefields || []).length;
      const breacher = app.state.units.find((u) => u.id === 'zsu_3sq');
      const enemyStrip = engApi.placeMinefield(app.state.engineering, {
        side: 'rf', mineType: 'ap', shape: 'strip',
        start: mgrsApi.offsetMeters(breacher.position, 30, -25),
        end: mgrsApi.offsetMeters(breacher.position, 30, 25),
        widthM: 12,
      });
      const breachUndetected = app.orderEngineering('zsu_3sq', 'breach');
      const breachesBeforeDetection = (app.state.engineering?.breaches || []).length;
      engApi.detectMinefield(app.state.engineering, enemyStrip.id, 'zsu');
      const breach = app.orderEngineering('zsu_3sq', 'breach');
      app.resolveTurn();
      const fort = (app.state.engineering?.fortifications || []).find((f) => f.unitId === 'zsu_1sq');
      const mineCount = (app.state.engineering?.minefields || []).length;
      const smokeCount = (app.state.fireSupport?.smokeClouds || []).length;
      app.selectUnit('zsu_1sq');
      app.toggleSheetExpanded(true);
      const engStatusVisible = !!document.querySelector('[data-eng-status="active"]');
      app.toggleSheetExpanded(false);
      return {
        artyOk: arty?.ok,
        hasCbrEvent,
        smokeOk: smoke?.ok,
        digOk: dig?.ok,
        minesOk: mines?.ok,
        breachOk: breach?.ok,
        breachBeforeKnownOk: breachBeforeKnown?.ok,
        breachBeforeKnownReason: breachBeforeKnown?.reason,
        breachUndetectedOk: breachUndetected?.ok,
        breachUndetectedReason: breachUndetected?.reason,
        breachesBeforeDetection,
        fieldsBeforeEnemy,
        mineShape: mines?.minefield?.shape,
        breachMinefieldId: (app.state.engineering?.breaches || []).find((b) => b.unitId === 'zsu_3sq')?.minefieldId ?? null,
        enemyStripId: enemyStrip.id,
        fortProgress: fort?.progress || 0,
        mineCount,
        smokeCount,
        engStatusVisible,
      };
    })()`);
    assert(waveCActionsCheck.artyOk && waveCActionsCheck.hasCbrEvent && waveCActionsCheck.smokeOk,
      `${label}: Wave C Fire Support (artillery/CBR/smoke) failed: ${JSON.stringify(waveCActionsCheck)}`);
    assert(waveCActionsCheck.digOk && waveCActionsCheck.minesOk && waveCActionsCheck.breachOk && waveCActionsCheck.fortProgress > 0 && waveCActionsCheck.mineCount >= 1 && waveCActionsCheck.engStatusVisible,
      `${label}: Wave C Engineering (dig/mines/breach) failed: ${JSON.stringify(waveCActionsCheck)}`);

    assert(waveCActionsCheck.mineShape === 'strip', `${label}: mines order did not create a strip minefield: ${JSON.stringify(waveCActionsCheck)}`);
    assert(waveCActionsCheck.breachBeforeKnownOk === false && waveCActionsCheck.breachBeforeKnownReason === 'too_far' && waveCActionsCheck.fieldsBeforeEnemy === 1
      && waveCActionsCheck.breachUndetectedOk === false && waveCActionsCheck.breachUndetectedReason === 'too_far' && waveCActionsCheck.breachesBeforeDetection === 0
      && waveCActionsCheck.breachMinefieldId === waveCActionsCheck.enemyStripId && waveCActionsCheck.mineCount === 2,
      `${label}: breach must target only a known nearby minefield: ${JSON.stringify(waveCActionsCheck)}`);

    // 22. Волны B+C: Экран разбора после боя (AAR) — ОП по пунктам, рейтинг батальона, TCCC, БК, причины
    const aarCheck = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      app.setDrawer('log');
      document.querySelector('[data-tt="aarBtn"]')?.click();
      const modal = document.getElementById('ttAarModal');
      const visible = Boolean(modal && !modal.hidden);
      const sections = [...document.querySelectorAll('#ttAarModal [data-aar-section]')].map((s) => s.dataset.aarSection);
      const noHiddenBonuses = document.querySelector('#ttAarModal [data-aar-hidden-bonuses]')?.getAttribute('data-aar-hidden-bonuses') === 'false';
      const ratingSeparate = document.querySelector('#ttAarModal [data-aar-rating-separate]')?.getAttribute('data-aar-rating-separate') === 'true';
      const overflowX = document.documentElement.scrollWidth - window.innerWidth;
      app.closeAar();
      const closedAfter = Boolean(modal && modal.hidden);
      app.history.resetCampaign();
      return { visible, sections, noHiddenBonuses, ratingSeparate, overflowX, closedAfter };
    })()`);
    assert(aarCheck.visible && aarCheck.closedAfter && aarCheck.noHiddenBonuses && aarCheck.ratingSeparate && aarCheck.overflowX <= 0 && aarCheck.sections.length >= 6,
      `${label}: AAR modal check failed: ${JSON.stringify(aarCheck)}`);
    assert(tcccAndWaveCCheck.topbarH <= 72 && tcccAndWaveCCheck.overflowX <= 0,
      `${label}: final topbar/overflow regression: ${JSON.stringify(tcccAndWaveCCheck)}`);

    // QA-1 (mobile 390x844): реальный двойной CDP touch-тап по своему отряду ЗСУ открывает радиальное меню
    // и оно НЕ закрывается синтетическим click по #radialMenuBackdrop (проверка спустя 500 мс).
    if (width <= 600) {
      const tapTarget = await evalJs(`(() => {
        const app = window.__MGRS_APP__;
        app.toggleSheetExpanded(false);
        if (app.radial.isOpen()) app.radial.close();
        app.hideMapInfo();
        app.selectUnit('zsu_1sq');
        const u = app.state.units.find((x) => x.id === 'zsu_2sq');
        const vp = app.mapLayer.getViewport();
        const pt = vp.worldToScreen(u.position.lat, u.position.lon);
        const cr = document.getElementById('map').getBoundingClientRect();
        return { x: Math.round(cr.left + pt.x), y: Math.round(cr.top + pt.y), uid: u.id };
      })()`);
      const cdpTap = async (x, y) => {
        await send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x, y, radiusX: 6, radiusY: 6, force: 1, id: 1 }],
        });
        await sleep(30);
        await send("Input.dispatchTouchEvent", {
          type: "touchEnd",
          touchPoints: [],
        });
      };
      // Первый тап — выбор отряда zsu_2sq
      await cdpTap(tapTarget.x, tapTarget.y);
      await sleep(160);
      const afterFirstTap = await evalJs("window.__MGRS_APP__.state.selectedUnitId");
      assert(afterFirstTap === "zsu_2sq", `${label}: first CDP touch tap did not select zsu_2sq (got ${afterFirstTap})`);

      // Второй тап — открытие радиального меню; ждём 500 мс, чтобы синтетический click точно прилетел
      await cdpTap(tapTarget.x, tapTarget.y);
      await sleep(500);
      const afterSecondTap = await evalJs(`(() => {
        const host = document.getElementById('radialMenuHost');
        const backdrop = document.getElementById('radialMenuBackdrop');
        return {
          isOpen: window.__MGRS_APP__.radial.isOpen(),
          hostOpen: Boolean(host && host.classList.contains('open')),
          backdropOpen: Boolean(backdrop && backdrop.classList.contains('open')),
        };
      })()`);
      assert(afterSecondTap.isOpen && afterSecondTap.hostOpen && afterSecondTap.backdropOpen,
        `${label}: radial menu closed immediately after CDP touch tap: ${JSON.stringify(afterSecondTap)}`);

      // После окна защиты (>450 мс) обычный клик по backdrop должен закрыть меню
      await evalJs("document.getElementById('radialMenuBackdrop').click()");
      await sleep(60);
      const afterBackdropClick = await evalJs("window.__MGRS_APP__.radial.isOpen()");
      assert(!afterBackdropClick, `${label}: radial menu did not close on delayed backdrop click`);
    }

    // QA-3 (оба вьюпорта): #radialPromptPill имеет 0 px перекрытия с топбаром и кнопками зума
    // как при свёрнутой, так и при раскрытой карточке отряда.
    for (const expanded of [false, true]) {
      const pillGeom = await evalJs(`(() => {
        const app = window.__MGRS_APP__;
        app.selectUnit('zsu_1sq');
        app.toggleSheetExpanded(${expanded});
        const btn = document.querySelector('[data-tt="fireTargetBtn"]') || document.querySelector('.mgrs-fire-target-btn');
        if (btn) {
          btn.click();
        } else {
          // Фоллбэк: активируем режим выбора маршрута через радиальное меню
          app.openRadialForUnit('zsu_1sq');
          const clickText = (txt) => {
            const t = [...document.querySelectorAll('#radialMenuHost text')].find((n) => n.textContent.trim() === txt);
            const g = t && (t.closest('[data-id]') || t.parentElement);
            if (g) g.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          };
          clickText('Манёвр');
          clickText('Контакт');
        }
        const pill = document.getElementById('radialPromptPill');
        const topbar = document.querySelector('.tt-topbar');
        const zoom = document.getElementById('tacRightControls');
        const pr = pill.getBoundingClientRect();
        const tr = topbar.getBoundingClientRect();
        const zr = zoom.getBoundingClientRect();
        return {
          visible: getComputedStyle(pill).display !== 'none' && pr.width > 0 && pr.height > 0,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          pillRect: { left: pr.left, right: pr.right, top: pr.top, bottom: pr.bottom },
          topbarRect: { left: tr.left, right: tr.right, top: tr.top, bottom: tr.bottom },
          zoomRect: { left: zr.left, right: zr.right, top: zr.top, bottom: zr.bottom },
        };
      })()`);
      assert(pillGeom.visible, `${label} (expanded=${expanded}): #radialPromptPill not visible`);
      const ovTopbar = rectOverlapArea(pillGeom.pillRect, pillGeom.topbarRect);
      const ovZoom = rectOverlapArea(pillGeom.pillRect, pillGeom.zoomRect);
      assert(ovTopbar === 0, `${label} (expanded=${expanded}): #radialPromptPill overlaps topbar by ${ovTopbar}px^2: ${JSON.stringify(pillGeom)}`);
      assert(ovZoom === 0, `${label} (expanded=${expanded}): #radialPromptPill overlaps #tacRightControls by ${ovZoom}px^2: ${JSON.stringify(pillGeom)}`);
      assert(
        pillGeom.pillRect.left >= 0 &&
        pillGeom.pillRect.right <= pillGeom.innerWidth &&
        pillGeom.pillRect.top >= 0 &&
        pillGeom.pillRect.bottom <= pillGeom.innerHeight,
        `${label} (expanded=${expanded}): #radialPromptPill outside viewport: ${JSON.stringify(pillGeom)}`
      );
      await evalJs("document.getElementById('radialPromptCancel')?.click(); window.__MGRS_APP__.toggleSheetExpanded(false);");
    }

    // Пункт «Полигон» в меню HUD открывает экран «Полигон». Сохранённое окно доктринального быстрого боя
    // открывается отдельно через app.quickBattle: клик по карте ЛБС, запуск сценария
    const qbOpen = await evalJs(`(async () => {
      const app = window.__MGRS_APP__;
      app.setDrawer(null);
      document.querySelector('[data-tt="menu"]').click();
      await new Promise((r) => setTimeout(r, 120));
      const entry = document.querySelector('[data-tt="quickBattleBtn"]');
      const entryVisible = !!entry && entry.getBoundingClientRect().width > 0 && /Полигон/.test(entry.textContent);
      entry?.click();
      await new Promise((r) => setTimeout(r, 200));
      const poligonModal = document.getElementById('ttPoligonModal');
      const poligonVisible = !!poligonModal && !poligonModal.hidden && /Полигон/.test(poligonModal.textContent)
        && !!poligonModal.querySelector('[data-pg="start"]');
      const poligonDrawerClosed = document.getElementById('ttLayersDrawer').hidden;
      poligonModal?.querySelector('[data-pg="close"]')?.click();
      await new Promise((r) => setTimeout(r, 120));
      const poligonClosed = !poligonModal || poligonModal.hidden;
      app.quickBattle.open();
      await new Promise((r) => setTimeout(r, 200));
      const modal = document.getElementById('ttQuickBattleModal');
      const svg = modal?.querySelector('svg.qb-flot-svg');
      const card = modal?.querySelector('.tt-qb-card')?.getBoundingClientRect();
      const topbarH = Math.round(document.querySelector('.tt-topbar').getBoundingClientRect().height);
      return {
        entryVisible,
        poligonVisible,
        poligonClosed,
        drawerClosed: poligonDrawerClosed && document.getElementById('ttLayersDrawer').hidden,
        modalVisible: !!modal && !modal.hidden,
        hasSvg: !!svg,
        flotLine: !!svg?.querySelector('[data-qb="flotLine"]'),
        sectors: svg ? svg.querySelectorAll('[data-qb-sector]').length : 0,
        tasks: modal ? modal.querySelectorAll('[data-qb-option="task"]').length : 0,
        weather: modal ? modal.querySelectorAll('[data-qb-option="weather"]').length : 0,
        tod: modal ? modal.querySelectorAll('[data-qb-option="tod"]').length : 0,
        enemyAuto: app.quickBattle.getOptions().enemyAuto,
        enemyText: modal?.querySelector('[data-qb="enemyPreview"]')?.textContent || '',
        startVisible: !!modal?.querySelector('[data-qb="start"]'),
        cardInView: !!card && card.left >= -1 && card.right <= window.innerWidth + 1 && card.top >= -1 && card.bottom <= window.innerHeight + 1,
        topbarH,
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
        before: { mgrs: modal?.querySelector('[data-qb="sumMgrs"]')?.textContent, az: modal?.querySelector('[data-qb="sumAzimuth"]')?.textContent },
      };
    })()`);
    assert(qbOpen.entryVisible && qbOpen.poligonVisible && qbOpen.poligonClosed && qbOpen.drawerClosed && qbOpen.modalVisible, `${label}: quick battle modal did not open from HUD menu ${JSON.stringify(qbOpen)}`);
    assert(qbOpen.hasSvg && qbOpen.flotLine && qbOpen.sectors === 10 && qbOpen.startVisible, `${label}: FLOT map incomplete ${JSON.stringify(qbOpen)}`);
    assert(qbOpen.tasks === 6 && qbOpen.weather === 7 && qbOpen.tod === 4, `${label}: task/weather/time selectors ${JSON.stringify(qbOpen)}`);
    assert(qbOpen.enemyAuto === true && /автоподбор/.test(qbOpen.enemyText), `${label}: enemy auto preview ${JSON.stringify(qbOpen)}`);
    assert(qbOpen.cardInView && qbOpen.overflowX <= 0 && qbOpen.topbarH <= 72, `${label}: quick battle modal geometry ${JSON.stringify(qbOpen)}`);

    const qbShot = await send("Page.captureScreenshot", { format: "png" });
    if (qbShot.result?.data) fs.writeFileSync(path.join(SHOTS_DIR, `quick-battle-${label}.png`), Buffer.from(qbShot.result.data, "base64"));

    const qbClick = await evalJs(`(async () => {
      const svg = document.querySelector('#ttQuickBattleModal svg.qb-flot-svg');
      const line = svg.querySelector('[data-qb="flotLine"]');
      const total = line.getTotalLength();
      const pt = line.getPointAtLength(total * 0.62);
      const sp = svg.createSVGPoint(); sp.x = pt.x; sp.y = pt.y;
      const cl = sp.matrixTransform(svg.getScreenCTM());
      svg.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: cl.x + 6, clientY: cl.y + 4 }));
      await new Promise((r) => setTimeout(r, 120));
      const modal = document.getElementById('ttQuickBattleModal');
      const pin = modal.querySelector('[data-qb="pin"]');
      const ui = window.__MGRS_APP__.quickBattle.getUiState();
      return {
        mode: ui.selectionMode,
        source: ui.picked?.source,
        region: modal.querySelector('[data-qb="sumRegion"]')?.textContent,
        mgrs: modal.querySelector('[data-qb="sumMgrs"]')?.textContent,
        soil: modal.querySelector('[data-qb="sumSoil"]')?.textContent,
        az: modal.querySelector('[data-qb="sumAzimuth"]')?.textContent,
        pinLat: Number(pin?.getAttribute('data-lat')),
        pickedLat: ui.picked?.lat,
        pickedMgrs: ui.picked?.mgrs,
        selectVal: modal.querySelector('[data-qb="sectorSelect"]')?.value,
      };
    })()`);
    assert(qbClick.mode === "click" && qbClick.source === "flot_click", `${label}: FLOT map click not registered ${JSON.stringify(qbClick)}`);
    assert(qbClick.mgrs && qbClick.mgrs === qbClick.pickedMgrs && qbClick.mgrs !== qbOpen.before.mgrs, `${label}: MGRS summary not updated after map click ${JSON.stringify({ qbClick, before: qbOpen.before })}`);
    assert(qbClick.region && qbClick.region !== "—" && qbClick.soil && qbClick.soil !== "—" && /^[0-9]+°$/.test(qbClick.az || ""), `${label}: region/soil/azimuth summary ${JSON.stringify(qbClick)}`);
    assert(Math.abs(qbClick.pinLat - qbClick.pickedLat) < 1e-6 && qbClick.selectVal === "__click__", `${label}: highlight pin ${JSON.stringify(qbClick)}`);

    const qbManual = await evalJs(`(async () => {
      const modal = document.getElementById('ttQuickBattleModal');
      modal.querySelector('[data-qb-option="task"][data-value="prepared_defense"]').click();
      modal.querySelector('[data-qb-echelon="player"][data-value="company"]').click();
      modal.querySelector('[data-qb-reinf="player"][data-value="uav"]').click();
      await new Promise((r) => setTimeout(r, 60));
      const autoText = modal.querySelector('[data-qb="enemyPreview"]').textContent;
      const cb = modal.querySelector('[data-qb="enemyManual"]');
      cb.checked = true; cb.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
      const manualBoxVisible = !modal.querySelector('[data-qb="enemyManualBox"]').hidden;
      modal.querySelector('[data-qb-echelon="enemy"][data-value="squad"]').click();
      await new Promise((r) => setTimeout(r, 60));
      const opts = window.__MGRS_APP__.quickBattle.getOptions();
      return { autoText, manualBoxVisible, opts, manualText: modal.querySelector('[data-qb="enemyPreview"]').textContent };
    })()`);
    assert(/автоподбор/.test(qbManual.autoText), `${label}: auto enemy preview ${JSON.stringify(qbManual)}`);
    assert(qbManual.manualBoxVisible && qbManual.opts.enemyAuto === false && qbManual.opts.enemyOverride?.echelon === "squad" && /вручную/.test(qbManual.manualText),
      `${label}: manual enemy override ${JSON.stringify(qbManual)}`);
    assert(qbManual.opts.taskId === "prepared_defense" && qbManual.opts.playerEchelon === "company" && qbManual.opts.playerReinforcements.includes("uav"),
      `${label}: friendly setup options ${JSON.stringify(qbManual.opts)}`);

    const qbLaunch = await evalJs(`(async () => {
      const app = window.__MGRS_APP__;
      document.querySelector('#ttQuickBattleModal [data-qb="start"]').click();
      await new Promise((r) => setTimeout(r, 400));
      const modal = document.getElementById('ttQuickBattleModal');
      const st = app.state;
      const vp = app.mapLayer.getViewport();
      const sec = st.quickBattle?.sector;
      const sides = new Set(st.units.map((u) => u.side));
      return {
        closed: !!modal && modal.hidden,
        units: st.units.length,
        sides: [...sides].sort(),
        scenarioName: document.querySelector('[data-tt="scenario"]')?.textContent,
        sectorMgrs: sec?.mgrs,
        activeMgrs: st.activeMgrs,
        task: st.quickBattle?.task?.id,
        turn: st.turn,
        selected: st.selectedUnitId,
        centerDist: sec ? Math.hypot(vp.centerLat - sec.lat, vp.centerLon - sec.lon) : null,
        logHasQb: (st.log || []).some((e) => /Быстрый бой/.test(String(e.text || '')) && String(e.text || '').includes(sec?.mgrs || '#')),
        sheetVisible: !document.querySelector('[data-tt="sheet"]').hidden,
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
        topbarH: Math.round(document.querySelector('.tt-topbar').getBoundingClientRect().height),
      };
    })()`);
    assert(qbLaunch.closed, `${label}: quick battle modal did not close after launch ${JSON.stringify(qbLaunch)}`);
    assert(qbLaunch.units > 0 && qbLaunch.sides.includes("zsu") && qbLaunch.sides.includes("rf"), `${label}: live scenario units ${JSON.stringify(qbLaunch)}`);
    assert(/^Быстрый бой/.test(qbLaunch.scenarioName || "") && qbLaunch.sectorMgrs && qbLaunch.sectorMgrs === qbClick.pickedMgrs && qbLaunch.activeMgrs === qbLaunch.sectorMgrs,
      `${label}: scenario/MGRS not updated ${JSON.stringify(qbLaunch)}`);
    assert(qbLaunch.task === "prepared_defense" && qbLaunch.turn === 1 && qbLaunch.selected, `${label}: task/turn/selection ${JSON.stringify(qbLaunch)}`);
    assert(qbLaunch.centerDist !== null && qbLaunch.centerDist < 0.01, `${label}: map not centered on sector ${JSON.stringify(qbLaunch)}`);
    assert(qbLaunch.logHasQb && qbLaunch.sheetVisible, `${label}: battle log / unit card ${JSON.stringify(qbLaunch)}`);
    assert(qbLaunch.overflowX <= 0 && qbLaunch.topbarH <= 72, `${label}: post-launch layout ${JSON.stringify(qbLaunch)}`);

    const qbTurn = await evalJs(`(async () => {
      const app = window.__MGRS_APP__;
      const before = app.state.turn;
      const rep = app.advanceTurn();
      await new Promise((r) => setTimeout(r, 200));
      return { before, after: app.state.turn, ok: !!rep, units: app.state.units.length };
    })()`);
    assert(qbTurn.after === qbTurn.before + 1 && qbTurn.units > 0, `${label}: turn advance after quick battle ${JSON.stringify(qbTurn)}`);
    console.log(`PASS  Chrome ${label}: quick battle modal open/map-click/manual-enemy/launch OK (${qbLaunch.sectorMgrs}, units=${qbLaunch.units})`);


    // Блоки 9/10: «Инструменты» в меню «Слои» — тактические слои (все выкл.), OOB, ОВТ, сохранение/повтор, резерв и штаб
    const tpOpen = await evalJs(`(() => {
      document.querySelector('[data-tt="layersBtn"]').click();
      const drawer = document.getElementById('ttLayersDrawer');
      const rows = [...drawer.querySelectorAll('[data-tp-layer]')];
      const allOff = rows.length === 8 && rows.every((b) => b.getAttribute('aria-pressed') === 'false');
      const flags = window.__MGRS_APP__.mapLayer.getTacticalLayers();
      const flagsOff = Object.values(flags).every((v) => v === false);
      const presets = [...drawer.querySelectorAll('[data-tp-los-preset]')].map((b) => b.textContent.trim()).join('/');
      const tools = [...document.querySelectorAll('#ttBurgerMenu [data-tp-open]')].map((b) => b.dataset.tpOpen).join(',');
      const ovtLabel = document.querySelector('#ttBurgerMenu [data-tp-open="ovt"]')?.textContent.trim();
      rows.find((b) => b.dataset.tpLayer === 'rangeRings').click();
      const toggled = drawer.querySelector('[data-tp-layer="rangeRings"]').getAttribute('aria-pressed');
      const flagsAfter = window.__MGRS_APP__.mapLayer.getTacticalLayers();
      drawer.querySelector('[data-tp-layer="rangeRings"]').click();
      const losRow = drawer.querySelector('[data-tp-layer="losField"]');
      losRow.click();
      drawer.querySelector('[data-tp-los-preset="uav"]').click();
      const losData = window.__MGRS_APP__.mapLayer.getTacticalOverlayData().losField;
      const legBefore = document.getElementById('ttElevLegend')?.hidden;
      drawer.querySelector('[data-tp-layer="elevation"]').click();
      const elevStats = window.__MGRS_APP__.mapLayer.getElevationStats?.();
      const legOn = document.getElementById('ttElevLegend') && !document.getElementById('ttElevLegend').hidden;
      drawer.querySelector('[data-tp-layer="losField"]').click();
      drawer.querySelector('[data-tp-layer="elevation"]').click();
      const legOff = document.getElementById('ttElevLegend')?.hidden;
      const topbarH = Math.round(document.querySelector('.tt-topbar').getBoundingClientRect().height);
      const overflowX = document.documentElement.scrollWidth - window.innerWidth;
      return { drawerOpen: !drawer.hidden, rows: rows.length, allOff, flagsOff, presets, tools, ovtLabel, toggled, ringOn: flagsAfter.rangeRings, losCells: losData?.totalCells ?? 0, losPreset: losData?.targetHeightPreset, elevStats, legBefore, legOn, legOff, topbarH, overflowX };
    })()`);
    assert(tpOpen.drawerOpen && tpOpen.rows === 8 && tpOpen.allOff && tpOpen.flagsOff, `${label}: tactical layers default OFF ${JSON.stringify(tpOpen)}`);
    assert(tpOpen.presets === "Пех/Тех/БпЛА", `${label}: LOS height presets ${JSON.stringify(tpOpen)}`);
    assert(tpOpen.tools === "ovt,save,replay" && tpOpen.ovtLabel === "ОВТ", `${label}: tools entries ${JSON.stringify(tpOpen)}`);
    assert(tpOpen.toggled === "true" && tpOpen.ringOn === true, `${label}: layer toggle ${JSON.stringify(tpOpen)}`);
    assert(tpOpen.losCells > 0 && tpOpen.losPreset === "uav" && tpOpen.elevStats && Number.isFinite(tpOpen.elevStats.minM) && tpOpen.elevStats.maxM > tpOpen.elevStats.minM && tpOpen.legBefore && tpOpen.legOn && tpOpen.legOff, `${label}: LOS/Swiss-relief elevation data & legend ${JSON.stringify(tpOpen)}`);
    assert(tpOpen.topbarH <= 72 && tpOpen.overflowX <= 0, `${label}: header/overflow with tools ${JSON.stringify(tpOpen)}`);

    const tpOob = await evalJs(`(async () => {
      document.querySelector('[data-tp-open="oob"]').click();
      const modal = document.querySelector('[data-tp="modal"]');
      const txt = modal.textContent;
      const rows = modal.querySelectorAll('[data-tp-cam-lat]').length;
      const wasOpen = !modal.hidden;
      const row = [...modal.querySelectorAll('.tp-oob-row[data-tp-cam-lat]')].find((b) => b.dataset.tpCamLat);
      row?.click();
      await new Promise((r) => setTimeout(r, 400));
      const vp = window.__MGRS_APP__.mapLayer.getViewport();
      const dist = row ? Math.hypot(vp.centerLat - Number(row.dataset.tpCamLat), vp.centerLon - Number(row.dataset.tpCamLon)) : null;
      return { open: wasOpen, title: modal.querySelector('[data-tp="modalTitle"]').textContent, hot: /Горячие точки/.test(txt), idle: /Свои вне контакта/.test(txt), uneng: /Контакты противника без наших/.test(txt), rows, closedAfter: modal.hidden, dist };
    })()`);
    assert(tpOob.open && tpOob.title === "Состав сил (OOB)" && tpOob.hot && tpOob.idle && tpOob.uneng && tpOob.rows >= 1, `${label}: OOB modal ${JSON.stringify(tpOob)}`);
    assert(tpOob.closedAfter && tpOob.dist !== null && tpOob.dist < 0.002, `${label}: OOB camera jump ${JSON.stringify(tpOob)}`);

    const tpOvt = await evalJs(`(() => {
      document.querySelector('[data-tt="layersBtn"]').click();
      document.querySelector('[data-tp-open="ovt"]').click();
      const modal = document.querySelector('[data-tp="modal"]');
      const total = modal.querySelectorAll('.tp-ovt-row').length;
      modal.querySelector('[data-tp-ovt-side="rf"]').click();
      const rf = modal.querySelectorAll('.tp-ovt-row').length;
      const rfOk = [...modal.querySelectorAll('.tp-ovt-row')].every((r) => r.dataset.ovtSide === 'rf' || r.dataset.ovtSide === 'both');
      modal.querySelector('[data-tp-ovt-side="all"]').click();
      const sel = modal.querySelector('[data-tp="ovtCategory"]');
      sel.value = 'armor_vehicles'; sel.dispatchEvent(new Event('change'));
      const armor = modal.querySelectorAll('.tp-ovt-row').length;
      sel.value = 'all'; sel.dispatchEvent(new Event('change'));
      const search = modal.querySelector('[data-tp="ovtSearch"]');
      search.value = 'АГС-17'; search.dispatchEvent(new Event('input'));
      const found = [...modal.querySelectorAll('.tp-ovt-row')].some((r) => r.dataset.ovtId === 'weapon_ags17');
      search.value = ''; search.dispatchEvent(new Event('input'));
      const title = modal.querySelector('[data-tp="modalTitle"]').textContent;
      const overflowX = document.documentElement.scrollWidth - window.innerWidth;
      modal.querySelector('[data-tp="modalClose"]').click();
      return { title, total, rf, rfOk, armor, found, closed: modal.hidden, overflowX };
    })()`);
    assert(tpOvt.title === "ОВТ" && tpOvt.total === 92, `${label}: OVT catalog ${JSON.stringify(tpOvt)}`);
    assert(tpOvt.rf > 0 && tpOvt.rf < 92 && tpOvt.rfOk && tpOvt.armor > 0 && tpOvt.armor < 92 && tpOvt.found, `${label}: OVT filters ${JSON.stringify(tpOvt)}`);
    assert(tpOvt.closed && tpOvt.overflowX <= 0, `${label}: OVT close ${JSON.stringify(tpOvt)}`);

    const tpSave = await evalJs(`(() => {
      document.querySelector('[data-tt="layersBtn"]').click();
      document.querySelector('[data-tp-open="save"]').click();
      const rec = window.__MGRS_APP__.tacticalPanels.getSavedRecording();
      const flash = document.getElementById('flash')?.textContent || '';
      return { saved: !!rec, mode: rec?.saveMode, snaps: rec?.snapshots?.length ?? 0, flash };
    })()`);
    assert(tpSave.saved && tpSave.mode === "manual" && tpSave.snaps >= 1 && /Бой сохранён вручную/.test(tpSave.flash), `${label}: manual save ${JSON.stringify(tpSave)}`);

    const tpReplay = await evalJs(`(async () => {
      document.querySelector('[data-tt="layersBtn"]').click();
      document.querySelector('[data-tp-open="replay"]').click();
      const bar = document.querySelector('[data-tp="replayBar"]');
      const shown = !bar.hidden;
      const slider = bar.querySelector('[data-tp="replaySlider"]');
      const controls = ['replayBack', 'replayPlay', 'replayFwd', 'replayExit'].every((k) => !!bar.querySelector('[data-tp="' + k + '"]')) && bar.querySelectorAll('[data-tp-speed]').length === 3;
      const lifted = window.__MGRS_APP__.tacticalPanels.getReplayState()?.fogOfWarLifted;
      bar.querySelector('[data-tp-speed="4"]').click();
      const speed = window.__MGRS_APP__.tacticalPanels.getReplayState()?.playbackSpeed;
      bar.querySelector('[data-tp="replayFwd"]').click();
      const idx = window.__MGRS_APP__.tacticalPanels.getReplayState()?.currentIndex;
      const lbl = bar.querySelector('[data-tp="replayLabel"]').textContent;
      const overflowX = document.documentElement.scrollWidth - window.innerWidth;
      const br = bar.getBoundingClientRect();
      bar.querySelector('[data-tp="replayExit"]').click();
      await new Promise((r) => setTimeout(r, 100));
      return { shown, slider: !!slider, controls, lifted, speed, idx, lbl, overflowX, inView: br.left >= 0 && br.right <= window.innerWidth + 1, closed: bar.hidden, replaying: window.__MGRS_APP__.tacticalPanels.isReplaying() };
    })()`);
    assert(tpReplay.shown && tpReplay.slider && tpReplay.controls && tpReplay.lifted === true, `${label}: replay bar ${JSON.stringify(tpReplay)}`);
    assert(tpReplay.speed === 4 && /\d+\/\d+/.test(tpReplay.lbl), `${label}: replay speed/slider ${JSON.stringify(tpReplay)}`);
    assert(tpReplay.closed && !tpReplay.replaying && tpReplay.overflowX <= 0 && tpReplay.inView, `${label}: replay exit/layout ${JSON.stringify(tpReplay)}`);

    const tpRes = await evalJs(`(async () => {
      // requirement change 2027-01-01 06:23: higher-HQ grants are disabled; only the selected battalion's TOE is available
      const hqGame = window.__MGRS_APP__.state;
      hqGame.scenario = {
        ...(hqGame.scenario || {}),
        higherHqSupport: { zsu: { fire: ['brigade_155_battery', 'brigade_mlrs_section'], recon: ['brigade_uav', 'brigade_rtr', 'brigade_kbr'] } },
      };
      document.querySelector('[data-tt="layersBtn"]').click();
      document.querySelector('[data-tp-open="reserves"]').click();
      const modal = document.querySelector('[data-tp="modal"]');
      const title = modal.querySelector('[data-tp="modalTitle"]').textContent;
      const before = modal.querySelectorAll('[data-reserve-id]').length;
      modal.querySelector('[data-tp-commit]')?.click();
      const st1 = modal.querySelector('[data-reserve-id]')?.dataset.reserveStatus;
      // requirement change 2027-01-01 06:23: higher-HQ grants are disabled; only the selected battalion's TOE is available
      const controls = ['salvoAsset', 'reqSalvo', 'reqSalvoPick', 'reconAsset', 'reqRecon', 'reqReconPick'];
      const controlsDisabled = controls.every((k) => modal.querySelector('[data-tp="' + k + '"]')?.disabled === true);
      modal.querySelector('[data-tp="reqSalvo"]').click();
      modal.querySelector('[data-tp="reqRecon"]').click();
      const reqs = [...modal.querySelectorAll('[data-hq-request]')].length;
      await new Promise((resolve) => setTimeout(resolve, 250));
      const refusals = [['fire', 'hqFireRefusal'], ['istar', 'hqReconRefusal']].map(([tab, key]) => {
        const el = modal.querySelector('[data-tp="' + key + '"]');
        if (!el) return { missing: true };
        [...modal.querySelectorAll('.hq-tab')].find((b) => b.dataset.hqTab === tab)?.click();
        const pages = modal.querySelector('.hq-pages');
        const page = el.closest('.hq-page');
        if (pages && page) pages.scrollTo({ left: [...pages.children].indexOf(page) * pages.clientWidth, behavior: 'instant' });
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return {
          text: el.textContent.trim(),
          visible: r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden',
          fits: r.left >= -1 && r.right <= window.innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1,
          tab: page?.dataset.hqPage || null,
        };
      });
      const hqOverflow = document.documentElement.scrollWidth - window.innerWidth;
      const logOk = window.__MGRS_APP__.state.log.some((e) => /старш|Резерв/i.test(String(e.text || '')));
      modal.querySelector('[data-tp="modalClose"]').click();
      document.querySelector('[data-tt="closeLayers"]').click();
      return { title, before, st1, reqs, controlsDisabled, refusals, hqOverflow, logOk, closed: modal.hidden, drawerClosed: document.getElementById('ttLayersDrawer').hidden };
    })()`);
    // requirement change 2027-01-01 06:23: higher-HQ grants are disabled; only the selected battalion's TOE is available
    assert(/Штаб.*HQ/.test(tpRes.title) && tpRes.before >= 1 && tpRes.st1 === "deploying" && tpRes.reqs === 0 && tpRes.logOk, `${label}: reserves panel ${JSON.stringify(tpRes)}`);
    // requirement change 2027-01-01 06:23: higher-HQ grants are disabled; only the selected battalion's TOE is available
    assert(tpRes.controlsDisabled && tpRes.hqOverflow <= 0 && tpRes.refusals.length === 2 &&
      tpRes.refusals.every((r, i) => r.visible && r.fits && r.text === hqRefusalRu && r.tab === (i === 0 ? 'fire' : 'istar')),
      label + ': reserves refusal ' + JSON.stringify(tpRes));
    assert(tpRes.closed && tpRes.drawerClosed, `${label}: reserves close ${JSON.stringify(tpRes)}`);

    const tpPoint = await evalJs(`(() => {
      const wp = window.__MGRS_APP__.mapLayer.screenToWorld(120, 220);
      window.__MGRS_APP__.showMapInfo(wp);
      const info = document.getElementById('info');
      const txt = info.textContent;
      const ok = ['MGRS', 'Высота земли', 'Skyline', 'Местность / грунт', 'Уклон', 'Локальная погода'].every((s) => txt.includes(s)) && !txt.includes('NaN');
      info.querySelector('#infoClose').click();
      return { ok, hidden: getComputedStyle(info).display === 'none' };
    })()`);
    assert(tpPoint.ok && tpPoint.hidden, `${label}: map point card ${JSON.stringify(tpPoint)}`);

    const tpFire = await evalJs(`(() => {
      const app = window.__MGRS_APP__;
      const shooter = app.state.units.find((u) => u.side === 'zsu');
      const target = app.state.units.find((u) => u.side === 'rf');
      if (!shooter || !target) return { skip: true };
      const prevRoe = shooter.roe;
      shooter.roe = 'weapons_hold';
      const res = app.setFireTarget(shooter.id, target.id);
      const card = document.querySelector('[data-tp="fireRefusal"]');
      const softShown = !card.hidden && !!card.querySelector('[data-tp="softBlocks"]') && /ROE/.test(card.textContent);
      const overrideBtn = card.querySelector('[data-tp="fireOverride"]');
      const overrideLabel = overrideBtn?.textContent.trim();
      overrideBtn?.click();
      const assigned = shooter.fireTargetId === target.id;
      app.setFireTarget(shooter.id, null);
      shooter.roe = prevRoe;
      const prevAmmo = shooter.ammo;
      shooter.ammo = 0;
      shooter.roe = 'weapons_hold';
      app.setFireTarget(shooter.id, target.id);
      const hardShown = !card.hidden && !!card.querySelector('[data-tp="hardBlocks"]');
      const noOverride = !card.querySelector('[data-tp="fireOverride"]');
      card.querySelector('[data-tp="fireCancel"]')?.click();
      shooter.ammo = prevAmmo;
      shooter.roe = prevRoe;
      return { refused: res.refused === true, softShown, overrideLabel, assigned, hardShown, noOverride, hidden: card.hidden };
    })()`);
    assert(!tpFire.skip && (tpFire.refused && tpFire.softShown && tpFire.overrideLabel === "Всё равно выстрелить" && tpFire.assigned && tpFire.hardShown && tpFire.noOverride && tpFire.hidden),
      `${label}: fire refusal breakdown ${JSON.stringify(tpFire)}`);
    console.log(`PASS  Chrome ${label}: blocks 9/10 tools — layers default OFF/toggle, OOB+camera, ОВТ 92+filters, manual save, replay bar, reserves/HQ, point card, fire refusal OK`);

    // UX-волна (мобильный <= 768px): открытая боковая шторка сворачивается при открытии радиального меню,
    // и радиальное меню (вместе с плашкой подсказки) не перекрывает кнопки/вкладки шторок и ручку карточки.
    if (width <= 768) {
      const uxRad = await evalJs(`(async () => {
        const app = window.__MGRS_APP__;
        if (app.radial.isOpen()) app.radial.close();
        app.setDrawer(null);
        const zsuUnit = app.state.units.find((u) => u.side === 'zsu' && !u.isHq) || app.state.units.find((u) => u.side === 'zsu');
        app.selectUnit(zsuUnit.id);
        app.setDrawer('layers');
        await new Promise((r) => setTimeout(r, 120));
        const layers = document.getElementById('ttLayersDrawer');
        const drawerOpenBefore = !!layers && !layers.hidden;
        app.openRadialForUnit(zsuUnit.id);
        await new Promise((r) => setTimeout(r, 200));
        const radialOpen = app.radial.isOpen();
        const drawerCollapsed = (!layers || layers.hidden) && document.getElementById('ttLogDrawer').hidden;
        const vis = (el) => {
          if (!el || el.hidden) return false;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
          if (el.closest('[hidden]')) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const rectOf = (el) => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; };
        const host = document.getElementById('radialMenuHost');
        const svg = host && host.querySelector('svg');
        const parts = [];
        if (svg && vis(host)) parts.push({ name: 'radial', ...rectOf(svg) });
        else if (host && vis(host)) parts.push({ name: 'radial', ...rectOf(host) });
        const pill = document.getElementById('radialPromptPill');
        if (pill && vis(pill) && pill.classList.contains('show')) parts.push({ name: 'promptPill', ...rectOf(pill) });
        const candidates = [...document.querySelectorAll('[data-tt="layersBtn"], [data-tt="logBtn"], [data-tt="menu"], .tt-drawer-close, .tt-drawer, .tt-handle, [data-tt="handle"], .tt-layer-row, [aria-controls="ttLayersDrawer"], [aria-controls="ttLogDrawer"]')];
        const overlaps = [];
        let checked = 0;
        for (const el of candidates) {
          if (!vis(el)) continue;
          checked++;
          const b = rectOf(el);
          for (const a of parts) {
            const w = Math.min(a.r, b.r) - Math.max(a.l, b.l);
            const h = Math.min(a.b, b.b) - Math.max(a.t, b.t);
            if (w > 0.5 && h > 0.5) overlaps.push({ target: el.id || el.className || el.getAttribute('data-tt'), part: a.name, px: Math.round(w) + 'x' + Math.round(h) });
          }
        }
        const out = { drawerOpenBefore, radialOpen, drawerCollapsed, parts: parts.length, checked, overlaps };
        app.radial.close();
        await new Promise((r) => setTimeout(r, 80));
        out.bodyClassCleared = !document.body.classList.contains('ux-radial-open');
        return out;
      })()`);
      assert(uxRad.drawerOpenBefore && uxRad.radialOpen, `${label}: UX drawer/radial precondition ${JSON.stringify(uxRad)}`);
      assert(uxRad.drawerCollapsed, `${label}: side drawer did not auto-collapse when radial menu opened ${JSON.stringify(uxRad)}`);
      assert(uxRad.parts >= 1 && uxRad.checked >= 2, `${label}: UX overlap check found nothing to compare ${JSON.stringify(uxRad)}`);
      assert(uxRad.overlaps.length === 0, `${label}: radial menu overlaps drawer toggles/tabs: ${JSON.stringify(uxRad.overlaps)}`);
      console.log(`PASS  Chrome ${label}: UX mobile — drawer auto-collapsed on radial open, 0px overlap radial vs drawer toggles/tabs (${uxRad.checked} controls checked)`);
    }

    // UX-волна: очередь приказов в развёрнутой карточке, подложка «Спутник (Esri)» и тумблер «3D-здания» в «Слоях».
    const uxUi = await evalJs(`(async () => {
      const app = window.__MGRS_APP__;
      app.setDrawer(null);
      const zsuUnit = app.state.units.find((u) => u.side === 'zsu' && !u.isHq) || app.state.units.find((u) => u.side === 'zsu');
        const zsuCard = app.state.units.find((u) => u.side === 'zsu' && !u.isHq) || app.state.units.find((u) => u.side === 'zsu');
      app.selectUnit(zsuCard.id);
      app.toggleSheetExpanded(true);
      await new Promise((r) => setTimeout(r, 120));
      const sec = document.querySelector('[data-tt="details"] [data-ux="orderQueue"]');
      const head = sec && sec.querySelector('[data-oq-toggle]');
      const collapsedInitially = !!sec && !sec.querySelector('.ux-oq-body');
      head?.click();
      await new Promise((r) => setTimeout(r, 80));
      const sec2 = document.querySelector('[data-ux="orderQueue"]');
      const types = [...(sec2?.querySelectorAll('[data-oq-type]') || [])].map((b) => b.dataset.oqType);
      const forbidden = [...(sec2?.querySelectorAll('button') || [])].some((b) => /расстанов|телепорт|перестанов|deploy|teleport/i.test(b.textContent + ' ' + (b.dataset.oqType || '')));
      sec2?.querySelector('[data-oq-type="dig_in"]')?.click();
      await new Promise((r) => setTimeout(r, 60));
      document.querySelector('[data-ux="orderQueue"] [data-oq-add]')?.click();
      await new Promise((r) => setTimeout(r, 80));
      const countAfterAdd = Number(document.querySelector('[data-ux="orderQueue"] [data-oq-count]')?.dataset.oqCount || 0);
      const stages = document.querySelectorAll('[data-ux="orderQueue"] .ux-oq-item').length;
      document.querySelector('[data-ux="orderQueue"] [data-oq-cancel]')?.click();
      await new Promise((r) => setTimeout(r, 80));
      const countAfterCancel = Number(document.querySelector('[data-ux="orderQueue"] [data-oq-count]')?.dataset.oqCount || 0);
      document.querySelector('[data-ux="orderQueue"] [data-oq-toggle]')?.click();
      app.toggleSheetExpanded(false);
      app.setDrawer('layers');
      await new Promise((r) => setTimeout(r, 120));
      const esri = document.querySelector('[data-tp-basemap="esri_satellite"]');
      const b3d = document.querySelector('[data-tp-buildings3d]');
      const b3dDefault = b3d?.getAttribute('aria-pressed');
      esri?.click();
      const esriPressed = esri?.getAttribute('aria-pressed');
      b3d?.click();
      const b3dOn = b3d?.getAttribute('aria-pressed');
      b3d?.click();
      document.querySelector('[data-tp-basemap="opentopomap"]')?.click();
      app.setDrawer(null);
      return {
        hasSection: !!sec, collapsedInitially, types, forbidden, countAfterAdd, stages, countAfterCancel,
        hasEsri: !!esri && /Спутник/.test(esri.textContent + ' ' + (esri.getAttribute('aria-label') || '')), hasB3d: !!b3d, b3dDefault, esriPressed, b3dOn,
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
      };
    })()`);
    assert(uxUi.hasSection && uxUi.collapsedInitially && uxUi.types.length === 8 && !uxUi.forbidden, `${label}: order queue section ${JSON.stringify(uxUi)}`);
    assert(uxUi.countAfterAdd === 1 && uxUi.stages === 1 && uxUi.countAfterCancel === 0, `${label}: order queue add/cancel ${JSON.stringify(uxUi)}`);
    assert(uxUi.hasEsri && uxUi.hasB3d && uxUi.b3dDefault === 'false' && uxUi.esriPressed === 'true' && uxUi.b3dOn === 'true' && uxUi.overflowX <= 0, `${label}: basemap/3D toggles ${JSON.stringify(uxUi)}`);
    console.log(`PASS  Chrome ${label}: UX — order queue in expanded card (add/cancel, tactical only), Esri satellite basemap + 3D-buildings toggle (default OFF)`);

    // UX addendum (iPhone Safari): без кнопки «Подробнее/Свернуть», свайп/тап по ручке, шкалы карточки,
    // контраст меню «Слои», плашка подсказки vs «Отмена», UTM без NaN, попап точки над циклером, округление зума.
    const uxAdd = await evalJs(`(async () => {
      const app = window.__MGRS_APP__;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const rect = (el) => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; };
      const ov = (a, b) => { const w = Math.min(a.r, b.r) - Math.max(a.l, b.l); const h = Math.min(a.b, b.b) - Math.max(a.t, b.t); return w > 0.5 && h > 0.5 ? Math.round(w * h) : 0; };
      if (app.radial.isOpen()) app.radial.close();
      app.setDrawer(null);
      const zsu = app.state.units.find((u) => u.side === 'zsu' && !u.isHq) || app.state.units.find((u) => u.side === 'zsu');
      app.selectUnit(zsu.id);
      app.toggleSheetExpanded(false);
      await sleep(120);
      // 1. Кнопка «Подробнее / Свернуть» не видна
      const more = document.querySelector('[data-tt="more"]');
      const moreVisible = !!more && !more.hidden && getComputedStyle(more).display !== 'none' && more.getBoundingClientRect().width > 0;
      const sheet = document.querySelector('[data-tt="sheet"]');
      // шкалы
      const tracks = [...document.querySelectorAll('[data-tt="bars"] .tt-bar-track')].filter((t) => getComputedStyle(t.closest('.tt-bar')).display !== 'none').map((t) => { const r = t.getBoundingClientRect(); const cs = getComputedStyle(t); return { w: Math.round(r.width), h: Math.round(r.height), display: cs.display }; });
      // свайп вверх по ручке
      const handle = document.querySelector('[data-tt="handle"]');
      const hr = handle.getBoundingClientRect();
      const cx = hr.left + hr.width / 2;
      const cy = hr.top + hr.height / 2;
      const ptr = (type, y) => handle.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: cx, clientY: y }));
      ptr('pointerdown', cy);
      ptr('pointermove', cy - 40);
      ptr('pointerup', cy - 40);
      await sleep(120);
      const expandedAfterSwipeUp = sheet.classList.contains('expanded');
      ptr('pointerdown', cy);
      ptr('pointermove', cy + 40);
      ptr('pointerup', cy + 40);
      await sleep(120);
      const collapsedAfterSwipeDown = !sheet.classList.contains('expanded');
      // тап по ручке (pointerdown/up без смещения + click)
      ptr('pointerdown', cy);
      ptr('pointerup', cy);
      handle.click();
      await sleep(120);
      const expandedAfterTap = sheet.classList.contains('expanded');
      ptr('pointerdown', cy);
      ptr('pointerup', cy);
      handle.click();
      await sleep(120);
      const collapsedAfterSecondTap = !sheet.classList.contains('expanded');

      // 2. Меню «Слои»: тёмный фон, светлый текст, без системного стиля
      app.setDrawer('layers');
      await sleep(150);
      const lum = (css) => {
        const m = /rgba?\\(([^)]+)\\)/.exec(css || '');
        if (!m) return null;
        const p = m[1].split(',').map((x) => parseFloat(x));
        if (p.length > 3 && p[3] < 0.5) return null;
        const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
        return 0.2126 * f(p[0]) + 0.7152 * f(p[1]) + 0.0722 * f(p[2]);
      };
      const layerBtns = [...document.querySelectorAll('#ttLayersDrawer button')].filter((b) => b.getBoundingClientRect().width > 0);
      const layerStyles = layerBtns.map((b) => {
        const cs = getComputedStyle(b);
        const bg = lum(cs.backgroundColor);
        const fg = lum(cs.color);
        const contrast = bg === null || fg === null ? 0 : (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05);
        return { cls: b.className, bg: cs.backgroundColor, fg: cs.color, bgLum: bg, contrast: Math.round(contrast * 100) / 100, appearance: cs.webkitAppearance || cs.appearance };
      });
      const pill = document.getElementById('radialPromptPill');
      // 3. Плашка подсказки при открытом меню «Слои» скрыта
      pill.classList.add('show');
      await sleep(40);
      const pillHiddenWithLayers = getComputedStyle(pill).display === 'none';
      app.setDrawer(null);
      await sleep(80);

      // 3b. Длинный текст плашки не перекрывает «Отмена»
      document.getElementById('radialPromptText').textContent = (zsu.shortName || zsu.name) + ': выберите цель огня (тап по отряду РФ)';
      pill.classList.add('show');
      await sleep(60);
      const pillShown = getComputedStyle(pill).display !== 'none';
      const txtR = rect(document.getElementById('radialPromptText'));
      const cancelR = rect(document.getElementById('radialPromptCancel'));
      const pillTextCancelOverlap = ov(txtR, cancelR);
      const pillDisplay = getComputedStyle(pill).display;
      pill.classList.remove('show');

      // 4. Попап «Точка AO · MGRS»: строгое правило открытия + UTM без NaN + 0 px перекрытия с циклером
      const canvas = document.getElementById('map');
      const cvs = canvas.getBoundingClientRect();
      const info = document.getElementById('info');
      const infoShown = () => getComputedStyle(info).display !== 'none' && info.getBoundingClientRect().height > 0;
      // Пустая точка карты: без подразделений рядом
      let ex = null; let ey = null;
      outer: for (let fy = 0.2; fy <= 0.6; fy += 0.05) {
        for (let fx = 0.15; fx <= 0.85; fx += 0.05) {
          const sx = cvs.width * fx; const sy = cvs.height * fy;
          const w = app.mapLayer.screenToWorld(sx, sy);
          const near = app.state.units.some((u) => u.position && Math.hypot(app.mapLayer.worldToScreen(u.position.lat, u.position.lon).x - sx, app.mapLayer.worldToScreen(u.position.lat, u.position.lon).y - sy) < 70);
          if (!near && w) { ex = cvs.left + sx; ey = cvs.top + sy; break outer; }
        }
      }
      const pev = (type, id, target) => target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: id, pointerType: 'touch', isPrimary: true, clientX: ex, clientY: ey }));
      const shortTap = async (id) => { pev('pointerdown', id, canvas); await sleep(60); pev('pointerup', id, window); await sleep(120); };
      const longPress = async (id) => { pev('pointerdown', id, canvas); await sleep(620); pev('pointerup', id, window); await sleep(120); };
      const closeInfo = () => { info.querySelector('#infoClose')?.click(); info.style.display = 'none'; };
      closeInfo();
      // a) короткий тап по пустой карте без выбранного подразделения — попап НЕ открывается
      app.selectUnit(null);
      await sleep(60);
      await shortTap(301);
      const shortTapNoSelectionOpens = infoShown();
      closeInfo();
      // b) короткий тап при выбранном подразделении — попап НЕ открывается
      app.selectUnit(zsu.id);
      await sleep(60);
      await shortTap(302);
      const shortTapSelectedOpens = infoShown();
      closeInfo();
      // c) long-press при выбранном подразделении — попап открывается
      app.selectUnit(zsu.id);
      await sleep(60);
      await longPress(303);
      const longPressSelectedOpens = infoShown();
      const selectedAfterLongPress = app.state.selectedUnitId;
      const cyclerSel = document.getElementById('ttUnitCycler');
      const cyclerVisibleSelected = !!cyclerSel && !cyclerSel.hidden && getComputedStyle(cyclerSel).display !== 'none' && cyclerSel.getBoundingClientRect().height > 0;
      const infoCyclerOverlapSelected = longPressSelectedOpens && cyclerVisibleSelected ? ov(rect(info), rect(cyclerSel)) : -1;
      const infoAboveCyclerSelected = longPressSelectedOpens && cyclerVisibleSelected ? rect(info).b <= rect(cyclerSel).t + 0.5 : false;
      closeInfo();
      // d) long-press по пустой местности без выбранного подразделения — попап открывается
      app.selectUnit(null);
      await sleep(60);
      await longPress(304);
      const infoVisible = infoShown();
      const infoText = info.textContent || '';
      const utmLine = (infoText.match(/UTM:[^\\n]*/) || [''])[0];
      const cycler = document.getElementById('ttUnitCycler');
      const cyclerVisible = !!cycler && !cycler.hidden && getComputedStyle(cycler).display !== 'none' && cycler.getBoundingClientRect().height > 0;
      const infoCyclerOverlap = infoVisible && cyclerVisible ? ov(rect(info), rect(cycler)) : 0;
      const infoAboveCycler = infoVisible && cyclerVisible ? rect(info).b <= rect(cycler).t + 0.5 : null;
      const infoRectDbg = infoVisible ? rect(info) : null;
      const cyclerRectDbg = cycler ? rect(cycler) : null;
      closeInfo();

      // 5. Зум округляется
      const zv = document.getElementById('tacZoomVal');
      if (app.mapLayer && app.mapLayer.setZoom) app.mapLayer.setZoom(15.49461669);
      await sleep(80);
      app.renderAll && app.renderAll();
      await sleep(80);
      const zoomText = zv ? zv.textContent.trim() : '';
      const zoomNow = app.mapLayer && app.mapLayer.getViewport ? app.mapLayer.getViewport().zoom : null;
      return {
        moreVisible, tracks, expandedAfterSwipeUp, collapsedAfterSwipeDown, expandedAfterTap, collapsedAfterSecondTap,
        layerBtnCount: layerBtns.length, layerStyles, pillHiddenWithLayers, pillShown, pillTextCancelOverlap, pillDisplay,
        infoVisible, utmLine, hasNaN: /NaN/.test(infoText), cyclerVisible, infoCyclerOverlap, infoAboveCycler, zoomText, zoomNow,
        emptyPointFound: ex !== null, shortTapNoSelectionOpens, shortTapSelectedOpens, longPressSelectedOpens, selectedAfterLongPress, infoRectDbg, cyclerRectDbg,
        cyclerVisibleSelected, infoCyclerOverlapSelected, infoAboveCyclerSelected,
      };
    })()`);
    assert(!uxAdd.moreVisible, `${label}: «Подробнее/Свернуть» button still visible ${JSON.stringify(uxAdd.moreVisible)}`);
    assert(uxAdd.expandedAfterSwipeUp && uxAdd.collapsedAfterSwipeDown && uxAdd.expandedAfterTap && uxAdd.collapsedAfterSecondTap,
      `${label}: grab handle swipe/tap toggle failed ${JSON.stringify(uxAdd)}`);
    assert(uxAdd.tracks.length >= 3 && uxAdd.tracks.every((t) => t.w >= 24 && t.h >= 3 && t.h <= 10 && t.display === 'block'),
      `${label}: stat bar tracks collapsed ${JSON.stringify(uxAdd.tracks)}`);
    assert(uxAdd.layerBtnCount >= 5 && uxAdd.layerStyles.every((s) => s.bgLum !== null && s.bgLum < 0.2 && s.contrast >= 4.5 && s.appearance === 'none'),
      `${label}: layers menu buttons low contrast / native appearance ${JSON.stringify(uxAdd.layerStyles)}`);
    assert(uxAdd.pillHiddenWithLayers, `${label}: #radialPromptPill visible while Layers menu open`);
    assert(uxAdd.pillShown && uxAdd.pillTextCancelOverlap === 0, `${label}: #radialPromptPill text overlaps «Отмена» ${JSON.stringify({ pillShown: uxAdd.pillShown, ov: uxAdd.pillTextCancelOverlap, d: uxAdd.pillDisplay })}`);
    assert(uxAdd.emptyPointFound, `${label}: no empty map point found for popover trigger test`);
    assert(!uxAdd.shortTapNoSelectionOpens && !uxAdd.shortTapSelectedOpens, `${label}: short tap on empty map opened «Точка AO · MGRS» ${JSON.stringify(uxAdd)}`);
    assert(uxAdd.longPressSelectedOpens && uxAdd.selectedAfterLongPress, `${label}: long-press with a selected unit did not open «Точка AO · MGRS» or lost selection ${JSON.stringify(uxAdd)}`);
    assert(uxAdd.infoVisible && !uxAdd.hasNaN && /UTM:/.test(uxAdd.utmLine) && /\d+E\s*\/\s*\d+N/.test(uxAdd.utmLine),
      `${label}: map point popover UTM invalid ${JSON.stringify({ infoVisible: uxAdd.infoVisible, utm: uxAdd.utmLine, hasNaN: uxAdd.hasNaN })}`);
    if (width <= 768) {
      assert(uxAdd.cyclerVisibleSelected && uxAdd.infoCyclerOverlapSelected === 0 && uxAdd.infoAboveCyclerSelected,
        `${label}: map point popover overlaps unit cycler ${JSON.stringify({ ov: uxAdd.infoCyclerOverlap, above: uxAdd.infoAboveCycler })}`);
    }
    assert(/^z\d+$/.test(uxAdd.zoomText) && uxAdd.zoomText === 'z' + Math.round(uxAdd.zoomNow),
      `${label}: zoom indicator not rounded ${JSON.stringify({ zoomText: uxAdd.zoomText, zoomNow: uxAdd.zoomNow })}`);
    console.log(`PASS  Chrome ${label}: UX addendum — no «Подробнее» button, handle swipe/tap, 4 bar tracks, layers contrast, prompt pill, UTM ${uxAdd.utmLine.trim()}, popover/cycler overlap ${uxAdd.infoCyclerOverlap}px, zoom ${uxAdd.zoomText}`);

    // UX polish: бейдж «LOS: …» не перекрывает блок кнопок «+ / − / центр» (#tacRightControls).
    const losBadge = await evalJs(`(async () => {
      const app = window.__MGRS_APP__;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const canvas = document.getElementById('map');
      const cr = canvas.getBoundingClientRect();
      const rc = document.getElementById('tacRightControls').getBoundingClientRect();
      const target = { x: rc.left - cr.left + rc.width / 2, y: rc.top - cr.top + rc.height / 2 };
      const from = { x: Math.max(10, target.x - 120), y: Math.max(80, target.y - 160) };
      const a = app.mapLayer.screenToWorld(from.x, from.y);
      const b = app.mapLayer.screenToWorld(target.x, target.y);
      // Плавающие бейджи показываются только для активного выбранного отряда.
      if (!app.state.selectedUnitId) { const fu = (app.state.units || []).find((u) => u && app.isPlayerControllable(u.id)) || (app.state.units || [])[0]; if (fu) app.selectUnit(fu.id); }
      app.mapLayer.setLosRay({ from: a, to: b, clear: true });
      app.mapLayer.render(app.state);
      await sleep(80);
      const badge = app.mapLayer.getLosBadgeRect();
      app.mapLayer.setLosRay(null);
      app.mapLayer.render(app.state);
      if (!badge) return { badge: null };
      const br = { l: cr.left + badge.x, t: cr.top + badge.y, r: cr.left + badge.x + badge.w, b: cr.top + badge.y + badge.h };
      const w = Math.min(br.r, rc.right) - Math.max(br.l, rc.left);
      const h = Math.min(br.b, rc.bottom) - Math.max(br.t, rc.top);
      return { badge, overlap: w > 0.5 && h > 0.5 ? Math.round(w * h) : 0, gap: Math.round(rc.left - br.r) };
    })()`);
    assert(losBadge.badge && losBadge.overlap === 0, `${label}: LOS badge overlaps zoom/center buttons ${JSON.stringify(losBadge)}`);
    console.log(`PASS  Chrome ${label}: UX polish — LOS badge clear of +/−/center buttons (overlap ${losBadge.overlap}px, gap ${losBadge.gap}px)`);

    // iPhone touch: реальные координатные касания (CDP) по кнопкам «Информационные слои», «Резерв и штаб», «Состав сил (OOB)» и по «×».
    if (width <= 768) {
      const realTap = async (selector, desc) => {
        const pt = await evalJs(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return { missing: true };
          el.scrollIntoView({ block: 'center' });
          const r = el.getBoundingClientRect();
          const cx = r.left + r.width / 2; const cy = r.top + r.height / 2;
          const top = document.elementFromPoint(cx, cy);
          return { x: cx, y: cy, w: r.width, h: r.height, topmost: !!top && (top === el || el.contains(top)), topDesc: top ? (top.tagName + '.' + top.className + '#' + top.id) : null };
        })()`);
        assert(!pt.missing && pt.w > 0 && pt.h > 0, `${label}: ${desc} not found/visible ${JSON.stringify(pt)}`);
        assert(pt.topmost, `${label}: ${desc} is covered by another element ${JSON.stringify(pt)}`);
        await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: pt.x, y: pt.y, radiusX: 6, radiusY: 6, force: 1, id: 1 }] });
        await sleep(40);
        await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await sleep(220);
        return pt;
      };
      await evalJs(`(() => { const app = window.__MGRS_APP__; if (app.radial.isOpen()) app.radial.close(); app.setDrawer(null); document.querySelector('.tp-modal [data-tp="modalClose"]')?.click(); })()`);
      await sleep(100);
      // 1. Информационные слои
      await realTap('[data-tt="layersBtn"]', 'layers button');
      const layersOpen1 = await evalJs(`!document.getElementById('ttLayersDrawer').hidden`);
      assert(layersOpen1, `${label}: layers drawer did not open by real tap`);
      const beforePressed = await evalJs(`document.querySelector('#ttLayersDrawer [data-layer-key="losField"]').getAttribute('aria-pressed')`);
      await realTap('#ttLayersDrawer [data-layer-key="losField"]', 'layers toggle losField');
      const afterPressed = await evalJs(`document.querySelector('#ttLayersDrawer [data-layer-key="losField"]')?.getAttribute('aria-pressed')`);
      assert(beforePressed !== afterPressed, `${label}: real touch tap on layers toggle did not fire (${beforePressed} -> ${afterPressed})`);
      await realTap('#ttLayersDrawer [data-layer-key="losField"]', 'layers toggle losField restore');
      await realTap('#ttLayersDrawer [data-tt="closeLayers"]', 'layers close');
      const layersClosed = await evalJs(`document.getElementById('ttLayersDrawer').hidden`);
      assert(layersClosed, `${label}: layers drawer did not close by real tap on ×`);
      // 2. Резерв и штаб
      await realTap('[data-tt="menu"]', 'burger menu');
      await realTap('[data-tp-open="reserves"]', 'open reserves');
      const reservesOpen = await evalJs(`(() => { const m = document.querySelector('.tp-modal'); return !!m && !m.hidden && m.dataset.kind === 'reserves'; })()`);
      assert(reservesOpen, `${label}: reserves modal did not open by real tap`);
      const selH = await evalJs(`[...document.querySelectorAll('.tp-modal select')].map((s) => Math.round(s.getBoundingClientRect().height))`);
      assert(selH.length >= 2 && selH.every((h) => h > 0 && h <= 52), `${label}: reserves selects too tall ${JSON.stringify(selH)}`);
      // requirement change 2027-01-01 06:23: higher-HQ grants are disabled; only the selected battalion's TOE is available
      const reqBefore = await evalJs('document.querySelectorAll(".tp-modal [data-hq-request]").length');
      await realTap('.tp-modal [data-hq-tab="istar"]', 'HQ ISTAR tab');
      await sleep(500);
      await realTap('.tp-modal [data-tp="reqRecon"]', 'reserves request recon');
      const reqAfter = await evalJs('document.querySelectorAll(".tp-modal [data-hq-request]").length');
      assert(reqAfter === reqBefore, label + ': touch on disabled higher-HQ button created a request (' + reqBefore + ' -> ' + reqAfter + ')');
      const touchRefusal = await evalJs('document.querySelector(".tp-modal [data-tp=hqReconRefusal]")?.textContent.trim()');
      assert(touchRefusal === hqRefusalRu, label + ': touch refusal ' + touchRefusal);
      // requirement change 2027-01-01 06:23: the working touch action is retargeted to the battalion fire assets tab
      await realTap('.tp-modal [data-hq-tab="fire"]', 'HQ battalion fire assets tab');
      await sleep(500);
      const battalionTouch = JSON.parse(await evalJs('JSON.stringify((() => { const m = document.querySelector(".tp-modal"); const sel = m.querySelector("[data-tp=battalionFireAsset]"); const r = sel?.getBoundingClientRect(); return { tab: m.querySelector(".hq-tab.active")?.dataset.hqTab || null, enabled: !!sel && !sel.disabled, visible: !!r && r.width > 0 && r.height > 0 && r.left >= -1 && r.right <= window.innerWidth + 1 }; })())'));
      assert(battalionTouch.tab === 'fire' && battalionTouch.enabled && battalionTouch.visible, label + ': real touch tap on battalion fire tab did not fire (' + JSON.stringify(battalionTouch) + ')');
      await realTap('.tp-modal [data-tp="modalClose"]', 'reserves close');
      const reservesClosed = await evalJs(`document.querySelector('.tp-modal').hidden`);
      assert(reservesClosed, `${label}: reserves modal did not close by real tap on ×`);
      // 3. Состав сил (OOB)
      await realTap('[data-tt="menu"]', 'burger menu');
      await realTap('[data-tp-open="oob"]', 'open oob');
      const oobOpen = await evalJs(`(() => { const m = document.querySelector('.tp-modal'); return !!m && !m.hidden && m.dataset.kind === 'oob'; })()`);
      assert(oobOpen, `${label}: OOB modal did not open by real tap`);
      const oobText = await evalJs(`document.querySelector('.tp-modal [data-tp="modalBody"]').textContent`);
      assert(!/\d+\.\d+\s*м/.test(oobText), `${label}: OOB shows decimal distances: ${JSON.stringify(oobText.slice(0, 300))}`);
      const oobRowSel = '.tp-modal [data-tp-cam-lat]';
      const camBefore = await evalJs(`JSON.stringify(window.__MGRS_APP__.mapLayer.getViewport())`);
      const oobRows = await evalJs(`document.querySelectorAll(${JSON.stringify(oobRowSel)}).length`);
      if (oobRows > 0) await realTap(oobRowSel, 'oob row');
      const oobStillOrClosed = await evalJs(`document.querySelector('.tp-modal').hidden`);
      if (!oobStillOrClosed) {
        await realTap('.tp-modal [data-tp="modalClose"]', 'oob close');
      }
      const oobClosed = await evalJs(`document.querySelector('.tp-modal').hidden`);
      assert(oobClosed, `${label}: OOB modal did not close by real tap on ×`);
      await evalJs(`window.__MGRS_APP__.setDrawer(null)`);
      console.log(`PASS  Chrome ${label}: iPhone touch — real CDP taps fire in Layers/Reserves/OOB and × closes each; reserves selects ${JSON.stringify(selH)}; OOB integer distances; oobRows=${oobRows}`);

    // Мобильная миниатюризация свёрнутой карточки + FOW-честная карточка контакта противника.
    const mobCard = await evalJs(`(async () => {
      const app = window.__MGRS_APP__;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      if (app.radial.isOpen()) app.radial.close();
      app.setDrawer(null);
      const friendly = app.state.units.find((u) => u.side === 'zsu' && !u.isHq) || app.state.units.find((u) => u.side === 'zsu');
      app.selectUnit(friendly.id);
      app.toggleSheetExpanded(false);
      await sleep(120);
      const sheet = document.querySelector('[data-tt="sheet"]');
      const collapsedH = Math.round(sheet.getBoundingClientRect().height);
      const bars = sheet.querySelectorAll('.tt-bars .tt-bar').length;
      app.selectUnit(null);
      await sleep(100);
      const empty = document.querySelector('[data-tt="empty"]');
      const hiddenWhenNone = sheet.hidden && (!empty || empty.hidden || getComputedStyle(empty).display === 'none');
      const enemy = app.state.units.find((u) => u.side === 'rf');
      let enemyInfo = null;
      if (enemy) {
        const prevFow = app.state.fowEnabled;
        app.state.fowEnabled = false;
        app.selectUnit(enemy.id);
        app.toggleSheetExpanded(false);
        await sleep(120);
        const collapsedText = sheet.textContent || '';
        app.toggleSheetExpanded(true);
        await sleep(120);
        const expandedText = sheet.textContent || '';
        enemyInfo = {
          selected: app.state.selectedUnitId === enemy.id,
          collapsedText: collapsedText.slice(0, 400),
          expandedText: expandedText.slice(0, 600),
          honestCollapsed: /Опознание:/.test(collapsedText) && /Сенсор:/.test(collapsedText) && /Давность:/.test(collapsedText) && /BDA:/.test(collapsedText),
          honestExpanded: /Опознание:/.test(expandedText) && /BDA:/.test(expandedText),
          leakCollapsed: /БК|Морал|Топлив|Без приказа/.test(collapsedText),
          leakExpanded: /БК|Морал|Топлив|Без приказа/.test(expandedText),
          queue: !!sheet.querySelector('[data-ux="orderQueue"]'),
        };
        app.toggleSheetExpanded(false);
        app.state.fowEnabled = prevFow;
      }
      app.selectUnit(friendly.id);
      await sleep(80);
      return { collapsedH, bars, hiddenWhenNone, enemyInfo };
    })()`);
    if (width <= 768) {
      assert(mobCard.collapsedH <= 96 && mobCard.bars === 4, `${label}: collapsed friendly card too tall ${JSON.stringify(mobCard)}`);
    }
    assert(mobCard.hiddenWhenNone, `${label}: bottom card/hint visible with no selection ${JSON.stringify(mobCard)}`);
    assert(mobCard.enemyInfo && mobCard.enemyInfo.selected && mobCard.enemyInfo.honestCollapsed && mobCard.enemyInfo.honestExpanded && !mobCard.enemyInfo.leakCollapsed && !mobCard.enemyInfo.leakExpanded && !mobCard.enemyInfo.queue,
      `${label}: enemy card leaks internal intel or lacks honest intel ${JSON.stringify(mobCard.enemyInfo)}`);
    console.log(`PASS  Chrome ${label}: mobile card ${mobCard.collapsedH}px collapsed, hidden when none selected, enemy card FOW-honest`);

    }




    if (width <= 768) {
      const mobileFix = await evalJs(`(() => {
        const app = window.__MGRS_APP__;
        app.history.resetCampaign();
        const zsu = app.state.units.find((u) => u.side === 'zsu');
        if (zsu) app.selectUnit(zsu.id);
        const sheet = document.querySelector('.tt-unit-sheet');
        const sheetVisible = () => !!sheet && !sheet.hidden && getComputedStyle(sheet).display !== 'none' && getComputedStyle(sheet).visibility !== 'hidden';
        const sheetBefore = sheetVisible();

        // Накопить историю ходов
        document.querySelector('[data-tt="endBtn"]').click();
        if (!document.getElementById('ttPreTurnModal')?.hidden) document.querySelector('[data-tt="confirmEndTurn"]').click();
        if (zsu) app.selectUnit(zsu.id);

        app.setDrawer('log');
        const drawer = document.getElementById('ttLogDrawer');
        const logOpen = !!drawer && !drawer.hidden;
        const sheetHiddenWithLog = !sheetVisible();
        const tabs = Array.from(drawer.querySelectorAll('[data-log-tab]')).map((b) => b.textContent.trim());
        const histBox = drawer.querySelector('[data-tt="historyBox"]');
        const logBody = drawer.querySelector('[data-tt="logBody"]');
        const shown = (el) => !!el && getComputedStyle(el).display !== 'none';

        // По умолчанию активна вкладка «Журнал»
        const defaultTab = drawer.dataset.logTab;
        const journalTabActive = !!drawer.querySelector('[data-log-tab="journal"].is-active');
        const journalShownByDefault = shown(logBody);
        const historyHiddenByDefault = !shown(histBox);
        const journalScroll = logBody ? getComputedStyle(logBody).overflowY : '';
        const journalH = logBody ? Math.round(logBody.getBoundingClientRect().height) : 0;
        const drawerH = Math.round(drawer.getBoundingClientRect().height);

        drawer.querySelector('[data-log-tab="history"]')?.click();
        const historyTabActive = !!drawer.querySelector('[data-log-tab="history"].is-active');
        const historyShown = shown(histBox);
        const journalHiddenOnHistory = !shown(logBody);
        const historyScroll = getComputedStyle(histBox).overflowY;
        const historyTitle = histBox.querySelector('.tt-history-title')?.textContent.trim() || '';
        const rows = Array.from(histBox.querySelectorAll('[data-history-turn]'));
        const rowTexts = rows.map((r) => r.textContent.replace(/\\s+/g, ' ').trim());
        const rfLeak = rowTexts.some((t) => /РФ\\s*\\d+/.test(t));
        const contactsShown = rows.length > 0 && rowTexts.every((t) => /Контакты:\\s*\\d+/.test(t));
        const clearBtn = histBox.querySelector('[data-history-action="clear"]');
        const clearLabel = clearBtn ? clearBtn.textContent.trim() : '';
        const clearVisible = shown(clearBtn) && shown(histBox);

        const turnsBeforeClear = app.history.listTurns().length;
        const turnBeforeClear = app.state.turn;
        const unitsBeforeClear = app.state.units.length;
        const posBefore = { ...app.state.units.find((u) => u.id === zsu.id).position };
        clearBtn?.click();
        const turnsAfterClear = app.history.listTurns().length;
        const statePreserved = app.state.turn === turnBeforeClear
          && app.state.units.length === unitsBeforeClear
          && Math.hypot(app.state.units.find((u) => u.id === zsu.id).position.lat - posBefore.lat, app.state.units.find((u) => u.id === zsu.id).position.lon - posBefore.lon) < 1e-9;

        app.setDrawer(null);
        const sheetRestored = sheetVisible();
        // Повторное открытие — снова «Журнал» по умолчанию
        app.setDrawer('log');
        const reopenTab = drawer.dataset.logTab;
        const reopenJournal = shown(logBody) && !shown(histBox);
        app.setDrawer(null);

        const overlayChecks = {};
        const layersBtn = document.querySelector('[data-tt="layersBtn"]');
        layersBtn?.click();
        overlayChecks.layers = !document.getElementById('ttLayersDrawer').hidden && !sheetVisible();
        if (!document.getElementById('ttLayersDrawer').hidden) layersBtn?.click();
        overlayChecks.layersClosedRestores = sheetVisible();

        const tracks = Array.from(document.querySelectorAll('.tt-unit-sheet .tt-bar-track')).filter((el) => getComputedStyle(el.closest('.tt-bar')).display !== 'none').map((el) => Math.round(el.getBoundingClientRect().width));
        app.history.resetCampaign();
        return {
          sheetBefore, logOpen, sheetHiddenWithLog, tabs, defaultTab, journalTabActive, journalShownByDefault, historyHiddenByDefault,
          journalScroll, journalH, drawerH, historyTabActive, historyShown, journalHiddenOnHistory, historyScroll, historyTitle,
          rowTexts, rfLeak, contactsShown, clearLabel, clearVisible, turnsBeforeClear, turnsAfterClear, statePreserved,
          reopenTab, reopenJournal, sheetRestored, overlayChecks, tracks,
        };
      })()`);
      assert(mobileFix.logOpen && mobileFix.sheetHiddenWithLog, label + ": bottom unit drawer not hidden while journal open " + JSON.stringify(mobileFix));
      assert(mobileFix.tabs.includes("Журнал") && mobileFix.tabs.includes("История")
        && mobileFix.defaultTab === "journal" && mobileFix.journalTabActive && mobileFix.journalShownByDefault && mobileFix.historyHiddenByDefault
        && mobileFix.reopenTab === "journal" && mobileFix.reopenJournal,
        label + ": «Журнал» tab is not default " + JSON.stringify(mobileFix));
      assert(mobileFix.historyTabActive && mobileFix.historyShown && mobileFix.journalHiddenOnHistory && mobileFix.historyTitle === "История и сохранение" && mobileFix.clearVisible,
        label + ": «История» tab does not reveal history + clear button " + JSON.stringify(mobileFix));
      assert(/auto|scroll/.test(mobileFix.journalScroll) && /auto|scroll/.test(mobileFix.historyScroll),
        label + ": tabs lack independent scroll containers " + JSON.stringify(mobileFix));
      assert(!mobileFix.rfLeak && mobileFix.contactsShown, label + ": turn history leaks exact enemy strength " + JSON.stringify(mobileFix));
      assert(mobileFix.clearLabel === "Очистить историю" && mobileFix.turnsBeforeClear >= 2 && mobileFix.turnsAfterClear === 1 && mobileFix.statePreserved,
        label + ": clear history button missing or broken " + JSON.stringify(mobileFix));
      assert(mobileFix.overlayChecks.layers && mobileFix.overlayChecks.layersClosedRestores, label + ": layers overlay does not hide/restore bottom card " + JSON.stringify(mobileFix));
      assert(mobileFix.tracks.length >= 3 && mobileFix.tracks.every((w) => w >= 48), label + ": progress bar tracks narrower than 48px " + JSON.stringify(mobileFix.tracks));
      console.log("PASS  Chrome " + label + ": mobile overlays hide bottom card, journal default tab/history tab, no RF strength leak, clear history, bar tracks " + mobileFix.tracks.join("/"));
    }

    if (width <= 768) {
      const aarTap = async (selector, desc) => {
        const pt = await evalJs(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return { missing: true };
          el.scrollIntoView({ block: 'center' });
          const r = el.getBoundingClientRect();
          const cx = r.left + r.width / 2; const cy = r.top + r.height / 2;
          const top = document.elementFromPoint(cx, cy);
          return { x: cx, y: cy, w: r.width, h: r.height, pe: getComputedStyle(el).pointerEvents, topmost: !!top && (top === el || el.contains(top)), topDesc: top ? (top.tagName + '.' + top.className + '#' + top.id) : null };
        })()`);
        assert(!pt.missing && pt.w > 0 && pt.h > 0, label + ": " + desc + " not found/visible " + JSON.stringify(pt));
        assert(pt.topmost, label + ": " + desc + " is covered by another element " + JSON.stringify(pt));
        await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: pt.x, y: pt.y, radiusX: 6, radiusY: 6, force: 1, id: 1 }] });
        await sleep(40);
        await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await sleep(250);
        return pt;
      };
      await evalJs(`(() => {
        const app = window.__MGRS_APP__;
        app.history.resetCampaign();
        if (app.radial.isOpen()) app.radial.close();
        app.closeAar();
        const zsu = app.state.units.find((u) => u.side === 'zsu');
        if (zsu) app.selectUnit(zsu.id);
        app.setDrawer('log');
      })()`);
      await sleep(120);
      await aarTap('[data-tt="aarBtn"]', 'AAR trigger');
      const aarOpen1 = await evalJs(`(() => {
        const modal = document.getElementById('ttAarModal');
        const sheet = document.querySelector('.tt-unit-sheet');
        const vp = document.querySelector('#ttAarModal [data-aar-section="vp"]');
        const labels = vp ? [...vp.querySelectorAll('.tt-aar-kv span')].map((s) => s.textContent.trim()) : [];
        const rawRows = labels.filter((t) => /^(rf|zsu)$/i.test(t));
        const ammo = document.querySelector('#ttAarModal [data-aar-section="ammo"]')?.textContent.replace(/\\s+/g, ' ').trim() || '';
        return {
          open: !!modal && !modal.hidden && getComputedStyle(modal).display !== 'none',
          sheetHidden: !sheet || sheet.hidden || getComputedStyle(sheet).display === 'none',
          labels, rawRows, ammo,
          modalPE: modal ? getComputedStyle(modal).pointerEvents : null,
        };
      })()`);
      assert(aarOpen1.open, label + ": AAR did not open by real tap " + JSON.stringify(aarOpen1));
      assert(aarOpen1.sheetHidden, label + ": bottom unit drawer not hidden while AAR open " + JSON.stringify(aarOpen1));
      assert(aarOpen1.rawRows.length === 0 && aarOpen1.labels.length >= 1, label + ": AAR VP breakdown shows raw rf/zsu rows " + JSON.stringify(aarOpen1));
      await aarTap('#ttAarModal [data-tt="closeAar"]', 'AAR close x');
      const aarClosedX = await evalJs(`document.getElementById('ttAarModal').hidden === true && getComputedStyle(document.getElementById('ttAarModal')).display === 'none'`);
      assert(aarClosedX, label + ": AAR not closed by real touch tap on closeAar (x)");

      await evalJs(`window.__MGRS_APP__.openAar()`);
      await sleep(120);
      const aarOpen2 = await evalJs(`!document.getElementById('ttAarModal').hidden`);
      assert(aarOpen2, label + ": AAR did not reopen");
      await aarTap('#ttAarModal [data-tt="closeAarBtn"]', 'AAR close button');
      const aarClosedBtn = await evalJs(`document.getElementById('ttAarModal').hidden === true && getComputedStyle(document.getElementById('ttAarModal')).display === 'none'`);
      assert(aarClosedBtn, label + ": AAR not closed by real touch tap on closeAarBtn");
      await evalJs(`(() => { const app = window.__MGRS_APP__; app.setDrawer(null); app.history.resetCampaign(); })()`);
      console.log("PASS  Chrome " + label + ": AAR real touch close (x and Закрыть), bottom card hidden, VP rows " + JSON.stringify(aarOpen1.labels) + ", ammo " + aarOpen1.ammo);
    }

    if (width <= 768) {
      const peScroll = await evalJs(`(async () => {
        const app = window.__MGRS_APP__;
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const pe = (el) => el ? getComputedStyle(el).pointerEvents : 'missing';
        const out = { pointer: {}, scroll: {} };
        const closeTp = () => document.querySelector('.tp-modal [data-tp="modalClose"]')?.click();
        app.history.resetCampaign();
        if (app.radial.isOpen()) app.radial.close();
        app.setDrawer(null);
        closeTp();

        // Layers
        app.setDrawer('layers');
        await sleep(60);
        out.pointer.layers = pe(document.getElementById('ttLayersDrawer'));
        // OOB / Reserves / ОВТ
        for (const kind of ['oob', 'reserves', 'ovt']) {
          document.querySelector('[data-tp-open="' + kind + '"]')?.click();
          await sleep(80);
          const modal = document.querySelector('.tp-modal');
          out.pointer[kind] = modal && !modal.hidden ? pe(modal) : 'closed';
          if (kind === 'ovt') {
            const body = modal.querySelector('.tp-body');
            const cs = getComputedStyle(body);
            body.scrollTop = 0;
            body.scrollTop = 400;
            await sleep(60);
            out.scroll.ovt = { scrollTop: body.scrollTop, scrollHeight: body.scrollHeight, clientHeight: body.clientHeight, overflowY: cs.overflowY, minHeight: cs.minHeight, touchAction: cs.touchAction };
          }
          closeTp();
          await sleep(40);
        }
        app.setDrawer(null);

        // Journal + History
        for (let i = 0; i < 40; i++) app.state.log.push({ time: app.state.clock, kind: 'система', text: 'Тестовая запись журнала №' + (i + 1) });
        app.setDrawer('log');
        await sleep(80);
        const logDrawer = document.getElementById('ttLogDrawer');
        out.pointer.journal = pe(logDrawer);
        logDrawer.querySelector('[data-log-tab="journal"]')?.click();
        const logBody = logDrawer.querySelector('[data-tt="logBody"]');
        let cs = getComputedStyle(logBody);
        logBody.scrollTop = 0;
        logBody.scrollTop = 300;
        await sleep(60);
        out.scroll.journal = { scrollTop: logBody.scrollTop, scrollHeight: logBody.scrollHeight, clientHeight: logBody.clientHeight, overflowY: cs.overflowY, minHeight: cs.minHeight, touchAction: cs.touchAction };
        logDrawer.querySelector('[data-log-tab="history"]')?.click();
        const hist = logDrawer.querySelector('[data-tt="historyBox"]');
        cs = getComputedStyle(hist);
        out.scroll.history = { overflowY: cs.overflowY, minHeight: cs.minHeight, touchAction: cs.touchAction, display: cs.display };
        app.setDrawer(null);

        // AAR
        app.openAar();
        await sleep(100);
        const aar = document.getElementById('ttAarModal');
        out.pointer.aar = pe(aar);
        const aarBody = aar.querySelector('.tt-aar-body');
        cs = getComputedStyle(aarBody);
        aarBody.scrollTop = 0;
        aarBody.scrollTop = 300;
        await sleep(60);
        out.scroll.aar = { scrollTop: aarBody.scrollTop, scrollHeight: aarBody.scrollHeight, clientHeight: aarBody.clientHeight, overflowY: cs.overflowY, minHeight: cs.minHeight, touchAction: cs.touchAction };
        app.closeAar();

        // Quick battle
        app.quickBattle.open();
        await sleep(100);
        const qb = document.getElementById('ttQuickBattleModal');
        out.pointer.quickBattle = qb && !qb.hidden ? pe(qb) : 'closed';
        const qbBody = qb?.querySelector('.tt-qb-body');
        if (qbBody) { const q = getComputedStyle(qbBody); out.scroll.quickBattle = { overflowY: q.overflowY, minHeight: q.minHeight }; }
        app.quickBattle.close();
        app.poligon.open();
        await sleep(100);
        const pg = document.getElementById('ttPoligonModal');
        out.pointer.poligon = pg && !pg.hidden ? pe(pg) : 'closed';
        app.poligon.close();
        out.pointer.sheet = pe(document.querySelector('.tt-unit-sheet'));
        out.pointer.preTurn = pe(document.getElementById('ttPreTurnModal'));
        app.history.resetCampaign();
        return out;
      })()`);
      const p = peScroll.pointer;
      assert(["aar", "journal", "layers", "oob", "reserves", "ovt", "quickBattle", "poligon", "sheet", "preTurn"].every((k) => p[k] === "auto"),
        label + ": overlay pointer-events is not auto " + JSON.stringify(p));
      for (const k of ["ovt", "journal", "aar"]) {
        const s = peScroll.scroll[k];
        assert(s && s.overflowY === "auto" && s.minHeight === "0px", label + ": " + k + " body lacks flex scroll setup " + JSON.stringify(s));
        if (s.scrollHeight > s.clientHeight) assert(s.scrollTop > 0, label + ": " + k + " body did not scroll " + JSON.stringify(s));
      }
      assert(peScroll.scroll.history.overflowY === "auto" && peScroll.scroll.history.minHeight === "0px", label + ": history tab lacks scroll setup " + JSON.stringify(peScroll.scroll.history));
      console.log("PASS  Chrome " + label + ": overlay pointer-events auto " + JSON.stringify(p) + "; scroll " + JSON.stringify(peScroll.scroll));
    }

    // Компактная папка «Слои» 3×3 внизу + отсутствие пустого синего овала .hq-pickbar-float
    const folderCheck = await evalJs(`(async () => {
      const app = window.__MGRS_APP__;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const shown = (el) => {
        if (!el || el.hidden) return false;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const emptyFixedBottom = () => {
        const bad = [];
        for (const el of document.querySelectorAll('body *')) {
          const cs = getComputedStyle(el);
          if (cs.position !== 'fixed') continue;
          if (!shown(el)) continue;
          const r = el.getBoundingClientRect();
          if (r.top < window.innerHeight * 0.55) continue;
          const text = (el.textContent || '').trim();
          const hasVisualChild = [...el.children].some((c) => shown(c));
          if (!text && !hasVisualChild && el.tagName !== 'CANVAS') {
            bad.push((el.id ? '#' + el.id : '') + '.' + String(el.className || '').trim().replace(/\\s+/g, '.') + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
          }
        }
        return bad;
      };
      if (app.radial.isOpen()) app.radial.close();
      app.setDrawer(null);
      app.selectUnit('zsu_1sq');
      await sleep(150);
      const pick = document.querySelector('.hq-pickbar-float');
      const emptyDefault = emptyFixedBottom();
      const btn = document.querySelector('[data-tt="layersBtn"]');
      const br = btn.getBoundingClientRect();
      const zoom = document.getElementById('tacZoomIn').getBoundingClientRect();
      const inHeader = !!btn.closest('.tt-topbar');
      btn.click();
      await sleep(200);
      const drawer = document.getElementById('ttLayersDrawer');
      const dr = drawer.getBoundingClientRect();
      const dcs = getComputedStyle(drawer);
      const scrim = document.querySelector('.tt-scrim');
      const pages = drawer.querySelectorAll('.tt-folder-page');
      const dots = drawer.querySelectorAll('[data-folder-dot]');
      const page1 = [...pages[0].querySelectorAll('.tt-folder-cap')].map((x) => x.textContent.trim()).join(',');
      const page2 = [...pages[1].querySelectorAll('.tt-folder-cap')].map((x) => x.textContent.trim()).join(',');
      const toolsInDrawer = drawer.querySelectorAll('[data-tp-open], [data-qb-entry], [data-mci-launch], [data-mmd-launch]').length;
      const losRow = drawer.querySelector('.tt-folder-losrow');
      const losHiddenBefore = !losRow || losRow.hidden || getComputedStyle(losRow).display === 'none';
      const losTile = drawer.querySelector('[data-tp-layer="losField"]');
      const losBefore = losTile.getAttribute('aria-pressed');
      losTile.click();
      await sleep(80);
      const losAfter = drawer.querySelector('[data-tp-layer="losField"]').getAttribute('aria-pressed');
      const losShown = losRow && !losRow.hidden && getComputedStyle(losRow).display !== 'none';
      const losFlag = !!app.tacticalPanels.getLayerFlags().losField;
      drawer.querySelector('[data-tp-layer="losField"]').click();
      await sleep(60);
      dots[1].click();
      await sleep(450);
      const pager = drawer.querySelector('.tt-folder-pages');
      const page2Visible = pager.scrollLeft > pager.clientWidth * 0.5;
      const dot1 = dots[1].getAttribute('aria-pressed');
      const snap = getComputedStyle(pager).scrollSnapType;
      const emptyLayers = emptyFixedBottom();
      // тап по открытой карте выше панели закрывает её
      const map = document.getElementById('map');
      map.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 77, pointerType: 'touch', clientX: 40, clientY: 140 }));
      await sleep(80);
      const closedByOutside = drawer.hidden;
      btn.click();
      await sleep(120);
      const reopened = !drawer.hidden;
      btn.click();
      await sleep(120);
      const closedByToggle = drawer.hidden;
      const burgerTools = [...document.querySelectorAll('#ttBurgerMenu [data-tp-open]')].map((b) => b.dataset.tpOpen);
      return {
        emptyDefault, emptyLayers,
        pickHidden: !pick || !shown(pick),
        pickDisplay: pick ? getComputedStyle(pick).display : 'missing',
        btn: { w: Math.round(br.width), h: Math.round(br.height), radius: getComputedStyle(btn).borderRadius, aboveZoom: br.bottom <= zoom.top + 1, right: br.left > window.innerWidth / 2, inHeader },
        panel: { w: Math.round(dr.width), h: Math.round(dr.height), top: Math.round(dr.top), bottom: Math.round(dr.bottom), hRatio: dr.height / window.innerHeight, topRatio: dr.top / window.innerHeight },
        blur: dcs.backdropFilter || dcs.webkitBackdropFilter,
        scrimHidden: !scrim || scrim.hidden || getComputedStyle(scrim).display === 'none',
        pages: pages.length, dots: dots.length, page1, page2, toolsInDrawer,
        losHiddenBefore, losBefore, losAfter, losShown, losFlag,
        page2Visible, dot1, snap, closedByOutside, reopened, closedByToggle, burgerTools,
        pointer: dcs.pointerEvents,
      };
    })()`);
    assert(folderCheck.emptyDefault.length === 0 && folderCheck.emptyLayers.length === 0 && folderCheck.pickHidden,
      `${label}: empty fixed artifact at bottom: ${JSON.stringify(folderCheck)}`);
    assert(!folderCheck.btn.inHeader && folderCheck.btn.aboveZoom && folderCheck.btn.right && folderCheck.btn.w >= 44 && folderCheck.btn.h >= 44,
      `${label}: layers button placement ${JSON.stringify(folderCheck.btn)}`);
    assert(folderCheck.panel.w <= 320 && folderCheck.panel.hRatio <= 0.48 && folderCheck.panel.hRatio >= 0.24 && folderCheck.panel.topRatio >= 0.5,
      `${label}: layers folder geometry ${JSON.stringify(folderCheck.panel)}`);
    assert(folderCheck.blur === 'none' && folderCheck.scrimHidden && folderCheck.pointer === 'auto',
      `${label}: layers folder must not blur/dim the map ${JSON.stringify({ blur: folderCheck.blur, scrimHidden: folderCheck.scrimHidden, pointer: folderCheck.pointer })}`);
    // requirement change 2027-01-01: logistics tab/supply routes layer per user
    // requirement change 2027-01-01: the user asked for zone fills and toggles to be hidden from the player
    assert(folderCheck.pages === 2 && folderCheck.dots === 2 && folderCheck.page1 === 'LOS,Высоты,Кольца,Сектора,Огонь,Связь,КБР,Линейка,3D' && folderCheck.page2 === 'Топо,Спутник,OSM,MGRS,Грунты,FOW,Знаки,Маршруты,Дороги,Маршруты снабжения',
      `${label}: layers folder pages ${JSON.stringify({ p1: folderCheck.page1, p2: folderCheck.page2, pages: folderCheck.pages, dots: folderCheck.dots })}`);
    assert(folderCheck.toolsInDrawer === 0 && !folderCheck.burgerTools.includes('reserves') && !folderCheck.burgerTools.includes('oob') && folderCheck.burgerTools.includes('ovt'),
      `${label}: non-map tools must live outside layers (HQ/OOB moved out of burger) ${JSON.stringify(folderCheck)}`);

    // ===== Swiss Relief + Mobile HUD Polish checks (390x844, 1280x800, plus 390x660 Safari compact) =====
    const polishCheck = await evalJs(`(async () => {
      const app = window.__MGRS_APP__;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const rectOf = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) };
      };
      const overlaps = (a, b) => !!(a && b && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top);

      // 1. Empty #flash must be hidden
      const flash = document.getElementById('flash');
      if (flash) { flash.textContent = ''; flash.style.display = ''; }
      const flashHiddenWhenEmpty = !flash || getComputedStyle(flash).display === 'none';

      // 2. Pure infantry hides Fuel bar + Информированность not truncated in expanded card
      app.selectUnit('zsu_1sq');
      await sleep(80);
      const fuelBar = document.querySelector('.tt-peek .tt-bar[data-kind="fuel"]');
      const fuelHiddenCollapsed = !fuelBar || getComputedStyle(fuelBar).display === 'none';
      const sheet = document.querySelector('.tt-unit-sheet');
      if (!sheet.classList.contains('expanded')) document.querySelector('[data-tt="more"]').click();
      await sleep(120);
      const infoLbl = [...document.querySelectorAll('.mgrs-ue-label')].find((el) => /Информированность/.test(el.textContent || ''));
      const infoFits = !!infoLbl && infoLbl.scrollWidth <= infoLbl.clientWidth + 1;
      const ammoText = document.querySelector('.tt-sheet-ammo')?.textContent || '';
      const noFuelInAmmo = !/Топливо/i.test(ammoText);
      document.querySelector('[data-tt="more"]').click();
      await sleep(80);

      // 3. Inline OOB in cycler pill + clean contacts (no C-zsu- / C-rf-)
      const rightCtrl = rectOf(document.getElementById('tacRightControls'));
      const cyclerRect = rectOf(document.getElementById('ttUnitCycler'));
      const oobBtn = document.querySelector('#ttUnitCycler [data-tp-open="oob"]');
      const oobInCycler = !!oobBtn && getComputedStyle(oobBtn).display !== 'none';
      const cyclerNoOverlap = !overlaps(cyclerRect, rightCtrl);
      oobBtn?.click();
      await sleep(80);
      const modal = document.querySelector('[data-tp="modal"]');
      const oobOpen = modal && !modal.hidden && modal.dataset.kind === 'oob';
      const oobText = modal?.textContent || '';
      const oobNoTechId = !/C-(zsu|rf)-/i.test(oobText);
      modal?.querySelector('[data-tp="modalClose"]')?.click();
      await sleep(60);

      // 4. Right-edge HQ chevron tab (no visible text, aria-label="HQ") + slide-in right drawer
      const hqTab = document.getElementById('ttHqEdgeTab');
      const hqTabRect = rectOf(hqTab);
      const hqTabText = (hqTab?.textContent || '').trim();
      const hqTabAria = hqTab?.getAttribute('aria-label');
      const hqTabHasSvg = !!hqTab?.querySelector('svg');
      const hqTabOnRight = !!hqTabRect && hqTabRect.right >= window.innerWidth - 2;
      const hqTabNoOverlap = !overlaps(hqTabRect, rightCtrl);
      hqTab?.click();
      await sleep(160);
      const hqOpen = modal && !modal.hidden && modal.dataset.kind === 'reserves';
      const hqCardRect = rectOf(modal?.querySelector('.tp-card'));
      const hqOnRight = !!hqCardRect && hqCardRect.right >= window.innerWidth - 2 && hqCardRect.w <= 385;
      const hqHeaderText = modal?.querySelector('[data-tp="modalTitle"]')?.textContent || '';
      const hqHasLabelInHeader = /HQ/.test(hqHeaderText);
      const hqTabsText = [...(modal?.querySelectorAll('.hq-tab') || [])].map((b) => b.textContent.trim()).join(',');
      modal?.querySelector('[data-tp="modalClose"]')?.click();
      await sleep(80);
      const hqClosedByX = modal?.hidden === true;
      hqTab?.click();
      await sleep(120);
      modal?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await sleep(80);
      const hqClosedByBackdrop = modal?.hidden === true;

      // 5. #ttLayersDrawer zero-clipping on Page 1 and Page 2
      const checkDrawerGeometry = async () => {
        const layersBtn = document.querySelector('[data-tt="layersBtn"]');
        const drawer = document.getElementById('ttLayersDrawer');
        if (drawer.hidden) layersBtn.click();
        await sleep(160);
        const body = drawer.querySelector('.tt-drawer-body');
        const dots = drawer.querySelector('.tt-folder-dots');
        const pages = drawer.querySelectorAll('.tt-folder-page');
        const dotBtns = drawer.querySelectorAll('[data-folder-dot]');
        dotBtns[0]?.click();
        await sleep(200);
        const dr1 = drawer.getBoundingClientRect();
        const dotsR1 = dots.getBoundingClientRect();
        const p1Caps = [...pages[0].querySelectorAll('.tt-folder-cap')].map((c) => c.getBoundingClientRect().bottom <= dr1.bottom + 0.5 && c.getBoundingClientRect().bottom <= window.innerHeight + 0.5);
        const p1ScrollH = body.scrollHeight, p1ClientH = body.clientHeight;
        const p1NoScroll = p1ScrollH > 0 && p1ScrollH <= p1ClientH + 1;
        dotBtns[1]?.click();
        await sleep(320);
        const dr2 = drawer.getBoundingClientRect();
        const dotsR2 = dots.getBoundingClientRect();
        const p2Caps = [...pages[1].querySelectorAll('.tt-folder-cap')].map((c) => c.getBoundingClientRect().bottom <= dr2.bottom + 0.5 && c.getBoundingClientRect().bottom <= window.innerHeight + 0.5);
        const p2ScrollH = body.scrollHeight, p2ClientH = body.clientHeight;
        const p2NoScroll = p2ScrollH > 0 && p2ScrollH <= p2ClientH + 1;
        layersBtn.click();
        await sleep(80);
        return {
          p1DotsOk: dotsR1.bottom <= dr1.bottom + 0.5 && dotsR1.bottom <= window.innerHeight + 0.5,
          p2DotsOk: dotsR2.bottom <= dr2.bottom + 0.5 && dotsR2.bottom <= window.innerHeight + 0.5,
          p1CapsOk: p1Caps.length === 9 && p1Caps.every(Boolean),
          // requirement change 2027-01-01: logistics tab/supply routes layer per user
          // requirement change 2027-01-01: the user asked for zone fills and toggles to be hidden from the player
          p2CapsOk: p2Caps.length === 10 && p2Caps.every(Boolean),
          p1NoScroll, p2NoScroll,
          scrollH: Math.max(p1ScrollH, p2ScrollH), clientH: Math.min(p1ClientH, p2ClientH),
          drawerH: Math.round(dr1.height), vh: window.innerHeight,
        };
      };
      const drawerGeo = await checkDrawerGeometry();

      // 6. Swiss Relief elevation layer + mini-legend toggle
      const layersBtn = document.querySelector('[data-tt="layersBtn"]');
      const drawer = document.getElementById('ttLayersDrawer');
      layersBtn.click();
      await sleep(100);
      const leg = document.getElementById('ttElevLegend');
      const elevOffBefore = leg?.hidden === true;
      drawer.querySelector('[data-tp-layer="elevation"]').click();
      await sleep(120);
      const elevOn = leg?.hidden === false && /м/.test(leg?.textContent || '');
      const elevGrad = /linear-gradient/.test(leg?.querySelector('[data-tt="elevBar"]')?.style.background || '');
      drawer.querySelector('[data-tp-layer="elevation"]').click();
      await sleep(80);
      const elevOffAfter = leg?.hidden === true;
      layersBtn.click();
      await sleep(60);

      return {
        flashHiddenWhenEmpty,
        fuelHiddenCollapsed, infoFits, noFuelInAmmo,
        oobInCycler, cyclerNoOverlap, oobOpen, oobNoTechId,
        hqTabText, hqTabAria, hqTabHasSvg, hqTabOnRight, hqTabNoOverlap,
        hqOpen, hqOnRight, hqHeaderText, hqHasLabelInHeader, hqTabsText, hqClosedByX, hqClosedByBackdrop,
        drawerGeo,
        elevOffBefore, elevOn, elevGrad, elevOffAfter,
      };
    })()`);
    assert(polishCheck.flashHiddenWhenEmpty, `${label}: empty #flash must be hidden ${JSON.stringify(polishCheck)}`);
    assert(polishCheck.fuelHiddenCollapsed && polishCheck.noFuelInAmmo, `${label}: pure infantry must hide Fuel ${JSON.stringify(polishCheck)}`);
    assert(polishCheck.infoFits, `${label}: Информированность truncated ${JSON.stringify(polishCheck)}`);
    assert(polishCheck.oobInCycler && polishCheck.cyclerNoOverlap && polishCheck.oobOpen && polishCheck.oobNoTechId,
      `${label}: inline OOB / clean contacts failed ${JSON.stringify(polishCheck)}`);
    assert(polishCheck.hqTabText === '' && polishCheck.hqTabAria === 'HQ' && polishCheck.hqTabHasSvg && polishCheck.hqTabOnRight && polishCheck.hqTabNoOverlap,
      `${label}: right-edge HQ chevron tab failed ${JSON.stringify(polishCheck)}`);
    // requirement change 2027-01-01: logistics tab/supply routes layer per user
    assert(polishCheck.hqOpen && polishCheck.hqOnRight && polishCheck.hqHasLabelInHeader && polishCheck.hqTabsText === 'Резерв,ОВгП,ISTAR,Доктрина,Логистика' && polishCheck.hqClosedByX && polishCheck.hqClosedByBackdrop,
      `${label}: right-side HQ drawer failed ${JSON.stringify(polishCheck)}`);
    assert(polishCheck.drawerGeo.p1DotsOk && polishCheck.drawerGeo.p2DotsOk && polishCheck.drawerGeo.p1CapsOk && polishCheck.drawerGeo.p2CapsOk && polishCheck.drawerGeo.p1NoScroll && polishCheck.drawerGeo.p2NoScroll,
      `${label}: #ttLayersDrawer zero-clipping failed ${JSON.stringify(polishCheck.drawerGeo)}`);
    assert(polishCheck.elevOffBefore && polishCheck.elevOn && polishCheck.elevGrad && polishCheck.elevOffAfter,
      `${label}: Swiss relief elevation mini-legend failed ${JSON.stringify(polishCheck)}`);
    console.log(`PASS  Chrome ${label}: Swiss relief + legend OK, #ttLayersDrawer 0-clip (${polishCheck.drawerGeo.drawerH}px/${polishCheck.drawerGeo.vh}px), #flash empty hidden, Информированность fits, infantry fuel hidden, OOB inline + clean contacts, HQ chevron tab + slide-in drawer OK`);

    if (width === 390 && height === 844) {
      // Compact iPhone Safari viewport (390x660) geometry check for #ttLayersDrawer & HQ edge tab
      await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 660, deviceScaleFactor: 2, mobile: true });
      await sleep(160);
      const compactCheck = await evalJs(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const layersBtn = document.querySelector('[data-tt="layersBtn"]');
        const drawer = document.getElementById('ttLayersDrawer');
        if (drawer.hidden) layersBtn.click();
        await sleep(180);
        const body = drawer.querySelector('.tt-drawer-body');
        const dots = drawer.querySelector('.tt-folder-dots');
        const pages = drawer.querySelectorAll('.tt-folder-page');
        const dotBtns = drawer.querySelectorAll('[data-folder-dot]');
        dotBtns[0]?.click();
        await sleep(180);
        const dr1 = drawer.getBoundingClientRect();
        const dotsR1 = dots.getBoundingClientRect();
        const p1CapsOk = [...pages[0].querySelectorAll('.tt-folder-cap')].every((c) => c.getBoundingClientRect().bottom <= dr1.bottom + 0.5 && c.getBoundingClientRect().bottom <= 660.5);
        const p1ScrollH = body.scrollHeight, p1ClientH = body.clientHeight;
        const p1NoScroll = p1ScrollH > 0 && p1ScrollH <= p1ClientH + 1;
        dotBtns[1]?.click();
        await sleep(320);
        const dr2 = drawer.getBoundingClientRect();
        const dotsR2 = dots.getBoundingClientRect();
        const p2CapsOk = [...pages[1].querySelectorAll('.tt-folder-cap')].every((c) => c.getBoundingClientRect().bottom <= dr2.bottom + 0.5 && c.getBoundingClientRect().bottom <= 660.5);
        const p2ScrollH = body.scrollHeight, p2ClientH = body.clientHeight;
        const p2NoScroll = p2ScrollH > 0 && p2ScrollH <= p2ClientH + 1;
        layersBtn.click();
        await sleep(80);
        const hqR = document.getElementById('ttHqEdgeTab').getBoundingClientRect();
        const rcR = document.getElementById('tacRightControls').getBoundingClientRect();
        const hqNoOverlap = !(hqR.left < rcR.right && hqR.right > rcR.left && hqR.top < rcR.bottom && hqR.bottom > rcR.top);
        return {
          p1DotsOk: dotsR1.bottom <= dr1.bottom + 0.5 && dotsR1.bottom <= 660.5,
          p2DotsOk: dotsR2.bottom <= dr2.bottom + 0.5 && dotsR2.bottom <= 660.5,
          p1CapsOk, p2CapsOk, p1NoScroll, p2NoScroll,
          scrollH: Math.max(p1ScrollH, p2ScrollH), clientH: Math.min(p1ClientH, p2ClientH),
          drawerH: Math.round(dr1.height), topRatio: dr1.top / 660, hqNoOverlap,
        };
      })()`);
      assert(compactCheck.p1DotsOk && compactCheck.p2DotsOk && compactCheck.p1CapsOk && compactCheck.p2CapsOk && compactCheck.p1NoScroll && compactCheck.p2NoScroll && compactCheck.hqNoOverlap,
        `390x660 compact Safari check failed: ${JSON.stringify(compactCheck)}`);
      console.log(`PASS  Chrome 390x660 (iPhone Safari): #ttLayersDrawer 0-clip (${compactCheck.drawerH}px/660px, top=${Math.round(compactCheck.topRatio*100)}%, scrollH=${compactCheck.scrollH}<=clientH=${compactCheck.clientH}), HQ tab 0-overlap`);
      await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: true });
    }
    assert(folderCheck.losHiddenBefore && folderCheck.losBefore !== folderCheck.losAfter && folderCheck.losShown && folderCheck.losFlag,
      `${label}: live LOS toggle / altitude row ${JSON.stringify(folderCheck)}`);
    assert(folderCheck.page2Visible && folderCheck.dot1 === 'true' && /mandatory/.test(folderCheck.snap),
      `${label}: pagination dots / swipe pages ${JSON.stringify(folderCheck)}`);
    assert(folderCheck.closedByOutside && folderCheck.reopened && folderCheck.closedByToggle,
      `${label}: layers folder close by outside tap / toggle ${JSON.stringify(folderCheck)}`);
    console.log(`PASS  Chrome ${label}: layers folder ${JSON.stringify(folderCheck.panel)}, pages=2, dots OK, outside/toggle close OK, empty bottom fixed=${folderCheck.emptyDefault.length}/${folderCheck.emptyLayers.length}, .hq-pickbar-float hidden`);


    // HQ → ОгВП → PL (Рубеж): шторка закрывается, карта без размытия, одна плашка с «Отмена».
    {
      const tapSel = async (selector, desc) => {
        const pt = await evalJs(`(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          if (!el) return { missing: true };
          el.scrollIntoView({ block: 'center', inline: 'center' });
          const r = el.getBoundingClientRect();
          const cx = r.left + r.width / 2; const cy = r.top + r.height / 2;
          const top = document.elementFromPoint(cx, cy);
          return { x: cx, y: cy, w: r.width, h: r.height, topmost: !!top && (top === el || el.contains(top)), topDesc: top ? (top.tagName + '.' + top.className + '#' + top.id) : null };
        })()`);
        assert(!pt.missing && pt.w > 0 && pt.h > 0, `${label}: ${desc} not found/visible ${JSON.stringify(pt)}`);
        assert(pt.topmost, `${label}: ${desc} is covered ${JSON.stringify(pt)}`);
        if (width <= 768) {
          await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: pt.x, y: pt.y, radiusX: 6, radiusY: 6, force: 1, id: 1 }] });
          await sleep(40);
          await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        } else {
          await send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
          await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
        }
        await sleep(320);
        return pt;
      };
      const pickState = () => evalJs(`(() => {
        const vis = (el) => {
          if (!el || el.hidden) return false;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
          const r = el.getBoundingClientRect();
          return r.width > 1 && r.height > 1;
        };
        const modal = document.querySelector('.tp-modal[data-tp="modal"]');
        const map = document.getElementById('map');
        const before = getComputedStyle(document.body, '::before');
        const blurEls = [];
        for (const el of document.querySelectorAll('body *')) {
          if (!vis(el)) continue;
          const cs = getComputedStyle(el);
          const bf = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
          const fl = cs.filter || 'none';
          const r = el.getBoundingClientRect();
          const big = r.width >= innerWidth * 0.85 && r.height >= innerHeight * 0.6;
          if (big && ((bf && bf !== 'none') || (fl && fl.includes('blur')))) blurEls.push((el.id || el.className) + ':' + bf + '/' + fl);
        }
        const beforeBlur = before.content !== 'none' && before.display !== 'none' && ((before.backdropFilter && before.backdropFilter !== 'none') || (before.webkitBackdropFilter && before.webkitBackdropFilter !== 'none'));
        const scrim = document.querySelector('.tt-scrim');
        const bars = [];
        const pill = document.getElementById('radialPromptPill');
        if (vis(pill) && pill.classList.contains('show')) bars.push({ id: 'radialPromptPill', text: (document.getElementById('radialPromptText')?.textContent || '').trim(), sw: pill.scrollWidth, cw: pill.clientWidth, tsw: document.getElementById('radialPromptText').scrollWidth, tcw: document.getElementById('radialPromptText').clientWidth });
        for (const sel of ['.hq-pickbar-float', '.tp-hint', '.mci-pickbar']) {
          for (const el of document.querySelectorAll(sel)) if (vis(el)) bars.push({ id: sel, text: (el.textContent || '').trim(), sw: el.scrollWidth, cw: el.clientWidth });
        }
        const cancel = document.getElementById('radialPromptCancel');
        let cancelClickable = false;
        if (vis(cancel)) {
          const r = cancel.getBoundingClientRect();
          const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          cancelClickable = !!top && (top === cancel || cancel.contains(top)) && getComputedStyle(cancel).pointerEvents !== 'none' && r.right <= innerWidth + 0.5 && r.left >= -0.5;
        }
        return {
          hqHidden: !modal || modal.hidden || modal.dataset.kind !== 'reserves',
          mapFilter: getComputedStyle(map).filter,
          blurEls, beforeBlur,
          scrimVisible: vis(scrim),
          bars, cancelClickable,
          bodyClass: document.body.className,
        };
      })()`);
      // Предыдущие проверки оставляют синтетический pointerdown на карте — перезагружаем страницу для чистого сценария.
      await send("Page.navigate", { url: baseUrl });
      for (let i = 0; i < 40; i++) {
        await sleep(150);
        if (await evalJs("Boolean(window.__MGRS_APP__)")) break;
      }
      await sleep(300);
      await sleep(150);
      // Перезагрузка восстанавливает автосохранение предыдущего боя; для чистой проверки начинаем сценарий по умолчанию.
      await evalJs("window.__MGRS_APP__.history.resetCampaign()");
      await tapSel('#ttHqEdgeTab', 'HQ edge tab');
      await tapSel('[data-hq-tab="fire"]', 'HQ fire tab');
      await tapSel('[data-hq-page="fire"] [data-mci-tool="PL"]', 'PL tool');
      await sleep(250);
      const s1 = await pickState();
      assert(s1.hqHidden, `${label}: HQ drawer did not auto-close on PL pick ${JSON.stringify(s1)}`);
      assert(s1.mapFilter === 'none', `${label}: #map filter is ${s1.mapFilter}`);
      assert(!s1.beforeBlur && s1.blurEls.length === 0 && !s1.scrimVisible, `${label}: map still blurred/scrimmed ${JSON.stringify(s1)}`);
      assert(s1.bars.length === 1 && s1.bars[0].id === 'radialPromptPill', `${label}: expected exactly one prompt bar ${JSON.stringify(s1.bars)}`);
      assert(/PL \(Рубеж\): точка 1\/2/.test(s1.bars[0].text), `${label}: prompt text ${s1.bars[0].text}`);
      assert(s1.bars[0].sw <= s1.bars[0].cw + 1 && s1.bars[0].tsw <= s1.bars[0].tcw + 1, `${label}: prompt clipped ${JSON.stringify(s1.bars[0])}`);
      assert(s1.cancelClickable, `${label}: Отмена not visible/clickable ${JSON.stringify(s1)}`);

      const mapPt = await evalJs(`(() => { const c = document.getElementById('map'); const r = c.getBoundingClientRect(); const x = r.left + r.width * 0.35, y = r.top + r.height * 0.42; const t = document.elementFromPoint(x, y); return { x, y, top: t ? t.tagName + '#' + t.id + '.' + t.className : null, rect: [r.left, r.top, r.width, r.height] }; })()`);
      if (width <= 768) {
        await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: mapPt.x, y: mapPt.y, radiusX: 6, radiusY: 6, force: 1, id: 1 }] });
        await sleep(40);
        await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } else {
        await send("Input.dispatchMouseEvent", { type: "mousePressed", x: mapPt.x, y: mapPt.y, button: "left", clickCount: 1 });
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: mapPt.x, y: mapPt.y, button: "left", clickCount: 1 });
      }
      await sleep(350);
      const s2 = await pickState();
      assert(s2.hqHidden && s2.mapFilter === 'none' && !s2.beforeBlur && s2.blurEls.length === 0, `${label}: blur after point 1 ${JSON.stringify(s2)}`);
      assert(s2.bars.length === 1 && /точка 2\/2/.test(s2.bars[0].text), `${label}: prompt did not advance to 2/2 ${JSON.stringify(s2.bars)}`);
      assert(s2.bars[0].sw <= s2.bars[0].cw + 1 && s2.bars[0].tsw <= s2.bars[0].tcw + 1, `${label}: prompt 2/2 clipped ${JSON.stringify(s2.bars[0])}`);
      assert(s2.cancelClickable, `${label}: Отмена missing after point 1`);

      await tapSel('#radialPromptCancel', 'prompt cancel');
      await sleep(250);
      const s3 = await pickState();
      assert(s3.bars.length === 0, `${label}: prompt bar still visible after Отмена ${JSON.stringify(s3.bars)}`);
      assert(s3.hqHidden && !s3.beforeBlur && s3.blurEls.length === 0, `${label}: blur/HQ after cancel ${JSON.stringify(s3)}`);
      console.log(`PASS  Chrome ${label}: HQ pick PL auto-close, 0 blur, single prompt, 1/2→2/2, Отмена exits`);
    }

    // zsu_1sq: строго 3 шкалы, без «Топливо», в свёрнутой и развёрнутой карточке.
    {
      const fuel = await evalJs(`(async () => {
        const app = window.__MGRS_APP__;
        app.selectUnit('zsu_1sq');
        await new Promise((r) => setTimeout(r, 120));
        const sheet = document.querySelector('.tt-unit-sheet');
        const visBars = () => [...document.querySelectorAll('.tt-peek .tt-bars .tt-bar')].filter((b) => getComputedStyle(b).display !== 'none' && b.getBoundingClientRect().height > 0);
        const collapsed = visBars().map((b) => (b.querySelector('.tt-bar-label')?.textContent || '').trim());
        const collapsedFuelText = /Топливо/.test([...document.querySelectorAll('.tt-peek .tt-bars .tt-bar')].filter((b) => getComputedStyle(b).display !== 'none').map((b) => b.textContent).join(' '));
        if (!sheet.classList.contains('expanded')) document.querySelector('[data-tt="more"]')?.click();
        await new Promise((r) => setTimeout(r, 160));
        const expandedBars = visBars().map((b) => (b.querySelector('.tt-bar-label')?.textContent || '').trim());
        const expandedFuelVisible = [...sheet.querySelectorAll('*')].some((el) => /Топливо/.test(el.childNodes.length && [...el.childNodes].some((n) => n.nodeType === 3 && /Топливо/.test(n.textContent)) ? el.textContent : '') && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
        const unit = app.state.units.find((u) => u.id === 'zsu_1sq');
        return { collapsed, expandedBars, collapsedFuelText, expandedFuelVisible, fuelPct: unit?.fuelPct, expanded: sheet.classList.contains('expanded') };
      })()`);
      assert(fuel.collapsed.length === 3 && !fuel.collapsed.includes('Топливо') && !fuel.collapsedFuelText, `${label}: collapsed zsu_1sq bars ${JSON.stringify(fuel)}`);
      assert(fuel.expanded && fuel.expandedBars.length === 3 && !fuel.expandedBars.includes('Топливо') && !fuel.expandedFuelVisible, `${label}: expanded zsu_1sq fuel ${JSON.stringify(fuel)}`);
      console.log(`PASS  Chrome ${label}: zsu_1sq fuel hidden collapsed+expanded (${fuel.collapsed.join(', ')}) fuelPct=${fuel.fuelPct}`);
    }

    // Вкладки развёрнутой карточки не sticky и не прыгают при прокрутке содержимого.
    if (width <= 768) {
      const tabs = await evalJs(`(async () => {
        const app = window.__MGRS_APP__;
        app.selectUnit('zsu_1sq');
        const sheet = document.querySelector('.tt-unit-sheet');
        if (!sheet.classList.contains('expanded')) document.querySelector('[data-tt="more"]')?.click();
        await new Promise((r) => setTimeout(r, 180));
        const med = sheet.querySelector('[data-sheet-tab="med"]');
        med?.click();
        await new Promise((r) => setTimeout(r, 320));
        const bar = sheet.querySelector('.tt-sheet-tabs');
        const page = sheet.querySelector('.tt-sheet-page[data-sheet-page="med"]');
        const pos = getComputedStyle(bar).position;
        const top0 = bar.getBoundingClientRect().top;
        let scroller = page;
        if (page.scrollHeight <= page.clientHeight + 1) {
          scroller = [...page.querySelectorAll('*')].find((el) => el.scrollHeight > el.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) || page;
        }
        scroller.scrollTop = 80;
        await new Promise((r) => setTimeout(r, 80));
        const top1 = bar.getBoundingClientRect().top;
        const visible = getComputedStyle(bar).display !== 'none' && bar.getBoundingClientRect().height > 0;
        return { pos, top0, top1, scrollTop: scroller.scrollTop, scroller: scroller.className, visible, sheetScroll: sheet.scrollTop };
      })()`);
      assert(tabs.pos !== 'sticky', `${label}: tab bar is sticky ${JSON.stringify(tabs)}`);
      assert(tabs.scrollTop > 0, `${label}: tab content did not scroll ${JSON.stringify(tabs)}`);
      assert(Math.abs(tabs.top1 - tabs.top0) <= 0.5 && tabs.visible, `${label}: tab bar moved while scrolling ${JSON.stringify(tabs)}`);
      console.log(`PASS  Chrome ${label}: expanded card tabs stationary (${Math.round(tabs.top0)}px), content scrollTop=${tabs.scrollTop}, position=${tabs.pos}`);
    }


    // Нижняя карточка: реальный вертикальный touch-свайп (CDP) по телу .tt-peek и по шапке.
    if (width <= 600) {
      const swipeTouch = async (x0, y0, x1, y1, steps = 8) => {
        const tp = (x, y) => [{ x, y, radiusX: 5, radiusY: 5, force: 1, id: 1 }];
        await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: tp(x0, y0) });
        for (let i = 1; i <= steps; i++) {
          await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: tp(x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps) });
          await sleep(16);
        }
        await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await sleep(320);
      };
      const sheetState = () => evalJs(`(() => {
        const sheet = document.querySelector('.tt-unit-sheet');
        const peek = sheet.querySelector('.tt-peek');
        const handle = sheet.querySelector('[data-tt="handle"]');
        const pr = peek.getBoundingClientRect();
        const hr = handle.getBoundingClientRect();
        const sr = sheet.getBoundingClientRect();
        const bars = peek.querySelector('.tt-bars').getBoundingClientRect();
        const name = peek.querySelector('.tt-unit-name').getBoundingClientRect();
        const at = (x, y) => { const el = document.elementFromPoint(x, y); return el ? (el.closest('[data-tt="handle"]') ? 'handle' : (el.closest('.tt-peek') ? 'peek' : el.className)) : null; };
        return {
          hidden: sheet.hidden, expanded: sheet.classList.contains('expanded'), h: sr.height,
          peekPt: { x: bars.left + bars.width / 2, y: bars.top + bars.height / 2 },
          peekHit: at(bars.left + bars.width / 2, bars.top + bars.height / 2),
          headPt: { x: name.left + name.width / 2, y: name.top + name.height / 2 },
          headHit: at(name.left + name.width / 2, name.top + name.height / 2),
          handlePt: { x: hr.left + hr.width / 2, y: hr.top + hr.height / 2 },
          peekTouch: getComputedStyle(peek).touchAction, sheetTouch: getComputedStyle(sheet).touchAction,
          peekTop: pr.top,
        };
      })()`);
      await evalJs(`(() => { const app = window.__MGRS_APP__; app.selectUnit('zsu_1sq'); app.toggleSheetExpanded(false); })()`);
      await sleep(250);
      const c0 = await sheetState();
      assert(!c0.hidden && !c0.expanded, `${label}: sheet not visible+collapsed before swipe ${JSON.stringify(c0)}`);
      assert(c0.peekHit === 'peek', `${label}: swipe-up start point is not on .tt-peek body ${JSON.stringify(c0)}`);
      assert(c0.sheetTouch === 'none' && c0.peekTouch === 'none', `${label}: collapsed sheet touch-action ${JSON.stringify(c0)}`);
      // (a) свайп вверх по телу .tt-peek (не по ручке)
      await swipeTouch(c0.peekPt.x, c0.peekPt.y, c0.peekPt.x, c0.peekPt.y - 90);
      const c1 = await sheetState();
      assert(c1.expanded && c1.h > c0.h + 40, `${label}: swipe up on collapsed .tt-peek body did not expand ${JSON.stringify({ c0, c1 })}`);
      await sleep(600);
      const c1b = await sheetState();
      assert(c1b.expanded, `${label}: sheet bounced back closed after swipe up ${JSON.stringify(c1b)}`);
      assert(c1b.headHit === 'peek', `${label}: swipe-down start point is not on expanded .tt-peek ${JSON.stringify(c1b)}`);
      // (b) свайп вниз по шапке / .tt-peek развёрнутой карточки
      await swipeTouch(c1b.headPt.x, c1b.headPt.y, c1b.headPt.x, c1b.headPt.y + 80);
      const c2 = await sheetState();
      assert(!c2.expanded && c2.h < c1b.h - 40, `${label}: swipe down on expanded header did not collapse ${JSON.stringify({ c1b, c2 })}`);
      await sleep(600);
      const c2b = await sheetState();
      assert(!c2b.expanded, `${label}: sheet bounced back open after swipe down ${JSON.stringify(c2b)}`);
      // Короткий тап по ручке по-прежнему разворачивает и сворачивает.
      const tap = async (pt) => {
        await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: pt.x, y: pt.y, radiusX: 5, radiusY: 5, force: 1, id: 1 }] });
        await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await sleep(320);
      };
      await tap(c2b.handlePt);
      const c3 = await sheetState();
      assert(c3.expanded, `${label}: short tap on handle did not expand ${JSON.stringify(c3)}`);
      await tap(c3.handlePt);
      const c4 = await sheetState();
      assert(!c4.expanded, `${label}: short tap on handle did not collapse ${JSON.stringify(c4)}`);
      // Развёрнутая: прокрутка содержимого вкладки вниз (палец вверх) и свайп вниз при scrollTop > 0 не сворачивают карточку.
      await tap(c4.handlePt);
      const content = await evalJs(`(async () => {
        const sheet = document.querySelector('.tt-unit-sheet');
        sheet.querySelector('[data-sheet-tab="med"]')?.click();
        await new Promise((r) => setTimeout(r, 360));
        const page = sheet.querySelector('.tt-sheet-page[data-sheet-page="med"]');
        page.scrollTop = 0;
        const r = page.getBoundingClientRect();
        return { expanded: sheet.classList.contains('expanded'), x: r.left + r.width / 2, y: r.top + r.height / 2, canScroll: page.scrollHeight > page.clientHeight + 1 };
      })()`);
      assert(content.expanded && content.canScroll, `${label}: med tab content not scrollable ${JSON.stringify(content)}`);
      await swipeTouch(content.x, content.y + 60, content.x, content.y - 80);
      const afterScroll = await evalJs(`(() => { const sheet = document.querySelector('.tt-unit-sheet'); const page = sheet.querySelector('.tt-sheet-page[data-sheet-page="med"]'); return { expanded: sheet.classList.contains('expanded'), scrollTop: page.scrollTop }; })()`);
      assert(afterScroll.expanded && afterScroll.scrollTop > 0, `${label}: content swipe up did not scroll or collapsed sheet ${JSON.stringify(afterScroll)}`);
      await swipeTouch(content.x, content.y - 40, content.x, content.y + 50);
      const afterDownMid = await evalJs(`(() => { const sheet = document.querySelector('.tt-unit-sheet'); const page = sheet.querySelector('.tt-sheet-page[data-sheet-page="med"]'); return { expanded: sheet.classList.contains('expanded'), scrollTop: page.scrollTop }; })()`);
      assert(afterDownMid.expanded, `${label}: swipe down inside scrolled content collapsed sheet ${JSON.stringify(afterDownMid)}`);
      // Свайп вниз в содержимом, когда оно в самом верху, сворачивает карточку.
      await evalJs(`(() => { const page = document.querySelector('.tt-sheet-page[data-sheet-page="med"]'); page.scrollTop = 0; })()`);
      await sleep(80);
      await swipeTouch(content.x, content.y - 40, content.x, content.y + 50);
      const afterDownTop = await evalJs(`(() => ({ expanded: document.querySelector('.tt-unit-sheet').classList.contains('expanded') }))()`);
      assert(!afterDownTop.expanded, `${label}: swipe down in content at scrollTop 0 did not collapse ${JSON.stringify(afterDownTop)}`);
      console.log(`PASS  Chrome ${label}: sheet touch swipe — peek body up expands (${Math.round(c0.h)}→${Math.round(c1.h)}px), header down collapses (${Math.round(c2.h)}px), handle taps OK, content scroll kept open (scrollTop=${afterScroll.scrollTop}), content down at top collapses`);
    }

    // «Бойцы / Мед»: список личного состава без ограничения 220px, содержимое вкладки доходит до низа карточки.
    if (width <= 768) {
      const roster = await evalJs(`(async () => {
        const app = window.__MGRS_APP__;
        app.selectUnit('zsu_1sq');
        const sheet = document.querySelector('.tt-unit-sheet');
        if (!sheet.classList.contains('expanded')) app.toggleSheetExpanded(true);
        await new Promise((r) => setTimeout(r, 200));
        sheet.querySelector('[data-sheet-tab="med"]')?.click();
        await new Promise((r) => setTimeout(r, 380));
        const page = sheet.querySelector('.tt-sheet-page[data-sheet-page="med"]');
        const list = page.querySelector('.mgrs-roster-list');
        const bar = sheet.querySelector('.tt-sheet-tabs');
        const lcs = getComputedStyle(list);
        const pcs = getComputedStyle(page);
        const rows = list.querySelectorAll('.mgrs-soldier-row').length;
        page.scrollTop = 0;
        const top0 = bar.getBoundingClientRect().top;
        page.scrollTop = 120;
        await new Promise((r) => setTimeout(r, 80));
        const top1 = bar.getBoundingClientRect().top;
        return {
          expanded: sheet.classList.contains('expanded'), rows,
          listMaxHeight: lcs.maxHeight, listOverflowY: lcs.overflowY, listScrolls: list.scrollHeight > list.clientHeight + 1,
          pageOverflowY: pcs.overflowY, pageFlex: pcs.flexGrow + ' ' + pcs.flexShrink + ' ' + pcs.flexBasis,
          pageBottom: page.getBoundingClientRect().bottom, sheetBottom: sheet.getBoundingClientRect().bottom,
          listHeight: list.getBoundingClientRect().height, pageHeight: page.getBoundingClientRect().height,
          scrollTop: page.scrollTop, top0, top1,
        };
      })()`);
      assert(roster.expanded && roster.rows > 0, `${label}: roster not rendered ${JSON.stringify(roster)}`);
      assert(roster.listMaxHeight === 'none' && !/(auto|scroll)/.test(roster.listOverflowY) && !roster.listScrolls, `${label}: roster list still nested/capped ${JSON.stringify(roster)}`);
      assert(/(auto|scroll)/.test(roster.pageOverflowY), `${label}: active tab page is not the scroll container ${JSON.stringify(roster)}`);
      assert(roster.sheetBottom - roster.pageBottom <= 12 && roster.pageBottom <= roster.sheetBottom + 1, `${label}: tab content does not reach sheet bottom ${JSON.stringify(roster)}`);
      assert(roster.scrollTop > 0, `${label}: roster tab content did not scroll ${JSON.stringify(roster)}`);
      assert(Math.abs(roster.top1 - roster.top0) <= 0.5, `${label}: tab bar moved while roster scrolled ${JSON.stringify(roster)}`);
      console.log(`PASS  Chrome ${label}: roster fills tab (${roster.rows} rows, list ${Math.round(roster.listHeight)}px, maxHeight=${roster.listMaxHeight}), page bottom gap ${Math.round(roster.sheetBottom - roster.pageBottom)}px, scrollTop=${roster.scrollTop}, tab bar fixed`);
    }

    // Горизонтальный touch-свайп по телу активной вкладки развёрнутой карточки переключает вкладку и содержимое.
    if (width <= 600) {
      const hSwipe = async (x0, y0, x1, y1, steps = 10) => {
        const tp = (x, y) => [{ x, y, radiusX: 5, radiusY: 5, force: 1, id: 1 }];
        await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: tp(x0, y0) });
        for (let i = 1; i <= steps; i++) {
          await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: tp(x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps) });
          await sleep(16);
        }
        await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await sleep(650);
      };
      const tabState = () => evalJs(`(() => {
        const sheet = document.querySelector('.tt-unit-sheet');
        const pages = sheet.querySelector('.tt-sheet-pages');
        const tabs = [...sheet.querySelectorAll('.tt-sheet-tab')];
        const active = tabs.find((t) => t.classList.contains('active'));
        const pr = pages.getBoundingClientRect();
        const shown = [...sheet.querySelectorAll('.tt-sheet-page')].filter((p) => {
          const r = p.getBoundingClientRect();
          return r.width > 0 && r.left < pr.right - 4 && r.right > pr.left + 4 && Math.abs(r.left - pr.left) < pr.width / 2;
        }).map((p) => p.dataset.sheetPage);
        const cur = sheet.querySelector('.tt-sheet-page[data-sheet-page="' + (active?.dataset.sheetTab || '') + '"]');
        const heading = (cur?.querySelector('h4')?.textContent || '').trim();
        const bodyText = (cur?.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
        const body = pages.getBoundingClientRect();
        const bar = sheet.querySelector('.tt-sheet-tabs').getBoundingClientRect();
        return {
          expanded: sheet.classList.contains('expanded'), activeId: active?.dataset.sheetTab || null, activeLabel: active?.textContent || null,
          shown, heading, bodyText, scrollLeft: Math.round(pages.scrollLeft),
          bodyPt: { x: body.left + body.width / 2, y: body.top + Math.min(body.height / 2, 120) },
          barPt: { x: bar.left + bar.width / 2, y: bar.top + bar.height / 2 },
        };
      })()`);
      await evalJs(`(async () => { const app = window.__MGRS_APP__; app.selectUnit('zsu_1sq'); app.toggleSheetExpanded(true); await new Promise((r) => setTimeout(r, 220)); document.querySelector('.tt-sheet-tab[data-sheet-tab="state"]')?.click(); await new Promise((r) => setTimeout(r, 420)); })()`);
      const t0 = await tabState();
      assert(t0.expanded && t0.activeId === 'state' && t0.shown.length === 1 && t0.shown[0] === 'state', `${label}: tab swipe precondition ${JSON.stringify(t0)}`);
      const seq = [t0];
      // свайп влево по телу вкладки: state -> orders -> med
      await hSwipe(t0.bodyPt.x + 120, t0.bodyPt.y, t0.bodyPt.x - 120, t0.bodyPt.y);
      const t1 = await tabState();
      seq.push(t1);
      assert(t1.activeId === 'orders' && t1.shown.length === 1 && t1.shown[0] === 'orders', `${label}: body swipe left did not switch tab+content to orders ${JSON.stringify(t1)}`);
      await hSwipe(t1.bodyPt.x + 120, t1.bodyPt.y, t1.bodyPt.x - 120, t1.bodyPt.y);
      const t2 = await tabState();
      seq.push(t2);
      assert(t2.activeId === 'med' && t2.shown.length === 1 && t2.shown[0] === 'med', `${label}: body swipe left did not switch tab+content to med ${JSON.stringify(t2)}`);
      // свайп вправо по телу вкладки: med -> orders
      await hSwipe(t2.bodyPt.x - 120, t2.bodyPt.y, t2.bodyPt.x + 120, t2.bodyPt.y);
      const t3 = await tabState();
      seq.push(t3);
      assert(t3.activeId === 'orders' && t3.shown.length === 1 && t3.shown[0] === 'orders', `${label}: body swipe right did not switch tab+content to orders ${JSON.stringify(t3)}`);
      assert(t3.expanded, `${label}: horizontal swipe collapsed sheet ${JSON.stringify(t3)}`);
      // свайп влево по ряду вкладок: orders -> med, подсветка и содержимое вместе
      await hSwipe(t3.barPt.x + 100, t3.barPt.y, t3.barPt.x - 100, t3.barPt.y);
      const t4 = await tabState();
      seq.push(t4);
      assert(t4.activeId === 'med' && t4.shown.length === 1 && t4.shown[0] === 'med', `${label}: tab bar swipe left desynced highlight/content ${JSON.stringify(t4)}`);
      assert(t2.heading !== t0.heading || t2.bodyText !== t0.bodyText, `${label}: visible tab content text unchanged ${JSON.stringify({ t0, t2 })}`);
      console.log(`PASS  Chrome ${label}: horizontal body swipe switches tab+content ${seq.map((t) => t.activeId + '/' + t.shown.join('+')).join(' -> ')}; med heading «${t2.heading}»`);
    }

    // Язычок #ttHqEdgeTab: вертикальный drag двигает его, не открывает HQ и сохраняет позицию.
    {
      await send("Page.navigate", { url: baseUrl });
      for (let i = 0; i < 40; i++) {
        await sleep(150);
        if (await evalJs("Boolean(window.__MGRS_APP__)")) break;
      }
      await sleep(250);
      const before = await evalJs(`(() => {
        const tab = document.getElementById('ttHqEdgeTab');
        const r = tab.getBoundingClientRect();
        const modal = document.querySelector('.tp-modal[data-tp="modal"]');
        return { top: r.top, x: r.left + r.width / 2, y: r.top + r.height / 2, touch: getComputedStyle(tab).touchAction, hqOpen: !!modal && !modal.hidden && modal.dataset.kind === 'reserves' };
      })()`);
      const dy = 140;
      if (width <= 768) {
        await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: before.x, y: before.y, radiusX: 4, radiusY: 4, force: 1, id: 1 }] });
        for (let i = 1; i <= 7; i++) {
          await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: before.x, y: before.y + (dy * i) / 7, radiusX: 4, radiusY: 4, force: 1, id: 1 }] });
          await sleep(20);
        }
        await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } else {
        await send("Input.dispatchMouseEvent", { type: "mousePressed", x: before.x, y: before.y, button: "left", clickCount: 1 });
        for (let i = 1; i <= 7; i++) {
          await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: before.x, y: before.y + (dy * i) / 7, button: "left" });
          await sleep(20);
        }
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: before.x, y: before.y + dy, button: "left", clickCount: 1 });
      }
      await sleep(250);
      const after = await evalJs(`(() => {
        const tab = document.getElementById('ttHqEdgeTab');
        const r = tab.getBoundingClientRect();
        const modal = document.querySelector('.tp-modal[data-tp="modal"]');
        let stored = null;
        try { stored = localStorage.getItem('mgrs.hqEdgeTabTopPct'); } catch {}
        return { top: r.top, hqOpen: !!modal && !modal.hidden && modal.dataset.kind === 'reserves', stored };
      })()`);
      assert(before.touch === 'none', `${label}: HQ tab touch-action ${before.touch}`);
      assert(after.top - before.top >= 60, `${label}: HQ tab did not move down ${JSON.stringify({ before, after })}`);
      assert(!after.hqOpen, `${label}: vertical drag opened HQ ${JSON.stringify(after)}`);
      assert(after.stored != null && Math.abs(Number(after.stored) - (after.top / height) * 100) < 1.5, `${label}: HQ tab position not persisted ${JSON.stringify(after)} h=${height}`);
      // Короткий тап по-прежнему открывает шторку.
      const pt = await evalJs(`(() => { const r = document.getElementById('ttHqEdgeTab').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      if (width <= 768) {
        await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: pt.x, y: pt.y, radiusX: 4, radiusY: 4, force: 1, id: 1 }] });
        await sleep(40);
        await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } else {
        await send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
        await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
      }
      await sleep(300);
      const opened = await evalJs(`(() => { const modal = document.querySelector('.tp-modal[data-tp="modal"]'); return !!modal && !modal.hidden && modal.dataset.kind === 'reserves'; })()`);
      assert(opened, `${label}: short tap on HQ tab did not open HQ`);
      await evalJs(`document.querySelector('.tp-modal [data-tp="modalClose"]')?.click()`);
      console.log(`PASS  Chrome ${label}: HQ edge tab drag ${Math.round(before.top)}→${Math.round(after.top)}, no accidental open, stored=${after.stored}%, tap opens`);
    }


    await evalJs(`(() => {
      // requirement change 2027-01-01 06:23: higher-HQ grants are disabled; only the selected battalion's TOE is available
      const hqGame = window.__MGRS_APP__.state;
      hqGame.scenario = {
        ...(hqGame.scenario || {}),
        higherHqSupport: { zsu: { fire: ['brigade_155_battery', 'brigade_mlrs_section'], recon: ['brigade_uav', 'brigade_rtr', 'brigade_kbr'] } },
      };
    })()`);
    if (width === 390) {
      // HQ → ISTAR: выбор в <select> «Наблюдатель / БпЛА» не закрывает шторку.
      const selCheck = await evalJs(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const modal = document.querySelector('.tp-modal[data-tp="modal"]');
        if (!modal.hidden) modal.querySelector('[data-tp="modalClose"]')?.click();
        await sleep(120);
        document.getElementById('ttHqEdgeTab').click();
        await sleep(250);
        [...modal.querySelectorAll('.hq-tab')].find((b) => b.dataset.hqTab === 'istar')?.click();
        await sleep(650);
        const sel = modal.querySelector('[data-mci="zoneObserver"]');
        if (!sel) return { missing: true, hidden: modal.hidden };
        const opt = [...sel.options].find((o) => /Отряд: 2-е отд\./.test(o.textContent || ''));
        sel.focus();
        sel.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        sel.value = opt ? opt.value : '';
        sel.dispatchEvent(new Event('input', { bubbles: true }));
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(250);
        const again = modal.querySelector('[data-mci="zoneObserver"]');
        return {
          hidden: modal.hidden,
          kind: modal.dataset.kind,
          tab: [...modal.querySelectorAll('.hq-tab.active')].map((b) => b.dataset.hqTab).join(','),
          value: again ? again.value : null,
          text: again && again.selectedIndex >= 0 ? again.options[again.selectedIndex].textContent : null,
          wanted: opt ? opt.value : null,
          font: again ? getComputedStyle(again).fontSize : null,
        };
      })()`);
      assert(!selCheck.missing && selCheck.hidden === false && selCheck.kind === 'reserves' && selCheck.tab === 'istar' && selCheck.wanted && selCheck.value === selCheck.wanted && /2-е отд/.test(selCheck.text || ''),
        label + ': HQ select closed the drawer or lost the value ' + JSON.stringify(selCheck));
      assert(parseFloat(selCheck.font) >= 16, label + ': HQ select font-size below 16px ' + JSON.stringify(selCheck));

      // Click по фону сразу после change, без нажатия на фон, не закрывает HQ.
      const ghost = await evalJs(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const modal = document.querySelector('.tp-modal[data-tp="modal"]');
        const sel = modal.querySelector('[data-mci="zoneObserver"]');
        sel.focus();
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        modal.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await sleep(120);
        const focusedStillOpen = !modal.hidden;
        sel.blur();
        await sleep(40);
        modal.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await sleep(120);
        return { focusedStillOpen, afterBlurOpen: !modal.hidden, tab: [...modal.querySelectorAll('.hq-tab.active')].map((b) => b.dataset.hqTab).join(','), value: modal.querySelector('[data-mci="zoneObserver"]')?.value };
      })()`);
      assert(ghost.focusedStillOpen && ghost.afterBlurOpen && ghost.tab === 'istar' && ghost.value === selCheck.wanted,
        label + ': backdrop click after select change closed HQ ' + JSON.stringify(ghost));

      // Следующий осознанный тап по вкладке HQ срабатывает с первого раза.
      const tabRect = await evalJs(`(() => { const b = [...document.querySelectorAll('.tp-modal .hq-tab')].find((x) => x.dataset.hqTab === 'fire'); const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
      await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: tabRect.x, y: tabRect.y, radiusX: 4, radiusY: 4, force: 1, id: 1 }] });
      await sleep(40);
      await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await sleep(700);
      const afterTab = await evalJs(`(() => { const m = document.querySelector('.tp-modal[data-tp="modal"]'); return { hidden: m.hidden, tab: [...m.querySelectorAll('.hq-tab.active')].map((b) => b.dataset.hqTab).join(',') }; })()`);
      assert(afterTab.hidden === false && afterTab.tab === 'fire', label + ': next deliberate HQ tab tap did not switch on first try ' + JSON.stringify(afterTab));

      // requirement change 2027-01-01 06:23: higher-HQ grants are disabled; only the selected battalion's TOE is available
      // ОгВП: выбор средства залпа сохраняет значение и не закрывает HQ; перерисовка тела сохраняет вкладку и значение.
      const fireSel = await evalJs(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const modal = document.querySelector('.tp-modal[data-tp="modal"]');
        const sel = modal.querySelector('[data-tp="battalionFireAsset"]');
        const battalionBatteryIds = new Set((window.__MGRS_APP__.state.fireSupport?.batteries || [])
          .filter((b) => b.side === (window.__MGRS_APP__.state.playerSide || 'zsu')).map((b) => String(b.id)));
        if (sel && ![...sel.options].some((o, i) => i > 0 && battalionBatteryIds.has(o.value))) return { missing: true };
        if (!sel || sel.options.length < 2) return { missing: true };
        sel.focus();
        sel.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        sel.value = sel.options[1].value;
        sel.dispatchEvent(new Event('input', { bubbles: true }));
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(150);
        modal.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await sleep(120);
        const wanted = sel.options[1].value;
        const before = { hidden: modal.hidden, value: modal.querySelector('[data-tp="battalionFireAsset"]').value, tab: [...modal.querySelectorAll('.hq-tab.active')].map((b) => b.dataset.hqTab).join(','), font: getComputedStyle(modal.querySelector('[data-tp="battalionFireAsset"]')).fontSize };
        window.__MGRS_APP__ && document.querySelector('.tp-modal [data-tp="battalionFireInfo"]');
        // перерисовка тела HQ через повторное открытие
        document.getElementById('ttHqEdgeTab').click();
        await sleep(300);
        const after = { hidden: modal.hidden, value: modal.querySelector('[data-tp="battalionFireAsset"]')?.value, tab: [...modal.querySelectorAll('.hq-tab.active')].map((b) => b.dataset.hqTab).join(',') };
        return { wanted, before, after };
      })()`);
      assert(!fireSel.missing && fireSel.before.hidden === false && fireSel.before.value === fireSel.wanted && fireSel.before.tab === 'fire' && parseFloat(fireSel.before.font) >= 16,
        label + ': ОгВП select changed HQ state ' + JSON.stringify(fireSel));
      assert(fireSel.after.hidden === false && fireSel.after.value === fireSel.wanted && fireSel.after.tab === 'fire',
        label + ': HQ re-render lost tab or select value ' + JSON.stringify(fireSel));

      // Привязка наблюдателя существующей зоны внутри HQ доходит до обработчика change.
      const bind = await evalJs(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const modal = document.querySelector('.tp-modal[data-tp="modal"]');
        [...modal.querySelectorAll('.hq-tab')].find((b) => b.dataset.hqTab === 'istar')?.click();
        await sleep(650);
        const mgrs = modal.querySelector('[data-mci="zoneMgrs"]');
        mgrs.value = '36U UB 12345 67890';
        mgrs.dispatchEvent(new Event('input', { bubbles: true }));
        modal.querySelector('[data-mci="addZone"]').click();
        await sleep(350);
        const zs = modal.querySelector('select.mci-zone-observer');
        if (!zs) return { missing: true };
        zs.value = 'zsu_2sq';
        zs.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(300);
        const zones = window.__MGRS_APP__.state.istarUi?.zones || [];
        const z = zones[zones.length - 1];
        const again = modal.querySelector('select.mci-zone-observer');
        return { hidden: modal.hidden, observer: z ? (z.observerId || (z.watchers && z.watchers[0]) || null) : null, value: again?.value || null, tab: [...modal.querySelectorAll('.hq-tab.active')].map((b) => b.dataset.hqTab).join(',') };
      })()`);
      assert(!bind.missing && bind.hidden === false && bind.observer === 'zsu_2sq' && bind.value === 'zsu_2sq' && bind.tab === 'istar',
        label + ': zone observer binding inside HQ did not apply ' + JSON.stringify(bind));

      // Осознанный тап по фону сразу после выбора, пока <select> ещё в фокусе, закрывает HQ с первого раза.
      const focusedTap = await evalJs(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const modal = document.querySelector('.tp-modal[data-tp="modal"]');
        if (modal.hidden) document.getElementById('ttHqEdgeTab').click();
        await sleep(250);
        [...modal.querySelectorAll('.hq-tab')].find((b) => b.dataset.hqTab === 'istar')?.click();
        await sleep(600);
        const sel = modal.querySelector('[data-mci="zoneObserver"]');
        sel.focus();
        sel.value = 'zsu_2sq';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        await sleep(80);
        return { open: !modal.hidden, focused: document.activeElement === sel };
      })()`);
      const backPt2 = await evalJs(`(() => { const m = document.querySelector('.tp-modal[data-tp="modal"]'); const c = m.querySelector('.tp-card').getBoundingClientRect(); return { x: Math.max(4, c.left / 2), y: Math.round(window.innerHeight / 2) }; })()`);
      await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: backPt2.x, y: backPt2.y, radiusX: 4, radiusY: 4, force: 1, id: 1 }] });
      await sleep(40);
      await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await sleep(300);
      const closedFocused = await evalJs(`document.querySelector('.tp-modal[data-tp="modal"]').hidden === true`);
      assert(focusedTap.open && closedFocused, label + ': deliberate backdrop tap right after select choice did not close HQ ' + JSON.stringify({ focusedTap, closedFocused }));

      // Обычный тап по фону по-прежнему закрывает HQ (после окна защиты).
      await evalJs(`(() => { const m = document.querySelector('.tp-modal[data-tp="modal"]'); if (m.hidden) document.getElementById('ttHqEdgeTab').click(); })()`);
      await sleep(600);
      await evalJs(`(() => { const s = document.querySelector('.tp-modal select'); s?.blur(); })()`);
      await sleep(500);
      const backPt = await evalJs(`(() => { const m = document.querySelector('.tp-modal[data-tp="modal"]'); const c = m.querySelector('.tp-card').getBoundingClientRect(); return { x: Math.max(4, c.left / 2), y: Math.round(window.innerHeight / 2), open: !m.hidden }; })()`);
      await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: backPt.x, y: backPt.y, radiusX: 4, radiusY: 4, force: 1, id: 1 }] });
      await sleep(40);
      await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await sleep(300);
      const closedByTap = await evalJs(`document.querySelector('.tp-modal[data-tp="modal"]').hidden === true`);
      assert(backPt.open && closedByTap, label + ': normal backdrop tap did not close HQ ' + JSON.stringify({ backPt, closedByTap }));
      console.log('PASS  Chrome ' + label + ': HQ selects keep drawer/tab/value, ghost backdrop click ignored, next tab tap works, zone observer binds, backdrop tap closes');

      // requirement change 2027-01-01 06:23: higher-HQ grants are disabled; only the selected battalion's TOE is available
      // Средства старшего начальника: «По точке на карте» сообщает об отказе и не закрывает HQ.
      const limitCheck = await evalJs(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const modal = document.querySelector('.tp-modal[data-tp="modal"]');
        const flash = document.getElementById('flash');
        if (modal.hidden || modal.dataset.kind !== 'reserves') document.getElementById('ttHqEdgeTab').click();
        await sleep(200);
        [...modal.querySelectorAll('.hq-tab')].find((b) => b.dataset.hqTab === 'istar')?.click();
        await sleep(600);
        for (let i = 0; i < 2; i++) {
          modal.querySelector('[data-tp="reqRecon"]')?.click();
          await sleep(180);
        }
        const hq = window.__MGRS_APP__.state.higherHqState?.higherHq;
        const active = (hq?.requests || []).filter((r) => r && (r.status === 'approved' || r.status === 'executing')).length;
        if (flash) { flash.textContent = ''; flash.style.display = 'none'; }
        modal.querySelector('[data-tp="reqReconPick"]')?.click();
        await sleep(200);
        const pill = document.getElementById('radialPromptPill');
        const recon = {
          active,
          refusal: modal.querySelector('[data-tp="hqReconRefusal"]')?.textContent.trim(),
          disabled: modal.querySelector('[data-tp="reqReconPick"]')?.disabled === true,
          hidden: modal.hidden,
          flash: flash ? flash.textContent : '',
          pick: document.body.classList.contains('hq-map-pick'),
          pill: !!pill && pill.classList.contains('show'),
          hintHidden: document.querySelector('.tp-hint')?.hidden !== false,
        };
        [...modal.querySelectorAll('.hq-tab')].find((b) => b.dataset.hqTab === 'fire')?.click();
        await sleep(600);
        if (flash) { flash.textContent = ''; flash.style.display = 'none'; }
        modal.querySelector('[data-tp="reqSalvoPick"]')?.click();
        await sleep(200);
        const salvo = {
          hidden: modal.hidden,
          refusal: modal.querySelector('[data-tp="hqFireRefusal"]')?.textContent.trim(),
          disabled: modal.querySelector('[data-tp="reqSalvoPick"]')?.disabled === true,
          flash: flash ? flash.textContent : '',
          pick: document.body.classList.contains('hq-map-pick'),
          pill: !!pill && pill.classList.contains('show'),
          hintHidden: document.querySelector('.tp-hint')?.hidden !== false,
          tab: [...modal.querySelectorAll('.hq-tab.active')].map((b) => b.dataset.hqTab).join(','),
        };
        modal.querySelector('[data-tp="modalClose"]')?.click();
        await sleep(120);
        return { recon, salvo };
      })()`);
      assert(limitCheck.recon.active === 0 && limitCheck.recon.hidden === false && limitCheck.recon.disabled && limitCheck.recon.refusal === hqRefusalRu && limitCheck.recon.pick === false && limitCheck.recon.pill === false && limitCheck.recon.hintHidden,
        label + ': ISTAR higher-HQ map pick refused ' + JSON.stringify(limitCheck.recon));
      assert(limitCheck.salvo.hidden === false && limitCheck.salvo.disabled && limitCheck.salvo.refusal === hqRefusalRu && limitCheck.salvo.pick === false && limitCheck.salvo.pill === false && limitCheck.salvo.hintHidden,
        label + ': ОгВП higher-HQ map pick refused ' + JSON.stringify(limitCheck.salvo));
      console.log('PASS  Chrome ' + label + ': senior HQ refusal disables map pick and keeps HQ open');

      const bars = await evalJs(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const app = window.__MGRS_APP__;
        app.selectUnit('zsu_1sq');
        await sleep(120);
        const sheet = document.querySelector('.tt-unit-sheet');
        if (!sheet.classList.contains('expanded')) document.querySelector('[data-tt="more"]')?.click();
        await sleep(200);
        [...document.querySelectorAll('.tt-sheet-tab')].find((b) => /Состояние/.test(b.textContent || ''))?.click();
        await sleep(450);
        const tracks = [...document.querySelectorAll('.mgrs-ue-track')].map((t) => { const r = t.getBoundingClientRect(); return { left: Math.round(r.left * 10) / 10, right: Math.round(r.right * 10) / 10 }; });
        const labels = [...document.querySelectorAll('.mgrs-ue-label')].map((l) => ({ t: (l.textContent || '').trim(), fits: l.scrollWidth <= l.clientWidth + 1 }));
        const page = document.querySelector('.tt-sheet-page[data-sheet-page="state"]');
        const bodyText = page ? page.textContent || '' : '';
        const headerText = document.querySelector('.tt-unit-sheet')?.textContent || '';
        return {
          tracks,
          labels,
          heading: page?.querySelector('h4')?.textContent || '',
          bodyMgrs: /MGRS\s*:/.test(bodyText),
          soil: /Грунт/.test(bodyText) && /Подавление/.test(bodyText),
          headerMgrs: /36U/.test(headerText),
        };
      })()`);
      const sameLeft = bars.tracks.length === 5 && bars.tracks.every((t) => Math.abs(t.left - bars.tracks[0].left) <= 1);
      const sameRight = bars.tracks.length === 5 && bars.tracks.every((t) => Math.abs(t.right - bars.tracks[0].right) <= 1);
      assert(sameLeft && sameRight, label + ': status bars are not aligned ' + JSON.stringify(bars.tracks));
      assert(bars.labels.length === 5 && bars.labels.every((l) => l.fits), label + ': status bar label clipped ' + JSON.stringify(bars.labels));
      assert(!bars.bodyMgrs && bars.soil && bars.headerMgrs && bars.heading !== 'Координаты и приказы', label + ': duplicate MGRS or heading ' + JSON.stringify(bars));
      console.log('PASS  Chrome ' + label + ': 5 status bars aligned, labels fit, no duplicate MGRS in «Состояние»');
    }

    if (width === 390) {
      const mapGestures = await evalJs(`(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const app = window.__MGRS_APP__;
        if (app.radial.isOpen()) app.radial.close();
        document.querySelector('.tp-modal [data-tp="modalClose"]')?.click();
        const sheet0 = document.querySelector('.tt-unit-sheet');
        if (sheet0 && sheet0.classList.contains('expanded')) document.querySelector('[data-tt="more"]')?.click();
        await sleep(150);
        const canvas = document.getElementById('map');
        const cvs = canvas.getBoundingClientRect();
        let ex = null; let ey = null;
        outer: for (let fy = 0.22; fy <= 0.55; fy += 0.04) {
          for (let fx = 0.18; fx <= 0.8; fx += 0.05) {
            const sx = cvs.width * fx; const sy = cvs.height * fy;
            const near = app.state.units.some((u) => u.position && Math.hypot(app.mapLayer.worldToScreen(u.position.lat, u.position.lon).x - sx, app.mapLayer.worldToScreen(u.position.lat, u.position.lon).y - sy) < 70);
            if (!near) { ex = cvs.left + sx; ey = cvs.top + sy; break outer; }
          }
        }
        return { ex, ey };
      })()`);
      const touchTap = async (x, y) => {
        await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, radiusX: 4, radiusY: 4, force: 1, id: 1 }] });
        await sleep(50);
        await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await sleep(220);
      };
      const touchLong = async (x, y) => {
        await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, radiusX: 4, radiusY: 4, force: 1, id: 1 }] });
        await sleep(700);
        await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await sleep(250);
      };
      assert(mapGestures.ex != null, label + ': no empty map point for deselection test');
      await evalJs(`window.__MGRS_APP__.selectUnit('zsu_1sq')`);
      await sleep(150);
      // open radial by selecting then tapping the unit if needed; selection itself is enough for card/cycler
      const beforeTap = await evalJs(`(() => { const c = document.getElementById('ttUnitCycler'); const s = document.querySelector('.tt-unit-sheet'); return { sel: window.__MGRS_APP__.state.selectedUnitId, cycler: !!c && !c.hidden && getComputedStyle(c).display !== 'none', sheet: !!s && !s.hidden }; })()`);
      await touchTap(mapGestures.ex, mapGestures.ey);
      const afterTap = await evalJs(`(() => { const c = document.getElementById('ttUnitCycler'); const s = document.querySelector('.tt-unit-sheet'); const app = window.__MGRS_APP__; return { sel: app.state.selectedUnitId, radial: app.radial.isOpen(), cyclerHidden: !c || c.hidden || getComputedStyle(c).display === 'none', sheetHidden: !s || s.hidden, info: getComputedStyle(document.getElementById('info')).display !== 'none' }; })()`);
      assert(beforeTap.sel === 'zsu_1sq' && beforeTap.cycler && beforeTap.sheet && afterTap.sel == null && !afterTap.radial && afterTap.cyclerHidden && afterTap.sheetHidden && !afterTap.info,
        label + ': short tap on empty map did not deselect/hide card and cycler ' + JSON.stringify({ beforeTap, afterTap }));


      // Радиальное меню открыто: тап по его фону на пустой карте закрывает меню и снимает выделение.
      await evalJs(`(() => { const app = window.__MGRS_APP__; app.selectUnit('zsu_1sq'); app.openRadialForUnit('zsu_1sq'); })()`);
      await sleep(600);
      const radialBefore = await evalJs(`(() => { const app = window.__MGRS_APP__; const bd = document.getElementById('radialMenuBackdrop'); return { open: app.radial.isOpen(), sel: app.state.selectedUnitId, backdrop: !!bd && getComputedStyle(bd).display !== 'none' }; })()`);
      assert(radialBefore.open && radialBefore.sel === 'zsu_1sq', label + ': radial did not open for backdrop test ' + JSON.stringify(radialBefore));
      await touchTap(mapGestures.ex, mapGestures.ey);
      const radialAfter = await evalJs(`(() => { const app = window.__MGRS_APP__; const c = document.getElementById('ttUnitCycler'); const sh = document.querySelector('.tt-unit-sheet'); return { open: app.radial.isOpen(), sel: app.state.selectedUnitId, cyclerHidden: !c || c.hidden || getComputedStyle(c).display === 'none', sheetHidden: !sh || sh.hidden }; })()`);
      assert(!radialAfter.open && radialAfter.sel == null && radialAfter.cyclerHidden && radialAfter.sheetHidden,
        label + ': tap on radial backdrop did not close radial and deselect ' + JSON.stringify({ radialBefore, radialAfter }));
      await evalJs(`window.__MGRS_APP__.selectUnit('zsu_1sq')`);
      await sleep(120);
      await touchLong(mapGestures.ex, mapGestures.ey);
      const afterLong = await evalJs(`(() => { const info = document.getElementById('info'); return { sel: window.__MGRS_APP__.state.selectedUnitId, info: getComputedStyle(info).display !== 'none' && info.getBoundingClientRect().height > 0, text: (info.textContent || '').slice(0, 80) }; })()`);
      assert(afterLong.info && afterLong.sel === 'zsu_1sq', label + ': long press with selection did not keep area card open ' + JSON.stringify(afterLong));
      await evalJs(`(() => { const info = document.getElementById('info'); info.querySelector('#infoClose')?.click(); info.style.display = 'none'; })()`);

      const dragBefore = await evalJs(`(() => { const vp = window.__MGRS_APP__.mapLayer.getViewport(); return { sel: window.__MGRS_APP__.state.selectedUnitId, lat: vp.centerLat, lon: vp.centerLon }; })()`);
      await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: mapGestures.ex, y: mapGestures.ey, radiusX: 4, radiusY: 4, force: 1, id: 1 }] });
      for (let i = 1; i <= 6; i++) {
        await send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: mapGestures.ex - i * 12, y: mapGestures.ey - i * 6, radiusX: 4, radiusY: 4, force: 1, id: 1 }] });
        await sleep(20);
      }
      await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await sleep(300);
      const dragAfter = await evalJs(`(() => { const vp = window.__MGRS_APP__.mapLayer.getViewport(); return { sel: window.__MGRS_APP__.state.selectedUnitId, lat: vp.centerLat, lon: vp.centerLon, info: getComputedStyle(document.getElementById('info')).display !== 'none' }; })()`);
      const dragMoved = Math.hypot((dragAfter.lat - dragBefore.lat) || 0, (dragAfter.lon - dragBefore.lon) || 0) > 1e-7;
      assert(dragBefore.sel === 'zsu_1sq' && dragAfter.sel === 'zsu_1sq' && !dragAfter.info && dragMoved, label + ': map drag changed selection or did not move viewport ' + JSON.stringify({ dragBefore, dragAfter, dragMoved }));

      await evalJs(`(() => { const app = window.__MGRS_APP__; app.selectUnit('zsu_1sq'); app.state.pendingAction = { type: 'move', unitId: 'zsu_1sq', maneuverMode: 'contact' }; })()`);
      await sleep(80);
      const routeBefore = await evalJs(`JSON.stringify(window.__MGRS_APP__.state.units.find((u) => u.id === 'zsu_1sq')?.route || null)`);
      await touchTap(mapGestures.ex, mapGestures.ey);
      const pickAfter = await evalJs(`(() => { const app = window.__MGRS_APP__; const u = app.state.units.find((x) => x.id === 'zsu_1sq'); return { sel: app.state.selectedUnitId, pending: app.state.pendingAction, route: JSON.stringify(u?.route || null) }; })()`);
      assert(pickAfter.sel === 'zsu_1sq' && !pickAfter.pending && pickAfter.route !== routeBefore,
        label + ': tap in move pick mode deselected or did not place point ' + JSON.stringify({ routeBefore, pickAfter }));
      console.log('PASS  Chrome ' + label + ': empty-map tap deselects, long press opens area card, drag keeps selection, move pick places point');
    }


    if (width === 390) {
      // Цепочка приказов: кнопки «+» / «−» у выбранного отряда, режим «Следующий приказ», вкладка «Приказы», сохранение.
      const chainTouchTap = async (x, y) => {
        await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, radiusX: 4, radiusY: 4, force: 1, id: 1 }] });
        await sleep(50);
        await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await sleep(260);
      };
      const chainRadialTouch = async (radialId, parentId) => {
        const pt = await evalJs("(async () => { const sleep = (ms) => new Promise((r) => setTimeout(r, ms));" +
          "const center = (id) => { const g = document.querySelector('#radialMenuHost [data-radial-id=\"' + id + '\"]'); if (!g) return null; const r = g.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };" +
          "const parent = " + JSON.stringify(parentId || null) + ";" +
          "if (parent && !document.querySelector('#radialMenuHost [data-radial-id=\"" + radialId + "\"]')) { const p = center(parent); if (p) { const el = document.elementFromPoint(p.x, p.y); (el || document.body).dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: p.x, clientY: p.y })); await sleep(150); } }" +
          "return center(" + JSON.stringify(radialId) + "); })()");
        assert(pt, label + ": radial sector not found " + radialId);
        await chainTouchTap(pt.x, pt.y);
      };
      const chainBtnCenter = async (sel) => evalJs("(() => { const b = document.querySelector('" + sel + "'); if (!b) return null; const r = b.getBoundingClientRect(); const cs = getComputedStyle(b); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, shown: cs.display !== 'none' && cs.visibility !== 'hidden' && !b.hidden && r.width > 0 }; })()");
      const chainState = async () => evalJs("(() => { const app = window.__MGRS_APP__; const u = app.state.units.find((x) => x.id === 'zsu_1sq');" +
        "const q = (app.state.orderQueue?.orders || []).filter((o) => o.unitId === 'zsu_1sq' && o.status === 'queued' && (o.chain === true || o.trigger?.chain === true));" +
        "return { sel: app.state.selectedUnitId, hasRoute: !!u.route, routeEnd: u.route?.waypoints?.slice(-1)[0] || null, mode: u.maneuverMode, tactical: u.tacticalAction, maneuverFlag: u.order?.maneuverOrder === true," +
        " queued: q.map((o) => ({ id: o.id, type: o.order?.type, label: o.labelRu, wp: o.order?.waypoints?.slice(-1)[0] || null }))," +
        " queuedLayer: app.mapLayer.getQueuedRoutes ? app.mapLayer.getQueuedRoutes() : null, pending: app.state.pendingAction," +
        " prompt: document.getElementById('radialPromptPill')?.textContent || '', status: document.querySelector('[data-tt=\"status\"]')?.textContent || ''," +
        " radialOpen: app.radial.isOpen(), hint: (() => { const h = document.querySelector('[data-chain-queue-hint]'); return h ? { hidden: h.hidden, text: h.textContent } : null; })() }; })()");
      const unitScreen = async () => evalJs("(() => { const app = window.__MGRS_APP__; const u = app.state.units.find((x) => x.id === 'zsu_1sq'); const p = app.mapLayer.worldToScreen(u.position.lat, u.position.lon); const c = document.getElementById('map').getBoundingClientRect(); return { x: c.left + p.x, y: c.top + p.y }; })()");
      const emptyNear = async (dx, dy) => evalJs("(() => { const app = window.__MGRS_APP__; const u = app.state.units.find((x) => x.id === 'zsu_1sq'); const p = app.mapLayer.worldToScreen(u.position.lat, u.position.lon); const c = document.getElementById('map').getBoundingClientRect();" +
        "const sx = p.x + " + dx + "; const sy = p.y + " + dy + "; const near = app.state.units.some((o) => o.position && Math.hypot(app.mapLayer.worldToScreen(o.position.lat, o.position.lon).x - sx, app.mapLayer.worldToScreen(o.position.lat, o.position.lon).y - sy) < 50);" +
        "return { x: c.left + sx, y: c.top + sy, near, inside: sx > 10 && sy > 110 && sx < c.width - 10 && sy < c.height - 200 }; })()");

      await evalJs("(() => { const app = window.__MGRS_APP__; if (app.radial.isOpen()) app.radial.close(); app.selectUnit(null); app.selectUnit('zsu_1sq'); })()");
      await sleep(200);
      let us = await unitScreen();
      await chainTouchTap(us.x, us.y);
      let st = await chainState();
      if (!st.radialOpen) { await chainTouchTap(us.x, us.y); st = await chainState(); }
      assert(st.radialOpen, label + ": radial menu did not open on selected unit " + JSON.stringify(st));
      await chainRadialTouch("maneuver_contact", "maneuver");
      st = await chainState();
      assert(st.pending && st.pending.type === "move", label + ": contact maneuver did not arm move pick " + JSON.stringify(st));
      const promptText = st.prompt;
      assert(/коснитесь карты/.test(promptText) && (promptText.match(/\(/g) || []).length === 1 && /Контакт/.test(promptText),
        label + ": maneuver prompt repeats mode " + JSON.stringify(promptText));
      let dest = await emptyNear(0, -120);
      if (!dest.inside || dest.near) dest = await emptyNear(110, -60);
      await chainTouchTap(dest.x, dest.y);
      st = await chainState();
      assert(st.sel === "zsu_1sq" && st.hasRoute && !st.pending, label + ": route not set via radial maneuver " + JSON.stringify(st));
      assert(st.status && !/Разведка/.test(st.status) && /(Манёвр \(Контакт\)|Контакт)/.test(st.status),
        label + ": card status after contact maneuver " + JSON.stringify(st.status));

      const btnInfo = await evalJs("(() => { const root = document.querySelector('[data-chain-controls]'); const add = document.querySelector('[data-chain-add]'); const rem = document.querySelector('[data-chain-remove]');" +
        "if (!root || !add || !rem) return { missing: true }; const rr = root.getBoundingClientRect(); const a = add.getBoundingClientRect(); const m = rem.getBoundingClientRect();" +
        "const app = window.__MGRS_APP__; const u = app.state.units.find((x) => x.id === 'zsu_1sq'); const p = app.mapLayer.worldToScreen(u.position.lat, u.position.lon); const c = document.getElementById('map').getBoundingClientRect();" +
        "const cx = c.left + p.x; const cy = c.top + p.y; const icon = { l: cx - 17, t: cy - 17, r: cx + 17, b: cy + 17 };" +
        "const hit = (b, o) => b.left < o.r && b.right > o.l && b.top < o.b && b.bottom > o.t;" +
        "return { shown: !root.hidden && getComputedStyle(root).display !== 'none', rr: { l: rr.left, t: rr.top, r: rr.right, b: rr.bottom }, add: { w: a.width, h: a.height }, rem: { w: m.width, h: m.height }, overlapsIcon: hit(rr, icon)," +
        " inView: rr.left >= 0 && rr.top >= 0 && rr.right <= innerWidth && rr.bottom <= innerHeight, overflowX: document.documentElement.scrollWidth - innerWidth }; })()");
      assert(!btnInfo.missing && btnInfo.shown && !btnInfo.overlapsIcon && btnInfo.inView && btnInfo.add.w >= 44 && btnInfo.add.h >= 44 && btnInfo.rem.w >= 44 && btnInfo.rem.h >= 44 && btnInfo.overflowX <= 0,
        label + ": chain buttons " + JSON.stringify(btnInfo));

      let addC = await chainBtnCenter("[data-chain-add]");
      await chainTouchTap(addC.x, addC.y);
      st = await chainState();
      assert(st.radialOpen && st.sel === "zsu_1sq" && st.hint && !st.hint.hidden && /Следующий приказ/.test(st.hint.text),
        label + ": «+» did not open radial in queue mode " + JSON.stringify(st));
      await chainRadialTouch("maneuver_fast", "maneuver");
      st = await chainState();
      assert(st.pending && st.pending.queued === true && /Следующий приказ/.test(st.prompt) && (st.prompt.match(/\(/g) || []).length <= 1,
        label + ": queued maneuver prompt " + JSON.stringify(st));
      let qdest = null;
      for (const [dx, dy] of [[0, -200], [110, -120], [-110, -120], [0, 150], [120, 60], [-120, 60], [0, -90]]) {
        const c = await emptyNear(dx, dy);
        if (c.inside && !c.near) { qdest = c; break; }
      }
      assert(qdest, label + ": no empty map point for queued route");
      await chainTouchTap(qdest.x, qdest.y);
      st = await chainState();
      const layerQ = await evalJs("(() => { const app = window.__MGRS_APP__; return app.mapLayer.getQueuedRouteSplit ? app.mapLayer.getQueuedRouteSplit() : null; })()");
      assert(st.sel === "zsu_1sq" && st.queued.length === 1 && st.queued[0].type === "move" && st.hasRoute && !st.pending,
        label + ": queued link not added or selection lost " + JSON.stringify(st));
      assert(layerQ && Array.isArray(layerQ.routes) && layerQ.routes.length === 1, label + ": queued route not drawn " + JSON.stringify(layerQ));
      const qStart = layerQ?.routes?.[0]?.turns?.[0]?.points?.[0] || null;
      const startGapM = qStart && st.routeEnd ? await evalJs("(async () => { const m = await import('/src/mgrs.js'); return m.distanceMeters(" + JSON.stringify({ lat: qStart.lat, lon: qStart.lon }) + ", " + JSON.stringify({ lat: st.routeEnd.lat, lon: st.routeEnd.lon }) + "); })()") : null;
      assert(startGapM != null && startGapM < 15, label + ": queued route does not start at end of current route " + JSON.stringify({ qStart, routeEnd: st.routeEnd, startGapM }));

      // Вкладка «Приказы»: цепочка видна без раскрытия блока.
      const chainTab = await evalJs("(async () => { const app = window.__MGRS_APP__; app.toggleSheetExpanded(true); await new Promise((r) => setTimeout(r, 150));" +
        "document.querySelector('[data-sheet-tab=\"orders\"]')?.click(); await new Promise((r) => setTimeout(r, 300));" +
        "const list = document.querySelector('[data-ux=\"orderChain\"]'); const items = [...(list?.querySelectorAll('[data-chain-stage]') || [])];" +
        "const vis = list ? getComputedStyle(list).display !== 'none' && list.getBoundingClientRect().height > 0 : false;" +
        "const page = document.querySelector('[data-sheet-page=\"orders\"]'); const oq = document.querySelector('[data-ux=\"orderQueue\"]');" +
        "const first = page ? page.firstElementChild : null;" +
        "const controls = document.querySelector('[data-chain-controls]');" +
        "const res = { has: !!list, vis, n: items.length, text: list?.textContent || '', top: first === list, oqCollapsed: !!oq && !oq.querySelector('.ux-oq-body'), controlsHidden: !controls || controls.hidden || getComputedStyle(controls).display === 'none' };" +
        "app.toggleSheetExpanded(false); return res; })()");
      assert(chainTab.has && chainTab.vis && chainTab.n >= 2 && chainTab.top && chainTab.oqCollapsed && chainTab.controlsHidden,
        label + ": chain list in orders tab " + JSON.stringify(chainTab));
      await sleep(150);

      // Сохранение / загрузка через HUD.
      const saveCheck = await evalJs("(() => { const app = window.__MGRS_APP__; app.history.recordTurnSnapshot('проверка цепочки'); const json = app.exportSaveJson(); app.importSaveJson(json);" +
        "const q = (app.state.orderQueue?.orders || []).filter((o) => o.unitId === 'zsu_1sq' && o.status === 'queued' && (o.chain === true || o.trigger?.chain === true));" +
        "const u = app.state.units.find((x) => x.id === 'zsu_1sq'); return { n: q.length, flag: u.order?.maneuverOrder === true, sel: app.state.selectedUnitId }; })()");
      assert(saveCheck.n === 1 && saveCheck.flag, label + ": chain or maneuver flag lost after save/load " + JSON.stringify(saveCheck));
      await evalJs("window.__MGRS_APP__.selectUnit('zsu_1sq')");
      await sleep(150);

      let remC = await chainBtnCenter("[data-chain-remove]");
      assert(remC && remC.shown, label + ": «−» not visible " + JSON.stringify(remC));
      await chainTouchTap(remC.x, remC.y);
      st = await chainState();
      assert(st.sel === "zsu_1sq" && st.queued.length === 0 && st.hasRoute, label + ": first «−» should remove queued link " + JSON.stringify(st));
      remC = await chainBtnCenter("[data-chain-remove]");
      if (remC && remC.shown) await chainTouchTap(remC.x, remC.y);
      st = await chainState();
      assert(st.sel === "zsu_1sq" && !st.hasRoute, label + ": second «−» should remove current order, keeping selection " + JSON.stringify(st));

      // Длинный маршрут + звено, затем ход: текущий ход сплошной, следующие пунктирные.
      // Отдаляем карту, чтобы дальний тап задавал маршрут длиннее двух ходов.
      await evalJs("(async () => { const app = window.__MGRS_APP__; app.selectUnit('zsu_1sq'); const vp = app.mapLayer.getViewport(); const z = Math.max(12, Math.round(vp.zoom) - 3); if (typeof app.mapLayer.setView === 'function') app.mapLayer.setView(vp.centerLat, vp.centerLon, z); else if (typeof app.mapLayer.setZoom === 'function') app.mapLayer.setZoom(z); await new Promise((r) => setTimeout(r, 250)); })()");
      us = await unitScreen();
      await chainTouchTap(us.x, us.y);
      st = await chainState();
      if (!st.radialOpen) { await chainTouchTap(us.x, us.y); }
      await chainRadialTouch("maneuver_fast", "maneuver");
      const far = await evalJs("(() => { const c = document.getElementById('map').getBoundingClientRect(); return { x: c.left + c.width * 0.5, y: c.top + 190 }; })()");
      await chainTouchTap(far.x, far.y);
      addC = await chainBtnCenter("[data-chain-add]");
      if (addC && addC.shown) {
        await chainTouchTap(addC.x, addC.y);
        await chainRadialTouch("maneuver_stealth", "maneuver");
        const far2 = await evalJs("(() => { const c = document.getElementById('map').getBoundingClientRect(); return { x: c.left + c.width * 0.85, y: c.top + 330 }; })()");
        await chainTouchTap(far2.x, far2.y);
      }
      // Сценарий начинается во встречном контакте (~480 м до rf_1sq): остановка в точке контакта сняла бы маршрут.
      // Для проверки пунктира будущих ходов уводим отряды РФ дальше дальности обнаружения.
      await evalJs("(() => { const app = window.__MGRS_APP__; for (const e of app.state.units.filter((u) => u.side === 'rf')) { e.position = { ...e.position, lat: e.position.lat + 0.08, lon: e.position.lon + 0.08 }; e.detectedBy = []; } for (const u of app.state.units.filter((u) => u.side === 'zsu')) u.detectedEnemyIds = []; })()");
      await evalJs("window.__MGRS_APP__.advanceTurn()");
      await sleep(250);
      await evalJs("window.__MGRS_APP__.selectUnit('zsu_1sq')");
      await sleep(200);
      const splits = await evalJs("(() => { const app = window.__MGRS_APP__; const a = app.mapLayer.getRouteTurnSplit(); const q = app.mapLayer.getQueuedRouteSplit();" +
        "const u = app.state.units.find((x) => x.id === 'zsu_1sq'); return { hasRoute: !!u.route, a: a ? a.turns.map((t) => ({ turn: t.turn, solid: t.solid, dashed: t.dashed })) : null, q: q ? q.turns.map((t) => ({ turn: t.turn, solid: t.solid, dashed: t.dashed })) : null }; })()");
      assert(splits.a && splits.a.length >= 1 && splits.a[0].solid && splits.a.slice(1).every((t) => t.dashed && !t.solid),
        label + ": active route turn split " + JSON.stringify(splits));
      assert(splits.a.length >= 2, label + ": route is not long enough to span turns " + JSON.stringify(splits));
      if (splits.q) assert(splits.q.every((t) => t.turn === 1 ? t.solid : (t.dashed && !t.solid)), label + ": queued route split " + JSON.stringify(splits));
      console.log("PASS  Chrome " + label + ": order chain buttons, queue mode, orders tab, save/load, turn dashes " + JSON.stringify({ promptText, status: st.status, saveCheck }));
    }

    assert(pageErrors.length === 0, `${label}: pageErrors: ${pageErrors.join(" | ")}`);
    assert(consoleErrors.length === 0, `${label}: consoleErrors: ${consoleErrors.join(" | ")}`);

    console.log(`PASS  Chrome ${label}: header=${baseMetrics.topbarH}px (<=72), overflowX=${baseMetrics.overflowX}, card2State=OK (${sheetCheck.rosterRows} soldiers), drawers=OK, radial=OK, #info contrast=${cr.toFixed(2)}:1 overlap=${overlap}px, squads=${orgCheck.ids.join("/")}, bars=${barsCheck.cols} rows=${barsCheck.rows}, CLS ${clsFlow[0].before}→${clsFlow[0].after}→${clsFlow[1].after}, radial→ambush`);
  } finally {
    if (ws) try { ws.close(); } catch {}
    chrome.kill("SIGKILL");
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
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
