// tests/sandbox_setup.test.mjs — Полигон: настройка, JSON, структуры, генерация сценария.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as Q from "../src/quick_battle.js";
import { createSoldier } from "../src/soldier_model.js";
import { createRng } from "../src/rng.js";
import crypto from "node:crypto";
import { createGameState, serializeGameState } from "../src/turn_engine.js";
import { createHistoryStore, exportSaveJson, importSaveJson, rewindToTurn } from "../src/save_history.js";
import * as UI from "../ui/quick_battle_modal.js";
import { requestFireMission, createFireSupportState } from "../src/fire_support.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + (e && e.stack || e)); }
}

// Тестовый двойник генератора PERSONNEL (контракт createPersonnelGenerator).
export function createPersonnelGenerator({ seed, side, faction }) {
  const rng = createRng(seed);
  const usedNames = new Set();
  const usedCallsigns = new Set();
  return {
    generateUnitPersonnel({ unitId, count }) {
      const out = [];
      for (let i = 0; i < count; i++) {
        const s = createSoldier({ side: "zsu", billetId: "rifleman", rng, usedNames, usedCallsigns, id: unitId + "_p" + (i + 1) });
        s.side = side;
        s.faction = faction;
        out.push(s);
      }
      return out;
    },
  };
}

// Эталонные итоги структур: сверены один раз с исходными штатами и записаны здесь константами.
// Тест читает только файлы этого репозитория. treeSha256 — отпечаток дерева (состав, вложенность,
// роли, эшелоны, численность, техника, вооружение) в порядке обхода.
const EXPECTED = {
  "zsu_mb_btr_var0": {
    "personnel": 605,
    "nodes": 64,
    "equipment": { // requirement change 2027-01-01: engineer crossing kits (user river-crossings request)
      "assault_boat_set": 1,
      "ford_kit": 1,
      "btr80": 46,
      "truck_cargo": 24,
      "pickup_4x4": 2,
      "medevac_apc": 2
    },
    "weapons": {
      "ak74": 511,
      "pm_pistol": 9,
      "rpk74": 27,
      "rpg7_pg7vl": 27,
      "svd": 29,
      "kpvt_145": 27,
      "mortar120": 6,
      "ags17": 6,
      "spg9": 2,
      "fagot": 4,
      "nsv": 4,
      "pkm": 6,
      "igla": 9
    },
    "treeSha256": "9707c61a880c03ab023265c523749fb170967ce17b08fca233bf08c405b53ccd" // requirement change 2027-01-01: engineer crossing kits (user river-crossings request)
  },
  "zsu_mb_btr_var1": {
    "personnel": 697,
    "nodes": 70,
    "equipment": { // requirement change 2027-01-01: engineer crossing kits (user river-crossings request)
      "assault_boat_set": 1,
      "ford_kit": 1,
      "btr80": 46,
      "truck_cargo": 32,
      "pickup_4x4": 6,
      "medevac_apc": 2
    },
    "weapons": {
      "ak74": 603,
      "pm_pistol": 9,
      "rpk74": 27,
      "rpg7_pg7vl": 27,
      "svd": 29,
      "kpvt_145": 27,
      "mortar120": 12,
      "fpv_strike": 12,
      "ags17": 6,
      "spg9": 2,
      "fagot": 4,
      "nsv": 4,
      "pkm": 6,
      "igla": 9
    },
    "treeSha256": "3a993488b8ee884b38dec28a11bceb354845db54b4930907faacb487a69bfef1" // requirement change 2027-01-01: engineer crossing kits (user river-crossings request)
  },
  "zsu_mb_btr_var2": {
    "personnel": 745,
    "nodes": 73,
    "equipment": { // requirement change 2027-01-01: engineer crossing kits (user river-crossings request)
      "assault_boat_set": 1,
      "ford_kit": 1,
      "btr80": 46,
      "truck_cargo": 32,
      "pickup_4x4": 12,
      "medevac_apc": 2
    },
    "weapons": {
      "ak74": 651,
      "pm_pistol": 9,
      "rpk74": 27,
      "rpg7_pg7vl": 27,
      "svd": 29,
      "kpvt_145": 27,
      "mortar120": 12,
      "fpv_strike": 16,
      "uav_recon": 10,
      "ags17": 6,
      "spg9": 2,
      "fagot": 4,
      "nsv": 4,
      "pkm": 6,
      "igla": 9
    },
    "treeSha256": "dea256b8aa2c8c95c99a970cd0c7841bd5b5ceff7543e990067507860c9b4263" // requirement change 2027-01-01: engineer crossing kits (user river-crossings request)
  },
  "zsu_mb_btr_var3": {
    "personnel": 875,
    "nodes": 74,
    "equipment": { // requirement change 2027-01-01: engineer crossing kits (user river-crossings request)
      "assault_boat_set": 1,
      "ford_kit": 1,
      "btr80": 46,
      "truck_cargo": 32,
      "pickup_4x4": 20,
      "ugv_platform": 24,
      "medevac_apc": 2
    },
    "weapons": {
      "ak74": 781,
      "pm_pistol": 9,
      "rpk74": 27,
      "rpg7_pg7vl": 27,
      "svd": 29,
      "kpvt_145": 27,
      "mortar120": 12,
      "fpv_strike": 16,
      "uav_recon": 10,
      "ugv_combat": 16,
      "ags17": 6,
      "spg9": 2,
      "fagot": 4,
      "nsv": 4,
      "pkm": 6,
      "igla": 9
    },
    "treeSha256": "e6f09911df71a81ff2ebd0c7936dd369cdf96df386cda5878bea3ac790d5e271" // requirement change 2027-01-01: engineer crossing kits (user river-crossings request)
  },
  "zsu_mb_bmp_2020": {
    "personnel": 520,
    "nodes": 49,
    "equipment": {
      "bmp2": 40,
      "truck_cargo": 19
    },
    "weapons": {
      "ak74": 437,
      "2a42": 30,
      "rpk74": 27,
      "rpg7_pg7vl": 27,
      "svd": 29,
      "mortar120": 6,
      "ags17": 6,
      "igla": 9
    },
    "treeSha256": "fcf89fac2a6f48c3947570a2e3a89349661f4ca58cc076580c25ededa9036426"
  },
  "zsu_tank_bn_2020": {
    "personnel": 160,
    "nodes": 15,
    "equipment": {
      "t64bv": 31,
      "truck_cargo": 10
    },
    "weapons": {
      "tank125": 31,
      "nsv": 27,
      "ak74": 58
    },
    "treeSha256": "1732ed1ec80e8f3f68f9c2b2e68d813d9fdf4eccb119b4e2bff359e7cc525910"
  },
  "custom_ad_hoc_btg": {
    "personnel": 88,
    "nodes": 9,
    "equipment": {
      "pickup_4x4": 15,
      "t64bv": 2
    },
    "weapons": {
      "ak74": 72,
      "uav_recon": 8,
      "pkm": 4,
      "rpg7_pg7vl": 2,
      "nlaw": 2,
      "mk19": 1,
      "javelin": 1,
      "tank125": 2,
      "fpv_strike": 14,
      "svd": 2,
      "mortar60": 2,
      "mortar82": 2
    },
    "treeSha256": "c9ca707546b39cbb17e996c1c5e992feec96efac3034eed144e6983399a0ac0e"
  }
};

function walk(n, fn) { fn(n); for (const c of n.children || []) walk(c, fn); }
function presetTotals(root) {
  let personnel = 0;
  const equipment = {};
  const weapons = {};
  walk(root, (n) => {
    personnel += Number(n.personnel?.current) || 0;
    for (const e of n.equipment || []) equipment[e.id] = (equipment[e.id] || 0) + (Number(e.current) || 0);
    for (const w of n.weapons || []) weapons[w.id] = (weapons[w.id] || 0) + (Number(w.count) || 0);
  });
  return { personnel, equipment, weapons };
}
function unitTotals(units) {
  let personnel = 0;
  let soldiers = 0;
  const equipment = {};
  const weapons = {};
  for (const u of units) {
    personnel += u.personnelCount;
    soldiers += (u.soldiers || []).length;
    for (const e of u.equipment || []) equipment[e.id] = (equipment[e.id] || 0) + (Number(e.current) || 0);
    for (const w of u.weapons || []) weapons[w.id] = (weapons[w.id] || 0) + (Number(w.count) || 0);
  }
  return { personnel, soldiers, equipment, weapons };
}

test("1. Список структур — семь штатов Полигона", () => {
  const ids = Q.listSandboxStructures().map((s) => s.id).sort();
  assert.deepEqual(ids, Object.keys(EXPECTED).sort());
});

test("2. Структуры сохраняют состав, вложенность, численность, технику и вооружение; без ссылок на источники", () => {
  const raw = fs.readFileSync(path.join(ROOT, "data/sandbox_structures.json"), "utf8");
  assert.equal(/"(source|sourceDocuments|note|notes|disclaimer)"/.test(raw), false, "поля источников/примечаний удалены");
  assert.equal(/docs\/|https?:|справочн/i.test(raw), false, "ссылки на документы удалены");
  const stripCmp = (n) => ({
    id: n.id, name: n.name, role: n.role, echelon: n.echelon,
    personnel: { authorized: n.personnel.authorized, current: n.personnel.current, roles: n.personnel.roles },
    equipment: (n.equipment || []).map((e) => [e.id, e.name, e.current]),
    weapons: (n.weapons || []).map((w) => [w.id, w.count]),
    children: (n.children || []).map(stripCmp),
  });
  for (const [id, exp] of Object.entries(EXPECTED)) {
    const st = Q.getSandboxStructure(id);
    assert.ok(st, id);
    const t = presetTotals(st.root);
    assert.equal(t.personnel, exp.personnel, id + " численность");
    assert.deepEqual(t.equipment, exp.equipment, id + " техника");
    assert.deepEqual(t.weapons, exp.weapons, id + " вооружение");
    const sha = crypto.createHash("sha256").update(JSON.stringify(stripCmp(st.root))).digest("hex");
    assert.equal(sha, exp.treeSha256, id + " состав и вложенность");
  }
});

test("3. Сгенерированный батальон: численность личного состава и количество техники совпадают с эталоном структуры", () => {
  for (const s of Q.listSandboxStructures()) {
    const setup = Q.createDefaultSandboxSetup({ sides: { zsu: { structureId: s.id }, rf: { structureId: s.id } } });
    const sc = Q.buildSandboxScenario(setup, { personnelFactory: createPersonnelGenerator });
    const expected = EXPECTED[s.id];
    assert.ok(expected, "нет эталона для " + s.id);
    for (const side of ["zsu", "rf"]) {
      const got = unitTotals(sc.units.filter((u) => u.side === side));
      assert.equal(got.personnel, expected.personnel, s.id + " " + side + " численность по структуре");
      assert.equal(got.soldiers, expected.personnel, s.id + " " + side + " число созданных бойцов");
      assert.deepEqual(got.equipment, expected.equipment, s.id + " " + side + " техника");
      assert.deepEqual(got.weapons, expected.weapons, s.id + " " + side + " вооружение");
    }
  }
});

test("4. Обе стороны ЗСУ: вторая сторона side rf, faction zsu, symbolTone dark_blue, связь ЗСУ; id не пересекаются", () => {
  const sc = Q.buildSandboxScenario(Q.createDefaultSandboxSetup(), { personnelFactory: createPersonnelGenerator });
  assert.deepEqual(sc.sideProfiles.zsu.symbolTone, "blue");
  assert.equal(sc.sideProfiles.rf.faction, "zsu");
  assert.equal(sc.sideProfiles.rf.symbolTone, "dark_blue");
  const zsuRadios = new Set(["l3harris_falcon3", "lybid_k2", "motorola_dmr"]);
  const unitIds = new Set();
  const soldierIds = new Set();
  for (const u of sc.units) {
    assert.equal(unitIds.has(u.id), false, "повтор id отряда " + u.id);
    unitIds.add(u.id);
    assert.equal(u.faction, "zsu");
    assert.equal(u.symbolTone, u.side === "rf" ? "dark_blue" : "blue");
    assert.ok(zsuRadios.has(u.radioId), "radioId ЗСУ задан явно: " + u.radioId);
    for (const s of u.soldiers) {
      assert.equal(soldierIds.has(s.id), false, "повтор id бойца " + s.id);
      soldierIds.add(s.id);
      assert.equal(s.side, u.side);
      assert.equal(s.faction, "zsu");
    }
  }
  assert.ok(sc.units.some((u) => u.side === "rf"));
  assert.ok(sc.controllers && sc.sideTasks && sc.sandboxVictory);
});

test("5. Настройка сохраняется в JSON и восстанавливается; в ней только seed, без бойцов; сценарий воспроизводим", () => {
  const setup = Q.createDefaultSandboxSetup({ seed: 777, startDistance: "in_contact", sides: { rf: { structureId: "zsu_tank_bn_2020" } } });
  const json = Q.serializeSandboxSetup(setup);
  assert.equal(/"soldiers"/.test(json), false);
  const back = Q.deserializeSandboxSetup(json);
  assert.deepEqual(back, Q.normalizeSandboxSetup(setup));
  const a = Q.buildSandboxScenario(setup, { personnelFactory: createPersonnelGenerator });
  const b = Q.buildSandboxScenario(back, { personnelFactory: createPersonnelGenerator });
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.equal(/"soldiers"\s*:\s*\[\s*\{/.test(JSON.stringify(a.setup)), false);
});

test("6. Скриптовые события и списки бойцов в настройке отклоняются", () => {
  const s1 = { ...Q.createDefaultSandboxSetup(), events: [{ turn: 3 }] };
  assert.equal(Q.validateSandboxSetup(s1).ok, false);
  const s2 = Q.createDefaultSandboxSetup();
  s2.sides.zsu.soldiers = [];
  assert.equal(Q.validateSandboxSetup(s2).ok, false);
  assert.throws(() => Q.deserializeSandboxSetup(JSON.stringify(s1)));
});

test("7. Без personnelFactory сценарий строится без бойцов, численность сохранена, personnelGenerated=false", () => {
  const sc = Q.buildSandboxScenario(Q.createDefaultSandboxSetup());
  assert.equal(sc.personnelGenerated, false);
  for (const u of sc.units) {
    assert.deepEqual(u.soldiers, []);
    assert.equal(u.personnelPending, true);
    assert.ok(u.personnelCount > 0);
  }
});

test("8. Генератору передаются billets [{ title, count, weaponId }] и parentEchelon", () => {
  const calls = [];
  const factory = (opts) => ({
    generateUnitPersonnel(req) {
      calls.push(req);
      return createPersonnelGenerator(opts).generateUnitPersonnel(req);
    },
  });
  Q.buildSandboxScenario(Q.createDefaultSandboxSetup(), { personnelFactory: factory });
  assert.ok(calls.length > 0);
  assert.ok(calls.every((c) => "parentEchelon" in c));
  const withBillets = calls.filter((c) => c.billets);
  assert.ok(withBillets.length > 0, "есть узлы с должностями");
  for (const c of withBillets) for (const b of c.billets) {
    assert.deepEqual(Object.keys(b).sort(), ["count", "title", "weaponId"]);
  }
  const companyHq = calls.find((c) => c.role === "hq" && c.parentEchelon === "company");
  assert.ok(companyHq, "управление роты имеет parentEchelon=company");
});

test("9. Свободная точка не привязывается к ЛБС; смена места и сторон размещения — только данные", () => {
  const p = { lat: 48.40, lon: 37.10 };
  const a = Q.buildSandboxScenario(Q.createDefaultSandboxSetup({ location: { mode: "point", layoutId: null, point: p } }));
  assert.ok(Math.abs(a.location.center.lat - p.lat) < 1e-6 && Math.abs(a.location.center.lon - p.lon) < 1e-6);
  const b = Q.buildSandboxScenario(Q.createDefaultSandboxSetup({
    location: { mode: "layout", layoutId: "pokrovsk" },
    sides: { zsu: { deploySide: "right", task: { type: "attack" } }, rf: { deploySide: "left", task: { type: "defense" } } },
  }));
  assert.equal(b.location.layoutId, "pokrovsk");
  assert.equal(b.sideTasks.zsu.type, "attack");
  assert.equal(b.anchors.zsu.directionDeg, b.anchors.rf.directionDeg === 0 ? 180 : (b.anchors.rf.directionDeg + 180) % 360);
});

test("10. applySandboxScenarioToState переносит sideProfiles, controllers, sideTasks, sandboxVictory и батареи обеих сторон", () => {
  const sc = Q.buildSandboxScenario(Q.createDefaultSandboxSetup(), { personnelFactory: createPersonnelGenerator });
  const state = { units: JSON.parse(JSON.stringify(sc.units)), fireSupport: { batteries: [{ id: "quick_default_1", side: "zsu" }] } };
  Q.applySandboxScenarioToState(state, sc);
  assert.deepEqual(state.sideProfiles, sc.sideProfiles);
  assert.deepEqual(state.controllers, sc.controllers);
  assert.deepEqual(state.sideTasks, sc.sideTasks);
  assert.deepEqual(state.sandboxVictory, sc.sandboxVictory);
  const sides = new Set(state.fireSupport.batteries.map((b) => b.side));
  assert.ok(sides.has("zsu") && sides.has("rf"), "батареи обеих сторон");
  assert.equal(state.fireSupport.batteries.some((b) => b.id === "quick_default_1"), false);
});

test("11. Гигиена: без недетерминированной случайности, без запрещённого сокращения", () => {
  for (const f of ["src/quick_battle.js", "src/victory.js", "ui/quick_battle_modal.js", "data/sandbox_structures.json", "data/sandbox_layouts.json", "data/sandbox_tasks.json"]) {
    const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert.equal(txt.includes("Math." + "random("), false, f);
    assert.equal(txt.includes("\u0411\u0420\u041E"), false, f);
  }
});

test("12. Пользовательские штаты: поставщик, метка custom, копия в setup.customStructures работает без поставщика", () => {
  const base = Q.getSandboxStructure("zsu_tank_bn_2020");
  const custom = JSON.parse(JSON.stringify(base));
  custom.id = "user_tank_test";
  custom.name = "Свой танковый батальон";
  custom.custom = true;
  try {
    Q.setCustomStructureProvider(null);
    assert.equal(Q.listSandboxStructures().some((s) => s.custom), false, "по умолчанию пользовательских штатов нет");

    Q.setCustomStructureProvider(() => [custom]);
    const list = Q.listSandboxStructures();
    const item = list.find((s) => s.id === "user_tank_test");
    assert.ok(item, "пользовательский штат в списке");
    assert.equal(item.custom, true);
    assert.equal(list.filter((s) => !s.custom).length, 7);
    assert.equal(Q.getSandboxStructure("user_tank_test").name, "Свой танковый батальон");

    const setup = Q.createDefaultSandboxSetup({ sides: { rf: { structureId: "user_tank_test" } } });
    assert.equal(Q.validateSandboxSetup(setup).ok, true, JSON.stringify(Q.validateSandboxSetup(setup).errors));
    const json = Q.serializeSandboxSetup(setup);
    const saved = JSON.parse(json);
    assert.ok(Array.isArray(saved.customStructures), "копия штата сохранена");
    assert.deepEqual(saved.customStructures.map((c) => c.id), ["user_tank_test"]);
    assert.deepEqual(saved.customStructures[0].root, custom.root);
    assert.equal(setup.customStructures, undefined, "исходная настройка не меняется при сохранении");
    const built = Q.buildSandboxScenario(setup, { personnelFactory: createPersonnelGenerator });

    Q.setCustomStructureProvider(null);
    assert.equal(Q.getSandboxStructure("user_tank_test"), null);
    assert.equal(Q.validateSandboxSetup(saved).ok, true, "проверка берёт штат из копии");
    const restored = Q.deserializeSandboxSetup(json);
    assert.deepEqual(restored.customStructures, saved.customStructures);
    const again = Q.buildSandboxScenario(restored, { personnelFactory: createPersonnelGenerator });
    const rf = (sc) => sc.units.filter((u) => u.side === "rf");
    assert.equal(rf(again).reduce((a, u) => a + u.personnelCount, 0), 160);
    assert.deepEqual(rf(again).map((u) => [u.id, u.personnelCount]), rf(built).map((u) => [u.id, u.personnelCount]));
    assert.ok(Q.listSandboxStructures(restored).some((s) => s.id === "user_tank_test" && s.custom), "копия видна в списке настройки");
    assert.equal(JSON.parse(Q.serializeSandboxSetup(restored)).customStructures.length, 1, "повторное сохранение без поставщика хранит копию");

    const bad = JSON.parse(json);
    bad.customStructures[0].root.soldiers = [];
    assert.equal(Q.validateSandboxSetup(bad).ok, false, "запрещённое поле в копии отклоняется");
    assert.throws(() => Q.deserializeSandboxSetup(JSON.stringify(bad)));
    const bad2 = JSON.parse(json);
    bad2.customStructures[0].events = [];
    assert.equal(Q.validateSandboxSetup(bad2).ok, false);

    const lost = JSON.parse(json);
    delete lost.customStructures;
    assert.equal(Q.validateSandboxSetup(lost).ok, false, "без копии и без поставщика штат неизвестен");
  } finally {
    Q.setCustomStructureProvider(null);
  }
});

test("13. Батареи Полигона: список заменяется целиком, у каждой есть assetId, заявка на огонь выполняется", () => {
  const sc = Q.buildSandboxScenario(Q.createDefaultSandboxSetup(), { personnelFactory: createPersonnelGenerator });
  const expectedIds = sc.batteries.map((b) => b.id).sort();
  assert.ok(expectedIds.length >= 2);

  const checkBatteries = (state, label) => {
    const bs = state.fireSupport.batteries;
    assert.deepEqual(bs.map((b) => b.id).sort(), expectedIds, label + ": остались только батареи сценария");
    for (const b of bs) {
      const src = sc.batteries.find((x) => x.id === b.id);
      assert.ok(b.assetId, label + ": " + b.id + " без assetId");
      assert.equal(b.cooldownRemaining, 0, label + ": cooldownRemaining");
      assert.ok(b.position && Number.isFinite(b.position.easting) && Number.isFinite(b.position.northing), label + ": позиция в сетке");
      assert.equal(b.faction, "zsu");
      assert.equal(b.tubes, src.tubes);
      assert.equal(b.sourceUnitId, src.sourceUnitId);
      assert.equal(b.sourceWeaponId, src.sourceWeaponId);
    }
    for (const side of ["zsu", "rf"]) {
      const b = bs.find((x) => x.side === side);
      const target = { lat: b.position.lat + 0.008, lon: b.position.lon };
      const res = requestFireMission(state.fireSupport, { side, batteryId: b.id, target });
      assert.equal(res.ok, true, label + ": заявка " + side + " — " + (res.reason || ""));
    }
  };

  // Живое состояние с чужой батареей.
  const gs = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  gs.fireSupport.batteries.push({ id: "foreign_1", side: "zsu", assetId: "mortar_82" });
  Q.applySandboxScenarioToState(gs, sc);
  checkBatteries(gs, "живое состояние");

  // Состояние без огневой поддержки и с неполной огневой поддержкой.
  const bare = { units: JSON.parse(JSON.stringify(sc.units)), seed: 7, turn: 1, turnDurationMin: 5 };
  Q.applySandboxScenarioToState(bare, sc);
  assert.equal(bare.fireSupport.kind, "mgrs_fire_support");
  assert.equal(bare.fireSupport.seed, sc.seed);
  assert.equal(bare.fireSupport.turnMinutes, 5);
  checkBatteries(bare, "без огневой поддержки");

  const partial = { units: JSON.parse(JSON.stringify(sc.units)), turn: 1, turnDurationMin: 10, fireSupport: { batteries: [{ id: "foreign_2", side: "rf" }] } };
  Q.applySandboxScenarioToState(partial, sc);
  assert.equal(partial.fireSupport.kind, "mgrs_fire_support");
  checkBatteries(partial, "неполная огневая поддержка");

  // Полная огневая поддержка сохраняется, меняется только список батарей.
  const full = { units: [], turn: 1, turnDurationMin: 10, fireSupport: createFireSupportState({ seed: 99, turnMinutes: 10 }) };
  full.fireSupport.wind = { directionDeg: 45, speedMs: 2 };
  Q.applySandboxScenarioToState(full, sc);
  assert.equal(full.fireSupport.seed, 99);
  assert.equal(full.fireSupport.wind.directionDeg, 45);
  checkBatteries(full, "полная огневая поддержка");
});

// Дата боя: часы заданы явно.
const dateOpts = { now: () => new Date("2026-12-31T22:30:00Z") };

test("Дата боя по умолчанию — сегодня по местному времени Киева", () => {
  // 31 декабря 22:30 UTC — уже 1 января 00:30 в Киеве.
  const setup = Q.createDefaultSandboxSetup({}, dateOpts);
  assert.equal(setup.startDate, "2027-01-01");
  assert.deepEqual(Q.battleDateRange(dateOpts), { today: "2027-01-01", min: "0001-01-01", max: "2027-01-08" });
  const ui = UI.createPoligonUiState(undefined, dateOpts);
  const html = UI.buildPoligonScreenHtml(ui);
  assert.match(html, /Дата боя/);
  assert.match(html, /<input type="date"[^>]*data-pg="startDate"[^>]*min="0001-01-01" max="2027-01-08" value="2027-01-01"/);
});

test("Дата боя: архив, прогноз и отклонение дат вне допустимого диапазона", () => {
  const o = { now: "2026-06-10T10:00:00Z" };
  const make = (startDate) => Q.createDefaultSandboxSetup({ startDate }, o);
  assert.equal(Q.battleWeatherSourceForSetup(make("2026-06-09"), o), "archive");
  assert.equal(Q.battleWeatherSourceForSetup(make("2026-06-10"), o), "forecast");
  assert.equal(Q.battleWeatherSourceForSetup(make("2026-06-17"), o), "forecast");
  assert.equal(Q.validateSandboxSetup(make("2026-06-17"), o).ok, true);
  const late = make("2026-06-18");
  const check = Q.validateSandboxSetup(late, o);
  assert.equal(check.ok, false);
  assert.ok(check.errors.some((e) => e.includes("Дата боя не может быть позже 2026-06-17")));
  assert.throws(() => Q.serializeSandboxSetup(late, o), /Дата боя/);
  assert.throws(() => Q.deserializeSandboxSetup(JSON.stringify(late), o), /Дата боя/);
  assert.throws(() => Q.buildSandboxScenario(late, o), /Дата боя/);
  for (const bad of ["", "2026-02-29", "2026-13-01", "10.06.2026", "2026-6-10", 20260610]) {
    const c = Q.validateSandboxSetup(make(bad), o);
    assert.equal(c.ok, false, String(bad));
    assert.ok(c.errors.some((e) => e.includes("Дата боя")), String(bad));
  }
  assert.equal(Q.validateSandboxSetup(make("2024-02-29"), o).ok, true);
});

test("Выбранная дата боя сохраняется и восстанавливается из настройки и сохранения боя", () => {
  const o = { now: "2026-06-10T10:00:00Z" };
  const setup = Q.createDefaultSandboxSetup({ startDate: "2024-02-24", time: { timeOfDay: "day", startClock: "05:00" } }, o);
  const loaded = Q.deserializeSandboxSetup(Q.serializeSandboxSetup(setup, o), o);
  assert.equal(loaded.startDate, "2024-02-24");
  const ui = UI.createPoligonUiState(1, o);
  ui.setup = setup;
  const another = UI.createPoligonUiState(2, o);
  UI.importPoligonSetupJson(another, UI.exportPoligonSetupJson(ui));
  assert.equal(another.setup.startDate, "2024-02-24");

  const sc = Q.buildSandboxScenario(loaded, o);
  assert.equal(sc.setup.startDate, "2024-02-24");
  const gs = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  Q.applySandboxScenarioToState(gs, sc, o);
  const snap = serializeGameState(gs);
  assert.equal(snap.sandboxSetup.startDate, "2024-02-24");
  const restored = rewindToTurn(importSaveJson(exportSaveJson(createHistoryStore(snap, { seed: setup.seed, summary: "Ход 1" }))), 1);
  assert.equal(restored.sandboxSetup.startDate, "2024-02-24");
  assert.equal(Q.battleStartIso(restored, o), "2024-02-24T03:00:00Z");
});

test("battleStartIso переводит зимнее и летнее время Киева в UTC", () => {
  const at = (startDate, startClock = "11:00") => Q.battleStartIso({ startDate, time: { timeOfDay: "day", startClock } });
  assert.equal(at("2026-01-15"), "2026-01-15T09:00:00Z");
  assert.equal(at("2026-07-15"), "2026-07-15T08:00:00Z");
  assert.equal(at("2026-01-15", "01:30"), "2026-01-14T23:30:00Z");
  // Переходы 29 марта и 25 октября 2026 года.
  assert.equal(at("2026-03-29", "02:30"), "2026-03-29T00:30:00Z");
  assert.equal(at("2026-03-29", "03:30"), "2026-03-29T01:30:00Z");
  assert.equal(at("2026-03-29", "04:30"), "2026-03-29T01:30:00Z");
  assert.equal(at("2026-10-25", "02:30"), "2026-10-24T23:30:00Z");
  assert.equal(at("2026-10-25", "03:30"), "2026-10-25T00:30:00Z");
  assert.equal(at("2026-10-25", "04:30"), "2026-10-25T02:30:00Z");
  assert.equal(Q.battleStartIso({ startDate: "2026-07-15", time: { timeOfDay: "night", startClock: null } }), "2026-07-15T20:30:00Z");
  assert.throws(() => at("2026-07-15", "25:00"), /Время начала боя/);
});

test("Старые сохранения без даты боя используют сегодняшнюю дату", () => {
  const o = { now: "2026-06-10T10:00:00Z" };
  const old = Q.createDefaultSandboxSetup({}, o);
  delete old.startDate;
  assert.equal(Q.validateSandboxSetup(old, o).ok, true);
  const loaded = Q.deserializeSandboxSetup(JSON.stringify(old), o);
  assert.equal(loaded.startDate, "2026-06-10");
  assert.equal(Q.battleStartIso(old, o), "2026-06-10T08:00:00Z");
  assert.equal(JSON.parse(Q.serializeSandboxSetup(old, o)).startDate, "2026-06-10");

  const sc = Q.buildSandboxScenario(old, o);
  assert.equal(sc.setup.startDate, "2026-06-10");
  const gs = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  Q.applySandboxScenarioToState(gs, sc, o);
  delete gs.sandboxSetup.startDate;
  const restored = rewindToTurn(importSaveJson(exportSaveJson(createHistoryStore(serializeGameState(gs), { seed: old.seed, summary: "Ход 1" }))), 1);
  assert.equal(Q.battleStartIso(restored, o), "2026-06-10T08:00:00Z");
  Q.restoreSandboxBattleDate(restored, o);
  assert.equal(restored.sandboxSetup.startDate, "2026-06-10");
  Q.restoreSandboxBattleDate(restored, { now: "2026-06-12T10:00:00Z" });
  assert.equal(restored.sandboxSetup.startDate, "2026-06-10");
});


console.log(`sandbox_setup: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
