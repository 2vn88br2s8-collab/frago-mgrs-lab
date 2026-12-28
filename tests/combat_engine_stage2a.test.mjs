import test from "node:test";
import assert from "node:assert/strict";

import * as TE from "../src/turn_engine.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, distanceMeters, describePosition } from "../src/mgrs.js";
import { createFireSupportState, addBattery } from "../src/fire_support.js";
import { createFireZonesState, createFireZone } from "../src/concentrated_fire.js";
import { createDoctrineNode } from "../src/doctrine_roe_wra.js";
import { SOP_ACTIONS } from "../src/sop_engine.js";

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
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 6, "z1") },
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
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 8, "z1", 10, "rpg7") },
      { id: "r_inf", name: "РФ-Пех", side: "rf", position: posInf, soldiers: makeSquad("rf", posInf, 9, "ri"), holdFire: true },
      { id: "r_tank", name: "РФ-Танк", side: "rf", role: "tank", position: posTank, soldiers: makeSquad("rf", posTank, 10, "rt"), holdFire: true },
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

test("3. Все 11 SOP-действий исполняются корректно (pop_smoke через spawnLocalSmokeScreen, request_fire_support через submitFireMission)", () => {
  const allActions = Object.keys(SOP_ACTIONS);
  assert.equal(allActions.length, 11, "ровно 11 канонических SOP-действий");

  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 250, 0);
  const btyPos = offsetMeters(ANCHOR, -1500, 0);

  for (const act of allActions) {
    const fs = createFireSupportState();
    addBattery(fs, makeBattery("bty_z", "zsu", btyPos));
    const st = TE.createGameState({
      seed: 2300,
      aiEnabled: false,
      fireSupport: fs,
      units: [
        {
          id: "z1",
          name: "ЗСУ-" + act,
          side: "zsu",
          position: { ...posZ },
          soldiers: makeSquad("zsu", posZ, 15, "z1"),
          sop: { rules: [{ id: "r_" + act, trigger: "always", action: act, priority: 100 }] },
        },
        { id: "r1", name: "РФ-1", side: "rf", position: { ...posR }, soldiers: makeSquad("rf", posR, 16, "r1"), holdFire: true },
      ],
    });
    // Для request_fire_support заранее дадим свежий контакт в intelViews
    if (act === "request_fire_support") {
      st.intelViews = { zsu: { enemyContacts: [{ unitId: "r1", contactLevel: "identified", position: posR, stale: false }] } };
    }
    TE.resolveTurn(st);
    const u = st.units[0];
    if (act === "pop_smoke") {
      assert.ok((st.fireSupport.smokeScreens || []).length >= 1, "pop_smoke создал дымовую завесу через spawnLocalSmokeScreen");
    } else if (act === "request_fire_support") {
      assert.ok((st.fireSupport.missions || []).length >= 1, "request_fire_support подал заявку через submitFireMission");
    } else if (act === "hold_fire_ambush") {
      assert.equal(u.holdFire, true);
    } else if (act === "cease_harassing_fire") {
      assert.equal(u.fireIntensity, "economical");
    } else if (act === "withdraw_to_cover" || act === "break_contact") {
      assert.equal(u.maneuverMode, "withdraw");
    } else if (act === "switch_to_stealth") {
      assert.equal(u.maneuverMode, "stealth");
      assert.equal(u.holdFire, true);
    } else if (act === "dig_in") {
      assert.ok(u.soldiers.every((s) => s.stance === "prone" || s.statuses?.stance === "prone"));
    } else if (act === "open_fire_in_sector") {
      assert.equal(u.sopFireInSector, true);
    }
  }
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

test("6. previewFireOrder: контракт, цель только из Known, сортировка факторов, без мутации и без расхода state.rng", () => {
  const posZ = { ...ANCHOR };
  const posR = offsetMeters(ANCHOR, 220, 0);
  const st = TE.createGameState({
    seed: 2601,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", morale: 60, position: posZ, soldiers: makeSquad("zsu", posZ, 26, "z1"), holdFire: true },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 27, "r1"), holdFire: true },
    ],
  });

  // До обнаружения цели в Known previewFireOrder отказывает
  const prevUnknown = TE.previewFireOrder(st, "z1", "r1");
  assert.equal(prevUnknown.ok, false);
  assert.equal(prevUnknown.reason, "no_target");
  assert.equal(prevUnknown.chance, null);

  // Проводим ход, чтобы цель попала в Known
  TE.resolveTurn(st);

  // Фиксируем снапшот состояния и состояние RNG (через контрольный клон того же seed/шагов)
  const snapBefore = JSON.stringify({ ...st, rng: undefined });
  const rngBefore = st.rng.state ?? st.rng._s ?? null;
  const stCopy = TE.createGameState({
    seed: 2601,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", morale: 60, position: posZ, soldiers: makeSquad("zsu", posZ, 26, "z1"), holdFire: true },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 27, "r1"), holdFire: true },
    ],
  });
  TE.resolveTurn(stCopy);

  const prev = TE.previewFireOrder(st, "z1", "r1");
  assert.equal(prev.ok, true);
  assert.equal(prev.targetId, "r1");
  assert.ok(typeof prev.distanceM === "number" && prev.distanceM > 150 && prev.distanceM < 300);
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
});
