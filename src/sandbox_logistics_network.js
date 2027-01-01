// src/sandbox_logistics_network.js — сеть снабжения и эвакуации Полигона и группы резерва.
// Чистые данные и проверка. Движение перевозчиков по ходам здесь не считается.
// Вместимость, время погрузки и порог заявки читаются из logistics_economy.js и casevac_shuttle.js.

import LOGISTICS_DATA from "../data/sandbox_logistics.json" with { type: "json" };
import STRUCTURES_DATA from "../data/sandbox_structures.json" with { type: "json" };
import { CARRIER_TYPES, DEFAULT_REORDER_THRESHOLD } from "./logistics_economy.js";
import { CASEVAC_SHUTTLE_DEFAULTS } from "./casevac_shuttle.js";
import { classifyVehicleState, transferCargoFromImmobilized } from "./vehicle_recovery.js";
import { deploymentFrame, deploymentLatLon, toLocal } from "./sandbox_deployment.js";
import { isPlayerControlledSide } from "./logistics_task_queue.js";

const SIDES = ["zsu", "rf"];
const CARGO = LOGISTICS_DATA.cargo;
const MODES = LOGISTICS_DATA.modes;
const DETACH_ROLES = LOGISTICS_DATA.detachRoles;
const RESERVE_KINDS = LOGISTICS_DATA.reserveKinds;

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function otherSide(side) {
  return side === "zsu" ? "rf" : "zsu";
}

function fail(reasonRu, network = null) {
  return { ok: false, reasonRu, network };
}

function ok(reasonRu, network, extra = {}) {
  return { ok: true, reasonRu, network, ...extra };
}

function isState(obj) {
  return Boolean(obj && typeof obj === "object" && obj.sandboxSetup && !obj.setup);
}

function setupOf(obj) {
  if (!obj || typeof obj !== "object") return null;
  return obj.setup || obj.sandboxSetup || null;
}

function unitsOf(obj) {
  if (Array.isArray(obj?.units)) return obj.units;
  if (Array.isArray(obj?.scenario?.units)) return obj.scenario.units;
  return [];
}

function storeOf(obj) {
  if (obj.logisticsBySide && typeof obj.logisticsBySide === "object") return obj.logisticsBySide;
  const setup = setupOf(obj);
  if (setup?.logisticsBySide && typeof setup.logisticsBySide === "object") return setup.logisticsBySide;
  return null;
}

function writeStore(obj, side, network) {
  if (!obj.logisticsBySide || typeof obj.logisticsBySide !== "object") obj.logisticsBySide = {};
  obj.logisticsBySide[side] = network;
  const setup = setupOf(obj);
  if (setup) {
    if (!setup.logisticsBySide || typeof setup.logisticsBySide !== "object") setup.logisticsBySide = {};
    setup.logisticsBySide[side] = clone(network);
  }
}

function phaseOf(obj, opts = {}) {
  if (opts.phase === "deployment" || opts.phase === "battle") return opts.phase;
  if (isState(obj) || obj?.turn !== undefined) return "battle";
  return "deployment";
}

function structureOf(obj, side) {
  const setup = setupOf(obj);
  const id = setup?.sides?.[side]?.structureId;
  const custom = setup?.customStructures || [];
  const listed = Array.isArray(obj.structures) ? obj.structures : [];
  return listed.find((s) => s.id === id)
    || custom.find((s) => s.id === id)
    || STRUCTURES_DATA.structures.find((s) => s.id === id)
    || null;
}

function walk(node, parent, fn) {
  if (!node) return;
  fn(node, parent);
  for (const c of node.children || []) walk(c, node, fn);
}

function structureIndex(structure) {
  const nodeOf = new Map();
  const parentOf = new Map();
  if (!structure?.root) return { nodeOf, parentOf };
  walk(structure.root, null, (n, p) => {
    nodeOf.set(n.id, n);
    if (p) parentOf.set(n.id, p.id);
  });
  return { nodeOf, parentOf };
}

function frameScenario(obj) {
  const setup = setupOf(obj);
  const location = obj.location || obj.scenario?.location || null;
  if (!setup?.sides || !location) return null;
  return {
    setup,
    location,
    contactAxis: obj.contactAxis || location.contactAxis,
  };
}

function localOf(obj, side, pos) {
  const sc = frameScenario(obj);
  if (!sc || !pos) return null;
  try {
    return toLocal(deploymentFrame(sc, side), pos);
  } catch {
    return null;
  }
}

function pointAt(obj, side, acrossM, depthM, fallback) {
  const sc = frameScenario(obj);
  if (sc) {
    try {
      const p = deploymentLatLon(sc, side, acrossM, depthM);
      return { lat: p.lat, lon: p.lon, ...(p.mgrs ? { mgrs: p.mgrs } : {}) };
    } catch {
      /* fallback below */
    }
  }
  return fallback ? { lat: fallback.lat, lon: fallback.lon } : null;
}

function centroid(units) {
  const pts = units.filter((u) => u.position);
  if (!pts.length) return null;
  return {
    lat: pts.reduce((s, u) => s + u.position.lat, 0) / pts.length,
    lon: pts.reduce((s, u) => s + u.position.lon, 0) / pts.length,
  };
}

function rearVector(obj, side, fromUnits, rearUnits) {
  const a = centroid(fromUnits);
  const b = centroid(rearUnits);
  if (!a || !b) return null;
  const dLat = b.lat - a.lat;
  const dLon = b.lon - a.lon;
  const mLat = 111320;
  const mLon = 111320 * Math.cos((a.lat * Math.PI) / 180);
  const len = Math.hypot(dLat * mLat, dLon * mLon);
  if (len < 1) return null;
  return { dLat: dLat / len, dLon: dLon / len, mLat, mLon };
}

function offsetBehind(obj, side, anchorUnits, behindM, rearUnits, lateralM = 0) {
  const locals = anchorUnits.map((u) => ({ u, l: localOf(obj, side, u.position) })).filter((x) => x.l);
  if (locals.length) {
    const across = locals.reduce((s, x) => s + x.l.acrossM, 0) / locals.length + lateralM;
    const rearDepth = Math.max(...locals.map((x) => x.l.depthM));
    const p = pointAt(obj, side, across, rearDepth + behindM, null);
    if (p) return p;
  }
  const c = centroid(anchorUnits);
  if (!c) return null;
  const v = rearVector(obj, side, anchorUnits, rearUnits);
  if (!v) return { lat: c.lat, lon: c.lon };
  return {
    lat: c.lat + (v.dLat * behindM) / v.mLat,
    lon: c.lon + (v.dLon * behindM) / v.mLon,
  };
}

function companyKey(unit, meta, index, unitsById = null, metaByUnit = null) {
  if (meta?.companyId) return meta.companyId;
  if (unit?.parentId && unitsById) {
    let cur = unitsById.get(unit.parentId);
    const seen = new Set([unit.id]);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      const parentMeta = metaByUnit?.[cur.id] || null;
      const found = companyKey(cur, parentMeta, index, null, null);
      if (found) return found;
      if (cur.echelon === "company") return cur.structureNodeId || cur.id;
      cur = cur.parentId ? unitsById.get(cur.parentId) : null;
    }
  }
  const parent = unit?.parentNodeId;
  if (!parent) return unit?.echelon === "company" ? (unit.structureNodeId || unit.id) : null;
  const parentNode = index.nodeOf.get(parent);
  if (parentNode?.echelon === "company") return parent;
  const grand = index.parentOf.get(parent);
  const grandNode = grand ? index.nodeOf.get(grand) : null;
  if (grandNode?.echelon === "company") return grand;
  if (unit.echelon === "company") return unit.structureNodeId;
  return null;
}

function platoonKey(unit, meta, index) {
  if (meta?.platoonId) return meta.platoonId;
  if (unit.echelon === "platoon") return unit.structureNodeId;
  const parent = unit.parentNodeId ? index.nodeOf.get(unit.parentNodeId) : null;
  if (parent?.echelon === "platoon") return parent.id;
  return null;
}

function vehicleCount(unit) {
  if (unit.vehicle && Number(unit.vehicle.count) > 0) return Number(unit.vehicle.count);
  if (Array.isArray(unit.vehicles) && unit.vehicles.length) return unit.vehicles.filter(Boolean).length;
  return (unit.equipment || []).reduce((s, e) => s + (Number(e.current) || 0), 0);
}

function vehicleCategory(unit) {
  return unit.vehicle?.category || unit.equipment?.[0]?.category || null;
}

function isCompanyCombatVehicle(unit) {
  const cat = vehicleCategory(unit);
  return LOGISTICS_DATA.companyVehicleCategories.includes(cat) && vehicleCount(unit) > 0;
}

function carrierParams(unit, kind) {
  if (kind === "company") {
    const t = CARRIER_TYPES.btr_80;
    return {
      capacityKg: t.maxCargoKg,
      loadMin: t.loadMin,
      unloadMin: t.unloadMin,
      litterCapacity: CASEVAC_SHUTTLE_DEFAULTS.litterCapacity,
      ambulatoryCapacity: CASEVAC_SHUTTLE_DEFAULTS.ambulatoryCapacity,
      source: "logistics_economy.CARRIER_TYPES.btr_80; casevac_shuttle.CASEVAC_SHUTTLE_DEFAULTS",
    };
  }
  const t = CARRIER_TYPES.ural_4320;
  return {
    capacityKg: t.maxCargoKg,
    loadMin: t.loadMin,
    unloadMin: t.unloadMin,
    litterCapacity: CASEVAC_SHUTTLE_DEFAULTS.litterCapacity,
    ambulatoryCapacity: CASEVAC_SHUTTLE_DEFAULTS.ambulatoryCapacity,
    source: "logistics_economy.CARRIER_TYPES.ural_4320; casevac_shuttle.CASEVAC_SHUTTLE_DEFAULTS",
  };
}


function companyVehicleSymbol(unit) {
  const cat = vehicleCategory(unit);
  const profile = unit.vehicle?.profileId || unit.vehicleProfileId || null;
  if (cat === "ifv") return { kind: "equipment", equipmentClass: "ifv", profileId: profile || "bmp2" };
  if (cat === "tank") return { kind: "equipment", equipmentClass: "mbt", profileId: profile || "t72b" };
  return { kind: "equipment", equipmentClass: "apc", profileId: profile || "btr80" };
}

function symbolSpecOf(sym, side) {
  const affiliation = side === "rf" ? "hostile" : "friendly";
  if (!sym || sym.status === "missing_in_renderer") {
    return { affiliation, status: "missing_in_renderer", orderDesignationUk: sym?.orderDesignationUk ?? null, orderSection: sym?.orderSection ?? null };
  }
  return { affiliation, icon: sym.icon, echelon: sym.echelon };
}

function node(id, kind, side, position, extra = {}) {
  const spec = LOGISTICS_DATA.nodeKinds[kind];
  return {
    id,
    kind,
    side,
    labelRu: spec.labelRu,
    labelUk: spec.labelUk,
    level: spec.level,
    placementClass: spec.placementClass,
    position,
    symbol: clone(LOGISTICS_DATA.symbols.nodes[kind]),
    symbolSpec: symbolSpecOf(LOGISTICS_DATA.symbols.nodes[kind], side),
    ...extra,
  };
}

function generateNetwork(obj, side, phase) {
  const structure = structureOf(obj, side);
  const index = structureIndex(structure);
  const metaByUnit = obj.deployment?.sides?.[side]?.echelonByUnit || {};
  const units = unitsOf(obj).filter((u) => u.side === side && u.position);
  const rearUnits = units.filter((u) => ["medical", "logistics", "maintenance", "depot", "transport", "repair_base"].includes(u.structureRole));
  const nodes = [];

  const byRole = (roles) => units.filter((u) => roles.includes(u.structureRole));
  const depots = byRole(["depot"]);
  const transports = byRole(["transport"]);
  const vmz = byRole(["logistics"]).filter((u) => !["depot", "transport"].includes(u.structureRole));
  const med = byRole(["medical"]);

  const fieldHost = depots[0] || transports[0] || vmz[0] || rearUnits[0] || null;
  if (fieldHost) {
    nodes.push(node(side + "_field_trains", "field_trains", side, clone(fieldHost.position), { hostUnitId: fieldHost.id }));
  }
  const combatHost = vmz.find((u) => u.structureRole === "logistics") || vmz[0] || fieldHost;
  if (combatHost) {
    const base = localOf(obj, side, combatHost.position);
    const spacing = LOGISTICS_DATA.placement.battalionPointSpacingM;
    const place = (shift) => {
      if (base) {
        const p = pointAt(obj, side, base.acrossM + shift, base.depthM, combatHost.position);
        if (p) return p;
      }
      return clone(combatHost.position);
    };
    nodes.push(node(side + "_bn_ammo", "battalion_ammo_point", side, place(0), { hostUnitId: combatHost.id }));
    nodes.push(node(side + "_bn_refuel", "refuel_point", side, place(spacing), { hostUnitId: combatHost.id }));
    nodes.push(node(side + "_bn_food", "food_point", side, place(-spacing), { hostUnitId: combatHost.id }));
  }
  if (med[0]) {
    nodes.push(node(side + "_bn_medical", "battalion_medical", side, clone(med[0].position), { hostUnitId: med[0].id }));
  }

  const companies = new Map();
  const unitsById = new Map(units.map((u) => [u.id, u]));
  for (const u of units) {
    const meta = metaByUnit[u.id];
    if (meta && meta.level === "support") continue;
    const co = companyKey(u, meta, index, unitsById, metaByUnit);
    if (!co) continue;
    if (!companies.has(co)) companies.set(co, []);
    companies.get(co).push(u);
  }

  const behindCo = LOGISTICS_DATA.placement.companyBehindOwnCompanyM;
  const latOff = LOGISTICS_DATA.placement.companyLateralOffsetM;
  const behindPl = LOGISTICS_DATA.placement.platoonCollectionBehindPlatoonM;

  for (const [co, members] of [...companies.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])))) {
    const supplyPos = offsetBehind(obj, side, members, behindCo, rearUnits, -latOff);
    const medPos = offsetBehind(obj, side, members, behindCo, rearUnits, latOff);
    nodes.push(node(side + "_co_supply_" + co, "company_supply_point", side, supplyPos, {
      companyId: co,
      anchorUnitIds: members.map((u) => u.id),
    }));
    nodes.push(node(side + "_co_medpost_" + co, "company_medical_post", side, medPos, {
      companyId: co,
      mannedBy: "company_combat_medic",
      anchorUnitIds: members.map((u) => u.id),
    }));

    const platoons = new Map();
    for (const u of members) {
      const meta = metaByUnit[u.id];
      const pl = platoonKey(u, meta, index);
      if (!pl) continue;
      if (!platoons.has(pl)) platoons.set(pl, []);
      platoons.get(pl).push(u);
    }
    for (const [pl, pus] of [...platoons.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])))) {
      const c = centroid(pus);
      nodes.push(node(side + "_pl_pos_" + pl, "platoon_position", side, c, {
        companyId: co,
        platoonId: pl,
        anchorUnitIds: pus.map((u) => u.id),
      }));
      nodes.push(node(side + "_pl_collect_" + pl, "platoon_collection", side, offsetBehind(obj, side, pus, behindPl, rearUnits, 0), {
        companyId: co,
        platoonId: pl,
        anchorUnitIds: pus.map((u) => u.id),
      }));
    }
  }

  const carriers = [];
  for (const u of units) {
    const n = vehicleCount(u);
    if (n <= 0) continue;
    const meta = metaByUnit[u.id];
    const co = companyKey(u, meta, index, unitsById, metaByUnit);
    const battalionTruck = LOGISTICS_DATA.battalionTruckRoles.includes(u.structureRole) && vehicleCategory(u) === "truck";
    if (battalionTruck) {
      for (let i = 0; i < n; i++) {
        carriers.push({
          id: u.id + "#" + i,
          unitId: u.id,
          index: i,
          side,
          level: "battalion",
          companyId: null,
          kind: "battalion_truck",
          symbol: clone(LOGISTICS_DATA.symbols.carriers.battalion_truck),
          detached: false,
          detachRole: null,
          ...carrierParams(u, "battalion"),
        });
      }
    } else if (u.structureRole === "medical" && vehicleCount(u) > 0) {
      for (let i = 0; i < n; i++) {
        carriers.push({
          id: u.id + "#" + i,
          unitId: u.id,
          index: i,
          side,
          level: "battalion",
          companyId: null,
          kind: "battalion_medical",
          symbol: clone(LOGISTICS_DATA.symbols.carriers.battalion_medical),
          detached: false,
          detachRole: null,
          ...carrierParams(u, "company"),
        });
      }
    } else if (co && isCompanyCombatVehicle(u) && (!meta || meta.level !== "support")) {
      for (let i = 0; i < n; i++) {
        carriers.push({
          id: u.id + "#" + i,
          unitId: u.id,
          index: i,
          side,
          level: "company",
          companyId: co,
          kind: "company_vehicle",
          symbol: companyVehicleSymbol(u),
          detached: false,
          detachRole: null,
          ...carrierParams(u, "company"),
        });
      }
    }
  }

  return {
    schema: "frago-sandbox-logistics-network-v1",
    side,
    phase,
    nodes,
    routes: [],
    carriers,
    detached: [],
    reserves: [],
    warnings: [],
    defaults: {
      reorderThreshold: DEFAULT_REORDER_THRESHOLD,
      reorderThresholdSource: "logistics_economy.DEFAULT_REORDER_THRESHOLD",
    },
  };
}

function syncDetachmentCarriers(obj, side, network) {
  const units = unitsOf(obj).filter((u) => u.side === side && u.parentId);
  if (!units.length) return;
  const structure = structureOf(obj, side);
  const index = structureIndex(structure);
  const all = unitsOf(obj).filter((u) => u.side === side);
  const unitsById = new Map(all.map((u) => [u.id, u]));
  const metaByUnit = obj.deployment?.sides?.[side]?.echelonByUnit || {};
  const known = new Set(network.carriers.map((c) => c.unitId));
  for (const u of units) {
    if (known.has(u.id)) continue;
    const n = vehicleCount(u);
    if (n <= 0 || !isCompanyCombatVehicle(u)) continue;
    const parent = unitsById.get(u.parentId);
    const meta = metaByUnit[u.id] || metaByUnit[u.parentId] || (parent ? metaByUnit[parent.id] : null);
    const co = companyKey(u, metaByUnit[u.id] || null, index, unitsById, metaByUnit) || companyKey(parent || u, meta, index, unitsById, metaByUnit);
    if (!co) continue;
    for (let i = 0; i < n; i++) {
      network.carriers.push({
        id: u.id + "#" + i,
        unitId: u.id,
        index: i,
        side,
        level: "company",
        companyId: co,
        kind: "company_vehicle",
        parentId: u.parentId,
        symbol: companyVehicleSymbol(u),
        detached: false,
        detachRole: null,
        ...carrierParams(u, "company"),
      });
    }
    known.add(u.id);
  }
}

function ensure(obj, side, opts = {}) {
  if (!obj || typeof obj !== "object") throw new TypeError("Ожидается сценарий или состояние.");
  if (!SIDES.includes(side)) throw new RangeError("Неизвестная сторона: " + side);
  const stored = storeOf(obj)?.[side];
  const phase = phaseOf(obj, opts);
  if (stored) {
    stored.phase = phase;
    syncDetachmentCarriers(obj, side, stored);
    syncCarrierLosses(obj, side, stored);
    return stored;
  }
  const network = generateNetwork(obj, side, phase);
  syncCarrierLosses(obj, side, network);
  writeStore(obj, side, network);
  return network;
}

function visible(obj, side, opts, network) {
  if (opts.viewerSide && opts.viewerSide !== side) {
    return { schema: network.schema, side, hidden: true, nodes: [], routes: [], carriers: [], detached: [], reserves: [], warnings: [] };
  }
  return clone(network);
}

export function getLogisticsNetwork(obj, side, opts = {}) {
  const network = ensure(obj, side, opts);
  return visible(obj, side, opts, network);
}

function nodeById(network, id) {
  return network.nodes.find((n) => n.id === id) || null;
}

function carrierById(network, id) {
  return network.carriers.find((c) => c.id === id || c.unitId === id) || null;
}

function resolveCarrier(network, id) {
  const exact = network.carriers.find((c) => c.id === id);
  if (exact) return exact;
  return network.carriers.find((c) => c.unitId === id) || null;
}

function legCompany(a, b) {
  const companyKinds = new Set(["company_supply_point", "company_medical_post", "platoon_collection", "platoon_position"]);
  const battalionKinds = new Set(["field_trains", "battalion_ammo_point", "refuel_point", "food_point", "battalion_medical"]);
  const aCo = companyKinds.has(a.kind);
  const bCo = companyKinds.has(b.kind);
  const aBn = battalionKinds.has(a.kind);
  const bBn = battalionKinds.has(b.kind);
  if (aCo && bCo) {
    const companyId = a.companyId || b.companyId;
    if (a.companyId && b.companyId && a.companyId !== b.companyId) return { level: "invalid", reasonRu: "Маршрут между разными ротами на уровне роты не допускается." };
    return { level: "company", companyId };
  }
  if ((aCo && bBn) || (bCo && aBn)) {
    const companyNode = aCo ? a : b;
    const bnNode = aBn ? a : b;
    if (bnNode.kind === "battalion_medical" && companyNode.kind === "company_medical_post") {
      return { level: "medical_optional", companyId: companyNode.companyId };
    }
    return { level: "battalion", companyId: companyNode.companyId };
  }
  if (aBn && bBn) return { level: "battalion", companyId: null };
  return { level: "invalid", reasonRu: "Неизвестная пара узлов маршрута." };
}

function companyLegRule() {
  return LOGISTICS_DATA.companyLegRule.ruleRu;
}

function battalionArmourOf(network, carrier) {
  if (!carrier || carrier.kind !== "company_vehicle") return null;
  return (network.reserves || []).find((g) =>
    LOGISTICS_DATA.reserveKinds[g.kind]?.servesAnyCompany === true && g.memberIds.includes(carrier.unitId)) || null;
}

function knownCompany(network, companyId) {
  return network.nodes.some((n) => n.companyId && n.companyId === companyId);
}

function syncArmourAvailability(obj, network, group, unitId) {
  const detached = network.carriers.filter((c) => c.unitId === unitId && c.detached);
  const others = (group.unavailableCarriers || []).filter((c) => c.unitId !== unitId);
  const all = [...others, ...detached.map((c) => ({
    carrierId: c.id,
    unitId: c.unitId,
    detachRole: c.detachRole,
    servedCompanyId: c.servedCompanyId ?? null,
  }))];
  if (all.length) group.unavailableCarriers = all;
  else delete group.unavailableCarriers;
  const u = findUnit(obj, unitId);
  if (u) {
    if (detached.length) u.armourGroupCombatUnavailable = true;
    else delete u.armourGroupCombatUnavailable;
  }
  markFireAsset(obj, unitId, detached.length);
  for (const part of group.vehicleCrewSplit || []) {
    if (part.unitId !== unitId) continue;
    if (detached.length) part.availableVehicleCount = Math.max(0, part.vehicleCount - detached.length);
    else delete part.availableVehicleCount;
  }
}

function bindRouteCarriers(network, spec) {
  const leg = legCompany(nodeById(network, spec.from), nodeById(network, spec.to));
  if (leg.level !== "company" && leg.level !== "medical_optional") return false;
  let used = false;
  for (const cid of spec.carrierIds || []) {
    const c = resolveCarrier(network, cid);
    const group = c ? battalionArmourOf(network, c) : null;
    if (!group) continue;
    used = true;
    if (!c.servedCompanyId) c.servedCompanyId = leg.companyId;
    c.armourGroupId = group.id;
    for (const e of group.unavailableCarriers || []) {
      if (e.carrierId === c.id) {
        e.servedCompanyId = c.servedCompanyId;
        e.detachRole = c.detachRole;
      }
    }
  }
  return used;
}

function clearBattalionArmourDetachment(obj, network, group, carrier) {
  carrier.detached = false;
  carrier.detachRole = null;
  delete carrier.servedCompanyId;
  delete carrier.armourGroupId;
  network.detached = network.detached.filter((id) => id !== carrier.id);
  const otherDetached = network.carriers.some((c) => c.unitId === carrier.unitId && c.detached);
  for (const r of network.routes) {
    r.carrierIds = r.carrierIds.filter((x) => x !== carrier.id && (otherDetached || x !== carrier.unitId));
  }
  syncArmourAvailability(obj, network, group, carrier.unitId);
}

function validateRoute(network, spec, existingId = null) {
  const from = nodeById(network, spec.from);
  const to = nodeById(network, spec.to);
  if (!from || !to) return "Узел маршрута не найден.";
  if (from.id === to.id) return "Начало и конец маршрута совпадают.";
  if (!CARGO.includes(spec.cargo)) return "Неизвестный груз маршрута.";
  if (spec.mode && !MODES.includes(spec.mode)) return "Неизвестный режим маршрута.";
  const leg = legCompany(from, to);
  if (leg.level === "invalid") return leg.reasonRu;
  const carrierIds = Array.isArray(spec.carrierIds) ? spec.carrierIds : [];
  if (!carrierIds.length) return "Маршруту нужен хотя бы один перевозчик.";
  for (const cid of carrierIds) {
    const c = resolveCarrier(network, cid);
    if (!c) return "Перевозчик " + cid + " не найден.";
    const bnArmour = (leg.level === "company" || leg.level === "medical_optional") ? battalionArmourOf(network, c) : null;
    if (bnArmour) {
      if (!c.detached) return "Машина бронегруппы батальона должна быть выделена для эвакуации или снабжения. " + companyLegRule();
      if (c.servedCompanyId && c.servedCompanyId !== leg.companyId) {
        return "Машина бронегруппы батальона уже выделена другой роте (" + c.servedCompanyId + "). Сначала верните её в бронегруппу. " + companyLegRule();
      }
      continue;
    }
    if (leg.level === "company") {
      if (c.kind !== "company_vehicle") return "Плечо роты обслуживают только машины этой роты. " + companyLegRule();
      if (c.companyId !== leg.companyId) return "Машина другой роты не может обслуживать плечо этой роты. " + companyLegRule();
      if (!c.detached) return "Машина роты должна быть выделена для эвакуации или снабжения.";
    } else if (leg.level === "battalion") {
      if (c.kind !== "battalion_truck") return "Плечо батальон ↔ пункт снабжения роты обслуживают машины обеспечения батальона.";
    } else if (leg.level === "medical_optional") {
      const companyOk = c.kind === "company_vehicle" && c.companyId === leg.companyId && c.detached;
      const medicalOk = c.kind === "battalion_medical";
      if (c.kind === "company_vehicle" && c.companyId !== leg.companyId) return "Машина другой роты не может обслуживать плечо этой роты. " + companyLegRule();
      if (!companyOk && !medicalOk) return "Плечо медицинский пост роты ↔ медицинский пункт батальона: выделенная машина этой роты или санитарный транспорт батальона.";
    }
  }
  if (existingId && network.routes.some((r) => r.id === existingId) === false && existingId) {
    /* checked by caller */
  }
  return null;
}

function normalizeRoute(network, spec, id) {
  const threshold = spec.thresholdFraction === undefined || spec.thresholdFraction === null
    ? DEFAULT_REORDER_THRESHOLD
    : Number(spec.thresholdFraction);
  return {
    id,
    from: spec.from,
    to: spec.to,
    cargo: spec.cargo,
    carrierIds: [...(spec.carrierIds || [])],
    priority: Number.isFinite(spec.priority) ? spec.priority : 0,
    thresholdFraction: threshold,
    mode: spec.mode || "on_request",
  };
}

function nextRouteId(network) {
  let n = network.routes.length + 1;
  let id = "route_" + n;
  const ids = new Set(network.routes.map((r) => r.id));
  while (ids.has(id)) id = "route_" + (++n);
  return id;
}

export function addLogisticsRoute(obj, side, spec = {}, opts = {}) {
  const network = ensure(obj, side, opts);
  if (opts.viewerSide && opts.viewerSide !== side) return fail("Сеть другой стороны недоступна.", visible(obj, side, opts, network));
  const reason = validateRoute(network, spec);
  if (reason) return fail(reason, clone(network));
  const id = spec.id ? String(spec.id) : nextRouteId(network);
  if (network.routes.some((r) => r.id === id)) return fail("Маршрут с таким id уже есть.", clone(network));
  const created = normalizeRoute(network, spec, id);
  created.status = "действует";
  network.routes.push(created);
  for (const cid of created.carrierIds) {
    const c = resolveCarrier(network, cid);
    if (c && !c.cargo) c.cargo = { kind: created.cargo, routeId: created.id, lost: false, availableForPickup: false };
  }
  const armourException = bindRouteCarriers(network, spec);
  writeStore(obj, side, network);
  if (armourException) return ok("Маршрут добавлен. " + companyLegRule(), clone(network));
  return ok("Маршрут добавлен.", clone(network));
}

export function updateLogisticsRoute(obj, side, routeId, patch = {}, opts = {}) {
  const network = ensure(obj, side, opts);
  if (opts.viewerSide && opts.viewerSide !== side) return fail("Сеть другой стороны недоступна.", visible(obj, side, opts, network));
  const route = network.routes.find((r) => r.id === routeId);
  if (!route) return fail("Маршрут не найден.", clone(network));
  const next = { ...route, ...patch, id: route.id };
  const reason = validateRoute(network, next, routeId);
  if (reason) return fail(reason, clone(network));
  Object.assign(route, normalizeRoute(network, next, route.id));
  bindRouteCarriers(network, next);
  writeStore(obj, side, network);
  return ok("Маршрут обновлён.", clone(network));
}

export function removeLogisticsRoute(obj, side, routeId, opts = {}) {
  const network = ensure(obj, side, opts);
  if (opts.viewerSide && opts.viewerSide !== side) return fail("Сеть другой стороны недоступна.", visible(obj, side, opts, network));
  const before = network.routes.length;
  network.routes = network.routes.filter((r) => r.id !== routeId);
  if (network.routes.length === before) return fail("Маршрут не найден.", clone(network));
  writeStore(obj, side, network);
  return ok("Маршрут удалён.", clone(network));
}

function findUnit(obj, unitId) {
  return unitsOf(obj).find((u) => u.id === unitId) || null;
}

function markFireAsset(obj, unitId, detachedCount) {
  const u = findUnit(obj, unitId);
  if (!u) return;
  const total = vehicleCount(u);
  u.detachedVehicleCount = detachedCount;
  u.fireAssetVehicleCount = Math.max(0, total - detachedCount);
  u.vehicleFireAssetLost = detachedCount > 0;
}

function detachedCountOf(network, unitId) {
  return network.carriers.filter((c) => c.unitId === unitId && c.detached).length;
}

export function detachVehicle(obj, side, vehicleUnitId, role, opts = {}) {
  const network = ensure(obj, side, opts);
  if (opts.viewerSide && opts.viewerSide !== side) return fail("Сеть другой стороны недоступна.", visible(obj, side, opts, network));
  if (!DETACH_ROLES.includes(role)) return fail("Роль выделения: evac или supply.", clone(network));
  let carrier = network.carriers.find((c) => c.id === vehicleUnitId);
  if (!carrier) carrier = network.carriers.find((c) => c.unitId === vehicleUnitId && c.kind === "company_vehicle" && !c.detached);
  if (!carrier) carrier = network.carriers.find((c) => c.unitId === vehicleUnitId && c.kind === "company_vehicle");
  if (!carrier || carrier.kind !== "company_vehicle") return fail("Выделить можно только машину роты. " + companyLegRule(), clone(network));
  const group = battalionArmourOf(network, carrier);
  const requested = opts.servedCompanyId ?? null;
  if (requested !== null) {
    if (!knownCompany(network, requested)) return fail("Обслуживаемая рота не найдена: " + requested + ".", clone(network));
    if (!group && requested !== carrier.companyId) {
      return fail("Машина другой роты не может обслуживать плечо этой роты. " + companyLegRule(), clone(network));
    }
    if (carrier.detached && carrier.servedCompanyId && carrier.servedCompanyId !== requested) {
      return fail("Машина уже выделена роте " + carrier.servedCompanyId + ". Сначала верните её. " + companyLegRule(), clone(network));
    }
  }
  if (carrier.detached) {
    let changed = false;
    if (carrier.detachRole !== role && carrier.detachRole !== "both") {
      carrier.detachRole = "both";
      changed = true;
    }
    if (requested !== null && !carrier.servedCompanyId) {
      carrier.servedCompanyId = requested;
      changed = true;
    }
    if (group && changed) syncArmourAvailability(obj, network, group, carrier.unitId);
    writeStore(obj, side, network);
    return ok("Машина уже выделена и может использоваться и для эвакуации, и для снабжения." + (group ? " " + companyLegRule() : ""), clone(network));
  }
  carrier.detached = true;
  carrier.detachRole = role;
  if (group) {
    carrier.servedCompanyId = requested;
    carrier.armourGroupId = group.id;
  } else if (requested !== null) {
    carrier.servedCompanyId = requested;
  }
  if (!network.detached.includes(carrier.id)) network.detached.push(carrier.id);
  markFireAsset(obj, carrier.unitId, detachedCountOf(network, carrier.unitId));
  if (group) {
    syncArmourAvailability(obj, network, group, carrier.unitId);
    writeStore(obj, side, network);
    return ok("Машина бронегруппы батальона выделена и на время выделения недоступна для боевой задачи бронегруппы. " + companyLegRule(), clone(network));
  }
  writeStore(obj, side, network);
  return ok("Машина роты выделена. Её отделение теряет эту машину как огневое средство, пока она выделена.", clone(network));
}

export function returnVehicle(obj, side, vehicleUnitId, opts = {}) {
  const network = ensure(obj, side, opts);
  if (opts.viewerSide && opts.viewerSide !== side) return fail("Сеть другой стороны недоступна.", visible(obj, side, opts, network));
  let carrier = network.carriers.find((c) => c.id === vehicleUnitId && c.detached);
  if (!carrier) carrier = network.carriers.find((c) => c.unitId === vehicleUnitId && c.detached);
  if (!carrier) return fail("Выделенная машина не найдена.", clone(network));
  const group = battalionArmourOf(network, carrier);
  if (group) {
    clearBattalionArmourDetachment(obj, network, group, carrier);
    writeStore(obj, side, network);
    return ok("Машина возвращена в бронегруппу батальона и снова доступна для её боевой задачи.", clone(network));
  }
  carrier.detached = false;
  carrier.detachRole = null;
  delete carrier.servedCompanyId;
  network.detached = network.detached.filter((id) => id !== carrier.id);
  for (const r of network.routes) r.carrierIds = r.carrierIds.filter((id) => id !== carrier.id && id !== carrier.unitId);
  markFireAsset(obj, carrier.unitId, detachedCountOf(network, carrier.unitId));
  writeStore(obj, side, network);
  return ok("Машина возвращена в роту.", clone(network));
}

function platoonPersonnel(structure) {
  const index = structureIndex(structure);
  let best = null;
  for (const n of index.nodeOf.values()) {
    if (n.echelon !== "platoon") continue;
    if (!["mechanized", "armor"].includes(n.role)) continue;
    let sum = Number(n.personnel?.current) || 0;
    walk(n, null, (c, p) => {
      if (c !== n) sum += Number(c.personnel?.current) || 0;
    });
    if (sum > 0 && (best === null || sum < best)) best = sum;
  }
  return best || 30;
}

function memberPersonnel(obj, ids) {
  return ids.reduce((s, id) => s + (Number(findUnit(obj, id)?.personnelCount) || 0), 0);
}

function suggestArmourCommander(obj, side) {
  const meta = obj.deployment?.sides?.[side]?.echelonByUnit || {};
  const units = unitsOf(obj).filter((u) => u.side === side);
  const second = units.filter((u) => meta[u.id]?.companyEchelon === 2 && u.echelon === "squad");
  const platoonIds = [...new Set(second.map((u) => meta[u.id]?.platoonId).filter(Boolean))];
  if (!platoonIds.length) return null;
  return {
    platoonId: platoonIds[0],
    suggestionRu: "Командир бронегруппы — один из командиров взводов роты второго эшелона («Загальна тактика», с. 137). Это только предложение.",
    sourceRu: LOGISTICS_DATA.sourcesRu.armourCommander,
  };
}

export function createReserveGroup(obj, side, spec = {}, opts = {}) {
  const network = ensure(obj, side, opts);
  if (opts.viewerSide && opts.viewerSide !== side) return fail("Резерв другой стороны недоступен.", visible(obj, side, opts, network));
  const kind = spec.kind;
  if (!RESERVE_KINDS[kind]) return fail("Неизвестный вид группы.", clone(network));
  const memberIds = Array.isArray(spec.memberIds) ? spec.memberIds.map(String) : [];
  if (!memberIds.length) return fail("Группе нужны члены.", clone(network));
  const members = [];
  for (const id of memberIds) {
    const u = findUnit(obj, id);
    if (!u || u.side !== side) return fail("Член группы не найден на этой стороне: " + id, clone(network));
    if (u.reserveAssignment) return fail("Подразделение уже выделено в группу: " + id, clone(network));
    members.push(u);
  }
  const armour = RESERVE_KINDS[kind].vehiclesOnly;
  const split = [];
  if (armour) {
    for (const u of members) {
      const n = vehicleCount(u);
      if (n <= 0) return fail("В бронегруппу входят только машины с экипажами: " + u.id, clone(network));
      const cat = vehicleCategory(u);
      if (!["apc", "ifv", "tank"].includes(cat)) return fail("В бронегруппу входят только боевые машины: " + u.id, clone(network));
      split.push({
        unitId: u.id,
        vehicleCount: n,
        crewOnly: true,
        dismountsStay: true,
        dismountPersonnel: Number(u.personnelCount) || 0,
      });
    }
  }
  const warnings = [];
  if (kind === "zvrez_battalion") {
    const platoon = platoonPersonnel(structureOf(obj, side));
    const need = platoon + LOGISTICS_DATA.battalionZvrez.reinforcedExtraPersonnel;
    const have = memberPersonnel(obj, memberIds);
    if (have < need) {
      warnings.push("ЗВРез батальона меньше усиленного взвода (" + have + " чел., ориентир " + need + "). " + LOGISTICS_DATA.battalionZvrez.sourceRu + ". Это предупреждение, группа создана.");
    }
  }
  const id = spec.id ? String(spec.id) : "reserve_" + (network.reserves.length + 1);
  if (network.reserves.some((g) => g.id === id)) return fail("Группа с таким id уже есть.", clone(network));
  const origins = members.map((u) => {
    const meta = obj.deployment?.sides?.[side]?.echelonByUnit?.[u.id] || {};
    return {
      unitId: u.id,
      parentNodeId: u.parentNodeId ?? null,
      companyId: meta.companyId ?? null,
      platoonId: meta.platoonId ?? null,
      position: u.position ? { lat: u.position.lat, lon: u.position.lon } : null,
    };
  });
  const group = {
    id,
    kind,
    side,
    memberIds,
    memberOrigins: origins,
    symbol: clone(LOGISTICS_DATA.symbols.reserves[kind]),
    symbolSpec: symbolSpecOf(LOGISTICS_DATA.symbols.reserves[kind], side),
    assemblyArea: spec.assemblyArea ? clone(spec.assemblyArea) : null,
    rallyArea: spec.rallyArea ? clone(spec.rallyArea) : null,
    firingLines: Array.isArray(spec.firingLines) ? clone(spec.firingLines) : [],
    commanderId: spec.commanderId ?? null,
    suggestedCommander: armour ? suggestArmourCommander(obj, side) : null,
    vehicleCrewSplit: armour ? split : null,
    reserved: true,
    warnings,
  };
  network.reserves.push(group);
  network.warnings = [...(network.warnings || []), ...warnings];
  for (const u of members) {
    u.reserveAssignment = id;
    u.reserved = true;
    if (armour) {
      u.armourGroupVehiclesOnly = true;
      u.dismountsStay = true;
    }
  }
  if (LOGISTICS_DATA.reserveKinds[kind].servesAnyCompany === true) {
    for (const u of members) {
      if (isCompanyCombatVehicle(u) && !network.carriers.some((c) => c.unitId === u.id)) {
        for (let i = 0; i < vehicleCount(u); i++) {
          network.carriers.push({
            id: u.id + "#" + i,
            unitId: u.id,
            index: i,
            side,
            level: "battalion",
            companyId: null,
            kind: "company_vehicle",
            battalionArmourOnly: true,
            symbol: companyVehicleSymbol(u),
            detached: false,
            detachRole: null,
            ...carrierParams(u, "company"),
          });
        }
      }
      const existing = network.carriers.filter((c) => c.unitId === u.id && c.detached);
      for (const c of existing) {
        c.servedCompanyId = c.servedCompanyId || c.companyId || null;
        c.armourGroupId = group.id;
      }
      if (existing.length) syncArmourAvailability(obj, network, group, u.id);
    }
  }
  writeStore(obj, side, network);
  return ok(warnings[0] || "Группа создана.", clone(network), { warnings, group: clone(group) });
}

export function releaseReserveGroup(obj, side, groupId, opts = {}) {
  const network = ensure(obj, side, opts);
  if (opts.viewerSide && opts.viewerSide !== side) return fail("Резерв другой стороны недоступен.", visible(obj, side, opts, network));
  const group = network.reserves.find((g) => g.id === groupId);
  if (!group) return fail("Группа не найдена.", clone(network));
  if (LOGISTICS_DATA.reserveKinds[group.kind]?.servesAnyCompany === true) {
    for (const id of group.memberIds) {
      for (const c of network.carriers.filter((x) => x.unitId === id && x.detached)) {
        clearBattalionArmourDetachment(obj, network, group, c);
      }
      const u = findUnit(obj, id);
      if (u) delete u.armourGroupCombatUnavailable;
    }
    network.carriers = network.carriers.filter((c) => !(c.battalionArmourOnly && group.memberIds.includes(c.unitId)));
  }
  for (const id of group.memberIds) {
    const u = findUnit(obj, id);
    if (!u) continue;
    if (u.reserveAssignment === groupId) {
      const origin = (group.memberOrigins || []).find((o) => o.unitId === id);
      if (origin) {
        u.parentNodeId = origin.parentNodeId;
        if (origin.position && u.position) {
          u.position.lat = origin.position.lat;
          u.position.lon = origin.position.lon;
        }
      }
      delete u.reserveAssignment;
      u.reserved = false;
      delete u.armourGroupVehiclesOnly;
      delete u.dismountsStay;
    }
  }
  network.reserves = network.reserves.filter((g) => g.id !== groupId);
  writeStore(obj, side, network);
  return ok("Группа распущена.", clone(network));
}


function carrierVehicleUnit(obj, carrier) {
  return findUnit(obj, carrier.unitId);
}

function carrierState(obj, carrier) {
  const u = carrierVehicleUnit(obj, carrier);
  return u ? classifyVehicleState(u) : "operational";
}

function routeCargoRecord(route) {
  return { kind: route.cargo, routeId: route.id, lost: false, availableForPickup: false };
}

function markRouteDisrupted(route, carrier, reasonRu) {
  route.status = "сорван";
  route.disruptedBy = carrier.id;
  route.disruptedReasonRu = reasonRu;
  route.carrierIds = route.carrierIds.filter((id) => id !== carrier.id && id !== carrier.unitId);
}

function syncCarrierLosses(obj, side, network) {
  if (!Array.isArray(network.carriers)) return;
  for (const route of network.routes || []) {
    if (!route.status) route.status = "действует";
  }
  for (const carrier of network.carriers) {
    const state = carrierState(obj, carrier);
    carrier.vehicleState = state;
    const routes = (network.routes || []).filter((r) => r.carrierIds.includes(carrier.id) || r.carrierIds.includes(carrier.unitId));
    if (state === "destroyed") {
      if (carrier.cargo && carrier.cargo.lost !== true) carrier.cargo.lost = true;
      carrier.cargoLost = true;
      carrier.cargoAvailableForPickup = false;
      carrier.operational = false;
      for (const route of routes) {
        route.cargoLost = true;
        markRouteDisrupted(route, carrier, "Перевозчик уничтожен: плечо сорвано, груз потерян.");
      }
      continue;
    }
    if (state === "immobilized") {
      if (!carrier.cargo && routes[0]) carrier.cargo = routeCargoRecord(routes[0]);
      const hasCargo = carrier.cargo && carrier.cargo.lost !== true && cargoPresent(carrier.cargo);
      carrier.cargoAvailableForPickup = Boolean(hasCargo);
      if (carrier.cargo && hasCargo) carrier.cargo.availableForPickup = true;
      carrier.operational = false;
      continue;
    }
    if (state === "crew_lost") {
      carrier.operational = false;
      carrier.cargoAvailableForPickup = false;
      continue;
    }
    if (carrier.operational === false && carrier.vehicleState === "operational") carrier.operational = true;
    if (carrier.operational === undefined) carrier.operational = true;
    carrier.cargoAvailableForPickup = false;
  }
}

function cargoPresent(cargo) {
  if (!cargo) return false;
  if (typeof cargo.amountKg === "number") return cargo.amountKg > 0;
  if (typeof cargo.amount === "number") return cargo.amount > 0;
  if (Array.isArray(cargo.items)) return cargo.items.length > 0;
  return Boolean(cargo.kind) && cargo.transferredTo == null;
}

export function syncLogisticsCarrierLosses(obj, side, opts = {}) {
  const network = ensure(obj, side, opts);
  if (opts.viewerSide && opts.viewerSide !== side) return fail("Сеть другой стороны недоступна.", visible(obj, side, opts, network));
  syncCarrierLosses(obj, side, network);
  writeStore(obj, side, network);
  return ok("Состояние перевозчиков обновлено.", clone(network));
}

export function pickupImmobilizedCargo(obj, side, fromCarrierId, toCarrierId, opts = {}) {
  const network = ensure(obj, side, opts);
  if (opts.viewerSide && opts.viewerSide !== side) return fail("Сеть другой стороны недоступна.", visible(obj, side, opts, network));
  syncCarrierLosses(obj, side, network);
  const from = resolveCarrier(network, fromCarrierId);
  const to = resolveCarrier(network, toCarrierId);
  if (!from || !to) return fail("Перевозчик не найден.", clone(network));
  const fromUnit = carrierVehicleUnit(obj, from);
  const toUnit = carrierVehicleUnit(obj, to);
  if (!fromUnit || !toUnit) return fail("Подразделение перевозчика не найдено.", clone(network));
  if (from.vehicleState !== "immobilized") return fail("Груз забирают только с обездвиженной, но не уничтоженной машины.", clone(network));
  if (!from.cargo || !cargoPresent(from.cargo)) return fail("На обездвиженной машине нет груза для передачи.", clone(network));
  if (to.vehicleState !== "operational") return fail("Машина-приёмщик не может двигаться или не имеет экипажа.", clone(network));
  const fromPos = fromUnit.position;
  const toPos = toUnit.position;
  const holderFrom = { id: from.id, side, position: fromPos, cargo: from.cargo };
  const holderTo = { id: to.id, side, position: toPos, cargo: to.cargo || null, capacityKg: to.capacityKg };
  const proxyFrom = { ...holderFrom, vehicleLost: fromUnit.vehicleLost, vehicle: fromUnit.vehicle, damageState: fromUnit.damageState, stage: fromUnit.stage };
  const proxyTo = { ...holderTo, vehicleLost: toUnit.vehicleLost, vehicle: toUnit.vehicle, damageState: toUnit.damageState, stage: toUnit.stage, soldiers: toUnit.soldiers, crew: toUnit.crew, crewAlive: toUnit.crewAlive };
  const res = transferCargoFromImmobilized(proxyFrom, proxyTo);
  if (!res.ok) return fail(res.reasonRu, clone(network));
  from.cargo = proxyFrom.cargo;
  to.cargo = proxyTo.cargo;
  from.cargoAvailableForPickup = false;
  writeStore(obj, side, network);
  return ok(res.reasonRu, clone(network), { cargo: res.cargo });
}

export function initializeBattleLogistics(state, scenario) {
  const rawCount = LOGISTICS_DATA.autoDetachCompanyVehiclesPerCompany;
  const companyCount = Number.isInteger(rawCount) && rawCount > 0 ? rawCount : 0;
  const hasStateUnits = Array.isArray(state.units) && state.units.length > 0;
  const ctx = {
    units: hasStateUnits ? state.units : (scenario.units || []),
    sandboxSetup: state.sandboxSetup,
    location: scenario.location || state.location || null,
    deployment: scenario.deployment || state.deployment || null,
    contactAxis: state.contactAxis || scenario.location?.contactAxis || null,
    logisticsBySide: {},
  };
  const previousStore = storeOf(scenario) || {};

  for (const side of SIDES) {
    const previous = previousStore[side] || scenario.setup?.logisticsBySide?.[side] || null;
    if (previous) {
      ctx.logisticsBySide[side] = clone(previous);
      if (hasStateUnits) {
        // Перенести на отряды партии выделения и резервы, заданные при развёртывании.
        for (const src of scenario.units || []) {
          if (!src || src.side !== side) continue;
          const dst = ctx.units.find((u) => u && u.id === src.id);
          if (!dst || dst === src) continue;
          for (const key of ["detachedVehicleCount", "fireAssetVehicleCount", "vehicleFireAssetLost",
            "reserveAssignment", "reserved", "armourGroupVehiclesOnly", "dismountsStay", "armourGroupCombatUnavailable"]) {
            if (Object.prototype.hasOwnProperty.call(src, key)) dst[key] = clone(src[key]);
          }
        }
      }
    }
    getLogisticsNetwork(ctx, side, { phase: "battle" });
    const network = ctx.logisticsBySide[side];
    if (!network.battleInitialized) {
      // Автовыделение санитарного транспорта — только для сторон под управлением ИИ (правило: никакой автоматической логистики для игрока).
      const aiSide = !isPlayerControlledSide(state, side);
      const medical = aiSide ? network.carriers.filter((c) => c.kind === "battalion_medical" && carrierState(ctx, c) !== "destroyed") : [];
      const medicalPresent = network.carriers.some((c) => c.kind === "battalion_medical" && carrierState(ctx, c) !== "destroyed");
      if (!medicalPresent) {
        const warningRu = "В батальоне нет санитарного транспорта: машины для эвакуации между медицинским пунктом батальона и медицинскими постами рот автоматически не выделены.";
        network.warningRu = warningRu;
        if (!(network.warnings || []).includes(warningRu)) network.warnings = [...(network.warnings || []), warningRu];
      } else {
        if (!Array.isArray(network.detached)) network.detached = [];
        for (const c of medical) {
          if (previous && c.detached) continue;
          c.detached = true;
          c.detachRole = "evac";
          if (!network.detached.includes(c.id)) network.detached.push(c.id);
        }
        const bn = network.nodes.find((n) => n.kind === "battalion_medical");
        const usable = medical.filter((c) => c.detached && (c.detachRole === "evac" || c.detachRole === "both"));
        if (bn && usable.length) {
          for (const post of network.nodes.filter((n) => n.kind === "company_medical_post")) {
            const exists = network.routes.some((r) =>
              ((r.from === post.id && r.to === bn.id) || (r.from === bn.id && r.to === post.id)) && r.cargo === "wounded");
            if (exists) continue;
            const spec = { from: post.id, to: bn.id, cargo: "wounded", carrierIds: usable.map((c) => c.id), mode: "on_request" };
            if (validateRoute(network, spec)) continue;
            const route = normalizeRoute(network, spec, nextRouteId(network));
            route.status = "действует";
            network.routes.push(route);
          }
        }
      }
      if (companyCount > 0 && !isPlayerControlledSide(state, side)) autoDetachCompanyCarriers(ctx, side, network, companyCount);
      network.battleInitialized = true;
    }
    writeStore(ctx, side, network);
  }
  state.logisticsBySide = ctx.logisticsBySide;
  return state;
}

function autoDetachCompanyCarriers(ctx, side, network, count) {
  const companies = [...new Set(network.carriers
    .filter((c) => c.kind === "company_vehicle" && c.companyId != null)
    .map((c) => c.companyId))].sort((a, b) => String(a).localeCompare(String(b)));
  for (const companyId of companies) {
    const own = network.carriers.filter((c) => c.kind === "company_vehicle" && c.companyId === companyId);
    let assigned = own.filter((c) => c.detached).length;
    for (const c of own) {
      if (assigned >= count) break;
      if (c.detached || carrierState(ctx, c) !== "operational") continue;
      const u = findUnit(ctx, c.unitId);
      if (!u || u.side !== side || u.reserveAssignment) continue;
      const res = detachVehicle(ctx, side, c.id, "supply", { phase: "battle", servedCompanyId: companyId });
      if (res.ok) assigned += 1;
    }
  }
}

export function getLogisticsView(obj, viewerSide, opts = {}) {
  if (!SIDES.includes(viewerSide)) throw new RangeError("Неизвестная сторона: " + viewerSide);
  const network = ensure(obj, viewerSide, opts);
  return {
    side: viewerSide,
    network: clone(network),
  };
}

export const SANDBOX_LOGISTICS_DATA = LOGISTICS_DATA;
