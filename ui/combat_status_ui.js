// ui/combat_status_ui.js — статус огня и остановки отряда в карточке и итог хода.
// Показывает только то, что вернул движок: getUnitCombatStatus(state, unitId) и buildTurnSummary(state, report, side).
// Причины в интерфейсе не вычисляются. Модуль не зависит от основного приложения.

export const COMBAT_STATUS_UI_VERSION = "1.0.0";

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export const FIRE_MODE_RU = Object.freeze({
  auto: "авто",
  off: "выключен",
  commanded: "по приказу",
});

export const UNIT_STATUS_RU = Object.freeze({
  no_comms: "нет связи",
  no_ammo: "нет БК",
  halted: "остановлен",
  no_fire: "не ведёт огонь",
});

export const VEHICLE_COMPONENT_RU = Object.freeze({
  optics: "оптика",
  weapons: "вооружение",
  mobility: "ход",
  comms: "связь",
});

export const VEHICLE_COMPONENT_STATUS_RU = Object.freeze({
  ok: "исправно",
  damaged: "повреждено",
  destroyed: "выведено",
});

export const BATTERY_POSTURE_RU = Object.freeze({
  deployed: "Развёрнута",
  stowing: "Сворачивается",
  stowed: "Свёрнута",
  deploying: "Разворачивается",
});

export const MOUNT_STATUS_RU = Object.freeze({
  mounted: "По машинам",
  dismounted: "Спешились",
});

function normalizeMountControl(mc) {
  if (!mc || typeof mc !== "object" || mc.hasVehicle !== true) return null;
  const dismounted = mc.dismounted === true || mc.status === "dismounted";
  const status = dismounted ? "dismounted" : "mounted";
  return {
    hasVehicle: true,
    dismounted,
    status,
    statusRu: str(mc.statusRu) || MOUNT_STATUS_RU[status],
    canMount: mc.canMount !== false,
    canDismount: mc.canDismount !== false,
  };
}

function normalizeBatteryControl(bc) {
  if (!bc || typeof bc !== "object" || !bc.batteryId) return null;
  const posture = BATTERY_POSTURE_RU[bc.posture] ? bc.posture : "deployed";
  return {
    batteryId: String(bc.batteryId),
    nameRu: str(bc.nameRu) || String(bc.batteryId),
    posture,
    postureRu: BATTERY_POSTURE_RU[posture],
    postureReadyTurn: isNum(bc.postureReadyTurn) ? bc.postureReadyTurn : null,
    autoDisplace: bc.autoDisplace === true,
    displaceMin: isNum(bc.displaceMin) ? bc.displaceMin : 0,
    marchMin: isNum(bc.marchMin) ? bc.marchMin : 0,
    emplaceMin: isNum(bc.emplaceMin) ? bc.emplaceMin : 0,
  };
}

function normalizeVehicleComponents(vc) {
  if (!vc || typeof vc !== "object") return null;
  const order = ["optics", "weapons", "mobility", "comms"];
  const items = [];
  for (const key of order) {
    const raw = vc[key] ?? vc.components?.[key]?.status ?? null;
    if (typeof raw !== "string" || !VEHICLE_COMPONENT_STATUS_RU[raw]) continue;
    items.push({ key, labelRu: VEHICLE_COMPONENT_RU[key], status: raw, statusRu: VEHICLE_COMPONENT_STATUS_RU[raw] });
  }
  const missionKill = vc.missionKill === true;
  if (!items.length && !missionKill) return null;
  const damaged = items.filter((i) => i.status !== "ok");
  return { items, damaged, missionKill, hasDamage: damaged.length > 0 || missionKill };
}

function isNum(v) { return typeof v === "number" && Number.isFinite(v); }
function str(v) { return typeof v === "string" && v.trim() ? v : null; }

/**
 * Модель блока статуса отряда.
 * status — результат getUnitCombatStatus; null, если движок его не дал.
 */
export function buildUnitCombatStatusModel(status) {
  if (!status || typeof status !== "object") {
    return { available: false, unitId: null };
  }
  const fire = status.fire && typeof status.fire === "object" ? status.fire : {};
  const mode = typeof fire.mode === "string" ? fire.mode : null;
  const st = typeof status.status === "string" && UNIT_STATUS_RU[status.status] ? status.status : null;
  return {
    available: true,
    unitId: status.unitId ?? null,
    fireMode: mode,
    fireModeRu: mode ? (FIRE_MODE_RU[mode] || mode) : "—",
    canFire: typeof fire.canFire === "boolean" ? fire.canFire : null,
    fireReason: str(fire.reason),
    fireReasonRu: str(fire.reasonRu),
    halted: status.halted === true,
    haltReasonRu: str(status.haltReasonRu),
    noAmmo: status.noAmmo === true,
    noComms: status.noComms === true,
    status: st,
    statusRu: str(status.statusRu) || (st ? UNIT_STATUS_RU[st] : null),
    suppression: isNum(status.suppression) ? status.suppression : null,
    suppressionThreshold: isNum(status.suppressionThreshold) ? status.suppressionThreshold : null,
    // Реакция на контакт есть только у марша (fast); null — подразделение не на марше.
    marchContactReaction: status.marchContactReaction === "breakthrough" || status.marchContactReaction === "engage"
      ? status.marchContactReaction
      : null,
    vehicleComponents: normalizeVehicleComponents(status.vehicleComponents),
    batteryControl: normalizeBatteryControl(status.batteryControl),
    mountControl: normalizeMountControl(status.mountControl),
  };
}

export const MARCH_CONTACT_REACTION_RU = Object.freeze({
  breakthrough: "Прорываться",
  engage: "Вступить в бой",
});

function marchReactionOf(value) {
  return value === "breakthrough" || value === "engage" ? value : null;
}

/** Подпись выбранной реакции на контакт для марша или null, если подразделение не на марше. */
export function marchContactReactionLabelRu(value) {
  const v = marchReactionOf(value);
  return v ? MARCH_CONTACT_REACTION_RU[v] : null;
}

/**
 * Текст подсказки маршрута марша с выбранной реакцией на контакт.
 * baseText — текущий текст подсказки (например, из formatManeuverPrompt); reaction — marchContactReaction статуса.
 * Если реакция null (не марш), возвращается исходный текст без добавления.
 */
export function formatMarchRouteHint(baseText, reaction) {
  const base = typeof baseText === "string" ? baseText.trim() : "";
  const label = marchContactReactionLabelRu(reaction);
  if (!label) return base;
  const tail = "при контакте: " + label;
  return base ? base + " · " + tail : tail.charAt(0).toUpperCase() + tail.slice(1);
}

/** Подсказка маршрута для подразделения: берёт marchContactReaction из getUnitCombatStatus. */
export function marchRouteHintForUnit(deps = {}, state, unitId, baseText = "", options = {}) {
  if (options && typeof options.maneuverMode === "string" && options.maneuverMode !== "fast") return formatMarchRouteHint(baseText, null);
  let reaction = null;
  if (typeof deps.getUnitCombatStatus === "function" && unitId) {
    let status = null;
    try { status = deps.getUnitCombatStatus(state, unitId); } catch { status = null; }
    reaction = status && typeof status === "object" ? status.marchContactReaction : null;
  }
  // Подсказка манёвра показывается до появления маршрута, когда статус ещё не даёт реакцию:
  // для марша (fast) действует значение контракта по умолчанию — breakthrough.
  if (reaction !== "breakthrough" && reaction !== "engage" && options && options.maneuverMode === "fast") reaction = "breakthrough";
  return formatMarchRouteHint(baseText, reaction);
}

function renderMarchReactionHtml(m, compact) {
  if (!m.marchContactReaction) return "";
  const p = [];
  p.push('<div class="chu-march-reaction' + (compact ? " chu-march-reaction-compact" : "") + '" data-march-reaction="' + escapeHtml(m.marchContactReaction) + '"'
    + (m.unitId != null ? ' data-march-unit="' + escapeHtml(m.unitId) + '"' : "") + ' role="group" aria-label="Реакция на контакт при марше">');
  p.push('<span class="chu-march-reaction-title">При контакте:</span>');
  for (const value of ["breakthrough", "engage"]) {
    const on = m.marchContactReaction === value;
    p.push('<button type="button" class="chu-btn chu-march-reaction-btn' + (on ? " is-active" : "") + '" data-march-reaction-set="' + value + '"'
      + (m.unitId != null ? ' data-march-unit="' + escapeHtml(m.unitId) + '"' : "")
      + ' aria-pressed="' + (on ? "true" : "false") + '">' + escapeHtml(MARCH_CONTACT_REACTION_RU[value]) + "</button>");
  }
  p.push("</div>");
  return p.join("");
}

function fireReasonTextRu(m) {
  const text = m.fireReasonRu;
  if (!text) return null;
  if (m.fireReason === "roe" && !/roe|правил[ао]?\s+(открытия|ведения)\s+огня/i.test(text)) return "ROE: " + text;
  return text;
}

/**
 * HTML блока статуса для одного из двух существующих видов карточки.
 * view: "compact" — свёрнутая карточка (.tt-peek); "expanded" — развёрнутая (.tt-detail-grid).
 */
export function renderUnitCombatStatusHtml(model, view = "expanded") {
  const m = model || { available: false };
  if (!m.available) return "";
  const compact = view === "compact";
  const p = [];
  p.push('<div class="chu-status' + (compact ? " chu-status-compact" : "") + '" data-combat-status="' + (compact ? "compact" : "expanded") + '"'
    + (m.status ? ' data-status="' + escapeHtml(m.status) + '"' : "") + ">");
  // Движок кладёт причину остановки в statusRu — на бейдже короткая подпись, причина ниже отдельной строкой.
  const badgeRu = m.status === "halted" && m.statusRu && m.statusRu === m.haltReasonRu ? UNIT_STATUS_RU.halted : m.statusRu;
  if (badgeRu) p.push('<span class="chu-status-badge" data-status="' + escapeHtml(m.status || "") + '">' + escapeHtml(badgeRu) + "</span>");
  p.push('<span class="chu-status-line" data-fire-mode="' + escapeHtml(m.fireMode || "") + '">Огонь: <b>' + escapeHtml(m.fireModeRu) + "</b></span>");
  // «нет обнаруженной цели» движок не считает статусом — в карточке это не отказ от огня.
  const fireText = m.canFire !== true && m.fireReason !== "no_target" ? fireReasonTextRu(m) : null;
  if (fireText) p.push('<span class="chu-status-line" data-fire-reason="' + escapeHtml(m.fireReason || "") + '">Не ведёт огонь: ' + escapeHtml(fireText) + "</span>");
  if (m.halted || m.haltReasonRu) p.push('<span class="chu-status-line" data-halt="' + (m.halted ? "1" : "0") + '">Остановка: ' + escapeHtml(m.haltReasonRu || "причина не указана") + "</span>");
  if (!compact && m.suppression !== null) {
    p.push('<span class="chu-status-line" data-suppression="' + escapeHtml(m.suppression) + '">Подавление: ' + Math.round(m.suppression)
      + (m.suppressionThreshold !== null ? " (порог " + Math.round(m.suppressionThreshold) + ")" : "") + "</span>");
  }
  if (m.vehicleComponents && m.vehicleComponents.hasDamage) {
    const parts = m.vehicleComponents.damaged.map((d) => escapeHtml(d.labelRu + ": " + d.statusRu));
    if (m.vehicleComponents.missionKill) parts.push("потеря боеспособности");
    p.push('<span class="chu-status-line" data-vehicle-components="1">Узлы техники: ' + parts.join(", ") + "</span>");
  }
  if (!compact && m.batteryControl) {
    const bc = m.batteryControl;
    const tail = bc.postureReadyTurn !== null ? " до хода " + bc.postureReadyTurn : "";
    const stowDisabled = bc.posture === "stowed" || bc.posture === "stowing";
    const deployDisabled = bc.posture === "deployed" || bc.posture === "deploying";
    p.push('<div class="chu-battery-controls" data-card-battery="' + escapeHtml(bc.batteryId) + '" data-battery-posture="' + escapeHtml(bc.posture) + '" style="margin-top:6px;padding:6px;border:1px solid rgba(148,163,184,0.28);border-radius:6px;display:flex;flex-direction:column;gap:4px">'
      + '<span class="chu-status-line">Батарея: <b>' + escapeHtml(bc.postureRu + tail) + "</b> · свор. " + bc.displaceMin + " мин · разв. " + bc.emplaceMin + " мин</span>"
      + '<div style="display:flex;flex-wrap:wrap;gap:6px">'
      + '<button type="button" class="chu-btn' + (bc.autoDisplace ? " is-active" : "") + '" data-battery-action="toggleAutoDisplace" data-battery-id="' + escapeHtml(bc.batteryId) + '" data-battery-auto="' + (bc.autoDisplace ? "1" : "0") + '" aria-pressed="' + (bc.autoDisplace ? "true" : "false") + '" style="min-height:36px">'
      + "Автосмена: " + (bc.autoDisplace ? "ВКЛ" : "ВЫКЛ") + " (" + bc.displaceMin + "/" + bc.emplaceMin + " мин)</button>"
      + '<button type="button" class="chu-btn" data-battery-action="stowBattery" data-battery-id="' + escapeHtml(bc.batteryId) + '"' + (stowDisabled ? " disabled" : "") + ' style="min-height:36px">'
      + "Свернуть (" + bc.displaceMin + " мин)</button>"
      + '<button type="button" class="chu-btn" data-battery-action="deployBattery" data-battery-id="' + escapeHtml(bc.batteryId) + '"' + (deployDisabled ? " disabled" : "") + ' style="min-height:36px">'
      + "Развернуть (" + bc.emplaceMin + " мин)</button>"
      + '<button type="button" class="chu-btn" data-battery-action="relocateBattery" data-battery-id="' + escapeHtml(bc.batteryId) + '" style="min-height:36px">Сменить позицию</button>'
      + "</div></div>");
  }
  if (m.mountControl) {
    const mc = m.mountControl;
    const nextAction = mc.dismounted ? "mount" : "dismount";
    const btnLabel = mc.dismounted ? "По машинам" : "Спешиться";
    const btnDisabled = nextAction === "mount" ? !mc.canMount : !mc.canDismount;
    p.push('<div class="chu-mount-control' + (compact ? " chu-mount-control-compact" : "") + '" data-mount-status="' + escapeHtml(mc.status) + '"'
      + (m.unitId != null ? ' data-mount-unit="' + escapeHtml(m.unitId) + '"' : "")
      + ' style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:4px">'
      + '<span class="chu-status-line">Погрузка: <b>' + escapeHtml(mc.statusRu) + "</b></span>"
      + '<button type="button" class="chu-btn" data-mount-action="' + nextAction + '"'
      + (m.unitId != null ? ' data-mount-unit="' + escapeHtml(m.unitId) + '"' : "")
      + (btnDisabled ? " disabled" : "")
      + ' style="min-height:36px">' + escapeHtml(btnLabel) + "</button></div>");
  }
  p.push(renderMarchReactionHtml(m, compact));
  p.push("</div>");
  return p.join("");
}

/**
 * Обработчик выбора реакции на контакт внутри контейнера карточки.
 * Делегирует клики по [data-march-reaction-set]. Возвращает функцию отключения.
 * deps.setMarchContactReaction(state, unitId, value); deps.getState() или options.state.
 * После успешной смены вызывается options.onChange(result, value, unitId).
 */
export function bindMarchContactReaction(container, deps = {}, options = {}) {
  if (!container || typeof container.addEventListener !== "function") throw new TypeError("bindMarchContactReaction: нужен контейнер");
  const stateOf = () => (typeof deps.getState === "function" ? deps.getState() : (options.state ?? deps.state));
  const onClick = (event) => {
    const btn = event.target && typeof event.target.closest === "function" ? event.target.closest("[data-march-reaction-set]") : null;
    if (!btn || (typeof container.contains === "function" && !container.contains(btn))) return;
    const value = marchReactionOf(btn.getAttribute("data-march-reaction-set"));
    if (!value) return;
    const holder = btn.getAttribute("data-march-unit") != null ? btn : btn.closest("[data-march-unit]");
    const unitId = options.unitId ?? (holder ? holder.getAttribute("data-march-unit") : null);
    if (!unitId || typeof deps.setMarchContactReaction !== "function") return;
    if (typeof event.preventDefault === "function") event.preventDefault();
    if (typeof event.stopPropagation === "function") event.stopPropagation();
    let result = null;
    try { result = deps.setMarchContactReaction(stateOf(), unitId, value); } catch (err) { result = { ok: false, error: String(err && err.message || err) }; }
    if (typeof options.onChange === "function") options.onChange(result, value, unitId);
  };
  container.addEventListener("click", onClick);
  return () => container.removeEventListener?.("click", onClick);
}

/**
 * Монтирует блок статуса (с выбором реакции на контакт для марша) в контейнер карточки.
 * update(unitId?) перерисовывает из getUnitCombatStatus. Возвращает { update, getModel, unmount }.
 */
export function mountUnitCombatStatus(container, deps = {}, options = {}) {
  if (!container) throw new TypeError("mountUnitCombatStatus: нужен контейнер");
  const stateOf = () => (typeof deps.getState === "function" ? deps.getState() : (options.state ?? deps.state));
  let unitId = options.unitId ?? null;
  let model = buildUnitCombatStatusModel(null);
  const view = options.view === "compact" ? "compact" : "expanded";

  function update(nextUnitId = unitId) {
    unitId = nextUnitId ?? null;
    let status = null;
    if (unitId && typeof deps.getUnitCombatStatus === "function") {
      try { status = deps.getUnitCombatStatus(stateOf(), unitId); } catch { status = null; }
    }
    model = buildUnitCombatStatusModel(status);
    if (model.available && model.unitId == null && unitId) model.unitId = unitId;
    container.innerHTML = renderUnitCombatStatusHtml(model, view);
    return model;
  }

  const unbind = bindMarchContactReaction(container, deps, {
    get state() { return stateOf(); },
    get unitId() { return unitId; },
    onChange(result, value, id) {
      update(id);
      if (typeof options.onChange === "function") options.onChange(result, value, id);
    },
  });
  const onBatteryClick = (event) => {
    const btn = event.target && typeof event.target.closest === "function" ? event.target.closest("[data-battery-action]") : null;
    if (!btn || (typeof container.contains === "function" && !container.contains(btn))) return;
    const action = btn.getAttribute("data-battery-action");
    const batteryId = btn.getAttribute("data-battery-id");
    if (!action || !batteryId) return;
    if (typeof event.preventDefault === "function") event.preventDefault();
    if (typeof event.stopPropagation === "function") event.stopPropagation();
    let result = null;
    try {
      if (action === "toggleAutoDisplace" && typeof deps.setBatteryAutoDisplace === "function") {
        const curOn = btn.getAttribute("data-battery-auto") === "1";
        result = deps.setBatteryAutoDisplace(stateOf(), batteryId, !curOn);
      } else if (action === "stowBattery" && typeof deps.stowBattery === "function") {
        result = deps.stowBattery(stateOf(), batteryId);
      } else if (action === "deployBattery" && typeof deps.deployBattery === "function") {
        result = deps.deployBattery(stateOf(), batteryId);
      } else if (action === "relocateBattery" && typeof deps.onRelocateBattery === "function") {
        result = deps.onRelocateBattery(stateOf(), batteryId, unitId);
      }
    } catch (err) {
      result = { ok: false, error: String(err && err.message || err) };
    }
    update(unitId);
    if (typeof options.onChange === "function") options.onChange(result, action, unitId);
  };
  const onMountClick = (event) => {
    const btn = event.target && typeof event.target.closest === "function" ? event.target.closest("[data-mount-action]") : null;
    if (!btn || (typeof container.contains === "function" && !container.contains(btn))) return;
    const mode = btn.getAttribute("data-mount-action");
    const targetUnitId = btn.getAttribute("data-mount-unit") || unitId;
    if ((mode !== "mount" && mode !== "dismount") || !targetUnitId || typeof deps.setUnitMountState !== "function") return;
    if (typeof event.preventDefault === "function") event.preventDefault();
    if (typeof event.stopPropagation === "function") event.stopPropagation();
    let result = null;
    try {
      result = deps.setUnitMountState(stateOf(), targetUnitId, mode);
    } catch (err) {
      result = { ok: false, error: String(err && err.message || err) };
    }
    update(unitId);
    if (typeof options.onChange === "function") options.onChange(result, mode, targetUnitId);
  };
  container.addEventListener?.("click", onBatteryClick);
  container.addEventListener?.("click", onMountClick);
  update(unitId);
  return {
    update,
    getModel: () => model,
    unmount() {
      unbind();
      container.removeEventListener?.("click", onBatteryClick);
      container.removeEventListener?.("click", onMountClick);
      container.innerHTML = "";
    },
  };
}

/** Удобная обёртка: вызывает getUnitCombatStatus и возвращает HTML для вида карточки. */
export function renderUnitCombatStatusForCard(deps = {}, state, unitId, view = "expanded") {
  if (typeof deps.getUnitCombatStatus !== "function" || !unitId) return "";
  let status = null;
  try { status = deps.getUnitCombatStatus(state, unitId); } catch { status = null; }
  return renderUnitCombatStatusHtml(buildUnitCombatStatusModel(status), view);
}

function ownRow(r) {
  const meta = [];
  if (isNum(r.movedM)) meta.push("пройдено " + Math.round(r.movedM) + " м");
  if (isNum(r.ammoSpent)) meta.push("расход БК " + Math.round(r.ammoSpent));
  if (isNum(r.wounded) && r.wounded > 0) meta.push("ранено " + r.wounded);
  if (isNum(r.kia) && r.kia > 0) meta.push("погибло " + r.kia);
  if (isNum(r.suppression)) meta.push("подавление " + Math.round(r.suppression));
  return {
    unitId: r.unitId ?? null,
    nameRu: r.nameRu || r.unitId || "",
    textRu: str(r.textRu) || "",
    haltReasonRu: str(r.haltReasonRu),
    fireReasonRu: str(r.fireReasonRu),
    metaRu: meta.join(" · "),
  };
}

function enemyRow(r) {
  return {
    contactId: r.contactId ?? null,
    labelRu: r.labelRu || r.contactId || "Контакт",
    contactLevel: r.contactLevel ?? null,
    bdaRu: str(r.bdaRu),
    textRu: str(r.textRu) || "",
  };
}

/** Модель итога хода: свои строки из own, противник только из enemy. */
export function buildTurnSummaryModel(summary) {
  const s = summary && typeof summary === "object" ? summary : {};
  return {
    turn: isNum(s.turn) ? s.turn : null,
    own: (Array.isArray(s.own) ? s.own : []).filter(Boolean).map(ownRow),
    enemy: (Array.isArray(s.enemy) ? s.enemy : []).filter(Boolean).map(enemyRow),
  };
}

/** Если строка движка начинается с имени, возвращает остаток строки (после имени), иначе null. */
function engineLineRest(textRu, nameRu) {
  if (!textRu || !nameRu) return null;
  if (!textRu.startsWith(nameRu)) return null;
  const rest = textRu.slice(nameRu.length);
  if (rest && !/^[\s:;,.—-]/.test(rest)) return null;
  return rest;
}

export function renderTurnSummaryHtml(model, opts = {}) {
  const m = model || { turn: null, own: [], enemy: [] };
  const open = opts.open === true;
  const p = [];
  p.push('<details class="chu-turn-summary" data-turn-summary="' + (m.turn ?? "") + '"' + (open ? " open" : "") + ">");
  p.push("<summary>Итог хода" + (m.turn !== null ? " " + escapeHtml(m.turn) : "") + " · своих: " + m.own.length + " · контактов: " + m.enemy.length + "</summary>");
  p.push('<div class="chu-turn-summary-body">');
  p.push('<div class="chu-turn-group">Свои подразделения</div>');
  if (!m.own.length) p.push('<div class="chu-turn-empty">Нет данных</div>');
  for (const r of m.own) {
    const inline = engineLineRest(r.textRu, r.nameRu);
    if (inline !== null) {
      // Строка движка уже содержит имя и все факты: имя жирным, остальное следом, без повторов.
      p.push('<div class="chu-turn-row" data-turn-unit="' + escapeHtml(r.unitId ?? "") + '" data-turn-engine-line="1"><strong>' + escapeHtml(r.nameRu) + "</strong>" + escapeHtml(inline) + "</div>");
      continue;
    }
    p.push('<div class="chu-turn-row" data-turn-unit="' + escapeHtml(r.unitId ?? "") + '"><strong>' + escapeHtml(r.nameRu) + "</strong>");
    if (r.textRu) p.push("<div>" + escapeHtml(r.textRu) + "</div>");
    if (r.haltReasonRu) p.push('<div class="chu-turn-meta">Остановка: ' + escapeHtml(r.haltReasonRu) + "</div>");
    if (r.fireReasonRu) p.push('<div class="chu-turn-meta">Огонь: ' + escapeHtml(r.fireReasonRu) + "</div>");
    if (r.metaRu) p.push('<div class="chu-turn-meta">' + escapeHtml(r.metaRu) + "</div>");
    p.push("</div>");
  }
  p.push('<div class="chu-turn-group">Противник (по данным разведки)</div>');
  if (!m.enemy.length) p.push('<div class="chu-turn-empty">Контактов нет</div>');
  for (const r of m.enemy) {
    const inline = engineLineRest(r.textRu, r.labelRu);
    if (inline !== null) {
      p.push('<div class="chu-turn-row" data-turn-contact="' + escapeHtml(r.contactId ?? "") + '" data-turn-engine-line="1"><strong>' + escapeHtml(r.labelRu) + "</strong>" + escapeHtml(inline));
      if (r.bdaRu && !r.textRu.includes(r.bdaRu)) p.push('<div class="chu-turn-meta">Оценка поражений: ' + escapeHtml(r.bdaRu) + "</div>");
      p.push("</div>");
      continue;
    }
    p.push('<div class="chu-turn-row" data-turn-contact="' + escapeHtml(r.contactId ?? "") + '"><strong>' + escapeHtml(r.labelRu) + "</strong>");
    if (r.textRu) p.push("<div>" + escapeHtml(r.textRu) + "</div>");
    if (r.bdaRu) p.push('<div class="chu-turn-meta">Оценка поражений: ' + escapeHtml(r.bdaRu) + "</div>");
    p.push("</div>");
  }
  p.push("</div></details>");
  return p.join("");
}

/**
 * Подключает панель итога хода. update(report) пересчитывает через buildTurnSummary и сохраняет раскрытие.
 */
export function mountTurnSummary(container, deps = {}, options = {}) {
  if (!container) throw new TypeError("mountTurnSummary: нужен контейнер");
  const stateOf = () => (typeof deps.getState === "function" ? deps.getState() : (options.state ?? deps.state));
  let lastReport = options.report ?? null;
  let model = buildTurnSummaryModel(null);

  function isOpen() {
    const d = container.querySelector?.("details.chu-turn-summary");
    return d ? Boolean(d.open) : options.open === true;
  }

  function update(report = lastReport) {
    lastReport = report;
    const state = stateOf();
    const side = options.side ?? deps.side ?? state?.playerSide ?? "zsu";
    let summary = null;
    if (typeof deps.buildTurnSummary === "function") {
      try { summary = deps.buildTurnSummary(state, report, side); } catch { summary = null; }
    }
    model = buildTurnSummaryModel(summary);
    container.innerHTML = renderTurnSummaryHtml(model, { open: isOpen() });
    return model;
  }

  update(lastReport);
  return { update, getModel: () => model };
}
