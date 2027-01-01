// src/captured_radio.js — Волна B: трофейная рация противника, проверка связи вышестоящим
// командиром и дистанционная блокировка / смена ключей (kill-switch / rekeying).
// Стык src/comms_ew.js (справочник радиостанций, оценка линии связи) и src/sensor_fusion.js
// (наблюдения РТР sourceType "sigint", трекер контактов с «призраками»).
//
// Чистый ES-модуль без DOM и без node:. Состояние сериализуемо в JSON.
// Случайность — только детерминированный ./rng.js; каждый бросок выводится из seed + счётчика,
// поэтому JSON round-trip сохраняет точную последовательность.

import CATALOG from "../data/comms_ew_radar_uav.json" with { type: "json" };
import { describePosition } from "./mgrs.js";
import { getActiveAoGridFrame } from "./terrain_dem.js";
import { createRng, hashSeed } from "./rng.js";
import { resolveUnitRadio, evaluateDirectLink, toMetricPosition, metricDistanceM } from "./comms_ew.js";
import { trackContacts, ECHELON_RU } from "./sensor_fusion.js";
import { withBattleFrame } from "./battle_grid_frame.js";

export const CAPTURED_RADIO_VERSION = "1.0.0";

export const RADIO_KILL_CLASS = Object.freeze({
  DIGITAL_REMOTE_KILL: "digital_remote_kill",
  DIGITAL_REKEY: "digital_rekey",
  ANALOG_REKEY: "analog_rekey",
});

export const COMPROMISE_STAGE = Object.freeze({
  UNNOTICED: "unnoticed",
  COMMANDER_CHECKING: "commander_checking",
  COMPROMISED_SUSPECTED: "compromised_suspected",
  KILLED: "killed",
});

export const DEFAULT_MAX_CAPTURE_DISTANCE_M = 100;

/**
 * Профили дистанционной блокировки / смены ключей по классу станции.
 * base — вероятность на первой замеченной тишине, step — прирост за каждый следующий ход тишины.
 */
export const KILL_PROFILES = Object.freeze({
  digital_remote_kill: Object.freeze({ base: 0.2, step: 0.18, cap: 0.95, killReason: "remote_kill_switch", suspectedAfter: 2, labelRu: "современная цифровая с дистанционной блокировкой" }),
  digital_rekey: Object.freeze({ base: 0.1, step: 0.1, cap: 0.85, killReason: "crypto_rekey", suspectedAfter: 3, labelRu: "цифровая без дистанционной блокировки (смена ключей по сети)" }),
  analog_rekey: Object.freeze({ base: 0.04, step: 0.06, cap: 0.7, killReason: "crypto_rekey", suspectedAfter: 3, labelRu: "устаревшая аналоговая (смена частот/ключей вручную)" }),
});

/** Резервные профили станций, отсутствующих в справочнике (открытые данные / игровые допущения). */
/** Профили отдельных моделей, отличающиеся от классовых (быстрее/медленнее блокировка). */
export const MODEL_KILL_PROFILES = Object.freeze({
  military_fast_remote_kill: Object.freeze({ base: 0.35, step: 0.25, cap: 0.98, killReason: "remote_kill_switch", suspectedAfter: 2, labelRu: "военная защищённая с быстрой дистанционной блокировкой / сменой ключей" }),
  commercial_dmr_manual_rekey: Object.freeze({ base: 0.015, step: 0.025, cap: 0.4, killReason: "crypto_rekey", suspectedAfter: 4, labelRu: "коммерческая DMR без надёжной дистанционной блокировки (ручная смена частот/ключей)" }),
});

export const FALLBACK_RADIO_PROFILES = Object.freeze({
  azart_r187: Object.freeze({ id: "azart_r187", name: "Р-187-П1 «Азарт»", side: "rf", standard: "SDR ППРЧ", encryption: "цифровое шифрование", fhss: true, hasAes256: false, rangeKm: 4, maxRangeKm: 12, remoteKill: true }),
  akveduk_r168: Object.freeze({ id: "akveduk_r168", name: "Р-168 «Акведук»", side: "rf", standard: "аналоговая/цифровая УКВ", encryption: "маскиратор речи (ограниченно)", fhss: false, hasAes256: false, rangeKm: 10, maxRangeKm: 20, remoteKill: false, legacy: true }),
  arahis_rf: Object.freeze({ id: "arahis_rf", name: "«Арахис» (военная защищённая радиостанция старшего звена / КП РФ)", side: "rf", standard: "военная цифровая защищённая связь", encryption: "стойкое военное шифрование", fhss: true, hasAes256: false, rangeKm: 10, maxRangeKm: 25, remoteKill: true, killProfile: "military_fast_remote_kill", interceptEase: 0.35 }),
  tyt_dmr_rf: Object.freeze({ id: "tyt_dmr_rf", name: "TYT MD-380 / MD-UV390 (коммерческая DMR линейного звена РФ)", side: "rf", standard: "DMR Tier II (коммерческая)", encryption: "коммерческое, часто отключено", fhss: false, hasAes256: false, rangeKm: 5, maxRangeKm: 10, killProfile: "commercial_dmr_manual_rekey", interceptEase: 0.9 }),
  legacy_analog: Object.freeze({ id: "legacy_analog", name: "Устаревшая аналоговая радиостанция", side: "both", standard: "аналоговая ЧМ", encryption: "нет", fhss: false, hasAes256: false, rangeKm: 5, maxRangeKm: 10, remoteKill: false, legacy: true }),
});

const RADIO_ALIASES = Object.freeze({
  motorola: "motorola_dmr", motorola_dmr: "motorola_dmr", dmr: "motorola_dmr",
  lybid: "lybid_k2", libid: "lybid_k2", lybid_k2: "lybid_k2", "либідь": "lybid_k2", "либидь": "lybid_k2",
  harris: "l3harris_falcon3", l3harris: "l3harris_falcon3", l3harris_falcon3: "l3harris_falcon3", falcon: "l3harris_falcon3",
  starlink: "starlink",
  azart: "azart_r187", "азарт": "azart_r187", r187: "azart_r187", azart_r187: "azart_r187",
  akveduk: "akveduk_r168", "акведук": "akveduk_r168", r168: "akveduk_r168", akveduk_r168: "akveduk_r168",
  arahis: "arahis_rf", "арахис": "arahis_rf", arahis_rf: "arahis_rf",
  tyt: "tyt_dmr_rf", tyt_dmr: "tyt_dmr_rf", tyt_dmr_rf: "tyt_dmr_rf", md380: "tyt_dmr_rf", "md-380": "tyt_dmr_rf", "md-uv390": "tyt_dmr_rf",
  analog: "legacy_analog", legacy: "legacy_analog", legacy_analog: "legacy_analog", "аналоговая": "legacy_analog",
});

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const r3 = (v) => Math.round(v * 1000) / 1000;

function logEntry(turn, category, text, details = null) {
  return { turn: turn ?? null, category, text, details };
}

// ------------------------------------------------------------------ модели станций

function catalogRadios(options = {}) {
  return (options.catalog && options.catalog.radios) || CATALOG.radios || [];
}

/** Описание модели станции по id/названию: справочник, затем резервные профили. */
export function resolveCapturedRadioModel(idOrSpec, options = {}) {
  if (idOrSpec && typeof idOrSpec === "object") return { ...idOrSpec, id: idOrSpec.id ?? "custom_radio" };
  const key = String(idOrSpec ?? "").trim().toLowerCase();
  const id = RADIO_ALIASES[key] ?? key;
  const fromCat = catalogRadios(options).find((r) => r.id === id);
  if (fromCat) {
    const fb = FALLBACK_RADIO_PROFILES[id];
    const out = clone(fromCat);
    if (fb) for (const k of ["remoteKill", "legacy", "killProfile", "interceptEase"]) if (out[k] === undefined && fb[k] !== undefined) out[k] = fb[k];
    return out;
  }
  if (FALLBACK_RADIO_PROFILES[id]) return { ...FALLBACK_RADIO_PROFILES[id] };
  return null;
}

/** Класс станции по возможностям дистанционной блокировки / смены ключей. */
export function classifyRadioKillCapability(model) {
  const m = model || {};
  if (m.killProfile && MODEL_KILL_PROFILES[m.killProfile]) {
    return MODEL_KILL_PROFILES[m.killProfile].killReason === "remote_kill_switch" ? RADIO_KILL_CLASS.DIGITAL_REMOTE_KILL : RADIO_KILL_CLASS.DIGITAL_REKEY;
  }
  if (typeof m.remoteKill === "boolean") {
    if (m.remoteKill) return RADIO_KILL_CLASS.DIGITAL_REMOTE_KILL;
    return m.legacy ? RADIO_KILL_CLASS.ANALOG_REKEY : RADIO_KILL_CLASS.DIGITAL_REKEY;
  }
  const text = [m.id, m.name, m.standard, m.encryption].filter(Boolean).join(" ").toLowerCase();
  if (m.legacy || /аналог|analog|акведук|akveduk|r-?168|р-?168/.test(text)) return RADIO_KILL_CLASS.ANALOG_REKEY;
  if (m.hasAes256 || m.fhss || /dmr|sdr|цифр|digital|aes|tactical/.test(text)) return RADIO_KILL_CLASS.DIGITAL_REMOTE_KILL;
  return RADIO_KILL_CLASS.DIGITAL_REKEY;
}

/** Вероятность срабатывания блокировки/смены ключей при данном числе ходов без ответа. */
export function killSwitchProbability(radioClass, noResponseTurns, modelProfile = null) {
  const p = (typeof modelProfile === "string" ? MODEL_KILL_PROFILES[modelProfile] : modelProfile) || KILL_PROFILES[radioClass] || KILL_PROFILES.analog_rekey;
  const n = Math.max(0, Math.floor(noResponseTurns || 0));
  if (n < 1) return 0;
  return r3(Math.min(p.cap, p.base + p.step * (n - 1)));
}

/** Детерминированный бросок [0,1) из seed, метки потока и номера броска. */
function roll(seed, label, index) {
  return createRng(hashSeed(String(seed) + "|" + label + "|" + index)).next();
}

// ------------------------------------------------------------------ состояние подразделения

function unitPos(u) {
  if (!u) return null;
  return u.position ?? u.pos ?? u.mgrs ?? (typeof u.eastingM === "number" ? u : null) ?? (typeof u.lat === "number" ? u : null);
}

function isNeutralized(u) {
  if (!u) return false;
  if (u.destroyed === true || u.captured === true || u.surrendered === true || u.neutralized === true || u.alive === false) return true;
  const st = String(u.status ?? u.state ?? "").toLowerCase();
  if (/destroyed|captured|surrender|neutrali|eliminated|уничтож|захв|плен|сда/.test(st)) return true;
  if (Array.isArray(u.soldiers) && u.soldiers.length) {
    return u.soldiers.every((s) => s && (s.alive === false || s.dead === true || s.captured === true || s.statuses?.casualtyStatus === "dead"));
  }
  return false;
}

function unitNetworkId(u) {
  return u?.networkId ?? u?.radioNetworkId ?? u?.comms?.networkId ?? u?.netId ?? null;
}

function failed(reason, code, turn, extra = {}) {
  return {
    ok: false,
    captured: false,
    status: "failed",
    failureCode: code,
    reason,
    ...extra,
    logEntries: [logEntry(turn, "трофейная связь", "Захват радиостанции не удался: " + reason)],
  };
}

/**
 * Захват трофейной радиостанции у уничтоженного/захваченного подразделения противника.
 * captor — наше подразделение (позиция), enemyUnit — подразделение противника.
 * options: { turn, seed, radioModelId, networkId, maxCaptureDistanceM, radioCondition, forceSalvage, catalog, id }
 */
export function captureEnemyRadio(captor, enemyUnit, options = {}) {
  return withBattleFrame({ contexts: [options, captor], active: getActiveAoGridFrame(), sources: [captor, enemyUnit] }, () => captureEnemyRadioWithBattleFrame(captor, enemyUnit, options));
}

function captureEnemyRadioWithBattleFrame(captor, enemyUnit, options = {}) {
  const turn = options.turn ?? enemyUnit?.turn ?? 0;
  const seed = options.seed ?? 1;
  const maxD = typeof options.maxCaptureDistanceM === "number" ? options.maxCaptureDistanceM : DEFAULT_MAX_CAPTURE_DISTANCE_M;
  const enemyName = enemyUnit?.name ?? enemyUnit?.id ?? "подразделение противника";

  if (!enemyUnit) return failed("подразделение противника не указано.", "no_enemy", turn);
  if (!isNeutralized(enemyUnit)) {
    return failed(enemyName + " не уничтожено и не захвачено — радиостанция недоступна.", "enemy_not_neutralized", turn);
  }

  const pc = unitPos(captor);
  const pe = unitPos(enemyUnit);
  let distanceM = null;
  if (pc !== null && pe !== null) {
    distanceM = metricDistanceM(pc, pe);
    if (distanceM > maxD) {
      return failed("дистанция до " + enemyName + " " + Math.round(distanceM) + " м превышает допустимую для захвата (" + maxD + " м).", "out_of_distance", turn, { distanceM: r3(distanceM) });
    }
  } else if (options.requirePositions !== false && (pc === null || pe === null)) {
    return failed("не заданы позиции для проверки дистанции захвата.", "no_positions", turn);
  }

  const condition = String(options.radioCondition ?? enemyUnit.radioCondition ?? enemyUnit.radio?.condition ?? "intact").toLowerCase();
  let rngCursor = 0;
  let salvageRoll = null;
  if (/destroyed|catastrophic|burn|уничтож|сгорел/.test(condition)) {
    return failed("радиостанция " + enemyName + " уничтожена (" + condition + ") и не подлежит восстановлению.", "radio_destroyed", turn);
  }
  if (!/intact|ok|salvageable|исправ|цел/.test(condition)) {
    // Повреждённая станция: детерминированный бросок на восстановление.
    salvageRoll = roll(seed, "salvage", 0);
    rngCursor = 1;
    const pSalvage = /damaged|повреж/.test(condition) ? 0.5 : 0.7;
    const forced = options.forceSalvage;
    const ok = typeof forced === "boolean" ? forced : salvageRoll < pSalvage;
    if (!ok) {
      const f = failed("повреждённая радиостанция " + enemyName + " не восстановлена (бросок " + r3(salvageRoll) + ").", "salvage_failed", turn);
      f.rngCursor = rngCursor;
      f.salvageRoll = r3(salvageRoll);
      return f;
    }
  }

  const modelId = options.radioModelId ?? enemyUnit.radioId ?? enemyUnit.radio ?? enemyUnit.commsEquipment ?? enemyUnit.comms?.radioId ?? null;
  let model = modelId ? resolveCapturedRadioModel(modelId, options) : null;
  if (!model) {
    const spec = resolveUnitRadio(enemyUnit, options);
    model = resolveCapturedRadioModel(spec.id, options) ?? { id: spec.id, name: spec.name };
  }
  const radioClass = classifyRadioKillCapability(model);
  const networkId = options.networkId ?? unitNetworkId(enemyUnit) ?? ("net_" + (enemyUnit.id ?? "enemy"));
  const sourceUnitId = enemyUnit.id ?? null;
  const id = options.id ?? ("captured_" + (sourceUnitId ?? "radio") + "_t" + turn);
  const modelProfile = model.killProfile && MODEL_KILL_PROFILES[model.killProfile] ? model.killProfile : null;
  const profile = modelProfile ? MODEL_KILL_PROFILES[modelProfile] : KILL_PROFILES[radioClass];

  const state = {
    version: CAPTURED_RADIO_VERSION,
    ok: true,
    captured: true,
    id,
    status: "active",
    networkId,
    radioModelId: model.id,
    radioModelName: model.name ?? model.id,
    radioClass,
    killProfile: modelProfile,
    interceptEase: typeof model.interceptEase === "number" ? model.interceptEase : (radioClass === RADIO_KILL_CLASS.DIGITAL_REMOTE_KILL ? 0.5 : 0.75),
    radioClassRu: profile.labelRu,
    sourceUnitId,
    sourceUnitName: enemyName,
    sourceSide: enemyUnit.side ?? null,
    capturedByUnitId: captor?.id ?? null,
    capturedAtTurn: turn,
    captureDistanceM: distanceM === null ? null : r3(distanceM),
    radioCondition: condition,
    salvageRoll: salvageRoll === null ? null : r3(salvageRoll),
    seed,
    rngCursor,
    compromiseStage: COMPROMISE_STAGE.UNNOTICED,
    noResponseTurns: 0,
    killChecks: 0,
    lastCommanderCheckTurn: null,
    lastKillRoll: null,
    killedAtTurn: null,
    killReason: null,
    logEntries: [
      logEntry(turn, "трофейная связь", "Захвачена трофейная радиостанция «" + (model.name ?? model.id) + "» подразделения «" + enemyName + "»"
        + (distanceM === null ? "" : " (дистанция " + Math.round(distanceM) + " м)") + "; настроена на радиосеть «" + networkId + "». Класс: " + profile.labelRu + ". Прослушка сети противника активна."),
    ],
  };
  return state;
}

// ------------------------------------------------------------------ прослушка

function unitOrbat(u) {
  const aff = u.orbatAffiliation ?? u.orbat ?? u.unitName ?? u.fullName ?? u.name ?? null;
  return aff === null ? null : String(aff);
}

/**
 * Разведданные из прослушки трофейной станции.
 * Возвращает { active, observations, orbatDisclosures, contactTracker?, logEntries }.
 * Наблюдения совместимы с trackContacts / fuseSensorContacts (sourceType "sigint").
 * Переданный contactTracker не изменяется: возвращается обновлённая копия.
 */
export function getCapturedRadioIntel(capturedState, enemyUnits = [], contactTracker = null, options = {}) {
  return withBattleFrame({ contexts: [options, options?.comms, capturedState, contactTracker], active: getActiveAoGridFrame(), sources: [options?.listenerPosition, capturedState, enemyUnits, contactTracker] }, () => getCapturedRadioIntelWithBattleFrame(capturedState, enemyUnits, contactTracker, options));
}

function getCapturedRadioIntelWithBattleFrame(capturedState, enemyUnits = [], contactTracker = null, options = {}) {
  const cs = capturedState;
  if (!cs || cs.status !== "active") {
    return {
      active: false,
      status: cs?.status ?? "none",
      observations: [],
      orbatDisclosures: [],
      contactTracker: contactTracker ? clone(contactTracker) : null,
      logEntries: [logEntry(options.turn ?? null, "трофейная связь", "Трофейная станция неактивна (" + (cs?.status ?? "нет") + ") — прослушка радиосети противника недоступна.")],
    };
  }
  const turn = options.turn ?? null;
  const units = Array.isArray(enemyUnits) ? enemyUnits : [];
  const log = [];
  const observations = [];
  const disclosures = [];
  const listenerPos = options.listenerPosition ?? null;

  for (const u of units) {
    if (!u) continue;
    const net = unitNetworkId(u);
    if (net !== null && net !== cs.networkId) continue;
    if (net === null && options.includeUnknownNetwork === false) continue;
    if (net === null && cs.sourceSide && u.side && String(u.side) !== String(cs.sourceSide)) continue;
    if (options.includeSourceUnit !== true && u.id !== undefined && u.id === cs.sourceUnitId) continue;
    if (u.radioSilent === true || u.emcon === true) continue;

    let link = null;
    const up = unitPos(u);
    if (listenerPos !== null && up !== null) {
      link = evaluateDirectLink({ position: listenerPos, radioId: cs.radioModelId }, { ...u, position: up }, options.env ?? {}, options.comms ?? {});
      if (link.status === "lost" && options.ignoreRange !== true) continue;
    } else if (typeof options.maxInterceptRangeM === "number" && listenerPos !== null && up !== null) {
      if (metricDistanceM(listenerPos, up) > options.maxInterceptRangeM) continue;
    }

    const affiliation = unitOrbat(u);
    const callsign = u.callsign ?? u.callSign ?? u.comms?.callsign ?? null;
    const echelon = u.orbatEchelon ?? u.echelon ?? null;
    let position = null;
    if (up !== null) {
      const mp = toMetricPosition(up);
      try { const d = describePosition(mp); position = { mgrs: d.mgrs, eastingM: d.utm.eastingM, northingM: d.utm.northingM, zone: d.utm.zone, hemisphere: d.utm.hemisphere }; }
      catch { position = { mgrs: null, easting: mp.eastingM, northing: mp.northingM, zone: mp.zone, hemisphere: mp.hemisphere }; }
    }
    const chatter = options.chatter?.[u.id] ?? ("Перехват радиосети «" + cs.networkId + "»: " + (callsign ? "позывной «" + callsign + "»" : "станция без позывного")
      + (affiliation ? ", " + affiliation : "") + " ведёт переговоры" + (u.currentOrderRu ? " (" + u.currentOrderRu + ")" : "") + ".");
    const obs = {
      sourceType: "sigint",
      sourceId: cs.id,
      interceptSource: "captured_radio",
      turn,
      unitId: u.id ?? null,
      emitterId: u.id ?? null,
      networkId: cs.networkId,
      position: position ? (position.mgrs ?? { easting: position.easting, northing: position.northing, zone: position.zone, hemisphere: position.hemisphere }) : null,
      mgrs: position ? position.mgrs : null,
      uncertaintyM: options.uncertaintyM ?? 150,
      vehicleType: u.vehicleType ?? null,
      model: u.model ?? null,
      orbatKnown: affiliation !== null || callsign !== null,
      orbatAffiliation: affiliation,
      orbatEchelon: echelon,
      orbatEchelonRu: echelon ? (ECHELON_RU[echelon] ?? String(echelon)) : null,
      callsign: callsign === null ? null : String(callsign),
      confirmCorrelation: false,
      chatter,
      linkStatus: link ? link.status : null,
    };
    if (obs.position === null) { delete obs.position; obs.mgrs = null; }
    else if (obs.position.mgrs === null) { obs.mgrs = null; }
    observations.push(obs);
    disclosures.push({ unitId: obs.unitId, orbatAffiliation: affiliation, orbatEchelon: echelon, orbatEchelonRu: obs.orbatEchelonRu, callsign: obs.callsign, chatter });
  }

  // Корреляция с трекером: подтверждение связи нового контакта со старым «призраком».
  let trackerOut = contactTracker ? clone(contactTracker) : null;
  if (trackerOut && observations.length) {
    const tracks = trackerOut.tracks ?? [];
    const ghosts = tracks.filter((t) => t.status === "ghost");
    const actives = tracks.filter((t) => t.status === "active");
    const radius = trackerOut.correlationRadiusM ?? 350;
    const feed = [];
    for (const obs of observations) {
      // Привязка к активному треку по позиции: дальний корреспондент сети не перезаписывает чужой контакт.
      let target = null;
      if (obs.position !== null && obs.position !== undefined) {
        let best = null;
        for (const tr of actives) {
          const tp = tr.position?.mgrs ?? (tr.position ? { eastingM: tr.position.eastingM, northingM: tr.position.northingM, zone: tr.position.zone, hemisphere: tr.position.hemisphere ?? tr.position.utm?.hemisphere } : null);
          if (!tp) continue;
          let d;
          try { d = metricDistanceM(obs.position, tp); } catch { continue; }
          if (d <= radius && (!best || d < best.d)) best = { tr, d };
        }
        target = best?.tr ?? null;
      } else if (actives.length === 1) target = actives[0];
      if (!target) continue;
      obs.trackId = target.trackId;
      feed.push(obs);
      if (options.confirmCorrelation === false) continue;
      const ghost = ghosts.find((g) => (obs.callsign && g.callsign === obs.callsign))
        ?? ghosts.find((g) => !obs.vehicleType || !g.vehicleType || g.vehicleType === obs.vehicleType);
      if (ghost) {
        obs.confirmCorrelation = true;
        obs.ghostTrackId = ghost.trackId;
      }
    }
    if (options.applyToTracker !== false) {
      trackerOut = trackContacts(trackerOut, feed, turn ?? ((trackerOut.turn ?? 0) + 1), { visualScan: false });
    }
  }

  log.push(logEntry(turn, "трофейная связь", observations.length
    ? "Прослушка трофейной станции «" + (cs.radioModelName ?? cs.radioModelId) + "»: перехвачено корреспондентов: " + observations.length + " радиосети «" + cs.networkId + "», раскрыты принадлежность к ОРБАТ и позывные."
    : "Прослушка трофейной станции «" + (cs.radioModelName ?? cs.radioModelId) + "»: в радиосети «" + cs.networkId + "» активных переговоров не перехвачено."));

  return { active: true, status: "active", networkId: cs.networkId, interceptEase: cs.interceptEase ?? null, observations, orbatDisclosures: disclosures, contactTracker: trackerOut, logEntries: log };
}

// ------------------------------------------------------------------ проверка связи командиром

function commanderCanReach(cs, options) {
  const hq = options.hq ?? options.commander ?? null;
  const target = options.sourcePosition ?? options.capturedPosition ?? null;
  if (!hq || !target) return { checked: false, reachable: true, link: null };
  const link = evaluateDirectLink({ ...hq, position: unitPos(hq) ?? hq }, { position: target, radioId: cs.radioModelId }, options.env ?? {}, options.comms ?? {});
  return { checked: true, reachable: link.status !== "lost", link };
}

/**
 * Попытка вышестоящего командира противника связаться с уничтоженным/захваченным подразделением.
 * Ответа нет: noResponseTurns растёт, стадия компрометации повышается.
 */
export function processCommanderCommsCheck(capturedState, turn, options = {}) {
  const cs = clone(capturedState);
  const log = [];
  if (!cs || cs.status !== "active") return cs;
  if (options.commanderCheck === false) return cs;
  const cadence = Math.max(1, Math.floor(options.checkEveryTurns ?? 1));
  const since = turn - (cs.capturedAtTurn ?? 0);
  if (since <= 0) return cs;
  if (options.forceCheck !== true && (since % cadence) !== 0) return cs;

  const reach = commanderCanReach(cs, options);
  cs.lastCommanderCheckTurn = turn;
  if (!reach.reachable) {
    log.push(logEntry(turn, "трофейная связь", "Вышестоящий командир противника не смог вызвать «" + cs.sourceUnitName + "»: связь с его стороны не проходит."));
    cs.logEntries = [...(cs.logEntries ?? []), ...log];
    return cs;
  }
  cs.noResponseTurns = (cs.noResponseTurns ?? 0) + 1;
  const profile = (cs.killProfile && MODEL_KILL_PROFILES[cs.killProfile]) || KILL_PROFILES[cs.radioClass] || KILL_PROFILES.analog_rekey;
  const prev = cs.compromiseStage;
  if (cs.noResponseTurns >= (options.suspectedAfter ?? profile.suspectedAfter)) cs.compromiseStage = COMPROMISE_STAGE.COMPROMISED_SUSPECTED;
  else if (cs.noResponseTurns >= 1) cs.compromiseStage = COMPROMISE_STAGE.COMMANDER_CHECKING;
  const stageRu = cs.compromiseStage === COMPROMISE_STAGE.COMPROMISED_SUSPECTED
    ? "противник подозревает компрометацию станции"
    : "командир противника проверяет связь";
  log.push(logEntry(turn, "трофейная связь", "Вышестоящий командир противника вызывает «" + cs.sourceUnitName + "» — ответа нет (ходов без ответа: " + cs.noResponseTurns + "); " + stageRu + "."
    + (prev !== cs.compromiseStage ? " Стадия: " + prev + " → " + cs.compromiseStage + "." : ""), { link: reach.link ? reach.link.status : null }));
  cs.logEntries = [...(cs.logEntries ?? []), ...log];
  return cs;
}

// ------------------------------------------------------------------ блокировка / смена ключей

/**
 * Периодическая проверка дистанционной блокировки / смены ключей.
 * Выполняется, когда тишина уже замечена (noResponseTurns >= 1).
 */
export function checkRadioKillSwitch(capturedState, turn, options = {}) {
  const cs = clone(capturedState);
  if (!cs || cs.status !== "active") return cs;
  if ((cs.noResponseTurns ?? 0) < 1) return cs;
  const cadence = Math.max(1, Math.floor(options.killCheckEveryTurns ?? 1));
  if (options.forceKillCheck !== true && ((cs.noResponseTurns - 1) % cadence) !== 0) return cs;

  const p = typeof options.killProbability === "number" ? options.killProbability : killSwitchProbability(cs.radioClass, cs.noResponseTurns, cs.killProfile ?? null);
  const idx = cs.rngCursor ?? 0;
  const r = roll(cs.seed ?? 1, "kill", idx);
  cs.rngCursor = idx + 1;
  cs.killChecks = (cs.killChecks ?? 0) + 1;
  cs.lastKillRoll = { turn, roll: r3(r), probability: r3(p), noResponseTurns: cs.noResponseTurns };
  if (r < p) {
    const profile = (cs.killProfile && MODEL_KILL_PROFILES[cs.killProfile]) || KILL_PROFILES[cs.radioClass] || KILL_PROFILES.analog_rekey;
    const reason = profile.killReason;
    cs.status = "killed";
    cs.compromiseStage = COMPROMISE_STAGE.KILLED;
    cs.killedAtTurn = turn;
    cs.killReason = reason;
    const text = reason === "remote_kill_switch"
      ? "Противник дистанционно заблокировал трофейную радиостанцию «" + (cs.radioModelName ?? cs.radioModelId) + "» (удалённая блокировка) — прослушка радиосети «" + cs.networkId + "» прекращена."
      : "Противник сменил ключи шифрования и частоты радиосети «" + cs.networkId + "» — трофейная станция «" + (cs.radioModelName ?? cs.radioModelId) + "» больше не принимает переговоры, прослушка прекращена.";
    cs.logEntries = [...(cs.logEntries ?? []), logEntry(turn, "трофейная связь", text, { roll: r3(r), probability: r3(p), killReason: reason })];
  }
  return cs;
}

/** Шаг хода: проверка связи командиром, затем проверка блокировки/смены ключей. */
export function stepCapturedRadioTurn(capturedState, turn, options = {}) {
  let cs = processCommanderCommsCheck(capturedState, turn, options);
  cs = checkRadioKillSwitch(cs, turn, options);
  return cs;
}

/** Прогон нескольких ходов; возвращает { state, timeline }. */
export function simulateCapturedRadio(capturedState, fromTurn, toTurn, options = {}) {
  let cs = clone(capturedState);
  const timeline = [];
  for (let t = fromTurn; t <= toTurn; t++) {
    cs = stepCapturedRadioTurn(cs, t, options);
    timeline.push({ turn: t, status: cs.status, compromiseStage: cs.compromiseStage, noResponseTurns: cs.noResponseTurns, killReason: cs.killReason });
    if (cs.status !== "active" && options.stopWhenKilled !== false) break;
  }
  return { state: cs, timeline };
}
