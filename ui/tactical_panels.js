// ui/tactical_panels.js — UI Блока 9 (9.1–9.6) и Блока 10 (10.2–10.4, 10.6):
// панель «Слои» (тактические слои, все выключены по умолчанию), справка по точке карты по клику / long-press,
// «Состав сил (OOB)», разбор причин отказа огня, ручное «Сохранить бой» + 2D-повтор без тумана войны,
// справочник «ОВТ» и панель «Резерв и штаб».
// Чистые функции форматирования отделены от DOM, чтобы их можно было проверять unit-тестами в Node.

import {
  inspectMapPoint,
  buildOobHotspotView,
  evaluateFireOrderAllocation,
  LOS_TARGET_HEIGHT_PRESETS,
} from "../src/tactical_overlays.js";
import { buildOvtCatalog, filterOvtCatalog, OVT_CATEGORIES, OVT_CATALOG_TITLE } from "../src/ovt_catalog.js";
import {
  saveBattleRecording,
  serializeBattleRecording,
  loadBattleRecording,
  createReplayController,
  REPLAY_PLAYBACK_SPEEDS,
} from "../src/battle_replay.js";
import {
  createHigherHqState,
  commitBattalionReserve,
  requestHigherHqSupport,
  HIGHER_FIRE_SALVO_PRESETS,
  HIGHER_RECON_ASSET_PRESETS,
} from "../src/higher_hq_reserves.js";
import { distanceMeters, azimuthDeg, utmToLatLon, latLonToUtm, mgrsToLatLon } from "../src/mgrs.js";

export const TACTICAL_PANELS_CONTRACT_VERSION = "1.0.0";
export const BATTLE_RECORDING_STORAGE_KEY = "frago_mgrs_battle_recording_v1";

// ------------------------------------------------------------------ утилиты

export function escHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const r0 = (v) => Math.round(v);
const r1 = (v) => Math.round(v * 10) / 10;

export function sideGroupOf(side) {
  const s = String(side ?? "").toLowerCase();
  if (["rf", "ru", "rus", "russia", "red", "enemy", "hostile", "opfor"].includes(s)) return "rf";
  return "zsu";
}

/** Точка камеры из cameraTarget { x, y, mgrs } (UTM 36N) или { lat, lon } -> { lat, lon }. */
export function cameraTargetToLatLon(target) {
  if (!target || typeof target !== "object") return null;
  if (isNum(target.lat) && isNum(target.lon)) return { lat: target.lat, lon: target.lon };
  if (typeof target.mgrs === "string" && target.mgrs) {
    try { const ll = mgrsToLatLon(target.mgrs); if (ll && isNum(ll.lat)) return { lat: ll.lat, lon: ll.lon }; } catch { /* ниже UTM */ }
  }
  if (isNum(target.x) && isNum(target.y)) {
    try { const ll = utmToLatLon(36, "N", target.x, target.y); return { lat: ll.lat, lon: ll.lon }; } catch { return null; }
  }
  return null;
}

// ------------------------------------------------------------------ 9.1 / 9.2 / 9.4 Слои

export const TACTICAL_LAYER_DEFS = Object.freeze([
  Object.freeze({ key: "losField", block: "9.1", labelRu: "LOS-заливка видимости", subRu: "Поле прямой видимости от выбранного отряда или точки" }),
  Object.freeze({ key: "elevation", block: "9.1", labelRu: "Высоты рельефа (гипсометрия)", subRu: "Цветовая сетка высот, господствующие высоты светлее" }),
  Object.freeze({ key: "rangeRings", block: "9.2", labelRu: "Кольца дальности сенсоров и оружия", subRu: "Свои — сплошные, противник — пунктир" }),
  Object.freeze({ key: "fireSectors", block: "9.2", labelRu: "Секторы обстрела", subRu: "Сектор засады / наблюдения подразделения" }),
  Object.freeze({ key: "fireVectors", block: "9.4", labelRu: "Векторы огня", subRu: "Линии от стрелка к назначенной цели" }),
  Object.freeze({ key: "commsNet", block: "9.4", labelRu: "Сеть связи (КП → отделения)", subRu: "Линии связи командного пункта с подразделениями" }),
  Object.freeze({ key: "cbr", block: "9.4", labelRu: "КБР (контрбатарейная РЛС)", subRu: "Зоны и засечки контрбатарейной РЛС" }),
  Object.freeze({ key: "ruler", block: "9.4", labelRu: "Линейка дальности / азимута", subRu: "Клик А → клик Б: метры и азимут" }),
]);

/** UX: подложки карты (переключатель в панели «Слои»). Esri World Imagery — без API-ключей, до z19. */
export const BASEMAP_OPTIONS = Object.freeze([
  Object.freeze({ id: "opentopomap", labelRu: "OpenTopoMap" }),
  Object.freeze({ id: "osm", labelRu: "OpenStreetMap" }),
  Object.freeze({ id: "esri_satellite", labelRu: "Спутник (Esri)" }),
]);

export const LOS_HEIGHT_OPTIONS = Object.freeze(["infantry", "vehicle", "uav"].map((id) => Object.freeze({
  id,
  labelRu: LOS_TARGET_HEIGHT_PRESETS[id].labelRu,
  heightM: LOS_TARGET_HEIGHT_PRESETS[id].heightM,
})));

export function defaultTacticalLayerFlags() {
  const out = {};
  for (const d of TACTICAL_LAYER_DEFS) out[d.key] = false;
  return out;
}

export function anyTacticalLayerOn(flags) {
  return TACTICAL_LAYER_DEFS.some((d) => !!(flags && flags[d.key]));
}

function posOf(u) {
  if (!u) return null;
  const p = u.position ?? u.pos ?? u;
  if (p && isNum(p.lat) && isNum(p.lon)) return { lat: p.lat, lon: p.lon };
  if (typeof u.mgrs === "string") {
    try { const ll = mgrsToLatLon(u.mgrs); return { lat: ll.lat, lon: ll.lon }; } catch { return null; }
  }
  return null;
}

const DEFAULT_SENSOR_RANGE_M = 600;
const DEFAULT_WEAPON_RANGE_M = 400;

/** Собирает геометрию включённых тактических слоёв 9.2/9.4 из состояния боя. */
export function buildTacticalOverlayGeometry(state = {}, opts = {}) {
  const units = Array.isArray(state.units) ? state.units : [];
  const visibleEnemy = new Set(Array.isArray(state.intelVisibleEnemyIds) ? state.intelVisibleEnemyIds : []);
  for (const c of state.intelView?.enemyContacts || []) {
    if (c && !c.stale && (c.unitId || c.id)) visibleEnemy.add(c.unitId || c.id);
  }
  const enemyShown = (u) => !state.fowEnabled || visibleEnemy.has(u.id) || u.revealedByReplay === true;

  const rangeRings = [];
  const fireSectors = [];
  const fireVectors = [];
  for (const u of units) {
    const p = posOf(u);
    if (!p) continue;
    const side = sideGroupOf(u.side);
    if (side === "rf" && !enemyShown(u)) continue;
    const sensorR = [u.sensorRangeM, u.observationRangeM, u.observationSector?.rangeM].find(isNum) ?? DEFAULT_SENSOR_RANGE_M;
    const weaponR = [u.weaponRangeM, u.maxRangeM, u.weapon?.maxRangeM, u.weapons?.[0]?.maxRangeM].find(isNum) ?? DEFAULT_WEAPON_RANGE_M;
    rangeRings.push({ ...p, radiusM: sensorR, kind: "sensor", side });
    rangeRings.push({ ...p, radiusM: weaponR, kind: "weapon", side });

    if (isNum(u.sectorBearingDeg) && (u.tacticalAction === "ambush" || u.ambush === true || !u.observationSector)) {
      fireSectors.push({ ...p, bearingDeg: u.sectorBearingDeg, arcDeg: isNum(u.sectorArcDeg) ? u.sectorArcDeg : 60, rangeM: weaponR, side, kind: "ambush" });
    }
    if (u.observationSector && isNum(u.observationSector.bearingDeg)) {
      fireSectors.push({
        ...p,
        bearingDeg: u.observationSector.bearingDeg,
        arcDeg: isNum(u.observationSector.arcDeg) ? u.observationSector.arcDeg : 60,
        rangeM: isNum(u.observationSector.rangeM) ? u.observationSector.rangeM : sensorR,
        side,
        kind: "observation",
      });
    }
    if (u.fireTargetId) {
      const t = units.find((o) => o.id === u.fireTargetId);
      const tp = posOf(t);
      if (tp && (sideGroupOf(t.side) === "zsu" || enemyShown(t))) fireVectors.push({ from: p, to: tp, side });
    }
  }

  const commsLines = [];
  const hqs = Array.isArray(state.hq) ? state.hq : [];
  for (const hq of hqs) {
    const hp = posOf(hq);
    if (!hp) continue;
    const hs = sideGroupOf(hq.side);
    if (hs === "rf" && state.fowEnabled && !opts.replay) continue;
    for (const u of units) {
      if (sideGroupOf(u.side) !== hs) continue;
      const up = posOf(u);
      if (!up) continue;
      const lost = u.comms?.status === "lost" || u.comms?.nocomm === true || u.nocomm === true;
      commsLines.push({ from: hp, to: up, side: hs, lost });
    }
  }

  const cbr = [];
  for (const ev of Array.isArray(state.sensorEvents) ? state.sensorEvents : []) {
    if (!ev || !(ev.kind === "cbr_live" || ev.type === "cbr")) continue;
    const origin = posOf(ev.radarPosition ?? ev.radar ?? ev.origin ?? null);
    const est = posOf(ev.estimatedPosition ?? ev.position ?? ev.target ?? null);
    if (origin) cbr.push({ ...origin, radiusM: isNum(ev.rangeM) ? ev.rangeM : 15000, kind: "radar", labelRu: "КБР" });
    if (est) cbr.push({ ...est, radiusM: isNum(ev.errorRadiusM) ? Math.max(40, ev.errorRadiusM) : 120, kind: "impact", labelRu: "Засечка КБР" });
  }
  if (Array.isArray(state.cbrRadars)) {
    for (const rr of state.cbrRadars) {
      const p = posOf(rr);
      if (p) cbr.push({ ...p, radiusM: isNum(rr.rangeM) ? rr.rangeM : 15000, kind: "radar", labelRu: rr.labelRu || "КБР" });
    }
  }
  return { rangeRings, fireSectors, fireVectors, commsLines, cbr };
}

/** Линейка: клик А → клик Б. Возвращает новое состояние линейки. */
export function advanceRuler(ruler, point) {
  const cur = ruler && typeof ruler === "object" ? ruler : { a: null, b: null };
  const p = point && isNum(point.lat) && isNum(point.lon) ? { lat: point.lat, lon: point.lon, mgrs: point.mgrs ?? null } : null;
  if (!p) return { ...cur };
  if (!cur.a || cur.b) return { a: p, b: null, distanceM: null, azimuthDeg: null };
  const distanceM = r0(distanceMeters(cur.a, p));
  const az = r0(azimuthDeg(cur.a, p)) % 360;
  return { a: cur.a, b: p, distanceM, azimuthDeg: az };
}

export function formatRulerLabel(ruler) {
  if (!ruler || !ruler.a) return "Линейка: кликните точку А";
  if (!ruler.b) return "Линейка: точка А задана, кликните точку Б";
  return "Линейка: " + ruler.distanceM + " м · азимут " + String(ruler.azimuthDeg).padStart(3, "0") + "°";
}

// ------------------------------------------------------------------ 9.3 Справка по точке

const PRECIP_RU = Object.freeze({ none: "без осадков", rain: "дождь", snow: "снег", drizzle: "морось", fog: "туман", sleet: "мокрый снег" });

export function formatLocalWeatherRu(weather, state = {}) {
  const env = weather?.environment && typeof weather.environment === "object" ? weather.environment : (weather || {});
  const parts = [];
  if (env.labelRu) parts.push(String(env.labelRu));
  else if (env.precipitation) parts.push(PRECIP_RU[String(env.precipitation).toLowerCase()] ?? String(env.precipitation));
  if (isNum(env.temperatureC)) parts.push(r0(env.temperatureC) + " °C");
  if (isNum(env.visibilityM)) parts.push("видимость " + (env.visibilityM >= 1000 ? r1(env.visibilityM / 1000) + " км" : r0(env.visibilityM) + " м"));
  const wind = isNum(env.windSpeedMps) ? env.windSpeedMps : env.windMps;
  if (isNum(wind)) parts.push("ветер " + r1(wind) + " м/с");
  const zones = Array.isArray(weather?.activeZoneLabelsRu) ? weather.activeZoneLabelsRu.filter(Boolean) : [];
  if (zones.length) parts.push("зоны: " + zones.join(", "));
  if (!parts.length) {
    const clock = state?.clock ? ", " + state.clock : "";
    return "базовая погода сценария" + clock;
  }
  return parts.join(", ");
}

/** Структурированная справка по точке карты (9.3). */
export function describeMapPointForCard(worldPos, state = {}, opts = {}) {
  const info = inspectMapPoint(worldPos, state, opts);
  const soilRu = info.soil?.soilClassRu ?? info.soil?.labelRu ?? worldPos?.soil?.textureRu ?? "нет данных";
  const landRu = info.landCover?.labelRu ?? "открытое поле";
  return {
    mgrs: info.mgrs ?? worldPos?.mgrs ?? "—",
    elevationM: info.elevationM,
    skylineElevationM: info.skylineElevationM,
    obstacleHeightM: info.obstacleHeightM,
    landCoverRu: landRu,
    soilRu,
    slopeDeg: info.slopeDeg,
    weatherRu: formatLocalWeatherRu(info.weather, state),
    raw: info,
  };
}


function finiteCoord(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * UTM точки без NaN: eastingM ?? easting (и utm.*), иначе пересчёт из lat/lon или MGRS.
 * Возвращает null, если конечных координат получить нельзя.
 */
export function resolvePointUtm(worldPos) {
  if (!worldPos || typeof worldPos !== "object") return null;
  const u = worldPos.utm && typeof worldPos.utm === "object" ? worldPos.utm : {};
  const e = finiteCoord(worldPos.eastingM) ?? finiteCoord(worldPos.easting) ?? finiteCoord(u.eastingM) ?? finiteCoord(u.easting);
  const n = finiteCoord(worldPos.northingM) ?? finiteCoord(worldPos.northing) ?? finiteCoord(u.northingM) ?? finiteCoord(u.northing);
  if (e !== null && n !== null) return { eastingM: e, northingM: n, zone: u.zone ?? worldPos.zone ?? null, hemisphere: u.hemisphere ?? worldPos.hemisphere ?? "N" };
  let lat = finiteCoord(worldPos.lat);
  let lon = finiteCoord(worldPos.lon);
  if ((lat === null || lon === null) && typeof worldPos.mgrs === "string") {
    try { const ll = mgrsToLatLon(worldPos.mgrs); lat = finiteCoord(ll?.lat); lon = finiteCoord(ll?.lon); } catch { /* нет координат */ }
  }
  if (lat === null || lon === null) return null;
  try {
    const c = latLonToUtm(lat, lon);
    const ce = finiteCoord(c?.eastingM) ?? finiteCoord(c?.easting);
    const cn = finiteCoord(c?.northingM) ?? finiteCoord(c?.northing);
    if (ce === null || cn === null) return null;
    return { eastingM: ce, northingM: cn, zone: c.zone ?? null, hemisphere: c.hemisphere ?? "N" };
  } catch {
    return null;
  }
}

export function buildMapPointCardHtml(worldPos, state = {}, opts = {}) {
  let d;
  try {
    d = describeMapPointForCard(worldPos, state, opts);
  } catch {
    d = null;
  }
  const utm = resolvePointUtm(worldPos);
  const utmStr = utm ? (utm.zone ? utm.zone + (utm.hemisphere || "N") + " " : "") + r0(utm.eastingM) + "E / " + r0(utm.northingM) + "N" : "—";
  const coords = isNum(worldPos?.lat) && isNum(worldPos?.lon) ? worldPos.lat.toFixed(5) + ", " + worldPos.lon.toFixed(5) : "—";
  const rows = d ? [
    ["MGRS", d.mgrs],
    ["Высота земли", r1(d.elevationM) + " м"],
    ["Skyline", r1(d.skylineElevationM) + " м" + (d.obstacleHeightM > 0 ? " (препятствие " + r1(d.obstacleHeightM) + " м)" : "")],
    ["Местность / грунт", d.landCoverRu + " / " + d.soilRu],
    ["Уклон", r1(d.slopeDeg) + "°"],
    ["Локальная погода", d.weatherRu],
  ] : [["MGRS", worldPos?.mgrs ?? "—"]];
  return `
      <button id="infoClose" type="button" aria-label="Закрыть справку">✕</button>
      <b>Точка AO · MGRS</b>
      <dl class="tp-point-grid" data-tp="pointCard">
        ${rows.map(([k, v]) => `<dt>${escHtml(k)}</dt><dd${k === "MGRS" ? "><b>" + escHtml(v) + "</b>" : ">" + escHtml(v)}</dd>`).join("")}
      </dl>
      <div class="muted">UTM: ${escHtml(utmStr)}</div>
      <div class="muted">Координаты: ${escHtml(coords)}</div>
    `;
}

// ------------------------------------------------------------------ 9.5 Состав сил (OOB)

/** Готовит вход для buildOobHotspotView: стороны ЗСУ/РФ -> blue/red, контакты — только обнаруженные. */
export function buildOobInput(state = {}) {
  const units = Array.isArray(state.units) ? state.units : [];
  const friendlyUnits = units.filter((u) => u && sideGroupOf(u.side) === "zsu").map((u) => ({
    id: u.id, name: u.shortName || u.name || u.id, side: "blue", position: u.position, mgrs: u.mgrs,
  }));
  const contacts = [];
  const seen = new Set();
  for (const c of state.intelView?.enemyContacts || []) {
    if (!c || c.stale) continue;
    const id = String(c.unitId || c.contactId || c.id || "");
    const position = c.estimatedPosition || c.position;
    if (!position) continue;
    const real = units.find((u) => u.id === (c.unitId || c.id));
    contacts.push({ id: id || "contact_" + contacts.length, labelRu: real?.shortName || real?.name || c.labelRu || ("Контакт " + id), side: "red", position, contactLevel: c.contactLevel ?? "detected" });
    if (c.unitId) seen.add(c.unitId);
  }
  if (!state.fowEnabled) {
    for (const u of units) {
      if (!u || sideGroupOf(u.side) !== "rf" || seen.has(u.id)) continue;
      contacts.push({ id: u.id, labelRu: u.shortName || u.name || u.id, side: "red", position: u.position, contactLevel: "identified" });
    }
  } else if (!contacts.length && Array.isArray(state.intelVisibleEnemyIds)) {
    for (const id of state.intelVisibleEnemyIds) {
      const u = units.find((x) => x.id === id);
      if (u) contacts.push({ id: u.id, labelRu: u.shortName || u.name || u.id, side: "red", position: u.position, contactLevel: "identified" });
    }
  }
  return { friendlyUnits, contacts };
}

/** Дистанция для OOB — целые метры (499.01 → 499). */
export function fmtDistM(v) {
  const n = Number(v);
  return Number.isFinite(n) ? String(Math.round(n)) : "—";
}

export function buildOobViewModel(state = {}, opts = {}) {
  const input = buildOobInput(state);
  const view = buildOobHotspotView({}, { friendlyUnits: input.friendlyUnits, contacts: input.contacts, friendlySide: "blue", ...opts });
  return view;
}

// ------------------------------------------------------------------ 9.6 Отказ огня

export function evaluateFireOrderForUi(attacker, target, state = {}, opts = {}) {
  return evaluateFireOrderAllocation(attacker, target, state, opts);
}

export function buildFireRefusalModel(result) {
  const hard = Array.isArray(result?.hardBlocks) ? result.hardBlocks : [];
  const soft = Array.isArray(result?.softBlocks) ? result.softBlocks : [];
  return {
    blocked: hard.length > 0 || soft.length > 0,
    hard: hard.map((b) => ({ code: b.code, reasonRu: b.reasonRu })),
    soft: soft.map((b) => ({ code: b.code, reasonRu: b.reasonRu })),
    allowManualOverride: result?.allowManualOverride === true,
    overrideLabelRu: result?.allowManualOverride === true ? "Всё равно выстрелить" : null,
    summaryRu: result?.summaryRu ?? "",
  };
}

// ------------------------------------------------------------------ 10.2 / 10.3 Сохранение и повтор

export function createManualBattleRecording(historyOrState, meta = {}) {
  const rec = saveBattleRecording(historyOrState, { ...meta, saveMode: "manual" });
  return rec;
}

export function describeRecordingRu(rec) {
  const n = rec?.snapshots?.length ?? 0;
  const title = rec?.meta?.titleRu ?? "Сохранённый бой";
  return "Бой сохранён вручную: «" + title + "», снимков ходов: " + n + " (ходов " + (rec?.meta?.firstTurn ?? "?") + "–" + (rec?.meta?.lastTurn ?? "?") + ")";
}

export { loadBattleRecording, serializeBattleRecording, createReplayController, REPLAY_PLAYBACK_SPEEDS };

// ------------------------------------------------------------------ 10.4 ОВТ

let ovtCache = null;
export function getOvtCatalogCached() {
  if (!ovtCache) ovtCache = buildOvtCatalog();
  return ovtCache;
}

export function queryOvtCatalog(query = {}) {
  return filterOvtCatalog(getOvtCatalogCached(), query);
}

export const OVT_SIDE_FILTERS = Object.freeze([
  Object.freeze({ id: "all", labelRu: "Все" }),
  Object.freeze({ id: "zsu", labelRu: "ЗСУ" }),
  Object.freeze({ id: "rf", labelRu: "РФ" }),
]);

// ------------------------------------------------------------------ 10.6 Резерв и штаб

export const DEFAULT_BATTALION_RESERVES = Object.freeze([
  Object.freeze({ id: "bn_res_1", nameRu: "Резервный мехвзвод батальона", side: "zsu", type: "mechanized_platoon", echelon: "platoon" }),
  Object.freeze({ id: "bn_res_2", nameRu: "Резервное танковое отделение батальона", side: "zsu", type: "tank_section", echelon: "section" }),
]);

export function ensureHigherHqState(state) {
  if (state.higherHqState && state.higherHqState.higherHq && state.higherHqState.battalionReserves) return state.higherHqState;
  const reserves = Array.isArray(state.battalionReserveUnits) && state.battalionReserveUnits.length
    ? state.battalionReserveUnits
    : DEFAULT_BATTALION_RESERVES.map((r) => ({ ...r }));
  state.higherHqState = createHigherHqState({ side: "zsu", reserves, turn: Number.isFinite(state.turn) ? state.turn : 0, seed: state.seed ?? 10601 });
  return state.higherHqState;
}

export const RESERVE_STATUS_RU = Object.freeze({
  in_reserve: "в резерве",
  deploying: "выдвигается",
  committed: "введён в бой",
});

export const HQ_REQUEST_STATUS_RU = Object.freeze({
  approved: "утверждён",
  executing: "выполняется",
  completed: "выполнен",
  denied: "отказ",
});

export function buildReservePanelModel(hqState) {
  const pool = hqState?.battalionReserves;
  const hq = hqState?.higherHq;
  return {
    battalionCommsOk: pool?.battalionCommsOk !== false,
    reserves: (pool?.units || []).map((u) => ({
      id: u.id,
      nameRu: u.nameRu,
      status: u.status,
      statusRu: RESERVE_STATUS_RU[u.status] ?? u.status,
      available: u.status === "in_reserve" && !u.spawned,
      deployRemainingTurns: u.deployRemainingTurns ?? 0,
      entryMgrs: u.entryPoint?.mgrs ?? null,
    })),
    hqLabelRu: hq?.labelRu ?? "Старший начальник",
    hqCommsOk: hq?.hqCommsOk !== false,
    salvosRemaining: hq?.salvosRemaining ?? 0,
    maxSalvos: hq?.maxSalvos ?? 0,
    reconRemaining: hq?.reconRemaining ?? 0,
    maxReconRequests: hq?.maxReconRequests ?? 0,
    requests: (hq?.requests || []).map((r) => ({
      id: r.id,
      type: r.type,
      labelRu: r.labelRu,
      assetLabelRu: r.assetLabelRu ?? "",
      status: r.status,
      statusRu: HQ_REQUEST_STATUS_RU[r.status] ?? r.status,
      targetMgrs: r.target?.mgrs ?? null,
      reasonRu: r.reasonRu ?? "",
    })),
    salvoPresets: Object.values(HIGHER_FIRE_SALVO_PRESETS).map((p) => ({ id: p.id, labelRu: p.labelRu })),
    reconPresets: Object.values(HIGHER_RECON_ASSET_PRESETS).map((p) => ({ id: p.id, labelRu: p.labelRu })),
  };
}

export { commitBattalionReserve, requestHigherHqSupport, OVT_CATEGORIES, OVT_CATALOG_TITLE };

// ================================================================== DOM: панели и модалки

/**
 * Монтирует UI Блоков 9/10 поверх живого HUD.
 * deps: { root, state, mapLayer, addLog(kind, text), showFlash(text), renderAll(), closeDrawer(),
 *         getHistoryStore(), getStorage(), assignFireTarget(unitId, targetId), triggerDownload(name, text) }
 */
export function mountTacticalPanels(deps) {
  const doc = document;
  const { root, state, mapLayer } = deps;
  const addLog = deps.addLog || (() => {});
  const showFlash = deps.showFlash || (() => {});
  const renderAll = deps.renderAll || (() => {});
  const closeDrawer = deps.closeDrawer || (() => {});

  const flags = defaultTacticalLayerFlags();
  mapLayer.setTacticalLayers(flags);
  let losPreset = "infantry";
  let losObserverPoint = null; // точка наблюдателя LOS, выбранная на карте
  let losPickMode = false;
  let ruler = { a: null, b: null };
  let hqPick = null; // { kind: "reserve"|"salvo"|"recon", id }
  let savedRecording = null;
  let replay = null; // { controller, timer, recording }
  let openModal = null;

  const mk = (tag, cls, html) => {
    const el = doc.createElement(tag);
    if (cls) el.className = cls;
    if (html !== undefined) el.innerHTML = html;
    return el;
  };

  // ---------- модальное окно общего вида
  const modal = mk("section", "tp-modal", `
    <div class="tp-card" role="dialog" aria-modal="true">
      <div class="tt-drawer-head"><span data-tp="modalTitle"></span><button class="tt-drawer-close" type="button" data-tp="modalClose" aria-label="Закрыть">✕</button></div>
      <div class="tp-body" data-tp="modalBody"></div>
    </div>`);
  modal.hidden = true;
  modal.setAttribute("data-tp", "modal");
  (root || doc.body).appendChild(modal);
  const modalTitle = modal.querySelector('[data-tp="modalTitle"]');
  const modalBody = modal.querySelector('[data-tp="modalBody"]');
  modal.querySelector('[data-tp="modalClose"]').addEventListener("click", () => closeModal());
  modal.addEventListener("click", (ev) => { if (ev.target === modal) closeModal(); });

  function showModal(kind, title, html) {
    openModal = kind;
    modal.dataset.kind = kind;
    modalTitle.textContent = title;
    modalBody.innerHTML = html;
    modal.hidden = false;
    return modalBody;
  }
  function closeModal() {
    openModal = null;
    modal.hidden = true;
  }

  // ---------- нижняя панель повтора
  const replayBar = mk("div", "tp-replay-bar");
  replayBar.hidden = true;
  replayBar.setAttribute("data-tp", "replayBar");
  replayBar.setAttribute("role", "toolbar");
  replayBar.setAttribute("aria-label", "Повтор боя");
  (root || doc.body).appendChild(replayBar);

  // ---------- плашка отказа огня
  const fireCard = mk("div", "tp-fire-card");
  fireCard.hidden = true;
  fireCard.setAttribute("data-tp", "fireRefusal");
  fireCard.setAttribute("role", "alertdialog");
  (root || doc.body).appendChild(fireCard);

  // ---------- строка статуса линейки / выбора точки
  const hint = mk("div", "tp-hint");
  hint.hidden = true;
  hint.setAttribute("data-tp", "hint");
  (root || doc.body).appendChild(hint);
  function setHint(text, clearable) {
    if (!text) { hint.hidden = true; hint.innerHTML = ""; return; }
    hint.innerHTML = `<span>${escHtml(text)}</span>` + (clearable ? `<button type="button" data-tp="hintClear">Сбросить</button>` : "");
    hint.hidden = false;
    hint.querySelector('[data-tp="hintClear"]')?.addEventListener("click", () => {
      ruler = { a: null, b: null };
      losPickMode = false;
      hqPick = null;
      syncOverlays();
      updateHint();
    });
  }
  function updateHint() {
    if (hqPick) return setHint("Укажите точку на карте для " + (hqPick.kind === "reserve" ? "ввода резерва" : hqPick.kind === "salvo" ? "залпа" : "доразведки"), true);
    if (losPickMode) return setHint("LOS: кликните точку наблюдателя на карте", true);
    if (flags.ruler) return setHint(formatRulerLabel(ruler), !!(ruler.a));
    setHint(null);
  }

  // ------------------------------------------------------------------ слои
  function viewportBoundsUtm(padM = 200) {
    const vp = mapLayer.getViewport();
    const w = vp.width || 800;
    const h = vp.height || 600;
    const corners = [vp.screenToWorld(0, 0), vp.screenToWorld(w, 0), vp.screenToWorld(0, h), vp.screenToWorld(w, h)];
    const es = corners.map((c) => c.eastingM ?? c.utm?.eastingM).filter(isNum);
    const ns = corners.map((c) => c.northingM ?? c.utm?.northingM).filter(isNum);
    if (!es.length || !ns.length) return null;
    return { minX: Math.min(...es) - padM, maxX: Math.max(...es) + padM, minY: Math.min(...ns) - padM, maxY: Math.max(...ns) + padM };
  }

  function stepForBounds(b, targetCells) {
    const span = Math.max(b.maxX - b.minX, b.maxY - b.minY);
    return Math.max(25, Math.ceil(span / targetCells / 5) * 5);
  }

  function currentLosObserver() {
    if (losObserverPoint) return losObserverPoint;
    const sel = (state.units || []).find((u) => u.id === state.selectedUnitId);
    if (sel?.position) return { lat: sel.position.lat, lon: sel.position.lon };
    const f = (state.units || []).find((u) => sideGroupOf(u.side) === "zsu");
    return f?.position ? { lat: f.position.lat, lon: f.position.lon } : null;
  }

  function syncOverlays() {
    const data = { ...buildTacticalOverlayGeometry(state, { replay: !!replay }), ruler: flags.ruler ? ruler : null };
    try {
      if (flags.elevation) {
        const b = viewportBoundsUtm();
        const g = b ? awaitlessElevation(b) : null;
        // цвет ячейки передаётся в слой карты под именем tint
        data.elevationGrid = g ? { ...g, cells: g.cells.map((c) => ({ x: c.x, y: c.y, tint: c.colorHex })) } : null;
      } else data.elevationGrid = null;
    } catch { data.elevationGrid = null; }
    try {
      if (flags.losField) {
        const o = currentLosObserver();
        data.losField = o ? computeLos(o) : null;
      } else data.losField = null;
    } catch { data.losField = null; }
    mapLayer.setTacticalOverlayData(data);
  }

  // импорты вычислений — лениво через уже импортированный модуль
  function awaitlessElevation(b) {
    return overlaysMod.computeElevationColorGrid(b, { stepM: stepForBounds(b, 48) });
  }
  function computeLos(o) {
    return overlaysMod.computeLosField(o, { radiusM: 1200, stepM: 60, targetHeightPreset: losPreset });
  }

  function setLayer(key, on) {
    if (!(key in flags)) return false;
    flags[key] = !!on;
    if (key === "ruler" && !on) ruler = { a: null, b: null };
    mapLayer.setTacticalLayers({ [key]: flags[key] });
    syncOverlays();
    updateHint();
    return flags[key];
  }

  function layersPanelHtml() {
    const rows = TACTICAL_LAYER_DEFS.map((d) => `
      <button type="button" class="tt-layer-row tp-layer-row" data-tp-layer="${d.key}" aria-pressed="${!!flags[d.key]}">
        <span class="tt-layer-txt"><strong>${escHtml(d.labelRu)}</strong><small>${escHtml(d.subRu)}</small></span>
        <span class="tt-toggle" aria-hidden="true"></span>
      </button>`).join("");
    const heights = LOS_HEIGHT_OPTIONS.map((h) => `<button type="button" class="tp-seg" data-tp-los-preset="${h.id}" aria-pressed="${losPreset === h.id}">${escHtml(h.labelRu)}</button>`).join("");
    const curBase = typeof mapLayer.getTopoProvider === "function" ? mapLayer.getTopoProvider() : "opentopomap";
    const baseHtml = BASEMAP_OPTIONS.map((b) => `<button type="button" class="tp-seg" data-tp-basemap="${b.id}" aria-pressed="${curBase === b.id}">${escHtml(b.labelRu)}</button>`).join("");
    const b3d = typeof mapLayer.getBuildings3d === "function" ? !!mapLayer.getBuildings3d() : false;
    return `
      <div class="tp-layers" data-tp="layersPanel">
        <div class="tp-section-title">Подложка карты <small>офлайн — векторный фон</small></div>
        <div class="tp-los-opts tp-basemap" data-tp="basemap">${baseHtml}</div>
        <button type="button" class="tt-layer-row tp-layer-row" data-tp-buildings3d aria-pressed="${b3d}">
          <span class="tt-layer-txt"><strong>3D-здания</strong><small>Объёмная экструзия контуров зданий на 2D-карте, выключено по умолчанию</small></span>
          <span class="tt-toggle" aria-hidden="true"></span>
        </button>
        <div class="tp-section-title">Тактические слои <small>все выключены по умолчанию</small></div>
        ${rows}
        <div class="tp-los-opts" data-tp="losHeight">
          <span>Высота цели LOS:</span>${heights}
          <button type="button" class="tp-seg" data-tp="losPick" aria-pressed="${!!losObserverPoint}">${losObserverPoint ? "Наблюдатель: точка" : "Наблюдатель: отряд"}</button>
        </div>
      </div>`;
  }

  function bindLayersPanel(host) {
    host.querySelectorAll("[data-tp-layer]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.dataset.tpLayer;
        setLayer(key, !flags[key]);
        btn.setAttribute("aria-pressed", String(!!flags[key]));
      });
    });
    host.querySelectorAll("[data-tp-basemap]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.tpBasemap;
        try { mapLayer.setTopoProvider(id); } catch { /* неизвестная подложка */ }
        const cur = typeof mapLayer.getTopoProvider === "function" ? mapLayer.getTopoProvider() : id;
        host.querySelectorAll("[data-tp-basemap]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.tpBasemap === cur)));
      });
    });
    host.querySelector("[data-tp-buildings3d]")?.addEventListener("click", (ev) => {
      const btn = ev.currentTarget;
      const next = !(typeof mapLayer.getBuildings3d === "function" && mapLayer.getBuildings3d());
      if (typeof mapLayer.setBuildings3d === "function") mapLayer.setBuildings3d(next);
      btn.setAttribute("aria-pressed", String(next));
    });
    host.querySelectorAll("[data-tp-los-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        losPreset = btn.dataset.tpLosPreset;
        host.querySelectorAll("[data-tp-los-preset]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.tpLosPreset === losPreset)));
        syncOverlays();
      });
    });
    host.querySelector('[data-tp="losPick"]')?.addEventListener("click", (ev) => {
      if (losObserverPoint) {
        losObserverPoint = null;
        losPickMode = false;
        ev.currentTarget.textContent = "Наблюдатель: отряд";
        syncOverlays();
        updateHint();
        return;
      }
      losPickMode = true;
      if (!flags.losField) setLayer("losField", true);
      closeDrawer();
      updateHint();
    });
  }

  // ------------------------------------------------------------------ инструменты в меню
  function decorateLayersDrawer() {
    const body = root?.querySelector('[data-tt="layersBody"]');
    if (!body) return;
    const tools = mk("div", "tp-tools", `
      <div class="tp-section-title">Инструменты</div>
      <div class="tp-tools-grid">
        <button type="button" class="tp-tool-btn" data-tp-open="oob">Состав сил (OOB)</button>
        <button type="button" class="tp-tool-btn" data-tp-open="reserves">Резерв и штаб</button>
        <button type="button" class="tp-tool-btn" data-tp-open="save">Сохранить бой</button>
        <button type="button" class="tp-tool-btn" data-tp-open="replay">Повтор боя</button>
      </div>
      <div class="tp-section-title">Справочник</div>
      <div class="tp-tools-grid">
        <button type="button" class="tp-tool-btn" data-tp-open="ovt">ОВТ</button>
      </div>
      ${layersPanelHtml()}
    `);
    body.appendChild(tools);
    bindLayersPanel(tools);
    tools.querySelectorAll("[data-tp-open]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const what = btn.dataset.tpOpen;
        closeDrawer();
        if (what === "oob") openOob();
        else if (what === "reserves") openReserves();
        else if (what === "ovt") openOvt();
        else if (what === "save") manualSave();
        else if (what === "replay") startReplay();
      });
    });
  }

  // ------------------------------------------------------------------ 9.5 OOB
  function oobRow(label, sub, target, kind) {
    const ll = cameraTargetToLatLon(target);
    return `<button type="button" class="tp-oob-row tp-oob-${kind}" data-tp-cam-lat="${ll ? ll.lat : ""}" data-tp-cam-lon="${ll ? ll.lon : ""}">
      <span>${escHtml(label)}</span>${sub ? `<small>${escHtml(sub)}</small>` : ""}</button>`;
  }

  function openOob() {
    const view = buildOobViewModel(state);
    const hot = view.hotspots.length ? view.hotspots.map((h) => `
      <div class="tp-oob-hot">
        <button type="button" class="tp-oob-hot-title" data-tp-cam-lat="${cameraTargetToLatLon(h.cameraTarget)?.lat ?? ""}" data-tp-cam-lon="${cameraTargetToLatLon(h.cameraTarget)?.lon ?? ""}">${escHtml(h.labelRu)} · ${fmtDistM(h.minDistanceM)} м</button>
        <div class="tp-oob-cols">
          <div>${h.friendly.map((f) => oobRow(f.name, f.nearestContactDistanceM != null ? fmtDistM(f.nearestContactDistanceM) + " м" : "", f.cameraTarget, "friendly")).join("")}</div>
          <div>${h.enemyContacts.map((c) => oobRow(c.labelRu, c.distanceM != null ? fmtDistM(c.distanceM) + " м" : "", c.cameraTarget, "enemy")).join("")}</div>
        </div>
      </div>`).join("") : `<div class="tp-empty">Горячих точек нет</div>`;
    const idle = view.friendlyIdle.length ? view.friendlyIdle.map((f) => oobRow(f.name, f.nearestContactDistanceM != null ? "ближайший контакт " + fmtDistM(f.nearestContactDistanceM) + " м" : "", f.cameraTarget, "friendly")).join("") : `<div class="tp-empty">—</div>`;
    const uneng = view.unengagedEnemyContacts.length ? view.unengagedEnemyContacts.map((c) => oobRow(c.labelRu, c.nearestFriendlyDistanceM != null ? "ближайшие свои " + fmtDistM(c.nearestFriendlyDistanceM) + " м" : "", c.cameraTarget, "enemy")).join("") : `<div class="tp-empty">—</div>`;
    const body = showModal("oob", "Состав сил (OOB)", `
      <div class="tp-oob" data-tp="oob">
        <div class="tp-section-title">Горячие точки / в контакте <small>свои ↔ противник</small></div>
        <div class="tp-oob-colheads"><span>Свои</span><span>Противник</span></div>
        ${hot}
        <div class="tp-section-title">Свои вне контакта</div>
        <div class="tp-oob-list">${idle}</div>
        <div class="tp-section-title">Контакты противника без наших</div>
        <div class="tp-oob-list">${uneng}</div>
      </div>`);
    body.querySelectorAll("[data-tp-cam-lat]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const lat = Number(btn.dataset.tpCamLat);
        const lon = Number(btn.dataset.tpCamLon);
        closeModal();
        if (Number.isFinite(lat) && Number.isFinite(lon)) smoothPanTo(lat, lon);
      });
    });
    return view;
  }

  function smoothPanTo(lat, lon, steps = 14) {
    const vp = mapLayer.getViewport();
    const from = { lat: vp.centerLat, lon: vp.centerLon };
    let i = 0;
    const tick = () => {
      i++;
      const t = i / steps;
      const e = 1 - Math.pow(1 - t, 3);
      mapLayer.centerOn(from.lat + (lat - from.lat) * e, from.lon + (lon - from.lon) * e);
      if (i < steps) setTimeout(tick, 16);
    };
    tick();
  }

  // ------------------------------------------------------------------ 9.6 отказ огня
  function showFireRefusal(unitId, targetId, result) {
    const m = buildFireRefusalModel(result);
    const shooter = (state.units || []).find((u) => u.id === unitId);
    const target = (state.units || []).find((u) => u.id === targetId);
    fireCard.innerHTML = `
      <div class="tp-fire-head"><strong>Отказ огня</strong><span>${escHtml(shooter?.shortName || shooter?.name || unitId)} → ${escHtml(target?.shortName || target?.name || targetId)}</span>
        <button type="button" class="tt-drawer-close" data-tp="fireClose" aria-label="Закрыть">✕</button></div>
      ${m.hard.length ? `<div class="tp-fire-group tp-fire-hard" data-tp="hardBlocks"><b>Жёсткие физические запреты</b><ul>${m.hard.map((b) => `<li>${escHtml(b.reasonRu)}</li>`).join("")}</ul></div>` : ""}
      ${m.soft.length ? `<div class="tp-fire-group tp-fire-soft" data-tp="softBlocks"><b>Мягкие ограничения ROE/WRA</b><ul>${m.soft.map((b) => `<li>${escHtml(b.reasonRu)}</li>`).join("")}</ul></div>` : ""}
      <div class="tp-fire-actions">
        ${m.allowManualOverride ? `<button type="button" class="tt-btn primary" data-tp="fireOverride">Всё равно выстрелить</button>` : ""}
        <button type="button" class="tt-btn" data-tp="fireCancel">Отмена</button>
      </div>`;
    fireCard.hidden = false;
    fireCard.querySelector('[data-tp="fireClose"]').addEventListener("click", hideFireRefusal);
    fireCard.querySelector('[data-tp="fireCancel"]').addEventListener("click", hideFireRefusal);
    fireCard.querySelector('[data-tp="fireOverride"]')?.addEventListener("click", () => {
      hideFireRefusal();
      const res = deps.assignFireTarget(unitId, targetId, { manualOverride: true });
      if (shooter) shooter.fireManualOverride = true;
      addLog("приказ", `${shooter?.name || unitId}: ручное подтверждение «Всё равно выстрелить» по ${target?.name || targetId} вопреки: ${m.soft.map((b) => b.reasonRu).join("; ")}.`);
      showFlash(res?.ok ? "Огонь разрешён ручным подтверждением" : (res?.error || "Не удалось назначить цель"));
      renderAll();
    });
    return m;
  }
  function hideFireRefusal() { fireCard.hidden = true; }

  /** Проверка огневого приказа. Возвращает true, если приказ надо остановить (показан разбор). */
  function checkFireOrder(unitId, targetId, opts = {}) {
    if (!targetId || opts.manualOverride) { hideFireRefusal(); return false; }
    const shooter = (state.units || []).find((u) => u.id === unitId);
    const target = (state.units || []).find((u) => u.id === targetId);
    if (!shooter || !target) return false;
    let result;
    try { result = evaluateFireOrderForUi(shooter, target, state); } catch { return false; }
    const m = buildFireRefusalModel(result);
    if (!m.blocked) { hideFireRefusal(); return false; }
    showFireRefusal(unitId, targetId, result);
    addLog("приказ", `${shooter.name || unitId}: ${result.summaryRu}`);
    return true;
  }

  // ------------------------------------------------------------------ 10.2 сохранение
  function manualSave() {
    try {
      const store = deps.getHistoryStore?.();
      const rec = createManualBattleRecording(store || state, { titleRu: "Бой: " + (state.scenarioName || "Гостомель · AO") });
      savedRecording = rec;
      const json = serializeBattleRecording(rec);
      try { deps.getStorage?.()?.setItem(BATTLE_RECORDING_STORAGE_KEY, json); } catch { /* хранилище недоступно */ }
      const msg = describeRecordingRu(rec);
      addLog("система", msg + ". Автосохранение не используется — только ручное сохранение.");
      showFlash(msg);
      return rec;
    } catch (err) {
      showFlash("Не удалось сохранить бой: " + (err?.message || "ошибка"));
      return null;
    }
  }

  function loadSavedRecording() {
    if (savedRecording) return savedRecording;
    try {
      const json = deps.getStorage?.()?.getItem(BATTLE_RECORDING_STORAGE_KEY);
      if (json) { savedRecording = loadBattleRecording(json); return savedRecording; }
    } catch { /* повреждённая запись — игнорируем */ }
    return null;
  }

  // ------------------------------------------------------------------ 10.3 повтор
  function replaySourceRecording() {
    const saved = loadSavedRecording();
    if (saved) return { rec: saved, sourceRu: "сохранённый бой" };
    const store = deps.getHistoryStore?.();
    return { rec: saveBattleRecording(store || state, { titleRu: "Текущий бой (без сохранения)" }), sourceRu: "текущая история ходов" };
  }

  function renderReplayFrame() {
    if (!replay) return;
    const frame = replay.controller.getFrame();
    const st = replay.controller.getState();
    const view = { ...frame.state, units: frame.units, fowEnabled: false, fogOfWarLifted: true, selectedUnitId: null };
    mapLayer.render(view);
    syncOverlays();
    const slider = replayBar.querySelector('[data-tp="replaySlider"]');
    if (slider) slider.value = String(st.currentIndex);
    const label = replayBar.querySelector('[data-tp="replayLabel"]');
    if (label) label.textContent = `Ход ${st.currentTurn} · ${st.currentIndex + 1}/${st.totalTurns}`;
    const playBtn = replayBar.querySelector('[data-tp="replayPlay"]');
    if (playBtn) { playBtn.textContent = st.isPlaying ? "⏸" : "▶"; playBtn.setAttribute("aria-label", st.isPlaying ? "Пауза" : "Воспроизвести"); }
    replayBar.querySelectorAll("[data-tp-speed]").forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.tpSpeed) === st.playbackSpeed)));
    const sum = replayBar.querySelector('[data-tp="replaySummary"]');
    if (sum) sum.textContent = frame.summaryRu || "";
  }

  function stopReplayTimer() {
    if (replay?.timer) { clearInterval(replay.timer); replay.timer = null; }
  }

  function toggleReplayPlay() {
    if (!replay) return;
    const st = replay.controller.getState();
    if (st.isPlaying) {
      replay.controller.pause();
      stopReplayTimer();
    } else {
      if (st.currentIndex >= st.totalTurns - 1) replay.controller.seekTurn(0);
      replay.controller.play();
      stopReplayTimer();
      replay.timer = setInterval(() => {
        if (!replay) return;
        replay.controller.tickPlayback();
        if (!replay.controller.getState().isPlaying) stopReplayTimer();
        renderReplayFrame();
      }, 900);
    }
    renderReplayFrame();
  }

  function startReplay() {
    if (replay) exitReplay();
    let src;
    try { src = replaySourceRecording(); } catch (err) { showFlash("Повтор недоступен: " + (err?.message || "нет записи")); return null; }
    const controller = createReplayController(src.rec, { fogOfWarLifted: true });
    replay = { controller, timer: null, recording: src.rec };
    const total = controller.getState().totalTurns;
    replayBar.innerHTML = `
      <div class="tp-replay-title"><b>Повтор боя</b><small>без тумана войны · ${escHtml(src.sourceRu)}</small></div>
      <div class="tp-replay-controls">
        <button type="button" class="tp-rb" data-tp="replayBack" aria-label="Шаг назад">◀</button>
        <button type="button" class="tp-rb" data-tp="replayPlay" aria-label="Воспроизвести">▶</button>
        <button type="button" class="tp-rb" data-tp="replayFwd" aria-label="Шаг вперёд">▶</button>
        ${REPLAY_PLAYBACK_SPEEDS.map((s) => `<button type="button" class="tp-rb tp-speed" data-tp-speed="${s}" aria-pressed="${s === 1}">${s}x</button>`).join("")}
      </div>
      <div class="tp-replay-timeline">
        <input type="range" min="0" max="${Math.max(0, total - 1)}" step="1" value="0" data-tp="replaySlider" aria-label="Ход повтора">
        <span data-tp="replayLabel"></span>
      </div>
      <div class="tp-replay-summary" data-tp="replaySummary"></div>
      <button type="button" class="tp-rb tp-replay-exit" data-tp="replayExit">Выйти из повтора</button>`;
    replayBar.hidden = false;
    doc.body.classList.add("tp-replay-active");
    replayBar.querySelector('[data-tp="replayBack"]').addEventListener("click", () => { replay.controller.pause(); stopReplayTimer(); replay.controller.stepBackward(); renderReplayFrame(); });
    replayBar.querySelector('[data-tp="replayFwd"]').addEventListener("click", () => { replay.controller.pause(); stopReplayTimer(); replay.controller.stepForward(); renderReplayFrame(); });
    replayBar.querySelector('[data-tp="replayPlay"]').addEventListener("click", toggleReplayPlay);
    replayBar.querySelectorAll("[data-tp-speed]").forEach((b) => b.addEventListener("click", () => { replay.controller.setPlaybackSpeed(Number(b.dataset.tpSpeed)); renderReplayFrame(); }));
    replayBar.querySelector('[data-tp="replaySlider"]').addEventListener("input", (ev) => { replay.controller.pause(); stopReplayTimer(); replay.controller.seekTurn(Number(ev.target.value)); renderReplayFrame(); });
    replayBar.querySelector('[data-tp="replayExit"]').addEventListener("click", exitReplay);
    renderReplayFrame();
    return controller.getState();
  }

  function exitReplay() {
    if (!replay) return;
    stopReplayTimer();
    replay = null;
    replayBar.hidden = true;
    replayBar.innerHTML = "";
    doc.body.classList.remove("tp-replay-active");
    renderAll();
    syncOverlays();
  }

  // ------------------------------------------------------------------ 10.4 ОВТ
  const ovtFilter = { category: "all", side: "all", text: "" };
  function ovtListHtml() {
    const cat = getOvtCatalogCached();
    const list = queryOvtCatalog(ovtFilter);
    const rows = list.map((e) => `
      <div class="tp-ovt-row" data-ovt-id="${escHtml(e.id)}" data-ovt-side="${escHtml(e.side)}" data-ovt-category="${escHtml(e.category)}">
        <div class="tp-ovt-name"><strong>${escHtml(e.nameRu)}</strong><span class="tp-tag">${escHtml(e.sideRu)}</span></div>
        <div class="tp-ovt-sub">${escHtml(OVT_CATEGORIES[e.category]?.labelRu || e.category)}${e.subTypeRu ? " · " + escHtml(e.subTypeRu) : ""}</div>
        <div class="tp-ovt-sum">${escHtml(e.summaryRu)}</div>
      </div>`).join("");
    return { html: rows || `<div class="tp-empty">Ничего не найдено</div>`, count: list.length, total: cat.counts.total };
  }

  function openOvt() {
    const cat = getOvtCatalogCached();
    const cats = Object.values(OVT_CATEGORIES).sort((a, b) => a.order - b.order);
    const body = showModal("ovt", OVT_CATALOG_TITLE, `
      <div class="tp-ovt" data-tp="ovt">
        <div class="tp-ovt-filters">
          <input type="search" class="tp-input" data-tp="ovtSearch" placeholder="Поиск по названию или ТТХ" value="${escHtml(ovtFilter.text)}" aria-label="Поиск в справочнике ОВТ">
          <select class="tp-input" data-tp="ovtCategory" aria-label="Категория">
            <option value="all">Все категории</option>
            ${cats.map((c) => `<option value="${c.id}" ${ovtFilter.category === c.id ? "selected" : ""}>${escHtml(c.labelRu)}</option>`).join("")}
          </select>
          <div class="tp-seg-group" role="group" aria-label="Сторона">
            ${OVT_SIDE_FILTERS.map((s) => `<button type="button" class="tp-seg" data-tp-ovt-side="${s.id}" aria-pressed="${ovtFilter.side === s.id}">${s.labelRu}</button>`).join("")}
          </div>
        </div>
        <div class="tp-ovt-count" data-tp="ovtCount"></div>
        <div class="tp-ovt-list" data-tp="ovtList"></div>
      </div>`);
    const refresh = () => {
      const r = ovtListHtml();
      body.querySelector('[data-tp="ovtList"]').innerHTML = r.html;
      body.querySelector('[data-tp="ovtCount"]').textContent = `Показано ${r.count} из ${r.total}`;
    };
    body.querySelector('[data-tp="ovtSearch"]').addEventListener("input", (ev) => { ovtFilter.text = ev.target.value; refresh(); });
    body.querySelector('[data-tp="ovtCategory"]').addEventListener("change", (ev) => { ovtFilter.category = ev.target.value; refresh(); });
    body.querySelectorAll("[data-tp-ovt-side]").forEach((b) => b.addEventListener("click", () => {
      ovtFilter.side = b.dataset.tpOvtSide;
      body.querySelectorAll("[data-tp-ovt-side]").forEach((x) => x.setAttribute("aria-pressed", String(x.dataset.tpOvtSide === ovtFilter.side)));
      refresh();
    }));
    refresh();
    return cat.counts.total;
  }

  // ------------------------------------------------------------------ 10.6 резерв и штаб
  function defaultTargetPoint() {
    const sel = (state.units || []).find((u) => u.id === state.selectedUnitId && sideGroupOf(u.side) === "zsu");
    if (sel?.position) return { lat: sel.position.lat, lon: sel.position.lon };
    const vp = mapLayer.getViewport();
    return { lat: vp.centerLat, lon: vp.centerLon };
  }

  function hqLog(text) {
    addLog("штаб", text);
  }

  function commitReserve(unitId, point) {
    const hq = ensureHigherHqState(state);
    const res = commitBattalionReserve(hq, unitId, { entryPoint: point || defaultTargetPoint(), turn: state.turn ?? 0 });
    const last = hq.logRu[hq.logRu.length - 1];
    hqLog(last?.messageRu || (res.ok ? "Резерв введён" : res.reasonRu));
    showFlash(res.ok ? `Резерв «${res.nameRu}»: ${RESERVE_STATUS_RU[res.status] || res.status}` : res.reasonRu);
    if (res.ok && res.spawnedUnit) materializeReserve(res.spawnedUnit);
    renderAll();
    if (openModal === "reserves") openReserves();
    return res;
  }

  function materializeReserve(u) {
    if (!u || (state.units || []).some((x) => x.id === u.id)) return;
    let ll = null;
    if (isNum(u.position?.lat)) ll = u.position;
    else if (typeof u.mgrs === "string") { try { ll = mgrsToLatLon(u.mgrs); } catch { ll = null; } }
    if (!ll && isNum(u.position?.eastingM)) { try { ll = utmToLatLon(36, "N", u.position.eastingM, u.position.northingM); } catch { ll = null; } }
    if (!ll) return;
    state.units.push({ ...u, side: "zsu", position: { lat: ll.lat, lon: ll.lon }, soldiers: Array.isArray(u.soldiers) ? u.soldiers : [], suppression: 0, ammoPct: 100, color: "#93c5fd" });
  }

  function requestHq(type, point, assetId) {
    const hq = ensureHigherHqState(state);
    const res = requestHigherHqSupport(hq, { type, target: point || defaultTargetPoint(), assetId, turn: state.turn ?? 0 });
    const last = hq.logRu[hq.logRu.length - 1];
    hqLog(last?.messageRu || (res.ok ? "Запрос утверждён" : res.reasonRu));
    showFlash(res.ok ? `${res.request.labelRu}: утверждён (${res.request.target?.mgrs || ""})` : res.reasonRu);
    if (openModal === "reserves") openReserves();
    return res;
  }

  function openReserves() {
    const hq = ensureHigherHqState(state);
    const m = buildReservePanelModel(hq);
    const body = showModal("reserves", "Резерв и штаб", `
      <div class="tp-res" data-tp="reserves">
        <div class="tp-section-title">Резерв батальона <small>связь КП батальона: ${m.battalionCommsOk ? "есть" : "нет"}</small></div>
        <div class="tp-res-list">
          ${m.reserves.map((r) => `<div class="tp-res-row" data-reserve-id="${escHtml(r.id)}" data-reserve-status="${escHtml(r.status)}">
            <div><strong>${escHtml(r.nameRu)}</strong><small>${escHtml(r.statusRu)}${r.status === "deploying" ? ", осталось ходов: " + r.deployRemainingTurns : ""}${r.entryMgrs ? " · " + escHtml(r.entryMgrs) : ""}</small></div>
            <div class="tp-res-actions">
              <button type="button" class="tt-btn" data-tp-commit="${escHtml(r.id)}" ${r.available ? "" : "disabled"}>Ввести в бой</button>
              <button type="button" class="tt-btn" data-tp-commit-pick="${escHtml(r.id)}" ${r.available ? "" : "disabled"} title="Указать район ввода на карте">На карте</button>
            </div></div>`).join("") || `<div class="tp-empty">Резерв пуст</div>`}
        </div>
        <div class="tp-section-title">Запросы старшему начальнику <small>${escHtml(m.hqLabelRu)} · связь: ${m.hqCommsOk ? "есть" : "нет"}</small></div>
        <div class="tp-hq-grid">
          <label>Средство залпа<select class="tp-input" data-tp="salvoAsset">${m.salvoPresets.map((p) => `<option value="${p.id}">${escHtml(p.labelRu)}</option>`).join("")}</select></label>
          <div class="tp-res-actions">
            <button type="button" class="tt-btn" data-tp="reqSalvo">Залп артиллерии (осталось ${m.salvosRemaining}/${m.maxSalvos})</button>
            <button type="button" class="tt-btn" data-tp="reqSalvoPick">По точке на карте</button>
          </div>
          <label>Средство доразведки<select class="tp-input" data-tp="reconAsset">${m.reconPresets.map((p) => `<option value="${p.id}">${escHtml(p.labelRu)}</option>`).join("")}</select></label>
          <div class="tp-res-actions">
            <button type="button" class="tt-btn" data-tp="reqRecon">Доразведка (осталось ${m.reconRemaining}/${m.maxReconRequests})</button>
            <button type="button" class="tt-btn" data-tp="reqReconPick">По точке на карте</button>
          </div>
        </div>
        <div class="tp-section-title">Очередь запросов</div>
        <div class="tp-res-list" data-tp="hqRequests">
          ${m.requests.map((r) => `<div class="tp-res-row" data-hq-request="${escHtml(r.id)}"><div><strong>${escHtml(r.labelRu)}</strong><small>${escHtml(r.statusRu)}${r.assetLabelRu ? " · " + escHtml(r.assetLabelRu) : ""}${r.targetMgrs ? " · " + escHtml(r.targetMgrs) : ""}${r.reasonRu ? " · " + escHtml(r.reasonRu) : ""}</small></div></div>`).join("") || `<div class="tp-empty">Запросов нет</div>`}
        </div>
      </div>`);
    const salvoAsset = () => body.querySelector('[data-tp="salvoAsset"]')?.value;
    const reconAsset = () => body.querySelector('[data-tp="reconAsset"]')?.value;
    body.querySelectorAll("[data-tp-commit]").forEach((b) => b.addEventListener("click", () => commitReserve(b.dataset.tpCommit)));
    body.querySelectorAll("[data-tp-commit-pick]").forEach((b) => b.addEventListener("click", () => { hqPick = { kind: "reserve", id: b.dataset.tpCommitPick }; closeModal(); updateHint(); }));
    body.querySelector('[data-tp="reqSalvo"]').addEventListener("click", () => requestHq("higher_fire_salvo", null, salvoAsset()));
    body.querySelector('[data-tp="reqRecon"]').addEventListener("click", () => requestHq("higher_recon", null, reconAsset()));
    body.querySelector('[data-tp="reqSalvoPick"]').addEventListener("click", () => { hqPick = { kind: "salvo", assetId: salvoAsset() }; closeModal(); updateHint(); });
    body.querySelector('[data-tp="reqReconPick"]').addEventListener("click", () => { hqPick = { kind: "recon", assetId: reconAsset() }; closeModal(); updateHint(); });
    return m;
  }

  // ------------------------------------------------------------------ перехват кликов по карте
  /** Возвращает true, если клик обработан инструментами (линейка, выбор точки LOS / штаба). */
  function handleMapTap({ worldPos, hitUnits }) {
    if (!worldPos) return false;
    if (hqPick) {
      const pick = hqPick;
      hqPick = null;
      const pt = { lat: worldPos.lat, lon: worldPos.lon };
      if (pick.kind === "reserve") commitReserve(pick.id, pt);
      else requestHq(pick.kind === "salvo" ? "higher_fire_salvo" : "higher_recon", pt, pick.assetId);
      updateHint();
      return true;
    }
    if (losPickMode) {
      losPickMode = false;
      losObserverPoint = { lat: worldPos.lat, lon: worldPos.lon };
      syncOverlays();
      updateHint();
      return true;
    }
    if (flags.ruler && !(hitUnits && hitUnits.length)) {
      ruler = advanceRuler(ruler, worldPos);
      syncOverlays();
      updateHint();
      return true;
    }
    return false;
  }

  function onStateRendered() {
    if (replay) { renderReplayFrame(); return; }
    if (anyTacticalLayerOn(flags)) syncOverlays();
  }

  function onSelectionChanged() {
    if (flags.losField && !losObserverPoint) syncOverlays();
  }

  return {
    decorateLayersDrawer,
    handleMapTap,
    onStateRendered,
    onSelectionChanged,
    onViewportChanged() { if (!replay && (flags.elevation || flags.losField)) syncOverlays(); },
    isReplaying: () => !!replay,
    getLayerFlags: () => ({ ...flags }),
    setLayer,
    openOob,
    openOvt,
    openReserves,
    closeModal,
    manualSave,
    startReplay,
    exitReplay,
    checkFireOrder,
    hideFireRefusal,
    getRuler: () => ({ ...ruler }),
    getSavedRecording: () => savedRecording,
    getReplayState: () => (replay ? replay.controller.getState() : null),
    getHigherHqState: () => ensureHigherHqState(state),
    commitReserve,
    materializeReserve,
    requestHq,
  };
}

import * as overlaysMod from "../src/tactical_overlays.js";
