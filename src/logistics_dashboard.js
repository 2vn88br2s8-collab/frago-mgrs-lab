/**
 * Данные вкладки штаба «Логистика»: getLogisticsDashboard(state, side).
 * Только своя сторона. О противнике — лишь контакты своей разведки (knownContactsForSide).
 * Отсутствующая сеть логистики создаётся лениво, как в getLogisticsNetwork. Состояние целиком не копируется. Бюджет O(подразделения + плечи + контакты).
 */
import DASH from "../data/sandbox_logistics_dashboard.json" with { type: "json" };
import { knownContactsForSide } from "./fire_mission_api.js";
import { combatLoadFor, vehicleFuelCapacity } from "./logistics_economy.js";
import { getEngineeringStock } from "./engineering.js";
import { latLonToMgrs } from "./mgrs.js";
import { getLogisticsNetwork } from "./sandbox_logistics_network.js";

export const LOGISTICS_DASHBOARD_DATA = DASH;

const SIDES = new Set(["zsu", "rf"]);

function normSide(side) {
  const s = String(side ?? "").toLowerCase();
  if (s === "blue" || s === "ua") return "zsu";
  if (s === "red") return "rf";
  return s;
}

function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function r2(v) {
  return Math.round(v * 100) / 100;
}

function unitsOf(state) {
  if (Array.isArray(state?.units)) return state.units;
  if (state?.units && typeof state.units === "object") return Object.values(state.units);
  return [];
}

function networkOf(state, side) {
  const cands = [state?.logisticsBySide, state?.sandboxSetup?.logisticsBySide, state?.setup?.logisticsBySide, state?.scenario?.setup?.logisticsBySide];
  for (const c of cands) {
    const n = c && c[side];
    if (n && typeof n === "object" && !n.hidden) return n;
  }
  return null;
}

function pointOf(p) {
  if (!p || typeof p !== "object") return null;
  const lat = num(p.lat);
  const lon = num(p.lon);
  if (lat === null || lon === null) return null;
  const out = { lat, lon };
  if (typeof p.mgrs === "string") out.mgrs = p.mgrs;
  else {
    try { out.mgrs = latLonToMgrs(lat, lon, 1); } catch { /* без MGRS */ }
  }
  return out;
}

function metersXY(p, refLat) {
  const k = 111320;
  return { x: p.lon * k * Math.cos((refLat * Math.PI) / 180), y: p.lat * k };
}

function distToSegmentM(p, a, b) {
  const P = metersXY(p, p.lat);
  const A = metersXY(a, p.lat);
  const B = metersXY(b, p.lat);
  const dx = B.x - A.x;
  const dy = B.y - A.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((P.x - A.x) * dx + (P.y - A.y) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const cx = A.x + t * dx;
  const cy = A.y + t * dy;
  return Math.hypot(P.x - cx, P.y - cy);
}

function distToPolylineM(p, pts) {
  if (pts.length === 1) return distToSegmentM(p, pts[0], pts[0]);
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) best = Math.min(best, distToSegmentM(p, pts[i - 1], pts[i]));
  return best;
}

// ------------------------------------------------------------------ запасы

function emptyStocks() {
  return { ammoByType: {}, fuelLiters: 0, waterL: 0, rations: 0, medical: { ifak: 0, cls: 0 }, engineering: { apMines: 0, atMines: 0, wireM: 0 } };
}

function addStocks(dst, src) {
  for (const [k, v] of Object.entries(src.ammoByType)) dst.ammoByType[k] = r2((dst.ammoByType[k] ?? 0) + v);
  dst.fuelLiters = r2(dst.fuelLiters + src.fuelLiters);
  dst.waterL = r2(dst.waterL + src.waterL);
  dst.rations = r2(dst.rations + src.rations);
  for (const k of ["ifak", "cls"]) dst.medical[k] = r2(dst.medical[k] + src.medical[k]);
  for (const k of ["apMines", "atMines", "wireM"]) dst.engineering[k] = r2(dst.engineering[k] + src.engineering[k]);
}

function soldierCountOf(u) {
  if (Array.isArray(u.soldiers) && u.soldiers.length) return u.soldiers.filter((s) => s && s.alive !== false && s.status !== "kia").length;
  return num(u.personnelCount) ?? num(u.personnelAuthorized) ?? 0;
}

function ammoOf(u) {
  const byType = {};
  const soldiers = Array.isArray(u.soldiers) ? u.soldiers : [];
  let recorded = false;
  for (const s of soldiers) {
    if (!s || s.alive === false) continue;
    const a = s.combat?.ammo ?? s.ammo;
    if (typeof a === "number") {
      const w = s.weaponId ?? s.primaryWeaponId ?? s.equipment?.primaryWeapon?.weaponId ?? "unknown";
      byType[w] = (byType[w] ?? 0) + a;
      recorded = true;
    } else if (a && typeof a === "object") {
      for (const [w, n] of Object.entries(a)) if (num(n) !== null) { byType[w] = (byType[w] ?? 0) + n; recorded = true; }
    }
  }
  if (!recorded && u.ammo && typeof u.ammo === "object" && !Array.isArray(u.ammo)) {
    for (const [w, n] of Object.entries(u.ammo)) if (num(n) !== null) { byType[w] = (byType[w] ?? 0) + n; recorded = true; }
  }
  const norm = {};
  for (const w of Array.isArray(u.weapons) ? u.weapons : []) {
    if (!w || !w.id) continue;
    const id = w.combatProfileId ?? w.id;
    const load = combatLoadFor(id) || combatLoadFor(w.id);
    norm[w.id] = (norm[w.id] ?? 0) + load * (num(w.count) ?? 1);
  }
  if (!recorded && DASH.ammoFullLoadWhenUnrecorded) {
    for (const [w, n] of Object.entries(norm)) byType[w] = n;
  }
  return { byType, norm, recorded };
}

function fuelOf(u) {
  const cap = vehicleFuelCapacity(u);
  if (typeof u.fuelLiters === "number") return { current: u.fuelLiters, norm: cap ?? u.fuelLiters };
  if (typeof u.fuelL === "number") return { current: u.fuelL, norm: num(u.fuelMaxL) ?? cap ?? u.fuelL };
  if (cap && typeof u.fuelPct === "number") return { current: (cap * u.fuelPct) / 100, norm: cap };
  return { current: 0, norm: 0 };
}

function foodOf(u) {
  const n = soldierCountOf(u);
  const e = u.endurance;
  const waterNorm = num(e?.waterMaxL) ?? num(u.waterMaxL) ?? n * DASH.waterLPerSoldier;
  const ratNorm = num(e?.rationsMax) ?? num(u.rationsMax) ?? n * DASH.rationsPerSoldier;
  const water = num(e?.waterL) ?? num(u.waterL) ?? waterNorm;
  const rat = num(e?.rations) ?? num(u.rations) ?? ratNorm;
  return { water, waterNorm, rat, ratNorm, soldiers: n };
}

function medicalOf(u) {
  let ifak = 0;
  let cls = 0;
  let recorded = false;
  for (const s of Array.isArray(u.soldiers) ? u.soldiers : []) {
    if (!s || s.alive === false) continue;
    const k = s.equipment?.ifak ?? s.ifak;
    if (k) { recorded = true; if (k.used !== true && k.depleted !== true) ifak += 1; }
    if (s.equipment?.clsBag) { recorded = true; cls += 1; }
  }
  if (u.stocks && typeof u.stocks === "object") {
    if (num(u.stocks.ifak) !== null) { ifak += u.stocks.ifak; recorded = true; }
    if (num(u.stocks.cls) !== null) { cls += u.stocks.cls; recorded = true; }
  }
  if (!recorded) ifak = soldierCountOf(u) * DASH.ifakPerSoldier;
  return { ifak, cls };
}

function engineeringOf(u) {
  const role = u.structureRole ?? u.role;
  if (!u.engineeringStock && !DASH.engineeringRoles.includes(role)) return { apMines: 0, atMines: 0, wireM: 0 };
  return getEngineeringStock(u);
}

function unitRecord(u) {
  const ammo = ammoOf(u);
  const fuel = fuelOf(u);
  const food = foodOf(u);
  const med = medicalOf(u);
  const eng = engineeringOf(u);
  const stocks = emptyStocks();
  for (const [k, v] of Object.entries(ammo.byType)) stocks.ammoByType[k] = r2(v);
  stocks.fuelLiters = r2(fuel.current);
  stocks.waterL = r2(food.water);
  stocks.rations = r2(food.rat);
  stocks.medical = { ifak: med.ifak, cls: med.cls };
  stocks.engineering = eng;
  return { ammo, fuel, food, stocks };
}

function companyOf(u, companyIds) {
  const p = typeof u.parentNodeId === "string" ? u.parentNodeId : "";
  const m = /^(.*)_pl\d+$/.exec(p);
  if (m && companyIds.has(m[1])) return m[1];
  if (companyIds.has(p)) return p;
  if (typeof u.companyId === "string" && companyIds.has(u.companyId)) return u.companyId;
  return null;
}

function turnsToEmpty(current, perTurn) {
  if (!(perTurn > 0)) return null;
  return r2(Math.max(0, current) / perTurn);
}

// ------------------------------------------------------------------ конвои

const RUN_STATUS = {
  planned: "idle",
  loading_at_depot: "loading",
  en_route_to_target: "en_route",
  unloading_at_target: "unloading",
  returning_to_depot: "en_route",
  completed: "idle",
  failed: "idle",
};
const SHUTTLE_STATUS = {
  idle_at_stab: "idle",
  en_route_to_pickup: "en_route",
  loading: "loading",
  en_route_to_stab: "en_route",
  unloading: "unloading",
  immobilized: "idle",
  destroyed: "idle",
};
const VC_STATUS = { idle: "idle", to_pickup: "en_route", loading: "loading", to_destination: "en_route", unloading: "unloading" };

function carrierLost(c, unit) {
  if (c.operational === false) return true;
  if (c.vehicleState && c.vehicleState !== "operational") return true;
  if (!unit) return false;
  return unit.vehicleLost === true || unit.vehicle?.destroyed === true || unit.damageState?.destroyed === true
    || (typeof unit.damageState?.hullHp === "number" && unit.damageState.hullHp <= 0)
    || unit.damageState?.components?.mobility?.status === "destroyed";
}

function structuralRoutes(net, unitById, s) {
  if (!net) return [];
  const nodes = (net.nodes ?? []).filter((n) => {
    if (!n) return false;
    if (n.side !== undefined && normSide(n.side) !== s) return false;
    const host = n.hostUnitId ? unitById.get(String(n.hostUnitId)) : null;
    return !host || normSide(host.side) === s;
  });
  const existing = new Set();
  for (const r of net.routes ?? []) {
    if (!r) continue;
    existing.add(r.from + ">" + r.to);
    existing.add(r.to + ">" + r.from);
  }
  const out = [];
  for (const link of DASH.structuralLegs.links) {
    let froms = nodes.filter((n) => n.kind === link.from);
    if (!froms.length && link.fallbackFrom) froms = nodes.filter((n) => n.kind === link.fallbackFrom);
    for (const a of froms) {
      for (const b of nodes.filter((n) => n.kind === link.to)) {
        if (a.id === b.id) continue;
        if (a.companyId != null && b.companyId != null && a.companyId !== b.companyId) continue;
        const key = a.id + ">" + b.id;
        if (existing.has(key)) continue;
        existing.add(key);
        existing.add(b.id + ">" + a.id);
        out.push({
          id: "network:" + a.id + ">" + b.id,
          from: a.id, to: b.id, cargo: link.cargo,
          carrierIds: [], priority: 0, status: null, derived: true,
        });
      }
      if (link.firstOnly) break;
    }
  }
  return out;
}

// ------------------------------------------------------------------ основной вызов

export function getLogisticsDashboard(state, side) {
  return buildLogisticsDashboard(state, side, true);
}

/** Чтение тех же данных без создания отсутствующей сети. */
export function readLogisticsDashboard(state, side) {
  return buildLogisticsDashboard(state, side, false);
}

function buildLogisticsDashboard(state, side, initialize) {
  const s = normSide(side);
  if (!SIDES.has(s)) return { ok: false, reason: "unknown_side", reasonRu: "Неизвестная сторона." };
  if (initialize && state && typeof state === "object" && !networkOf(state, s)) {
    const hidden = [state.logisticsBySide, state.sandboxSetup?.logisticsBySide, state.setup?.logisticsBySide, state.scenario?.setup?.logisticsBySide]
      .some((c) => c && c[s] && c[s].hidden);
    if (!hidden) getLogisticsNetwork(state, s);
  }
  const turnMin = num(state?.turnDurationMin) ?? DASH.turnDurationMin;
  const hours = turnMin / 60;
  const units = unitsOf(state);
  const own = [];
  const unitById = new Map();
  for (const u of units) {
    if (!u || typeof u !== "object") continue;
    if (u.id !== undefined) unitById.set(String(u.id), u);
    if (normSide(u.side) === s) own.push(u);
  }

  // Роты: идентификаторы рот — родители взводов вида <рота>_plN и родители штабов рот.
  const companyIds = new Set();
  for (const u of own) {
    const p = typeof u.parentNodeId === "string" ? u.parentNodeId : "";
    const m = /^(.*)_pl\d+$/.exec(p);
    if (m) companyIds.add(m[1]);
  }

  const battalion = { id: s + "_battalion", stocks: emptyStocks(), companies: [], supportUnits: [] };
  const companies = new Map();
  const needs = [];
  for (const u of own) {
    const rec = unitRecord(u);
    const cid = companyOf(u, companyIds);
    const entry = { id: u.id, name: u.name ?? u.shortName ?? u.id, role: u.structureRole ?? u.role ?? null, stocks: rec.stocks };
    if (cid) {
      if (!companies.has(cid)) companies.set(cid, { id: cid, stocks: emptyStocks(), units: [] });
      const co = companies.get(cid);
      co.units.push(entry);
      addStocks(co.stocks, rec.stocks);
    } else {
      battalion.supportUnits.push(entry);
    }
    addStocks(battalion.stocks, rec.stocks);

    const ammoCur = Object.values(rec.ammo.byType).reduce((a, b) => a + b, 0);
    const ammoNorm = Object.values(rec.ammo.norm).reduce((a, b) => a + b, 0);
    const ammoByType = {};
    for (const w of new Set([...Object.keys(rec.ammo.norm), ...Object.keys(rec.ammo.byType)])) {
      const cur = rec.ammo.byType[w] ?? 0;
      const nm = rec.ammo.norm[w] ?? 0;
      ammoByType[w] = { current: r2(cur), norm: r2(nm), shortfall: r2(Math.max(0, nm - cur)) };
    }
    const spent = num(u.ammoSpentThisTurn);
    const fuelRate = num(u.fuelConsumedThisTurnL) ?? num(u.fuelConsumptionPerTurnL);
    const waterRate = food_rate(rec.food.soldiers, DASH.waterLPerSoldierHour, hours);
    const ratRate = food_rate(rec.food.soldiers, DASH.rationsPerSoldierHour, hours);
    needs.push({
      unitId: u.id,
      companyId: cid,
      ammo: { current: r2(ammoCur), norm: r2(ammoNorm), shortfall: r2(Math.max(0, ammoNorm - ammoCur)), byType: ammoByType, turnsUntilEmpty: turnsToEmpty(ammoCur, spent ?? 0), consumptionPerTurn: spent },
      fuel: { current: r2(rec.fuel.current), norm: r2(rec.fuel.norm), shortfall: r2(Math.max(0, rec.fuel.norm - rec.fuel.current)), turnsUntilEmpty: turnsToEmpty(rec.fuel.current, fuelRate ?? 0), consumptionPerTurn: fuelRate },
      water: { current: r2(rec.food.water), norm: r2(rec.food.waterNorm), shortfall: r2(Math.max(0, rec.food.waterNorm - rec.food.water)), turnsUntilEmpty: turnsToEmpty(rec.food.water, waterRate), consumptionPerTurn: r2(waterRate) },
      rations: { current: r2(rec.food.rat), norm: r2(rec.food.ratNorm), shortfall: r2(Math.max(0, rec.food.ratNorm - rec.food.rat)), turnsUntilEmpty: turnsToEmpty(rec.food.rat, ratRate), consumptionPerTurn: r2(ratRate) },
    });
  }
  for (const id of [...companies.keys()].sort()) {
    const co = companies.get(id);
    co.units.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    battalion.companies.push(co);
  }
  battalion.supportUnits.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  needs.sort((a, b) => String(a.unitId).localeCompare(String(b.unitId)));

  // Сеть: склады, транспорт, ремонт.
  const net = networkOf(state, s);
  const networkStocks = { depot: [], transport: [], repair: [] };
  const nodeById = new Map();
  for (const n of net?.nodes ?? []) {
    if (!n) continue;
    nodeById.set(n.id, n);
    const host = n.hostUnitId ? unitById.get(String(n.hostUnitId)) : null;
    if (host && normSide(host.side) !== s) continue;
    let bucket = null;
    if (host?.structureRole === "depot" || n.kind === "field_trains") bucket = "depot";
    else if (host?.structureRole === "transport") bucket = "transport";
    else if (host?.structureRole === "repair_base") bucket = "repair";
    if (!bucket) continue;
    const st = emptyStocks();
    if (host) addStocks(st, unitRecord(host).stocks);
    if (host?.stocks && typeof host.stocks === "object") {
      const hs = host.stocks;
      if (hs.ammo && typeof hs.ammo === "object") for (const [w, v] of Object.entries(hs.ammo)) if (num(v) !== null) st.ammoByType[w] = r2((st.ammoByType[w] ?? 0) + v);
      if (num(hs.fuelLiters) !== null) st.fuelLiters = r2(st.fuelLiters + hs.fuelLiters);
    }
    networkStocks[bucket].push({ nodeId: n.id, kind: n.kind, hostUnitId: n.hostUnitId ?? null, position: pointOf(n.position), stocks: st });
  }
  const listed = new Set();
  for (const arr of Object.values(networkStocks)) for (const e of arr) if (e.hostUnitId) listed.add(String(e.hostUnitId));
  const roleBucket = { depot: "depot", transport: "transport", repair_base: "repair" };
  for (const u of own) {
    const bucket = roleBucket[u.structureRole];
    if (!bucket || listed.has(String(u.id))) continue;
    const node = (net?.nodes ?? []).find((n) => n && String(n.hostUnitId) === String(u.id));
    networkStocks[bucket].push({ nodeId: node?.id ?? null, kind: node?.kind ?? u.structureRole, hostUnitId: u.id, position: pointOf(node?.position ?? u.position), stocks: unitRecord(u).stocks });
    listed.add(String(u.id));
  }
  for (const d of state?.logistics?.depots ?? []) {
    if (!d || (d.side !== undefined && normSide(d.side) !== s)) continue;
    const st = emptyStocks();
    const ds = d.stocks ?? {};
    if (ds.ammo && typeof ds.ammo === "object") for (const [w, v] of Object.entries(ds.ammo)) if (num(v) !== null) st.ammoByType[w] = v;
    else if (num(ds.rounds) !== null) st.ammoByType.rounds = ds.rounds;
    st.fuelLiters = num(ds.fuelLiters) ?? 0;
    st.medical.ifak = num(ds.ifak) ?? 0;
    st.medical.cls = num(ds.cls) ?? 0;
    networkStocks.depot.push({ nodeId: d.id, kind: "depot", hostUnitId: null, position: pointOf(d.position), stocks: st });
  }

  // Известные угрозы: только контакты своей разведки и известный огонь.
  const threats = [];
  for (const c of knownContactsForSide(state, s)) {
    const p = pointOf(c.position);
    if (p) threats.push({ kind: "enemy", id: c.contactId !== null && c.contactId !== undefined ? String(c.contactId) : null, position: p });
  }
  const zones = state?.fireZones?.zones;
  if (zones && typeof zones === "object") {
    for (const z of Object.values(zones)) {
      if (!z || typeof z !== "object") continue;
      const zs = z.side !== undefined ? normSide(z.side) : null;
      const known = zs === s || z.observed === true || z.knownTo?.[s] === true;
      if (!known) continue;
      const p = pointOf(z.center ?? z.position);
      if (p) threats.push({ kind: "fire", id: z.id !== undefined ? String(z.id) : null, position: p });
    }
  }
  for (const u of own) {
    if (u.underFireThisTurn === true || u.underArtilleryThisTurn === true) {
      const p = pointOf(u.position);
      if (p) threats.push({ kind: "fire", id: String(u.id), position: p });
    }
  }
  const radius = DASH.threatRadiusM;

  const legs = [];
  const carriers = net?.carriers ?? [];
  const carrierById = new Map(carriers.map((c) => [c.id, c]));
  for (const rt of [...(net?.routes ?? []), ...(initialize ? structuralRoutes(net, unitById, s) : [])]) {
    if (!rt) continue;
    const a = nodeById.get(rt.from);
    const b = nodeById.get(rt.to);
    const pts = [];
    const pa = pointOf(a?.position);
    const pb = pointOf(b?.position);
    if (pa) pts.push(pa);
    for (const w of Array.isArray(rt.waypoints) ? rt.waypoints : []) { const p = pointOf(w); if (p) pts.push(p); }
    if (pb) pts.push(pb);
    const reasons = [];
    let blocked = false;
    if (rt.status === "сорван") {
      blocked = true;
      reasons.push(rt.cargoLost === true || rt.disruptedReason === "vehicle_loss" ? "Маршрут сорван: потеря транспорта." : "Маршрут сорван.");
    }
    const lostCarriers = (rt.carrierIds ?? []).filter((id) => {
      const c = carrierById.get(id);
      return c && carrierLost(c, unitById.get(String(c.unitId)));
    });
    if (lostCarriers.length && !blocked) {
      blocked = true;
      reasons.push("Маршрут сорван: потеря транспорта.");
    } else if (lostCarriers.length && !reasons[0].includes("потеря")) {
      reasons[0] = "Маршрут сорван: потеря транспорта.";
    }
    let threatened = false;
    if (pts.length) {
      for (const t of threats) {
        if (distToPolylineM(t.position, pts) <= radius) {
          threatened = true;
          reasons.push(t.kind === "enemy" ? "Известный противник вблизи маршрута." : "Известный огонь вблизи маршрута.");
          break;
        }
      }
    }
    legs.push({
      id: rt.id,
      layer: rt.cargo === "wounded" ? "evac" : "supply",
      cargo: rt.cargo,
      from: rt.from,
      to: rt.to,
      geometry: pts,
      carrierIds: [...(rt.carrierIds ?? [])],
      routeStatus: rt.status ?? null,
      priority: rt.priority ?? 0,
      blocked,
      threatened,
      reasonRu: reasons.length ? [...new Set(reasons)].join(" ") : null,
      ...(rt.derived ? { derived: true } : {}),
    });
  }

  // Активные транспортные плечи и статусы конвоев.
  const convoys = [];
  const activeLegs = [];
  for (const c of carriers) {
    const unit = unitById.get(String(c.unitId));
    const lost = carrierLost(c, unit);
    let status = "idle";
    if (!lost && c.detached) {
      const ph = c.phase ?? c.status ?? null;
      if (ph && RUN_STATUS[ph]) status = RUN_STATUS[ph];
      else if (ph && SHUTTLE_STATUS[ph]) status = SHUTTLE_STATUS[ph];
      else if (c.cargo && c.cargo.lost !== true) status = "en_route";
    }
    convoys.push({ id: c.id, source: "logistics_network", kind: c.kind, unitId: c.unitId, role: c.detachRole ?? null, detached: c.detached === true, status, operational: !lost, position: pointOf(unit?.position) });
  }
  for (const run of state?.logistics?.runs ?? []) {
    if (!run) continue;
    const depot = (state.logistics.depots ?? []).find((d) => d.id === run.depotId);
    const rs = run.side ?? depot?.side;
    if (rs !== undefined && normSide(rs) !== s) continue;
    if (rs === undefined) continue;
    const status = RUN_STATUS[run.state] ?? "idle";
    convoys.push({ id: run.carrierId ?? run.id, source: "logistics_runs", runId: run.id, status, rawState: run.state, operational: run.lost !== true });
    if (status === "en_route" || status === "loading" || status === "unloading") {
      const pts = (run.outbound?.points ?? []).map(pointOf).filter(Boolean);
      activeLegs.push({ id: run.id, layer: "transport", source: "logistics_runs", geometry: pts, status });
    }
  }
  for (const v of state?.casevac?.vehicles ?? []) {
    if (!v || normSide(v.side) !== s) continue;
    const status = SHUTTLE_STATUS[v.stage] ?? "idle";
    convoys.push({ id: v.id, source: "casevac_shuttle", status, rawStage: v.stage ?? null, operational: v.stage !== "destroyed" && v.stage !== "immobilized", position: pointOf(v.pos) });
    if (status === "en_route") {
      const pts = [pointOf(v.pos), pointOf(v.targetPos ?? v.destination)].filter(Boolean);
      activeLegs.push({ id: v.id, layer: "evac", source: "casevac_shuttle", geometry: pts, status });
    }
  }
  const vcTransports = state?.vehicleCasevac?.transports;
  const vcList = Array.isArray(vcTransports) ? vcTransports
    : (vcTransports && typeof vcTransports === "object" ? Object.keys(vcTransports).sort().map((k) => vcTransports[k]) : []);
  for (const t of vcList) {
    if (!t || (t.side !== undefined && normSide(t.side) !== s)) continue;
    const status = VC_STATUS[t.phase] ?? "idle";
    convoys.push({ id: t.id, source: "vehicle_casevac", status, rawPhase: t.phase ?? null, operational: t.destroyed !== true, position: pointOf(t.pos ?? t.position) });
    if (t.leg && status !== "idle") {
      const pts = [pointOf(t.leg.from), pointOf(t.leg.to)].filter(Boolean);
      activeLegs.push({ id: t.id, layer: "evac", source: "vehicle_casevac", geometry: pts, status });
    }
  }
  convoys.sort((a, b) => String(a.source).localeCompare(String(b.source)) || String(a.id).localeCompare(String(b.id)));

  // Заявки: отдельной структуры заявок на снабжение в состоянии нет.
  // Заявки — задачи очереди логистики своей стороны (src/logistics_task_queue.js), читаются без создания очереди.
  const queueTasks = Array.isArray(state?.logisticsTasksBySide?.[s]?.tasks) ? state.logisticsTasksBySide[s].tasks : [];
  const rank = { high: 0, normal: 1, low: 2 };
  const byQueue = (x, y) => ((rank[x.priority] ?? 1) - (rank[y.priority] ?? 1)) || ((x.order ?? 0) - (y.order ?? 0)) || String(x.id).localeCompare(String(y.id));
  const copyTask = (t) => JSON.parse(JSON.stringify(t));
  const requests = [...queueTasks].sort(byQueue).map(copyTask);
  const openStatuses = new Set(["pending", "assigned", "en_route", "executing"]);
  const queueMap = new Map();
  for (const t of queueTasks) {
    if (!t.assignedAssetId || !openStatuses.has(t.status)) continue;
    if (!queueMap.has(t.assignedAssetId)) queueMap.set(t.assignedAssetId, []);
    queueMap.get(t.assignedAssetId).push(t);
  }
  const assetQueues = [...queueMap.keys()].sort().map((assetId) => ({ assetId, tasks: [...queueMap.get(assetId)].sort(byQueue).map(copyTask) }));
  const evacRequests = [];
  for (const q of state?.casevac?.queue ?? []) {
    if (!q || normSide(q.side) !== s) continue;
    evacRequests.push({ requestId: q.requestId, unitId: q.unitId, priority: q.priority ?? 0, status: q.status ?? null, casualties: Array.isArray(q.casualties) ? q.casualties.length : 0 });
  }

  // Раненые, ожидающие эвакуации, по пунктам.
  const awaiting = new Map();
  const bump = (pointId, kind, position, n) => {
    const key = kind + ":" + pointId;
    if (!awaiting.has(key)) awaiting.set(key, { pointId, kind, position: position ?? null, casualties: 0 });
    awaiting.get(key).casualties += n;
  };
  for (const q of state?.casevac?.queue ?? []) {
    if (!q || normSide(q.side) !== s || q.status === "completed") continue;
    const waiting = (q.casualties ?? []).filter((c) => c && c.status !== "delivered" && c.status !== "dead").length;
    if (waiting) bump(q.unitId ?? q.requestId, "casevac_pickup", pointOf(q.pickupPos), waiting);
  }
  for (const c of state?.vehicleCasevac?.casualties ?? []) {
    if (!c || normSide(c.side) !== s) continue;
    if (typeof c.status === "string" && !c.status.startsWith("waiting")) continue;
    const stage = c.stage ?? "platoon";
    const pos = pointOf(c.points?.[stage] ?? c.pos);
    bump((c.vehicleUnitId ?? c.unitId ?? "unknown") + ":" + stage, "vehicle_casevac_" + stage, pos, 1);
  }
  const casualtiesAwaitingEvacuation = [...awaiting.values()].sort((a, b) => String(a.pointId).localeCompare(String(b.pointId)));

  return {
    ok: true,
    side: s,
    turn: state?.turn ?? null,
    stocks: { battalion, network: networkStocks },
    routes: { legs, activeTransportLegs: activeLegs, convoys },
    needs: {
      units: needs,
      requests,
      requestsAvailable: true,
      assetQueues,
      evacRequests,
      casualtiesAwaitingEvacuation,
    },
    assumptions: [
      { key: "threatRadiusM", value: DASH.threatRadiusM, tag: DASH.threatRadiusTag },
      { key: "ammoFullLoadWhenUnrecorded", value: DASH.ammoFullLoadWhenUnrecorded, tag: DASH.ammoFullLoadTag },
      { key: "ifakPerSoldier", value: DASH.ifakPerSoldier, tag: DASH.ifakTag },
    ],
  };
}

function food_rate(soldiers, perHour, hours) {
  return soldiers * perHour * hours;
}
