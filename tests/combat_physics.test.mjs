// Тесты этапа 1 боевой модели: единый реестр дыма, освещение + оптика,
// справочник ОВТ (JSON) и мост баллистики техники и пехоты.
// 100% офлайн, детерминированно, единый RNG (src/rng.js).

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRng } from "../src/rng.js";
import { offsetMeters, mgrsToUtm } from "../src/mgrs.js";
import { getActiveSmokeScreens, spawnLocalSmokeScreen } from "../src/smoke_registry.js";
import {
  createFireSupportState,
  advanceFireSupportTurn,
  getIlluminationAtPoint,
} from "../src/fire_support.js";
import {
  evaluateDetection,
  resolveOpticalIllumination,
} from "../src/fow_istar.js";
import { saveBattleRecording, createReplayController } from "../src/battle_replay.js";
import {
  WEAPON_PROFILES,
  VEHICLE_ARMOR,
  VEHICLE_ARMAMENT,
} from "../src/squad_combat.js";
import { buildOvtCatalog } from "../src/ovt_catalog.js";
import { stepVehicleFireTurn, isGuidedInFlight, evaluateAtgmDefense, createVehicleDamageState } from "../src/vehicle_damage_ballistics.js";
import {
  OVT_COMBAT_PROFILES,
  resolveOvtWeaponProfile,
  interpolatePenetrationMm,
  ensureVehicleDamageState,
  resolveImpactAspect,
  resolveAntiVehicleEngagementShot,
  applyIndirectImpactToVehicle,
  getVehicleComponentModifiers,
  rollHitLocation,
  evaluatePersonalArmor,
  resolveInfantryBlastSplash,
} from "../src/combat_ballistics_bridge.js";

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log("  PASS ", name);
  } catch (err) {
    failed += 1;
    console.error("  FAIL ", name, "->", err.message);
  }
}

console.log("\n[combat_physics: дым, освещение, JSON ОВТ, мост баллистики]");

// ---------------------------------------------------------------------------
// 1. Единый реестр дыма и battle_replay
// ---------------------------------------------------------------------------

test("smoke_registry: spawnLocalSmokeScreen стареет, дрейфует и рассеивается через advanceFireSupportTurn", () => {
  const fs = createFireSupportState({
    turn: 1,
    turnMinutes: 5,
    wind: { speedMs: 4, directionDeg: 90 },
  });
  const created = spawnLocalSmokeScreen(fs, {
    // requirement change 2027-01-01: universal sandbox — explicit battle frame
    center: { easting: 500000, northing: 5600000, zone: 36, hemisphere: "N" },
    radiusM: 40,
    density: 0.9,
    durationTurns: 2,
    blocksThermal: true,
    source: "vehicle_launcher",
    side: "zsu",
  });
  assert.equal(fs.smokeScreens.length, 1);
  assert.equal(created.blocksThermal, true);
  assert.equal(created.source, "vehicle_launcher");
  assert.equal(created.remainingTurns, 2);
  assert.equal(created.turnsRemaining, 2);

  const active0 = getActiveSmokeScreens({ fireSupport: fs });
  assert.equal(active0.length, 1);
  assert.equal(active0[0].blocksThermal, true);

  // Ход +1: завеса дрейфует на восток (directionDeg=90), расширяется, плотность падает, remainingTurns=1
  advanceFireSupportTurn(fs, [], { rng: createRng(101) });
  const active1 = getActiveSmokeScreens(fs);
  assert.equal(active1.length, 1);
  assert.ok(active1[0].center.easting > 500000, "завеса должна сместиться по ветру на восток");
  assert.ok(active1[0].radiusM > 40, "радиус завесы должен увеличиться");
  assert.ok(active1[0].density < 0.9, "плотность должна снизиться");
  assert.equal(active1[0].remainingTurns, 1);
  assert.equal(active1[0].blocksThermal, true, "флаг blocksThermal не должен теряться после дрейфа");

  // Ход +2: remainingTurns доходит до 0 -> завеса удаляется
  advanceFireSupportTurn(fs, [], { rng: createRng(102) });
  assert.equal(getActiveSmokeScreens(fs).length, 0);
  assert.equal(fs.smokeScreens.length, 0);
});

test("smoke_registry: fallback на smokeClouds, фильтрация истёкших и интеграция с battle_replay", () => {
  const legacyState = {
    fireSupport: {
      smokeScreens: [
        { id: "s_active", center: { easting: 1000, northing: 2000 }, radiusM: 50, density: 0.7, remainingTurns: 2, blocksThermal: true },
        { id: "s_expired", center: { easting: 1100, northing: 2000 }, radiusM: 50, density: 0.7, remainingTurns: 0 },
        { id: "s_thin", center: { easting: 1200, northing: 2000 }, radiusM: 50, density: 0.02, remainingTurns: 2 },
      ],
      smokeClouds: [
        { id: "s_active", center: { easting: 1000, northing: 2000 }, radiusM: 50, density: 0.7, turnsRemaining: 2 },
        { id: "s_legacy", center: { easting: 1300, northing: 2100 }, radiusM: 30, density: 0.6, turnsRemaining: 1 },
      ],
    },
  };
  const screens = getActiveSmokeScreens(legacyState);
  assert.equal(screens.length, 2, "должны остаться только активные и дедуплицированные завесы");
  assert.deepEqual(screens.map((s) => s.id), ["s_active", "s_legacy"]);
  assert.equal(screens[0].blocksThermal, true);

  // battle_replay читает дым через getActiveSmokeScreens
  const rec = saveBattleRecording({
    snapshots: [{
      turn: 1,
      simTimeMin: 5,
      state: {
        turn: 1,
        units: [],
        events: [],
        fireSupport: legacyState.fireSupport,
      },
    }],
  });
  const ctrl = createReplayController(rec);
  const frame = ctrl.getFrame(0);
  assert.equal(frame.smoke.length, 2);
  assert.equal(frame.smoke[0].id, "s_active");
  assert.equal(frame.smoke[0].blocksThermal, true);
  assert.equal(frame.smoke[0].turnsRemaining, 2);
});

const BASE_MGRS = "36UUB0129709498";
const atMgrs = (dx, dy = 0) => offsetMeters(BASE_MGRS, dx, dy).mgrs;

test("smoke_registry + fow_istar: тепловизор пробивает обычный дым, но не мультиспектральный", () => {
  const fs = createFireSupportState({ turn: 1 });
  spawnLocalSmokeScreen(fs, {
    center: atMgrs(500),
    radiusM: 60,
    density: 0.95,
    durationTurns: 2,
    blocksThermal: false,
  });
  const obs = { id: "o1", side: "zsu", position: BASE_MGRS, optics: ["thermal"] };
  const tgt = { id: "t1", side: "rf", position: atMgrs(1000), vehicleProfileId: "t72b" };
  const detOrdinary = evaluateDetection(obs, tgt, { smokeClouds: getActiveSmokeScreens(fs), light: "day" });
  assert.ok(detOrdinary.smokeTransmittance > 0.5, "тепловизор должен пробивать обычный дым");

  const fsIr = createFireSupportState({ turn: 1 });
  spawnLocalSmokeScreen(fsIr, {
    center: atMgrs(500),
    radiusM: 60,
    density: 0.95,
    durationTurns: 2,
    blocksThermal: true,
  });
  const detIr = evaluateDetection(obs, tgt, { smokeClouds: getActiveSmokeScreens(fsIr), light: "day" });
  assert.ok(detIr.smokeTransmittance < 0.05, "мультиспектральный дым должен перекрывать тепловизор");
  assert.equal(detIr.level, "none");
});

// ---------------------------------------------------------------------------
// 2. Освещение (getIlluminationAtPoint -> resolveOpticalIllumination -> evaluateDetection)
// ---------------------------------------------------------------------------

test("fow_istar: без данных освещения evaluateDetection сохраняет точное прежнее поведение", () => {
  const obs = { id: "o1", side: "zsu", position: BASE_MGRS, optics: ["naked_eye", "binoculars"] };
  const tgt = { id: "t1", side: "rf", position: atMgrs(400), vehicleProfileId: "bmp2" };
  const r1 = evaluateDetection(obs, tgt, { light: "night" });
  const r2 = evaluateDetection(obs, tgt, { light: "night", illuminated: true });
  assert.equal(r1.perOptic.naked_eye.lightK, 0.22);
  assert.equal(r2.perOptic.naked_eye.lightK, 0.55);
  assert.equal(r1.perOptic.naked_eye.targetIlluminated, undefined, "без данных освещения доп. поля не добавляются");
});

test("fow_istar: resolveOpticalIllumination и evaluateDetection в ночном бою по диапазонам оптики", () => {
  const fs = createFireSupportState({ turn: 1 });
  const obsPos = BASE_MGRS;
  const tgtPos = atMgrs(600);
  const tgtUtm = mgrsToUtm(tgtPos);
  fs.frame = { zone: tgtUtm.zone, hemisphere: tgtUtm.hemisphere ?? "N" };
  // Осветительная зона над целью
  fs.illuminationZones.push({
    id: "illum_1",
    center: { easting: tgtUtm.eastingM, northing: tgtUtm.northingM, mgrs: tgtPos, zone: tgtUtm.zone },
    radiusM: 300,
    remainingTurns: 2,
    visibilityBonusMult: 1.35,
  });

  // Проверяем прямой вызов getIlluminationAtPoint с состоянием fireSupport
  const ptIllum = getIlluminationAtPoint(fs, tgtPos);
  assert.equal(ptIllum.illuminated, true);
  assert.ok(ptIllum.intensity >= 0.99);

  // Визуальная оптика (naked_eye, binoculars, uav_eo) получает сильный прирост ночью
  for (const oid of ["naked_eye", "binoculars", "uav_eo"]) {
    const dark = resolveOpticalIllumination(obsPos, tgtPos, oid, { light: "night" });
    const lit = resolveOpticalIllumination(obsPos, tgtPos, oid, { light: "night", fireSupport: fs });
    assert.ok(lit.lightK > dark.lightK * 2, `${oid}: освещённая цель должна резко повышать lightK`);
    assert.ok(lit.rangeBonusMult > 1.2, `${oid}: rangeBonusMult > 1.2`);
    assert.equal(lit.targetIlluminated, true);
    assert.equal(lit.observerDazzled, false);
  }

  // Тепловизор НЕ получает бонуса от осветительного снаряда
  const thDark = resolveOpticalIllumination(obsPos, tgtPos, "thermal", { light: "night" });
  const thLit = resolveOpticalIllumination(obsPos, tgtPos, "thermal", { light: "night", fireSupport: fs });
  assert.ok(thLit.lightK <= thDark.lightK, "тепловизор не должен получать бонуса от видимого освещения");
  assert.equal(thLit.rangeBonusMult, 1);

  // ПНВ: слабый свет на краю пятна даёт бонус; наблюдатель в центре яркого пятна ослепляется
  const edgePos = atMgrs(870); // d=270м при r=300м -> intensity ~ 0.51
  const nvgDark = resolveOpticalIllumination(obsPos, edgePos, "nvg", { light: "night" });
  const nvgWeak = resolveOpticalIllumination(obsPos, edgePos, "nvg", { light: "night", fireSupport: fs });
  assert.ok(nvgWeak.lightK > nvgDark.lightK, "ПНВ должен получать умеренный бонус при слабом/среднем свете");

  const nvgDazzled = resolveOpticalIllumination(tgtPos, obsPos, "nvg", { light: "night", fireSupport: fs });
  assert.equal(nvgDazzled.observerDazzled, true, "ПНВ в центре яркого пятна должен помечаться observerDazzled");
  assert.ok(nvgDazzled.lightK < nvgDark.lightK, "ослеплённый ПНВ должен терять lightK");

  // Интеграция в evaluateDetection
  const obsUnit = { id: "o_vis", side: "zsu", position: obsPos, optics: ["binoculars"] };
  const tgtUnit = { id: "t_veh", side: "rf", position: tgtPos, vehicleProfileId: "bmp2" };
  const detDark = evaluateDetection(obsUnit, tgtUnit, { light: "night" });
  const detLit = evaluateDetection(obsUnit, tgtUnit, { light: "night", fireSupport: fs });
  assert.ok(detLit.detectionScore > detDark.detectionScore * 1.5, "ночью освещённая цель обнаруживается заметно лучше");
  assert.equal(detLit.perOptic.binoculars.targetIlluminated, true);
});

// ---------------------------------------------------------------------------
// 3. Совместимость data/ovt_combat_profiles.json и src/ovt_catalog.js
// ---------------------------------------------------------------------------

test("ovt_combat_profiles.json: 100% совместимость с WEAPON_PROFILES, VEHICLE_ARMOR, VEHICLE_ARMAMENT и ovt_catalog", () => {
  assert.equal(OVT_COMBAT_PROFILES.schema, "frago-mgrs-ovt-combat-v1");

  // Все оружия из WEAPON_PROFILES присутствуют с сохранением всех legacy-полей
  for (const [id, legacy] of Object.entries(WEAPON_PROFILES)) {
    const jsonW = OVT_COMBAT_PROFILES.weapons[id];
    assert.ok(jsonW, `оружие ${id} отсутствует в ovt_combat_profiles.json`);
    assert.equal(jsonW.labelRu, legacy.labelRu);
    assert.equal(jsonW.kind, legacy.kind);
    assert.equal(jsonW.effectiveRangeM, legacy.effectiveRangeM);
    assert.equal(jsonW.maxRangeM, legacy.maxRangeM);
    assert.equal(jsonW.rounds, legacy.rounds);
    assert.equal(jsonW.baseHit, legacy.baseHit);
    assert.equal(jsonW.penetrationMm, legacy.penetrationMm);
    assert.equal(jsonW.lethality, legacy.lethality);
    assert.equal(jsonW.suppression, legacy.suppression);
    assert.equal(jsonW.ammo, legacy.ammo);
    assert.equal(jsonW.tag, "допущение");
  }

  // Вся техника из VEHICLE_ARMOR / VEHICLE_ARMAMENT присутствует с проекционной бронёй и защитой
  for (const [id, legacyArmor] of Object.entries(VEHICLE_ARMOR)) {
    const jsonV = OVT_COMBAT_PROFILES.vehicles[id];
    assert.ok(jsonV, `техника ${id} отсутствует в ovt_combat_profiles.json`);
    assert.equal(jsonV.labelRu, legacyArmor.labelRu);
    assert.equal(jsonV.armorMm, legacyArmor.armorMm);
    assert.equal(jsonV.integrity, legacyArmor.integrity);
    assert.equal(jsonV.armament.main, VEHICLE_ARMAMENT[id].main);
    assert.equal(jsonV.armament.coax, VEHICLE_ARMAMENT[id].coax);
    for (const aspect of ["front", "side", "rear", "top"]) {
      assert.ok(jsonV.armor[aspect], `у ${id} должна быть проекция ${aspect}`);
    }
    assert.equal(jsonV.tag, "допущение");
  }

  // ovt_catalog обогащает specs без поломки существующих полей
  const catalog = buildOvtCatalog();
  const t72Entry = catalog.entries.find((e) => e.id === "vehicle_t72b");
  assert.ok(t72Entry, "vehicle_t72b должен быть в каталоге");
  assert.equal(t72Entry.specs.armorMm, 500);
  assert.equal(t72Entry.specs.hasEra, true);
  assert.equal(t72Entry.specs.hasSmokeLaunchers, true);
  assert.ok(t72Entry.specs.armorByAspect?.front?.keMm === 480);
  assert.ok(Array.isArray(t72Entry.specs.optics));

  const javEntry = catalog.entries.find((e) => e.id === "weapon_javelin");
  assert.ok(javEntry);
  assert.equal(javEntry.specs.topAttack, true);
  assert.equal(javEntry.specs.tandem, true);
  assert.equal(javEntry.specs.warheadType, "HEAT");
});

// ---------------------------------------------------------------------------
// 4. Мост баллистики техники
// ---------------------------------------------------------------------------

test("resolveImpactAspect: лоб vs борт vs корма vs крыша (topAttack) и ДЗ против обычной/тандемной БЧ", () => {
  const t72Armor = OVT_COMBAT_PROFILES.vehicles.t72b.armor;
  const targetPos = { easting: 1000, northing: 1000 };
  // Танк смотрит на север (heading = 0°)
  const front = resolveImpactAspect({ easting: 1000, northing: 1500 }, targetPos, 0, {
    armorByAspect: t72Armor,
    warheadType: "HEAT",
    tandem: false,
  });
  const side = resolveImpactAspect({ easting: 1500, northing: 1000 }, targetPos, 0, {
    armorByAspect: t72Armor,
    warheadType: "HEAT",
    tandem: false,
  });
  const rear = resolveImpactAspect({ easting: 1000, northing: 500 }, targetPos, 0, {
    armorByAspect: t72Armor,
    warheadType: "HEAT",
    tandem: false,
  });
  const topSingle = resolveImpactAspect({ easting: 1000, northing: 1500 }, targetPos, 0, {
    topAttack: true,
    armorByAspect: t72Armor,
    warheadType: "HEAT",
    tandem: false,
  });
  const topTandem = resolveImpactAspect({ easting: 1000, northing: 1500 }, targetPos, 0, {
    topAttack: true,
    armorByAspect: t72Armor,
    warheadType: "HEAT",
    tandem: true,
  });

  assert.equal(front.aspect, "front");
  assert.equal(side.aspect, "side");
  assert.equal(rear.aspect, "rear");
  assert.equal(topSingle.aspect, "top");
  assert.ok(front.effectiveArmorMm > side.effectiveArmorMm);
  assert.ok(side.effectiveArmorMm > rear.effectiveArmorMm);
  assert.ok(front.eraBonusMm === 280, "обычная кумулятивная БЧ встречает полную ДЗ");
  assert.ok(topTandem.eraBonusMm < topSingle.eraBonusMm * 0.25, "тандемная БЧ резко снижает эффект ДЗ");
  assert.ok(topTandem.effectiveArmorMm < topSingle.effectiveArmorMm);
});

test("resolveAntiVehicleEngagementShot: непробитие Т-72Б 30-мм пушкой повреждает внешние узлы и возвращает legacy-поля", () => {
  const atk = { id: "bmp_1", side: "zsu", position: { easting: 1000, northing: 1600 } };
  const tgt = { id: "t72_1", side: "rf", vehicleProfileId: "t72b", headingDeg: 0, position: { easting: 1000, northing: 1000 }, combat: { integrity: 100 } };

  const res = resolveAntiVehicleEngagementShot({
    attackerUnit: atk,
    targetUnit: tgt,
    weaponSpec: "2a42_30mm",
    ammoType: "HE",
    rangeM: 600,
    hitRollPassed: true,
    rng: createRng(42),
  });

  assert.equal(res.aspect, "front");
  assert.equal(res.penetrated, false);
  assert.equal(res.hullPenetrated, false);
  assert.equal(res.result, "deflected");
  assert.equal(typeof res.armorMm, "number");
  assert.equal(typeof res.penetrationMm, "number");
  assert.equal(typeof res.vehicleDamage, "number");
  assert.equal(typeof res.vehicleIntegrity, "number");
  assert.equal(tgt.integrity, Math.round(tgt.damageState.hullHp));
  assert.equal(tgt.combat.integrity, tgt.integrity);
  // Внешние узлы (optics/comms) получили урон несмотря на непробитие корпуса
  const extDamage = res.hitResult.componentDamageApplied.optics + res.hitResult.componentDamageApplied.comms;
  assert.ok(extDamage > 0, "непробитие ОФ должно повреждать внешние узлы (optics/comms)");
});

test("resolveAntiVehicleEngagementShot: пробитие кумулятивной БЧ вызывает пожар -> stepVehicleFireTurn шагает без ручной подкладки", () => {
  let ignitedUnit = null;
  for (let seed = 1; seed <= 40; seed += 1) {
    const atk = { id: "atgm_1", side: "zsu", position: { easting: 1000, northing: 500 } };
    const tgt = {
      id: "t72_rear",
      side: "rf",
      vehicleProfileId: "t72b",
      headingDeg: 0,
      position: { easting: 1000, northing: 1000 },
      defense: { smokeLaunchers: { charges: 0 }, koep: { installed: false }, hardKillAps: { installed: false, ammo: 0 } },
      soldiers: [{ id: "c1", alive: true }, { id: "c2", alive: true }, { id: "c3", alive: true }],
    };
    const res = resolveAntiVehicleEngagementShot({
      attackerUnit: atk,
      targetUnit: tgt,
      weaponSpec: "rpg7_pg7vl",
      rangeM: 500,
      hitRollPassed: true,
      rng: createRng(seed),
    });
    assert.equal(res.aspect, "rear");
    assert.equal(res.penetrated, true);
    assert.equal(res.result, "penetrated");
    assert.ok(res.vehicleDamage >= 10);
    assert.equal(tgt.integrity, Math.round(tgt.damageState.hullHp));
    if (res.ignited) {
      ignitedUnit = tgt;
      assert.ok(res.crewCasualties.length >= 1, "пробитие должно вызывать потери экипажа");
      break;
    }
  }
  assert.ok(ignitedUnit, "серия пробитий кумулятивной БЧ должна вызывать возгорание");
  assert.equal(ignitedUnit.damageState.fire.active, true);

  // Следующий ход: stepVehicleFireTurn работает прямо по unit.damageState
  const fireStep = stepVehicleFireTurn(ignitedUnit.damageState, { rng: createRng(777) });
  assert.ok(fireStep.state.fire.turnsBurning >= 1 || !fireStep.state.fire.active);
});

test("resolveAntiVehicleEngagementShot: evaluateAtgmDefense (дым -> onSpawnSmoke, КОЭП, КАЗ)", () => {
  // requirement change 2027-01-01: universal sandbox — explicit battle frame
  const fs = createFireSupportState({ turn: 1, frame: { kind: "utm", zone: 36, hemisphere: "N" } });
  let smokeSpawned = 0;
  let interceptedBySmoke = false;
  for (let seed = 1; seed <= 30; seed += 1) {
    const atk = { id: "atgm_team", side: "zsu", position: { easting: 500000, northing: 5601200 } };
    const tgt = {
      id: "t72_def",
      side: "rf",
      vehicleProfileId: "t72b",
      headingDeg: 0,
      // requirement change 2027-01-01: universal sandbox — explicit battle frame
      position: { easting: 500000, northing: 5600000, zone: 36, hemisphere: "N" },
    };
    const res = resolveAntiVehicleEngagementShot({
      attackerUnit: atk,
      targetUnit: tgt,
      weaponSpec: "stugna",
      rangeM: 1200,
      hitRollPassed: true,
      rng: createRng(seed),
      onSpawnSmoke: (opts) => {
        smokeSpawned += 1;
        spawnLocalSmokeScreen(fs, opts);
      },
    });
    if (res.intercepted && res.defenseResult?.outcome === "obscured_smoke") {
      interceptedBySmoke = true;
      assert.equal(res.result, "intercepted");
      assert.equal(res.vehicleDamage, 0);
      break;
    }
  }
  assert.ok(smokeSpawned > 0, "срабатывание дымовых гранатомётов должно вызывать onSpawnSmoke");
  assert.ok(interceptedBySmoke, "дымовая завеса должна срывать наведение ПТУР");
  assert.ok(getActiveSmokeScreens(fs).length > 0, "локальная завеса должна появиться в едином реестре дыма");

  // Hard-kill КАЗ
  let interceptedByAps = false;
  for (let seed = 1; seed <= 30; seed += 1) {
    const tgtAps = {
      id: "t_aps",
      side: "rf",
      vehicleProfileId: "t72b",
      headingDeg: 0,
      position: { easting: 500000, northing: 5600000, zone: 36 },
      defense: {
        smokeLaunchers: { charges: 0 },
        koep: { installed: false },
        hardKillAps: { installed: true, name: "КАЗ", ammo: 4 },
      },
    };
    const res = resolveAntiVehicleEngagementShot({
      attackerUnit: { id: "a", position: { easting: 500000, northing: 5600300 } },
      targetUnit: tgtAps,
      weaponSpec: "rpg7",
      rangeM: 300,
      hitRollPassed: true,
      rng: createRng(seed),
    });
    if (res.intercepted && res.defenseResult?.outcome === "intercepted_hard_kill") {
      interceptedByAps = true;
      assert.equal(tgtAps.damageState.defense.hardKillAps.ammo, 3);
      break;
    }
  }
  assert.ok(interceptedByAps, "КАЗ должен перехватывать РПГ");
});

test("getVehicleComponentModifiers: влияние повреждённых/уничтоженных узлов и missionKill", () => {
  const u = { id: "bmp_mod", vehicleProfileId: "bmp2" };
  ensureVehicleDamageState(u);
  const okMods = getVehicleComponentModifiers(u);
  assert.equal(okMods.canMove, true);
  assert.equal(okMods.speedMult, 1);
  assert.equal(okMods.canFireMain, true);
  assert.equal(okMods.fireAccuracyMult, 1);
  assert.equal(okMods.commsDegraded, false);
  assert.equal(okMods.missionKill, false);

  u.damageState.components.mobility.status = "damaged";
  u.damageState.components.weapons.status = "damaged";
  u.damageState.components.optics.status = "destroyed";
  u.damageState.components.comms.status = "damaged";
  const degMods = getVehicleComponentModifiers(u);
  assert.equal(degMods.canMove, true);
  assert.equal(degMods.speedMult, 0.55);
  assert.equal(degMods.canFireMain, true);
  assert.ok(degMods.fireAccuracyMult < 0.3, "повреждённое орудие + уничтоженная оптика резко снижают точность");
  assert.deepEqual(degMods.opticsAvailable, ["naked_eye"]);
  assert.equal(degMods.commsDegraded, true);

  u.damageState.components.mobility.status = "destroyed";
  u.damageState.missionKill = true;
  const mkMods = getVehicleComponentModifiers(u);
  assert.equal(mkMods.canMove, false);
  assert.equal(mkMods.speedMult, 0);
  assert.equal(mkMods.missionKill, true);
});

test("applyIndirectImpactToVehicle (контракт FRAGO): прямое/близкое попадание 152-мм по крыше и промах вне радиуса", () => {
  const bmp = { id: "bmp_art", vehicleProfileId: "bmp2", position: { easting: 500000, northing: 5600000, zone: 36 } };
  // Промах в 120 м — вне радиуса
  const miss = applyIndirectImpactToVehicle(
    bmp,
    { easting: 500120, northing: 5600000, roundIndex: 0 },
    { caliberMm: 152, ammoType: "he", fragRadiusM: 60 },
    createRng(11),
  );
  assert.equal(miss.hit, false);
  assert.equal(miss.vehicleDamage, 0);
  assert.equal(bmp.integrity, 100);

  // Прямое попадание 152-мм ОФ по крыше БМП-2 (12 мм крыша)
  const hit = applyIndirectImpactToVehicle(
    bmp,
    { easting: 500001, northing: 5600000, roundIndex: 1 },
    { caliberMm: 152, ammoType: "he", fragRadiusM: 60 },
    createRng(12),
  );
  assert.equal(hit.hit, true);
  assert.equal(hit.directHit, true);
  assert.equal(hit.aspect, "top");
  assert.equal(hit.hullPenetrated, true);
  assert.ok(hit.vehicleDamage > 0);
  assert.equal(bmp.integrity, Math.round(bmp.damageState.hullHp));
  assert.ok(bmp.integrity < 100);
});

test("детерминизм моста баллистики при одинаковом seed", () => {
  const runOnce = () => {
    const atk = { id: "a", position: { easting: 1000, northing: 1800 } };
    const tgt = { id: "t", vehicleProfileId: "bmp2", headingDeg: 90, position: { easting: 1000, northing: 1000 } };
    const res = resolveAntiVehicleEngagementShot({
      attackerUnit: atk,
      targetUnit: tgt,
      weaponSpec: "2a42_30mm",
      rangeM: 800,
      rng: createRng(2026),
    });
    return {
      result: res.result,
      armorMm: res.armorMm,
      penetrationMm: res.penetrationMm,
      vehicleDamage: res.vehicleDamage,
      vehicleIntegrity: res.vehicleIntegrity,
      hullHp: tgt.damageState.hullHp,
      comp: tgt.damageState.components,
    };
  };
  assert.deepEqual(runOnce(), runOnce());
});

// ---------------------------------------------------------------------------
// 5. Пехотная баллистика: локализация, зональный СИБЗ, падение пробития, сплэш
// ---------------------------------------------------------------------------

test("rollHitLocation: dug_in / trench защищает ноги и чаще поражает голову/плечи, чем standing", () => {
  const countLocations = (opts) => {
    const r = createRng(9001);
    const counts = { leg: 0, arm: 0, torso: 0, shoulder: 0, head: 0 };
    for (let i = 0; i < 600; i += 1) counts[rollHitLocation(r, opts)] += 1;
    return counts;
  };
  const open = countLocations({ stance: "standing", coverId: "open" });
  const dug = countLocations({ stance: "dug_in", coverId: "trench" });
  assert.ok(dug.leg < open.leg * 0.25, `dug_in должен сильно снижать попадания в ноги (${dug.leg} vs ${open.leg})`);
  assert.ok(dug.head > open.head * 1.8, `dug_in увеличивает долю попаданий в голову (${dug.head} vs ${open.head})`);
});

test("evaluatePersonalArmor: зональный СИБЗ (торс/голова vs ноги) и падение пробития с дальностью", () => {
  const soldier = { id: "s1", personalArmorId: "vest_br4_helmet" };
  // Ноги не защищены бронежилетом Бр4
  const legRes = evaluatePersonalArmor(soldier, "leg", "ak74", 100, createRng(1));
  assert.equal(legRes.protected, false);
  assert.equal(legRes.stopped, false);

  // Голова защищена шлемом (4 мм): в упор АК-74 (7 мм) пробивает, на 550 м (~2.3 мм) шлем держит
  const penNear = interpolatePenetrationMm("ak74", 50);
  const penFar = interpolatePenetrationMm("ak74", 550);
  assert.ok(penNear > penFar * 2, "кинетическое пробитие должно падать с дальностью");

  const headNear = evaluatePersonalArmor(soldier, "head", "ak74", 50, createRng(5));
  assert.equal(headNear.protected, true);
  assert.equal(headNear.stopped, false, "на 50 м АК-74 пробивает шлем (7 мм > 4 мм)");

  let stoppedAtFar = 0;
  const r = createRng(55);
  for (let i = 0; i < 40; i += 1) {
    if (evaluatePersonalArmor(soldier, "head", "ak74", 550, r).stopped) stoppedAtFar += 1;
  }
  assert.ok(stoppedAtFar > 20, "на 550 м шлем должен останавливать большинство пуль АК-74");

  // Торс (9 мм Бр4) держит пулю АК-74 на 100 м (6 мм)
  let torsoStopped = 0;
  const r2 = createRng(77);
  for (let i = 0; i < 40; i += 1) {
    if (evaluatePersonalArmor(soldier, "torso", "ak74", 100, r2).stopped) torsoStopped += 1;
  }
  assert.ok(torsoStopped > 20, "Бр4 на торсе должен останавливать пули АК-74");
});

test("resolveInfantryBlastSplash: осколочный сплэш ГП-25 по соседним бойцам и защита окопа", () => {
  const makeSquad = (id, cover) => ({
    id,
    cover,
    position: { easting: 1000, northing: 1000 },
    soldiers: Array.from({ length: 6 }, (_, i) => ({
      id: `${id}_s${i}`,
      alive: true,
      personalArmorId: "vest_br3",
      position: { easting: 1000 + i * 1.2, northing: 1000 },
    })),
  });
  const nearby = {
    id: "sq_near",
    cover: "open",
    position: { easting: 1003, northing: 1002 },
    soldiers: [{ id: "near_s0", alive: true, position: { easting: 1003, northing: 1002 } }],
  };

  let openWounded = 0;
  let dugWounded = 0;
  for (let seed = 1; seed <= 25; seed += 1) {
    const rOpen = resolveInfantryBlastSplash({
      impactPoint: { easting: 1001, northing: 1000 },
      targetUnit: makeSquad("sq_open", "open"),
      nearbyUnits: [nearby],
      weaponSpec: "gp25",
      rng: createRng(seed),
    });
    openWounded += rOpen.totalWounded;
    if (seed === 1) {
      assert.ok(rOpen.affected.some((a) => a.unitId === "sq_near"), "сплэш должен захватывать бойцов соседнего подразделения");
    }

    const rDug = resolveInfantryBlastSplash({
      impactPoint: { easting: 1001, northing: 1000 },
      targetUnit: makeSquad("sq_dug", "trench"),
      weaponSpec: "gp25",
      rng: createRng(seed),
    });
    dugWounded += rDug.totalWounded;
  }
  assert.ok(openWounded > 0, "разрыв ГП-25 в открытом поле должен ранить бойцов");
  assert.ok(dugWounded < openWounded, `окоп должен снижать потери от осколков (${dugWounded} vs ${openWounded})`);
});

test("RPG-7 vs BTR-80: no smoke interception; ATGM vs BTR-80 smoke can defeat", () => {
  const front = { id: "shooter", side: "zsu", position: { easting: 500000, northing: 5600200 } };
  const rear = { id: "shooter", side: "zsu", position: { easting: 500000, northing: 5599800 } };
  const makeBtr = (defense) => ({
    id: "btr_target",
    side: "rf",
    vehicleProfileId: "btr80",
    headingDeg: 0,
    position: { easting: 500000, northing: 5600000, zone: 36 },
    ...(defense ? { defense } : {}),
  });
  const smokeCharges = OVT_COMBAT_PROFILES.vehicles.btr80.defense.smokeLaunchers.charges;
  assert.ok(smokeCharges > 0);

  const unguided = [
    "rpg7", "rpg7_pg7vl", "rpg26",
    { weaponId: "rpg7", guidance: "laser", guided: true },
    { weaponId: "custom_unguided", kind: "anti_armor", warheadType: "HEAT", penetrationMm: 300, guidance: "unguided" },
    { weaponId: "custom_absent", kind: "anti_armor", warheadType: "HEAT", penetrationMm: 300 },
  ];
  for (const weaponSpec of unguided) {
    for (let seed = 1; seed <= 30; seed += 1) {
      let spawned = 0;
      const tgt = makeBtr();
      const res = resolveAntiVehicleEngagementShot({
        attackerUnit: front, targetUnit: tgt, weaponSpec, rangeM: 200,
        hitRollPassed: true, rng: createRng(seed), onSpawnSmoke: () => { spawned += 1; },
      });
      assert.equal(res.intercepted, false);
      assert.equal(res.defenseResult.softKillTriggered, false);
      assert.equal(res.defenseResult.smokeUsed, false);
      assert.equal(spawned, 0);
      assert.equal(tgt.damageState.defense.smokeLaunchers.charges, smokeCharges);
      assert.ok(res.ballisticResult, "неуправляемый выстрел должен перейти к расчёту баллистики");
    }
  }

  for (const weaponId of ["fagot", "stugna", "javelin"]) {
    let defeatedBySmoke = 0;
    for (let seed = 1; seed <= 30; seed += 1) {
      let spawned = 0;
      const tgt = makeBtr();
      const res = resolveAntiVehicleEngagementShot({
        attackerUnit: front, targetUnit: tgt, weaponSpec: { weaponId }, rangeM: 200,
        hitRollPassed: true, rng: createRng(seed), onSpawnSmoke: () => { spawned += 1; },
      });
      assert.equal(res.defenseResult.smokeUsed, true);
      assert.equal(spawned, 1);
      assert.equal(tgt.damageState.defense.smokeLaunchers.charges, smokeCharges - 1);
      if (res.defenseResult.outcome === "obscured_smoke") {
        defeatedBySmoke += 1;
        assert.equal(res.intercepted, true);
        assert.equal(res.vehicleDamage, 0);
      }
    }
    assert.ok(defeatedBySmoke > 0, "дым должен срывать наведение: " + weaponId);
  }

  for (const guidance of ["wire", "beam_riding", "laser", "ir", "ir_f_and_f", "tv"]) {
    assert.equal(isGuidedInFlight({ guidance }), true, guidance);
  }
  for (const guidance of [undefined, null, "", "manual", "unguided"]) {
    assert.equal(isGuidedInFlight({ guidance, guided: true }), false);
  }

  const koepOnly = evaluateAtgmDefense(
    createVehicleDamageState({ koep: { installed: true, charges: 2 } }),
    { type: "rpg", guidance: "manual" },
    { rng: createRng(1) },
  );
  assert.equal(koepOnly.koepUsed, false);
  assert.equal(koepOnly.remainingDefense.koep.charges, 2);

  // КАЗ перехватывает РПГ в своём секторе, но не вне сектора и без боезапаса.
  const apsDefense = (extra = {}) => ({
    smokeLaunchers: { charges: smokeCharges },
    koep: { installed: false },
    hardKillAps: { installed: true, name: "Арена", ammo: 4, sectorDeg: 120, maxSpeedMps: 900, ...extra },
  });
  let apsIntercepts = 0;
  for (let seed = 1; seed <= 30; seed += 1) {
    const tgt = makeBtr(apsDefense());
    const res = resolveAntiVehicleEngagementShot({
      attackerUnit: front, targetUnit: tgt, weaponSpec: "rpg7", rangeM: 200,
      hitRollPassed: true, rng: createRng(seed),
    });
    assert.equal(res.defenseResult.smokeUsed, false);
    assert.equal(res.defenseResult.hardKillTriggered, true);
    assert.equal(tgt.damageState.defense.hardKillAps.ammo, 3);
    if (res.defenseResult.outcome === "intercepted_hard_kill") apsIntercepts += 1;

    for (const [attackerUnit, extra] of [
      [rear, {}],
      [rear, { sectorDeg: undefined, sectors: ["front"] }],
      [front, { maxSpeedMps: 100 }],
      [front, { ammo: 0 }],
    ]) {
      const blocked = resolveAntiVehicleEngagementShot({
        attackerUnit, targetUnit: makeBtr(apsDefense(extra)), weaponSpec: "rpg7", rangeM: 200,
        hitRollPassed: true, rng: createRng(seed),
      });
      assert.equal(blocked.intercepted, false);
      assert.equal(blocked.defenseResult.softKillTriggered, false);
      assert.equal(blocked.defenseResult.hardKillTriggered, false);
      assert.equal(blocked.defenseResult.apsAmmoUsed, false);
    }
  }
  assert.ok(apsIntercepts > 0, "КАЗ должен перехватывать РПГ в своём секторе");
});

test("resolveOvtWeaponProfile: каталог главный, legacy-объект дополняет только отсутствующие поля", () => {
  for (const [id, catalog] of Object.entries(OVT_COMBAT_PROFILES.weapons)) {
    const legacy = {
      weaponId: id,
      penetrationMm: 9999,
      guidance: "laser",
      guided: true,
      caliberMm: 1,
      kind: "legacy_kind",
      penetrationByRangeM: [[0, 9999]],
      legacyLabel: "дополнительное поле",
    };
    const before = JSON.stringify(legacy);
    const res = resolveOvtWeaponProfile(legacy);
    for (const [key, value] of Object.entries(catalog)) {
      assert.deepEqual(res[key], value, id + "." + key);
    }
    assert.equal(res.legacyLabel, "дополнительное поле");
    assert.equal(JSON.stringify(legacy), before, "входной объект не должен изменяться");
  }

  const rpg = resolveOvtWeaponProfile({
    id: "rpg7", guided: true, guidance: "ir", penetrationByRangeM: [[0, 9999]],
  });
  assert.equal(rpg.guidance, "manual");
  assert.equal(rpg.guided, undefined);
  assert.equal(interpolatePenetrationMm(rpg, 100), OVT_COMBAT_PROFILES.weapons.rpg7.penetrationMm);

  // ak74 не задаёт speedMps: legacy-поле заполняет пробел.
  assert.equal(OVT_COMBAT_PROFILES.weapons.ak74.speedMps, undefined);
  assert.equal(resolveOvtWeaponProfile({ id: "ak74", speedMps: 900 }).speedMps, 900);

  const variant = resolveOvtWeaponProfile({ weaponId: "2a46_125mm", warheadType: "AP" }, "HE");
  assert.equal(variant.warheadType, "HE");
  assert.deepEqual(variant.penetrationByRangeM, OVT_COMBAT_PROFILES.weapons["2a46_125mm"].ammoVariants.HE.penetrationByRangeM);

  const custom = { weaponId: "custom_weapon", kind: "anti_armor", penetrationMm: 123 };
  assert.deepEqual(resolveOvtWeaponProfile(custom), custom);
  assert.deepEqual(resolveOvtWeaponProfile("rpg7"), { weaponId: "rpg7", ...OVT_COMBAT_PROFILES.weapons.rpg7 });
});


// ---------------------------------------------------------------------------
// 6. Статическая гигиена
// ---------------------------------------------------------------------------

test("гигиена: 0 Math.random, 0 запрещённой аббревиатуры, 0 сетевых URL, 0 node:fs в модулях src/", () => {
  const forbiddenAbbr = String.fromCharCode(0x0411, 0x0420, 0x041e);
  const srcFiles = [
    "src/smoke_registry.js",
    "src/combat_ballistics_bridge.js",
    "src/fow_istar.js",
    "src/ovt_catalog.js",
    "src/battle_replay.js",
    "src/vehicle_damage_ballistics.js",
    "data/ovt_combat_profiles.json",
  ];
  for (const rel of srcFiles) {
    const body = readFileSync(new URL("../" + rel, import.meta.url), "utf8");
    assert.ok(!body.includes("Math." + "random("), `${rel} не должен содержать Math.random`);
    assert.ok(!body.includes(forbiddenAbbr), `${rel} не должен содержать запрещённую аббревиатуру`);
    assert.ok(!body.includes("https" + "://"), `${rel} не должен содержать https://`);
    assert.ok(!body.includes("node:fs"), `${rel} не должен импортировать node:fs (браузерная совместимость)`);
  }
});

console.log(`\n[combat_physics] Итого: ${passed}/${passed + failed} пройдено, ${failed} провалено`);
if (failed > 0) process.exit(1);
