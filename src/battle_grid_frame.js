// Определение сетки UTM из окружения или состояния боя. Без запасного места.
import { toUtm } from "./mgrs.js";

export const BATTLE_FRAME_MISSING_RU = "Не задана сетка района боя: для координаты без зоны UTM передайте сетку боя";
export function missingBattleFrame(where) {
  throw new Error(BATTLE_FRAME_MISSING_RU + (where ? " (" + where + ")" : ""));
}

export function asBattleFrame(candidate) {
  if (!candidate || typeof candidate !== "object" || candidate.kind === "metric") return null;
  if (typeof candidate.toGrid === "function" && Number.isInteger(candidate.zone)) return candidate;
  if (Number.isInteger(candidate.zone) && candidate.zone >= 1 && candidate.zone <= 60) {
    const hemisphere = candidate.hemisphere === "S" || candidate.hemisphere === "N" ? candidate.hemisphere
      : Number.isFinite(candidate.centerLat) ? (candidate.centerLat < 0 ? "S" : "N")
      : Number.isFinite(candidate.lat) ? (candidate.lat < 0 ? "S" : "N") : null;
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

/** Явная сетка из options / env / state; без вывода из произвольных точек. */
export function contextBattleFrame(...contexts) {
  for (const c of contexts) {
    if (!c || typeof c !== "object" || Array.isArray(c)) continue;
    const candidates = [
      c.aoGridFrame, c.frame, c.grid && !Array.isArray(c.grid) ? c.grid : null,
      c.env?.aoGridFrame, c.env?.frame,
      c.terrainEnv?.aoGridFrame, c.terrainEnv?.frame,
      c.terrain && typeof c.terrain === "object" ? c.terrain.aoGridFrame : null,
      c.terrain && typeof c.terrain === "object" ? c.terrain.frame : null,
      c.maneuverEnv?.aoGridFrame, c.maneuverEnv?.frame,
      c.state?.aoGridFrame, c.state?.frame, c.state?.fireSupport?.frame,
      c.fireSupport?.frame, c.fireZones?.frame, c.higherHqState?.frame,
      Number.isInteger(c.zone) && (c.hemisphere === "N" || c.hemisphere === "S") ? c : null,
      c.terrainEnv && Number.isInteger(c.terrainEnv.zone) ? c.terrainEnv : null,
      c.bbox, c.aoBbox, c.terrainEnv?.bbox, c.maneuverEnv?.bbox,
      c.ao && typeof c.ao === "object" ? c.ao : null,
      c.scenario?.bbox,
    ];
    for (const candidate of candidates) {
      const f = asBattleFrame(candidate);
      if (f) return f;
    }
  }
  return null;
}

export function unitsBattleFrame(...contexts) {
  for (const c of contexts) {
    if (!c || typeof c !== "object") continue;
    for (const list of [c.units, c.fireSupport?.batteries, c.batteries]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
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

export function scopedBattleFrame() {
  return scope ? resolveScope(scope) : null;
}

function resolveScope(sc) {
  if (sc.frame) return sc.frame;
  if (!sc.resolved) {
    sc.resolved = true;
    sc.frame = (sc.parent ? resolveScope(sc.parent) : null) ?? sc.active ?? derivedFrom(sc.sources);
  }
  return sc.frame;
}

export function withBattleFrame({ contexts = [], active = null, sources = [] }, fn) {
  const previous = scope;
  const explicit = contextBattleFrame(...contexts);
  scope = {
    frame: explicit,
    parent: explicit ? null : previous,
    active: active && Number.isInteger(active.zone) ? active : null,
    resolved: false,
    sources,
  };
  try { return fn(); }
  finally { scope = previous; }
}

export function plainBattleFrame(f) {
  return f ? { kind: "utm", zone: f.zone, hemisphere: f.hemisphere === "S" ? "S" : "N" } : null;
}

/** Сериализуемая сетка для передачи из состояния игры. */
export function gameBattleFrame(state) {
  const f = contextBattleFrame(state) ?? unitsBattleFrame(state);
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
