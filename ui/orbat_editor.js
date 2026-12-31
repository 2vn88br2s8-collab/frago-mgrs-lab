// ui/orbat_editor.js — полноэкранное окно редактора ОШС внутри игры.
// openOrbatEditor({ doc, container, structures, onClose, onSaved }) → { close, element }.
// structures — встроенные штаты (элементы structures[] из data/sandbox_structures.json).
// Стили ui/orbat_editor.css подключаются самим редактором при открытии (index.html не меняется).
// Справочник data/orbat_catalog.json импортируется модулем модели как JSON.
// Знаки рисует src/nato_symbol_renderer.js (renderUnitSvg).

import { renderUnitSvg } from "../src/nato_symbol_renderer.js";
import {
  ORBAT_CATALOG,
  deepClone,
  createBlankStructure,
  cloneStructureForEdit,
  walkTree,
  findNode,
  findParent,
  addChildNode,
  removeNode,
  duplicateNode,
  reparentNode,
  moveNodeAmongSiblings,
  computeRollup,
  validateStructure,
  echelonLabelRu,
  setNodeEchelon,
  makeWeaponEntry,
  makeEquipmentEntry,
  catalogWeapon,
  catalogEquipment,
  symbolRequestForNode,
} from "../src/orbat_model.js";
import {
  listCustomStructures,
  saveCustomStructure,
  deleteCustomStructure,
  parseStructureJson,
} from "../src/orbat_store.js";

export const ORBAT_EDITOR_CSS_URL = new URL("./orbat_editor.css", import.meta.url).href;

const ATTACH_RU = Object.fromEntries((ORBAT_CATALOG.attachmentStatuses || []).map((x) => [x.id, x.labelRu]));

export function ensureOrbatEditorStyles(doc) {
  if (!doc || typeof doc.createElement !== "function") return null;
  const head = doc.head || doc.documentElement;
  const links = Array.from(doc.querySelectorAll('link[rel="stylesheet"]'));
  const found = links.find((l) => l.getAttribute("data-orbat-editor-css") !== null || l.href === ORBAT_EDITOR_CSS_URL);
  if (found) return found;
  const link = doc.createElement("link");
  link.rel = "stylesheet";
  link.href = ORBAT_EDITOR_CSS_URL;
  link.setAttribute("data-orbat-editor-css", "");
  head.appendChild(link);
  return link;
}

function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, n) : fallback;
}

function symbolHtml(node, size) {
  try {
    const req = symbolRequestForNode(node);
    return renderUnitSvg(req.unit, { ...req.opts, size });
  } catch {
    return '<span class="obe-sym-fallback" aria-hidden="true">▪</span>';
  }
}

function labelOf(list, id) {
  const x = (list || []).find((e) => e.id === id);
  return x ? x.labelRu : id;
}

function optionsHtml(list, selected, { keepUnknown = true } = {}) {
  const ids = new Set((list || []).map((x) => x.id));
  let html = "";
  if (keepUnknown && selected !== undefined && selected !== null && selected !== "" && !ids.has(selected)) {
    html += `<option value="${esc(selected)}" selected>${esc(selected)}</option>`;
  }
  for (const x of list || []) {
    html += `<option value="${esc(x.id)}"${x.id === selected ? " selected" : ""}>${esc(x.labelRu ?? x.name ?? x.id)}</option>`;
  }
  return html;
}

function downloadJson(doc, obj, filename) {
  const win = doc.defaultView;
  const text = JSON.stringify(obj, null, 2);
  if (!win || typeof win.Blob !== "function" || !win.URL || typeof win.URL.createObjectURL !== "function") return text;
  const blob = new win.Blob([text], { type: "application/json" });
  const url = win.URL.createObjectURL(blob);
  const a = doc.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  doc.body.appendChild(a);
  a.click();
  a.remove();
  win.setTimeout(() => win.URL.revokeObjectURL(url), 1000);
  return text;
}

function exportable(structure) {
  const out = deepClone(structure);
  delete out.custom;
  return out;
}

export function openOrbatEditor(options = {}) {
  const doc = options.doc || (typeof document !== "undefined" ? document : null);
  if (!doc) throw new Error("openOrbatEditor: не передан документ.");
  const container = options.container || doc.body;
  const builtins = Array.isArray(options.structures) ? options.structures
    : Array.isArray(options.structures?.structures) ? options.structures.structures : [];
  const onClose = typeof options.onClose === "function" ? options.onClose : null;
  const onSaved = typeof options.onSaved === "function" ? options.onSaved : null;

  ensureOrbatEditorStyles(doc);

  const state = {
    view: "list", // list | tree | node
    structure: null,
    origin: null, // { kind: "builtin" | "custom" | "new" | "import", id }
    selectedId: null,
    collapsed: new Set(),
    dirty: false,
    message: null, // { kind: "ok" | "warn" | "error", text }
    confirmDelete: null,
    menuOpen: false,
    prompt: null, // { action: "list" | "close" } — вопрос о несохранённых правках
  };

  const root = doc.createElement("div");
  root.className = "obe-overlay";
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", "Редактор ОШС");
  root.dataset.view = "list";
  container.appendChild(root);

  let closed = false;
  let session = 0;
  let lastRender = null;
  let messageTimer = null;
  const win0 = doc.defaultView;

  function setMessage(kind, text) {
    if (messageTimer) { win0?.clearTimeout(messageTimer); messageTimer = null; }
    state.message = text ? { kind, text } : null;
    // Сообщение об успехе исчезает само.
    if (kind === "ok" && text && win0) {
      messageTimer = win0.setTimeout(() => {
        messageTimer = null;
        if (state.message && state.message.kind === "ok") {
          state.message = null;
          const m = root.querySelector('[data-obe="message"]');
          if (m) m.remove();
        }
      }, 3000);
    }
  }

  function messageHtml() {
    if (!state.message) return "";
    return `<div class="obe-message obe-message-${state.message.kind}" role="status" data-obe="message">${esc(state.message.text)}</div>`;
  }

  function currentNode() {
    if (!state.structure) return null;
    return findNode(state.structure.root, state.selectedId) || state.structure.root;
  }

  // ---------------- Список штатов ----------------

  function renderList() {
    const custom = listCustomStructures();
    const card = (s, kind) => {
      const roll = s.root ? computeRollup(s.root) : null;
      const meta = roll ? `${roll.personnelCurrent}/${roll.personnelAuthorized} чел. · ${roll.nodeCount} подразд. · техника ${roll.vehiclesCurrent}` : "";
      const del = kind === "custom"
        ? (state.confirmDelete === s.id
          ? `<button type="button" class="obe-btn obe-danger" data-act="delete-confirm" data-id="${esc(s.id)}">Удалить?</button>`
          : `<button type="button" class="obe-btn obe-danger-outline" data-act="delete" data-id="${esc(s.id)}" aria-label="Удалить штат ${esc(s.name)}">Удалить</button>`)
        : "";
      return `<li class="obe-card" data-structure-id="${esc(s.id)}">
        <button type="button" class="obe-card-main" data-act="open" data-kind="${kind}" data-id="${esc(s.id)}">
          <span class="obe-sym">${s.root ? symbolHtml(s.root, 44) : ""}</span>
          <span class="obe-card-text"><span class="obe-card-name">${esc(s.name)}</span>
          <span class="obe-card-sub">${esc(s.variantLabel || "")}</span>
          <span class="obe-card-sub">${esc(meta)}</span></span>
        </button>
        ${del}
      </li>`;
    };
    root.innerHTML = `
      <header class="obe-topbar">
        <div class="obe-title"><span class="obe-title-main">Редактор ОШС</span><span class="obe-title-sub">Штатные структуры</span></div>
        <button type="button" class="obe-btn obe-close" data-act="close" aria-label="Закрыть редактор ОШС">×</button>
      </header>
      <div class="obe-toolbar">
        <button type="button" class="obe-btn obe-primary" data-act="new">Новый штат</button>
        <button type="button" class="obe-btn" data-act="import">Загрузить JSON</button>
        <input type="file" accept="application/json,.json" class="obe-file" data-obe="file" hidden />
      </div>
      ${messageHtml()}
      <div class="obe-scroll">
        <h2 class="obe-section">Встроенные штаты <small>правка создаёт пользовательскую копию</small></h2>
        <ul class="obe-cards">${builtins.length ? builtins.map((s) => card(s, "builtin")).join("") : '<li class="obe-empty">Встроенных штатов нет.</li>'}</ul>
        <h2 class="obe-section">Пользовательские штаты</h2>
        <ul class="obe-cards">${custom.length ? custom.map((s) => card(s, "custom")).join("") : '<li class="obe-empty">Сохранённых пользовательских штатов нет.</li>'}</ul>
      </div>`;
    bindFileInput();
  }

  // ---------------- Дерево ----------------

  function treeLevelHtml(node) {
    const kids = node.children || [];
    const isCollapsed = state.collapsed.has(node.id);
    const roll = computeRollup(node);
    const att = node.attachmentStatus && node.attachmentStatus !== "organic"
      ? `<span class="obe-badge">${esc(ATTACH_RU[node.attachmentStatus] || node.attachmentStatus)}</span>` : "";
    const childHtml = kids.length && !isCollapsed ? `<ul>${kids.map(treeLevelHtml).join("")}</ul>` : "";
    return `<li>
      <div class="obe-node${node.id === state.selectedId ? " selected" : ""}" data-node-id="${esc(node.id)}">
        <button type="button" class="obe-toggle${kids.length ? "" : " leaf"}" data-act="toggle" data-id="${esc(node.id)}" aria-label="${isCollapsed ? "Развернуть" : "Свернуть"}"${kids.length ? "" : " disabled tabindex=\"-1\""}>${kids.length ? (isCollapsed ? "▶" : "▼") : ""}</button>
        <button type="button" class="obe-node-main" data-act="select" data-id="${esc(node.id)}">
          <span class="obe-sym">${symbolHtml(node, 40)}</span>
          <span class="obe-node-text">
            <span class="obe-node-name">${esc(node.name)}</span>
            <span class="obe-node-sub"><span>${esc(echelonLabelRu(node.echelon))}</span><span>· ${roll.personnelCurrent}/${roll.personnelAuthorized} чел.</span>${kids.length ? `<span>· ${kids.length} подч.</span>` : ""}${att}</span>
          </span>
        </button>
      </div>
      ${childHtml}
    </li>`;
  }

  function structureBarHtml() {
    const menu = state.menuOpen ? `<div class="obe-menu" role="menu" data-obe="menu">
        <button type="button" class="obe-btn" role="menuitem" data-act="export">Выгрузить JSON</button>
        <button type="button" class="obe-btn" role="menuitem" data-act="import">Загрузить JSON</button>
      </div>` : "";
    return `<div class="obe-structure-bar" data-obe="structure-bar">
      <button type="button" class="obe-btn" data-act="back-list" aria-label="К списку штатов">‹ Штаты</button>
      <button type="button" class="obe-btn obe-primary" data-act="save">Сохранить</button>
      <div class="obe-menu-wrap">
        <button type="button" class="obe-btn obe-icon" data-act="menu" aria-haspopup="menu" aria-expanded="${state.menuOpen}" aria-label="Действия со штатом: выгрузка и загрузка JSON" title="Действия">⋯</button>
        ${menu}
      </div>
      <button type="button" class="obe-btn obe-close" data-act="close" aria-label="Закрыть редактор ОШС">×</button>
      <input type="file" accept="application/json,.json" class="obe-file" data-obe="file" hidden />
    </div>`;
  }

  function promptHtml() {
    if (!state.prompt) return "";
    const what = state.prompt.action === "close" ? "закрыть редактор" : "вернуться к списку штатов";
    return `<div class="obe-prompt-backdrop" data-obe="prompt">
      <div class="obe-prompt" role="alertdialog" aria-modal="true" aria-labelledby="obePromptTitle">
        <div class="obe-prompt-title" id="obePromptTitle">Есть несохранённые правки</div>
        <div class="obe-prompt-text">Сохранить штат, прежде чем ${esc(what)}?</div>
        <button type="button" class="obe-btn obe-primary" data-act="prompt-save">Сохранить</button>
        <button type="button" class="obe-btn obe-danger-outline" data-act="prompt-discard">Выйти без сохранения</button>
        <button type="button" class="obe-btn" data-act="prompt-stay">Остаться</button>
      </div>
    </div>`;
  }

  // Название и вариант штата лежат в прокручиваемой области дерева и уезжают вместе с ним.
  function structureMetaHtml() {
    const s = state.structure;
    const kind = state.origin?.kind === "custom" || (typeof s.id === "string" && s.id.startsWith("user_")) ? "пользовательский" : "копия встроенного";
    return `<div class="obe-structure-meta" data-obe="structure-meta">
      <label class="obe-field"><span>Название штата <small class="obe-kind">${esc(kind)}${state.dirty ? " · не сохранено" : ""}</small></span><textarea rows="1" data-field="structure.name" data-obe="structure-name">${esc(s.name)}</textarea></label>
      <label class="obe-field"><span>Вариант (подпись)</span><textarea rows="1" data-field="structure.variantLabel" data-obe="structure-variant">${esc(s.variantLabel || "")}</textarea></label>
    </div>`;
  }

  function tabsHtml() {
    return `<div class="obe-tabs" role="tablist">
      <button type="button" class="obe-tab${state.view === "tree" ? " active" : ""}" role="tab" data-act="view-tree" aria-selected="${state.view === "tree"}">Дерево</button>
      <button type="button" class="obe-tab${state.view === "node" ? " active" : ""}" role="tab" data-act="view-node" aria-selected="${state.view === "node"}">Свойства узла</button>
    </div>`;
  }

  function summaryHtml() {
    const roll = computeRollup(state.structure.root);
    const check = validateStructure(state.structure);
    const issues = [...check.errors.map((e) => ({ ...e, level: "error" })), ...check.warnings.map((w) => ({ ...w, level: "warn" }))];
    return `<section class="obe-summary" data-obe="summary">
      <h3 class="obe-subtitle">Сводка</h3>
      <div class="obe-summary-grid">
        <span>Личный состав</span><b>${roll.personnelCurrent} / ${roll.personnelAuthorized} (${roll.manningPct}%)</b>
        <span>Подразделений</span><b>${roll.nodeCount}</b>
        <span>Техника</span><b>${roll.vehiclesCurrent} / ${roll.vehiclesAuthorized}</b>
        <span>Очки</span><b>${roll.costPoints}</b>
      </div>
      ${issues.length ? `<ul class="obe-issues">${issues.map((i) => `<li class="obe-issue-${i.level}">${esc(i.message)}</li>`).join("")}</ul>` : '<div class="obe-muted">Замечаний нет.</div>'}
    </section>`;
  }

  function renderTree() {
    const key = state.view === "node" ? "node:" + state.selectedId : "tree";
    const same = lastRender && lastRender.session === session && lastRender.key === key;
    const newMessage = Boolean(state.message && (!lastRender || lastRender.message !== state.message));
    const selectors = [".obe-body", ".obe-pane-tree", ".obe-pane-node"];
    const savedScroll = same ? selectors.map((q) => root.querySelector(q)?.scrollTop || 0) : null;
    lastRender = { session, key, message: state.message };
    const total = computeRollup(state.structure.root);
    root.innerHTML = `
      ${structureBarHtml()}
      ${tabsHtml()}
      <div class="obe-body">
        <section class="obe-pane obe-pane-tree" data-obe="tree-pane">
          ${state.view === "tree" ? messageHtml() : ""}
          ${structureMetaHtml()}
          <div class="obe-pane-head"><span class="obe-muted">Подразделений: ${total.nodeCount}</span>
            <button type="button" class="obe-btn" data-act="add-child" data-id="${esc(state.selectedId || state.structure.root.id)}">+ Подчинённое к выбранному</button></div>
          <ul class="obe-tree">${treeLevelHtml(state.structure.root)}</ul>
          ${summaryHtml()}
        </section>
        <section class="obe-pane obe-pane-node" data-obe="node-pane">${state.view === "node" ? messageHtml() : ""}${nodeHtml()}</section>
      </div>
      ${promptHtml()}`;
    bindFileInput();
    wrapSelects();
    autosizeName();
    if (savedScroll) {
      selectors.forEach((q, i) => {
        const el = root.querySelector(q);
        if (el) el.scrollTop = newMessage ? 0 : savedScroll[i];
      });
    }
  }

  function fitTextarea(t) {
    if (!t || !t.getClientRects().length) return;
    t.style.height = "auto";
    const cs = doc.defaultView.getComputedStyle(t);
    const borders = (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
    t.style.height = Math.max(44, t.scrollHeight + borders) + "px";
  }

  // Выбранное значение списка показывается с переносом строк, а сам список остаётся над ним прозрачным.
  function syncSelect(sel) {
    const wrap = sel.closest(".obe-select-wrap");
    if (!wrap) return;
    const opt = sel.selectedOptions && sel.selectedOptions[0];
    let text = opt ? opt.textContent.trim() : "";
    if (sel.dataset.field === "parent") text = text.replace(/^(?:— )+/, "");
    wrap.querySelector(".obe-select-text").textContent = text;
  }

  function wrapSelects() {
    for (const sel of root.querySelectorAll('[data-obe="node-pane"] select')) {
      const wrap = doc.createElement("span");
      wrap.className = "obe-select-wrap";
      const text = doc.createElement("span");
      text.className = "obe-select-text";
      text.setAttribute("aria-hidden", "true");
      sel.parentNode.insertBefore(wrap, sel);
      wrap.appendChild(text);
      wrap.appendChild(sel);
      syncSelect(sel);
    }
  }

  function autosizeName() {
    for (const t of root.querySelectorAll("textarea")) fitTextarea(t);
  }

  // ---------------- Свойства узла ----------------

  function rolesHtml(node) {
    const roles = Array.isArray(node.personnel?.roles) ? node.personnel.roles : [];
    const weapons = ORBAT_CATALOG.weapons || [];
    const rows = roles.map((r, i) => `<div class="obe-role" data-role-index="${i}">
        <div class="obe-role-head"><textarea rows="1" data-role="title" data-index="${i}" aria-label="Должность" placeholder="Должность">${esc(r.title || "")}</textarea>
          <button type="button" class="obe-btn obe-icon obe-danger-outline" data-act="del-role" data-index="${i}" aria-label="Удалить должность">×</button></div>
        <div class="obe-role-fields">
          <label class="obe-field obe-field-count"><span>Мест</span><input type="number" inputmode="numeric" min="0" data-role="count" data-index="${i}" value="${esc(r.count ?? 0)}" aria-label="Количество мест" /></label>
        </div>
        <label class="obe-field obe-role-weapon"><span>Вооружение</span><select data-role="weaponId" data-index="${i}" aria-label="Вооружение должности"><option value="">—</option>${optionsHtml(weapons.map((w) => ({ id: w.id, labelRu: w.name })), r.weaponId || "")}</select></label>
      </div>`).join("");
    return `<section class="obe-block"><div class="obe-block-head"><h3 class="obe-subtitle">Должности</h3>
        <button type="button" class="obe-btn" data-act="add-role">+ Должность</button></div>
      ${roles.length ? `${rows}` : '<div class="obe-muted">Должности не заданы.</div>'}
    </section>`;
  }

  function weaponsHtml(node) {
    const list = Array.isArray(node.weapons) ? node.weapons : [];
    const cat = ORBAT_CATALOG.weapons || [];
    const rows = list.map((w, i) => {
      const spec = catalogWeapon(w.id);
      return `<div class="obe-weapon" data-weapon-index="${i}">
        <div class="obe-weapon-head"><span class="obe-item-name">${esc(spec?.name || w.name || w.id)}</span>
          <button type="button" class="obe-btn obe-icon obe-danger-outline" data-act="del-weapon" data-index="${i}" aria-label="Удалить вооружение">×</button></div>
        <div class="obe-weapon-fields">
          <label class="obe-field obe-field-count"><span>Кол-во</span><input type="number" inputmode="numeric" min="0" data-weapon="count" data-index="${i}" value="${esc(w.count ?? 0)}" aria-label="Количество" /></label>
          <label class="obe-field obe-field-role"><span>Назначение</span><select data-weapon="role" data-index="${i}" aria-label="Назначение">${optionsHtml(ORBAT_CATALOG.weaponRoles, w.role || "primary")}</select></label>
        </div>
      </div>`;
    }).join("");
    return `<section class="obe-block"><h3 class="obe-subtitle">Вооружение</h3>
      ${list.length ? rows : '<div class="obe-muted">Вооружения нет.</div>'}
      <div class="obe-add-row">
        <select data-obe="add-weapon" aria-label="Образец вооружения">${cat.map((w) => `<option value="${esc(w.id)}">${esc(w.name)}</option>`).join("")}</select>
        <button type="button" class="obe-btn" data-act="add-weapon">+ Добавить</button>
      </div>
    </section>`;
  }

  function equipmentHtml(node) {
    const list = Array.isArray(node.equipment) ? node.equipment : [];
    const cat = ORBAT_CATALOG.equipment || [];
    const rows = list.map((eq, i) => {
      const spec = catalogEquipment(eq.id);
      return `<div class="obe-eq" data-equipment-index="${i}">
        <div class="obe-eq-head"><span class="obe-item-name">${esc(eq.name || spec?.name || eq.id)}</span>
          <button type="button" class="obe-btn obe-icon obe-danger-outline" data-act="del-equipment" data-index="${i}" aria-label="Удалить технику">×</button></div>
        <div class="obe-eq-fields">
          <label class="obe-field obe-eq-name"><span>Название</span><textarea rows="1" data-equipment="name" data-index="${i}">${esc(eq.name || "")}</textarea></label>
          <label class="obe-field"><span>По штату</span><input type="number" inputmode="numeric" min="0" data-equipment="authorized" data-index="${i}" value="${esc(eq.authorized ?? 0)}" /></label>
          <label class="obe-field"><span>В наличии</span><input type="number" inputmode="numeric" min="0" data-equipment="current" data-index="${i}" value="${esc(eq.current ?? 0)}" /></label>
        </div>
      </div>`;
    }).join("");
    return `<section class="obe-block"><h3 class="obe-subtitle">Техника</h3>
      ${list.length ? rows : '<div class="obe-muted">Техники нет.</div>'}
      <div class="obe-add-row">
        <select data-obe="add-equipment" aria-label="Образец техники">${cat.map((e) => `<option value="${esc(e.id)}">${esc(e.name)}</option>`).join("")}</select>
        <button type="button" class="obe-btn" data-act="add-equipment">+ Добавить</button>
      </div>
    </section>`;
  }

  function nodeHtml() {
    const node = currentNode();
    if (!node) return "";
    const s = state.structure;
    const isRoot = node.id === s.root.id;
    const parent = findParent(s.root, node.id);
    const parentOptions = [];
    walkTree(s.root, (n, info) => {
      if (findNode(node, n.id)) return; // сам узел и его потомки
      parentOptions.push({ id: n.id, labelRu: "— ".repeat(info.depth) + n.name });
    });
    const p = node.personnel || {};
    return `
      <div class="obe-node-head">
        <span class="obe-sym obe-sym-lg">${symbolHtml(node, 48)}</span>
        <div class="obe-node-head-text"><b>${esc(node.name)}</b><small>${esc(echelonLabelRu(node.echelon))} · ${esc(labelOf(ORBAT_CATALOG.roles, node.role) || "")}${parent ? " · в составе: " + esc(parent.name) : ""}</small></div>
      </div>
      <div class="obe-node-actions" data-obe="node-actions">
        <button type="button" class="obe-btn" data-act="add-child" data-id="${esc(node.id)}">+ Подчин.</button>
        <button type="button" class="obe-btn" data-act="dup-node"${isRoot ? " disabled" : ""}>Дубль</button>
        <button type="button" class="obe-btn" data-act="move-up"${isRoot ? " disabled" : ""} aria-label="Выше среди соседних">↑</button>
        <button type="button" class="obe-btn" data-act="move-down"${isRoot ? " disabled" : ""} aria-label="Ниже среди соседних">↓</button>
        <button type="button" class="obe-btn obe-danger-outline" data-act="del-node"${isRoot ? " disabled" : ""}>Удалить</button>
      </div>
      <section class="obe-block"><h3 class="obe-subtitle">Подразделение</h3>
        <label class="obe-field"><span>Название</span><textarea rows="1" data-field="name">${esc(node.name)}</textarea></label>
        <label class="obe-field"><span>Краткое название</span><textarea rows="1" data-field="shortName">${esc(node.shortName || "")}</textarea></label>
        <label class="obe-field"><span>Эшелон</span><select data-field="echelon">${optionsHtml(ORBAT_CATALOG.echelons, node.echelon)}</select></label>
        <label class="obe-field"><span>Роль</span><select data-field="role">${optionsHtml(ORBAT_CATALOG.roles, node.role)}</select></label>
        <div class="obe-grid-2">
          <label class="obe-field"><span>Статус подчинения</span><select data-field="attachmentStatus">${optionsHtml(ORBAT_CATALOG.attachmentStatuses, node.attachmentStatus || "organic")}</select></label>
          <label class="obe-field"><span>Подвижность</span><select data-field="mobility">${optionsHtml(ORBAT_CATALOG.mobilityModes, node.mobility || "foot")}</select></label>
          <label class="obe-field obe-check"><input type="checkbox" data-field="deployable"${node.deployable ? " checked" : ""} /><span>Развёртывается отдельно</span></label>
        </div>
        ${isRoot ? "" : `<label class="obe-field"><span>Входит в состав</span><select data-field="parent">${optionsHtml(parentOptions, parent ? parent.id : "", { keepUnknown: false })}</select></label>`}
      </section>
      <section class="obe-block"><h3 class="obe-subtitle">Численность</h3>
        <div class="obe-grid-2">
          <label class="obe-field"><span>По штату</span><input type="number" inputmode="numeric" min="0" data-field="personnel.authorized" value="${esc(p.authorized ?? 0)}" /></label>
          <label class="obe-field"><span>В наличии</span><input type="number" inputmode="numeric" min="0" data-field="personnel.current" value="${esc(p.current ?? 0)}" /></label>
        </div>
      </section>
      ${rolesHtml(node)}
      ${weaponsHtml(node)}
      ${equipmentHtml(node)}`;
  }

  function render() {
    if (closed) return;
    root.dataset.view = state.view;
    if (state.view === "list" || !state.structure) renderList();
    else renderTree();
  }

  // ---------------- Действия ----------------

  // Уход из открытого штата: при несохранённых правках спрашивает внутри окна.
  function requestLeave(action) {
    state.menuOpen = false;
    if (state.structure && state.dirty) {
      state.prompt = { action };
      render();
      return;
    }
    performLeave(action);
  }

  function performLeave(action) {
    state.prompt = null;
    if (action === "close") { close(); return; }
    state.view = "list";
    state.structure = null;
    state.dirty = false;
    setMessage(null);
    render();
  }

  function openStructure(structure, origin) {
    session += 1;
    state.structure = structure;
    state.origin = origin;
    state.selectedId = structure.root?.id ?? null;
    state.collapsed = new Set();
    state.dirty = false;
    state.view = "tree";
    setMessage(null);
  }

  function markDirty() { state.dirty = true; }

  function save() {
    const res = saveCustomStructure(state.structure);
    if (!res.ok) {
      setMessage("error", "Штат не сохранён: " + res.errors.map((e) => e.message).join(" "));
      render();
      return res;
    }
    const saved = deepClone(res.structure);
    state.structure = deepClone(res.structure);
    delete state.structure.custom;
    state.origin = { kind: "custom", id: saved.id };
    state.dirty = false;
    if (!findNode(state.structure.root, state.selectedId)) state.selectedId = state.structure.root.id;
    setMessage("ok", `Сохранено как пользовательский штат «${saved.name}» (${saved.id}).`);
    render();
    if (onSaved) onSaved(saved);
    return res;
  }

  function importText(text) {
    try {
      const parsed = parseStructureJson(text);
      const candidate = parsed && parsed.root ? parsed : null;
      if (!candidate) throw new Error("в JSON нет корневого узла root");
      const check = validateStructure(candidate);
      if (!check.valid) throw new Error(check.errors.map((e) => e.message).join(" "));
      const copy = deepClone(candidate);
      delete copy.custom;
      openStructure(copy, { kind: "import", id: copy.id ?? null });
      state.dirty = true;
      setMessage("ok", "JSON загружен. Нажмите «Сохранить», чтобы записать пользовательский штат.");
    } catch (e) {
      setMessage("error", "Ошибка загрузки JSON: " + (e && e.message ? e.message : String(e)));
    }
    render();
  }

  function bindFileInput() {
    const input = root.querySelector('[data-obe="file"]');
    if (!input) return;
    input.addEventListener("change", async () => {
      const file = input.files && input.files[0];
      if (!file) return;
      importText(await file.text());
    });
  }

  function onClick(ev) {
    const btn = ev.target.closest("[data-act]");
    if (state.menuOpen && !(btn && (btn.dataset.act === "menu" || btn.closest(".obe-menu")))) {
      state.menuOpen = false;
      if (!btn) { render(); return; }
      render();
    }
    if (!btn || !root.contains(btn) || btn.disabled) return;
    if (state.prompt && !btn.closest('[data-obe="prompt"]')) return;
    const act = btn.dataset.act;
    const id = btn.dataset.id;
    const idx = btn.dataset.index !== undefined ? Number(btn.dataset.index) : -1;
    const s = state.structure;
    const node = s ? currentNode() : null;
    switch (act) {
      case "close": requestLeave("close"); return;
      case "new": openStructure(createBlankStructure(), { kind: "new", id: null }); state.dirty = true; break;
      case "open": {
        if (btn.dataset.kind === "builtin") {
          const src = builtins.find((x) => x.id === id);
          if (!src) return;
          openStructure(cloneStructureForEdit(src), { kind: "builtin", id });
        } else {
          const src = listCustomStructures().find((x) => x.id === id);
          if (!src) return;
          openStructure(cloneStructureForEdit(src), { kind: "custom", id });
        }
        break;
      }
      case "delete": state.confirmDelete = id; break;
      case "delete-confirm": {
        const ok = deleteCustomStructure(id);
        state.confirmDelete = null;
        setMessage(ok ? "ok" : "warn", ok ? "Пользовательский штат удалён." : "Штат не найден.");
        break;
      }
      case "back-list": requestLeave("list"); return;
      case "menu": state.menuOpen = !state.menuOpen; break;
      case "prompt-stay": state.prompt = null; break;
      case "prompt-discard": performLeave(state.prompt ? state.prompt.action : "list"); return;
      case "prompt-save": {
        const action = state.prompt ? state.prompt.action : "list";
        const res = save();
        if (res && res.ok) { performLeave(action); return; }
        state.prompt = null;
        render();
        return;
      }
      case "view-tree": state.view = "tree"; break;
      case "view-node": state.view = "node"; break;
      case "toggle": if (state.collapsed.has(id)) state.collapsed.delete(id); else state.collapsed.add(id); break;
      case "select": state.selectedId = id; state.view = "node"; break;
      case "save": save(); return;
      case "export": {
        state.menuOpen = false;
        const out = exportable(s);
        downloadJson(doc, out, `${out.id || "orbat_structure"}.json`);
        setMessage("ok", "JSON штата выгружен.");
        break;
      }
      case "import": {
        state.menuOpen = false;
        const f = root.querySelector('[data-obe="file"]');
        render();
        const f2 = root.querySelector('[data-obe="file"]') || f;
        if (f2) f2.click();
        return;
      }
      case "add-child": {
        const parent = findNode(s.root, id) || node;
        const child = addChildNode(s.root, parent.id, { name: "Новое подразделение" });
        state.collapsed.delete(parent.id);
        state.selectedId = child.id;
        state.view = "node";
        markDirty();
        break;
      }
      case "dup-node": { const c = duplicateNode(s.root, node.id); state.selectedId = c.id; markDirty(); break; }
      case "move-up": if (moveNodeAmongSiblings(s.root, node.id, -1)) markDirty(); break;
      case "move-down": if (moveNodeAmongSiblings(s.root, node.id, 1)) markDirty(); break;
      case "del-node": {
        const kids = (node.children || []).length;
        const win = doc.defaultView;
        const q = `Удалить «${node.name}»${kids ? " вместе с подчинёнными (" + kids + ")" : ""}?`;
        if (win && typeof win.confirm === "function" && !win.confirm(q)) return;
        const parent = findParent(s.root, node.id);
        removeNode(s.root, node.id);
        state.selectedId = parent ? parent.id : s.root.id;
        markDirty();
        break;
      }
      case "add-role": {
        node.personnel = { ...(node.personnel || { authorized: 0, current: 0 }) };
        node.personnel.roles = Array.isArray(node.personnel.roles) ? node.personnel.roles : [];
        node.personnel.roles.push({ title: "Новая должность", count: 1 });
        markDirty();
        break;
      }
      case "del-role": if (node.personnel?.roles) { node.personnel.roles.splice(idx, 1); markDirty(); } break;
      case "add-weapon": {
        const sel = root.querySelector('[data-obe="add-weapon"]');
        if (!sel || !sel.value) return;
        node.weapons = Array.isArray(node.weapons) ? node.weapons : [];
        const existing = node.weapons.find((w) => w.id === sel.value);
        if (existing) existing.count = num(existing.count) + 1;
        else node.weapons.push(makeWeaponEntry(sel.value, 1));
        markDirty();
        break;
      }
      case "del-weapon": if (node.weapons) { node.weapons.splice(idx, 1); markDirty(); } break;
      case "add-equipment": {
        const sel = root.querySelector('[data-obe="add-equipment"]');
        if (!sel || !sel.value) return;
        node.equipment = Array.isArray(node.equipment) ? node.equipment : [];
        node.equipment.push(makeEquipmentEntry(sel.value));
        markDirty();
        break;
      }
      case "del-equipment": if (node.equipment) { node.equipment.splice(idx, 1); markDirty(); } break;
      default: return;
    }
    render();
  }

  function onChange(ev) {
    const el = ev.target;
    if (el.tagName === "SELECT") syncSelect(el);
    const s = state.structure;
    if (!s) return;
    if (el.dataset.field === "structure.name" || el.dataset.field === "structure.variantLabel") {
      s[el.dataset.field === "structure.name" ? "name" : "variantLabel"] = el.value;
      markDirty();
      render();
      return;
    }
    const node = currentNode();
    if (!node) return;
    if (el.dataset.role) {
      const r = node.personnel?.roles?.[Number(el.dataset.index)];
      if (!r) return;
      if (el.dataset.role === "count") r.count = num(el.value);
      else if (el.dataset.role === "weaponId") { if (el.value) r.weaponId = el.value; else delete r.weaponId; }
      else r.title = el.value;
      markDirty();
      render();
      return;
    }
    if (el.dataset.weapon) {
      const w = node.weapons?.[Number(el.dataset.index)];
      if (!w) return;
      if (el.dataset.weapon === "count") w.count = num(el.value);
      else w.role = el.value;
      markDirty();
      render();
      return;
    }
    if (el.dataset.equipment) {
      const eq = node.equipment?.[Number(el.dataset.index)];
      if (!eq) return;
      const k = el.dataset.equipment;
      if (k === "name") eq.name = el.value; else eq[k] = num(el.value);
      markDirty();
      render();
      return;
    }
    const f = el.dataset.field;
    if (!f) return;
    switch (f) {
      case "name": node.name = el.value; break;
      case "shortName": node.shortName = el.value; break;
      case "echelon": setNodeEchelon(node, el.value); break;
      case "role": node.role = el.value; break;
      case "attachmentStatus": node.attachmentStatus = el.value; break;
      case "mobility": node.mobility = el.value; break;
      case "deployable": node.deployable = !!el.checked; break;
      case "personnel.authorized":
      case "personnel.current": {
        node.personnel = { ...(node.personnel || {}) };
        node.personnel[f.split(".")[1]] = num(el.value);
        break;
      }
      case "parent": {
        try { reparentNode(s.root, node.id, el.value); } catch (e) { setMessage("error", e.message); }
        break;
      }
      default: return;
    }
    markDirty();
    render();
  }

  function onKey(ev) {
    if (ev.key !== "Escape") return;
    ev.stopPropagation();
    if (state.prompt) { state.prompt = null; render(); return; }
    if (state.menuOpen) { state.menuOpen = false; render(); return; }
    if (state.structure) { requestLeave("close"); return; }
    close();
  }

  function onInput(ev) {
    const el = ev.target;
    if (el.tagName === "TEXTAREA") fitTextarea(el);
    else if (el.tagName === "SELECT") syncSelect(el);
  }

  function onRefit() { if (!closed) autosizeName(); }
  const styleLink = Array.from(doc.querySelectorAll('link[rel="stylesheet"]')).find((l) => l.getAttribute("data-orbat-editor-css") !== null || l.href === ORBAT_EDITOR_CSS_URL);
  if (styleLink) styleLink.addEventListener("load", onRefit);
  if (win0) win0.addEventListener("resize", onRefit);

  root.addEventListener("click", onClick);
  root.addEventListener("change", onChange);
  root.addEventListener("keydown", onKey);
  root.addEventListener("input", onInput);

  // Программное закрытие: без вопроса о несохранённых правках.
  function close() {
    if (closed) return;
    closed = true;
    if (messageTimer) { win0?.clearTimeout(messageTimer); messageTimer = null; }
    if (styleLink) styleLink.removeEventListener("load", onRefit);
    if (win0) win0.removeEventListener("resize", onRefit);
    root.removeEventListener("click", onClick);
    root.removeEventListener("change", onChange);
    root.removeEventListener("keydown", onKey);
    root.removeEventListener("input", onInput);
    root.remove();
    if (onClose) onClose();
  }

  render();

  return {
    close,
    element: root,
    getStructure: () => (state.structure ? deepClone(state.structure) : null),
    importJsonText: (text) => importText(String(text)),
  };
}
