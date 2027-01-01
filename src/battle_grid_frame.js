// Определение сетки UTM из окружения или состояния боя. Без запасного места.
import { toUtm, describePosition, resolveHemisphere } from "./mgrs.js";
import { localTerrainDatasetsForBbox, normalizeLatLonBbox } from "./local_terrain_data.js";

export const BATTLE_FRAME_MISSING_RU = "Не задана сетка района боя: для координаты без зоны UTM передайте сетку боя";
export function missingBattleFrame(where) {
  throw new Error(BATTLE_FRAME_MISSING_RU + (where ? " (" + where + ")" : ""));
}

const validHemisphere = (h) => h === "N" || h === "S";

function hemisphereData(v, where) {
  if (v == null) return {};
  if (typeof v !== "object") {
    if (validHemisphere(v)) return v;
    throw new RangeError("Некорректное полушарие UTM: допустимы только N или S (" + where + ")");
  }
  const h = v.hemisphere;
  if (h !== undefined && h !== null && !validHemisphere(h)) {
    throw new RangeError("Некорректное полушарие UTM: допустимы только N или S (" + where + ")");
  }
  const out = { hemisphere: h };
  for (const k of ["lat", "latitude", "band", "mgrs", "centerLat", "utmHemisphere", "aoGridFrame"]) {
    if (v[k] !== undefined) out[k] = v[k];
  }
  return out;
}

function intrinsicHemisphere(v, where) {
  const data = hemisphereData(v, where);
  if (data === "N" || data === "S") return data;
  if (validHemisphere(data.hemisphere)) return data.hemisphere;
  // Два разных контекста позволяют определить, задано ли полушарие самими данными.
  const a = resolveHemisphere(data, "N");
  const b = resolveHemisphere(data, "S");
  return a === b ? a : null;
}

/** Строгое полушарие: N/S, собственная широта, переданная сетка или сетка боя. */
export function battleHemisphere(value, context = null, where = "battle_grid_frame") {
  if (value && typeof value === "object" && validHemisphere(value.hemisphere)) return value.hemisphere;
  if (validHemisphere(value)) return value;
  const own = intrinsicHemisphere(value, where);
  if (own) return own;
  if (context != null) {
    const c = intrinsicHemisphere(context, where);
    if (c) return c;
  }
  const current = currentBattleFrame();
  const c = current && current !== value ? intrinsicHemisphere(current, where) : null;
  if (c) return resolveHemisphere(null, c);
  throw new RangeError("Не задано полушарие UTM (hemisphere): укажите N или S, широту, широтную зону MGRS или задайте сетку района боя (" + where + ")");
}

export function asBattleFrame(candidate) {
  if (!candidate || typeof candidate !== "object" || candidate.kind === "metric") return null;
  if (typeof candidate.toGrid === "function" && Number.isInteger(candidate.zone)) {
    if (validHemisphere(candidate.hemisphere)) return candidate;
    const hemisphere = intrinsicHemisphere(candidate, "battle_grid_frame");
    if (!hemisphere) return null;
    return { kind: "utm", zone: candidate.zone, hemisphere,
      centerLat: Number.isFinite(candidate.centerLat) ? candidate.centerLat : null,
      centerLon: Number.isFinite(candidate.centerLon) ? candidate.centerLon : null };
  }
  if (Number.isInteger(candidate.zone) && candidate.zone >= 1 && candidate.zone <= 60) {
    let hemisphere = null;
    if (validHemisphere(candidate.hemisphere)) hemisphere = candidate.hemisphere;
    else if (candidate.hemisphere === undefined || candidate.hemisphere === null) {
      if (Number.isFinite(candidate.centerLat)) hemisphere = resolveHemisphere({ centerLat: candidate.centerLat });
      else if (Number.isFinite(candidate.lat)) hemisphere = resolveHemisphere({ lat: candidate.lat });
    }
    if (!hemisphere) return null;
    return {
      kind: "utm", zone: candidate.zone, hemisphere,
      centerLat: Number.isFinite(candidate.centerLat) ? candidate.centerLat : null,
      centerLon: Number.isFinite(candidate.centerLon) ? candidate.centerLon : null,
    };
  }
  let center = null;
  if (Number.isFinite(candidate.latMin) && Number.isFinite(candidate.latMax) && Number.isFinite(candidate.lonMin) && Number.isFinite(candidate.lonMax)) {
    center = { lat: (candidate.latMin + candidate.latMax) / 2, lon: (candidate.lonMin + candidate.lonMax) / 2 };
  } else if (Number.isFinite(candidate.lat) && Number.isFinite(candidate.lon)) {
    center = candidate;
  }
  if (!center) return null;
  const u = toUtm({ lat: center.lat, lon: center.lon });
  return { kind: "utm", zone: u.zone, hemisphere: u.hemisphere, centerLat: center.lat, centerLon: center.lon };
}

export function frameOfPoint(p, depth = 0) {
  if (p == null || depth > 3) return null;
  if (typeof p === "object") {
    const geo = typeof p.mgrs === "string" || (Number.isFinite(p.lat) && Number.isFinite(p.lon))
      || Number.isInteger(p.zone) || p.utm;
    if (!geo) {
      for (const k of ["position", "pos", "location", "center"]) {
        if (p[k] != null && p[k] !== p) {
          const f = frameOfPoint(p[k], depth + 1);
          if (f) return f;
        }
      }
      return null;
    }
  } else if (typeof p !== "string") return null;
  try {
    const u = toUtm(p);
    if (!Number.isInteger(u.zone) || !u.hemisphere) return null;
    return { kind: "utm", zone: u.zone, hemisphere: u.hemisphere, centerLat: null, centerLon: null };
  } catch { return null; }
}


/** Среда боя, подключённая движком во время выполнения. */
const runtimeTerrain = new WeakMap();
let activeFrameProvider = () => null;

/** terrain_dem.js публикует сюда доступ к активной сетке боя (без циклического импорта). */
export function registerActiveBattleFrameProvider(provider) {
  activeFrameProvider = typeof provider === "function" ? provider : () => null;
}

export function registerBattleTerrainEnv(state, env) {
  if (!state || typeof state !== "object") return;
  if (env) runtimeTerrain.set(state, { request: state.terrainRequest, env });
  else runtimeTerrain.delete(state);
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const firstFrame = (candidates) => {
  for (const c of candidates) {
    if (!c) continue;
    const f = asBattleFrame(c);
    if (f) return f;
  }
  return null;
};

function geoPoint(p) {
  if (p == null) return null;
  try {
    const d = describePosition(p);
    return Number.isFinite(d.lat) && Number.isFinite(d.lon) ? { lat: d.lat, lon: d.lon } : null;
  } catch {
    if (isObj(p)) {
      for (const k of ["position", "pos", "location"]) {
        if (p[k] != null && p[k] !== p) {
          try {
            const d = describePosition(p[k]);
            if (Number.isFinite(d.lat) && Number.isFinite(d.lon)) return { lat: d.lat, lon: d.lon };
          } catch { /* следующая позиция */ }
        }
      }
    }
    return null;
  }
}

function explicitFrame(c) {
  if (!isObj(c)) return null;
  return firstFrame([c.frame]);
}

function envFrame(e) {
  if (!isObj(e)) return null;
  return firstFrame([
    e.aoGridFrame, e.frame,
    Number.isInteger(e.zone) && e.hemisphere ? e : null,
  ]);
}

function nestedEnvFrame(c) {
  if (!isObj(c)) return null;
  const runtime = runtimeTerrain.get(c);
  return firstFrame([
    c.env?.aoGridFrame,
    c.env?.frame,
    c.terrainEnv?.aoGridFrame,
    c.terrainEnv?.frame,
    isObj(c.terrain) ? c.terrain.aoGridFrame : null,
    isObj(c.terrain) ? c.terrain.frame : null,
    c.maneuverEnv?.aoGridFrame,
    c.maneuverEnv?.frame,
    runtime && runtime.request === c.terrainRequest ? runtime.env?.aoGridFrame : null,
    c.battleTerrainEnv?.aoGridFrame,
    c._battleTerrainEnv?.aoGridFrame,
  ]);
}

function stateFrame(c) {
  if (!isObj(c)) return null;
  return firstFrame([
    c.aoGridFrame,
    c.fireSupport?.frame,
    c.fireSupport?.aoGridFrame,
    c.fixture?.frame,
    c.fixture?.aoGridFrame,
    c.fireZones?.frame,
    c.higherHqState?.frame,
    isObj(c.grid) ? c.grid : null,
    c.terrainEnv && Number.isInteger(c.terrainEnv.zone) ? c.terrainEnv : null,
  ]);
}

/** Опорная точка АО, как aoReferencePoint в движке OPORD. */
export function battleAoReferencePoint(state) {
  if (!isObj(state)) return null;
  for (const c of [
    state.doctrineConfig?.aoCenter,
    state.doctrineConfig?.ao?.center,
    state.ao?.center,
    state.ao,
    state.aoCenter,
    state.aoReference,
    state.doctrine?.aoCenter,
  ]) {
    if (!c) continue;
    if (isObj(c) && !Number.isFinite(c.lat) && typeof c.mgrs !== "string") {
      const b = normalizeLatLonBbox(c.bbox ?? c);
      if (Number.isFinite((c.bbox ?? c).latMin) && b) return { lat: (b.latMin + b.latMax) / 2, lon: (b.lonMin + b.lonMax) / 2 };
    }
    const p = geoPoint(c);
    if (p) return p;
  }
  return null;
}

function unitsCenter(state) {
  if (!isObj(state)) return null;
  const units = Array.isArray(state.initialUnits) && state.initialUnits.length ? state.initialUnits
    : Array.isArray(state.units) ? state.units : [];
  let lat = 0, lon = 0, n = 0;
  // Быстрый путь: если у подразделений нет геопривязки, не строим исключения для каждого.
  for (const u of units) {
    if (!u) continue;
    const pos = u.position ?? u.mgrs ?? u;
    const f = frameOfPoint(pos);
    if (!f) continue;
    const p = geoPoint(pos);
    if (p) { lat += p.lat; lon += p.lon; n++; }
  }
  if (n) return { lat: lat / n, lon: lon / n };
  for (const list of [state.fireSupport?.batteries, state.batteries]) {
    if (!Array.isArray(list)) continue;
    for (const b of list) {
      const f = frameOfPoint(b);
      if (f) return f;
    }
  }
  return null;
}

function areaFrame(bboxOrPoint, includeActive = true) {
  const b = normalizeLatLonBbox(bboxOrPoint);
  if (!b) return null;
  const dataset = localTerrainDatasetsForBbox(b)[0];
  if (dataset) {
    const active = includeActive ? activeFrameProvider() : null;
    if (active && Number.isInteger(active.zone)) return active;
    const f = asBattleFrame(dataset.grid ?? dataset.extent);
    if (f) return f;
  }
  return asBattleFrame(b);
}

function areaBox(b) {
  if (!isObj(b)) return null;
  if ([b.latMin, b.latMax, b.lonMin, b.lonMax].every(Number.isFinite)) return b;
  return null;
}

function declaredArea(c) {
  if (!isObj(c)) return null;
  const p = battleAoReferencePoint(c);
  if (p) return areaFrame({ latMin: p.lat, latMax: p.lat, lonMin: p.lon, lonMax: p.lon });
  return null;
}

function stateArea(c) {
  if (!isObj(c)) return null;
  const center = unitsCenter(c);
  if (center) {
    if (Number.isInteger(center.zone)) return center;
    return areaFrame({ latMin: center.lat, latMax: center.lat, lonMin: center.lon, lonMax: center.lon });
  }
  for (const b of [
    c.doctrineConfig?.ao?.bbox, c.ao?.bbox, c.ao, c.terrainRequest?.bbox,
    c.bbox, c.aoBbox, c.terrainEnv?.bbox, c.maneuverEnv?.bbox, c.env?.bbox,
    c.scenario?.bbox, c.scenario?.ao?.bbox,
  ]) {
    const box = areaBox(b);
    if (box) return areaFrame(box);
  }
  if (isObj(c.scenario?.ao)) {
    const p = battleAoReferencePoint({ ao: c.scenario.ao });
    if (p) return areaFrame({ latMin: p.lat, latMax: p.lat, lonMin: p.lon, lonMax: p.lon });
  }
  if (isObj(c.fixture)) return declaredArea(c.fixture);
  return null;
}

function objList(list) {
  return (Array.isArray(list) ? list : []).filter(isObj);
}

/**
 * Ранжированное разрешение:
 * 1 opts.frame; 2 env.aoGridFrame; 3 сетка состояния / fixture;
 * 4 опорная точка AO или центр AO доктрины; 5 активная сетка игры;
 * 6 собственные геопривязанные точки входа.
 */
function pick({ opts = [], envs = [], states = [], contexts = [], frames = [], sources = [] } = {}, maxRank = 6) {
  const o = objList(opts), e = objList(envs), s = objList(states), c = objList(contexts);
  const nested = [...o, ...e, ...c].map((x) => x.state).filter(isObj);
  const allStates = [...s, ...nested];

  for (const f0 of frames) {
    const f = asBattleFrame(f0);
    if (f) return { rank: 1, frame: f };
  }
  for (const x of [...o, ...c]) {
    const f = explicitFrame(x);
    if (f) return { rank: 1, frame: f };
  }
  // Прямо переданная сетка (например, второй аргумент нормализации координаты).
  for (const x of o) {
    if (Number.isInteger(x.zone) && (x.hemisphere === "N" || x.hemisphere === "S") && x.eastingM === undefined
        && x.x === undefined && x.lat === undefined && x.mgrs === undefined) {
      const f = asBattleFrame(x);
      if (f) return { rank: 1, frame: f };
    }
  }

  if (maxRank < 2) return null;
  for (const x of e) {
    const f = envFrame(x) ?? nestedEnvFrame(x);
    if (f) return { rank: 2, frame: f };
  }
  for (const x of [...o, ...c]) {
    const f = firstFrame([x.aoGridFrame]) ?? nestedEnvFrame(x);
    if (f) return { rank: 2, frame: f };
  }
  for (const x of allStates) {
    const f = nestedEnvFrame(x);
    if (f) return { rank: 2, frame: f };
  }

  if (maxRank < 3) return null;
  for (const x of [...allStates, ...c]) {
    const f = firstFrame([x.aoGridFrame]) ?? (allStates.includes(x) ? explicitFrame(x) : null);
    if (f) return { rank: 3, frame: f };
  }
  for (const x of [...allStates, ...o, ...e, ...c]) {
    const f = stateFrame(x);
    if (f) return { rank: 3, frame: f };
  }

  if (maxRank < 4) return null;
  for (const x of [...allStates, ...o, ...e, ...c]) {
    const f = declaredArea(x);
    if (f) return { rank: 4, frame: f };
  }
  for (const x of allStates) {
    const f = stateArea(x);
    if (f) return { rank: 4, frame: f };
  }
  for (const x of [...o, ...e, ...c]) {
    const f = stateArea(x);
    if (f) return { rank: 4, frame: f };
  }

  if (maxRank < 5) return null;
  const active = activeFrameProvider();
  if (active && Number.isInteger(active.zone)) return { rank: 5, frame: active };

  if (maxRank < 6) return null;
  // Точка, переданная как объект с собственной зоной.
  for (const x of [...o, ...c]) {
    if (Number.isInteger(x.zone) && (x.hemisphere === "N" || x.hemisphere === "S")) {
      const f = asBattleFrame(x);
      if (f) return { rank: 6, frame: f };
    }
  }
  const derived = derivedFrom(sources);
  return derived ? { rank: 6, frame: derived } : null;
}

const list = (v) => v == null ? [] : [v];

/**
 * Единое определение сетки боя.
 * resolveBattleFrame({ opts, env, state }) — по умолчанию выбрасывает ошибку, если сетки нет.
 * { required: false } возвращает null для чистых локальных метрических вычислений.
 */
export function resolveBattleFrame(input = {}) {
  const {
    opts = null, env = null, state = null, contexts = [],
    fallback = null, sources = [], required = true, where = "battle_grid_frame",
  } = input ?? {};
  let found = pick({
    opts: list(opts), envs: list(env), states: list(state), contexts,
    sources: fallback != null ? [fallback, ...sources] : sources,
  });
  if (!found && scope) {
    const inherited = resolveScope(scope);
    if (inherited) found = { rank: 1, frame: inherited.frame };
  }
  if (found) return found.frame;
  return required ? missingBattleFrame(where) : null;
}

/** Явно переданная сетка контекстов, без активной сетки и без вывода из точек входа. */
export function contextBattleFrame(...contexts) {
  // Совместимость: универсальные контексты сохраняют state-подобную трактовку.
  const cs = objList(contexts);
  const found = pick({ states: cs }, 4);
  if (!found) return null;
  return found.frame;
}

export function unitsBattleFrame(...contexts) {
  for (const c of contexts) {
    if (!c || typeof c !== "object") continue;
    for (const l of [c.units, c.fireSupport?.batteries, c.batteries]) {
      if (!Array.isArray(l)) continue;
      for (const item of l) {
        const f = frameOfPoint(item);
        if (f) return f;
      }
    }
  }
  return null;
}

let scope = null;

function derivedFrom(sources, depth = 0) {
  if (depth > 2) return null;
  for (const s of sources) {
    if (s == null) continue;
    if (Array.isArray(s)) {
      for (const item of s) {
        const f = derivedFrom([item], depth + 1);
        if (f) return f;
      }
      continue;
    }
    const direct = frameOfPoint(s);
    if (direct) {
      if (s && typeof s === "object" && Number.isFinite(s.lat) && Number.isFinite(s.lon)) {
        return { ...direct, centerLat: s.lat, centerLon: s.lon };
      }
      return direct;
    }
    if (typeof s === "object") {
      const nested = [];
      for (const k of ["launchZone", "impactZone", "estimatedPosition", "uavs", "units", "missions", "sigintStations", "batteries", "stations", "contacts", "tracks", "vertices", "target", "listenerPosition", "deployment"]) {
        if (s[k] != null && s[k] !== s) nested.push(s[k]);
      }
      if (nested.length) {
        const f = derivedFrom(nested, depth + 1);
        if (f) return f;
      }
    }
  }
  return null;
}


function resolveScope(sc) {
  if (!sc.resolved) {
    sc.resolved = true;
    let own = null;
    try {
      own = sc.fixed ?? pick(sc.input, 6);
    } catch (err) {
      sc.resolved = false;
      throw err;
    }
    const parent = sc.parent ? resolveScope(sc.parent) : null;
    if (parent && (!own || parent.rank < own.rank)) sc.result = parent;
    else sc.result = own ?? parent ?? null;
  }
  return sc.result;
}

export function scopedBattleFrame() {
  return scope ? (resolveScope(scope)?.frame ?? null) : null;
}

/** Текущая сетка вложенного расчёта, иначе единое разрешение контекста. */
export function currentBattleFrame(input = {}) {
  const current = scopedBattleFrame();
  if (current) return current;
  return resolveBattleFrame({ ...input, required: input.required ?? false });
}

export function withBattleFrame(input, fn) {
  const previous = scope;
  scope = { input, parent: previous, result: null, resolved: false, fixed: input.fixed ?? null };
  try { return fn(); }
  finally { scope = previous; }
}

export function plainBattleFrame(f) {
  return f ? { kind: "utm", zone: f.zone, hemisphere: battleHemisphere(f, null, "battle_grid_frame") } : null;
}

/** Сериализуемая сетка для передачи из состояния игры. */
export function gameBattleFrame(state) {
  const f = resolveBattleFrame({ state, required: false });
  if (!f) return null;
  const out = plainBattleFrame(f);
  if (Number.isFinite(f.centerLat) && Number.isFinite(f.centerLon)) {
    out.centerLat = f.centerLat;
    out.centerLon = f.centerLon;
  }
  return out;
}

export function battleFrameOption(state) {
  const frame = gameBattleFrame(state);
  return frame ? { frame } : {};
}
