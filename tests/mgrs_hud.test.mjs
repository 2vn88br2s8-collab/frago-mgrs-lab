// Проверка игрового 2D MGRS Tactical HUD (mgrs_hud.html) в headless Chrome
// на мобильном 390×844 и настольном 1280×800. Без внешних зависимостей: CDP через WebSocket.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHOT_DIR = "/tmp/mgrs-hud-shots";
fs.mkdirSync(SHOT_DIR, { recursive: true });

const results = [];
function check(name, cond, detail = "") {
  results.push({ name, ok: Boolean(cond), detail });
  console.log((cond ? "  PASS  " : "  FAIL  ") + name + (cond || !detail ? "" : "  -> " + detail));
}

function contentType(file) {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".js") || file.endsWith(".mjs")) return "text/javascript; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".json")) return "application/json; charset=utf-8";
  return "application/octet-stream";
}

const notFound = [];
const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
  const rel = urlPath === "/" ? "/mgrs_hud.html" : urlPath;
  const file = path.normalize(path.join(ROOT, rel));
  if (!file.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { notFound.push(rel); res.writeHead(404); res.end("missing"); return; }
    res.writeHead(200, { "content-type": contentType(file) });
    res.end(buf);
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launchChrome(w, h) {
  const cdpPort = 9600 + (process.pid % 150) + (w > 600 ? 200 : 0);
  const profile = "/tmp/chrome-mgrs-hud-" + process.pid + "-" + w;
  const chrome = spawn("google-chrome", ["--headless=new", "--no-sandbox", "--disable-gpu", "--no-proxy-server",
    "--remote-debugging-port=" + cdpPort, "--window-size=" + w + "," + h, "--user-data-dir=" + profile, "about:blank"], { stdio: "ignore" });
  let page = null;
  for (let i = 0; i < 60 && !page; i++) {
    try {
      const list = await (await fetch("http://127.0.0.1:" + cdpPort + "/json")).json();
      page = list.find((t) => t.type === "page");
    } catch { /* ждём */ }
    if (!page) await sleep(200);
  }
  if (!page) { chrome.kill(); throw new Error("Chrome CDP не поднялся"); }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let id = 0;
  const pending = new Map();
  const logs = { pageerror: [], consoleError: [], http404: [] };
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
      logs.consoleError.push(m.params.args.map((a) => a.value ?? a.description).join(" "));
    }
    if (m.method === "Runtime.exceptionThrown") {
      logs.pageerror.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    }
    if (m.method === "Network.responseReceived" && m.params.response.status === 404) logs.http404.push(m.params.response.url);
    if (m.method === "Network.loadingFailed" && m.params.type === "Document") logs.pageerror.push("document load failed");
  };
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expr) => {
    const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text);
    return r.result?.result?.value;
  };
  await send("Runtime.enable"); await send("Page.enable"); await send("Network.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 600 });
  return { chrome, ws, send, evaluate, logs };
}

// ---------- вспомогательные выражения, выполняемые в странице ----------
const HELPERS = `
window.__t = {
  rect(el) { if (!el || el.hidden) return null; const r = el.getBoundingClientRect(); if (!r.width || !r.height) return null; return { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }; },
  overlap(a, b) { return Boolean(a && b && !(a.r <= b.l + 0.5 || b.r <= a.l + 0.5 || a.b <= b.t + 0.5 || b.b <= a.t + 0.5)); },
  lum(rgb) { const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }; return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]); },
  parse(c) { const m = c.match(/[0-9.]+/g).map(Number); return m; },
  contrast(fg, bg) { const a = this.lum(fg); const b = this.lum(bg); return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05); },
  tap(x, y) {
    const wrap = document.getElementById("mapWrap");
    const o = { bubbles: true, clientX: x, clientY: y, pointerId: 1, isPrimary: true };
    wrap.dispatchEvent(new PointerEvent("pointerdown", o));
    wrap.dispatchEvent(new PointerEvent("pointerup", o));
  },
  marker(key) { const m = document.querySelector('.marker[data-key="' + key + '"]'); if (!m) return null; const r = m.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; },
  sleep(ms) { return new Promise((r) => setTimeout(r, ms)); },
};
true;`;

async function runViewport(w, h) {
  const tag = w + "x" + h;
  console.log("\\n[" + tag + "]");
  const c = await launchChrome(w, h);
  const ev = c.evaluate;
  await c.send("Page.navigate", { url: "http://127.0.0.1:" + port + "/mgrs_hud.html" });
  let ready = false;
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    try { if (await ev("window.__mgrsHudReady === true") === true) { ready = true; break; } } catch { /* ещё грузится */ }
  }
  await sleep(2500);
  await ev(HELPERS);
  check(tag + ": страница и контроллер загрузились", ready);

  const tiles = await ev("[...document.querySelectorAll('#tiles img')].filter(i => i.complete && i.naturalWidth > 0).length");
  check(tag + ": 2D-подложка OpenTopoMap отрисована тайлами (" + tiles + ")", tiles > 0, "тайлов: " + tiles);

  // шапка
  const top = await ev(`(() => {
    const tb = document.getElementById("topbar");
    const btns = [...tb.querySelectorAll("button")].map((b) => ({ t: b.textContent.trim(), w: b.getBoundingClientRect().width, h: b.getBoundingClientRect().height, cut: b.scrollWidth > b.clientWidth + 1 }));
    return { h: tb.getBoundingClientRect().height, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth, btns, text: tb.innerText };
  })()`);
  if (w <= 600) check(tag + ": высота шапки ≤ 72 px (" + top.h + ")", top.h <= 72, String(top.h));
  check(tag + ": горизонтальное переполнение 0 px", top.overflow <= 0 && top.bodyOverflow <= 0, JSON.stringify([top.overflow, top.bodyOverflow]));
  check(tag + ": текст кнопок шапки не обрезан", top.btns.every((b) => !b.cut), JSON.stringify(top.btns));
  check(tag + ": кнопки шапки ≥ 44×44 px", top.btns.every((b) => b.w >= 44 && b.h >= 44), JSON.stringify(top.btns));
  for (const s of ["Сухо", "Распутица", "Мороз"]) check(tag + ": сезон «" + s + "» в шапке", top.text.includes(s));

  // MGRS и грунт
  const info0 = await ev("document.getElementById('info').innerText");
  check(tag + ": MGRS 10 м / 100 м / 1 км в инспекторе", /10 м\s+36U UB \d{4} \d{4}/.test(info0) && /100 м\s+36U UB \d{3} \d{3}/.test(info0) && /1 км\s+36U UB \d{2} \d{2}/.test(info0), info0);
  check(tag + ": класс грунта и сезон в инспекторе", info0.includes("Грунт:") && info0.includes("Сухо"), info0);

  // контраст #info
  const contrast = await ev(`(() => { const el = document.getElementById("info"); const cs = getComputedStyle(el); const b = __t.parse(cs.backgroundColor);
    const fg = __t.parse(cs.color); const gold = __t.parse(getComputedStyle(document.getElementById("mgrs10")).color);
    return { base: __t.contrast(fg, b), gold: __t.contrast(gold, b), alpha: b[3] ?? 1 }; })()`);
  check(tag + ": контраст #info ≥ 7:1 (текст " + contrast.base.toFixed(1) + ", MGRS " + contrast.gold.toFixed(1) + ")", contrast.base >= 7 && contrast.gold >= 7 && contrast.alpha === 1, JSON.stringify(contrast));

  // маркеры и хитбоксы
  const markers = await ev("[...document.querySelectorAll('.marker')].map(m => ({ k: m.dataset.key, w: m.getBoundingClientRect().width, h: m.getBoundingClientRect().height, svg: m.querySelectorAll('svg').length, img: m.querySelectorAll('img').length }))");
  check(tag + ": на карте есть знаки ЗСУ и противника", markers.some((m) => m.k.startsWith("zsu_")) && markers.some((m) => m.k.startsWith("rf_")), JSON.stringify(markers.map((m) => m.k)));
  check(tag + ": хитбоксы маркеров ≥ 44×44 px", markers.length > 0 && markers.every((m) => m.w >= 44 && m.h >= 44), JSON.stringify(markers));
  check(tag + ": знаки на карте — inline SVG APP-6D, без <img>", markers.every((m) => m.svg >= 1 && m.img === 0));
  const veh = await ev("[...document.querySelectorAll('.marker.vehicle svg')].map(s => s.getAttribute('data-symbol-id'))");
  check(tag + ": техника показана знаками APP-6D (БМП, БТР, танк, грузовик)", ["eq_ifv", "eq_apc", "eq_mbt"].every((s) => veh.includes(s)) && veh.some((s) => /truck/.test(s)), JSON.stringify(veh));

  // выбор отделения -> карточка collapsed
  const sq = await ev("__t.marker('zsu_sq1')");
  check(tag + ": маркер 1-го отделения ЗСУ виден на экране", sq && sq.x > 0 && sq.x < w && sq.y > 0 && sq.y < h, JSON.stringify(sq));
  await ev("document.querySelector('.marker[data-key=\"zsu_sq1\"]').click()");
  await sleep(200);
  const card1 = await ev("({ state: document.getElementById('unitCard').dataset.state, hidden: document.getElementById('unitCard').hidden, title: document.getElementById('cardTitle').textContent })");
  check(tag + ": тап по отделению открывает карточку в свёрнутом состоянии", card1.state === "collapsed" && !card1.hidden, JSON.stringify(card1));

  // радиальное меню
  const radial = await ev(`(() => { const bs = [...document.querySelectorAll("#radialMenu .rb")];
    const info = __t.rect(document.getElementById("info")); const zoom = __t.rect(document.getElementById("zoomCtl"));
    const top = __t.rect(document.getElementById("topbar")); const card = __t.rect(document.getElementById("unitCard"));
    const rs = bs.map((b) => __t.rect(b));
    let mutual = false; for (let i = 0; i < rs.length; i++) for (let j = i + 1; j < rs.length; j++) if (__t.overlap(rs[i], rs[j])) mutual = true;
    return { labels: bs.map((b) => b.textContent.trim()), sizes: rs.map((r) => [r.w, r.h]),
      hitInfo: rs.some((r) => __t.overlap(r, info)), hitZoom: rs.some((r) => __t.overlap(r, zoom)), hitTop: rs.some((r) => __t.overlap(r, top)), hitCard: rs.some((r) => __t.overlap(r, card)), mutual,
      infoZoom: __t.overlap(info, zoom), infoCard: __t.overlap(info, card), infoTop: __t.overlap(info, top) }; })()`);
  for (const l of ["Маршрут", "В укрытие", "LOS / Обзор", "Личный состав / TCCC", "Смена оружия"]) check(tag + ": радиальное меню содержит «" + l + "»", radial.labels.includes(l), JSON.stringify(radial.labels));
  check(tag + ": кнопки радиального меню ≥ 44×44 px", radial.sizes.every(([bw, bh]) => bw >= 44 && bh >= 44), JSON.stringify(radial.sizes));
  check(tag + ": радиальное меню не перекрывает #info, масштаб, шапку, карточку и само себя", !radial.hitInfo && !radial.hitZoom && !radial.hitTop && !radial.hitCard && !radial.mutual, JSON.stringify(radial));
  check(tag + ": #info не перекрывает масштаб, карточку и шапку", !radial.infoZoom && !radial.infoCard && !radial.infoTop, JSON.stringify(radial));

  // раскрытие карточки -> личный состав
  await ev("document.getElementById('btnCardToggle').click()");
  await sleep(200);
  const roster = await ev(`(() => { const card = document.getElementById("unitCard");
    const rows = [...card.querySelectorAll(".soldier-row[data-soldier-id]")];
    const r0 = rows[0];
    return { state: card.dataset.state, rows: rows.length, imgs: card.querySelectorAll("img").length,
      svgs: rows.filter((r) => r.querySelector(".wsym svg")).length,
      fio: r0 && r0.querySelector(".fio").textContent, meta: r0 && r0.querySelector(".meta").textContent,
      badges: r0 && [...r0.querySelectorAll(".badge")].map((b) => b.textContent),
      scrollable: document.getElementById("cardBody").scrollHeight >= document.getElementById("cardBody").clientHeight,
      cls: document.getElementById("clsCharges") && document.getElementById("clsCharges").textContent,
      btns: [...card.querySelectorAll("button")].map((b) => { const r = b.getBoundingClientRect(); return { t: b.textContent.trim(), w: r.width, h: r.height }; }),
      rect: __t.rect(card) }; })()`);
  check(tag + ": карточка раскрывается (collapsed -> expanded)", roster.state === "expanded", roster.state);
  check(tag + ": в раскрытой карточке список бойцов отделения (" + roster.rows + ")", roster.rows >= 9, String(roster.rows));
  check(tag + ": боец: ФИО + возраст + звание", roster.fio && roster.fio.trim().split(/\s+/).length >= 3 && /\d+ лет/.test(roster.meta) && /(солдат|сержант|лейтенант|прапорщик|старшина)/.test(roster.meta), roster.fio + " | " + roster.meta);
  check(tag + ": у каждого бойца векторный знак оружия APP-6D", roster.svgs === roster.rows, roster.svgs + "/" + roster.rows);
  check(tag + ": портретов нет (0 <img> в карточке)", roster.imgs === 0, String(roster.imgs));
  check(tag + ": бейджи ранения и помощи", roster.badges && roster.badges.includes("Без ранений") && roster.badges.includes("Помощь не оказана"), JSON.stringify(roster.badges));
  check(tag + ": счётчик CLS bag медика 2/2", roster.cls === "2/2", String(roster.cls));
  check(tag + ": кнопки карточки ≥ 44×44 px", roster.btns.every((b) => b.w >= 43.5 && b.h >= 43.5), JSON.stringify(roster.btns.filter((b) => b.w < 43.5 || b.h < 43.5)));

  // медицина
  const med = async () => ev(`(() => { const r = document.querySelector(".soldier-row[data-soldier-id]");
    return { id: r.dataset.soldierId, badges: [...r.querySelectorAll(".badge")].map((b) => b.textContent), wound: r.querySelector("[data-wound]").dataset.wound,
      aid: r.querySelector("[data-aid]").dataset.aid, ifakDis: r.querySelector(".btn-ifak").disabled, clsDis: r.querySelector(".btn-cls").disabled,
      cls: document.getElementById("clsCharges").textContent, log: document.getElementById("medLog").innerText }; })()`);
  const m0 = await med();
  check(tag + ": без ранения IFAK и CLS недоступны", m0.ifakDis && m0.clsDis, JSON.stringify(m0));
  await ev("document.querySelector('.soldier-row[data-soldier-id] .btn-wound').click()");
  await sleep(100);
  const m1 = await med();
  check(tag + ": «Тест: ранение» даёт ранение (" + m1.wound + ")", m1.wound !== "none" && ["Лёгкое", "Среднее", "Тяжёлое"].some((x) => m1.badges.includes(x)) && !m1.ifakDis, JSON.stringify(m1));
  await ev("document.querySelector('.soldier-row[data-soldier-id] .btn-ifak').click()");
  await sleep(100);
  const m2 = await med();
  check(tag + ": IFAK применён, помощь отмечена, кнопка заблокирована", m2.aid === "yes" && m2.ifakDis && /IFAK/.test(m2.log), JSON.stringify(m2));
  check(tag + ": исход IFAK записан по-русски и не является полным излечением", m2.wound !== "none" && /полное излечение невозможно|погиб/.test(m2.log), m2.log);
  await ev("(() => { const b = document.querySelector('.soldier-row[data-soldier-id] .btn-ifak'); b.disabled = false; b.click(); })()");
  await sleep(100);
  const m3 = await med();
  const applications = await ev("(() => { const s = window.__mgrsHud.soldiers.find((x) => x.id === document.querySelector('.soldier-row[data-soldier-id]').dataset.soldierId); return s.equipment.ifak.applications; })()");
  check(tag + ": повторный IFAK на то же ранение отклонён (1 применение на ранение)", /уже применён/.test(m3.log) && applications === 1, "applications=" + applications + " " + m3.log);
  await ev("document.querySelector('.soldier-row[data-soldier-id] .btn-cls').click()");
  await sleep(100);
  const m4 = await med();
  check(tag + ": CLS медика уменьшает сумку 2/2 -> 1/2", m4.cls === "1/2" && /CLS/.test(m4.badges.join(" ")), JSON.stringify(m4));
  // второе ранение у другого бойца -> 0/2, третье -> отказ
  await ev("document.querySelectorAll('.soldier-row[data-soldier-id]')[1].querySelector('.btn-wound').click()");
  await sleep(50);
  await ev("document.querySelectorAll('.soldier-row[data-soldier-id]')[1].querySelector('.btn-cls').click()");
  await sleep(100);
  const cls2 = await ev("document.getElementById('clsCharges').textContent");
  await ev("document.querySelectorAll('.soldier-row[data-soldier-id]')[2].querySelector('.btn-wound').click()");
  await sleep(50);
  await ev("document.querySelectorAll('.soldier-row[data-soldier-id]')[2].querySelector('.btn-cls').click()");
  await sleep(100);
  const cls3 = await ev("({ c: document.getElementById('clsCharges').textContent, log: document.getElementById('medLog').innerText })");
  const clsDisabled = await ev("[...document.querySelectorAll('.soldier-row[data-soldier-id] .btn-cls')].every((b) => b.disabled)");
  check(tag + ": CLS bag: 1/2 -> 0/2, при пустой сумке все кнопки CLS заблокированы", cls2 === "0/2" && cls3.c === "0/2" && clsDisabled, cls2 + " " + JSON.stringify(cls3) + " disabled=" + clsDisabled);

  // смена оружия
  const wBefore = await ev("[...document.querySelectorAll('.soldier-row[data-soldier-id] .wsym')].map((e) => e.dataset.weapon).join(',')");
  await ev("document.querySelector('#radialMenu .rb[data-action=\"weapon\"]').click()");
  await sleep(150);
  const wAfter = await ev("({ w: [...document.querySelectorAll('.soldier-row[data-soldier-id] .wsym')].map((e) => e.dataset.weapon).join(','), log: document.getElementById('medLog').innerText })");
  check(tag + ": «Смена оружия» меняет оружие и знак бойца", wAfter.w && wAfter.w !== wBefore && /оружие в руках/.test(wAfter.log), JSON.stringify(wAfter));

  // свернуть карточку, чтобы видеть карту
  await ev("document.getElementById('btnCardToggle').click()");
  await sleep(150);
  const collapsed = await ev("document.getElementById('unitCard').dataset.state");
  check(tag + ": карточка сворачивается обратно (expanded -> collapsed)", collapsed === "collapsed", collapsed);

  // маршрут
  await ev("document.querySelector('#radialMenu .rb[data-action=\"route\"]').click()");
  await sleep(150);
  const banner = await ev("({ hidden: document.getElementById('modeBanner').hidden, text: document.getElementById('modeText').textContent, cancel: (() => { const r = document.getElementById('btnModeCancel').getBoundingClientRect(); return [r.width, r.height]; })() })");
  check(tag + ": режим маршрута включён, кнопка «Отмена» ≥ 44 px", !banner.hidden && /Маршрут/.test(banner.text) && banner.cancel[0] >= 44 && banner.cancel[1] >= 44, JSON.stringify(banner));
  const goal = await ev(`(() => { const H = window.__mgrsHud; const u = H.units.find((x) => x.id === "zsu_sq1");
    // цель восточнее ангаров, за ограждением аэродрома
    const p = H.project(u.pos.lat, u.pos.lon); const wrap = document.getElementById("mapWrap").getBoundingClientRect();
    const gx = Math.min(wrap.width - 30, p.x + 230); const gy = Math.max(60, p.y - 200);
    return { gx: gx + wrap.left, gy: gy + wrap.top }; })()`);
  await ev("__t.tap(" + goal.gx + ", " + goal.gy + ")");
  await sleep(400);
  const route = await ev(`(() => { const t = document.getElementById("routeTelemetry"); const r = window.__mgrsHud.state.route;
    return { text: document.getElementById("routeResult").innerText, data: t ? { ...t.dataset } : null, found: r && r.found, wp: r && r.waypoints.length,
      reason: r && r.reason, obstacles: document.getElementById("routeObstacles") && document.getElementById("routeObstacles").innerText }; })()`);
  check(tag + ": тап по карте строит непрерывный маршрут без гексов", route.found === true && route.wp >= 2, JSON.stringify(route));
  check(tag + ": телеметрия маршрута: дистанция, ETA, топливо, усталость, набор высоты", route.data && Number(route.data.distance) > 0 && /ETA/.test(route.text) && /Топливо/.test(route.text) && /Усталость/.test(route.text) && /Набор высоты/.test(route.text), route.text);
  check(tag + ": препятствия маршрута перечислены", route.obstacles && /Препятствия/.test(route.obstacles), String(route.obstacles));
  const drawn = await ev(`(() => { const cv = document.getElementById("overlay"); const g = cv.getContext("2d"); const d = g.getImageData(0, 0, cv.width, cv.height).data;
    let n = 0; for (let i = 0; i < d.length; i += 4) { if (d[i] < 110 && d[i + 1] > 150 && d[i + 2] > 200 && d[i + 3] > 200) n++; } return n; })()`);
  check(tag + ": полилиния маршрута нарисована на 2D-холсте (" + drawn + " px)", drawn > 50, String(drawn));

  const shot1 = await c.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(SHOT_DIR, "hud_" + tag + "_route.png"), Buffer.from(shot1.result.data, "base64"));

  // перекрытие после маршрута
  const ov2 = await ev(`(() => { const info = __t.rect(document.getElementById("info")); const zoom = __t.rect(document.getElementById("zoomCtl"));
    const card = __t.rect(document.getElementById("unitCard")); const rs = [...document.querySelectorAll("#radialMenu .rb")].map((b) => __t.rect(b));
    return { infoZoom: __t.overlap(info, zoom), infoCard: __t.overlap(info, card), radialInfo: rs.some((r) => __t.overlap(r, info)), radialZoom: rs.some((r) => __t.overlap(r, zoom)), radialCard: rs.some((r) => __t.overlap(r, card)), info }; })()`);
  check(tag + ": после построения маршрута #info, масштаб, карточка и радиальное меню не перекрываются", !ov2.infoZoom && !ov2.infoCard && !ov2.radialInfo && !ov2.radialZoom && !ov2.radialCard, JSON.stringify(ov2));

  // сезон меняет маршрут
  const etaDry = await ev("document.querySelector('#routeTelemetry').innerText + '|' + document.getElementById('routeResult').innerText");
  await ev("document.querySelector('#seasons button[data-season=\"wet_rasputitsa\"]').click()");
  await sleep(300);
  const wet = await ev("({ info: document.getElementById('info').innerText, route: document.getElementById('routeResult').innerText, pressed: document.querySelector('#seasons button[data-season=\"wet_rasputitsa\"]').getAttribute('aria-pressed') })");
  check(tag + ": сезон «Распутица» обновляет инспектор", wet.info.includes("Распутица") && wet.pressed === "true", wet.info);
  check(tag + ": сезон «Распутица» пересчитывает маршрут", wet.route.includes("Распутица") && wet.route !== etaDry.split("|")[1], wet.route);
  await ev("document.querySelector('#seasons button[data-season=\"frozen\"]').click()");
  await sleep(300);
  const frozen = await ev("document.getElementById('info').innerText");
  check(tag + ": сезон «Мороз» обновляет инспектор", frozen.includes("Мороз"), frozen);
  await ev("document.querySelector('#seasons button[data-season=\"dry\"]').click()");
  await sleep(200);

  // LOS
  await ev("document.querySelector('#radialMenu .rb[data-action=\"los\"]').click()");
  await sleep(150);
  const losGoal = await ev(`(() => { const wrap = document.getElementById("mapWrap").getBoundingClientRect(); return { x: wrap.left + wrap.width * 0.8, y: wrap.top + wrap.height * 0.25 }; })()`);
  await ev("__t.tap(" + losGoal.x + ", " + losGoal.y + ")");
  await sleep(300);
  const los = await ev(`(() => { const t = document.getElementById("losTelemetry"); const l = window.__mgrsHud.state.los;
    return { text: document.getElementById("losResult").innerText, data: t ? { ...t.dataset } : null, status: document.getElementById("losStatus") && document.getElementById("losStatus").dataset.visible, has: l && l.result.hasLOS }; })()`);
  check(tag + ": LOS / Обзор: линия видимости рассчитана, статус показан", los.data && (los.status === "yes" || los.status === "no") && /LOS:/.test(los.text), JSON.stringify(los));
  check(tag + ": LOS: дистанция (м) и угловой размер в тысячных НАТО", los.data && Number(los.data.distance) > 0 && Number(los.data.mils) > 0 && /тыс\. \(НАТО\)/.test(los.text), los.text);

  // LOS через здание — должен быть перекрыт
  const blocked = await ev(`(() => { const H = window.__mgrsHud; H.selectUnit("zsu_bmp_1");
    const b = H.scene.buildings.find((x) => x.id === "hangar_mid");
    const bc = { lat: b.polygon.reduce((a, p) => a + p.lat, 0) / 4, lon: b.polygon.reduce((a, p) => a + p.lon, 0) / 4 };
    const u = H.units.find((x) => x.id === "zsu_bmp_1");
    const tgt = { lat: bc.lat + (bc.lat - u.pos.lat) * 0.8, lon: bc.lon + (bc.lon - u.pos.lon) * 0.8 };
    const r = H.checkLosTo(tgt); return { has: r.result.hasLOS, text: document.getElementById("losResult").innerText }; })()`);
  check(tag + ": LOS через ангар перекрыт застройкой", blocked.has === false && /перекрыто/.test(blocked.text), JSON.stringify(blocked));

  // подложка OSM
  await ev("document.querySelector('#providers button[data-provider=\"osm\"]').click()");
  await sleep(2500);
  const osm = await ev("({ src: [...document.querySelectorAll('#tiles img')].map(i => i.src), loaded: [...document.querySelectorAll('#tiles img')].filter(i => i.complete && i.naturalWidth > 0 && i.src.includes('openstreetmap')).length, attrib: document.getElementById('attrib').textContent })");
  check(tag + ": переключение подложки на OSM", osm.src.length > 0 && osm.src.every((s) => s.includes("tile.openstreetmap.org")) && osm.loaded > 0, JSON.stringify(osm).slice(0, 300));
  await ev("document.querySelector('#providers button[data-provider=\"opentopomap\"]').click()");
  await sleep(2000);
  const otm = await ev("[...document.querySelectorAll('#tiles img')].map(i => i.src)");
  check(tag + ": переключение подложки обратно на OpenTopoMap", otm.length > 0 && otm.every((s) => s.includes("opentopomap")), JSON.stringify(otm).slice(0, 200));

  // переключатель знаков: бойцы
  await ev("document.getElementById('btnSymbols').click()");
  await sleep(200);
  const indiv = await ev("({ soldiers: document.querySelectorAll('.marker.soldier').length, squads: document.querySelectorAll('.marker[data-key=\"zsu_sq1\"]').length, small: [...document.querySelectorAll('.marker.soldier')].some(m => m.getBoundingClientRect().width < 44 || m.getBoundingClientRect().height < 44), imgs: document.querySelectorAll('#markers img').length })");
  check(tag + ": режим знаков бойцов показывает отдельных бойцов (" + indiv.soldiers + ") без портретов", indiv.soldiers >= 30 && indiv.squads === 0 && !indiv.small && indiv.imgs === 0, JSON.stringify(indiv));

  // зум
  const z0 = await ev("window.__mgrsHud.state.z");
  await ev("document.getElementById('zoomOut').click()");
  await sleep(200);
  const z1 = await ev("window.__mgrsHud.state.z");
  check(tag + ": кнопки масштаба работают", z1 === z0 - 1, z0 + " -> " + z1);

  const shot2 = await c.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(SHOT_DIR, "hud_" + tag + "_final.png"), Buffer.from(shot2.result.data, "base64"));

  check(tag + ": 0 pageerror", c.logs.pageerror.length === 0, JSON.stringify(c.logs.pageerror));
  check(tag + ": 0 console.error", c.logs.consoleError.length === 0, JSON.stringify(c.logs.consoleError));
  check(tag + ": 0 HTTP 404", c.logs.http404.length === 0, JSON.stringify(c.logs.http404));
  c.ws.close();
  c.chrome.kill();
}

try {
  await runViewport(390, 844);
  await runViewport(1280, 800);
} catch (e) {
  check("выполнение браузерной проверки", false, e && e.stack ? e.stack : String(e));
}

console.log("\n[hygiene]");
const files = ["mgrs_hud.html", "ui/mgrs_hud.css", "src/mgrs_hud_controller.js", "src/browser_node_fs.js", "tests/mgrs_hud.test.mjs"];
const banned = "БР" + "О";
for (const f of files) {
  const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
  check(f + ": нет Math." + "random(", !txt.includes("Math." + "random("));
  check(f + ": нет запрещённой аббревиатуры", !txt.includes(banned));
  check(f + ": нет 3D-библиотек", !new RegExp("thr" + "ee|ces" + "ium|baby" + "lon|web" + "gl", "i").test(txt));
}
check("сервер не отдавал 404", notFound.length === 0, JSON.stringify(notFound));
const ctrl = fs.readFileSync(path.join(ROOT, "src/mgrs_hud_controller.js"), "utf8");
check("контроллер использует createRng из src/rng.js", /createRng/.test(ctrl) && /from "\.\/rng\.js"/.test(ctrl));
for (const mod of ["mgrs_pathfinding.js", "physical_los.js", "soldier_model.js", "nato_symbol_renderer.js", "theater_soil_map.js"]) {
  check("контроллер использует " + mod, ctrl.includes("./" + mod));
}

server.close();
const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;
console.log("\n[mgrs_hud] Итого: " + passed + "/" + results.length + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);
