import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { createFireSupportState, addBattery, requestFireMission } from "../src/fire_support.js";
import { distanceMeters, offsetMeters, describePosition } from "../src/mgrs.js";
import { CHAIN_RADIAL_TO_TACTICAL_ACTION } from "../ui/order_chain_ui.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ANCHOR = { lat: 50.6025, lon: 30.1895 };

function makeSquad(side, pos, seed, idPrefix, ammo = 300) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(pos).mgrs, seed });
  return p.soldiers.filter((x) => x.squadId === "sq1").slice(0, 4).map((s, idx) => ({
    ...s,
    id: idPrefix + "_" + (idx + 1),
    position: { ...pos },
    combat: { ...(s.combat || {}), weapon: "ak74", ammo: { ak74: ammo } },
  }));
}

test("1. ОВгП: fs.turn синхронизируется на пустых ходах и заявка стреляет ровно на ожидаемом ходе без двойного залпа", () => {
  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 800, 0);
  const btyPos = offsetMeters(ANCHOR, -1200, 0);
  const st = TE.createGameState({
    seed: 501,
    turnDurationMin: 15,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 1, "z1") },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 2, "r1") },
    ],
  });
  st.fireSupport = createFireSupportState({ turn: 0, turnMinutes: st.turnDurationMin });
  addBattery(st.fireSupport, { id: "zsu_bty_1", side: "zsu", asset: "mortar_120", position: btyPos, ammo: { he: 24, smoke: 8, illum: 4 } });

  // Два пустых хода без заявок: fs.turn не должен отставать
  TE.resolveTurn(st);
  assert.equal(st.turn, 2);
  assert.equal(st.fireSupport.turn, 1);
  assert.equal(st.fireSupport.turnMinutes, 15);
  TE.resolveTurn(st);
  assert.equal(st.turn, 3);
  assert.equal(st.fireSupport.turn, 2);

  // Заявка на ходе 3 (delayTurns: 0, planned => adjustmentTurns: 0, flightTurns: 0 => firstSalvoTurn === 3)
  const req = requestFireMission(st.fireSupport, {
    side: "zsu",
    batteryId: "zsu_bty_1",
    target: posR,
    ammoType: "he",
    fireMode: "planned",
    task: "suppress",
    salvos: 1,
    delayTurns: 0,
  }, st.units);
  assert.equal(req.ok, true);
  assert.equal(req.mission.firstSalvoTurn, 3);

  const rep = TE.resolveTurn(st);
  assert.equal(rep.turn, 3);
  assert.ok(rep.fireSupportReport, "report.fireSupportReport заполнен");
  const salvos = (rep.fireSupportReport.events || []).filter((e) => e.type === "salvo");
  assert.equal(salvos.length, 1, "ровно 1 залп за ход");
  assert.equal(st.fireSupport.missions[0].salvosFired, 1);
});

test("2. underArtilleryThisTurn выставляется попавшим под ОВгП и сбрасывается в начале следующего хода", () => {
  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 900, 0);
  const btyPos = offsetMeters(ANCHOR, -1000, 0);
  const st = TE.createGameState({
    seed: 502,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 3, "z1") },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 4, "r1") },
    ],
  });
  st.fireSupport = createFireSupportState({ turn: 0, turnMinutes: st.turnDurationMin });
  addBattery(st.fireSupport, { id: "zsu_bty_1", side: "zsu", asset: "mortar_120", position: btyPos, ammo: { he: 24 } });
  const req = requestFireMission(st.fireSupport, {
    side: "zsu", batteryId: "zsu_bty_1", target: posR, ammoType: "he", fireMode: "planned", salvos: 1, delayTurns: 0,
  }, st.units);
  assert.equal(req.ok, true);

  TE.resolveTurn(st);
  assert.equal(st.units[1].underArtilleryThisTurn, true, "попавшее под залп подразделение помечено underArtilleryThisTurn");

  // На следующем ходе без залпов флаг сбрасывается
  TE.resolveTurn(st);
  assert.equal(st.units[1].underArtilleryThisTurn, false, "underArtilleryThisTurn сброшен в начале следующего хода");
});

test("3. phaseComms сохраняет u.comms.manualOverride через resolveTurn", () => {
  const posZ = { ...ANCHOR };
  const st = TE.createGameState({
    seed: 503,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 5, "z1") },
    ],
  });
  st.hq = [{ id: "hq_zsu", side: "zsu", position: posZ, radioId: "harris_prc_152" }];
  st.units[0].comms = { status: "lost", linked: false, manualOverride: true };

  TE.resolveTurn(st);
  assert.equal(st.units[0].comms.status, "lost");
  assert.equal(st.units[0].comms.linked, false);
  assert.equal(st.units[0].comms.manualOverride, true);
  assert.equal(st.commsNetwork.units.z1.status, "lost");
});

test("4. Потеря связи не останавливает уже выполняющийся маршрут", () => {
  const startZ = { ...ANCHOR };
  const destZ = offsetMeters(ANCHOR, 500, 0);
  const st = TE.createGameState({
    seed: 504,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: startZ, soldiers: makeSquad("zsu", startZ, 6, "z1"), maneuverMode: "fast" },
    ],
  });
  st.hq = [{ id: "hq_zsu", side: "zsu", position: startZ, radioId: "harris_prc_152" }];
  assert.equal(TE.setUnitRoute(st, "z1", [destZ], { maneuverMode: "fast" }).ok, true);
  // Ручной обрыв связи после выдачи маршрута
  st.units[0].comms = { status: "lost", linked: false, implicit: false, manualOverride: true };

  const rep = TE.resolveTurn(st);
  const moved = distanceMeters(startZ, st.units[0].position);
  assert.ok(moved > 50, "подразделение продолжило движение по ранее заданному маршруту несмотря на потерю связи: " + moved);
  assert.equal(rep.movedUnits.find((m) => m.unitId === "z1")?.halted, undefined);
});

test("5. Подавление спадает ровно 1 раз за ход (updateMorale не добавляет второй спад)", () => {
  const posZ = { ...ANCHOR };
  const st = TE.createGameState({
    seed: 505,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, suppression: 50, soldiers: makeSquad("zsu", posZ, 7, "z1") },
    ],
  });
  TE.resolveTurn(st);
  // SUPPRESSION_DECAY_IDLE === 15 -> 50 - 15 === 35 (а не 15 при двойном спаде)
  assert.equal(st.units[0].suppression, 35);
});

test("6. turnDurationMin передаётся в phaseCombat и масштабирует расход БК", () => {
  function runWithDuration(turnDurationMin) {
    const posZ = { ...ANCHOR };
    const posR = offsetMeters(ANCHOR, 250, 0);
    const st = TE.createGameState({
      seed: 506,
      turnDurationMin,
      aiEnabled: false,
      units: [
        { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 8, "z1") },
        { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 9, "r1") },
      ],
    });
    TE.setUnitFireTarget(st, "z1", "r1");
    const rep = TE.resolveTurn(st);
    assert.ok(rep.engagements.length >= 1, "должен состояться огневой контакт");
    return rep.engagements[0].attackerAmmoSpent;
  }
  const ammo5 = runWithDuration(5);
  const ammo10 = runWithDuration(10);
  assert.ok(ammo5 > 0 && ammo10 > ammo5, `расход БК за 10 мин (${ammo10}) должен быть больше, чем за 5 мин (${ammo5})`);
});

test("7. maneuver_contact -> advance_to_contact разрешает автоогонь и согласован в UI и движке", () => {
  assert.ok(TE.TACTICAL_ACTIONS.includes("advance_to_contact"));
  assert.equal(CHAIN_RADIAL_TO_TACTICAL_ACTION.maneuver_contact, "advance_to_contact");
  const appSrc = fs.readFileSync(path.join(ROOT, "ui/mgrs_app.js"), "utf8");
  assert.match(appSrc, /maneuver_contact:\s*"advance_to_contact"/);

  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 250, 0);
  const st = TE.createGameState({
    seed: 507,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 10, "z1"), maneuverMode: "contact", tacticalAction: "advance_to_contact" },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 11, "r1"), holdFire: true },
    ],
  });
  const rep = TE.resolveTurn(st);
  assert.ok(rep.engagements.some((e) => e.attackerId === "z1"), "advance_to_contact ведёт автоогонь по обнаруженному противнику");

  // recon по-прежнему НЕ ведёт автоогонь
  const stRecon = TE.createGameState({
    seed: 507,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-Разв", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 10, "z1"), maneuverMode: "contact", tacticalAction: "recon" },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 11, "r1"), holdFire: true },
    ],
  });
  const repRecon = TE.resolveTurn(stRecon);
  assert.equal(repRecon.engagements.some((e) => e.attackerId === "z1"), false, "recon по-прежнему не ведёт автоогонь");
});

test("8. ИИ в phaseOrders получает buildIntelViewForSide даже без контактов и возвращает aiPlan/aiApplied в отчёте", () => {
  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 5000, 0); // вне обнаружения
  const st = TE.createGameState({
    seed: 508,
    aiEnabled: true,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 12, "z1") },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 13, "r1") },
    ],
  });
  const rep = TE.resolveTurn(st);
  assert.ok(rep.aiPlan && typeof rep.aiPlan === "object", "aiPlan возвращается в report");
  assert.ok(rep.aiApplied && typeof rep.aiApplied === "object", "aiApplied возвращается в report");
  // При отсутствии контактов ИИ не должен назначать fireTargetId на невидимого игрока z1
  assert.notEqual(st.units[1].fireTargetId, "z1", "ИИ без контактов в Known не нацеливается на невидимого игрока");
});
