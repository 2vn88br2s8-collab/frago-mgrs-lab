// src/fire_mission_api.js — единый API огневой поддержки: выбор батареи, предпросмотр и подача заявки,
// проверка мер координации огня (FSCM: NFA, RFA, RFL, FSCL, CFL) и доктрины, плановые цели TAI,
// применение залпов старшего начальника, зоны ЗСО/НЗО/ПЗО и TOT, отчёты стороне только по Known.
//
// Чистый ES-модуль без DOM. Случайность — только переданный state.rng (или его дочерний поток).
// Решения принимаются по Known, поражение считается по Actual.

import FIRE_SUPPORT_PARAMS from "../data/fire_support_params.json" with { type: "json" };
import { createRng } from "./rng.js";
import {
  FIRE_SUPPORT_ASSETS,
  FIRE_MODES,
  FIRE_TASKS,
  AMMO_TYPES,
  toGrid,
  describeGrid,
  getBattery,
  requestFireMission,
  checkFriendlySafety,
  computeSalvoCepM,
  applyIndirectFireImpacts,
  batteryThroughput,
} from "./fire_support.js";
import { checkFireSupportAgainstFscm } from "./coa_fscm.js";
import { canFireSupportEngageZone } from "./doctrine_roe_wra.js";
import {
  createFireZonesState,
  createFireZone,
  assignUnitsToFireZone,
  planArtilleryFireMission,
  triggerFireZoneManual,
  stepFireZonesTurn,
  isPointInPolygon,
  FIRE_ZONE_TYPES,
  TRIGGER_MODES,
} from "./concentrated_fire.js";

function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
function isNum(v) { return typeof v === "number" && Number.isFinite(v); }
function r1(v) { return Math.round(v * 10) / 10; }

export function normalizeFireSide(side) {
  const s = String(side ?? "").trim().toLowerCase();
  if (["zsu", "ua", "ukr", "ukraine", "blue", "friendly"].includes(s)) return "zsu";
  if (["rf", "rus", "russia", "red", "hostile"].includes(s)) return "rf";
  return s || null;
}

function otherSide(side) { return side === "zsu" ? "rf" : "zsu"; }

function fsOf(state) {
  if (!state || typeof state !== "object") return null;
  if (state.kind === "mgrs_fire_support") return state;
  return state.fireSupport && typeof state.fireSupport === "object" ? state.fireSupport : null;
}

function gameUnits(state) {
  if (Array.isArray(state?.units)) return state.units;
  if (Array.isArray(state?.actual?.units)) return state.actual.units;
  return [];
}

/** Поток ГПСЧ: переданный объект, state.rng (объект или снимок). Снимок записывается обратно. */
function rngHandle(state, rng) {
  if (rng && typeof rng.next === "function") return { rng, save() {} };
  const src = state?.rng;
  if (src && typeof src.next === "function") return { rng: src, save() {} };
  if (src && typeof src === "object") {
    const r = createRng(src.seed ?? 1, src.state, src.calls ?? 0);
    return { rng: r, save() { state.rng = r.getState(); } };
  }
  const r = createRng(state?.seed ?? 1);
  return { rng: r, save() { if (state) state.rng = r.getState(); } };
}

function gaussian(rng) {
  let u = rng.next();
  if (u <= 1e-12) u = 1e-12;
  const v = rng.next();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function gridDist(a, b) { return Math.hypot(a.e - b.e, a.n - b.n); }

function turnDurationMinOf(state, fs) {
  if (isNum(state?.turnDurationMin) && state.turnDurationMin > 0 && state.kind !== "mgrs_fire_support") return state.turnDurationMin;
  if (fs && isNum(fs.turnMinutes) && fs.turnMinutes > 0 && fs.turnMinutes !== 5) return fs.turnMinutes;
  return FIRE_SUPPORT_PARAMS.turnDefaults?.turnDurationMin ?? 10;
}

// ---------------------------------------------------------------------------
// Known: контакты стороны
// ---------------------------------------------------------------------------

function contactLevelOf(c) {
  return c?.contactLevel ?? c?.level ?? null;
}

function contactPosOf(c) {
  return c?.position ?? c?.estimatedPosition ?? null;
}

/**
 * Контакты стороны side уровня detected/identified. Источник: переданная разведкартина view,
 * иначе state.intelViews[side], иначе state.intel.contacts[side]. Actual-подразделения не читаются.
 */
export function knownContactsForSide(state, side, view = null) {
  const s = normalizeFireSide(side);
  let list = null;
  if (view && typeof view === "object") {
    list = Array.isArray(view.detectedEnemies) ? view.detectedEnemies
      : Array.isArray(view.enemyContacts) ? view.enemyContacts
        : Array.isArray(view.contacts) ? view.contacts : [];
  } else if (state?.intelViews && state.intelViews[s]) {
    const v = state.intelViews[s];
    list = Array.isArray(v.detectedEnemies) ? v.detectedEnemies : Array.isArray(v.enemyContacts) ? v.enemyContacts : [];
  } else if (state?.intel?.contacts?.[s]) {
    list = Object.values(state.intel.contacts[s]).filter((c) => c && !c.expired);
  }
  const out = [];
  for (const c of Array.isArray(list) ? list : []) {
    if (!c || typeof c !== "object") continue;
    const lvl = contactLevelOf(c);
    if (lvl !== "detected" && lvl !== "identified") continue;
    const pos = contactPosOf(c);
    if (!pos) continue;
    out.push({
      contactId: c.contactId ?? c.id ?? null,
      unitId: lvl === "identified" ? (c.unitId ?? c.targetId ?? c.id ?? null) : null,
      level: lvl,
      position: clone(pos),
      reportedClass: c.reportedClass ?? c.class ?? c.type ?? null,
      uncertaintyRadiusM: isNum(c.uncertaintyRadiusM) ? c.uncertaintyRadiusM : null,
      ageTurns: isNum(c.ageTurns) ? c.ageTurns : 0,
      stale: c.stale === true,
      lastSeenTurn: c.lastSeenTurn ?? null,
    });
  }
  out.sort((a, b) => String(a.contactId).localeCompare(String(b.contactId)));
  return out;
}

function knownUnitIds(state, side, view = null) {
  const ids = new Set();
  for (const c of knownContactsForSide(state, side, view)) if (c.unitId !== null && c.unitId !== undefined) ids.add(String(c.unitId));
  return ids;
}

// ---------------------------------------------------------------------------
// TAI
// ---------------------------------------------------------------------------

function taiCenterOf(z) {
  if (!z) return null;
  if (z.center) return z.center;
  if (z.centerMgrs) return z.centerMgrs;
  if (z.position) return z.position;
  const poly = z.polygon || z.vertices;
  if (Array.isArray(poly) && poly.length) return poly[0];
  return null;
}

/** Найти TAI по id среди графики замысла (kind "tai") и зон ISTAR (kind "TAI"). */
export function findTai(state, taiId) {
  if (taiId === undefined || taiId === null) return null;
  const id = String(taiId);
  const pools = [];
  if (Array.isArray(state?.coaPlan?.graphics)) pools.push(state.coaPlan.graphics);
  if (Array.isArray(state?.intel?.zones)) pools.push(state.intel.zones);
  if (Array.isArray(state?.istarZones)) pools.push(state.istarZones);
  for (const pool of pools) {
    for (const g of pool) {
      if (g && String(g.id) === id && String(g.kind ?? "").toLowerCase() === "tai") {
        return { id, source: pool === state?.coaPlan?.graphics ? "coa" : "istar", center: taiCenterOf(g), radiusM: isNum(g.radiusM) ? g.radiusM : null, raw: g };
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Проверки FSCM и доктрины
// ---------------------------------------------------------------------------

function fscmZonesOf(state) {
  const p = state?.coaPlan;
  if (p && Array.isArray(p.fscmZones)) return p.fscmZones;
  if (Array.isArray(state?.fscmZones)) return state.fscmZones;
  return [];
}

function doctrineOf(state, side) {
  const d = state?.doctrines?.[side] ?? state?.doctrine?.[side] ?? null;
  if (d) return d;
  if (state?.doctrine && typeof state.doctrine === "object" && !state.doctrine.zsu && !state.doctrine.rf) return state.doctrine;
  return {};
}

function clearanceOf(req) {
  const c = req?.clearance;
  if (c === true) return { approved: true, clearedZoneIds: [] };
  if (c && typeof c === "object") return { approved: c.approved === true, clearedZoneIds: Array.isArray(c.clearedZoneIds) ? c.clearedZoneIds : [] };
  return { approved: req?.coordinationApproved === true, clearedZoneIds: Array.isArray(req?.clearedZoneIds) ? req.clearedZoneIds : [] };
}

function unitGridSafe(fs, u) {
  const p = u?.position ?? u?.pos ?? (typeof u?.mgrs === "string" ? u.mgrs : null);
  if (!p) return null;
  try { return toGrid(fs, p); } catch { return null; }
}

function evaluateFireChecks(state, fs, side, targetPoint, req, def, units) {
  const reasons = [];
  let target;
  try { target = toGrid(fs, targetPoint); } catch { return { ok: false, reasons: ["Не удалось разобрать координаты цели."], fscm: null, doctrine: null, safety: { dangerClose: false, units: [] } }; }
  const clearance = clearanceOf(req);
  const blast = def?.fragRadiusM ?? 0;
  const fscmRaw = checkFireSupportAgainstFscm(describeGrid(fs, target), fscmZonesOf(state), {
    side,
    blastRadiusM: blast,
    clearance: clearance.approved,
    clearedZoneIds: clearance.clearedZoneIds,
    turn: state?.turn ?? fs.turn,
  });
  const fscm = {
    status: fscmRaw.status,
    allowed: fscmRaw.allowed,
    requiresClearance: Boolean(fscmRaw.requiresClearance),
    reason: fscmRaw.reason,
    matchedZones: fscmRaw.matchedZones ?? [],
    warnings: fscmRaw.warnings ?? [],
  };
  let blocked = false;
  let needsClearance = false;
  if (!fscm.allowed || fscm.status === "blocked") { blocked = true; reasons.push(fscm.reason); }
  else if (fscm.requiresClearance) { needsClearance = true; reasons.push(fscm.reason); }

  const safetyRaw = checkFriendlySafety(fs, side, target, units, null ?? 8000);
  const safety = { dangerClose: Boolean(safetyRaw.dangerClose), units: safetyRaw.units ?? [], safeDistProtectedM: safetyRaw.safeDistProtectedM, safeDistOpenM: safetyRaw.safeDistOpenM };
  let nearest = null;
  for (const f of safety.units) if (nearest === null || f.distanceM < nearest) nearest = f.distanceM;
  // ближайшее своё подразделение вообще (для доктрины)
  let nearestAny = nearest;
  if (nearestAny === null) {
    for (const u of units || []) {
      if (!u || normalizeFireSide(u.side) !== side || u.alive === false) continue;
      const g = unitGridSafe(fs, u);
      if (!g) continue;
      const d = gridDist(g, target);
      if (nearestAny === null || d < nearestAny) nearestAny = d;
    }
  }
  const dangerApproved = req?.dangerCloseApproved === true || req?.clearance?.dangerCloseApproved === true;
  const doctrineRaw = canFireSupportEngageZone(doctrineOf(state, side), {
    hasFriendlyInZone: false,
    friendlyProximityM: nearestAny === null ? undefined : nearestAny,
    confirmed: req?.confirmed !== false,
    uncertaintyRadiusM: isNum(req?.uncertaintyRadiusM) ? req.uncertaintyRadiusM : 0,
  }, { dangerCloseApproved: dangerApproved, directOrder: req?.directOrder === true });
  const doctrine = {
    allowed: doctrineRaw.allowed !== false,
    requiresConfirmation: Boolean(doctrineRaw.requiresConfirmation),
    zoneStatus: doctrineRaw.zoneStatus ?? null,
    reasonRu: doctrineRaw.reasonRu ?? null,
  };
  if (!doctrine.allowed) {
    if (doctrine.requiresConfirmation && dangerApproved) { /* подтверждено */ }
    else if (doctrine.requiresConfirmation) { needsClearance = true; reasons.push(doctrine.reasonRu); }
    else { blocked = true; reasons.push(doctrine.reasonRu); }
  }
  return { ok: !blocked && !needsClearance, blocked, needsClearance, reasons, fscm, doctrine, safety, targetGrid: target };
}

// ---------------------------------------------------------------------------
// Список батарей
// ---------------------------------------------------------------------------

/**
 * listFireSupportBatteries(state, side, target?) → [{ id, batteryId, nameRu, assetId, caliberMm, position,
 *   ammo, rangeM, reachable, inRange, roundsRemainingThisTurn, roundsCapacity, status, readyTurn, busy,
 *   displacing, reasonRu }]
 */
export function listFireSupportBatteries(state, side, target = null) {
  const fs = fsOf(state);
  if (!fs) return [];
  const s = normalizeFireSide(side);
  const tdm = turnDurationMinOf(state, fs);
  let tg = null;
  if (target !== null && target !== undefined) { try { tg = toGrid(fs, target); } catch { tg = null; } }
  const out = [];
  for (const b of fs.batteries || []) {
    if (!b || normalizeFireSide(b.side) !== s) continue;
    const def = FIRE_SUPPORT_ASSETS[b.assetId];
    let rangeM = null;
    let reachable = null;
    let reasonRu = null;
    if (tg && b.position) {
      rangeM = r1(gridDist({ e: b.position.easting, n: b.position.northing }, tg));
      reachable = rangeM <= def.maxRangeM && rangeM >= def.minRangeM;
      if (!reachable) reasonRu = rangeM > def.maxRangeM ? "Цель вне досягаемости" : "Цель ближе минимальной дальности";
    }
    const tp = batteryThroughput(b, { state: fs, gameState: state?.kind === "mgrs_fire_support" ? null : state, turn: fs.turn, turnDurationMin: tdm });
    const ammo = { he: b.ammo?.he ?? 0, smoke: b.ammo?.smoke ?? 0, illum: b.ammo?.illum ?? 0 };
    if ((ammo.he + ammo.smoke + ammo.illum) <= 0 && !reasonRu) reasonRu = "Нет боеприпасов";
    const displacing = tp?.status === "displacing";
    if (displacing && !reasonRu) reasonRu = "Смена огневой позиции до хода " + tp.readyTurn;
    out.push({
      id: b.id,
      batteryId: b.id,
      nameRu: b.nameRu,
      assetId: b.assetId,
      caliberMm: def.caliberMm,
      position: clone(b.position),
      ammo,
      rangeM,
      reachable,
      inRange: reachable,
      roundsRemainingThisTurn: tp ? tp.roundsRemainingThisTurn : null,
      roundsCapacity: tp ? tp.roundsCapacity : null,
      status: tp ? tp.status : "ready",
      readyTurn: tp ? tp.readyTurn : null,
      busy: Boolean(tp && tp.status !== "ready"),
      displacing,
      reasonRu,
    });
  }
  out.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return out;
}

// ---------------------------------------------------------------------------
// Предпросмотр и подача заявки
// ---------------------------------------------------------------------------

function normalizeAmmo(a) {
  const k = String(a ?? "he").toLowerCase();
  if (["he", "frag", "оф", "осколочно-фугасный"].includes(k)) return "he";
  if (["smoke", "дым", "дымовой"].includes(k)) return "smoke";
  if (["illum", "illuminate", "illumination", "освет", "осветительный"].includes(k)) return "illum";
  return null;
}

function resolveRequestTarget(state, req) {
  if (req.taiId !== undefined && req.taiId !== null) {
    const tai = findTai(state, req.taiId);
    if (!tai || !tai.center) return { ok: false, reason: "TAI не найден: " + req.taiId };
    return { ok: true, target: tai.center, tai, planned: true };
  }
  const t = req.target ?? req.targetPosition ?? req.position ?? null;
  if (t === null || t === undefined) return { ok: false, reason: "Не указана цель." };
  return { ok: true, target: t, tai: null, planned: false };
}

function pickBattery(fs, side, req) {
  if (req.batteryId) return getBattery(fs, req.batteryId);
  if (Array.isArray(req.batteryIds) && req.batteryIds.length) return getBattery(fs, req.batteryIds[0]);
  return (fs.batteries || []).find((b) => normalizeFireSide(b.side) === side) || null;
}

/**
 * previewFireMission(state, request) — проверка заявки без изменения состояния.
 * request: { side, requesterUnitId?, batteryId?, batteryIds?, target?, taiId?, zoneId?, ammoType?, fireMode?,
 *   task?, salvos?, delayTurns?, clearance?, dangerCloseApproved?, directOrder?, observer? }
 * Возвращает { ok, reasons, side, batteryId, target, plannedTarget, fireMode, ammoType, cepM, turnsToImpact,
 *   firstSalvoTurn, safety: { dangerClose, units }, fscm, doctrine, batteryChecks, roundsPlanned,
 *   roundsAllowedThisTurn, dispersionRadiusM }.
 */
export function previewFireMission(state, request = {}) {
  const fs = fsOf(state);
  const reasons = [];
  if (!fs) return { ok: false, reasons: ["Состояние огневой поддержки не найдено."], cepM: null, turnsToImpact: null, safety: { dangerClose: false, units: [] } };
  if (request.zoneId !== undefined && request.zoneId !== null && !request.target && !request.taiId) {
    return previewZoneTrigger(state, request);
  }
  const battery = pickBattery(fs, normalizeFireSide(request.side ?? "zsu"), request);
  const side = normalizeFireSide(request.side ?? battery?.side ?? "zsu");
  if (!battery) reasons.push("Батарея не найдена.");
  else if (normalizeFireSide(battery.side) !== side) reasons.push("Батарея " + battery.id + " принадлежит другой стороне.");
  const rt = resolveRequestTarget(state, request);
  if (!rt.ok) reasons.push(rt.reason);
  const ammoType = normalizeAmmo(request.ammoType ?? request.ammo);
  if (!ammoType) reasons.push("Неизвестный тип боеприпаса.");
  const fireMode = rt.planned && !request.fireMode ? "planned" : (FIRE_MODES[request.fireMode] ? request.fireMode : "planned");
  const task = FIRE_TASKS[request.task] ? request.task : "suppress";
  if (!battery || !rt.ok || !ammoType) {
    return { ok: false, reasons, side, batteryId: battery?.id ?? null, target: null, plannedTarget: null, fireMode, ammoType, cepM: null, turnsToImpact: null, safety: { dangerClose: false, units: [] }, fscm: null, doctrine: null, batteryChecks: [], roundsPlanned: 0, roundsAllowedThisTurn: 0 };
  }
  const def = FIRE_SUPPORT_ASSETS[battery.assetId];
  if (!def.ammoTypes.includes(ammoType)) reasons.push(def.nameRu + " не применяет этот боеприпас.");
  let tg = null;
  try { tg = toGrid(fs, rt.target); } catch { reasons.push("Не удалось разобрать координаты цели."); }
  let rangeM = null;
  let inRange = null;
  if (tg && battery.position) {
    rangeM = r1(gridDist({ e: battery.position.easting, n: battery.position.northing }, tg));
    inRange = rangeM <= def.maxRangeM && rangeM >= def.minRangeM;
    if (!inRange) reasons.push("Цель вне досягаемости батареи " + battery.id + ".");
  }
  const units = gameUnits(state);
  const checks = tg ? evaluateFireChecks(state, fs, side, rt.target, request, def, units) : { ok: false, reasons: [], fscm: null, doctrine: null, safety: { dangerClose: false, units: [] } };
  for (const r of checks.reasons) reasons.push(r);

  const roundsPerSalvo = isNum(request.roundsPerSalvo) ? Math.max(1, Math.round(request.roundsPerSalvo)) : def.roundsPerSalvo;
  let salvos = isNum(request.salvos) ? Math.max(1, Math.round(request.salvos)) : (ammoType === "he" ? FIRE_TASKS[task].salvos : 1);
  const have = battery.ammo?.[ammoType] ?? 0;
  if (have < roundsPerSalvo) reasons.push("Недостаточно боеприпасов.");
  else if (have < salvos * roundsPerSalvo) salvos = Math.floor(have / roundsPerSalvo);

  const cepM = r1(computeSalvoCepM(def, { fireMode, rangeM, ammoType }));
  const mode = FIRE_MODES[fireMode];
  const adjustmentTurns = isNum(request.adjustmentTurns) ? Math.max(0, Math.round(request.adjustmentTurns)) : mode.adjustmentTurns;
  const delayTurns = isNum(request.delayTurns) ? Math.max(0, Math.round(request.delayTurns)) : 0;
  const flightTurns = isNum(request.flightTurns) ? Math.max(0, Math.round(request.flightTurns)) : def.flightTurns;
  const tdm = turnDurationMinOf(state, fs);
  const tp = batteryThroughput(battery, { state: fs, gameState: state?.kind === "mgrs_fire_support" ? null : state, turn: fs.turn, turnDurationMin: tdm, fireMode });
  let postpone = 0;
  if (tp.status === "displacing") postpone = Math.max(1, tp.readyTurn - fs.turn);
  else if (Math.floor(tp.roundsRemainingThisTurn / roundsPerSalvo) < 1 && FIRE_SUPPORT_PARAMS.throughput.whenExhausted !== "reject") postpone = 1;
  const turnsToImpact = delayTurns + postpone + adjustmentTurns + flightTurns + 1;
  const roundsAllowedThisTurn = Math.min(have, tp.roundsRemainingThisTurn);

  const ok = reasons.length === 0;
  return {
    ok,
    reasons,
    side,
    batteryId: battery.id,
    target: tg ? describeGrid(fs, tg) : null,
    plannedTarget: rt.tai ? { taiId: rt.tai.id, source: rt.tai.source, center: tg ? describeGrid(fs, tg) : rt.tai.center, radiusM: rt.tai.radiusM } : null,
    fireMode,
    ammoType,
    task,
    rangeM,
    inRange,
    cepM,
    dispersionRadiusM: cepM,
    turnsToImpact,
    firstSalvoTurn: fs.turn + turnsToImpact,
    adjustmentTurns,
    flightTurns,
    postponedTurns: postpone,
    safety: checks.safety,
    fscm: checks.fscm,
    doctrine: checks.doctrine,
    batteryChecks: [{ batteryId: battery.id, inRange, ammoAvailable: have, roundsRemainingThisTurn: tp.roundsRemainingThisTurn, status: tp.status, readyTurn: tp.readyTurn }],
    roundsPlanned: salvos * roundsPerSalvo,
    roundsAllowedThisTurn,
    throughput: tp,
  };
}

function previewZoneTrigger(state, request) {
  const zone = state?.fireZones?.zones?.[request.zoneId];
  if (!zone) return { ok: false, reasons: ["Зона огня не найдена: " + request.zoneId], cepM: null, turnsToImpact: null, safety: { dangerClose: false, units: [] } };
  const reasons = [];
  if (zone.status !== "armed") reasons.push("Зона " + zone.id + " не в готовности: " + zone.status);
  return { ok: reasons.length === 0, reasons, zoneId: zone.id, side: zone.side, cepM: null, turnsToImpact: 1, safety: { dangerClose: false, units: [] }, fscm: zone.fscm ?? null };
}

/**
 * submitFireMission(state, request) — подача заявки с проверками FSCM, доктрины и пропускной способности.
 * Поля запроса те же, что у previewFireMission (включая поля звена цепочки target, batteryId, ammoType,
 * fireMode, task, taiId, zoneId). Если задан zoneId без target — открывает огонь зоны (triggerFireZone).
 * Возвращает { ok, missionIds, zoneId?, mission?, reason?, reasons, fscm, preview }.
 */
export function submitFireMission(state, request = {}) {
  if (request.zoneId !== undefined && request.zoneId !== null && !request.target && !request.taiId) {
    const t = triggerFireZone(state, request.zoneId, { side: request.side });
    return { ok: t.ok, missionIds: [], zoneId: request.zoneId, reason: t.reason ?? null, reasons: t.ok ? [] : [t.reason] };
  }
  const preview = previewFireMission(state, request);
  if (!preview.ok) {
    return { ok: false, missionIds: [], reason: preview.reasons[0] ?? "Заявка отклонена.", reasons: preview.reasons, fscm: preview.fscm ?? null, preview };
  }
  const fs = fsOf(state);
  const rt = resolveRequestTarget(state, request);
  const req = {
    side: preview.side,
    batteryId: preview.batteryId,
    target: rt.target,
    ammoType: preview.ammoType,
    fireMode: preview.fireMode,
    task: preview.task,
    enforceThroughput: true,
  };
  for (const k of ["salvos", "roundsPerSalvo", "delayTurns", "observer", "smokeDurationTurns", "illumDurationTurns", "adjustmentTurns"]) {
    if (request[k] !== undefined) req[k] = request[k];
  }
  const res = requestFireMission(fs, req, gameUnits(state));
  if (!res.ok) return { ok: false, missionIds: [], reason: res.reason, reasons: [res.reason], fscm: preview.fscm, preview };
  const m = fs.missions.find((x) => x.id === res.mission.id);
  if (m) {
    m.submittedVia = "fire_mission_api";
    m.requesterUnitId = request.requesterUnitId ?? null;
    if (request.taiId) m.taiId = request.taiId;
    if (request.chainOrderId) m.chainOrderId = request.chainOrderId;
  }
  return { ok: true, missionIds: [res.mission.id], mission: m ? clone(m) : res.mission, reasons: [], fscm: preview.fscm, throughput: res.throughput ?? null, postponedTurns: res.postponedTurns ?? 0, preview };
}

// ---------------------------------------------------------------------------
// Отчёт стороне только по Known
// ---------------------------------------------------------------------------

/**
 * getFireSupportKnownReport(state, side, events) — события ОВгП в виде, допустимом для стороны side.
 * Свои подразделения показываются полностью; подразделения противника — только опознанные (identified)
 * контакты стороны; остальные сводятся к счётчику без id и позиций.
 */
export function getFireSupportKnownReport(state, side, events = []) {
  const s = normalizeFireSide(side);
  const known = knownUnitIds(state, s);
  const out = [];
  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || typeof ev !== "object") continue;
    const e = { type: ev.type ?? "event", turn: ev.turn ?? null };
    if (ev.missionId !== undefined) e.missionId = ev.missionId;
    if (ev.zoneId !== undefined) e.zoneId = ev.zoneId;
    if (ev.requestId !== undefined) e.requestId = ev.requestId;
    if (ev.ammoType !== undefined) e.ammoType = ev.ammoType;
    if (ev.rounds !== undefined) e.rounds = ev.rounds;
    const firingSide = normalizeFireSide(ev.side ?? null);
    if (ev.impacts && firingSide === s) e.impacts = clone(ev.impacts);
    if (ev.impactCenter && (firingSide === s || ev.observed !== false)) e.impactCenter = clone(ev.impactCenter);
    const units = Array.isArray(ev.units) ? ev.units : Array.isArray(ev.appliedUnits) ? ev.appliedUnits : [];
    const shown = [];
    let hidden = 0;
    for (const u of units) {
      const us = normalizeFireSide(u.side);
      if (us === s || (u.unitId !== null && u.unitId !== undefined && known.has(String(u.unitId)))) shown.push(clone(u));
      else hidden += 1;
    }
    e.units = shown;
    e.unknownAffectedCount = hidden;
    out.push(e);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Залпы старшего начальника
// ---------------------------------------------------------------------------

function hqSideOf(state, hqStep) {
  const hs = state?.higherHqState;
  return normalizeFireSide(hqStep?.side ?? hs?.side ?? "zsu");
}

/**
 * applyHigherHqSalvos(state, hqStep, rng, opts?) — применяет попадания залпов старшего начальника
 * (hqStep.fireSalvoImpacts из stepHigherHqTurn) к Actual-подразделениям через applyIndirectFireImpacts.
 * Результат сохраняется в state.higherHqImpacts и, если есть, в state.higherHqState.higherHq.impacts
 * и в req.salvoReport.appliedUnits. Повторное применение того же залпа не выполняется.
 * Возвращает { applied: [...], knownReports: { zsu: [...], rf: [...] } }.
 */
export function applyHigherHqSalvos(state, hqStep, rng, opts = {}) {
  const impacts = Array.isArray(hqStep?.fireSalvoImpacts) ? hqStep.fireSalvoImpacts : [];
  if (!Array.isArray(state.higherHqImpacts)) state.higherHqImpacts = [];
  const hs = state.higherHqState;
  if (hs?.higherHq && !Array.isArray(hs.higherHq.impacts)) hs.higherHq.impacts = [];
  const handle = rngHandle(state, rng);
  const r = handle.rng.fork ? handle.rng.fork("higher_hq_apply|" + String(hqStep?.turn ?? state.turn ?? 0)) : handle.rng;
  const fs = fsOf(state);
  const applied = [];
  for (const imp of impacts) {
    const key = String(imp.requestId) + "|" + String(imp.turn);
    if (state.higherHqImpacts.some((x) => x.key === key)) continue;
    const prof = FIRE_SUPPORT_PARAMS.higherHqSalvos?.[imp.assetId] ?? FIRE_SUPPORT_PARAMS.higherHqSalvos?.brigade_155_battery ?? {};
    const assetDef = FIRE_SUPPORT_ASSETS[prof.assetId] ?? FIRE_SUPPORT_ASSETS.howitzer_152;
    const hqSide = hqSideOf(state, hqStep);
    const rounds = Array.isArray(imp.rounds) && imp.rounds.length
      ? imp.rounds.map((p, i) => ({ easting: p.easting ?? p.eastingM, northing: p.northing ?? p.northingM, roundIndex: p.roundIndex ?? i }))
      : (imp.impactCenter ? [{ easting: imp.impactCenter.eastingM, northing: imp.impactCenter.northingM, roundIndex: 0 }] : []);
    const spec = {
      sourceKind: "higher_hq",
      sourceId: imp.requestId,
      missionId: imp.requestId,
      side: hqSide,
      assetId: imp.assetId,
      ammoType: "he",
      caliberMm: assetDef.caliberMm,
      lethality: prof.lethality ?? assetDef.lethality,
      suppressionPower: prof.suppressionPower ?? assetDef.suppressionPower,
      lethalRadiusM: prof.lethalRadiusM ?? assetDef.lethalRadiusM,
      fragRadiusM: prof.fragRadiusM ?? assetDef.fragRadiusM,
      taskMult: 1,
      modeMult: 1,
    };
    // Система координат: если подразделения заданы локальными метрами { x, y }, переводим разрывы
    // в локальные метры от начала отсчёта старшего начальника; иначе работаем в метрах UTM.
    const unitsAll = gameUnits(state);
    const localUnits = unitsAll.some((u) => u?.position && isNum(u.position.x) && isNum(u.position.y) && !isNum(u.position.lat) && typeof u.position.mgrs !== "string");
    const hqFrame = hs?.frame;
    let impactPts = rounds;
    let unitsForApply = unitsAll;
    if (localUnits && hqFrame && isNum(hqFrame.originEastingM)) {
      impactPts = rounds.map((p) => ({ easting: p.easting - hqFrame.originEastingM, northing: p.northing - hqFrame.originNorthingM, roundIndex: p.roundIndex }));
    }
    const res = applyIndirectFireImpacts(unitsForApply, impactPts, spec, r, {
      engineering: state.engineering ?? null,
      gridState: localUnits ? { frame: null } : (fs && fs.frame ? fs : { frame: null }),
      onVehicleImpact: typeof opts.onVehicleImpact === "function" ? opts.onVehicleImpact : undefined,
    });
    const rec = {
      key,
      turn: imp.turn,
      requestId: imp.requestId,
      side: hqSide,
      assetId: imp.assetId,
      assetLabelRu: imp.assetLabelRu,
      impactCenter: clone(imp.impactCenter),
      impactMgrs: imp.impactMgrs,
      radiusM: imp.radiusM,
      roundsFired: imp.roundsFired,
      rounds: clone(imp.rounds ?? []),
      appliedUnits: res.units.map((u) => ({ ...clone(u), side: u.side })),
      vehicleImpacts: res.vehicleImpacts,
    };
    state.higherHqImpacts.push(rec);
    if (hs?.higherHq) hs.higherHq.impacts.push(clone(rec));
    const reqObj = hs?.higherHq?.requests?.find((q) => q && q.id === imp.requestId);
    if (reqObj?.salvoReport) reqObj.salvoReport.appliedUnits = clone(rec.appliedUnits);
    applied.push(clone(rec));
  }
  handle.save();
  const events = applied.map((a) => ({ type: "higher_hq_salvo", turn: a.turn, requestId: a.requestId, side: a.side, rounds: a.roundsFired, impactCenter: a.impactCenter, units: a.appliedUnits }));
  return {
    applied,
    knownReports: {
      zsu: getFireSupportKnownReport(state, "zsu", events),
      rf: getFireSupportKnownReport(state, "rf", events),
    },
  };
}

// ---------------------------------------------------------------------------
// Зоны ЗСО / НЗО / ПЗО и TOT
// ---------------------------------------------------------------------------

function ensureFireZones(state) {
  if (!state.fireZones || typeof state.fireZones !== "object" || !state.fireZones.zones) {
    state.fireZones = createFireZonesState({ seed: state.seed ?? 9701, turn: Math.max(0, (state.turn ?? 1) - 1) });
  }
  if (!state.fireZones.links || typeof state.fireZones.links !== "object") state.fireZones.links = {};
  return state.fireZones;
}

function linePolygon(a, b, depthM) {
  const dx = b.e - a.e;
  const dy = b.n - a.n;
  const len = Math.hypot(dx, dy) || 1;
  const nx = (-dy / len) * depthM / 2;
  const ny = (dx / len) * depthM / 2;
  return [
    { easting: a.e + nx, northing: a.n + ny },
    { easting: b.e + nx, northing: b.n + ny },
    { easting: b.e - nx, northing: b.n - ny },
    { easting: a.e - nx, northing: a.n - ny },
  ];
}

function zoneVerticesFromRequest(fs, req) {
  if (Array.isArray(req.vertices) && req.vertices.length >= 3) return { vertices: req.vertices, lines: Array.isArray(req.lines) ? req.lines : null };
  if (Array.isArray(req.lines) && req.lines.length && Array.isArray(req.lines[0]) && req.lines[0].length >= 3) return { vertices: req.lines[0], lines: req.lines };
  const line = Array.isArray(req.line) ? req.line : (Array.isArray(req.lines) && req.lines.length && req.lines[0]?.length === 2 ? req.lines[0] : null);
  if (line && line.length >= 2) {
    const depth = isNum(req.depthM) ? req.depthM : (FIRE_SUPPORT_PARAMS.zones?.lineDepthM ?? 100);
    const a = toGrid(fs, line[0]);
    const b = toGrid(fs, line[line.length - 1]);
    return { vertices: linePolygon(a, b, depth), lines: null };
  }
  return null;
}

function zoneCheckPoints(zone) {
  const pts = [zone.centroid];
  for (const v of zone.vertices || []) pts.push(v);
  return pts;
}

/**
 * planFireZone(state, request) — создать зону ЗСО/НЗО/ПЗО и назначить батареи.
 * request: { side, type: "zso"|"nzo"|"pzo", vertices | lines | line, depthM?, triggerMode: "manual"|"tot"|"enemy_entry",
 *   totTurn?, totSec?, batteryIds: [...], regime?, intensity?, durationTurns?, intervalTurns?, ammoNormRounds?,
 *   roe?, priority?, taiId?, requesterUnitId?, nameRu?, shiftVectorM?, pzoAutoShiftTurns?, clearance? }
 * Возвращает { ok, zoneId, reason?, reasons, fscm, batteryChecks }.
 */
export function planFireZone(state, request = {}) {
  const fs = fsOf(state);
  if (!fs) return { ok: false, zoneId: null, reason: "Состояние огневой поддержки не найдено.", reasons: ["Состояние огневой поддержки не найдено."] };
  const side = normalizeFireSide(request.side ?? "zsu");
  const type = request.type ?? "zso";
  if (!FIRE_ZONE_TYPES[type]) return { ok: false, zoneId: null, reason: "Неизвестный тип зоны: " + type, reasons: ["Неизвестный тип зоны: " + type] };
  const triggerMode = request.triggerMode ?? "manual";
  if (!TRIGGER_MODES[triggerMode]) return { ok: false, zoneId: null, reason: "Неизвестный режим срабатывания: " + triggerMode, reasons: [] };
  const batteryIds = Array.isArray(request.batteryIds) ? request.batteryIds : (request.batteryId ? [request.batteryId] : []);
  if (!batteryIds.length) return { ok: false, zoneId: null, reason: "Не назначены батареи.", reasons: ["Не назначены батареи."] };
  const reasons = [];
  const batteryChecks = [];
  for (const id of batteryIds) {
    const b = getBattery(fs, id);
    if (!b) { reasons.push("Батарея не найдена: " + id); continue; }
    if (normalizeFireSide(b.side) !== side) reasons.push("Батарея " + id + " принадлежит другой стороне.");
  }
  let geom = null;
  try { geom = zoneVerticesFromRequest(fs, request); } catch { geom = null; }
  if (!geom && request.taiId) {
    const tai = findTai(state, request.taiId);
    if (tai?.center) {
      const c = toGrid(fs, tai.center);
      const rr = tai.radiusM ?? 150;
      geom = { vertices: [0, 1, 2, 3, 4, 5].map((k) => ({ easting: c.e + rr * Math.cos(k * Math.PI / 3), northing: c.n + rr * Math.sin(k * Math.PI / 3) })), lines: null };
    }
  }
  if (!geom) return { ok: false, zoneId: null, reason: "Не задана геометрия зоны.", reasons: ["Не задана геометрия зоны."] };
  if (reasons.length) return { ok: false, zoneId: null, reason: reasons[0], reasons, batteryChecks };

  const fz = ensureFireZones(state);
  const zone = createFireZone(fz, {
    id: request.id,
    type,
    side,
    triggerMode,
    vertices: geom.vertices,
    lines: geom.lines ?? undefined,
    totTurn: request.totTurn,
    totSec: request.totSec,
    roe: request.roe ?? undefined,
    priority: request.priority,
    nameRu: request.nameRu,
    shiftVectorM: request.shiftVectorM,
  });
  // FSCM и доктрина по центру и вершинам
  const units = gameUnits(state);
  let fscmWorst = null;
  for (const p of zoneCheckPoints(zone)) {
    const chk = evaluateFireChecks(state, fs, side, p, request, FIRE_SUPPORT_ASSETS[getBattery(fs, batteryIds[0]).assetId], units);
    if (!fscmWorst || chk.blocked || (chk.needsClearance && !fscmWorst.blocked)) fscmWorst = chk;
    if (chk.blocked || chk.needsClearance) break;
  }
  if (fscmWorst && (fscmWorst.blocked || fscmWorst.needsClearance)) {
    delete fz.zones[zone.id];
    return { ok: false, zoneId: null, reason: fscmWorst.reasons[0] ?? "Огонь по зоне не разрешён.", reasons: fscmWorst.reasons, fscm: fscmWorst.fscm, batteryChecks };
  }
  const descriptors = batteryIds.map((id) => {
    const b = getBattery(fs, id);
    return { id: b.id, assetId: b.assetId, position: b.position ? { easting: b.position.easting, northing: b.position.northing } : undefined, ammoRemaining: b.ammo?.he ?? 0 };
  });
  assignUnitsToFireZone(fz, zone.id, descriptors);
  for (const d of descriptors) {
    const b = getBattery(fs, d.id);
    const tp = batteryThroughput(b, { state: fs, turnDurationMin: turnDurationMinOf(state, fs) });
    const au = zone.assignedUnits.find((u) => u.unitId === d.id);
    batteryChecks.push({ batteryId: d.id, inRange: au ? au.inRange : null, roundsAvailableThisTurn: tp.roundsRemainingThisTurn });
    if (au && !au.inRange) reasons.push("Батарея " + d.id + " вне досягаемости зоны.");
  }
  planArtilleryFireMission(fz, zone.id, {
    regime: request.regime,
    intensity: request.intensity,
    durationTurns: request.durationTurns,
    intervalTurns: request.intervalTurns,
    ammoNormRounds: request.ammoNormRounds,
    pzoAutoShiftTurns: request.pzoAutoShiftTurns,
    ammoType: request.ammoType ?? "he",
  });
  zone.fscm = fscmWorst?.fscm ?? null;
  fz.links[zone.id] = { batteryIds: batteryIds.slice(), requesterUnitId: request.requesterUnitId ?? null, taiId: request.taiId ?? null, plannedTurn: state.turn ?? fz.turn };
  return { ok: true, zoneId: zone.id, reasons, fscm: zone.fscm, batteryChecks, schedule: zone.lastTotSchedule ?? null, zone: clone(zone) };
}

/** triggerFireZone(state, zoneId, { side }) — команда на открытие огня зоны. */
export function triggerFireZone(state, zoneId, opts = {}) {
  const fz = state?.fireZones;
  const zone = fz?.zones?.[zoneId];
  if (!zone) return { ok: false, reason: "Зона огня не найдена: " + zoneId };
  if (opts.side && normalizeFireSide(opts.side) !== normalizeFireSide(zone.side)) return { ok: false, reason: "Зона " + zoneId + " принадлежит другой стороне." };
  const res = triggerFireZoneManual(fz, zoneId, fz.turn);
  return { ok: Boolean(res.triggered), reason: res.triggered ? null : res.reason, zoneId };
}

/** cancelFireZone(state, zoneId, { side }) — отмена зоны; неизрасходованный БК остаётся у батарей. */
export function cancelFireZone(state, zoneId, opts = {}) {
  const fz = state?.fireZones;
  const zone = fz?.zones?.[zoneId];
  if (!zone) return { ok: false, reason: "Зона огня не найдена: " + zoneId, refundedRounds: 0 };
  if (opts.side && normalizeFireSide(opts.side) !== normalizeFireSide(zone.side)) return { ok: false, reason: "Зона " + zoneId + " принадлежит другой стороне.", refundedRounds: 0 };
  if (zone.status === "completed" || zone.status === "cancelled") return { ok: false, reason: "Зона уже закрыта: " + zone.status, refundedRounds: 0 };
  zone.status = "cancelled";
  if (zone.mission) zone.mission.status = "cancelled";
  return { ok: true, zoneId, refundedRounds: 0 };
}

function randomPointInZone(zone, rng) {
  const b = zone.bounds;
  if (b && isNum(b.minX ?? b.minEasting)) {
    const minX = b.minX ?? b.minEasting;
    const maxX = b.maxX ?? b.maxEasting;
    const minY = b.minY ?? b.minNorthing;
    const maxY = b.maxY ?? b.maxNorthing;
    for (let i = 0; i < 30; i++) {
      const p = { eastingM: minX + rng.next() * (maxX - minX), northingM: minY + rng.next() * (maxY - minY) };
      if (isPointInPolygon(p, zone.vertices)) return { e: p.eastingM, n: p.northingM };
    }
  }
  return { e: zone.centroid.eastingM ?? zone.centroid.x, n: zone.centroid.northingM ?? zone.centroid.y };
}

/**
 * resolveFireZonesTurn(state, opts) — разрешение зон огня за ход.
 * opts: { turn, rng, knownContactsBySide: { zsu: [...], rf: [...] }, views: { zsu, rf }, engineering, onVehicleImpact, roe }
 * Автоспуск enemy_entry проверяется только по Known-контактам стороны зоны. Поражение — по Actual.
 * Возвращает { turn, zoneReports, events, applied }.
 */
export function resolveFireZonesTurn(state, opts = {}) {
  const fz = state?.fireZones;
  const fs = fsOf(state);
  if (!fz || !fz.zones || !fs) return { turn: opts.turn ?? state?.turn ?? null, zoneReports: [], events: [], applied: [] };
  const turn = isNum(opts.turn) ? opts.turn : (state.turn ?? fz.turn + 1);
  const handle = rngHandle(state, opts.rng);
  const rng = handle.rng.fork ? handle.rng.fork("fire_zones|" + String(turn)) : handle.rng;
  const tdm = turnDurationMinOf(state, fs);

  // Синхронизация назначенных батарей с фактическим БК и пропускной способностью.
  const budget = {};
  for (const zone of Object.values(fz.zones)) {
    if (zone.status === "completed" || zone.status === "cancelled") continue;
    for (const au of zone.assignedUnits || []) {
      const b = getBattery(fs, au.unitId);
      if (!b) { au.ammoRemaining = 0; continue; }
      if (budget[b.id] === undefined) {
        const tp = batteryThroughput(b, { state: fs, turn: fs.turn, turnDurationMin: tdm });
        const cap = tp.status === "displacing" ? 0 : tp.roundsRemainingThisTurn;
        budget[b.id] = Math.max(0, Math.min(b.ammo?.[zone.mission?.ammoType ?? "he"] ?? 0, cap));
      }
      au.ammoRemaining = budget[b.id];
      if (b.position) au.position = { eastingM: b.position.easting, northingM: b.position.northing };
    }
  }

  // Known-контакты для автоспуска.
  const enemies = [];
  for (const side of ["zsu", "rf"]) {
    const provided = opts.knownContactsBySide?.[side];
    const list = Array.isArray(provided)
      ? provided.filter((c) => ["detected", "identified"].includes(contactLevelOf(c)) && contactPosOf(c)).map((c) => ({ contactId: c.contactId ?? c.id, unitId: contactLevelOf(c) === "identified" ? (c.unitId ?? null) : null, level: contactLevelOf(c), position: contactPosOf(c) }))
      : knownContactsForSide(state, side, opts.views?.[side] ?? null);
    for (const c of list) {
      enemies.push({
        id: c.contactId,
        side: otherSide(side),
        position: c.position,
        confirmed: true,
        identified: c.level === "identified",
        hostile: true,
        observedBy: side,
      });
    }
  }

  const before = {};
  for (const z of Object.values(fz.zones)) for (const au of z.assignedUnits || []) before[z.id + "|" + au.unitId] = au.roundsFired || 0;

  const step = stepFireZonesTurn(fz, {
    turn,
    turnDurationSec: tdm * 60,
    enemies,
    rng,
    roe: opts.roe,
    manualTriggers: opts.manualTriggers,
  });

  const applied = [];
  const events = [];
  const firedByBattery = {};
  for (const zr of step.zoneReports || []) {
    const zone = fz.zones[zr.zoneId];
    if (!zone || !(zr.roundsFiredThisTurn > 0)) continue;
    const ammoType = zone.mission?.ammoType ?? "he";
    const zoneApplied = [];
    for (const au of zone.assignedUnits || []) {
      const delta = (au.roundsFired || 0) - (before[zone.id + "|" + au.unitId] || 0);
      if (delta <= 0) continue;
      const b = getBattery(fs, au.unitId);
      if (!b) continue;
      const avail = b.ammo?.[ammoType] ?? 0;
      const rounds = Math.max(0, Math.min(delta, avail));
      b.ammo[ammoType] = avail - rounds;
      firedByBattery[b.id] = (firedByBattery[b.id] || 0) + rounds;
      if (rounds <= 0) continue;
      const impacts = [];
      for (let i = 0; i < rounds; i++) {
        const p = randomPointInZone(zone, rng);
        impacts.push({ easting: p.e, northing: p.n, roundIndex: i });
      }
      const def = FIRE_SUPPORT_ASSETS[b.assetId];
      const res = applyIndirectFireImpacts(gameUnits(state), impacts, {
        sourceKind: "fire_zone",
        sourceId: zone.id,
        missionId: zone.id,
        side: normalizeFireSide(zone.side),
        assetId: b.assetId,
        ammoType,
        caliberMm: def.caliberMm,
        lethality: def.lethality,
        suppressionPower: def.suppressionPower,
        lethalRadiusM: def.lethalRadiusM,
        fragRadiusM: def.fragRadiusM,
      }, rng, {
        engineering: opts.engineering ?? state.engineering ?? null,
        gridState: fs,
        onVehicleImpact: typeof opts.onVehicleImpact === "function" ? opts.onVehicleImpact : undefined,
      });
      const rec = { zoneId: zone.id, batteryId: b.id, side: normalizeFireSide(zone.side), turn, rounds, impacts, units: res.units, vehicleImpacts: res.vehicleImpacts };
      zoneApplied.push(rec);
      applied.push(rec);
    }
    events.push({ type: "fire_zone_burst", zoneId: zone.id, side: normalizeFireSide(zone.side), turn, rounds: zr.roundsFiredThisTurn, units: zoneApplied.flatMap((x) => x.units) });
  }
  for (const [bid, n] of Object.entries(firedByBattery)) {
    const b = getBattery(fs, bid);
    if (b) {
      const bucket = b.throughput && b.throughput.turn === fs.turn ? b.throughput : { turn: fs.turn, roundsUsed: 0, missions: 0 };
      bucket.roundsUsed += n;
      bucket.missions += 1;
      b.throughput = bucket;
    }
  }
  if (!Array.isArray(fz.appliedLog)) fz.appliedLog = [];
  for (const a of applied) fz.appliedLog.push(clone(a));
  handle.save();
  return { turn, zoneReports: step.zoneReports, events, applied, targetEffects: step.targetEffects };
}
