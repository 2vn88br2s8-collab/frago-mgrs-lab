Warning: truncated output (original token count: 93989)
Total output lines: 8049

// ui/mgrs_app.js — Оркестратор боевого Dark Tactical Command HUD для frago-mgrs-lab.
// Волна A4: подключение реального игрового цикла (turn_engine, maneuver_modes, tccc_turn_bridge, victory)
// при сохранении P0 (save_history), P1 (Приказы: N/M), P2 (легенда-тултип) и стандарта HUD.

import { createRadialMenu } from "./radial_menu.js";
import { mountHudNext } from "./hud_next.js?v=20270101-r16";
import { createUnitSplitModal } from "./unit_split_ui.js";
import {
  isDetachmentUnit,
  detachmentSuffixOf,
  mergeCheck,
  buildSplitOrder,
  buildMergeOrder,
  dispatchSplitOrder,
  dispatchMergeOrder,
  hqTreeRows,
  queuedSplitMergeOrders,
  turnRefusalMessages,
} from "./unit_split_adapter.js";
import {
  chainSpecForRadialAction,
  enqueueChainMove,
  enqueueChainAction,
  buildQueuedRoutesForLayer,
  invalidateQueuedRoutesCache,
  formatManeuverPrompt,
  hasCurrentOrder,
  createOrderChainControls,
  buildChainListModel,
} from "./order_chain_ui.js";
import * as cardRoster from "./mgrs_card_roster.js";
import { createMgrsMapLayer } from "./mgrs_map_layer.js";
import * as combatStatusUi from "./combat_status_ui.js";
import * as symbolsLayer from "./mgrs_symbols_layer.js";
import { resolveSquadVolley, weaponProfile } from "../src/squad_combat.js";
import { createRng } from "../src/rng.js";
import { latLonToMgrs, mgrsToLatLon, distanceMeters, azimuthDeg } from "../src/mgrs.js";
import { mountCoaIstarUI } from "./mgrs_coa_istar_ui.js";
import { mountMenuMdmpUI } from "./mgrs_menu_mdmp.js";
import { generatePlatoon, inflictWound, applyTcccTreatment, refreshSoldierMedicalState } from "../src/soldier_model.js";
import { computeLineOfSight } from "../src/physical_los.js";
import { renderActionSvg } from "../src/nato_symbol_renderer.js";
import { getSoilAtLatLon } from "../src/theater_soil_map.js";
import {
  DEFAULT_STORAGE_KEY,
  createHistoryStore,
  recordTurnSnapshot,
  listTurns,
  rewindToTurn,
  exportSaveJson,
  importSaveJson,
  saveToStorage,
  loadFromStorage,
  createAutosaveScheduler,
} from "../src/save_history.js";
import {
  createAutosaveStorage,
  parseAutosavePointer,
  AUTOSAVE_RECORD_FORMAT,
  stripOnlineTerrainFromSaveJson,
  historyStoreWithoutOnlineTerrain,
} from "../src/save_compact.js";
import SANDBOX_SAVE_DATA from "../data/sandbox_save.json" with { type: "json" };
import ENGINE_AREA_DEFAULTS from "../data/engine_area_defaults.json" with { type: "json" };
import UI_DISPLAY_PARAMS from "../data/ui_display_params.json" with { type: "json" };
import { createLegendTooltip, DEFAULT_LAYER_BUTTON_SELECTOR } from "./mgrs_legend_tooltip.js";
import { createRoutePicker } from "./route_picker_ui.js";
import { createCrossingPanel, crossingRadialItem, describeCrossingTap, hitKnownCrossing, isEngineerUnit } from "./crossing_panel_ui.js";
import {
  createGameState,
  resolveTurn as engineResolveTurn,
  setUnitOrder as engineSetUnitOrder,
  setUnitFireTarget as engineSetUnitFireTarget,
  setUnitRoute as engineSetUnitRoute,
  isPlayerControllable,
  serializeGameState,
  MANEUVER_MODES as ENGINE_MANEUVER_MODES,
  ensureCasevacState,
  setCasevacStaging,
  submitCasevacRequest,
  enqueueChainedOrder,
  cancelLastChainOrder,
  clearUnitChain,
  getUnitCombatStatus,
  buildTurnSummary,
  setMarchContactReaction,
  attachBattleTerrain,
  isBattleTerrainPending,
  attachBattleWeather,
  isBattleWeatherPending,
  setSideDoctrine,
  setUnitDoctrine,
  clearUnitDoctrine,
  getEffectiveUnitDoctrine,
  registerVehicleCasevacApi,
} from "../src/turn_engine.js";
import { vehicleCasevacApi } from "../src/vehicle_casevac.js";
import {
  MANEUVER_MODE_LIST,
  getManeuverMode,
  formatEtaLabel,
} from "../src/maneuver_modes.js";
import {
  requestCasevac as bridgeRequestCasevac,
  getUnitTcccStatus,
} from "../src/tccc_turn_bridge.js";
import {
  buildDoctrineBattleConfig,
  createDoctrineState,
  updateDoctrineState,
  evaluateDoctrinalVictory,
} from "../src/victory.js";
import {
  createIntelState,
  updateFogOfWar,
  buildIntelViewForSide,
} from "../src/fow_istar.js";
import {
  createSensorFusionState,
  fuseSensorContacts,
  trackArtilleryShot,
  locateSigintEmitter,
  listCounterBatteryRadars,
  listSigintStations,
} from "../src/sensor_fusion.js";
import {
  planAiTurn,
  applyAiOrders,
} from "../src/ai_commander.js";
import {
  evaluateStateComms,
  applyCommsToState,
  canReceiveNewOrder,
} from "../src/comms_ew.js";
import {
  updateMorale,
} from "../src/morale.js";
import {
  createFireSupportState,
  addBattery,
  requestFireMission,
  advanceFireSupportTurn,
  FIRE_SUPPORT_ASSETS,
} from "../src/fire_support.js";
import {
  listFireSupportBatteries,
  previewFireMission,
  submitFireMission,
  planFireZone,
  triggerFireZone,
  cancelFireZone,
} from "../src/fire_mission_api.js";
import { mountSideDoctrineSection, mountUnitDoctrineSection } from "./doctrine_ui.js";
import { mountFireMissionPanel, mountFireZoneSection } from "./fire_mission_ui.js";
import { createDangerCloseModal } from "./danger_close_modal.js";
import {
  createEngineeringState,
  startDigging,
  startBreaching,
  stepEngineeringTurn,
  getEngineeringView,
  startSquadObstacle,
  toGrid,
  buildEngineeringOrderPayload,
} from "../src/engineering.js";
import { openEngineeringPanel } from "./engineering_ui.js";
import {
  createDeploymentPhase,
  setDeploymentTemplate,
  getDeploymentView,
  validateDeploymentMove,
  moveDeploymentUnit,
  commitDeployment,
  validateContactAxis,
  DEFAULT_TERRAIN_COVERAGE_BOUNDS,
  getSandboxReliefRequest,
  assignStrongpointObjectives,
} from "../src/sandbox_deployment.js";
import { getLogisticsView, createReserveGroup, releaseReserveGroup } from "../src/quick_battle.js";
import { loadBattleTerrain, restoreBattleTerrain, BATTLE_TERRAIN_FALLBACK_LABEL_RU } from "../src/battle_terrain_online.js";
import { createBattleTerrainStatusUI, TERRAIN_OFFLINE_NOTE_RU, formatRestoreMismatchRu } from "./battle_terrain_ui.js";
import { loadBattleWeather, restoreBattleWeather, battleWeatherHour } from "../src/environment_weather.js";
import { getAttackerObjectives } from "../src/quick_battle.js";
import { getVictoryStatusForSide } from "../src/victory.js";
import STRUCTURES_DATA from "../data/sandbox_structures.json" with { type: "json" };
import { createDeploymentUI } from "./deployment_ui.js";
import { attachBottomSheet } from "./bottom_sheet.js";
import { createLogisticsTab, nakazSignSvg, renderAssetQueueHtml } from "./logistics_ui.js";
import { getAssetQueue } from "../src/quick_battle.js";
import { getLogisticsDashboard } from "../src/quick_battle.js";
import { readLogisticsDashboard } from "../src/logistics_dashboard.js";
import { createContactAxisUI, CONTACT_AXIS_MAX_LENGTH_M, CONTACT_AXIS_TOO_LONG_RU } from "./contact_axis_ui.js";
import { findFortificationCoverForPoint } from "../src/engineering_viz.js";
import { createQuickBattleModal, createPoligonModal } from "./quick_battle_modal.js";
import { buildSandboxScenarioWithPersonnel } from "../src/sandbox_personnel_factory.js";
import { applySandboxScenarioToState, battleStartIso, battleWeatherSourceForSetup, restoreSandboxBattleDate } from "../src/quick_battle.js";
import { listBattleReconAssets } from "../src/battle_assets.js";
import {
  isPoligonState,
  isZsuFactionSide,
  sideLabelRu,
  unitSideColor,
  poligonHqRadioId,
  readSandboxVictoryResult,
  sandboxVictoryBannerText,
  sandboxVictoryAarHtml,
  relabelSideText,
} from "./poligon_ui.js";
import { mountTacticalPanels, buildMapPointCardHtml } from "./tactical_panels.js";
import {
  createOrderQueue,
  enqueueOrder,
  cancelQueuedOrder,
  listQueuedOrders,
} from "../src/order_queue.js";
import { stepHigherHqTurn, sanitizeHigherHqState } from "../src/higher_hq_reserves.js";
import {
  createCausalityLog,
  recordCausalEvent,
  buildAarReport,
} from "../src/aar_causality.js";
import { battleFrameOption } from "../src/battle_grid_frame.js";

export const DEFAULT_SECTOR_ARC_DEG = 60;
export const DEFAULT_OBSERVATION_RANGE_M = 600;

/** Нормализация компасного азимута в [0, 360). */
export function normalizeBearingDeg(deg, fallback = 90) {
  const n = Number(deg);
  if (!Number.isFinite(n)) return ((Number(fallback) % 360) + 360) % 360;
  const mod = ((n % 360) + 360) % 360;
  const rounded = Math.round(mod * 10) / 10;
  return rounded >= 360 ? 0 : rounded;
}

/** Ограничение угла сектора в тактических пределах [20°, 180°]. */
export function clampSectorArcDeg(deg, fallback = DEFAULT_SECTOR_ARC_DEG) {
  const n = Number(deg);
  const v = Number.isFinite(n) ? n : fallback;
  return Math.max(20, Math.min(180, Math.round(v * 10) / 10));
}

/** Ограничение дальности сектора наблюдения [150 м, 2500 м]. */
export function clampObservationRangeM(rangeM, fallback = DEFAULT_OBSERVATION_RANGE_M) {
  const n = Number(rangeM);
  const v = Number.isFinite(n) ? n : fallback;
  return Math.max(150, Math.min(2500, Math.round(v)));
}

// Единый светло-голубой цвет всех дружественных подразделений ЗСУ (APP-6D friendly stroke).
export const FRIENDLY_COLOR = "#93c5fd";
export const HOSTILE_COLOR = "#fca5a5";

/** Допустимые значения unit.tacticalAction (null — действие не назначено). */
export const TACTICAL_ACTIONS = Object.freeze([
  "attack_by_fire",
  "ambush",
  "support_by_fire",
  "defend",
  "assault",
  "block",
  "suppress",
  "recon",
  "withdraw",
  "advance_to_contact",
]);

export const TACTICAL_ACTION_LABELS_RU = Object.freeze({
  attack_by_fire: "Атака огнём",
  ambush: "Засада",
  support_by_fire: "Поддержка огнём",
  defend: "Оборона",
  assault: "Штурм",
  block: "Блокирование",
  suppress: "Подавление",
  recon: "Разведка",
  withdraw: "Отход",
  advance_to_contact: "Движение к контакту",
});

export const MANEUVER_MODE_SHORT_RU = Object.freeze({
  fast: "Быстро",
  stealth: "Скрытно",
  contact: "Контакт",
  assault: "Штурм",
  withdraw: "Отход",
});

/** Действия радиального меню, отложенные до Волны C (явно помечены как недоступные). */
export const WAVE_C_PENDING_ACTIONS = Object.freeze({});

// Приказы неизменённого радиального меню → тактическое действие подразделения.
const RADIAL_TO_TACTICAL_ACTION = Object.freeze({
  maneuver_assault: "assault",
  maneuver_withdraw: "withdraw",
  maneuver_contact: "advance_to_contact",
  fire_target: "attack_by_fire",
  fire_prep: "support_by_fire",
  fire_jfs: "suppress",
  def_stealth: "ambush",
  def_combat: "defend",
  def_dig: "defend",
  def_mines: "block",
});

const RADIAL_TO_MANEUVER_MODE = Object.freeze({
  maneuver_fast: "fast",
  maneuver_stealth: "stealth",
  maneuver_contact: "contact",
  maneuver_assault: "assault",
  maneuver_withdraw: "withdraw",
});

function isSoldierDead(s) {
  return !s || s.alive === false || s.statuses?.casualtyStatus === "dead" || s.statuses?.consciousness === "dead";
}

function isAbleBodied(s) {
  if (isSoldierDead(s)) return false;
  const st = s.statuses || {};
  if (st.consciousness && st.consciousness !== "conscious") return false;
  if (st.casualtyStatus === "wounded_incapacitated") return false;
  if (st.canAssistSquad === false) return false;
  return true;
}

function clsChargesOf(s) {
  const n = Number(s?.equipment?.clsBag?.chargesRemaining);
  return Number.isFinite(n) ? n : 0;
}

export function findClsProvider(unit, state) {
  const pools = [];
  const medicsOf = (u) => {
    const list = Array.isArray(u?.soldiers) ? [...u.soldiers] : [];
    if (u?.medic) list.push(u.medic);
    return list.filter((s) => s && (s.isPlatoonMedic || s.equipment?.clsBag) && s.equipment?.clsBag);
  };
  pools.push(medicsOf(unit));
  const others = [];
  for (const u of state?.units || []) {
    if (!u || u === unit || (unit?.id && u.id === unit.id)) continue;
    if (unit?.side && u.side !== unit.side) continue;
    others.push(...medicsOf(u));
  }
  pools.push(others);
  for (const pool of pools) {
    const m = pool.find((s) => isAbleBodied(s) && clsChargesOf(s) > 0);
    if (m) return m;
  }
  for (const pool of pools) {
    if (pool.length) return pool[0];
  }
  return null;
}

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function routePointsOf(route) {
  if (!route) return null;
  if (Array.isArray(route)) return route.length ? route : null;
  if (Array.isArray(route.points) && route.points.length) return route.points;
  if (Array.isArray(route.waypoints) && route.waypoints.length) return route.waypoints;
  return null;
}

function buildInitialState() {
  const zsuAnchor = { ...ENGINE_AREA_DEFAULTS.defaultUnitAnchors.zsu };
  const rfAnchor = { ...ENGINE_AREA_DEFAULTS.defaultUnitAnchors.rf };

  const zsuPlatoon = generatePlatoon({
    side: "zsu",
    templateId: "mechanized_platoon",
    anchorMgrs: latLonToMgrs(zsuAnchor.lat, zsuAnchor.lon, 1),
    seed: 101,
  });
  const rfPlatoon = generatePlatoon({
    side: "rf",
    templateId: "mechanized_platoon",
    anchorMgrs: latLonToMgrs(rfAnchor.lat, rfAnchor.lon, 1),
    seed: 202,
  });

  const zsuAll = zsuPlatoon.soldiers || [];
  const bySquad = (...ids) => zsuAll.filter((s) => ids.includes(s.squadId));
  const zsuSquad1 = bySquad("hq", "sq1");
  const zsuSquad2 = bySquad("sq2");
  const zsuSquad3 = bySquad("sq3");
  const rfSoldiers = (rfPlatoon.soldiers || []).slice(0, 8);

  const demoWounded = [
    zsuSquad1.find((s) => !s.isPlatoonMedic && s.billetId === "platoon_sergeant"),
    zsuSquad2.find((s) => s.billetId === "rifleman"),
    zsuSquad3.find((s) => s.billetId === "rifleman"),
  ];
  for (const s of demoWounded) {
    if (!s) continue;
    inflictWound(s, { severity: "light", location: "arm", woundType: "shrapnel" });
    refreshSoldierMedicalState(s);
  }

  const mkUnit = (id, name, shortName, side, lat, lon, soldiers) => {
    const soil = getSoilAtLatLon(lat, lon);
    return {
      id,
      name,
      shortName,
      side,
      position: { lat, lon },
      mgrs: latLonToMgrs(lat, lon, 1),
      soilLabel: soil?.textureRu || soil?.usdaClass || "суглинок",
      suppression: 0,
      ammoPct: 100,
      soldiers,
      color: side === "rf" ? HOSTILE_COLOR : FRIENDLY_COLOR,
      maneuverMode: "contact",
      tacticalAction: null,
      sectorBearingDeg: null,
      sectorArcDeg: DEFAULT_SECTOR_ARC_DEG,
      observationSector: null,
      route: null,
      fireTargetId: null,
    };
  };

  const rawUnits = [
    mkUnit("zsu_1sq", "1-е отделение (ЗСУ)", "1-е отд.", "zsu", zsuAnchor.lat, zsuAnchor.lon, zsuSquad1),
    mkUnit("zsu_2sq", "2-е отделение (ЗСУ)", "2-е отд.", "zsu", zsuAnchor.lat + 0.0022, zsuAnchor.lon - 0.0032, zsuSquad2),
    mkUnit("zsu_3sq", "3-е отделение (ЗСУ)", "3-е отд.", "zsu", zsuAnchor.lat - 0.0022, zsuAnchor.lon + 0.0032, zsuSquad3),
    mkUnit("rf_1sq", "1-я штурм. группа (РФ)", "1-я РФ", "rf", rfAnchor.lat, rfAnchor.lon, rfSoldiers),
    mkUnit("rf_2sq", "2-я штурм. группа (РФ)", "2-я РФ", "rf", rfAnchor.lat + 0.0135, rfAnchor.lon + 0.0195, (rfPlatoon.soldiers || []).slice(8, 16)),
  ];

  const gameState = createGameState({
    seed: 20220224,
    turn: 1,
    turnDurationMin: 10,
    startClock: "11:00",
    season: "summer",
    playerSide: "zsu",
    scenarioName: UI_DISPLAY_PARAMS.defaultScenarioNameRu || "AO (MGRS)",
    units: rawUnits,
  });

  const doctrineConfig = buildDoctrineBattleConfig({
    combatType: "defense",
    attackerSide: "rf",
    defenderSide: "zsu",
    maxTurns: 33,
  });
  const doctrineState = createDoctrineState(doctrineConfig);

  gameState.maxTurns = 33;
  gameState.activeSide = "zsu";
  gameState.phaseLabel = "Планирование: ЗСУ";
  gameState.activeMgrs = gameState.units[0].mgrs;
  gameState.activeSoilLabel = gameState.units[0].soilLabel;
  gameState.selectedUnitId = gameState.units[0].id;
  gameState.lastFriendlyUnitId = gameState.units[0].id;
  gameState.sheetExpanded = false;
  gameState.pendingAction = null;
  gameState.doctrineConfig = doctrineConfig;
  gameState.doctrineState = doctrineState;
  gameState.initialUnitsSnapshot = serializeGameState({ units: gameState.units }).units;
  gameState.victoryStatus = null;

  // Волна B+C: туман войны, слияние сенсоров, связь/РЭБ, мораль, ОВгП, инженерка, AAR-причинность
  gameState.fowEnabled = true;
  gameState.intel = createIntelState();
  gameState.sensorFusion = createSensorFusionState();
  gameState.sensorEvents = [];
  gameState.fusedContacts = [];
  gameState.intelView = null;
  gameState.intelVisibleEnemyIds = [];
  gameState.hq = [
    { id: "hq_zsu", side: "zsu", position: { lat: zsuAnchor.lat - 0.002, lon: zsuAnchor.lon - 0.003 }, radioId: "harris_prc_152" },
    { id: "hq_rf", side: "rf", position: { lat: rfAnchor.lat + 0.010, lon: rfAnchor.lon + 0.014 }, radioId: "azart_r187p1" },
  ];

  gameState.fireSupport = createFireSupportState({ turn: Math.max(0, (gameState.turn || 1) - 1), turnMinutes: gameState.turnDurationMin || 10 });
  addBattery(gameState.fireSupport, {
    id: "zsu_bty_1",
    side: "zsu",
    asset: "mortar_120",
    nameRu: "Миномётная батарея 120 мм (ЗСУ)",
    position: { lat: zsuAnchor.lat - 0.0045, lon: zsuAnchor.lon - 0.0075 },
    ammo: { he: 24, smoke: 12, illum: 4 },
  });
  addBattery(gameState.fireSupport, {
    id: "rf_bty_1",
    side: "rf",
    asset: "mortar_120",
    nameRu: "Миномётная батарея 120 мм (РФ)",
    position: { lat: rfAnchor.lat + 0.012, lon: rfAnchor.lon + 0.016 },
    ammo: { he: 24, smoke: 8, illum: 4 },
  });

  gameState.engineering = createEngineeringState({ turn: 1 });
  gameState.causalityLog = createCausalityLog({ battleId: UI_DISPLAY_PARAMS.defaultBattleId || "ao_1", playerSide: "zsu" });

  // Первичная оценка связи и морали
  const initComms = evaluateStateComms(gameState);
  applyCommsToState(gameState, initComms);
  updateMorale(gameState, { turn: 1, commsState: initComms });

    // Приводим начальный журнал к единому формату renderBattleLog ({ time, kind, text })
  gameState.log = [
    { time: gameState.clock, kind: "система", text: "Операция начата: район операции готов к планированию." },
    { time: gameState.clock, kind: "разведка", text: `Обнаружен контакт: ${gameState.units[3].name} в ${gameState.units[3].mgrs}.` },
  ];

  return gameState;
}

const LAYER_META = [
  { key: "topo", label: "Топокарта OpenTopoMap / OSM", sub: "2D подложка без 3D" },
  { key: "mgrsGrid", label: "Координатная сетка MGRS", sub: "Метровая сетка без гексов" },
  { key: "soil", label: "Грунты и проходимость", sub: "Слой почв AO" },
  { key: "units", label: "Знаки APP-6D", sub: "Подразделения и бойцы" },
  { key: "routes", label: "Маршруты движения", sub: "Непрерывные траектории и ETA" },
  { key: "los", label: "Линия видимости (LOS)", sub: "Физический луч обзора" },
  { key: "sensors", label: "Сенсоры, КБР и РТР", sub: "Пунктирные зоны КБР/РТР и контакты" },
  { key: "fow", label: "Туман войны (FOW)", sub: "Честная видимость противника" },
];

// ------------------------------------------------------------------ UX-волна: многоходовая очередь тактических приказов

/** Только тактические приказы. Никакой расстановки / телепортации / перестановки подразделения. */
export const TACTICAL_QUEUE_ORDER_TYPES = Object.freeze([
  Object.freeze({ id: "move", labelRu: "Маршрут", hintRu: "продолжить / пройти текущий маршрут" }),
  Object.freeze({ id: "fire", labelRu: "Огонь", hintRu: "огонь по назначенной цели" }),
  Object.freeze({ id: "dig_in", labelRu: "Окопаться", hintRu: "поэтапная отрывка укрытия" }),
  Object.freeze({ id: "defend", labelRu: "Оборона", hintRu: "занять оборону" }),
  Object.freeze({ id: "ambush", labelRu: "Засада", hintRu: "скрытная засада" }),
  Object.freeze({ id: "hold", labelRu: "Удержание", hintRu: "удерживать позицию, без огня" }),
  Object.freeze({ id: "observe", labelRu: "Наблюдение", hintRu: "наблюдение в секторе" }),
  Object.freeze({ id: "withdraw", labelRu: "Отход", hintRu: "выход из боя" }),
]);

const FORBIDDEN_QUEUE_ORDER_RE = /deploy|teleport|reposition|placement|расстанов|телепорт|перестанов/i;

export function isTacticalQueueOrderType(type) {
  const t = String(type ?? "");
  if (FORBIDDEN_QUEUE_ORDER_RE.test(t)) return false;
  return TACTICAL_QUEUE_ORDER_TYPES.some((o) => o.id === t);
}

export function ensureStateOrderQueue(state) {
  if (!state.orderQueue || typeof state.orderQueue !== "object" || !Array.isArray(state.orderQueue.orders)) {
    state.orderQueue = createOrderQueue();
  }
  return state.orderQueue;
}

function queuePayloadFor(unit, type) {
  switch (type) {
    case "move": {
      const wps = Array.isArray(unit.route?.waypoints) && unit.route.waypoints.length
        ? unit.route.waypoints
        : (Array.isArray(unit.route?.points) ? unit.route.points.slice(-1) : []);
      return { type: "move", waypoints: wps.map((w) => ({ lat: w.lat, lon: w.lon, mgrs: w.mgrs })), maneuverMode: unit.maneuverMode || unit.route?.maneuverMode || "contact" };
    }
    case "fire": return { type: "fire", fireTargetId: unit.fireTargetId ?? null };
    case "dig_in": return { type: "dig_in", digIn: true, action: "dig_in" };
    case "defend": return { type: "defend", tacticalAction: "defend" };
    case "ambush": return { type: "ambush", tacticalAction: "ambush" };
    case "hold": return { type: "hold", holdFire: true };
    case "observe": return { type: "observe", tacticalAction: "recon" };
    case "withdraw": return { type: "withdraw", tacticalAction: "withdraw", maneuverMode: "withdraw" };
    default: return { type };
  }
}

/** Ставит тактический приказ в очередь подразделения. spec: { type, trigger, turn } */
export function enqueueTacticalOrderForUnit(state, unitId, spec = {}) {
  const unit = (state.units || []).find((u) => u && u.id === unitId);
  if (!unit) return { ok: false, reason: "Подразделение не найдено." };
  const type = spec.type || "hold";
  if (!isTacticalQueueOrderType(type)) {
    return { ok: false, reason: "В тактическом режиме в очередь ставятся только тактические приказы." };
  }
  if (type === "move") {
    const p = queuePayloadFor(unit, "move");
    if (!p.waypoints.length) return { ok: false, reason: "Нет маршрута: сначала задайте маршрут подразделению." };
  }
  const q = ensureStateOrderQueue(state);
  let trigger = spec.trigger ?? "on_turn";
  if (typeof trigger === "string") trigger = { type: trigger };
  trigger = { ...trigger };
  if (trigger.type === "on_turn" && !Number.isInteger(trigger.turn)) {
    trigger.turn = (Number.isInteger(spec.turn) ? spec.turn : (Number.isInteger(state.turn) ? state.turn : 0) + 1);
  }
  const label = TACTICAL_QUEUE_ORDER_TYPES.find((o) => o.id === type)?.labelRu || type;
  return enqueueOrder(q, {
    unitId,
    side: unit.side ?? null,
    order: queuePayloadFor(unit, type),
    trigger,
    labelRu: label,
  }, { turn: state.turn, state, unit });
}

export function cancelTacticalQueuedOrder(state, orderId) {
  return cancelQueuedOrder(ensureStateOrderQueue(state), orderId, { turn: state.turn });
}

export function clearUnitOrderQueue(state, unitId) {
  const q = ensureStateOrderQueue(state);
  const list = listQueuedOrders(q, { unitId });
  let n = 0;
  for (const o of list) if (cancelQueuedOrder(q, o.id, { turn: state.turn, reason: "очередь очищена" }).ok) n++;
  return { ok: true, cancelled: n };
}

function triggerRuShort(tr = {}) {
  if (tr.type === "on_turn") return Number.isInteger(tr.turn) ? "ход " + tr.turn : "по готовности";
  if (tr.type === "on_contact") return "при контакте";
  if (tr.type === "on_comms_restored") return "при восстановлении связи";
  if (tr.type === "on_zone_captured") return "при захвате зоны";
  if (tr.type === "after_previous") return "после предыдущего" + (tr.delayTurns ? " (+" + tr.delayTurns + ")" : "");
  return String(tr.type ?? "");
}

/** Этапы очереди подразделения для HUD. */
export function buildUnitOrderQueueView(state, unitId) {
  const q = state?.orderQueue;
  const list = q && Array.isArray(q.orders) ? listQueuedOrders(q, { unitId }) : [];
  return {
    unitId,
    count: list.length,
    items: list.map((o, i) => ({
      id: o.id,
      stage: i + 1,
      labelRu: o.labelRu,
      type: o.order?.type ?? null,
      triggerRu: triggerRuShort(o.trigger),
      summaryRu: (i + 1) + ". " + o.labelRu + " — " + triggerRuShort(o.trigger),
    })),
    orderTypes: TACTICAL_QUEUE_ORDER_TYPES.map((o) => ({ ...o })),
  };
}

/** Индикатор зума всегда целый: 15.49461669 → «z15». */
export function formatZoomLabel(zoom) {
  const z = Number(zoom);
  return "z" + (Number.isFinite(z) ? Math.round(z) : 0);
}

export const SHEET_SWIPE_THRESHOLD_PX = 24;

/**
 * Решение по жесту на ручке карточки: свайп вверх (>= 24 px) — развернуть,
 * свайп вниз — свернуть, малое смещение — тап (переключение делает click).
 */
export function resolveSheetHandleGesture(dy, threshold = SHEET_SWIPE_THRESHOLD_PX) {
  const d = Number(dy);
  if (!Number.isFinite(d) || Math.abs(d) < threshold) return "tap";
  return d < 0 ? "expand" : "collapse";
}


/**
 * «Точка AO · MGRS»: long-press по пустой местности, в том числе когда подразделение выбрано.
 */
export function shouldOpenMapPointPopover({ selectedUnitId = null, hitCount = 0, pendingAction = null, longPress = true } = {}) {
  if (!longPress) return false;
  if (hitCount > 0) return false;
  if (pendingAction) return false;
  return true;
}


export function initMgrsHud() {
  let logisticsTab = null;
  registerVehicleCasevacApi(vehicleCasevacApi);
  const root = document.getElementById("ttHudRoot");
  const canvas = document.getElementById("map");
  const infoEl = document.getElementById("info");
  const flashEl = document.getElementById("flash");
  const promptPill = document.getElementById("radialPromptPill");
  const promptText = document.getElementById("radialPromptText");
  const promptCancel = document.getElementById("radialPromptCancel");
  const zoomValEl = document.getElementById("tacZoomVal");
  const stackPickerEl = document.getElementById("unitStackPicker");

  const state = buildInitialState();
  let lastCursorWorld = null;
  let openDrawer = null;
  let historyStore = null;
  let tacticalPanels = null;
  let legendTooltip = null;
  let flashTimer = null;
  let coaIstarUi = null;

  const q = (name) => root.querySelector(`[data-tt="${name}"]`);
  const sheetEl = q("sheet");
  const emptyEl = q("empty");
  const scrimEl = q("scrim");
  const layersDrawer = document.getElementById("ttLayersDrawer");
  const logDrawer = document.getElementById("ttLogDrawer");
  const preTurnModal = document.getElementById("ttPreTurnModal");
  const victoryBanner = document.getElementById("ttVictoryBanner");

  function selectedUnit() {
    return state.units.find((u) => u.id === state.selectedUnitId) || null;
  }

  function controllableUnits() {
    return (state.units || []).filter((u) => isPlayerControllable(u, state.playerSide || "zsu"));
  }

  function checkControllable(unit) {
    return isPlayerControllable(unit, state.playerSide || "zsu");
  }

  function isUnitVisibleToPlayer(unit) {
    if (!unit) return false;
    if (checkControllable(unit)) return true;
    if (!state.fowEnabled) return true;
    const vis = Array.isArray(state.intelVisibleEnemyIds) ? state.intelVisibleEnemyIds : [];
    return vis.includes(unit.id);
  }

  function checkCommsForOrder(unit) {
    if (!unit) return { ok: false, reason: "Подразделение не найдено" };
    const status = unit?.comms?.status || "ok";
    const allowed = status !== "lost" && canReceiveNewOrder(unit, state.commsNetwork);
    if (!allowed) {
      const msg = `Нет связи с ${unit.shortName || unit.name} — новый приказ невозможен`;
      showFlash(msg);
      addLog("связь", msg);
      return { ok: false, blocked: true, reason: "comms_lost", error: msg };
    }
    return { ok: true };
  }

  function setUnitCommsStatus(unitId, status) {
    const unit = state.units.find((u) => u.id === unitId);
    if (!unit) return { ok: false, error: "Подразделение не найдено" };
    const norm = status === "lost" || status === "degraded" ? status : "ok";
    unit.comms = { ...(unit.comms || {}), status: norm, linked: norm !== "lost", manualOverride: true };
    if (state.commsNetwork?.units?.[unitId]) {
      state.commsNetwork.units[unitId] = { ...state.commsNetwork.units[unitId], status: norm };
    }
    renderAll();
    return { ok: true, unitId, status: norm };
  }

  function refreshIntelAndSensors(opts = {}) {
    if (!state.intel) state.intel = createIntelState();
    const rawSmoke = Array.isArray(state.fireSupport?.smokeScreens) && state.fireSupport.smokeScreens.length > 0
      ? state.fireSupport.smokeScreens
      : (state.fireSupport?.smokeClouds || []);
    const smokeClouds = rawSmoke.map((s) => ({
      center: s.center,
      radiusM: s.radiusM,
      density: s.density,
    }));
    const intelTurn = Number.isFinite(opts.turn) ? opts.turn : state.turn;
    if (!opts.skipFowUpdate) {
      updateFogOfWar(state, intelTurn, { smokeClouds });
    }
    const view = buildIntelViewForSide(state, "zsu", { turn: intelTurn });
    state.intelView = view;

    const visibleIds = [];
    const fusionInputs = [];
    const intelContactsMap = state.intel?.contacts?.zsu || {};

    for (const c of view.enemyContacts || []) {
      if (!c) continue;
      if (!c.stale && c.contactLevel === "identified" && (c.unitId || c.id)) {
        visibleIds.push(c.unitId || c.id);
      }
      if (c.stale) {
        fusionInputs.push({
          id: "ghost_" + c.contactId,
          sourceType: "optical",
          position: c.estimatedPosition || c.position,
          status: "ghost",
          ghost: true,
          stale: true,
          ageTurns: c.ageTurns || 1,
          category: c.reportedClass || "infantry",
          side: "rf",
        });
      } else if (c.contactLevel === "detected" || c.contactLevel === "suspected") {
        fusionInputs.push({
          id: c.contactId,
          sourceType: "optical",
          position: c.estimatedPosition || c.position,
          category: c.reportedClass || "infantry",
          side: "rf",
        });
      }
    }

    for (const [tid, rec] of Object.entries(intelContactsMap)) {
      if (rec && !rec.stale && (rec.level === "identified" || rec.level === "detected")) {
        if (!visibleIds.includes(tid)) visibleIds.push(tid);
      }
    }
    state.intelVisibleEnemyIds = visibleIds;

    // РТР (SIGINT) пеленгация активного противника для отображения зон КБР/РТР и слияния сенсоров
    const sigintStations = listSigintStations();
    const zsuAnchorPos = state.units.find((u) => u.side === "zsu")?.position || { ...ENGINE_AREA_DEFAULTS.defaultUnitAnchors.zsu };
    const rfFirst = state.units.find((u) => u.id === "rf_1sq");
    const baseEvents = (state.sensorEvents || []).filter((ev) => ev && ev.kind === "cbr_live");

    if (rfFirst?.position && sigintStations.length > 0) {
      try {
        const st1 = { ...sigintStations[0], id: "sigint_1", position: { lat: zsuAnchorPos.lat - 0.0025, lon: zsuAnchorPos.lon - 0.004 } };
        const st2 = { ...sigintStations[0], id: "sigint_2", position: { lat: zsuAnchorPos.lat + 0.0025, lon: zsuAnchorPos.lon - 0.004 } };
        const sigRes = locateSigintEmitter([st1, st2], {
          id: rfFirst.id,
          position: rfFirst.position,
          radioId: "azart_r187p1",
          emitting: true,
        });
        if (sigRes && sigRes.detected) {
          baseEvents.push({ ...sigRes, type: "sigint", id: "sigint_rf1" });
          fusionInputs.push({
            id: "sig_rf1",
            sourceType: "sigint",
            position: rfFirst.position,
            category: "infantry",
            side: "rf",
            turn: state.turn,
          });
          if (visibleIds.includes(rfFirst.id)) {
            fusionInputs.push({
              id: "opt_rf1",
              sourceType: "optical",
              position: rfFirst.position,
              category: "infantry",
              unitType: "mechanized_squad",
              echelon: "squad",
              side: "rf",
              turn: state.turn,
            });
          }
        }
      } catch {}
    }

    const hasGhost = fusionInputs.some((c) => c.ghost || c.status === "ghost");
    // Синтетический ghost_recon_1 остаётся в данных (контракт слияния сенсоров), но помечен
    // unitId/targetUnitId: слой карты не рисует «Послед. поз.», пока этот отряд наблюдается вживую.
    if (!hasGhost && rfFirst?.position) {
      fusionInputs.push({
        id: "ghost_recon_1",
        unitId: rfFirst.id,
        targetUnitId: rfFirst.id,
        sourceType: "uav_eo",
        position: { lat: rfFirst.position.lat + 0.0026, lon: rfFirst.position.lon - 0.0022 },
        status: "ghost",
        ghost: true,
        stale: true,
        ageTurns: 2,
        category: "infantry",
        side: "rf",
      });
    }

    if (rfFirst?.position) {
      fusionInputs.push({
        id: "sigint_single_1",
        sourceType: "sigint",
        position: { lat: rfFirst.position.lat + 0.0018, lon: rfFirst.position.lon + 0.0028 },
        category: "vehicle",
        side: "rf",
        turn: state.turn,
      });
    }

    state.sensorEvents = baseEvents;
    try {
      const fused = fuseSensorContacts(fusionInputs.filter((c) => !c.ghost), { turn: state.turn });
      const ghosts = fusionInputs.filter((c) => c.ghost);
      const fusedList = Array.isArray(fused) ? fused : (Array.isArray(fused?.tracks) ? fused.tracks : (Array.isArray(fused?.contacts) ? fused.contacts : []));
      state.fusedContacts = [...fusedList, ...ghosts];
    } catch {
      state.fusedContacts = fusionInputs;
    }

    const sel = state.units.find((u) => u.id === state.selectedUnitId);
    if (state.fowEnabled && sel && !isUnitVisibleToPlayer(sel)) {
      state.selectedUnitId = state.lastFriendlyUnitId || controllableUnits()[0]?.id || null;
    }
    return view;
  }

  function syncEngineeringViewAndCover() {
    if (!state.engineering) state.engineering = createEngineeringState({ turn: state.turn || 1 });
    const viewerSide = state.viewerSide || state.playerSide || "zsu";
    const fogEnabled = state.fowEnabled !== false;
    const engView = getEngineeringView(state.engineering, viewerSide, fogEnabled);
    state.engineeringView = engView;
    const forts = engView.fortifications || [];
    for (const u of state.units || []) {
      if (!u) continue;
      if (u.position && (u.side === viewerSide || isUnitVisibleToPlayer(u))) {
        u.fortificationCover = findFortificationCoverForPoint(u.position, forts);
      } else {
        u.fortificationCover = null;
      }
    }
    return engView;
  }

  function setPreviewPoint(pt, opts = {}) {
    const rerender = opts.rerender !== false;
    const next = pt && Number.isFinite(pt.lat) && Number.isFinite(pt.lon)
      ? { lat: pt.lat, lon: pt.lon, mgrs: pt.mgrs || latLonToMgrs(pt.lat, pt.lon, 1) }
      : null;
    const hadPrev = Boolean(state.previewPoint);
    state.previewPoint = next;
    if (rerender && (hadPrev || next)) {
      const hasForts = (state.engineeringView?.fortifications?.length || 0) > 0;
      if (hasForts || state.pendingAction?.type === "move") {
        mapLayer.render(state);
      }
    }
  }

  function setFowEnabled(enabled) {
    state.fowEnabled = Boolean(enabled);
    refreshIntelAndSensors();
    renderAll();
    if (openDrawer === "layers") renderLayersDrawer();
    return state.fowEnabled;
  }

  function getIntelView(side = "zsu") {
    if (side === "zsu" && state.intelView) return state.intelView;
    return buildIntelViewForSide(state, side, { turn: state.turn });
  }

  function callArtilleryStrike(unitId, targetPos, opts = {}) {
    const unit = state.units.find((u) => u.id === unitId) || selectedUnit();
    if (!unit || !checkControllable(unit)) {
      showFlash("Управление отрядами РФ запрещено");
      return { ok: false, error: "Управление отрядами РФ запрещено" };
    }
    const commsCheck = checkCommsForOrder(unit);
    if (!commsCheck.ok) return commsCheck;
    if (!targetPos || !Number.isFinite(targetPos.lat) || !Number.isFinite(targetPos.lon)) {
      return { ok: false, error: "Не указана точка цели ОВгП" };
    }
    const req = requestFireMission(state.fireSupport, {
      side: "zsu",
      batteryId: "zsu_bty_1",
      target: { lat: targetPos.lat, lon: targetPos.lon },
      ammoType: opts.ammoType || "he",
      fireMode: opts.fireMode || "unplanned",
      task: opts.task || "suppress",
      delayTurns: 0,
      observer: true,
    }, state.units);
    if (!req.ok) {
      showFlash(req.reason || "Заявка ОВгП отклонена");
      addLog("овгп", req.reason || "Заявка ОВгП отклонена.");
      return req;
    }
    try {
      const radars = listCounterBatteryRadars();
      if (radars.length > 0) {
        const bty = state.fireSupport.batteries.find((b) => b.id === "zsu_bty_1");
        const cbr = trackArtilleryShot(
          { ...radars[0], position: radars[0].position || state.units.find((u) => u.side === "zsu")?.position || { ...ENGINE_AREA_DEFAULTS.defaultUnitAnchors.zsu } },
          {
            id: "cbr_" + (req.mission?.id || state.turn),
            origin: bty?.position || unit.position,
            impact: { lat: targetPos.lat, lon: targetPos.lon },
            caliberMm: 120,
          }
        );
        if (cbr) {
          state.sensorEvents = [
            ...(state.sensorEvents || []).filter((e) => e.id !== "cbr_live_last"),
            { ...cbr, type: "cbr", kind: "cbr_live", id: "cbr_live_last" },
          ];
        }
      }
    } catch {}
    const mgrs = latLonToMgrs(targetPos.lat, targetPos.lon, 1);
    const label = opts.ammoType === "smoke" ? "Дымовая завеса" : "Артиллерийский налёт ОВгП";
    addLog("овгп", `${unit.name}: ${label} по ${mgrs}.`);
    recordCausalEvent(state.causalityLog, {
      turn: state.turn,
      type: opts.ammoType === "smoke" ? "smoke_deployed" : "artillery_strike",
      side: "zsu",
      actorUnitId: unit.id,
      textRu: `${unit.name}: ${label} по ${mgrs}`,
    });
    showFlash(`${label}: цель ${mgrs}`);
    renderAll();
    return req;
  }

  function deploySmoke(unitId, targetPos) {
    return callArtilleryStrike(unitId, targetPos, { ammoType: "smoke", task: "smoke", smokeDurationTurns: 3 });
  }

  // ---- Нижний лист «Заявка ОВгП» и модальное окно «Опасно близко» ----
  const dangerCloseModal = createDangerCloseModal(document);
  const fmSheetBackdrop = document.createElement("div");
  fmSheetBackdrop.className = "fm-sheet-backdrop";
  fmSheetBackdrop.id = "ttFireMissionSheet";
  fmSheetBackdrop.hidden = true;
  fmSheetBackdrop.innerHTML = '<div class="fm-sheet" role="dialog" aria-modal="true" aria-label="Заявка ОВгП" data-sheet-snap="half"><button type="button" class="fm-sheet-handle bs-handle" data-fm-sheet-handle aria-label="Потяните, чтобы изменить высоту листа"><span aria-hidden="true"></span></button><div class="fm-sheet-body" data-fm-sheet-body></div></div>';
  document.body.appendChild(fmSheetBackdrop);
  let activeFmCtrl = null;
  attachBottomSheet({
    sheet: fmSheetBackdrop.querySelector(".fm-sheet"),
    handles: [fmSheetBackdrop.querySelector("[data-fm-sheet-handle]")],
    getSnap: () => fmSheetBackdrop.querySelector(".fm-sheet")?.getAttribute("data-sheet-snap") || "half",
    applySnap(next) {
      if (next === "collapsed") closeFireMissionSheet();
    },
  });
  let unitDoctrineExpanded = false;

  function clearFirePreviewOnMap() {
    if (typeof mapLayer.setFirePreviewOverlay === "function") mapLayer.setFirePreviewOverlay(null);
  }

  function closeFireMissionSheet() {
    if (activeFmCtrl) {
      try { activeFmCtrl.destroy(); } catch {}
      activeFmCtrl = null;
    }
    const body = fmSheetBackdrop.querySelector("[data-fm-sheet-body]");
    if (body) body.innerHTML = "";
    fmSheetBackdrop.hidden = true;
    dangerCloseModal.close(false);
    clearFirePreviewOnMap();
    renderAll();
  }
  fmSheetBackdrop.addEventListener("click", (ev) => {
    if (ev.target === fmSheetBackdrop) closeFireMissionSheet();
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && !fmSheetBackdrop.hidden && !dangerCloseModal.isOpen()) closeFireMissionSheet();
  });

  function openFireMissionSheet(unitId, targetPos, opts = {}) {
    const unit = state.units.find((u) => u.id === unitId) || selectedUnit();
    if (!unit || !checkControllable(unit)) return null;
    if (!checkCommsForOrder(unit).ok) return null;
    closeFireMissionSheet();
    const isSmoke = opts.ammoType === "smoke";
    const isChain = opts.queued === true;
    const target = {
      lat: Number(targetPos?.lat),
      lon: Number(targetPos?.lon),
      mgrs: targetPos?.mgrs || latLonToMgrs(targetPos?.lat ?? 0, targetPos?.lon ?? 0, 1),
    };
    const title = isChain
      ? (isSmoke ? "Следующий приказ · Дым" : "Следующий приказ · ОВгП")
      : (isSmoke ? "Заявка ОВгП · дым" : "Заявка ОВгП");
    const submitLabel = isChain ? "В цепочку" : "Запросить";
    const body = fmSheetBackdrop.querySelector("[data-fm-sheet-body]");
    const side = unit.side || state.playerSide || "zsu";

    const submitViaApi = (st, req) => {
      if (isChain) {
        const FM_TASK_RU = { suppress: "подавление", neutralize: "поражение", destroy: "уничтожение", harass: "беспокоящий" };
        const payload = {
          type: isSmoke ? "smoke" : "fire_support",
          target: req.target,
          batteryId: req.batteryId,
          ammoType: isSmoke ? "smoke" : (req.ammoType || "he"),
          fireMode: req.fireMode || "unplanned",
          task: req.task || "suppress",
          delayTurns: req.delayTurns || 0,
        };
        if (req.clearance) payload.clearance = { ...req.clearance };
        const labelRu = isSmoke ? "Дымовая завеса" : ("ОВгП · " + (FM_TASK_RU[payload.task] || "подавление"));
        const enq = enqueueChainedOrder(state, unit.id, payload, { labelRu });
        if (enq && enq.ok) invalidateQueuedRoutesCache(unit.id);
        return enq;
      }
      return submitFireMission(st, req);
    };

    activeFmCtrl = mountFireMissionPanel(body, {
      getState: () => state,
      listFireSupportBatteries,
      previewFireMission,
      submitFireMission: submitViaApi,
    }, {
      side,
      requesterUnitId: unit.id,
      target,
      targetText: target.mgrs,
      title,
      submitLabel,
      chainMode: isChain,
      draft: { ammoType: isSmoke ? "smoke" : "he", ...(opts.draft || {}) },
      onSubmitIntercept(req, preview, proceed) {
        const hasProximity = !!(
          (Array.isArray(preview?.friendlyProximity) && preview.friendlyProximity.length > 0)
          || (Array.isArray(preview?.proximityWarnings) && preview.proximityWarnings.length > 0)
          || preview?.safety?.dangerClose === true
          || preview?.needsConfirmation === true
        );
        if (isChain) {
          if (hasProximity) {
            proceed({ clearance: { ...(req.clearance || {}), dangerCloseApproved: true } });
            return true;
          }
          return false;
        }
        if (hasProximity && req.clearance?.dangerCloseApproved !== true) {
          const bty = (state.fireSupport?.batteries || []).find((b) => b && (b.id === req.batteryId || b.batteryId === req.batteryId));
          dangerCloseModal.open({
            preview,
            state,
            batteryAssetId: bty?.assetId || null,
            ammoType: req.ammoType,
            onConfirm() {
              proceed({ clearance: { ...(req.clearance || {}), dangerCloseApproved: true } });
            },
          });
          return true;
        }
        return false;
      },
      onPreviewChange(preview) {
        if (typeof mapLayer.setFirePreviewOverlay === "function") {
          const fp = Array.isArray(preview?.friendlyProximity) ? preview.friendlyProximity : [];
          const warnM = fp.length
            ? Math.max(...fp.map((u) => Number(u.warningDistanceM) || 0))
            : (Number(preview?.safety?.safeDistOpenM) || 375);
          const hasHighRisk = fp.some((u) => u.level === "high_risk")
            || (Array.isArray(preview?.proximityWarnings) && preview.proximityWarnings.some((w) => w.level === "high_risk"));
          mapLayer.setFirePreviewOverlay({
            target,
            dispersionRadiusM: Number(preview?.dispersionRadiusM) || 40,
            warningDistanceM: warnM,
            hasHighRisk,
            friendlyProximity: fp,
            routeWarnings: Array.isArray(preview?.routeWarnings) ? preview.routeWarnings : [],
          });
          renderAll();
        }
      },
      onSubmitted(res, req) {
        if (isChain) {
          addLog("приказ", unit.name + ": следующий приказ в цепочке — " + (res.entry?.labelRu || title) + " (" + target.mgrs + ").");
          showFlash("Звено ОВгП добавлено в цепочку");
          closeFireMissionSheet();
          syncActiveRouteForUnit(selectedUnit());
          renderAll();
          return;
        }
        const bty = (state.fireSupport?.batteries || []).find((b) => b && (b.id === req?.batteryId || b.batteryId === req?.batteryId));
        const btyPos = bty?.position || unit.position || { ...ENGINE_AREA_DEFAULTS.defaultUnitAnchors.zsu };
        const caliberMm = (bty?.assetId && FIRE_SUPPORT_ASSETS?.[bty.assetId]?.caliberMm) || 120;
        const cbr = trackArtilleryShot(state.sensorFusion, {
          turn: state.turn,
          shooterSide: side,
          shooterUnitId: bty?.id || req?.batteryId || "zsu_bty_1",
          shooterPos: btyPos,
          caliberMm,
          targetPos: target,
        });
        const eta = res.mission ? Math.max(0, (res.mission.impactTurn ?? res.mission.firstSalvoTurn ?? state.turn) - state.turn) : 0;
        const kindLabel = req?.ammoType === "smoke" ? "дымовая завеса" : "артналёт";
        addLog("огн.подд.", unit.name + ": " + kindLabel + " по " + target.mgrs + " (" + (bty?.nameRu || req?.batteryId || "батарея") + ", разрыв через " + eta + " ход.)");
        if (cbr && cbr.detected) addLog("КБР", "Контрбатарейная РЛС засекла залп (CEP " + Math.round(cbr.cepM) + " м).");
        addCausalEvent("fire_mission", (req?.ammoType === "smoke" ? "Дымы по " : "ОВгП по ") + target.mgrs, {
          turn: state.turn, unitId: unit.id, targetMgrs: target.mgrs, batteryId: req?.batteryId,
        });
        showFlash((req?.ammoType === "smoke" ? "Дымовая завеса по " : "ОВгП по ") + target.mgrs);
        closeFireMissionSheet();
        renderAll();
      },
      onCancel() {
        closeFireMissionSheet();
      },
    });
    fmSheetBackdrop.hidden = false;
    return activeFmCtrl;
  }

  // «Мины» в радиальном меню: панель инженерных заграждений отделения, режим «сразу».
  // Общий запуск заграждения для панели и для orderEngineering.
  function applySquadObstacle(live, request) {
    const res = startSquadObstacle(state, live, request);
    if (!res || res.ok === false) {
      const reason = (res && res.reasonRu) || "Заграждение не установлено.";
      addLog("инженерка", live.name + ": " + reason);
      showFlash(reason);
      return res || { ok: false, reasonRu: reason };
    }
    const what = request && request.kind === "wire" ? "проволочное заграждение" : "минное заграждение";
    addLog("инженерка", live.name + ": начата установка — " + what + ".");
    showFlash((live.shortName || live.name) + ": установка начата — " + what);
    persistHistory();
    renderAll();
    return res;
  }

  let engineeringPanel = null;
  function openSquadEngineeringPanel(unit, mode = "now") {
    if (!unit || !checkControllable(unit)) {
      showFlash("Управление отрядами РФ запрещено");
      return null;
    }
    const commsCheck = checkCommsForOrder(unit);
    if (!commsCheck.ok) return null;
    if (!state.engineering) state.engineering = createEngineeringState({ turn: state.turn });
    if (engineeringPanel && typeof engineeringPanel.close === "function") {
      try { engineeringPanel.close(); } catch (_) { /* уже закрыта */ }
    }
    toggleSheetExpanded(false);
    state.pendingAction = null;
    setPrompt(null);
    const unitId = unit.id;
    engineeringPanel = openEngineeringPanel({
      doc: document,
      container: document.body,
      unit,
      engineeringState: state,
      mode: mode === "chain" ? "chain" : "now",
      onConfirm: (request) => {
        if (mode === "chain") {
          const payload = buildEngineeringOrderPayload(request);
          const res = enqueueChainedOrder(state, unitId, payload, { labelRu: payload.labelRu });
          const name = (state.units.find((u) => u.id === unitId) || unit).name;
          if (!res || res.ok === false) {
            const reason = (res && (res.reasonRu || res.reason)) || "Заграждение не поставлено в цепочку приказов.";
            addLog("инженерка", name + ": " + reason);
            showFlash(reason);
            return res || { ok: false, reasonRu: reason };
          }
          addLog("приказ", name + ": следующий приказ в цепочке — " + payload.labelRu + ".");
          showFlash("Следующий приказ добавлен в цепочку");
          invalidateQueuedRoutesCache(unitId);
          syncActiveRouteForUnit(selectedUnit());
          persistHistory();
          renderAll();
          return res;
        }
        const live = state.units.find((u) => u.id === unitId) || unit;
        return applySquadObstacle(live, request);
      },
      onClose: () => { engineeringPanel = null; },
    });
    return engineeringPanel;
  }

  // Расстояние до края минного поля: только для выбора ближайшего поля.
  // Допустимость разминирования (обнаружение и дальность) проверяет движок.
  function minefieldDistanceM(mf, unit) {
    if (!unit || !unit.position) return Infinity;
    try {
      const eng = state.engineering;
      const p = toGrid(eng, unit.position);
      const g = (v) => ({ e: v.easting, n: v.northing });
      const seg = (a, b) => {
        const dx = b.e - a.e, dy = b.n - a.n;
        const len2 = dx * dx + dy * dy;
        const t = len2 > 0 ? Math.max(0, Math.min(1, ((p.e - a.e) * dx + (p.n - a.n) * dy) / len2)) : 0;
        return Math.hypot(p.e - (a.e + t * dx), p.n - (a.n + t * dy));
      };
      if (mf.shape === "circle") return Math.max(0, Math.hypot(p.e - mf.center.easting, p.n - mf.center.northing) - mf.radiusM);
      if (mf.shape === "strip") return Math.max(0, seg(g(mf.start), g(mf.end)) - (mf.widthM || 0) / 2);
      if (mf.shape === "polygon" && Array.isArray(mf.polygon) && mf.polygon.length) {
        const pts = mf.polygon.map(g);
        let inside = false;
        let best = Infinity;
        for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
          best = Math.min(best, seg(pts[j], pts[i]));
          if ((pts[i].n > p.n) !== (pts[j].n > p.n)
            && p.e < (pts[j].e - pts[i].e) * (p.n - pts[i].n) / (pts[j].n - pts[i].n) + pts[i].e) inside = !inside;
        }
        return inside ? 0 : best;
      }
    } catch (_) { /* без геометрии поле недоступно для разминирования */ }
    return Infinity;
  }

  function orderEngineering(unitId, kind, targetPos = null) {
    const unit = state.units.find((u) => u.id === unitId) || selectedUnit();
    if (!unit || !checkControllable(unit)) {
      showFlash("Управление отрядами РФ запрещено");
      return { ok: false, error: "Управление отрядами РФ запрещено" };
    }
    const commsCheck = checkCommsForOrder(unit);
    if (!commsCheck.ok) return commsCheck;
    if (!state.engineering) state.engineering = createEngineeringState({ turn: state.turn });

    if (kind === "dig" || kind === "dug_in" || kind === "def_dig") {
      const res = startDigging(state.engineering, { unitId: unit.id, position: unit.position, targetStage: "standing_trench" }, unit);
      if (res.ok) {
        addLog("инженерка", `${unit.name}: начато окапывание позиции (${unit.mgrs}).`);
        recordCausalEvent(state.causalityLog, {
          turn: state.turn,
          type: "engineering",
          side: "zsu",
          actorUnitId: unit.id,
          textRu: `${unit.name}: окапывание в ${unit.mgrs}`,
        });
        showFlash(`${unit.shortName || unit.name}: окапывание начато`);
      }
      renderAll();
      return res;
    }

    if (kind === "mines" || kind === "def_mines") {
      // Мины ставятся полосой перед фронтом отделения; точка на карте не используется.
      const res = applySquadObstacle(unit, { kind: "mines", layout: "front", mineType: "ap", distanceM: 30 });
      return { ...res, minefield: res.ok ? (res.objects[0] || null) : null };
    }

    if (kind === "breach" || kind === "def_breach") {
      const mfs = state.engineering.minefields || [];
      const side = unit.side || state.playerSide || "zsu";
      let targetMf = null;
      let bestDistance = Infinity;
      for (const m of mfs) {
        if (!m || m.breached) continue;
        const det = m.detectedBy;
        const known = m.side === side || (Array.isArray(det) ? det.includes(side) : Boolean(det && det[side]));
        // Необнаруженные поля не рассматриваются и не передаются движку.
        if (!known) continue;
        const d = minefieldDistanceM(m, unit);
        if (!targetMf || d < bestDistance) {
          targetMf = m;
          bestDistance = d;
        }
      }
      if (!targetMf) {
        const reasonRu = "Нет обнаруженного минного поля рядом";
        addLog("инженерка", reasonRu);
        showFlash(reasonRu);
        return { ok: false, reason: "no_known_minefield", reasonRu, error: reasonRu };
      }
      const mfCenter = targetMf.center || targetMf.position || unit.position;
      const res = startBreaching(state.engineering, {
        unitId: unit.id,
        minefieldId: targetMf.id,
        start: unit.position,
        end: { lat: (mfCenter.lat ?? unit.position.lat) + 0.0004, lon: (mfCenter.lon ?? unit.position.lon) + 0.0004 },
        side,
      }, unit);
      if (res.ok) {
        addLog("инженерка", `${unit.name}: начато разминирование / проделывание прохода.`);
        recordCausalEvent(state.causalityLog, {
          turn: state.turn,
          type: "engineering",
          side: "zsu",
          actorUnitId: unit.id,
          textRu: `${unit.name}: разминирование минного поля`,
        });
        showFlash(`${unit.shortName || unit.name}: разминирование начато`);
      } else {
        const reasonRu = res.reasonRu || res.reason || "Нет обнаруженного минного поля рядом";
        addLog("инженерка", reasonRu);
        showFlash(reasonRu);
      }
      renderAll();
      return res;
    }
    return { ok: false, error: "Неизвестная инженерная задача: " + kind };
  }

  const VP_CATEGORY_LABELS_RU = {
    zonePoints: "Ключевые зоны района операции",
    lossPoints: "Потери противника",
    tempoBonus: "Темп (все зоны захвачены до срока)",
    delayPoints: "Выигрыш времени до срока",
    pursuitBonus: "Выход отходящих сил к рубежу",
    keyTerrainBlockPoints: "Блокирование ключевой местности",
  };

  /** Строки «ОП по пунктам»: breakdown по сторонам { zsu: {...}, rf: {...} } -> категории со сравнением ЗСУ/ВС РФ, без сырых ключей. */
  function buildVpBreakdownRows(breakdown) {
    const rows = [];
    if (!breakdown || typeof breakdown !== "object") return rows;
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    const sideKeyed = (breakdown.zsu && typeof breakdown.zsu === "object") || (breakdown.rf && typeof breakdown.rf === "object");
    const line = (label, z, r) => rows.push('<div class="tt-aar-kv" data-aar-vp-row="1"><span>' + esc(label) + '</span><b>' + esc(sideLabelRu(state, "zsu", "ЗСУ")) + ': ' + esc(String(z)) + ' · ' + esc(sideLabelRu(state, "rf", "ВС РФ")) + ': ' + esc(String(r)) + '</b></div>');
    if (sideKeyed) {
      const z = breakdown.zsu && typeof breakdown.zsu === "object" ? breakdown.zsu : {};
      const r = breakdown.rf && typeof breakdown.rf === "object" ? breakdown.rf : {};
      const keys = [];
      for (const src of [z, r]) {
        if (Array.isArray(src.items)) {
          for (const it of src.items) if (it && it.id && !keys.includes(it.id)) keys.push(it.id);
        }
        for (const k of Object.keys(src)) {
          if (["items", "zones", "total", "hiddenBonuses"].includes(k)) continue;
          if (typeof src[k] === "number" && !keys.includes(k)) keys.push(k);
        }
      }
      for (const k of keys) {
        const itemZ = Array.isArray(z.items) ? z.items.find((it) => it && it.id === k) : null;
        const itemR = Array.isArray(r.items) ? r.items.find((it) => it && it.id === k) : null;
        const label = (itemZ && itemZ.labelRu) || (itemR && itemR.labelRu) || VP_CATEGORY_LABELS_RU[k];
        if (!label) continue;
        const vz = itemZ ? num(itemZ.points) : num(z[k]);
        const vr = itemR ? num(itemR.points) : num(r[k]);
        line(label, vz, vr);
      }
      if (typeof z.total === "number" || typeof r.total === "number") line("Итого по пунктам", num(z.total), num(r.total));
      return rows;
    }
    for (const [k, v] of Object.entries(breakdown)) {
      if (v == null || k === "zsu" || k === "rf") continue;
      const label = VP_CATEGORY_LABELS_RU[k] || (/^[a-zA-Z_]+$/.test(k) ? null : k);
      if (!label) continue;
      if (typeof v === "object") line(label, num(v.zsu), num(v.rf));
      else rows.push('<div class="tt-aar-kv" data-aar-vp-row="1"><span>' + esc(label) + '</span><b>' + esc(String(v)) + '</b></div>');
    }
    return rows;
  }

  function ammoRoundsOfSoldier(s) {
    if (!s || typeof s !== "object") return null;
    let n = null;
    const add = (v) => { if (typeof v === "number" && Number.isFinite(v)) n = (n ?? 0) + v; };
    const a = s.combat && s.combat.ammo;
    if (a && typeof a === "object" && Object.keys(a).some((k) => typeof a[k] === "number")) {
      for (const k of Object.keys(a)) add(a[k]);
      return n;
    }
    if (typeof s.ammo === "number") return s.ammo;
    if (s.ammo && typeof s.ammo === "object") {
      for (const k of Object.keys(s.ammo)) add(s.ammo[k]);
      if (n != null) return n;
    }
    // Боезапас ещё не инициализирован боем — штатная норма оружия бойца.
    const primary = s.weaponId ?? s.loadout?.primaryWeaponId ?? s.primaryWeaponId ?? s.equipment?.primaryWeapon?.weaponId ?? "ak74";
    const secondary = s.secondaryWeaponId ?? s.loadout?.secondaryWeaponId ?? s.equipment?.secondaryWeapon?.weaponId ?? null;
    let base = 0;
    try {
      base += Number(weaponProfile(primary).ammo) || 0;
      if (secondary) base += Number(weaponProfile(secondary).ammo) || 0;
    } catch { base = 0; }
    return base;
  }

  function ammoRoundsOfUnit(u) {
    if (!u) return null;
    let n = null;
    for (const s of Array.isArray(u.soldiers) ? u.soldiers : []) {
      const v = ammoRoundsOfSoldier(s);
      if (v != null) n = (n ?? 0) + v;
    }
    if (n == null && typeof u.ammoRemaining === "number") n = u.ammoRemaining;
    return n;
  }

  /** Честный расход БК по сторонам из боезапаса бойцов относительно начального снимка. */
  function computeAmmoExpenditureFromUnits() {
    const out = { zsu: { tracked: false, spent: 0, remaining: 0 }, rf: { tracked: false, spent: 0, remaining: 0 } };
    const init = Array.isArray(state.initialUnitsSnapshot) ? state.initialUnitsSnapshot : [];
    for (const u of Array.isArray(state.units) ? state.units : []) {
      if (!u) continue;
      const sd = String(u.side || "").toLowerCase();
      const key = ["rf", "hostile", "ru", "red", "enemy", "opfor"].includes(sd) ? "rf" : (["zsu", "friendly", "ua", "ukr", "blue", "friend", "allied"].includes(sd) ? "zsu" : null);
      if (!key) continue;
      const rem = ammoRoundsOfUnit(u);
      if (rem == null) continue;
      const iu = init.find((x) => x && x.id === u.id) || null;
      const start = iu ? ammoRoundsOfUnit(iu) : null;
      out[key].tracked = true;
      out[key].remaining += rem;
      out[key].spent += Math.max(0, (start == null ? rem : start) - rem);
    }
    return out;
  }

  function getAarReport() {
    return buildAarReport(state.causalityLog, state, {
      doctrineConfig: state.doctrineConfig,
      initialUnits: state.initialUnitsSnapshot || [],
      playerSide: "zsu",
    });
  }

  function renderAarModal() {
    const body = q("aarBody");
    if (!body) return null;
    const rep = getAarReport();
    const vp = rep.victoryPoints || { zsu: 0, rf: 0, breakdown: null, hiddenBonuses: false };
    const rating = rep.battalionRating || null;
    const casZsu = rep.casualties?.bySide?.zsu || {};
    const casRf = rep.casualties?.bySide?.rf || {};
    const ammoZsu = rep.ammoExpenditure?.bySide?.zsu || {};
    const ammoRf = rep.ammoExpenditure?.bySide?.rf || {};

    const vpBreakdownRows = buildVpBreakdownRows(vp.breakdown);

    const fmtCas = (c) => {
      const kia = c.kia ?? 0;
      const wia = (c.wia ?? c.wounded ?? ((c.light || 0) + (c.moderate || 0) + (c.severe || 0)));
      const ev = c.evacuated ?? c.casevac ?? 0;
      const gh = c.goldenHourBreached ?? c.goldenHourExpired ?? 0;
      return `KIA: ${kia} · WIA: ${wia} · CASEVAC: ${ev} · Золотой час просрочен: ${gh}`;
    };

    const ammoFallback = computeAmmoExpenditureFromUnits();
    const fmtAmmo = (a, side) => {
      if (!a || !a.tracked) {
        const fb = ammoFallback[side];
        if (fb && fb.tracked) return "израсходовано " + fb.spent + " · остаток " + fb.remaining;
        if (fb && fb.fromLog) return "израсходовано " + fb.spent + " (по журналу боя)";
        return "расход не зафиксирован";
      }
      const sp = a.spent && typeof a.spent === "object" ? Object.values(a.spent).reduce((s, n) => s + (Number(n) || 0), 0) : (a.spent ?? 0);
      const rem = a.remaining && typeof a.remaining === "object" ? Object.values(a.remaining).reduce((s, n) => s + (Number(n) || 0), 0) : (a.remaining ?? 0);
      return `израсходовано ${sp} · остаток ${rem}`;
    };

    const tpHtml = (rep.turningPoints || []).length
      ? rep.turningPoints.map((tp) => `<li>Ход ${tp.turn ?? "—"}: ${esc(tp.textRu || tp.reason || "")}</li>`).join("")
      : "<li>Переломных точек пока не зафиксировано</li>";

    const logHtml = (rep.timeline || []).length
      ? rep.timeline.slice(-12).map((ev) => `<li>Ход ${ev.turn ?? "—"}: ${esc(ev.textRu || ev.type || "")}</li>`).join("")
      : "<li>События причинной цепочки будут записаны по ходу боя</li>";

    const poligonResultHtml = sandboxVictoryAarHtml(state, esc);
    const aarSideZsu = esc(sideLabelRu(state, "zsu", "ЗСУ"));
    const aarSideRf = esc(sideLabelRu(state, "rf", "ВС РФ"));

    body.innerHTML = `
      ${poligonResultHtml}
      <div class="tt-aar-section" data-aar-section="vp">
        <h4>Очки победы (ОП) по пунктам</h4>
        <div class="tt-aar-kv"><span>Итого ОП</span><b>${aarSideZsu}: ${vp.zsu ?? 0} · ${aarSideRf}: ${vp.rf ?? 0}</b></div>
        ${vpBreakdownRows.join("")}
        <div class="tt-aar-note" data-aar-hidden-bonuses="false">Скрытые бонусы: нет (0)</div>
      </div>
      <div class="tt-aar-section" data-aar-section="rating">
        <h4>Отдельный рейтинг батальона (ЗСУ)</h4>
        <div class="tt-aar-kv"><span>Оценка батальона</span><b>${esc(rating?.gradeRu || rating?.grade || (rating?.score != null ? rating.score + "/100" : "—"))}</b></div>
        <div class="tt-aar-note" data-aar-rating-separate="true">${esc(rating?.summaryRu || "Рейтинг батальона рассчитывается отдельно от очков победы (ОП).")}</div>
      </div>
      <div class="tt-aar-section" data-aar-section="tccc">
        <h4>Потери личного состава (TCCC)</h4>
        <div class="tt-aar-kv"><span>${aarSideZsu}</span><b>${esc(fmtCas(casZsu))}</b></div>
        <div class="tt-aar-kv"><span>${aarSideRf}</span><b>${esc(fmtCas(casRf))}</b></div>
      </div>
      <div class="tt-aar-section" data-aar-section="ammo">
        <h4>Расход боекомплекта (БК)</h4>
        <div class="tt-aar-kv"><span>${aarSideZsu}</span><b>${esc(fmtAmmo(ammoZsu, "zsu"))}</b></div>
        <div class="tt-aar-kv"><span>${aarSideRf}</span><b>${esc(fmtAmmo(ammoRf, "rf"))}</b></div>
      </div>
      <div class="tt-aar-section" data-aar-section="turning">
        <h4>Точки перелома</h4>
        <ul class="tt-aar-list">${tpHtml}</ul>
      </div>
      <div class="tt-aar-section" data-aar-section="causality">
        <h4>Журнал причин (${(rep.timeline || []).length})</h4>
        <ul class="tt-aar-list">${logHtml}</ul>
      </div>
    `;
    return rep;
  }

  function openAar() {
    const modal = q("aarModal");
    if (!modal) return null;
    const rep = renderAarModal();
    modal.hidden = false;
    return rep;
  }

  function closeAar() {
    const modal = q("aarModal");
    if (modal) modal.hidden = true;
  }

  function showFlash(text) {
    if (!flashEl || !text) return;
    flashEl.textContent = relabelSideText(text, state);
    flashEl.style.display = "block";
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      if (flashEl) {
        flashEl.textContent = "";
        flashEl.style.display = "none";
      }
    }, 2600);
  }

  function normalizeEngineLogEntries() {
    if (!Array.isArray(state.log)) state.log = [];
    for (let i = 0; i < state.log.length; i++) {
      const e = state.log[i];
      if (!e || typeof e !== "object") continue;
      if (!e.time) e.time = e.clock || state.clock;
      if (!e.kind) e.kind = e.category || e.phase || "ход";
    }
  }

  function addLog(kind, text) {
    state.log.push({ time: state.clock, kind, text: relabelSideText(text, state) });
    if (openDrawer === "log") {
      cardRoster.renderBattleLog(q("logBody"), state.log, state);
    }
  }

  function syncCssMetrics() {
    const topbar = root.querySelector(".tt-topbar");
    if (topbar) {
      const h = Math.round(topbar.getBoundingClientRect().height);
      if (h > 0) document.body.style.setProperty("--tt-top-h", h + "px");
    }
    let sheetH = 0;
    if (sheetEl && !sheetEl.hidden) {
      sheetH = Math.round(sheetEl.getBoundingClientRect().height);
    } else if (emptyEl && !emptyEl.hidden) {
      sheetH = Math.round(emptyEl.getBoundingClientRect().height) + 12;
    }
    document.body.style.setProperty("--tt-sheet-h", sheetH + "px");
  }

  function renderUnitCycler() {
    const cycEl = document.getElementById("ttUnitCycler");
    if (cycEl) {
      const sheet = q("sheet");
      const expanded = !!(sheet && !sheet.hidden && state.sheetExpanded);
      cycEl.classList.toggle("is-sheet-expanded", expanded);
      if (expanded && cyclerListOpen) closeCyclerList();
    }
    const lbl = q("cycleLabel");
    const list = controllableUnits();
    const cycRoot = document.getElementById("ttUnitCycler");
    if (cycRoot) cycRoot.hidden = !state.selectedUnitId;
    if (!lbl) return;
    if (!list.length) {
      lbl.textContent = "0/0";
      return;
    }
    // QA-001: пока ни один отряд не выбран, циклер показывает нейтральный бейдж «Отряды (N)».
    if (!state.selectedUnitId) {
      lbl.textContent = `Отряды (${list.length})`;
      lbl.dataset.neutral = "true";
      return;
    }
    delete lbl.dataset.neutral;
    let idx = list.findIndex((u) => u.id === state.selectedUnitId);
    if (idx < 0) idx = list.findIndex((u) => u.id === state.lastFriendlyUnitId);
    if (idx < 0) idx = 0;
    const u = list[idx];
    lbl.textContent = `${idx + 1}/${list.length} · ${u.shortName || u.name || u.id}`;
  }

  // Центрированный циклер: тап по подписи открывает список всех своих отрядов.
  let cyclerListOpen = false;
  function cyclerListEl() { return document.getElementById("ttUnitCyclerList"); }
  function unitListStatusRu(u) {
    const soldiers = Array.isArray(u.soldiers) ? u.soldiers : [];
    const alive = soldiers.filter((x) => x && x.alive !== false && !x.evacuated).length;
    const wounded = soldiers.filter((x) => x && x.alive !== false && ((x.statuses?.woundLevel && x.statuses.woundLevel !== "none") || (Array.isArray(x.wounds) && x.wounds.length))).length;
    const strength = soldiers.length ? `${alive}/${soldiers.length}` : "—";
    return `Личный состав ${strength}` + (wounded ? ` · раненых ${wounded}` : "") + (Number.isFinite(u.suppression) && u.suppression > 0 ? ` · подавление ${Math.round(u.suppression)}%` : "");
  }
  function closeCyclerList() {
    cyclerListOpen = false;
    const el = cyclerListEl();
    if (el) { el.hidden = true; el.innerHTML = ""; }
    q("cycleLabel")?.setAttribute("aria-expanded", "false");
  }
  function openCyclerList() {
    const el = cyclerListEl();
    const cyc = document.getElementById("ttUnitCycler");
    if (!el || !cyc) return;
    const list = controllableUnits();
    const byId = new Map(list.map((u) => [u.id, u]));
    const tree = hqTreeRows({ units: list }, null);
    el.innerHTML = `<div class="tt-cycler-list-head">Отряды (${list.length})</div><div class="tt-hq-tree" data-hq-tree="cycler">` + tree.map((row) => {
      const u = byId.get(row.id);
      if (!u) return "";
      const active = u.id === state.selectedUnitId;
      const suffix = row.suffix || detachmentSuffixOf(u);
      const title = unitPickerTitle(u) + (suffix && !String(unitPickerTitle(u)).endsWith(suffix) ? suffix : "");
      return `<button type="button" class="tt-cycler-list-row tt-hq-tree-row${active ? " is-active" : ""}" role="option" aria-selected="${active}" data-depth="${row.depth}" data-hq-parent="${esc(row.parentId || "")}" data-cycler-pick="${esc(u.id)}">`
        + `<span class="tt-cycler-list-name">${esc(title)}</span><small>${esc(unitListStatusRu(u))}</small></button>`;
    }).join("") + "</div>";
    el.hidden = false;
    cyclerListOpen = true;
    q("cycleLabel")?.setAttribute("aria-expanded", "true");
    const cr = cyc.getBoundingClientRect();
    el.style.bottom = Math.round(window.innerHeight - cr.top + 8) + "px";
    el.querySelectorAll("[data-cycler-pick]").forEach((btn) => {
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const u = state.units.find((x) => x.id === btn.dataset.cyclerPick);
        closeCyclerList();
        if (!u) return;
        selectUnit(u.id);
        if (u.position) mapLayer.centerOn(u.position.lat, u.position.lon);
        renderAll();
      });
    });
  }
  function toggleCyclerList() {
    if (cyclerListOpen) closeCyclerList();
    else openCyclerList();
  }

  function cycleFriendlyUnit(delta = 1) {
    const list = controllableUnits();
    if (!list.length) return null;
    let idx = list.findIndex((u) => u.id === state.selectedUnitId);
    if (idx < 0) {
      idx = delta >= 0 ? 0 : list.length - 1;
    } else {
      idx = (idx + (delta >= 0 ? 1 : -1) + list.length) % list.length;
    }
    const next = list[idx];
    selectUnit(next.id);
    if (next.position) mapLayer.centerOn(next.position.lat, next.position.lon);
    return next;
  }

  function hideStackPicker() {
    if (stackPickerEl) {
      stackPickerEl.hidden = true;
      stackPickerEl.innerHTML = "";
    }
  }

  const MGRS_TITLE_RE = /^\s*\d{1,2}\s*[C-HJ-NP-X]\s*[A-HJ-NP-Z]{2}\s*\d*\s*$/i;
  function looksLikeMgrsTitle(v) {
    return typeof v === "string" && MGRS_TITLE_RE.test(v);
  }
  /** Читаемое имя отряда для «Выбор отряда (N)»: никогда не сырая координата MGRS. */
  function unitPickerTitle(u) {
    if (!u) return "Отряд";
    for (const v of [u.name, u.shortName, u.callsign, u.label, u.nameRu, u.labelRu]) {
      if (typeof v === "string" && v.trim() && !looksLikeMgrsTitle(v)) return v.trim();
    }
    const typeRu = [u.typeRu, u.typeLabel, u.kindRu, u.unitTypeRu, u.roleRu].find((v) => typeof v === "string" && v.trim() && !looksLikeMgrsTitle(v));
    const reserve = u.isReserve || u.reserve || u.fromReserve || /reserve|резерв/i.test(String(u.id || "") + " " + String(u.source || ""));
    if (reserve) return "Резерв" + (typeRu ? " · " + typeRu.trim() : "");
    if (typeRu) return typeRu.trim();
    return u.side === "rf" ? "Подразделение противника" : "Отряд";
  }

  function showStackPicker(hits, screenPos) {
    if (!stackPickerEl) return;
    stackPickerEl.innerHTML = `
      <div class="usp-head"><span>Выбор отряда (${hits.length})</span><button type="button" class="usp-close" aria-label="Закрыть">✕</button></div>
      ${hits.map((h) => `
        <button type="button" class="usp-row" data-pick-unit="${esc(h.unit.id)}">
          <span class="usp-dot ${h.unit.side}"></span>
          <span class="usp-body">
            <span class="usp-name">${esc(unitPickerTitle(h.unit))}</span>
            <span class="usp-meta">${esc(h.unit.mgrs)}</span>
          </span>
        </button>
      `).join("")}
    `;
    stackPickerEl.hidden = false;
    const x = Math.max(8, Math.min(window.innerWidth - 260, screenPos.x - 120));
    const y = Math.max(84, Math.min(window.innerHeight - 220, screenPos.y - 20));
    stackPickerEl.style.left = x + "px";
    stackPickerEl.style.top = y + "px";

    stackPickerEl.querySelector(".usp-close")?.addEventListener("click", hideStackPicker);
    stackPickerEl.querySelectorAll("[data-pick-unit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectUnit(btn.dataset.pickUnit);
        hideStackPicker();
      });
    });
  }

  function showMapInfo(worldPos) {
    if (!infoEl || !worldPos) return;
    const soil = worldPos.soil || {};
    const eastingM = Number.isFinite(worldPos.eastingM) ? worldPos.eastingM : worldPos.utm?.eastingM;
    const northingM = Number.isFinite(worldPos.northingM) ? worldPos.northingM : worldPos.utm?.northingM;
    const utmHem = worldPos.utm?.hemisphere || (Number.isFinite(worldPos.lat) ? (worldPos.lat < 0 ? "S" : "N") : "");
    const utmZone = worldPos.utm?.zone ? `${worldPos.utm.zone}${utmHem} ` : "";
    const utmStr = Number.isFinite(eastingM) && Number.isFinite(northingM)
      ? `${utmZone}${Math.round(eastingM)}E / ${Math.round(northingM)}N`
      : "—";
    // Блок 9.3: справка по точке (MGRS, высота земли, Skyline, местность/грунт, уклон, локальная погода) — только по клику / long-press.
    infoEl.innerHTML = buildMapPointCardHtml(worldPos, state);
    infoEl.style.display = "block";
    infoEl.querySelector("#infoClose")?.addEventListener("click", hideMapInfo);
    positionMapInfoAboveCycler();
  }

  /** UX: попап «Точка AO · MGRS» всегда выше нижнего циклера подразделений (0 px перекрытия). */
  function positionMapInfoAboveCycler() {
    if (!infoEl || infoEl.style.display === "none") return;
    const cycler = document.getElementById("ttUnitCycler");
    infoEl.style.marginBottom = "";
    if (!cycler || cycler.hidden || getComputedStyle(cycler).display === "none") { infoEl.style.removeProperty("bottom"); return; }
    const cr = cycler.getBoundingClientRect();
    if (!(cr.height > 0)) { infoEl.style.bottom = ""; return; }
    const vh = window.innerHeight || 844;
    const desiredBottom = Math.ceil(vh - cr.top + 8);
    infoEl.style.setProperty("bottom", desiredBottom + "px", "important");
    // Дополнительная проверка фактического перекрытия.
    const ir = infoEl.getBoundingClientRect();
    const c2 = cycler.getBoundingClientRect();
    const overlapY = Math.min(ir.bottom, c2.bottom) - Math.max(ir.top, c2.top);
    const overlapX = Math.min(ir.right, c2.right) - Math.max(ir.left, c2.left);
    if (overlapY > 0 && overlapX > 0) infoEl.style.setProperty("bottom", Math.ceil(desiredBottom + overlapY + 8) + "px", "important");
  }

  function hideMapInfo() {
    if (infoEl) infoEl.style.display = "none";
  }


  const COA_PICK_LABELS = {
    PL: "PL (Рубеж)",
    OBJ: "OBJ (Объект)",
    Axis: "Axis (Ось)",
    CFL: "CFL (Согл. огонь)",
    FSCL: "FSCL (Коорд. огня)",
    RFL: "RFL (Огран. огня)",
    NFA: "NFA (Запрет огня)",
  };
  function coaIstarPickPrompt(source, kind, collected, needed) {
    if (source === "istar") return `ISTAR ${kind || ""}: центр зоны — коснитесь карты`.replace("  ", " ");
    const n = Math.max(1, Number(needed) || 1);
    const i = Math.min((Number(collected) || 0) + 1, n);
    const label = COA_PICK_LABELS[kind] || String(kind || "COA");
    return `${label}: точка ${i}/${n} — коснитесь карты`;
  }


  function unitHasFuelTank(unit) {
    if (!unit) return false;
    if (unit.vehicle) return true;
    if (Array.isArray(unit.vehicles) && unit.vehicles.length) return true;
    if (Number(unit.fuelMax) > 0 || Number(unit.maxFuel) > 0 || Number(unit.fuelCapacity) > 0 || Number(unit.fuelCapacityLiters) > 0) return true;
    if (unit.kind === "vehicle" || unit.isVehicle) return true;
    if (unit.vehicleProfileId || unit.vehicleType || unit.vehicleClass) return true;
    return false;
  }
  function summaryFuelShown(unit) {
    if (!unit || unit.fuelPct == null) return false;
    if (unitHasFuelTank(unit)) return true;
    return Number(unit.fuelPct) > 0;
  }

  function setPrompt(text) {
    if (!promptPill || !promptText) return;
    if (text) {
      promptText.textContent = relabelSideText(text, state);
      promptPill.classList.add("show");
    } else {
      promptPill.classList.remove("show");
    }
  }

  function setDrawer(which) {
    openDrawer = openDrawer === which ? null : which;
    const isLayers = openDrawer === "layers";
    const isLog = openDrawer === "log";
    if (layersDrawer) layersDrawer.hidden = !isLayers;
    if (logDrawer) logDrawer.hidden = !isLog;
    // Поповер «Слои» не затемняет и не размывает карту: скрим только у журнала.
    if (scrimEl) scrimEl.hidden = !isLog;
    // UX: при открытой шторке «Слои» / журнала плашка подсказки приказа не перекрывает меню.
    if (promptPill) promptPill.classList.toggle("ux-hidden-by-drawer", !!openDrawer);
    document.querySelector('[data-tt="layersBtn"]')?.setAttribute("aria-expanded", String(isLayers));
    q("logBtn")?.setAttribute("aria-expanded", String(isLog));
    if (isLayers) renderLayersDrawer();
    if (isLog) {
      logDrawerTab = "journal";
      applyLogDrawerTabSafe();
      renderLogDrawer();
    }
    syncOverlayOpenClassSafe();
  }

  function renderLogDrawer() {
    normalizeEngineLogEntries();
    renderHistoryBox();
    cardRoster.renderBattleLog(q("logBody"), state.log, state);
  }

  function renderLayersDrawer() {
    const body = q("layersBody");
    if (!body) return;
    tacticalPanels?.decorateLayersDrawer();
    positionLayersPopover();
  }

  function positionLayersPopover() {
    const drawer = layersDrawer;
    if (!drawer || drawer.hidden) return;
    // Компактная «папка» 3×3 внизу экрана по центру; верх карты остаётся открытым.
    drawer.style.left = "50%";
    drawer.style.right = "auto";
    drawer.style.top = "auto";
    drawer.style.bottom = "";
  }


  // ------------------------------------------------------------------ Цепочка приказов («следующий приказ»)
  let radialQueueMode = false;
  let chainControls = null;
  let chainHintEl = null;
  let chainControlsRaf = 0;

  function scheduleChainControlsUpdate() {
    if (typeof requestAnimationFrame !== "function") { updateOrderChainControls(); return; }
    if (chainControlsRaf) return;
    chainControlsRaf = requestAnimationFrame(() => { chainControlsRaf = 0; updateOrderChainControls(); });
  }

  function setRadialQueueMode(on) {
    radialQueueMode = !!on;
    document.body.classList.toggle("order-chain-queue-mode", radialQueueMode);
    updateQueueHint();
  }

  function updateQueueHint() {
    if (!chainHintEl) {
      chainHintEl = document.createElement("div");
      chainHintEl.className = "order-chain-queue-hint";
      chainHintEl.setAttribute("data-chain-queue-hint", "");
      chainHintEl.setAttribute("role", "status");
      chainHintEl.textContent = "Следующий приказ";
      chainHintEl.hidden = true;
      document.body.appendChild(chainHintEl);
    }
    const show = radialQueueMode && !!(radial && radial.isOpen());
    if (chainHintEl.hidden !== !show) chainHintEl.hidden = !show;
  }

  function clearChainForNewOrder(unitId) {
    const res = clearUnitChain(state, unitId);
    invalidateQueuedRoutesCache(unitId);
    refreshQueuedRoutesLayer();
    return res;
  }

  /** Перерисовывает будущие маршруты выбранного отряда после любого изменения цепочки. */
  function refreshQueuedRoutesLayer() {
    syncActiveRouteForUnit(selectedUnit());
  }

  /** Помечает приказ как манёвр, чтобы карточка показывала «Манёвр (Контакт)», а не тактическое действие. */
  function markManeuverOrder(unit, actionId, mode) {
    if (!unit) return;
    if (!unit.order || typeof unit.order !== "object") {
      unit.order = {
        maneuverMode: mode || unit.maneuverMode || "contact",
        tacticalAction: unit.tacticalAction ?? null,
        fireTargetId: unit.fireTargetId ?? null,
        halt: false,
        issuedTurn: state.turn,
        source: "player",
      };
    }
    unit.order.maneuverOrder = true;
    unit.order.maneuverMode = mode || unit.maneuverMode || "contact";
    if (actionId) unit.order.radialActionId = actionId;
  }

  /** Звено цепочки типа move, исполненное движком, тоже помечается как манёвр (по entry.orderId). */
  function stampManeuverFlagsFromChain() {
    const orders = Array.isArray(state.orderQueue?.orders) ? state.orderQueue.orders : [];
    if (!orders.length) return;
    for (const u of state.units || []) {
      const o = u && u.order;
      if (!o || typeof o !== "object" || typeof o.maneuverOrder === "boolean" || !o.orderId) continue;
      const e = orders.find((x) => x && x.id === o.orderId);
      const pl = e ? (e.order ?? e.payload) : null;
      if (pl && pl.type === "move") {
        o.maneuverOrder = true;
        o.maneuverMode = pl.maneuverMode || o.maneuverMode || u.maneuverMode || "contact";
      }
    }
  }

  function handleQueuedRadialChoice(unit, actionId, item) {
    const spec = chainSpecForRadialAction(actionId);
    if (spec.kind === "unsupported") {
      const msg = "«" + (item?.label || spec.labelRu || actionId) + "»: этот пункт нельзя поставить в цепочку приказов.";
      showFlash(msg);
      addLog("приказ", unit.name + ": " + msg);
      return;
    }
    if (!checkCommsForOrder(unit).ok) return;
    if (actionId === "def_mines") {
      openSquadEngineeringPanel(unit, "chain");
      return;
    }
    if (spec.kind === "move") {
      state.pendingAction = { type: "move", queued: true, actionId, maneuverMode: spec.maneuverMode, label: item?.label || "Манёвр", unitId: unit.id };
      setPrompt(marchPromptFor(unit, formatManeuverPrompt(item && typeof item === "object" ? item : null, MANEUVER_MODE_SHORT_RU[spec.maneuverMode], { queued: true }), spec.maneuverMode));
      renderAll();
      return;
    }
    if (spec.kind === "fire_target") {
      selectUnit(unit.id);
      toggleSheetExpanded(false);
      state.pendingAction = { type: "fire_target", queued: true, unitId: unit.id };
      setPrompt("Следующий приказ: " + (unit.shortName || unit.name) + " — выберите цель огня (тап по отряду РФ)");
      renderAll();
      return;
    }
    if (spec.kind === "fire_support" || spec.kind === "smoke") {
      selectUnit(unit.id);
      toggleSheetExpanded(false);
      state.pendingAction = { type: spec.kind === "smoke" ? "smoke" : "artillery", queued: true, unitId: unit.id };
      setPrompt("Следующий приказ: " + (unit.shortName || unit.name) + " — " + (spec.kind === "smoke" ? "Дымы: выберите точку завесы на карте" : "ОВгП: выберите точку на карте"));
      renderAll();
      return;
    }
    const res = enqueueChainAction(state, unit.id, actionId, {});
    if (res.ok) {
      addLog("приказ", unit.name + ": следующий приказ в цепочке — " + (res.entry?.labelRu || spec.labelRu) + ".");
      showFlash("Следующий приказ добавлен в цепочку");
    } else {
      showFlash(res.reason || "Не удалось поставить следующий приказ");
    }
    syncActiveRouteForUnit(selectedUnit());
    renderAll();
  }

  function queuedChainCount(unitId) {
    const orders = Array.isArray(state.orderQueue?.orders) ? state.orderQueue.orders : [];
    return orders.filter((o) => o && o.unitId === unitId && o.status === "queued" && (o.chain === true || o.trigger?.chain === true)).length;
  }

  function hqPanelOpen() {
    const m = document.querySelector('.tp-modal[data-kind="reserves"]');
    return !!(m && !m.hidden);
  }

  function chainUnitScreenBounds(unit, vp) {
    const pt = vp.worldToScreen(unit.position.lat, unit.position.lon);
    const rect = canvas && typeof canvas.getBoundingClientRect === "function" ? canvas.getBoundingClientRect() : { left: 0, top: 0 };
    const zoom = Number(vp.zoom) || 15;
    const size = Math.max(34, Math.min(46, Math.round(36 + (zoom - 13) * 2)));
    const cx = pt.x + (rect.left || 0);
    const cy = pt.y + (rect.top || 0);
    const unitBox = { left: cx - size / 2, top: cy - size / 2, right: cx + size / 2, bottom: cy + size / 2 };
    const soldiers = Array.isArray(unit.soldiers) ? unit.soldiers : [];
    const alive = soldiers.filter((x) => x && x.alive !== false).length;
    const baseName = unit.shortName || unit.name || unit.id || "";
    const text = soldiers.length ? baseName + " (" + alive + "/" + soldiers.length + ")" : String(baseName);
    let tw = text.length * 6.6;
    try {
      const ctx = canvas.getContext && canvas.getContext("2d");
      if (ctx && typeof ctx.measureText === "function") {
        ctx.save();
        ctx.font = "600 11px system-ui, sans-serif";
        tw = ctx.measureText(text).width;
        ctx.restore();
      }
    } catch { /* оценка по длине */ }
    const labelTop = cy + size * 0.46;
    const labelBox = { left: cx - tw / 2 - 6, top: labelTop - 1, right: cx + tw / 2 + 6, bottom: labelTop + 17 };
    return { x: cx, y: cy, unitBox, labelBox };
  }

  function ensureChainControls() {
    if (chainControls || typeof document === "undefined") return chainControls;
    chainControls = createOrderChainControls({
      doc: document,
      host: document.body,
      onAdd: () => {
        const unit = selectedUnit();
        if (!unit || !checkControllable(unit)) return;
        setRadialQueueMode(true);
        const vp = mapLayer.getViewport();
        const b = chainUnitScreenBounds(unit, vp);
        if (!openRadialForUnit(unit.id, { x: b.x, y: b.y })) setRadialQueueMode(false);
      },
      onRemove: () => {
        const unit = selectedUnit();
        if (!unit || !checkControllable(unit)) return;
        const res = cancelLastChainOrder(state, unit.id);
        invalidateQueuedRoutesCache(unit.id);
        if (res && res.ok) {
          if (res.removed === "queued") addLog("приказ", unit.name + ": отменён последний приказ цепочки.");
          else if (res.removed === "current") addLog("приказ", unit.name + ": текущий приказ отменён.");
        } else if (res && res.reason) {
          showFlash(res.reason);
        }
        if (state.selectedUnitId !== unit.id) state.selectedUnitId = unit.id;
        syncActiveRouteForUnit(unit);
        renderAll();
      },
    });
    chainControls.el.style.position = "fixed";
    return chainControls;
  }

  function updateOrderChainControls() {
    const ctl = ensureChainControls();
    if (!ctl) return;
    updateQueueHint();
    const unit = selectedUnit();
    const picking = !!(state.pendingAction || casevacPickKind || (coaIstarUi && coaIstarUi.isPicking && coaIstarUi.isPicking()) || tacticalPanels?.isMapPickActive?.());
    const menuOpen = !!(menuMdmpUi && menuMdmpUi.isOpen && menuMdmpUi.isOpen());
    if (!unit || !checkControllable(unit) || !unit.position || picking || state.sheetExpanded || hqPanelOpen() || menuOpen) {
      ctl.hide();
      return;
    }
    const vp = mapLayer.getViewport();
    const b = chainUnitScreenBounds(unit, vp);
    const safe = chainControlsSafeViewport();
    // Отряд ушёл за видимую часть карты (под верхнюю панель, под карточку или за край) — кнопки не держим у края экрана.
    const ub = b.unitBox;
    if (ub.right < safe.left || ub.left > safe.left + safe.width || ub.bottom < safe.top || ub.top > safe.top + safe.height) {
      ctl.hide();
      return;
    }
    ctl.update({
      x: b.x,
      y: b.y,
      visible: true,
      canRemove: hasCurrentOrder(unit) || queuedChainCount(unit.id) > 0,
      unitBox: b.unitBox,
      labelBox: b.labelBox,
      viewport: safe,
    });
  }

  /** Видимая часть карты между верхней панелью HUD и нижней карточкой отряда (экранные координаты). */
  function chainControlsSafeViewport() {
    const rect = canvas.getBoundingClientRect();
    const left = rect.left;
    let top = rect.top;
    let right = rect.left + (rect.width || window.innerWidth);
    let bottom = rect.top + (rect.height || window.innerHeight);
    const topbar = document.querySelector(".tt-topbar");
    if (topbar && !topbar.hidden) {
      const tr = topbar.getBoundingClientRect();
      if (tr.height > 0) top = Math.max(top, tr.bottom);
    }
    const sheet = document.querySelector('[data-tt="sheet"]');
    if (sheet && !sheet.hidden && getComputedStyle(sheet).display !== "none") {
      const sr = sheet.getBoundingClientRect();
      if (sr.height > 0) bottom = Math.min(bottom, sr.top);
    }
    const pill = document.getElementById("radialPromptPill");
    if (pill && !pill.hidden && getComputedStyle(pill).display !== "none") {
      const pr = pill.getBoundingClientRect();
      if (pr.height > 0 && pr.top > top) bottom = Math.min(bottom, pr.top);
    }
    if (bottom < top) bottom = top;
    return { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  }

  function enqueueBuilderMove(unit, target, trigger) {
    if (!checkCommsForOrder(unit).ok) return;
    const tr = trigger && typeof trigger === "object" ? trigger : { type: trigger || "on_turn" };
    if (tr.type === "after_previous") {
      const res = enqueueChainedOrder(state, unit.id, { type: "move", waypoints: [target], maneuverMode: unit.maneuverMode || "contact" }, { labelRu: "Маршрут" });
      invalidateQueuedRoutesCache(unit.id);
      if (res.ok) addLog("приказ", unit.name + ": маршрут к новой точке поставлен в цепочку (после предыдущего).");
      else showFlash(res.reason || "Приказ не поставлен в очередь");
      return;
    }
    const q = ensureStateOrderQueue(state);
    const triggerObj = { ...tr };
    if (triggerObj.type === "on_turn" && !Number.isInteger(triggerObj.turn)) triggerObj.turn = (Number.isInteger(state.turn) ? state.turn : 0) + 1;
    const res = enqueueOrder(q, { unitId: unit.id, side: unit.side ?? null, order: { type: "move", waypoints: [{ lat: target.lat, lon: target.lon, mgrs: target.mgrs }], maneuverMode: unit.maneuverMode || "contact" }, trigger: triggerObj, labelRu: "Маршрут" }, { turn: state.turn, state, unit });
    if (res.ok) addLog("приказ", res.reason || (unit.name + ": маршрут к новой точке поставлен в очередь."));
    else showFlash(res.reason || "Приказ не поставлен в очередь");
  }

  function renderChainListSection(unit) {
    const host = q("details");
    if (!host) return;
    host.querySelector('[data-ux="orderChain"]')?.remove();
    if (!unit || !checkControllable(unit)) return;
    const items = buildChainListModel(state, unit.id);
    const sec = document.createElement("section");
    sec.className = "order-chain-list";
    sec.setAttribute("data-ux", "orderChain");
    const title = document.createElement("h4");
    title.className = "order-chain-list-title";
    title.textContent = "Цепочка приказов";
    sec.appendChild(title);
    const ol = document.createElement("ol");
    ol.className = "order-chain-list-items";
    ol.setAttribute("data-chain-list", "");
    if (!items.length) {
      const li = document.createElement("li");
      li.className = "order-chain-list-empty";
      li.textContent = "Приказов нет";
      ol.appendChild(li);
    }
    for (const it of items) {
      const li = document.createElement("li");
      li.className = "order-chain-list-item" + (it.current ? " is-current" : "");
      li.setAttribute("data-chain-stage", String(it.stage));
      const stage = document.createElement("span");
      stage.className = "order-chain-list-stage";
      stage.textContent = String(it.stage);
      const txt = document.createElement("span");
      txt.className = "order-chain-list-txt";
      const strong = document.createElement("strong");
      strong.textContent = (it.current ? "Сейчас: " : "") + it.labelRu;
      const small = document.createElement("small");
      const parts = [];
      if (it.endMgrs) parts.push(it.endMgrs);
      if (it.metaRu) parts.push(it.metaRu);
      if (Number.isFinite(it.etaMinutes)) parts.push("ETA ≈ " + Math.round(it.etaMinutes) + " мин" + (Number.isFinite(it.etaTurns) ? " (" + it.etaTurns + " ход.)" : ""));
      small.textContent = parts.join(" · ");
      txt.appendChild(strong);
      if (parts.length) txt.appendChild(small);
      li.appendChild(stage);
      li.appendChild(txt);
      ol.appendChild(li);
    }
    sec.appendChild(ol);
    const page = host.querySelector('[data-sheet-page="orders"]');
    if (page) page.prepend(sec);
    else host.appendChild(sec);
  }

  function queuedRoutesForSelection(unit) {
    if (!unit || !checkControllable(unit)) return [];
    try { return buildQueuedRoutesForLayer(state, unit.id); } catch { return []; }
  }

  function syncQueuedRoutesForUnit(unit) {
    if (typeof mapLayer.setQueuedRoutes !== "function") return [];
    const queued = queuedRoutesForSelection(unit);
    mapLayer.setQueuedRoutes(queued);
    return queued;
  }

  function syncActiveRouteForUnit(unit) {
    if (!unit) {
      state.routePreview = null;
      mapLayer.setActiveRoute(null);
      syncQueuedRoutesForUnit(null);
      scheduleChainControlsUpdate();
      return;
    }
    const pts = routePointsOf(unit.route);
    if (!pts || pts.length < 2) {
      state.routePreview = null;
      const queued = syncQueuedRoutesForUnit(unit);
      if (queued.length) {
        mapLayer.setActiveRoute(null, {
          side: unit.side,
          turnContext: {
            turnDurationMin: Number.isFinite(state.turnDurationMin) && state.turnDurationMin > 0 ? state.turnDurationMin : 10,
            maneuverMode: unit.maneuverMode || "contact",
            groundState: state.groundState || state.ground || undefined,
          },
        });
      } else {
        mapLayer.setActiveRoute(null);
      }
      scheduleChainControlsUpdate();
      return;
    }
    syncQueuedRoutesForUnit(unit);
    state.routePreview = { points: pts, endpoint: pts[pts.length - 1] };
    const modeShort = MANEUVER_MODE_SHORT_RU[unit.maneuverMode || "contact"] || "Контакт";
    const etaMin = Number.isFinite(Number(unit.etaMin)) ? Number(unit.etaMin) : (unit.route?.etaMin ?? null);
    const etaTurns = Number.isFinite(Number(unit.etaTurns)) ? Number(unit.etaTurns) : (unit.route?.etaTurns ?? null);
    const etaLabel = etaMin != null
      ? `ETA ${formatEtaLabel(etaMin)}${etaTurns != null ? ` (${etaTurns} ход.)` : ""}`
      : null;
    const mr = unit.route && typeof unit.route === "object" ? unit.route.maneuverRoute : null;
    mapLayer.setActiveRoute(pts, {
      side: unit.side,
      modeLabel: modeShort,
      etaLabel,
      turnContext: {
        route: unit.route,
        plan: mr || null,
        turnDurationMin: Number.isFinite(state.turnDurationMin) && state.turnDurationMin > 0 ? state.turnDurationMin : 10,
        maneuverMode: unit.maneuverMode || unit.route?.maneuverMode || "contact",
        etaMinutes: Number.isFinite(Number(unit.etaMin)) ? Number(unit.etaMin) : undefined,
        groundState: state.groundState || state.ground || undefined,
      },
    });
    scheduleChainControlsUpdate();
  }


  /** FOW: карточка контакта противника показывает только честные разведданные. */
  function enemyContactIntel(unit) {
    const view = state.intelView || {};
    const list = Array.isArray(view.enemyContacts) ? view.enemyContacts : (Array.isArray(view.contacts) ? view.contacts : []);
    return list.find((c) => c && (c.unitId === unit.id || c.id === unit.id || c.targetId === unit.id)) || null;
  }

  function buildEnemyIntelFields(unit) {
    const c = enemyContactIntel(unit);
    const levelRu = c?.levelRu || ({ suspected: "предполагаемый", detected: "обнаружен", identified: "опознан" })[c?.contactLevel] || (c ? String(c.contactLevel || "контакт") : "обнаружен");
    const src = c ? (Array.isArray(c.lastSeenBy) && c.lastSeenBy.length ? c.lastSeenBy.join(", ") : (c.sourceRu || c.sensorRu || c.source || "наблюдение")) : "наблюдение";
    const turn = Number.isInteger(state.turn) ? state.turn : 0;
    let age = "нет данных";
    if (c && Number.isInteger(c.lastSeenTurn)) {
      const dt = Number.isInteger(c.ageTurns) ? c.ageTurns : Math.max(0, turn - c.lastSeenTurn);
      age = dt === 0 ? "текущий ход" : "ход " + c.lastSeenTurn + " (" + dt + " ход. назад, ~" + dt * (state.turnDurationMin || 10) + " мин)";
    } else if (c && Number.isInteger(c.ageTurns)) {
      age = c.ageTurns === 0 ? "текущий ход" : c.ageTurns + " ход. назад";
    }
    let bda = "видимых поражений не отмечено";
    const st = c?.status;
    if (st && typeof st === "object") {
      const parts = [];
      if (st.burning || st.onFire) parts.push("горит");
      if (st.smoke) parts.push("дым");
      if (st.immobilized || st.mobilityKill) parts.push("обездвижен");
      if (Number.isFinite(st.visibleCasualties) && st.visibleCasualties > 0) parts.push("видимые потери: " + st.visibleCasualties);
      if (parts.length) bda = parts.join(", ");
    } else if (typeof c?.bdaRu === "string") bda = c.bdaRu;
    else if (typeof c?.stance === "string" && c.stance) bda = "наблюдаемая активность: " + c.stance;
    return [
      ["Опознание", levelRu],
      ["Сенсор", String(src)],
      ["Давность", age],
      ["BDA", bda],
    ];
  }

  function applyEnemyIntelCard(unit, stEl) {
    const fields = buildEnemyIntelFields(unit);
    if (stEl) {
      stEl.textContent = "Опознание: " + fields[0][1];
      stEl.dataset.status = "contact";
    }
    const bars = q("bars");
    if (bars) {
      bars.innerHTML = '<div class="ux-enemy-intel" data-ux="enemyIntel">' + fields.map(([k, v]) => '<span class="ux-enemy-intel-item"><small>' + esc(k) + ':</small> ' + esc(v) + '</span>').join("") + '</div>';
    }
    // Детали контакта противника: только честная разведсводка (и в свёрнутом, и в раскрытом виде).
    const details = q("details");
    if (details) {
      details.innerHTML = '<div class="ux-enemy-intel ux-enemy-intel-details" data-ux="enemyIntelDetails">'
        + fields.map(([k, v]) => '<div class="ux-enemy-intel-item"><small>' + esc(k) + ':</small> ' + esc(v) + '</div>').join("")
        + '<div class="mgrs-enemy-readonly" data-rf-readonly="true">Контакт противника · только наблюдение, управление недоступно</div>'
        + '</div>';
    }
  }


  // Развёрнутая карточка: 4 горизонтальные страницы со scroll-snap и вкладками.
  const SHEET_PAGES = [
    ["state", "Состояние"],
    ["orders", "Приказы"],
    ["med", "Бойцы / Мед"],
    ["ammo", "БК и связь"],
  ];
  let sheetPageIndex = 0;
  function layoutSheetPages(unit) {
    const host = q("details");
    if (!host || !state.sheetExpanded) return;
    const grid = host.querySelector(":scope > .tt-detail-grid");
    if (!grid) return;
    const blocks = [...grid.children];
    const left = blocks[0];
    const right = blocks[1];
    const tabs = document.createElement("div");
    tabs.className = "tt-sheet-tabs";
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "Разделы карточки отряда");
    const pages = document.createElement("div");
    pages.className = "tt-sheet-pages";
    pages.setAttribute("data-ux", "sheetPages");
    const pageEls = SHEET_PAGES.map(([id, label], i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "tt-sheet-tab";
      b.dataset.sheetTab = id;
      b.setAttribute("role", "tab");
      b.textContent = label;
      tabs.appendChild(b);
      const p = document.createElement("section");
      p.className = "tt-sheet-page";
      p.dataset.sheetPage = id;
      p.setAttribute("role", "tabpanel");
      p.setAttribute("aria-label", label);
      pages.appendChild(p);
      return p;
    });
    const [pState, pOrders, pMed, pAmmo] = pageEls;
    const take = (sel, dest, root) => { const el = (root || left)?.querySelector(sel); if (el) dest.appendChild(el); };
    // Состояние: сводка, 5 шкал, причины.
    if (left) {
      [...left.children].forEach((ch) => {
        if (ch.matches("h4, .mgrs-meta-line:not(.mgrs-cls-summary), .mgrs-fort-cover-row, .mgrs-eng-status, .eng-stock-card, .mgrs-ue-box, .mgrs-enemy-readonly")) pState.appendChild(ch);
      });
    }
    if (unit) {
      const docDetails = document.createElement("details");
      docDetails.className = "chu-unit-doctrine";
      docDetails.setAttribute("data-ux", "unitDoctrine");
      if (unitDoctrineExpanded) docDetails.open = true;
      docDetails.innerHTML = '<summary class="chu-unit-doctrine-summary">Доктрина отряда</summary><div data-ux="unitDoctrineBody"></div>';
      const docBody = docDetails.querySelector('[data-ux="unitDoctrineBody"]');
      let mountedUnitDoc = false;
      const ensureUnitDoc = () => {
        if (mountedUnitDoc || !docBody) return;
        mountedUnitDoc = true;
        mountUnitDoctrineSection(docBody, {
          getState: () => state,
          getEffectiveUnitDoctrine,
          setUnitDoctrine: (st, uid, patch) => { const r = setUnitDoctrine(st, uid, patch); renderAll(); return r; },
          clearUnitDoctrine: (st, uid) => { const r = clearUnitDoctrine(st, uid); renderAll(); return r; },
        }, { unitId: unit.id, readOnly: !checkControllable(unit) });
      };
      if (docDetails.open) ensureUnitDoc();
      docDetails.addEventListener("toggle", () => {
        unitDoctrineExpanded = docDetails.open;
        if (docDetails.open) ensureUnitDoc();
      });
      pState.appendChild(docDetails);
    }
    // Приказы: манёвр, маршрут, действия, секторы, очередь приказов.
    if (left) {
      [...left.children].forEach((ch) => {
        if (ch.matches(".mgrs-status-pills") || ch.matches("[data-link-intel]") || ch.classList.contains("mgrs-link-intel")) return;
        pOrders.appendChild(ch);
      });
    }
    const oq = host.querySelector(':scope > [data-ux="orderQueue"]');
    if (oq) pOrders.appendChild(oq);
    // Бойцы / Мед
    take(".mgrs-cls-summary", pMed, left);
    if (right) pMed.appendChild(right);
    const cv = host.querySelector(':scope > [data-ux="casevacShuttle"]');
    if (cv) pMed.appendChild(cv);
    // БК и связь
    if (left) [...left.children].forEach((ch) => pAmmo.appendChild(ch));
    const soldiers = Array.isArray(unit?.soldiers) ? unit.soldiers : [];
    const ammoBox = document.createElement("div");
    ammoBox.className = "tt-detail-block tt-sheet-ammo";
    const pct = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) + "%" : "н/д");
    const rows = soldiers.map((s) => {
      const w = s.weapon?.labelRu || s.weaponLabelRu || s.weaponId || s.weapon || "штатное оружие";
      const ammo = s.ammo ?? s.ammoRounds ?? s.ammoCount;
      const mag = s.ammoMax ?? s.ammoCapacity;
      return "<div class=\"mgrs-meta-line\">" + esc(s.shortName || s.name || s.callsign || s.id || "боец") + ": <b>" + esc(typeof w === "object" ? (w.labelRu || w.weaponId || "оружие") : String(w)) + "</b>"
        + (ammo != null ? " · БК <b>" + esc(String(ammo)) + (mag != null ? "/" + esc(String(mag)) : "") + "</b>" : "") + "</div>";
    }).join("");
    ammoBox.innerHTML = "<h4>Вооружение и боекомплект</h4>"
      + "<div class=\"mgrs-meta-line\">БК отряда: <b>" + pct(unit?.ammoPct) + "</b>" + (summaryFuelShown(unit) ? " · Топливо: <b>" + pct(unit.fuelPct) + "</b>" : "") + "</div>"
      + (rows || "<div class=\"muted\">Нет данных о вооружении</div>");
    pAmmo.appendChild(ammoBox);
    grid.remove();
    host.prepend(pages);
    host.prepend(tabs);
    const syncTabs = () => {
      const w = pages.clientWidth || 1;
      const idx = Math.max(0, Math.min(SHEET_PAGES.length - 1, Math.round(pages.scrollLeft / w)));
      sheetPageIndex = idx;
      tabs.querySelectorAll(".tt-sheet-tab").forEach((b, i) => {
        b.classList.toggle("active", i === idx);
        b.setAttribute("aria-selected", String(i === idx));
      });
    };
    const go = (i, smooth) => {
      pages.scrollTo({ left: i * pages.clientWidth, behavior: smooth ? "smooth" : "auto" });
      sheetPageIndex = i;
    };
    tabs.addEventListener("click", (ev) => {
      const b = ev.target.closest("[data-sheet-tab]");
      if (!b) return;
      go(SHEET_PAGES.findIndex(([id]) => id === b.dataset.sheetTab), true);
      setTimeout(syncTabs, 260);
    });
    pages.addEventListener("scroll", () => { window.requestAnimationFrame(syncTabs); }, { passive: true });
    requestAnimationFrame(() => { go(sheetPageIndex, false); syncTabs(); });
  }

  function syncAssetQueueOnCard(unit) {
    const details = q("details");
    if (!details || !unit) return;
    const prev = details.querySelector('[data-lg="cardQueues"]');
    if (prev) prev.remove();
    const side = state.playerSide || "zsu";
    if (unit.side !== side) return;
    const ids = [String(unit.id)];
    const nets = [state.logisticsBySide, state.sandboxSetup?.logisticsBySide];
    for (const n of nets) {
      const net = n && n[side];
      if (!net || !Array.isArray(net.carriers)) continue;
      for (const c of net.carriers) if (c && String(c.unitId) === String(unit.id) && c.id) ids.push(String(c.id));
      break;
    }
    const html = renderAssetQueueHtml(state, ids, side);
    if (html) details.insertAdjacentHTML("beforeend", html);
  }

  function renderUnitSheet() {
    const unit = selectedUnit();
    renderUnitCycler();
    if (!unit) {
      renderCardCombatStatus(null, false);
      sheetEl.hidden = true;
      // Мобильный UX: без выбранного подразделения нижняя карточка и подсказка скрыты — максимум карты.
      emptyEl.hidden = true;
      syncCssMetrics();
      return;
    }
    emptyEl.hidden = true;
    sheetEl.hidden = false;
    sheetEl.dataset.side = unit.side;
    sheetEl.classList.toggle("expanded", !!state.sheetExpanded);
    const sheetClose = q("sheetClose");
    if (sheetClose) sheetClose.hidden = !state.sheetExpanded;

    stampManeuverFlagsFromChain();
    const summary = cardRoster.renderUnitCardSummary(unit, state);
    q("sym").innerHTML = summary.symbolHtml;
    q("name").textContent = summary.name;
    q("side").textContent = summary.sideLabel;
    const stEl = q("status");
    stEl.textContent = summary.statusLabel;
    stEl.dataset.status = summary.statusKey;
    const headSub = stEl?.parentElement;
    if (headSub) {
      let fortPeek = headSub.querySelector('[data-fort-cover-peek]');
      if (summary.fortificationCover) {
        if (!fortPeek) {
          fortPeek = document.createElement("span");
          fortPeek.className = "tt-fort-badge";
          fortPeek.setAttribute("data-fort-cover-peek", "active");
          headSub.appendChild(fortPeek);
        }
        fortPeek.dataset.fortStage = summary.fortificationCover.stage;
        fortPeek.dataset.fortProtection = String(summary.fortificationCover.protectionPct);
        fortPeek.textContent = `${summary.fortificationCover.label} +${summary.fortificationCover.protectionPct}%`;
        fortPeek.title = `Активное укрытие: ${summary.fortificationCover.label} (+${summary.fortificationCover.protectionPct}% защиты, ${summary.fortificationCover.distanceText} до линии окопа)`;
      } else if (fortPeek) {
        fortPeek.remove();
      }
      // Блок 3B: компактные бейджи NOCOMM (с причиной) и NOGNSS в свёрнутой карточке.
      let linkPeek = headSub.querySelector('[data-link-badges="card"]');
      const badgesHtml = summary.statusBadgesHtml || "";
      if (badgesHtml) {
        if (!linkPeek) {
          linkPeek = document.createElement("span");
          linkPeek.className = "mgrs-link-badges";
          linkPeek.setAttribute("data-link-badges", "card");
          headSub.appendChild(linkPeek);
        }
        if (linkPeek.innerHTML !== badgesHtml) linkPeek.innerHTML = badgesHtml;
      } else if (linkPeek) {
        linkPeek.remove();
      }
    }
    q("bars").innerHTML = summary.barsHtml;
    const enemyCard = !checkControllable(unit);
    sheetEl.classList.toggle("ux-enemy-card", enemyCard);
    if (enemyCard) applyEnemyIntelCard(unit, stEl);

    // UX (iPhone): кнопка «Подробнее / Свернуть» убрана из вида — карточкой управляют ручка и свайп.
    // Сам элемент остаётся в DOM скрытым для совместимости с существующими тестами.
    const moreBtn = q("more");
    if (moreBtn) {
      moreBtn.hidden = true;
      moreBtn.setAttribute("aria-hidden", "true");
      moreBtn.setAttribute("tabindex", "-1");
      moreBtn.setAttribute("aria-expanded", String(!!state.sheetExpanded));
    }
    q("handle")?.setAttribute("aria-expanded", String(!!state.sheetExpanded));

    if (state.sheetExpanded) {
      cardRoster.renderUnitCardRoster(q("details"), unit, state, {
        isControllable: (u) => checkControllable(u),
        onMedicalAction: handleMedicalAction,
        onRequestCasevac: (uid, sid) => handleRequestCasevac(uid, sid),
        onOpenRadial: (uid) => openRadialForUnit(uid),
        onSelectManeuverMode: (uid, mode) => setManeuverMode(uid, mode),
        onStartFireTarget: (uid) => beginFireTargetSelection(uid),
        onAssignFireTarget: (enemyId) => {
          const shooterId = state.lastFriendlyUnitId || controllableUnits()[0]?.id;
          if (!shooterId) return;
          const res = setFireTarget(shooterId, enemyId);
          if (res?.ok) {
            selectUnit(shooterId);
            showFlash(`Цель огня назначена: ${unit.shortName || unit.name}`);
          }
        },
        onSelectTacticalAction: (uid, actionKey) => {
          const u = setUnitTacticalAction(uid, actionKey, {
            promptOrient: actionKey === "ambush" || actionKey === "recon",
          });
          if (u) {
            addLog("приказ", `${u.name}: ${TACTICAL_ACTION_LABELS_RU[actionKey] || actionKey}.`);
            if (actionKey === "ambush" || actionKey === "recon") toggleSheetExpanded(false);
          }
        },
        onOrientAmbush: (uid) => {
          toggleSheetExpanded(false);
          beginAmbushOrientation(uid);
        },
        onSetAmbushArc: (uid, arcDeg) => setUnitAmbushSector(uid, { arcDeg }),
        onOrientObservation: (uid) => {
          toggleSheetExpanded(false);
          beginObservationOrientation(uid);
        },
        onSetObservationSector: (uid, patch) => setUnitObservationSector(uid, patch),
        onWaveCAction: (uid, actionId) => handleWaveCAction(uid, actionId),
      });
      renderOrderQueueSection(unit);
      renderCasevacShuttleStatus(unit);
      layoutSheetPages(unit);
      renderChainListSection(unit);
      syncAssetQueueOnCard(unit);
      // Единая «Готовн.»: шкала «Готовность» в «5 шкал» показывает то же значение, что и полоса карточки.
      const readyVal = summary && summary.metrics ? summary.metrics.readinessPct : null;
      const ueReady = q("details")?.querySelector('[data-ue-scale="readiness"]');
      if (ueReady && Number.isFinite(Number(readyVal))) {
        const rv = Math.max(0, Math.min(100, Math.round(Number(readyVal))));
        const valEl = ueReady.querySelector(".mgrs-ue-val");
        if (valEl) valEl.textContent = String(rv);
        const fillEl = ueReady.querySelector(".mgrs-ue-fill");
        if (fillEl) {
          fillEl.style.width = rv + "%";
          fillEl.dataset.level = rv >= 65 ? "high" : rv >= 35 ? "mid" : "low";
        }
        ueReady.setAttribute("data-ue-readiness-unified", String(rv));
      }
    }
    if (enemyCard) applyEnemyIntelCard(unit, stEl);
    renderCardCombatStatus(unit, !enemyCard);
    syncCssMetrics();
  }

  /** Статус челночного CASEVAC в карточке отряда: очередь заявок, этап медмашины, доставлено. */
  function renderCasevacShuttleStatus(unit) {
    const host = q("details");
    if (!host || !unit) return;
    host.querySelector('[data-ux="casevacShuttle"]')?.remove();
    if (!checkControllable(unit)) return;
    const cv = state.casevac;
    if (!cv) return;
    const mine = (arr) => (Array.isArray(arr) ? arr : []).filter((r) => r && r.unitId === unit.id);
    const queued = mine(cv.queue).reduce((n, r) => n + (r.casualties?.length ?? 0), 0);
    const moving = mine(cv.inProgress).reduce((n, r) => n + (r.casualties?.length ?? 0), 0);
    const delivered = mine(cv.delivered).length;
    const veh = Array.isArray(cv.vehicles) ? cv.vehicles[0] : null;
    const stageRu = veh ? (MEDEVAC_STAGE_RU[veh.stage] || veh.stage ||…33989 tokens truncated…шено */ }
  }


  function battleTerrainOnlineAllowed() {
    const saved = state && state.battleTerrainOnline;
    const setupSaved = state && state.sandboxSetup && state.sandboxSetup.battleTerrainOnline;
    const enabled = saved !== undefined ? saved !== false : (setupSaved !== undefined ? setupSaved !== false : battleTerrainPreload.onlineEnabled !== false);
    const browserOffline = typeof navigator !== "undefined" && navigator.onLine === false;
    return { online: enabled && !browserOffline, enabled, browserOffline };
  }

  function syncNextTurnGate() {
    if (typeof document === "undefined") return;
    const pending = typeof isBattleTerrainPending === "function" && isBattleTerrainPending(state);
    for (const id of ["endBtn", "confirmEndTurn"]) {
      const btn = document.getElementById(id) || document.querySelector('[data-tt="' + id + '"]');
      if (!btn) continue;
      btn.disabled = pending;
      btn.setAttribute("aria-disabled", String(pending));
      if (pending) btn.setAttribute("title", "Ждём рельеф…");
      else if (id === "endBtn") btn.setAttribute("title", "Следующий ход");
    }
  }

  let battleTerrainRuntimeAreas = null;
  function rememberBattleTerrainRoads(loaded) {
    battleTerrainRuntimeAreas = battleTerrainAreasOf(loaded);
    const segs = battleTerrainRoadsOf(loaded);
    battleTerrainRuntimeRoads = segs && segs.length ? segs : null;
  }

  /** Повторная загрузка местности боя по сохранённым параметрам запроса (восстановление, повтор). */
  function refetchBattleTerrainForState(reason) {
    if (!state || !state.terrainRequest || typeof state.terrainRequest !== "object") return Promise.resolve(null);
    if (battleTerrainRestorePromise) return battleTerrainRestorePromise;
    resetBattleTerrainPreload();
    const token = battleTerrainPreload.token;
    const gate = battleTerrainOnlineAllowed();
    const offline = !gate.online;
    battleTerrainPreload.restore = true;
    battleTerrainPreload.offline = offline;
    battleTerrainPreload.phase = "loading";
    battleTerrainPreload.noteRu = !gate.enabled
      ? "Онлайн-загрузка выключена: используются локальные данные"
      : (gate.browserOffline ? TERRAIN_OFFLINE_NOTE_RU : "");
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    battleTerrainPreload.controller = controller;
    const request = state.terrainRequest;
    syncBattleTerrainStatus();
    syncNextTurnGate();
    let localFallbackOnly = false;
    const finish = (result, noteRu) => {
      if (token !== battleTerrainPreload.token) return null;
      const loaded = result && result.loaded ? result.loaded : null;
      let attached = null;
      if (loaded) {
        try {
          attached = attachBattleTerrain(state, loaded);
          if (attached && attached.code === "BATTLE_TERRAIN_MISMATCH") {
            // Сохранённый запрос остаётся, но бой должен продолжиться на заново загруженных данных.
            const savedReq = state.terrainRequest;
            attachBattleTerrain(state, null);
            attached = attachBattleTerrain(state, loaded);
            if (!attached || !attached.attached) state.terrainRequest = savedReq;
          }
        } catch (_) {
          attached = null;
        }
        if (attached && attached.attached) rememberBattleTerrainRoads(loaded);
      }
      const notes = [];
      if (!(attached && attached.attached) && localFallbackOnly && isBattleTerrainPending(state)) {
        // Локальная загрузка по сохранённым параметрам тоже невозможна: используется встроенный рельеф.
        attachBattleTerrain(state, null);
        rememberBattleTerrainRoads(null);
      }
      if (noteRu) notes.push(noteRu);
      if (result && result.warningRu) notes.push(result.warningRu);
      const fallback = !loaded || Boolean(result && result.fallbackLabelRu) || !(attached && attached.attached);
      if (fallback) notes.push(BATTLE_TERRAIN_FALLBACK_LABEL_RU || "Использованы локальные данные");
      battleTerrainPreload.phase = "done";
      battleTerrainPreload.loaded = loaded;
      battleTerrainPreload.controller = null;
      battleTerrainPreload.noteRu = [...new Set(notes)].join(" · ");
      battleTerrainPreload.restoreResult = result || null;
      battleTerrainRestorePromise = null;
      syncBattleTerrainStatus();
      syncBattleRoadsOverlay();
      syncNextTurnGate();
      renderAll();
      return { result, attached, reason };
    };
    const finishWithLocalData = async (noteRu) => {
      if (token !== battleTerrainPreload.token) return null;
      let local = null;
      try {
        local = await restoreBattleTerrain(request, { offline: true });
      } catch (_) {
        local = null;
      }
      if (token !== battleTerrainPreload.token) return null;
      localFallbackOnly = true;
      const labeled = local ? { ...local, fallbackLabelRu: BATTLE_TERRAIN_FALLBACK_LABEL_RU } : null;
      return finish(labeled, noteRu);
    };
    battleTerrainRestorePromise = Promise.resolve()
      .then(() => restoreBattleTerrain(request, {
        offline,
        signal: controller ? controller.signal : undefined,
        ...(typeof window !== "undefined" && typeof window.__BATTLE_TERRAIN_FETCH__ === "function" ? { fetchImpl: window.__BATTLE_TERRAIN_FETCH__ } : {}),
      }))
      .then((result) => {
        if (token !== battleTerrainPreload.token) return null;
        const noteRu = battleTerrainPreload.cancelled ? "Загрузка отменена" : "";
        if (!result || !result.loaded) return finishWithLocalData(noteRu || "Ошибка загрузки");
        const done = finish(result, noteRu);
        if (done && token === battleTerrainPreload.token && isBattleTerrainPending(state)) {
          return finishWithLocalData(noteRu || "Ошибка загрузки");
        }
        return done;
      })
      .catch(() => {
        if (token !== battleTerrainPreload.token) return null;
        return finishWithLocalData(battleTerrainPreload.cancelled ? "Загрузка отменена" : "Ошибка загрузки");
      });
    return battleTerrainRestorePromise;
  }

  function maybeRefetchBattleTerrain(reason) {
    if (state && state.terrainRequest && isBattleTerrainPending(state)) return refetchBattleTerrainForState(reason);
    return Promise.resolve(null);
  }


  // ------------------------------------------------------------------ Погода района боя
  const battleWeatherPreload = {
    phase: "idle", // idle | loading | done
    controller: null,
    loaded: null,
    cancelled: false,
    restore: false,
    noteRu: "",
    token: 0,
    request: null,
    promise: null,
    battleActive: false,
  };
  let battleWeatherRuntime = null; // загруженная погода текущей партии (только в памяти)
  let battleWeatherHudEl = null;

  function weatherFetchHook() {
    if (typeof window === "undefined") return {};
    if (typeof window.__BATTLE_WEATHER_FETCH__ === "function") return { fetchImpl: window.__BATTLE_WEATHER_FETCH__ };
    if (typeof window.__BATTLE_TERRAIN_FETCH__ === "function") return { fetchImpl: window.__BATTLE_TERRAIN_FETCH__ };
    return {};
  }

  function battleWeatherCentre(scenario) {
    const axis = scenario && scenario.location && Array.isArray(scenario.location.contactAxis) ? scenario.location.contactAxis : null;
    if (axis && axis.length >= 2) {
      // Середина оси соприкосновения по длине ломаной.
      const seg = [];
      let total = 0;
      for (let i = 1; i < axis.length; i++) {
        const a = axis[i - 1], b = axis[i];
        const d = Math.hypot((b.lat - a.lat) * 111000, (b.lon - a.lon) * 111000 * Math.cos(a.lat * Math.PI / 180));
        seg.push(d); total += d;
      }
      let half = total / 2;
      for (let i = 0; i < seg.length; i++) {
        if (half <= seg[i] || i === seg.length - 1) {
          const t = seg[i] > 0 ? Math.min(1, half / seg[i]) : 0;
          const a = axis[i], b = axis[i + 1];
          return { lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t };
        }
        half -= seg[i];
      }
    }
    const c = scenario && scenario.location && scenario.location.center;
    if (c && Number.isFinite(c.lat) && Number.isFinite(c.lon)) return { lat: c.lat, lon: c.lon };
    try {
      const req = getSandboxReliefRequest(scenario);
      if (req && req.bbox) return { lat: (req.bbox.latMin + req.bbox.latMax) / 2, lon: (req.bbox.lonMin + req.bbox.lonMax) / 2 };
    } catch (_) { /* нет района */ }
    return null;
  }

  function battleWeatherSetupOf(scenario) {
    return (scenario && (scenario.setup || scenario.sandboxSetup)) || contactAxisSetup || {};
  }

  function battleWeatherStartIso(scenario) {
    return battleStartIso(battleWeatherSetupOf(scenario));
  }

  // Загрузчик погоды не принимает источник напрямую: выбор по дате боя передаётся через опорный момент nowMs.
  function weatherSourceOption(setup, startIso) {
    if (!setup || typeof setup !== "object") return {};
    const ms = Date.parse(startIso);
    if (!Number.isFinite(ms)) return {};
    const source = battleWeatherSourceForSetup(setup);
    const day = 86400000;
    if (source === "archive") return { nowMs: ms + 8 * day };
    if (source === "forecast") return { nowMs: ms };
    return {};
  }

  function battleWeatherHours(scenario) {
    const setup = (scenario && (scenario.setup || scenario.sandboxSetup)) || contactAxisSetup || {};
    const maxTurns = Number(setup.victory && setup.victory.maxTurns) || Number(scenario && scenario.maxTurns) || 20;
    const dur = Number(scenario && scenario.turnDurationMin) || 10;
    return Math.max(1, Math.min(24 * 16, Math.ceil((maxTurns * dur) / 60) + 1));
  }

  function resetBattleWeatherPreload() {
    if (battleWeatherPreload.controller) {
      try { battleWeatherPreload.controller.abort(); } catch (_) { /* уже завершено */ }
    }
    battleWeatherPreload.token += 1;
    battleWeatherPreload.phase = "idle";
    battleWeatherPreload.controller = null;
    battleWeatherPreload.loaded = null;
    battleWeatherPreload.cancelled = false;
    battleWeatherPreload.restore = false;
    battleWeatherPreload.noteRu = "";
    battleWeatherPreload.promise = null;
  }

  function attachWeatherToBattle(loaded) {
    if (!loaded || !battleWeatherPreload.battleActive || !state || state.mode !== "poligon") return;
    try {
      attachBattleWeather(state, loaded);
      battleWeatherRuntime = loaded;
    } catch (_) { /* встроенная погода */ }
  }

  function startBattleWeatherPreload(scenario) {
    resetBattleWeatherPreload();
    battleWeatherPreload.battleActive = false;
    battleWeatherRuntime = null;
    const token = battleWeatherPreload.token;
    const browserOffline = typeof navigator !== "undefined" && navigator.onLine === false;
    const offline = browserOffline || battleTerrainPreload.onlineEnabled === false;
    const centre = battleWeatherCentre(scenario);
    battleWeatherPreload.phase = "loading";
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    battleWeatherPreload.controller = controller;
    const finish = (loaded, noteRu) => {
      if (token !== battleWeatherPreload.token) return;
      battleWeatherPreload.phase = "done";
      battleWeatherPreload.loaded = loaded || null;
      battleWeatherPreload.controller = null;
      battleWeatherPreload.noteRu = noteRu || "";
      battleWeatherPreload.promise = null;
      attachWeatherToBattle(loaded);
      syncBattleTerrainStatus();
      if (typeof renderAll === "function") renderAll();
    };
    if (!centre) {
      finish(null, "");
      return;
    }
    const request = { lat: centre.lat, lon: centre.lon, startIso: null, hours: battleWeatherHours(scenario) };
    battleWeatherPreload.request = request;
    let sourceOpts = {};
    battleWeatherPreload.promise = Promise.resolve()
      .then(() => {
        request.startIso = battleWeatherStartIso(scenario);
        sourceOpts = weatherSourceOption(battleWeatherSetupOf(scenario), request.startIso);
        return loadBattleWeather(request, { offline, signal: controller ? controller.signal : undefined, ...weatherFetchHook(), ...sourceOpts });
      })
      .then((loaded) => finish(loaded, ""))
      .catch(() => {
        if (battleWeatherPreload.cancelled && token === battleWeatherPreload.token) {
          return loadBattleWeather(request, { offline: true, ...sourceOpts }).then((loaded) => finish(loaded, "Загрузка погоды отменена"), () => finish(null, "Загрузка погоды отменена"));
        }
        return finish(null, "Ошибка загрузки погоды: используется встроенная погода");
      });
    syncBattleTerrainStatus();
  }

  function cancelBattleWeatherPreload() {
    if (battleWeatherPreload.phase !== "loading" || !battleWeatherPreload.controller) return;
    battleWeatherPreload.cancelled = true;
    try { battleWeatherPreload.controller.abort(); } catch (_) { /* уже завершено */ }
  }

  /** Повторная загрузка погоды по сохранённым параметрам (восстановление, повтор). */
  function refetchBattleWeatherForState(reason) {
    if (!state || !state.weatherRequest || typeof state.weatherRequest !== "object") return Promise.resolve(null);
    if (battleWeatherPreload.restore && battleWeatherPreload.promise) return battleWeatherPreload.promise;
    resetBattleWeatherPreload();
    const token = battleWeatherPreload.token;
    const gate = battleTerrainOnlineAllowed();
    const offline = !gate.online;
    battleWeatherPreload.restore = true;
    battleWeatherPreload.battleActive = true;
    battleWeatherPreload.phase = "loading";
    battleWeatherRuntime = null;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    battleWeatherPreload.controller = controller;
    const request = state.weatherRequest;
    syncBattleTerrainStatus();
    const finish = (result, noteRu) => {
      if (token !== battleWeatherPreload.token) return null;
      const loaded = result && result.loaded ? result.loaded : null;
      if (loaded) {
        try { attachBattleWeather(state, loaded); battleWeatherRuntime = loaded; } catch (_) { /* встроенная погода */ }
      }
      const notes = [];
      if (noteRu) notes.push(noteRu);
      if (result && result.warningRu) notes.push(result.warningRu);
      if (!loaded || loaded.fallback) notes.push("Погода: использованы встроенные данные");
      battleWeatherPreload.phase = "done";
      battleWeatherPreload.loaded = loaded;
      battleWeatherPreload.controller = null;
      battleWeatherPreload.noteRu = [...new Set(notes)].join(" · ");
      battleWeatherPreload.restoreResult = result || null;
      battleWeatherPreload.promise = null;
      syncBattleTerrainStatus();
      renderAll();
      return { result, reason };
    };
    battleWeatherPreload.promise = Promise.resolve()
      .then(() => restoreBattleWeather(request, { offline, signal: controller ? controller.signal : undefined, ...weatherFetchHook(), ...weatherSourceOption(state.sandboxSetup, request.startIso) }))
      .then((result) => finish(result, ""))
      .catch(() => {
        if (battleWeatherPreload.cancelled && token === battleWeatherPreload.token) {
          return restoreBattleWeather(request, { offline: true }).then((result) => finish(result, "Загрузка погоды отменена"), () => finish(null, "Загрузка погоды отменена"));
        }
        return finish(null, "Ошибка загрузки погоды");
      });
    return battleWeatherPreload.promise;
  }

  function maybeRefetchBattleWeather(reason) {
    if (state && state.weatherRequest && isBattleWeatherPending(state)) return refetchBattleWeatherForState(reason);
    return Promise.resolve(null);
  }

  const WEATHER_KIND_RU = Object.freeze({ clear: "Ясно", overcast: "Облачно", haze: "Дымка", fog: "Туман", rain: "Дождь", snow: "Снег", storm: "Ливень" });
  const WEATHER_GROUND_RU = Object.freeze({ dry: "сухо", wet: "влажно", mud: "грязь", frozen: "мёрзлый" });
  const WEATHER_BUILTIN_RU = Object.freeze({ clear: "Ясно", rain: "Дождь", snow: "Снег", fog: "Туман", overcast: "Облачно", storm: "Ливень", mud: "Дождь" });

  function windCompassRu(deg) {
    if (!Number.isFinite(deg)) return "";
    const names = ["С", "СВ", "В", "ЮВ", "Ю", "ЮЗ", "З", "СЗ"];
    return names[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
  }

  function fmtNumRu(v, digits = 0) {
    const f = 10 ** digits;
    return String(Math.round(v * f) / f).replace(".", ",");
  }

  function battleWeatherElapsedMin() {
    if (Number.isFinite(state.simTimeMin)) return state.simTimeMin;
    const dur = Number(state.turnDurationMin) > 0 ? Number(state.turnDurationMin) : 10;
    return Math.max(0, (Number(state.turn) || 1) - 1) * dur;
  }

  function battleWeatherLineRu() {
    const loaded = battleWeatherRuntime;
    const online = loaded && loaded.source === "online" && !loaded.fallback && Array.isArray(loaded.hours) && loaded.hours.length;
    if (online && !isBattleWeatherPending(state)) {
      const h = battleWeatherHour(loaded, battleWeatherElapsedMin());
      if (h) {
        const parts = [WEATHER_KIND_RU[h.kind] || "Погода"];
        if (Number.isFinite(h.temperatureC)) parts.push(fmtNumRu(h.temperatureC) + " °C");
        if (Number.isFinite(h.visibilityM)) parts.push("видимость " + (h.visibilityM >= 1000 ? fmtNumRu(h.visibilityM / 1000, 1) + " км" : fmtNumRu(h.visibilityM) + " м"));
        if (Number.isFinite(h.windSpeedMs)) parts.push("ветер " + (windCompassRu(h.windDirectionFromDeg) + " " + fmtNumRu(h.windSpeedMs) + " м/с").trim());
        if (h.ground && WEATHER_GROUND_RU[h.ground]) parts.push("грунт: " + WEATHER_GROUND_RU[h.ground]);
        return parts.join(" · ");
      }
    }
    const w = state.weather;
    const key = typeof w === "string" ? w : (w && (w.kind || w.type || w.preset)) || "clear";
    const pending = battleWeatherPreload.phase === "loading" || isBattleWeatherPending(state);
    return (WEATHER_BUILTIN_RU[key] || "Погода сценария") + " · встроенная погода" + (pending ? " (загрузка…)" : "");
  }

  // Погода и статус местности живут во вкладке ISTAR окна «Штаб», а не поверх карты.
  function istarWeatherHost() {
    if (typeof document === "undefined") return null;
    const pane = document.querySelector('[data-hq-page="istar"]') || document.querySelector('[data-mci-pane="istar"]');
    if (!pane) return null;
    let host = pane.querySelector('[data-ux="istarWeather"]');
    if (!host) {
      host = document.createElement("div");
      host.className = "istar-weather";
      host.setAttribute("data-ux", "istarWeather");
      pane.insertBefore(host, pane.firstChild);
    }
    // Хост мог быть создан во вложенной панели до построения «Штаба».
    // В начале вкладки ISTAR статус не смещается вниз запросами доразведки.
    if (pane.hasAttribute("data-hq-page") && host.parentElement !== pane) {
      pane.insertBefore(host, pane.firstChild);
    }
    return host;
  }

  function placeBattleWeatherInIstar() {
    const host = istarWeatherHost();
    if (!host) return;
    if (battleWeatherHudEl && battleWeatherHudEl.parentElement !== host) host.appendChild(battleWeatherHudEl);
    const status = battleTerrainStatusUi && battleTerrainStatusUi.root;
    if (status && status.parentElement !== host) {
      host.appendChild(status);
      status.classList.add("bt-status-in-istar");
    }
  }

  let battleTerrainLoadingBtn = null;
  function syncBattleTerrainLoadingIndicator() {
    if (typeof document === "undefined") return;
    const root = battleTerrainStatusUi && battleTerrainStatusUi.root;
    const loading = Boolean(root && !root.hidden && !root.querySelector('[data-bt="cancel"]').hidden);
    if (!battleTerrainLoadingBtn) {
      if (!loading) return;
      const meta = document.querySelector(".tt-topbar .tt-meta");
      if (!meta) return;
      battleTerrainLoadingBtn = document.createElement("button");
      battleTerrainLoadingBtn.type = "button";
      battleTerrainLoadingBtn.id = "ttBattleTerrainLoading";
      battleTerrainLoadingBtn.className = "bt-loading-indicator";
      battleTerrainLoadingBtn.title = "Загрузка местности и погоды: открыть ISTAR";
      battleTerrainLoadingBtn.setAttribute("aria-label", battleTerrainLoadingBtn.title);
      battleTerrainLoadingBtn.setAttribute("aria-controls", "ttBattleTerrainStatus");
      const ring = document.createElement("span");
      ring.className = "bt-loading-ring";
      ring.setAttribute("aria-hidden", "true");
      battleTerrainLoadingBtn.appendChild(ring);
      battleTerrainLoadingBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        document.dispatchEvent(new CustomEvent("tt-open-istar-status"));
      });
      meta.insertBefore(battleTerrainLoadingBtn, meta.firstChild);
    }
    if (battleTerrainLoadingBtn.hidden !== !loading) battleTerrainLoadingBtn.hidden = !loading;
  }


  // ---- ЗВРез и бронегруппы во вкладке «Резерв» окна «Штаб» ----
  const RESERVE_KIND_RU = { zvrez_company: "ЗВРез роты", zvrez_battalion: "ЗВРез батальона", armour_company: "Бронегруппа роты", armour_battalion: "Бронегруппа батальона" };
  let reserveCreateOpen = false;
  let reserveCreateKind = "zvrez_battalion";
  const reserveCreatePick = new Set();
  let reserveCreateWarnings = [];
  let reserveSelectedGroupId = null;

  function reserveSide() {
    return state.playerSide || "zsu";
  }

  function reserveGroupsOf() {
    try {
      const view = getLogisticsView(state, reserveSide(), { viewerSide: reserveSide() });
      const net = view && view.network;
      if (!net || net.hidden) return [];
      return Array.isArray(net.reserves) ? net.reserves : [];
    } catch (_) {
      return [];
    }
  }

  function unitLabelRu(u) {
    return (u && (u.shortName || u.name)) || (u && u.id) || "отряд";
  }

  function reserveMemberStatusRu(u) {
    if (!u) return "нет в составе";
    if (u.route) return "в движении";
    if (u.tacticalAction) return "выполняет приказ";
    return "в резерве";
  }

  function renderReserveGroups(host) {
    const side = reserveSide();
    const groups = reserveGroupsOf();
    const units = (state.units || []).filter((u) => u && u.side === side);
    const byId = new Map(units.map((u) => [u.id, u]));
    host.innerHTML = "";
    const title = document.createElement("div");
    title.className = "tp-section-title";
    title.textContent = "ЗВРез и бронегруппы";
    host.appendChild(title);

    const list = document.createElement("div");
    list.className = "rg-list";
    list.setAttribute("data-rg", "list");
    if (!groups.length) {
      const empty = document.createElement("div");
      empty.className = "tp-empty";
      empty.textContent = "Групп резерва нет";
      list.appendChild(empty);
    }
    for (const g of groups) {
      const card = document.createElement("div");
      card.className = "rg-card" + (reserveSelectedGroupId === g.id ? " is-selected" : "");
      card.setAttribute("data-rg-group", g.id);
      const head = document.createElement("button");
      head.type = "button";
      head.className = "rg-card-head";
      head.setAttribute("data-rg-select", g.id);
      const members = (g.memberIds || []).map((id) => byId.get(id)).filter(Boolean);
      const moving = members.some((u) => u.route);
      head.textContent = (RESERVE_KIND_RU[g.kind] || g.kind) + " · " + members.length + " подр. · " + (moving ? "в движении" : "в резерве");
      head.addEventListener("click", () => {
        reserveSelectedGroupId = g.id;
        const first = members[0];
        if (first) selectUnit(first.id);
        renderReserveGroups(host);
      });
      card.appendChild(head);
      const comp = document.createElement("ul");
      comp.className = "rg-members";
      comp.setAttribute("data-rg-composition", g.id);
      for (const id of g.memberIds || []) {
        const u = byId.get(id);
        const origin = (g.memberOrigins || []).find((o) => o.unitId === id);
        const li = document.createElement("li");
        const parent = origin && (origin.platoonId || origin.companyId || origin.parentNodeId);
        li.textContent = unitLabelRu(u) + (u && u.isDetachment ? " (отделение)" : "") + " · " + reserveMemberStatusRu(u) + (parent ? " · из " + parent : "");
        if (u) {
          li.setAttribute("data-rg-member", u.id);
          li.addEventListener("click", () => selectUnit(u.id));
        }
        comp.appendChild(li);
      }
      card.appendChild(comp);
      for (const w of g.warnings || []) {
        const wd = document.createElement("div");
        wd.className = "rg-warning";
        wd.textContent = w;
        card.appendChild(wd);
      }
      const disband = document.createElement("button");
      disband.type = "button";
      disband.className = "tt-btn rg-disband";
      disband.setAttribute("data-rg-disband", g.id);
      disband.textContent = "Расформировать";
      disband.addEventListener("click", () => {
        const res = releaseReserveGroup(state, side, g.id, { viewerSide: side });
        showFlash(res && res.ok ? "Группа расформирована, подразделения возвращены в свои подразделения" : ((res && res.reasonRu) || "Не удалось расформировать"));
        if (reserveSelectedGroupId === g.id) reserveSelectedGroupId = null;
        renderAll();
        renderReserveGroups(host);
      });
      card.appendChild(disband);
      list.appendChild(card);
    }
    host.appendChild(list);

    if (!reserveCreateOpen) {
      const open = document.createElement("button");
      open.type = "button";
      open.className = "tt-btn rg-create-open";
      open.setAttribute("data-rg", "create-open");
      open.textContent = "Создать ЗВРез";
      open.addEventListener("click", () => {
        reserveCreateOpen = true;
        reserveCreateWarnings = [];
        renderReserveGroups(host);
      });
      host.appendChild(open);
      return;
    }

    const form = document.createElement("div");
    form.className = "rg-create";
    form.setAttribute("data-rg", "create-form");
    const kindRow = document.createElement("div");
    kindRow.className = "rg-kinds";
    for (const k of Object.keys(RESERVE_KIND_RU)) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "tt-btn" + (reserveCreateKind === k ? " is-active" : "");
      b.setAttribute("data-rg-kind", k);
      b.setAttribute("aria-pressed", String(reserveCreateKind === k));
      b.textContent = RESERVE_KIND_RU[k];
      b.addEventListener("click", () => { reserveCreateKind = k; renderReserveGroups(host); });
      kindRow.appendChild(b);
    }
    form.appendChild(kindRow);

    const meta = state.deployment?.sides?.[side]?.echelonByUnit || {};
    const candidates = units.filter((u) => !u.reserveAssignment && (u.echelon === "squad" || u.isDetachment));
    const groupsByParent = new Map();
    for (const u of candidates) {
      const m = meta[u.id] || {};
      const key = (m.companyId || "—") + " / " + (m.platoonId || u.parentNodeId || "—");
      if (!groupsByParent.has(key)) groupsByParent.set(key, []);
      groupsByParent.get(key).push(u);
    }
    const pick = document.createElement("div");
    pick.className = "rg-pick";
    if (!candidates.length) pick.textContent = "Нет свободных отделений";
    for (const [key, arr] of groupsByParent) {
      const h = document.createElement("div");
      h.className = "rg-pick-group";
      h.textContent = key;
      pick.appendChild(h);
      for (const u of arr) {
        const lab = document.createElement("label");
        lab.className = "rg-pick-item";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = reserveCreatePick.has(u.id);
        cb.setAttribute("data-rg-pick", u.id);
        cb.addEventListener("change", () => {
          if (cb.checked) reserveCreatePick.add(u.id);
          else reserveCreatePick.delete(u.id);
        });
        lab.appendChild(cb);
        lab.appendChild(document.createTextNode(" " + unitLabelRu(u) + (u.isDetachment ? " (отделение)" : "") + (Number.isFinite(u.personnelCount) ? " · " + u.personnelCount + " чел." : "")));
        pick.appendChild(lab);
      }
    }
    form.appendChild(pick);
    for (const w of reserveCreateWarnings) {
      const wd = document.createElement("div");
      wd.className = "rg-warning";
      wd.setAttribute("data-rg", "warning");
      wd.textContent = w;
      form.appendChild(wd);
    }
    const actions = document.createElement("div");
    actions.className = "rg-actions";
    const submit = document.createElement("button");
    submit.type = "button";
    submit.className = "tt-btn";
    submit.setAttribute("data-rg", "create-submit");
    submit.textContent = "Создать ЗВРез";
    submit.addEventListener("click", () => {
      const res = createReserveGroup(state, side, { kind: reserveCreateKind, memberIds: [...reserveCreatePick] }, { viewerSide: side });
      if (!res || !res.ok) {
        reserveCreateWarnings = [(res && res.reasonRu) || "Группа не создана"];
        renderReserveGroups(host);
        return;
      }
      reserveCreateWarnings = Array.isArray(res.warnings) ? res.warnings : [];
      reserveCreatePick.clear();
      if (!reserveCreateWarnings.length) reserveCreateOpen = false;
      showFlash(reserveCreateWarnings[0] || "Группа создана");
      renderAll();
      renderReserveGroups(host);
    });
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "tt-btn";
    cancel.setAttribute("data-rg", "create-cancel");
    cancel.textContent = "Отмена";
    cancel.addEventListener("click", () => {
      reserveCreateOpen = false;
      reserveCreateWarnings = [];
      reserveCreatePick.clear();
      renderReserveGroups(host);
    });
    actions.append(submit, cancel);
    form.appendChild(actions);
    host.appendChild(form);
  }

  let supplyRouteTip = null;
  function supplyRoutesOn() {
    return Boolean(mapLayer.getLayerFlags && mapLayer.getLayerFlags().supplyRoutes);
  }
  function setSupplyRoutesOn(on) {
    mapLayer.setLayerFlags({ supplyRoutes: Boolean(on) });
    syncSupplyRoutesOverlay();
    logisticsTab?.render();
  }
  function syncSupplyRoutesOverlay() {
    if (typeof mapLayer.setSupplyRoutesOverlay !== "function") return;
    const side = state.playerSide || "zsu";
    let d = null;
    try { d = getLogisticsDashboard(state, side); } catch (_) { d = null; }
    let legend = document.getElementById("ttSupplyRoutesLegend");
    if (!legend) {
      legend = document.createElement("div");
      legend.id = "ttSupplyRoutesLegend";
      legend.className = "lg-map-legend";
      legend.hidden = true;
      (document.getElementById("ttHudRoot") || document.body).appendChild(legend);
    }
    if (!d || !d.ok) {
      mapLayer.setSupplyRoutesOverlay(null);
      legend.hidden = true;
      return;
    }
    const nodes = [];
    const net = d.stocks.network || {};
    const signOf = { depot: "combat_supply_point", transport: "automobile_platoon", repair: "repair_recovery_unit" };
    for (const k of ["depot", "transport", "repair"]) for (const e of net[k] || []) if (e.position) nodes.push({ position: e.position, svg: nakazSignSvg(signOf[k], side, 30), kind: k });
    const convoys = (d.routes.convoys || [])
      .filter((c) => c.source !== "logistics_network" || c.detached === true || c.kind === "battalion_truck" || c.kind === "battalion_medical")
      .map((c) => ({
        ...c,
        svg: nakazSignSvg(c.source === "casevac_shuttle" || c.kind === "battalion_medical" ? "sanitary_apc" : "automobile", side, 24),
      }));
    mapLayer.setSupplyRoutesOverlay({ legs: d.routes.legs || [], activeLegs: d.routes.activeTransportLegs || [], nodes, convoys });
    legend.hidden = !supplyRoutesOn();
    legend.innerHTML = "<b>Маршруты снабжения</b><br>сплошная — открыто<br>жёлтый пунктир — под угрозой<br>красный пунктир — сорвано<br>бледный пунктир — возможная связь<br>касание плеча — причина";
  }
  function showSupplyRouteReason(hit, screenPos) {
    if (!supplyRouteTip) {
      supplyRouteTip = document.createElement("div");
      supplyRouteTip.className = "lg-route-tip";
      supplyRouteTip.hidden = true;
      document.body.appendChild(supplyRouteTip);
    }
    if (!hit) { supplyRouteTip.hidden = true; return false; }
    const st = hit.blocked ? "Сорвано" : hit.threatened ? "Под угрозой" : "Открыто";
    supplyRouteTip.textContent = st + (hit.reasonRu ? ": " + hit.reasonRu : "");
    supplyRouteTip.hidden = false;
    const x = screenPos && Number.isFinite(screenPos.x) ? screenPos.x : 20;
    const y = screenPos && Number.isFinite(screenPos.y) ? screenPos.y : 80;
    supplyRouteTip.style.left = Math.max(8, Math.min(window.innerWidth - 248, x + 8)) + "px";
    supplyRouteTip.style.top = Math.max(8, y - 36) + "px";
    clearTimeout(supplyRouteTip._t);
    supplyRouteTip._t = setTimeout(() => { supplyRouteTip.hidden = true; }, 4000);
    return true;
  }
  logisticsTab = createLogisticsTab({
    getState: () => state,
    isLayerOn: () => supplyRoutesOn(),
    setLayerOn: (on) => setSupplyRoutesOn(on),
    closeHq: () => tacticalPanels?.closeModal?.(),
  });
  document.addEventListener("click", (ev) => {
    const tile = ev.target && ev.target.closest ? ev.target.closest('[data-layer-key="supplyRoutes"], [data-lg-layer-toggle]') : null;
    if (tile) setTimeout(() => syncSupplyRoutesOverlay(), 0);
    const b = ev.target && ev.target.closest ? ev.target.closest('[data-hq-tab="logistics"]') : null;
    if (b) setTimeout(() => logisticsTab.onTabSelected(), 0);
  });

  function syncBattleWeatherHud() {
    if (typeof document === "undefined") return;
    const statusShown = Boolean(battleTerrainStatusUi && battleTerrainStatusUi.root && !battleTerrainStatusUi.root.hidden);
    const show = state && state.mode === "poligon" && !deploymentPhase && !contactAxisActive && !statusShown && Boolean(state.weatherRequest || battleWeatherRuntime);
    if (!battleWeatherHudEl) {
      if (!show) return;
      battleWeatherHudEl = document.createElement("div");
      battleWeatherHudEl.className = "bw-hud bw-istar-row";
      battleWeatherHudEl.id = "ttBattleWeatherHud";
      battleWeatherHudEl.setAttribute("data-tt", "battleWeather");
      battleWeatherHudEl.setAttribute("role", "button");
      battleWeatherHudEl.setAttribute("tabindex", "0");
      battleWeatherHudEl.setAttribute("aria-expanded", "false");
      battleWeatherHudEl.title = "Погода: подробности";
      const toggleWeatherDetails = () => {
        const open = battleWeatherHudEl.getAttribute("aria-expanded") !== "true";
        battleWeatherHudEl.setAttribute("aria-expanded", String(open));
        battleWeatherHudEl.classList.toggle("is-open", open);
      };
      battleWeatherHudEl.addEventListener("click", toggleWeatherDetails);
      battleWeatherHudEl.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); toggleWeatherDetails(); }
      });
      document.body.appendChild(battleWeatherHudEl);
    }
    placeBattleWeatherInIstar();
    battleWeatherHudEl.hidden = !show;
    if (show) {
      const text = battleWeatherLineRu();
      const line = battleWeatherHudEl.querySelector(".bw-istar-text");
      if (!line) {
        battleWeatherHudEl.textContent = "";
        const icon = document.createElement("span");
        icon.className = "bw-istar-icon";
        icon.setAttribute("aria-hidden", "true");
        icon.textContent = "☁";
        const t = document.createElement("span");
        t.className = "bw-istar-text";
        battleWeatherHudEl.append(icon, t);
      }
      const t = battleWeatherHudEl.querySelector(".bw-istar-text");
      if (t.textContent !== text) t.textContent = text;
      const short = text.split(" · ").slice(0, 2).join(" · ");
      if (t.getAttribute("data-short") !== short) t.setAttribute("data-short", short);
    }
  }

  function closePoligonDeployment() {
    deploymentPhase = null;
    if (battleTerrainPreload.phase === "loading") resetBattleTerrainPreload();
    if (!battleWeatherPreload.battleActive && battleWeatherPreload.phase === "loading") resetBattleWeatherPreload();
    if (battleTerrainStatusUi) battleTerrainStatusUi.hide();
    syncBattleTerrainLoadingIndicator();
    if (typeof document !== "undefined" && document.body) {
      document.body.classList.remove("deployment-active");
    }
    if (typeof mapLayer.setDeploymentOverlay === "function") mapLayer.setDeploymentOverlay(null);
    if (typeof mapLayer.setDeploymentDragHandler === "function") mapLayer.setDeploymentDragHandler(null);
    if (deploymentUi && typeof deploymentUi.close === "function") deploymentUi.close();
  }

  function syncDeploymentUnitsToState(view) {
    if (!deploymentPhase || !view) return;
    const profiles = deploymentPhase.scenario.sideProfiles || null;
    const ownRaw = (deploymentPhase.scenario.units || []).filter((u) => u && u.side === deploymentSide);
    const byId = new Map(ownRaw.map((u) => [u.id, u]));
    // В state.units во время развёртывания попадают только свои отряды стороны игрока — никаких сведений о противнике.
    state.units = view.units.map((vu) => {
      const src = byId.get(vu.id) || {};
      return {
        ...src,
        id: vu.id,
        name: vu.name,
        shortName: vu.shortName,
        side: deploymentSide,
        position: { lat: vu.position.lat, lon: vu.position.lon },
        mgrs: vu.mgrs,
        color: unitSideColor(src, { mode: "poligon", sideProfiles: profiles }, FRIENDLY_COLOR, HOSTILE_COLOR),
        route: null,
        order: null,
      };
    });
    if (!state.units.some((u) => u.id === state.selectedUnitId)) {
      state.selectedUnitId = state.units[0]?.id || null;
    }
    state.lastFriendlyUnitId = state.selectedUnitId;
  }

  function refreshDeploymentOverlay(view, drag = null) {
    if (typeof mapLayer.setDeploymentOverlay !== "function") return;
    mapLayer.setDeploymentOverlay(view ? {
      side: view.side,
      zone: view.zone,
      units: view.units,
      drag,
    } : null);
  }

  function poligonVisibleMapPadding(axisStep = false) {
    const wide = typeof window !== "undefined" && window.innerWidth >= 900;
    const pad = wide
      ? { top: 82, bottom: 32, left: 384, right: 32 }
      : { top: 76, bottom: axisStep ? 120 : Math.round((typeof window !== "undefined" ? window.innerHeight : 844) * 0.48), left: 24, right: 24 };
    if (typeof document !== "undefined") {
      const visible = (id) => {
        const node = document.getElementById(id);
        if (!node || node.hidden) return null;
        const r = node.getBoundingClientRect();
        return r.width > 0 && r.height > 0 ? r : null;
      };
      const canvasRect = canvas.getBoundingClientRect();
      const ids = axisStep ? ["ttContactAxisPanel", "ttContactAxisBar"] : ["ttDeploymentPanel", "ttDeploymentBar"];
      for (const id of ids) {
        const r = visible(id);
        if (!r) continue;
        if (wide) {
          if (r.left - canvasRect.left < canvasRect.width / 2) {
            pad.left = Math.max(pad.left, Math.ceil(r.right - canvasRect.left) + 12);
          }
        } else {
          pad.bottom = Math.max(12, Math.ceil(canvasRect.bottom - r.top) + 12);
        }
      }
      const toast = document.getElementById("flash");
      if (toast && toast.textContent && getComputedStyle(toast).display !== "none" && getComputedStyle(toast).visibility !== "hidden") {
        const r = toast.getBoundingClientRect();
        if (r.height > 0) pad.top = Math.max(pad.top, Math.ceil(r.bottom - canvasRect.top) + 12);
      }
    }
    pad.minZoom = 7;
    return pad;
  }

  function fitDeploymentZoneOnMap(zone) {
    if (!zone || !Array.isArray(zone.corners) || typeof mapLayer.fitBounds !== "function") return;
    const extra = [];
    const obj = poligonObjectiveOverlayFor(deploymentPhase && deploymentPhase.scenario, deploymentSide);
    if (obj && obj.ao && Array.isArray(obj.ao.polygon)) extra.push(...obj.ao.polygon);
    if (obj && Array.isArray(obj.strongpoints)) {
      for (const sp of obj.strongpoints) if (Array.isArray(sp.polygon)) extra.push(...sp.polygon);
    }
    zone = { ...zone, corners: zone.corners.concat(extra) };
    const pad = poligonVisibleMapPadding(false);
    mapLayer.fitBounds(zone.corners, pad);
  }

  function ensureDeploymentUi() {
    if (deploymentUi) return deploymentUi;
    deploymentUi = createDeploymentUI({
      doc: document,
      mount: document.body,
      sideLabel: (side) => sideLabelRu(state, side),
      onTemplateChange: (level, templateId) => {
        if (!deploymentPhase) return;
        deploymentPhase = setDeploymentTemplate(deploymentPhase, deploymentSide, level, templateId);
        const view = getDeploymentView(deploymentPhase, deploymentSide);
        syncDeploymentUnitsToState(view);
        refreshDeploymentOverlay(view, null);
        refreshDeploymentStrongpoints();
        deploymentUi.update(view, null);
        renderAll();
      },
      onStartBattle: () => {
        commitPoligonDeployment();
      },
      onCollapseChange: () => {
        if (!deploymentPhase) return;
        const view = getDeploymentView(deploymentPhase, deploymentSide);
        if (deploymentUi && deploymentUi.isCollapsed()) {
          if (typeof mapLayer.fitBounds === "function" && view?.zone?.corners) {
            fitDeploymentZoneOnMap(view.zone);
          }
        }
      },
    });
    return deploymentUi;
  }

  function commitPoligonDeployment() {
    if (!deploymentPhase) return null;
    if (battleTerrainPreload.phase === "loading") return null;
    const terrainLoaded = battleTerrainPreload.loaded;
    const { scenario: committed } = commitDeployment(deploymentPhase);
    closePoligonDeployment();
    return commitPoligonBattleState(committed, terrainLoaded);
  }

  function openPoligonDeployment(built) {
    closePoligonDeployment();
    deploymentPhase = createDeploymentPhase(built);
    deploymentSide = built.playerSide || built.setup?.playerSide || (built.controllers && Object.keys(built.controllers).find((side) => built.controllers[side] === "human")) || "zsu";
    const view = getDeploymentView(deploymentPhase, deploymentSide);

    for (const k of Object.keys(state)) {
      if (k === "rng") continue;
      delete state[k];
    }
    state.mode = "poligon";
    state.scenarioName = "Полигон";
    state.deploymentActive = true;
    state.turn = 0;
    state.playerSide = deploymentSide;
    state.activeSide = deploymentSide;
    state.sideProfiles = built.sideProfiles || null;
    state.phaseLabel = "Развёртывание: " + sideLabelRu(state, deploymentSide);
    state.fowEnabled = true;
    state.fusedContacts = [];
    state.sensorEvents = [];
    state.intelView = null;
    state.intelVisibleEnemyIds = [];
    state.pendingAction = null;
    state.sheetExpanded = false;
    state.log = [{ time: built.clock || "11:00", kind: "система", text: "Фаза развёртывания: выберите шаблоны и расставьте подразделения в своей зоне." }];
    syncDeploymentUnitsToState(view);

    setPrompt(null);
    closePreTurnSummary();
    if (radial.isOpen()) radial.close();
    hideStackPicker();
    hideMapInfo();
    setDrawer(null);
    try { closeAar(); } catch (_) { /* окно разбора необязательно */ }
    mapLayer.setLosRay(null);
    clearTurnSummary();
    invalidateCombatStatusCache();

    if (typeof document !== "undefined" && document.body) {
      document.body.classList.add("deployment-active");
    }

    const ui = ensureDeploymentUi();
    ui.open(view, null);
    refreshDeploymentOverlay(view, null);

    if (typeof mapLayer.setDeploymentDragHandler === "function") {
      mapLayer.setDeploymentDragHandler({
        canDragUnit: (u) => Boolean(deploymentPhase && u && u.side === deploymentSide && !u.isCompanyAggregate),
        onDragMove: (u, worldPos) => {
          if (!deploymentPhase || !u || !worldPos) return;
          const chk = validateDeploymentMove(deploymentPhase, deploymentSide, u.id, worldPos);
          const curView = ui.getView() || getDeploymentView(deploymentPhase, deploymentSide);
          refreshDeploymentOverlay(curView, {
            unitId: u.id,
            fromPos: u.position,
            toPos: worldPos,
            valid: chk.ok,
            hasWarnings: Array.isArray(chk.warnings) && chk.warnings.length > 0,
          });
          ui.update(curView, {
            dragWarnings: chk.warnings || [],
            dragError: chk.ok ? null : (chk.reasonRu || "Позиция вне зоны развёртывания стороны."),
          });
        },
        onDragEnd: (u, worldPos) => {
          if (!deploymentPhase || !u || !worldPos) return;
          const res = moveDeploymentUnit(deploymentPhase, deploymentSide, u.id, worldPos);
          if (res.ok) {
            deploymentPhase = res.phase;
            const nextView = getDeploymentView(deploymentPhase, deploymentSide);
            syncDeploymentUnitsToState(nextView);
            refreshDeploymentOverlay(nextView, null);
            refreshDeploymentStrongpoints();
            const warns = Array.isArray(res.check?.warnings) ? res.check.warnings : [];
            ui.update(nextView, { dragWarnings: warns, dragError: null });
            if (warns.length) showFlash("Предупреждение: " + warns[0]);
          } else {
            const curView = ui.getView() || getDeploymentView(deploymentPhase, deploymentSide);
            refreshDeploymentOverlay(curView, null);
            const err = res.reasonRu || "Позиция вне зоны развёртывания стороны.";
            ui.update(curView, { dragWarnings: [], dragError: err });
            showFlash(err);
          }
          renderAll();
        },
        onDragCancel: () => {
          if (!deploymentPhase) return;
          const curView = ui.getView() || getDeploymentView(deploymentPhase, deploymentSide);
          refreshDeploymentOverlay(curView, null);
          renderAll();
        },
      });
    }

    showFlash("Развёртывание: расставьте подразделения и нажмите «Начать бой»");
    fitDeploymentZoneOnMap(view.zone);
    renderAll();
    return state;
  }


  let contactAxisUi = null;
  let contactAxisActive = false;
  let contactAxisSetup = null;
  let contactAxisPoints = [];
  let contactAxisSides = { zsu: "left", rf: "right" };
  let contactAxisBuilt = null;
  let contactAxisLimitMessage = null;

  function contactAxisModel() {
    const pts = contactAxisPoints.map((p) => ({ lat: p.lat, lon: p.lon }));
    let check = null;
    if (pts.length >= 2) {
      check = validateContactAxis(pts, {
        axisSides: contactAxisSides,
        coverageBounds: DEFAULT_TERRAIN_COVERAGE_BOUNDS,
      });
    } else if (pts.length === 1) {
      check = { ok: false, errors: [], warnings: [], lengthM: 0, zones: { zsu: null, rf: null }, points: pts };
    } else {
      check = { ok: false, errors: [], warnings: [], lengthM: 0, zones: { zsu: null, rf: null }, points: [] };
    }
    const zsuSide = contactAxisSides.zsu === "right" ? "справа" : "слева";
    const rfSide = contactAxisSides.rf === "right" ? "справа" : "слева";
    const errors = (check.errors || []).filter((e) => pts.length >= 2 || e.code !== "axis_too_few_points");
    const confirmDisabled = pts.length < 2 || !check.ok || errors.length > 0;
    return {
      lengthM: check.lengthM || 0,
      sidesText: poligonAxisSideName("zsu") + " " + zsuSide + " по ходу оси, " + poligonAxisSideName("rf") + " " + rfSide + ".",
      errors,
      warnings: check.warnings || [],
      limitMessage: contactAxisLimitMessage,
      confirmDisabled,
      points: check.points && check.points.length ? check.points : pts,
      zones: check.zones || { zsu: null, rf: null },
      check,
    };
  }


  function poligonAxisSideName(side) {
    const profiles = (contactAxisBuilt && contactAxisBuilt.sideProfiles) || STRUCTURES_DATA.sideProfiles || {};
    const label = profiles[side] && profiles[side].labelRu;
    return typeof label === "string" && label ? label : "ЗСУ";
  }

  function poligonTaskType(scenario, side) {
    return scenario?.sideTasks?.[side]?.type || scenario?.setup?.sides?.[side]?.task?.type || null;
  }

  function poligonObjectiveOverlayFor(scenario, side) {
    if (!scenario || !side) return null;
    const type = poligonTaskType(scenario, side);
    const enemy = side === "zsu" ? "rf" : "zsu";
    const enemyType = poligonTaskType(scenario, enemy);
    if (type === "attack" && enemyType === "defense") {
      const list = getAttackerObjectives(scenario, side);
      const ao = Array.isArray(list) ? list[0] : null;
      if (!ao || !Array.isArray(ao.polygon)) return null;
      return { ao: { labelRu: ao.labelRu, polygon: ao.polygon, centre: ao.centre, radiusM: ao.radiusM }, strongpoints: [] };
    }
    if (type === "defense") {
      const raw = scenario.sideTasks?.[side]?.strongpoints;
      const strongpoints = Array.isArray(raw) ? raw.filter((sp) => sp && Array.isArray(sp.polygon) && sp.polygon.length >= 3).map((sp) => ({
        nameRu: sp.nameRu || "",
        polygon: sp.polygon,
        centre: sp.centre || null,
      })) : [];
      return { ao: null, strongpoints };
    }
    return null;
  }

  // Опорные пункты (ВОП/РОП) пересчитываются по текущим позициям после любой смены шаблона
  // или ручного перемещения: движок пересчитывает их только при завершении развёртывания.
  function refreshDeploymentStrongpoints() {
    if (!deploymentPhase || !deploymentPhase.scenario) return;
    try {
      assignStrongpointObjectives(deploymentPhase.scenario);
    } catch (_) { /* сценарий без задач сторон — контуры не пересчитываются */ }
    syncPoligonObjectiveOverlay();
  }

  function syncPoligonObjectiveOverlay() {
    if (typeof mapLayer.setPoligonObjectiveOverlay !== "function") return;
    let base = null;
    if (deploymentPhase) {
      if (!contactAxisActive) base = poligonObjectiveOverlayFor(deploymentPhase.scenario, deploymentSide);
    } else if (!contactAxisActive && state.mode === "poligon" && !state.deploymentActive) {
      base = poligonObjectiveOverlayFor(state, state.playerSide || "zsu");
    }
    const playerSide = state.playerSide || "zsu";
    const capturedMaps = (Array.isArray(state.units) ? state.units : [])
      .filter((unit) => unit && unit.side === playerSide && Array.isArray(unit.capturedMaps))
      .flatMap((unit) => unit.capturedMaps)
      .filter((map) => map && Array.isArray(map.zones))
      .flatMap((map) => map.zones.map((zone) => ({ ...zone, capturedIntel: true, nameRu: zone.labelRu || zone.nameRu })))
      .slice(-12);
    const capturedMarkers = (Array.isArray(state.units) ? state.units : [])
      .filter((unit) => unit && unit.side === playerSide && Array.isArray(unit.capturedMaps))
      .flatMap((unit) => unit.capturedMaps)
      .flatMap((map) => Array.isArray(map?.markers) ? map.markers : [])
      .slice(-24);
    if (!base && !capturedMaps.length && !capturedMarkers.length) {
      mapLayer.setPoligonObjectiveOverlay(null);
      return;
    }
    mapLayer.setPoligonObjectiveOverlay({
      ...(base || {}),
      strongpoints: [...(Array.isArray(base?.strongpoints) ? base.strongpoints : []), ...capturedMaps],
      markers: capturedMarkers,
    });
  }


  function fitContactAxisZones(zones) {
    if (!zones || typeof mapLayer.fitBounds !== "function") return;
    const pts = [];
    for (const side of ["zsu", "rf"]) {
      const z = zones[side];
      const poly = z && (z.polygon || z.corners);
      if (Array.isArray(poly)) pts.push(...poly);
    }
    if (pts.length < 2) return;
    pts.push(...contactAxisPoints);
    mapLayer.fitBounds(pts, poligonVisibleMapPadding(true));
  }

  function refreshContactAxis() {
    const model = contactAxisModel();
    if (contactAxisUi) contactAxisUi.update(model);
    if (typeof mapLayer.setContactAxisOverlay === "function") {
      mapLayer.setContactAxisOverlay(contactAxisActive ? { points: contactAxisPoints, zones: model.zones, sideProfiles: (contactAxisBuilt && contactAxisBuilt.sideProfiles) || STRUCTURES_DATA.sideProfiles } : null);
    }
    if (contactAxisActive && contactAxisUi && contactAxisUi.isCollapsed()) fitContactAxisZones(model.zones);
    renderAll();
    return model;
  }

  function closeContactAxisStep() {
    contactAxisActive = false;
    contactAxisSetup = null;
    contactAxisPoints = [];
    contactAxisBuilt = null;
    if (typeof document !== "undefined" && document.body) document.body.classList.remove("contact-axis-active");
    if (typeof mapLayer.setContactAxisOverlay === "function") mapLayer.setContactAxisOverlay(null);
    if (contactAxisUi) contactAxisUi.close();
  }

  function ensureContactAxisUi() {
    if (contactAxisUi) return contactAxisUi;
    contactAxisUi = createContactAxisUI({
      doc: document,
      onUndo: () => {
        if (!contactAxisActive) return;
        contactAxisPoints.pop();
        contactAxisLimitMessage = null;
        refreshContactAxis();
      },
      onClear: () => {
        if (!contactAxisActive) return;
        contactAxisPoints = [];
        contactAxisLimitMessage = null;
        refreshContactAxis();
      },
      onSwapSides: () => {
        if (!contactAxisActive) return;
        contactAxisSides = contactAxisSides.zsu === "left"
          ? { zsu: "right", rf: "left" }
          : { zsu: "left", rf: "right" };
        refreshContactAxis();
      },
      onConfirm: () => confirmContactAxis(false),
      onDefault: () => confirmContactAxis(true),
      onCollapseChange: () => { if (contactAxisActive) fitContactAxisZones(contactAxisModel().zones); },
    });
    return contactAxisUi;
  }

  function confirmContactAxis(useDefault) {
    if (!contactAxisActive || !contactAxisSetup) return null;
    const setup = { ...contactAxisSetup };
    if (!useDefault) {
      const model = contactAxisModel();
      if (model.confirmDisabled) return null;
      setup.contactAxis = contactAxisPoints.map((p) => ({ lat: p.lat, lon: p.lon }));
      setup.axisSides = { zsu: contactAxisSides.zsu, rf: contactAxisSides.rf };
    } else {
      delete setup.contactAxis;
      delete setup.axisSides;
    }
    closeContactAxisStep();
    const built = buildSandboxScenarioWithPersonnel(setup);
    if (!built || !Array.isArray(built.units)) return null;
    const opened = openPoligonDeployment(built);
    battleTerrainPreload.onlineEnabled = !(contactAxisUi && typeof contactAxisUi.isOnlineTerrainEnabled === "function") || contactAxisUi.isOnlineTerrainEnabled();
    startBattleTerrainPreload(built);
    startBattleWeatherPreload(built);
    return opened;
  }

  function openContactAxisStep(setup, built) {
    closeContactAxisStep();
    closePoligonDeployment();
    contactAxisActive = true;
    contactAxisSetup = setup && typeof setup === "object" ? { ...setup } : {};
    contactAxisBuilt = built || null;
    contactAxisPoints = [];
    const sides = contactAxisSetup.axisSides;
    if (sides && (sides.zsu === "left" || sides.zsu === "right")) {
      contactAxisSides = { zsu: sides.zsu, rf: sides.zsu === "left" ? "right" : "left" };
    } else {
      contactAxisSides = { zsu: "left", rf: "right" };
    }

    const playerSide = built?.playerSide || contactAxisSetup.playerSide || built?.setup?.playerSide || "zsu";
    for (const k of Object.keys(state)) {
      if (k === "rng") continue;
      delete state[k];
    }
    state.mode = "poligon";
    state.scenarioName = "Полигон";
    state.contactAxisActive = true;
    state.turn = 0;
    state.playerSide = playerSide;
    state.activeSide = playerSide;
    state.units = [];
    state.selectedUnitId = null;
    state.fowEnabled = true;
    state.fusedContacts = [];
    state.sensorEvents = [];
    state.intelView = null;
    state.intelVisibleEnemyIds = [];
    state.pendingAction = null;
    state.sheetExpanded = false;
    state.phaseLabel = "Выбор поля боя";
    state.log = [{ time: built?.clock || "11:00", kind: "система", text: "Выбор поля боя: нарисуйте ось соприкосновения или оставьте ось по умолчанию." }];

    setPrompt(null);
    closePreTurnSummary();
    if (radial.isOpen()) radial.close();
    hideStackPicker();
    hideMapInfo();
    setDrawer(null);
    try { closeAar(); } catch (_) { /* окно разбора необязательно */ }
    mapLayer.setLosRay(null);
    clearTurnSummary();
    invalidateCombatStatusCache();
    if (typeof document !== "undefined" && document.body) document.body.classList.add("contact-axis-active");

    const ui = ensureContactAxisUi();
    const model = contactAxisModel();
    ui.open(model);
    if (typeof mapLayer.setContactAxisOverlay === "function") {
      mapLayer.setContactAxisOverlay({ points: [], zones: { zsu: null, rf: null }, sideProfiles: (built && built.sideProfiles) || STRUCTURES_DATA.sideProfiles });
    }
    const loc = built?.location?.center;
    if (loc && typeof mapLayer.centerOn === "function") mapLayer.centerOn(loc.lat, loc.lon);
    renderAll();
    showFlash("Выбор поля боя: коснитесь карты, чтобы поставить точки оси");
    return state;
  }

  function loadPoligonScenario(scenario, setup, opts = {}) {
    let built = scenario;
    if (setup && typeof setup === "object") {
      built = buildSandboxScenarioWithPersonnel(setup);
    } else if (scenario && scenario.setup && (!Array.isArray(scenario.units) || !scenario.units.length)) {
      built = buildSandboxScenarioWithPersonnel(scenario.setup);
    }
    if (!built || !Array.isArray(built.units)) return null;
    if (opts && opts.skipDeployment === true) {
      closeContactAxisStep();
      closePoligonDeployment();
      return commitPoligonBattleState(built);
    }
    if (built.setup) {
      if (!(opts && opts.skipAxis === true)) {
        return openContactAxisStep(built.setup, built);
      }
      return openPoligonDeployment(built);
    }
    return commitPoligonBattleState(built);
  }

  function commitPoligonBattleState(built, battleTerrain = null) {
    const next = buildPoligonLiveState(built);
    for (const k of Object.keys(state)) {
      if (k === "rng") continue;
      delete state[k];
    }
    Object.assign(state, next);
    if (!state.rng || typeof state.rng.getState !== "function") state.rng = createRng(state.seed ?? 20220224);
    if (battleTerrain) {
      try { attachBattleTerrain(state, battleTerrain); rememberBattleTerrainRoads(battleTerrain); } catch (_) { /* запасной вариант: встроенный рельеф */ }
    }
    state.battleTerrainOnline = battleTerrainPreload.onlineEnabled !== false;
    if (state.sandboxSetup && typeof state.sandboxSetup === "object") {
      state.sandboxSetup.battleTerrainOnline = state.battleTerrainOnline;
    }
    battleTerrainPreload.phase = "idle";
    battleWeatherPreload.battleActive = true;
    if (battleWeatherPreload.phase === "done" && battleWeatherPreload.loaded) {
      try { attachBattleWeather(state, battleWeatherPreload.loaded); battleWeatherRuntime = battleWeatherPreload.loaded; } catch (_) { /* встроенная погода */ }
      battleWeatherPreload.phase = "idle";
    }
    state.deploymentActive = false;
    state.pendingAction = null;
    setPrompt(null);
    closePreTurnSummary();
    if (radial.isOpen()) radial.close();
    hideStackPicker();
    hideMapInfo();
    setDrawer(null);
    try { closeAar(); } catch (_) { /* окно разбора необязательно */ }

    const snap0 = snapshotPayload();
    historyStore = createHistoryStore(snap0, { seed: state.seed ?? 20220224, summary: "Старт «Полигона»" });
    autosaveEpoch += 1; autosaveRestorePending = false; // новая партия: незавершённое восстановление автосохранения отменяется
    persistHistory();

    refreshIntelAndSensors();
    syncActiveRouteForUnit(selectedUnit());
    mapLayer.setLosRay(null);
    clearTurnSummary();
    invalidateCombatStatusCache();
    const center = built.sector && Number.isFinite(built.sector.lat) ? built.sector : built.location?.center;
    if (center && Number.isFinite(center.lat) && Number.isFinite(center.lon)) {
      mapLayer.centerOn(center.lat, center.lon);
    }
    renderAll();
    if (openDrawer === "log") renderLogDrawer();
    showFlash("Полигон: " + (built.sector?.mgrs || built.location?.center?.mgrs || ""));
    return state;
  }

  tacticalPanels = mountTacticalPanels({
    root,
    state,
    mapLayer,
    addLog,
    showFlash,
    renderAll,
    closeDrawer: () => { if (openDrawer) setDrawer(null); },
    setFowEnabled: (on) => setFowEnabled(on),
    // «Сохранить бой» получает историю без онлайн-данных (рельеф и дороги боя подгружаются заново).
    getHistoryStore: () => historyStoreWithoutOnlineTerrain(historyStore, (store, turn) => { const cur = store.currentTurn; try { return rewindToTurn(store, turn); } finally { store.currentTurn = cur; } }),
    getStorage,
    prepareReplayTerrain: () => Promise.all([state && state.terrainRequest ? refetchBattleTerrainForState("replay") : Promise.resolve(null), state && state.weatherRequest ? refetchBattleWeatherForState("replay") : Promise.resolve(null)]),
    assignFireTarget: (unitId, targetId, o) => setFireTarget(unitId, targetId, o),
  });

  const quickBattleModal = createQuickBattleModal({
    mount: document.body,
    onLaunch: (scenario) => { loadQuickBattleScenario(scenario); },
  });

  // «Полигон»: экран настройки боя батальона на батальон; запуск собирает сценарий с личным составом.
  const poligonModal = createPoligonModal({
    mount: document.body,
    onLaunch: (scenario, setup) => { loadPoligonScenario(scenario, setup); },
  });

  q("endBtn")?.addEventListener("click", () => openPreTurnSummary());
  q("aarBtn")?.addEventListener("click", () => { setDrawer(null); openAar(); });
  q("victoryAarBtn")?.addEventListener("click", () => openAar());
  q("closeAar")?.addEventListener("click", () => closeAar());
  q("closeAarBtn")?.addEventListener("click", () => closeAar());
  q("aarModal")?.addEventListener("click", (ev) => { if (ev.target === q("aarModal")) closeAar(); });

  document.getElementById("tacZoomIn")?.addEventListener("click", () => mapLayer.zoomIn());
  document.getElementById("tacZoomOut")?.addEventListener("click", () => mapLayer.zoomOut());
  document.getElementById("tacBtnCenter")?.addEventListener("click", () => {
    const u = selectedUnit();
    if (u) mapLayer.centerOn(u.position.lat, u.position.lon);
    else mapLayer.resetView();
  });
  promptCancel?.addEventListener("click", () => {
    if (coaIstarUi && coaIstarUi.isPicking()) coaIstarUi.cancelPick();
    if (casevacPickKind) { cancelCasevacPick(true); return; }
    state.pendingAction = null;
    setPreviewPoint(null);
    setPrompt(null);
  });

  window.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      if (poligonModal.isOpen()) poligonModal.close();
      else if (deploymentUi && deploymentUi.isOpen() && !deploymentUi.isCollapsed()) deploymentUi.collapse();
      else if (quickBattleModal.isOpen()) quickBattleModal.close();
      else if (q("aarModal") && !q("aarModal").hidden) closeAar();
      else if (preTurnModal && !preTurnModal.hidden) closePreTurnSummary();
      else if (legendTooltip && legendTooltip.isVisible()) legendTooltip.hide();
      else if (radial.isOpen()) radial.close();
      else if (coaIstarUi && coaIstarUi.isPicking()) { coaIstarUi.cancelPick(); setPrompt(null); }
      else if (casevacPickKind) cancelCasevacPick(true);
      else if (menuMdmpUi && menuMdmpUi.isOpen()) menuMdmpUi.close();
      else if (coaIstarUi && coaIstarUi.isOpen()) coaIstarUi.close();
      else if (openDrawer) setDrawer(null);
      else if (state.pendingAction) { state.pendingAction = null; setPreviewPoint(null); setPrompt(null); }
      else hideMapInfo();
    }
  });

  // Автосохранение текущего состояния при уходе со страницы (перезагрузка, закрытие вкладки, сворачивание).
  const persistLiveOnLeave = () => { try { autosaveScheduler.flush(); } catch {} };
  window.addEventListener("pagehide", persistLiveOnLeave);
  window.addEventListener("beforeunload", persistLiveOnLeave);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") persistLiveOnLeave(); });

  // Восстановление автосохранения (IndexedDB или localStorage) или запись стартового снимка хода 1.
  function applyRestoredAutosave(store, battleId) {
    historyStore = store;
    if (battleId) {
      if (!historyStore.meta || typeof historyStore.meta !== "object") historyStore.meta = {};
      historyStore.meta.autosaveBattleId = battleId;
    }
    applySnapshotState(rewindToTurn(historyStore, historyStore.currentTurn));
    // Раскрытая карточка — состояние экрана, а не партии: после перезагрузки карточка свёрнута, как и раньше.
    if (state.sheetExpanded) { state.sheetExpanded = false; renderAll(); }
  }

  function startFreshHistoryAfterRestore() {
    refreshIntelAndSensors();
    historyStore = createHistoryStore(snapshotPayload(), { seed: 20220224, summary: "Старт партии" });
    persistHistory();
    renderAll();
  }

  function readLocalAutosaveRaw() {
    const storage = getStorage();
    try { return storage ? storage.getItem(DEFAULT_STORAGE_KEY) : null; } catch { return null; }
  }

  const localAutosaveRaw = readLocalAutosaveRaw();
  const localAutosavePointer = parseAutosavePointer(localAutosaveRaw);
  let localSyncStore = null;
  let localSyncBattleId = null;
  if (!localAutosavePointer && typeof localAutosaveRaw === "string" && localAutosaveRaw) {
    let text = localAutosaveRaw;
    try {
      const wrapped = JSON.parse(localAutosaveRaw);
      if (wrapped && wrapped.format === AUTOSAVE_RECORD_FORMAT && typeof wrapped.json === "string") {
        text = wrapped.json;
        localSyncBattleId = wrapped.battleId ?? null;
      }
    } catch { /* повреждённая запись — обработает loadFromStorage */ }
    // Старые автосохранения могли содержать онлайн-данные: при восстановлении они убираются.
    try { localSyncStore = importSaveJson(stripOnlineTerrainFromSaveJson(text)); } catch { localSyncStore = null; }
  }

  if (localSyncStore) {
    applyRestoredAutosave(localSyncStore, localSyncBattleId);
  } else if (localAutosavePointer || getIndexedDb()) {
    // Запись лежит в IndexedDB: читаем асинхронно, до этого автосохранение не перезаписывается.
    autosaveRestorePending = true;
    const epochAtStart = autosaveEpoch;
    historyStore = createHistoryStore(snapshotPayload(), { seed: 20220224, summary: "Старт партии" });
    autosaveStorage.read().then((res) => {
      autosaveRestorePending = false;
      if (epochAtStart !== autosaveEpoch) return;
      if (res && res.ok && res.json) {
        try {
          applyRestoredAutosave(importSaveJson(res.json), res.battleId);
          renderAll();
          return;
        } catch (err) {
          if (typeof console !== "undefined" && console.warn) console.warn("[autosave]", err);
        }
      }
      startFreshHistoryAfterRestore();
    }, () => {
      autosaveRestorePending = false;
      if (epochAtStart === autosaveEpoch) startFreshHistoryAfterRestore();
    });
  } else {
    startFreshHistoryAfterRestore();
  }

  const historyApi = {
    listTurns: historyListTurns,
    rewindToTurn: historyRewindToTurn,
    exportSaveJson: historyExportSaveJson,
    importSaveJson: historyImportSaveJson,
    resetCampaign,
    clearTurnHistory,
    newGame: resetCampaign,
    recordTurnSnapshot: (summary = "") => {
      const entry = recordTurnSnapshot(historyStore, snapshotPayload(), summary);
      persistHistory();
      if (openDrawer === "log") renderHistoryBox();
      return entry;
    },
  };

  // COA / ISTAR: состояние замысла и зон разведки хранится в state, панель — отдельный контроллер.
  function ensureCoaIstarState() {
    if (!state.coaPlan) state.coaPlan = { graphics: [], fscmZones: [], nextSeq: 1 };
    if (!state.istarUi || !Array.isArray(state.istarUi.zones)) state.istarUi = { zones: [] };
  }
  ensureCoaIstarState();
  function flyToMgrs(mgrs) {
    if (!mgrs) return;
    try {
      const ll = mgrsToLatLon(mgrs);
      if (ll && Number.isFinite(ll.lat) && Number.isFinite(ll.lon)) mapLayer.centerOn(ll.lat, ll.lon);
    } catch { /* некорректная координата */ }
  }
  coaIstarUi = mountCoaIstarUI({
    rootEl: document.body,
    getCoaState: () => { ensureCoaIstarState(); return state.coaPlan; },
    getIstarState: () => {
      ensureCoaIstarState();
      const side = state.playerSide || "zsu";
      return {
        zones: state.istarUi.zones,
        side,
        units: (state.units || []).filter((u) => isPlayerControllable(u, side)).map((u) => ({ id: u.id, name: u.shortName || u.name })),
        uavs: Array.isArray(state.uavs) ? state.uavs.filter((u) => !u.side || u.side === side) : [],
        reconAssets: listBattleReconAssets(state, side).assets,
      };
    },
    onCoaChange: (coaState, detail) => {
      state.coaPlan = coaState;
      syncRound2MapOverlays();
      if (detail?.action === "create") addLog("замысел", `COA / FSCM: добавлен элемент «${detail.item?.labelRu || detail.toolId}».`);
      if (detail?.action === "delete") addLog("замысел", `COA / FSCM: удалён элемент «${detail.item?.labelRu || detail.item?.kind}».`);
      if (detail?.action === "focus") flyToMgrs(detail.target?.mgrs);
    },
    onIstarChange: (istarState, detail) => {
      if (istarState && Array.isArray(istarState.zones)) state.istarUi.zones = istarState.zones;
      syncRound2MapOverlays();
      if (detail?.action === "create") addLog("разведка", `ISTAR: создана зона ${detail.zone?.name} (${detail.zone?.centerMgrs}, R ${detail.zone?.radiusM} м).`);
      if (detail?.action === "delete") addLog("разведка", `ISTAR: удалена зона ${detail.zone?.name || detail.zone?.id}.`);
      if (detail?.action === "fly") flyToMgrs(detail.target?.mgrs);
    },
    onRequestMapPick: (req) => {
      setPrompt(coaIstarPickPrompt(req.source, req.kind, (req.collected || []).length, req.needed));
    },
    onOverlayToggle: (isOpen) => {
      document.body.classList.toggle("mci-open", !!isOpen);
      if (isOpen) {
        if (openDrawer) setDrawer(null);
        if (layersDrawer) layersDrawer.hidden = true;
        if (logDrawer) logDrawer.hidden = true;
        if (scrimEl) scrimEl.hidden = true;
        if (radial.isOpen()) radial.close();
        hideMapInfo();
      } else {
        setPrompt(null);
      }
      syncOverlayOpenClass();
    },
    onFlyTo: (target) => flyToMgrs(target?.mgrs),
  });


  // ---------- Раунд 2: главное меню / MDMP / кампания / обучение + планирование CASEVAC
  let menuMdmpUi = null;
  let casevacPickKind = null; // "stabPoint" | "medevac" | null

  function casevacStagingPreview() {
    const cv = ensureCasevacState(state);
    const sp = cv?.stabPoints?.[0] || null;
    const v = cv?.vehicles?.[0] || null;
    const custom = cv?.staging && cv.staging.defaultPlacement === false;
    state.casevacStaging = custom ? {
      stabPoint: sp ? { mgrs: sp.mgrs || null, pos: sp.pos || null } : null,
      medevac: v ? { mgrs: v.mgrs || null, pos: v.pos || null } : null,
    } : null;
    return state.casevacStaging;
  }

  function pushCasevacToMap() {
    syncRound2MapOverlays();
    mapLayer.render(state);
  }

  function beginCasevacPick(kind) {
    casevacPickKind = kind === "medevac" ? "medevac" : "stabPoint";
    if (openDrawer) setDrawer(null);
    setPrompt(casevacPickKind === "medevac"
      ? "CASEVAC: укажите позицию медмашины на карте"
      : "CASEVAC: укажите точку стабпункта на карте");
  }

  function cancelCasevacPick(reopen = true) {
    if (!casevacPickKind) return;
    casevacPickKind = null;
    setPrompt(null);
    if (reopen && menuMdmpUi) menuMdmpUi.open("mdmp");
  }

  function applyCasevacPick(worldPos) {
    const kind = casevacPickKind;
    casevacPickKind = null;
    setPrompt(null);
    const point = { lat: worldPos.lat, lon: worldPos.lon };
    const spec = kind === "medevac" ? { medevacVehicle: point } : { stabilizationPoint: point };
    const res = setCasevacStaging(state, spec);
    normalizeEngineLogEntries();
    if (res.ok) {
      const label = kind === "medevac" ? "Медмашина старшего начальника" : "Стабпункт";
      addLog("эвакуация", `${label} размещён: ${worldPos.mgrs || ""}.`);
      showFlash(`${label}: ${worldPos.mgrs || ""}`);
    } else {
      const why = {
        not_planning_phase: "размещение доступно только на этапе планирования",
        medevac_vehicle_busy: "медмашина на рейсе",
        stabilization_point_outside_ao: "точка вне района операции",
        medevac_vehicle_outside_ao: "точка вне района операции",
      }[res.reason] || res.reasonRu || res.reason || "отклонено";
      addLog("эвакуация", `Планирование CASEVAC отклонено: ${String(why).replace(/\.+$/, "")}.`);
      showFlash(`CASEVAC: ${why}`);
    }
    const preview = casevacStagingPreview();
    pushCasevacToMap();
    if (menuMdmpUi) {
      menuMdmpUi.setCasevacPreview(preview);
      menuMdmpUi.open("mdmp");
    }
    renderAll();
  }

  function resetCasevacStaging() {
    const cv = ensureCasevacState(state);
    const busy = (cv.vehicles || []).some((v) => v && v.stage !== "idle_at_stab");
    if (busy) {
      showFlash("CASEVAC: медмашина на рейсе — сброс недоступен");
      return { ok: false, reason: "medevac_vehicle_busy" };
    }
    state.casevac = null;
    ensureCasevacState(state);
    state.casevacStaging = null;
    addLog("эвакуация", "Планирование CASEVAC: размещение медсредств сброшено.");
    menuMdmpUi?.setCasevacPreview(null);
    pushCasevacToMap();
    renderAll();
    return { ok: true };
  }

  function startScenarioFromMenu(stageId) {
    startCleanNewGame();
    state.scenarioStageId = stageId || (UI_DISPLAY_PARAMS.campaignStages?.[0]?.id ?? null);
    casevacStagingPreview();
    menuMdmpUi?.close();
    renderAll();
    showFlash("Сценарий начат: Ход 1");
  }

  menuMdmpUi = mountMenuMdmpUI({
    rootEl: document.body,
    getWorld: () => { casevacStagingPreview(); return state; },
    onPlayMap: () => { menuMdmpUi?.close(); syncOverlayOpenClassSafe(); },
    onOpenOvt: () => { if (openDrawer) setDrawer(null); tacticalPanels?.openOvt?.(); syncOverlayOpenClassSafe(); },
    onOpenQuickBattle: () => { if (openDrawer) setDrawer(null); poligonModal.open(); syncOverlayOpenClassSafe(); },
    onStartScenario: (stageId) => startScenarioFromMenu(stageId),
    onSetCasevacStaging: (staging) => { if (staging === null || staging === undefined) resetCasevacStaging(); },
    onBeginPickCasevacPoint: (kind) => beginCasevacPick(kind),
  });

  let routePicker = null;
  routePicker = createRoutePicker({
    mapLayer,
    isPlayerUnit: (unit) => checkControllable(unit),
    turnDurationMin: () => (Number.isFinite(state.turnDurationMin) && state.turnDurationMin > 0 ? state.turnDurationMin : 10),
    getEnv: () => ({ ...(state.maneuverEnv && typeof state.maneuverEnv === "object" ? state.maneuverEnv : {}), ...(state.scene && typeof state.scene === "object" ? state.scene : {}) }),
    issue: (unitId, data, sess) => {
      const unit = state.units.find((u) => u.id === unitId);
      if (!unit || !checkControllable(unit)) return { ok: false, reason: "Управление этим подразделением недоступно" };
      const pts = (data.waypoints || []).map((p) => ({ ...p }));
      const routeOpts = { maneuverMode: sess.maneuverMode || unit.maneuverMode || "contact", routeMode: data.routeMode };
      if (data.legMode !== undefined) routeOpts.legMode = data.legMode;
      if (data.straightLegs !== undefined) routeOpts.straightLegs = data.straightLegs;
      const issued = setUnitRoute(unitId, pts, routeOpts);
      const res = lastRouteResult;
      if (!issued) {
        const logs = Array.isArray(state.log) ? state.log : [];
        return { ok: false, ...(res || {}), logEntries: logs, reason: res?.reason || res?.error || "Маршрут невозможен" };
      }
      if (sess.actionId) markManeuverOrder(unit, sess.actionId, sess.maneuverMode);
      return { ok: true, ...(res || {}), route: unit.route, order: unit.order };
    },
  });

  const api = {
    state,
    mapLayer,
    coaIstarUi,
    menuMdmpUi,
    radial,
    unitSplit: {
      open: (unitId) => {
        const u = state.units.find((x) => x.id === unitId);
        if (u) ensureUnitSplitModal().open(u);
      },
      orders: () => queuedSplitMergeOrders(state),
    },
    legendTooltip,
    history: historyApi,
    hooks: { cardRoster, symbolsLayer, resolveSquadVolley },
    getGameState: () => serializeGameState(state),
    selectUnit,
    cycleFriendlyUnit,
    toggleSheetExpanded,
    openUnitOrdersPage,
    openRadialForUnit,
    setDrawer,
    showMapInfo,
    hideMapInfo,
    renderAll,
    advanceTurn,
    resolveTurn: advanceTurn,
    endTurn: advanceTurn,
    openPreTurnSummary,
    closePreTurnSummary,
    handleMedicalAction,
    requestCasevac: handleRequestCasevac,
    submitCasevacRequest: (unitId, soldierIds = null) => handleRequestCasevac(unitId, Array.isArray(soldierIds) ? soldierIds[0] : soldierIds),
    resetCasevacStaging,
    beginCasevacPick,
    syncRound2MapOverlays,
    getUnitTcccStatus: (unitId) => getUnitTcccStatus(state.units.find((u) => u.id === unitId)),
    findClsProvider: (unitId) => findClsProvider(state.units.find((u) => u.id === unitId), state),
    isPlayerControllable: (uOrId) => {
      const u = typeof uOrId === "string" ? state.units.find((x) => x.id === uOrId) : uOrId;
      return checkControllable(u);
    },
    tacticalActions: TACTICAL_ACTIONS,
    maneuverModes: MANEUVER_MODE_LIST,
    getManeuverMode,
    waveCPendingActions: WAVE_C_PENDING_ACTIONS,
    setManeuverMode,
    setFireTarget,
    beginFireTargetSelection,
    setUnitTacticalAction,
    setUnitRoute,
    setUnitAmbushSector,
    setUnitObservationSector,
    beginAmbushOrientation,
    beginObservationOrientation,
    listTurns: historyListTurns,
    rewindToTurn: historyRewindToTurn,
    exportSaveJson: historyExportSaveJson,
    importSaveJson: historyImportSaveJson,
    resetCampaign,
    newGame: resetCampaign,
    setFowEnabled,
    getIntelView,
    refreshIntelAndSensors,
    openAar,
    closeAar,
    getAarReport,
    getLogisticsDashboard: (side = state.playerSide || "zsu") => readLogisticsDashboard(state, side),
    getUnitOrderQueueView: (unitId) => {
      const unit = Array.isArray(state.units) ? state.units.find((u) => u.id === unitId) : null;
      return unit && checkControllable(unit) ? buildUnitOrderQueueView(state, unitId) : { unitId, count: 0, items: [] };
    },
    getUnitPhasePlanView: (unitId) => {
      const unit = Array.isArray(state.units) ? state.units.find((u) => u.id === unitId) : null;
      if (!unit || !checkControllable(unit)) return null;
      const side = unit.side || state.playerSide || "zsu";
      const intel = getIntelView(side);
      const contacts = Array.isArray(intel?.enemyContacts) ? intel.enemyContacts : [];
      const contactPoint = (targetId) => {
        if (targetId == null) return null;
        const contact = contacts.find((item) => item?.contactLevel === "identified" && (item.id === targetId || item.unitId === targetId));
        if (!contact) return null;
        const point = contact.estimatedPosition || contact.position || contact;
        const mgrs = typeof point?.mgrs === "string" ? point.mgrs : null;
        return mgrs ? { mgrs, source: "intel", uncertaintyRadiusM: Number.isFinite(contact.uncertaintyRadiusM) ? contact.uncertaintyRadiusM : null } : null;
      };
      const pointMgrs = (point) => {
        if (typeof point?.mgrs === "string" && point.mgrs) return point.mgrs;
        if (point?.lat == null || point?.lon == null) return null;
        const lat = Number(point?.lat);
        const lon = Number(point?.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
        try { return latLonToMgrs(lat, lon, 1); } catch { return null; }
      };
      const orderTarget = (order = {}) => {
        const payload = order.order && typeof order.order === "object" ? order.order : order;
        if (payload.type === "move") {
          const waypoints = Array.isArray(payload.waypoints) ? payload.waypoints : [];
          const destination = waypoints[waypoints.length - 1];
          const mgrs = pointMgrs(destination);
          return mgrs ? { mgrs, source: "planned" } : null;
        }
        if (payload.type === "fire_support" || payload.type === "smoke") {
          const mgrs = pointMgrs(payload.target || payload.targetPosition || payload.position);
          return mgrs ? { mgrs, source: "planned" } : null;
        }
        return contactPoint(payload.fireTargetId ?? order.fireTargetId ?? null);
      };
      const commandCategory = (type, action, labelRu, hasFireTarget = false) => {
        const key = `${type || ""} ${action || ""} ${labelRu || ""}`.toLowerCase();
        if (type === "move" || type === "withdraw" || /maneuver|route|withdraw|маршрут|ман[её]вр|отход/.test(key)) return "maneuver";
        if (hasFireTarget || ["fire", "fire_support", "fire_target", "smoke", "attack"].includes(type) || /fire|smoke|target|огн|дым|цель огня/.test(key)) return "fire";
        return "actions";
      };
      const current = buildChainListModel(state, unitId).find((item) => item.current) || null;
      const currentTargetId = current?.kind === "move" ? null : (current?.fireTargetId ?? unit.fireTargetId ?? null);
      const currentTarget = current?.kind === "move"
        ? (current.endMgrs ? { mgrs: current.endMgrs, source: "planned" } : null)
        : orderTarget({ fireTargetId: currentTargetId });
      const currentPlan = current ? {
        labelRu: current.labelRu || "Текущий приказ",
        kind: current.kind,
        category: commandCategory(current.type, current.tacticalAction, current.labelRu, currentTargetId != null),
        target: currentTarget,
        coordinateNote: currentTargetId != null && !currentTarget ? "Цель не подтверждена в доступной INTEL" : null,
        etaTurns: Number.isFinite(current.etaTurns) ? current.etaTurns : null,
      } : null;
      const queueView = buildUnitOrderQueueView(state, unitId);
      const rawOrders = Array.isArray(state.orderQueue?.orders) ? state.orderQueue.orders : [];
      const queued = queueView.items.map((item) => {
        const raw = rawOrders.find((order) => order?.id === item.id && order.unitId === unitId && order.status === "queued");
        if (!raw) return null;
        const payload = raw.order && typeof raw.order === "object" ? raw.order : raw.payload || {};
        const target = orderTarget(raw);
        const targetId = payload.fireTargetId ?? raw.fireTargetId ?? null;
        return {
          id: item.id,
          labelRu: item.labelRu || "Приказ",
          triggerRu: item.triggerRu || "по условию",
          triggerType: raw.trigger?.type || "on_turn",
          triggerTurn: Number.isInteger(raw.trigger?.turn) ? raw.trigger.turn : null,
          category: commandCategory(payload.type, payload.tacticalAction, item.labelRu, (payload.fireTargetId ?? raw.fireTargetId) != null),
          target,
          coordinateNote: targetId != null && !target ? "Цель не подтверждена в доступной INTEL" : null,
        };
      }).filter(Boolean);
      return { unitId, current: currentPlan, queued };
    },
    callArtilleryStrike,
    deploySmoke,
    orderEngineering,
    syncEngineeringViewAndCover,
    setPreviewPoint,
    setUnitCommsStatus,
    quickBattle: quickBattleModal,
    poligon: poligonModal,
    loadPoligonScenario,
    contactAxis: {
      isActive: () => contactAxisActive,
      isCollapsed: () => Boolean(contactAxisUi && contactAxisUi.isCollapsed()),
      getPoints: () => contactAxisPoints.map((p) => ({ lat: p.lat, lon: p.lon })),
      getSides: () => ({ ...contactAxisSides }),
      getModel: () => contactAxisModel(),
      getOverlay: () => (typeof mapLayer.getContactAxisOverlay === "function" ? mapLayer.getContactAxisOverlay() : null),
    },
    battleTerrain: {
      getStatus: () => ({
        phase: battleTerrainPreload.phase,
        offline: battleTerrainPreload.offline,
        onlineEnabled: battleTerrainPreload.onlineEnabled !== false,
        cancelled: battleTerrainPreload.cancelled,
        noteRu: battleTerrainPreload.noteRu,
        loaded: battleTerrainPreload.loaded,
      }),
      cancel: () => cancelBattleTerrainPreload(),
      pending: () => isBattleTerrainPending(state),
      restoreResult: () => battleTerrainPreload.restoreResult,
      refetch: (reason) => refetchBattleTerrainForState(reason || "test"),
      whenRestored: () => battleTerrainRestorePromise || Promise.resolve(null),
    },
    battleWeather: {
      getStatus: () => ({ phase: battleWeatherPreload.phase, loaded: battleWeatherPreload.loaded, noteRu: battleWeatherPreload.noteRu, request: battleWeatherPreload.request, restoreResult: battleWeatherPreload.restoreResult || null }),
      pending: () => isBattleWeatherPending(state),
      line: () => battleWeatherLineRu(),
      whenLoaded: () => battleWeatherPreload.promise || Promise.resolve(null),
    },
    deployment: {
      isActive: () => Boolean(deploymentPhase),
      isCollapsed: () => Boolean(deploymentUi && deploymentUi.isCollapsed()),
      getView: () => (deploymentPhase ? getDeploymentView(deploymentPhase, deploymentSide) : null),
      setTemplate: (level, templateId) => {
        if (!deploymentPhase) return null;
        deploymentPhase = setDeploymentTemplate(deploymentPhase, deploymentSide, level, templateId);
        const view = getDeploymentView(deploymentPhase, deploymentSide);
        syncDeploymentUnitsToState(view);
        refreshDeploymentOverlay(view, null);
        refreshDeploymentStrongpoints();
        deploymentUi?.update(view, null);
        renderAll();
        return view;
      },
      validateMove: (unitId, pos) => (deploymentPhase ? validateDeploymentMove(deploymentPhase, deploymentSide, unitId, pos) : null),
      moveUnit: (unitId, pos) => {
        if (!deploymentPhase) return null;
        const res = moveDeploymentUnit(deploymentPhase, deploymentSide, unitId, pos);
        if (res.ok) {
          deploymentPhase = res.phase;
          const view = getDeploymentView(deploymentPhase, deploymentSide);
          syncDeploymentUnitsToState(view);
          refreshDeploymentOverlay(view, null);
          refreshDeploymentStrongpoints();
          deploymentUi?.update(view, { dragWarnings: res.check?.warnings || [], dragError: null });
          renderAll();
        } else {
          const view = deploymentUi?.getView() || getDeploymentView(deploymentPhase, deploymentSide);
          deploymentUi?.update(view, { dragWarnings: [], dragError: res.reasonRu || "Позиция вне зоны развёртывания стороны." });
          showFlash(res.reasonRu || "Позиция вне зоны развёртывания стороны.");
        }
        return res;
      },
      collapse: () => deploymentUi?.collapse(),
      expand: () => deploymentUi?.expand(),
      commit: () => commitPoligonDeployment(),
    },
    tacticalPanels,
    loadQuickBattleScenario,
  };
  // ---------- Мобильный HUD: вкладки «Журнал» / «История» и скрытие нижней карточки при открытых оверлеях
  let logDrawerTab = "journal";
  function applyLogDrawerTabSafe() { applyLogDrawerTab(); }
  function syncOverlayOpenClassSafe() { syncOverlayOpenClass(); }
  function ensureLogDrawerTabs() {
    const drawer = document.getElementById("ttLogDrawer");
    if (!drawer || drawer.querySelector("[data-log-tabs]")) return;
    const tabs = document.createElement("div");
    tabs.className = "tt-log-tabs";
    tabs.setAttribute("data-log-tabs", "1");
    tabs.setAttribute("role", "tablist");
    tabs.innerHTML = '<button type="button" class="tt-log-tab" role="tab" data-log-tab="journal">Журнал</button>'
      + '<button type="button" class="tt-log-tab" role="tab" data-log-tab="history">История</button>';
    const head = drawer.querySelector(".tt-drawer-head");
    if (head && head.nextSibling) drawer.insertBefore(tabs, head.nextSibling);
    else drawer.appendChild(tabs);
    tabs.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-log-tab]");
      if (!btn) return;
      logDrawerTab = btn.dataset.logTab === "history" ? "history" : "journal";
      applyLogDrawerTab();
    });
  }
  function applyLogDrawerTab() {
    const drawer = document.getElementById("ttLogDrawer");
    if (!drawer) return;
    ensureLogDrawerTabs();
    drawer.dataset.logTab = logDrawerTab;
    drawer.querySelectorAll("[data-log-tab]").forEach((b) => {
      const on = b.dataset.logTab === logDrawerTab;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-selected", String(on));
    });
  }
  applyLogDrawerTab();

  function isOverlayShown(el) {
    if (!el || el.hidden) return false;
    const cs = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
    return !cs || (cs.display !== "none" && cs.visibility !== "hidden");
  }
  function anyOverlayOpen() {
    const sels = ["#ttLogDrawer", "#ttLayersDrawer", ".tp-modal", "#ttAarModal", ".tt-qb-modal", "#ttPreTurnModal", ".mci-panel", ".mmd-overlay"];
    return sels.some((sel) => Array.from(document.querySelectorAll(sel)).some(isOverlayShown));
  }
  function syncOverlayOpenClass() {
    document.body.classList.toggle("ux-overlay-open", anyOverlayOpen());
  }
  if (typeof MutationObserver === "function") {
    const isChainOwnMutation = (rec) => {
      const t = rec && rec.target;
      const el = t && t.nodeType === 1 ? t : (t && t.parentElement);
      if (!el || typeof el.closest !== "function") return false;
      return !!(el.closest("[data-chain-controls]") || el.closest("[data-chain-queue-hint]"));
    };
    const obs = new MutationObserver((records) => {
      syncOverlayOpenClass();
      // Собственные изменения кнопок цепочки и подсказки не должны снова запускать обновление.
      if (Array.isArray(records) && records.length && records.every(isChainOwnMutation)) return;
      scheduleChainControlsUpdate();
    });
    obs.observe(document.body, { attributes: true, attributeFilter: ["hidden", "class", "style"], childList: true, subtree: true });
  }
  syncOverlayOpenClass();
  // Синхронно после обработчиков клика/клавиш (MutationObserver срабатывает лишь микрозадачей позже).
  document.addEventListener("click", () => syncOverlayOpenClass(), false);
  document.addEventListener("keyup", () => syncOverlayOpenClass(), false);

  let hqBackdropPressTarget = null;
  let hqSelectBackdropGuardUntil = 0;
  let hqSelectBackdropFocused = false;
  const hqSelectTarget = (t) => !!t && t.tagName === "SELECT" && typeof t.closest === "function" && !!t.closest('.tp-modal[data-kind="reserves"]');
  document.addEventListener("pointerdown", (ev) => {
    hqBackdropPressTarget = ev.target;
    // Если список уже не в фокусе, бесконечная защита снимается и остаётся только короткое окно.
    if (hqSelectBackdropGuardUntil === Number.POSITIVE_INFINITY && !hqSelectTarget(document.activeElement)) {
      hqSelectBackdropFocused = false;
      hqSelectBackdropGuardUntil = Date.now() + 450;
    }
  }, true);
  document.addEventListener("focusin", (ev) => {
    if (!hqSelectTarget(ev.target)) return;
    hqSelectBackdropFocused = true;
    hqSelectBackdropGuardUntil = Number.POSITIVE_INFINITY;
  }, true);
  document.addEventListener("focusout", (ev) => {
    if (!hqSelectTarget(ev.target)) return;
    hqSelectBackdropFocused = false;
    hqSelectBackdropGuardUntil = Date.now() + 450;
  }, true);
  document.addEventListener("change", (ev) => {
    if (!hqSelectTarget(ev.target)) return;
    hqSelectBackdropGuardUntil = hqSelectBackdropFocused ? Number.POSITIVE_INFINITY : Date.now() + 450;
  }, true);

  // Тап по затемнённому фону вне карточки закрывает модальные окна и выпадающий список отрядов.
  document.addEventListener("click", (ev) => {
    const t = ev.target;
    if (!t || t.nodeType !== 1) return;
    if (t.id === "ttAarModal") { closeAar(); return; }
    if (t.classList.contains("tp-modal")) {
      // Закрываем только если нажатие началось на самом фоне (см. tactical_panels.js).
      const pressed = hqBackdropPressTarget;
      hqBackdropPressTarget = null;
      if (pressed !== null && pressed !== t) return;
      if (pressed !== t && t.dataset.kind === "reserves" && Date.now() < hqSelectBackdropGuardUntil) return;
      tacticalPanels?.closeModal?.();
      return;
    }
    if (t.classList.contains("tt-qb-modal")) { if (poligonModal.isOpen()) poligonModal.close(); if (quickBattleModal.isOpen()) quickBattleModal.close(); return; }
    if (t.classList.contains("mmd-overlay")) { menuMdmpUi?.close(); syncOverlayOpenClassSafe(); return; }
    if (t.id === "ttPreTurnModal") { closePreTurnSummary(); return; }
  }, false);
  // COA / ISTAR: панель без собственного фона — тап по карте вне панели закрывает её (кроме режима выбора точки).
  document.addEventListener("pointerdown", (ev) => {
    if (!coaIstarUi || !coaIstarUi.isOpen() || coaIstarUi.isPicking()) return;
    const t = ev.target;
    if (!t || typeof t.closest !== "function") return;
    if (t.closest(".mci-panel") || t.closest("#radialPromptPill")) return;
    if (t.id === "map" || t.closest(".tt-root") === null) {
      coaIstarUi.close();
      setPrompt(null);
      syncOverlayOpenClassSafe();
    }
  }, true);

  // Плавное обратное закрытие окон: hidden выставляется сразу (состояние синхронно), а визуальная
  // копия окна схлопывается scale(1 -> 0.96) + opacity за 180 мс поверх размытого фона.
  (() => {
    if (typeof MutationObserver !== "function" || typeof Element === "undefined") return;
    const SEL = ".tp-modal, .tt-qb-modal, .tt-aar-modal, .tt-preturn-modal, .mci-panel, .mmd-overlay, .tt-drawer, .tt-cycler-list";
    const reduce = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduce) return;
    const rects = new WeakMap();
    const snapshot = () => {
      for (const el of document.querySelectorAll(SEL)) {
        if (el.hidden || el.classList.contains("tt-closing-ghost")) continue;
        const card = el.matches(".tt-drawer, .mci-panel, .tt-cycler-list") ? el : (el.querySelector(".tp-card, .tt-qb-card, .tt-aar-card, .tt-preturn-card, .mmd-shell") || el);
        const r = card.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) rects.set(el, { left: r.left, top: r.top, width: r.width, height: r.height });
      }
    };
    setInterval(snapshot, 250);
    document.addEventListener("pointerdown", snapshot, true);
    const obs = new MutationObserver((records) => {
      for (const rec of records) {
        const el = rec.target;
        if (!(el instanceof Element) || !el.matches(SEL) || el.classList.contains("tt-closing-ghost")) continue;
        if (!el.hidden || rec.oldValue !== null) continue; // только переход visible -> hidden
        const box = rects.get(el);
        if (!box) continue;
        try {
          const ghost = el.cloneNode(true);
          ghost.removeAttribute("id");
          ghost.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
          ghost.hidden = false;
          ghost.removeAttribute("hidden");
          ghost.classList.add("tt-closing-ghost");
          ghost.classList.remove("tt-closing");
          ghost.setAttribute("aria-hidden", "true");
          ghost.style.position = "fixed";
          ghost.style.left = box.left + "px";
          ghost.style.top = box.top + "px";
          ghost.style.width = box.width + "px";
          ghost.style.height = box.height + "px";
          ghost.style.right = "auto";
          ghost.style.bottom = "auto";
          ghost.style.margin = "0";
          ghost.style.transform = "none";
          ghost.style.pointerEvents = "none";
          ghost.style.zIndex = "90";
          if (!el.matches(".tt-drawer, .mci-panel, .tt-cycler-list")) {
            ghost.style.display = "flex";
            ghost.style.alignItems = "center";
            ghost.style.justifyContent = "center";
            ghost.style.background = "transparent";
            ghost.style.backdropFilter = "none";
            const inner = ghost.querySelector(".tp-card, .tt-qb-card, .tt-aar-card, .tt-preturn-card, .mmd-shell");
            if (inner) { inner.style.width = "100%"; inner.style.height = "100%"; inner.style.maxHeight = "100%"; inner.classList.add("tt-closing"); }
          } else {
            ghost.classList.add("tt-closing");
          }
          document.body.appendChild(ghost);
          setTimeout(() => ghost.remove(), 190);
        } catch { /* анимация не должна мешать закрытию */ }
      }
    });
    obs.observe(document.body, { attributes: true, attributeFilter: ["hidden"], attributeOldValue: true, subtree: true });
  })();


  // Единое плавающее окно «Штаб»: Резерв · ОгВП · ISTAR (горизонтальный scroll-snap + вкладки).
  (() => {
    const modal = document.querySelector('.tp-modal[data-tp="modal"]');
    const panel = coaIstarUi?.element;
    if (!modal || !panel) return;
    const body = modal.querySelector('[data-tp="modalBody"]');
    const HQ_TABS = [["reserve", "Резерв"], ["fire", "ОВгП"], ["istar", "ISTAR"], ["doctrine", "Доктрина"], ["logistics", "Логистика"]];
    let hqTab = "reserve";
    let syncing = false;
    const pickHost = document.createElement("div");
    pickHost.className = "hq-pickbar-float";
    pickHost.hidden = true;
    document.body.appendChild(pickHost);
    const pickBar = panel.querySelector(".mci-pickbar");
    const hqCoaPane = panel.querySelector('[data-mci-pane="coa"]');
    const hqIstarPane = panel.querySelector('[data-mci-pane="istar"]');
    // Панели COA / ISTAR и панель выбора точки переносятся из .mci-panel в окно «Штаб»,
    // а обработчик кликов COA / ISTAR принимает только кнопки внутри .mci-panel.
    // Пересылаем клик через скрытую кнопку-прокси внутри .mci-panel с теми же data-атрибутами.
    const forwardMciClick = (ev) => {
      const b = ev.target && ev.target.closest ? ev.target.closest("button") : null;
      if (!b || panel.contains(b) || b.dataset.mciProxy) return;
      const proxy = document.createElement("button");
      proxy.type = "button";
      proxy.dataset.mciProxy = "1";
      for (const attr of b.attributes) {
        if (attr.name.startsWith("data-mci")) proxy.setAttribute(attr.name, attr.value);
      }
      proxy.hidden = true;
      panel.appendChild(proxy);
      try { proxy.click(); } finally { proxy.remove(); }
    };
    for (const host of [hqCoaPane, hqIstarPane, pickHost]) host?.addEventListener("click", forwardMciClick);

    function buildHq() {
      if (modal.dataset.kind !== "reserves" || modal.hidden) return;
      const hqTitle = modal.querySelector('[data-tp="modalTitle"]');
      if (hqTitle && hqTitle.textContent !== "Штаб · HQ") hqTitle.textContent = "Штаб · HQ";
      if (body.querySelector(":scope > .hq-swipe")) { placePanes(); syncPick(); return; }
      const res = body.querySelector('[data-tp="reserves"]');
      if (!res) return;
      const swipe = document.createElement("div");
      swipe.className = "hq-swipe";
      const tabs = document.createElement("div");
      tabs.className = "hq-tabs";
      tabs.setAttribute("role", "tablist");
      const pages = document.createElement("div");
      pages.className = "hq-pages";
      const pageEls = {};
      for (const [id, label] of HQ_TABS) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "hq-tab";
        b.dataset.hqTab = id;
        b.setAttribute("role", "tab");
        b.textContent = label;
        tabs.appendChild(b);
        const p = document.createElement("section");
        p.className = "hq-page";
        p.dataset.hqPage = id;
        p.setAttribute("aria-label", label);
        pages.appendChild(p);
        pageEls[id] = p;
      }
      const kids = [...res.children];
      let section = "reserve";
      for (const ch of kids) {
        if (ch.classList.contains("tp-section-title")) {
          const t = ch.textContent || "";
          if (/Запросы старшему/.test(t)) section = "fire";
          else if (/Очередь запросов/.test(t)) section = "queue";
          else if (/Резерв батальона/.test(t)) section = "reserve";
        }
        if (section === "reserve") pageEls.reserve.appendChild(ch);
        else if (ch.classList.contains("tp-hq-grid")) {
          // сетка запросов: залп -> ОгВП, доразведка -> ISTAR
          const labels = [...ch.children];
          let mode = "fire";
          for (const node of labels) {
            if (node.tagName === "LABEL" && /доразведки/i.test(node.textContent || "")) mode = "istar";
            else if (node.tagName === "LABEL") mode = "fire";
            (mode === "istar" ? pageEls.istar : pageEls.fire).appendChild(node);
          }
          ch.remove();
        } else if (section === "fire") pageEls.fire.appendChild(ch);
        else if (section === "queue" && ch.classList.contains("tp-section-title")) {
          // исходный заголовок «Очередь запросов» заменяется заголовками разделённых очередей
          ch.remove();
        } else if (section === "queue") {
          // очередь: огневые запросы -> ОгВП, разведка -> ISTAR
          const fireList = document.createElement("div");
          fireList.className = "tp-res-list";
          const reconList = document.createElement("div");
          reconList.className = "tp-res-list";
          for (const row of [...ch.children]) {
            const txt = row.textContent || "";
            (/развед|БпЛА|БПЛА|доразвед/i.test(txt) && !/залп|огон|артиллер/i.test(txt) ? reconList : fireList).appendChild(row);
          }
          if (!fireList.children.length) fireList.innerHTML = '<div class="tp-empty">Огневых запросов нет</div>';
          if (!reconList.children.length) reconList.innerHTML = '<div class="tp-empty">Запросов на разведку нет</div>';
          const t1 = ch.cloneNode(false); t1.textContent = "Очередь огневых запросов"; t1.className = "tp-section-title";
          const t2 = document.createElement("div"); t2.className = "tp-section-title"; t2.textContent = "Очередь запросов разведки";
          pageEls.fire.append(t1, fireList);
          pageEls.istar.append(t2, reconList);
          ch.remove();
        } else pageEls.fire.appendChild(ch);
      }
      res.append(tabs, pages);
      swipe.appendChild(res);
      // res already contains content; wrap
      body.appendChild(swipe);
      // move res content: res is inside swipe now
      tabs.addEventListener("click", (ev) => {
        const b = ev.target.closest("[data-hq-tab]");
        if (!b) return;
        const i = HQ_TABS.findIndex(([id]) => id === b.dataset.hqTab);
        hqTab = b.dataset.hqTab;
        pages.scrollTo({ left: i * pages.clientWidth, behavior: "smooth" });
        syncHqTabs(pages);
      });
      const keepTab = hqTab;
      let restoringTab = true;
      pages.addEventListener("scroll", () => requestAnimationFrame(() => { if (!restoringTab) syncHqTabs(pages); }), { passive: true });
      placePanes();
      requestAnimationFrame(() => {
        // Не перетираем вкладку, если openHq успел выбрать другую до этого кадра.
        if (hqTab === keepTab) hqTab = keepTab;
        const i = Math.max(0, HQ_TABS.findIndex(([id]) => id === hqTab));
        pages.scrollLeft = i * pages.clientWidth;
        syncHqTabs(pages);
        restoringTab = false;
      });
      syncPick();
    }
    function syncHqTabs(pages) {
      const w = pages.clientWidth || 1;
      const idx = Math.max(0, Math.min(HQ_TABS.length - 1, Math.round(pages.scrollLeft / w)));
      hqTab = HQ_TABS[idx][0];
      modal.querySelectorAll(".hq-tab").forEach((b, i) => {
        b.classList.toggle("active", i === idx);
        b.setAttribute("aria-selected", String(i === idx));
      });
    }
    let hqFireZoneCtrl = null;
    let hqDoctrineCtrl = null;
    function placePanes() {
      const fire = body.querySelector('[data-hq-page="fire"]');
      const istar = body.querySelector('[data-hq-page="istar"]');
      const doctrinePage = body.querySelector('[data-hq-page="doctrine"]');
      const coaPane = hqCoaPane;
      const istarPane = hqIstarPane;
      if (fire) {
        let fzHost = fire.querySelector('[data-ux="hqFireZones"]');
        if (!fzHost) {
          fzHost = document.createElement("div");
          fzHost.setAttribute("data-ux", "hqFireZones");
          fire.appendChild(fzHost);
        }
        if (!hqFireZoneCtrl) {
          hqFireZoneCtrl = mountFireZoneSection(fzHost, {
            getState: () => state,
            listFireSupportBatteries,
            planFireZone: (st, req) => { const r = planFireZone(st, req); renderAll(); return r; },
            triggerFireZone: (st, id) => { const r = triggerFireZone(st, id); renderAll(); return r; },
            cancelFireZone: (st, id) => { const r = cancelFireZone(st, id); renderAll(); return r; },
            onPickGeometry(draft, ctrl) {
              tacticalPanels?.closeModal?.();
              state.pendingAction = {
                type: "fire_zone_pick",
                vertices: [],
                onDone(verts) {
                  const geom = draft?.type === "pzo" ? { lines: [{ points: verts }] } : { vertices: verts };
                  ctrl.setGeometry(geom);
                  openHq("fire");
                },
              };
              setPrompt("Зона огня: укажите минимум 3 вершины на карте");
            },
          }, { side: state.playerSide || "zsu" });
        } else {
          hqFireZoneCtrl.render();
        }
        const battalionSelect = fire.querySelector('[data-tp="battalionFireAsset"]');
        if (battalionSelect && !battalionSelect.dataset.fzBound) {
          battalionSelect.dataset.fzBound = "1";
          battalionSelect.addEventListener("change", () => {
            for (const b of [...(hqFireZoneCtrl.getDraft().batteryIds || [])]) {
              const pressed = [...fzHost.querySelectorAll("[data-fz-battery]")].find((x) => x.dataset.fzBattery === String(b));
              pressed?.click();
            }
            if (battalionSelect.value) {
              const next = [...fzHost.querySelectorAll("[data-fz-battery]")].find((x) => x.dataset.fzBattery === battalionSelect.value);
              next?.click();
            }
          });
        }
      }
      if (fire && coaPane && coaPane.parentElement !== fire) {
        const t = document.createElement("div");
        t.className = "tp-section-title hq-coa-title";
        t.textContent = "Зоны сосредоточенного и заградительного огня · COA / FSCM";
        if (!fire.querySelector(".hq-coa-title")) fire.appendChild(t);
        fire.appendChild(coaPane);
      }
      if (istar && istarPane && istarPane.parentElement !== istar) istar.appendChild(istarPane);
      placeBattleWeatherInIstar();
      const reservePage = body.querySelector('[data-hq-page="reserve"]');
      if (reservePage) {
        let rgHost = reservePage.querySelector('[data-ux="reserveGroups"]');
        if (!rgHost) {
          rgHost = document.createElement("div");
          rgHost.setAttribute("data-ux", "reserveGroups");
          rgHost.className = "rg-panel";
          reservePage.appendChild(rgHost);
        }
        renderReserveGroups(rgHost);
      }
      const logisticsPage = body.querySelector('[data-hq-page="logistics"]');
      if (logisticsPage) {
        let lgHost = logisticsPage.querySelector('[data-ux="hqLogistics"]');
        if (!lgHost) {
          lgHost = document.createElement("div");
          lgHost.setAttribute("data-ux", "hqLogistics");
          logisticsPage.appendChild(lgHost);
          logisticsTab.mount(lgHost);
        } else {
          logisticsTab.render();
        }
      }
      if (doctrinePage) {
        let docHost = doctrinePage.querySelector('[data-ux="hqSideDoctrine"]');
        if (!docHost) {
          docHost = document.createElement("div");
          docHost.setAttribute("data-ux", "hqSideDoctrine");
          doctrinePage.appendChild(docHost);
        }
        if (!hqDoctrineCtrl) {
          hqDoctrineCtrl = mountSideDoctrineSection(docHost, {
            getState: () => state,
            setSideDoctrine: (st, side, patch) => { const r = setSideDoctrine(st, side, patch); renderAll(); return r; },
          }, { side: state.playerSide || "zsu" });
        } else {
          hqDoctrineCtrl.render();
        }
      }
      if (!panel.classList.contains("hq-embedded")) panel.classList.add("hq-embedded");
    }
    let hqSuspendedForPick = false;
    function syncPick() {
      const picking = !!coaIstarUi.isPicking();
      const hqOpen = modal.dataset.kind === "reserves" && !modal.hidden;
      document.body.classList.toggle("hq-map-pick", picking);
      // Режим указания точки: шторка «Штаб» закрывается сама, карта остаётся свободной.
      if (picking && hqOpen) {
        hqSuspendedForPick = true;
        tacticalPanels?.closeModal?.();
      }
      if (!picking) hqSuspendedForPick = false;
      modal.classList.remove("hq-picking");
      // Единственная плашка режима — #radialPromptPill с кнопкой «Отмена».
      if (pickBar && pickBar.parentElement === pickHost) panel.appendChild(pickBar);
      if (!pickHost.hidden) pickHost.hidden = true;
    }
    function openHq(tab) {
      hqTab = tab || "reserve";
      if (modal.hidden || modal.dataset.kind !== "reserves") tacticalPanels?.openReserves?.();
      buildHq();
      const pages = body.querySelector(".hq-pages");
      if (pages) {
        const i = Math.max(0, HQ_TABS.findIndex(([id]) => id === hqTab));
        pages.scrollLeft = i * pages.clientWidth;
        syncHqTabs(pages);
      }
    }
    document.addEventListener("tt-open-istar-status", () => {
      openHq("istar");
      placeBattleWeatherInIstar();
      const status = battleTerrainStatusUi && battleTerrainStatusUi.root;
      if (status) status.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    const obs = new MutationObserver(() => {
      if (syncing) return;
      syncing = true;
      try {
        const hqOpen = modal.dataset.kind === "reserves" && !modal.hidden;
        if (hqOpen) buildHq();
        else if ((battleTerrainStatusUi && !battleTerrainStatusUi.root.isConnected) || (battleWeatherHudEl && !battleWeatherHudEl.isConnected)) {
          // Другое окно заменило содержимое «Штаба»: сохраняем статус в скрытой панели ISTAR.
          placeBattleWeatherInIstar();
        }
        else if (coaIstarUi.isOpen() && !coaIstarUi.isPicking() && modal.hidden) {
          // COA закрыт вместе с окном «Штаб»
        }
        if (!hqOpen && coaIstarUi.isOpen() && !coaIstarUi.isPicking()) {
          coaIstarUi.close();
          setPrompt(null);
        }
        if (hqOpen && !coaIstarUi.isOpen()) coaIstarUi.open(hqTab === "istar" ? "istar" : "coa");
        syncPick();
      } finally { syncing = false; }
    });
    obs.observe(modal, { attributes: true, attributeFilter: ["hidden", "data-kind"] });
    obs.observe(body, { childList: true });
    new MutationObserver(() => scheduleChainControlsUpdate()).observe(modal, { attributes: true, attributeFilter: ["hidden", "data-kind"] });
    obs.observe(panel, { attributes: true, attributeFilter: ["hidden", "class"] });
    document.addEventListener("click", (ev) => {
      const launch = ev.target.closest?.("[data-mci-launch]");
      if (!launch) return;
      setTimeout(() => openHq("fire"), 0);
    }, true);
    // если панель COA открыли программно
    const panelObs = new MutationObserver(() => {
      if (!panel.hidden && (modal.hidden || modal.dataset.kind !== "reserves")) {
        if (coaIstarUi.isPicking() || hqSuspendedForPick) return;
        openHq(coaIstarUi.getTab() === "istar" ? "istar" : "fire");
      }
    });
    panelObs.observe(panel, { attributes: true, attributeFilter: ["hidden"] });

    // Свайп от правого края экрана открывает шторку «Штаб · HQ»; свайп вправо закрывает её.
    let edgeSwipe = null;
    document.addEventListener("touchstart", (ev) => {
      if (!ev.touches || ev.touches.length !== 1) return;
      const t = ev.touches[0];
      const hqOpen = modal.dataset.kind === "reserves" && !modal.hidden;
      if (!hqOpen && t.clientX >= window.innerWidth - 26 && modal.hidden) {
        edgeSwipe = { mode: "open", x: t.clientX, y: t.clientY };
      } else if (hqOpen && modal.contains(ev.target)) {
        // Жест по <select> или его подписи не начинает закрывающий свайп.
        if (ev.target.closest?.("select, label")) { edgeSwipe = null; return; }
        const pages = body.querySelector(".hq-pages");
        const inHead = !!ev.target.closest?.(".tt-drawer-head");
        if (inHead || !pages || pages.scrollLeft <= 2) {
          edgeSwipe = { mode: "close", x: t.clientX, y: t.clientY };
        }
      }
    }, { passive: true });
    document.addEventListener("touchend", (ev) => {
      if (!edgeSwipe || !ev.changedTouches || !ev.changedTouches.length) { edgeSwipe = null; return; }
      const t = ev.changedTouches[0];
      const dx = t.clientX - edgeSwipe.x;
      const dy = Math.abs(t.clientY - edgeSwipe.y);
      if (edgeSwipe.mode === "open" && dx <= -42 && Math.abs(dx) > dy * 1.3) {
        openHq(hqTab || "reserve");
      } else if (edgeSwipe.mode === "close" && dx >= 60 && Math.abs(dx) > dy * 1.4) {
        tacticalPanels?.closeModal?.();
      }
      edgeSwipe = null;
    }, { passive: true });
    document.addEventListener("touchcancel", () => { edgeSwipe = null; }, { passive: true });
  })();

  api.openFireMissionSheet = openFireMissionSheet;
  api.closeFireMissionSheet = closeFireMissionSheet;
  api.dangerCloseModal = dangerCloseModal;
  api.routePicker = routePicker;
  const crossingPanel = createCrossingPanel({
    getState: () => state,
    isPlayerUnit: (unit) => checkControllable(unit),
    issue: (unitId, payload) => enqueueChainedOrder(state, unitId, payload, { labelRu: "Переправа" }),
  });
  api.crossingPanel = crossingPanel;
  api.hudNext = mountHudNext(api);
  window.__MGRS_APP__ = api;
  return api;
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => initMgrsHud(), { once: true });
  } else {
    initMgrsHud();
  }
}
