// tests/poligon_engine.test.mjs — Подключение «Полигона» к движку хода:
// state.controllers, per-side task -> planAiTurn, state.sandboxVictoryResult,
// подписи сторон из state.sideProfiles, интервал повтора неудачного SOP request_fire_support.
import test from "node:test";
import assert from "node:assert/strict";
import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, describePosition } from "../src/mgrs.js";
import { createFireSupportState, addBattery } from "../src/fire_support.js";
import { createSopConfig } from "../src/sop_engine.js";
import sopParams from "../data/sop_params.json" with { type: "json" };

const ANCHOR = { lat: 50.6025, lon: 30.1895 };

function makeSquad(side, pos, seed, prefix, count = 4) {
  const p = generatePlatoon({ side: "zsu", templateId: "mechanized_platoon", anchorMgrs: describePosition(pos).mgrs, seed });
  return p.soldiers
    .filter((s) => s.squadId === "sq1")
    .slice(0, count)
    .map((s, i) => ({
      ...s,
      id: prefix + "_" + i,
      side,
      position: { ...pos },
      weapon: "ak74",
      gear: { ...(s.gear || {}), primaryWeapon: "ak74" },
      combat: { ...(s.combat || {}), weapon: "ak74", ammo: { ak74: 300 } },
    }));
}

function makeBattery(id, side, pos) {
  return {
    id,
    name: "Батр-" + id,
    side,
    assetId: "mortar_82",
    tubes: 2,
    position: { ...pos },
    ammo: { he: 12, smoke: 6, illum: 4 },
  };
}

const POLIGON_PROFILES = {
  zsu: { faction: "zsu", labelRu: "ЗСУ (синие)", symbolTone: "blue" },
  rf: { faction: "zsu", labelRu: "ЗСУ (тёмно-синие)", symbolTone: "dark_blue" },
};

test("1a. controllers ai/ai: обе стороны получают приказы ИИ, ОВгП ИИ работает за обе стороны, guardPlayer блокирует обе", () => {
  const posZ = offsetMeters(ANCHOR, -250, 0);
  const posR = offsetMeters(ANCHOR, 250, 0);
  const fs = createFireSupportState();
  addBattery(fs, makeBattery("bty_z", "zsu", offsetMeters(ANCHOR, -1500, 0)));
  addBattery(fs, makeBattery("bty_r", "rf", offsetMeters(ANCHOR, 1500, 0)));
  const area = { id: "obj_center", name: "Высота Центр", shape: "circle", center: describePosition(ANCHOR).mgrs, radiusM: 120 };

  const st = TE.createGameState({
    seed: 5101,
    fireSupport: fs,
    controllers: { zsu: "ai", rf: "ai" },
    sideProfiles: POLIGON_PROFILES,
    sideTasks: {
      zsu: { type: "attack", areaId: area.id, area, enemySide: "rf" },
      rf: { type: "defense", areaId: area.id, area, enemySide: "zsu" },
    },
    units: [
      { id: "z1", name: "1-е отд. (синие)", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 11, "z1") },
      { id: "r1", name: "1-е отд. (тёмно-синие)", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 12, "r1") },
    ],
  });

  // guardPlayer отклоняет ручные приказы игрока для обеих ИИ-сторон
  const gz = TE.setUnitOrder(st, "z1", { holdFire: true });
  const gr = TE.setUnitOrder(st, "r1", { holdFire: true });
  assert.equal(gz.ok, false, "при zsu=ai игрок не может отдавать приказы z1");
  assert.equal(gr.ok, false, "при rf=ai игрок не может отдавать приказы r1");
  assert.equal(TE.isPlayerControllable(st.units[0], st), false);
  assert.equal(TE.isPlayerControllable(st.units[1], st), false);

  const rep = TE.resolveTurn(st);
  assert.ok(rep.aiPlansBySide?.zsu, "построен план ИИ для zsu");
  assert.ok(rep.aiPlansBySide?.rf, "построен план ИИ для rf");
  assert.ok(rep.aiAppliedBySide?.zsu?.applied?.length >= 1, "приказы ИИ реально применены к zsu (не отклонены защитой playerSide)");
  assert.ok(rep.aiAppliedBySide?.rf?.applied?.length >= 1, "приказы ИИ реально применены к rf");
  assert.equal(st.units[0].order?.source, "ai", "z1 получил приказ от ИИ");
  assert.equal(st.units[1].order?.source, "ai", "r1 получил приказ от ИИ");
});

test("1b. controllers human/human, human/ai, ai/human и поведение по умолчанию без controllers", () => {
  const posZ = offsetMeters(ANCHOR, -150, 0);
  const posR = offsetMeters(ANCHOR, 150, 0);

  // human / human: обе стороны управляемы игроком, ИИ не запускается и fallback-цель не назначается
  const stHH = TE.createGameState({
    seed: 5102,
    controllers: { zsu: "human", rf: "human" },
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 21, "z1"), detectedEnemyIds: ["r1"], holdFire: true },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 22, "r1"), detectedEnemyIds: ["z1"], holdFire: true },
    ],
  });
  assert.equal(TE.setUnitOrder(stHH, "z1", { maneuverMode: "stealth" }).ok, true);
  assert.equal(TE.setUnitOrder(stHH, "r1", { maneuverMode: "stealth" }).ok, true);
  const repHH = TE.resolveTurn(stHH);
  assert.equal(repHH.aiPlan, null, "при human/human ИИ не запускается");
  assert.equal(repHH.aiPlansBySide, undefined);
  assert.equal(stHH.units[0].fireTargetId ?? null, null, "при human/human fallback-цель не ставится zsu");
  assert.equal(stHH.units[1].fireTargetId ?? null, null, "при human/human fallback-цель не ставится rf");

  // ai / human: zsu под ИИ, rf под игроком
  const stAH = TE.createGameState({
    seed: 5103,
    controllers: { zsu: "ai", rf: "human" },
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 23, "z1") },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 24, "r1"), holdFire: true },
    ],
  });
  assert.equal(TE.setUnitOrder(stAH, "z1", { maneuverMode: "stealth" }).ok, false, "zsu под ИИ — игрок заблокирован");
  assert.equal(TE.setUnitOrder(stAH, "r1", { maneuverMode: "stealth" }).ok, true, "rf под игроком — приказ принят");
  const repAH = TE.resolveTurn(stAH);
  assert.ok(repAH.aiPlansBySide?.zsu, "ИИ отработал за zsu");
  assert.equal(repAH.aiPlansBySide?.rf, undefined, "ИИ не запускался за rf");

  // Без controllers: прежнее поведение по умолчанию (zsu=human, rf=ai)
  const stDef = TE.createGameState({
    seed: 5104,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 25, "z1"), holdFire: true },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 26, "r1"), holdFire: true },
    ],
  });
  assert.equal(stDef.controllers, undefined, "без опции controllers поле не добавляется");
  assert.equal(TE.setUnitOrder(stDef, "z1", { maneuverMode: "stealth" }).ok, true);
  assert.equal(TE.setUnitOrder(stDef, "r1", { maneuverMode: "stealth" }).ok, false);
  const repDef = TE.resolveTurn(stDef);
  assert.equal(repDef.aiPlan?.side, "rf", "по умолчанию ИИ играет за rf");
});

test("1c. per-side task из state.sideTasks передаётся в planAiTurn для каждой стороны под ИИ", () => {
  const posZ = offsetMeters(ANCHOR, -350, 0);
  const posR = offsetMeters(ANCHOR, 350, 0);
  const area = { id: "obj_bridge", name: "Переправа", shape: "circle", center: describePosition(ANCHOR).mgrs, radiusM: 120 };

  const st = TE.createGameState({
    seed: 5105,
    controllers: { zsu: "ai", rf: "ai" },
    sideTasks: {
      zsu: { type: "attack", areaId: area.id, area, enemySide: "rf" },
      rf: { type: "defense", areaId: area.id, area, enemySide: "zsu" },
    },
    units: [
      { id: "z1", name: "ЗСУ-штурм", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 31, "z1") },
      { id: "r1", name: "РФ-оборона", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 32, "r1") },
    ],
  });
  const rep = TE.resolveTurn(st);
  const zOrder = rep.aiPlansBySide?.zsu?.orders?.find((o) => o.unitId === "z1");
  const rOrder = rep.aiPlansBySide?.rf?.orders?.find((o) => o.unitId === "r1");
  assert.ok(zOrder, "z1 получил приказ ИИ");
  assert.ok(rOrder, "r1 получил приказ ИИ");
  assert.equal(rep.aiPlansBySide.zsu.side, "zsu");
  assert.equal(rep.aiPlansBySide.rf.side, "rf");
});

test("2. state.sandboxVictory: итог пишется в state.sandboxVictoryResult, state.sandboxVictory не мутируется, лог пишется один раз", () => {
  const posZ = offsetMeters(ANCHOR, -800, 0);
  const posR = offsetMeters(ANCHOR, 800, 0);

  const victoryCfg = {
    maxTurns: 2,
    combine: "any",
    conditions: [
      { id: "zsu_losses", side: "zsu", type: "losses", target: "enemy", maxLossFraction: 0.5 },
    ],
    areas: [],
    lines: [],
  };

  const st = TE.createGameState({
    seed: 5201,
    aiEnabled: false,
    sideProfiles: POLIGON_PROFILES,
    sandboxVictory: victoryCfg,
    units: [
      { id: "z1", name: "Синие-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 41, "z1") },
      { id: "r1", name: "Тёмно-синие-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 42, "r1") },
    ],
  });
  st.initialUnits = JSON.parse(JSON.stringify(st.units));

  // Ход 1: бой продолжается
  const rep1 = TE.resolveTurn(st);
  assert.equal(st.sandboxVictoryResult?.status, "ongoing");
  assert.equal(st.sandboxVictoryResult?.winnerSide, null);
  assert.equal(st.sandboxVictoryResult?.result, null);
  assert.equal(st.sandboxVictoryResult?.turn, 1);
  assert.deepEqual(rep1.sandboxVictoryResult, st.sandboxVictoryResult);
  assert.equal(st.sandboxVictory.result, undefined, "state.sandboxVictory хранит только условия (без result)");
  assert.equal(st.victoryStatus, undefined, "не копируем в victoryStatus");
  assert.equal(rep1.logEntries.filter((l) => l.category === "победа").length, 0, "при ongoing событие победы не пишется");

  // Ход 2: достигается maxTurns=2 -> ничья (finished)
  const rep2 = TE.resolveTurn(st);
  assert.equal(st.sandboxVictoryResult?.status, "finished");
  assert.equal(st.sandboxVictoryResult?.winnerSide, null);
  assert.equal(st.sandboxVictoryResult?.result, "draw");
  assert.equal(st.sandboxVictoryResult?.turn, 2);
  assert.equal(typeof st.sandboxVictoryResult?.reasonRu, "string");
  assert.deepEqual(rep2.sandboxVictoryResult, st.sandboxVictoryResult);
  assert.equal(st.sandboxVictory.result, undefined, "state.sandboxVictory по-прежнему не мутирован");
  assert.equal(st.victoryStatus, undefined, "victoryStatus не заполняется");
  assert.equal(rep2.logEntries.filter((l) => l.category === "победа").length, 1, "событие победы записано ровно один раз");

  // Ход 3 при том же исходе: лог не дублируется
  const rep3 = TE.resolveTurn(st);
  assert.equal(st.sandboxVictoryResult?.status, "finished");
  assert.equal(rep3.logEntries.filter((l) => l.category === "победа").length, 0, "повторный ход с тем же исходом не дублирует лог победы");

  // Меняем исход на победу zsu по потерям -> лог пишется заново (изменение результата)
  for (const s of st.units[1].soldiers) {
    s.alive = false;
    s.statuses = { ...(s.statuses || {}), alive: false, casualtyStatus: "dead" };
  }
  const rep4 = TE.resolveTurn(st);
  assert.equal(st.sandboxVictoryResult?.status, "finished");
  assert.equal(st.sandboxVictoryResult?.winnerSide, "zsu");
  assert.equal(st.sandboxVictoryResult?.result, "win");
  assert.equal(rep4.logEntries.filter((l) => l.category === "победа").length, 1, "при смене исхода событие победы записано");
});

test("3. Подписи сторон из state.sideProfiles: вторая сторона ЗСУ не называется «противник/РФ», а без sideProfiles сохраняются старые подписи", () => {
  const posZ = offsetMeters(ANCHOR, -60, 0);
  const posR = offsetMeters(ANCHOR, 60, 0);

  // С sideProfiles (Полигон: обе стороны ЗСУ)
  const stPol = TE.createGameState({
    seed: 5301,
    aiEnabled: false,
    controllers: { zsu: "human", rf: "ai" },
    sideProfiles: POLIGON_PROFILES,
    units: [
      { id: "z1", name: "1-е отд.", side: "zsu", optic: "binoculars", position: posZ, soldiers: makeSquad("zsu", posZ, 51, "z1"), holdFire: true },
      { id: "r1", name: "2-е отд.", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 52, "r1"), holdFire: true },
    ],
  });
  // guardPlayer на второй стороне ЗСУ не говорит «РФ» или «противника»
  const gr = TE.setUnitOrder(stPol, "r1", { maneuverMode: "stealth" });
  assert.equal(gr.ok, false);
  assert.ok(gr.error.includes("ЗСУ (тёмно-синие)"), "guardPlayer использует labelRu из sideProfiles: " + gr.error);
  assert.equal(/РФ|противник/i.test(gr.error), false, "guardPlayer не называет вторую сторону ЗСУ «РФ/противник»: " + gr.error);

  // Лог победы при выигрыше стороны rf (вторая сторона ЗСУ) использует labelRu, а не «РФ/противник»
  stPol.sandboxVictory = {
    maxTurns: 5,
    combine: "any",
    conditions: [{ id: "rf_losses", side: "rf", type: "losses", target: "enemy", maxLossFraction: 0.25 }],
    areas: [],
    lines: [],
  };
  stPol.initialUnits = JSON.parse(JSON.stringify(stPol.units));
  stPol.units[0].soldiers[0].alive = false;
  stPol.units[0].soldiers[0].statuses = { ...(stPol.units[0].soldiers[0].statuses || {}), alive: false, casualtyStatus: "dead" };
  const repPol = TE.resolveTurn(stPol);
  const winLogs = repPol.logEntries.filter((l) => l.category === "победа");
  assert.equal(winLogs.length, 1, "записан лог победы второй стороны ЗСУ");
  assert.ok(winLogs[0].text.includes("ЗСУ (тёмно-синие)"), "лог победы использует labelRu: " + winLogs[0].text);
  assert.equal(/РФ|противник/i.test(winLogs[0].text), false, "лог победы не содержит «РФ/противник»: " + winLogs[0].text);

  // buildTurnSummary для обеих сторон + обезличенный контакт (без имени)
  stPol.intel.contacts.zsu.r1 = {
    targetId: "r1",
    contactId: "C-zsu-99",
    targetSide: "rf",
    level: "suspected",
    confidence: 0.3,
    lastSeenTurn: 1,
    estimatedPosition: posR,
    uncertaintyRadiusM: 100,
    ageTurns: 0,
    stale: false,
  };
  const sumZ = TE.buildTurnSummary(stPol, repPol, "zsu");
  assert.equal(sumZ.sideLabelRu, "ЗСУ (синие)");
  assert.equal(sumZ.enemySideLabelRu, "ЗСУ (тёмно-синие)");
  assert.ok(sumZ.enemy.length >= 1);
  for (const e of sumZ.enemy) {
    assert.equal(/РФ|противник/i.test(e.labelRu + " " + e.textRu), false, "сводка не содержит «РФ/противник»: " + e.textRu);
  }

  // Без sideProfiles — прежние подписи
  const stOld = TE.createGameState({
    seed: 5302,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 53, "z1"), holdFire: true },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 54, "r1"), holdFire: true },
    ],
  });
  const grOld = TE.setUnitOrder(stOld, "r1", { maneuverMode: "stealth" });
  assert.equal(grOld.ok, false);
  assert.ok(grOld.error.includes("РФ"), "без sideProfiles сохраняется «РФ»: " + grOld.error);
  const repOld = TE.resolveTurn(stOld);
  const sumOld = TE.buildTurnSummary(stOld, repOld, "zsu");
  assert.equal(sumOld.sideLabelRu, "ЗСУ");
  assert.equal(sumOld.enemySideLabelRu, "РФ");
});

test("5. Неудачный SOP request_fire_support также соблюдает repeatInterval и не спамит каждый ход", () => {
  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 200, 0);
  const repeatInterval = sopParams.requestFireSupportRepeatIntervalTurns ?? 3;

  // Пустой fireSupport (без батарей) -> submitFireMission всегда отклоняется
  const fs = createFireSupportState();
  const st = TE.createGameState({
    seed: 5501,
    aiEnabled: false,
    fireSupport: fs,
    units: [
      {
        id: "z1",
        name: "ЗСУ-SOP",
        side: "zsu",
        position: posZ,
        soldiers: makeSquad("zsu", posZ, 61, "z1"),
        holdFire: true,
        sopConfig: createSopConfig("standard", {
          rules: [{ id: "r_fs", priority: 1, enabled: true, condition: { type: "always" }, action: "request_fire_support", params: {} }],
        }),
      },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 62, "r1"), holdFire: true },
    ],
  });

  const countReqLogs = (rep) =>
    rep.logEntries.filter((l) => l.category === "SOP" && /запрос огневой поддержки отклонён/i.test(l.text)).length;

  const setView = (turn) => {
    st.intelViews = {
      zsu: {
        turn,
        enemyContacts: [{ contactId: "C-zsu-1", unitId: "r1", contactLevel: "identified", position: posR, stale: false }],
      },
      rf: null,
    };
  };

  setView(1);
  const rep1 = TE.resolveTurn(st);
  assert.equal(countReqLogs(rep1), 1, "ход 1: неудачный запрос залогирован 1 раз");
  assert.equal(st.units[0]._lastSopFireSupport?.turn, 1, "ход 1: неудачная попытка записана в _lastSopFireSupport");
  assert.equal(st.units[0]._lastSopFireSupport?.ok, false);

  for (let k = 1; k < repeatInterval; k++) {
    setView(1 + k);
    const repK = TE.resolveTurn(st);
    assert.equal(countReqLogs(repK), 0, "ход " + (1 + k) + ": повтор внутри repeatInterval подавлен");
  }

  setView(1 + repeatInterval);
  const repRetry = TE.resolveTurn(st);
  assert.equal(countReqLogs(repRetry), 1, "ход " + (1 + repeatInterval) + ": после repeatInterval запрос выполнен повторно");
});
