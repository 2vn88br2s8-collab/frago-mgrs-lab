// ui/mgrs_coa_istar_ui.js — Контроллер HUD «COA / ISTAR»: быстрое (радиальное) меню элементов замысла
// и мер координации огня (PL, OBJ, Axis, CFL, FSCL, RFL, NFA) и редактор зон разведки ISTAR (NAI / TAI / EA)
// нативно в координатах MGRS. Структуры данных совместимы с движками замысла и задач разведки:
// графические элементы — { kind: phase_line | objective | axis_of_advance, shape, points | position },
// меры координации огня — { kind: CFL | FSCL | RFL | NFA, shape: polyline | circle },
// зоны разведки — { kind: NAI | TAI | EA, shape: "circle", centerMgrs, radiusM, watchers }.
// Модуль без побочных эффектов при импорте; состояние хранит вызывающая сторона через get*/on*Change.

import { parseMgrs, latLonToMgrs } from "../src/mgrs.js";

export const COA_TOOL_KINDS = Object.freeze([
  Object.freeze({ id: "PL", group: "graphic", kind: "phase_line", labelRu: "Рубеж", hintRu: "Рубеж регулирования (PL)", geometry: "line", points: 2 }),
  Object.freeze({ id: "OBJ", group: "graphic", kind: "objective", labelRu: "Объект", hintRu: "Объект овладения (OBJ)", geometry: "point", points: 1 }),
  Object.freeze({ id: "Axis", group: "graphic", kind: "axis_of_advance", labelRu: "Ось", hintRu: "Ось наступления (Axis)", geometry: "line", points: 2 }),
  Object.freeze({ id: "CFL", group: "fscm", kind: "CFL", labelRu: "CFL", hintRu: "Рубеж согласованного огня (CFL)", geometry: "line", points: 2 }),
  Object.freeze({ id: "FSCL", group: "fscm", kind: "FSCL", labelRu: "FSCL", hintRu: "Рубеж координации огневой поддержки (FSCL)", geometry: "line", points: 2 }),
  Object.freeze({ id: "RFL", group: "fscm", kind: "RFL", labelRu: "RFL", hintRu: "Рубеж ограничения огня (RFL)", geometry: "line", points: 2 }),
  Object.freeze({ id: "NFA", group: "fscm", kind: "NFA", labelRu: "NFA", hintRu: "Запретная зона огня (NFA)", geometry: "circle", points: 1 }),
]);

export const ISTAR_ZONE_KINDS = Object.freeze([
  Object.freeze({ id: "NAI", labelRu: "NAI · наблюдение" }),
  Object.freeze({ id: "TAI", labelRu: "TAI · целеуказание" }),
  Object.freeze({ id: "EA", labelRu: "EA · район огневого поражения" }),
]);

export const DEFAULT_NFA_RADIUS_M = 300;
export const DEFAULT_ZONE_RADIUS_M = 250;

const TOOL_BY_ID = new Map(COA_TOOL_KINDS.map((t) => [t.id, t]));

function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }

/** Привести точку (строка MGRS, { mgrs }, { lat, lon }) к строке MGRS или null. */
export function toMgrsString(p) {
  try {
    if (typeof p === "string") return parseMgrs(p).normalized;
    if (p && typeof p === "object") {
      if (typeof p.mgrs === "string") return parseMgrs(p.mgrs).normalized;
      if (Number.isFinite(p.lat) && Number.isFinite(p.lon)) return latLonToMgrs(p.lat, p.lon, 1);
      if (p.position) return toMgrsString(p.position);
      if (p.center) return toMgrsString(p.center);
    }
  } catch { /* некорректная координата */ }
  return null;
}

function nextSeqId(list, prefix) {
  let n = list.length + 1;
  const ids = new Set(list.map((x) => x && String(x.id)));
  while (ids.has(prefix + "_" + String(n).padStart(3, "0"))) n += 1;
  return prefix + "_" + String(n).padStart(3, "0");
}

function ensureCoa(st) {
  const s = st && typeof st === "object" ? st : {};
  if (!Array.isArray(s.graphics)) s.graphics = [];
  if (!Array.isArray(s.fscmZones)) s.fscmZones = [];
  return s;
}

function ensureIstar(st) {
  if (Array.isArray(st)) return { zones: st };
  const s = st && typeof st === "object" ? st : {};
  if (!Array.isArray(s.zones)) s.zones = [];
  return s;
}

/** Список элементов COA/FSCM в едином виде для отображения. */
export function listCoaItems(coaState) {
  const s = ensureCoa(coaState);
  const out = [];
  for (const g of s.graphics) {
    if (!g) continue;
    const tool = COA_TOOL_KINDS.find((t) => t.group === "graphic" && t.kind === g.kind);
    out.push({ id: g.id, store: "graphics", toolId: tool ? tool.id : null, kind: g.kind, labelRu: g.labelRu || g.kindLabelRu || g.kind, raw: g });
  }
  for (const z of s.fscmZones) {
    if (!z) continue;
    const tool = TOOL_BY_ID.get(String(z.kind || "").toUpperCase());
    out.push({ id: z.id, store: "fscmZones", toolId: tool ? tool.id : null, kind: z.kind, labelRu: z.nameRu || z.labelRu || z.kind, raw: z });
  }
  return out;
}

export function describeCoaGeometry(item) {
  const g = item && item.raw ? item.raw : item;
  if (!g) return "";
  if (Array.isArray(g.points) && g.points.length) return g.points.map((p) => toMgrsString(p) || String(p)).join(" → ");
  const c = g.center ?? g.position ?? g.mgrs;
  const cs = c !== undefined && c !== null ? (toMgrsString(c) || String(c)) : "";
  return g.radiusM ? cs + " · R " + g.radiusM + " м" : cs;
}

/** Создать элемент COA/FSCM по точкам MGRS. Возвращает { ok, item | reason }. */
export function createCoaItem(coaState, toolId, points, opts = {}) {
  const tool = TOOL_BY_ID.get(toolId);
  if (!tool) return { ok: false, reason: "Неизвестный тип элемента: " + String(toolId) };
  const s = ensureCoa(coaState);
  const pts = (Array.isArray(points) ? points : [points]).map(toMgrsString);
  if (pts.length < tool.points || pts.some((p) => !p)) {
    return { ok: false, reason: tool.hintRu + ": нужны корректные координаты MGRS (" + tool.points + " точ.)." };
  }
  if (tool.group === "graphic") {
    const rec = {
      id: nextSeqId(s.graphics, "gfx"),
      kind: tool.kind,
      kindLabelRu: tool.hintRu,
      labelRu: opts.labelRu || tool.hintRu,
      phaseId: null,
      unitIds: [],
    };
    if (tool.geometry === "line") { rec.shape = "polyline"; rec.points = pts.slice(0, 2); }
    else { rec.shape = "point"; rec.position = pts[0]; }
    s.graphics.push(rec);
    return { ok: true, item: clone(rec), store: "graphics" };
  }
  const zone = {
    id: nextSeqId(s.fscmZones, "fscm"),
    kind: tool.kind,
    labelRu: tool.hintRu,
    nameRu: opts.labelRu || null,
    side: opts.side || "both",
    active: true,
    reasonRu: null,
  };
  if (tool.geometry === "line") {
    zone.shape = "polyline";
    zone.points = pts.slice(0, 2);
    zone.toleranceM = 25;
    zone.friendlySide = null;
  } else {
    const r = Number(opts.radiusM);
    zone.shape = "circle";
    zone.center = pts[0];
    zone.radiusM = Number.isFinite(r) && r > 0 ? r : DEFAULT_NFA_RADIUS_M;
  }
  s.fscmZones.push(zone);
  return { ok: true, item: clone(zone), store: "fscmZones" };
}

export function deleteCoaItem(coaState, id) {
  const s = ensureCoa(coaState);
  const sid = String(id);
  const gi = s.graphics.findIndex((g) => g && String(g.id) === sid);
  if (gi >= 0) return { ok: true, removed: s.graphics.splice(gi, 1)[0] };
  const fi = s.fscmZones.findIndex((z) => z && String(z.id) === sid);
  if (fi >= 0) return { ok: true, removed: s.fscmZones.splice(fi, 1)[0] };
  return { ok: false, reason: "Элемент не найден: " + sid };
}

/** Создать зону ISTAR (NAI / TAI / EA): центр MGRS + радиус в метрах + наблюдатель/БпЛА. */
export function createIstarZoneRecord(istarState, spec = {}) {
  const s = ensureIstar(istarState);
  const kind = String(spec.kind || "NAI").toUpperCase();
  if (!ISTAR_ZONE_KINDS.some((k) => k.id === kind)) return { ok: false, reason: "Неверный тип зоны: выберите NAI, TAI или EA." };
  const center = toMgrsString(spec.centerMgrs ?? spec.center ?? spec.mgrs);
  if (!center) return { ok: false, reason: "Укажите корректные координаты MGRS центра зоны." };
  const radiusM = Number(spec.radiusM ?? spec.radius);
  if (!Number.isFinite(radiusM) || radiusM <= 0) return { ok: false, reason: "Радиус зоны должен быть больше 0 м." };
  const observerId = spec.observerId ? String(spec.observerId) : null;
  const n = s.zones.filter((z) => z && String(z.kind).toUpperCase() === kind).length + 1;
  const rec = {
    id: spec.id ? String(spec.id) : nextSeqId(s.zones, kind.toLowerCase()),
    kind,
    name: spec.name || (kind + " " + n),
    side: spec.side || "zsu",
    active: true,
    shape: "circle",
    centerMgrs: center,
    center,
    radiusM,
    observerId,
    watchers: observerId ? [observerId] : [],
    note: "",
  };
  s.zones.push(rec);
  return { ok: true, zone: clone(rec) };
}

export function deleteIstarZoneRecord(istarState, id) {
  const s = ensureIstar(istarState);
  const i = s.zones.findIndex((z) => z && String(z.id) === String(id));
  if (i < 0) return { ok: false, reason: "Зона не найдена: " + String(id) };
  return { ok: true, removed: s.zones.splice(i, 1)[0] };
}

export function bindIstarObserver(istarState, id, observerId) {
  const s = ensureIstar(istarState);
  const z = s.zones.find((q) => q && String(q.id) === String(id));
  if (!z) return { ok: false, reason: "Зона не найдена: " + String(id) };
  z.observerId = observerId ? String(observerId) : null;
  z.watchers = z.observerId ? [z.observerId] : [];
  return { ok: true, zone: clone(z) };
}

function isDedicatedReconUnit(u) {
  const role = String(u?.structureRole ?? u?.role ?? "").toLowerCase();
  const name = String(u?.name ?? u?.shortName ?? "");
  return ["recon", "uav", "uav_recon", "observer", "forward_observer"].includes(role) || u?.observer === true
    || /розвід|развед|бпла|спостер|наблюд/i.test(name)
    || /^(РЗВ|ВУ)$/i.test(String(u?.shortName ?? u?.name ?? "").trim()) || /_(rzv|vu)$/.test(String(u?.id));
}

/** Кандидаты в наблюдатели: средства разведки, затем остальные свои подразделения как наблюдательные посты. */
export function listObserverCandidates(istarState) {
  const s = istarState && typeof istarState === "object" && !Array.isArray(istarState) ? istarState : {};
  const dedicated = [], posts = [];
  const seen = new Set();
  const add = (x, kindRu, post = false) => {
    if (!x || x.id === undefined || x.id === null) return;
    if (s.side && x.side && String(x.side) !== String(s.side)) return;
    const id = String(x.id);
    if (seen.has(id)) return;
    seen.add(id);
    const lost = x.destroyed === true || x.alive === false;
    const moving = Array.isArray(x.route?.waypoints) && x.route.waypoints.length > (x.route.waypointsReached ?? 0);
    const reasonRu = x.reasonRu || (lost ? "Недоступно: подразделение выведено из строя" : moving ? "Занято: подразделение совершает манёвр" : "Доступно");
    const available = x.available !== undefined ? x.available !== false : !lost && !moving;
    (post ? posts : dedicated).push({
      id, name: x.nameRu || x.name || x.shortName || x.label || id, kindRu,
      available, reasonRu, disabled: lost || x.status === "unavailable",
      groupId: post ? "observation_post" : "dedicated_recon",
      groupNameRu: post ? "Наблюдательный пост (любое подразделение)" : "Средства разведки",
    });
  };
  if (Array.isArray(s.reconAssets)) {
    for (const a of s.reconAssets) add(a, a?.kindRu || "Разведка", a?.kind === "observation_post");
  } else {
    (Array.isArray(s.observers) ? s.observers : []).forEach((o) => add(o, o && (o.isUav || o.kind === "uav") ? "БпЛА" : "Наблюдатель"));
    (Array.isArray(s.uavs) ? s.uavs : []).forEach((u) => add(u, "БпЛА"));
    const units = Array.isArray(s.units) ? s.units.filter(Boolean) : [];
    for (const u of units) if (isDedicatedReconUnit(u)) add(u, u.role === "uav" || u.structureRole === "uav" || u.structureRole === "uav_recon" ? "БпЛА" : "Разведка");
    for (const u of units) if (!isDedicatedReconUnit(u)) add(u, "Отряд", true);
  }
  return [...dedicated, ...posts];
}

function appendObserverOptions(select, candidates) {
  const groups = new Map();
  for (const c of candidates) {
    let group = groups.get(c.groupId);
    if (!group) {
      group = h("optgroup", null);
      group.setAttribute("label", c.groupNameRu);
      group.label = c.groupNameRu;
      groups.set(c.groupId, group);
      select.appendChild(group);
    }
    const o = h("option", null, c.kindRu + ": " + c.name + " — " + c.reasonRu);
    o.value = c.id;
    if (c.disabled) o.setAttribute("disabled", "");
    group.appendChild(o);
  }
  if (select.style) Object.assign(select.style, { maxWidth: "100%", minWidth: "0", minHeight: "44px", boxSizing: "border-box" });
}

function h(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

function button(cls, text, attrs = {}) {
  const b = h("button", cls, text);
  b.type = "button";
  for (const [k, v] of Object.entries(attrs)) b.setAttribute(k, String(v));
  return b;
}

/**
 * mountCoaIstarUI(options) — смонтировать панель «COA / ISTAR».
 * options: { rootEl, getCoaState, getIstarState, onCoaChange, onIstarChange, onRequestMapPick, onOverlayToggle, onFlyTo }
 * Возвращает контроллер { open(tab), close(), toggle(tab), isOpen(), refresh(), destroy(), deliverMapPick(point), ... }.
 */
export function mountCoaIstarUI(options = {}) {
  const {
    rootEl,
    getCoaState,
    getIstarState,
    onCoaChange,
    onIstarChange,
    onRequestMapPick,
    onOverlayToggle,
    onFlyTo,
  } = options;
  const host = rootEl || document.body;

  const fallbackCoa = { graphics: [], fscmZones: [] };
  const fallbackIstar = { zones: [] };
  const coa = () => ensureCoa(typeof getCoaState === "function" ? (getCoaState() || fallbackCoa) : fallbackCoa);
  const istar = () => {
    const raw = typeof getIstarState === "function" ? getIstarState() : null;
    return ensureIstar(raw || fallbackIstar);
  };

  let opened = false;
  let tab = "coa";
  let pending = null; // { source, toolId?, points: [], needed }
  let destroyed = false;
  let zoneKind = "NAI";

  // ---- DOM ----
  const panel = h("section", "mci-panel");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "COA / ISTAR");
  panel.hidden = true;

  const head = h("div", "mci-head");
  const tabs = h("div", "mci-tabs");
  tabs.setAttribute("role", "tablist");
  const tabCoa = button("mci-tab", "COA / FSCM", { role: "tab", "data-mci-tab": "coa" });
  const tabIstar = button("mci-tab", "ISTAR · зоны", { role: "tab", "data-mci-tab": "istar" });
  tabs.append(tabCoa, tabIstar);
  const closeBtn = button("mci-close", "✕", { "aria-label": "Закрыть", "data-mci": "close" });
  head.append(tabs, closeBtn);

  const pickBar = h("div", "mci-pickbar");
  pickBar.hidden = true;
  const pickText = h("span", "mci-picktext");
  const pickDone = button("mci-btn mci-primary", "Готово", { "data-mci": "pickDone" });
  const pickCancel = button("mci-btn", "Отмена", { "data-mci": "pickCancel" });
  pickBar.append(pickText, pickDone, pickCancel);

  const body = h("div", "mci-body");

  // COA pane
  const coaPane = h("div", "mci-pane");
  coaPane.dataset.mciPane = "coa";
  const radial = h("div", "mci-radial");
  radial.setAttribute("role", "group");
  radial.setAttribute("aria-label", "Быстрое меню элементов COA / FSCM");
  const hub = h("div", "mci-hub");
  hub.append(h("strong", null, "COA"), h("small", null, "FSCM"));
  radial.appendChild(hub);
  COA_TOOL_KINDS.forEach((tool, i) => {
    const b = button("mci-radial-btn mci-kind-" + tool.id.toLowerCase(), null, {
      "data-mci-tool": tool.id, title: tool.hintRu, "aria-label": tool.hintRu,
    });
    b.append(h("strong", null, tool.id), h("small", null, tool.group === "graphic" ? tool.labelRu : "FSCM"));
    const ang = (-90 + (360 / COA_TOOL_KINDS.length) * i) * Math.PI / 180;
    b.style.left = (50 + 37 * Math.cos(ang)).toFixed(2) + "%";
    b.style.top = (50 + 37 * Math.sin(ang)).toFixed(2) + "%";
    radial.appendChild(b);
  });
  const coaForm = h("div", "mci-form");
  const nfaRadiusLabel = h("label", "mci-field mci-nfa-radius");
  nfaRadiusLabel.appendChild(h("span", null, "Радиус NFA, м"));
  const nfaRadius = h("input", "mci-input");
  nfaRadius.type = "number";
  nfaRadius.min = "10";
  nfaRadius.step = "10";
  nfaRadius.value = String(DEFAULT_NFA_RADIUS_M);
  nfaRadius.setAttribute("inputmode", "numeric");
  nfaRadius.dataset.mci = "nfaRadius";
  nfaRadiusLabel.appendChild(nfaRadius);
  coaForm.appendChild(nfaRadiusLabel);
  const coaMsg = h("div", "mci-msg");
  coaMsg.setAttribute("role", "status");
  const coaListTitle = h("div", "mci-section-title", "Элементы замысла и меры координации огня");
  const coaList = h("ul", "mci-list");
  coaList.dataset.mci = "coaList";
  coaPane.append(radial, coaForm, coaMsg, coaListTitle, coaList);

  // ISTAR pane
  const istarPane = h("div", "mci-pane");
  istarPane.dataset.mciPane = "istar";
  const zForm = h("div", "mci-form mci-zone-form");
  const kindRow = h("div", "mci-seg");
  kindRow.setAttribute("role", "radiogroup");
  kindRow.setAttribute("aria-label", "Тип зоны");
  ISTAR_ZONE_KINDS.forEach((k) => {
    const b = button("mci-seg-btn mci-zone-" + k.id.toLowerCase(), k.labelRu, { "data-mci-zone-kind": k.id, role: "radio" });
    kindRow.appendChild(b);
  });
  const mgrsField = h("label", "mci-field mci-field-grow");
  mgrsField.appendChild(h("span", null, "Центр (MGRS)"));
  const mgrsInput = h("input", "mci-input");
  mgrsInput.type = "text";
  mgrsInput.placeholder = "36U UB 12345 67890";
  mgrsInput.autocomplete = "off";
  mgrsInput.spellcheck = false;
  mgrsInput.dataset.mci = "zoneMgrs";
  mgrsField.appendChild(mgrsInput);
  const pickCenterBtn = button("mci-btn", "С карты", { "data-mci": "pickZoneCenter", title: "Указать центр зоны на карте" });
  const radiusField = h("label", "mci-field");
  radiusField.appendChild(h("span", null, "Радиус, м"));
  const radiusInput = h("input", "mci-input");
  radiusInput.type = "number";
  radiusInput.min = "10";
  radiusInput.step = "10";
  radiusInput.value = String(DEFAULT_ZONE_RADIUS_M);
  radiusInput.setAttribute("inputmode", "numeric");
  radiusInput.dataset.mci = "zoneRadius";
  radiusField.appendChild(radiusInput);
  const obsField = h("label", "mci-field mci-field-grow");
  obsField.appendChild(h("span", null, "Наблюдатель / БпЛА"));
  const obsSelect = h("select", "mci-input mci-select");
  obsSelect.dataset.mci = "zoneObserver";
  obsField.appendChild(obsSelect);
  const addZoneBtn = button("mci-btn mci-primary", "Создать зону", { "data-mci": "addZone" });
  const row1 = h("div", "mci-row");
  row1.append(mgrsField, pickCenterBtn);
  const row2 = h("div", "mci-row");
  row2.append(radiusField, obsField);
  zForm.append(kindRow, row1, row2, addZoneBtn);
  const istarMsg = h("div", "mci-msg");
  istarMsg.setAttribute("role", "status");
  const zoneListTitle = h("div", "mci-section-title", "Активные зоны ISTAR");
  const zoneList = h("ul", "mci-list");
  zoneList.dataset.mci = "zoneList";
  istarPane.append(zForm, istarMsg, zoneListTitle, zoneList);

  body.append(coaPane, istarPane);
  panel.append(head, pickBar, body);
  host.appendChild(panel);

  // ---- helpers ----
  function setMsg(el, text, tone) {
    el.textContent = text || "";
    el.dataset.tone = tone || "";
  }

  function emitCoa(action, payload) {
    if (typeof onCoaChange === "function") onCoaChange(coa(), { action, ...payload });
  }
  function emitIstar(action, payload) {
    if (typeof onIstarChange === "function") onIstarChange(istar(), { action, ...payload });
  }

  function renderTabs() {
    tabCoa.classList.toggle("is-active", tab === "coa");
    tabIstar.classList.toggle("is-active", tab === "istar");
    tabCoa.setAttribute("aria-selected", String(tab === "coa"));
    tabIstar.setAttribute("aria-selected", String(tab === "istar"));
    coaPane.hidden = tab !== "coa";
    istarPane.hidden = tab !== "istar";
  }

  function renderCoaList() {
    coaList.innerHTML = "";
    const items = listCoaItems(coa());
    if (!items.length) {
      coaList.appendChild(h("li", "mci-empty", "Элементов пока нет. Выберите тип в меню и укажите точки на карте."));
      return;
    }
    for (const it of items) {
      const li = h("li", "mci-item");
      li.dataset.mciId = it.id;
      const badge = h("span", "mci-badge", it.toolId || it.kind);
      const txt = h("span", "mci-item-txt");
      txt.append(h("strong", null, it.labelRu), h("small", null, describeCoaGeometry(it)));
      const focus = button("mci-icon-btn", "◎", { "data-mci-focus-coa": it.id, "aria-label": "Показать на карте", title: "Показать на карте" });
      const del = button("mci-icon-btn mci-danger", "✕", { "data-mci-del-coa": it.id, "aria-label": "Удалить", title: "Удалить" });
      li.append(badge, txt, focus, del);
      coaList.appendChild(li);
    }
  }

  function renderObservers() {
    const prev = obsSelect.value;
    obsSelect.innerHTML = "";
    const none = h("option", null, "— без привязки —");
    none.value = "";
    obsSelect.appendChild(none);
    appendObserverOptions(obsSelect, listObserverCandidates(istar()));
    if (prev && Array.from(obsSelect.options).some((o) => o.value === prev)) obsSelect.value = prev;
  }

  function renderZoneKinds() {
    kindRow.querySelectorAll("[data-mci-zone-kind]").forEach((b) => {
      const on = b.dataset.mciZoneKind === zoneKind;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-checked", String(on));
    });
  }

  function observerName(id) {
    if (!id) return "без наблюдателя";
    const c = listObserverCandidates(istar()).find((x) => x.id === String(id));
    return c ? c.kindRu + ": " + c.name : String(id);
  }

  function renderZoneList() {
    zoneList.innerHTML = "";
    const zones = istar().zones.filter(Boolean);
    if (!zones.length) {
      zoneList.appendChild(h("li", "mci-empty", "Зон пока нет. Задайте центр (MGRS или с карты), радиус и создайте зону."));
      return;
    }
    const candidates = listObserverCandidates(istar());
    for (const z of zones) {
      const li = h("li", "mci-item mci-zone-item");
      li.dataset.mciId = z.id;
      const kind = String(z.kind || "NAI").toUpperCase();
      const badge = h("span", "mci-badge mci-zone-" + kind.toLowerCase(), kind);
      const txt = h("span", "mci-item-txt");
      const center = toMgrsString(z.centerMgrs ?? z.center) || "—";
      const obs = z.observerId || (Array.isArray(z.watchers) && z.watchers[0]) || null;
      txt.append(h("strong", null, z.name || z.id), h("small", null, center + " · R " + (z.radiusM ?? "—") + " м · " + observerName(obs)));
      const sel = h("select", "mci-input mci-select mci-zone-observer");
      sel.dataset.mciBindZone = z.id;
      sel.setAttribute("aria-label", "Наблюдатель зоны " + (z.name || z.id));
      const none = h("option", null, "— без привязки —");
      none.value = "";
      sel.appendChild(none);
      appendObserverOptions(sel, candidates);
      sel.value = obs ? String(obs) : "";
      const fly = button("mci-icon-btn", "◎", { "data-mci-fly-zone": z.id, "aria-label": "Перелететь к зоне", title: "Перелететь к зоне" });
      const del = button("mci-icon-btn mci-danger", "✕", { "data-mci-del-zone": z.id, "aria-label": "Удалить зону", title: "Удалить зону" });
      li.append(badge, txt, sel, fly, del);
      zoneList.appendChild(li);
    }
  }

  function renderPick() {
    panel.classList.toggle("mci-picking", !!pending);
    pickBar.hidden = !pending;
    if (!pending) {
      radial.querySelectorAll("[data-mci-tool]").forEach((b) => b.classList.remove("is-active"));
      return;
    }
    const got = pending.points.length;
    if (pending.source === "istar") {
      pickText.textContent = "Коснитесь центра зоны " + zoneKind + " на карте";
      pickDone.hidden = true;
    } else {
      const tool = TOOL_BY_ID.get(pending.toolId);
      pickText.textContent = tool.hintRu + ": точка " + Math.min(got + 1, tool.points) + " из " + tool.points + " — коснитесь карты";
      pickDone.hidden = !(tool.geometry === "line" && got >= 2);
    }
    radial.querySelectorAll("[data-mci-tool]").forEach((b) => {
      b.classList.toggle("is-active", pending.source === "coa" && pending.toolId === b.dataset.mciTool);
    });
  }

  function refresh() {
    if (destroyed) return;
    renderTabs();
    renderCoaList();
    renderObservers();
    renderZoneKinds();
    renderZoneList();
    renderPick();
  }

  // ---- map picking ----
  function requestPick() {
    if (typeof onRequestMapPick !== "function" || !pending) return;
    const p = pending;
    onRequestMapPick({
      source: p.source,
      kind: p.source === "istar" ? zoneKind : p.toolId,
      needed: p.needed,
      collected: p.points.slice(),
      deliver: (pt) => deliverMapPick(pt),
      cancel: () => cancelPick(),
    });
  }

  function startCoaPick(toolId) {
    const tool = TOOL_BY_ID.get(toolId);
    if (!tool) return;
    pending = { source: "coa", toolId, points: [], needed: tool.points };
    setMsg(coaMsg, "");
    renderPick();
    requestPick();
  }

  function startZonePick() {
    pending = { source: "istar", points: [], needed: 1 };
    setMsg(istarMsg, "");
    renderPick();
    requestPick();
  }

  function finishCoa() {
    const tool = TOOL_BY_ID.get(pending.toolId);
    const res = createCoaItem(coa(), pending.toolId, pending.points, { radiusM: Number(nfaRadius.value) });
    pending = null;
    if (res.ok) {
      setMsg(coaMsg, "Добавлено: " + tool.hintRu + ".", "ok");
      emitCoa("create", { item: res.item, toolId: tool.id });
    } else {
      setMsg(coaMsg, res.reason, "warn");
    }
    refresh();
    return res;
  }

  function deliverMapPick(point) {
    if (!pending) return { ok: false, reason: "Нет активного выбора точки." };
    const m = toMgrsString(point);
    if (!m) return { ok: false, reason: "Некорректная точка карты." };
    pending.points.push(m);
    if (pending.source === "istar") {
      mgrsInput.value = m;
      pending = null;
      setMsg(istarMsg, "Центр зоны: " + m, "ok");
      refresh();
      return { ok: true, mgrs: m, done: true };
    }
    if (pending.points.length >= pending.needed) {
      const res = finishCoa();
      return { ...res, done: true };
    }
    renderPick();
    return { ok: true, mgrs: m, done: false, remaining: pending.needed - pending.points.length };
  }

  function finishPick() {
    if (pending && pending.source === "coa" && pending.points.length >= 2) return finishCoa();
    return { ok: false };
  }

  function cancelPick() {
    pending = null;
    refresh();
  }

  // ---- actions ----
  function addZoneFromForm() {
    const res = createIstarZoneRecord(istar(), {
      kind: zoneKind,
      centerMgrs: mgrsInput.value,
      radiusM: Number(radiusInput.value),
      observerId: obsSelect.value || null,
      side: istar().side || "zsu",
    });
    if (!res.ok) { setMsg(istarMsg, res.reason, "warn"); return res; }
    setMsg(istarMsg, "Зона " + res.zone.name + " создана: " + res.zone.centerMgrs + ", R " + res.zone.radiusM + " м.", "ok");
    mgrsInput.value = "";
    emitIstar("create", { zone: res.zone });
    refresh();
    return res;
  }

  function flyToZone(id) {
    const z = istar().zones.find((q) => q && String(q.id) === String(id));
    if (!z) return { ok: false };
    const target = { id: z.id, kind: z.kind, mgrs: toMgrsString(z.centerMgrs ?? z.center), zone: clone(z) };
    if (typeof onFlyTo === "function") onFlyTo(target);
    emitIstar("fly", { zone: clone(z), target });
    return { ok: true, target };
  }

  function focusCoa(id) {
    const it = listCoaItems(coa()).find((x) => String(x.id) === String(id));
    if (!it) return { ok: false };
    const g = it.raw;
    const p = Array.isArray(g.points) && g.points.length ? g.points[0] : (g.center ?? g.position);
    const target = { id: it.id, kind: it.kind, mgrs: toMgrsString(p), item: clone(g) };
    if (typeof onFlyTo === "function") onFlyTo(target);
    emitCoa("focus", { item: clone(g), target });
    return { ok: true, target };
  }

  function removeCoa(id) {
    const res = deleteCoaItem(coa(), id);
    if (res.ok) emitCoa("delete", { item: res.removed });
    refresh();
    return res;
  }

  function removeZone(id) {
    const res = deleteIstarZoneRecord(istar(), id);
    if (res.ok) emitIstar("delete", { zone: res.removed });
    refresh();
    return res;
  }

  function open(which) {
    if (destroyed) return;
    if (which === "coa" || which === "istar") tab = which;
    const wasOpen = opened;
    opened = true;
    panel.hidden = false;
    refresh();
    if (!wasOpen && typeof onOverlayToggle === "function") onOverlayToggle(true);
  }

  function close() {
    if (!opened) return;
    opened = false;
    pending = null;
    panel.hidden = true;
    panel.classList.remove("mci-picking");
    pickBar.hidden = true;
    if (typeof onOverlayToggle === "function") onOverlayToggle(false);
  }

  function toggle(which) {
    if (opened && (!which || which === tab)) close();
    else open(which);
  }

  // ---- events ----
  function onClick(ev) {
    const t = ev.target && ev.target.closest ? ev.target.closest("button") : null;
    if (!t || !panel.contains(t)) return;
    if (t === closeBtn) { close(); return; }
    if (t.dataset.mciTab) { tab = t.dataset.mciTab; pending = null; refresh(); return; }
    if (t.dataset.mciTool) { startCoaPick(t.dataset.mciTool); return; }
    if (t.dataset.mciZoneKind) { zoneKind = t.dataset.mciZoneKind; renderZoneKinds(); renderPick(); return; }
    if (t.dataset.mciDelCoa) { removeCoa(t.dataset.mciDelCoa); return; }
    if (t.dataset.mciFocusCoa) { focusCoa(t.dataset.mciFocusCoa); return; }
    if (t.dataset.mciFlyZone) { flyToZone(t.dataset.mciFlyZone); return; }
    if (t.dataset.mciDelZone) { removeZone(t.dataset.mciDelZone); return; }
    const act = t.dataset.mci;
    if (act === "pickZoneCenter") startZonePick();
    else if (act === "addZone") addZoneFromForm();
    else if (act === "pickDone") finishPick();
    else if (act === "pickCancel") cancelPick();
  }
  function onChange(ev) {
    const t = ev.target;
    if (t && t.dataset && t.dataset.mciBindZone !== undefined) {
      const res = bindIstarObserver(istar(), t.dataset.mciBindZone, t.value || null);
      if (res.ok) emitIstar("bind", { zone: res.zone });
      refresh();
    }
  }
  panel.addEventListener("click", onClick);
  panel.addEventListener("change", onChange);
  // Панели COA / ISTAR переносятся внутрь окна «Штаб», поэтому change из них
  // не всплывает до .mci-panel. Ловим такие события на документе и передаём обработчику.
  const onChangeOutsidePanel = (ev) => {
    const t = ev.target;
    if (!t || panel.contains(t)) return;
    if (typeof t.closest !== "function" || !t.closest(".hq-page")) return;
    if (t.closest(".mci-pane") == null) return;
    onChange(ev);
  };
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") document.addEventListener("change", onChangeOutsidePanel);

  refresh();

  function destroy() {
    if (destroyed) return;
    close();
    panel.removeEventListener("click", onClick);
    panel.removeEventListener("change", onChange);
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") document.removeEventListener("change", onChangeOutsidePanel);
    panel.remove();
    destroyed = true;
  }

  return {
    open,
    close,
    toggle,
    isOpen: () => opened,
    getTab: () => tab,
    refresh,
    destroy,
    deliverMapPick,
    finishPick,
    cancelPick,
    isPicking: () => !!pending,
    getPendingPick: () => (pending ? { source: pending.source, toolId: pending.toolId || null, points: pending.points.slice(), needed: pending.needed } : null),
    startCoaPick,
    startZonePick,
    addZoneFromForm,
    removeCoa,
    removeZone,
    flyToZone,
    focusCoa,
    element: panel,
    fields: { mgrsInput, radiusInput, obsSelect, nfaRadius },
  };
}

export default mountCoaIstarUI;
