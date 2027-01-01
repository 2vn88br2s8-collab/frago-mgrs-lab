// ui/order_chain_ui.js — цепочка приказов («следующий приказ») на карте: спецификации звеньев,
// постановка в очередь, список будущих маршрутов для слоя карты, подсказка манёвра,
// кнопки «+» / «−» у выбранного отряда и модель списка для вкладки «Приказы».

import { buildEngineeringOrderPayload } from "../src/engineering.js";
import {
  enqueueChainedOrder,
  planChainedRoute,
  getUnitChainPlan,
} from "../src/turn_engine.js";

export const ORDER_CHAIN_UI_VERSION = "1.0.0";

// Соответствие пунктов радиального меню тактическим действиям и режимам манёвра
// (повторяет таблицы основного приложения, без импорта модуля с побочными эффектами).
export const CHAIN_RADIAL_TO_TACTICAL_ACTION = Object.freeze({
  maneuver_assault: "assault",
  maneuver_withdraw: "withdraw",
  maneuver_contact: "advance_to_contact",
  fire_target: "attack_by_fire",
  fire_prep: "support_by_fire",
  fire_jfs: "suppress",
  def_stealth: "ambush",
  def_combat: "defend",
  def_dig: "defend",
  def_mines: "block",
});

export const CHAIN_RADIAL_TO_MANEUVER_MODE = Object.freeze({
  maneuver_fast: "fast",
  maneuver_stealth: "stealth",
  maneuver_contact: "contact",
  maneuver_assault: "assault",
  maneuver_withdraw: "withdraw",
});

const MODE_SHORT_RU = Object.freeze({
  fast: "Быстро",
  stealth: "Скрытно",
  contact: "Контакт",
  assault: "Штурм",
  withdraw: "Отход",
});

const TACTICAL_LABELS_RU = Object.freeze({
  attack_by_fire: "Атака огнём",
  ambush: "Засада",
  support_by_fire: "Поддержка огнём",
  defend: "Оборона",
  assault: "Штурм",
  block: "Блокирование",
  suppress: "Подавление",
  recon: "Разведка",
  withdraw: "Отход",
  advance_to_contact: "Движение к контакту",
});

const MOVE_LABELS_RU = Object.freeze({
  maneuver_fast: "Манёвр (Быстро)",
  maneuver_stealth: "Манёвр (Скрытно)",
  maneuver_contact: "Манёвр (Контакт)",
  maneuver_assault: "Манёвр (Штурм)",
  maneuver_withdraw: "Отход с прикрытием",
});

// Мгновенные действия: поля, которые движок действительно исполняет при выдаче звена.
const INSTANT_SPECS = Object.freeze({
  fire_prep: Object.freeze({ type: "support_by_fire", tacticalAction: "support_by_fire", labelRu: "Готовность к огню" }),
  def_stealth: Object.freeze({ type: "ambush", tacticalAction: "ambush", labelRu: "Скрытная позиция (засада)" }),
  def_combat: Object.freeze({ type: "defend", tacticalAction: "defend", labelRu: "Оборона" }),
  def_dig: Object.freeze({ type: "dig_in", tacticalAction: "defend", digIn: true, labelRu: "Окапывание" }),
});

const UNSUPPORTED_LABELS_RU = Object.freeze({
  def_breach: "Проход в заграждении",
  unit_front: "Направление фронта",
  unit_split: "Деление отряда",
  unit_info: "Сведения об отряде",
  unit_cancel: "Сброс приказа",
});

function clonePlain(v) {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(clonePlain);
  const out = {};
  for (const k of Object.keys(v)) out[k] = clonePlain(v[k]);
  return out;
}

function findUnit(state, unitId) {
  const units = Array.isArray(state?.units) ? state.units : [];
  return units.find((u) => u && u.id === unitId) || null;
}

function pointOf(p) {
  if (!p || typeof p !== "object") return null;
  const src = p.position && typeof p.position === "object" ? p.position : p;
  const lat = Number(src.lat);
  const lon = Number(src.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    return typeof src.mgrs === "string" ? { mgrs: src.mgrs } : null;
  }
  const out = { lat, lon };
  if (typeof src.mgrs === "string") out.mgrs = src.mgrs;
  return out;
}

function routeEndPoint(route) {
  if (!route || typeof route !== "object") return null;
  for (const key of ["waypoints", "points"]) {
    const arr = route[key];
    if (Array.isArray(arr) && arr.length) {
      const p = pointOf(arr[arr.length - 1]);
      if (p) return p;
    }
  }
  return null;
}

function isChainEntry(o) {
  return Boolean(o && (o.chain === true || o.trigger?.chain === true));
}

function queuedChainEntries(state, unitId) {
  const orders = Array.isArray(state?.orderQueue?.orders) ? state.orderQueue.orders : [];
  return orders
    .filter((o) => o && o.unitId === unitId && o.status === "queued" && isChainEntry(o))
    .sort((a, b) => a.seq - b.seq);
}

// ------------------------------------------------------------------ 1. Спецификация звена

/**
 * chainSpecForRadialAction(actionId) → { kind, payload, labelRu, maneuverMode? }
 * kind: "move" | "fire_target" | "instant" | "unsupported".
 */
export function chainSpecForRadialAction(actionId) {
  const id = typeof actionId === "string" ? actionId : "";
  const mode = CHAIN_RADIAL_TO_MANEUVER_MODE[id];
  if (mode) {
    const tactical = CHAIN_RADIAL_TO_TACTICAL_ACTION[id] ?? null;
    return {
      kind: "move",
      payload: { type: "move", maneuverMode: mode, tacticalAction: tactical },
      labelRu: MOVE_LABELS_RU[id] || ("Манёвр (" + (MODE_SHORT_RU[mode] || mode) + ")"),
      maneuverMode: mode,
    };
  }
  if (id === "fire_jfs") {
    return {
      kind: "fire_support",
      payload: { type: "fire_support", ammoType: "he", fireMode: "unplanned", task: "suppress", delayTurns: 0 },
      labelRu: "ОВгП",
    };
  }
  if (id === "fire_smoke") {
    return {
      kind: "smoke",
      payload: { type: "smoke", ammoType: "smoke", fireMode: "unplanned", task: "suppress", delayTurns: 0 },
      labelRu: "Дымовая завеса",
    };
  }
  if (id === "fire_target") {
    return {
      kind: "fire_target",
      payload: { type: "fire", tacticalAction: "attack_by_fire", fireTargetId: null },
      labelRu: "Огонь по цели",
    };
  }
  if (id === "def_mines") {
    const { labelRu, ...payload } = buildEngineeringOrderPayload({ kind: "mines", layout: "front", mineType: "ap", distanceM: 30 });
    return { kind: "engineering", payload, labelRu };
  }
  const inst = INSTANT_SPECS[id];
  if (inst) {
    const { labelRu, ...payload } = inst;
    return { kind: "instant", payload: { ...payload }, labelRu };
  }
  return {
    kind: "unsupported",
    payload: null,
    labelRu: UNSUPPORTED_LABELS_RU[id] || "Действие недоступно для цепочки",
    reason: "Это действие нельзя поставить в цепочку приказов.",
  };
}

// ------------------------------------------------------------------ 2. Постановка звеньев

function fail(reason) {
  return { ok: false, entry: null, reason };
}

/**
 * enqueueChainMove(state, unitId, actionId, target) → { ok, entry, reason }
 * target — точка или массив точек маршрута.
 */
export function enqueueChainMove(state, unitId, actionId, target, opts = {}) {
  const spec = chainSpecForRadialAction(actionId);
  if (spec.kind !== "move") return fail("Действие «" + (actionId ?? "") + "» не является манёвром с точкой на карте.");
  if (!findUnit(state, unitId)) return fail("Подразделение «" + unitId + "» не найдено.");
  const plan = planChainedRoute(state, unitId, target, spec.maneuverMode);
  if (!plan || !plan.found || !plan.route) return fail(plan?.reason || "Маршрут не найден.");
  const wps = Array.isArray(plan.route.waypoints) ? plan.route.waypoints : [];
  if (!wps.length) return fail("Целевая точка маршрута не задана.");
  const payload = { ...spec.payload, waypoints: wps.map((p) => ({ lat: p.lat, lon: p.lon, mgrs: p.mgrs })) };
  const labelRu = typeof opts?.labelRu === "string" && opts.labelRu ? opts.labelRu : spec.labelRu;
  const res = enqueueChainedOrder(state, unitId, payload, { labelRu });
  if (!res || !res.ok) return fail(res?.reason || "Звено не поставлено в цепочку.");
  invalidateQueuedRoutesCache(unitId);
  return { ok: true, entry: res.entry, reason: null };
}

/**
 * enqueueChainAction(state, unitId, actionId, extra) → { ok, entry, reason }
 * extra для fire_target: { fireTargetId } (или строка с id цели).
 */
export function enqueueChainAction(state, unitId, actionId, extra = {}) {
  const spec = chainSpecForRadialAction(actionId);
  if (spec.kind === "move") return fail("Для манёвра нужна точка на карте: используйте постановку маршрута.");
  if (spec.kind === "unsupported") return fail(spec.reason);
  const ex = typeof extra === "string" ? { fireTargetId: extra } : (extra && typeof extra === "object" ? extra : {});
  const payload = { ...spec.payload };
  if (spec.kind === "engineering") {
    const engineeringPayload = buildEngineeringOrderPayload(
      ex.engineering && typeof ex.engineering === "object" ? ex.engineering : spec.payload.engineering,
    );
    const res = enqueueChainedOrder(state, unitId, engineeringPayload, { labelRu: engineeringPayload.labelRu });
    if (!res || !res.ok) return fail(res?.reasonRu || res?.reason || "Звено не поставлено в цепочку.");
    invalidateQueuedRoutesCache();
    return { ok: true, entry: res.entry, reason: null };
  }
  if (spec.kind === "fire_support" || spec.kind === "smoke") {
    const tgt = pointOf(ex.target);
    if (!tgt) return fail("Не выбрана точка цели на карте.");
    payload.target = tgt;
    if (ex.batteryId) payload.batteryId = ex.batteryId;
    if (ex.ammoType) payload.ammoType = ex.ammoType;
    if (ex.fireMode) payload.fireMode = ex.fireMode;
    if (ex.task) payload.task = ex.task;
    if (Number.isFinite(Number(ex.delayTurns))) payload.delayTurns = Math.max(0, Math.round(Number(ex.delayTurns)));
    if (ex.clearance && typeof ex.clearance === "object") payload.clearance = { ...ex.clearance };
    if (ex.dangerCloseApproved === true) payload.clearance = { ...(payload.clearance || {}), dangerCloseApproved: true };
  }
  if (spec.kind === "fire_target") {
    const tid = ex.fireTargetId ?? ex.targetId ?? null;
    if (typeof tid !== "string" || !tid) return fail("Не выбрана цель огня.");
    const target = findUnit(state, tid);
    if (!target) return fail("Цель «" + tid + "» не найдена.");
    payload.fireTargetId = tid;
  }
  if (typeof ex.holdFire === "boolean") payload.holdFire = ex.holdFire;
  if (typeof ex.fireIntensity === "string" && ex.fireIntensity) payload.fireIntensity = ex.fireIntensity;
  const labelRu = typeof ex.labelRu === "string" && ex.labelRu ? ex.labelRu : spec.labelRu;
  const res = enqueueChainedOrder(state, unitId, payload, { labelRu });
  if (!res || !res.ok) return fail(res?.reason || "Звено не поставлено в цепочку.");
  invalidateQueuedRoutesCache(unitId);
  return { ok: true, entry: res.entry, reason: null };
}

// ------------------------------------------------------------------ 3. Будущие маршруты для слоя карты

const queuedRoutesCache = new Map();

export function invalidateQueuedRoutesCache(unitId) {
  if (unitId === undefined) queuedRoutesCache.clear();
  else queuedRoutesCache.delete(unitId);
}

function pointKey(p) {
  if (!p) return "-";
  if (Number.isFinite(p.lat) && Number.isFinite(p.lon)) return p.lat.toFixed(7) + "," + p.lon.toFixed(7);
  return String(p.mgrs ?? "-");
}

function queuedRoutesKey(state, unit, unitId) {
  const ids = queuedChainEntries(state, unitId).map((o) => o.id + ":" + o.seq).join(",");
  const end = unit.route ? routeEndPoint(unit.route) : pointOf(unit.position);
  const issued = unit.order && typeof unit.order === "object" ? String(unit.order.issuedTurn) : "-";
  return [ids, unit.route ? "r" : "n", pointKey(end), String(state?.turn), issued, String(unit.side ?? "")].join("|");
}

/**
 * buildQueuedRoutesForLayer(state, unitId) → [{ points, maneuverRoute, maneuverMode, labelRu, etaMinutes, side, waitTurns }]
 * Немаршрутные звенья перед маршрутом дают waitTurns. Если у отряда нет текущего маршрута и текущий
 * приказ выдан в этот ход, первое звено получает waitTurns 1.
 */
export function buildQueuedRoutesForLayer(state, unitId) {
  const unit = findUnit(state, unitId);
  if (!unit) return [];
  const key = queuedRoutesKey(state, unit, unitId);
  const cached = queuedRoutesCache.get(unitId);
  if (cached && cached.key === key) return clonePlain(cached.value);

  const plan = getUnitChainPlan(state, unitId);
  const out = [];
  let wait = 0;
  const issuedNow = Boolean(
    !unit.route && unit.order && typeof unit.order === "object" &&
    Number.isFinite(Number(unit.order.issuedTurn)) && Number(unit.order.issuedTurn) >= Number(state?.turn ?? 0),
  );
  if (issuedNow) wait = 1;
  for (const link of plan) {
    const route = link?.route;
    const pts = route && Array.isArray(route.points) ? route.points.map(pointOf).filter(Boolean) : [];
    if (pts.length >= 2) {
      const payload = link.entry?.order ?? link.entry?.payload ?? {};
      const eta = Number(route.etaMin);
      out.push({
        points: pts,
        maneuverRoute: route.maneuverRoute ? clonePlain(route.maneuverRoute) : null,
        maneuverMode: route.maneuverMode || payload.maneuverMode || null,
        labelRu: typeof link.entry?.labelRu === "string" ? link.entry.labelRu : null,
        etaMinutes: Number.isFinite(eta) ? eta : undefined,
        side: unit.side ?? link.entry?.side ?? null,
        waitTurns: wait,
      });
      wait = 0;
    } else {
      wait += 1;
    }
  }
  queuedRoutesCache.set(unitId, { key, value: out });
  return clonePlain(out);
}

// ------------------------------------------------------------------ 4. Подсказка манёвра

/**
 * formatManeuverPrompt(item, modeShortRu, { queued }) → строка подсказки без повтора режима.
 */
export function formatManeuverPrompt(item, modeShortRu, opts = {}) {
  const raw = typeof item === "string" ? item : (item && typeof item.prompt === "string" ? item.prompt : "");
  let base = raw.replace(/\s*—\s*коснитесь карты\s*$/u, "").trim();
  const mode = typeof modeShortRu === "string" ? modeShortRu.trim() : "";
  if (!base) base = "Манёвр";
  if (mode) {
    if (/\([^)]*\)/.test(base)) {
      base = base.replace(/\([^)]*\)/, "(" + mode + ")");
    } else if (!base.toLocaleLowerCase("ru").includes(mode.toLocaleLowerCase("ru"))) {
      base = base + " (" + mode + ")";
    }
  }
  const text = base + " — коснитесь карты";
  return opts && opts.queued ? "Следующий приказ: " + text : text;
}

// ------------------------------------------------------------------ 5. Текущий приказ

/** hasCurrentOrder(unit) → boolean */
export function hasCurrentOrder(unit) {
  if (!unit || typeof unit !== "object") return false;
  return Boolean(unit.route || unit.tacticalAction || unit.fireTargetId || unit.order);
}

// ------------------------------------------------------------------ 6. Кнопки «+» / «−»

export const CHAIN_BUTTON_VISUAL_PX = 31;
export const CHAIN_BUTTON_HIT_PX = 44;
const CHAIN_BUTTON_GAP_PX = 2;
const CHAIN_EDGE_GAP_PX = 6;

function normBox(b) {
  if (!b || typeof b !== "object") return null;
  let left; let top; let right; let bottom;
  if (Number.isFinite(b.left) && Number.isFinite(b.top) && (Number.isFinite(b.right) || Number.isFinite(b.width))) {
    left = b.left; top = b.top;
    right = Number.isFinite(b.right) ? b.right : b.left + b.width;
    bottom = Number.isFinite(b.bottom) ? b.bottom : b.top + Number(b.height || 0);
  } else if (Number.isFinite(b.x) && Number.isFinite(b.y) && Number.isFinite(b.width) && Number.isFinite(b.height)) {
    left = b.x; top = b.y; right = b.x + b.width; bottom = b.y + b.height;
  } else {
    return null;
  }
  return { left, top, right, bottom };
}

function unionBox(a, b) {
  if (!a) return b;
  if (!b) return a;
  return {
    left: Math.min(a.left, b.left),
    top: Math.min(a.top, b.top),
    right: Math.max(a.right, b.right),
    bottom: Math.max(a.bottom, b.bottom),
  };
}

function overlaps(a, b) {
  if (!a || !b) return false;
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function overlapArea(a, b) {
  if (!overlaps(a, b)) return 0;
  return (Math.min(a.right, b.right) - Math.max(a.left, b.left)) * (Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
}

function normViewport(v) {
  const src = v && typeof v === "object" ? v : {};
  const left = Number.isFinite(src.left) ? src.left : 0;
  const top = Number.isFinite(src.top) ? src.top : 0;
  const width = Number.isFinite(src.width) ? src.width : 390;
  const height = Number.isFinite(src.height) ? src.height : 844;
  return { left, top, right: left + width, bottom: top + height };
}

function inside(box, vp) {
  return box.left >= vp.left - 1e-6 && box.top >= vp.top - 1e-6 && box.right <= vp.right + 1e-6 && box.bottom <= vp.bottom + 1e-6;
}

/**
 * placeChainControls({ x, y, unitBox?, labelBox?, viewport, canRemove?, buttonSize?, gap? })
 * → { placement, group, add, remove, fits }
 * Координаты — в той же системе, что x, y (система координат host).
 * add/remove: { left, top, width, height } — зона нажатия; remove: null, если canRemove === false.
 */
export function placeChainControls(input = {}) {
  const hit = Number.isFinite(input.buttonSize) && input.buttonSize >= CHAIN_BUTTON_HIT_PX ? input.buttonSize : CHAIN_BUTTON_HIT_PX;
  const gap = Number.isFinite(input.gap) ? input.gap : CHAIN_BUTTON_GAP_PX;
  const two = input.canRemove !== false;
  const vp = normViewport(input.viewport);
  const x = Number.isFinite(input.x) ? input.x : (vp.left + vp.right) / 2;
  const y = Number.isFinite(input.y) ? input.y : (vp.top + vp.bottom) / 2;
  const unitBox = normBox(input.unitBox) || { left: x - 18, top: y - 18, right: x + 18, bottom: y + 18 };
  const labelBox = normBox(input.labelBox);
  const avoid = unionBox(unitBox, labelBox);

  const colW = hit;
  const colH = two ? hit * 2 + gap : hit;
  const rowW = two ? hit * 2 + gap : hit;
  const rowH = hit;
  const cx = (avoid.left + avoid.right) / 2;
  const cy = (avoid.top + avoid.bottom) / 2;
  const g = CHAIN_EDGE_GAP_PX;

  const candidates = [
    { name: "right", left: avoid.right + g, top: cy - colH / 2, w: colW, h: colH, vertical: true },
    { name: "left", left: avoid.left - g - colW, top: cy - colH / 2, w: colW, h: colH, vertical: true },
    { name: "below", left: cx - rowW / 2, top: avoid.bottom + g, w: rowW, h: rowH, vertical: false },
    { name: "above", left: cx - rowW / 2, top: avoid.top - g - rowH, w: rowW, h: rowH, vertical: false },
    { name: "left-below", left: avoid.left - g - colW, top: avoid.bottom + g, w: colW, h: colH, vertical: true },
    { name: "right-below", left: avoid.right + g, top: avoid.bottom + g, w: colW, h: colH, vertical: true },
    { name: "left-above", left: avoid.left - g - colW, top: avoid.top - g - colH, w: colW, h: colH, vertical: true },
    { name: "right-above", left: avoid.right + g, top: avoid.top - g - colH, w: colW, h: colH, vertical: true },
  ];

  const clampGroup = (c) => ({
    ...c,
    left: Math.min(Math.max(c.left, vp.left), Math.max(vp.left, vp.right - c.w)),
    top: Math.min(Math.max(c.top, vp.top), Math.max(vp.top, vp.bottom - c.h)),
  });

  const avoidBoxes = Array.isArray(input.avoidBoxes) ? input.avoidBoxes.map(normBox).filter(Boolean) : [];
  const extraOverlap = (box) => avoidBoxes.reduce((sum, ab) => sum + overlapArea(box, ab), 0);

  let chosen = null;
  for (const c of candidates) {
    const box = { left: c.left, top: c.top, right: c.left + c.w, bottom: c.top + c.h };
    if (inside(box, vp) && !overlaps(box, unitBox) && !overlaps(box, labelBox) && extraOverlap(box) === 0) {
      chosen = { ...c, fits: true };
      break;
    }
  }
  if (!chosen) {
    // Край экрана или соседние отряды: сдвигаем кандидатов внутрь и выбираем вариант с наименьшим перекрытием.
    let best = null;
    for (const c of candidates) {
      const cc = clampGroup(c);
      const box = { left: cc.left, top: cc.top, right: cc.left + cc.w, bottom: cc.top + cc.h };
      const selfPen = overlapArea(box, unitBox) + overlapArea(box, labelBox);
      const pen = selfPen * 10 + extraOverlap(box);
      if (!best || pen < best.pen) best = { ...cc, pen, selfPen };
      if (pen === 0) break;
    }
    chosen = { ...best, fits: best.selfPen === 0 };
  }

  const group = { left: chosen.left, top: chosen.top, width: chosen.w, height: chosen.h };
  const add = { left: chosen.left, top: chosen.top, width: hit, height: hit };
  let remove = null;
  if (two) {
    remove = chosen.vertical
      ? { left: chosen.left, top: chosen.top + hit + gap, width: hit, height: hit }
      : { left: chosen.left + hit + gap, top: chosen.top, width: hit, height: hit };
  }
  return { placement: chosen.name, vertical: chosen.vertical, group, add, remove, fits: chosen.fits };
}

const STOP_EVENTS = ["pointerdown", "pointerup", "touchstart", "touchend", "click", "mousedown", "mouseup"];

/**
 * createOrderChainControls({ doc, host, onAdd, onRemove }) → { el, update, hide, destroy, isVisible }
 */
export function createOrderChainControls({ doc, host, onAdd, onRemove } = {}) {
  const d = doc || (typeof document !== "undefined" ? document : null);
  if (!d) throw new Error("createOrderChainControls: нужен документ.");
  const parent = host || d.body;

  const root = d.createElement("div");
  root.className = "order-chain-controls";
  root.setAttribute("data-chain-controls", "");
  root.setAttribute("role", "group");
  root.setAttribute("aria-label", "Цепочка приказов");
  root.hidden = true;

  const mkBtn = (attr, text, label, mod) => {
    const b = d.createElement("button");
    b.type = "button";
    b.className = "order-chain-btn " + mod;
    b.setAttribute(attr, "");
    b.setAttribute("aria-label", label);
    b.setAttribute("title", label);
    const glyph = d.createElement("span");
    glyph.className = "order-chain-glyph";
    glyph.setAttribute("aria-hidden", "true");
    glyph.textContent = text;
    b.appendChild(glyph);
    root.appendChild(b);
    return b;
  };
  const addBtn = mkBtn("data-chain-add", "+", "Следующий приказ", "order-chain-add");
  const removeBtn = mkBtn("data-chain-remove", "−", "Отменить последний приказ", "order-chain-remove");

  const stop = (ev) => {
    if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
  };
  const swallow = (ev) => {
    stop(ev);
    if (ev && ev.type !== "touchstart" && ev.type !== "pointerdown" && typeof ev.preventDefault === "function" && ev.cancelable !== false) {
      // Не даём синтетическому click уйти дальше, но не блокируем touch-прокрутку карты.
      if (ev.type === "click") ev.preventDefault();
    }
  };
  for (const t of STOP_EVENTS) {
    root.addEventListener(t, swallow);
    addBtn.addEventListener(t, stop);
    removeBtn.addEventListener(t, stop);
  }
  const onAddClick = (ev) => { stop(ev); if (typeof onAdd === "function") onAdd(ev); };
  const onRemoveClick = (ev) => {
    stop(ev);
    if (removeBtn.disabled) return;
    if (typeof onRemove === "function") onRemove(ev);
  };
  addBtn.addEventListener("click", onAddClick);
  removeBtn.addEventListener("click", onRemoveClick);

  parent.appendChild(root);
  let visible = false;
  let destroyed = false;

  function setHidden(el, value) {
    const v = !!value;
    if (el.hidden !== v) el.hidden = v;
    if (v && !el.hasAttribute("hidden")) el.setAttribute("hidden", "");
    if (!v && el.hasAttribute("hidden")) el.removeAttribute("hidden");
  }

  function hide() {
    visible = false;
    setHidden(root, true);
  }

  function update(opts = {}) {
    if (destroyed) return null;
    if (opts.visible === false) { hide(); return null; }
    const vp = opts.viewport && typeof opts.viewport === "object" ? opts.viewport : {};
    const canRemove = opts.canRemove !== false;
    const placed = placeChainControls({
      x: Number.isFinite(opts.x) ? opts.x : opts.x,
      y: Number.isFinite(opts.y) ? opts.y : opts.y,
      unitBox: opts.unitBox,
      labelBox: opts.labelBox,
      viewport: vp,
      canRemove,
    });
    const left = Math.round(placed.group.left) + "px";
    const top = Math.round(placed.group.top) + "px";
    if (root.style.left !== left) root.style.left = left;
    if (root.style.top !== top) root.style.top = top;
    const cls = "order-chain-controls" + (placed.vertical ? " is-vertical" : " is-horizontal") + (canRemove ? "" : " is-add-only");
    if (root.className !== cls) root.className = cls;
    if (root.getAttribute("data-chain-placement") !== placed.placement) root.setAttribute("data-chain-placement", placed.placement);
    setHidden(removeBtn, !canRemove);
    setHidden(root, false);
    visible = true;
    return placed;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    for (const t of STOP_EVENTS) {
      root.removeEventListener(t, swallow);
      addBtn.removeEventListener(t, stop);
      removeBtn.removeEventListener(t, stop);
    }
    addBtn.removeEventListener("click", onAddClick);
    removeBtn.removeEventListener("click", onRemoveClick);
    if (typeof root.remove === "function") root.remove();
    else if (root.parentNode) root.parentNode.removeChild(root);
    visible = false;
  }

  hide();
  return { el: root, addButton: addBtn, removeButton: removeBtn, update, hide, destroy, isVisible: () => visible };
}

// ------------------------------------------------------------------ 7. Модель списка для вкладки «Приказы»

function payloadOf(entry) {
  return entry?.order ?? entry?.payload ?? {};
}

function engineeringLabelOf(entry, pl) {
  if (pl?.type !== "engineering") return null;
  if (pl.engineering && typeof pl.engineering === "object") return buildEngineeringOrderPayload(pl.engineering).labelRu;
  if (typeof pl.labelRu === "string" && pl.labelRu) return pl.labelRu;
  if (typeof entry?.labelRu === "string" && entry.labelRu) return entry.labelRu;
  return null;
}

function labelForCurrent(unit, state) {
  const activeId = unit?.activeEngineeringWork?.orderId;
  if (activeId) {
    const orders = Array.isArray(state?.orderQueue?.orders) ? state.orderQueue.orders : [];
    const active = orders.find((o) => o && o.id === activeId);
    const label = active ? engineeringLabelOf(active, payloadOf(active)) : null;
    if (label) return label;
  }
  if (unit.route) {
    const mode = unit.route.maneuverMode || unit.maneuverMode || "contact";
    return "Маршрут (" + (MODE_SHORT_RU[mode] || mode) + ")";
  }
  if (unit.fireTargetId) return "Огонь по цели";
  if (unit.tacticalAction) return TACTICAL_LABELS_RU[unit.tacticalAction] || String(unit.tacticalAction);
  if (unit.order?.halt) return "Остановка";
  return "Текущий приказ";
}

/**
 * buildChainListModel(state, unitId) → [{ stage, current, kind, id, labelRu, type, maneuverMode,
 *   tacticalAction, fireTargetId, endPoint, endMgrs, etaMinutes, etaTurns }]
 * Текущий приказ первым (если есть), затем запланированные звенья.
 */
export function buildChainListModel(state, unitId) {
  const unit = findUnit(state, unitId);
  if (!unit) return [];
  const items = [];
  let cursorEnd = pointOf(unit.position);
  if (hasCurrentOrder(unit)) {
    const end = unit.route ? (routeEndPoint(unit.route) || cursorEnd) : cursorEnd;
    const etaMin = unit.route ? Number(unit.etaMin ?? unit.route.etaMin) : null;
    const etaTurns = unit.route ? Number(unit.etaTurns ?? unit.route.etaTurns) : null;
    items.push({
      stage: 1,
      current: true,
      kind: unit.route ? "move" : "action",
      id: null,
      labelRu: labelForCurrent(unit, state),
      type: unit.route ? "move" : (unit.tacticalAction || (unit.fireTargetId ? "fire" : "order")),
      maneuverMode: unit.route ? (unit.route.maneuverMode || unit.maneuverMode || null) : (unit.maneuverMode || null),
      tacticalAction: unit.tacticalAction ?? null,
      fireTargetId: unit.fireTargetId ?? null,
      endPoint: end,
      endMgrs: end?.mgrs ?? null,
      etaMinutes: Number.isFinite(etaMin) ? etaMin : null,
      etaTurns: Number.isFinite(etaTurns) ? etaTurns : null,
    });
    if (end) cursorEnd = end;
  }
  const plan = getUnitChainPlan(state, unitId);
  for (const link of plan) {
    const e = link.entry || {};
    const pl = payloadOf(e);
    const wps = Array.isArray(pl.waypoints) ? pl.waypoints : [];
    const isMove = wps.length > 0;
    const isFireSupport = pl.type === "fire_support";
    const isSmoke = pl.type === "smoke";
    let end = cursorEnd;
    if (isMove) {
      end = (link.route && routeEndPoint(link.route)) || pointOf(wps[wps.length - 1]) || cursorEnd;
      cursorEnd = end;
    } else if (isFireSupport || isSmoke) {
      end = pointOf(pl.target) || cursorEnd;
    }
    const etaMin = link.route ? Number(link.route.etaMin) : null;
    const etaTurns = link.route ? Number(link.route.etaTurns) : null;
    const FM_TASK_RU = { suppress: "подавление", neutralize: "поражение", destroy: "уничтожение", harass: "беспокоящий" };
    const FM_AMMO_RU = { he: "ОФ", smoke: "дым", illum: "освет." };
    let fireLabel = null;
    let metaRu = null;
    if (isFireSupport || isSmoke) {
      fireLabel = isSmoke ? "Дымовая завеса" : ("ОВгП · " + (FM_TASK_RU[pl.task] || "подавление"));
      const bty = pl.batteryId && Array.isArray(state?.fireSupport?.batteries)
        ? state.fireSupport.batteries.find((b) => b && (b.id === pl.batteryId || b.batteryId === pl.batteryId))
        : null;
      const metaParts = [];
      if (bty?.nameRu || pl.batteryId) metaParts.push(bty?.nameRu || pl.batteryId);
      if (!isSmoke && pl.ammoType) metaParts.push(FM_AMMO_RU[pl.ammoType] || pl.ammoType);
      metaRu = metaParts.join(" · ") || null;
    }
    items.push({
      stage: items.length + 1,
      current: false,
      kind: isMove ? "move" : (isFireSupport ? "fire_support" : (isSmoke ? "smoke" : (pl.type === "fire" ? "fire_target" : "action"))),
      id: e.id ?? null,
      labelRu: fireLabel || engineeringLabelOf(e, pl) || (typeof e.labelRu === "string" && e.labelRu ? e.labelRu : String(pl.type || "Приказ")),
      metaRu,
      type: pl.type ?? null,
      maneuverMode: pl.maneuverMode ?? (link.route ? link.route.maneuverMode : null) ?? null,
      tacticalAction: pl.tacticalAction ?? null,
      fireTargetId: pl.fireTargetId ?? null,
      batteryId: pl.batteryId ?? null,
      ammoType: pl.ammoType ?? null,
      endPoint: end,
      endMgrs: end?.mgrs ?? null,
      etaMinutes: Number.isFinite(etaMin) ? etaMin : null,
      etaTurns: Number.isFinite(etaTurns) ? etaTurns : null,
    });
  }
  return items;
}
