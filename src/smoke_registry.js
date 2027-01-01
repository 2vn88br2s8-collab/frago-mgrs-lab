// Единый реестр дымовых завес.
// Канонический источник истины — state.fireSupport.smokeScreens.
// Поддерживает fallback на устаревшие поля smokeClouds / smoke для старых снапшотов и тестов.
// Без сторонних зависимостей, 100% офлайн и детерминированно.

import { latLonToUtm, mgrsToUtm, utmToLatLon, utmToMgrs, latitudeBand } from "./mgrs.js";
import { getActiveAoGridFrame } from "./terrain_dem.js";
import { asBattleFrame, scopedBattleFrame, contextBattleFrame, frameOfPoint, unitsBattleFrame, missingBattleFrame } from "./battle_grid_frame.js";

function isNum(v) {
  return typeof v === "number" && Number.isFinite(v);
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

function r3(v) {
  return Math.round(v * 1000) / 1000;
}

let scopedMissingIsError = false;

function frameZoneOf(frame) {
  const explicit = asBattleFrame(frame);
  if (explicit) return { zone: explicit.zone, hemisphere: explicit.hemisphere };
  const f = scopedBattleFrame() ?? getActiveAoGridFrame();
  if (f && Number.isInteger(f.zone)) return { zone: f.zone, hemisphere: f.hemisphere === "S" ? "S" : "N" };
  return { zone: null, hemisphere: null };
}

function normalizeCenter(raw, fallback = null) {
  const fb = fallback && typeof fallback === "object" ? fallback : { zone: Number.isInteger(fallback) ? fallback : null, hemisphere: null };
  if (!raw) return { easting: 0, northing: 0 };
  if (typeof raw === "string") {
    try {
      const u = mgrsToUtm(raw);
      return {
        easting: r2(u.eastingM),
        northing: r2(u.northingM),
        mgrs: raw,
        zone: u.zone,
        hemisphere: u.hemisphere,
      };
    } catch {
      return { easting: 0, northing: 0, mgrs: raw };
    }
  }
  if (typeof raw !== "object") return { easting: 0, northing: 0 };
  if (raw.utm && typeof raw.utm === "object") {
    const out = {
      easting: r2(Number(raw.utm.eastingM ?? raw.utm.easting ?? 0)),
      northing: r2(Number(raw.utm.northingM ?? raw.utm.northing ?? 0)),
    };
    if (raw.utm.zone !== undefined) out.zone = raw.utm.zone;
    if (isNum(raw.lat) && isNum(raw.lon)) { out.lat = raw.lat; out.lon = raw.lon; }
    if (typeof raw.mgrs === "string") out.mgrs = raw.mgrs;
    return out;
  }
  const e = isNum(raw.easting) ? raw.easting
    : isNum(raw.eastingM) ? raw.eastingM
      : isNum(raw.e) ? raw.e
        : isNum(raw.x) ? raw.x
          : null;
  const n = isNum(raw.northing) ? raw.northing
    : isNum(raw.northingM) ? raw.northingM
      : isNum(raw.n) ? raw.n
        : isNum(raw.y) ? raw.y
          : null;
  if (e !== null && n !== null) {
    const out = { easting: r2(e), northing: r2(n) };
    if (isNum(raw.lat)) out.lat = raw.lat;
    if (isNum(raw.lon)) out.lon = raw.lon;
    if (typeof raw.mgrs === "string") out.mgrs = raw.mgrs;
    if (raw.zone !== undefined) out.zone = raw.zone;
    else if (Number.isInteger(fb.zone) && n >= 100000) out.zone = fb.zone;
    if (raw.hemisphere === "S" || raw.hemisphere === "N") out.hemisphere = raw.hemisphere;
    else if (isNum(raw.lat)) out.hemisphere = raw.lat < 0 ? "S" : "N";
    else if (typeof raw.mgrs === "string" && frameOfPoint(raw.mgrs)) out.hemisphere = frameOfPoint(raw.mgrs).hemisphere;
    else if (fb.hemisphere) out.hemisphere = fb.hemisphere;
    if (!out.mgrs && out.zone === undefined && !Number.isFinite(out.lat) && n >= 100000 && e >= 100000 && e <= 900000 && scopedMissingIsError) {
      missingBattleFrame("smoke_registry");
    }
    if (!out.mgrs && out.zone !== undefined && n >= 100000 && e >= 100000 && e <= 900000) {
      if (!out.hemisphere) {
        if (scopedMissingIsError) missingBattleFrame("smoke_registry");
      }
      try {
        if (!out.hemisphere) return out;
        const hemi = out.hemisphere;
        const ll = utmToLatLon(out.zone, hemi, e, n);
        out.lat = out.lat ?? ll.lat;
        out.lon = out.lon ?? ll.lon;
        out.mgrs = utmToMgrs({ zone: out.zone, hemisphere: hemi, eastingM: e, northingM: n, band: latitudeBand(ll.lat) }, 1);
      } catch {
        // вне диапазона UTM — оставляем метрические координаты
      }
    }
    return out;
  }
  if (typeof raw.mgrs === "string") {
    try {
      const u = mgrsToUtm(raw.mgrs);
      return {
        easting: r2(u.eastingM),
        northing: r2(u.northingM),
        mgrs: raw.mgrs,
        zone: u.zone,
        ...(isNum(raw.lat) ? { lat: raw.lat } : {}),
        ...(isNum(raw.lon) ? { lon: raw.lon } : {}),
      };
    } catch {
      return { easting: 0, northing: 0, mgrs: raw.mgrs };
    }
  }
  if (isNum(raw.lat) && isNum(raw.lon)) {
    const u = latLonToUtm(raw.lat, raw.lon, Number.isInteger(raw.zone) ? { zone: raw.zone } : {});
    return {
      easting: r2(u.eastingM),
      northing: r2(u.northingM),
      lat: raw.lat,
      lon: raw.lon,
      zone: u.zone,
      hemisphere: u.hemisphere,
    };
  }
  return { easting: 0, northing: 0 };
}

function resolveBlocksThermal(s) {
  if (!s || typeof s !== "object") return false;
  if (s.blocksThermal === true || s.multispectral === true || s.irBlocking === true || s.blocksIr === true) return true;
  if (typeof s.kind === "string" && /multi|ir|thermal|аэрозол/i.test(s.kind)) return true;
  return false;
}

function listSmokeFrame(list) {
  for (const s of list) {
    if (!s || typeof s !== "object") continue;
    const f = frameOfPoint(s.center ?? s.position) ?? frameOfPoint(s.centerMgrs ?? s.mgrs);
    if (f) return f;
  }
  return null;
}

function normalizeSmokeScreen(s, idx = 0, stateFrame = null) {
  if (!s || typeof s !== "object") return null;
  const rawRemaining = isNum(s.remainingTurns) ? s.remainingTurns
    : isNum(s.turnsRemaining) ? s.turnsRemaining
      : isNum(s.turnsLeft) ? s.turnsLeft
        : 1;
  const density = isNum(s.density) ? s.density : (isNum(s.initialDensity) ? s.initialDensity : 0.85);
  if (!(rawRemaining > 0) || !(density >= 0.05)) return null;

  const rawCenter = s.center ?? s.position ?? (s.centerMgrs ? { mgrs: s.centerMgrs } : (s.mgrs ? { mgrs: s.mgrs } : null));
  const ownFrame = Number.isInteger(s.zone) && (s.hemisphere === "N" || s.hemisphere === "S") ? { zone: s.zone, hemisphere: s.hemisphere } : null;
  const center = normalizeCenter(rawCenter, frameZoneOf(stateFrame ?? contextBattleFrame(s) ?? ownFrame));
  const radiusM = r1(Math.max(1, isNum(s.radiusM) ? s.radiusM : 35));
  const initialDensity = r3(clamp(isNum(s.initialDensity) ? s.initialDensity : density, 0, 1));
  const normDensity = r3(clamp(density, 0, 1));
  const remainingTurns = rawRemaining;
  const blocksThermal = resolveBlocksThermal(s);

  return {
    id: s.id != null ? String(s.id) : `smoke_legacy_${idx + 1}`,
    missionId: s.missionId ?? null,
    source: typeof s.source === "string" && s.source ? s.source : "artillery",
    side: s.side ?? null,
    center,
    radiusM,
    density: normDensity,
    initialDensity,
    remainingTurns,
    turnsRemaining: remainingTurns,
    blocksThermal,
    extinctionPerM: isNum(s.extinctionPerM) ? s.extinctionPerM : null,
    createdTurn: isNum(s.createdTurn) ? s.createdTurn : null,
    wind: s.wind && typeof s.wind === "object" ? { ...s.wind } : null,
  };
}

/**
 * Возвращает активные дымовые завесы в едином каноническом формате.
 * Принимает полное состояние игры (state), состояние fireSupport или массив завес.
 * Канон — state.fireSupport.smokeScreens; поддерживается fallback на smokeClouds / smoke.
 */
export function getActiveSmokeScreens(stateOrFireSupport) {
  if (!stateOrFireSupport) return [];
  const rawList = [];
  if (Array.isArray(stateOrFireSupport)) {
    rawList.push(...stateOrFireSupport);
  } else if (typeof stateOrFireSupport === "object") {
    const fs = stateOrFireSupport.fireSupport && typeof stateOrFireSupport.fireSupport === "object"
      ? stateOrFireSupport.fireSupport
      : null;
    if (fs && Array.isArray(fs.smokeScreens)) rawList.push(...fs.smokeScreens);
    if (Array.isArray(stateOrFireSupport.smokeScreens)) rawList.push(...stateOrFireSupport.smokeScreens);
    // Fallback для устаревших снапшотов / тестов
    if (fs && Array.isArray(fs.smokeClouds)) rawList.push(...fs.smokeClouds);
    if (Array.isArray(stateOrFireSupport.smokeClouds)) rawList.push(...stateOrFireSupport.smokeClouds);
    if (Array.isArray(stateOrFireSupport.smoke)) rawList.push(...stateOrFireSupport.smoke);
  }

  const out = [];
  const seenIds = new Set();
  const listFrame = Array.isArray(stateOrFireSupport) ? listSmokeFrame(rawList)
    : (contextBattleFrame(stateOrFireSupport) ?? getActiveAoGridFrame() ?? listSmokeFrame(rawList) ?? unitsBattleFrame(stateOrFireSupport));
  for (let i = 0; i < rawList.length; i += 1) {
    const norm = normalizeSmokeScreen(rawList[i], i, listFrame);
    if (!norm) continue;
    if (seenIds.has(norm.id)) continue;
    seenIds.add(norm.id);
    out.push(norm);
  }
  return out;
}

/**
 * Ставит локальную дымовую завесу (гранатомёт техники, ручная граната, пожар техники)
 * непосредственно в fireSupportState.smokeScreens в формате, совместимом с advanceFireSupportTurn.
 */
export function spawnLocalSmokeScreen(fireSupportState, opts = {}) {
  if (!fireSupportState || typeof fireSupportState !== "object") {
    throw new TypeError("spawnLocalSmokeScreen: требуется объект состояния fireSupport");
  }
  const fs = (!Array.isArray(fireSupportState.smokeScreens) && fireSupportState.fireSupport && typeof fireSupportState.fireSupport === "object")
    ? fireSupportState.fireSupport
    : fireSupportState;

  if (!Array.isArray(fs.smokeScreens)) fs.smokeScreens = [];
  if (!isNum(fs.nextId)) fs.nextId = fs.smokeScreens.length + 1;

  const smokeFrame = contextBattleFrame(opts, fs, fireSupportState) ?? getActiveAoGridFrame()
    ?? frameOfPoint(opts.center ?? opts.position) ?? frameOfPoint(opts.targetUnit) ?? listSmokeFrame(fs.smokeScreens) ?? unitsBattleFrame(fs, fireSupportState);
  let center;
  const previousStrict = scopedMissingIsError;
  scopedMissingIsError = true;
  try { center = normalizeCenter(opts.center ?? opts.position, frameZoneOf(smokeFrame)); }
  finally { scopedMissingIsError = previousStrict; }
  const radiusM = r1(Math.max(1, isNum(opts.radiusM) ? opts.radiusM : 35));
  const density = r3(clamp(isNum(opts.density) ? opts.density : 0.85, 0.05, 1));
  const remainingTurns = Math.max(1, Math.floor(isNum(opts.durationTurns) ? opts.durationTurns : (isNum(opts.remainingTurns) ? opts.remainingTurns : 2)));
  const blocksThermal = Boolean(opts.blocksThermal ?? opts.multispectral ?? false);
  const source = typeof opts.source === "string" && opts.source ? opts.source : "vehicle_launcher";
  const id = opts.id != null ? String(opts.id) : `smoke_${fs.nextId++}`;

  const cloud = {
    id,
    missionId: opts.missionId ?? null,
    source,
    side: opts.side ?? null,
    center,
    radiusM,
    density,
    initialDensity: density,
    remainingTurns,
    blocksThermal,
    extinctionPerM: isNum(opts.extinctionPerM) ? opts.extinctionPerM : null,
    createdTurn: isNum(fs.turn) ? fs.turn : (isNum(opts.createdTurn) ? opts.createdTurn : 0),
    wind: fs.wind && typeof fs.wind === "object"
      ? { ...fs.wind }
      : (opts.wind && typeof opts.wind === "object" ? { ...opts.wind } : { speedMs: 0, directionDeg: 0 }),
  };

  fs.smokeScreens.push(cloud);
  return normalizeSmokeScreen(cloud);
}
