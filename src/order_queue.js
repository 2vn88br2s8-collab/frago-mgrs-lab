// Многоходовая очередь отложенных приказов (паритет 1): приказы по номеру хода и/или тактическим
// триггерам (on_turn, on_contact, on_comms_restored, on_zone_captured, after_previous).
// Переносит идеи wargamer-lab/engine/order_queue.js (фазы, триггеры, прерывания) на нативный MGRS.
// Совместимость: блокировка ЖИВОЙ постановки в очередь при потере связи (comms_ew.canReceiveNewOrder),
// при этом заранее спланированные приказы исполняются локально даже без связи; JSON round-trip
// (в т.ч. через save_history.js). Чистый детерминированный ES-модуль без DOM.

import { canReceiveNewOrder } from "./comms_ew.js";
import { ROUTE_MODES, ROUTE_MODE_IDS, normalizeRouteMode } from "./mgrs_pathfinding.js";

export const ORDER_QUEUE_VERSION = "1.0.0";
export const ORDER_QUEUE_SCHEMA = "frago-mgrs-order-queue-v1";

export const ORDER_TRIGGERS = Object.freeze({
  ON_TURN: "on_turn",
  ON_CONTACT: "on_contact",
  ON_COMMS_RESTORED: "on_comms_restored",
  ON_ZONE_CAPTURED: "on_zone_captured",
  AFTER_PREVIOUS: "after_previous",
});

export const ORDER_TRIGGER_LIST = Object.freeze(Object.values(ORDER_TRIGGERS));

export const QUEUED_ORDER_STATUSES = Object.freeze(["queued", "executed", "cancelled"]);

export const TRIGGER_RU = Object.freeze({
  on_turn: "по номеру хода",
  on_contact: "при контакте с противником",
  on_comms_restored: "при восстановлении связи",
  on_zone_captured: "при захвате зоны",
  after_previous: "после выполнения предыдущего приказа",
});

const ORDER_TYPE_RU = Object.freeze({
  move: "маршрут", defend: "оборона", attack: "атака", ambush: "засада", observe: "наблюдение",
  recon: "разведка", withdraw: "отход", fire: "огонь", hold: "удержание", dig_in: "окопаться",
  smoke: "дымовая завеса", fire_support: "огневая поддержка",
});

function clone(o) { return o === undefined ? undefined : JSON.parse(JSON.stringify(o)); }
function isInt(n) { return typeof n === "number" && Number.isInteger(n); }
function unitName(u, id) { return (u && (u.name ?? u.id)) ?? id ?? "подразделение"; }

function normalizeTrigger(raw, order) {
  let t = raw;
  if (typeof t === "string") t = { type: t };
  if (!t || typeof t !== "object") {
    if (isInt(order?.executeTurn)) t = { type: "on_turn", turn: order.executeTurn };
    else if (isInt(order?.turn)) t = { type: "on_turn", turn: order.turn };
    else t = { type: "on_turn" };
  }
  const type = ORDER_TRIGGER_LIST.includes(t.type) ? t.type : "on_turn";
  const out = { type };
  if (type === "on_turn") {
    const tn = isInt(t.turn) ? t.turn : (isInt(order?.executeTurn) ? order.executeTurn : null);
    out.turn = tn;
  }
  if (type === "on_zone_captured") out.zoneId = t.zoneId ?? t.zone ?? null;
  if (type === "after_previous") {
    out.afterId = t.afterId ?? t.dependsOn ?? null;
    out.delayTurns = isInt(t.delayTurns) && t.delayTurns >= 0 ? t.delayTurns : 0;
    if (t.chain === true || order?.chain === true) out.chain = true;
  }
  if (type === "on_contact" && typeof t.withinM === "number") out.withinM = t.withinM;
  if (isInt(t.notBeforeTurn)) out.notBeforeTurn = t.notBeforeTurn;
  return out;
}

function triggerText(tr) {
  let s = TRIGGER_RU[tr.type] || tr.type;
  if (tr.type === "on_turn" && isInt(tr.turn)) s += " " + tr.turn;
  if (tr.type === "on_zone_captured" && tr.zoneId !== null) s += " «" + tr.zoneId + "»";
  if (tr.type === "after_previous" && tr.afterId) s += " " + tr.afterId + (tr.delayTurns ? " (+" + tr.delayTurns + " ход.)" : "");
  return s;
}

function orderLabel(o) {
  const t = o?.order?.type ?? o?.type ?? null;
  return o?.order?.labelRu ?? o?.labelRu ?? (t ? (ORDER_TYPE_RU[t] || t) : "приказ");
}

/** createOrderQueue(opts) — пустая JSON-сериализуемая очередь. */
export function createOrderQueue(opts = {}) {
  return {
    schema: ORDER_QUEUE_SCHEMA,
    version: ORDER_QUEUE_VERSION,
    nextSeq: 1,
    orders: [],
    commsMemory: {},
    history: [],
    meta: clone(opts.meta ?? {}),
  };
}

function ensureQueue(q) {
  if (!q || typeof q !== "object") throw new TypeError("Очередь приказов не задана.");
  if (!Array.isArray(q.orders)) q.orders = [];
  if (!isInt(q.nextSeq)) q.nextSeq = q.orders.length + 1;
  if (!q.commsMemory || typeof q.commsMemory !== "object") q.commsMemory = {};
  if (!Array.isArray(q.history)) q.history = [];
  return q;
}

function findUnit(opts, unitId) {
  if (opts.unit && typeof opts.unit === "object") return opts.unit;
  const list = Array.isArray(opts.units) ? opts.units : (Array.isArray(opts.state?.units) ? opts.state.units : null);
  if (list) return list.find((u) => u && u.id === unitId) ?? { id: unitId };
  return { id: unitId };
}

function showValue(v) {
  if (typeof v === "string") return v;
  try { return String(JSON.stringify(v)); } catch { return String(v); }
}

// normalizeRouteMode возвращает режим по умолчанию для неизвестного значения.
// Псевдонимы берутся из самой экспортированной функции и из описаний режимов, чтобы отклонять неизвестные значения.
const NORMALIZER_ALIASES = new Set(
  [...String(normalizeRouteMode).matchAll(/===\s*(["'])(.*?)\1/g)].map((m) => m[2].toLowerCase()),
);

function canonicalRouteMode(value) {
  if (typeof value !== "string") return null;
  const k = value.trim().toLowerCase();
  if (!k) return null;
  const normalized = normalizeRouteMode(value);
  if (!ROUTE_MODE_IDS.includes(normalized)) return null;
  if (ROUTE_MODE_IDS.includes(k) || NORMALIZER_ALIASES.has(k)) return normalized;
  const knownLabel = Object.values(ROUTE_MODES).some((m) =>
    [m.label, m.labelUk].some((l) => typeof l === "string" && l.toLowerCase() === k));
  if (knownLabel) return normalized;
  return normalized !== normalizeRouteMode(null) ? normalized : null;
}

/** Участок ручного маршрута: любой режим маршрута либо прямой участок "straight", который поддерживает планировщик. */
export function canonicalLegMode(value) {
  if (typeof value !== "string") return null;
  if (value.toLowerCase() === "straight") return "straight";
  return canonicalRouteMode(value);
}

/** Параметры выбора маршрута игроком. Без routeMode ничего не добавляется. */
export function readRouteModeOptions(src) {
  if (!src || typeof src !== "object" || src.routeMode === undefined) return { ok: true, options: null };
  const routeMode = canonicalRouteMode(src.routeMode);
  if (!routeMode) {
    return { ok: false, code: "INVALID_ROUTE_MODE", reason: "Неизвестный режим маршрута: " + showValue(src.routeMode) + ". Допустимо: " + ROUTE_MODE_IDS.join(", ") + "." };
  }
  const options = { routeMode };
  if (src.legMode !== undefined) {
    const legMode = canonicalLegMode(src.legMode);
    if (!legMode) {
      return { ok: false, code: "INVALID_LEG_MODE", reason: "Неизвестный режим участка маршрута: " + showValue(src.legMode) + ". Допустимо: " + [...ROUTE_MODE_IDS, "straight"].join(", ") + "." };
    }
    options.legMode = legMode;
  }
  if (src.straightLegs !== undefined) {
    if (typeof src.straightLegs !== "boolean") {
      return { ok: false, code: "INVALID_STRAIGHT_LEGS", reason: "Некорректный параметр прямых участков маршрута: ожидается true или false." };
    }
    options.straightLegs = src.straightLegs;
  }
  return { ok: true, options };
}

export function clearRouteModeOptions(target) {
  if (!target || typeof target !== "object") return;
  delete target.routeMode;
  delete target.legMode;
  delete target.straightLegs;
}

/**
 * enqueueOrder(queue, order, opts)
 * order: { unitId, order|payload, trigger, executeTurn, planned, labelRu, id }
 * opts: { turn, commsState, unit, units, state, live }
 * Живая постановка (live !== false и planned !== true) при потере связи блокируется.
 */
export function enqueueOrder(queue, order = {}, opts = {}) {
  const q = ensureQueue(queue);
  const logEntries = [];
  const unitId = order.unitId ?? opts.unitId ?? null;
  const unit = findUnit(opts, unitId);
  const turn = isInt(opts.turn) ? opts.turn : (isInt(opts.state?.turn) ? opts.state.turn : null);
  const planned = order.planned === true || opts.planned === true || opts.live === false;
  const payload = clone(order.order ?? order.payload ?? null) ?? clone(Object.fromEntries(Object.entries(order).filter(([k]) => !["unitId", "trigger", "executeTurn", "planned", "id", "labelRu"].includes(k))));
  const trigger = normalizeTrigger(order.trigger, order);
  const label = order.labelRu ?? orderLabel({ order: payload });

  if (payload && typeof payload === "object" && payload.routeMode !== undefined) {
    const routeCheck = readRouteModeOptions(payload);
    if (!routeCheck.ok) {
      const reason = unitName(unit, unitId) + ": приказ «" + label + "» отклонён — " + routeCheck.reason;
      logEntries.push({ turn, unitId, side: unit?.side ?? order.side ?? null, category: "очередь приказов", text: reason, details: { code: routeCheck.code } });
      return { ok: false, blocked: false, code: routeCheck.code, reason, entry: null, logEntries };
    }
    Object.assign(payload, routeCheck.options);
    if (routeCheck.options.routeMode === "manual" && Array.isArray(payload.waypoints)) {
      payload.waypoints = payload.waypoints.map((w) => {
        if (!w || typeof w !== "object" || !Object.hasOwn(w, "mode")) return w;
        const mode = canonicalLegMode(w.mode);
        return mode ? { ...w, mode } : w;
      });
    }
  }

  if (unitId === null || unitId === undefined) {
    const reason = "Приказ не поставлен в очередь: не указано подразделение.";
    logEntries.push({ turn, unitId: null, category: "очередь приказов", text: reason });
    return { ok: false, blocked: false, reason, entry: null, logEntries };
  }

  const commsState = opts.commsState ?? opts.state?.commsNetwork ?? null;
  if (!planned && commsState) {
    const chk = canReceiveNewOrder(unit, commsState);
    if (!chk.allowed) {
      const reason = unitName(unit, unitId) + ": приказ «" + label + "» не поставлен в очередь — связь с КП потеряна; выполняются ранее полученные приказы / SOP.";
      logEntries.push({ turn, unitId, side: unit.side ?? null, category: "очередь приказов", text: reason });
      q.history.push({ turn, unitId, event: "blocked", label });
      return { ok: false, blocked: true, reason, status: chk.status, entry: null, logEntries };
    }
  }

  const id = typeof order.id === "string" && order.id ? order.id : "qo_" + String(q.nextSeq).padStart(4, "0");
  if (q.orders.some((o) => o.id === id)) {
    const reason = "Приказ с идентификатором " + id + " уже есть в очереди.";
    logEntries.push({ turn, unitId, category: "очередь приказов", text: reason });
    return { ok: false, blocked: false, reason, entry: null, logEntries };
  }
  q.nextSeq += 1;
  const entry = {
    id,
    seq: q.nextSeq - 1,
    unitId,
    side: order.side ?? unit.side ?? null,
    labelRu: label,
    order: payload,
    trigger,
    ...(trigger.chain === true ? { chain: true } : {}),
    planned,
    status: "queued",
    enqueuedTurn: turn,
    executedTurn: null,
    cancelledTurn: null,
    previousDoneTurn: null,
  };
  q.orders.push(entry);
  const text = unitName(unit, unitId) + ": приказ «" + label + "» поставлен в очередь (" + triggerText(trigger) + ")" +
    (planned ? ", заранее спланирован" : "") + ".";
  logEntries.push({ turn, unitId, side: entry.side, category: "очередь приказов", text, details: { id, trigger: clone(trigger) } });
  q.history.push({ turn, unitId, event: "enqueued", id });
  return { ok: true, blocked: false, entry: clone(entry), reason: text, logEntries };
}

/** cancelQueuedOrder(queue, orderId, opts) — отмена ожидающего приказа. */
export function cancelQueuedOrder(queue, orderId, opts = {}) {
  const q = ensureQueue(queue);
  const logEntries = [];
  const turn = isInt(opts.turn) ? opts.turn : null;
  const e = q.orders.find((o) => o.id === orderId);
  if (!e) {
    const reason = "Отмена невозможна: приказ " + orderId + " не найден в очереди.";
    logEntries.push({ turn, unitId: null, category: "очередь приказов", text: reason });
    return { ok: false, reason, logEntries };
  }
  if (e.status !== "queued") {
    const reason = "Отмена невозможна: приказ «" + e.labelRu + "» (" + orderId + ") уже " + (e.status === "executed" ? "выполнен" : "отменён") + ".";
    logEntries.push({ turn, unitId: e.unitId, category: "очередь приказов", text: reason });
    return { ok: false, reason, logEntries };
  }
  e.status = "cancelled";
  e.cancelledTurn = turn;
  e.cancelReason = opts.reason ?? null;
  const text = (e.unitId ?? "подразделение") + ": приказ «" + e.labelRu + "» (" + orderId + ") отменён" + (opts.reason ? " — " + opts.reason : "") + ".";
  logEntries.push({ turn, unitId: e.unitId, side: e.side, category: "очередь приказов", text });
  q.history.push({ turn, unitId: e.unitId, event: "cancelled", id: orderId });
  return { ok: true, entry: clone(e), reason: text, logEntries };
}

function eventsOf(ctx) {
  return Array.isArray(ctx.events) ? ctx.events : [];
}

function evType(ev) { return String(ev?.type ?? ev?.kind ?? ev?.event ?? "").toLowerCase().replace(/[^a-z_]/g, ""); }

function unitContact(entry, ctx) {
  const c = ctx.contacts;
  if (c === true) return true;
  if (Array.isArray(c) && c.some((x) => x === entry.unitId || x?.unitId === entry.unitId)) return true;
  if (c && typeof c === "object" && !Array.isArray(c) && c[entry.unitId]) return true;
  const units = Array.isArray(ctx.units) ? ctx.units : (Array.isArray(ctx.state?.units) ? ctx.state.units : []);
  const u = units.find((x) => x && x.id === entry.unitId);
  if (u && (u.inContact === true || u.contactInSector === true)) return true;
  return eventsOf(ctx).some((ev) => /contact|under_?fire|ambush|spotted|engaged/.test(evType(ev)) && (ev.unitId === undefined || ev.unitId === entry.unitId));
}

function commsStatusFor(entry, ctx) {
  const cs = ctx.commsState ?? ctx.comms ?? ctx.state?.commsNetwork ?? null;
  if (!cs) {
    const units = Array.isArray(ctx.units) ? ctx.units : (Array.isArray(ctx.state?.units) ? ctx.state.units : []);
    const u = units.find((x) => x && x.id === entry.unitId);
    const raw = u?.comms?.status ?? u?.commsStatus;
    return raw ? (raw === "lost" || raw === "jammed" ? "lost" : raw) : null;
  }
  if (typeof cs === "string") return cs;
  const id = entry.unitId;
  const e = (cs[id] && typeof cs[id] === "object" && cs[id].status) ? cs[id] : (cs.units && cs.units[id]) ? cs.units[id] : (typeof cs.status === "string" && !cs.units ? cs : null);
  const raw = e?.status ?? null;
  if (!raw) return null;
  return raw === "jammed" || raw === "silent" ? "lost" : raw;
}

function zoneCaptured(entry, ctx) {
  const zid = entry.trigger.zoneId;
  const z = ctx.capturedZones ?? ctx.zonesCaptured ?? null;
  const match = (x) => x === zid || (x && typeof x === "object" && (x.id === zid || x.zoneId === zid) && (x.captured !== false));
  if (Array.isArray(z) && z.some(match)) return true;
  if (z && typeof z === "object" && !Array.isArray(z) && zid !== null && z[zid]) return true;
  return eventsOf(ctx).some((ev) => /zone_?captured|captured|objective_?taken/.test(evType(ev)) && (zid === null || ev.zoneId === zid || ev.zone === zid));
}

function commsRestored(q, entry, ctx, statusNow) {
  if (ctx.commsRestored === true) return true;
  if (Array.isArray(ctx.commsRestored) && ctx.commsRestored.includes(entry.unitId)) return true;
  if (ctx.commsRestored && typeof ctx.commsRestored === "object" && ctx.commsRestored[entry.unitId]) return true;
  if (eventsOf(ctx).some((ev) => /comms_?restored|link_?restored/.test(evType(ev)) && (ev.unitId === undefined || ev.unitId === entry.unitId))) return true;
  const prev = q.commsMemory[entry.unitId];
  return prev === "lost" && statusNow !== null && statusNow !== "lost";
}

function isChainEntry(entry) {
  return Boolean(entry && (entry.chain === true || entry.trigger?.chain === true));
}

function unitFor(entry, ctx) {
  const units = Array.isArray(ctx.units) ? ctx.units : (Array.isArray(ctx.state?.units) ? ctx.state.units : null);
  if (!units) return null;
  return units.find((x) => x && x.id === entry.unitId) ?? null;
}

function previousOf(q, entry) {
  const chain = isChainEntry(entry);
  if (chain) {
    if (entry.trigger.afterId === null) return null;
    if (entry.trigger.afterId) {
      const target = q.orders.find((o) => o.id === entry.trigger.afterId) ?? null;
      if (target && target.status !== "cancelled") return target;
    }
    const earlier = q.orders.filter((o) => o.unitId === entry.unitId && o.seq < entry.seq && o.status !== "cancelled" && isChainEntry(o));
    return earlier.length ? earlier[earlier.length - 1] : null;
  }
  if (entry.trigger.afterId) return q.orders.find((o) => o.id === entry.trigger.afterId) ?? null;
  const earlier = q.orders.filter((o) => o.unitId === entry.unitId && o.seq < entry.seq && o.status !== "cancelled");
  return earlier.length ? earlier[earlier.length - 1] : null;
}

/**
 * popDueOrders(queue, turn, context) — извлекает приказы, срок/триггер которых наступил.
 * Заранее поставленные приказы исполняются локально независимо от текущей связи.
 */
export function popDueOrders(queue, turn = null, context = {}) {
  const q = ensureQueue(queue);
  const ctx = context || {};
  const t = isInt(turn) ? turn : (isInt(ctx.turn) ? ctx.turn : (isInt(ctx.state?.turn) ? ctx.state.turn : 0));
  const due = [];
  const logEntries = [];
  const executedNow = new Set();

  const pending = q.orders.filter((o) => o.status === "queued" && (ctx.unitId === undefined || o.unitId === ctx.unitId))
    .sort((a, b) => a.seq - b.seq);

  // Статусы связи на момент проверки (для фиксации восстановления).
  const statusNow = {};
  for (const e of pending) if (!(e.unitId in statusNow)) statusNow[e.unitId] = commsStatusFor(e, ctx);

  let progress = true;
  let guard = 0;
  const fired = new Set();
  const chainFiredUnits = new Set();
  while (progress && guard < 64) {
    progress = false;
    guard += 1;
    for (const e of pending) {
      if (fired.has(e.id)) continue;
      const tr = e.trigger || { type: "on_turn", turn: null };
      const chain = isChainEntry(e);
      if (chain && chainFiredUnits.has(e.unitId)) continue;
      if (isInt(tr.notBeforeTurn) && t < tr.notBeforeTurn) continue;
      let ok = false;
      switch (tr.type) {
        case "on_turn":
          ok = isInt(tr.turn) ? t >= tr.turn : true;
          break;
        case "on_contact":
          ok = unitContact(e, ctx);
          break;
        case "on_comms_restored":
          ok = commsRestored(q, e, ctx, statusNow[e.unitId]);
          break;
        case "on_zone_captured":
          ok = zoneCaptured(e, ctx);
          break;
        case "after_previous": {
          const prev = previousOf(q, e);
          if (chain) {
            const u = unitFor(e, ctx);
            // Пока текущий маршрут подразделения не завершён (unit.route не снят по прибытии)
            // или на этом же ходу выдан текущий немаршрутный приказ, следующее звено цепочки ждёт.
            const currentIssuedThisTurn = Boolean(u?.order && isInt(u.order.issuedTurn) && u.order.issuedTurn >= t);
            const engBusy = Boolean(u && u.activeEngineeringWork && Array.isArray(u.activeEngineeringWork.objectIds) && u.activeEngineeringWork.objectIds.length > 0);
            if ((u && u.route) || engBusy || currentIssuedThisTurn) {
              ok = false;
            } else if (!prev) {
              ok = true;
            } else if (prev.status === "executed" && !executedNow.has(prev.id)) {
              const doneTurn = isInt(prev.executedTurn) ? prev.executedTurn : t;
              const minDelay = Math.max(1, tr.delayTurns || 0);
              ok = t >= doneTurn + minDelay;
            }
          } else {
            if (!prev) ok = true;
            else if (prev.status === "executed") {
              const doneTurn = isInt(prev.executedTurn) ? prev.executedTurn : t;
              ok = t >= doneTurn + (tr.delayTurns || 0) && (tr.delayTurns ? true : true);
              if (ok && !tr.delayTurns && executedNow.has(prev.id)) ok = ctx.chainSameTurn !== false;
            }
          }
          break;
        }
        default:
          ok = false;
      }
      if (!ok) continue;
      fired.add(e.id);
      executedNow.add(e.id);
      if (chain) chainFiredUnits.add(e.unitId);
      e.status = "executed";
      e.executedTurn = t;
      progress = true;
      const st = statusNow[e.unitId];
      const local = st === "lost";
      const text = (e.unitId ?? "подразделение") + ": наступил срок приказа «" + e.labelRu + "» (" + triggerText(tr) + "), ход " + t +
        (local ? " — выполняется локально" + (e.planned ? " (заранее спланирован)" : "") + ", несмотря на потерю связи" : "") + ".";
      const rec = clone(e);
      rec.executedLocally = local;
      due.push(rec);
      logEntries.push({ turn: t, unitId: e.unitId, side: e.side, category: "очередь приказов", text, details: { id: e.id, trigger: clone(tr), comms: st } });
      q.history.push({ turn: t, unitId: e.unitId, event: "executed", id: e.id });
    }
  }

  for (const [uid, st] of Object.entries(statusNow)) if (st) q.commsMemory[uid] = st;
  // Обновить память связи и для подразделений без ожидающих приказов.
  const allUnits = new Set(q.orders.map((o) => o.unitId));
  for (const uid of allUnits) {
    if (uid in statusNow) continue;
    const st = commsStatusFor({ unitId: uid }, ctx);
    if (st) q.commsMemory[uid] = st;
  }

  return { turn: t, orders: due, due, count: due.length, logEntries };
}

/** listQueuedOrders(queue, filter) — ожидающие (по умолчанию) приказы. */
export function listQueuedOrders(queue, filter = {}) {
  const q = ensureQueue(queue);
  const status = filter.status === undefined ? "queued" : filter.status;
  return q.orders
    .filter((o) => (status === "all" || o.status === status) && (filter.unitId === undefined || o.unitId === filter.unitId))
    .sort((a, b) => a.seq - b.seq)
    .map(clone);
}

export function serializeOrderQueue(queue) {
  return JSON.stringify(ensureQueue(queue));
}

export function deserializeOrderQueue(json) {
  const obj = typeof json === "string" ? JSON.parse(json) : clone(json);
  if (!obj || typeof obj !== "object" || !Array.isArray(obj.orders)) throw new Error("Некорректная очередь приказов.");
  const q = Object.assign(createOrderQueue(), obj);
  return ensureQueue(q);
}

export default createOrderQueue;
