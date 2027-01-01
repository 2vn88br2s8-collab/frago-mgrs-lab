// tests/orbat_engineer_crossing.test.mjs — переправочное имущество штатов и бригадные мостовые средства.
import assert from "node:assert/strict";
import * as M from "../src/orbat_model.js";
import * as Q from "../src/quick_battle.js";
import * as C from "../src/engineering_crossings.js";
import catalog from "../data/orbat_catalog.json" with { type: "json" };
import data from "../data/sandbox_structures.json" with { type: "json" };
import crossings from "../data/engineering_crossings.json" with { type: "json" };
import profiles from "../data/ovt_combat_profiles.json" with { type: "json" };

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + (e && e.stack || e)); }
}

const rules = crossings.bridgeParkDerivation.items;
const bridgeKeys = ["pontoonSections", "mechBridgeSpans", "westernBridgeSpans", "bridgeRepairSets"];
const itemFields = ["id", "equipmentId", "type", "kind", "vehicleType", "category", "combatProfileId", "profileId", "code", "name", "labelRu"];
const crossingIds = ["assault_boat_set", "ford_kit", "pmp", "tmm", "mtu", "western_avlb"];
const bridgeIds = ["pmp", "tmm", "mtu", "western_avlb"];

function nodes(root) {
  const out = [];
  M.walkTree(root, (n) => out.push(n));
  return out;
}
function stockKeys(item) {
  const out = [];
  for (const f of itemFields) {
    const v = item?.[f];
    if (typeof v === "string" && Object.hasOwn(rules, v.trim().toLowerCase())) out.push(rules[v.trim().toLowerCase()].stockKey);
  }
  return out;
}
function isEngineerPlatoon(n) {
  return (n.role === "engineer" || n.role === "sapper") && n.echelon === "platoon";
}
function noBridges(stock, label) {
  for (const k of bridgeKeys) assert.equal(stock[k] ?? 0, 0, label + ": " + k);
  for (const k of ["fordKit", "assaultBoats"]) assert.ok((stock[k] ?? 0) > 0, label + ": нет " + k);
}

test("Каждый встроенный инженерно-сапёрный взвод имеет лодки и комплект брода, но не мосты", () => {
  let count = 0;
  for (const s of data.structures) {
    for (const n of nodes(s.root)) {
      if (!isEngineerPlatoon(n)) continue;
      count++;
      const label = s.id + "/" + n.id;
      assert.deepEqual(stockKeys({ id: "assault_boat_set" }), ["assaultBoats"]);
      assert.deepEqual(stockKeys({ id: "ford_kit" }), ["fordKit"]);
      for (const id of ["assault_boat_set", "ford_kit"]) {
        const found = (n.equipment || []).filter((e) => e.id === id);
        assert.equal(found.length, 1, label + ": " + id);
        const e = found[0];
        assert.ok(e.authorized > 0 && e.current > 0 && e.current <= e.authorized, label);
        assert.equal(e.tag, "допущение", label);
        assert.equal(e.combatProfileId, data.profileMappings.equipment[id].combatProfileId, label);
        assert.ok(!rules[id].useUnitDefault, id);
      }
      noBridges(C.getBridgeParkStock(n), label);
    }
    const v = M.validateStructure(s, { requireProfiles: true });
    assert.equal(v.valid, true, s.id + ": " + JSON.stringify(v.errors));
  }
  assert.ok(count > 0, "нет встроенных инженерных взводов");
});

test("Переправочное имущество справочника имеет согласованные профили и правила", () => {
  for (const id of crossingIds) {
    const spec = M.catalogEquipment(id);
    assert.ok(spec, id);
    assert.ok(Object.hasOwn(rules, id), id);
    const mapping = data.profileMappings.equipment[id];
    assert.ok(mapping, id);
    assert.equal(spec.combatProfileId, mapping.combatProfileId, id);
    assert.equal(spec.profileExact, mapping.profileExact, id);
    assert.ok(Object.hasOwn(profiles.vehicles, spec.combatProfileId), id);
    assert.equal(spec.tag, "допущение", id);
    assert.equal(mapping.tag, "допущение", id);
    const made = M.makeEquipmentEntry(id);
    assert.equal(made.id, id);
    assert.equal(made.combatProfileId, mapping.combatProfileId);
    assert.deepEqual(C.getBridgeParkStock({ role: "engineer", equipment: [made] }), { [rules[id].stockKey]: rules[id].perItem }, id);
  }
  for (const [kind, mappingKind] of [["weapons", "weapons"], ["equipment", "equipment"]]) {
    for (const item of catalog[kind]) {
      assert.ok(Object.hasOwn(data.profileMappings[mappingKind], item.id), kind + ": " + item.id);
    }
  }
});

test("Бригадные мостовые средства есть в справочнике и отсутствуют во встроенных батальонах", () => {
  const support = catalog.brigadeEngineerSupport;
  assert.ok(support);
  assert.equal(support.availability, "higherHqSupport");
  assert.equal(support.grant.field, "scenario.higherHqSupport");
  assert.equal(support.grant.category, "engineering");
  assert.ok(catalog.echelons.some((e) => e.id === "brigade" && e.labelRu === "Бригада"));

  const expected = {
    brigade_pontoon_bridge_company: ["pmp"],
    brigade_mechanized_bridge_company: ["tmm", "mtu"],
    brigade_western_bridge_layer_platoon: ["western_avlb"],
  };
  assert.deepEqual(support.units.map((u) => u.id).sort(), Object.keys(expected).sort());
  for (const u of support.units) {
    assert.equal(u.allocationEchelon, "brigade", u.id);
    assert.equal(u.availability, "higherHqSupport", u.id);
    assert.equal(u.grantKey, "engineering", u.id);
    assert.equal(u.tag, "допущение", u.id);
    const v = M.validateStructure(u, { requireProfiles: true });
    assert.equal(v.valid, true, u.id + ": " + JSON.stringify(v.errors));
    assert.deepEqual(u.root.equipment.map((e) => e.id), expected[u.id]);
    assert.equal(u.root.personnel.roles.reduce((a, r) => a + r.count, 0), u.root.personnel.authorized);
    for (const n of nodes(u.root)) {
      assert.ok(catalog.roles.some((r) => r.id === n.role), n.role);
      assert.ok(catalog.echelons.some((e) => e.id === n.echelon), n.echelon);
      for (const e of n.equipment) {
        const spec = M.catalogEquipment(e.id);
        assert.equal(spec.echelon, "brigade");
        assert.equal(spec.availability, "higherHqSupport");
        assert.equal(e.tag, "допущение");
        assert.equal(e.combatProfileId, data.profileMappings.equipment[e.id].combatProfileId);
      }
    }
    assert.equal(data.structures.some((s) => s.id === u.id), false, u.id);
  }
  const western = support.units.find((u) => u.id === "brigade_western_bridge_layer_platoon");
  assert.equal(western.faction, "zsu");
  assert.deepEqual(western.allowedSides, ["zsu"]);

  const brigadeNodeIds = new Set(support.units.flatMap((u) => [u.id, ...nodes(u.root).map((n) => n.id)]));
  for (const s of data.structures) {
    for (const n of nodes(s.root)) {
      const label = s.id + "/" + n.id;
      assert.equal(brigadeNodeIds.has(n.id), false, label);
      for (const item of [...(n.equipment || []), ...(n.weapons || [])]) {
        assert.equal(bridgeIds.includes(item.id), false, label + ": " + item.id);
        assert.equal(stockKeys(item).some((k) => bridgeKeys.includes(k)), false, label + ": " + item.id);
      }
      for (const k of bridgeKeys) assert.equal(C.getBridgeParkStock(n)[k] ?? 0, 0, label + ": " + k);
    }
  }
});

test("Без выделения старшего начальника в бою у батальонов есть лодки и брод, но нет мостов", () => {
  for (const s of data.structures) {
    const scenario = Q.buildSandboxScenario(Q.createDefaultSandboxSetup({
      seed: 3101,
      sides: { zsu: { structureId: s.id }, rf: { structureId: s.id } },
    }));
    assert.equal(scenario.higherHqSupport, undefined, s.id);
    const brigadeIds = new Set(catalog.brigadeEngineerSupport.units.flatMap((u) => nodes(u.root).map((n) => n.id)));
    for (const side of ["zsu", "rf"]) {
      const units = scenario.units.filter((u) => u.side === side);
      const combined = {};
      for (const u of units) {
        assert.equal(brigadeIds.has(u.structureNodeId), false, s.id);
        const stock = C.getBridgeParkStock(u);
        for (const [k, v] of Object.entries(stock)) {
          const totalPerSide = combined;
          totalPerSide[k] = (totalPerSide[k] ?? 0) + v;
        }
      }
      const hasEngineers = nodes(s.root).some(isEngineerPlatoon);
      if (hasEngineers) noBridges(combined, s.id + "/" + side);
      else for (const k of bridgeKeys) assert.equal(combined[k] ?? 0, 0, s.id + "/" + side + ": " + k);
    }
  }
});

test("Штатное имущество шаблонов даёт запас мостов и позволяет оборудовать переправу", () => {
  const position = { lat: -33.86, lon: 151.2 };
  const types = {
    brigade_pontoon_bridge_company: "pontoon_bridge",
    brigade_mechanized_bridge_company: "mechanized_bridge",
    brigade_western_bridge_layer_platoon: "western_bridge_layer",
  };
  const expected = {
    brigade_pontoon_bridge_company: { pontoonSections: 36 },
    brigade_mechanized_bridge_company: { mechBridgeSpans: 8 },
    brigade_western_bridge_layer_platoon: { westernBridgeSpans: 2 },
  };
  for (const t of catalog.brigadeEngineerSupport.units) {
    const u = { ...structuredClone(t.root), side: "zsu", alive: true, position };
    assert.deepEqual(C.getBridgeParkStock(u), expected[t.id], t.id);
    const state = { turn: 1, units: [u] };
    const v = C.validateCrossingBuild(state, u.id, { type: types[t.id], position, widthM: 20, currentMps: 0.8, bankSlopeDeg: 10, depthM: 2 });
    assert.equal(v.ok, true, t.id + ": " + v.reason + " " + (v.reasonRu || ""));
  }

  const platoon = nodes(data.structures[0].root).find(isEngineerPlatoon);
  const u = { ...structuredClone(platoon), side: "zsu", alive: true, position };
  assert.deepEqual(C.getBridgeParkStock(u), { fordKit: 1, assaultBoats: 4 });
  const state = { turn: 1, units: [u] };
  for (const [type, depthM] of [["assault_boats", 2], ["ford_prep", 0.8]]) {
    const v = C.validateCrossingBuild(state, u.id, { type, position, widthM: 20, currentMps: 0.5, bankSlopeDeg: 10, depthM });
    assert.equal(v.ok, true, type + ": " + v.reason + " " + (v.reasonRu || ""));
  }
  for (const type of Object.values(types)) {
    const v = C.validateCrossingBuild(state, u.id, { type, position, widthM: 20, currentMps: 0.8, bankSlopeDeg: 10, depthM: 2 });
    assert.equal(v.ok, false, type);
  }
});

test("В новых данных нет источников, ссылок и личностей", () => {
  const added = {
    equipment: catalog.equipment.filter((e) => crossingIds.includes(e.id)),
    support: catalog.brigadeEngineerSupport,
    mappings: Object.fromEntries(crossingIds.map((id) => [id, data.profileMappings.equipment[id]])),
    builtin: data.structures.flatMap((s) => nodes(s.root).flatMap((n) => (n.equipment || []).filter((e) => crossingIds.includes(e.id)))),
  };
  const text = JSON.stringify(added);
  assert.equal(/"(sources?|soldiers|personnelList|events)"\s*:/.test(text), false);
  assert.equal(/https?:\/\//.test(text), false);
});

console.log("orbat_engineer_crossing: " + passed + "/" + (passed + failed) + " пройдено, " + failed + " провалено");
if (failed) process.exit(1);
