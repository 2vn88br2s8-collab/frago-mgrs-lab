// src/turn_engine.js — Волна A1: детерминированное ядро разрешения хода для MGRS-игры.
//
// Чистый ES-модуль без DOM. Все случайные исходы идут через детерминированный ГПСЧ state.rng.
//
// Порядок фаз хода (фиксированный, см. TURN_PHASES):
//   1. comms      — связь
//   2. orders     — приказы и SOP
//   3. movement   — движение (маршруты, режимы манёвра, сезонная проходимость грунтов)
//   4. detection  — обнаружение (LOS, дистанция, скрытность режима манёвра)
//   5. combat     — огонь (человек-в-человека, ответный огонь) и спад подавления
//   6. tccc       — медицина TCCC, мораль, снабжение

import { createRng } from "./rng.js";
import { describePosition, distanceMeters, offsetMeters, toUtm } from "./mgrs.js";
import {
  MANEUVER_MODES as MANEUVER_MODE_MODEL,
  planManeuverRoute,
  stepUnitAlongRoute,
  updateSoldiersWorldPositions,
} from "./maneuver_modes.js";
import { computeLineOfSight } from "./physical_los.js";
import { generatePlatoon, refreshSoldierMedicalState } from "./soldier_model.js";
import {
  resolveSquadVolley,
  canSquadEngage,
  checkShooterLos,
  vehicleProfileOf,
  SUPPRESSION_FIRE_THRESHOLD,
  MORALE_BREAK_THRESHOLD,
} from "./squad_combat.js";
import { GOLDEN_HOUR_MIN } from "./tccc_timeline.js";
import { advanceUnitTcccForTurn, applySoldierTcccCare } from "./tccc_turn_bridge.js";

export const TURN_ENGINE_VERSION = "1.0.0";

/** Фиксированный порядок фаз хода. */
export const TURN_PHASES = Object.freeze([
  Object.freeze({ id: "comms", order: 1, labelRu: "Связь" }),
  Object.freeze({ id: "orders", order: 2, labelRu: "Приказы и SOP" }),
  Object.freeze({ id: "movement", order: 3, labelRu: "Движение" }),
  Object.freeze({ id: "detection", order: 4, labelRu: "Обнаружение" }),
  Object.freeze({ id: "combat", order: 5, labelRu: "Огонь" }),
  Object.freeze({ id: "tccc", order: 6, labelRu: "Медицина TCCC, мораль и снабжение" }),
]);

/**
 * Режимы манёвра.
 * speedMul / fatigueMul / fuelMul — множители к скорости, усталости и расходу топлива;
 * stealth — скрытность (1 = обычно; больше — труднее обнаружить);
 * exposure — заметность (обратна скрытности, для наглядности);
 * coverBonus — прибавка к укрытию при движении/остановке в этом режиме (0..1);
 * autoFire — ведёт ли подразделение огонь по обнаруженным целям без явного fireTargetId;
 * haltOnContact — останавливается ли при обнаруженном контакте.
 */
export const MANEUVER_MODES = Object.freeze({
  fast: Object.freeze({
    id: "fast", labelRu: "Марш на скорости",
    speedMul: 1.6, fatigueMul: 1.7, fuelMul: 1.5, stealth: 0.55, exposure: 1.8, coverBonus: 0,
    autoFire: true, haltOnContact: false,
  }),
  stealth: Object.freeze({
    id: "stealth", labelRu: "Скрытное движение",
    speedMul: 0.5, fatigueMul: 0.7, fuelMul: 0.7, stealth: 1.8, exposure: 0.55, coverBonus: 0.3,
    autoFire: false, haltOnContact: false,
  }),
  contact: Object.freeze({
    id: "contact", labelRu: "Движение в предвидении встречного боя",
    speedMul: 1.0, fatigueMul: 1.0, fuelMul: 1.0, stealth: 1.0, exposure: 1.0, coverBonus: 0.1,
    autoFire: true, haltOnContact: true,
  }),
  assault: Object.freeze({
    id: "assault", labelRu: "Штурм",
    speedMul: 1.3, fatigueMul: 1.9, fuelMul: 1.4, stealth: 0.6, exposure: 1.65, coverBonus: 0,
    autoFire: true, haltOnContact: false,
  }),
  withdraw: Object.freeze({
    id: "withdraw", labelRu: "Отход",
    speedMul: 1.2, fatigueMul: 1.4, fuelMul: 1.25, stealth: 0.85, exposure: 1.2, coverBonus: 0.05,
    autoFire: false, haltOnContact: false,
  }),
});

export const MANEUVER_MODE_IDS = Object.freeze(Object.keys(MANEUVER_MODES));

/** Тактические действия HUD (совпадают с TACTICAL_ACTIONS в ui/mgrs_app.js). */
export const TACTICAL_ACTIONS = Object.freeze([
  "attack_by_fire", "ambush", "support_by_fire", "defend", "assault", "block", "suppress", "recon", "withdraw",
]);

const HOLD_ACTIONS = new Set(["defend", "ambush", "block", "attack_by_fire", "support_by_fire", "suppress"]);
const NO_AUTOFIRE_ACTIONS = new Set(["ambush", "recon"]);

const DEFAULT_TURN_MIN = 10;
const DEFAULT_START_CLOCK_MIN = 11 * 60;
const ARRIVAL_EPS_M = 1.0;
const SUPPRESSION_DECAY_IDLE = 15;
const SUPPRESSION_DECAY_UNDER_FIRE = 5;
const FATIGUE_RECOVERY_STATIONARY = 3;
const INFANTRY_FATIGUE_PER_KM = 6;
const VEHICLE_FUEL_L_PER_KM = Object.freeze({ tracked: 2.2, wheeled: 0.9 });
const BASE_DETECT_RANGE_M = Object.freeze({ infantry: 900, vehicle: 1500 });
const OBSERVER_RANGE_MUL = Object.freeze({ recon: 1.35, ambush: 1.2, defend: 1.1 });
const COMMS_RANGE_M = Object.freeze({ radio: 5000, degraded: 7000 });
const CASEVAC_BLOOD_LOSS = 0.3;

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const r1 = (v) => Math.round(v * 10) / 10;
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;

function deepClone(v) {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(deepClone);
  if (v instanceof Date) return new Date(v.getTime());
  if (typeof v.next === "function" && typeof v.getState === "function") return createRng(v.getState().seed, v.getState().state, v.getState().calls);
  const out = {};
  for (const k of Object.keys(v)) {
    if (typeof v[k] === "function" || v[k] === undefined) continue;
    out[k] = deepClone(v[k]);
  }
  return out;
}

// ------------------------------------------------------------------ стороны

export function sideGroup(side) {
  const s = String(side ?? "").trim().toLowerCase();
  if (["zsu", "ua", "ukr", "ukraine", "blue", "friendly"].includes(s)) return "zsu";
  if (["rf", "rus", "russia", "red", "hostile"].includes(s)) return "rf";
  return s || null;
}

function sideRu(side) {
  const g = sideGroup(side);
  return g === "zsu" ? "ЗСУ" : g === "rf" ? "РФ" : String(side ?? "?");
}

function unitAlive(unit) {
  if (!unit || unit.destroyed === true || unit.alive === false) return false;
  const soldiers = Array.isArray(unit.soldiers) ? unit.soldiers : null;
  if (soldiers && soldiers.length) return soldiers.some((s) => !soldierDead(s));
  return true;
}

function soldierDead(s) {
  if (!s) return true;
  if (s.alive === false || s.dead === true) return true;
  const st = s.statuses || {};
  return st.casualtyStatus === "dead" || st.consciousness === "dead";
}

/**
 * Может ли игрок управлять подразделением: только живое подразделение стороны игрока.
 * Подразделения РФ для игрока ЗСУ неуправляемы всегда.
 */
export function isPlayerControllable(unit, playerSide = "zsu") {
  if (!unit || typeof unit !== "object") return false;
  const ps = sideGroup(playerSide ?? "zsu");
  if (!ps) return false;
  if (sideGroup(unit.side) !== ps) return false;
  return unitAlive(unit);
}

// ------------------------------------------------------------------ позиции

function posOf(p) {
  if (!p) return null;
  try {
    const d = describePosition(p);
    return { lat: d.lat, lon: d.lon, mgrs: d.mgrs, eastingM: d.utm.eastingM, northingM: d.utm.northingM, zone: d.utm.zone, hemisphere: d.utm.hemisphere };
  } catch {
    return null;
  }
}

function utmOf(p) {
  const u = toUtm(p);
  return { e: u.eastingM, n: u.northingM, zone: u.zone, hemisphere: u.hemisphere ?? "N" };
}

function fromUtm(e, n, zone, hemisphere) {
  const d = describePosition({ eastingM: e, northingM: n, zone, hemisphere });
  return { lat: d.lat, lon: d.lon, mgrs: d.mgrs, eastingM: d.utm.eastingM, northingM: d.utm.northingM };
}

function soldierPos(s, unit) {
  if (s?.position && typeof s.position.lat === "number") return s.position;
  if (s?.combatPosition && typeof s.combatPosition.lat === "number") return s.combatPosition;
  if (s?.physics?.pose && typeof s.physics.pose.lat === "number") return s.physics.pose;
  return unit?.position ?? null;
}

function setSoldierPosition(s, pos) {
  s.position = { lat: pos.lat, lon: pos.lon, mgrs: pos.mgrs };
  if (s.physics?.pose) {
    s.physics.pose.lat = pos.lat;
    s.physics.pose.lon = pos.lon;
    s.physics.pose.mgrs = pos.mgrs;
    if (s.physics.pose.utm) {
      s.physics.pose.utm.eastingM = pos.eastingM;
      s.physics.pose.utm.northingM = pos.northingM;
    }
  }
}

function setUnitPosition(unit, pos) {
  unit.position = { lat: pos.lat, lon: pos.lon };
  unit.mgrs = pos.mgrs;
  unit.utm = { eastingM: pos.eastingM, northingM: pos.northingM };
}

function ensureFormation(unit) {
  const anchor = posOf(unit.position ?? unit.mgrs);
  if (!anchor) return;
  if (!unit.position) unit.position = { lat: anchor.lat, lon: anchor.lon };
  if (!unit.mgrs) unit.mgrs = anchor.mgrs;
  for (const s of unit.soldiers || []) {
    if (!s) continue;
    if (s.formationOffset && Number.isFinite(s.formationOffset.eastM) && Number.isFinite(s.formationOffset.northM)) {
      if (!s.position) {
        const p = offsetMeters(anchor, s.formationOffset.eastM, s.formationOffset.northM);
        setSoldierPosition(s, { lat: p.lat, lon: p.lon, mgrs: p.mgrs, eastingM: p.utm.eastingM, northingM: p.utm.northingM });
      }
      continue;
    }
    const sp = posOf(soldierPos(s, unit)) ?? anchor;
    let de = 0; let dn = 0;
    try {
      const a = utmOf(anchor); const b = utmOf(sp);
      de = b.e - a.e; dn = b.n - a.n;
    } catch { /* keep zero */ }
    s.formationOffset = { eastM: r2(de), northM: r2(dn) };
    setSoldierPosition(s, sp);
  }
  // Солдаты сгенерированы вокруг якоря взвода, а не вокруг позиции отделения:
  // если центр строя далеко от подразделения, переносим строй к подразделению, сохраняя взаимное расположение.
  const live = (unit.soldiers || []).filter((s) => s && s.formationOffset);
  if (live.length) {
    const ce = live.reduce((a, s) => a + s.formationOffset.eastM, 0) / live.length;
    const cn = live.reduce((a, s) => a + s.formationOffset.northM, 0) / live.length;
    if (Math.hypot(ce, cn) > 40) {
      for (const s of live) {
        s.formationOffset = { eastM: r2(s.formationOffset.eastM - ce), northM: r2(s.formationOffset.northM - cn) };
      }
      placeSoldiersInFormation(unit);
    }
  }
}

function placeSoldiersInFormation(unit) {
  const anchor = posOf(unit.position);
  if (!anchor) return;
  for (const s of unit.soldiers || []) {
    if (!s || soldierDead(s)) continue;
    const off = s.formationOffset || { eastM: 0, northM: 0 };
    const p = offsetMeters(anchor, off.eastM || 0, off.northM || 0);
    setSoldierPosition(s, { lat: p.lat, lon: p.lon, mgrs: p.mgrs, eastingM: p.utm.eastingM, northingM: p.utm.northingM });
  }
}

// ------------------------------------------------------------------ журнал

function clockString(min) {
  const m = ((Math.round(min) % 1440) + 1440) % 1440;
  return String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
}

function parseClock(clock) {
  if (typeof clock === "number" && Number.isFinite(clock)) return clock;
  if (typeof clock === "string") {
    const m = /^(\d{1,2}):(\d{2})$/.exec(clock.trim());
    if (m) return Number(m[1]) * 60 + Number(m[2]);
  }
  return null;
}

function addLog(state, phase, entry, sink) {
  const rec = {
    turn: state.turn,
    time: typeof state.clock === "string" ? state.clock : clockString(state.clockMin ?? DEFAULT_START_CLOCK_MIN),
    simTimeMin: state.simTimeMin ?? 0,
    phase,
    unitId: entry.unitId ?? null,
    side: entry.side ?? null,
    category: entry.category ?? phase,
    text: entry.text,
    details: entry.details ?? null,
  };
  if (!Array.isArray(state.log)) state.log = [];
  state.log.push(rec);
  if (sink) sink.push(rec);
  return rec;
}

// ------------------------------------------------------------------ сезон и грунт

export function soilSeasonFor(season) {
  const s = String(season ?? "summer").trim().toLowerCase();
  if (["dry", "summer", "лето"].includes(s)) return "dry";
  if (["frozen", "winter", "зима", "мороз"].includes(s)) return "frozen";
  if (["wet_rasputitsa", "rasputitsa", "spring", "autumn", "fall", "весна", "осень", "распутица"].includes(s)) return "wet_rasputitsa";
  return "dry";
}

function moverClass(unit) {
  const prof = vehicleProfileOf(unit);
  if (!prof) return "infantry";
  if (prof === "btr80" || prof === "ural4320" || /btr|ural|truck|wheeled/.test(prof)) return "wheeled";
  return "tracked";
}

/**
 * Окружение для единой модели манёвра (src/maneuver_modes.js): сцена/препятствия,
 * сезон грунта, погода/состояние грунта и параметры маршрутизации из state.
 * Сезон приводится через soilSeasonFor, чтобы «spring»/«autumn» означали распутицу.
 */
function maneuverEnv(state, extra = {}) {
  const env = { ...sceneForPath(state) };
  const sc = state.scene && typeof state.scene === "object" ? state.scene : {};
  for (const k of ["bridges", "fords", "levelCrossings", "bounds", "cellM", "gait", "roadClass", "onRoad"]) {
    if (sc[k] !== undefined) env[k] = sc[k];
  }
  env.season = soilSeasonFor(state.season);
  if (state.weather !== undefined && state.weather !== null) env.weather = state.weather;
  if (state.ground !== undefined && state.ground !== null) env.ground = state.ground;
  if (state.groundState !== undefined && state.groundState !== null) env.groundState = state.groundState;
  if (state.maneuverEnv && typeof state.maneuverEnv === "object") Object.assign(env, state.maneuverEnv);
  return { ...env, ...extra };
}

function modeOf(unit) {
  return MANEUVER_MODES[unit?.maneuverMode] ?? MANEUVER_MODES.contact;
}

function unitFatigue(unit) {
  const live = (unit.soldiers || []).filter((s) => s && !soldierDead(s));
  if (!live.length) return typeof unit.fatigue === "number" ? unit.fatigue : 0;
  return live.reduce((a, s) => a + (s.statuses?.fatigue ?? 0), 0) / live.length;
}

// ------------------------------------------------------------------ создание состояния

function normalizeSoldierForUnit(s, unit) {
  if (!s.side) s.side = unit.side;
  if (!s.statuses) s.statuses = {};
  if (typeof s.statuses.suppression !== "number") s.statuses.suppression = 0;
  if (typeof s.statuses.fatigue !== "number") s.statuses.fatigue = 0;
  if (typeof s.statuses.morale !== "number") s.statuses.morale = 100;
}

function makeDefaultUnits(seed) {
  const zsuAnchor = { lat: 50.6025, lon: 30.1895 };
  const rfAnchor = { lat: 50.6052, lon: 30.1948 };
  const zsu = generatePlatoon({ side: "zsu", templateId: "mechanized_platoon", anchorMgrs: describePosition(zsuAnchor).mgrs, seed: (seed ^ 0x5a5a) >>> 0 });
  const rf = generatePlatoon({ side: "rf", templateId: "mechanized_platoon", anchorMgrs: describePosition(rfAnchor).mgrs, seed: (seed ^ 0xa5a5) >>> 0 });
  const mk = (id, name, shortName, side, anchor, soldiers) => ({
    id, name, shortName, side,
    position: { lat: anchor.lat, lon: anchor.lon },
    soldiers,
  });
  const zAll = zsu.soldiers || [];
  const by = (...ids) => zAll.filter((s) => ids.includes(s.squadId));
  const rAll = rf.soldiers || [];
  return [
    mk("zsu_1sq", "1-е отделение (ЗСУ)", "1-е отд.", "zsu", zsuAnchor, by("hq", "sq1")),
    mk("zsu_2sq", "2-е отделение (ЗСУ)", "2-е отд.", "zsu", offsetMeters(zsuAnchor, -220, 160), by("sq2")),
    mk("zsu_3sq", "3-е отделение (ЗСУ)", "3-е отд.", "zsu", offsetMeters(zsuAnchor, 220, -160), by("sq3")),
    mk("rf_1sq", "1-я штурмовая группа (РФ)", "1-я гр. РФ", "rf", rfAnchor, rAll.filter((s) => ["hq", "sq1"].includes(s.squadId))),
    mk("rf_2sq", "2-я штурмовая группа (РФ)", "2-я гр. РФ", "rf", offsetMeters(rfAnchor, 200, 120), rAll.filter((s) => s.squadId === "sq2")),
  ];
}

function initUnit(raw, state) {
  const u = deepClone(raw);
  u.side = sideGroup(u.side) ?? u.side;
  if (!Array.isArray(u.soldiers)) u.soldiers = Array.isArray(u.crew) ? u.crew : [];
  for (const s of u.soldiers) if (s) normalizeSoldierForUnit(s, u);
  if (!u.position && u.mgrs) {
    const p = posOf(u.mgrs);
    if (p) u.position = { lat: p.lat, lon: p.lon };
  }
  if (!u.position && u.soldiers.length) {
    const sp = posOf(soldierPos(u.soldiers[0], null));
    if (sp) u.position = { lat: sp.lat, lon: sp.lon };
  }
  const p = posOf(u.position);
  if (p) setUnitPosition(u, p);
  if (u.maneuverMode === undefined || !MANEUVER_MODES[u.maneuverMode]) u.maneuverMode = "contact";
  if (u.tacticalAction === undefined) u.tacticalAction = null;
  if (u.fireTargetId === undefined) u.fireTargetId = null;
  if (u.route === undefined) u.route = null;
  if (u.order === undefined) u.order = null;
  if (typeof u.suppression !== "number") u.suppression = 0;
  if (typeof u.morale !== "number") u.morale = 100;
  if (typeof u.fuelPct !== "number") u.fuelPct = moverClass(u) === "infantry" ? null : 100;
  if (!u.comms || typeof u.comms !== "object") u.comms = { status: "linked", linked: true, hqId: null, distanceM: null };
  if (!Array.isArray(u.detectedEnemyIds)) u.detectedEnemyIds = [];
  if (!Array.isArray(u.detectedBy)) u.detectedBy = [];
  u.underFireThisTurn = false;
  u.movedThisTurn = false;
  u.haltedBySop = null;
  ensureFormation(u);
  void state;
  return u;
}

/**
 * Создаёт сериализуемое состояние партии.
 * options: { seed, turn, turnDurationMin, season, startClock, playerSide, units, scene, terrain, hq, scenarioName }
 */
export function createGameState(options = {}) {
  const seed = Number.isFinite(options.seed) ? (options.seed >>> 0) : 20220224;
  const turnDurationMin = Number.isFinite(options.turnDurationMin) && options.turnDurationMin > 0 ? options.turnDurationMin : DEFAULT_TURN_MIN;
  const startClockMin = parseClock(options.startClock ?? options.clock) ?? DEFAULT_START_CLOCK_MIN;
  const turn = Number.isInteger(options.turn) && options.turn >= 0 ? options.turn : 1;
  const state = {
    engineVersion: TURN_ENGINE_VERSION,
    scenarioName: options.scenarioName ?? "Гостомель · AO (MGRS)",
    seed,
    rng: createRng(seed),
    turn,
    turnDurationMin,
    startClockMin,
    simTimeMin: 0,
    clockMin: startClockMin,
    clock: clockString(startClockMin),
    season: options.season ?? "summer",
    playerSide: sideGroup(options.playerSide ?? "zsu") ?? "zsu",
    units: [],
    hq: Array.isArray(options.hq) ? deepClone(options.hq) : [],
    scene: deepClone(options.scene ?? {}),
    terrain: deepClone(options.terrain ?? null),
    log: [],
    lastTurnReport: null,
    // --- Точки расширения для следующих волн (сериализуемые данные, без функций) ---
    // Персональное укрытие бойцов: soldierId -> "open"|"shell_hole"|"forest"|"building"|"trench"|"armor" и т.п.
    // Передаётся в src/squad_combat.js как context.coverBySoldierId (приоритет выше soldier.cover).
    coverBySoldierId: deepClone(options.coverBySoldierId ?? {}),
    // Очередь заявок на огневую поддержку / огонь с закрытых позиций (ОВгП):
    // [{ id, side, targetUnitId, kind, requestedTurn, ... }]. Обрабатывается хуком options.fireSupportHook в фазе огня.
    fireSupportQueue: Array.isArray(options.fireSupportQueue) ? deepClone(options.fireSupportQueue) : [],
    // Сводка морали по сторонам (обновляется в фазе 6).
    morale: { zsu: 100, rf: 100 },
    // Журнал вызовов хуков расширения за последний ход (для отладки/HUD).
    extensionLog: [],
  };
  const rawUnits = Array.isArray(options.units) ? options.units : makeDefaultUnits(seed);
  state.units = rawUnits.map((u) => initUnit(u, state));
  addLog(state, "init", {
    category: "система",
    text: "Партия создана: ход " + state.turn + ", " + state.clock + ", сезон «" + state.season + "» (грунт: " + soilSeasonFor(state.season) + "), подразделений: " + state.units.length + ".",
    details: { seed, turnDurationMin },
  });
  return state;
}

// ------------------------------------------------------------------ команды игрока

function findUnit(state, unitId) {
  return (state?.units || []).find((u) => u && u.id === unitId) ?? null;
}

function guardPlayer(state, unitId) {
  const unit = findUnit(state, unitId);
  if (!unit) return { ok: false, unit: null, error: "Подразделение «" + unitId + "» не найдено." };
  if (!isPlayerControllable(unit, state.playerSide ?? "zsu")) {
    const enemy = sideGroup(unit.side) !== sideGroup(state.playerSide ?? "zsu");
    return {
      ok: false,
      unit,
      error: enemy
        ? "Подразделение «" + (unit.name ?? unit.id) + "» (" + sideRu(unit.side) + ") не подчиняется игроку: управление отрядами противника запрещено."
        : "Подразделение «" + (unit.name ?? unit.id) + "» небоеспособно и не может получать приказы.",
    };
  }
  return { ok: true, unit };
}

function normalizeOrder(order) {
  if (typeof order === "string") {
    if (MANEUVER_MODES[order]) return { maneuverMode: order };
    if (TACTICAL_ACTIONS.includes(order)) return { tacticalAction: order };
    if (order === "hold" || order === "halt" || order === "stop") return { halt: true };
    return null;
  }
  if (order && typeof order === "object") return { ...order };
  return null;
}

/**
 * Приказ подразделению игрока.
 * order: режим манёвра ("fast" | "stealth" | "contact" | "assault" | "withdraw"),
 *        тактическое действие HUD, "hold", либо объект { maneuverMode, tacticalAction, fireTargetId, halt, holdFire }.
 */
export function setUnitOrder(state, unitId, order, options = {}) {
  const g = guardPlayer(state, unitId);
  if (!g.ok) return { ok: false, unitId, error: g.error };
  const o = normalizeOrder(order);
  if (!o) return { ok: false, unitId, error: "Неизвестный приказ: " + JSON.stringify(order) };
  if (o.maneuverMode !== undefined && o.maneuverMode !== null && !MANEUVER_MODES[o.maneuverMode]) {
    return { ok: false, unitId, error: "Неизвестный режим манёвра: " + o.maneuverMode };
  }
  if (o.tacticalAction !== undefined && o.tacticalAction !== null && !TACTICAL_ACTIONS.includes(o.tacticalAction)) {
    return { ok: false, unitId, error: "Неизвестное тактическое действие: " + o.tacticalAction };
  }
  if (o.fireTargetId !== undefined && o.fireTargetId !== null) {
    const ft = setUnitFireTarget(state, unitId, o.fireTargetId, options);
    if (!ft.ok) return ft;
  }
  const u = g.unit;
  if (o.maneuverMode) u.maneuverMode = o.maneuverMode;
  if (o.tacticalAction !== undefined) u.tacticalAction = o.tacticalAction;
  if (o.fireTargetId === null) u.fireTargetId = null;
  if (typeof o.holdFire === "boolean") u.holdFire = o.holdFire;
  if (o.halt === true) {
    u.route = null;
    u.etaMin = null;
    u.etaTurns = null;
  }
  u.order = {
    maneuverMode: u.maneuverMode,
    tacticalAction: u.tacticalAction ?? null,
    fireTargetId: u.fireTargetId ?? null,
    halt: o.halt === true,
    issuedTurn: state.turn,
    source: "player",
  };
  if (u.route && o.maneuverMode) {
    // recomputeEta сам перепланирует остаток, если route.maneuverMode отличается от нового режима.
    recomputeEta(state, u);
  }
  addLog(state, "command", {
    unitId: u.id, side: u.side, category: "приказ",
    text: (u.name ?? u.id) + ": приказ принят — режим «" + modeOf(u).labelRu + "»" + (u.tacticalAction ? ", действие «" + u.tacticalAction + "»" : "") + (o.halt ? ", остановка" : "") + ".",
    details: { ...u.order },
  });
  return { ok: true, unitId, order: { ...u.order } };
}

/** Назначить цель огня. Запрещено для подразделений противника и по своим. */
export function setUnitFireTarget(state, unitId, targetUnitId, options = {}) {
  void options;
  const g = guardPlayer(state, unitId);
  if (!g.ok) return { ok: false, unitId, error: g.error };
  const u = g.unit;
  if (targetUnitId === null || targetUnitId === undefined) {
    u.fireTargetId = null;
    return { ok: true, unitId, fireTargetId: null };
  }
  const t = findUnit(state, targetUnitId);
  if (!t) return { ok: false, unitId, error: "Цель «" + targetUnitId + "» не найдена." };
  if (t.id === u.id || sideGroup(t.side) === sideGroup(u.side)) {
    return { ok: false, unitId, error: "Нельзя назначить целью своё подразделение («" + (t.name ?? t.id) + "»)." };
  }
  if (!unitAlive(t)) return { ok: false, unitId, error: "Цель «" + (t.name ?? t.id) + "» уже выведена из строя." };
  u.fireTargetId = t.id;
  addLog(state, "command", {
    unitId: u.id, side: u.side, category: "приказ",
    text: (u.name ?? u.id) + ": назначена цель огня — " + (t.name ?? t.id) + ".",
    details: { fireTargetId: t.id },
  });
  return { ok: true, unitId, fireTargetId: t.id };
}

function sceneForPath(state) {
  const sc = state.scene && typeof state.scene === "object" ? state.scene : {};
  const out = {};
  for (const k of ["buildings", "fences", "rivers", "crossings", "railways", "coverAreas", "coverLines"]) {
    if (Array.isArray(sc[k])) out[k] = sc[k];
  }
  return out;
}

/**
 * Строит маршрут через единую модель src/maneuver_modes.js (planManeuverRoute) по цепочке точек.
 * Возвращает объект маршрута модели (points, distanceM, etaSec, fuelLiters, fatigueDelta, soilFactor...).
 */
function buildManeuverRoute(state, unit, waypointPositions, mode) {
  const env = maneuverEnv(state);
  const legs = [];
  let cur = unit.position;
  for (const wp of waypointPositions) {
    const plan = planManeuverRoute({ ...unit, position: cur }, wp, mode, env);
    if (!plan.found || !plan.points?.length) return { found: false, reason: plan.reason ?? "маршрут не найден" };
    legs.push(plan);
    cur = wp;
  }
  const first = legs[0];
  if (legs.length === 1) return { found: true, route: first };
  const points = [];
  for (const leg of legs) {
    const pts = leg.points;
    points.push(...(points.length ? pts.slice(1) : pts));
  }
  const sum = (k) => legs.reduce((acc, l) => acc + (Number(l[k]) || 0), 0);
  const distanceM = sum("distanceM");
  const etaSec = sum("etaSec");
  const route = {
    ...first,
    points,
    distanceM,
    etaSec,
    etaMinutes: etaSec / 60,
    fuelLiters: sum("fuelLiters"),
    fatigueDelta: sum("fatigueDelta"),
    effectiveSpeedMps: etaSec > 0 ? distanceM / etaSec : 0,
    legs: legs.map((l) => ({ distanceM: l.distanceM, etaSec: l.etaSec })),
  };
  return { found: true, route };
}

function remainingWaypoints(route) {
  const wps = Array.isArray(route.waypoints) ? route.waypoints : [];
  const done = route.waypointsReached ?? 0;
  return wps.slice(done);
}

/** Перепланирует остаток маршрута (например, после смены режима манёвра). */
function replanRemaining(state, unit) {
  const route = unit.route;
  if (!route) return;
  const rest = remainingWaypoints(route);
  if (!rest.length) return;
  const built = buildManeuverRoute(state, unit, rest, unit.maneuverMode);
  if (!built.found) return;
  route.maneuverRoute = built.route;
  route.points = built.route.points;
  route.maneuverMode = unit.maneuverMode;
}

function recomputeEta(state, unit) {
  const route = unit.route;
  if (!route || !route.maneuverRoute) {
    unit.etaMin = 0;
    unit.etaTurns = 0;
    if (route) { route.remainingM = 0; route.etaMin = 0; route.etaTurns = 0; }
    return;
  }
  if (route.maneuverMode !== unit.maneuverMode) replanRemaining(state, unit);
  const mr = route.maneuverRoute;
  const etaMin = Number.isFinite(mr.etaMinutes) ? mr.etaMinutes : (mr.etaSec ?? 0) / 60;
  route.remainingM = r1(mr.distanceM ?? 0);
  route.etaMin = r1(etaMin);
  route.etaTurns = Math.ceil(etaMin / state.turnDurationMin - 1e-9);
  route.points = mr.points;
  unit.etaMin = route.etaMin;
  unit.etaTurns = route.etaTurns;
}

/**
 * Маршрут для подразделения игрока.
 * waypoints: позиция или массив позиций ({lat, lon} | {mgrs} | MGRS-строка | UTM).
 * options.maneuverMode — режим манёвра на маршруте.
 */
export function setUnitRoute(state, unitId, waypoints, options = {}) {
  const g = guardPlayer(state, unitId);
  if (!g.ok) return { ok: false, unitId, error: g.error };
  const u = g.unit;
  const list = (Array.isArray(waypoints) ? waypoints : [waypoints]).filter(Boolean);
  if (!list.length) return { ok: false, unitId, error: "Маршрут пуст." };
  const wps = [];
  for (const w of list) {
    const p = posOf(w?.position ?? w);
    if (!p) return { ok: false, unitId, error: "Некорректная точка маршрута: " + JSON.stringify(w) };
    wps.push(p);
  }
  const mode = options.maneuverMode ?? options.mode ?? null;
  if (mode !== null && !MANEUVER_MODES[mode]) return { ok: false, unitId, error: "Неизвестный режим манёвра: " + mode };
  const planMode = mode ?? u.maneuverMode ?? "contact";
  const built = buildManeuverRoute(state, u, wps, planMode);
  if (!built.found) return { ok: false, unitId, error: "Маршрут невозможен: " + built.reason };
  if (mode) u.maneuverMode = mode;
  const mr = built.route;
  u.route = {
    waypoints: wps.map((p) => ({ lat: p.lat, lon: p.lon, mgrs: p.mgrs })),
    waypointsReached: 0,
    points: mr.points,
    nextIndex: 0,
    maneuverMode: u.maneuverMode,
    maneuverRoute: mr,
    totalM: r1(mr.distanceM),
    remainingM: 0,
    etaMin: 0,
    etaTurns: 0,
    plannedSpeedMps: mr.effectiveSpeedMps ?? null,
    soilFactor: mr.soilFactor ?? null,
    assignedTurn: state.turn,
  };
  recomputeEta(state, u);
  addLog(state, "command", {
    unitId: u.id, side: u.side, category: "маршрут",
    text: (u.name ?? u.id) + ": маршрут задан — " + Math.round(u.route.totalM) + " м до " + wps[wps.length - 1].mgrs + ", режим «" + modeOf(u).labelRu + "», ETA ≈ " + u.etaMin + " мин (" + u.etaTurns + " ход.).",
    details: { totalM: u.route.totalM, etaMin: u.etaMin, etaTurns: u.etaTurns, maneuverMode: u.maneuverMode },
  });
  return { ok: true, unitId, route: deepClone(u.route), etaMin: u.etaMin, etaTurns: u.etaTurns };
}

// ------------------------------------------------------------------ фазы хода

function hqListFor(state, side) {
  const g = sideGroup(side);
  const list = [];
  for (const h of state.hq || []) if (h && sideGroup(h.side) === g && h.position) list.push(h);
  for (const u of state.units || []) if (u && u.isHq && sideGroup(u.side) === g && unitAlive(u)) list.push(u);
  return list;
}

function phaseComms(state, sink) {
  const out = [];
  for (const u of state.units) {
    if (!unitAlive(u)) continue;
    const prev = u.comms?.status ?? "linked";
    const hqs = hqListFor(state, u.side).filter((h) => h.id !== u.id);
    let next;
    if (!hqs.length) {
      next = { status: "linked", linked: true, hqId: null, distanceM: null, implicit: true };
    } else {
      let best = null;
      for (const h of hqs) {
        const d = distanceMeters(u.position, h.position);
        if (!best || d < best.d) best = { h, d };
      }
      const range = hqs.find((h) => h === best.h)?.radioRangeM ?? COMMS_RANGE_M.radio;
      const status = best.d <= range ? "linked" : best.d <= range * (COMMS_RANGE_M.degraded / COMMS_RANGE_M.radio) ? "degraded" : "lost";
      next = { status, linked: status !== "lost", hqId: best.h.id ?? null, distanceM: r1(best.d), implicit: false };
    }
    u.comms = next;
    out.push({ unitId: u.id, status: next.status, distanceM: next.distanceM });
    if (prev !== next.status) {
      const ru = { linked: "устойчивая", degraded: "неустойчивая", lost: "потеряна" };
      addLog(state, "comms", {
        unitId: u.id, side: u.side, category: "связь",
        text: (u.name ?? u.id) + ": связь с КП — " + ru[next.status] + (next.distanceM != null ? " (" + Math.round(next.distanceM) + " м до КП)" : "") + ".",
        details: { from: prev, to: next.status },
      });
    }
  }
  return out;
}

function unitSuppression(unit) {
  const live = (unit.soldiers || []).filter((s) => s && !soldierDead(s));
  const personal = live.length ? Math.max(...live.map((s) => s.statuses?.suppression ?? 0)) : 0;
  return Math.max(unit.suppression ?? 0, personal);
}

function unitMorale(unit) {
  const live = (unit.soldiers || []).filter((s) => s && !soldierDead(s));
  const personal = live.length ? live.reduce((a, s) => a + (s.statuses?.morale ?? 100), 0) / live.length : 100;
  return Math.min(unit.morale ?? 100, personal);
}

function nearestDetectedEnemy(state, unit) {
  let best = null;
  for (const id of unit.detectedEnemyIds || []) {
    const e = findUnit(state, id);
    if (!e || !unitAlive(e)) continue;
    const d = distanceMeters(unit.position, e.position);
    if (!best || d < best.d) best = { e, d };
  }
  return best;
}

function phaseOrders(state, sink) {
  const out = [];
  for (const u of state.units) {
    if (!unitAlive(u)) continue;
    u.haltedBySop = null;
    const ai = sideGroup(u.side) !== sideGroup(state.playerSide ?? "zsu");
    // SOP противника: выбрать ближайшую обнаруженную цель, если своей нет.
    if (ai && !u.fireTargetId) {
      const near = nearestDetectedEnemy(state, u);
      if (near) {
        u.fireTargetId = near.e.id;
        addLog(state, "orders", { unitId: u.id, side: u.side, category: "SOP", text: (u.name ?? u.id) + " (SOP): выбрана цель — " + (near.e.name ?? near.e.id) + " (" + Math.round(near.d) + " м).", details: { fireTargetId: near.e.id } });
      }
    }
    if (u.comms?.status === "lost" && u.comms?.implicit === false) {
      u.haltedBySop = "нет связи с КП — выполняется последний приказ";
      addLog(state, "orders", { unitId: u.id, side: u.side, category: "SOP", text: (u.name ?? u.id) + ": нет связи с КП — продолжает выполнять последний полученный приказ." });
    }
    const sup = unitSuppression(u);
    const mor = unitMorale(u);
    if (sup >= SUPPRESSION_FIRE_THRESHOLD) {
      u.haltedBySop = "подавлено огнём — залегло в укрытие";
    } else if (mor <= MORALE_BREAK_THRESHOLD) {
      u.haltedBySop = "мораль сломлена — залегло";
    } else if (HOLD_ACTIONS.has(u.tacticalAction)) {
      u.haltedBySop = "тактическое действие «" + u.tacticalAction + "» — удерживает позицию";
    } else if (modeOf(u).haltOnContact && (u.detectedEnemyIds || []).some((id) => unitAlive(findUnit(state, id)))) {
      u.haltedBySop = "контакт с противником — остановка и изготовка к бою";
    }
    if (u.haltedBySop && u.route) {
      addLog(state, "orders", { unitId: u.id, side: u.side, category: "SOP", text: (u.name ?? u.id) + ": " + u.haltedBySop + "." });
    }
    out.push({ unitId: u.id, maneuverMode: u.maneuverMode, tacticalAction: u.tacticalAction ?? null, haltedBySop: u.haltedBySop, ai });
  }
  return out;
}

function syncSoldierPose(s) {
  const p = s?.position;
  if (!p || !s.physics?.pose) return;
  s.physics.pose.lat = p.lat;
  s.physics.pose.lon = p.lon;
  s.physics.pose.mgrs = p.mgrs;
  if (s.physics.pose.utm && p.utm) {
    s.physics.pose.utm.eastingM = p.utm.eastingM;
    s.physics.pose.utm.northingM = p.utm.northingM;
  }
}

function phaseMovement(state, sink) {
  const out = [];
  for (const u of state.units) {
    u.movedThisTurn = false;
    if (!unitAlive(u) || !u.route) continue;
    // Совместимость со старыми сохранениями: маршрут без объекта модели перепланируется.
    if (!u.route.maneuverRoute) {
      const rest = Array.isArray(u.route.waypoints) && u.route.waypoints.length ? u.route.waypoints : null;
      if (!rest) continue;
      const built = buildManeuverRoute(state, u, rest, u.maneuverMode ?? "contact");
      if (!built.found) continue;
      u.route.maneuverRoute = built.route;
      u.route.waypointsReached = 0;
    }
    if (u.route.maneuverMode !== u.maneuverMode) replanRemaining(state, u);
    if (u.haltedBySop) {
      recomputeEta(state, u);
      out.push({ unitId: u.id, movedM: 0, halted: u.haltedBySop });
      continue;
    }
    const mr = u.route.maneuverRoute;
    const mode = modeOf(u);
    const before = posOf(u.position);
    const step = stepUnitAlongRoute(u, mr, state.turnDurationMin, maneuverEnv(state));
    const after = posOf(u.position);
    if (after) {
      u.mgrs = after.mgrs;
      u.utm = { eastingM: after.eastingM, northingM: after.northingM };
    }
    const movedM = before && after ? distanceMeters(before, after) : (step.movedDistanceM ?? 0);
    if (movedM > 0.01) u.movedThisTurn = true;
    for (const s of u.soldiers || []) syncSoldierPose(s);

    // Усталость бойцов: прирост из модели манёвра (режим, грунт, погода уже учтены).
    const fatigueAdd = Number(step.fatigueAdded) || 0;
    if (fatigueAdd > 0) {
      for (const s of u.soldiers || []) {
        if (!s || soldierDead(s) || !s.statuses) continue;
        s.statuses.fatigue = r2(clamp((s.statuses.fatigue ?? 0) + fatigueAdd, 0, 100));
      }
    }
    const fuelL = Number(step.fuelUsedLiters) || 0;
    if (fuelL > 0) u.fuelUsedL = r2((u.fuelUsedL ?? 0) + fuelL);
    const speedMps = Number(mr.effectiveSpeedMps) || (mr.etaSec > 0 ? mr.distanceM / mr.etaSec : 0);
    u.lastMove = {
      movedM: r1(movedM),
      speedMps: r2(speedMps),
      soilFactor: mr.soilFactor ?? null,
      soilSeason: mr.season ?? soilSeasonFor(state.season),
      soilClass: mr.soilClass ?? null,
      groundState: mr.groundState ?? null,
      maneuverMode: u.maneuverMode,
      fatigueAdded: r2(fatigueAdd),
      fuelL: r2(fuelL),
      model: "maneuver_modes",
    };
    if (step.arrived) {
      u.route = null;
      u.etaMin = 0;
      u.etaTurns = 0;
      addLog(state, "movement", {
        unitId: u.id, side: u.side, category: "движение",
        text: (u.name ?? u.id) + ": пройдено " + Math.round(movedM) + " м в режиме «" + mode.labelRu + "», прибыло в " + u.mgrs + ".",
        details: { ...u.lastMove, mgrs: u.mgrs },
      }, sink);
    } else {
      u.route.maneuverRoute = step.remainingRoute ?? mr;
      recomputeEta(state, u);
      const sf = typeof mr.soilFactor === "number" ? mr.soilFactor : 1;
      const slow = sf < 0.8 ? " Грунт/погода (" + (mr.soilClass ?? "грунт") + ", " + (mr.groundState ?? mr.season ?? "") + ") снижает скорость: коэффициент " + r2(sf) + "." : "";
      addLog(state, "movement", {
        unitId: u.id, side: u.side, category: "движение",
        text: (u.name ?? u.id) + ": пройдено " + Math.round(movedM) + " м в режиме «" + mode.labelRu + "» (" + r2(speedMps) + " м/с), позиция " + u.mgrs + ", осталось " + Math.round(u.route.remainingM) + " м, ETA ≈ " + u.etaMin + " мин (" + u.etaTurns + " ход.)." + slow,
        details: { ...u.lastMove, remainingM: u.route.remainingM, etaMin: u.etaMin, etaTurns: u.etaTurns },
      }, sink);
    }
    out.push({ unitId: u.id, movedM: r1(movedM), arrived: Boolean(step.arrived), position: { lat: u.position.lat, lon: u.position.lon }, mgrs: u.mgrs, etaMin: u.etaMin, etaTurns: u.etaTurns, maneuverMode: u.maneuverMode, soilFactor: mr.soilFactor ?? null });
  }
  return out;
}

function losBetween(state, a, b) {
  try {
    const ctx = { obstacles: state.scene?.obstacles, losObstacles: state.scene?.losObstacles, scene: state.scene };
    const r = checkShooterLos(a.position, b.position, null, b, ctx);
    return Boolean(r.hasLOS);
  } catch {
    try {
      return Boolean(computeLineOfSight({ observer: a.position, target: b.position }).hasLOS);
    } catch {
      return true;
    }
  }
}

function phaseDetection(state, sink) {
  const out = [];
  const units = state.units.filter(unitAlive);
  for (const obs of units) {
    const prev = new Set(obs.detectedEnemyIds || []);
    const now = [];
    for (const tgt of units) {
      if (sideGroup(tgt.side) === sideGroup(obs.side)) continue;
      const d = distanceMeters(obs.position, tgt.position);
      const base = BASE_DETECT_RANGE_M[moverClass(tgt) === "infantry" ? "infantry" : "vehicle"];
      const tMode = modeOf(tgt);
      const moving = tgt.movedThisTurn ? 1.15 : 0.85;
      const obsMul = OBSERVER_RANGE_MUL[obs.tacticalAction] ?? 1;
      const range = base * tMode.stealth ** -1 * moving * obsMul * (moverClass(obs) === "infantry" ? 1 : 1.2);
      const los = d <= range ? losBetween(state, obs, tgt) : false;
      const detected = d <= range && los;
      if (detected) {
        now.push(tgt.id);
        if (!prev.has(tgt.id)) {
          addLog(state, "detection", {
            unitId: obs.id, side: obs.side, category: "обнаружение",
            text: (obs.name ?? obs.id) + " обнаружило " + (tgt.name ?? tgt.id) + " на дистанции " + Math.round(d) + " м (" + tgt.mgrs + ", режим цели «" + tMode.labelRu + "»).",
            details: { targetId: tgt.id, distanceM: r1(d), detectRangeM: r1(range), targetManeuverMode: tMode.id },
          });
        }
      } else if (prev.has(tgt.id)) {
        addLog(state, "detection", {
          unitId: obs.id, side: obs.side, category: "обнаружение",
          text: (obs.name ?? obs.id) + " потеряло контакт с " + (tgt.name ?? tgt.id) + (los || d > range ? " (вне дальности обнаружения)" : " (LOS перекрыта)") + ".",
          details: { targetId: tgt.id, distanceM: r1(d) },
        });
      }
      out.push({ observerId: obs.id, targetId: tgt.id, distanceM: r1(d), detectRangeM: r1(range), los, detected });
    }
    obs.detectedEnemyIds = now;
  }
  for (const t of units) t.detectedBy = units.filter((o) => (o.detectedEnemyIds || []).includes(t.id)).map((o) => o.id);
  return out;
}

function canAutoFire(unit) {
  const mode = modeOf(unit);
  if (!mode.autoFire) return false;
  if (unit.holdFire === true) return false;
  if (NO_AUTOFIRE_ACTIONS.has(unit.tacticalAction)) return false;
  return true;
}

function pairKey(a, b) { return [a, b].sort().join("|"); }

function phaseCombat(state, sink, options = {}) {
  const engagements = [];
  const engagedPairs = new Set();
  const underFire = new Set();
  const units = state.units.filter(unitAlive);
  const ctxBase = () => ({
    rng: state.rng,
    turn: state.turn,
    obstacles: state.scene?.obstacles,
    losObstacles: state.scene?.losObstacles,
    scene: state.scene,
    terrain: state.terrain ?? undefined,
    coverBySoldierId: state.coverBySoldierId && typeof state.coverBySoldierId === "object" ? state.coverBySoldierId : undefined,
    losByPair: state.losByPair && typeof state.losByPair === "object" ? state.losByPair : undefined,
  });

  const plans = [];
  for (const u of units) {
    let target = null;
    let explicit = false;
    if (u.fireTargetId) {
      const t = findUnit(state, u.fireTargetId);
      if (t && unitAlive(t) && sideGroup(t.side) !== sideGroup(u.side)) { target = t; explicit = true; }
      else if (!t || !unitAlive(t)) {
        addLog(state, "combat", { unitId: u.id, side: u.side, category: "огонь", text: (u.name ?? u.id) + ": назначенная цель выведена из строя или отсутствует — цель огня снята." });
        u.fireTargetId = null;
      }
    }
    if (!target && canAutoFire(u)) {
      const near = nearestDetectedEnemy(state, u);
      if (near) target = near.e;
    }
    if (!target) continue;
    const chk = canSquadEngage(u, target, ctxBase());
    if (!chk.ok) {
      if (explicit) {
        addLog(state, "combat", { unitId: u.id, side: u.side, category: "огонь", text: (u.name ?? u.id) + " не может вести огонь по " + (target.name ?? target.id) + ": " + chk.reason + ".", details: { targetId: target.id, rangeM: chk.rangeM } });
      }
      continue;
    }
    plans.push({ u, target, explicit, d: distanceMeters(u.position, target.position) });
  }
  // Сначала явные цели, затем по дистанции, затем по id — детерминированный порядок.
  plans.sort((a, b) => (Number(b.explicit) - Number(a.explicit)) || (a.d - b.d) || String(a.u.id).localeCompare(String(b.u.id)));

  for (const p of plans) {
    const key = pairKey(p.u.id, p.target.id);
    if (engagedPairs.has(key)) continue;
    if (!unitAlive(p.u) || !unitAlive(p.target)) continue;
    engagedPairs.add(key);
    const res = resolveSquadVolley(p.u, p.target, { ...ctxBase(), returnFire: true });
    underFire.add(p.target.id);
    const ret = res.returnFire;
    if (ret && (ret.shots?.length ?? 0) > 0) underFire.add(p.u.id);
    for (const le of res.logEntries || []) {
      addLog(state, "combat", { unitId: String(le.text || "").startsWith("Ответный огонь") ? p.target.id : p.u.id, side: String(le.text || "").startsWith("Ответный огонь") ? p.target.side : p.u.side, category: "огонь", text: le.text, details: { attackerId: p.u.id, targetId: p.target.id, returnFire: String(le.text || "").startsWith("Ответный огонь") } });
    }
    const wounds = (res.casualties || []).map((c) => ({ soldierId: c.victimId ?? c.soldierId ?? c.id ?? null, severity: c.severity ?? c.woundLevel ?? null, unitId: c.unitId ?? null }));
    engagements.push({
      attackerId: p.u.id,
      targetId: p.target.id,
      explicit: p.explicit,
      rangeM: res.rangeM ?? r1(p.d),
      returnFire: true,
      shots: res.shots?.length ?? 0,
      hits: res.hits ?? 0,
      returnShots: ret?.shots?.length ?? 0,
      returnHits: ret?.hits ?? 0,
      ammoSpent: res.ammoSpent ?? null,
      casualties: wounds,
      ok: res.ok,
    });
  }

  // Огневая поддержка / ОВгП (точка расширения для следующих волн).
  const fireSupport = runFireSupport(state, options, sink);

  // Спад подавления.
  const decay = [];
  for (const u of state.units) {
    const fired = underFire.has(u.id);
    u.underFireThisTurn = fired;
    const amount = fired ? SUPPRESSION_DECAY_UNDER_FIRE : SUPPRESSION_DECAY_IDLE;
    const before = unitSuppression(u);
    u.suppression = r2(Math.max(0, (u.suppression ?? 0) - amount));
    for (const s of u.soldiers || []) {
      if (!s?.statuses) continue;
      s.statuses.suppression = r2(Math.max(0, (s.statuses.suppression ?? 0) - amount));
    }
    const after = unitSuppression(u);
    if (before > 0) {
      decay.push({ unitId: u.id, before: r2(before), after: r2(after), underFire: fired });
      addLog(state, "combat", { unitId: u.id, side: u.side, category: "подавление", text: (u.name ?? u.id) + ": подавление " + r1(before) + " → " + r1(after) + (fired ? " (под огнём, медленный спад)" : " (вне огня)") + "." });
    }
  }
  return { engagements, fireSupport, suppressionDecay: decay };
}

/**
 * Точка расширения фазы огня: огневая поддержка / огонь с закрытых позиций.
 * options.fireSupportHook(state, { turn, queue, rng, log }) может разрешить заявки из state.fireSupportQueue
 * (индивидуально по бойцам, через src/squad_combat.js) и вернуть { resolvedIds?: string[], logEntries?: [{ text, unitId?, side? }], events?: [] }.
 * Без хука заявки остаются в очереди. Функции в состояние не записываются.
 */
function runFireSupport(state, options, sink) {
  if (!Array.isArray(state.fireSupportQueue)) state.fireSupportQueue = [];
  const queue = state.fireSupportQueue;
  const hook = typeof options?.fireSupportHook === "function" ? options.fireSupportHook : null;
  if (!hook) {
    if (queue.length) {
      addLog(state, "combat", { category: "огневая поддержка", text: "В очереди огневой поддержки " + queue.length + " заявк(и): обработчик не подключён, заявки сохранены.", details: { queued: queue.length } }, sink);
    }
    return { queued: queue.length, resolved: 0, handled: false, events: [] };
  }
  let res = null;
  try {
    res = hook(state, { turn: state.turn, queue, rng: state.rng, log: (text, extra = {}) => addLog(state, "combat", { category: "огневая поддержка", text, ...extra }, sink) });
  } catch (e) {
    addLog(state, "combat", { category: "огневая поддержка", text: "Ошибка обработчика огневой поддержки: " + (e?.message ?? e) }, sink);
    return { queued: queue.length, resolved: 0, handled: false, error: String(e?.message ?? e), events: [] };
  }
  const resolvedIds = Array.isArray(res?.resolvedIds) ? res.resolvedIds : null;
  let resolved = 0;
  if (resolvedIds) {
    const before = state.fireSupportQueue.length;
    state.fireSupportQueue = state.fireSupportQueue.filter((q) => !resolvedIds.includes(q?.id));
    resolved = before - state.fireSupportQueue.length;
  } else if (Array.isArray(res?.queue)) {
    resolved = Math.max(0, queue.length - res.queue.length);
    state.fireSupportQueue = res.queue;
  }
  for (const le of res?.logEntries || []) {
    addLog(state, "combat", { category: "огневая поддержка", unitId: le.unitId ?? null, side: le.side ?? null, text: typeof le === "string" ? le : le.text }, sink);
  }
  return { queued: state.fireSupportQueue.length, resolved, handled: true, events: Array.isArray(res?.events) ? res.events : [] };
}

// ------------------------------------------------------------------ TCCC

/**
 * Совместимость: старый формат soldier.tccc движка (плоский объект таймлайна с minute/wounds)
 * переносится в формат моста src/tccc_turn_bridge.js (soldier.tccc.casualty).
 */
function migrateLegacyTccc(s) {
  const t = s.tccc;
  if (!t || typeof t !== "object" || t.casualty || !Array.isArray(t.wounds)) return;
  const { timelineLength, stabilized, needsCasevac, ...flat } = t;
  void timelineLength; void stabilized; void needsCasevac;
  s.tccc = {
    version: 1,
    casualty: deepClone(flat),
    casevac: null,
    goldenHourWarningLogged: false,
    goldenHourExpiredLogged: false,
    partialAssistWasActive: false,
    lastTurnNumber: null,
    lastTurnMinutes: null,
  };
  if (typeof s.goldenHourElapsedMin !== "number" && typeof flat.minute === "number") s.goldenHourElapsedMin = flat.minute;
}

/** Зеркалит поля таймлайна моста на верхний уровень soldier.tccc (совместимость прежних читателей). */
function mirrorTcccFields(s, needs) {
  const c = s.tccc?.casualty;
  if (!c) return;
  const aided = (c.wounds || []).some((w) => w.ifakApplied || w.clsApplied);
  const stabilized = aided && (c.wounds || []).every((w) => w.bleedingControlled || w.clsApplied);
  s.tccc.minute = c.minute;
  s.tccc.bloodLoss = c.bloodLoss;
  s.tccc.shock = c.shock;
  s.tccc.alive = c.alive;
  s.tccc.wounds = deepClone(c.wounds || []);
  s.tccc.stabilized = Boolean(stabilized);
  s.tccc.needsCasevac = Boolean(needs);
  s.tccc.goldenHourElapsedMin = s.goldenHourElapsedMin ?? c.minute;
}

function phaseTccc(state, sink, options = {}) {
  const events = [];
  const dt = state.turnDurationMin;
  for (const u of state.units) {
    // Помощь по явному запросу (requestedCare) — через мост, до продвижения времени.
    for (const s of u.soldiers || []) {
      if (!s) continue;
      migrateLegacyTccc(s);
      const want = s.requestedCare ?? null;
      if (!want) continue;
      const mode = want === "cls_bag" ? "cls_bag" : want === "self_aid" ? "self_aid" : "buddy_aid";
      let r;
      try {
        r = applySoldierTcccCare(u, s.id, { mode, rng: state.rng, turnNumber: state.turn });
      } catch (e) {
        r = { ok: false, reason: String(e?.message ?? e), logEntries: [] };
      }
      if (r.ok) {
        s.requestedCare = null;
        const ev = { type: "care", soldierId: s.id, unitId: u.id, mode, minute: s.goldenHourElapsedMin ?? 0, goldenHourElapsedMin: s.goldenHourElapsedMin ?? 0 };
        events.push(ev);
      }
      for (const line of r.logEntries || []) {
        addLog(state, "tccc", { unitId: u.id, side: u.side, category: "медицина", text: line, details: { soldierId: s.id, minute: s.goldenHourElapsedMin ?? 0 } }, sink);
      }
    }

    const before = new Map();
    for (const s of u.soldiers || []) if (s) before.set(s.id, Boolean(s.needsCasevac));

    // Единая шкала времени TCCC: мост src/tccc_turn_bridge.js.
    const tr = advanceUnitTcccForTurn(u, { turnMinutes: dt, rng: state.rng, turnNumber: state.turn });
    const needSet = new Set(tr.needsCasevac || []);
    for (const ev of tr.events || []) {
      const s = (u.soldiers || []).find((x) => x && x.id === ev.soldierId);
      events.push({ ...ev, unitId: u.id, goldenHourElapsedMin: s?.goldenHourElapsedMin ?? ev.minute ?? null });
    }
    for (const line of tr.logEntries || []) {
      addLog(state, "tccc", { unitId: u.id, side: u.side, category: "медицина", text: line }, sink);
    }
    for (const s of u.soldiers || []) {
      if (!s || !s.tccc?.casualty) continue;
      const c = s.tccc.casualty;
      const wounded = Array.isArray(c.wounds) && c.wounds.length > 0;
      if (!wounded) continue;
      const sev = s.statuses?.woundLevel ?? "light";
      const needs = Boolean(c.alive) && !c.evacuated && (needSet.has(s.id) || c.bloodLoss >= CASEVAC_BLOOD_LOSS || sev !== "none");
      s.needsCasevac = needs;
      s.casevacPriority = !needs ? null : sev === "severe" || c.bloodLoss >= CASEVAC_BLOOD_LOSS ? "urgent" : sev === "moderate" ? "priority" : "routine";
      s.goldenHourRemainingMin = Math.max(0, GOLDEN_HOUR_MIN - c.minute);
      if (needs) s.statuses.evacRequired = true;
      if (needs && !before.get(s.id)) {
        const ev = { type: "casevac", soldierId: s.id, unitId: u.id, priority: s.casevacPriority, minute: c.minute, goldenHourElapsedMin: s.goldenHourElapsedMin ?? c.minute, goldenHourRemainingMin: s.goldenHourRemainingMin };
        events.push(ev);
        addLog(state, "tccc", { unitId: u.id, side: u.side, category: "эвакуация", text: (s.shortName ?? s.id) + ": требуется эвакуация CASEVAC (приоритет " + s.casevacPriority + "), с момента ранения " + (s.goldenHourElapsedMin ?? c.minute) + " мин, до конца «золотого часа» " + s.goldenHourRemainingMin + " мин.", details: ev }, sink);
      }
      mirrorTcccFields(s, needs);
    }

    // Мораль, усталость, снабжение.
    if (!unitAlive(u)) continue;
    const live = (u.soldiers || []).filter((s) => s && !soldierDead(s));
    const casualties = (u.soldiers || []).filter((s) => s && (soldierDead(s) || ["moderate", "severe"].includes(s.statuses?.woundLevel))).length;
    let moraleDelta = 0;
    if (u.underFireThisTurn) moraleDelta -= 2;
    moraleDelta -= Math.max(0, casualties - (u.lastCasualtyCount ?? 0)) * 4;
    if (!u.underFireThisTurn && !u.movedThisTurn) moraleDelta += 1;
    u.lastCasualtyCount = casualties;
    u.morale = r2(clamp((u.morale ?? 100) + moraleDelta, 0, 100));
    for (const s of live) {
      s.statuses.morale = r2(clamp((s.statuses.morale ?? 100) + moraleDelta, 0, 100));
      if (!u.movedThisTurn) s.statuses.fatigue = r2(Math.max(0, (s.statuses.fatigue ?? 0) - FATIGUE_RECOVERY_STATIONARY));
    }
    u.fatigue = r2(unitFatigue(u));
    if (moraleDelta !== 0) {
      addLog(state, "tccc", { unitId: u.id, side: u.side, category: "мораль", text: (u.name ?? u.id) + ": мораль " + (moraleDelta > 0 ? "+" : "") + moraleDelta + " → " + u.morale + ".", details: { moraleDelta } });
    }
    let ammoLeft = 0; let ammoMax = 0;
    for (const s of u.soldiers || []) {
      const store = s?.combat?.ammo;
      if (store && typeof store === "object") for (const k of Object.keys(store)) ammoLeft += store[k];
    }
    void ammoMax;
    if (ammoLeft || u.ammoRemaining !== undefined) u.ammoRemaining = ammoLeft;
  }
  // Сводка морали по сторонам + точка расширения морали.
  const moraleSummary = {};
  for (const side of ["zsu", "rf"]) {
    const us = state.units.filter((u) => sideGroup(u.side) === side && unitAlive(u));
    moraleSummary[side] = us.length ? r2(us.reduce((a, u) => a + (u.morale ?? 100), 0) / us.length) : 0;
  }
  state.morale = moraleSummary;
  if (typeof options?.moraleHook === "function") {
    try {
      options.moraleHook(state, { turn: state.turn, rng: state.rng });
    } catch (e) {
      addLog(state, "tccc", { category: "мораль", text: "Ошибка обработчика морали: " + (e?.message ?? e) }, sink);
    }
  }
  return events;
}

function worstOf(c) {
  const order = { light: 1, moderate: 2, severe: 3 };
  let w = 0;
  for (const x of c.wounds) w = Math.max(w, order[x.severity] ?? 0);
  return w === 3 ? "severe" : w === 2 ? "moderate" : "light";
}

function sevRu(s) { return s === "severe" ? "тяжёлое" : s === "moderate" ? "среднее" : "лёгкое"; }

// ------------------------------------------------------------------ ход

/**
 * Разрешает один ход в фиксированном порядке фаз. Состояние изменяется на месте и остаётся сериализуемым.
 */
/**
 * Разрешает один ход. options (не сохраняются в состоянии):
 *   fireSupportHook(state, { turn, queue, rng, log }) — огневая поддержка / ОВгП в фазе огня;
 *   moraleHook(state, { turn, rng }) — дополнительный расчёт морали в фазе 6.
 */
export function resolveTurn(state, options = {}) {
  if (!state || !Array.isArray(state.units)) throw new TypeError("resolveTurn: некорректное состояние");
  if (!state.rng || typeof state.rng.next !== "function") {
    const snap = state.rng && typeof state.rng === "object" ? state.rng : null;
    state.rng = snap && typeof snap._seed === "number" ? createRng(snap._seed, snap._state, snap._calls) : createRng(state.seed ?? 1);
  }
  if (!Number.isFinite(state.turnDurationMin) || state.turnDurationMin <= 0) state.turnDurationMin = DEFAULT_TURN_MIN;
  if (!Number.isFinite(state.startClockMin)) state.startClockMin = parseClock(state.clock) ?? DEFAULT_START_CLOCK_MIN;
  if (!Number.isFinite(state.simTimeMin)) state.simTimeMin = 0;
  for (const u of state.units) ensureFormation(u);

  const resolvingTurn = state.turn;
  const logEntries = [];
  const phases = [];
  const comms = phaseComms(state, logEntries);
  phases.push({ id: "comms", order: 1, labelRu: "Связь", results: comms });
  const orders = phaseOrders(state, logEntries);
  phases.push({ id: "orders", order: 2, labelRu: "Приказы и SOP", results: orders });
  const moved = phaseMovement(state, logEntries);
  phases.push({ id: "movement", order: 3, labelRu: "Движение", results: moved });
  const detection = phaseDetection(state, logEntries);
  phases.push({ id: "detection", order: 4, labelRu: "Обнаружение", results: detection });
  const combat = phaseCombat(state, logEntries, options);
  phases.push({ id: "combat", order: 5, labelRu: "Огонь", results: combat });
  const tccc = phaseTccc(state, logEntries, options);
  phases.push({ id: "tccc", order: 6, labelRu: "Медицина TCCC, мораль и снабжение", results: tccc });

  state.turn = resolvingTurn + 1;
  state.simTimeMin += state.turnDurationMin;
  state.clockMin = state.startClockMin + state.simTimeMin;
  state.clock = clockString(state.clockMin);

  const summary = "Ход " + resolvingTurn + " разрешён: перемещений " + moved.filter((m) => m.movedM > 0).length + ", огневых контактов " + combat.engagements.length + ", событий TCCC " + tccc.length + ".";
  addLog(state, "turn", { category: "ход", text: summary });
  const report = {
    turn: resolvingTurn,
    nextTurn: state.turn,
    simTimeMin: state.simTimeMin,
    clock: state.clock,
    phases,
    movedUnits: moved,
    engagements: combat.engagements,
    fireSupport: combat.fireSupport,
    suppressionDecay: combat.suppressionDecay,
    tcccEvents: tccc,
    logEntries,
    summary,
  };
  state.lastTurnReport = deepClone(report);
  void options;
  return report;
}

/** Снимок состояния без ссылок на функции — пригоден для сохранения. */
export function serializeGameState(state) {
  return deepClone(state);
}
