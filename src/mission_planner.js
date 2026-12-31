// Блок 6, Часть 1: Миссии, опорные точки, зоны, карусель БпЛА (правило 1/3),
// планировщик операций с триггерами (Время «Ч» + AND/OR), челночное снабжение, разделение и слияние подразделений.
// Чистый детерминированный ES-модуль без DOM и без Math.random. Входные объекты не мутируются.

import { createRng, DeterministicRng } from "./rng.js";

export const MISSION_PLANNER_VERSION = "1.0.0";
export const MISSION_PLANNER_SCHEMA = "frago-mgrs-mission-planner-v1";

// ---------------------------------------------------------------- Константы и словари

export const ZONE_KINDS = Object.freeze({
  patrol: Object.freeze({ id: "patrol", labelRu: "Зона патрулирования", restricted: false }),
  prosecution: Object.freeze({ id: "prosecution", labelRu: "Зона преследования", restricted: false }),
  task: Object.freeze({ id: "task", labelRu: "Зона задачи", restricted: false }),
  support: Object.freeze({ id: "support", labelRu: "Зона поддержки / РЭБ", restricted: false }),
  staging: Object.freeze({ id: "staging", labelRu: "Район сосредоточения", restricted: false }),
  no_nav: Object.freeze({ id: "no_nav", labelRu: "Запретная зона (No-Nav)", restricted: true }),
  exclusion: Object.freeze({ id: "exclusion", labelRu: "Зона исключения", restricted: true }),
});

export const ZONE_KIND_LIST = Object.freeze(Object.keys(ZONE_KINDS));

export const MISSION_TYPES = Object.freeze({
  patrol: Object.freeze({
    id: "patrol",
    labelRu: "Патруль / разведка",
    allowsCombat: true,
    descriptionRu: "Патрулирование сектора, разведка и преследование целей в пределах зоны преследования",
  }),
  strike: Object.freeze({
    id: "strike",
    labelRu: "Разовый удар",
    allowsCombat: true,
    descriptionRu: "Нанесение сосредоточенного удара по заданной цели или району",
  }),
  support: Object.freeze({
    id: "support",
    labelRu: "Поддержка / РЭБ / ретрансляция",
    allowsCombat: false,
    descriptionRu: "Ретрансляция связи, радиоэлектронная борьба и обеспечение без ввязывания в ближний бой",
  }),
  mining: Object.freeze({
    id: "mining",
    labelRu: "Минирование",
    allowsCombat: false,
    descriptionRu: "Установка минных заграждений в назначенной зоне",
  }),
  mine_clearing: Object.freeze({
    id: "mine_clearing",
    labelRu: "Разминирование",
    allowsCombat: false,
    descriptionRu: "Проделывание проходов и снятие минных заграждений",
  }),
  ferry: Object.freeze({
    id: "ferry",
    labelRu: "Переброска",
    allowsCombat: false,
    descriptionRu: "Перемещение подразделений или техники между районами без вступления в бой",
  }),
  cargo: Object.freeze({
    id: "cargo",
    labelRu: "Снабжение / челночный рейс",
    allowsCombat: false,
    descriptionRu: "Доставка боеприпасов и имущества челночными рейсами со склада на позицию",
  }),
});

export const MISSION_TYPE_LIST = Object.freeze(Object.keys(MISSION_TYPES));

export const MISSION_STATUSES = Object.freeze(["planned", "active", "satisfied", "aborted"]);

export const MISSION_STATUS_RU = Object.freeze({
  planned: "Запланирована",
  active: "Выполняется",
  satisfied: "Выполнена",
  aborted: "Отменена",
});

export const UAV_STATES = Object.freeze([
  "on_station",
  "transit_out",
  "transit_back",
  "recharging",
  "standby",
]);

export const UAV_STATE_RU = Object.freeze({
  on_station: "На дежурстве",
  transit_out: "Выход в район",
  transit_back: "Возврат на базу",
  recharging: "Зарядка / обслуживание",
  standby: "Дежурный резерв",
});

export const CARGO_SHUTTLE_STATES = Object.freeze([
  "loading_at_depot",
  "transit_to_position",
  "unloading_at_position",
  "transit_to_depot",
  "idle_complete",
]);

export const CARGO_SHUTTLE_STATE_RU = Object.freeze({
  loading_at_depot: "Погрузка на складе",
  transit_to_position: "В пути на позицию",
  unloading_at_position: "Разгрузка на позиции",
  transit_to_depot: "Возврат на склад",
  idle_complete: "Снабжение завершено",
});

// ---------------------------------------------------------------- Внутренние утилиты

function deepClone(val) {
  if (val === null || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map(deepClone);
  const out = {};
  for (const k of Object.keys(val)) {
    out[k] = deepClone(val[k]);
  }
  return out;
}

function toFiniteNumber(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function roundCoord(n) {
  return Math.round(n * 1000) / 1000;
}

function normalizeAngleDeg(deg) {
  const a = toFiniteNumber(deg, 0) % 360;
  return a < 0 ? a + 360 : a;
}

function uniqueStrings(arr) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    if (item === null || item === undefined) continue;
    const s = String(item);
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

function indexById(collection) {
  const map = new Map();
  if (!collection) return map;
  if (collection instanceof Map) {
    for (const [k, v] of collection.entries()) map.set(String(k), v);
    return map;
  }
  if (Array.isArray(collection)) {
    for (const item of collection) {
      if (item && item.id !== undefined) map.set(String(item.id), item);
    }
    return map;
  }
  if (typeof collection === "object") {
    for (const k of Object.keys(collection)) {
      const v = collection[k];
      map.set(String(v?.id ?? k), v);
    }
  }
  return map;
}

export function extractPoint(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (Number.isFinite(obj.x) && Number.isFinite(obj.y)) {
    return { x: Number(obj.x), y: Number(obj.y) };
  }
  if (Number.isFinite(obj.eastingM) && Number.isFinite(obj.northingM)) {
    return { x: Number(obj.eastingM), y: Number(obj.northingM) };
  }
  if (obj.pos) return extractPoint(obj.pos);
  if (obj.position) return extractPoint(obj.position);
  if (obj.worldPos) return extractPoint(obj.worldPos);
  return null;
}

export function distanceM(a, b) {
  const pa = extractPoint(a);
  const pb = extractPoint(b);
  if (!pa || !pb) return Infinity;
  return Math.hypot(pa.x - pb.x, pa.y - pb.y);
}

function applyPolarAndCartesianOffset(basePoint, headingDeg, spec) {
  const offsetM = toFiniteNumber(spec.offsetM, 0);
  const bearingOffsetDeg = toFiniteNumber(spec.bearingOffsetDeg, 0);
  const bearingMode = spec.bearingMode === "true" ? "true" : "relative";
  const effectiveBearingDeg =
    bearingMode === "relative"
      ? normalizeAngleDeg(toFiniteNumber(headingDeg, 0) + bearingOffsetDeg)
      : normalizeAngleDeg(bearingOffsetDeg);
  const rad = (effectiveBearingDeg * Math.PI) / 180;
  // Компасный азимут: 0° = Север (+Y), 90° = Восток (+X)
  let dx = offsetM * Math.sin(rad);
  let dy = offsetM * Math.cos(rad);

  const ox = toFiniteNumber(spec.offsetX, 0);
  const oy = toFiniteNumber(spec.offsetY, 0);
  if (ox !== 0 || oy !== 0) {
    if (spec.rotateOffsetWithHeading) {
      const hRad = (normalizeAngleDeg(headingDeg) * Math.PI) / 180;
      const cosH = Math.cos(hRad);
      const sinH = Math.sin(hRad);
      dx += ox * cosH + oy * sinH;
      dy += -ox * sinH + oy * cosH;
    } else {
      dx += ox;
      dy += oy;
    }
  }
  return {
    x: roundCoord(basePoint.x + dx),
    y: roundCoord(basePoint.y + dy),
  };
}

function ensureRng(rngOrSeed) {
  if (rngOrSeed instanceof DeterministicRng) return rngOrSeed;
  if (rngOrSeed && typeof rngOrSeed.next === "function") return rngOrSeed;
  return createRng(rngOrSeed ?? 1);
}

// ---------------------------------------------------------------- 1. Опорные точки и зоны

export function createReferencePoint(spec = {}) {
  if (!spec || typeof spec !== "object") {
    throw new TypeError("createReferencePoint: ожидается объект параметров");
  }
  const id = String(spec.id ?? "rp_1");
  const pt = extractPoint(spec) ?? { x: 0, y: 0 };
  const attachedUnitId =
    spec.attachedUnitId !== undefined && spec.attachedUnitId !== null
      ? String(spec.attachedUnitId)
      : null;

  return {
    id,
    labelRu: String(spec.labelRu ?? spec.label ?? id),
    x: roundCoord(pt.x),
    y: roundCoord(pt.y),
    attachedUnitId,
    bearingOffsetDeg: toFiniteNumber(spec.bearingOffsetDeg, 0),
    offsetM: toFiniteNumber(spec.offsetM, 0),
    offsetX: toFiniteNumber(spec.offsetX, 0),
    offsetY: toFiniteNumber(spec.offsetY, 0),
    bearingMode: spec.bearingMode === "true" ? "true" : "relative",
    rotateOffsetWithHeading: Boolean(spec.rotateOffsetWithHeading),
  };
}

export function resolveReferencePoint(rp, context = {}) {
  if (!rp) return null;
  if (!rp.attachedUnitId) {
    return {
      id: rp.id,
      x: roundCoord(toFiniteNumber(rp.x, 0)),
      y: roundCoord(toFiniteNumber(rp.y, 0)),
      attachedUnitId: null,
      resolved: true,
    };
  }
  const unitMap = indexById(context.units);
  const unit = unitMap.get(String(rp.attachedUnitId));
  const unitPos = extractPoint(unit);
  if (!unit || !unitPos) {
    return {
      id: rp.id,
      x: roundCoord(toFiniteNumber(rp.x, 0)),
      y: roundCoord(toFiniteNumber(rp.y, 0)),
      attachedUnitId: rp.attachedUnitId,
      resolved: false,
    };
  }
  const headingDeg = toFiniteNumber(unit.headingDeg ?? unit.heading, 0);
  const world = applyPolarAndCartesianOffset(unitPos, headingDeg, rp);
  return {
    id: rp.id,
    x: world.x,
    y: world.y,
    attachedUnitId: rp.attachedUnitId,
    resolved: true,
  };
}

export function createZone(spec = {}) {
  if (!spec || typeof spec !== "object") {
    throw new TypeError("createZone: ожидается объект параметров");
  }
  const kind = String(spec.kind ?? "task");
  if (!ZONE_KINDS[kind]) {
    throw new Error(`Неизвестный тип зоны: ${kind}`);
  }
  const id = String(spec.id ?? "zone_1");
  const attachedUnitId =
    spec.attachedUnitId !== undefined && spec.attachedUnitId !== null
      ? String(spec.attachedUnitId)
      : null;

  const pointIds = uniqueStrings(spec.pointIds);
  const points = Array.isArray(spec.points)
    ? spec.points
        .map((p) => {
          const pt = extractPoint(p);
          return pt ? { x: roundCoord(pt.x), y: roundCoord(pt.y) } : null;
        })
        .filter(Boolean)
    : [];

  const centerPt = extractPoint(spec.center);
  const radiusM =
    spec.radiusM !== undefined && spec.radiusM !== null
      ? Math.max(0, toFiniteNumber(spec.radiusM, 0))
      : null;

  return {
    id,
    labelRu: String(spec.labelRu ?? spec.label ?? ZONE_KINDS[kind].labelRu),
    kind,
    restricted: Boolean(ZONE_KINDS[kind].restricted),
    active: spec.active !== false,
    pointIds,
    points,
    center: centerPt ? { x: roundCoord(centerPt.x), y: roundCoord(centerPt.y) } : null,
    radiusM,
    attachedUnitId,
    bearingOffsetDeg: toFiniteNumber(spec.bearingOffsetDeg, 0),
    offsetM: toFiniteNumber(spec.offsetM, 0),
    offsetX: toFiniteNumber(spec.offsetX, 0),
    offsetY: toFiniteNumber(spec.offsetY, 0),
    bearingMode: spec.bearingMode === "true" ? "true" : "relative",
    rotateWithHeading: Boolean(spec.rotateWithHeading),
  };
}

export function resolveZoneGeometry(zone, context = {}) {
  if (!zone) {
    return { id: null, kind: "task", shape: "empty", vertices: [], center: null, radiusM: null, centroid: null, bbox: null };
  }
  const rpMap = indexById(context.referencePoints);
  const unitMap = indexById(context.units);

  let vertices = [];
  if (Array.isArray(zone.pointIds) && zone.pointIds.length > 0) {
    for (const rpId of zone.pointIds) {
      const rp = rpMap.get(String(rpId));
      if (!rp) continue;
      const resolved = resolveReferencePoint(rp, context);
      if (resolved) vertices.push({ x: resolved.x, y: resolved.y });
    }
  } else if (Array.isArray(zone.points) && zone.points.length > 0) {
    if (zone.attachedUnitId) {
      const unit = unitMap.get(String(zone.attachedUnitId));
      const unitPos = extractPoint(unit);
      if (unit && unitPos) {
        const headingDeg = toFiniteNumber(unit.headingDeg ?? unit.heading, 0);
        const anchor = applyPolarAndCartesianOffset(unitPos, headingDeg, zone);
        const hRad = zone.rotateWithHeading ? (normalizeAngleDeg(headingDeg) * Math.PI) / 180 : 0;
        const cosH = Math.cos(hRad);
        const sinH = Math.sin(hRad);
        vertices = zone.points.map((p) => {
          const rx = zone.rotateWithHeading ? p.x * cosH + p.y * sinH : p.x;
          const ry = zone.rotateWithHeading ? -p.x * sinH + p.y * cosH : p.y;
          return { x: roundCoord(anchor.x + rx), y: roundCoord(anchor.y + ry) };
        });
      } else {
        vertices = zone.points.map((p) => ({ x: roundCoord(p.x), y: roundCoord(p.y) }));
      }
    } else {
      vertices = zone.points.map((p) => ({ x: roundCoord(p.x), y: roundCoord(p.y) }));
    }
  }

  let center = zone.center ? { x: roundCoord(zone.center.x), y: roundCoord(zone.center.y) } : null;
  const radiusM = zone.radiusM !== null && zone.radiusM !== undefined ? zone.radiusM : null;

  if (radiusM !== null && zone.attachedUnitId) {
    const unit = unitMap.get(String(zone.attachedUnitId));
    const unitPos = extractPoint(unit);
    if (unit && unitPos) {
      const headingDeg = toFiniteNumber(unit.headingDeg ?? unit.heading, 0);
      center = applyPolarAndCartesianOffset(unitPos, headingDeg, zone);
    }
  }

  let shape = "empty";
  let centroid = null;
  let bbox = null;

  if (vertices.length >= 3) {
    shape = "polygon";
    let sx = 0;
    let sy = 0;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const v of vertices) {
      sx += v.x;
      sy += v.y;
      if (v.x < minX) minX = v.x;
      if (v.x > maxX) maxX = v.x;
      if (v.y < minY) minY = v.y;
      if (v.y > maxY) maxY = v.y;
    }
    centroid = { x: roundCoord(sx / vertices.length), y: roundCoord(sy / vertices.length) };
    bbox = { minX, maxX, minY, maxY };
  } else if (center && radiusM !== null && radiusM > 0) {
    shape = "circle";
    centroid = { x: center.x, y: center.y };
    bbox = {
      minX: roundCoord(center.x - radiusM),
      maxX: roundCoord(center.x + radiusM),
      minY: roundCoord(center.y - radiusM),
      maxY: roundCoord(center.y + radiusM),
    };
  }

  return {
    id: zone.id,
    labelRu: zone.labelRu,
    kind: zone.kind,
    restricted: Boolean(zone.restricted || ZONE_KINDS[zone.kind]?.restricted),
    active: zone.active !== false,
    shape,
    vertices,
    center,
    radiusM,
    centroid,
    bbox,
  };
}

function pointOnSegment(p, a, b, eps = 1e-6) {
  const cross = (p.y - a.y) * (b.x - a.x) - (p.x - a.x) * (b.y - a.y);
  if (Math.abs(cross) > eps * Math.max(1, Math.hypot(b.x - a.x, b.y - a.y))) return false;
  const dot = (p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y);
  if (dot < -eps) return false;
  const sqLen = (b.x - a.x) * (b.x - a.x) + (b.y - a.y) * (b.y - a.y);
  return dot <= sqLen + eps;
}

export function isPointInPolygon(point, vertices, eps = 1e-6) {
  const p = extractPoint(point);
  if (!p || !Array.isArray(vertices) || vertices.length < 3) return false;
  let inside = false;
  for (let i = 0, j = vertices.length - 1; i < vertices.length; j = i++) {
    const a = vertices[j];
    const b = vertices[i];
    if (pointOnSegment(p, a, b, eps)) return true;
    const intersect =
      a.y > p.y !== b.y > p.y &&
      p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x;
    if (intersect) inside = !inside;
  }
  return inside;
}

export function isPointInZone(point, zone, context = {}) {
  const p = extractPoint(point);
  if (!p || !zone || zone.active === false) return false;
  const geom = resolveZoneGeometry(zone, context);
  if (geom.shape === "polygon") {
    return isPointInPolygon(p, geom.vertices);
  }
  if (geom.shape === "circle" && geom.center && geom.radiusM > 0) {
    return Math.hypot(p.x - geom.center.x, p.y - geom.center.y) <= geom.radiusM + 1e-6;
  }
  return false;
}

export function isPointInNoNavZone(point, zones = [], context = {}) {
  const p = extractPoint(point);
  const zoneList = Array.isArray(zones) ? zones : Array.from(indexById(zones).values());
  const hitZones = [];
  if (p) {
    for (const z of zoneList) {
      if (!z || z.active === false) continue;
      if (z.kind !== "no_nav" && z.kind !== "exclusion" && !z.restricted) continue;
      if (isPointInZone(p, z, context)) {
        hitZones.push(z);
      }
    }
  }
  const zoneIds = hitZones.map((z) => z.id);
  return {
    blocked: hitZones.length > 0,
    zoneIds,
    zones: hitZones.map((z) => ({ id: z.id, labelRu: z.labelRu, kind: z.kind })),
    reasonRu:
      hitZones.length > 0
        ? `Точка попадает в запретную зону: ${hitZones.map((z) => z.labelRu).join(", ")}`
        : "Запретных зон в точке нет",
  };
}

// ---------------------------------------------------------------- 2. Типы миссий и создание миссии

export function createMission(spec = {}) {
  if (!spec || typeof spec !== "object") {
    throw new TypeError("createMission: ожидается объект параметров");
  }
  const type = String(spec.type ?? "patrol");
  const meta = MISSION_TYPES[type];
  if (!meta) {
    throw new Error(`Неизвестный тип миссии: ${type}`);
  }
  const status = String(spec.status ?? "planned");
  if (!MISSION_STATUSES.includes(status)) {
    throw new Error(`Неизвестный статус миссии: ${status}`);
  }
  const id = String(spec.id ?? `mission_${type}_1`);
  const triggersSpec = spec.triggers ?? {};
  const logic = String(triggersSpec.logic ?? spec.triggerLogic ?? "AND").toUpperCase() === "OR" ? "OR" : "AND";
  const rawDeps = Array.isArray(triggersSpec.dependsOn)
    ? triggersSpec.dependsOn
    : Array.isArray(spec.dependsOn)
    ? spec.dependsOn
    : [];
  const dependsOn = rawDeps
    .map((d) => {
      if (typeof d === "string") return { missionId: d, status: "satisfied" };
      if (d && typeof d === "object" && d.missionId) {
        return { missionId: String(d.missionId), status: String(d.status ?? "satisfied") };
      }
      return null;
    })
    .filter(Boolean);

  const hOffsetTurns =
    spec.hOffsetTurns !== undefined && spec.hOffsetTurns !== null
      ? Math.round(toFiniteNumber(spec.hOffsetTurns, 0))
      : null;

  return {
    id,
    type,
    labelRu: meta.labelRu,
    nameRu: String(spec.nameRu ?? spec.name ?? meta.labelRu),
    side: String(spec.side ?? "ua"),
    status,
    statusRu: MISSION_STATUS_RU[status],
    assignedUnitIds: uniqueStrings(spec.assignedUnitIds),
    requestedUnitIds: uniqueStrings(spec.requestedUnitIds),
    formerUnitIds: uniqueStrings(spec.formerUnitIds),
    patrolZoneId: spec.patrolZoneId ? String(spec.patrolZoneId) : null,
    prosecutionZoneId: spec.prosecutionZoneId ? String(spec.prosecutionZoneId) : null,
    targetZoneId: spec.targetZoneId ? String(spec.targetZoneId) : null,
    maxUnitsPerContact: Math.max(1, Math.floor(toFiniteNumber(spec.maxUnitsPerContact, 1))),
    emconOutsidePatrolZone:
      spec.emconOutsidePatrolZone !== undefined
        ? Boolean(spec.emconOutsidePatrolZone)
        : type === "patrol",
    allowCombat:
      spec.allowCombat !== undefined ? Boolean(spec.allowCombat) : meta.allowsCombat,
    hOffsetTurns,
    triggers: {
      logic,
      dependsOn,
    },
    releaseUnitsOnComplete: spec.releaseUnitsOnComplete !== false,
    progress: Math.max(0, Math.min(1, toFiniteNumber(spec.progress, status === "satisfied" ? 1 : 0))),
    activatedTurn: spec.activatedTurn ?? null,
    completedTurn: spec.completedTurn ?? null,
    meta: spec.meta ? deepClone(spec.meta) : {},
  };
}

// ---------------------------------------------------------------- 3. Двойная зона (Patrol + Prosecution)

export function evaluatePatrolMission(mission, context = {}) {
  if (!mission || typeof mission !== "object") {
    throw new TypeError("evaluatePatrolMission: ожидается объект миссии");
  }
  const unitMap = indexById(context.units);
  const zoneMap = indexById(context.zones);
  const allZones = Array.from(zoneMap.values());
  const contacts = Array.isArray(context.contacts) ? context.contacts : [];
  const rng = context.rng ? ensureRng(context.rng) : null;

  const patrolZone = mission.patrolZoneId ? zoneMap.get(String(mission.patrolZoneId)) : null;
  const prosecutionZone = mission.prosecutionZoneId
    ? zoneMap.get(String(mission.prosecutionZoneId))
    : patrolZone;

  const patrolGeom = patrolZone ? resolveZoneGeometry(patrolZone, context) : null;
  const patrolAnchor = patrolGeom?.centroid ?? { x: 0, y: 0 };

  const assignedUnits = uniqueStrings(mission.assignedUnitIds)
    .map((id) => unitMap.get(id))
    .filter((u) => u && u.alive !== false);

  const maxPerContact = Math.max(1, Math.floor(toFiniteNumber(mission.maxUnitsPerContact, 1)));
  const emconOutside = Boolean(mission.emconOutsidePatrolZone);

  const unitOrders = {};
  const emconByUnit = {};
  const contactAssignments = {};
  const logsRu = [];

  // Предварительная классификация контактов
  const hostileContacts = contacts.filter((c) => {
    if (!c || c.alive === false) return false;
    if (c.side && mission.side && String(c.side) === String(mission.side)) return false;
    return extractPoint(c) !== null;
  });

  const contactById = indexById(hostileContacts);
  const validProsecutionContacts = [];

  for (const contact of hostileContacts) {
    const pos = extractPoint(contact);
    const inPros = prosecutionZone ? isPointInZone(pos, prosecutionZone, context) : false;
    const noNav = isPointInNoNavZone(pos, allZones, context);
    if (inPros && !noNav.blocked) {
      validProsecutionContacts.push(contact);
      contactAssignments[String(contact.id)] = [];
    }
  }

  // Детерминированный порядок контактов по id
  validProsecutionContacts.sort((a, b) => String(a.id).localeCompare(String(b.id)));

  // Вычисляем геостатус и EMCON для каждого юнита
  const unitMeta = new Map();
  for (const unit of assignedUnits) {
    const uId = String(unit.id);
    const pos = extractPoint(unit) ?? patrolAnchor;
    const inPatrol = patrolZone ? isPointInZone(pos, patrolZone, context) : true;
    const inPros = prosecutionZone ? isPointInZone(pos, prosecutionZone, context) : inPatrol;
    const inNoNav = isPointInNoNavZone(pos, allZones, context);

    const emitAllowed = emconOutside ? inPatrol : true;
    const emconReasonRu = !emconOutside
      ? "EMCON вне зоны патрулирования отключён — излучение разрешено"
      : inPatrol
      ? "Внутри зоны патрулирования — радиосвязь и РЛС разрешены"
      : "Вне зоны патрулирования — режим радиомолчания (EMCON)";

    emconByUnit[uId] = {
      unitId: uId,
      inPatrolZone: inPatrol,
      inProsecutionZone: inPros,
      emitAllowed,
      radioActive: emitAllowed,
      radarActive: emitAllowed,
      reasonRu: emconReasonRu,
    };

    unitMeta.set(uId, { unit, pos, inPatrol, inPros, inNoNav });
  }

  // Назначаем юниты на цели внутри зоны преследования с соблюдением maxUnitsPerContact
  const busyUnits = new Set();

  // Сначала проверяем тех, кто уже преследовал цель: если цель вышла за границу зоны преследования — возврат!
  for (const unit of assignedUnits) {
    const uId = String(unit.id);
    const meta = unitMeta.get(uId);
    const prevTargetId = unit.pursuingContactId ? String(unit.pursuingContactId) : null;

    if (meta.inNoNav.blocked) {
      busyUnits.add(uId);
      const reasonRu = `Выход из запретной зоны (${meta.inNoNav.zoneIds.join(", ")}) и возврат в зону патруля`;
      unitOrders[uId] = {
        unitId: uId,
        action: "return_to_patrol",
        targetContactId: null,
        targetPoint: { ...patrolAnchor },
        emitAllowed: emconByUnit[uId].emitAllowed,
        reasonRu,
      };
      logsRu.push(`${uId}: ${reasonRu}`);
      continue;
    }

    if (prevTargetId) {
      const targetStillValid = validProsecutionContacts.some((c) => String(c.id) === prevTargetId);
      if (!targetStillValid) {
        const prevContact = contactById.get(prevTargetId);
        const reasonRu = prevContact
          ? `Цель ${prevTargetId} вышла за пределы зоны преследования — автоматический возврат в зону патруля`
          : `Цель ${prevTargetId} потеряна — возврат в зону патруля`;
        busyUnits.add(uId);
        unitOrders[uId] = {
          unitId: uId,
          action: "return_to_patrol",
          targetContactId: null,
          targetPoint: { ...patrolAnchor },
          emitAllowed: emconByUnit[uId].emitAllowed,
          reasonRu,
        };
        logsRu.push(`${uId}: ${reasonRu}`);
      }
    }
  }

  // Если миссия не разрешает бой (например, support), не назначаем преследование
  if (mission.allowCombat !== false) {
    for (const contact of validProsecutionContacts) {
      const cId = String(contact.id);
      const cPos = extractPoint(contact);
      const assignedList = contactAssignments[cId];

      // Кандидаты — свободные юниты, отсортированные по дистанции до цели (с приоритетом уже преследующих эту цель)
      const candidates = assignedUnits
        .filter((u) => !busyUnits.has(String(u.id)))
        .map((u) => ({
          unit: u,
          uId: String(u.id),
          alreadyPursuing: String(u.pursuingContactId ?? "") === cId,
          distM: distanceM(unitMeta.get(String(u.id)).pos, cPos),
          tie: rng ? rng.next() : 0,
        }))
        .sort((a, b) => {
          if (a.alreadyPursuing !== b.alreadyPursuing) return a.alreadyPursuing ? -1 : 1;
          if (Math.abs(a.distM - b.distM) > 1e-6) return a.distM - b.distM;
          if (a.tie !== b.tie) return a.tie - b.tie;
          return a.uId.localeCompare(b.uId);
        });

      for (const cand of candidates) {
        if (assignedList.length >= maxPerContact) break;
        assignedList.push(cand.uId);
        busyUnits.add(cand.uId);
        const reasonRu = `Преследование контакта ${cId} в зоне преследования (${Math.round(cand.distM)} м, лимит ${assignedList.length}/${maxPerContact})`;
        unitOrders[cand.uId] = {
          unitId: cand.uId,
          action: "pursue",
          targetContactId: cId,
          targetPoint: { x: roundCoord(cPos.x), y: roundCoord(cPos.y) },
          emitAllowed: emconByUnit[cand.uId].emitAllowed,
          reasonRu,
        };
        logsRu.push(`${cand.uId}: ${reasonRu}`);
      }
    }
  }

  // Остальные свободные юниты: если вне зоны патруля — возврат, если внутри — патрулирование
  for (const unit of assignedUnits) {
    const uId = String(unit.id);
    if (unitOrders[uId]) continue;
    const meta = unitMeta.get(uId);
    if (!meta.inPatrol) {
      const reasonRu = "Подразделение вне зоны патрулирования — возврат в назначенный сектор";
      unitOrders[uId] = {
        unitId: uId,
        action: "return_to_patrol",
        targetContactId: null,
        targetPoint: { ...patrolAnchor },
        emitAllowed: emconByUnit[uId].emitAllowed,
        reasonRu,
      };
      logsRu.push(`${uId}: ${reasonRu}`);
    } else {
      const reasonRu = "Патрулирование внутри назначенной зоны";
      unitOrders[uId] = {
        unitId: uId,
        action: "patrol",
        targetContactId: null,
        targetPoint: { ...patrolAnchor },
        emitAllowed: emconByUnit[uId].emitAllowed,
        reasonRu,
      };
    }
  }

  return {
    missionId: mission.id,
    patrolZoneId: mission.patrolZoneId,
    prosecutionZoneId: mission.prosecutionZoneId ?? mission.patrolZoneId,
    maxUnitsPerContact: maxPerContact,
    unitOrders,
    contactAssignments,
    emconByUnit,
    logsRu,
  };
}

// ---------------------------------------------------------------- 4. Авторотация БпЛА по правилу 1/3 («Карусель»)

export function createUavCarousel(spec = {}) {
  if (!spec || typeof spec !== "object") {
    throw new TypeError("createUavCarousel: ожидается объект параметров");
  }
  const id = String(spec.id ?? "uav_carousel_1");
  const desiredOnStation = Math.max(1, Math.floor(toFiniteNumber(spec.desiredOnStation, 1)));
  const transitTurns = Math.max(0, Math.floor(toFiniteNumber(spec.transitTurns, 1)));
  const drainPerTurnOnStation = Math.max(1, toFiniteNumber(spec.drainPerTurnOnStation, 20));
  const drainPerTurnTransit = Math.max(0, toFiniteNumber(spec.drainPerTurnTransit, 10));
  const returnReservePct = Math.max(0, Math.min(50, toFiniteNumber(spec.returnReservePct, 10)));
  const rechargePerTurnPct = Math.max(1, toFiniteNumber(spec.rechargePerTurnPct, 35));
  const minLaunchBatteryPct = Math.max(50, Math.min(100, toFiniteNumber(spec.minLaunchBatteryPct, 95)));

  const transitDrainPct = transitTurns * drainPerTurnTransit;
  const rtbThresholdPct = Math.min(95, returnReservePct + transitDrainPct);
  const reliefTriggerBatteryPct = Math.min(
    99,
    rtbThresholdPct + transitTurns * drainPerTurnOnStation
  );

  let uavs;
  if (Array.isArray(spec.uavs) && spec.uavs.length > 0) {
    uavs = spec.uavs.map((u, idx) => {
      const state = UAV_STATES.includes(u.state) ? u.state : "standby";
      return {
        id: String(u.id ?? `uav_${idx + 1}`),
        labelRu: String(u.labelRu ?? u.nameRu ?? `БпЛА-${idx + 1}`),
        state,
        batteryPct: Math.max(0, Math.min(100, toFiniteNumber(u.batteryPct, 100))),
        transitRemainingTurns: Math.max(0, Math.floor(toFiniteNumber(u.transitRemainingTurns, 0))),
        turnsOnStation: Math.max(0, Math.floor(toFiniteNumber(u.turnsOnStation, 0))),
        sorties: Math.max(0, Math.floor(toFiniteNumber(u.sorties, state === "on_station" ? 1 : 0))),
      };
    });
  } else {
    const poolSize = Math.max(1, Math.floor(toFiniteNumber(spec.poolSize, 3)));
    const ids = Array.isArray(spec.uavIds) && spec.uavIds.length > 0
      ? spec.uavIds.map(String)
      : Array.from({ length: poolSize }, (_, i) => `uav_${i + 1}`);
    uavs = ids.map((uId, idx) => {
      const isInitialActive = idx < desiredOnStation;
      return {
        id: uId,
        labelRu: `БпЛА-${idx + 1}`,
        state: isInitialActive ? "on_station" : "standby",
        batteryPct: 100,
        transitRemainingTurns: 0,
        turnsOnStation: 0,
        sorties: isInitialActive ? 1 : 0,
      };
    });
  }

  return {
    id,
    labelRu: String(spec.labelRu ?? "Карусель БпЛА (правило 1/3)"),
    side: String(spec.side ?? "ua"),
    zoneId: spec.zoneId ? String(spec.zoneId) : null,
    turn: Math.max(0, Math.floor(toFiniteNumber(spec.turn, 0))),
    desiredOnStation,
    transitTurns,
    drainPerTurnOnStation,
    drainPerTurnTransit,
    returnReservePct,
    rechargePerTurnPct,
    minLaunchBatteryPct,
    rtbThresholdPct,
    reliefTriggerBatteryPct,
    uavs,
    stats: {
      totalTurns: Math.max(0, Math.floor(toFiniteNumber(spec.stats?.totalTurns, 0))),
      coveredTurns: Math.max(0, Math.floor(toFiniteNumber(spec.stats?.coveredTurns, 0))),
      gapTurns: Math.max(0, Math.floor(toFiniteNumber(spec.stats?.gapTurns, 0))),
      totalLaunches: Math.max(0, Math.floor(toFiniteNumber(spec.stats?.totalLaunches, 0))),
    },
  };
}

export function stepUavCarousel(carousel) {
  if (!carousel || typeof carousel !== "object") {
    throw new TypeError("stepUavCarousel: ожидается объект карусели БпЛА");
  }
  const next = deepClone(carousel);
  next.turn += 1;

  const eventsRu = [];
  const launchedIds = [];
  const rtbIds = [];
  const arrivedIds = [];

  const arrivedThisTurn = new Set();
  const landedThisTurn = new Set();

  // 1. Продвижение БпЛА, летящих в район (transit_out)
  for (const uav of next.uavs) {
    if (uav.state !== "transit_out") continue;
    uav.batteryPct = Math.max(0, roundCoord(uav.batteryPct - next.drainPerTurnTransit));
    uav.transitRemainingTurns = Math.max(0, uav.transitRemainingTurns - 1);
    if (uav.transitRemainingTurns <= 0) {
      uav.state = "on_station";
      arrivedThisTurn.add(uav.id);
      arrivedIds.push(uav.id);
      eventsRu.push(`Ход ${next.turn}: ${uav.labelRu} (${uav.id}) прибыл на дежурство (заряд ${uav.batteryPct}%)`);
    }
  }

  // 2. Продвижение БпЛА, возвращающихся на базу (transit_back)
  for (const uav of next.uavs) {
    if (uav.state !== "transit_back") continue;
    uav.batteryPct = Math.max(0, roundCoord(uav.batteryPct - next.drainPerTurnTransit));
    uav.transitRemainingTurns = Math.max(0, uav.transitRemainingTurns - 1);
    if (uav.transitRemainingTurns <= 0) {
      uav.state = "recharging";
      landedThisTurn.add(uav.id);
      eventsRu.push(`Ход ${next.turn}: ${uav.labelRu} (${uav.id}) вернулся на базу и поставлен на зарядку (остаток ${uav.batteryPct}%)`);
    }
  }

  // 3. Зарядка и обслуживание на базе (recharging -> standby)
  for (const uav of next.uavs) {
    if (uav.state !== "recharging" || landedThisTurn.has(uav.id)) continue;
    uav.batteryPct = Math.min(100, roundCoord(uav.batteryPct + next.rechargePerTurnPct));
    if (uav.batteryPct >= next.minLaunchBatteryPct) {
      uav.state = "standby";
      eventsRu.push(`Ход ${next.turn}: ${uav.labelRu} (${uav.id}) заряжен до ${uav.batteryPct}% и переведён в дежурный резерв`);
    }
  }

  // 4. Расход заряда активных БпЛА на дежурстве и своевременный возврат по порогу RTB
  for (const uav of next.uavs) {
    if (uav.state !== "on_station" || arrivedThisTurn.has(uav.id)) continue;
    uav.batteryPct = Math.max(0, roundCoord(uav.batteryPct - next.drainPerTurnOnStation));
    uav.turnsOnStation += 1;
    if (uav.batteryPct <= next.rtbThresholdPct) {
      uav.state = next.transitTurns > 0 ? "transit_back" : "recharging";
      uav.transitRemainingTurns = next.transitTurns;
      rtbIds.push(uav.id);
      eventsRu.push(
        `Ход ${next.turn}: ${uav.labelRu} (${uav.id}) достиг порога возврата (${uav.batteryPct}% <= ${next.rtbThresholdPct}%) — уходит на базу`
      );
    }
  }

  // 5. Заблаговременный вылет смены (правило 1/3):
  // учитываем активные БпЛА, которым ещё не пора сдавать смену (> reliefTriggerBatteryPct), и уже летящие на смену (transit_out)
  const healthyOnStation = next.uavs.filter(
    (u) => u.state === "on_station" && u.batteryPct > next.reliefTriggerBatteryPct
  ).length;
  const incomingCount = next.uavs.filter((u) => u.state === "transit_out").length;
  const neededLaunches = Math.max(0, next.desiredOnStation - (healthyOnStation + incomingCount));

  if (neededLaunches > 0) {
    const standbyPool = next.uavs
      .filter((u) => u.state === "standby")
      .sort((a, b) => {
        if (b.batteryPct !== a.batteryPct) return b.batteryPct - a.batteryPct;
        return a.id.localeCompare(b.id);
      });

    for (let i = 0; i < Math.min(neededLaunches, standbyPool.length); i++) {
      const relief = standbyPool[i];
      relief.sorties += 1;
      next.stats.totalLaunches += 1;
      if (next.transitTurns > 0) {
        relief.state = "transit_out";
        relief.transitRemainingTurns = next.transitTurns;
        eventsRu.push(
          `Ход ${next.turn}: Заблаговременный вылет смены ${relief.labelRu} (${relief.id}, заряд ${relief.batteryPct}%, подлёт ${next.transitTurns} ход.)`
        );
      } else {
        relief.state = "on_station";
        relief.transitRemainingTurns = 0;
        eventsRu.push(
          `Ход ${next.turn}: Немедленный выход смены ${relief.labelRu} (${relief.id}) на дежурство`
        );
      }
      launchedIds.push(relief.id);
    }
  }

  const onStationCount = next.uavs.filter((u) => u.state === "on_station").length;
  const coverageActive = onStationCount >= next.desiredOnStation;
  const coverageGap = !coverageActive;

  next.stats.totalTurns += 1;
  if (coverageActive) {
    next.stats.coveredTurns += 1;
  } else {
    next.stats.gapTurns += 1;
    eventsRu.push(
      `Ход ${next.turn}: ВНИМАНИЕ — разрыв покрытия БпЛА (${onStationCount}/${next.desiredOnStation} на дежурстве)`
    );
  }

  return {
    carousel: next,
    turn: next.turn,
    onStationCount,
    coverageActive,
    coverageGap,
    launchedIds,
    rtbIds,
    arrivedIds,
    eventsRu,
  };
}

// ---------------------------------------------------------------- 5. Планировщик операций с триггерами

function formatHLabel(currentTurn, hHourTurn) {
  const delta = currentTurn - hHourTurn;
  return delta >= 0 ? `Ч+${delta}` : `Ч${delta}`;
}

export function createOperationPlan(spec = {}) {
  if (!spec || typeof spec !== "object") {
    throw new TypeError("createOperationPlan: ожидается объект параметров");
  }
  const missions = Array.isArray(spec.missions)
    ? spec.missions.map((m) => createMission(m))
    : [];

  return {
    id: String(spec.id ?? "op_plan_1"),
    labelRu: String(spec.labelRu ?? "План операции"),
    side: String(spec.side ?? "ua"),
    hHourTurn: Math.round(toFiniteNumber(spec.hHourTurn, 0)),
    currentTurn: Math.round(toFiniteNumber(spec.currentTurn, 0)),
    availableUnitIds: uniqueStrings(spec.availableUnitIds),
    missions,
    timelineRu: Array.isArray(spec.timelineRu) ? [...spec.timelineRu] : [],
  };
}

export function stepOperationPlanner(plan, opts = {}) {
  if (!plan || typeof plan !== "object") {
    throw new TypeError("stepOperationPlanner: ожидается объект плана операции");
  }
  const next = deepClone(plan);
  const currentTurn =
    opts.currentTurn !== undefined && opts.currentTurn !== null
      ? Math.round(toFiniteNumber(opts.currentTurn, next.currentTurn + 1))
      : next.currentTurn + 1;
  next.currentTurn = currentTurn;

  const hLabel = formatHLabel(currentTurn, next.hHourTurn);
  const eventsRu = [];
  const activatedMissionIds = [];
  const completedMissionIds = [];
  const abortedMissionIds = [];
  const releasedUnitIds = [];

  const toComplete = new Set(uniqueStrings(opts.completedMissionIds));
  const toAbort = new Set(uniqueStrings(opts.abortedMissionIds));

  // Фаза 1: Завершение / отмена миссий и автоматическое освобождение подразделений
  for (const mission of next.missions) {
    let transitioned = false;
    if (toComplete.has(mission.id) && mission.status !== "satisfied") {
      mission.status = "satisfied";
      mission.statusRu = MISSION_STATUS_RU.satisfied;
      mission.progress = 1;
      mission.completedTurn = currentTurn;
      completedMissionIds.push(mission.id);
      transitioned = true;
    } else if (toAbort.has(mission.id) && mission.status !== "aborted") {
      mission.status = "aborted";
      mission.statusRu = MISSION_STATUS_RU.aborted;
      mission.completedTurn = currentTurn;
      abortedMissionIds.push(mission.id);
      transitioned = true;
    }

    const isEnded = mission.status === "satisfied" || mission.status === "aborted";
    if (isEnded && mission.releaseUnitsOnComplete && mission.assignedUnitIds.length > 0) {
      const freed = [...mission.assignedUnitIds];
      mission.formerUnitIds = uniqueStrings([...mission.formerUnitIds, ...freed]);
      mission.assignedUnitIds = [];
      for (const uId of freed) {
        if (!next.availableUnitIds.includes(uId)) {
          next.availableUnitIds.push(uId);
        }
        if (!releasedUnitIds.includes(uId)) {
          releasedUnitIds.push(uId);
        }
      }
      const msg = `${hLabel}: Миссия «${mission.nameRu}» (${mission.statusRu}); освобождены подразделения: ${freed.join(", ")}`;
      eventsRu.push(msg);
      next.timelineRu.push(msg);
    } else if (transitioned) {
      const msg = `${hLabel}: Миссия «${mission.nameRu}» перешла в статус «${mission.statusRu}»`;
      eventsRu.push(msg);
      next.timelineRu.push(msg);
    }
  }

  // Фаза 2: Проверка триггеров (Время «Ч» и зависимости AND/OR) для запланированных миссий
  const missionById = new Map(next.missions.map((m) => [m.id, m]));

  for (const mission of next.missions) {
    if (mission.status !== "planned") continue;

    const hasHTrigger = mission.hOffsetTurns !== null && mission.hOffsetTurns !== undefined;
    const deps = Array.isArray(mission.triggers?.dependsOn) ? mission.triggers.dependsOn : [];
    const hasDepTrigger = deps.length > 0;

    if (!hasHTrigger && !hasDepTrigger) continue;

    const hMet = !hasHTrigger || currentTurn >= next.hHourTurn + mission.hOffsetTurns;
    let depMet = true;
    const logic = mission.triggers?.logic === "OR" ? "OR" : "AND";

    if (hasDepTrigger) {
      const depResults = deps.map((dep) => {
        const ref = missionById.get(dep.missionId);
        return Boolean(ref && ref.status === (dep.status ?? "satisfied"));
      });
      depMet = logic === "OR" ? depResults.some(Boolean) : depResults.every(Boolean);
    }

    if (hMet && depMet) {
      mission.status = "active";
      mission.statusRu = MISSION_STATUS_RU.active;
      mission.activatedTurn = currentTurn;
      activatedMissionIds.push(mission.id);

      // Захват запрошенных свободных подразделений (включая только что освобождённые!)
      const claimed = [];
      if (Array.isArray(mission.requestedUnitIds) && mission.requestedUnitIds.length > 0) {
        for (const reqId of mission.requestedUnitIds) {
          const idx = next.availableUnitIds.indexOf(reqId);
          if (idx !== -1) {
            next.availableUnitIds.splice(idx, 1);
            if (!mission.assignedUnitIds.includes(reqId)) {
              mission.assignedUnitIds.push(reqId);
            }
            claimed.push(reqId);
          }
        }
      }

      const reasons = [];
      if (hasHTrigger) reasons.push(`время ${formatHLabel(next.hHourTurn + mission.hOffsetTurns, next.hHourTurn)}`);
      if (hasDepTrigger) {
        reasons.push(`триггер ${logic} (${deps.map((d) => d.missionId).join(", ")})`);
      }
      const claimSuffix = claimed.length > 0 ? `; выделены подразделения: ${claimed.join(", ")}` : "";
      const msg = `${hLabel}: Запущена миссия «${mission.nameRu}» [${reasons.join(" + ")}]${claimSuffix}`;
      eventsRu.push(msg);
      next.timelineRu.push(msg);
    }
  }

  return {
    plan: next,
    currentTurn,
    hLabel,
    activatedMissionIds,
    completedMissionIds,
    abortedMissionIds,
    releasedUnitIds,
    eventsRu,
  };
}

// ---------------------------------------------------------------- 6. Челночные грузовые рейсы (Cargo Sequence)

function normalizeCargoList(list) {
  if (!Array.isArray(list)) return [];
  return list.map((item, idx) => ({
    id: String(item.id ?? `cargo_${idx + 1}`),
    labelRu: String(item.labelRu ?? item.nameRu ?? item.id ?? `Груз-${idx + 1}`),
    count: Math.max(0, Math.floor(toFiniteNumber(item.count, 0))),
    unitWeightKg: Math.max(0, toFiniteNumber(item.unitWeightKg, 0)),
    unitVolumeM3: Math.max(0, toFiniteNumber(item.unitVolumeM3, 0)),
  }));
}

function addCargoItem(list, item, count) {
  if (count <= 0) return;
  const existing = list.find((x) => x.id === item.id);
  if (existing) {
    existing.count += count;
  } else {
    list.push({
      id: item.id,
      labelRu: item.labelRu,
      count,
      unitWeightKg: item.unitWeightKg,
      unitVolumeM3: item.unitVolumeM3,
    });
  }
}

function hasLoadableCargo(depotStock, maxWeightKg, maxVolumeM3) {
  for (const item of depotStock) {
    if (item.count <= 0) continue;
    if (item.unitWeightKg <= maxWeightKg + 1e-9 && item.unitVolumeM3 <= maxVolumeM3 + 1e-9) {
      return true;
    }
  }
  return false;
}

export function createCargoShuttle(spec = {}) {
  if (!spec || typeof spec !== "object") {
    throw new TypeError("createCargoShuttle: ожидается объект параметров");
  }
  const maxWeightKg = Math.max(0.001, toFiniteNumber(spec.maxWeightKg, 1000));
  const maxVolumeM3 = Math.max(0.001, toFiniteNumber(spec.maxVolumeM3, 5));
  const transitTurns = Math.max(0, Math.floor(toFiniteNumber(spec.transitTurns, 1)));
  const state = CARGO_SHUTTLE_STATES.includes(spec.state) ? spec.state : "loading_at_depot";

  return {
    id: String(spec.id ?? "cargo_shuttle_1"),
    labelRu: String(spec.labelRu ?? "Челночный рейс снабжения"),
    side: String(spec.side ?? "ua"),
    transportUnitId: String(spec.transportUnitId ?? "truck_1"),
    depotId: String(spec.depotId ?? "depot_1"),
    positionId: String(spec.positionId ?? "pos_1"),
    maxWeightKg,
    maxVolumeM3,
    transitTurns,
    turn: Math.max(0, Math.floor(toFiniteNumber(spec.turn, 0))),
    state,
    stateRu: CARGO_SHUTTLE_STATE_RU[state],
    transitRemainingTurns: Math.max(0, Math.floor(toFiniteNumber(spec.transitRemainingTurns, 0))),
    tripsCompleted: Math.max(0, Math.floor(toFiniteNumber(spec.tripsCompleted, 0))),
    totalWeightDeliveredKg: toFiniteNumber(spec.totalWeightDeliveredKg, 0),
    totalVolumeDeliveredM3: toFiniteNumber(spec.totalVolumeDeliveredM3, 0),
    depotStock: normalizeCargoList(spec.depotStock),
    inTransitCargo: normalizeCargoList(spec.inTransitCargo),
    deliveredStock: normalizeCargoList(spec.deliveredStock),
  };
}

export function stepCargoShuttle(shuttle) {
  if (!shuttle || typeof shuttle !== "object") {
    throw new TypeError("stepCargoShuttle: ожидается объект челночного рейса");
  }
  const next = deepClone(shuttle);
  next.turn += 1;

  const eventsRu = [];
  let loadedThisTurn = [];
  let deliveredThisTurn = [];

  if (next.state === "loading_at_depot") {
    let remWeight = next.maxWeightKg;
    let remVolume = next.maxVolumeM3;
    let totalLoadedCount = 0;
    let loadedWeight = 0;
    let loadedVolume = 0;

    for (const item of next.depotStock) {
      if (item.count <= 0) continue;
      const byWeight =
        item.unitWeightKg > 0
          ? Math.floor((remWeight + 1e-9) / item.unitWeightKg)
          : item.count;
      const byVolume =
        item.unitVolumeM3 > 0
          ? Math.floor((remVolume + 1e-9) / item.unitVolumeM3)
          : item.count;
      const take = Math.max(0, Math.min(item.count, byWeight, byVolume));
      if (take > 0) {
        item.count -= take;
        addCargoItem(next.inTransitCargo, item, take);
        loadedThisTurn.push({ id: item.id, labelRu: item.labelRu, count: take });
        const w = take * item.unitWeightKg;
        const v = take * item.unitVolumeM3;
        remWeight = Math.max(0, remWeight - w);
        remVolume = Math.max(0, remVolume - v);
        loadedWeight += w;
        loadedVolume += v;
        totalLoadedCount += take;
      }
    }

    if (totalLoadedCount > 0) {
      if (next.transitTurns > 0) {
        next.state = "transit_to_position";
        next.transitRemainingTurns = next.transitTurns;
      } else {
        next.state = "unloading_at_position";
        next.transitRemainingTurns = 0;
      }
      eventsRu.push(
        `Ход ${next.turn}: ${next.transportUnitId} загружен на складе ${next.depotId} (${roundCoord(loadedWeight)}/${next.maxWeightKg} кг, ${roundCoord(loadedVolume)}/${next.maxVolumeM3} м³) и убывает на ${next.positionId}`
      );
    } else {
      next.state = "idle_complete";
      eventsRu.push(
        `Ход ${next.turn}: На складе ${next.depotId} не осталось груза, доступного к погрузке — челночные рейсы завершены`
      );
    }
  } else if (next.state === "transit_to_position") {
    next.transitRemainingTurns = Math.max(0, next.transitRemainingTurns - 1);
    if (next.transitRemainingTurns <= 0) {
      next.state = "unloading_at_position";
      eventsRu.push(`Ход ${next.turn}: ${next.transportUnitId} прибыл на позицию ${next.positionId} для разгрузки`);
    }
  } else if (next.state === "unloading_at_position") {
    let delWeight = 0;
    let delVolume = 0;
    for (const item of next.inTransitCargo) {
      if (item.count <= 0) continue;
      addCargoItem(next.deliveredStock, item, item.count);
      deliveredThisTurn.push({ id: item.id, labelRu: item.labelRu, count: item.count });
      delWeight += item.count * item.unitWeightKg;
      delVolume += item.count * item.unitVolumeM3;
    }
    next.inTransitCargo = [];
    next.tripsCompleted += 1;
    next.totalWeightDeliveredKg = roundCoord(next.totalWeightDeliveredKg + delWeight);
    next.totalVolumeDeliveredM3 = roundCoord(next.totalVolumeDeliveredM3 + delVolume);

    const moreCargo = hasLoadableCargo(next.depotStock, next.maxWeightKg, next.maxVolumeM3);
    if (moreCargo) {
      if (next.transitTurns > 0) {
        next.state = "transit_to_depot";
        next.transitRemainingTurns = next.transitTurns;
      } else {
        next.state = "loading_at_depot";
        next.transitRemainingTurns = 0;
      }
      eventsRu.push(
        `Ход ${next.turn}: Рейс #${next.tripsCompleted} разгружен на ${next.positionId} (${roundCoord(delWeight)} кг, ${roundCoord(delVolume)} м³); возврат на склад ${next.depotId}`
      );
    } else {
      next.state = "idle_complete";
      eventsRu.push(
        `Ход ${next.turn}: Рейс #${next.tripsCompleted} разгружен на ${next.positionId} (${roundCoord(delWeight)} кг, ${roundCoord(delVolume)} м³); весь груз доставлен`
      );
    }
  } else if (next.state === "transit_to_depot") {
    next.transitRemainingTurns = Math.max(0, next.transitRemainingTurns - 1);
    if (next.transitRemainingTurns <= 0) {
      next.state = "loading_at_depot";
      eventsRu.push(`Ход ${next.turn}: ${next.transportUnitId} вернулся на склад ${next.depotId} под погрузку`);
    }
  }

  next.stateRu = CARGO_SHUTTLE_STATE_RU[next.state];
  const remainingDepotUnits = next.depotStock.reduce((acc, it) => acc + it.count, 0);

  return {
    shuttle: next,
    state: next.state,
    stateRu: next.stateRu,
    tripsCompleted: next.tripsCompleted,
    loadedThisTurn,
    deliveredThisTurn,
    remainingDepotUnits,
    eventsRu,
  };
}

// ---------------------------------------------------------------- 7. Разделение и слияние наземных подразделений

function splitNumericPool(pool, share, overrides = null) {
  if (pool === undefined || pool === null) return [pool, pool];
  if (typeof pool === "number") {
    const total = Math.max(0, Math.round(pool));
    const det =
      typeof overrides === "number"
        ? Math.max(0, Math.min(total, Math.round(overrides)))
        : Math.max(0, Math.min(total, Math.round(total * share)));
    return [total - det, det];
  }
  if (typeof pool === "object" && !Array.isArray(pool)) {
    const parentOut = {};
    const detachOut = {};
    for (const k of Object.keys(pool)) {
      const val = pool[k];
      if (typeof val === "number") {
        const total = Math.max(0, Math.round(val));
        const ov = overrides && typeof overrides === "object" ? overrides[k] : undefined;
        const det =
          typeof ov === "number"
            ? Math.max(0, Math.min(total, Math.round(ov)))
            : Math.max(0, Math.min(total, Math.round(total * share)));
        parentOut[k] = total - det;
        detachOut[k] = det;
      } else if (val && typeof val === "object" && !Array.isArray(val)) {
        const [pSub, dSub] = splitNumericPool(val, share, overrides?.[k]);
        parentOut[k] = pSub;
        detachOut[k] = dSub;
      } else {
        parentOut[k] = deepClone(val);
        detachOut[k] = deepClone(val);
      }
    }
    return [parentOut, detachOut];
  }
  return [deepClone(pool), deepClone(pool)];
}

export function mergeNumericPool(poolA, poolB) {
  if (poolA === undefined || poolA === null) return deepClone(poolB);
  if (poolB === undefined || poolB === null) return deepClone(poolA);
  if (typeof poolA === "number" && typeof poolB === "number") {
    return Math.round(poolA) + Math.round(poolB);
  }
  if (typeof poolA === "object" && typeof poolB === "object" && !Array.isArray(poolA) && !Array.isArray(poolB)) {
    const keys = new Set([...Object.keys(poolA), ...Object.keys(poolB)]);
    const out = {};
    for (const k of keys) {
      const va = poolA[k];
      const vb = poolB[k];
      if (typeof va === "number" || typeof vb === "number") {
        out[k] = Math.round(toFiniteNumber(va, 0)) + Math.round(toFiniteNumber(vb, 0));
      } else if (va && vb && typeof va === "object" && typeof vb === "object") {
        out[k] = mergeNumericPool(va, vb);
      } else {
        out[k] = deepClone(va !== undefined ? va : vb);
      }
    }
    return out;
  }
  return deepClone(poolA);
}

export function splitUnit(unit, spec = {}) {
  if (!unit || typeof unit !== "object") {
    throw new TypeError("splitUnit: ожидается объект подразделения");
  }
  if (!Array.isArray(unit.soldiers) || unit.soldiers.length < 2) {
    throw new Error("Невозможно разделить подразделение: требуется минимум 2 бойца");
  }

  const soldiers = unit.soldiers.map(deepClone);
  const idSet = new Set();
  for (const s of soldiers) {
    const sId = String(s.id);
    if (idSet.has(sId)) {
      throw new Error(`Обнаружен дубликат идентификатора бойца: ${sId}`);
    }
    idSet.add(sId);
  }

  let detachIndices = [];
  if (Array.isArray(spec.soldierIds) && spec.soldierIds.length > 0) {
    const reqIds = uniqueStrings(spec.soldierIds);
    if (reqIds.length !== spec.soldierIds.length) {
      throw new Error("В списке soldierIds присутствуют повторяющиеся идентификаторы");
    }
    for (const reqId of reqIds) {
      const idx = soldiers.findIndex((s) => String(s.id) === reqId);
      if (idx === -1) {
        throw new Error(`Боец ${reqId} не найден в подразделении ${unit.id}`);
      }
      detachIndices.push(idx);
    }
  } else if (Array.isArray(spec.roles) && spec.roles.length > 0) {
    const roleSet = new Set(spec.roles.map(String));
    const maxCount =
      Number.isInteger(spec.count) && spec.count > 0 ? spec.count : soldiers.length - 1;
    for (let i = 0; i < soldiers.length && detachIndices.length < maxCount; i++) {
      if (roleSet.has(String(soldiers[i].role ?? ""))) {
        detachIndices.push(i);
      }
    }
  } else {
    const count =
      spec.count !== undefined && spec.count !== null
        ? Math.floor(toFiniteNumber(spec.count, 0))
        : Math.floor(soldiers.length / 2);
    if (count <= 0 || count >= soldiers.length) {
      throw new Error(
        `Недопустимый размер выделяемой группы: ${count} из ${soldiers.length} (обе части должны иметь >= 1 бойца)`
      );
    }
    if (spec.pickFrom === "start") {
      for (let i = 0; i < count; i++) detachIndices.push(i);
    } else {
      for (let i = soldiers.length - count; i < soldiers.length; i++) detachIndices.push(i);
    }
  }

  if (detachIndices.length <= 0 || detachIndices.length >= soldiers.length) {
    throw new Error(
      `Недопустимое разделение подразделения: выделено ${detachIndices.length} из ${soldiers.length} бойцов`
    );
  }

  const detachIndexSet = new Set(detachIndices);
  const parentSoldiers = [];
  const detachmentSoldiers = [];
  for (let i = 0; i < soldiers.length; i++) {
    if (detachIndexSet.has(i)) {
      detachmentSoldiers.push(soldiers[i]);
    } else {
      parentSoldiers.push(soldiers[i]);
    }
  }

  const defaultShare = detachmentSoldiers.length / soldiers.length;
  const ammoShare =
    spec.ammoShare !== undefined
      ? Math.max(0, Math.min(1, toFiniteNumber(spec.ammoShare, defaultShare)))
      : defaultShare;
  const resourceShare =
    spec.resourceShare !== undefined
      ? Math.max(0, Math.min(1, toFiniteNumber(spec.resourceShare, defaultShare)))
      : defaultShare;

  const [parentAmmo, detachAmmo] = splitNumericPool(unit.ammo, ammoShare, spec.ammoOverrides);
  const [parentResources, detachResources] = splitNumericPool(
    unit.resources,
    resourceShare,
    spec.resourceOverrides
  );
  const [parentSupplies, detachSupplies] = splitNumericPool(
    unit.supplies,
    resourceShare,
    spec.supplyOverrides
  );

  const parent = deepClone(unit);
  parent.soldiers = parentSoldiers;
  if (unit.ammo !== undefined) parent.ammo = parentAmmo;
  if (unit.resources !== undefined) parent.resources = parentResources;
  if (unit.supplies !== undefined) parent.supplies = parentSupplies;
  if (typeof parent.strength === "number") parent.strength = parentSoldiers.length;

  const detachment = deepClone(unit);
  detachment.id = String(spec.detachmentId ?? `${unit.id}_det`);
  detachment.nameRu = String(
    spec.detachmentNameRu ?? `${unit.nameRu ?? unit.name ?? unit.id} (дозор)`
  );
  if (detachment.name !== undefined) {
    detachment.name = String(spec.detachmentName ?? detachment.nameRu);
  }
  detachment.splitFromId = String(unit.id);
  detachment.soldiers = detachmentSoldiers;
  if (unit.ammo !== undefined) detachment.ammo = detachAmmo;
  if (unit.resources !== undefined) detachment.resources = detachResources;
  if (unit.supplies !== undefined) detachment.supplies = detachSupplies;
  if (typeof detachment.strength === "number") detachment.strength = detachmentSoldiers.length;

  return {
    parent,
    detachment,
    reasonRu: `Подразделение ${unit.id} разделено: основная группа (${parentSoldiers.length} бойц.) и выделенная группа ${detachment.id} (${detachmentSoldiers.length} бойц.)`,
  };
}

export function mergeUnits(unitA, unitB, opts = {}) {
  if (!unitA || !unitB || typeof unitA !== "object" || typeof unitB !== "object") {
    throw new TypeError("mergeUnits: ожидаются два объекта подразделений");
  }
  if (String(unitA.id) === String(unitB.id)) {
    throw new Error(`Невозможно объединить подразделение ${unitA.id} само с собой`);
  }
  if (String(unitA.side ?? "") !== String(unitB.side ?? "")) {
    throw new Error(
      `Невозможно объединить подразделения разных сторон (${unitA.side} и ${unitB.side})`
    );
  }
  const typeA = unitA.unitType ?? unitA.category ?? null;
  const typeB = unitB.unitType ?? unitB.category ?? null;
  if (!opts.allowMixedType && typeA && typeB && String(typeA) !== String(typeB)) {
    throw new Error(
      `Невозможно объединить неоднородные подразделения (${typeA} и ${typeB})`
    );
  }

  const soldiersA = Array.isArray(unitA.soldiers) ? unitA.soldiers.map(deepClone) : [];
  const soldiersB = Array.isArray(unitB.soldiers) ? unitB.soldiers.map(deepClone) : [];

  const seenIds = new Set();
  for (const s of [...soldiersA, ...soldiersB]) {
    const sId = String(s.id);
    if (seenIds.has(sId)) {
      throw new Error(`Обнаружено дублирование бойца ${sId} при слиянии подразделений`);
    }
    seenIds.add(sId);
  }

  const mergedSoldiers = [...soldiersA, ...soldiersB];
  const merged = deepClone(unitA);
  merged.id = String(opts.mergedId ?? unitA.id);
  if (opts.mergedNameRu) merged.nameRu = String(opts.mergedNameRu);
  merged.soldiers = mergedSoldiers;
  if (unitA.ammo !== undefined || unitB.ammo !== undefined) {
    merged.ammo = mergeNumericPool(unitA.ammo, unitB.ammo);
  }
  if (unitA.resources !== undefined || unitB.resources !== undefined) {
    merged.resources = mergeNumericPool(unitA.resources, unitB.resources);
  }
  if (unitA.supplies !== undefined || unitB.supplies !== undefined) {
    merged.supplies = mergeNumericPool(unitA.supplies, unitB.supplies);
  }
  if (typeof merged.strength === "number" || typeof unitB.strength === "number") {
    merged.strength = mergedSoldiers.length;
  }
  merged.mergedFromIds = [String(unitA.id), String(unitB.id)];

  return {
    merged,
    mergedFromIds: [String(unitA.id), String(unitB.id)],
    totalSoldiers: mergedSoldiers.length,
    reasonRu: `Подразделения ${unitA.id} (${soldiersA.length} бойц.) и ${unitB.id} (${soldiersB.length} бойц.) объединены в ${merged.id} (${mergedSoldiers.length} бойц.)`,
  };
}

// ---------------------------------------------------------------- Сериализация (JSON round-trip)

export function serializeMissionPlannerState(state) {
  return JSON.stringify({
    schema: MISSION_PLANNER_SCHEMA,
    version: MISSION_PLANNER_VERSION,
    state: deepClone(state),
  });
}

export function deserializeMissionPlannerState(json) {
  const parsed = typeof json === "string" ? JSON.parse(json) : json;
  if (!parsed || parsed.schema !== MISSION_PLANNER_SCHEMA) {
    throw new Error("Некорректный формат сериализованного состояния планировщика миссий");
  }
  return deepClone(parsed.state);
}
