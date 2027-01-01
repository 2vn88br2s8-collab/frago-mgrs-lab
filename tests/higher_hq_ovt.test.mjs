// tests/higher_hq_ovt.test.mjs — Автотесты Блока 10.6 (Резерв батальона + Старший начальник)
// и Блока 10.4 (Справочник ТТХ «ОВТ» из реальных данных движка).

import { readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";

import {
  HIGHER_HQ_SCHEMA,
  RESERVE_UNIT_STATUSES,
  HIGHER_HQ_REQUEST_TYPES,
  HIGHER_HQ_REQUEST_TYPE_LIST,
  HIGHER_HQ_REQUEST_STATUSES,
  HIGHER_FIRE_SALVO_PRESETS,
  HIGHER_RECON_ASSET_PRESETS,
  createBattalionReservePool,
  createHigherHqState,
  commitBattalionReserve,
  requestHigherHqSupport,
  stepHigherHqTurn,
  serializeHigherHqState,
  deserializeHigherHqState,
} from "../src/higher_hq_reserves.js";

import {
  OVT_CATALOG_TITLE,
  OVT_CATEGORIES,
  OVT_CATEGORY_LIST,
  isMaleUav,
  buildOvtCatalog,
  filterOvtCatalog,
  getOvtEntryById,
} from "../src/ovt_catalog.js";

import { WEAPON_PROFILES, VEHICLE_ARMOR } from "../src/squad_combat.js";
import { FIRE_SUPPORT_ASSETS, GNSS_GUIDED_MUNITIONS } from "../src/fire_support.js";
import { FUZE_TYPES, WARHEAD_TYPES } from "../src/vehicle_damage_ballistics.js";
import { getCommsCatalog } from "../src/comms_ew.js";
import { OPTICS_DEVICES } from "../src/fow_istar.js";
import PHYSICAL_PROFILES from "../data/physical_profiles.json" with { type: "json" };

// requirement change 2027-01-01 06:23: only the selected battalion's TOE is available; all higher-HQ grants are disabled
const hqCatalog = JSON.parse(readFileSync(new URL("../data/orbat_catalog.json", import.meta.url), "utf8"));
const hqArchive = JSON.parse(readFileSync(new URL("../data/higher_hq_catalog_archive.json", import.meta.url), "utf8"));
const hqReason = hqCatalog.higherHqSupport.refusalReasonsRu.notInStructure;
const retiredGrant = (side) => Object.fromEntries([[side, Object.fromEntries(
  ["fire", "recon", "engineering"].map((c) => [c, hqArchive.entries.filter((e) => e.category === c).map((e) => e.id)]),
)]]);

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL: ${name}`);
    console.error(err && err.stack ? err.stack : err);
  }
}

// ---------------------------------------------------------------------------
// 1. Резерв батальона: in_reserve -> deploying -> committed, связь и запрет клонирования
// ---------------------------------------------------------------------------
test("1. Резерв батальона: проверка связи, ввод в район MGRS, переходы и запрет клонирования", () => {
  const state = createHigherHqState({
    side: "zsu",
    seed: 10601,
    reserves: [
      { id: "res_mech_1", nameRu: "3-й мех. взвод (резерв)", type: "mechanized_platoon", echelon: "platoon", strength: 28 },
      { id: "res_tank_1", nameRu: "Танковый взвод (резерв)", type: "tank_platoon", echelon: "platoon", strength: 9 },
    ],
  });

  // Все стартуют strictly in_reserve
  assert.equal(state.battalionReserves.units.length, 2);
  for (const u of state.battalionReserves.units) {
    assert.equal(u.status, RESERVE_UNIT_STATUSES.IN_RESERVE);
    assert.equal(u.spawned, false);
  }

  // Отказ при потере связи КП батальона — статус остаётся in_reserve
  const noComms = commitBattalionReserve(state, "res_mech_1", {
    entryPoint: { lat: 50.63, lon: 30.11 },
    deployDelayTurns: 2,
    task: "Контратака на правом фланге",
    commsOk: false,
    turn: 1,
  });
  assert.equal(noComms.ok, false);
  assert.equal(noComms.reasonCode, "no_comms");
  assert.equal(state.battalionReserves.units[0].status, RESERVE_UNIT_STATUSES.IN_RESERVE);
  assert.equal(state.committedUnits.length, 0);

  // Успешный ввод со связью и задержкой 2 хода
  const okOrder = commitBattalionReserve(state, "res_mech_1", {
    entryPoint: { lat: 50.63, lon: 30.11 },
    deployDelayTurns: 2,
    task: "Контратака на правом фланге",
    commsOk: true,
    turn: 1,
  });
  assert.equal(okOrder.ok, true);
  assert.equal(okOrder.status, RESERVE_UNIT_STATUSES.DEPLOYING);
  assert.ok(okOrder.entryPoint.mgrs && okOrder.entryPoint.mgrs.length > 5, "Нормализованный MGRS обязателен");
  assert.ok(Number.isFinite(okOrder.entryPoint.eastingM) && Number.isFinite(okOrder.entryPoint.northingM));

  // Повторный приказ во время выдвижения запрещён (без клонирования)
  const dupWhileDeploying = commitBattalionReserve(state, "res_mech_1", {
    entryPoint: { lat: 50.64, lon: 30.12 },
    deployDelayTurns: 1,
    commsOk: true,
    turn: 1,
  });
  assert.equal(dupWhileDeploying.ok, false);
  assert.equal(dupWhileDeploying.reasonCode, "already_committed");

  // Ход 2: ещё в пути (deployRemainingTurns: 2 -> 1)
  const t2 = stepHigherHqTurn(state, { turn: 2 });
  assert.equal(t2.newlyCommittedUnits.length, 0);
  assert.equal(state.battalionReserves.units[0].status, RESERVE_UNIT_STATUSES.DEPLOYING);

  // Ход 3: выходит на поле боя (deployRemainingTurns: 1 -> 0 -> committed)
  const t3 = stepHigherHqTurn(state, { turn: 3 });
  assert.equal(t3.newlyCommittedUnits.length, 1);
  assert.equal(t3.newlyCommittedUnits[0].id, "res_mech_1");
  assert.equal(t3.newlyCommittedUnits[0].mgrs, okOrder.entryPoint.mgrs);
  assert.equal(state.battalionReserves.units[0].status, RESERVE_UNIT_STATUSES.COMMITTED);
  assert.equal(state.committedUnits.length, 1);

  // Повторный приказ после ввода строго запрещён (никаких клонов)
  const dupAfterCommit = commitBattalionReserve(state, "res_mech_1", {
    entryPoint: { lat: 50.64, lon: 30.12 },
    deployDelayTurns: 0,
    commsOk: true,
    turn: 3,
  });
  assert.equal(dupAfterCommit.ok, false);
  assert.equal(dupAfterCommit.reasonCode, "already_committed");
  assert.equal(state.committedUnits.length, 1);

  // Проверка автономного пула createBattalionReservePool + немедленный ввод (delay 0)
  // requirement change 2027-01-01: universal sandbox — explicit battle frame
  const pool = createBattalionReservePool([{ id: "res_standalone", nameRu: "Отделение резерва" }], { side: "rf", frame: { zone: 36, hemisphere: "N", originEastingM: 500000, originNorthingM: 5000000 } });
  const imm = commitBattalionReserve(pool, "res_standalone", {
    entryPoint: { x: 400, y: -200 },
    deployDelayTurns: 0,
    task: "Прикрытие фланга",
    turn: 1,
  });
  assert.equal(imm.ok, true);
  assert.equal(imm.status, RESERVE_UNIT_STATUSES.COMMITTED);
  assert.equal(pool.committedUnits.length, 1);
});

// ---------------------------------------------------------------------------
// 2. Старший начальник: higher_fire_salvo (лимит залпов, подлёт, перегрузка, связь с КП)
// ---------------------------------------------------------------------------
// requirement change 2027-01-01 06:23: only the selected battalion's TOE is available; all higher-HQ grants are disabled
test("2. Старший начальник: огневые запросы отклоняются для обеих сторон", () => {
  for (const side of ["zsu", "rf"]) {
    const state = createHigherHqState({
      frame: { zone: 56, hemisphere: "S", originEastingM: 330000, originNorthingM: 6250000 },
      side, seed: 2026, maxSalvos: 2, higherHqSupport: retiredGrant(side),
    });
    assert.deepEqual(HIGHER_HQ_REQUEST_TYPE_LIST, ["higher_fire_salvo", "higher_recon"]);
    assert.deepEqual(Object.keys(HIGHER_FIRE_SALVO_PRESETS), []);
    for (const assetId of [undefined, ...hqArchive.entries.map((e) => e.id)]) {
      const res = requestHigherHqSupport(state, { type: "higher_fire_salvo", assetId, target: { x: 1200, y: 1500 }, turn: 1 });
      assert.equal(res.ok, false);
      assert.equal(res.reasonCode, "not_in_structure");
      assert.equal(res.reasonRu, hqReason);
    }
    const step = stepHigherHqTurn(state, { turn: 2, enemyUnits: [] });
    assert.deepEqual(step.fireSalvoImpacts, []);
    assert.equal(state.higherHq.requests.length, 0);
    assert.equal(state.higherHq.salvosRemaining, 2);
    assert.deepEqual(state.higherHqSupport[side], { fire: [], recon: [], engineering: [] });
  }
});

// ---------------------------------------------------------------------------
// 3. Старший начальник: higher_recon (leadTimeTurns + durationTurns, контакты в секторе, logRu)
// ---------------------------------------------------------------------------
// requirement change 2027-01-01 06:23: only the selected battalion's TOE is available; all higher-HQ grants are disabled
test("3. Старший начальник: запросы разведки отклоняются без создания средств", () => {
  for (const side of ["zsu", "rf"]) {
    const state = createHigherHqState({
      frame: { zone: 56, hemisphere: "S", originEastingM: 330000, originNorthingM: 6250000 },
      side, seed: 3033, maxReconRequests: 2, higherHqSupport: retiredGrant(side),
    });
    assert.deepEqual(Object.keys(HIGHER_RECON_ASSET_PRESETS), []);
    for (const assetId of [undefined, ...hqArchive.entries.filter((e) => e.category === "recon").map((e) => e.id)]) {
      const res = requestHigherHqSupport(state, { type: "higher_recon", assetId, target: { x: 2000, y: 2000 }, turn: 1 });
      assert.equal(res.ok, false);
      assert.equal(res.reasonCode, "not_in_structure");
      assert.equal(res.reasonRu, hqReason);
    }
    const step = stepHigherHqTurn(state, { turn: 2, enemyUnits: [
      { id: "enemy", side: side === "zsu" ? "rf" : "zsu", position: { x: 2050, y: 2000 } },
    ] });
    assert.deepEqual(step.reconReports, []);
    assert.equal(state.higherHq.requests.length, 0);
    assert.equal(state.higherHq.reconRemaining, 2);
    assert.deepEqual(state.engineeringSupport, []);
  }
});

// ---------------------------------------------------------------------------
// 4. Детерминизм по seed + JSON round-trip serializeHigherHqState / deserializeHigherHqState
// ---------------------------------------------------------------------------
test("4. Детерминизм higher_hq_reserves по seed и lossless JSON round-trip", () => {
  function runScenario(splitAtTurn2) {
    // requirement change 2027-01-01 06:23: only the selected battalion's TOE is available; all higher-HQ grants are disabled
    // requirement change 2027-01-01: universal sandbox — explicit battle frame
    let st = createHigherHqState({
      frame: { zone: 36, hemisphere: "N", originEastingM: 500000, originNorthingM: 5000000 },
      side: "rf",
      seed: 987654,
      reserves: [{ id: "rf_res_1", nameRu: "Резервная рота", type: "mechanized_company", echelon: "company" }],
      maxSalvos: 3,
      maxReconRequests: 3,
      maxConcurrentRequests: 3,
    });

    commitBattalionReserve(st, "rf_res_1", { entryPoint: { x: -500, y: 800 }, deployDelayTurns: 2, turn: 1 });
    // requirement change 2027-01-01 06:23: only the selected battalion's TOE is available; all higher-HQ grants are disabled
    const fire = requestHigherHqSupport(st, { type: "higher_fire_salvo", target: { x: 1000, y: 1000 }, leadTimeTurns: 2, turn: 1 });
    const recon = requestHigherHqSupport(st, { type: "higher_recon", target: { x: 1000, y: 1000 }, leadTimeTurns: 1, durationTurns: 2, turn: 1 });
    assert.equal(fire.ok, false);
    assert.equal(recon.ok, false);
    assert.equal(fire.reasonRu, hqReason);
    assert.equal(recon.reasonRu, hqReason);

    const enemies = [
      { id: "zsu_1", side: "zsu", nameRu: "Опорный пункт ЗСУ", type: "infantry", position: { x: 1040, y: 980 } },
      { id: "zsu_2", side: "zsu", nameRu: "БМП-2 ЗСУ", type: "ifv", position: { x: 1120, y: 1090 } },
    ];

    stepHigherHqTurn(st, { turn: 2, enemyUnits: enemies });

    if (splitAtTurn2) {
      const json = serializeHigherHqState(st);
      st = deserializeHigherHqState(json);
    }

    stepHigherHqTurn(st, { turn: 3, enemyUnits: enemies });
    return serializeHigherHqState(st);
  }

  const runA = runScenario(false);
  const runB = runScenario(false);
  const runRoundTrip = runScenario(true);

  assert.equal(runA, runB, "Два прогона с одним seed должны совпадать побайтно");
  assert.equal(runA, runRoundTrip, "JSON round-trip в середине сценария не должен менять результат");

  const parsed = deserializeHigherHqState(runRoundTrip);
  assert.equal(parsed.schema, HIGHER_HQ_SCHEMA);
  assert.equal(parsed.committedUnits.length, 1);
  assert.throws(() => deserializeHigherHqState(JSON.stringify({ schema: "bad" })));
});

// requirement change 2027-01-01 06:23: only the selected battalion's TOE is available; all higher-HQ grants are disabled
test("4a. Старые сохранения: средства старшего начальника удаляются, ожидающие запросы отклоняются", () => {
  const frame = { zone: 56, hemisphere: "S", originEastingM: 330000, originNorthingM: 6250000 };
  for (const side of ["zsu", "rf"]) {
    const legacy = createHigherHqState({
      side, seed: 11, frame,
      reserves: [{ id: "own_engineers", nameRu: "Инженерный взвод батальона", type: "engineer_platoon", echelon: "platoon", strength: 20 }],
    });
    legacy.higherHqSupport = retiredGrant(side);
    legacy.engineeringSupport = hqArchive.entries.filter((e) => e.category === "engineering").map((e) => structuredClone(e.preservedTemplate));
    legacy.higherHq.requests = [
      { id: "old_fire", type: "higher_fire_salvo", assetId: "brigade_155_battery", status: HIGHER_HQ_REQUEST_STATUSES.APPROVED, leadRemainingTurns: 1 },
      { id: "old_recon", type: "higher_recon", assetId: "brigade_uav", status: HIGHER_HQ_REQUEST_STATUSES.EXECUTING, leadRemainingTurns: 0, durationRemainingTurns: 1 },
    ];
    const before = JSON.stringify(legacy);
    const saved = JSON.parse(serializeHigherHqState(legacy));
    assert.equal(JSON.stringify(legacy), before, "сохранение не изменяет исходное состояние");
    for (const restored of [saved, deserializeHigherHqState(before)]) {
      assert.deepEqual(restored.higherHqSupport[side], { fire: [], recon: [], engineering: [] });
      assert.deepEqual(restored.engineeringSupport, []);
      assert.deepEqual(restored.battalionReserves.units, legacy.battalionReserves.units);
      for (const req of restored.higherHq.requests) {
        assert.equal(req.status, HIGHER_HQ_REQUEST_STATUSES.DENIED);
        assert.equal(req.reasonRu, hqReason);
      }
      const step = stepHigherHqTurn(restored, { turn: 2 });
      assert.deepEqual(step.fireSalvoImpacts, []);
      assert.deepEqual(step.reconReports, []);
    }
    const direct = deserializeHigherHqState(before);
    direct.higherHq.requests = structuredClone(legacy.higherHq.requests);
    const step = stepHigherHqTurn(direct, { turn: 2 });
    assert.deepEqual(step.fireSalvoImpacts, []);
    assert.deepEqual(step.reconReports, []);
    for (const req of direct.higherHq.requests) assert.equal(req.status, HIGHER_HQ_REQUEST_STATUSES.DENIED);
  }
});

// ---------------------------------------------------------------------------
// 5. Справочник «ОВТ»: заголовок, 4 категории, сверка реальных цифр движка, 0 MALE БпЛА
// ---------------------------------------------------------------------------
test("5. Справочник «ОВТ»: заголовок «ОВТ», 4 категории, реальные ТТХ из движка и 0 MALE БпЛА", () => {
  assert.equal(OVT_CATALOG_TITLE, "ОВТ", "Заголовок строго «ОВТ» (одна буква «О»)");
  assert.deepEqual(OVT_CATEGORY_LIST, [
    "small_arms",
    "armor_vehicles",
    "artillery_ammo",
    "istar_ew_comms_uav",
  ]);

  const catalog = buildOvtCatalog();
  assert.equal(catalog.title, "ОВТ");
  assert.ok(catalog.counts.total > 50, "Каталог должен содержать реальные образцы из всех таблиц движка");

  for (const catId of OVT_CATEGORY_LIST) {
    assert.ok(OVT_CATEGORIES[catId].labelRu.length > 0);
    assert.ok(catalog.counts.byCategory[catId] > 0, `Категория ${catId} не должна быть пустой`);
  }

  // Точная сверка цифр с реальными источниками движка (без выдуманных чисел)
  const ak74 = getOvtEntryById(catalog, "weapon_ak74");
  assert.ok(ak74, "weapon_ak74 должен присутствовать");
  assert.equal(ak74.specs.effectiveRangeM, WEAPON_PROFILES.ak74.effectiveRangeM);
  assert.equal(ak74.specs.maxRangeM, WEAPON_PROFILES.ak74.maxRangeM);
  assert.equal(ak74.specs.penetrationMm, WEAPON_PROFILES.ak74.penetrationMm);

  const t72 = getOvtEntryById(catalog, "vehicle_t72b");
  assert.ok(t72, "vehicle_t72b должен присутствовать");
  assert.equal(t72.specs.armorMm, VEHICLE_ARMOR.t72b.armorMm);
  assert.equal(t72.specs.massKg, PHYSICAL_PROFILES.profiles.t72b.massKg);
  assert.equal(t72.specs.lengthM, PHYSICAL_PROFILES.profiles.t72b.lengthM);

  const how152 = getOvtEntryById(catalog, "arty_howitzer_152");
  assert.ok(how152, "arty_howitzer_152 должен присутствовать");
  assert.equal(how152.specs.caliberMm, FIRE_SUPPORT_ASSETS.howitzer_152.caliberMm);
  assert.equal(how152.specs.maxRangeM, FIRE_SUPPORT_ASSETS.howitzer_152.maxRangeM);
  assert.equal(how152.specs.cepM, FIRE_SUPPORT_ASSETS.howitzer_152.cepM);

  const excalibur = getOvtEntryById(catalog, "gnss_munition_excalibur");
  assert.ok(excalibur, "gnss_munition_excalibur должен присутствовать");
  assert.equal(excalibur.specs.cepM, GNSS_GUIDED_MUNITIONS.excalibur.cepM);
  assert.equal(excalibur.side, "zsu");

  const airburst = getOvtEntryById(catalog, "fuze_airburst");
  assert.ok(airburst);
  assert.equal(airburst.specs.fuzeId, FUZE_TYPES.airburst.id);

  const heWh = getOvtEntryById(catalog, "warhead_he");
  assert.ok(heWh);
  assert.equal(heWh.specs.effectiveRadiusM, WARHEAD_TYPES.HE.effectiveRadiusM);

  const comms = getCommsCatalog();
  const lelekaSrc = comms.uavs.find((u) => u.id === "leleka_100");
  const leleka = getOvtEntryById(catalog, "uav_leleka_100");
  assert.ok(leleka);
  assert.equal(leleka.specs.rangeKm, lelekaSrc.rangeKm);
  assert.equal(leleka.specs.enduranceMin, lelekaSrc.enduranceMin);
  assert.equal(leleka.side, "zsu");

  const thermal = getOvtEntryById(catalog, "optics_thermal");
  assert.ok(thermal);
  assert.equal(thermal.specs.maxRangeM, OPTICS_DEVICES.thermal.maxRangeM);

  // Проверка отсутствия MALE БпЛА в каталоге + работа фильтра isMaleUav
  const uavEntries = filterOvtCatalog(catalog, { category: "istar_ew_comms_uav", subType: "uav" });
  assert.ok(uavEntries.length >= 6, "Должны присутствовать тактические БпЛА");
  for (const u of uavEntries) {
    assert.equal(isMaleUav(u), false, `MALE БпЛА не должен попадать в каталог: ${u.id}`);
  }
  assert.equal(isMaleUav({ id: "bayraktar_tb2", name: "Bayraktar TB2", uavClass: "MALE" }), true);
  assert.equal(isMaleUav({ id: "mq9_reaper", name: "MQ-9 Reaper", ceilingM: 15000, enduranceMin: 1600 }), true);
});

// ---------------------------------------------------------------------------
// 6. Фильтрация и поиск по каталогу «ОВТ»
// ---------------------------------------------------------------------------
test("6. Фильтрация «ОВТ» по категории, стороне (zsu/rf/all) и текстовому поиску", () => {
  const catalog = buildOvtCatalog();

  for (const catId of OVT_CATEGORY_LIST) {
    const items = filterOvtCatalog(catalog, { category: catId });
    assert.equal(items.length, catalog.counts.byCategory[catId]);
    assert.ok(items.every((e) => e.category === catId));
  }

  const zsuItems = filterOvtCatalog(catalog, { side: "zsu" });
  const rfItems = filterOvtCatalog(catalog, { side: "rf" });
  const allItems = filterOvtCatalog(catalog, { side: "all" });
  assert.equal(allItems.length, catalog.counts.total);

  // Сторона "zsu" включает zsu + both, но НЕ rf
  assert.ok(zsuItems.every((e) => e.side === "zsu" || e.side === "both"));
  assert.ok(zsuItems.some((e) => e.id === "uav_leleka_100"));
  assert.ok(zsuItems.some((e) => e.id === "weapon_ak74"), "Образцы side=both должны входить в zsu");
  assert.equal(zsuItems.some((e) => e.id === "uav_orlan_10"), false);

  // Сторона "rf" включает rf + both, но НЕ zsu
  assert.ok(rfItems.every((e) => e.side === "rf" || e.side === "both"));
  assert.ok(rfItems.some((e) => e.id === "uav_orlan_10"));
  assert.ok(rfItems.some((e) => e.id === "weapon_ak74"), "Образцы side=both должны входить в rf");
  assert.equal(rfItems.some((e) => e.id === "uav_leleka_100"), false);

  // Текстовый поиск (строкой и объектом) + комбинированный фильтр
  const javelinRes = filterOvtCatalog(catalog, "Javelin");
  assert.ok(javelinRes.some((e) => e.id === "weapon_javelin"));

  const ewRf = filterOvtCatalog(catalog, { category: "istar_ew_comms_uav", side: "rf", text: "Лесочек" });
  assert.equal(ewRf.length, 1);
  assert.equal(ewRf[0].id, "ew_rp377_lesochek");

  const empty = filterOvtCatalog(catalog, "несуществующий_образец_xyz_999");
  assert.equal(empty.length, 0);
});

// ---------------------------------------------------------------------------
// 7. Статическая гигиена всех 3 новых файлов
// ---------------------------------------------------------------------------
test("7. Статическая гигиена: 0 недетерминированного random, 0 DOM, 0 запрещённой аббревиатуры", () => {
  const forbidden = new RegExp("\\b" + String.fromCharCode(65, 79, 82) + "\\b", "i");
  const files = [
    new URL("../src/higher_hq_reserves.js", import.meta.url),
    new URL("../src/ovt_catalog.js", import.meta.url),
    new URL("./higher_hq_ovt.test.mjs", import.meta.url),
  ];

  for (const url of files) {
    const src = readFileSync(url, "utf8");
    const name = url.pathname.split("/").pop();
    const mathRandRe = new RegExp("Math\\." + "random\\s*\\(");
    assert.equal(mathRandRe.test(src), false, `${name}: обнаружен вызов недетерминированного random`);
    const domRe = new RegExp("\\b(" + "win" + "dow|" + "docu" + "ment)\\b");
    assert.equal(domRe.test(src), false, `${name}: обнаружен DOM`);
    assert.equal(forbidden.test(src), false, `${name}: обнаружена запрещённая 3-буквенная аббревиатура (использовать только AO)`);
  }
});

console.log(`\nИТОГ: ${passed} PASS, ${failed} FAIL`);
if (failed > 0) process.exit(1);
