// src/higher_hq_reserves.js — Блок 10.6: Резерв батальона и запросы старшему начальнику
// Строго по военной иерархии:
//   1. Резерв батальона — штатные подразделения батальона, ещё не введённые в бой.
//      Ввод по приказу командира батальона (с проверкой связи и без клонирования).
//   2. Запросы старшему начальнику (бригада / сектор, выше батальона):
//      - higher_fire_salvo: огневые залпы бригадной ствольной/реактивной артиллерии;
//      - higher_recon: доразведка средствами старшего начальника (БпЛА/РТР/КБР).
//
// Чистый ES-модуль, 100% детерминизм через ./rng.js, без DOM, состояние сериализуемо в JSON.

import { createRng, hashSeed } from "./rng.js";
import ORBAT_CATALOG from "../data/orbat_catalog.json" with { type: "json" };
import {
  latLonToUtm,
  mgrsToUtm,
  utmToLatLon,
  utmToMgrs,
  distanceMeters,
} from "./mgrs.js";
import { battleHemisphere, withBattleFrame, scopedBattleFrame, missingBattleFrame, asBattleFrame, frameOfPoint, resolveBattleFrame, currentBattleFrame } from "./battle_grid_frame.js";

export const HIGHER_HQ_SCHEMA = "frago-mgrs-higher-hq-v1";
export const HIGHER_HQ_VERSION = "1.0.0";

export const RESERVE_UNIT_STATUSES = Object.freeze({
  IN_RESERVE: "in_reserve",
  DEPLOYING: "deploying",
  COMMITTED: "committed",
});

export const HIGHER_HQ_REQUEST_STATUSES = Object.freeze({
  APPROVED: "approved",
  EXECUTING: "executing",
  COMPLETED: "completed",
  DENIED: "denied",
});

export const HIGHER_HQ_REQUEST_TYPES = Object.freeze({
  higher_fire_salvo: Object.freeze({
    id: "higher_fire_salvo",
    labelRu: "Огневой залп старшего начальника",
    descriptionRu:
      "Огневой удар средствами бригадной ствольной или реактивной артиллерии, не входящими в штат батальона.",
    defaultLeadTimeTurns: 2,
    defaultDurationTurns: 1,
    defaultRadiusM: 180,
  }),
  higher_recon: Object.freeze({
    id: "higher_recon",
    labelRu: "Доразведка старшего начальника",
    descriptionRu:
      "Разведка заданного сектора силами бригадного БпЛА, комплекса РТР или РЛС КБР с передачей разведсводки.",
    defaultLeadTimeTurns: 1,
    defaultDurationTurns: 2,
    defaultRadiusM: 1500,
  }),
});

export const HIGHER_HQ_REQUEST_TYPE_LIST = Object.freeze(Object.keys(HIGHER_HQ_REQUEST_TYPES));

const HQ_STRUCTURE = ORBAT_CATALOG.higherHqSupport ?? { categories: {} };
const HQ_REFUSAL = HQ_STRUCTURE.refusalReasonsRu ?? {};

function hqStructureUnits(category) {
  // Доступны только средства штата выбранного батальона; выделения старшего начальника отключены.
  return [];
}

function hqSupportPresets(category) {
  return Object.freeze(Object.fromEntries(hqStructureUnits(category).map((u) => [u.id, Object.freeze({
    ...(u.support ?? {}),
    id: u.id,
    labelRu: u.labelRu ?? u.name,
    allowedSides: u.allowedSides,
  })])));
}

export const HIGHER_FIRE_SALVO_PRESETS = hqSupportPresets("fire");
export const HIGHER_RECON_ASSET_PRESETS = hqSupportPresets("recon");
export const HIGHER_ENGINEERING_ASSET_PRESETS = Object.freeze(Object.fromEntries(
  hqStructureUnits("engineering").map((u) => [u.id, u]),
));

function hqPresetsForSide(category, side) {
  const presets = category === "fire" ? HIGHER_FIRE_SALVO_PRESETS
    : category === "recon" ? HIGHER_RECON_ASSET_PRESETS
    : category === "engineering" ? HIGHER_ENGINEERING_ASSET_PRESETS : {};
  return Object.fromEntries(Object.entries(presets).filter(([, item]) =>
    Array.isArray(item.allowedSides) && item.allowedSides.includes(side)));
}

/** Средство запроса: только выделенное сценарием и присутствующее в штате. */
export function resolveGrantedHigherHqAsset(state, side, category, assetId) {
  const choices = resolveHigherHqGrants(state, side)[category] ?? [];
  const asset = assetId != null ? choices.find((x) => x.id === assetId) : choices[0];
  if (asset) return { ok: true, asset };
  const structural = hqPresetsForSide(category, grantSide(side));
  const outside = assetId == null || !Object.prototype.hasOwnProperty.call(structural, String(assetId));
  return { ok: false, reasonCode: outside ? "not_in_structure" : "not_granted", reasonRu: higherHqRefusalReason(category, side, assetId ?? null) };
}

/** Текст отказа; хранится в каталоге ОШС. */
export function higherHqRefusalReason(category, side, assetId = null) {
  return HQ_REFUSAL[category] ?? HQ_REFUSAL.notInStructure;
}

function grantSide(side) {
  const s = String(side ?? "").trim().toLowerCase();
  if (["zsu", "ua", "ukr", "ukraine", "blue", "friendly"].includes(s)) return "zsu";
  if (["rf", "rus", "russia", "red", "hostile"].includes(s)) return "rf";
  return s || null;
}

function grantForSide(g, side) {
  if (!g) return null;
  if (Array.isArray(g)) return g.length ? { side: null, assets: g } : null;
  if (typeof g !== "object" || g.granted === false || g.enabled === false) return null;
  if (g.side === undefined && (g.zsu !== undefined || g.rf !== undefined)) return grantForSide(g[side], side);
  if (g.side !== undefined && grantSide(g.side) !== side) return null;
  return g;
}

function chooseGranted(value, presets) {
  if (!Array.isArray(value)) return [];
  const ids = new Set(value.filter((x) => x != null).map((x) => String(typeof x === "object" ? (x.id ?? x.assetId ?? x.templateId) : x)));
  return Object.values(presets).filter((item) => ids.has(item.id));
}

function findHqGrant(state, side) {
  const s = grantSide(side);
  const grants = [
    state?.higherHqSupport,
    state?.scenario?.higherHqSupport,
    state?.sideTasks?.[s]?.higherHqSupport,
    state?.sideProfiles?.[s]?.higherHqSupport,
    state?.sandboxSetup?.higherHqSupport,
    state?.higherHqState?.higherHqSupport,
    state?.higherHqState?.granted === true ? state.higherHqState : null,
  ];
  for (const raw of grants) {
    const g = grantForSide(raw, s);
    if (g) return g;
  }
  return null;
}

function grantCategoryValues(g) {
  const common = g.assets ?? g.assetIds;
  return {
    fire: g.fire ?? g.fireAssets ?? g.salvoAssets ?? common ?? [],
    recon: g.recon ?? g.reconAssets ?? common ?? [],
    engineering: g.engineering ?? common ?? [],
  };
}

function grantId(x) {
  return x && typeof x === "object" ? (x.id ?? x.assetId ?? x.templateId ?? null) : x;
}

/** Отказы по выделенным сценарием средствам, которых нет в штате старшего начальника. */
export function listHigherHqGrantRefusals(state, side) {
  const s = grantSide(side);
  const g = findHqGrant(state, s);
  if (!g) return [];
  const refusals = [];
  for (const [category, value] of Object.entries(grantCategoryValues(g))) {
    if (value === false || value == null || (Array.isArray(value) && value.length === 0)) continue;
    const available = hqPresetsForSide(category, s);
    if (!Object.keys(available).length) {
      refusals.push({ side: s, category, assetId: null, reasonCode: "not_in_structure", reasonRu: HQ_REFUSAL[category] });
      continue;
    }
    if (!Array.isArray(value)) {
      // Общий старый список уже проверен в каждой категории.
      refusals.push({ side: s, category, assetId: null, reasonCode: "not_in_structure", reasonRu: HQ_REFUSAL.notInStructure });
      continue;
    }
    const common = g.assets ?? g.assetIds;
    if (value === common) continue;
    for (const raw of value) {
      const id = grantId(raw);
      if (typeof id !== "string" || !Object.prototype.hasOwnProperty.call(available, id)) {
        refusals.push({ side: s, category, assetId: typeof id === "string" ? id : null, reasonCode: "not_in_structure", reasonRu: HQ_REFUSAL.notInStructure });
      }
    }
  }
  const common = g.assets ?? g.assetIds;
  if (Array.isArray(common)) {
    for (const raw of common) {
      const id = grantId(raw);
      const found = ["fire", "recon", "engineering"].some((c) => typeof id === "string" && Object.prototype.hasOwnProperty.call(hqPresetsForSide(c, s), id));
      if (!found) refusals.push({ side: s, category: null, assetId: typeof id === "string" ? id : null, reasonCode: "not_in_structure", reasonRu: HQ_REFUSAL.notInStructure });
    }
  }
  return refusals;
}

/** Каждая категория выделяет только перечисленные в ней идентификаторы из штата. */
export function resolveHigherHqGrants(state, side) {
  const s = grantSide(side);
  const result = { fire: [], recon: [], engineering: [] };
  const g = findHqGrant(state, s);
  if (!g) return result;
  const values = grantCategoryValues(g);
  for (const category of Object.keys(result)) {
    result[category] = chooseGranted(values[category], hqPresetsForSide(category, s));
  }
  return result;
}

/** Выделенные сценарием инженерные подразделения старшего начальника. */
export function listHigherHqEngineering(state, side = state?.side) {
  return resolveHigherHqGrants(state, side).engineering.map((item) => ({
    id: item.id,
    assetId: item.id,
    templateId: item.id,
    category: "engineering",
    nameRu: item.name,
    labelRu: item.name,
    engineerType: item.root?.engineerType ?? null,
    echelon: item.root?.echelon ?? null,
    allocationEchelon: item.allocationEchelon ?? null,
    higherHq: true,
    available: true,
    reasonRu: "Выделено старшим начальником",
  }));
}

/** Копия выделенного шаблона инженерного подразделения; без выделения — отказ. */
export function getHigherHqEngineeringTemplate(state, assetId, side = state?.side) {
  const item = resolveHigherHqGrants(state, side).engineering.find((u) => u.id === assetId);
  if (!item) {
    return {
      ok: false,
      reasonCode: "not_granted",
      reasonRu: higherHqRefusalReason("engineering", side, assetId),
    };
  }
  return { ok: true, template: clone(item) };
}

// ---------------------------------------------------------------------------
// Вспомогательные функции
// ---------------------------------------------------------------------------

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function r1(v) {
  return Math.round(v * 10) / 10;
}

function r2(v) {
  return Math.round(v * 100) / 100;
}

function normalizeSide(side) {
  const s = String(side ?? "zsu").trim().toLowerCase();
  if (["rf", "rus", "russia", "red", "hostile"].includes(s)) return "rf";
  return "zsu";
}

function sideLabelRu(side) {
  return normalizeSide(side) === "rf" ? "РФ" : "ЗСУ";
}

function resolveHqFrame(_explicit, opts, units, originalFrame, fallback = null, asFrameOnly = false) {
  // Полная сетка резерва с началом локальных координат сохраняется как есть.
  if (originalFrame && Number.isFinite(originalFrame.zone) && Number.isFinite(originalFrame.originEastingM)
      && Number.isFinite(originalFrame.originNorthingM)) return defaultFrame(originalFrame);
  const current = asFrameOnly ? scopedBattleFrame() : null;
  const f = current ?? resolveBattleFrame({
    opts, sources: [fallback, ...(Array.isArray(units) ? units : [])], required: false,
  });
  return asFrameOnly ? f : defaultFrame(f);
}

function defaultFrame(frame = null) {
  if (
    frame &&
    Number.isFinite(frame.zone) &&
    Number.isFinite(frame.originEastingM) &&
    Number.isFinite(frame.originNorthingM)
  ) {
    const hemisphere = frame.hemisphere === "S" || frame.hemisphere === "N" ? frame.hemisphere : asBattleFrame(frame)?.hemisphere;
    if (!hemisphere) missingBattleFrame("higher_hq_reserves: hemisphere");
    return {
      zone: Math.floor(frame.zone),
      hemisphere,
      originEastingM: Number(frame.originEastingM),
      originNorthingM: Number(frame.originNorthingM),
    };
  }
  const af = asBattleFrame(frame) ?? currentBattleFrame();
  if (!af || !Number.isInteger(af.zone)) return null;
  const zone = af.zone;
  const hemisphere = battleHemisphere(af, null, "higher_hq_reserves");
  let originEastingM = 500000;
  let originNorthingM = 5000000;
  if (Number.isFinite(af.centerLat) && Number.isFinite(af.centerLon)) {
    const c = latLonToUtm(af.centerLat, af.centerLon, { zone });
    originEastingM = Math.round(c.eastingM);
    originNorthingM = Math.round(c.northingM);
  } else if (Number.isInteger(frame?.zone) && frame.hemisphere) {
    // zone and hemisphere are sufficient for UTM positions
  }
  return { zone, hemisphere, originEastingM, originNorthingM };
}

/**
 * Нормализация любой координаты (MGRS, lat/lon, UTM eastingM/northingM, локальные x/y)
 * в единый объект с UTM, lat/lon и MGRS.
 */
export function normalizePoint(input, frame = null) {
  if (input == null) {
    throw new TypeError("normalizePoint: не задана координата");
  }
  const own = frameOfPoint(input);
  let f = defaultFrame(frame);
  let utm;

  if (typeof input === "string") {
    utm = mgrsToUtm(input.trim());
  } else if (typeof input === "object") {
    if (typeof input.mgrs === "string" && input.mgrs.trim().length > 0 && !Number.isFinite(input.eastingM)) {
      utm = mgrsToUtm(input.mgrs.trim());
    } else if (Number.isFinite(input.eastingM) && Number.isFinite(input.northingM)) {
      const zone = Number.isFinite(input.zone) ? Math.floor(input.zone) : f?.zone;
      const hemisphere = input.hemisphere === "S" || input.hemisphere === "N" ? input.hemisphere
        : Number.isFinite(input.lat) ? (input.lat < 0 ? "S" : "N") : f?.hemisphere;
      if (!Number.isFinite(zone) || !hemisphere) missingBattleFrame("higher_hq_reserves");
      utm = { zone, hemisphere, eastingM: Number(input.eastingM), northingM: Number(input.northingM) };
    } else if (Number.isFinite(input.lat) && Number.isFinite(input.lon)) {
      utm = latLonToUtm(Number(input.lat), Number(input.lon));
    } else if (Number.isFinite(input.x) && Number.isFinite(input.y)) {
      if (!f) missingBattleFrame("higher_hq_reserves");
      utm = {
        zone: f.zone,
        hemisphere: f.hemisphere,
        eastingM: f.originEastingM + Number(input.x),
        northingM: f.originNorthingM + Number(input.y),
      };
    } else {
      throw new TypeError("normalizePoint: нераспознанный формат координаты");
    }
  } else {
    throw new TypeError("normalizePoint: координата должна быть строкой MGRS или объектом");
  }

  if (!f && own) f = defaultFrame(own);
  else if (!f) f = defaultFrame({ zone: utm.zone, hemisphere: utm.hemisphere });
  const ll = utmToLatLon(utm.zone, utm.hemisphere, utm.eastingM, utm.northingM);
  const mgrs = utmToMgrs(utm, 1);
  return {
    x: r1(utm.eastingM - f.originEastingM),
    y: r1(utm.northingM - f.originNorthingM),
    eastingM: r1(utm.eastingM),
    northingM: r1(utm.northingM),
    zone: utm.zone,
    hemisphere: utm.hemisphere,
    lat: Math.round(ll.lat * 1e6) / 1e6,
    lon: Math.round(ll.lon * 1e6) / 1e6,
    mgrs,
  };
}

function isCommsLinkUp(commsOk, commsStatus) {
  if (commsOk === false) return false;
  if (commsStatus !== undefined && commsStatus !== null) {
    const s = String(commsStatus).trim().toLowerCase();
    if (["lost", "jammed", "silent", "down", "broken", "none"].includes(s)) return false;
  }
  return commsOk !== false;
}

function appendLog(logRu, turn, kind, refId, messageRu) {
  const entry = { turn, kind, refId, messageRu };
  logRu.push(entry);
  return entry;
}

// ---------------------------------------------------------------------------
// 1. Резерв батальона (штатные подразделения в резерве)
// ---------------------------------------------------------------------------

/**
 * Создаёт пул резерва батальона из списка штатных подразделений.
 * Все подразделения стартуют в статусе "in_reserve" и ещё не находятся на карте боя.
 */
export function createBattalionReservePool(units = [], opts = {}) {
  const side = normalizeSide(opts.side);
  const frame = resolveHqFrame(asBattleFrame(opts.frame), opts, units, opts.frame);
  const seen = new Set();
  const list = [];

  for (const raw of Array.isArray(units) ? units : []) {
    if (!raw || !raw.id) {
      throw new TypeError("createBattalionReservePool: каждое подразделение должно иметь поле id");
    }
    const id = String(raw.id);
    if (seen.has(id)) {
      throw new RangeError(`createBattalionReservePool: дублирующийся id подразделения: ${id}`);
    }
    seen.add(id);

    const copy = clone(raw);
    list.push({
      id,
      nameRu: copy.nameRu || copy.name || `Резерв ${id}`,
      side: normalizeSide(copy.side || side),
      type: copy.type || "mechanized_platoon",
      echelon: copy.echelon || "platoon",
      organicToBattalion: true,
      status: RESERVE_UNIT_STATUSES.IN_RESERVE,
      spawned: false,
      committedUnitId: null,
      entryPoint: null,
      task: null,
      deployDelayTurns: 0,
      deployRemainingTurns: 0,
      orderedTurn: null,
      committedTurn: null,
      template: copy,
    });
  }

  return {
    side,
    frame,
    battalionCommsOk: opts.battalionCommsOk !== undefined ? Boolean(opts.battalionCommsOk) : true,
    units: list,
    committedUnits: [],
    logRu: [],
  };
}

function resolveReserveContainer(stateOrPool) {
  if (stateOrPool && stateOrPool.battalionReserves && Array.isArray(stateOrPool.battalionReserves.units)) {
    return {
      pool: stateOrPool.battalionReserves,
      committedUnits: stateOrPool.committedUnits,
      logRu: stateOrPool.logRu,
      frame: stateOrPool.frame,
      turn: stateOrPool.turn ?? 0,
      isFullState: true,
    };
  }
  if (stateOrPool && Array.isArray(stateOrPool.units)) {
    return {
      pool: stateOrPool,
      committedUnits: stateOrPool.committedUnits,
      logRu: stateOrPool.logRu,
      frame: stateOrPool.frame,
      turn: 0,
      isFullState: false,
    };
  }
  throw new TypeError("Ожидался объект состояния createHigherHqState или пул createBattalionReservePool");
}

function materializeCommittedUnit(reserveEntry, turn) {
  const tpl = clone(reserveEntry.template || {});
  const unit = {
    ...tpl,
    id: reserveEntry.id,
    nameRu: reserveEntry.nameRu,
    side: reserveEntry.side,
    type: reserveEntry.type,
    echelon: reserveEntry.echelon,
    position: clone(reserveEntry.entryPoint),
    mgrs: reserveEntry.entryPoint.mgrs,
    task: reserveEntry.task,
    committedFromReserve: true,
    committedTurn: turn,
    status: "active",
  };
  return unit;
}

/**
 * Приказ командира батальона на ввод подразделения резерва в бой.
 * Проверяет наличие подразделения, статус strictly "in_reserve" (исключает клонирование)
 * и наличие связи КП батальона.
 */
export function commitBattalionReserve(stateOrPool, unitId, order = {}) {
  return withBattleFrame({ opts: [order], states: [stateOrPool, stateOrPool?.battalionReserves], sources: [stateOrPool, unitId, order] }, () => commitBattalionReserveWithBattleFrame(stateOrPool, unitId, order));
}

function commitBattalionReserveWithBattleFrame(stateOrPool, unitId, order = {}) {
  const ctx = resolveReserveContainer(stateOrPool);
  const turn = Number.isFinite(order.turn) ? Math.floor(order.turn) : ctx.turn;
  const id = String(unitId ?? "");
  const entry = ctx.pool.units.find((u) => u.id === id);

  if (!entry) {
    const reasonRu = `Подразделение «${id}» не найдено в резерве батальона`;
    appendLog(ctx.logRu, turn, "reserve_denied", id, `Ход ${turn}: Отказ ввода резерва — ${reasonRu}.`);
    return { ok: false, unitId: id, reasonCode: "not_found", reasonRu };
  }

  if (entry.status !== RESERVE_UNIT_STATUSES.IN_RESERVE || entry.spawned) {
    const reasonRu =
      entry.status === RESERVE_UNIT_STATUSES.DEPLOYING
        ? `Подразделение «${entry.nameRu}» уже выдвигается в бой (повторный ввод и клонирование запрещены)`
        : `Подразделение «${entry.nameRu}» уже введено в бой (повторный ввод и клонирование запрещены)`;
    appendLog(ctx.logRu, turn, "reserve_denied", id, `Ход ${turn}: Отказ ввода резерва — ${reasonRu}.`);
    return { ok: false, unitId: id, status: entry.status, reasonCode: "already_committed", reasonRu };
  }

  const effectiveComms =
    order.commsOk !== undefined
      ? isCommsLinkUp(order.commsOk, order.commsStatus)
      : isCommsLinkUp(ctx.pool.battalionCommsOk, order.commsStatus);

  if (!effectiveComms) {
    const reasonRu = `Нет связи КП батальона с резервом «${entry.nameRu}» — приказ на ввод не передан`;
    appendLog(ctx.logRu, turn, "reserve_denied", id, `Ход ${turn}: ${reasonRu}.`);
    return { ok: false, unitId: id, status: entry.status, reasonCode: "no_comms", reasonRu };
  }

  const rawPoint = order.entryPoint ?? order.target ?? order.mgrs ?? order.position;
  if (!rawPoint) {
    const reasonRu = "Не указан район ввода резерва (entryPoint / MGRS)";
    appendLog(ctx.logRu, turn, "reserve_denied", id, `Ход ${turn}: Отказ ввода резерва — ${reasonRu}.`);
    return { ok: false, unitId: id, status: entry.status, reasonCode: "missing_entry_point", reasonRu };
  }

  if (!ctx.frame) {
    const adopted = defaultFrame(resolveHqFrame(null, order, null, null, rawPoint, true));
    if (adopted) {
      stateOrPool.frame = adopted;
      if (stateOrPool.battalionReserves && !stateOrPool.battalionReserves.frame) stateOrPool.battalionReserves.frame = { ...adopted };
      ctx.frame = adopted;
    }
  }
  const entryPoint = normalizePoint(rawPoint, ctx.frame);
  const deployDelayTurns = Math.max(0, Math.floor(order.deployDelayTurns ?? 1));
  const task = String(order.task || "Выдвижение в указанный район и ввод в бой").trim();

  entry.entryPoint = entryPoint;
  entry.task = task;
  entry.deployDelayTurns = deployDelayTurns;
  entry.deployRemainingTurns = deployDelayTurns;
  entry.orderedTurn = turn;

  let spawnedUnit = null;
  if (deployDelayTurns === 0) {
    entry.status = RESERVE_UNIT_STATUSES.COMMITTED;
    entry.spawned = true;
    entry.committedTurn = turn;
    entry.committedUnitId = entry.id;
    spawnedUnit = materializeCommittedUnit(entry, turn);
    ctx.committedUnits.push(spawnedUnit);
    appendLog(
      ctx.logRu,
      turn,
      "reserve_committed",
      entry.id,
      `Ход ${turn}: Резерв батальона «${entry.nameRu}» немедленно введён в бой в районе ${entryPoint.mgrs} (задача: ${task}).`,
    );
  } else {
    entry.status = RESERVE_UNIT_STATUSES.DEPLOYING;
    appendLog(
      ctx.logRu,
      turn,
      "reserve_deploying",
      entry.id,
      `Ход ${turn}: Приказ на ввод резерва «${entry.nameRu}» в район ${entryPoint.mgrs} принят (выдвижение: ${deployDelayTurns} ход., задача: ${task}).`,
    );
  }

  return {
    ok: true,
    unitId: entry.id,
    nameRu: entry.nameRu,
    status: entry.status,
    entryPoint: clone(entryPoint),
    deployDelayTurns,
    task,
    spawnedUnit: clone(spawnedUnit),
  };
}

// ---------------------------------------------------------------------------
// 2. Единое состояние резерва батальона и старшего начальника (бригада/сектор)
// ---------------------------------------------------------------------------

/**
 * Создаёт единое сериализуемое состояние Блока 10.6:
 * пул резерва батальона + лимиты, связь и очередь запросов к старшему начальнику.
 */
export function createHigherHqState(opts = {}) {
  const side = normalizeSide(opts.side);
  const seed = hashSeed(opts.seed ?? 10601);
  const rng = createRng(seed);
  const frame = resolveHqFrame(asBattleFrame(opts.frame), opts, opts.reserves, opts.frame);
  const maxSalvos = Math.max(0, Math.floor(opts.maxSalvos ?? 3));
  const maxReconRequests = Math.max(0, Math.floor(opts.maxReconRequests ?? 4));
  const maxConcurrentRequests = Math.max(1, Math.floor(opts.maxConcurrentRequests ?? 2));

  const battalionReserves = createBattalionReservePool(opts.reserves || [], {
    side,
    frame,
    battalionCommsOk: opts.battalionCommsOk !== undefined ? Boolean(opts.battalionCommsOk) : true,
  });

  const grantedSupport = opts.higherHqSupport !== undefined ? opts.higherHqSupport : opts.scenario?.higherHqSupport;
  const hasGrant = grantedSupport !== undefined;
  const resolvedGrant = hasGrant ? resolveHigherHqGrants({ higherHqSupport: grantedSupport }, side) : null;

  return {
    schema: HIGHER_HQ_SCHEMA,
    version: HIGHER_HQ_VERSION,
    side,
    ...(hasGrant ? {
      higherHqSupport: {
        [side]: {
          fire: resolvedGrant.fire.map((x) => x.id),
          recon: resolvedGrant.recon.map((x) => x.id),
          engineering: resolvedGrant.engineering.map((x) => x.id),
        },
      },
      engineeringSupport: clone(resolvedGrant.engineering),
    } : {}),
    seed,
    rngState: rng.getState(),
    turn: Math.max(0, Math.floor(opts.turn ?? 0)),
    frame,
    battalionReserves,
    committedUnits: [],
    higherHq: {
      echelon: opts.higherEchelon || "brigade",
      labelRu: opts.higherHqLabelRu || `КП бригады / старший начальник (${sideLabelRu(side)})`,
      hqCommsOk: opts.hqCommsOk !== undefined ? Boolean(opts.hqCommsOk) : true,
      maxSalvos,
      salvosRemaining: opts.salvosRemaining !== undefined ? clamp(Math.floor(opts.salvosRemaining), 0, maxSalvos) : maxSalvos,
      maxReconRequests,
      reconRemaining:
        opts.reconRemaining !== undefined
          ? clamp(Math.floor(opts.reconRemaining), 0, maxReconRequests)
          : maxReconRequests,
      maxConcurrentRequests,
      defaultFireLeadTimeTurns: Math.max(0, Math.floor(opts.defaultFireLeadTimeTurns ?? 2)),
      defaultReconLeadTimeTurns: Math.max(0, Math.floor(opts.defaultReconLeadTimeTurns ?? 1)),
      defaultReconDurationTurns: Math.max(1, Math.floor(opts.defaultReconDurationTurns ?? 2)),
      nextRequestSeq: 1,
      requests: [],
    },
    logRu: [],
  };
}

/**
 * Подача запроса старшему начальнику (выше батальона: бригада/сектор).
 * Поддерживает типы:
 *   - "higher_fire_salvo": огневой залп бригадной артиллерии/РСЗО;
 *   - "higher_recon": доразведка сектора бригадным БпЛА/РТР/КБР.
 */
export function requestHigherHqSupport(state, req = {}) {
  return withBattleFrame({ opts: [req], states: [state], sources: [state, req] }, () => requestHigherHqSupportWithBattleFrame(state, req));
}

function requestHigherHqSupportWithBattleFrame(state, req = {}) {
  if (!state || !state.higherHq) {
    throw new TypeError("requestHigherHqSupport: некорректное состояние state");
  }
  const hq = state.higherHq;
  const turn = Number.isFinite(req.turn) ? Math.floor(req.turn) : state.turn;
  const type = String(req.type ?? "").trim();

  if (type === "higher_fire_salvo" || type === "higher_recon" || type === "engineering" || type === "higher_engineering") {
    const category = type === "higher_fire_salvo" ? "fire" : type === "higher_recon" ? "recon" : "engineering";
    const granted = resolveHigherHqGrants(state, state.side);
    const choices = granted[category];
    const selected = req.assetId != null ? choices.find((x) => x.id === req.assetId) : choices[0];
    if (!selected) {
      const structural = hqPresetsForSide(category, grantSide(state.side));
      const outside = !Object.keys(structural).length || (req.assetId != null && !Object.prototype.hasOwnProperty.call(structural, String(req.assetId)));
      const reasonRu = higherHqRefusalReason(category, state.side, req.assetId ?? null);
      appendLog(state.logRu, turn, "hq_request_denied", type, "Ход " + turn + ": " + reasonRu);
      return { ok: false, reasonCode: outside ? "not_in_structure" : "not_granted", reasonRu };
    }
    req = { ...req, assetId: selected.id };
  }

  if (!HIGHER_HQ_REQUEST_TYPES[type]) {
    const reasonRu = `Неизвестный тип запроса старшему начальнику: «${type}»`;
    appendLog(state.logRu, turn, "hq_request_denied", type, `Ход ${turn}: ${reasonRu}.`);
    return { ok: false, reasonCode: "invalid_type", reasonRu };
  }

  const reqId = `hq_req_${hq.nextRequestSeq++}`;
  const typeSpec = HIGHER_HQ_REQUEST_TYPES[type];

  const commsUp =
    req.hqCommsOk !== undefined
      ? isCommsLinkUp(req.hqCommsOk, req.commsStatus)
      : isCommsLinkUp(hq.hqCommsOk, req.commsStatus);

  if (!commsUp) {
    const reasonRu = `Нет связи с ${hq.labelRu} — запрос «${typeSpec.labelRu}» не передан`;
    const denied = {
      id: reqId,
      type,
      labelRu: typeSpec.labelRu,
      status: HIGHER_HQ_REQUEST_STATUSES.DENIED,
      reasonCode: "hq_no_comms",
      reasonRu,
      requestedTurn: turn,
    };
    hq.requests.push(denied);
    appendLog(state.logRu, turn, "hq_request_denied", reqId, `Ход ${turn}: Отказ (${reqId}) — ${reasonRu}.`);
    return { ok: false, request: clone(denied), reasonCode: "hq_no_comms", reasonRu };
  }

  const activeCount = hq.requests.filter(
    (r) => r.status === HIGHER_HQ_REQUEST_STATUSES.APPROVED || r.status === HIGHER_HQ_REQUEST_STATUSES.EXECUTING,
  ).length;

  if (activeCount >= hq.maxConcurrentRequests) {
    const reasonRu = `Средства старшего начальника перегружены (активных задач: ${activeCount}/${hq.maxConcurrentRequests})`;
    const denied = {
      id: reqId,
      type,
      labelRu: typeSpec.labelRu,
      status: HIGHER_HQ_REQUEST_STATUSES.DENIED,
      reasonCode: "hq_overloaded",
      reasonRu,
      requestedTurn: turn,
    };
    hq.requests.push(denied);
    appendLog(state.logRu, turn, "hq_request_denied", reqId, `Ход ${turn}: Отказ (${reqId}) — ${reasonRu}.`);
    return { ok: false, request: clone(denied), reasonCode: "hq_overloaded", reasonRu };
  }

  if (type === "higher_fire_salvo" && hq.salvosRemaining <= 0) {
    const reasonRu = `Исчерпан лимит огневых залпов старшего начальника (0/${hq.maxSalvos})`;
    const denied = {
      id: reqId,
      type,
      labelRu: typeSpec.labelRu,
      status: HIGHER_HQ_REQUEST_STATUSES.DENIED,
      reasonCode: "no_salvos_remaining",
      reasonRu,
      requestedTurn: turn,
    };
    hq.requests.push(denied);
    appendLog(state.logRu, turn, "hq_request_denied", reqId, `Ход ${turn}: Отказ (${reqId}) — ${reasonRu}.`);
    return { ok: false, request: clone(denied), reasonCode: "no_salvos_remaining", reasonRu };
  }

  if (type === "higher_recon" && hq.reconRemaining <= 0) {
    const reasonRu = `Исчерпан лимит задач доразведки старшего начальника (0/${hq.maxReconRequests})`;
    const denied = {
      id: reqId,
      type,
      labelRu: typeSpec.labelRu,
      status: HIGHER_HQ_REQUEST_STATUSES.DENIED,
      reasonCode: "no_recon_remaining",
      reasonRu,
      requestedTurn: turn,
    };
    hq.requests.push(denied);
    appendLog(state.logRu, turn, "hq_request_denied", reqId, `Ход ${turn}: Отказ (${reqId}) — ${reasonRu}.`);
    return { ok: false, request: clone(denied), reasonCode: "no_recon_remaining", reasonRu };
  }

  const rawTarget = req.target ?? req.sectorCenter ?? req.mgrs ?? req.position;
  if (!rawTarget) {
    const reasonRu = "Не указаны координаты цели / сектора (target / MGRS)";
    const denied = {
      id: reqId,
      type,
      labelRu: typeSpec.labelRu,
      status: HIGHER_HQ_REQUEST_STATUSES.DENIED,
      reasonCode: "missing_target",
      reasonRu,
      requestedTurn: turn,
    };
    hq.requests.push(denied);
    appendLog(state.logRu, turn, "hq_request_denied", reqId, `Ход ${turn}: Отказ (${reqId}) — ${reasonRu}.`);
    return { ok: false, request: clone(denied), reasonCode: "missing_target", reasonRu };
  }

  if (!state.frame) {
    adoptHigherHqFrame(state, resolveHqFrame(null, req, null, null, rawTarget, true));
  }
  const target = normalizePoint(rawTarget, state.frame);

  let asset;
  let leadTimeTurns;
  let durationTurns;
  let radiusM;

  if (type === "higher_fire_salvo") {
    asset = hqPresetsForSide("fire", grantSide(state.side))[req.assetId];
    leadTimeTurns = Math.max(0, Math.floor(req.leadTimeTurns ?? hq.defaultFireLeadTimeTurns ?? asset.leadTimeTurns));
    durationTurns = 1;
    radiusM = Number.isFinite(req.radiusM) && req.radiusM > 0 ? Number(req.radiusM) : asset.radiusM;
    hq.salvosRemaining -= 1;
  } else {
    asset = hqPresetsForSide("recon", grantSide(state.side))[req.assetId];
    leadTimeTurns = Math.max(0, Math.floor(req.leadTimeTurns ?? hq.defaultReconLeadTimeTurns ?? asset.leadTimeTurns));
    durationTurns = Math.max(1, Math.floor(req.durationTurns ?? hq.defaultReconDurationTurns ?? asset.durationTurns));
    radiusM = Number.isFinite(req.radiusM) && req.radiusM > 0 ? Number(req.radiusM) : asset.radiusM;
    hq.reconRemaining -= 1;
  }

  const requestObj = {
    id: reqId,
    type,
    labelRu: typeSpec.labelRu,
    assetId: asset.id,
    assetLabelRu: asset.labelRu,
    status: HIGHER_HQ_REQUEST_STATUSES.APPROVED,
    requestedTurn: turn,
    leadTimeTurns,
    leadRemainingTurns: leadTimeTurns,
    durationTurns,
    durationRemainingTurns: durationTurns,
    target,
    radiusM,
    noteRu: req.noteRu ? String(req.noteRu) : "",
    startedTurn: null,
    completedTurn: null,
    salvoReport: null,
    intelReports: [],
  };

  hq.requests.push(requestObj);
  appendLog(
    state.logRu,
    turn,
    "hq_request_approved",
    reqId,
    `Ход ${turn}: ${hq.labelRu} утвердил запрос ${reqId} («${typeSpec.labelRu}», ${asset.labelRu}) по району ${target.mgrs} (согласование/подлёт: ${leadTimeTurns} ход., длительность: ${durationTurns} ход.).`,
  );

  return {
    ok: true,
    request: clone(requestObj),
    salvosRemaining: hq.salvosRemaining,
    reconRemaining: hq.reconRemaining,
  };
}

function adoptHigherHqFrame(state, candidate) {
  const f = candidate ? defaultFrame(candidate) : null;
  if (!f) return;
  state.frame = f;
  if (state.battalionReserves && !state.battalionReserves.frame) state.battalionReserves.frame = { ...f };
}

function resolveEnemyPosition(unit, frame) {
  if (!unit) return null;
  if (unit.position) return normalizePoint(unit.position, frame);
  if (unit.mgrs) return normalizePoint(unit.mgrs, frame);
  if (Number.isFinite(unit.eastingM) && Number.isFinite(unit.northingM)) return normalizePoint(unit, frame);
  if (Number.isFinite(unit.lat) && Number.isFinite(unit.lon)) return normalizePoint(unit, frame);
  if (Number.isFinite(unit.x) && Number.isFinite(unit.y)) return normalizePoint(unit, frame);
  return null;
}

function executeFireSalvo(state, req, turn, enemyUnits, rng) {
  const preset = hqPresetsForSide("fire", grantSide(state.side))[req.assetId];
  const scatterAngle = rng.nextFloat(0, Math.PI * 2);
  const scatterDistM = r1(rng.nextFloat(0, preset.cepM));
  const impactCenter = normalizePoint(
    {
      eastingM: req.target.eastingM + Math.cos(scatterAngle) * scatterDistM,
      northingM: req.target.northingM + Math.sin(scatterAngle) * scatterDistM,
      zone: req.target.zone,
      hemisphere: req.target.hemisphere,
    },
    state.frame,
  );

  const affectedUnits = [];
  for (const enemy of Array.isArray(enemyUnits) ? enemyUnits : []) {
    const pos = resolveEnemyPosition(enemy, state.frame);
    if (!pos) continue;
    const distM = r1(distanceMeters(impactCenter, pos));
    if (distM <= req.radiusM) {
      const falloff = clamp(1 - distM / (req.radiusM * 1.15), 0.15, 1);
      const jitter = rng.nextFloat(0.85, 1.15);
      const suppressionAdded = Math.round(preset.suppressionPower * falloff * jitter);
      affectedUnits.push({
        unitId: String(enemy.id ?? "unknown"),
        nameRu: enemy.nameRu || enemy.name || String(enemy.id ?? "Цель"),
        distanceM: distM,
        suppressionAdded,
        mgrs: pos.mgrs,
      });
    }
  }

  // Точки разрывов отдельных снарядов: дочерний поток ГПСЧ, основной поток заявки не сдвигается.
  const burstRng = rng.fork("hq_salvo_bursts|" + String(req.id) + "|" + String(turn));
  const burstSigma = preset.cepM / 1.1774;
  const rounds = [];
  for (let i = 0; i < preset.roundsPerSalvo; i++) {
    let u1 = burstRng.next();
    if (u1 <= 1e-12) u1 = 1e-12;
    const u2 = burstRng.next();
    const mag = Math.sqrt(-2 * Math.log(u1)) * burstSigma;
    const ang = 2 * Math.PI * u2;
    const pt = normalizePoint(
      {
        eastingM: impactCenter.eastingM + Math.cos(ang) * mag,
        northingM: impactCenter.northingM + Math.sin(ang) * mag,
        zone: impactCenter.zone,
        hemisphere: impactCenter.hemisphere,
      },
      state.frame,
    );
    rounds.push({
      roundIndex: i,
      easting: pt.eastingM,
      northing: pt.northingM,
      eastingM: pt.eastingM,
      northingM: pt.northingM,
      lat: pt.lat,
      lon: pt.lon,
      mgrs: pt.mgrs,
    });
  }

  const report = {
    turn,
    requestId: req.id,
    assetId: preset.id,
    assetLabelRu: preset.labelRu,
    targetMgrs: req.target.mgrs,
    impactMgrs: impactCenter.mgrs,
    impactCenter,
    radiusM: req.radiusM,
    roundsFired: preset.roundsPerSalvo,
    rounds,
    cepM: preset.cepM,
    scatterDistM,
    baseSuppression: preset.suppressionPower,
    affectedUnits,
    summaryRu: `Огневой залп (${preset.labelRu}, ${preset.roundsPerSalvo} выстр.) накрыл район ${impactCenter.mgrs} (радиус ${req.radiusM} м, затронуто целей: ${affectedUnits.length}).`,
  };

  req.salvoReport = report;
  req.status = HIGHER_HQ_REQUEST_STATUSES.COMPLETED;
  req.completedTurn = turn;
  req.durationRemainingTurns = 0;

  appendLog(state.logRu, turn, "hq_fire_impact", req.id, `Ход ${turn}: ${report.summaryRu}`);
  return report;
}

function executeReconStep(state, req, turn, enemyUnits, rng, env = {}) {
  const preset = hqPresetsForSide("recon", grantSide(state.side))[req.assetId];
  const weatherMod = Number.isFinite(env.visibilityMult) ? clamp(env.visibilityMult, 0.25, 1.1) : 1.0;
  const detectedContacts = [];

  for (const enemy of Array.isArray(enemyUnits) ? enemyUnits : []) {
    if (enemy.side && normalizeSide(enemy.side) === state.side) continue;
    const pos = resolveEnemyPosition(enemy, state.frame);
    if (!pos) continue;
    const distM = r1(distanceMeters(req.target, pos));
    if (distM > req.radiusM) continue;

    const rangeFactor = clamp(1 - (distM / req.radiusM) * 0.45, 0.35, 1.0);
    const conceal = clamp(Number(enemy.concealment ?? 0), 0, 0.75);
    const detectProb = clamp(preset.baseDetectProb * rangeFactor * weatherMod * (1 - conceal * 0.6), 0.05, 0.98);

    const roll = rng.next();
    if (roll < detectProb) {
      const idRoll = rng.next();
      const contactLevel = idRoll < preset.identifyProb ? "identified" : "detected";
      detectedContacts.push({
        unitId: String(enemy.id ?? "unknown"),
        side: normalizeSide(enemy.side || (state.side === "zsu" ? "rf" : "zsu")),
        type: contactLevel === "identified" ? enemy.type || "unknown" : "unidentified",
        nameRu:
          contactLevel === "identified"
            ? enemy.nameRu || enemy.name || String(enemy.id ?? "Цель")
            : "Неопознанная цель противника",
        contactLevel,
        position: pos,
        mgrs: pos.mgrs,
        distanceM: distM,
        confidence: r2(clamp(detectProb, 0.1, 0.99)),
      });
    }
  }

  const report = {
    turn,
    requestId: req.id,
    assetId: preset.id,
    assetLabelRu: preset.labelRu,
    sectorMgrs: req.target.mgrs,
    radiusM: req.radiusM,
    detectedContacts,
    summaryRu:
      detectedContacts.length > 0
        ? `Доразведка (${preset.labelRu}) в секторе ${req.target.mgrs} обнаружила целей: ${detectedContacts.length}.`
        : `Доразведка (${preset.labelRu}) в секторе ${req.target.mgrs}: целей противника не выявлено.`,
  };

  req.intelReports.push(report);
  appendLog(state.logRu, turn, "hq_recon_report", req.id, `Ход ${turn}: ${report.summaryRu}`);

  req.durationRemainingTurns = Math.max(0, req.durationRemainingTurns - 1);
  if (req.durationRemainingTurns <= 0) {
    req.status = HIGHER_HQ_REQUEST_STATUSES.COMPLETED;
    req.completedTurn = turn;
    appendLog(
      state.logRu,
      turn,
      "hq_recon_completed",
      req.id,
      `Ход ${turn}: Задача доразведки ${req.id} (${preset.labelRu}) завершена.`,
    );
  }

  return report;
}

/**
 * Пошаговое продвижение состояния Блока 10.6 на 1 ход:
 * - выдвижение и ввод резерва батальона (deploying -> committed, строго без клонирования);
 * - согласование/подлёт и исполнение запросов старшего начальника (higher_fire_salvo, higher_recon).
 */
export function stepHigherHqTurn(state, context = {}) {
  return withBattleFrame({ opts: [context], states: [state], sources: [state, context] }, () => stepHigherHqTurnWithBattleFrame(state, context));
}

function stepHigherHqTurnWithBattleFrame(state, context = {}) {
  if (!state || !state.higherHq || !state.battalionReserves) {
    throw new TypeError("stepHigherHqTurn: некорректное состояние state");
  }

  if (!state.frame) {
    const saved = (state.higherHq.requests || []).map((q) => q?.target).find((q) => frameOfPoint(q));
    adoptHigherHqFrame(state, resolveHqFrame(null, context, null, null, saved, true));
  }
  const turn = Number.isFinite(context.turn) ? Math.floor(context.turn) : state.turn + 1;
  state.turn = turn;

  if (context.hqCommsOk !== undefined) {
    state.higherHq.hqCommsOk = Boolean(context.hqCommsOk);
  }
  if (context.battalionCommsOk !== undefined) {
    state.battalionReserves.battalionCommsOk = Boolean(context.battalionCommsOk);
  }

  const rng = createRng(state.rngState.seed, state.rngState.state, state.rngState.calls);
  const logStartIdx = state.logRu.length;
  const newlyCommittedUnits = [];
  const fireSalvoImpacts = [];
  const reconReports = [];

  // 1. Выдвижение резервов батальона
  for (const resUnit of state.battalionReserves.units) {
    if (resUnit.status !== RESERVE_UNIT_STATUSES.DEPLOYING) continue;
    resUnit.deployRemainingTurns = Math.max(0, resUnit.deployRemainingTurns - 1);
    if (resUnit.deployRemainingTurns <= 0 && !resUnit.spawned) {
      resUnit.status = RESERVE_UNIT_STATUSES.COMMITTED;
      resUnit.spawned = true;
      resUnit.committedTurn = turn;
      resUnit.committedUnitId = resUnit.id;
      const spawned = materializeCommittedUnit(resUnit, turn);
      state.committedUnits.push(spawned);
      newlyCommittedUnits.push(clone(spawned));
      appendLog(
        state.logRu,
        turn,
        "reserve_committed",
        resUnit.id,
        `Ход ${turn}: Резерв батальона «${resUnit.nameRu}» вышел в район ${resUnit.entryPoint.mgrs} и введён в бой (задача: ${resUnit.task}).`,
      );
    }
  }

  // 2. Обработка запросов старшему начальнику
  const enemyUnits = Array.isArray(context.enemyUnits) ? context.enemyUnits : [];
  const env = context.env || {};

  for (const req of state.higherHq.requests) {
    if (
      req.status !== HIGHER_HQ_REQUEST_STATUSES.APPROVED &&
      req.status !== HIGHER_HQ_REQUEST_STATUSES.EXECUTING
    ) {
      continue;
    }

    if (req.status === HIGHER_HQ_REQUEST_STATUSES.APPROVED || req.status === HIGHER_HQ_REQUEST_STATUSES.EXECUTING) {
      const category = req.type === "higher_fire_salvo" ? "fire" : req.type === "higher_recon" ? "recon" : req.type === "engineering" || req.type === "higher_engineering" ? "engineering" : null;
      if (category && !Object.prototype.hasOwnProperty.call(hqPresetsForSide(category, grantSide(state.side)), String(req.assetId))) {
        req.status = HIGHER_HQ_REQUEST_STATUSES.DENIED;
        req.reasonCode = "not_in_structure";
        req.reasonRu = higherHqRefusalReason(category, state.side, req.assetId ?? null);
        continue;
      }
    }

    if (req.status === HIGHER_HQ_REQUEST_STATUSES.APPROVED) {
      req.leadRemainingTurns = Math.max(0, req.leadRemainingTurns - 1);
      if (req.leadRemainingTurns <= 0) {
        req.status = HIGHER_HQ_REQUEST_STATUSES.EXECUTING;
        req.startedTurn = turn;
      } else {
        continue;
      }
    }

    if (req.status === HIGHER_HQ_REQUEST_STATUSES.EXECUTING) {
      if (req.type === "higher_fire_salvo") {
        const impact = executeFireSalvo(state, req, turn, enemyUnits, rng);
        fireSalvoImpacts.push(clone(impact));
      } else if (req.type === "higher_recon") {
        const intel = executeReconStep(state, req, turn, enemyUnits, rng, env);
        reconReports.push(clone(intel));
      }
    }
  }

  state.rngState = rng.getState();

  const activeRequestsCount = state.higherHq.requests.filter(
    (r) => r.status === HIGHER_HQ_REQUEST_STATUSES.APPROVED || r.status === HIGHER_HQ_REQUEST_STATUSES.EXECUTING,
  ).length;

  return {
    turn,
    newlyCommittedUnits,
    fireSalvoImpacts,
    reconReports,
    activeRequestsCount,
    salvosRemaining: state.higherHq.salvosRemaining,
    reconRemaining: state.higherHq.reconRemaining,
    logEntries: clone(state.logRu.slice(logStartIdx)),
  };
}

// ---------------------------------------------------------------------------
// 3. Сериализация и восстановление состояния
// ---------------------------------------------------------------------------

function isHigherHqUnit(u) {
  return Boolean(u && typeof u === "object" && (u.brigadeEngineerSupport === true || u.higherHqTemplateId != null));
}

function emptyHqGrant() {
  return { zsu: { fire: [], recon: [], engineering: [] }, rf: { fire: [], recon: [], engineering: [] } };
}

/** Удаляет средства старшего начальника и отклоняет незавершённые запросы к нему. */
export function sanitizeHigherHqState(state) {
  if (!state || typeof state !== "object") return state;
  const reason = HQ_REFUSAL.notInStructure;
  const clearGrant = (o) => {
    if (!o || typeof o !== "object" || Array.isArray(o)) return;
    if (o.higherHqSupport !== undefined) {
      const current = o.higherHqSupport;
      const alreadyEmpty = current && typeof current === "object" && !Array.isArray(current) &&
        Object.values(current).every((g) => g && typeof g === "object" && !Array.isArray(g) &&
          Object.entries(g).every(([k, v]) => ["fire", "recon", "engineering"].includes(k) && Array.isArray(v) && v.length === 0));
      if (!alreadyEmpty) o.higherHqSupport = emptyHqGrant();
    }
    if (o.engineeringSupport !== undefined && (!Array.isArray(o.engineeringSupport) || o.engineeringSupport.length)) {
      o.engineeringSupport = [];
    }
  };
  const containers = [state, state.scenario, state.setup, state.sandboxSetup, state.higherHqState];
  for (const owner of [state, state.scenario]) {
    if (!owner || typeof owner !== "object") continue;
    for (const key of ["sideTasks", "sideProfiles"]) {
      if (owner[key] && typeof owner[key] === "object") containers.push(...Object.values(owner[key]));
    }
  }
  for (const o of containers) clearGrant(o);

  for (const owner of [state, state.higherHqState]) {
    if (!owner || typeof owner !== "object") continue;
    const hq = owner.higherHq;
    if (!hq || typeof hq !== "object") continue;
    if (owner.granted === true) owner.granted = false;
    if (Array.isArray(hq.assets) && hq.assets.length) hq.assets = [];
    if (Array.isArray(hq.units) && hq.units.length) hq.units = [];
    for (const req of Array.isArray(hq.requests) ? hq.requests : []) {
      if (!req || req.status === HIGHER_HQ_REQUEST_STATUSES.COMPLETED || req.status === HIGHER_HQ_REQUEST_STATUSES.DENIED) continue;
      const category = req.type === "higher_fire_salvo" ? "fire" : req.type === "higher_recon" ? "recon" : "engineering";
      req.status = HIGHER_HQ_REQUEST_STATUSES.DENIED;
      req.reasonCode = "not_in_structure";
      req.reasonRu = higherHqRefusalReason(category, owner.side, req.assetId ?? null) ?? reason;
    }
  }

  const removed = new Set();
  for (const key of ["units", "initialUnits", "initialUnitsSnapshot", "committedUnits"]) {
    if (!Array.isArray(state[key])) continue;
    for (const u of state[key]) if (isHigherHqUnit(u)) removed.add(u.id);
  }
  for (const f of Object.values(state.forces && typeof state.forces === "object" ? state.forces : {})) {
    if (Array.isArray(f?.units)) for (const u of f.units) if (isHigherHqUnit(u)) removed.add(u.id);
  }
  if (!removed.size) return state;

  for (const key of ["units", "initialUnits", "initialUnitsSnapshot", "committedUnits"]) {
    if (Array.isArray(state[key])) state[key] = state[key].filter((u) => !isHigherHqUnit(u));
  }
  for (const f of Object.values(state.forces && typeof state.forces === "object" ? state.forces : {})) {
    if (Array.isArray(f?.units) && f.units.some(isHigherHqUnit)) {
      f.units = f.units.filter((u) => !isHigherHqUnit(u));
      if (Number.isFinite(f.personnel)) f.personnel = f.units.reduce((n, u) => n + (Number(u?.personnelCount) || 0), 0);
    }
  }
  const deployment = state.deployment?.sides;
  if (deployment && typeof deployment === "object") {
    for (const d of Object.values(deployment)) {
      if (d?.echelonByUnit && typeof d.echelonByUnit === "object") {
        for (const id of removed) delete d.echelonByUnit[id];
      }
    }
  }
  const dropOrder = (o) => {
    if (!o || typeof o !== "object") return false;
    const pl = o.order ?? o.payload ?? o;
    return removed.has(o.unitId) || removed.has(o.sourceUnitId) || removed.has(o.engineerUnitId) ||
      removed.has(pl?.unitId) || removed.has(pl?.sourceUnitId) || removed.has(pl?.engineerUnitId) ||
      removed.has(o.batteryId) || removed.has(pl?.batteryId);
  };
  const batteryIds = new Set();
  for (const list of [state.batteries, state.sandboxBatteries, state.fireSupport?.batteries]) {
    if (Array.isArray(list)) for (const b of list) {
      if (b && (removed.has(b.sourceUnitId) || removed.has(b.unitId))) batteryIds.add(b.id);
    }
  }
  const dropBattery = (list) => Array.isArray(list)
    ? list.filter((b) => !b || !(removed.has(b.sourceUnitId) || removed.has(b.unitId))) : list;
  if (Array.isArray(state.batteries)) state.batteries = dropBattery(state.batteries);
  if (Array.isArray(state.sandboxBatteries)) state.sandboxBatteries = dropBattery(state.sandboxBatteries);
  if (Array.isArray(state.fireSupport?.batteries)) state.fireSupport.batteries = dropBattery(state.fireSupport.batteries);

  const missions = state.fireSupport?.missions;
  if (Array.isArray(missions)) {
    for (const m of missions) {
      if (!m || !(batteryIds.has(m.batteryId) || dropOrder(m))) continue;
      if (["completed", "denied", "cancelled", "canceled"].includes(m.status)) continue;
      m.status = "denied";
      m.reasonCode = "not_in_structure";
      m.reasonRu = reason;
    }
  }
  const cancel = (list) => {
    if (!Array.isArray(list)) return;
    for (const o of list) {
      if (!dropOrder(o)) continue;
      if (["completed", "done", "denied", "cancelled", "canceled", "failed"].includes(o.status)) continue;
      o.status = "denied";
      o.reasonCode = "not_in_structure";
      o.reasonRu = reason;
    }
  };
  cancel(state.orderQueue?.orders);
  cancel(Array.isArray(state.orderQueue) ? state.orderQueue : null);
  cancel(state.engineering?.orders);
  cancel(state.engineering?.tasks);
  if (removed.has(state.selectedUnitId)) state.selectedUnitId = null;
  return state;
}

export function serializeHigherHqState(state) {
  if (!state || state.schema !== HIGHER_HQ_SCHEMA) {
    throw new TypeError("serializeHigherHqState: некорректный объект состояния");
  }
  const snap = clone(state);
  sanitizeHigherHqState(snap);
  return JSON.stringify(snap);
}

export function deserializeHigherHqState(json) {
  const parsed = typeof json === "string" ? JSON.parse(json) : clone(json);
  if (!parsed || typeof parsed !== "object" || parsed.schema !== HIGHER_HQ_SCHEMA) {
    throw new TypeError(`deserializeHigherHqState: ожидалась схема ${HIGHER_HQ_SCHEMA}`);
  }
  if (!parsed.battalionReserves || !Array.isArray(parsed.battalionReserves.units)) {
    throw new TypeError("deserializeHigherHqState: отсутствует пул battalionReserves.units");
  }
  if (!parsed.higherHq || !Array.isArray(parsed.higherHq.requests)) {
    throw new TypeError("deserializeHigherHqState: отсутствует блок higherHq.requests");
  }
  if (!parsed.rngState || typeof parsed.rngState.state !== "number") {
    throw new TypeError("deserializeHigherHqState: отсутствует rngState");
  }
  // Сохранения оставляют только средства штата выбранного батальона.
  return sanitizeHigherHqState(parsed);
}
