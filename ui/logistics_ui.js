// ui/logistics_ui.js — вкладка штаба «Логистика»: запасы, потребности, допущения и слой «Маршруты снабжения».
// Данные только своей стороны: getLogisticsDashboard(state, playerSide).

import { getLogisticsDashboard, assignLogisticsTask, setLogisticsTaskPriority, reorderLogisticsTask, cancelLogisticsTask, getAssetQueue, LOGISTICS_TASK_QUEUE_DATA } from "../src/quick_battle.js";
import { renderNakaz140SupportSvg } from "../src/nato_symbol_renderer.js";
import { attachBottomSheet, makeThinHandle } from "./bottom_sheet.js";

export const SUPPLY_ROUTES_LAYER_RU = "Маршруты снабжения";

const NET_RU = { depot: "Склад", transport: "Транспорт", repair: "Ремонт" };
const NET_SIGN = { depot: "combat_supply_point", transport: "automobile_platoon", repair: "repair_recovery_unit" };
const CONVOY_STATUS_RU = { idle: "ожидает", loading: "погрузка", en_route: "в пути", unloading: "разгрузка" };
const EVAC_KIND_RU = {
  casevac_pickup: "пункт сбора раненых",
  vehicle_casevac_platoon: "раненые у взвода",
  vehicle_casevac_company: "раненые у роты",
  vehicle_casevac_battalion: "раненые у батальона",
};
const ASSUMPTION_RU = {
  threatRadiusM: "Радиус угрозы плечу маршрута, м",
  ammoFullLoadWhenUnrecorded: "Незаписанный БК считается полным",
  ifakPerSoldier: "IFAK на бойца, если аптечки не записаны",
};

function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function fmt(v) {
  if (typeof v !== "number" || !Number.isFinite(v)) return "—";
  return Number.isInteger(v) ? String(v) : v.toFixed(1).replace(".", ",");
}

export function turnsRu(v) {
  return typeof v === "number" && Number.isFinite(v) ? fmt(v) : "—";
}

const signCache = new Map();
export function nakazSignSvg(key, side, size = 28) {
  const k = key + "|" + side + "|" + size;
  if (!signCache.has(k)) {
    let svg = "";
    try { svg = renderNakaz140SupportSvg(key, { affiliation: side === "rf" ? "hostile" : "friendly", size }); } catch (_) { svg = ""; }
    signCache.set(k, svg);
  }
  return signCache.get(k);
}

function ammoText(byType) {
  const entries = Object.entries(byType || {});
  if (!entries.length) return "—";
  return entries.map(([w, n]) => esc(w) + " " + fmt(n)).join(", ");
}

export function stocksLineHtml(st) {
  const s = st || {};
  const med = s.medical || {};
  const eng = s.engineering || {};
  return '<div class="lg-stocks">'
    + '<span>БК: ' + ammoText(s.ammoByType) + "</span>"
    + "<span>Топливо: " + fmt(s.fuelLiters) + " л</span>"
    + "<span>Вода: " + fmt(s.waterL) + " л</span>"
    + "<span>Пайки: " + fmt(s.rations) + "</span>"
    + "<span>Мед.: IFAK " + fmt(med.ifak) + ", CLS " + fmt(med.cls) + "</span>"
    + "<span>Инж.: мины " + fmt((eng.apMines || 0) + (eng.atMines || 0)) + ", проволока " + fmt(eng.wireM) + " м</span>"
    + "</div>";
}

function needCell(label, r) {
  const x = r || {};
  return '<div class="lg-need-cell"><span class="lg-need-k">' + label + "</span>"
    + '<span>' + fmt(x.current) + " / " + fmt(x.norm) + "</span>"
    + '<span class="lg-short' + (x.shortfall > 0 ? " is-short" : "") + '">нехватка ' + fmt(x.shortfall) + "</span>"
    + '<span data-lg-turns>ходов до исчерпания: ' + turnsRu(x.turnsUntilEmpty) + "</span></div>";
}

function ammoByTypeHtml(byType) {
  const entries = Object.entries(byType || {});
  if (!entries.length) return "";
  return '<ul class="lg-ammo">' + entries.map(([w, a]) => "<li>" + esc(w) + ": " + fmt(a.current) + " / " + fmt(a.norm) + ", нехватка " + fmt(a.shortfall) + "</li>").join("") + "</ul>";
}


const KIND_RU = (LOGISTICS_TASK_QUEUE_DATA && LOGISTICS_TASK_QUEUE_DATA.kindLabelsRu) || {};
export function taskKindRu(kind) {
  const label = KIND_RU[kind];
  return label || ("вид: " + String(kind ?? "—"));
}
const STATUS_RU = {
  pending: "ожидает назначения",
  assigned: "назначено",
  en_route: "в пути",
  executing: "выполняется",
  done: "выполнено",
  cancelled: "отменено",
  failed: "сорвано",
};
const PRIORITY_RU = { high: "высокий", normal: "обычный", low: "низкий" };
const OPEN_TASK = new Set(["pending", "assigned", "en_route", "executing"]);

export function taskStatusRu(status) {
  return STATUS_RU[status] || ("статус: " + String(status ?? "—"));
}

function candidateAssetIds(state, side) {
  const ids = new Set();
  const nets = [state?.logisticsBySide, state?.sandboxSetup?.logisticsBySide, state?.setup?.logisticsBySide];
  for (const n of nets) {
    const net = n && n[side];
    if (!net || !Array.isArray(net.carriers)) continue;
    for (const c of net.carriers) if (c && c.id) ids.add(String(c.id));
    break;
  }
  for (const u of state?.units || []) {
    if (!u || (u.side !== side && !(side === "zsu" && (u.side === "blue" || u.side === "ua")))) continue;
    if (u.structureRole === "maintenance" || u.structureRole === "repair_base") ids.add(String(u.id));
  }
  return [...ids];
}

/** Допустимые средства: пробное назначение на одной копии состояния, без изменения боя. */
export function validAssetsForTask(state, side, taskId) {
  const out = [];
  let clone;
  try { clone = structuredClone(state); } catch (_) { return out; }
  const tasks = clone?.logisticsTasksBySide?.[side]?.tasks || [];
  const task = tasks.find((t) => t && t.id === taskId);
  const snapshot = task ? structuredClone(task) : null;
  for (const id of candidateAssetIds(state, side)) {
    if (task && snapshot) {
      for (const k of Object.keys(task)) delete task[k];
      Object.assign(task, structuredClone(snapshot));
    }
    const res = assignLogisticsTask(clone, side, taskId, id);
    if (res && res.ok) out.push(id);
  }
  return out;
}

function renderRequestsHtml(d, ui) {
  let html = '<section class="lg-block" data-lg="requests"><h4>Заявки</h4>';
  if (ui.message) html += '<div class="lg-msg' + (ui.messageOk ? "" : " is-error") + '" data-lg="taskMessage">' + esc(ui.message) + "</div>";
  const reqs = (Array.isArray(d.needs.requests) ? d.needs.requests : []).slice().sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
  if (d.needs.requestsAvailable === false) {
    html += '<div class="lg-note" data-lg="requestsNote">' + esc(d.needs.requestsNoteRu || "Заявки недоступны.") + "</div>";
  } else if (!reqs.length) {
    html += '<div class="lg-empty" data-lg="requestsEmpty">Заявок нет</div>';
  }
  const open = reqs.filter((t) => OPEN_TASK.has(t.status));
  html += '<ol class="lg-tasks">';
  for (const t of reqs) {
    const isOpen = OPEN_TASK.has(t.status);
    const idx = open.indexOf(t);
    html += '<li class="lg-task" draggable="' + isOpen + '" data-lg-task="' + esc(t.id) + '" data-lg-task-status="' + esc(t.status) + '" data-lg-task-priority="' + esc(t.priority) + '">';
    html += '<div class="lg-task-head">' + (isOpen ? '<span class="lg-drag" data-lg-drag aria-hidden="true">≡</span>' : "") + "<b>" + esc(taskKindRu(t.kind)) + "</b> · " + esc(t.targetUnitId || t.pointId || "") + "</div>";
    html += '<div class="lg-task-meta">' + esc(taskStatusRu(t.status)) + " · приоритет: " + esc(PRIORITY_RU[t.priority] || t.priority) + (t.assignedAssetId ? " · средство: " + esc(t.assignedAssetId) : "") + "</div>";
    if (t.reasonRu) html += '<div class="lg-reason">' + esc(t.reasonRu) + "</div>";
    if (isOpen) {
      html += '<div class="lg-task-actions">';
      html += '<button type="button" data-lg-up="' + esc(t.id) + '" aria-label="Выше"' + (idx <= 0 ? " disabled" : "") + ">↑</button>";
      html += '<button type="button" data-lg-down="' + esc(t.id) + '" aria-label="Ниже"' + (idx < 0 || idx >= open.length - 1 ? " disabled" : "") + ">↓</button>";
      for (const pr of ["high", "normal", "low"]) {
        html += '<button type="button" class="lg-prio' + (t.priority === pr ? " is-active" : "") + '" data-lg-priority="' + pr + '" data-lg-task-id="' + esc(t.id) + '">' + PRIORITY_RU[pr] + "</button>";
      }
      html += "</div>";
      if (t.status === "pending" || t.status === "assigned") {
        const assets = (ui.validAssets && ui.validAssets(t.id)) || [];
        html += '<div class="lg-assign"><select data-lg-asset-for="' + esc(t.id) + '" aria-label="Средство">';
        html += '<option value="">— средство —</option>';
        for (const a of assets) html += '<option value="' + esc(a) + '">' + esc(a) + "</option>";
        html += '</select><button type="button" data-lg-assign="' + esc(t.id) + '">Назначить</button></div>';
        if (!assets.length) html += '<div class="lg-note">Допустимых средств нет</div>';
      }
      html += '<button type="button" class="lg-cancel" data-lg-cancel="' + esc(t.id) + '">Отменить</button>';
    }
    html += "</li>";
  }
  html += "</ol>";
  const queues = d.needs.assetQueues || [];
  html += '<div class="lg-sub">Очереди средств</div>';
  if (!queues.length) html += '<div class="lg-empty">Назначенных средств нет</div>';
  for (const q of queues) {
    html += '<div class="lg-asset-queue" data-lg-asset-queue="' + esc(q.assetId) + '"><b>' + esc(q.assetId) + "</b><ol>" + (q.tasks || []).map((t) => "<li>" + esc(taskKindRu(t.kind)) + " · " + esc(t.targetUnitId || t.pointId || "") + " · " + esc(taskStatusRu(t.status)) + "</li>").join("") + "</ol></div>";
  }
  html += "</section>";
  return html;
}

export function renderAssetQueueHtml(state, assetIds, viewerSide) {
  const blocks = [];
  for (const assetId of assetIds) {
    const q = getAssetQueue(state, assetId, viewerSide);
    if (!q || q.ok === false) continue;
    const tasks = q.tasks || [];
    if (!tasks.length) continue;
    blocks.push('<div class="lg-asset-queue" data-lg-card-queue="' + esc(assetId) + '"><b>Очередь логистики: ' + esc(assetId) + "</b><ol>" + tasks.map((t) => "<li>" + esc(taskKindRu(t.kind)) + " · " + esc(t.targetUnitId || t.pointId || "") + " · " + esc(taskStatusRu(t.status)) + " · " + esc(PRIORITY_RU[t.priority] || t.priority) + "</li>").join("") + "</ol></div>");
  }
  if (!blocks.length) return "";
  return '<div class="lg-card-queues" data-lg="cardQueues">' + blocks.join("") + "</div>";
}

export function buildLogisticsModel(state, side) {
  const own = side || state?.playerSide || "zsu";
  const d = getLogisticsDashboard(state, own);
  return d;
}

export function renderLogisticsHtml(d, ui = {}) {
  if (!d || d.ok === false) return '<div class="lg-empty">' + esc(d?.reasonRu || "Нет данных логистики") + "</div>";
  const b = d.stocks.battalion;
  const open = ui.open || new Set();
  const names = ui.names || new Map();
  const label = (id, fallback) => esc(names.get(String(id)) || fallback || id);
  let html = '<div class="lg-root" data-lg-side="' + esc(d.side) + '">';
  html += '<div class="lg-sections" role="tablist">';
  const sec = ui.section || "stocks";
  for (const [id, t] of [["stocks", "Запасы"], ["needs", "Потребности"], ["requests", "Заявки"], ["routes", "Маршруты"], ["assumptions", "Допущения"]]) {
    html += '<button type="button" class="lg-sec-btn' + (sec === id ? " is-active" : "") + '" data-lg-section="' + id + '" aria-pressed="' + (sec === id) + '">' + t + "</button>";
  }
  html += "</div>";

  if (sec === "stocks") {
    html += '<section class="lg-block" data-lg="battalion"><h4>Батальон — всего</h4>' + stocksLineHtml(b.stocks) + "</section>";
    html += '<section class="lg-block" data-lg="companies"><h4>Роты</h4>';
    for (const co of b.companies) {
      const isOpen = open.has("co:" + co.id);
      html += '<div class="lg-company" data-lg-company="' + esc(co.id) + '">';
      html += '<button type="button" class="lg-drill" data-lg-toggle="co:' + esc(co.id) + '" aria-expanded="' + isOpen + '">' + (isOpen ? "▾ " : "▸ ") + label(co.id, co.id) + " · подразделений: " + co.units.length + "</button>";
      html += stocksLineHtml(co.stocks);
      if (isOpen) {
        html += '<div class="lg-units">';
        for (const u of co.units) html += '<div class="lg-unit" data-lg-unit="' + esc(u.id) + '"><div class="lg-unit-name">' + label(u.id, u.name) + "</div>" + stocksLineHtml(u.stocks) + "</div>";
        html += "</div>";
      }
      html += "</div>";
    }
    html += "</section>";
    html += '<section class="lg-block" data-lg="support"><h4>Подразделения обеспечения</h4>';
    if (!b.supportUnits.length) html += '<div class="lg-empty">Нет</div>';
    for (const u of b.supportUnits) html += '<div class="lg-unit" data-lg-unit="' + esc(u.id) + '"><div class="lg-unit-name">' + label(u.id, u.name) + "</div>" + stocksLineHtml(u.stocks) + "</div>";
    html += "</section>";
    const net = d.stocks.network || {};
    html += '<section class="lg-block lg-network" data-lg="network"><h4>Сеть снабжения</h4><p class="lg-note">Склад, транспорт и ремонт показаны отдельно и не входят в итог батальона.</p>';
    for (const k of ["depot", "transport", "repair"]) {
      const arr = net[k] || [];
      html += '<div class="lg-net-group" data-lg-network="' + k + '"><div class="lg-net-title"><span class="lg-sign">' + nakazSignSvg(NET_SIGN[k], d.side, 26) + "</span>" + NET_RU[k] + " · " + arr.length + "</div>";
      if (!arr.length) html += '<div class="lg-empty">Нет данных</div>';
      for (const e of arr) html += '<div class="lg-unit" data-lg-node="' + esc(e.nodeId ?? e.hostUnitId ?? "") + '"><div class="lg-unit-name">' + label(e.hostUnitId, e.nodeId || e.kind) + (e.position?.mgrs ? ' <span class="lg-mgrs">' + esc(e.position.mgrs) + "</span>" : "") + "</div>" + stocksLineHtml(e.stocks) + "</div>";
      html += "</div>";
    }
    html += "</section>";
  }

  if (sec === "needs") {
    html += '<section class="lg-block" data-lg="needs"><h4>Потребности подразделений</h4>';
    for (const n of d.needs.units) {
      html += '<div class="lg-need" data-lg-need="' + esc(n.unitId) + '"><div class="lg-unit-name">' + label(n.unitId, n.unitId) + "</div><div class=\"lg-need-grid\">"
        + needCell("БК", n.ammo) + needCell("Топливо", n.fuel) + needCell("Вода", n.water) + needCell("Пайки", n.rations) + "</div>"
        + ammoByTypeHtml(n.ammo?.byType) + "</div>";
    }
    html += "</section>";

    html += '<section class="lg-block" data-lg="evac"><h4>Эвакуация</h4><div class="lg-sub">Заявки на эвакуацию</div>';
    const ev = d.needs.evacRequests || [];
    if (!ev.length) html += '<div class="lg-empty">Заявок на эвакуацию нет</div>';
    else html += '<ul class="lg-evac">' + ev.map((q) => '<li data-lg-evac="' + esc(q.requestId) + '">' + label(q.unitId, q.unitId) + " · раненых: " + fmt(q.casualties) + " · приоритет " + fmt(q.priority) + " · " + esc(q.status || "—") + "</li>").join("") + "</ul>";
    html += '<div class="lg-sub">Ожидают эвакуации</div>';
    const aw = d.needs.casualtiesAwaitingEvacuation || [];
    if (!aw.length) html += '<div class="lg-empty">Раненых, ожидающих эвакуации, нет</div>';
    else html += '<ul class="lg-evac">' + aw.map((a) => '<li data-lg-awaiting="' + esc(a.pointId) + '">' + esc(a.pointId) + " · " + esc(EVAC_KIND_RU[a.kind] || a.kind) + " · раненых: " + fmt(a.casualties) + (a.position?.mgrs ? " · " + esc(a.position.mgrs) : "") + "</li>").join("") + "</ul>";
    html += "</section>";
  }

  if (sec === "requests") {
    html += renderRequestsHtml(d, ui);
  }

  if (sec === "routes") {
    const rt = d.routes || {};
    html += '<section class="lg-block" data-lg="routes"><h4>Маршруты снабжения</h4>';
    html += '<label class="lg-layer-toggle"><input type="checkbox" data-lg-layer-toggle ' + (ui.layerOn ? "checked" : "") + "> Показывать «" + SUPPLY_ROUTES_LAYER_RU + "» на карте</label>";
    html += '<ul class="lg-legend" data-lg="legend">'
      + '<li><span class="lg-swatch lg-swatch-open"></span>открытое плечо — сплошная линия</li>'
      + '<li><span class="lg-swatch lg-swatch-threatened"></span>под угрозой — жёлтый пунктир</li>'
      + '<li><span class="lg-swatch lg-swatch-blocked"></span>сорвано — красный пунктир с крестом</li>'
      + '<li><span class="lg-swatch lg-swatch-evac"></span>эвакуация — фиолетовая линия</li>'
      + "</ul>";
    const legs = rt.legs || [];
    if (!legs.length) html += '<div class="lg-empty">Плеч маршрутов нет</div>';
    html += '<ul class="lg-legs">';
    for (const l of legs) {
      const st = l.blocked ? "blocked" : l.threatened ? "threatened" : "open";
      const stRu = l.blocked ? "сорвано" : l.threatened ? "под угрозой" : "открыто";
      html += '<li data-lg-leg="' + esc(l.id) + '" data-lg-leg-state="' + st + '">' + (l.layer === "evac" ? "Эвакуация" : "Снабжение") + " · " + esc(l.from) + " → " + esc(l.to) + " · " + stRu + (l.reasonRu ? '<div class="lg-reason">' + esc(l.reasonRu) + "</div>" : "") + "</li>";
    }
    html += "</ul>";
    html += '<div class="lg-sub">Конвои</div>';
    const cv = rt.convoys || [];
    if (!cv.length) html += '<div class="lg-empty">Конвоев нет</div>';
    else html += '<ul class="lg-convoys">' + cv.map((c) => '<li data-lg-convoy="' + esc(c.id) + '" data-lg-convoy-status="' + esc(c.status) + '"><span class="lg-sign">' + nakazSignSvg(c.kind === "battalion_medical" || c.source === "casevac_shuttle" ? "sanitary_apc" : "automobile", d.side, 24) + "</span>" + esc(c.id) + " · " + esc(CONVOY_STATUS_RU[c.status] || c.status) + (c.operational === false ? " · небоеспособен" : "") + "</li>").join("") + "</ul>";
    html += "</section>";
  }

  if (sec === "assumptions") {
    html += '<section class="lg-block" data-lg="assumptions"><h4>Допущения</h4><ul class="lg-assumptions">';
    for (const a of d.assumptions || []) {
      html += '<li data-lg-assumption="' + esc(a.key) + '"><span class="lg-tag">' + esc(a.tag || "допущение") + "</span> " + esc(ASSUMPTION_RU[a.key] || a.key) + ": " + esc(typeof a.value === "boolean" ? (a.value ? "да" : "нет") : a.value) + "</li>";
    }
    html += "</ul></section>";
  }
  html += "</div>";
  return html;
}

export function createLogisticsTab(opts) {
  const doc = opts.document || document;
  const state = { section: "stocks", open: new Set(), message: "", messageOk: true };
  let sheet = null;
  let sheetBody = null;
  let sheetCtl = null;
  let pageHost = null;

  const isPhone = () => typeof window !== "undefined" && window.innerWidth <= 699;

  function names() {
    const m = new Map();
    for (const u of opts.getState()?.units || []) if (u && u.id !== undefined) m.set(String(u.id), u.name || u.shortName || String(u.id));
    return m;
  }

  function model() {
    const st = opts.getState();
    try {
      return getLogisticsDashboard(st, st?.playerSide || "zsu");
    } catch (err) {
      return { ok: false, reasonRu: "Данные логистики недоступны." };
    }
  }

  function ensureSheet() {
    if (sheet) return;
    sheet = doc.createElement("section");
    sheet.id = "ttLogisticsSheet";
    sheet.className = "lg-sheet";
    sheet.hidden = true;
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-label", "Логистика");
    sheet.setAttribute("data-sheet-snap", "half");
    const handle = makeThinHandle(doc, "lg-sheet-handle", { "data-lg": "handle", "aria-label": "Потяните, чтобы изменить высоту листа «Логистика»" });
    const head = doc.createElement("div");
    head.className = "lg-sheet-head";
    head.innerHTML = '<span>Логистика</span><button type="button" class="lg-sheet-close" data-lg="close" aria-label="Закрыть">✕</button>';
    sheetBody = doc.createElement("div");
    sheetBody.className = "lg-sheet-body";
    sheet.append(handle, head, sheetBody);
    doc.body.appendChild(sheet);
    head.querySelector("[data-lg=close]").addEventListener("click", () => closeSheet());
    sheetCtl = attachBottomSheet({
      sheet,
      handles: [handle],
      getSnap: () => sheet.getAttribute("data-sheet-snap") || "half",
      applySnap(next) {
        sheet.setAttribute("data-sheet-snap", next);
        if (next === "collapsed") closeSheet();
      },
    });
  }

  function closeSheet() {
    if (sheet) sheet.hidden = true;
  }

  function html() {
    const st = opts.getState();
    const side = st?.playerSide || "zsu";
    return renderLogisticsHtml(model(), {
      section: state.section,
      open: state.open,
      names: names(),
      layerOn: Boolean(opts.isLayerOn?.()),
      message: state.message,
      messageOk: state.messageOk,
      validAssets: (() => { const cache = new Map(); return (taskId) => { if (!cache.has(taskId)) cache.set(taskId, validAssetsForTask(st, side, taskId)); return cache.get(taskId); }; })(),
    });
  }

  function bind(root) {
    root.querySelectorAll("[data-lg-section]").forEach((b) => b.addEventListener("click", () => { state.section = b.dataset.lgSection; render(); }));
    root.querySelectorAll("[data-lg-toggle]").forEach((b) => b.addEventListener("click", () => {
      const k = b.dataset.lgToggle;
      if (state.open.has(k)) state.open.delete(k); else state.open.add(k);
      render();
    }));

    const st = opts.getState();
    const side = st?.playerSide || "zsu";
    const after = (res) => {
      state.message = (res && res.reasonRu) || "";
      state.messageOk = Boolean(res && res.ok);
      opts.onChange?.();
      render();
    };
    root.querySelectorAll("[data-lg-assign]").forEach((b) => b.addEventListener("click", () => {
      const id = b.dataset.lgAssign;
      const sel = root.querySelector('[data-lg-asset-for="' + CSS.escape(id) + '"]');
      const assetId = sel ? sel.value : "";
      if (!assetId) { after({ ok: false, reasonRu: "Выберите средство." }); return; }
      after(assignLogisticsTask(st, side, id, assetId));
    }));
    root.querySelectorAll("[data-lg-priority]").forEach((b) => b.addEventListener("click", () => {
      after(setLogisticsTaskPriority(st, side, b.dataset.lgTaskId, b.dataset.lgPriority));
    }));
    const openIds = () => [...root.querySelectorAll("[data-lg-task]")].filter((li) => OPEN_TASK.has(li.dataset.lgTaskStatus)).map((li) => li.dataset.lgTask);
    root.querySelectorAll("[data-lg-up]").forEach((b) => b.addEventListener("click", () => {
      const ids = openIds();
      const i = ids.indexOf(b.dataset.lgUp);
      if (i > 0) after(reorderLogisticsTask(st, side, b.dataset.lgUp, i));
    }));
    root.querySelectorAll("[data-lg-down]").forEach((b) => b.addEventListener("click", () => {
      const ids = openIds();
      const i = ids.indexOf(b.dataset.lgDown);
      if (i >= 0 && i < ids.length - 1) after(reorderLogisticsTask(st, side, b.dataset.lgDown, i + 2));
    }));
    root.querySelectorAll("[data-lg-cancel]").forEach((b) => b.addEventListener("click", () => {
      after(cancelLogisticsTask(st, side, b.dataset.lgCancel));
    }));
    let dragId = null;
    root.querySelectorAll("[data-lg-task][draggable=true]").forEach((li) => {
      li.addEventListener("dragstart", (ev) => { dragId = li.dataset.lgTask; ev.dataTransfer?.setData("text/plain", dragId); });
      li.addEventListener("dragover", (ev) => { ev.preventDefault(); });
      li.addEventListener("drop", (ev) => {
        ev.preventDefault();
        const ids = openIds();
        const to = ids.indexOf(li.dataset.lgTask);
        if (dragId && to >= 0 && dragId !== li.dataset.lgTask) after(reorderLogisticsTask(st, side, dragId, to + 1));
        dragId = null;
      });
      let touchId = null;
      li.addEventListener("pointerdown", (ev) => {
        if (ev.pointerType !== "touch") return;
        if (!ev.target.closest("[data-lg-drag]")) return;
        touchId = li.dataset.lgTask;
        li.setPointerCapture?.(ev.pointerId);
      });
      li.addEventListener("pointerup", (ev) => {
        if (!touchId) return;
        const el = doc.elementFromPoint(ev.clientX, ev.clientY);
        const target = el && el.closest ? el.closest("[data-lg-task]") : null;
        const ids = openIds();
        const to = target ? ids.indexOf(target.dataset.lgTask) : -1;
        const from = touchId;
        touchId = null;
        if (to >= 0 && target.dataset.lgTask !== from) after(reorderLogisticsTask(st, side, from, to + 1));
      });
    });

    const lt = root.querySelector("[data-lg-layer-toggle]");
    if (lt) lt.addEventListener("change", () => { opts.setLayerOn?.(lt.checked); });
  }

  function render() {
    const h = html();
    if (pageHost) { pageHost.innerHTML = isPhone() ? '<button type="button" class="lg-open-sheet" data-lg="open-sheet">Открыть «Логистика» листом</button>' : h; bind(pageHost); pageHost.querySelector("[data-lg=open-sheet]")?.addEventListener("click", () => openSheet()); }
    if (sheet && !sheet.hidden) { sheetBody.innerHTML = h; bind(sheetBody); }
  }

  function openSheet() {
    ensureSheet();
    sheet.hidden = false;
    sheet.setAttribute("data-sheet-snap", "half");
    render();
  }

  return {
    mount(page) {
      pageHost = page;
      render();
    },
    render,
    onTabSelected() {
      if (isPhone()) {
        openSheet();
        opts.closeHq?.();
      } else {
        closeSheet();
        render();
      }
    },
    openSheet,
    closeSheet,
    model,
    get section() { return state.section; },
  };
}
