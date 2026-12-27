// MGRS Tactical HUD — контроллер игровой 2D-страницы mgrs_hud.html.
// Использует реальные модули лаборатории: MGRS, непрерывный маршрутизатор без гексов,
// LOS/кинематику, модель бойца с IFAK/CLS, знаки APP-6D / Наказ №40 и карту грунтов ТВД.
// Детерминировано: вся случайность только через createRng из src/rng.js.

import { createRng } from "./rng.js";
import { latLonToMgrs, latLonToUtm, utmToLatLon, offsetMeters, describePosition } from "./mgrs.js";
import {
  getSoilAtLatLon, latLonToTileFraction, tileToLatLon, getTopoTileUrl, TOPO_PROVIDERS,
} from "./theater_soil_map.js";
import { findPath } from "./mgrs_pathfinding.js";
import { computeLineOfSight, targetAngularSize, HOSTOMEL_AO_REFERENCE_POINTS } from "./physical_los.js";
import { generatePlatoon, inflictWound, applyTcccTreatment, setPrimaryWeapon } from "./soldier_model.js";
import { renderSoldierSvg, renderVehicleSvg } from "./nato_symbol_renderer.js";

const SEED = 20260224;
const SEASON_RU = { dry: "Сухо", wet_rasputitsa: "Распутица", frozen: "Мороз" };
const WOUND_RU = { none: "Без ранений", light: "Лёгкое", moderate: "Среднее", severe: "Тяжёлое" };
const SEVERITY_CYCLE = ["light", "moderate", "severe"];
const WEAPON_CYCLE = ["ak74", "ak74m", "aks74u", "rpk74", "pkm", "svd", "rpg7"];
const PROFILE_LABEL = {
  bmp2: "БМП-2", btr80: "БТР-80", t72b: "Т-72Б", ural_4320: "Урал-4320", soldier: "Пехота",
};
const OBSTACLE_RU = {
  building: "здание", fence: "забор", railway: "ж/д", embankment: "насыпь", bridge: "мост",
  ford: "брод", level_crossing: "ж/д переезд", river: "река",
};
const ACTION_RU = {
  avoid: "обойдено", bypass: "обойдено", vault: "преодолён", breach: "пролом", cross: "пройдено",
  via_level_crossing: "через переезд",
};
const BLOCK_RU = {
  ridge: "складка местности", urban: "застройка", forest: "лес (ослабление)", terrain: "рельеф",
};

// ------------------------------------------------------------------ геометрия AO

const ARP = HOSTOMEL_AO_REFERENCE_POINTS.find((p) => p.id === "antonov_airport_ref");
const T15 = HOSTOMEL_AO_REFERENCE_POINTS.find((p) => p.id === "antonov_rwy15_threshold");
const T33 = HOSTOMEL_AO_REFERENCE_POINTS.find((p) => p.id === "antonov_rwy33_threshold");

/** Точка со смещением в метрах (восток, север) от контрольной точки аэродрома. */
function rel(dx, dy, base = ARP) {
  const d = offsetMeters({ lat: base.lat, lon: base.lon }, dx, dy);
  return { lat: d.lat, lon: d.lon, mgrs: d.mgrs, eastingM: d.utm.eastingM, northingM: d.utm.northingM };
}
function rect(id, dx, dy, w, h, extra = {}) {
  return {
    id,
    polygon: [rel(dx - w / 2, dy - h / 2), rel(dx + w / 2, dy - h / 2), rel(dx + w / 2, dy + h / 2), rel(dx - w / 2, dy + h / 2)],
    ...extra,
  };
}

// Направление ВПП 15/33 и перпендикуляр к ней.
const RWY_LEN = Math.hypot(T33.eastingM - T15.eastingM, T33.northingM - T15.northingM);
const RWY_DIR = { x: (T33.eastingM - T15.eastingM) / RWY_LEN, y: (T33.northingM - T15.northingM) / RWY_LEN };
function rwyPoint(alongM, sideM) {
  // alongM от ARP вдоль ВПП к порогу 33, sideM вправо (юго-запад) от оси
  const nx = -RWY_DIR.y; const ny = RWY_DIR.x;
  const e = ARP.eastingM + RWY_DIR.x * alongM + nx * sideM;
  const n = ARP.northingM + RWY_DIR.y * alongM + ny * sideM;
  const ll = utmToLatLon(36, "N", e, n);
  return { lat: ll.lat, lon: ll.lon, eastingM: e, northingM: n, mgrs: describePosition({ zone: 36, hemisphere: "N", eastingM: e, northingM: n }).mgrs };
}

const SCENE = {
  buildings: [
    { ...rect("hangar_north", -520, 260, 150, 70), nameRu: "Ангар (северный)", heightM: 14 },
    { ...rect("hangar_mid", -560, 60, 120, 60), nameRu: "Ангар (средний)", heightM: 12 },
    { ...rect("terminal", -420, -160, 90, 50), nameRu: "Служебное здание", heightM: 9 },
    { ...rect("warehouse", -760, -60, 110, 60), nameRu: "Склад ГСМ", heightM: 8 },
    { ...rect("tower_block", -300, 420, 40, 40), nameRu: "КДП / вышка", heightM: 22 },
  ],
  fences: [
    { id: "fence_perimeter_w", type: "wire", nameRu: "Ограждение аэродрома (запад)", points: [rel(-900, 520), rel(-880, 120), rel(-860, -300)] },
    { id: "fence_depot", type: "concrete_wall", nameRu: "Бетонный забор склада", points: [rel(-700, -260), rel(-520, -300)] },
    { id: "fence_wood", type: "light_wood", nameRu: "Деревянный забор", points: [rel(-250, -420), rel(-60, -470)] },
  ],
  // Река Ирпень — схематичная полоса русла у реальной точки моста (опорная точка «Мост через р. Ирпень у Гостомеля»).
  rivers: [],
  crossings: [],
  railways: [],
  levelCrossings: [],
  forests: [
    { ...rect("forest_west", -1150, -520, 320, 420), nameRu: "Лесополоса (запад)", heightM: 16 },
  ],
  coverAreas: [],
};

// Река Ирпень: русло с севера на юг через точку моста, мост — коридор поперёк русла.
{
  const br = HOSTOMEL_AO_REFERENCE_POINTS.find((p) => p.id === "irpin_bridge_hostomel");
  const P = (dx, dy) => rel(dx, dy, br);
  SCENE.rivers.push({
    id: "irpin_river", nameRu: "р. Ирпень",
    polygon: [P(-70, 1400), P(60, 1400), P(90, 600), P(50, 0), P(80, -700), P(40, -1400), P(-80, -1400), P(-40, -700), P(-60, 0), P(-30, 600)],
  });
  SCENE.crossings.push({ id: "irpin_bridge", type: "bridge", nameRu: "Мост через р. Ирпень", points: [P(-140, 0), P(150, 0)], widthM: 14 });
}
// Железная дорога Киев — Коростень у станции Буча: насыпь и переезд.
{
  const bs = HOSTOMEL_AO_REFERENCE_POINTS.find((p) => p.id === "bucha_station_approach");
  const P = (dx, dy) => rel(dx, dy, bs);
  SCENE.railways.push({ id: "rail_bucha", type: "embankment", nameRu: "Ж/д насыпь (Буча)", points: [P(-1600, -500), P(-600, -180), P(400, 140), P(1600, 460)] });
  SCENE.levelCrossings.push({ id: "rail_crossing_bucha", nameRu: "Переезд у ст. Буча", points: [P(-100, -20), P(-100, 20)], widthM: 12 });
}
SCENE.coverAreas.push({ id: "cover_forest_west", polygon: SCENE.forests[0].polygon });

/** DEM: обратно-взвешенная интерполяция высот 7 опорных точек Гостомеля. */
function elevationAt(eastingM, northingM) {
  let sw = 0; let se = 0;
  for (const p of HOSTOMEL_AO_REFERENCE_POINTS) {
    const d2 = (p.eastingM - eastingM) ** 2 + (p.northingM - northingM) ** 2;
    if (d2 < 1) return p.elevationM;
    const w = 1 / d2;
    sw += w; se += w * p.elevationM;
  }
  return se / sw;
}

// ------------------------------------------------------------------ состояние

const state = {
  lat: 0, lon: 0, z: 16,
  provider: "opentopomap",
  season: "dry",
  symbolMode: "auto", // auto | unit | soldier
  selectedId: null,
  selectedSoldierId: null,
  cardState: "hidden",
  mode: null, // route | los | cover
  preferCover: false,
  cursor: null,
  inspect: null,
  route: null,
  los: null,
  medLog: [],
  woundCounter: 0,
};

const rngMed = createRng(SEED).fork("hud-medical");
const rngWound = createRng(SEED).fork("hud-wounds");

// ------------------------------------------------------------------ силы

const zsuAnchor = rel(-640, -520);
const platoon = generatePlatoon({ side: "zsu", templateId: "mechanized_platoon", anchorMgrs: zsuAnchor.mgrs, seed: SEED });
const rfPlatoon = generatePlatoon({ side: "rf", templateId: "mechanized_platoon", anchorMgrs: rwyPoint(60, -40).mgrs, seed: SEED + 1 });

const units = [];
function addVehicle(id, side, profileId, labelRu, pos, headingDeg) {
  units.push({ id, kind: "vehicle", side, profileId, labelRu, pos, headingDeg, soldierIds: [] });
}
addVehicle("zsu_bmp_1", "zsu", "bmp2", "БМП-2 №1", rel(-700, -470), 40);
addVehicle("zsu_bmp_2", "zsu", "bmp2", "БМП-2 №2", rel(-660, -440), 40);
addVehicle("zsu_bmp_3", "zsu", "bmp2", "БМП-2 №3", rel(-620, -410), 40);
addVehicle("zsu_btr_1", "zsu", "btr80", "БТР-80 (управление)", rel(-760, -560), 40);
addVehicle("zsu_ural_1", "zsu", "ural_4320", "Урал-4320 (подвоз)", rel(-820, -600), 40);
addVehicle("rf_t72_1", "rf", "t72b", "Т-72Б", rwyPoint(-120, -30), 220);
addVehicle("rf_t72_2", "rf", "t72b", "Т-72Б №2", rwyPoint(220, 20), 220);
addVehicle("rf_btr_1", "rf", "btr80", "БТР-80", rwyPoint(40, 60), 220);

for (const sq of platoon.squads) {
  const members = platoon.soldiers.filter((s) => sq.soldierIds.includes(s.id));
  const c = centroid(members.map(soldierPos));
  units.push({ id: "zsu_" + sq.squadId, kind: "squad", side: "zsu", squadId: sq.squadId, labelRu: sq.titleRu, pos: c, soldierIds: members.map((s) => s.id), profileId: "soldier" });
}
for (const sq of rfPlatoon.squads) {
  const members = rfPlatoon.soldiers.filter((s) => sq.soldierIds.includes(s.id));
  units.push({ id: "rf_" + sq.squadId, kind: "squad", side: "rf", squadId: sq.squadId, labelRu: sq.titleRu + " (противник)", pos: centroid(members.map(soldierPos)), soldierIds: members.map((s) => s.id), profileId: "soldier" });
}

const allSoldiers = [...platoon.soldiers, ...rfPlatoon.soldiers];
const soldierById = new Map(allSoldiers.map((s) => [s.id, s]));
const unitById = new Map(units.map((u) => [u.id, u]));
const medic = platoon.soldiers.find((s) => s.isPlatoonMedic);
const rfMedic = rfPlatoon.soldiers.find((s) => s.isPlatoonMedic);

function soldierPos(s) {
  const p = s.physics.pose;
  return { lat: p.lat, lon: p.lon, eastingM: p.utm.eastingM, northingM: p.utm.northingM, mgrs: p.mgrs };
}
function centroid(pts) {
  const e = pts.reduce((a, p) => a + p.eastingM, 0) / pts.length;
  const n = pts.reduce((a, p) => a + p.northingM, 0) / pts.length;
  const ll = utmToLatLon(36, "N", e, n);
  return { lat: ll.lat, lon: ll.lon, eastingM: e, northingM: n, mgrs: describePosition({ zone: 36, hemisphere: "N", eastingM: e, northingM: n }).mgrs };
}

// стартовый вид: между позицией ЗСУ и ВПП
{
  const z = units.filter((u) => u.side === "zsu").map((u) => u.pos);
  const f = units.filter((u) => u.side === "rf").map((u) => u.pos);
  const c = centroid([...z, ...f]);
  state.lat = c.lat; state.lon = c.lon;
  const narrow = typeof window !== "undefined" && window.innerWidth <= 600;
  state.z = narrow ? 15 : 16;
}

// ------------------------------------------------------------------ DOM

const $ = (id) => document.getElementById(id);
const wrap = $("mapWrap");
const tilesEl = $("tiles");
const canvas = $("overlay");
const ctx = canvas.getContext("2d");
const markersEl = $("markers");
const card = $("unitCard");

function size() {
  const r = wrap.getBoundingClientRect();
  return { w: Math.max(1, Math.floor(r.width)), h: Math.max(1, Math.floor(r.height)) };
}
function project(lat, lon) {
  const { w, h } = size();
  const c = latLonToTileFraction(state.lat, state.lon, state.z);
  const p = latLonToTileFraction(lat, lon, state.z);
  return { x: (p.x - c.x) * 256 + w / 2, y: (p.y - c.y) * 256 + h / 2 };
}
function unproject(sx, sy) {
  const { w, h } = size();
  const c = latLonToTileFraction(state.lat, state.lon, state.z);
  return tileToLatLon(c.x + (sx - w / 2) / 256, c.y + (sy - h / 2) / 256, state.z);
}
function metersPerPixel() {
  return (156543.03392 * Math.cos((state.lat * Math.PI) / 180)) / 2 ** state.z;
}

function renderTiles() {
  const { w, h } = size();
  const c = latLonToTileFraction(state.lat, state.lon, state.z);
  const n = 2 ** state.z;
  const left = c.x * 256 - w / 2;
  const top = c.y * 256 - h / 2;
  const x0 = Math.floor(left / 256); const y0 = Math.floor(top / 256);
  const x1 = Math.floor((left + w) / 256); const y1 = Math.floor((top + h) / 256);
  const keep = new Set();
  for (let ty = y0; ty <= y1; ty++) {
    if (ty < 0 || ty >= n) continue;
    for (let tx = x0; tx <= x1; tx++) {
      const wx = ((tx % n) + n) % n;
      const key = state.provider + "/" + state.z + "/" + wx + "/" + ty;
      keep.add(key);
      let img = tilesEl.querySelector('[data-key="' + key + '"]');
      if (!img) {
        img = document.createElement("img");
        img.dataset.key = key;
        img.alt = "";
        img.decoding = "async";
        img.src = getTopoTileUrl(state.z, wx, ty, state.provider);
        tilesEl.appendChild(img);
      }
      img.style.left = (tx * 256 - left) + "px";
      img.style.top = (ty * 256 - top) + "px";
    }
  }
  for (const img of [...tilesEl.children]) if (!keep.has(img.dataset.key)) img.remove();
  $("attrib").textContent = TOPO_PROVIDERS[state.provider].attribution;
}

// ------------------------------------------------------------------ отрисовка слоёв

function pathPoly(pts, close) {
  ctx.beginPath();
  pts.forEach((p, i) => {
    const s = project(p.lat, p.lon);
    if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
  });
  if (close) ctx.closePath();
}

function drawScene() {
  for (const f of SCENE.forests) {
    pathPoly(f.polygon, true);
    ctx.fillStyle = "rgba(34, 110, 52, 0.35)"; ctx.fill();
    ctx.strokeStyle = "rgba(80, 170, 90, 0.8)"; ctx.lineWidth = 1; ctx.stroke();
  }
  for (const r of SCENE.rivers) {
    pathPoly(r.polygon, true);
    ctx.fillStyle = "rgba(40, 110, 200, 0.5)"; ctx.fill();
  }
  for (const c of SCENE.crossings) {
    pathPoly(c.points, false);
    ctx.strokeStyle = "#f5e1a4"; ctx.lineWidth = 5; ctx.stroke();
  }
  for (const r of SCENE.railways) {
    pathPoly(r.points, false);
    ctx.strokeStyle = "#222"; ctx.lineWidth = 4; ctx.setLineDash([]); ctx.stroke();
    ctx.strokeStyle = "#ddd"; ctx.lineWidth = 2; ctx.setLineDash([8, 8]); ctx.stroke(); ctx.setLineDash([]);
  }
  for (const c of SCENE.levelCrossings) {
    pathPoly(c.points, false);
    ctx.strokeStyle = "#ffd166"; ctx.lineWidth = 6; ctx.stroke();
  }
  for (const b of SCENE.buildings) {
    pathPoly(b.polygon, true);
    ctx.fillStyle = "rgba(120, 80, 60, 0.7)"; ctx.fill();
    ctx.strokeStyle = "#e0c0a0"; ctx.lineWidth = 1.2; ctx.stroke();
  }
  for (const f of SCENE.fences) {
    pathPoly(f.points, false);
    ctx.strokeStyle = f.type === "concrete_wall" ? "#c8c8c8" : "#d9a066";
    ctx.lineWidth = f.type === "concrete_wall" ? 3 : 2;
    ctx.setLineDash(f.type === "wire" ? [3, 4] : []);
    ctx.stroke(); ctx.setLineDash([]);
  }
  // ось ВПП
  pathPoly([T15, T33], false);
  ctx.strokeStyle = "rgba(255,255,255,0.35)"; ctx.lineWidth = 10; ctx.stroke();
  // подписи
  ctx.font = "11px sans-serif";
  ctx.fillStyle = "#fff";
  const labels = [
    ...SCENE.buildings.map((b) => [b.nameRu, centroidLL(b.polygon)]),
    ...SCENE.rivers.map((r) => [r.nameRu, centroidLL(r.polygon)]),
    ...SCENE.crossings.map((c) => [c.nameRu, c.points[0]]),
    ...SCENE.railways.map((r) => [r.nameRu, r.points[1]]),
  ];
  for (const [t, p] of labels) {
    const s = project(p.lat, p.lon);
    ctx.strokeStyle = "rgba(0,0,0,0.8)"; ctx.lineWidth = 3;
    ctx.strokeText(t, s.x + 4, s.y - 4); ctx.fillText(t, s.x + 4, s.y - 4);
  }
}
function centroidLL(poly) {
  return { lat: poly.reduce((a, p) => a + p.lat, 0) / poly.length, lon: poly.reduce((a, p) => a + p.lon, 0) / poly.length };
}

function gridStepM() {
  if (state.z <= 13) return 1000;
  if (state.z <= 15) return 500;
  if (state.z <= 17) return 100;
  return 100;
}
function drawGrid() {
  const { w, h } = size();
  const corners = [unproject(0, 0), unproject(w, 0), unproject(0, h), unproject(w, h)];
  const step = gridStepM();
  let minE = Infinity; let maxE = -Infinity; let minN = Infinity; let maxN = -Infinity;
  for (const c of corners) {
    const u = latLonToUtm(c.lat, c.lon, { zone: 36 });
    minE = Math.min(minE, u.eastingM); maxE = Math.max(maxE, u.eastingM);
    minN = Math.min(minN, u.northingM); maxN = Math.max(maxN, u.northingM);
  }
  ctx.lineWidth = 0.8;
  ctx.strokeStyle = step >= 500 ? "rgba(215,177,90,0.7)" : "rgba(200,225,235,0.45)";
  ctx.fillStyle = "rgba(255, 225, 150, 0.95)";
  ctx.font = "10px sans-serif";
  for (let e = Math.floor(minE / step) * step; e <= maxE; e += step) {
    ctx.beginPath();
    for (let i = 0; i <= 8; i++) {
      const n = minN + ((maxN - minN) * i) / 8;
      const ll = utmToLatLon(36, "N", e, n);
      const p = project(ll.lat, ll.lon);
      if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
    }
    ctx.stroke();
  }
  for (let n = Math.floor(minN / step) * step; n <= maxN; n += step) {
    ctx.beginPath();
    for (let i = 0; i <= 8; i++) {
      const e = minE + ((maxE - minE) * i) / 8;
      const ll = utmToLatLon(36, "N", e, n);
      const p = project(ll.lat, ll.lon);
      if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
    }
    ctx.stroke();
  }
  // подписи линий сетки в формате MGRS (100 м)
  for (let e = Math.floor(minE / step) * step; e <= maxE; e += step) {
    const ll = utmToLatLon(36, "N", e, maxN);
    const p = project(ll.lat, ll.lon);
    try { ctx.fillText(latLonToMgrs(ll.lat, ll.lon, 100).slice(5, 8), p.x + 2, 12); } catch { /* край */ }
  }
}

function drawRoute() {
  const r = state.route;
  if (!r || !r.found) return;
  const pts = r.waypoints.map((w) => project(w.lat, w.lon));
  ctx.beginPath();
  pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
  ctx.strokeStyle = "rgba(0,0,0,0.7)"; ctx.lineWidth = 7; ctx.stroke();
  ctx.strokeStyle = r.preferCover ? "#7cf0b0" : "#38bdf8"; ctx.lineWidth = 4; ctx.stroke();
  for (const p of pts) {
    ctx.beginPath(); ctx.arc(p.x, p.y, 5, 0, Math.PI * 2);
    ctx.fillStyle = "#fff"; ctx.fill();
    ctx.strokeStyle = "#0b3a55"; ctx.lineWidth = 2; ctx.stroke();
  }
}

function drawLos() {
  const l = state.los;
  if (!l) return;
  const a = project(l.from.lat, l.from.lon);
  const b = project(l.to.lat, l.to.lon);
  ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
  ctx.strokeStyle = l.result.hasLOS ? "#3ecf8e" : "#f0524f";
  ctx.lineWidth = 3;
  if (!l.result.hasLOS) ctx.setLineDash([10, 6]);
  ctx.stroke(); ctx.setLineDash([]);
  const bp = l.result.blockingPoint;
  if (!l.result.hasLOS && bp) {
    const p = projectLLFromUtm(bp.eastingM, bp.northingM);
    ctx.beginPath(); ctx.arc(p.x, p.y, 8, 0, Math.PI * 2);
    ctx.strokeStyle = "#f0524f"; ctx.lineWidth = 3; ctx.stroke();
  }
  ctx.beginPath(); ctx.arc(b.x, b.y, 7, 0, Math.PI * 2);
  ctx.strokeStyle = "#fff"; ctx.lineWidth = 2; ctx.stroke();
}
function projectLLFromUtm(e, n) {
  const ll = utmToLatLon(36, "N", e, n);
  return project(ll.lat, ll.lon);
}

function drawInspect() {
  if (!state.inspect) return;
  const p = project(state.inspect.lat, state.inspect.lon);
  ctx.strokeStyle = "#ffd166"; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.arc(p.x, p.y, 9, 0, Math.PI * 2); ctx.stroke();
}

function renderOverlay() {
  const { w, h } = size();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.floor(w * dpr);
  canvas.height = Math.floor(h * dpr);
  canvas.style.width = w + "px";
  canvas.style.height = h + "px";
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  drawGrid();
  drawScene();
  drawRoute();
  drawLos();
  drawInspect();
}

// ------------------------------------------------------------------ маркеры

function showIndividuals() {
  if (state.symbolMode === "soldier") return true;
  if (state.symbolMode === "unit") return false;
  return state.z >= 17;
}

function markerList() {
  const out = [];
  const indiv = showIndividuals();
  for (const u of units) {
    if (u.kind === "squad" && indiv) continue;
    out.push({ key: u.id, unitId: u.id, soldierId: null, pos: u.pos, kind: u.kind, unit: u });
  }
  if (indiv) {
    for (const s of allSoldiers) {
      const unit = units.find((u) => u.kind === "squad" && u.soldierIds.includes(s.id));
      out.push({ key: s.id, unitId: unit.id, soldierId: s.id, pos: soldierPos(s), kind: "soldier", soldier: s, unit });
    }
  }
  return out;
}

function renderMarkers() {
  const list = markerList();
  const keep = new Set();
  for (const m of list) {
    keep.add(m.key);
    let el = markersEl.querySelector('[data-key="' + m.key + '"]');
    const svg = m.kind === "soldier"
      ? renderSoldierSvg(m.soldier, { side: m.soldier.side, size: 40 })
      : m.kind === "vehicle"
        ? renderVehicleSvg(m.unit.profileId, { side: m.unit.side, size: 44 })
        : renderSoldierSvg("rifle", { side: m.unit.side, size: 44 });
    const selected = state.selectedId === m.unitId && (m.soldierId === null || state.selectedSoldierId === null || state.selectedSoldierId === m.soldierId);
    const cls = "marker " + m.kind + (selected ? " selected" : "");
    const sig = svg + "|" + cls;
    if (!el) {
      el = document.createElement("button");
      el.type = "button";
      el.dataset.key = m.key;
      el.dataset.unitId = m.unitId;
      if (m.soldierId) el.dataset.soldierId = m.soldierId;
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (state.mode) { handleModeTap(m.pos); return; }
        selectUnit(m.unitId, m.soldierId);
      });
      markersEl.appendChild(el);
    }
    if (el.dataset.sig !== sig) {
      el.className = cls;
      el.innerHTML = svg;
      el.dataset.sig = sig;
    }
    const label = m.kind === "soldier" ? m.soldier.shortName : m.unit.labelRu;
    el.setAttribute("aria-label", label);
    el.title = label;
    const p = project(m.pos.lat, m.pos.lon);
    el.style.left = p.x + "px";
    el.style.top = p.y + "px";
  }
  for (const el of [...markersEl.children]) if (!keep.has(el.dataset.key)) el.remove();
}

// ------------------------------------------------------------------ инспектор точки

function fmtMgrs(lat, lon, prec) {
  const s = latLonToMgrs(lat, lon, prec);
  const digits = s.slice(5);
  const half = digits.length / 2;
  return s.slice(0, 3) + " " + s.slice(3, 5) + (digits ? " " + digits.slice(0, half) + " " + digits.slice(half) : "");
}

function inspectPoint(lat, lon) {
  state.inspect = { lat, lon };
  const soil = getSoilAtLatLon(lat, lon);
  $("mgrs10").textContent = fmtMgrs(lat, lon, 10);
  $("mgrs100").textContent = fmtMgrs(lat, lon, 100);
  $("mgrs1k").textContent = fmtMgrs(lat, lon, 1000);
  $("soilName").textContent = soil.soilClassRu + (soil.feature ? " (" + soil.feature + ")" : "");
  $("seasonName").textContent = SEASON_RU[state.season];
  const t = soil.trafficability[state.season];
  $("trInf").textContent = t.infantry.toFixed(2);
  $("trWheel").textContent = t.wheeled.toFixed(2);
  $("trTrack").textContent = t.tracked.toFixed(2);
  $("info").dataset.season = state.season;
  $("info").dataset.soilClass = soil.soilClass;
  renderOverlay();
}

// ------------------------------------------------------------------ выбор и карточка

function selectUnit(unitId, soldierId = null) {
  state.selectedId = unitId;
  state.selectedSoldierId = soldierId;
  if (state.cardState === "hidden") state.cardState = "collapsed";
  renderCard();
  renderMarkers();
  renderRadial();
}

function setCardState(s) {
  state.cardState = s;
  renderCard();
  layoutFloating();
  renderRadial();
}

function closeCard() {
  state.cardState = "hidden";
  state.selectedId = null;
  state.selectedSoldierId = null;
  renderCard();
  layoutFloating();
  renderRadial();
}

function unitSymbolSvg(u, size = 48) {
  if (u.kind === "vehicle") return renderVehicleSvg(u.profileId, { side: u.side, size });
  return renderSoldierSvg("rifle", { side: u.side, size });
}

function soldiersOfCard(u) {
  if (u.kind === "squad") return u.soldierIds.map((id) => soldierById.get(id));
  // техника: экипаж не моделируется отдельно — показываем личный состав стороны рядом
  return [];
}

function medicFor(side) { return side === "rf" ? rfMedic : medic; }

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

function renderCard() {
  const u = state.selectedId ? unitById.get(state.selectedId) : null;
  if (!u || state.cardState === "hidden") {
    card.hidden = true;
    card.dataset.state = "hidden";
    document.documentElement.style.setProperty("--mh-card-h", "0px");
    return;
  }
  card.hidden = false;
  card.dataset.state = state.cardState;
  card.dataset.unitId = u.id;
  $("cardSym").innerHTML = unitSymbolSvg(u);
  $("cardTitle").textContent = u.labelRu + (u.side === "zsu" ? " · ЗСУ" : " · противник");
  const soil = getSoilAtLatLon(u.pos.lat, u.pos.lon);
  const n = u.soldierIds.length;
  $("cardSub").textContent = fmtMgrs(u.pos.lat, u.pos.lon, 10) + (n ? " · " + n + " чел." : " · " + PROFILE_LABEL[u.profileId]) + " · " + soil.soilClassRu;
  const toggle = $("btnCardToggle");
  toggle.textContent = state.cardState === "expanded" ? "Свернуть" : "Развернуть";
  toggle.setAttribute("aria-expanded", String(state.cardState === "expanded"));
  if (state.cardState === "expanded") renderCardBody(u);
  document.documentElement.style.setProperty("--mh-card-h", card.getBoundingClientRect().height + "px");
}

function soldierRowHtml(s) {
  const st = s.statuses;
  const wounds = st.wounds;
  const openIfak = wounds.some((w) => !w.ifakApplied);
  const openCls = wounds.some((w) => !w.clsApplied);
  const med = medicFor(s.side);
  const charges = med && med.equipment.clsBag ? med.equipment.clsBag.chargesRemaining : 0;
  const aid = st.aidReceived
    ? "Помощь оказана: " + (Array.isArray(st.aidSources) ? st.aidSources.map((x) => (x === "ifak" ? "IFAK" : "CLS")).join(" + ") : "")
    : "Помощь не оказана";
  const dead = st.casualtyStatus === "dead";
  const weapon = s.equipment.primaryWeapon;
  return '<div class="soldier-row' + (state.selectedSoldierId === s.id ? " sel" : "") + '" data-soldier-id="' + s.id + '">'
    + '<div class="wsym" data-weapon="' + (weapon ? weapon.weaponId : "") + '" title="' + esc(weapon ? weapon.labelRu : "без оружия") + '">'
    + renderSoldierSvg(s, { side: s.side, size: 48 }) + "</div>"
    + '<div class="info-col"><div class="fio">' + esc(s.fullName) + "</div>"
    + '<div class="meta">' + esc(s.rankTitleRu) + " · " + s.age + " лет · " + esc(s.billetTitleRu) + " · «" + esc(s.callsign) + "» · " + esc(weapon ? weapon.labelRu : "—") + "</div>"
    + '<div class="badges"><span class="badge w-' + st.woundLevel + '" data-wound="' + st.woundLevel + '">' + WOUND_RU[st.woundLevel] + "</span>"
    + '<span class="badge ' + (st.aidReceived ? "aid-yes" : "aid-no") + '" data-aid="' + (st.aidReceived ? "yes" : "no") + '">' + esc(aid) + "</span>"
    + (dead ? '<span class="badge w-severe">Погиб</span>' : "")
    + '<span class="badge">Боесп. ' + Math.round(st.combatEffectiveness * 100) + "%</span></div>"
    + '<div class="soldier-actions">'
    + '<button type="button" class="btn-wound" data-act="wound" data-soldier="' + s.id + '"' + (dead ? " disabled" : "") + ">Тест: ранение</button>"
    + '<button type="button" class="btn-ifak" data-act="ifak" data-soldier="' + s.id + '"' + (!openIfak || dead ? " disabled" : "") + ">IFAK</button>"
    + '<button type="button" class="btn-cls" data-act="cls" data-soldier="' + s.id + '"' + (!openCls || dead || charges <= 0 ? " disabled" : "") + ">CLS</button>"
    + '<button type="button" class="btn-weapon" data-act="weapon" data-soldier="' + s.id + '">Смена оружия</button>'
    + "</div></div></div>";
}

function renderCardBody(u) {
  const body = $("cardBody");
  const scroll = body.scrollTop;
  const med = medicFor(u.side);
  const bag = med && med.equipment.clsBag;
  const charges = bag ? bag.chargesRemaining + "/" + bag.maxCharges : "—";
  let html = '<div class="card-tools"><span class="cls-counter">CLS bag медика: <b id="clsCharges" data-charges="' + (bag ? bag.chargesRemaining : 0) + '">' + charges + "</b></span>"
    + '<button type="button" id="btnPreferCover" aria-pressed="' + state.preferCover + '">В укрытие: ' + (state.preferCover ? "вкл" : "выкл") + "</button>"
    + '<span class="cls-counter">Медик: ' + esc(med ? med.shortName : "—") + "</span></div>";
  if (u.kind === "vehicle") {
    html += '<div class="squad-title">Техника</div><div class="soldier-row"><div class="wsym">' + unitSymbolSvg(u) + "</div><div>"
      + '<div class="fio">' + esc(u.labelRu) + "</div><div class=\"meta\">Профиль " + esc(u.profileId) + " · " + fmtMgrs(u.pos.lat, u.pos.lon, 1) + "</div>"
      + '<div class="meta">Маршрут строится непрерывным маршрутизатором с учётом габарита, уклонов DEM, мостов и ж/д переездов.</div></div></div>';
    const side = u.side === "zsu" ? platoon : rfPlatoon;
    for (const sq of side.squads) {
      html += '<div class="squad-title">' + esc(sq.titleRu) + "</div>";
      for (const id of sq.soldierIds) html += soldierRowHtml(soldierById.get(id));
    }
  } else {
    html += '<div class="squad-title">' + esc(u.labelRu) + "</div>";
    for (const s of soldiersOfCard(u)) html += soldierRowHtml(s);
  }
  html += '<div id="medLog">' + state.medLog.slice(-12).map((l) => "<div>" + esc(l) + "</div>").join("") + "</div>";
  body.innerHTML = html;
  body.scrollTop = scroll;
}

$("cardBody").addEventListener("click", (ev) => {
  const b = ev.target.closest("button");
  if (!b) return;
  if (b.id === "btnPreferCover") { togglePreferCover(); return; }
  const s = soldierById.get(b.dataset.soldier);
  if (!s) return;
  state.selectedSoldierId = s.id;
  if (b.dataset.act === "wound") testWound(s);
  else if (b.dataset.act === "ifak") useIfak(s);
  else if (b.dataset.act === "cls") useCls(s);
  else if (b.dataset.act === "weapon") switchWeapon(s);
  renderCard();
  renderMarkers();
});

function logMed(text) { state.medLog.push(text); }

function testWound(s) {
  state.woundCounter += 1;
  const severity = SEVERITY_CYCLE[(state.woundCounter - 1) % SEVERITY_CYCLE.length];
  const location = rngWound.pick(["leg", "arm", "chest", "abdomen"]);
  const w = inflictWound(s, { severity, location });
  logMed(s.shortName + ": тестовое ранение — " + WOUND_RU[w.severity].toLowerCase() + " (" + locationRu(location) + ").");
}
function locationRu(l) {
  return { leg: "нога", arm: "рука", chest: "грудь", abdomen: "живот" }[l] ?? l;
}

function outcomeRu(res) {
  if (res.outcome === "died") return "исход неблагоприятный, раненый погиб";
  if (res.outcome === "assist") return "состояние улучшилось, ограниченно помогает отделению ~" + res.assistDurationMin + " мин (полное излечение невозможно)";
  if (res.outcome === "no_assist") return "кровотечение взято под контроль, боеспособность ограничена (полное излечение невозможно)";
  if (res.outcome === "stabilized_incapacitated") return "стабилизирован, но небоеспособен — нужна эвакуация (полное излечение невозможно)";
  return String(res.outcome);
}

function useIfak(s) {
  const res = applyTcccTreatment({ medicOrSelf: s, patient: s, actionId: "ifak", rng: rngMed });
  if (!res.ok) {
    const why = { already_treated_with_ifak: "IFAK уже применён на это ранение (1 применение на ранение)", wound_not_found: "нет ранений", ifak_depleted: "IFAK израсходован" }[res.reason] ?? res.reason;
    logMed(s.shortName + ": IFAK не применён — " + why + ".");
    return res;
  }
  logMed(s.shortName + ": самопомощь IFAK — " + outcomeRu(res) + "; вероятность выживания " + Math.round(res.survivalProbability * 100) + "%.");
  return res;
}

function useCls(s) {
  const med = medicFor(s.side);
  const res = applyTcccTreatment({ medicOrSelf: med, patient: s, actionId: "cls_bag", rng: rngMed });
  const left = med.equipment.clsBag ? med.equipment.clsBag.chargesRemaining : 0;
  if (!res.ok) {
    const why = { already_treated_with_cls: "CLS уже применён на это ранение", wound_not_found: "нет ранений", cls_bag_depleted: "сумка CLS пуста (0/2)" }[res.reason] ?? res.reason;
    logMed(s.shortName + ": CLS не применён — " + why + ".");
    return res;
  }
  logMed(s.shortName + ": помощь медика CLS bag — " + outcomeRu(res) + "; осталось зарядов " + left + "/2.");
  return res;
}

function switchWeapon(s) {
  const cur = s.equipment.primaryWeapon ? s.equipment.primaryWeapon.weaponId : null;
  const i = WEAPON_CYCLE.indexOf(cur);
  const next = WEAPON_CYCLE[(i + 1) % WEAPON_CYCLE.length];
  setPrimaryWeapon(s, next);
  logMed(s.shortName + ": оружие в руках — " + s.equipment.primaryWeapon.labelRu + ".");
}

// ------------------------------------------------------------------ радиальное меню

const RADIAL_ACTIONS = [
  { id: "route", label: "Маршрут" },
  { id: "cover", label: "В укрытие" },
  { id: "los", label: "LOS / Обзор" },
  { id: "roster", label: "Личный состав / TCCC" },
  { id: "weapon", label: "Смена оружия" },
];

function selectedAnchorPos() {
  if (state.selectedSoldierId && soldierById.has(state.selectedSoldierId) && showIndividuals()) return soldierPos(soldierById.get(state.selectedSoldierId));
  const u = unitById.get(state.selectedId);
  return u ? u.pos : null;
}

function rectsOverlap(a, b, pad = 0) {
  return !(a.right + pad <= b.left || b.right + pad <= a.left || a.bottom + pad <= b.top || b.bottom + pad <= a.top);
}
function visibleRect(el) {
  if (!el || el.hidden || el.offsetParent === null && getComputedStyle(el).position !== "fixed") return null;
  const r = el.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return null;
  return r;
}

function renderRadial() {
  const menu = $("radialMenu");
  const pos = state.selectedId ? selectedAnchorPos() : null;
  if (!pos || state.cardState === "hidden") { menu.hidden = true; menu.innerHTML = ""; return; }
  menu.hidden = false;
  const wr = wrap.getBoundingClientRect();
  const p = project(pos.lat, pos.lon);
  const bw = 76; const bh = 52;
  const obstacles = [$("info"), $("zoomCtl"), card, $("modeBanner")].map(visibleRect).filter(Boolean)
    .map((r) => ({ left: r.left - wr.left, top: r.top - wr.top, right: r.right - wr.left, bottom: r.bottom - wr.top }));
  const { w, h } = size();
  const cardTop = card.hidden ? h : card.getBoundingClientRect().top - wr.top;
  const fits = (cx, cy) => {
    const r = { left: cx - bw / 2, right: cx + bw / 2, top: cy - bh / 2, bottom: cy + bh / 2 };
    if (r.left < 2 || r.right > w - 2 || r.top < 2 || r.bottom > cardTop - 2) return false;
    return !obstacles.some((o) => rectsOverlap(r, o, 3));
  };
  // варианты раскладки: дуга вокруг юнита, затем колонка у края
  const candidates = [];
  for (const R of [78, 104, 132, 160]) {
    for (const base of [-90, 90, 180, 0, -140, -40, 140, 40]) {
      const arc = [];
      const n = RADIAL_ACTIONS.length;
      const spread = 150;
      for (let i = 0; i < n; i++) {
        const a = ((base - spread / 2 + (spread * i) / (n - 1)) * Math.PI) / 180;
        arc.push({ x: p.x + R * Math.cos(a) * 1.25, y: p.y + R * Math.sin(a) });
      }
      candidates.push(arc);
    }
  }
  // сетка запасных позиций: столбик справа/слева
  for (const x of [w - bw / 2 - 64, bw / 2 + 4, w / 2]) {
    const col = [];
    for (let i = 0; i < RADIAL_ACTIONS.length; i++) col.push({ x, y: 70 + i * (bh + 6) });
    candidates.push(col);
    const row = [];
    for (let i = 0; i < RADIAL_ACTIONS.length; i++) row.push({ x: bw / 2 + 4 + (i % 3) * (bw + 6) + (x === w / 2 ? 40 : 0), y: cardTop - bh / 2 - 6 - Math.floor(i / 3) * (bh + 6) });
    candidates.push(row);
  }
  let chosen = null;
  for (const c of candidates) {
    const ok = c.every((q, i) => fits(q.x, q.y) && c.every((o, j) => j === i || Math.abs(o.x - q.x) >= bw + 2 || Math.abs(o.y - q.y) >= bh + 2));
    if (ok) { chosen = c; break; }
  }
  if (!chosen) chosen = candidates[candidates.length - 1];
  menu.innerHTML = '<div class="hub" style="left:' + p.x + "px;top:" + p.y + 'px"></div>' + RADIAL_ACTIONS.map((a, i) => {
    const pressed = (a.id === "route" && state.mode === "route") || (a.id === "los" && state.mode === "los")
      || (a.id === "cover" && state.preferCover) || (a.id === "roster" && state.cardState === "expanded");
    return '<button type="button" class="rb" data-action="' + a.id + '" aria-pressed="' + pressed + '" style="left:' + chosen[i].x.toFixed(1) + "px;top:" + chosen[i].y.toFixed(1) + 'px">' + a.label + "</button>";
  }).join("");
}

$("radialMenu").addEventListener("click", (ev) => {
  const b = ev.target.closest("button.rb");
  if (!b) return;
  ev.stopPropagation();
  const a = b.dataset.action;
  if (a === "route") setMode("route");
  else if (a === "los") setMode("los");
  else if (a === "cover") { togglePreferCover(); setMode("cover"); }
  else if (a === "roster") setCardState(state.cardState === "expanded" ? "collapsed" : "expanded");
  else if (a === "weapon") {
    const u = unitById.get(state.selectedId);
    setCardState("expanded");
    let s = state.selectedSoldierId ? soldierById.get(state.selectedSoldierId) : null;
    if (!s && u && u.soldierIds.length) s = soldierById.get(u.soldierIds[0]);
    if (!s && u) {
      const side = u.side === "zsu" ? platoon : rfPlatoon;
      s = side.soldiers[0];
    }
    if (s) { state.selectedSoldierId = s.id; switchWeapon(s); }
    renderCard(); renderMarkers();
    const row = s && $("cardBody").querySelector('[data-soldier-id="' + s.id + '"]');
    if (row) row.scrollIntoView({ block: "nearest" });
  }
  renderRadial();
});

// ------------------------------------------------------------------ режимы: маршрут / LOS

function setMode(mode) {
  state.mode = state.mode === mode && mode !== "cover" ? null : mode;
  updateModeUi();
}
function cancelMode() {
  state.mode = null;
  updateModeUi();
}
function updateModeUi() {
  wrap.classList.remove("mode-route", "mode-los", "mode-cover");
  const banner = $("modeBanner");
  if (state.mode) {
    wrap.classList.add("mode-" + state.mode);
    banner.hidden = false;
    $("modeText").textContent = state.mode === "route" ? "Маршрут: укажите точку назначения"
      : state.mode === "los" ? "LOS / Обзор: укажите точку цели"
        : "В укрытие: укажите точку — маршрут пойдёт скрытно";
  } else banner.hidden = true;
  layoutFloating();
  renderRadial();
}

function togglePreferCover() {
  state.preferCover = !state.preferCover;
  if (state.route && state.route.goal && state.selectedId) planRouteTo(state.route.goal);
  renderCard();
}

function moverFor(u) {
  if (!u) return { profileId: "soldier", mover: "infantry" };
  if (u.kind === "vehicle") {
    const wheeled = u.profileId === "btr80" || u.profileId === "ural_4320";
    return { profileId: u.profileId, mover: wheeled ? "wheeled" : "tracked" };
  }
  return { profileId: "soldier", mover: "infantry" };
}

function seasonSurface(soil, mover) {
  if (state.season === "wet_rasputitsa") return "mud";
  if (soil.soilClass === "sand" || /sand/.test(soil.soilClass)) return "sand";
  return "dirt";
}

function planRouteTo(goal) {
  const u = unitById.get(state.selectedId);
  if (!u) return null;
  const start = state.selectedSoldierId && soldierById.has(state.selectedSoldierId) ? soldierPos(soldierById.get(state.selectedSoldierId)) : u.pos;
  const mv = moverFor(state.selectedSoldierId && u.kind === "squad" ? { kind: "squad" } : u);
  const soil = getSoilAtLatLon((start.lat + goal.lat) / 2, (start.lon + goal.lon) / 2);
  const surface = seasonSurface(soil, mv.mover);
  const res = findPath({
    start: { lat: start.lat, lon: start.lon },
    goal: { lat: goal.lat, lon: goal.lon },
    profileId: mv.profileId,
    surface,
    preferCover: state.preferCover,
    loadKg: mv.profileId === "soldier" ? 22 : undefined,
    buildings: SCENE.buildings,
    fences: SCENE.fences,
    rivers: SCENE.rivers,
    crossings: SCENE.crossings,
    railways: SCENE.railways,
    levelCrossings: SCENE.levelCrossings,
    coverAreas: SCENE.coverAreas,
    elevationAt,
  });
  const seasonFactor = soil.trafficability[state.season][mv.mover] || 1;
  const route = {
    ...res,
    goal,
    start,
    unitId: u.id,
    surface,
    season: state.season,
    seasonFactor,
    soilClassRu: soil.soilClassRu,
    mover: mv.mover,
    profileId: mv.profileId,
  };
  if (res.found) {
    route.etaSeasonSec = res.etaSec / seasonFactor;
    route.fuelSeasonLiters = mv.mover === "infantry" ? 0 : res.fuelLiters / seasonFactor;
    route.fatigueSeason = mv.mover === "infantry" ? res.fatigueDelta / seasonFactor : res.fatigueDelta;
  }
  state.route = route;
  renderRouteResult();
  renderOverlay();
  return route;
}

function fmtTime(sec) {
  const s = Math.round(sec);
  const m = Math.floor(s / 60);
  return m > 0 ? m + " мин " + String(s % 60).padStart(2, "0") + " с" : s + " с";
}

const obstacleNames = new Map();
for (const key of ["buildings", "fences", "rivers", "crossings", "railways", "levelCrossings", "forests"]) {
  for (const o of SCENE[key]) obstacleNames.set(o.id, o.nameRu ?? o.id);
}
function obstacleText(o) {
  const kind = OBSTACLE_RU[o.kind] ?? o.kind;
  const act = ACTION_RU[o.action] ?? o.action;
  return kind + " «" + (obstacleNames.get(o.id) ?? o.id) + "» — " + act;
}

function renderRouteResult() {
  const box = $("routeResult");
  const r = state.route;
  $("btnRouteCancel").hidden = !(state.route || state.los);
  if (!r) { box.hidden = true; box.innerHTML = ""; return; }
  box.hidden = false;
  if (!r.found) {
    box.innerHTML = '<hr><div class="bad" id="routeStatus">Маршрут не найден</div><div>' + esc(reasonRu(r.reason)) + "</div>";
    return;
  }
  const obs = [...r.crossedObstacles.map(obstacleText), ...r.bypassedObstacles.map(obstacleText)];
  box.innerHTML = "<hr><div class=\"ok\" id=\"routeStatus\">Маршрут построен (без гексов)</div>"
    + '<div class="tele" id="routeTelemetry" data-distance="' + r.totalDistanceM.toFixed(1) + '" data-fuel="' + r.fuelSeasonLiters.toFixed(2) + '" data-fatigue="' + r.fatigueSeason.toFixed(2) + '" data-gain="' + r.elevationGainM.toFixed(1) + '" data-waypoints="' + r.waypoints.length + '">'
    + "<span class=\"lbl\">Дистанция</span><b>" + Math.round(r.totalDistanceM) + " м</b>"
    + "<span class=\"lbl\">ETA</span><b>" + fmtTime(r.etaSeasonSec) + "</b>"
    + "<span class=\"lbl\">Топливо</span><b>" + (r.mover === "infantry" ? "— (пехота)" : r.fuelSeasonLiters.toFixed(1) + " л") + "</b>"
    + "<span class=\"lbl\">Усталость</span><b>+" + r.fatigueSeason.toFixed(1) + "</b>"
    + "<span class=\"lbl\">Набор высоты</span><b>" + r.elevationGainM.toFixed(1) + " м</b>"
    + "<span class=\"lbl\">В укрытии</span><b>" + Math.round(r.coverFraction * 100) + "%" + (r.preferCover ? " (режим «В укрытие»)" : "") + "</b>"
    + "<span class=\"lbl\">Сезон</span><b>" + SEASON_RU[r.season] + " ×" + r.seasonFactor.toFixed(2) + "</b>"
    + "<span class=\"lbl\">Точек</span><b>" + r.waypoints.length + "</b>"
    + "</div><div id=\"routeObstacles\"><span class=\"lbl\">Препятствия:</span> " + (obs.length ? esc(obs.join("; ")) : "нет") + "</div>";
}
function reasonRu(reason) {
  const map = {
    "start or goal inside building clearance": "старт или цель внутри здания / зоны зазора",
    "start or goal in water": "старт или цель в реке вне моста/брода",
  };
  return map[reason] ?? String(reason ?? "");
}

// LOS: препятствия вдоль линии — пересечения с полигонами зданий и леса + профиль DEM.
function segPolyIntervals(a, b, poly) {
  // возвращает интервалы параметра t, где отрезок внутри полигона
  const ts = [0, 1];
  for (let i = 0; i < poly.length; i++) {
    const c = poly[i]; const d = poly[(i + 1) % poly.length];
    const t = segIntersectT(a, b, c, d);
    if (t !== null) ts.push(t);
  }
  ts.sort((x, y) => x - y);
  const out = [];
  for (let i = 0; i + 1 < ts.length; i++) {
    const mid = (ts[i] + ts[i + 1]) / 2;
    const p = { x: a.x + (b.x - a.x) * mid, y: a.y + (b.y - a.y) * mid };
    if (pointInPoly(p, poly) && ts[i + 1] - ts[i] > 1e-9) out.push([ts[i], ts[i + 1]]);
  }
  return out;
}
function segIntersectT(a, b, c, d) {
  const rx = b.x - a.x; const ry = b.y - a.y;
  const sx = d.x - c.x; const sy = d.y - c.y;
  const den = rx * sy - ry * sx;
  if (Math.abs(den) < 1e-12) return null;
  const t = ((c.x - a.x) * sy - (c.y - a.y) * sx) / den;
  const u = ((c.x - a.x) * ry - (c.y - a.y) * rx) / den;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return t;
}
function pointInPoly(p, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]; const b = poly[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}
const toXY = (p) => {
  const u = latLonToUtm(p.lat, p.lon, { zone: 36 });
  return { x: u.eastingM, y: u.northingM };
};

function checkLosTo(target) {
  const u = unitById.get(state.selectedId);
  if (!u) return null;
  const from = state.selectedSoldierId && soldierById.has(state.selectedSoldierId) ? soldierPos(soldierById.get(state.selectedSoldierId)) : u.pos;
  const a = toXY(from); const b = toXY(target);
  const D = Math.hypot(b.x - a.x, b.y - a.y);
  const obstacles = [];
  for (const bld of SCENE.buildings) {
    for (const [t0, t1] of segPolyIntervals(a, b, bld.polygon.map(toXY))) {
      if (t1 * D < D - 1 && t0 * D > 1) obstacles.push({ id: bld.id, type: "building", startM: t0 * D, endM: t1 * D, heightM: bld.heightM });
    }
  }
  for (const f of SCENE.forests) {
    for (const [t0, t1] of segPolyIntervals(a, b, f.polygon.map(toXY))) {
      obstacles.push({ id: f.id, type: "forest", startM: t0 * D, endM: t1 * D, heightM: f.heightM });
    }
  }
  const observerProfile = u.kind === "vehicle" && !state.selectedSoldierId ? u.profileId : "soldier";
  const result = computeLineOfSight({
    observer: { lat: from.lat, lon: from.lon },
    target: { lat: target.lat, lon: target.lon },
    observerProfileId: observerProfile,
    observerStance: "standing",
    targetProfileId: "soldier",
    targetStance: "standing",
    terrain: { elevationAt: (x, p) => {
        if (p && (p.eastingM ?? p.x) !== undefined) return elevationAt(p.eastingM ?? p.x, p.northingM ?? p.y);
        const f = D > 0 ? Math.max(0, Math.min(1, x / D)) : 0;
        return elevationAt(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f);
      } },
    obstacles,
    earthCurvature: true,
  });
  const angular = D > 0 ? targetAngularSize({ distanceM: D, profileId: "soldier", stance: "standing", visibleFraction: 1 }) : null;
  state.los = { from, to: target, result, angular, obstacles, observerProfile };
  renderLosResult();
  renderOverlay();
  return state.los;
}

function renderLosResult() {
  const box = $("losResult");
  $("btnRouteCancel").hidden = !(state.route || state.los);
  const l = state.los;
  if (!l) { box.hidden = true; box.innerHTML = ""; return; }
  box.hidden = false;
  const r = l.result;
  let reason = "линия свободна";
  if (!r.hasLOS) {
    if (r.blockingPoint) reason = "перекрыто: " + (BLOCK_RU[r.blockingPoint.obstacleType] ?? r.blockingPoint.obstacleType ?? "рельеф") + " на " + Math.round(r.blockingPoint.distanceM) + " м";
    else if (r.forestBlocked) reason = "перекрыто: лес (пропускание " + r.transmittance.toFixed(2) + ")";
    else reason = "перекрыто рельефом";
  } else if (r.visibleFraction < 0.95) {
    reason = "частично видно (" + Math.round(r.visibleFraction * 100) + "%)";
  }
  box.innerHTML = "<hr><div id=\"losStatus\" class=\"" + (r.hasLOS ? "ok" : "bad") + "\" data-visible=\"" + (r.hasLOS ? "yes" : "no") + "\">LOS: " + (r.hasLOS ? "цель видна" : "цели не видно") + "</div>"
    + '<div class="tele" id="losTelemetry" data-distance="' + r.distanceM.toFixed(1) + '" data-mils="' + (l.angular ? l.angular.angularHeightMils.toFixed(2) : "") + '">'
    + "<span class=\"lbl\">Дистанция</span><b>" + Math.round(r.distanceM) + " м</b>"
    + "<span class=\"lbl\">Причина</span><b>" + esc(reason) + "</b>"
    + "<span class=\"lbl\">Угл. размер</span><b>" + (l.angular ? l.angular.angularHeightMils.toFixed(1) + " тыс. (НАТО)" : "—") + "</b>"
    + "<span class=\"lbl\">Азимут</span><b>" + r.azimuthDeg.toFixed(0) + "°</b>"
    + "</div>";
}

function handleModeTap(pos) {
  const mode = state.mode;
  if (mode === "los") checkLosTo(pos);
  else planRouteTo(pos);
  state.mode = null;
  updateModeUi();
  inspectPoint(pos.lat, pos.lon);
}

$("btnModeCancel").addEventListener("click", (e) => { e.stopPropagation(); cancelMode(); });
$("btnRouteCancel").addEventListener("click", () => {
  state.route = null; state.los = null;
  renderRouteResult(); renderLosResult(); renderOverlay();
});

// ------------------------------------------------------------------ раскладка плавающих элементов

function layoutFloating() {
  const wr = wrap.getBoundingClientRect();
  const info = $("info");
  const banner = $("modeBanner");
  // баннер режима — под инспектором, чтобы не перекрывать его
  if (!banner.hidden) {
    const ib = info.getBoundingClientRect();
    banner.style.top = (ib.bottom - wr.top + 6) + "px";
    banner.style.left = "8px";
    banner.style.transform = "none";
  }
  const cardH = card.hidden ? 0 : card.getBoundingClientRect().height;
  document.documentElement.style.setProperty("--mh-card-h", cardH + "px");
  // инспектор не должен заходить на карточку
  const avail = wr.height - cardH - info.offsetTop - 8;
  info.style.maxHeight = Math.max(80, avail) + "px";
  info.style.overflowY = "auto";
}

// ------------------------------------------------------------------ управление картой

let drag = null;
wrap.addEventListener("pointerdown", (e) => {
  if (e.target.closest("button, #info, #unitCard, #modeBanner, #radialMenu")) return;
  drag = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false, lat: state.lat, lon: state.lon };
  wrap.setPointerCapture(e.pointerId);
});
wrap.addEventListener("pointermove", (e) => {
  const r = wrap.getBoundingClientRect();
  const ll = unproject(e.clientX - r.left, e.clientY - r.top);
  state.cursor = ll;
  if (!drag || drag.id !== e.pointerId) return;
  const dx = e.clientX - drag.x; const dy = e.clientY - drag.y;
  if (Math.hypot(dx, dy) > 6) drag.moved = true;
  if (!drag.moved) return;
  wrap.classList.add("drag");
  const c = latLonToTileFraction(drag.lat, drag.lon, state.z);
  const ll2 = tileToLatLon(c.x - dx / 256, c.y - dy / 256, state.z);
  state.lat = ll2.lat; state.lon = ll2.lon;
  render();
});
wrap.addEventListener("pointerup", (e) => {
  if (!drag || drag.id !== e.pointerId) return;
  const wasDrag = drag.moved;
  drag = null;
  wrap.classList.remove("drag");
  if (wasDrag) return;
  if (e.target.closest("button, #info, #unitCard, #modeBanner, #radialMenu")) return;
  const r = wrap.getBoundingClientRect();
  const ll = unproject(e.clientX - r.left, e.clientY - r.top);
  if (state.mode) { handleModeTap(ll); return; }
  inspectPoint(ll.lat, ll.lon);
});
wrap.addEventListener("pointercancel", () => { drag = null; wrap.classList.remove("drag"); });
wrap.addEventListener("wheel", (e) => {
  e.preventDefault();
  setZoom(state.z + (e.deltaY < 0 ? 1 : -1));
}, { passive: false });

function setZoom(z) {
  const maxZ = Math.min(19, TOPO_PROVIDERS[state.provider].maxZoom + 1);
  state.z = Math.max(12, Math.min(maxZ, z));
  render();
}
$("zoomIn").addEventListener("click", () => setZoom(state.z + 1));
$("zoomOut").addEventListener("click", () => setZoom(state.z - 1));

for (const b of document.querySelectorAll("#seasons button")) {
  b.addEventListener("click", () => {
    state.season = b.dataset.season;
    for (const o of document.querySelectorAll("#seasons button")) o.setAttribute("aria-pressed", String(o === b));
    const p = state.inspect ?? { lat: state.lat, lon: state.lon };
    inspectPoint(p.lat, p.lon);
    if (state.route && state.route.goal) planRouteTo(state.route.goal);
    renderCard();
  });
}
for (const b of document.querySelectorAll("#providers button")) {
  b.addEventListener("click", () => {
    state.provider = b.dataset.provider;
    for (const o of document.querySelectorAll("#providers button")) o.setAttribute("aria-pressed", String(o === b));
    if (state.provider === "opentopomap" && state.z > 18) state.z = 18;
    render();
  });
}
$("btnSymbols").addEventListener("click", () => {
  state.symbolMode = showIndividuals() ? "unit" : "soldier";
  $("btnSymbols").textContent = showIndividuals() ? "Бойцы" : "Отд.";
  $("btnSymbols").setAttribute("aria-pressed", String(showIndividuals()));
  render();
});
$("btnCardToggle").addEventListener("click", () => setCardState(state.cardState === "expanded" ? "collapsed" : "expanded"));
$("btnCardClose").addEventListener("click", closeCard);

function render() {
  renderTiles();
  renderOverlay();
  renderMarkers();
  layoutFloating();
  renderRadial();
}

window.addEventListener("resize", render);

inspectPoint(state.lat, state.lon);
render();

window.__mgrsHud = {
  state, units, platoon, rfPlatoon, scene: SCENE,
  project, unproject, selectUnit, setCardState, planRouteTo, checkLosTo, elevationAt,
  soldiers: allSoldiers,
  ready: true,
};
window.__mgrsHudReady = true;
