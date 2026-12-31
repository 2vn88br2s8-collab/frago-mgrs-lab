// ui/engineering_ui.js — панель выбора инженерных заграждений отделения и блок запаса.
// Тёмный тактический стиль, крупные кнопки для экрана телефона 390×844.
// Не зависит от основного приложения; принимает doc и container извне.

import {
  ENGINEERING_RULES,
  getEngineeringStock,
  previewSquadObstacle,
} from "../src/engineering.js";

export const ENGINEERING_UI_VERSION = "1.0.0";

const KINDS = Object.freeze([
  Object.freeze({ id: "mines", labelRu: "Мины" }),
  Object.freeze({ id: "wire", labelRu: "Проволока" }),
]);

const MINE_TYPES = Object.freeze([
  Object.freeze({ id: "ap", labelRu: "ПП мины", shortRu: "против пехоты" }),
  Object.freeze({ id: "at", labelRu: "ПТ мины", shortRu: "против ОВТ" }),
]);

const LAYOUTS = Object.freeze([
  Object.freeze({ id: "front", labelRu: "Фронт", lengthHintRu: "100 м" }),
  Object.freeze({ id: "flank_left", labelRu: "Левый фланг", lengthHintRu: "50 м" }),
  Object.freeze({ id: "flank_right", labelRu: "Правый фланг", lengthHintRu: "50 м" }),
  Object.freeze({ id: "flanks_both", labelRu: "Оба фланга", lengthHintRu: "2×50 м" }),
]);

const DISTANCE_PRESETS = Object.freeze([20, 30, 40, 50]);

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function formatTurnsRu(durationMin) {
  const turnMin = ENGINEERING_RULES?.turnDefaults?.turnDurationMin || 10;
  const turns = Math.max(1, Math.ceil(durationMin / turnMin));
  const word = turns === 1 ? "ход" : (turns >= 2 && turns <= 4 ? "хода" : "ходов");
  return turns + " " + word;
}

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function setHidden(node, hidden) {
  if (!node) return;
  node.hidden = Boolean(hidden);
  if (hidden) node.setAttribute("hidden", "");
  else node.removeAttribute("hidden");
}

function setActiveClass(node, active) {
  const base = String(node.className || "").replace(/\bis-active\b/g, "").trim();
  node.className = active ? (base ? base + " is-active" : "is-active") : base;
  node.setAttribute("aria-pressed", active ? "true" : "false");
}

/**
 * renderEngineeringStock(unit) → HTML-фрагмент остатка инженерного запаса для карточки подразделения.
 */
export function renderEngineeringStock(unit) {
  const stock = getEngineeringStock(unit);
  const items = [
    { key: "apMines", label: "ПП мины", val: stock.apMines + " шт.", empty: stock.apMines <= 0 },
    { key: "atMines", label: "ПТ мины", val: stock.atMines + " шт.", empty: stock.atMines <= 0 },
    { key: "wireM", label: "Проволока", val: stock.wireM + " м", empty: stock.wireM <= 0 },
  ];
  const rows = items.map((it) =>
    '<span class="eng-stock-item" data-stock-key="' + escapeHtml(it.key) + '">'
    + '<span class="eng-stock-label">' + escapeHtml(it.label) + ':</span> '
    + '<span class="eng-stock-val' + (it.empty ? " is-empty" : "") + '">' + escapeHtml(it.val) + '</span>'
    + '</span>'
  ).join("");
  return '<div class="eng-stock-card" data-component="engineering-stock">'
    + '<div class="eng-stock-title">Инженерный запас</div>'
    + '<div class="eng-stock-items">' + rows + '</div>'
    + '</div>';
}

/**
 * openEngineeringPanel({ doc, container, unit, engineeringState, mode: "now"|"chain", onConfirm(request), onClose })
 * → { close, element }
 *
 * engineeringState: полное состояние игры (state.engineering) или непосредственно объект engineering-состояния.
 */
export function openEngineeringPanel(opts = {}) {
  const doc = opts.doc || (typeof document !== "undefined" ? document : null);
  if (!doc) throw new Error("openEngineeringPanel: требуется doc");
  const container = opts.container || doc.body || null;
  const unit = opts.unit || null;
  const engineeringState = opts.engineeringState || null;
  const mode = opts.mode === "chain" ? "chain" : "now";
  const onConfirm = typeof opts.onConfirm === "function" ? opts.onConfirm : null;
  const onClose = typeof opts.onClose === "function" ? opts.onClose : null;

  const geom = ENGINEERING_RULES?.geometry || {};
  const minDist = geom.minDistanceM ?? 20;
  const maxDist = geom.maxDistanceM ?? 50;
  const defDist = geom.defaultDistanceM ?? 30;

  const uiState = {
    kind: "mines",
    mineType: "ap",
    layout: "front",
    distanceM: clamp(defDist, minDist, maxDist),
  };

  function checkOption(kind, mineType, layout, distanceM = uiState.distanceM) {
    const req = kind === "mines"
      ? { kind: "mines", layout, mineType, distanceM }
      : { kind: "wire", layout, distanceM };
    return previewSquadObstacle(engineeringState, unit, req);
  }

  function bestAvailableForMineType(mineType) {
    for (const l of LAYOUTS) {
      const p = checkOption("mines", mineType, l.id);
      if (p.ok) return { ok: true, layout: l.id, preview: p };
    }
    const fallback = checkOption("mines", mineType, "flank_left");
    return { ok: false, reasonRu: fallback.reasonRu || "Недоступно", preview: fallback };
  }

  function bestAvailableForKind(kind) {
    if (kind === "wire") {
      for (const l of LAYOUTS) {
        const p = checkOption("wire", null, l.id);
        if (p.ok) return { ok: true, layout: l.id, preview: p };
      }
      const fallback = checkOption("wire", null, "flank_left");
      return { ok: false, reasonRu: fallback.reasonRu || "Недоступно", preview: fallback };
    }
    for (const mt of MINE_TYPES) {
      const r = bestAvailableForMineType(mt.id);
      if (r.ok) return { ok: true, mineType: mt.id, layout: r.layout, preview: r.preview };
    }
    const fallback = checkOption("mines", "ap", "flank_left");
    return { ok: false, reasonRu: fallback.reasonRu || "Нет запаса мин", preview: fallback };
  }

  // Подбираем стартовый доступный вариант, если базовый (mines/ap/front) недоступен.
  if (!checkOption(uiState.kind, uiState.mineType, uiState.layout).ok) {
    const mAvail = bestAvailableForKind("mines");
    if (mAvail.ok) {
      uiState.kind = "mines";
      uiState.mineType = mAvail.mineType;
      uiState.layout = mAvail.layout;
    } else {
      const wAvail = bestAvailableForKind("wire");
      if (wAvail.ok) {
        uiState.kind = "wire";
        uiState.layout = wAvail.layout;
      }
    }
  }

  // Корневой элемент панели
  const root = el(doc, "div", "eng-panel");
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-label", "Инженерные заграждения отделения");
  root.setAttribute("data-component", "engineering-panel");
  root.setAttribute("data-mode", mode);

  // Шапка
  const header = el(doc, "div", "eng-header");
  const titleWrap = el(doc, "div", "eng-title-wrap");
  const title = el(doc, "h3", "eng-title", mode === "chain" ? "Заграждение в цепочку" : "Установка заграждения");
  const unitName = unit?.name || unit?.callsign || unit?.id || "Отделение";
  const subtitle = el(doc, "div", "eng-subtitle", unitName);
  titleWrap.appendChild(title);
  titleWrap.appendChild(subtitle);
  const closeBtn = el(doc, "button", "eng-close-btn", "×");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "Закрыть");
  closeBtn.setAttribute("data-action", "close");
  header.appendChild(titleWrap);
  header.appendChild(closeBtn);
  root.appendChild(header);

  // 1. Выбор типа заграждения (Мины / Проволока)
  const kindSec = el(doc, "div", "eng-section");
  kindSec.appendChild(el(doc, "div", "eng-section-label", "Тип заграждения"));
  const kindGrid = el(doc, "div", "eng-grid-2");
  const kindButtons = new Map();
  for (const k of KINDS) {
    const btn = el(doc, "button", "eng-opt-btn");
    btn.type = "button";
    btn.setAttribute("data-kind", k.id);
    const main = el(doc, "span", "eng-opt-main", k.labelRu);
    const sub = el(doc, "span", "eng-opt-sub", "");
    btn.appendChild(main);
    btn.appendChild(sub);
    kindGrid.appendChild(btn);
    kindButtons.set(k.id, { btn, main, sub });
  }
  kindSec.appendChild(kindGrid);
  root.appendChild(kindSec);

  // 2. Выбор типа мин (ПП / ПТ)
  const mineSec = el(doc, "div", "eng-section");
  mineSec.setAttribute("data-section", "mine-type");
  mineSec.appendChild(el(doc, "div", "eng-section-label", "Тип мин"));
  const mineGrid = el(doc, "div", "eng-grid-2");
  const mineButtons = new Map();
  for (const mt of MINE_TYPES) {
    const btn = el(doc, "button", "eng-opt-btn");
    btn.type = "button";
    btn.setAttribute("data-mine-type", mt.id);
    const main = el(doc, "span", "eng-opt-main", mt.labelRu);
    const sub = el(doc, "span", "eng-opt-sub", mt.shortRu);
    btn.appendChild(main);
    btn.appendChild(sub);
    mineGrid.appendChild(btn);
    mineButtons.set(mt.id, { btn, main, sub, shortRu: mt.shortRu });
  }
  mineSec.appendChild(mineGrid);
  root.appendChild(mineSec);

  // 3. Выбор расположения
  const layoutSec = el(doc, "div", "eng-section");
  layoutSec.appendChild(el(doc, "div", "eng-section-label", "Расположение"));
  const layoutGrid = el(doc, "div", "eng-grid-2");
  const layoutButtons = new Map();
  for (const l of LAYOUTS) {
    const btn = el(doc, "button", "eng-opt-btn");
    btn.type = "button";
    btn.setAttribute("data-layout", l.id);
    const main = el(doc, "span", "eng-opt-main", l.labelRu);
    const sub = el(doc, "span", "eng-opt-sub", l.lengthHintRu);
    btn.appendChild(main);
    btn.appendChild(sub);
    layoutGrid.appendChild(btn);
    layoutButtons.set(l.id, { btn, main, sub, lengthHintRu: l.lengthHintRu });
  }
  layoutSec.appendChild(layoutGrid);
  root.appendChild(layoutSec);

  // 4. Удаление 20–50 м
  const distSec = el(doc, "div", "eng-section");
  const distLabelRow = el(doc, "div", "eng-section-label");
  distLabelRow.appendChild(el(doc, "span", "", "Удаление от отделения"));
  const distValueEl = el(doc, "span", "eng-dist-value", uiState.distanceM + " м");
  distValueEl.setAttribute("data-field", "distance-value");
  distLabelRow.appendChild(distValueEl);
  distSec.appendChild(distLabelRow);

  const rangeInput = el(doc, "input", "eng-range");
  rangeInput.type = "range";
  rangeInput.setAttribute("min", String(minDist));
  rangeInput.setAttribute("max", String(maxDist));
  rangeInput.setAttribute("step", "5");
  rangeInput.value = String(uiState.distanceM);
  rangeInput.setAttribute("data-field", "distance-range");
  distSec.appendChild(rangeInput);

  const distPresetGrid = el(doc, "div", "eng-grid-4");
  const distPresetButtons = new Map();
  for (const d of DISTANCE_PRESETS) {
    const btn = el(doc, "button", "eng-dist-btn", d + " м");
    btn.type = "button";
    btn.setAttribute("data-distance", String(d));
    distPresetGrid.appendChild(btn);
    distPresetButtons.set(d, btn);
  }
  distSec.appendChild(distPresetGrid);
  root.appendChild(distSec);

  // 5. Сводка: остаток, расход, время установки
  const summary = el(doc, "div", "eng-summary");
  summary.setAttribute("data-section", "summary");

  function makeSummaryRow(keyText, fieldName) {
    const row = el(doc, "div", "eng-summary-row");
    row.appendChild(el(doc, "span", "eng-summary-key", keyText));
    const val = el(doc, "span", "eng-summary-val", "—");
    val.setAttribute("data-field", fieldName);
    row.appendChild(val);
    summary.appendChild(row);
    return val;
  }

  const stockValEl = makeSummaryRow("Остаток запаса", "stock-before");
  const costValEl = makeSummaryRow("Расход", "cost");
  const afterValEl = makeSummaryRow("Остаток после", "stock-after");
  const timeValEl = makeSummaryRow("Время установки", "duration");
  root.appendChild(summary);

  // Причина недоступности (если текущий выбор невозможен)
  const reasonEl = el(doc, "div", "eng-reason", "");
  reasonEl.setAttribute("data-field", "reason");
  setHidden(reasonEl, true);
  root.appendChild(reasonEl);

  // Кнопки действий
  const actions = el(doc, "div", "eng-actions");
  const cancelBtn = el(doc, "button", "eng-btn", "Отмена");
  cancelBtn.type = "button";
  cancelBtn.setAttribute("data-action", "cancel");
  const confirmLabel = mode === "chain" ? "В цепочку" : "Установить";
  const confirmBtn = el(doc, "button", "eng-btn eng-btn-primary", confirmLabel);
  confirmBtn.type = "button";
  confirmBtn.setAttribute("data-action", "confirm");
  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);
  root.appendChild(actions);

  function buildCurrentRequest() {
    if (uiState.kind === "mines") {
      return {
        kind: "mines",
        layout: uiState.layout,
        mineType: uiState.mineType,
        distanceM: uiState.distanceM,
      };
    }
    return {
      kind: "wire",
      layout: uiState.layout,
      distanceM: uiState.distanceM,
    };
  }

  function updateView() {
    const stock = getEngineeringStock(unit);

    // Обновляем кнопки типа заграждения
    for (const k of KINDS) {
      const entry = kindButtons.get(k.id);
      const avail = bestAvailableForKind(k.id);
      entry.btn.disabled = !avail.ok;
      setActiveClass(entry.btn, uiState.kind === k.id);
      if (avail.ok) {
        entry.btn.removeAttribute("data-disabled-reason");
        entry.btn.removeAttribute("title");
        entry.sub.textContent = k.id === "mines"
          ? ("ПП: " + stock.apMines + " · ПТ: " + stock.atMines)
          : ("Запас: " + stock.wireM + " м");
      } else {
        entry.btn.setAttribute("data-disabled-reason", avail.reasonRu);
        entry.btn.setAttribute("title", avail.reasonRu);
        entry.sub.textContent = avail.reasonRu;
      }
    }

    // Секция типа мин видна только для kind === "mines"
    setHidden(mineSec, uiState.kind !== "mines");
    if (uiState.kind === "mines") {
      for (const mt of MINE_TYPES) {
        const entry = mineButtons.get(mt.id);
        const avail = bestAvailableForMineType(mt.id);
        entry.btn.disabled = !avail.ok;
        setActiveClass(entry.btn, uiState.mineType === mt.id);
        const qty = mt.id === "ap" ? stock.apMines : stock.atMines;
        if (avail.ok) {
          entry.btn.removeAttribute("data-disabled-reason");
          entry.btn.removeAttribute("title");
          entry.sub.textContent = entry.shortRu + " · " + qty + " шт.";
        } else {
          entry.btn.setAttribute("data-disabled-reason", avail.reasonRu);
          entry.btn.setAttribute("title", avail.reasonRu);
          entry.sub.textContent = avail.reasonRu;
        }
      }
    }

    // Обновляем кнопки расположения и при необходимости переключаем на первый доступный
    let currentLayoutOk = checkOption(uiState.kind, uiState.mineType, uiState.layout).ok;
    if (!currentLayoutOk) {
      for (const l of LAYOUTS) {
        if (checkOption(uiState.kind, uiState.mineType, l.id).ok) {
          uiState.layout = l.id;
          currentLayoutOk = true;
          break;
        }
      }
    }

    for (const l of LAYOUTS) {
      const entry = layoutButtons.get(l.id);
      const p = checkOption(uiState.kind, uiState.mineType, l.id);
      entry.btn.disabled = !p.ok;
      setActiveClass(entry.btn, uiState.layout === l.id);
      if (p.ok) {
        entry.btn.removeAttribute("data-disabled-reason");
        entry.btn.removeAttribute("title");
        entry.sub.textContent = entry.lengthHintRu + " · расход " + p.cost.amount + " " + p.cost.unitRu;
      } else {
        const why = p.reasonRu || "Недоступно";
        entry.btn.setAttribute("data-disabled-reason", why);
        entry.btn.setAttribute("title", why);
        entry.sub.textContent = why;
      }
    }

    // Удаление
    distValueEl.textContent = uiState.distanceM + " м";
    rangeInput.value = String(uiState.distanceM);
    for (const [d, btn] of distPresetButtons.entries()) {
      setActiveClass(btn, uiState.distanceM === d);
    }

    // Сводка по текущему запросу
    const preview = checkOption(uiState.kind, uiState.mineType, uiState.layout, uiState.distanceM);
    const key = uiState.kind === "wire" ? "wireM" : (uiState.mineType === "at" ? "atMines" : "apMines");
    const unitRu = key === "wireM" ? "м" : "шт.";
    const beforeVal = stock[key] ?? 0;
    const afterVal = preview.stockAfter ? (preview.stockAfter[key] ?? beforeVal) : beforeVal;

    stockValEl.textContent = beforeVal + " " + unitRu;
    costValEl.textContent = preview.cost && preview.cost.amount > 0
      ? (preview.cost.amount + " " + preview.cost.unitRu)
      : "—";
    afterValEl.textContent = afterVal + " " + unitRu;
    afterValEl.className = "eng-summary-val " + (preview.ok ? "is-ok" : "is-warn");
    timeValEl.textContent = preview.durationMin > 0
      ? (preview.durationMin + " мин (" + formatTurnsRu(preview.durationMin) + ")")
      : "—";

    if (!preview.ok && preview.reasonRu) {
      reasonEl.textContent = preview.reasonRu;
      setHidden(reasonEl, false);
    } else {
      reasonEl.textContent = "";
      setHidden(reasonEl, true);
    }

    confirmBtn.disabled = !preview.ok;
    if (!preview.ok && preview.reasonRu) {
      confirmBtn.setAttribute("data-disabled-reason", preview.reasonRu);
      confirmBtn.setAttribute("title", preview.reasonRu);
    } else {
      confirmBtn.removeAttribute("data-disabled-reason");
      confirmBtn.removeAttribute("title");
    }
  }

  let closed = false;
  function close(notify = false) {
    if (closed) return;
    closed = true;
    if (typeof doc.removeEventListener === "function") {
      doc.removeEventListener("keydown", onKeyDown);
    }
    if (root.parentNode) root.parentNode.removeChild(root);
    if (notify && onClose) onClose();
  }

  function onKeyDown(ev) {
    if (ev && ev.key === "Escape") close(true);
  }

  // Навешиваем обработчики
  for (const [id, entry] of kindButtons.entries()) {
    entry.btn.addEventListener("click", () => {
      if (entry.btn.disabled) return;
      uiState.kind = id;
      if (id === "mines" && !bestAvailableForMineType(uiState.mineType).ok) {
        const other = uiState.mineType === "ap" ? "at" : "ap";
        if (bestAvailableForMineType(other).ok) uiState.mineType = other;
      }
      updateView();
    });
  }

  for (const [id, entry] of mineButtons.entries()) {
    entry.btn.addEventListener("click", () => {
      if (entry.btn.disabled) return;
      uiState.mineType = id;
      updateView();
    });
  }

  for (const [id, entry] of layoutButtons.entries()) {
    entry.btn.addEventListener("click", () => {
      if (entry.btn.disabled) return;
      uiState.layout = id;
      updateView();
    });
  }

  rangeInput.addEventListener("input", () => {
    const val = Number(rangeInput.value);
    if (Number.isFinite(val)) {
      uiState.distanceM = Math.round(clamp(val, minDist, maxDist));
      updateView();
    }
  });

  for (const [d, btn] of distPresetButtons.entries()) {
    btn.addEventListener("click", () => {
      uiState.distanceM = d;
      updateView();
    });
  }

  closeBtn.addEventListener("click", () => close(true));
  cancelBtn.addEventListener("click", () => close(true));

  confirmBtn.addEventListener("click", () => {
    if (confirmBtn.disabled) return;
    const req = buildCurrentRequest();
    const preview = previewSquadObstacle(engineeringState, unit, req);
    if (!preview.ok) {
      updateView();
      return;
    }
    if (onConfirm) onConfirm(req);
    close(false);
  });

  if (typeof doc.addEventListener === "function") {
    doc.addEventListener("keydown", onKeyDown);
  }

  updateView();
  if (container && typeof container.appendChild === "function") {
    container.appendChild(root);
  }

  return {
    close: () => close(false),
    element: root,
  };
}
