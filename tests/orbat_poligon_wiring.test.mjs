// tests/orbat_poligon_wiring.test.mjs — пользовательские штаты редактора ОШС в «Полигоне».
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as Q from "../src/quick_battle.js";
import * as S from "../src/orbat_store.js";
import { buildSandboxScenarioWithPersonnel } from "../src/sandbox_personnel_factory.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
let failed = 0;
const data = new Map();
const storage = {
  getItem: (k) => (data.has(k) ? data.get(k) : null),
  setItem: (k, v) => { data.set(k, String(v)); },
  removeItem: (k) => { data.delete(k); },
};

function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + (e && e.stack || e)); }
}

let saved = null;

try {
  test("1. В Node без сохранённых штатов список «Полигона» содержит только встроенные", () => {
    assert.deepEqual(S.listCustomStructures(), []);
    assert.ok(Q.listSandboxStructures().every((s) => !s.custom));
  });

  S.setOrbatStorage(storage);

  test("2. Штат, сохранённый через saveCustomStructure, появляется в listSandboxStructures", () => {
    const base = JSON.parse(JSON.stringify(Q.getSandboxStructure("custom_ad_hoc_btg")));
    base.name = "Пользовательская тактическая группа";
    const res = S.saveCustomStructure(base);
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    saved = res.structure;
    assert.ok(saved.id.startsWith("user_"), saved.id);
    assert.ok(storage.getItem(S.ORBAT_STORAGE_KEY), "штат записан в хранилище");
    const item = Q.listSandboxStructures().find((s) => s.id === saved.id);
    assert.ok(item, "пользовательского штата нет в списке «Полигона»");
    assert.equal(item.custom, true);
    assert.equal(item.name, base.name);
    assert.equal(item.personnel, 88);
    assert.deepEqual(Q.getSandboxStructure(saved.id).root, saved.root);
  });

  test("3. Пользовательский штат строится с личным составом, копия попадает в setup.customStructures", () => {
    assert.ok(saved, "штат не сохранён");
    const setup = Q.createDefaultSandboxSetup({
      seed: 3101,
      sides: { zsu: { structureId: saved.id }, rf: { structureId: "zsu_tank_bn_2020" } },
    });
    const before = JSON.stringify(setup);
    assert.deepEqual(Q.validateSandboxSetup(setup), { ok: true, errors: [] });
    const sc = buildSandboxScenarioWithPersonnel(setup);
    assert.equal(sc.personnelGenerated, true);
    const units = sc.units.filter((u) => u.side === "zsu");
    const soldiers = units.flatMap((u) => u.soldiers);
    assert.equal(soldiers.length, 88);
    assert.ok(units.every((u) => u.personnelPending === false && u.soldiers.length === u.personnelCount));
    assert.ok(soldiers.every((s) => s.fullName && s.side === "zsu" && s.faction === "zsu"));
    assert.equal(sc.structures.zsu.id, saved.id);
    assert.equal(sc.structures.zsu.name, saved.name);

    const copies = sc.setup.customStructures;
    assert.ok(Array.isArray(copies), "в настройке сценария нет customStructures");
    assert.deepEqual(copies.map((c) => c.id), [saved.id]);
    assert.deepEqual(copies[0].root, saved.root);

    const serialized = JSON.parse(Q.serializeSandboxSetup(setup));
    assert.deepEqual(serialized.customStructures, copies);
    assert.equal(JSON.stringify(setup), before, "исходная настройка не должна меняться");

    // Правка штата в хранилище не меняет копию в сохранённой настройке.
    const edited = S.getCustomStructure(saved.id);
    edited.name = "Изменённая тактическая группа";
    assert.equal(S.saveCustomStructure(edited).ok, true);
    assert.equal(Q.getSandboxStructure(saved.id).name, "Изменённая тактическая группа");
    assert.equal(sc.setup.customStructures[0].name, saved.name);
  });

  test("4. После удаления штата сохранённая настройка строится из копии, штат исчезает из общего списка", () => {
    assert.ok(saved, "штат не сохранён");
    const setup = Q.createDefaultSandboxSetup({ seed: 3102, sides: { rf: { structureId: saved.id } } });
    const json = Q.serializeSandboxSetup(setup);
    const first = buildSandboxScenarioWithPersonnel(setup);
    assert.equal(S.deleteCustomStructure(saved.id), true);
    assert.equal(Q.listSandboxStructures().some((s) => s.id === saved.id), false);
    assert.equal(Q.getSandboxStructure(saved.id), null);

    const restored = Q.deserializeSandboxSetup(json);
    const again = buildSandboxScenarioWithPersonnel(restored);
    const rf = again.units.filter((u) => u.side === "rf");
    assert.equal(rf.reduce((a, u) => a + u.soldiers.length, 0), 88);
    assert.ok(rf.every((u) => u.symbolTone === "dark_blue"));
    assert.deepEqual(again.units.map((u) => u.soldiers.map((s) => s.fullName)), first.units.map((u) => u.soldiers.map((s) => s.fullName)));
    assert.equal(Q.validateSandboxSetup(setup).ok, false);
  });

  test("5. Импорты хранилища односторонние", () => {
    const store = fs.readFileSync(path.join(ROOT, "src/orbat_store.js"), "utf8");
    assert.equal(/quick_battle|poligon_structures|sandbox_personnel_factory/.test(store), false);
  });
} finally {
  S.setOrbatStorage(null);
}

console.log("orbat_poligon_wiring: " + passed + "/" + (passed + failed) + " пройдено, " + failed + " провалено");
if (failed) process.exit(1);
