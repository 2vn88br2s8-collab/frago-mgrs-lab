// Общий расчёт берегов переправ. Инженерный модуль экспортирует этот же API.
import { toUtm, utmToLatLon, latLonToUtm, utmToMgrs, parseMgrs } from "./mgrs.js";
import { resolveBattleFrame, contextBattleFrame, frameOfPoint } from "./battle_grid_frame.js";

export function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

export function isNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function r2(v) {
  return Math.round(v * 100) / 100;
}

export function resolveStateFrame(state, point = null) {
  const fromPt = frameOfPoint(point);
  if (fromPt) return fromPt;
  const ctx = contextBattleFrame(state);
  if (ctx) return ctx;
  try {
    return resolveBattleFrame({ state });
  } catch {
    return null;
  }
}

export function resolveCrossingPoint(point, state = null) {
  if (!point || typeof point !== "object") return null;
  if (isNum(point.lat) && isNum(point.lon)) {
    const u = latLonToUtm(point.lat, point.lon);
    return {
      zone: u.zone,
      hemisphere: u.hemisphere,
      eastingM: r2(u.eastingM),
      northingM: r2(u.northingM),
      lat: point.lat,
      lon: point.lon,
    };
  }
  if (typeof point.mgrs === "string" && point.mgrs.trim()) {
    const u = toUtm(point.mgrs.trim());
    const ll = utmToLatLon(u.zone, u.hemisphere, u.eastingM, u.northingM);
    return {
      zone: u.zone,
      hemisphere: u.hemisphere,
      eastingM: r2(u.eastingM),
      northingM: r2(u.northingM),
      lat: ll.lat,
      lon: ll.lon,
    };
  }
  const e = isNum(point.eastingM) ? point.eastingM : (isNum(point.e) ? point.e : (isNum(point.x) ? point.x : null));
  const n = isNum(point.northingM) ? point.northingM : (isNum(point.n) ? point.n : (isNum(point.y) ? point.y : null));
  if (e === null || n === null) return null;
  const frame = (Number.isInteger(point.zone) && (point.hemisphere === "N" || point.hemisphere === "S"))
    ? { zone: point.zone, hemisphere: point.hemisphere }
    : resolveStateFrame(state, point);
  if (!frame || !Number.isInteger(frame.zone) || (frame.hemisphere !== "N" && frame.hemisphere !== "S")) {
    throw new Error("Не задана сетка района боя (zone/hemisphere) для координаты переправы");
  }
  const ll = utmToLatLon(frame.zone, frame.hemisphere, e, n);
  return {
    zone: frame.zone,
    hemisphere: frame.hemisphere,
    eastingM: r2(e),
    northingM: r2(n),
    lat: ll.lat,
    lon: ll.lon,
  };
}

export function isDict(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

export function hasTerrainCrossings(o) {
  return isDict(o) && (
    Array.isArray(o.waterCrossings) || Array.isArray(o.water?.crossings) ||
    Array.isArray(o.crossings) || Array.isArray(o.bridges) || Array.isArray(o.fords) ||
    typeof o.listCrossings === "function"
  );
}

export function mapTerrain(state, opts = {}) {
  if (isDict(opts?.terrainEnv)) return opts.terrainEnv;
  if (isDict(opts?.env?.terrainEnv)) return opts.env.terrainEnv;
  if (isDict(opts?.terrain)) return opts.terrain;
  if (isDict(opts?.env)) {
    if (isDict(opts.env.terrain)) return opts.env.terrain;
    if (hasTerrainCrossings(opts.env)) return opts.env;
  }
  if (isDict(state?.terrainEnv)) return state.terrainEnv;
  if (isDict(state?.env)) return state.env;
  return null;
}

export function terrainFrame(state, terrain) {
  const candidates = [terrain, terrain?.aoGridFrame];
  for (const c of candidates) {
    if (Number.isInteger(c?.zone) && (c.hemisphere === "N" || c.hemisphere === "S")) return c;
  }
  return null;
}

function bankSegment(crossing, opts) {
  if (isDict(crossing.waterSegment)) return { segment: crossing.waterSegment, terrain: mapTerrain(opts.state, opts) };
  const id = crossing.waterSegmentId;
  if (id === undefined || id === null || id === "") return null;
  const state = isDict(opts.state) ? opts.state : null;
  const terrain = mapTerrain(state, opts);
  const sources = [
    [opts.terrainEnv, opts.terrainEnv?.waterSegments],
    [opts.terrainEnv, opts.terrainEnv?.water?.segments],
    [terrain, terrain?.waterSegments],
    [terrain, terrain?.water?.segments],
    [state?.terrainEnv, state?.terrainEnv?.waterSegments],
    [state?.env, state?.env?.waterSegments],
    [null, state?.waterSegments],
    [null, state?.water?.segments],
  ];
  for (const [env, list] of sources) {
    if (!Array.isArray(list)) continue;
    const hit = list.find((s) => isDict(s) && s.id !== undefined && String(s.id) === String(id));
    if (hit) return { segment: hit, terrain: env ?? terrain };
  }
  return null;
}

function nearestOnSegment(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const t = len2 > 0 ? clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / len2, 0, 1) : 0;
  const point = { x: a.x + t * dx, y: a.y + t * dy };
  return { point, distance: Math.hypot(p.x - point.x, p.y - point.y), t };
}

function pointInBankPolygon(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i];
    const b = poly[j];
    if ((a.y > p.y) !== (b.y > p.y) &&
        p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/**
 * Возвращает ближний (a) и дальний (b) берега переправы.
 * Использует концы polyline, затем polygon, а для точечной переправы — водный участок.
 * Формат точек совпадает с форматом координат переправы.
 * Порядок: от начала к концу polyline; для полигона и точки — детерминированный,
 * причём для точки a находится на стороне самой точки, если она смещена от середины.
 * Если задан opts.from, a — берег, ближайший к этой точке.
 * Если определить берега нельзя, возвращает { ok: false, reasonRu }.
 *
 * @param {object} crossing
 * @param {{state?: object, terrainEnv?: object, from?: object}} [opts]
 * @returns {{a: object, b: object} | {ok: false, reasonRu: string}}
 */
export function getCrossingBankPoints(crossing, opts = {}) {
  const fail = (reasonRu = "Не удалось определить берега переправы") => ({ ok: false, reasonRu });
  if (!isDict(crossing)) return fail();
  const options = isDict(opts) ? opts : {};
  try {
    const state = isDict(options.state) ? options.state : null;
    const terrain = mapTerrain(state, options);
    const contextState = state ?? (terrain ? { terrainEnv: terrain } : null);

    const world = (p, env = terrain) => {
      if (!isDict(p)) throw new Error("Некорректная координата");
      const geographic = (isNum(p.lat) && isNum(p.lon)) || (typeof p.mgrs === "string" && p.mgrs.trim() !== "");
      let input = p;
      if (!geographic) {
        if (p.hemisphere !== undefined && p.hemisphere !== "N" && p.hemisphere !== "S") {
          throw new Error("Некорректное полушарие");
        }
        const frame = terrainFrame(state, env);
        if (p.zone === undefined && p.hemisphere === undefined && frame) {
          input = { ...p, zone: frame.zone, hemisphere: frame.hemisphere };
        }
      }
      const w = resolveCrossingPoint(input, contextState ?? (env ? { terrainEnv: env } : null));
      if (!w) throw new Error("Некорректная координата");
      return w;
    };

    const polyline = Array.isArray(crossing.polyline) && crossing.polyline.length >= 2 ? crossing.polyline : null;
    const polygon = !polyline && Array.isArray(crossing.polygon) && crossing.polygon.length >= 3 ? crossing.polygon : null;
    const template = polyline ? polyline[0] : polygon ? polygon[0] : crossing.position;
    if (!isDict(template)) return fail();

    const origin = world(template);
    const frame = {
      zone: Number.isInteger(template.zone) && template.zone >= 1 && template.zone <= 60 ? template.zone : origin.zone,
      hemisphere: template.hemisphere === "N" || template.hemisphere === "S" ? template.hemisphere : origin.hemisphere,
    };
    const projectWorld = (w) => {
      const u = latLonToUtm(w.lat, w.lon, { zone: frame.zone });
      let y = u.northingM;
      if (u.hemisphere !== frame.hemisphere) y += frame.hemisphere === "S" ? 10000000 : -10000000;
      return { x: u.eastingM, y };
    };
    const project = (p, env = terrain) => projectWorld(world(p, env));

    let mgrsPrecision = 1;
    if (typeof template.mgrs === "string") {
      const parsed = parseMgrs(template.mgrs);
      mgrsPrecision = parsed.precisionM;
    }
    const format = (p) => {
      let zone = frame.zone;
      let hemi = frame.hemisphere;
      let y = p.y;
      if (hemi === "N" && y < 0) {
        hemi = "S";
        y += 10000000;
      } else if (hemi === "S" && y >= 10000000) {
        hemi = "N";
        y -= 10000000;
      }
      const ll = utmToLatLon(zone, hemi, p.x, y);
      const out = {};
      for (const k of Object.keys(template)) {
        if (k === "zone") out.zone = zone;
        else if (k === "hemisphere") out.hemisphere = hemi;
        else if (k === "eastingM" || k === "e" || k === "x") out[k] = r2(p.x);
        else if (k === "northingM" || k === "n" || k === "y") out[k] = r2(y);
        else if (k === "lat") out.lat = ll.lat;
        else if (k === "lon") out.lon = ll.lon;
        else if (k === "mgrs") out.mgrs = utmToMgrs({ zone, hemisphere: hemi, eastingM: p.x, northingM: y }, mgrsPrecision);
      }
      return out;
    };

    let a = null;
    let b = null;
    let result = null;

    if (polyline) {
      const first = polyline[0];
      const last = polyline[polyline.length - 1];
      a = project(first);
      b = project(last);
      if (Math.hypot(a.x - b.x, a.y - b.y) < 1e-6) return fail("Концы переправы совпадают");
      const sameFormat = JSON.stringify(Object.keys(first).sort()) === JSON.stringify(Object.keys(last).sort());
      result = { a: clone(first), b: sameFormat ? clone(last) : format(b) };
    } else if (polygon) {
      const pts = polygon.map((p) => project(p));
      if (pts.length > 1 && Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y) < 1e-6) pts.pop();
      if (pts.length < 3) return fail();
      const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
      const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length;
      let xx = 0, xy = 0, yy = 0;
      for (const p of pts) {
        xx += (p.x - cx) ** 2;
        xy += (p.x - cx) * (p.y - cy);
        yy += (p.y - cy) ** 2;
      }
      const angle = 0.5 * Math.atan2(2 * xy, xx - yy);
      let axis = { x: Math.cos(angle), y: Math.sin(angle) };
      // Если задан водный участок, ось переправы перпендикулярна его направлению.
      const found = bankSegment(crossing, options);
      if (found) {
        const seg = found.segment;
        const line = Array.isArray(seg.points) && seg.points.length >= 2 ? seg.points
          : (Array.isArray(seg.polyline) && seg.polyline.length >= 2 ? seg.polyline : null);
        if (line) {
          const river = line.map((p) => project(p, found.terrain ?? terrain));
          let best = null;
          for (let i = 0; i + 1 < river.length; i++) {
            const len = Math.hypot(river[i + 1].x - river[i].x, river[i + 1].y - river[i].y);
            if (len < 1e-6) continue;
            const near = nearestOnSegment({ x: cx, y: cy }, river[i], river[i + 1]);
            if (!best || near.distance < best.distance) {
              best = { distance: near.distance, axis: { x: -(river[i + 1].y - river[i].y) / len, y: (river[i + 1].x - river[i].x) / len } };
            }
          }
          if (best) axis = best.axis;
        }
      }
      const ts = pts.map((p) => (p.x - cx) * axis.x + (p.y - cy) * axis.y);
      const min = Math.min(...ts);
      const max = Math.max(...ts);
      if (max - min < 1e-6) return fail();
      a = { x: cx + axis.x * min, y: cy + axis.y * min };
      b = { x: cx + axis.x * max, y: cy + axis.y * max };
    } else {
      const p = project(crossing.position);
      const found = bankSegment(crossing, options);
      if (!found) return fail("Не найден водный участок переправы");
      const seg = found.segment;
      const env = found.terrain ?? terrain;
      const waterPolygon = Array.isArray(seg.polygon) && seg.polygon.length >= 3 ? seg.polygon : null;
      const line = Array.isArray(seg.points) && seg.points.length >= 2 ? seg.points
        : (Array.isArray(seg.polyline) && seg.polyline.length >= 2 ? seg.polyline
          : (Array.isArray(seg.centerline) && seg.centerline.length >= 2 ? seg.centerline : null));

      if (waterPolygon && (seg.geometryType === "polygon" || !line)) {
        const poly = waterPolygon.map((q) => project(q, env));
        let best = null;
        for (let i = 0; i < poly.length; i++) {
          const s = poly[i];
          const e = poly[(i + 1) % poly.length];
          const len = Math.hypot(e.x - s.x, e.y - s.y);
          if (len < 1e-6) continue;
          const near = nearestOnSegment(p, s, e);
          if (!best || near.distance < best.distance) {
            best = { ...near, normal: { x: -(e.y - s.y) / len, y: (e.x - s.x) / len } };
          }
        }
        if (!best) return fail();
        const dir = best.normal;
        let start;
        let forcedStart = null;
        if (pointInBankPolygon(p, poly) && best.distance > 1e-6) {
          start = p;
        } else {
          const eps = 0.01;
          const plus = { x: best.point.x + dir.x * eps, y: best.point.y + dir.y * eps };
          const minus = { x: best.point.x - dir.x * eps, y: best.point.y - dir.y * eps };
          if (pointInBankPolygon(plus, poly)) start = plus;
          else if (pointInBankPolygon(minus, poly)) start = minus;
          else return fail();
          forcedStart = best.point;
        }
        const intersections = [];
        for (let i = 0; i < poly.length; i++) {
          const s = poly[i];
          const e = poly[(i + 1) % poly.length];
          const ex = e.x - s.x;
          const ey = e.y - s.y;
          const den = dir.x * ey - dir.y * ex;
          if (Math.abs(den) < 1e-9) continue;
          const qx = s.x - start.x;
          const qy = s.y - start.y;
          const t = (qx * ey - qy * ex) / den;
          const u = (qx * dir.y - qy * dir.x) / den;
          if (u >= -1e-9 && u <= 1 + 1e-9) intersections.push(t);
        }
        const before = intersections.filter((t) => t < 0);
        const after = intersections.filter((t) => t > 0);
        if (!before.length || !after.length) return fail();
        const lo = Math.max(...before);
        const hi = Math.min(...after);
        a = { x: start.x + dir.x * lo, y: start.y + dir.y * lo };
        b = { x: start.x + dir.x * hi, y: start.y + dir.y * hi };
        if (forcedStart) {
          if (Math.hypot(a.x - forcedStart.x, a.y - forcedStart.y) <= Math.hypot(b.x - forcedStart.x, b.y - forcedStart.y)) a = clone(forcedStart);
          else b = clone(forcedStart);
        }
        if (Math.hypot(a.x - p.x, a.y - p.y) > Math.hypot(b.x - p.x, b.y - p.y) + 1e-6) [a, b] = [b, a];
      } else if (line) {
        const river = line.map((q) => project(q, env));
        let best = null;
        for (let i = 0; i + 1 < river.length; i++) {
          const s = river[i];
          const e = river[i + 1];
          const len = Math.hypot(e.x - s.x, e.y - s.y);
          if (len < 1e-6) continue;
          const near = nearestOnSegment(p, s, e);
          if (!best || near.distance < best.distance) best = { ...near, s, dx: (e.x - s.x) / len, dy: (e.y - s.y) / len };
        }
        const width = isNum(seg.widthM) && seg.widthM > 0 ? seg.widthM
          : (isNum(crossing.widthM) && crossing.widthM > 0 ? crossing.widthM : null);
        if (!best || width === null) return fail("Не определены направление или ширина водного участка");
        const along = (p.x - best.s.x) * best.dx + (p.y - best.s.y) * best.dy;
        const center = { x: best.s.x + along * best.dx, y: best.s.y + along * best.dy };
        const nx = -best.dy;
        const ny = best.dx;
        a = { x: center.x + nx * width / 2, y: center.y + ny * width / 2 };
        b = { x: center.x - nx * width / 2, y: center.y - ny * width / 2 };
        if (Math.hypot(a.x - p.x, a.y - p.y) > Math.hypot(b.x - p.x, b.y - p.y) + 1e-6) [a, b] = [b, a];
      } else {
        return fail("Не задана геометрия водного участка переправы");
      }
    }

    if (!result) result = { a: format(a), b: format(b) };

    if (options.from !== undefined && options.from !== null) {
      const ref = project(options.from);
      if (Math.hypot(a.x - ref.x, a.y - ref.y) > Math.hypot(b.x - ref.x, b.y - ref.y) + 1e-6) {
        result = { a: result.b, b: result.a };
      }
    }
    return result;
  } catch {
    return fail();
  }
}
