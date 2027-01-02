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
  evaluateRadarOecm,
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
  requestBatteryDisplacement,
  stowBattery,
  deployBattery,
  setBatteryAutoDisplace,
  getBatteryPostureState,
  getBatteryDisplacementTimes,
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
const COMMANDER_MAP_CAPTURE_CHANCE = 0.5;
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
      planPoints = [waypointPositions[waypointPositions.length - 1]];
    }
  }
  for (const wp of planPoints) {
    const foot = vehicleUnusableForMount(unit);
    const plan = foot
      ? planManeuverRoute({ ...unit, position: cur, mobilityClass: "infantry" }, wp, mode, { ...planEnv, profileId: "soldier", mobilityClass: "infantry" })
      : planManeuverRoute({ ...unit, position: cur }, wp, mode, planEnv);
    if (foot) plan.footBecauseVehicleUnusable = true;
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
  const savedOpts = storedRouteOptions(state, unit, route);
  const built = savedOpts
    ? buildManeuverRoute(state, unit, rest, unit.maneuverMode, null, savedOpts)
    : buildManeuverRoute(state, unit, rest, unit.maneuverMode);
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
  const routeCheck = playerRouteOptions(state, g.unit, options);
  if (!routeCheck.ok) return routeModeRefusal(state, g.unit, routeCheck);
  const routeOpts = routeCheck.options;
  if (routeOpts && options.waypoints !== undefined) {
    if (!Array.isArray(options.waypoints)) {
      return routeModeRefusal(state, g.unit, { code: "INVALID_ROUTE_WAYPOINTS", reason: "Некорректные точки маршрута: waypoints должен быть массивом." });
    }
    const main = (Array.isArray(waypoints) ? waypoints : [waypoints]).filter(Boolean);
    // Дополнительные промежуточные точки в options.waypoints предшествуют конечной цели.
    if (!main.length) waypoints = options.waypoints.slice();
    else if (options.waypoints.length) waypoints = [...options.waypoints, ...main];
  }
  const commsBlock = checkOrderComms(state, g.unit, { waypoints, maneuverMode: options?.maneuverMode }, options);
  if (commsBlock) return commsBlock;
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
  const marchRx = options.marchContactReaction ?? null;
  if (marchRx !== null && marchRx !== "breakthrough" && marchRx !== "engage") {
    return { ok: false, unitId, error: "Некорректная реакция марша на контакт: " + marchRx };
  }
  const planMode = mode ?? u.maneuverMode ?? "contact";
  const routeWps = routeOpts ? withWaypointLegOptions(list, wps, routeOpts) : wps;
  const built = routeOpts
    ? buildManeuverRoute(state, u, routeWps, planMode, null, routeOpts)
    : buildManeuverRoute(state, u, wps, planMode);
  if (!built.found) return { ok: false, unitId, error: "Маршрут невозможен: " + built.reason, ...(built.code ? { code: built.code } : {}) };
  cancelLogisticsTaskByPlayer(state, u);
  if (mode) u.maneuverMode = mode;
  if (marchRx) u.marchContactReaction = marchRx;
  const mr = built.route;
  u.route = makeUnitRouteObject(state, u, routeWps, mr, null, marchRx);
  if (routeOpts) {
    attachRouteMode(u.route, routeWps, routeOpts);
    const order = {
      ...(u.order && typeof u.order === "object" ? u.order : {
        maneuverMode: u.maneuverMode,
        tacticalAction: u.tacticalAction ?? null,
        fireTargetId: u.fireTargetId ?? null,
      }),
      maneuverMode: u.maneuverMode,
      type: "move",
      halt: false,
      issuedTurn: state.turn,
      source: "player",
    };
    clearRouteModeOptions(order);
    Object.assign(order, routeOpts);
    order.waypoints = u.route.waypoints.map((p) => ({ ...p }));
    delete order.orderId;
    u.order = order;
  } else if (u.order && typeof u.order === "object" && u.order.routeMode !== undefined) {
    clearRouteModeOptions(u.order);
    if (u.order.type === "move") {
      delete u.order.type;
      delete u.order.waypoints;
    }
  }
  recomputeEta(state, u);
  syncMountIntent(u, { type: "march" });
  addLog(state, "command", {
    unitId: u.id, side: u.side, category: "маршрут",
    text: (u.name ?? u.id) + ": маршрут задан — " + Math.round(u.route.totalM) + " м до " + wps[wps.length - 1].mgrs + ", режим «" + modeOf(u).labelRu + "», ETA ≈ " + u.etaMin + " мин (" + u.etaTurns + " ход.).",
    details: { totalM: u.route.totalM, etaMin: u.etaMin, etaTurns: u.etaTurns, maneuverMode: u.maneuverMode },
  });
  return { ok: true, unitId, route: deepClone(u.route), etaMin: u.etaMin, etaTurns: u.etaTurns };
}

export function setMarchContactReaction(state, unitId, value) {
  const g = guardPlayer(state, unitId);
  if (!g.ok) return { ok: false, unitId, error: g.error };
  if (value !== "breakthrough" && value !== "engage") {
    return { ok: false, unitId, error: "Некорректная реакция марша на контакт: " + value };
  }
  const commsBlock = checkOrderComms(state, g.unit, { marchContactReaction: value });
  if (commsBlock) return commsBlock;
  const u = g.unit;
  u.marchContactReaction = value;
  if (u.route && typeof u.route === "object") u.route.marchContactReaction = value;
  if (u.order && typeof u.order === "object") u.order.marchContactReaction = value;
  return { ok: true, unitId, marchContactReaction: value };
}

function resolveMarchContactReaction(unit, explicit = null) {
  if (explicit === "breakthrough" || explicit === "engage") return explicit;
  const r = unit?.route?.marchContactReaction ?? unit?.marchContactReaction ?? unit?.order?.marchContactReaction ?? null;
  return r === "engage" ? "engage" : "breakthrough";
}

function makeUnitRouteObject(state, unit, wps, mr, modeOverride = null, marchContactReaction = null) {
  const etaMin = Number.isFinite(mr.etaMinutes) ? mr.etaMinutes : (mr.etaSec ?? 0) / 60;
  const turnMin = Number.isFinite(state?.turnDurationMin) && state.turnDurationMin > 0 ? state.turnDurationMin : DEFAULT_TURN_MIN;
  const effMode = modeOverride ?? unit.maneuverMode ?? "contact";
  const routeObj = {
    waypoints: wps.map((p) => ({ lat: p.lat, lon: p.lon, mgrs: p.mgrs })),
    waypointsReached: 0,
    points: mr.points,
    nextIndex: 0,
    maneuverMode: effMode,
    maneuverRoute: mr,
    totalM: r1(mr.distanceM),
    remainingM: r1(mr.distanceM ?? 0),
    etaMin: r1(etaMin),
    etaTurns: Math.ceil(etaMin / turnMin - 1e-9),
    plannedSpeedMps: mr.effectiveSpeedMps ?? null,
    soilFactor: mr.soilFactor ?? null,
    assignedTurn: state?.turn ?? 0,
  };
  if (effMode === "fast" || marchContactReaction === "breakthrough" || marchContactReaction === "engage") {
    routeObj.marchContactReaction = resolveMarchContactReaction(unit, marchContactReaction);
  }
  return routeObj;
}

const CHAIN_FORBIDDEN_ORDER_RE = /deploy|teleport|reposition|placement|spawn|warp|расстанов|телепорт|перестанов/i;
const CHAIN_TACTICAL_ORDER_TYPES = Object.freeze(new Set([
  "move", "fire", "dig_in", "defend", "ambush", "hold", "recon", "withdraw",
  "attack", "observe", "smoke", "fire_support", "engineering", "crossing",
  ...TACTICAL_ACTIONS,
]));

function isChainLinkEntry(entry) {
  return Boolean(entry && (entry.chain === true || entry.trigger?.chain === true));
}

function normalizeWaypointsList(raw) {
  const list = (Array.isArray(raw) ? raw : [raw]).filter(Boolean);
  const wps = [];
  for (const w of list) {
    const p = posOf(w?.position ?? w);
    if (!p) return { ok: false, waypoints: [], error: "Некорректная точка маршрута: " + JSON.stringify(w) };
    wps.push(p);
  }
  return { ok: true, waypoints: wps };
}

/**
 * Конечная точка цепочки приказов подразделения:
 * последняя точка последнего запланированного маршрута в цепочке,
 * иначе конец текущего unit.route, иначе unit.position.
 */
export function getUnitChainEnd(state, unitId) {
  const u = findUnit(state, unitId);
  if (!u) return null;
  const orders = Array.isArray(state?.orderQueue?.orders) ? state.orderQueue.orders : [];
  const queuedChain = orders
    .filter((o) => o && o.unitId === unitId && o.status === "queued" && isChainLinkEntry(o))
    .sort((a, b) => a.seq - b.seq);
  for (let i = queuedChain.length - 1; i >= 0; i -= 1) {
    const pl = queuedChain[i].order ?? queuedChain[i].payload ?? null;
    const wps = Array.isArray(pl?.waypoints) ? pl.waypoints : null;
    if (wps && wps.length > 0) {
      const p = posOf(wps[wps.length - 1]?.position ?? wps[wps.length - 1]);
      if (p) return p;
    }
  }
  if (u.route) {
    if (Array.isArray(u.route.waypoints) && u.route.waypoints.length > 0) {
      const last = u.route.waypoints[u.route.waypoints.length - 1];
      const p = posOf(last?.position ?? last);
      if (p) return p;
    }
    if (Array.isArray(u.route.points) && u.route.points.length > 0) {
      const last = u.route.points[u.route.points.length - 1];
      const p = posOf(last?.position ?? last);
      if (p) return p;
    }
  }
  return posOf(u.position);
}

/**
 * Строит план маршрута от getUnitChainEnd(state, unitId) до target тем же планировщиком,
 * что и setUnitRoute, не мутируя состояние.
 * Возвращает { found, route, reason }.
 */
export function planChainedRoute(state, unitId, target, maneuverMode = null, routeOptions = null) {
  const u = findUnit(state, unitId);
  if (!u) return { found: false, route: null, reason: "Подразделение «" + unitId + "» не найдено." };
  const start = getUnitChainEnd(state, unitId);
  if (!start) return { found: false, route: null, reason: "Не удалось определить начальную точку цепочки." };
  const norm = normalizeWaypointsList(target);
  if (!norm.ok || !norm.waypoints.length) {
    return { found: false, route: null, reason: norm.error ?? "Целевая точка маршрута не задана." };
  }
  const mode = maneuverMode ?? u.maneuverMode ?? "contact";
  if (!MANEUVER_MODES[mode]) {
    return { found: false, route: null, reason: "Неизвестный режим манёвра: " + mode };
  }
  const rc = playerRouteOptions(state, u, routeOptions);
  if (!rc.ok) return { found: false, route: null, code: rc.code, reason: rc.reason };
  const ro = rc.options;
  const pts = ro ? withWaypointLegOptions(target, norm.waypoints, ro) : norm.waypoints;
  const built = ro
    ? buildManeuverRoute(state, u, pts, mode, start, ro)
    : buildManeuverRoute(state, u, norm.waypoints, mode, start);
  if (!built.found) {
    return { found: false, route: null, reason: built.reason ?? "Маршрут не найден." };
  }
  const route = attachRouteMode(makeUnitRouteObject(state, u, pts, built.route, mode), pts, ro);
  return { found: true, route: deepClone(route), reason: null };
}

/**
 * Возвращает массив запланированных (queued) звеньев цепочки подразделения в порядке исполнения:
 * [{ entry, route }].
 * Для звена с waypoints строится route той же формы, что у planChainedRoute, от конца предыдущего
 * маршрута (первое звено стартует от конца текущего unit.route или от unit.position).
 * Для немаршрутного звена route: null, бегущая конечная точка не сдвигается.
 * Состояние не мутируется; возвращаются глубокие копии.
 */
export function getUnitChainPlan(state, unitId) {
  const u = findUnit(state, unitId);
  if (!u) return [];
  const orders = Array.isArray(state?.orderQueue?.orders) ? state.orderQueue.orders : [];
  const queuedChain = orders
    .filter((o) => o && o.unitId === unitId && o.status === "queued" && isChainLinkEntry(o))
    .sort((a, b) => a.seq - b.seq);
  if (!queuedChain.length) return [];

  let cursor = null;
  if (u.route) {
    if (Array.isArray(u.route.waypoints) && u.route.waypoints.length > 0) {
      const last = u.route.waypoints[u.route.waypoints.length - 1];
      cursor = posOf(last?.position ?? last);
    }
    if (!cursor && Array.isArray(u.route.points) && u.route.points.length > 0) {
      const last = u.route.points[u.route.points.length - 1];
      cursor = posOf(last?.position ?? last);
    }
  }
  if (!cursor) cursor = posOf(u.position);

  let curMode = u.maneuverMode ?? "contact";
  const result = [];
  for (const e of queuedChain) {
    const pl = e.order ?? e.payload ?? {};
    if (pl.maneuverMode && MANEUVER_MODES[pl.maneuverMode]) curMode = pl.maneuverMode;
    let route = null;
    if (Array.isArray(pl.waypoints) && pl.waypoints.length > 0 && cursor) {
      const norm = normalizeWaypointsList(pl.waypoints);
      if (norm.ok && norm.waypoints.length > 0) {
        const rc = playerRouteOptions(state, u, pl);
        const ro = rc.ok ? rc.options : null;
        const pts = ro ? withWaypointLegOptions(pl.waypoints, norm.waypoints, ro) : norm.waypoints;
        if (!rc.ok) {
          cursor = norm.waypoints[norm.waypoints.length - 1];
          result.push({ entry: deepClone(e), route: null });
          continue;
        }
        const built = ro
          ? buildManeuverRoute(state, u, pts, curMode, cursor, ro)
          : buildManeuverRoute(state, u, norm.waypoints, curMode, cursor);
        if (built.found) {
          route = deepClone(attachRouteMode(makeUnitRouteObject(state, u, pts, built.route, curMode), pts, ro));
        }
        cursor = norm.waypoints[norm.waypoints.length - 1];
      }
    }
    result.push({ entry: deepClone(e), route });
  }
  return result;
}

/**
 * Ставит тактический приказ в цепочку state.orderQueue с триггером after_previous и признаком chain: true,
 * привязывая его к последнему звену цепочки подразделения.
 * Возвращает { ok, entry, reason }.
 */
export function enqueueChainedOrder(state, unitId, payload, opts = {}) {
  const g = guardPlayer(state, unitId);
  if (!g.ok) return { ok: false, entry: null, reason: g.error };
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, entry: null, reason: "Некорректный формат приказа для цепочки." };
  }
  const rawType = typeof payload.type === "string" ? payload.type.trim() : "";
  if (!rawType || CHAIN_FORBIDDEN_ORDER_RE.test(rawType) || !CHAIN_TACTICAL_ORDER_TYPES.has(rawType)) {
    return {
      ok: false,
      entry: null,
      reason: "В цепочку допускаются только тактические приказы (отклонён тип «" + (rawType || String(payload.type)) + "»).",
    };
  }
  if (payload.maneuverMode !== undefined && payload.maneuverMode !== null && !MANEUVER_MODES[payload.maneuverMode]) {
    return { ok: false, entry: null, reason: "Неизвестный режим манёвра: " + payload.maneuverMode };
  }
  if (payload.tacticalAction !== undefined && payload.tacticalAction !== null && !TACTICAL_ACTIONS.includes(payload.tacticalAction)) {
    return { ok: false, entry: null, reason: "Неизвестное тактическое действие: " + payload.tacticalAction };
  }

  const cleanPayload = { type: rawType };
  if (payload.maneuverMode !== undefined) cleanPayload.maneuverMode = payload.maneuverMode;
  if (payload.tacticalAction !== undefined) cleanPayload.tacticalAction = payload.tacticalAction;
  if (payload.fireTargetId !== undefined) cleanPayload.fireTargetId = payload.fireTargetId;
  if (payload.fireManualOverride !== undefined) cleanPayload.fireManualOverride = Boolean(payload.fireManualOverride);
  if (payload.holdFire !== undefined) cleanPayload.holdFire = Boolean(payload.holdFire);
  if (payload.fireIntensity !== undefined) cleanPayload.fireIntensity = payload.fireIntensity;
  if (payload.digIn !== undefined) cleanPayload.digIn = Boolean(payload.digIn);
  if (payload.engineering !== undefined) cleanPayload.engineering = deepClone(payload.engineering);
  for (const k of ["target", "batteryId", "ammoType", "fireMode", "task", "taiId", "zoneId", "sector", "minefieldId", "clearance", "salvos", "roundsPerSalvo", "delayTurns", "action", "crossing", "crossingType", "crossingId", "position", "polyline", "widthM", "waterSegmentId", "waterSegment", "currentMps", "bankSlopeDeg", "depthM", "labelRu"]) {
    if (payload[k] !== undefined) cleanPayload[k] = deepClone(payload[k]);
  }
  if (payload.dangerCloseApproved === true) {
    cleanPayload.clearance = { ...(cleanPayload.clearance && typeof cleanPayload.clearance === "object" ? cleanPayload.clearance : {}), dangerCloseApproved: true };
  }
  if (payload.marchContactReaction !== undefined && payload.marchContactReaction !== null) {
    if (payload.marchContactReaction !== "breakthrough" && payload.marchContactReaction !== "engage") {
      return { ok: false, entry: null, reason: "Некорректная реакция марша на контакт: " + payload.marchContactReaction };
    }
    cleanPayload.marchContactReaction = payload.marchContactReaction;
  }

  const routeCheck = playerRouteOptions(state, g.unit, payload);
  if (!routeCheck.ok) {
    const refusal = routeModeRefusal(state, g.unit, routeCheck);
    return { ok: false, entry: null, code: refusal.code, reason: refusal.reason };
  }
  if (routeCheck.options) Object.assign(cleanPayload, routeCheck.options);

  if (payload.waypoints !== undefined && payload.waypoints !== null) {
    const norm = normalizeWaypointsList(payload.waypoints);
    if (!norm.ok) return { ok: false, entry: null, reason: norm.error };
    if (norm.waypoints.length > 0) {
      const pts = routeCheck.options ? withWaypointLegOptions(payload.waypoints, norm.waypoints, routeCheck.options) : norm.waypoints;
      cleanPayload.waypoints = pts.map((p) => {
        const out = { lat: p.lat, lon: p.lon, mgrs: p.mgrs };
        if (routeCheck.options) {
          if (p.straight === true) out.straight = true;
          if (p.straightNext === true) out.straightNext = true;
          if (typeof p.mode === "string") out.mode = p.mode;
        }
        return out;
      });
    }
  }
  if (rawType === "move" && (!Array.isArray(cleanPayload.waypoints) || cleanPayload.waypoints.length === 0)) {
    return { ok: false, entry: null, reason: "Для приказа «маршрут» необходимо указать хотя бы одну точку waypoints." };
  }

  if (!state.orderQueue || typeof state.orderQueue !== "object") {
    state.orderQueue = createOrderQueue({ meta: { seed: state.seed } });
  }
  const existingChain = (state.orderQueue.orders || [])
    .filter((o) => o && o.unitId === unitId && o.status !== "cancelled" && isChainLinkEntry(o))
    .sort((a, b) => a.seq - b.seq);
  const lastLink = existingChain.length ? existingChain[existingChain.length - 1] : null;

  const trigger = {
    type: "after_previous",
    afterId: lastLink ? lastLink.id : null,
    delayTurns: Number.isInteger(opts?.delayTurns) && opts.delayTurns >= 0 ? opts.delayTurns : 0,
    chain: true,
  };
  if (Number.isInteger(opts?.notBeforeTurn)) trigger.notBeforeTurn = opts.notBeforeTurn;

  const planned = opts?.planned === true || opts?.bypassComms === true;
  const res = enqueueOrder(
    state.orderQueue,
    {
      unitId,
      side: g.unit.side,
      labelRu: opts?.labelRu,
      planned,
      chain: true,
      trigger,
      order: cleanPayload,
    },
    {
      turn: state.turn,
      state,
      unit: g.unit,
      commsState: opts?.bypassComms === true ? null : state.commsNetwork,
      planned,
    },
  );
  if (!res.ok) return { ok: false, entry: null, reason: res.reason };
  for (const l of res.logEntries || []) {
    addLog(state, "command", { unitId: l.unitId ?? unitId, side: l.side ?? g.unit.side, category: "цепочка приказов", text: l.text, details: l.details });
  }
  return { ok: true, entry: res.entry, reason: res.reason };
}

/**
 * Отменяет последнее запланированное звено цепочки подразделения.
 * Если запланированных звеньев нет — снимает текущий приказ подразделения (маршрут и связанное тактическое действие),
 * подразделение остаётся на месте.
 * Возвращает { ok, removed: "queued" | "current" | null, entry? }.
 */
export function cancelLastChainOrder(state, unitId) {
  const g = guardPlayer(state, unitId);
  if (!g.ok) return { ok: false, removed: null, reason: g.error };
  const u = g.unit;
  const queuedChain = (state.orderQueue?.orders || [])
    .filter((o) => o && o.unitId === unitId && o.status === "queued" && isChainLinkEntry(o))
    .sort((a, b) => a.seq - b.seq);
  if (queuedChain.length > 0) {
    const last = queuedChain[queuedChain.length - 1];
    const res = cancelQueuedOrder(state.orderQueue, last.id, {
      turn: state.turn,
      reason: "отменено последнее звено цепочки",
    });
    if (!res.ok) return { ok: false, removed: null, reason: res.reason };
    for (const l of res.logEntries || []) {
      addLog(state, "command", { unitId: u.id, side: u.side, category: "цепочка приказов", text: l.text });
    }
    return { ok: true, removed: "queued", entry: res.entry };
  }
  const hasCurrent = Boolean(u.route || u.tacticalAction || u.order || u.fireTargetId);
  if (hasCurrent) {
    cancelLogisticsTaskByPlayer(state, u);
    u.route = null;
    u.etaMin = 0;
    u.etaTurns = 0;
    u.tacticalAction = null;
    u.order = null;
    u.fireTargetId = null;
    u.fireTargetSource = null;
    u.fireManualOverride = false;
    addLog(state, "command", {
      unitId: u.id,
      side: u.side,
      category: "цепочка приказов",
      text: (u.name ?? u.id) + ": текущий приказ и маршрут отменены, подразделение остаётся на месте.",
    });
    return { ok: true, removed: "current" };
  }
  return { ok: true, removed: null };
}

/**
 * Отменяет все запланированные (queued) звенья цепочки подразделения.
 * Текущий приказ подразделения и нецепочечные записи очереди не затрагиваются.
 * Возвращает { ok, cancelled, reason? }.
 */
export function clearUnitChain(state, unitId) {
  const g = guardPlayer(state, unitId);
  if (!g.ok) return { ok: false, cancelled: 0, reason: g.error };
  const u = g.unit;
  const queuedChain = (state.orderQueue?.orders || [])
    .filter((o) => o && o.unitId === unitId && o.status === "queued" && isChainLinkEntry(o))
    .sort((a, b) => a.seq - b.seq);
  let cancelled = 0;
  for (const link of queuedChain) {
    const res = cancelQueuedOrder(state.orderQueue, link.id, {
      turn: state.turn,
      reason: "цепочка приказов очищена",
    });
    if (res.ok) cancelled += 1;
  }
  if (cancelled > 0) {
    addLog(state, "command", {
      unitId: u.id,
      side: u.side,
      category: "цепочка приказов",
      text: (u.name ?? u.id) + ": очищена цепочка запланированных приказов (отменено звеньев: " + cancelled + ").",
      details: { cancelled },
    });
  }
  return { ok: true, cancelled };
}

// ------------------------------------------------------------------ фазы хода

// ------------------------------------------------------------------ Связь и доктрина: ROE / EMCON, NOCOMM, трофейные рации, пожар техники

const NOCOMM_REASON_RU = Object.freeze({ ew: "подавление средствами РЭБ", terrain: "радиотень / рельеф", range: "выход за пределы дальности связи", emcon: "режим радиомолчания (EMCON)" });

function doctrineLooksLikeNode(d) {
  return Boolean(d && typeof d === "object" && !Array.isArray(d) && (d.roe !== undefined || d.emcon !== undefined || d.wra !== undefined
    || d.opportunityTargets !== undefined || d.targetingPriority !== undefined || d.engage_ambiguous !== undefined || d.level !== undefined));
}

/** Иерархия доктрины для подразделения, либо null, если доктрина не задана (обратная совместимость). */
function doctrineHierarchyFor(state, unit) {
  const g = sideGroup(unit?.side);
  const h = {};
  let any = false;
  const sd = state?.doctrine;
  if (sd && typeof sd === "object") {
    if (doctrineLooksLikeNode(sd)) { h.side = sd; any = true; }
    else {
      const s = sd[g] ?? sd[unit?.side];
      if (s && typeof s === "object") { h.side = s; any = true; }
    }
  }
  const ds = state?.doctrines;
  if (ds && typeof ds === "object") {
    const s = ds[g] ?? ds[unit?.side];
    if (s && typeof s === "object") { h.side = s; any = true; }
  }
  if (unit?.echelonDoctrine && typeof unit.echelonDoctrine === "object") { h.echelon = unit.echelonDoctrine; any = true; }
  if (unit?.doctrine && typeof unit.doctrine === "object") { h.unit = unit.doctrine; any = true; }
  return any ? h : null;
}

function applyDoctrinePatch(node, patch) {
  let cur = createDoctrineNode(node, node?.level ?? "unit");
  if (!patch || typeof patch !== "object") return cur;
  for (const [k, v] of Object.entries(patch)) {
    if (k === "emcon" && v && typeof v === "object" && !Array.isArray(v)) {
      for (const [ek, ev] of Object.entries(v)) cur = setDoctrineOverride(cur, "emcon." + ek, ev);
    } else if (k === "wra" && v && typeof v === "object" && !Array.isArray(v)) {
      for (const [wk, wv] of Object.entries(v)) {
        if (wv && typeof wv === "object" && !Array.isArray(wv)) {
          for (const [tk, tv] of Object.entries(wv)) {
            if (tv && typeof tv === "object" && !Array.isArray(tv)) {
              for (const [pk, pv] of Object.entries(tv)) {
                cur = setDoctrineOverride(cur, "wra." + wk + "." + tk + "." + pk, pv);
              }
            } else {
              cur = setDoctrineOverride(cur, "wra." + wk + "." + tk, tv);
            }
          }
        }
      }
    } else {
      cur = setDoctrineOverride(cur, k, v);
    }
  }
  return cur;
}

export function setSideDoctrine(state, side, patch = {}) {
  const g = sideGroup(side);
  if (!state || !g) return { ok: false, error: "Некорректная сторона для доктрины." };
  if (!state.doctrines || typeof state.doctrines !== "object") state.doctrines = {};
  const existing = state.doctrines[g] ?? state.doctrine?.[g] ?? createDoctrineNode({}, "side");
  const next = applyDoctrinePatch({ ...existing, level: "side" }, patch);
  state.doctrines[g] = next;
  const resolved = resolveEffectiveDoctrine({ side: next });
  return { ok: true, side: g, doctrine: deepClone(next), effective: resolved.effective, sourceLevel: resolved.sourceLevel };
}

export function setUnitDoctrine(state, unitId, patch = {}) {
  const u = findUnit(state, unitId);
  if (!u) return { ok: false, unitId, error: "Подразделение «" + unitId + "» не найдено." };
  const existing = u.doctrine ?? createDoctrineNode({}, "unit");
  u.doctrine = applyDoctrinePatch({ ...existing, level: "unit" }, patch);
  const eff = getEffectiveUnitDoctrine(state, unitId);
  return { ok: true, unitId, doctrine: deepClone(u.doctrine), ...eff };
}

export function clearUnitDoctrine(state, unitId, field) {
  const u = findUnit(state, unitId);
  if (!u) return { ok: false, unitId, error: "Подразделение «" + unitId + "» не найдено." };
  if (u.doctrine && typeof u.doctrine === "object") {
    u.doctrine = clearDoctrineOverride(u.doctrine, field);
  }
  const eff = getEffectiveUnitDoctrine(state, unitId);
  return { ok: true, unitId, field, doctrine: u.doctrine ? deepClone(u.doctrine) : null, ...eff };
}

export function getEffectiveUnitDoctrine(state, unitId) {
  const u = findUnit(state, unitId);
  if (!u) return null;
  const h = doctrineHierarchyFor(state, u) || {};
  const resolved = resolveEffectiveDoctrine(h);
  return { effective: resolved.effective, sourceLevel: resolved.sourceLevel };
}

function effectiveDoctrineFor(state, unit) {
  const h = doctrineHierarchyFor(state, unit);
  if (!h) return null;
  try {
    return resolveEffectiveDoctrine(h);
  } catch {
    return null;
  }
}

function unitUnderFireFlag(unit) {
  return unit?.underFire === true || unit?.underFireThisTurn === true;
}

/** Оценка EMCON подразделения по доктрине с авто-снятием под огнём. */
function evaluateUnitEmcon(state, unit, underFire) {
  const doc = effectiveDoctrineFor(state, unit);
  if (!doc) return null;
  try {
    return evaluateEmcon(doc, { turn: state.turn, underFire: underFire === true });
  } catch {
    return null;
  }
}

function unitAmmoTotal(unit) {
  let n = 0;
  for (const s of unit?.soldiers || []) {
    const a = s?.combat?.ammo;
    if (a && typeof a === "object") for (const k of Object.keys(a)) if (typeof a[k] === "number") n += a[k];
    if (typeof s?.ammo === "number") n += s.ammo;
    else if (s?.ammo && typeof s.ammo === "object") for (const k of Object.keys(s.ammo)) if (typeof s.ammo[k] === "number") n += s.ammo[k];
  }
  if (!n && typeof unit?.ammoRemaining === "number") n = unit.ammoRemaining;
  return n;
}

function buildUnitReportSnapshot(unit, turn) {
  const soldiers = Array.isArray(unit.soldiers) ? unit.soldiers : [];
  const aliveCount = soldiers.filter((s) => s && !soldierDead(s)).length;
  return {
    position: unit.position ? { lat: unit.position.lat, lon: unit.position.lon } : null,
    mgrs: unit.mgrs ?? unit.position?.mgrs ?? null,
    strength: aliveCount,
    aliveCount,
    ammo: unitAmmoTotal(unit),
    morale: typeof unit.morale === "number" ? unit.morale : null,
    suppression: typeof unit.suppression === "number" ? unit.suppression : null,
    lastReportTurn: turn,
  };
}

function sideIntelStore(state, side) {
  const g = sideGroup(side) ?? String(side ?? "unknown");
  if (!state.sideIntel || typeof state.sideIntel !== "object" || Array.isArray(state.sideIntel)) state.sideIntel = {};
  if (!Array.isArray(state.sideIntel[g])) state.sideIntel[g] = [];
  return state.sideIntel[g];
}

function deliverSideIntel(state, side, item) {
  sideIntelStore(state, side).push({ ...deepClone(item), deliveredTurn: state.turn, delayedReport: false });
}

/** Наблюдение подразделения: при NOCOMM — в офлайн-буфер, иначе — в общую разведку стороны. */
function reportUnitIntel(state, unit, item) {
  if (!unit) { deliverSideIntel(state, item.side, item); return "delivered"; }
  if (unit.nocomm === true) {
    try {
      bufferOfflineIntel(unit, item, { nocomm: true, turn: state.turn });
    } catch {
      if (!Array.isArray(unit.offlineIntelBuffer)) unit.offlineIntelBuffer = [];
      unit.offlineIntelBuffer.push({ ...deepClone(item), bufferedTurn: state.turn });
    }
    return "buffered";
  }
  deliverSideIntel(state, unit.side, item);
  return "delivered";
}

function flushUnitOfflineIntel(state, unit, sink) {
  if (!unit || unit.nocomm === true) return 0;
  if (!Array.isArray(unit.offlineIntelBuffer) || unit.offlineIntelBuffer.length === 0) return 0;
  const store = sideIntelStore(state, unit.side);
  let res;
  try {
    res = flushOfflineIntel(unit, { nocomm: false, store, turn: state.turn });
  } catch {
    return 0;
  }
  if (!res?.flushed) return 0;
  const n = res.items?.length ?? 0;
  if (n > 0) {
    addLog(state, "comms", {
      unitId: unit.id, side: unit.side, category: "донесения",
      text: (unit.name ?? unit.id) + ": связь восстановлена — из офлайн-буфера передано в общую разведку стороны " + sideRu(unit.side, state) + " донесений: " + n
        + " (контактов: " + (res.contacts ?? 0) + ", оценок поражения: " + (res.bda ?? 0) + ").",
      details: { flushed: n, contacts: res.contacts ?? 0, bda: res.bda ?? 0, merged: res.merged ?? 0 },
    }, sink);
  }
  return n;
}

/** Список трофейных радиостанций: state.capturedRadios[] и unit.capturedRadio. */
function capturedRadioRefs(state) {
  const refs = [];
  const seen = new Set();
  if (Array.isArray(state.capturedRadios)) {
    state.capturedRadios.forEach((cs, i) => {
      if (cs && typeof cs === "object") { refs.push({ holder: state.capturedRadios, key: i, unit: null }); seen.add(cs); }
    });
  }
  for (const u of state.units || []) {
    if (!u) continue;
    const arr = Array.isArray(u.capturedRadio);
    const list = arr ? u.capturedRadio : u.capturedRadio && typeof u.capturedRadio === "object" ? [u.capturedRadio] : [];
    list.forEach((cs, i) => {
      if (!cs || typeof cs !== "object" || seen.has(cs)) return;
      refs.push({ holder: arr ? u.capturedRadio : u, key: arr ? i : "capturedRadio", unit: u });
      seen.add(cs);
    });
  }
  return refs;
}

function stepCapturedRadios(state, sink) {
  const out = [];
  for (const ref of capturedRadioRefs(state)) {
    let cs = ref.holder[ref.key];
    const holderUnit = ref.unit ?? (cs.capturedByUnitId ? findUnit(state, cs.capturedByUnitId) : null);
    const captorSide = sideGroup(cs.capturedBySide ?? holderUnit?.side ?? (cs.sourceSide ? (sideGroup(cs.sourceSide) === "zsu" ? "rf" : "zsu") : state.playerSide ?? "zsu"));
    const logBefore = Array.isArray(cs.logEntries) ? cs.logEntries.length : 0;
    try {
      cs = stepCapturedRadioTurn(cs, state.turn, { seed: cs.seed ?? state.seed });
    } catch {
      // Безопасный пропуск.
    }
    ref.holder[ref.key] = cs;
    for (const l of (cs.logEntries || []).slice(logBefore)) {
      addLog(state, "comms", { unitId: holderUnit?.id ?? cs.capturedByUnitId ?? null, side: captorSide, category: "трофейная связь", text: typeof l === "string" ? l : l.text }, sink);
    }
    const enemySide = sideGroup(cs.sourceSide) ?? (captorSide === "zsu" ? "rf" : "zsu");
    const enemies = (state.units || []).filter((u) => u && sideGroup(u.side) === enemySide);
    let intel = null;
    try {
      intel = getCapturedRadioIntel(cs, enemies, state.contactTracker ?? null, {
        turn: state.turn,
        listenerPosition: holderUnit?.position ?? cs.listenerPosition ?? null,
      });
    } catch {
      intel = null;
    }
    const observations = intel?.active ? (intel.observations || []) : [];
    if (intel?.active) {
      for (const l of intel.logEntries || []) {
        addLog(state, "comms", { unitId: holderUnit?.id ?? cs.capturedByUnitId ?? null, side: captorSide, category: "трофейная связь", text: typeof l === "string" ? l : l.text }, sink);
      }
      if (intel.contactTracker && Array.isArray(intel.contactTracker.tracks)) state.contactTracker = deepClone(intel.contactTracker);
      for (const obs of observations) {
        const item = { ...deepClone(obs), kind: "contact", side: captorSide, capturedRadioId: cs.id ?? null };
        if (holderUnit) reportUnitIntel(state, holderUnit, item);
        else deliverSideIntel(state, captorSide, item);
      }
    }
    out.push({
      id: cs.id ?? null,
      status: cs.status ?? null,
      compromiseStage: cs.compromiseStage ?? null,
      noResponseTurns: cs.noResponseTurns ?? 0,
      killReason: cs.killReason ?? null,
      killedAtTurn: cs.killedAtTurn ?? null,
      side: captorSide,
      active: cs.status === "active",
      observations: observations.length,
      orbatDisclosures: intel?.active ? deepClone(intel.orbatDisclosures || []) : [],
    });
  }
  return out;
}

function buildCapturedCommanderMap(state, commander, turn) {
  const side = sideGroup(commander?.side);
  const task = side ? state.sideTasks?.[side] : null;
  const strongpoints = Array.isArray(task?.strongpoints) ? task.strongpoints : [];
  const echelonByUnit = state.deployment?.sides?.[side]?.echelonByUnit?.[commander?.id] ?? {};
  const rawEchelon = String(commander?.orbatEchelon ?? commander?.echelon ?? echelonByUnit.level ?? "").toLowerCase();
  const echelon = /battalion|баталь/.test(rawEchelon) ? "battalion" : /company|рота/.test(rawEchelon) ? "company" : /platoon|взвод/.test(rawEchelon) ? "platoon" : null;
  if (!echelon) return null;
  const companyId = commander.companyId ?? echelonByUnit.companyId ?? null;
  const companyRop = strongpoints.find((zone) => (zone.kind === "company" || /^rop_/i.test(String(zone.id ?? "")))
    && (companyId ? zone.companyId === companyId : (zone.unitIds || []).includes(commander.id)));
  const zones = [];
  if (echelon === "platoon" && companyRop) {
    zones.push({ id: companyRop.id, kind: "rop", labelRu: companyRop.nameRu || "РОП роты", polygon: deepClone(companyRop.polygon), centre: deepClone(companyRop.centre ?? null) });
    const cp = companyRop.cpArea;
    if (cp && Array.isArray(cp.polygon) && cp.polygon.length >= 3) {
      zones.push({ id: cp.id, kind: "company_cp", labelRu: "КСП роты", polygon: deepClone(cp.polygon), centre: deepClone(cp.centre ?? null) });
    }
  } else if (echelon === "company") {
    const area = state.defensiveAreas?.[side] ?? state.sandboxVictory?.defensiveAreas?.[side] ?? task?.area ?? null;
    if (Array.isArray(area?.polygon) && area.polygon.length >= 3) zones.push({ id: area.id ?? `captured_battalion_area_${commander.id}`, kind: "battalion_area", labelRu: "Район обороны батальона", polygon: deepClone(area.polygon), centre: deepClone(area.centre ?? null) });
    for (const rop of strongpoints.filter((zone) => zone.kind === "company" || /^rop_/i.test(String(zone.id ?? "")))) {
      if (Array.isArray(rop.polygon) && rop.polygon.length >= 3) zones.push({ id: rop.id, kind: "rop", labelRu: rop.nameRu || "РОП роты", polygon: deepClone(rop.polygon), centre: deepClone(rop.centre ?? null) });
      if (rop.cpArea && Array.isArray(rop.cpArea.polygon) && rop.cpArea.polygon.length >= 3) zones.push({ id: rop.cpArea.id, kind: "company_cp", labelRu: "КСП роты", polygon: deepClone(rop.cpArea.polygon), centre: deepClone(rop.cpArea.centre ?? null) });
    }
  } else if (echelon === "battalion") {
    const area = state.defensiveAreas?.[side] ?? state.sandboxVictory?.defensiveAreas?.[side] ?? task?.area ?? null;
    if (Array.isArray(area?.polygon) && area.polygon.length >= 3) zones.push({ id: area.id ?? `captured_battalion_area_${commander.id}`, kind: "battalion_area", labelRu: "Район обороны батальона", polygon: deepClone(area.polygon), centre: deepClone(area.centre ?? null) });
    for (const rop of strongpoints.filter((zone) => zone.kind === "company" || /^rop_/i.test(String(zone.id ?? "")))) {
      if (Array.isArray(rop.polygon) && rop.polygon.length >= 3) zones.push({ id: rop.id, kind: "rop", labelRu: rop.nameRu || "РОП роты", polygon: deepClone(rop.polygon), centre: deepClone(rop.centre ?? null) });
      if (rop.cpArea && Array.isArray(rop.cpArea.polygon) && rop.cpArea.polygon.length >= 3) zones.push({ id: rop.cpArea.id, kind: "company_cp", labelRu: "КСП роты", polygon: deepClone(rop.cpArea.polygon), centre: deepClone(rop.cpArea.centre ?? null) });
    }
  }
  if (!zones.length) return null;
  const markers = [];
  if (echelon === "platoon" && companyRop) {
    const memberIds = new Set(companyRop.unitIds || []);
    const sourcePosition = commander.position ?? commander.pos ?? null;
    let sourceEast = null;
    let sourceNorth = null;
    try {
      const sourceUtm = sourcePosition ? toUtm(sourcePosition) : null;
      sourceEast = sourceUtm?.eastingM ?? null;
      sourceNorth = sourceUtm?.northingM ?? null;
    } catch { sourceEast = null; sourceNorth = null; }
    const axisBearingDeg = commander.facingBearingDeg ?? commander.bearingDeg ?? state.deployment?.sides?.[side]?.zone?.axisBearingDeg ?? task?.area?.axisBearingDeg ?? 0;
    const axisRad = (Number(axisBearingDeg) * Math.PI) / 180;
    const peers = (state.units || []).filter((unit) => unit && unit.id !== commander.id && memberIds.has(unit.id) && unit.position)
      .map((unit) => {
        let lateral = null;
        try {
          const p = toUtm(unit.position);
          lateral = (p.eastingM - sourceEast) * Math.cos(axisRad) - (p.northingM - sourceNorth) * Math.sin(axisRad);
        } catch { lateral = null; }
        return { unit, lateral };
      }).filter((item) => Number.isFinite(item.lateral));
    const left = peers.filter((item) => item.lateral < 0).sort((a, b) => b.lateral - a.lateral)[0];
    const right = peers.filter((item) => item.lateral > 0).sort((a, b) => a.lateral - b.lateral)[0];
    for (const [labelRu, item] of [["Соседнее отделение слева", left], ["Соседнее отделение справа", right]]) {
      if (!item) continue;
      markers.push({ id: item.unit.id, labelRu, nameRu: item.unit.name ?? item.unit.shortName ?? labelRu, position: deepClone(item.unit.position) });
    }
  }
  return { id: `captured_map_${commander.id}_t${turn}`, capturedAtTurn: turn, commanderUnitId: commander.id, commanderName: commander.name ?? commander.id, commanderEchelon: echelon, scopeEchelon: echelon === "platoon" ? "company" : "battalion", zones, markers };
}

/** Автоматический поиск трофейной станции после занятия позиции нейтрализованного противника. */
function captureRadiosAtOccupiedPositions(state, sink) {
  const events = [];
  const capturedSources = new Set(capturedRadioRefs(state).map((ref) => ref.holder[ref.key]?.sourceUnitId).filter(Boolean));
  const isNeutralized = (unit) => unit && (unit.destroyed === true || unit.captured === true || unit.surrendered === true
    || unit.neutralized === true || unit.alive === false || /destroyed|captured|surrender|neutrali|eliminated|уничтож|захв|плен|сда/i.test(String(unit.status ?? unit.state ?? ""))
    || (Array.isArray(unit.soldiers) && unit.soldiers.length > 0 && unit.soldiers.every((soldier) => soldier
      && (soldier.alive === false || soldier.dead === true || soldier.captured === true || soldier.statuses?.casualtyStatus === "dead"))));
  const enemies = (state.units || []).filter((u) => u && u.id && isNeutralized(u) && (!u.radioCaptureResolved || !u.commanderMapResolved) && !capturedSources.has(u.id));
  const friendlies = (state.units || []).filter((u) => u && u.id && unitAlive(u));
  for (const enemy of enemies) {
    const enemySide = sideGroup(enemy.side);
    const occupiers = friendlies.filter((unit) => sideGroup(unit.side) !== enemySide
      && unit.position && enemy.position
      && distanceMeters(unit.position, enemy.position) <= RADIO_POSITION_OCCUPATION_M);
    if (!occupiers.length) continue;
    const captor = occupiers.sort((a, b) => String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0)[0];
    const seed = `${state.seed ?? 1}|radio-occupation|${state.turn}|${enemy.id}|${captor.id}`;
    const event = { sourceUnitId: enemy.id, capturedByUnitId: captor.id, turn: state.turn };
    if (!enemy.radioCaptureResolved) {
      enemy.radioCaptureResolved = true;
      const radioRoll = createRng(seed + "|radio").next();
      event.radioRoll = r3(radioRoll);
      event.radioChance = RADIO_CAPTURE_CHANCE;
      if (radioRoll < RADIO_CAPTURE_CHANCE) {
        const radio = captureEnemyRadio(captor, enemy, { turn: state.turn, seed: seed + "|radio" });
        if (radio.ok) {
          radio.capturedCommanderEchelon = enemy.orbatEchelon ?? enemy.echelon ?? null;
          radio.capturedCommanderOrbat = enemy.orbatAffiliation ?? enemy.orbat ?? enemy.unitName ?? enemy.name ?? null;
          const prior = Array.isArray(captor.capturedRadio) ? captor.capturedRadio : captor.capturedRadio && typeof captor.capturedRadio === "object" ? [captor.capturedRadio] : [];
          captor.capturedRadio = [...prior, radio];
          event.radioCaptured = true;
          event.radioId = radio.id;
          addLog(state, "comms", { unitId: captor.id, side: captor.side, category: "трофейная связь", text: radio.logEntries?.[0]?.text ?? "Захвачена трофейная радиостанция.", details: event }, sink);
        } else {
          event.radioCaptured = false;
          event.radioFailureCode = radio.failureCode ?? null;
        }
      } else event.radioCaptured = false;
    }
    if (!enemy.commanderMapResolved) {
      enemy.commanderMapResolved = true;
      const mapRoll = createRng(seed + "|commander-map").next();
      event.mapRoll = r3(mapRoll);
      event.mapChance = COMMANDER_MAP_CAPTURE_CHANCE;
      const mapIntel = mapRoll < COMMANDER_MAP_CAPTURE_CHANCE ? buildCapturedCommanderMap(state, enemy, state.turn) : null;
      if (mapIntel) {
        const priorMaps = Array.isArray(captor.capturedMaps) ? captor.capturedMaps : [];
        captor.capturedMaps = [...priorMaps, mapIntel];
        event.mapCaptured = true;
        event.mapIntelId = mapIntel.id;
        addLog(state, "intel", { unitId: captor.id, side: captor.side, category: "трофейная карта", text: (captor.name ?? captor.id) + ": захвачена карта командира " + mapIntel.commanderEchelon + "-го эшелона — нанесены зоны " + mapIntel.zones.map((zone) => zone.labelRu).join(", ") + ".", details: event }, sink);
      } else {
        event.mapCaptured = false;
        event.mapFailureCode = mapRoll < COMMANDER_MAP_CAPTURE_CHANCE ? "map_data_unavailable" : "map_not_found";
      }
    }
    events.push(event);
  }
  return events;
}

/** Фаза 1 (дополнение): EMCON, NOCOMM / NOGNSS, knownState «последний доклад», выгрузка офлайн-буфера, трофейные рации. */
function integrateCommsState(state, sink) {
  const summary = { units: [], capturedRadios: [] };
  for (const u of state.units || []) {
    if (!u || !unitAlive(u)) continue;
    const prevNocomm = u.nocomm === true;
    const hadNocomm = typeof u.nocomm === "boolean";
    const entry = state.commsNetwork?.units?.[u.id] ?? null;
    let nocomm = entry && typeof entry.nocomm === "boolean" ? entry.nocomm : (u.comms?.status === "lost" && u.comms?.implicit === false);
    let reason = nocomm ? (entry?.nocommReason ?? (u.comms?.jammed ? "ew" : "range")) : null;
    if (nocomm && (u.emcon === true || u.radioSilence === true)) reason = "emcon";

    // Блок 4: EMCON по доктрине.
    const em = evaluateUnitEmcon(state, u, unitUnderFireFlag(u));
    if (em) {
      const wasBroken = u.emconState?.emconBroken === true;
      u.emconState = deepClone(em);
      u.emconActive = em.radioActive === false;
      if (em.radioActive === false) {
        nocomm = true;
        reason = "emcon";
        if (!u.emconLoggedSilent) {
          addLog(state, "comms", { unitId: u.id, side: u.side, category: "EMCON", text: (u.name ?? u.id) + ": " + em.reasonRu + " — радиосвязь не ведётся (NOCOMM, причина: EMCON)." }, sink);
          u.emconLoggedSilent = true;
        }
      } else {
        u.emconLoggedSilent = false;
      }
      if (em.emconBroken && !wasBroken) {
        u.emconBrokenTurn = state.turn;
        addLog(state, "comms", { unitId: u.id, side: u.side, category: "EMCON", text: (u.name ?? u.id) + ": под огнём — " + (em.emconBrokenReasonRu ?? "авто-снятие EMCON") + "." }, sink);
      }
    }

    u.nocomm = Boolean(nocomm);
    u.nocommReason = u.nocomm ? (reason ?? "range") : null;
    if (u.comms && typeof u.comms === "object") { u.comms.nocomm = u.nocomm; u.comms.nocommReason = u.nocommReason; }

    // NOGNSS.
    try {
      const g = evaluateGnssJamming(u, state.ewJammers || [], {});
      const prevGnss = u.nognss === true;
      u.nognss = Boolean(g.nognss);
      u.gnssNavErrorM = g.navErrorM ?? null;
      if (u.nognss && !prevGnss) {
        addLog(state, "comms", { unitId: u.id, side: u.side, category: "РЭБ", text: (u.name ?? u.id) + ": NOGNSS — спутниковая навигация подавлена средствами РЭБ (ошибка навигации ≈ " + Math.round(g.navErrorM ?? 0) + " м)." }, sink);
      }
    } catch {
      if (typeof u.nognss !== "boolean") u.nognss = false;
    }

    if (u.nocomm && (!hadNocomm || !prevNocomm)) {
      addLog(state, "comms", { unitId: u.id, side: u.side, category: "NOCOMM", text: (u.name ?? u.id) + ": NOCOMM — связи с КП нет (" + (NOCOMM_REASON_RU[u.nocommReason] ?? u.nocommReason) + "); последний доклад заморожен, новые контакты и оценки поражения копятся в офлайн-буфере." }, sink);
    } else if (!u.nocomm && hadNocomm && prevNocomm) {
      addLog(state, "comms", { unitId: u.id, side: u.side, category: "NOCOMM", text: (u.name ?? u.id) + ": связь с КП восстановлена — доклад обновлён." }, sink);
    }

    // knownState подразделения — снимок последнего доклада.
    if (!u.nocomm) {
      u.knownState = buildUnitReportSnapshot(u, state.turn);
    } else if (!u.knownState || typeof u.knownState !== "object") {
      u.knownState = buildUnitReportSnapshot(u, Math.max(0, state.turn - 1));
    }
    u.knownState.frozen = Boolean(u.nocomm);
    if (!Array.isArray(u.offlineIntelBuffer)) u.offlineIntelBuffer = [];

    const flushed = flushUnitOfflineIntel(state, u, sink);
    summary.units.push({ unitId: u.id, nocomm: u.nocomm, nocommReason: u.nocommReason, nognss: u.nognss, lastReportTurn: u.knownState?.lastReportTurn ?? null, flushed });
  }
  summary.capturedRadios = stepCapturedRadios(state, sink);
  if (summary.capturedRadios.length) state.lastCapturedRadioIntel = deepClone(summary.capturedRadios);
  return summary;
}

/** После боя: авто-снятие EMCON у подразделений, попавших под огонь на этом ходу. */
function breakEmconAfterCombat(state, sink) {
  for (const u of state.units || []) {
    if (!u || !unitAlive(u) || !unitUnderFireFlag(u)) continue;
    if (!u.emconState || u.emconState.radioActive !== false) continue;
    const em = evaluateUnitEmcon(state, u, true);
    if (!em || !em.emconBroken) continue;
    u.emconState = deepClone(em);
    u.emconActive = false;
    u.emconBrokenTurn = state.turn;
    u.emconLoggedSilent = false;
    addLog(state, "combat", { unitId: u.id, side: u.side, category: "EMCON", text: (u.name ?? u.id) + ": под огнём — " + (em.emconBrokenReasonRu ?? "авто-снятие EMCON") + "." }, sink);
  }
}

/**
 * Кто находится в машине в момент пожара.
 * Явный признак бойца (dismounted / mounted / inVehicle) важнее признака подразделения.
 * Если признаков нет, подразделение на технике считается находящимся в машине,
 * пока unit.dismounted !== true — то же правило, что у инженерных мин.
 */

/** Экипаж машины по должности (billetId): механик-водитель, наводчик-оператор, командир машины. */
const VEHICLE_CREW_BILLETS = new Set([
  "driver_mechanic", "gunner_operator", "vehicle_commander_bmp", "vehicle_commander_btr", "btr_driver",
]);

function isVehicleCrewSoldier(s) {
  const id = String(s?.billetId ?? s?.role ?? s?.crewRole ?? "");
  return VEHICLE_CREW_BILLETS.has(id);
}

function unitHasVehicleForMount(u) {
  return Boolean(vehicleProfileOf(u) || (u?.vehicle && u.vehicle !== u));
}

function setSoldierMountedFlag(s, mounted) {
  s.mounted = mounted;
  s.dismounted = !mounted;
  s.inVehicle = mounted;
}

function vehicleLostState(u) {
  if (!u) return false;
  if (u.vehicleLost === true) return true;
  const v = u.vehicle && u.vehicle !== u ? u.vehicle : null;
  if (v && v.destroyed === true) return true;
  for (const ds of [u.damageState, v?.damageState]) {
    if (ds && typeof ds === "object" && (ds.destroyed === true || (typeof ds.hullHp === "number" && ds.hullHp <= 0))) return true;
  }
  return false;
}

function pureVehicleUnit(u) {
  const soldiers = (u?.soldiers || []).filter(Boolean);
  if (!soldiers.length) return Boolean(vehicleProfileOf(u) || (u?.vehicle && u.vehicle !== u));
  return soldiers.every((s) => isVehicleCrewSoldier(s));
}

function dismountLivingSoldiers(u) {
  for (const s of u.soldiers || []) {
    if (!s || soldierDead(s)) continue;
    if (s.dismounted === true && s.mounted === false && s.inVehicle === false) continue;
    setSoldierMountedFlag(s, false);
  }
}

/**
 * Потеря или пожар машины: состояние машины отдельно, бойцы спешены.
 * Для отделения с десантом снимаются флаги unit.destroyed / combat.destroyed / alive=false,
 * если они выставлены из-за машины, а живые бойцы есть.
 */
function reconcileVehicleLoss(state) {
  for (const u of state.units || []) {
    if (!u) continue;
    const lost = vehicleLostState(u);
    const burning = [u.damageState, u.vehicle && u.vehicle !== u ? u.vehicle.damageState : null]
      .some((ds) => ds && ds.fire?.active === true);
    if (!lost && !burning) continue;
    if (lost) u.vehicleLost = true;
    // До шага пожара бойцы ещё внутри: спешивание после броска на выход, иначе пожар никого не заденет.
    if (!burning) {
      // Кто был в машине до спешивания — для разрешения последствий потери машины в конвейере восстановления.
      for (const s of u.soldiers || []) {
        if (s && !soldierDead(s) && soldierMountedInVehicle(s, u)) s.pendingVehicleLossResolution = true;
      }
      dismountLivingSoldiers(u);
    }
    if (!lost) continue;
    const living = (u.soldiers || []).some((s) => s && !soldierDead(s));
    if (!living || pureVehicleUnit(u)) continue;
    if (u.destroyed === true) u.destroyed = false;
    if (u.alive === false) u.alive = true;
    if (u.combat && typeof u.combat === "object" && u.combat.destroyed === true) u.combat.destroyed = false;
  }
}

function vehicleUnusableForMount(u) {
  if (!u || !unitHasVehicleForMount(u)) return false;
  const v = u.vehicle && u.vehicle !== u ? u.vehicle : null;
  for (const o of [u, v]) {
    if (!o) continue;
    if (o.destroyed === true) return true;
    if (typeof o.integrity === "number" && o.integrity <= 0) return true;
    const ds = o.damageState;
    if (ds && typeof ds === "object") {
      if (ds.destroyed === true || ds.fire?.active === true) return true;
      if (typeof ds.integrity === "number" && ds.integrity <= 0) return true;
      if (typeof ds.hullHp === "number" && ds.hullHp <= 0) return true;
    }
  }
  return false;
}

/**
 * dismount: пехота спешивается, экипаж остаётся в машине.
 * mount: все живые бойцы подразделения на технике считаются в машине.
 * В уничтоженную или горящую машину никто не садится.
 */
function applyMountIntent(u, intent) {
  if (!u || !unitHasVehicleForMount(u)) return;
  const unusable = vehicleUnusableForMount(u);
  for (const s of u.soldiers || []) {
    if (!s || soldierDead(s)) continue;
    if (unusable) {
      if (intent === "mount" || intent === "dismount") setSoldierMountedFlag(s, false);
    } else if (intent === "dismount") setSoldierMountedFlag(s, isVehicleCrewSoldier(s));
    else if (intent === "mount") setSoldierMountedFlag(s, true);
  }
  u.mountIntent = intent;
}

const DISMOUNT_ACTIONS = new Set(["hold", "defend", "assault", "attack", "ambush", "block", "dig_in", "attack_by_fire", "support_by_fire", "suppress"]);

function mountIntentOf(u, payload = null) {
  const p = payload && typeof payload === "object" ? payload : null;
  if (p && (p.dismount === true || p.type === "dismount" || p.action === "dismount")) return "dismount";
  if (p && (p.mount === true || p.type === "mount" || p.action === "mount" || p.type === "march")) return "mount";
  const act = u.tacticalAction;
  const typ = p?.type ?? p?.tacticalAction ?? p?.action;
  const assaulting = act === "assault" || act === "attack" || typ === "assault" || typ === "attack";
  if (assaulting) return "dismount";
  if (p && p.type === "move" && Array.isArray(p.waypoints) && p.waypoints.length) return "mount";
  if (u.dugIn === true || u.posture === "dug_in") return "dismount";
  if (DISMOUNT_ACTIONS.has(typ) || p?.digIn === true) return "dismount";
  if (u.route) return "mount";
  if (DISMOUNT_ACTIONS.has(act)) return "dismount";
  if (u.lastSopAction === "dig_in" && !u.route) return "dismount";
  if (u.route) return "mount";
  return null;
}

function syncMountIntent(u, payload = null) {
  const intent = mountIntentOf(u, payload);
  if (!intent) return;
  if (u.mountIntent === intent) {
    // Предыдущий приказ мог посадить бойцов до пожара или уничтожения машины.
    if (intent === "mount" && vehicleUnusableForMount(u)
        && (u.soldiers || []).some((s) => s && !soldierDead(s) && soldierMountedInVehicle(s, u))) {
      applyMountIntent(u, intent);
    }
    return;
  }
  applyMountIntent(u, intent);
}

/** Начальная посадка: оборона/засада в плане MDMP или уже окопавшееся подразделение — пехота спешена. */
function applyInitialMountPosture(state, options = {}) {
  const plans = options?.mdmpConfig?.plans ?? null;
  for (const u of state.units || []) {
    if (!u) continue;
    const side = sideGroup(u.side);
    const posture = plans?.[side]?.posture ?? u.scenarioPosture ?? null;
    const defensive = u.dugIn === true || u.posture === "dug_in" || u.tacticalAction === "defend"
      || posture === "defend" || posture === "ambush";
    if (defensive) applyMountIntent(u, "dismount");
  }
}

function soldierMountedInVehicle(s, unit) {
  if (!s) return false;
  if (s.dismounted === true || s.mounted === false || s.inVehicle === false) return false;
  if (s.mounted === true || s.inVehicle === true) return true;
  const hasVehicle = Boolean(vehicleProfileOf(unit) || (unit?.vehicle && unit.vehicle !== unit));
  if (!hasVehicle) return false;
  if (unit.dismounted === true || unit.mounted === false) return false;
  return true;
}

function placeDismountedBesideVehicle(s, unit, index) {
  s.dismounted = true;
  s.mounted = false;
  s.inVehicle = false;
  const anchor = unit?.position;
  if (!anchor || !Number.isFinite(anchor.lat) || !Number.isFinite(anchor.lon)) return;
  const dist = Number(vehicleFireCasualtyParams.bailOutOffsetM) || 8;
  const rad = ((index * 47) % 360) * Math.PI / 180;
  try {
    const p = offsetMeters(anchor, Math.sin(rad) * dist, Math.cos(rad) * dist);
    s.position = { lat: p.lat, lon: p.lon };
  } catch { /* позиция бойца может отсутствовать */ }
}

function pickWeighted(rng, weights) {
  const entries = Object.entries(weights || {});
  const total = entries.reduce((a, [, w]) => a + Math.max(0, Number(w) || 0), 0);
  let x = rng.next() * (total || 1);
  for (const [k, w] of entries) {
    x -= Math.max(0, Number(w) || 0);
    if (x <= 0) return k;
  }
  return entries.length ? entries[entries.length - 1][0] : "moderate";
}

function addFireWound(s, severity, turn) {
  if (!s.statuses || typeof s.statuses !== "object") s.statuses = {};
  if (!Array.isArray(s.statuses.wounds)) s.statuses.wounds = [];
  let wound;
  try {
    wound = inflictWound(s, { severity, location: "torso", woundType: "burn" });
  } catch {
    wound = { id: (s.id ?? "s") + "_w" + (s.statuses.wounds.length + 1), severity, woundLevel: severity, location: "torso", woundType: "burn" };
    s.statuses.wounds.push(wound);
  }
  wound.cause = "vehicle_fire";
  wound.turn = turn;
  return wound;
}

function killByVehicleFire(s, turn) {
  addFireWound(s, "severe", turn);
  s.alive = false;
  s.statuses.casualtyStatus = "dead";
  s.statuses.consciousness = "dead";
  s.combatCapable = false;
  s.deathCause = "vehicle_fire";
  s.deathTurn = turn;
  if (s.tccc && s.tccc.casualty) s.tccc.casualty.alive = false;
  refreshSoldierMedicalState(s);
}

/** Одно состояние повреждений на машину: при расхождении берётся горящее, иначе состояние подразделения. */
function canonicalVehicleDamageState(u) {
  const own = u?.damageState && typeof u.damageState === "object" ? u.damageState : null;
  const veh = u?.vehicle && u.vehicle !== u && u.vehicle.damageState && typeof u.vehicle.damageState === "object" ? u.vehicle.damageState : null;
  if (own && veh && own !== veh) {
    if (own.fire?.active === true) return own;
    if (veh.fire?.active === true) return veh;
    return own;
  }
  return own || veh;
}

/** Блок 5: вторичный пожар техники — шаг каждый ход для горящих машин. Каждое состояние повреждений шагает один раз. */
function stepVehicleFires(state, sink) {
  const out = [];
  const params = vehicleFireCasualtyParams;
  for (const u of state.units || []) {
    if (!u) continue;
    const ds0 = canonicalVehicleDamageState(u);
    if (!ds0 || ds0.fire?.active !== true) continue;
    const hadOwn = Boolean(u.damageState && typeof u.damageState === "object");
    const hadVeh = Boolean(u.vehicle && u.vehicle !== u && u.vehicle.damageState && typeof u.vehicle.damageState === "object");
    if (hadOwn) u.damageState = ds0;
    if (hadVeh) u.vehicle.damageState = ds0;
    const label = u.name ?? u.id;
    let res;
    try {
      res = stepVehicleFireTurn(ds0, {
        dtMinutes: state.turnDurationMin,
        seed: String(state.seed ?? 1) + "|vehicle-fire|" + (u.id ?? "") + "|" + state.turn,
        crew: crewRecordsForDamage(u, ds0) ?? u.crew,
        crewTrainingScore: ds0.crewTrainingScore ?? u.crewTrainingScore,
        firefighting: u.firefighting ?? (hadVeh ? u.vehicle.firefighting : undefined),
      });
    } catch {
      continue;
    }
    const next = res.state;
    if (hadOwn) u.damageState = next;
    if (hadVeh) u.vehicle.damageState = next;
    if (!hadOwn && !hadVeh) u.damageState = next;
    for (const line of res.logEntries || []) {
      addLog(state, "combat", { unitId: u.id, side: u.side, category: "пожар техники", text: typeof line === "string" ? line : line.text }, sink);
    }
    const destroyed = next.destroyed === true || next.hullHp <= 0;
    const intensity = Number(next.fire?.intensity ?? ds0.fire?.intensity ?? 0);
    const threshold = Number(params.catastrophicIntensityThreshold ?? 70);
    const catastrophic = destroyed || intensity >= threshold || next.cookOff === true || ds0.cookOff === true;
    const dist = catastrophic ? params.catastrophic : params.slow;
    let crewCasualties = 0;
    let escaped = 0;
    let wounded = 0;
    let killed = 0;
    const mounted = (u.soldiers || []).filter((s) => s && !soldierDead(s) && soldierMountedInVehicle(s, u));
    mounted.forEach((s, index) => {
      const rng = createRng(String(state.seed ?? 1) + "|vehicle-fire-bail|" + (u.id ?? "") + "|" + (s.id ?? index) + "|" + state.turn);
      const roll = rng.next();
      const pUnhurt = Math.max(0, Number(dist.escapedUnhurt) || 0);
      const pWounded = Math.max(0, Number(dist.escapedWounded) || 0);
      if (roll < pUnhurt) {
        placeDismountedBesideVehicle(s, u, index);
        escaped += 1;
      } else if (roll < pUnhurt + pWounded) {
        const sevTable = catastrophic ? params.woundSeverity.catastrophic : params.woundSeverity.slow;
        addFireWound(s, pickWeighted(rng, sevTable), state.turn);
        placeDismountedBesideVehicle(s, u, index);
        escaped += 1;
        wounded += 1;
        crewCasualties += 1;
      } else {
        killByVehicleFire(s, state.turn);
        killed += 1;
        crewCasualties += 1;
      }
    });
    if (destroyed) {
      u.vehicleLost = true;
      if (u.vehicle && u.vehicle !== u) u.vehicle.destroyed = true;
      addLog(state, "combat", { unitId: u.id, side: u.side, category: "пожар техники", text: "«" + label + "»: машина уничтожена пожаром." }, sink);
    }
    if (mounted.length) {
      addLog(state, "combat", {
        unitId: u.id, side: u.side, category: "пожар техники",
        text: "«" + label + "»: пожар " + (catastrophic ? "катастрофический" : "медленный") + " — в машине было " + mounted.length + ", покинули машину " + escaped + " (из них ранены " + wounded + "), погибли " + killed + ".",
        details: { fireKind: catastrophic ? "catastrophic" : "slow", mounted: mounted.length, escaped, wounded, killed, destroyed },
      }, sink);
    }
    if (!destroyed && next.fire?.active && intensity >= Number(params.ongoingBurn?.intensityThreshold ?? 70)) {
      let burns = 0;
      for (const s of u.soldiers || []) {
        if (!s || soldierDead(s) || !soldierMountedInVehicle(s, u)) continue;
        const rng = createRng(String(state.seed ?? 1) + "|crew-fire|" + (u.id ?? "") + "|" + (s.id ?? "") + "|" + state.turn);
        if (rng.next() < Number(params.ongoingBurn?.moderateWoundChance ?? 0.15)) {
          addFireWound(s, "moderate", state.turn);
          burns += 1;
          crewCasualties += 1;
        }
      }
      if (burns) {
        addLog(state, "combat", { unitId: u.id, side: u.side, category: "пожар техники", text: "«" + label + "»: сильный пожар — ожоги у членов экипажа: " + burns + "." }, sink);
      }
    }
    out.push({
      unitId: u.id,
      stillBurning: Boolean(next.fire?.active),
      extinguished: Boolean(res.extinguished),
      localized: Boolean(res.localized),
      intensity: next.fire?.intensity ?? 0,
      hullHp: next.hullHp,
      destroyed,
      crewCasualties,
      escaped,
      wounded,
      killed,
      fireKind: catastrophic ? "catastrophic" : "slow",
    });
  }
  return out;
}

function oodaRequestedFor(state, options, a, b) {
  return options?.useOodaInitiative === true || state?.useOodaInitiative === true || a?.useOodaInitiative === true || b?.useOodaInitiative === true;
}

function knownContactForTarget(state, observerSide, targetUnit) {
  const g = sideGroup(observerSide);
  if (!g || !targetUnit) return null;
  const tid = targetUnit.id;
  const view = state?.intelViews?.[g] ?? null;
  if (view && Array.isArray(view.enemyContacts)) {
    const c = view.enemyContacts.find((x) => x && (x.targetId === tid || x.unitId === tid || x.contactId === tid || x.id === tid));
    if (c) {
      const lvl = c.contactLevel ?? c.level ?? "suspected";
      return { contactLevel: lvl, confirmedHostile: lvl === "identified", affiliation: lvl === "identified" ? "hostile" : "unknown", raw: c };
    }
  }
  const rec = state?.intel?.contacts?.[g]?.[tid] ?? null;
  if (rec && !rec.expired) {
    const lvl = rec.level ?? rec.contactLevel ?? "suspected";
    return { contactLevel: lvl, confirmedHostile: lvl === "identified", affiliation: lvl === "identified" ? "hostile" : "unknown", raw: rec };
  }
  // Если FOW уже выполнялся (обновлялся intel или построена intelView стороны), но цели среди контактов нет — контакт не подтверждён.
  const fowRanForSide = state?.fowEnabled !== false && (
    Boolean(state?.intelViews?.[g]) ||
    (typeof state?.intel?.turn === "number" && state.intel.turn > 0) ||
    Boolean(state?.intel?.contacts?.[g] && Object.keys(state.intel.contacts[g]).length > 0)
  );
  if (fowRanForSide) {
    return { contactLevel: "suspected", confirmedHostile: false, affiliation: "unknown", raw: null };
  }
  // Fallback только для изолированных состояний, где FOW никогда не запускался.
  return { contactLevel: "identified", confirmedHostile: true, affiliation: "hostile", raw: null };
}

function classifyTargetClassForWra(targetUnit) {
  const vp = vehicleProfileOf(targetUnit);
  if (vp) return mapVehicleProfileToWraClass(vp);
  const sz = String(targetUnit?.sizeClass ?? "").toLowerCase();
  if (sz === "tank") return "tank";
  if (sz === "afv") return "ifv_apc";
  if (sz === "light_vehicle") return "truck_soft";
  const role = String(targetUnit?.role ?? targetUnit?.type ?? targetUnit?.class ?? "").toLowerCase();
  if (/tank/.test(role)) return "tank";
  if (/ifv|apc|afv|bmp|btr/.test(role)) return "ifv_apc";
  if (/radar|atgm|птрк|рлс/.test(role)) return "radar_atgm";
  if (/truck|soft|medevac|supply|логист/.test(role)) return "truck_soft";
  return "infantry_cover";
}

function mapWeaponToWraType(weaponId) {
  const id = String(weaponId || "").toLowerCase();
  if (/javelin|stugna|kornet|konkurs|fagot|tow|nlaw|atgm|птур/.test(id)) return "atgm";
  if (/rpg|at4|carl|panzerfaust|ршг|рпг/.test(id)) return "rpg";
  if (/2a42|2a72|bushmaster|autocannon|30mm|25mm|23mm/.test(id)) return "autocannon";
  if (/mortar|мином/.test(id)) return "mortar";
  const wp = weaponProfile(weaponId);
  if (wp?.guided) return "atgm";
  if (wp?.kind === "anti_armor") return "rpg";
  if (wp?.kind === "autocannon") return "autocannon";
  return "small_arms";
}

function isExplicitPlayerOrder(unit, targetUnit, explicit) {
  if (!unit || !targetUnit || !unit.fireTargetId || unit.fireTargetId !== targetUnit.id) return false;
  return Boolean((explicit && unit.fireTargetSource === "player") || unit.fireManualOverride === true);
}

function mapVehicleProfileToWraClass(vp) {
  if (!vp) return null;
  if (/tank|t64|t72|t80|t90|leopard|abrams/i.test(vp)) return "tank";
  if (/bmp|btr|bradley|stryker|ifv|apc|mtlb|m113/i.test(vp)) return "ifv_apc";
  if (/radar|sam|atgm|spg|mlrs/i.test(vp)) return "radar_atgm";
  return "truck_soft";
}

/** Класс цели для WRA и ранжирования строго по Known (неопознанный контакт -> "unknown", имя подразделения не используется). */
function classifyKnownTargetClassForWra(state, observerSide, targetUnit, knownContactOverride = null) {
  const kc = knownContactOverride ?? knownContactForTarget(state, observerSide, targetUnit);
  if (!kc) return "unknown";
  const lvl = kc.contactLevel ?? kc.level ?? "suspected";
  if (lvl !== "identified") return "unknown";
  const raw = kc.raw !== undefined ? kc.raw : kc;
  if (!raw) {
    return targetUnit ? classifyTargetClassForWra(targetUnit) : "unknown";
  }
  const repType = String(raw.reportedType ?? raw.type ?? "").trim();
  const repTypeLower = repType.toLowerCase();
  if (repType && repTypeLower !== "vehicle" && repTypeLower !== "armored" && repTypeLower !== "static") {
    const vp = vehicleProfileOf({ profileId: repType });
    if (vp) return mapVehicleProfileToWraClass(vp);
    if (repTypeLower === "tank" || /^(t64|t72|t80|t90|leopard|abrams)/.test(repTypeLower)) return "tank";
    if (/^(ifv|apc|afv|bmp|btr|bradley|stryker|mtlb|m113)/.test(repTypeLower)) return "ifv_apc";
    if (/^(radar|atgm|sam_launcher|spg|mlrs|pzr)/.test(repTypeLower)) return "radar_atgm";
    if (/^(truck|light_vehicle|soft_vehicle|medevac|supply)/.test(repTypeLower)) return "truck_soft";
    if (repTypeLower === "infantry" || /^(squad|platoon|rifle)/.test(repTypeLower)) return "infantry_cover";
  }
  const sz = String(raw.reportedSizeClass ?? raw.sizeClass ?? "").trim().toLowerCase();
  if (sz === "tank") return "tank";
  if (sz === "afv") return "ifv_apc";
  if (sz === "light_vehicle") return "truck_soft";
  if (sz === "infantry") return "infantry_cover";
  const broad = String(raw.reportedClass ?? raw.class ?? "").trim().toLowerCase();
  if (broad === "armored") return "ifv_apc";
  if (broad === "vehicle") return "truck_soft";
  if (broad === "infantry") return "infantry_cover";
  return targetUnit ? classifyTargetClassForWra(targetUnit) : "unknown";
}

/** Проверка ROE перед огнём по Known-уровню контакта. Возвращает null, если доктрина не задана. */
function roeCheckForFire(state, unit, target, commanded) {
  const doc = effectiveDoctrineFor(state, unit);
  if (!doc) return null;
  const kc = knownContactForTarget(state, unit.side, target);
  const contact = {
    affiliation: kc?.affiliation ?? "unknown",
    confirmedHostile: kc?.confirmedHostile === true,
    contactLevel: kc?.contactLevel ?? "suspected",
    targetId: target?.id ?? null,
    trueSide: target?.side ?? null,
  };
  try {
    return canEngageByRoe(doc, contact, { directOrder: commanded === true, shooterSide: unit.side });
  } catch {
    return null;
  }
}

function wraCheckForUnitVsTarget(state, unit, target, distM, knownContactOverride = null) {
  const doc = effectiveDoctrineFor(state, unit);
  if (!doc) return { allowed: true, reasonRu: null };
  const targetClass = classifyKnownTargetClassForWra(state, unit.side, target, knownContactOverride);
  if (targetClass === "unknown") return { allowed: true, reasonRu: null, targetClass: "unknown" };
  const shInfo = inspectUnitShootersReadOnly(unit);
  if (!shInfo.readyWeapons || shInfo.readyWeapons.length === 0) return { allowed: true, reasonRu: null };
  let lastReason = null;
  for (const rw of shInfo.readyWeapons) {
    const wType = mapWeaponToWraType(rw.weaponId);
    const wp = weaponProfile(rw.weaponId);
    try {
      const res = evaluateWra(doc, { type: wType, maxRangeM: wp.maxRangeM, minRangeM: wp.minRangeM ?? 0 }, targetClass, distM, {
        ammoAvailable: rw.ammo,
        weaponMaxRangeM: wp.maxRangeM,
        weaponMinRangeM: wp.minRangeM ?? 0,
      });
      if (res.allowed) return { allowed: true, reasonRu: null, weaponId: rw.weaponId, wra: res };
      lastReason = res.reasonRu || "Запрет WRA";
    } catch { /* ignore */ }
  }
  return { allowed: false, reasonRu: lastReason || "Ограничение WRA для доступного вооружения" };
}

function bearingDegBetween(from, to) {
  const a = posOf(from);
  const b = posOf(to);
  if (!a || !b) return null;
  const de = (b.eastingM ?? 0) - (a.eastingM ?? 0);
  const dn = (b.northingM ?? 0) - (a.northingM ?? 0);
  if (de === 0 && dn === 0) return 0;
  return ((Math.atan2(de, dn) * 180) / Math.PI + 360) % 360;
}

function isInFireSector(from, to, sector) {
  if (!sector || typeof sector !== "object") return true;
  const brg = bearingDegBetween(from, to);
  if (brg === null) return true;
  if (typeof sector.azimuthDeg === "number" && typeof sector.widthDeg === "number") {
    const half = Math.max(0, sector.widthDeg) / 2;
    const diff = Math.abs((((brg - sector.azimuthDeg) % 360) + 540) % 360 - 180);
    return diff <= half + 1e-9;
  }
  if (typeof sector.fromDeg === "number" && typeof sector.toDeg === "number") {
    const fromA = ((sector.fromDeg % 360) + 360) % 360;
    const toA = ((sector.toDeg % 360) + 360) % 360;
    return fromA <= toA ? (brg >= fromA && brg <= toA) : (brg >= fromA || brg <= toA);
  }
  return true;
}

function pickAutoFireTarget(state, unit) {
  const cands = [];
  const sector = unit?.fireSector && typeof unit.fireSector === "object" ? unit.fireSector : null;
  for (const id of unit.detectedEnemyIds || []) {
    const e = findUnit(state, id);
    if (!e || !unitAlive(e) || sideGroup(e.side) === sideGroup(unit.side)) continue;
    if (sector && !isInFireSector(unit.position, e.position, sector)) continue;
    cands.push({ e, d: distanceMeters(unit.position, e.position) });
  }
  if (!cands.length) return null;
  const doc = effectiveDoctrineFor(state, unit);
  if (!doc) {
    cands.sort((a, b) => a.d - b.d);
    return cands[0];
  }
  try {
    const descriptors = cands.map(({ e, d }) => {
      const kc = knownContactForTarget(state, unit.side, e);
      const tc = classifyKnownTargetClassForWra(state, unit.side, e, kc);
      return {
        id: e.id,
        targetClass: tc,
        ambiguous: tc === "unknown",
        distanceM: d,
        unit: e,
      };
    });
    const ranked = rankTargetsByPriority(doc, descriptors, { shooterPos: unit.position });
    if (Array.isArray(ranked) && ranked.length > 0) {
      const topId = ranked[0].id ?? ranked[0].target?.id;
      const hit = cands.find((c) => c.e.id === topId);
      if (hit) return hit;
    }
  } catch { /* fallback */ }
  cands.sort((a, b) => a.d - b.d);
  return cands[0];
}

function hqListFor(state, side) {
  const g = sideGroup(side);
  const list = [];
  for (const h of state.hq || []) if (h && sideGroup(h.side) === g && h.position) list.push(h);
  for (const u of state.units || []) if (u && u.isHq && sideGroup(u.side) === g && unitAlive(u)) list.push(u);
  return list;
}

// ------------------------------------------------------------------ Фаза 1: Связь и РЭБ

function phaseComms(state, sink, terrainEnv) {
  const out = [];
  const prevByUnit = new Map();
  for (const u of state.units) {
    if (u) prevByUnit.set(u.id, u.comms?.status ?? "linked");
  }

  let commsState = null;
  try {
    commsState = evaluateStateComms(
      state,
      { elevationAt: terrainEnv ? (a, b) => terrainEnv.elevationAt(a, b) : undefined, terrain: state.terrain ?? undefined, jammers: state.ewJammers || [] },
      { turn: state.turn, previous: state.commsNetwork ?? null },
    );
  } catch {
    commsState = null;
  }

  if (commsState) {
    state.commsNetwork = deepClone({ ...commsState, logEntries: [] });
  }

  for (const u of state.units) {
    if (!unitAlive(u)) continue;
    const prev = prevByUnit.get(u.id) ?? "linked";
    const manualComms = u.comms?.manualOverride === true ? { ...u.comms } : null;
    const e = commsState?.units?.[u.id] ?? null;
    let next;
    if (e) {
      const compatStatus = e.status === "ok" ? "linked" : e.status;
      next = {
        status: compatStatus,
        linkStatus: e.status,
        linked: e.status !== "lost",
        hqId: e.hqId ?? null,
        distanceM: e.directDistanceM != null ? r1(e.directDistanceM) : null,
        implicit: Boolean(e.implicit),
        quality: e.quality ?? (e.status === "lost" ? 0 : 1),
        route: Array.isArray(e.route) ? [...e.route] : [],
        hops: e.hops ?? 0,
        relayed: Boolean(e.relayed),
        jammed: Boolean(e.jammed),
        radioId: e.radioId ?? null,
        reportDelayTurns: e.reportDelayTurns ?? 0,
      };
    } else {
      const hqs = hqListFor(state, u.side).filter((h) => h.id !== u.id);
      if (!hqs.length) {
        next = { status: "linked", linkStatus: "ok", linked: true, hqId: null, distanceM: null, implicit: true, quality: 1, route: [], hops: 0, relayed: false, jammed: false, reportDelayTurns: 0 };
      } else {
        let best = null;
        for (const h of hqs) {
          const d = distanceMeters(u.position, h.position);
          if (!best || d < best.d) best = { h, d };
        }
        const range = hqs.find((h) => h === best.h)?.radioRangeM ?? COMMS_RANGE_M.radio;
        const st = best.d <= range ? "linked" : best.d <= range * (COMMS_RANGE_M.degraded / COMMS_RANGE_M.radio) ? "degraded" : "lost";
        next = { status: st, linkStatus: st === "linked" ? "ok" : st, linked: st !== "lost", hqId: best.h.id ?? null, distanceM: r1(best.d), implicit: false, quality: st === "lost" ? 0 : 1, route: [], hops: 1, relayed: false, jammed: false, reportDelayTurns: st === "degraded" ? 1 : st === "lost" ? null : 0 };
      }
    }
    const vehCommsMod = (u.damageState || u.vehicle?.damageState) ? getVehicleComponentModifiers(u) : null;
    if (vehCommsMod && !manualComms) {
      if (vehCommsMod.commsStatus === "destroyed") {
        next = {
          ...next,
          status: "lost",
          linkStatus: "lost",
          linked: false,
          implicit: false,
          quality: 0,
          reportDelayTurns: null,
          vehicleCommsDamaged: "destroyed",
        };
        if (state.commsNetwork?.units) {
          state.commsNetwork.units[u.id] = {
            ...(state.commsNetwork.units[u.id] || {}),
            status: "lost",
            linked: false,
            nocomm: true,
            reportDelayTurns: null,
          };
        }
      } else if (vehCommsMod.commsStatus === "damaged" && next.status !== "lost") {
        const delay = Math.max(next.reportDelayTurns ?? 0, 1);
        next = {
          ...next,
          status: "degraded",
          linkStatus: "degraded",
          linked: true,
          implicit: false,
          quality: Math.min(next.quality ?? 0.5, 0.5),
          reportDelayTurns: delay,
          vehicleCommsDamaged: "damaged",
        };
        if (state.commsNetwork?.units) {
          state.commsNetwork.units[u.id] = {
            ...(state.commsNetwork.units[u.id] || {}),
            status: "degraded",
            linked: true,
            nocomm: false,
            reportDelayTurns: delay,
          };
        }
      }
    }
    if (manualComms) {
      const rawManual = manualComms.status === "lost" || manualComms.status === "degraded" ? manualComms.status : (manualComms.status === "ok" ? "ok" : "linked");
      const linkSt = rawManual === "linked" ? "ok" : rawManual;
      next = {
        ...next,
        status: rawManual,
        linkStatus: linkSt,
        linked: rawManual !== "lost",
        implicit: false,
        manualOverride: true,
        quality: rawManual === "lost" ? 0 : (rawManual === "degraded" ? Math.min(next.quality ?? 0.5, 0.5) : 1),
      };
      if (state.commsNetwork?.units) {
        state.commsNetwork.units[u.id] = {
          ...(state.commsNetwork.units[u.id] || {}),
          status: linkSt,
          linked: rawManual !== "lost",
          nocomm: rawManual === "lost",
          manualOverride: true,
        };
      }
    }
    u.comms = next;
    out.push({ unitId: u.id, status: next.status, linkStatus: next.linkStatus, distanceM: next.distanceM, jammed: next.jammed, relayed: next.relayed, reportDelayTurns: next.reportDelayTurns });
    if (prev !== next.status) {
      const ru = { linked: "устойчивая", degraded: "неустойчивая", lost: "потеряна" };
      const jamSuffix = next.jammed ? " [РЭБ]" : "";
      addLog(state, "comms", {
        unitId: u.id, side: u.side, category: "связь",
        text: (u.name ?? u.id) + ": связь с КП — " + ru[next.status] + jamSuffix + (next.distanceM != null ? " (" + Math.round(next.distanceM) + " м до КП)" : "") + ".",
        details: { from: prev, to: next.status, jammed: next.jammed, relayed: next.relayed },
      }, sink);
      if (next.status === "lost") {
        recordAar(state, {
          type: "comms_lost",
          side: u.side,
          unitId: u.id,
          position: u.position,
          cause: next.jammed ? "Подавление канала средствами РЭБ" : "Выход за пределы дальности / радиотень",
          effect: "Подразделение " + (u.name ?? u.id) + " потеряло связь с КП",
        });
      } else if (prev === "lost") {
        recordAar(state, {
          type: "comms_restored",
          side: u.side,
          unitId: u.id,
          position: u.position,
          effect: "Связь подразделения " + (u.name ?? u.id) + " с КП восстановлена",
        });
      }
    }
  }

  // Задержка донесений (Actual vs Known).
  try {
    for (const u of state.units) {
      if (!unitAlive(u)) continue;
      enqueueReport(state.commsReports, u, state.commsNetwork ?? u.comms, state.turn);
    }
    deliverDueReports(state.commsReports, state.turn, state.commsNetwork);
    state.knownState = buildKnownStateSnapshot(state.commsReports, state, state.turn);
  } catch {
    // Безопасный пропуск при неполных тестовых объектах.
  }

  // Связь и донесения: EMCON, NOCOMM / NOGNSS, «последний доклад», офлайн-буфер, трофейные рации.
  try {
    state.lastCommsState = integrateCommsState(state, sink);
  } catch {
    // Безопасный пропуск.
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


// ------------------------------------------------------------------ Переправы (src/engineering_crossings.js)

const CROSSING_ORDER_TYPE = "crossing";
const CROSSING_APPROACH_M = 40;

function crossingList(state) {
  const list = state?.engineering?.crossings;
  return Array.isArray(list) ? list.filter(Boolean) : [];
}

function terrainHasMapCrossings(terrain) {
  if (!terrain || typeof terrain !== "object") return false;
  return [terrain.bridges, terrain.fords, terrain.crossings, terrain.waterCrossings, terrain.water?.crossings]
    .some((list) => Array.isArray(list) && list.length > 0);
}

function explicitMapCrossingTerrain(state, options = {}) {
  const battle = battleTerrainEnvFor(state);
  if (battle) return battle;
  if (state?.terrainEnv && typeof state.terrainEnv === "object") return state.terrainEnv;
  if (terrainHasMapCrossings(state?.terrain)) return state.terrain;
  if (terrainHasMapCrossings(state?.scene)) return state.scene;
  if (options?.terrainEnv && state?.terrainRequest && typeof options.terrainEnv === "object") return options.terrainEnv;
  return null;
}

function stateHasMapCrossingData(state, terrain) {
  if (state?.engineering?.mapCrossingBaseline && typeof state.engineering.mapCrossingBaseline === "object") return true;
  if (Array.isArray(state?.waterCrossings) && state.waterCrossings.length) return true;
  if (Array.isArray(state?.water?.crossings) && state.water.crossings.length) return true;
  return terrainHasMapCrossings(terrain) || terrainHasMapCrossings(state?.scene) || terrainHasMapCrossings(state?.terrain);
}

function initMapCrossingsIfPresent(state, terrain) {
  if (!state || typeof state !== "object") return [];
  if (!stateHasMapCrossingData(state, terrain)) return [];
  try {
    return initMapCrossings(state, terrain ? { terrainEnv: terrain } : {});
  } catch {
    return [];
  }
}

function mapCrossingTerrainOpts(state, options = {}) {
  const terrain = explicitMapCrossingTerrain(state, options);
  return terrain ? { terrainEnv: terrain } : {};
}

function actualMapCrossings(state, options = {}) {
  if (!stateHasMapCrossingData(state, explicitMapCrossingTerrain(state, options))) return [];
  try {
    return getActualCrossings(state, mapCrossingTerrainOpts(state, options))
      .filter((c) => c && c.origin === "map");
  } catch {
    return [];
  }
}

function knownMapCrossingsForSide(state, side, options = {}) {
  if (!stateHasMapCrossingData(state, explicitMapCrossingTerrain(state, options))) return [];
  try {
    return getKnownCrossingsForSide(state, side, mapCrossingTerrainOpts(state, options))
      .filter((c) => c && c.origin === "map");
  } catch {
    return [];
  }
}

function mapCrossingImpassable(c) {
  if (!c) return false;
  if (c.status === "destroyed" || c.status === "removed" || c.status === "dismantled") return true;
  return Number.isFinite(c.hp) && c.hp <= 0;
}

function placeUnitAtBank(unit, bank) {
  if (!unit || !bank) return;
  unit.position = { lat: bank.lat, lon: bank.lon };
  if (bank.mgrs) unit.mgrs = bank.mgrs;
}

function truncateRouteAtBank(unit, bank) {
  if (!unit?.route || !bank) {
    if (unit) unit.route = null;
    return;
  }
  const point = { lat: bank.lat, lon: bank.lon };
  if (Array.isArray(unit.route.points)) unit.route.points = [point];
  if (unit.route.maneuverRoute && Array.isArray(unit.route.maneuverRoute.points)) {
    unit.route.maneuverRoute.points = [point];
    unit.route.maneuverRoute.remainingM = 0;
  }
  unit.route = null;
  unit.etaMin = 0;
  unit.etaTurns = 0;
}

function stopUnitAtImpassableMapCrossing(state, unit, before, after, sink) {
  if (!unit || !before || !after) return false;
  const maps = actualMapCrossings(state);
  if (!maps.length) return false;
  const actual = maps.map((c) => (Number.isFinite(c.hp) && c.hp <= 0 && !isCrossingImpassable(c) ? { ...c, destroyed: true } : c));
  const hit = findFirstImpassableCrossing([before, after], actual, { state, ...mapCrossingTerrainOpts(state) });
  if (!hit) return false;
  const c = maps.find((x) => String(x.id) === String(hit.crossingId));
  if (!c || !hit.stopPoint) return false;
  const bank = posOf(hit.stopPoint, before) ?? crossingAnchorLatLon({ position: hit.stopPoint }, state);
  placeUnitAtBank(unit, bank);
  truncateRouteAtBank(unit, bank);
  const status = ["destroyed", "removed"].includes(c.status) ? c.status : "destroyed";
  setKnownMapCrossing(state, sideGroup(unit.side) ?? unit.side, c.id, {
    status,
    ...(Number.isFinite(state.turn) && state.turn >= 0 ? { turn: state.turn } : {}),
    ...mapCrossingTerrainOpts(state),
  });
  addLog(state, "movement", {
    unitId: unit.id,
    side: unit.side,
    category: "переправа",
    text: (unit.name ?? unit.id) + ": остановлено у ближнего берега — переправа «" + (c.labelRu ?? c.id) + "» разрушена или непроходима.",
    details: { crossingId: c.id, status: c.status ?? null, bank: { lat: bank.lat, lon: bank.lon } },
  }, sink);
  return true;
}

function crossingStatusRu(status) {
  return ({
    ready: "исправна",
    damaged: "повреждена",
    destroyed: "разрушена",
    repaired: "восстановлена",
    building: "строится",
    dismantled: "разобрана",
    removed: "отсутствует",
  })[status] ?? String(status ?? "неизвестно");
}

function logMapCrossingChange(state, sink, change) {
  const label = change?.crossing?.labelRu ?? change?.crossingId ?? "переправа";
  addLog(state, "combat", {
    category: "переправа",
    text: "Переправа «" + label + "»: состояние изменилось с «" + crossingStatusRu(change?.previousStatus) + "» на «" + crossingStatusRu(change?.status) + "».",
    details: { crossingId: change?.crossingId ?? null, previousStatus: change?.previousStatus ?? null, status: change?.status ?? null },
  }, sink);
}

function applyKnownMapCrossingsToPlanEnv(state, unit, env) {
  const side = sideGroup(unit?.side);
  if (!side) return env;
  if (!stateHasMapCrossingData(state, explicitMapCrossingTerrain(state))) return env;
  const known = knownMapCrossingsForSide(state, side);
  return {
    ...env,
    crossings: [],
    bridges: [],
    fords: [],
    side,
    crossingView: known,
  };
}


function crossingAnchorLatLon(crossing, state) {
  const p = crossing?.position ?? (Array.isArray(crossing?.polyline) && crossing.polyline.length ? crossing.polyline[Math.floor(crossing.polyline.length / 2)] : null);
  if (!p) return null;
  const d = posOf(p);
  if (d) return d;
  try {
    const r = resolveCrossingPoint(p, state);
    if (r && typeof r.lat === "number") return r;
    if (r && Number.isInteger(r.zone)) {
      const ll = describePosition({ zone: r.zone, hemisphere: r.hemisphere, eastingM: r.eastingM, northingM: r.northingM });
      return { lat: ll.lat, lon: ll.lon };
    }
  } catch { /* нет координат */ }
  return null;
}

function routePointsOf(unit) {
  const mr = unit?.route?.maneuverRoute;
  const pts = Array.isArray(mr?.points) ? mr.points : (Array.isArray(unit?.route?.points) ? unit.route.points : []);
  return pts;
}

function pointNearCrossing(point, anchor, radiusM) {
  if (!point || !anchor) return false;
  try { return distanceMeters(point, anchor) <= radiusM; } catch { return false; }
}

function distPointToSegmentM(p, a, b) {
  const pa = posOf(p), aa = posOf(a), bb = posOf(b);
  if (!pa || !aa || !bb) return Infinity;
  const lat0 = pa.lat * Math.PI / 180;
  const mx = 111320 * Math.cos(lat0);
  const my = 110540;
  const ax = (aa.lon - pa.lon) * mx, ay = (aa.lat - pa.lat) * my;
  const bx = (bb.lon - pa.lon) * mx, by = (bb.lat - pa.lat) * my;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
}

function routeUsesCrossing(unit, crossing, state) {
  const anchor = crossingAnchorLatLon(crossing, state);
  if (!anchor) return false;
  const radius = Math.max(CROSSING_APPROACH_M, (crossing.widthM ?? 20) * 0.75);
  const used = unit?.route?.maneuverRoute?.usedCrossings;
  if (Array.isArray(used) && used.some((c) => c && c.id === crossing.id)) return true;
  const pts = [unit?.position, ...routePointsOf(unit)].filter(Boolean);
  if (pts.some((p) => pointNearCrossing(p, anchor, radius))) return true;
  for (let i = 0; i + 1 < pts.length; i++) {
    if (distPointToSegmentM(anchor, pts[i], pts[i + 1]) <= radius) return true;
  }
  return false;
}

function crossingReachM(state, unit) {
  const mr = unit?.route?.maneuverRoute;
  const speed = Number(mr?.effectiveSpeedMps) || (mr?.etaSec > 0 ? mr.distanceM / mr.etaSec : 0);
  const minutes = Number(state?.turnDurationMin) || 10;
  const travel = speed > 0 ? speed * minutes * 60 : 400;
  return Math.max(CROSSING_APPROACH_M, travel);
}

function unitReachesCrossingThisTurn(state, unit, crossing) {
  const anchor = crossingAnchorLatLon(crossing, state);
  if (!anchor || !unit?.position) return false;
  const radius = Math.max(CROSSING_APPROACH_M, (crossing.widthM ?? 20) * 0.75);
  if (pointNearCrossing(unit.position, anchor, radius)) return true;
  let dist;
  try { dist = distanceMeters(unit.position, anchor); } catch { return false; }
  if (dist > crossingReachM(state, unit) + radius) return false;
  const pts = [unit.position, ...routePointsOf(unit)].filter(Boolean);
  for (let i = 0; i + 1 < pts.length; i++) {
    if (distPointToSegmentM(anchor, pts[i], pts[i + 1]) <= radius) return true;
  }
  return false;
}

function crossingMoverClass(unit) {
  const cls = moverClass(unit);
  if (cls === "infantry") return "foot";
  return cls;
}

function holdUnitAtCrossing(state, unit, crossing, sink) {
  const est = getCrossingQueueEstimate(state, crossing.id, unit.id);
  unit.crossingTransit = { crossingId: crossing.id, phase: "waiting", queuedTurn: state.turn };
  addLog(state, "movement", {
    unitId: unit.id,
    side: unit.side,
    category: "переправа",
    text: (unit.name ?? unit.id) + ": ожидание переправы «" + (crossing.labelRu ?? crossing.id) + "»"
      + (est?.ok ? ", очередь " + est.positionInQueue + ", ожидание около " + Math.round(est.estimatedWaitS) + " с" : ""),
    details: { crossingId: crossing.id, estimate: est?.ok ? est : null },
  }, sink);
}

function releaseCrossingWaits(state, stepResult) {
  for (const q of stepResult?.queueAdvanced || []) {
    for (const id of q.crossedUnitIds || []) {
      const u = findUnit(state, id);
      if (!u) continue;
      u.crossingTransit = { crossingId: q.crossingId, phase: "released", queuedTurn: u.crossingTransit?.queuedTurn ?? state.turn, fromPos: u.position ? { lat: u.position.lat, lon: u.position.lon } : null };
    }
  }
}

function syncUnitsOnCrossings(state) {
  for (const c of crossingList(state)) {
    if (c.status !== "ready") {
      if (Array.isArray(c.unitsOnCrossing) && c.unitsOnCrossing.length) c.unitsOnCrossing = [];
      continue;
    }
    const anchor = crossingAnchorLatLon(c, state);
    const radius = Math.max(15, (c.widthM ?? 20) * 0.5);
    for (const u of state.units || []) {
      const t = u?.crossingTransit;
      if (!t || t.crossingId !== c.id || (t.phase !== "on" && t.phase !== "released" && t.phase !== "crossed")) continue;
      const near = anchor && u.position && pointNearCrossing(u.position, anchor, radius);
      let movedM = 0;
      try { if (t.fromPos && u.position) movedM = distanceMeters(t.fromPos, u.position); } catch { movedM = 0; }
      const traversed = (t.phase === "released" || t.phase === "on") && movedM > 1 && t.fromPos && u.position && anchor
        && distPointToSegmentM(anchor, t.fromPos, u.position) <= Math.max(CROSSING_APPROACH_M, (c.widthM ?? 20) * 0.75);
      if (near) u.crossingTransit = { ...t, phase: "on" };
      else if (traversed) u.crossingTransit = { ...t, phase: "crossed", crossedTurn: state.turn };
      else if (t.phase === "crossed" && t.crossedTurn !== state.turn) u.crossingTransit = null;
      else if (!u.route || t.phase === "on") u.crossingTransit = null;
    }
    const ids = [];
    for (const u of state.units || []) {
      if (!u || !unitAlive(u)) continue;
      const on = u.crossingTransit && u.crossingTransit.crossingId === c.id && (u.crossingTransit.phase === "on" || (u.crossingTransit.phase === "crossed" && u.crossingTransit.crossedTurn === state.turn));
      const released = u.crossingTransit && u.crossingTransit.crossingId === c.id && (u.crossingTransit.phase === "released" || u.crossingTransit.phase === "on");
      const near = released && anchor && u.position && pointNearCrossing(u.position, anchor, radius);
      if (on || near) ids.push(u.id);
    }
    c.unitsOnCrossing = ids;
  }
}

function applyCrossingMovementGate(state, unit, sink) {
  const crossings = crossingList(state).filter((c) => c.status === "ready" || c.status === "building");
  if (!crossings.length || !unit?.route) return false;
  const transit = unit.crossingTransit;
  if (transit?.phase === "waiting") {
    const c = crossings.find((x) => x.id === transit.crossingId);
    if (c && c.status === "ready" && Array.isArray(c.queue) && c.queue.includes(unit.id)) return true;
    if (c && c.status === "building") return true;
    unit.crossingTransit = null;
  }
  if (transit?.phase === "crossed") {
    unit.crossingTransit = null;
  } else if (transit?.phase === "released" || transit?.phase === "on") {
    const c = crossingList(state).find((x) => x.id === transit.crossingId);
    const anchor = c ? crossingAnchorLatLon(c, state) : null;
    const radius = Math.max(CROSSING_APPROACH_M, ((c?.widthM ?? 20) * 0.75));
    if (c && anchor && unit.position && pointNearCrossing(unit.position, anchor, radius)) {
      unit.crossingTransit = { ...transit, phase: "on" };
    } else if (transit.phase === "on" || (anchor && unit.position && !pointNearCrossing(unit.position, anchor, radius * 1.5))) {
      unit.crossingTransit = null;
    }
    return false;
  }
  for (const c of crossings) {
    if (!routeUsesCrossing(unit, c, state)) continue;
    const anchor = crossingAnchorLatLon(c, state);
    const radius = Math.max(CROSSING_APPROACH_M, (c.widthM ?? 20) * 0.75);
    if (!unitReachesCrossingThisTurn(state, unit, c)) continue;
    if (c.status !== "ready") {
      unit.crossingTransit = { crossingId: c.id, phase: "waiting", queuedTurn: state.turn };
      return true;
    }
    const enq = enqueueUnitAtCrossing(state, c.id, unit.id, { moverClass: crossingMoverClass(unit) });
    if (!enq.ok) {
      addLog(state, "movement", {
        unitId: unit.id, side: unit.side, category: "переправа",
        text: (unit.name ?? unit.id) + ": переправа отклонена — " + (enq.reasonRu || enq.reason),
        details: { crossingId: c.id, reason: enq.reason ?? null },
      }, sink);
      unit.crossingTransit = { crossingId: c.id, phase: "refused", queuedTurn: state.turn };
      return false;
    }
    holdUnitAtCrossing(state, unit, c, sink);
    return true;
  }
  return false;
}

function crossingSpecFromPayload(payload) {
  const src = payload.crossing && typeof payload.crossing === "object" ? payload.crossing : payload;
  const action = src.action ?? payload.action ?? "build";
  return { src, action };
}

function applyCrossingOrder(state, unit, payload, entry, sink) {
  const { src, action } = crossingSpecFromPayload(payload);
  const label = unit.name ?? unit.id;
  const refuse = (reasonRu, reason) => {
    addLog(state, "orders", {
      unitId: unit.id, side: unit.side, category: "переправа",
      text: label + ": приказ «Переправа» отклонён — " + reasonRu,
      details: { chainOrderId: entry?.id ?? null, ok: false, reason: reason ?? null, reasonRu },
    }, sink);
    return { ok: false, dropped: true, reason: reasonRu };
  };
  if (!resolveEngineerUnitType(unit)) {
    return refuse("приказ «Переправа» доступен только инженерному подразделению.", "not_engineer_unit");
  }
  if (action === "dismantle") {
    const crossingId = src.crossingId ?? payload.crossingId;
    const res = startCrossingDismantle(state, unit.id, crossingId);
    if (!res.ok) return refuse(res.reasonRu || "разборка переправы отклонена.", res.reason);
    unit.activeEngineeringWork = { orderId: entry?.id ?? null, objectIds: [res.crossing.id], kind: "crossing_dismantle", startedTurn: state.turn };
    addLog(state, "orders", {
      unitId: unit.id, side: unit.side, category: "переправа",
      text: label + ": начата разборка переправы «" + (res.crossing.labelRu ?? res.crossing.id) + "».",
      details: { chainOrderId: entry?.id ?? null, ok: true, crossingId: res.crossing.id },
    }, sink);
    return { ok: true };
  }
  const spec = {
    type: src.crossingType ?? src.type ?? payload.crossingType,
    position: src.position ?? payload.position,
    polyline: src.polyline ?? payload.polyline,
    widthM: src.widthM ?? payload.widthM,
    waterSegmentId: src.waterSegmentId ?? payload.waterSegmentId,
    waterSegment: src.waterSegment ?? payload.waterSegment,
    currentMps: src.currentMps ?? payload.currentMps,
    bankSlopeDeg: src.bankSlopeDeg ?? payload.bankSlopeDeg,
    depthM: src.depthM ?? payload.depthM,
    id: src.id ?? payload.crossingId,
    labelRu: src.labelRu ?? payload.labelRu,
  };
  const check = validateCrossingBuild(state, unit.id, spec);
  if (!check.ok) return refuse(check.reasonRu || "оборудование переправы отклонено.", check.reason);
  const started = startCrossingBuild(state, unit.id, spec);
  if (!started.ok) return refuse(started.reasonRu || "оборудование переправы отклонено.", started.reason);
  unit.activeEngineeringWork = { orderId: entry?.id ?? null, objectIds: [started.crossing.id], kind: "crossing_build", startedTurn: state.turn };
  addLog(state, "orders", {
    unitId: unit.id, side: unit.side, category: "переправа",
    text: label + ": начато оборудование переправы «" + (started.crossing.labelRu ?? started.crossing.id) + "».",
    details: { chainOrderId: entry?.id ?? null, ok: true, crossingId: started.crossing.id },
  }, sink);
  return { ok: true };
}

function collectIndirectImpactsForCrossings(state, combat) {
  const impacts = [];
  const turn = state.turn;
  for (const m of state.fireSupport?.missions || []) {
    for (const salvo of m?.impacts || []) {
      if (salvo && Number.isFinite(salvo.turn) && salvo.turn !== turn) continue;
      for (const ip of salvo?.impacts || []) impacts.push(ip);
    }
  }
  for (const a of state.fireZones?.appliedLog || []) {
    if (a && Number.isFinite(a.turn) && a.turn !== turn) continue;
    for (const ip of a?.impacts || []) impacts.push(ip);
  }
  void combat;
  return impacts;
}

function stepCrossingsForTurn(state, sink, combat, options = {}) {
  const terrainOpts = mapCrossingTerrainOpts(state, options);
  const impacts = collectIndirectImpactsForCrossings(state, combat);
  const hasMap = stateHasMapCrossingData(state, explicitMapCrossingTerrain(state, options));
  if (impacts.length && (crossingList(state).length || hasMap)) {
    try {
      applyIndirectFireToCrossings(state, impacts, { source: "artillery" }, {
        ...terrainOpts,
        onMapCrossingChange: (change) => logMapCrossingChange(state, sink, change),
      });
    } catch { /* переправы не обязательны */ }
  }
  if (!crossingList(state).length && !hasMap) return null;
  const suppressionByUnit = {};
  const underFireByUnit = {};
  for (const u of state.units || []) {
    if (!u) continue;
    suppressionByUnit[u.id] = unitSuppression(u);
    underFireByUnit[u.id] = Boolean(u.underFireThisTurn || u.underFire || u.underArtilleryThisTurn);
  }
  let res = null;
  try {
    res = stepCrossingsTurn(state, {
      turn: state.turn,
      turnDurationMin: state.turnDurationMin,
      suppressionByUnit,
      underFireByUnit,
      updateFow: true,
      ...terrainOpts,
    });
  } catch { return null; }
  releaseCrossingWaits(state, res);
  syncUnitsOnCrossings(state);
  for (const e of res?.logEntries || []) {
    addLog(state, "combat", { category: "переправа", text: typeof e === "string" ? e : (e.event ?? "переправа"), details: e }, sink);
  }
  return res;
}

function segmentsIntersect(a, b, c, d) {
  const orient = (p, q, r) => (q.lon - p.lon) * (r.lat - p.lat) - (q.lat - p.lat) * (r.lon - p.lon);
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  return o1 * o2 < 0 && o3 * o4 < 0;
}

function waterSegmentsOf(state) {
  const battle = battleTerrainEnvFor(state);
  const lists = [state.waterSegments, state.terrainEnv?.waterSegments, state.terrain?.waterSegments, battle?.waterSegments, state.scene?.waterSegments];
  for (const list of lists) if (Array.isArray(list) && list.length) return list;
  return [];
}

function routeWaterHit(unit, segments) {
  const pts = [unit.position, ...routePointsOf(unit)].map((p) => posOf(p)).filter(Boolean);
  for (const seg of segments) {
    const line = Array.isArray(seg.points) ? seg.points : (Array.isArray(seg.polyline) ? seg.polyline : []);
    const water = line.map((p) => posOf(p)).filter(Boolean);
    for (let i = 0; i + 1 < pts.length; i++) {
      for (let j = 0; j + 1 < water.length; j++) {
        if (segmentsIntersect(pts[i], pts[i + 1], water[j], water[j + 1])) {
          return { segment: seg, position: { lat: (pts[i].lat + pts[i + 1].lat) / 2, lon: (pts[i].lon + pts[i + 1].lon) / 2 } };
        }
      }
    }
  }
  return null;
}

function sidePosture(state, side) {
  return state.sideTasks?.[side]?.type ?? state.sideTasks?.[side]?.posture ?? null;
}

function aiCrossingSettings(rules = CROSSING_RULES) {
  const prefField = rules?.aiPreference;
  const pref = Array.isArray(prefField) ? prefField : prefField?.value;
  const configured = Array.isArray(pref)
    ? pref.filter((t) => typeof t === "string" && getCrossingTypeSpec(t))
    : [];
  const types = configured.length ? configured : listCrossingTypes();
  const radiusField = rules?.aiReuseRadiusM;
  const radius = typeof radiusField === "number" ? radiusField : radiusField?.value;
  const reuseRadiusM = typeof radius === "number" && Number.isFinite(radius) && radius >= 0 ? radius : null;
  return { types, reuseRadiusM };
}

function planAiCrossings(state, sink) {
  const aiSides = aiSidesForState(state);
  if (!aiSides.length) return;
  const waters = waterSegmentsOf(state);
  for (const side of aiSides) {
    const engineers = (state.units || []).filter((u) => u && unitAlive(u) && sideGroup(u.side) === side && resolveEngineerUnitType(u));
    if (!engineers.length) continue;
    const posture = sidePosture(state, side);
    const withdrawing = posture === "withdraw" || posture === "retreat" || engineers.some((u) => u.tacticalAction === "withdraw");
    if (withdrawing) {
      for (const eng of engineers) {
        const own = crossingList(state).find((c) => c.side === side && (c.status === "ready" || c.status === "building") && c.builderUnitId === eng.id);
        if (!own) continue;
        const busy = (state.units || []).some((u) => u && sideGroup(u.side) === side && u.route && routeUsesCrossing(u, own, state));
        if (busy) continue;
        applyCrossingOrder(state, eng, { type: "crossing", action: "dismantle", crossingId: own.id }, null, sink);
      }
      continue;
    }
    if (!waters.length) continue;
    const friends = (state.units || []).filter((u) => u && unitAlive(u) && sideGroup(u.side) === side && u.route);
    for (const mover of friends) {
      const hit = routeWaterHit(mover, waters);
      if (!hit) continue;
      const aiSettings = aiCrossingSettings();
      let covered = crossingList(state).some((c) => {
        if (c.side !== side || (c.status !== "ready" && c.status !== "building")) return false;
        if (aiSettings.reuseRadiusM !== null) {
          return pointNearCrossing(hit.position, crossingAnchorLatLon(c, state), aiSettings.reuseRadiusM);
        }
        // Without a configured radius, reuse an own crossing that serves the same water segment.
        return (hit.segment?.id != null && c.waterSegmentId === hit.segment.id) || routeUsesCrossing(mover, c, state);
      });
      if (!covered) {
        const radius = aiSettings.reuseRadiusM;
        covered = knownMapCrossingsForSide(state, side).some((c) => {
          if (mapCrossingImpassable(c)) return false;
          const anchor = crossingAnchorLatLon(c, state);
          if (radius !== null) return pointNearCrossing(hit.position, anchor, radius);
          return (hit.segment?.id != null && c.waterSegmentId === hit.segment.id) || pointNearCrossing(hit.position, anchor, CROSSING_APPROACH_M);
        });
      }
      if (covered) continue;
      const eng = engineers.find((u) => !u.activeEngineeringWork) ?? engineers[0];
      if (!eng) continue;
      const types = aiSettings.types;
      for (const type of types) {
        const spec = { type, position: hit.position, widthM: hit.segment.widthM, waterSegmentId: hit.segment.id, waterSegment: hit.segment };
        const check = validateCrossingBuild(state, eng.id, spec);
        if (!check.ok) continue;
        applyCrossingOrder(state, eng, { type: "crossing", action: "build", ...spec, crossingType: type }, null, sink);
        addLog(state, "orders", { unitId: eng.id, side, category: "переправа", text: (eng.name ?? eng.id) + ": ИИ начал оборудование переправы для маршрута «" + (mover.name ?? mover.id) + "»." }, sink);
        break;
      }
      break;
    }
  }
}

// ------------------------------------------------------------------ Фаза 2: Приказы, ИИ, Очередь, SOP

function applyQueuedPayload(state, entry, sink) {
  const earlyPayload = entry.order ?? entry.payload ?? {};
  const queuedSplitType = splitMergeType(earlyPayload);
  if (queuedSplitType === SPLIT_ORDER) return applySplitUnit(state, { ...earlyPayload, unitId: earlyPayload.unitId ?? entry.unitId }, sink);
  if (queuedSplitType === MERGE_ORDER) return applyMergeUnit(state, { ...earlyPayload, detachmentId: earlyPayload.detachmentId ?? entry.unitId }, sink);
  const unit = findUnit(state, entry.unitId);
  if (!unit || !unitAlive(unit)) return { ok: false, reason: "Подразделение отсутствует или небоеспособно." };
  const payload = entry.order ?? entry.payload ?? {};
  const queuedRouteCheck = playerRouteOptions(state, unit, payload);
  if (!queuedRouteCheck.ok) {
    const refusal = routeModeRefusal(state, unit, queuedRouteCheck, "orders", sink);
    return { ok: false, dropped: true, code: refusal.code, reason: refusal.reason };
  }
  const queuedRouteOpts = queuedRouteCheck.options;
  const isPlanned = entry.planned === true || isChainLinkEntry(entry);
  if (!isPlanned && state.commsNetwork) {
    const chk = issueOrderWithCommsCheck(state, unit.id, payload, state.commsNetwork);
    if (!chk.allowed) {
      for (const l of chk.logEntries || []) addLog(state, "orders", { category: "приказ", unitId: unit.id, side: unit.side, text: l.text }, sink);
      return { ok: false, blockedByComms: true, reason: chk.reason };
    }
  }
  const queuedByAi = entry.source === "ai" || payload.source === "ai" || !isSideHuman(state, unit.side);
  const queuedHoldAction = payload.tacticalAction !== undefined ? payload.tacticalAction : payload.type;
  if (queuedByAi && protectedLogisticsTaskOfUnit(state, unit)
      && ((Array.isArray(payload.waypoints) && payload.waypoints.length) || payload.type === "hold"
          || payload.maneuverMode || HOLD_ACTIONS.has(queuedHoldAction))) {
    return { ok: false, dropped: true, reason: "Средство выполняет задачу логистики." };
  }
  if (payload.maneuverMode && MANEUVER_MODES[payload.maneuverMode]) {
    unit.maneuverMode = payload.maneuverMode;
    if (unit.route) replanRemaining(state, unit);
  }
  if (payload.tacticalAction !== undefined) unit.tacticalAction = payload.tacticalAction;
  else if (typeof payload.type === "string" && TACTICAL_ACTIONS.includes(payload.type)) unit.tacticalAction = payload.type;
  else if (Array.isArray(payload.waypoints) && payload.waypoints.length && unit.tacticalAction && HOLD_ACTIONS.has(unit.tacticalAction)) {
    unit.tacticalAction = null;
  }
  if (payload.fireTargetId !== undefined) {
    unit.fireTargetId = payload.fireTargetId;
    unit.fireManualOverride = Boolean(payload.fireManualOverride);
    if (payload.fireTargetId === null) unit.fireTargetSource = null;
  }
  if (payload.holdFire !== undefined) unit.holdFire = Boolean(payload.holdFire);
  if (typeof payload.fireIntensity === "string" && payload.fireIntensity) unit.fireIntensity = payload.fireIntensity;
  const qMarchRx = payload.marchContactReaction === "breakthrough" || payload.marchContactReaction === "engage" ? payload.marchContactReaction : null;
  if (qMarchRx) unit.marchContactReaction = qMarchRx;
  if (Array.isArray(payload.waypoints) && payload.waypoints.length) {
    const norm = normalizeWaypointsList(payload.waypoints);
    if (norm.ok && norm.waypoints.length) {
      const pts = queuedRouteOpts ? withWaypointLegOptions(payload.waypoints, norm.waypoints, queuedRouteOpts) : norm.waypoints;
      const built = queuedRouteOpts
        ? buildManeuverRoute(state, unit, pts, unit.maneuverMode ?? "contact", null, queuedRouteOpts)
        : buildManeuverRoute(state, unit, norm.waypoints, unit.maneuverMode ?? "contact");
      if (built.found) {
        cancelLogisticsTaskByPlayer(state, unit, sink);
        unit.route = makeUnitRouteObject(state, unit, pts, built.route, null, qMarchRx);
        if (queuedRouteOpts) attachRouteMode(unit.route, pts, queuedRouteOpts);
        recomputeEta(state, unit);
      }
    }
  } else if (payload.type === "hold") {
    cancelLogisticsTaskByPlayer(state, unit, sink);
    unit.route = null;
    unit.etaMin = 0;
    unit.etaTurns = 0;
  } else if (HOLD_ACTIONS.has(queuedHoldAction)) {
    cancelLogisticsTaskByPlayer(state, unit, sink);
  }
  if (payload.digIn === true || payload.action === "dig_in" || payload.type === "dig_in") {
    try { startDigging(state.engineering, { unitId: unit.id, position: unit.position, season: soilSeasonFor(state.season) }, unit); } catch { /* ignore */ }
  }
  if (payload.type === "crossing") {
    const crossingRes = applyCrossingOrder(state, unit, payload, entry, sink);
    if (!crossingRes.ok) return crossingRes;
  }
  if (payload.type === "engineering") {
    const req = payload.engineering ?? payload;
    const engRes = startSquadObstacle(state, unit, req);
    if (!engRes.ok) {
      unit.activeEngineeringWork = null;
      addLog(state, "orders", {
        unitId: unit.id,
        side: unit.side,
        category: "инженерное обеспечение",
        text: (unit.name ?? unit.id) + ": инженерная задача из цепочки отклонена — " + (engRes.reasonRu || engRes.reason || "не выполнена"),
        details: { chainOrderId: entry.id, ok: false, reason: engRes.reason ?? null, reasonRu: engRes.reasonRu ?? null },
      }, sink);
      return { ok: false, dropped: true, reason: engRes.reasonRu || engRes.reason || "Инженерная задача отклонена." };
    }
    const objIds = (engRes.objects || []).map((o) => o?.id).filter(Boolean);
    unit.activeEngineeringWork = objIds.length > 0
      ? { orderId: entry.id, objectIds: objIds, kind: req?.kind ?? null, startedTurn: state.turn }
      : null;
    addLog(state, "orders", {
      unitId: unit.id,
      side: unit.side,
      category: "инженерное обеспечение",
      text: (unit.name ?? unit.id) + ": начата установка заграждения из цепочки (" + (entry.labelRu ?? req?.kind ?? "инженерная задача") + ").",
      details: { chainOrderId: entry.id, ok: true, objectIds: objIds },
    }, sink);
  }
  if (payload.type === "fire_support" || payload.type === "smoke") {
    try {
      const req = {
        side: unit.side,
        requesterUnitId: unit.id,
        chainOrderId: entry.id,
        target: payload.target,
        batteryId: payload.batteryId,
        ammoType: payload.type === "smoke" ? (payload.ammoType || "smoke") : (payload.ammoType || "he"),
        fireMode: payload.fireMode,
        task: payload.task,
        taiId: payload.taiId,
        zoneId: payload.zoneId,
        clearance: payload.clearance,
        salvos: payload.salvos,
        roundsPerSalvo: payload.roundsPerSalvo,
        delayTurns: payload.delayTurns,
      };
      const approved = payload.clearance?.dangerCloseApproved === true || payload.dangerCloseApproved === true;
      if (approved) req.dangerCloseApproved = true;
      const preview = previewFireMission(state, req);
      const sub = submitFireMission(state, req);
      if (!approved) {
        for (const w of preview?.proximityWarnings || []) {
          addLog(state, "orders", {
            unitId: unit.id,
            side: unit.side,
            category: "огневая поддержка",
            text: w.reasonRu,
            details: { chainOrderId: entry.id, code: "danger_close_warning", level: w.level, targetUnitId: w.unitId },
          }, sink);
        }
      }
      addLog(state, "orders", {
        unitId: unit.id,
        side: unit.side,
        category: "огневая поддержка",
        text: sub.ok
          ? (unit.name ?? unit.id) + ": заявка ОВгП из цепочки принята (" + (sub.missionIds?.join(", ") || sub.zoneId || "ok") + ")."
          : (unit.name ?? unit.id) + ": заявка ОВгП из цепочки отклонена — " + (sub.reason || "не выполнена") + ".",
        details: { chainOrderId: entry.id, ok: sub.ok, missionIds: sub.missionIds ?? [], reason: sub.reason ?? null, code: sub.code ?? null },
      }, sink);
    } catch { /* ignore */ }
  }
  unit.order = {
    maneuverMode: unit.maneuverMode,
    tacticalAction: unit.tacticalAction ?? null,
    fireTargetId: unit.fireTargetId ?? null,
    halt: payload.type === "hold",
    issuedTurn: state.turn,
    source: "queue",
    orderId: entry.id,
  };
  if (queuedRouteOpts) {
    Object.assign(unit.order, queuedRouteOpts);
    if (Array.isArray(payload.waypoints) && payload.waypoints.length) unit.order.waypoints = deepClone(payload.waypoints);
  }
  syncMountIntent(unit, payload);
  recordAar(state, {
    type: "order_issued",
    side: unit.side,
    unitId: unit.id,
    position: unit.position,
    effect: "Выполнен отложенный приказ из очереди: " + (entry.labelRu ?? entry.id),
  });
  return { ok: true, unitId: unit.id, orderId: entry.id };
}

function reconcileUnitEngineeringWork(state, u) {
  if (!u || !u.activeEngineeringWork || !Array.isArray(u.activeEngineeringWork.objectIds)) return;
  const eng = state?.engineering;
  if (!eng || typeof eng !== "object") {
    u.activeEngineeringWork = null;
    return;
  }
  const mfById = new Map((eng.minefields || []).map((m) => [m.id, m]));
  const obById = new Map((eng.obstacles || []).map((o) => [o.id, o]));
  const crById = new Map((eng.crossings || []).map((c) => [c.id, c]));
  const stillActive = u.activeEngineeringWork.objectIds.filter((id) => {
    const crossing = crById.get(id);
    if (crossing) return crossing.status === "building" || crossing.status === "dismantling";
    const item = mfById.get(id) ?? obById.get(id) ?? null;
    return Boolean(item && item.active !== false && item.ready !== true);
  });
  if (stillActive.length === 0) u.activeEngineeringWork = null;
  else u.activeEngineeringWork.objectIds = stillActive;
}

function activeLogisticsTaskOfUnit(state, unit) {
  const store = state?.logisticsTasksBySide;
  if (!store || typeof store !== "object" || !unit) return null;
  const tag = unit.route?.logisticsTaskFor ?? null;
  const ownSide = sideGroup(unit.side);
  let evacHit = null;
  let otherHit = null;
  for (const side of Object.keys(store)) {
    if (sideGroup(side) !== ownSide) continue;
    const tasks = store[side]?.tasks;
    if (!Array.isArray(tasks)) continue;
    for (const task of tasks) {
      if (!task || !LOGISTICS_TASK_OPEN.has(task.status) || task.assignedAssetId == null) continue;
      const asset = logisticsAssetUnit(state, side, task.assignedAssetId);
      if (!asset || String(asset.id) !== String(unit.id)) continue;
      if (tag != null && String(tag) === String(task.id)) return { task, side };
      if (task.kind === "evac_casualties") {
        const vehicles = Array.isArray(state.casevac?.vehicles) ? state.casevac.vehicles : [];
        const vehicle = vehicles.find((v) => v && (v.logisticsTaskId === task.id || (!v.logisticsTaskId && v.assignment?.taskId === task.id)));
        if (vehicle) evacHit = { task, side, vehicle };
        else if (!evacHit) evacHit = { task, side };
      } else if (!otherHit || ((task.status === "en_route" || task.status === "executing")
          && otherHit.task.status === "assigned")) {
        otherHit = { task, side };
      }
    }
  }
  // Для защиты ИИ учитывается только маршрут с меткой; остальные задачи нужны для отмены приказом игрока.
  if (evacHit?.vehicle) return evacHit;
  if (otherHit && (otherHit.task.status === "en_route" || otherHit.task.status === "executing")) return otherHit;
  return evacHit ?? otherHit;
}

function protectedLogisticsTaskOfUnit(state, unit) {
  const store = state?.logisticsTasksBySide;
  if (!store || typeof store !== "object" || !unit) return null;
  const ownSide = sideGroup(unit.side);
  const tag = unit.route?.logisticsTaskFor ?? null;
  const vehicles = Array.isArray(state.casevac?.vehicles) ? state.casevac.vehicles : [];
  if (tag == null && !vehicles.length) return null;
  for (const side of Object.keys(store)) {
    if (sideGroup(side) !== ownSide) continue;
    const tasks = store[side]?.tasks;
    if (!Array.isArray(tasks)) continue;
    for (const task of tasks) {
      if (!task || !LOGISTICS_TASK_OPEN.has(task.status) || task.assignedAssetId == null) continue;
      const tagged = tag != null && String(tag) === String(task.id);
      const vehicle = task.kind === "evac_casualties"
        ? vehicles.find((v) => v && v.logisticsTaskId === task.id) ?? null
        : null;
      if (!tagged && !vehicle) continue;
      const asset = logisticsAssetUnit(state, side, task.assignedAssetId);
      if (asset && String(asset.id) === String(unit.id)) return { task, side, vehicle };
    }
  }
  return null;
}

function snapshotLogisticsRoutes(state) {
  if (!state?.logisticsTasksBySide) return null;
  const saved = [];
  for (const unit of state.units || []) {
    const hit = protectedLogisticsTaskOfUnit(state, unit);
    if (!hit) continue;
    const fields = {};
    // Только поля маршрута движения. Приказ, режим манёвра, тактическое действие
    // и реакция на контакт не сохраняются и не восстанавливаются.
    for (const k of ["route", "etaMin", "etaTurns"]) {
      fields[k] = { present: Object.prototype.hasOwnProperty.call(unit, k), value: unit[k] };
    }
    saved.push({
      unit, task: hit.task, fields,
      routeFields: unit.route ? {
        logisticsTaskFor: unit.route.logisticsTaskFor,
        maneuverRoute: unit.route.maneuverRoute,
        points: unit.route.points,
      } : null,
    });
  }
  return saved.length ? saved : null;
}

function restoreLogisticsRoutes(saved) {
  if (!saved) return;
  for (const item of saved) {
    if (!LOGISTICS_TASK_OPEN.has(item.task.status)) continue;
    const u = item.unit;
    for (const [k, f] of Object.entries(item.fields)) {
      if (f.present) u[k] = f.value;
      else if (Object.prototype.hasOwnProperty.call(u, k)) delete u[k];
    }
    if (u.route && item.routeFields) {
      const rf = item.routeFields;
      if (rf.logisticsTaskFor !== undefined) u.route.logisticsTaskFor = rf.logisticsTaskFor;
      if (rf.maneuverRoute !== undefined) u.route.maneuverRoute = rf.maneuverRoute;
      if (rf.points !== undefined) u.route.points = rf.points;
    }
    // Оборонительное действие ИИ останавливает движение по сохранённому маршруту.
    // Снимается только оно; приказ и реакция на контакт не переписываются.
    if (u.route && HOLD_ACTIONS.has(u.tacticalAction) && u.order?.source === "ai") u.tacticalAction = null;
  }
}

function cancelLogisticsTaskByPlayer(state, unit, sink) {
  const hit = activeLogisticsTaskOfUnit(state, unit);
  if (!hit) return false;
  const { task, side } = hit;
  const reasonRu = "задача отменена приказом игрока";
  const res = cancelLogisticsTask(state, side, task.id, reasonRu);
  if (!res?.ok) {
    task.status = "cancelled";
    task.reasonRu = reasonRu;
    delete task.assignedAssetId;
  }
  if (task.kind === "evac_casualties") reconcileCancelledEvacTasks(state);
  if (task.kind === "repair" || task.kind === "recover_vehicle") {
    const target = logisticsTarget(state, task)?.unit;
    if (target?.repair?.status === "in_progress" && String(target.repair.maintenanceUnitId) === String(unit.id)) {
      target.repair.status = "cancelled";
    }
  }
  unit.route = null;
  unit.etaMin = 0;
  unit.etaTurns = 0;
  addLog(state, "command", {
    unitId: unit.id,
    side: unit.side,
    category: "логистика",
    text: (unit.name ?? unit.id) + ": " + task.id + " — " + reasonRu + ". Средство освобождено.",
    details: { taskId: task.id, status: "cancelled", reasonRu },
  }, sink);
  return true;
}

function phaseOrders(state, sink, options = {}) {
  const out = [];
  const aiSides = aiSidesForState(state);
  for (const u of state.units) reconcileUnitEngineeringWork(state, u);

  // 2a. Очередь приказов (src/order_queue.js)
  const executedQueued = [];
  if (state.orderQueue && Array.isArray(state.orderQueue.orders) && state.orderQueue.orders.length > 0) {
    try {
      const pop = popDueOrders(state.orderQueue, state.turn, {
        state,
        units: state.units,
        commsState: state.commsNetwork,
        turn: state.turn,
      });
      for (const l of pop.logEntries || []) {
        addLog(state, "orders", { unitId: l.unitId ?? null, side: l.side ?? null, category: "очередь приказов", text: l.text }, sink);
      }
      for (const due of pop.due || []) {
        const res = applyQueuedPayload(state, due, sink);
        executedQueued.push({ orderId: due.id, unitId: due.unitId, ok: res.ok });
      }
    } catch {
      // Безопасный пропуск.
    }
  }

  // 2b. Честный ИИ по state.controllers (src/ai_commander.js + viewFor из src/fow_istar.js)
  let aiResult = null;
  const aiResultsBySide = {};
  if (state.aiEnabled !== false && options?.runAi !== false && aiSides.length > 0) {
    for (const aiSide of aiSides) {
      const aiUnits = state.units.filter((u) => unitAlive(u) && sideGroup(u.side) === aiSide);
      if (!aiUnits.length) continue;
      try {
        const intelView = buildIntelViewForSide(state, aiSide, { turn: state.turn });
        const hasConfiguredObjectives = Boolean(state.doctrineConfig || (Array.isArray(state.objectives) && state.objectives.length > 0));
        const sideTask = state.sideTasks?.[aiSide];
        const planOpts = {
          rng: state.rng,
          view: intelView,
          ...(sideTask !== undefined ? { task: sideTask } : {}),
        };
        if (!hasConfiguredObjectives && sideTask === undefined) {
          planOpts.useDefaultObjectives = false;
          planOpts.objectives = [];
          planOpts.ao = null;
        }
        const savedLogisticsRoutes = snapshotLogisticsRoutes(state);
        let plan, aiPrevFireTargets, sideApplied;
        try {
          plan = withRuntimeBattleTerrain(state, () => planAiTurn(state, aiSide, planOpts));
          restoreLogisticsRoutes(savedLogisticsRoutes);
          aiPrevFireTargets = new Map(state.units.map((x) => [x.id, x.fireTargetId ?? null]));
          sideApplied = withRuntimeBattleTerrain(state, () => applyAiOrders(state, plan));
        } finally {
          restoreLogisticsRoutes(savedLogisticsRoutes);
        }
        aiResult = sideApplied;
        aiResultsBySide[aiSide] = sideApplied;
        for (const x of state.units) {
          if ((x.fireTargetId ?? null) !== aiPrevFireTargets.get(x.id)) {
            x.fireManualOverride = false;
            if (!x.fireTargetId) x.fireTargetSource = null;
          }
        }
        let aiFsPlan = null;
        let aiFsApplied = null;
        if (state.fireSupport && (state.fireSupport.batteries?.length ?? 0) > 0) {
          try {
            aiFsPlan = planAiFireSupport(state, aiSide, { view: intelView, rng: state.rng });
            aiFsApplied = applyAiFireSupport(state, aiFsPlan);
            const submitted = aiFsApplied?.submitted || aiFsApplied?.applied || [];
            for (const sub of submitted) {
              if (sub?.ok !== false) {
                addLog(state, "orders", { side: aiSide, category: "ИИ", text: "ИИ (" + sideRu(aiSide, state) + ") ОВгП: заявка принята (" + (sub.missionIds?.join(", ") || "ok") + ")." }, sink);
              }
            }
          } catch { /* ignore */ }
        }
        if (state._turnMeta) {
          state._turnMeta.aiPlan = plan;
          state._turnMeta.aiApplied = sideApplied;
          state._turnMeta.aiFireSupportPlan = aiFsPlan;
          state._turnMeta.aiFireSupportApplied = aiFsApplied;
          state._turnMeta.aiPlansBySide ||= {};
          state._turnMeta.aiAppliedBySide ||= {};
          state._turnMeta.aiPlansBySide[aiSide] = plan;
          state._turnMeta.aiAppliedBySide[aiSide] = sideApplied;
        }
        for (const o of plan?.orders || []) {
          if (o?.reason) {
            addLog(state, "orders", { unitId: o.unitId ?? null, side: aiSide, category: "ИИ", text: o.reason }, sink);
          }
        }
      } catch {
        // Безопасный пропуск.
      }
    }
  }

  const beforeAiCrossings = snapshotLogisticsRoutes(state);
  planAiCrossings(state, sink);
  restoreLogisticsRoutes(beforeAiCrossings);

  // 2c. Оценка SOP (src/sop_engine.js)
  let sopTurn = null;
  try {
    sopTurn = evaluateSopTurn(state, {
      turn: state.turn,
      commsState: state.commsNetwork,
      intel: state.intel,
    });
    state.sopDecisions = deepClone(sopTurn?.decisions || []);
  } catch {
    sopTurn = null;
    state.sopDecisions = [];
  }
  const sopByUnit = new Map((sopTurn?.decisions || []).map((d) => [d.unitId, d]));

  for (const u of state.units) {
    if (!unitAlive(u)) continue;
    u.haltedBySop = null;
    u.fireSector = null;
    if (!u.fireTargetId) {
      u.fireManualOverride = false;
      u.fireTargetSource = null;
    }
    const ai = isSideAi(state, u.side);
    // Fallback SOP противника: выбрать ближайшую обнаруженную цель, если своей нет.
    if (ai && !u.fireTargetId) {
      const near = nearestDetectedEnemy(state, u);
      if (near) {
        u.fireTargetId = near.e.id;
        u.fireManualOverride = false;
        addLog(state, "orders", { unitId: u.id, side: u.side, category: "SOP", text: (u.name ?? u.id) + " (SOP): выбрана цель — " + (near.e.name ?? near.e.id) + " (" + Math.round(near.d) + " м).", details: { fireTargetId: near.e.id } }, sink);
      }
    }
    const sopDec = sopByUnit.get(u.id) ?? null;
    if (sopDec?.triggered) {
      addLog(state, "orders", { unitId: u.id, side: u.side, category: "SOP", text: sopDec.reason, details: { ruleId: sopDec.ruleId, action: sopDec.action } }, sink);
      recordAar(state, {
        type: "sop_decision",
        side: u.side,
        unitId: u.id,
        position: u.position,
        effect: sopDec.reason,
      });
      executeSopAction(state, u, sopDec, sink);
    }
    if (u.comms?.status === "lost" && u.comms?.implicit === false) {
      addLog(state, "orders", { unitId: u.id, side: u.side, category: "SOP", text: (u.name ?? u.id) + ": связь с КП потеряна — новые команды недоступны, выполняется прежний приказ." }, sink);
    }
    const sup = unitSuppression(u);
    const mor = unitMorale(u);
    if (sup >= SUPPRESSION_FIRE_THRESHOLD) {
      u.haltedBySop = "подавлено огнём — залегло в укрытие";
    } else if (mor <= MORALE_BREAK_THRESHOLD) {
      u.haltedBySop = "мораль сломлена — залегло";
    } else if (HOLD_ACTIONS.has(u.tacticalAction)) {
      u.haltedBySop = "тактическое действие «" + u.tacticalAction + "» — удерживает позицию";
    } else if (shouldHaltOnFreshContact(u) && (u.detectedEnemyIds || []).some((id) => unitAlive(findUnit(state, id)))) {
      u.haltedBySop = state?.sideProfiles?.[opposingSide(u.side)]?.labelRu ? ("контакт (" + sideRu(opposingSide(u.side), state) + ") — остановка и изготовка к бою") : "контакт с противником — остановка и изготовка к бою";
    }
    if (u.haltedBySop && u.route) {
      addLog(state, "orders", { unitId: u.id, side: u.side, category: "SOP", text: (u.name ?? u.id) + ": " + u.haltedBySop + "." }, sink);
    }
    syncMountIntent(u);
    out.push({
      unitId: u.id,
      maneuverMode: u.maneuverMode,
      tacticalAction: u.tacticalAction ?? null,
      haltedBySop: u.haltedBySop,
      ai,
      sopAction: sopDec?.action ?? null,
      sopTriggered: Boolean(sopDec?.triggered),
      queuedExecuted: executedQueued.filter((q) => q.unitId === u.id).length,
      aiApplied: Boolean(aiResult?.applied?.some?.((a) => a.unitId === u.id)),
    });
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

// ------------------------------------------------------------------ Фаза 3: Движение, инженерка, мины, DEM

function setUnitSoldiersProne(unit) {
  unit.stance = "prone";
  for (const s of unit.soldiers || []) {
    if (!s || soldierDead(s)) continue;
    s.stance = "prone";
    if (s.statuses && typeof s.statuses === "object") s.statuses.stance = "prone";
    if (s.physics?.pose && typeof s.physics.pose === "object") s.physics.pose.stance = "prone";
  }
}

function shouldHaltOnFreshContact(unit) {
  if (unit.haltOnContact === false) return false;
  if (unit.haltOnContact === true) return true;
  if (unit.maneuverMode === "fast") {
    return resolveMarchContactReaction(unit) === "engage";
  }
  return Boolean(modeOf(unit).haltOnContact);
}

function applyContactPointSopReaction(state, unit, enemy, distanceM, atMinute, terrainEnv, sink) {
  let sopDec = null;
  try {
    sopDec = evaluateUnitSop(unit, {
      state,
      units: state.units,
      turn: state.turn,
      commsState: state.commsNetwork,
      intel: state.intel,
    });
  } catch {
    sopDec = null;
  }

  let naturalCover = "open";
  if (terrainEnv) {
    try {
      const c = coverAt(unit.position, terrainEnv, state.engineering);
      naturalCover = (typeof c === "string" ? c : c?.combatCover ?? c?.coverType) ?? "open";
    } catch {
      naturalCover = "open";
    }
  }

  const roe = String(unit.roe ?? "").toLowerCase();
  const sopAction = unit.onContact ?? (sopDec?.triggered ? sopDec.action : null);
  const isHoldRoe = roe === "hold" || roe === "hold_fire" || roe === "weapons_hold" || unit.holdFire === true;
  const isDigIn = sopAction === "dig_in" || roe === "dig_in";
  const isTakeCoverHold =
    sopAction === "hold_fire_ambush" ||
    sopAction === "switch_to_stealth" ||
    sopAction === "cease_harassing_fire" ||
    sopAction === "withdraw_to_cover" ||
    sopAction === "break_contact" ||
    sopAction === "take_cover" ||
    isHoldRoe ||
    (unit.maneuverMode === "stealth" && sopAction !== "open_fire_in_sector" && roe !== "free" && roe !== "weapons_free");

  let diggingStarted = false;
  let effectiveAction = "open_fire_in_sector";
  let reactionRu = "";

  if (isDigIn) {
    effectiveAction = "dig_in";
    // Запрет мгновенного dug_in за 1 ход: бойцы ТОЛЬКО залегают (prone), используют естественное укрытие,
    // и запускают постепенную отрывку через src/engineering.js (none -> hasty -> standing_trench -> overhead_cover).
    setUnitSoldiersProne(unit);
    if (!unit.fortificationStage || unit.fortificationStage === "none") {
      unit.fortificationStage = "none";
      unit.dugIn = false;
    }
    try {
      const dig = startDigging(state.engineering, { unitId: unit.id, position: unit.position, season: soilSeasonFor(state.season) }, unit);
      diggingStarted = Boolean(dig?.ok);
    } catch {
      diggingStarted = false;
    }
    if (isHoldRoe || sopDec?.params?.holdFire === true) {
      unit.holdFire = true;
      unit.fireTargetId = null;
      unit.fireTargetSource = null;
      unit.fireManualOverride = false;
      reactionRu = "залегло (prone), использует естественное укрытие («" + naturalCover + "»), начало отрывку окопа и удерживает огонь";
    } else {
      unit.holdFire = false;
      if (!unit.fireTargetId) { unit.fireTargetId = enemy.id; unit.fireTargetSource = "contact_sop"; unit.fireManualOverride = false; }
      reactionRu = "залегло (prone), использует естественное укрытие («" + naturalCover + "»), начало отрывку окопа и готово к бою";
    }
  } else if (isTakeCoverHold) {
    effectiveAction = sopAction || "hold_fire_ambush";
    setUnitSoldiersProne(unit);
    unit.holdFire = true;
    unit.fireTargetId = null;
    unit.fireTargetSource = null;
    unit.fireManualOverride = false;
    if (!unit.fortificationStage || unit.fortificationStage === "none") unit.dugIn = false;
    reactionRu = "залегло (prone), использует естественное укрытие («" + naturalCover + "») и удерживает огонь по SOP/ROE (" + effectiveAction + ")";
  } else {
    effectiveAction = sopAction || "open_fire_in_sector";
    unit.holdFire = false;
    if (unit.fireTargetId !== enemy.id) {
      unit.fireTargetSource = "contact_sop";
      unit.fireManualOverride = false;
    }
    unit.fireTargetId = enemy.id;
    if (sopDec?.params?.intensity) unit.fireIntensity = sopDec.params.intensity;
    reactionRu = "немедленно изготавливается к открытию огня по " + (enemy.name ?? enemy.id) + " из точки контакта";
  }

  unit.contactReaction = {
    atMinute: r1(atMinute),
    enemyId: enemy.id,
    enemyName: enemy.name ?? enemy.id,
    distanceM: r1(distanceM),
    mgrs: unit.mgrs,
    sopAction: effectiveAction,
    stance: unit.stance ?? "standing",
    holdFire: Boolean(unit.holdFire),
    diggingStarted,
    dugIn: Boolean(unit.dugIn),
    naturalCover,
  };

  addLog(state, "movement", {
    unitId: unit.id,
    side: unit.side,
    category: "встречный бой",
    text: (unit.name ?? unit.id) + ": встречный контакт с " + (enemy.name ?? enemy.id) + " на мин. " + r1(atMinute) + " (" + Math.round(distanceM) + " м, " + unit.mgrs + ") — остановка; реакция SOP: " + reactionRu + ".",
    details: unit.contactReaction,
  }, sink);

  recordAar(state, {
    type: "sop_decision",
    side: unit.side,
    unitId: unit.id,
    position: unit.position,
    cause: "Встречный контакт с " + (enemy.name ?? enemy.id) + " на мин. " + r1(atMinute) + " (" + Math.round(distanceM) + " м)",
    effect: "Реакция SOP: " + reactionRu,
  });
}

function pairDetectRangeM(obs, tgt, tgtMoving) {
  const base = BASE_DETECT_RANGE_M[moverClass(tgt) === "infantry" ? "infantry" : "vehicle"];
  const tMode = modeOf(tgt);
  const moving = tgtMoving ? 1.15 : 0.85;
  const obsMul = OBSERVER_RANGE_MUL[obs.tacticalAction] ?? 1;
  return base * tMode.stealth ** -1 * moving * obsMul * (moverClass(obs) === "infantry" ? 1 : 1.2);
}

function phaseMovement(state, sink, terrainEnv, options = {}) {
  const out = [];
  const movements = [];
  const totalDt = state.turnDurationMin;
  const subStepMin = Number.isFinite(options?.subStepMin) && options.subStepMin > 0
    ? options.subStepMin
    : (Number.isFinite(state.subStepMin) && state.subStepMin > 0 ? state.subStepMin : 1);

  const trackers = new Map();
  for (const u of state.units) {
    u.movedThisTurn = false;
    u.contactHalt = null;
    u.contactReaction = null;
    if (!unitAlive(u) || !u.route) continue;
    if (!u.route.maneuverRoute) {
      const rest = Array.isArray(u.route.waypoints) && u.route.waypoints.length ? u.route.waypoints : null;
      if (!rest) continue;
      const savedOpts = storedRouteOptions(state, u, u.route);
      const built = savedOpts
        ? buildManeuverRoute(state, u, rest, u.maneuverMode ?? "contact", null, savedOpts)
        : buildManeuverRoute(state, u, rest, u.maneuverMode ?? "contact");
      if (!built.found) continue;
      u.route.maneuverRoute = built.route;
      u.route.waypointsReached = 0;
    }
    if (u.route.maneuverMode !== u.maneuverMode) replanRemaining(state, u);
    const vehicleUnusable = vehicleUnusableForMount(u);
    if (vehicleUnusable) {
      syncMountIntent(u);
      if ((u.soldiers || []).some((s) => s && !soldierDead(s) && soldierMountedInVehicle(s, u))) {
        applyMountIntent(u, u.mountIntent ?? "mount");
      }
    }
    const routeIsFoot = u.route.maneuverRoute?.footBecauseVehicleUnusable === true;
    if (vehicleUnusable !== routeIsFoot && (vehicleUnusable || routeIsFoot)) {
      replanRemaining(state, u);
    }
    if (u.haltedBySop) {
      recomputeEta(state, u);
      out.push({ unitId: u.id, movedM: 0, halted: u.haltedBySop });
      continue;
    }
    if (applyCrossingMovementGate(state, u, sink)) {
      out.push({ unitId: u.id, movedM: 0, halted: "ожидание переправы" });
      continue;
    }
    const vehMoveMod = !vehicleUnusable && (u.damageState || u.vehicle?.damageState) ? getVehicleComponentModifiers(u) : null;
    if (vehMoveMod && !vehMoveMod.canMove) {
      recomputeEta(state, u);
      out.push({ unitId: u.id, movedM: 0, halted: "обездвижена (повреждение ходовой/двигателя)" });
      continue;
    }
    trackers.set(u.id, {
      u,
      initialMr: u.route.maneuverRoute,
      startPos: posOf(u.position),
      totalMovedM: 0,
      totalFatigueAdd: 0,
      totalFuelL: 0,
      arrived: false,
      haltedByContact: null,
      prevDetected: new Set(u.detectedEnemyIds || []),
      wireDelayMin: 0,
      wireSpeedMult: 1,
      vehSpeedMult: vehMoveMod ? vehMoveMod.speedMult : 1,
      crossedWireIds: new Set(),
    });
  }

  // Одновременные подшаги WEGO (по умолчанию 1 мин): движение всех подразделений + проверка LOS/обнаружения на каждом подшаге.
  const aliveUnits = state.units.filter(unitAlive);
  let elapsed = 0;
  let guard = 0;
  while (elapsed < totalDt - 1e-9 && guard++ < 200) {
    const active = [];
    for (const tr of trackers.values()) {
      if (!tr.arrived && !tr.haltedByContact && tr.u.route?.maneuverRoute) active.push(tr);
    }
    if (!active.length) break;

    const dt = Math.min(subStepMin, totalDt - elapsed);
    const activeIds = new Set(active.map((tr) => tr.u.id));

    // Шаг A: одновременное продвижение на dt
    for (const tr of active) {
      const u = tr.u;
      const mr = u.route.maneuverRoute;
      let effDt = dt;
      if (tr.wireDelayMin > 0) {
        const spent = Math.min(effDt, tr.wireDelayMin);
        tr.wireDelayMin = Math.max(0, tr.wireDelayMin - spent);
        effDt = Math.max(0, effDt - spent);
      }
      if (effDt <= 1e-9) continue;
      const before = posOf(u.position);
      const morMoveMul = getMoraleCombatModifiers(u).movement;
      const step = stepUnitAlongRoute(u, mr, effDt * morMoveMul * tr.wireSpeedMult * tr.vehSpeedMult, maneuverEnv(state));
      const after = posOf(u.position);
      if (stopUnitAtImpassableMapCrossing(state, u, before, after, sink)) {
        tr.arrived = true;
        continue;
      }
      if (after) {
        u.mgrs = after.mgrs;
        u.utm = { eastingM: after.eastingM, northingM: after.northingM };
        if (terrainEnv) {
          try {
            const elev = terrainEnv.elevationAt(after);
            if (Number.isFinite(elev)) u.elevationM = r1(elev);
          } catch { /* ignore */ }
        }
      }
      const segMoved = before && after ? distanceMeters(before, after) : (step.movedDistanceM ?? 0);
      if (before && after && segMoved > 0.01 && (state.engineering?.obstacles?.length ?? 0) > 0) {
        try {
          const wire = evaluateObstacleTransit(state, u, before, after);
          if (wire.crossed) {
            const newIds = (wire.obstacleIds || []).filter((id) => !tr.crossedWireIds.has(id));
            if (newIds.length > 0) {
              for (const id of newIds) tr.crossedWireIds.add(id);
              tr.wireSpeedMult = Math.min(tr.wireSpeedMult, wire.speedMult);
              tr.wireDelayMin += wire.delayMin;
              addLog(state, "movement", {
                unitId: u.id,
                side: u.side,
                category: "инженерное обеспечение",
                text: (u.name ?? u.id) + ": пересечение проволочного заграждения — скорость ×" + wire.speedMult + ", задержка " + wire.delayMin + " мин.",
                details: { ...wire },
              }, sink);
            }
          }
        } catch { /* ignore */ }
      }
      tr.totalMovedM += segMoved;
      tr.totalFatigueAdd += Number(step.fatigueAdded) || 0;
      tr.totalFuelL += Number(step.fuelUsedLiters) || 0;
      if (segMoved > 0.01) u.movedThisTurn = true;
      for (const s of u.soldiers || []) syncSoldierPose(s);

      if (step.arrived) {
        tr.arrived = true;
        u.route = null;
        u.etaMin = 0;
        u.etaTurns = 0;
      } else {
        u.route.maneuverRoute = step.remainingRoute ?? mr;
      }
    }

    elapsed += dt;

    // Шаг B: проверка обнаружения / LOS между противоборствующими сторонами на этом подшаге
    const newlyContacted = [];
    for (const obs of aliveUnits) {
      for (const tgt of aliveUnits) {
        if (sideGroup(tgt.side) === sideGroup(obs.side)) continue;
        if (!activeIds.has(obs.id) && !activeIds.has(tgt.id)) continue;
        const d = distanceMeters(obs.position, tgt.position);
        const range = pairDetectRangeM(obs, tgt, activeIds.has(tgt.id) || tgt.movedThisTurn);
        if (d > range) continue;
        if (!losBetween(state, obs, tgt)) continue;

        if (!Array.isArray(obs.detectedEnemyIds)) obs.detectedEnemyIds = [];
        if (!obs.detectedEnemyIds.includes(tgt.id)) obs.detectedEnemyIds.push(tgt.id);
        if (!Array.isArray(tgt.detectedBy)) tgt.detectedBy = [];
        if (!tgt.detectedBy.includes(obs.id)) tgt.detectedBy.push(obs.id);

        const tr = trackers.get(obs.id);
        if (tr && !tr.haltedByContact && !tr.prevDetected.has(tgt.id) && shouldHaltOnFreshContact(obs, d)) {
          newlyContacted.push({ tr, enemy: tgt, d });
        }
      }
    }

    // Применяем остановку в точке контакта и индивидуальную реакцию SOP/ROE одновременно для всех, кто встретил противника на этом подшаге.
    for (const hit of newlyContacted) {
      const { tr, enemy, d } = hit;
      if (tr.haltedByContact) continue;
      const u = tr.u;
      tr.haltedByContact = {
        atMinute: r1(elapsed),
        enemyId: enemy.id,
        enemyName: enemy.name ?? enemy.id,
        distanceM: r1(d),
        mgrs: u.mgrs,
      };
      u.contactHalt = tr.haltedByContact;
      u.haltedBySop = "встречный контакт с " + (enemy.name ?? enemy.id) + " (" + Math.round(d) + " м, мин. " + r1(elapsed) + ") — остановка в точке контакта";
      // Маршрут сохраняем (причина остановки в haltedBySop): пока контакт жив, режим contact удерживает позицию; после снятия контакта движение продолжится.
      recomputeEta(state, u);
      applyContactPointSopReaction(state, u, enemy, d, elapsed, terrainEnv, sink);
    }
  }

  // Финализация перемещений, усталости, топлива, логов и сегментов для минных полей
  for (const tr of trackers.values()) {
    const u = tr.u;
    const mr = tr.initialMr;
    const mode = modeOf(u);
    const movedM = tr.totalMovedM;
    const after = posOf(u.position);
    if (movedM > 0.01 && tr.startPos && after) {
      movements.push({
        unitId: u.id,
        unit: u,
        from: tr.startPos,
        to: after,
        cautious: u.maneuverMode === "stealth" || u.maneuverMode === "contact",
      });
    }
    const fatigueAdd = tr.totalFatigueAdd;
    if (fatigueAdd > 0) {
      for (const s of u.soldiers || []) {
        if (!s || soldierDead(s) || !s.statuses) continue;
        s.statuses.fatigue = r2(clamp((s.statuses.fatigue ?? 0) + fatigueAdd, 0, 100));
      }
    }
    const fuelL = tr.totalFuelL;
    if (fuelL > 0) u.fuelUsedL = r2((u.fuelUsedL ?? 0) + fuelL);
    const speedMps = Number(mr.effectiveSpeedMps) || (mr.etaSec > 0 ? mr.distanceM / mr.etaSec : 0);
    // Направление последнего движения корпуса: maneuver_modes записывает его в bearingDeg при шаге по маршруту.
    // Используется resolveVehicleHullHeading (src/squad_combat.js) для ракурса попадания по технике.
    if (movedM > 0.01) {
      let h = typeof u.bearingDeg === "number" && Number.isFinite(u.bearingDeg) ? u.bearingDeg : null;
      if (h === null && tr.startPos) h = bearingDegBetween(tr.startPos, u.position);
      if (typeof h === "number" && Number.isFinite(h)) u.lastMoveHeadingDeg = ((h % 360) + 360) % 360;
    }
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
      haltedByContact: tr.haltedByContact,
      model: "maneuver_modes",
    };

    if (tr.haltedByContact) {
      out.push({
        unitId: u.id,
        movedM: r1(movedM),
        arrived: false,
        haltedByContact: tr.haltedByContact,
        contactReaction: u.contactReaction,
        position: { lat: u.position.lat, lon: u.position.lon },
        mgrs: u.mgrs,
        etaMin: u.etaMin ?? 0,
        etaTurns: u.etaTurns ?? 0,
        maneuverMode: u.maneuverMode,
        soilFactor: mr.soilFactor ?? null,
      });
    } else if (tr.arrived) {
      addLog(state, "movement", {
        unitId: u.id, side: u.side, category: "движение",
        text: (u.name ?? u.id) + ": пройдено " + Math.round(movedM) + " м в режиме «" + mode.labelRu + "», прибыло в " + u.mgrs + ".",
        details: { ...u.lastMove, mgrs: u.mgrs },
      }, sink);
      out.push({ unitId: u.id, movedM: r1(movedM), arrived: true, position: { lat: u.position.lat, lon: u.position.lon }, mgrs: u.mgrs, etaMin: 0, etaTurns: 0, maneuverMode: u.maneuverMode, soilFactor: mr.soilFactor ?? null });
    } else {
      recomputeEta(state, u);
      const sf = typeof mr.soilFactor === "number" ? mr.soilFactor : 1;
      const slow = sf < 0.8 ? " Грунт/погода (" + (mr.soilClass ?? "грунт") + ", " + (mr.groundState ?? mr.season ?? "") + ") снижает скорость: коэффициент " + r2(sf) + "." : "";
      addLog(state, "movement", {
        unitId: u.id, side: u.side, category: "движение",
        text: (u.name ?? u.id) + ": пройдено " + Math.round(movedM) + " м в режиме «" + mode.labelRu + "» (" + r2(speedMps) + " м/с), позиция " + u.mgrs + ", осталось " + Math.round(u.route.remainingM) + " м, ETA ≈ " + u.etaMin + " мин (" + u.etaTurns + " ход.)." + slow,
        details: { ...u.lastMove, remainingM: u.route.remainingM, etaMin: u.etaMin, etaTurns: u.etaTurns },
      }, sink);
      out.push({ unitId: u.id, movedM: r1(movedM), arrived: false, position: { lat: u.position.lat, lon: u.position.lon }, mgrs: u.mgrs, etaMin: u.etaMin, etaTurns: u.etaTurns, maneuverMode: u.maneuverMode, soilFactor: mr.soilFactor ?? null });
    }
  }

  // Инженерное обеспечение: окапывание, минные поля, проволока, разминирование (src/engineering.js).
  const hasEngWork = hasEngineeringWork(state);
  if (hasEngWork) {
    try {
      const underFireByUnit = {};
      const suppressionByUnit = {};
      for (const u of state.units) {
        if (!u) continue;
        underFireByUnit[u.id] = Boolean(u.underFireThisTurn || u.underFire);
        suppressionByUnit[u.id] = unitSuppression(u);
      }
      const engRes = stepEngineeringTurn(state.engineering, {
        turn: state.turn,
        turnDurationMin: state.turnDurationMin,
        season: soilSeasonFor(state.season),
        units: state.units,
        movements,
        underFireByUnit,
        suppressionByUnit,
        rng: state.rng,
      });
      for (const u of state.units) reconcileUnitEngineeringWork(state, u);
      if (state._turnMeta) state._turnMeta.engineeringReport = engRes;
      for (const l of engRes.logEntries || []) {
        addLog(state, "movement", {
          unitId: l.details?.unitId ?? null,
          category: "инженерное обеспечение",
          text: typeof l === "string" ? l : l.text,
          details: l.details ?? undefined,
        }, sink);
      }
      for (const tr of engRes.transits || []) {
        if (tr.haltMovement && tr.unitId) {
          const u = findUnit(state, tr.unitId);
          if (u) {
            u.route = null;
            u.etaMin = 0;
            u.etaTurns = 0;
            u.haltedBySop = "остановка на минном поле";
          }
        }
        if ((tr.detonations?.length ?? 0) > 0) {
          const u = findUnit(state, tr.unitId);
          recordAar(state, {
            type: "casualty",
            side: u?.side ?? tr.side ?? null,
            unitId: tr.unitId,
            position: u?.position ?? null,
            cause: "Подрыв на минном поле (" + tr.detonations.length + " сраб.)",
            effect: "Подразделение " + (u?.name ?? tr.unitId) + " понесло потери и остановлено",
          });
        }
      }
      for (const u of state.units) {
        if (!unitAlive(u)) continue;
        const fc = getFortificationCoverAt(state.engineering, u);
        if (fc && fc.found && fc.stage && fc.stage !== "none") {
          u.fortificationStage = fc.stage;
          u.dugIn = Boolean(fc.dugIn);
        } else {
          if (u.fortificationStage && u.fortificationStage !== "none") u.fortificationStage = "none";
          if (u.dugIn) u.dugIn = false;
        }
      }
      state.lastEngineeringTurn = {
        digging: engRes.digging?.length ?? 0,
        breaching: engRes.breaching?.length ?? 0,
        transits: engRes.transits?.length ?? 0,
        detonations: (engRes.transits || []).reduce((a, t) => a + (t.detonations?.length ?? 0), 0),
      };
    } catch {
      // Безопасный пропуск.
    }
  }

  return out;
}

function losBetween(state, a, b) {
  try {
    const terrainEnv = getTerrainEnv(state);
    const ctx = { obstacles: state.scene?.obstacles, losObstacles: state.scene?.losObstacles, scene: state.scene, landCoverRaster: terrainEnv?.landCoverRaster ?? null };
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

// ------------------------------------------------------------------ Фаза 4: Обнаружение, FOW, ISTAR, слияние сенсоров

function phaseDetection(state, sink, terrainEnv) {
  const out = [];
  const units = state.units.filter(unitAlive);
  const sensorObservations = [];

  // 4a. Патрули БпЛА и задачи РЭР/РТР (src/istar_tasks.js)
  let istarSummary = { uavsStepped: 0, sigintDetections: 0 };
  if (state.istarTasks) {
    try {
      const hasUavWork = (state.istarTasks.uavs?.length ?? 0) > 0 || (state.istarTasks.uavTasks?.length ?? 0) > 0;
      if (hasUavWork) {
        const logBefore = state.istarTasks.logEntries?.length ?? 0;
        stepIstarTasks(state.istarTasks, state.turnDurationMin, {
          turn: state.turn,
          weather: weatherForState(state) ?? "clear",
          elevationAt: terrainEnv ? (a, b) => terrainEnv.elevationAt(a, b) : undefined,
          rng: state.rng,
        });
        istarSummary.uavsStepped = state.istarTasks.uavs?.length ?? 0;
        for (const l of (state.istarTasks.logEntries || []).slice(logBefore)) {
          addLog(state, "detection", { side: l.side ?? null, category: l.category ?? "ISTAR", text: l.text }, sink);
        }
      }
      if ((state.istarTasks.sigintTasks?.length ?? 0) > 0) {
        const emitters = units.map((u) => ({
          id: u.id,
          side: u.side,
          position: u.position,
          radioId: u.comms?.radioId ?? u.radioId ?? undefined,
          emitting: u.radioSilence !== true,
        }));
        for (const b of state.fireSupport?.batteries || []) {
          if (b?.position) emitters.push({ id: b.id, side: b.side, position: b.position, emitting: true });
        }
        const sigRes = evaluateSigintTasks(state.istarTasks, { emitters, turn: state.turn, elevationAt: terrainEnv ? (a, b) => terrainEnv.elevationAt(a, b) : undefined }, state.rng);
        istarSummary.sigintDetections = Array.isArray(sigRes) ? sigRes.length : 0;
        for (const d of Array.isArray(sigRes) ? sigRes : []) {
          if (d?.estimatedPosition) {
            const obs = {
              sourceType: "sigint",
              side: d.side ?? null,
              position: d.estimatedPosition,
              uncertaintyRadiusM: d.errorRadiusM ?? d.uncertaintyRadiusM ?? 150,
              confidence: d.confidence ?? 0.65,
              turn: state.turn,
              emitterId: d.emitterId ?? null,
            };
            sensorObservations.push(obs);
            try { addSensorContact(state.sensorFusion, obs); } catch { /* ignore */ }
          }
        }
      }
    } catch {
      // Безопасный пропуск.
    }
  }

  const activeSmokeScreens = getActiveSmokeScreens(state);
  // 4b. Попарное обнаружение (сохраняет контракт Волны A для phases[3].results)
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
      const obsVehMod = (obs.damageState || obs.vehicle?.damageState) ? getVehicleComponentModifiers(obs) : null;
      let obsOptic = obs.optic ?? (Array.isArray(obs.optics) && obs.optics[0]) ?? "naked_eye";
      if (obsVehMod && Array.isArray(obsVehMod.opticsAvailable) && obsVehMod.opticsAvailable.length > 0 && !obsVehMod.opticsAvailable.includes(obsOptic)) {
        obsOptic = obsVehMod.opticsAvailable[0];
      }
      const obsOpticsRangeMul = obsVehMod ? obsVehMod.opticsRangeMult : 1;
      let illumMul = 1;
      try {
        const il = resolveOpticalIllumination(obs.position, tgt.position, obsOptic, {
          light: state.light ?? "day",
          weather: weatherForState(state) ?? "clear",
          fireSupport: state.fireSupport,
        });
        if (typeof il?.lightK === "number" && Number.isFinite(il.lightK)) illumMul = il.lightK * (typeof il.rangeBonusMult === "number" && Number.isFinite(il.rangeBonusMult) ? il.rangeBonusMult : 1);
      } catch { /* fallback 1 */ }
      let smokeMul = 1;
      if (activeSmokeScreens.length > 0) {
        try {
          const sm = smokeTransmittanceAlong(obs.position, tgt.position, activeSmokeScreens, obsOptic);
          if (typeof sm?.transmittance === "number" && Number.isFinite(sm.transmittance)) smokeMul = sm.transmittance;
        } catch { /* fallback 1 */ }
      }
      const range = base * tMode.stealth ** -1 * moving * obsMul * (moverClass(obs) === "infantry" ? 1 : 1.2) * illumMul * smokeMul * obsOpticsRangeMul;
      const los = d <= range ? losBetween(state, obs, tgt) : false;
      const detected = d <= range && los;
      if (detected) {
        now.push(tgt.id);
        sensorObservations.push({
          sourceType: "ground_observer",
          observerId: obs.id,
          targetId: tgt.id,
          side: obs.side,
          position: tgt.position,
          confidence: 0.9,
          turn: state.turn,
          vehicleType: vehicleProfileOf(tgt)?.type ?? null,
        });
        reportUnitIntel(state, obs, {
          kind: "contact",
          id: "contact|" + obs.id + "|" + tgt.id + "|" + state.turn,
          sourceType: "ground_observer",
          observerId: obs.id,
          targetId: tgt.id,
          side: obs.side,
          position: tgt.position ? { lat: tgt.position.lat, lon: tgt.position.lon } : null,
          mgrs: tgt.mgrs ?? null,
          distanceM: r1(d),
          turn: state.turn,
        });
        if (!prev.has(tgt.id)) {
          addLog(state, "detection", {
            unitId: obs.id, side: obs.side, category: "обнаружение",
            text: (obs.name ?? obs.id) + " обнаружило " + (tgt.name ?? tgt.id) + " на дистанции " + Math.round(d) + " м (" + tgt.mgrs + ", режим цели «" + tMode.labelRu + "»).",
            details: { targetId: tgt.id, distanceM: r1(d), detectRangeM: r1(range), targetManeuverMode: tMode.id },
          }, sink);
        }
      } else if (prev.has(tgt.id)) {
        addLog(state, "detection", {
          unitId: obs.id, side: obs.side, category: "обнаружение",
          text: (obs.name ?? obs.id) + " потеряло контакт с " + (tgt.name ?? tgt.id) + (los || d > range ? " (вне дальности обнаружения)" : " (LOS перекрыта)") + ".",
          details: { targetId: tgt.id, distanceM: r1(d) },
        }, sink);
      }
      out.push({ observerId: obs.id, targetId: tgt.id, distanceM: r1(d), detectRangeM: r1(range), los, detected });
    }
    obs.detectedEnemyIds = now;
  }
  for (const t of units) t.detectedBy = units.filter((o) => (o.detectedEnemyIds || []).includes(t.id)).map((o) => o.id);

  // 4c. FOW + ISTAR зоны NAI/TAI (src/fow_istar.js)
  let istarTriggers = [];
  try {
    const uavObservers = state.istarTasks ? getUavObservers(state.istarTasks) : [];
    const hasDegradedVehOptics = state.units.some((u) => {
      if (!u || (!u.damageState && !u.vehicle?.damageState)) return false;
      return getVehicleComponentModifiers(u).opticsRangeMult < 1;
    });
    const baseFowUnits = hasDegradedVehOptics
      ? state.units.map((u) => {
          if (!u || (!u.damageState && !u.vehicle?.damageState)) return u;
          const vm = getVehicleComponentModifiers(u);
          if (!(vm.opticsRangeMult < 1)) return u;
          return { ...u, optics: vm.opticsAvailable, optic: vm.opticsAvailable[0] ?? "naked_eye" };
        })
      : state.units;
    const fowUnits = uavObservers.length ? [...baseFowUnits, ...uavObservers] : baseFowUnits;
    updateFogOfWar(state, state.turn, {
      units: fowUnits,
      elevationAt: terrainEnv?.elevationAt,
      sampleStepM: 20,
      smokeClouds: activeSmokeScreens,
      fireSupport: state.fireSupport,
      scene: state.scene,
      light: state.light ?? "day",
      weather: weatherForState(state) ?? "clear",
      rng: state.rng,
    });
    if ((state.intel?.zones?.length ?? 0) > 0) {
      for (const s of ["zsu", "rf"]) {
        const zRes = evaluateIstarZones(state, s, { turn: state.turn, units: fowUnits });
        for (const tr of zRes?.triggers || zRes?.triggered || []) {
          istarTriggers.push(tr);
          addLog(state, "detection", {
            side: s,
            category: "ISTAR",
            text: "Триггер зоны " + (tr.zoneKind ?? "NAI/TAI") + " «" + (tr.zoneName ?? tr.zoneId) + "»: обнаружена активность " + (state?.sideProfiles?.[opposingSide(s)]?.labelRu ? sideRu(opposingSide(s), state) : "противника") + ".",
            details: tr,
          }, sink);
        }
      }
    }
    state.intelViews = {
      zsu: buildIntelViewForSide(state, "zsu", { turn: state.turn }),
      rf: buildIntelViewForSide(state, "rf", { turn: state.turn }),
    };
  } catch {
    // Безопасный пропуск.
  }

  // 4d. Слияние сенсоров и ghost-треки при потере визуального контакта (src/sensor_fusion.js)
  let fusionSummary = { activeTracks: 0, ghostTracks: 0, fusedContacts: 0 };
  try {
    const tracked = trackContacts(state.contactTracker, sensorObservations, state.turn);
    if (tracked && Array.isArray(tracked.tracks)) state.contactTracker = deepClone({ ...tracked, logEntries: [] });
    const allTracks = state.contactTracker?.tracks || [];
    fusionSummary.activeTracks = allTracks.filter((t) => t.status === "active").length;
    fusionSummary.ghostTracks = allTracks.filter((t) => t.status === "ghost").length;
    for (const l of tracked?.logEntries || []) {
      addLog(state, "detection", { category: "сенсоры", text: typeof l === "string" ? l : l.text }, sink);
    }
    const pendingCbr = (state.sensorFusion?.contacts || []).filter((c) => c && c.turn === state.turn);
    const toFuse = [...sensorObservations, ...pendingCbr];
    if (toFuse.length > 0) {
      const fused = fuseSensorContacts(toFuse, { turn: state.turn });
      fusionSummary.fusedContacts = fused?.contacts?.length ?? 0;
      state.lastSensorFusion = deepClone({ turn: state.turn, contacts: fused?.contacts ?? [] });
    }
  } catch {
    // Безопасный пропуск.
  }

  state.lastDetectionMeta = { istar: istarSummary, istarTriggers, sensorFusion: fusionSummary };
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

// ------------------------------------------------------------------ Фаза 5: Огонь, ОВгП, КБР, укрытия DEM

/** Контакты Known стороны уровня detected/identified с расчётной позицией (без Actual). */
function knownThreatsBySide(state) {
  const out = { zsu: [], rf: [] };
  for (const side of ["zsu", "rf"]) {
    const contacts = state?.intel?.contacts?.[side];
    if (!contacts || typeof contacts !== "object") continue;
    for (const c of Object.values(contacts)) {
      if (!c || c.expired) continue;
      const lvl = c.level ?? c.contactLevel;
      if (lvl !== "detected" && lvl !== "identified") continue;
      if (!c.estimatedPosition) continue;
      out[side].push({ id: String(c.contactId ?? c.targetId ?? ""), position: deepClone(c.estimatedPosition) });
    }
    out[side].sort((a, b) => a.id.localeCompare(b.id));
  }
  return out;
}

function contactObservedDestroyed(c) {
  if (!c) return false;
  if (c.destroyed === true || c.reportedDestroyed === true) return true;
  const st = c.reportedStatus;
  if (st && (st.destroyed === true || st.status === "destroyed")) return true;
  if (typeof c.reportedAliveCount === "number" && c.reportedAliveCount <= 0) return true;
  if (Array.isArray(c.reportedSoldiers) && c.reportedSoldiers.length > 0 && c.reportedSoldiers.every((s) => s && s.alive === false)) return true;
  return false;
}

function sideBdaDestroyedTargets(state, side) {
  const out = new Set();
  const store = state?.sideIntel?.[side];
  if (!Array.isArray(store)) return out;
  for (const b of store) {
    if (b && b.kind === "bda" && b.targetId != null && b.targetDestroyed === true) out.add(String(b.targetId));
  }
  return out;
}

/** Опознанные (identified) контакты стороны, считающиеся живыми по Known, как подразделения для перенацеливания. */
function identifiedKnownEnemyUnits(state, side, unitByIdAll) {
  const contacts = state?.intel?.contacts?.[side];
  if (!contacts || typeof contacts !== "object") return [];
  const bdaDestroyed = sideBdaDestroyedTargets(state, side);
  const out = [];
  const seen = new Set();
  for (const c of Object.values(contacts)) {
    if (!c || c.expired) continue;
    const lvl = c.level ?? c.contactLevel;
    if (lvl !== "identified") continue;
    if (c.targetId == null) continue;
    const tid = String(c.targetId);
    if (seen.has(tid)) continue;
    if (contactObservedDestroyed(c) || bdaDestroyed.has(tid)) continue;
    const u = unitByIdAll.get(tid);
    if (!u) continue;
    seen.add(tid);
    out.push(u);
  }
  out.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return out;
}

function phaseCombat(state, sink, options = {}, terrainEnv = null) {
  const engagements = [];
  const engagedPairs = new Set();
  const underFire = new Set();
  const firedSoldierIds = new Set();
  const units = state.units.filter(unitAlive);
  const hasCustomObstacles = Boolean(
    (Array.isArray(state.scene?.obstacles) && state.scene.obstacles.length > 0) ||
    (Array.isArray(state.scene?.losObstacles) && state.scene.losObstacles.length > 0)
  );
  const smokeClouds = getActiveSmokeScreens(state);

  const demEnvPairCache = new Map();
  // Known каждой стороны для перенацеливания между очередями: только опознанные (identified) контакты,
  // сопоставленные с подразделением через contact.targetId (а не contactId вида "C-zsu-1").
  // Обнаруженные, но не опознанные (detected) контакты исключены: их личность стороне неизвестна,
  // а targetId такого контакта — Actual-идентичность, которую нельзя использовать для выбора цели;
  // огонь по площади по расчётной позиции detected-контакта вне рамок этой модели.
  // knownThreatsBySide (позиции для курса корпуса техники) не меняется.
  // Состояние «жива» берётся из Known: контакт остаётся кандидатом, пока не отмечен уничтоженным
  // (reportedAliveCount === 0 / все reportedSoldiers мертвы / статус destroyed) или пока собственная
  // BDA стороны не зафиксировала targetDestroyed. Actual-гибель без наблюдения не исключает цель.
  const knownBySide = knownThreatsBySide(state);
  const unitByIdAll = new Map(state.units.filter(Boolean).map((u) => [String(u.id), u]));
  const knownEnemyUnitsBySide = {
    zsu: identifiedKnownEnemyUnits(state, "zsu", unitByIdAll),
    rf: identifiedKnownEnemyUnits(state, "rf", unitByIdAll),
  };
  const buildBaseCtx = () => ({
    rng: state.rng,
    turn: state.turn,
    turnDurationMin: state.turnDurationMin,
    obstacles: state.scene?.obstacles,
    losObstacles: state.scene?.losObstacles,
    scene: state.scene,
    terrain: state.terrain ?? undefined,
    coverBySoldierId: state.coverBySoldierId && typeof state.coverBySoldierId === "object" ? { ...state.coverBySoldierId } : undefined,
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
    const nearbyUnits = p.target?.position
      ? state.units.filter((x) => x && x !== p.target && unitAlive(x) && x.position && sideGroup(x.side) === sideGroup(p.target.side) && distanceMeters(x.position, p.target.position) <= 50)
      : [];
    if (useOoda && defenderReturnAllowed) {
      const eng = resolveSquadEngagement(p.u, p.target, {
        ...p.ctx,
        nearbyUnits,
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
      res = resolveSquadVolley(p.u, p.target, { ...p.ctx, nearbyUnits, defenderMoraleAccuracyMult: defenderMorMod.fireAccuracy, defenderRoeMode: defenderRoe?.roeMode ?? null, returnFire: defenderReturnAllowed, firedSoldierIds, fireIntensity });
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
      // Передача выстрела в КБР противника (src/sensor_fusion.js) с учётом РЭБ против РЛС (OECM).
      if (battery?.position && mission?.target && (state.cbrRadars?.length ?? 0) > 0) {
        const bSide = sideGroup(battery.side);
        const ewJammers = Array.isArray(state.ewJammers) ? state.ewJammers : [];
        const oecmReports = [];
        for (const radar of state.cbrRadars) {
          if (!radar || radar.active === false) continue;
          if (radar.side && bSide && sideGroup(radar.side) === bSide) continue;
          try {
            let effectiveRadar = radar;
            let oecm = null;
            if (ewJammers.length > 0) {
              oecm = evaluateRadarOecm(radar, ewJammers, { turn: state.turn });
              if (oecm && oecm.jammed) {
                const m = oecm.rangeMultiplier;
                const effKm = Math.max(0.1, oecm.effectiveRangeM / 1000);
                effectiveRadar = {
                  ...radar,
                  rangeKm: typeof radar.rangeKm === "number" ? radar.rangeKm * m : effKm,
                  mortarRangeKm: typeof radar.mortarRangeKm === "number" ? radar.mortarRangeKm * m : effKm,
                  artyRangeKm: typeof radar.artyRangeKm === "number" ? radar.artyRangeKm * m : effKm,
                  mlrsRangeKm: typeof radar.mlrsRangeKm === "number" ? radar.mlrsRangeKm * m : effKm,
                };
                oecmReports.push({ radarId: radar.id ?? null, side: radar.side ?? null, rangeMultiplier: oecm.rangeMultiplier, effectiveRangeM: oecm.effectiveRangeM, affectingJammerIds: oecm.affectingJammerIds, emitters: oecm.emitters });
                addLog(state, "combat", {
                  side: radar.side ?? null,
                  category: "РЭБ",
                  text: "Помехи РЭБ снизили дальность " + (oecm.radarNameRu ?? radar.id ?? "РЛС КБР") + " до " + Math.round(oecm.effectiveRangeM) + " м (×" + oecm.rangeMultiplier + ").",
                  details: { radarId: radar.id ?? null, rangeMultiplier: oecm.rangeMultiplier, affectingJammerIds: oecm.affectingJammerIds },
                }, sink);
              }
            }
            const cbr = trackArtilleryShot(
              effectiveRadar,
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
        if (oecmReports.length > 0) {
          state.lastRadarOecm = { turn: state.turn, reports: oecmReports };
        }
      }
      // Автоматическая смена огневой позиции батареи ИИ или игрока с включённым autoDisplace при критическом риске КБР.
      if (battery?.position) {
        const bSide = sideGroup(battery.side);
        const streak = fs.batteryStreaks?.[battery.id];
        const posture = getBatteryPostureState(battery, state.turn);
        const busyDisplacing = battery.displacement && Number.isFinite(battery.displacement.untilTurn) && state.turn < battery.displacement.untilTurn;
        const canAutoDisplace = battery.autoDisplace === true || (bSide && !isPlayerControlledSide(state, bSide) && battery.autoDisplace !== false);
        if (canAutoDisplace && posture === "deployed" && !busyDisplacing && streak?.risk === "critical") {
          const angle = (state.rng?.next ? state.rng.next() : 0.25) * Math.PI * 2;
          const shiftM = 400 + (state.rng?.next ? state.rng.next() : 0.5) * 250;
          const movedPos = offsetMeters(battery.position, Math.cos(angle) * shiftM, Math.sin(angle) * shiftM);
          const dRes = requestBatteryDisplacement(fs, battery.id, movedPos, {
            side: battery.side,
            turn: state.turn,
            turnDurationMin: state.turnDurationMin,
          });
          if (dRes?.ok) {
            addLog(state, "combat", {
              side: battery.side ?? null,
              category: "огневая поддержка",
              text: "ОВгП: " + (battery.nameRu ?? battery.id) + " автоматически меняет позицию из-за высокого риска КБР (готовность — ход " + dRes.readyTurn + ").",
              details: { batteryId: battery.id, readyTurn: dRes.readyTurn, lostMinutes: dRes.lostMinutes, auto: true },
            }, sink);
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
  const ds = u.damageState ?? u.vehicle?.damageState ?? null;
  const vehicleComponents = ds?.components
    ? {
        optics: ds.components.optics?.status ?? "ok",
        weapons: ds.components.weapons?.status ?? "ok",
        mobility: ds.components.mobility?.status ?? "ok",
        comms: ds.components.comms?.status ?? "ok",
        missionKill: Boolean(ds.missionKill || ds.destroyed),
      }
    : null;
  const linkedBty = Array.isArray(state?.fireSupport?.batteries)
    ? state.fireSupport.batteries.find((b) => b && (String(b.sourceUnitId ?? "") === String(u.id) || String(b.id) === String(u.id)))
    : null;
  const batteryControl = linkedBty
    ? (() => {
        const dt = getBatteryDisplacementTimes(linkedBty);
        const posture = getBatteryPostureState(linkedBty, state.turn);
        return {
          batteryId: linkedBty.id,
          nameRu: linkedBty.nameRu || linkedBty.id,
          posture,
          postureReadyTurn: typeof linkedBty.postureUntilTurn === "number" ? linkedBty.postureUntilTurn : null,
          autoDisplace: linkedBty.autoDisplace === true,
          displaceMin: dt.displaceMin,
          marchMin: dt.marchMin,
          emplaceMin: dt.emplaceMin,
        };
      })()
    : null;

  const mountControl = unitHasVehicleForMount(u) && !pureVehicleUnit(u)
    ? (() => {
        const passengers = (u.soldiers || []).filter((s) => s && !soldierDead(s) && !isVehicleCrewSoldier(s));
        const isDismounted = u.mountIntent === "dismount"
          || u.dismounted === true
          || (passengers.length > 0 && passengers.some((s) => s.dismounted === true || s.mounted === false));
        const unusable = vehicleUnusableForMount(u);
        return {
          hasVehicle: true,
          dismounted: isDismounted,
          status: isDismounted ? "dismounted" : "mounted",
          statusRu: isDismounted ? "Спешились" : "По машинам",
          canMount: !unusable,
          canDismount: true,
        };
      })()
    : null;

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
    vehicleComponents,
    batteryControl,
    mountControl,
    status,
    statusRu,
  };
}

/**
 * Ручная команда смены огневой позиции батареи ОВгП.
 */
export function displaceFireSupportBattery(state, batteryId, newPosition = null, opts = {}) {
  const fs = state?.fireSupport;
  if (!fs) return { ok: false, reason: "Состояние огневой поддержки не найдено." };
  const side = opts.side ?? state.playerSide ?? null;
  const res = requestBatteryDisplacement(fs, batteryId, newPosition, {
    side,
    turn: opts.turn ?? state.turn,
    turnDurationMin: opts.turnDurationMin ?? state.turnDurationMin,
  });
  if (res?.ok) {
    addLog(state, "orders", {
      side,
      category: "огневая поддержка",
      text: "ОВгП: приказана смена огневой позиции батареи " + batteryId + " (готовность — ход " + res.readyTurn + ").",
      details: { batteryId, readyTurn: res.readyTurn, lostMinutes: res.lostMinutes },
    });
  }
  return res;
}

export function stowFireSupportBattery(state, batteryId, opts = {}) {
  const fs = state?.fireSupport;
  if (!fs) return { ok: false, reason: "Состояние огневой поддержки не найдено." };
  const side = opts.side ?? state.playerSide ?? null;
  const res = stowBattery(fs, batteryId, {
    side,
    turn: opts.turn ?? state.turn,
    turnDurationMin: opts.turnDurationMin ?? state.turnDurationMin,
  });
  if (res?.ok && !res.already) {
    addLog(state, "orders", {
      side,
      category: "огневая поддержка",
      text: "ОВгП: батарея " + batteryId + " сворачивается (" + res.durationMin + " мин, готовность к маршу — ход " + res.readyTurn + ").",
      details: { batteryId, posture: res.posture, readyTurn: res.readyTurn, durationMin: res.durationMin },
    });
  }
  return res;
}

export function deployFireSupportBattery(state, batteryId, opts = {}) {
  const fs = state?.fireSupport;
  if (!fs) return { ok: false, reason: "Состояние огневой поддержки не найдено." };
  const side = opts.side ?? state.playerSide ?? null;
  const res = deployBattery(fs, batteryId, {
    side,
    turn: opts.turn ?? state.turn,
    turnDurationMin: opts.turnDurationMin ?? state.turnDurationMin,
  });
  if (res?.ok && !res.already) {
    addLog(state, "orders", {
      side,
      category: "огневая поддержка",
      text: "ОВгП: батарея " + batteryId + " разворачивается (" + res.durationMin + " мин, готовность к огню — ход " + res.readyTurn + ").",
      details: { batteryId, posture: res.posture, readyTurn: res.readyTurn, durationMin: res.durationMin },
    });
  }
  return res;
}

export function setFireSupportBatteryAutoDisplace(state, batteryId, enabled, opts = {}) {
  const fs = state && state.fireSupport;
  if (!fs) return { ok: false, reason: "Состояние огневой поддержки не найдено." };
  const side = opts.side ?? state.playerSide ?? null;
  const res = setBatteryAutoDisplace(fs, batteryId, enabled, {
    side,
    turn: opts.turn ?? state.turn,
  });
  if (res?.ok) {
    addLog(state, "orders", {
      side,
      category: "огневая поддержка",
      text: "ОВгП: автосмена позиции батареи " + batteryId + " " + (res.autoDisplace ? "включена" : "выключена")
        + " (сворачивание " + res.displaceMin + " мин, разворачивание " + res.emplaceMin + " мин).",
      details: { batteryId, autoDisplace: res.autoDisplace, displaceMin: res.displaceMin, emplaceMin: res.emplaceMin },
    });
  }
  return res;
}

/**
 * Ручная команда погрузки / выгрузки подразделения на технике:
 * mode: "mount" («По машинам») | "dismount" («Спешиться») | "toggle".
 */
export function setUnitMountState(state, unitId, mode = "toggle") {
  const u = findUnit(state, unitId);
  if (!u) return { ok: false, reasonRu: "Подразделение не найдено." };
  if (!unitHasVehicleForMount(u)) return { ok: false, reasonRu: "У подразделения нет техники для погрузки." };
  const passengers = (u.soldiers || []).filter((s) => s && !soldierDead(s) && !isVehicleCrewSoldier(s));
  const curDismounted = u.mountIntent === "dismount"
    || u.dismounted === true
    || (passengers.length > 0 && passengers.some((s) => s.dismounted === true || s.mounted === false));
  const next = mode === "toggle" ? (curDismounted ? "mount" : "dismount") : mode;
  if (next !== "mount" && next !== "dismount") {
    return { ok: false, reasonRu: "Некорректный режим погрузки: " + mode };
  }
  if (next === "mount" && vehicleUnusableForMount(u)) {
    return { ok: false, reasonRu: "Машина выведена из строя — посадка невозможна." };
  }
  applyMountIntent(u, next);
  u.mounted = next === "mount";
  u.dismounted = next === "dismount";
  const statusRu = next === "mount" ? "По машинам" : "Спешились";
  addLog(state, "orders", {
    unitId: u.id,
    side: u.side,
    category: "приказ",
    text: (u.name ?? u.id) + ": " + statusRu + ".",
    details: { mountIntent: next },
  });
  return { ok: true, unitId: u.id, mountIntent: next, status: next === "mount" ? "mounted" : "dismounted", statusRu };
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
