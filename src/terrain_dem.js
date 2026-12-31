// Непрерывный рельеф (DEM) AO Гостомеля (36UUB), карта препятствий и укрытий,
// подготовка реальных дистанций и LOS «боец против бойца» для src/squad_combat.js.
// Объединяет опорные высоты HOSTOMEL_AO_REFERENCE_POINTS (src/physical_los.js),
// непрерывную LOS src/physical_los.js, препятствия маршрутизатора src/mgrs_pathfinding.js,
// боевые порядки src/maneuver_modes.js, дымовые завесы (как в src/fow_istar.js)
// и инженерные фортификации src/engineering.js.
// Чистый ES-модуль без DOM, полностью детерминированный, без сеточной привязки результата.

import {
  toUtm, describePosition, utmToLatLon, latLonToUtm, distanceMeters,
} from "./mgrs.js";
import { computeLineOfSight, HOSTOMEL_AO_REFERENCE_POINTS } from "./physical_los.js";
import { updateSoldiersWorldPositions, isSoldierAlive, worldPoint } from "./maneuver_modes.js";
import { getFortificationCoverAt } from "./engineering.js";
import { smokeTransmittanceAlong } from "./fow_istar.js";
import { parseOsmBuilding } from "./terrain_providers.js";

export const TERRAIN_DEM_CONTRACT_VERSION = "1.0.0";

const DEG = Math.PI / 180;
const ZONE = 36;
const HEMI = "N";

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;

// ------------------------------------------------------------------ позиции

/** Любая позиция -> { e, n } в сетке UTM зоны 36N (AO Гостомеля). */
export function toAoGrid(pos) {
  if (pos && typeof pos === "object" && !Array.isArray(pos)) {
    if (typeof pos.eastingM === "number" && typeof pos.northingM === "number"
        && (pos.zone === undefined || pos.zone === ZONE)
        && (pos.hemisphere === undefined || pos.hemisphere === HEMI)
        && typeof pos.lat !== "number" && !pos.utm) {
      return { e: pos.eastingM, n: pos.northingM };
    }
    if (typeof pos.easting === "number" && typeof pos.northing === "number"
        && (pos.zone === undefined || pos.zone === ZONE)
        && (pos.hemisphere === undefined || pos.hemisphere === HEMI)
        && typeof pos.eastingM !== "number" && typeof pos.lat !== "number" && typeof pos.mgrs !== "string" && !pos.utm) {
      return { e: pos.easting, n: pos.northing };
    }
    if (typeof pos.x === "number" && typeof pos.y === "number" && typeof pos.lat !== "number") return { e: pos.x, n: pos.y };
    if (typeof pos.e === "number" && typeof pos.n === "number" && typeof pos.lat !== "number") return { e: pos.e, n: pos.n };
    if (pos.position && typeof pos.mgrs !== "string" && typeof pos.lat !== "number" && !pos.utm
        && typeof pos.eastingM !== "number" && typeof pos.easting !== "number") {
      return toAoGrid(pos.position);
    }
  }
  let p = pos;
  if (p && typeof p === "object" && p.utm && typeof p.utm === "object" && typeof p.utm.easting === "number"
      && typeof p.utm.eastingM !== "number" && p.utm.zone !== undefined) {
    p = { ...p, utm: { ...p.utm, eastingM: p.utm.easting, northingM: p.utm.northing } };
  }
  if (p && typeof p === "object" && !p.utm && !p.pose && typeof p.easting === "number" && typeof p.northing === "number"
      && p.zone !== undefined && typeof p.eastingM !== "number") {
    p = { zone: p.zone, hemisphere: p.hemisphere ?? HEMI, eastingM: p.easting, northingM: p.northing };
  }
  const u = toUtm(p);
  const h = u.hemisphere ?? HEMI;
  if (u.zone === ZONE && h === HEMI) return { e: u.eastingM, n: u.northingM };
  const ll = utmToLatLon(u.zone, h, u.eastingM, u.northingM);
  const re = latLonToUtm(ll.lat, ll.lon, { zone: ZONE });
  return { e: re.eastingM, n: re.northingM };
}

function aoPoint(e, n) {
  const d = describePosition({ zone: ZONE, hemisphere: HEMI, eastingM: e, northingM: n });
  return {
    eastingM: r2(e), northingM: r2(n), easting: r2(e), northing: r2(n), zone: ZONE, hemisphere: HEMI,
    mgrs: d.mgrs, lat: d.lat, lon: d.lon,
  };
}

const P = (e, n) => ({ eastingM: e, northingM: n, zone: ZONE, hemisphere: HEMI });

// ------------------------------------------------------------------ DEM

const REF = Object.fromEntries(HOSTOMEL_AO_REFERENCE_POINTS.map((p) => [p.id, p]));

/**
 * Опорные точки DEM: реальные опорные точки AO (их паспортные высоты) +
 * модельные точки возвышенностей вокруг аэродрома (165–182 м) и переходных участков.
 */
export const HOSTOMEL_DEM_CONTROL_POINTS = Object.freeze([
  ...HOSTOMEL_AO_REFERENCE_POINTS.map((p) => Object.freeze({
    id: p.id, kind: "reference", eastingM: p.eastingM, northingM: p.northingM, elevationM: p.elevationM, mgrs: p.mgrs,
  })),
  ...[
    { id: "ridge_west_of_airport", e: 297800, n: 5610500, z: 178 },
    { id: "ridge_northwest", e: 299200, n: 5613200, z: 174 },
    { id: "high_ground_north", e: 303800, n: 5613800, z: 170 },
    { id: "ridge_southwest_bucha", e: 300600, n: 5602600, z: 168 },
    { id: "upland_south", e: 305000, n: 5601500, z: 150 },
    { id: "terrace_east_airport", e: 304200, n: 5608600, z: 140 },
  ].map((p) => Object.freeze({
    id: p.id, kind: "model", eastingM: p.e, northingM: p.n, elevationM: p.z,
    mgrs: describePosition(P(p.e, p.n)).mgrs,
  })),
]);

// Модифицированный метод Шепарда (обратные расстояния, степень 3): точно проходит через
// опорные точки, непрерывен и гладок всюду, без сеточных разрывов.
const SHEPARD_POWER = 3;
function packControlPoints(points) {
  const len = points.length;
  const ce = new Float64Array(len);
  const cn = new Float64Array(len);
  const cz = new Float64Array(len);
  for (let i = 0; i < len; i++) {
    ce[i] = points[i].eastingM;
    cn[i] = points[i].northingM;
    cz[i] = points[i].elevationM;
  }
  return { len, ce, cn, cz };
}

function shepardPacked(packed, e, n) {
  const { len, ce, cn, cz } = packed;
  let sw = 0;
  let sz = 0;
  for (let i = 0; i < len; i++) {
    const de = e - ce[i];
    const dn = n - cn[i];
    const d2 = de * de + dn * dn;
    if (d2 < 1e-8) return cz[i];
    const w = 1 / Math.pow(d2, SHEPARD_POWER / 2);
    sw += w;
    sz += w * cz[i];
  }
  return sz / sw;
}

function packPolyline(line, padM) {
  const segCount = Math.max(0, line.length - 1);
  const ax = new Float64Array(segCount);
  const ay = new Float64Array(segCount);
  const dx = new Float64Array(segCount);
  const dy = new Float64Array(segCount);
  const invL2 = new Float64Array(segCount);
  let minE = Infinity, maxE = -Infinity, minN = Infinity, maxN = -Infinity;
  for (let i = 0; i < line.length; i++) {
    const p = line[i];
    if (p.e < minE) minE = p.e;
    if (p.e > maxE) maxE = p.e;
    if (p.n < minN) minN = p.n;
    if (p.n > maxN) maxN = p.n;
  }
  for (let i = 0; i < segCount; i++) {
    const a = line[i]; const b = line[i + 1];
    ax[i] = a.e; ay[i] = a.n;
    const ddx = b.e - a.e; const ddy = b.n - a.n;
    dx[i] = ddx; dy[i] = ddy;
    const l2 = ddx * ddx + ddy * ddy;
    invL2[i] = l2 > 0 ? 1 / l2 : 0;
  }
  return { segCount, ax, ay, dx, dy, invL2, minE: minE - padM, maxE: maxE + padM, minN: minN - padM, maxN: maxN + padM };
}

function distToPackedPolylineSq(e, n, pl) {
  const { segCount, ax, ay, dx, dy, invL2 } = pl;
  let best = Infinity;
  for (let i = 0; i < segCount; i++) {
    const px = e - ax[i];
    const py = n - ay[i];
    const il2 = invL2[i];
    let t = il2 > 0 ? (px * dx[i] + py * dy[i]) * il2 : 0;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    const rx = px - t * dx[i];
    const ry = py - t * dy[i];
    const d2 = rx * rx + ry * ry;
    if (d2 < best) best = d2;
  }
  return best;
}

// ------------------------------------------------------------------ геометрия зон

function pointInPoly(p, poly) {
  const pe = p.e; const pn = p.n;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]; const b = poly[j];
    if ((a.n > pn) !== (b.n > pn)) {
      const x = a.e + ((pn - a.n) * (b.e - a.e)) / (b.n - a.n);
      if (pe < x) inside = !inside;
    }
  }
  return inside;
}

function pointSegDistXY(pe, pn, a, b) {
  const dx = b.e - a.e; const dy = b.n - a.n;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((pe - a.e) * dx + (pn - a.n) * dy) / l2 : 0;
  t = clamp(t, 0, 1);
  return Math.hypot(pe - (a.e + t * dx), pn - (a.n + t * dy));
}

function pointSegDist(p, a, b) {
  return pointSegDistXY(p.e, p.n, a, b);
}

function distToPolyline(p, line) {
  let best = Infinity;
  const pe = p.e; const pn = p.n;
  for (let i = 0; i + 1 < line.length; i++) best = Math.min(best, pointSegDistXY(pe, pn, line[i], line[i + 1]));
  return best;
}

function distToPolygonEdge(p, poly) {
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) best = Math.min(best, pointSegDistXY(p.e, p.n, poly[j], poly[i]));
  return best;
}

function orientedRect(a, b, halfW, ext = 0) {
  const L = Math.hypot(b.e - a.e, b.n - a.n) || 1;
  const ux = (b.e - a.e) / L; const uy = (b.n - a.n) / L;
  const nx = -uy * halfW; const ny = ux * halfW;
  const a2 = { e: a.e - ux * ext, n: a.n - uy * ext };
  const b2 = { e: b.e + ux * ext, n: b.n + uy * ext };
  return [
    { e: a2.e + nx, n: a2.n + ny }, { e: b2.e + nx, n: b2.n + ny },
    { e: b2.e - nx, n: b2.n - ny }, { e: a2.e - nx, n: a2.n - ny },
  ];
}

function box(e0, n0, e1, n1) {
  return [{ e: e0, n: n0 }, { e: e1, n: n0 }, { e: e1, n: n1 }, { e: e0, n: n1 }];
}

function corridor(line, halfW) {
  // полоса вокруг ломаной: левая сторона вперёд, правая назад
  const left = []; const right = [];
  for (let i = 0; i < line.length; i++) {
    const a = line[Math.max(0, i - 1)]; const b = line[Math.min(line.length - 1, i + 1)];
    const L = Math.hypot(b.e - a.e, b.n - a.n) || 1;
    const nx = (-(b.n - a.n) / L) * halfW; const ny = ((b.e - a.e) / L) * halfW;
    left.push({ e: line[i].e + nx, n: line[i].n + ny });
    right.push({ e: line[i].e - nx, n: line[i].n - ny });
  }
  return left.concat(right.reverse());
}

const RWY15 = { e: REF.antonov_rwy15_threshold.eastingM, n: REF.antonov_rwy15_threshold.northingM };
const RWY33 = { e: REF.antonov_rwy33_threshold.eastingM, n: REF.antonov_rwy33_threshold.northingM };
const ARP = { e: REF.antonov_airport_ref.eastingM, n: REF.antonov_airport_ref.northingM };
const HOST = { e: REF.hostomel_center.eastingM, n: REF.hostomel_center.northingM };
const BRIDGE = { e: REF.irpin_bridge_hostomel.eastingM, n: REF.irpin_bridge_hostomel.northingM };
const MOSH = { e: REF.moshchun_forest_edge.eastingM, n: REF.moshchun_forest_edge.northingM };
const BUCHA = { e: REF.bucha_station_approach.eastingM, n: REF.bucha_station_approach.northingM };

// Русло р. Ирпень: с севера (Мощун) на юг через мост у Гостомеля (Мостище).
const IRPIN_CENTERLINE = [
  { e: MOSH.e - 150, n: MOSH.n + 2200 },
  { e: MOSH.e - 700, n: MOSH.n + 900 },
  { e: BRIDGE.e + 260, n: BRIDGE.n + 1500 },
  { e: BRIDGE.e + 40, n: BRIDGE.n + 600 },
  { e: BRIDGE.e, n: BRIDGE.n },
  { e: BRIDGE.e - 120, n: BRIDGE.n - 700 },
  { e: BRIDGE.e - 40, n: BRIDGE.n - 1600 },
  { e: BRIDGE.e + 200, n: BRIDGE.n - 2600 },
];
const IRPIN_HALF_WIDTH_M = 22;

// Железная дорога Киев — Коростень через станцию Буча, насыпь.
const RAILWAY_LINE = [
  { e: BUCHA.e - 2600, n: BUCHA.n - 900 },
  { e: BUCHA.e - 1200, n: BUCHA.n - 380 },
  { e: BUCHA.e, n: BUCHA.n },
  { e: BUCHA.e + 1300, n: BUCHA.n + 330 },
  { e: BUCHA.e + 2700, n: BUCHA.n + 520 },
  { e: BUCHA.e + 4200, n: BUCHA.n + 560 },
];
const LEVEL_CROSSING = { e: BUCHA.e + 1300, n: BUCHA.n + 330 };

const FORD = { e: BRIDGE.e - 110, n: BRIDGE.n - 690 };

function rectAlong(center, dirFrom, dirTo, halfLen, halfW) {
  const L = Math.hypot(dirTo.e - dirFrom.e, dirTo.n - dirFrom.n) || 1;
  const ux = (dirTo.e - dirFrom.e) / L; const uy = (dirTo.n - dirFrom.n) / L;
  return orientedRect({ e: center.e - ux * halfLen, n: center.n - uy * halfLen }, { e: center.e + ux * halfLen, n: center.n + uy * halfLen }, halfW);
}

function buildZones() {
  const zones = [];
  const add = (z) => { zones.push(z); };

  // --- здания
  const rwyDir = { a: RWY33, b: RWY15 };
  add({ id: "antonov_hangar_1", kind: "building", labelRu: "Ангар аэродрома Антонов №1", heightM: 18,
    polygon: rectAlong({ e: ARP.e + 520, n: ARP.n - 120 }, rwyDir.a, rwyDir.b, 60, 35) });
  add({ id: "antonov_hangar_2", kind: "building", labelRu: "Ангар аэродрома Антонов №2", heightM: 18,
    polygon: rectAlong({ e: ARP.e + 640, n: ARP.n - 330 }, rwyDir.a, rwyDir.b, 55, 32) });
  add({ id: "antonov_terminal", kind: "building", labelRu: "Служебно-техническое здание аэродрома", heightM: 9,
    polygon: box(ARP.e + 380, ARP.n + 160, ARP.e + 470, ARP.n + 220) });
  add({ id: "antonov_tower", kind: "building", labelRu: "КДП (вышка) аэродрома", heightM: 24,
    polygon: box(ARP.e + 330, ARP.n + 250, ARP.e + 350, ARP.n + 270) });
  add({ id: "gostomel_block_1", kind: "building", labelRu: "Гостомель, квартал застройки №1", heightM: 12,
    polygon: box(HOST.e - 220, HOST.n - 60, HOST.e - 140, HOST.n + 40) });
  add({ id: "gostomel_block_2", kind: "building", labelRu: "Гостомель, квартал застройки №2", heightM: 9,
    polygon: box(HOST.e - 100, HOST.n + 80, HOST.e + 20, HOST.n + 130) });
  add({ id: "gostomel_block_3", kind: "building", labelRu: "Гостомель, квартал застройки №3", heightM: 6,
    polygon: box(HOST.e + 60, HOST.n - 180, HOST.e + 150, HOST.n - 120) });
  add({ id: "bucha_block_1", kind: "building", labelRu: "Буча, застройка у станции", heightM: 9,
    polygon: box(BUCHA.e - 260, BUCHA.n + 120, BUCHA.e - 120, BUCHA.n + 200) });

  // --- леса и лесополосы
  add({ id: "moshchun_forest", kind: "forest", labelRu: "Лес у Мощуна", heightM: 18, density: 1.0,
    polygon: [{ e: MOSH.e + 150, n: MOSH.n - 300 }, { e: MOSH.e + 1500, n: MOSH.n - 500 }, { e: MOSH.e + 1900, n: MOSH.n + 900 },
      { e: MOSH.e + 900, n: MOSH.n + 1500 }, { e: MOSH.e + 100, n: MOSH.n + 800 }] });
  add({ id: "airport_perimeter_treeline_w", kind: "treeline", labelRu: "Лесополоса западной границы аэродрома", heightM: 14, density: 0.8,
    polygon: orientedRect({ e: RWY15.e - 520, n: RWY15.n - 150 }, { e: RWY33.e - 520, n: RWY33.n - 150 }, 18, 200) });
  add({ id: "gostomel_treeline", kind: "treeline", labelRu: "Лесополоса у Гостомеля", heightM: 12, density: 0.7,
    polygon: orientedRect({ e: HOST.e - 600, n: HOST.n + 500 }, { e: HOST.e + 500, n: HOST.n + 650 }, 14) });
  add({ id: "irpin_floodplain_brush", kind: "brush", labelRu: "Кустарник поймы р. Ирпень", heightM: 2.5,
    polygon: corridor([{ e: BRIDGE.e + 90, n: BRIDGE.n + 560 }, { e: BRIDGE.e + 60, n: BRIDGE.n + 120 }], 45) });

  // --- река, мост, брод
  add({ id: "irpin_river", kind: "river", labelRu: "Русло р. Ирпень",
    centerline: IRPIN_CENTERLINE, polygon: corridor(IRPIN_CENTERLINE, IRPIN_HALF_WIDTH_M) });
  add({ id: "irpin_bridge_hostomel", kind: "bridge", labelRu: "Мост через р. Ирпень у Гостомеля", widthM: 12,
    points: [{ e: BRIDGE.e - 70, n: BRIDGE.n - 4 }, { e: BRIDGE.e + 70, n: BRIDGE.n + 4 }],
    polygon: box(BRIDGE.e - 75, BRIDGE.n - 9, BRIDGE.e + 75, BRIDGE.n + 9) });
  add({ id: "irpin_ford_south", kind: "ford", labelRu: "Брод через р. Ирпень южнее моста", widthM: 10, depthM: 0.6,
    points: [{ e: FORD.e - 60, n: FORD.n }, { e: FORD.e + 60, n: FORD.n }],
    polygon: box(FORD.e - 65, FORD.n - 8, FORD.e + 65, FORD.n + 8) });

  // --- железная дорога и переезд
  add({ id: "railway_kyiv_korosten", kind: "railway", type: "embankment", labelRu: "Железная дорога Киев — Коростень (насыпь)",
    points: RAILWAY_LINE, polygon: corridor(RAILWAY_LINE, 9) });
  add({ id: "railway_level_crossing_bucha", kind: "level_crossing", labelRu: "Железнодорожный переезд восточнее ст. Буча", widthM: 12,
    points: [{ e: LEVEL_CROSSING.e, n: LEVEL_CROSSING.n - 30 }, { e: LEVEL_CROSSING.e, n: LEVEL_CROSSING.n + 30 }],
    polygon: box(LEVEL_CROSSING.e - 9, LEVEL_CROSSING.n - 32, LEVEL_CROSSING.e + 9, LEVEL_CROSSING.n + 32) });

  // --- насыпи / обвалования и воронки
  add({ id: "airport_berm_east", kind: "berm", labelRu: "Земляной вал восточной стоянки аэродрома", heightM: 2.5,
    polygon: box(ARP.e + 760, ARP.n - 420, ARP.e + 775, ARP.n - 40) });
  add({ id: "airport_berm_north", kind: "berm", labelRu: "Обвалование укрытия техники у порога ВПП 15", heightM: 3,
    polygon: box(RWY15.e + 260, RWY15.n + 120, RWY15.e + 330, RWY15.n + 135) });
  add({ id: "shell_crater_1", kind: "crater", labelRu: "Воронка от снаряда №1", radiusM: 6,
    polygon: circlePoly({ e: ARP.e - 150, n: ARP.n - 700 }, 6) });
  add({ id: "shell_crater_2", kind: "crater", labelRu: "Воронка от снаряда №2", radiusM: 5,
    polygon: circlePoly({ e: HOST.e - 400, n: HOST.n + 200 }, 5) });

  return zones;
}

function circlePoly(c, r, n = 12) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i) / n;
    out.push({ e: c.e + r * Math.cos(a), n: c.n + r * Math.sin(a) });
  }
  return out;
}

function serializeZone(z) {
  const out = { id: z.id, kind: z.kind, labelRu: z.labelRu };
  for (const k of ["type", "heightM", "density", "widthM", "depthM", "radiusM"]) if (z[k] !== undefined) out[k] = z[k];
  if (z.polygon) out.polygon = z.polygon.map((p) => aoPoint(p.e, p.n));
  if (z.points) out.points = z.points.map((p) => aoPoint(p.e, p.n));
  if (z.centerline) out.centerline = z.centerline.map((p) => aoPoint(p.e, p.n));
  return out;
}

const RAW_ZONES = buildZones();

/** JSON-сериализуемые дескрипторы препятствий и укрытий AO Гостомеля (UTM 36N + MGRS 1 м). */
export const HOSTOMEL_TERRAIN_ZONES = Object.freeze(RAW_ZONES.map((z) => Object.freeze(serializeZone(z))));

function zonesByKind(kind) { return HOSTOMEL_TERRAIN_ZONES.filter((z) => z.kind === kind); }

// ------------------------------------------------------------------ рельеф: поправки русла и насыпи

const RIVER_CUT_DEPTH_M = 4.0;
const RIVER_CUT_SIGMA_M = 22;
const RAIL_EMBANKMENT_HEIGHT_M = 3.0;
const RAIL_EMBANKMENT_SIGMA_M = 11;
const RUNWAY_HALF_WIDTH_M = 45;
const RUNWAY_BLEND_M = 60;

const RWY_MAX_DIST = RUNWAY_HALF_WIDTH_M + RUNWAY_BLEND_M;
const RWY_MAX_DIST_SQ = RWY_MAX_DIST * RWY_MAX_DIST;
const RWY_HALF_SQ = RUNWAY_HALF_WIDTH_M * RUNWAY_HALF_WIDTH_M;
const RWY_DX = RWY33.e - RWY15.e;
const RWY_DY = RWY33.n - RWY15.n;
const RWY_INV_L2 = 1 / (RWY_DX * RWY_DX + RWY_DY * RWY_DY);
const RWY_MIN_E = Math.min(RWY15.e, RWY33.e) - RWY_MAX_DIST;
const RWY_MAX_E = Math.max(RWY15.e, RWY33.e) + RWY_MAX_DIST;
const RWY_MIN_N = Math.min(RWY15.n, RWY33.n) - RWY_MAX_DIST;
const RWY_MAX_N = Math.max(RWY15.n, RWY33.n) + RWY_MAX_DIST;

function buildPolylineMask(packed, maxDistM, cellM = 100) {
  const minE = Math.floor(packed.minE / cellM) * cellM;
  const minN = Math.floor(packed.minN / cellM) * cellM;
  const w = Math.ceil((packed.maxE - minE) / cellM) + 1;
  const h = Math.ceil((packed.maxN - minN) / cellM) + 1;
  const invCell = 1 / cellM;
  const halfDiag = cellM * 0.7072 + 1; // > cellM * sqrt(2)/2
  const limSq = (maxDistM + halfDiag) * (maxDistM + halfDiag);
  const bits = new Uint8Array(w * h);
  for (let gy = 0; gy < h; gy++) {
    const cy = minN + (gy + 0.5) * cellM;
    const row = gy * w;
    for (let gx = 0; gx < w; gx++) {
      const cx = minE + (gx + 0.5) * cellM;
      if (distToPackedPolylineSq(cx, cy, packed) <= limSq) bits[row + gx] = 1;
    }
  }
  return { minE, minN, w, h, invCell, bits };
}

const IRPIN_MAX_DIST = RIVER_CUT_SIGMA_M * 4;
const IRPIN_MAX_DIST_SQ = IRPIN_MAX_DIST * IRPIN_MAX_DIST;
const IRPIN_INV_SIGMA_SQ = 1 / (RIVER_CUT_SIGMA_M * RIVER_CUT_SIGMA_M);
const IRPIN_PACKED = packPolyline(IRPIN_CENTERLINE, IRPIN_MAX_DIST);
const IRPIN_MASK = buildPolylineMask(IRPIN_PACKED, IRPIN_MAX_DIST, 100);

const RAIL_MAX_DIST = RAIL_EMBANKMENT_SIGMA_M * 4;
const RAIL_MAX_DIST_SQ = RAIL_MAX_DIST * RAIL_MAX_DIST;
const RAIL_INV_SIGMA_SQ = 1 / (RAIL_EMBANKMENT_SIGMA_M * RAIL_EMBANKMENT_SIGMA_M);
const RAIL_PACKED = packPolyline(RAILWAY_LINE, RAIL_MAX_DIST);
const RAIL_MASK = buildPolylineMask(RAIL_PACKED, RAIL_MAX_DIST, 100);

function runwayBlendPacked(e, n, base, packed) {
  if (e < RWY_MIN_E || e > RWY_MAX_E || n < RWY_MIN_N || n > RWY_MAX_N) return base;
  const d = pointSegDistXY(e, n, RWY15, RWY33);
  if (d >= RUNWAY_HALF_WIDTH_M + RUNWAY_BLEND_M) return base;
  const px = e - RWY15.e;
  const py = n - RWY15.n;
  const t = clamp((px * RWY_DX + py * RWY_DY) / (RWY_DX * RWY_DX + RWY_DY * RWY_DY), 0, 1);
  const axis = shepardPacked(packed, RWY15.e + RWY_DX * t, RWY15.n + RWY_DY * t);
  if (d <= RUNWAY_HALF_WIDTH_M) return axis;
  const s = (d - RUNWAY_HALF_WIDTH_M) / RUNWAY_BLEND_M;
  const w = s * s * (3 - 2 * s); // smoothstep
  return axis + (base - axis) * w;
}

function distToPackedPolyline(e, n, pl) {
  const { segCount, ax, ay, dx, dy } = pl;
  let best = Infinity;
  for (let i = 0; i < segCount; i++) {
    const l2 = dx[i] * dx[i] + dy[i] * dy[i];
    let t = l2 > 0 ? ((e - ax[i]) * dx[i] + (n - ay[i]) * dy[i]) / l2 : 0;
    t = clamp(t, 0, 1);
    best = Math.min(best, Math.hypot(e - (ax[i] + t * dx[i]), n - (ay[i] + t * dy[i])));
  }
  return best;
}

const DEFAULT_ELEV_MODELS = new Map();

function makeElevationModel(control, features) {
  const packed = packControlPoints(control);
  const useRiver = !!features.riverCut;
  const useRail = !!features.railEmbankment;
  const irpinMinE = IRPIN_PACKED.minE, irpinMaxE = IRPIN_PACKED.maxE, irpinMinN = IRPIN_PACKED.minN, irpinMaxN = IRPIN_PACKED.maxN;
  const railMinE = RAIL_PACKED.minE, railMaxE = RAIL_PACKED.maxE, railMinN = RAIL_PACKED.minN, railMaxN = RAIL_PACKED.maxN;
  const imMinE = IRPIN_MASK.minE, imMinN = IRPIN_MASK.minN, imW = IRPIN_MASK.w, imInv = IRPIN_MASK.invCell, imBits = IRPIN_MASK.bits;
  const rmMinE = RAIL_MASK.minE, rmMinN = RAIL_MASK.minN, rmW = RAIL_MASK.w, rmInv = RAIL_MASK.invCell, rmBits = RAIL_MASK.bits;
  const { len, ce, cn, cz } = packed;

  const applyFeatures = (e, n, z) => {
    if (e >= RWY_MIN_E && e <= RWY_MAX_E && n >= RWY_MIN_N && n <= RWY_MAX_N) {
      z = runwayBlendPacked(e, n, z, packed);
    }
    if (useRiver && e >= irpinMinE && e <= irpinMaxE && n >= irpinMinN && n <= irpinMaxN) {
      if (imBits[(((n - imMinN) * imInv) | 0) * imW + (((e - imMinE) * imInv) | 0)]) {
        const d = distToPackedPolyline(e, n, IRPIN_PACKED);
        if (d < IRPIN_MAX_DIST) {
          const db = Math.hypot(e - BRIDGE.e, n - BRIDGE.n);
          const keep = db < 45 ? 0 : clamp((db - 45) / 25, 0, 1);
          z -= RIVER_CUT_DEPTH_M * keep * Math.exp(-((d / RIVER_CUT_SIGMA_M) ** 2));
        }
      }
    }
    if (useRail && e >= railMinE && e <= railMaxE && n >= railMinN && n <= railMaxN) {
      if (rmBits[(((n - rmMinN) * rmInv) | 0) * rmW + (((e - rmMinE) * rmInv) | 0)]) {
        const d = distToPackedPolyline(e, n, RAIL_PACKED);
        if (d < RAIL_MAX_DIST) {
          const dc = Math.hypot(e - LEVEL_CROSSING.e, n - LEVEL_CROSSING.n);
          const ds = Math.hypot(e - BUCHA.e, n - BUCHA.n);
          const cut = Math.min(dc < 30 ? 0 : clamp((dc - 30) / 20, 0, 1), ds < 40 ? 0 : clamp((ds - 40) / 30, 0, 1));
          z += RAIL_EMBANKMENT_HEIGHT_M * cut * Math.exp(-((d / RAIL_EMBANKMENT_SIGMA_M) ** 2));
        }
      }
    }
    return z;
  };

  const rwyLenSq = RWY_DX * RWY_DX + RWY_DY * RWY_DY;
  const rwyOuter = RUNWAY_HALF_WIDTH_M + RUNWAY_BLEND_M;
  const halfPow = SHEPARD_POWER / 2;
  const isCubic = halfPow === 1.5;
  const evalShepard = isCubic
    ? (e, n) => {
        let sw = 0;
        let sz = 0;
        for (let i = 0; i < len; i++) {
          const de = e - ce[i];
          const dn = n - cn[i];
          const d2 = de * de + dn * dn;
          if (d2 < 1e-8) return cz[i];
          const w = 1 / (d2 * Math.sqrt(d2));
          sw += w;
          sz += w * cz[i];
        }
        return sz / sw;
      }
    : (e, n) => {
        let sw = 0;
        let sz = 0;
        for (let i = 0; i < len; i++) {
          const de = e - ce[i];
          const dn = n - cn[i];
          const d2 = de * de + dn * dn;
          if (d2 < 1e-8) return cz[i];
          const w = 1 / Math.pow(d2, halfPow);
          sw += w;
          sz += w * cz[i];
        }
        return sz / sw;
      };
  const applyRiverRail = (e, n, z) => {
    if (useRiver && e >= irpinMinE && e <= irpinMaxE && n >= irpinMinN && n <= irpinMaxN) {
      if (imBits[(((n - imMinN) * imInv) | 0) * imW + (((e - imMinE) * imInv) | 0)]) {
        const dr = distToPackedPolyline(e, n, IRPIN_PACKED);
        if (dr < IRPIN_MAX_DIST) {
          const db = Math.hypot(e - BRIDGE.e, n - BRIDGE.n);
          const keep = db < 45 ? 0 : clamp((db - 45) / 25, 0, 1);
          z -= RIVER_CUT_DEPTH_M * keep * Math.exp(-((dr / RIVER_CUT_SIGMA_M) ** 2));
        }
      }
    }
    if (useRail && e >= railMinE && e <= railMaxE && n >= railMinN && n <= railMaxN) {
      if (rmBits[(((n - rmMinN) * rmInv) | 0) * rmW + (((e - rmMinE) * rmInv) | 0)]) {
        const dr = distToPackedPolyline(e, n, RAIL_PACKED);
        if (dr < RAIL_MAX_DIST) {
          const dc = Math.hypot(e - LEVEL_CROSSING.e, n - LEVEL_CROSSING.n);
          const ds = Math.hypot(e - BUCHA.e, n - BUCHA.n);
          const cut = Math.min(dc < 30 ? 0 : clamp((dc - 30) / 20, 0, 1), ds < 40 ? 0 : clamp((ds - 40) / 30, 0, 1));
          z += RAIL_EMBANKMENT_HEIGHT_M * cut * Math.exp(-((dr / RAIL_EMBANKMENT_SIGMA_M) ** 2));
        }
      }
    }
    return z;
  };
  return (e, n) => {
    if (e >= RWY_MIN_E && e <= RWY_MAX_E && n >= RWY_MIN_N && n <= RWY_MAX_N) {
      const d = pointSegDistXY(e, n, RWY15, RWY33);
      if (d <= RUNWAY_HALF_WIDTH_M) {
        const t = clamp(((e - RWY15.e) * RWY_DX + (n - RWY15.n) * RWY_DY) / rwyLenSq, 0, 1);
        return applyRiverRail(e, n, evalShepard(RWY15.e + RWY_DX * t, RWY15.n + RWY_DY * t));
      }
      if (d < rwyOuter) {
        const base = evalShepard(e, n);
        const t = clamp(((e - RWY15.e) * RWY_DX + (n - RWY15.n) * RWY_DY) / rwyLenSq, 0, 1);
        const axis = evalShepard(RWY15.e + RWY_DX * t, RWY15.n + RWY_DY * t);
        const s = (d - RUNWAY_HALF_WIDTH_M) / RUNWAY_BLEND_M;
        return applyRiverRail(e, n, axis + (base - axis) * (s * s * (3 - 2 * s)));
      }
    }
    return applyRiverRail(e, n, evalShepard(e, n));
  };
}

/**
 * Разбор аргументов elevationAt во всех используемых соглашениях:
 *   elevationAt(pos)                  — MGRS / {mgrs} / {lat, lon} / UTM / {utm}
 *   elevationAt(eastingM, northingM)  — два числа (mgrs_pathfinding, fow_istar)
 *   elevationAt(distanceM, point)     — physical_los: второй аргумент — точка {eastingM, northingM, zone}
 */
function gridFromArgs(a, b) {
  if (typeof a === "number" && typeof b === "number") return { e: a, n: b };
  // physical_los.js запрашивает высоту концов линии как elevationAt(0) / elevationAt(D) без точки;
  // без координат возвращаем признак отсутствия точки (см. losTerrain).
  if (typeof a === "number" && (b === undefined || b === null)) return null;
  if (b !== undefined && b !== null && typeof b === "object") return toAoGrid(b);
  if (a !== undefined && a !== null && typeof a === "object" && typeof a.eastingM !== "number" && typeof a.easting !== "number"
      && typeof a.lat !== "number" && typeof a.mgrs !== "string" && !a.utm && !a.pose && a.point) return toAoGrid(a.point);
  return toAoGrid(a);
}

// ------------------------------------------------------------------ укрытия

export const COVER_TYPES = Object.freeze(["open", "brush", "forest", "building", "berm", "trench", "overhead_cover"]);

const COVER_INFO = Object.freeze({
  open: { direct: 0.0, frag: 0.0, concealment: 0.0, rank: 0, labelRu: "открытое место", combat: "open" },
  brush: { direct: 0.15, frag: 0.1, concealment: 0.45, rank: 1, labelRu: "кустарник", combat: "fold" },
  forest: { direct: 0.35, frag: 0.3, concealment: 0.6, rank: 2, labelRu: "лес", combat: "forest" },
  berm: { direct: 0.5, frag: 0.45, concealment: 0.4, rank: 3, labelRu: "насыпь / вал", combat: "fold" },
  building: { direct: 0.7, frag: 0.65, concealment: 0.7, rank: 4, labelRu: "здание", combat: "building" },
  trench: { direct: 0.8, frag: 0.7, concealment: 0.75, rank: 5, labelRu: "окоп", combat: "trench" },
  overhead_cover: { direct: 0.9, frag: 0.88, concealment: 0.85, rank: 6, labelRu: "перекрытая щель", combat: "dugout" },
});

const STANCE_INFO = Object.freeze({
  standing: { bonus: 0, exposure: 1.0 },
  kneeling: { bonus: 0.08, exposure: 0.7 },
  prone: { bonus: 0.18, exposure: 0.45 },
  dug_in: { bonus: 0.3, exposure: 0.35 },
  mounted: { bonus: 0, exposure: 1.0 },
});

const STANCE_ALIASES = {
  standing: "standing", stand: "standing", "стоя": "standing",
  kneeling: "kneeling", kneel: "kneeling", crouch: "kneeling", "с колена": "kneeling",
  prone: "prone", lying: "prone", "лёжа": "prone", "лежа": "prone",
  dug_in: "dug_in", dugin: "dug_in", entrenched: "dug_in", "окопавшись": "dug_in",
  mounted: "mounted",
};

function normalizeStance(s) {
  if (s === undefined || s === null) return "standing";
  return STANCE_ALIASES[String(s).toLowerCase().trim()] ?? "standing";
}

function coverRecord(type, source, label, zoneId = null, extra = {}) {
  const info = COVER_INFO[type] ?? COVER_INFO.open;
  return {
    coverType: type,
    directFireProtection: info.direct,
    fragProtection: info.frag,
    concealment: info.concealment,
    source,
    label: label ?? info.labelRu,
    zoneId,
    combatCover: info.combat,
    ...extra,
  };
}

function better(a, b) {
  if (!a) return b;
  if (!b) return a;
  const ra = COVER_INFO[a.coverType]?.rank ?? 0;
  const rb = COVER_INFO[b.coverType]?.rank ?? 0;
  if (rb > ra) return b;
  if (rb === ra && b.directFireProtection > a.directFireProtection) return b;
  return a;
}

const NATURAL_COVER_CACHE_MAX = 8192;
const naturalCoverCaches = new WeakMap();
const envDemIds = new WeakMap();
let nextDemId = 1;

function getEnvDemId(env) {
  let id = envDemIds.get(env);
  if (!id) { id = nextDemId++; envDemIds.set(env, id); }
  return id;
}

function bumpEnvDemId(env) {
  const id = nextDemId++;
  envDemIds.set(env, id);
  if (env && typeof env.elevationAt === "function") env.elevationAt._demCacheId = id;
  return id;
}

export function clearTerrainDemCaches() {
  for (const m of DEFAULT_ELEV_MODELS.values()) {
    if (m._clearCache) m._clearCache();
  }
  const def = DEFAULT_ENV;
  if (def) {
    if (def._zones) naturalCoverCaches.delete(def._zones);
    if (def._model && def._model._clearCache) def._model._clearCache();
    bumpEnvDemId(def);
  }
}

export function getTerrainDemCacheStats() {
  const def = DEFAULT_ENV;
  const nc = def && def._zones ? naturalCoverCaches.get(def._zones) : null;
  return {
    naturalCoverSize: nc ? nc.map.size : 0,
    naturalCoverMaxSize: NATURAL_COVER_CACHE_MAX,
    defaultElevModels: DEFAULT_ELEV_MODELS.size,
  };
}

function naturalCoverAt(p, zones) {
  let entry = naturalCoverCaches.get(zones);
  if (!entry || entry.len !== zones.length) {
    entry = { len: zones.length, map: new Map() };
    naturalCoverCaches.set(zones, entry);
  }
  const key = p.e + "," + p.n;
  if (entry.map.has(key)) return entry.map.get(key);
  const res = computeNaturalCoverAt(p, zones);
  if (entry.map.size >= NATURAL_COVER_CACHE_MAX) {
    entry.map.delete(entry.map.keys().next().value);
  }
  entry.map.set(key, res);
  return res;
}

function computeNaturalCoverAt(p, zones) {
  let best = null;
  const pe = p.e; const pn = p.n;
  for (let i = 0; i < zones.length; i++) {
    const z = zones[i];
    if (!z.polygon) continue;
    const pad = z.kind === "railway" ? 12 : (z.kind === "berm" ? 3 : 0);
    if (pe < z._minE - pad || pe > z._maxE + pad || pn < z._minN - pad || pn > z._maxN + pad) continue;
    const poly = z._poly;
    if (z.kind === "building" && pointInPoly(p, poly)) best = better(best, coverRecord("building", "terrain", z.labelRu, z.id));
    else if ((z.kind === "forest" || z.kind === "treeline") && pointInPoly(p, poly)) best = better(best, coverRecord("forest", "terrain", z.labelRu, z.id));
    else if (z.kind === "brush" && pointInPoly(p, poly)) best = better(best, coverRecord("brush", "terrain", z.labelRu, z.id));
    else if (z.kind === "berm" && (pointInPoly(p, poly) || distToPolygonEdge(p, poly) <= 3)) best = better(best, coverRecord("berm", "terrain", z.labelRu, z.id));
    else if (z.kind === "crater" && pointInPoly(p, poly)) {
      best = better(best, coverRecord("berm", "terrain", z.labelRu, z.id, { feature: "crater", combatCover: "crater", directFireProtection: 0.45, fragProtection: 0.4 }));
    } else if (z.kind === "railway" && distToPolyline(p, z._line) <= 12) {
      best = better(best, coverRecord("berm", "terrain", z.labelRu, z.id, { feature: "railway_embankment" }));
    }
  }
  return best;
}

function engineeringCoverAt(engineeringState, pos, p) {
  if (!engineeringState) return null;
  // допускается как состояние src/engineering.js, так и массив фортификаций
  const state = Array.isArray(engineeringState) ? { fortifications: engineeringState } : engineeringState;
  if (!Array.isArray(state.fortifications) || !state.fortifications.length) return null;
  let f = null;
  try {
    f = getFortificationCoverAt(state, pos && typeof pos === "object" && pos.mgrs ? pos.mgrs : aoPoint(p.e, p.n).mgrs);
  } catch { f = null; }
  if (!f || !f.found) {
    // запасной поиск по {easting, northing}
    let best = null;
    for (const x of state.fortifications) {
      const fp = x.position ?? x;
      const fe = fp.easting ?? fp.eastingM; const fn = fp.northing ?? fp.northingM;
      if (typeof fe !== "number" || typeof fn !== "number") continue;
      const d = Math.hypot(fe - p.e, fn - p.n);
      if (d <= (x.radiusM || 30) && (!best || d < best.d)) best = { x, d };
    }
    if (!best) return null;
    f = { found: true, stage: best.x.stage, fortificationId: best.x.id };
  }
  if (f.stage === "overhead_cover") return coverRecord("overhead_cover", "engineering", "перекрытая щель", f.fortificationId, { stage: f.stage });
  if (f.stage === "standing_trench") return coverRecord("trench", "engineering", "окоп полного профиля", f.fortificationId, { stage: f.stage });
  if (f.stage === "hasty") return coverRecord("berm", "engineering", "ячейка для стрельбы лёжа", f.fortificationId, { stage: f.stage, feature: "hasty", combatCover: "fold", directFireProtection: 0.35, fragProtection: 0.4 });
  return null;
}

// ------------------------------------------------------------------ окружение

function computeBoundsEN(pts) {
  let minE = Infinity, maxE = -Infinity, minN = Infinity, maxN = -Infinity;
  if (pts) {
    for (let i = 0; i < pts.length; i++) {
      const q = pts[i];
      if (q.e < minE) minE = q.e;
      if (q.e > maxE) maxE = q.e;
      if (q.n < minN) minN = q.n;
      if (q.n > maxN) maxN = q.n;
    }
  }
  return { minE, maxE, minN, maxN };
}

function withInternal(zones) {
  return zones.map((z) => {
    const _poly = z.polygon ? z.polygon.map((q) => ({ e: q.eastingM, n: q.northingM })) : null;
    const _line = z.points ? z.points.map((q) => ({ e: q.eastingM, n: q.northingM }))
      : z.centerline ? z.centerline.map((q) => ({ e: q.eastingM, n: q.northingM })) : null;
    const b = computeBoundsEN(_poly || _line);
    return { ...z, _poly, _line, _minE: b.minE, _maxE: b.maxE, _minN: b.minN, _maxN: b.maxN };
  });
}

/**
 * Непрерывное окружение AO Гостомеля.
 * options: { controlPoints?, riverCut = true, railEmbankment = true, zones?, extraZones?, engineeringState?, smokeClouds? }
 */
let BASE_ZONES_INTERNAL = null;

export function createHostomelTerrainEnv(options = {}) {
  const useDefaultControl = !options.controlPoints || options.controlPoints === HOSTOMEL_DEM_CONTROL_POINTS;
  const riverCut = options.riverCut !== false;
  const railEmbankment = options.railEmbankment !== false;
  const control = (options.controlPoints ?? HOSTOMEL_DEM_CONTROL_POINTS).map((q) => ({ ...q }));
  let model;
  if (useDefaultControl) {
    const key = (riverCut ? 2 : 0) | (railEmbankment ? 1 : 0);
    model = DEFAULT_ELEV_MODELS.get(key);
    if (!model) {
      model = makeElevationModel(HOSTOMEL_DEM_CONTROL_POINTS, { riverCut, railEmbankment });
      DEFAULT_ELEV_MODELS.set(key, model);
    }
  } else {
    model = makeElevationModel(control, { riverCut, railEmbankment });
  }
  const baseZones = options.zones ?? HOSTOMEL_TERRAIN_ZONES;
  const osmParsed = normalizeOsmBuildings(options.osmBuildings, { elevationAt: (e, n) => model(e, n) });
  let zones;
  if (baseZones === HOSTOMEL_TERRAIN_ZONES && !(options.extraZones && options.extraZones.length) && osmParsed.length === 0) {
    if (!BASE_ZONES_INTERNAL) BASE_ZONES_INTERNAL = withInternal(HOSTOMEL_TERRAIN_ZONES);
    zones = BASE_ZONES_INTERNAL.slice();
  } else {
    zones = withInternal([...baseZones, ...(options.extraZones ?? []), ...osmParsed.map(osmBuildingZone)]);
  }

  const elevationAt = (a, b) => {
    if (typeof a === "number" && typeof b === "number") return model(a, b);
    const g = gridFromArgs(a, b);
    if (g === null) return NaN;
    return model(g.e, g.n);
  };

  // terrain для computeLineOfSight между observer и target: вызов без точки
  // (концы линии) интерполируется вдоль этой линии.
  const losTerrain = (observer, target, extra = {}) => {
    const og = toAoGrid(observer); const tg = toAoGrid(target);
    const D = Math.hypot(tg.e - og.e, tg.n - og.n);
    // объёмные здания OSM: корпус здания жёстко перекрывает луч ниже groundElevationM + roofHeightM
    const callBuildings = extra && Array.isArray(extra.osmBuildings)
      ? normalizeOsmBuildings(extra.osmBuildings, { elevationAt: (e, n) => model(e, n) }) : null;
    const osmSegments = osmBuildingLosSegments(callBuildings ?? osmParsed, og, tg);
    const { osmBuildings: _ignoredOsm, obstacles: extraObstacles, ...extraRest } = extra ?? {};
    const mergedObstacles = [...(Array.isArray(extraObstacles) ? extraObstacles : []), ...osmSegments];
    return {
      ...extraRest,
      ...(mergedObstacles.length ? { obstacles: mergedObstacles } : {}),
      elevationAt: Object.assign((x, p) => {
        if (p && typeof p === "object") {
          if (typeof p.eastingM === "number" && typeof p.northingM === "number"
              && (p.zone === undefined || p.zone === ZONE)
              && (p.hemisphere === undefined || p.hemisphere === HEMI)) {
            return model(p.eastingM, p.northingM);
          }
          const g = toAoGrid(p);
          return model(g.e, g.n);
        }
        if (typeof x === "number" && D > 0) {
          const f = clamp(x / D, 0, 1);
          return model(og.e + (tg.e - og.e) * f, og.n + (tg.n - og.n) * f);
        }
        return model(og.e, og.n);
      }, { _reusePointSafe: true, _demCacheId: getEnvDemId(env) }),
    };
  };

  const slopeAt = (a, b, opts = {}) => {
    const g = gridFromArgs(a, b);
    const h = typeof opts === "number" ? opts : (opts.stepM ?? 5);
    const dzDx = (model(g.e + h, g.n) - model(g.e - h, g.n)) / (2 * h);
    const dzDy = (model(g.e, g.n + h) - model(g.e, g.n - h)) / (2 * h);
    const grad = Math.hypot(dzDx, dzDy);
    // экспозиция склона — направление наискорейшего спуска, азимут от севера по часовой
    let aspectDeg = null;
    if (grad > 1e-9) aspectDeg = (Math.atan2(-dzDx, -dzDy) / DEG + 360) % 360;
    return {
      slopeDeg: Math.atan(grad) / DEG,
      gradePercent: grad * 100,
      aspectDeg,
      dzDx,
      dzDy,
      elevationM: model(g.e, g.n),
      stepM: h,
      eastingM: g.e,
      northingM: g.n,
    };
  };

  const fastDemElevFn = Object.assign((x, p) => {
    if (p && typeof p === "object") {
      if (typeof p.eastingM === "number" && typeof p.northingM === "number"
          && (p.zone === undefined || p.zone === ZONE)
          && (p.hemisphere === undefined || p.hemisphere === HEMI)) {
        return model(p.eastingM, p.northingM);
      }
      const g = toAoGrid(p);
      return model(g.e, g.n);
    }
    return NaN;
  }, { _reusePointSafe: true, _evalEN: model });

  const env = {
    contractVersion: TERRAIN_DEM_CONTRACT_VERSION,
    kind: "hostomel_terrain_env",
    ao: "Гостомель",
    _fastLosTerrain: { elevationAt: fastDemElevFn },
    _hasOsmBuildings: () => osmParsed.length > 0,
    zone: ZONE,
    hemisphere: HEMI,
    elevationAt,
    slopeAt,
    controlPoints: control.map((q) => ({ ...q })),
    zones: zones.map(({ _poly, _line, _minE, _maxE, _minN, _maxN, ...z }) => z),
    referencePoints: HOSTOMEL_AO_REFERENCE_POINTS.map((p) => ({ ...p })),
  };

  const pick = (kinds) => env.zones.filter((z) => kinds.includes(z.kind));
  env.buildings = pick(["building"]);
  env.forests = pick(["forest", "treeline"]);
  env.brush = pick(["brush"]);
  env.rivers = pick(["river"]);
  env.bridges = pick(["bridge"]);
  env.fords = pick(["ford"]);
  env.crossings = [...env.bridges.map((b) => ({ ...b, type: "bridge" })), ...env.fords.map((f) => ({ ...f, type: "ford" }))];
  env.railways = pick(["railway"]);
  env.levelCrossings = pick(["level_crossing"]);
  env.berms = pick(["berm"]);
  env.craters = pick(["crater"]);
  env.fences = [];
  // зоны укрытий для preferCover в src/mgrs_pathfinding.js / planManeuverRoute
  env.coverAreas = [...env.forests, ...env.brush].map((z) => ({ id: z.id, polygon: z.polygon, cover: z.kind === "brush" ? "brush" : "forest" }));
  env.coverZones = env.coverAreas;
  env.coverLines = env.berms.map((z) => ({ id: z.id, points: z.polygon, radiusM: 8 }));
  // препятствия LOS: здания непрозрачны, лес ослабляет (Beer-Lambert)
  env.obstacles = [
    ...env.buildings.map((z) => ({ id: z.id, type: "urban", polygon: z.polygon, heightM: z.heightM ?? 8 })),
    ...env.forests.map((z) => ({ id: z.id, type: "forest", polygon: z.polygon, heightM: z.heightM ?? 15, density: z.density ?? 1 })),
  ];
  env.scene = { buildings: env.buildings, forests: env.forests };
  env.osmBuildings = osmParsed.map(({ polygonEN, ...b }) => b);
  env._osmParsed = osmParsed;
  env.engineeringState = options.engineeringState ?? null;
  env.smokeClouds = options.smokeClouds ?? [];
  env.losTerrain = losTerrain;
  env.terrain = { elevationAt };

  env.coverAt = (pos, engineeringState = env.engineeringState) => coverAt(pos, env, engineeringState);
  env.resolveSoldierCover = (soldier, engineeringState = env.engineeringState) => resolveSoldierCover(soldier, env, engineeringState);
  env._zones = zones;
  Object.defineProperty(env, "_model", { value: model, enumerable: false });
  elevationAt._demCacheId = getEnvDemId(env);
  fastDemElevFn._demCacheId = elevationAt._demCacheId;
  elevationAt._reusePointSafe = true;
  return env;
}

let DEFAULT_ENV = null;
function defaultEnv() {
  if (!DEFAULT_ENV) DEFAULT_ENV = createHostomelTerrainEnv();
  return DEFAULT_ENV;
}

/** Высота рельефа AO Гостомеля (модель по умолчанию). Те же соглашения вызова, что и у env.elevationAt. */
export function elevationAt(a, b) { return defaultEnv().elevationAt(a, b); }

/** Уклон рельефа AO Гостомеля (модель по умолчанию). */
export function slopeAt(a, b, opts) { return defaultEnv().slopeAt(a, b, opts); }

/**
 * Укрытие в точке: естественные укрытия местности + инженерные фортификации; выбирается лучшая защита.
 */
export function coverAt(pos, env = null, engineeringState = null) {
  const E = env && env._zones ? env : defaultEnv();
  const p = toAoGrid(pos);
  const eng = engineeringState ?? (env && !env._zones ? env : null) ?? E.engineeringState ?? null;
  let best = naturalCoverAt(p, E._zones);
  best = better(best, engineeringCoverAt(eng, pos, p));
  const out = best ?? coverRecord("open", "terrain", "открытое место");
  const res = { ...out, eastingM: p.e, northingM: p.n, mgrs: undefined, elevationM: E.elevationAt(p.e, p.n) };
  let _mgrs;
  Object.defineProperty(res, "mgrs", {
    enumerable: true,
    configurable: true,
    get() {
      if (_mgrs === undefined) _mgrs = aoPoint(p.e, p.n).mgrs;
      return _mgrs;
    },
    set(v) { _mgrs = v; },
  });
  return res;
}

/**
 * Укрытие бойца с учётом стойки.
 * Возвращает { coverType, stance, directFireProtection, fragProtection, concealment, hitModifier, coverFactor, combatCover }.
 */
export function resolveSoldierCover(soldier, env = null, engineeringState = null) {
  const pos = soldier?.combatPosition ?? soldier?.position ?? soldier?.pos ?? (typeof soldier?.mgrs === "string" ? soldier.mgrs : null);
  let base;
  if (pos) base = coverAt(pos, env, engineeringState);
  else base = { ...coverRecord("open", "none", "открытое место") };
  // собственное укрытие бойца, если оно лучше (например, уже назначенный окоп)
  const own = soldier?.overheadCover ? "overhead_cover" : soldier?.cover;
  const ownMap = { trench: "trench", dugout: "overhead_cover", overhead_cover: "overhead_cover", building: "building", forest: "forest", fold: "berm", crater: "berm" };
  if (typeof own === "string" && ownMap[own]) {
    const rec = coverRecord(ownMap[own], "soldier", undefined, null, own === "crater" ? { combatCover: "crater" } : {});
    const b = better({ ...base }, rec);
    if (b === rec) base = { ...base, ...rec };
  }
  const stance = normalizeStance(soldier?.posture ?? soldier?.stance ?? soldier?.physics?.posture);
  const st = STANCE_INFO[stance] ?? STANCE_INFO.standing;
  const direct = clamp(base.directFireProtection + st.bonus * (1 - base.directFireProtection), 0, 0.97);
  const frag = clamp(base.fragProtection + st.bonus * 1.2 * (1 - base.fragProtection), 0, 0.97);
  const concealment = clamp(base.concealment + st.bonus * 0.8 * (1 - base.concealment), 0, 0.98);
  return {
    soldierId: soldier?.id ?? null,
    coverType: base.coverType,
    stance,
    directFireProtection: r3(direct),
    fragProtection: r3(frag),
    concealment: r3(concealment),
    terrainDirectFireProtection: base.directFireProtection,
    hitModifier: r3(clamp(1 - 0.8 * direct, 0.15, 1)),
    coverFactor: r3(direct),
    combatCover: base.combatCover ?? COVER_INFO[base.coverType]?.combat ?? "open",
    source: base.source,
    label: base.label,
    zoneId: base.zoneId ?? null,
  };
}

// ------------------------------------------------------------------ бой «боец против бойца»

function livingSoldiers(unit) {
  return (unit?.soldiers ?? []).filter((s) => s && isSoldierAlive(s) && s.evacuated !== true);
}

function hasWorldPos(s) {
  const p = s?.combatPosition ?? s?.position;
  if (!p) return false;
  if (typeof p === "string") return true;
  if (typeof p !== "object") return false;
  return typeof p.mgrs === "string" || (typeof p.lat === "number" && typeof p.lon === "number") || !!p.utm
    || typeof p.eastingM === "number" || typeof p.easting === "number";
}

function ensureWorldPositions(unit, bearingDeg, formation) {
  const living = livingSoldiers(unit);
  if (!living.length) return;
  if (living.every(hasWorldPos)) {
    // нормализуем формат: squad_combat учитывает позицию бойца только при наличии lat/lon
    for (const s of living) {
      const p = s.combatPosition ?? s.position;
      const g = toAoGrid(p);
      const wp = worldPoint(ZONE, HEMI, g.e, g.n);
      if (s.position && typeof s.position === "object") s.position = { ...s.position, ...wp };
      else s.position = { ...wp };
      if (s.combatPosition && typeof s.combatPosition === "object" && !(typeof s.combatPosition.lat === "number")) {
        s.combatPosition = { ...s.combatPosition, ...wp };
      }
    }
    return;
  }
  updateSoldiersWorldPositions(unit, bearingDeg, formation);
  for (const s of living) {
    if (!hasWorldPos(s)) {
      const g = toAoGrid(unit.position ?? unit);
      s.position = worldPoint(ZONE, HEMI, g.e, g.n);
    } else {
      const g = toAoGrid(s.combatPosition ?? s.position);
      const wp = worldPoint(ZONE, HEMI, g.e, g.n);
      s.position = s.position && typeof s.position === "object" ? { ...s.position, ...wp } : { ...wp };
    }
  }
}

function segPolyIntervals(a, b, poly) {
  const ts = [];
  const D = Math.hypot(b.e - a.e, b.n - a.n);
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const c = poly[j]; const d = poly[i];
    const rx = b.e - a.e; const ry = b.n - a.n;
    const sx = d.e - c.e; const sy = d.n - c.n;
    const den = rx * sy - ry * sx;
    if (Math.abs(den) < 1e-12) continue;
    const t = ((c.e - a.e) * sy - (c.n - a.n) * sx) / den;
    const u = ((c.e - a.e) * ry - (c.n - a.n) * rx) / den;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) ts.push(t);
  }
  ts.sort((x, y) => x - y);
  const out = [];
  const inside = (t) => pointInPoly({ e: a.e + (b.e - a.e) * t, n: a.n + (b.n - a.n) * t }, poly);
  if (ts.length === 0) {
    if (inside(0.5)) out.push([0, D]);
    return out;
  }
  const bounds = [0, ...ts, 1];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const mid = (bounds[i] + bounds[i + 1]) / 2;
    if (bounds[i + 1] - bounds[i] > 1e-12 && inside(mid)) out.push([bounds[i] * D, bounds[i + 1] * D]);
  }
  return out;
}

const obstacleGeomCache = new WeakMap();
function getObstacleGeom(o) {
  const src = o.polygon;
  let g = obstacleGeomCache.get(o);
  if (g && g.src === src && g.snapshot.length === src.length * 2) {
    let same = true;
    for (let i = 0; i < src.length; i++) {
      const q = src[i];
      if (!Object.is(g.snapshot[2 * i], q.eastingM ?? q.easting) || !Object.is(g.snapshot[2 * i + 1], q.northingM ?? q.northing)) {
        same = false; break;
      }
    }
    if (same) return g;
  }
  const poly = src.map((q) => ({ e: q.eastingM ?? q.easting, n: q.northingM ?? q.northing }));
  const snapshot = new Array(poly.length * 2);
  for (let i = 0; i < poly.length; i++) { snapshot[2 * i] = poly[i].e; snapshot[2 * i + 1] = poly[i].n; }
  const b = computeBoundsEN(poly);
  g = { src, snapshot, poly, minE: b.minE, maxE: b.maxE, minN: b.minN, maxN: b.maxN };
  obstacleGeomCache.set(o, g);
  return g;
}

function losObstaclesAlong(env, a, b, targetId) {
  const obs = env.obstacles;
  if (!obs || !obs.length) return [];
  const segMinE = a.e < b.e ? a.e : b.e;
  const segMaxE = a.e > b.e ? a.e : b.e;
  const segMinN = a.n < b.n ? a.n : b.n;
  const segMaxN = a.n > b.n ? a.n : b.n;
  const out = [];
  for (let i = 0; i < obs.length; i++) {
    const o = obs[i];
    if (!o.polygon) continue;
    const g = getObstacleGeom(o);
    if (segMaxE < g.minE || segMinE > g.maxE || segMaxN < g.minN || segMinN > g.maxN) continue;
    for (const [s0, s1] of segPolyIntervals(a, b, g.poly)) {
      // препятствие, внутри которого стоит сама цель или стрелок у края, не должно закрывать цель целиком:
      // здание защищает находящегося внутри, но стрельба изнутри/по краю учитывается как укрытие, а не как блок LOS
      out.push({ id: o.id, type: o.type, startM: s0, endM: s1, heightM: o.heightM, density: o.density });
    }
  }
  return out;
}

function soldierStance(s, unit) {
  return normalizeStance(s?.posture ?? s?.stance ?? s?.physics?.posture ?? unit?.posture);
}

/**
 * Готовит боевое окружение для пары подразделений по реальным позициям бойцов.
 * Результат можно передавать напрямую как context в resolveSquadEngagement (src/squad_combat.js):
 *   coverBySoldierId, losByPair, terrain, scene.
 */
export function buildCombatEnvironmentForSquads(attacker, defender, terrainEnv = null, engineeringState = null, options = {}) {
  const env = terrainEnv && typeof terrainEnv.elevationAt === "function" ? terrainEnv : defaultEnv();
  const zonesEnv = env._zones ? env : defaultEnv();
  const eng = engineeringState ?? env.engineeringState ?? null;
  const smokeClouds = options.smokeClouds ?? env.smokeClouds ?? [];
  const smokeBlock = options.smokeBlockTransmittance ?? 0.05;

  const brgAD = (() => {
    try {
      const a = toAoGrid(attacker.position ?? attacker); const b = toAoGrid(defender.position ?? defender);
      return (Math.atan2(b.e - a.e, b.n - a.n) / DEG + 360) % 360;
    } catch { return 0; }
  })();
  ensureWorldPositions(attacker, options.attackerBearingDeg ?? brgAD, options.attackerFormation ?? attacker?.formation ?? "offense");
  ensureWorldPositions(defender, options.defenderBearingDeg ?? (brgAD + 180) % 360, options.defenderFormation ?? defender?.formation ?? "defense");

  const A = livingSoldiers(attacker);
  const D = livingSoldiers(defender);

  const coverBySoldierId = {};
  const coverDetailsBySoldierId = {};
  const positionsBySoldierId = {};
  const gridBySoldierId = new Map();
  const elevBySoldierId = new Map();
  const hasSmoke = Array.isArray(smokeClouds) && smokeClouds.length > 0;
  for (const s of [...A, ...D]) {
    const c = resolveSoldierCover(s, zonesEnv, eng);
    coverDetailsBySoldierId[s.id] = c;
    coverBySoldierId[s.id] = c.combatCover;
    const g = toAoGrid(s.combatPosition ?? s.position);
    gridBySoldierId.set(s.id, g);
    const rawElev = env.elevationAt(g.e, g.n);
    elevBySoldierId.set(s.id, rawElev);
    positionsBySoldierId[s.id] = { ...aoPoint(g.e, g.n), elevationM: r2(rawElev) };
  }

  const pairs = [];
  const losByPair = {};
  const pairsByShooterId = {};
  const distanceByPair = {};
  const obsCache = new Map();

  const evalPair = (sh, tg, shUnit, tgUnit, direction) => {
    const a = gridBySoldierId.get(sh.id) ?? toAoGrid(sh.combatPosition ?? sh.position);
    const b = gridBySoldierId.get(tg.id) ?? toAoGrid(tg.combatPosition ?? tg.position);
    const dist = Math.hypot(b.e - a.e, b.n - a.n);
    const pa = P(a.e, a.n);
    const pb = P(b.e, b.n);
    let los;
    if (dist <= 0.5) {
      los = { hasLOS: true, visibleFraction: 1, transmittance: 1, blockingPoint: null };
    } else {
      const obsKey = a.e + "," + a.n + "|" + b.e + "," + b.n;
      let obstacles = obsCache.get(obsKey);
      if (obstacles === undefined) {
        obstacles = losObstaclesAlong(zonesEnv, a, b, tg.id);
        obsCache.set(obsKey, obstacles);
      }
      const useFastTerrain = env._fastLosTerrain && typeof env._hasOsmBuildings === "function" && !env._hasOsmBuildings();
      los = computeLineOfSight({
        observer: pa,
        target: pb,
        observerStance: soldierStance(sh, shUnit),
        targetStance: soldierStance(tg, tgUnit),
        observerGroundM: useFastTerrain ? (elevBySoldierId.get(sh.id) ?? env.elevationAt(a.e, a.n)) : undefined,
        targetGroundM: useFastTerrain ? (elevBySoldierId.get(tg.id) ?? env.elevationAt(b.e, b.n)) : undefined,
        terrain: useFastTerrain ? env._fastLosTerrain : (typeof env.losTerrain === "function" ? env.losTerrain(pa, pb) : { elevationAt: (x, p) => env.elevationAt(x, p) }),
        obstacles: obstacles.length ? obstacles : undefined,
        earthCurvature: options.earthCurvature ?? true,
        sampleStepM: options.sampleStepM ?? 2,
      });
    }
    const smoke = hasSmoke ? smokeTransmittanceAlong(pa, pb, smokeClouds, options.optic ?? "naked_eye") : { transmittance: 1 };
    const smokeT = smoke.transmittance;
    const forestT = typeof los.transmittance === "number" ? los.transmittance : 1;
    const transmittance = forestT * smokeT;
    const smokeBlocked = smokeT < smokeBlock;
    const hasLOS = Boolean(los.hasLOS) && !smokeBlocked;
    const visibleFraction = hasLOS ? (los.visibleFraction ?? 1) * smokeT : 0;
    const rec = {
      shooterId: sh.id,
      targetId: tg.id,
      direction,
      distanceM: r2(dist),
      hasLOS,
      geometricLOS: los.geometricLOS ?? Boolean(los.hasLOS),
      visibleFraction: r3(visibleFraction),
      transmittance: r3(transmittance),
      forestTransmittance: r3(forestT),
      smokeTransmittance: r3(smokeT),
      smokeBlocked,
      blockingPoint: los.blockingPoint ?? null,
      targetCover: coverDetailsBySoldierId[tg.id]?.coverType ?? "open",
    };
    pairs.push(rec);
    const key = sh.id + "|" + tg.id;
    losByPair[key] = { hasLOS, visibleFraction: rec.visibleFraction, distanceM: rec.distanceM };
    distanceByPair[key] = rec.distanceM;
    (pairsByShooterId[sh.id] ??= {})[tg.id] = rec;
    return rec;
  };

  for (const sh of A) for (const tg of D) evalPair(sh, tg, attacker, defender, "attacker_to_defender");
  if (options.includeReturnFire !== false) for (const sh of D) for (const tg of A) evalPair(sh, tg, defender, attacker, "defender_to_attacker");

  const forward = pairs.filter((p) => p.direction === "attacker_to_defender");
  const ds = forward.map((p) => p.distanceM);
  const clear = forward.filter((p) => p.hasLOS).length;
  const mean = ds.length ? ds.reduce((s, v) => s + v, 0) / ds.length : null;

  return {
    contractVersion: TERRAIN_DEM_CONTRACT_VERSION,
    attackerId: attacker?.id ?? null,
    defenderId: defender?.id ?? null,
    // поля контекста src/squad_combat.js
    coverBySoldierId,
    losByPair,
    terrain: { elevationAt: (x, p) => env.elevationAt(x, p) },
    scene: zonesEnv.scene ?? { buildings: [], forests: [] },
    earthCurvature: options.earthCurvature ?? true,
    rangeM: mean ?? undefined,
    // подробности
    coverDetailsBySoldierId,
    positionsBySoldierId,
    pairs,
    pairMatrix: pairsByShooterId,
    pairsByShooterId,
    distanceByPair,
    smokeClouds,
    attacker,
    defender,
    summary: {
      pairs: forward.length,
      meanDistanceM: mean === null ? null : r2(mean),
      minDistanceM: ds.length ? Math.min(...ds) : null,
      maxDistanceM: ds.length ? Math.max(...ds) : null,
      losClearRatio: forward.length ? r3(clear / forward.length) : null,
      losClearPairs: clear,
      livingAttackers: A.length,
      livingDefenders: D.length,
    },
  };
}


// ------------------------------------------------------------------ Блок 7: высота препятствий, линия горизонта, уклон и маршрутизация по стоимости
// Обратно-совместимое расширение: существующие экспорты и их поведение не меняются.

const OBSTACLE_DEFAULT_HEIGHT_M = Object.freeze({
  building: 8, urban: 8, forest: 15, treeline: 12, brush: 2.5, berm: 2.5,
});

function zonePolyEN(z) {
  if (z._poly) return z._poly;
  if (!z.polygon) return null;
  return z.polygon.map((q) => ({ e: q.eastingM ?? q.easting ?? q.e ?? q.x, n: q.northingM ?? q.northing ?? q.n ?? q.y }));
}

/**
 * Высота препятствия (лес, лесополоса, здание, кустарник, вал) над рельефом в точке, м.
 * envOrZones: окружение createHostomelTerrainEnv, массив зон/препятствий или null (AO Гостомеля по умолчанию).
 */
export function obstacleHeightAt(a, b = undefined, envOrZones = null) {
  let env = envOrZones;
  let g;
  if (typeof a === "number" && typeof b === "number") g = { e: a, n: b };
  else { g = toAoGrid(a); if (b && !envOrZones && (Array.isArray(b) || typeof b === "object")) env = b; }
  let zones;
  if (Array.isArray(env)) zones = env;
  else if (env && Array.isArray(env._zones)) zones = env._zones;
  else if (env && Array.isArray(env.zones)) zones = env.zones;
  else if (env && Array.isArray(env.obstacles)) zones = env.obstacles;
  else zones = defaultEnv()._zones;
  let best = 0;
  let bestZone = null;
  for (const z of zones) {
    const kind = z.kind ?? z.type;
    if (!(kind in OBSTACLE_DEFAULT_HEIGHT_M) && typeof z.heightM !== "number" && typeof z.obstacleHeightM !== "number") continue;
    const poly = zonePolyEN(z);
    if (!poly || poly.length < 3) continue;
    if (!pointInPoly(g, poly)) continue;
    const h = z.obstacleHeightM ?? z.heightM ?? OBSTACLE_DEFAULT_HEIGHT_M[kind] ?? 0;
    if (h > best) { best = h; bestZone = z; }
  }
  obstacleHeightAt.lastZoneId = bestZone?.id ?? null;
  return best;
}

/**
 * Линия горизонта в точке: высота рельефа + высота препятствия, м.
 */
export function skylineElevationAt(a, b = undefined, envOrZones = null) {
  const env = Array.isArray(envOrZones) ? null : envOrZones;
  const elev = env && typeof env.elevationAt === "function" ? env.elevationAt(a, b) : elevationAt(a, b);
  return elev + obstacleHeightAt(a, b, envOrZones);
}

/** Предельные преодолеваемые уклоны и характерные уклоны начала заметного снижения скорости, градусы. */
export const SLOPE_MOBILITY_LIMITS = Object.freeze({
  tracked: Object.freeze({ maxSlopeDeg: 32, halfPenaltyDeg: 14, labelRu: "гусеничная техника" }),
  wheeled: Object.freeze({ maxSlopeDeg: 22, halfPenaltyDeg: 8, labelRu: "колёсная техника" }),
  foot: Object.freeze({ maxSlopeDeg: 45, halfPenaltyDeg: 20, labelRu: "пехота пешком" }),
});

const MOBILITY_ALIASES = Object.freeze({
  tracked: "tracked", track: "tracked", tracks: "tracked", caterpillar: "tracked",
  wheeled: "wheeled", wheel: "wheeled", wheels: "wheeled",
  foot: "foot", infantry: "foot", dismounted: "foot", pedestrian: "foot",
});

export function normalizeMobilityType(t) {
  const k = String(t ?? "tracked").toLowerCase().trim();
  return MOBILITY_ALIASES[k] ?? "tracked";
}

// Множители скорости по поверхности (согласованы с LAND_COVER_MATRIX в src/environment_weather.js).
const SURFACE_SPEED_MULT = Object.freeze({
  open_field: { tracked: 0.85, wheeled: 0.75, foot: 0.95 },
  forest: { tracked: 0.35, wheeled: 0.18, foot: 0.62 },
  urban_light: { tracked: 0.55, wheeled: 0.6, foot: 0.7 },
  urban_dense: { tracked: 0.4, wheeled: 0.45, foot: 0.62 },
  marsh_wetland: { tracked: 0.28, wheeled: 0.08, foot: 0.4 },
  road_paved: { tracked: 1.0, wheeled: 1.15, foot: 1.05 },
  dirt_road: { tracked: 0.9, wheeled: 0.85, foot: 1.0 },
  water: { tracked: 0, wheeled: 0, foot: 0.15 },
  ravine: { tracked: 0.45, wheeled: 0.25, foot: 0.55 },
  industrial: { tracked: 0.5, wheeled: 0.55, foot: 0.68 },
  trench_field: { tracked: 0.5, wheeled: 0.32, foot: 0.72 },
});
const SURFACE_ALIASES = Object.freeze({
  asphalt: "road_paved", paved: "road_paved", road: "road_paved", highway: "road_paved", paved_road: "road_paved",
  dirt: "dirt_road", track_road: "dirt_road", unpaved: "dirt_road", gravel: "dirt_road",
  field: "open_field", open: "open_field", meadow: "open_field", grass: "open_field",
  woods: "forest", wood: "forest", treeline: "forest",
  building: "urban_light", buildings: "urban_light", urban: "urban_light", village: "urban_light",
  city: "urban_dense", dense_urban: "urban_dense",
  marsh: "marsh_wetland", swamp: "marsh_wetland", wetland: "marsh_wetland", bog: "marsh_wetland",
  river: "water", lake: "water",
  gully: "ravine",
  factory: "industrial",
  trench: "trench_field", trenches: "trench_field",
});

export function normalizeSurfaceType(s) {
  const k = String(s ?? "open_field").toLowerCase().trim().replace(/[\s-]+/g, "_");
  if (k in SURFACE_SPEED_MULT) return k;
  return SURFACE_ALIASES[k] ?? "open_field";
}

export const MOBILITY_BASE_SPEED_MPS = Object.freeze({ tracked: 8, wheeled: 12, foot: 1.4 });

/**
 * Проходимость и множитель скорости по уклону, типу ходовой и поверхности.
 */
export function computeSlopeMobility(slopeDeg, mobilityType = "tracked", surfaceType = "open_field") {
  const mt = normalizeMobilityType(mobilityType);
  const st = normalizeSurfaceType(surfaceType);
  const lim = SLOPE_MOBILITY_LIMITS[mt];
  const slope = Math.abs(Number(slopeDeg) || 0);
  const surfaceMult = SURFACE_SPEED_MULT[st][mt];
  const logEntries = [];
  let slopeMult;
  let passable = true;
  if (slope >= lim.maxSlopeDeg) {
    slopeMult = 0;
    passable = false;
    logEntries.push(`${lim.labelRu}: уклон ${r2(slope)}° не меньше предельного ${lim.maxSlopeDeg}° — участок непроходим`);
  } else {
    // плавное снижение: на характерном уклоне halfPenaltyDeg скорость около половины
    const x = slope / lim.halfPenaltyDeg;
    slopeMult = 1 / (1 + x * x);
    // у самого предела дополнительное падение до нуля
    const edge = slope / lim.maxSlopeDeg;
    slopeMult *= Math.max(0, 1 - Math.pow(edge, 6));
  }
  if (surfaceMult <= 0) {
    passable = false;
    logEntries.push(`${lim.labelRu}: поверхность «${st}» непроходима без переправы или плавсредств`);
  }
  const speedMult = passable ? slopeMult * surfaceMult : 0;
  if (passable && slope > 0) {
    logEntries.push(`${lim.labelRu}: уклон ${r2(slope)}°, множитель уклона ${r3(slopeMult)}, поверхность «${st}» ×${surfaceMult}`);
  }
  return {
    mobilityType: mt,
    surfaceType: st,
    slopeDeg: r3(slope),
    maxSlopeDeg: lim.maxSlopeDeg,
    passable,
    slopeMult: r3(slopeMult),
    surfaceMult,
    speedMult: r3(speedMult),
    effectiveSpeedMps: r3(speedMult * MOBILITY_BASE_SPEED_MPS[mt]),
    labelRu: lim.labelRu,
    logEntries,
  };
}

function routeXY(p) {
  if (Array.isArray(p)) return { x: p[0], y: p[1] };
  if (p && typeof p.x === "number" && typeof p.y === "number") return { x: p.x, y: p.y };
  const g = toAoGrid(p);
  return { x: g.e, y: g.n };
}

class MinHeap {
  constructor() { this.a = []; }
  push(item) {
    const a = this.a; a.push(item);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].f < a[i].f || (a[p].f === a[i].f && a[p].i <= a[i].i)) break;
      [a[p], a[i]] = [a[i], a[p]]; i = p;
    }
  }
  pop() {
    const a = this.a; const top = a[0]; const last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1; const rr = l + 1; let m = i;
        const less = (u, v) => a[u].f < a[v].f || (a[u].f === a[v].f && a[u].i < a[v].i);
        if (l < a.length && less(l, m)) m = l;
        if (rr < a.length && less(rr, m)) m = rr;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]]; i = m;
      }
    }
    return top;
  }
  get size() { return this.a.length; }
}

/**
 * Маршрут минимального времени по стоимости ребра distance / effectiveSpeed(slope, surface, mobilityType).
 * options: {
 *   mobilityType, cellSizeM = 25, marginM = 300, bounds: { minX, minY, maxX, maxY },
 *   elevationAt(x, y) | slopeAt(x, y) -> градусы | { slopeDeg },
 *   surfaceAt(x, y) -> тип поверхности, terrainEnv, baseSpeedMps,
 *   speedAt(x, y, slopeDeg, surface) — необязательная полная замена модели скорости
 * }
 * Возвращает { found, path: [{x, y}], costSec, lengthM, straightCostSec, straightLengthM, detoured, logEntries }.
 */
export function findCostOptimalRoute(start, goal, options = {}) {
  const mt = normalizeMobilityType(options.mobilityType);
  const s = routeXY(start);
  const g = routeXY(goal);
  const cell = Math.max(2, options.cellSizeM ?? 25);
  const margin = options.marginM ?? Math.max(200, 0.5 * Math.hypot(g.x - s.x, g.y - s.y));
  const bnd = options.bounds ?? {
    minX: Math.min(s.x, g.x) - margin, maxX: Math.max(s.x, g.x) + margin,
    minY: Math.min(s.y, g.y) - margin, maxY: Math.max(s.y, g.y) + margin,
  };
  const terr = options.terrainEnv ?? null;
  const elevFn = typeof options.elevationAt === "function" ? options.elevationAt
    : terr && typeof terr.elevationAt === "function" ? (x, y) => terr.elevationAt(x, y) : null;
  const slopeFn = typeof options.slopeAt === "function" ? options.slopeAt
    : terr && typeof terr.slopeAt === "function" ? (x, y) => terr.slopeAt(x, y) : null;
  const surfaceFn = typeof options.surfaceAt === "function" ? options.surfaceAt : () => options.surfaceType ?? "open_field";
  const baseSpeed = options.baseSpeedMps ?? MOBILITY_BASE_SPEED_MPS[mt];

  const cols = Math.floor((bnd.maxX - bnd.minX) / cell) + 1;
  const rows = Math.floor((bnd.maxY - bnd.minY) / cell) + 1;
  const nodeX = (c) => bnd.minX + c * cell;
  const nodeY = (r) => bnd.minY + r * cell;

  const surfCache = new Map();
  const surfaceOf = (x, y) => {
    const key = x.toFixed(2) + "," + y.toFixed(2);
    if (!surfCache.has(key)) surfCache.set(key, normalizeSurfaceType(surfaceFn(x, y)));
    return surfCache.get(key);
  };
  const elevCache = new Map();
  const elevOf = (x, y) => {
    const key = x.toFixed(2) + "," + y.toFixed(2);
    if (!elevCache.has(key)) elevCache.set(key, elevFn ? elevFn(x, y) : 0);
    return elevCache.get(key);
  };

  // скорость в точке
  const speedAtPoint = (x, y, slopeDeg) => {
    const surf = surfaceOf(x, y);
    if (typeof options.speedAt === "function") {
      const v = options.speedAt(x, y, slopeDeg, surf);
      return Number.isFinite(v) && v > 0 ? v : 0;
    }
    const m = computeSlopeMobility(slopeDeg, mt, surf);
    return m.passable ? m.speedMult * baseSpeed : 0;
  };

  const edgeCost = (ax, ay, bx, by) => {
    const d = Math.hypot(bx - ax, by - ay);
    if (d <= 0) return { cost: 0, d: 0 };
    let slope;
    if (elevFn) {
      // наибольший продольный уклон по промежуточным отсчётам ребра: подъём с последующим спуском
      // не должен выглядеть ровным участком по разнице высот только на концах
      const nSub = Math.max(1, Math.ceil(d / Math.max(2, cell / 4)));
      let prevZ = elevOf(ax, ay);
      slope = 0;
      for (let k = 1; k <= nSub; k++) {
        const f = k / nSub;
        const z = k === nSub ? elevOf(bx, by) : elevOf(ax + (bx - ax) * f, ay + (by - ay) * f);
        const g = Math.atan(Math.abs(z - prevZ) / (d / nSub)) / DEG;
        if (g > slope) slope = g;
        prevZ = z;
      }
    }
    else if (slopeFn) {
      const mx = (ax + bx) / 2; const my = (ay + by) / 2;
      const sv = slopeFn(mx, my);
      slope = typeof sv === "number" ? sv : (sv?.slopeDeg ?? 0);
    } else slope = 0;
    // скорость ребра — худшая из концов и середины (чтобы не «проскакивать» узкую преграду)
    const v1 = speedAtPoint(ax, ay, slope);
    const v2 = speedAtPoint(bx, by, slope);
    const vm = speedAtPoint((ax + bx) / 2, (ay + by) / 2, slope);
    const v = Math.min(v1, v2, vm);
    if (!(v > 0)) return { cost: Infinity, d };
    return { cost: d / v, d };
  };

  // узлы: регулярная решётка + точные старт и цель
  const N = cols * rows;
  const xs = new Float64Array(N + 2);
  const ys = new Float64Array(N + 2);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) { const i = r * cols + c; xs[i] = nodeX(c); ys[i] = nodeY(r); }
  const iS = N; const iG = N + 1;
  xs[iS] = s.x; ys[iS] = s.y; xs[iG] = g.x; ys[iG] = g.y;

  const neighbors = (i) => {
    const out = [];
    if (i < N) {
      const r = Math.floor(i / cols); const c = i % cols;
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
        if (!dr && !dc) continue;
        const rr = r + dr; const cc = c + dc;
        if (rr < 0 || cc < 0 || rr >= rows || cc >= cols) continue;
        out.push(rr * cols + cc);
      }
    }
    return out;
  };
  const nearestLattice = (p) => {
    const c0 = Math.round((p.x - bnd.minX) / cell); const r0 = Math.round((p.y - bnd.minY) / cell);
    const out = [];
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
      const rr = r0 + dr; const cc = c0 + dc;
      if (rr < 0 || cc < 0 || rr >= rows || cc >= cols) continue;
      out.push(rr * cols + cc);
    }
    return out;
  };
  const startLinks = nearestLattice(s);
  const goalLinks = new Set(nearestLattice(g));

  const bestSpeed = baseSpeed * 1.2;
  const hCost = (i) => Math.hypot(xs[iG] - xs[i], ys[iG] - ys[i]) / bestSpeed;
  const dist = new Float64Array(N + 2).fill(Infinity);
  const prev = new Int32Array(N + 2).fill(-1);
  const closed = new Uint8Array(N + 2);
  const heap = new MinHeap();
  dist[iS] = 0;
  heap.push({ i: iS, f: hCost(iS) });
  let found = false;
  while (heap.size) {
    const { i } = heap.pop();
    if (closed[i]) continue;
    closed[i] = 1;
    if (i === iG) { found = true; break; }
    const cand = neighbors(i);
    if (i === iS) cand.push(...startLinks, iG);
    if (goalLinks.has(i)) cand.push(iG);
    for (const j of cand) {
      if (closed[j] || j === i) continue;
      const e = edgeCost(xs[i], ys[i], xs[j], ys[j]);
      if (!Number.isFinite(e.cost)) continue;
      const nd = dist[i] + e.cost;
      if (nd < dist[j] - 1e-9) {
        dist[j] = nd; prev[j] = i;
        heap.push({ i: j, f: nd + hCost(j) });
      }
    }
  }

  const straight = (() => {
    const D = Math.hypot(g.x - s.x, g.y - s.y);
    const steps = Math.max(1, Math.ceil(D / (cell / 2)));
    let cost = 0; let blocked = false;
    for (let k = 0; k < steps; k++) {
      const t0 = k / steps; const t1 = (k + 1) / steps;
      const e = edgeCost(s.x + (g.x - s.x) * t0, s.y + (g.y - s.y) * t0, s.x + (g.x - s.x) * t1, s.y + (g.y - s.y) * t1);
      if (!Number.isFinite(e.cost)) blocked = true;
      cost += e.cost;
    }
    return { lengthM: D, costSec: blocked ? Infinity : cost, blocked };
  })();

  const logEntries = [];
  if (!found) {
    logEntries.push(`Маршрут не найден: цель недостижима для типа «${SLOPE_MOBILITY_LIMITS[mt].labelRu}»`);
    return {
      found: false, mobilityType: mt, path: [], costSec: null, lengthM: null,
      straightCostSec: Number.isFinite(straight.costSec) ? r2(straight.costSec) : null,
      straightLengthM: r2(straight.lengthM), straightBlocked: straight.blocked, detoured: false, logEntries,
    };
  }
  const idx = [];
  for (let i = iG; i !== -1; i = prev[i]) idx.push(i);
  idx.reverse();
  const path = idx.map((i) => ({ x: r2(xs[i]), y: r2(ys[i]) }));
  let lengthM = 0;
  for (let k = 0; k + 1 < path.length; k++) lengthM += Math.hypot(path[k + 1].x - path[k].x, path[k + 1].y - path[k].y);
  const costSec = dist[iG];
  const detoured = lengthM > straight.lengthM * 1.02 + cell * 0.5;
  logEntries.push(`Маршрут по стоимости (${SLOPE_MOBILITY_LIMITS[mt].labelRu}): ${r2(lengthM)} м, ${r2(costSec)} с`
    + (Number.isFinite(straight.costSec) ? `; прямая ${r2(straight.lengthM)} м, ${r2(straight.costSec)} с` : `; прямая непроходима`)
    + (detoured ? "; выбран объезд крутого склона или труднопроходимой местности" : "; путь близок к прямой"));
  return {
    found: true,
    mobilityType: mt,
    path,
    costSec: r2(costSec),
    lengthM: r2(lengthM),
    straightCostSec: Number.isFinite(straight.costSec) ? r2(straight.costSec) : null,
    straightLengthM: r2(straight.lengthM),
    straightBlocked: straight.blocked,
    detoured,
    cellSizeM: cell,
    logEntries,
  };
}

// ------------------------------------------------------------------ объёмные здания OSM

function normalizeOsmBuildings(list, opts = {}) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item) continue;
    try {
      const b = item.parsed === true && Array.isArray(item.polygonEN) ? item : parseOsmBuilding(item, opts);
      if (Array.isArray(b.polygonEN) && b.polygonEN.length >= 3) out.push(b);
    } catch { /* объект без контура пропускается */ }
  }
  return out;
}

function osmBuildingZone(b, i) {
  return {
    id: "osm_building_" + (b.id ?? i),
    kind: "building",
    labelRu: b.name ? b.name : "Здание OSM",
    heightM: b.roofHeightM,
    osmBuilding: true,
    osmId: b.id ?? null,
    levels: b.levels,
    roofHeightM: b.roofHeightM,
    groundElevationM: b.groundElevationM,
    skylineElevationM: b.skylineElevationM,
    polygon: b.polygonEN.map((p) => aoPoint(p.e, p.n)),
  };
}

/** Отрезки луча observer->target внутри контуров зданий OSM как непрозрачные препятствия LOS. */
function osmBuildingLosSegments(buildings, og, tg) {
  const out = [];
  if (!buildings || !buildings.length) return out;
  for (let i = 0; i < buildings.length; i++) {
    const b = buildings[i];
    for (const [s0, s1] of segPolyIntervals(og, tg, b.polygonEN)) {
      out.push({
        id: "osm_building_" + (b.id ?? i), type: "urban", startM: s0, endM: s1,
        heightM: b.roofHeightM, osmBuilding: true, skylineElevationM: b.skylineElevationM,
      });
    }
  }
  return out;
}

/**
 * Добавить объёмные здания OSM в окружение: они входят в линию горизонта (рельеф + высота крыши),
 * жёстко перекрывают LOS корпусом и дают городское укрытие в coverAt.
 * Возвращает то же окружение.
 */
export function addOsmBuildingsToEnv(env, buildings, opts = {}) {
  const E = env && env._zones ? env : defaultEnv();
  const parsed = normalizeOsmBuildings(buildings, { ...opts, elevationAt: (e, n) => E.elevationAt(e, n) });
  const zones = withInternal(parsed.map(osmBuildingZone));
  E._zones.push(...zones);
  const pub = zones.map(({ _poly, _line, _minE, _maxE, _minN, _maxN, ...z }) => z);
  E.zones.push(...pub);
  E.buildings.push(...pub);
  E.obstacles.push(...pub.map((z) => ({ id: z.id, type: "urban", polygon: z.polygon, heightM: z.heightM, osmBuilding: true })));
  E.osmBuildings = [...(E.osmBuildings ?? []), ...parsed.map(({ polygonEN, ...b }) => b)];
  if (Array.isArray(E._osmParsed)) E._osmParsed.push(...parsed);
  E.scene = { ...(E.scene ?? {}), buildings: E.buildings };
  naturalCoverCaches.delete(E._zones);
  bumpEnvDemId(E);
  return E;
}

export { parseOsmBuilding };
export { getBuildingOpElevation, getBuildingCoverProfile, parseOsmLengthM, OSM_BUILDING_DEFAULTS } from "./terrain_providers.js";

export { HOSTOMEL_AO_REFERENCE_POINTS, distanceMeters };
