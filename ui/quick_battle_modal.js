// ui/quick_battle_modal.js — UI Генератора быстрых боёв (src/quick_battle.js)
// внутри доктринального режима: интерактивная карта границы/ЛБС, настройка своих сил,
// автоподбор противника с ручной правкой и запуск боя. Детерминированно, без недетерминированного ГСЧ.

import {
  FLOT_POLYLINE,
  FLOT_SECTORS,
  pickFlotPointByClick,
  pickFlotSector,
  autoSelectEnemyForce,
  generateQuickBattle,
  FORCE_ECHELONS,
  REINFORCEMENT_OPTIONS,
  REINFORCEMENT_IDS,
  QUICK_BATTLE_TASKS,
  WEATHER_PRESETS,
  TIME_OF_DAY_PRESETS,
} from "../src/quick_battle.js";
import { buildSandboxScenarioWithPersonnel } from "../src/sandbox_personnel_factory.js";
import {
  SANDBOX_LAYOUTS,
  SANDBOX_START_DISTANCES,
  SANDBOX_TASKS,
  SANDBOX_SIDE_PROFILES,
  createDefaultSandboxSetup,
  battleDateRange,
  battleWeatherSourceForSetup,
  validateSandboxSetup,
  serializeSandboxSetup,
  deserializeSandboxSetup,
  listSandboxStructures,
  summarizeStructure,
} from "../src/quick_battle.js";
import { hashSeed } from "../src/rng.js";

export const QB_MAP_WIDTH = 640;
export const QB_MAP_HEIGHT = 400;
export const QB_DEFAULT_SEED = 20260101;

const DEG = Math.PI / 180;
const ECHELON_IDS = ["squad", "platoon", "company"];

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function r2(v) {
  return Math.round(v * 100) / 100;
}

// ---------------------------------------------------------------------------
// Географическая проекция карты границы/ЛБС (равнопромежуточная, с поправкой cos φ)
// ---------------------------------------------------------------------------

/** Границы, покрывающие всю полилинию ЛБС и все именные участки. */
export function computeFlotBounds(polyline = FLOT_POLYLINE, sectors = FLOT_SECTORS) {
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  for (const p of [...polyline, ...sectors]) {
    if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) continue;
    minLat = Math.min(minLat, p.lat);
    maxLat = Math.max(maxLat, p.lat);
    minLon = Math.min(minLon, p.lon);
    maxLon = Math.max(maxLon, p.lon);
  }
  const padLat = Math.max(0.25, (maxLat - minLat) * 0.06);
  const padLon = Math.max(0.35, (maxLon - minLon) * 0.06);
  return { minLat: minLat - padLat, maxLat: maxLat + padLat, minLon: minLon - padLon, maxLon: maxLon + padLon };
}

function projectionParams(bounds, width, height, pad) {
  const midLat = (bounds.minLat + bounds.maxLat) / 2;
  const cosLat = Math.max(0.2, Math.cos(midLat * DEG));
  const geoW = (bounds.maxLon - bounds.minLon) * cosLat;
  const geoH = bounds.maxLat - bounds.minLat;
  const innerW = Math.max(1, width - pad * 2);
  const innerH = Math.max(1, height - pad * 2);
  const scale = Math.min(innerW / geoW, innerH / geoH);
  const ox = pad + (innerW - geoW * scale) / 2;
  const oy = pad + (innerH - geoH * scale) / 2;
  return { cosLat, scale, ox, oy };
}

/** (lat, lon) → координаты SVG (x, y) в системе viewBox width×height. */
export function projectLatLon(lat, lon, bounds, width = QB_MAP_WIDTH, height = QB_MAP_HEIGHT, pad = 18) {
  const p = projectionParams(bounds, width, height, pad);
  return {
    x: r2(p.ox + (lon - bounds.minLon) * p.cosLat * p.scale),
    y: r2(p.oy + (bounds.maxLat - lat) * p.scale),
  };
}

/** Координаты SVG (x, y) → (lat, lon), обратное к projectLatLon. */
export function unprojectSvg(x, y, bounds, width = QB_MAP_WIDTH, height = QB_MAP_HEIGHT, pad = 18) {
  const p = projectionParams(bounds, width, height, pad);
  return {
    lat: bounds.maxLat - (y - p.oy) / p.scale,
    lon: bounds.minLon + (x - p.ox) / (p.cosLat * p.scale),
  };
}

// ---------------------------------------------------------------------------
// Состояние модалки и построение параметров generateQuickBattle
// ---------------------------------------------------------------------------

export function createQuickBattleUiState(seed = QB_DEFAULT_SEED) {
  const first = FLOT_SECTORS[0];
  return {
    seed,
    selectionMode: "named", // "named" | "click"
    sectorId: first.id,
    clickPoint: null, // { lat, lon } — исходная точка клика
    picked: { ...first, source: "named_sector" },
    playerSide: "zsu",
    playerEchelon: "platoon",
    playerReinforcements: [],
    taskId: "meeting_engagement",
    weather: "clear",
    timeOfDay: "day",
    enemyAuto: true,
    enemyEchelon: "platoon",
    enemyReinforcements: [],
    randomCounter: 0,
    launchCounter: 0,
  };
}

/** Выбрать именной участок ЛБС. */
export function selectNamedSector(ui, sectorId) {
  const sec = FLOT_SECTORS.find((s) => s.id === sectorId);
  if (!sec) return ui;
  ui.selectionMode = "named";
  ui.sectorId = sec.id;
  ui.clickPoint = null;
  ui.picked = { ...sec, source: "named_sector" };
  return ui;
}

/** Клик по карте: (lat, lon) → проекция на ближайшую точку линии ЛБС. */
export function selectClickPoint(ui, lat, lon) {
  const picked = pickFlotPointByClick(lat, lon);
  ui.selectionMode = "click";
  ui.clickPoint = { lat: Number(lat), lon: Number(lon) };
  ui.picked = picked;
  return ui;
}

/** «Случайный участок»: детерминированный перебор по счётчику и seed (детерминированно). */
export function selectRandomSector(ui) {
  ui.randomCounter = (ui.randomCounter || 0) + 1;
  const sec = pickFlotSector({ sectorId: "random", seed: hashSeed(`qb_ui_random_${ui.seed}_${ui.randomCounter}`) });
  ui.selectionMode = "named";
  ui.sectorId = sec.id;
  ui.clickPoint = null;
  ui.picked = sec;
  return ui;
}

function orderedReinforcements(list) {
  const set = new Set(Array.isArray(list) ? list : []);
  return REINFORCEMENT_IDS.filter((id) => set.has(id));
}

/** Параметры для generateQuickBattle / предпросмотра по текущему состоянию модалки. */
export function buildQuickBattleOptions(ui) {
  const opts = {
    seed: ui.seed,
    playerSide: ui.playerSide === "rf" ? "rf" : "zsu",
    playerEchelon: FORCE_ECHELONS[ui.playerEchelon] ? ui.playerEchelon : "platoon",
    playerReinforcements: orderedReinforcements(ui.playerReinforcements),
    taskId: QUICK_BATTLE_TASKS[ui.taskId] ? ui.taskId : "meeting_engagement",
    weather: WEATHER_PRESETS[ui.weather] ? ui.weather : "clear",
    timeOfDay: TIME_OF_DAY_PRESETS[ui.timeOfDay] ? ui.timeOfDay : "day",
    enemyAuto: ui.enemyAuto !== false,
  };
  if (ui.selectionMode === "click" && ui.clickPoint) {
    opts.clickPoint = { lat: ui.clickPoint.lat, lon: ui.clickPoint.lon };
  } else {
    opts.sectorId = ui.sectorId || FLOT_SECTORS[0].id;
  }
  if (!opts.enemyAuto) {
    opts.enemyOverride = {
      echelon: FORCE_ECHELONS[ui.enemyEchelon] ? ui.enemyEchelon : "platoon",
      reinforcements: orderedReinforcements(ui.enemyReinforcements),
    };
  }
  return opts;
}

/** Состав противника для предпросмотра: автоподбор или ручная настройка. */
export function previewEnemyForce(ui) {
  const opts = buildQuickBattleOptions(ui);
  const sector = pickFlotSector({
    sectorId: opts.sectorId ?? "random",
    clickPoint: opts.clickPoint ?? null,
    seed: opts.seed,
  });
  const enemySide = opts.playerSide === "rf" ? "zsu" : "rf";
  if (opts.enemyAuto) {
    return autoSelectEnemyForce(
      { side: opts.playerSide, echelon: opts.playerEchelon, reinforcements: opts.playerReinforcements },
      sector,
      opts.taskId,
      opts.seed
    );
  }
  const ech = opts.enemyOverride.echelon;
  return {
    side: enemySide,
    sideLabelRu: enemySide === "rf" ? "ВС РФ" : "ЗСУ",
    echelon: ech,
    echelonLabelRu: FORCE_ECHELONS[ech].labelRu,
    reinforcements: opts.enemyOverride.reinforcements,
    ratioTarget: "manual",
    autoSelected: false,
    rationaleRu: `Состав противника (${enemySide === "rf" ? "ВС РФ" : "ЗСУ"}) задан вручную.`,
  };
}

const SECTOR_LABEL_PLACEMENT = {
  northern_chernihiv: { dx: 0, dy: 18, anchor: "middle" },
  northern_sumy: { dx: 0, dy: 18, anchor: "middle" },
  kharkiv_vovchansk: { dx: 10, dy: -6, anchor: "start" },
  kupiansk: { dx: 10, dy: 4, anchor: "start" },
  lyman_kreminna: { dx: 10, dy: 4, anchor: "start" },
  chasiv_yar_bakhmut: { dx: -12, dy: -12, anchor: "end" },
  pokrovsk: { dx: -12, dy: 2, anchor: "end" },
  vuhledar_kurakhove: { dx: -12, dy: 16, anchor: "end" },
  zaporizhzhia_orikhiv: { dx: 10, dy: 16, anchor: "start" },
  kherson_dnipro: { dx: 0, dy: -10, anchor: "middle" },
};

function reinforcementLabels(ids) {
  const list = orderedReinforcements(ids);
  return list.length ? list.map((id) => REINFORCEMENT_OPTIONS[id]?.labelRu || id).join(", ") : "без усилений";
}

// ---------------------------------------------------------------------------
// SVG-карта границы / ЛБС
// ---------------------------------------------------------------------------

export function buildFlotMapSvg(ui, width = QB_MAP_WIDTH, height = QB_MAP_HEIGHT) {
  const bounds = computeFlotBounds();
  const pts = FLOT_POLYLINE.map((wp) => projectLatLon(wp.lat, wp.lon, bounds, width, height));
  const linePoints = pts.map((p) => `${p.x},${p.y}`).join(" ");

  // Лёгкая сетка
  let grid = "";
  for (let i = 1; i < 8; i++) {
    const x = r2((width * i) / 8);
    grid += `<line x1="${x}" y1="0" x2="${x}" y2="${height}" class="qb-grid"/>`;
  }
  for (let j = 1; j < 5; j++) {
    const y = r2((height * j) / 5);
    grid += `<line x1="0" y1="${y}" x2="${width}" y2="${y}" class="qb-grid"/>`;
  }

  const markers = FLOT_SECTORS.map((sec) => {
    const p = projectLatLon(sec.lat, sec.lon, bounds, width, height);
    const active = ui.selectionMode === "named" && ui.sectorId === sec.id;
    const place = SECTOR_LABEL_PLACEMENT[sec.id] || { dx: 0, dy: -10, anchor: "middle" };
    return `<g class="qb-sector${active ? " is-active" : ""}" data-qb-sector="${esc(sec.id)}">
      <circle cx="${p.x}" cy="${p.y}" r="${active ? 6 : 4.5}" class="qb-sector-dot"/>
      <text x="${r2(p.x + place.dx)}" y="${r2(p.y + place.dy)}" class="qb-sector-label" text-anchor="${place.anchor}">${esc(sec.nameRu.split(" (")[0])}</text>
    </g>`;
  }).join("");

  const sel = ui.picked;
  let pin = "";
  if (sel && Number.isFinite(sel.lat) && Number.isFinite(sel.lon)) {
    const p = projectLatLon(sel.lat, sel.lon, bounds, width, height);
    pin = `<g class="qb-pin" data-qb="pin" data-lat="${sel.lat}" data-lon="${sel.lon}" transform="translate(${p.x} ${p.y})">
      <circle r="13" class="qb-pin-ring"/>
      <line x1="-19" y1="0" x2="-7" y2="0" class="qb-pin-cross"/>
      <line x1="7" y1="0" x2="19" y2="0" class="qb-pin-cross"/>
      <line x1="0" y1="-19" x2="0" y2="-7" class="qb-pin-cross"/>
      <line x1="0" y1="7" x2="0" y2="19" class="qb-pin-cross"/>
      <circle r="3.5" class="qb-pin-core"/>
    </g>`;
  }

  return `<svg class="qb-flot-svg" data-qb="map" viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Карта границы и линии боевого соприкосновения">
    <rect x="0" y="0" width="${width}" height="${height}" class="qb-map-bg"/>
    ${grid}
    <polyline points="${linePoints}" class="qb-flot-glow"/>
    <polyline points="${linePoints}" class="qb-flot-line" data-qb="flotLine"/>
    ${markers}
    ${pin}
    <text x="10" y="${height - 10}" class="qb-map-note">Кликните по любой точке линии границы / ЛБС</text>
    <text x="${width - 10}" y="18" class="qb-map-note" text-anchor="end">С</text>
  </svg>`;
}

// ---------------------------------------------------------------------------
// Модалка
// ---------------------------------------------------------------------------

function echelonButtons(group, current) {
  return `<div class="qb-seg" role="radiogroup" data-qb-group="${group}">${ECHELON_IDS.map((id) => `
    <button type="button" class="qb-seg-btn${current === id ? " is-active" : ""}" role="radio" aria-checked="${current === id}" data-qb-echelon="${group}" data-value="${id}">${esc(FORCE_ECHELONS[id].labelRu)}</button>`).join("")}
  </div>`;
}

function reinforcementToggles(group, selected) {
  const set = new Set(selected || []);
  return `<div class="qb-chips" data-qb-group="${group}">${REINFORCEMENT_IDS.map((id) => `
    <button type="button" class="qb-chip${set.has(id) ? " is-active" : ""}" aria-pressed="${set.has(id)}" data-qb-reinf="${group}" data-value="${id}">${esc(REINFORCEMENT_OPTIONS[id].labelRu)}</button>`).join("")}
  </div>`;
}

function optionButtons(group, dict, current) {
  return `<div class="qb-chips" data-qb-group="${group}">${Object.values(dict).map((item) => `
    <button type="button" class="qb-chip${current === item.id ? " is-active" : ""}" aria-pressed="${current === item.id}" data-qb-option="${group}" data-value="${esc(item.id)}">${esc(item.labelRu)}</button>`).join("")}
  </div>`;
}

/**
 * Создаёт контроллер модалки генератора быстрых боёв.
 * opts: { onLaunch(scenario, uiState), mount?: HTMLElement }
 */
export function createQuickBattleModal(opts = {}) {
  const mount = opts.mount || document.body;
  let rootEl = null;
  let ui = createQuickBattleUiState(Number.isFinite(opts.seed) ? opts.seed : QB_DEFAULT_SEED);
  let lastFocus = null;

  function ensureRoot() {
    if (rootEl && rootEl.isConnected) return rootEl;
    rootEl = document.createElement("section");
    rootEl.id = "ttQuickBattleModal";
    rootEl.className = "tt-qb-modal";
    rootEl.setAttribute("role", "dialog");
    rootEl.setAttribute("aria-modal", "true");
    rootEl.setAttribute("aria-label", "Генератор быстрых боёв");
    rootEl.hidden = true;
    mount.appendChild(rootEl);
    rootEl.addEventListener("click", onClick);
    rootEl.addEventListener("change", onChange);
    return rootEl;
  }

  function q(name) {
    return rootEl ? rootEl.querySelector(`[data-qb="${name}"]`) : null;
  }

  function summaryHtml() {
    const s = ui.picked || {};
    const az = Number.isFinite(s.flotBearingDeg) ? `${Math.round(s.flotBearingDeg)}°` : "—";
    const src = ui.selectionMode === "click" ? "клик по карте ЛБС" : (s.source === "random_sector" ? "случайный участок" : "именной участок");
    return `
      <div class="qb-summary-title" data-qb="sumName">${esc(s.nameRu || "—")}</div>
      <dl class="qb-summary-grid">
        <dt>Регион</dt><dd data-qb="sumRegion">${esc(s.regionRu || "—")}</dd>
        <dt>MGRS</dt><dd data-qb="sumMgrs">${esc(s.mgrs || "—")}</dd>
        <dt>Грунт</dt><dd data-qb="sumSoil">${esc(s.soilClassRu || "—")}</dd>
        <dt>Азимут ЛБС</dt><dd data-qb="sumAzimuth">${esc(az)}</dd>
      </dl>
      <div class="qb-summary-src" data-qb="sumSource">Выбор: ${esc(src)}</div>`;
  }

  function enemyHtml() {
    const e = previewEnemyForce(ui);
    return `
      <div class="qb-enemy-head">
        <strong data-qb="enemyEchelon">${esc(e.sideLabelRu)}: ${esc(e.echelonLabelRu)}</strong>
        <span class="qb-tag" data-qb="enemyMode">${e.autoSelected ? "автоподбор" : "вручную"}</span>
      </div>
      <div class="qb-enemy-reinf" data-qb="enemyReinf">Усиления: ${esc(reinforcementLabels(e.reinforcements))}</div>
      <div class="qb-enemy-why" data-qb="enemyWhy">${esc(e.rationaleRu || "")}${e.autoSelected && e.ratioTarget ? ` Соотношение ~${esc(e.ratioTarget)}.` : ""}</div>`;
  }

  function render() {
    const el = ensureRoot();
    const sectorOptions = FLOT_SECTORS.map((s) => `<option value="${esc(s.id)}"${ui.selectionMode === "named" && ui.sectorId === s.id ? " selected" : ""}>${esc(s.nameRu)}</option>`).join("");
    const clickOption = ui.selectionMode === "click" ? `<option value="__click__" selected>Точка клика на ЛБС</option>` : "";
    el.innerHTML = `
      <div class="tt-qb-card">
        <div class="tt-drawer-head qb-head">
          <span>Быстрый бой · доктринальный режим</span>
          <button class="tt-drawer-close" type="button" data-qb="close" aria-label="Закрыть">✕</button>
        </div>
        <div class="tt-qb-body">
          <div class="qb-col qb-col-map">
            <div class="qb-section-title">Участок границы / ЛБС</div>
            <div class="qb-map-wrap" data-qb="mapWrap">${buildFlotMapSvg(ui)}</div>
            <div class="qb-sector-controls">
              <label class="qb-label" for="qbSectorSelect">Именной сектор</label>
              <select id="qbSectorSelect" class="qb-select" data-qb="sectorSelect">${clickOption}${sectorOptions}</select>
              <button type="button" class="tt-btn qb-random-btn" data-qb="random">Случайный участок</button>
            </div>
            <div class="qb-summary" data-qb="summary">${summaryHtml()}</div>
          </div>
          <div class="qb-col qb-col-setup">
            <div class="qb-section-title">Свои силы (ЗСУ)</div>
            <div class="qb-label">Масштаб</div>
            ${echelonButtons("player", ui.playerEchelon)}
            <div class="qb-label">Усиления</div>
            ${reinforcementToggles("player", ui.playerReinforcements)}

            <div class="qb-section-title">Задача и условия</div>
            <div class="qb-label">Доктринальная задача</div>
            ${optionButtons("task", QUICK_BATTLE_TASKS, ui.taskId)}
            <div class="qb-label">Погода</div>
            ${optionButtons("weather", WEATHER_PRESETS, ui.weather)}
            <div class="qb-label">Время суток</div>
            ${optionButtons("tod", TIME_OF_DAY_PRESETS, ui.timeOfDay)}

            <div class="qb-section-title">Противник</div>
            <label class="qb-switch">
              <input type="checkbox" data-qb="enemyManual" ${ui.enemyAuto ? "" : "checked"}>
              <span>Настроить противника вручную</span>
            </label>
            <div class="qb-enemy-manual" data-qb="enemyManualBox" ${ui.enemyAuto ? "hidden" : ""}>
              <div class="qb-label">Масштаб противника</div>
              ${echelonButtons("enemy", ui.enemyEchelon)}
              <div class="qb-label">Усиления противника</div>
              ${reinforcementToggles("enemy", ui.enemyReinforcements)}
            </div>
            <div class="qb-enemy-preview" data-qb="enemyPreview">${enemyHtml()}</div>
          </div>
        </div>
        <div class="tt-qb-actions">
          <button type="button" class="tt-btn" data-qb="cancel">Отмена</button>
          <button type="button" class="tt-btn primary" data-qb="start">Начать бой</button>
        </div>
      </div>`;
  }

  function refreshDynamic() {
    const wrap = q("mapWrap");
    if (wrap) wrap.innerHTML = buildFlotMapSvg(ui);
    const sum = q("summary");
    if (sum) sum.innerHTML = summaryHtml();
    const sel = q("sectorSelect");
    if (sel) {
      const clickOpt = sel.querySelector('option[value="__click__"]');
      if (ui.selectionMode === "click") {
        if (!clickOpt) {
          const o = document.createElement("option");
          o.value = "__click__";
          o.textContent = "Точка клика на ЛБС";
          sel.insertBefore(o, sel.firstChild);
        }
        sel.value = "__click__";
      } else {
        if (clickOpt) clickOpt.remove();
        sel.value = ui.sectorId;
      }
    }
    rootEl.querySelectorAll('[data-qb-echelon="player"]').forEach((b) => setActive(b, b.dataset.value === ui.playerEchelon, "aria-checked"));
    rootEl.querySelectorAll('[data-qb-echelon="enemy"]').forEach((b) => setActive(b, b.dataset.value === ui.enemyEchelon, "aria-checked"));
    rootEl.querySelectorAll('[data-qb-reinf="player"]').forEach((b) => setActive(b, ui.playerReinforcements.includes(b.dataset.value), "aria-pressed"));
    rootEl.querySelectorAll('[data-qb-reinf="enemy"]').forEach((b) => setActive(b, ui.enemyReinforcements.includes(b.dataset.value), "aria-pressed"));
    rootEl.querySelectorAll('[data-qb-option="task"]').forEach((b) => setActive(b, b.dataset.value === ui.taskId, "aria-pressed"));
    rootEl.querySelectorAll('[data-qb-option="weather"]').forEach((b) => setActive(b, b.dataset.value === ui.weather, "aria-pressed"));
    rootEl.querySelectorAll('[data-qb-option="tod"]').forEach((b) => setActive(b, b.dataset.value === ui.timeOfDay, "aria-pressed"));
    const box = q("enemyManualBox");
    if (box) box.hidden = ui.enemyAuto;
    const manual = q("enemyManual");
    if (manual) manual.checked = !ui.enemyAuto;
    const prev = q("enemyPreview");
    if (prev) prev.innerHTML = enemyHtml();
  }

  function setActive(btn, on, attr) {
    btn.classList.toggle("is-active", !!on);
    btn.setAttribute(attr, String(!!on));
  }

  function toggleIn(list, id) {
    const idx = list.indexOf(id);
    if (idx >= 0) list.splice(idx, 1);
    else list.push(id);
  }

  function svgPointFromEvent(svg, ev) {
    const ctm = typeof svg.getScreenCTM === "function" ? svg.getScreenCTM() : null;
    if (ctm && typeof svg.createSVGPoint === "function") {
      const pt = svg.createSVGPoint();
      pt.x = ev.clientX;
      pt.y = ev.clientY;
      const p = pt.matrixTransform(ctm.inverse());
      return { x: p.x, y: p.y };
    }
    const rect = svg.getBoundingClientRect();
    const scale = Math.min(rect.width / QB_MAP_WIDTH, rect.height / QB_MAP_HEIGHT) || 1;
    const offX = (rect.width - QB_MAP_WIDTH * scale) / 2;
    const offY = (rect.height - QB_MAP_HEIGHT * scale) / 2;
    return { x: (ev.clientX - rect.left - offX) / scale, y: (ev.clientY - rect.top - offY) / scale };
  }

  function handleMapClick(svg, ev) {
    const p = svgPointFromEvent(svg, ev);
    const ll = unprojectSvg(p.x, p.y, computeFlotBounds());
    selectClickPoint(ui, ll.lat, ll.lon);
    refreshDynamic();
  }

  function onClick(ev) {
    const t = ev.target;
    if (t === rootEl) { close(); return; }
    const svg = t.closest ? t.closest("svg.qb-flot-svg") : null;
    if (svg) {
      const marker = t.closest("[data-qb-sector]");
      if (marker) {
        selectNamedSector(ui, marker.getAttribute("data-qb-sector"));
        refreshDynamic();
        return;
      }
      handleMapClick(svg, ev);
      return;
    }
    const btn = t.closest ? t.closest("button") : null;
    if (!btn) return;
    const action = btn.getAttribute("data-qb");
    if (action === "close" || action === "cancel") { close(); return; }
    if (action === "random") { selectRandomSector(ui); refreshDynamic(); return; }
    if (action === "start") { launch(); return; }
    const echGroup = btn.getAttribute("data-qb-echelon");
    if (echGroup) {
      if (echGroup === "player") ui.playerEchelon = btn.dataset.value;
      else ui.enemyEchelon = btn.dataset.value;
      refreshDynamic();
      return;
    }
    const reinfGroup = btn.getAttribute("data-qb-reinf");
    if (reinfGroup) {
      toggleIn(reinfGroup === "player" ? ui.playerReinforcements : ui.enemyReinforcements, btn.dataset.value);
      refreshDynamic();
      return;
    }
    const optGroup = btn.getAttribute("data-qb-option");
    if (optGroup) {
      if (optGroup === "task") ui.taskId = btn.dataset.value;
      else if (optGroup === "weather") ui.weather = btn.dataset.value;
      else if (optGroup === "tod") ui.timeOfDay = btn.dataset.value;
      refreshDynamic();
    }
  }

  function onChange(ev) {
    const t = ev.target;
    if (!t) return;
    if (t.getAttribute("data-qb") === "sectorSelect") {
      if (t.value !== "__click__") selectNamedSector(ui, t.value);
      refreshDynamic();
      return;
    }
    if (t.getAttribute("data-qb") === "enemyManual") {
      ui.enemyAuto = !t.checked;
      if (!ui.enemyAuto) {
        // Предзаполняем ручной состав текущим автоподбором
        const auto = previewEnemyForce({ ...ui, enemyAuto: true });
        ui.enemyEchelon = auto.echelon;
        ui.enemyReinforcements = [...auto.reinforcements];
      }
      refreshDynamic();
    }
  }

  function launch() {
    ui.launchCounter = (ui.launchCounter || 0) + 1;
    const options = buildQuickBattleOptions(ui);
    const scenario = generateQuickBattle(options);
    if (typeof opts.onLaunch === "function") opts.onLaunch(scenario, ui, options);
    close();
    return scenario;
  }

  function open() {
    const el = ensureRoot();
    lastFocus = document.activeElement;
    render();
    el.hidden = false;
    const body = el.querySelector(".tt-qb-body");
    if (body) body.scrollTop = 0;
    q("close")?.focus?.({ preventScroll: true });
  }

  function close() {
    if (!rootEl) return;
    rootEl.hidden = true;
    if (lastFocus && typeof lastFocus.focus === "function") {
      try { lastFocus.focus({ preventScroll: true }); } catch {}
    }
  }

  function isOpen() {
    return !!rootEl && !rootEl.hidden;
  }

  return {
    open,
    close,
    isOpen,
    getUiState: () => ui,
    getOptions: () => buildQuickBattleOptions(ui),
    generate: () => generateQuickBattle(buildQuickBattleOptions(ui)),
    selectSector: (id) => { selectNamedSector(ui, id); if (isOpen()) refreshDynamic(); },
    selectClick: (lat, lon) => { selectClickPoint(ui, lat, lon); if (isOpen()) refreshDynamic(); },
    randomSector: () => { selectRandomSector(ui); if (isOpen()) refreshDynamic(); },
    launch,
  };
}

// ---------------------------------------------------------------------------
// Полигон: экран настройки батальон на батальон (обе стороны ЗСУ)
// ---------------------------------------------------------------------------



export function createPoligonUiState(seed, opts = {}) {
  const clock = opts.now !== undefined ? { now: opts.now } : {};
  const setup = createDefaultSandboxSetup(Number.isFinite(seed) ? { seed } : {}, clock);
  return { setup, message: "", clock };
}

export function poligonSetupFromUi(ui) {
  return JSON.parse(JSON.stringify(ui.setup));
}

export function exportPoligonSetupJson(ui) {
  return serializeSandboxSetup(ui.setup, ui.clock || {});
}

export function importPoligonSetupJson(ui, json) {
  ui.setup = deserializeSandboxSetup(json, ui.clock || {});
  return ui;
}

function structureOptions(current, setup) {
  return listSandboxStructures(setup).map((s) => `<option value="${esc(s.id)}"${s.id === current ? " selected" : ""}>${esc(s.name)}${s.custom ? " (свой)" : ""} · ${s.personnel} чел.</option>`).join("");
}

function sideBlock(ui, side) {
  const s = ui.setup.sides[side];
  const prof = SANDBOX_SIDE_PROFILES[side];
  const sum = summarizeStructure(s.structureId, ui.setup);
  const tone = prof.symbolTone === "dark_blue" ? "#1e3a8a" : "#3b82f6";
  const taskBtns = Object.values(SANDBOX_TASKS).map((t) => `<button type="button" class="tt-btn qb-opt${s.task.type === t.id ? " is-active" : ""}" data-pg-task="${side}" data-value="${t.id}" aria-pressed="${s.task.type === t.id}">${esc(t.labelRu)}</button>`).join("");
  const ctrl = (id, label) => `<button type="button" class="tt-btn qb-opt${s.control === id ? " is-active" : ""}" data-pg-control="${side}" data-value="${id}" aria-pressed="${s.control === id}">${label}</button>`;
  const dep = (id, label) => `<button type="button" class="tt-btn qb-opt${s.deploySide === id ? " is-active" : ""}" data-pg-deploy="${side}" data-value="${id}" aria-pressed="${s.deploySide === id}">${label}</button>`;
  return `
    <div class="qb-section-title"><span style="display:inline-block;width:12px;height:12px;background:${tone};border:1px solid #93c5fd;margin-right:6px;vertical-align:middle"></span>${esc(prof.labelRu)}</div>
    <div class="qb-label">Штатная структура</div>
    <select class="qb-select" data-pg="structure" data-side="${side}">${structureOptions(s.structureId, ui.setup)}</select>
    <div class="qb-enemy-why">Отрядов: ${sum.units}, личного состава: ${sum.personnel} чел.</div>
    <div class="qb-label">Задача</div>
    <div>${taskBtns}</div>
    <div class="qb-label">Управление</div>
    <div>${ctrl("human", "Человек")}${ctrl("ai", "ИИ")}</div>
    <div class="qb-label">Сторона размещения</div>
    <div>${dep("left", "Слева от оси")}${dep("right", "Справа от оси")}</div>`;
}

function victoryBlock(ui) {
  const v = ui.setup.victory;
  const labels = { hold_area: "Удержание района", losses: "Потери", reach_line: "Выход на рубеж" };
  const rows = v.conditions.map((c, i) => {
    const prof = SANDBOX_SIDE_PROFILES[c.side] || { labelRu: c.side };
    let detail = "";
    if (c.type === "hold_area") detail = c.untilEnd ? "район «" + esc(c.areaId) + "» не отдан противнику к сроку" : "удерживать район «" + esc(c.areaId) + "» " + (c.holdTurns || 1) + " хода";
    else if (c.type === "losses") detail = "потери " + (c.target === "own" ? "своих" : "противника") + " ≥ " + Math.round((c.maxLossFraction || 0) * 100) + "%";
    else if (c.type === "reach_line") detail = "выход на рубеж «" + esc(c.lineId) + "»";
    return `<div class="qb-enemy-reinf">${esc(prof.labelRu)}: ${esc(labels[c.type] || c.type)} — ${detail} <button type="button" class="tt-btn" data-pg-delcond="${i}" aria-label="Удалить условие">✕</button></div>`;
  }).join("");
  return `
    <div class="qb-label">Срок боя, ходов</div>
    <input type="number" min="1" class="qb-select" data-pg="maxTurns" value="${esc(v.maxTurns)}">
    <div>${rows || "<div class=\"qb-enemy-why\">Условия не заданы.</div>"}</div>
    <div class="qb-label">Добавить условие</div>
    <select class="qb-select" data-pg="newCondSide"><option value="zsu">${esc(SANDBOX_SIDE_PROFILES.zsu.labelRu)}</option><option value="rf">${esc(SANDBOX_SIDE_PROFILES.rf.labelRu)}</option></select>
    <select class="qb-select" data-pg="newCondType"><option value="hold_area">Удержание района</option><option value="losses">Потери</option><option value="reach_line">Выход на рубеж</option></select>
    <button type="button" class="tt-btn" data-pg="addCond">Добавить</button>`;
}

function budgetOk(st) {
  for (const side of ["zsu", "rf"]) {
    const pts = summarizeStructure(st.sides[side].structureId, st).personnel;
    const lim = st.budget.mode === "equal" ? st.budget.equalPoints : st.budget.points?.[side];
    if (Number.isFinite(lim) && pts > lim) return false;
  }
  return true;
}

function poligonMapUi(ui) {
  const base = createQuickBattleUiState();
  const loc = ui.setup.location;
  if (loc.mode === "sector") selectNamedSector(base, loc.sectorId);
  return base;
}

export function buildPoligonScreenHtml(ui) {
  const st = ui.setup;
  const loc = st.location;
  const layoutOpts = SANDBOX_LAYOUTS.map((l) => `<option value="${esc(l.id)}"${loc.mode === "layout" && loc.layoutId === l.id ? " selected" : ""}>Расстановка: ${esc(l.nameRu)}</option>`).join("");
  const sectorOpts = FLOT_SECTORS.map((s) => `<option value="sector:${esc(s.id)}"${loc.mode === "sector" && loc.sectorId === s.id ? " selected" : ""}>Участок ЛБС: ${esc(s.nameRu)}</option>`).join("");
  const pointOpt = loc.mode === "point" ? `<option value="__point__" selected>Точка на карте</option>` : "";
  const distBtns = Object.values(SANDBOX_START_DISTANCES).map((d) => `<button type="button" class="tt-btn qb-opt${st.startDistance === d.id ? " is-active" : ""}" data-pg-dist="${d.id}" aria-pressed="${st.startDistance === d.id}">${esc(d.labelRu)}</button>`).join("");
  const weatherBtns = Object.values(WEATHER_PRESETS).map((w) => `<button type="button" class="tt-btn qb-opt${st.weather.preset === w.id ? " is-active" : ""}" data-pg-weather="${w.id}">${esc(w.labelRu)}</button>`).join("");
  const todBtns = Object.values(TIME_OF_DAY_PRESETS).map((w) => `<button type="button" class="tt-btn qb-opt${st.time.timeOfDay === w.id ? " is-active" : ""}" data-pg-tod="${w.id}">${esc(w.labelRu)}</button>`).join("");
  const clockOpts = ui.clock || {};
  const check = validateSandboxSetup(st, clockOpts);
  const dates = battleDateRange(clockOpts);
  const battleDate = st.startDate ?? dates.today;
  let weatherSource = "";
  try {
    weatherSource = battleWeatherSourceForSetup(st, clockOpts) === "archive"
      ? "Погода: архив погоды за выбранную дату."
      : "Погода: прогноз на выбранную дату.";
  } catch (_) { /* Ошибка даты выводится вместе с остальными ошибками настройки. */ }
  const budgetMode = (id, label) => `<button type="button" class="tt-btn qb-opt${st.budget.mode === id ? " is-active" : ""}" data-pg-budget="${id}">${label}</button>`;
  const overBudget = !budgetOk(st);
  return `
    <div class="tt-qb-card" data-pg-screen="poligon">
      <div class="tt-drawer-head qb-head">
        <span>Полигон · батальон на батальон</span>
        <button class="tt-drawer-close" type="button" data-pg="close" aria-label="Закрыть">✕</button>
      </div>
      <div class="tt-qb-body">
        <div class="qb-col qb-col-map">
          <div class="qb-section-title">Место боя</div>
          <div class="qb-map-wrap" data-pg="mapWrap">${buildFlotMapSvg(poligonMapUi(ui))}</div>
          <div class="qb-enemy-why">Клик по карте задаёт точку боя без привязки к ЛБС.</div>
          <select class="qb-select" data-pg="location">${pointOpt}${layoutOpts}${sectorOpts}</select>
          <div class="qb-label">Ось расстановки, ° (пусто — по умолчанию)</div>
          <input type="number" class="qb-select" data-pg="axis" value="${loc.axisBearingDeg ?? ""}">
          <div class="qb-label">Дистанция начала</div>
          <div>${distBtns}</div>
          <div class="qb-label">Погода</div>
          <div>${weatherBtns}</div>
          <div class="qb-label">Время суток</div>
          <div>${todBtns}</div>
          <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end;">
            <label style="flex:1 1 140px;min-width:0;">
              <span class="qb-label" style="display:block;">Дата боя</span>
              <input type="date" class="qb-select" data-pg="startDate" required min="${esc(dates.min)}" max="${esc(dates.max)}" value="${esc(battleDate)}"
                style="display:block;box-sizing:border-box;width:100%;min-width:0;max-width:100%;min-height:44px;font-size:16px;text-align:left;color-scheme:dark;touch-action:manipulation;">
            </label>
            <label style="flex:1 1 140px;min-width:0;">
              <span class="qb-label" style="display:block;">Время начала (ЧЧ:ММ, пусто — по времени суток)</span>
              <input type="text" class="qb-select" data-pg="clock" value="${esc(st.time.startClock ?? "")}"
                style="display:block;box-sizing:border-box;width:100%;min-height:44px;font-size:16px;">
            </label>
          </div>
          <div class="qb-enemy-why" data-pg="weatherSource">Местное время (Киев). ${esc(weatherSource)}</div>
          <div class="qb-label">Seed</div>
          <input type="number" class="qb-select" data-pg="seed" value="${esc(st.seed)}">
        </div>
        <div class="qb-col qb-col-setup">
          ${sideBlock(ui, "zsu")}
          ${sideBlock(ui, "rf")}
          <div class="qb-section-title">Бюджет сил</div>
          <div>${budgetMode("equal", "Равный")}${budgetMode("arbitrary", "Произвольный")}</div>
          ${st.budget.mode === "equal"
            ? `<div class="qb-label">Общий лимит очков</div><input type="number" class="qb-select" data-pg="equalPoints" value="${esc(st.budget.equalPoints)}">`
            : `<div class="qb-label">Лимит ${esc(SANDBOX_SIDE_PROFILES.zsu.labelRu)}</div><input type="number" class="qb-select" data-pg="points" data-side="zsu" value="${esc(st.budget.points.zsu)}">
               <div class="qb-label">Лимит ${esc(SANDBOX_SIDE_PROFILES.rf.labelRu)}</div><input type="number" class="qb-select" data-pg="points" data-side="rf" value="${esc(st.budget.points.rf)}">`}
          <div class="qb-enemy-why">Очки равны численности личного состава структуры.${overBudget ? " Бюджет сил превышен." : ""}</div>
          <div class="qb-section-title">Условия победы</div>
          ${victoryBlock(ui)}
          <div class="qb-section-title">Настройка (JSON)</div>
          <textarea class="qb-select" rows="6" data-pg="json" spellcheck="false"></textarea>
          <button type="button" class="tt-btn" data-pg="exportJson">Сохранить настройку (JSON)</button>
          <button type="button" class="tt-btn" data-pg="importJson">Загрузить настройку (JSON)</button>
          <div class="qb-enemy-why" data-pg="message">${esc(ui.message || "")}</div>
          <div class="qb-enemy-why" data-pg="errors">${check.ok ? "" : esc(check.errors.join(" "))}</div>
        </div>
      </div>
      <div class="tt-qb-actions">
        <button type="button" class="tt-btn" data-pg="cancel">Отмена</button>
        <button type="button" class="tt-btn primary" data-pg="start"${check.ok && !overBudget ? "" : " disabled"}>Начать бой</button>
      </div>
    </div>`;
}

/**
 * Экран «Полигон». opts: { mount, seed, personnelFactory, onLaunch }.
 * personnelFactory передаётся в buildSandboxScenarioWithPersonnel (генератор личного состава PERSONNEL).
 * Без personnelFactory используется генератор по умолчанию из src/sandbox_personnel_factory.js;
 * personnelFactory: null оставляет отряды без бойцов (personnelPending: true).
 */
export function createPoligonModal(opts = {}) {
  const mount = opts.mount || document.body;
  let rootEl = null;
  let ui = createPoligonUiState(opts.seed, opts);
  let lastFocus = null;

  function ensureRoot() {
    if (rootEl && rootEl.isConnected) return rootEl;
    rootEl = document.createElement("section");
    rootEl.id = "ttPoligonModal";
    rootEl.className = "tt-qb-modal";
    rootEl.setAttribute("role", "dialog");
    rootEl.setAttribute("aria-modal", "true");
    rootEl.setAttribute("aria-label", "Полигон");
    rootEl.hidden = true;
    mount.appendChild(rootEl);
    rootEl.addEventListener("click", onClick);
    rootEl.addEventListener("change", onChange);
    return rootEl;
  }

  function render() {
    const prev = rootEl ? rootEl.querySelector('[data-pg="json"]') : null;
    const json = prev ? prev.value : "";
    ensureRoot().innerHTML = buildPoligonScreenHtml(ui);
    const ta = rootEl.querySelector('[data-pg="json"]');
    if (ta && json) ta.value = json;
  }

  function setMsg(text) {
    ui.message = text;
    const el = rootEl && rootEl.querySelector('[data-pg="message"]');
    if (el) el.textContent = text;
  }

  function onClick(ev) {
    const t = ev.target;
    if (t === rootEl) { close(); return; }
    const svg = t.closest ? t.closest("svg.qb-flot-svg") : null;
    if (svg) {
      const rect = svg.getBoundingClientRect();
      const scale = Math.min(rect.width / QB_MAP_WIDTH, rect.height / QB_MAP_HEIGHT) || 1;
      const offX = (rect.width - QB_MAP_WIDTH * scale) / 2;
      const offY = (rect.height - QB_MAP_HEIGHT * scale) / 2;
      const ll = unprojectSvg((ev.clientX - rect.left - offX) / scale, (ev.clientY - rect.top - offY) / scale, computeFlotBounds());
      ui.setup.location.mode = "point";
      ui.setup.location.point = { lat: Math.round(ll.lat * 1e6) / 1e6, lon: Math.round(ll.lon * 1e6) / 1e6 };
      ui.setup.location.layoutId = null;
      ui.setup.location.sectorId = null;
      render();
      return;
    }
    const btn = t.closest ? t.closest("button") : null;
    if (!btn) return;
    const st = ui.setup;
    const a = btn.getAttribute("data-pg");
    if (a === "close" || a === "cancel") { close(); return; }
    if (a === "start") { launch(); return; }
    if (a === "exportJson") {
      try {
        rootEl.querySelector('[data-pg="json"]').value = exportPoligonSetupJson(ui);
        setMsg("Настройка сохранена в JSON.");
      } catch (e) { setMsg(e.message); }
      return;
    }
    if (a === "importJson") {
      try {
        importPoligonSetupJson(ui, rootEl.querySelector('[data-pg="json"]').value);
        ui.message = "Настройка загружена.";
      } catch (e) { ui.message = "Ошибка загрузки: " + e.message; }
      render();
      return;
    }
    if (a === "addCond") {
      const side = rootEl.querySelector('[data-pg="newCondSide"]').value;
      const type = rootEl.querySelector('[data-pg="newCondType"]').value;
      const id = "v" + (st.victory.conditions.length + 1) + "_" + side + "_" + type;
      const c = { id, side, type };
      if (type === "hold_area") { c.areaId = (st.areas[0] && st.areas[0].id) || "obj_main"; c.holdTurns = 2; }
      if (type === "losses") { c.target = "enemy"; c.maxLossFraction = 0.4; }
      if (type === "reach_line") {
        if (!st.lines.length) {
          st.lines.push({ id: "line_main", nameRu: "Рубеж", points: [{ alongM: -1500, acrossM: 0 }, { alongM: 1500, acrossM: 0 }] });
        }
        c.lineId = st.lines[0].id;
        c.minFraction = 0.5;
      }
      st.victory.conditions.push(c);
      render();
      return;
    }
    const del = btn.getAttribute("data-pg-delcond");
    if (del !== null) { st.victory.conditions.splice(Number(del), 1); render(); return; }
    const task = btn.getAttribute("data-pg-task");
    if (task) { st.sides[task].task.type = btn.dataset.value; render(); return; }
    const ctrl = btn.getAttribute("data-pg-control");
    if (ctrl) {
      st.sides[ctrl].control = btn.dataset.value;
      // Игрок выбирает свою сторону: другая сторона управляется ИИ.
      if (btn.dataset.value === "human") st.sides[ctrl === "zsu" ? "rf" : "zsu"].control = "ai";
      render();
      return;
    }
    const dep = btn.getAttribute("data-pg-deploy");
    if (dep) {
      st.sides[dep].deploySide = btn.dataset.value;
      const other = dep === "zsu" ? "rf" : "zsu";
      st.sides[other].deploySide = btn.dataset.value === "left" ? "right" : "left";
      render();
      return;
    }
    const dist = btn.getAttribute("data-pg-dist");
    if (dist) { st.startDistance = dist; render(); return; }
    const w = btn.getAttribute("data-pg-weather");
    if (w) { st.weather.preset = w; render(); return; }
    const tod = btn.getAttribute("data-pg-tod");
    if (tod) { st.time.timeOfDay = tod; render(); return; }
    const bm = btn.getAttribute("data-pg-budget");
    if (bm) { st.budget.mode = bm; render(); }
  }

  function onChange(ev) {
    const t = ev.target;
    if (!t || !t.getAttribute) return;
    const a = t.getAttribute("data-pg");
    const st = ui.setup;
    if (a === "structure") { st.sides[t.getAttribute("data-side")].structureId = t.value; render(); return; }
    if (a === "location") {
      const v = t.value;
      if (v === "__point__") return;
      if (v.startsWith("sector:")) {
        st.location.mode = "sector";
        st.location.sectorId = v.slice(7);
        st.location.layoutId = null;
        st.location.point = null;
      } else {
        st.location.mode = "layout";
        st.location.layoutId = v;
        st.location.sectorId = null;
        st.location.point = null;
      }
      render();
      return;
    }
    if (a === "axis") { st.location.axisBearingDeg = t.value === "" ? null : Number(t.value); render(); return; }
    if (a === "clock") { st.time.startClock = t.value.trim() === "" ? null : t.value.trim(); render(); return; }
    if (a === "startDate") { st.startDate = t.value; render(); return; }
    if (a === "seed") { st.seed = Math.floor(Number(t.value)) || 0; render(); return; }
    if (a === "maxTurns") { st.victory.maxTurns = Math.floor(Number(t.value)); render(); return; }
    if (a === "equalPoints") { st.budget.equalPoints = Number(t.value); render(); return; }
    if (a === "points") { st.budget.points[t.getAttribute("data-side")] = Number(t.value); render(); }
  }

  function launch() {
    const setup = poligonSetupFromUi(ui);
    const clock = ui.clock || {};
    const check = validateSandboxSetup(setup, clock);
    if (!check.ok || !budgetOk(setup)) {
      setMsg(check.ok ? "Бюджет сил превышен." : check.errors.join(" "));
      return null;
    }
    const scenario = buildSandboxScenarioWithPersonnel(setup, { ...clock, ...(opts.personnelFactory !== undefined ? { personnelFactory: opts.personnelFactory } : {}) });
    if (typeof opts.onLaunch === "function") opts.onLaunch(scenario, setup);
    close();
    return scenario;
  }

  function open() {
    const el = ensureRoot();
    lastFocus = typeof document !== "undefined" ? document.activeElement : null;
    render();
    el.hidden = false;
  }

  function close() {
    if (rootEl) rootEl.hidden = true;
    if (lastFocus && typeof lastFocus.focus === "function") {
      try { lastFocus.focus({ preventScroll: true }); } catch {}
    }
  }

  return {
    open,
    close,
    isOpen: () => !!rootEl && !rootEl.hidden,
    getUiState: () => ui,
    getSetup: () => poligonSetupFromUi(ui),
    exportJson: () => exportPoligonSetupJson(ui),
    importJson: (json) => { importPoligonSetupJson(ui, json); if (rootEl) render(); return ui; },
    launch,
  };
}

export default createQuickBattleModal;
