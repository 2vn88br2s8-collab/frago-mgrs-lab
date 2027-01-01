import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDefaultSandboxSetup, buildSandboxScenario, summarizeStructure, applySandboxScenarioToState } from "../src/quick_battle.js";
import {
  getLogisticsNetwork,
  getLogisticsView,
  addLogisticsRoute,
  detachVehicle,
  returnVehicle,
  createReserveGroup,
  releaseReserveGroup,
  syncLogisticsCarrierLosses,
  pickupImmobilizedCargo,
} from "../src/sandbox_logistics_network.js";
import { deploymentFrame, toLocal } from "../src/sandbox_deployment.js";
import { DEFAULT_REORDER_THRESHOLD } from "../src/logistics_economy.js";
import { CASEVAC_SHUTTLE_DEFAULTS } from "../src/casevac_shuttle.js";
import { resolveUnitSymbol, resolveEquipmentSymbol } from "../src/nato_symbol_renderer.js";
import { symbolRequestForNode } from "../src/orbat_model.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const structures = JSON.parse(fs.readFileSync(path.join(ROOT, "data/sandbox_structures.json"), "utf8"));

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log("PASS  " + name);
  } catch (err) {
    failed += 1;
    console.log("FAIL  " + name);
    console.log(err && err.stack ? err.stack : err);
  }
}

function sums(structure) {
  let personnel = 0;
  let authorized = 0;
  const equipment = {};
  const weapons = {};
  const walk = (n) => {
    personnel += Number(n.personnel?.current) || 0;
    authorized += Number(n.personnel?.authorized) || 0;
    for (const e of n.equipment || []) equipment[e.id] = (equipment[e.id] || 0) + (Number(e.current) || 0);
    for (const w of n.weapons || []) weapons[w.id] = (weapons[w.id] || 0) + (Number(w.count) || 0);
    for (const c of n.children || []) walk(c);
  };
  walk(structure.root);
  return { personnel, authorized, equipment, weapons };
}

function nodesById(structure) {
  const out = new Map();
  const walk = (n) => {
    out.set(n.id, n);
    for (const c of n.children || []) walk(c);
  };
  walk(structure.root);
  return out;
}

const EXPECTED = {
  zsu_mb_btr_var0: { personnel: 605, authorized: 605 },
  zsu_mb_btr_var1: { personnel: 697, authorized: 697 },
  zsu_mb_btr_var2: { personnel: 745, authorized: 745 },
  zsu_mb_btr_var3: { personnel: 875, authorized: 875 },
  zsu_mb_bmp_2020: { personnel: 520, authorized: 520 },
  zsu_tank_bn_2020: { personnel: 160, authorized: 160 },
  custom_ad_hoc_btg: { personnel: 88, authorized: 119 },
};

test("разбиение тыла сохраняет численность и технику", () => {
  for (const st of structures.structures) {
    const s = sums(st);
    const exp = EXPECTED[st.id];
    assert.equal(s.personnel, exp.personnel, st.id + " personnel");
    assert.equal(s.authorized, exp.authorized, st.id + " authorized");
    const summary = summarizeStructure(st);
    assert.equal(summary.personnel, exp.personnel, st.id + " summary");
  }
  for (const id of ["zsu_mb_btr_var0", "zsu_mb_btr_var1", "zsu_mb_btr_var2", "zsu_mb_btr_var3"]) {
    const st = structures.structures.find((s) => s.id === id);
    const map = nodesById(st);
    const vmz = map.get("rmtz_vmz");
    const vtz = map.get("rmtz_vtz");
    const depot = map.get("rmtz_depot");
    const transport = map.get("rmtz_transport");
    const repair = map.get("rmtz_repair_base");
    assert.equal(depot.role, "depot");
    assert.equal(transport.role, "transport");
    assert.equal(repair.role, "repair_base");
    assert.equal(depot.splitTag, "допущение");
    assert.equal(transport.splitTag, "допущение");
    assert.equal(repair.splitTag, "допущение");
    const people = (n) => Number(n.personnel.current) || 0;
    const veh = (n) => (n.equipment || []).reduce((a, e) => a + (Number(e.current) || 0), 0);
    const childPeople = (n) => (n.children || []).reduce((a, c) => a + people(c), 0);
    const childVeh = (n) => (n.children || []).reduce((a, c) => a + veh(c), 0);
    assert.equal(people(vmz) + childPeople(vmz), 39, id + " vmz people");
    assert.equal(veh(vmz) + childVeh(vmz), 8, id + " vmz vehicles");
    assert.equal(people(vtz) + childPeople(vtz), 22, id + " vtz people");
    assert.equal(veh(vtz) + childVeh(vtz), 3, id + " vtz vehicles");
  }
  for (const [id, nid, people, veh] of [["zsu_mb_bmp_2020", "bmp_support_group", 96, 12], ["zsu_tank_bn_2020", "tk_bn_support", 58, 10]]) {
    const st = structures.structures.find((s) => s.id === id);
    const n = nodesById(st).get(nid);
    const roles = (n.children || []).map((c) => c.role).sort();
    assert.deepEqual(roles, ["depot", "repair_base", "transport"]);
    const peopleSum = (Number(n.personnel.current) || 0) + n.children.reduce((a, c) => a + (Number(c.personnel.current) || 0), 0);
    const vehSum = (n.equipment || []).reduce((a, e) => a + (Number(e.current) || 0), 0)
      + n.children.reduce((a, c) => a + (c.equipment || []).reduce((b, e) => b + (Number(e.current) || 0), 0), 0);
    assert.equal(peopleSum, people, id);
    assert.equal(vehSum, veh, id);
  }
  const btg = structures.structures.find((s) => s.id === "custom_ad_hoc_btg");
  assert.equal(JSON.stringify(btg).includes("splitFrom"), false);
});

function build(structureId = "zsu_mb_btr_var0") {
  const setup = createDefaultSandboxSetup();
  setup.sides.zsu.structureId = structureId;
  setup.sides.rf.structureId = structureId;
  return buildSandboxScenario(setup);
}

test("узлы сети создаются, медицинский пост роты стоит за своей ротой", () => {
  const sc = build();
  const net = getLogisticsNetwork(sc, "zsu", { phase: "deployment" });
  const kinds = new Set(net.nodes.map((n) => n.kind));
  for (const k of ["field_trains", "battalion_ammo_point", "refuel_point", "food_point", "battalion_medical", "company_supply_point", "company_medical_post", "platoon_collection", "platoon_position"]) {
    assert.equal(kinds.has(k), true, k);
  }
  assert.equal(net.nodes.find((n) => n.kind === "company_medical_post").labelUk, "Медичний пост роти");
  assert.equal(net.nodes.find((n) => n.kind === "company_medical_post").labelRu, "Медицинский пост роты");
  assert.equal(net.defaults.reorderThreshold, DEFAULT_REORDER_THRESHOLD);
  const companyCarrier = net.carriers.find((c) => c.kind === "company_vehicle");
  assert.equal(companyCarrier.litterCapacity, CASEVAC_SHUTTLE_DEFAULTS.litterCapacity);
  const frame = deploymentFrame(sc, "zsu");
  const posts = net.nodes.filter((n) => n.kind === "company_medical_post");
  assert.ok(posts.length >= 3);
  for (const post of posts) {
    const members = sc.units.filter((u) => post.anchorUnitIds.includes(u.id));
    const rearCompany = Math.max(...members.map((u) => toLocal(frame, u.position).depthM));
    const postDepth = toLocal(frame, post.position).depthM;
    assert.ok(postDepth > rearCompany + 1, post.id + " должен быть за своей ротой");
    assert.ok(postDepth - rearCompany <= 1000, post.id + " не дальше 1 км за своей ротой");
    const frontDepth = Math.min(...members.map((u) => toLocal(frame, u.position).depthM));
    assert.ok(Math.abs((postDepth - frontDepth) - 1000) > 5 || postDepth > rearCompany, "пост привязан к роте");
  }
  const depths = posts.map((p) => toLocal(frame, p.position).depthM);
  assert.ok(Math.max(...depths) - Math.min(...depths) > 50, "посты разных рот не стоят на одной глубине от переднего края");
});

test("плечо роты с машиной другой роты отклоняется", () => {
  const sc = build();
  const net = getLogisticsNetwork(sc, "zsu");
  const supply = net.nodes.find((n) => n.kind === "company_supply_point" && n.companyId === "mr1");
  const platoon = net.nodes.find((n) => n.kind === "platoon_position" && n.companyId === "mr1");
  const other = net.carriers.find((c) => c.kind === "company_vehicle" && c.companyId === "mr2");
  const own = net.carriers.find((c) => c.kind === "company_vehicle" && c.companyId === "mr1");
  assert.ok(supply && platoon && other && own);
  const detachedOther = detachVehicle(sc, "zsu", other.id, "supply");
  assert.equal(detachedOther.ok, true, detachedOther.reasonRu);
  const bad = addLogisticsRoute(sc, "zsu", {
    from: supply.id,
    to: platoon.id,
    cargo: "ammo",
    carrierIds: [other.id],
    priority: 1,
    mode: "on_request",
  });
  assert.equal(bad.ok, false);
  assert.match(bad.reasonRu, /другой роты/);
  const detachedOwn = detachVehicle(sc, "zsu", own.id, "supply");
  assert.equal(detachedOwn.ok, true, detachedOwn.reasonRu);
  const good = addLogisticsRoute(sc, "zsu", {
    from: supply.id,
    to: platoon.id,
    cargo: "ammo",
    carrierIds: [own.id],
    priority: 1,
    mode: "schedule",
  });
  assert.equal(good.ok, true, good.reasonRu);
  assert.equal(good.network.routes.length, 1);
  assert.equal(good.network.routes[0].thresholdFraction, DEFAULT_REORDER_THRESHOLD);
});

test("выделение и возврат машины роты", () => {
  const sc = build();
  const net = getLogisticsNetwork(sc, "zsu");
  const own = net.carriers.find((c) => c.kind === "company_vehicle" && c.companyId === "mr1");
  const unit = sc.units.find((u) => u.id === own.unitId);
  const before = unit.vehicle.count;
  const d = detachVehicle(sc, "zsu", own.id, "evac", { phase: "battle" });
  assert.equal(d.ok, true, d.reasonRu);
  const after = d.network.carriers.find((c) => c.id === own.id);
  assert.equal(after.detached, true);
  assert.equal(unit.vehicleFireAssetLost, true);
  assert.equal(unit.fireAssetVehicleCount, before - 1);
  const both = detachVehicle(sc, "zsu", own.id, "supply");
  assert.equal(both.ok, true);
  assert.equal(both.network.carriers.find((c) => c.id === own.id).detachRole, "both");
  const back = returnVehicle(sc, "zsu", own.id);
  assert.equal(back.ok, true, back.reasonRu);
  assert.equal(back.network.carriers.find((c) => c.id === own.id).detached, false);
  assert.equal(unit.vehicleFireAssetLost, false);
  assert.equal(unit.fireAssetVehicleCount, before);
});

test("бронегруппа принимает только машины, десант остаётся", () => {
  const sc = build();
  const squad = sc.units.find((u) => u.id === "zsu_mr1_pl1_sq1");
  const pos = clonePos(squad.position);
  const personnel = squad.personnelCount;
  const res = createReserveGroup(sc, "zsu", {
    kind: "armour_battalion",
    memberIds: [squad.id],
    assemblyArea: { lat: squad.position.lat, lon: squad.position.lon },
  });
  assert.equal(res.ok, true, res.reasonRu);
  assert.equal(res.group.vehicleCrewSplit[0].crewOnly, true);
  assert.equal(res.group.vehicleCrewSplit[0].dismountsStay, true);
  assert.equal(squad.dismountsStay, true);
  assert.equal(squad.reserved, true);
  assert.deepEqual(clonePos(squad.position), pos);
  assert.equal(squad.personnelCount, personnel);
  assert.ok(res.group.suggestedCommander);
  const bad = createReserveGroup(sc, "zsu", {
    kind: "armour_company",
    memberIds: ["zsu_rmtz_vmz"],
    assemblyArea: null,
  });
  assert.equal(bad.ok, false);
  const released = releaseReserveGroup(sc, "zsu", res.group.id);
  assert.equal(released.ok, true);
  assert.equal(squad.reserved, false);
});

function clonePos(p) {
  return { lat: p.lat, lon: p.lon };
}

test("ЗВРез батальона меньше усиленного взвода даёт предупреждение, ЗВРез роты — нет", () => {
  const sc = build();
  const squad = "zsu_mr1_pl1_sq1";
  const bn = createReserveGroup(sc, "zsu", { kind: "zvrez_battalion", memberIds: [squad], assemblyArea: null });
  assert.equal(bn.ok, true, bn.reasonRu);
  assert.ok(bn.warnings.length >= 1);
  assert.match(bn.warnings[0], /усиленного взвода/);
  const co = createReserveGroup(sc, "zsu", { kind: "zvrez_company", memberIds: ["zsu_mr2_pl1_sq1"], assemblyArea: null });
  assert.equal(co.ok, true, co.reasonRu);
  assert.equal(co.warnings.length, 0);
});

test("сеть сохраняется через JSON", () => {
  const sc = build();
  const net = getLogisticsNetwork(sc, "zsu");
  const own = net.carriers.find((c) => c.kind === "company_vehicle" && c.companyId === "mr1");
  detachVehicle(sc, "zsu", own.id, "evac");
  const supply = net.nodes.find((n) => n.kind === "company_supply_point" && n.companyId === "mr1");
  const platoon = net.nodes.find((n) => n.kind === "platoon_position" && n.companyId === "mr1");
  const added = addLogisticsRoute(sc, "zsu", { from: supply.id, to: platoon.id, cargo: "food", carrierIds: [own.id], mode: "on_request" });
  assert.equal(added.ok, true, added.reasonRu);
  const raw = JSON.stringify(sc.setup.logisticsBySide);
  const restored = JSON.parse(raw);
  assert.deepEqual(restored.zsu.routes, added.network.routes);
  assert.deepEqual(restored.zsu.nodes.map((n) => n.id), added.network.nodes.map((n) => n.id));
  const again = build();
  again.setup.logisticsBySide = restored;
  const loaded = getLogisticsNetwork(again, "zsu");
  assert.equal(loaded.routes.length, 1);
  assert.equal(loaded.routes[0].cargo, "food");
});

test("сеть и резерв противника не попадают в представление другой стороны", () => {
  const sc = build();
  getLogisticsNetwork(sc, "rf");
  createReserveGroup(sc, "rf", { kind: "zvrez_company", memberIds: [sc.units.find((u) => u.side === "rf" && u.structureNodeId === "mr1_pl1_sq1").id] });
  const view = getLogisticsView(sc, "zsu");
  const text = JSON.stringify(view);
  assert.equal(view.side, "zsu");
  assert.equal(text.includes("\"side\":\"rf\""), false);
  const hidden = getLogisticsNetwork(sc, "rf", { viewerSide: "zsu" });
  assert.equal(hidden.hidden, true);
  assert.equal(hidden.nodes.length, 0);
  assert.equal(hidden.reserves.length, 0);
});


function assertSymbol(sym, label) {
  assert.ok(sym && typeof sym === "object", label + " symbol missing");
  if (sym.status === "missing_in_renderer") {
    assert.equal(sym.rendererEntry, null, label + " near match");
    assert.ok(sym.orderDesignationUk, label + " order designation");
    assert.equal(sym.unitClass, undefined, label + " substituted unitClass");
    assert.equal(sym.icon, undefined, label + " substituted icon");
    assert.equal(sym.fallback, undefined, label + " fallback");
    return;
  }
  if (sym.kind === "equipment" || sym.status === "vehicle_type") {
    if (sym.status === "vehicle_type" && !sym.equipmentClass) return;
    const resolved = resolveEquipmentSymbol({ equipmentClass: sym.equipmentClass, profileId: sym.profileId });
    assert.ok(resolved && resolved.symbolId, label + " equipment");
    return;
  }
  const resolved = resolveUnitSymbol({ unitClass: sym.unitClass, echelon: sym.echelon });
  assert.ok(resolved && resolved.symbolId, label + " unit");
}

test("знаки тыла, резерва и бронегруппы не подменяют отсутствующий знак Наказа №140", () => {
  const sc = build();
  const net = getLogisticsNetwork(sc, "zsu");
  for (const n of net.nodes) assertSymbol(n.symbol, n.id);
  for (const c of net.carriers) assertSymbol(c.symbol, c.id);
  const squads = ["zsu_mr1_pl1_sq1", "zsu_mr2_pl2_sq1"];
  const g = createReserveGroup(sc, "zsu", { kind: "zvrez_battalion", memberIds: squads });
  assert.equal(g.ok, true, g.reasonRu);
  assert.equal(g.group.symbol.status, "missing_in_renderer");
  assertSymbol(g.group.symbol, g.group.id);
  const armour = createReserveGroup(sc, "zsu", { kind: "armour_company", memberIds: ["zsu_mr3_pl1_sq1"] });
  assert.equal(armour.ok, true, armour.reasonRu);
  assert.equal(armour.group.symbol.status, "missing_in_renderer");
  assertSymbol(armour.group.symbol, armour.group.id);
  const medical = net.nodes.find((n) => n.kind === "battalion_medical");
  assert.equal(medical.symbol.orderEntryId, "6.10-002");
  assert.equal(medical.symbolSpec.icon, undefined);
});

test("выделенное движком подразделение с parentId принимается в резерв и как перевозчик роты", () => {
  const sc = build();
  getLogisticsNetwork(sc, "zsu");
  const parent = sc.units.find((u) => u.id === "zsu_mr1_pl1_sq1");
  assert.ok(parent);
  const det = JSON.parse(JSON.stringify(parent));
  det.id = parent.id + "-d1";
  det.parentId = parent.id;
  sc.units.push(det);
  const g = createReserveGroup(sc, "zsu", { kind: "zvrez_company", memberIds: [det.id] });
  assert.equal(g.ok, true, g.reasonRu);
  const net = getLogisticsNetwork(sc, "zsu");
  const carrier = net.carriers.find((c) => c.unitId === det.id);
  assert.ok(carrier, "carrier for detachment");
  const parentCarrier = net.carriers.find((c) => c.unitId === parent.id);
  assert.equal(carrier.companyId, parentCarrier.companyId);
  const detached = detachVehicle(sc, "zsu", det.id, "evac");
  assert.equal(detached.ok, true, detached.reasonRu);
});

test("ЗВРез собирается из отделений разных взводов и рот и возвращает исходных родителей", () => {
  const sc = build();
  const a = sc.units.find((u) => u.id === "zsu_mr1_pl1_sq1");
  const b = sc.units.find((u) => u.id === "zsu_mr2_pl2_sq2");
  const parentA = a.parentNodeId;
  const parentB = b.parentNodeId;
  assert.notEqual(parentA, parentB);
  const g = createReserveGroup(sc, "zsu", { kind: "zvrez_battalion", memberIds: [a.id, b.id] });
  assert.equal(g.ok, true, g.reasonRu);
  assert.deepEqual(g.group.memberOrigins.map((o) => o.parentNodeId).sort(), [parentA, parentB].sort());
  assert.equal(a.reserved, true);
  assert.equal(b.reserved, true);
  const rel = releaseReserveGroup(sc, "zsu", g.group.id);
  assert.equal(rel.ok, true, rel.reasonRu);
  assert.equal(a.parentNodeId, parentA);
  assert.equal(b.parentNodeId, parentB);
  assert.equal(a.reserved, false);
  assert.equal(b.reserved, false);

  const c = sc.units.find((u) => u.id === "zsu_mr1_pl2_sq1");
  const d = sc.units.find((u) => u.id === "zsu_mr1_pl3_sq1");
  const co = createReserveGroup(sc, "zsu", { kind: "zvrez_company", memberIds: [c.id, d.id] });
  assert.equal(co.ok, true, co.reasonRu);
  assert.equal(co.group.memberOrigins.length, 2);
  assert.notEqual(co.group.memberOrigins[0].parentNodeId, co.group.memberOrigins[1].parentNodeId);
});

test("машина бронегруппы батальона обслуживает подвоз другой роты", () => {
  const sc = build();
  const net = getLogisticsNetwork(sc, "zsu");
  const c = net.carriers.find((x) => x.kind === "company_vehicle" && x.companyId === "mr2");
  const g = createReserveGroup(sc, "zsu", { kind: "armour_battalion", memberIds: [c.unitId] });
  assert.equal(g.ok, true, g.reasonRu);
  const d = detachVehicle(sc, "zsu", c.id, "supply", { servedCompanyId: "mr1" });
  assert.equal(d.ok, true, d.reasonRu);
  assert.match(d.reasonRu, /Правило:.*бронегруппы батальона/);
  const supply = net.nodes.find((n) => n.kind === "company_supply_point" && n.companyId === "mr1");
  const platoon = net.nodes.find((n) => n.kind === "platoon_position" && n.companyId === "mr1");
  const route = addLogisticsRoute(sc, "zsu", { from: supply.id, to: platoon.id, cargo: "ammo", carrierIds: [c.id] });
  assert.equal(route.ok, true, route.reasonRu);
  assert.match(route.reasonRu, /Правило:.*бронегруппы батальона/);
  const assigned = route.network.carriers.find((x) => x.id === c.id);
  assert.equal(assigned.companyId, "mr2");
  assert.equal(assigned.servedCompanyId, "mr1");
  assert.equal(assigned.detachRole, "supply");
  assert.equal(assigned.armourGroupId, g.group.id);
  const unit = sc.units.find((u) => u.id === c.unitId);
  assert.equal(unit.armourGroupCombatUnavailable, true);
  assert.equal(unit.vehicleFireAssetLost, true);
  const group = route.network.reserves.find((x) => x.id === g.group.id);
  assert.deepEqual(group.unavailableCarriers.map((x) => x.carrierId), [c.id]);
  assert.equal(group.vehicleCrewSplit[0].availableVehicleCount, group.vehicleCrewSplit[0].vehicleCount - 1);

  const hidden = getLogisticsNetwork(sc, "zsu", { viewerSide: "rf" });
  assert.equal(hidden.hidden, true);
  assert.deepEqual([hidden.carriers, hidden.routes, hidden.reserves, hidden.detached], [[], [], [], []]);
  const otherView = JSON.stringify(getLogisticsView(sc, "rf"));
  assert.equal(otherView.includes("servedCompanyId"), false);
  assert.equal(otherView.includes(c.id), false);
  const rejected = detachVehicle(sc, "zsu", c.id, "evac", { viewerSide: "rf", servedCompanyId: "mr1" });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.network.hidden, true);
});

test("обычная машина роты A и машина бронегруппы роты A не обслуживают роту B", () => {
  const sc = build();
  const net = getLogisticsNetwork(sc, "zsu");
  const a = net.carriers.filter((x) => x.kind === "company_vehicle" && x.companyId === "mr1");
  assert.ok(a.length >= 2);
  const companyGroup = createReserveGroup(sc, "zsu", { kind: "armour_company", memberIds: [a[1].unitId] });
  assert.equal(companyGroup.ok, true, companyGroup.reasonRu);
  for (const c of [a[0], a[1]]) {
    const refused = detachVehicle(sc, "zsu", c.id, "supply", { servedCompanyId: "mr2" });
    assert.equal(refused.ok, false);
    assert.match(refused.reasonRu, /Правило:.*только машины этой роты/);
    assert.equal(detachVehicle(sc, "zsu", c.id, "supply").ok, true);
    for (const companyId of ["mr2", "mr1"]) {
      const supply = net.nodes.find((n) => n.kind === "company_supply_point" && n.companyId === companyId);
      const platoon = net.nodes.find((n) => n.kind === "platoon_position" && n.companyId === companyId);
      const route = addLogisticsRoute(sc, "zsu", { from: supply.id, to: platoon.id, cargo: "fuel", carrierIds: [c.id] });
      assert.equal(route.ok, companyId === "mr1", route.reasonRu);
      if (!route.ok) assert.match(route.reasonRu, /Правило:.*только машины этой роты/);
    }
  }
});

test("возврат машины восстанавливает её в бронегруппе батальона, роспуск группы освобождает машину", () => {
  const sc = build();
  const net = getLogisticsNetwork(sc, "zsu");
  const c = net.carriers.find((x) => x.kind === "company_vehicle" && x.companyId === "mr2");
  const unit = sc.units.find((u) => u.id === c.unitId);
  const parent = unit.parentNodeId;
  const g = createReserveGroup(sc, "zsu", { kind: "armour_battalion", memberIds: [c.unitId] });
  assert.equal(g.ok, true, g.reasonRu);
  const collect = net.nodes.find((n) => n.kind === "platoon_collection" && n.companyId === "mr3");
  const post = net.nodes.find((n) => n.kind === "company_medical_post" && n.companyId === "mr3");
  const bnMed = net.nodes.find((n) => n.kind === "battalion_medical");
  assert.equal(detachVehicle(sc, "zsu", c.id, "evac", { phase: "battle" }).ok, true);
  const evac = addLogisticsRoute(sc, "zsu", { from: collect.id, to: post.id, cargo: "wounded", carrierIds: [c.id] });
  assert.equal(evac.ok, true, evac.reasonRu);
  assert.equal(evac.network.carriers.find((x) => x.id === c.id).servedCompanyId, "mr3");
  const onward = addLogisticsRoute(sc, "zsu", { from: post.id, to: bnMed.id, cargo: "wounded", carrierIds: [c.id] });
  assert.equal(onward.ok, true, onward.reasonRu);

  const back = returnVehicle(sc, "zsu", c.id);
  assert.equal(back.ok, true, back.reasonRu);
  const returned = back.network.carriers.find((x) => x.id === c.id);
  assert.equal(returned.detached, false);
  assert.equal(returned.detachRole, null);
  assert.equal(returned.servedCompanyId, undefined);
  const group = back.network.reserves.find((x) => x.id === g.group.id);
  assert.deepEqual(group.memberIds, [c.unitId]);
  assert.equal(group.unavailableCarriers, undefined);
  assert.equal(group.vehicleCrewSplit[0].availableVehicleCount, undefined);
  assert.equal(unit.reserveAssignment, g.group.id);
  assert.equal(unit.armourGroupCombatUnavailable, undefined);
  assert.equal(unit.vehicleFireAssetLost, false);
  assert.ok(back.network.routes.every((r) => !r.carrierIds.includes(c.id)));

  assert.equal(detachVehicle(sc, "zsu", c.id, "evac", { servedCompanyId: "mr3" }).ok, true);
  assert.equal(addLogisticsRoute(sc, "zsu", { from: collect.id, to: post.id, cargo: "wounded", carrierIds: [c.id] }).ok, true);
  const released = releaseReserveGroup(sc, "zsu", g.group.id);
  assert.equal(released.ok, true, released.reasonRu);
  const restored = released.network.carriers.find((x) => x.id === c.id);
  assert.equal(restored.detached, false);
  assert.equal(restored.servedCompanyId, undefined);
  assert.equal(restored.companyId, "mr2");
  assert.equal(released.network.detached.includes(c.id), false);
  assert.ok(released.network.routes.every((r) => !r.carrierIds.includes(c.id)));
  assert.equal(unit.reserved, false);
  assert.equal(unit.reserveAssignment, undefined);
  assert.equal(unit.parentNodeId, parent);
  assert.equal(unit.armourGroupCombatUnavailable, undefined);
  assert.equal(unit.vehicleFireAssetLost, false);
  assert.equal(detachVehicle(sc, "zsu", c.id, "evac").ok, true);
  assert.equal(addLogisticsRoute(sc, "zsu", { from: collect.id, to: post.id, cargo: "wounded", carrierIds: [c.id] }).ok, false);
});

test("уничтоженный перевозчик снимается с маршрута, плечо сорвано, груз потерян", () => {
  const sc = build();
  const net = getLogisticsNetwork(sc, "zsu");
  const own = net.carriers.find((c) => c.kind === "company_vehicle" && c.companyId === "mr1");
  detachVehicle(sc, "zsu", own.id, "supply");
  const supply = net.nodes.find((n) => n.kind === "company_supply_point" && n.companyId === "mr1");
  const platoon = net.nodes.find((n) => n.kind === "platoon_position" && n.companyId === "mr1");
  const added = addLogisticsRoute(sc, "zsu", { from: supply.id, to: platoon.id, cargo: "ammo", carrierIds: [own.id] });
  assert.equal(added.ok, true, added.reasonRu);
  const u = sc.units.find((x) => x.id === own.unitId);
  u.damageState = { hullHp: 0 };
  const synced = syncLogisticsCarrierLosses(sc, "zsu");
  assert.equal(synced.ok, true, synced.reasonRu);
  const carrier = synced.network.carriers.find((c) => c.id === own.id);
  const route = synced.network.routes.find((r) => r.id === added.network.routes[0].id);
  assert.equal(carrier.vehicleState, "destroyed");
  assert.equal(carrier.cargoLost, true);
  assert.equal(route.status, "сорван");
  assert.equal(route.cargoLost, true);
  assert.equal(route.carrierIds.includes(own.id), false);
  const hidden = getLogisticsNetwork(sc, "zsu", { viewerSide: "rf" });
  assert.equal(hidden.hidden, true);
  assert.equal(hidden.routes.length, 0);
  assert.equal(JSON.stringify(getLogisticsView(sc, "rf")).includes("сорван"), false);
});

test("обездвиженный перевозчик сохраняет груз, доступный для перегрузки", () => {
  const sc = build();
  const net = getLogisticsNetwork(sc, "zsu");
  const own = net.carriers.filter((c) => c.kind === "company_vehicle" && c.companyId === "mr1");
  assert.ok(own.length >= 2);
  detachVehicle(sc, "zsu", own[0].id, "supply");
  const supply = net.nodes.find((n) => n.kind === "company_supply_point" && n.companyId === "mr1");
  const platoon = net.nodes.find((n) => n.kind === "platoon_position" && n.companyId === "mr1");
  const added = addLogisticsRoute(sc, "zsu", { from: supply.id, to: platoon.id, cargo: "food", carrierIds: [own[0].id] });
  assert.equal(added.ok, true, added.reasonRu);
  const u = sc.units.find((x) => x.id === own[0].unitId);
  u.stage = "immobilized";
  const synced = syncLogisticsCarrierLosses(sc, "zsu");
  const carrier = synced.network.carriers.find((c) => c.id === own[0].id);
  assert.equal(carrier.vehicleState, "immobilized");
  assert.equal(carrier.cargoAvailableForPickup, true);
  assert.equal(carrier.cargo.kind, "food");
  assert.notEqual(carrier.cargo.lost, true);
  const route = synced.network.routes[0];
  assert.notEqual(route.status, "сорван");
  const receiver = sc.units.find((x) => x.id === own[1].unitId);
  receiver.position = { lat: u.position.lat, lon: u.position.lon };
  const picked = pickupImmobilizedCargo(sc, "zsu", own[0].id, own[1].id);
  assert.equal(picked.ok, true, picked.reasonRu);
  const after = picked.network.carriers.find((c) => c.id === own[1].id);
  assert.equal(after.cargo.kind, "food");
  assert.equal(picked.network.carriers.find((c) => c.id === own[0].id).cargoAvailableForPickup, false);
});

test("перевозчик с погибшим экипажем не считается действующим", () => {
  const sc = build();
  const net = getLogisticsNetwork(sc, "zsu");
  const truck = net.carriers.find((c) => c.kind === "battalion_truck");
  const u = sc.units.find((x) => x.id === truck.unitId);
  u.soldiers = [
    { id: "t1", billetId: "driver_mechanic", alive: false },
    { id: "t2", billetId: "btr_driver", dead: true },
  ];
  const synced = syncLogisticsCarrierLosses(sc, "zsu");
  const carrier = synced.network.carriers.find((c) => c.id === truck.id);
  assert.equal(carrier.vehicleState, "crew_lost");
  assert.equal(carrier.operational, false);
});

test("начало боя создаёт сеть снабжения обеих сторон с санитарными машинами на эвакуации", () => {
  const start = () => {
    const sc = build();
    const st = { units: JSON.parse(JSON.stringify(sc.units)), turn: 1 };
    applySandboxScenarioToState(st, sc);
    return { sc, st };
  };
  const { sc, st } = start();
  for (const side of ["zsu", "rf"]) {
    const net = st.logisticsBySide?.[side];
    assert.ok(net, side);
    assert.equal(net.phase, "battle");
    assert.deepEqual(st.sandboxSetup.logisticsBySide[side], net);
    assert.deepEqual(net.nodes, getLogisticsNetwork(sc, side).nodes);
    const medical = net.carriers.filter((c) => c.kind === "battalion_medical");
    assert.ok(medical.length > 0);
    // requirement change 2027-01-01: no automatic logistics for player per user
    for (const c of medical) {
      if (st.controllers[side] === "ai") {
        assert.equal(c.detached, true);
        assert.equal(c.detachRole, "evac");
        assert.equal(net.detached.includes(c.id), true);
      } else {
        assert.equal(c.detached, false);
        assert.equal(c.detachRole, null);
        assert.equal((net.detached || []).includes(c.id), false);
      }
    }
    const posts = net.nodes.filter((n) => n.kind === "company_medical_post");
    for (const post of posts) {
      if (st.controllers[side] === "ai") assert.ok(net.routes.some((r) => r.from === post.id && r.to === side + "_bn_medical" && r.cargo === "wounded"));
      else assert.equal(net.routes.some((r) => r.from === post.id && r.to === side + "_bn_medical" && r.cargo === "wounded"), false);
    }
    const company = net.carriers.filter((c) => c.kind === "company_vehicle");
    assert.ok(company.length > 0);
    assert.ok(company.every((c) => c.detached === false && c.detachRole === null));
    assert.ok(st.units.filter((u) => u.side === side && company.some((c) => c.unitId === u.id)).every((u) => !u.vehicleFireAssetLost));
    assert.equal(net.warningRu, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(net, "location"), false);
  }
  assert.deepEqual(start().st.logisticsBySide, st.logisticsBySide);

  for (const [side, other] of [["zsu", "rf"], ["rf", "zsu"]]) {
    const hidden = getLogisticsNetwork(st, side, { viewerSide: other });
    assert.equal(hidden.hidden, true);
    assert.deepEqual([hidden.nodes, hidden.routes, hidden.carriers, hidden.detached, hidden.reserves], [[], [], [], [], []]);
    const view = getLogisticsView(st, other);
    assert.equal(view.side, other);
    assert.equal(JSON.stringify(view).includes('"side":"' + side + '"'), false);
  }

  const medId = st.logisticsBySide.rf.carriers.find((c) => c.kind === "battalion_medical").id;
  const returned = returnVehicle(st, "rf", medId);
  assert.equal(returned.ok, true, returned.reasonRu);
  assert.equal(getLogisticsNetwork(st, "rf").carriers.find((c) => c.id === medId).detached, false);
});

test("при отсутствии санитарного транспорта батальона добавляется предупреждение без выделения машин рот", () => {
  const sc = build("zsu_mb_bmp_2020");
  const st = { units: JSON.parse(JSON.stringify(sc.units)), turn: 1 };
  applySandboxScenarioToState(st, sc);
  for (const side of ["zsu", "rf"]) {
    const net = st.logisticsBySide[side];
    assert.equal(net.carriers.some((c) => c.kind === "battalion_medical"), false);
    assert.equal(typeof net.warningRu, "string");
    assert.ok(net.warningRu.length > 0);
    assert.ok(net.carriers.every((c) => c.detached === false));
    assert.equal(net.routes.length, 0);
    const other = side === "zsu" ? "rf" : "zsu";
    assert.equal(JSON.stringify(getLogisticsNetwork(st, side, { viewerSide: other })).includes(net.warningRu), false);
  }
});

test("начало боя сохраняет сеть, настроенную при развёртывании, а настройка автовыделения машин роты по умолчанию равна нулю", () => {
  const data = JSON.parse(fs.readFileSync(path.join(ROOT, "data/sandbox_logistics.json"), "utf8"));
  assert.equal(data.autoDetachCompanyVehiclesPerCompany, 0);
  assert.equal(data.autoDetachCompanyVehiclesTag, "допущение");
  const sc = build();
  const net = getLogisticsNetwork(sc, "zsu", { phase: "deployment" });
  const own = net.carriers.find((c) => c.kind === "company_vehicle" && c.companyId === "mr1");
  assert.equal(detachVehicle(sc, "zsu", own.id, "supply").ok, true);
  const from = net.nodes.find((n) => n.kind === "company_supply_point" && n.companyId === "mr1");
  const to = net.nodes.find((n) => n.kind === "platoon_position" && n.companyId === "mr1");
  const added = addLogisticsRoute(sc, "zsu", { from: from.id, to: to.id, cargo: "ammo", carrierIds: [own.id] });
  assert.equal(added.ok, true, added.reasonRu);
  const st = { units: JSON.parse(JSON.stringify(sc.units)), turn: 1 };
  applySandboxScenarioToState(st, sc);
  assert.ok(st.logisticsBySide.zsu.routes.some((r) => r.from === from.id && r.to === to.id && r.carrierIds.includes(own.id)));
  assert.equal(st.logisticsBySide.zsu.carriers.filter((c) => c.kind === "company_vehicle" && c.detached).length, 1);
  assert.equal(st.units.find((u) => u.id === own.unitId).vehicleFireAssetLost, true);
  assert.equal(st.logisticsBySide.rf.carriers.some((c) => c.kind === "company_vehicle" && c.detached), false);
});

console.log("sandbox_logistics_network: " + passed + " passed, " + failed + " failed");
if (failed) process.exit(1);
