// ui/fire_mission_ui.js — панель заявки ОВгП и раздел зон огня ЗСО / НЗО / ПЗО (включая TOT).
// Чистые функции модели + отрисовка HTML + обработка событий на контейнере.
// Зависимости передаются снаружи (контракт огневой поддержки):
//   listFireSupportBatteries(state, side, target?)
//   previewFireMission(state, request), submitFireMission(state, request)
//   planFireZone(state, spec), triggerFireZone(state, zoneId, { side }), cancelFireZone(state, zoneId, { side })
// Модуль не зависит от основного приложения и не рассчитывает механику: показывает то, что вернул движок.

import {
  FIRE_ZONE_TYPES,
  TRIGGER_MODES,
  ARTILLERY_FIRE_REGIMES,
  ARTILLERY_INTENSITY_MODES,
} from "../src/concentrated_fire.js";
import { FIRE_MODES, FIRE_TASKS, AMMO_TYPES } from "../src/fire_support.js";
import DANGER_CLOSE_PARAMS from "../data/danger_close_params.json" with { type: "json" };
import { listBattleFireAssetChoices } from "../src/battle_assets.js";

export const FIRE_MISSION_UI_VERSION = "1.0.0";

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const AMMO_RU = Object.freeze({ he: "ОФ", smoke: "Дым", illum: "Осветительный" });
const ZONE_STATUS_RU = Object.freeze({ armed: "в готовности", active: "ведёт огонь", completed: "выполнена", cancelled: "отменена" });
const BATTERY_POSTURE_RU = Object.freeze({
  deployed: "Развёрнута",
  stowing: "Сворачивается",
  stowed: "Свёрнута",
  deploying: "Разворачивается",
});

const BATTERY_CHILD_STYLE = ' style="box-sizing:border-box;width:calc(100% - 8px);max-width:100%;margin-left:8px;min-height:44px;white-space:normal;overflow-wrap:anywhere"';

function batteryGroupHeader(list, i) {
  const b = list[i];
  if (!b.groupId || (i > 0 && list[i - 1].groupId === b.groupId)) return "";
  return '<div class="chu-label chu-battery-group" data-battery-group="' + escapeHtml(b.groupId) + '" style="max-width:100%;white-space:normal;overflow-wrap:anywhere;margin-top:6px;font-weight:700">' + escapeHtml(b.groupNameRu || b.groupId) + "</div>";
}

function batteryGroupsMeta(b) {
  return b.groupId ? { groupId: b.groupId, groupNameRu: b.groupNameRu, sectionNameRu: b.sectionNameRu } : {};
}

function batterySectionHtml(b) {
  return b.sectionNameRu ? '<span class="chu-battery-meta">' + escapeHtml(b.sectionNameRu) + "</span>" : "";
}

function isNum(v) { return typeof v === "number" && Number.isFinite(v); }

function segHtml(attr, items) {
  return '<div class="chu-seg" role="radiogroup">' + items.map((o) =>
    '<button type="button" class="chu-seg-btn' + (o.active ? " is-active" : "") + '" role="radio" aria-checked="' + (o.active ? "true" : "false") + '" ' + attr + '="' + escapeHtml(o.id) + '"' + (o.disabled ? " disabled" : "") + ">" + escapeHtml(o.labelRu) + "</button>").join("") + "</div>";
}

function reasonsOf(res) {
  const out = [];
  if (!res || typeof res !== "object") return out;
  if (Array.isArray(res.reasons)) for (const r of res.reasons) out.push(typeof r === "string" ? r : (r?.reasonRu || r?.reason || ""));
  if (typeof res.reason === "string") out.push(res.reason);
  if (typeof res.reasonRu === "string") out.push(res.reasonRu);
  return out.filter(Boolean);
}

/**
 * Разбор ограничений координации огня из ответа движка.
 * blocked (NFA) → отказ; warning + requiresClearance (RFA и др.) → нужно подтверждение.
 */
export function classifyFscm(fscm) {
  if (!fscm || typeof fscm !== "object") return { kind: "none", reasonRu: "", zones: [] };
  const zones = Array.isArray(fscm.matchedZones) ? fscm.matchedZones : [];
  const reasonRu = fscm.reasonRu || fscm.reason || "";
  if (fscm.status === "blocked" || (fscm.allowed === false && fscm.requiresClearance !== true)) {
    return { kind: "blocked", reasonRu: reasonRu || "Цель в запретной зоне огня (NFA)", zones };
  }
  // Согласование требуется только при явном requiresClearance: warning без него — например, перекрытая NFA.
  if (fscm.requiresClearance === true) {
    return { kind: "clearance", reasonRu: reasonRu || "Требуется согласование огня (RFA)", zones };
  }
  return { kind: "none", reasonRu: "", zones };
}

function zoneLabel(z) {
  if (!z) return "";
  if (typeof z === "string") return z;
  return z.labelRu || z.nameRu || z.id || z.kind || "";
}

// ------------------------------------------------------------------ 1. Панель заявки ОВгП

export const DEFAULT_FIRE_MISSION_DRAFT = Object.freeze({
  batteryId: null,
  ammoType: "he",
  fireMode: "unplanned",
  task: "suppress",
  delayTurns: 0,
});

function batteryAmmoText(b) {
  const a = b?.ammo || {};
  return "ОФ " + (a.he ?? 0) + " · дым " + (a.smoke ?? 0) + " · освет. " + (a.illum ?? 0);
}

/**
 * Модель панели заявки.
 * input: { batteries, draft, preview, submitResult, clearancePending, target, message }
 */
export function buildFireMissionPanelModel(input = {}) {
  const draft = { ...DEFAULT_FIRE_MISSION_DRAFT, ...(input.draft || {}) };
  const batteries = (Array.isArray(input.batteries) ? input.batteries : []).map((b) => {
    const id = b.batteryId ?? b.id;
    const reachable = b.reachable ?? b.inRange;
    const ammoLeft = b.ammo?.[draft.ammoType] ?? 0;
    const unavailable = reachable === false || b.busy === true || b.displacing === true || ammoLeft <= 0
      || (isNum(b.roundsRemainingThisTurn) && b.roundsRemainingThisTurn <= 0);
    let reasonRu = b.reasonRu || "";
    if (!reasonRu && reachable === false) reasonRu = "вне досягаемости";
    else if (!reasonRu && ammoLeft <= 0) reasonRu = "нет боеприпаса";
    else if (!reasonRu && b.displacing === true) reasonRu = "смена позиции";
    else if (!reasonRu && b.busy === true) reasonRu = "занята";
    return {
      id,
      nameRu: b.nameRu || id,
      rangeM: isNum(b.rangeM) ? Math.round(b.rangeM) : null,
      ammoText: batteryAmmoText(b),
      roundsRemainingThisTurn: isNum(b.roundsRemainingThisTurn) ? b.roundsRemainingThisTurn : null,
      unavailable,
      reasonRu,
      selected: id === draft.batteryId,
      posture: BATTERY_POSTURE_RU[b.posture] ? b.posture : "deployed",
      postureRu: BATTERY_POSTURE_RU[b.posture] || BATTERY_POSTURE_RU.deployed,
      postureReadyTurn: isNum(b.postureReadyTurn) ? b.postureReadyTurn : null,
      autoDisplace: b.autoDisplace === true,
      displaceMin: isNum(b.displaceMin) ? b.displaceMin : null,
      marchMin: isNum(b.marchMin) ? b.marchMin : null,
      emplaceMin: isNum(b.emplaceMin) ? b.emplaceMin : null,
      hasPostureControls: Boolean(b.batteryId && !b.higherHq && (isNum(b.displaceMin) || isNum(b.emplaceMin) || input.hasBatteryControls === true)),
      ...batteryGroupsMeta(b),
    };
  });
  const preview = input.preview || null;
  const submit = input.submitResult || null;
  const fscm = classifyFscm(submit?.fscm ?? preview?.fscm);
  const previewReasons = reasonsOf(preview);
  const submitReasons = reasonsOf(submit);
  const refused = fscm.kind === "blocked" || (submit && submit.ok === false && fscm.kind !== "clearance") || (preview && preview.ok === false && fscm.kind === "none");
  const needsClearance = fscm.kind === "clearance" && !(draft.clearance?.approved === true);
  const selected = batteries.find((b) => b.selected) || null;
  return {
    target: input.target ?? null,
    targetText: input.targetText || "",
    batteries,
    draft,
    ammo: Object.keys(AMMO_RU).map((k) => ({ id: k, labelRu: AMMO_RU[k], active: draft.ammoType === k })),
    fireModes: Object.keys(FIRE_MODES).map((k) => ({ id: k, labelRu: FIRE_MODES[k].nameRu, active: draft.fireMode === k })),
    tasks: Object.keys(FIRE_TASKS).map((k) => ({ id: k, labelRu: FIRE_TASKS[k].nameRu, active: draft.task === k })),
    delayTurns: Math.max(0, Math.round(Number(draft.delayTurns) || 0)),
    firstSalvoTurn: isNum(preview?.firstSalvoTurn) ? preview.firstSalvoTurn : null,
    turnsToImpact: isNum(preview?.turnsToImpact) ? preview.turnsToImpact : null,
    adjustmentTurns: isNum(preview?.adjustmentTurns) ? preview.adjustmentTurns : 0,
    postponedTurns: isNum(preview?.postponedTurns) ? preview.postponedTurns : 0,
    dispersionRadiusM: isNum(preview?.dispersionRadiusM) ? Math.round(preview.dispersionRadiusM) : null,
    roundsPlanned: isNum(preview?.roundsPlanned) ? preview.roundsPlanned : null,
    title: input.title || "Заявка ОВгП",
    submitLabel: input.submitLabel || "Запросить",
    roundsAllowedThisTurn: isNum(preview?.roundsAllowedThisTurn) ? preview.roundsAllowedThisTurn : null,
    rangeM: isNum(preview?.rangeM) ? Math.round(preview.rangeM) : (selected?.rangeM ?? null),
    friendlyProximity: Array.isArray(preview?.friendlyProximity) ? preview.friendlyProximity : [],
    proximityWarnings: Array.isArray(preview?.proximityWarnings) ? preview.proximityWarnings : [],
    routeWarnings: Array.isArray(preview?.routeWarnings) ? preview.routeWarnings : [],
    dangerClose: preview?.safety?.dangerClose === true || (Array.isArray(preview?.friendlyProximity) && preview.friendlyProximity.length > 0) || (Array.isArray(preview?.proximityWarnings) && preview.proximityWarnings.length > 0),
    hasHighRiskProximity: (Array.isArray(preview?.friendlyProximity) && preview.friendlyProximity.some((u) => u.level === "high_risk")) || (Array.isArray(preview?.proximityWarnings) && preview.proximityWarnings.some((w) => w.level === "high_risk")),
    dcSource: (() => {
      const bty = (Array.isArray(input.batteries) ? input.batteries : []).find((b) => (b.batteryId ?? b.id) === draft.batteryId);
      const clsKey = draft.ammoType === "smoke" ? "smoke" : (draft.ammoType === "illum" ? "illum" : ((DANGER_CLOSE_PARAMS.assetClassMap || {})[bty?.assetId] || "mortar_120"));
      const entry = (DANGER_CLOSE_PARAMS.munitionClasses || {})[clsKey] || null;
      return { source: entry?.source || "", tag: entry?.tag || DANGER_CLOSE_PARAMS.tag || "допущение", note: DANGER_CLOSE_PARAMS.note || "" };
    })(),
    fscm,
    fscmZonesRu: fscm.zones.map(zoneLabel).filter(Boolean),
    refused: Boolean(refused),
    needsClearance: Boolean(needsClearance),
    reasons: [...new Set([...submitReasons, ...previewReasons])],
    batteryAvailable: Boolean(selected && !selected.unavailable),
    selectedBattery: selected,
    canSubmit: Boolean(selected && !selected.unavailable && !refused && !needsClearance),
    message: input.message ? String(input.message) : "",
    ammoNames: AMMO_TYPES,
  };
}

export function renderFireMissionPanelHtml(model) {
  const m = model;
  const p = [];
  p.push('<section class="chu-panel chu-fire-mission" data-fm="panel">');
  p.push('<h3 class="chu-title">' + escapeHtml(m.title || "Заявка ОВгП") + (m.targetText ? ' <small>' + escapeHtml(m.targetText) + "</small>" : "") + "</h3>");
  p.push('<div class="chu-label">Батарея</div><div class="chu-battery-list" role="radiogroup">');
  if (!m.batteries.length) p.push('<div class="chu-empty">Батарей нет</div>');
  for (const [i, b] of m.batteries.entries()) {
    p.push(batteryGroupHeader(m.batteries, i));
    p.push('<button type="button" class="chu-battery' + (b.selected ? " is-active" : "") + (b.unavailable ? " is-unavailable" : "") + '" role="radio" aria-checked="' + (b.selected ? "true" : "false") + '" data-fm-battery="' + escapeHtml(b.id) + '"' + (b.unavailable ? ' aria-disabled="true"' : "") + (b.groupId ? BATTERY_CHILD_STYLE : "") + ">"
      + '<span class="chu-battery-name">' + escapeHtml(b.nameRu) + "</span>" + batterySectionHtml(b)
      + '<span class="chu-battery-meta">' + escapeHtml(b.ammoText) + (b.rangeM !== null ? " · " + b.rangeM + " м" : "")
      + (b.roundsRemainingThisTurn !== null ? " · на ход: " + b.roundsRemainingThisTurn : "") + "</span>"
      + (b.unavailable && b.reasonRu ? '<span class="chu-battery-reason">' + escapeHtml(b.reasonRu) + "</span>" : "")
      + "</button>");
  }
  p.push("</div>");
  if (m.selectedBattery && m.selectedBattery.hasPostureControls) {
    const sb = m.selectedBattery;
    const dMin = sb.displaceMin !== null ? sb.displaceMin : 0;
    const eMin = sb.emplaceMin !== null ? sb.emplaceMin : 0;
    const mMin = sb.marchMin !== null ? sb.marchMin : 0;
    const postureTail = sb.postureReadyTurn !== null ? " до хода " + sb.postureReadyTurn : "";
    const stowDisabled = sb.posture === "stowed" || sb.posture === "stowing";
    const deployDisabled = sb.posture === "deployed" || sb.posture === "deploying";
    p.push('<div class="chu-battery-controls" data-fm="batteryControls" data-fm-posture="' + escapeHtml(sb.posture) + '" style="margin:6px 0;padding:8px;border:1px solid rgba(148,163,184,0.28);border-radius:6px;display:flex;flex-direction:column;gap:6px">'
      + '<div class="chu-battery-meta"><b>' + escapeHtml(sb.nameRu) + "</b> · " + escapeHtml(sb.postureRu + postureTail) + "</div>"
      + '<div class="chu-battery-meta" data-fm="batteryTimers">Сворачивание: <b>' + dMin + " мин</b>"
      + (mMin > 0 ? " · Марш: <b>" + mMin + " мин</b>" : "")
      + " · Разворачивание: <b>" + eMin + " мин</b></div>"
      + '<div style="display:flex;flex-wrap:wrap;gap:6px">'
      + '<button type="button" class="chu-btn' + (sb.autoDisplace ? " is-active" : "") + '" data-fm-action="toggleAutoDisplace" aria-pressed="' + (sb.autoDisplace ? "true" : "false") + '" style="min-height:40px">'
      + "Автосмена позиции: " + (sb.autoDisplace ? "ВКЛ" : "ВЫКЛ") + " (" + dMin + "/" + eMin + " мин)</button>"
      + '<button type="button" class="chu-btn" data-fm-action="stowBattery"' + (stowDisabled ? " disabled" : "") + ' style="min-height:40px">'
      + "Свернуть батарею (" + dMin + " мин)</button>"
      + '<button type="button" class="chu-btn" data-fm-action="deployBattery"' + (deployDisabled ? " disabled" : "") + ' style="min-height:40px">'
      + "Развернуть батарею (" + eMin + " мин)</button>"
      + '<button type="button" class="chu-btn" data-fm-action="relocateBattery" style="min-height:40px">Сменить позицию</button>'
      + "</div></div>");
  }
  p.push('<div class="chu-label">Режим</div>' + segHtml("data-fm-mode", m.fireModes));
  p.push('<div class="chu-label">Боеприпас</div>' + segHtml("data-fm-ammo", m.ammo));
  p.push('<div class="chu-label">Задача</div>' + segHtml("data-fm-task", m.tasks));
  p.push('<div class="chu-row chu-row-inline"><div class="chu-label">Задержка, ходов</div><div class="chu-stepper">'
    + '<button type="button" class="chu-btn" data-fm-delay="-1" aria-label="Уменьшить задержку">−</button>'
    + '<span class="chu-stepper-val" data-fm-delay-value="' + m.delayTurns + '">' + m.delayTurns + "</span>"
    + '<button type="button" class="chu-btn" data-fm-delay="1" aria-label="Увеличить задержку">+</button></div></div>');
  if (m.firstSalvoTurn !== null || m.roundsPlanned !== null || m.dispersionRadiusM !== null || m.rangeM !== null) {
    const kv = [];
    if (m.firstSalvoTurn !== null) {
      kv.push('<div class="fm-forecast-kv" data-fm="firstSalvoTurn">Первый залп: ход ' + m.firstSalvoTurn + "</div>");
    }
    if (m.turnsToImpact !== null) {
      kv.push('<div class="fm-forecast-kv">Разрыв: <b>' + escapeHtml("через " + m.turnsToImpact + " ход.") + "</b></div>");
    }
    if (m.dispersionRadiusM !== null) kv.push('<div class="fm-forecast-kv">КВО: <b>' + m.dispersionRadiusM + " м</b></div>");
    if (m.roundsPlanned !== null) {
      kv.push('<div class="fm-forecast-kv">Залп: <b>' + m.roundsPlanned + " снаряд.</b>"
        + (m.roundsAllowedThisTurn !== null ? " (лимит " + m.roundsAllowedThisTurn + ")" : "") + "</div>");
    }
    if (m.rangeM !== null) kv.push('<div class="fm-forecast-kv">Дальность: <b>' + m.rangeM + " м</b></div>");
    if (m.adjustmentTurns > 0) kv.push('<div class="fm-forecast-kv">Пристрелка: <b>' + m.adjustmentTurns + " ход.</b></div>");
    if (m.postponedTurns > 0) kv.push('<div class="fm-forecast-kv">Отложено: <b>' + m.postponedTurns + " ход.</b></div>");
    let riskHtml = "";
    if (m.dangerClose) {
      const lvl = m.hasHighRiskProximity ? "high_risk" : "warning";
      const minD = m.friendlyProximity.length ? Math.round(Math.min(...m.friendlyProximity.map((u) => Number(u.distanceM) || Infinity))) : null;
      const warnD = m.friendlyProximity.length ? Math.round(Math.max(...m.friendlyProximity.map((u) => Number(u.warningDistanceM) || 0))) : null;
      const txt = (m.proximityWarnings && m.proximityWarnings[0]?.reasonRu)
        || ("Опасно близко к своим" + (Number.isFinite(minD) ? " (" + minD + " м)" : ""));
      riskHtml = '<div class="fm-forecast-risk is-' + lvl + '" data-fm="dangerClose" data-fm-dc-level="' + lvl + '">'
        + '<div>' + (/^(Высокий риск|Предупреждение)/i.test(txt) ? escapeHtml(txt) : ('<b>' + (lvl === "high_risk" ? "Высокий риск" : "Предупреждение") + ':</b> ' + escapeHtml(txt))) + "</div>"
        + (warnD ? '<div style="font-size:11px;opacity:.9">Безопасное удаление (порог): ' + warnD + " м · близость не запрещает огонь</div>" : "")
        + "</div>";
    }
    let routeHtml = "";
    if (m.routeWarnings && m.routeWarnings.length) {
      routeHtml = '<div class="fm-forecast-routes" data-fm="routeWarnings">'
        + m.routeWarnings.map((rw) => {
          const rl = rw.level === "high_risk" ? "high_risk" : "warning";
          const label = rw.reasonRu || ("Маршрут «" + (rw.unitName || rw.unitId || "отряд") + "» проходит в " + Math.round(Number(rw.distanceM) || 0) + " м от цели");
          return '<div class="fm-forecast-route is-' + rl + '" data-fm-route-level="' + rl + '">' + escapeHtml(label) + "</div>";
        }).join("") + "</div>";
    }
    const srcHtml = (m.dangerClose && m.dcSource && (m.dcSource.source || m.dcSource.note))
      ? '<details class="fm-forecast-source" data-fm="source"><summary>Источник и допущение (' + escapeHtml(m.dcSource.tag) + ')</summary>'
        + (m.dcSource.source ? '<div>' + escapeHtml(m.dcSource.source) + "</div>" : "")
        + (m.dcSource.note ? '<div>' + escapeHtml(m.dcSource.note) + "</div>" : "")
        + "</details>"
      : "";
    p.push('<div class="fm-forecast" data-fm="forecast"><div class="fm-forecast-title">Прогноз</div>'
      + '<div class="fm-forecast-grid">' + kv.join("") + "</div>"
      + riskHtml + routeHtml + srcHtml + "</div>");
  }
  if (m.dangerClose && m.firstSalvoTurn === null && m.roundsPlanned === null && m.dispersionRadiusM === null && m.rangeM === null) {
    const dcCls = m.hasHighRiskProximity ? "is-high-risk" : "is-warn";
    const dcText = (m.proximityWarnings && m.proximityWarnings[0]?.reasonRu) || "Опасно близко к своим подразделениям";
    p.push('<div class="chu-msg ' + dcCls + '" data-fm="dangerClose" data-fm-dc-level="' + (m.hasHighRiskProximity ? "high_risk" : "warning") + '">' + escapeHtml(dcText) + "</div>");
  }
  if (m.fscm.kind === "blocked") {
    p.push('<div class="chu-msg is-error" role="alert" data-fm="nfaRefusal">Отказ: ' + escapeHtml(m.fscm.reasonRu)
      + (m.fscmZonesRu.length ? " (" + escapeHtml(m.fscmZonesRu.join(", ")) + ")" : "") + "</div>");
  } else if (m.needsClearance) {
    p.push('<div class="chu-msg is-warn" role="alert" data-fm="rfaConfirm">Требуется согласование: ' + escapeHtml(m.fscm.reasonRu)
      + (m.fscmZonesRu.length ? " (" + escapeHtml(m.fscmZonesRu.join(", ")) + ")" : "") + "</div>");
  }
  if (m.reasons.length) p.push('<ul class="chu-reasons" data-fm="reasons">' + m.reasons.map((r) => "<li>" + escapeHtml(r) + "</li>").join("") + "</ul>");
  if (m.message) p.push('<div class="chu-msg" role="status" data-fm="message">' + escapeHtml(m.message) + "</div>");
  p.push('<div class="chu-actions">');
  if (m.needsClearance && m.batteryAvailable) p.push('<button type="button" class="chu-btn chu-primary" data-fm-action="confirmClearance">Согласовать и запросить</button>');
  p.push('<button type="button" class="chu-btn chu-primary" data-fm-action="submit"' + (m.canSubmit ? "" : " disabled") + ">" + escapeHtml(m.submitLabel || "Запросить") + "</button>");
  p.push('<button type="button" class="chu-btn" data-fm-action="cancel">Отмена</button>');
  p.push("</div></section>");
  return p.join("");
}

function callSafe(fn, ...args) {
  try { return fn ? fn(...args) : null; } catch (e) { return { ok: false, reason: e?.message || String(e) }; }
}

/**
 * Подключает панель заявки ОВгП.
 * options: { state | getState, side, requesterUnitId, target, targetText, draft, onSubmitted, onCancel }
 */
export function mountFireMissionPanel(container, deps = {}, options = {}) {
  if (!container) throw new TypeError("mountFireMissionPanel: нужен контейнер");
  const st = { draft: { ...DEFAULT_FIRE_MISSION_DRAFT, ...(options.draft || {}) }, target: options.target ?? null, batteries: [], preview: null, submitResult: null, message: "" };
  const stateOf = () => (typeof deps.getState === "function" ? deps.getState() : (options.state ?? deps.state));
  const side = () => {
    if (options.side ?? deps.side) return options.side ?? deps.side;
    const state = stateOf();
    const requester = options.requesterUnitId ? (state?.units || []).find((u) => u && u.id === options.requesterUnitId) : null;
    return requester?.side ?? state?.playerSide ?? "zsu";
  };

  function currentModel() {
    const hasBatteryControls = typeof deps.stowBattery === "function" || typeof deps.deployBattery === "function" || typeof deps.setBatteryAutoDisplace === "function";
    return buildFireMissionPanelModel({ batteries: st.batteries, draft: st.draft, preview: st.preview, submitResult: st.submitResult, target: st.target, targetText: options.targetText, title: options.title, submitLabel: options.submitLabel, message: st.message, hasBatteryControls });
  }

  function request(extra = {}) {
    const d = st.draft;
    const req = {
      side: side(),
      requesterUnitId: options.requesterUnitId ?? null,
      batteryId: d.batteryId,
      target: st.target,
      ammoType: d.ammoType,
      fireMode: d.fireMode,
      task: d.task,
      delayTurns: Math.max(0, Math.round(Number(d.delayTurns) || 0)),
    };
    if (options.taiId) req.taiId = options.taiId;
    if (d.clearance) req.clearance = { ...d.clearance };
    return { ...req, ...extra };
  }

  function refreshBatteries() {
    const st0 = stateOf();
    const list = st0 && (Array.isArray(st0.fireSupport?.batteries))
      ? listBattleFireAssetChoices(st0, side(), st.target ?? undefined)
      : callSafe(deps.listFireSupportBatteries, st0, side(), st.target ?? undefined);
    st.batteries = Array.isArray(list) ? list : [];
    if (!st.draft.batteryId && st.batteries.length) {
      const first = st.batteries.find((b) => (b.reachable ?? b.inRange) !== false) || st.batteries[0];
      st.draft.batteryId = first.batteryId ?? first.id;
    }
  }

  function refreshPreview() {
    st.preview = st.draft.batteryId && typeof deps.previewFireMission === "function" ? callSafe(deps.previewFireMission, stateOf(), request()) : null;
    if (typeof options.onPreviewChange === "function") options.onPreviewChange(st.preview, request());
  }

  function render() {
    const model = currentModel();
    container.innerHTML = renderFireMissionPanelHtml(model);
    return model;
  }

  function update(next = {}) {
    const targetChanged = "target" in next && JSON.stringify(next.target ?? null) !== JSON.stringify(st.target ?? null);
    if ("target" in next) st.target = next.target;
    if ("targetText" in next) options.targetText = next.targetText;
    if ("requesterUnitId" in next) options.requesterUnitId = next.requesterUnitId;
    if (next.draft) st.draft = { ...st.draft, ...next.draft };
    // Согласование действует только для той цели и тех параметров, для которых оно дано.
    if (targetChanged || next.draft) st.draft.clearance = undefined;
    st.submitResult = null;
    refreshBatteries();
    refreshPreview();
    return render();
  }

  function submit(withClearance = false) {
    const before = currentModel();
    if (!before.batteryAvailable) {
      st.message = "Батарея не выбрана или недоступна";
      render();
      return { ok: false, reason: st.message };
    }
    if (withClearance && !before.needsClearance) withClearance = false;
    if (!withClearance && !before.canSubmit) {
      st.message = before.needsClearance ? "Требуется согласование огня" : (before.reasons[0] || (before.fscm.kind === "blocked" ? before.fscm.reasonRu : "Заявка не может быть отправлена"));
      render();
      return { ok: false, reason: st.message, refused: true };
    }
    if (withClearance) st.draft.clearance = { ...(st.draft.clearance || {}), approved: true };
    const executeSubmit = (extraReq = {}) => {
      const res = callSafe(deps.submitFireMission, stateOf(), request(extraReq));
      st.submitResult = res;
      const f = classifyFscm(res?.fscm);
      if (res && res.ok) {
        st.message = options.chainMode ? "Звено добавлено в цепочку" : "Заявка ОВгП принята";
        st.draft.clearance = undefined;
      }
      else if (f.kind === "clearance") st.message = "";
      else st.message = reasonsOf(res)[0] || (f.kind === "blocked" ? f.reasonRu : "Заявка отклонена");
      if (res && res.ok) options.onSubmitted?.(res, request(extraReq), st.preview);
      refreshBatteries();
      render();
      return res;
    };
    if (typeof options.onSubmitIntercept === "function") {
      const intercepted = options.onSubmitIntercept(request(), st.preview, executeSubmit);
      if (intercepted === true) return { ok: false, pendingConfirmation: true };
    }
    return executeSubmit();
  }

  function onClick(ev) {
    const t = ev?.target;
    const btn = t && typeof t.closest === "function" ? t.closest("button") : null;
    if (!btn || (typeof container.contains === "function" && !container.contains(btn))) return;
    const d = btn.dataset || {};
    const changed = () => { st.submitResult = null; st.draft.clearance = undefined; st.message = ""; refreshPreview(); render(); };
    if (d.fmBattery) { st.draft.batteryId = d.fmBattery; return changed(); }
    if (d.fmMode) { st.draft.fireMode = d.fmMode; return changed(); }
    if (d.fmAmmo) { st.draft.ammoType = d.fmAmmo; return changed(); }
    if (d.fmTask) { st.draft.task = d.fmTask; return changed(); }
    if (d.fmDelay) { st.draft.delayTurns = Math.max(0, (Number(st.draft.delayTurns) || 0) + Number(d.fmDelay)); return changed(); }
    if (d.fmAction === "submit") return submit(false);
    if (d.fmAction === "confirmClearance") return submit(true);
    if (d.fmAction === "cancel") { options.onCancel?.(); return; }
    if (d.fmAction === "toggleAutoDisplace" || d.fmAction === "stowBattery" || d.fmAction === "deployBattery" || d.fmAction === "relocateBattery") {
      const bId = st.draft.batteryId;
      const cur = st.batteries.find((b) => (b.batteryId ?? b.id) === bId);
      if (!bId || !cur) return;
      if (d.fmAction === "relocateBattery") {
        options.onRelocateBattery?.(bId, cur);
        return;
      }
      let res = null;
      if (d.fmAction === "toggleAutoDisplace") {
        res = callSafe(deps.setBatteryAutoDisplace, stateOf(), bId, !(cur.autoDisplace === true), { side: side() });
        if (res && res.ok) st.message = "Автосмена позиции " + (res.autoDisplace ? "включена" : "выключена") + " (" + res.displaceMin + " / " + res.emplaceMin + " мин)";
      } else if (d.fmAction === "stowBattery") {
        res = callSafe(deps.stowBattery, stateOf(), bId, { side: side() });
        if (res && res.ok) st.message = res.already ? "Батарея уже свёрнута или сворачивается" : ("Сворачивание начато (" + res.durationMin + " мин, до хода " + res.readyTurn + ")");
      } else if (d.fmAction === "deployBattery") {
        res = callSafe(deps.deployBattery, stateOf(), bId, { side: side() });
        if (res && res.ok) st.message = res.already ? "Батарея уже развёрнута или разворачивается" : ("Разворачивание начато (" + res.durationMin + " мин, до хода " + res.readyTurn + ")");
      }
      if (res && res.ok === false) st.message = res.reason || "Команда не выполнена";
      st.submitResult = null;
      refreshBatteries();
      refreshPreview();
      options.onBatteryAction?.(d.fmAction, res, bId);
      return render();
    }
  }

  container.addEventListener?.("click", onClick);
  update();

  return {
    render,
    update,
    submit,
    getDraft: () => ({ ...st.draft }),
    getRequest: () => request(),
    getPreview: () => st.preview,
    destroy() { container.removeEventListener?.("click", onClick); },
  };
}

// ------------------------------------------------------------------ 2. Раздел зон огня ЗСО / НЗО / ПЗО

export const DEFAULT_FIRE_ZONE_DRAFT = Object.freeze({
  type: "zso",
  triggerMode: "manual",
  regime: null,
  intensity: "normal",
  totTurn: null,
  durationTurns: null,
  batteryIds: [],
  vertices: [],
  lines: [],
});

function zonesOf(fireZones) {
  if (!fireZones) return [];
  const z = fireZones.zones ?? fireZones;
  if (Array.isArray(z)) return z.filter(Boolean);
  if (z && typeof z === "object") return Object.values(z).filter(Boolean);
  return [];
}

export function buildFireZoneSectionModel(input = {}) {
  const draft = { ...DEFAULT_FIRE_ZONE_DRAFT, ...(input.draft || {}) };
  const side = input.side ?? "zsu";
  const zones = zonesOf(input.fireZones).filter((z) => !z.side || z.side === side).map((z) => ({
    id: z.id,
    nameRu: z.nameRu || z.id,
    type: z.type,
    codeRu: FIRE_ZONE_TYPES[z.type]?.codeRu || String(z.type || "").toUpperCase(),
    triggerRu: TRIGGER_MODES[z.triggerMode]?.labelRu || z.triggerMode || "",
    triggerMode: z.triggerMode,
    totTurn: isNum(z.totTurn) ? z.totTurn : null,
    status: z.status || "armed",
    statusRu: ZONE_STATUS_RU[z.status] || z.status || "",
    batteries: (z.assignedUnits || z.batteryIds || []).map((u) => (typeof u === "string" ? u : (u?.nameRu || u?.id))).filter(Boolean),
    canTrigger: z.triggerMode === "manual" && (z.status || "armed") === "armed",
    canCancel: !["completed", "cancelled"].includes(z.status),
  }));
  const batteries = (Array.isArray(input.batteries) ? input.batteries : []).map((b) => {
    const id = b.batteryId ?? b.id;
    const why = b.available === false && b.reasonRu ? " — " + b.reasonRu : "";
    return { id, labelRu: (b.nameRu || id) + why, active: (draft.batteryIds || []).includes(id), ...batteryGroupsMeta(b) };
  });
  const plan = input.planResult || null;
  const fscm = classifyFscm(plan?.fscm);
  const minVertices = 3;
  const pzoUsesLines = draft.type === "pzo" && Array.isArray(draft.lines) && draft.lines.length > 0;
  const firstLine = pzoUsesLines ? draft.lines[0] : null;
  const vertexCount = pzoUsesLines
    ? (Array.isArray(firstLine) ? firstLine.length : (Array.isArray(firstLine?.vertices) ? firstLine.vertices.length : 0))
    : (draft.vertices || []).length;
  return {
    zones,
    draft,
    types: Object.keys(FIRE_ZONE_TYPES).map((k) => ({ id: k, labelRu: FIRE_ZONE_TYPES[k].codeRu, active: draft.type === k })),
    typeLabelRu: FIRE_ZONE_TYPES[draft.type]?.labelRu || draft.type,
    triggers: Object.keys(TRIGGER_MODES).map((k) => ({ id: k, labelRu: TRIGGER_MODES[k].labelRu, active: draft.triggerMode === k })),
    regimes: Object.keys(ARTILLERY_FIRE_REGIMES).map((k) => ({ id: k, labelRu: ARTILLERY_FIRE_REGIMES[k].labelRu, active: draft.regime === k })),
    intensities: Object.keys(ARTILLERY_INTENSITY_MODES).map((k) => ({ id: k, labelRu: ARTILLERY_INTENSITY_MODES[k].labelRu, active: draft.intensity === k })),
    batteries,
    vertexCount,
    // Полигон зоны (в том числе первый рубеж ПЗО) требует не меньше трёх вершин.
    geometryReady: vertexCount >= minVertices,
    showTot: draft.triggerMode === "tot",
    totReady: draft.triggerMode !== "tot" || isNum(draft.totTurn),
    fscm,
    fscmZonesRu: fscm.zones.map(zoneLabel).filter(Boolean),
    needsClearance: fscm.kind === "clearance" && !(draft.clearance?.approved === true),
    reasons: reasonsOf(plan),
    batteryChecks: Array.isArray(plan?.batteryChecks) ? plan.batteryChecks : [],
    message: input.message ? String(input.message) : "",
  };
}

export function renderFireZoneSectionHtml(model) {
  const m = model;
  const p = [];
  p.push('<section class="chu-panel chu-fire-zones" data-fz="section">');
  p.push('<h3 class="chu-title">Зоны огня ЗСО / НЗО / ПЗО</h3>');
  p.push('<div class="chu-zone-list">');
  if (!m.zones.length) p.push('<div class="chu-empty">Зон огня нет</div>');
  for (const z of m.zones) {
    p.push('<div class="chu-zone-row" data-fz-zone="' + escapeHtml(z.id) + '"><div class="chu-zone-info"><strong>' + escapeHtml(z.nameRu) + "</strong>"
      + "<small>" + escapeHtml(z.codeRu) + " · " + escapeHtml(z.triggerRu) + (z.totTurn !== null ? " · TOT ход " + z.totTurn : "") + " · " + escapeHtml(z.statusRu)
      + (z.batteries.length ? " · " + escapeHtml(z.batteries.join(", ")) : "") + "</small></div>"
      + '<div class="chu-zone-actions">'
      + (z.canTrigger ? '<button type="button" class="chu-btn chu-primary" data-fz-trigger="' + escapeHtml(z.id) + '">Открыть огонь</button>' : "")
      + (z.canCancel ? '<button type="button" class="chu-btn" data-fz-cancel="' + escapeHtml(z.id) + '">Отменить</button>' : "")
      + "</div></div>");
  }
  p.push("</div>");
  p.push('<div class="chu-subtitle">Новая зона</div>');
  p.push('<div class="chu-label">Тип</div>' + segHtml("data-fz-type", m.types));
  p.push('<div class="chu-hint">' + escapeHtml(m.typeLabelRu) + "</div>");
  p.push('<div class="chu-label">Срабатывание</div>' + segHtml("data-fz-trigger-mode", m.triggers));
  if (m.showTot) {
    p.push('<label class="chu-num"><span>Ход TOT</span><input class="chu-input" type="number" min="0" step="1" inputmode="numeric" data-fz-tot="1" value="' + (isNum(m.draft.totTurn) ? m.draft.totTurn : "") + '"></label>');
  }
  p.push('<div class="chu-label">Режим огня</div>' + segHtml("data-fz-regime", m.regimes));
  p.push('<div class="chu-label">Интенсивность</div>' + segHtml("data-fz-intensity", m.intensities));
  p.push('<div class="chu-label">Батареи</div><div class="chu-battery-list">');
  if (!m.batteries.length) p.push('<div class="chu-empty">Батарей нет</div>');
  for (const [i, b] of m.batteries.entries()) {
    p.push(batteryGroupHeader(m.batteries, i));
    p.push('<button type="button" class="chu-battery' + (b.active ? " is-active" : "") + '" aria-pressed="' + (b.active ? "true" : "false") + '" data-fz-battery="' + escapeHtml(b.id) + '"' + (b.groupId ? BATTERY_CHILD_STYLE : "") + '><span class="chu-battery-name">' + escapeHtml(b.nameRu ?? b.labelRu) + "</span>" + batterySectionHtml(b) + "</button>");
  }
  p.push("</div>");
  p.push('<div class="chu-row chu-row-inline"><div class="chu-label">Вершин контура: ' + m.vertexCount + '</div><button type="button" class="chu-btn" data-fz-action="pickGeometry">Указать на карте</button></div>');
  if (m.fscm.kind === "blocked") {
    p.push('<div class="chu-msg is-error" role="alert" data-fz="nfaRefusal">Отказ: ' + escapeHtml(m.fscm.reasonRu) + (m.fscmZonesRu.length ? " (" + escapeHtml(m.fscmZonesRu.join(", ")) + ")" : "") + "</div>");
  } else if (m.needsClearance) {
    p.push('<div class="chu-msg is-warn" role="alert" data-fz="rfaConfirm">Требуется согласование: ' + escapeHtml(m.fscm.reasonRu) + (m.fscmZonesRu.length ? " (" + escapeHtml(m.fscmZonesRu.join(", ")) + ")" : "") + "</div>");
  }
  if (m.reasons.length) p.push('<ul class="chu-reasons">' + m.reasons.map((r) => "<li>" + escapeHtml(r) + "</li>").join("") + "</ul>");
  if (m.batteryChecks.length) {
    p.push('<ul class="chu-reasons" data-fz="batteryChecks">' + m.batteryChecks.map((c) => "<li>" + escapeHtml(c.batteryId) + ": " + (c.inRange === false ? "вне досягаемости" : "в досягаемости") + (isNum(c.roundsAvailableThisTurn) ? ", снарядов на ход: " + c.roundsAvailableThisTurn : "") + "</li>").join("") + "</ul>");
  }
  if (m.message) p.push('<div class="chu-msg" role="status" data-fz="message">' + escapeHtml(m.message) + "</div>");
  p.push('<div class="chu-actions">');
  if (m.needsClearance && m.geometryReady && m.totReady) p.push('<button type="button" class="chu-btn chu-primary" data-fz-action="confirmClearance">Согласовать и создать</button>');
  if (m.showTot && !m.totReady) p.push('<div class="chu-msg is-warn" data-fz="totMissing">Укажите ход TOT</div>');
  p.push('<button type="button" class="chu-btn chu-primary" data-fz-action="plan"' + (m.geometryReady && m.totReady && m.fscm.kind !== "blocked" && !m.needsClearance ? "" : " disabled") + ">Создать зону</button>");
  p.push("</div></section>");
  return p.join("");
}

/**
 * Подключает раздел зон огня.
 * options: { state | getState, side, batteries, draft, onPickGeometry, onChange }
 * Геометрию задаёт вызывающий через controller.setGeometry({ vertices, lines }).
 */
export function mountFireZoneSection(container, deps = {}, options = {}) {
  if (!container) throw new TypeError("mountFireZoneSection: нужен контейнер");
  const st = { draft: { ...DEFAULT_FIRE_ZONE_DRAFT, ...(options.draft || {}) }, planResult: null, message: "", batteries: [] };
  const stateOf = () => (typeof deps.getState === "function" ? deps.getState() : (options.state ?? deps.state));
  const side = () => options.side ?? deps.side ?? stateOf()?.playerSide ?? "zsu";

  function refreshBatteries() {
    const st0 = stateOf();
    if (st0 && (Array.isArray(st0.fireSupport?.batteries))) {
      const list = listBattleFireAssetChoices(st0, side());
      st.batteries = Array.isArray(list) ? list : [];
    } else st.batteries = Array.isArray(options.batteries) ? options.batteries : [];
  }

  function render() {
    const model = buildFireZoneSectionModel({ fireZones: stateOf()?.fireZones, side: side(), batteries: st.batteries, draft: st.draft, planResult: st.planResult, message: st.message });
    container.innerHTML = renderFireZoneSectionHtml(model);
    return model;
  }

  function spec(withClearance = false) {
    const d = st.draft;
    const s = { side: side(), type: d.type, triggerMode: d.triggerMode, batteryIds: [...(d.batteryIds || [])] };
    if (d.type === "pzo" && Array.isArray(d.lines) && d.lines.length) s.lines = d.lines;
    else s.vertices = d.vertices || [];
    if (d.regime) s.regime = d.regime;
    if (d.intensity) s.intensity = d.intensity;
    if (isNum(d.durationTurns)) s.durationTurns = d.durationTurns;
    if (d.triggerMode === "tot" && isNum(d.totTurn)) s.totTurn = d.totTurn;
    if (options.requesterUnitId) s.requesterUnitId = options.requesterUnitId;
    if (withClearance || d.clearance) s.clearance = { ...(d.clearance || {}), approved: withClearance || d.clearance?.approved === true };
    return s;
  }

  function plan(withClearance = false) {
    const m = buildFireZoneSectionModel({ fireZones: stateOf()?.fireZones, side: side(), batteries: st.batteries, draft: st.draft, planResult: st.planResult });
    if (!m.geometryReady || !m.totReady) {
      st.message = !m.geometryReady ? "Нужно не меньше трёх вершин контура" : "Укажите ход TOT";
      render();
      return { ok: false, reason: st.message };
    }
    if (withClearance) st.draft.clearance = { ...(st.draft.clearance || {}), approved: true };
    const res = callSafe(deps.planFireZone, stateOf(), spec(withClearance));
    st.planResult = res;
    if (res && res.ok) {
      st.draft.clearance = undefined;
      st.message = "Зона огня создана" + (res.zoneId ? ": " + res.zoneId : "");
      st.draft = { ...DEFAULT_FIRE_ZONE_DRAFT, type: st.draft.type };
    } else {
      const f = classifyFscm(res?.fscm);
      st.message = f.kind === "clearance" ? "" : (reasonsOf(res)[0] || res?.reason || (f.kind === "blocked" ? f.reasonRu : "Зона не создана"));
    }
    options.onChange?.(res);
    refreshBatteries();
    render();
    return res;
  }

  function draftChanged() {
    st.draft.clearance = undefined;
    st.planResult = null;
    st.message = "";
  }

  function onClick(ev) {
    const t = ev?.target;
    const btn = t && typeof t.closest === "function" ? t.closest("button") : null;
    if (!btn || (typeof container.contains === "function" && !container.contains(btn))) return;
    const d = btn.dataset || {};
    if (d.fzType || d.fzTriggerMode || d.fzRegime || d.fzIntensity || d.fzBattery) draftChanged();
    if (d.fzType) { st.draft.type = d.fzType; return render(); }
    if (d.fzTriggerMode) { st.draft.triggerMode = d.fzTriggerMode; return render(); }
    if (d.fzRegime) { st.draft.regime = st.draft.regime === d.fzRegime ? null : d.fzRegime; return render(); }
    if (d.fzIntensity) { st.draft.intensity = d.fzIntensity; return render(); }
    if (d.fzBattery) {
      const ids = new Set(st.draft.batteryIds || []);
      if (ids.has(d.fzBattery)) ids.delete(d.fzBattery); else ids.add(d.fzBattery);
      st.draft.batteryIds = [...ids];
      return render();
    }
    if (d.fzTrigger) { const r = callSafe(deps.triggerFireZone, stateOf(), d.fzTrigger, { side: side() }); st.message = r && r.ok === false ? (r.reason || "Огонь не открыт") : "Огонь по зоне открыт"; options.onChange?.(r); return render(); }
    if (d.fzCancel) { const r = callSafe(deps.cancelFireZone, stateOf(), d.fzCancel, { side: side() }); st.message = r && r.ok === false ? (r.reason || "Зона не отменена") : "Зона отменена"; options.onChange?.(r); return render(); }
    if (d.fzAction === "pickGeometry") { options.onPickGeometry?.(st.draft.type); return; }
    if (d.fzAction === "plan") return plan(false);
    if (d.fzAction === "confirmClearance") return plan(true);
  }

  function onChange(ev) {
    const el = ev?.target;
    if (!el?.dataset || el.dataset.fzTot === undefined) return;
    const n = Number(el.value);
    st.draft.totTurn = String(el.value ?? "").trim() !== "" && Number.isFinite(n) ? Math.max(0, Math.round(n)) : null;
    draftChanged();
    render();
  }

  container.addEventListener?.("click", onClick);
  container.addEventListener?.("change", onChange);
  refreshBatteries();
  render();

  return {
    render,
    plan,
    setGeometry(geom = {}) {
      if (Array.isArray(geom.vertices)) st.draft.vertices = geom.vertices;
      if (Array.isArray(geom.lines)) st.draft.lines = geom.lines;
      st.draft.clearance = undefined;
      st.planResult = null;
      return render();
    },
    getDraft: () => ({ ...st.draft }),
    getSpec: () => spec(false),
    destroy() {
      container.removeEventListener?.("click", onClick);
      container.removeEventListener?.("change", onChange);
    },
  };
}
