// tests/mgrs_card_roster.test.mjs — Волна 2 (@FRAGO): карточка подразделения, личный состав,
// IFAK/CLS, телеметрия шапки и журнал боя (ui/mgrs_card_roster.js).
// Чистая логика проверяется в Node; DOM-рендер и клики — в headless Chrome на 390×844 и 1280×800.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import * as roster from "../ui/mgrs_card_roster.js";
import { generatePlatoon, inflictWound, applyTcccTreatment, refreshSoldierMedicalState } from "../src/soldier_model.js";
import { getSoilAtLatLon } from "../src/theater_soil_map.js";
import { latLonToMgrs } from "../src/mgrs.js";
import { createRng } from "../src/rng.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
const failures = [];
function check(cond, msg) {
  if (cond) { passed += 1; console.log("  PASS  " + msg); }
  else { failures.push(msg); console.log("  FAIL  " + msg); }
}

// ---------------------------------------------------------------- минимальный DOM для Node
class FakeClassList {
  constructor() { this.set = new Set(); }
  toggle(c, force) { const on = force === undefined ? !this.set.has(c) : !!force; if (on) this.set.add(c); else this.set.delete(c); return on; }
  contains(c) { return this.set.has(c); }
}
class FakeEl {
  constructor(name) { this.name = name; this.textContent = ""; this.title = ""; this.dataset = {}; this.classList = new FakeClassList(); this.innerHTML = ""; }
  querySelectorAll() { return []; }
}
function fakeRoot() {
  const els = {};
  for (const n of ["scenario", "turn", "time", "phase", "sideDot", "weather", "layer"]) els[n] = new FakeEl(n);
  return { els, querySelector: (sel) => { const m = /\[data-tt="([^"]+)"\]/.exec(sel); return m ? els[m[1]] || null : null; } };
}

console.log("[contract]");
check(roster.CARD_ROSTER_CONTRACT_VERSION === "1.0.0", "CARD_ROSTER_CONTRACT_VERSION === 1.0.0");
for (const fn of ["renderHeaderTelemetry", "renderUnitCardSummary", "renderUnitCardRoster", "renderBattleLog"]) {
  check(typeof roster[fn] === "function", "export " + fn + " is a function");
}

console.log("[renderHeaderTelemetry]");
{
  const lat = 50.6025, lon = 30.1895;
  const soil = getSoilAtLatLon(lat, lon);
  const mgrs = latLonToMgrs(lat, lon, 1);
  const state = { scenarioName: "Гостомель · AO (MGRS)", turn: 3, maxTurns: 33, clock: "11:24", phaseLabel: "Планирование: ЗСУ", activeSide: "zsu", activeMgrs: "36UUB0000000000", season: "wet_rasputitsa" };
  const root = fakeRoot();
  roster.renderHeaderTelemetry({ root, state, viewport: { scaleLabel: "1:25 000", centerLat: 50.61, centerLon: 30.2 }, cursorWorld: { lat, lon, mgrs, soil } });
  check(root.els.weather.textContent === "MGRS " + mgrs, "live MGRS from cursorWorld: " + root.els.weather.textContent);
  check(root.els.layer.textContent.includes(soil.soilClassRu), "soil class from theater_soil_map: " + root.els.layer.textContent);
  const wetInf = Math.round(soil.trafficability.wet_rasputitsa.infantry * 100);
  check(root.els.layer.textContent.includes("Распутица") && root.els.layer.textContent.includes(wetInf + "%"), "seasonal passability (wet_rasputitsa, infantry " + wetInf + "%)");
  check(root.els.layer.textContent.includes("1:25 000") && root.els.layer.textContent.includes("2D"), "layer and scale in chip");
  check(root.els.turn.textContent === "Ход 3/33" && root.els.time.textContent === "11:24", "turn and time");

  const dry = fakeRoot();
  roster.renderHeaderTelemetry({ root: dry, state: { ...state, season: "dry" }, viewport: { scaleLabel: "1:50 000" }, cursorWorld: { lat, lon, mgrs, soil } });
  const dryInf = Math.round(soil.trafficability.dry.infantry * 100);
  check(dry.els.layer.textContent.includes("Сухо") && dry.els.layer.textContent.includes(dryInf + "%") && dry.els.layer.textContent.includes("1:50 000"), "season switch changes passability (dry " + dryInf + "%)");

  const nul = fakeRoot();
  roster.renderHeaderTelemetry({ root: nul, state, viewport: { scaleLabel: "1:25 000", centerLat: lat, centerLon: lon }, cursorWorld: null });
  check(nul.els.weather.textContent === "MGRS " + mgrs && nul.els.weather.dataset.source === "center", "null cursorWorld falls back to viewport center: " + nul.els.weather.textContent);
  check(nul.els.layer.textContent.includes(soil.soilClassRu), "null cursorWorld still resolves soil");

  const act = fakeRoot();
  roster.renderHeaderTelemetry({ root: act, state: { ...state, activeMgrs: mgrs }, viewport: null, cursorWorld: null });
  check(act.els.weather.textContent === "MGRS " + mgrs && act.els.layer.textContent.includes(soil.soilClassRu), "null cursorWorld and no viewport falls back to state.activeMgrs");

  let threw = false;
  try { roster.renderHeaderTelemetry({}); roster.renderHeaderTelemetry(); roster.renderHeaderTelemetry({ root: fakeRoot(), state, cursorWorld: { lat: NaN } }); } catch (_) { threw = true; }
  check(!threw, "missing root/state/invalid cursor do not throw");
}

console.log("[renderUnitCardSummary]");
const zsu = generatePlatoon({ side: "zsu", templateId: "mechanized_platoon", anchorMgrs: "36UUB0129709498", seed: 101 });
const rf = generatePlatoon({ side: "rf", templateId: "mechanized_platoon", anchorMgrs: "36UUB0149709498", seed: 202 });
const mkUnit = (id, name, side, soldiers) => ({ id, name, shortName: name, side, mgrs: "36UUB0129709498", soilLabel: "суглинок", suppression: 0, ammoPct: 100, soldiers });
{
  const unit = mkUnit("zsu_1sq", "1-е мех. отделение (ЗСУ)", "zsu", zsu.soldiers.slice(0, 8));
  const s = roster.renderUnitCardSummary(unit, {});
  check(s.name === unit.name, "summary name");
  check(s.sideLabel.startsWith("ЗСУ"), "summary side ZSU: " + s.sideLabel);
  check(s.statusLabel === "Без приказа" && !/ГОТОВ/.test(s.statusLabel), "summary status without order: " + s.statusLabel);
  check(/<svg/.test(s.symbolHtml) && /data-affiliation="friendly"/.test(s.symbolHtml), "summary APP-6D SVG sign (friendly)");
  for (const [k, label] of [["readiness", "Готовн."], ["ammo", "БК"], ["morale", "Мораль"], ["fuel", "Топливо"]]) {
    check(s.barsHtml.includes('data-kind="' + k + '"') && s.barsHtml.includes(label), "bar " + k);
  }
  check(/data-kind="fuel" data-level="na"/.test(s.barsHtml) && s.barsHtml.includes("н/д"), "fuel N/A for foot infantry");

  const r = roster.renderUnitCardSummary(mkUnit("rf_1sq", "1-я штурм. группа (РФ)", "rf", rf.soldiers.slice(0, 8)), {});
  check(r.sideLabel.startsWith("РФ") && /data-affiliation="hostile"/.test(r.symbolHtml), "RF side label and hostile sign");

  const veh = roster.renderUnitCardSummary({ ...unit, fuelPct: 62 }, {});
  check(veh.barsHtml.includes('data-kind="fuel" data-level="mid"') && veh.barsHtml.includes("62%"), "fuel bar for vehicle with fuelPct");

  inflictWound(unit.soldiers[1], { severity: "moderate", location: "leg" });
  const w = roster.renderUnitCardSummary(unit, {});
  check(w.statusKey === "suppressed" && /РАН\. 1/.test(w.statusLabel) && /Без приказа/.test(w.statusLabel) && !/ГОТОВ/.test(w.statusLabel), "wounded status from statuses.woundLevel: " + w.statusLabel);
  check(w.metrics.readinessPct < 100, "readiness drops with wounded soldier (" + w.metrics.readinessPct + "%)");

  const evil = roster.renderUnitCardSummary({ ...unit, shortName: "<b>x</b>", symbolKey: "nope", profileId: "nope" }, {});
  check(!evil.symbolHtml.includes("<b>x</b>"), "summary escapes fallback label");
}

console.log("[orders status]");
{
  const fresh = generatePlatoon({ side: "zsu", templateId: "mechanized_platoon", anchorMgrs: "36UUB0129709498", seed: 101 });
  const base = () => mkUnit("zsu_x", "Отделение (ЗСУ)", "zsu", fresh.soldiers.slice(0, 8));
  const label = (patch) => roster.renderUnitCardSummary({ ...base(), ...patch }, {}).statusLabel;
  const cases = [
    [{ tacticalAction: "ambush" }, "Засада"],
    [{ tacticalAction: "defend" }, "Оборона"],
    [{ tacticalAction: "dig_in" }, "Оборона"],
    [{ tacticalAction: "attack_by_fire" }, "Атака огнём"],
    [{ tacticalAction: "support_by_fire" }, "Поддержка огнём"],
    [{ tacticalAction: "assault" }, "Штурм"],
    [{ tacticalAction: "recon" }, "Разведка"],
    [{ tacticalAction: "withdraw" }, "Отход"],
    [{ route: [{ lat: 50.6, lon: 30.19 }, { lat: 50.61, lon: 30.2 }] }, "Маршрут"],
    [{ waypoints: [{ lat: 50.6, lon: 30.19 }] }, "Маршрут"],
    [{ fireTarget: "rf_1sq" }, "Огонь"],
    [{ observationSector: { bearingDeg: 90, arcDeg: 60, rangeM: 300 } }, "Наблюдение"],
  ];
  for (const [patch, want] of cases) {
    const got = label(patch);
    check(got === want, "order status " + JSON.stringify(Object.keys(patch)) + " → " + got + " (want " + want + ")");
  }
  check(label({}) === "Без приказа", "no order → Без приказа");
  check(label({ tacticalAction: null, observationSector: null, sectorArcDeg: 60, sectorBearingDeg: null }) === "Без приказа", "default ambush arc alone is not an order");
  const allLabels = cases.map(([p]) => label(p)).concat([label({})]);
  check(allLabels.every((t) => !/ГОТОВ/.test(t)), "no dry «ГОТОВ» in any summary status");

  const wounded = base();
  inflictWound(wounded.soldiers[1], { severity: "light", location: "arm" });
  const wo = roster.renderUnitCardSummary({ ...wounded, tacticalAction: "ambush" }, {});
  check(wo.statusLabel === "Засада · РАН. 1", "order + wounded: " + wo.statusLabel);
  const wn = roster.renderUnitCardSummary(wounded, {});
  check(/Без приказа/.test(wn.statusLabel) && /РАН\. 1/.test(wn.statusLabel), "no order + wounded: " + wn.statusLabel);

  // Счётчик приказов ЗСУ
  const mk = (id, side, patch = {}) => ({ ...mkUnit(id, id, side, zsu.soldiers.slice(0, 8)), ...patch });
  const dead = zsu.soldiers.slice(0, 8).map((x) => ({ ...x, alive: false }));
  const st = { units: [mk("zsu_1sq", "zsu"), mk("zsu_2sq", "zsu"), mk("zsu_3sq", "zsu"), mk("zsu_dead", "zsu", { soldiers: dead }), mk("rf_1sq", "rf", { tacticalAction: "assault" })] };
  const prog = [];
  prog.push(roster.countZsuOrders(st));
  st.units[0].route = [{ lat: 50.6, lon: 30.19 }, { lat: 50.61, lon: 30.2 }];
  prog.push(roster.countZsuOrders(st));
  st.units[1].tacticalAction = "ambush";
  prog.push(roster.countZsuOrders(st));
  st.units[2].fireTarget = "rf_1sq";
  prog.push(roster.countZsuOrders(st));
  check(prog.map((c) => c.ordered + "/" + c.total).join(" ") === "0/3 1/3 2/3 3/3", "orders counter progression " + prog.map((c) => c.ordered + "/" + c.total).join(" "));
  check(prog[2].allOrdered === false && prog[3].allOrdered === true, "allOrdered only at 3/3");
  const sec = { units: [mk("a", "zsu", { observationSector: { bearingDeg: 10, arcDeg: 60, rangeM: 200 } }), mk("b", "friendly")] };
  check(roster.countZsuOrders(sec).ordered === 1 && roster.countZsuOrders(sec).total === 2, "sector order counted; friendly affiliation counted");
  check(roster.countZsuOrders({ units: { a: mk("a", "zsu", { tacticalAction: "defend" }) } }).ordered === 1, "units as object map");
  check(roster.countZsuOrders({}, { units: [mk("a", "zsu")] }).total === 1, "units from ctx");
}


console.log("[block 3B: NOCOMM / NOGNSS / last report / captured radio / ROE·EMCON]");
{
  const reasons = [["ew", "РЭБ"], ["terrain", "рельеф"], ["range", "дальность"], ["emcon", "EMCON"]];
  for (const [reason, ru] of reasons) {
    const a = roster.resolveUnitNocomm({ id: "u", comms: { nocomm: true, nocommReason: reason } });
    check(a.nocomm && a.text === "NOCOMM · " + ru, "NOCOMM reason " + reason + " -> " + a.text);
    const b = roster.resolveUnitNocomm({ id: "u", nocomm: true, nocommReason: reason });
    check(b.text === "NOCOMM · " + ru, "NOCOMM via unit.nocomm, reason " + reason);
    const c = roster.resolveUnitNocomm({ id: "u", comms: { status: "lost", nocommReason: reason } });
    check(c.text === "NOCOMM · " + ru, "NOCOMM via comms.status lost, reason " + reason);
  }
  check(roster.resolveUnitNocomm({ id: "u", comms: { nocomm: true } }).text === "NOCOMM", "NOCOMM without reason -> plain NOCOMM");
  check(roster.resolveUnitNocomm({ id: "u", comms: { nocomm: true, nocommReason: "weird" } }).text === "NOCOMM", "NOCOMM unknown reason -> plain NOCOMM");
  check(roster.resolveUnitNocomm({ id: "u", comms: { status: "ok" } }).nocomm === false, "no NOCOMM when comms ok");
  const net = roster.resolveUnitNocomm({ id: "u" }, { commsNetwork: { units: { u: { nocomm: true, nocommReason: "range" } } } });
  check(net.text === "NOCOMM · дальность", "NOCOMM reason from state.commsNetwork: " + net.text);
  const netReason = roster.resolveUnitNocomm({ id: "u", comms: { status: "lost" } }, { commsNetwork: { units: { u: { nocomm: true, nocommReason: "terrain" } } } });
  check(netReason.text === "NOCOMM · рельеф", "NOCOMM reason falls back to network entry: " + netReason.text);

  check(roster.resolveUnitNognss({ nognss: true }) === true, "NOGNSS when unit.nognss");
  check(roster.resolveUnitNognss({ gnssJamming: { nognss: true } }) === true, "NOGNSS when gnssJamming.nognss");
  check(roster.resolveUnitNognss({ nognss: false }) === false && roster.resolveUnitNognss({}) === false, "no NOGNSS when false/absent");
  const both = roster.describeUnitStatusBadges({ id: "u", nocomm: true, nocommReason: "ew", nognss: true });
  check(both.length === 2 && both[0].text === "NOCOMM · РЭБ" && both[1].text === "NOGNSS", "NOCOMM and NOGNSS badges together: " + JSON.stringify(both.map((b) => b.text)));
  check(roster.describeUnitStatusBadges({ id: "u" }).length === 0, "no badges for healthy unit");
  const bh = roster.renderUnitStatusBadgesHtml({ id: "u", nognss: true });
  check(bh.includes('data-link-badge="nognss"') && bh.includes("NOGNSS") && !bh.includes("NOCOMM"), "NOGNSS badge html only");
  const sum = roster.renderUnitCardSummary({ id: "u", name: "x", side: "zsu", soldiers: [], nocomm: true, nocommReason: "range" }, {});
  check(sum.statusBadgesHtml.includes("NOCOMM · дальность"), "summary exposes NOCOMM badge for collapsed card");

  const lr1 = roster.describeLastReport({ id: "u", knownState: { lastReportTurn: 4 }, offlineIntelBuffer: [{}, {}, {}] });
  check(lr1.reportText === "Последний доклад: ход 4" && lr1.bufferText === "В буфере: 3", "last report from unit.knownState.lastReportTurn + buffer: " + lr1.reportText + " / " + lr1.bufferText);
  const lr2 = roster.describeLastReport({ id: "u" }, { knownState: { turn: 6, units: [{ unitId: "u", knownAsOfTurn: 2 }] } });
  check(lr2.reportText === "Последний доклад: ход 2", "last report from state.knownState knownAsOfTurn: " + lr2.reportText);
  const lr3 = roster.describeLastReport({ id: "u" }, { knownState: { turn: 6, units: [{ unitId: "u", knownAsOfTurn: null }] } });
  check(lr3.reportText === "Последний доклад: нет данных", "last report missing -> нет данных");
  const lr4 = roster.describeLastReport({ id: "u", knownState: { turn: 3 } });
  check(lr4.reportText === "Последний доклад: ход 3", "last report from unit.knownState.turn");
  const html = roster.renderUnitLinkIntelHtml({ id: "u", comms: { status: "lost", nocommReason: "emcon" }, knownState: { lastReportTurn: 5 }, offlineIntelBuffer: [{}] });
  check(html.includes("NOCOMM · EMCON") && html.includes("Последний доклад: ход 5") && html.includes("В буфере: 1"), "inspector NOCOMM + last report + buffer");
  check(!roster.renderUnitLinkIntelHtml({ id: "u", comms: { status: "ok" } }).includes("Последний доклад"), "no last report line without NOCOMM");

  check(roster.describeCapturedRadio({ capturedRadio: { status: "active", compromiseStage: "unnoticed" } })?.text === "Трофейная рация: активна", "captured radio active");
  check(roster.describeCapturedRadio({ capturedRadio: { status: "killed", compromiseStage: "killed", killedAtTurn: 3 } })?.text === "Трофейная рация: отключена (kill-switch)", "captured radio killed -> kill-switch");
  check(roster.describeCapturedRadio({ capturedRadio: { active: false } })?.active === false, "captured radio active:false -> disabled");
  check(roster.describeCapturedRadio({ capturedRadio: [{ status: "active" }, { status: "killed", compromiseStage: "killed" }] })?.text === "Трофейные рации: активны 1/2", "captured radio array summarizes active stations");
  check(roster.describeCapturedRadio({ capturedRadio: [{ status: "killed" }, { active: false }] })?.text === "Трофейные рации: отключены (2)", "captured radio array summarizes killed stations");
  check(roster.describeCapturedRadio({}) === null && roster.describeCapturedRadio({ capturedRadio: null }) === null, "no captured radio -> null");
  check(roster.renderUnitLinkIntelHtml({ id: "u", capturedRadio: { status: "active" } }).includes('data-captured-radio="active"'), "captured radio line in inspector html");

  const roeCases = [["weapons_tight", "ROE: по врагу"], ["return_fire", "ROE: по врагу"], ["weapons_free", "ROE: свободный огонь"], ["free_fire", "ROE: свободный огонь"], ["weapons_hold", "ROE: запрет огня"], ["hold_fire", "ROE: запрет огня"], ["hold", "ROE: запрет огня"]];
  for (const [v, exp] of roeCases) check(roster.describeDoctrineLine({ roe: v }) === exp, "ROE " + v + " -> " + roster.describeDoctrineLine({ roe: v }));
  const emCases = [["radio_silence", "EMCON: радиотишина"], ["silent", "EMCON: радиотишина"], [true, "EMCON: радиотишина"], ["radar_off", "EMCON: РЛС выкл"], ["passive", "EMCON: РЛС выкл"], ["lifted_under_fire", "EMCON: снят под огнём"], ["broken_under_fire", "EMCON: снят под огнём"]];
  for (const [v, exp] of emCases) check(roster.describeDoctrineLine({ emcon: v }) === exp, "EMCON " + JSON.stringify(v) + " -> " + roster.describeDoctrineLine({ emcon: v }));
  check(roster.describeDoctrineLine({ emcon: { radio: false, radar: true } }) === "EMCON: радиотишина", "EMCON object radio:false");
  check(roster.describeDoctrineLine({ emcon: { radio: true, radar: false } }) === "EMCON: РЛС выкл", "EMCON object radar:false");
  check(roster.describeDoctrineLine({ emcon: { radio: false, radar: false }, emconLiftedUnderFire: true }) === "EMCON: снят под огнём", "EMCON lifted under fire");
  check(roster.describeDoctrineLine({ roe: "weapons_tight", emcon: "radio_silence" }) === "ROE: по врагу · EMCON: радиотишина", "ROE + EMCON one line");
  check(roster.describeDoctrineLine({ side: "zsu", roe: "inherited" }, { sideDoctrine: { zsu: { roe: "weapons_free", emcon: "radar_off" } } }) === "ROE: свободный огонь · EMCON: РЛС выкл", "doctrine inherited from side");
  check(roster.describeDoctrineLine({ side: "zsu" }, {}) === "", "no doctrine line when neither set");
  check(roster.describeDoctrineLine({ emcon: { radio: true, radar: true } }) === "", "no EMCON label when all emitters on");
  check(roster.renderUnitLinkIntelHtml({ id: "u", side: "zsu" }) === "", "no link intel block for plain unit");
}


// ---------------------------------------------------------------- headless Chrome
function contentType(file) {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".js") || file.endsWith(".mjs")) return "text/javascript; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".json")) return "application/json; charset=utf-8";
  if (file.endsWith(".svg")) return "image/svg+xml";
  return "application/octet-stream";
}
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
const baseUrl = `http://127.0.0.1:${server.address().port}/index.html`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withChrome(label, width, height, fn) {
  const cdpPort = 9700 + (process.pid % 150) + (width === 390 ? 1 : 2);
  const profile = `/tmp/chrome-mgrs-roster-${process.pid}-${width}`;
  const chrome = spawn("google-chrome", ["--headless=new", "--no-sandbox", "--disable-gpu", `--remote-debugging-port=${cdpPort}`, `--window-size=${width},${height}`, `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
  let ws;
  try {
    let page = null;
    for (let i = 0; i < 60 && !page; i++) {
      try { page = (await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json()).find((t) => t.type === "page") || null; } catch {}
      if (!page) await sleep(150);
    }
    if (!page) throw new Error("Chrome CDP did not start for " + label);
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    let id = 0;
    const pending = new Map();
    const errors = [];
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
      if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
    };
    const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
    const evalJs = async (expression) => {
      const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (r.result?.exceptionDetails) throw new Error("Eval error: " + (r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text));
      return r.result?.result?.value;
    };
    await send("Runtime.enable");
    await send("Page.enable");
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width <= 600 });
    await send("Page.navigate", { url: baseUrl });
    let ready = false;
    for (let i = 0; i < 40 && !ready; i++) { await sleep(150); ready = await evalJs("Boolean(window.__MGRS_APP__)"); }
    if (!ready) throw new Error("__MGRS_APP__ not ready on " + label);
    await sleep(300);
    await fn(evalJs, label);
    check(errors.length === 0, label + ": no page exceptions" + (errors.length ? ": " + errors.join(" | ") : ""));
  } finally {
    if (ws) try { ws.close(); } catch {}
    chrome.kill("SIGKILL");
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

// Сценарий в браузере: строит подразделение с медиком, наносит ранения разных степеней и рендерит карточку.
const SETUP = `(async () => {
  const R = await import('/ui/mgrs_card_roster.js');
  const SM = await import('/src/soldier_model.js');
  const RNG = await import('/src/rng.js');
  const p = SM.generatePlatoon({ side: 'zsu', templateId: 'mechanized_platoon', anchorMgrs: '36UUB0129709498', seed: 101 });
  const soldiers = p.soldiers.slice(0, 8);
  const recon = p.soldiers.slice(8, 13);
  const unit = { id: 'zsu_1sq', name: '1-е мех. отделение (ЗСУ)', side: 'zsu', mgrs: '36UUB0129709498', soilLabel: 'суглинок', suppression: 0, ammoPct: 100, soldiers };
  const reconUnit = { id: 'zsu_recon', name: 'Разведгруппа (ЗСУ)', side: 'zsu', mgrs: '36UUB0130009500', soldiers: recon };
  SM.inflictWound(soldiers[1], { severity: 'light', location: 'arm', woundType: 'shrapnel' });
  SM.inflictWound(soldiers[2], { severity: 'moderate', location: 'leg' });
  SM.inflictWound(soldiers[3], { severity: 'severe', location: 'torso' });
  SM.inflictWound(soldiers[4], { severity: 'severe', location: 'leg' });
  soldiers[4].statuses.casualtyStatus = 'dead';
  SM.inflictWound(recon[0], { severity: 'light', location: 'arm' });
  soldiers[5].fullName = '<img src=x onerror=alert(1)> Тест';
  const state = { units: [unit, reconUnit], season: 'dry', clock: '11:00' };
  const medic = soldiers.find((s) => s.isPlatoonMedic);
  window.__T = { R, SM, RNG, unit, reconUnit, state, medic, calls: [], radial: [] };
  const host = document.createElement('div');
  host.id = 'rosterTestHost';
  document.body.appendChild(host);
  window.__T.render = () => R.renderUnitCardRoster(host, unit, state, {
    onMedicalAction: (u, s, a) => window.__T.calls.push([u, s, a]),
    onOpenRadial: (u) => window.__T.radial.push(u),
  });
  window.__T.renderRecon = () => R.renderUnitCardRoster(host, reconUnit, state, {
    onMedicalAction: (u, s, a) => window.__T.calls.push([u, s, a]),
  });
  window.__T.render();
  return { medicId: medic && medic.id, ids: soldiers.map((s) => s.id), reconIds: recon.map((s) => s.id), names: soldiers.map((s) => s.fullName), ages: soldiers.map((s) => s.age), ranks: soldiers.map((s) => s.rankTitleRu) };
})()`;

async function browserSuite(evalJs, label) {
  console.log("[browser " + label + "]");
  const info = await evalJs(SETUP);
  check(Boolean(info.medicId), label + ": platoon medic present in unit (" + info.medicId + ")");

  // Шапка в реальном DOM
  const head = await evalJs(`(() => {
    const app = window.__MGRS_APP__;
    const root = document.getElementById('ttHudRoot');
    const top = document.querySelector('.tt-topbar').getBoundingClientRect().height;
    return { weather: root.querySelector('[data-tt="weather"]').textContent, layer: root.querySelector('[data-tt="layer"]').textContent, turn: root.querySelector('[data-tt="turn"]').textContent, top: Math.round(top), overflowX: document.documentElement.scrollWidth - innerWidth, mgrs: app.state.activeMgrs };
  })()`);
  check(/^MGRS 36U/.test(head.weather), label + ": header MGRS " + head.weather);
  check(/2D/.test(head.layer) && /1:\d/.test(head.layer) && /(Сухо|Распутица|Мороз)/.test(head.layer), label + ": header layer/scale/soil/season: " + head.layer);
  check(/^Ход \d+\/\d+/.test(head.turn), label + ": header turn " + head.turn);
  check(head.top <= 72, label + ": topbar height " + head.top + "px <= 72");

  // Ровно 2 состояния карточки
  const states = await evalJs(`(() => {
    const sheet = document.querySelector('.tt-unit-sheet');
    const a = sheet.classList.contains('expanded');
    document.querySelector('[data-tt="more"]').click();
    const b = sheet.classList.contains('expanded');
    const detailsVisible = getComputedStyle(document.querySelector('.tt-details')).display !== 'none';
    const peekVisible = getComputedStyle(document.querySelector('.tt-peek')).display !== 'none';
    document.querySelector('[data-tt="more"]').click();
    const c = sheet.classList.contains('expanded');
    return { a, b, c, detailsVisible, peekVisible, peek: document.querySelectorAll('.tt-peek').length, details: document.querySelectorAll('.tt-details').length };
  })()`);
  check(!states.a && states.b && !states.c && states.peek === 1 && states.details === 1 && states.detailsVisible && states.peekVisible, label + ": exactly 2 card states (.tt-peek / .tt-details) " + JSON.stringify(states));

  // Личный состав
  const rows = await evalJs(`(() => {
    const host = document.getElementById('rosterTestHost');
    const rows = [...host.querySelectorAll('.mgrs-soldier-row')];
    return {
      count: rows.length,
      text: rows.map((r) => r.textContent),
      wounds: rows.map((r) => r.dataset.wound),
      weaponSvg: rows.every((r) => { const s = r.querySelector('.mgrs-soldier-weapon svg'); return !!s; }),
      imgs: host.querySelectorAll('img, [class*="portrait"], [class*="avatar"], [data-portrait]').length,
      injected: host.querySelectorAll('img').length,
      escaped: host.innerHTML.includes('&lt;img src=x'),
      aid: rows.map((r) => r.dataset.aid),
      hostOverflow: host.scrollWidth - host.clientWidth,
      docOverflow: document.documentElement.scrollWidth - innerWidth,
      btnSizes: [...host.querySelectorAll('.mgrs-ifak-btn, .mgrs-cls-btn, [data-roster-radial]')].map((b) => { const r = b.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; }),
      clsSummary: host.querySelector('.mgrs-cls-summary')?.dataset.clsCharges,
    };
  })()`);
  check(rows.count === 8, label + ": 8 soldier rows");
  const identOk = info.ids.every((id, i) => i === 5 || (rows.text[i].includes(info.names[i]) && rows.text[i].includes(info.ages[i] + " лет") && rows.text[i].includes(info.ranks[i])));
  check(identOk, label + ": each row shows ФИО, возраст, звание по должности");
  check(rows.weaponSvg, label + ": each row has APP-6D weapon SVG");
  check(rows.imgs === 0 && rows.injected === 0 && rows.escaped, label + ": no portraits/img, dynamic text escaped");
  check(rows.wounds[0] === "none" && rows.wounds[1] === "light" && rows.wounds[2] === "moderate" && rows.wounds[3] === "severe" && rows.wounds[4] === "dead", label + ": TCCC wound statuses " + rows.wounds.join(","));
  check(rows.hostOverflow <= 0 && rows.docOverflow <= 0, label + ": no horizontal overflow (host " + rows.hostOverflow + ", doc " + rows.docOverflow + ")");
  check(rows.btnSizes.length >= 16 && rows.btnSizes.every(([w, h]) => w >= 44 && h >= 44), label + ": action buttons >= 44px " + JSON.stringify(rows.btnSizes.slice(0, 3)));
  check(rows.clsSummary === "2/2", label + ": CLS charges start 2/2");

  const btn = (id, action) => `document.querySelector('#rosterTestHost [data-soldier-id="${id}"] .mgrs-${action === "ifak" ? "ifak" : "cls"}-btn')`;
  const ids = info.ids;
  // IFAK
  const ifak0 = await evalJs(`(() => ({ healthy: ${btn(ids[0], "ifak")}.disabled, light: ${btn(ids[1], "ifak")}.disabled, dead: ${btn(ids[4], "ifak")}.disabled }))()`);
  check(ifak0.healthy === true && ifak0.light === false && ifak0.dead === true, label + ": IFAK disabled for uninjured/dead, enabled for wounded " + JSON.stringify(ifak0));
  await evalJs(`${btn(ids[0], "ifak")}.click(); ${btn(ids[1], "ifak")}.click()`);
  let calls = await evalJs("window.__T.calls");
  check(calls.length === 1 && calls[0][0] === "zsu_1sq" && calls[0][1] === ids[1] && calls[0][2] === "ifak", label + ": IFAK click calls onMedicalAction(unitId, soldierId, 'ifak') once " + JSON.stringify(calls));

  const ifakApplied = await evalJs(`(() => {
    const T = window.__T; const s = T.unit.soldiers[1];
    const res = T.SM.applyTcccTreatment({ medicOrSelf: s, patient: s, actionId: 'ifak', rng: T.RNG.createRng(5) });
    T.SM.refreshSoldierMedicalState(s);
    T.render();
    const row = document.querySelector('#rosterTestHost [data-soldier-id="${ids[1]}"]');
    return { ok: res.ok, disabled: row.querySelector('.mgrs-ifak-btn').disabled, aid: row.dataset.aid, aidText: row.textContent };
  })()`);
  check(ifakApplied.ok && ifakApplied.disabled === true, label + ": IFAK disabled after being used on that wound");
  check(ifakApplied.aid === "yes" && /IFAK/.test(ifakApplied.aidText), label + ": aidReceived shown after IFAK");

  // CLS: только при санинструкторе, заряды 2/2 → 1/2 → 0/2
  const cls0 = await evalJs(`(() => ({ healthy: ${btn(ids[0], "cls")}.disabled, mod: ${btn(ids[2], "cls")}.disabled, sev: ${btn(ids[3], "cls")}.disabled, dead: ${btn(ids[4], "cls")}.disabled, label: ${btn(ids[2], "cls")}.textContent.trim() }))()`);
  check(cls0.healthy && !cls0.mod && !cls0.sev && cls0.dead, label + ": CLS enabled only for living wounded " + JSON.stringify(cls0));
  check(/2\/2/.test(cls0.label), label + ": CLS button shows 2/2");
  await evalJs(`window.__T.calls = []; ${btn(ids[2], "cls")}.click()`);
  calls = await evalJs("window.__T.calls");
  check(calls.length === 1 && calls[0][1] === ids[2] && calls[0][2] === "cls", label + ": CLS click calls onMedicalAction(..., 'cls') " + JSON.stringify(calls));

  const step = (patientIdx) => `(() => {
    const T = window.__T; const p = T.unit.soldiers[${patientIdx}];
    const res = T.SM.applyTcccTreatment({ medicOrSelf: T.medic, patient: p, actionId: 'cls', rng: T.RNG.createRng(9 + ${patientIdx}) });
    T.render();
    const host = document.getElementById('rosterTestHost');
    return { ok: res.ok, summary: host.querySelector('.mgrs-cls-summary').dataset.clsCharges, btn: host.querySelector('[data-soldier-id="${ids[3]}"] .mgrs-cls-btn').disabled, treated: host.querySelector('[data-soldier-id="' + p.id + '"] .mgrs-cls-btn').disabled };
  })()`;
  const c1 = await evalJs(step(2));
  check(c1.ok && c1.summary === "1/2" && c1.treated === true, label + ": CLS 2/2 → 1/2, treated wound disables CLS " + JSON.stringify(c1));
  const c2 = await evalJs(step(3));
  check(c2.ok && c2.summary === "0/2", label + ": CLS 1/2 → 0/2 " + JSON.stringify(c2));
  const c3 = await evalJs(`(() => {
    const T = window.__T; const s = T.unit.soldiers[6];
    T.SM.inflictWound(s, { severity: 'light', location: 'arm' });
    T.render();
    const b = document.querySelector('#rosterTestHost [data-soldier-id="' + s.id + '"] .mgrs-cls-btn');
    T.calls = []; b.click();
    return { disabled: b.disabled, label: b.textContent.trim(), calls: T.calls.length };
  })()`);
  check(c3.disabled === true && /0\/2/.test(c3.label) && c3.calls === 0, label + ": CLS disabled at 0/2 " + JSON.stringify(c3));

  // Разведгруппа без медика в составе, но санинструктор есть во взводе (другом подразделении стороны)
  const recon = await evalJs(`(() => {
    const T = window.__T; T.renderRecon();
    const host = document.getElementById('rosterTestHost');
    const b = host.querySelector('[data-soldier-id="${info.reconIds[0]}"] .mgrs-cls-btn');
    return { summary: host.querySelector('.mgrs-cls-summary').dataset.clsCharges, disabled: b.disabled };
  })()`);
  check(recon.summary === "0/2", label + ": recon unit sees platoon medic bag " + JSON.stringify(recon));
  const noMedic = await evalJs(`(() => {
    const T = window.__T;
    const host = document.getElementById('rosterTestHost');
    T.R.renderUnitCardRoster(host, T.reconUnit, { units: [T.reconUnit] }, {});
    const b = host.querySelector('[data-soldier-id="${info.reconIds[0]}"] .mgrs-cls-btn');
    return { disabled: b.disabled, summary: host.querySelector('.mgrs-cls-summary').textContent };
  })()`);
  check(noMedic.disabled === true && /нет/.test(noMedic.summary), label + ": CLS unavailable without medic/санинструктор " + JSON.stringify(noMedic));

  // Радиальное меню
  const rad = await evalJs(`(() => { const T = window.__T; T.render(); T.radial = []; document.querySelector('#rosterTestHost [data-roster-radial]').click(); return T.radial; })()`);
  check(rad.length === 1 && rad[0] === "zsu_1sq", label + ": radial button calls onOpenRadial(unitId) " + JSON.stringify(rad));

  // Реальная карточка приложения: строки бойцов и кнопки
  const appCard = await evalJs(`(() => {
    const d = document.querySelector('[data-tt="details"]');
    return { rows: d.querySelectorAll('.mgrs-soldier-row').length, ifak: d.querySelectorAll('.mgrs-ifak-btn').length, imgs: d.querySelectorAll('img').length };
  })()`);
  check(appCard.rows >= 5 && appCard.imgs === 0, label + ": app details card rows " + JSON.stringify(appCard));

  // Журнал
  const log = await evalJs(`(() => {
    const T = window.__T;
    const box = document.createElement('div');
    T.R.renderBattleLog(box, [], T.state);
    const empty = box.querySelector('[data-log-empty]') ? box.textContent.trim() : null;
    T.R.renderBattleLog(box, [
      { time: '11:00', kind: 'система', text: 'Инициализация' },
      { time: '11:12', kind: 'combat', text: '1-е ЗСУ → 1-я РФ (320 м): 6 стрелков, 18 патр., попаданий: 2', turn: 2 },
      { time: '11:12', kind: 'shot', text: 'Выстрел: сержант Иванов (АК-74), 3 патр.' },
      { time: '11:12', kind: 'hit', text: 'Попадание: Петров (1-я РФ)' },
      { time: '11:12', kind: 'medical', text: 'Ранение: Петров — лёгкое (arm)', causes: ['попадание', 'осколок'] },
      { time: '11:12', kind: 'медицина', text: 'IFAK/TCCC (Петров): помощь оказана' },
      { time: '11:12', kind: 'медицина', text: 'CLS санинструктор: осталось 1/2' },
      { time: '11:24', kind: 'манёвр', text: 'Маршрут 420 м, усталость +6, топливо −3 л' },
      { time: '11:24', kind: 'x', text: '<script>bad()</' + 'script>' },
    ], T.state);
    const items = [...box.querySelectorAll('.tt-log-item')];
    return { empty, count: items.length, cats: items.map((i) => i.dataset.logCat), first: items[0].textContent, script: box.querySelectorAll('script').length, cause: box.querySelectorAll('.tt-log-cause').length, turnShown: items.some((i) => /ход 2/.test(i.textContent)) };
  })()`);
  check(Boolean(log.empty) && /пуст/.test(log.empty), label + ": battle log empty state");
  check(log.count === 9, label + ": battle log renders all entries");
  const cats = log.cats.slice().reverse();
  check(cats[1] === "shot" && cats[2] === "shot" && cats[3] === "hit", label + ": log shot/hit categories " + cats.join(","));
  check(cats[4] === "medical" && cats[5] === "medical" && cats[6] === "medical", label + ": log wound/IFAK/CLS category");
  check(cats[7] === "move", label + ": log movement/fatigue/fuel category");
  check(log.script === 0 && log.cause === 1 && log.turnShown, label + ": log escapes HTML, shows cause chain and turn");

  // Понятный статус приказов: счётчик в шапке и статус свёрнутой карточки
  const orders = await evalJs(`(() => {
    const app = window.__MGRS_APP__;
    const st = app.state;
    const zsu = st.units.filter((u) => u.side === 'zsu');
    for (const u of st.units) { u.tacticalAction = null; u.observationSector = null; delete u.route; delete u.fireTarget; }
    const sheet = document.querySelector('.tt-unit-sheet');
    if (sheet.classList.contains('expanded')) document.querySelector('[data-tt="more"]').click();
    const topbar = document.querySelector('.tt-topbar');
    const chip = () => topbar.querySelector('[data-tt="orders"]');
    const statusEl = document.querySelector('[data-tt="status"]');
    const clip = (el) => !el ? true : (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1);
    const snap = () => {
      app.renderAll();
      const c = chip();
      const cr = c ? c.getBoundingClientRect() : null;
      const tb = topbar.getBoundingClientRect();
      return {
        text: c ? c.textContent.trim() : null,
        all: c ? c.dataset.allOrdered : null,
        color: c ? getComputedStyle(c).color : null,
        inTopbar: Boolean(cr && cr.width > 0 && cr.left >= tb.left - 1 && cr.right <= tb.right + 1 && cr.top >= tb.top - 1 && cr.bottom <= tb.bottom + 1),
        chipClip: clip(c),
        topH: Math.round(tb.height),
        overflowX: document.documentElement.scrollWidth - innerWidth,
        topOverflow: topbar.scrollWidth - topbar.clientWidth,
      };
    };
    const card = (id) => {
      app.selectUnit(id);
      app.renderAll();
      const sr = statusEl.getBoundingClientRect();
      const sheetR = sheet.getBoundingClientRect();
      return {
        text: statusEl.textContent.trim(),
        visible: sr.width > 0 && sr.height > 0,
        clip: clip(statusEl),
        inside: sr.left >= sheetR.left - 1 && sr.right <= sheetR.right + 1,
        sheetOverflow: sheet.scrollWidth - sheet.clientWidth,
        overflowX: document.documentElement.scrollWidth - innerWidth,
        peek: getComputedStyle(document.querySelector('.tt-peek')).display !== 'none',
        expanded: sheet.classList.contains('expanded'),
        portraits: sheet.querySelectorAll('img, [class*="portrait"]').length,
      };
    };
    const steps = [snap()];
    zsu[0].route = [zsu[0].position, { lat: zsu[0].position.lat + 0.002, lon: zsu[0].position.lon }];
    steps.push(snap());
    app.setUnitTacticalAction(zsu[1].id, 'ambush');
    steps.push(snap());
    zsu[2].fireTarget = 'rf_1sq';
    steps.push(snap());
    const cards = {};
    cards.route = card(zsu[0].id);
    cards.ambush = card(zsu[1].id);
    cards.fire = card(zsu[2].id);
    app.setUnitTacticalAction(zsu[1].id, 'defend'); cards.defend = card(zsu[1].id);
    app.setUnitTacticalAction(zsu[1].id, 'attack_by_fire'); cards.abf = card(zsu[1].id);
    app.setUnitTacticalAction(zsu[1].id, 'recon'); cards.recon = card(zsu[1].id);
    app.setUnitTacticalAction(zsu[1].id, 'withdraw'); cards.withdraw = card(zsu[1].id);
    app.setUnitTacticalAction(zsu[1].id, null); zsu[1].observationSector = null; cards.none = card(zsu[1].id);
    delete zsu[2].fireTarget;
    app.setUnitObservationSector(zsu[2].id, { bearingDeg: 45 });
    const sectorStep = snap();
    for (const u of st.units) { u.tacticalAction = null; u.observationSector = null; delete u.route; delete u.fireTarget; }
    app.selectUnit(zsu[0].id);
    const reset = snap();
    return { steps, cards, sectorStep, reset, zsuCount: zsu.length };
  })()`);
  const prog = orders.steps.map((x) => x.text).join(" | ");
  check(orders.steps.map((x) => x.text).join("|") === "Приказы: 0/3|Приказы: 1/3|Приказы: 2/3|Приказы: 3/3", label + ": topbar orders counter progression: " + prog);
  check(orders.steps.slice(0, 3).every((x) => x.all === "0") && orders.steps[3].all === "1", label + ": 3/3 highlight flag " + orders.steps.map((x) => x.all).join(","));
  check(orders.steps[3].color !== orders.steps[0].color, label + ": 3/3 counter visually highlighted (" + orders.steps[0].color + " → " + orders.steps[3].color + ")");
  check(orders.sectorStep.text === "Приказы: 2/3", label + ": sector-only order counted in counter (route + sector): " + orders.sectorStep.text);
  check(orders.reset.text === "Приказы: 0/3", label + ": counter resets: " + orders.reset.text);
  const allSteps = orders.steps.concat([orders.sectorStep, orders.reset]);
  check(allSteps.every((x) => x.inTopbar && !x.chipClip), label + ": orders chip inside topbar and not clipped " + JSON.stringify(allSteps.map((x) => [x.text, x.inTopbar, x.chipClip])));
  check(allSteps.every((x) => x.topH <= 72 && x.overflowX <= 0 && x.topOverflow <= 0), label + ": topbar compact, no overflow " + JSON.stringify(allSteps.map((x) => [x.topH, x.overflowX, x.topOverflow])));
  const c = orders.cards;
  const want = { route: "Маршрут", ambush: "Засада", fire: "Огонь", defend: "Оборона", abf: "Атака огнём", recon: "Разведка", withdraw: "Отход", none: "Без приказа" };
  for (const [k, w] of Object.entries(want)) {
    check(c[k].text === w || c[k].text.startsWith(w + " · РАН. "), label + ": collapsed card status " + k + " → " + c[k].text + " (want " + w + ")");
  }
  const cv = Object.values(c);
  check(cv.every((x) => !/ГОТОВ/.test(x.text)), label + ": no dry «ГОТОВ» in collapsed card");
  check(cv.every((x) => x.visible && !x.clip && x.inside && x.sheetOverflow <= 0 && x.overflowX <= 0), label + ": card status not clipped, no overflow " + JSON.stringify(cv.map((x) => [x.text, x.clip, x.inside, x.sheetOverflow, x.overflowX])));
  check(cv.every((x) => x.peek && !x.expanded && x.portraits === 0), label + ": card stays collapsed (peek), no portraits");

  // Wave B+C: 5 Unit Entity scales + causal chain toggle + comms/morale badges + active Wave C buttons
  const waveBCCard = await evalJs(`(() => {
    const app = window.__MGRS_APP__;
    app.selectUnit('zsu_1sq');
    app.toggleSheetExpanded(true);
    const detailsRoot = document.querySelector('[data-tt="details"]');
    const scales = [...detailsRoot.querySelectorAll('[data-ue-scale]')].map((b) => b.dataset.ueScale);
    const btn = detailsRoot.querySelector('[data-ue-scale="controllability"]');
    const chain = detailsRoot.querySelector('[data-ue-chain="controllability"]');
    const beforeHidden = chain ? chain.hidden : null;
    if (btn) btn.click();
    const afterHidden = chain ? chain.hidden : null;
    const comms = detailsRoot.querySelector('[data-comms-status]')?.getAttribute('data-comms-status') || null;
    const morale = detailsRoot.querySelector('[data-morale-state]')?.getAttribute('data-morale-state') || null;
    const waveCEnabled = [...detailsRoot.querySelectorAll('[data-wave-c-action]')].every((b) => !b.disabled);
    const waveCCount = detailsRoot.querySelectorAll('[data-wave-c-action]').length;
    const overflowX = document.documentElement.scrollWidth - window.innerWidth;
    app.toggleSheetExpanded(false);
    return { scales, beforeHidden, afterHidden, comms, morale, waveCEnabled, waveCCount, overflowX };
  })()`);
  check(waveBCCard.scales.length === 5 && waveBCCard.beforeHidden === true && waveBCCard.afterHidden === false, label + ": 5 Unit Entity scales + causal chain toggle " + JSON.stringify(waveBCCard));
  check(Boolean(waveBCCard.comms) && Boolean(waveBCCard.morale) && waveBCCard.waveCEnabled && waveBCCard.waveCCount >= 5 && waveBCCard.overflowX <= 0, label + ": comms/morale + enabled Wave C buttons + 0 overflow " + JSON.stringify(waveBCCard));

  // Fortification cover UX: unit card row/badge appears at <= 10 m and disappears immediately when null (> 10 m)
  const fortUnitCard = await evalJs(`(() => {
    const { R, unit, state } = window.__T;
    const host = document.getElementById('rosterTestHost');

    unit.fortificationCover = { stage: 'standing_trench', label: 'Окоп', protectionPct: 58, distanceM: 3.4 };
    R.renderUnitCardRoster(host, unit, state, {});
    const rowTrench = host.querySelector('[data-fort-cover="active"]');
    const trenchText = rowTrench ? rowTrench.textContent : null;
    const trenchStage = rowTrench ? rowTrench.dataset.fortStage : null;
    const trenchPct = rowTrench ? rowTrench.dataset.fortProtection : null;
    const trenchDist = rowTrench ? rowTrench.dataset.fortDistance : null;

    unit.fortificationCover = { stage: 'overhead_cover', label: 'Блиндаж', protectionPct: 70, distanceM: 0 };
    R.renderUnitCardRoster(host, unit, state, {});
    const rowBunker = host.querySelector('[data-fort-cover="active"]');
    const bunkerText = rowBunker ? rowBunker.textContent : null;

    unit.fortificationCover = null;
    R.renderUnitCardRoster(host, unit, state, {});
    const rowNull = host.querySelector('[data-fort-cover]');

    return { trenchText, trenchStage, trenchPct, trenchDist, bunkerText, hasRowWhenNull: Boolean(rowNull) };
  })()`);
  check(
    Boolean(fortUnitCard.trenchText) &&
      fortUnitCard.trenchText.includes("Окоп") &&
      fortUnitCard.trenchText.includes("+58% защиты") &&
      fortUnitCard.trenchText.includes("3.4 м") &&
      fortUnitCard.trenchStage === "standing_trench" &&
      fortUnitCard.trenchPct === "58",
    label + ": fortification cover row renders trench type + % + distance " + JSON.stringify(fortUnitCard)
  );
  check(
    Boolean(fortUnitCard.bunkerText) &&
      fortUnitCard.bunkerText.includes("Блиндаж") &&
      fortUnitCard.bunkerText.includes("+70% защиты") &&
      fortUnitCard.bunkerText.includes("0 м"),
    label + ": fortification cover row renders bunker (0 m) " + JSON.stringify(fortUnitCard)
  );
  check(fortUnitCard.hasRowWhenNull === false, label + ": fortification cover row disappears immediately when fortificationCover is null");

  // Live HUD wiring: engineeringView + findFortificationCoverForPoint (<= 10 m -> active, > 10 m -> null) + previewPoint
  const fortLiveHud = await evalJs(`(() => {
    const app = window.__MGRS_APP__;
    const u = app.state.units.find((x) => x.id === 'zsu_1sq');
    const origPos = { ...u.position };
    const origForts = (app.state.engineering?.fortifications || []).slice();

    const fort = {
      id: 'fort_hud_test_1',
      unitId: u.id,
      side: 'zsu',
      stage: 'standing_trench',
      targetStage: 'standing_trench',
      progress: 100,
      active: false,
      position: { lat: origPos.lat, lon: origPos.lon },
      line: [
        { lat: origPos.lat, lon: origPos.lon - 0.0001 },
        { lat: origPos.lat, lon: origPos.lon + 0.0001 },
      ],
    };
    app.state.engineering.fortifications = [...origForts, fort];
    app.selectUnit(u.id);
    app.toggleSheetExpanded(true);
    app.renderAll();

    const nearCover = u.fortificationCover ? { stage: u.fortificationCover.stage, pct: u.fortificationCover.protectionPct, dist: u.fortificationCover.distanceM } : null;
    const nearRow = document.querySelector('[data-tt="details"] [data-fort-cover="active"]');
    const nearPeek = document.querySelector('[data-fort-cover-peek="active"]');
    const nearRowText = nearRow ? nearRow.textContent : null;
    const nearPeekText = nearPeek ? nearPeek.textContent : null;
    const nearOverflowX = document.documentElement.scrollWidth - window.innerWidth;
    const engViewCount = app.state.engineeringView?.fortifications?.length || 0;

    // Preview point on trench -> cleared on null
    app.setPreviewPoint({ lat: origPos.lat, lon: origPos.lon });
    const previewSet = Boolean(app.state.previewPoint);
    app.setPreviewPoint(null);
    const previewCleared = app.state.previewPoint === null;

    // Move unit > 10 m (~28 m north) -> cover disappears immediately
    u.position = { ...origPos, lat: origPos.lat + 0.00025 };
    app.renderAll();
    const farCover = u.fortificationCover;
    const farRow = document.querySelector('[data-tt="details"] [data-fort-cover]');
    const farPeek = document.querySelector('[data-fort-cover-peek]');

    // Restore state
    u.position = origPos;
    app.state.engineering.fortifications = origForts;
    app.toggleSheetExpanded(false);
    app.renderAll();

    return {
      engViewCount,
      nearCover,
      nearRowText,
      nearPeekText,
      nearOverflowX,
      previewSet,
      previewCleared,
      farCover,
      hasFarRow: Boolean(farRow),
      hasFarPeek: Boolean(farPeek),
    };
  })()`);
  check(
    fortLiveHud.engViewCount >= 1 &&
      fortLiveHud.nearCover?.stage === "standing_trench" &&
      fortLiveHud.nearCover?.pct === 58 &&
      fortLiveHud.nearCover?.dist <= 10 &&
      Boolean(fortLiveHud.nearRowText) &&
      fortLiveHud.nearRowText.includes("Окоп") &&
      fortLiveHud.nearRowText.includes("+58% защиты") &&
      Boolean(fortLiveHud.nearPeekText) &&
      fortLiveHud.nearPeekText.includes("+58%") &&
      fortLiveHud.nearOverflowX <= 0,
    label + ": live HUD fortification cover active at <= 10 m with 0 overflow " + JSON.stringify(fortLiveHud)
  );
  check(
    fortLiveHud.farCover === null && fortLiveHud.hasFarRow === false && fortLiveHud.hasFarPeek === false,
    label + ": live HUD fortification cover disappears immediately at > 10 m " + JSON.stringify(fortLiveHud)
  );
  check(fortLiveHud.previewSet && fortLiveHud.previewCleared, label + ": live HUD previewPoint sets and clears cleanly");

  const shot = null;
  void shot;

  // Блок 3B: NOCOMM / NOGNSS / последний доклад / трофейная рация / ROE·EMCON в живом HUD
  const b3 = await evalJs(`(() => {
    const app = window.__MGRS_APP__;
    const u = app.state.units.find((x) => x.id === 'zsu_1sq');
    const saved = { comms: u.comms ? { ...u.comms } : u.comms, nocomm: u.nocomm, nognss: u.nognss, knownState: u.knownState, buf: u.offlineIntelBuffer, cr: u.capturedRadio, roe: u.roe, emcon: u.emcon };
    const sheet = document.querySelector('.tt-unit-sheet');
    app.selectUnit(u.id);
    if (sheet.classList.contains('expanded')) app.toggleSheetExpanded(false);
    u.comms = { ...(u.comms || {}), nocomm: true, nocommReason: 'ew' };
    u.nognss = true;
    u.knownState = { lastReportTurn: 2 };
    u.offlineIntelBuffer = [{}, {}];
    u.capturedRadio = { status: 'active' };
    u.roe = 'weapons_hold';
    u.emcon = 'radio_silence';
    app.renderAll();
    const cardBadges = [...document.querySelectorAll('.tt-unit-sheet [data-link-badges="card"] [data-link-badge]')].map((e) => e.textContent.trim());
    const collapsedH = Math.round(sheet.getBoundingClientRect().height);
    const collapsedOverflow = document.documentElement.scrollWidth - innerWidth;
    const sheetOverflowCollapsed = sheet.scrollWidth - sheet.clientWidth;
    app.toggleSheetExpanded(true);
    app.renderAll();
    const d = document.querySelector('[data-tt="details"]');
    const inspBadges = [...d.querySelectorAll('[data-link-badge]')].map((e) => e.textContent.trim());
    const lastReport = d.querySelector('[data-last-report]')?.textContent.trim() || null;
    const radio1 = d.querySelector('[data-captured-radio]')?.textContent.trim() || null;
    const doctrine = d.querySelector('[data-doctrine-line]')?.textContent.trim() || null;
    const expandedH = Math.round(sheet.getBoundingClientRect().height);
    const sheetOverflowExpanded = sheet.scrollWidth - sheet.clientWidth;
    u.capturedRadio = { status: 'killed' };
    u.comms = { ...(u.comms || {}), nocommReason: 'terrain' };
    app.renderAll();
    const radio2 = d.querySelector('[data-captured-radio]')?.textContent.trim() || null;
    const terrainBadge = d.querySelector('[data-link-badge="nocomm"]')?.textContent.trim() || null;
    // restore
    if (saved.comms === undefined) delete u.comms; else u.comms = saved.comms;
    for (const [k, v] of [['nocomm', saved.nocomm], ['nognss', saved.nognss], ['knownState', saved.knownState], ['offlineIntelBuffer', saved.buf], ['capturedRadio', saved.cr], ['roe', saved.roe], ['emcon', saved.emcon]]) {
      if (v === undefined) delete u[k]; else u[k] = v;
    }
    app.toggleSheetExpanded(false);
    app.renderAll();
    const afterBadges = document.querySelectorAll('.tt-unit-sheet [data-link-badges="card"] [data-link-badge]').length;
    return { cardBadges, collapsedH, collapsedOverflow, sheetOverflowCollapsed, inspBadges, lastReport, radio1, doctrine, expandedH, sheetOverflowExpanded, radio2, terrainBadge, afterBadges };
  })()`);
  check(b3.cardBadges.includes('NOCOMM · РЭБ') && b3.cardBadges.includes('NOGNSS'), label + ": collapsed card NOCOMM/NOGNSS badges " + JSON.stringify(b3.cardBadges));
  check(b3.inspBadges.includes('NOCOMM · РЭБ') && b3.inspBadges.includes('NOGNSS'), label + ": inspector NOCOMM/NOGNSS badges " + JSON.stringify(b3.inspBadges));
  check(Boolean(b3.lastReport) && b3.lastReport.includes('Последний доклад: ход 2') && b3.lastReport.includes('В буфере: 2'), label + ": inspector last report + buffer " + b3.lastReport);
  check(b3.radio1 === 'Трофейная рация: активна' && b3.radio2 === 'Трофейная рация: отключена (kill-switch)', label + ": captured radio status " + JSON.stringify([b3.radio1, b3.radio2]));
  check(b3.terrainBadge === 'NOCOMM · рельеф', label + ": NOCOMM terrain reason " + b3.terrainBadge);
  check(b3.doctrine === 'ROE: запрет огня · EMCON: радиотишина', label + ": doctrine line " + b3.doctrine);
  check(b3.expandedH > b3.collapsedH && b3.collapsedOverflow <= 0 && b3.sheetOverflowCollapsed <= 0 && b3.sheetOverflowExpanded <= 0, label + ": badges keep 2-state card and no overflow " + JSON.stringify(b3));
  check(b3.afterBadges === 0, label + ": badges removed after restore (" + b3.afterBadges + ")");


}

try {
  await withChrome("390x844", 390, 844, browserSuite);
  await withChrome("1280x800", 1280, 800, browserSuite);
} catch (e) {
  failures.push(String(e && e.stack || e));
  console.log("  FAIL  " + (e && e.stack || e));
} finally {
  server.close();
}

console.log(`\n[mgrs_card_roster] ${passed}/${passed + failures.length} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
