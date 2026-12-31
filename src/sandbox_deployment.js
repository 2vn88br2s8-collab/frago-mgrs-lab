// src/sandbox_deployment.js — Полигон: фаза развёртывания до хода 1.
// Шаблоны строи по эшелонам (батальон, рота, взвод), зоны развёртывания сторон,
// проверка ручного перемещения и представление развёртывания для одной стороны без данных противника.
// Чистый детерминированный модуль без DOM. Числа — из data/sandbox_deployment.json.

import { describePosition, offsetMeters, distanceMeters, azimuthDeg } from "./mgrs.js";
import DEPLOY_DATA from "../data/sandbox_deployment.json" with { type: "json" };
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

/** Разложить элементы по слотам шаблона: [{ across, depth, echelon }]. */
function slotsFor(level, templateId, count) {
  const lv = DEPLOY_DATA.levels[level];
  const t = templateDef(level, templateId) || templateDef(level, "line");
  const out = [];
  if (count <= 0) return out;
  if (t.echelons === 1 || count <= 2) {
    for (let i = 0; i < count; i++) out.push({ across: (i - (count - 1) / 2) * (lv.frontageM / count), depth: 0, echelon: 1 });
    return out;
  }
  const fwd = Math.min(t.forward ?? 2, count - 1);
  for (let i = 0; i < fwd; i++) out.push({ across: (i - (fwd - 1) / 2) * (lv.frontageM / fwd), depth: 0, echelon: 1 });
  const rear = count - fwd;
  for (let j = 0; j < rear; j++) out.push({ across: (j - (rear - 1) / 2) * (lv.frontageM / Math.max(rear, 2)), depth: lv.secondEchelonDepthM, echelon: 2 });
  return out;
}

/**
 * Разложить структуру стороны.
 * Возвращает Map nodeId -> { across, depth, echelon, level } для узлов с личным составом.
 */
export function layoutStructure(structure, templates) {
  const placed = new Map();
  const support = [];
  let maxDepth = 0;
  const put = (n, across, depth, echelon, level) => {
    placed.set(n.id, { across, depth, echelon, level });
    if (depth > maxDepth) maxDepth = depth;
  };
  const putSubtree = (n, across, depth, echelon, level) => {
    if ((Number(n.personnel?.current) || 0) > 0) put(n, across, depth, echelon, level);
    for (const c of n.children || []) putSubtree(c, across, depth, echelon, level);
  };

  const layoutPlatoon = (pl, across, depth, echelon) => {
    const squads = (pl.children || []).filter((c) => subtreeHasPersonnel(c));
    if ((Number(pl.personnel?.current) || 0) > 0 || !squads.length) {
      putSubtree(pl, across, depth, echelon, "platoon");
      return;
    }
    const slots = slotsFor("platoon", templates.platoon, squads.length);
    squads.forEach((sq, i) => putSubtree(sq, across + slots[i].across, depth + slots[i].depth, Math.max(echelon, slots[i].echelon), "platoon"));
  };

  const layoutCompany = (co, across, depth, echelon) => {
    if ((Number(co.personnel?.current) || 0) > 0) put(co, across, depth, echelon, "company");
    const kids = (co.children || []).filter(subtreeHasPersonnel);
    const pls = kids.filter((c) => c.echelon === "platoon" && MANEUVER.has(c.role));
    const rest = kids.filter((c) => !pls.includes(c));
    const slots = slotsFor("company", templates.company, pls.length);
    pls.forEach((pl, i) => layoutPlatoon(pl, across + slots[i].across, depth + slots[i].depth, Math.max(echelon, slots[i].echelon)));
    rest.forEach((c, i) => {
      const lv = DEPLOY_DATA.levels.company;
      putSubtree(c, across + (i - (rest.length - 1) / 2) * DEPLOY_DATA.support.lateralStepM, depth + lv.secondEchelonDepthM * 0.6, echelon, "company");
    });
  };

  const root = structure.root;
  if ((Number(root.personnel?.current) || 0) > 0) put(root, 0, 0, 1, "battalion");
  const kids = (root.children || []).filter(subtreeHasPersonnel);
  const companies = kids.filter(isManeuverCompany);
  if (companies.length) {
    const slots = slotsFor("battalion", templates.battalion, companies.length);
    companies.forEach((co, i) => layoutCompany(co, slots[i].across, slots[i].depth, slots[i].echelon));
    for (const c of kids) if (!companies.includes(c)) support.push(c);
  } else {
    // Нет рот: корень — рота или меньше.
    if (root.echelon === "platoon") layoutPlatoon(root, 0, 0, 1);
    else layoutCompany(root, 0, 0, 1);
    return placed;
  }
  // Обеспечение — за последним эшелоном боевых подразделений, рядами.
  const combatMaxDepth = maxDepth;
  const rows = new Map();
  for (const c of support) {
    const extra = DEPLOY_DATA.support.depthBehindLastEchelonM[c.role] ?? DEPLOY_DATA.support.defaultDepthBehindLastEchelonM;
    if (!rows.has(extra)) rows.set(extra, []);
    rows.get(extra).push(c);
  }
  for (const [extra, list] of rows) {
    list.forEach((c, i) => {
      const base = (i - (list.length - 1) / 2) * DEPLOY_DATA.support.lateralStepM * 2;
      const leaves = [];
      const collect = (n) => { if ((Number(n.personnel?.current) || 0) > 0) leaves.push(n); for (const k of n.children || []) collect(k); };
      collect(c);
      leaves.forEach((n, j) => put(n, base + (j - (leaves.length - 1) / 2) * DEPLOY_DATA.support.lateralStepM, combatMaxDepth + extra, 3, "support"));
    });
  }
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
    const placed = layoutStructure(structure, templates);
    const units = scenario.units.filter((u) => u.side === side);
    const echelonByUnit = {};
    for (const u of units) {
      const p = placed.get(u.structureNodeId);
      if (!p) continue;
      moveUnit(u, toLatLon(frame, p.across, frame.distanceFromContactAxisM + p.depth));
      echelonByUnit[u.id] = { echelon: p.echelon, level: p.level };
    }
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
  const fail = (reasonRu) => ({ ok: false, reasonRu, unitId, side, position: position ?? null, local: null });
  if (!SIDES.includes(side)) return fail("Неизвестная сторона.");
  const u = findUnit(phase, unitId);
  if (!u) return fail("Отряд не найден.");
  if (u.side !== side) return fail("Можно перемещать только свои отряды.");
  if (!position || !Number.isFinite(position.lat) || !Number.isFinite(position.lon)) return fail("Нужна позиция { lat, lon }.");
  const chk = zoneContains(phase.scenario, side, position);
  const local = { acrossM: r1(chk.local.acrossM), depthM: r1(chk.local.depthM) };
  if (!chk.inside) return { ok: false, reasonRu: "Позиция вне зоны развёртывания стороны.", unitId, side, position: { lat: position.lat, lon: position.lon }, local };
  return { ok: true, reasonRu: null, unitId, side, position: { lat: r6(position.lat), lon: r6(position.lon) }, local };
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
  const placed = layoutStructure(structure, templates);
  for (const u of next.scenario.units) {
    if (u.side !== side) continue;
    const p = placed.get(u.structureNodeId);
    if (p) moveUnit(u, toLatLon(frame, p.across, frame.distanceFromContactAxisM + p.depth));
  }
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
