// Тесты Волны C2: штатная связь, ретрансляция, РЭБ и мораль на MGRS.
import { readFileSync } from "node:fs";
import { suite, test, assert, assertEqual, summarize } from "./harness.mjs";
import * as C from "../src/comms_ew.js";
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
  const p = at(3000, 0);
  const u = toUtm(p);
  const d0 = distanceMeters(ANCHOR, p);
  assert(Math.abs(d0 - 3000) < 5, "смещение 3000 м");
  assert(Math.abs(C.metricDistanceM(ANCHOR, { mgrs: p }) - d0) < 1e-6);
  assert(Math.abs(C.metricDistanceM({ position: ANCHOR }, { pos: p }) - d0) < 1e-6);
  assert(Math.abs(C.metricDistanceM({ easting: u.eastingM, northing: u.northingM, zone: u.zone }, ANCHOR) - d0) < 1e-6);
  assert(Math.abs(C.metricDistanceM({ x: u.eastingM, y: u.northingM }, { x: toUtm(ANCHOR).eastingM, y: toUtm(ANCHOR).northingM }) - d0) < 1e-6);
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

const { results, passed, failed, total } = summarize();
let cur = "";
for (const r of results) {
  if (r.suite !== cur) { cur = r.suite; console.log("\n[" + cur + "]"); }
  console.log("  " + (r.ok ? "PASS" : "FAIL") + "  " + r.name);
  if (!r.ok) console.log(r.error.split("\n").slice(0, 6).map((l) => "        " + l).join("\n"));
}
console.log("\n[comms_morale] Итого: " + passed + "/" + total + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);
