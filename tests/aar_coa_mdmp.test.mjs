// Тесты пакета паритета 3: AAR причинности, COA/FSCM/предварительные приказы, MDMP/кампания на MGRS.
import { readFileSync } from "node:fs";
import { suite, test, assert, assertEqual, assertNear, summarize } from "./harness.mjs";
import * as AAR from "../src/aar_causality.js";
import * as COA from "../src/coa_fscm.js";
import * as MC from "../src/mdmp_campaign.js";
import * as OQ from "../src/order_queue.js";
import * as V from "../src/victory.js";
import { offsetMeters } from "../src/mgrs.js";
import { createSoldier, inflictWound } from "../src/soldier_model.js";

const ANCHOR = "36UUB0129709498";
const at = (dx, dy) => offsetMeters(ANCHOR, dx, dy).mgrs;
const clone = (o) => JSON.parse(JSON.stringify(o));

function squad(id, side, pos, extra = {}) {
  const billets = ["squad_leader", "rifleman", "rifleman", "machine_gunner", "rifleman", "grenadier", "rifleman", "rifleman"];
  const soldiers = billets.map((b, i) => {
    const s = createSoldier({ side, id: id + "_" + i, billetId: b, seed: 11 + i, position: pos });
    s.ammo = { rounds: 180, magazines: 6, grenades: 2 };
    s.ammoStart = { rounds: 180, magazines: 6, grenades: 2 };
    return s;
  });
  return { id, side, name: id, position: pos, soldiers, morale: 100, moraleState: "steady", suppression: 0, ...extra };
}

function kill(s) { s.alive = false; s.kia = true; }
function evac(s, atMin) {
  s.evacuated = true;
  s.tccc = { ...(s.tccc || {}), casualty: { ...((s.tccc && s.tccc.casualty) || {}), evacuated: true, evacuatedAtMin: atMin, alive: true } };
}

// ------------------------------------------------------------------ AAR
suite("AAR: журнал причин и разбор");

function battleFixture() {
  const z1 = squad("zsu_1", "zsu", at(200, 0));
  const z2 = squad("zsu_2", "zsu", at(300, 200));
  const r1 = squad("rf_1", "rf", at(-400, 0));
  inflictWound(z1.soldiers[1], { severity: "light", location: "arm" });
  inflictWound(z1.soldiers[2], { severity: "moderate", location: "leg" });
  inflictWound(z2.soldiers[3], { severity: "severe", location: "leg" });
  evac(z2.soldiers[3], 35);
  inflictWound(z2.soldiers[4], { severity: "severe", location: "arm" });
  evac(z2.soldiers[4], 80);
  kill(z1.soldiers[5]);
  kill(z2.soldiers[0]); // командир отделения
  kill(r1.soldiers[2]);
  z1.soldiers[1].ammo = { rounds: 120, magazines: 4, grenades: 1 };
  z1.soldiers[3].ammo = { rounds: 60, magazines: 2, grenades: 2 };
  r1.soldiers[1].ammo = { rounds: 90, magazines: 3, grenades: 0 };
  return { z1, z2, r1 };
}

test("запись причинной цепочки: связь событий через causedBy и chainId", () => {
  const log = AAR.createCausalityLog({ playerSide: "zsu" });
  const a = AAR.recordCausalEvent(log, { turn: 2, type: "comms_lost", side: "zsu", unitId: "zsu_1", cause: "подавление РЭБ", effect: "связь с КП потеряна" });
  assert(a.ok);
  const b = AAR.recordCausalEvent(log, { turn: 3, type: "delayed_reaction", side: "zsu", unitId: "zsu_1", causedBy: a.event.id, cause: "связь с КП потеряна", effect: "приказ на отход получен с задержкой" });
  const c = AAR.recordCausalEvent(log, { turn: 3, type: "ambush", side: "zsu", unitId: "zsu_1", causedBy: b.event.id, cause: "приказ на отход получен с задержкой", effect: "отделение попало в засаду", impact: "потери личного состава" });
  assertEqual(b.event.chainId, a.event.chainId);
  assertEqual(c.event.chainId, a.event.chainId);
  const chains = AAR.buildCausalChains(log);
  assertEqual(chains.length, 1);
  assertEqual(chains[0].length, 3);
  assert(chains[0].stepsRu.includes("отделение попало в засаду"));
  assert(chains[0].summaryRu.includes("→"));
  assert(log.logEntries.length === 3 && log.logEntries.every((e) => /[А-Яа-я]/.test(e.text)));
  const dup = AAR.recordCausalEvent(log, { id: a.event.id, turn: 4 });
  assertEqual(dup.ok, false);
});

test("сводка индивидуальных потерь TCCC: KIA / WIA / CASEVAC / золотой час", () => {
  const { z1, z2, r1 } = battleFixture();
  const cas = AAR.summarizeSoldierCasualties([z1, z2, r1]);
  const z = cas.bySide.zsu;
  assertEqual(z.initial, 16);
  assertEqual(z.kia, 2);
  assertEqual(z.wiaLight, 1);
  assertEqual(z.wiaModerate, 1);
  assertEqual(z.wiaSevere, 2);
  assertEqual(z.evacuated, 2);
  assertEqual(z.goldenHourSaved, 1);
  assertEqual(z.goldenHourMissed, 1);
  assertEqual(z.alive, 14);
  assertEqual(z.present, 12);
  assertEqual(cas.bySide.rf.kia, 1);
  const u2 = cas.byUnit.find((u) => u.unitId === "zsu_2");
  assertEqual(u2.kia, 1);
  assertEqual(u2.evacuated, 2);
});

test("расход личного БК по подразделениям и сторонам", () => {
  const { z1, z2, r1 } = battleFixture();
  const ammo = AAR.summarizeAmmoExpenditure([z1, z2, r1]);
  const zu = ammo.byUnit.find((u) => u.unitId === "zsu_1");
  assertEqual(zu.starting.rounds, 1440);
  assertEqual(zu.spent.rounds, 60 + 120);
  assertEqual(zu.spent.magazines, 2 + 4);
  assertEqual(zu.spent.grenades, 1);
  assertEqual(ammo.bySide.zsu.spent.rounds, 180);
  assertEqual(ammo.bySide.rf.spent.rounds, 90);
  assert(ammo.bySide.zsu.tracked);
});

test("переломные моменты: первый контакт, гибель командира, потеря зоны — по ходу и весу", () => {
  const log = AAR.createCausalityLog();
  AAR.recordCausalEvent(log, { turn: 5, type: "zone_lost", side: "zsu", unitId: "zsu_2" });
  AAR.recordCausalEvent(log, { turn: 1, type: "contact", side: "zsu", unitId: "zsu_1" });
  AAR.recordCausalEvent(log, { turn: 3, type: "commander_kia", side: "zsu", unitId: "zsu_2", soldierId: "zsu_2_0" });
  AAR.recordCausalEvent(log, { turn: 2, type: "order_issued", side: "zsu" });
  const tps = AAR.extractTurningPoints(log, {});
  assertEqual(tps.map((t) => t.kind).join(","), "first_contact,commander_kia,zone_lost");
  assert(tps.every((t) => /[А-Яа-я]/.test(t.textRu)));
});

test("полный отчёт AAR: ОП и отдельный рейтинг батальона из victory.js, JSON round-trip", () => {
  const { z1, z2, r1 } = battleFixture();
  const cfg = V.buildDoctrineBattleConfig({ combatType: "breakthrough", attackerSide: "rf" });
  const state = { turn: 6, units: [z1, z2, r1], doctrineConfig: cfg, doctrineState: V.createDoctrineState(cfg) };
  const log = AAR.createCausalityLog({ playerSide: "zsu" });
  const a = AAR.recordCausalEvent(log, { turn: 1, type: "first_contact", side: "zsu", unitId: "zsu_1" });
  AAR.recordCausalEvent(log, { turn: 4, type: "artillery_strike", side: "zsu", unitId: "zsu_2", causedBy: a.event.id, effect: "наступление остановлено" });
  const initU = clone([squad("zsu_1", "zsu", at(200, 0)), squad("zsu_2", "zsu", at(300, 200)), squad("rf_1", "rf", at(-400, 0))]);
  const rep = AAR.buildAarReport(log, state, { initialUnits: initU, doctrineConfig: cfg });
  const vp = V.computeVictoryPoints(state, cfg, initU);
  assertEqual(rep.victoryPoints.zsu, vp.zsu);
  assertEqual(rep.victoryPoints.rf, vp.rf);
  assertEqual(rep.victoryPoints.hiddenBonuses, false);
  assertEqual(rep.battalionRating.side, "zsu");
  assert(typeof rep.battalionRating.score === "number");
  assertEqual(rep.battalionRating.separateFromVictoryPoints, true);
  assertEqual(rep.casualties.bySide.zsu.kia, 2);
  assert(rep.turningPoints.length >= 2);
  assert(rep.summaryLinesRu.some((l) => l.startsWith("Очки победы")));
  assert(rep.summaryLinesRu.some((l) => l.includes("рейтинг") || l.includes("Рейтинг") || l.includes("Оценка батальона")));
  assert(rep.logEntries.every((e) => e.category === "AAR"));
  const rt = AAR.deserializeCausalityLog(AAR.serializeCausalityLog(log));
  assertEqual(JSON.stringify(rt), JSON.stringify(log));
  const rep2 = AAR.buildAarReport(rt, clone(state), { doctrineConfig: cfg });
  assertEqual(JSON.stringify(JSON.parse(JSON.stringify(rep2)).turningPoints), JSON.stringify(JSON.parse(JSON.stringify(rep)).turningPoints));
  JSON.parse(JSON.stringify(rep));
});

// ------------------------------------------------------------------ COA / FSCM
suite("COA / FSCM / предварительные приказы");

test("FSCM: круги, полигоны и ломаные в MGRS; NFA блокирует, RFA предупреждает, FFA разрешает", () => {
  const store = COA.createFscmZoneStore();
  assert(COA.addFscmZone(store, { id: "nfa1", kind: "NFA", center: at(0, 0), radiusM: 200 }).ok);
  assert(COA.addFscmZone(store, { id: "rfa1", kind: "RFA", polygon: [at(800, -200), at(1200, -200), at(1200, 200), at(800, 200)] }).ok);
  assert(COA.addFscmZone(store, { id: "ffa1", kind: "FFA", center: at(-1000, 0), radiusM: 300 }).ok);
  assert(COA.addFscmZone(store, { id: "nfa_in_ffa", kind: "NFA", center: at(-1000, 0), radiusM: 50 }).ok);

  const nfa = COA.checkFireSupportAgainstFscm(at(100, 50), store);
  assertEqual(nfa.allowed, false);
  assertEqual(nfa.status, "blocked");
  assert(nfa.matchedZones.some((m) => m.id === "nfa1" && m.geometry === "circle"));
  assert(/[А-Яа-я]/.test(nfa.reason));

  const rfa = COA.checkFireSupportAgainstFscm(at(1000, 0), store.zones);
  assertEqual(rfa.status, "warning");
  assertEqual(rfa.requiresClearance, true);
  assertEqual(rfa.allowed, true);
  assert(rfa.warnings.length >= 1);
  assert(rfa.matchedZones.some((m) => m.geometry === "polygon"));
  const rfaOk = COA.checkFireSupportAgainstFscm(at(1000, 0), store, { clearance: true });
  assertEqual(rfaOk.status, "allowed");

  const ffa = COA.checkFireSupportAgainstFscm(at(-1200, 0), store);
  assertEqual(ffa.allowed, true);
  assertEqual(ffa.status, "allowed");
  assert(ffa.matchedZones.some((m) => m.kind === "FFA"));

  const prec = COA.checkFireSupportAgainstFscm(at(-1000, 0), store);
  assertEqual(prec.status, "blocked", "NFA имеет приоритет над FFA");

  const none = COA.checkFireSupportAgainstFscm(at(0, 2000), store);
  assertEqual(none.status, "allowed");
  assertEqual(none.matchedZones.length, 0);

  // радиус разлёта задевает NFA
  const blast = COA.checkFireSupportAgainstFscm(at(260, 0), store, { blastRadiusM: 80 });
  assertEqual(blast.status, "blocked");
});

test("FSCM: FSCL/CFL — расстояние до ломаной и сторона линии; kill_box активна/закрыта", () => {
  const line = [at(0, -1000), at(0, 1000)]; // ломаная с юга на север: слева — запад
  assertNear(COA.distanceToLineM(at(300, 0), line), 300, 1);
  assertNear(COA.pointToSegmentDistanceM(at(0, 1500), line[0], line[1]), 500, 1);
  assertEqual(COA.sideOfLine(at(-300, 0), line).side, "left");
  assertEqual(COA.sideOfLine(at(300, 0), line).side, "right");
  assertEqual(COA.sideOfLine(at(0, 100), line).side, "on");

  const zones = [
    COA.createFscmZone({ id: "fscl", kind: "FSCL", points: line, friendlySide: "left" }),
    COA.createFscmZone({ id: "kb_open", kind: "kill_box", center: at(2000, 0), radiusM: 300, status: "active" }),
    COA.createFscmZone({ id: "kb_closed", kind: "kill_box", polygon: [at(2000, 1500), at(2600, 1500), at(2600, 2100), at(2000, 2100)], status: "closed" }),
    COA.createFscmZone({ id: "cfl", kind: "CFL", points: [at(-3000, -500), at(-3000, 500)], friendlySide: "left" }),
  ];
  const friendly = COA.checkFireSupportAgainstFscm(at(-400, 0), zones);
  assertEqual(friendly.status, "warning");
  const fsclM = friendly.matchedZones.find((m) => m.id === "fscl");
  assertEqual(fsclM.sideOfLine, "left");
  assertNear(fsclM.distanceM, 400, 1);
  const beyond = COA.checkFireSupportAgainstFscm(at(400, 0), zones);
  assertEqual(beyond.status, "allowed");
  assertEqual(beyond.matchedZones.find((m) => m.id === "fscl").sideOfLine, "right");

  const kbOpen = COA.checkFireSupportAgainstFscm(at(2100, 0), zones);
  assertEqual(kbOpen.status, "allowed");
  assert(kbOpen.matchedZones.some((m) => m.kind === "kill_box"));
  const kbClosed = COA.checkFireSupportAgainstFscm(at(2300, 1800), zones);
  assertEqual(kbClosed.status, "warning");
  assertEqual(kbClosed.requiresClearance, true);

  const cfl = COA.checkFireSupportAgainstFscm(at(-3400, 0), zones);
  assertEqual(cfl.status, "warning");
});

test("COA: фазы, графика в MGRS, проверка замысла", () => {
  const plan = COA.createCoaPlan({ nameRu: "Оборона рубежа", side: "zsu", posture: "defend" });
  assertEqual(COA.validateCoaPlan(plan).ok, false, "без фаз — ошибка");
  const p1 = COA.addCoaPhase(plan, { nameRu: "Фаза 1 — сдерживание", startTurn: 1, endTurn: 4, tasks: [{ unitId: "zsu_1", taskRu: "оборона опорного пункта" }] });
  COA.addCoaPhase(plan, { nameRu: "Фаза 2 — контратака", startTurn: 5 });
  assert(COA.addCoaGraphic(plan, { kind: "axis_of_advance", points: [at(-500, 0), at(0, 100), at(600, 0)], phaseId: p1.phase.id }).ok);
  assert(COA.addCoaGraphic(plan, { kind: "phase_line", points: [at(0, -800), at(0, 800)] }).ok);
  assert(COA.addCoaGraphic(plan, { kind: "objective", center: at(600, 0), radiusM: 150 }).ok);
  assertEqual(COA.addCoaGraphic(plan, { kind: "objective" }).ok, false);
  const v = COA.validateCoaPlan(plan, { units: [{ id: "zsu_1" }] });
  assert(v.ok, v.errors.join(" "));
  assertEqual(plan.assignments.length, 1);
  assert(/[А-Яа-я]/.test(v.summaryRu));
  plan.graphics[0].phaseId = "phase_missing";
  assertEqual(COA.validateCoaPlan(plan).ok, false);
  const rt = COA.deserializeCoaPlan(COA.serializeCoaPlan(plan));
  assertEqual(JSON.stringify(rt), JSON.stringify(plan));
});

test("предварительные приказы ставятся в очередь order_queue и извлекаются по ходу/триггеру", () => {
  const plan = COA.createCoaPlan({ nameRu: "Засада", side: "zsu" });
  COA.addPreliminaryOrderToCoa(plan, { unitId: "zsu_1", type: "ambush", executeTurn: 2, sector: { center: at(100, 0), radiusM: 200 } });
  COA.addPreliminaryOrderToCoa(plan, { unitId: "zsu_2", type: "move", executeTurn: 3, waypoints: [at(0, 0), at(200, 50)] });
  COA.addPreliminaryOrderToCoa(plan, { unitId: "zsu_3", type: "fire", trigger: "on_contact", target: at(500, 0) });
  const compiled = COA.compileCoaPreliminaryOrders(plan);
  assertEqual(compiled.count, 3);
  assert(compiled.orders.every((o) => o.planned === true));
  assert(compiled.orders[1].order.waypoints[1].mgrs.startsWith("36U"));

  const q = OQ.createOrderQueue();
  for (const o of compiled.orders) {
    const r = OQ.enqueueOrder(q, o, { turn: 0, commsState: { zsu_1: { status: "lost" } } });
    assert(r.ok, r.reason);
    assertEqual(r.entry.planned, true);
  }
  const t1 = OQ.popDueOrders(q, 1, {});
  assertEqual(t1.count, 0);
  const t2 = OQ.popDueOrders(q, 2, {});
  assertEqual(t2.orders.map((o) => o.unitId).join(","), "zsu_1");
  assertEqual(t2.orders[0].order.type, "ambush");
  const t3 = OQ.popDueOrders(q, 3, { contacts: ["zsu_3"] });
  assertEqual(t3.orders.map((o) => o.unitId).sort().join(","), "zsu_2,zsu_3");
  const q2 = OQ.deserializeOrderQueue(OQ.serializeOrderQueue(q));
  assertEqual(q2.orders.length, 3);
});

// ------------------------------------------------------------------ MDMP / кампания
suite("MDMP и кампания");

test("MDMP: бюджет подготовки соблюдается, превышение отклоняется, эффекты явные", () => {
  const plan = MC.createMdmpPlan({ side: "zsu", posture: "defend", prepBudgetMin: 90 });
  const a = MC.allocateMdmpPrep(plan, { recon: 2, fortification: 2 });
  assert(a.ok, a.reason);
  assertEqual(plan.prepSpentMin, 70);
  assertEqual(plan.prepRemainingMin, 20);
  assertEqual(plan.effects.reconLevel, 2);
  assertEqual(plan.effects.fortificationLevel, 2);
  const over = MC.allocateMdmpPrep(plan, { minefield: 1 });
  assertEqual(over.ok, false);
  assertEqual(plan.prepSpentMin, 70, "отклонённое распределение не меняет план");
  assert(/бюджет/i.test(over.reason));
  const b = MC.allocateMdmpPrep(plan, [{ activity: "ammo_distribution", units: 2 }]);
  assert(b.ok);
  assertEqual(plan.effects.ammoForwardPct, 20);
  assertEqual(plan.hiddenBonuses, false);
  assert(MC.setMdmpPosture(plan, "ambush").ok);
  assertEqual(MC.setMdmpPosture(plan, "fly").ok, false);
  assert(plan.logEntries.every((e) => /[А-Яа-я]/.test(e.text)));
});

test("MDMP: проверка развёртывания в MGRS — внутри/вне района и AO", () => {
  const plan = MC.createMdmpPlan({ side: "zsu", deploymentZones: { zsu: { center: at(2000, 0), radiusM: 600 } }, ao: { center: ANCHOR, radiusM: 5000 } });
  const ok = MC.validateMdmpDeployment(plan, [
    { id: "zsu_1", side: "zsu", position: at(2100, 100) },
    { id: "zsu_2", side: "zsu", position: at(2000, 590) },
  ]);
  assert(ok.ok, ok.errors.join(" "));
  const bad = MC.validateMdmpDeployment(plan, [
    { id: "zsu_1", side: "zsu", position: at(2100, 100) },
    { id: "zsu_3", side: "zsu", position: at(3000, 0) },
    { id: "zsu_4", side: "zsu", position: at(6000, 0) },
  ]);
  assertEqual(bad.ok, false);
  assert(bad.errors.some((e) => e.startsWith("zsu_3") && e.includes("вне района развёртывания")));
  assert(bad.errors.some((e) => e.startsWith("zsu_4") && e.includes("вне круга AO")));
  const poly = MC.createMdmpPlan({ side: "zsu", deploymentZone: { polygon: [at(0, 0), at(500, 0), at(500, 500), at(0, 500)] } });
  MC.placeMdmpUnit(poly, "zsu_1", at(250, 250));
  assert(MC.validateMdmpDeployment(poly).ok);
  MC.placeMdmpUnit(poly, "zsu_1", at(700, 250));
  assertEqual(MC.validateMdmpDeployment(poly).ok, false);

  const st = { units: [{ id: "zsu_1", side: "zsu", position: at(0, 0) }] };
  MC.placeMdmpUnit(plan, "zsu_1", at(2050, 0));
  const ap = MC.applyMdmpPlanToBattle(plan, st);
  assert(ap.ok);
  assertEqual(st.units[0].position, at(2050, 0));
  assertEqual(st.mdmp.zsu.hiddenBonuses, false);
  const rej = MC.applyMdmpPlanToBattle(poly, { units: [] });
  assertEqual(rej.ok, false);
  JSON.parse(JSON.stringify(plan));
});

function stageUnits() {
  const z = squad("zsu_1", "zsu", at(100, 0));
  const r = squad("rf_1", "rf", at(-100, 0));
  kill(z.soldiers[7]);
  inflictWound(z.soldiers[1], { severity: "light", location: "arm" });
  inflictWound(z.soldiers[2], { severity: "moderate", location: "leg" });
  inflictWound(z.soldiers[3], { severity: "light", location: "arm" });
  evac(z.soldiers[3], 30);
  inflictWound(z.soldiers[4], { severity: "moderate", location: "leg" });
  evac(z.soldiers[4], 40);
  inflictWound(z.soldiers[5], { severity: "severe", location: "leg" });
  evac(z.soldiers[5], 50);
  inflictWound(z.soldiers[6], { severity: "severe", location: "arm" });
  for (const s of z.soldiers) { s.ammo = { rounds: 60, magazines: 2, grenades: 0 }; s.statuses.fatigue = 50; }
  for (const s of r.soldiers) { s.ammo = { rounds: 60, magazines: 2, grenades: 0 }; }
  return [z, r];
}

for (const mode of ["historical", "doctrinal"]) {
  test("кампания (" + mode + "): перенос живых/раненых/эвакуированных, БК и рейтинга между этапами", () => {
    const c = MC.createCampaignState({ mode, playerSide: "zsu", units: [squad("zsu_1", "zsu", at(100, 0))], trust: 50 });
    assertEqual(c.modeLabelRu, mode === "historical" ? "Исторический" : "Доктринальный");
    const cfg = V.buildDoctrineBattleConfig({ combatType: "breakthrough", attackerSide: "rf" });
    const units = stageUnits();
    const res = MC.completeCampaignStage(c, { nameRu: "Бой за рубеж", state: { turn: 8, units, doctrineConfig: cfg }, doctrineConfig: cfg, victoryPoints: { zsu: 30, rf: 20 } });
    assert(res.ok);
    const z = c.units.find((u) => u.id === "zsu_1");
    const ids = z.soldiers.map((s) => s.id);
    assert(!ids.includes("zsu_1_7"), "KIA не возвращается");
    assert(!ids.includes("zsu_1_5"), "тяжелораненый эвакуированный остаётся на лечении");
    assertEqual(z.soldiers.length, 6);
    const byId = Object.fromEntries(z.soldiers.map((s) => [s.id, s]));
    assertEqual(byId.zsu_1_1.statuses.woundLevel, "none", "легкораненый выздоровел");
    assertEqual(byId.zsu_1_2.statuses.woundLevel, "light", "среднее → лёгкое");
    assertEqual(byId.zsu_1_3.evacuated, false);
    assertEqual(byId.zsu_1_3.statuses.woundLevel, "none");
    assertEqual(byId.zsu_1_4.statuses.woundLevel, "light");
    assertEqual(byId.zsu_1_6.statuses.woundLevel, "severe");
    assertEqual(byId.zsu_1_1.statuses.fatigue, 20);
    assertEqual(c.hospitalized.length, 1);
    assertEqual(c.fallen.length, 1);
    const score = res.stage.battalionRating;
    const frac = MC.computeResupplyFraction(score, c.trust, mode);
    if (mode === "historical") assert(frac <= 0.7);
    assertEqual(res.stage.resupply.fraction, frac);
    const expected = 60 + Math.round((180 - 60) * frac);
    assertEqual(byId.zsu_1_0.ammo.rounds, expected);
    const rf = c.units.find((u) => u.id === "rf_1");
    assertEqual(rf.soldiers[0].ammo.rounds, 60 + Math.round(120 * (mode === "historical" ? 0.5 : frac)));
    assertEqual(c.battalionRating.cumulative, score);
    assertEqual(c.victoryPoints.zsu, 30);

    const next = MC.prepareNextStageUnits(c, { side: "zsu" });
    assertEqual(next.units.length, 1);
    assertEqual(next.stageIndex, 2);
    const res2 = MC.completeCampaignStage(c, { nameRu: "Второй этап", units: next.units.concat(rf), battalionRating: { score: 90, trustDelta: 12 } });
    assertEqual(c.stageIndex, 2);
    assertEqual(c.battalionRating.cumulative, Math.round((score + 90) / 2));
    assert(res2.logEntries.length >= 3);
    const sum = MC.getCampaignSummary(c);
    assertEqual(sum.stagesCompleted, 2);
    assert(sum.summaryLinesRu.length >= 4);
    const rt = MC.deserializeCampaignState(MC.serializeCampaignState(c));
    assertEqual(JSON.stringify(rt), JSON.stringify(c));
  });
}

test("детерминизм: повторные расчёты дают идентичный результат", () => {
  for (let i = 0; i < 5; i++) {
    const { z1, z2, r1 } = battleFixture();
    const log = AAR.createCausalityLog();
    AAR.recordCausalEvent(log, { turn: 1, type: "first_contact" });
    const rep = AAR.buildAarReport(log, { turn: 3, units: [z1, z2, r1] });
    const repB = AAR.buildAarReport(log, { turn: 3, units: [z1, z2, r1] });
    assertEqual(JSON.stringify(rep), JSON.stringify(repB));
    const store = COA.createFscmZoneStore([{ kind: "RFA", center: at(i * 10, 0), radiusM: 100 }]);
    assertEqual(JSON.stringify(COA.checkFireSupportAgainstFscm(at(0, 0), store)), JSON.stringify(COA.checkFireSupportAgainstFscm(at(0, 0), store)));
  }
});

test("инварианты: 0 Math.random, 0 гексов, 0 запрещённой аббревиатуры, без DOM", () => {
  const files = ["../src/aar_causality.js", "../src/coa_fscm.js", "../src/mdmp_campaign.js", "./aar_coa_mdmp.test.mjs"];
  const forbidden = String.fromCharCode(0x411, 0x420, 0x41e);
  for (const f of files) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8");
    assert(!/Math\s*\.\s*random\s*\(/.test(src), f + " Math.random");
    assert(!src.includes(forbidden), f + " запрещённая аббревиатура");
    assert(!new RegExp(String.fromCharCode(104, 101, 120), "i").test(src), f + " grid cells");
    if (f.includes("/src/")) assert(!/\b(document|window|navigator)\s*\./.test(src), f + " DOM");
    if (f.includes("/src/")) assert(!/from\s+["']node:/.test(src), f + " node-зависимость");
  }
});

const { results, passed, failed, total } = summarize();
for (const r of results) console.log((r.ok ? "PASS" : "FAIL") + " [" + r.suite + "] " + r.name + (r.ok ? "" : "\n" + r.error));
console.log(passed + "/" + total + " PASS, " + failed + " FAIL");
if (failed) process.exitCode = 1;
