import test from "node:test";
import assert from "node:assert/strict";

import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { createDoctrineNode, ROE_MODES } from "../src/doctrine_roe_wra.js";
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
  for (const s of st.units[0].soldiers) { s.weaponId = "ak74"; s.secondaryWeaponId = null; if (s.loadout) { s.loadout.primaryWeaponId = "ak74"; s.loadout.secondaryWeaponId = null; } if (s.equipment) { s.equipment.primaryWeapon = { weaponId: "ak74" }; s.equipment.secondaryWeapon = null; } s.combat.ammo = { ak74: 0 }; s.ammo = 0; }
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

test("3. Свежее подразделение (без инициализации БК): noAmmo=false, status=null; getUnitCombatStatus не мутирует состояние и не расходует RNG", () => {
  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 250, 0);
  const pZ = generatePlatoon({ side: "zsu", templateId: "mechanized_platoon", anchorMgrs: describePosition(posZ).mgrs, seed: 41 });
  const pR = generatePlatoon({ side: "rf", templateId: "mechanized_platoon", anchorMgrs: describePosition(posR).mgrs, seed: 42 });
  // Убираем любые заранее заполненные поля БК, чтобы проверить свежих бойцов
  const freshZ = pZ.soldiers.filter((x) => x.squadId === "sq1").slice(0, 4).map((s) => {
    const c = { ...s, position: { ...posZ } };
    delete c.combat;
    delete c.ammo;
    return c;
  });
  const freshR = pR.soldiers.filter((x) => x.squadId === "sq1").slice(0, 4).map((s) => ({ ...s, position: { ...posR } }));
  const st = TE.createGameState({
    seed: 703,
    aiEnabled: false,
    units: [
      { id: "z_fresh", name: "ЗСУ-Свежий", side: "zsu", position: posZ, soldiers: freshZ, maneuverMode: "contact", detectedEnemyIds: ["r1"] },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: freshR },
    ],
  });

  const beforeUnitJson = JSON.stringify(st.units[0]);
  const beforeRng = st.rng.getState();

  const cs = TE.getUnitCombatStatus(st, "z_fresh");
  assert.equal(cs.noAmmo, false, "свежее подразделение имеет штатный БК");
  assert.equal(cs.fire.canFire, true, "свежее подразделение может вести огонь");
  assert.equal(cs.status, null, "статус не должен быть «Нет БК»");

  assert.equal(JSON.stringify(st.units[0]), beforeUnitJson, "getUnitCombatStatus не мутирует подразделение");
  assert.deepEqual(st.rng.getState(), beforeRng, "getUnitCombatStatus не расходует state.rng");
});

test("4. ROE weapons_hold без цели и побойцовая проверка подавления/морали", () => {
  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 250, 0);
  const st = TE.createGameState({
    seed: 704,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 43, "z1"), maneuverMode: "contact", detectedEnemyIds: [] },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 44, "r1") },
    ],
  });

  // weapons_hold без цели: читает doc.effective.roe и возвращает reason: "roe" с русской меткой из ROE_MODES
  st.doctrine = { zsu: createDoctrineNode({ roe: "weapons_hold" }, "side") };
  let cs = TE.getUnitCombatStatus(st, "z1");
  assert.equal(cs.fire.canFire, false);
  assert.equal(cs.fire.reason, "roe");
  assert.ok(cs.fire.reasonRu.includes(ROE_MODES.weapons_hold.labelRu), "метка из ROE_MODES: " + cs.fire.reasonRu);
  st.doctrine = null;

  // Побойцовая проверка подавления и морали: если один боец подавлен/сломлен, а остальные могут стрелять — подразделение может вести огонь
  st.units[0].detectedEnemyIds = ["r1"];
  st.units[0].suppression = 0;
  st.units[0].soldiers[0].statuses = { ...(st.units[0].soldiers[0].statuses || {}), suppression: 90, morale: 5 };
  for (let i = 1; i < st.units[0].soldiers.length; i++) {
    st.units[0].soldiers[i].statuses = { ...(st.units[0].soldiers[i].statuses || {}), suppression: 10, morale: 90 };
  }
  cs = TE.getUnitCombatStatus(st, "z1");
  assert.equal(cs.suppression, 90, "шкала подавления показывает максимум");
  assert.equal(cs.fire.canFire, true, "подразделение может стрелять, пока часть бойцов не подавлена");

  // Если подавлены все бойцы — тогда suppressed
  for (const s of st.units[0].soldiers) s.statuses = { ...(s.statuses || {}), suppression: 85 };
  cs = TE.getUnitCombatStatus(st, "z1");
  assert.equal(cs.fire.canFire, false);
  assert.equal(cs.fire.reason, "suppressed");
});

test("5. buildTurnSummary берёт имя контакта из c.name", () => {
  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 200, 0);
  const st = TE.createGameState({
    seed: 705,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 45, "z1") },
      { id: "r1", name: "Отделение РФ-Альфа", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 46, "r1"), holdFire: true },
    ],
  });
  const rep = TE.resolveTurn(st);
  const sum = TE.buildTurnSummary(st, rep, "zsu");
  const c = sum.enemy.find((e) => e.contactLevel === "identified");
  if (c) {
    assert.equal(c.labelRu, "Отделение РФ-Альфа", "имя опознанного контакта взято из c.name");
  }
});

test("6. soldierWeaponsReadOnly соответствует weaponsForSoldier: pm_pistol не даёт ложный БК, extraWeapons учитываются", () => {
  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 250, 0);
  const st = TE.createGameState({
    seed: 706,
    aiEnabled: false,
    units: [
      {
        id: "z_pistol",
        name: "ЗСУ-Пистолет",
        side: "zsu",
        position: posZ,
        maneuverMode: "contact",
        detectedEnemyIds: ["r1"],
        soldiers: [
          {
            id: "z_p1",
            alive: true,
            position: { ...posZ },
            weaponId: "ak74",
            secondaryWeaponId: "pm_pistol",
            combat: { ammo: { ak74: 0 } },
          },
        ],
      },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 51, "r1") },
    ],
  });

  // Основное пусто, вторичное — pm_pistol (игнорируется в weaponsForSoldier) => noAmmo: true
  let cs = TE.getUnitCombatStatus(st, "z_pistol");
  assert.equal(cs.noAmmo, true, "pm_pistol не должен считаться доступным БК при пустом основном оружии");
  assert.equal(cs.status, "no_ammo");

  // Добавляем extraWeapons (rpg7) с БК => noAmmo: false
  st.units[0].soldiers[0].extraWeapons = ["rpg7"];
  cs = TE.getUnitCombatStatus(st, "z_pistol");
  assert.equal(cs.noAmmo, false, "extraWeapons учитываются в проверке БК");
  assert.equal(cs.fire.canFire, true);
});
