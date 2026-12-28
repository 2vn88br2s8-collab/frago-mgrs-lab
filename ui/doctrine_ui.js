// ui/doctrine_ui.js — разделы доктрины стороны и отряда для HUD боевой модели.
// Чистые функции модели + отрисовка HTML + обработка событий на контейнере.
// Зависимости передаются снаружи (контракт общего плана):
//   getEffectiveUnitDoctrine(state, unitId) → { effective, sourceLevel }
//   setSideDoctrine(state, side, patch), setUnitDoctrine(state, unitId, patch)
//   clearUnitDoctrine(state, unitId, field)
//   getSideDoctrine(state, side) → { effective, sourceLevel }  (необязательная; иначе берётся options.view)
// Модуль не зависит от основного приложения.

import {
  resolveEffectiveDoctrine,
  WRA_RULE_FIELDS,
  ROE_MODES,
  OPPORTUNITY_TARGET_MODES,
  TARGET_CLASSES,
  WRA_WEAPON_TYPES,
  TARGETING_PRIORITY_PRESETS,
  DEFAULT_DOCTRINE,
} from "../src/doctrine_roe_wra.js";

export const DOCTRINE_UI_VERSION = "1.0.0";

export const DOCTRINE_LEVEL_LABEL_RU = Object.freeze({
  default: "по умолчанию",
  side: "сторона",
  echelon: "эшелон",
  platoon: "взвод",
  unit: "отряд",
});

const EMCON_TOGGLES = Object.freeze([
  Object.freeze({ key: "radio", labelRu: "Радиосвязь", onRu: "вкл", offRu: "радиотишина" }),
  Object.freeze({ key: "radar", labelRu: "РЛС", onRu: "вкл", offRu: "выкл" }),
  Object.freeze({ key: "ew", labelRu: "РЭБ", onRu: "активна", offRu: "выкл" }),
  Object.freeze({ key: "radarIntermittent", labelRu: "Прерывистая работа РЛС", onRu: "вкл", offRu: "выкл" }),
  Object.freeze({ key: "breakEmconUnderFire", labelRu: "Авто-снятие EMCON под огнём", onRu: "да", offRu: "нет" }),
]);

const WRA_NUM_FIELDS = Object.freeze([
  Object.freeze({ key: "maxSalvoPerTarget", labelRu: "Выстрелов на цель" }),
  Object.freeze({ key: "maxEngageRangeM", labelRu: "Макс. дальность, м" }),
  Object.freeze({ key: "selfDefenceRangeM", labelRu: "Самооборона, м" }),
]);

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function levelRu(level) {
  return DOCTRINE_LEVEL_LABEL_RU[level] || (level ? String(level) : DOCTRINE_LEVEL_LABEL_RU.default);
}

function entries(dict) {
  return Object.keys(dict).map((k) => dict[k]);
}

/** Преобразует путь поля ("roe", "emcon.radio", "wra.atgm.tank.allowed") в patch-объект. */
export function doctrinePatchFromField(field, value) {
  const parts = String(field || "").split(".").filter(Boolean);
  if (!parts.length) return {};
  const root = {};
  let cur = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
  return root;
}

function normalizeView(view) {
  const v = view && typeof view === "object" ? view : {};
  const effective = v.effective && typeof v.effective === "object" ? v.effective : (v.roe !== undefined ? v : DEFAULT_DOCTRINE);
  const sourceLevel = v.sourceLevel && typeof v.sourceLevel === "object" ? v.sourceLevel : {};
  return { effective: { ...DEFAULT_DOCTRINE, ...effective }, sourceLevel };
}

function choice(id, labelRu, active) {
  return { id, labelRu, active: Boolean(active) };
}

/**
 * Модель раздела доктрины.
 * scope: "side" | "unit"; view: { effective, sourceLevel }; ui: { wraWeapon, wraOpen, message, error }
 */
export function buildDoctrineModel(scope, view, ui = {}) {
  const { effective, sourceLevel } = normalizeView(view);
  const isUnit = scope === "unit";
  const src = (key) => sourceLevel[key] ?? "default";
  const roe = entries(ROE_MODES).map((m) => choice(m.id, m.shortRu || m.labelRu, effective.roe === m.id));
  const opportunity = entries(OPPORTUNITY_TARGET_MODES).map((m) => choice(m.id, m.labelRu, effective.opportunityTargets === m.id));
  const priority = entries(TARGETING_PRIORITY_PRESETS).map((m) => choice(m.id, m.labelRu, effective.targetingPriority === m.id));
  const emcon = EMCON_TOGGLES.map((t) => {
    const on = Boolean(effective.emcon?.[t.key]);
    const level = sourceLevel.emcon?.[t.key] ?? "default";
    return {
      key: t.key,
      field: "emcon." + t.key,
      labelRu: t.labelRu,
      on,
      stateRu: on ? t.onRu : t.offRu,
      sourceLevel: level,
      sourceRu: levelRu(level),
      overridden: isUnit && level === "unit",
    };
  });
  const weapons = entries(WRA_WEAPON_TYPES);
  const wraWeapon = weapons.some((w) => w.id === ui.wraWeapon) ? ui.wraWeapon : weapons[0].id;
  const classes = entries(TARGET_CLASSES).map((tc) => {
    const rule = effective.wra?.[wraWeapon]?.[tc.id] || {};
    const cellLevels = sourceLevel.wra?.[wraWeapon]?.[tc.id] || {};
    const level = cellLevels.allowed ?? "default";
    const anyUnitOverride = WRA_RULE_FIELDS.some((prop) => cellLevels[prop] === "unit");
    const openKey = wraWeapon + "." + tc.id;
    return {
      targetClass: tc.id,
      labelRu: tc.labelRu,
      allowed: rule.allowed !== false,
      maxSalvoPerTarget: Number.isFinite(rule.maxSalvoPerTarget) ? rule.maxSalvoPerTarget : null,
      maxEngageRangeM: Number.isFinite(rule.maxEngageRangeM) ? rule.maxEngageRangeM : null,
      selfDefenceRangeM: Number.isFinite(rule.selfDefenceRangeM) ? rule.selfDefenceRangeM : null,
      sourceLevel: level,
      sourceRu: levelRu(level),
      overridden: isUnit && anyUnitOverride,
      open: ui.wraOpen === openKey,
      openKey,
    };
  });
  return {
    scope: isUnit ? "unit" : "side",
    titleRu: isUnit ? "Доктрина отряда" : "Доктрина стороны",
    roe: { value: effective.roe, options: roe, sourceLevel: src("roe"), sourceRu: levelRu(src("roe")), overridden: isUnit && src("roe") === "unit" },
    engageAmbiguous: {
      value: Boolean(effective.engage_ambiguous),
      sourceLevel: src("engage_ambiguous"),
      sourceRu: levelRu(src("engage_ambiguous")),
      overridden: isUnit && src("engage_ambiguous") === "unit",
    },
    opportunity: { value: effective.opportunityTargets, options: opportunity, sourceLevel: src("opportunityTargets"), sourceRu: levelRu(src("opportunityTargets")), overridden: isUnit && src("opportunityTargets") === "unit" },
    priority: { value: effective.targetingPriority, options: priority, sourceLevel: src("targetingPriority"), sourceRu: levelRu(src("targetingPriority")), overridden: isUnit && src("targetingPriority") === "unit" },
    emcon,
    wra: {
      weapon: wraWeapon,
      weapons: weapons.map((w) => choice(w.id, w.labelRu, w.id === wraWeapon)),
      classes,
    },
    message: ui.message ? String(ui.message) : "",
    error: Boolean(ui.error),
  };
}

export function buildSideDoctrineModel(view, ui = {}) { return buildDoctrineModel("side", view, ui); }
export function buildUnitDoctrineModel(view, ui = {}) { return buildDoctrineModel("unit", view, ui); }

function sourceHtml(row, field, isUnit) {
  if (!isUnit) return "";
  const inherit = row.overridden
    ? '<button type="button" class="chu-btn chu-inherit" data-doc-clear="' + escapeHtml(field) + '">Наследовать</button>'
    : "";
  return '<span class="chu-source" data-doc-source="' + escapeHtml(row.sourceLevel) + '">источник: ' + escapeHtml(row.sourceRu) + "</span>" + inherit;
}

function segHtml(attr, options) {
  return '<div class="chu-seg" role="radiogroup">' + options.map((o) =>
    '<button type="button" class="chu-seg-btn' + (o.active ? " is-active" : "") + '" role="radio" aria-checked="' + (o.active ? "true" : "false") + '" ' + attr + '="' + escapeHtml(o.id) + '">' + escapeHtml(o.labelRu) + "</button>").join("") + "</div>";
}

export function renderDoctrineHtml(model) {
  const m = model;
  const isUnit = m.scope === "unit";
  const parts = [];
  parts.push('<section class="chu-panel chu-doctrine" data-doc-scope="' + m.scope + '">');
  parts.push('<h3 class="chu-title">' + escapeHtml(m.titleRu) + "</h3>");
  parts.push('<div class="chu-row"><div class="chu-label">Правила открытия огня (ROE)</div>' + segHtml("data-doc-roe", m.roe.options) + sourceHtml(m.roe, "roe", isUnit) + "</div>");
  parts.push('<div class="chu-row"><div class="chu-label">Огонь по неопознанным контактам</div>'
    + '<button type="button" class="chu-btn chu-toggle' + (m.engageAmbiguous.value ? " is-active" : "") + '" aria-pressed="' + (m.engageAmbiguous.value ? "true" : "false") + '" data-doc-ambiguous="' + (m.engageAmbiguous.value ? "0" : "1") + '">'
    + (m.engageAmbiguous.value ? "Разрешён" : "Запрещён") + "</button>" + sourceHtml(m.engageAmbiguous, "engage_ambiguous", isUnit) + "</div>");
  parts.push('<div class="chu-row"><div class="chu-label">Попутные цели на марше</div>' + segHtml("data-doc-opportunity", m.opportunity.options) + sourceHtml(m.opportunity, "opportunityTargets", isUnit) + "</div>");
  parts.push('<div class="chu-row"><div class="chu-label">Приоритет целей</div>' + segHtml("data-doc-priority", m.priority.options) + sourceHtml(m.priority, "targetingPriority", isUnit) + "</div>");
  parts.push('<div class="chu-subtitle">EMCON</div>');
  for (const e of m.emcon) {
    parts.push('<div class="chu-row chu-row-inline"><div class="chu-label">' + escapeHtml(e.labelRu) + "</div>"
      + '<button type="button" class="chu-btn chu-toggle' + (e.on ? " is-active" : "") + '" aria-pressed="' + (e.on ? "true" : "false") + '" data-doc-emcon="' + escapeHtml(e.key) + '" data-doc-next="' + (e.on ? "0" : "1") + '">' + escapeHtml(e.stateRu) + "</button>"
      + sourceHtml(e, e.field, isUnit) + "</div>");
  }
  parts.push('<div class="chu-subtitle">Правила расхода боеприпасов (WRA)</div>');
  parts.push(segHtml("data-doc-wra-weapon", m.wra.weapons));
  parts.push('<div class="chu-wra-list">');
  for (const c of m.wra.classes) {
    const base = escapeHtml(m.wra.weapon) + "." + escapeHtml(c.targetClass);
    parts.push('<div class="chu-wra-item" data-doc-wra-class="' + escapeHtml(c.targetClass) + '">');
    parts.push('<div class="chu-row chu-row-inline"><div class="chu-label">' + escapeHtml(c.labelRu) + "</div>"
      + '<button type="button" class="chu-btn chu-toggle' + (c.allowed ? " is-active" : " is-denied") + '" aria-pressed="' + (c.allowed ? "true" : "false") + '" data-doc-wra-allowed="' + base + '" data-doc-next="' + (c.allowed ? "0" : "1") + '">' + (c.allowed ? "Разрешено" : "Запрещено") + "</button>"
      + '<button type="button" class="chu-btn" aria-expanded="' + (c.open ? "true" : "false") + '" data-doc-wra-open="' + escapeHtml(c.openKey) + '">' + (c.open ? "Свернуть" : "Подробно") + "</button>"
      + sourceHtml(c, "wra." + m.wra.weapon + "." + c.targetClass, isUnit) + "</div>");
    if (c.open) {
      parts.push('<div class="chu-wra-details">');
      for (const f of WRA_NUM_FIELDS) {
        const val = c[f.key];
        parts.push('<label class="chu-num"><span>' + escapeHtml(f.labelRu) + '</span><input class="chu-input" type="number" min="0" step="1" inputmode="numeric" value="' + (val === null ? "" : escapeHtml(val)) + '" data-doc-wra-num="wra.' + base + "." + f.key + '"></label>');
      }
      parts.push("</div>");
    }
    parts.push("</div>");
  }
  parts.push("</div>");
  if (m.message) parts.push('<div class="chu-msg' + (m.error ? " is-error" : "") + '" role="status" data-doc-message="1">' + escapeHtml(m.message) + "</div>");
  parts.push("</section>");
  return parts.join("");
}

export const renderSideDoctrineHtml = (model) => renderDoctrineHtml(model);
export const renderUnitDoctrineHtml = (model) => renderDoctrineHtml(model);

function resultMessage(res, okRu) {
  if (res && typeof res === "object" && res.ok === false) return { text: res.reasonRu || res.reason || res.error || "Изменение отклонено", error: true };
  return { text: okRu, error: false };
}

/**
 * Подключает раздел доктрины к контейнеру.
 * options: { scope: "side"|"unit", state | getState, side, unitId, view }
 */
export function mountDoctrineSection(container, deps = {}, options = {}) {
  if (!container) throw new TypeError("mountDoctrineSection: нужен контейнер");
  const scope = options.scope === "unit" ? "unit" : "side";
  const ui = { wraWeapon: null, wraOpen: null, message: "", error: false };
  const stateOf = () => (typeof deps.getState === "function" ? deps.getState() : (options.state ?? deps.state));

  function readView() {
    const state = stateOf();
    try {
      if (scope === "unit") {
        if (typeof deps.getEffectiveUnitDoctrine !== "function") return options.view ?? null;
        return deps.getEffectiveUnitDoctrine(state, options.unitId);
      }
      if (typeof deps.getSideDoctrine === "function") return deps.getSideDoctrine(state, options.side);
      if (typeof options.getView === "function") return options.getView();
      if (options.view != null) return options.view;
      // Без внешней функции чтения: эффективная доктрина стороны из state.doctrines,
      // чтобы изменение было видно сразу после setSideDoctrine.
      const node = state?.doctrines?.[options.side];
      return resolveEffectiveDoctrine(node && typeof node === "object" ? { side: node } : {});
    } catch (e) {
      ui.message = "Доктрина недоступна: " + (e?.message || e);
      ui.error = true;
      return null;
    }
  }

  function render() {
    const model = buildDoctrineModel(scope, readView(), ui);
    container.innerHTML = renderDoctrineHtml(model);
    return model;
  }

  function apply(field, value) {
    const state = stateOf();
    const patch = doctrinePatchFromField(field, value);
    let res;
    try {
      if (scope === "unit") res = deps.setUnitDoctrine?.(state, options.unitId, patch);
      else res = deps.setSideDoctrine?.(state, options.side, patch);
    } catch (e) {
      res = { ok: false, reason: e?.message || String(e) };
    }
    const msg = resultMessage(res, "Доктрина изменена");
    ui.message = msg.text;
    ui.error = msg.error;
    options.onChange?.(res);
    render();
    return res;
  }

  function clear(field) {
    if (scope !== "unit") return null;
    let res;
    try {
      res = deps.clearUnitDoctrine?.(stateOf(), options.unitId, field);
    } catch (e) {
      res = { ok: false, reason: e?.message || String(e) };
    }
    const msg = resultMessage(res, "Восстановлено наследование");
    ui.message = msg.text;
    ui.error = msg.error;
    options.onChange?.(res);
    render();
    return res;
  }

  function onClick(ev) {
    const t = ev?.target;
    const btn = t && typeof t.closest === "function" ? t.closest("button") : null;
    if (!btn || (typeof container.contains === "function" && !container.contains(btn))) return;
    const d = btn.dataset || {};
    if (d.docRoe) return apply("roe", d.docRoe);
    if (d.docOpportunity) return apply("opportunityTargets", d.docOpportunity);
    if (d.docPriority) return apply("targetingPriority", d.docPriority);
    if (d.docAmbiguous !== undefined) return apply("engage_ambiguous", d.docAmbiguous === "1");
    if (d.docEmcon) return apply("emcon." + d.docEmcon, d.docNext === "1");
    if (d.docWraAllowed) return apply("wra." + d.docWraAllowed + ".allowed", d.docNext === "1");
    if (d.docWraWeapon) { ui.wraWeapon = d.docWraWeapon; ui.wraOpen = null; render(); return; }
    if (d.docWraOpen) { ui.wraOpen = ui.wraOpen === d.docWraOpen ? null : d.docWraOpen; render(); return; }
    if (d.docClear) return clear(d.docClear);
  }

  function onChange(ev) {
    const el = ev?.target;
    const field = el?.dataset?.docWraNum;
    if (!field) return;
    const raw = String(el.value ?? "").trim();
    if (raw === "") { if (scope === "unit") clear(field); return; }
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) {
      ui.message = "Нужно неотрицательное число";
      ui.error = true;
      render();
      return;
    }
    apply(field, Math.round(n));
  }

  container.addEventListener?.("click", onClick);
  container.addEventListener?.("change", onChange);
  render();

  return {
    scope,
    render,
    apply,
    clear,
    setView(view) { options.view = view; return render(); },
    destroy() {
      container.removeEventListener?.("click", onClick);
      container.removeEventListener?.("change", onChange);
    },
  };
}

export function mountSideDoctrineSection(container, deps = {}, options = {}) {
  return mountDoctrineSection(container, deps, { ...options, scope: "side" });
}

export function mountUnitDoctrineSection(container, deps = {}, options = {}) {
  return mountDoctrineSection(container, deps, { ...options, scope: "unit" });
}
