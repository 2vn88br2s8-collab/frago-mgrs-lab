// src/battle_assets.js — средства ОВгП и разведки, фактически присутствующие в бою, по сторонам.
// Только чтение состояния: state.units, state.fireSupport.batteries, state.istarTasks.uavs, state.uavs.
// Каталожные средства и пресеты старшего начальника сюда не попадают, если сценарий их не выдал.

import {
  FIRE_SUPPORT_ASSETS,
  batteryThroughput,
  toGrid,
  listUnitSoldiers,
} from "./fire_support.js";
import { normalizeFireSide } from "./fire_mission_api.js";
import { HIGHER_FIRE_SALVO_PRESETS, HIGHER_RECON_ASSET_PRESETS } from "./higher_hq_reserves.js";

export const OBSERVATION_POST_GROUP_RU = "Наблюдательный пост (любое подразделение)";

export const BATTLE_ASSETS_CONTRACT_VERSION = "1.0.0";

export const FIRE_ASSET_STATUS_RU = Object.freeze({
  available: "Доступно",
  busy: "Занято",
  no_ammo: "Нет боеприпасов",
  out_of_range: "Вне досягаемости",
});

export const RECON_ASSET_STATUS_RU = Object.freeze({
  available: "Доступно",
  busy: "Занято",
  unavailable: "Недоступно",
});

function gameUnits(state) {
  if (Array.isArray(state?.units)) return state.units;
  if (Array.isArray(state?.actual?.units)) return state.actual.units;
  return [];
}

function fsOf(state) {
  if (!state || typeof state !== "object") return null;
  if (state.kind === "mgrs_fire_support") return state;
  return state.fireSupport && typeof state.fireSupport === "object" ? state.fireSupport : null;
}

function soldierGone(s) {
  if (!s) return true;
  if (s.alive === false || s.evacuated === true) return true;
  const st = String(s.status ?? s.statuses?.status ?? "").toLowerCase();
  return st === "dead" || st === "kia" || s.statuses?.dead === true;
}

function unitPresent(u) {
  if (!u || u.destroyed === true || u.alive === false) return false;
  const soldiers = listUnitSoldiers(u);
  if (soldiers.length && soldiers.every(soldierGone)) return false;
  return true;
}

function unitName(u) {
  return u?.shortName || u?.name || String(u?.id ?? "");
}

function gridOf(fs, p) {
  if (!p) return null;
  try { return toGrid(fs, p); } catch { return null; }
}

function gridEN(g) {
  return { e: g.e ?? g.easting ?? g.eastingM, n: g.n ?? g.northing ?? g.northingM };
}

function gridDist(a, b) {
  const x = gridEN(a);
  const y = gridEN(b);
  return Math.hypot(x.e - y.e, x.n - y.n);
}

const MORTAR_WEAPON = /^mortar/i;

function unitHasIndirectFire(u) {
  if (!u) return false;
  if (u.structureRole === "mortar" || u.role === "mortar" || u.structureRole === "artillery") return true;
  return (Array.isArray(u.weapons) ? u.weapons : []).some((w) => w && MORTAR_WEAPON.test(String(w.id ?? "")) && (w.count ?? 1) > 0);
}

function batteryParentOf(u) {
  const p = u?.parentNodeId;
  if (typeof p !== "string" || !p) return null;
  return p.replace(/_(pl|vzv|vzvod|section|sq)\d+$/i, "") || p;
}

function grantForSide(g, side) {
  if (!g) return null;
  if (g === true) return { side: null };
  if (Array.isArray(g)) return g.length ? { side: null, assets: g } : null;
  if (typeof g !== "object" || g.granted === false || g.enabled === false) return null;
  if (g.side === undefined && (g.zsu !== undefined || g.rf !== undefined)) return grantForSide(g[side], side);
  if (g.side !== undefined && normalizeFireSide(g.side) !== side) return null;
  return g;
}

function higherHqGranted(state, side) {
  const grants = [
    state?.higherHqSupport,
    state?.scenario?.higherHqSupport,
    state?.sideTasks?.[side]?.higherHqSupport,
    state?.sideProfiles?.[side]?.higherHqSupport,
    state?.sandboxSetup?.higherHqSupport,
    state?.higherHqState?.granted === true ? state.higherHqState : null,
  ];
  for (const raw of grants) {
    const g = grantForSide(raw, side);
    if (g) return g;
  }
  return null;
}

/** listGrantedHigherHqAssets(state, side) → только выделенные сценарием средства старшего начальника. */
export function listGrantedHigherHqAssets(state, side) {
  const s = normalizeFireSide(side);
  const g = higherHqGranted(state, s);
  const result = { side: s, granted: false, fire: [], recon: [] };
  if (!g) return result;
  const choose = (value, presets) => {
    const all = Object.values(presets);
    if (value === true) return all;
    if (!Array.isArray(value)) return [];
    const ids = new Set(value.map((x) => String(x && typeof x === "object" ? (x.id ?? x.assetId) : x)));
    return all.filter((item) => ids.has(item.id));
  };
  const common = g.assets ?? g.assetIds;
  const fire = g.fire ?? g.fireAssets ?? g.salvoAssets;
  const recon = g.recon ?? g.reconAssets;
  const specific = common !== undefined || fire !== undefined || recon !== undefined;
  const hp = state?.higherHqState;
  const hq = hp?.higherHq && (hp.side === undefined || normalizeFireSide(hp.side) === s) ? hp.higherHq : null;
  const make = (item, left) => ({
    id: item.id, assetId: item.id, nameRu: item.labelRu,
    labelRu: item.labelRu + (left === 0 ? " — лимит исчерпан" : ""),
    higherHq: true, available: left !== 0,
    reasonRu: left === 0 ? "Лимит поддержки старшего начальника исчерпан" : "Выделено старшим начальником",
  });
  result.fire = choose(fire ?? common ?? (specific ? [] : true), HIGHER_FIRE_SALVO_PRESETS).map((x) => make(x, hq?.salvosRemaining));
  result.recon = choose(recon ?? common ?? (specific ? [] : true), HIGHER_RECON_ASSET_PRESETS).map((x) => make(x, hq?.reconRemaining));
  result.granted = result.fire.length > 0 || result.recon.length > 0;
  return result;
}

function batteryGroupName(units, side, parent, def, fallback) {
  if (!parent) return fallback;
  const hq = units.find((u) => u && normalizeFireSide(u.side) === side && String(u.structureNodeId ?? "") === parent);
  if (hq) return hq.name || unitName(hq);
  const num = /(\d+)$/.exec(parent)?.[1] ?? "";
  const suffix = num ? " № " + num : "";
  if (/minbat|mortar/i.test(parent) || def?.kind === "mortar") return "Миномётная батарея" + suffix;
  if (def?.kind === "artillery") return "Артиллерийская батарея" + suffix;
  return "Батарея" + suffix;
}

function sectionInfo(u, fallback) {
  const id = String(u?.structureNodeId ?? u?.id ?? "");
  const platoon = /(?:^|_)(?:pl|vzv|vzvod)\d*$/.test(id) || u?.echelon === "platoon" || /взвод/i.test(String(u?.name ?? ""));
  const name = u ? (u.shortName || u.name || fallback) : fallback;
  return { sectionId: u ? String(u.id) : null, sectionNameRu: (platoon ? "Взвод: " : "Отделение / секция: ") + name };
}

/**
 * listBattleFireAssets(state, side, target?) → {
 *   side, groups: [{ id, nameRu, kind: "battery" | "higher_hq", higherHq, sections: [asset] }],
 *   assets: [asset], higherHqGranted
 * }
 * asset: { id, batteryId, unitId, nameRu, assetId, caliberMm, groupId, groupNameRu, position, ammo,
 *   status: "available" | "busy" | "no_ammo" | "out_of_range", statusRu, reasonRu, available,
 *   reachable, inRange, rangeM, busy, displacing, roundsRemainingThisTurn, roundsCapacity, higherHq }
 */
export function listBattleFireAssets(state, side, target = null) {
  const s = normalizeFireSide(side);
  const fs = fsOf(state);
  const units = gameUnits(state);
  const byId = new Map(units.filter(Boolean).map((u) => [String(u.id), u]));
  const tdm = Number.isFinite(state?.turnDurationMin) && state.turnDurationMin > 0 ? state.turnDurationMin : (fs?.turnMinutes ?? 10);
  const tg = fs && target !== null && target !== undefined ? gridOf(fs, target) : null;
  const assets = [];
  const coveredUnits = new Set();

  for (const b of fs?.batteries || []) {
    if (!b || normalizeFireSide(b.side) !== s) continue;
    const src = b.sourceUnitId !== undefined && b.sourceUnitId !== null ? byId.get(String(b.sourceUnitId)) : null;
    // Батарея, привязанная к подразделению, существует только пока это подразделение есть в бою.
    if (b.sourceUnitId !== undefined && b.sourceUnitId !== null) {
      if (!src || normalizeFireSide(src.side) !== s || !unitPresent(src)) continue;
      coveredUnits.add(String(src.id));
    }
    const def = FIRE_SUPPORT_ASSETS[b.assetId] ?? {};
    let rangeM = null;
    let reachable = null;
    if (tg && b.position) {
      rangeM = Math.round(gridDist(b.position, tg) * 10) / 10;
      reachable = rangeM <= (def.maxRangeM ?? Infinity) && rangeM >= (def.minRangeM ?? 0);
    }
    const tp = batteryThroughput(b, { state: fs, gameState: state?.kind === "mgrs_fire_support" ? null : state, turn: fs.turn, turnDurationMin: tdm });
    const ammo = { he: b.ammo?.he ?? 0, smoke: b.ammo?.smoke ?? 0, illum: b.ammo?.illum ?? 0 };
    const displacing = tp?.status === "displacing";
    let status = "available";
    let reasonRu = "Доступно";
    if (ammo.he + ammo.smoke + ammo.illum <= 0) {
      status = "no_ammo";
      reasonRu = "Нет боеприпасов";
    } else if (displacing) {
      status = "busy";
      reasonRu = "Занято: смена огневой позиции" + (tp?.readyTurn !== null && tp?.readyTurn !== undefined ? " до хода " + tp.readyTurn : "");
    } else if (tp && (tp.status !== "ready" || tp.roundsRemainingThisTurn <= 0)) {
      status = "busy";
      reasonRu = "Занято: лимит выстрелов на этот ход исчерпан";
    } else if (reachable === false) {
      status = "out_of_range";
      reasonRu = rangeM > (def.maxRangeM ?? Infinity)
        ? "Вне досягаемости: до цели " + Math.round(rangeM) + " м, максимальная дальность " + def.maxRangeM + " м"
        : "Вне досягаемости: цель ближе минимальной дальности " + def.minRangeM + " м";
    }
    const parent = batteryParentOf(src);
    const groupId = parent ? s + "_" + parent : String(b.id);
      assets.push({
      id: b.id,
      batteryId: b.id,
      unitId: src ? src.id : null,
      nameRu: b.nameRu ?? def.nameRu ?? b.id,
      assetId: b.assetId,
      caliberMm: def.caliberMm ?? null,
      groupId,
      groupNameRu: batteryGroupName(units, s, parent, def, b.nameRu ?? b.id),
      ...sectionInfo(src, b.nameRu ?? b.id),
      position: b.position ? { ...b.position } : null,
      ammo,
      status,
      statusRu: FIRE_ASSET_STATUS_RU[status],
      reasonRu,
      available: status === "available",
      reachable,
      inRange: reachable,
      rangeM,
      busy: status === "busy",
      displacing,
      roundsRemainingThisTurn: tp ? tp.roundsRemainingThisTurn : null,
      roundsCapacity: tp ? tp.roundsCapacity : null,
      higherHq: false,
    });
  }

  // Миномётные подразделения из состава, для которых батарея не заведена: показать, но без батареи огонь невозможен.
  for (const u of units) {
    if (!u || normalizeFireSide(u.side) !== s || !unitPresent(u) || !unitHasIndirectFire(u)) continue;
    if (coveredUnits.has(String(u.id))) continue;
    if ((fs?.batteries || []).some((b) => b && String(b.sourceUnitId ?? "") === String(u.id))) continue;
    const parent = batteryParentOf(u);
    assets.push({
      id: "unit:" + u.id,
      batteryId: null,
      unitId: u.id,
      nameRu: u.name || unitName(u),
      assetId: null,
      caliberMm: null,
      groupId: parent ? s + "_" + parent : String(u.id),
      groupNameRu: batteryGroupName(units, s, parent, null, unitName(u)),
      ...sectionInfo(u, unitName(u)),
      position: u.position ? { ...u.position } : null,
      ammo: null,
      status: "busy",
      statusRu: FIRE_ASSET_STATUS_RU.busy,
      reasonRu: "Недоступно: для подразделения не заведена огневая батарея",
      available: false,
      reachable: null,
      inRange: null,
      rangeM: null,
      busy: true,
      displacing: false,
      roundsRemainingThisTurn: null,
      roundsCapacity: null,
      higherHq: false,
    });
  }

  assets.sort((a, b) => String(a.groupId).localeCompare(String(b.groupId)) || String(a.id).localeCompare(String(b.id)));
  const groups = [];
  for (const a of assets) {
    let g = groups.find((x) => x.id === a.groupId);
    if (!g) { g = { id: a.groupId, nameRu: a.groupNameRu, kind: "battery", higherHq: false, sections: [] }; groups.push(g); }
    g.sections.push(a);
  }

  const higher = listGrantedHigherHqAssets(state, s);
  if (higher.fire.length) {
    const hq = state?.higherHqState?.higherHq ?? null;
    const left = hq && Number.isFinite(hq.salvosRemaining) ? hq.salvosRemaining : null;
    const section = {
      id: "higher_hq",
      batteryId: null,
      unitId: null,
      nameRu: "Огневая поддержка старшего начальника",
      assetId: null,
      groupId: "higher_hq",
      groupNameRu: "Старший начальник",
      status: left === 0 ? "no_ammo" : "available",
      statusRu: left === 0 ? FIRE_ASSET_STATUS_RU.no_ammo : FIRE_ASSET_STATUS_RU.available,
      reasonRu: left === 0 ? "Лимит залпов старшего начальника исчерпан" : "Выделено старшим начальником",
      available: left !== 0,
      higherHq: true,
      salvosRemaining: left,
    };
    groups.push({ id: "higher_hq", nameRu: "Старший начальник", kind: "higher_hq", higherHq: true, sections: [section] });
    assets.push(section);
  }
  return { side: s, groups, assets, higherHqGranted: higher.granted };
}

/** Плоский список для панелей «Заявка ОВгП» и зон огня: только реально присутствующие средства. */
export function listBattleFireAssetChoices(state, side, target = null) {
  return listBattleFireAssets(state, side, target).assets.filter((a) => a.batteryId !== null && a.batteryId !== undefined);
}

function reconKindOf(u) {
  const role = String(u?.structureRole ?? u?.role ?? "").toLowerCase();
  const weapons = (Array.isArray(u?.weapons) ? u.weapons : []).map((w) => String(w?.id ?? ""));
  if (role === "uav" || role === "uav_recon" || weapons.includes("uav_recon")) return { kind: "uav_crew", kindRu: "Расчёт БпЛА" };
  if (u?.observer === true || u?.isObserver === true || role === "observer" || role === "forward_observer") return { kind: "observer", kindRu: "Наблюдатель" };
  if (role === "recon") {
    if (/_vu$/.test(String(u.id)) || /управл/i.test(String(u.name ?? ""))) return { kind: "observer", kindRu: "Наблюдатель" };
    return { kind: "recon_platoon", kindRu: "Разведывательный взвод" };
  }
  return null;
}

/**
 * listBattleReconAssets(state, side) → { side, assets, dedicated, observationPosts, groups }
 */
export function listBattleReconAssets(state, side) {
  const s = normalizeFireSide(side);
  const assets = [];
  for (const u of gameUnits(state)) {
    if (!u || normalizeFireSide(u.side) !== s) continue;
    const k = reconKindOf(u);
    if (!k) continue;
    let status = "available";
    let reasonRu = "Доступно";
    if (!unitPresent(u)) { status = "unavailable"; reasonRu = "Недоступно: подразделение выведено из строя"; }
    else if (u.reconTask || u.istarTaskId || (u.order && /recon|наблюд|развед/i.test(String(u.order.type ?? "")))) { status = "busy"; reasonRu = "Занято: выполняет задачу разведки"; }
    assets.push({
      id: String(u.id),
      unitId: u.id,
      nameRu: u.name || unitName(u),
      kind: k.kind,
      kindRu: k.kindRu,
      status,
      statusRu: RECON_ASSET_STATUS_RU[status],
      reasonRu,
      available: status === "available",
    });
  }
  const uavs = [
    ...(Array.isArray(state?.istarTasks?.uavs) ? state.istarTasks.uavs : []),
    ...(Array.isArray(state?.uavs) ? state.uavs : []),
  ];
  const seen = new Set(assets.map((a) => a.id));
  for (const v of uavs) {
    if (!v || v.id === undefined || v.id === null) continue;
    if (v.side !== undefined && v.side !== null && normalizeFireSide(v.side) !== s) continue;
    const id = String(v.id);
    if (seen.has(id)) continue;
    seen.add(id);
    const st = String(v.status ?? "ready");
    let status = "available";
    let reasonRu = "Доступно";
    if (["lost", "crashed", "grounded"].includes(st)) { status = "unavailable"; reasonRu = st === "grounded" ? "Недоступно: полёты запрещены или БпЛА на земле" : "Недоступно: БпЛА потерян"; }
    else if (["transit", "on_station", "returning", "recharging"].includes(st)) { status = "busy"; reasonRu = "Занято: БпЛА выполняет задачу"; }
    assets.push({ id, unitId: null, nameRu: v.name || id, kind: "uav", kindRu: "БпЛА", status, statusRu: RECON_ASSET_STATUS_RU[status], reasonRu, available: status === "available" });
  }
  const order = { uav_crew: 0, uav: 0, recon_platoon: 1, observer: 2 };
  assets.sort((a, b) => (order[a.kind] ?? 3) - (order[b.kind] ?? 3) || a.id.localeCompare(b.id));
  const dedicated = assets.map((a) => ({ ...a, groupId: "dedicated_recon", groupNameRu: "Средства разведки" }));
  const watchers = new Set();
  for (const z of Array.isArray(state?.istarUi?.zones) ? state.istarUi.zones : []) {
    if (!z) continue;
    if (z.observerId !== undefined && z.observerId !== null && z.observerId !== "") watchers.add(String(z.observerId));
    for (const w of Array.isArray(z.watchers) ? z.watchers : []) {
      if (w !== undefined && w !== null) watchers.add(String(typeof w === "object" ? w.id : w));
    }
  }
  const observationPosts = [];
  const added = new Set(dedicated.map((a) => a.id));
  for (const u of gameUnits(state)) {
    if (!u || u.id === undefined || u.id === null || normalizeFireSide(u.side) !== s || added.has(String(u.id))) continue;
    added.add(String(u.id));
    const wps = Array.isArray(u.route?.waypoints) ? u.route.waypoints : [];
    let status = "available", reasonRu = "Доступно";
    if (!unitPresent(u)) { status = "unavailable"; reasonRu = "Недоступно: подразделение выведено из строя"; }
    else if (u.reconTask || u.istarTaskId || watchers.has(String(u.id))) { status = "busy"; reasonRu = "Занято: ведёт наблюдение или разведку"; }
    else if (wps.length > (u.route?.waypointsReached ?? 0)) { status = "busy"; reasonRu = "Занято: подразделение совершает манёвр"; }
    else if (u.fireTargetId !== undefined && u.fireTargetId !== null) { status = "busy"; reasonRu = "Занято: подразделение ведёт огонь"; }
    observationPosts.push({
      id: String(u.id), unitId: u.id, nameRu: u.name || unitName(u),
      kind: "observation_post", kindRu: "Отряд",
      groupId: "observation_post", groupNameRu: OBSERVATION_POST_GROUP_RU,
      status, statusRu: RECON_ASSET_STATUS_RU[status], reasonRu, available: status === "available",
    });
  }
  observationPosts.sort((a, b) => a.id.localeCompare(b.id, "ru", { numeric: true }));
  const groups = [];
  if (dedicated.length) groups.push({ id: "dedicated_recon", nameRu: "Средства разведки", assets: dedicated });
  if (observationPosts.length) groups.push({ id: "observation_post", nameRu: OBSERVATION_POST_GROUP_RU, assets: observationPosts });
  return { side: s, assets: [...dedicated, ...observationPosts], dedicated, observationPosts, groups };
}
