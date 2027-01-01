// ui/deployment_ui.js — Экран фазы развёртывания «Полигона» до хода 1.
// Выбор шаблонов построения по уровням (батальон / рота / взвод, 1 или 2 эшелона),
// предупреждения о нормах построения без блокировки перетаскивания и кнопка «Начать бой».
// Использует только представление стороны игрока (getDeploymentView); сведения о противнике не выводятся.

import { DEPLOYMENT_LEVELS, listDeploymentTemplates } from "../src/sandbox_deployment.js";
import { attachBottomSheet, makeThinHandle } from "./bottom_sheet.js";

const LEVEL_LABEL_RU = Object.freeze({
  battalion: "Батальон",
  company: "Рота",
  platoon: "Взвод",
});

const POSTURE_LABEL_RU = Object.freeze({
  defense: "Оборона",
  offense: "Наступление",
});

function shortTemplateLabel(tpl) {
  if (!tpl) return "";
  if (tpl.echelons === 2) return "2 эшелона";
  if (tpl.echelons === 1) return "1 эшелон (в линию)";
  return tpl.labelRu || tpl.id;
}

function formatDistanceRu(meters) {
  if (!Number.isFinite(meters)) return "—";
  if (meters >= 1000 && meters % 1000 === 0) return (meters / 1000) + " км";
  return Math.round(meters) + " м";
}

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

/**
 * createDeploymentUI({ doc, mount, sideLabel, onTemplateChange, onStartBattle, onCollapseChange })
 * Возвращает контроллер панели развёртывания.
 */
export function createDeploymentUI(opts = {}) {
  const doc = opts.doc || (typeof document !== "undefined" ? document : null);
  const mount = opts.mount || (doc ? doc.body : null);
  const sideLabelOf = typeof opts.sideLabel === "function" ? opts.sideLabel : (s) => (s === "rf" ? "ЗСУ (тёмно-синие)" : "ЗСУ (синие)");
  const onTemplateChange = typeof opts.onTemplateChange === "function" ? opts.onTemplateChange : () => {};
  const onStartBattle = typeof opts.onStartBattle === "function" ? opts.onStartBattle : () => {};
  const onCollapseChange = typeof opts.onCollapseChange === "function" ? opts.onCollapseChange : () => {};

  let openState = false;
  let collapsed = false;
  let currentView = null;
  let currentFeedback = null;

  const panel = el(doc, "section", "dep-panel");
  panel.id = "ttDeploymentPanel";
  panel.setAttribute("data-dep", "panel");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Фаза развёртывания");
  panel.hidden = true;

  // Заголовок
  const header = el(doc, "div", "dep-header");
  const titleWrap = el(doc, "div", "dep-title-wrap");
  const titleEl = el(doc, "h3", "dep-title", "Развёртывание");
  const subtitleEl = el(doc, "p", "dep-subtitle", "");
  subtitleEl.setAttribute("data-dep", "subtitle");
  titleWrap.appendChild(titleEl);
  titleWrap.appendChild(subtitleEl);

  // Тонкая ручка вместо кнопки «Свернуть»: касание сворачивает, перетаскивание выбирает высоту.
  const collapseBtn = makeThinHandle(doc, "dep-collapse-btn dep-sheet-handle", {
    "data-dep": "collapse",
    "aria-label": "Свернуть панель развёртывания",
    title: "Потяните, чтобы изменить высоту",
  });
  panel.appendChild(collapseBtn);
  header.appendChild(titleWrap);
  panel.appendChild(header);

  // Прокручиваемое тело
  const body = el(doc, "div", "dep-body");
  body.setAttribute("data-dep", "body");

  const tplSection = el(doc, "div", "dep-section");
  tplSection.appendChild(el(doc, "h4", "dep-section-title", "Шаблоны построения"));
  const levelsHost = el(doc, "div", "dep-levels");
  levelsHost.setAttribute("data-dep", "levels");
  tplSection.appendChild(levelsHost);
  body.appendChild(tplSection);

  const metaGrid = el(doc, "div", "dep-meta-grid");
  const metaAxis = el(doc, "div", "dep-meta-card");
  metaAxis.appendChild(el(doc, "span", "", "От оси ЛБС"));
  const metaAxisVal = el(doc, "b", "", "—");
  metaAxisVal.setAttribute("data-dep", "axis-dist");
  metaAxis.appendChild(metaAxisVal);

  const metaUnits = el(doc, "div", "dep-meta-card");
  metaUnits.appendChild(el(doc, "span", "", "Свои силы"));
  const metaUnitsVal = el(doc, "b", "", "0");
  metaUnitsVal.setAttribute("data-dep", "own-count");
  metaUnits.appendChild(metaUnitsVal);

  const metaMoved = el(doc, "div", "dep-meta-card");
  metaMoved.appendChild(el(doc, "span", "", "Сдвинуто"));
  const metaMovedVal = el(doc, "b", "", "0");
  metaMovedVal.setAttribute("data-dep", "moved-count");
  metaMoved.appendChild(metaMovedVal);

  metaGrid.appendChild(metaAxis);
  metaGrid.appendChild(metaUnits);
  metaGrid.appendChild(metaMoved);
  body.appendChild(metaGrid);

  const hintEl = el(
    doc,
    "p",
    "dep-hint",
    "Перетащите свой отряд на карте внутри синей зоны, чтобы уточнить позицию.",
  );
  body.appendChild(hintEl);

  const errorBox = el(doc, "div", "dep-status error");
  errorBox.setAttribute("data-dep", "error");
  errorBox.hidden = true;
  body.appendChild(errorBox);

  const warningsBox = el(doc, "div", "dep-status ok");
  warningsBox.setAttribute("data-dep", "warnings");
  body.appendChild(warningsBox);

  panel.appendChild(body);

  // Нижняя панель с кнопкой «Начать бой»
  const footer = el(doc, "div", "dep-footer");
  const startBtn = el(doc, "button", "dep-start-btn", "Начать бой");
  startBtn.type = "button";
  startBtn.setAttribute("data-dep", "start");
  footer.appendChild(startBtn);
  panel.appendChild(footer);

  // Свёрнутая полоска
  const bar = el(doc, "div", "dep-bar");
  bar.id = "ttDeploymentBar";
  bar.setAttribute("data-dep", "collapsed-bar");
  bar.setAttribute("role", "region");
  bar.setAttribute("aria-label", "Панель развёртывания свёрнута");
  bar.hidden = true;

  const barInfo = el(doc, "div", "dep-bar-info");
  barInfo.appendChild(el(doc, "span", "dep-bar-title", "Развёртывание"));
  const barBadge = el(doc, "span", "dep-bar-badge", "");
  barBadge.setAttribute("data-dep", "bar-badge");
  barBadge.hidden = true;
  barInfo.appendChild(barBadge);

  const barActions = el(doc, "div", "dep-bar-actions");
  const expandBtn = makeThinHandle(doc, "dep-bar-btn dep-sheet-handle", {
    "data-dep": "expand",
    "aria-label": "Развернуть панель развёртывания",
    title: "Потяните вверх, чтобы развернуть",
  });
  const startMiniBtn = el(doc, "button", "dep-bar-btn primary", "Начать бой");
  startMiniBtn.type = "button";
  startMiniBtn.setAttribute("data-dep", "start-mini");
  barActions.appendChild(expandBtn);
  barActions.appendChild(startMiniBtn);

  bar.appendChild(barInfo);
  bar.appendChild(barActions);

  if (mount && typeof mount.appendChild === "function") {
    mount.appendChild(panel);
    mount.appendChild(bar);
  }

  let snap = "half";
  function syncVisibility() {
    panel.hidden = !openState || collapsed;
    bar.hidden = !openState || !collapsed;
    panel.setAttribute("data-sheet-snap", collapsed ? "collapsed" : snap);
  }
  const isMobile = () => !(typeof window !== "undefined" && window.innerWidth >= 900);
  const sheetCtl = attachBottomSheet({
    sheet: panel,
    handles: [collapseBtn, expandBtn, bar],
    isEnabled: isMobile,
    getSnap: () => (collapsed ? "collapsed" : snap),
    applySnap(next) {
      if (!openState) return;
      if (next === "collapsed") {
        collapsed = true;
        syncVisibility();
        onCollapseChange(true);
        return;
      }
      const wasCollapsed = collapsed;
      collapsed = false;
      snap = next;
      syncVisibility();
      if (wasCollapsed) onCollapseChange(false);
    },
  });

  function renderLevels(view) {
    levelsHost.innerHTML = "";
    const catalog = (view && view.availableTemplates) || listDeploymentTemplates();
    const active = (view && view.templates) || {};
    for (const level of DEPLOYMENT_LEVELS) {
      const list = Array.isArray(catalog[level]) ? catalog[level] : [];
      const row = el(doc, "div", "dep-level-row");
      row.setAttribute("data-dep-level-row", level);

      const head = el(doc, "div", "dep-level-head");
      head.appendChild(el(doc, "span", "dep-level-name", LEVEL_LABEL_RU[level] || level));
      const activeTpl = list.find((t) => t.id === active[level]) || list[0] || null;
      head.appendChild(el(doc, "span", "dep-level-desc", activeTpl ? activeTpl.labelRu : ""));
      row.appendChild(head);

      const group = el(doc, "div", "dep-tpl-group");
      for (const tpl of list) {
        const btn = el(doc, "button", "dep-tpl-btn", shortTemplateLabel(tpl));
        btn.type = "button";
        btn.setAttribute("data-dep-level", level);
        btn.setAttribute("data-dep-template", tpl.id);
        btn.setAttribute("aria-pressed", active[level] === tpl.id ? "true" : "false");
        btn.title = tpl.labelRu || tpl.id;
        btn.addEventListener("click", () => {
          onTemplateChange(level, tpl.id);
        });
        group.appendChild(btn);
      }
      row.appendChild(group);
      levelsHost.appendChild(row);
    }
  }

  function renderFeedback(view, feedback) {
    const dragError = feedback && typeof feedback.dragError === "string" && feedback.dragError ? feedback.dragError : null;
    if (dragError) {
      errorBox.hidden = false;
      errorBox.textContent = dragError;
    } else {
      errorBox.hidden = true;
      errorBox.textContent = "";
    }

    const dragWarnings = Array.isArray(feedback?.dragWarnings) ? feedback.dragWarnings.filter(Boolean) : [];
    const normViolations = Array.isArray(view?.norms?.violations) ? view.norms.violations : [];
    const allMessages = [];
    const seen = new Set();
    for (const msg of dragWarnings) {
      if (!seen.has(msg)) { seen.add(msg); allMessages.push(msg); }
    }
    for (const v of normViolations) {
      const msg = v && v.reasonRu ? String(v.reasonRu) : "";
      if (msg && !seen.has(msg)) { seen.add(msg); allMessages.push(msg); }
    }

    warningsBox.innerHTML = "";
    if (!allMessages.length) {
      warningsBox.className = "dep-status ok";
      warningsBox.textContent = "Нормы построения соблюдены.";
      barBadge.hidden = true;
      barBadge.textContent = "";
      return;
    }

    warningsBox.className = "dep-status warn";
    const head = el(
      doc,
      "div",
      "dep-status-head",
      "Предупреждения по нормам (" + allMessages.length + ") — перемещение не блокируется",
    );
    warningsBox.appendChild(head);
    const ul = el(doc, "ul", "dep-warn-list");
    const shown = allMessages.slice(0, 6);
    for (const msg of shown) ul.appendChild(el(doc, "li", "", msg));
    if (allMessages.length > shown.length) {
      ul.appendChild(el(doc, "li", "", "И ещё " + (allMessages.length - shown.length) + "…"));
    }
    warningsBox.appendChild(ul);

    barBadge.hidden = false;
    barBadge.textContent = "Нормы: " + allMessages.length;
  }

  function render(view, feedback) {
    currentView = view || null;
    currentFeedback = feedback || null;
    if (!view) return;
    const postureRu = POSTURE_LABEL_RU[view.posture] || view.posture || "";
    const frontDist = view.zone ? view.zone.frontDepthM : null;
    subtitleEl.textContent = sideLabelOf(view.side) + (postureRu ? " · " + postureRu : "") + " · " + formatDistanceRu(frontDist) + " от оси" + (view.zone && Number.isFinite(view.zone.rearDepthM) && Number.isFinite(frontDist) && view.zone.rearDepthM > frontDist ? ", глубина " + formatDistanceRu(view.zone.rearDepthM - frontDist) : "");
    metaAxisVal.textContent = formatDistanceRu(frontDist);
    const ownUnits = Array.isArray(view.units) ? view.units : [];
    metaUnitsVal.textContent = String(ownUnits.length);
    metaMovedVal.textContent = String(ownUnits.filter((u) => u && u.manuallyMoved).length);
    renderLevels(view);
    renderFeedback(view, feedback);
  }

  collapseBtn.addEventListener("click", () => {
    collapsed = true;
    syncVisibility();
    onCollapseChange(true);
  });

  expandBtn.addEventListener("click", () => {
    collapsed = false;
    syncVisibility();
    onCollapseChange(false);
  });

  const handleStart = () => { onStartBattle(); };
  startBtn.addEventListener("click", handleStart);
  startMiniBtn.addEventListener("click", handleStart);

  return {
    open(view, feedback = null) {
      openState = true;
      collapsed = false;
      render(view, feedback);
      syncVisibility();
      onCollapseChange(false);
    },
    update(view, feedback = null) {
      if (!openState) return;
      render(view, feedback);
    },
    collapse() {
      if (!openState) return;
      collapsed = true;
      syncVisibility();
      onCollapseChange(true);
    },
    expand() {
      if (!openState) return;
      collapsed = false;
      syncVisibility();
      onCollapseChange(false);
    },
    close() {
      openState = false;
      collapsed = false;
      currentView = null;
      currentFeedback = null;
      syncVisibility();
    },
    isOpen: () => openState,
    isCollapsed: () => collapsed,
    getView: () => currentView,
    getFeedback: () => currentFeedback,
    getElement: () => panel,
    getCollapsedBar: () => bar,
    getSnap: () => sheetCtl.getSnap(),
    setSnap: (s) => sheetCtl.snapTo(s),
    destroy() {
      panel.remove();
      bar.remove();
    },
  };
}
