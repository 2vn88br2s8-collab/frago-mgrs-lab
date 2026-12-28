import test from "node:test";
import assert from "node:assert/strict";

import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { createDoctrineNode } from "../src/doctrine_roe_wra.js";
import { distanceMeters, offsetMeters, describePosition } from "../src/mgrs.js";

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

test("1. getUnitCombatStatus: причины отказа огня (mode, hold_fire, tactical_action, roe, no_ammo, suppressed, range, no_target) и приоритет status", () => {
  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 250, 0);
  const st = TE.createGameState({
    seed: 701,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 31, "z1"), maneuverMode: "contact", detectedEnemyIds: ["r1"] },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 32, "r1") },
    ],
  });

  // Базово: автоогонь разрешён
  let cs = TE.getUnitCombatStatus(st, "z1");
  assert.equal(cs.unitId, "z1");
  assert.equal(cs.suppressionThreshold, 70);
  assert.equal(cs.fire.mode, "auto");
  assert.equal(cs.fire.canFire, true);
  assert.equal(cs.fire.reason, null);
  assert.equal(cs.status, null);

  // Режим stealth -> mode
  st.units[0].maneuverMode = "stealth";
  cs = TE.getUnitCombatStatus(st, "z1");
  assert.equal(cs.fire.mode, "off");
  assert.equal(cs.fire.reason, "mode");
  assert.equal(cs.status, "no_fire");

  // holdFire -> hold_fire
  st.units[0].maneuverMode = "contact";
  st.units[0].holdFire = true;
  cs = TE.getUnitCombatStatus(st, "z1");
  assert.equal(cs.fire.reason, "hold_fire");

  // tacticalAction: recon -> tactical_action
  st.units[0].holdFire = false;
  st.units[0].tacticalAction = "recon";
  cs = TE.getUnitCombatStatus(st, "z1");
  assert.equal(cs.fire.reason, "tactical_action");

  // ROE weapons_hold -> roe
  st.units[0].tacticalAction = null;
  st.doctrine = { zsu: createDoctrineNode({ roe: "weapons_hold" }, "side") };
  cs = TE.getUnitCombatStatus(st, "z1");
  assert.equal(cs.fire.canFire, false);
  assert.equal(cs.fire.reason, "roe");
  assert.equal(cs.status, "no_fire");
  st.doctrine = null;

  // Вне дальности -> range
  st.units[1].position = offsetMeters(ANCHOR, 3000, 0);
  for (const s of st.units[1].soldiers) s.position = { ...st.units[1].position };
  cs = TE.getUnitCombatStatus(st, "z1");
  assert.equal(cs.fire.canFire, false);
  assert.equal(cs.fire.reason, "range");

  // Подавление >= 70 -> suppressed
  st.units[0].suppression = 75;
  cs = TE.getUnitCombatStatus(st, "z1");
  assert.equal(cs.fire.reason, "suppressed");

  // Нет БК -> no_ammo (status: "no_ammo")
  st.units[0].suppression = 0;
  for (const s of st.units[0].soldiers) { s.combat.ammo = { ak74: 0 }; if (s.ammo) s.ammo = 0; }
  st.units[0].ammoRemaining = 0;
  cs = TE.getUnitCombatStatus(st, "z1");
  assert.equal(cs.noAmmo, true);
  assert.equal(cs.fire.reason, "no_ammo");
  assert.equal(cs.status, "no_ammo");

  // Нет связи приоритетнее no_ammo -> status: "no_comms"
  st.units[0].comms = { status: "lost", linked: false, implicit: false };
  cs = TE.getUnitCombatStatus(st, "z1");
  assert.equal(cs.noComms, true);
  assert.equal(cs.status, "no_comms");
});

test("2. buildTurnSummary: учитывает расход БК ответного огня, потери своих, причину отказа и строит enemy только по Known", () => {
  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 250, 0);
  const posRHidden = offsetMeters(ANCHOR, 4000, 0);
  const st = TE.createGameState({
    seed: 702,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 33, "z1") },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 34, "r1") },
      { id: "r_far", name: "РФ-Скрытый", side: "rf", position: posRHidden, soldiers: makeSquad("rf", posRHidden, 35, "rfar") },
    ],
  });
  // Назначаем r1 атаковать z1, чтобы z1 вёл ответный огонь (проверка учёта returnAmmoSpent!)
  st.units[1].fireTargetId = "z1";
  st.units[0].holdFire = false;

  const rep = TE.resolveTurn(st);
  const summaryZsu = TE.buildTurnSummary(st, rep, "zsu");
  assert.equal(summaryZsu.turn, rep.turn);
  assert.equal(summaryZsu.own.length, 1);
  const ownZ = summaryZsu.own[0];
  assert.equal(ownZ.unitId, "z1");
  assert.ok(ownZ.ammoSpent > 0, "учтён расход БК (включая ответный огонь): " + ownZ.ammoSpent);
  assert.equal(typeof ownZ.wounded, "number");
  assert.equal(typeof ownZ.kia, "number");
  assert.equal(typeof ownZ.textRu, "string");

  // Противник: r_far не должен утекать, и в enemy нет полей точных потерь (wounded/kia)
  assert.equal(summaryZsu.enemy.some((e) => e.contactId === "r_far"), false, "невидимый противник не попадает в enemy");
  for (const e of summaryZsu.enemy) {
    assert.equal("wounded" in e, false, "в сводке противника нет точных wounded");
    assert.equal("kia" in e, false, "в сводке противника нет точных kia");
    assert.ok(typeof e.textRu === "string");
  }
});
