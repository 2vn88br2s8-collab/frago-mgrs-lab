// Тесты Волны C2: штатная связь, ретрансляция, РЭБ и мораль на MGRS.
import { readFileSync } from "node:fs";
import { suite, test, assert, assertEqual, summarize } from "./harness.mjs";
import * as C from "../src/comms_ew.js";
// requirement change 2027-01-01: universal sandbox — explicit battle frame
import { setActiveAoGridFrame } from "../src/terrain_dem.js";
import * as M from "../src/morale.js";
import { offsetMeters, toUtm, distanceMeters } from "../src/mgrs.js";
import { createSoldier, inflictWound } from "../src/soldier_model.js";
import { createGameState, resolveTurn, serializeGameState } from "../src/turn_engine.js";
import { createRng } from "../src/rng.js";

const ANCHOR = "36UUB0129709498";
const at = (dx, dy) => offsetMeters(ANCHOR, dx, dy).mgrs;
const FILES = ["../data/comms_ew_radar_uav.json", "../src/comms_ew.js", "../src/morale.js", "./comms_morale.test.mjs"];
const src = (f) => readFileSync(new URL(f, import.meta.url), "utf8");

function hillBetween(dxMid, halfWidth = 300, height = 60) {
  const mid = toUtm(at(dxMid, 0)).eastingM;
  return { elevationAt: (e) => (Math.abs(e - mid) < halfWidth ? height : 0) };
}

function squad(id, side, pos, extra = {}) {
  const billets = ["squad_leader", "rifleman", "rifleman", "machine_gunner", "rifleman", "grenadier", "rifleman", "rifleman"];
  const soldiers = billets.map((b, i) => createSoldier({ side, id: id + "_" + i, billetId: b, seed: 11 + i, position: pos }));
  return { id, side, name: id, position: pos, soldiers, morale: 100, suppression: 0, ...extra };
}

const hq = () => ({ id: "zsu_hq", side: "zsu", isHq: true, name: "КП роты", position: at(0, 0) });

// ------------------------------------------------------------------ справочник
suite("Справочник связи/РЭБ");

test("справочник перенесён: радиостанции Motorola, Либідь, Harris, Starlink и станции РЭБ", () => {
  const cat = C.getCommsCatalog();
  const ids = cat.radios.map((r) => r.id);
  for (const id of ["motorola_dmr", "lybid_k2", "l3harris_falcon3", "starlink"]) assert(ids.includes(id), "нет " + id);
  assert(cat.ew.length >= 9, "станции РЭБ");
  assert(cat.uavs.length >= 8, "БпЛА");
  assertEqual(C.getRadioSpec("harris").jamResistance, 0.8);
  assertEqual(C.getRadioSpec("Либідь".toLowerCase()).id, "lybid_k2");
  assertEqual(C.getRadioSpec("starlink").terrainImmune, true);
});

test("переопределение справочника", () => {
  const cat = C.getCommsCatalog();
  cat.radios.find((r) => r.id === "motorola_dmr").rangeKm = 1;
  assertEqual(C.getRadioSpec("motorola", { catalog: cat }).rangeM, 1000);
  assertEqual(C.getRadioSpec("motorola").rangeM, 5000);
});

// ------------------------------------------------------------------ прямая связь
suite("Прямая связь: дистанция MGRS и радио-LOS");

test("позиции разных форматов дают одну метрическую дистанцию", () => {
  // requirement change 2027-01-01: universal sandbox — explicit battle frame
  setActiveAoGridFrame({ zone: 36, hemisphere: "N" });
  try {
  const p = at(3000, 0);
  const u = toUtm(p);
  const d0 = distanceMeters(ANCHOR, p);
  assert(Math.abs(d0 - 3000) < 5, "смещение 3000 м");
  assert(Math.abs(C.metricDistanceM(ANCHOR, { mgrs: p }) - d0) < 1e-6);
  assert(Math.abs(C.metricDistanceM({ position: ANCHOR }, { pos: p }) - d0) < 1e-6);
  assert(Math.abs(C.metricDistanceM({ easting: u.eastingM, northing: u.northingM, zone: u.zone }, ANCHOR) - d0) < 1e-6);
  assert(Math.abs(C.metricDistanceM({ x: u.eastingM, y: u.northingM }, { x: toUtm(ANCHOR).eastingM, y: toUtm(ANCHOR).northingM }) - d0) < 1e-6);
  } finally {
    setActiveAoGridFrame(null);
  }
});

test("качество прямой связи падает с метрической дистанцией: good → degraded → lost", () => {
  const h = hq();
  const s = (d) => C.evaluateDirectLink(h, { id: "u", side: "zsu", position: at(d, 0) }).status;
  assertEqual(s(2000), "good");
  assertEqual(s(7000), "degraded");
  assertEqual(s(13000), "lost");
});

test("открытая местность: VHF проходит; холм перекрывает VHF, Starlink устойчив к рельефу", () => {
  const h = hq();
  const u = { id: "u", side: "zsu", position: at(3000, 0) };
  const flat = { elevationAt: () => 0 };
  assertEqual(C.evaluateDirectLink(h, u, flat).status, "good");
  const hill = hillBetween(1500);
  const vhf = C.evaluateDirectLink(h, u, hill);
  assertEqual(vhf.los.blocked, true, "холм перекрывает радиотрассу");
  assertEqual(vhf.status, "lost");
  const sat = C.evaluateDirectLink(h, { ...u, radioId: "starlink" }, hill);
  assertEqual(sat.status, "good");
  assertEqual(sat.terrainImmune, true);
  const net = C.evaluateCommsNetwork([h, u], hill);
  assertEqual(net.units.u.status, "lost");
  const netSat = C.evaluateCommsNetwork([h, { ...u, radioId: "starlink" }], hill);
  assertEqual(netSat.units.u.status, "ok");
});

test("препятствие-круг (лес/застройка) на радиотрассе", () => {
  const h = hq();
  const u = { id: "u", side: "zsu", position: at(3000, 0) };
  const env = { obstacles: [{ position: at(1500, 0), radiusM: 200, heightM: 25, type: "forest" }] };
  assertEqual(C.evaluateDirectLink(h, u, env).los.blocked, true);
  const side = { obstacles: [{ position: at(1500, 1500), radiusM: 200, heightM: 25, type: "forest" }] };
  assertEqual(C.evaluateDirectLink(h, u, side).los.blocked, false);
});

// ------------------------------------------------------------------ ретрансляция
suite("Многохоповая ретрансляция");

test("промежуточное подразделение ретранслирует связь за пределы дальности", () => {
  const h = hq();
  const far = { id: "far", side: "zsu", position: at(9600, 0) };
  const noRelay = C.evaluateCommsNetwork([h, far], {});
  assertEqual(noRelay.units.far.status, "degraded");
  const mid = { id: "mid", side: "zsu", position: at(4800, 0) };
  const withRelay = C.evaluateCommsNetwork([h, far, mid], {});
  assertEqual(withRelay.units.far.status, "ok");
  assertEqual(withRelay.units.far.relayed, true);
  assertEqual(withRelay.units.far.hops, 2);
  assertEqual(JSON.stringify(withRelay.units.far.route), JSON.stringify(["zsu_hq", "mid", "far"]));
  assert(withRelay.logEntries.some((l) => l.category === "ретрансляция" && /ретрансляц/.test(l.text)), "журнал ретрансляции");
});

test("ретранслятор БпЛА на высоте обходит холм, закрывающий VHF", () => {
  const h = hq();
  const u = { id: "u", side: "zsu", position: at(3000, 0) };
  const hill = hillBetween(1500);
  assertEqual(C.evaluateCommsNetwork([h, u], hill).units.u.status, "lost");
  const uav = { id: "uav_relay", side: "zsu", position: at(1500, 800), isUavRelay: true, altitudeM: 400 };
  const net = C.evaluateCommsNetwork([h, u, uav], hill);
  assertEqual(net.units.u.status, "ok");
  assertEqual(JSON.stringify(net.units.u.route), JSON.stringify(["zsu_hq", "uav_relay", "u"]));
  assertEqual(net.units.u.directStatus, "lost");
});

test("чужая сторона не ретранслирует; КП из state.hq", () => {
  const state = createGameState({ seed: 5, units: [{ id: "a", side: "zsu", position: at(13000, 0) }, { id: "r", side: "rf", position: at(6500, 0) }], hq: [{ id: "hq1", side: "zsu", position: at(0, 0) }] });
  const net = C.evaluateStateComms(state, {});
  assertEqual(net.units.a.status, "lost");
  C.applyCommsToState(state, net);
  assertEqual(state.units.find((u) => u.id === "a").comms.status, "lost");
  assertEqual(state.units.find((u) => u.id === "a").comms.linked, false);
});

// ------------------------------------------------------------------ РЭБ
suite("РЭБ");

test("мощная станция РЭБ срывает Motorola, Harris с ППРЧ держится лучше", () => {
  const h = hq();
  const jam = { id: "ew1", side: "rf", typeId: "rb301b_borisoglebsk2", position: at(3000, 200) };
  const moto = C.evaluateDirectLink(h, { id: "u", side: "zsu", position: at(3000, 0), radioId: "motorola" }, { jammers: [jam] });
  const harris = C.evaluateDirectLink(h, { id: "u", side: "zsu", position: at(3000, 0), radioId: "harris" }, { jammers: [jam] });
  assertEqual(moto.status, "lost");
  assert(harris.status !== "lost", "Harris устойчив: " + harris.status);
  assert(harris.quality > moto.quality);
  assert(moto.jamming.effectiveLevel > harris.jamming.effectiveLevel);
});

test("слабая переносная РЭБ снижает качество; своя РЭБ не мешает; выключенная не действует", () => {
  const h = hq();
  const u = { id: "u", side: "zsu", position: at(3000, 0) };
  const base = C.evaluateDirectLink(h, u, {}).quality;
  const weak = C.evaluateDirectLink(h, u, { jammers: [{ id: "l", side: "rf", typeId: "rp377_lesochek", position: at(3000, 100) }] });
  assert(weak.quality < base, "помеха снижает качество");
  const own = C.evaluateDirectLink(h, u, { jammers: [{ id: "o", side: "zsu", typeId: "rb301b_borisoglebsk2", position: at(3000, 100) }] });
  assertEqual(own.quality, base);
  const off = C.evaluateDirectLink(h, u, { jammers: [{ id: "x", side: "rf", typeId: "rb301b_borisoglebsk2", position: at(3000, 100), active: false }] });
  assertEqual(off.quality, base);
  const farJam = C.evaluateDirectLink(h, u, { jammers: [{ id: "f", side: "rf", radiusM: 500, powerW: 1000, position: at(3000, 5000) }] });
  assertEqual(farJam.quality, base);
});

test("сеть: подавление РЭБ фиксируется и пишется в журнал", () => {
  const h = hq();
  const u = { id: "u", side: "zsu", name: "1-е отделение", position: at(3000, 0) };
  const net = C.evaluateCommsNetwork([h, u], { jammers: [{ id: "ew", side: "rf", typeId: "rb301b_borisoglebsk2", position: at(3000, 200) }] });
  assertEqual(net.units.u.status, "lost");
  assertEqual(net.units.u.jammed, true);
  assert(net.logEntries.some((l) => l.category === "РЭБ"), "журнал РЭБ");
});

// ------------------------------------------------------------------ приказы и донесения
suite("Блокировка приказов и Actual vs Known");

test("canReceiveNewOrder: lost → запрет, ok/degraded → разрешено", () => {
  const u = { id: "u", name: "2-е отделение" };
  const lost = C.canReceiveNewOrder(u, { units: { u: { status: "lost" } } });
  assertEqual(lost.allowed, false);
  assert(typeof lost.reason === "string" && lost.reason.length > 0);
  assertEqual(C.canReceiveNewOrder(u, { units: { u: { status: "ok" } } }).allowed, true);
  assertEqual(C.canReceiveNewOrder(u, { units: { u: { status: "degraded" } } }).allowed, true);
  assertEqual(C.canReceiveNewOrder(u, { units: { u: { status: "linked" } } }).allowed, true);
  assertEqual(C.canReceiveNewOrder({ id: "u", comms: { status: "lost" } }, null).allowed, false);
  assertEqual(C.canReceiveNewOrder(u, "lost").allowed, false);
  assert(/SOP|приказ/.test(lost.reason));
});

test("issueOrderWithCommsCheck отклоняет приказ при потере связи и пишет журнал", () => {
  const state = { turn: 3, log: [], units: [{ id: "u", side: "zsu", order: { tacticalAction: "defend" } }] };
  let applied = 0;
  const r = C.issueOrderWithCommsCheck(state, "u", { tacticalAction: "assault" }, { units: { u: { status: "lost" } } }, () => { applied++; });
  assertEqual(r.ok, false);
  assertEqual(applied, 0);
  assertEqual(state.units[0].order.tacticalAction, "defend");
  assert(state.log.some((l) => /отклонён/.test(l.text)));
  const ok = C.issueOrderWithCommsCheck(state, "u", { tacticalAction: "assault" }, { units: { u: { status: "degraded" } } }, () => { applied++; });
  assertEqual(ok.ok, true);
  assertEqual(ok.delayed, true);
  assertEqual(applied, 1);
});

test("задержка донесений: ok — сразу, degraded — через ход, lost — до восстановления связи", () => {
  assertEqual(C.getReportDelayTurns("ok"), 0);
  assertEqual(C.getReportDelayTurns("linked"), 0);
  assertEqual(C.getReportDelayTurns("degraded"), 1);
  assertEqual(C.getReportDelayTurns("lost"), null);
  const q = C.createReportQueue();
  const a = { id: "a", side: "zsu", position: at(0, 0), morale: 90 };
  const b = { id: "b", side: "zsu", position: at(100, 0), morale: 80 };
  const c = { id: "c", side: "zsu", position: at(200, 0), morale: 70 };
  C.enqueueReport(q, a, { units: { a: { status: "ok" } } }, 1);
  C.enqueueReport(q, b, { units: { b: { status: "degraded" } } }, 1);
  C.enqueueReport(q, c, { units: { c: { status: "lost" } } }, 1);
  let d = C.deliverDueReports(q, 1, null);
  assertEqual(d.map((x) => x.unitId).join(","), "a");
  d = C.deliverDueReports(q, 2, { units: { c: { status: "lost" } } });
  assertEqual(d.map((x) => x.unitId).join(","), "b");
  let snap = C.buildKnownStateSnapshot(q, { turn: 3, units: [a, b, c] }, 3);
  assertEqual(snap.units.find((x) => x.unitId === "c").known, null);
  assertEqual(snap.units.find((x) => x.unitId === "b").knownAsOfTurn, 1);
  assertEqual(snap.units.find((x) => x.unitId === "b").staleTurns, 2);
  d = C.deliverDueReports(q, 4, { units: { c: { status: "ok" } } });
  assertEqual(d.map((x) => x.unitId).join(","), "c");
  assertEqual(d[0].ageTurns, 3);
  snap = C.buildKnownStateSnapshot(q, { turn: 4, units: [c] }, 4);
  assertEqual(snap.units[0].known.morale, 70);
  JSON.parse(JSON.stringify(q));
});

// ------------------------------------------------------------------ мораль
suite("Мораль");

test("индивидуальные ранения TCCC снижают мораль: light < moderate < severe < kia", () => {
  const drop = (lvl) => {
    const u = squad("s_" + lvl, "zsu", at(0, 0));
    const st = { units: [u], turn: 1, log: [] };
    M.updateUnitMorale(u, st);
    if (lvl === "kia") u.soldiers[2].alive = false;
    else inflictWound(u.soldiers[2], { severity: lvl });
    return 100 - M.updateUnitMorale(u, st).moraleAfter + 0; // относительно
  };
  const l = drop("light"); const m = drop("moderate"); const s = drop("severe"); const k = drop("kia");
  assert(l > 0, "лёгкое ранение снижает мораль");
  assert(l < m && m < s && s < k, [l, m, s, k].join(","));
});

test("гибель командира отделения — резкий удар по морали и запись в журнале", () => {
  const mk = (killCommander) => {
    const u = squad(killCommander ? "cmd" : "rif", "zsu", at(0, 0));
    const st = { units: [u], turn: 1, log: [] };
    M.updateUnitMorale(u, st);
    u.soldiers[killCommander ? 0 : 1].alive = false;
    return M.updateUnitMorale(u, st);
  };
  const cmd = mk(true);
  const rif = mk(false);
  assert(cmd.moraleAfter < rif.moraleAfter - 15, cmd.moraleAfter + " vs " + rif.moraleAfter);
  assert(cmd.logEntries.some((l) => /командир погиб/.test(l.text)));
});

test("подавление, огонь артиллерии, усталость и потеря связи снижают мораль", () => {
  const run = (mut) => {
    const u = squad("x", "zsu", at(0, 0));
    const st = { units: [u], turn: 1, log: [] };
    M.updateUnitMorale(u, st);
    mut(u);
    return M.updateUnitMorale(u, st).moraleAfter;
  };
  const calm = run(() => {});
  assert(run((u) => { u.underFireThisTurn = true; u.suppression = 50; }) < calm);
  assert(run((u) => { u.underArtilleryThisTurn = true; }) < calm);
  assert(run((u) => { for (const s of u.soldiers) s.statuses.fatigue = 80; }) < calm);
  const lost = run((u) => { u.comms = { status: "lost" }; });
  const degr = run((u) => { u.comms = { status: "degraded" }; });
  assert(lost < degr && degr < calm, [lost, degr, calm].join(","));
});

test("близость союзников (метры MGRS) и укрытие dug_in смягчают шок", () => {
  const shock = (opts) => {
    const u = squad("t", "zsu", at(0, 0));
    const units = [u];
    if (opts.friend) units.push(squad("f", "zsu", at(opts.friend, 0)));
    if (opts.dug) for (const s of u.soldiers) s.posture = "dug_in";
    const st = { units, turn: 1, log: [] };
    M.updateUnitMorale(u, st);
    u.soldiers[0].alive = false;
    u.soldiers[2].alive = false;
    return M.updateUnitMorale(u, st).moraleAfter;
  };
  const alone = shock({});
  assert(shock({ friend: 150 }) > alone, "союзник рядом");
  assertEqual(shock({ friend: 900 }), alone, "союзник далеко не помогает");
  assert(shock({ dug: true }) > alone, "окоп смягчает");
});

test("переходы steady → shaken → pinned → routed и восстановление вне огня", () => {
  const u = squad("tr", "zsu", at(0, 0));
  const st = { units: [u], turn: 1, log: [] };
  M.updateUnitMorale(u, st);
  assertEqual(u.moraleState, "steady");
  u.morale = 60;
  M.updateUnitMorale(u, st);
  assertEqual(u.moraleState, "shaken");
  u.underFireThisTurn = true;
  u.suppression = 70;
  M.updateUnitMorale(u, st);
  assertEqual(u.moraleState, "pinned");
  u.morale = 15;
  const r = M.updateUnitMorale(u, st);
  assertEqual(u.moraleState, "routed");
  assert(r.logEntries.some((l) => /отходит в панике/.test(l.text)));
  assertEqual(M.getMoraleCombatModifiers(u).breakContact, true);
  // гистерезис: мораль 30 ещё не выводит из паники
  u.morale = 30;
  M.updateUnitMorale(u, st);
  assertEqual(u.moraleState, "routed");
  // вне огня — восстановление
  u.underFireThisTurn = false;
  const friend = squad("fr", "zsu", at(100, 0));
  st.units.push(friend);
  st.hq = [{ id: "h", side: "zsu", position: at(200, 0) }];
  let recovered = false;
  for (let i = 0; i < 12; i++) {
    u.underFireThisTurn = false;
    const rr = M.updateUnitMorale(u, st);
    if (rr.logEntries.some((l) => /восстановил боевой дух/.test(l.text))) recovered = true;
  }
  assertEqual(u.moraleState, "steady");
  assert(recovered, "журнал восстановления");
  assertEqual(u.moraleStateLegacy, "steady");
});

test("модификаторы боеспособности по состояниям", () => {
  const s = M.getMoraleCombatModifiers("steady");
  const sh = M.getMoraleCombatModifiers("shaken");
  const p = M.getMoraleCombatModifiers("pinned");
  const r = M.getMoraleCombatModifiers("routed");
  assert(s.fireAccuracy > sh.fireAccuracy && sh.fireAccuracy > p.fireAccuracy && p.fireAccuracy > r.fireAccuracy);
  assert(p.movement < sh.movement);
  assertEqual(r.orderCompliance, 0);
  assertEqual(M.getMoraleCombatModifiers("suppressed").state, "pinned");
  assertEqual(M.getMoraleCombatModifiers({ morale: 10 }).state, "routed");
});

// ------------------------------------------------------------------ интеграция
suite("Интеграция с turn_engine");

test("moraleHook подключается к resolveTurn и учитывает потери хода", () => {
  const state = createGameState({ seed: 42 });
  const before = state.units.map((u) => u.morale);
  let calls = 0;
  const hook = M.createMoraleHook();
  const wrapped = (s, ctx) => { calls++; assert(typeof ctx.turn === "number"); return hook(s, ctx); };
  for (let t = 0; t < 4; t++) resolveTurn(state, { moraleHook: wrapped });
  assertEqual(calls, 4);
  for (const u of state.units) {
    assert(M.MORALE_STATES.includes(u.moraleState), "состояние " + u.moraleState);
    assert(typeof u.morale === "number" && u.morale >= 0 && u.morale <= 100);
  }
  void before;
  const json = JSON.stringify(serializeGameState(state));
  assert(json.length > 100);
  assert(state.log.some((l) => l.category === "мораль"));
});

test("moraleHook: гибель командира в ходе боя отражается на морали", () => {
  const a = createGameState({ seed: 7 });
  const b = createGameState({ seed: 7 });
  const ua = a.units.find((u) => u.side === "zsu");
  const ub = b.units.find((u) => u.id === ua.id);
  const cmd = ub.soldiers.find((s) => M.isCommander(s));
  assert(cmd, "есть командир");
  cmd.alive = false;
  resolveTurn(a, { moraleHook: M.moraleHook });
  resolveTurn(b, { moraleHook: M.moraleHook });
  assert(ub.morale < ua.morale, ub.morale + " < " + ua.morale);
});

test("связь + мораль: потеря связи учитывается моралью", () => {
  const state = createGameState({ seed: 3, units: [
    squad("z1", "zsu", at(0, 0)),
    squad("z2", "zsu", at(14000, 0)),
  ], hq: [{ id: "hq", side: "zsu", position: at(-500, 0) }] });
  const net = C.evaluateStateComms(state, {});
  C.applyCommsToState(state, net);
  assertEqual(state.units.find((u) => u.id === "z1").comms.status, "ok");
  assertEqual(state.units.find((u) => u.id === "z2").comms.status, "lost");
  assertEqual(C.canReceiveNewOrder(state.units.find((u) => u.id === "z2"), state.commsNetwork).allowed, false);
  resolveTurn(state, { moraleHook: M.moraleHook });
  const z2 = state.units.find((u) => u.id === "z2");
  assert(["lost"].includes(z2.moraleFactors.comms) || z2.comms.status !== "lost", "фактор связи");
});

// ------------------------------------------------------------------ погодное ослабление связи
suite("Погодное ослабление связи по диапазонам");

const W = (radio, w) => C.computeWeatherCommsAttenuation(radio, w);

test("погода не задана / неизвестна → clear без ослабления; русские и английские алиасы", () => {
  for (const w of [undefined, null, "", "нечто", { condition: "???" }]) {
    const a = W("motorola", w);
    assertEqual(a.weatherKey, "clear");
    assertEqual(a.rangeMultiplier, 1);
    assertEqual(a.qualityPenalty, 0);
    assertEqual(a.attenuationDb, 0);
    assertEqual(a.factor, 1);
  }
  const alias = {
    "ясно": "clear", clear: "clear", "пасмурно": "overcast", "облачно": "overcast", "туман": "fog", fog: "fog",
    "густой туман": "dense_fog", "плотный туман": "dense_fog", "дождь": "rain", rain: "rain", "ливень": "heavy_rain",
    "сильный дождь": "heavy_rain", "гроза": "thunderstorm", storm: "thunderstorm", thunderstorm: "thunderstorm",
    "шторм": "thunderstorm", "буря": "thunderstorm", "снег": "snow", "снегопад": "snow", "сильный снегопад": "heavy_snow",
    "мокрый снег": "heavy_snow", "мокрый снегопад": "heavy_snow", "метель": "heavy_snow",
  };
  for (const [k, v] of Object.entries(alias)) assertEqual(C.normalizeCommsWeather(k), v, "алиас " + k);
  assertEqual(C.normalizeCommsWeather({ condition: "ливень" }), "heavy_rain");
  assertEqual(C.normalizeCommsWeather({ weather: "густой туман" }), "dense_fog");
  assertEqual(C.normalizeCommsWeather({ type: "storm" }), "thunderstorm");
  assertEqual(C.normalizeCommsWeather({ precipitation: "мокрый снег" }), "heavy_snow");
  assertEqual(C.normalizeCommsWeather({ condition: "rain", thunderstorm: true }), "thunderstorm");
});

test("диапазон станции определяется по профилю, id и описанию { band, freqMHz }", () => {
  assertEqual(C.resolveRadioBand("starlink"), "satcom");
  assertEqual(C.resolveRadioBand(C.getRadioSpec("starlink")), "satcom");
  assertEqual(C.resolveRadioBand({ freqMHz: 14500 }), "satcom");
  assertEqual(C.resolveRadioBand({ band: "Ku" }), "satcom");
  assertEqual(C.resolveRadioBand({ band: "hf" }), "hf");
  assertEqual(C.resolveRadioBand({ freqMHz: 7.1 }), "hf");
  assertEqual(C.resolveRadioBand("КВ"), "hf");
  assertEqual(C.resolveRadioBand("harris"), "vhf");
  assertEqual(C.resolveRadioBand({ band: "UHF" }), "uhf");
  assertEqual(C.resolveRadioBand("motorola"), "vhf_uhf");
  assertEqual(C.resolveRadioBand("arahis_rf"), "vhf");
  assertEqual(C.resolveRadioBand("tyt_dmr_rf"), "vhf_uhf");
  assertEqual(C.resolveRadioBand("tyt"), "vhf_uhf");
  assertEqual(C.resolveRadioBand("Арахис".toLowerCase()), "vhf");
});

test("сравнение VHF/UHF vs HF vs SATCOM: ясно, густой туман, ливень, снег, сильный снегопад, гроза", () => {
  const vhf = "harris", uhf = { band: "uhf" }, vuhf = "motorola", hf = { band: "hf" }, sat = "starlink";
  for (const r of [vhf, uhf, vuhf, hf, sat]) {
    assertEqual(W(r, "ясно").factor, 1, "ясно без ослабления");
    assertEqual(W(r, "clear").attenuationDb, 0);
  }
  // SATCOM: дождевое ослабление в ливень / сильный (мокрый) снегопад / грозу намного сильнее, чем у КВ и чем у SATCOM в ясную погоду/туман
  for (const w of ["heavy_rain", "heavy_snow", "thunderstorm", "ливень", "гроза"]) {
    const s = W(sat, w);
    assert(s.attenuationDb > W(hf, w).attenuationDb + 5, "SATCOM rain fade " + w);
    assert(s.factor < W(hf, w).factor, "SATCOM хуже КВ " + w);
    assert(s.attenuationDb > W(sat, "fog").attenuationDb + 5 && s.attenuationDb > W(sat, "ясно").attenuationDb + 5, "SATCOM vs туман/ясно " + w);
    assert(s.factor < W(vhf, w).factor, "SATCOM хуже УКВ " + w);
  }
  assert(W(sat, "rain").attenuationDb > W(sat, "dense_fog").attenuationDb, "SATCOM: дождь хуже тумана");
  assert(W(sat, "dense_fog").factor > 0.85, "SATCOM почти не страдает в тумане");
  // КВ: устойчив к ливню, густому туману, снегу; резкий всплеск помех в грозу
  for (const w of ["heavy_rain", "dense_fog", "snow", "heavy_snow", "rain", "fog"]) {
    assert(W(hf, w).factor > 0.9, "КВ устойчив: " + w);
    assert(W(hf, w).factor > W(vuhf, w).factor, "КВ лучше УКВ/ДЦВ: " + w);
  }
  assert(W(hf, "thunderstorm").noiseFactor > W(hf, "heavy_rain").noiseFactor + 0.4, "КВ: разрядные помехи в грозу");
  assert(W(hf, "thunderstorm").factor < 0.35, "КВ: резкая деградация в грозу");
  assert(W(hf, "гроза").factor < W(vhf, "гроза").factor, "КВ в грозу хуже УКВ");
  assert(/разрядн/.test(W(hf, "thunderstorm").summaryRu));
  // УКВ/ДЦВ: умеренная деградация в дождь / густой туман / снег, заметное падение в грозу
  for (const r of [vhf, uhf, vuhf]) {
    for (const w of ["rain", "dense_fog", "snow", "heavy_snow"]) {
      const a = W(r, w);
      assert(a.factor < 0.9 && a.factor > 0.55, "УКВ/ДЦВ умеренно: " + w + " " + a.factor);
    }
    assert(W(r, "thunderstorm").factor < W(r, "rain").factor - 0.2, "гроза заметно хуже дождя");
    assert(W(r, "thunderstorm").noiseFactor > W(r, "rain").noiseFactor, "атмосферные помехи в грозу");
    assert(W(r, "heavy_rain").factor < W(r, "rain").factor, "ливень хуже дождя");
  }
  assert(W(uhf, "heavy_rain").factor < W(vhf, "heavy_rain").factor, "ДЦВ чувствительнее к ливню, чем УКВ");
  assert(W(uhf, "dense_fog").factor < W(vhf, "dense_fog").factor, "ДЦВ чувствительнее к туману, чем УКВ");
  for (const r of [vhf, hf, sat]) {
    const a = W(r, "ливень");
    assert(/[а-яіїє]/i.test(a.summaryRu) && /[а-яіїє]/i.test(a.weatherLabel), "русское описание");
    assertEqual(JSON.stringify(JSON.parse(JSON.stringify(a))), JSON.stringify(a));
  }
});

test("evaluateDirectLink: weatherAttenuation/weatherLabel, обратная совместимость без weather", () => {
  const h = hq();
  const u = { id: "u", side: "zsu", position: at(3000, 0) };
  const base = C.evaluateDirectLink(h, u, {});
  const clear = C.evaluateDirectLink(h, u, {}, { weather: "clear" });
  const clearRu = C.evaluateDirectLink(h, u, { weather: "ясно" });
  assertEqual(base.weatherLabel, "ясно");
  assertEqual(base.weatherAttenuation.factor, 1);
  const strip = (l) => JSON.stringify({ ...l, weatherKey: 0, weatherLabel: 0, weatherAttenuation: 0 });
  assertEqual(strip(base), strip(clear));
  assertEqual(base.quality, clearRu.quality);
  assertEqual(base.status, "good");
  const hr = C.evaluateDirectLink(h, u, {}, { weather: "ливень" });
  assertEqual(hr.weatherLabel, "ливень");
  assertEqual(hr.weatherKey, "heavy_rain");
  assert(hr.weatherAttenuation.rangeMultiplier < 1);
  assert(hr.effectiveRangeM < hr.rangeM, "эффективная дальность снижена");
  assertEqual(hr.rangeM, base.rangeM, "номинальная дальность не меняется");
  assert(hr.quality < base.quality, "ливень снижает качество");
  assert(hr.reasons.some((x) => /ливень/.test(x)), "причина с погодой");
});

test("ливень/гроза рвут маргинальную линию: quality lost, задержка донесений, блокировка приказа, русский журнал", () => {
  const h = hq();
  const u = { id: "u", side: "zsu", name: "1-е отделение", position: at(7000, 0) };
  const clear = C.evaluateCommsNetwork([h, u], {});
  assertEqual(clear.units.u.status, "degraded");
  assertEqual(clear.weatherLabel, "ясно");
  assertEqual(clear.units.u.weatherLabel, "ясно");
  assertEqual(clear.units.u.weatherAttenuation.factor, 1);
  assertEqual(C.issueOrderWithCommsCheck({ turn: 1, units: [u] }, "u", { tacticalAction: "move" }, clear).allowed, true);
  for (const w of ["heavy_rain", "thunderstorm", "ливень", "гроза"]) {
    const direct = C.evaluateDirectLink(h, u, {}, { weather: w });
    assertEqual(direct.status, "lost", "прямая линия " + w);
    const net = C.evaluateCommsNetwork([h, u], {}, { weather: w });
    assertEqual(net.units.u.status, "lost", "сеть " + w);
    assert(typeof net.units.u.weatherLabel === "string" && net.units.u.weatherLabel !== "ясно");
    assertEqual(net.weatherLabel, net.units.u.weatherLabel);
    assert(net.units.u.weatherAttenuation.qualityPenalty > 0);
    assertEqual(net.units.u.reportDelayTurns, null, "донесение ждёт восстановления связи");
    assertEqual(C.canReceiveNewOrder(u, net).allowed, false);
    const chk = C.canReceiveNewOrder(u, net);
    void chk;
    const state = { turn: 4, log: [], units: [{ ...u, order: { tacticalAction: "defend" } }] };
    let applied = 0;
    const res = C.issueOrderWithCommsCheck(state, "u", { tacticalAction: "assault" }, net, () => { applied++; });
    assertEqual(res.allowed, false, "приказ заблокирован " + w);
    assertEqual(applied, 0);
    assertEqual(state.units[0].order.tacticalAction, "defend");
    assertEqual(res.weatherLabel, net.units.u.weatherLabel);
    assert(res.weatherAttenuation && res.weatherAttenuation.qualityPenalty > 0);
    assert(/погода «/.test(res.reason), res.reason);
    assert(net.logEntries.some((l) => l.category === "погода" && /погода «/.test(l.text) && /связ/.test(l.text)), "журнал погоды " + w);
    assert(state.log.some((l) => /погода «/.test(l.text)), "журнал отказа приказа упоминает погоду");
    for (const l of net.logEntries) assert(/[а-яіїє]/i.test(l.text));
  }
  // погода из env и из state (evaluateStateComms)
  assertEqual(C.evaluateCommsNetwork([h, u], { weather: "гроза" }).units.u.status, "lost");
  assertEqual(C.evaluateStateComms({ units: [u], hq: [h], weather: "ливень" }, {}).units.u.status, "lost");
  assertEqual(C.evaluateStateComms({ units: [u], hq: [h] }, {}).units.u.status, "degraded");
  // SATCOM: ливень рвёт спутниковую линию, КВ-подобная устойчивость не проверяется здесь
  const sat = { id: "s", side: "zsu", name: "КСП", position: at(4000, 0), radioId: "starlink" };
  const hs = { ...h, radioId: "starlink" };
  assertEqual(C.evaluateCommsNetwork([hs, sat], {}).units.s.status, "ok");
  const satRain = C.evaluateCommsNetwork([hs, sat], { weather: "heavy_rain" });
  assertEqual(satRain.units.s.status, "lost");
  assertEqual(satRain.units.s.weatherAttenuation.band, "satcom");
});

test("неустойчивая связь в непогоду: приказ проходит с задержкой, журнал отмечает погоду", () => {
  const h = hq();
  const u = { id: "u", side: "zsu", name: "2-е отделение", position: at(4000, 0) };
  assertEqual(C.evaluateCommsNetwork([h, u], {}).units.u.status, "ok");
  const net = C.evaluateCommsNetwork([h, u], { weather: "ливень" });
  assertEqual(net.units.u.status, "degraded");
  assertEqual(net.units.u.reportDelayTurns, 1);
  assertEqual(net.units.u.weatherAffected, true);
  const res = C.issueOrderWithCommsCheck({ turn: 2, log: [], units: [u] }, "u", { tacticalAction: "move" }, net);
  assertEqual(res.allowed, true);
  assertEqual(res.delayed, true);
  assertEqual(res.weatherLabel, "ливень");
  assert(res.logEntries.some((l) => /погода «ливень»/.test(l.text)));
  const ok = C.issueOrderWithCommsCheck({ turn: 2, log: [], units: [u] }, "u", { tacticalAction: "move" }, C.evaluateCommsNetwork([h, u], {}));
  assertEqual(ok.weatherLabel, "ясно");
  assertEqual(ok.logEntries.length, 0);
});

// ------------------------------------------------------------------ радиостанции РФ
suite("Штатные радиостанции РФ: «Арахис» и TYT DMR");

test("справочник: arahis_rf и tyt_dmr_rf с параметрами стойкости", () => {
  const cat = C.getCommsCatalog();
  const ar = cat.radios.find((r) => r.id === "arahis_rf");
  const ty = cat.radios.find((r) => r.id === "tyt_dmr_rf");
  assert(ar && ty, "обе станции в справочнике");
  assertEqual(ar.side, "rf");
  assertEqual(ty.side, "rf");
  assert(/Арахис/.test(ar.name) && /TYT/.test(ty.name));
  assert(ar.rangeKm > ty.rangeKm && ar.maxRangeKm > ty.maxRangeKm, "Арахис дальнобойнее");
  assert(ar.jamResistance > ty.jamResistance, "Арахис устойчивее к РЭБ");
  assert(ar.cryptoResistance > ty.cryptoResistance, "Арахис криптостойчее");
  assertEqual(ar.remoteKillSwitch, true);
  assertEqual(ty.remoteKillSwitch, false);
  assert(ty.sigintVulnerability > ar.sigintVulnerability, "TYT легче перехватывается РТР");
});

test("штатная станция РФ: линейное отделение → tyt_dmr_rf, КП/старший командир → arahis_rf, никогда motorola_dmr", () => {
  const rf = [
    { side: "rf" }, { side: "rf", echelon: "squad", name: "1-е отделение" }, { side: "russia", kind: "infantry" },
    { side: "rf", kind: "btr", type: "armor" }, { side: "rf", echelon: "platoon", name: "1-й взвод" },
  ];
  for (const u of rf) assertEqual(C.resolveUnitRadio(u).id, "tyt_dmr_rf", JSON.stringify(u));
  const senior = [
    { side: "rf", isHq: true }, { side: "rf", name: "КП батальона" }, { side: "rf", kind: "hq" },
    { side: "rf", role: "commander" }, { side: "rf", name: "командир роты" }, { side: "rf", echelon: "battalion" },
  ];
  for (const u of senior) assertEqual(C.resolveUnitRadio(u).id, "arahis_rf", JSON.stringify(u));
  for (const u of [...rf, ...senior]) assert(C.resolveUnitRadio(u).id !== "motorola_dmr");
  assertEqual(C.resolveUnitRadio({ side: "rf", radioId: "arahis" }).id, "arahis_rf");
  assertEqual(C.resolveUnitRadio({ side: "rf", radioId: "tyt" }).id, "tyt_dmr_rf");
  // ЗСУ без изменений
  assertEqual(C.resolveUnitRadio({ side: "zsu" }).id, "motorola_dmr");
  assertEqual(C.resolveUnitRadio({ side: "zsu", isHq: true }).id, "l3harris_falcon3");
  const net = C.evaluateCommsNetwork([{ id: "rf_hq", side: "rf", isHq: true, position: at(0, 0) }, { id: "rf1", side: "rf", position: at(1500, 0) }], {});
  assertEqual(net.units.rf_hq.radioId, "arahis_rf");
  assertEqual(net.units.rf1.radioId, "tyt_dmr_rf");
  assertEqual(net.units.rf1.status, "ok");
});

test("сравнение стойкости к РЭБ и погодного ослабления: arahis_rf vs tyt_dmr_rf vs motorola_dmr / l3harris_falcon3", () => {
  const ids = ["arahis_rf", "tyt_dmr_rf", "motorola_dmr", "l3harris_falcon3"];
  const spec = Object.fromEntries(ids.map((id) => [id, C.getRadioSpec(id)]));
  assert(spec.arahis_rf.jamResistance > spec.motorola_dmr.jamResistance, "Арахис устойчивее Motorola к РЭБ");
  assert(spec.arahis_rf.jamResistance < spec.l3harris_falcon3.jamResistance, "Harris с ППРЧ — верхняя планка");
  assert(spec.tyt_dmr_rf.jamResistance < spec.motorola_dmr.jamResistance, "TYT слабее Motorola к РЭБ");
  const h = hq();
  // слабая переносная РЭБ, чтобы уровень подавления не упирался в потолок; обе стороны линии — одна и та же станция
  const jam = { id: "ew1", side: "rf", typeId: "rp377_lesochek", position: at(1500, 150) };
  const lvl = (id) => C.evaluateDirectLink({ ...h, radioId: id }, { id: "u", side: "zsu", position: at(1500, 0), radioId: id }, { jammers: [jam] });
  const jamLvl = Object.fromEntries(ids.map((id) => [id, lvl(id)]));
  assert(jamLvl.tyt_dmr_rf.jamming.effectiveLevel > jamLvl.motorola_dmr.jamming.effectiveLevel, "TYT подавляется сильнее Motorola");
  assert(jamLvl.arahis_rf.jamming.effectiveLevel < jamLvl.motorola_dmr.jamming.effectiveLevel, "Арахис подавляется слабее Motorola");
  assert(jamLvl.l3harris_falcon3.jamming.effectiveLevel < jamLvl.arahis_rf.jamming.effectiveLevel, "Harris подавляется слабее всех");
  assert(jamLvl.arahis_rf.quality > jamLvl.tyt_dmr_rf.quality, "качество под РЭБ");
  // дальность: TYT — самая короткая
  assert(spec.tyt_dmr_rf.rangeM < spec.motorola_dmr.rangeM && spec.motorola_dmr.rangeM < spec.arahis_rf.rangeM);
  const far = C.evaluateCommsNetwork([{ id: "rf_hq", side: "rf", isHq: true, position: at(0, 0) }, { id: "rf1", side: "rf", position: at(9000, 0) }], {});
  assertEqual(far.units.rf1.status, "lost", "TYT отделения на 9 км не достаёт до КП");
  // погода: обе станции РФ распознаются и относятся к УКВ/ДЦВ
  for (const w of ["clear", "dense_fog", "heavy_rain", "snow", "heavy_snow", "thunderstorm", "гроза", "ливень"]) {
    const a = W("arahis_rf", w), t = W("tyt_dmr_rf", w);
    assert(["vhf", "uhf", "vhf_uhf"].includes(a.band) && ["vhf", "uhf", "vhf_uhf"].includes(t.band), "диапазон " + w);
    assertEqual(a.weatherKey, t.weatherKey);
    assert(a.factor <= 1 && t.factor <= 1);
    assert(a.factor >= W("starlink", w).factor || w === "dense_fog" || w === "clear", "SATCOM в осадках хуже наземных УКВ " + w);
  }
  assertEqual(W("arahis_rf", "ясно").factor, 1);
  assert(W("tyt_dmr_rf", "thunderstorm").factor < W("tyt_dmr_rf", "rain").factor);
  assert(W("arahis_rf", "heavy_rain").factor > W({ band: "hf" }, "thunderstorm").factor);
});

// ------------------------------------------------------------------ статистика и инварианты
suite("Статистика и инварианты");

test("детерминизм по нескольким seed: связь и мораль воспроизводимы", () => {
  const runAll = (seed) => {
    const rng = createRng(seed);
    const state = createGameState({ seed });
    const jam = [{ id: "ew", side: "rf", typeId: "bukovel_ad", position: at(300, 300) }];
    const nets = [];
    for (let t = 0; t < 5; t++) {
      nets.push(C.evaluateStateComms(state, { jammers: jam, elevationAt: () => rng.next() * 0 }));
      resolveTurn(state, { moraleHook: M.moraleHook });
    }
    return JSON.stringify({ nets: nets.map((n) => n.units), morale: state.units.map((u) => [u.id, u.morale, u.moraleState]) });
  };
  for (const seed of [1, 2, 3, 99, 20220224]) assertEqual(runAll(seed), runAll(seed), "seed " + seed);
});

test("статистика: доля потерявших связь растёт с дистанцией до КП", () => {
  let prev = -1;
  for (const d of [1000, 4000, 7000, 10000, 14000]) {
    let lost = 0;
    const N = 24;
    for (let i = 0; i < N; i++) {
      const ang = (i / N) * Math.PI * 2;
      const u = { id: "u" + i, side: "zsu", position: at(Math.cos(ang) * d, Math.sin(ang) * d) };
      const net = C.evaluateCommsNetwork([hq(), u], {});
      if (net.units[u.id].status !== "ok") lost++;
    }
    assert(lost >= prev, "монотонность " + d);
    prev = lost;
  }
  assertEqual(prev, 24);
});

test("JSON round-trip состояния связи и морали", () => {
  const state = createGameState({ seed: 8 });
  const net = C.evaluateStateComms(state, {});
  C.applyCommsToState(state, net);
  resolveTurn(state, { moraleHook: M.createMoraleHook() });
  const snap = serializeGameState(state);
  assertEqual(JSON.stringify(JSON.parse(JSON.stringify(snap))), JSON.stringify(snap));
});

test("инварианты: 0 недетерминированной случайности, 0 запрещённой аббревиатуры, русские logEntries", () => {
  const forbidden = "Б" + "РО";
  for (const f of FILES) {
    const t = src(f);
    assert(!t.includes("Math." + "random("), f + ": недетерминированный ГПСЧ");
    assert(!new RegExp("(^|[^\\p{L}])" + forbidden + "([^\\p{L}]|$)", "u").test(t), f + ": запрещённая аббревиатура");
  }
  const h = hq();
  const u = { id: "u", side: "zsu", name: "3-е отделение", position: at(14000, 0) };
  const net = C.evaluateCommsNetwork([h, u], {});
  assert(net.logEntries.length > 0);
  for (const l of net.logEntries) assert(/[а-яіїє]/i.test(l.text), l.text);
  const m = squad("m", "zsu", at(0, 0));
  m.morale = 10;
  const r = M.updateUnitMorale(m, { units: [m], turn: 1 });
  assert(r.logEntries.length > 0);
  for (const l of r.logEntries) assert(/[а-яіїє]/i.test(l.text), l.text);
});


// ------------------------------------------------------------------ Блок 3A: GNSS, OECM, причины NOCOMM, буфер донесений

suite("Блок 3A: глушение GNSS и метка NOGNSS");

test("evaluateGnssJamming: зона NOGNSS, сила глушения, рост КВО и активное излучение для РТР", () => {
  // requirement change 2027-01-01: universal sandbox — explicit battle frame
  setActiveAoGridFrame({ zone: 36, hemisphere: "N" });
  try {
  const jam = [{ id: "pole", typeId: "r340rp_pole21", side: "rf", position: ANCHOR }];
  const inside = C.evaluateGnssJamming(at(500, 0), jam);
  assertEqual(inside.nognss, true);
  assertEqual(inside.tag, "NOGNSS");
  assert(inside.jammingStrength > 0 && inside.degradation <= 1);
  assert(inside.cepMultiplier > 2, "КВО заметно растёт: " + inside.cepMultiplier);
  assert(inside.navErrorM > 5);
  assertEqual(inside.affectingJammerIds.join(","), "pole");
  assertEqual(inside.emitters.length, 1);
  assertEqual(inside.emitters[0].activeEmission, true);
  assertEqual(inside.emitters[0].sigintDetectable, true);
  assert(inside.emitters[0].emissionPowerW > 0);
  const outside = C.evaluateGnssJamming(at(40000, 0), jam);
  assertEqual(outside.nognss, false);
  assertEqual(outside.tag, null);
  assertEqual(outside.cepMultiplier, 1);
  const off = C.evaluateGnssJamming(at(500, 0), [{ ...jam[0], active: false }]);
  assertEqual(off.nognss, false);
  assertEqual(off.emitters[0].activeEmission, false);
  const commsOnly = C.evaluateGnssJamming(at(500, 0), [{ id: "m", typeId: "mandat_b1e", side: "zsu", position: ANCHOR }]);
  assertEqual(commsOnly.nognss, false, "станция без GNSS-подавления не даёт NOGNSS");
  assertEqual(C.evaluateGnssJamming({ x: 0, y: 0 }, []).nognss, false);
  assert(C.listEwEmitters(jam).every((e) => e.activeEmission === true && e.gnssJammer === true));
  } finally {
    setActiveAoGridFrame(null);
  }
});

suite("Блок 3A: шумовые помехи по наземным РЛС (OECM)");

test("evaluateRadarOecm снижает дальность Фара-ВР, Кредо-М1, GO12 и КБР; постановщик помех излучает", () => {
  const jammers = [{ id: "oecm1", side: "rf", position: at(0, 3000), powerW: 1000, radiusM: 15000, broadband: true }];
  for (const t of ["fara_vr", "kredo_m1", "go12_radar", "cbr"]) {
    const radar = { radarType: t, position: ANCHOR, side: "zsu", facingDeg: 0 };
    const clear = C.evaluateRadarOecm(radar, []);
    const jammed = C.evaluateRadarOecm(radar, jammers);
    assertEqual(clear.radarType, t);
    assertEqual(clear.jammed, false);
    assertEqual(clear.effectiveRangeM, clear.nominalRangeM);
    assertEqual(jammed.jammed, true, t + " подавлена");
    assertEqual(jammed.sectorMatched, true);
    assert(jammed.effectiveRangeM < clear.effectiveRangeM, t + ": дальность снижена");
    assert(jammed.rangeMultiplier < 1 && jammed.rangeMultiplier >= 0.2);
    assertEqual(jammed.affectingJammerIds.join(","), "oecm1");
    assertEqual(jammed.jammers[0].activeEmission, true);
    assertEqual(jammed.emitters[0].sigintDetectable, true);
  }
  assertEqual(C.evaluateRadarOecm({ typeId: "1l219m_zoopark1m", position: ANCHOR, side: "rf" }, [{ ...jammers[0], side: "zsu" }]).radarType, "cbr");
  const behind = C.evaluateRadarOecm({ radarType: "fara_vr", position: ANCHOR, side: "zsu", facingDeg: 180 }, jammers);
  assertEqual(behind.jammed, false, "помеха вне сектора Фара-ВР");
  assertEqual(behind.sectorMatched, false);
  const inactive = C.evaluateRadarOecm({ radarType: "go12_radar", position: ANCHOR, side: "zsu" }, [{ ...jammers[0], active: false }]);
  assertEqual(inactive.jammed, false);
  assertEqual(inactive.jammers[0].activeEmission, false);
});

suite("Блок 3A: причины NOCOMM и буфер донесений");

test("структурированные nocomm / nocommReason: ew, terrain, range, emcon и null при связи", () => {
  const h = hq();
  const ok = C.evaluateCommsNetwork([h, squad("u_ok", "zsu", at(2000, 0))], {}).units.u_ok;
  assertEqual(ok.status, "ok");
  assertEqual(ok.nocomm, false);
  assertEqual(ok.nocommReason, null);
  const range = C.evaluateCommsNetwork([h, squad("u_far", "zsu", at(40000, 0))], {}).units.u_far;
  assertEqual(range.status, "lost");
  assertEqual(range.nocomm, true);
  assertEqual(range.nocommReason, "range");
  const ew = C.evaluateCommsNetwork([h, squad("u_ew", "zsu", at(3000, 0))], { jammers: [{ id: "ew", side: "rf", typeId: "rb301b_borisoglebsk2", position: at(1500, 100) }] }).units.u_ew;
  assertEqual(ew.status, "lost");
  assertEqual(ew.nocommReason, "ew");
  const terrain = C.evaluateStateComms({ units: [squad("u_hill", "zsu", at(3000, 0))], hq: [h] }, hillBetween(1500)).units.u_hill;
  assertEqual(terrain.status, "lost");
  assertEqual(terrain.nocommReason, "terrain");
  const emcon = C.evaluateUnitComms("u_em", [h, squad("u_em", "zsu", at(2000, 0), { emcon: true })], {});
  assertEqual(emcon.status, "lost");
  assertEqual(emcon.nocomm, true);
  assertEqual(emcon.nocommReason, "emcon");
  const silent = C.evaluateUnitComms({ id: "u_rs" }, [h, squad("u_rs", "zsu", at(2000, 0), { radioSilence: true })], {});
  assertEqual(silent.nocommReason, "emcon");
  const link = C.evaluateLink(h, squad("u_l", "zsu", at(40000, 0)), {});
  assertEqual(link.nocomm, true);
  assertEqual(link.nocommReason, "range");
  assertEqual(C.evaluateDirectLink(h, squad("u_l2", "zsu", at(1000, 0)), {}).nocomm, false);
  for (const r of ["ew", "terrain", "range", "emcon"]) assert(C.NOCOMM_REASONS.includes(r));
  const deadHq = C.evaluateStateComms({ units: [squad("u_d", "zsu", at(2000, 0))], hq: [{ ...h, destroyed: true }] }, {});
  assert(deadHq.units.u_d, "уничтоженный КП обрабатывается без ошибки");
  assertEqual(typeof deadHq.units.u_d.nocomm, "boolean");
});

test("bufferOfflineIntel / flushOfflineIntel: контакты и BDA копятся без связи и сливаются при восстановлении", () => {
  const unit = { id: "u_cut", side: "zsu", comms: { status: "lost", nocomm: true } };
  const b1 = C.bufferOfflineIntel(unit, { id: "c1", kind: "contact", targetId: "rf1", turn: 3 }, { turn: 3 });
  assertEqual(b1.buffered, true);
  C.bufferOfflineIntel(unit, [{ id: "c1", kind: "contact", targetId: "rf1" }, { id: "b1", kind: "bda", targetId: "rf2", result: "destroyed" }], { turn: 4 });
  assertEqual(unit.offlineIntelBuffer.length, 2, "дубликат не добавлен");
  const early = C.flushOfflineIntel(unit, { turn: 5 });
  assertEqual(early.flushed, false);
  assertEqual(unit.offlineIntelBuffer.length, 2);
  unit.comms = { status: "ok" };
  const store = { knownIntel: [] };
  const f = C.flushOfflineIntel(unit, { store, turn: 6 });
  assertEqual(f.flushed, true);
  assertEqual(f.items.length, 2);
  assertEqual(f.merged, 2);
  assertEqual(f.bda, 1);
  assertEqual(f.contacts, 1);
  assertEqual(store.knownIntel.length, 2);
  assertEqual(store.knownIntel[0].bufferedTurn, 3);
  assertEqual(unit.offlineIntelBuffer.length, 0);
  const direct = C.bufferOfflineIntel(unit, { id: "c9", kind: "contact" });
  assertEqual(direct.buffered, false);
  assertEqual(direct.delivered.length, 1);
  const state = { units: [{ id: "s1", side: "zsu" }], knownIntel: [] };
  C.bufferOfflineIntel(state, { id: "x1", kind: "bda" }, { unitId: "s1", commsState: { units: { s1: { status: "lost", nocomm: true } } } });
  assertEqual(state.units[0].offlineIntelBuffer.length, 1);
  const fs2 = C.flushOfflineIntel(state, { unitId: "s1", commsState: { units: { s1: { status: "ok", nocomm: false } } } });
  assertEqual(fs2.flushed, true);
  assertEqual(state.knownIntel.length, 1);
});

const { results, passed, failed, total } = summarize();
let cur = "";
for (const r of results) {
  if (r.suite !== cur) { cur = r.suite; console.log("\n[" + cur + "]"); }
  console.log("  " + (r.ok ? "PASS" : "FAIL") + "  " + r.name);
  if (!r.ok) console.log(r.error.split("\n").slice(0, 6).map((l) => "        " + l).join("\n"));
}
console.log("\n[comms_morale] Итого: " + passed + "/" + total + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);
