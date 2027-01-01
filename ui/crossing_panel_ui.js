// ui/crossing_panel_ui.js — панель «Переправа» для инженерных подразделений и справка по знаку.
import {
  listCrossingTypes,
  calcCrossingRequirements,
  validateCrossingBuild,
  getBridgeParkStock,
  getCrossingTypeSpec,
  resolveEngineerUnitType,
  getKnownCrossingsForSide,
  CROSSING_RULES,
} from "../src/engineering_crossings.js";
import { buildCrossingOverlaySpec, hitTestCrossings } from "../src/crossing_viz.js";
import { attachBottomSheet } from "./bottom_sheet.js";

export const CROSSING_NOT_ENGINEER_RU = "приказ «Переправа» доступен только инженерному подразделению.";

export function isEngineerUnit(unit) {
  return Boolean(resolveEngineerUnitType(unit));
}

export function crossingRadialItem(unit, base = {}) {
  const engineer = isEngineerUnit(unit);
  return {
    ...base,
    id: "def_crossing",
    label: "Переправа",
    icon: base.icon || "breach",
    disabled: !engineer,
    reasonRu: engineer ? "" : CROSSING_NOT_ENGINEER_RU,
  };
}

export function crossingOrderPayload({ type, position, widthM }) {
  const payload = { type: "crossing", action: "build", crossingType: type };
  if (position) payload.position = { lat: position.lat, lon: position.lon };
  if (widthM !== undefined && widthM !== null && widthM !== "") payload.widthM = Number(widthM);
  return payload;
}

export function crossingTypeChoices() {
  return listCrossingTypes().map((id) => {
    const spec = getCrossingTypeSpec(id);
    const req = calcCrossingRequirements(id, 20);
    return { id, labelRu: spec?.labelRu || req.labelRu || id, requirements: req };
  });
}

const STATUS_RU = Object.freeze({
  building: "строится",
  operational: "исправна",
  ready: "готова",
  damaged: "повреждена",
  destroyed: "разрушена",
  dismantling: "разбирается",
  dismantled: "разобрана",
});

export function describeCrossingTap(state, item, viewerSide) {
  if (!item) return null;
  const known = getKnownCrossingsForSide(state, viewerSide, { fogEnabled: true }) || [];
  const rec = known.find((c) => c && String(c.id) === String(item.id)) || null;
  if (!rec && item.id != null) return null;
  const lastKnownTurn = rec?.lastKnownTurn ?? item.lastKnownTurn ?? null;
  const turn = Number.isFinite(state?.turn) ? state.turn : null;
  const stale = lastKnownTurn != null && turn != null && lastKnownTurn < turn;
  return {
    id: item.id,
    type: item.label || item.signName || "",
    status: STATUS_RU[item.status] || item.status,
    queue: item.queueSize ?? 0,
    lastKnownTurn,
    stale,
  };
}

export function hitKnownCrossing(state, screen, project, viewerSide, pxPerMeter) {
  const spec = buildCrossingOverlaySpec(state, {
    viewerSide,
    project,
    pxPerMeter,
    fogEnabled: true,
  });
  return hitTestCrossings(spec, screen.x, screen.y, 18);
}


function stockLabelRu(key) {
  return CROSSING_RULES.stockLabelsRu?.[key] || key;
}

function crossingStockForDisplay(unit) {
  return getBridgeParkStock(unit) || {};
}

function formatBridgeParkStock(stock) {
  const entries = Object.entries(stock || {});
  if (!entries.length) return "не выделен";
  return entries.map(([k, v]) => stockLabelRu(k) + " " + v).join(", ");
}

export function createCrossingPanel(opts) {
  const doc = document;
  let sheet = null;
  let body = null;
  let unitId = null;
  let pickPosition = false;
  let position = null;
  let info = null;

  function ensure() {
    if (sheet) return;
    sheet = doc.createElement("section");
    sheet.id = "ttCrossingPanel";
    sheet.className = "cp-sheet";
    sheet.hidden = true;
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-label", "Переправа");
    sheet.dataset.sheetSnap = "half";
    const handle = doc.createElement("div");
    handle.className = "cp-handle";
    handle.dataset.cp = "handle";
    body = doc.createElement("div");
    body.className = "cp-body";
    sheet.append(handle, body);
    doc.body.appendChild(sheet);
    attachBottomSheet({
      sheet,
      handles: [handle],
      isEnabled: () => window.innerWidth <= 700,
      getSnap: () => sheet.dataset.sheetSnap || "half",
      applySnap(next) {
        if (next === "collapsed") {
          close();
          return;
        }
        sheet.dataset.sheetSnap = next;
      },
    });
    info = doc.createElement("div");
    info.id = "ttCrossingTapInfo";
    info.className = "cp-tap";
    info.hidden = true;
    doc.body.appendChild(info);
  }

  function unit() {
    return (opts.getState()?.units || []).find((u) => u.id === unitId) || null;
  }

  function render() {
    ensure();
    const u = unit();
    const state = opts.getState();
    const choices = crossingTypeChoices();
    const stock = crossingStockForDisplay(u);
    let html = '<div class="cp-title">Переправа</div>';
    html += '<label>Тип <select data-cp="type">';
    for (const c of choices) html += '<option value="' + c.id + '">' + c.labelRu + "</option>";
    html += "</select></label>";
    html += '<label>Ширина, м <input data-cp="width" type="number" min="1" value="20"></label>';
    html += '<div data-cp="req" class="cp-req"></div>';
    html += '<div data-cp="stock" class="cp-stock">Мостовой парк: ' + formatBridgeParkStock(stock) + "</div>";
    html += '<div data-cp="reason" class="cp-reason"></div>';
    html += '<div class="cp-actions"><button type="button" data-cp="pick">Указать на карте</button><button type="button" data-cp="issue">Поставить в цепочку</button><button type="button" data-cp="close">Закрыть</button></div>';
    body.innerHTML = html;
    const refresh = () => {
      const type = body.querySelector('[data-cp="type"]').value;
      const widthM = Number(body.querySelector('[data-cp="width"]').value);
      const req = calcCrossingRequirements(type, widthM);
      const box = body.querySelector('[data-cp="req"]');
      if (!req.ok) box.textContent = req.reasonRu || "";
      else box.textContent = req.labelRu + ": время " + req.buildTimeMin + " мин, запас " + req.stockRequired + (req.stockKey ? " (" + stockLabelRu(req.stockKey) + ")" : "");
      const pos = position || u?.position;
      const check = validateCrossingBuild(state, u?.id, { type, widthM, position: pos });
      body.querySelector('[data-cp="reason"]').textContent = check.ok ? "" : (check.reasonRu || "");
    };
    body.querySelector('[data-cp="type"]').addEventListener("change", refresh);
    body.querySelector('[data-cp="width"]').addEventListener("input", refresh);
    body.querySelector('[data-cp="close"]').addEventListener("click", () => close());
    body.querySelector('[data-cp="pick"]').addEventListener("click", () => { pickPosition = true; });
    body.querySelector('[data-cp="issue"]').addEventListener("click", () => issue());
    refresh();
  }

  function issue() {
    const u = unit();
    if (!u || !opts.isPlayerUnit?.(u) || !isEngineerUnit(u)) {
      const el = body?.querySelector('[data-cp="reason"]');
      if (el) el.textContent = CROSSING_NOT_ENGINEER_RU;
      return { ok: false, reasonRu: CROSSING_NOT_ENGINEER_RU };
    }
    const type = body.querySelector('[data-cp="type"]').value;
    const widthM = Number(body.querySelector('[data-cp="width"]').value);
    const payload = crossingOrderPayload({ type, position: position || u.position, widthM });
    const res = opts.issue?.(u.id, payload);
    if (!res || res.ok === false) {
      body.querySelector('[data-cp="reason"]').textContent = res?.reasonRu || res?.reason || "Приказ отклонён";
      return res;
    }
    close();
    return { ...res, payload };
  }

  function open(u) {
    if (!u || !opts.isPlayerUnit?.(u)) return false;
    ensure();
    unitId = u.id;
    position = u.position ? { lat: u.position.lat, lon: u.position.lon } : null;
    pickPosition = false;
    sheet.hidden = false;
    if (info) info.hidden = true;
    render();
    return true;
  }

  function close() {
    if (sheet) sheet.hidden = true;
    unitId = null;
    pickPosition = false;
  }

  function setPosition(pos) {
    if (!pickPosition || !unitId) return false;
    position = { lat: pos.lat, lon: pos.lon };
    pickPosition = false;
    render();
    return true;
  }

  function showTap(details, screen) {
    ensure();
    if (!details) {
      info.hidden = true;
      return;
    }
    const stale = details.stale ? " · устарело" : "";
    const turn = details.lastKnownTurn == null ? "—" : String(details.lastKnownTurn);
    info.innerHTML = "<b>" + (details.type || "—") + "</b><br>Статус: " + (details.status || "—") + "<br>Очередь: " + details.queue + "<br>Известно с хода: " + turn + stale;
    info.hidden = false;

  }

  return {
    open,
    close,
    issue,
    setPosition,
    isPicking: () => pickPosition,
    isOpen: () => Boolean(sheet && !sheet.hidden),
    showTap,
    payload: () => {
      const u = unit();
      if (!u || !body) return null;
      return crossingOrderPayload({
        type: body.querySelector('[data-cp="type"]')?.value,
        position: position || u.position,
        widthM: Number(body.querySelector('[data-cp="width"]')?.value),
      });
    },
  };
}
