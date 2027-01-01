// ui/bottom_sheet.js — общий помощник нижних листов: тонкая ручка и три точки привязки
// (свёрнуто / половина / полностью), перетаскивание через pointer events (мышь и касание).

export const SHEET_SNAPS = Object.freeze(["collapsed", "half", "full"]);

const SNAP_RU = Object.freeze({ collapsed: "свёрнуто", half: "половина", full: "полностью" });

/**
 * attachBottomSheet({ sheet, handles, scroll, isEnabled, getSnap, applySnap, halfRatio, fullRatio, thresholdPx })
 * handles — элементы-ручки (pointer events). Короткое касание переключает свёрнуто <-> половина.
 */
export function attachBottomSheet(opts = {}) {
  const sheet = opts.sheet;
  if (!sheet) throw new TypeError("attachBottomSheet: нужен лист");
  const handles = (opts.handles || []).filter(Boolean);
  const halfRatio = Number.isFinite(opts.halfRatio) ? opts.halfRatio : 0.5;
  const fullRatio = Number.isFinite(opts.fullRatio) ? opts.fullRatio : 0.9;
  const threshold = Number.isFinite(opts.thresholdPx) ? opts.thresholdPx : 28;
  const enabled = () => (typeof opts.isEnabled === "function" ? Boolean(opts.isEnabled()) : true);
  const vh = () => (typeof window !== "undefined" && window.innerHeight) || 844;

  function snapTo(name) {
    const snap = SHEET_SNAPS.includes(name) ? name : "half";
    sheet.setAttribute("data-sheet-snap", snap);
    if (typeof opts.applySnap === "function") opts.applySnap(snap);
    return snap;
  }

  function current() {
    const s = typeof opts.getSnap === "function" ? opts.getSnap() : sheet.getAttribute("data-sheet-snap");
    return SHEET_SNAPS.includes(s) ? s : "half";
  }

  let drag = null;
  let suppressClick = false;

  function visibleHeight() {
    const r = sheet.getBoundingClientRect();
    return r.height;
  }

  function onDown(ev) {
    if (!enabled()) return;
    if (ev.pointerType === "mouse" && ev.button !== 0) return;
    drag = { id: ev.pointerId, y0: ev.clientY, h0: visibleHeight(), snap0: current(), moved: false, target: ev.currentTarget };
    try { ev.currentTarget.setPointerCapture?.(ev.pointerId); } catch (_) { /* нет захвата */ }
  }

  function onMove(ev) {
    if (!drag || ev.pointerId !== drag.id) return;
    const dy = ev.clientY - drag.y0;
    if (Math.abs(dy) > 6) drag.moved = true;
    if (!drag.moved) return;
    if (ev.cancelable) ev.preventDefault();
    if (drag.snap0 === "collapsed") return;
    const h = Math.max(40, Math.min(vh() * fullRatio, drag.h0 - dy));
    sheet.style.height = Math.round(h) + "px";
    sheet.style.maxHeight = "none";
    sheet.classList.add("bs-dragging");
  }

  function finish(ev, cancelled) {
    if (!drag || (ev && ev.pointerId !== drag.id)) return;
    const d = drag;
    drag = null;
    sheet.classList.remove("bs-dragging");
    sheet.style.height = "";
    sheet.style.maxHeight = "";
    if (!d.moved || cancelled) return;
    suppressClick = true;
    setTimeout(() => { suppressClick = false; }, 350);
    const dy = ev.clientY - d.y0;
    const order = SHEET_SNAPS;
    let idx = order.indexOf(d.snap0);
    if (d.snap0 === "collapsed") {
      if (dy < -threshold) idx = dy < -vh() * 0.35 ? 2 : 1;
    } else {
      const h = d.h0 - dy;
      const targets = [
        { i: 0, h: 56 },
        { i: 1, h: vh() * halfRatio },
        { i: 2, h: vh() * fullRatio },
      ];
      let best = targets[0];
      for (const t of targets) if (Math.abs(t.h - h) < Math.abs(best.h - h)) best = t;
      idx = best.i;
      // Короткий рывок вниз из половины сворачивает, даже если ближе половина.
      if (d.snap0 === "half" && dy > threshold && idx === 1) idx = 0;
      if (d.snap0 === "full" && dy > threshold && idx === 2) idx = 1;
      if (dy < -threshold && idx === 0) idx = 1;
    }
    snapTo(order[idx]);
  }

  function onClick(ev) {
    if (!suppressClick) return;
    suppressClick = false;
    ev.stopPropagation();
    ev.preventDefault();
  }

  for (const hnd of handles) {
    hnd.classList.add("bs-handle");
    hnd.style.touchAction = "none";
    hnd.addEventListener("pointerdown", onDown);
    hnd.addEventListener("pointermove", onMove);
    hnd.addEventListener("pointerup", (ev) => finish(ev, false));
    hnd.addEventListener("pointercancel", (ev) => finish(ev, true));
    hnd.addEventListener("click", onClick, true);
  }

  return {
    snapTo,
    getSnap: current,
    labelRu: (s) => SNAP_RU[s] || s,
    destroy() {
      for (const hnd of handles) {
        hnd.removeEventListener("pointerdown", onDown);
        hnd.removeEventListener("pointermove", onMove);
      }
    },
  };
}

/** Тонкая ручка в стиле .tt-handle карточки отряда. */
export function makeThinHandle(doc, className, attrs = {}) {
  const b = doc.createElement("button");
  b.type = "button";
  b.className = "bs-handle " + (className || "");
  for (const [k, v] of Object.entries(attrs)) b.setAttribute(k, v);
  const span = doc.createElement("span");
  span.setAttribute("aria-hidden", "true");
  b.appendChild(span);
  return b;
}
