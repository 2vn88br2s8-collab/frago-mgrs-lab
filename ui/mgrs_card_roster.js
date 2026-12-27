// ui/mgrs_card_roster.js — Точка подключения Волны 2 (@FRAGO):
// Карточка подразделения и бойцов, IFAK/CLS медпомощь, MGRS/грунт в шапке и журнал боя.

import { renderTacticalSymbolSvg } from "../src/nato_symbol_renderer.js";
import { snapshotMedical } from "../src/soldier_model.js";

export const CARD_ROSTER_CONTRACT_VERSION = "1.0.0";

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function clampPct(v) {
  return Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
}

/**
 * Обновляет телеметрию в верхней шапке (MGRS, грунт, слой/масштаб, ход/время).
 * @param {object} ctx { root, state, viewport, cursorWorld }
 */
export function renderHeaderTelemetry({ root, state, viewport, cursorWorld } = {}) {
  if (!root || !state) return;
  const q = (name) => root.querySelector(`[data-tt="${name}"]`);

  const scenEl = q("scenario");
  if (scenEl) scenEl.textContent = state.scenarioName || "Гостомель · MGRS";

  const turnEl = q("turn");
  if (turnEl) turnEl.textContent = `Ход ${state.turn}/${state.maxTurns}`;

  const timeEl = q("time");
  if (timeEl) timeEl.textContent = state.clock || "11:00";

  const phaseEl = q("phase");
  if (phaseEl) phaseEl.textContent = state.phaseLabel || "Планирование: ЗСУ";

  const dotEl = q("sideDot");
  if (dotEl) dotEl.classList.toggle("rf", state.activeSide === "rf");

  const mgrsEl = q("weather");
  if (mgrsEl) {
    const refMgrs = cursorWorld?.mgrs || state.activeMgrs || "36UUB0129709498";
    mgrsEl.textContent = `MGRS ${refMgrs}`;
  }

  const layerEl = q("layer");
  if (layerEl) {
    const soilName = cursorWorld?.soil?.textureRu || cursorWorld?.soil?.usdaClass || state.activeSoilLabel || "суглинок";
    const scale = viewport?.scaleLabel || "1:25 000";
    layerEl.textContent = `2D · ${scale} · ${soilName}`;
  }
}

/**
 * Формирует компактную сводку (Состояние 1 / peek) для мобильной карточки подразделения.
 * @param {object} unit
 * @param {object} state
 */
export function renderUnitCardSummary(unit, state) {
  const soldiers = unit?.soldiers || [];
  const total = soldiers.length || 1;
  const alive = soldiers.filter((s) => s && s.alive !== false).length;
  const wia = soldiers.filter((s) => s && s.alive !== false && s.medical?.worstWound && s.medical.worstWound !== "none").length;
  const hpPct = clampPct((alive / total) * 100);
  const readyPct = clampPct(100 - (unit.suppression || 0));
  const ammoPct = clampPct(unit.ammoPct ?? 100);

  const statusKey = alive === 0 ? "broken" : (wia > 0 ? "suppressed" : "ready");
  const statusLabel = alive === 0 ? "ВЫБЫЛ" : (wia > 0 ? `РАНЕНЫХ: ${wia}` : "ГОТОВ");
  const sideLabel = unit.side === "rf" ? "РФ · " + (unit.mgrs || "") : "ЗСУ · " + (unit.mgrs || "");

  let symbolHtml = "";
  try {
    symbolHtml = renderTacticalSymbolSvg({
      kind: "unit",
      affiliation: unit.side === "rf" ? "hostile" : "friendly",
      label: unit.shortName || unit.name,
    }, { size: 46 });
  } catch (_) {
    symbolHtml = `<span style="font-weight:700;font-size:12px">${esc(unit.shortName || "ОТР")}</span>`;
  }

  const barsHtml = `
    <div class="tt-bar"><span class="tt-bar-l">Л/с</span><span class="tt-bar-track"><i class="tt-bar-fill hp" style="width:${hpPct}%"></i></span><span class="tt-bar-v">${alive}/${total}</span></div>
    <div class="tt-bar"><span class="tt-bar-l">БК</span><span class="tt-bar-track"><i class="tt-bar-fill ammo" style="width:${ammoPct}%"></i></span><span class="tt-bar-v">${ammoPct}%</span></div>
    <div class="tt-bar"><span class="tt-bar-l">Боесп.</span><span class="tt-bar-track"><i class="tt-bar-fill org" style="width:${readyPct}%"></i></span><span class="tt-bar-v">${readyPct}%</span></div>
  `;

  return {
    name: unit.name || "Подразделение",
    sideLabel,
    statusKey,
    statusLabel,
    symbolHtml,
    barsHtml,
  };
}

/**
 * Рендерит раскрытое состояние карточки (Состояние 2): список бойцов, IFAK/CLS, оружие.
 * @param {HTMLElement} container
 * @param {object} unit
 * @param {object} state
 * @param {object} [callbacks] { onMedicalAction(unitId, soldierId, actionId), onOpenRadial(unitId) }
 */
export function renderUnitCardRoster(container, unit, state, callbacks = {}) {
  if (!container || !unit) return;
  const soldiers = unit.soldiers || [];
  const rows = soldiers.map((s) => {
    const snap = snapshotMedical(s);
    const wound = snap.worstWound || "none";
    const woundLabel = wound === "none" ? "Норма" : (wound === "light" ? "Лёгкое" : (wound === "moderate" ? "Среднее" : "Тяжёлое"));
    const badgeCls = wound === "none" ? "ok" : (wound === "light" ? "warn" : "crit");
    const weapon = s.loadout?.primaryWeaponId || s.primaryWeaponId || "ak74";
    const role = s.billetRu || s.billetId || "Стрелок";
    const showMed = s.alive !== false && wound !== "none";
    return `
      <div class="mgrs-soldier-row" data-soldier-id="${esc(s.id)}">
        <div class="mgrs-soldier-main">
          <strong>${esc(s.fullName || s.name || s.id)}</strong>
          <small>${esc(role)} · ${esc(weapon)}</small>
        </div>
        <div class="mgrs-soldier-actions">
          <span class="mgrs-med-badge ${badgeCls}">${esc(woundLabel)}</span>
          ${showMed ? `<button type="button" class="mgrs-ifak-btn" data-med-action="tourniquet" data-unit-id="${esc(unit.id)}" data-soldier-id="${esc(s.id)}">IFAK</button>` : ""}
        </div>
      </div>
    `;
  }).join("");

  container.innerHTML = `
    <div class="tt-detail-grid">
      <div class="tt-detail-block">
        <h4>Координаты и приказы</h4>
        <div class="mgrs-meta-line">MGRS: <b>${esc(unit.mgrs || "—")}</b></div>
        <div class="mgrs-meta-line">Грунт: <b>${esc(unit.soilLabel || "суглинок")}</b> · Подавление: <b>${unit.suppression || 0}%</b></div>
        <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap">
          <button type="button" class="tt-btn primary" data-roster-radial="${esc(unit.id)}" style="min-height:36px;padding:0 12px">Радиальное меню приказов</button>
        </div>
      </div>
      <div class="tt-detail-block">
        <h4>Личный состав (${soldiers.length}) · IFAK / CLS</h4>
        <div class="mgrs-roster-list">${rows || '<div class="muted">Нет данных о бойцах</div>'}</div>
      </div>
    </div>
  `;

  container.querySelectorAll("[data-med-action]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (typeof callbacks.onMedicalAction === "function") {
        callbacks.onMedicalAction(btn.dataset.unitId, btn.dataset.soldierId, btn.dataset.medAction);
      }
    });
  });

  const radBtn = container.querySelector("[data-roster-radial]");
  if (radBtn) {
    radBtn.addEventListener("click", () => {
      if (typeof callbacks.onOpenRadial === "function") {
        callbacks.onOpenRadial(radBtn.dataset.rosterRadial);
      }
    });
  }
}

/**
 * Рендерит журнал боя в шторке «Журнал».
 * @param {HTMLElement} container
 * @param {Array<object>} entries
 */
export function renderBattleLog(container, entries = []) {
  if (!container) return;
  if (!entries.length) {
    container.innerHTML = '<div class="muted" style="padding:8px">Журнал событий пуст.</div>';
    return;
  }
  container.innerHTML = entries.slice().reverse().map((e) => `
    <div class="tt-log-item">
      <div class="tt-log-meta">${esc(e.time || "11:00")} · ${esc(e.kind || "событие")}</div>
      <div class="tt-log-text">${esc(e.text)}</div>
    </div>
  `).join("");
}
