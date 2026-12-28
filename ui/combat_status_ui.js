// ui/combat_status_ui.js — статус огня и остановки отряда в карточке и итог хода.
// Показывает только то, что вернул движок: getUnitCombatStatus(state, unitId) и buildTurnSummary(state, report, side).
// Причины в интерфейсе не вычисляются. Модуль не зависит от основного приложения.

export const COMBAT_STATUS_UI_VERSION = "1.0.0";

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export const FIRE_MODE_RU = Object.freeze({
  auto: "авто",
  off: "выключен",
  commanded: "по приказу",
});

export const UNIT_STATUS_RU = Object.freeze({
  no_comms: "нет связи",
  no_ammo: "нет БК",
  halted: "остановлен",
  no_fire: "не ведёт огонь",
});

function isNum(v) { return typeof v === "number" && Number.isFinite(v); }
function str(v) { return typeof v === "string" && v.trim() ? v : null; }

/**
 * Модель блока статуса отряда.
 * status — результат getUnitCombatStatus; null, если движок его не дал.
 */
export function buildUnitCombatStatusModel(status) {
  if (!status || typeof status !== "object") {
    return { available: false, unitId: null };
  }
  const fire = status.fire && typeof status.fire === "object" ? status.fire : {};
  const mode = typeof fire.mode === "string" ? fire.mode : null;
  const st = typeof status.status === "string" && UNIT_STATUS_RU[status.status] ? status.status : null;
  return {
    available: true,
    unitId: status.unitId ?? null,
    fireMode: mode,
    fireModeRu: mode ? (FIRE_MODE_RU[mode] || mode) : "—",
    canFire: typeof fire.canFire === "boolean" ? fire.canFire : null,
    fireReason: str(fire.reason),
    fireReasonRu: str(fire.reasonRu),
    halted: status.halted === true,
    haltReasonRu: str(status.haltReasonRu),
    noAmmo: status.noAmmo === true,
    noComms: status.noComms === true,
    status: st,
    statusRu: str(status.statusRu) || (st ? UNIT_STATUS_RU[st] : null),
    suppression: isNum(status.suppression) ? status.suppression : null,
    suppressionThreshold: isNum(status.suppressionThreshold) ? status.suppressionThreshold : null,
  };
}

/**
 * HTML блока статуса для одного из двух существующих видов карточки.
 * view: "compact" — свёрнутая карточка (.tt-peek); "expanded" — развёрнутая (.tt-detail-grid).
 */
export function renderUnitCombatStatusHtml(model, view = "expanded") {
  const m = model || { available: false };
  if (!m.available) return "";
  const compact = view === "compact";
  const p = [];
  p.push('<div class="chu-status' + (compact ? " chu-status-compact" : "") + '" data-combat-status="' + (compact ? "compact" : "expanded") + '"'
    + (m.status ? ' data-status="' + escapeHtml(m.status) + '"' : "") + ">");
  if (m.statusRu) p.push('<span class="chu-status-badge" data-status="' + escapeHtml(m.status || "") + '">' + escapeHtml(m.statusRu) + "</span>");
  p.push('<span class="chu-status-line" data-fire-mode="' + escapeHtml(m.fireMode || "") + '">Огонь: <b>' + escapeHtml(m.fireModeRu) + "</b></span>");
  if (m.fireReasonRu) p.push('<span class="chu-status-line" data-fire-reason="' + escapeHtml(m.fireReason || "") + '">Не ведёт огонь: ' + escapeHtml(m.fireReasonRu) + "</span>");
  if (m.halted || m.haltReasonRu) p.push('<span class="chu-status-line" data-halt="' + (m.halted ? "1" : "0") + '">Остановка: ' + escapeHtml(m.haltReasonRu || "причина не указана") + "</span>");
  if (!compact && m.suppression !== null) {
    p.push('<span class="chu-status-line" data-suppression="' + escapeHtml(m.suppression) + '">Подавление: ' + Math.round(m.suppression)
      + (m.suppressionThreshold !== null ? " (порог " + Math.round(m.suppressionThreshold) + ")" : "") + "</span>");
  }
  p.push("</div>");
  return p.join("");
}

/** Удобная обёртка: вызывает getUnitCombatStatus и возвращает HTML для вида карточки. */
export function renderUnitCombatStatusForCard(deps = {}, state, unitId, view = "expanded") {
  if (typeof deps.getUnitCombatStatus !== "function" || !unitId) return "";
  let status = null;
  try { status = deps.getUnitCombatStatus(state, unitId); } catch { status = null; }
  return renderUnitCombatStatusHtml(buildUnitCombatStatusModel(status), view);
}

function ownRow(r) {
  const meta = [];
  if (isNum(r.movedM)) meta.push("пройдено " + Math.round(r.movedM) + " м");
  if (isNum(r.ammoSpent)) meta.push("расход БК " + Math.round(r.ammoSpent));
  if (isNum(r.wounded) && r.wounded > 0) meta.push("ранено " + r.wounded);
  if (isNum(r.kia) && r.kia > 0) meta.push("погибло " + r.kia);
  if (isNum(r.suppression)) meta.push("подавление " + Math.round(r.suppression));
  return {
    unitId: r.unitId ?? null,
    nameRu: r.nameRu || r.unitId || "",
    textRu: str(r.textRu) || "",
    haltReasonRu: str(r.haltReasonRu),
    fireReasonRu: str(r.fireReasonRu),
    metaRu: meta.join(" · "),
  };
}

function enemyRow(r) {
  return {
    contactId: r.contactId ?? null,
    labelRu: r.labelRu || r.contactId || "Контакт",
    contactLevel: r.contactLevel ?? null,
    bdaRu: str(r.bdaRu),
    textRu: str(r.textRu) || "",
  };
}

/** Модель итога хода: свои строки из own, противник только из enemy. */
export function buildTurnSummaryModel(summary) {
  const s = summary && typeof summary === "object" ? summary : {};
  return {
    turn: isNum(s.turn) ? s.turn : null,
    own: (Array.isArray(s.own) ? s.own : []).filter(Boolean).map(ownRow),
    enemy: (Array.isArray(s.enemy) ? s.enemy : []).filter(Boolean).map(enemyRow),
  };
}

export function renderTurnSummaryHtml(model, opts = {}) {
  const m = model || { turn: null, own: [], enemy: [] };
  const open = opts.open === true;
  const p = [];
  p.push('<details class="chu-turn-summary" data-turn-summary="' + (m.turn ?? "") + '"' + (open ? " open" : "") + ">");
  p.push("<summary>Итог хода" + (m.turn !== null ? " " + escapeHtml(m.turn) : "") + " · своих: " + m.own.length + " · контактов: " + m.enemy.length + "</summary>");
  p.push('<div class="chu-turn-summary-body">');
  p.push('<div class="chu-turn-group">Свои подразделения</div>');
  if (!m.own.length) p.push('<div class="chu-turn-empty">Нет данных</div>');
  for (const r of m.own) {
    p.push('<div class="chu-turn-row" data-turn-unit="' + escapeHtml(r.unitId ?? "") + '"><strong>' + escapeHtml(r.nameRu) + "</strong>");
    if (r.textRu) p.push("<div>" + escapeHtml(r.textRu) + "</div>");
    if (r.haltReasonRu) p.push('<div class="chu-turn-meta">Остановка: ' + escapeHtml(r.haltReasonRu) + "</div>");
    if (r.fireReasonRu) p.push('<div class="chu-turn-meta">Огонь: ' + escapeHtml(r.fireReasonRu) + "</div>");
    if (r.metaRu) p.push('<div class="chu-turn-meta">' + escapeHtml(r.metaRu) + "</div>");
    p.push("</div>");
  }
  p.push('<div class="chu-turn-group">Противник (по данным разведки)</div>');
  if (!m.enemy.length) p.push('<div class="chu-turn-empty">Контактов нет</div>');
  for (const r of m.enemy) {
    p.push('<div class="chu-turn-row" data-turn-contact="' + escapeHtml(r.contactId ?? "") + '"><strong>' + escapeHtml(r.labelRu) + "</strong>");
    if (r.textRu) p.push("<div>" + escapeHtml(r.textRu) + "</div>");
    if (r.bdaRu) p.push('<div class="chu-turn-meta">Оценка поражений: ' + escapeHtml(r.bdaRu) + "</div>");
    p.push("</div>");
  }
  p.push("</div></details>");
  return p.join("");
}

/**
 * Подключает панель итога хода. update(report) пересчитывает через buildTurnSummary и сохраняет раскрытие.
 */
export function mountTurnSummary(container, deps = {}, options = {}) {
  if (!container) throw new TypeError("mountTurnSummary: нужен контейнер");
  const stateOf = () => (typeof deps.getState === "function" ? deps.getState() : (options.state ?? deps.state));
  let lastReport = options.report ?? null;
  let model = buildTurnSummaryModel(null);

  function isOpen() {
    const d = container.querySelector?.("details.chu-turn-summary");
    return d ? Boolean(d.open) : options.open === true;
  }

  function update(report = lastReport) {
    lastReport = report;
    const state = stateOf();
    const side = options.side ?? deps.side ?? state?.playerSide ?? "zsu";
    let summary = null;
    if (typeof deps.buildTurnSummary === "function") {
      try { summary = deps.buildTurnSummary(state, report, side); } catch { summary = null; }
    }
    model = buildTurnSummaryModel(summary);
    container.innerHTML = renderTurnSummaryHtml(model, { open: isOpen() });
    return model;
  }

  update(lastReport);
  return { update, getModel: () => model };
}
