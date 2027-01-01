import { attachBottomSheet, makeThinHandle } from "./bottom_sheet.js";
// ui/contact_axis_ui.js — шаг «Выбор поля боя»: рисование оси соприкосновения до развёртывания.

import { SANDBOX_DEPLOYMENT_DATA } from "../src/sandbox_deployment.js";
export const CONTACT_AXIS_MAX_LENGTH_M = SANDBOX_DEPLOYMENT_DATA.zone.maxAxisLengthM;
export const CONTACT_AXIS_TOO_LONG_RU = "Линия фронта длиннее 10 км";

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

export function createContactAxisUI(opts = {}) {
  const doc = opts.doc || document;
  const mount = opts.mount || doc.body;
  const onUndo = opts.onUndo || (() => {});
  const onClear = opts.onClear || (() => {});
  const onSwapSides = opts.onSwapSides || (() => {});
  const onConfirm = opts.onConfirm || (() => {});
  const onDefault = opts.onDefault || (() => {});
  const onCollapseChange = opts.onCollapseChange || (() => {});

  let openState = false;
  let collapsed = false;

  const panel = el(doc, "section", "axis-panel");
  panel.id = "ttContactAxisPanel";
  panel.setAttribute("data-axis", "panel");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Выбор поля боя");
  panel.hidden = true;

  const header = el(doc, "div", "axis-header");
  const titles = el(doc, "div", "");
  titles.appendChild(el(doc, "h3", "axis-title", "Выбор поля боя"));
  titles.appendChild(el(doc, "p", "axis-subtitle", "Ось соприкосновения"));
  const collapseBtn = makeThinHandle(doc, "axis-collapse-btn axis-sheet-handle", {
    "data-axis": "collapse",
    "aria-label": "Свернуть панель выбора поля боя",
    title: "Потяните, чтобы изменить высоту",
  });
  header.appendChild(titles);
  header.appendChild(collapseBtn);
  panel.appendChild(header);

  const body = el(doc, "div", "axis-body");
  body.setAttribute("data-axis", "body");
  body.appendChild(el(doc, "p", "axis-hint", "Коснитесь карты, чтобы поставить точку оси. Перетаскивание сдвигает карту."));
  const lengthEl = el(doc, "p", "axis-length", "Длина оси: —");
  lengthEl.setAttribute("data-axis", "length");
  const sidesEl = el(doc, "p", "axis-sides", "");
  sidesEl.setAttribute("data-axis", "sides");
  body.appendChild(lengthEl);
  body.appendChild(sidesEl);

  const controls = el(doc, "div", "axis-controls");
  const undoBtn = el(doc, "button", "axis-btn", "Отменить точку");
  undoBtn.type = "button";
  undoBtn.setAttribute("data-axis", "undo");
  const clearBtn = el(doc, "button", "axis-btn", "Очистить");
  clearBtn.type = "button";
  clearBtn.setAttribute("data-axis", "clear");
  const swapBtn = el(doc, "button", "axis-btn", "Поменять стороны");
  swapBtn.type = "button";
  swapBtn.setAttribute("data-axis", "swap");
  controls.appendChild(undoBtn);
  controls.appendChild(clearBtn);
  controls.appendChild(swapBtn);
  body.appendChild(controls);

  const messages = el(doc, "div", "");
  messages.setAttribute("data-axis", "messages");
  body.appendChild(messages);

  const onlineLabel = el(doc, "label", "axis-online-toggle");
  const onlineInput = el(doc, "input", "");
  onlineInput.type = "checkbox";
  onlineInput.checked = true;
  onlineInput.setAttribute("data-axis", "online-terrain");
  onlineLabel.appendChild(onlineInput);
  onlineLabel.appendChild(doc.createTextNode("Загружать местность и погоду онлайн"));
  body.appendChild(onlineLabel);
  panel.appendChild(body);

  const footer = el(doc, "div", "axis-footer");
  const defaultBtn = el(doc, "button", "axis-btn", "По умолчанию");
  defaultBtn.type = "button";
  defaultBtn.setAttribute("data-axis", "default");
  const confirmBtn = el(doc, "button", "axis-btn primary", "Подтвердить");
  confirmBtn.type = "button";
  confirmBtn.setAttribute("data-axis", "confirm");
  footer.appendChild(defaultBtn);
  footer.appendChild(confirmBtn);
  panel.appendChild(footer);

  const bar = el(doc, "div", "axis-bar");
  bar.id = "ttContactAxisBar";
  bar.setAttribute("data-axis", "collapsed-bar");
  bar.hidden = true;
  bar.appendChild(el(doc, "span", "axis-bar-title", "Выбор поля боя"));
  const barActions = el(doc, "div", "axis-bar-actions");
  const expandBtn = makeThinHandle(doc, "axis-bar-btn axis-sheet-handle", {
    "data-axis": "expand",
    "aria-label": "Развернуть панель выбора поля боя",
    title: "Потяните вверх, чтобы развернуть",
  });
  const confirmMini = el(doc, "button", "axis-bar-btn primary", "Подтвердить");
  confirmMini.type = "button";
  confirmMini.setAttribute("data-axis", "confirm-mini");
  barActions.appendChild(expandBtn);
  barActions.appendChild(confirmMini);
  bar.appendChild(barActions);

  mount.appendChild(panel);
  mount.appendChild(bar);

  let snap = "half";
  function sync() {
    panel.hidden = !openState || collapsed;
    bar.hidden = !openState || !collapsed;
    panel.setAttribute("data-sheet-snap", collapsed ? "collapsed" : snap);
  }
  const sheetCtl = attachBottomSheet({
    sheet: panel,
    handles: [collapseBtn, expandBtn, bar],
    isEnabled: () => !(typeof window !== "undefined" && window.innerWidth >= 900),
    getSnap: () => (collapsed ? "collapsed" : snap),
    applySnap(next) {
      if (!openState) return;
      if (next === "collapsed") {
        collapsed = true;
        sync();
        onCollapseChange(true);
        return;
      }
      const wasCollapsed = collapsed;
      collapsed = false;
      snap = next;
      sync();
      if (wasCollapsed) onCollapseChange(false);
    },
  });

  function render(model) {
    const m = model || {};
    const lengthM = Number(m.lengthM);
    const limitKm = (CONTACT_AXIS_MAX_LENGTH_M / 1000).toFixed(0);
    lengthEl.textContent = Number.isFinite(lengthM) && lengthM > 0
      ? "Длина оси: " + (lengthM / 1000).toFixed(1) + " / " + limitKm + " км"
      : "Длина оси: — / " + limitKm + " км";
    sidesEl.textContent = m.sidesText || "";
    messages.innerHTML = "";
    for (const err of m.errors || []) {
      const row = el(doc, "div", "axis-msg error", err.reasonRu || err);
      row.setAttribute("data-axis-error", err.code || "");
      messages.appendChild(row);
    }
    if (m.limitMessage) {
      const row = el(doc, "div", "axis-msg warn", m.limitMessage);
      row.setAttribute("data-axis-warning", "axis_over_limit");
      messages.appendChild(row);
    }
    for (const w of m.warnings || []) {
      const row = el(doc, "div", "axis-msg warn", w.reasonRu || w);
      row.setAttribute("data-axis-warning", w.code || "");
      messages.appendChild(row);
    }
    const blocked = Boolean(m.confirmDisabled);
    confirmBtn.disabled = blocked;
    confirmMini.disabled = blocked;
  }

  collapseBtn.addEventListener("click", () => { collapsed = true; sync(); onCollapseChange(true); });
  expandBtn.addEventListener("click", () => { collapsed = false; sync(); });
  undoBtn.addEventListener("click", () => onUndo());
  clearBtn.addEventListener("click", () => onClear());
  swapBtn.addEventListener("click", () => onSwapSides());
  defaultBtn.addEventListener("click", () => onDefault());
  confirmBtn.addEventListener("click", () => { if (!confirmBtn.disabled) onConfirm(); });
  confirmMini.addEventListener("click", () => { if (!confirmMini.disabled) onConfirm(); });

  return {
    open(model) { openState = true; collapsed = false; onlineInput.checked = true; render(model); sync(); },
    update(model) { if (openState) render(model); },
    collapse() { if (openState) { collapsed = true; sync(); onCollapseChange(true); } },
    expand() { if (openState) { collapsed = false; sync(); } },
    close() { openState = false; collapsed = false; sync(); },
    isOpen: () => openState,
    isCollapsed: () => collapsed,
    isOnlineTerrainEnabled: () => onlineInput.checked !== false,
  };
}
