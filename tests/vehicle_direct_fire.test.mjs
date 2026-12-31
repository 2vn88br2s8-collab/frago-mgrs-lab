// tests/vehicle_direct_fire.test.mjs — Этап 2b: баллистика техники в прямом огне.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  createGameState,
  setUnitFireTarget,
  setUnitRoute,
  resolveTurn,
  serializeGameState,
  buildTurnSummary,
  getUnitCombatStatus,
} from "../src/turn_engine.js";
import { canSquadEngage, resolveSquadVolley } from "../src/squad_combat.js";
import { buildIntelViewForSide } from "../src/fow_istar.js";
import {
  ensureVehicleDamageState,
  getVehicleComponentModifiers,
} from "../src/combat_ballistics_bridge.js";
import { isAliveUnit, evaluateSandboxVictory } from "../src/victory.js";
import { offsetMeters } from "../src/mgrs.js";

const ORIGIN = { lat: 50.59, lon: 30.22 };

function makeCrew(prefix, count = 3) {
  const billets = ["gunner", "commander", "driver"];
  return Array.from({ length: count }, (_, i) => ({
    id: `${prefix}_s${i + 1}`,
    fullName: `Экипаж ${prefix}-${i + 1}`,
    billetId: billets[i] || `crew_${i + 1}`,
    primaryWeaponId: "ak74",
    statuses: {
      casualtyStatus: "healthy",
      consciousness: "conscious",
      suppression: 0,
      morale: 90,
      fatigue: 0,
      wounds: [],
    },
    ammo: { ak74: 120 },
  }));
}

function makeAtgmTeam(prefix, weapons) {
  return weapons.map((w, i) => ({
    id: `${prefix}_s${i + 1}`,
    fullName: `Оператор ${prefix}-${i + 1}`,
    billetId: "atgm_operator",
    primaryWeaponId: w,
    statuses: {
      casualtyStatus: "healthy",
      consciousness: "conscious",
      suppression: 0,
      morale: 95,
      fatigue: 0,
      wounds: [],
    },
    ammo: { [w]: 6 },
  }));
}

function buildControlScenario(seed = 20260202) {
  const state = createGameState({
    seed,
    playerSide: "zsu",
    aiEnabled: false,
    useTerrainDem: false,
    turnDurationMin: 10,
    units: [
      {
        id: "zsu_atgm",
        name: "Расчёт ПТРК ЗСУ",
        side: "zsu",
        position: ORIGIN,
        facingDeg: 90,
        soldiers: makeAtgmTeam("zat", ["stugna", "rpg7_pg7vl", "rpg7"]),
      },
      {
        id: "zsu_bmp",
        name: "БМП-2 ЗСУ",
        side: "zsu",
        vehicleProfileId: "bmp2",
        kind: "vehicle",
        position: offsetMeters(ORIGIN, 0, 80),
        facingDeg: 90,
        headingDeg: 90,
        soldiers: makeCrew("zbmp", 3),
      },
      {
        id: "rf_bmp",
        name: "БМП-2 РФ",
        side: "rf",
        vehicleProfileId: "bmp2",
        kind: "vehicle",
        position: offsetMeters(ORIGIN, 260, 80),
        facingDeg: 0,
        headingDeg: 0, // бортом к ЗСУ
        soldiers: makeCrew("rbmp", 3),
      },
      {
        id: "rf_tank",
        name: "Т-72Б РФ",
        side: "rf",
        vehicleProfileId: "t72b",
        kind: "vehicle",
        position: offsetMeters(ORIGIN, 280, 0),
        facingDeg: 180,
        headingDeg: 180, // бортом к ЗСУ
        soldiers: makeCrew("rtank", 3),
      },
    ],
  });

  const byId = (id) => state.units.find((u) => u.id === id);
  const zsuAtgm = byId("zsu_atgm");
  const zsuBmp = byId("zsu_bmp");
  const rfBmp = byId("rf_bmp");
  const rfTank = byId("rf_tank");

  setUnitFireTarget(state, zsuAtgm.id, rfTank.id);
  setUnitFireTarget(state, zsuBmp.id, rfBmp.id);
  rfBmp.fireTargetId = zsuBmp.id;
  rfTank.fireTargetId = zsuBmp.id;

  return { state, zsuAtgm, zsuBmp, rfBmp, rfTank };
}

function stateHash(state) {
  return crypto.createHash("sha256").update(JSON.stringify(serializeGameState(state))).digest("hex");
}

test("1. Direct fire routes through ballistics bridge, initializes damageState and causes component damage", () => {
  const { state, zsuBmp, rfBmp, rfTank } = buildControlScenario(20260202);
  let sawComponentDamage = false;

  for (let t = 0; t < 3; t++) {
    resolveTurn(state);
    for (const u of [zsuBmp, rfBmp, rfTank]) {
      if (u.damageState?.components) {
        const comps = Object.values(u.damageState.components);
        if (comps.some((c) => c.hp < 100 || c.status !== "ok")) sawComponentDamage = true;
      }
    }
  }

  // Прямой вызов resolveSquadVolley с возвратом расширенных и legacy-полей
  const { state: s2, zsuAtgm: atk, rfBmp: tgt } = buildControlScenario(20260205);
  const volley = resolveSquadVolley(atk, tgt, { rng: s2.rng, turn: 1, returnFire: true });
  const vehicleShots = [...(volley.shots || []), ...(volley.returnFire?.shots || [])].filter(
    (sh) => sh.hit && sh.result !== "miss"
  );
  assert.ok(vehicleShots.length > 0, "должен быть хотя бы один результативный выстрел по технике");
  for (const sh of vehicleShots) {
    assert.equal(typeof sh.armorMm, "number", "legacy armorMm");
    assert.equal(typeof sh.penetrationMm, "number", "legacy penetrationMm");
    assert.equal(typeof sh.penetrated, "boolean", "legacy penetrated");
    assert.equal(typeof sh.vehicleDamage, "number", "legacy vehicleDamage");
    assert.equal(typeof sh.vehicleIntegrity, "number", "legacy vehicleIntegrity");
    assert.ok(["penetrated", "deflected", "intercepted", "dud"].includes(sh.result), "legacy result");
    assert.ok(["front", "side", "rear", "top"].includes(sh.aspect), "bridge aspect");
    assert.equal(typeof sh.missionKill, "boolean", "bridge missionKill");
  }

  assert.ok(tgt.damageState && tgt.damageState.components, "у цели создано damageState");
  assert.ok(sawComponentDamage, "в контрольном бою зафиксировано покомпонентное повреждение техники");
});

test("2. Mobility kill blocks movement and damaged mobility slows movement", () => {
  // 2a. Mobility kill (mobility = destroyed) -> движение заблокировано, но юнит не уничтожен
  const s1 = createGameState({
    seed: 101,
    playerSide: "zsu",
    aiEnabled: false,
    useTerrainDem: false,
    units: [{
      id: "bmp_immob",
      name: "БМП-2 (обездвижена)",
      side: "zsu",
      vehicleProfileId: "bmp2",
      kind: "vehicle",
      position: ORIGIN,
      soldiers: makeCrew("bi", 3),
    }],
  });
  const bmpImmob = s1.units[0];
  const ds1 = ensureVehicleDamageState(bmpImmob);
  ds1.components.mobility.hp = 0;
  ds1.components.mobility.status = "destroyed";
  ds1.missionKill = true;
  ds1.destroyed = false;

  const dest = offsetMeters(ORIGIN, 600, 0);
  const routeRes1 = setUnitRoute(s1, bmpImmob.id, [dest], { maneuverMode: "contact" });
  assert.equal(routeRes1.ok, true, "маршрут для bmpImmob принят: " + JSON.stringify(routeRes1));
  const rep1 = resolveTurn(s1);
  const mv1 = rep1.movedUnits.find((m) => m.unitId === bmpImmob.id);
  assert.equal(mv1.movedM, 0, "при mobility kill техника не двигается");
  assert.ok(String(mv1.halted || "").includes("обездвижена"), "причина остановки указывает на обездвиживание");
  assert.equal(bmpImmob.destroyed, false, "mobility kill не уничтожает технику");

  // 2b. Damaged mobility (speedMult = 0.55) vs healthy vehicle
  const s2 = createGameState({
    seed: 102,
    playerSide: "zsu",
    aiEnabled: false,
    useTerrainDem: false,
    turnDurationMin: 2,
    units: [
      {
        id: "bmp_ok",
        name: "БМП-2 (исправна)",
        side: "zsu",
        vehicleProfileId: "bmp2",
        kind: "vehicle",
        position: ORIGIN,
        soldiers: makeCrew("bok", 3),
      },
      {
        id: "bmp_dmg",
        name: "БМП-2 (повреждена ходовая)",
        side: "zsu",
        vehicleProfileId: "bmp2",
        kind: "vehicle",
        position: offsetMeters(ORIGIN, 0, 50),
        soldiers: makeCrew("bdmg", 3),
      },
    ],
  });
  const bmpOk = s2.units[0];
  const bmpDmg = s2.units[1];
  const ds2 = ensureVehicleDamageState(bmpDmg);
  ds2.components.mobility.hp = 40;
  ds2.components.mobility.status = "damaged";

  setUnitRoute(s2, bmpOk.id, [offsetMeters(ORIGIN, 2000, 0)], { maneuverMode: "contact" });
  setUnitRoute(s2, bmpDmg.id, [offsetMeters(ORIGIN, 2000, 50)], { maneuverMode: "contact" });
  const rep2 = resolveTurn(s2);
  const mOk = rep2.movedUnits.find((m) => m.unitId === bmpOk.id).movedM;
  const mDmg = rep2.movedUnits.find((m) => m.unitId === bmpDmg.id).movedM;
  assert.ok(mOk > 0 && mDmg > 0, "обе машины сдвинулись");
  assert.ok(mDmg < mOk * 0.75, `повреждённая ходовая замедляет движение (${mDmg} м против ${mOk} м)`);
});

test("3. Firepower kill blocks main gun and damaged weapons/optics degrade accuracy", () => {
  const s = createGameState({
    seed: 202,
    playerSide: "zsu",
    aiEnabled: false,
    useTerrainDem: false,
    units: [
      {
        id: "zsu_tank",
        name: "Т-72Б ЗСУ",
        side: "zsu",
        vehicleProfileId: "t72b",
        kind: "vehicle",
        position: ORIGIN,
        soldiers: makeCrew("zt", 1), // только наводчик -> только основная пушка
      },
      {
        id: "rf_bmp",
        name: "БМП-2 РФ",
        side: "rf",
        vehicleProfileId: "bmp2",
        kind: "vehicle",
        position: offsetMeters(ORIGIN, 300, 0),
        soldiers: makeCrew("rt", 3),
      },
    ],
  });
  const tank = s.units[0];
  const target = s.units[1];

  const healthyVolley = resolveSquadVolley(tank, target, { rng: s.rng.fork("healthy"), turn: 1 });
  assert.equal(healthyVolley.shots.length, 1);
  const healthyPHit = healthyVolley.shots[0].pHit;

  const ds = ensureVehicleDamageState(tank);
  ds.components.weapons.hp = 45;
  ds.components.weapons.status = "damaged";
  const dmgVolley = resolveSquadVolley(tank, target, { rng: s.rng.fork("damaged"), turn: 2 });
  assert.equal(dmgVolley.shots.length, 1);
  assert.ok(dmgVolley.shots[0].pHit < healthyPHit, `повреждённое орудие снижает pHit (${dmgVolley.shots[0].pHit} < ${healthyPHit})`);

  ds.components.weapons.hp = 0;
  ds.components.weapons.status = "destroyed";
  ds.missionKill = true;
  ds.destroyed = false;

  const chk = canSquadEngage(tank, target, { turn: 3 });
  assert.equal(chk.ok, false, "при firepower kill основная пушка заблокирована");
  const status = getUnitCombatStatus(s, tank.id);
  assert.equal(status.fire.canFire, false);
  assert.equal(status.fire.reason, "weapon_disabled");
});

test("4. Optics damage degrades detection and comms damage degrades/loses comms", () => {
  const s = createGameState({
    seed: 303,
    playerSide: "zsu",
    aiEnabled: false,
    useTerrainDem: false,
    units: [
      {
        id: "zsu_hq",
        name: "КП ЗСУ",
        side: "zsu",
        isHq: true,
        position: ORIGIN,
        soldiers: makeCrew("hq", 2),
      },
      {
        id: "bmp_h",
        name: "БМП-2 (оптика ОК)",
        side: "zsu",
        vehicleProfileId: "bmp2",
        kind: "vehicle",
        position: offsetMeters(ORIGIN, 50, 0),
        soldiers: makeCrew("bh", 3),
      },
      {
        id: "bmp_b",
        name: "БМП-2 (оптика и связь выбиты)",
        side: "zsu",
        vehicleProfileId: "bmp2",
        kind: "vehicle",
        position: offsetMeters(ORIGIN, 50, 10),
        soldiers: makeCrew("bb", 3),
      },
      {
        id: "rf_far",
        name: "БМП-2 РФ (далеко)",
        side: "rf",
        vehicleProfileId: "bmp2",
        kind: "vehicle",
        position: offsetMeters(ORIGIN, 1100, 0),
        soldiers: makeCrew("rfar", 3),
      },
    ],
  });
  const bmpHealthy = s.units.find((u) => u.id === "bmp_h");
  const bmpBlind = s.units.find((u) => u.id === "bmp_b");
  const rfTarget = s.units.find((u) => u.id === "rf_far");

  const dsBlind = ensureVehicleDamageState(bmpBlind);
  dsBlind.components.optics.hp = 0;
  dsBlind.components.optics.status = "destroyed";
  dsBlind.components.comms.hp = 0;
  dsBlind.components.comms.status = "destroyed";

  const rep = resolveTurn(s);
  const detPhase = rep.phases.find((p) => (p.id ?? p.phase ?? p.name) === "detection");
  const rHealthy = detPhase.results.find((r) => r.observerId === bmpHealthy.id && r.targetId === rfTarget.id);
  const rBlind = detPhase.results.find((r) => r.observerId === bmpBlind.id && r.targetId === rfTarget.id);
  assert.ok(rHealthy && rBlind, "оба наблюдателя участвовали в проверке обнаружения");
  assert.ok(rBlind.detectRangeM < rHealthy.detectRangeM * 0.6, `выбитая оптика режет дальность обнаружения (${rBlind.detectRangeM} < ${rHealthy.detectRangeM})`);
  assert.equal(bmpBlind.comms.status, "lost", "выбитая связь переводит comms в lost");
  assert.equal(bmpBlind.comms.linked, false);
  assert.equal(bmpHealthy.comms.linked, true);
});

test("5. Mission kill is separate from destruction and victory/casualty counting respects it", () => {
  const s = createGameState({
    seed: 404,
    playerSide: "zsu",
    aiEnabled: false,
    useTerrainDem: false,
    sandboxVictory: {
      enabled: true,
      maxTurns: 10,
      destructionThresholdPct: 80,
    },
    units: [
      {
        id: "zsu_t",
        name: "Т-72Б ЗСУ",
        side: "zsu",
        vehicleProfileId: "t72b",
        kind: "vehicle",
        position: ORIGIN,
        soldiers: makeCrew("zt5", 3),
      },
      {
        id: "rf_t",
        name: "Т-72Б РФ",
        side: "rf",
        vehicleProfileId: "t72b",
        kind: "vehicle",
        position: offsetMeters(ORIGIN, 2000, 0),
        soldiers: makeCrew("rt5", 3),
      },
    ],
  });
  const rfTank = s.units.find((u) => u.id === "rf_t");
  const ds = ensureVehicleDamageState(rfTank);
  ds.components.mobility.hp = 0;
  ds.components.mobility.status = "destroyed";
  ds.components.weapons.hp = 0;
  ds.components.weapons.status = "destroyed";
  ds.missionKill = true;
  ds.destroyed = false;
  ds.hullHp = 60;
  rfTank.integrity = 60;
  rfTank.destroyed = false;

  const mods = getVehicleComponentModifiers(rfTank);
  assert.equal(mods.missionKill, true);
  assert.equal(mods.canMove, false);
  assert.equal(mods.canFireMain, false);
  assert.equal(rfTank.destroyed, false, "missionKill не выставляет destroyed");
  assert.equal(isAliveUnit(rfTank), true, "missionKill не считается уничтожением в victory.js");

  const vicBefore = evaluateSandboxVictory(s);
  assert.equal(vicBefore.status, "in_progress", "при mission kill без уничтожения бой продолжается");

  ds.destroyed = true;
  ds.hullHp = 0;
  rfTank.integrity = 0;
  rfTank.destroyed = true;
  assert.equal(isAliveUnit(rfTank), false, "уничтоженная техника не считается живой");
});

test("6. Determinism: same seed produces identical state hash, different seed differs", () => {
  const run = (seed) => {
    const { state } = buildControlScenario(seed);
    resolveTurn(state);
    resolveTurn(state);
    return stateHash(state);
  };
  const h1 = run(20260202);
  const h2 = run(20260202);
  const h3 = run(20260203);
  assert.equal(h1, h2, "одинаковый seed даёт побитово идентичный хеш состояния");
  assert.notEqual(h1, h3, "другой seed даёт другой хеш состояния");
});

test("7. Known vs Actual: no enemy vehicle component damage leaks into buildTurnSummary or Known", () => {
  const { state, rfTank } = buildControlScenario(20260202);
  const dsTank = ensureVehicleDamageState(rfTank);
  dsTank.components.mobility.hp = 0;
  dsTank.components.mobility.status = "destroyed";
  dsTank.components.optics.hp = 35;
  dsTank.components.optics.status = "damaged";
  dsTank.missionKill = true;
  dsTank.destroyed = false;

  const rep = resolveTurn(state);
  const summary = buildTurnSummary(state, rep, "zsu");
  const known = buildIntelViewForSide(state, "zsu", { turn: rep.turn });

  assert.ok(summary.enemy.length > 0, "в сводке есть наблюдаемые контакты противника");
  const enemySummaryJson = JSON.stringify(summary.enemy);
  const knownContactsJson = JSON.stringify(known.enemyContacts);

  const forbidden = [
    "damageState",
    "components",
    "missionKill",
    "hullHp",
    "mobility",
    "fireAccuracyMult",
    "opticsRangeMult",
    "commsStatus",
    "ходовой",
    "вооружение выведено",
    "оптика",
  ];
  for (const token of forbidden) {
    assert.equal(enemySummaryJson.includes(token), false, `сводка по противнику не должна раскрывать "${token}"`);
    assert.equal(knownContactsJson.includes(token), false, `Known по противнику не должен раскрывать "${token}"`);
  }
});
