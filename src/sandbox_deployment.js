// src/sandbox_deployment.js — Полигон: фаза развёртывания до хода 1.
// Шаблоны строи по эшелонам (батальон, рота, взвод), зоны развёртывания сторон,
// проверка ручного перемещения и представление развёртывания для одной стороны без данных противника.
// Чистый детерминированный модуль без DOM. Числа — из data/sandbox_deployment.json.

import { describePosition, offsetMeters, distanceMeters, azimuthDeg } from "./mgrs.js";
import DEPLOY_DATA from "../data/sandbox_deployment.json" with { type: "json" };
import OVT from "../data/ovt_combat_profiles.json" with { type: "json" };
import { computeLineOfSight } from "./physical_los.js";
import { elevationAt } from "./terrain_dem.js";
import STRUCTURES_DATA from "../data/sandbox_structures.json" with { type: "json" };

function lookupStructure(id, setup) {
  const b = STRUCTURES_DATA.structures.find((s) => s.id === id);
  if (b) return b;
  const raw = setup?.customStructures;
  const list = Array.isArray(raw) ? raw : (raw && typeof raw === "object" ? Object.values(raw) : []);
  const c = list.find((s) => s && s.id === id);
  if (!c) throw new RangeError("Неизвестная структура: " + id);
  return c;
}

export const SANDBOX_DEPLOYMENT_SCHEMA = "frago-sandbox-deployment-v1";
export const DEPLOYMENT_LEVELS = Object.freeze(["battalion", "company", "platoon"]);
const SIDES = Object.freeze(["zsu", "rf"]);

const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));
const r6 = (v) => Math.round(v * 1e6) / 1e6;
const r1 = (v) => Math.round(v * 10) / 10;
const norm = (d) => ((d % 360) + 360) % 360;
function bearingOffsetMeters(anchor, bearingDeg, distM) {
  const rad = (norm(bearingDeg) * Math.PI) / 180;
  return offsetMeters(anchor, Math.sin(rad) * distM, Math.cos(rad) * distM);
}
const other = (s) => (s === "zsu" ? "rf" : "zsu");

export const SANDBOX_DEPLOYMENT_DATA = Object.freeze(clone(DEPLOY_DATA));

export function defaultDistanceFromContactAxisM() {
  return DEPLOY_DATA.start.distanceFromContactAxisM;
}

export function listDeploymentTemplates(level = null) {
  if (level) return clone(DEPLOY_DATA.templates[level] || []);
  return clone(DEPLOY_DATA.templates);
}

export function postureOfTask(taskType) {
  return taskType === "attack" ? "offense" : "defense";
}

function templateDef(level, id) {
  return (DEPLOY_DATA.templates[level] || []).find((t) => t.id === id) || null;
}

/** Шаблоны стороны: заданные в setup.deployment[side].templates, иначе по её задаче (оборона/наступление). */
export function resolveSideTemplates(setup, side) {
  const posture = postureOfTask(setup?.sides?.[side]?.task?.type);
  const byPosture = DEPLOY_DATA.postureTemplates[posture];
  const chosen = setup?.deployment?.[side]?.templates || {};
  const out = { posture, source: {} };
  for (const lvl of DEPLOYMENT_LEVELS) {
    if (chosen[lvl] && templateDef(lvl, chosen[lvl])) {
      out[lvl] = chosen[lvl];
      out.source[lvl] = "setup";
    } else {
      out[lvl] = byPosture[lvl];
      out.source[lvl] = "posture";
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Геометрия: локальные координаты стороны (across — вдоль фронта, depth — от оси в тыл стороны)
// ---------------------------------------------------------------------------

export function deploymentFrame(scenario, side) {
  const setup = scenario.setup;
  const axis = scenario.location.axisBearingDeg;
  const deploySide = setup.sides[side].deploySide;
  const rearDeg = deploySide === "left" ? norm(axis - 90) : norm(axis + 90);
  const d = setup.sides[side].distanceFromContactAxisM;
  return {
    side,
    center: { lat: scenario.location.center.lat, lon: scenario.location.center.lon },
    axisBearingDeg: axis,
    rearBearingDeg: rearDeg,
    distanceFromContactAxisM: Number.isFinite(d) ? d : defaultDistanceFromContactAxisM(),
  };
}

/** Знак оси «across» для направления вправо, если смотреть в сторону противника. */
function rightSign(frame) {
  const facing = norm(frame.rearBearingDeg + 180);
  const right = norm(facing + 90);
  const diff = Math.abs(((right - frame.axisBearingDeg + 540) % 360) - 180);
  return diff < 90 ? 1 : -1;
}

/** Позиция по смещению вправо (rightM) и глубине от оси (depthM). */
function toLatLonRight(frame, rightM, depthM) {
  return toLatLon(frame, rightSign(frame) * rightM, depthM);
}

function toLocalRight(frame, pos) {
  const l = toLocal(frame, pos);
  return { rightM: rightSign(frame) * l.acrossM, depthM: l.depthM };
}

function toLatLon(frame, acrossM, depthM) {
  const a = bearingOffsetMeters(frame.center, frame.axisBearingDeg, acrossM);
  const b = bearingOffsetMeters(a, frame.rearBearingDeg, depthM);
  const p = describePosition(b);
  return { lat: r6(p.lat), lon: r6(p.lon), mgrs: p.mgrs };
}

/** Локальные координаты точки: depth — расстояние от оси в сторону тыла стороны (м), across — вдоль оси (м). */
export function toLocal(frame, pos) {
  const dist = distanceMeters(frame.center, pos);
  if (dist < 1e-6) return { acrossM: 0, depthM: 0 };
  const az = azimuthDeg(frame.center, pos);
  const rel = ((az - frame.axisBearingDeg) * Math.PI) / 180;
  const rearRel = ((frame.rearBearingDeg - frame.axisBearingDeg) * Math.PI) / 180;
  const along = dist * Math.cos(rel);
  const perp = dist * Math.sin(rel);
  const sign = Math.sin(rearRel) >= 0 ? 1 : -1;
  return { acrossM: along, depthM: perp * sign };
}

/** Точка стороны по смещению вдоль оси (acrossM) и глубине от оси в тыл стороны (depthM). */
export function deploymentLatLon(scenario, side, acrossM, depthM) {
  const p = toLatLon(deploymentFrame(scenario, side), acrossM, depthM);
  return { lat: p.lat, lon: p.lon, mgrs: p.mgrs };
}

export function deploymentZone(scenario, side) {
  const frame = deploymentFrame(scenario, side);
  const z = DEPLOY_DATA.zone;
  const d0 = frame.distanceFromContactAxisM;
  const corners = [
    toLatLon(frame, -z.halfWidthM, d0),
    toLatLon(frame, z.halfWidthM, d0),
    toLatLon(frame, z.halfWidthM, d0 + z.depthM),
    toLatLon(frame, -z.halfWidthM, d0 + z.depthM),
  ];
  return {
    side,
    frontDepthM: d0,
    rearDepthM: d0 + z.depthM,
    halfWidthM: z.halfWidthM,
    rearBearingDeg: r1(frame.rearBearingDeg),
    corners,
  };
}

function zoneContains(scenario, side, pos) {
  const frame = deploymentFrame(scenario, side);
  const z = DEPLOY_DATA.zone;
  const l = toLocal(frame, pos);
  const tol = z.toleranceM;
  return {
    inside: l.depthM >= frame.distanceFromContactAxisM - tol
      && l.depthM <= frame.distanceFromContactAxisM + z.depthM + tol
      && Math.abs(l.acrossM) <= z.halfWidthM + tol,
    local: l,
  };
}

// ---------------------------------------------------------------------------
// Шаблоны
// ---------------------------------------------------------------------------

const MANEUVER = new Set(DEPLOY_DATA.maneuverRoles);

function subtreeHasPersonnel(n) {
  if ((Number(n.personnel?.current) || 0) > 0) return true;
  return (n.children || []).some(subtreeHasPersonnel);
}

function isManeuverCompany(n) {
  return (n.echelon === "company" || n.echelon === "battery") && MANEUVER.has(n.role) && subtreeHasPersonnel(n);
}

function isTwoEchelons(level, templates) {
  const t = templateDef(level, templates[level]) || templateDef(level, "line");
  return t.echelons === 2;
}

/**
 * Разложить структуру стороны по нормам. Позиции раскладываются справа налево вдоль фронта.
 * params: { squadFrontageM, intervalBetweenPlatoonsM, intervalBetweenCompaniesM,
 *           platoonSecondLineDepthM, companySecondEchelonDepthM, battalionSecondEchelonDepthM, companyCpDepthM }
 * Возвращает { placed: Map nodeId -> { across, depth, echelon, level, kind, companyId, platoonId }, companies, platoons }
 * across — смещение вправо от центра (взгляд в сторону противника), м; depth — в тыл от первой линии, м.
 */
export function layoutStructure(structure, templates, params = {}) {
  const P = { ...DEPLOY_DATA.placement, ...params };
  const N = DEPLOY_DATA.norms;
  const sqF = Math.min(N.squad.frontageMaxM, Math.max(N.squad.frontageMinM, P.squadFrontageM));
  const inPlatoonStep = sqF + N.squad.intervalInPlatoonM;
  const placed = new Map();
  const companiesOut = [];
  const platoonsOut = [];
  const put = (n, across, depth, echelon, level, kind, companyId, platoonId) => {
    placed.set(n.id, { across, depth, echelon, level, kind, companyId: companyId ?? null, platoonId: platoonId ?? null });
  };

  // Взвод: возвращает { items, left, right } в координатах от правого края (across уменьшается влево).
  const layoutPlatoon = (pl, companyId) => {
    const squads = (pl.children || []).filter((c) => subtreeHasPersonnel(c));
    const items = [];
    const two = isTwoEchelons("platoon", templates) && squads.length >= 3;
    if (!squads.length) {
      // Взвод — сам отряд (например, танковый): одна позиция.
      const leaves = [];
      const collect = (n) => { if ((Number(n.personnel?.current) || 0) > 0) leaves.push(n); for (const k of n.children || []) collect(k); };
      collect(pl);
      leaves.forEach((n, i) => items.push({ node: n, across: -i * inPlatoonStep, depth: 0, echelon: 1, kind: "squad", platoonId: pl.id }));
    } else {
      const forward = two ? squads.slice(0, squads.length - 1) : squads;
      forward.forEach((sq, i) => items.push({ node: sq, across: -i * inPlatoonStep, depth: 0, echelon: 1, kind: "squad", platoonId: pl.id }));
      if (two) {
        const rear = squads.slice(squads.length - 1);
        const mid = -((forward.length - 1) / 2) * inPlatoonStep;
        rear.forEach((sq, j) => items.push({ node: sq, across: mid - j * inPlatoonStep, depth: P.platoonSecondLineDepthM, echelon: 2, kind: "squad", platoonId: pl.id }));
      }
    }
    if ((Number(pl.personnel?.current) || 0) > 0 && squads.length) {
      // Управление взвода — за центром своих отделений, в пределах глубины взвода.
      const f0 = items.filter((x) => x.depth === 0);
      const c0 = (Math.max(...f0.map((x) => x.across)) + Math.min(...f0.map((x) => x.across))) / 2;
      const maxD = Math.max(...items.map((x) => x.depth));
      items.push({ node: pl, across: c0, depth: Math.min(maxD + 60, N.platoon.depthMaxM), echelon: 1, kind: "platoon_hq", platoonId: pl.id });
    }
    const fwd = items.filter((x) => x.depth === 0);
    const right = Math.max(...fwd.map((x) => x.across)) + sqF / 2;
    const left = Math.min(...fwd.map((x) => x.across)) - sqF / 2;
    return { items, right, left, id: pl.id, companyId };
  };

  const layoutCompany = (co) => {
    const kids = (co.children || []).filter(subtreeHasPersonnel);
    const pls = kids.filter((c) => c.echelon === "platoon" && MANEUVER.has(c.role));
    const hqs = kids.filter((c) => !pls.includes(c));
    const items = [];
    if ((Number(co.personnel?.current) || 0) > 0) items.push({ node: co, across: 0, depth: 0, echelon: 1, kind: "squad", platoonId: null });
    const blocks = pls.map((pl) => layoutPlatoon(pl, co.id));
    const two = isTwoEchelons("company", templates) && blocks.length >= 3;
    const forward = two ? blocks.slice(0, blocks.length - 1) : blocks;
    const rear = two ? blocks.slice(blocks.length - 1) : [];
    let cursor = 0; // правый край следующего взвода
    let fwdRight = null;
    let fwdLeft = null;
    forward.forEach((b, i) => {
      const shift = cursor - b.right;
      b.items.forEach((it) => items.push({ ...it, across: it.across + shift }));
      if (fwdRight === null) fwdRight = cursor;
      fwdLeft = b.left + shift;
      cursor = fwdLeft - P.intervalBetweenPlatoonsM;
    });
    if (fwdRight === null) { fwdRight = sqF / 2; fwdLeft = -sqF / 2; }
    const center = (fwdRight + fwdLeft) / 2;
    rear.forEach((b) => {
      // Второй эшелон роты — за промежутком между передовыми взводами, ближе к центру роты.
      const bc = (b.right + b.left) / 2;
      b.items.forEach((it) => items.push({ ...it, across: it.across + (center - bc), depth: it.depth + P.companySecondEchelonDepthM, echelon: 2, rearPlatoon: true }));
    });
    // КСП роты — за центром передовых взводов.
    const hqLeaves = [];
    for (const h of hqs) {
      const collect = (n) => { if ((Number(n.personnel?.current) || 0) > 0) hqLeaves.push(n); for (const k of n.children || []) collect(k); };
      collect(h);
    }
    hqLeaves.forEach((n, i) => items.push({ node: n, across: center + (i - (hqLeaves.length - 1) / 2) * DEPLOY_DATA.support.lateralStepM, depth: P.companyCpDepthM, echelon: 1, kind: "cp", platoonId: null }));
    items.forEach((it) => { it.companyId = co.id; });
    return { id: co.id, items, right: fwdRight, left: fwdLeft, blocks: blocks.map((b) => b.id) };
  };

  const support = [];
  const root = structure.root;
  const kids = (root.children || []).filter(subtreeHasPersonnel);
  const companies = kids.filter(isManeuverCompany);
  if (companies.length) {
    const blocks = companies.map(layoutCompany);
    const two = isTwoEchelons("battalion", templates) && blocks.length >= 3;
    const forward = two ? blocks.slice(0, blocks.length - 1) : blocks;
    const rear = two ? blocks.slice(blocks.length - 1) : [];
    let cursor = 0;
    let fwdRight = null;
    let fwdLeft = null;
    forward.forEach((b) => {
      const shift = cursor - b.right;
      b.items.forEach((it) => placed.set(it.node.id, { across: it.across + shift, depth: it.depth, echelon: it.echelon, level: it.kind === "cp" ? "company" : "platoon", kind: it.kind, companyId: it.companyId, platoonId: it.platoonId }));
      if (fwdRight === null) fwdRight = cursor;
      fwdLeft = b.left + shift;
      cursor = fwdLeft - P.intervalBetweenCompaniesM;
      companiesOut.push({ id: b.id, echelon: 1 });
    });
    const center = ((fwdRight ?? 0) + (fwdLeft ?? 0)) / 2;
    // Второй эшелон роты передней линии сдвигаем к центру батальона, чтобы между ротами сохранялся интервал.
    const rearShift = new Map();
    (forward.length === 2 ? forward : []).forEach((b) => {
      const items = b.items.filter((it) => it.rearPlatoon);
      if (!items.length) return;
      const xs = items.map((it) => placed.get(it.node.id).across);
      const c = (Math.max(...xs) + Math.min(...xs)) / 2;
      const half = (Math.max(...xs) - Math.min(...xs)) / 2;
      const sign = c > center ? 1 : -1;
      const target = center + sign * (half + P.intervalBetweenCompaniesM / 2);
      rearShift.set(b.id, target - c);
    });
    if (forward.length >= 3) {
      const centers = forward.map((b) => {
        const xs = b.items.filter((it) => !it.rearPlatoon && it.kind === "squad" && it.depth === 0).map((it) => placed.get(it.node.id).across);
        return { b, c: xs.length ? (Math.max(...xs) + Math.min(...xs)) / 2 : 0 };
      });
      for (const { b, c } of centers) {
        if (Math.abs(c - center) < 1) continue;
        const items = b.items.filter((it) => it.rearPlatoon);
        if (!items.length) continue;
        const dir = c > center ? -1 : 1;
        for (const it of items) placed.get(it.node.id).across += dir * P.intervalBetweenCompaniesM;
      }
    }
    for (const b of forward) {
      const sh = rearShift.get(b.id);
      if (sh === undefined) continue;
      for (const it of b.items) if (it.rearPlatoon) placed.get(it.node.id).across += sh;
    }
    rear.forEach((b) => {
      const bc = (b.right + b.left) / 2;
      b.items.forEach((it) => placed.set(it.node.id, { across: it.across + (center - bc), depth: it.depth + P.battalionSecondEchelonDepthM, echelon: Math.max(2, it.echelon), level: it.kind === "cp" ? "company" : "platoon", kind: it.kind, companyId: it.companyId, platoonId: it.platoonId }));
      companiesOut.push({ id: b.id, echelon: 2 });
    });
    for (const c of kids) if (!companies.includes(c)) support.push(c);
    if ((Number(root.personnel?.current) || 0) > 0) support.unshift(root);
    // Центрировать: середина фронта батальона в 0.
    for (const v of placed.values()) v.across -= center;
    var bnRight = (fwdRight ?? 0) - center;
    var bnLeft = (fwdLeft ?? 0) - center;
  } else {
    const b = root.echelon === "platoon" ? null : layoutCompany(root);
    if (b) {
      const center = (b.right + b.left) / 2;
      b.items.forEach((it) => placed.set(it.node.id, { across: it.across - center, depth: it.depth, echelon: it.echelon, level: "platoon", kind: it.kind, companyId: it.companyId, platoonId: it.platoonId }));
    } else {
      const pb = layoutPlatoon(root, null);
      const center = (pb.right + pb.left) / 2;
      pb.items.forEach((it) => placed.set(it.node.id, { across: it.across - center, depth: it.depth, echelon: it.echelon, level: "platoon", kind: it.kind, companyId: null, platoonId: it.platoonId }));
    }
  }

  // Обеспечение — за последним эшелоном, в пределах глубины батальона.
  let combatMax = 0;
  for (const v of placed.values()) if (v.kind === "squad" && v.depth > combatMax) combatMax = v.depth;
  const rows = new Map();
  for (const c of support) {
    const extra = DEPLOY_DATA.support.depthBehindLastEchelonM[c.role] ?? DEPLOY_DATA.support.defaultDepthBehindLastEchelonM;
    if (!rows.has(extra)) rows.set(extra, []);
    rows.get(extra).push(c);
  }
  const bnDepthMax = N.battalion.depthMaxM;
  for (const [extra, list] of rows) {
    list.forEach((c, i) => {
      const base = (i - (list.length - 1) / 2) * DEPLOY_DATA.support.lateralStepM * 2;
      const leaves = [];
      const collect = (n) => { if ((Number(n.personnel?.current) || 0) > 0) leaves.push(n); for (const k of n.children || []) collect(k); };
      collect(c);
      leaves.forEach((n, j) => placed.set(n.id, {
        across: base + (j - (leaves.length - 1) / 2) * DEPLOY_DATA.support.lateralStepM,
        depth: Math.min(combatMax + extra, bnDepthMax),
        echelon: 3, level: "support", kind: "support", companyId: null, platoonId: null,
      }));
    });
  }
  adjustIntervals(placed, structure);
  return placed;
}

// ---------------------------------------------------------------------------
// Применение к сценарию
// ---------------------------------------------------------------------------

function structureFor(setup, side, getStructure) {
  return getStructure(setup.sides[side].structureId, setup);
}

function moveUnit(u, pos) {
  const old = { lat: u.position.lat, lon: u.position.lon };
  const dEast = distanceMeters(old, { lat: old.lat, lon: pos.lon }) * (pos.lon >= old.lon ? 1 : -1);
  const dNorth = distanceMeters(old, { lat: pos.lat, lon: old.lon }) * (pos.lat >= old.lat ? 1 : -1);
  for (const s of u.soldiers || []) {
    if (!s) continue;
    const sp = s.position && Number.isFinite(s.position.lat) ? s.position : (Number.isFinite(s.lat) && Number.isFinite(s.lon) ? { lat: s.lat, lon: s.lon } : null);
    if (!sp) continue;
    const np = describePosition(bearingOffsetMeters(bearingOffsetMeters(sp, 90, dEast), 0, dNorth));
    const npos = { lat: r6(np.lat), lon: r6(np.lon) };
    if (s.position && typeof s.position === "object") s.position = { ...s.position, ...npos, ...(s.position.mgrs !== undefined ? { mgrs: np.mgrs } : {}) };
    if (Number.isFinite(s.lat) && Number.isFinite(s.lon)) { s.lat = npos.lat; s.lon = npos.lon; }
    if (s.mgrs !== undefined) s.mgrs = np.mgrs;
  }
  const desc = describePosition(pos);
  u.position = { lat: r6(desc.lat), lon: r6(desc.lon) };
  u.mgrs = desc.mgrs;
  if (u.eastingM !== undefined) u.eastingM = r1(desc.utm.eastingM);
  if (u.northingM !== undefined) u.northingM = r1(desc.utm.northingM);
}

/**
 * Расставить силы обеих сторон по шаблонам и применить ручные перемещения из setup.deployment.
 * scenario изменяется на месте и возвращается. getStructure(id, setup) — поиск штата.
 */
export function applyDeploymentToScenario(scenario, getStructure) {
  const setup = scenario.setup;
  const deployment = { schema: SANDBOX_DEPLOYMENT_SCHEMA, sides: {} };
  for (const side of SIDES) {
    const frame = deploymentFrame(scenario, side);
    const templates = resolveSideTemplates(setup, side);
    const structure = structureFor(setup, side, getStructure);
    const units = scenario.units.filter((u) => u.side === side);
    const echelonByUnit = {};
    const placeWith = (placed) => {
      for (const u of units) {
        const p = placed.get(u.structureNodeId);
        if (!p) continue;
        moveUnit(u, toLatLonRight(frame, p.across, frame.distanceFromContactAxisM + p.depth));
        echelonByUnit[u.id] = { echelon: p.echelon, level: p.level };
      }
    };
    const search = searchPlacement(scenario, side, structure, templates, placeWith);
    const manual = setup.deployment?.[side]?.positions || {};
    const rejected = [];
    for (const [unitId, pos] of Object.entries(manual)) {
      const u = units.find((x) => x.id === unitId);
      if (!u) { rejected.push({ unitId, reasonRu: "Отряд не найден на этой стороне." }); continue; }
      const chk = zoneContains(scenario, side, pos);
      if (!chk.inside) { rejected.push({ unitId, reasonRu: "Позиция вне зоны развёртывания стороны." }); continue; }
      moveUnit(u, pos);
    }
    deployment.sides[side] = {
      templates: { battalion: templates.battalion, company: templates.company, platoon: templates.platoon },
      templateSource: templates.source,
      posture: templates.posture,
      distanceFromContactAxisM: frame.distanceFromContactAxisM,
      zone: deploymentZone(scenario, side),
      echelonByUnit,
      rejectedManualMoves: rejected,
      placementParams: search.params,
      candidatesTried: search.tried,
    };
  }
  scenario.units = [...scenario.units.filter((u) => u.side === "zsu"), ...scenario.units.filter((u) => u.side === "rf")];
  scenario.forces.zsu.units = scenario.units.filter((u) => u.side === "zsu");
  scenario.forces.rf.units = scenario.units.filter((u) => u.side === "rf");
  scenario.deployment = deployment;
  return scenario;
}

// ---------------------------------------------------------------------------
// Фаза развёртывания для UI
// ---------------------------------------------------------------------------

/**
 * Создать фазу развёртывания из сценария (buildSandboxScenario).
 * Возвращает объект фазы; сценарий внутри не меняется до commitDeployment.
 */
export function createDeploymentPhase(scenario) {
  if (!scenario || !scenario.setup) throw new TypeError("createDeploymentPhase: ожидается сценарий Полигона.");
  const phase = {
    schema: SANDBOX_DEPLOYMENT_SCHEMA,
    scenario: clone(scenario),
    setup: clone(scenario.setup),
    zones: { zsu: deploymentZone(scenario, "zsu"), rf: deploymentZone(scenario, "rf") },
    manualMoves: { zsu: clone(scenario.setup.deployment?.zsu?.positions || {}), rf: clone(scenario.setup.deployment?.rf?.positions || {}) },
  };
  return phase;
}

function findUnit(phase, unitId) {
  return phase.scenario.units.find((u) => u.id === unitId) || null;
}

/**
 * Проверка ручного перемещения (вызывается при перетаскивании). Ничего не меняет.
 * side — сторона, которая двигает; чужой отряд двигать нельзя.
 * → { ok, reasonRu, unitId, side, position, local: { acrossM, depthM } | null }
 */
export function validateDeploymentMove(phase, side, unitId, position) {
  const fail = (reasonRu) => ({ ok: false, reasonRu, unitId, side, position: position ?? null, local: null, warnings: [], normViolations: [] });
  if (!SIDES.includes(side)) return fail("Неизвестная сторона.");
  const u = findUnit(phase, unitId);
  if (!u) return fail("Отряд не найден.");
  if (u.side !== side) return fail("Можно перемещать только свои отряды.");
  if (!position || !Number.isFinite(position.lat) || !Number.isFinite(position.lon)) return fail("Нужна позиция { lat, lon }.");
  const chk = zoneContains(phase.scenario, side, position);
  const local = { acrossM: r1(chk.local.acrossM), depthM: r1(chk.local.depthM) };
  if (!chk.inside) return { ok: false, reasonRu: "Позиция вне зоны развёртывания стороны.", unitId, side, position: { lat: position.lat, lon: position.lon }, local, warnings: [], normViolations: [] };
  const norms = checkDeploymentNorms(phase, side, unitId, position);
  return { ok: true, reasonRu: null, unitId, side, position: { lat: r6(position.lat), lon: r6(position.lon) }, local, warnings: norms.warnings, normViolations: norms.violations };
}

/**
 * Ручное перемещение. Возвращает { ok, reasonRu, phase, check }; при отказе phase — исходная.
 */
export function moveDeploymentUnit(phase, side, unitId, position) {
  const check = validateDeploymentMove(phase, side, unitId, position);
  if (!check.ok) return { ok: false, reasonRu: check.reasonRu, phase, check };
  const next = clone(phase);
  const u = next.scenario.units.find((x) => x.id === unitId);
  moveUnit(u, check.position);
  next.manualMoves[side][unitId] = { lat: check.position.lat, lon: check.position.lon };
  return { ok: true, reasonRu: null, phase: next, check };
}

/**
 * Выбрать шаблон стороны на уровне level. Ручные перемещения этой стороны сбрасываются.
 * Возвращает новую фазу.
 */
export function setDeploymentTemplate(phase, side, level, templateId) {
  if (!SIDES.includes(side)) throw new RangeError("Неизвестная сторона: " + side);
  if (!DEPLOYMENT_LEVELS.includes(level)) throw new RangeError("Уровень: battalion | company | platoon.");
  if (!templateDef(level, templateId)) throw new RangeError("Неизвестный шаблон " + templateId + " для уровня " + level);
  const next = clone(phase);
  if (!next.setup.deployment) next.setup.deployment = {};
  if (!next.setup.deployment[side]) next.setup.deployment[side] = {};
  if (!next.setup.deployment[side].templates) next.setup.deployment[side].templates = {};
  next.setup.deployment[side].templates[level] = templateId;
  next.manualMoves[side] = {};
  delete next.setup.deployment[side].positions;
  next.setup.deployment[side].positions = {};
  // Перестроить сторону по шаблонам: вернуть автоматические позиции из исходного сценария нельзя,
  // поэтому пересчитываем только эту сторону.
  const setup = next.setup;
  const frame = deploymentFrame({ ...next.scenario, setup }, side);
  const templates = resolveSideTemplates(setup, side);
  const structure = lookupStructure(setup.sides[side].structureId, setup);
  const placeWith = (placed) => {
    for (const u of next.scenario.units) {
      if (u.side !== side) continue;
      const p = placed.get(u.structureNodeId);
      if (p) moveUnit(u, toLatLonRight(frame, p.across, frame.distanceFromContactAxisM + p.depth));
    }
  };
  searchPlacement(next.scenario, side, structure, templates, placeWith);
  next.scenario.setup = clone(setup);
  return next;
}

/**
 * Представление развёртывания для одной стороны: своя зона, свои отряды, свои шаблоны.
 * О противнике — только сторона размещения и расстояние его первой линии от оси; ни отрядов, ни зоны с содержимым.
 */
export function getDeploymentView(phase, side) {
  if (!SIDES.includes(side)) throw new RangeError("Неизвестная сторона: " + side);
  const sc = phase.scenario;
  const frame = deploymentFrame(sc, side);
  const units = sc.units.filter((u) => u.side === side).map((u) => {
    const l = toLocal(frame, u.position);
    return {
      id: u.id,
      name: u.name,
      shortName: u.shortName,
      echelon: u.echelon,
      structureRole: u.structureRole,
      structureNodeId: u.structureNodeId,
      parentNodeId: u.parentNodeId,
      personnelCount: u.personnelCount,
      position: { lat: u.position.lat, lon: u.position.lon },
      mgrs: u.mgrs,
      local: { acrossM: r1(l.acrossM), depthM: r1(l.depthM) },
      deploymentEchelon: sc.deployment?.sides?.[side]?.echelonByUnit?.[u.id]?.echelon ?? null,
      manuallyMoved: Boolean(phase.manualMoves?.[side]?.[unitIdOf(u)]),
    };
  });
  const t = resolveSideTemplates(phase.setup, side);
  const enemy = other(side);
  return {
    side,
    zone: deploymentZone(sc, side),
    units,
    templates: { battalion: t.battalion, company: t.company, platoon: t.platoon },
    posture: t.posture,
    availableTemplates: listDeploymentTemplates(),
    norms: (() => { const n = evaluateDeploymentNorms(sc, side); return { ok: n.ok, violations: n.violations, observation: n.checks.observation, cover: n.checks.cover }; })(),
    contactAxis: { center: clone(sc.location.center), axisBearingDeg: sc.location.axisBearingDeg },
    enemy: {
      side: enemy,
      deploySide: phase.setup.sides[enemy].deploySide,
      distanceFromContactAxisM: Number.isFinite(phase.setup.sides[enemy].distanceFromContactAxisM)
        ? phase.setup.sides[enemy].distanceFromContactAxisM
        : defaultDistanceFromContactAxisM(),
    },
  };
}
function unitIdOf(u) { return u.id; }

/**
 * Завершить развёртывание: настройка с ручными перемещениями и сценарий с итоговыми позициями.
 * → { setup, scenario }
 */
export function commitDeployment(phase) {
  const setup = clone(phase.setup);
  if (!setup.deployment) setup.deployment = {};
  for (const side of SIDES) {
    const pos = phase.manualMoves?.[side] || {};
    if (!setup.deployment[side]) setup.deployment[side] = {};
    if (Object.keys(pos).length) setup.deployment[side].positions = clone(pos);
    else delete setup.deployment[side].positions;
    if (!Object.keys(setup.deployment[side]).length) delete setup.deployment[side];
  }
  if (!Object.keys(setup.deployment).length) delete setup.deployment;
  const scenario = clone(phase.scenario);
  scenario.setup = clone(setup);
  scenario.forces.zsu.units = scenario.units.filter((u) => u.side === "zsu");
  scenario.forces.rf.units = scenario.units.filter((u) => u.side === "rf");
  return { setup, scenario };
}

// ---------------------------------------------------------------------------
// Нормы, наблюдение и огневая связь
// ---------------------------------------------------------------------------

let losProvider = null;
let losCalls = 0;
const losCache = new Map();
const LOS_CACHE_LIMIT = 20000;
let defaultElev = null;

/**
 * Поставщик LOS для развёртывания: fn(observerPos, targetPos) → boolean.
 * null — реальная местность (модель рельефа по умолчанию + computeLineOfSight).
 */
export function setDeploymentLosProvider(fn) {
  if (fn !== null && fn !== undefined && typeof fn !== "function") throw new TypeError("setDeploymentLosProvider: ожидается функция или null.");
  losProvider = fn || null;
  losCache.clear();
}

export function getDeploymentLosStats() {
  return { calls: losCalls, cached: losCache.size };
}

function realLos(a, b) {
  if (!defaultElev) defaultElev = elevationAt;
  const res = computeLineOfSight({
    observer: a,
    target: b,
    terrain: { elevationAt: (x, y) => defaultElev(x, y) },
    observerGroundM: defaultElev(a),
    targetGroundM: defaultElev(b),
    observerStance: "prone",
    targetStance: "prone",
  });
  return Boolean(res.hasLOS);
}

function posKey(p) {
  const q = DEPLOY_DATA.placement.search.losCachePrecisionM;
  return p.lat.toFixed(6) + "," + p.lon.toFixed(6) + "/" + q;
}

/** Взаимное наблюдение: LOS в обе стороны, с кэшем. */
export function mutualObservation(a, b) {
  const ka = posKey(a), kb = posKey(b);
  const key = (losProvider ? "p|" : "r|") + (ka < kb ? ka + "|" + kb : kb + "|" + ka);
  if (losCache.has(key)) return losCache.get(key);
  const fn = losProvider || realLos;
  losCalls += 1;
  let ok = false;
  try { ok = Boolean(fn(a, b)) && Boolean(fn(b, a)); } catch { ok = false; }
  if (losCache.size >= LOS_CACHE_LIMIT) losCache.clear();
  losCache.set(key, ok);
  return ok;
}

function effectiveRangeOf(unit) {
  let best = 0;
  for (const w of unit.weapons || []) {
    if (!(Number(w.count) > 0)) continue;
    const prof = OVT.weapons[w.combatProfileId] || OVT.weapons[w.id];
    if (prof && Number.isFinite(prof.effectiveRangeM)) best = Math.max(best, prof.effectiveRangeM);
  }
  return best;
}

const SQUAD_ECHELONS = new Set(["squad", "platoon", "fireteam", "section"]);

function isSquadUnit(u, units = null) {
  if (!(u.structureRole && MANEUVER.has(u.structureRole) && SQUAD_ECHELONS.has(u.echelon))) return false;
  // Управление взвода (сам взвод с отделениями) — не позиция отделения.
  if (u.echelon === "platoon" && units && units.some((x) => x.parentNodeId === u.structureNodeId && x.echelon === "squad")) return false;
  return true;
}

/**
 * Проверка норм развёртывания стороны по текущим позициям.
 * units — отряды стороны с полями structureNodeId, echelon, structureRole, position, weapons.
 * meta — echelonByUnit из scenario.deployment (необязательно).
 * → { ok, violations: [{ code, unitIds, valueM?, limitM?, reasonRu }], checks: { observation: [...], cover: [...] } }
 */
export function evaluateDeploymentNorms(scenario, side, unitsOverride = null) {
  const frame = deploymentFrame(scenario, side);
  const N = DEPLOY_DATA.norms;
  const units = (unitsOverride || scenario.units.filter((u) => u.side === side));
  const structure = lookupStructure(scenario.setup.sides[side].structureId, scenario.setup);
  const parentOf = new Map();
  const nodeOf = new Map();
  walkNodes(structure.root, (n, parent) => { nodeOf.set(n.id, n); if (parent) parentOf.set(n.id, parent.id); });
  const ancestorAt = (nodeId, echelons) => {
    let cur = nodeId;
    while (cur) {
      const n = nodeOf.get(cur);
      if (n && echelons.includes(n.echelon)) return cur;
      cur = parentOf.get(cur);
    }
    return null;
  };
  const loc = new Map();
  for (const u of units) loc.set(u.id, toLocalRight(frame, u.position));
  const squads = units.filter((u) => isSquadUnit(u, units));
  const violations = [];
  const observation = [];
  const cover = [];
  const add = (code, unitIds, reasonRu, valueM, limitM) => violations.push({ code, unitIds, reasonRu, ...(valueM !== undefined ? { valueM: r1(valueM) } : {}), ...(limitM !== undefined ? { limitM } : {}) });
  if (!squads.length) return { ok: true, violations, checks: { observation, cover } };

  const frontDepth = Math.min(...squads.map((u) => loc.get(u.id).depthM));
  const rights = squads.map((u) => loc.get(u.id).rightM);
  const bnFront = Math.max(...rights) - Math.min(...rights) + N.squad.frontageMinM;
  if (bnFront > N.battalion.frontageMaxM + 1) add("battalion_frontage", squads.map((u) => u.id), "Фронт батальона " + Math.round(bnFront) + " м больше " + N.battalion.frontageMaxM + " м.", bnFront, N.battalion.frontageMaxM);
  for (const u of units) {
    const d = loc.get(u.id).depthM - frontDepth;
    if (d > N.battalion.depthMaxM + 1) add("battalion_depth", [u.id], (u.shortName || u.id) + ": глубина " + Math.round(d) + " м от передовых отделений больше " + N.battalion.depthMaxM + " м.", d, N.battalion.depthMaxM);
  }

  // Группы: роты и взводы.
  const byCompany = new Map();
  const byPlatoon = new Map();
  for (const u of squads) {
    const co = ancestorAt(u.structureNodeId, ["company", "battery"]);
    const pl = u.echelon === "platoon" ? u.structureNodeId : ancestorAt(u.structureNodeId, ["platoon"]);
    if (co) { if (!byCompany.has(co)) byCompany.set(co, []); byCompany.get(co).push(u); }
    if (pl) { if (!byPlatoon.has(pl)) byPlatoon.set(pl, []); byPlatoon.get(pl).push(u); }
  }
  const span = (list) => Math.max(...list.map((u) => loc.get(u.id).rightM)) - Math.min(...list.map((u) => loc.get(u.id).rightM));

  for (const [pl, list] of byPlatoon) {
    const f = span(list) + N.squad.frontageMinM;
    if (list.length > 1 && f < N.platoon.frontageMinM - 1) add("platoon_frontage_min", list.map((u) => u.id), "Взвод " + pl + ": фронт " + Math.round(f) + " м меньше " + N.platoon.frontageMinM + " м.", f, N.platoon.frontageMinM);
    if (f > N.platoon.frontageMaxM + 1) add("platoon_frontage_max", list.map((u) => u.id), "Взвод " + pl + ": фронт " + Math.round(f) + " м больше " + N.platoon.frontageMaxM + " м.", f, N.platoon.frontageMaxM);
    const depths = list.map((u) => loc.get(u.id).depthM);
    const dep = Math.max(...depths) - Math.min(...depths);
    if (dep > N.platoon.depthMaxM + 1) add("platoon_depth", list.map((u) => u.id), "Взвод " + pl + ": глубина " + Math.round(dep) + " м больше " + N.platoon.depthMaxM + " м.", dep, N.platoon.depthMaxM);
    // Интервал между отделениями одного взвода в одной линии.
    const sorted = [...list].sort((a, b) => loc.get(b.id).rightM - loc.get(a.id).rightM);
    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i], b = sorted[i + 1];
      if (Math.abs(loc.get(a.id).depthM - loc.get(b.id).depthM) > 1) continue;
      const gap = loc.get(a.id).rightM - loc.get(b.id).rightM - N.squad.frontageMinM;
      if (gap < N.squad.intervalInPlatoonM - 1) add("squad_interval", [a.id, b.id], "Отделения " + (a.shortName || a.id) + " и " + (b.shortName || b.id) + " одного взвода: интервал " + Math.round(gap) + " м меньше " + N.squad.intervalInPlatoonM + " м.", gap, N.squad.intervalInPlatoonM);
    }
  }

  for (const [co, list] of byCompany) {
    const f = span(list) + N.squad.frontageMinM;
    if (f > N.company.frontageMaxM + 1) add("company_frontage", list.map((u) => u.id), "Рота " + co + ": фронт " + Math.round(f) + " м больше " + N.company.frontageMaxM + " м.", f, N.company.frontageMaxM);
    const depths = list.map((u) => loc.get(u.id).depthM);
    const dep = Math.max(...depths) - Math.min(...depths);
    if (dep > N.company.depthMaxM + 1) add("company_depth", list.map((u) => u.id), "Рота " + co + ": глубина " + Math.round(dep) + " м больше " + N.company.depthMaxM + " м.", dep, N.company.depthMaxM);
    const coFront = Math.min(...depths);
    const fwd = list.filter((u) => loc.get(u.id).depthM <= coFront + 1);
    for (const cp of units.filter((u) => ancestorAt(u.structureNodeId, ["company", "battery"]) === co && (u.structureRole === "hq" || u.isHq))) {
      const d = Math.min(...fwd.map((s) => distanceMeters(cp.position, s.position)));
      if (d > N.company.cpMaxDistanceM + 1) add("company_cp", [cp.id], "КСП роты " + co + " в " + Math.round(d) + " м от передовых отделений, больше " + N.company.cpMaxDistanceM + " м.", d, N.company.cpMaxDistanceM);
    }
  }

  // Интервалы между отделениями разных взводов одной линии и взаимное наблюдение соседей по фронту.
  const lineKey = (u) => Math.round(loc.get(u.id).depthM / 25);
  const lines = new Map();
  for (const u of squads) {
    const k = lineKey(u);
    if (!lines.has(k)) lines.set(k, []);
    lines.get(k).push(u);
  }
  for (const list of lines.values()) {
    const sorted = [...list].sort((a, b) => loc.get(b.id).rightM - loc.get(a.id).rightM);
    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i], b = sorted[i + 1];
      const plA = a.echelon === "platoon" ? a.structureNodeId : ancestorAt(a.structureNodeId, ["platoon"]);
      const plB = b.echelon === "platoon" ? b.structureNodeId : ancestorAt(b.structureNodeId, ["platoon"]);
      const gap = loc.get(a.id).rightM - loc.get(b.id).rightM - N.squad.frontageMinM;
      if (plA !== plB) {
        if (gap < N.platoon.intervalBetweenPlatoonsMinM - 1) add("platoon_interval_min", [a.id, b.id], "Соседние отделения разных взводов: интервал " + Math.round(gap) + " м меньше " + N.platoon.intervalBetweenPlatoonsMinM + " м.", gap, N.platoon.intervalBetweenPlatoonsMinM);
        if (gap > N.platoon.intervalBetweenPlatoonsMaxM + 1) add("platoon_interval_max", [a.id, b.id], "Соседние отделения разных взводов: интервал " + Math.round(gap) + " м больше " + N.platoon.intervalBetweenPlatoonsMaxM + " м.", gap, N.platoon.intervalBetweenPlatoonsMaxM);
      }
      const seen = mutualObservation(a.position, b.position);
      observation.push({ a: a.id, b: b.id, ok: seen });
      if (!seen) add("observation", [a.id, b.id], "Соседние отделения " + (a.shortName || a.id) + " и " + (b.shortName || b.id) + " не видят друг друга.");
    }
  }

  // Вторая линия: видит и достаёт огнём поддерживаемые отделения первой линии.
  for (const u of squads) {
    const du = loc.get(u.id).depthM;
    if (du <= frontDepth + 50) continue;
    const pl = u.echelon === "platoon" ? u.structureNodeId : ancestorAt(u.structureNodeId, ["platoon"]);
    const co = ancestorAt(u.structureNodeId, ["company", "battery"]);
    let supported = squads.filter((s) => s.id !== u.id && loc.get(s.id).depthM < du - 50 && (s.echelon === "platoon" ? s.structureNodeId : ancestorAt(s.structureNodeId, ["platoon"])) === pl);
    if (!supported.length) supported = squads.filter((s) => s.id !== u.id && loc.get(s.id).depthM < du - 50 && ancestorAt(s.structureNodeId, ["company", "battery"]) === co);
    if (!supported.length) supported = squads.filter((s) => s.id !== u.id && loc.get(s.id).depthM <= frontDepth + 50);
    const range = effectiveRangeOf(u);
    let seenAny = false;
    let coverAny = false;
    for (const s of supported) {
      const seen = mutualObservation(u.position, s.position);
      const d = distanceMeters(u.position, s.position);
      if (seen) seenAny = true;
      if (seen && d <= range) coverAny = true;
    }
    cover.push({ unitId: u.id, observes: seenAny, covers: coverAny, effectiveRangeM: range });
    if (!seenAny) add("second_line_observation", [u.id], (u.shortName || u.id) + " во второй линии не видит первую линию.");
    else if (!coverAny) add("second_line_cover", [u.id], (u.shortName || u.id) + " во второй линии не достаёт первую линию огнём (дальность основного вооружения " + range + " м).");
  }
  return { ok: violations.length === 0, violations, checks: { observation, cover } };
}

function walkNodes(n, fn, parent = null) {
  fn(n, parent);
  for (const c of n.children || []) walkNodes(c, fn, n);
}

/**
 * Подогнать интервалы между соседними позициями разных взводов в одной линии:
 * если интервал больше нормы, внешняя группа (взвод второй линии роты) сдвигается к центру.
 */
function adjustIntervals(placed, structure) {
  const N = DEPLOY_DATA.norms;
  const parentOf = new Map();
  const nodeOf = new Map();
  walkNodes(structure.root, (n, p) => { nodeOf.set(n.id, n); if (p) parentOf.set(n.id, p.id); });
  const anc = (id, echs) => { let c = id; while (c) { const n = nodeOf.get(c); if (n && echs.includes(n.echelon)) return c; c = parentOf.get(c); } return null; };
  const isSq = (id) => {
    const n = nodeOf.get(id);
    if (!n || !MANEUVER.has(n.role) || !SQUAD_ECHELONS.has(n.echelon)) return false;
    if (n.echelon === "platoon" && (n.children || []).some((c) => c.echelon === "squad")) return false;
    return true;
  };
  for (let iter = 0; iter < 6; iter++) {
    let changed = false;
    const lines = new Map();
    for (const [id, p] of placed) {
      if (!isSq(id) || p.kind !== "squad") continue;
      const k = Math.round(p.depth / 25);
      if (!lines.has(k)) lines.set(k, []);
      lines.get(k).push(id);
    }
    for (const ids of lines.values()) {
      ids.sort((a, b) => placed.get(b).across - placed.get(a).across);
      for (let i = 0; i < ids.length - 1; i++) {
        const a = ids[i], b = ids[i + 1];
        const pa = placed.get(a), pb = placed.get(b);
        const plA = anc(a, ["platoon"]) ?? a, plB = anc(b, ["platoon"]) ?? b;
        if (plA === plB) continue;
        const gap = pa.across - pb.across - N.squad.frontageMinM;
        if (gap <= N.platoon.intervalBetweenPlatoonsMaxM + 0.5) continue;
        const excess = gap - N.platoon.intervalBetweenPlatoonsMaxM;
        // Сдвигаем группу второй линии (echelon 2 на уровне роты) к соседу.
        const moveGroup = (anchorId, dir) => {
          const p0 = placed.get(anchorId);
          const pl = anc(anchorId, ["platoon"]) ?? anchorId;
          for (const [id, p] of placed) {
            if ((anc(id, ["platoon"]) ?? id) === pl && Math.abs(p.depth - p0.depth) < 400 && p.kind !== "support") p.across += dir * excess;
          }
        };
        if (pa.echelon >= 2 && Math.abs(pa.across) >= Math.abs(pb.across)) moveGroup(a, -1);
        else if (pb.echelon >= 2) moveGroup(b, 1);
        else if (pa.echelon >= 2) moveGroup(a, -1);
        else continue;
        changed = true;
      }
    }
    if (!changed) break;
  }
}

/**
 * Предупреждения о нарушении норм при ручном перемещении. Ничего не меняет и не отклоняет.
 * → { warnings: [reasonRu], violations: [...] }
 */
export function checkDeploymentNorms(phase, side, unitId, position) {
  if (!SIDES.includes(side)) return { warnings: [], violations: [] };
  const units = phase.scenario.units.filter((u) => u.side === side).map((u) => (u.id === unitId && position && Number.isFinite(position.lat)
    ? { ...u, position: { lat: position.lat, lon: position.lon } }
    : u));
  const res = evaluateDeploymentNorms(phase.scenario, side, units);
  const mine = res.violations.filter((v) => v.unitIds.includes(unitId));
  return { warnings: mine.map((v) => v.reasonRu), violations: mine };
}

function candidateParams() {
  const P = DEPLOY_DATA.placement;
  const N = DEPLOY_DATA.norms;
  const S = P.search;
  const base = {
    squadFrontageM: P.squadFrontageM,
    intervalBetweenPlatoonsM: P.intervalBetweenPlatoonsM,
    intervalBetweenCompaniesM: P.intervalBetweenCompaniesM,
    platoonSecondLineDepthM: P.platoonSecondLineDepthM,
    companySecondEchelonDepthM: P.companySecondEchelonDepthM,
    battalionSecondEchelonDepthM: P.battalionSecondEchelonDepthM,
    companyCpDepthM: P.companyCpDepthM,
  };
  const out = [base];
  const variants = [];
  for (let d = S.frontStepM; d <= N.platoon.intervalBetweenPlatoonsMaxM; d += S.frontStepM) {
    for (const sgn of [-1, 1]) {
      const v = base.intervalBetweenPlatoonsM + sgn * d;
      if (v >= N.platoon.intervalBetweenPlatoonsMinM && v <= N.platoon.intervalBetweenPlatoonsMaxM) variants.push({ intervalBetweenPlatoonsM: v });
    }
  }
  for (let d = S.depthStepM; d <= N.platoon.depthMaxM; d += S.depthStepM) {
    for (const sgn of [-1, 1]) {
      const v = base.platoonSecondLineDepthM + sgn * d;
      if (v >= 50 && v <= N.platoon.depthMaxM) variants.push({ platoonSecondLineDepthM: v });
    }
  }
  for (let d = S.depthStepM; d <= N.company.depthMaxM; d += S.depthStepM) {
    for (const sgn of [-1, 1]) {
      const v = base.companySecondEchelonDepthM + sgn * d;
      if (v >= 100 && v <= N.company.depthMaxM) variants.push({ companySecondEchelonDepthM: v });
    }
  }
  for (let d = S.frontStepM; d <= 300; d += S.frontStepM) {
    for (const sgn of [-1, 1]) {
      const v = base.intervalBetweenCompaniesM + sgn * d;
      if (v >= N.platoon.intervalBetweenPlatoonsMinM && v <= N.platoon.intervalBetweenPlatoonsMaxM) variants.push({ intervalBetweenCompaniesM: v });
    }
  }
  for (const v of variants) out.push({ ...base, ...v });
  return out.slice(0, S.maxCandidates);
}

/** Детерминированный перебор: первый вариант без нарушений; иначе вариант с наименьшим числом нарушений. */
function searchPlacement(scenario, side, structure, templates, placeWith) {
  const cands = candidateParams();
  let best = null;
  let tried = 0;
  for (const params of cands) {
    tried += 1;
    const placed = layoutStructure(structure, templates, params);
    placeWith(placed);
    const res = evaluateDeploymentNorms(scenario, side);
    if (res.ok) return { params, tried, violations: [] };
    if (!best || res.violations.length < best.count) best = { params, count: res.violations.length, placed };
  }
  if (best) placeWith(best.placed);
  return { params: best ? best.params : cands[0], tried, violations: best ? best.count : 0 };
}
