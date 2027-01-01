// ui/mgrs_card_roster.js — Волна 2 (@FRAGO):
// Карточка подразделения и бойцов, IFAK/CLS медпомощь, MGRS/грунт в шапке и журнал боя.

import { renderTacticalSymbolSvg, renderSoldierSvg, renderActionSvg } from "../src/nato_symbol_renderer.js";
import { isPoligonState, sideLabelRu, relabelSideText } from "./poligon_ui.js";
import { renderEngineeringStock } from "./engineering_ui.js";
import { computeUnitEntity, SCALE_IDS } from "../src/unit_entity.js";
import { MORALE_STATE_RU } from "../src/morale.js";
import { snapshotMedical } from "../src/soldier_model.js";
import { getSoilAtLatLon, getSoilAtMgrs } from "../src/theater_soil_map.js";
import { latLonToMgrs } from "../src/mgrs.js";

export const CARD_ROSTER_CONTRACT_VERSION = "1.0.0";

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function clampPct(v) {
  return Math.max(0, Math.min(100, Math.round(Number(v) || 0)));
}

function num(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// ---------------------------------------------------------------- шапка

const SEASON_RU = Object.freeze({ dry: "Сухо", wet_rasputitsa: "Распутица", frozen: "Мороз" });
const SEASON_ALIASES = Object.freeze({
  dry: "dry", summer: "dry", лето: "dry", сухо: "dry",
  wet: "wet_rasputitsa", wet_rasputitsa: "wet_rasputitsa", rasputitsa: "wet_rasputitsa",
  spring: "wet_rasputitsa", autumn: "wet_rasputitsa", распутица: "wet_rasputitsa",
  frozen: "frozen", winter: "frozen", зима: "frozen", мороз: "frozen",
});

/** Сезон из state (season / seasonId / weather.season); по умолчанию — сухой сезон. */
export function resolveSeason(state) {
  const raw = state?.season ?? state?.seasonId ?? state?.weather?.season ?? null;
  if (raw == null) return "dry";
  return SEASON_ALIASES[String(raw).toLowerCase()] || "dry";
}

function passabilityWord(v) {
  if (v >= 0.8) return "хорошая";
  if (v >= 0.5) return "ограниченная";
  if (v > 0) return "плохая";
  return "непроходимо";
}

function safeSoil(fn) {
  try { return fn() || null; } catch (_) { return null; }
}

/**
 * Обновляет телеметрию в верхней шапке (MGRS, грунт, слой/масштаб, ход/время).
 * @param {object} ctx { root, state, viewport, cursorWorld }
 */
export function renderHeaderTelemetry({ root, state, viewport, cursorWorld } = {}) {
  if (!root || !state) return;
  const q = (name) => root.querySelector(`[data-tt="${name}"]`);

  const scenEl = q("scenario");
  if (scenEl) scenEl.textContent = state.scenarioName || "—";

  const turnEl = q("turn");
  if (turnEl) turnEl.textContent = `Ход ${state.turn ?? 1}/${state.maxTurns ?? "—"}`;

  const timeEl = q("time");
  if (timeEl) timeEl.textContent = state.clock || "11:00";

  const phaseEl = q("phase");
  if (phaseEl) phaseEl.textContent = state.phaseLabel || "Планирование: ЗСУ";

  const dotEl = q("sideDot");
  if (dotEl) dotEl.classList.toggle("rf", state.activeSide === "rf");

  // Точка телеметрии: курсор/тап → центр видимой области → активная позиция.
  let lat = null;
  let lon = null;
  let mgrs = null;
  let soil = null;
  let source = "active";
  if (cursorWorld && (Number.isFinite(cursorWorld.lat) || cursorWorld.mgrs)) {
    lat = num(cursorWorld.lat);
    lon = num(cursorWorld.lon);
    mgrs = cursorWorld.mgrs || null;
    soil = cursorWorld.soil && (cursorWorld.soil.soilClassRu || cursorWorld.soil.trafficability) ? cursorWorld.soil : null;
    source = "cursor";
  } else if (viewport && Number.isFinite(viewport.centerLat) && Number.isFinite(viewport.centerLon)) {
    lat = viewport.centerLat;
    lon = viewport.centerLon;
    source = "center";
  }
  if (!mgrs && lat != null && lon != null) {
    try { mgrs = latLonToMgrs(lat, lon, 1); } catch (_) { mgrs = null; }
  }
  if (!mgrs) mgrs = state.activeMgrs || "—";
  if (!soil && lat != null && lon != null) soil = safeSoil(() => getSoilAtLatLon(lat, lon));
  if (!soil && mgrs) soil = safeSoil(() => getSoilAtMgrs(mgrs));

  const season = resolveSeason(state);
  const soilName = soil?.soilClassRu || soil?.textureRu || soil?.usdaTexture || state.activeSoilLabel || "суглинок";
  const tr = soil?.trafficability?.[season] || null;
  const inf = tr ? num(tr.infantry) : null;
  const whl = tr ? num(tr.wheeled) : null;
  const trk = tr ? num(tr.tracked) : null;
  const pct = (v) => (v == null ? "—" : `${Math.round(v * 100)}%`);

  const mgrsEl = q("weather");
  if (mgrsEl) {
    mgrsEl.textContent = `MGRS ${mgrs}`;
    mgrsEl.dataset.mgrs = String(mgrs);
    mgrsEl.dataset.source = source;
    mgrsEl.title = `Координаты MGRS (${source === "cursor" ? "точка касания" : source === "center" ? "центр карты" : "активная позиция"})`;
  }

  const layerEl = q("layer");
  if (layerEl) {
    const scale = viewport?.scaleLabel || state.scaleLabel || "1:25 000";
    const layerName = viewport?.layerLabel || state.layerLabel || "2D";
    const seasonRu = SEASON_RU[season];
    const pass = inf == null ? "" : ` · ${seasonRu} пех. ${pct(inf)}`;
    layerEl.textContent = `${layerName} · ${scale} · ${soilName}${pass}`;
    layerEl.dataset.soil = String(soilName);
    layerEl.dataset.season = season;
    if (inf != null) layerEl.dataset.passability = String(Math.round(inf * 100));
    layerEl.title = [
      `Слой ${layerName}, масштаб ${scale}`,
      `Грунт: ${soilName}`,
      inf == null ? null : `Сезон: ${seasonRu}; проходимость — пехота ${pct(inf)}, колёсные ${pct(whl)}, гусеничные ${pct(trk)} (${passabilityWord(inf)})`,
    ].filter(Boolean).join(". ");
  }

  renderOrdersCounter(root, state, { root, state, viewport, cursorWorld });
}

// ---------------------------------------------------------------- приказы: статус

const ORDER_LABELS_RU = Object.freeze({
  ambush: "Засада",
  defend: "Оборона",
  hold: "Оборона",
  dig_in: "Оборона",
  defense: "Оборона",
  attack_by_fire: "Атака огнём",
  fire_attack: "Атака огнём",
  support_by_fire: "Поддержка огнём",
  fire_support: "Поддержка огнём",
  attack: "Атака",
  advance: "Атака",
  assault: "Штурм",
  maneuver_assault: "Штурм",
  block: "Блокирование",
  suppress: "Подавление",
  recon: "Разведка",
  screen: "Разведка",
  observe: "Наблюдение",
  observation: "Наблюдение",
  withdraw: "Отход",
  retreat: "Отход",
  maneuver_withdraw: "Отход",
  move: "Маршрут",
  route: "Маршрут",
  move_route: "Маршрут",
});

function filled(v) {
  if (v == null || v === false) return false;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "string") return v.trim() !== "";
  if (typeof v === "object") return Object.keys(v).length > 0;
  return true;
}

function actionKeyOf(unit) {
  const o = unit?.order;
  const hasExplicitAction = unit && Object.prototype.hasOwnProperty.call(unit, "tacticalAction");
  const raw = hasExplicitAction
    ? unit.tacticalAction
    : (unit?.action ?? (typeof o === "string" ? o : (o && typeof o === "object" ? (o.tacticalAction ?? o.action ?? o.type ?? o.kind) : null)));
  if (raw == null) return null;
  const k = String(raw).trim().toLowerCase();
  return k && k !== "none" && k !== "null" ? k : null;
}

function hasRouteOrder(unit) {
  const o = unit?.order && typeof unit.order === "object" ? unit.order : null;
  return filled(unit?.route) || filled(unit?.waypoints) || filled(unit?.moveTarget) || filled(unit?.plannedRoute)
    || filled(unit?.routePoints) || filled(unit?.moveRoute)
    || Boolean(o && (filled(o.route) || filled(o.waypoints) || filled(o.moveTarget)));
}

function hasFireOrder(unit) {
  if (unit?.fireTargetSource === "contact_sop") return false;
  const o = unit?.order && typeof unit.order === "object" ? unit.order : null;
  return filled(unit?.fireTarget) || filled(unit?.targetId) || filled(unit?.attackTarget) || filled(unit?.fireTargetId)
    || filled(unit?.targetUnitId) || Boolean(o && (filled(o.fireTarget) || filled(o.targetId)));
}

function hasSectorOrder(unit) {
  const o = unit?.order && typeof unit.order === "object" ? unit.order : null;
  return filled(unit?.observationSector) || filled(unit?.watchSector) || filled(unit?.ambushSector) || filled(unit?.sector)
    || Boolean(o && filled(o.sector));
}

/** Есть ли у подразделения активный приказ (действие, маршрут, цель огня или сектор). */
export function unitHasActiveOrder(unit) {
  if (!unit) return false;
  return Boolean(actionKeyOf(unit)) || hasRouteOrder(unit) || hasFireOrder(unit) || hasSectorOrder(unit);
}

/** Понятное русское название активного приказа или null, если приказа нет. */
const MANEUVER_ORDER_SHORT_RU = Object.freeze({
  fast: "Быстро",
  stealth: "Скрытно",
  contact: "Контакт",
  assault: "Штурм",
  withdraw: "Отход",
});

/** Подпись приказа-манёвра, если приказ помечен флагом maneuverOrder (сохраняется вместе с unit.order). */
export function maneuverOrderLabel(unit) {
  const o = unit?.order && typeof unit.order === "object" ? unit.order : null;
  if (!o || o.maneuverOrder !== true) return null;
  const mode = o.maneuverMode || unit.maneuverMode || unit.route?.maneuverMode || "contact";
  return "Манёвр (" + (MANEUVER_ORDER_SHORT_RU[mode] || String(mode)) + ")";
}

export function unitOrderLabel(unit) {
  if (!unit) return null;
  const maneuver = maneuverOrderLabel(unit);
  if (maneuver) return maneuver;
  const key = actionKeyOf(unit);
  if (key) return ORDER_LABELS_RU[key] || String(unit.tacticalActionLabel || unit.actionLabel || key);
  if (hasRouteOrder(unit)) return "Маршрут";
  if (hasFireOrder(unit)) return "Огонь";
  if (hasSectorOrder(unit)) return filled(unit.ambushSector) ? "Засада" : "Наблюдение";
  return null;
}

function isFriendlyZsu(u) {
  const s = String(u?.side ?? u?.affiliation ?? "").toLowerCase();
  return s === "zsu" || s === "friendly" || s === "ua" || s === "ukr" || s === "ukraine";
}

function isCombatCapableUnit(u) {
  if (!u || u.destroyed === true || u.alive === false || u.combatCapable === false) return false;
  const st = String(u.status ?? "").toLowerCase();
  if (st === "destroyed" || st === "dead" || st === "broken") return false;
  const soldiers = Array.isArray(u.soldiers) ? u.soldiers : null;
  if (soldiers && soldiers.length && soldiers.every((s) => isDead(s))) return false;
  return true;
}

function unitsListOf(state, ctx) {
  const pick = (v) => (Array.isArray(v) ? v : (v && typeof v === "object" ? Object.values(v) : null));
  return pick(state?.units) || pick(ctx?.units) || [];
}

/** Счётчик приказов дружественных боеспособных подразделений ЗСУ. */
export function countZsuOrders(state, ctx) {
  const units = unitsListOf(state, ctx).filter((u) => u && isFriendlyZsu(u) && isCombatCapableUnit(u));
  const ordered = units.filter((u) => unitHasActiveOrder(u)).length;
  return { ordered, total: units.length, allOrdered: units.length > 0 && ordered === units.length };
}

function ensureOrdersChip(root) {
  if (!root || typeof root.querySelector !== "function") return null;
  let el = root.querySelector('[data-tt="orders"]');
  if (el) return el;
  const chips = root.querySelector(".tt-chips");
  if (!chips || typeof chips.appendChild !== "function" || typeof document === "undefined") return null;
  el = document.createElement("span");
  el.className = "tt-chip tt-chip-orders";
  el.setAttribute("data-tt", "orders");
  el.style.flex = "0 0 auto";
  chips.appendChild(el);
  return el;
}

function renderOrdersCounter(root, state, ctx) {
  const el = ensureOrdersChip(root);
  if (!el) return;
  const c = countZsuOrders(state, ctx);
  el.textContent = `Приказы: ${c.ordered}/${c.total}`;
  el.dataset.ordered = String(c.ordered);
  el.dataset.total = String(c.total);
  el.dataset.allOrdered = c.allOrdered ? "1" : "0";
  if (el.classList && typeof el.classList.toggle === "function") el.classList.toggle("tt-orders-all", c.allOrdered);
  if (el.style) {
    el.style.color = c.allOrdered ? "#7ee2b0" : "";
    el.style.borderColor = c.allOrdered ? "rgba(62, 207, 142, 0.6)" : "";
    el.style.background = c.allOrdered ? "rgba(62, 207, 142, 0.16)" : "";
  }
  el.title = c.allOrdered
    ? `Все боеспособные подразделения ЗСУ получили приказы (${c.ordered} из ${c.total})`
    : `Приказы получили ${c.ordered} из ${c.total} боеспособных подразделений ЗСУ`;
}

// ---------------------------------------------------------------- карточка: состояние 1

function isDead(s) {
  return !s || s.alive === false || s.statuses?.casualtyStatus === "dead" || s.statuses?.consciousness === "dead";
}

function woundLevelOf(s) {
  const st = s?.statuses;
  if (st?.woundLevel) return st.woundLevel;
  if (s?.medical?.worstWound) return s.medical.worstWound;
  return "none";
}

function levelOf(pct) {
  return pct >= 67 ? "high" : (pct >= 34 ? "mid" : "low");
}

function barHtml(kind, label, pct, valueText, level) {
  const lv = level || levelOf(pct);
  const w = lv === "na" ? 0 : clampPct(pct);
  return `<div class="tt-bar" data-kind="${kind}" data-level="${lv}"><div class="tt-bar-top"><span class="tt-bar-label">${esc(label)}</span><span class="tt-bar-val">${esc(valueText)}</span></div><span class="tt-bar-track"><i class="tt-bar-fill ${kind}" style="width:${w}%"></i></span></div>`;
}

/**
 * Формирует компактную сводку (Состояние 1 / peek) для мобильной карточки подразделения.
 * @param {object} unit
 * @param {object} state
 */

const FORT_COVER_LABEL_RU = Object.freeze({
  hasty: "Ячейка",
  standing_trench: "Окоп",
  overhead_cover: "Блиндаж",
  trench_line: "Траншея",
});

const FORT_COVER_PROTECTION_PCT = Object.freeze({
  hasty: 30,
  standing_trench: 58,
  overhead_cover: 70,
  trench_line: 58,
});

/** Нормализует активный бонус укрытия фортификации юнита (или null, если юнит > 10 м от линии окопа). */
export function normalizeFortificationCover(unit) {
  const fc = unit?.fortificationCover;
  if (!fc) return null;
  if (typeof fc === "string") {
    if (fc === "none") return null;
    const stage = fc;
    const label = FORT_COVER_LABEL_RU[stage] || "Окоп";
    const protectionPct = FORT_COVER_PROTECTION_PCT[stage] ?? 0;
    return { stage, label, protectionPct, distanceM: 0, distanceText: "0 м" };
  }
  if (typeof fc !== "object" || fc.active === false || fc.found === false) return null;
  const stage = String(fc.stage ?? fc.type ?? fc.fortification?.stage ?? "standing_trench");
  if (stage === "none") return null;
  const label = fc.label || fc.labelRu || fc.stageRu || FORT_COVER_LABEL_RU[stage] || "Окоп";
  const rawPct = num(fc.protectionPct);
  const protectionPct = Math.round(rawPct != null ? rawPct : (FORT_COVER_PROTECTION_PCT[stage] ?? 0));
  const rawDist = num(fc.distanceM);
  const distanceM = rawDist != null ? Math.max(0, Math.round(rawDist * 100) / 100) : 0;
  const distRounded = Math.round(distanceM * 10) / 10;
  const distanceText = distRounded < 0.05 ? "0 м" : (Number.isInteger(distRounded) ? `${distRounded} м` : `${distRounded} м`);
  return { stage, label, protectionPct, distanceM, distanceText };
}

export function renderUnitCardSummary(unit, state) {
  unit = unit || {};
  const soldiers = Array.isArray(unit.soldiers) ? unit.soldiers : [];
  const total = soldiers.length;
  const aliveList = soldiers.filter((s) => !isDead(s));
  const alive = aliveList.length;
  const wia = aliveList.filter((s) => woundLevelOf(s) !== "none").length;
  const severe = aliveList.filter((s) => woundLevelOf(s) === "severe").length;

  // Готовность: явное поле, иначе средняя боеспособность живых с учётом подавления.
  let readyPct;
  if (num(unit.readinessPct) != null) readyPct = clampPct(unit.readinessPct);
  else if (num(unit.readiness) != null) readyPct = clampPct(unit.readiness <= 1 ? unit.readiness * 100 : unit.readiness);
  else {
    const eff = aliveList.length
      ? aliveList.reduce((a, s) => a + (num(s.statuses?.combatEffectiveness) ?? 1), 0) / aliveList.length
      : (total ? 0 : 1);
    const aliveShare = total ? alive / total : 1;
    readyPct = clampPct(eff * aliveShare * 100 - (num(unit.suppression) || 0));
  }

  const ammoPct = clampPct(unit.ammoPct ?? 100);

  let moralePct;
  if (num(unit.moralePct) != null) moralePct = clampPct(unit.moralePct);
  else if (num(unit.morale) != null) moralePct = clampPct(unit.morale);
  else {
    const ms = aliveList.map((s) => num(s.statuses?.morale)).filter((v) => v != null);
    moralePct = ms.length ? clampPct(ms.reduce((a, b) => a + b, 0) / ms.length) : 100;
  }

  // Топливо: только у техники / моторизованных подразделений; пехота — «н/д».
  let fuelPct = num(unit.fuelPct);
  if (fuelPct == null && num(unit.fuel) != null) fuelPct = unit.fuel <= 1 ? unit.fuel * 100 : unit.fuel;
  if (fuelPct == null && Array.isArray(unit.vehicles) && unit.vehicles.length) {
    const fs = unit.vehicles.map((v) => num(v?.fuelPct)).filter((v) => v != null);
    if (fs.length) fuelPct = fs.reduce((a, b) => a + b, 0) / fs.length;
  }
  const hasFuelTank = Boolean(
    unit.vehicle
    || (Array.isArray(unit.vehicles) && unit.vehicles.length)
    || Number(unit.fuelMax) > 0
    || Number(unit.maxFuel) > 0
    || Number(unit.fuelCapacity) > 0
    || Number(unit.fuelCapacityLiters) > 0
    || unit.kind === "vehicle"
    || unit.isVehicle
    || unit.vehicleProfileId
    || unit.vehicleType
    || unit.vehicleClass
  );
  // Пехота без техники и бака: fuelPct может быть 0 (не null) — шкалу «Топливо» не показываем.
  let hasFuel = fuelPct != null;
  if (!hasFuelTank && !(Number(fuelPct) > 0)) hasFuel = false;
  if (hasFuel) fuelPct = clampPct(fuelPct);

  // Статус приказа вместо сухого «ГОТОВ»: название приказа либо «Без приказа»; потери — «РАН. N».
  const orderLabel = unitOrderLabel(unit);
  const wiped = Boolean(total && alive === 0);
  const suppressed = (num(unit.suppression) || 0) >= 40;
  const statusKey = wiped ? "broken" : (wia > 0 || suppressed ? "suppressed" : (orderLabel ? "ready" : "contact"));
  let statusLabel;
  if (wiped) statusLabel = "ВЫБЫЛ";
  else if (orderLabel) statusLabel = wia > 0 ? `${orderLabel} · РАН. ${wia}` : orderLabel;
  else if (wia > 0) statusLabel = `Без приказа · РАН. ${wia}`;
  else statusLabel = suppressed ? "Без приказа · подавлен" : "Без приказа";
  const sideName = isPoligonState(state) ? sideLabelRu(state, unit.side === "rf" ? "rf" : "zsu") : (unit.side === "rf" ? "РФ" : "ЗСУ");
  const sideLabel = sideName + (unit.mgrs ? " · " + unit.mgrs : "");

  let symbolHtml = "";
  const affiliation = unit.side === "rf" ? "hostile" : "friendly";
  const cardTone = unit.symbolTone === "dark_blue" ? "dark_blue" : null;
  const symbolCandidates = [
    unit.symbolKey, unit.profileId, unit.vehicleClass,
    { kind: "unit", affiliation, label: unit.shortName || unit.name },
    unit.kind === "vehicle" ? "ifv" : "soldier",
  ].filter(Boolean);
  for (const cand of symbolCandidates) {
    try {
      const svg = renderTacticalSymbolSvg(cand, { size: 46, affiliation, side: unit.side, ...(cardTone ? { symbolTone: cardTone } : {}) });
      if (svg && svg.includes("<svg")) { symbolHtml = svg; break; }
    } catch (_) { /* следующий кандидат */ }
  }
  if (!symbolHtml) symbolHtml = `<span style="font-weight:700;font-size:12px">${esc(unit.shortName || "ОТР")}</span>`;

  const barsHtml = [
    barHtml("readiness", "Готовн.", readyPct, `${readyPct}%`),
    barHtml("ammo", "БК", ammoPct, `${ammoPct}%`),
    barHtml("morale", "Мораль", moralePct, `${moralePct}%`),
    hasFuel ? barHtml("fuel", "Топливо", fuelPct, `${fuelPct}%`) : barHtml("fuel", "Топливо", 0, "н/д", "na"),
  ].join("");

  const fortificationCover = normalizeFortificationCover(unit);

  return {
    name: unit.name || "Подразделение",
    sideLabel,
    statusKey,
    statusLabel,
    symbolHtml,
    barsHtml,
    fortificationCover,
    statusBadges: describeUnitStatusBadges(unit, state),
    statusBadgesHtml: renderUnitStatusBadgesHtml(unit, state, "card"),
    metrics: { readinessPct: readyPct, ammoPct, moralePct, fuelPct: hasFuel ? fuelPct : null, alive, total, wounded: wia },
  };
}

// ---------------------------------------------------------------- карточка: состояние 2

const WOUND_RU = Object.freeze({ none: "Без ранений", light: "Лёгкое", moderate: "Среднее", severe: "Тяжёлое" });
const BLEED_RU = Object.freeze({ none: "нет", minor: "слабое", massive: "массивное", controlled: "остановлено" });

function woundsOf(s) {
  return Array.isArray(s?.statuses?.wounds) ? s.statuses.wounds : [];
}

function ifakHasSupplies(s) {
  const kit = s?.equipment?.ifak;
  if (!kit) return false;
  const rem = (id) => kit.items?.find((i) => i.itemId === id)?.remaining ?? 0;
  return rem("hemostatic_gauze") >= 1 || rem("compression_bandage") >= 1;
}

/** Медик взвода (санинструктор) для стороны подразделения: в самом подразделении или в другом подразделении той же стороны. */
export function findPlatoonMedic(unit, state) {
  const pools = [];
  if (Array.isArray(unit?.soldiers)) pools.push(unit.soldiers);
  if (unit?.medic) pools.push([unit.medic]);
  if (Array.isArray(state?.units)) {
    for (const u of state.units) {
      if (u && u !== unit && (!unit?.side || u.side === unit.side) && Array.isArray(u.soldiers)) pools.push(u.soldiers);
    }
  }
  if (Array.isArray(state?.soldiers)) pools.push(state.soldiers);
  for (const pool of pools) {
    const m = pool.find((s) => s && (s.isPlatoonMedic || s.equipment?.clsBag) && s.equipment?.clsBag);
    if (m) return m;
  }
  return null;
}

function weaponOf(s) {
  return s?.equipment?.currentWeapon || s?.equipment?.primaryWeapon || null;
}

function weaponSvg(s, unit) {
  try {
    return renderSoldierSvg(s, { side: s.side || unit?.side, size: 38 });
  } catch (_) {
    try { return renderSoldierSvg(weaponOf(s)?.weaponId || "rifle", { side: s.side || unit?.side, size: 38 }); } catch (_) { return ""; }
  }
}

const TACTICAL_ACTION_BUTTONS = Object.freeze([
  { key: "attack_by_fire", label: "Атака огнём" },
  { key: "support_by_fire", label: "Поддержка" },
  { key: "ambush", label: "Засада" },
  { key: "recon", label: "Разведка" },
  { key: "defend", label: "Оборона" },
  { key: "assault", label: "Штурм" },
  { key: "block", label: "Блок" },
  { key: "suppress", label: "Подавление" },
  { key: "withdraw", label: "Отход" },
]);

function actionSvg(actionKey, unit, size = 24) {
  try {
    return renderActionSvg(actionKey, { size, side: unit?.side || "zsu", halo: true });
  } catch (_) {
    return "";
  }
}

const BTN_BASE = "min-height:44px;min-width:44px;padding:0 10px;border-radius:8px;font-size:12px;font-weight:700;cursor:pointer;white-space:nowrap";
const BTN_DISABLED = "opacity:.45;cursor:not-allowed";

/**
 * Рендерит раскрытое состояние карточки (Состояние 2): список бойцов, IFAK/CLS, оружие.
 * @param {HTMLElement} container
 * @param {object} unit
 * @param {object} state
 * @param {object} [callbacks] { onMedicalAction(unitId, soldierId, actionId), onOpenRadial(unitId) }
 */
const MANEUVER_MODE_BUTTONS = [
  { id: "fast", label: "Быстро" },
  { id: "stealth", label: "Скрытно" },
  { id: "contact", label: "Контакт" },
  { id: "assault", label: "Штурм" },
  { id: "withdraw", label: "Отход" },
];
const WAVE_C_ACTION_BUTTONS = Object.freeze([
  { id: "fire_jfs", label: "ОВгП (огонь)" },
  { id: "fire_smoke", label: "Дымовая завеса" },
  { id: "def_dig", label: "Окопаться" },
  { id: "def_mines", label: "Минное поле" },
  { id: "def_breach", label: "Разминирование" },
]);

const COMMS_STATUS_RU = Object.freeze({
  ok: "Устойчивая",
  degraded: "Помехи (задержка)",
  lost: "Потеряна — приказы заблокированы",
});


// ---------------------------------------------------------------- Блок 3B: NOCOMM / NOGNSS / последний доклад / трофейная рация / ROE·EMCON

export const NOCOMM_REASON_RU = Object.freeze({
  ew: "РЭБ",
  terrain: "рельеф",
  range: "дальность",
  emcon: "EMCON",
});

function commsNetworkEntry(unit, state) {
  const net = state?.commsNetwork?.units;
  if (!net || unit?.id == null) return null;
  return net[unit.id] || null;
}

/** NOCOMM: unit.comms.nocomm | unit.nocomm | unit.comms.status === "lost" (+ запись сети связи state.commsNetwork). */
export function resolveUnitNocomm(unit, state = null) {
  if (!unit) return { nocomm: false, reason: null, reasonRu: null, text: null };
  const net = commsNetworkEntry(unit, state);
  const nocomm = unit.comms?.nocomm === true || unit.nocomm === true || unit.comms?.status === "lost"
    || (unit.comms?.nocomm === undefined && unit.nocomm === undefined && unit.comms?.status == null && net?.nocomm === true);
  if (!nocomm) return { nocomm: false, reason: null, reasonRu: null, text: null };
  const raw = unit.comms?.nocommReason ?? unit.nocommReason ?? net?.nocommReason ?? null;
  const reason = raw == null ? null : String(raw).toLowerCase();
  const reasonRu = reason ? (NOCOMM_REASON_RU[reason] || null) : null;
  return { nocomm: true, reason, reasonRu, text: reasonRu ? "NOCOMM · " + reasonRu : "NOCOMM" };
}

/** NOGNSS: unit.nognss === true | unit.gnssJamming.nognss === true. */
export function resolveUnitNognss(unit) {
  return Boolean(unit && (unit.nognss === true || unit.gnssJamming?.nognss === true));
}

/** Компактные бейджи состояния связи/навигации для карточки и карты. */
export function describeUnitStatusBadges(unit, state = null) {
  const out = [];
  const nc = resolveUnitNocomm(unit, state);
  if (nc.nocomm) out.push({ kind: "nocomm", text: nc.text, reason: nc.reason });
  if (resolveUnitNognss(unit)) out.push({ kind: "nognss", text: "NOGNSS", reason: null });
  return out;
}

export function renderUnitStatusBadgesHtml(unit, state = null, where = "card") {
  return describeUnitStatusBadges(unit, state).map((b) =>
    `<span class="mgrs-link-badge" data-link-badge="${b.kind}" data-link-badge-where="${esc(where)}"${b.reason ? ` data-nocomm-reason="${esc(b.reason)}"` : ""}>${esc(b.text)}</span>`
  ).join("");
}

function knownReportTurn(ks, unitId) {
  if (!ks || typeof ks !== "object") return undefined;
  if (Array.isArray(ks.units)) {
    const e = ks.units.find((x) => x && (x.unitId === unitId || x.id === unitId));
    if (!e) return null;
    const t = num(e.lastReportTurn ?? e.knownAsOfTurn ?? e.reportTurn);
    return t;
  }
  if (ks.knownState && typeof ks.knownState === "object" && !("lastReportTurn" in ks) && !("knownAsOfTurn" in ks)) {
    return knownReportTurn(ks.knownState, unitId);
  }
  const t = num(ks.lastReportTurn ?? ks.knownAsOfTurn ?? ks.reportTurn ?? ks.turn);
  return t;
}

/** «Последний доклад» и офлайн-буфер донесений (показываются при NOCOMM). */
export function describeLastReport(unit, state = null) {
  let turn;
  if (unit?.knownState != null) turn = knownReportTurn(unit.knownState, unit.id);
  if (turn === undefined && state?.knownState != null) turn = knownReportTurn(state.knownState, unit?.id);
  if (turn === undefined || turn === null) turn = num(unit?.lastReportTurn);
  const reportText = turn != null ? "Последний доклад: ход " + turn : "Последний доклад: нет данных";
  const buf = Array.isArray(unit?.offlineIntelBuffer) ? unit.offlineIntelBuffer.length : null;
  return { turn: turn ?? null, reportText, bufferCount: buf, bufferText: buf != null ? "В буфере: " + buf : null };
}

/** Трофейная радиостанция (src/captured_radio.js: status "active" | "killed"). */
export function describeCapturedRadio(unit) {
  const cr = unit?.capturedRadio;
  if (cr == null || cr === false) return null;
  if (cr === true) return { active: true, text: "Трофейная рация: активна" };
  if (Array.isArray(cr)) {
    const radios = cr.filter((radio) => radio && typeof radio === "object");
    if (!radios.length) return null;
    const activeCount = radios.filter((radio) => {
      const st = String(radio.status ?? "").toLowerCase();
      return !(radio.active === false || radio.killed === true || radio.killSwitched === true || radio.killSwitch === true
        || radio.compromiseStage === "killed" || ["disabled", "killed", "kill_switched", "killswitched", "off", "failed"].includes(st));
    }).length;
    if (radios.length === 1) return { active: activeCount > 0, text: activeCount ? "Трофейная рация: активна" : "Трофейная рация: отключена (kill-switch)" };
    return { active: activeCount > 0, text: activeCount ? `Трофейные рации: активны ${activeCount}/${radios.length}` : `Трофейные рации: отключены (${radios.length})` };
  }
  if (typeof cr !== "object") return null;
  const st = String(cr.status ?? "").toLowerCase();
  const disabled = cr.active === false || cr.killed === true || cr.killSwitched === true || cr.killSwitch === true
    || cr.compromiseStage === "killed" || ["disabled", "killed", "kill_switched", "killswitched", "off", "failed"].includes(st);
  return disabled
    ? { active: false, text: "Трофейная рация: отключена (kill-switch)" }
    : { active: true, text: "Трофейная рация: активна" };
}

const ROE_RU = Object.freeze({
  weapons_tight: "по врагу", tight: "по врагу", engage: "по врагу", hostile: "по врагу", return_fire: "по врагу", on_contact: "по врагу",
  weapons_free: "свободный огонь", free: "свободный огонь", free_fire: "свободный огонь", open_fire: "свободный огонь",
  weapons_hold: "запрет огня", hold: "запрет огня", hold_fire: "запрет огня", no_fire: "запрет огня",
});

function roeLabel(v) {
  if (v == null || v === "" || v === "inherited") return null;
  if (typeof v === "object") return roeLabel(v.mode ?? v.roe ?? v.id ?? v.value);
  return ROE_RU[String(v).toLowerCase()] || null;
}

function emconLabels(v, unit) {
  const out = [];
  const liftedFlag = unit?.emconLiftedUnderFire === true || unit?.emconBroken === true;
  if (v == null || v === "" || v === "inherited") {
    if (liftedFlag) out.push("снят под огнём");
    return out;
  }
  if (typeof v === "boolean") {
    if (liftedFlag) out.push("снят под огнём");
    else if (v) out.push("радиотишина");
    return out;
  }
  if (typeof v === "string") {
    const s = v.toLowerCase();
    if (liftedFlag || ["lifted_under_fire", "broken_under_fire", "lifted", "broken"].includes(s)) out.push("снят под огнём");
    else if (["radio_silence", "silent", "full", "silence", "emcon_full"].includes(s)) out.push("радиотишина");
    else if (["radar_off", "no_radar", "passive"].includes(s)) out.push("РЛС выкл");
    return out;
  }
  if (typeof v === "object") {
    if (liftedFlag || v.liftedUnderFire === true || v.brokenUnderFire === true || v.emconBroken === true || v.lifted === true) {
      out.push("снят под огнём");
      return out;
    }
    if (typeof v.mode === "string" || typeof v.state === "string") return emconLabels(v.mode ?? v.state, unit);
    if (v.radio === false || v.radioSilence === true) out.push("радиотишина");
    if (v.radar === false || v.radarOff === true) out.push("РЛС выкл");
  }
  return out;
}

function doctrineSource(unit, state, key) {
  if (unit && unit[key] != null && unit[key] !== "inherited") return unit[key];
  if (unit?.doctrine?.[key] != null && unit.doctrine[key] !== "inherited") return unit.doctrine[key];
  if (unit?.effectiveDoctrine?.[key] != null) return unit.effectiveDoctrine[key];
  const side = unit?.side;
  const cands = [
    state?.doctrines?.[side], state?.sideDoctrine?.[side], state?.doctrine?.[side], state?.sides?.[side]?.doctrine, state?.sides?.[side],
    state?.doctrine, state?.doctrineConfig?.doctrine?.[side], state?.doctrineConfig?.sides?.[side],
  ];
  for (const c of cands) {
    if (c && typeof c === "object" && c[key] != null && c[key] !== "inherited") return c[key];
  }
  return null;
}

/** Одна компактная строка доктрины: «ROE: … · EMCON: …» (или "" если ничего не задано). */
export function describeDoctrineLine(unit, state = null) {
  const parts = [];
  const roe = roeLabel(doctrineSource(unit, state, "roe"));
  if (roe) parts.push("ROE: " + roe);
  const em = emconLabels(doctrineSource(unit, state, "emcon"), unit);
  if (em.length) parts.push("EMCON: " + em.join(" · "));
  return parts.join(" · ");
}

/** HTML блока связи/доктрины для развёрнутой карточки (инспектора). */
export function renderUnitLinkIntelHtml(unit, state = null) {
  const nc = resolveUnitNocomm(unit, state);
  const badges = renderUnitStatusBadgesHtml(unit, state, "inspector");
  const lines = [];
  if (badges) lines.push(`<div class="mgrs-link-badges" data-link-badges="inspector">${badges}</div>`);
  if (nc.nocomm) {
    const lr = describeLastReport(unit, state);
    lines.push(`<div class="mgrs-meta-line mgrs-last-report" data-last-report="${lr.turn != null ? lr.turn : "none"}">${esc(lr.reportText)}${lr.bufferText ? ` · <span data-offline-buffer="${lr.bufferCount}">${esc(lr.bufferText)}</span>` : ""}</div>`);
  }
  const cr = describeCapturedRadio(unit);
  if (cr) lines.push(`<div class="mgrs-meta-line mgrs-captured-radio" data-captured-radio="${cr.active ? "active" : "disabled"}">${esc(cr.text)}</div>`);
  const doc = describeDoctrineLine(unit, state);
  if (doc) lines.push(`<div class="mgrs-meta-line mgrs-doctrine-line" data-doctrine-line="true">${esc(doc)}</div>`);
  if (!lines.length) return "";
  return `<div class="mgrs-link-intel" data-link-intel="true">${lines.join("")}</div>`;
}


export function renderUnitCardRoster(container, unit, state, callbacks = {}) {
  if (!container || !unit) return;
  callbacks = callbacks || {};
  const soldiers = Array.isArray(unit.soldiers) ? unit.soldiers : [];
  const medic = findPlatoonMedic(unit, state);
  const bag = medic?.equipment?.clsBag || null;
  const maxCharges = bag ? (num(bag.maxCharges) ?? 2) : 2;
  const charges = bag && !isDead(medic) ? (num(bag.chargesRemaining) ?? 0) : 0;
  const medicLabel = medic ? (medic.shortName || medic.fullName || medic.id) : null;

  const rows = soldiers.map((s) => {
    const snap = snapshotMedical(s) || {};
    const dead = isDead(s);
    const wounds = woundsOf(s);
    const wound = dead ? (snap.woundLevel || woundLevelOf(s)) : (snap.woundLevel || woundLevelOf(s));
    const woundLabel = dead ? "Погиб" : (WOUND_RU[wound] || wound);
    const badgeCls = dead || wound === "severe" || wound === "moderate" ? "crit" : (wound === "light" ? "warn" : "ok");
    const weapon = weaponOf(s);
    const weaponName = weapon?.labelRu || weapon?.weaponId || "без оружия";
    const rank = s.rankTitleRu || s.rank || "—";
    const age = num(s.age);
    const role = s.billetTitleRu || s.billetRu || s.billetId || "Стрелок";

    const sources = Array.isArray(snap.aidSources) ? snap.aidSources : [];
    const aidParts = [];
    if (sources.includes("ifak") || wounds.some((w) => w.ifakApplied)) aidParts.push("IFAK");
    if (sources.includes("cls_bag") || wounds.some((w) => w.clsApplied)) aidParts.push("CLS");
    const aidReceived = Boolean(snap.aidReceived) || aidParts.length > 0;
    const aidText = aidReceived ? `Помощь: ${aidParts.join(" + ") || "оказана"}` : (wounds.length ? "Помощь не оказана" : "");

    const bleeding = wounds.filter((w) => w.bleeding && w.bleeding !== "none");
    const worstBleed = bleeding.some((w) => w.bleeding === "massive") ? "massive"
      : bleeding.some((w) => w.bleeding === "minor") ? "minor"
        : bleeding.some((w) => w.bleeding === "controlled") ? "controlled" : null;
    const tourniquet = wounds.some((w) => w.tourniquetApplied);

    const casevacInfo = s?.tccc?.casevac || null;
    const isEvacuated = Boolean(s?.evacuated || s?.tccc?.casualty?.evacuated);
    const casevacQueued = Boolean(casevacInfo && casevacInfo.status === "requested");
    const ghRem = num(s?.goldenHourRemainingMin);
    const openIfak = wounds.some((w) => !w.ifakApplied);
    const openCls = wounds.some((w) => !w.clsApplied);
    const ifakEnabled = !dead && wounds.length > 0 && openIfak && ifakHasSupplies(s);
    const clsEnabled = !dead && wounds.length > 0 && openCls && Boolean(medic) && charges > 0;
    const ifakTitle = dead ? "Боец погиб" : (!wounds.length ? "Ранений нет" : (!openIfak ? "IFAK уже применён на это ранение" : (!ifakHasSupplies(s) ? "IFAK израсходован" : "Самопомощь IFAK (1 раз на ранение)")));
    const clsTitle = !medic ? "В подразделении нет санинструктора" : (dead ? "Боец погиб" : (!wounds.length ? "Ранений нет" : (charges <= 0 ? "CLS bag пуст (0/" + maxCharges + ")" : (!openCls ? "CLS уже применён на это ранение" : "Помощь санинструктора CLS"))));

    const woundDetails = wounds.map((w) => {
      const flags = [w.ifakApplied ? "IFAK" : null, w.clsApplied ? "CLS" : null, w.tourniquetApplied ? "жгут" : null].filter(Boolean);
      return `${WOUND_RU[w.severity] || w.severity}${w.location ? " · " + w.location : ""}${flags.length ? " · " + flags.join(", ") : ""}`;
    });

    return `
      <div class="mgrs-soldier-row" data-soldier-id="${esc(s.id)}" data-wound="${esc(dead ? "dead" : wound)}" data-aid="${aidReceived ? "yes" : "no"}" style="display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;min-width:0">
        <div class="mgrs-soldier-weapon" data-weapon="${esc(weapon?.weaponId || "")}" aria-hidden="true" title="${esc(weaponName)}" style="flex:0 0 38px;width:38px;height:38px;display:flex;align-items:center;justify-content:center">${weaponSvg(s, unit)}</div>
        <div class="mgrs-soldier-main" style="flex:1 1 150px;min-width:0">
          <strong class="mgrs-soldier-name" style="white-space:normal;overflow-wrap:anywhere">${esc(s.fullName || s.name || s.id)}</strong>
          <small class="mgrs-soldier-meta">${esc(rank)} · ${age != null ? esc(age) + " лет" : "возраст —"} · ${esc(role)}${s.callsign ? " · «" + esc(s.callsign) + "»" : ""}</small>
          <small class="mgrs-soldier-weapon-label">${esc(weaponName)}</small>
          <div class="mgrs-soldier-badges" style="display:flex;flex-wrap:wrap;gap:4px;margin-top:3px">
            <span class="mgrs-med-badge ${badgeCls}" data-wound-badge="${esc(dead ? "dead" : wound)}">${esc(woundLabel)}</span>
            ${aidText ? `<span class="mgrs-med-badge ${aidReceived ? "ok" : "warn"}" data-aid-badge="${aidReceived ? "yes" : "no"}">${esc(aidText)}</span>` : ""}
            ${worstBleed && !dead ? `<span class="mgrs-med-badge ${worstBleed === "massive" ? "crit" : "warn"}" data-bleeding="${esc(worstBleed)}">Кровотечение: ${esc(BLEED_RU[worstBleed] || worstBleed)}</span>` : ""}
            ${tourniquet ? '<span class="mgrs-med-badge ok" data-tourniquet="yes">Жгут</span>' : ""}
            ${!dead && wounds.length > 0 && ghRem != null ? `<span class="mgrs-med-badge ${ghRem <= 15 ? "crit" : "warn"}" data-golden-hour="${Math.round(ghRem)}">ЗЧ: ${Math.round(ghRem)} мин</span>` : ""}
            ${isEvacuated ? '<span class="mgrs-med-badge ok" data-casevac-status="completed">CASEVAC завершён</span>' : (casevacQueued ? `<span class="mgrs-med-badge warn" data-casevac-status="requested">CASEVAC: ${Math.round(casevacInfo.etaRemainingMin ?? casevacInfo.etaMinutes ?? 15)} мин</span>` : "")}
          </div>
          ${woundDetails.length > 1 ? `<small class="mgrs-wound-list">Ранения: ${esc(woundDetails.join("; "))}</small>` : ""}
        </div>
        <div class="mgrs-soldier-actions" style="display:flex;flex-wrap:wrap;gap:6px;flex:0 0 auto">
          <button type="button" class="mgrs-ifak-btn" data-med-action="ifak" data-unit-id="${esc(unit.id)}" data-soldier-id="${esc(s.id)}" title="${esc(ifakTitle)}" aria-label="IFAK: ${esc(s.fullName || s.id)}" style="${BTN_BASE};border:1px solid #38bdf8;background:rgba(56,189,248,0.18);color:#e0f2fe;${ifakEnabled ? "" : BTN_DISABLED}"${ifakEnabled ? "" : " disabled"}>IFAK</button>
          <button type="button" class="mgrs-cls-btn" data-med-action="cls" data-unit-id="${esc(unit.id)}" data-soldier-id="${esc(s.id)}" data-charges="${charges}/${maxCharges}" title="${esc(clsTitle)}" aria-label="CLS ${charges}/${maxCharges}: ${esc(s.fullName || s.id)}" style="${BTN_BASE};border:1px solid #34d399;background:rgba(52,211,153,0.16);color:#d1fae5;${clsEnabled ? "" : BTN_DISABLED}"${clsEnabled ? "" : " disabled"}>CLS <span class="mgrs-cls-charges">${charges}/${maxCharges}</span></button>
          ${!dead && wounds.length > 0 && !isEvacuated && typeof callbacks.onRequestCasevac === "function" ? `<button type="button" class="mgrs-casevac-btn" data-casevac-action="${esc(s.id)}" data-unit-id="${esc(unit.id)}"${casevacQueued ? " disabled" : ""} title="${casevacQueued ? "CASEVAC уже запрошен" : "Запросить эвакуацию CASEVAC"}">${casevacQueued ? "CASEVAC…" : "CASEVAC"}</button>` : ""}
        </div>
      </div>
    `;
  }).join("");

  const activeActionObj = TACTICAL_ACTION_BUTTONS.find((a) => a.key === unit.tacticalAction) || null;
  const actionButtonsHtml = TACTICAL_ACTION_BUTTONS.map((a) => {
    const active = unit.tacticalAction === a.key;
    return `<button type="button" class="mgrs-action-btn${active ? " active" : ""}" data-tactical-action="${esc(a.key)}" data-unit-id="${esc(unit.id)}" aria-pressed="${active}">
      <span class="mgrs-action-icon" aria-hidden="true">${actionSvg(a.key, unit, 24)}</span>
      <span class="mgrs-action-label">${esc(a.label)}</span>
    </button>`;
  }).join("");

  const ambushArc = num(unit.sectorArcDeg) ?? 60;
  const ambushBearing = num(unit.sectorBearingDeg);
  const ambushSectorHtml = unit.tacticalAction === "ambush" ? `
    <div class="mgrs-sector-box" data-sector-kind="ambush">
      <div class="mgrs-sector-head">
        <span class="mgrs-sector-title">Сектор засады</span>
        <span class="mgrs-sector-val">${ambushBearing != null ? Math.round(ambushBearing) + "°" : "—"} · дуга ${Math.round(ambushArc)}°</span>
      </div>
      <div class="mgrs-sector-pills">
        <button type="button" class="mgrs-sector-pill primary" data-orient-ambush="${esc(unit.id)}">Направление на карте</button>
        ${[45, 60, 90, 120].map((deg) => `<button type="button" class="mgrs-sector-pill${Math.round(ambushArc) === deg ? " active" : ""}" data-ambush-arc="${deg}" data-unit-id="${esc(unit.id)}">${deg}°</button>`).join("")}
      </div>
    </div>
  ` : "";

  const obs = unit.observationSector && typeof unit.observationSector === "object" ? unit.observationSector : null;
  const obsSectorHtml = `
    <div class="mgrs-sector-box" data-sector-kind="observation">
      <div class="mgrs-sector-head">
        <span class="mgrs-sector-title">Сектор наблюдения</span>
        <span class="mgrs-sector-val">${obs ? `${Math.round(obs.bearingDeg)}° · дуга ${Math.round(obs.arcDeg)}° · ${Math.round(obs.rangeM)} м` : "не задан"}</span>
      </div>
      <div class="mgrs-sector-pills">
        <button type="button" class="mgrs-sector-pill primary" data-orient-observation="${esc(unit.id)}">Сектор на карте</button>
        ${obs ? [45, 60, 90, 120].map((deg) => `<button type="button" class="mgrs-sector-pill${Math.round(obs.arcDeg) === deg ? " active" : ""}" data-obs-arc="${deg}" data-unit-id="${esc(unit.id)}">${deg}°</button>`).join("") : ""}
        ${obs ? [300, 600, 1000, 1500].map((m) => `<button type="button" class="mgrs-sector-pill${Math.round(obs.rangeM) === m ? " active" : ""}" data-obs-range="${m}" data-unit-id="${esc(unit.id)}">${m} м</button>`).join("") : ""}
        ${obs ? `<button type="button" class="mgrs-sector-pill danger" data-obs-clear="${esc(unit.id)}">Сброс</button>` : ""}
      </div>
    </div>
  `;

  const ue = computeUnitEntity(unit, {
    state,
    commsState: state?.commsNetwork || null,
    turn: state?.turn ?? null,
  });
  const commsStatus = unit?.comms?.status || ue.commsStatus || "ok";
  const commsLabel = COMMS_STATUS_RU[commsStatus] || commsStatus;
  const moraleVal = Math.round(Number(ue?.morale?.morale ?? unit?.morale ?? 100));
  const moraleState = ue?.morale?.state || unit?.moraleState || "steady";
  const moraleLabel = MORALE_STATE_RU[moraleState] || moraleState;

  const ueScalesHtml = SCALE_IDS.map((id) => {
    const sc = ue.scales[id];
    const val = Math.round(Number(sc?.value ?? 0));
    const tone = id === "signature"
      ? (val >= 65 ? "low" : val >= 35 ? "mid" : "high")
      : (val >= 65 ? "high" : val >= 35 ? "mid" : "low");
    const reasons = Array.isArray(sc?.reasons) ? sc.reasons : [];
    const chainItems = reasons.length
      ? reasons.map((r) => {
          const d = Number(r.delta);
          const dStr = Number.isFinite(d) && d !== 0 ? (d > 0 ? "+" + Math.round(d) : String(Math.round(d))) : "0";
          return `<div class="mgrs-ue-reason"><span class="mgrs-ue-delta ${d < 0 ? "neg" : "pos"}">${esc(dStr)}</span><span>${esc(r.text || r.factor || "")}</span></div>`;
        }).join("")
      : `<div class="mgrs-ue-reason"><span>Базовый уровень без штрафов</span></div>`;
    return `
      <div class="mgrs-ue-item" data-ue-item="${id}">
        <button type="button" class="mgrs-ue-row" data-ue-scale="${id}" aria-expanded="false">
          <span class="mgrs-ue-label">${esc(sc?.label || id)}</span>
          <span class="mgrs-ue-track"><span class="mgrs-ue-fill" data-level="${tone}" style="width:${Math.max(0, Math.min(100, val))}%"></span></span>
          <span class="mgrs-ue-val">${val}</span>
          <span class="mgrs-ue-chev" aria-hidden="true">▸</span>
        </button>
        <div class="mgrs-ue-chain" data-ue-chain="${id}" hidden>${chainItems}</div>
      </div>
    `;
  }).join("");

  const engFort = (state?.engineering?.fortifications || []).find((f) => f && f.unitId === unit.id);
  const engBreach = (state?.engineering?.breaches || []).find((b) => b && b.unitId === unit.id && !b.cleared);
  const engStatusParts = [];
  if (engFort) {
    const pct = Math.round(Number(engFort.progress) || 0);
    engStatusParts.push(engFort.active ? `Окапывание: ${pct}% (${engFort.stageRu || engFort.stage})` : `Укрепление: ${engFort.stageRu || engFort.stage}`);
  }
  if (engBreach) {
    engStatusParts.push(`Разминирование: ${Math.round((Number(engBreach.progress) || 0) * 100)}%`);
  }
  const engStatusHtml = engStatusParts.length
    ? `<div class="mgrs-meta-line mgrs-eng-status" data-eng-status="active">Инженерка: <b>${esc(engStatusParts.join(" · "))}</b></div>`
    : "";
  const engStockHtml = renderEngineeringStock(unit);
  const fortCover = normalizeFortificationCover(unit);
  const fortCoverHtml = fortCover
    ? `<div class="mgrs-fort-cover-row" data-fort-cover="active" data-fort-stage="${esc(fortCover.stage)}" data-fort-protection="${fortCover.protectionPct}" data-fort-distance="${fortCover.distanceM}"><span class="mgrs-fort-cover-badge">Укрытие</span><span class="mgrs-fort-cover-text"><b>${esc(fortCover.label)}</b> · <b>+${fortCover.protectionPct}% защиты</b> · <b>${esc(fortCover.distanceText)}</b> до линии окопа</span></div>`
    : "";

  container.innerHTML = `
    <div class="tt-detail-grid" data-card-state="expanded">
      <div class="tt-detail-block">
        <h4>Местность и подавление</h4>
        <div class="mgrs-meta-line">Грунт: <b>${esc(unit.soilLabel || "суглинок")}</b> · Подавление: <b>${clampPct(unit.suppression)}%</b></div>
        <div class="mgrs-meta-line mgrs-cls-summary" data-cls-charges="${charges}/${maxCharges}">Санинструктор: <b>${esc(medicLabel || "нет")}</b> · CLS bag: <b>${medic ? `${charges}/${maxCharges}` : "—"}</b></div>
        <div class="mgrs-status-pills">
          <span class="mgrs-pill-badge mgrs-comms-badge" data-comms-status="${esc(commsStatus)}">Связь: <b>${esc(commsLabel)}</b></span>
          <span class="mgrs-pill-badge mgrs-morale-badge" data-morale-state="${esc(moraleState)}">Мораль: <b>${moraleVal}% (${esc(moraleLabel)})</b></span>
        </div>
        ${renderUnitLinkIntelHtml(unit, state)}
        ${fortCoverHtml}
        ${engStatusHtml}
        ${engStockHtml}
        <div class="mgrs-ue-box" data-unit-entity="true">
          <div class="mgrs-mode-title">Состояние подразделения (5 шкал · нажмите для причин)</div>
          ${ueScalesHtml}
        </div>
        ${(() => {
          const controllable = typeof callbacks.isControllable === "function"
            ? callbacks.isControllable(unit)
            : String(unit.side || "").toLowerCase() !== "rf";
          if (!controllable) {
            return `<div class="mgrs-enemy-readonly" data-rf-readonly="true">${esc(isPoligonState(state) ? "Разведданные противника (" + sideLabelRu(state, unit.side === "rf" ? "rf" : "zsu") + ") · управление запрещено" : "Разведданные противника (РФ) · управление запрещено")}</div>`
              + (typeof callbacks.onAssignFireTarget === "function"
                ? `<div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap"><button type="button" class="tt-btn primary mgrs-primary-action-btn" data-assign-fire-target="${esc(unit.id)}" style="min-height:48px;padding:0 12px">Назначить целью огня</button></div>`
                : "");
          }
          const curMode = unit.maneuverMode || "contact";
          const modeBtns = MANEUVER_MODE_BUTTONS.map((m) =>
            `<button type="button" class="mgrs-mode-btn${curMode === m.id ? " active" : ""}" data-maneuver-mode="${m.id}" data-unit-id="${esc(unit.id)}" aria-pressed="${curMode === m.id}">${esc(m.label)}</button>`
          ).join("");
          const routeObj = unit.route && !Array.isArray(unit.route) ? unit.route : null;
          const routeDist = routeObj ? Math.round(routeObj.remainingM ?? routeObj.totalM ?? 0) : null;
          const etaMin = num(unit.etaMin ?? routeObj?.etaMin);
          const etaTurns = num(unit.etaTurns ?? routeObj?.etaTurns);
          const routeLine = hasRouteOrder(unit)
            ? `<div class="mgrs-route-eta" data-tt-route-eta="active"><span>Маршрут: <b>${routeDist != null ? routeDist + " м" : "задан"}</b>${etaMin != null ? ` · ETA ≈ <b>${Math.round(etaMin)} мин</b>${etaTurns != null ? ` (${etaTurns} ход.)` : ""}` : ""}</span></div>`
            : `<div class="mgrs-route-eta" data-tt-route-eta="none"><span>Маршрут: <b>не задан</b></span></div>`;
          const ftUnit = unit.fireTargetId ? unitsListOf(state).find((o) => o && o.id === unit.fireTargetId) : null;
          const fireLine = `<div class="mgrs-fire-line" data-tt-fire-target="${esc(unit.fireTargetId || "")}"><span>Цель огня: <b>${esc(ftUnit ? (ftUnit.name || ftUnit.id) : (unit.fireTargetId || "не назначена"))}</b></span>${typeof callbacks.onStartFireTarget === "function" ? `<button type="button" class="tt-btn mgrs-primary-action-btn" data-start-fire-target="${esc(unit.id)}" style="min-height:48px;padding:0 10px">${unit.fireTargetId ? "Сменить цель" : "Выбрать цель огня"}</button>` : ""}</div>`;
          const waveCHtml = `<div class="mgrs-wave-c-box" data-wave-c-active="true"><div class="mgrs-mode-title">ОВгП и инженерное обеспечение</div><div class="mgrs-wave-c-grid">${WAVE_C_ACTION_BUTTONS.map((b) => `<button type="button" class="mgrs-wave-c-btn active-c" data-wave-c-action="${b.id}" data-unit-id="${esc(unit.id)}">${esc(b.label)}</button>`).join("")}</div></div>`;
          return `
            <div class="mgrs-mode-box">
              <div class="mgrs-mode-title">Режим манёвра</div>
              <div class="mgrs-mode-grid" role="group" aria-label="Режим манёвра">${modeBtns}</div>
            </div>
            ${routeLine}
            ${fireLine}
            ${activeActionObj ? `<div class="mgrs-active-action" data-active-action="${esc(activeActionObj.key)}"><span class="mgrs-action-icon" aria-hidden="true">${actionSvg(activeActionObj.key, unit, 22)}</span><span>Текущая задача: <b>${esc(activeActionObj.label)}</b></span></div>` : ""}
            <div class="mgrs-action-grid" role="group" aria-label="Тактические действия">${actionButtonsHtml}</div>
            ${ambushSectorHtml}
            ${obsSectorHtml}
            <div style="margin-top:8px;display:flex;gap:6px;flex-wrap:wrap">
              <button type="button" class="tt-btn primary mgrs-primary-action-btn" data-roster-radial="${esc(unit.id)}" style="min-height:48px;padding:0 12px">Радиальное меню приказов</button>
            </div>
            ${waveCHtml}
          `;
        })()}
      </div>
      <div class="tt-detail-block">
        <h4>Личный состав (${soldiers.length}) · IFAK / CLS</h4>
        <div class="mgrs-roster-list">${rows || '<div class="muted">Нет данных о бойцах</div>'}</div>
      </div>
    </div>
  `;

  container.querySelectorAll("[data-med-action]").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      if (btn.disabled || btn.hasAttribute("disabled")) return;
      if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
      if (typeof callbacks.onMedicalAction === "function") {
        callbacks.onMedicalAction(btn.dataset.unitId, btn.dataset.soldierId, btn.dataset.medAction);
      }
    });
  });

  const radBtn = container.querySelector("[data-roster-radial]");
  if (radBtn) {
    radBtn.addEventListener("click", () => {
      if (typeof callbacks.onOpenRadial === "function") {
        callbacks.onOpenRadial(radBtn.dataset.rosterRadial);
      }
    });
  }

  container.querySelectorAll("[data-tactical-action]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (typeof callbacks.onSelectTacticalAction === "function") {
        callbacks.onSelectTacticalAction(btn.dataset.unitId, btn.dataset.tacticalAction);
      }
    });
  });

  container.querySelector("[data-orient-ambush]")?.addEventListener("click", (ev) => {
    if (typeof callbacks.onOrientAmbush === "function") {
      callbacks.onOrientAmbush(ev.currentTarget.dataset.orientAmbush);
    }
  });
  container.querySelectorAll("[data-ambush-arc]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (typeof callbacks.onSetAmbushArc === "function") {
        callbacks.onSetAmbushArc(btn.dataset.unitId, Number(btn.dataset.ambushArc));
      }
    });
  });

  container.querySelector("[data-orient-observation]")?.addEventListener("click", (ev) => {
    if (typeof callbacks.onOrientObservation === "function") {
      callbacks.onOrientObservation(ev.currentTarget.dataset.orientObservation);
    }
  });
  container.querySelectorAll("[data-obs-arc]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (typeof callbacks.onSetObservationSector === "function") {
        callbacks.onSetObservationSector(btn.dataset.unitId, { arcDeg: Number(btn.dataset.obsArc) });
      }
    });
  });
  container.querySelectorAll("[data-maneuver-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (typeof callbacks.onSelectManeuverMode === "function") {
        callbacks.onSelectManeuverMode(btn.dataset.unitId, btn.dataset.maneuverMode);
      }
    });
  });
  container.querySelector("[data-start-fire-target]")?.addEventListener("click", (ev) => {
    if (typeof callbacks.onStartFireTarget === "function") {
      callbacks.onStartFireTarget(ev.currentTarget.dataset.startFireTarget);
    }
  });
  container.querySelector("[data-assign-fire-target]")?.addEventListener("click", (ev) => {
    if (typeof callbacks.onAssignFireTarget === "function") {
      callbacks.onAssignFireTarget(ev.currentTarget.dataset.assignFireTarget);
    }
  });
  container.querySelectorAll("[data-casevac-action]").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      if (btn.disabled) return;
      if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
      if (typeof callbacks.onRequestCasevac === "function") {
        callbacks.onRequestCasevac(btn.dataset.unitId, btn.dataset.casevacAction);
      }
    });
  });

    container.querySelectorAll("[data-obs-range]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (typeof callbacks.onSetObservationSector === "function") {
        callbacks.onSetObservationSector(btn.dataset.unitId, { rangeM: Number(btn.dataset.obsRange) });
      }
    });
  });
  container.querySelectorAll("[data-ue-scale]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.ueScale;
      const chain = container.querySelector(`[data-ue-chain="${id}"]`);
      if (!chain) return;
      const nextOpen = chain.hidden;
      chain.hidden = !nextOpen;
      btn.setAttribute("aria-expanded", String(nextOpen));
      btn.classList.toggle("open", nextOpen);
    });
  });
  container.querySelectorAll("[data-wave-c-action]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (typeof callbacks.onWaveCAction === "function") {
        callbacks.onWaveCAction(btn.dataset.unitId, btn.dataset.waveCAction);
      }
    });
  });
    container.querySelector("[data-obs-clear]")?.addEventListener("click", (ev) => {
    if (typeof callbacks.onSetObservationSector === "function") {
      callbacks.onSetObservationSector(ev.currentTarget.dataset.obsClear, null);
    }
  });
}

// ---------------------------------------------------------------- журнал

const LOG_CATS = Object.freeze({
  shot: "Выстрел",
  hit: "Попадание",
  medical: "Медицина",
  move: "Движение",
  order: "Приказ",
  recon: "Разведка",
  turn: "Ход",
  event: "Событие",
});

/** Категория записи журнала: shot | hit | medical | move | order | recon | turn | event. */
export function classifyLogEntry(e) {
  if (!e) return "event";
  if (e.category && LOG_CATS[e.category]) return e.category;
  const kind = String(e.kind || "").toLowerCase();
  const text = String(e.text || "").toLowerCase();
  const all = kind + " " + text;
  if (/ifak|cls|tccc|медиц|ранен|помощ|жгут|санинструктор|medical|wound/.test(all)) return "medical";
  if (/попадани[ея]|попал|hit/.test(all) && !/стрелк|патр/.test(text)) return "hit";
  if (/выстрел|стрелк|залп|патр|огонь|огне|shot|fire|combat|бой/.test(all)) return "shot";
  if (/движ|манёвр|маневр|маршрут|устал|топлив|горюч|move|fatigue|fuel/.test(all)) return "move";
  if (/приказ|order/.test(all)) return "order";
  if (/развед|контакт|recon/.test(all)) return "recon";
  if (/^ход|turn/.test(kind)) return "turn";
  return "event";
}

/**
 * Рендерит журнал боя в шторке «Журнал».
 * @param {HTMLElement} container
 * @param {Array<object>} entries
 * @param {object} [state]
 */
export function renderBattleLog(container, entries = [], state = null) {
  if (!container) return;
  const list = Array.isArray(entries) ? entries.filter(Boolean) : [];
  if (!list.length) {
    container.innerHTML = '<div class="muted tt-log-empty" data-log-empty="1" style="padding:8px">Журнал событий пуст.</div>';
    return;
  }
  container.innerHTML = list.slice().reverse().map((e) => {
    const cat = classifyLogEntry(e);
    const turn = e.turn ?? null;
    const meta = [e.time || state?.clock || "11:00", turn != null ? `ход ${turn}` : null, LOG_CATS[cat], e.kind && String(e.kind).toLowerCase() !== LOG_CATS[cat].toLowerCase() ? e.kind : null]
      .filter(Boolean).map(esc).join(" · ");
    const causes = Array.isArray(e.causes) ? e.causes : (e.cause ? [e.cause] : (e.reason ? [e.reason] : []));
    const causeHtml = causes.length
      ? `<div class="tt-log-cause" style="font-size:11.5px;color:#9aa7b5;margin-top:2px">Причины: ${causes.map(esc).join(" → ")}</div>`
      : "";
    return `
    <div class="tt-log-item" data-log-cat="${cat}">
      <div class="tt-log-meta">${meta}</div>
      <div class="tt-log-text" style="overflow-wrap:anywhere">${esc(relabelSideText(e.text, state))}</div>${causeHtml}
    </div>
  `;
  }).join("");
}
