// ui/mgrs_app.js — Оркестратор боевого Dark Tactical Command HUD для frago-mgrs-lab.
// Волна A4: подключение реального игрового цикла (turn_engine, maneuver_modes, tccc_turn_bridge, victory)
// при сохранении P0 (save_history), P1 (Приказы: N/M), P2 (легенда-тултип) и стандарта HUD.

import { createRadialMenu } from "./radial_menu.js";
import * as cardRoster from "./mgrs_card_roster.js";
import { createMgrsMapLayer } from "./mgrs_map_layer.js";
import * as symbolsLayer from "./mgrs_symbols_layer.js";
import { resolveSquadVolley } from "../src/squad_combat.js";
import { createRng } from "../src/rng.js";
import { latLonToMgrs, distanceMeters, azimuthDeg } from "../src/mgrs.js";
import { generatePlatoon, inflictWound, applyTcccTreatment, refreshSoldierMedicalState } from "../src/soldier_model.js";
import { computeLineOfSight, HOSTOMEL_AO_REFERENCE_POINTS } from "../src/physical_los.js";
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
} from "../src/save_history.js";
import { createLegendTooltip, DEFAULT_LAYER_BUTTON_SELECTOR } from "./mgrs_legend_tooltip.js";
import {
  createGameState,
  resolveTurn as engineResolveTurn,
  setUnitOrder as engineSetUnitOrder,
  setUnitFireTarget as engineSetUnitFireTarget,
  setUnitRoute as engineSetUnitRoute,
  isPlayerControllable,
  serializeGameState,
  MANEUVER_MODES as ENGINE_MANEUVER_MODES,
} from "../src/turn_engine.js";
import {
  MANEUVER_MODE_LIST,
  getManeuverMode,
  formatEtaLabel,
} from "../src/maneuver_modes.js";
import {
  advanceUnitTcccForTurn,
  requestCasevac as bridgeRequestCasevac,
  getUnitTcccStatus,
} from "../src/tccc_turn_bridge.js";
import {
  buildDoctrineBattleConfig,
  createDoctrineState,
  updateDoctrineState,
  evaluateDoctrinalVictory,
} from "../src/victory.js";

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
});

export const MANEUVER_MODE_SHORT_RU = Object.freeze({
  fast: "Быстро",
  stealth: "Скрытно",
  contact: "Контакт",
  assault: "Штурм",
  withdraw: "Отход",
});

/** Действия радиального меню, отложенные до Волны C (явно помечены как недоступные). */
export const WAVE_C_PENDING_ACTIONS = Object.freeze({
  fire_jfs: "ОВгП (Волна C)",
  fire_smoke: "Дымы (Волна C)",
  def_mines: "Мины / инженерка (Волна C)",
  def_breach: "Проход / инженерка (Волна C)",
  unit_split: "Деление отряда (Волна C)",
});

// Приказы неизменённого радиального меню → тактическое действие подразделения.
const RADIAL_TO_TACTICAL_ACTION = Object.freeze({
  maneuver_assault: "assault",
  maneuver_withdraw: "withdraw",
  maneuver_contact: "recon",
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
  const zsuAnchor = { lat: 50.6025, lon: 30.1895 };
  const rfAnchor = { lat: 50.6052, lon: 30.1948 };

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
  ];

  const gameState = createGameState({
    seed: 20220224,
    turn: 1,
    turnDurationMin: 10,
    startClock: "11:00",
    season: "summer",
    playerSide: "zsu",
    scenarioName: "Гостомель · AO (MGRS)",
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

  // Приводим начальный журнал к единому формату renderBattleLog ({ time, kind, text })
  gameState.log = [
    { time: gameState.clock, kind: "система", text: "Dark Tactical Command HUD инициализирован (Волна A: turn_engine + MGRS, без гексов)." },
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
];

export function initMgrsHud() {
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
  let legendTooltip = null;
  let flashTimer = null;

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

  function showFlash(text) {
    if (!flashEl || !text) return;
    flashEl.textContent = text;
    flashEl.style.display = "block";
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      if (flashEl) flashEl.style.display = "none";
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
    state.log.push({ time: state.clock, kind, text });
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
    const lbl = q("cycleLabel");
    const list = controllableUnits();
    if (!lbl) return;
    if (!list.length) {
      lbl.textContent = "0/0";
      return;
    }
    let idx = list.findIndex((u) => u.id === state.selectedUnitId);
    if (idx < 0) idx = list.findIndex((u) => u.id === state.lastFriendlyUnitId);
    if (idx < 0) idx = 0;
    const u = list[idx];
    lbl.textContent = `${idx + 1}/${list.length} · ${u.shortName || u.name || u.id}`;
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

  function showStackPicker(hits, screenPos) {
    if (!stackPickerEl) return;
    stackPickerEl.innerHTML = `
      <div class="usp-head"><span>Выбор отряда (${hits.length})</span><button type="button" class="usp-close" aria-label="Закрыть">✕</button></div>
      ${hits.map((h) => `
        <button type="button" class="usp-row" data-pick-unit="${esc(h.unit.id)}">
          <span class="usp-dot ${h.unit.side}"></span>
          <span class="usp-body">
            <span class="usp-name">${esc(h.unit.name)}</span>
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
    const utmZone = worldPos.utm?.zone ? `${worldPos.utm.zone}${worldPos.utm.hemisphere || "N"} ` : "";
    const utmStr = Number.isFinite(eastingM) && Number.isFinite(northingM)
      ? `${utmZone}${Math.round(eastingM)}E / ${Math.round(northingM)}N`
      : "—";
    infoEl.innerHTML = `
      <button id="infoClose" type="button" aria-label="Закрыть справку">✕</button>
      <b>Точка AO · MGRS</b>
      <div>MGRS: <b>${esc(worldPos.mgrs)}</b></div>
      <div>UTM: ${esc(utmStr)}</div>
      <div>Грунт: ${esc(soil.textureRu || soil.usdaClass || "суглинок")}</div>
      <div class="muted">Координаты: ${worldPos.lat.toFixed(5)}, ${worldPos.lon.toFixed(5)}</div>
    `;
    infoEl.style.display = "block";
    infoEl.querySelector("#infoClose")?.addEventListener("click", hideMapInfo);
  }

  function hideMapInfo() {
    if (infoEl) infoEl.style.display = "none";
  }

  function setPrompt(text) {
    if (!promptPill || !promptText) return;
    if (text) {
      promptText.textContent = text;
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
    if (scrimEl) scrimEl.hidden = !openDrawer;
    q("layersBtn")?.setAttribute("aria-expanded", String(isLayers));
    q("logBtn")?.setAttribute("aria-expanded", String(isLog));
    if (isLayers) renderLayersDrawer();
    if (isLog) renderLogDrawer();
  }

  function renderLogDrawer() {
    normalizeEngineLogEntries();
    renderHistoryBox();
    cardRoster.renderBattleLog(q("logBody"), state.log, state);
  }

  function renderLayersDrawer() {
    const body = q("layersBody");
    if (!body) return;
    const flags = mapLayer.getLayerFlags();
    body.innerHTML = LAYER_META.map((item) => {
      const on = !!flags[item.key];
      return `
        <button type="button" class="tt-layer-row" data-layer-key="${item.key}" aria-pressed="${on}">
          <span class="tt-layer-txt">
            <strong>${esc(item.label)}</strong>
            <small>${esc(item.sub)}</small>
          </span>
          <span class="tt-toggle" aria-hidden="true"></span>
        </button>
      `;
    }).join("");
    body.querySelectorAll("[data-layer-key]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.layerKey;
        const cur = mapLayer.getLayerFlags();
        mapLayer.setLayerFlags({ [key]: !cur[key] });
        renderLayersDrawer();
      });
    });
  }

  function syncActiveRouteForUnit(unit) {
    if (!unit) {
      mapLayer.setActiveRoute(null);
      return;
    }
    const pts = routePointsOf(unit.route);
    if (!pts || pts.length < 2) {
      mapLayer.setActiveRoute(null);
      return;
    }
    const modeShort = MANEUVER_MODE_SHORT_RU[unit.maneuverMode || "contact"] || "Контакт";
    const etaMin = Number.isFinite(Number(unit.etaMin)) ? Number(unit.etaMin) : (unit.route?.etaMin ?? null);
    const etaTurns = Number.isFinite(Number(unit.etaTurns)) ? Number(unit.etaTurns) : (unit.route?.etaTurns ?? null);
    const etaLabel = etaMin != null
      ? `ETA ${formatEtaLabel(etaMin)}${etaTurns != null ? ` (${etaTurns} ход.)` : ""}`
      : null;
    mapLayer.setActiveRoute(pts, { side: unit.side, modeLabel: modeShort, etaLabel });
  }

  function renderUnitSheet() {
    const unit = selectedUnit();
    renderUnitCycler();
    if (!unit) {
      sheetEl.hidden = true;
      emptyEl.hidden = false;
      syncCssMetrics();
      return;
    }
    emptyEl.hidden = true;
    sheetEl.hidden = false;
    sheetEl.dataset.side = unit.side;
    sheetEl.classList.toggle("expanded", !!state.sheetExpanded);

    const summary = cardRoster.renderUnitCardSummary(unit, state);
    q("sym").innerHTML = summary.symbolHtml;
    q("name").textContent = summary.name;
    q("side").textContent = summary.sideLabel;
    const stEl = q("status");
    stEl.textContent = summary.statusLabel;
    stEl.dataset.status = summary.statusKey;
    q("bars").innerHTML = summary.barsHtml;

    const moreBtn = q("more");
    moreBtn.textContent = state.sheetExpanded ? "Свернуть ↓" : "Подробнее →";
    moreBtn.setAttribute("aria-expanded", String(!!state.sheetExpanded));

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
      });
    }
    syncCssMetrics();
  }

  function handleMedicalAction(unitId, soldierId, actionId) {
    const unit = state.units.find((u) => u.id === unitId);
    if (!unit || !checkControllable(unit)) {
      showFlash("Управление подразделениями РФ запрещено");
      return { ok: false, reason: "not_controllable" };
    }
    const patient = unit.soldiers?.find((s) => s.id === soldierId);
    if (!patient) return { ok: false, reason: "soldier_not_found" };
    const act = actionId || "tourniquet";
    const isCls = ["cls", "cls_bag", "apply_cls_bag"].includes(act);
    const provider = isCls ? (findClsProvider(unit, state) || patient) : patient;
    const res = applyTcccTreatment({
      medicOrSelf: provider,
      patient,
      actionId: act,
      rng: state.rng,
    });
    refreshSoldierMedicalState(patient);
    if (provider !== patient) refreshSoldierMedicalState(provider);
    if (isCls) {
      const bag = provider?.equipment?.clsBag;
      const left = bag ? `${bag.chargesRemaining}/${bag.maxCharges ?? 2}` : null;
      const who = provider !== patient ? `санинструктор ${provider.shortName || provider.fullName || provider.id}` : "без санинструктора";
      addLog("медицина", res?.ok
        ? `CLS (${who}) → ${patient.fullName || patient.id}: помощь оказана${left ? `, CLS bag ${left}` : ""}`
        : `CLS → ${patient.fullName || patient.id}: отказ (${res?.reason || "не выполнено"})`);
    } else {
      addLog("медицина", res?.ok
        ? `IFAK → ${patient.fullName || patient.id}: помощь оказана (${act})`
        : `IFAK → ${patient.fullName || patient.id}: отказ (${res?.reason || "не выполнено"})`);
    }
    renderAll();
    return res;
  }

  function handleRequestCasevac(unitId, soldierId, opts = {}) {
    const unit = state.units.find((u) => u.id === unitId);
    if (!unit || !checkControllable(unit)) {
      showFlash("Управление подразделениями РФ запрещено");
      return { ok: false, reason: "not_controllable" };
    }
    const res = bridgeRequestCasevac(unit, soldierId, {
      turnNumber: state.turn,
      etaMinutes: opts.etaMinutes,
    });
    if (res.ok) {
      for (const line of res.logEntries || []) addLog("эвакуация", line);
      showFlash(`CASEVAC запрошен (ETA ${res.etaMinutes} мин)`);
    } else {
      addLog("эвакуация", `CASEVAC отклонён: ${res.reason || "недоступно"}`);
    }
    renderAll();
    return res;
  }

  function selectUnit(unitId) {
    const unit = state.units.find((u) => u.id === unitId) || null;
    state.selectedUnitId = unit ? unit.id : null;
    if (unit && checkControllable(unit)) {
      state.lastFriendlyUnitId = unit.id;
    }
    if (unit) {
      state.activeMgrs = unit.mgrs;
      state.activeSoilLabel = unit.soilLabel;
    }
    syncActiveRouteForUnit(unit);
    if (unit && unit.fireTargetId) {
      const target = state.units.find((o) => o.id === unit.fireTargetId);
      if (target?.position && unit.position) {
        const los = computeLineOfSight({ observer: unit.position, target: target.position });
        mapLayer.setLosRay({ from: unit.position, to: target.position, clear: !!los.clear });
      }
    }
    renderAll();
  }

  function setManeuverMode(unitId, mode) {
    const unit = state.units.find((u) => u.id === unitId);
    if (!unit) return { ok: false, error: "Подразделение не найдено" };
    if (!checkControllable(unit)) {
      showFlash("Управление отрядами РФ запрещено");
      return { ok: false, error: "Управление отрядами РФ запрещено" };
    }
    if (!ENGINE_MANEUVER_MODES[mode]) {
      return { ok: false, error: "Неизвестный режим манёвра: " + mode };
    }
    const res = engineSetUnitOrder(state, unitId, { maneuverMode: mode });
    normalizeEngineLogEntries();
    if (res.ok) {
      syncActiveRouteForUnit(unit);
      renderAll();
    }
    return res;
  }

  function beginFireTargetSelection(unitId) {
    const unit = state.units.find((u) => u.id === unitId) || selectedUnit();
    if (!unit || !checkControllable(unit)) {
      showFlash("Управление отрядами РФ запрещено");
      return null;
    }
    selectUnit(unit.id);
    toggleSheetExpanded(false);
    state.pendingAction = { type: "fire_target", unitId: unit.id };
    setPrompt(`${unit.shortName || unit.name}: выберите цель огня (тап по отряду РФ)`);
    renderAll();
    return unit;
  }

  function setFireTarget(unitId, targetUnitId) {
    const unit = state.units.find((u) => u.id === unitId);
    if (!unit) return { ok: false, error: "Подразделение не найдено" };
    if (!checkControllable(unit)) {
      showFlash("Управление отрядами РФ запрещено");
      return { ok: false, error: "Управление отрядами РФ запрещено" };
    }
    const res = engineSetUnitFireTarget(state, unitId, targetUnitId);
    normalizeEngineLogEntries();
    if (res.ok) {
      if (state.pendingAction?.type === "fire_target" && state.pendingAction.unitId === unit.id) {
        state.pendingAction = null;
        setPrompt(null);
      }
      if (targetUnitId) {
        const target = state.units.find((o) => o.id === targetUnitId);
        if (target?.position && unit.position) {
          const los = computeLineOfSight({ observer: unit.position, target: target.position });
          mapLayer.setLosRay({ from: unit.position, to: target.position, clear: !!los.clear });
        }
      } else {
        mapLayer.setLosRay(null);
      }
      renderAll();
    }
    return res;
  }

  function setUnitRoute(unitId, points, opts = {}) {
    const unit = state.units.find((u) => u.id === unitId);
    if (!unit) return null;
    if (!checkControllable(unit)) {
      showFlash("Управление отрядами РФ запрещено");
      return null;
    }
    const pts = Array.isArray(points)
      ? points.filter((p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lon)).map((p) => ({
          lat: p.lat,
          lon: p.lon,
          mgrs: p.mgrs || latLonToMgrs(p.lat, p.lon, 1),
        }))
      : null;
    if (!pts || pts.length === 0) {
      unit.route = null;
      unit.etaMin = null;
      unit.etaTurns = null;
      mapLayer.setActiveRoute(null);
      mapLayer.setLosRay(null);
      renderAll();
      return unit;
    }
    const mode = opts.maneuverMode || opts.mode || unit.maneuverMode || "contact";
    const res = engineSetUnitRoute(state, unitId, pts, { maneuverMode: mode });
    normalizeEngineLogEntries();
    if (!res.ok) {
      showFlash(res.error || "Маршрут невозможен");
      renderAll();
      return null;
    }
    syncActiveRouteForUnit(unit);
    if (opts.computeLos !== false && unit.route?.points?.length >= 2) {
      const dest = unit.route.points[unit.route.points.length - 1];
      const los = computeLineOfSight({
        observer: { lat: unit.position.lat, lon: unit.position.lon },
        target: { lat: dest.lat, lon: dest.lon },
      });
      mapLayer.setLosRay({ from: unit.position, to: dest, clear: !!los.clear });
    }
    renderAll();
    return unit;
  }

  function toggleSheetExpanded(force) {
    state.sheetExpanded = typeof force === "boolean" ? force : !state.sheetExpanded;
    renderUnitSheet();
  }

  function defaultBearingForUnit(unit) {
    if (!unit?.position) return 90;
    const enemies = state.units.filter((o) => o && o.side !== unit.side && o.position);
    if (!enemies.length) return 90;
    let nearest = enemies[0];
    let bestD = distanceMeters(unit.position, nearest.position);
    for (let i = 1; i < enemies.length; i++) {
      const d = distanceMeters(unit.position, enemies[i].position);
      if (d < bestD) { bestD = d; nearest = enemies[i]; }
    }
    return normalizeBearingDeg(azimuthDeg(unit.position, nearest.position), 90);
  }

  function beginAmbushOrientation(unitId) {
    const unit = state.units.find((u) => u.id === unitId) || selectedUnit();
    if (!unit || !checkControllable(unit)) return null;
    unit.tacticalAction = "ambush";
    if (!Number.isFinite(Number(unit.sectorBearingDeg))) {
      unit.sectorBearingDeg = defaultBearingForUnit(unit);
    }
    unit.sectorArcDeg = clampSectorArcDeg(unit.sectorArcDeg, DEFAULT_SECTOR_ARC_DEG);
    state.pendingAction = { type: "orient_ambush", unitId: unit.id };
    setPrompt(`Тап по карте: направление засады (${Math.round(unit.sectorArcDeg)}°)`);
    renderAll();
    return unit;
  }

  function beginObservationOrientation(unitId) {
    const unit = state.units.find((u) => u.id === unitId) || selectedUnit();
    if (!unit || !checkControllable(unit)) return null;
    const arcDeg = clampSectorArcDeg(unit.observationSector?.arcDeg, DEFAULT_SECTOR_ARC_DEG);
    state.pendingAction = { type: "orient_observation", unitId: unit.id };
    setPrompt(`Тап по карте: сектор наблюдения (${Math.round(arcDeg)}°)`);
    renderAll();
    return unit;
  }

  function setUnitAmbushSector(unitId, opts = {}) {
    const unit = state.units.find((u) => u.id === unitId);
    if (!unit || !checkControllable(unit)) return null;
    unit.tacticalAction = "ambush";
    const curBearing = Number.isFinite(Number(unit.sectorBearingDeg))
      ? Number(unit.sectorBearingDeg)
      : defaultBearingForUnit(unit);
    unit.sectorBearingDeg = normalizeBearingDeg(
      opts.bearingDeg !== undefined ? opts.bearingDeg : curBearing,
      curBearing
    );
    unit.sectorArcDeg = clampSectorArcDeg(
      opts.arcDeg !== undefined ? opts.arcDeg : unit.sectorArcDeg,
      DEFAULT_SECTOR_ARC_DEG
    );
    renderAll();
    return unit;
  }

  function setUnitObservationSector(unitId, spec) {
    const unit = state.units.find((u) => u.id === unitId);
    if (!unit || !checkControllable(unit)) return null;
    if (spec === null) {
      unit.observationSector = null;
      if (state.pendingAction?.type === "orient_observation" && state.pendingAction.unitId === unit.id) {
        state.pendingAction = null;
        setPrompt(null);
      }
      renderAll();
      return unit;
    }
    const prev = unit.observationSector && typeof unit.observationSector === "object" ? unit.observationSector : {};
    const fallbackBearing = Number.isFinite(Number(prev.bearingDeg))
      ? Number(prev.bearingDeg)
      : defaultBearingForUnit(unit);
    unit.observationSector = {
      bearingDeg: normalizeBearingDeg(
        spec?.bearingDeg !== undefined ? spec.bearingDeg : fallbackBearing,
        fallbackBearing
      ),
      arcDeg: clampSectorArcDeg(
        spec?.arcDeg !== undefined ? spec.arcDeg : prev.arcDeg,
        DEFAULT_SECTOR_ARC_DEG
      ),
      rangeM: clampObservationRangeM(
        spec?.rangeM !== undefined ? spec.rangeM : prev.rangeM,
        DEFAULT_OBSERVATION_RANGE_M
      ),
    };
    renderAll();
    return unit;
  }

  function setUnitTacticalAction(unitId, action, opts = {}) {
    const unit = state.units.find((u) => u.id === unitId);
    if (!unit || !checkControllable(unit)) return null;
    if (action !== null && !TACTICAL_ACTIONS.includes(action)) return null;
    unit.tacticalAction = action;
    if (action === null) {
      if (unit.order && typeof unit.order === "object") unit.order.tacticalAction = null;
      if (!unit.route && !unit.fireTargetId) unit.order = null;
      if (state.pendingAction && state.pendingAction.unitId === unit.id) {
        state.pendingAction = null;
        setPrompt(null);
      }
      renderAll();
      return unit;
    }
    engineSetUnitOrder(state, unitId, { tacticalAction: action });
    normalizeEngineLogEntries();
    if (action === "ambush") {
      const curBearing = Number.isFinite(Number(unit.sectorBearingDeg))
        ? Number(unit.sectorBearingDeg)
        : defaultBearingForUnit(unit);
      unit.sectorBearingDeg = normalizeBearingDeg(
        opts.bearingDeg !== undefined ? opts.bearingDeg : curBearing,
        curBearing
      );
      unit.sectorArcDeg = clampSectorArcDeg(
        opts.arcDeg !== undefined ? opts.arcDeg : unit.sectorArcDeg,
        DEFAULT_SECTOR_ARC_DEG
      );
      if (opts.promptOrient) {
        state.pendingAction = { type: "orient_ambush", unitId: unit.id };
        setPrompt(`Тап по карте: направление засады (${Math.round(unit.sectorArcDeg)}°)`);
      }
    } else if (action === "recon") {
      if (!unit.observationSector || opts.bearingDeg !== undefined || opts.arcDeg !== undefined || opts.rangeM !== undefined) {
        const prev = unit.observationSector && typeof unit.observationSector === "object" ? unit.observationSector : {};
        const fallbackBearing = Number.isFinite(Number(prev.bearingDeg))
          ? Number(prev.bearingDeg)
          : defaultBearingForUnit(unit);
        unit.observationSector = {
          bearingDeg: normalizeBearingDeg(
            opts.bearingDeg !== undefined ? opts.bearingDeg : fallbackBearing,
            fallbackBearing
          ),
          arcDeg: clampSectorArcDeg(
            opts.arcDeg !== undefined ? opts.arcDeg : prev.arcDeg,
            DEFAULT_SECTOR_ARC_DEG
          ),
          rangeM: clampObservationRangeM(
            opts.rangeM !== undefined ? opts.rangeM : prev.rangeM,
            DEFAULT_OBSERVATION_RANGE_M
          ),
        };
      }
      if (opts.promptOrient) {
        state.pendingAction = { type: "orient_observation", unitId: unit.id };
        setPrompt(`Тап по карте: сектор наблюдения (${Math.round(unit.observationSector.arcDeg)}°)`);
      }
    }
    renderAll();
    return unit;
  }

  /** Пометка пунктов Волны C в DOM неизменённого ui/radial_menu.js. */
  function annotateWaveCRadialItems() {
    const host = document.getElementById("radialMenuHost");
    if (!host) return;
    for (const [id, label] of Object.entries(WAVE_C_PENDING_ACTIONS)) {
      const node = host.querySelector(`[data-radial-id="${id}"]`);
      if (node) {
        node.classList.add("radial-wave-c-disabled");
        node.setAttribute("data-wave-pending", "C");
        node.setAttribute("aria-disabled", "true");
        node.setAttribute("title", `${label} — недоступно до Волны C`);
      }
    }
  }

  const radial = createRadialMenu({
    renderActionIcon(item, u) {
      const actionKey = RADIAL_TO_TACTICAL_ACTION[item?.id];
      if (!actionKey) return null;
      try {
        return renderActionSvg(actionKey, {
          size: item.isOuter ? 22 : 24,
          side: u?.side || selectedUnit()?.side || "zsu",
          halo: true,
        });
      } catch (_) {
        return null;
      }
    },
    onAction(item, u) {
      const actionId = typeof item === "string" ? item : (item?.id || "");
      const unit = u || selectedUnit();
      if (!unit) return;
      if (!checkControllable(unit)) {
        showFlash("Управление отрядами РФ запрещено");
        return;
      }
      if (WAVE_C_PENDING_ACTIONS[actionId]) {
        const msg = `${WAVE_C_PENDING_ACTIONS[actionId]}: функция появится в Волне C.`;
        addLog("система", msg);
        showFlash(msg);
        return;
      }
      if (actionId === "unit_info") {
        toggleSheetExpanded(true);
        return;
      }
      if (actionId === "unit_cancel") {
        unit.tacticalAction = null;
        unit.route = null;
        unit.etaMin = null;
        unit.etaTurns = null;
        unit.fireTargetId = null;
        unit.order = null;
        state.pendingAction = null;
        setPrompt(null);
        mapLayer.setActiveRoute(null);
        mapLayer.setLosRay(null);
        addLog("приказ", `${unit.name}: сброс активного приказа, маршрута и цели огня.`);
        renderAll();
        return;
      }
      if (actionId === "unit_front") {
        beginObservationOrientation(unit.id);
        return;
      }
      if (actionId === "fire_target") {
        beginFireTargetSelection(unit.id);
        return;
      }
      const modeFromRadial = RADIAL_TO_MANEUVER_MODE[actionId];
      if (modeFromRadial) {
        setManeuverMode(unit.id, modeFromRadial);
        const tactical = RADIAL_TO_TACTICAL_ACTION[actionId];
        if (tactical) setUnitTacticalAction(unit.id, tactical);
        state.pendingAction = { type: "move", actionId, maneuverMode: modeFromRadial, label: item?.label || "Манёвр", unitId: unit.id };
        setPrompt(`${item?.prompt || "Выберите точку маршрута"} (${MANEUVER_MODE_SHORT_RU[modeFromRadial]}) — коснитесь карты`);
        renderAll();
        return;
      }
      const tactical = RADIAL_TO_TACTICAL_ACTION[actionId];
      if (tactical === "ambush") {
        setUnitTacticalAction(unit.id, "ambush", { promptOrient: true });
        addLog("приказ", `${unit.name}: ${item?.label || actionId} → Засада (выберите направление на карте).`);
        return;
      }
      if (tactical) {
        setUnitTacticalAction(unit.id, tactical);
        addLog("приказ", `${unit.name}: ${item?.label || actionId} → ${TACTICAL_ACTION_LABELS_RU[tactical]}`);
        renderAll();
        return;
      }
      addLog("приказ", `${unit.name}: ${item?.label || actionId}`);
    },
    onClose() {},
  });

  // Следим за перерисовкой внешнего кольца радиального меню для пометки пунктов Волны C.
  if (typeof MutationObserver !== "undefined") {
    const radHost = document.getElementById("radialMenuHost");
    if (radHost) {
      new MutationObserver(() => annotateWaveCRadialItems()).observe(radHost, { childList: true, subtree: true });
      radHost.addEventListener("click", () => annotateWaveCRadialItems());
    }
  }

  const RADIAL_SYNTHETIC_CLICK_GUARD_MS = 450;
  let lastRadialOpenedAt = 0;
  let lastRadialOpenPos = null;

  // Защита мобильного тапа: повторный тап по отряду на pointerup открывает меню,
  // а прилетающий следом синтетический click по #radialMenuBackdrop не должен его закрывать.
  document.addEventListener("click", (ev) => {
    if (!radial.isOpen()) return;
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const dt = now - lastRadialOpenedAt;
    if (dt < 0 || dt > RADIAL_SYNTHETIC_CLICK_GUARD_MS) return;
    const backdrop = document.getElementById("radialMenuBackdrop");
    if (!backdrop) return;
    const target = ev.target;
    const isBackdrop = target === backdrop;
    const inSector = Boolean(
      target && typeof target.closest === "function" &&
      target.closest("#radialMenuHost g[data-id], #radialMenuHost .radial-sector")
    );
    const nearOpenPos = lastRadialOpenPos && Number.isFinite(ev.clientX) && Number.isFinite(ev.clientY)
      ? Math.hypot(ev.clientX - lastRadialOpenPos.x, ev.clientY - lastRadialOpenPos.y) <= 36
      : false;
    if (isBackdrop || (nearOpenPos && !inSector)) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      ev.stopPropagation();
    }
  }, { capture: true });

  function openRadialForUnit(unitId, screenPos) {
    const unit = state.units.find((u) => u.id === unitId) || selectedUnit();
    if (!unit) return false;
    if (!checkControllable(unit)) {
      showFlash("Управление отрядами РФ запрещено");
      addLog("система", `${unit.name}: управление отрядами противника запрещено.`);
      return false;
    }
    if (legendTooltip) legendTooltip.hide();
    selectUnit(unit.id);
    const vp = mapLayer.getViewport();
    const pt = screenPos || vp.worldToScreen(unit.position.lat, unit.position.lon);
    lastRadialOpenedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
    lastRadialOpenPos = { x: pt.x, y: pt.y };
    radial.open(unit, pt.x, pt.y);
    annotateWaveCRadialItems();
    return true;
  }

  const mapLayer = createMgrsMapLayer(canvas, {
    symbolsLayer,
    onMapTap({ worldPos, screenPos, hitUnits }) {
      lastCursorWorld = worldPos;
      hideStackPicker();
      if (legendTooltip) legendTooltip.hide();

      if (state.pendingAction && state.pendingAction.type === "fire_target") {
        const shooter = state.units.find((u) => u.id === state.pendingAction.unitId) || selectedUnit();
        const enemyHit = hitUnits.find((h) => h.unit && !checkControllable(h.unit));
        if (shooter && enemyHit) {
          const res = setFireTarget(shooter.id, enemyHit.unit.id);
          if (res.ok) showFlash(`Цель огня: ${enemyHit.unit.shortName || enemyHit.unit.name}`);
          else showFlash(res.error || "Не удалось назначить цель");
          return;
        }
        showFlash("Коснитесь отряда противника (РФ) для назначения цели огня");
        return;
      }

      if (state.pendingAction && state.pendingAction.type === "orient_ambush") {
        const unit = state.units.find((u) => u.id === state.pendingAction.unitId) || selectedUnit();
        if (unit && unit.position) {
          const bearing = normalizeBearingDeg(azimuthDeg(unit.position, worldPos), defaultBearingForUnit(unit));
          setUnitAmbushSector(unit.id, { bearingDeg: bearing });
          addLog("приказ", `${unit.name}: сектор засады ориентирован на ${Math.round(unit.sectorBearingDeg)}° (дуга ${Math.round(unit.sectorArcDeg)}°).`);
        }
        state.pendingAction = null;
        setPrompt(null);
        return;
      }

      if (state.pendingAction && state.pendingAction.type === "orient_observation") {
        const unit = state.units.find((u) => u.id === state.pendingAction.unitId) || selectedUnit();
        if (unit && unit.position) {
          const bearing = normalizeBearingDeg(azimuthDeg(unit.position, worldPos), defaultBearingForUnit(unit));
          const distM = clampObservationRangeM(distanceMeters(unit.position, worldPos), DEFAULT_OBSERVATION_RANGE_M);
          setUnitObservationSector(unit.id, { bearingDeg: bearing, rangeM: distM });
          addLog("приказ", `${unit.name}: сектор наблюдения → ${Math.round(unit.observationSector.bearingDeg)}°, дуга ${Math.round(unit.observationSector.arcDeg)}°, дальность ${unit.observationSector.rangeM} м.`);
        }
        state.pendingAction = null;
        setPrompt(null);
        return;
      }

      if (state.pendingAction && state.pendingAction.type === "move") {
        const unit = state.units.find((u) => u.id === state.pendingAction.unitId) || selectedUnit();
        const mode = state.pendingAction.maneuverMode || unit?.maneuverMode || "contact";
        if (unit) {
          const ok = setUnitRoute(unit.id, [{ lat: worldPos.lat, lon: worldPos.lon, mgrs: worldPos.mgrs }], { maneuverMode: mode });
          if (ok && unit.etaMin != null) {
            showFlash(`Маршрут (${MANEUVER_MODE_SHORT_RU[mode]}): ETA ≈ ${Math.round(unit.etaMin)} мин`);
          }
        }
        state.pendingAction = null;
        setPrompt(null);
        return;
      }

      if (hitUnits.length === 1) {
        const hit = hitUnits[0].unit;
        if (!checkControllable(hit)) {
          // Строгий запрет управления РФ: только просмотр разведданных (без радиального меню).
          selectUnit(hit.id);
          hideMapInfo();
          return;
        }
        if (state.selectedUnitId === hit.id) {
          openRadialForUnit(hit.id, screenPos);
        } else {
          selectUnit(hit.id);
        }
        hideMapInfo();
        return;
      }
      if (hitUnits.length > 1) {
        showStackPicker(hitUnits, screenPos);
        return;
      }

      state.activeMgrs = worldPos.mgrs;
      state.activeSoilLabel = worldPos.soil?.textureRu || worldPos.soil?.usdaClass || "суглинок";
      showMapInfo(worldPos);
      cardRoster.renderHeaderTelemetry({ root, state, viewport: mapLayer.getViewport(), cursorWorld: worldPos });
    },
    onLongPress({ screenPos, hitUnits, pointerType }) {
      if (pointerType === "touch" || pointerType === "pen") return;
      if (legendTooltip && legendTooltip.isVisible()) return;
      if (hitUnits.length > 0 && checkControllable(hitUnits[0].unit)) {
        openRadialForUnit(hitUnits[0].unit.id, screenPos);
      }
    },
    onViewportChange(vp) {
      if (zoomValEl) zoomValEl.textContent = "z" + vp.zoom;
      cardRoster.renderHeaderTelemetry({ root, state, viewport: vp, cursorWorld: lastCursorWorld });
    },
  });

  function renderVictoryBanner() {
    if (!victoryBanner) return;
    const vs = state.victoryStatus;
    if (!vs || vs.status !== "finished" || !vs.result) {
      victoryBanner.hidden = true;
      return;
    }
    const textEl = q("victoryText");
    const winnerRu = vs.result.winner === "zsu" ? "Победа ЗСУ" : vs.result.winner === "rf" ? "Победа РФ" : "Бой завершён";
    const reason = vs.result.reasonRu || vs.result.labelRu || "";
    if (textEl) textEl.textContent = `${winnerRu}${reason ? " · " + reason : ""} (ЗСУ ${vs.victoryPoints?.zsu ?? 0} : РФ ${vs.victoryPoints?.rf ?? 0})`;
    victoryBanner.hidden = false;
  }

  function renderAll() {
    const vp = mapLayer.getViewport();
    if (zoomValEl) zoomValEl.textContent = "z" + vp.zoom;
    normalizeEngineLogEntries();
    cardRoster.renderHeaderTelemetry({ root, state, viewport: vp, cursorWorld: lastCursorWorld });
    renderUnitSheet();
    renderVictoryBanner();
    mapLayer.render(state);
  }

  // Предходовая сводка (Pre-turn summary)
  function openPreTurnSummary() {
    if (!preTurnModal) {
      advanceTurn();
      return;
    }
    const titleEl = q("preTurnTitle");
    const bodyEl = q("preTurnBody");
    const friendly = controllableUnits();
    let orderedCount = 0;
    let idleCount = 0;
    const rowsHtml = friendly.map((u) => {
      const hasOrder = cardRoster.unitHasActiveOrder(u);
      if (hasOrder) orderedCount++; else idleCount++;
      const parts = [];
      const modeLabel = MANEUVER_MODE_SHORT_RU[u.maneuverMode || "contact"] || "Контакт";
      if (routePointsOf(u.route)) {
        const rem = Math.round(u.route?.remainingM ?? u.route?.totalM ?? 0);
        const eta = u.etaMin != null ? `, ETA ≈ ${Math.round(u.etaMin)} мин` : "";
        parts.push(`Маршрут (${modeLabel}, ${rem} м${eta})`);
      }
      if (u.fireTargetId) {
        const tgt = state.units.find((o) => o.id === u.fireTargetId);
        parts.push(`Огонь → ${tgt ? (tgt.shortName || tgt.name) : u.fireTargetId}`);
      }
      if (u.tacticalAction) {
        parts.push(`Задача: ${TACTICAL_ACTION_LABELS_RU[u.tacticalAction] || u.tacticalAction}`);
      }
      if (u.observationSector) {
        parts.push(`Наблюдение ${Math.round(u.observationSector.bearingDeg)}°`);
      }
      const tccc = getUnitTcccStatus(u);
      const activeCas = (tccc.casualties || []).filter((c) => c.alive && !c.evacuated);
      if (activeCas.length) {
        const cv = activeCas.filter((c) => c.casevac?.status === "requested").length;
        parts.push(`Раненых: ${activeCas.length}${cv ? ` (CASEVAC: ${cv})` : ""}`);
      }
      const desc = parts.length ? parts.join(" · ") : "Без приказа (удержание позиции)";
      return `<div class="tt-preturn-row${hasOrder ? "" : " is-idle"}" data-preturn-unit="${esc(u.id)}"><strong>${esc(u.name)}</strong><small>${esc(desc)}</small></div>`;
    }).join("");

    if (titleEl) titleEl.textContent = `Сводка перед ходом ${state.turn} → ${state.turn + 1}`;
    if (bodyEl) {
      bodyEl.innerHTML = `
        <div class="tt-preturn-summary-note">
          Приказы: <b>${orderedCount}/${friendly.length}</b> · Без приказа: <b>${idleCount}</b> · Длительность хода: <b>${state.turnDurationMin} мин</b>
        </div>
        ${rowsHtml}
      `;
    }
    preTurnModal.hidden = false;
  }

  function closePreTurnSummary() {
    if (preTurnModal) preTurnModal.hidden = true;
  }

  // Привязка кнопок HUD
  q("layersBtn")?.addEventListener("click", () => setDrawer("layers"));
  q("logBtn")?.addEventListener("click", () => setDrawer("log"));
  q("closeLayers")?.addEventListener("click", () => setDrawer(null));
  q("closeLog")?.addEventListener("click", () => setDrawer(null));
  scrimEl?.addEventListener("click", () => setDrawer(null));
  q("handle")?.addEventListener("click", () => toggleSheetExpanded());
  q("more")?.addEventListener("click", () => toggleSheetExpanded());
  q("menu")?.addEventListener("click", () => setDrawer("layers"));
  q("cyclePrev")?.addEventListener("click", () => cycleFriendlyUnit(-1));
  q("cycleNext")?.addEventListener("click", () => cycleFriendlyUnit(1));
  q("cancelEndTurn")?.addEventListener("click", () => closePreTurnSummary());
  q("cancelEndTurnBtn")?.addEventListener("click", () => closePreTurnSummary());
  q("confirmEndTurn")?.addEventListener("click", () => {
    closePreTurnSummary();
    advanceTurn();
  });
  q("victoryClose")?.addEventListener("click", () => {
    if (victoryBanner) victoryBanner.hidden = true;
  });

  // P2: Легенда-тултип (наведение на десктопе, долгий тап >=450 мс на мобильном)
  legendTooltip = createLegendTooltip({
    canvas,
    root: document.body,
    longPressMs: 450,
    hoverDelayMs: 180,
    moveThresholdPx: 10,
    layerButtonSelector: `${DEFAULT_LAYER_BUTTON_SELECTOR}, [data-tt="layersBtn"]`,
    getUnitAtPoint(canvasX, canvasY, meta) {
      if (radial.isOpen() || openDrawer || (preTurnModal && !preTurnModal.hidden)) return null;
      const radius = (meta?.pointerType === "touch" || meta?.pointerType === "pen") ? 28 : 22;
      const hits = symbolsLayer.hitTestSymbols(canvasX, canvasY, state.units || [], mapLayer.getViewport(), radius);
      return Array.isArray(hits) && hits.length ? hits[0] : null;
    },
    getLayerFlags() {
      return mapLayer.getLayerFlags();
    },
  });

  // P0: Сохранение партии с историей ходов (localStorage + JSON export/import + rewind)
  function getStorage() {
    try { return typeof window !== "undefined" ? window.localStorage : null; } catch { return null; }
  }

  function snapshotPayload() {
    const snap = serializeGameState(state);
    if (state.rng && typeof state.rng.getState === "function") {
      snap.rngState = state.rng.getState();
    }
    return snap;
  }

  function persistHistory() {
    const storage = getStorage();
    if (!storage || !historyStore) return;
    try { saveToStorage(historyStore, storage, DEFAULT_STORAGE_KEY); } catch {}
  }

  function applySnapshotState(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return;
    const savedRng = snapshot.rngState;
    for (const k of Object.keys(state)) {
      if (k === "rng") continue;
      delete state[k];
    }
    Object.assign(state, snapshot);
    if (savedRng && typeof savedRng.seed === "number") {
      state.rng = createRng(savedRng.seed, savedRng.state, savedRng.calls);
    } else {
      state.rng = createRng(state.seed ?? 20220224);
    }
    state.pendingAction = null;
    setPrompt(null);
    closePreTurnSummary();
    if (radial.isOpen()) radial.close();
    hideStackPicker();
    hideMapInfo();
    const sel = selectedUnit() || controllableUnits()[0] || state.units?.[0] || null;
    state.selectedUnitId = sel ? sel.id : null;
    if (sel && checkControllable(sel)) state.lastFriendlyUnitId = sel.id;
    syncActiveRouteForUnit(sel);
    mapLayer.setLosRay(null);
    renderAll();
    if (openDrawer === "log") renderLogDrawer();
  }

  function triggerJsonDownload(filename, jsonText) {
    if (typeof document === "undefined" || typeof Blob === "undefined") return;
    const blob = new Blob([jsonText], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch {} }, 1000);
  }

  function historyListTurns() {
    return historyStore ? listTurns(historyStore) : [];
  }

  function historyRewindToTurn(turnNumber, opts) {
    const snap = rewindToTurn(historyStore, turnNumber, opts);
    applySnapshotState(snap);
    persistHistory();
    return snap;
  }

  function historyExportSaveJson() {
    return exportSaveJson(historyStore);
  }

  function historyImportSaveJson(jsonText) {
    const imported = importSaveJson(jsonText);
    historyStore = imported;
    const snap = rewindToTurn(historyStore, historyStore.currentTurn);
    applySnapshotState(snap);
    persistHistory();
    return historyListTurns();
  }

  function resetCampaign() {
    const storage = getStorage();
    try { storage?.removeItem(DEFAULT_STORAGE_KEY); } catch {}
    const fresh = buildInitialState();
    const snap0 = serializeGameState(fresh);
    if (fresh.rng && typeof fresh.rng.getState === "function") snap0.rngState = fresh.rng.getState();
    historyStore = createHistoryStore(snap0, { seed: 20220224, summary: "Старт партии" });
    const snap = rewindToTurn(historyStore, historyStore.currentTurn);
    applySnapshotState(snap);
    persistHistory();
    return historyListTurns();
  }

  function renderHistoryBox() {
    const host = q("historyBox");
    if (!host || !historyStore) return;
    const turns = historyListTurns();
    host.innerHTML = `
      <div class="tt-history-head">
        <span class="tt-history-title">История и сохранение</span>
        <span class="tt-history-count">Ходов: ${turns.length}</span>
      </div>
      <div class="tt-history-actions">
        <button type="button" class="tt-history-btn primary" data-history-action="export">Сохранить JSON</button>
        <button type="button" class="tt-history-btn" data-history-action="import">Загрузить JSON</button>
        <button type="button" class="tt-history-btn danger" data-history-action="reset">Новая партия</button>
        <input type="file" accept=".json,application/json" hidden data-history-file>
      </div>
      <div class="tt-history-list" role="list">
        ${turns.map((t) => `
          <div class="tt-history-row${t.isCurrent ? " is-current" : ""}" role="listitem" data-history-turn="${t.turn}">
            <div class="tt-history-row-meta">
              <strong>Ход ${t.turn}${t.simTime ? " · " + esc(t.simTime) : ""}</strong>
              <small>ЗСУ ${t.zsuReady} · РФ ${t.rfReady}${t.summary ? " · " + esc(t.summary) : ""}</small>
            </div>
            <button type="button" class="tt-history-rewind" data-rewind-turn="${t.turn}"${t.isCurrent ? " disabled" : ""}>${t.isCurrent ? "Текущий" : "Откатить"}</button>
          </div>
        `).join("")}
      </div>
    `;

    const fileInput = host.querySelector("[data-history-file]");
    host.querySelector('[data-history-action="export"]')?.addEventListener("click", () => {
      const json = historyExportSaveJson();
      triggerJsonDownload(`frago-mgrs-turn-${state.turn}.json`, json);
      addLog("система", `Сохранение экспортировано в JSON (ходов: ${turns.length}).`);
    });
    host.querySelector('[data-history-action="import"]')?.addEventListener("click", () => {
      fileInput?.click();
    });
    fileInput?.addEventListener("change", () => {
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          historyImportSaveJson(String(reader.result || ""));
          addLog("система", `Загружено сохранение: ход ${state.turn} (${state.clock}).`);
        } catch (err) {
          addLog("система", `Ошибка загрузки JSON: ${err?.message || "некорректный файл"}.`);
        }
      };
      reader.readAsText(file);
      fileInput.value = "";
    });
    host.querySelector('[data-history-action="reset"]')?.addEventListener("click", () => {
      resetCampaign();
    });
    host.querySelectorAll("[data-rewind-turn]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const tn = Number(btn.dataset.rewindTurn);
        if (Number.isFinite(tn)) historyRewindToTurn(tn);
      });
    });
  }

  /**
   * Реальное разрешение хода Волны A через src/turn_engine.js + src/tccc_turn_bridge.js + src/victory.js.
   */
  function advanceTurn(options = {}) {
    const resolvingTurn = state.turn;

    // Сохраняем состояние моста TCCC (casevac + pre-turn casualty), чтобы turn_engine.phaseTccc не перезаписал очередь CASEVAC
    // и не было двойного начисления кровопотери.
    const savedBridgeBySoldier = new Map();
    for (const u of state.units || []) {
      for (const s of u.soldiers || []) {
        if (!s) continue;
        if (s.tccc && (s.tccc.casevac || s.tccc.casualty)) {
          savedBridgeBySoldier.set(s.id, {
            casevac: s.tccc.casevac ? JSON.parse(JSON.stringify(s.tccc.casevac)) : null,
            casualty: s.tccc.casualty ? JSON.parse(JSON.stringify(s.tccc.casualty)) : null,
          });
        }
      }
    }

    const report = engineResolveTurn(state, { returnFire: true, ...options });
    normalizeEngineLogEntries();

    // Подключаем таймлайн TCCC (золотой час, CASEVAC ETA, русскоязычные записи моста).
    const tcccBridgeReports = [];
    for (const u of state.units || []) {
      for (const s of u.soldiers || []) {
        if (!s) continue;
        const prev = savedBridgeBySoldier.get(s.id);
        if (prev) {
          if (!s.tccc || typeof s.tccc !== "object") s.tccc = {};
          if (prev.casualty) s.tccc.casualty = prev.casualty;
          if (prev.casevac) s.tccc.casevac = prev.casevac;
        }
      }
      const tr = advanceUnitTcccForTurn(u, {
        turnMinutes: state.turnDurationMin,
        rng: state.rng,
        turnNumber: resolvingTurn,
      });
      tcccBridgeReports.push(tr);
      for (const line of tr.logEntries || []) {
        addLog("медицина", line);
      }
    }

    // Обновляем грунт/MGRS для всех отрядов после реального движения.
    for (const u of state.units || []) {
      if (u.position) {
        const soil = getSoilAtLatLon(u.position.lat, u.position.lon);
        u.soilLabel = soil?.textureRu || soil?.usdaClass || u.soilLabel || "суглинок";
      }
    }
    const sel = selectedUnit();
    if (sel) {
      state.activeMgrs = sel.mgrs;
      state.activeSoilLabel = sel.soilLabel;
    }
    syncActiveRouteForUnit(sel);
    if (!sel?.fireTargetId) mapLayer.setLosRay(null);

    // Оценка доктринальной победы/поражения.
    try {
      if (state.doctrineConfig) {
        updateDoctrineState(state, state.doctrineConfig);
        state.victoryStatus = evaluateDoctrinalVictory(state, state.doctrineConfig, state.initialUnitsSnapshot || []);
        if (state.victoryStatus?.status === "finished" && state.victoryStatus.result) {
          const w = state.victoryStatus.result.winner === "zsu" ? "ЗСУ" : state.victoryStatus.result.winner === "rf" ? "РФ" : "Ничья";
          addLog("ход", `Итог боя: ${w} — ${state.victoryStatus.result.reasonRu || state.victoryStatus.result.labelRu || "условие выполнено"}.`);
        }
      }
    } catch (_) {
      // не прерываем ход при отсутствии опциональной геометрии зон
    }

    state.phaseLabel = "Планирование: ЗСУ";
    recordTurnSnapshot(historyStore, snapshotPayload(), `Ход ${state.turn} (${state.clock})`);
    persistHistory();
    renderAll();
    if (openDrawer === "log") renderLogDrawer();
    return { ...report, tcccBridgeReports, victoryStatus: state.victoryStatus };
  }

  q("endBtn")?.addEventListener("click", () => openPreTurnSummary());

  document.getElementById("tacZoomIn")?.addEventListener("click", () => mapLayer.zoomIn());
  document.getElementById("tacZoomOut")?.addEventListener("click", () => mapLayer.zoomOut());
  document.getElementById("tacBtnCenter")?.addEventListener("click", () => {
    const u = selectedUnit();
    if (u) mapLayer.centerOn(u.position.lat, u.position.lon);
    else mapLayer.resetView();
  });
  promptCancel?.addEventListener("click", () => {
    state.pendingAction = null;
    setPrompt(null);
  });

  window.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      if (preTurnModal && !preTurnModal.hidden) closePreTurnSummary();
      else if (legendTooltip && legendTooltip.isVisible()) legendTooltip.hide();
      else if (radial.isOpen()) radial.close();
      else if (openDrawer) setDrawer(null);
      else if (state.pendingAction) { state.pendingAction = null; setPrompt(null); }
      else hideMapInfo();
    }
  });

  // Восстановление автосохранения из localStorage или запись стартового снимка хода 1.
  const loadedSave = loadFromStorage(getStorage(), DEFAULT_STORAGE_KEY);
  if (loadedSave.ok && loadedSave.store) {
    historyStore = loadedSave.store;
    applySnapshotState(rewindToTurn(historyStore, historyStore.currentTurn));
  } else {
    historyStore = createHistoryStore(snapshotPayload(), { seed: 20220224, summary: "Старт партии" });
    persistHistory();
    renderAll();
  }

  const historyApi = {
    listTurns: historyListTurns,
    rewindToTurn: historyRewindToTurn,
    exportSaveJson: historyExportSaveJson,
    importSaveJson: historyImportSaveJson,
    resetCampaign,
    newGame: resetCampaign,
    recordTurnSnapshot: (summary = "") => {
      const entry = recordTurnSnapshot(historyStore, snapshotPayload(), summary);
      persistHistory();
      if (openDrawer === "log") renderHistoryBox();
      return entry;
    },
  };

  const api = {
    state,
    mapLayer,
    radial,
    legendTooltip,
    history: historyApi,
    hooks: { cardRoster, symbolsLayer, resolveSquadVolley },
    getGameState: () => serializeGameState(state),
    selectUnit,
    cycleFriendlyUnit,
    toggleSheetExpanded,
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
  };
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
