Warning: truncated output (original token count: 103166)
Total output lines: 8494

// src/turn_engine.js — Волны A+B+C: детерминированное ядро разрешения хода для MGRS-игры.
//
// Чистый ES-модуль без DOM. Все случайные исходы идут через детерминированный ГПСЧ state.rng.
//
// Порядок фаз хода (фиксированный, см. TURN_PHASES):
//   1. comms      — связь, РЭБ, блокировка приказов при потере связи, задержка донесений (Actual vs Known)
//   2. orders     — очередь приказов, честный ИИ-командир (viewFor из fow_istar), SOP
//   3. movement   — движение (maneuver_modes, DEM, грунты), инженерка (окапывание, мины, разминирование)
//   4. detection  — обнаружение, ISTAR-патрули БпЛА/РТР, FOW + NAI/TAI, слияние сенсоров и ghost-треки
//   5. combat     — огонь (DEM-укрытия, человек-в-человека, ответный огонь), ОВгП + КБР, спад подавления
//   6. tccc       — медицина TCCC (1× за ход), мораль, снабжение, 5 шкал Unit Entity, Победа, AAR

import { createRng } from "./rng.js";
import { sanitizeHigherHqState } from "./higher_hq_reserves.js";
import { serializeBattleTerrainRequest, createBattleTerrainEnv } from "./battle_terrain_online.js";
import { serializeBattleWeatherRequest, battleWeatherHour, battleWeatherEnvironment } from "./environment_weather.js";
import soilTrafficabilityParams from "../data/soil_trafficability_params.json" with { type: "json" };
import ENGINE_AREA_DEFAULTS from "../data/engine_area_defaults.json" with { type: "json" };
import { describePosition, distanceMeters, offsetMeters, toUtm, azimuthDeg, resolveHemisphere } from "./mgrs.js";
import {
  MANEUVER_MODES as MANEUVER_MODE_MODEL,
  planManeuverRoute,
  stepUnitAlongRoute,
  resolveGroundState,
  updateSoldiersWorldPositions,
  isSoldierAlive,
  worldPoint,
} from "./maneuver_modes.js";
import { computeLineOfSight } from "./physical_los.js";
import { generatePlatoon, refreshSoldierMedicalState, inflictWound } from "./soldier_model.js";
import {
  resolveSquadVolley,
  resolveSquadEngagement,
  canSquadEngage,
  checkShooterLos,
  vehicleProfileOf,
  weaponProfile,
  WEAPON_PROFILES,
  VEHICLE_ARMAMENT,
  shooterInability,
  SUPPRESSION_FIRE_THRESHOLD,
  MORALE_BREAK_THRESHOLD,
} from "./squad_combat.js";
import { GOLDEN_HOUR_MIN } from "./tccc_timeline.js";
import { advanceUnitTcccForTurn, applySoldierTcccCare } from "./tccc_turn_bridge.js";
import {
  createStabilizationPoint,
  createMedevacVehicle,
  createCasevacShuttleState,
  requestCasevac as shuttleRequestCasevac,
  stepCasevacShuttleTurn,
  normalizeShuttlePosition,
} from "./casevac_shuttle.js";
import {
  evaluateStateComms,
  issueOrderWithCommsCheck,
  createReportQueue,
  enqueueReport,
  deliverDueReports,
  buildKnownStateSnapshot,
  evaluateGnssJamming,
  bufferOfflineIntel,
  flushOfflineIntel,
} from "./comms_ew.js";
import { captureEnemyRadio, stepCapturedRadioTurn, getCapturedRadioIntel } from "./captured_radio.js";
import {
  createDoctrineNode,
  setDoctrineOverride,
  clearDoctrineOverride,
  resolveEffectiveDoctrine,
  canEngageByRoe,
  evaluateEmcon,
  shouldEngageOpportunityTarget,
  evaluateWra,
  rankTargetsByPriority,
  ROE_MODES,
} from "./doctrine_roe_wra.js";
import { stepVehicleFireTurn } from "./vehicle_damage_ballistics.js";
import { classifyVehicleState, transferCargoFromImmobilized, requestRepair, advanceRepair, recrewVehicle, crewLost, recrewCountFor } from "./vehicle_recovery.js";
import { syncLogisticsCarrierLosses, pickupImmobilizedCargo } from "./sandbox_logistics_network.js";
import { applyIndirectImpactToVehicle, getVehicleComponentModifiers } from "./combat_ballistics_bridge.js";
import { getActiveSmokeScreens, spawnLocalSmokeScreen } from "./smoke_registry.js";
import { submitFireMission, previewFireMission, resolveFireZonesTurn } from "./fire_mission_api.js";
import { planAiTurn, applyAiOrders, planAiFireSupport, applyAiFireSupport } from "./ai_commander.js";
import { createOrderQueue, enqueueOrder, cancelQueuedOrder, popDueOrders, readRouteModeOptions, clearRouteModeOptions, canonicalLegMode } from "./order_queue.js";
import { splitUnit, mergeNumericPool } from "./mission_planner.js";
import unitSplitParams from "../data/unit_split_params.json" with { type: "json" };
import { evaluateSopTurn, evaluateUnitSop } from "./sop_engine.js";
import sopParams from "../data/sop_params.json" with { type: "json" };
import directFireRules from "../data/direct_fire_rules.json" with { type: "json" };
import stateRetentionParams from "../data/state_retention_params.json" with { type: "json" };
import vehicleFireCasualtyParams from "../data/vehicle_fire_casualty_params.json" with { type: "json" };
import {
  createEngineeringState,
  startDigging,
  startSquadObstacle,
  hasEngineeringWork,
  evaluateObstacleTransit,
  stepEngineeringTurn,
  getFortificationCoverAt,
} from "./engineering.js";
import {
  createLocalTerrainEnv,
  findLocalDatasetForBbox,
  buildCombatEnvironmentForSquads,
  coverAt,
  createAoGridFrame,
  getActiveAoGridFrame,
  toAoGrid,
} from "./terrain_dem.js";
import {
  createIntelState,
  updateFogOfWar,
  buildIntelViewForSide,
  evaluateIstarZones,
  resolveOpticalIllumination,
  smokeTransmittanceAlong,
} from "./fow_istar.js";
import {
  createIstarTasksState,
  getUavObservers,
  stepIstarTasks,
  evaluateSigintTasks,
} from "./istar_tasks.js";
import {
  createSensorFusionState,
  addSensorContact,
  trackArtilleryShot,
  fuseSensorContacts,
  createContactTracker,
  trackContacts,
} from "./sensor_fusion.js";
import {
  createFireSupportState,
  getBattery,
  advanceFireSupportTurn,
} from "./fire_support.js";
import { updateMorale, getMoraleCombatModifiers } from "./morale.js";
import { createLogisticsState, stepSupplyRuns, executeResupply } from "./logistics_economy.js";
import { generateLogisticsRequests, isPlayerControlledSide, stepLogisticsRequestsTurn, cancelLogisticsTask } from "./logistics_task_queue.js";
import {
  validateCrossingBuild,
  startCrossingBuild,
  startCrossingDismantle,
  stepCrossingsTurn,
  enqueueUnitAtCrossing,
  getCrossingQueueEstimate,
  applyIndirectFireToCrossings,
  resolveEngineerUnitType,
  resolveCrossingPoint,
  CROSSING_RULES,
  listCrossingTypes,
  getCrossingTypeSpec,
  initMapCrossings,
  getKnownCrossingsForSide,
  setKnownMapCrossing,
  getActualCrossings,
} from "./engineering_crossings.js";
import { findFirstImpassableCrossing, isCrossingImpassable } from "./battle_terrain_water.js";
import { handleEvacCasualtiesTask, reconcileCancelledEvacTasks, consumeSteppedEvacVehicleIds, consumePendingEvacLog, getOpenEvacTaskAssetIds, hasToeLogisticsMedicalAssets } from "./evac_task_executor.js";
import { computeUnitEntities } from "./unit_entity.js";
import {
  createDoctrineState,
  updateDoctrineState,
  evaluateDoctrinalVictory,
  evaluateSandboxVictory,
  positionWithHemisphere,
} from "./victory.js";
import {
  createCausalityLog,
  recordCausalEvent,
} from "./aar_causality.js";
import { battleFrameOption, registerBattleTerrainEnv } from "./battle_grid_frame.js";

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
function buildSyncedManeuverMode(id, extras) {
  const m = MANEUVER_MODE_MODEL[id];
  return Object.freeze({
    id: m.id,
    labelRu: extras.labelRu,
    modelLabelRu: m.labelRu,
    speedMul: m.speedFactor,
    speedFactor: m.speedFactor,
    fatigueMul: Math.round(m.fatigueFactor * m.speedFactor * 100) / 100,
    fatigueFactor: m.fatigueFactor,
    fuelMul: m.fuelFactor,
    fuelFactor: m.fuelFactor,
    detectabilityFactor: m.detectabilityFactor,
    preferCover: m.preferCover,
    defaultFormation: m.defaultFormation,
    stealth: extras.stealth,
    exposure: extras.exposure,
    coverBonus: extras.coverBonus,
    autoFire: extras.autoFire,
    haltOnContact: extras.haltOnContact,
  });
}

export const MANEUVER_MODES = Object.freeze({
  fast: buildSyncedManeuverMode("fast", {
    labelRu: "Марш на скорости",
    stealth: 0.55, exposure: 1.8, coverBonus: 0,
    autoFire: true, haltOnContact: false,
  }),
  stealth: buildSyncedManeuverMode("stealth", {
    labelRu: "Скрытное движение",
    stealth: 1.8, exposure: 0.55, coverBonus: 0.3,
    autoFire: false, haltOnContact: false,
  }),
  contact: buildSyncedManeuverMode("contact", {
    labelRu: "Движение в предвидении встречного боя",
    stealth: 1.0, exposure: 1.0, coverBonus: 0.1,
    autoFire: true, haltOnContact: true,
  }),
  assault: buildSyncedManeuverMode("assault", {
    labelRu: "Штурм",
    stealth: 0.6, exposure: 1.65, coverBonus: 0,
    autoFire: true, haltOnContact: false,
  }),
  withdraw: buildSyncedManeuverMode("withdraw", {
    labelRu: "Отход",
    stealth: 0.85, exposure: 1.2, coverBonus: 0.05,
    autoFire: false, haltOnContact: false,
  }),
});

export const MANEUVER_MODE_IDS = Object.freeze(Object.keys(MANEUVER_MODES));

/** Тактические действия HUD (совпадают с TACTICAL_ACTIONS в ui/mgrs_app.js). */
export const TACTICAL_ACTIONS = Object.freeze([
  "attack_by_fire", "ambush", "support_by_fire", "defend", "assault", "block", "suppress", "recon", "withdraw", "advance_to_contact",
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
const RADIO_CAPTURE_CHANCE = 0.5;
const RADIO_POSITION_OCCUPATION_M = 25;

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const r1 = (v) => Math.round(v * 10) / 10;
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;

function deepClone(v) {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) {
    if (Object.getPrototypeOf(v) === Array.prototype && !Object.hasOwn(v, "constructor")) {
      const len = v.length;
      const out = new Array(len);
      for (let i = 0; i < len; i++) {
        if (!(i in v)) continue;
        const x = v[i];
        out[i] = (x === null || typeof x !== "object") ? x : deepClone(x);
      }
      return out;
    }
    return v.map(deepClone);
  }
  if (v instanceof Date) return new Date(v.getTime());
  if (typeof v.next === "function" && typeof v.getState === "function") return createRng(v.getState().seed, v.getState().state, v.getState().calls);
  const out = {};
  const keys = Object.keys(v);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const x = v[k];
    if (x !== null && typeof x === "object") out[k] = deepClone(x);
    else if (x !== undefined && typeof x !== "function") out[k] = x;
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

function sideRu(side, state = null) {
  const g = sideGroup(side);
  const prof = g && state?.sideProfiles?.[g];
  if (prof && typeof prof.labelRu === "string" && prof.labelRu.trim()) return prof.labelRu.trim();
  return g === "zsu" ? "ЗСУ" : g === "rf" ? "РФ" : String(side ?? "?");
}

function opposingSide(side) {
  const g = sideGroup(side);
  return g === "zsu" ? "rf" : g === "rf" ? "zsu" : null;
}

function sideController(state, side) {
  const g = sideGroup(side);
  if (!g) return "ai";
  const c = state?.controllers?.[g];
  if (c === "human" || c === "ai") return c;
  const pSide = sideGroup(state?.playerSide ?? "zsu") ?? "zsu";
  return g === pSide ? "human" : "ai";
}

function isSideHuman(state, side) {
  return sideController(state, side) === "human";
}

function isSideAi(state, side) {
  return sideController(state, side) === "ai";
}

function aiSidesForState(state) {
  if (state?.controllers && typeof state.controllers === "object") {
    const out = [];
    for (const s of ["zsu", "rf"]) {
      if (state.controllers[s] === "ai") out.push(s);
    }
    return out;
  }
  const pSide = sideGroup(state?.playerSide ?? "zsu") ?? "zsu";
  return [pSide === "zsu" ? "rf" : "zsu"];
}

/**
 * Живость подразделения — по бойцам и явному флагу гибели подразделения,
 * а не по прочности корпуса. Потеря машины (damageState.destroyed, vehicle.destroyed,
 * unit.vehicleLost, integrity корпуса, в том числе 0 после округления hullHp)
 * сама по себе не делает подразделение мёртвым.
 *
 * Чисто машинное подразделение (экипаж без спешиваемого десанта: все бойцы —
 * должности экипажа) небоеспособно, когда машина потеряна, даже если экипаж жив
 * и покинул машину: выжившие остаются бойцами, но это уже не танк.
 * Подразделение с десантом остаётся живой спешенной пехотой, пока есть живые бойцы.
 */
function unitAlive(unit) {
  if (!unit) return false;
  const soldiers = Array.isArray(unit.soldiers) ? unit.soldiers : null;
  const living = soldiers && soldiers.length ? soldiers.filter((s) => s && !soldierDead(s)) : null;
  if (living && living.length === 0) return false;
  const vehicleLost = vehicleLostState(unit);
  if (unit.destroyed === true || unit.alive === false) {
    // Флаг мог быть записан синхронизацией повреждений машины, а не гибелью подразделения.
    if (!(vehicleLost && living && living.length && !pureVehicleUnit(unit))) return false;
  }
  if (vehicleLost && pureVehicleUnit(unit)) return false;
  if (living) return living.length > 0;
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
  if (playerSide && typeof playerSide === "object") {
    return isSideHuman(playerSide, unit.side) && unitAlive(unit);
  }
  const ps = sideGroup(playerSide ?? "zsu");
  if (!ps) return false;
  if (sideGroup(unit.side) !== ps) return false;
  return unitAlive(unit);
}

// ------------------------------------------------------------------ позиции

function toUtmInFrame(p, frame = null, related = []) {
  return toUtm(positionWithHemisphere(p, frame, related));
}

function posOf(p, frame = null) {
  if (!p) return null;
  try {
    const d = describePosition(positionWithHemisphere(p, frame));
    return { lat: d.lat, lon: d.lon, mgrs: d.mgrs, eastingM: d.utm.eastingM, northingM: d.utm.northingM, zone: d.utm.zone, hemisphere: d.utm.hemisphere };
  } catch {
    return null;
  }
}

function utmOf(p, frame = null) {
  const u = toUtmInFrame(p, frame);
  return { e: u.eastingM, n: u.northingM, zone: u.zone, hemisphere: resolveHemisphere(u) };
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
    const sp = posOf(soldierPos(s, unit), anchor) ?? anchor;
    let de = 0; let dn = 0;
    try {
      const a = utmOf(anchor); const b = utmOf(sp, anchor);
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
  trimLiveLog(state);
  if (sink) sink.push(rec);
  return rec;
}

/** Кольцо живого журнала: не больше logMaxEntries последних записей (data/state_retention_params.json). */
function liveLogCap() {
  const n = Math.floor(Number(stateRetentionParams.logMaxEntries));
  return Number.isFinite(n) && n > 0 ? n : 6000;
}

function trimLiveLog(state) {
  if (!state || !Array.isArray(state.log)) return;
  const cap = liveLogCap();
  if (state.log.length > cap) state.log.splice(0, state.log.length - cap);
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

/**
 * Поля участков боевой местности для движения.
 * Застройка — зона землепользования, а не дома: планировщик считает env.buildings
 * непроходимыми препятствиями, поэтому полигоны застройки сюда не передаются.
 * Стоимость застройки уже входит в soilAt/surfaceAt (urban_light).
 */
function soilWetnessFactor(soilClass, groundState) {
  const table = soilTrafficabilityParams.factors ?? {};
  const row = table[soilClass] ?? table.default ?? {};
  const f = row[groundState];
  return typeof f === "number" && Number.isFinite(f) ? f : 1;
}

function wrapSoilAt(state, soilAt) {
  return (lat, lon) => {
    const v = soilAt(lat, lon);
    const weather = weatherForState(state);
    const ground = resolveGroundState({
      weather,
      ground: state.ground,
      groundState: state.groundState,
      season: state.season,
    });
    const factor = soilWetnessFactor(v && typeof v === "object" ? v.soilClass : null, ground.state);
    if (factor === 1 || v == null) return v;
    if (typeof v === "number") return v * factor;
    if (typeof v !== "object" || !v.trafficability) return v;
    const trafficability = {};
    for (const [season, row] of Object.entries(v.trafficability)) {
      if (!row || typeof row !== "object") { trafficability[season] = row; continue; }
      const scaled = {};
      for (const [k, n] of Object.entries(row)) scaled[k] = typeof n === "number" ? n * factor : n;
      trafficability[season] = scaled;
    }
    return { ...v, trafficability };
  };
}

function applyBattleAreaFields(state, env, battle) {
  if (typeof battle.soilAt === "function") env.soilAt = wrapSoilAt(state, battle.soilAt);
  if (typeof battle.surfaceAt === "function") env.surfaceAt = battle.surfaceAt;
  if (battle.landCoverRaster && !env.landCoverRaster) env.landCoverRaster = battle.landCoverRaster;
  const raster = env.landCoverRaster ?? battle.landCoverRaster;
  if (!raster) {
    if (Array.isArray(battle.forests) && battle.forests.length) env.forests = battle.forests;
    if (Array.isArray(battle.coverAreas) && battle.coverAreas.length && !env.coverAreas) env.coverAreas = battle.coverAreas;
    // env.buildings намеренно не копируется: застройка остаётся стоимостью, не препятствием.
    if (Array.isArray(battle.buildings) && battle.buildings.length) {
      env.builtUpAreas = battle.buildings;
    }
  } else if (Array.isArray(battle.coverAreas) && battle.coverAreas.length && !env.coverAreas) {
    const brush = battle.coverAreas.filter((a) => a && (a.cover === "brush" || a.kind === "brush"));
    if (brush.length) env.coverAreas = brush;
  }
}

function applyLocalLandCoverFields(state, env) {
  const local = getTerrainEnv(state);
  if (!local || !local.landCoverRaster) return;
  if (!env.landCoverRaster) env.landCoverRaster = local.landCoverRaster;
  if (Array.isArray(env.forests)) env.forests = [];
  if (Array.isArray(env.coverAreas)) {
    env.coverAreas = env.coverAreas.filter((a) => a && (a.cover === "brush" || a.kind === "brush"));
  }
  if (Array.isArray(env.buildings) && env.landCoverRaster) {
    // Застройка из полигонов сцены уже в растре локального набора либо не является стоимостью движения отдельно от растра.
    env.builtUpAreas = env.buildings;
    env.buildings = [];
  }
}

function maneuverEnv(state, extra = {}) {
  const env = { ...sceneForPath(state) };
  const sc = state.scene && typeof state.scene === "object" ? state.scene : {};
  for (const k of ["bridges", "fords", "levelCrossings", "bounds", "cellM", "gait", "roadClass", "onRoad"]) {
    if (sc[k] !== undefined) env[k] = sc[k];
  }
  env.season = soilSeasonFor(state.season);
  const weatherNow = weatherForState(state);
  if (weatherNow !== undefined && weatherNow !== null) env.weather = weatherNow;
  if (state.ground !== undefined && state.ground !== null) env.ground = state.ground;
  if (state.groundState !== undefined && state.groundState !== null) env.groundState = state.groundState;
  if (state.maneuverEnv && typeof state.maneuverEnv === "object") Object.assign(env, state.maneuverEnv);
  if (state.terrainRequest) {
    const battle = battleTerrainEnvFor(state);
    if (battle && Array.isArray(battle.roadSegments) && battle.roadSegments.length) env.roadSegments = battle.roadSegments;
    if (battle) applyBattleAreaFields(state, env, battle);
  } else {
    applyLocalLandCoverFields(state, env);
  }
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
  const zsuAnchor = { ...ENGINE_AREA_DEFAULTS.defaultUnitAnchors.zsu };
  const rfAnchor = { ...ENGINE_AREA_DEFAULTS.defaultUnitAnchors.rf };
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

function lacksUtmHemisphere(p, depth = 0) {
  if (!p || typeof p !== "object" || depth > 10) return false;
  if (p.utm && typeof p.utm === "object") {
    const u = p.utm;
    if (!u.utm && !u.pose && typeof u.eastingM === "number" && typeof u.northingM === "number" && u.zone !== undefined) {
      return u.hemisphere == null && typeof u.lat !== "number" && typeof p.lat !== "number" && typeof p.latitude !== "number";
    }
    return lacksUtmHemisphere(u, depth + 1);
  }
  if (p.pose && typeof p.pose === "object") return lacksUtmHemisphere(p.pose, depth + 1);
  return typeof p.eastingM === "number" && typeof p.northingM === "number" && p.zone !== undefined
    && p.hemisphere == null && typeof p.lat !== "number" && typeof p.latitude !== "number";
}

function initUnit(raw, state, context = null) {
  const u = deepClone(raw);
  u.side = sideGroup(u.side) ?? u.side;
  if (!Array.isArray(u.soldiers)) u.soldiers = Array.isArray(u.crew) ? u.crew : [];
  for (const s of u.soldiers) if (s) normalizeSoldierForUnit(s, u);
  const candidates = [u.position];
  for (const s of u.soldiers) {
    if (s) candidates.push(s.position, s.combatPosition);
  }
  if (candidates.some((c) => lacksUtmHemisphere(c))) {
    let frame = state ? statusAoFrame(state, null) : null;
    const related = [u.position, u.mgrs];
    for (const s of u.soldiers) if (s) related.push(s.position, s.combatPosition, s.mgrs);
    if (context) related.push(...context());
    for (const c of related) {
      if (frame) break;
      if (!c) continue;
      try {
        const known = toUtm(c);
        frame = { zone: known.zone, hemisphere: known.hemisphere };
      } catch { /* поиск другой опорной позиции */ }
    }
    if (frame) {
      if (lacksUtmHemisphere(u.position)) u.position = positionWithHemisphere(u.position, frame);
      for (const s of u.soldiers) {
        if (!s) continue;
        if (lacksUtmHemisphere(s.position)) s.position = positionWithHemisphere(s.position, frame);
        if (lacksUtmHemisphere(s.combatPosition)) s.combatPosition = positionWithHemisphere(s.combatPosition, frame);
      }
    }
  }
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
const _localDatasetTerrainEnvs = new Map();
const _flatTerrainEnvs = new WeakMap();

/**
 * Рельеф района боя, загруженный заранее (WARNO вызывает loadBattleTerrain до расстановки).
 * В состоянии хранится только state.terrainRequest: параметры запроса и хеши данных.
 * Среда боя подключается во время выполнения и хранится вне состояния в WeakMap.
 */
const battleTerrainEnvCache = new WeakMap();
const BATTLE_TERRAIN_PENDING_MESSAGE = "Местность боя ещё не загружена: перед продолжением загрузите и подключите её заново.";

function battleTerrainEnvFor(state) {
  if (!state?.terrainRequest || typeof state.terrainRequest !== "object") return null;
  const hit = battleTerrainEnvCache.get(state);
  return hit && hit.request === state.terrainRequest ? hit.env : null;
}

/** Запрос местности сохранён, но загруженные данные ещё не подключены. */
export function isBattleTerrainPending(state) {
  return Boolean(state?.terrainRequest && typeof state.terrainRequest === "object") && !battleTerrainEnvFor(state);
}

function stripManeuverBattleData(me) {
  if (!me || typeof me !== "object") return;
  delete me.roadSegments;
  delete me.battleTerrainRoads;
  delete me.elevationAt;
  delete me.terrainEnv;
  delete me.battleTerrain;
  delete me.battleTerrainEnv;
}

/**
 * Подключить заранее загруженный рельеф боя во время выполнения.
 * loaded = null снимает запрос и возвращает прежнее поведение.
 */
export function attachBattleTerrain(state, loaded) {
  if (!state || typeof state !== "object") throw new TypeError("attachBattleTerrain: требуется состояние партии");
  if (!loaded) {
    if (state.terrainRequest) stripManeuverBattleData(state.maneuverEnv);
    battleTerrainEnvCache.delete(state);
    delete state.terrainRequest;
    return { ok: true, attached: false };
  }
  let req = null, env = null;
  try {
    req = deepClone(serializeBattleTerrainRequest(loaded));
    if (req) env = createBattleTerrainEnv(loaded);
  } catch (err) {
    return { ok: false, attached: false, code: "BATTLE_TERRAIN_INVALID", error: err instanceof Error ? err.message : String(err) };
  }
  if (!req || !env) return { ok: false, attached: false };

  const comparable = (r) => {
    const { sources, ...rest } = r;
    return JSON.stringify(rest);
  };
  const same = Boolean(state.terrainRequest) && comparable(state.terrainRequest) === comparable(req);
  if (isBattleTerrainPending(state) && !same) {
    return {
      ok: false, attached: false, code: "BATTLE_TERRAIN_MISMATCH",
      error: "Загруженная местность не совпадает с сохранённым запросом боя.",
    };
  }
  stripManeuverBattleData(state.maneuverEnv);
  delete state._battleTerrainEnv;
  delete state.battleTerrainEnv;
  if (!same) state.terrainRequest = req;
  battleTerrainEnvCache.set(state, { request: state.terrainRequest, env });
  registerBattleTerrainEnv(state, env);
  initMapCrossingsIfPresent(state, env);
  return { ok: true, attached: true, roadSegments: env.roadSegments?.length ?? 0 };
}

function withRuntimeBattleTerrain(state, fn) {
  if (!state?.terrainRequest) return fn();
  const env = battleTerrainEnvFor(state);
  if (!env) return fn();
  const previous = Object.getOwnPropertyDescriptor(state, "battleTerrainEnv");
  Object.defineProperty(state, "battleTerrainEnv", { value: env, enumerable: false, configurable: true, writable: true });
  try {
    return fn();
  } finally {
    if (previous) Object.defineProperty(state, "battleTerrainEnv", previous);
    else delete state.battleTerrainEnv;
  }
}


/**
 * Онлайн-погода боя. В состоянии хранится только state.weatherRequest: параметры и хеш.
 * Почасовой ряд подключается во время выполнения и хранится вне состояния.
 * Если запрос есть, а данные не подключены, ход не отклоняется: действует встроенная погода state.weather.
 */
const battleWeatherCache = new WeakMap();

function battleWeatherLoadedFor(state) {
  if (!state?.weatherRequest || typeof state.weatherRequest !== "object") return null;
  const hit = battleWeatherCache.get(state);
  return hit && hit.request === state.weatherRequest ? hit.loaded : null;
}

/** Запрос погоды сохранён, но почасовые данные ещё не подключены. Ход при этом идёт на встроенной погоде. */
export function isBattleWeatherPending(state) {
  return Boolean(state?.weatherRequest && typeof state.weatherRequest === "object") && !battleWeatherLoadedFor(state);
}

function weatherForState(state) {
  const loaded = battleWeatherLoadedFor(state);
  if (!loaded || loaded.fallback || loaded.source === "builtin") return state?.weather ?? null;
  const hour = battleWeatherHour(loaded, state?.simTimeMin ?? 0);
  const env = battleWeatherEnvironment(hour);
  return env ?? state?.weather ?? null;
}

/**
 * Подключить загруженную погоду боя. loaded = null снимает погоду.
 * Встроенный откат сохраняет запрос, но не подменяет state.weather.
 */
export function attachBattleWeather(state, loaded) {
  if (!state || typeof state !== "object") throw new TypeError("attachBattleWeather: требуется состояние партии");
  if (!loaded) {
    battleWeatherCache.delete(state);
    delete state.weatherRequest;
    return { ok: true, attached: false };
  }
  let req = null;
  try {
    req = deepClone(serializeBattleWeatherRequest(loaded));
  } catch (err) {
    return { ok: false, attached: false, code: "BATTLE_WEATHER_INVALID", error: err instanceof Error ? err.message : String(err) };
  }
  if (!req) return { ok: false, attached: false };
  const pending = isBattleWeatherPending(state);
  const same = Boolean(state.weatherRequest) && state.weatherRequest.timelineHash === req.timelineHash
    && state.weatherRequest.startIso === req.startIso
    && state.weatherRequest.lat === req.lat && state.weatherRequest.lon === req.lon
    && state.weatherRequest.hours === req.hours;
  // Расхождение хеша сообщает restoreBattleWeather; подключение новых данных разрешено.
  if (!same) state.weatherRequest = req;
  battleWeatherCache.set(state, { request: state.weatherRequest, loaded });
  const online = loaded.source === "online" && !loaded.fallback && Array.isArray(loaded.hours) && loaded.hours.length > 0;
  return { ok: true, attached: online, fallback: !online, labelRu: loaded.labelRu ?? null, pending: false };
}

function aoReferencePoint(state) {
  const candidates = [
    state?.doctrineConfig?.aoCenter,
    state?.doctrineConfig?.ao?.center,
    state?.ao?.center,
    state?.ao,
  ];
  for (const c of candidates) {
    if (!c) continue;
    try {
      const d = describePosition(positionWithHemisphere(c));
      if (Number.isFinite(d.lat) && Number.isFinite(d.lon)) return { lat: d.lat, lon: d.lon };
    } catch { /* следующая опора */ }
  }
  const units = Array.isArray(state?.initialUnits) && state.initialUnits.length ? state.initialUnits : (state?.units || []);
  let lat = 0, lon = 0, n = 0;
  for (const u of units) {
    const p = u?.position ?? u?.mgrs;
    if (!p) continue;
    try {
      const d = describePosition(positionWithHemisphere(p));
      lat += d.lat; lon += d.lon; n++;
    } catch { /* позиция не разобрана */ }
  }
  return n ? { lat: lat / n, lon: lon / n } : null;
}

function localDatasetTerrainEnv(id) {
  let env = _localDatasetTerrainEnvs.get(id);
  if (!env) {
    env = createLocalTerrainEnv(id);
    _localDatasetTerrainEnvs.set(id, env);
  }
  return env;
}

function terrainAoBbox(state) {
  const p = aoReferencePoint(state);
  if (p) return { latMin: p.lat, latMax: p.lat, lonMin: p.lon, lonMax: p.lon };
  for (const b of [state?.doctrineConfig?.ao?.bbox, state?.ao?.bbox, state?.ao, state?.terrainRequest?.bbox]) {
    if (b && typeof b === "object"
        && [b.latMin, b.latMax, b.lonMin, b.lonMax].every((v) => Number.isFinite(v))
        && b.latMin <= b.latMax && b.lonMin <= b.lonMax) {
      return { latMin: b.latMin, latMax: b.latMax, lonMin: b.lonMin, lonMax: b.lonMax };
    }
  }
  return null;
}

function flatTerrainEnv(state, bbox) {
  const key = [bbox.latMin, bbox.latMax, bbox.lonMin, bbox.lonMax].join(",");
  const cacheable = Boolean(state && typeof state === "object");
  if (cacheable) {
    const hit = _flatTerrainEnvs.get(state);
    if (hit && hit.key === key) return hit.env;
  }
  const env = createLocalTerrainEnv(bbox);
  if (cacheable) _flatTerrainEnvs.set(state, { key, env });
  return env;
}

function getTerrainEnv(state, options = {}) {
  if (options?.terrainEnv && typeof options.terrainEnv.elevationAt === "function") return options.terrainEnv;
  const battle = battleTerrainEnvFor(state);
  if (battle) return battle;
  if (state?.useTerrainDem === false) return null;
  if (ENGINE_AREA_DEFAULTS.defaultTerrain !== "builtin_area_dem") return null;
  const bbox = terrainAoBbox(state);
  if (!bbox) return localDatasetTerrainEnv(ENGINE_AREA_DEFAULTS.defaultLocalTerrainDatasetId);
  const dataset = findLocalDatasetForBbox(bbox);
  if (dataset) {
    return localDatasetTerrainEnv(dataset.id);
  }
  return flatTerrainEnv(state, bbox);
}

function noteUnloadedTerrain(state, terrainEnv, sink) {
  const relief = terrainEnv?.reliefStatus;
  if (!relief || relief.loaded !== false) return;
  const labelRu = relief.labelRu;
  if (state.terrainStatus?.loaded === relief.loaded && state.terrainStatus?.labelRu === labelRu) return;
  state.terrainStatus = { loaded: relief.loaded, labelRu };
  addLog(state, "turn", { category: "местность", text: labelRu }, sink);
}

function ensureWaveBCState(state) {
  const seed = Number.isFinite(state.seed) ? state.seed : 1;
  const turn = Number.isFinite(state.turn) ? state.turn : 1;
  const turnDurationMin = Number.isFinite(state.turnDurationMin) && state.turnDurationMin > 0 ? state.turnDurationMin : DEFAULT_TURN_MIN;
  if (state.aiEnabled === undefined) state.aiEnabled = true;
  if (!Array.isArray(state.ewJammers)) state.ewJammers = [];
  if (!state.commsReports || typeof state.commsReports !== "object") state.commsReports = createReportQueue();
  if (!state.orderQueue || typeof state.orderQueue !== "object") state.orderQueue = createOrderQueue({ meta: { seed } });
  if (!Array.isArray(state.sopDecisions)) state.sopDecisions = [];
  if (!state.engineering || typeof state.engineering !== "object") {
    state.engineering = createEngineeringState({ seed, turn, season: soilSeasonFor(state.season ?? "summer") });
  }
  if (!state.intel || typeof state.intel !== "object" || !state.intel.contacts) {
    state.intel = createIntelState({ seed, turn: 0 });
  }
  if (!state.istarTasks || typeof state.istarTasks !== "object") {
    state.istarTasks = createIstarTasksState({ seed, turn });
  }
  if (!state.sensorFusion || typeof state.sensorFusion !== "object") {
    state.sensorFusion = createSensorFusionState({ seed, turn });
  }
  if (!state.contactTracker || typeof state.contactTracker !== "object") {
    state.contactTracker = createContactTracker({ turn });
  }
  if (!Array.isArray(state.cbrRadars)) state.cbrRadars = [];
  if (!state.fireSupport || typeof state.fireSupport !== "object") {
    state.fireSupport = createFireSupportState({ seed, turn: Math.max(0, turn - 1), turnMinutes: turnDurationMin });
  } else if (!Number.isFinite(state.fireSupport.turnMinutes) || state.fireSupport.turnMinutes <= 0) {
    state.fireSupport.turnMinutes = turnDurationMin;
  }
  if (!state.logistics || typeof state.logistics !== "object") {
    state.logistics = createLogisticsState({ seed });
  }
  if (state.doctrineConfig && !state.doctrineState) {
    state.doctrineState = createDoctrineState(state.doctrineConfig);
  }
  if (!Array.isArray(state.initialUnits) || !state.initialUnits.length) {
    state.initialUnits = deepClone(state.units || []);
    compactInitialUnits(state);
  }
  if (!state.unitEntities || typeof state.unitEntities !== "object") state.unitEntities = {};
  if (!state.aar || typeof state.aar !== "object" || !Array.isArray(state.aar.events)) {
    state.aar = createCausalityLog({ battleId: "battle_" + seed, playerSide: sideGroup(state.playerSide ?? "zsu") ?? "zsu" });
  }
  if (!Array.isArray(state.log)) state.log = [];
}

function recordAar(state, event) {
  if (!state?.aar) return null;
  try {
    const r = recordCausalEvent(state.aar, {
      turn: state.turn,
      minute: state.simTimeMin ?? 0,
      ...event,
    });
    return r?.ok ? r.event : null;
  } catch {
    return null;
  }
}

export function createGameState(options = {}) {
  const seed = Number.isFinite(options.seed) ? Math.floor(options.seed) : 20220224;
  const turn = Number.isFinite(options.turn) ? Math.floor(options.turn) : 1;
  const turnDurationMin = Number.isFinite(options.turnDurationMin) && options.turnDurationMin > 0 ? options.turnDurationMin : DEFAULT_TURN_MIN;
  const startClockMin = Number.isFinite(options.startClockMin) ? options.startClockMin : (parseClock(options.clock) ?? DEFAULT_START_CLOCK_MIN);
  const season = options.season ?? "summer";
  const playerSide = sideGroup(options.playerSide ?? "zsu") ?? "zsu";
  const state = {
    version: TURN_ENGINE_VERSION,
    seed,
    rng: createRng(seed),
    turn,
    turnDurationMin,
    startClockMin,
    simTimeMin: 0,
    clockMin: startClockMin,
    clock: clockString(startClockMin),
    season,
    weather: options.weather ?? null,
    light: options.light ?? "day",
    playerSide,
    aiEnabled: options.aiEnabled !== false,
    ...(options.controllers ? { controllers: deepClone(options.controllers) } : {}),
    ...(options.sideProfiles ? { sideProfiles: deepClone(options.sideProfiles) } : {}),
    ...(options.sideTasks ? { sideTasks: deepClone(options.sideTasks) } : {}),
    ...(options.sandboxVictory ? { sandboxVictory: deepClone(options.sandboxVictory) } : {}),
    useTerrainDem: options.useTerrainDem !== false,
    units: [],
    hq: Array.isArray(options.hq) ? deepClone(options.hq) : [],
    ewJammers: Array.isArray(options.ewJammers) ? deepClone(options.ewJammers) : [],
    commsNetwork: options.commsNetwork ? deepClone(options.commsNetwork) : null,
    commsReports: options.commsReports ? deepClone(options.commsReports) : createReportQueue(),
    knownState: null,
    orderQueue: options.orderQueue ? deepClone(options.orderQueue) : createOrderQueue({ meta: { seed } }),
    sopDecisions: [],
    engineering: options.engineering ? deepClone(options.engineering) : createEngineeringState({ seed, turn, season: soilSeasonFor(season) }),
    intel: options.intel ? deepClone(options.intel) : createIntelState({ seed, turn: 0 }),
    intelViews: { zsu: null, rf: null },
    istarTasks: options.istarTasks ? deepClone(options.istarTasks) : createIstarTasksState({ seed, turn }),
    sensorFusion: options.sensorFusion ? deepClone(options.sensorFusion) : createSensorFusionState({ seed, turn }),
    contactTracker: options.contactTracker ? deepClone(options.contactTracker) : createContactTracker({ turn }),
    cbrRadars: Array.isArray(options.cbrRadars) ? deepClone(options.cbrRadars) : [],
    fireSupport: options.fireSupport ? deepClone(options.fireSupport) : createFireSupportState({ seed, turn: Math.max(0, turn - 1), turnMinutes: turnDurationMin }),
    fireZones: options.fireZones ? deepClone(options.fireZones) : null,
    doctrines: options.doctrines ? deepClone(options.doctrines) : {},
    logistics: options.logistics ? deepClone(options.logistics) : createLogisticsState({ seed }),
    doctrineConfig: options.doctrineConfig ? deepClone(options.doctrineConfig) : null,
    doctrineState: options.doctrineState ? deepClone(options.doctrineState) : (options.doctrineConfig ? createDoctrineState(options.doctrineConfig) : null),
    initialUnits: [],
    victory: null,
    unitEntities: {},
    aar: options.aar ? deepClone(options.aar) : createCausalityLog({ battleId: options.battleId ?? ("battle_" + seed), playerSide }),
    scene: deepClone(options.scene ?? {}),
    terrain: deepClone(options.terrain ?? null),
    log: [],
    lastTurnReport: null,
    coverBySoldierId: deepClone(options.coverBySoldierId ?? {}),
    fireSupportQueue: Array.isArray(options.fireSupportQueue) ? deepClone(options.fireSupportQueue) : [],
    morale: { zsu: 100, rf: 100 },
    moraleStates: {},
    extensionLog: [],
  };
  const rawUnits = Array.isArray(options.units) ? options.units : makeDefaultUnits(seed);
  if (options.battleTerrain) attachBattleTerrain(state, options.battleTerrain);
  else if (options.terrainRequest && typeof options.terrainRequest === "object") state.terrainRequest = deepClone(options.terrainRequest);
  else initMapCrossingsIfPresent(state, explicitMapCrossingTerrain(state));
  if (options.battleWeather) attachBattleWeather(state, options.battleWeather);
  else if (options.weatherRequest && typeof options.weatherRequest === "object") state.weatherRequest = deepClone(options.weatherRequest);
  let initialCoordinateContext = null;
  state.units = rawUnits.map((u) => initUnit(u, state, () => {
    if (!initialCoordinateContext) initialCoordinateContext = rawUnits.map((x) => x?.position ?? x?.mgrs).filter(Boolean);
    return initialCoordinateContext;
  }));
  applyInitialMountPosture(state, options);
  state.initialUnits = deepClone(state.units);
  compactInitialUnits(state);
  state.events = [];
  state.casevac = createEmptyCasevac(state);
  linkCasevacUnits(state);
  addLog(state, "init", {
    category: "система",
    text: "Партия создана: ход " + state.turn + ", " + state.clock + ", сезон «" + state.season + "» (грунт: " + soilSeasonFor(state.season) + "), подразделений: " + state.units.length + ".",
    details: { seed, turnDurationMin },
  });
  return state;
}

// ------------------------------------------------------------------ челночный CASEVAC (src/casevac_shuttle.js)
//
// Кнопка CASEVAC — заявка на подъезд штатной эвакуационной машины к штатному
// медицинскому пункту. Заявка не эвакуирует и не лечит: золотой час тикает, пока
// раненый не выгружен на стабпункте. Таймлайн раненых под управлением челнока
// продвигает stepCasevacShuttleTurn; мост tccc_turn_bridge их пропускает (1× за ход).

const CASEVAC_ENEMY_FIRE_RADIUS_M = 250;

function casevacUnitsArray(state) {
  return Array.isArray(state?.units) ? state.units : [];
}

/** Привязывает челночное состояние к актуальным подразделениям мира (после загрузки ссылки расходятся). */
function linkCasevacUnits(state) {
  if (state?.casevac && typeof state.casevac === "object") {
    // Runtime alias of state.units. Non-enumerable so JSON.stringify(live state) does not
    // write a second full copy of every unit and soldier. serializeGameState also drops it.
    Object.defineProperty(state.casevac, "units", {
      value: casevacUnitsArray(state),
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }
  return state?.casevac ?? null;
}

const INITIAL_SOLDIER_KEEP = ["id", "alive", "status", "side", "ammo", "personalAmmo", "rounds", "ammoStart", "startingAmmo", "initialAmmo", "ammoInitial"];

function compactInitialSoldier(s) {
  if (!s || typeof s !== "object") return s;
  const out = {};
  for (const k of INITIAL_SOLDIER_KEEP) {
    if (s[k] !== undefined) out[k] = s[k];
  }
  if (s.medical && typeof s.medical === "object" && s.medical.deceased !== undefined) out.medical = { deceased: s.medical.deceased };
  if (s.equipment && typeof s.equipment === "object" && s.equipment.ammo !== undefined) out.equipment = { ammo: s.equipment.ammo };
  if (s.loadout && typeof s.loadout === "object" && s.loadout.ammo !== undefined) out.loadout = { ammo: s.loadout.ammo };
  if (s.combat && typeof s.combat === "object") out.combat = s.combat;
  return out;
}

function compactInitialUnit(u) {
  if (!u || typeof u !== "object") return u;
  for (const key of ["soldiers", "roster"]) {
    if (Array.isArray(u[key])) u[key] = u[key].map(compactInitialSoldier);
  }
  if (Array.isArray(u.personnel)) u.personnel = u.personnel.map(compactInitialSoldier);
  return u;
}

/** Drop duplicated soldier bodies from the initial-unit copy; keep ids and fields read by victory, AAR and AI. */
export function compactInitialUnits(state) {
  if (!state || !Array.isArray(state.initialUnits)) return;
  for (const u of state.initialUnits) compactInitialUnit(u);
}

/** После загрузки: casevac.units и vehicle.damageState снова ссылаются на подразделения и каноническое состояние повреждений. */
function relinkLoadedState(state) {
  ensureLogisticsBySide(state);
  if (!state || typeof state !== "object") return;
  dropLegacyRepairDispatch(state);
  if (state.casevac && typeof state.casevac === "object") {
    dropLegacyDefaultCasevac(state);
    linkCasevacUnits(state);
  }
  compactInitialUnits(state);
  for (const u of state.units || []) {
    if (!u || typeof u !== "object") continue;
    if (u.vehicle && typeof u.vehicle === "object" && u.vehicle !== u) {
      if (u.damageState && typeof u.damageState === "object" && u.vehicle.damageState !== u.damageState) u.vehicle.damageState = u.damageState;
    }
    compactDamageCrew(u.damageState);
    if (u.vehicle && u.vehicle !== u) compactDamageCrew(u.vehicle.damageState);
  }
}

function compactDamageCrew(ds) {
  if (!ds || typeof ds !== "object" || !Array.isArray(ds.crew)) return;
  ds.crew = ds.crew.map((m) => (m && typeof m === "object" ? (m.id ?? null) : m));
}

function crewRecordsForDamage(unit, ds) {
  const crew = ds?.crew ?? unit?.crew;
  if (!Array.isArray(crew) || crew.length === 0 || (crew[0] && typeof crew[0] === "object")) return crew;
  const pool = Array.isArray(unit?.soldiers) ? unit.soldiers : Array.isArray(unit?.crew) ? unit.crew : [];
  const byId = new Map(pool.filter((s) => s && s.id != null).map((s) => [s.id, s]));
  return crew.map((id) => byId.get(id)).filter(Boolean);
}

const TOE_MEDICAL_KINDS = new Set(["medical", "medical_unit", "medical_point", "company_medical_post", "battalion_medical", "battalion_medical_point"]);
const TOE_EVAC_ROLES = new Set(["evac", "both"]);

function isLegacyDefaultCasevacItem(item) {
  if (!item || typeof item !== "object") return false;
  return /^(stab_rear_|medevac_hq_)/.test(String(item.id ?? "")) || item.isDefault === true || item.placeholder === true;
}

function createEmptyCasevac(state) {
  return createCasevacShuttleState({ stabPoints: [], vehicles: [], units: casevacUnitsArray(state), turnNumber: 0 });
}

function casevacPairAvailable(cv, side) {
  const match = (x) => x && (!x.side || !side || sideGroup(x.side) === sideGroup(side));
  const points = (cv.stabPoints || []).filter((p) => match(p) && !isLegacyDefaultCasevacItem(p));
  const vehicles = (cv.vehicles || []).filter((v) => match(v) && !isLegacyDefaultCasevacItem(v)
    && v.stage !== "destroyed" && v.stage !== "immobilized");
  return points.some((p) => vehicles.some((v) => (!v.side || !p.side || sideGroup(v.side) === sideGroup(p.side))));
}

/** Старые сохранения: удалить нештатный тыл и вернуть недоставленных раненых обычному TCCC. */
function dropLegacyDefaultCasevac(state) {
  const cv = state?.casevac;
  if (!cv || typeof cv !== "object") return;
  const points = Array.isArray(cv.stabPoints) ? cv.stabPoints : [];
  const vehicles = Array.isArray(cv.vehicles) ? cv.vehicles : [];
  const wholeDefault = cv.staging?.defaultPlacement === true;
  const removedPoints = new Set(points.filter((p) => p && (wholeDefault || isLegacyDefaultCasevacItem(p))).map((p) => p.id));
  const removedVehicles = vehicles.filter((v) => v && (wholeDefault || isLegacyDefaultCasevacItem(v)));
  if (!wholeDefault && !removedPoints.size && !removedVehicles.length) return;

  cv.stabPoints = points.filter((p) => p && !wholeDefault && !isLegacyDefaultCasevacItem(p));
  for (const v of vehicles) {
    if (!v || removedVehicles.includes(v)) continue;
    if (removedPoints.has(v.homeStabPointId) || removedPoints.has(v.targetStabPointId)) {
      removedVehicles.push(v);
    }
  }
  const removedVehicleIds = new Set(removedVehicles.map((v) => v.id));
  cv.vehicles = vehicles.filter((v) => v && !removedVehicles.includes(v));
  if (wholeDefault) delete cv.staging;

  const released = new Map();
  const keyOf = (c, unitId = null) => String(c.unitId ?? unitId) + "/" + String(c.soldierId);
  const release = (c, unitId = null) => {
    if (c && c.soldierId !== undefined && c.soldierId !== null) released.set(keyOf(c, unitId), { unitId: c.unitId ?? unitId, soldierId: c.soldierId });
  };

  for (const field of ["queue", "inProgress"]) {
    if (!Array.isArray(cv[field])) { cv[field] = []; continue; }
    const kept = [];
    for (const q of cv[field]) {
      if (!q) continue;
      const unit = casevacUnitsArray(state).find((u) => u && (u.id === q.unitId || u.unitId === q.unitId));
      const side = q.side ?? unit?.side ?? state.playerSide ?? "zsu";
      const assignedRemoved = removedVehicleIds.has(q.assignedVehicleId)
        || removedVehicles.some((v) => (v.assignment?.requestIds || []).includes(q.requestId));
      if (assignedRemoved || removedPoints.has(q.stabPointId) || removedPoints.has(q.targetStabPointId) || !casevacPairAvailable(cv, side)) {
        for (const c of q.casualties || []) release(c, q.unitId);
      } else kept.push(q);
    }
    cv[field] = kept;
  }
  for (const v of removedVehicles) {
    for (const c of [...(v.onboard || []), ...(v.loadingPlan || [])]) {
      release(c, v.assignment?.unitId ?? null);
      for (const field of ["queue", "inProgress"]) {
        cv[field] = cv[field].filter((q) => {
          q.casualties = (q.casualties || []).filter((x) => keyOf(x, q.unitId) !== keyOf(c, v.assignment?.unitId ?? null));
          return q.casualties.length > 0;
        });
      }
    }
  }
  const delivered = new Set((cv.delivered || []).filter(Boolean).map((d) => keyOf(d)));
  for (const [key, ref] of released) {
    if (delivered.has(key)) continue;
    const u = casevacUnitsArray(state).find((x) => x && String(x.id ?? x.unitId) === String(ref.unitId));
    const sol = (u?.soldiers || u?.roster || []).find((x) => x && String(x.id) === String(ref.soldierId));
    if (!sol || sol.evacuated) continue;
    if (sol.casevacShuttle?.source === "vehicle_casevac") continue;
    delete sol.casevacShuttle;
    sol.casevacRequested = false;
    if (sol.tccc?.casevac?.shuttle) sol.tccc.casevac = null;
  }
  for (const field of ["routes", "pickupPoints"]) {
    if (Array.isArray(cv[field])) {
      cv[field] = cv[field].filter((x) => x && !removedVehicleIds.has(x.vehicleId) && !removedPoints.has(x.stabPointId));
    }
  }
  if ("casevacStaging" in state) {
    state.casevacStaging = cv.stabPoints.length || cv.vehicles.length ? state.casevacStaging : null;
  }
}

function toeCasevacAssets(state) {
  const points = [];
  const vehicles = [];
  const units = casevacUnitsArray(state).filter(Boolean);
  const uid = (u) => u?.id ?? u?.unitId;
  const find = (id) => units.find((u) => uid(u) === id) ?? null;
  const medicalUnit = (u) => [u.structureRole, u.role, u.kind, u.unitType, u.type, u.unitClass].some((x) => TOE_MEDICAL_KINDS.has(x));
  const position = (u) => u?.position ?? u?.pos ?? u?.mgrs ?? null;
  const legacy = (id) => /^(stab_rear_|medevac_hq_)/.test(String(id ?? ""));
  const usable = (u) => u && (u.destroyed !== true) && u.alive !== false;
  const vehicleUsable = (u) => usable(u) && u.vehicleLost !== true && classifyVehicleState(u) === "operational";
  const hasVehicle = (u) => Boolean(u.vehicle && (typeof u.vehicle === "object"))
    || (Array.isArray(u.vehicles) && u.vehicles.some(Boolean))
    || (Array.isArray(u.equipment) && u.equipment.some((e) => e && Number(e.current) > 0 && ["truck", "ambulance", "apc", "apc_tracked", "apc_wheeled", "ifv", "car", "jeep", "btr", "vehicle"].includes(e.category)));

  const stores = [state.logisticsBySide, state.setup?.logisticsBySide, state.sandboxSetup?.logisticsBySide];
  const store = stores.find((x) => x && typeof x === "object") ?? {};
  for (const [side, net] of Object.entries(store)) {
    if (!net || typeof net !== "object") continue;
    for (const n of Array.isArray(net.nodes) ? net.nodes : []) {
      if (!n || n.id == null || legacy(n.id) || !TOE_MEDICAL_KINDS.has(n.kind) || n.destroyed === true) continue;
      if (n.hostUnitId != null) {
        const host = find(n.hostUnitId);
        if (!usable(host)) continue;
      }
      points.push({ id: n.id, side: sideGroup(n.side ?? side), name: n.labelRu ?? n.name ?? null, pos: position(n), capacity: n.capacity });
    }
    for (const c of Array.isArray(net.carriers) ? net.carriers : []) {
      if (!c || c.id == null || legacy(c.id) || c.lost === true || c.destroyed === true) continue;
      const u = find(c.unitId);
      if (!vehicleUsable(u)) continue;
      const detachedEvac = c.detached === true && TOE_EVAC_ROLES.has(c.detachRole);
      if (!detachedEvac && c.kind !== "battalion_medical") continue;
      vehicles.push({ id: c.id, unitId: uid(u), side: sideGroup(c.side ?? u.side ?? side), name: c.name ?? u.name ?? null,
        pos: c.position ?? c.pos ?? position(u), src: c, unit: u });
    }
  }
  for (const u of units) {
    const id = uid(u);
    if (id == null || legacy(id) || !usable(u)) continue;
    const medical = medicalUnit(u);
    if (medical && !points.some((p) => p.id === id) && !Array.from(Object.values(store)).some((net) =>
      Array.isArray(net?.nodes) && net.nodes.some((n) => n && n.hostUnitId === id && TOE_MEDICAL_KINDS.has(n.kind)))) {
      points.push({ id, side: sideGroup(u.side), name: u.name ?? null, pos: position(u), capacity: u.capacity });
    }
    if (!vehicleUsable(u)) continue;
    const detachedEvac = TOE_EVAC_ROLES.has(u.detachRole) && u.detached !== false;
    if (!(detachedEvac || (medical && hasVehicle(u)))) continue;
    if (vehicles.some((v) => v.id === id || v.unitId === id)) continue;
    if (!detachedEvac && !hasVehicle(u)) continue;
    vehicles.push({ id, unitId: id, side: sideGroup(u.side), name: u.name ?? null, pos: position(u), src: u, unit: u });
  }
  return { points, vehicles };
}

/** Создаёт world.casevac при отсутствии (новая партия или старое сохранение). */
export function ensureCasevacState(state) {
  if (!state || typeof state !== "object") return null;
  if (!state.casevac || typeof state.casevac !== "object" || !Array.isArray(state.casevac.vehicles) || !Array.isArray(state.casevac.stabPoints)) {
    state.casevac = createEmptyCasevac(state);
  }
  dropLegacyDefaultCasevac(state);
  if (!Array.isArray(state.casevac.queue)) state.casevac.queue = [];
  if (!Array.isArray(state.casevac.inProgress)) state.casevac.inProgress = [];
  if (!Array.isArray(state.casevac.delivered)) state.casevac.delivered = [];
  if (!Array.isArray(state.casevac.lost)) state.casevac.lost = [];
  if (!Array.isArray(state.casevac.events)) state.casevac.events = [];
  if (!Array.isArray(state.events)) state.events = [];
  return linkCasevacUnits(state);
}

function casevacLog(state, text, details = null, unitId = null, side = null) {
  const rec = addLog(state, "tccc", { unitId, side, category: "эвакуация", text, details }, null);
  if (!Array.isArray(state.events)) state.events = [];
  state.events.push({ ...rec, type: details?.type ?? "casevac" });
  return rec;
}

function finiteNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

/** Разбор координат стабпункта/машины: MGRS, lat/lon, UTM, локальные метры { x, y }. */
function parseCasevacPlacement(spec, frame = null) {
  if (spec === undefined || spec === null) return { ok: true, norm: null };
  let raw = spec;
  if (typeof spec === "object") {
    raw = spec.pos ?? spec.position ?? null;
    if (raw === null && typeof spec.mgrs === "string") raw = spec.mgrs;
    if (raw === null && (finiteNum(spec.lat) || finiteNum(spec.x) || finiteNum(spec.eastingM) || finiteNum(spec.easting))) raw = spec;
    if (raw === null) return { ok: true, norm: null };
  }
  if (typeof raw === "object" && raw) {
    for (const k of ["x", "y", "lat", "lon", "eastingM", "northingM", "easting", "northing"]) {
      if (raw[k] !== undefined && !finiteNum(raw[k])) return { ok: false, reason: "invalid_coordinates" };
    }
    if ((finiteNum(raw.easting) || finiteNum(raw.northing)) && !finiteNum(raw.eastingM)) {
      raw = { ...raw, eastingM: raw.easting, northingM: raw.northing };
    }
    if (finiteNum(raw.x) !== finiteNum(raw.y)) return { ok: false, reason: "invalid_coordinates" };
    if (finiteNum(raw.lat) && !finiteNum(raw.lon)) return { ok: false, reason: "invalid_coordinates" };
    if (finiteNum(raw.lat) && (raw.lat < -90 || raw.lat > 90 || raw.lon < -180 || raw.lon > 180)) return { ok: false, reason: "invalid_coordinates" };
  }
  let norm = null;
  try {
    norm = normalizeShuttlePosition(positionWithHemisphere(raw, frame), typeof spec === "object" ? spec.mgrs ?? null : null);
  } catch {
    return { ok: false, reason: "invalid_coordinates" };
  }
  if (!norm) return { ok: false, reason: "invalid_coordinates" };
  const x = norm.frame === "local" ? norm.x : norm.eastingM;
  const y = norm.frame === "local" ? norm.y : norm.northingM;
  if (!finiteNum(x) || !finiteNum(y)) return { ok: false, reason: "invalid_coordinates" };
  return { ok: true, norm, raw };
}

function withinAoBounds(state, norm) {
  const b = state?.scene?.bounds ?? state?.aoBounds ?? null;
  if (!b || typeof b !== "object" || !norm) return true;
  if (norm.frame === "local") {
    if (finiteNum(b.minX) && norm.x < b.minX) return false;
    if (finiteNum(b.maxX) && norm.x > b.maxX) return false;
    if (finiteNum(b.minY) && norm.y < b.minY) return false;
    if (finiteNum(b.maxY) && norm.y > b.maxY) return false;
    return true;
  }
  const d = describePosition({ eastingM: norm.eastingM, northingM: norm.northingM, zone: norm.zone, hemisphere: norm.hemisphere });
  const south = finiteNum(b.minLat) ? b.minLat : finiteNum(b.south) ? b.south : null;
  const north = finiteNum(b.maxLat) ? b.maxLat : finiteNum(b.north) ? b.north : null;
  const west = finiteNum(b.minLon) ? b.minLon : finiteNum(b.west) ? b.west : null;
  const east = finiteNum(b.maxLon) ? b.maxLon : finiteNum(b.east) ? b.east : null;
  if (south !== null && d.lat < south) return false;
  if (north !== null && d.lat > north) return false;
  if (west !== null && d.lon < west) return false;
  if (east !== null && d.lon > east) return false;
  if (finiteNum(b.minEastingM) && norm.eastingM < b.minEastingM) return false;
  if (finiteNum(b.maxEastingM) && norm.eastingM > b.maxEastingM) return false;
  if (finiteNum(b.minNorthingM) && norm.northingM < b.minNorthingM) return false;
  if (finiteNum(b.maxNorthingM) && norm.northingM > b.maxNorthingM) return false;
  return true;
}

function isPlanningPhase(state) {
  if (state.planningPhase === false) return false;
  const ph = typeof state.phase === "string" ? state.phase.toLowerCase() : null;
  if (ph && !["planning", "plan", "setup", "deployment"].includes(ph)) return false;
  return true;
}

function posFromNorm(norm) {
  if (norm.frame === "local") return { x: norm.x, y: norm.y };
  return { eastingM: norm.eastingM, northingM: norm.northingM, zone: norm.zone, hemisphere: norm.hemisphere };
}

function placeLabel(o) {
  if (!o) return "—";
  if (o.mgrs) return o.mgrs;
  if (o.pos && typeof o.pos.mgrs === "string") return o.pos.mgrs;
  if (o.pos && finiteNum(o.pos.x)) return "x=" + Math.round(o.pos.x) + " м, y=" + Math.round(o.pos.y) + " м";
  return "—";
}

/**
 * Размещение стабпункта и/или медмашины на этапе планирования.
 * setCasevacStaging(world, { stabilizationPoint, medevacVehicle })
 */
export function setCasevacStaging(state, { stabilizationPoint = null, medevacVehicle = null } = {}) {
  if (!state || typeof state !== "object") return { ok: false, reason: "invalid_state" };
  const cv = ensureCasevacState(state);
  const messages = {
    stabilization_point_not_toe: "Нет штатного медицинского пункта для размещения.",
    medevac_vehicle_not_toe: "Нет штатной эвакуационной машины для размещения.",
    casevac_side_mismatch: "Медицинский пункт и эвакуационная машина должны принадлежать одной стороне.",
  };
  const fail = (reason) => ({ ok: false, reason, ...(messages[reason] ? { reasonRu: messages[reason] } : {}),
    stabilizationPoint: deepClone(cv.stabPoints[0] ?? null), medevacVehicle: deepClone(cv.vehicles[0] ?? null), casevac: cv });
  if (!isPlanningPhase(state)) return fail("not_planning_phase");
  if (!stabilizationPoint && !medevacVehicle) return fail("nothing_to_place");
  if (stabilizationPoint !== null && typeof stabilizationPoint !== "object") return fail("invalid_stabilization_point");
  if (medevacVehicle !== null && typeof medevacVehicle !== "object") return fail("invalid_medevac_vehicle");

  const placementFrame = statusAoFrame(state, aoReferencePoint(state));
  const spParse = parseCasevacPlacement(stabilizationPoint, placementFrame);
  if (!spParse.ok) return fail("invalid_stabilization_point_coordinates");
  const vParse = parseCasevacPlacement(medevacVehicle, placementFrame);
  if (!vParse.ok) return fail("invalid_medevac_vehicle_coordinates");
  if (spParse.norm && !withinAoBounds(state, spParse.norm)) return fail("stabilization_point_outside_ao");
  if (vParse.norm && !withinAoBounds(state, vParse.norm)) return fail("medevac_vehicle_outside_ao");

  const assets = toeCasevacAssets(state);
  const explicitId = (spec) => spec?.id ?? spec?.unitId ?? spec?.carrierId ?? null;
  const player = sideGroup(state.playerSide ?? "zsu");
  const matches = (x, id) => x && (x.id === id || (x.unitId !== undefined && x.unitId === id));
  const own = (x) => !x.side || sideGroup(x.side) === (player ?? "zsu");

  let sp = null;
  let spAsset = null;
  if (stabilizationPoint) {
    const id = explicitId(stabilizationPoint);
    if (id !== null) {
      sp = cv.stabPoints.find((p) => p.id === id) ?? null;
      spAsset = assets.points.find((p) => p.id === id) ?? null;
    } else {
      sp = cv.stabPoints[0] ?? null;
      if (!sp) spAsset = assets.points.find(own) ?? null;
    }
    if (!sp && !spAsset) return fail("stabilization_point_not_toe");
    const source = sp ?? spAsset;
    if (stabilizationPoint.side !== undefined && sideGroup(stabilizationPoint.side) !== sideGroup(source.side)) return fail("casevac_side_mismatch");
    if (!sp && !spParse.norm && !spAsset.pos) return fail("stabilization_point_coordinates_required");
  } else if (cv.stabPoints.length) {
    sp = null;
  }

  let v = null;
  let vAsset = null;
  if (medevacVehicle) {
    const id = explicitId(medevacVehicle);
    if (id !== null) {
      v = cv.vehicles.find((x) => x.id === id) ?? cv.vehicles.find((x) => x.sourceUnitId === id) ?? null;
      vAsset = assets.vehicles.find((x) => x.id === id) ?? assets.vehicles.find((x) => matches(x, id)) ?? null;
    } else {
      v = cv.vehicles[0] ?? null;
      if (!v) vAsset = assets.vehicles.find(own) ?? null;
    }
    if (!v && !vAsset) return fail("medevac_vehicle_not_toe");
    const source = v ?? vAsset;
    if (medevacVehicle.side !== undefined && sideGroup(medevacVehicle.side) !== sideGroup(source.side)) return fail("casevac_side_mismatch");
  } else if (sp && spParse.norm) {
    v = cv.vehicles.find((x) => x.homeStabPointId === sp.id) ?? null;
  }

  if (v && v.stage !== "idle_at_stab" && (vParse.norm || spParse.norm)) return fail("medevac_vehicle_busy");

  const targetPoint = sp ?? spAsset ?? cv.stabPoints.find((p) => {
    const vehicle = v ?? vAsset;
    return p && (!vehicle?.side || !p.side || sideGroup(p.side) === sideGroup(vehicle.side));
  }) ?? null;
  if (medevacVehicle && typeof medevacVehicle.homeStabPointId === "string") {
    const home = cv.stabPoints.find((p) => p.id === medevacVehicle.homeStabPointId)
      ?? (spAsset && spAsset.id === medevacVehicle.homeStabPointId ? spAsset : null);
    const vehicle = v ?? vAsset;
    if (home && home.side && vehicle?.side && sideGroup(home.side) !== sideGroup(vehicle.side)) return fail("casevac_side_mismatch");
  }
  if (vAsset && !v) {
    const vehicleSide = vAsset.side;
    if (stabilizationPoint && targetPoint?.side && vehicleSide && sideGroup(targetPoint.side) !== sideGroup(vehicleSide)) return fail("casevac_side_mismatch");
    if (!vParse.norm && !vAsset.pos && !targetPoint) return fail("medevac_vehicle_coordinates_required");
  }

  let newSp = null;
  try {
    if (spAsset && !sp) {
      newSp = createStabilizationPoint({ id: spAsset.id, side: spAsset.side, name: typeof stabilizationPoint.name === "string" ? stabilizationPoint.name : spAsset.name,
        pos: spParse.norm ? posFromNorm(spParse.norm) : spAsset.pos, ...(finiteNum(spAsset.capacity) ? { capacity: spAsset.capacity } : {}) });
      newSp.sourceUnitId = spAsset.id;
    }
  } catch {
    return fail("invalid_stabilization_point_coordinates");
  }

  const changes = [];
  if (stabilizationPoint) {
    if (!sp) {
      sp = newSp;
      cv.stabPoints.push(sp);
      changes.push("размещён " + sp.name);
    } else {
      if (spParse.norm) {
        const fresh = createStabilizationPoint({ id: sp.id, pos: posFromNorm(spParse.norm) });
        sp.pos = fresh.pos;
        sp.mgrs = fresh.mgrs;
        sp.frame = fresh.frame;
      }
      if (typeof stabilizationPoint.name === "string") sp.name = stabilizationPoint.name;
      if (finiteNum(stabilizationPoint.capacity)) sp.capacity = Math.max(0, Math.floor(stabilizationPoint.capacity));
      changes.push("стабпункт «" + sp.name + "» — " + placeLabel(sp));
    }
  }
  if (medevacVehicle && !v) {
    const requestedHome = medevacVehicle.homeStabPointId;
    const homeSp = (requestedHome != null ? cv.stabPoints.find((p) => p.id === requestedHome && (!p.side || !vAsset.side || sideGroup(p.side) === sideGroup(vAsset.side))) : null)
      ?? (sp && (!sp.side || !vAsset.side || sideGroup(sp.side) === sideGroup(vAsset.side)) ? sp : null)
      ?? cv.stabPoints.find((p) => !p.side || !vAsset.side || sideGroup(p.side) === sideGroup(vAsset.side)) ?? null;
    const at = vParse.norm ? posFromNorm(vParse.norm) : (vAsset.pos ?? homeSp?.pos ?? null);
    const src = vAsset.src ?? {};
    const u = vAsset.unit ?? {};
    const props = {};
    for (const k of ["litterCapacity", "ambulatoryCapacity", "mobilityClass", "maxSpeedKmh", "armorLevel", "model"]) {
      const value = src[k] ?? u[k] ?? u.vehicle?.[k];
      if (value !== undefined && value !== null) props[k] = value;
    }
    // Числовые ограничения переносятся только из существующего штатного средства;
    // явная настройка параметров уже зарегистрированной машины остаётся ниже.
    for (const k of ["litterCapacity", "ambulatoryCapacity", "maxSpeedKmh", "armorLevel"]) {
      if (finiteNum(medevacVehicle[k])) props[k] = medevacVehicle[k];
      else if (k in props && !finiteNum(props[k])) delete props[k];
    }
    v = createMedevacVehicle({ ...props, id: vAsset.id, side: vAsset.side, name: vAsset.name,
      pos: at, mgrs: null, homeStabPointId: homeSp?.id ?? null });
    v.sourceUnitId = vAsset.unitId;
    cv.vehicles.push(v);
    changes.push("добавлена " + v.name);
  } else if (v) {
    const spec = medevacVehicle ?? {};
    if (typeof spec.homeStabPointId === "string" && cv.stabPoints.some((p) => p.id === spec.homeStabPointId && (!p.side || !v.side || sideGroup(p.side) === sideGroup(v.side)))) v.homeStabPointId = spec.homeStabPointId;
    if (vParse.norm) {
      const fresh = createMedevacVehicle({ id: v.id, pos: posFromNorm(vParse.norm) });
      v.pos = fresh.pos;
      v.mgrs = fresh.mgrs;
      v.frame = fresh.frame;
    } else if (v.stage === "idle_at_stab" && sp && spParse.norm && (v.homeStabPointId === sp.id || !v.homeStabPointId)) {
      v.pos = deepClone(sp.pos);
      v.mgrs = sp.mgrs ?? null;
      v.frame = sp.frame;
    }
    if (typeof spec.name === "string") v.name = spec.name;
    if (typeof spec.model === "string") v.model = spec.model;
    if (finiteNum(spec.litterCapacity)) v.litterCapacity = Math.max(0, Math.floor(spec.litterCapacity));
    if (finiteNum(spec.ambulatoryCapacity)) v.ambulatoryCapacity = Math.max(0, Math.floor(spec.ambulatoryCapacity));
    if (typeof spec.mobilityClass === "string") v.mobilityClass = spec.mobilityClass.toLowerCase() === "tracked" ? "tracked" : "wheeled";
    if (finiteNum(spec.maxSpeedKmh)) v.maxSpeedKmh = spec.maxSpeedKmh;
    if (finiteNum(spec.armorLevel)) v.armorLevel = Math.max(0, spec.armorLevel);
    if (medevacVehicle || spParse.norm) changes.push("медмашина «" + v.name + "» — " + placeLabel(v));
  }
  // Если машина была размещена раньше медицинского пункта, связываем её с размещённым пунктом той же стороны.
  if (stabilizationPoint && sp) {
    for (const existing of cv.vehicles) {
      if (existing && !existing.homeStabPointId && (!existing.side || !sp.side || sideGroup(existing.side) === sideGroup(sp.side))) existing.homeStabPointId = sp.id;
    }
  }
  cv.staging = { defaultPlacement: false, placedTurn: state.turn ?? null };
  linkCasevacUnits(state);
  casevacLog(state, "Планирование CASEVAC: " + changes.join("; ") + ".", { type: "casevac_staging" }, null, sp?.side ?? v?.side ?? null);
  return {
    ok: true,
    reason: null,
    stabilizationPoint: deepClone(sp ?? cv.stabPoints[0] ?? null),
    medevacVehicle: deepClone(v ?? cv.vehicles[0] ?? null),
    casevac: cv,
  };
}

function unitPickupPosition(unit) {
  const p = posOf(unit?.position ?? unit?.mgrs ?? null);
  if (p) return { lat: p.lat, lon: p.lon };
  const raw = unit?.pos ?? null;
  if (raw && typeof raw === "object" && finiteNum(raw.x) && finiteNum(raw.y)) return { x: raw.x, y: raw.y };
  return null;
}

function soldierIsWoundedForCasevac(s) {
  if (!s) return false;
  const c = s.tccc?.casualty;
  if (c && Array.isArray(c.wounds) && c.wounds.length) return true;
  const wl = s.statuses?.woundLevel ?? s.woundLevel;
  if (wl && wl !== "none") return true;
  if (Array.isArray(s.statuses?.wounds) && s.statuses.wounds.length) return true;
  if (Array.isArray(s.wounds) && s.wounds.length) return true;
  return false;
}

/**
 * Заявка на CASEVAC из мира: реальная постановка в очередь челночной эвакуации.
 * Никакого мгновенного лечения или телепортации.
 * submitCasevacRequest(world, { unitId, soldierIds, priority })
 */
export function submitCasevacRequest(state, { unitId, soldierIds = null, priority = 0 } = {}) {
  if (!state || typeof state !== "object") return { ok: false, request: null, queueLength: 0, reason: "invalid_state" };
  const cv = ensureCasevacState(state);
  const qLen = () => cv.queue.reduce((n, q) => n + (q.casualties?.length ?? 0), 0);
  const unit = casevacUnitsArray(state).find((u) => u && (u.id === unitId || u.unitId === unitId)) ?? null;
  if (!unit) return { ok: false, request: null, queueLength: qLen(), reason: "unit_not_found" };
  const soldiers = Array.isArray(unit.soldiers) ? unit.soldiers : Array.isArray(unit.roster) ? unit.roster : [];
  let ids = Array.isArray(soldierIds) ? soldierIds : (soldierIds !== undefined && soldierIds !== null ? [soldierIds] : null);
  if (ids === null) ids = soldiers.filter((s) => s && soldierIsWoundedForCasevac(s) && !s.evacuated && !soldierDead(s)).map((s) => s.id);
  const missing = ids.filter((id) => !soldiers.some((s) => s && s.id === id));
  const unwounded = ids.filter((id) => {
    const s = soldiers.find((x) => x && x.id === id);
    return s && !soldierIsWoundedForCasevac(s);
  });
  ids = ids.filter((id) => !missing.includes(id) && !unwounded.includes(id));
  if (!ids.length) {
    return { ok: false, request: null, queueLength: qLen(), reason: missing.length ? "soldier_not_found" : unwounded.length ? "soldier_not_wounded" : "no_soldiers",
      rejected: [...missing.map((id) => ({ soldierId: id, reason: "soldier_not_found" })), ...unwounded.map((id) => ({ soldierId: id, reason: "soldier_not_wounded" }))] };
  }
  if (!casevacPairAvailable(cv, sideGroup(unit.side)) && !hasToeLogisticsMedicalAssets(state, sideGroup(unit.side))) {
    const reasonRu = "Нет штатного медицинского пункта или штатной эвакуационной машины. Раненые остаются на месте под обычным учётом TCCC.";
    return { ok: false, request: null, queueLength: qLen(), reason: "no_toe_casevac_assets", reasonRu,
      rejected: ids.map((id) => ({ soldierId: id, reason: "no_toe_casevac_assets", reasonRu })) };
  }
  const pr = typeof priority === "string"
    ? ({ urgent: 3, priority: 2, routine: 1 }[priority.toLowerCase()] ?? 0)
    : (finiteNum(priority) ? priority : 0);
  const pickupPos = unitPickupPosition(unit);
  const res = shuttleRequestCasevac(cv, { unitId: unit.id ?? unit.unitId, soldierIds: ids, pickupPos, priority: pr, requestedTurn: state.turn ?? 0, side: sideGroup(unit.side) });
  const rejected = [...(res.rejected || []), ...missing.map((id) => ({ soldierId: id, reason: "soldier_not_found" })), ...unwounded.map((id) => ({ soldierId: id, reason: "soldier_not_wounded" }))];
  if (!res.ok) return { ok: false, request: null, queueLength: qLen(), reason: res.reason ?? "rejected", rejected };
  for (const e of res.events || []) {
    casevacLog(state, e.text, { type: e.type, requestId: res.requestId, soldierIds: e.soldierIds ?? ids }, unit.id, unit.side);
  }
  let createdTask = null;
  const side = sideGroup(unit.side);
  if (isPlayerControlledSide(state, side)) {
    try {
      const g = generateLogisticsRequests(state, side);
      createdTask = (g?.created || []).find((t) => t.kind === "evac_casualties" && String(t.pointId) === String(unit.id ?? unit.unitId)) ?? null;
    } catch { /* очередь не обязательна */ }
  }
  return { ok: true, request: res.request, requestId: res.requestId, task: createdTask, queueLength: qLen(), reason: null, rejected };
}

/** Раненые под управлением челнока: составной ключ «unitId/soldierId». */
export function listCasevacManagedSoldierIds(state) {
  const cv = state?.casevac;
  const out = new Set();
  if (!cv || typeof cv !== "object") return out;
  for (const q of [...(cv.queue || []), ...(cv.inProgress || [])]) {
    for (const c of q?.casualties || []) out.add(String(c.unitId ?? q.unitId) + "/" + String(c.soldierId));
  }
  for (const v of cv.vehicles || []) {
    for (const c of [...(v?.loadingPlan || []), ...(v?.onboard || [])]) out.add(String(c.unitId) + "/" + String(c.soldierId));
  }
  for (const d of cv.delivered || []) out.add(String(d.unitId) + "/" + String(d.soldierId));
  return out;
}

function deriveCasevacFireZones(state) {
  const zones = [];
  if (Array.isArray(state.enemyFireZones)) for (const z of state.enemyFireZones) if (z) zones.push(z);
  const player = sideGroup(state.playerSide ?? "zsu") ?? "zsu";
  for (const u of casevacUnitsArray(state)) {
    if (!u || sideGroup(u.side) === player || !unitAlive(u)) continue;
    const live = (u.soldiers || []).filter((s) => s && !soldierDead(s));
    if (Array.isArray(u.soldiers) && u.soldiers.length && !live.length) continue;
    const p = posOf(u.position ?? u.mgrs);
    if (!p) continue;
    const armed = live.length ? Math.min(1, 0.2 + live.length * 0.05) : 0.3;
    zones.push({ id: "enemy_fire_" + u.id, side: sideGroup(u.side), pos: { lat: p.lat, lon: p.lon }, radiusM: CASEVAC_ENEMY_FIRE_RADIUS_M, intensity: r2(armed) });
  }
  return zones;
}

export function casevacTerrain(state) {
  const t = { season: soilSeasonFor(state.season) };
  if (state.ground !== undefined && state.ground !== null) t.ground = state.ground;
  if (state.groundState !== undefined && state.groundState !== null) t.groundState = state.groundState;
  // Координаты { x, y } движка — абсолютные UTM востока и севера в сетке района операции.
  const ref = aoReferencePoint(state);
  let frame = null;
  const battle = battleTerrainEnvFor(state);
  const savedBox = state.terrainRequest?.bbox;
  if (!battle && savedBox && [savedBox.latMin, savedBox.latMax, savedBox.lonMin, savedBox.lonMax].every((v) => Number.isFinite(v))) {
    frame = createAoGridFrame({ latMin: savedBox.latMin, latMax: savedBox.latMax, lonMin: savedBox.lonMin, lonMax: savedBox.lonMax });
  } else {
    frame = statusAoFrame(state, ref);
  }
  if (!frame || !Number.isInteger(frame.zone)) return t;
  const hemisphere = resolveHemisphere(frame);
  const centralLon = (frame.zone - 1) * 6 - 180 + 3;
  const sameHemisphereLat = hemisphere === "S"
    ? (typeof ref?.lat === "number" && ref.lat < 0 ? ref.lat : -1)
    : (typeof ref?.lat === "number" && ref.lat >= 0 ? ref.lat : 1);
  const candidates = [
    ref,
    Number.isFinite(frame.centerLat) && Number.isFinite(frame.centerLon) ? { lat: frame.centerLat, lon: frame.centerLon } : null,
    { lat: sameHemisphereLat, lon: centralLon },
  ];
  for (const c of candidates) {
    if (!c) continue;
    const u = toUtm({ lat: c.lat, lon: c.lon });
    if (u.zone !== frame.zone || resolveHemisphere(u) !== hemisphere) continue;
    t.georef = {
      origin: { lat: c.lat, lon: c.lon },
      originLocal: { x: u.eastingM, y: u.northingM },
      xAxisBearingDeg: 90,
      ySign: 1,
    };
    break;
  }
  return t;
}

/** Шаг челночной эвакуации в фазе TCCC (после продвижения таймлайнов мостом). */
function stepCasevacForTurn(state, sink) {
  const cv = ensureCasevacState(state);
  const dt = state.turnDurationMin;
  const rng = state.rng && typeof state.rng.fork === "function" ? state.rng.fork("casevac_shuttle:turn:" + state.turn) : state.rng;
  reconcileCancelledEvacTasks(state);
  const skipVehicleIds = consumeSteppedEvacVehicleIds(state);
  for (const e of consumePendingEvacLog(state)) {
    addLog(state, "tccc", { unitId: e.unitId ?? null, side: e.side ?? null, category: "эвакуация", text: e.text,
      details: { type: e.type, vehicleId: e.vehicleId ?? null, soldierId: e.soldierId ?? null, shuttleTurn: e.turnNumber } }, sink);
    if (e.type === "casualty_delivered" || e.type === "casualty_delivered_died" || e.type === "casualty_died_waiting") {
      const u = e.unitId ? findUnit(state, e.unitId) : null;
      recordAar(state, {
        type: e.type === "casualty_died_waiting" ? "casualty" : "casevac_delivered",
        side: u?.side ?? null,
        unitId: e.unitId ?? null,
        soldierId: e.soldierId ?? null,
        position: u?.position ?? null,
        effect: e.text,
      });
    }
  }
  let res;
  try {
    res = stepCasevacShuttleTurn(cv, {
      turnMinutes: dt,
      weather: weatherForState(state) ?? null,
      terrain: casevacTerrain(state),
      enemyFireZones: deriveCasevacFireZones(state),
      rng,
          canAutoDispatch: (v) => !isPlayerControlledSide(state, v?.side),
      skipVehicleIds,
    });
  } catch (e) {
    addLog(state, "tccc", { category: "эвакуация", text: "Ошибка челночной эвакуации CASEVAC: " + (e?.message ?? e) }, sink);
    return { events: [], delivered: [], kia: [], error: String(e?.message ?? e) };
  }
  for (const e of res.events || []) {
    const side = e.unitId ? findUnit(state, e.unitId)?.side ?? null : (cv.vehicles.find((v) => v.id === e.vehicleId)?.side ?? null);
    const rec = addLog(state, "tccc", { unitId: e.unitId ?? null, side, category: "эвакуация", text: e.text,
      details: { type: e.type, vehicleId: e.vehicleId ?? null, soldierId: e.soldierId ?? null, shuttleTurn: e.turnNumber } }, sink);
    if (!Array.isArray(state.events)) state.events = [];
    state.events.push({ ...rec, type: e.type, vehicleId: e.vehicleId ?? null, soldierId: e.soldierId ?? null });
    if (e.type === "casualty_delivered" || e.type === "casualty_delivered_died" || e.type === "casualty_died_waiting") {
      const u = e.unitId ? findUnit(state, e.unitId) : null;
      recordAar(state, {
        type: e.type === "casualty_died_waiting" ? "casualty" : "casevac_delivered",
        side: u?.side ?? null,
        unitId: e.unitId ?? null,
        soldierId: e.soldierId ?? null,
        position: u?.position ?? null,
        effect: e.text,
      });
    }
  }
  // Доставленные: обновить производные поля (таймер золотого часа остановлен).
  for (const d of res.delivered || []) {
    const u = findUnit(state, d.unitId);
    const s = u && (u.soldiers || []).find((x) => x && x.id === d.soldierId);
    if (!s) continue;
    s.needsCasevac = false;
    s.casevacPriority = null;
    if (s.statuses) s.statuses.evacRequired = false;
    if (typeof s.goldenHourElapsedMin === "number") s.goldenHourRemainingMin = Math.max(0, GOLDEN_HOUR_MIN - s.goldenHourElapsedMin);
  }
  linkCasevacUnits(state);
  return res;
}


// ------------------------------------------------------------------ команды игрока

function findUnit(state, unitId) {
  return (state?.units || []).find((u) => u && u.id === unitId) ?? null;
}

function guardPlayer(state, unitId) {
  const unit = findUnit(state, unitId);
  if (!unit) return { ok: false, unit: null, error: "Подразделение «" + unitId + "» не найдено." };
  const humanSide = isSideHuman(state, unit.side);
  if (!humanSide || !unitAlive(unit)) {
    const label = sideRu(unit.side, state);
    const hasCustomProfile = Boolean(state?.sideProfiles?.[sideGroup(unit.side)]?.labelRu);
    return {
      ok: false,
      unit,
      error: !humanSide
        ? (hasCustomProfile
            ? "Подразделение «" + (unit.name ?? unit.id) + "» (" + label + ") не подчиняется игроку: сторона под управлением ИИ."
            : "Подразделение «" + (unit.name ?? unit.id) + "» (" + label + ") не подчиняется игроку: управление отрядами противника запрещено.")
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
function checkOrderComms(state, unit, order, options = {}) {
  if (options?.bypassComms === true) return null;
  if (!state?.commsNetwork && !(unit?.comms && unit.comms.status === "lost" && unit.comms.implicit === false)) return null;
  const chk = issueOrderWithCommsCheck(state, unit.id, order, state.commsNetwork ?? unit.comms);
  if (!chk.allowed) {
    return { ok: false, blockedByComms: true, code: "comms_lost", error: chk.reason, reason: chk.reason, status: chk.status, unitId: unit.id, logEntries: chk.logEntries };
  }
  return null;
}

// ------------------------------------------------------------------ разделение и слияние подразделений

const SPLIT_ORDER = "SPLIT_UNIT";
const MERGE_ORDER = "MERGE_UNIT";

function splitMergeType(order) {
  if (!order || typeof order !== "object") return null;
  const t = order.type ?? order.orderType ?? null;
  return t === SPLIT_ORDER || t === MERGE_ORDER ? t : null;
}

function queueSplitMergeOrder(state, unitId, payload) {
  const unit = findUnit(state, unitId);
  if (!unit) return { ok: false, unitId, error: "Подразделение «" + unitId + "» не найдено." };
  const g = guardPlayer(state, unitId);
  // Мёртвое подразделение всё равно ставится в очередь: отказ фиксируется в фазе приказов.
  if (!g.ok && unitAlive(unit)) return { ok: false, unitId, error: g.error };
  if (!isSideHuman(state, unit.side)) return { ok: false, unitId, error: g.error };
  if (!state.orderQueue || typeof state.orderQueue !== "object") state.orderQueue = createOrderQueue({ meta: { seed: state.seed } });
  const res = enqueueOrder(state.orderQueue, {
    unitId,
    side: g.unit.side ?? null,
    order: payload,
    trigger: { type: "on_turn" },
    labelRu: payload.type === SPLIT_ORDER ? "Разделение подразделения" : "Слияние подразделения",
  }, { turn: state.turn, state, unit: g.unit });
  return { ok: res.ok, unitId, queued: res.ok, entry: res.entry ?? null, reason: res.reason ?? null, error: res.ok ? undefined : res.reason };
}

/** Поставить в очередь приказ SPLIT_UNIT. Исполняется в фазе приказов следующего resolveTurn. */
export function queueSplitOrder(state, spec = {}) {
  const unitId = spec.unitId;
  return queueSplitMergeOrder(state, unitId, {
    type: SPLIT_ORDER,
    unitId,
    soldierIds: Array.isArray(spec.soldierIds) ? [...spec.soldierIds] : [],
    ...(Array.isArray(spec.vehicleIds) ? { vehicleIds: [...spec.vehicleIds] } : {}),
    ...(spec.ammoShare !== undefined ? { ammoShare: spec.ammoShare } : {}),
  });
}

/** Поставить в очередь приказ MERGE_UNIT. Исполняется в фазе приказов следующего resolveTurn. */
export function queueMergeOrder(state, spec = {}) {
  const detachmentId = spec.detachmentId;
  return queueSplitMergeOrder(state, detachmentId, {
    type: MERGE_ORDER,
    detachmentId,
    parentId: spec.parentId,
  });
}

function refuseSplitMerge(state, sink, orderType, unitId, code, reasonRu) {
  const entry = { orderType, unitId, code, reasonRu };
  if (state._turnMeta) {
    if (!Array.isArray(state._turnMeta.splitMergeRefusals)) state._turnMeta.splitMergeRefusals = [];
    state._turnMeta.splitMergeRefusals.push(entry);
  }
  addLog(state, "orders", { unitId, category: "разделение и слияние", text: reasonRu, details: entry }, sink);
  return { ok: false, ...entry };
}

function nextDetachmentId(state, parentId) {
  if (!state.detachmentCounters || typeof state.detachmentCounters !== "object") state.detachmentCounters = {};
  let n = Number(state.detachmentCounters[parentId]) || 0;
  let id;
  do {
    n += 1;
    id = parentId + "-d" + n;
  } while (findUnit(state, id));
  state.detachmentCounters[parentId] = n;
  return id;
}

function unitVehicleList(u) {
  const list = [];
  if (Array.isArray(u?.vehicles)) for (const v of u.vehicles) if (v) list.push(v);
  if (u?.vehicle && typeof u.vehicle === "object" && u.vehicle !== u) list.push(u.vehicle);
  return list;
}

function vehicleKey(v) {
  return v && typeof v === "object" ? String(v.id ?? v.vehicleId ?? "") : String(v ?? "");
}

function applySplitUnit(state, payload, sink) {
  const unitId = payload.unitId;
  const unit = findUnit(state, unitId);
  if (!unit || !unitAlive(unit)) {
    return refuseSplitMerge(state, sink, SPLIT_ORDER, unitId, "split_dead_unit", "Разделение отклонено: подразделение «" + unitId + "» отсутствует или небоеспособно.");
  }
  const soldierIds = Array.isArray(payload.soldierIds) ? payload.soldierIds.map(String) : [];
  const soldiers = Array.isArray(unit.soldiers) ? unit.soldiers : [];
  if (!soldierIds.length) {
    return refuseSplitMerge(state, sink, SPLIT_ORDER, unitId, "split_invalid_members", "Разделение отклонено: не указаны бойцы для выделенной группы подразделения «" + unitId + "».");
  }
  if (soldierIds.length >= soldiers.length) {
    return refuseSplitMerge(state, sink, SPLIT_ORDER, unitId, "split_empty_parent", "Разделение отклонено: в подразделении «" + unitId + "» должен остаться хотя бы один боец.");
  }
  const have = new Set(soldiers.map((s) => String(s?.id)));
  if (new Set(soldierIds).size !== soldierIds.length || soldierIds.some((id) => !have.has(id))) {
    return refuseSplitMerge(state, sink, SPLIT_ORDER, unitId, "split_invalid_members", "Разделение отклонено: список бойцов подразделения «" + unitId + "» некорректен.");
  }
  const vehicleIds = Array.isArray(payload.vehicleIds) ? payload.vehicleIds.map(String) : [];
  const vehicles = unitVehicleList(unit);
  if (vehicleIds.some((id) => !vehicles.some((v) => vehicleKey(v) === id))) {
    return refuseSplitMerge(state, sink, SPLIT_ORDER, unitId, "split_invalid_members", "Разделение отклонено: указанная машина не входит в подразделение «" + unitId + "».");
  }
  const detId = nextDetachmentId(state, unit.id);
  let split;
  try {
    split = splitUnit(unit, {
      soldierIds,
      detachmentId: detId,
      ...(payload.ammoShare !== undefined ? { ammoShare: payload.ammoShare } : {}),
    });
  } catch (e) {
    return refuseSplitMerge(state, sink, SPLIT_ORDER, unitId, "split_invalid_members", "Разделение отклонено: " + (e?.message ?? e));
  }
  const parent = split.parent;
  const detachment = split.detachment;
  if (vehicleIds.length) {
    const moving = [];
    if (Array.isArray(parent.vehicles)) {
      parent.vehicles = parent.vehicles.filter((v) => {
        if (v && vehicleIds.includes(vehicleKey(v))) { moving.push(v); return false; }
        return true;
      });
    }
    if (parent.vehicle && typeof parent.vehicle === "object" && parent.vehicle !== parent && vehicleIds.includes(vehicleKey(parent.vehicle))) {
      moving.push(parent.vehicle);
      delete parent.vehicle;
      if (parent.vehicleProfileId !== undefined) {
        detachment.vehicleProfileId = parent.vehicleProfileId;
        delete parent.vehicleProfileId;
      }
    }
    if (Array.isArray(detachment.vehicles)) detachment.vehicles = detachment.vehicles.filter((v) => v && vehicleIds.includes(vehicleKey(v)));
    else if (moving.length && Array.isArray(unit.vehicles)) detachment.vehicles = moving;
    if (!Array.isArray(unit.vehicles) && moving.length === 1) detachment.vehicle = moving[0];
  } else {
    if (detachment.vehicle && typeof detachment.vehicle === "object" && detachment.vehicle !== detachment) delete detachment.vehicle;
    if (Array.isArray(detachment.vehicles)) detachment.vehicles = [];
    if (unit.vehicleProfileId !== undefined) delete detachment.vehicleProfileId;
  }
  const idx = state.units.indexOf(unit);
  parent.id = unit.id;
  state.units[idx] = parent;
  detachment.id = detId;
  detachment.parentId = unit.id;
  detachment.isDetachment = true;
  detachment.splitFromId = unit.id;
  detachment.route = null;
  detachment.order = null;
  detachment.fireTargetId = null;
  for (const s of detachment.soldiers || []) {
    if (s && typeof s === "object" && s.originalParentId == null) s.originalParentId = unit.id;
  }
  const placed = initUnit(detachment, state);
  placed.parentId = unit.id;
  placed.isDetachment = true;
  for (const s of placed.soldiers || []) if (s && s.originalParentId == null) s.originalParentId = unit.id;
  state.units.splice(idx + 1, 0, placed);
  addLog(state, "orders", {
    unitId: unit.id, side: unit.side, category: "разделение и слияние",
    text: split.reasonRu,
    details: { orderType: SPLIT_ORDER, detachmentId: detId },
  }, sink);
  return { ok: true, detachmentId: detId };
}

function poolVehicles(parent, detachment) {
  const extra = unitVehicleList(detachment);
  if (!extra.length) return;
  if (!parent.vehicle && !Array.isArray(parent.vehicles) && extra.length === 1) {
    parent.vehicle = extra[0];
    if (parent.vehicleProfileId === undefined && detachment.vehicleProfileId !== undefined) parent.vehicleProfileId = detachment.vehicleProfileId;
    return;
  }
  if (!Array.isArray(parent.vehicles)) parent.vehicles = [];
  if (parent.vehicle && typeof parent.vehicle === "object" && parent.vehicle !== parent) {
    parent.vehicles.push(parent.vehicle);
    delete parent.vehicle;
  }
  for (const v of extra) if (!parent.vehicles.includes(v)) parent.vehicles.push(v);
}

function removeUnitReferences(state, unitId) {
  if (state.orderQueue && Array.isArray(state.orderQueue.orders)) {
    state.orderQueue.orders = state.orderQueue.orders.filter((o) => o && o.unitId !== unitId);
  }
  for (const u of state.units || []) {
    if (!u) continue;
    if (u.fireTargetId === unitId) { u.fireTargetId = null; u.fireTargetSource = null; }
    if (Array.isArray(u.detectedEnemyIds)) u.detectedEnemyIds = u.detectedEnemyIds.filter((id) => id !== unitId);
    if (Array.isArray(u.detectedBy)) u.detectedBy = u.detectedBy.filter((id) => id !== unitId);
  }
  const contacts = state.intel?.contacts;
  if (contacts && typeof contacts === "object") {
    for (const side of Object.keys(contacts)) {
      if (contacts[side] && typeof contacts[side] === "object") delete contacts[side][unitId];
    }
  }
  if (state.intelViews && typeof state.intelViews === "object") {
    for (const side of Object.keys(state.intelViews)) {
      const view = state.intelViews[side];
      if (!view || typeof view !== "object") continue;
      for (const key of ["enemyContacts", "ownUnits"]) {
        if (Array.isArray(view[key])) view[key] = view[key].filter((c) => c && c.id !== unitId && c.unitId !== unitId && c.targetId !== unitId && c.contactId !== unitId);
      }
    }
  }
}

function applyMergeUnit(state, payload, sink) {
  const detachmentId = payload.detachmentId;
  const parentId = payload.parentId;
  const detachment = findUnit(state, detachmentId);
  const parent = findUnit(state, parentId);
  if (!detachment || !parent || !unitAlive(detachment) || !unitAlive(parent)) {
    return refuseSplitMerge(state, sink, MERGE_ORDER, detachmentId, "merge_dead_unit", "Слияние отклонено: выделенная группа «" + detachmentId + "» или подразделение «" + parentId + "» отсутствует либо небоеспособно.");
  }
  if (sideGroup(detachment.side) !== sideGroup(parent.side)) {
    return refuseSplitMerge(state, sink, MERGE_ORDER, detachmentId, "merge_side_mismatch", "Слияние отклонено: «" + detachmentId + "» и «" + parentId + "» принадлежат разным сторонам.");
  }
  const maxM = Number(unitSplitParams.mergeMaxDistanceM) || 50;
  const dist = distanceMeters(detachment.position, parent.position);
  if (!(dist <= maxM)) {
    return refuseSplitMerge(state, sink, MERGE_ORDER, detachmentId, "merge_too_far", "Слияние отклонено: расстояние между «" + detachmentId + "» и «" + parentId + "» больше " + maxM + " м.");
  }
  parent.soldiers = [...(parent.soldiers || []), ...(detachment.soldiers || [])];
  if (parent.ammo !== undefined || detachment.ammo !== undefined) parent.ammo = mergeNumericPool(parent.ammo, detachment.ammo);
  if (parent.resources !== undefined || detachment.resources !== undefined) parent.resources = mergeNumericPool(parent.resources, detachment.resources);
  if (parent.supplies !== undefined || detachment.supplies !== undefined) parent.supplies = mergeNumericPool(parent.supplies, detachment.supplies);
  if (typeof parent.strength === "number" || typeof detachment.strength === "number") parent.strength = parent.soldiers.length;
  poolVehicles(parent, detachment);
  state.units = state.units.filter((u) => u !== detachment);
  removeUnitReferences(state, detachmentId);
  addLog(state, "orders", {
    unitId: parentId, side: parent.side, category: "разделение и слияние",
    text: "Выделенная группа «" + detachmentId + "» влита в подразделение «" + parentId + "».",
    details: { orderType: MERGE_ORDER, detachmentId, parentId },
  }, sink);
  return { ok: true, parentId, detachmentId };
}


export function setUnitOrder(state, unitId, order, options = {}) {
  if (order && typeof order === "object" && order.routeMode !== undefined) {
    const g0 = guardPlayer(state, unitId);
    if (!g0.ok) return { ok: false, unitId, error: g0.error };
    const rc = playerRouteOptions(state, g0.unit, order);
    if (!rc.ok) return routeModeRefusal(state, g0.unit, rc);
    const rest = { ...order };
    clearRouteModeOptions(rest);
    const routePoints = order.waypoints !== undefined ? order.waypoints
      : (g0.unit.route ? remainingWaypoints(g0.unit.route) : null);
    if (!routePoints || (Array.isArray(routePoints) && !routePoints.length) || order.halt === true) {
      return routeModeRefusal(state, g0.unit, { code: "INVALID_ROUTE_WAYPOINTS", reason: "Для выбора режима маршрута необходимо указать точки маршрута." });
    }
    const routeOpts = { ...rc.options };
    const mm = order.maneuverMode ?? options?.maneuverMode;
    if (mm !== undefined && mm !== null) routeOpts.maneuverMode = mm;
    if (options?.bypassComms === true) routeOpts.bypassComms = true;
    // Проверка построения до изменения состояния не требуется: setUnitRoute меняет состояние только при успехе.
    const routed = setUnitRoute(state, unitId, routePoints, routeOpts);
    if (!routed.ok) return routed;
    const extra = normalizeOrder(rest);
    const hasExtra = extra && Object.keys(extra).some((k) => !["type", "waypoints", "maneuverMode"].includes(k));
    if (hasExtra) {
      delete rest.waypoints;
      delete rest.type;
      const savedOrder = { ...g0.unit.order };
      const res = setUnitOrder(state, unitId, rest, options);
      if (!res.ok) return res;
      Object.assign(g0.unit.order, rc.options, { type: "move", halt: false, waypoints: savedOrder.waypoints });
    }
    return { ok: true, unitId, order: { ...g0.unit.order }, route: routed.route };
  }
  const splitType = splitMergeType(order);
  if (splitType === SPLIT_ORDER) return queueSplitOrder(state, { ...order, unitId: order.unitId ?? unitId });
  if (splitType === MERGE_ORDER) return queueMergeOrder(state, { detachmentId: order.detachmentId ?? unitId, parentId: order.parentId });
  const g = guardPlayer(state, unitId);
  if (!g.ok) return { ok: false, unitId, error: g.error };
  const commsBlock = checkOrderComms(state, g.unit, order, options);
  if (commsBlock) return commsBlock;
  const o = normalizeOrder(order);
  // Строковый приказ "hold" нормализуется в { halt: true }; сохраняем сам приказ для спешивания.
  if (o && order === "hold") o.type = "hold";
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
  if (o.halt === true || (o.tacticalAction !== undefined && HOLD_ACTIONS.has(o.tacticalAction))) {
    cancelLogisticsTaskByPlayer(state, u);
  }
  if (o.maneuverMode) u.maneuverMode = o.maneuverMode;
  if (o.tacticalAction !== undefined) u.tacticalAction = o.tacticalAction;
  if (o.fireTargetId === null) { u.fireTargetId = null; u.fireTargetSource = null; u.fireManualOverride = false; }
  if (typeof o.holdFire === "boolean") u.holdFire = o.holdFire;
  if (typeof o.fireIntensity === "string" && o.fireIntensity) u.fireIntensity = o.fireIntensity;
  else if (o.fireIntensity === null) u.fireIntensity = null;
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
  syncMountIntent(u, o);
  addLog(state, "command", {
    unitId: u.id, side: u.side, category: "приказ",
    text: (u.name ?? u.id) + ": приказ принят — режим «" + modeOf(u).labelRu + "»" + (u.tacticalAction ? ", действие «" + u.tacticalAction + "»" : "") + (o.halt ? ", остановка" : "") + ".",
    details: { ...u.order },
  });
  return { ok: true, unitId, order: { ...u.order } };
}

/** Назначить цель огня. Запрещено для подразделений противника и по своим. */
export function setUnitFireTarget(state, unitId, targetUnitId, options = {}) {
  const g = guardPlayer(state, unitId);
  if (!g.ok) return { ok: false, unitId, error: g.error };
  const commsBlock = checkOrderComms(state, g.unit, { fireTargetId: targetUnitId }, options);
  if (commsBlock) return commsBlock;
  const u = g.unit;
  if (targetUnitId === null || targetUnitId === undefined) {
    u.fireTargetId = null;
    u.fireTargetSource = null;
    u.fireManualOverride = false;
    return { ok: true, unitId, fireTargetId: null };
  }
  const t = findUnit(state, targetUnitId);
  if (!t) return { ok: false, unitId, error: "Цель «" + targetUnitId + "» не найдена." };
  if (t.id === u.id || sideGroup(t.side) === sideGroup(u.side)) {
    return { ok: false, unitId, error: "Нельзя назначить целью своё подразделение («" + (t.name ?? t.id) + "»)." };
  }
  if (!unitAlive(t)) return { ok: false, unitId, error: "Цель «" + (t.name ?? t.id) + "» уже выведена из строя." };
  u.fireTargetId = t.id;
  u.fireTargetSource = "player";
  u.fireManualOverride = Boolean(options?.fireManualOverride || options?.manualOverride);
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
  if (state?.terrainRequest) {
    if (Array.isArray(sc.roadSegments)) out.roadSegments = sc.roadSegments;
    const battle = battleTerrainEnvFor(state);
    if (battle && Array.isArray(battle.roadSegments) && battle.roadSegments.length && !out.roadSegments) out.roadSegments = battle.roadSegments;
  }
  return out;
}

/** LOS стрелка по рельефу боя: terrainBetween даёт высоты вдоль линии наблюдатель → цель. */
function battleLosTerrain(state, from, to) {
  const battle = battleTerrainEnvFor(state);
  if (!battle || typeof battle.terrainBetween !== "function" || !from || !to) return undefined;
  try {
    return battle.terrainBetween(from, to);
  } catch {
    return undefined;
  }
}

/**
 * Строит маршрут через единую модель src/maneuver_modes.js (planManeuverRoute) по цепочке точек.
 * Возвращает объект маршрута модели (points, distanceM, etaSec, fuelLiters, fatigueDelta, soilFactor...).
 */
function routeModeRefusal(state, unit, check, phase = "command", sink = null) {
  addLog(state, phase, {
    unitId: unit.id, side: unit.side, category: "маршрут",
    text: (unit.name ?? unit.id) + ": приказ отклонён — " + check.reason,
    details: { code: check.code },
  }, sink);
  return { ok: false, unitId: unit.id, code: check.code, error: check.reason, reason: check.reason };
}

function playerRouteOptions(state, unit, src) {
  const check = readRouteModeOptions(src);
  if (!check.ok || !check.options) return check;
  if (!unit || !isSideHuman(state, unit.side)) return { ok: true, options: null };
  return check;
}

function storedRouteOptions(state, unit, route) {
  const check = playerRouteOptions(state, unit, route);
  return check.ok ? check.options : null;
}

/** Сохраняет признаки отдельных участков ручного маршрута только для явного режима. */
function withWaypointLegOptions(rawList, normalized, opts) {
  if (!opts || opts.routeMode !== "manual") return normalized;
  const list = (Array.isArray(rawList) ? rawList : [rawList]).filter(Boolean);
  return normalized.map((p, i) => {
    const raw = list[i];
    if (!raw || typeof raw !== "object") return p;
    const out = { ...p };
    if (raw.straight === true) out.straight = true;
    if (raw.straightNext === true) out.straightNext = true;
    const legMode = canonicalLegMode(raw.mode);
    if (legMode) out.mode = legMode;
    return out;
  });
}

function attachRouteMode(route, wps, opts) {
  if (!route || !opts) return route;
  Object.assign(route, opts);
  if (opts.routeMode === "manual") {
    route.waypoints = route.waypoints.map((p, i) => {
      const raw = wps[i];
      if (!raw) return p;
      if (raw.straight === true) p.straight = true;
      if (raw.straightNext === true) p.straightNext = true;
      if (typeof raw.mode === "string") p.mode = raw.mode;
      return p;
    });
  }
  return route;
}

function buildManeuverRoute(state, unit, waypointPositions, mode, startPos = null, routeOpts = null) {
  const env = applyKnownMapCrossingsToPlanEnv(state, unit, maneuverEnv(state));
  if (isBattleTerrainPending(state)) {
    return { found: false, code: "BATTLE_TERRAIN_PENDING", reason: "BATTLE_TERRAIN_PENDING: " + BATTLE_TERRAIN_PENDING_MESSAGE };
  }
  if (state?.terrainRequest) {
    const battle = battleTerrainEnvFor(state);
    if (battle && typeof battle.elevationAt === "function") env.elevationAt = battle.elevationAt;
  }
  const legs = [];
  let cur = startPos ? (posOf(startPos) ?? unit.position) : unit.position;
  let planEnv = env;
  let planPoints = waypointPositions;
  if (routeOpts && routeOpts.routeMode !== undefined) {
    planEnv = { ...env };
    planEnv.routeMode = routeOpts.routeMode;
    if (routeOpts.legMode !== undefined) planEnv.legMode = routeOpts.legMode;
    if (routeOpts.straightLegs !== undefined) planEnv.straightLegs = routeOpts.straightLegs;
    if (routeOpts.routeMode === "manual" && waypointPositions.length > 1) {
      // Ручной маршрут: промежуточные точки передаются планировщику одним списком.
      planEnv.waypoints = waypointPositions.slice(0, -1).map((p) => ({ ...p }));
      planPoints = [waypointPositions[waypointPositions.length - …43166 tokens truncated…e.coverBySoldierId } : undefined,
    losByPair: state.losByPair && typeof state.losByPair === "object" ? { ...state.losByPair } : undefined,
    weather: weatherForState(state) ?? null,
    onSpawnSmoke: (smokeOpts) => {
      if (!state.fireSupport) state.fireSupport = createFireSupportState({ seed: state.seed, turn: state.turn, turnMinutes: state.turnDurationMin });
      try { spawnLocalSmokeScreen(state.fireSupport, { ...battleFrameOption(state), ...smokeOpts }); } catch { /* ignore */ }
    },
    // Known каждой стороны (обнаруженные/опознанные контакты, расчётная позиция) — для ориентации
    // неподвижной техники лбом к ближайшей известной угрозе. Actual-позиции противника не передаются.
    knownThreatsBySide: knownBySide,
    // Скрытый для сторон журнал Actual — только для отладки и итогового разбора после боя.
    onCombatDebug: (entry) => {
      const cap = Math.max(0, Math.floor(Number(directFireRules.defaults?.combatDebugLogMaxEntries ?? 20)));
      state.combatDebugLog = (Array.isArray(state.combatDebugLog) ? state.combatDebugLog : []).filter((e) => e && e.turn === state.turn);
      if (cap > 0) {
        state.combatDebugLog.push({ turn: state.turn, ...entry });
        state.combatDebugLog = state.combatDebugLog.slice(-cap);
      }
    },
  });
  const buildPairCtx = (u, target) => {
    const base = buildBaseCtx();
    if (terrainEnv) {
      const pk = pairKey(u.id, target.id);
      let demEnv = demEnvPairCache.get(pk);
      if (demEnv === undefined) {
        try {
          demEnv = buildCombatEnvironmentForSquads(u, target, terrainEnv, state.engineering, {
            smokeClouds,
            includeReturnFire: true,
          });
        } catch {
          demEnv = null;
        }
        demEnvPairCache.set(pk, demEnv);
      }
      const losTerrain = battleLosTerrain(state, u.position, target.position);
      if (losTerrain !== undefined) base.terrain = losTerrain;
      if (demEnv) {
        // Явные state.coverBySoldierId имеют приоритет над DEM-укрытием.
        const mergedCover = { ...(demEnv.coverBySoldierId || {}), ...(state.coverBySoldierId || {}) };
        if (Object.keys(mergedCover).length > 0) base.coverBySoldierId = mergedCover;
        if (!hasCustomObstacles && demEnv.losByPair) {
          base.losByPair = { ...demEnv.losByPair, ...(state.losByPair || {}) };
        }
      }
    }
    return base;
  };

  const plans = [];
  const roeHolds = [];
  const fireRefusals = [];
  for (const u of units) {
    if (!u.fireTargetId) {
      u.fireManualOverride = false;
      u.fireTargetSource = null;
    }
    let target = null;
    let explicit = false;
    if (u.fireTargetId) {
      const t = findUnit(state, u.fireTargetId);
      if (t && unitAlive(t) && sideGroup(t.side) !== sideGroup(u.side)) { target = t; explicit = true; }
      else if (!t || !unitAlive(t)) {
        addLog(state, "combat", { unitId: u.id, side: u.side, category: "огонь", text: (u.name ?? u.id) + ": назначенная цель выведена из строя или отсутствует — цель огня снята." }, sink);
        u.fireTargetId = null;
        u.fireTargetSource = null;
        u.fireManualOverride = false;
      }
    }
    const morMod = getMoraleCombatModifiers(u);
    if (!morMod.canFire) {
      fireRefusals.push({ unitId: u.id, targetId: target?.id ?? null, reason: "morale", reasonRu: "мораль сломлена (" + morMod.stateRu + ") — огонь невозможен" });
      continue;
    }
    if (!target && canAutoFire(u)) {
      const picked = pickAutoFireTarget(state, u);
      if (picked) target = picked.e;
    }
    if (!target) {
      if (!canAutoFire(u)) {
        const off = autoFireOffReason(u);
        fireRefusals.push({ unitId: u.id, targetId: null, reason: off.reason, reasonRu: off.reasonRu });
      }
      continue;
    }
    const dTarget = distanceMeters(u.position, target.position);
    const commanded = isExplicitPlayerOrder(u, target, explicit);
    const roe = roeCheckForFire(state, u, target, commanded);
    if (roe && roe.allowed === false) {
      const rRu = roe.reasonRu || ("ROE «" + (roe.roeLabelRu ?? roe.roeMode) + "»");
      addLog(state, "combat", { unitId: u.id, side: u.side, category: "ROE", text: (u.name ?? u.id) + ": огонь по " + (target.name ?? target.id) + " не открыт — " + roe.reasonRu + " (ROE «" + (roe.roeLabelRu ?? roe.roeMode) + "»).", details: { targetId: target.id, roeMode: roe.roeMode, commanded } }, sink);
      roeHolds.push({ unitId: u.id, targetId: target.id, roeMode: roe.roeMode, reasonRu: roe.reasonRu });
      fireRefusals.push({ unitId: u.id, targetId: target.id, reason: "roe", reasonRu: rRu });
      continue;
    }
    if (!commanded) {
      const doc = effectiveDoctrineFor(state, u);
      if (doc) {
        const kc = knownContactForTarget(state, u.side, target);
        const opp = shouldEngageOpportunityTarget(doc, u, { affiliation: kc?.affiliation ?? "hostile", confirmedHostile: kc?.confirmedHostile !== false, distanceM: dTarget, targetId: target.id }, { distanceM: dTarget, shooterSide: u.side });
        if (!opp.shouldEngage) {
          addLog(state, "combat", { unitId: u.id, side: u.side, category: "ROE", text: (u.name ?? u.id) + ": " + opp.reasonRu + ".", details: { targetId: target.id, mode: opp.mode } }, sink);
          fireRefusals.push({ unitId: u.id, targetId: target.id, reason: "roe", reasonRu: opp.reasonRu });
          continue;
        }
      }
      const wraRes = wraCheckForUnitVsTarget(state, u, target, dTarget);
      if (!wraRes.allowed) {
        addLog(state, "combat", { unitId: u.id, side: u.side, category: "WRA", text: (u.name ?? u.id) + ": огонь по " + (target.name ?? target.id) + " запрещён WRA — " + wraRes.reasonRu + ".", details: { targetId: target.id } }, sink);
        fireRefusals.push({ unitId: u.id, targetId: target.id, reason: "wra", reasonRu: wraRes.reasonRu });
        continue;
      }
    }
    const preChk = terrainEnv ? canSquadEngage(u, target, { ...buildBaseCtx(), skipLosCheck: true }) : null;
    if (preChk && !preChk.ok) {
      const mapped = classifyEngageFailure(preChk.reason);
      fireRefusals.push({ unitId: u.id, targetId: target.id, reason: mapped.reason, reasonRu: preChk.reason || mapped.reasonRu });
      if (explicit) {
        addLog(state, "combat", { unitId: u.id, side: u.side, category: "огонь", text: (u.name ?? u.id) + " не может вести огонь по " + (target.name ?? target.id) + ": " + preChk.reason + ".", details: { targetId: target.id, rangeM: preChk.rangeM } }, sink);
      }
      continue;
    }
    const ctx = { ...buildPairCtx(u, target), moraleAccuracyMult: morMod.fireAccuracy, roeMode: roe?.roeMode ?? null, retargetUnits: knownEnemyUnitsBySide[sideGroup(u.side)] || [], defenderRetargetUnits: knownEnemyUnitsBySide[sideGroup(target.side)] || [] };
    const chk = canSquadEngage(u, target, ctx);
    if (!chk.ok) {
      const mapped = classifyEngageFailure(chk.reason);
      fireRefusals.push({ unitId: u.id, targetId: target.id, reason: mapped.reason, reasonRu: chk.reason || mapped.reasonRu });
      if (explicit) {
        addLog(state, "combat", { unitId: u.id, side: u.side, category: "огонь", text: (u.name ?? u.id) + " не может вести огонь по " + (target.name ?? target.id) + ": " + chk.reason + ".", details: { targetId: target.id, rangeM: chk.rangeM } }, sink);
      }
      continue;
    }
    plans.push({ u, target, explicit, d: dTarget, ctx });
  }
  plans.sort((a, b) => (Number(b.explicit) - Number(a.explicit)) || (a.d - b.d) || String(a.u.id).localeCompare(String(b.u.id)));

  for (const p of plans) {
    const key = pairKey(p.u.id, p.target.id);
    if (engagedPairs.has(key)) {
      const reasonRu = (p.u.name ?? p.u.id) + ": повторное огневое взаимодействие с " + (p.target.name ?? p.target.id) + " в этом ходу пропущено";
      fireRefusals.push({ unitId: p.u.id, targetId: p.target.id, reason: "already_engaged", reasonRu });
      addLog(state, "combat", { unitId: p.u.id, side: p.u.side, category: "огонь", text: reasonRu + ".", details: { targetId: p.target.id } }, sink);
      continue;
    }
    if (!unitAlive(p.u) || !unitAlive(p.target)) {
      const shooterDead = !unitAlive(p.u);
      const reasonRu = shooterDead
        ? (p.u.name ?? p.u.id) + ": огонь не открыт — подразделение небоеспособно"
        : (p.u.name ?? p.u.id) + ": огонь по " + (p.target.name ?? p.target.id) + " не открыт — цель небоеспособна";
      fireRefusals.push({ unitId: p.u.id, targetId: p.target.id, reason: shooterDead ? "shooter_ineffective" : "target_ineffective", reasonRu });
      addLog(state, "combat", { unitId: p.u.id, side: p.u.side, category: "огонь", text: reasonRu + ".", details: { targetId: p.target.id } }, sink);
      continue;
    }
    engagedPairs.add(key);
    const fireIntensity = p.u.fireIntensity || p.u.order?.fireIntensity || "normal";
    const useOoda = oodaRequestedFor(state, options, p.u, p.target);
    let res;
    let ooda = null;
    // Блок 4: ответный огонь обороняющегося — тоже самостоятельный огонь; weapons_hold и сломленная мораль его запрещают.
    const defenderCommanded = (p.target.fireTargetSource === "player" && p.target.fireTargetId === p.u.id) || (p.target.fireManualOverride === true && p.target.fireTargetId === p.u.id);
    const defenderMorMod = getMoraleCombatModifiers(p.target);
    const defenderRoe = roeCheckForFire(state, p.target, p.u, defenderCommanded);
    const defenderReturnAllowed = defenderMorMod.canFire !== false && !(defenderRoe && defenderRoe.allowed === false);
    if (!defenderReturnAllowed) {
      if (defenderMorMod.canFire === false) {
        fireRefusals.push({ unitId: p.target.id, targetId: p.u.id, reason: "morale", reasonRu: "мораль сломлена (" + defenderMorMod.stateRu + ") — ответный огонь невозможен", returnFire: true });
      } else if (defenderRoe && defenderRoe.allowed === false) {
        addLog(state, "combat", { unitId: p.target.id, side: p.target.side, category: "ROE", text: (p.target.name ?? p.target.id) + ": ответный огонь по " + (p.u.name ?? p.u.id) + " не открыт — " + defenderRoe.reasonRu + " (ROE «" + (defenderRoe.roeLabelRu ?? defenderRoe.roeMode) + "»).", details: { attackerId: p.u.id, roeMode: defenderRoe.roeMode } }, sink);
        roeHolds.push({ unitId: p.target.id, targetId: p.u.id, roeMode: defenderRoe.roeMode, reasonRu: defenderRoe.reasonRu, returnFire: true });
        fireRefusals.push({ unitId: p.target.id, targetId: p.u.id, reason: "roe", reasonRu: defenderRoe.reasonRu || ("ROE «" + (defenderRoe.roeLabelRu ?? defenderRoe.roeMode) + "»"), returnFire: true });
      }
    }
    if (useOoda && defenderReturnAllowed) {
      const eng = resolveSquadEngagement(p.u, p.target, {
        ...p.ctx,
        defenderMoraleAccuracyMult: defenderMorMod.fireAccuracy,
        defenderRoeMode: defenderRoe?.roeMode ?? null,
        returnFire: true,
        firedSoldierIds,
        fireIntensity,
        useOodaInitiative: true,
        oodaCtxA: options?.oodaCtxA ?? p.u.oodaCtx ?? state.oodaCtx?.[p.u.id] ?? {},
        oodaCtxB: options?.oodaCtxB ?? p.target.oodaCtx ?? state.oodaCtx?.[p.target.id] ?? {},
      });
      const av = eng.attackerVolley || {};
      const dv = eng.returnFireVolley || eng.defenderVolley || {};
      res = {
        ...eng,
        shots: av.shots ?? [],
        hits: av.hits ?? 0,
        returnFire: { shots: dv.shots ?? [], hits: dv.hits ?? 0, ammoSpent: dv.ammoSpent ?? eng.ammoSpent?.defender ?? 0 },
      };
      ooda = eng.ooda ?? null;
    } else {
      res = resolveSquadVolley(p.u, p.target, { ...p.ctx, defenderMoraleAccuracyMult: defenderMorMod.fireAccuracy, defenderRoeMode: defenderRoe?.roeMode ?? null, returnFire: defenderReturnAllowed, firedSoldierIds, fireIntensity });
    }
    reconcileVehicleLoss(state);
    underFire.add(p.target.id);
    const ret = res.returnFire;
    if (ret && (ret.shots?.length ?? 0) > 0) underFire.add(p.u.id);
    for (const le of res.logEntries || []) {
      const isRet = String(le.text || "").startsWith("Ответный огонь");
      addLog(state, "combat", { unitId: isRet ? p.target.id : p.u.id, side: isRet ? p.target.side : p.u.side, category: "огонь", text: le.text, details: { attackerId: p.u.id, targetId: p.target.id, returnFire: isRet } }, sink);
    }
    const wounds = (res.casualties || []).map((c) => ({ soldierId: c.victimId ?? c.soldierId ?? c.id ?? null, severity: c.severity ?? c.woundLevel ?? null, unitId: c.unitId ?? null }));
    if ((res.shots?.length ?? 0) > 0 || (ret?.shots?.length ?? 0) > 0) {
      const alreadyHadContact = (state.aar?.events || []).some((e) => e.type === "first_contact" || e.type === "contact");
      recordAar(state, {
        type: alreadyHadContact ? "contact" : "first_contact",
        side: p.u.side,
        unitId: p.u.id,
        position: p.u.position,
        cause: "Огневое соприкосновение на дистанции " + Math.round(res.rangeM ?? p.d) + " м",
        effect: "Выстрелов " + (res.shots?.length ?? 0) + ", попаданий " + (res.hits ?? 0) + "; ответный огонь: " + (ret?.shots?.length ?? 0) + "/" + (ret?.hits ?? 0),
      });
    }
    if ((res.shots?.length ?? 0) > 0 || (ret?.shots?.length ?? 0) > 0) {
      const bdaPairs = [
        [p.u, p.target, (res.hits ?? 0) > 0],
        [p.target, p.u, (ret?.hits ?? 0) > 0],
      ];
      for (const [obsU, tgtU, hitObserved] of bdaPairs) {
        const aliveAfter = (tgtU.soldiers || []).filter((x) => x && !soldierDead(x)).length;
        reportUnitIntel(state, obsU, {
          kind: "bda",
          id: "bda|" + obsU.id + "|" + tgtU.id + "|" + state.turn,
          observerId: obsU.id,
          targetId: tgtU.id,
          side: obsU.side,
          turn: state.turn,
          targetAliveCount: aliveAfter,
          targetDestroyed: !unitAlive(tgtU),
          vehicleDestroyed: vehicleLostState(tgtU),
          hitObserved,
        });
      }
    }
    engagements.push({
      attackerId: p.u.id,
      targetId: p.target.id,
      explicit: p.explicit,
      ...(ooda ? { ooda: deepClone(ooda), firstShooterId: ooda.firstShooterId ?? null } : {}),
      rangeM: res.rangeM ?? r1(p.d),
      returnFire: defenderReturnAllowed,
      fireIntensity,
      shots: res.shots?.length ?? 0,
      hits: res.hits ?? 0,
      returnShots: ret?.shots?.length ?? 0,
      returnHits: ret?.hits ?? 0,
      ammoSpent: res.ammoSpent ?? null,
      attackerAmmoSpent: typeof res.ammoSpent === "number" ? res.ammoSpent : (res.ammoSpent?.attacker ?? 0),
      returnAmmoSpent: typeof ret?.ammoSpent === "number" ? ret.ammoSpent : (res.ammoSpent?.defender ?? 0),
      casualties: wounds,
      ok: res.ok,
    });
  }

  // Огневая поддержка / ОВгП (src/fire_support.js + передача залпов в КБР + зоны огня resolveFireZonesTurn + хук Волны A).
  const artilleryResult = runNativeFireSupport(state, underFire, sink, terrainEnv);
  let fireZonesResult = null;
  if (state.fireZones?.zones && Object.keys(state.fireZones.zones).length > 0) {
    try {
      const views = {
        zsu: state.intelViews?.zsu ?? buildIntelViewForSide(state, "zsu", { turn: state.turn }),
        rf: state.intelViews?.rf ?? buildIntelViewForSide(state, "rf", { turn: state.turn }),
      };
      fireZonesResult = resolveFireZonesTurn(state, {
        turn: state.turn,
        rng: state.rng,
        views,
        onVehicleImpact: (unit, impact, spec, rng) => applyIndirectImpactToVehicle(unit, impact, spec, rng || state.rng),
      });
      for (const ev of fireZonesResult?.events || []) {
        for (const hitU of ev?.units || []) {
          if (!hitU?.unitId) continue;
          underFire.add(hitU.unitId);
          const tu = findUnit(state, hitU.unitId);
          if (tu) tu.underArtilleryThisTurn = true;
        }
      }
      for (const zr of fireZonesResult?.zoneReports || []) {
        for (const l of zr?.logEntries || []) {
          addLog(state, "combat", { category: "зона огня", text: typeof l === "string" ? l : (l.textRu ?? l.text ?? String(l)) }, sink);
        }
      }
    } catch { /* ignore */ }
  }
  const hookResult = runFireSupport(state, options, sink);
  const fireSupport = {
    ...hookResult,
    artilleryEvents: artilleryResult.events,
    fireZones: fireZonesResult,
    cbrTracks: artilleryResult.cbrTracks,
    smokeScreens: state.fireSupport?.smokeScreens?.length ?? 0,
    illuminationZones: state.fireSupport?.illuminationZones?.length ?? 0,
  };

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
      addLog(state, "combat", { unitId: u.id, side: u.side, category: "подавление", text: (u.name ?? u.id) + ": подавление " + r1(before) + " → " + r1(after) + (fired ? " (под огнём, медленный спад)" : " (вне огня)") + "." }, sink);
    }
  }
  breakEmconAfterCombat(state, sink);
  const vehicleFires = stepVehicleFires(state, sink);
  reconcileVehicleLoss(state);
  for (const u of state.units || []) {
    if (!u) continue;
    const burning = [u.damageState, u.vehicle && u.vehicle !== u ? u.vehicle.damageState : null]
      .some((ds) => ds && ds.fire?.active === true);
    if (burning || vehicleLostState(u)) dismountLivingSoldiers(u);
  }
  return { engagements, fireSupport, suppressionDecay: decay, roeHolds, fireRefusals, vehicleFires };
}

function runNativeFireSupport(state, underFire, sink, terrainEnv) {
  const fs = state.fireSupport;
  const activeWork = Boolean(
    fs && (
      (fs.missions || []).some((m) => m && m.status !== "completed" && m.status !== "cancelled") ||
      (fs.smokeScreens?.length ?? 0) > 0 ||
      (fs.illuminationZones?.length ?? 0) > 0
    )
  );
  if (!activeWork) {
    if (fs) {
      fs.turn = state.turn;
      if (Number.isFinite(state.turnDurationMin) && state.turnDurationMin > 0) fs.turnMinutes = state.turnDurationMin;
    }
    return { events: [], cbrTracks: [] };
  }

  const cbrTracks = [];
  try {
    if (Number.isFinite(state.turnDurationMin) && state.turnDurationMin > 0) fs.turnMinutes = state.turnDurationMin;
    const res = advanceFireSupportTurn(fs, state.units, {
      rng: state.rng,
      turn: state.turn,
      engineering: state.engineering,
      onVehicleImpact: (unit, impact, spec, rng) => applyIndirectImpactToVehicle(unit, impact, spec, rng || state.rng),
    });
    if (state._turnMeta) state._turnMeta.fireSupportReport = res;
    for (const l of res.logEntries || []) {
      addLog(state, "combat", {
        category: "огневая поддержка",
        text: typeof l === "string" ? l : l.text,
        details: l.details ?? undefined,
      }, sink);
    }
    for (const ev of res.events || []) {
      if (ev.type !== "salvo") continue;
      for (const hitU of ev.units || []) {
        if (!hitU?.unitId) continue;
        underFire.add(hitU.unitId);
        const targetU = findUnit(state, hitU.unitId);
        if (targetU) targetU.underArtilleryThisTurn = true;
      }
      const mission = (fs.missions || []).find((m) => m.id === ev.missionId) ?? null;
      const battery = mission ? getBattery(fs, mission.batteryId) : null;
      recordAar(state, {
        type: "artillery_strike",
        side: battery?.side ?? mission?.side ?? null,
        unitId: battery?.id ?? null,
        position: mission?.target ?? null,
        cause: "Залп ОВгП (" + (battery?.nameRu ?? ev.missionId) + ", " + ev.rounds + " сн.)",
        effect: "Поражено подразделений: " + (ev.units?.length ?? 0) + ", дымовых завес: " + (ev.smoke?.length ?? 0),
      });
      // Передача выстрела в КБР противника (src/sensor_fusion.js).
      if (battery?.position && mission?.target && (state.cbrRadars?.length ?? 0) > 0) {
        const bSide = sideGroup(battery.side);
        for (const radar of state.cbrRadars) {
          if (!radar || radar.active === false) continue;
          if (radar.side && bSide && sideGroup(radar.side) === bSide) continue;
          try {
            const cbr = trackArtilleryShot(
              radar,
              {
                launchPos: battery.position,
                impactPos: mission.target,
                weaponType: battery.assetId ?? "howitzer",
                turn: state.turn,
              },
              { rng: state.rng, env: terrainEnv ? { elevationAt: (a, b) => terrainEnv.elevationAt(a, b) } : undefined, turn: state.turn },
            );
            for (const line of cbr.logEntries || []) {
              addLog(state, "combat", { side: radar.side ?? null, category: "КБР", text: line }, sink);
            }
            if (cbr.detected) {
              const contact = cbr.contact ?? {
                sourceType: "cbr",
                side: radar.side ?? null,
                radarId: cbr.radarId ?? radar.id,
                position: cbr.estimatedLaunchPos ?? cbr.launchEstimate ?? battery.position,
                uncertaintyRadiusM: cbr.cepM ?? cbr.errorRadiusM ?? 80,
                confidence: cbr.confidence ?? 0.85,
                turn: state.turn,
                batteryId: battery.id,
              };
              cbrTracks.push(contact);
              try { addSensorContact(state.sensorFusion, contact); } catch { /* ignore */ }
            }
          } catch {
            // Безопасный пропуск.
          }
        }
      }
    }
    return { events: res.events || [], cbrTracks };
  } catch (e) {
    addLog(state, "combat", { category: "огневая поддержка", text: "Ошибка ОВгП: " + (e?.message ?? e) }, sink);
    return { events: [], cbrTracks: [] };
  }
}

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

// ------------------------------------------------------------------ Фаза 6: TCCC (строго 1×), мораль, снабжение, Unit Entity, Победа, AAR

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

// ---------------------------------------------------------------------------
// Восстановление машин: классификация → груз/люди → ремонт → замена экипажа.
// Место в ходе: начало фазы 6 (TCCC), после боя и пожаров техники (фаза 5),
// до продвижения таймлайнов TCCC и до челночной эвакуации (6a), чтобы раненые
// из машин уже существовали и были собраны до медицинского тика.
// Порядок для каждой машины фиксирован: classify → cargo/crew → repair → recrew.
// Случайность: createRng(seed|turn|vehicleId|stage).
// ---------------------------------------------------------------------------

let vehicleCasevacApi = null;

/** Подключение модуля эвакуации из машин (src/vehicle_casevac.js, MEDMODEL). Без регистрации движок работает без него. */
export function registerVehicleCasevacApi(api) {
  vehicleCasevacApi = api && typeof api === "object" ? api : null;
  return vehicleCasevacApi;
}

function vehicleCasevacApiFor(options) {
  const o = options && options.vehicleCasevacApi;
  return o && typeof o === "object" ? o : vehicleCasevacApi;
}

function inVehicleCasevac(api, state, soldierId) {
  if (!api || typeof api.isInVehicleCasevac !== "function" || soldierId == null) return false;
  try { return api.isInVehicleCasevac(state, soldierId) === true; } catch { return false; }
}

function isVehicleUnitForRecovery(u) {
  if (!u) return false;
  if (u.vehicle && typeof u.vehicle === "object" && u.vehicle !== u) return true;
  if (u.damageState && typeof u.damageState === "object") return true;
  if (u.vehicleProfileId || u.vehicleLost === true) return true;
  return Boolean(vehicleProfileOf(u));
}

function recoveryRng(state, unitId, stage) {
  return createRng(String(state.seed ?? 1) + "|" + state.turn + "|" + String(unitId ?? "") + "|" + stage);
}

function cargoHolder(u) {
  if (u?.cargo && typeof u.cargo === "object") return u.cargo;
  const v = u?.vehicle && u.vehicle !== u ? u.vehicle : null;
  if (v?.cargo && typeof v.cargo === "object") return v.cargo;
  return null;
}

function addVehicleLossWound(s, severity, turn, cause) {
  if (!s.statuses || typeof s.statuses !== "object") s.statuses = {};
  if (!Array.isArray(s.statuses.wounds)) s.statuses.wounds = [];
  let wound;
  try {
    wound = inflictWound(s, { severity, location: "torso", woundType: "fragmentation" });
  } catch {
    wound = { id: (s.id ?? "s") + "_w" + (s.statuses.wounds.length + 1), severity, woundLevel: severity, location: "torso", woundType: "fragmentation" };
    s.statuses.wounds.push(wound);
  }
  wound.cause = cause;
  wound.turn = turn;
  return wound;
}

/**
 * Люди внутри уничтоженной машины: исходы по модели выхода из горящей машины
 * (data/vehicle_fire_casualty_params.json, катастрофический пожар). Уже спешенные
 * (в том числе вышедшие при пожаре) повторно не бросаются. Один раз на потерю машины.
 */
function resolveDestroyedVehicleOccupants(state, u, sink) {
  if (u.vehicleOccupantsResolved === true) return null;
  u.vehicleOccupantsResolved = true;
  const params = vehicleFireCasualtyParams;
  const dist = params.catastrophic;
  const mounted = (u.soldiers || []).filter((s) => s && !soldierDead(s) && (soldierMountedInVehicle(s, u) || s.pendingVehicleLossResolution === true));
  for (const s of u.soldiers || []) if (s) delete s.pendingVehicleLossResolution;
  let escaped = 0;
  let wounded = 0;
  let killed = 0;
  mounted.forEach((s, index) => {
    const rng = recoveryRng(state, (u.id ?? "") + "|" + (s.id ?? index), "occupants");
    const roll = rng.next();
    const pUnhurt = Math.max(0, Number(dist.escapedUnhurt) || 0);
    const pWounded = Math.max(0, Number(dist.escapedWounded) || 0);
    if (roll < pUnhurt) {
      placeDismountedBesideVehicle(s, u, index);
      escaped += 1;
    } else if (roll < pUnhurt + pWounded) {
      addVehicleLossWound(s, pickWeighted(rng, params.woundSeverity.catastrophic), state.turn, "vehicle_destroyed");
      placeDismountedBesideVehicle(s, u, index);
      escaped += 1;
      wounded += 1;
    } else {
      addVehicleLossWound(s, "severe", state.turn, "vehicle_destroyed");
      s.alive = false;
      s.statuses.casualtyStatus = "dead";
      s.statuses.consciousness = "dead";
      s.combatCapable = false;
      s.deathCause = "vehicle_destroyed";
      s.deathTurn = state.turn;
      if (s.tccc && s.tccc.casualty) s.tccc.casualty.alive = false;
      refreshSoldierMedicalState(s);
      killed += 1;
    }
  });
  if (mounted.length) {
    addLog(state, "tccc", {
      unitId: u.id, side: u.side, category: "восстановление машин",
      text: "«" + (u.name ?? u.id) + "»: машина уничтожена — в машине было " + mounted.length + ", покинули машину " + escaped + " (из них ранены " + wounded + "), погибли " + killed + ".",
      details: { mounted: mounted.length, escaped, wounded, killed },
    }, sink);
  }
  return { mounted: mounted.length, escaped, wounded, killed };
}


// ---------------------------------------------------------------------------
// Маршрут к цели задачи логистики.
// Обход известного противника: если на отрезке «средство → цель» есть контакт Known
// (detected/identified) ближе REPAIR_THREAT_CLEARANCE_M, добавляется промежуточная точка
// в сторону от контакта. Точка остановки — в 150 м от цели со стороны средства,
// то есть на своей стороне; если рядом с ней известный противник, выбирается точка
// в 150 м от цели в сторону от противника.
// ---------------------------------------------------------------------------

const REPAIR_RANGE_M = 200;
const REPAIR_STOP_M = 150;
const REPAIR_THREAT_CLEARANCE_M = 500;

// Старые сохранения: переносим только существующие данные логистики; пустое поле не создаём.
function ensureLogisticsBySide(state) {
  if (!state || typeof state !== "object") return;
  if (state.logisticsBySide && typeof state.logisticsBySide === "object") return;
  const fromSetup = [state.setup?.logisticsBySide, state.sandboxSetup?.logisticsBySide]
    .find((x) => x && typeof x === "object" && Object.keys(x).length > 0);
  if (fromSetup) state.logisticsBySide = fromSetup;
}

function pointSegmentDistanceM(p, a, b) {
  try {
    const P = toUtmInFrame(p, null, [a, b]);
    const A = toUtmInFrame(a, P, [b]);
    const B = toUtmInFrame(b, A, [P]);
    const dx = B.eastingM - A.eastingM; const dy = B.northingM - A.northingM;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((P.eastingM - A.eastingM) * dx + (P.northingM - A.northingM) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(P.eastingM - (A.eastingM + t * dx), P.northingM - (A.northingM + t * dy));
  } catch { return Infinity; }
}

function bearingOffset(from, to) {
  const F = toUtmInFrame(from, null, [to]);
  const T = toUtmInFrame(to, F);
  return { e: T.eastingM - F.eastingM, n: T.northingM - F.northingM };
}

function offsetByVector(origin, e, n, distM) {
  const len = Math.hypot(e, n) || 1;
  const p = offsetMeters(origin, (e / len) * distM, (n / len) * distM);
  return { lat: p.lat, lon: p.lon };
}

/** Маршрут ремонтника: промежуточная точка обхода известного противника и точка остановки у машины. */
function planRepairDispatchRoute(state, repair, vehicle) {
  const threats = (knownThreatsBySide(state)[sideGroup(repair.side)] || []).filter((t) => t.position);
  let stop;
  const back = bearingOffset(vehicle.position, repair.position);
  stop = offsetByVector(vehicle.position, back.e, back.n, REPAIR_STOP_M);
  const nearStop = threats
    .map((t) => ({ t, d: distanceMeters(stop, t.position) }))
    .filter((x) => x.d < REPAIR_THREAT_CLEARANCE_M)
    .sort((a, b) => a.d - b.d || a.t.id.localeCompare(b.t.id))[0];
  if (nearStop) {
    const away = bearingOffset(nearStop.t.position, vehicle.position);
    stop = offsetByVector(vehicle.position, away.e, away.n, REPAIR_STOP_M);
  }
  const waypoints = [];
  const blocking = threats
    .map((t) => ({ t, d: pointSegmentDistanceM(t.position, repair.position, stop) }))
    .filter((x) => x.d < REPAIR_THREAT_CLEARANCE_M)
    .sort((a, b) => a.d - b.d || a.t.id.localeCompare(b.t.id))[0];
  if (blocking) {
    const dir = bearingOffset(repair.position, stop);
    // Перпендикуляр к направлению движения, в сторону от контакта.
    let pe = -dir.n; let pn = dir.e;
    const rel = bearingOffset(blocking.t.position, repair.position);
    if (pe * rel.e + pn * rel.n < 0) { pe = -pe; pn = -pn; }
    waypoints.push(offsetByVector(blocking.t.position, pe, pn, REPAIR_THREAT_CLEARANCE_M + 200));
  }
  waypoints.push(stop);
  return { waypoints, avoided: Boolean(blocking || nearStop) };
}

function assignRepairRoute(state, repair, waypoints) {
  const built = buildManeuverRoute(state, repair, waypoints, repair.maneuverMode ?? "contact");
  if (!built.found) return { ok: false, reason: built.reason ?? "маршрут не найден" };
  repair.route = makeUnitRouteObject(state, repair, waypoints.map((p) => posOf(p) ?? p), built.route, null, null);
  if (repair.tacticalAction && HOLD_ACTIONS.has(repair.tacticalAction)) repair.tacticalAction = null;
  recomputeEta(state, repair);
  return { ok: true };
}

/** Миграция старых сохранений: отменяет автоматические выезды ремонтников прежнего движка. */
export function dropLegacyRepairDispatch(state) {
  if (!state || typeof state !== "object" || !Object.prototype.hasOwnProperty.call(state, "repairDispatch")) return false;
  delete state.repairDispatch;
  for (const u of state.units || []) {
    if (u && u.route && typeof u.route === "object" && Object.prototype.hasOwnProperty.call(u.route, "repairDispatchFor")) {
      u.route = null;
      u.etaMin = 0;
      u.etaTurns = 0;
    }
  }
  addLog(state, "command", {
    category: "восстановление машин",
    text: "Автоматические выезды ремонтников из старого сохранения отменены. Ремонт выполняется только по назначенной задаче логистики.",
  });
  return true;
}


// ---------------------------------------------------------------------------
// Исполнение очереди задач логистики (контракт logistics_task_queue_contract.md).
// Правило: автоматической логистики нет; ремонтные подразделения выезжают только
// по назначенной задаче. Назначение выполняет игрок, а для сторон ИИ —
// generateLogisticsRequests (назначение по замыслу стороны, SANDBOX).
// На каждое средство — одна задача за раз: по приоритету, затем по порядку очереди.
// Статусы: assigned → en_route → executing → done / failed.
// ---------------------------------------------------------------------------

let logisticsEvacHandler = null;

/** Обработчик задач evac_casualties (MEDMODEL). Без обработчика задача остаётся assigned. */
export function registerLogisticsEvacHandler(handler) {
  logisticsEvacHandler = typeof handler === "function" ? handler : null;
  return logisticsEvacHandler;
}
registerLogisticsEvacHandler(handleEvacCasualtiesTask);

const LOGISTICS_TASK_PRIORITY_RANK = { high: 0, normal: 1, low: 2 };
const LOGISTICS_TASK_OPEN = new Set(["assigned", "en_route", "executing"]);

function logisticsAssetUnit(state, side, assetId) {
  const units = state.units || [];
  const direct = units.find((u) => u && String(u.id) === String(assetId));
  if (direct) return direct;
  for (const net of [state.logisticsBySide?.[side], state.sandboxSetup?.logisticsBySide?.[side], state.setup?.logisticsBySide?.[side]]) {
    const c = net?.carriers?.find((x) => x && String(x.id) === String(assetId));
    if (c) return units.find((u) => u && String(u.id) === String(c.unitId)) ?? null;
  }
  return null;
}

function logisticsTarget(state, task) {
  if (task.targetUnitId != null) {
    const u = (state.units || []).find((x) => x && String(x.id) === String(task.targetUnitId));
    return u ? { unit: u, position: u.position } : null;
  }
  if (task.pointId != null) {
    const id = String(task.pointId);
    const u = (state.units || []).find((x) => x && (String(x.id) === id || String(x.id) === id.split(":")[0]));
    if (u) return { unit: u, position: u.position };
    const pools = [state.logisticsPoints, state.points];
    for (const p of pools) {
      const hit = Array.isArray(p) ? p.find((x) => x && String(x.id ?? x.pointId) === id) : null;
      if (hit?.position) return { unit: null, position: hit.position };
    }
  }
  return null;
}

function setLogisticsTaskStatus(task, status, reasonRu) {
  task.status = status;
  if (reasonRu !== undefined) task.reasonRu = reasonRu;
}

function deliverLogisticsSupply(task, target) {
  const cargo = task.cargo && typeof task.cargo === "object" ? task.cargo : {};
  if (task.kind === "supply_water_rations") {
    const e = target.endurance && typeof target.endurance === "object" ? target.endurance : null;
    const add = (key, alt, amount) => {
      if (!(amount > 0)) return 0;
      if (e && typeof e[key] === "number") { e[key] += amount; return amount; }
      if (typeof target[alt] === "number") { target[alt] += amount; return amount; }
      if (e) { e[key] = amount; return amount; }
      target[alt] = amount;
      return amount;
    };
    const w = add("waterL", "waterL", Number(cargo.waterL) || 0);
    const r = add("rations", "rations", Number(cargo.rations) || 0);
    return { ok: true, waterL: w, rations: r };
  }
  const delivery = task.kind === "supply_fuel"
    ? { fuelLiters: Number(cargo.fuelLiters) || 0 }
    : { ammo: cargo.ammoByType && typeof cargo.ammoByType === "object" ? { ...cargo.ammoByType } : (cargo.ammo ?? {}) };
  const res = executeResupply(target, delivery);
  return { ok: res.ok !== false, report: res.report };
}

// Солдаты резерва под эвакуацией из машин не становятся заменой экипажа.
function availableRecrewDonors(state, donor, options) {
  const api = vehicleCasevacApiFor(options);
  const soldiers = Array.isArray(donor.soldiers) ? donor.soldiers : [];
  if (soldiers.length) {
    return soldiers.filter((s) => s && !soldierDead(s) && !inVehicleCasevac(api, state, s.id)).length;
  }
  return Number(donor.personnelCount) || 0;
}

function recrewFromLogisticsDonor(state, vehicle, donor, options) {
  const api = vehicleCasevacApiFor(options);
  const held = [];
  if (Array.isArray(donor.soldiers) && api) {
    donor.soldiers = donor.soldiers.filter((s, i) => {
      if (s && inVehicleCasevac(api, state, s.id)) { held.push({ i, s }); return false; }
      return true;
    });
  }
  try {
    if (held.length && donor.soldiers.length === 0) {
      return { ok: false, reasonRu: "В резерве недостаточно живых солдат вне эвакуации: нужно " + recrewCountFor(vehicle) + ", есть 0." };
    }
    return recrewVehicle(vehicle, donor, state);
  } finally {
    for (const h of held.reverse()) donor.soldiers.splice(Math.min(h.i, donor.soldiers.length), 0, h.s);
  }
}

function stepLogisticsTaskQueueTurn(state, sink, options = {}) {
  const results = [];
  const store = state.logisticsTasksBySide;
  if (!store || typeof store !== "object") return results;
  const log = (u, text, details) => addLog(state, "tccc", { unitId: u?.id ?? null, side: u?.side ?? null, category: "логистика", text, details }, sink);
  const label = (u) => "«" + (u?.name ?? u?.id ?? "?") + "»";
  const evac = options?.logisticsEvacHandler === null ? null : (options?.logisticsEvacHandler ?? logisticsEvacHandler);

  for (const side of Object.keys(store).sort()) {
    const q = store[side];
    if (!q || !Array.isArray(q.tasks)) continue;
    const byAsset = new Map();
    for (const t of q.tasks) {
      if (!t || !LOGISTICS_TASK_OPEN.has(t.status) || t.assignedAssetId == null) continue;
      const k = String(t.assignedAssetId);
      if (!byAsset.has(k)) byAsset.set(k, []);
      byAsset.get(k).push(t);
    }
    for (const assetId of [...byAsset.keys()].sort()) {
      const queue = byAsset.get(assetId).sort((a, b) =>
        ((LOGISTICS_TASK_PRIORITY_RANK[a.priority] ?? 1) - (LOGISTICS_TASK_PRIORITY_RANK[b.priority] ?? 1)) || ((a.order ?? 0) - (b.order ?? 0)) || String(a.id).localeCompare(String(b.id)));
      // Одна задача за раз: сначала уже начатая, иначе первая по приоритету и порядку.
      const task = queue.find((t) => t.status === "en_route" || t.status === "executing") ?? queue[0];
      const asset = logisticsAssetUnit(state, side, assetId);
      const failTask = (reasonRu) => {
        setLogisticsTaskStatus(task, "failed", reasonRu);
        if (asset?.route && asset.route.logisticsTaskFor === task.id) asset.route = null;
        log(asset, label(asset) + ": задача " + task.id + " не выполнена — " + reasonRu, { taskId: task.id, status: "failed" });
        results.push({ taskId: task.id, status: "failed", reasonRu });
      };
      if (task.kind === "evac_casualties") {
        if (typeof evac === "function") {
          try { evac(state, task, { turnNumber: state.turn, turnMinutes: state.turnDurationMin, assetUnit: asset }); } catch (e) { /* обработчик отвечает за статус */ }
        }
        results.push({ taskId: task.id, status: task.status, evac: typeof evac === "function" });
        continue;
      }
      const isRecrew = task.kind === "recrew_vehicle";
      if (!asset) { failTask(isRecrew ? "Резервное подразделение не найдено." : "Назначенное средство не найдено."); continue; }
      if (isRecrew) {
        // Резерв может быть пешим подразделением: состояние машины донора не проверяем.
        const donorSoldiers = Array.isArray(asset.soldiers) ? asset.soldiers.filter(Boolean) : [];
        const living = donorSoldiers.length ? donorSoldiers.filter((s) => !soldierDead(s)).length : (Number(asset.personnelCount) || 0);
        if (living <= 0) {
          failTask("Резервное подразделение " + label(asset) + " погибло: живых солдат нет.");
          continue;
        }
      } else {
        const assetState = classifyVehicleState(asset);
        if (!unitAlive(asset) || assetState === "destroyed" || assetState === "crew_lost" || asset.vehicleLost === true) {
          failTask("Средство " + label(asset) + " потеряно или без экипажа.");
          continue;
        }
      }
      const tgt = logisticsTarget(state, task);
      if (!tgt || !tgt.position) { failTask("Цель задачи отсутствует."); continue; }
      if (tgt.unit && (!unitAlive(tgt.unit) && classifyVehicleState(tgt.unit) !== "immobilized" && classifyVehicleState(tgt.unit) !== "crew_lost")) {
        // цель без живых бойцов, но машина может быть обездвижена — проверяем ниже
      }
      if (tgt.unit && classifyVehicleState(tgt.unit) === "destroyed") { failTask("Целевая машина уничтожена."); continue; }
      if (isRecrew) {
        if (!tgt.unit) { failTask("Цель замены экипажа не является машиной."); continue; }
        if (!crewLost(tgt.unit)) { failTask("Замена экипажа нужна, когда экипаж погиб."); continue; }
        const need = recrewCountFor(tgt.unit);
        const have = availableRecrewDonors(state, asset, options);
        if (have < need) {
          failTask("В резерве " + label(asset) + " недостаточно живых солдат: нужно " + need + ", есть " + have + ".");
          continue;
        }
      }
      const isVehicleJob = task.kind === "repair" || task.kind === "recover_vehicle";
      if (isVehicleJob && tgt.unit) {
        const ts = classifyVehicleState(tgt.unit);
        if (task.status !== "executing" && ts !== "immobilized" && ts !== "crew_lost") {
          if (tgt.unit.repair?.status === "completed" || ts === "operational") { failTask("Целевая машина больше не требует ремонта или эвакуации."); continue; }
        }
      }
      const dist = asset.position && tgt.position ? distanceMeters(asset.position, tgt.position) : Infinity;
      const arrived = dist <= REPAIR_RANGE_M;

      if (task.status === "assigned" || (task.status === "en_route" && !arrived)) {
        if (!arrived) {
          const onRoute = asset.route && asset.route.logisticsTaskFor === task.id;
          if (!onRoute) {
            const plan = planRepairDispatchRoute(state, asset, { position: tgt.position });
            const a = assignRepairRoute(state, asset, plan.waypoints);
            if (!a.ok) { failTask("Маршрут к цели невозможен: " + a.reason + "."); continue; }
            asset.route.logisticsTaskFor = task.id;
            log(asset, label(asset) + ": выдвигается к цели задачи " + task.id + " (" + Math.round(dist) + " м)" + (plan.avoided ? ", маршрут в обход известного противника" : "") + ".", { taskId: task.id });
          }
          if (task.status === "assigned") setLogisticsTaskStatus(task, "en_route", "Средство выдвигается к цели.");
          results.push({ taskId: task.id, status: task.status });
          continue;
        }
      }

      if (task.status !== "executing") {
        if (asset.route && asset.route.logisticsTaskFor === task.id) asset.route = null;
        setLogisticsTaskStatus(task, "executing", "Средство прибыло, работа начата.");
        log(asset, label(asset) + ": прибыло к цели задачи " + task.id + " (" + Math.round(dist) + " м), работа начата.", { taskId: task.id });
      }

      if (isRecrew) {
        const r = recrewFromLogisticsDonor(state, tgt.unit, asset, options);
        if (!r || !r.ok) {
          failTask(r?.reasonRu || "Экипаж не заменён.");
          continue;
        }
        setLogisticsTaskStatus(task, "done", r.reasonRu);
        log(tgt.unit, label(tgt.unit) + ": задача " + task.id + " выполнена — " + r.reasonRu, { taskId: task.id, status: "done" });
        results.push({ taskId: task.id, status: "done" });
        continue;
      }

      if (isVehicleJob) {
        const v = tgt.unit;
        if (!v) { failTask("Цель ремонта или эвакуации не является машиной."); continue; }
        if (!(v.repair && v.repair.status === "in_progress" && v.repair.maintenanceUnitId === asset.id) && !(v.repair && v.repair.status === "completed")) {
          const r = requestRepair(v, asset);
          if (!r.ok) {
            if (v.repair && v.repair.status === "in_progress") { results.push({ taskId: task.id, status: task.status }); continue; }
            failTask(r.reasonRu);
            continue;
          }
          log(v, label(v) + ": " + r.reasonRu + " Работу выполняет " + label(asset) + " по задаче " + task.id + ".");
        }
        if (v.repair && v.repair.status === "completed") {
          setLogisticsTaskStatus(task, "done", task.kind === "recover_vehicle" ? "Машина восстановлена." : "Ремонт завершён.");
          log(v, label(v) + ": задача " + task.id + " выполнена — " + task.reasonRu, { taskId: task.id, status: "done" });
        }
        results.push({ taskId: task.id, status: task.status });
        continue;
      }

      if (!tgt.unit) { failTask("Цель снабжения не является подразделением."); continue; }
      const d = deliverLogisticsSupply(task, tgt.unit);
      if (!d.ok) { failTask("Снабжение не доставлено."); continue; }
      setLogisticsTaskStatus(task, "done", "Снабжение доставлено.");
      log(tgt.unit, label(tgt.unit) + ": задача " + task.id + " выполнена — снабжение доставлено силами " + label(asset) + ".", { taskId: task.id, status: "done" });
      results.push({ taskId: task.id, status: "done" });
    }
  }
  return results;
}

function stepVehicleRecoveryTurn(state, sink, options = {}) {
  const api = vehicleCasevacApiFor(options);
  const results = [];
  const units = (state.units || []).filter((u) => u && isVehicleUnitForRecovery(u));
  const label = (u) => "«" + (u.name ?? u.id) + "»";
  const log = (u, text) => addLog(state, "tccc", { unitId: u.id, side: u.side, category: "восстановление машин", text }, sink);
  const rowOf = (u) => results.find((r) => r.unit === u);

  // 1. Классификация и разрешение последствий для людей и груза.
  const classes = new Map();
  for (const u of units) {
    const cls = classifyVehicleState(u);
    classes.set(u, cls);
    const row = { unit: u, unitId: u.id ?? null, state: cls, occupants: null, cargo: null, repair: null, recrew: null, casevac: null };
    results.push(row);
    if (cls === "destroyed") {
      u.vehicleLost = true;
      if (u.vehicle && u.vehicle !== u) u.vehicle.destroyed = true;
      row.occupants = resolveDestroyedVehicleOccupants(state, u, sink);
      const cargo = cargoHolder(u);
      if (cargo && cargo.lost !== true) {
        cargo.lost = true;
        cargo.availableForPickup = false;
        row.cargo = { lost: true };
        log(u, label(u) + ": машина уничтожена, груз потерян.");
      }
    }
    if (cls === "destroyed" || cls === "immobilized") {
      // Эвакуация из машин: после разрешения последствий для людей, чтобы раненые уже были.
      if (api && typeof api.collectVehicleCasualties === "function") {
        try {
          const c = api.collectVehicleCasualties(state, u, { turnNumber: state.turn, vehicleState: cls });
          row.casevac = c ? { ok: c.ok !== false, collected: Array.isArray(c.collected) ? c.collected.slice() : [] } : null;
        } catch (e) {
          row.casevac = { ok: false, error: String(e?.message ?? e) };
        }
      }
    }
  }
  const syncedSides = new Set();
  for (const u of units) {
    const cls = classes.get(u);
    if ((cls === "destroyed" || cls === "immobilized") && u.side && state.logisticsBySide?.[u.side] && !syncedSides.has(u.side)) {
      syncedSides.add(u.side);
      try { syncLogisticsCarrierLosses(state, u.side); } catch { /* сеть логистики не обязательна */ }
    }
  }

  // 2. Перегрузка груза с обездвиженной машины.
  for (const u of units) {
    if (classes.get(u) !== "immobilized") continue;
    const row = rowOf(u);
    const cargo = cargoHolder(u);
    if (!cargo || cargo.lost === true || cargo.transferredTo != null) continue;
    const receivers = units
      .filter((o) => o !== u && o.side === u.side && classes.get(o) === "operational")
      .map((o) => ({ o, d: o.position && u.position ? distanceMeters(u.position, o.position) : Infinity }))
      .filter((x) => Number.isFinite(x.d))
      .sort((a, b) => a.d - b.d || String(a.o.id).localeCompare(String(b.o.id)));
    for (const { o } of receivers) {
      const res = transferCargoFromImmobilized(u, o);
      if (res.ok) {
        row.cargo = { transferredTo: o.id ?? null };
        log(u, label(u) + ": груз обездвиженной машины перегружен на " + label(o) + ".");
        const net = state.logisticsBySide?.[u.side];
        if (net && Array.isArray(net.carriers)) {
          const from = net.carriers.find((c) => c.unitId === u.id || c.id === u.id);
          const to = net.carriers.find((c) => c.unitId === o.id || c.id === o.id);
          if (from && to) { try { pickupImmobilizedCargo(state, u.side, from.id, to.id); } catch { /* нет сети */ } }
        }
        break;
      }
    }
  }

  // 3a. Исполнение очереди задач логистики. Автоматический выезд ремонтников отключён:
  // requirement change 2027-01-01: repair only on player order per user.
  try { stepLogisticsRequestsTurn(state, { turn: state.turn }); } catch { /* заявки не обязательны */ }
  const logisticsTasks = stepLogisticsTaskQueueTurn(state, sink, options);

  // 3. Ремонт обездвиженных машин.
  for (const u of units) {
    const cls = classes.get(u);
    const row = rowOf(u);
    if (u.repair && u.repair.status === "in_progress") {
      const r = advanceRepair(u, state.turnDurationMin);
      row.repair = { ok: r.ok, completed: r.completed === true, status: u.repair.status };
      log(u, label(u) + ": " + r.reasonRu);
      if (r.completed) {
        u.vehicleOccupantsResolved = false;
        if (u.immobilized === true) u.immobilized = false;
        if (u.vehicle && u.vehicle !== u) {
          if (u.vehicle.immobilized === true) u.vehicle.immobilized = false;
          if (u.vehicle.mobility === "immobilized") u.vehicle.mobility = "ok";
        }
      }
    }
  }

  // 4. Замена экипажа выполняется только задачами recrew_vehicle из очереди логистики.
  // requirement change 2027-01-01: recrew only on player order per user.
  // ИИ назначает такие задачи через очередь по своему замыслу.
  for (const r of results) delete r.unit;
  return results;
}

function stepVehicleCasevacForTurn(state, sink, options = {}) {
  const api = vehicleCasevacApiFor(options);
  if (!api || typeof api.stepVehicleCasevacTurn !== "function") return null;
  const rng = state.rng && typeof state.rng.fork === "function" ? state.rng.fork("vehicle_casevac") : state.rng;
  try {
    const res = api.stepVehicleCasevacTurn(state, {
      turnMinutes: state.turnDurationMin,
      turnNumber: state.turn,
      rng,
      canAutoDispatch: (side) => !isPlayerControlledSide(state, side),
      skipTransportIds: getOpenEvacTaskAssetIds(state),
    });
    for (const ev of res?.events || []) {
      const text = typeof ev === "string" ? ev : ev?.text ?? ev?.textRu ?? null;
      if (text) addLog(state, "tccc", { category: "эвакуация из машин", text }, sink);
    }
    return res ?? null;
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) };
  }
}

function phaseTccc(state, sink, options = {}) {
  const events = [];
  const dt = state.turnDurationMin;
  ensureCasevacState(state);
  // Восстановление машин: после боя и пожаров, до таймлайнов TCCC и челночной эвакуации.
  const vehicleRecovery = stepVehicleRecoveryTurn(state, sink, options);
  // Раненые под управлением челночного CASEVAC: их таймлайн тикает только в stepCasevacShuttleTurn.
  const managedByShuttle = listCasevacManagedSoldierIds(state);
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
        recordAar(state, {
          type: "tccc_aid",
          side: u.side,
          unitId: u.id,
          soldierId: s.id,
          position: u.position,
          effect: "Оказана помощь TCCC (" + mode + ") бойцу " + (s.shortName ?? s.id),
        });
      }
      for (const line of r.logEntries || []) {
        addLog(state, "tccc", { unitId: u.id, side: u.side, category: "медицина", text: line, details: { soldierId: s.id, minute: s.goldenHourElapsedMin ?? 0 } }, sink);
      }
    }

    const before = new Map();
    for (const s of u.soldiers || []) if (s) before.set(s.id, Boolean(s.needsCasevac));

    // Единая шкала времени TCCC: строго 1× за ход через src/tccc_turn_bridge.js!
    const tr = advanceUnitTcccForTurn(u, { turnMinutes: dt, rng: state.rng, turnNumber: state.turn, skipSoldierIds: managedByShuttle });
    const needSet = new Set(tr.needsCasevac || []);
    for (const ev of tr.events || []) {
      const s = (u.soldiers || []).find((x) => x && x.id === ev.soldierId);
      events.push({ ...ev, unitId: u.id, goldenHourElapsedMin: s?.goldenHourElapsedMin ?? ev.minute ?? null });
      if (ev.type === "golden_hour_expired" || ev.type === "kia") {
        recordAar(state, {
          type: ev.type === "golden_hour_expired" ? "golden_hour_missed" : "casualty",
          side: u.side,
          unitId: u.id,
          soldierId: ev.soldierId ?? null,
          position: u.position,
          effect: ev.type === "golden_hour_expired" ? "Истёк золотой час TCCC" : "Гибель раненого бойца от кровопотери/шока",
        });
      }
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
        recordAar(state, {
          type: "casevac_requested",
          side: u.side,
          unitId: u.id,
          soldierId: s.id,
          position: u.position,
          effect: "Требуется эвакуация CASEVAC (" + s.casevacPriority + ") для " + (s.shortName ?? s.id),
        });
      }
      mirrorTcccFields(s, needs);
      // Смерть от ухудшения раны в TCCC пишет причину только в таймлайн (casualty.deathCause).
      // Переносим её на бойца, если своей причины ещё нет.
      if (soldierDead(s) && !s.deathCause && c.deathCause) {
        s.deathCause = c.deathCause;
        if (s.deathTurn == null) s.deathTurn = state.turn;
      }
    }

    // Восстановление усталости на месте и подсчёт личного БК.
    if (!unitAlive(u)) continue;
    const live = (u.soldiers || []).filter((s) => s && !soldierDead(s));
    for (const s of live) {
      if (!u.movedThisTurn && s.statuses) s.statuses.fatigue = r2(Math.max(0, (s.statuses.fatigue ?? 0) - FATIGUE_RECOVERY_STATIONARY));
    }
    u.fatigue = r2(unitFatigue(u));
    let ammoLeft = 0;
    for (const s of u.soldiers || []) {
      const store = s?.combat?.ammo;
      if (store && typeof store === "object") for (const k of Object.keys(store)) ammoLeft += store[k];
    }
    if (ammoLeft || u.ammoRemaining !== undefined) u.ammoRemaining = ammoLeft;
  }

  // 6a. Челночная эвакуация CASEVAC: физическое движение медмашины, погрузка, доставка на стабпункт.
  stepCasevacForTurn(state, sink);
  // 6a′. Эвакуация раненых из машин (src/vehicle_casevac.js), если модуль подключён.
  const vehicleCasevac = stepVehicleCasevacForTurn(state, sink, options);

  // 6b. Мораль (src/morale.js) + точка расширения options.moraleHook.
  try {
    const morRes = updateMorale(state, { turn: state.turn, rng: state.rng, commsState: state.commsNetwork, engineering: state.engineering, rules: { suppression: { decayPerTurn: 0 } } });
    for (const l of morRes?.logEntries || []) {
      if (Array.isArray(sink)) sink.push({ turn: state.turn, time: state.clock, phase: "tccc", ...l });
    }
    for (const r of morRes?.results || []) {
      if ((r.stateAfter === "pinned" || r.stateAfter === "routed") && r.stateBefore !== r.stateAfter) {
        const u = findUnit(state, r.unitId);
        recordAar(state, {
          type: "morale_break",
          side: u?.side ?? null,
          unitId: r.unitId,
          position: u?.position ?? null,
          cause: "Падение морали (" + r.moraleBefore + " → " + r.moraleAfter + ")",
          effect: "Подразделение " + (u?.name ?? r.unitId) + " перешло в состояние «" + r.stateAfter + "»",
        });
      }
    }
  } catch {
    const moraleSummary = {};
    for (const side of ["zsu", "rf"]) {
      const us = state.units.filter((u) => sideGroup(u.side) === side && unitAlive(u));
      moraleSummary[side] = us.length ? r2(us.reduce((a, u) => a + (u.morale ?? 100), 0) / us.length) : 0;
    }
    state.morale = moraleSummary;
  }
  if (typeof options?.moraleHook === "function") {
    try {
      options.moraleHook(state, { turn: state.turn, rng: state.rng });
    } catch (e) {
      addLog(state, "tccc", { category: "мораль", text: "Ошибка обработчика морали: " + (e?.message ?? e) }, sink);
    }
  }

  // 6c. Снабжение и рейсы логистики (src/logistics_economy.js)
  if (state.logistics && Array.isArray(state.logistics.runs) && state.logistics.runs.length > 0) {
    try {
      const logBefore = state.logistics.logEntries?.length ?? 0;
      stepSupplyRuns(state.logistics, dt, {
        units: state.units,
        turn: state.turn,
        season: soilSeasonFor(state.season),
      });
      for (const l of (state.logistics.logEntries || []).slice(logBefore)) {
        addLog(state, "tccc", { side: l.side ?? null, category: "снабжение", text: l.text, details: l.details }, sink);
      }
    } catch {
      // Безопасный пропуск.
    }
  }

  // 6d. 5 шкал Unit Entity (src/unit_entity.js)
  try {
    const entities = computeUnitEntities(state.units, {
      state,
      turn: state.turn,
      commsState: state.commsNetwork,
      engineering: state.engineering,
      intel: state.intel,
    });
    const map = {};
    for (const e of entities || []) {
      if (!e?.unitId) continue;
      map[e.unitId] = deepClone(e);
      const u = findUnit(state, e.unitId);
      if (u) u.entityScales = deepClone(e.scales);
    }
    state.unitEntities = map;
  } catch {
    // Безопасный пропуск.
  }

  // 6e. Доктринальная победа (src/victory.js)
  if (state.doctrineConfig) {
    try {
      const prevZones = deepClone(state.doctrineState?.zoneHold ?? {});
      updateDoctrineState(state, state.doctrineConfig);
      const initUnits = Array.isArray(state.initialUnitsSnapshot) && state.initialUnitsSnapshot.length > 0 ? state.initialUnitsSnapshot : state.initialUnits;
      state.victory = evaluateDoctrinalVictory(state, state.doctrineConfig, initUnits);
      const curZones = state.doctrineState?.zoneHold ?? {};
      for (const [zid, zh] of Object.entries(curZones)) {
        if (zh?.capturedBy && prevZones[zid]?.capturedBy !== zh.capturedBy) {
          addLog(state, "tccc", {
            side: zh.capturedBy,
            category: "победа",
            text: "Ключевая зона «" + zid + "» захвачена стороной " + sideRu(zh.capturedBy, state) + ".",
            details: { zoneId: zid, capturedBy: zh.capturedBy },
          }, sink);
          recordAar(state, {
            type: "zone_captured",
            side: zh.capturedBy,
            effect: "Захвачена ключевая зона «" + zid + "»",
          });
        }
      }
    } catch {
      // Безопасный пропуск.
    }
  }

  // Результаты восстановления машин — свойства массива событий, форма результата фазы не меняется.
  events.vehicleRecovery = vehicleRecovery;
  events.vehicleCasevac = vehicleCasevac;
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
 * Разрешает один ход в фиксированном порядке 6 фаз (Волны A+B+C).
 * Состояние изменяется на месте и остаётся 100% JSON-сериализуемым.
 * options (не сохраняются в состоянии):
 *   fireSupportHook(state, { turn, queue, rng, log }) — дополнительный обработчик очереди ОВгП;
 *   moraleHook(state, { turn, rng }) — дополнительный расчёт морали в фазе 6;
 *   terrainEnv — пользовательский DEM-рельеф (по умолчанию встроенный локальный набор данных района);
 *   runAi — принудительно включить/отключить ИИ на этот ход (по умолчанию state.aiEnabled !== false).
 */
export function resolveTurn(state, options = {}) {
  if (!state || !Array.isArray(state.units)) throw new TypeError("resolveTurn: некорректное состояние");
  if (isBattleTerrainPending(state)) {
    const err = new Error("BATTLE_TERRAIN_PENDING: " + BATTLE_TERRAIN_PENDING_MESSAGE);
    err.code = "BATTLE_TERRAIN_PENDING";
    throw err;
  }
  if (!state.rng || typeof state.rng.next !== "function") {
    const snap = state.rng && typeof state.rng === "object" ? state.rng : null;
    state.rng = snap && typeof snap._seed === "number" ? createRng(snap._seed, snap._state, snap._calls) : createRng(state.seed ?? 1);
  }
  if (!Number.isFinite(state.turnDurationMin) || state.turnDurationMin <= 0) state.turnDurationMin = DEFAULT_TURN_MIN;
  if (!Number.isFinite(state.startClockMin)) state.startClockMin = parseClock(state.clock) ?? DEFAULT_START_CLOCK_MIN;
  if (!Number.isFinite(state.simTimeMin)) state.simTimeMin = 0;
  ensureWaveBCState(state);
  relinkLoadedState(state);
  ensureLogisticsBySide(state);
  reconcileVehicleLoss(state);
  trimLiveLog(state);
  for (const u of state.units) ensureFormation(u);

  const terrainEnv = getTerrainEnv(state, options);
  noteUnloadedTerrain(state, terrainEnv, null);
  // Старое сохранение: переправы карты появляются при первой потребности, без записи в состояние без явной местности.
  initMapCrossingsIfPresent(state, explicitMapCrossingTerrain(state, options));
  const resolvingTurn = state.turn;
  // Отладочный журнал боя хранит только текущий ход и ограничен combatDebugLogMaxEntries.
  if (Object.prototype.hasOwnProperty.call(state, "combatDebugLog")) delete state.combatDebugLog;
  const logEntries = [];
  const phases = [];
  state._turnMeta = { aiPlan: null, aiApplied: null, fireSupportReport: null, engineeringReport: null };
  const preTurnCasualties = snapshotUnitCasualties(state.units);
  for (const u of state.units) {
    if (!u) continue;
    u.underArtilleryThisTurn = false;
  }
  const comms = phaseComms(state, logEntries, terrainEnv);
  phases.push({ id: "comms", order: 1, labelRu: "Связь", results: comms });
  const orders = phaseOrders(state, logEntries, options);
  phases.push({ id: "orders", order: 2, labelRu: "Приказы и SOP", results: orders });
  const moved = phaseMovement(state, logEntries, terrainEnv, options);
  phases.push({ id: "movement", order: 3, labelRu: "Движение", results: moved });
  const detection = phaseDetection(state, logEntries, terrainEnv);
  phases.push({ id: "detection", order: 4, labelRu: "Обнаружение", results: detection });
  const combat = phaseCombat(state, logEntries, options, terrainEnv);
  phases.push({ id: "combat", order: 5, labelRu: "Огонь", results: combat });
  combat.radioCaptures = captureRadiosAtOccupiedPositions(state, logEntries);
  // Разрывы непрямого огня считаются в fire_support.js; здесь они передаются переправам после фазы огня.
  stepCrossingsForTurn(state, logEntries, combat, options);
  const tccc = phaseTccc(state, logEntries, options);
  phases.push({ id: "tccc", order: 6, labelRu: "Медицина TCCC, мораль и снабжение", results: tccc });

  if (state.sandboxVictory) {
    try {
      const prev = state.sandboxVictoryResult ?? null;
      const ev = evaluateSandboxVictory(state);
      const isFinished = ev?.status === "finished";
      const rawWinner = ev?.result?.winner ?? null;
      const winnerSide = rawWinner === "zsu" || rawWinner === "rf" ? rawWinner : null;
      const next = {
        status: isFinished ? "finished" : "ongoing",
        winnerSide,
        result: isFinished ? (winnerSide ? "win" : "draw") : null,
        reasonRu: ev?.result?.reasonRu ?? null,
        turn: ev?.turn ?? resolvingTurn,
      };
      state.sandboxVictoryResult = next;
      const changed = isFinished && (
        !prev ||
        prev.status !== next.status ||
        prev.winnerSide !== next.winnerSide ||
        prev.result !== next.result ||
        prev.reasonRu !== next.reasonRu
      );
      if (changed) {
        addLog(state, "turn", {
          side: next.winnerSide,
          category: "победа",
          text: next.reasonRu || (next.winnerSide ? sideRu(next.winnerSide, state) + ": победа." : "Бой завершён вничью."),
          details: { ...next },
        }, logEntries);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn("[turn_engine] evaluateSandboxVictory failed:", err);
      addLog(state, "turn", {
        category: "ошибка",
        text: "Ошибка расчёта условий победы Полигона: " + msg,
        details: { error: msg },
      }, logEntries);
    }
  }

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
    fireRefusals: combat.fireRefusals ?? [],
    refusals: deepClone(state._turnMeta?.splitMergeRefusals ?? []),
    casualtiesByUnit: diffUnitCasualties(preTurnCasualties, state.units),
    fireSupport: combat.fireSupport,
    fireSupportReport: state._turnMeta?.fireSupportReport ?? null,
    engineeringReport: state._turnMeta?.engineeringReport ?? null,
    aiPlan: state._turnMeta?.aiPlan ?? null,
    aiApplied: state._turnMeta?.aiApplied ?? null,
    ...(state._turnMeta?.aiPlansBySide ? { aiPlansBySide: state._turnMeta.aiPlansBySide, aiAppliedBySide: state._turnMeta.aiAppliedBySide } : {}),
    suppressionDecay: combat.suppressionDecay,
    tcccEvents: tccc,
    commsNetwork: state.commsNetwork ? { turn: resolvingTurn, units: Object.keys(state.commsNetwork.units || {}).length } : null,
    sopDecisions: state.sopDecisions,
    engineering: state.lastEngineeringTurn ?? null,
    detectionMeta: state.lastDetectionMeta ?? null,
    commsState: state.lastCommsState ?? null,
    capturedRadioIntel: state.lastCapturedRadioIntel ?? null,
    sideIntel: state.sideIntel ?? null,
    unitEntities: state.unitEntities,
    victory: state.victory,
    sandboxVictoryResult: state.sandboxVictoryResult ?? null,
    aarEventsCount: state.aar?.events?.length ?? 0,
    logEntries,
    summary,
  };
  delete state._turnMeta;
  compactSideIntel(state);
  trimLiveLog(state);
  // Компактный итог: журнал хода и sideIntel не копируются — они уже есть в state.log / state.sideIntel.
  state.lastTurnReport = {
    turn: report.turn,
    nextTurn: report.nextTurn,
    simTimeMin: report.simTimeMin,
    clock: report.clock,
    summary: report.summary,
    engagements: deepClone(report.engagements),
    movedUnits: deepClone(report.movedUnits),
    fireRefusals: deepClone(report.fireRefusals),
    casualtiesByUnit: deepClone(report.casualtiesByUnit),
  };
  return report;
}

/** Оставляет последнее донесение каждого вида по каждой цели. Для BDA сохраняет ранее зафиксированное уничтожение. */
function compactSideIntel(state) {
  const si = state?.sideIntel;
  if (!si || typeof si !== "object" || Array.isArray(si)) return;
  for (const side of Object.keys(si)) {
    const arr = si[side];
    if (!Array.isArray(arr)) continue;
    const latest = new Map();
    const destroyed = new Set();
    const passthrough = [];
    for (const item of arr) {
      if (!item || typeof item !== "object") { passthrough.push(item); continue; }
      // Отложенные донесения и перехваты трофейной рации — отдельные записи истории, их не схлопываем.
      if (item.delayedReport === true || item.capturedRadioId != null) { passthrough.push(item); continue; }
      const target = item.targetId ?? null;
      if (target == null) { passthrough.push(item); continue; }
      const kind = item.kind ?? "contact";
      const key = kind + "|" + String(target);
      if (kind === "bda" && item.targetDestroyed === true) destroyed.add(String(target));
      latest.set(key, item);
    }
    const kept = [...latest.values()];
    for (const item of kept) {
      if (item && item.kind === "bda" && item.targetId != null && destroyed.has(String(item.targetId)) && item.targetDestroyed !== true) {
        item.targetDestroyed = true;
      }
    }
    si[side] = [...passthrough, ...kept];
  }
}

/** Снимок состояния без ссылок на функции — пригоден для сохранения. */
export function serializeGameState(state) {
  const snap = deepClone(state);
  sanitizeHigherHqState(snap);
  if (snap && typeof snap === "object") {
    delete snap._battleTerrainEnv;
    if (snap.terrainRequest) {
      stripManeuverBattleData(snap.maneuverEnv);
      delete snap.battleTerrainEnv;
    }
    delete snap._battleWeather;
    delete snap.battleWeather;
    if (snap.casevac && typeof snap.casevac === "object") delete snap.casevac.units;
    compactInitialUnits(snap);
    for (const u of snap.units || []) {
      if (!u || typeof u !== "object") continue;
      compactDamageCrew(u.damageState);
      if (u.vehicle && typeof u.vehicle === "object" && u.vehicle !== u) {
        if (u.damageState && u.vehicle.damageState) delete u.vehicle.damageState;
        else compactDamageCrew(u.vehicle.damageState);
      }
    }
    if (Array.isArray(snap.initialUnits)) {
      for (const u of snap.initialUnits) {
        if (!u || typeof u !== "object") continue;
        compactDamageCrew(u.damageState);
        if (u.vehicle && typeof u.vehicle === "object" && u.vehicle !== u && u.damageState && u.vehicle.damageState) delete u.vehicle.damageState;
      }
    }
  }
  return snap;
}


// ------------------------------------------------------------------ Статус отряда и сводка хода (разбор боя)

const WOUND_RANK = Object.freeze({ none: 0, light: 1, moderate: 2, severe: 3, kia: 4 });

function soldierWoundRank(s) {
  if (!s) return 0;
  if (soldierDead(s)) return 4;
  const lvl = String(s.statuses?.woundLevel ?? s.medical?.woundLevel ?? s.woundLevel ?? "none").toLowerCase();
  return WOUND_RANK[lvl] ?? 0;
}

function snapshotUnitCasualties(units) {
  const snap = new Map();
  for (const u of units || []) {
    if (!u?.id) continue;
    const ranks = new Map();
    for (const s of u.soldiers || []) {
      if (s?.id != null) ranks.set(String(s.id), soldierWoundRank(s));
    }
    snap.set(u.id, ranks);
  }
  return snap;
}

function diffUnitCasualties(beforeSnap, units) {
  const out = {};
  for (const u of units || []) {
    if (!u?.id) continue;
    const prev = beforeSnap.get(u.id) || new Map();
    let wounded = 0;
    let kia = 0;
    for (const s of u.soldiers || []) {
      if (s?.id == null) continue;
      const before = prev.get(String(s.id)) ?? 0;
      const now = soldierWoundRank(s);
      if (now >= 4 && before < 4) kia += 1;
      else if (now > before && now < 4) wounded += 1;
    }
    out[u.id] = { wounded, kia };
  }
  return out;
}

function autoFireOffReason(unit) {
  if (unit?.holdFire === true) {
    return { reason: "hold_fire", reasonRu: "удержание огня (holdFire)" };
  }
  if (NO_AUTOFIRE_ACTIONS.has(unit?.tacticalAction)) {
    return { reason: "tactical_action", reasonRu: "тактическое действие «" + unit.tacticalAction + "» без автоогня" };
  }
  const mode = modeOf(unit);
  return { reason: "mode", reasonRu: "режим манёвра «" + mode.labelRu + "» без автоогня" };
}

function classifyEngageFailure(reasonText) {
  const s = String(reasonText || "");
  if (/боеприпас|БК|патрон|ammo/i.test(s)) return { reason: "no_ammo", reasonRu: s || "нет боеприпасов" };
  if (/подавлен/i.test(s)) return { reason: "suppressed", reasonRu: s || "подразделение подавлено" };
  if (/морал/i.test(s)) return { reason: "morale", reasonRu: s || "мораль сломлена" };
  if (/LOS|видимост|перекрыт|препятств/i.test(s)) return { reason: "no_los", reasonRu: s || "нет линии видимости (LOS)" };
  if (/дальност|дистанц|близк|range|далек/i.test(s)) return { reason: "range", reasonRu: s || "цель вне дальности огня" };
  if (/WRA/i.test(s)) return { reason: "wra", reasonRu: s || "ограничение WRA" };
  if (/ROE/i.test(s)) return { reason: "roe", reasonRu: s || "ограничение ROE" };
  return { reason: "no_shooters", reasonRu: s || "нет боеспособных стрелков" };
}

function primaryWeaponIdReadOnly(s) {
  return s?.weaponId ?? s?.loadout?.primaryWeaponId ?? s?.primaryWeaponId ?? s?.equipment?.primaryWeapon?.weaponId ?? "ak74";
}

function secondaryWeaponIdReadOnly(s) {
  return s?.secondaryWeaponId ?? s?.loadout?.secondaryWeaponId ?? s?.equipment?.secondaryWeapon?.weaponId ?? null;
}

function soldierWeaponsReadOnly(s) {
  const list = [primaryWeaponIdReadOnly(s)];
  const sec = secondaryWeaponIdReadOnly(s);
  if (sec && sec !== list[0] && WEAPON_PROFILES[sec] && !["pm_pistol"].includes(sec)) list.push(sec);
  if (Array.isArray(s?.extraWeapons)) for (const w of s.extraWeapons) if (!list.includes(w)) list.push(w);
  return list;
}

function soldierAmmoReadOnly(s, weaponId) {
  if (!s) return 0;
  if (typeof s.ammo === "number" && weaponId === primaryWeaponIdReadOnly(s)) return s.ammo;
  if (s.ammo && typeof s.ammo === "object" && typeof s.ammo[weaponId] === "number") return s.ammo[weaponId];
  const store = s.combat && typeof s.combat === "object" ? s.combat.ammo : null;
  if (store && typeof store === "object" && typeof store[weaponId] === "number") return store[weaponId];
  return weaponProfile(weaponId).ammo;
}

function vehicleAmmoReadOnly(unit, weaponId) {
  const store = unit?.combat && typeof unit.combat === "object" ? unit.combat.ammoByWeapon : null;
  if (store && typeof store === "object" && typeof store[weaponId] === "number") return store[weaponId];
  return weaponProfile(weaponId).ammo;
}

/**
 * Немутирующая проверка стрелков подразделения, эквивалентная buildShooters + staticSkip в squad_combat.js.
 */
function inspectUnitShootersReadOnly(unit) {
  const soldiers = (unit?.soldiers || []).filter(Boolean);
  const profile = vehicleProfileOf(unit);
  const shooters = [];
  if (profile) {
    const arm = VEHICLE_ARMAMENT[profile];
    const capable = soldiers.filter((s) => shooterInability(s) === null);
    const vMod = getVehicleComponentModifiers(unit);
    const destroyed = unit.destroyed === true || unit.combat?.destroyed === true || unit.damageState?.destroyed === true || (typeof unit.integrity === "number" && unit.integrity <= 0);
    const mainDisabled = !destroyed && !vMod.canFireMain;
    const gunner = capable.find((s) => /gunner/.test(s.billetId || "")) ?? capable[0] ?? null;
    const commander = capable.find((s) => s !== gunner && /commander/.test(s.billetId || "")) ?? capable.find((s) => s !== gunner) ?? null;
    if (arm?.main) shooters.push({ soldier: gunner, weaponId: arm.main, vehicle: true, role: "main", destroyed, weaponDisabled: mainDisabled, noCrew: !gunner });
    if (arm?.coax && commander) shooters.push({ soldier: commander, weaponId: arm.coax, vehicle: true, role: "coax", destroyed, weaponDisabled: false, noCrew: false });
    if (!arm?.main && !arm?.coax) {
      for (const s of soldiers) for (const w of soldierWeaponsReadOnly(s)) shooters.push({ soldier: s, weaponId: w, vehicle: false });
    } else if (destroyed) {
      for (const s of soldiers) {
        if (!s || s.dismounted !== true) continue;
        for (const w of soldierWeaponsReadOnly(s)) shooters.push({ soldier: s, weaponId: w, vehicle: false });
      }
    }
  } else {
    for (const s of soldiers) for (const w of soldierWeaponsReadOnly(s)) shooters.push({ soldier: s, weaponId: w, vehicle: false });
  }

  let hasCapable = false;
  let hasWeaponDisabled = false;
  let hasUnsuppressed = false;
  let hasMoraleOk = false;
  let hasAnyAmmo = false;
  let hasReady = false;
  const readyWeapons = [];

  for (const sh of shooters) {
    if (sh.destroyed || (sh.vehicle && sh.noCrew)) continue;
    if (sh.weaponDisabled) { hasWeaponDisabled = true; continue; }
    if (shooterInability(sh.soldier) !== null) continue;
    const w = weaponProfile(sh.weaponId);
    if (w.kind === "aa") continue;
    hasCapable = true;
    const ammo = sh.vehicle ? vehicleAmmoReadOnly(unit, sh.weaponId) : soldierAmmoReadOnly(sh.soldier, sh.weaponId);
    if (ammo > 0) hasAnyAmmo = true;
    const m = sh.soldier?.statuses || sh.soldier?.medical || {};
    const sup = Math.max(typeof m.suppression === "number" ? m.suppression : 0, typeof unit?.suppression === "number" ? unit.suppression : 0);
    const mor = typeof m.morale === "number" ? m.morale : 100;
    if (sup < SUPPRESSION_FIRE_THRESHOLD) {
      hasUnsuppressed = true;
      if (mor > MORALE_BREAK_THRESHOLD) {
        hasMoraleOk = true;
        if (ammo > 0) {
          hasReady = true;
          readyWeapons.push({ weaponId: sh.weaponId, ammo });
        }
      }
    }
  }
  return { hasCapable, hasWeaponDisabled, hasUnsuppressed, hasMoraleOk, hasAnyAmmo, hasReady, readyWeapons };
}

/**
 * Единый боевой статус подразделения из движка (без мутации состояния и расхода RNG).
 */
export function getUnitCombatStatus(state, unitId) {
  const u = findUnit(state, unitId);
  if (!u) return null;

  const suppression = r2(unitSuppression(u));
  const suppressionThreshold = SUPPRESSION_FIRE_THRESHOLD;
  const halted = Boolean(u.haltedBySop);
  const haltReasonRu = halted ? String(u.haltedBySop) : null;
  const noComms = u.comms?.status === "lost" && u.comms?.implicit !== true;
  const shInfo = inspectUnitShootersReadOnly(u);
  const noAmmo = shInfo.hasCapable ? !shInfo.hasAnyAmmo : false;

  let explicitTarget = null;
  if (u.fireTargetId) {
    const t = findUnit(state, u.fireTargetId);
    if (t && unitAlive(t) && sideGroup(t.side) !== sideGroup(u.side)) explicitTarget = t;
  }

  const autoAllowed = canAutoFire(u);
  const mode = explicitTarget ? "commanded" : (autoAllowed ? "auto" : "off");

  let fire = { mode, canFire: false, reason: null, reasonRu: null };

  if (!unitAlive(u) || !shInfo.hasCapable) {
    if (unitAlive(u) && shInfo.hasWeaponDisabled) {
      fire = { mode, canFire: false, reason: "weapon_disabled", reasonRu: "основное вооружение выведено из строя" };
    } else {
      fire = { mode, canFire: false, reason: "no_shooters", reasonRu: "нет боеспособных стрелков" };
    }
  } else if (!shInfo.hasUnsuppressed) {
    fire = { mode, canFire: false, reason: "suppressed", reasonRu: "подразделение подавлено огнём" };
  } else if (!shInfo.hasMoraleOk || !getMoraleCombatModifiers(u).canFire) {
    const mm = getMoraleCombatModifiers(u);
    fire = { mode, canFire: false, reason: "morale", reasonRu: "мораль сломлена (" + mm.stateRu + ")" };
  } else if (noAmmo || !shInfo.hasReady) {
    fire = { mode, canFire: false, reason: "no_ammo", reasonRu: "нет боеприпасов" };
  } else if (mode === "off") {
    const off = autoFireOffReason(u);
    fire = { mode, canFire: false, reason: off.reason, reasonRu: off.reasonRu };
  } else {
    const target = explicitTarget || (pickAutoFireTarget(state, u)?.e ?? null);
    if (!target) {
      const doc = effectiveDoctrineFor(state, u);
      const roeMode = doc?.effective?.roe ?? doc?.roe ?? null;
      if (roeMode === "weapons_hold" && mode !== "commanded") {
        const roeLabel = ROE_MODES.weapons_hold?.labelRu ?? "Держать огонь";
        fire = { mode, canFire: false, reason: "roe", reasonRu: "ROE «" + roeLabel + "» — огонь только по прямому приказу" };
      } else {
        fire = { mode, canFire: false, reason: "no_target", reasonRu: "нет обнаруженной цели" };
      }
    } else {
      const commanded = isExplicitPlayerOrder(u, target, Boolean(explicitTarget));
      const dTarget = distanceMeters(u.position, target.position);
      const roe = roeCheckForFire(state, u, target, commanded);
      const oppDoc = !commanded ? effectiveDoctrineFor(state, u) : null;
      const opp = oppDoc ? (() => {
        const kc = knownContactForTarget(state, u.side, target);
        return shouldEngageOpportunityTarget(oppDoc, u, { affiliation: kc?.affiliation ?? "hostile", confirmedHostile: kc?.confirmedHostile !== false, distanceM: dTarget, targetId: target.id }, { distanceM: dTarget, shooterSide: u.side });
      })() : null;
      const wraRes = !commanded ? wraCheckForUnitVsTarget(state, u, target, dTarget) : { allowed: true };
      if (roe && roe.allowed === false) {
        fire = {
          mode,
          canFire: false,
          reason: "roe",
          reasonRu: roe.reasonRu || ("ROE «" + (roe.roeLabelRu ?? roe.roeMode) + "»"),
        };
      } else if (opp && !opp.shouldEngage) {
        fire = { mode, canFire: false, reason: "roe", reasonRu: opp.reasonRu };
      } else if (!wraRes.allowed) {
        fire = { mode, canFire: false, reason: "wra", reasonRu: wraRes.reasonRu };
      } else {

        const uClone = deepClone(u);
        const targetClone = deepClone(target);
        if (state?.useTerrainDem !== false) {
          try { ensureStatusSoldierPositions(uClone, targetClone, state); } catch { /* ignore */ }
        }
        const ctx = {
          turn: state.turn,
          turnDurationMin: state.turnDurationMin,
          obstacles: state.scene?.obstacles,
          losObstacles: state.scene?.losObstacles,
          scene: state.scene,
          terrain: state.terrain ?? undefined,
        };
        const statusLosTerrain = battleLosTerrain(state, uClone.position, targetClone.position);
        if (statusLosTerrain !== undefined) ctx.terrain = statusLosTerrain;
        const chk = canSquadEngage(uClone, targetClone, ctx);
        if (chk.ok) {
          fire = { mode, canFire: true, reason: null, reasonRu: null };
        } else {
          const mapped = classifyEngageFailure(chk.reason);
          fire = { mode, canFire: false, reason: mapped.reason, reasonRu: chk.reason || mapped.reasonRu };
        }
      }
    }
  }

  let status = null;
  let statusRu = null;
  if (noComms) {
    status = "no_comms";
    statusRu = "Нет связи";
  } else if (noAmmo) {
    status = "no_ammo";
    statusRu = "Нет БК";
  } else if (halted) {
    status = "halted";
    statusRu = haltReasonRu || "Остановлено";
  } else if (!fire.canFire && fire.reason && fire.reason !== "no_target") {
    status = "no_fire";
    statusRu = fire.reasonRu || "Огонь невозможен";
  }

  const marchContactReaction = u.maneuverMode === "fast" ? resolveMarchContactReaction(u) : null;

  return {
    unitId: u.id,
    suppression,
    suppressionThreshold,
    halted,
    haltReasonRu,
    fire,
    noAmmo,
    noComms,
    marchContactReaction,
    status,
    statusRu,
  };
}

const CONTACT_LEVEL_SUMMARY_RU = Object.freeze({
  suspected: "предположительный контакт",
  detected: "обнаружен",
  identified: "опознан",
});

/**
 * Структурированная сводка итогов хода для стороны (противник — только по Known из buildIntelViewForSide).
 */
export function buildTurnSummary(state, report, side) {
  const gSide = sideGroup(side ?? state?.playerSide ?? "zsu") ?? "zsu";
  const turn = report?.turn ?? Math.max(1, (state?.turn ?? 1) - 1);

  const movedByUnit = new Map();
  for (const m of report?.movedUnits || []) {
    if (m?.unitId) movedByUnit.set(m.unitId, m);
  }

  const ammoByUnit = new Map();
  for (const eng of report?.engagements || []) {
    if (!eng) continue;
    const atkAmmo = typeof eng.attackerAmmoSpent === "number"
      ? eng.attackerAmmoSpent
      : (typeof eng.ammoSpent === "number" ? eng.ammoSpent : (eng.ammoSpent?.attacker ?? 0));
    const retAmmo = typeof eng.returnAmmoSpent === "number"
      ? eng.returnAmmoSpent
      : (typeof eng.ammoSpent === "object" && eng.ammoSpent !== null ? (eng.ammoSpent.defender ?? 0) : 0);
    if (eng.attackerId && atkAmmo > 0) ammoByUnit.set(eng.attackerId, (ammoByUnit.get(eng.attackerId) ?? 0) + atkAmmo);
    if (eng.targetId && retAmmo > 0) ammoByUnit.set(eng.targetId, (ammoByUnit.get(eng.targetId) ?? 0) + retAmmo);
  }

  const refusalByUnit = new Map();
  for (const fr of report?.fireRefusals || []) {
    if (fr?.unitId && !refusalByUnit.has(fr.unitId)) refusalByUnit.set(fr.unitId, fr);
  }

  const own = [];
  for (const u of state?.units || []) {
    if (!u || sideGroup(u.side) !== gSide) continue;
    const nameRu = u.name ?? u.shortName ?? u.id;
    const mv = movedByUnit.get(u.id);
    const movedM = mv ? r1(Number(mv.movedM) || 0) : 0;
    const haltReasonRu = mv?.halted || u.haltedBySop || null;
    const ammoSpent = ammoByUnit.get(u.id) ?? 0;
    const cas = report?.casualtiesByUnit?.[u.id] ?? { wounded: 0, kia: 0 };
    const wounded = cas.wounded ?? 0;
    const kia = cas.kia ?? 0;
    const suppression = r2(unitSuppression(u));
    const ref = refusalByUnit.get(u.id) ?? null;
    let fireReasonRu = ref?.reasonRu ?? null;
    if (!fireReasonRu && ammoSpent === 0) {
      const st = getUnitCombatStatus(state, u.id);
      if (st && !st.fire.canFire && st.fire.reason && st.fire.reason !== "no_target") {
        fireReasonRu = st.fire.reasonRu;
      }
    }

    const parts = [];
    if (movedM > 0) parts.push("пройдено " + Math.round(movedM) + " м");
    if (haltReasonRu) parts.push("остановка: " + haltReasonRu);
    if (ammoSpent > 0) parts.push("расход БК: " + ammoSpent);
    else if (fireReasonRu) parts.push("огонь не вёлся: " + fireReasonRu);
    if (wounded > 0 || kia > 0) parts.push("потери: ранено " + wounded + ", погибло " + kia);
    if (suppression > 0) parts.push("подавление " + Math.round(suppression));
    const textRu = nameRu + ": " + (parts.length ? parts.join("; ") : "без происшествий") + ".";

    own.push({
      unitId: u.id,
      nameRu,
      haltReasonRu,
      fireReasonRu,
      movedM,
      ammoSpent,
      wounded,
      kia,
      suppression,
      textRu,
    });
  }

  // Противник — строго из buildIntelViewForSide (Known), без точных потерь из Actual.
  const intelView = buildIntelViewForSide(state, gSide, { turn });
  const bdaByTarget = new Map();
  const sideStore = state?.sideIntel?.[gSide];
  if (Array.isArray(sideStore?.bda)) {
    for (const b of sideStore.bda) {
      if (b?.targetId && b.turn === turn) bdaByTarget.set(b.targetId, b);
    }
  } else if (Array.isArray(sideStore)) {
    for (const b of sideStore) {
      if (b?.kind === "bda" && b?.targetId && b.turn === turn) bdaByTarget.set(b.targetId, b);
    }
  }

  const enemy = [];
  for (const c of intelView?.enemyContacts || []) {
    if (!c) continue;
    const contactId = c.contactId ?? c.id ?? c.unitId ?? null;
    const enemySide = opposingSide(gSide);
    const fallbackContactLabel = state?.sideProfiles?.[enemySide]?.labelRu ? ("Контакт (" + sideRu(enemySide, state) + ")") : "Контакт противника";
    const labelRu = c.name ?? c.labelRu ?? c.reportedClassRu ?? c.reportedClass ?? fallbackContactLabel;
    const contactLevel = c.contactLevel ?? "suspected";
    const bda = (c.unitId && bdaByTarget.get(c.unitId)) || (contactId && bdaByTarget.get(contactId)) || null;
    let bdaRu = null;
    if (bda) {
      bdaRu = bda.targetDestroyed
        ? "цель выведена из строя (по наблюдению)"
        : (bda.hitObserved ? "зафиксировано попадание (по наблюдению)" : "отмечено огневое воздействие");
    }
    const lvlRu = CONTACT_LEVEL_SUMMARY_RU[contactLevel] || contactLevel;
    const textRu = labelRu + " (" + lvlRu + (c.stale ? ", устаревший" : "") + ")" + (bdaRu ? " — " + bdaRu : "") + ".";
    enemy.push({
      contactId,
      labelRu,
      contactLevel,
      bdaRu,
      textRu,
    });
  }

  const enemySide = opposingSide(gSide);
  return {
    turn,
    side: gSide,
    sideLabelRu: sideRu(gSide, state),
    enemySideLabelRu: enemySide ? sideRu(enemySide, state) : null,
    own,
    enemy,
  };
}


// ------------------------------------------------------------------ Исполнитель всех 11 SOP-действий

function executeSopAction(state, u, sopDec, sink) {
  const act = sopDec?.action;
  if (!act) return;
  u.lastSopAction = act;
  switch (act) {
    case "dig_in": {
      setUnitSoldiersProne(u);
      try { startDigging(state.engineering, { unitId: u.id, position: u.position, season: soilSeasonFor(state.season) }, u); } catch { /* ignore */ }
      break;
    }
    case "hold_fire_ambush":
    case "hold_fire": {
      u.holdFire = true;
      u.fireTargetId = null;
      u.fireTargetSource = null;
      u.fireManualOverride = false;
      setUnitSoldiersProne(u);
      if (act === "hold_fire_ambush") u.haltedBySop = sopDec.reason;
      break;
    }
    case "open_fire_in_sector": {
      if (u.holdFire === true) break;
      if (sopDec.params?.intensity) u.fireIntensity = sopDec.params.intensity;
      if (sopDec.params?.sector) u.fireSector = sopDec.params.sector;
      break;
    }
    case "cease_harassing_fire": {
      u.fireIntensity = "economical";
      break;
    }
    case "withdraw_to_cover":
    case "withdraw": {
      u.maneuverMode = "withdraw";
      if (!u.route) setUnitSoldiersProne(u);
      break;
    }
    case "break_contact": {
      u.maneuverMode = "withdraw";
      u.holdFire = false;
      u.fireTargetId = null;
      u.fireTargetSource = null;
      u.fireManualOverride = false;
      break;
    }
    case "switch_to_stealth": {
      u.maneuverMode = "stealth";
      u.holdFire = true;
      if (u.route) replanRemaining(state, u);
      break;
    }
    case "pop_smoke": {
      if (state.fireSupport && u.position) {
        const active = getActiveSmokeScreens(state);
        const alreadyCovered = active.some((s) => s.side === u.side && s.center && distanceMeters(u.position, s.center) <= (s.radiusM || 35));
        if (!alreadyCovered) {
          try {
            const isVeh = Boolean(vehicleProfileOf(u));
            const cloud = spawnLocalSmokeScreen(state.fireSupport, {
              ...battleFrameOption(state),
              position: u.position,
              side: u.side,
              source: isVeh ? "vehicle_launcher" : "hand_grenade",
              radiusM: isVeh ? 40 : 30,
              density: 0.85,
              durationTurns: 2,
              blocksThermal: isVeh,
            });
            addLog(state, "orders", {
              unitId: u.id, side: u.side, category: "SOP",
              text: (u.name ?? u.id) + " (SOP): поставлена дымовая завеса (" + cloud.id + ", радиус " + cloud.radiusM + " м).",
              details: { smokeId: cloud.id, blocksThermal: cloud.blocksThermal },
            }, sink);
          } catch { /* ignore */ }
        }
      }
      break;
    }
    case "request_fire_support": {
      if (u.comms?.status === "lost" && u.comms?.implicit !== true) break;
      if (!state.fireSupport) break;
      try {
        const gSide = sideGroup(u.side);
        const view = state.intelViews?.[gSide] ?? buildIntelViewForSide(state, gSide, { turn: state.turn });
        const contacts = (view?.enemyContacts || []).filter((c) => c && !c.stale && (c.position || c.estimatedPosition) && (c.contactLevel === "identified" || c.contactLevel === "detected"));
        if (!contacts.length) break;
        const targetContact = contacts.find((c) => /tank|ifv|apc|bmp|btr|armor/i.test(String(c.reportedClass ?? c.class ?? ""))) || contacts[0];
        const contactKey = targetContact.contactId ?? targetContact.unitId ?? targetContact.id ?? JSON.stringify(targetContact.position ?? targetContact.estimatedPosition);
        const repeatInterval = Number.isFinite(sopParams?.requestFireSupportRepeatIntervalTurns) ? sopParams.requestFireSupportRepeatIntervalTurns : 3;
        const lastReq = u._lastSopFireSupport;
        if (lastReq && lastReq.contactKey === contactKey && (state.turn - lastReq.turn) < repeatInterval) break;
        const sub = submitFireMission(state, {
          side: u.side,
          requesterUnitId: u.id,
          target: targetContact.position ?? targetContact.estimatedPosition,
          ammoType: "he",
          fireMode: "unplanned",
          task: "suppress",
          confirmed: targetContact.contactLevel === "identified",
        });
        u._lastSopFireSupport = { contactKey, turn: state.turn, ok: Boolean(sub.ok) };
        addLog(state, "orders", {
          unitId: u.id, side: u.side, category: "SOP",
          text: sub.ok
            ? (u.name ?? u.id) + " (SOP): запрошена огневая поддержка по контакту (" + (sub.missionIds?.join(", ") || "ok") + ")."
            : (u.name ?? u.id) + " (SOP): запрос огневой поддержки отклонён — " + (sub.reason || "нет доступных батарей") + ".",
          details: { ok: sub.ok, missionIds: sub.missionIds ?? [], reason: sub.reason ?? null },
        }, sink);
      } catch { /* ignore */ }
      break;
    }
    case "continue_last_order":
    case "execute_current_order": {
      break;
    }
    case "take_cover":
    case "halt": {
      u.haltedBySop = sopDec.reason;
      break;
    }
    default:
      break;
  }
}

// ------------------------------------------------------------------ Прогноз огневого приказа (без мутации и без RNG)

/**
 * previewFireOrder(state, unitId, targetId) ->
 *   { ok, reason, reasonRu, targetId, distanceM, chance: "low"|"medium"|"high"|null, factors: [{ id, labelRu, mult }] }
 * Не меняет состояние и не расходует state.rng. Цель — только из Known своей стороны.
 * Для неопознанного контакта не раскрывает точное укрытие и состав цели из Actual.
 */
export function previewFireOrder(state, unitId, targetId) {
  const u = findUnit(state, unitId);
  if (!u) {
    return { ok: false, reason: "no_shooters", reasonRu: "подразделение не найдено", targetId: targetId ?? null, distanceM: null, chance: null, factors: [] };
  }
  const gSide = sideGroup(u.side);
  let knownContact = null;
  let resolvedTargetUnitId = null;
  const sideContacts = state?.intel?.contacts?.[gSide];
  if (sideContacts && typeof sideContacts === "object") {
    let matchedRec = null;
    const byKey = sideContacts[targetId];
    if (byKey && !byKey.expired && (byKey.contactId === targetId || (byKey.targetId === targetId && byKey.level === "identified"))) {
      matchedRec = byKey;
    } else {
      for (const r of Object.values(sideContacts)) {
        if (!r || r.expired) continue;
        if (r.contactId === targetId || (r.targetId === targetId && r.level === "identified")) {
          matchedRec = r;
          break;
        }
      }
    }
    if (matchedRec) {
      const singleIntel = {
        ...state.intel,
        contacts: { [gSide]: { [matchedRec.targetId ?? targetId]: matchedRec } },
        zones: [],
        logEntries: [],
      };
      const singleView = buildIntelViewForSide({ intel: singleIntel }, gSide, { turn: state.turn, units: [] });
      knownContact = singleView?.enemyContacts?.[0] ?? null;
      resolvedTargetUnitId = matchedRec.targetId ?? knownContact?.unitId ?? null;
    }
  } else if (Array.isArray(state?.intelViews?.[gSide]?.enemyContacts)) {
    knownContact = state.intelViews[gSide].enemyContacts.find((c) => c && (c.contactId === targetId || c.id === targetId || c.unitId === targetId)) || null;
    resolvedTargetUnitId = knownContact?.unitId ?? null;
  }
  if (!knownContact) {
    return { ok: false, reason: "no_target", reasonRu: "цель отсутствует в разведданных (Known)", targetId: targetId ?? null, distanceM: null, chance: null, factors: [] };
  }
  const isIdentified = knownContact.contactLevel === "identified";

  const targetUnit = resolvedTargetUnitId ? findUnit(state, resolvedTargetUnitId) : null;
  const targetPos = knownContact.estimatedPosition ?? knownContact.position ?? (isIdentified ? targetUnit?.position : null) ?? null;
  const distanceM = u.position && targetPos ? r1(distanceMeters(u.position, targetPos)) : null;

  const shInfo = inspectUnitShootersReadOnly(u);
  const morMod = getMoraleCombatModifiers(u);
  if (!unitAlive(u) || !shInfo.hasCapable) {
    return { ok: false, reason: "no_shooters", reasonRu: "нет боеспособных стрелков", targetId, distanceM, chance: null, factors: [] };
  }
  if (!shInfo.hasUnsuppressed) {
    return { ok: false, reason: "suppressed", reasonRu: "подразделение подавлено огнём", targetId, distanceM, chance: null, factors: [] };
  }
  if (!shInfo.hasMoraleOk || !morMod.canFire) {
    return { ok: false, reason: "morale", reasonRu: "мораль сломлена (" + morMod.stateRu + ")", targetId, distanceM, chance: null, factors: [] };
  }
  if (!shInfo.hasAnyAmmo || !shInfo.hasReady) {
    return { ok: false, reason: "no_ammo", reasonRu: "нет боеприпасов", targetId, distanceM, chance: null, factors: [] };
  }

  const kcInfo = {
    contactLevel: knownContact.contactLevel ?? "suspected",
    confirmedHostile: isIdentified,
    affiliation: isIdentified ? "hostile" : "unknown",
    raw: knownContact,
  };
  const commanded = targetUnit ? isExplicitPlayerOrder(u, targetUnit, u.fireTargetId === targetUnit.id) : false;
  const doc = effectiveDoctrineFor(state, u);
  if (doc) {
    const roe = (() => {
      try {
        return canEngageByRoe(doc, {
          affiliation: kcInfo.affiliation,
          confirmedHostile: kcInfo.confirmedHostile,
          contactLevel: kcInfo.contactLevel,
          targetId: knownContact.contactId ?? targetId,
          trueSide: knownContact.side ?? null,
        }, { directOrder: commanded, shooterSide: u.side });
      } catch { return null; }
    })();
    if (roe && roe.allowed === false) {
      return { ok: false, reason: "roe", reasonRu: roe.reasonRu || ("ROE «" + (roe.roeLabelRu ?? roe.roeMode) + "»"), targetId, distanceM, chance: null, factors: [] };
    }
    if (!commanded && distanceM !== null) {
      const opp = shouldEngageOpportunityTarget(doc, u, { affiliation: kcInfo.affiliation, confirmedHostile: kcInfo.confirmedHostile, distanceM, targetId: knownContact.contactId ?? targetId }, { distanceM, shooterSide: u.side });
      if (!opp.shouldEngage) {
        return { ok: false, reason: "roe", reasonRu: opp.reasonRu, targetId, distanceM, chance: null, factors: [] };
      }
      const wraRes = wraCheckForUnitVsTarget(state, u, isIdentified ? targetUnit : null, distanceM, kcInfo);
      if (!wraRes.allowed) {
        return { ok: false, reason: "wra", reasonRu: wraRes.reasonRu, targetId, distanceM, chance: null, factors: [] };
      }
    }
  }

  if (targetPos) {
    const uClone = deepClone(u);
    const enemySide = gSide === "zsu" ? "rf" : "zsu";
    const targetForEngage = isIdentified && targetUnit
      ? deepClone(targetUnit)
      : {
          id: knownContact.contactId ?? targetId,
          side: knownContact.side ?? enemySide,
          position: { ...targetPos },
          soldiers: [{ id: "known_contact_proxy", alive: true, position: { ...targetPos }, statuses: { alive: true, stance: "standing" } }],
        };
    if (state?.useTerrainDem !== false) {
      try { ensureStatusSoldierPositions(uClone, targetForEngage, state); } catch { /* ignore */ }
    }
    const ctx = {
      turn: state.turn,
      turnDurationMin: state.turnDurationMin,
      obstacles: state.scene?.obstacles,
      losObstacles: state.scene?.losObstacles,
      scene: state.scene,
      terrain: state.terrain ?? undefined,
    };
    const previewLosTerrain = battleLosTerrain(state, uClone.position, targetForEngage.position);
    if (previewLosTerrain !== undefined) ctx.terrain = previewLosTerrain;
    const chk = canSquadEngage(uClone, targetForEngage, ctx);
    if (!chk.ok) {
      const mapped = classifyEngageFailure(chk.reason);
      return { ok: false, reason: mapped.reason, reasonRu: chk.reason || mapped.reasonRu, targetId, distanceM, chance: null, factors: [] };
    }
  }

  const factors = [];
  const primaryWep = shInfo.readyWeapons[0]?.weaponId ?? "ak74";
  const wp = weaponProfile(primaryWep);
  const effRange = wp.effectiveRangeM || 400;
  const rangeMult = distanceM === null ? 1 : (distanceM <= effRange ? clamp(1 - 0.35 * (distanceM / Math.max(100, effRange)), 0.65, 1.1) : clamp(0.65 * (effRange / Math.max(effRange, distanceM)), 0.15, 0.65));
  factors.push({ id: "range", labelRu: "Дистанция (" + Math.round(distanceM ?? 0) + " м)", mult: r2(rangeMult) });

  const sup = unitSuppression(u);
  const supMult = clamp(1 - sup / 100, 0.3, 1);
  if (sup > 0) factors.push({ id: "suppression", labelRu: "Подавление (" + Math.round(sup) + ")", mult: r2(supMult) });

  const morMult = morMod.fireAccuracy;
  if (morMult !== 1) factors.push({ id: "morale", labelRu: "Мораль (" + morMod.stateRu + ")", mult: r2(morMult) });

  let illumMult = 1;
  try {
    const obsOptic = u.optic ?? (Array.isArray(u.optics) && u.optics[0]) ?? "naked_eye";
    const il = resolveOpticalIllumination(u.position, targetPos, obsOptic, { light: state.light ?? "day", weather: weatherForState(state) ?? "clear", fireSupport: state.fireSupport });
    if (typeof il?.lightK === "number" && Number.isFinite(il.lightK)) illumMult = clamp(il.lightK * (typeof il.rangeBonusMult === "number" && Number.isFinite(il.rangeBonusMult) ? il.rangeBonusMult : 1), 0.15, 1.25);
  } catch { /* ignore */ }
  if (Math.abs(illumMult - 1) >= 0.05) factors.push({ id: "illumination", labelRu: "Освещённость", mult: r2(illumMult) });

  let smokeMult = 1;
  const activeSmoke = getActiveSmokeScreens(state);
  if (activeSmoke.length > 0 && u.position && targetPos) {
    try {
      const obsOptic = u.optic ?? (Array.isArray(u.optics) && u.optics[0]) ?? "naked_eye";
      const sm = smokeTransmittanceAlong(u.position, targetPos, activeSmoke, obsOptic);
      if (typeof sm?.transmittance === "number" && Number.isFinite(sm.transmittance)) smokeMult = clamp(sm.transmittance, 0.05, 1);
    } catch { /* ignore */ }
  }
  if (smokeMult < 0.95) factors.push({ id: "smoke", labelRu: "Дымовая завеса", mult: r2(smokeMult) });

  let coverVal = 1;
  if (isIdentified) {
    if (knownContact.status?.dugIn === true) coverVal = 0.5;
    else if (typeof targetUnit?.cover === "number") coverVal = clamp(1 - targetUnit.cover, 0.25, 1);
    else if (targetUnit?.dugIn) coverVal = 0.5;
    if (coverVal < 0.95) factors.push({ id: "cover", labelRu: "Укрытие цели", mult: r2(coverVal) });
  }

  factors.sort((a, b) => Math.abs(Math.log(Math.max(0.01, b.mult))) - Math.abs(Math.log(Math.max(0.01, a.mult))));

  const score = (wp.baseHit || 0.35) * rangeMult * supMult * morMult * illumMult * smokeMult * coverVal;
  const chance = score >= 0.3 ? "high" : score >= 0.14 ? "medium" : "low";

  return { ok: true, reason: null, reasonRu: null, targetId, distanceM, chance, factors };
}

// Позиция бойца в её собственной зоне UTM и полушарии, без фиксированной зоны.
export function statusAoFrame(state, fallback) {
  const battle = state ? battleTerrainEnvFor(state) : null;
  if (battle?.aoGridFrame && typeof battle.aoGridFrame.toGrid === "function") return battle.aoGridFrame;
  const active = getActiveAoGridFrame();
  const bbox = state ? terrainAoBbox(state) : null;
  if (bbox) {
    const dataset = findLocalDatasetForBbox(bbox);
    if (!dataset) {
      try { return createAoGridFrame(bbox); } catch { /* сетка района не определена */ }
    } else {
      if (active && typeof active.toGrid === "function") return active;
      const local = localDatasetTerrainEnv(dataset.id).aoGridFrame;
      if (local && typeof local.toGrid === "function") return local;
    }
  }
  if (fallback) {
    try {
      const u = toUtmInFrame(fallback, active);
      return createAoGridFrame({ zone: u.zone, hemisphere: u.hemisphere });
    } catch { return null; }
  }
  if (active && typeof active.toGrid === "function") return active;
  return null;
}

function statusWorldFromPosition(pos, fallback, frame = null) {
  const src = pos ?? fallback;
  if (src == null) return null;
  let u;
  try { u = toUtmInFrame(src, frame, fallback && fallback !== src ? [fallback] : []); } catch {
    const local = src && typeof src === "object" ? src : null;
    const e = local ? (local.eastingM ?? local.easting ?? local.x ?? local.e) : undefined;
    const n = local ? (local.northingM ?? local.northing ?? local.y ?? local.n) : undefined;
    if (typeof e !== "number" || typeof n !== "number") return null;
    let target = frame && Number.isInteger(frame.zone) ? frame : null;
    if (!target) {
      if (!fallback) return null;
      try {
        const own = toUtmInFrame(fallback);
        target = createAoGridFrame({ zone: own.zone, hemisphere: own.hemisphere });
      } catch { return null; }
    }
    const g = toAoGrid({ x: e, y: n }, target);
    u = toUtm({ zone: target.zone, hemisphere: target.hemisphere, eastingM: g.e, northingM: g.n });
  }
  return worldPoint(u.zone, u.hemisphere, u.eastingM, u.northingM);
}

function statusLivingSoldiers(unit) {
  return (unit?.soldiers ?? []).filter((s) => s && isSoldierAlive(s) && s.evacuated !== true);
}

function statusHasWorldPos(s) {
  const p = s?.combatPosition ?? s?.position;
  if (!p) return false;
  if (typeof p === "string") return true;
  if (typeof p !== "object") return false;
  return typeof p.mgrs === "string" || (typeof p.lat === "number" && typeof p.lon === "number") || !!p.utm
    || typeof p.eastingM === "number" || typeof p.easting === "number";
}

function ensureUnitWorldPositionsForStatus(unit, bearingDeg, formation, frame = null) {
  const living = statusLivingSoldiers(unit);
  if (!living.length) return;
  if (living.every(statusHasWorldPos)) {
    for (const s of living) {
      const p = s.combatPosition ?? s.position;
      const wp = statusWorldFromPosition(p, unit.position ?? unit, frame);
      if (!wp) continue;
      if (s.position && typeof s.position === "object") s.position = { ...s.position, ...wp };
      else s.position = { ...wp };
      if (s.combatPosition && typeof s.combatPosition === "object" && !(typeof s.combatPosition.lat === "number")) {
        s.combatPosition = { ...s.combatPosition, ...wp };
      }
    }
    return;
  }
  updateSoldiersWorldPositions(unit, bearingDeg, formation);
  for (const s of living) {
    if (!statusHasWorldPos(s)) {
      const unitWp = statusWorldFromPosition(unit.position ?? unit, unit.position ?? unit, frame);
      if (unitWp) s.position = unitWp;
    } else {
      const wp = statusWorldFromPosition(s.combatPosition ?? s.position, unit.position ?? unit, frame);
      if (wp) s.position = s.position && typeof s.position === "object" ? { ...s.position, ...wp } : { ...wp };
    }
  }
}

function ensureStatusSoldierPositions(attacker, defender, state = null) {
  const brgAD = (() => {
    try {
      return azimuthDeg(attacker.position ?? attacker, defender.position ?? defender);
    } catch { return 0; }
  })();
  const frame = statusAoFrame(state, attacker?.position ?? defender?.position ?? null);
  ensureUnitWorldPositionsForStatus(attacker, brgAD, attacker?.formation ?? "offense", frame);
  ensureUnitWorldPositionsForStatus(defender, (brgAD + 180) % 360, defender?.formation ?? "defense", frame);
}
