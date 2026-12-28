// Подключение боевого статуса своих подразделений: значки, карточка, подсказка марша, итог хода.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createGameState, getUnitCombatStatus, buildTurnSummary, setMarchContactReaction, setUnitRoute, resolveTurn } from "../src/turn_engine.js";
import * as CS from "../ui/combat_status_ui.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed += 1; console.log("PASS  " + name); }
  catch (e) { failed += 1; console.log("FAIL  " + name + "\n      " + (e && e.stack ? e.stack : e)); }
}
function assert(c, msg) { if (!c) throw new Error("ASSERT: " + msg); }
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");

await test("Движок: статус, реакция марша и итог хода соответствуют ожиданиям интерфейса", () => {
  const state = createGameState();
  const own = state.units.find((u) => u.side === (state.playerSide || "zsu"));
  const st = getUnitCombatStatus(state, own.id);
  assert(st && st.unitId === own.id && st.fire && typeof st.fire.mode === "string", "форма статуса");
  assert(st.marchContactReaction === null, "не марш — реакции нет");
  own.maneuverMode = "fast";
  const fast = getUnitCombatStatus(state, own.id);
  assert(fast.marchContactReaction === "breakthrough", "марш без выбора — breakthrough по умолчанию: " + fast.marchContactReaction);
  const res = setMarchContactReaction(state, own.id, "engage");
  assert(res && res.ok !== false, "смена реакции принята: " + JSON.stringify(res));
  assert(getUnitCombatStatus(state, own.id).marchContactReaction === "engage", "статус отражает выбор");
  const html = CS.renderUnitCombatStatusHtml(CS.buildUnitCombatStatusModel(getUnitCombatStatus(state, own.id)), "expanded");
  assert(html.includes('data-march-reaction="engage"') && html.includes("Вступить в бой"), "карточка показывает выбор");
  const report = resolveTurn(state, { returnFire: true });
  const summary = buildTurnSummary(state, report, state.playerSide || "zsu");
  assert(Array.isArray(summary.own) && Array.isArray(summary.enemy), "итог хода");
  const enemyIds = new Set(state.units.filter((u) => u.side !== (state.playerSide || "zsu")).map((u) => u.id));
  assert(summary.enemy.every((e) => !enemyIds.has(e.unitId)), "противник только по разведданным");
  const sh = CS.renderTurnSummaryHtml(CS.buildTurnSummaryModel(summary));
  assert(sh.includes("<details") && !sh.includes(" open"), "итог свёрнут по умолчанию");
});

await test("Подключение: стили, обновление значков, карточка, подсказка и итог хода", () => {
  const html = read("index.html");
  const versions = [...html.matchAll(/href="(ui\/[^"]+\.css)\?v=([^"]+)"/g)].map((m) => [m[1], m[2]]);
  const ours = versions.find(([f]) => f === "ui/combat_hud.css");
  const others = versions.filter(([f]) => f !== "ui/combat_hud.css");
  assert(ours && others.length > 0 && others.every(([, v]) => v === ours[1]), "стиль подключён с той же версией, что и остальные: " + JSON.stringify(versions));
  const app = read("ui/mgrs_app.js");
  const renderAllBody = app.slice(app.indexOf("function renderAll()"), app.indexOf("function renderAll()") + 900);
  assert(renderAllBody.includes("refreshCombatStatuses()"), "статусы обновляются в общем renderAll");
  assert(app.includes("redraw: false"), "передача статусов не перерисовывает карту повторно");
  assert(app.includes("if (!u || u.id == null || !checkControllable(u)) continue;"), "только свои подразделения");
  assert(app.includes("mapLayer.hitTestCombatStatus("), "тап по значку статуса");
  assert(app.includes("showTurnSummary(report);"), "итог после хода");
  assert((app.match(/clearTurnSummary\(\);/g) || []).length >= 2, "итог очищается при загрузке, откате и быстром бое");
  assert(app.includes("renderCardCombatStatus(unit, !enemyCard);"), "блок статуса в карточке только для своих");
  assert(app.includes('maneuver_contact: "advance_to_contact"'), "действие сектора «Контакт» остаётся advance_to_contact");
  assert((app.match(/marchPromptFor\(/g) || []).length >= 4, "подсказка марша на всех подсказках манёвра");
  assert(app.includes("persistHistory(); } catch {}\n    syncActiveRouteForUnit(selectedUnit());"), "смена реакции сохраняется как приказ");
});

await test("Статика: ограничения новых изменений", () => {
  for (const f of ["ui/mgrs_app.js", "ui/combat_status_ui.js", "ui/combat_hud.css", "index.html", "tests/combat_status_wiring.test.mjs"]) {
    const src = read(f);
    assert(!src.includes("Math." + "random("), f + ": без недетерминированного RNG");
    assert(!src.includes(String.fromCharCode(0x411, 0x420, 0x41e)), f + ": запрещённая аббревиатура");
  }
});

// --- реальный интерфейс в headless-браузере ---
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function contentType(file) {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".js") || file.endsWith(".mjs")) return "text/javascript; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

async function withPage(width, height, fn) {
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
    const rel = urlPath === "/" ? "/index.html" : urlPath;
    const file = path.normalize(path.join(ROOT, rel));
    if (!file.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }
    fs.readFile(file, (err, buf) => {
      if (err) { res.writeHead(404); res.end("not found"); return; }
      res.writeHead(200, { "content-type": contentType(file) });
      res.end(buf);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = 9900 + (process.pid % 90) + (width === 390 ? 1 : 2);
  const chrome = spawn("google-chrome", ["--headless=new", "--no-sandbox", "--disable-gpu", `--remote-debugging-port=${port}`, `--window-size=${width},${height}`, `--user-data-dir=/tmp/chrome-status-wiring-test-${process.pid}-${width}`, "about:blank"], { stdio: "ignore" });
  let ws;
  try {
    let page = null;
    for (let i = 0; i < 60 && !page; i++) {
      try { page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page"); } catch {}
      if (!page) await sleep(150);
    }
    assert(page, "браузер запущен");
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    let id = 0;
    const pending = new Map();
    ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
    const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
    const ev = async (expression) => {
      const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (r.result?.exceptionDetails) throw new Error("Eval: " + (r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text));
      return r.result?.result?.value;
    };
    await send("Runtime.enable");
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    await send("Page.navigate", { url: `http://127.0.0.1:${server.address().port}/index.html` });
    let ready = false;
    for (let i = 0; i < 60 && !ready; i++) { await sleep(150); ready = await ev("Boolean(window.__MGRS_APP__)"); }
    assert(ready, "приложение запущено");
    await sleep(400);
    await fn(ev);
  } finally {
    try { ws?.close(); } catch {}
    chrome.kill();
    server.close();
    try { fs.rmSync(`/tmp/chrome-status-wiring-test-${process.pid}-${width}`, { recursive: true, force: true }); } catch {}
  }
}

await test("Интерфейс 390×844: стили, значки, карточка, выбор марша, подсказка и итог хода", async () => {
  await withPage(390, 844, async (ev) => {
    assert(await ev(`[...document.styleSheets].some((s) => (s.href || "").includes("combat_hud.css"))`), "стиль загружен");
    const ids = await ev(`Object.keys(window.__MGRS_APP__.mapLayer.getCombatStatuses() || {})`);
    const ownIds = await ev(`window.__MGRS_APP__.state.units.filter((u) => window.__MGRS_APP__.isPlayerControllable(u)).map((u) => u.id)`);
    const enemyId = await ev(`window.__MGRS_APP__.state.units.find((u) => !window.__MGRS_APP__.isPlayerControllable(u)).id`);
    assert(ids.length === ownIds.length && ownIds.every((id) => ids.includes(id)), "значки получили статусы своих: " + JSON.stringify(ids));
    assert(!ids.includes(enemyId), "у противника статуса нет");

    const own = ownIds[0];
    await ev(`window.__MGRS_APP__.selectUnit(${JSON.stringify(own)})`);
    await sleep(200);
    assert(await ev(`(() => { const h = document.querySelector('[data-combat-status-host="compact"]'); return Boolean(h && !h.hidden && h.querySelector('.chu-status-compact')); })()`), "компактный блок в свёрнутой карточке");
    const collapsedFit = async (label) => {
      const info = await ev(`(() => {
        const sheet = document.querySelector('[data-tt="sheet"]');
        const host = document.querySelector('[data-combat-status-host="compact"]');
        const status = host && host.querySelector('.chu-status-compact');
        const sr = sheet.getBoundingClientRect();
        const hr = host ? host.getBoundingClientRect() : null;
        const visible = Boolean(host && status && !host.hidden && getComputedStyle(host).display !== "none" && getComputedStyle(status).visibility !== "hidden" && hr.width > 0 && hr.height > 0 && hr.bottom > sr.top && hr.top < sr.bottom);
        const march = host && host.querySelector('[data-march-reaction]');
        const mr = march ? march.getBoundingClientRect() : null;
        const handle = document.querySelector('.tt-handle');
        const grip = handle && handle.querySelector('span');
        const handleR = handle ? handle.getBoundingClientRect() : null;
        const gripR = grip ? grip.getBoundingClientRect() : null;
        const name = document.querySelector('.tt-unit-name');
        const nameR = name ? name.getBoundingClientRect() : null;
        const items = status ? [...status.children].filter((el) => getComputedStyle(el).display !== "none") : [];
        const overlaps = (a, b) => a && b && a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
        const itemInfo = items.map((el) => {
          const r = el.getBoundingClientRect();
          return {
            text: el.textContent,
            side: el.getAttribute('data-compact-side'),
            font: parseFloat(getComputedStyle(el).fontSize),
            insideHandle: Boolean(handleR && r.top >= handleR.top - 1 && r.bottom <= handleR.bottom + 1 && r.left >= handleR.left - 1 && r.right <= handleR.right + 1),
            overlapsGrip: overlaps(r, gripR),
            overlapsName: overlaps(r, nameR),
            w: +r.width.toFixed(1),
          };
        });
        const badge = host && host.querySelector('.chu-status-badge');
        const br = badge ? badge.getBoundingClientRect() : null;
        return {
          height: Math.round(sr.height),
          visible,
          text: host ? host.innerText : "",
          marchVisible: Boolean(march && mr && mr.width > 0 && mr.height > 0 && getComputedStyle(march).visibility !== "hidden"),
          marchText: march ? march.textContent : "",
          inSheet: Boolean(host && sheet.contains(host)),
          items: itemInfo,
          badgeVisible: Boolean(badge && br && br.width > 0 && br.height > 0),
          hostDisplay: host ? getComputedStyle(host).display : null,
        };
      })()`);
      assert(info.inSheet && info.visible && info.text.trim(), label + ": компактный статус виден в свёрнутой карточке: " + JSON.stringify(info));
      assert(info.height <= 96, label + ": высота свёрнутой карточки не больше 96: " + JSON.stringify(info));
      assert(info.items.length > 0 && info.items.length <= 2, label + ": на ручке не больше двух коротких пунктов: " + JSON.stringify(info.items));
      for (const item of info.items) {
        assert(item.font >= 10, label + ": шрифт компактного статуса не меньше 10px: " + JSON.stringify(item));
        assert(item.insideHandle, label + ": пункт остаётся в строке ручки: " + JSON.stringify(item));
        assert(!item.overlapsGrip, label + ": пункт не перекрывает ручку: " + JSON.stringify(item));
        assert(!item.overlapsName, label + ": пункт не перекрывает название: " + JSON.stringify(item));
      }
      return info;
    };
    await ev(`window.__MGRS_APP__.toggleSheetExpanded(false)`);
    await sleep(150);
    await collapsedFit("статус");
    await ev(`window.__MGRS_APP__.toggleSheetExpanded(true)`);
    await sleep(200);
    assert(await ev(`(() => { const h = document.querySelector('[data-combat-status-host="expanded"]'); return Boolean(h && !h.hidden && h.querySelector('[data-combat-status="expanded"]')); })()`), "развёрнутый блок в раскрытой карточке");
    assert(await ev(`(() => { const h = document.querySelector('[data-combat-status-host="compact"]'); return Boolean(h && h.hidden && getComputedStyle(h).display === "none"); })()`), "скрытый компактный блок имеет display:none");
    assert(await ev(`(() => { const h = document.querySelector('[data-combat-status-host="expanded"]'); const pg = h && h.closest(".tt-sheet-page"); return Boolean(pg && pg === document.querySelector(".tt-sheet-page")); })()`), "развёрнутый блок в начале страницы «Состояние»");
    await ev(`window.__MGRS_APP__.toggleSheetExpanded(false)`);
    await sleep(200);
    assert(await ev(`(() => { const h = document.querySelector('[data-combat-status-host="compact"]'); return Boolean(h && !h.hidden && h.querySelector(".chu-status-compact")); })()`), "компактный блок снова виден после сворачивания");
    await ev(`window.__MGRS_APP__.toggleSheetExpanded(true)`);
    await sleep(200);

    await ev(`window.__MGRS_APP__.selectUnit(${JSON.stringify(enemyId)})`);
    await sleep(200);
    assert(await ev(`[...document.querySelectorAll('[data-combat-status-host]')].every((h) => h.hidden || !h.innerHTML.trim())`), "у противника блока статуса нет");

    await ev(`window.__MGRS_APP__.selectUnit(${JSON.stringify(own)})`);
    await ev(`window.__MGRS_APP__.setManeuverMode(${JSON.stringify(own)}, "fast")`);
    await ev(`window.__MGRS_APP__.toggleSheetExpanded(false)`);
    await sleep(150);
    const marchFit = await collapsedFit("марш");
    assert(marchFit.marchVisible && marchFit.marchText.includes("При контакте:"), "компактная реакция марша видна: " + JSON.stringify(marchFit));
    await ev(`(() => { const app = window.__MGRS_APP__; const u = app.state.units.find((x) => x.id === ${JSON.stringify(own)}); u.haltedBySop = "контакт с противником"; app.toggleSheetExpanded(false); app.renderAll(); })()`);
    await sleep(150);
    const haltedFit = await collapsedFit("остановка");
    assert(haltedFit.text.includes("остановлен"), "компактный статус остановки виден: " + JSON.stringify(haltedFit));
    assert(haltedFit.badgeVisible, "значок остановки виден на ручке: " + JSON.stringify(haltedFit));
    assert(haltedFit.marchVisible && haltedFit.marchText.includes("При контакте:"), "реакция марша видна вместе со статусом остановки: " + JSON.stringify(haltedFit));
    await ev(`(() => {
      const app = window.__MGRS_APP__;
      const u = app.state.units.find((x) => x.id === ${JSON.stringify(own)});
      u.haltedBySop = "контакт с противником";
      u.holdFire = true;
      app.toggleSheetExpanded(false);
      app.renderAll();
    })()`);
    await sleep(150);
    const bothFit = await collapsedFit("остановка и отказ от огня");
    assert(bothFit.badgeVisible, "значок виден при остановке и отказе от огня: " + JSON.stringify(bothFit));
    assert(bothFit.marchVisible && bothFit.marchText.includes("При контакте:"), "реакция марша видна при остановке и отказе от огня: " + JSON.stringify(bothFit));

    await ev(`window.__MGRS_APP__.toggleSheetExpanded(true)`);
    await sleep(200);
    assert(await ev(`document.querySelectorAll('[data-combat-status-host="expanded"] button[data-march-reaction-set]').length === 2`), "выбор реакции в развёрнутой карточке");
    assert(await ev(`document.querySelectorAll('[data-combat-status-host="compact"] button').length === 0`), "в свёрнутой карточке нет кнопок выбора");
    const compactLine = await ev(`(() => { const l = document.querySelector('[data-combat-status-host="compact"] [data-march-reaction]'); return l ? { tag: l.tagName, set: l.hasAttribute("data-march-reaction-set"), pressed: l.hasAttribute("aria-pressed"), text: l.textContent } : null; })()`);
    assert(compactLine && compactLine.tag === "SPAN" && !compactLine.set && !compactLine.pressed && compactLine.text.startsWith("При контакте:"), "компактная строка — простой текст: " + JSON.stringify(compactLine));
    await ev(`document.querySelector('[data-combat-status-host="compact"] [data-march-reaction]')?.click()`);
    await sleep(150);
    const beforeLine = await ev(`window.__MGRS_APP__.state.units.find((u) => u.id === ${JSON.stringify(own)}).marchContactReaction`);
    await sleep(150);
    assert(await ev(`window.__MGRS_APP__.state.units.find((u) => u.id === ${JSON.stringify(own)}).marchContactReaction`) === beforeLine, "клик по компактной строке не меняет реакцию");

    // Линейка: тап по значку статуса не должен перехватываться значком.
    const badgePt = await ev(`(() => {
      const app = window.__MGRS_APP__;
      const u = app.state.units.find((x) => x.id === ${JSON.stringify(own)});
      u.haltedBySop = u.haltedBySop || "контакт с противником";
      app.renderAll();
      const c = document.getElementById("map").getBoundingClientRect();
      for (let y = 0; y < c.height; y += 2) for (let x = 0; x < c.width; x += 2) {
        const h = app.mapLayer.hitTestCombatStatus(x, y);
        if (h && h.unitId === ${JSON.stringify(own)}) return { x: c.left + x, y: c.top + y };
      }
      return null;
    })()`);
    assert(badgePt, "значок статуса найден для проверки линейки");
    if (badgePt) {
      await ev(`window.__MGRS_APP__.tacticalPanels.setLayer("ruler", true)`);
      await sleep(150);
      await ev(`(() => {
        const canvas = document.getElementById("map");
        const opts = { bubbles: true, clientX: ${badgePt.x}, clientY: ${badgePt.y}, pointerId: 1, pointerType: "mouse", button: 0, isPrimary: true };
        canvas.dispatchEvent(new PointerEvent("pointerdown", opts));
        canvas.dispatchEvent(new PointerEvent("pointerup", opts));
      })()`);
      await sleep(200);
      const ruler = await ev(`window.__MGRS_APP__.tacticalPanels.getRuler()`);
      assert(ruler && ruler.a, "тап по значку при линейке ставит точку линейки: " + JSON.stringify(ruler));
      await ev(`window.__MGRS_APP__.tacticalPanels.setLayer("ruler", false)`);
    }

    // Выбор переживает перезагрузку из хранилища.
    await ev(`(() => { const app = window.__MGRS_APP__; const u = app.state.units.find((x) => x.id === ${JSON.stringify(own)}); u.maneuverMode = "fast"; app.selectUnit(${JSON.stringify(own)}); app.toggleSheetExpanded(true); })()`);
    await sleep(200);
    await ev(`document.querySelector('[data-combat-status-host="expanded"] button[data-march-reaction-set="breakthrough"]').click()`);
    await sleep(200);
    const saved = await ev(`localStorage.getItem("frago_mgrs_save_history_v1") || ""`);
    assert(saved.includes("breakthrough"), "сохранение содержит выбранную реакцию");
    await ev(`location.reload()`);
    let ready = false;
    for (let i = 0; i < 60 && !ready; i++) { await sleep(150); try { ready = await ev("Boolean(window.__MGRS_APP__)"); } catch {} }
    assert(ready, "приложение перезапущено");
    await sleep(300);
    const reloaded = await ev(`(() => { const u = window.__MGRS_APP__.state.units.find((x) => x.id === ${JSON.stringify(own)}); return { mode: u.maneuverMode, rx: u.marchContactReaction ?? u.route?.marchContactReaction ?? null, status: window.__MGRS_APP__.mapLayer.getCombatStatuses()?.[${JSON.stringify(own)}]?.marchContactReaction ?? null }; })()`);
    assert(reloaded.rx === "breakthrough", "после перезагрузки реакция сохранена: " + JSON.stringify(reloaded));
    await ev(`document.querySelector('[data-combat-status-host="expanded"] button[data-march-reaction-set="engage"]').click()`);
    await sleep(200);
    assert(await ev(`window.__MGRS_APP__.state.units.find((u) => u.id === ${JSON.stringify(own)}).marchContactReaction === "engage"`), "клик меняет реакцию через движок");
    assert(await ev(`document.querySelector('[data-combat-status-host="expanded"] [data-march-reaction]')?.getAttribute("data-march-reaction") === "engage"`), "карточка обновилась");
    assert(await ev(`window.__MGRS_APP__.mapLayer.getCombatStatuses()[${JSON.stringify(own)}].marchContactReaction === "engage"`), "значки и подсказка маршрута обновились");

    const promptOf = async (action) => ev(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const app = window.__MGRS_APP__;
      if (app.radial.isOpen()) app.radial.close();
      app.openRadialForUnit(${JSON.stringify(own)});
      await sleep(200);
      const center = (id) => { const g = document.querySelector('#radialMenuHost [data-radial-id="' + id + '"]'); if (!g) return null; const r = g.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
      if (!document.querySelector('#radialMenuHost [data-radial-id="' + ${JSON.stringify(action)} + '"]')) {
        const p = center("maneuver");
        if (p) { const el = document.elementFromPoint(p.x, p.y); (el || document.body).dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: p.x, clientY: p.y })); await sleep(200); }
      }
      const c = center(${JSON.stringify(action)});
      if (!c) return "нет пункта";
      const el = document.elementFromPoint(c.x, c.y);
      (el || document.body).dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: c.x, clientY: c.y }));
      await sleep(250);
      const text = document.getElementById("radialPromptText")?.textContent || "";
      app.state.pendingAction = null;
      if (app.radial.isOpen()) app.radial.close();
      return text;
    })()`);
    const fastPrompt = await promptOf("maneuver_fast");
    assert(fastPrompt.includes("при контакте: Вступить в бой"), "подсказка марша показывает выбранную реакцию: " + fastPrompt);
    const contactPrompt = await promptOf("maneuver_contact");
    assert(contactPrompt && !contactPrompt.includes("при контакте") && contactPrompt !== "нет пункта", "другие режимы без изменений: " + contactPrompt);
    // Сохранённая реакция: очередь через «+» цепочки приказов не меняет режим подразделения.
    await ev(`(() => {
      const app = window.__MGRS_APP__;
      const u = app.state.units.find((x) => x.id === ${JSON.stringify(own)});
      app.state.pendingAction = null;
      if (app.radial.isOpen()) app.radial.close();
      u.maneuverMode = "contact";
      u.marchContactReaction = "engage";
      if (u.route) u.route.marchContactReaction = "engage";
      if (u.order) u.order.marchContactReaction = "engage";
      app.selectUnit(${JSON.stringify(own)});
      app.toggleSheetExpanded(false);
      app.renderAll();
    })()`);
    await sleep(400);
    const queuedStored = await ev(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const app = window.__MGRS_APP__;
      const add = document.querySelector("[data-chain-add]");
      if (!add || add.offsetParent === null && getComputedStyle(add).display === "none") return { error: "нет кнопки +", mode: null };
      add.click();
      await sleep(300);
      const center = (id) => { const g = document.querySelector('#radialMenuHost [data-radial-id="' + id + '"]'); if (!g) return null; const r = g.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
      if (!document.querySelector('#radialMenuHost [data-radial-id="maneuver_fast"]')) {
        const p = center("maneuver");
        if (p) { const el = document.elementFromPoint(p.x, p.y); (el || document.body).dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: p.x, clientY: p.y })); await sleep(200); }
      }
      const c = center("maneuver_fast");
      if (!c) return { error: "нет пункта марша", open: app.radial.isOpen() };
      const el = document.elementFromPoint(c.x, c.y);
      (el || document.body).dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: c.x, clientY: c.y }));
      await sleep(250);
      const u = app.state.units.find((x) => x.id === ${JSON.stringify(own)});
      const text = document.getElementById("radialPromptText")?.textContent || "";
      const pending = app.state.pendingAction;
      app.state.pendingAction = null;
      if (app.radial.isOpen()) app.radial.close();
      return { text, mode: u.maneuverMode, queued: pending?.queued === true, maneuverMode: pending?.maneuverMode || null };
    })()`);
    assert(queuedStored && queuedStored.queued && queuedStored.mode === "contact", "очередь марша не меняет режим: " + JSON.stringify(queuedStored));
    assert(String(queuedStored.text).includes("при контакте: Вступить в бой"), "подсказка очереди берёт сохранённую реакцию: " + JSON.stringify(queuedStored));


    await ev(`(() => { const app = window.__MGRS_APP__; const u = app.state.units.find((x) => x.id === ${JSON.stringify(own)}); u.haltedBySop = "контакт с противником"; app.selectUnit(null); app.renderAll(); })()`);
    await sleep(300);
    const badge = await ev(`(() => {
      const app = window.__MGRS_APP__;
      const c = document.getElementById("map").getBoundingClientRect();
      for (let y = 0; y < c.height; y += 2) for (let x = 0; x < c.width; x += 2) {
        const h = app.mapLayer.hitTestCombatStatus(x, y);
        if (h && h.unitId === ${JSON.stringify(own)}) return { x: c.left + x, y: c.top + y, status: h.status };
      }
      return null;
    })()`);
    assert(badge && badge.status === "halted", "значок остановки нарисован: " + JSON.stringify(badge));
    await ev(`(() => {
      const canvas = document.getElementById("map");
      const opts = { bubbles: true, clientX: ${badge ? badge.x : 0}, clientY: ${badge ? badge.y : 0}, pointerId: 1, pointerType: "mouse", button: 0, isPrimary: true };
      canvas.dispatchEvent(new PointerEvent("pointerdown", opts));
      window.dispatchEvent(new PointerEvent("pointerup", opts));
      canvas.dispatchEvent(new PointerEvent("pointerup", opts));
    })()`);
    await sleep(250);
    const tap = await ev(`({ sel: window.__MGRS_APP__.state.selectedUnitId, flash: document.getElementById("flash").textContent })`);
    assert(tap.sel === own, "тап по значку выбирает это подразделение: " + JSON.stringify(tap));
    assert(tap.flash.includes("контакт с противником"), "тап показывает причину: " + JSON.stringify(tap));

    const contactIcon = await ev(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const app = window.__MGRS_APP__;
      app.selectUnit(${JSON.stringify(own)});
      if (app.radial.isOpen()) app.radial.close();
      app.openRadialForUnit(${JSON.stringify(own)});
      await sleep(250);
      const center = (id) => { const g = document.querySelector('#radialMenuHost [data-radial-id="' + id + '"]'); if (!g) return null; const r = g.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; };
      if (!document.querySelector('#radialMenuHost [data-radial-id="maneuver_contact"]')) {
        const p = center("maneuver");
        if (p) { const el = document.elementFromPoint(p.x, p.y); (el || document.body).dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: p.x, clientY: p.y })); await sleep(250); }
      }
      const node = document.querySelector('#radialMenuHost [data-radial-id="maneuver_contact"]');
      const svg = node && node.querySelector("svg");
      const info = {
        open: app.radial.isOpen(),
        hasSvg: Boolean(svg),
        action: svg ? svg.getAttribute("data-action") : null,
      };
      if (app.radial.isOpen()) app.radial.close();
      return info;
    })()`);
    assert(contactIcon && contactIcon.hasSvg, "сектор «Контакт» имеет SVG-значок: " + JSON.stringify(contactIcon));
    assert(contactIcon.action === "recon", "значок «Контакта» — прежний значок разведки: " + JSON.stringify(contactIcon));

    const other = ownIds.find((id) => id !== own);
    await ev(`(() => {
      const app = window.__MGRS_APP__;
      const a = app.state.units.find((x) => x.id === ${JSON.stringify(own)});
      const b = app.state.units.find((x) => x.id === ${JSON.stringify(other)});
      a.haltedBySop = a.haltedBySop || "контакт с противником";
      b.haltedBySop = b.haltedBySop || "контакт с противником";
      app.selectUnit(${JSON.stringify(own)});
      app.openRadialForUnit(${JSON.stringify(own)});
    })()`);
    await sleep(300);
    const otherBadge = await ev(`(() => {
      const app = window.__MGRS_APP__;
      const c = document.getElementById("map").getBoundingClientRect();
      for (let y = 0; y < c.height; y += 2) for (let x = 0; x < c.width; x += 2) {
        const h = app.mapLayer.hitTestCombatStatus(x, y);
        if (h && h.unitId === ${JSON.stringify(other)}) return { x: c.left + x, y: c.top + y, status: h.status };
      }
      return null;
    })()`);
    assert(otherBadge, "значок другого подразделения найден");
    const beforeRadial = await ev(`({ open: window.__MGRS_APP__.radial.isOpen(), sel: window.__MGRS_APP__.state.selectedUnitId })`);
    assert(beforeRadial.open && beforeRadial.sel === own, "радиальное меню открыто у первого подразделения: " + JSON.stringify(beforeRadial));
    await ev(`(() => {
      const canvas = document.getElementById("map");
      const opts = { bubbles: true, clientX: ${otherBadge ? otherBadge.x : 0}, clientY: ${otherBadge ? otherBadge.y : 0}, pointerId: 1, pointerType: "mouse", button: 0, isPrimary: true };
      canvas.dispatchEvent(new PointerEvent("pointerdown", opts));
      canvas.dispatchEvent(new PointerEvent("pointerup", opts));
    })()`);
    await sleep(250);
    const afterBadge = await ev(`({ open: window.__MGRS_APP__.radial.isOpen(), sel: window.__MGRS_APP__.state.selectedUnitId, flash: document.getElementById("flash").textContent })`);
    assert(!afterBadge.open, "тап по значку закрывает радиальное меню: " + JSON.stringify(afterBadge));
    assert(afterBadge.sel === other, "тап по значку выбирает подразделение значка: " + JSON.stringify(afterBadge));
    assert(afterBadge.flash.includes("контакт с противником"), "после закрытия меню причина значка показана: " + JSON.stringify(afterBadge));
  });
});

await test("Интерфейс: итог хода появляется свёрнутым и не перекрывает вкладку штаба", async () => {
  for (const [w, h] of [[390, 844], [1280, 800]]) {
    await withPage(w, h, async (ev) => {
      assert(await ev(`!document.querySelector('[data-turn-summary-host] details')`), "до хода итога нет");
      await ev(`window.__MGRS_APP__.advanceTurn()`);
      await sleep(400);
      const s = await ev(`(() => {
        const d = document.querySelector('[data-turn-summary-host] details');
        if (!d) return null;
        const r = d.getBoundingClientRect();
        const hq = document.getElementById("ttHqEdgeTab").getBoundingClientRect();
        const ox = Math.max(0, Math.min(r.right, hq.right) - Math.max(r.left, hq.left));
        const oy = Math.max(0, Math.min(r.bottom, hq.bottom) - Math.max(r.top, hq.top));
        const top = document.elementFromPoint(r.left + 20, r.top + r.height / 2);
        const log = document.querySelector("#ttLogDrawer .tt-log");
        return { open: d.open, text: d.querySelector("summary").textContent, overlap: ox * oy, inTopbar: Boolean(d.closest(".tt-topbar")), floating: getComputedStyle(d.parentElement).position === "fixed" || getComputedStyle(d.parentElement).position === "absolute", inDrawer: Boolean(d.closest("#ttLogDrawer")), beforeLog: Boolean(log && (d.parentElement.compareDocumentPosition(log) & Node.DOCUMENT_POSITION_FOLLOWING)) };
      })()`);
      assert(s, w + ": итог показан");
      assert(s.open === false, w + ": итог свёрнут");
      assert(s.text.includes("Итог хода"), w + ": заголовок итога");
      assert(s.overlap === 0, w + ": нет перекрытия вкладки штаба");
      assert(!s.inTopbar && !s.floating, w + ": итог не плавает над картой");
      assert(s.inDrawer && s.beforeLog, w + ": итог в журнале над списком событий");
      await ev(`window.__MGRS_APP__.setDrawer("log")`);
      await sleep(300);
      const opened = await ev(`(() => { const d = document.querySelector('[data-turn-summary-host] details'); const r = d.getBoundingClientRect(); const top = document.elementFromPoint(r.left + 20, r.top + 10); return { visible: Boolean(top && d.contains(top)), rows: [...d.querySelectorAll(".chu-turn-row")].map((x) => x.innerText) }; })()`);
      assert(opened.visible, w + ": итог виден в открытом журнале");
      for (const row of opened.rows) {
        const name = row.split(":")[0];
        assert(row.split(name).length - 1 <= 1, w + ": строка итога без повтора имени: " + row);
      }
      await ev(`document.querySelector('#ttLogDrawer [data-log-tab="history"]')?.click()`);
      await sleep(200);
      assert(await ev(`(() => { const h = document.querySelector('[data-turn-summary-host]'); return !h || getComputedStyle(h).display === "none"; })()`), w + ": на вкладке истории итог скрыт");
      await ev(`document.querySelector('#ttLogDrawer [data-log-tab="journal"]')?.click()`);
      await ev(`window.__MGRS_APP__.setDrawer(null)`);
      await ev(`window.__MGRS_APP__.rewindToTurn(1)`);
      await sleep(300);
      assert(await ev(`!document.querySelector('[data-turn-summary-host] details')`), w + ": после отката итог очищен");
    });
  }
});

console.log("[combat_status_wiring] " + passed + "/" + (passed + failed) + " PASS, " + failed + " FAIL");
if (failed) process.exitCode = 1;
