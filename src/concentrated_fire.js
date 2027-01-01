// src/concentrated_fire.js — Блок 9.7: Зоны сосредоточенного и заградительного огня
// (ЗСО / НЗО / ПЗО), синхронизация Time-on-Target (TOT), автоматическое срабатывание
// по входу противника с учётом ROE, режимы огня артиллерии и миномётов, интенсивность,
// нормы расхода БК, длительность и периодичность.
//
// Чистый детерминированный ES-модуль без DOM и без недетерминированных источников
// случайности (только ./rng.js). Состояние — обычный сериализуемый JSON.

import { createRng } from "./rng.js";
import {
  toUtm,
  utmToLatLon,
  latLonToUtm,
  utmToMgrs,
  latitudeBand,
} from "./mgrs.js";
import { getActiveAoGridFrame } from "./terrain_dem.js";
import { withBattleFrame, scopedBattleFrame, missingBattleFrame, contextBattleFrame, plainBattleFrame, frameOfPoint } from "./battle_grid_frame.js";

export const CONCENTRATED_FIRE_SCHEMA = "frago-mgrs-concentrated-fire-v1";
export const CONCENTRATED_FIRE_VERSION = "1.0.0";
export const DEFAULT_TURN_DURATION_SEC = 300;
function localMetricAnchorNorthing(f) {
  const af = Number.isFinite(f.centerLat) ? f : (scopedBattleFrame() ?? getActiveAoGridFrame());
  if (af && af.zone === f.zone && Number.isFinite(af.centerLat) && Number.isFinite(af.centerLon)) {
    return latLonToUtm(af.centerLat, af.centerLon, { zone: f.zone }).northingM;
  }
  return 5000000;
}

function defaultFrame() {
  const f = scopedBattleFrame() ?? getActiveAoGridFrame();
  if (f && Number.isInteger(f.zone)) return { kind: "utm", zone: f.zone, hemisphere: f.hemisphere === "S" ? "S" : "N" };
  return missingBattleFrame("concentrated_fire");
}

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}
function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}
function r1(v) {
  return Math.round(v * 10) / 10;
}
function r2(v) {
  return Math.round(v * 100) / 100;
}
function r3(v) {
  return Math.round(v * 1000) / 1000;
}
function isNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

// ---------------------------------------------------------------------------
// Каталоги типов зон, режимов срабатывания, режимов и интенсивности огня
// ---------------------------------------------------------------------------

export const FIRE_ZONE_TYPES = Object.freeze({
  zso: Object.freeze({
    id: "zso",
    codeRu: "ЗСО",
    labelRu: "Зона сосредоточенного огня (ЗСО)",
    descriptionRu: "Полигональный участок сосредоточения огня нескольких батарей и огневых средств по площадной цели",
    suppressionMult: 1.15,
    coverageBonus: 1.0,
    isLinearBarrage: false,
    supportsLineShift: false,
  }),
  nzo: Object.freeze({
    id: "nzo",
    codeRu: "НЗО",
    labelRu: "Неподвижный заградительный огонь (НЗО)",
    descriptionRu: "Плотная неподвижная огневая завеса на танкоопасном или пехотном рубеже подхода противника",
    suppressionMult: 1.25,
    coverageBonus: 1.15,
    isLinearBarrage: true,
    supportsLineShift: false,
  }),
  pzo: Object.freeze({
    id: "pzo",
    codeRu: "ПЗО",
    labelRu: "Подвижный заградительный огонь (ПЗО)",
    descriptionRu: "Последовательный перенос огневой завесы по назначенным рубежам по мере продвижения противника",
    suppressionMult: 1.2,
    coverageBonus: 1.1,
    isLinearBarrage: true,
    supportsLineShift: true,
  }),
});

export const FIRE_ZONE_TYPE_LIST = Object.freeze(Object.keys(FIRE_ZONE_TYPES));

export const TRIGGER_MODES = Object.freeze({
  manual: Object.freeze({
    id: "manual",
    labelRu: "По команде старшего начальника",
    descriptionRu: "Зона находится в готовности и открывает огонь только по явному приказу командира",
  }),
  tot: Object.freeze({
    id: "tot",
    labelRu: "Синхронный налёт (TOT)",
    descriptionRu: "Одновременный приход первых разрывов всех назначенных батарей в заданную секунду с учётом подлётного времени",
  }),
  enemy_entry: Object.freeze({
    id: "enemy_entry",
    labelRu: "Автоматически при входе противника",
    descriptionRu: "Автоматическое открытие огня при входе цели в полигон зоны с проверкой ROE и приоритета целей",
  }),
});

export const TRIGGER_MODE_LIST = Object.freeze(Object.keys(TRIGGER_MODES));

export const ARTILLERY_FIRE_REGIMES = Object.freeze({
  raid: Object.freeze({
    id: "raid",
    labelRu: "Огневой налёт",
    descriptionRu: "Высокий темп огня и короткая длительность для максимального шокового и подавляющего воздействия",
    defaultDurationTurns: 2,
    defaultIntervalTurns: 1,
    baseRoundsPerBurst: 8,
    suppressionMult: 1.35,
    coverageMult: 1.15,
    fatiguePerBurst: 0.22,
  }),
  methodical: Object.freeze({
    id: "methodical",
    labelRu: "Методический огонь",
    descriptionRu: "Стрельба с заданными паузами и интервалами для изнурения, сковывания и экономии боекомплекта",
    defaultDurationTurns: 6,
    defaultIntervalTurns: 2,
    baseRoundsPerBurst: 2,
    suppressionMult: 0.72,
    coverageMult: 0.85,
    fatiguePerBurst: 0.06,
  }),
  barrage: Object.freeze({
    id: "barrage",
    labelRu: "Заградительный огонь",
    descriptionRu: "Плотная непрерывная огневая завеса по рубежу на время прохождения противника",
    defaultDurationTurns: 4,
    defaultIntervalTurns: 1,
    baseRoundsPerBurst: 6,
    suppressionMult: 1.25,
    coverageMult: 1.2,
    fatiguePerBurst: 0.16,
  }),
});

export const ARTILLERY_FIRE_REGIME_LIST = Object.freeze(Object.keys(ARTILLERY_FIRE_REGIMES));

export const ARTILLERY_INTENSITY_MODES = Object.freeze({
  economical: Object.freeze({
    id: "economical",
    labelRu: "Экономный",
    descriptionRu: "Сниженный расход боеприпасов и пониженная нагрузка на стволы",
    roundsMult: 0.5,
    suppressionMult: 0.75,
    coverageMult: 0.8,
    heatFatigueMult: 0.65,
  }),
  normal: Object.freeze({
    id: "normal",
    labelRu: "Нормальный",
    descriptionRu: "Уставной баланс темпа стрельбы, подавления и расхода боекомплекта",
    roundsMult: 1.0,
    suppressionMult: 1.0,
    coverageMult: 1.0,
    heatFatigueMult: 1.0,
  }),
  intensive: Object.freeze({
    id: "intensive",
    labelRu: "Интенсивный",
    descriptionRu: "Максимальный темп огня, ускоренное покрытие и подавление при повышенном расходе БК и нагреве",
    roundsMult: 1.5,
    suppressionMult: 1.32,
    coverageMult: 1.25,
    heatFatigueMult: 1.55,
  }),
});

export const ARTILLERY_INTENSITY_MODE_LIST = Object.freeze(Object.keys(ARTILLERY_INTENSITY_MODES));

export const UNIT_ROLE_SPECS = Object.freeze({
  artillery: Object.freeze({
    id: "artillery",
    labelRu: "Артиллерийская батарея",
    minRangeM: 1000,
    maxRangeM: 17400,
    projectileSpeedMps: 410,
    arcFactor: 1.18,
    suppressionRadiusM: 70,
    suppressionPower: 1.15,
    defaultTubes: 6,
  }),
  mortar: Object.freeze({
    id: "mortar",
    labelRu: "Миномётный взвод / батарея",
    minRangeM: 100,
    maxRangeM: 7100,
    projectileSpeedMps: 215,
    arcFactor: 1.38,
    suppressionRadiusM: 48,
    suppressionPower: 0.95,
    defaultTubes: 4,
  }),
  at: Object.freeze({
    id: "at",
    labelRu: "Противотанковое подразделение",
    minRangeM: 100,
    maxRangeM: 2500,
    projectileSpeedMps: 260,
    arcFactor: 1.02,
    suppressionRadiusM: 22,
    suppressionPower: 0.65,
    defaultTubes: 2,
  }),
  infantry: Object.freeze({
    id: "infantry",
    labelRu: "Стрелковое / пулемётное отделение",
    minRangeM: 0,
    maxRangeM: 900,
    projectileSpeedMps: 650,
    arcFactor: 1.0,
    suppressionRadiusM: 18,
    suppressionPower: 0.45,
    defaultTubes: 1,
  }),
});

export const BALLISTIC_ASSET_PRESETS = Object.freeze({
  mortar_82: Object.freeze({
    id: "mortar_82",
    role: "mortar",
    caliberMm: 82,
    minRangeM: 100,
    maxRangeM: 3100,
    projectileSpeedMps: 190,
    arcFactor: 1.4,
    suppressionRadiusM: 38,
    suppressionPower: 0.8,
  }),
  mortar_120: Object.freeze({
    id: "mortar_120",
    role: "mortar",
    caliberMm: 120,
    minRangeM: 450,
    maxRangeM: 7100,
    projectileSpeedMps: 225,
    arcFactor: 1.35,
    suppressionRadiusM: 55,
    suppressionPower: 1.0,
  }),
  howitzer_122: Object.freeze({
    id: "howitzer_122",
    role: "artillery",
    caliberMm: 122,
    minRangeM: 1000,
    maxRangeM: 15300,
    projectileSpeedMps: 390,
    arcFactor: 1.18,
    suppressionRadiusM: 65,
    suppressionPower: 1.05,
  }),
  howitzer_152: Object.freeze({
    id: "howitzer_152",
    role: "artillery",
    caliberMm: 152,
    minRangeM: 1000,
    maxRangeM: 17400,
    projectileSpeedMps: 430,
    arcFactor: 1.16,
    suppressionRadiusM: 80,
    suppressionPower: 1.2,
  }),
  howitzer_155: Object.freeze({
    id: "howitzer_155",
    role: "artillery",
    caliberMm: 155,
    minRangeM: 1500,
    maxRangeM: 24000,
    projectileSpeedMps: 460,
    arcFactor: 1.15,
    suppressionRadiusM: 85,
    suppressionPower: 1.25,
  }),
});

const TARGET_CLASS_PRIORITY = Object.freeze({
  radar_atgm: 90,
  tank: 85,
  ifv_apc: 75,
  infantry_cover: 60,
  infantry: 60,
  truck_soft: 45,
});

// ---------------------------------------------------------------------------
// Координаты и полигональная геометрия (UTM / lat-lon / MGRS)
// ---------------------------------------------------------------------------

function detectGeoFrame(input) {
  if (!input) return null;
  if (typeof input === "string" || (typeof input === "object" && (typeof input.mgrs === "string" || (isNum(input.lat) && isNum(input.lon)) || (input.utm && isNum(input.utm.zone)) || (isNum(input.zone) && typeof input.hemisphere === "string")))) {
    const u = toUtm(input);
    return { kind: "utm", zone: u.zone, hemisphere: u.hemisphere };
  }
  return null;
}

function projectToFrame(eastingM, northingM, frame) {
  const f = frame || defaultFrame();
  const ll = utmToLatLon(f.zone, f.hemisphere, eastingM, northingM);
  const band = latitudeBand(ll.lat);
  const mgrs = utmToMgrs({ zone: f.zone, hemisphere: f.hemisphere, band, eastingM, northingM }, 1);
  return {
    x: r2(eastingM),
    y: r2(northingM),
    eastingM: r2(eastingM),
    northingM: r2(northingM),
    zone: f.zone,
    hemisphere: f.hemisphere,
    lat: Math.round(ll.lat * 1e6) / 1e6,
    lon: Math.round(ll.lon * 1e6) / 1e6,
    mgrs,
  };
}

/**
 * Нормализует точку из MGRS, { mgrs }, { lat, lon }, UTM или { x, y } в единое
 * представление с UTM, lat/lon и MGRS в заданной зоне сетки.
 */
export function normalizeCoordinate(point, frame = null) {
  if (point === null || point === undefined) {
    throw new TypeError("normalizeCoordinate: ожидается координата (MGRS, lat/lon или UTM/x,y)");
  }
  const f = frame || detectGeoFrame(point) || defaultFrame();

  // Уже нормализованная локальная метрическая точка
  if (point && typeof point === "object" && point.localMetric === true && isNum(point.x) && isNum(point.y)) {
    return { ...point };
  }

  // Геопривязанная точка: MGRS, lat/lon или полноценный UTM
  if (
    typeof point === "string" ||
    (typeof point === "object" &&
      (typeof point.mgrs === "string" ||
        (isNum(point.lat) && isNum(point.lon)) ||
        (point.utm && isNum(point.utm.eastingM)) ||
        (isNum(point.zone) && isNum(point.eastingM) && isNum(point.northingM))))
  ) {
    const u = toUtm(point);
    let e = u.eastingM;
    let n = u.northingM;
    if (u.zone !== f.zone || u.hemisphere !== f.hemisphere) {
      const ll = utmToLatLon(u.zone, u.hemisphere, u.eastingM, u.northingM);
      const re = latLonToUtm(ll.lat, ll.lon, { zone: f.zone });
      e = re.eastingM;
      n = re.northingM;
      if (f.hemisphere === "N" && re.hemisphere === "S") n -= 10000000;
      if (f.hemisphere === "S" && re.hemisphere === "N") n += 10000000;
    }
    return projectToFrame(e, n, f);
  }

  // Плоские метрические координаты UTM ({ x, y } / { eastingM, northingM } / { easting, northing })
  if (typeof point === "object") {
    const e = isNum(point.eastingM)
      ? point.eastingM
      : isNum(point.easting)
        ? point.easting
        : isNum(point.x)
          ? point.x
          : null;
    const n = isNum(point.northingM)
      ? point.northingM
      : isNum(point.northing)
        ? point.northing
        : isNum(point.y)
          ? point.y
          : null;
    if (e !== null && n !== null) {
      // Если координаты в разумном диапазоне UTM — вычисляем lat/lon и MGRS;
      // если это локальные метры (например, 0..10000), привязываем к безопасному UTM-смещению только для MGRS-метки?
      // Нет — для UTM Easting обычно 100000..900000, Northing 0..10000000; при локальных метрах сохраняем точные x/y!
      const inUtmRange = e >= 100000 && e <= 900000 && n >= 0 && n <= 10000000;
      if (inUtmRange) {
        return projectToFrame(e, n, f);
      }
      // Локальная метрическая сетка (например, x: 1000, y: 2000) — сохраняем точные метры и вычисляем геопривязку относительно опорной точки (500000E, 5350000N в зоне f)
      const anchorE = 500000;
      const anchorN = localMetricAnchorNorthing(f);
      const ll = utmToLatLon(f.zone, f.hemisphere, anchorE + e, anchorN + n);
      const band = latitudeBand(ll.lat);
      const mgrs = utmToMgrs(
        { zone: f.zone, hemisphere: f.hemisphere, band, eastingM: anchorE + e, northingM: anchorN + n },
        1
      );
      return {
        x: r2(e),
        y: r2(n),
        eastingM: r2(e),
        northingM: r2(n),
        zone: f.zone,
        hemisphere: f.hemisphere,
        localMetric: true,
        lat: Math.round(ll.lat * 1e6) / 1e6,
        lon: Math.round(ll.lon * 1e6) / 1e6,
        mgrs,
      };
    }
  }

  throw new TypeError("normalizeCoordinate: неподдерживаемый формат координат");
}

function vertexXY(v) {
  if (isNum(v.x) && isNum(v.y)) return { x: v.x, y: v.y };
  if (isNum(v.eastingM) && isNum(v.northingM)) return { x: v.eastingM, y: v.northingM };
  if (isNum(v.easting) && isNum(v.northing)) return { x: v.easting, y: v.northing };
  const n = normalizeCoordinate(v);
  return { x: n.x, y: n.y };
}

/**
 * Вычисляет площадь замкнутого полигона в квадратных метрах (формула Гаусса / шнуровки).
 */
export function computePolygonAreaM2(vertices) {
  if (!Array.isArray(vertices) || vertices.length < 3) return 0;
  const pts = vertices.map(vertexXY);
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return r2(Math.abs(sum) * 0.5);
}

/**
 * Вычисляет геометрический центроид полигона.
 */
export function computePolygonCentroid(vertices, frame = null) {
  return withBattleFrame({ contexts: [frame], active: getActiveAoGridFrame(), sources: [vertices, frame] }, () => computePolygonCentroidWithBattleFrame(vertices, frame));
}

function computePolygonCentroidWithBattleFrame(vertices, frame = null) {
  if (!Array.isArray(vertices) || vertices.length === 0) {
    throw new RangeError("computePolygonCentroid: пустой список вершин");
  }
  const pts = vertices.map(vertexXY);
  const f = frame || (vertices[0] && vertices[0].zone ? { kind: "utm", zone: vertices[0].zone, hemisphere: vertices[0].hemisphere || defaultFrame().hemisphere } : defaultFrame());
  const isLocal = Boolean(vertices[0] && vertices[0].localMetric);

  let signedArea2 = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const cross = a.x * b.y - b.x * a.y;
    signedArea2 += cross;
    cx += (a.x + b.x) * cross;
    cy += (a.y + b.y) * cross;
  }

  let x;
  let y;
  if (Math.abs(signedArea2) < 1e-6) {
    x = pts.reduce((s, p) => s + p.x, 0) / pts.length;
    y = pts.reduce((s, p) => s + p.y, 0) / pts.length;
  } else {
    x = cx / (3 * signedArea2);
    y = cy / (3 * signedArea2);
  }

  if (isLocal) {
    return normalizeCoordinate({ x, y }, f);
  }
  return normalizeCoordinate({ eastingM: x, northingM: y }, f);
}

/**
 * Вычисляет ограничивающий прямоугольник полигона в метрах.
 */
export function computePolygonBounds(vertices) {
  if (!Array.isArray(vertices) || vertices.length === 0) {
    return { minX: 0, maxX: 0, minY: 0, maxY: 0, widthM: 0, heightM: 0 };
  }
  const pts = vertices.map(vertexXY);
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return {
    minX: r2(minX),
    maxX: r2(maxX),
    minY: r2(minY),
    maxY: r2(maxY),
    widthM: r2(maxX - minX),
    heightM: r2(maxY - minY),
  };
}

function pointToSegmentDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-12) return Math.hypot(px - ax, py - ay);
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / len2, 0, 1);
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/**
 * Проверяет принадлежность точки полигону (ray-casting + допуск на границе).
 */
export function isPointInPolygon(point, vertices, opts = {}) {
  return withBattleFrame({ contexts: [opts], active: getActiveAoGridFrame(), sources: [point, vertices, opts] }, () => isPointInPolygonWithBattleFrame(point, vertices, opts));
}

function isPointInPolygonWithBattleFrame(point, vertices, opts = {}) {
  if (!Array.isArray(vertices) || vertices.length < 3 || !point) return false;
  const eps = isNum(opts.boundaryEpsM) ? opts.boundaryEpsM : 0.5;
  const frame =
    opts.frame ||
    (vertices[0] && vertices[0].zone
      ? { kind: "utm", zone: vertices[0].zone, hemisphere: vertices[0].hemisphere || defaultFrame().hemisphere }
      : null);

  let p;
  if (isNum(point.x) && isNum(point.y)) {
    p = { x: point.x, y: point.y };
  } else if (isNum(point.eastingM) && isNum(point.northingM)) {
    p = { x: point.eastingM, y: point.northingM };
  } else {
    const norm = normalizeCoordinate(point, frame);
    p = { x: norm.x, y: norm.y };
  }

  const pts = vertices.map(vertexXY);
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i].x;
    const yi = pts[i].y;
    const xj = pts[j].x;
    const yj = pts[j].y;

    if (pointToSegmentDist(p.x, p.y, xj, yj, xi, yi) <= eps) {
      return true;
    }

    const intersect =
      yi > p.y !== yj > p.y &&
      p.x < ((xj - xi) * (p.y - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function normalizePolygon(rawVertices, frame = null) {
  if (!Array.isArray(rawVertices) || rawVertices.length < 3) {
    throw new RangeError("Полигон зоны огня должен содержать минимум 3 вершины");
  }
  let resolvedFrame = frame;
  if (!resolvedFrame) {
    for (const v of rawVertices) {
      const f = detectGeoFrame(v);
      if (f) {
        resolvedFrame = f;
        break;
      }
    }
  }
  if (!resolvedFrame) resolvedFrame = contextBattleFrame(...rawVertices);
  const f = resolvedFrame || defaultFrame();
  const list = rawVertices.map((v) => normalizeCoordinate(v, f));

  // Убираем дублирующую замыкающую вершину (если последняя совпадает с первой)
  if (list.length > 3) {
    const first = list[0];
    const last = list[list.length - 1];
    if (Math.hypot(first.x - last.x, first.y - last.y) < 1e-3) {
      list.pop();
    }
  }
  if (list.length < 3) {
    throw new RangeError("Полигон зоны огня должен содержать минимум 3 различные вершины");
  }

  const areaM2 = computePolygonAreaM2(list);
  if (areaM2 <= 0) {
    throw new RangeError("Полигон зоны огня вырожден (нулевая площадь)");
  }
  const centroid = computePolygonCentroid(list, f);
  const bounds = computePolygonBounds(list);
  return { vertices: list, areaM2, centroid, bounds, frame: f };
}

function extractPosition(entity) {
  if (!entity) return null;
  if (typeof entity === "string") return entity;
  if (entity.position !== undefined && entity.position !== null) return entity.position;
  if (entity.pos !== undefined && entity.pos !== null) return entity.pos;
  if (typeof entity.mgrs === "string") return entity.mgrs;
  if (isNum(entity.lat) && isNum(entity.lon)) return { lat: entity.lat, lon: entity.lon };
  if (isNum(entity.eastingM) && isNum(entity.northingM)) return { eastingM: entity.eastingM, northingM: entity.northingM, zone: entity.zone, hemisphere: entity.hemisphere };
  if (isNum(entity.x) && isNum(entity.y)) return { x: entity.x, y: entity.y };
  return null;
}

function distanceBetween(posA, posB, frame = null) {
  const common = frame || scopedBattleFrame() || plainBattleFrame(getActiveAoGridFrame()) || frameOfPoint(posA) || frameOfPoint(posB);
  const a = normalizeCoordinate(posA, common);
  const b = normalizeCoordinate(posB, common);
  return r2(Math.hypot(b.x - a.x, b.y - a.y));
}

// ---------------------------------------------------------------------------
// Баллистика и синхронизация Time-on-Target (TOT)
// ---------------------------------------------------------------------------

function resolveBallisticSpec(unit) {
  const preset = unit && unit.assetId && BALLISTIC_ASSET_PRESETS[unit.assetId]
    ? BALLISTIC_ASSET_PRESETS[unit.assetId]
    : null;
  const roleKey = (unit && unit.role && UNIT_ROLE_SPECS[unit.role])
    ? unit.role
    : (preset ? preset.role : "artillery");
  const roleSpec = UNIT_ROLE_SPECS[roleKey];

  return {
    role: roleKey,
    assetId: preset ? preset.id : (unit && unit.assetId) || null,
    caliberMm: isNum(unit && unit.caliberMm) ? unit.caliberMm : (preset ? preset.caliberMm : (roleKey === "mortar" ? 120 : roleKey === "artillery" ? 152 : 0)),
    minRangeM: isNum(unit && unit.minRangeM) ? unit.minRangeM : (preset ? preset.minRangeM : roleSpec.minRangeM),
    maxRangeM: isNum(unit && unit.maxRangeM) ? unit.maxRangeM : (preset ? preset.maxRangeM : roleSpec.maxRangeM),
    projectileSpeedMps: isNum(unit && unit.projectileSpeedMps) && unit.projectileSpeedMps > 0
      ? unit.projectileSpeedMps
      : (preset ? preset.projectileSpeedMps : roleSpec.projectileSpeedMps),
    arcFactor: isNum(unit && unit.arcFactor) && unit.arcFactor > 0
      ? unit.arcFactor
      : (preset ? preset.arcFactor : roleSpec.arcFactor),
    suppressionRadiusM: isNum(unit && unit.suppressionRadiusM)
      ? unit.suppressionRadiusM
      : (preset ? preset.suppressionRadiusM : roleSpec.suppressionRadiusM),
    suppressionPower: isNum(unit && unit.suppressionPower)
      ? unit.suppressionPower
      : (preset ? preset.suppressionPower : roleSpec.suppressionPower),
    tubes: isNum(unit && unit.tubes) && unit.tubes > 0 ? Math.floor(unit.tubes) : roleSpec.defaultTubes,
  };
}

/**
 * Рассчитывает подлётное время снаряда (секунды) от батареи к центру зоны.
 */
export function computeFlightTimeSec(unit, targetCentroid, opts = {}) {
  return withBattleFrame({ contexts: [opts], active: getActiveAoGridFrame(), sources: [unit, targetCentroid, opts] }, () => computeFlightTimeSecWithBattleFrame(unit, targetCentroid, opts));
}

function computeFlightTimeSecWithBattleFrame(unit, targetCentroid, opts = {}) {
  if (unit && isNum(unit.flightTimeSec) && unit.flightTimeSec > 0) {
    return r2(unit.flightTimeSec);
  }
  const spec = resolveBallisticSpec(unit);
  let distM = isNum(unit && unit.distanceM) ? unit.distanceM : null;
  if (distM === null) {
    const pos = extractPosition(unit);
    if (pos && targetCentroid) {
      distM = distanceBetween(pos, targetCentroid, opts.frame || null);
    } else {
      distM = 3000;
    }
  }
  const baseFlight = (Math.max(50, distM) / spec.projectileSpeedMps) * spec.arcFactor;
  // Минимальная баллистическая задержка 1.5 сек для навесного огня, 0.2 сек для прямого
  const minSec = spec.role === "infantry" ? 0.2 : 1.5;
  return r2(Math.max(minSec, baseFlight));
}

/**
 * Рассчитывает график синхронного огневого налёта Time-on-Target (TOT):
 * каждая батарея получает точную задержку выстрела fireDelaySec и время команды
 * fireCommandSec = totSec - flightTimeSec, чтобы первые разрывы всех батарей
 * пришли в цель одновременно в момент totSec.
 */
export function computeTotSchedule(batteries, targetCentroid, totSec, opts = {}) {
  return withBattleFrame({ contexts: [opts], active: getActiveAoGridFrame(), sources: [batteries, targetCentroid, totSec, opts] }, () => computeTotScheduleWithBattleFrame(batteries, targetCentroid, totSec, opts));
}

function computeTotScheduleWithBattleFrame(batteries, targetCentroid, totSec, opts = {}) {
  if (!Array.isArray(batteries) || batteries.length === 0) {
    throw new RangeError("computeTotSchedule: требуется минимум одна батарея/подразделение");
  }
  const targetTotSec = isNum(totSec) ? r2(totSec) : 120;
  const frame = opts.frame || null;

  const entries = batteries.map((b) => {
    const unitId = typeof b === "string" ? b : b.unitId || b.id;
    const pos = extractPosition(b);
    const distanceM = isNum(b && b.distanceM)
      ? r2(b.distanceM)
      : (pos && targetCentroid ? distanceBetween(pos, targetCentroid, frame) : null);
    const flightTimeSec = computeFlightTimeSec(
      distanceM !== null ? { ...b, distanceM } : b,
      targetCentroid,
      { frame }
    );
    return {
      unitId,
      role: resolveBallisticSpec(b).role,
      caliberMm: resolveBallisticSpec(b).caliberMm,
      distanceM,
      flightTimeSec,
    };
  });

  const maxFlightTimeSec = r2(Math.max(...entries.map((e) => e.flightTimeSec)));
  const schedule = entries.map((e) => {
    const fireDelaySec = r2(maxFlightTimeSec - e.flightTimeSec);
    const fireCommandSec = r2(targetTotSec - e.flightTimeSec);
    const impactSec = r2(fireCommandSec + e.flightTimeSec);
    return {
      ...e,
      fireDelaySec,
      fireCommandSec,
      impactSec,
      simultaneousOffsetSec: r2(Math.abs(impactSec - targetTotSec)),
    };
  });

  // Сортируем по времени открытия огня (раньше стреляют самые дальние/медленные батареи)
  schedule.sort((a, b) => a.fireCommandSec - b.fireCommandSec || String(a.unitId).localeCompare(String(b.unitId)));

  return {
    totSec: targetTotSec,
    maxFlightTimeSec,
    firstFireCommandSec: schedule[0].fireCommandSec,
    schedule,
  };
}

// ---------------------------------------------------------------------------
// Состояние зон сосредоточенного и заградительного огня
// ---------------------------------------------------------------------------

/**
 * Создаёт чистое детерминированное состояние подсистемы зон огня (ЗСО/НЗО/ПЗО).
 */
export function createFireZonesState(opts = {}) {
  const seed = opts.seed !== undefined ? opts.seed : 9701;
  const rng = createRng(seed);
  return {
    schema: CONCENTRATED_FIRE_SCHEMA,
    version: CONCENTRATED_FIRE_VERSION,
    seed,
    rngState: rng.getState(),
    frame: opts.frame ? clone(opts.frame) : null,
    turn: isNum(opts.turn) ? Math.floor(opts.turn) : 0,
    nextZoneSeq: 1,
    zones: {},
    logRu: [],
  };
}

function appendLog(state, entry) {
  state.logRu.push(entry);
}

/**
 * Создаёт полигональную зону огня (ЗСО / НЗО / ПЗО) и регистрирует её в состоянии.
 */
export function createFireZone(state, config) {
  return withBattleFrame({ contexts: [state, config], active: getActiveAoGridFrame(), sources: [state, config] }, () => createFireZoneWithBattleFrame(state, config));
}

function createFireZoneWithBattleFrame(state, config) {
  if (!state || typeof state !== "object" || !state.zones) {
    throw new TypeError("createFireZone: некорректное состояние зон огня");
  }
  if (!config || typeof config !== "object") {
    throw new TypeError("createFireZone: требуется объект конфигурации зоны");
  }
  const type = config.type || "zso";
  if (!FIRE_ZONE_TYPES[type]) {
    throw new RangeError(`createFireZone: неизвестный тип зоны "${type}"`);
  }
  const triggerMode = config.triggerMode || "manual";
  if (!TRIGGER_MODES[triggerMode]) {
    throw new RangeError(`createFireZone: неизвестный режим срабатывания "${triggerMode}"`);
  }

  const rawVerts = config.vertices || (Array.isArray(config.lines) && config.lines[0]);
  const poly = normalizePolygon(rawVerts, state.frame);
  if (!state.frame) {
    state.frame = clone(poly.frame);
  }

  const seq = state.nextZoneSeq++;
  const id = config.id ? String(config.id) : `${type}_${seq}`;
  if (state.zones[id]) {
    throw new Error(`createFireZone: зона с id "${id}" уже существует`);
  }

  // Для ПЗО — подготавливаем последовательные рубежи (lines) или вектор переноса
  let lines = null;
  let shiftVectorM = null;
  let maxShifts = 0;
  if (type === "pzo") {
    if (Array.isArray(config.lines) && config.lines.length > 0) {
      lines = config.lines.map((lineVerts) => {
        const lp = normalizePolygon(lineVerts, state.frame);
        return {
          vertices: lp.vertices,
          areaM2: lp.areaM2,
          centroid: lp.centroid,
          bounds: lp.bounds,
        };
      });
      maxShifts = lines.length - 1;
    } else {
      const sv = config.shiftVectorM || { dx: 0, dy: -200 };
      shiftVectorM = { dx: isNum(sv.dx) ? sv.dx : 0, dy: isNum(sv.dy) ? sv.dy : -200 };
      maxShifts = isNum(config.maxShifts) ? Math.max(0, Math.floor(config.maxShifts)) : 3;
      lines = [
        {
          vertices: poly.vertices,
          areaM2: poly.areaM2,
          centroid: poly.centroid,
          bounds: poly.bounds,
        },
      ];
    }
  }

  const typeInfo = FIRE_ZONE_TYPES[type];
  const zone = {
    id,
    nameRu: config.nameRu || `${typeInfo.codeRu}-${seq}`,
    side: config.side || "zsu",
    type,
    codeRu: typeInfo.codeRu,
    triggerMode,
    priority: isNum(config.priority) ? clamp(Math.round(config.priority), 1, 100) : 50,
    roe: config.roe || null,
    totTurn: isNum(config.totTurn) ? Math.floor(config.totTurn) : null,
    totSec: isNum(config.totSec) ? r2(config.totSec) : null,
    vertices: lines ? clone(lines[0].vertices) : poly.vertices,
    areaM2: lines ? lines[0].areaM2 : poly.areaM2,
    centroid: lines ? clone(lines[0].centroid) : poly.centroid,
    bounds: lines ? clone(lines[0].bounds) : poly.bounds,
    lines,
    currentLineIndex: 0,
    shiftVectorM,
    maxShifts,
    assignedUnits: [],
    status: "armed", // armed | active | completed | cancelled
    triggered: false,
    triggeredTurn: null,
    mission: null,
    lastTotSchedule: null,
    stats: {
      roundsFiredTotal: 0,
      burstsFired: 0,
      turnsActive: 0,
      lastCoverageRatio: 0,
      maxCoverageRatio: 0,
      cumulativeSuppression: 0,
    },
  };

  state.zones[id] = zone;
  appendLog(state, {
    turn: state.turn,
    zoneId: id,
    event: "zone_created",
    textRu: `Создана зона ${zone.nameRu} (${typeInfo.labelRu}), площадь ${zone.areaM2} м², центр ${zone.centroid.mgrs}, срабатывание: ${TRIGGER_MODES[triggerMode].labelRu}`,
  });

  return zone;
}

function resolveUnitDescriptor(item, unitsLookup) {
  if (typeof item === "string") {
    const found = unitsLookup ? unitsLookup[item] : null;
    return found ? { ...found, id: item } : { id: item };
  }
  if (item && typeof item === "object") {
    const id = item.id || item.unitId;
    const base = id && unitsLookup && unitsLookup[id] ? unitsLookup[id] : {};
    return { ...base, ...item, id };
  }
  throw new TypeError("assignUnitsToFireZone: некорректное описание подразделения");
}

function buildUnitsLookup(units) {
  if (!units) return null;
  if (Array.isArray(units)) {
    const map = {};
    for (const u of units) {
      if (u && (u.id || u.unitId)) map[u.id || u.unitId] = u;
    }
    return map;
  }
  if (typeof units === "object") return units;
  return null;
}

function refreshAssignedUnitMetrics(assigned, centroid, frame, liveUnit = null) {
  const merged = liveUnit ? { ...assigned, ...liveUnit, id: assigned.unitId } : assigned;
  const spec = resolveBallisticSpec(merged);
  const pos = extractPosition(merged);
  const distanceM = pos ? distanceBetween(pos, centroid, frame) : (isNum(assigned.distanceM) ? assigned.distanceM : null);
  const inRange = distanceM === null ? true : (distanceM >= spec.minRangeM && distanceM <= spec.maxRangeM);
  const outOfRangeReason = distanceM === null
    ? null
    : distanceM < spec.minRangeM
      ? "below_min_range"
      : distanceM > spec.maxRangeM
        ? "above_max_range"
        : null;

  const flightTimeSec = computeFlightTimeSec(
    {
      ...spec,
      flightTimeSec: isNum(assigned.explicitFlightTimeSec) ? assigned.explicitFlightTimeSec : undefined,
      distanceM: distanceM !== null ? distanceM : undefined,
    },
    centroid,
    { frame }
  );

  const ammoRemaining = isNum(merged.ammoRemaining)
    ? Math.max(0, Math.floor(merged.ammoRemaining))
    : (isNum(assigned.ammoRemaining) ? assigned.ammoRemaining : null);

  let readiness = "ready";
  if (!inRange) readiness = "out_of_range";
  else if (ammoRemaining !== null && ammoRemaining <= 0) readiness = "out_of_ammo";
  else if (assigned.cooldownTurns > 0) readiness = "reloading";

  assigned.role = spec.role;
  assigned.assetId = spec.assetId;
  assigned.caliberMm = spec.caliberMm;
  assigned.minRangeM = spec.minRangeM;
  assigned.maxRangeM = spec.maxRangeM;
  assigned.projectileSpeedMps = spec.projectileSpeedMps;
  assigned.arcFactor = spec.arcFactor;
  assigned.suppressionRadiusM = spec.suppressionRadiusM;
  assigned.suppressionPower = spec.suppressionPower;
  assigned.tubes = spec.tubes;
  assigned.position = pos ? clone(pos) : assigned.position;
  assigned.distanceM = distanceM;
  assigned.inRange = inRange;
  assigned.outOfRangeReason = outOfRangeReason;
  assigned.flightTimeSec = flightTimeSec;
  assigned.ammoRemaining = ammoRemaining;
  assigned.readiness = readiness;
  return assigned;
}

/**
 * Назначает подразделения (артиллерийские батареи, миномётные взводы, ПТ/стрелковые
 * отделения) в зону огня с расчётом дальности, подлётного времени и готовности.
 */
export function assignUnitsToFireZone(state, zoneId, unitItems, opts = {}) {
  return withBattleFrame({ contexts: [opts, state], active: getActiveAoGridFrame(), sources: [state, zoneId, unitItems, opts] }, () => assignUnitsToFireZoneWithBattleFrame(state, zoneId, unitItems, opts));
}

function assignUnitsToFireZoneWithBattleFrame(state, zoneId, unitItems, opts = {}) {
  const zone = state && state.zones ? state.zones[zoneId] : null;
  if (!zone) throw new RangeError(`assignUnitsToFireZone: зона "${zoneId}" не найдена`);
  if (!Array.isArray(unitItems) || unitItems.length === 0) {
    throw new RangeError("assignUnitsToFireZone: требуется непустой список подразделений");
  }

  const lookup = buildUnitsLookup(opts.units);
  const added = [];

  for (const item of unitItems) {
    const desc = resolveUnitDescriptor(item, lookup);
    if (!desc.id) throw new TypeError("assignUnitsToFireZone: у подразделения отсутствует id");
    const spec = resolveBallisticSpec(desc);
    const existingIdx = zone.assignedUnits.findIndex((u) => u.unitId === desc.id);
    const record = {
      unitId: String(desc.id),
      nameRu: desc.nameRu || String(desc.id),
      role: spec.role,
      assetId: spec.assetId,
      caliberMm: spec.caliberMm,
      minRangeM: spec.minRangeM,
      maxRangeM: spec.maxRangeM,
      projectileSpeedMps: spec.projectileSpeedMps,
      arcFactor: spec.arcFactor,
      suppressionRadiusM: spec.suppressionRadiusM,
      suppressionPower: spec.suppressionPower,
      tubes: spec.tubes,
      position: extractPosition(desc) ? clone(extractPosition(desc)) : null,
      distanceM: isNum(desc.distanceM) ? r2(desc.distanceM) : null,
      explicitFlightTimeSec: isNum(desc.flightTimeSec) && desc.flightTimeSec > 0 ? r2(desc.flightTimeSec) : null,
      flightTimeSec: null,
      inRange: true,
      outOfRangeReason: null,
      ammoRemaining: isNum(desc.ammoRemaining) ? Math.max(0, Math.floor(desc.ammoRemaining)) : null,
      roundsFired: 0,
      fatigue: 0,
      cooldownTurns: 0,
      nextReadyTurn: state.turn,
      readiness: "ready",
    };
    refreshAssignedUnitMetrics(record, zone.centroid, state.frame, desc);
    if (existingIdx >= 0) {
      zone.assignedUnits[existingIdx] = record;
    } else {
      zone.assignedUnits.push(record);
    }
    added.push(record);
  }

  appendLog(state, {
    turn: state.turn,
    zoneId,
    event: "units_assigned",
    textRu: `В зону ${zone.nameRu} назначены подразделения: ${added.map((u) => `${u.nameRu} (${UNIT_ROLE_SPECS[u.role].labelRu}, подлёт ${u.flightTimeSec} с)`).join(", ")}`,
  });

  return zone.assignedUnits;
}

/**
 * Снимает подразделение с задачи в зоне огня.
 */
export function unassignUnitFromFireZone(state, zoneId, unitId) {
  const zone = state && state.zones ? state.zones[zoneId] : null;
  if (!zone) throw new RangeError(`unassignUnitFromFireZone: зона "${zoneId}" не найдена`);
  const before = zone.assignedUnits.length;
  zone.assignedUnits = zone.assignedUnits.filter((u) => u.unitId !== unitId);
  return zone.assignedUnits.length < before;
}

/**
 * Переносит рубеж подвижного заградительного огня (ПЗО) на следующую линию.
 */
export function advancePzoLine(state, zoneId, opts = {}) {
  return withBattleFrame({ contexts: [opts, state], active: getActiveAoGridFrame(), sources: [state, zoneId, opts] }, () => advancePzoLineWithBattleFrame(state, zoneId, opts));
}

function advancePzoLineWithBattleFrame(state, zoneId, opts = {}) {
  const zone = state && state.zones ? state.zones[zoneId] : null;
  if (!zone) throw new RangeError(`advancePzoLine: зона "${zoneId}" не найдена`);
  if (zone.type !== "pzo") {
    throw new RangeError(`advancePzoLine: перенос рубежа поддерживается только для ПЗО (текущий тип: ${zone.type})`);
  }

  const nextIndex = zone.currentLineIndex + 1;
  if (nextIndex > zone.maxShifts) {
    return { shifted: false, reason: "max_shifts_reached", currentLineIndex: zone.currentLineIndex };
  }

  let nextLine;
  if (Array.isArray(zone.lines) && zone.lines[nextIndex]) {
    nextLine = zone.lines[nextIndex];
  } else {
    const sv = opts.shiftVectorM || zone.shiftVectorM || { dx: 0, dy: -200 };
    const shiftedRaw = zone.vertices.map((v) => ({
      x: v.x + sv.dx,
      y: v.y + sv.dy,
    }));
    const poly = normalizePolygon(shiftedRaw, state.frame);
    nextLine = {
      vertices: poly.vertices,
      areaM2: poly.areaM2,
      centroid: poly.centroid,
      bounds: poly.bounds,
    };
    if (!Array.isArray(zone.lines)) zone.lines = [];
    zone.lines[nextIndex] = nextLine;
  }

  zone.currentLineIndex = nextIndex;
  zone.vertices = clone(nextLine.vertices);
  zone.areaM2 = nextLine.areaM2;
  zone.centroid = clone(nextLine.centroid);
  zone.bounds = clone(nextLine.bounds);

  for (const u of zone.assignedUnits) {
    refreshAssignedUnitMetrics(u, zone.centroid, state.frame);
  }

  appendLog(state, {
    turn: state.turn,
    zoneId,
    event: "pzo_line_shifted",
    lineIndex: nextIndex,
    textRu: `ПЗО ${zone.nameRu}: перенос огня на рубеж №${nextIndex + 1} (центр ${zone.centroid.mgrs})`,
  });

  return {
    shifted: true,
    currentLineIndex: nextIndex,
    centroid: clone(zone.centroid),
    areaM2: zone.areaM2,
  };
}

/**
 * Подаёт команду старшего начальника на открытие огня в зоне (для manual / armed).
 */
export function triggerFireZoneManual(state, zoneId, turn = null) {
  return withBattleFrame({ contexts: [state], active: getActiveAoGridFrame(), sources: [state, zoneId, turn] }, () => triggerFireZoneManualWithBattleFrame(state, zoneId, turn));
}

function triggerFireZoneManualWithBattleFrame(state, zoneId, turn = null) {
  const zone = state && state.zones ? state.zones[zoneId] : null;
  if (!zone) throw new RangeError(`triggerFireZoneManual: зона "${zoneId}" не найдена`);
  if (zone.status === "completed" || zone.status === "cancelled") {
    return { triggered: false, reason: `zone_${zone.status}` };
  }
  const t = isNum(turn) ? Math.floor(turn) : state.turn;
  zone.triggered = true;
  zone.triggeredTurn = t;
  zone.status = "active";
  if (zone.mission && zone.mission.status === "planned") {
    zone.mission.status = "active";
    zone.mission.startedTurn = t;
  }
  appendLog(state, {
    turn: t,
    zoneId,
    event: "manual_trigger",
    textRu: `Команда старшего начальника: открыть огонь в зоне ${zone.nameRu} (${zone.codeRu})`,
  });
  return { triggered: true, zoneId, turn: t };
}

// ---------------------------------------------------------------------------
// Планирование огневой задачи: режимы, интенсивность, норма БК, длительность, периодичность
// ---------------------------------------------------------------------------

/**
 * Планирует огневую задачу артиллерии/миномётов для зоны с явным заданием режима,
 * интенсивности, нормы расхода БК, длительности и периодичности.
 */
export function planArtilleryFireMission(state, zoneId, config = {}) {
  return withBattleFrame({ contexts: [state, config], active: getActiveAoGridFrame(), sources: [state, zoneId, config] }, () => planArtilleryFireMissionWithBattleFrame(state, zoneId, config));
}

function planArtilleryFireMissionWithBattleFrame(state, zoneId, config = {}) {
  const zone = state && state.zones ? state.zones[zoneId] : null;
  if (!zone) throw new RangeError(`planArtilleryFireMission: зона "${zoneId}" не найдена`);

  const regimeId = config.regime || (zone.type === "nzo" || zone.type === "pzo" ? "barrage" : "raid");
  const regime = ARTILLERY_FIRE_REGIMES[regimeId];
  if (!regime) {
    throw new RangeError(`planArtilleryFireMission: неизвестный режим огня "${regimeId}"`);
  }

  const intensityId = config.intensity || "normal";
  const intensity = ARTILLERY_INTENSITY_MODES[intensityId];
  if (!intensity) {
    throw new RangeError(`planArtilleryFireMission: неизвестная интенсивность "${intensityId}"`);
  }

  const durationTurns = isNum(config.durationTurns)
    ? Math.max(1, Math.floor(config.durationTurns))
    : regime.defaultDurationTurns;
  const intervalTurns = isNum(config.intervalTurns)
    ? Math.max(1, Math.floor(config.intervalTurns))
    : regime.defaultIntervalTurns;
  const roundsPerBurst = isNum(config.roundsPerBurst)
    ? Math.max(1, Math.floor(config.roundsPerBurst))
    : Math.max(1, Math.round(regime.baseRoundsPerBurst * intensity.roundsMult));

  const unitCount = Math.max(1, zone.assignedUnits.length);
  const expectedBursts = Math.ceil(durationTurns / intervalTurns);
  const defaultAmmoNorm = roundsPerBurst * unitCount * expectedBursts;
  const ammoNormRounds = isNum(config.ammoNormRounds)
    ? Math.max(1, Math.floor(config.ammoNormRounds))
    : defaultAmmoNorm;

  if (isNum(config.totTurn)) zone.totTurn = Math.floor(config.totTurn);
  if (isNum(config.totSec)) zone.totSec = r2(config.totSec);

  const mission = {
    zoneId,
    regime: regimeId,
    regimeLabelRu: regime.labelRu,
    intensity: intensityId,
    intensityLabelRu: intensity.labelRu,
    ammoType: config.ammoType || "he",
    ammoNormRounds,
    ammoRemainingInNorm: ammoNormRounds,
    roundsFiredTotal: 0,
    durationTurns,
    intervalTurns,
    roundsPerBurst,
    elapsedTurns: 0,
    burstsFired: 0,
    pzoAutoShiftTurns: isNum(config.pzoAutoShiftTurns) ? Math.max(0, Math.floor(config.pzoAutoShiftTurns)) : 0,
    status: zone.status === "active" ? "active" : "planned",
    startedTurn: zone.status === "active" ? state.turn : null,
    completedTurn: null,
    completionReason: null,
    completionReasonRu: null,
  };

  zone.mission = mission;
  appendLog(state, {
    turn: state.turn,
    zoneId,
    event: "mission_planned",
    textRu: `Спланирована огневая задача для ${zone.nameRu}: режим «${regime.labelRu}», интенсивность «${intensity.labelRu}», норма БК ${ammoNormRounds} сн., длительность ${durationTurns} ход., периодичность 1/${intervalTurns} ход., ${roundsPerBurst} сн./залп на подразделение`,
  });

  return mission;
}

// ---------------------------------------------------------------------------
// Проверка ROE для автоматического срабатывания по входу противника
// ---------------------------------------------------------------------------

function normalizeRoeConfig(roeInput, zoneRoe) {
  const src = zoneRoe || roeInput || "weapons_tight";
  if (typeof src === "string") {
    return { mode: src, engageAmbiguous: src === "weapons_free" };
  }
  const mode = src.roe || src.wcs || src.mode || "weapons_tight";
  const engageAmbiguous =
    src.engageAmbiguous !== undefined
      ? Boolean(src.engageAmbiguous)
      : src.engage_ambiguous !== undefined
        ? Boolean(src.engage_ambiguous)
        : mode === "weapons_free";
  return { mode, engageAmbiguous };
}

function isTargetAllowedByRoe(contact, roeCfg, zoneSide) {
  if (!contact || typeof contact !== "object") return { allowed: false, reason: "invalid_contact" };
  if (contact.destroyed || contact.alive === false) return { allowed: false, reason: "destroyed" };
  // Запрещаем огонь по подтверждённым своим
  if (contact.confirmedFriendly || (contact.side && contact.side === zoneSide && contact.confirmed !== false)) {
    return { allowed: false, reason: "friendly" };
  }

  if (roeCfg.mode === "weapons_hold") {
    return { allowed: false, reason: "roe_weapons_hold" };
  }

  const isConfirmedHostile = Boolean(
    contact.confirmed === true ||
    contact.identified === true ||
    contact.status === "confirmed" ||
    (contact.hostile === true && contact.confirmed !== false && contact.unidentified !== true)
  );

  if (roeCfg.mode === "weapons_tight") {
    if (isConfirmedHostile) return { allowed: true, reason: "confirmed_hostile" };
    return { allowed: false, reason: "unconfirmed_under_weapons_tight" };
  }

  if (roeCfg.mode === "weapons_free") {
    if (isConfirmedHostile) return { allowed: true, reason: "confirmed_hostile" };
    if (roeCfg.engageAmbiguous) return { allowed: true, reason: "ambiguous_weapons_free" };
    return { allowed: false, reason: "ambiguous_disallowed" };
  }

  return { allowed: false, reason: "unknown_roe" };
}

function targetPriorityScore(target) {
  if (isNum(target.priority)) return target.priority;
  if (target.targetClass && TARGET_CLASS_PRIORITY[target.targetClass]) {
    return TARGET_CLASS_PRIORITY[target.targetClass];
  }
  return 50;
}

// ---------------------------------------------------------------------------
// Пошаговое выполнение зон огня (stepFireZonesTurn)
// ---------------------------------------------------------------------------

/**
 * Выполняет один тактический ход для всех зон сосредоточенного и заградительного огня:
 * проверяет срабатывание (manual / tot / enemy_entry с ROE), периодичность, норму БК,
 * длительность, рассчитывает покрытие площади, подавление и готовность батарей.
 */
export function stepFireZonesTurn(state, context = {}) {
  return withBattleFrame({ contexts: [context, state], active: getActiveAoGridFrame(), sources: [state, context] }, () => stepFireZonesTurnWithBattleFrame(state, context));
}

function stepFireZonesTurnWithBattleFrame(state, context = {}) {
  if (!state || typeof state !== "object" || !state.zones) {
    throw new TypeError("stepFireZonesTurn: некорректное состояние зон огня");
  }

  const turn = isNum(context.turn) ? Math.floor(context.turn) : state.turn + 1;
  const turnDurationSec = isNum(context.turnDurationSec) && context.turnDurationSec > 0
    ? context.turnDurationSec
    : DEFAULT_TURN_DURATION_SEC;
  state.turn = turn;

  const externalRng = context.rng && typeof context.rng.next === "function" ? context.rng : null;
  const rng = externalRng ?? createRng(
    state.rngState ? state.rngState.seed : state.seed,
    state.rngState ? state.rngState.state : undefined,
    state.rngState ? state.rngState.calls : 0
  );

  const unitsLookup = buildUnitsLookup(context.units);
  const enemies = Array.isArray(context.enemies) ? context.enemies : [];
  const manualSet = new Set(Array.isArray(context.manualTriggers) ? context.manualTriggers : []);
  const turnLog = [];

  for (const id of manualSet) {
    if (state.zones[id] && state.zones[id].status === "armed") {
      triggerFireZoneManual(state, id, turn);
    }
  }

  // Детерминированный порядок обработки зон: по приоритету убывания, затем по id
  const orderedZones = Object.values(state.zones).sort(
    (a, b) => b.priority - a.priority || a.id.localeCompare(b.id)
  );

  const zoneReports = [];
  const targetEffects = [];
  const batteryReadiness = {};
  let totalRoundsFired = 0;

  for (const zone of orderedZones) {
    if (zone.status === "completed" || zone.status === "cancelled") {
      zoneReports.push({
        zoneId: zone.id,
        nameRu: zone.nameRu,
        type: zone.type,
        status: zone.status,
        fired: false,
        roundsFiredThisTurn: 0,
        roundsFiredTotal: zone.stats.roundsFiredTotal,
        ammoRemainingInNorm: zone.mission ? zone.mission.ammoRemainingInNorm : null,
        areaCoverageRatio: 0,
        suppressionApplied: 0,
        completionReason: zone.mission ? zone.mission.completionReason : null,
      });
      continue;
    }

    // Обновляем параметры назначенных батарей и уменьшаем кулдауны
    for (const u of zone.assignedUnits) {
      if (u.cooldownTurns > 0) u.cooldownTurns = Math.max(0, u.cooldownTurns - 1);
      const liveUnit = unitsLookup ? unitsLookup[u.unitId] : null;
      refreshAssignedUnitMetrics(u, zone.centroid, state.frame, liveUnit);
    }

    // Находим цели внутри полигона зоны
    const enemiesInZone = [];
    for (const enemy of enemies) {
      const pos = extractPosition(enemy);
      if (!pos) continue;
      if (isPointInPolygon(pos, zone.vertices, { frame: state.frame })) {
        enemiesInZone.push(enemy);
      }
    }

    // Проверяем условия срабатывания, если зона ещё не активна
    let triggerBlockedReason = null;
    let totSchedule = null;

    if (zone.status === "armed") {
      if (zone.triggerMode === "manual") {
        if (zone.triggered) {
          zone.status = "active";
        }
      } else if (zone.triggerMode === "tot") {
        const targetTotTurn = isNum(zone.totTurn)
          ? zone.totTurn
          : (isNum(zone.totSec) ? Math.max(1, Math.ceil(zone.totSec / turnDurationSec)) : turn);
        const targetTotSec = isNum(zone.totSec) ? zone.totSec : targetTotTurn * turnDurationSec;
        if (zone.assignedUnits.length > 0) {
          totSchedule = computeTotSchedule(zone.assignedUnits, zone.centroid, targetTotSec, { frame: state.frame });
          zone.lastTotSchedule = totSchedule;
        }
        if (turn >= targetTotTurn) {
          zone.triggered = true;
          zone.triggeredTurn = turn;
          zone.status = "active";
          const entry = {
            turn,
            zoneId: zone.id,
            event: "tot_impact",
            textRu: `TOT-налёт в зоне ${zone.nameRu}: синхронный приход разрывов на ${targetTotSec} с (макс. подлёт ${totSchedule ? totSchedule.maxFlightTimeSec : 0} с)`,
          };
          appendLog(state, entry);
          turnLog.push(entry);
        }
      } else if (zone.triggerMode === "enemy_entry") {
        const roeCfg = normalizeRoeConfig(context.roe, zone.roe);
        const eligible = [];
        const blockedReasons = [];
        for (const e of enemiesInZone) {
          const check = isTargetAllowedByRoe(e, roeCfg, zone.side);
          if (check.allowed) eligible.push(e);
          else blockedReasons.push(check.reason);
        }
        eligible.sort((a, b) => targetPriorityScore(b) - targetPriorityScore(a) || String(a.id).localeCompare(String(b.id)));

        if (eligible.length > 0) {
          zone.triggered = true;
          zone.triggeredTurn = turn;
          zone.status = "active";
          const top = eligible[0];
          const entry = {
            turn,
            zoneId: zone.id,
            event: "enemy_entry_trigger",
            targetId: top.id,
            textRu: `Автосрабатывание зоны ${zone.nameRu} (${zone.codeRu}): в полигон вошёл противник ${top.id || "цель"} (приоритет ${targetPriorityScore(top)}, ROE: ${roeCfg.mode})`,
          };
          appendLog(state, entry);
          turnLog.push(entry);
        } else if (enemiesInZone.length > 0) {
          triggerBlockedReason = blockedReasons[0] || "roe_blocked";
          const entry = {
            turn,
            zoneId: zone.id,
            event: "trigger_blocked_by_roe",
            reason: triggerBlockedReason,
            textRu: `Зона ${zone.nameRu}: контакт в полигоне не обстрелян (ограничение ROE: ${roeCfg.mode}, причина: ${triggerBlockedReason})`,
          };
          appendLog(state, entry);
          turnLog.push(entry);
        }
      }
    }

    // Если зона осталась в ожидании — фиксируем отчёт и идём дальше
    if (zone.status !== "active") {
      for (const u of zone.assignedUnits) {
        batteryReadiness[u.unitId] = {
          unitId: u.unitId,
          zoneId: zone.id,
          readiness: u.readiness,
          inRange: u.inRange,
          distanceM: u.distanceM,
          flightTimeSec: u.flightTimeSec,
          ammoRemaining: u.ammoRemaining,
          cooldownTurns: u.cooldownTurns,
          nextReadyTurn: turn + u.cooldownTurns,
        };
      }
      zoneReports.push({
        zoneId: zone.id,
        nameRu: zone.nameRu,
        type: zone.type,
        status: zone.status,
        fired: false,
        roundsFiredThisTurn: 0,
        roundsFiredTotal: zone.stats.roundsFiredTotal,
        ammoRemainingInNorm: zone.mission ? zone.mission.ammoRemainingInNorm : null,
        areaCoverageRatio: 0,
        suppressionApplied: 0,
        triggerBlockedReason,
        totSchedule,
      });
      continue;
    }

    // Если огневая задача не была явно спланирована — создаём дефолтную по типу зоны
    if (!zone.mission) {
      planArtilleryFireMission(state, zone.id, {});
    }
    const mission = zone.mission;
    if (mission.status === "planned") {
      mission.status = "active";
      mission.startedTurn = turn;
    }

    // Если в ходе уже достигнута граница нормы или длительности
    if (mission.ammoRemainingInNorm <= 0) {
      mission.status = "completed";
      mission.completedTurn = turn;
      mission.completionReason = "ammo_norm_exhausted";
      mission.completionReasonRu = "Норма расхода БК исчерпана";
      zone.status = "completed";
      continue;
    }
    if (mission.elapsedTurns >= mission.durationTurns) {
      mission.status = "completed";
      mission.completedTurn = turn;
      mission.completionReason = "duration_elapsed";
      mission.completionReasonRu = "Заданная длительность огня завершена";
      zone.status = "completed";
      continue;
    }

    const regime = ARTILLERY_FIRE_REGIMES[mission.regime];
    const intensity = ARTILLERY_INTENSITY_MODES[mission.intensity];
    const zoneType = FIRE_ZONE_TYPES[zone.type];

    const isBurstTurn = mission.elapsedTurns % mission.intervalTurns === 0;
    let roundsFiredThisTurn = 0;
    let effectiveFootprintM2 = 0;
    let weightedPowerSum = 0;
    const firingUnitIds = [];

    if (isBurstTurn) {
      for (const u of zone.assignedUnits) {
        if (mission.ammoRemainingInNorm <= 0) break;
        if (!u.inRange) {
          u.readiness = "out_of_range";
          continue;
        }
        if (u.cooldownTurns > 0) {
          u.readiness = "reloading";
          continue;
        }
        if (u.ammoRemaining !== null && u.ammoRemaining <= 0) {
          u.readiness = "out_of_ammo";
          continue;
        }

        let want = mission.roundsPerBurst;
        if (u.ammoRemaining !== null) want = Math.min(want, u.ammoRemaining);
        const actual = Math.min(want, mission.ammoRemainingInNorm);
        if (actual <= 0) continue;

        roundsFiredThisTurn += actual;
        mission.ammoRemainingInNorm -= actual;
        mission.roundsFiredTotal += actual;
        u.roundsFired += actual;
        if (u.ammoRemaining !== null) {
          u.ammoRemaining = Math.max(0, u.ammoRemaining - actual);
          const liveUnit = unitsLookup ? unitsLookup[u.unitId] : null;
          if (liveUnit && isNum(liveUnit.ammoRemaining)) {
            liveUnit.ammoRemaining = u.ammoRemaining;
          }
        }

        // Накопление усталости/нагрева стволов
        u.fatigue = r3(clamp(u.fatigue + regime.fatiguePerBurst * intensity.heatFatigueMult, 0, 1));
        u.readiness = u.ammoRemaining === 0 ? "out_of_ammo" : "firing";
        u.nextReadyTurn = turn + (mission.intervalTurns > 1 ? mission.intervalTurns : 1);

        // Эффективная площадь подавления на снаряд с учётом перекрытия разрывов
        const perRoundAreaM2 = Math.PI * u.suppressionRadiusM * u.suppressionRadiusM * 0.45;
        effectiveFootprintM2 += actual * perRoundAreaM2;
        weightedPowerSum += actual * u.suppressionPower;
        firingUnitIds.push(u.unitId);
      }
    } else {
      const pauseEntry = {
        turn,
        zoneId: zone.id,
        event: "methodical_pause",
        textRu: `Зона ${zone.nameRu}: пауза по периодичности огня (ход ${mission.elapsedTurns + 1}/${mission.durationTurns}, интервал ${mission.intervalTurns})`,
      };
      appendLog(state, pauseEntry);
      turnLog.push(pauseEntry);
    }

    mission.elapsedTurns += 1;
    zone.stats.turnsActive += 1;
    totalRoundsFired += roundsFiredThisTurn;

    let areaCoverageRatio = 0;
    let suppressionApplied = 0;
    const zoneTargetEffects = [];

    if (roundsFiredThisTurn > 0) {
      mission.burstsFired += 1;
      zone.stats.burstsFired += 1;
      zone.stats.roundsFiredTotal += roundsFiredThisTurn;

      // Покрытие площади полигона (экспоненциальное насыщение 1 - exp(-ratio) в [0, 1])
      const rawRatio =
        (effectiveFootprintM2 * regime.coverageMult * intensity.coverageMult * zoneType.coverageBonus) /
        Math.max(100, zone.areaM2);
      areaCoverageRatio = r3(clamp(1 - Math.exp(-rawRatio), 0, 1));

      const avgPower = weightedPowerSum / roundsFiredThisTurn;
      // Небольшой детерминированный разброс +-5% через rng
      const jitter = 0.95 + rng.next() * 0.1;
      const baseSuppression =
        Math.min(100, roundsFiredThisTurn * 3.8 * avgPower) *
        (0.45 + 0.55 * areaCoverageRatio) *
        regime.suppressionMult *
        intensity.suppressionMult *
        zoneType.suppressionMult *
        jitter;
      suppressionApplied = r2(clamp(baseSuppression, 0, 100));

      zone.stats.lastCoverageRatio = areaCoverageRatio;
      zone.stats.maxCoverageRatio = Math.max(zone.stats.maxCoverageRatio, areaCoverageRatio);
      zone.stats.cumulativeSuppression = r2(zone.stats.cumulativeSuppression + suppressionApplied);

      // Применяем подавление к целям внутри полигона (с учётом приоритета)
      const sortedTargets = [...enemiesInZone].sort(
        (a, b) => targetPriorityScore(b) - targetPriorityScore(a) || String(a.id).localeCompare(String(b.id))
      );
      for (const tgt of sortedTargets) {
        const stanceMult =
          tgt.stance === "dug_in" ? 0.55 : tgt.stance === "prone" ? 0.78 : 1.0;
        const delta = r2(clamp(suppressionApplied * stanceMult, 0, 100));
        const eff = {
          turn,
          zoneId: zone.id,
          targetId: tgt.id,
          priority: targetPriorityScore(tgt),
          suppressionDelta: delta,
          areaCoverageRatio,
        };
        zoneTargetEffects.push(eff);
        targetEffects.push(eff);
      }

      const fireEntry = {
        turn,
        zoneId: zone.id,
        event: "burst_fired",
        roundsFired: roundsFiredThisTurn,
        areaCoverageRatio,
        suppressionApplied,
        textRu: `Зона ${zone.nameRu} (${zone.codeRu}, ${regime.labelRu}/${intensity.labelRu}): выпущено ${roundsFiredThisTurn} сн., остаток нормы ${mission.ammoRemainingInNorm} сн., покрытие ${Math.round(areaCoverageRatio * 100)}%, подавление +${suppressionApplied}`,
      };
      appendLog(state, fireEntry);
      turnLog.push(fireEntry);
    }

    // Проверяем завершение задачи после хода
    if (mission.ammoRemainingInNorm <= 0) {
      mission.status = "completed";
      mission.completedTurn = turn;
      mission.completionReason = "ammo_norm_exhausted";
      mission.completionReasonRu = "Норма расхода БК исчерпана";
      zone.status = "completed";
      const doneEntry = {
        turn,
        zoneId: zone.id,
        event: "mission_completed",
        reason: mission.completionReason,
        textRu: `Задача в зоне ${zone.nameRu} завершена: ${mission.completionReasonRu} (всего ${mission.roundsFiredTotal} сн.)`,
      };
      appendLog(state, doneEntry);
      turnLog.push(doneEntry);
    } else if (mission.elapsedTurns >= mission.durationTurns) {
      mission.status = "completed";
      mission.completedTurn = turn;
      mission.completionReason = "duration_elapsed";
      mission.completionReasonRu = "Заданная длительность огня завершена";
      zone.status = "completed";
      const doneEntry = {
        turn,
        zoneId: zone.id,
        event: "mission_completed",
        reason: mission.completionReason,
        textRu: `Задача в зоне ${zone.nameRu} завершена: ${mission.completionReasonRu} (всего ${mission.roundsFiredTotal} сн.)`,
      };
      appendLog(state, doneEntry);
      turnLog.push(doneEntry);
    } else if (
      zone.type === "pzo" &&
      roundsFiredThisTurn > 0 &&
      mission.pzoAutoShiftTurns > 0 &&
      mission.burstsFired % mission.pzoAutoShiftTurns === 0 &&
      zone.currentLineIndex < zone.maxShifts
    ) {
      advancePzoLine(state, zone.id);
    }

    for (const u of zone.assignedUnits) {
      batteryReadiness[u.unitId] = {
        unitId: u.unitId,
        zoneId: zone.id,
        readiness: u.readiness,
        inRange: u.inRange,
        distanceM: u.distanceM,
        flightTimeSec: u.flightTimeSec,
        ammoRemaining: u.ammoRemaining,
        roundsFired: u.roundsFired,
        fatigue: u.fatigue,
        cooldownTurns: u.cooldownTurns,
        nextReadyTurn: u.nextReadyTurn,
      };
    }

    zoneReports.push({
      zoneId: zone.id,
      nameRu: zone.nameRu,
      type: zone.type,
      status: zone.status,
      isBurstTurn,
      fired: roundsFiredThisTurn > 0,
      firingUnitIds,
      roundsFiredThisTurn,
      roundsFiredTotal: mission.roundsFiredTotal,
      ammoRemainingInNorm: mission.ammoRemainingInNorm,
      elapsedTurns: mission.elapsedTurns,
      durationTurns: mission.durationTurns,
      areaCoverageRatio,
      suppressionApplied,
      currentLineIndex: zone.currentLineIndex,
      totSchedule: totSchedule || zone.lastTotSchedule,
      targetEffects: zoneTargetEffects,
      completionReason: mission.completionReason,
    });
  }

  if (!externalRng) state.rngState = rng.getState();

  return {
    turn,
    zonesProcessed: zoneReports.length,
    totalRoundsFired,
    zoneReports,
    targetEffects,
    batteryReadiness,
    logRu: turnLog,
  };
}

// ---------------------------------------------------------------------------
// Сериализация и десериализация JSON
// ---------------------------------------------------------------------------

/**
 * Сериализует состояние зон огня в JSON-строку.
 */
export function serializeFireZones(state) {
  if (!state || typeof state !== "object" || state.schema !== CONCENTRATED_FIRE_SCHEMA) {
    throw new TypeError("serializeFireZones: некорректное состояние или схема");
  }
  return JSON.stringify(state);
}

/**
 * Восстанавливает состояние зон огня из JSON-строки (или объекта) с проверкой схемы.
 */
export function deserializeFireZones(json) {
  const parsed = typeof json === "string" ? JSON.parse(json) : clone(json);
  if (!parsed || typeof parsed !== "object" || parsed.schema !== CONCENTRATED_FIRE_SCHEMA) {
    throw new TypeError(
      `deserializeFireZones: неверная схема (ожидается "${CONCENTRATED_FIRE_SCHEMA}")`
    );
  }
  if (!parsed.zones || typeof parsed.zones !== "object") {
    throw new TypeError("deserializeFireZones: отсутствует раздел zones");
  }
  return parsed;
}
