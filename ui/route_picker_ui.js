// ui/route_picker_ui.js — выбор режима маршрута для приказа на движение.
import {
  ROUTE_MODES,
  ROUTE_MODE_IDS,
  isKnownRouteMode,
  normalizeRouteMode,
  computeRouteEta,
  formatRouteBreakdown,
} from "../src/mgrs_pathfinding.js";
import { planManeuverRoute } from "../src/maneuver_modes.js";
import { attachBottomSheet } from "./bottom_sheet.js";

const LEG_MODE_IDS = Object.freeze(["fastest", "roads_only", "cross_country", "straight"]);

function modeLabel(id) {
  if (id === "straight") return ROUTE_MODES.manual.label;
  return ROUTE_MODES[id]?.label || String(id || "");
}

function isLegMode(id) {
  return id === "straight" || (isKnownRouteMode(id) && normalizeRouteMode(id) !== "manual");
}

export function createRoutePicker(opts) {
  const doc = document;
  let sheet = null;
  let body = null;
  let session = null;
  let drag = null;

  function isPhone() {
    return window.innerWidth <= 700;
  }

  function ensure() {
    if (sheet) return;
    sheet = doc.createElement("section");
    sheet.id = "ttRoutePicker";
    sheet.className = "rp-sheet";
    sheet.hidden = true;
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-label", "Маршрут");
    sheet.dataset.sheetSnap = "half";
    const handle = doc.createElement("div");
    handle.className = "rp-handle";
    handle.dataset.rp = "handle";
    handle.setAttribute("aria-label", "Потяните, чтобы изменить высоту");
    body = doc.createElement("div");
    body.className = "rp-body";
    sheet.append(handle, body);
    doc.body.appendChild(sheet);
    attachBottomSheet({
      sheet,
      handles: [handle],
      isEnabled: () => isPhone(),
      getSnap: () => sheet.dataset.sheetSnap || "half",
      applySnap(next) {
        if (next === "collapsed") {
          sheet.dataset.sheetSnap = "half";
          close(false);
          return;
        }
        sheet.dataset.sheetSnap = next;
      },
    });
  }

  function refusalText(res) {
    if (!res) return "";
    const entries = res.logEntries || res.log || [];
    const hit = Array.isArray(entries) ? entries.find((e) => String(e?.details?.code || e?.code || "").startsWith("INVALID_")) : null;
    if (hit) return hit.text || hit.reason || res.reason || res.error || "";
    if (res.code && String(res.code).startsWith("INVALID_")) return res.reason || res.error || res.code;
    return res.reason || res.error || "";
  }

  function legModesPayload() {
    const legs = session.legs;
    const waypoints = session.points.map((p, i) => {
      const out = { lat: p.lat, lon: p.lon, mgrs: p.mgrs };
      const mode = legs[i];
      if (mode === "straight") out.mode = "straight";
      else if (mode) out.mode = mode;
      return out;
    });
    const allStraight = legs.length > 0 && legs.every((m) => m === "straight");
    const shared = legs.every((m) => m === legs[0]) ? legs[0] : null;
    const payload = {
      routeMode: "manual",
      waypoints,
    };
    if (allStraight) payload.straightLegs = true;
    else if (shared && shared !== "straight") payload.legMode = shared;
    else if (legs.some((m) => m === "straight")) payload.straightLegs = false;
    return payload;
  }

  function preview() {
    if (!session) return;
    const unit = session.unit;
    const mode = session.routeMode;
    const env = { ...(opts.getEnv?.() || {}), routeMode: mode };
    let target = session.points[session.points.length - 1];
    if (mode === "manual") {
      const built = legModesPayload();
      env.routeMode = "manual";
      if (built.legMode) env.legMode = built.legMode;
      if (built.straightLegs !== undefined) env.straightLegs = built.straightLegs;
      env.waypoints = built.waypoints.slice(0, -1);
      target = built.waypoints[built.waypoints.length - 1];
    }
    let plan = null;
    try {
      plan = planManeuverRoute({ ...unit, position: unit.position }, target, session.maneuverMode || unit.maneuverMode || "contact", env);
    } catch (err) {
      session.error = String(err && err.message || err);
      plan = null;
    }
    session.plan = plan;
    const eta = computeRouteEta(plan?.etaSec ?? (plan?.etaMinutes != null ? plan.etaMinutes * 60 : 0), opts.turnDurationMin?.() || 10);
    session.eta = eta;
    const rawSegs = (plan?.styledSegments && plan.styledSegments.length) ? plan.styledSegments : (plan?.segments || []);
    const segs = rawSegs.map((s) => ({ ...s, lengthM: s.lengthM ?? s.distanceM ?? 0, timeS: s.timeS ?? ((s.durationMin ?? 0) * 60) }));
    const breakdown = plan?.breakdownRu ? { breakdownRu: plan.breakdownRu } : formatRouteBreakdown(segs);
    session.breakdown = breakdown;
    const pts = plan?.points?.length ? plan.points : [unit.position, ...session.points];
    opts.mapLayer?.setActiveRoute?.(pts, {
      side: unit.side,
      modeLabel: ROUTE_MODES[mode]?.label,
      etaLabel: eta.labelRu,
    });
  }

  function breakdownText(b) {
    if (!b) return "";
    if (typeof b === "string") return b;
    if (Array.isArray(b)) return b.map((x) => x.labelRu || x.surface || "").filter(Boolean).join(" · ");
    if (b.breakdownRu) return b.breakdownRu;
    if (b.labelRu) return b.labelRu;
    if (Array.isArray(b.items)) return b.items.map((x) => x.labelRu || "").filter(Boolean).join(" · ");
    if (Array.isArray(b.parts)) return b.parts.map((x) => x.labelRu || x).join(" · ");
    return b.text || "";
  }

  function render() {
    if (!session) return;
    ensure();
    const mode = session.routeMode;
    let html = '<div class="rp-title">Маршрут</div><div class="rp-modes" data-rp="modes">';
    for (const id of ROUTE_MODE_IDS) {
      const label = ROUTE_MODES[id].label;
      html += '<button type="button" class="rp-mode' + (mode === id ? " is-active" : "") + '" data-rp-mode="' + id + '">' + label + "</button>";
    }
    html += "</div>";
    if (mode === "manual") {
      html += '<div class="rp-hint">Коснитесь карты, чтобы добавить точку. У каждого участка свой режим.</div>';
      html += '<ol class="rp-legs">';
      session.legs.forEach((leg, i) => {
        html += '<li class="rp-leg" data-rp-leg="' + i + '"><span>Участок ' + (i + 1) + '</span><select data-rp-leg-mode="' + i + '" aria-label="Режим участка">';
        for (const id of LEG_MODE_IDS) {
          const label = id === "straight" ? "straight" : ROUTE_MODES[id].label;
          html += '<option value="' + id + '"' + (leg === id ? " selected" : "") + ">" + label + "</option>";
        }
        html += "</select></li>";
      });
      html += "</ol>";
    }
    const eta = session.eta?.labelRu || "";
    html += '<div class="rp-eta" data-rp="eta">ETA ' + eta + "</div>";
    html += '<div class="rp-breakdown" data-rp="breakdown">' + breakdownText(session.breakdown) + "</div>";
    if (session.error) html += '<div class="rp-error" data-rp="error">' + session.error + "</div>";
    html += '<div class="rp-actions"><button type="button" data-rp="cancel">Отмена</button><button type="button" data-rp="confirm">Подтвердить</button></div>';
    body.innerHTML = html;
    body.querySelectorAll("[data-rp-mode]").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.rpMode)));
    body.querySelectorAll("[data-rp-leg-mode]").forEach((sel) => sel.addEventListener("change", () => {
      const i = Number(sel.dataset.rpLegMode);
      const v = sel.value;
      if (!isLegMode(v)) {
        session.error = "Неизвестный режим участка маршрута: " + v + ".";
        render();
        return;
      }
      session.legs[i] = v === "straight" ? "straight" : normalizeRouteMode(v);
      session.error = "";
      preview();
      render();
    }));
    body.querySelector("[data-rp=cancel]")?.addEventListener("click", () => close(false));
    body.querySelector("[data-rp=confirm]")?.addEventListener("click", () => confirm());
  }

  function setMode(id) {
    if (!session) return { ok: false };
    if (!isKnownRouteMode(id) || !ROUTE_MODE_IDS.includes(normalizeRouteMode(id))) {
      session.error = "Неизвестный режим маршрута: " + String(id) + ".";
      render();
      return { ok: false, code: "INVALID_ROUTE_MODE", reason: session.error };
    }
    session.routeMode = normalizeRouteMode(id);
    if (session.routeMode === "manual" && session.legs.length !== session.points.length) {
      session.legs = session.points.map(() => "fastest");
    }
    session.error = "";
    preview();
    render();
    return { ok: true, routeMode: session.routeMode };
  }

  function addWaypoint(pos) {
    if (!session || session.routeMode !== "manual") return false;
    session.points.push({ lat: pos.lat, lon: pos.lon, mgrs: pos.mgrs });
    session.legs.push(session.legs[session.legs.length - 1] || "fastest");
    preview();
    render();
    return true;
  }

  function payload() {
    if (!session) return null;
    if (session.routeMode === "manual") return legModesPayload();
    return { routeMode: session.routeMode, waypoints: session.points.map((p) => ({ lat: p.lat, lon: p.lon, mgrs: p.mgrs })) };
  }

  function confirm() {
    if (!session) return null;
    const data = payload();
    const res = opts.issue?.(session.unit.id, data, session);
    if (!res || res.ok === false) {
      session.error = refusalText(res) || "Маршрут невозможен";
      render();
      return res;
    }
    close(true);
    return res;
  }

  function open(unit, dest, extra = {}) {
    if (!unit || !opts.isPlayerUnit?.(unit)) return false;
    ensure();
    session = {
      unit,
      points: [{ lat: dest.lat, lon: dest.lon, mgrs: dest.mgrs }],
      legs: ["fastest"],
      routeMode: "fastest",
      maneuverMode: extra.maneuverMode || unit.maneuverMode || "contact",
      actionId: extra.actionId || null,
      error: "",
    };
    sheet.hidden = false;
    sheet.dataset.sheetSnap = isPhone() ? "half" : "half";
    preview();
    render();
    return true;
  }

  function close(committed) {
    if (sheet) sheet.hidden = true;
    if (!committed) opts.mapLayer?.setActiveRoute?.(null);
    session = null;
    opts.onClose?.(committed);
  }

  return {
    open,
    close,
    setMode,
    addWaypoint,
    confirm,
    payload,
    isOpen: () => Boolean(session && sheet && !sheet.hidden),
    isManual: () => Boolean(session && session.routeMode === "manual"),
    session: () => session,
    refusalText,
  };
}
