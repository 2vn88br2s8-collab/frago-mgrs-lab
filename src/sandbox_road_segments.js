// Преобразование загруженных дорог в участки дорог для планировщика.
// Листовой модуль: не импортирует модули местности, чтобы не создавать циклических импортов.
import DEPLOY_DATA from "../data/sandbox_deployment.json" with { type: "json" };

function clipRoadLine(a, b, box) {
  let t0 = 0, t1 = 1;
  const dx = b.lon - a.lon, dy = b.lat - a.lat;
  for (const [p, q] of [
    [-dx, a.lon - box.lonMin], [dx, box.lonMax - a.lon],
    [-dy, a.lat - box.latMin], [dy, box.latMax - a.lat],
  ]) {
    if (p === 0) {
      if (q < 0) return null;
    } else {
      const t = q / p;
      if (p < 0) {
        if (t > t1) return null;
        if (t > t0) t0 = t;
      } else {
        if (t < t0) return null;
        if (t < t1) t1 = t;
      }
    }
  }
  const at = (t) => t === 0 ? { lat: a.lat, lon: a.lon }
    : t === 1 ? { lat: b.lat, lon: b.lon }
    : { lat: a.lat + dy * t, lon: a.lon + dx * t };
  return [at(t0), at(t1)];
}

/**
 * Преобразует загруженные дороги в roadSegments для src/maneuver_modes.js.
 * Чистая функция; обрезает геометрию по границам запроса.
 */
export function buildSandboxRoadSegments(payload, request) {
  if (!request || !request.bbox || !request.roads) return [];
  const rc = DEPLOY_DATA.reliefRequest.roads;
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.elements) ? payload.elements : [];
  const allowed = new Set(request.roads.highways || []);
  const has = (o, k) => typeof k === "string" && Object.prototype.hasOwnProperty.call(o, k);
  const same = (a, b) => a && b && a.lat === b.lat && a.lon === b.lon;
  const valid = (p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lon);
  const seen = new Set();
  const out = [];
  for (const el of list) {
    if (!el || (el.type !== undefined && el.type !== "way" && el.type !== "road")) continue;
    if (el.id !== undefined && el.id !== null) {
      const id = String(el.id);
      if (seen.has(id)) continue;
      seen.add(id);
    }
    const tags = el.tags ?? el;
    const highway = tags.highway;
    if (!allowed.has(highway) || !has(rc.classes, highway) || !Array.isArray(el.geometry)) continue;
    const cls = rc.classes[highway];
    const rawSurface = typeof tags.surface === "string" ? tags.surface.split(";")[0].trim().toLowerCase() : null;
    const surface = has(rc.surfaceMap, rawSurface) ? rc.surfaceMap[rawSurface] : cls.surface;
    const lanes = typeof tags.lanes === "string" && /^[1-9][0-9]*$/.test(tags.lanes) ? Number(tags.lanes)
      : Number.isInteger(tags.lanes) && tags.lanes > 0 ? tags.lanes : 0;
    const widthM = lanes ? Math.min(lanes, rc.maxLanes) * rc.laneWidthM : cls.widthM;
    const bridge = typeof tags.bridge === "string" && tags.bridge !== "" && tags.bridge !== "no";
    let current = null;
    const finish = () => {
      if (current && current.length >= 2) {
        out.push({ points: current, surface, widthM, highway, ...(bridge ? { bridge: true } : {}) });
      }
      current = null;
    };
    for (let i = 0; i + 1 < el.geometry.length; i++) {
      const a = el.geometry[i], b = el.geometry[i + 1];
      const clipped = valid(a) && valid(b) ? clipRoadLine(a, b, request.bbox) : null;
      if (!clipped || same(clipped[0], clipped[1])) {
        finish();
        continue;
      }
      if (current && same(current[current.length - 1], clipped[0])) current.push(clipped[1]);
      else {
        finish();
        current = [clipped[0], clipped[1]];
      }
    }
    finish();
  }
  return out;
}
