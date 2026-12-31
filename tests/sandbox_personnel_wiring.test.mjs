// tests/sandbox_personnel_wiring.test.mjs — «Полигон»: подключение генератора личного состава PERSONNEL
// через src/sandbox_personnel_factory.js (генератор по умолчанию) и экран «Полигон».
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as Q from "../src/quick_battle.js";
import * as P from "../src/sandbox_personnel.js";
import { defaultSandboxPersonnelFactory, buildSandboxScenarioWithPersonnel } from "../src/sandbox_personnel_factory.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + (e && e.stack || e)); }
}

const EXPECTED_HEADCOUNT = {
  zsu_mb_btr_var0: 605,
  zsu_mb_btr_var1: 697,
  zsu_mb_btr_var2: 745,
  zsu_mb_btr_var3: 875,
  zsu_mb_bmp_2020: 520,
  zsu_tank_bn_2020: 160,
  custom_ad_hoc_btg: 88,
};
const STRUCTURE_IDS = Object.keys(EXPECTED_HEADCOUNT);

function setupFor(structureId, seed = 20261231) {
  return Q.createDefaultSandboxSetup({ seed, sides: { zsu: { structureId }, rf: { structureId } } });
}
function soldiersOf(sc, side) {
  return sc.units.filter((u) => u.side === side).flatMap((u) => u.soldiers || []);
}
function hasPersonalWeapon(s) {
  const eq = s.equipment || {};
  if (eq.primaryWeapon && eq.primaryWeapon.weaponId) return true;
  if (eq.secondaryWeapon && eq.secondaryWeapon.weaponId) return true;
  if (Array.isArray(eq.extraWeapons) && eq.extraWeapons.some((w) => w && w.weaponId)) return true;
  if (s.assignedWeaponId) return true;
  return Array.isArray(s.assignedWeapons) && s.assignedWeapons.some((w) => w && w.weaponId);
}
function identity(sc) {
  return sc.units.map((u) => [u.id, (u.soldiers || []).map((s) => [s.id, s.fullName, s.callsign, s.age, s.rankId, s.billetId, JSON.stringify(s.attributes)])]);
}

test("1. Генератор по умолчанию — createPersonnelGenerator из src/sandbox_personnel.js", () => {
  assert.equal(defaultSandboxPersonnelFactory, P.createPersonnelGenerator);
});

test("2. Все 7 структур: полный личный состав по численности штата, без безоружных бойцов", () => {
  const listed = Q.listSandboxStructures().map((s) => s.id).sort();
  assert.deepEqual(listed, [...STRUCTURE_IDS].sort(), "список структур «Полигона»");
  for (const id of STRUCTURE_IDS) {
    const sc = buildSandboxScenarioWithPersonnel(setupFor(id));
    assert.equal(sc.personnelGenerated, true, id + " personnelGenerated");
    for (const side of ["zsu", "rf"]) {
      const units = sc.units.filter((u) => u.side === side);
      const soldiers = soldiersOf(sc, side);
      assert.equal(soldiers.length, EXPECTED_HEADCOUNT[id], id + " " + side + " численность");
      assert.equal(units.reduce((a, u) => a + u.personnelCount, 0), EXPECTED_HEADCOUNT[id], id + " " + side + " personnelCount");
      for (const u of units) {
        assert.equal(u.personnelPending, false, u.id + " personnelPending");
        assert.equal(u.soldiers.length, u.personnelCount, u.id + " бойцов по численности отряда");
      }
      const unarmed = soldiers.filter((s) => !hasPersonalWeapon(s));
      assert.equal(unarmed.length, 0, id + " " + side + " безоружные: " + unarmed.slice(0, 5).map((s) => s.id + "/" + s.billetId).join(", "));
    }
  }
});

test("3. Вторая сторона: id rf, faction zsu, symbolTone dark_blue; её бойцы side rf, faction zsu", () => {
  for (const id of STRUCTURE_IDS) {
    const sc = buildSandboxScenarioWithPersonnel(setupFor(id));
    assert.equal(sc.sideProfiles.rf.faction, "zsu");
    assert.equal(sc.sideProfiles.rf.symbolTone, "dark_blue");
    for (const u of sc.units.filter((x) => x.side === "rf")) {
      assert.equal(u.faction, "zsu", u.id);
      assert.equal(u.symbolTone, "dark_blue", u.id);
    }
    for (const s of soldiersOf(sc, "rf")) {
      assert.equal(s.side, "rf", s.id);
      assert.equal(s.faction, "zsu", s.id);
    }
    for (const s of soldiersOf(sc, "zsu")) {
      assert.equal(s.side, "zsu", s.id);
      assert.equal(s.faction, "zsu", s.id);
    }
  }
});

test("4. Танковый батальон: экипажи танков вооружены aks74u, включая командиров", () => {
  const sc = buildSandboxScenarioWithPersonnel(setupFor("zsu_tank_bn_2020"));
  for (const side of ["zsu", "rf"]) {
    const crews = sc.units.filter((u) => u.side === side && u.structureRole === "armor");
    assert.ok(crews.length > 0, side + " есть танковые подразделения");
    const crew = crews.flatMap((u) => u.soldiers);
    const notAksu = crew.filter((s) => !(s.equipment && s.equipment.primaryWeapon && s.equipment.primaryWeapon.weaponId === "aks74u"));
    assert.equal(notAksu.length, 0, side + " экипаж без aks74u: " + notAksu.slice(0, 5).map((s) => s.id + "/" + s.billetId + "/" + (s.equipment?.primaryWeapon?.weaponId)).join(", "));
    assert.ok(crew.some((s) => s.billetId === "platoon_leader"), side + " командир танкового взвода");
    assert.ok(crew.some((s) => s.billetId === "company_leader"), side + " командир танковой роты");
  }
});

test("5. Один seed — одинаковые личности; другой seed — другие ФИО и позывные", () => {
  for (const id of ["zsu_mb_btr_var0", "zsu_tank_bn_2020"]) {
    const a = buildSandboxScenarioWithPersonnel(setupFor(id, 111));
    const b = buildSandboxScenarioWithPersonnel(setupFor(id, 111));
    assert.deepEqual(identity(b), identity(a), id + " повтор с тем же seed");
    const c = buildSandboxScenarioWithPersonnel(setupFor(id, 222));
    for (const side of ["zsu", "rf"]) {
      const namesA = soldiersOf(a, side).map((s) => s.fullName + "|" + s.callsign);
      const namesC = soldiersOf(c, side).map((s) => s.fullName + "|" + s.callsign);
      assert.equal(namesC.length, namesA.length);
      const same = namesA.filter((n, i) => n === namesC[i]).length;
      assert.ok(same < namesA.length * 0.5, id + " " + side + " другой seed почти не изменил личности: " + same + "/" + namesA.length);
    }
  }
});

test("6. Генератор по умолчанию совпадает с явной передачей createPersonnelGenerator", () => {
  const setup = setupFor("zsu_mb_bmp_2020", 777);
  const a = buildSandboxScenarioWithPersonnel(setup);
  const b = Q.buildSandboxScenario(setup, { personnelFactory: P.createPersonnelGenerator });
  assert.deepEqual(identity(a), identity(b));
});

test("7. ФИО и позывные уникальны внутри стороны; id бойца начинается с id отряда", () => {
  for (const id of STRUCTURE_IDS) {
    const sc = buildSandboxScenarioWithPersonnel(setupFor(id));
    for (const side of ["zsu", "rf"]) {
      const soldiers = soldiersOf(sc, side);
      assert.equal(new Set(soldiers.map((s) => s.fullName)).size, soldiers.length, id + " " + side + " повтор ФИО");
      assert.equal(new Set(soldiers.map((s) => s.callsign)).size, soldiers.length, id + " " + side + " повтор позывного");
    }
    for (const u of sc.units) for (const s of u.soldiers) assert.ok(s.id.startsWith(u.id), s.id + " не начинается с " + u.id);
  }
});

test("8. buildSandboxScenario без фабрики и с personnelFactory: null — без бойцов; данные штатов без личностей", () => {
  for (const sc of [Q.buildSandboxScenario(setupFor("custom_ad_hoc_btg")), buildSandboxScenarioWithPersonnel(setupFor("custom_ad_hoc_btg"), { personnelFactory: null })]) {
    assert.equal(sc.personnelGenerated, false);
    for (const u of sc.units) {
      assert.deepEqual(u.soldiers, []);
      assert.equal(u.personnelPending, true);
    }
  }
  const structures = fs.readFileSync(path.join(ROOT, "data/sandbox_structures.json"), "utf8");
  assert.equal(/"(soldiers|personnelList|fullName|callsign|surname)"\s*:/.test(structures), false, "в данных штатов есть личности");
  const sc = buildSandboxScenarioWithPersonnel(setupFor("custom_ad_hoc_btg"));
  assert.equal(/"(soldiers|fullName|callsign)"\s*:/.test(JSON.stringify(sc.setup)), false, "в сохранённой настройке есть личности");
});

test("9. Экран «Полигон» при запуске без personnelFactory создаёт личный состав", async () => {
  const M = await import("../ui/quick_battle_modal.js");
  const src = fs.readFileSync(path.join(ROOT, "ui/quick_battle_modal.js"), "utf8");
  assert.ok(src.includes("buildSandboxScenarioWithPersonnel(setup"), "launch экрана использует генератор по умолчанию");
  assert.equal(typeof M.createPoligonModal, "function");
  // Проверка самой сборки: запуск без фабрики эквивалентен buildSandboxScenarioWithPersonnel.
  const setup = M.poligonSetupFromUi(M.createPoligonUiState(555));
  const sc = buildSandboxScenarioWithPersonnel(setup);
  assert.equal(sc.personnelGenerated, true);
  assert.ok(sc.units.every((u) => u.soldiers.length === u.personnelCount && !u.personnelPending));
});

test("10. Импорты односторонние: quick_battle.js не зависит от sandbox_personnel.js", () => {
  const qb = fs.readFileSync(path.join(ROOT, "src/quick_battle.js"), "utf8");
  const sp = fs.readFileSync(path.join(ROOT, "src/sandbox_personnel.js"), "utf8");
  assert.equal(/from\s+["']\.\/sandbox_personnel/.test(qb), false);
  assert.equal(/from\s+["']\.\/quick_battle/.test(sp), false);
  assert.equal(/Math\.random\(/.test(fs.readFileSync(path.join(ROOT, "src/sandbox_personnel_factory.js"), "utf8")), false);
});

console.log("sandbox_personnel_wiring: " + passed + "/" + (passed + failed) + " пройдено, " + failed + " провалено");
if (failed) process.exit(1);
