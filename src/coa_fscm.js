// src/coa_fscm.js — Редактор замысла (COA), меры координации огневой поддержки (FSCM) и предварительные
// приказы нативно на непрерывных метрических координатах MGRS (пакет паритета 3).
// Переносит идеи wargamer-lab/engine/coa_editor.js, coa_fscm_zones.js, coa_preliminary_orders.js без гексов:
// зоны — круги (центр MGRS + радиус в метрах), полигоны (вершины MGRS), рубежи — ломаные в MGRS.
// Предварительные приказы совместимы с src/order_queue.js (planned: true).
// Чистый детерминированный ES-модуль без DOM, состояние JSON-сериализуемо.

import { toMetricPoint, metricDistance, isPointInZone, distanceToZoneM, describeMetricPoint } from "./victory.js";
import { utmToLatLon, latLonToUtm } from "./mgrs.js";
import { resolveBattleFrame, plainBattleFrame, contextBattleFrame, scopedBattleFrame } from "./battle_grid_frame.js";

export const COA_FSCM_SCHEMA = "frago-mgrs-coa-fscm-v1";
export const COA_FSCM_VERSION = "1.0.0";

export const FSCM_KINDS = Object.freeze({
  NFA: "NFA",
  RFA: "RFA",
  FFA: "FFA",
  FSCL: "FSCL",
  CFL: "CFL",
  RFL: "RFL",
  KILL_BOX: "kill_box",
});

export const FSCM_KIND_LABEL_RU = Object.freeze({
  NFA: "Запретная зона огня (NFA)",
  RFA: "Ограниченная зона огня (RFA)",
  FFA: "Зона свободного огня (FFA)",
  FSCL: "Рубеж координации огневой поддержки (FSCL)",
  CFL: "Рубеж согласованного огня (CFL)",
  RFL: "Рубеж ограничения огня (RFL)",
  kill_box: "Зона поражения (kill box)",
});

export const FSCM_LINE_KINDS = Object.freeze(["FSCL", "CFL", "RFL"]);
export const DEFAULT_LINE_TOLERANCE_M = 25;

export const COA_GRAPHIC_KINDS = Object.freeze({
  axis_of_advance: "Направление наступления",
  phase_line: "Рубеж регулирования",
  objective: "Объект (рубеж) овладения",
  boundary: "Разграничительная линия",
  support_by_fire: "Позиция поддержки огнём",
  assembly_area: "Район сосредоточения",
  engagement_area: "Район огневого поражения",
  nai: "Район особого внимания разведки (NAI)",
  tai: "Район целеуказания (TAI)",
});

export const COA_POSTURES = Object.freeze({
  defend: "Оборона", attack: "Наступление", ambush: "Засада", recon: "Разведка", counterattack: "Контратака",
});

function clone(o) { return o === undefined ? undefined : JSON.parse(JSON.stringify(o)); }
function isNum(n) { return typeof n === "number" && Number.isFinite(n); }
function isInt(n) { return typeof n === "number" && Number.isInteger(n); }
function r1(v) { return Math.round(v * 10) / 10; }

// ---------------------------------------------------------------------------
// Метрическая сетка
// ---------------------------------------------------------------------------

function reprojectToRef(p, ref) {
  const ll = utmToLatLon(p.zone, p.hemisphere, p.e, p.n);
  const re = latLonToUtm(ll.lat, ll.lon, { zone: ref.zone });
  let n = re.northingM;
  if (ref.hemisphere === "N" && re.hemisphere === "S") n -= 10000000;
  if (ref.hemisphere === "S" && re.hemisphere === "N") n += 10000000;
  return { e: re.eastingM, n };
}

function gridOf(pos, ref) {
  const p = toMetricPoint(pos);
  if (p.kind === "utm") {
    if (!ref || (p.zone === ref.zone && p.hemisphere === ref.hemisphere)) return { e: p.e, n: p.n };
    return reprojectToRef(p, ref);
  }
  return { e: p.e, n: p.n, metric: p.kind === "metric" };
}

function refOf(points) {
  const scoped = scopedBattleFrame();
  if (scoped) return scoped;
  for (const p of points) {
    try { const m = toMetricPoint(p); if (m.kind === "utm") return m; } catch { /* пропуск */ }
  }
  return null;
}

function toGridList(points, ref) {
  return points.map((p) => {
    const m = toMetricPoint(p);
    if (m.kind === "utm" && ref && (m.zone !== ref.zone || m.hemisphere !== ref.hemisphere)) {
      return reprojectToRef(m, ref);
    }
    return { e: m.e, n: m.n };
  });
}

/** Расстояние от точки до отрезка, м. */
export function pointToSegmentDistanceM(p, a, b) {
  const ref = refOf([a, b, p]);
  const P = gridOf(p, ref), A = gridOf(a, ref), B = gridOf(b, ref);
  const dx = B.e - A.e, dy = B.n - A.n;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((P.e - A.e) * dx + (P.n - A.n) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(P.e - (A.e + t * dx), P.n - (A.n + t * dy));
}

function linePointsOf(zone) {
  const v = zone.points || zone.line || zone.polyline || zone.vertices;
  return Array.isArray(v) ? v : null;
}

/** Ближайший отрезок ломаной: { distanceM, index, t, a, b }. */
export function nearestSegmentOnLine(pos, points) {
  const ref = refOf([pos, ...points]);
  const P = toGridList([pos], ref)[0];
  const G = toGridList(points, ref);
  let best = { distanceM: Infinity, index: -1, t: 0 };
  for (let i = 0; i + 1 < G.length; i++) {
    const A = G[i], B = G[i + 1];
    const dx = B.e - A.e, dy = B.n - A.n;
    const l2 = dx * dx + dy * dy;
    let t = l2 > 0 ? ((P.e - A.e) * dx + (P.n - A.n) * dy) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(P.e - (A.e + t * dx), P.n - (A.n + t * dy));
    if (d < best.distanceM - 1e-9) best = { distanceM: d, index: i, t, cross: dx * (P.n - A.n) - dy * (P.e - A.e), segLen: Math.sqrt(l2) };
  }
  return best;
}

/** Расстояние от точки до ломаной, м. */
export function distanceToLineM(pos, points) {
  if (!Array.isArray(points) || points.length === 0) return Infinity;
  if (points.length === 1) return metricDistance(pos, points[0]);
  return nearestSegmentOnLine(pos, points).distanceM;
}

/**
 * Сторона точки относительно ломаной (по ближайшему отрезку, направление от первой вершины к последней):
 * "left" — слева по ходу ломаной, "right" — справа, "on" — на линии (в пределах epsM).
 */
export function sideOfLine(pos, points, epsM = 0.5) {
  if (!Array.isArray(points) || points.length < 2) return { side: "unknown", distanceM: Infinity, signedDistanceM: 0 };
  const ns = nearestSegmentOnLine(pos, points);
  const signed = ns.segLen > 0 ? ns.cross / ns.segLen : 0;
  const side = Math.abs(signed) <= epsM ? "on" : (signed > 0 ? "left" : "right");
  return { side, distanceM: ns.distanceM, signedDistanceM: signed, segmentIndex: ns.index };
}

// ---------------------------------------------------------------------------
// FSCM: зоны
// ---------------------------------------------------------------------------

export function normalizeFscmKind(kind) {
  if (typeof kind !== "string") return null;
  const k = kind.trim();
  const up = k.toUpperCase();
  if (up === "NFA" || up === "RFA" || up === "FFA" || up === "FSCL" || up === "CFL" || up === "RFL") return up;
  if (k.toLowerCase().replace(/[-\s]/g, "_") === "kill_box" || up === "KILLBOX") return "kill_box";
  return null;
}

function polygonOf(z) {
  const v = z.polygon || z.vertices;
  return Array.isArray(v) && v.length >= 3 ? v : null;
}

/** createFscmZone(spec) — нормализованная JSON-сериализуемая зона/рубеж FSCM. */
export function createFscmZone(spec = {}) {
  const kind = normalizeFscmKind(spec.kind ?? spec.type);
  if (!kind) throw new RangeError("Неизвестный тип меры координации огня: " + String(spec.kind ?? spec.type));
  const zone = {
    id: spec.id ?? null,
    kind,
    labelRu: spec.labelRu ?? FSCM_KIND_LABEL_RU[kind],
    nameRu: spec.nameRu ?? spec.customName ?? null,
    side: spec.side ?? "both",
    active: spec.active !== false,
    reasonRu: spec.reasonRu ?? null,
    shape: null,
  };
  if (FSCM_LINE_KINDS.includes(kind)) {
    const pts = linePointsOf(spec);
    if (!pts || pts.length < 2) throw new RangeError(FSCM_KIND_LABEL_RU[kind] + ": требуется ломаная минимум из 2 точек MGRS.");
    zone.shape = "polyline";
    zone.points = clone(pts);
    zone.toleranceM = isNum(spec.toleranceM) ? Math.max(0, spec.toleranceM) : DEFAULT_LINE_TOLERANCE_M;
    // Сторона, на которой находятся свои войска (относительно направления ломаной).
    zone.friendlySide = spec.friendlySide === "left" || spec.friendlySide === "right" ? spec.friendlySide : null;
  } else {
    const poly = polygonOf(spec);
    if (poly) {
      zone.shape = "polygon";
      zone.polygon = clone(poly);
    } else {
      const center = spec.center ?? spec.mgrs ?? (typeof spec.position !== "undefined" ? spec.position : null);
      const radiusM = isNum(spec.radiusM) ? spec.radiusM : (isNum(spec.radius) ? spec.radius : null);
      if (center === null || radiusM === null || radiusM <= 0) {
        throw new RangeError(FSCM_KIND_LABEL_RU[kind] + ": требуется круг (центр MGRS + радиус в метрах) или полигон (≥ 3 вершин).");
      }
      toMetricPoint(center);
      zone.shape = "circle";
      zone.center = clone(center);
      zone.radiusM = radiusM;
    }
  }
  if (kind === "kill_box") {
    const st = String(spec.status ?? (spec.open === false ? "closed" : "active")).toLowerCase();
    zone.status = st === "closed" || st === "inactive" ? "closed" : "active";
  }
  if (kind === "RFA") zone.coordinationApproved = spec.coordinationApproved === true;
  if (kind === "RFL") zone.fireAcrossApproved = spec.fireAcrossApproved === true || spec.coordinationApproved === true;
  return zone;
}

export function createFscmZoneStore(initialZones = []) {
  const store = { schema: COA_FSCM_SCHEMA, version: COA_FSCM_VERSION, nextSeq: 1, zones: [], logEntries: [] };
  for (const z of initialZones || []) addFscmZone(store, z);
  return store;
}

function zoneList(storeOrZones) {
  if (Array.isArray(storeOrZones)) return storeOrZones;
  if (storeOrZones && Array.isArray(storeOrZones.zones)) return storeOrZones.zones;
  if (storeOrZones && Array.isArray(storeOrZones.fscmZones)) return storeOrZones.fscmZones;
  return [];
}

export function addFscmZone(store, spec = {}) {
  const zone = createFscmZone(spec);
  if (!store || !Array.isArray(store.zones)) throw new TypeError("Хранилище зон FSCM не задано.");
  if (!isInt(store.nextSeq)) store.nextSeq = store.zones.length + 1;
  if (!zone.id) zone.id = "fscm_" + String(store.nextSeq).padStart(3, "0");
  if (store.zones.some((z) => z.id === zone.id)) {
    const reason = "Зона FSCM с идентификатором " + zone.id + " уже существует.";
    return { ok: false, reason, zone: null, logEntries: [{ category: "FSCM", text: reason }] };
  }
  store.nextSeq += 1;
  store.zones.push(zone);
  const text = "Добавлена мера координации огня: " + FSCM_KIND_LABEL_RU[zone.kind] + (zone.nameRu ? " «" + zone.nameRu + "»" : "") + " [" + zone.id + "], геометрия — " +
    (zone.shape === "circle" ? "круг радиусом " + zone.radiusM + " м" : zone.shape === "polygon" ? "полигон из " + zone.polygon.length + " вершин" : "ломаная из " + zone.points.length + " точек") + ".";
  const entry = { category: "FSCM", text, details: { id: zone.id, kind: zone.kind } };
  if (Array.isArray(store.logEntries)) store.logEntries.push(entry);
  return { ok: true, zone: clone(zone), logEntries: [clone(entry)] };
}

export function removeFscmZone(store, id) {
  if (!store || !Array.isArray(store.zones)) throw new TypeError("Хранилище зон FSCM не задано.");
  const i = store.zones.findIndex((z) => z.id === id);
  if (i < 0) return { ok: false, reason: "Зона FSCM " + id + " не найдена.", logEntries: [] };
  const [z] = store.zones.splice(i, 1);
  const entry = { category: "FSCM", text: "Удалена мера координации огня " + FSCM_KIND_LABEL_RU[z.kind] + " [" + id + "]." };
  if (Array.isArray(store.logEntries)) store.logEntries.push(entry);
  return { ok: true, zone: clone(z), logEntries: [clone(entry)] };
}

function zoneSideApplies(zone, firingSide) {
  if (!firingSide) return true;
  const zs = zone.side ?? "both";
  return zs === "both" || zs === firingSide;
}

function zoneLabel(z) {
  return FSCM_KIND_LABEL_RU[z.kind] + (z.nameRu ? " «" + z.nameRu + "»" : "") + (z.id ? " [" + z.id + "]" : "");
}

/** Попадание цели (с радиусом разлёта blastRadiusM) в зону/рубеж. */
export function locateTargetAgainstZone(targetPos, zone, opts = {}) {
  const blast = isNum(opts.blastRadiusM) ? Math.max(0, opts.blastRadiusM) : 0;
  if (zone.shape === "polyline" || FSCM_LINE_KINDS.includes(zone.kind)) {
    const pts = linePointsOf(zone) || [];
    const tol = (isNum(zone.toleranceM) ? zone.toleranceM : DEFAULT_LINE_TOLERANCE_M) + blast;
    const frame = resolveBattleFrame({ opts, state: zone, required: false });
    const conv = (p) => {
      if (!frame) return p;
      const m = toMetricPoint(p);
      if (m.kind !== "utm" || (m.zone === frame.zone && m.hemisphere === frame.hemisphere)) return p;
      const g = reprojectToRef(m, frame);
      return { zone: frame.zone, hemisphere: frame.hemisphere, eastingM: g.e, northingM: g.n };
    };
    const s = frame ? sideOfLine(conv(targetPos), pts.map(conv)) : sideOfLine(targetPos, pts);
    return { hit: s.distanceM <= tol + 1e-6, distanceM: s.distanceM, sideOfLine: s.side, signedDistanceM: s.signedDistanceM, geometry: "polyline" };
  }
  const geom = zone.shape === "polygon" || polygonOf(zone) ? { polygon: polygonOf(zone) } : { center: zone.center, radiusM: zone.radiusM };
  const declared = resolveBattleFrame({ opts, state: zone, required: false });
  const f = declared ? plainBattleFrame(declared) : null;
  const inside = f ? isPointInZone(targetPos, geom, f) : isPointInZone(targetPos, geom);
  const d = f ? distanceToZoneM(targetPos, geom, f) : distanceToZoneM(targetPos, geom);
  const byBlast = !inside && blast > 0 && d <= blast + 1e-6;
  return { hit: inside || byBlast, inside, distanceM: d, byBlastRadius: byBlast, geometry: geom.polygon ? "polygon" : "circle" };
}

const PRECEDENCE = Object.freeze({ NFA: 0, RFA: 1, kill_box: 2, FFA: 3, FSCL: 4, CFL: 5, RFL: 6 });

/**
 * checkFireSupportAgainstFscm(targetPos, fscmZones, opts)
 * opts: { side, blastRadiusM, clearance | coordinationApproved, clearedZoneIds, overrideNfa, turn }
 * Возвращает { allowed, status: "blocked"|"warning"|"allowed", matchedZones, warnings, reason, ... }.
 * Приоритет: NFA > RFA > kill_box / FFA; рубежи FSCL/CFL оцениваются по стороне линии.
 */
export function checkFireSupportAgainstFscm(targetPos, fscmZones, opts = {}) {
  const zones = zoneList(fscmZones);
  const warnings = [];
  const logEntries = [];
  let target;
  try {
    toMetricPoint(targetPos);
    target = targetPos && targetPos.side !== undefined && targetPos.position !== undefined ? targetPos.position : targetPos;
    toMetricPoint(target);
  } catch {
    const reason = "Некорректные координаты цели для проверки мер координации огня (FSCM).";
    return { allowed: false, status: "blocked", matchedZones: [], warnings: [reason], reason, requiresClearance: false, logEntries: [{ category: "FSCM", text: reason }] };
  }
  const clearance = opts.clearance === true || opts.coordinationApproved === true || opts.cleared === true;
  const clearedIds = new Set(Array.isArray(opts.clearedZoneIds) ? opts.clearedZoneIds : []);
  const matched = [];
  for (const raw of zones) {
    if (!raw || raw.active === false) continue;
    const kind = normalizeFscmKind(raw.kind ?? raw.type);
    if (!kind) continue;
    const z = raw.kind === kind && raw.shape ? raw : (() => { try { return { ...createFscmZone({ ...raw, kind }), id: raw.id ?? null }; } catch { return null; } })();
    if (!z) continue;
    if (!zoneSideApplies(z, opts.side)) continue;
    const loc = locateTargetAgainstZone(target, z, opts);
    const rec = {
      id: z.id ?? null, kind, labelRu: zoneLabel(z), geometry: loc.geometry,
      distanceM: r1(loc.distanceM), byBlastRadius: Boolean(loc.byBlastRadius),
    };
    if (loc.geometry === "polyline") {
      rec.sideOfLine = loc.sideOfLine;
      rec.signedDistanceM = r1(loc.signedDistanceM);
      rec.friendlySide = z.friendlySide ?? null;
      rec.onLine = loc.hit;
      // Рубеж учитывается всегда (для определения стороны), даже если цель не на самой линии.
      matched.push({ ...rec, zone: z });
      continue;
    }
    if (loc.hit) matched.push({ ...rec, zone: z });
  }
  matched.sort((a, b) => (PRECEDENCE[a.kind] - PRECEDENCE[b.kind]) || String(a.id ?? "").localeCompare(String(b.id ?? "")));

  const notes = [];
  let lineWarning = null;
  for (const m of matched) {
    if (m.kind !== "FSCL" && m.kind !== "CFL") continue;
    const z = m.zone;
    if (m.kind === "FSCL") {
      if (!z.friendlySide) {
        notes.push(zoneLabel(z) + ": цель в " + m.distanceM + " м от рубежа, сторона своих войск для рубежа не задана — координация по обстановке.");
      } else if (m.sideOfLine === z.friendlySide) {
        lineWarning = lineWarning || { m, text: "Цель находится по свою сторону " + zoneLabel(z) + " (" + m.distanceM + " м от рубежа): огонь за рубежом координации в сторону своих войск требует согласования." };
      } else if (m.sideOfLine === "on") {
        lineWarning = lineWarning || { m, text: "Цель на " + zoneLabel(z) + ": требуется согласование огня." };
      } else {
        notes.push("Цель за " + zoneLabel(z) + " (" + m.distanceM + " м): огонь по ту сторону рубежа не требует согласования с наземными силами.");
      }
    } else {
      if (z.friendlySide && m.sideOfLine === z.friendlySide) {
        lineWarning = lineWarning || { m, text: "Цель по свою сторону " + zoneLabel(z) + " (" + m.distanceM + " м): огонь в пределах рубежа согласованного огня требует согласования." };
      } else {
        notes.push(zoneLabel(z) + ": цель " + (m.sideOfLine === "on" ? "на рубеже" : "по сторону противника") + " (" + m.distanceM + " м).");
      }
    }
  }

  const matchedZones = matched.map(({ zone, ...rest }) => rest);
  const finish = (res) => {
    const text = res.reason;
    logEntries.push({ turn: opts.turn ?? null, side: opts.side ?? null, category: "FSCM", text, details: { status: res.status, matched: matchedZones.map((m) => m.id) } });
    return { ...res, matchedZones, warnings, notes, requiresClearance: Boolean(res.requiresClearance), logEntries };
  };

  // RFL: огонь через рубеж ограничения огня (по сторону, противоположную своим войскам) требует разрешения.
  let rflWarning = null;
  for (const m of matched) {
    if (m.kind !== "RFL") continue;
    const z = m.zone;
    const approved = z.fireAcrossApproved === true || clearance || clearedIds.has(m.id);
    if (approved) {
      notes.push(zoneLabel(z) + ": огонь через рубеж разрешён.");
      continue;
    }
    if (!z.friendlySide) {
      rflWarning = rflWarning || { m, text: "Цель в " + m.distanceM + " м от " + zoneLabel(z) + ": сторона своих войск для рубежа не задана — огонь через рубеж ограничения огня требует разрешения." };
    } else if (m.sideOfLine !== z.friendlySide) {
      rflWarning = rflWarning || { m, text: "Цель за " + zoneLabel(z) + " (" + m.distanceM + " м): огонь через рубеж ограничения огня требует разрешения установившего рубеж начальника." };
    } else {
      notes.push(zoneLabel(z) + ": цель по свою сторону рубежа (" + m.distanceM + " м).");
    }
  }

  const nfa = matched.find((m) => m.kind === "NFA");
  if (nfa) {
    if (opts.overrideNfa === true) {
      const reason = "Цель в " + zoneLabel(nfa) + ", но запрет снят отдельным решением старшего начальника — огонь допускается как исключение.";
      warnings.push(reason);
      return finish({ allowed: true, status: "warning", reason, requiresClearance: false, overridden: true, decidingZoneId: nfa.id });
    }
    const reason = "Огонь заблокирован: цель в " + zoneLabel(nfa) + (nfa.zone.reasonRu ? " — " + nfa.zone.reasonRu : "") + ". Ведение огня в запретной зоне не допускается.";
    return finish({ allowed: false, status: "blocked", reason, requiresClearance: false, decidingZoneId: nfa.id });
  }

  if (rflWarning) {
    warnings.push(rflWarning.text);
    return finish({ allowed: true, status: "warning", reason: "Предупреждение: " + rflWarning.text, requiresClearance: true, decidingZoneId: rflWarning.m.id });
  }

  const rfas = matched.filter((m) => m.kind === "RFA");
  const rfaOpen = rfas.find((m) => !(m.zone.coordinationApproved || clearance || clearedIds.has(m.id)));
  if (rfaOpen) {
    const reason = "Предупреждение: цель в " + zoneLabel(rfaOpen) + (rfaOpen.zone.reasonRu ? " — " + rfaOpen.zone.reasonRu : "") + ". Огонь возможен только после явного согласования (разрешения) с установившим зону начальником.";
    warnings.push(reason);
    return finish({ allowed: true, status: "warning", reason, requiresClearance: true, decidingZoneId: rfaOpen.id });
  }

  const closedKb = matched.find((m) => m.kind === "kill_box" && m.zone.status === "closed");
  if (closedKb && !clearance && !clearedIds.has(closedKb.id)) {
    const reason = "Предупреждение: цель в закрытой " + zoneLabel(closedKb) + ". Зона поражения закрыта — огонь требует открытия зоны или согласования.";
    warnings.push(reason);
    return finish({ allowed: true, status: "warning", reason, requiresClearance: true, decidingZoneId: closedKb.id });
  }

  if (lineWarning && !clearance && !clearedIds.has(lineWarning.m.id)) {
    warnings.push(lineWarning.text);
    return finish({ allowed: true, status: "warning", reason: "Предупреждение: " + lineWarning.text, requiresClearance: true, decidingZoneId: lineWarning.m.id });
  }

  const openKb = matched.find((m) => m.kind === "kill_box" && m.zone.status !== "closed");
  const ffa = matched.find((m) => m.kind === "FFA");
  if (rfas.length) {
    const reason = "Огонь в " + zoneLabel(rfas[0]) + " разрешён по согласованию.";
    return finish({ allowed: true, status: "allowed", reason, requiresClearance: false, coordinated: true, decidingZoneId: rfas[0].id });
  }
  if (openKb) {
    return finish({ allowed: true, status: "allowed", reason: "Цель в активной " + zoneLabel(openKb) + ": огневая поддержка разрешена в границах зоны поражения.", requiresClearance: false, decidingZoneId: openKb.id });
  }
  if (ffa) {
    return finish({ allowed: true, status: "allowed", reason: "Цель в " + zoneLabel(ffa) + ": огневая поддержка разрешена без дополнительного согласования.", requiresClearance: false, decidingZoneId: ffa.id });
  }
  return finish({ allowed: true, status: "allowed", reason: "Ограничений по мерам координации огневой поддержки (FSCM) для цели нет.", requiresClearance: false, decidingZoneId: null });
}

// ---------------------------------------------------------------------------
// Редактор замысла COA
// ---------------------------------------------------------------------------

let coaCounter = 0;

export function createCoaPlan(opts = {}) {
  coaCounter += 1;
  const initialFrame = contextBattleFrame(opts);
  return {
    ...(initialFrame ? { frame: plainBattleFrame(initialFrame) } : {}),
    schema: COA_FSCM_SCHEMA,
    version: COA_FSCM_VERSION,
    id: opts.id ?? "coa_" + coaCounter,
    nameRu: opts.nameRu ?? "Замысел действий",
    side: opts.side === "rf" ? "rf" : "zsu",
    posture: COA_POSTURES[opts.posture] ? opts.posture : null,
    phases: [],
    graphics: [],
    assignments: [],
    fscmZones: [],
    preliminaryOrders: [],
    nextSeq: 1,
    logEntries: [],
  };
}

function nextId(plan, prefix) {
  if (!isInt(plan.nextSeq)) plan.nextSeq = 1;
  const id = prefix + "_" + String(plan.nextSeq).padStart(3, "0");
  plan.nextSeq += 1;
  return id;
}

function pushLog(plan, text, details) {
  const e = { category: "COA", text, ...(details ? { details } : {}) };
  if (!Array.isArray(plan.logEntries)) plan.logEntries = [];
  plan.logEntries.push(e);
  return clone(e);
}

function normalizeGeometry(spec) {
  const out = {};
  const pts = spec.points || spec.line || spec.polyline;
  const poly = spec.polygon || spec.vertices;
  if (Array.isArray(pts) && pts.length) { out.shape = "polyline"; out.points = clone(pts); pts.forEach((p) => toMetricPoint(p)); }
  else if (Array.isArray(poly) && poly.length >= 3) { out.shape = "polygon"; out.polygon = clone(poly); poly.forEach((p) => toMetricPoint(p)); }
  else if (spec.center !== undefined || spec.mgrs !== undefined) {
    const c = spec.center ?? spec.mgrs;
    toMetricPoint(c);
    out.shape = "circle"; out.center = clone(c); out.radiusM = isNum(spec.radiusM) ? spec.radiusM : 100;
  } else if (spec.position !== undefined) { toMetricPoint(spec.position); out.shape = "point"; out.position = clone(spec.position); }
  return out;
}

/** addCoaPhase(plan, phase) — фаза замысла: { nameRu, startTurn, endTurn, objective, tasks:[{unitId, taskRu, posture}] }. */
export function addCoaPhase(plan, phase = {}) {
  if (!plan || !Array.isArray(plan.phases)) throw new TypeError("План COA не задан.");
  const index = plan.phases.length + 1;
  const rec = {
    id: phase.id ?? nextId(plan, "phase"),
    index,
    nameRu: phase.nameRu ?? ("Фаза " + index),
    startTurn: isInt(phase.startTurn) ? phase.startTurn : null,
    endTurn: isInt(phase.endTurn) ? phase.endTurn : null,
    objectiveRu: phase.objectiveRu ?? phase.objective ?? null,
    tasks: clone(Array.isArray(phase.tasks) ? phase.tasks : []),
    descriptionRu: phase.descriptionRu ?? null,
  };
  plan.phases.push(rec);
  for (const t of rec.tasks) {
    if (t && t.unitId) plan.assignments.push({ phaseId: rec.id, unitId: t.unitId, taskRu: t.taskRu ?? null, posture: t.posture ?? null });
  }
  const e = pushLog(plan, "Замысел «" + plan.nameRu + "»: добавлена " + rec.nameRu + (rec.objectiveRu ? " — " + rec.objectiveRu : "") + ".", { phaseId: rec.id });
  return { ok: true, phase: clone(rec), logEntries: [e] };
}

/** addCoaGraphic(plan, graphic) — графический элемент замысла в координатах MGRS. */
export function addCoaGraphic(plan, graphic = {}) {
  if (!plan || !Array.isArray(plan.graphics)) throw new TypeError("План COA не задан.");
  const kind = graphic.kind ?? graphic.type;
  let geom;
  try { geom = normalizeGeometry(graphic); } catch {
    const reason = "Графический элемент замысла не добавлен: некорректные координаты MGRS.";
    return { ok: false, reason, graphic: null, logEntries: [pushLog(plan, reason)] };
  }
  if (!geom.shape) {
    const reason = "Графический элемент замысла не добавлен: не задана геометрия (точки, полигон, круг или позиция MGRS).";
    return { ok: false, reason, graphic: null, logEntries: [pushLog(plan, reason)] };
  }
  const rec = {
    id: graphic.id ?? nextId(plan, "gfx"),
    kind: kind ?? "objective",
    kindLabelRu: COA_GRAPHIC_KINDS[kind] ?? graphic.labelRu ?? "Элемент замысла",
    labelRu: graphic.labelRu ?? COA_GRAPHIC_KINDS[kind] ?? "Элемент замысла",
    phaseId: graphic.phaseId ?? null,
    unitIds: clone(Array.isArray(graphic.unitIds) ? graphic.unitIds : []),
    ...geom,
  };
  plan.graphics.push(rec);
  const e = pushLog(plan, "Замысел «" + plan.nameRu + "»: добавлен элемент «" + rec.labelRu + "» (" + rec.kindLabelRu + ").", { graphicId: rec.id });
  return { ok: true, graphic: clone(rec), logEntries: [e] };
}

export function assignUnitToCoa(plan, assignment = {}) {
  if (!plan || !Array.isArray(plan.assignments)) throw new TypeError("План COA не задан.");
  if (!assignment.unitId) return { ok: false, reason: "Не указано подразделение для назначения по замыслу.", logEntries: [] };
  const rec = { phaseId: assignment.phaseId ?? null, unitId: assignment.unitId, taskRu: assignment.taskRu ?? null, posture: assignment.posture ?? null };
  plan.assignments.push(rec);
  const e = pushLog(plan, "Подразделение " + assignment.unitId + " назначено по замыслу" + (rec.taskRu ? ": " + rec.taskRu : "") + ".");
  return { ok: true, assignment: clone(rec), logEntries: [e] };
}

/** validateCoaPlan(plan, opts) — проверка замысла; opts.units — список подразделений для сверки назначений. */
export function validateCoaPlan(plan, opts = {}) {
  const errors = [];
  const warnings = [];
  if (!plan || typeof plan !== "object") return { ok: false, errors: ["План COA не задан."], warnings, summaryRu: "План COA не задан." };
  if (!plan.nameRu) errors.push("Не задано название замысла.");
  if (!Array.isArray(plan.phases) || plan.phases.length === 0) errors.push("В замысле нет ни одной фазы.");
  const phaseIds = new Set((plan.phases || []).map((p) => p.id));
  for (const p of plan.phases || []) {
    if (isInt(p.startTurn) && isInt(p.endTurn) && p.endTurn < p.startTurn) errors.push(p.nameRu + ": окончание фазы раньше её начала.");
  }
  const sorted = (plan.phases || []).filter((p) => isInt(p.startTurn));
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].startTurn < sorted[i - 1].startTurn) warnings.push("Фазы замысла идут не по порядку ходов.");
  }
  for (const g of plan.graphics || []) {
    if (g.phaseId && !phaseIds.has(g.phaseId)) errors.push("Элемент «" + g.labelRu + "» ссылается на несуществующую фазу " + g.phaseId + ".");
    try {
      const pts = g.points || g.polygon || (g.center !== undefined ? [g.center] : g.position !== undefined ? [g.position] : []);
      pts.forEach((p) => toMetricPoint(p));
      if (g.kind === "axis_of_advance" && g.shape === "polyline" && g.points.length < 2) errors.push("Направление наступления «" + g.labelRu + "» должно содержать минимум 2 точки.");
    } catch { errors.push("Элемент «" + g.labelRu + "»: некорректные координаты MGRS."); }
  }
  const known = Array.isArray(opts.units) ? new Set(opts.units.map((u) => (typeof u === "string" ? u : u?.id))) : null;
  for (const a of plan.assignments || []) {
    if (a.phaseId && !phaseIds.has(a.phaseId)) errors.push("Назначение подразделения " + a.unitId + " ссылается на несуществующую фазу " + a.phaseId + ".");
    if (known && !known.has(a.unitId)) warnings.push("Подразделение " + a.unitId + " из замысла отсутствует в составе.");
  }
  for (const z of plan.fscmZones || []) {
    if (!normalizeFscmKind(z.kind)) errors.push("Неизвестный тип зоны FSCM: " + String(z.kind) + ".");
  }
  const ok = errors.length === 0;
  const summaryRu = ok
    ? "Замысел «" + plan.nameRu + "» корректен: фаз " + (plan.phases || []).length + ", элементов " + (plan.graphics || []).length + ", назначений " + (plan.assignments || []).length + (warnings.length ? "; предупреждений " + warnings.length : "") + "."
    : "Замысел «" + (plan.nameRu ?? "") + "» содержит ошибки: " + errors.join(" ");
  return { ok, errors, warnings, summaryRu, logEntries: [{ category: "COA", text: summaryRu }] };
}

// ---------------------------------------------------------------------------
// Предварительные приказы
// ---------------------------------------------------------------------------

const ORDER_TYPE_RU = Object.freeze({
  move: "Маршрут", defend: "Оборона", attack: "Атака", ambush: "Засада", observe: "Наблюдение",
  recon: "Разведка", withdraw: "Отход", fire: "Огонь", hold: "Удержание", dig_in: "Окопаться",
  smoke: "Дымовая завеса", fire_support: "Огневая поддержка",
});

function normalizeWaypoints(list) {
  if (!Array.isArray(list)) return [];
  return list.map((w) => {
    const pos = typeof w === "string" || (w && (w.mgrs || isNum(w.x) || isNum(w.easting) || isNum(w.eastingM) || isNum(w.lat))) ? w : (w?.position ?? w);
    toMetricPoint(pos);
    let mgrs = null;
    try { mgrs = describeMetricPoint(pos)?.mgrs ?? null; } catch { mgrs = null; }
    const extra = w && typeof w === "object" && !Array.isArray(w) ? Object.fromEntries(Object.entries(w).filter(([k]) => !["position"].includes(k))) : {};
    return { ...clone(extra), position: clone(pos), ...(mgrs ? { mgrs } : {}) };
  });
}

/**
 * createPreliminaryOrder(spec) — предварительный приказ, совместимый с enqueueOrder из src/order_queue.js.
 * spec: { unitId, side, type, labelRu, executeTurn | turn, trigger, waypoints, target, sector, phaseId, id }
 */
export function createPreliminaryOrder(spec = {}) {
  const type = spec.type ?? spec.order?.type ?? "move";
  const labelRu = spec.labelRu ?? ORDER_TYPE_RU[type] ?? "Предварительный приказ";
  const executeTurn = isInt(spec.executeTurn) ? spec.executeTurn : (isInt(spec.turn) ? spec.turn : null);
  let trigger = spec.trigger ?? (executeTurn !== null ? { type: "on_turn", turn: executeTurn } : { type: "on_turn", turn: 1 });
  if (typeof trigger === "string") trigger = { type: trigger };
  const waypoints = normalizeWaypoints(spec.waypoints ?? spec.route ?? spec.order?.waypoints);
  const target = spec.target ?? spec.order?.target ?? null;
  if (target !== null) toMetricPoint(target);
  const payload = {
    ...(clone(spec.order ?? {})),
    type,
    labelRu,
    waypoints,
    target: clone(target),
  };
  if (spec.sector !== undefined) payload.sector = clone(spec.sector);
  if (spec.posture !== undefined) payload.posture = spec.posture;
  return {
    id: spec.id ?? undefined,
    unitId: spec.unitId ?? null,
    side: spec.side ?? null,
    labelRu: "Предварительный приказ: " + labelRu,
    order: payload,
    trigger: clone(trigger),
    executeTurn,
    planned: true,
    preliminary: true,
    phaseId: spec.phaseId ?? null,
    coaId: spec.coaId ?? null,
  };
}

/** compileCoaPreliminaryOrders(plan) — все предварительные приказы замысла в формате очереди приказов. */
export function compileCoaPreliminaryOrders(plan) {
  const out = [];
  const logEntries = [];
  const list = Array.isArray(plan?.preliminaryOrders) ? plan.preliminaryOrders : [];
  list.forEach((spec, i) => {
    try {
      const po = createPreliminaryOrder({ side: plan.side, coaId: plan.id, ...spec });
      if (!po.id) po.id = "pre_" + String(i + 1).padStart(3, "0");
      out.push(po);
    } catch {
      logEntries.push({ category: "COA", text: "Предварительный приказ №" + (i + 1) + " пропущен: некорректные координаты MGRS." });
    }
  });
  logEntries.push({ category: "COA", text: "Замысел «" + (plan?.nameRu ?? "") + "»: подготовлено предварительных приказов " + out.length + "." });
  return { orders: out, count: out.length, logEntries };
}

export function addPreliminaryOrderToCoa(plan, spec = {}) {
  if (!plan) throw new TypeError("План COA не задан.");
  if (!Array.isArray(plan.preliminaryOrders)) plan.preliminaryOrders = [];
  plan.preliminaryOrders.push(clone(spec));
  const e = pushLog(plan, "В замысел добавлен предварительный приказ для подразделения " + (spec.unitId ?? "?") + ".");
  return { ok: true, logEntries: [e] };
}

export function serializeCoaPlan(plan) { return JSON.stringify(plan); }
export function deserializeCoaPlan(json) {
  const obj = typeof json === "string" ? JSON.parse(json) : clone(json);
  if (!obj || typeof obj !== "object") throw new Error("Некорректный план COA.");
  return Object.assign(createCoaPlan({ id: obj.id }), obj);
}

export default createCoaPlan;
