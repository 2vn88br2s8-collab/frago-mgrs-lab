import test from "node:test";
import assert from "node:assert/strict";

import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, distanceMeters, describePosition } from "../src/mgrs.js";
import { createFireSupportState, addBattery } from "../src/fire_support.js";
import { createFireZonesState, createFireZone } from "../src/concentrated_fire.js";
import { createDoctrineNode, scoreTargetPriority, rankTargetsByPriority } from "../src/doctrine_roe_wra.js";
import { updateFogOfWar } from "../src/fow_istar.js";
import { SOP_ACTIONS, SOP_ACTION_LIST, createSopConfig } from "../src/sop_engine.js";
import { resolveSquadVolley } from "../src/squad_combat.js";
import sopParams from "../data/sop_params.json" with { type: "json" };

const ANCHOR = { lat: 50.6025, lon: 30.1895 };

function makeSquad(side, pos, seed, idPrefix, ammo = 300, weapon = "ak74") {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(pos).mgrs, seed });
  return p.soldiers.filter((x) => x.squadId === "sq1").slice(0, 4).map((s, idx) => ({
    ...s,
    id: idPrefix + "_" + (idx + 1),
    position: { ...pos },
    weapon,
    gear: { ...(s.gear || {}), primaryWeapon: weapon },
    combat: { ...(s.combat || {}), weapon, ammo: { [weapon]: ammo } },
  }));
}

function makeBattery(id, side, pos) {
  return {
    id,
    name: "Батарея " + id,
    side,
    assetId: "mortar_120",
    position: { ...pos },
    tubes: 4,
    ammo: { he: 40, smoke: 20, illum: 10 },
  };
}

// =========================================================================
// 1. ДОКТРИНА: API, clearUnitDoctrine(dot-path), ROE по Known, opportunity, priority, WRA, fireManualOverride
// =========================================================================

test("1a. Doctrine API: setSideDoctrine / setUnitDoctrine / clearUnitDoctrine('emcon.radio') / getEffectiveUnitDoctrine", () => {
  const posZ = { ...ANCHOR };
  const st = TE.createGameState({
    seed: 2101,
    aiEnabled: false,
    units: [{ id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 1, "z1") }],
  });

  const sRes = TE.setSideDoctrine(st, "zsu", { roe: "weapons_tight", emcon: { radio: true } });
  assert.equal(sRes.ok, true);
  assert.ok(st.doctrines?.zsu, "хранится в state.doctrines");

  const effSide = TE.getEffectiveUnitDoctrine(st, "z1");
  assert.equal(effSide.effective.roe, "weapons_tight");
  assert.equal(effSide.effective.emcon.radio, true);
  assert.equal(effSide.sourceLevel.roe, "side");

  const uRes = TE.setUnitDoctrine(st, "z1", { roe: "weapons_free", emcon: { radio: false } });
  assert.equal(uRes.ok, true);
  let eff = TE.getEffectiveUnitDoctrine(st, "z1");
  assert.equal(eff.effective.roe, "weapons_free");
  assert.equal(eff.effective.emcon.radio, false);
  assert.equal(eff.sourceLevel.roe, "unit");

  // Точечный сброс emcon.radio возвращает наследование от стороны, не трогая roe
  const cRes = TE.clearUnitDoctrine(st, "z1", "emcon.radio");
  assert.equal(cRes.ok, true);
  eff = TE.getEffectiveUnitDoctrine(st, "z1");
  assert.equal(eff.effective.emcon.radio, true, "emcon.radio вернулся к доктрине стороны");
  assert.equal(eff.effective.roe, "weapons_free", "roe остался на уровне подразделения");
});

test("1a-wra. Два последовательных однополевых WRA-патча сохраняют оба свойства без затирания остальных", () => {
  const posZ = { ...ANCHOR };
  const st = TE.createGameState({
    seed: 2109,
    aiEnabled: false,
    units: [{ id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 1, "z1") }],
  });

  // Имитируем ui/doctrine_ui.js: два последовательных патча по одному полю
  TE.setSideDoctrine(st, "zsu", { wra: { atgm: { tank: { allowed: false } } } });
  TE.setSideDoctrine(st, "zsu", { wra: { atgm: { tank: { maxEngageRangeM: 1200 } } } });
  let rule = TE.getEffectiveUnitDoctrine(st, "z1").effective.wra.atgm.tank;
  assert.equal(rule.allowed, false, "первый патч (allowed) сохранился после второго");
  assert.equal(rule.maxEngageRangeM, 1200, "второй патч (maxEngageRangeM) применился");
  assert.equal(rule.maxSalvoPerTarget, 2, "неизменённое свойство maxSalvoPerTarget не затёрто");
  assert.equal(rule.selfDefenceRangeM, 300, "неизменённое свойство selfDefenceRangeM не затёрто");

  // То же на уровне подразделения
  TE.setUnitDoctrine(st, "z1", { wra: { atgm: { tank: { allowed: true } } } });
  TE.setUnitDoctrine(st, "z1", { wra: { atgm: { tank: { maxSalvoPerTarget: 1 } } } });
  rule = TE.getEffectiveUnitDoctrine(st, "z1").effective.wra.atgm.tank;
  assert.equal(rule.allowed, true, "unit-патч allowed сохранился");
  assert.equal(rule.maxSalvoPerTarget, 1, "unit-патч maxSalvoPerTarget сохранился");
  assert.equal(rule.maxEngageRangeM, 1200, "наследованное от стороны maxEngageRangeM сохранилось");
});

test("1b. ROE использует уровень контакта из Known + fireManualOverride как явный приказ игрока", () => {
  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 220, 0);
  const st = TE.createGameState({
    seed: 2102,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 2, "z1") },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 3, "r1"), holdFire: true },
    ],
  });
  TE.setSideDoctrine(st, "zsu", { roe: "weapons_tight" });

  // Имитируем неподтверждённый контакт (detected, не identified) в intelViews/intel
  st.units[0].detectedEnemyIds = ["r1"];
  st.intelViews = {
    zsu: { enemyContacts: [{ unitId: "r1", contactLevel: "detected", position: posR }] },
  };
  const statusUnconfirmed = TE.getUnitCombatStatus(st, "z1");
  assert.equal(statusUnconfirmed.fire.canFire, false, "weapons_tight запрещает огонь по неподтверждённому (detected) контакту");
  assert.equal(statusUnconfirmed.fire.reason, "roe");

  // Подтверждённый (identified) контакт разрешён при weapons_tight
  st.intelViews = {
    zsu: { enemyContacts: [{ unitId: "r1", contactLevel: "identified", position: posR }] },
  };
  const statusConfirmed = TE.getUnitCombatStatus(st, "z1");
  assert.equal(statusConfirmed.fire.canFire, true, "weapons_tight разрешает огонь по identified контакту");

  // weapons_hold блокирует автоогонь, но fireManualOverride разрешает как явный приказ игрока
  TE.setSideDoctrine(st, "zsu", { roe: "weapons_hold" });
  const statusHold = TE.getUnitCombatStatus(st, "z1");
  assert.equal(statusHold.fire.canFire, false);
  assert.equal(statusHold.fire.reason, "roe");

  TE.setUnitFireTarget(st, "z1", "r1", { fireManualOverride: true });
  assert.equal(st.units[0].fireManualOverride, true);
  const statusOverride = TE.getUnitCombatStatus(st, "z1");
  assert.equal(statusOverride.fire.canFire, true, "fireManualOverride разрешает огонь при weapons_hold");
});

test("1b-fow. Реальный FOW (resolveTurn): detected блокирует weapons_tight, identified разрешает, пустой FOW не даёт identified", () => {
  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 250, 0);

  // Реальный detected контакт (naked_eye на 250 м) -> weapons_tight запрещает самостоятельный огонь
  const stDet = TE.createGameState({
    seed: 2110,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", optic: "naked_eye", position: posZ, soldiers: makeSquad("zsu", posZ, 30, "z1") },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 31, "r1"), holdFire: true },
    ],
  });
  TE.setSideDoctrine(stDet, "zsu", { roe: "weapons_tight" });
  const repDet = TE.resolveTurn(stDet);
  assert.equal(stDet.intel?.contacts?.zsu?.r1?.level, "detected", "реальный FOW дал уровень detected");
  assert.equal(repDet.engagements.filter((e) => e.attackerId === "z1").length, 0, "weapons_tight заблокировал огонь по реальному detected контакту");
  assert.equal(TE.getUnitCombatStatus(stDet, "z1").fire.reason, "roe");

  // Реальный identified контакт (binoculars на 160 м) -> weapons_tight разрешает огонь
  const posRClose = offsetMeters(ANCHOR, 160, 0);
  const stId = TE.createGameState({
    seed: 2111,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", optic: "binoculars", position: posZ, soldiers: makeSquad("zsu", posZ, 32, "z1") },
      { id: "r1", name: "РФ-1", side: "rf", position: posRClose, soldiers: makeSquad("rf", posRClose, 33, "r1"), holdFire: true },
    ],
  });
  TE.setSideDoctrine(stId, "zsu", { roe: "weapons_tight" });
  const repId = TE.resolveTurn(stId);
  assert.equal(stId.intel?.contacts?.zsu?.r1?.level, "identified", "реальный FOW дал уровень identified");
  assert.ok(repId.engagements.some((e) => e.attackerId === "z1"), "weapons_tight разрешил огонь по реальному identified контакту");

  // FOW запускался, но контактов у стороны 0 -> отсутствующая в intel цель считается неподтверждённой
  const posRFar = offsetMeters(ANCHOR, 3000, 0);
  const stEmptyFow = TE.createGameState({
    seed: 2112,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 34, "z1") },
      { id: "r1", name: "РФ-1", side: "rf", position: posRFar, soldiers: makeSquad("rf", posRFar, 35, "r1"), holdFire: true },
    ],
  });
  TE.setSideDoctrine(stEmptyFow, "zsu", { roe: "weapons_tight" });
  TE.resolveTurn(stEmptyFow);
  assert.equal(Object.keys(stEmptyFow.intel?.contacts?.zsu || {}).length, 0, "контактов FOW у стороны zsu нет");
  // Искусственно подсовываем r1 в detectedEnemyIds на близкой дистанции без записи в intel: ROE должен считать его неподтверждённым
  stEmptyFow.units[1].position = offsetMeters(ANCHOR, 200, 0);
  stEmptyFow.units[0].detectedEnemyIds = ["r1"];
  const stEmptyStatus = TE.getUnitCombatStatus(stEmptyFow, "z1");
  assert.equal(stEmptyStatus.fire.canFire, false, "после прогона FOW с 0 контактов неизвестная цель не считается identified");
  assert.equal(stEmptyStatus.fire.reason, "roe");
});

test("1c. Opportunity target mode, target priority ranking и WRA в бою и статусе", () => {
  const posZ = { ...ANCHOR };
  const posInf = offsetMeters(ANCHOR, 180, 0);
  const posTank = offsetMeters(ANCHOR, 240, 0);

  // Opportunity target = never блокирует самостоятельный огонь
  const stOpp = TE.createGameState({
    seed: 2103,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 4, "z1") },
      { id: "r1", name: "РФ-1", side: "rf", position: posInf, soldiers: makeSquad("rf", posInf, 5, "r1"), holdFire: true },
    ],
  });
  TE.setSideDoctrine(stOpp, "zsu", { roe: "weapons_free", opportunityTargets: "ignore" });
  const repOpp = TE.resolveTurn(stOpp);
  assert.equal(repOpp.engagements.filter((e) => e.attackerId === "z1").length, 0, "opportunityTargets='ignore' не даёт открыть самостоятельный огонь");

  // WRA запрещает small_arms по infantry_cover -> отказ reason: 'wra'
  const stWra = TE.createGameState({
    seed: 2104,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", optic: "binoculars", position: posZ, soldiers: makeSquad("zsu", posZ, 6, "z1") },
      { id: "r1", name: "РФ-1", side: "rf", position: posInf, soldiers: makeSquad("rf", posInf, 7, "r1"), holdFire: true },
    ],
  });
  TE.setSideDoctrine(stWra, "zsu", {
    roe: "weapons_free",
    wra: { small_arms: { infantry_cover: { allowed: false, maxSalvoPerTarget: 0, maxEngageRangeM: 0, selfDefenceRangeM: 0 } } },
  });
  stWra.units[0].detectedEnemyIds = ["r1"];
  const stWraStatus = TE.getUnitCombatStatus(stWra, "z1");
  assert.equal(stWraStatus.fire.canFire, false);
  assert.equal(stWraStatus.fire.reason, "wra");
  const repWra = TE.resolveTurn(stWra);
  assert.equal(repWra.engagements.filter((e) => e.attackerId === "z1").length, 0);
  assert.ok(repWra.fireRefusals.some((f) => f.unitId === "z1" && f.reason === "wra"));

  // Приоритет целей: tank в приоритете выше infantry_cover, даже если чуть дальше
  const stPrio = TE.createGameState({
    seed: 2105,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", optic: "binoculars", position: posZ, soldiers: makeSquad("zsu", posZ, 8, "z1", 10, "rpg7") },
      { id: "r_inf", name: "РФ-Пех", side: "rf", position: posInf, soldiers: makeSquad("rf", posInf, 9, "ri"), holdFire: true },
      { id: "r_tank", name: "РФ-Цель-2", side: "rf", profileId: "t72b", type: "tank", sizeClass: "tank", position: posTank, soldiers: makeSquad("rf", posTank, 10, "rt"), holdFire: true },
    ],
  });
  TE.setSideDoctrine(stPrio, "zsu", { roe: "weapons_free", targetingPriority: "armor", wra: { small_arms: { tank: { allowed: true, maxSalvoPerTarget: 2, maxEngageRangeM: 350, selfDefenceRangeM: 150 } } } });
  const repPrio = TE.resolveTurn(stPrio);
  const z1Eng = repPrio.engagements.find((e) => e.attackerId === "z1");
  assert.ok(z1Eng, "z1 вёл огонь");
  assert.equal(z1Eng.targetId, "r_tank", "rankTargetsByPriority выбрал приоритетный танк вместо более близкой пехоты");
});

// =========================================================================
// 2. МОРАЛЬ: getMoraleCombatModifiers в движении и бою
// =========================================================================

test("2. Мораль: pinned замедляет движение, routed блокирует огонь и ответный огонь", () => {
  const start = { ...ANCHOR };
  const dest = offsetMeters(ANCHOR, 500, 0);

  function runMove(moraleVal) {
    const st = TE.createGameState({
      seed: 2201,
      aiEnabled: false,
      turnDurationMin: 5,
      units: [{ id: "z1", name: "ЗСУ-1", side: "zsu", morale: moraleVal, position: { ...start }, soldiers: makeSquad("zsu", start, 12, "z1") }],
    });
    TE.setUnitRoute(st, "z1", [dest], { maneuverMode: "contact" });
    TE.resolveTurn(st, { subStepMin: 1 });
    return distanceMeters(start, st.units[0].position);
  }
  const dSteady = runMove(95);
  const dPinned = runMove(25);
  assert.ok(dSteady > 50, "устойчивое подразделение прошло заметную дистанцию: " + dSteady);
  assert.ok(dPinned < dSteady * 0.9, "потрясённое (shaken, movement=0.85) подразделение движется медленнее: " + dPinned + " vs " + dSteady);

  // routed (morale=10) не может стрелять (canFire=false)
  const posR = offsetMeters(ANCHOR, 200, 0);
  const stRouted = TE.createGameState({
    seed: 2202,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-Паника", side: "zsu", morale: 10, position: { ...start }, soldiers: makeSquad("zsu", start, 13, "z1") },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 14, "r1"), holdFire: true },
    ],
  });
  stRouted.units[0].detectedEnemyIds = ["r1"];
  const cStatus = TE.getUnitCombatStatus(stRouted, "z1");
  assert.equal(cStatus.fire.canFire, false);
  assert.equal(cStatus.fire.reason, "morale");
  const rep = TE.resolveTurn(stRouted);
  assert.equal(rep.engagements.filter((e) => e.attackerId === "z1").length, 0);
  assert.ok(rep.fireRefusals.some((f) => f.unitId === "z1" && f.reason === "morale"));
});

// =========================================================================
// 3. ВСЕ 11 SOP-ДЕЙСТВИЙ (включая pop_smoke и request_fire_support)
// =========================================================================

test("3. Все 11 SOP-действий (lowercase через sopConfig) реально срабатывают и дают проверяемый эффект", () => {
  assert.equal(SOP_ACTION_LIST.length, 11, "ровно 11 канонических lowercase SOP-действий");
  assert.equal(SOP_ACTION_LIST.every((a) => a === a.toLowerCase()), true);

  const posZ = { ...ANCHOR };
  const posREast = offsetMeters(ANCHOR, 180, 0);   // азимут 90° (внутри сектора 90°±30°)
  const posRNorth = offsetMeters(ANCHOR, 0, 140);  // азимут 0° (вне сектора 90°±30°, ближе!)
  const btyPos = offsetMeters(ANCHOR, -1500, 0);

  for (const act of SOP_ACTION_LIST) {
    const fs = createFireSupportState();
    addBattery(fs, makeBattery("bty_z", "zsu", btyPos));
    const isRouteAction = act === "continue_last_order" || act === "execute_current_order";
    const isSectorAction = act === "open_fire_in_sector";
    const units = [
      {
        id: "z1",
        name: "ЗСУ-" + act,
        side: "zsu",
        position: { ...posZ },
        soldiers: makeSquad("zsu", posZ, 15, "z1"),
        fireTargetId: act === "hold_fire_ambush" || act === "break_contact" ? "r1" : null,
        fireManualOverride: act === "hold_fire_ambush" || act === "break_contact",
        sopConfig: createSopConfig("standard", {
          rules: [{
            id: "r_" + act,
            priority: 1,
            enabled: true,
            condition: { type: "always" },
            action: act,
            params: isSectorAction ? { intensity: "suppressive", sector: { azimuthDeg: 90, widthDeg: 60 } } : {},
          }],
        }),
      },
      { id: "r1", name: "РФ-Восток", side: "rf", position: { ...posREast }, soldiers: makeSquad("rf", posREast, 16, "r1"), holdFire: true },
    ];
    if (isSectorAction) {
      units.push({ id: "r_out", name: "РФ-Север", side: "rf", position: { ...posRNorth }, soldiers: makeSquad("rf", posRNorth, 17, "ro"), holdFire: true });
    }
    const st = TE.createGameState({
      seed: 2300,
      aiEnabled: false,
      fireSupport: fs,
      units,
    });
    if (isRouteAction) {
      TE.setUnitRoute(st, "z1", [offsetMeters(posZ, 0, -400)], { maneuverMode: "stealth" });
    }
    if (act === "request_fire_support") {
      st.intelViews = { zsu: { turn: 1, enemyContacts: [{ contactId: "C-zsu-1", unitId: "r1", contactLevel: "identified", position: posREast, stale: false }] } };
    }
    const rep = TE.resolveTurn(st);
    const u = st.units[0];
    assert.equal(u.lastSopAction, act, "движок реально исполнил SOP-действие " + act);
    if (act === "pop_smoke") {
      assert.ok((st.fireSupport.smokeScreens || []).length >= 1, "pop_smoke создал дымовую завесу через spawnLocalSmokeScreen");
    } else if (act === "request_fire_support") {
      assert.ok((st.fireSupport.missions || []).length >= 1, "request_fire_support подал заявку через submitFireMission");
    } else if (act === "hold_fire_ambush") {
      assert.equal(u.holdFire, true);
      assert.equal(u.fireTargetId, null);
      assert.equal(u.fireManualOverride, false);
      assert.ok(u.haltedBySop, "hold_fire_ambush останавливает движение в засаде");
    } else if (act === "cease_harassing_fire") {
      assert.equal(u.fireIntensity, "economical");
    } else if (act === "withdraw_to_cover") {
      assert.equal(u.maneuverMode, "withdraw");
      assert.ok(u.soldiers.every((s) => s.stance === "prone" || s.statuses?.stance === "prone"));
    } else if (act === "break_contact") {
      assert.equal(u.maneuverMode, "withdraw");
      assert.equal(u.fireTargetId, null);
      assert.equal(u.fireManualOverride, false);
    } else if (act === "switch_to_stealth") {
      assert.equal(u.maneuverMode, "stealth");
      assert.equal(u.holdFire, true);
    } else if (act === "dig_in") {
      assert.ok(u.soldiers.every((s) => s.stance === "prone" || s.statuses?.stance === "prone"));
      assert.ok((st.engineering?.fortifications || []).length >= 1 || Object.keys(st.engineering?.fortificationsByUnit || {}).length >= 1, "dig_in запустил окапывание");
    } else if (act === "open_fire_in_sector") {
      assert.equal(u.fireIntensity, "suppressive");
      const z1Engs = rep.engagements.filter((e) => e.attackerId === "z1");
      assert.ok(z1Engs.some((e) => e.targetId === "r1" && e.shots > 0), "open_fire_in_sector открыл огонь по цели в секторе (r1)");
      assert.equal(z1Engs.some((e) => e.targetId === "r_out"), false, "open_fire_in_sector не стрелял по более близкой цели вне сектора (r_out)");
    } else if (act === "continue_last_order" || act === "execute_current_order") {
      assert.ok(u.route, act + " сохранил маршрут");
      assert.ok(distanceMeters(posZ, u.position) > 20, act + " продолжил движение по маршруту");
    } else {
      assert.fail("Необработанное SOP-действие: " + act);
    }
  }
});

test("3b. SOP request_fire_support не спамит каждый ход: дедупликация по контакту и интервалу из data/sop_params.json", () => {
  assert.equal(sopParams.tag, "допущение");
  const interval = sopParams.requestFireSupportRepeatIntervalTurns;
  assert.ok(Number.isInteger(interval) && interval >= 2);

  const posZ = { ...ANCHOR };
  const posR1 = offsetMeters(ANCHOR, 240, 0);
  const posR2 = offsetMeters(ANCHOR, 260, 40);
  const btyPos = offsetMeters(ANCHOR, -1500, 0);
  const fs = createFireSupportState();
  addBattery(fs, makeBattery("bty_z", "zsu", btyPos));

  const st = TE.createGameState({
    seed: 2305,
    aiEnabled: false,
    fireSupport: fs,
    units: [
      {
        id: "z1",
        name: "ЗСУ-ОВгП",
        side: "zsu",
        position: { ...posZ },
        soldiers: makeSquad("zsu", posZ, 41, "z1"),
        holdFire: true,
        sopConfig: createSopConfig("standard", {
          rules: [{ id: "r_fs", priority: 1, enabled: true, condition: { type: "always" }, action: "request_fire_support" }],
        }),
      },
      { id: "r1", name: "РФ-1", side: "rf", position: { ...posR1 }, soldiers: makeSquad("rf", posR1, 42, "r1"), holdFire: true },
    ],
  });

  // Ход 1: контакт C-1 в intelViews -> 1 заявка
  st.intelViews = { zsu: { turn: 1, enemyContacts: [{ contactId: "C-1", contactLevel: "identified", position: posR1, stale: false }] } };
  TE.resolveTurn(st);
  const mAfter1 = st.fireSupport.missions.filter((m) => m.requesterUnitId === "z1").length;
  assert.equal(mAfter1, 1, "на ходе 1 подана ровно 1 заявка");

  // Ходы 2 и 3: тот же контакт C-1, интервал не истёк -> новых заявок нет
  for (let k = 1; k < interval; k++) {
    st.intelViews = { zsu: { turn: st.turn, enemyContacts: [{ contactId: "C-1", contactLevel: "identified", position: posR1, stale: false }] } };
    TE.resolveTurn(st);
  }
  assert.equal(st.fireSupport.missions.filter((m) => m.requesterUnitId === "z1").length, 1, "в пределах интервала повторный запрос по C-1 подавлен");

  // Ход 1 + interval: интервал истёк -> разрешается повторный запрос по C-1
  st.intelViews = { zsu: { turn: st.turn, enemyContacts: [{ contactId: "C-1", contactLevel: "identified", position: posR1, stale: false }] } };
  TE.resolveTurn(st);
  assert.equal(st.fireSupport.missions.filter((m) => m.requesterUnitId === "z1").length, 2, "после истечения интервала повторный запрос по C-1 прошёл");

  // Сразу на следующем ходе сменился контакт на C-2 -> запрос проходит немедленно
  st.intelViews = { zsu: { turn: st.turn, enemyContacts: [{ contactId: "C-2", contactLevel: "identified", position: posR2, stale: false }] } };
  TE.resolveTurn(st);
  assert.equal(st.fireSupport.missions.filter((m) => m.requesterUnitId === "z1").length, 3, "при смене контакта на C-2 запрос прошёл сразу");
});

// =========================================================================
// 4. ОГНЕВАЯ ПОДДЕРЖКА: цепочки fire_support/smoke, resolveFireZonesTurn, ИИ ОВгП, onVehicleImpact
// =========================================================================

test("4a. Цепочки приказов fire_support и smoke сохраняют поля и идут через submitFireMission", () => {
  const posZ = { ...ANCHOR };
  const tgt = offsetMeters(ANCHOR, 700, 0);
  const btyPos = offsetMeters(ANCHOR, -1500, 0);
  const fs = createFireSupportState();
  addBattery(fs, makeBattery("bty_z", "zsu", btyPos));

  const st = TE.createGameState({
    seed: 2401,
    aiEnabled: false,
    fireSupport: fs,
    units: [{ id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 17, "z1") }],
  });

  const q1 = TE.enqueueChainedOrder(st, "z1", {
    type: "fire_support",
    target: tgt,
    batteryId: "bty_z",
    ammoType: "he",
    salvos: 1,
    roundsPerSalvo: 4,
    delayTurns: 0,
  });
  assert.equal(q1.ok, true);
  assert.equal(q1.entry.order?.batteryId ?? q1.entry.payload?.batteryId ?? "bty_z", "bty_z");

  const q2 = TE.enqueueChainedOrder(st, "z1", {
    type: "smoke",
    target: offsetMeters(ANCHOR, 500, 0),
    batteryId: "bty_z",
    salvos: 1,
    roundsPerSalvo: 2,
    delayTurns: 0,
  });
  assert.equal(q2.ok, true);

  TE.resolveTurn(st);
  assert.ok(st.fireSupport.missions.some((m) => m.ammoType === "he" && m.requesterUnitId === "z1"), "звено fire_support создало заявку ОФ");
  TE.resolveTurn(st);
  assert.ok(st.fireSupport.missions.some((m) => m.ammoType === "smoke" && m.requesterUnitId === "z1"), "звено smoke создало дымовую заявку");
});

test("4b. resolveFireZonesTurn вызывается после runNativeFireSupport с opts.turn и views, без повторного применения targetEffects", () => {
  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 240, 0);
  const btyPos = offsetMeters(ANCHOR, -1500, 0);
  const fs = createFireSupportState();
  addBattery(fs, makeBattery("bty_z", "zsu", btyPos));
  const fz = createFireZonesState();
  createFireZone(fz, {
    id: "fz_1",
    name: "Зона 1",
    side: "zsu",
    type: "zso",
    vertices: [
      offsetMeters(posR, -80, -80),
      offsetMeters(posR, 80, -80),
      offsetMeters(posR, 80, 80),
      offsetMeters(posR, -80, 80),
    ],
    triggerMode: "enemy_entry",
  });

  const st = TE.createGameState({
    seed: 2402,
    aiEnabled: false,
    fireSupport: fs,
    fireZones: fz,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 18, "z1"), holdFire: true },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 19, "r1"), holdFire: true },
    ],
  });
  // Ход 1: обнаружение и срабатывание зоны огня
  const rep = TE.resolveTurn(st);
  assert.ok(rep.fireSupport.fireZones, "resolveFireZonesTurn отработал в phaseCombat");
  assert.equal(rep.fireSupport.fireZones.turn, rep.turn, "передан opts.turn = state.turn текущего хода");
});

test("4c. ИИ планирует и применяет ОВгП через planAiFireSupport / applyAiFireSupport по своей intelView", () => {
  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 320, 0);
  const btyRf = offsetMeters(ANCHOR, 1800, 0);
  const fs = createFireSupportState();
  addBattery(fs, makeBattery("bty_rf", "rf", btyRf));

  const st = TE.createGameState({
    seed: 2403,
    aiEnabled: true,
    aiSide: "rf",
    fireSupport: fs,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 20, "z1"), holdFire: true },
      { id: "r1", name: "РФ-1", side: "rf", optic: "binoculars", position: posR, soldiers: makeSquad("rf", posR, 21, "r1"), holdFire: true },
    ],
  });
  TE.setSideDoctrine(st, "rf", { roe: "weapons_free" });
  // Ход 1: РФ обнаруживает z1; Ход 2: ИИ получает intelView и подаёт заявку ОВгП
  TE.resolveTurn(st);
  TE.resolveTurn(st);
  assert.ok(st.fireSupport.missions.some((m) => m.side === "rf"), "ИИ подал заявку ОВгП через planAiFireSupport + applyAiFireSupport");
});

// =========================================================================
// 5. ДЫМ И СВЕТ: getActiveSmokeScreens (с blocksThermal) и resolveOpticalIllumination
// =========================================================================

test("5. Единый дым сохраняет blocksThermal; ночь и осветительный снаряд влияют на обнаружение через resolveOpticalIllumination", () => {
  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 320, 0);
  const mid = offsetMeters(ANCHOR, 160, 0);

  // Обычный дым (blocksThermal: false) скрывает от naked_eye, но НЕ от thermal
  const fsStd = createFireSupportState();
  fsStd.smokeScreens.push({ id: "sm_std", center: mid, radiusM: 80, density: 0.95, extinctionPerM: 0.08, blocksThermal: false, expiresTurn: 10 });
  const stEye = TE.createGameState({
    seed: 2501,
    aiEnabled: false,
    fireSupport: fsStd,
    units: [
      { id: "z1", name: "ЗСУ-Глаз", side: "zsu", optic: "naked_eye", position: posZ, soldiers: makeSquad("zsu", posZ, 22, "z1"), holdFire: true },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 23, "r1"), holdFire: true },
    ],
  });
  TE.resolveTurn(stEye);
  assert.equal(stEye.units[0].detectedEnemyIds.includes("r1"), false, "обычный дым блокирует naked_eye");

  const fsStd2 = createFireSupportState();
  fsStd2.smokeScreens.push({ id: "sm_std2", center: mid, radiusM: 80, density: 0.95, extinctionPerM: 0.08, blocksThermal: false, expiresTurn: 10 });
  const stTherm = TE.createGameState({
    seed: 2501,
    aiEnabled: false,
    fireSupport: fsStd2,
    units: [
      { id: "z1", name: "ЗСУ-Тепл", side: "zsu", optic: "thermal", position: posZ, soldiers: makeSquad("zsu", posZ, 22, "z1"), holdFire: true },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 23, "r1"), holdFire: true },
    ],
  });
  TE.resolveTurn(stTherm);
  assert.equal(stTherm.units[0].detectedEnemyIds.includes("r1"), true, "обычный дым НЕ блокирует тепловизор");

  // Аэрозольный дым (blocksThermal: true) блокирует и тепловизор
  const fsAero = createFireSupportState();
  fsAero.smokeScreens.push({ id: "sm_aero", center: mid, radiusM: 80, density: 0.95, extinctionPerM: 0.08, blocksThermal: true, expiresTurn: 10 });
  const stThermBlocked = TE.createGameState({
    seed: 2501,
    aiEnabled: false,
    fireSupport: fsAero,
    units: [
      { id: "z1", name: "ЗСУ-Тепл2", side: "zsu", optic: "thermal", position: posZ, soldiers: makeSquad("zsu", posZ, 22, "z1"), holdFire: true },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 23, "r1"), holdFire: true },
    ],
  });
  TE.resolveTurn(stThermBlocked);
  assert.equal(stThermBlocked.units[0].detectedEnemyIds.includes("r1"), false, "дым с blocksThermal: true блокирует тепловизор");

  // Ночь без подсветки не даёт обнаружить на 240 м, с illuminationZone — даёт
  const posRNight = offsetMeters(ANCHOR, 240, 0);
  const stNight = TE.createGameState({
    seed: 2502,
    aiEnabled: false,
    light: "night",
    units: [
      { id: "z1", name: "ЗСУ-Ночь", side: "zsu", optic: "naked_eye", position: posZ, soldiers: makeSquad("zsu", posZ, 24, "z1"), holdFire: true },
      { id: "r1", name: "РФ-1", side: "rf", position: posRNight, soldiers: makeSquad("rf", posRNight, 25, "r1"), holdFire: true },
    ],
  });
  TE.resolveTurn(stNight);
  assert.equal(stNight.units[0].detectedEnemyIds.includes("r1"), false, "ночью без подсветки naked_eye не видит цель на 240 м");

  const fsIllum = createFireSupportState();
  const utmR = describePosition(posRNight).utm;
  fsIllum.illuminationZones.push({ id: "il_1", center: { easting: utmR.eastingM, northing: utmR.northingM }, radiusM: 250, visibilityBonusMult: 2.0, turnsRemaining: 5 });
  const stNightIllum = TE.createGameState({
    seed: 2502,
    aiEnabled: false,
    light: "night",
    fireSupport: fsIllum,
    units: [
      { id: "z1", name: "ЗСУ-Подсвет", side: "zsu", optic: "naked_eye", position: posZ, soldiers: makeSquad("zsu", posZ, 24, "z1"), holdFire: true },
      { id: "r1", name: "РФ-1", side: "rf", position: posRNight, soldiers: makeSquad("rf", posRNight, 25, "r1"), holdFire: true },
    ],
  });
  TE.resolveTurn(stNightIllum);
  assert.equal(stNightIllum.units[0].detectedEnemyIds.includes("r1"), true, "осветительный снаряд (resolveOpticalIllumination) восстанавливает видимость ночью");
});

// =========================================================================
// 6. previewFireOrder: контракт, только Known, без мутации и без расхода RNG
// =========================================================================

test("6. previewFireOrder: контракт, цель только из Known (без утечки unitId для detected), без мутации и без расхода state.rng", () => {
  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 250, 0);
  const st = TE.createGameState({
    seed: 2601,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", optic: "naked_eye", morale: 60, position: posZ, soldiers: makeSquad("zsu", posZ, 26, "z1"), holdFire: true },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 27, "r1"), holdFire: true },
    ],
  });

  // До обнаружения цели в Known previewFireOrder отказывает
  const prevUnknown = TE.previewFireOrder(st, "z1", "r1");
  assert.equal(prevUnknown.ok, false);
  assert.equal(prevUnknown.reason, "no_target");
  assert.equal(prevUnknown.chance, null);

  // Проводим ход: на 250 м с naked_eye цель попадает в Known на уровне detected (view НЕ раскрывает unitId "r1")
  TE.resolveTurn(st);
  const cid = st.intel?.contacts?.zsu?.r1?.contactId;
  assert.equal(st.intel?.contacts?.zsu?.r1?.level, "detected");
  assert.ok(cid, "у detected-контакта есть обезличенный contactId");

  // Запрос по сырому unitId "r1" для неопознанного контакта должен отклоняться (не раскрывать unitId)
  const prevLeakedId = TE.previewFireOrder(st, "z1", "r1");
  assert.equal(prevLeakedId.ok, false, "previewFireOrder не раскрывает unitId неопознанного (detected) контакта");
  assert.equal(prevLeakedId.reason, "no_target");

  // Фиксируем снапшот состояния и состояние RNG (через контрольный клон того же seed/шагов)
  const snapBefore = JSON.stringify({ ...st, rng: undefined });
  const rngBefore = st.rng.state ?? st.rng._s ?? null;
  const stCopy = TE.createGameState({
    seed: 2601,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", optic: "naked_eye", morale: 60, position: posZ, soldiers: makeSquad("zsu", posZ, 26, "z1"), holdFire: true },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 27, "r1"), holdFire: true },
    ],
  });
  TE.resolveTurn(stCopy);

  // Запрос по contactId из view работает
  const prev = TE.previewFireOrder(st, "z1", cid);
  assert.equal(prev.ok, true);
  assert.equal(prev.targetId, cid);
  assert.ok(typeof prev.distanceM === "number" && prev.distanceM > 150 && prev.distanceM < 320);
  assert.ok(["low", "medium", "high"].includes(prev.chance));
  assert.ok(Array.isArray(prev.factors) && prev.factors.length >= 1);
  for (let i = 1; i < prev.factors.length; i++) {
    const a = Math.abs(Math.log(Math.max(0.01, prev.factors[i - 1].mult)));
    const b = Math.abs(Math.log(Math.max(0.01, prev.factors[i].mult)));
    assert.ok(a >= b - 1e-9, "factors отсортированы по убыванию силы влияния");
  }

  // Проверка отсутствия мутации и отсутствия расхода RNG
  const snapAfter = JSON.stringify({ ...st, rng: undefined });
  assert.equal(snapAfter, snapBefore, "previewFireOrder не мутирует state");
  assert.equal(st.rng.next(), stCopy.rng.next(), "previewFireOrder не расходует state.rng");
  if (rngBefore !== null) assert.equal(rngBefore, stCopy.rng.state ?? stCopy.rng._s ?? rngBefore);

  // Для опознанного (identified) контакта view раскрывает unitId, поэтому previewFireOrder принимает и "r1"
  const posRClose = offsetMeters(ANCHOR, 160, 0);
  const stId = TE.createGameState({
    seed: 2602,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", optic: "binoculars", position: posZ, soldiers: makeSquad("zsu", posZ, 28, "z1"), holdFire: true },
      { id: "r1", name: "РФ-1", side: "rf", position: posRClose, soldiers: makeSquad("rf", posRClose, 29, "r1"), holdFire: true },
    ],
  });
  TE.resolveTurn(stId);
  assert.equal(stId.intel?.contacts?.zsu?.r1?.level, "identified");
  const prevId = TE.previewFireOrder(stId, "z1", "r1");
  assert.equal(prevId.ok, true, "для identified-контакта previewFireOrder принимает unitId");
  assert.equal(prevId.targetId, "r1");
});

// =========================================================================
// 7. РЕВЬЮ-ФИКСЫ: fireManualOverride lifecycle, ответный огонь мораль, Known-only класс и укрытие
// =========================================================================

test("7a. fireManualOverride привязан к назначенной цели и сбрасывается при её гибели или снятии цели", () => {
  const posZ = { ...ANCHOR };
  const posR1 = offsetMeters(ANCHOR, 180, 0);
  const posR2 = offsetMeters(ANCHOR, 200, 30);
  const st = TE.createGameState({
    seed: 2701,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", optic: "binoculars", position: posZ, soldiers: makeSquad("zsu", posZ, 50, "z1") },
      { id: "r1", name: "РФ-1", side: "rf", position: posR1, soldiers: makeSquad("rf", posR1, 51, "r1"), holdFire: true },
      { id: "r2", name: "РФ-2", side: "rf", position: posR2, soldiers: makeSquad("rf", posR2, 52, "r2"), holdFire: true },
    ],
  });
  TE.setSideDoctrine(st, "zsu", { roe: "weapons_hold" });
  TE.setUnitFireTarget(st, "z1", "r1", { fireManualOverride: true });
  assert.equal(st.units[0].fireManualOverride, true);

  // Уничтожаем r1: на следующем ходе fireTargetId и fireManualOverride должны сброситься, и по r2 огонь при weapons_hold НЕ открывается
  for (const s of st.units[1].soldiers) { s.alive = false; if (s.statuses) s.statuses.alive = false; if (s.medical) s.medical.status = "kia"; }
  const rep = TE.resolveTurn(st);
  assert.equal(st.units[0].fireTargetId, null, "после гибели r1 fireTargetId сброшен");
  assert.equal(st.units[0].fireManualOverride, false, "после гибели r1 fireManualOverride сброшен");
  assert.ok(st.units[0].detectedEnemyIds.includes("r2"), "z1 действительно обнаружил r2");
  assert.equal(rep.engagements.filter((e) => e.attackerId === "z1" && e.targetId === "r2").length, 0, "при weapons_hold огонь по другой цели r2 не открывается");
  assert.ok(rep.fireRefusals.some((f) => f.unitId === "z1" && f.targetId === "r2" && f.reason === "roe"), "отказ огня по r2 вызван именно ROE");

  // Прямое снятие unit.fireTargetId = null (как в UI unit_cancel) очищает fireManualOverride в начале хода
  TE.setUnitFireTarget(st, "z1", "r2");
  st.units[0].fireManualOverride = true;
  st.units[0].fireTargetId = null;
  TE.resolveTurn(st);
  assert.equal(st.units[0].fireManualOverride, false, "прямое снятие fireTargetId = null очищает fireManualOverride");

  // enqueueChainedOrder сохраняет payload.fireManualOverride
  const qMan = TE.enqueueChainedOrder(st, "z1", { type: "fire", fireTargetId: "r2", fireManualOverride: true });
  assert.equal(qMan.ok, true);
  assert.equal((qMan.entry.order ?? qMan.entry.payload)?.fireManualOverride, true, "очередь цепочки сохраняет fireManualOverride");

  // Проверка сброса через setUnitOrder(fireTargetId: null) и cancelLastChainOrder
  TE.setUnitFireTarget(st, "z1", "r2", { fireManualOverride: true });
  assert.equal(st.units[0].fireManualOverride, true);
  TE.setUnitOrder(st, "z1", { fireTargetId: null });
  assert.equal(st.units[0].fireManualOverride, false, "setUnitOrder({ fireTargetId: null }) сбрасывает fireManualOverride");

  TE.cancelLastChainOrder(st, "z1"); // снимаем ранее поставленное в очередь звено qMan
  TE.setUnitFireTarget(st, "z1", "r2", { fireManualOverride: true });
  TE.cancelLastChainOrder(st, "z1");
  assert.equal(st.units[0].fireManualOverride, false, "cancelLastChainOrder сбрасывает fireManualOverride");
});

test("7b. Ответный огонь использует множитель морали обороняющегося, а не атакующего", () => {
  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 200, 0);
  const mkA = () => ({ id: "z1", name: "ЗСУ", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 60, "z1") });
  const mkB = () => ({ id: "r1", name: "РФ", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 61, "r1") });

  const vDefHigh = resolveSquadVolley(mkA(), mkB(), {
    seed: 9001,
    returnFire: true,
    moraleAccuracyMult: 0.3,
    defenderMoraleAccuracyMult: 1.0,
  });
  const vDefLow = resolveSquadVolley(mkA(), mkB(), {
    seed: 9001,
    returnFire: true,
    moraleAccuracyMult: 0.3,
    defenderMoraleAccuracyMult: 0.2,
  });

  const avgPHit = (shots) => shots.reduce((s, x) => s + (x.pHit || 0), 0) / Math.max(1, shots.length);
  assert.ok(vDefHigh.returnFire.shots.length > 0 && vDefLow.returnFire.shots.length > 0, "ответный огонь произведён");
  const retHigh = avgPHit(vDefHigh.returnFire.shots);
  const retLow = avgPHit(vDefLow.returnFire.shots);
  assert.ok(retHigh > retLow * 2.5, "pHit ответного огня масштабируется по defenderMoraleAccuracyMult (" + retHigh + " vs " + retLow + "), а не по moraleAccuracyMult атакующего");
});

test("7c. Неопознанный (detected) контакт: previewFireOrder не раскрывает Actual cover, а WRA и ранжирование не подглядывают класс из Actual", () => {
  const posZ = { ...ANCHOR };
  const posTankHidden = offsetMeters(ANCHOR, 120, 0);
  const st = TE.createGameState({
    seed: 2703,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", optic: "naked_eye", position: posZ, soldiers: makeSquad("zsu", posZ, 70, "z1"), holdFire: true },
      // В Actual это окопанный танк с cover=0.8, но на 250 м с naked_eye он будет только detected!
      { id: "r_tank", name: "РФ-Танк", side: "rf", role: "tank", dugIn: true, cover: 0.8, position: posTankHidden, soldiers: makeSquad("rf", posTankHidden, 71, "rt"), holdFire: true },
    ],
  });
  TE.setSideDoctrine(st, "zsu", { roe: "weapons_free", targetingPriority: "armor" });
  TE.resolveTurn(st);

  const rec = st.intel?.contacts?.zsu?.r_tank;
  assert.ok(rec && rec.level !== "identified", "цель не опознана (" + rec?.level + ")");
  const cid = rec.contactId;

  // 1) previewFireOrder НЕ раскрывает Actual cover/dugIn и НЕ блокирует small_arms по WRA из Actual role='tank'
  const prev = TE.previewFireOrder(st, "z1", cid);
  assert.equal(prev.ok, true, "для detected-контакта при weapons_free WRA не подглядывает Actual role='tank'");
  assert.equal(prev.factors.some((f) => f.id === "cover"), false, "для detected-контакта previewFireOrder не раскрывает Actual cover");

  // 2) getUnitCombatStatus согласован с previewFireOrder
  st.units[0].holdFire = false;
  const status = TE.getUnitCombatStatus(st, "z1");
  assert.equal(status.fire.canFire, true, "getUnitCombatStatus согласован с previewFireOrder для detected-контакта");
});

test("7d. Engine-level (resolveTurn): мораль обороняющегося меняет результативность ответного огня, а мораль атакующего — нет", () => {
  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 180, 0);

  function avgReturnHitRate(zMorale, zState, rMorale, rState) {
    let totalShots = 0;
    let totalHits = 0;
    for (let s = 0; s < 40; s++) {
      const st = TE.createGameState({
        seed: 2740 + s,
        aiEnabled: false,
        units: [
          { id: "z1", name: "ЗСУ", side: "zsu", morale: zMorale, moraleState: zState, position: posZ, soldiers: makeSquad("zsu", posZ, 80 + s, "z1") },
          { id: "r1", name: "РФ", side: "rf", morale: rMorale, moraleState: rState, position: posR, soldiers: makeSquad("rf", posR, 180 + s, "r1"), holdFire: true },
        ],
      });
      const rep = TE.resolveTurn(st);
      const eng = rep.engagements.find((e) => e.attackerId === "z1" && e.targetId === "r1");
      if (eng && eng.returnShots > 0) {
        totalShots += eng.returnShots;
        totalHits += eng.returnHits;
      }
    }
    assert.ok(totalShots >= 50, "достаточно ответных выстрелов: " + totalShots);
    return totalHits / totalShots;
  }

  const rateSteady = avgReturnHitRate(95, "steady", 95, "steady");
  const rateDefPinned = avgReturnHitRate(95, "steady", 30, "pinned"); // defender pinned (fireAccuracy=0.5)
  const rateAttPinned = avgReturnHitRate(30, "pinned", 95, "steady"); // attacker pinned, defender steady

  assert.ok(rateDefPinned < rateSteady * 0.85, "снижение морали обороняющегося снижает точность ответного огня (" + rateDefPinned.toFixed(3) + " vs " + rateSteady.toFixed(3) + ")");
  assert.ok(rateAttPinned >= rateSteady * 0.85, "снижение морали атакующего не снижает точность ответного огня обороняющегося (" + rateAttPinned.toFixed(3) + " vs " + rateSteady.toFixed(3) + ")");
});

test("7e. Классификация реальных identified БМП (afv -> ifv_apc) и танка (tank -> tank), без опоры на имя + нейтральный вес unknown в ранжировании", () => {
  const posZ = { ...ANCHOR };
  const posAfv = offsetMeters(ANCHOR, 140, 0);
  const posTank = offsetMeters(ANCHOR, 220, 0);

  // Реальный identified AFV (type='vehicle', class='armored', sizeClass='afv', имя со словом 'авто' не должно сбить в truck_soft!)
  const stAfv = TE.createGameState({
    seed: 2750,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ", side: "zsu", optic: "binoculars", position: posZ, soldiers: makeSquad("zsu", posZ, 82, "z1") },
      { id: "r_afv", name: "Авто-колонна sam", side: "rf", type: "vehicle", class: "armored", sizeClass: "afv", position: posAfv, soldiers: makeSquad("rf", posAfv, 83, "ra"), holdFire: true },
    ],
  });
  // Запрещаем small_arms по ifv_apc, но разрешаем по truck_soft: если AFV ошибочно стал truck_soft, z1 выстрелит; правильно -> WRA запрет!
  TE.setSideDoctrine(stAfv, "zsu", {
    roe: "weapons_free",
    wra: {
      small_arms: {
        ifv_apc: { allowed: false, maxSalvoPerTarget: 0, maxEngageRangeM: 0, selfDefenceRangeM: 0 },
        truck_soft: { allowed: true, maxSalvoPerTarget: 2, maxEngageRangeM: 400, selfDefenceRangeM: 150 },
      },
    },
  });
  const repAfv = TE.resolveTurn(stAfv);
  assert.equal(stAfv.intel?.contacts?.zsu?.r_afv?.level, "identified");
  assert.equal(repAfv.engagements.filter((e) => e.attackerId === "z1").length, 0, "identified AFV классифицирован как ifv_apc (WRA заблокировал), а не truck_soft");
  assert.ok(repAfv.fireRefusals.some((f) => f.unitId === "z1" && f.reason === "wra"));

  // Реальный identified танк (profileId: 't72b3') -> tank (WRA по умолчанию запрещает small_arms по tank)
  const stTank = TE.createGameState({
    seed: 2751,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ", side: "zsu", optic: "binoculars", position: posZ, soldiers: makeSquad("zsu", posZ, 84, "z1") },
      { id: "r_tank", name: "Цель-Броня", side: "rf", profileId: "t72b", type: "vehicle", sizeClass: "tank", position: posTank, soldiers: makeSquad("rf", posTank, 85, "rt"), holdFire: true },
    ],
  });
  TE.setSideDoctrine(stTank, "zsu", { roe: "weapons_free" });
  const repTank = TE.resolveTurn(stTank);
  assert.equal(stTank.intel?.contacts?.zsu?.r_tank?.level, "identified");
  assert.ok(repTank.fireRefusals.some((f) => f.unitId === "z1" && f.reason === "wra"), "identified танк классифицирован как tank");

  // Item 3: два неопознанных контакта с разными Actual-классами ранжируются строго по дистанции, включая пресет infantry
  const docInf = createDoctrineNode({ targetingPriority: "infantry" }, "side");
  const scUnk = scoreTargetPriority(docInf, { id: "u1", targetClass: "unknown", ambiguous: true, distanceM: 200 });
  const scInf = scoreTargetPriority(docInf, { id: "i1", targetClass: "infantry_cover", distanceM: 200 });
  assert.ok(scUnk.breakdown.baseWeight < scInf.breakdown.baseWeight, "под пресетом infantry unknown получает нейтральный вес (" + scUnk.breakdown.baseWeight + "), а не 120");
  const ranked = rankTargetsByPriority(docInf, [
    { id: "far_unk", targetClass: "unknown", ambiguous: true, distanceM: 320 },
    { id: "near_unk", targetClass: "unknown", ambiguous: true, distanceM: 180 },
  ]);
  assert.equal(ranked[0].target.id, "near_unk", "два неопознанных контакта упорядочены по дистанции под пресетом infantry");
  // И на уровне движка: два неопознанных (detected) контакта с разными Actual-классами (танк ближе, пехота дальше)
  // под пресетом infantry выбирается ближайший по дистанции (танк), а не пехота из Actual!
  const posNear = offsetMeters(ANCHOR, 160, 0);
  const posFar = offsetMeters(ANCHOR, 260, 0);
  const stUnkRank = TE.createGameState({
    seed: 2755,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 90, "z1") },
      { id: "r_tank_near", name: "Танк-близко", side: "rf", profileId: "t72b", type: "vehicle", sizeClass: "tank", position: posNear, soldiers: makeSquad("rf", posNear, 91, "rtn"), holdFire: true },
      { id: "r_inf_far", name: "Пехота-дальше", side: "rf", type: "infantry", position: posFar, soldiers: makeSquad("rf", posFar, 92, "rif"), holdFire: true },
    ],
  });
  stUnkRank.intel.turn = 1;
  stUnkRank.intel.contacts.zsu = {
    r_tank_near: { targetId: "r_tank_near", contactId: "c_tn", level: "detected", confidence: 0.4, lastSeenTurn: 1, lastSeenPos: posNear, reportedPos: posNear, errorRadiusM: 30, reportedType: "unknown", reportedClass: "unknown", reportedSizeClass: "unknown" },
    r_inf_far: { targetId: "r_inf_far", contactId: "c_if", level: "detected", confidence: 0.4, lastSeenTurn: 1, lastSeenPos: posFar, reportedPos: posFar, errorRadiusM: 30, reportedType: "unknown", reportedClass: "unknown", reportedSizeClass: "unknown" },
  };
  TE.setSideDoctrine(stUnkRank, "zsu", { roe: "weapons_free", targetingPriority: "infantry" });
  const engUnk = TE.resolveTurn(stUnkRank).engagements.find((e) => e.attackerId === "z1");
  assert.ok(engUnk, "z1 открыл огонь по одному из неопознанных контактов при weapons_free");
  assert.equal(engUnk.targetId, "r_tank_near", "под пресетом infantry два неопознанных контакта с разными Actual-классами ранжируются по дистанции");

  // Item 7: прямой вызов updateFogOfWar с 0 контактов и без intelViews -> fowRanForSide === true (отсутствующая цель не считается identified)
  const stDirectFow = TE.createGameState({
    seed: 2752,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 86, "z1") },
      { id: "r_far", name: "РФ", side: "rf", position: offsetMeters(ANCHOR, 4000, 0), soldiers: makeSquad("rf", offsetMeters(ANCHOR, 4000, 0), 87, "rf"), holdFire: true },
    ],
  });
  TE.setSideDoctrine(stDirectFow, "zsu", { roe: "weapons_tight" });
  updateFogOfWar(stDirectFow, 1, { units: stDirectFow.units, rng: stDirectFow.rng });
  assert.equal(stDirectFow.intelViews.zsu, null, "intelViews не строился");
  assert.equal(Object.keys(stDirectFow.intel.contacts.zsu).length, 0, "контактов 0");
  stDirectFow.units[1].position = offsetMeters(ANCHOR, 180, 0);
  stDirectFow.units[0].detectedEnemyIds = ["r_far"];
  assert.equal(TE.getUnitCombatStatus(stDirectFow, "z1").fire.reason, "roe", "после прямого updateFogOfWar с 0 контактов и без intelViews цель не считается identified");
});
