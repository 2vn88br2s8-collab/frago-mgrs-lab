// tests/squad_engineering_crossings_roles.test.mjs — распознавание инженерных подразделений песочницы и ОШС.
import assert from "node:assert/strict";
import * as Q from "../src/quick_battle.js";
import * as M from "../src/orbat_model.js";
import * as C from "../src/engineering_crossings.js";
import { listCrossings } from "../src/battle_terrain_water.js";
import { createRng } from "../src/rng.js";
import data from "../data/sandbox_structures.json" with { type: "json" };
// requirement change 2027-01-01 06:23: brigade bridge templates are inactive archived data; only battalion assets are available
import catalog from "../data/orbat_catalog.json" with { type: "json" };
import archive from "../data/higher_hq_catalog_archive.json" with { type: "json" };

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log("  PASS  " + name);
  } catch (e) {
    failed++;
    console.log("  FAIL  " + name + " :: " + String(e && e.stack ? e.stack : e));
  }
}

const position = { lat: -33.86, lon: 151.2 };
const boats = { type: "assault_boats", position, widthM: 30, depthM: 2.4, currentMps: 0.8, bankSlopeDeg: 10 };

function sandboxUnits() {
  const structure = data.structures[0];
  const scenario = Q.buildSandboxScenario(Q.createDefaultSandboxSetup({
    seed: 3101,
    sides: { zsu: { structureId: structure.id }, rf: { structureId: structure.id } },
  }));
  return scenario.units;
}

test("Инженерно-сапёрный взвод песочницы оборудует десантную переправу до её регистрации", () => {
  const engineers = sandboxUnits().filter((u) => u.structureRole === "engineer");
  assert.deepEqual(engineers.map((u) => u.side).sort(), ["rf", "zsu"]);
  for (const unit of engineers) {
    assert.equal(unit.role, "engineering");
    assert.equal(C.resolveEngineerUnitType(unit), "engineer");
    assert.equal(C.resolveEngineerUnitType(unit), C.resolveEngineerUnitType(structuredClone(unit)));
    assert.deepEqual(C.getBridgeParkStock(unit), { fordKit: 1, assaultBoats: 4 });

    const state = { turn: 1, turnDurationMin: 10, rng: createRng(21), terrainEnv: { waterCrossings: [] }, units: [unit] };
    const check = C.validateCrossingBuild(state, unit.id, boats);
    assert.equal(check.ok, true, unit.side + ": " + (check.reasonRu || ""));
    const started = C.startCrossingBuild(state, unit.id, boats);
    assert.equal(started.ok, true, unit.side + ": " + (started.reasonRu || ""));

    for (let i = 0; i < 10 && listCrossings(state).length === 0; i++) {
      state.turn++;
      C.stepCrossingsTurn(state);
    }
    const registered = listCrossings(state);
    assert.equal(registered.length, 1);
    assert.equal(registered[0].id, started.crossing.id);
    assert.equal(state.engineering.crossings[0].status, "ready");
  }
});

test("Псевдонимы ролей в полях песочницы и ОШС распознаются", () => {
  const cases = [
    [{ role: "engineering" }, "engineer"],
    [{ structureRole: "engineer" }, "engineer"],
    [{ role: "infantry", structureRole: "engineer" }, "engineer"],
    [{ role: " Engineering " }, "engineer"],
    [{ type: "engineering" }, "engineer"],
    [{ unitTypeRef: "engineer" }, "engineer"],
    [{ unitClass: "engineer" }, "engineer"],
    [{ reinforcementType: "engineering" }, "engineer"],
    [{ structureRole: "sapper" }, "sapper"],
    [{ role: "engineering", structureRole: "pontoon" }, "pontoon"],
    [{ kind: "bridge_laying" }, "bridge_layer"],
    [{ branch: "sappers" }, "sapper"],
    [{ role: { id: "engineering" } }, "engineer"],
    [{ tags: ["engineering"] }, "engineer"],
  ];
  for (const [unit, expected] of cases) {
    assert.equal(C.resolveEngineerUnitType(unit), expected, JSON.stringify(unit));
  }
  for (const type of Object.values(C.CROSSING_RULES.unitTypeAliases.aliases)) {
    assert.ok(Object.hasOwn(C.CROSSING_RULES.unitTypeLabelsRu, type));
  }
});

test("Ранее поддерживавшиеся формы сохраняют результат и приоритет", () => {
  for (const type of ["engineer", "sapper", "pontoon", "bridge_layer", "bridge_repair", "assault_engineer"]) {
    assert.equal(C.resolveEngineerUnitType({ role: type }), type);
    assert.equal(C.resolveEngineerUnitType({ role: "engineering", type }), type);
    assert.equal(C.resolveEngineerUnitType({ engineerType: type, role: "engineering", structureRole: "engineer" }), type);
  }
  assert.equal(C.resolveEngineerUnitType({ isEngineer: true }), "engineer");
  assert.equal(C.resolveEngineerUnitType({ tags: ["pontoon"] }), "pontoon");

  const expected = {
    brigade_pontoon_bridge_company: "pontoon",
    brigade_mechanized_bridge_company: "bridge_layer",
    brigade_western_bridge_layer_platoon: "bridge_layer",
  };
  // requirement change 2027-01-01 06:23: brigade bridge templates are inactive archived data; only battalion assets are available
  const archived = archive.entries.filter((e) => e.category === "engineering");
  assert.deepEqual(archived.map((e) => e.id).sort(), Object.keys(expected).sort());
  for (const e of archived) {
    const t = e.preservedTemplate;
    assert.equal(e.active, false, e.id);
    assert.equal(C.resolveEngineerUnitType(t.root), expected[t.id]);
    assert.equal(C.resolveEngineerUnitType(M.createNode(structuredClone(t.root))), expected[t.id]);
  }

  // requirement change 2027-01-01 06:23: brigade bridge templates are inactive archived data; only battalion assets are available
  const setup = Q.createDefaultSandboxSetup();
  const ids = Object.keys(expected);
  assert.equal(catalog.brigadeEngineerSupport, undefined);
  const scenarioSetup = structuredClone(setup);
  scenarioSetup.higherHqSupport = { zsu: { engineering: ids }, rf: { engineering: ids } };
  const scenario = Q.buildSandboxScenario(scenarioSetup);
  const { higherHqSupportWarnings, ...playable } = scenario;
  assert.equal(higherHqSupportWarnings.length, 6);
  for (const value of [catalog, Q.listSandboxStructures(), setup, playable, Q.deserializeSandboxSetup(scenarioSetup)]) {
    for (const id of ids) assert.equal(JSON.stringify(value).includes(id), false, id);
  }
  for (const side of ["zsu", "rf"]) {
    const engineers = scenario.units.filter((u) => u.side === side && u.structureRole === "engineer");
    assert.ok(engineers.length > 0, side);
    for (const unit of engineers) {
      assert.equal(C.resolveEngineerUnitType(unit), "engineer");
      assert.deepEqual(C.getBridgeParkStock(unit), { fordKit: 1, assaultBoats: 4 });
      for (const spec of [
        boats,
        { type: "ford_prep", position, widthM: 20, currentMps: 0.5, bankSlopeDeg: 10, depthM: 0.8 },
      ]) {
        const local = { ...structuredClone(unit) };
        const localState = { turn: 1, units: [local] };
        const result = C.startCrossingBuild(localState, local.id, spec);
        assert.equal(result.ok, true, side + " " + spec.type + ": " + (result.reasonRu || result.reason || ""));
      }
    }
  }
});

test("Неинженерные подразделения по-прежнему получают отказ", () => {
  const units = sandboxUnits();
  const infantry = units.find((u) => u.side === "zsu" && u.role === "infantry");
  assert.ok(infantry);
  const others = [
    infantry,
    { id: "maint", side: "zsu", role: "infantry", structureRole: "maintenance", bridgeParkStock: { assaultBoats: 4 }, equipment: ["assault_boat_set"] },
    { id: "assault", side: "zsu", role: "infantry", structureRole: "assault" },
    { id: "proto", side: "zsu", role: "__proto__", type: "constructor" },
    ...units.filter((u) => u.structureRole !== "engineer"),
  ];
  for (const u of others) assert.equal(C.resolveEngineerUnitType(u), null, String(u.id));

  infantry.bridgeParkStock = { assaultBoats: 4 };
  infantry.equipment = [...(infantry.equipment || []), M.makeEquipmentEntry("assault_boat_set")];
  const state = { turn: 1, units: [infantry] };
  const r = C.startCrossingBuild(state, infantry.id, boats);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "not_engineer_unit");
  assert.equal(C.resolveEngineerUnitType(null), null);
});

console.log("squad_engineering_crossings_roles: " + passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);
