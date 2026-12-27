// ui/mgrs_app.js — Оркестратор боевого Dark Tactical Command HUD для frago-mgrs-lab.
// Подключает неизменённый ui/radial_menu.js и 4 изолированных хук-модуля Волны 2:
//   @FRAGO:    ./mgrs_card_roster.js
//   @MGRSPHYS: ./mgrs_map_layer.js
//   @MAPSIGNS: ./mgrs_symbols_layer.js
//   @WARNO:    ../src/squad_combat.js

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

function isSoldierDead(s) {
  return !s || s.alive === false || s.statuses?.casualtyStatus === "dead" || s.statuses?.consciousness === "dead";
}

/** Боеспособный санинструктор: жив, в сознании и не выведен из строя тяжёлым ранением. */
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

/**
 * Санинструктор для CLS: сначала в самом подразделении, затем в других подразделениях той же стороны.
 * Приоритет — боеспособный медик с оставшимися зарядами CLS bag.
 * Если таких нет — любой медик с CLS bag (модель вернёт cls_bag_depleted), иначе null.
 */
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

function buildInitialState() {
  const rng = createRng(20220224);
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

  // Механизированный взвод ЗСУ делится на 3 отделения (а не на 2 подгруппы).
  // Управление взвода (включая санинструктора с CLS bag) входит в 1-е отделение;
  // 2-е и 3-е отделения получают помощь CLS через поиск санинструктора на той же стороне.
  const zsuAll = zsuPlatoon.soldiers || [];
  const bySquad = (...ids) => zsuAll.filter((s) => ids.includes(s.squadId));
  const zsuSquad1 = bySquad("hq", "sq1");
  const zsuSquad2 = bySquad("sq2");
  const zsuSquad3 = bySquad("sq3");
  const rfSoldiers = (rfPlatoon.soldiers || []).slice(0, 8);

  // Лёгкие ранения у обычных бойцов для демонстрации IFAK/CLS в карточке бойцов
  // (по одному во 2-м и 3-м отделениях — сквозной поток CLS 2/2 → 1/2 → 0/2).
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
      // Единый цвет стороны: все дружественные отделения ЗСУ — один светло-голубой.
      color: side === "rf" ? HOSTILE_COLOR : FRIENDLY_COLOR,
      // Текущее тактическое действие (для знаков @MAPSIGNS): null = не назначено.
      tacticalAction: null,
      // Направление и ширина сектора засады (компасный азимут 0°=север, по часовой).
      sectorBearingDeg: null,
      sectorArcDeg: DEFAULT_SECTOR_ARC_DEG,
      // Сектор наблюдения { bearingDeg, arcDeg, rangeM } | null (для границ recon).
      observationSector: null,
    };
  };

  const units = [
    mkUnit("zsu_1sq", "1-е отделение (ЗСУ)", "1-е отд.", "zsu", zsuAnchor.lat, zsuAnchor.lon, zsuSquad1),
    mkUnit("zsu_2sq", "2-е отделение (ЗСУ)", "2-е отд.", "zsu", zsuAnchor.lat + 0.0022, zsuAnchor.lon - 0.0032, zsuSquad2),
    mkUnit("zsu_3sq", "3-е отделение (ЗСУ)", "3-е отд.", "zsu", zsuAnchor.lat - 0.0022, zsuAnchor.lon + 0.0032, zsuSquad3),
    mkUnit("rf_1sq", "1-я штурм. группа (РФ)", "1-я РФ", "rf", rfAnchor.lat, rfAnchor.lon, rfSoldiers),
  ];

  return {
    rng,
    scenarioName: "Гостомель · AO (MGRS)",
    turn: 1,
    maxTurns: 33,
    clock: "11:00",
    activeSide: "zsu",
    phaseLabel: "Планирование: ЗСУ",
    activeMgrs: units[0].mgrs,
    activeSoilLabel: units[0].soilLabel,
    selectedUnitId: units[0].id,
    sheetExpanded: false,
    pendingAction: null,
    units,
    log: [
      { time: "11:00", kind: "система", text: "Dark Tactical Command HUD инициализирован (2D MGRS, без гексов)." },
      { time: "11:00", kind: "разведка", text: `Обнаружен контакт: ${units[2].name} в ${units[2].mgrs}.` },
    ],
  };
}

const LAYER_META = [
  { key: "topo", label: "Топокарта OpenTopoMap / OSM", sub: "2D подложка без 3D" },
  { key: "mgrsGrid", label: "Координатная сетка MGRS", sub: "Метровая сетка без гексов" },
  { key: "soil", label: "Грунты и проходимость", sub: "Слой почв AO" },
  { key: "units", label: "Знаки APP-6D", sub: "Подразделения и бойцы" },
  { key: "routes", label: "Маршруты движения", sub: "Непрерывные траектории" },
  { key: "los", label: "Линия видимости (LOS)", sub: "Физический луч обзора" },
];

export function initMgrsHud() {
  const root = document.getElementById("ttHudRoot");
  const canvas = document.getElementById("map");
  const infoEl = document.getElementById("info");
  const promptPill = document.getElementById("radialPromptPill");
  const promptText = document.getElementById("radialPromptText");
  const promptCancel = document.getElementById("radialPromptCancel");
  const zoomValEl = document.getElementById("tacZoomVal");
  const stackPickerEl = document.getElementById("unitStackPicker");

  const state = buildInitialState();
  let lastCursorWorld = null;
  let openDrawer = null;

  const q = (name) => root.querySelector(`[data-tt="${name}"]`);
  const sheetEl = q("sheet");
  const emptyEl = q("empty");
  const scrimEl = q("scrim");
  const layersDrawer = document.getElementById("ttLayersDrawer");
  const logDrawer = document.getElementById("ttLogDrawer");

  function selectedUnit() {
    return state.units.find((u) => u.id === state.selectedUnitId) || null;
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
    infoEl.innerHTML = `
      <button id="infoClose" type="button" aria-label="Закрыть справку">✕</button>
      <b>Точка AO · MGRS</b>
      <div>MGRS: <strong>${esc(worldPos.mgrs)}</strong></div>
      <div class="muted">WGS-84: ${worldPos.lat.toFixed(5)}, ${worldPos.lon.toFixed(5)}</div>
      <div>Грунт: <strong>${esc(soil.textureRu || soil.usdaClass || "суглинок")}</strong></div>
      ${soil.regionRu ? `<div class="muted">Район: ${esc(soil.regionRu)}</div>` : ""}
    `;
    infoEl.style.display = "block";
    document.getElementById("infoClose")?.addEventListener("click", () => {
      infoEl.style.display = "none";
    });
  }

  function hideMapInfo() {
    if (infoEl) infoEl.style.display = "none";
  }

  function setPrompt(text) {
    if (!promptPill || !promptText) return;
    if (!text) {
      promptPill.classList.remove("open", "show");
      return;
    }
    promptText.textContent = text;
    promptPill.classList.add("open", "show");
  }

  function setDrawer(name) {
    openDrawer = openDrawer === name ? null : name;
    if (layersDrawer) layersDrawer.hidden = openDrawer !== "layers";
    if (logDrawer) logDrawer.hidden = openDrawer !== "log";
    if (scrimEl) scrimEl.hidden = !openDrawer;
    q("layersBtn")?.setAttribute("aria-expanded", String(openDrawer === "layers"));
    q("logBtn")?.setAttribute("aria-expanded", String(openDrawer === "log"));
    if (openDrawer === "layers") renderLayersDrawer();
    if (openDrawer === "log") cardRoster.renderBattleLog(q("logBody"), state.log, state);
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

  function renderUnitSheet() {
    const unit = selectedUnit();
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
        onMedicalAction: handleMedicalAction,
        onOpenRadial: (uid) => openRadialForUnit(uid),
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
    const patient = unit?.soldiers?.find((s) => s.id === soldierId);
    if (!unit || !patient) return;
    const act = actionId || "tourniquet";
    const isCls = ["cls", "cls_bag", "apply_cls_bag"].includes(act);
    // CLS оказывает санинструктор с CLS bag, а не сам раненый боец (IFAK — само-/взаимопомощь).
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
      addLog("медицина", `IFAK/TCCC (${patient.fullName || patient.id}): ${res?.ok ? "помощь оказана" : (res?.reason || "обработано")}`);
    }
    renderAll();
    return res;
  }

  function selectUnit(unitId) {
    state.selectedUnitId = unitId;
    const u = selectedUnit();
    if (u) {
      state.activeMgrs = u.mgrs;
      state.activeSoilLabel = u.soilLabel;
    }
    hideMapInfo();
    renderAll();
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
    if (!unit) return null;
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
    if (!unit) return null;
    const arcDeg = clampSectorArcDeg(unit.observationSector?.arcDeg, DEFAULT_SECTOR_ARC_DEG);
    state.pendingAction = { type: "orient_observation", unitId: unit.id };
    setPrompt(`Тап по карте: сектор наблюдения (${Math.round(arcDeg)}°)`);
    renderAll();
    return unit;
  }

  function setUnitAmbushSector(unitId, opts = {}) {
    const unit = state.units.find((u) => u.id === unitId);
    if (!unit) return null;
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
    if (!unit) return null;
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
    if (!unit) return null;
    if (action !== null && !TACTICAL_ACTIONS.includes(action)) return null;
    unit.tacticalAction = action;
    if (action === null) {
      if (state.pendingAction && state.pendingAction.unitId === unit.id) {
        state.pendingAction = null;
        setPrompt(null);
      }
      renderAll();
      return unit;
    }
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
        const prev = unit.observationSector || {};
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

  // Подключаем ui/radial_menu.js с каноническими SVG-знаками действий из renderActionSvg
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
      if (actionId === "unit_info") {
        toggleSheetExpanded(true);
        return;
      }
      if (actionId === "unit_cancel") {
        unit.tacticalAction = null;
        state.pendingAction = null;
        setPrompt(null);
        mapLayer.setActiveRoute(null);
        mapLayer.setLosRay(null);
        addLog("приказ", `${unit.name}: сброс активного приказа.`);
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
      }
      if (actionId === "fire_target") {
        const enemy = state.units.find((o) => o.side !== unit.side);
        if (enemy) {
          const res = resolveSquadVolley(unit, enemy, { rng: state.rng, turn: state.turn });
          for (const e of res.logEntries) addLog(e.kind, e.text);
          mapLayer.setLosRay({ from: unit.position, to: enemy.position, clear: true });
          renderAll();
        }
        return;
      }
      if (actionId.startsWith("maneuver_")) {
        state.pendingAction = { type: "move", actionId, label: item?.label || "Манёвр", unitId: unit.id };
        setPrompt(`${item?.prompt || "Выберите точку маршрута"} — коснитесь карты`);
        if (tactical) renderAll();
        return;
      }
      addLog("приказ", `${unit.name}: ${item?.label || actionId}${tactical ? ` → ${TACTICAL_ACTION_LABELS_RU[tactical]}` : ""}`);
      if (tactical) renderAll();
    },
    onClose() {},
  });

  function openRadialForUnit(unitId, screenPos) {
    const unit = state.units.find((u) => u.id === unitId) || selectedUnit();
    if (!unit) return;
    selectUnit(unit.id);
    const vp = mapLayer.getViewport();
    const pt = screenPos || vp.worldToScreen(unit.position.lat, unit.position.lon);
    radial.open(unit, pt.x, pt.y);
  }

  const mapLayer = createMgrsMapLayer(canvas, {
    symbolsLayer,
    onMapTap({ worldPos, screenPos, hitUnits }) {
      lastCursorWorld = worldPos;
      hideStackPicker();

      if (state.pendingAction && state.pendingAction.type === "orient_ambush") {
        const unit = state.units.find((u) => u.id === state.pendingAction.unitId) || selectedUnit();
        if (unit && unit.position) {
          const bearing = normalizeBearingDeg(azimuthDeg(unit.position, worldPos), 90);
          unit.tacticalAction = "ambush";
          unit.sectorBearingDeg = bearing;
          unit.sectorArcDeg = clampSectorArcDeg(unit.sectorArcDeg, DEFAULT_SECTOR_ARC_DEG);
          addLog("приказ", `${unit.name}: сектор засады ориентирован на ${Math.round(bearing)}° (дуга ${Math.round(unit.sectorArcDeg)}°).`);
        }
        state.pendingAction = null;
        setPrompt(null);
        renderAll();
        return;
      }

      if (state.pendingAction && state.pendingAction.type === "orient_observation") {
        const unit = state.units.find((u) => u.id === state.pendingAction.unitId) || selectedUnit();
        if (unit && unit.position) {
          const bearing = normalizeBearingDeg(azimuthDeg(unit.position, worldPos), 90);
          const dist = distanceMeters(unit.position, worldPos);
          const arcDeg = clampSectorArcDeg(unit.observationSector?.arcDeg, DEFAULT_SECTOR_ARC_DEG);
          const rangeM = clampObservationRangeM(dist, unit.observationSector?.rangeM ?? DEFAULT_OBSERVATION_RANGE_M);
          unit.observationSector = { bearingDeg: bearing, arcDeg, rangeM };
          addLog("разведка", `${unit.name}: сектор наблюдения ${Math.round(bearing)}° (дуга ${Math.round(arcDeg)}°, дальность ${rangeM} м).`);
        }
        state.pendingAction = null;
        setPrompt(null);
        renderAll();
        return;
      }

      if (state.pendingAction && state.pendingAction.type === "move") {
        const unit = selectedUnit();
        if (unit) {
          const dist = Math.round(distanceMeters(unit.position, worldPos));
          const az = Math.round(azimuthDeg(unit.position, worldPos));
          mapLayer.setActiveRoute([unit.position, { lat: worldPos.lat, lon: worldPos.lon }]);
          const los = computeLineOfSight({
            observer: { lat: unit.position.lat, lon: unit.position.lon },
            target: { lat: worldPos.lat, lon: worldPos.lon },
          });
          mapLayer.setLosRay({ from: unit.position, to: worldPos, clear: !!los.clear });
          addLog("манёвр", `${unit.name}: маршрут в ${worldPos.mgrs} (${dist} м, азимут ${az}°).`);
        }
        state.pendingAction = null;
        setPrompt(null);
        renderAll();
        return;
      }

      if (hitUnits.length > 1) {
        showStackPicker(hitUnits, screenPos);
        return;
      }
      if (hitUnits.length === 1) {
        const hit = hitUnits[0].unit;
        if (hit.id === state.selectedUnitId) {
          openRadialForUnit(hit.id, screenPos);
        } else {
          selectUnit(hit.id);
        }
        return;
      }
      // Тап по пустой карте — тёмная контрастная справка #info
      showMapInfo(worldPos);
      cardRoster.renderHeaderTelemetry({ root, state, viewport: mapLayer.getViewport(), cursorWorld: worldPos });
    },
    onLongPress({ screenPos, hitUnits }) {
      if (hitUnits.length > 0) {
        openRadialForUnit(hitUnits[0].unit.id, screenPos);
      }
    },
    onViewportChange(vp) {
      if (zoomValEl) zoomValEl.textContent = "z" + vp.zoom;
      cardRoster.renderHeaderTelemetry({ root, state, viewport: vp, cursorWorld: lastCursorWorld });
    },
  });

  function renderAll() {
    const vp = mapLayer.getViewport();
    if (zoomValEl) zoomValEl.textContent = "z" + vp.zoom;
    cardRoster.renderHeaderTelemetry({ root, state, viewport: vp, cursorWorld: lastCursorWorld });
    renderUnitSheet();
    mapLayer.render(state);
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
  q("endBtn")?.addEventListener("click", () => {
    state.turn = Math.min(state.maxTurns, state.turn + 1);
    const totalMin = 11 * 60 + (state.turn - 1) * 12;
    state.clock = String(Math.floor(totalMin / 60) % 24).padStart(2, "0") + ":" + String(totalMin % 60).padStart(2, "0");
    addLog("ход", `Переход на ход ${state.turn}/${state.maxTurns} (${state.clock}).`);
    renderAll();
  });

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
      if (radial.isOpen()) radial.close();
      else if (openDrawer) setDrawer(null);
      else if (state.pendingAction) { state.pendingAction = null; setPrompt(null); }
      else hideMapInfo();
    }
  });

  renderAll();

  const api = {
    state,
    mapLayer,
    radial,
    hooks: { cardRoster, symbolsLayer, resolveSquadVolley },
    selectUnit,
    toggleSheetExpanded,
    openRadialForUnit,
    setDrawer,
    showMapInfo,
    hideMapInfo,
    renderAll,
    handleMedicalAction,
    findClsProvider: (unitId) => findClsProvider(state.units.find((u) => u.id === unitId), state),
    tacticalActions: TACTICAL_ACTIONS,
    setUnitTacticalAction,
    setUnitAmbushSector,
    setUnitObservationSector,
    beginAmbushOrientation,
    beginObservationOrientation,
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
