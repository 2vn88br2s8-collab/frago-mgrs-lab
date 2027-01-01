// src/quick_battle.js — Блок 10: Генератор быстрых боёв (Quick Battle Generator)
// для доктринального режима (MDMP) на реальных координатах MGRS.
// Чистый детерминированный ES-модуль без DOM, без скрытых бонусов, JSON-сериализуемый.

import { createRng, hashSeed } from "./rng.js";
import { initializeBattleLogistics } from "./sandbox_logistics_network.js";
import {
  latLonToMgrs,
  mgrsToLatLon,
  describePosition,
  offsetMeters,
  distanceMeters,
  azimuthDeg,
} from "./mgrs.js";
import { getSoilAtLatLon } from "./theater_soil_map.js";
import {
  generatePlatoon,
  createSoldier,
  assignTraining,
  computeUnitOodaSeconds,
  normalizeServiceType,
} from "./soldier_model.js";
import { createMdmpPlan, MDMP_POSTURES } from "./mdmp_campaign.js";
import { buildDoctrineBattleConfig, createAoCircle } from "./victory.js";
import { addBattery, createFireSupportState } from "./fire_support.js";
import {
  applyDeploymentToScenario,
  defaultDistanceFromContactAxisM,
  SANDBOX_DEPLOYMENT_DATA,
  deploymentLatLon,
  deploymentZone,
  deploymentFrame,
  deploymentStripPolygon,
  toLocal,
  validateContactAxis,
  normalizeAxisSides,
  assignStrongpointObjectives,
  copyDeploymentZoneLinesToTasks,
  assertDeploymentAxisLength,
  getAttackerObjectives,
  placeBrigadeEngineerSupport,
  applyBrigadeEngineerManualPositions,
} from "./sandbox_deployment.js";
import ORBAT_CATALOG from "../data/orbat_catalog.json" with { type: "json" };
import { HIGHER_ENGINEERING_ASSET_PRESETS, resolveHigherHqGrants, listHigherHqGrantRefusals, higherHqRefusalReason } from "./higher_hq_reserves.js";
import STRUCTURES_DATA from "../data/sandbox_structures.json" with { type: "json" };
import LAYOUTS_DATA from "../data/sandbox_layouts.json" with { type: "json" };
import TASKS_DATA from "../data/sandbox_tasks.json" with { type: "json" };
import PLACES_DATA from "../data/sandbox_places.json" with { type: "json" };

export const QUICK_BATTLE_SCHEMA = "frago-mgrs-quick-battle-v1";
export const QUICK_BATTLE_VERSION = "1.0.0";

const DEG = Math.PI / 180;
const METERS_PER_DEG_LAT = 111132.92;
const METERS_PER_DEG_LON_EQ = 111319.49;

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function r1(v) {
  return Math.round(v * 10) / 10;
}

function r2(v) {
  return Math.round(v * 100) / 100;
}

function r6(v) {
  return Math.round(v * 1e6) / 1e6;
}

function normBearing(deg) {
  const m = deg % 360;
  return m < 0 ? m + 360 : m;
}

function clone(obj) {
  return obj === undefined ? undefined : JSON.parse(JSON.stringify(obj));
}

function sideRu(side) {
  return side === "rf" ? "ВС РФ" : "ЗСУ";
}

function bearingOffsetMeters(anchor, bearingDeg, distM) {
  const rad = normBearing(bearingDeg) * DEG;
  const dxEastM = Math.sin(rad) * distM;
  const dyNorthM = Math.cos(rad) * distM;
  return offsetMeters(anchor, dxEastM, dyNorthM);
}

// ---------------------------------------------------------------------------
// 1. Непрерывная линия северной границы и ЛБС (FLOT_POLYLINE) и участки (FLOT_SECTORS)
// ---------------------------------------------------------------------------
// Ориентация полилинии: с северо-запада (Житомирщина/Черниговщина) на восток и юг
// до Херсона/Днепра. По ходу полилинии (+90° справа) всегда находится сторона ЗСУ,
// слева (-90°) — сторона ВС РФ / внешняя сторона границы.

const RAW_FLOT_POLYLINE = PLACES_DATA.flotPolyline;

export const FLOT_POLYLINE = Object.freeze(
  RAW_FLOT_POLYLINE.map((wp, index) => Object.freeze({
    ...wp,
    index,
    mgrs: latLonToMgrs(wp.lat, wp.lon, 1),
  }))
);

function localTangentBearing(latA, lonA, latB, lonB) {
  const meanLatRad = ((latA + latB) / 2) * DEG;
  const dEast = (lonB - lonA) * Math.cos(meanLatRad) * METERS_PER_DEG_LON_EQ;
  const dNorth = (latB - latA) * METERS_PER_DEG_LAT;
  if (Math.hypot(dEast, dNorth) < 1e-6) return 90;
  return r1(normBearing(Math.atan2(dEast, dNorth) / DEG));
}

function summarizeSoil(lat, lon) {
  const raw = getSoilAtLatLon(lat, lon);
  return {
    soilType: raw.soilClass,
    soilClassRu: raw.soilClassRu,
    regionId: raw.regionId,
    regionName: raw.regionName,
    drainage: raw.drainage,
    usdaTexture: raw.usdaTexture,
    inTheater: raw.inTheater,
    trafficability: raw.trafficability,
  };
}

const RAW_FLOT_SECTORS = PLACES_DATA.flotSectors;

export const FLOT_SECTORS = Object.freeze(
  RAW_FLOT_SECTORS.map((sec) => {
    const soil = summarizeSoil(sec.lat, sec.lon);
    return Object.freeze({
      ...sec,
      mgrs: latLonToMgrs(sec.lat, sec.lon, 1),
      aoRadiusM: Math.round(Math.max(sec.aoWidthM, sec.aoDepthM) / 2),
      soilType: soil.soilType,
      soilClassRu: soil.soilClassRu,
      soil: Object.freeze(soil),
    });
  })
);

const SECTOR_BY_ID = Object.freeze(
  Object.fromEntries(FLOT_SECTORS.map((s) => [s.id, s]))
);

function nearestSectorForLatLon(lat, lon) {
  let best = FLOT_SECTORS[0];
  let bestDist = Infinity;
  const meanLat = lat * DEG;
  const cosLat = Math.cos(meanLat);
  for (const s of FLOT_SECTORS) {
    const dE = (s.lon - lon) * cosLat * METERS_PER_DEG_LON_EQ;
    const dN = (s.lat - lat) * METERS_PER_DEG_LAT;
    const d = Math.hypot(dE, dN);
    if (d < bestDist) {
      bestDist = d;
      best = s;
    }
  }
  return { sector: best, distanceM: r1(bestDist) };
}

/**
 * Проекция произвольной точки клика (lat, lon) на ближайший сегмент непрерывной
 * линии северной границы и ЛБС (FLOT_POLYLINE).
 */
export function pickFlotPoint(latOrPoint, lonArg, opts = {}) {
  let lat;
  let lon;
  let options = opts;
  if (latOrPoint && typeof latOrPoint === "object") {
    options = lonArg && typeof lonArg === "object" ? lonArg : opts;
    if (typeof latOrPoint.mgrs === "string") {
      const ll = mgrsToLatLon(latOrPoint.mgrs);
      lat = ll.lat;
      lon = ll.lon;
    } else {
      lat = Number(latOrPoint.lat);
      lon = Number(latOrPoint.lon);
    }
  } else if (typeof latOrPoint === "string") {
    options = lonArg && typeof lonArg === "object" ? lonArg : opts;
    const ll = mgrsToLatLon(latOrPoint);
    lat = ll.lat;
    lon = ll.lon;
  } else {
    lat = Number(latOrPoint);
    lon = Number(lonArg);
  }

  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    throw new TypeError("pickFlotPoint: lat и lon должны быть конечными числами");
  }

  const cosLat0 = Math.cos(lat * DEG);
  let bestDist = Infinity;
  let bestSeg = 0;
  let bestT = 0;
  let bestLat = FLOT_POLYLINE[0].lat;
  let bestLon = FLOT_POLYLINE[0].lon;
  let bestBearing = 90;

  for (let i = 0; i < FLOT_POLYLINE.length - 1; i++) {
    const a = FLOT_POLYLINE[i];
    const b = FLOT_POLYLINE[i + 1];
    // Локальная касательная плоскость с началом в точке клика (lat, lon)
    const ax = (a.lon - lon) * cosLat0 * METERS_PER_DEG_LON_EQ;
    const ay = (a.lat - lat) * METERS_PER_DEG_LAT;
    const bx = (b.lon - lon) * cosLat0 * METERS_PER_DEG_LON_EQ;
    const by = (b.lat - lat) * METERS_PER_DEG_LAT;
    const vx = bx - ax;
    const vy = by - ay;
    const lenSq = vx * vx + vy * vy;
    let t = 0;
    if (lenSq > 1e-6) {
      t = clamp(((-ax) * vx + (-ay) * vy) / lenSq, 0, 1);
    }
    const px = ax + t * vx;
    const py = ay + t * vy;
    const dist = Math.hypot(px, py);
    if (dist < bestDist) {
      bestDist = dist;
      bestSeg = i;
      bestT = t;
      bestLat = a.lat + t * (b.lat - a.lat);
      bestLon = a.lon + t * (b.lon - a.lon);
      bestBearing = localTangentBearing(a.lat, a.lon, b.lat, b.lon);
    }
  }

  const snappedLat = r6(bestLat);
  const snappedLon = r6(bestLon);
  const mgrs = latLonToMgrs(snappedLat, snappedLon, 1);
  const mgrs100 = latLonToMgrs(snappedLat, snappedLon, 100);
  const soil = summarizeSoil(snappedLat, snappedLon);
  const segA = FLOT_POLYLINE[bestSeg];
  const segB = FLOT_POLYLINE[bestSeg + 1];
  const anchorWp = bestT < 0.5 ? segA : segB;
  const { sector: nearestSector } = nearestSectorForLatLon(snappedLat, snappedLon);
  const aoWidthM = Number.isFinite(options.aoWidthM) ? options.aoWidthM : nearestSector.aoWidthM;
  const aoDepthM = Number.isFinite(options.aoDepthM) ? options.aoDepthM : nearestSector.aoDepthM;

  return {
    id: `flot_click_${bestSeg}_${Math.round(bestT * 100)}`,
    source: "flot_click",
    nameRu: `${anchorWp.regionRu} (ЛБС · ${mgrs100})`,
    regionRu: anchorWp.regionRu,
    descriptionRu: `Участок ЛБС по выбору на карте между точками «${segA.nameRu}» и «${segB.nameRu}». Грунт: ${soil.soilClassRu}.`,
    nearestSectorId: nearestSector.id,
    lat: snappedLat,
    lon: snappedLon,
    mgrs,
    clickedLat: r6(lat),
    clickedLon: r6(lon),
    distanceToFlotM: r1(bestDist),
    segmentIndex: bestSeg,
    t: Math.round(bestT * 10000) / 10000,
    flotBearingDeg: bestBearing,
    terrainType: anchorWp.terrainType || nearestSector.terrainType,
    soilType: soil.soilType,
    soilClassRu: soil.soilClassRu,
    soil,
    aoWidthM,
    aoDepthM,
    aoRadiusM: Math.round(Math.max(aoWidthM, aoDepthM) / 2),
  };
}

export const pickFlotPointByClick = pickFlotPoint;

/**
 * Выбор участка ЛБС: случайный (детерминированно по seed), по sectorId,
 * по клику на карте (clickPoint) или по произвольному центру (customCenter: {lat,lon} | {mgrs} | string).
 */
export function pickFlotSector(opts = {}) {
  const { sectorId = "random", customCenter = null, clickPoint = null, seed = 1, rng = null } = opts || {};

  if (clickPoint) {
    return pickFlotPoint(clickPoint, opts);
  }

  if (customCenter) {
    let lat;
    let lon;
    if (typeof customCenter === "string") {
      const ll = mgrsToLatLon(customCenter);
      lat = ll.lat;
      lon = ll.lon;
    } else if (typeof customCenter === "object" && typeof customCenter.mgrs === "string") {
      const ll = mgrsToLatLon(customCenter.mgrs);
      lat = ll.lat;
      lon = ll.lon;
    } else if (typeof customCenter === "object" && Number.isFinite(customCenter.lat) && Number.isFinite(customCenter.lon)) {
      lat = customCenter.lat;
      lon = customCenter.lon;
    } else {
      throw new TypeError("pickFlotSector: customCenter должен содержать { lat, lon } или MGRS-строку");
    }
    const mgrs = latLonToMgrs(lat, lon, 1);
    const soil = summarizeSoil(lat, lon);
    const snapped = pickFlotPoint(lat, lon);
    const bearing = Number.isFinite(opts.flotBearingDeg) ? normBearing(opts.flotBearingDeg) : snapped.flotBearingDeg;
    const aoWidthM = Number.isFinite(opts.aoWidthM) ? opts.aoWidthM : 6000;
    const aoDepthM = Number.isFinite(opts.aoDepthM) ? opts.aoDepthM : 5000;
    return {
      id: "custom_sector",
      source: "custom_center",
      nameRu: `Пользовательский участок (${latLonToMgrs(lat, lon, 100)})`,
      regionRu: soil.regionName || snapped.regionRu,
      descriptionRu: `Пользовательский район AO в точке ${mgrs}. Грунт: ${soil.soilClassRu}.`,
      nearestSectorId: snapped.nearestSectorId,
      lat: r6(lat),
      lon: r6(lon),
      mgrs,
      flotBearingDeg: bearing,
      terrainType: opts.terrainType || snapped.terrainType,
      soilType: soil.soilType,
      soilClassRu: soil.soilClassRu,
      soil,
      aoWidthM,
      aoDepthM,
      aoRadiusM: Math.round(Math.max(aoWidthM, aoDepthM) / 2),
    };
  }

  if (sectorId && sectorId !== "random") {
    const found = SECTOR_BY_ID[sectorId];
    if (!found) {
      throw new RangeError(`Неизвестный участок ЛБС: ${sectorId}`);
    }
    return { ...clone(found), source: "named_sector" };
  }

  const prng = rng || createRng(hashSeed(`flot_sector_${seed}`));
  const chosen = prng.pick(FLOT_SECTORS);
  return { ...clone(chosen), source: "random_sector" };
}

// ---------------------------------------------------------------------------
// 2. Конструктор составов обеих сторон (FORCE_ECHELONS, REINFORCEMENT_OPTIONS)
// ---------------------------------------------------------------------------

export const FORCE_ECHELONS = Object.freeze({
  squad: Object.freeze({
    id: "squad",
    labelRu: "Отделение",
    shortRu: "Отд.",
    scaleRank: 1,
    maneuverSquads: 1,
    platoons: 0,
    hqGroups: 0,
    frontageM: 450,
    descriptionRu: "1 манёвренное стрелковое/механизированное отделение.",
  }),
  platoon: Object.freeze({
    id: "platoon",
    labelRu: "Взвод",
    shortRu: "Взв.",
    scaleRank: 2,
    maneuverSquads: 3,
    platoons: 1,
    hqGroups: 1,
    frontageM: 1100,
    descriptionRu: "3 манёвренных отделения и управление взвода.",
  }),
  company: Object.freeze({
    id: "company",
    labelRu: "Рота",
    shortRu: "Рота",
    scaleRank: 3,
    maneuverSquads: 9,
    platoons: 3,
    hqGroups: 4,
    frontageM: 2200,
    descriptionRu: "3 взвода (9 манёвренных отделений) и управление роты.",
  }),
});

export const REINFORCEMENT_OPTIONS = Object.freeze({
  armor: Object.freeze({
    id: "armor",
    labelRu: "Бронетехника",
    shortRu: "Броня",
    role: "armor",
    descriptionRu: "Приданный экипаж БМП/танка для огневой поддержки и прорыва.",
  }),
  artillery: Object.freeze({
    id: "artillery",
    labelRu: "Артиллерия и миномёты",
    shortRu: "Арта",
    role: "artillery",
    descriptionRu: "Миномётный расчёт / секция непрямого огня для подавления и дымов.",
  }),
  uav: Object.freeze({
    id: "uav",
    labelRu: "Тактические БпЛА",
    shortRu: "БпЛА",
    role: "uav",
    descriptionRu: "Расчёт тактических разведывательных и корректировочных БпЛА.",
  }),
  ew: Object.freeze({
    id: "ew",
    labelRu: "Средства РЭБ",
    shortRu: "РЭБ",
    role: "ew",
    descriptionRu: "Мобильный пост радиоэлектронной борьбы и радиотехнической разведки.",
  }),
  engineering: Object.freeze({
    id: "engineering",
    labelRu: "Инженерное обеспечение",
    shortRu: "Инж.",
    role: "engineering",
    descriptionRu: "Инженерно-сапёрное отделение: минирование, разминирование и фортификация.",
  }),
});

export const REINFORCEMENT_IDS = Object.freeze(Object.keys(REINFORCEMENT_OPTIONS));

function normalizeReinforcements(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const id = typeof item === "string" ? item.trim().toLowerCase() : "";
    if (!REINFORCEMENT_OPTIONS[id]) {
      throw new RangeError(`Неизвестное усиление: ${item}`);
    }
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function makeSupportSoldiers({ side, billets, idPrefix, squadId, anchor, rng, usedNames, usedCallsigns, serviceType }) {
  const soldiers = [];
  for (let i = 0; i < billets.length; i++) {
    const pos = offsetMeters(anchor, (i - (billets.length - 1) / 2) * 4, 0);
    const s = createSoldier({
      side,
      billetId: billets[i],
      rng,
      usedNames,
      usedCallsigns,
      position: pos,
      id: `${idPrefix}_${i + 1}`,
      squadId,
      serviceType,
    });
    soldiers.push(s);
  }
  return soldiers;
}

function buildUnitRecord({ id, name, shortName, side, role, echelon, pos, soldiers, extra = {} }) {
  const desc = describePosition(pos);
  const base = {
    id,
    name,
    shortName,
    side,
    role,
    echelon,
    position: { lat: r6(desc.lat), lon: r6(desc.lon) },
    mgrs: desc.mgrs,
    eastingM: r1(desc.utm.eastingM),
    northingM: r1(desc.utm.northingM),
    soldiers,
    morale: 100,
    suppression: 0,
    maneuverMode: "contact",
    hiddenBonuses: false,
    ...extra,
  };
  base.oodaSec = r1(computeUnitOodaSeconds(base));
  return base;
}

/**
 * Собрать состав одной стороны (ЗСУ или ВС РФ) с живыми бойцами из src/soldier_model.js.
 */
export function buildQuickBattleForce(opts = {}) {
  const side = opts.side === "rf" ? "rf" : "zsu";
  const echelonId = opts.echelon || "platoon";
  const ech = FORCE_ECHELONS[echelonId];
  if (!ech) throw new RangeError(`Неизвестный масштаб подразделения: ${echelonId}`);
  if (opts.serviceType !== undefined) normalizeServiceType(opts.serviceType);

  const reinforcements = normalizeReinforcements(opts.reinforcements || []);
  const seed = Number.isFinite(opts.seed) ? Math.floor(opts.seed) : hashSeed(String(opts.seed ?? 1));
  const rng = opts.rng || createRng(hashSeed(`qb_force_${side}_${echelonId}_${seed}`));

  const anchor = opts.anchor
    ? describePosition(opts.anchor)
    : describePosition({ lat: FLOT_SECTORS[0].lat, lon: FLOT_SECTORS[0].lon });
  const tangentDeg = Number.isFinite(opts.flotBearingDeg) ? normBearing(opts.flotBearingDeg) : 90;
  // Направление в тыл стороны: ЗСУ справа (+90°), ВС РФ слева (-90°)
  const rearDeg = side === "zsu" ? normBearing(tangentDeg + 90) : normBearing(tangentDeg - 90);

  const units = [];
  const usedNames = new Set();
  const usedCallsigns = new Set();

  if (echelonId === "squad") {
    const sqSeed = hashSeed(`sq_${side}_${seed}`);
    const sqData = generatePlatoon({
      side,
      templateId: "rifle_squad",
      anchorMgrs: anchor.mgrs,
      seed: sqSeed,
      serviceType: opts.serviceType,
    });
    for (const s of sqData.soldiers) {
      usedNames.add(s.fullName);
      usedCallsigns.add(s.callsign);
    }
    units.push(
      buildUnitRecord({
        id: `${side}_sq1`,
        name: `1-е отделение (${sideRu(side)})`,
        shortName: `1-е отд. ${sideRu(side)}`,
        side,
        role: "infantry",
        echelon: "squad",
        pos: anchor,
        soldiers: sqData.soldiers,
      })
    );
  } else if (echelonId === "platoon") {
    const pltSeed = hashSeed(`plt_${side}_${seed}`);
    const plt = generatePlatoon({
      side,
      templateId: "mechanized_platoon",
      anchorMgrs: anchor.mgrs,
      seed: pltSeed,
      serviceType: opts.serviceType,
    });
    for (const s of plt.soldiers) {
      usedNames.add(s.fullName);
      usedCallsigns.add(s.callsign);
    }
    const hqSoldiers = plt.soldiers.filter((s) => s.squadId === "hq");
    const hqPos = bearingOffsetMeters(anchor, rearDeg, 140);
    units.push(
      buildUnitRecord({
        id: `${side}_plt_hq`,
        name: `Управление взвода (${sideRu(side)})`,
        shortName: `Упр. взв. ${sideRu(side)}`,
        side,
        role: "hq",
        echelon: "platoon",
        pos: hqPos,
        soldiers: hqSoldiers,
      })
    );
    const offsets = [-260, 0, 260];
    ["sq1", "sq2", "sq3"].forEach((sqId, idx) => {
      const sqPos = bearingOffsetMeters(anchor, tangentDeg, offsets[idx]);
      const sqSoldiers = plt.soldiers.filter((s) => s.squadId === sqId);
      units.push(
        buildUnitRecord({
          id: `${side}_${sqId}`,
          name: `${idx + 1}-е отделение (${sideRu(side)})`,
          shortName: `${idx + 1}-е отд. ${sideRu(side)}`,
          side,
          role: "infantry",
          echelon: "squad",
          pos: sqPos,
          soldiers: sqSoldiers,
        })
      );
    });
  } else if (echelonId === "company") {
    const hqAnchor = bearingOffsetMeters(anchor, rearDeg, 320);
    const coHq = generatePlatoon({
      side,
      templateId: "company_hq",
      anchorMgrs: hqAnchor.mgrs,
      seed: hashSeed(`co_hq_${side}_${seed}`),
      serviceType: opts.serviceType,
    });
    for (const s of coHq.soldiers) {
      usedNames.add(s.fullName);
      usedCallsigns.add(s.callsign);
    }
    units.push(
      buildUnitRecord({
        id: `${side}_co_hq`,
        name: `Управление роты (${sideRu(side)})`,
        shortName: `Упр. роты ${sideRu(side)}`,
        side,
        role: "hq",
        echelon: "company",
        pos: hqAnchor,
        soldiers: coHq.soldiers,
      })
    );

    const platoonOffsets = [-680, 0, 680];
    for (let p = 0; p < 3; p++) {
      const pltAnchor = bearingOffsetMeters(anchor, tangentDeg, platoonOffsets[p]);
      const plt = generatePlatoon({
        side,
        templateId: "mechanized_platoon",
        anchorMgrs: pltAnchor.mgrs,
        seed: hashSeed(`co_plt${p + 1}_${side}_${seed}`),
        serviceType: opts.serviceType,
      });
      // Переназначаем уникальные id бойцов в пределах роты
      for (const s of plt.soldiers) {
        s.id = `${side}_p${p + 1}_${s.id}`;
        usedNames.add(s.fullName);
        usedCallsigns.add(s.callsign);
      }
      const sqOffsets = [-180, 0, 180];
      ["sq1", "sq2", "sq3"].forEach((sqId, idx) => {
        const sqPos = bearingOffsetMeters(pltAnchor, tangentDeg, sqOffsets[idx]);
        const sqSoldiers = idx === 0
          ? plt.soldiers.filter((s) => s.squadId === "hq" || s.squadId === sqId)
          : plt.soldiers.filter((s) => s.squadId === sqId);
        units.push(
          buildUnitRecord({
            id: `${side}_p${p + 1}_${sqId}`,
            name: `${p + 1}-й взв. / ${idx + 1}-е отд. (${sideRu(side)})`,
            shortName: `${p + 1}в/${idx + 1}о ${sideRu(side)}`,
            side,
            role: "infantry",
            echelon: "squad",
            pos: sqPos,
            soldiers: sqSoldiers,
          })
        );
      });
    }
  }

  // Модульные усиления (размещаются за боевым порядком или на флангах)
  reinforcements.forEach((reinfId, rIdx) => {
    const lateral = (rIdx - (reinforcements.length - 1) / 2) * 240;
    const depth = reinfId === "artillery" ? 480 : reinfId === "ew" || reinfId === "uav" ? 360 : 210;
    const basePos = bearingOffsetMeters(
      bearingOffsetMeters(anchor, tangentDeg, lateral),
      rearDeg,
      depth
    );

    if (reinfId === "armor") {
      const armorTpl = `bmp_crew_${side}`;
      const armorData = generatePlatoon({
        side,
        templateId: armorTpl,
        anchorMgrs: basePos.mgrs,
        seed: hashSeed(`reinf_armor_${side}_${seed}`),
        serviceType: opts.serviceType,
      });
      units.push(
        buildUnitRecord({
          id: `${side}_reinf_armor`,
          name: `Бронегруппа БМП/танк (${sideRu(side)})`,
          shortName: `Броня ${sideRu(side)}`,
          side,
          role: "armor",
          echelon: "reinforcement",
          pos: basePos,
          soldiers: armorData.soldiers,
          extra: {
            reinforcementType: "armor",
            moverClass: "tracked",
            vehicle: {
              type: echelonId === "company" ? "tank_and_ifv" : "ifv",
              labelRu: echelonId === "company" ? "Танк + БМП" : "БМП",
              armorClass: echelonId === "company" ? "heavy" : "medium",
            },
          },
        })
      );
    } else if (reinfId === "artillery") {
      const mortarTpl = echelonId === "company" ? `mortar_platoon_${side}` : `mortar_crew_${side}`;
      const artData = generatePlatoon({
        side,
        templateId: mortarTpl,
        anchorMgrs: basePos.mgrs,
        seed: hashSeed(`reinf_art_${side}_${seed}`),
        serviceType: opts.serviceType,
      });
      units.push(
        buildUnitRecord({
          id: `${side}_reinf_artillery`,
          name: `Миномётная секция 82/120-мм (${sideRu(side)})`,
          shortName: `Миномёты ${sideRu(side)}`,
          side,
          role: "artillery",
          echelon: "reinforcement",
          pos: basePos,
          soldiers: artData.soldiers,
          extra: {
            reinforcementType: "artillery",
            artilleryAsset: {
              caliberMm: echelonId === "company" ? 120 : 82,
              tubes: echelonId === "company" ? 2 : 1,
              maxRangeM: echelonId === "company" ? 7200 : 4000,
              heRounds: echelonId === "company" ? 48 : 24,
              smokeRounds: echelonId === "company" ? 12 : 6,
            },
          },
        })
      );
    } else if (reinfId === "uav") {
      const uavSoldiers = makeSupportSoldiers({
        side,
        billets: ["recon_squad_leader", "scout_radiotelephonist", "scout"],
        idPrefix: `${side}_reinf_uav`,
        squadId: "uav_team",
        anchor: basePos,
        rng,
        usedNames,
        usedCallsigns,
        serviceType: opts.serviceType,
      });
      units.push(
        buildUnitRecord({
          id: `${side}_reinf_uav`,
          name: `Расчёт тактических БпЛА (${sideRu(side)})`,
          shortName: `БпЛА ${sideRu(side)}`,
          side,
          role: "uav",
          echelon: "reinforcement",
          pos: basePos,
          soldiers: uavSoldiers,
          extra: {
            reinforcementType: "uav",
            uavAssets: {
              dronesAvailable: echelonId === "company" ? 4 : 2,
              enduranceMin: 35,
              maxRangeM: 5500,
              sensorModes: ["eo", "ir"],
            },
          },
        })
      );
    } else if (reinfId === "ew") {
      const ewSoldiers = makeSupportSoldiers({
        side,
        billets: ["squad_leader", "scout_radiotelephonist", "rifleman"],
        idPrefix: `${side}_reinf_ew`,
        squadId: "ew_team",
        anchor: basePos,
        rng,
        usedNames,
        usedCallsigns,
        serviceType: opts.serviceType,
      });
      units.push(
        buildUnitRecord({
          id: `${side}_reinf_ew`,
          name: `Пост РЭБ / РТР (${sideRu(side)})`,
          shortName: `РЭБ ${sideRu(side)}`,
          side,
          role: "ew",
          echelon: "reinforcement",
          pos: basePos,
          soldiers: ewSoldiers,
          extra: {
            reinforcementType: "ew",
            ewJammer: {
              jamRadiusM: echelonId === "company" ? 3200 : 2000,
              rtrDetectRadiusM: 4500,
              targets: ["radio", "uav_link"],
            },
          },
        })
      );
    } else if (reinfId === "engineering") {
      const engSoldiers = makeSupportSoldiers({
        side,
        billets: ["squad_leader", "senior_rifleman", "rifleman", "rifleman"],
        idPrefix: `${side}_reinf_eng`,
        squadId: "eng_team",
        anchor: basePos,
        rng,
        usedNames,
        usedCallsigns,
        serviceType: opts.serviceType,
      });
      units.push(
        buildUnitRecord({
          id: `${side}_reinf_engineering`,
          name: `Инженерно-сапёрная группа (${sideRu(side)})`,
          shortName: `Сапёры ${sideRu(side)}`,
          side,
          role: "engineering",
          echelon: "reinforcement",
          pos: basePos,
          soldiers: engSoldiers,
          extra: {
            reinforcementType: "engineering",
            engineeringKit: {
              atMines: echelonId === "company" ? 24 : 12,
              apMines: echelonId === "company" ? 18 : 8,
              breachCharges: 4,
              diggingRateMult: 1.5,
            },
          },
        })
      );
    }
  });

  const totalSoldiers = units.reduce((acc, u) => acc + (u.soldiers ? u.soldiers.length : 0), 0);

  return {
    side,
    sideLabelRu: sideRu(side),
    echelon: echelonId,
    echelonLabelRu: ech.labelRu,
    reinforcements,
    unitCount: units.length,
    totalSoldiers,
    hiddenBonuses: false,
    units,
  };
}

// ---------------------------------------------------------------------------
// 3. Автоматический подбор сил противника (autoSelectEnemyForce)
// ---------------------------------------------------------------------------

const TERRAIN_REINFORCEMENT_BIAS = Object.freeze({
  forest_marsh: ["engineering", "uav", "ew"],
  forest_steppe: ["uav", "artillery", "armor"],
  urban_river: ["engineering", "artillery", "uav"],
  river_crossing: ["artillery", "engineering", "uav"],
  pine_forest: ["engineering", "uav", "ew"],
  urban_heights: ["artillery", "engineering", "uav"],
  steppe_industrial: ["armor", "artillery", "uav"],
  open_steppe: ["armor", "artillery", "uav"],
  river_delta: ["artillery", "uav", "ew"],
});

const ECHELON_ORDER = Object.freeze(["squad", "platoon", "company"]);

function stepEchelon(echelonId, delta) {
  const idx = ECHELON_ORDER.indexOf(echelonId);
  if (idx < 0) return "platoon";
  return ECHELON_ORDER[clamp(idx + delta, 0, ECHELON_ORDER.length - 1)];
}

/**
 * Автоматически подбирает доктринально сбалансированный состав противника
 * под масштаб игрока, задачу боя и участок ЛБС (без скрытых бонусов).
 */
export function autoSelectEnemyForce(playerForce = {}, sector = null, task = null, seed = 1) {
  const playerSide = playerForce.side === "rf" ? "rf" : "zsu";
  const enemySide = playerSide === "rf" ? "zsu" : "rf";
  const playerEchelon = FORCE_ECHELONS[playerForce.echelon] ? playerForce.echelon : "platoon";
  const playerReinf = Array.isArray(playerForce.reinforcements) ? playerForce.reinforcements : [];

  const taskId = typeof task === "string" ? task : (task && task.id) || "meeting_engagement";
  const taskDef = QUICK_BATTLE_TASKS[taskId] || QUICK_BATTLE_TASKS.meeting_engagement;
  const terrainType = (sector && sector.terrainType) || "forest_steppe";
  const terrainBias = TERRAIN_REINFORCEMENT_BIAS[terrainType] || TERRAIN_REINFORCEMENT_BIAS.forest_steppe;

  const rng = createRng(hashSeed(`auto_enemy_${enemySide}_${playerEchelon}_${taskId}_${terrainType}_${seed}`));

  let enemyEchelon = playerEchelon;
  let ratioTarget = "1:1";
  const desiredReinf = new Set();
  let rationaleRu = "";

  if (taskId === "prepared_defense" || taskId === "hasty_defense") {
    // Игрок в обороне -> противник наступает с доктринальным перевесом (до 3:1) и ударными усилениями
    enemyEchelon = playerEchelon === "company" ? "company" : stepEchelon(playerEchelon, 1);
    ratioTarget = taskId === "prepared_defense" ? "3:1" : "2:1";
    desiredReinf.add("armor");
    desiredReinf.add("artillery");
    if (taskId === "prepared_defense" || playerEchelon === "company" || playerReinf.length >= 2) {
      desiredReinf.add("uav");
    }
    if (playerEchelon === "company") {
      desiredReinf.add("ew");
      if (terrainBias.includes("engineering")) desiredReinf.add("engineering");
    }
    rationaleRu = `Противник (${sideRu(enemySide)}) ведёт наступление в соотношении ~${ratioTarget} с бронегруппой и артподдержкой.`;
  } else if (taskId === "deliberate_attack" || taskId === "hasty_attack") {
    // Игрок наступает -> противник обороняется на подготовленном/поспешном рубеже
    enemyEchelon = playerEchelon === "squad" ? "squad" : (taskId === "hasty_attack" ? stepEchelon(playerEchelon, -1) : playerEchelon);
    ratioTarget = taskId === "deliberate_attack" ? "1:2" : "1:2.5";
    desiredReinf.add("engineering");
    desiredReinf.add("artillery");
    if (terrainBias.includes("uav") || playerReinf.includes("uav")) desiredReinf.add("uav");
    if (playerReinf.includes("uav") || playerReinf.includes("ew")) desiredReinf.add("ew");
    rationaleRu = `Противник (${sideRu(enemySide)}) держит оборону с инженерным оборудованием и миномётным прикрытием.`;
  } else if (taskId === "recon_in_force") {
    // Разведка боем -> противник выделяет боевое охранение / подвижный резерв
    enemyEchelon = playerEchelon === "company" ? "platoon" : playerEchelon;
    ratioTarget = "1:1.5";
    desiredReinf.add(terrainBias[0]);
    if (rng.chance(0.65) || playerReinf.length > 0) desiredReinf.add("uav");
    rationaleRu = `Противник (${sideRu(enemySide)}) развернул боевое охранение с учётом местности (${terrainType}).`;
  } else {
    // Встречный бой -> паритет ~1:1 + профильные усиления местности
    enemyEchelon = playerEchelon;
    ratioTarget = "1:1";
    const targetCount = Math.max(1, Math.min(3, playerReinf.length || 1));
    for (const r of terrainBias) {
      if (desiredReinf.size >= targetCount) break;
      desiredReinf.add(r);
    }
    if (desiredReinf.size < targetCount) {
      const pool = REINFORCEMENT_IDS.filter((id) => !desiredReinf.has(id));
      while (desiredReinf.size < targetCount && pool.length) {
        const pick = rng.pick(pool);
        desiredReinf.add(pick);
        pool.splice(pool.indexOf(pick), 1);
      }
    }
    rationaleRu = `Встречный бой: противник (${sideRu(enemySide)}) подобран в паритете ~${ratioTarget} под рельеф участка.`;
  }

  // Детерминированный порядок усилений по REINFORCEMENT_IDS
  const reinforcements = REINFORCEMENT_IDS.filter((id) => desiredReinf.has(id));

  return {
    side: enemySide,
    sideLabelRu: sideRu(enemySide),
    echelon: enemyEchelon,
    echelonLabelRu: FORCE_ECHELONS[enemyEchelon].labelRu,
    reinforcements,
    ratioTarget,
    taskId: taskDef.id,
    terrainType,
    autoSelected: true,
    hiddenBonuses: false,
    rationaleRu,
  };
}

// ---------------------------------------------------------------------------
// 4. Задачи (6 доктринальных типов боя), погода и время суток
// ---------------------------------------------------------------------------

export const QUICK_BATTLE_TASKS = Object.freeze({
  meeting_engagement: Object.freeze({
    id: "meeting_engagement",
    labelRu: "Встречный бой",
    descriptionRu: "Обе стороны выдвигаются с марша к центральному рубежу в равных условиях подготовки.",
    combatType: "meeting",
    transitionMode: "from_depth",
    playerPosture: "attack",
    enemyPosture: "attack",
    attackerRole: "both",
    prepBudgetMin: 45,
    engineeringBudget: 1,
    maxTurns: 16,
    flotStandoffM: { zsu: 950, rf: 950 },
  }),
  deliberate_attack: Object.freeze({
    id: "deliberate_attack",
    labelRu: "Планомерное наступление",
    descriptionRu: "Подготовленный прорыв рубежа обороны противника с разведкой, ОВгП и инженерным обеспечением.",
    combatType: "breakthrough",
    transitionMode: "from_depth",
    playerPosture: "attack",
    enemyPosture: "defend",
    attackerRole: "player",
    prepBudgetMin: 90,
    engineeringBudget: 2,
    maxTurns: 20,
    flotStandoffM: { zsu: 900, rf: 700 },
  }),
  hasty_attack: Object.freeze({
    id: "hasty_attack",
    labelRu: "Наступление с ходу",
    descriptionRu: "Быстрая атака из непосредственного соприкосновения при ограниченном времени подготовки.",
    combatType: "breakthrough",
    transitionMode: "direct_contact",
    playerPosture: "attack",
    enemyPosture: "defend",
    attackerRole: "player",
    prepBudgetMin: 45,
    engineeringBudget: 1,
    maxTurns: 16,
    flotStandoffM: { zsu: 650, rf: 650 },
  }),
  prepared_defense: Object.freeze({
    id: "prepared_defense",
    labelRu: "Подготовленная оборона",
    descriptionRu: "Удержание заранее оборудованного рубежа обороны против превосходящих сил наступающего.",
    combatType: "breakthrough",
    transitionMode: "from_depth",
    playerPosture: "defend",
    enemyPosture: "attack",
    attackerRole: "enemy",
    prepBudgetMin: 120,
    engineeringBudget: 3,
    maxTurns: 20,
    flotStandoffM: { zsu: 650, rf: 1050 },
  }),
  hasty_defense: Object.freeze({
    id: "hasty_defense",
    labelRu: "Поспешная оборона",
    descriptionRu: "Срочный переход к обороне в условиях непосредственного соприкосновения с противником.",
    combatType: "breakthrough",
    transitionMode: "direct_contact",
    playerPosture: "defend",
    enemyPosture: "attack",
    attackerRole: "enemy",
    prepBudgetMin: 60,
    engineeringBudget: 1,
    maxTurns: 16,
    flotStandoffM: { zsu: 600, rf: 750 },
  }),
  recon_in_force: Object.freeze({
    id: "recon_in_force",
    labelRu: "Разведка боем",
    descriptionRu: "Вскрытие системы огня, позиций и резервов противника ограниченным составом с последующим выходом.",
    combatType: "meeting",
    transitionMode: "direct_contact",
    playerPosture: "recon",
    enemyPosture: "defend",
    attackerRole: "player",
    prepBudgetMin: 45,
    engineeringBudget: 1,
    maxTurns: 14,
    flotStandoffM: { zsu: 750, rf: 750 },
  }),
});

export const WEATHER_PRESETS = Object.freeze({
  clear: Object.freeze({
    id: "clear",
    labelRu: "Ясно",
    visibilityMult: 1.0,
    opticsMult: 1.0,
    thermalMult: 1.0,
    groundWetness: 0.1,
    defaultWindSpeedMs: 3,
    defaultTempC: 18,
    seasonHint: "summer",
  }),
  overcast: Object.freeze({
    id: "overcast",
    labelRu: "Пасмурно",
    visibilityMult: 0.9,
    opticsMult: 0.92,
    thermalMult: 0.96,
    groundWetness: 0.2,
    defaultWindSpeedMs: 5,
    defaultTempC: 13,
    seasonHint: "autumn",
  }),
  fog: Object.freeze({
    id: "fog",
    labelRu: "Туман",
    visibilityMult: 0.35,
    opticsMult: 0.3,
    thermalMult: 0.65,
    groundWetness: 0.35,
    defaultWindSpeedMs: 1.5,
    defaultTempC: 7,
    seasonHint: "autumn",
  }),
  rain: Object.freeze({
    id: "rain",
    labelRu: "Дождь",
    visibilityMult: 0.68,
    opticsMult: 0.65,
    thermalMult: 0.8,
    groundWetness: 0.65,
    defaultWindSpeedMs: 6,
    defaultTempC: 10,
    seasonHint: "autumn",
  }),
  heavy_rain: Object.freeze({
    id: "heavy_rain",
    labelRu: "Ливень",
    visibilityMult: 0.45,
    opticsMult: 0.4,
    thermalMult: 0.62,
    groundWetness: 0.92,
    defaultWindSpeedMs: 10,
    defaultTempC: 8,
    seasonHint: "autumn",
  }),
  snow: Object.freeze({
    id: "snow",
    labelRu: "Снег",
    visibilityMult: 0.58,
    opticsMult: 0.55,
    thermalMult: 0.9,
    groundWetness: 0.5,
    defaultWindSpeedMs: 5.5,
    defaultTempC: -5,
    seasonHint: "winter",
  }),
  storm: Object.freeze({
    id: "storm",
    labelRu: "Шторм / гроза",
    visibilityMult: 0.38,
    opticsMult: 0.35,
    thermalMult: 0.55,
    groundWetness: 0.98,
    defaultWindSpeedMs: 16,
    defaultTempC: 6,
    seasonHint: "autumn",
  }),
});

export const TIME_OF_DAY_PRESETS = Object.freeze({
  dawn: Object.freeze({
    id: "dawn",
    labelRu: "Рассвет",
    startClock: "05:30",
    light: "dawn",
    ambientLight: 0.45,
    nvgRequired: false,
  }),
  day: Object.freeze({
    id: "day",
    labelRu: "День",
    startClock: "11:00",
    light: "day",
    ambientLight: 1.0,
    nvgRequired: false,
  }),
  dusk: Object.freeze({
    id: "dusk",
    labelRu: "Сумерки",
    startClock: "19:30",
    light: "dusk",
    ambientLight: 0.4,
    nvgRequired: false,
  }),
  night: Object.freeze({
    id: "night",
    labelRu: "Ночь",
    startClock: "23:30",
    light: "night",
    ambientLight: 0.12,
    nvgRequired: true,
  }),
});

// ---------------------------------------------------------------------------
// 5. Генерация полного доктринального сценария (generateQuickBattle)
// ---------------------------------------------------------------------------

/**
 * Генерирует готовый сценарий быстрого боя в доктринальном режиме (MDMP),
 * совместимый с src/turn_engine.js (createGameState) и src/mdmp_campaign.js.
 */
export function generateQuickBattle(options = {}) {
  const seed = Number.isFinite(options.seed) ? Math.floor(options.seed) : hashSeed(String(options.seed ?? 20260101));
  const rng = createRng(seed);

  const playerSide = options.playerSide === "rf" ? "rf" : "zsu";
  const enemySide = playerSide === "rf" ? "zsu" : "rf";

  // 1. Участок ЛБС
  const sector = pickFlotSector({
    sectorId: options.sectorId ?? "random",
    customCenter: options.customCenter ?? null,
    clickPoint: options.clickPoint ?? null,
    seed,
    rng: rng.fork("sector"),
  });

  // 2. Задача (6 доктринальных типов)
  const taskId = options.taskId || options.task || "meeting_engagement";
  const taskDef = QUICK_BATTLE_TASKS[taskId];
  if (!taskDef) throw new RangeError(`Неизвестная задача быстрого боя: ${taskId}`);

  // 3. Погода и время суток
  const weatherId = options.weather || "clear";
  const weatherPreset = WEATHER_PRESETS[weatherId];
  if (!weatherPreset) throw new RangeError(`Неизвестный пресет погоды: ${weatherId}`);

  const todId = options.timeOfDay || "day";
  const todPreset = TIME_OF_DAY_PRESETS[todId];
  if (!todPreset) throw new RangeError(`Неизвестное время суток: ${todId}`);

  const moonPhase = clamp(
    Number.isFinite(options.moonPhase) ? options.moonPhase : r2(rng.fork("moon").next()),
    0,
    1
  );
  const windSpeedMs = Number.isFinite(options.windSpeedMs)
    ? Math.max(0, r1(options.windSpeedMs))
    : weatherPreset.defaultWindSpeedMs;
  const windDirDeg = Number.isFinite(options.windDirDeg)
    ? normBearing(options.windDirDeg)
    : rng.fork("wind").nextInt(0, 359);
  const temperatureC = Number.isFinite(options.temperatureC)
    ? r1(options.temperatureC)
    : weatherPreset.defaultTempC;
  const season = options.season || weatherPreset.seasonHint || "summer";

  const nightMoonBonus = todId === "night" ? moonPhase * 0.18 : 0;
  const effectiveLight = r2(clamp(todPreset.ambientLight + nightMoonBonus, 0.05, 1.0));

  const environment = {
    weatherId,
    weatherLabelRu: weatherPreset.labelRu,
    visibilityMult: weatherPreset.visibilityMult,
    opticsMult: weatherPreset.opticsMult,
    thermalMult: weatherPreset.thermalMult,
    groundWetness: weatherPreset.groundWetness,
    windSpeedMs,
    windDirDeg,
    temperatureC,
    season,
    timeOfDay: todId,
    timeOfDayLabelRu: todPreset.labelRu,
    startClock: todPreset.startClock,
    light: todPreset.light,
    moonPhase,
    ambientLight: effectiveLight,
    nvgRequired: todPreset.nvgRequired,
    soilType: sector.soilType,
    soilClassRu: sector.soilClassRu,
    terrainType: sector.terrainType,
  };

  // 4. Составы сторон: игрок + автоподбор (по умолчанию enemyAuto: true) либо ручной override
  const playerEchelon = options.playerEchelon
    || (playerSide === "zsu" ? options.zsuEchelon : options.rfEchelon)
    || "platoon";
  const playerReinforcements = normalizeReinforcements(
    options.playerReinforcements
      ?? (playerSide === "zsu" ? options.zsuReinforcements : options.rfReinforcements)
      ?? []
  );

  const explicitEnemyOverride = options.enemyOverride && typeof options.enemyOverride === "object"
    ? options.enemyOverride
    : null;
  const hasExplicitEnemySpec = Boolean(
    explicitEnemyOverride
      || (enemySide === "rf" && (options.rfEchelon !== undefined || options.rfReinforcements !== undefined))
      || (enemySide === "zsu" && (options.zsuEchelon !== undefined || options.zsuReinforcements !== undefined))
  );
  const enemyAuto = options.enemyAuto === false
    ? false
    : (options.enemyAuto === true ? true : !hasExplicitEnemySpec);

  let enemySelection;
  if (enemyAuto) {
    enemySelection = autoSelectEnemyForce(
      { side: playerSide, echelon: playerEchelon, reinforcements: playerReinforcements },
      sector,
      taskDef,
      seed
    );
  } else {
    const manualEchelon = explicitEnemyOverride?.echelon
      || (enemySide === "rf" ? options.rfEchelon : options.zsuEchelon)
      || playerEchelon;
    const manualReinf = normalizeReinforcements(
      explicitEnemyOverride?.reinforcements
        ?? (enemySide === "rf" ? options.rfReinforcements : options.zsuReinforcements)
        ?? []
    );
    if (!FORCE_ECHELONS[manualEchelon]) {
      throw new RangeError(`Неизвестный масштаб противника: ${manualEchelon}`);
    }
    enemySelection = {
      side: enemySide,
      sideLabelRu: sideRu(enemySide),
      echelon: manualEchelon,
      echelonLabelRu: FORCE_ECHELONS[manualEchelon].labelRu,
      reinforcements: manualReinf,
      ratioTarget: "manual",
      taskId: taskDef.id,
      terrainType: sector.terrainType,
      autoSelected: false,
      hiddenBonuses: false,
      rationaleRu: `Состав противника (${sideRu(enemySide)}) задан вручную.`,
    };
  }

  const sideSpecs = {
    [playerSide]: { echelon: playerEchelon, reinforcements: playerReinforcements },
    [enemySide]: { echelon: enemySelection.echelon, reinforcements: enemySelection.reinforcements },
  };

  // 5. Геометрия ЛБС и расстановка обеих сторон строго по разные стороны ЛБС
  const centerDesc = describePosition({ lat: sector.lat, lon: sector.lon });
  const flotBearingDeg = normBearing(sector.flotBearingDeg);
  const normalZsuDeg = normBearing(flotBearingDeg + 90);
  const normalRfDeg = normBearing(flotBearingDeg - 90);
  const halfLen = Math.round((sector.aoWidthM || 6000) / 2);
  const lineStart = describePosition(bearingOffsetMeters(centerDesc, normBearing(flotBearingDeg + 180), halfLen));
  const lineEnd = describePosition(bearingOffsetMeters(centerDesc, flotBearingDeg, halfLen));

  const flot = {
    center: { lat: r6(centerDesc.lat), lon: r6(centerDesc.lon), mgrs: centerDesc.mgrs, eastingM: r1(centerDesc.utm.eastingM), northingM: r1(centerDesc.utm.northingM) },
    bearingDeg: flotBearingDeg,
    normalZsuDeg,
    normalRfDeg,
    lineStart: { lat: r6(lineStart.lat), lon: r6(lineStart.lon), mgrs: lineStart.mgrs },
    lineEnd: { lat: r6(lineEnd.lat), lon: r6(lineEnd.lon), mgrs: lineEnd.mgrs },
    lengthM: halfLen * 2,
    source: sector.source,
  };

  // Смещение сторон от ЛБС по нормалям (+90° ЗСУ, -90° ВС РФ)
  const standoffZsu = taskDef.flotStandoffM.zsu;
  const standoffRf = taskDef.flotStandoffM.rf;
  const zsuAnchor = describePosition(bearingOffsetMeters(centerDesc, normalZsuDeg, standoffZsu));
  const rfAnchor = describePosition(bearingOffsetMeters(centerDesc, normalRfDeg, standoffRf));

  const zsuForce = buildQuickBattleForce({
    side: "zsu",
    echelon: sideSpecs.zsu.echelon,
    reinforcements: sideSpecs.zsu.reinforcements,
    anchor: zsuAnchor,
    flotBearingDeg,
    serviceType: options.zsuServiceType ?? options.serviceType,
    seed: hashSeed(`qb_zsu_${seed}`),
    rng: rng.fork("zsu_force"),
  });

  const rfForce = buildQuickBattleForce({
    side: "rf",
    echelon: sideSpecs.rf.echelon,
    reinforcements: sideSpecs.rf.reinforcements,
    anchor: rfAnchor,
    flotBearingDeg,
    serviceType: options.rfServiceType ?? options.serviceType,
    seed: hashSeed(`qb_rf_${seed}`),
    rng: rng.fork("rf_force"),
  });

  const units = [...zsuForce.units, ...rfForce.units];

  // 6. Равный доктринальный бюджет подготовки (0 скрытых бонусов) и MDMP-конфигурация
  const sharedPrepMin = Number.isFinite(options.prepBudgetMin)
    ? Math.max(0, Math.floor(options.prepBudgetMin))
    : taskDef.prepBudgetMin;
  const prepBudget = {
    sharedBudgetMin: sharedPrepMin,
    bySide: { zsu: sharedPrepMin, rf: sharedPrepMin },
    engineeringBudget: taskDef.engineeringBudget,
    equalRules: true,
    hiddenBonuses: false,
  };

  const attackerSide = taskDef.attackerRole === "player"
    ? playerSide
    : (taskDef.attackerRole === "enemy" ? enemySide : "rf");

  const ao = createAoCircle(centerDesc.mgrs, sector.aoRadiusM || 3000);
  const deploymentZones = {
    zsu: {
      id: "deploy_zsu",
      name: "Район развёртывания (ЗСУ)",
      shape: "circle",
      center: zsuAnchor.mgrs,
      radiusM: Math.max(600, Math.round(FORCE_ECHELONS[zsuForce.echelon].frontageM * 0.7)),
      side: "zsu",
    },
    rf: {
      id: "deploy_rf",
      name: "Район развёртывания (ВС РФ)",
      shape: "circle",
      center: rfAnchor.mgrs,
      radiusM: Math.max(600, Math.round(FORCE_ECHELONS[rfForce.echelon].frontageM * 0.7)),
      side: "rf",
    },
  };

  const doctrineConfig = buildDoctrineBattleConfig({
    combatType: taskDef.combatType,
    transitionMode: taskDef.transitionMode,
    attackerSide,
    playerSide,
    aoCenter: centerDesc.mgrs,
    aoRadiusM: ao.radiusM,
    maxTurns: taskDef.maxTurns,
    deploymentZones,
  });
  // Фиксируем равный бюджет подготовки по правилам быстрого боя (без скрытых бонусов)
  doctrineConfig.prepTimeBudgetMin = { zsu: sharedPrepMin, rf: sharedPrepMin };

  const postureBySide = {
    [playerSide]: MDMP_POSTURES[taskDef.playerPosture] ? taskDef.playerPosture : "defend",
    [enemySide]: MDMP_POSTURES[taskDef.enemyPosture] ? taskDef.enemyPosture : "defend",
  };

  const mdmpPlans = {
    zsu: createMdmpPlan({
      side: "zsu",
      posture: postureBySide.zsu,
      prepBudgetMin: sharedPrepMin,
      ao,
      deploymentZones,
      doctrineConfig,
    }),
    rf: createMdmpPlan({
      side: "rf",
      posture: postureBySide.rf,
      prepBudgetMin: sharedPrepMin,
      ao,
      deploymentZones,
      doctrineConfig,
    }),
  };

  const mdmpConfig = {
    mode: "doctrinal",
    taskId: taskDef.id,
    taskLabelRu: taskDef.labelRu,
    combatType: taskDef.combatType,
    transitionMode: taskDef.transitionMode,
    maxTurns: taskDef.maxTurns,
    prepBudget,
    ao,
    deploymentZones,
    plans: mdmpPlans,
    hiddenBonuses: false,
  };

  const objectives = clone(doctrineConfig.objectiveZones || []);

  const summaryRu = [
    `Быстрый бой (доктринальный режим MDMP): «${taskDef.labelRu}».`,
    `Участок ЛБС: ${sector.nameRu} (${sector.mgrs}), грунт — ${sector.soilClassRu}.`,
    `ЗСУ: ${zsuForce.echelonLabelRu} (${zsuForce.totalSoldiers} чел.${zsuForce.reinforcements.length ? ", усиления: " + zsuForce.reinforcements.map((r) => REINFORCEMENT_OPTIONS[r].shortRu).join(", ") : ""}).`,
    `ВС РФ: ${rfForce.echelonLabelRu} (${rfForce.totalSoldiers} чел.${rfForce.reinforcements.length ? ", усиления: " + rfForce.reinforcements.map((r) => REINFORCEMENT_OPTIONS[r].shortRu).join(", ") : ""})${enemyAuto ? " [автоподбор]" : " [вручную]"}.`,
    `Погода: ${environment.weatherLabelRu} (${environment.temperatureC}°C, ветер ${environment.windSpeedMs} м/с), время суток: ${environment.timeOfDayLabelRu} (${environment.startClock}).`,
    `Бюджет подготовки: ${sharedPrepMin} мин (равные правила, без скрытых бонусов).`,
  ].join(" ");

  return {
    schema: QUICK_BATTLE_SCHEMA,
    version: QUICK_BATTLE_VERSION,
    mode: "doctrinal",
    seed,
    playerSide,
    enemyAuto,
    enemySelection,
    sector,
    flot,
    task: clone(taskDef),
    environment,
    // Поля верхнего уровня для прямой передачи в createGameState(scenario)
    season,
    weather: weatherId,
    light: todPreset.light,
    clock: todPreset.startClock,
    doctrineConfig,
    mdmpConfig,
    prepBudget,
    forces: {
      zsu: zsuForce,
      rf: rfForce,
    },
    units,
    objectives,
    hiddenBonuses: false,
    summaryRu,
  };
}

// ---------------------------------------------------------------------------
// 6. Сериализация и десериализация JSON
// ---------------------------------------------------------------------------

export function serializeQuickBattle(scenario) {
  if (!scenario || typeof scenario !== "object") {
    throw new TypeError("serializeQuickBattle: ожидается объект сценария");
  }
  return JSON.stringify(scenario);
}

export function deserializeQuickBattle(json) {
  const parsed = typeof json === "string" ? JSON.parse(json) : clone(json);
  if (!parsed || typeof parsed !== "object" || parsed.schema !== QUICK_BATTLE_SCHEMA) {
    throw new TypeError(`deserializeQuickBattle: неверная схема (ожидалась ${QUICK_BATTLE_SCHEMA})`);
  }
  if (parsed.mode !== "doctrinal") {
    throw new TypeError("deserializeQuickBattle: поддерживается только режим doctrinal");
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// 7. Полигон (этап 1 песочницы): батальон на батальон, обе стороны ЗСУ
// ---------------------------------------------------------------------------
// Настройка хранится в JSON (frago-sandbox-setup-v1) и содержит только seed, без списка бойцов.
// Личный состав создаёт генератор PERSONNEL, переданный как personnelFactory
// (контракт: createPersonnelGenerator({ seed, side, faction: "zsu", serviceType })).


export const SANDBOX_SETUP_SCHEMA = "frago-sandbox-setup-v1";
export const SANDBOX_SCENARIO_SCHEMA = "frago-sandbox-scenario-v1";
export const SANDBOX_MODE = "poligon";
export const SANDBOX_SIDE_IDS = Object.freeze(["zsu", "rf"]);
export const SANDBOX_STRUCTURES = Object.freeze(STRUCTURES_DATA.structures);
export const SANDBOX_LAYOUTS = Object.freeze(LAYOUTS_DATA.layouts);
export const SANDBOX_TASKS = Object.freeze(TASKS_DATA.tasks);
export const SANDBOX_START_DISTANCES = Object.freeze(TASKS_DATA.startDistances);
export const SANDBOX_SIDE_PROFILES = Object.freeze(clone(STRUCTURES_DATA.sideProfiles));

const SANDBOX_FORBIDDEN_KEYS = new Set([
  "events", "scriptedEvents", "scripted_events", "scenarioEvents", "timeline", "soldiers", "personnelList",
]);

const ROLE_TO_ENGINE = Object.freeze({
  hq: "hq", staff: "hq", mechanized: "infantry", assault: "infantry", ad_hoc_assault: "infantry",
  armor: "armor", mortar: "artillery", fire_support: "infantry", antitank: "infantry",
  air_defense: "infantry", recon: "recon", engineer: "engineering", signal: "hq",
  logistics: "infantry", maintenance: "infantry", medical: "infantry",
  uav: "uav", uav_strike: "uav", uav_recon: "uav", ugv: "infantry",
});

const VEHICLE_CATEGORIES = new Set(["ifv", "apc", "tank"]);

// Пользовательские штаты («Редактор ОШС»). Поставщик задаётся снаружи; по умолчанию их нет.
let customStructureProvider = null;

/** fn() возвращает массив пользовательских штатов (формат элемента structures[]). null — сброс. */
export function setCustomStructureProvider(fn) {
  if (fn !== null && fn !== undefined && typeof fn !== "function") throw new TypeError("setCustomStructureProvider: ожидается функция или null.");
  customStructureProvider = fn || null;
}

function providerStructures() {
  if (!customStructureProvider) return [];
  let list;
  try { list = customStructureProvider(); } catch { return []; }
  if (!Array.isArray(list)) return [];
  const builtin = new Set(SANDBOX_STRUCTURES.map((s) => s.id));
  return list.filter((s) => s && typeof s === "object" && typeof s.id === "string" && s.root && typeof s.root === "object" && !builtin.has(s.id));
}

function savedCustomStructures(setup) {
  const raw = setup && typeof setup === "object" ? setup.customStructures : null;
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : (typeof raw === "object" ? Object.values(raw) : []);
  const builtin = new Set(SANDBOX_STRUCTURES.map((s) => s.id));
  return list.filter((s) => s && typeof s === "object" && typeof s.id === "string" && s.root && typeof s.root === "object" && !builtin.has(s.id));
}

/**
 * Штат по id: встроенный, затем копия из setup.customStructures (если передана настройка),
 * затем пользовательский штат поставщика.
 */
function resolveStructure(id, setup = null) {
  const b = SANDBOX_STRUCTURES.find((s) => s.id === id);
  if (b) return b;
  const saved = savedCustomStructures(setup).find((s) => s.id === id);
  if (saved) return saved;
  return providerStructures().find((s) => s.id === id) || null;
}

function structureListItem(s, custom) {
  const sum = summarizeStructure(s);
  return { id: s.id, name: s.name, variantLabel: s.variantLabel, personnel: sum.personnel, units: sum.units, custom };
}

/**
 * Список штатов для выбора: встроенные и пользовательские (custom: true).
 * setup — если передан, добавляются копии пользовательских штатов из setup.customStructures,
 * которых нет ни среди встроенных, ни у поставщика.
 */
export function listSandboxStructures(setup = null) {
  const out = SANDBOX_STRUCTURES.map((s) => structureListItem(s, false));
  const seen = new Set(out.map((s) => s.id));
  for (const s of [...providerStructures(), ...savedCustomStructures(setup)]) {
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    out.push(structureListItem(s, true));
  }
  return out;
}

export function getSandboxStructure(id, setup = null) {
  return resolveStructure(id, setup);
}

function walkStructure(node, fn, parent = null, depth = 0) {
  fn(node, parent, depth);
  for (const c of node.children || []) walkStructure(c, fn, node, depth + 1);
}

/** Сводка структуры: численность, число будущих отрядов (узлы с личным составом), техника и вооружение. */
export function summarizeStructure(structure, setup = null) {
  const st = typeof structure === "string" ? getSandboxStructure(structure, setup) : structure;
  if (!st) throw new RangeError("Неизвестная структура: " + structure);
  let personnel = 0;
  let authorized = 0;
  let units = 0;
  const equipment = {};
  const weapons = {};
  walkStructure(st.root, (n) => {
    const cur = Number(n.personnel?.current) || 0;
    personnel += cur;
    authorized += Number(n.personnel?.authorized) || 0;
    if (cur > 0) units += 1;
    for (const e of n.equipment || []) equipment[e.id] = (equipment[e.id] || 0) + (Number(e.current) || 0);
    for (const w of n.weapons || []) weapons[w.id] = (weapons[w.id] || 0) + (Number(w.count) || 0);
  });
  return { id: st.id, personnel, authorized, units, equipment, weapons };
}

function defaultSideSetup(side) {
  const ids = SANDBOX_STRUCTURES.map((s) => s.id);
  return {
    control: side === "zsu" ? "human" : "ai",
    deploySide: side === "zsu" ? "left" : "right",
    structureId: ids[0],
    distanceFromContactAxisM: defaultDistanceFromContactAxisM(),
    serviceType: null,
    task: { type: side === "zsu" ? "defense" : "attack" },
  };
}

const BATTLE_DATE = TASKS_DATA.battleDate;

function clockMs(opts = {}) {
  let now = opts?.now;
  if (typeof now === "function") now = now();
  if (now === undefined) return Date.now();
  const ms = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (!Number.isFinite(ms)) throw new RangeError("Некорректное значение часов для даты боя.");
  return ms;
}

let battleTimeFormatter = null;
function theaterParts(ms) {
  if (!battleTimeFormatter) {
    const options = { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" };
    try {
      battleTimeFormatter = new Intl.DateTimeFormat("en-GB", { ...options, timeZone: BATTLE_DATE.timeZone });
    } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      // Старые версии iOS знают этот же часовой пояс только под прежним именем.
      battleTimeFormatter = new Intl.DateTimeFormat("en-GB", { ...options, timeZone: BATTLE_DATE.legacyTimeZone });
    }
  }
  const out = {};
  for (const p of battleTimeFormatter.formatToParts(new Date(ms))) if (p.type !== "literal") out[p.type] = p.value;
  return out;
}

function utcMs(year, month, day, hour = 0, minute = 0, second = 0) {
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  d.setUTCHours(hour, minute, second, 0);
  return d.getTime();
}

function dateString(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function parseBattleDate(value) {
  if (typeof value !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (y < 1 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const ms = utcMs(y, mo, d);
  return dateString(ms) === value ? ms : null;
}

function theaterToday(opts = {}) {
  const p = theaterParts(clockMs(opts));
  return p.year.padStart(4, "0") + "-" + p.month + "-" + p.day;
}

const missingBattleDate = (v) => v === undefined || v === null;

/** Допустимые даты: от начала календарного диапазона до сегодня + 7 дней включительно, по Киеву. */
export function battleDateRange(opts = {}) {
  const today = theaterToday(opts);
  return {
    today,
    min: BATTLE_DATE.minDate,
    max: dateString(parseBattleDate(today) + BATTLE_DATE.forecastDays * 86400000),
  };
}

/** Даты позже разрешённого предела отклоняются без автоматического изменения ввода. */
function battleDateError(value, opts = {}) {
  if (parseBattleDate(value) === null || value < BATTLE_DATE.minDate) {
    return "Дата боя: укажите существующую дату в формате ГГГГ-ММ-ДД.";
  }
  const range = battleDateRange(opts);
  if (value > range.max) {
    return "Дата боя не может быть позже " + range.max + ": прогноз погоды доступен не более чем на " + BATTLE_DATE.forecastDays + " дней вперёд.";
  }
  return null;
}

function setupForBattleDate(value) {
  if (value?.sandboxSetup && typeof value.sandboxSetup === "object") return value.sandboxSetup;
  if (value?.setup && typeof value.setup === "object" && value.startDate === undefined) return value.setup;
  return value || {};
}

/**
 * Начало боя в UTC. Время начала — местное время театра Europe/Kyiv, включая летнее время.
 * Если время не задано, берётся время суток из пресета. opts.now — функция или фиксированный момент.
 * Весной несуществующее время переносится вперёд на величину перехода; осенью при повторе берётся первое.
 * Преобразование сохранённой даты не зависит от текущей даты.
 */
export function battleStartIso(setup = {}, opts = {}) {
  const s = setupForBattleDate(setup);
  const date = missingBattleDate(s.startDate) ? theaterToday(opts) : s.startDate;
  const day = parseBattleDate(date);
  if (day === null) throw new RangeError("Дата боя: укажите существующую дату в формате ГГГГ-ММ-ДД.");
  const tod = TIME_OF_DAY_PRESETS[s.time?.timeOfDay] || TIME_OF_DAY_PRESETS.day;
  const clock = String(s.time?.startClock || tod?.startClock || BATTLE_DATE.defaultClock);
  const m = /^(\d{1,2}):(\d{2})$/.exec(clock);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new RangeError("Время начала боя: укажите время от 00:00 до 23:59 в формате ЧЧ:ММ.");
  const wall = day + (Number(m[1]) * 60 + Number(m[2])) * 60000;
  const offsetAt = (ms) => {
    const p = theaterParts(ms);
    const local = utcMs(Number(p.year), Number(p.month), Number(p.day), Number(p.hour) % 24, Number(p.minute), Number(p.second));
    return local - Math.floor(ms / 1000) * 1000;
  };
  const before = offsetAt(wall - 86400000);
  const offsets = new Set([before, offsetAt(wall), offsetAt(wall + 86400000)]);
  const matches = [...offsets].map((off) => wall - off).filter((ms) => ms + offsetAt(ms) === wall).sort((a, b) => a - b);
  const result = matches.length ? matches[0] : wall - before;
  return new Date(result).toISOString().replace(".000Z", "Z");
}

/** Источник погоды для даты боя: прошедшие дни — архив, сегодня и до +7 дней — прогноз. */
export function battleWeatherSourceForSetup(setup = {}, opts = {}) {
  const s = setupForBattleDate(setup);
  const range = battleDateRange(opts);
  const date = missingBattleDate(s.startDate) ? range.today : s.startDate;
  const error = battleDateError(date, opts);
  if (error) throw new RangeError(error);
  return date < range.today ? "archive" : "forecast";
}

/** Дополнить старое сохранённое состояние боя текущей датой; сохранённую дату не менять. */
export function restoreSandboxBattleDate(state, opts = {}) {
  const s = state?.sandboxSetup;
  if (s && typeof s === "object" && missingBattleDate(s.startDate)) {
    state.sandboxSetup = { ...s, startDate: theaterToday(opts) };
  }
  return state;
}

export function createDefaultSandboxSetup(overrides = {}, opts = {}) {
  const layout = SANDBOX_LAYOUTS.find((l) => l.id === "gostomel");
  const base = {
    schema: SANDBOX_SETUP_SCHEMA,
    mode: SANDBOX_MODE,
    name: "Полигон",
    seed: layout?.defaults?.seed ?? 20260101,
    location: {
      mode: "layout",
      layoutId: "gostomel",
      point: null,
      sectorId: null,
      axisBearingDeg: null,
      aoRadiusM: null,
    },
    time: { timeOfDay: "day", startClock: null },
    weather: { preset: "clear" },
    budget: { mode: "equal", equalPoints: TASKS_DATA.budget.defaultEqualPoints, points: { zsu: TASKS_DATA.budget.defaultEqualPoints, rf: TASKS_DATA.budget.defaultEqualPoints } },
    sides: { zsu: defaultSideSetup("zsu"), rf: defaultSideSetup("rf") },
    startDistance: "out_of_contact",
    victory: {
      maxTurns: TASKS_DATA.victoryDefaults.maxTurns,
      combine: "any",
      conditions: [
        { id: "v_def_hold", side: "zsu", type: "hold_area", areaId: "obj_main", untilEnd: true },
        { id: "v_atk_hold", side: "rf", type: "hold_area", areaId: "obj_main", holdTurns: TASKS_DATA.victoryDefaults.holdTurns },
      ],
    },
    areas: [{ id: "obj_main", nameRu: "Район задачи", shape: "circle", centerOffsetM: { east: 0, north: 0 }, radiusM: TASKS_DATA.victoryDefaults.areaRadiusM }],
    lines: [],
  };
  const merged = deepMerge(base, overrides || {});
  // Новая настройка всегда начинается с допустимой даты.
  const normalized = normalizeSandboxSetup(merged, opts);
  return normalized;
}

function deepMerge(base, patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return clone(patch === undefined ? base : patch);
  const out = clone(base) || {};
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object" && !Array.isArray(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = clone(v);
    }
  }
  return out;
}

function findForbiddenKey(obj, path = "") {
  if (!obj || typeof obj !== "object") return null;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      const r = findForbiddenKey(obj[i], path + "[" + i + "]");
      if (r) return r;
    }
    return null;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (SANDBOX_FORBIDDEN_KEYS.has(k)) return path ? path + "." + k : k;
    const r = findForbiddenKey(v, path ? path + "." + k : k);
    if (r) return r;
  }
  return null;
}

function isLatLon(p) {
  return p && typeof p === "object" && Number.isFinite(p.lat) && Number.isFinite(p.lon);
}

/** Проверка настройки. Возвращает { ok, errors: [строки] }. */
export function validateSandboxSetup(setup, opts = {}) {
  const errors = [];
  if (!setup || typeof setup !== "object") return { ok: false, errors: ["Настройка должна быть объектом."] };
  if (setup.schema !== SANDBOX_SETUP_SCHEMA) errors.push("Неверная схема настройки (ожидалась " + SANDBOX_SETUP_SCHEMA + ").");
  const forbidden = findForbiddenKey(setup);
  if (forbidden) errors.push("Недопустимое поле «" + forbidden + "»: скриптовые события и списки бойцов в настройке запрещены.");
  if (!Number.isFinite(setup.seed)) errors.push("seed должен быть числом.");

  const loc = setup.location || {};
  if (!["layout", "point", "sector"].includes(loc.mode)) errors.push("location.mode: layout | point | sector.");
  if (loc.mode === "layout" && !SANDBOX_LAYOUTS.some((l) => l.id === loc.layoutId)) errors.push("Неизвестная стартовая расстановка: " + loc.layoutId);
  if (loc.mode === "point" && !isLatLon(loc.point) && !(loc.point && typeof loc.point.mgrs === "string")) errors.push("location.point: нужны { lat, lon } или { mgrs }.");
  if (loc.mode === "sector" && !FLOT_SECTORS.some((s) => s.id === loc.sectorId)) errors.push("Неизвестный участок ЛБС: " + loc.sectorId);
  if (loc.axisBearingDeg !== null && loc.axisBearingDeg !== undefined && !Number.isFinite(loc.axisBearingDeg)) errors.push("axisBearingDeg должен быть числом.");

  if (!TIME_OF_DAY_PRESETS[setup.time?.timeOfDay]) errors.push("Неизвестное время суток: " + setup.time?.timeOfDay);
  if (setup.time?.startClock !== null && setup.time?.startClock !== undefined && !/^\d{1,2}:\d{2}$/.test(String(setup.time.startClock))) errors.push("startClock: формат ЧЧ:ММ.");
  if (!missingBattleDate(setup.startDate)) {
    const dateError = battleDateError(setup.startDate, opts);
    if (dateError) errors.push(dateError);
  }
  if (!WEATHER_PRESETS[setup.weather?.preset]) errors.push("Неизвестная погода: " + setup.weather?.preset);
  if (!SANDBOX_START_DISTANCES[setup.startDistance]) errors.push("Неизвестная дистанция начала: " + setup.startDistance);

  if (setup.customStructures !== undefined && setup.customStructures !== null) {
    const cs = setup.customStructures;
    const list = Array.isArray(cs) ? cs : (typeof cs === "object" ? Object.values(cs) : null);
    if (!list) errors.push("customStructures: ожидается массив копий пользовательских штатов.");
    else for (const c of list) {
      if (!c || typeof c !== "object" || typeof c.id !== "string" || !c.root || typeof c.root !== "object") errors.push("customStructures: у копии штата нужны id и root.");
    }
  }

  const budget = setup.budget || {};
  if (!["equal", "arbitrary"].includes(budget.mode)) errors.push("budget.mode: equal | arbitrary.");

  const areaIds = new Set((setup.areas || []).map((a) => a && a.id));
  const lineIds = new Set((setup.lines || []).map((l) => l && l.id));
  for (const side of SANDBOX_SIDE_IDS) {
    const s = setup.sides?.[side];
    if (!s) { errors.push("Нет стороны " + side + "."); continue; }
    if (!["human", "ai"].includes(s.control)) errors.push(side + ".control: human | ai.");
    if (!["left", "right"].includes(s.deploySide)) errors.push(side + ".deploySide: left | right.");
    if (s.distanceFromContactAxisM !== undefined && s.distanceFromContactAxisM !== null) {
      const d = s.distanceFromContactAxisM;
      const lim = SANDBOX_DEPLOYMENT_DATA.start;
      if (!Number.isFinite(d) || d < lim.minDistanceFromContactAxisM || d > lim.maxDistanceFromContactAxisM) {
        errors.push(side + ".distanceFromContactAxisM: число от " + lim.minDistanceFromContactAxisM + " до " + lim.maxDistanceFromContactAxisM + " м.");
      }
    }
    if (!resolveStructure(s.structureId, setup)) errors.push(side + ": неизвестная структура " + s.structureId);
    if (!SANDBOX_TASKS[s.task?.type]) errors.push(side + ": на этапе 1 задача attack | defense, получено " + s.task?.type);
    if (s.serviceType !== null && s.serviceType !== undefined) {
      try { normalizeServiceType(s.serviceType); } catch (e) { errors.push(side + ": " + e.message); }
    }
  }
  if (setup.sides?.zsu && setup.sides?.rf) {
    if (setup.sides.zsu.deploySide === setup.sides.rf.deploySide) errors.push("Стороны должны стоять по разные стороны оси расстановки.");
    if (setup.sides.zsu.control === "human" && setup.sides.rf.control === "human") errors.push("Человек против человека пока недоступен.");
  }

  const v = setup.victory || {};
  if (!Number.isInteger(v.maxTurns) || v.maxTurns < 1) errors.push("victory.maxTurns должен быть целым числом ≥ 1.");
  if (v.combine !== undefined && !["any", "all"].includes(v.combine)) errors.push("victory.combine: any | all.");
  if (!Array.isArray(v.conditions) || !v.conditions.length) errors.push("Нужно хотя бы одно условие победы.");
  for (const c of v.conditions || []) {
    if (!c || !SANDBOX_SIDE_IDS.includes(c.side)) { errors.push("Условие победы: сторона zsu | rf."); continue; }
    if (c.type === "hold_area") {
      if (!areaIds.has(c.areaId)) errors.push("Условие " + c.id + ": неизвестный район " + c.areaId);
    } else if (c.type === "losses") {
      if (!(Number.isFinite(c.maxLossFraction) && c.maxLossFraction > 0 && c.maxLossFraction <= 1)) errors.push("Условие " + c.id + ": maxLossFraction в (0, 1].");
    } else if (c.type === "reach_line") {
      if (!lineIds.has(c.lineId)) errors.push("Условие " + c.id + ": неизвестный рубеж " + c.lineId);
    } else {
      errors.push("Условие " + c.id + ": тип hold_area | losses | reach_line.");
    }
  }
  for (const a of setup.areas || []) {
    if (!a || typeof a.id !== "string") errors.push("Район без id.");
    else if (!(Number.isFinite(a.radiusM) && a.radiusM > 0)) errors.push("Район " + a.id + ": radiusM > 0.");
  }
  for (const l of setup.lines || []) {
    if (!l || typeof l.id !== "string" || !Array.isArray(l.points) || l.points.length < 2) errors.push("Рубеж: нужны id и не менее двух точек.");
  }
  if (setup.axisSides !== undefined && setup.axisSides !== null) {
    if (!normalizeAxisSides(setup.axisSides)) errors.push("axisSides: ожидаются противоположные left/right для zsu и rf.");
  }
  if (setup.contactAxis !== undefined && setup.contactAxis !== null) {
    const axisCheck = validateContactAxis(setup.contactAxis, { axisSides: setup.axisSides });
    if (!axisCheck.ok) {
      for (const e of axisCheck.errors) errors.push(e.reasonRu);
    }
  }
  return { ok: errors.length === 0, errors };
}

/** Отсутствующая дата старых сохранений заменяется сегодняшней датой театра. */
export function normalizeSandboxSetup(setup, opts = {}) {
  const s = clone(setup);
  if (missingBattleDate(s.startDate)) s.startDate = theaterToday(opts);
  s.schema = SANDBOX_SETUP_SCHEMA;
  s.mode = SANDBOX_MODE;
  if (Number.isFinite(s.seed)) s.seed = Math.floor(s.seed);
  if (s.axisSides !== undefined && s.axisSides !== null) {
    const mapped = normalizeAxisSides(s.axisSides);
    if (mapped) {
      s.axisSides = mapped;
      if (s.sides?.[mapped.left]) s.sides[mapped.left].deploySide = "left";
      if (s.sides?.[mapped.right]) s.sides[mapped.right].deploySide = "right";
    }
  }
  for (const side of SANDBOX_SIDE_IDS) {
    if (s.sides?.[side] && !Number.isFinite(s.sides[side].distanceFromContactAxisM)) {
      s.sides[side].distanceFromContactAxisM = defaultDistanceFromContactAxisM();
    }
  }
  return s;
}

/** Копии пользовательских штатов, выбранных сторонами: из прежней копии настройки, иначе от поставщика. */
function withCustomStructureCopies(s) {
  const copies = [];
  for (const side of SANDBOX_SIDE_IDS) {
    const id = s.sides?.[side]?.structureId;
    if (!id || SANDBOX_STRUCTURES.some((b) => b.id === id) || copies.some((c) => c.id === id)) continue;
    const st = resolveStructure(id, s);
    if (!st) continue;
    const copy = clone(st);
    copy.custom = true;
    copies.push(copy);
  }
  if (copies.length) s.customStructures = copies;
  else delete s.customStructures;
  return s;
}

export function serializeSandboxSetup(setup, opts = {}) {
  const check = validateSandboxSetup(setup, opts);
  if (!check.ok) throw new TypeError("serializeSandboxSetup: " + check.errors.join(" "));
  return JSON.stringify(withCustomStructureCopies(normalizeSandboxSetup(setup, opts)), null, 2);
}

export function deserializeSandboxSetup(json, opts = {}) {
  const parsed = typeof json === "string" ? JSON.parse(json) : clone(json);
  const check = validateSandboxSetup(parsed, opts);
  if (!check.ok) throw new TypeError("deserializeSandboxSetup: " + check.errors.join(" "));
  return normalizeSandboxSetup(parsed, opts);
}

function resolveSandboxLocation(loc, contactAxis = null) {
  let center;
  let axis;
  let layout = null;
  let nameRu;
  let aoRadiusM;
  let aoProfile = null;
  if (loc.mode === "layout") {
    layout = SANDBOX_LAYOUTS.find((l) => l.id === loc.layoutId);
    center = describePosition(layout.center);
    axis = layout.axisBearingDeg;
    nameRu = layout.nameRu;
    aoRadiusM = layout.aoRadiusM;
    aoProfile = layout.aoProfile ?? null;
  } else if (loc.mode === "sector") {
    const sec = pickFlotSector({ sectorId: loc.sectorId });
    center = describePosition({ lat: sec.lat, lon: sec.lon });
    axis = sec.flotBearingDeg;
    nameRu = sec.nameRu;
    aoRadiusM = sec.aoRadiusM;
  } else {
    const p = loc.point.mgrs ? mgrsToLatLon(loc.point.mgrs) : loc.point;
    const sec = pickFlotSector({ customCenter: { lat: p.lat, lon: p.lon } });
    center = describePosition({ lat: p.lat, lon: p.lon });
    axis = sec.flotBearingDeg;
    nameRu = sec.nameRu;
    aoRadiusM = sec.aoRadiusM;
  }
  let resolvedAxisPoints = null;
  let resolvedAxisLengthM = null;
  if (Array.isArray(contactAxis) && contactAxis.length >= 2) {
    const ac = validateContactAxis(contactAxis);
    if (ac.ok && ac.midpoint) {
      center = describePosition({ lat: ac.midpoint.lat, lon: ac.midpoint.lon });
      axis = ac.midpoint.axisBearingDeg;
      resolvedAxisPoints = ac.points;
      resolvedAxisLengthM = ac.lengthM;
      aoRadiusM = Math.max(aoRadiusM, Math.round(ac.lengthM / 2 + 3000));
    }
  }
  if (Number.isFinite(loc.axisBearingDeg)) axis = loc.axisBearingDeg;
  if (Number.isFinite(loc.aoRadiusM)) aoRadiusM = loc.aoRadiusM;
  return {
    center,
    axisBearingDeg: normBearing(axis),
    layout,
    nameRu,
    aoRadiusM,
    aoProfile,
    mode: loc.mode,
    contactAxis: resolvedAxisPoints,
    contactAxisLengthM: resolvedAxisLengthM,
  };
}

function offsetByBearing(anchor, bearingDeg, distM) {
  return bearingOffsetMeters(anchor, bearingDeg, distM);
}

function billetsOf(node) {
  const roles = node.personnel?.roles;
  if (!Array.isArray(roles) || !roles.length) return undefined;
  return roles.map((r) => ({ title: r.title, count: r.count, weaponId: r.weaponId ?? null }));
}

function mainVehicleOf(node) {
  const list = (node.equipment || []).filter((e) => (Number(e.current) || 0) > 0);
  return list.find((e) => VEHICLE_CATEGORIES.has(e.category)) || list[0] || null;
}

function resolvePersonnelFactory(personnelFactory) {
  if (personnelFactory === undefined || personnelFactory === null) return null;
  if (typeof personnelFactory === "function") return personnelFactory;
  if (typeof personnelFactory.createPersonnelGenerator === "function") return (o) => personnelFactory.createPersonnelGenerator(o);
  throw new TypeError("personnelFactory: ожидается функция createPersonnelGenerator({ seed, side, faction, serviceType }).");
}

function buildSideUnits({ side, sideSetup, anchor, facingDeg, axisDeg, factory, seed, setup = null }) {
  const structure = resolveStructure(sideSetup.structureId, setup);
  const profile = STRUCTURES_DATA.sideProfiles[side];
  const radios = STRUCTURES_DATA.radioBySide[side];
  const dep = TASKS_DATA.deployment;
  const rearDeg = normBearing(facingDeg + 180);
  const generator = factory
    ? factory({
        seed: hashSeed("poligon_personnel_" + side + "_" + seed),
        side,
        faction: "zsu",
        ...(sideSetup.serviceType ? { serviceType: sideSetup.serviceType } : {}),
      })
    : null;
  if (generator && typeof generator.generateUnitPersonnel !== "function") {
    throw new TypeError("personnelFactory должна возвращать генератор с generateUnitPersonnel().");
  }

  // Узлы с личным составом становятся отрядами; порядок — обход дерева структуры.
  const nodes = [];
  walkStructure(structure.root, (n, parent) => {
    if ((Number(n.personnel?.current) || 0) > 0) nodes.push({ node: n, parent });
  });

  // Глубина: по роли, внутри одной глубины — ряды вдоль оси.
  const byDepth = new Map();
  for (const item of nodes) {
    const d = dep.depthByRole[item.node.role] ?? dep.defaultDepthIndex;
    if (!byDepth.has(d)) byDepth.set(d, []);
    byDepth.get(d).push(item);
  }

  const units = [];
  const ids = new Set();
  for (const d of [...byDepth.keys()].sort((a, b) => a - b)) {
    const row = byDepth.get(d);
    const perRow = Math.max(1, Math.floor(dep.maxLateralM / dep.lateralStepM) + 1);
    row.forEach((item, i) => {
      const n = item.node;
      const rowIdx = Math.floor(i / perRow);
      const inRow = row.slice(rowIdx * perRow, rowIdx * perRow + perRow);
      const j = i - rowIdx * perRow;
      const lateral = (j - (inRow.length - 1) / 2) * dep.lateralStepM;
      const depth = (d + rowIdx * 0.5) * dep.depthStepM;
      const pos = offsetByBearing(offsetByBearing(anchor, rearDeg, depth), axisDeg, lateral);
      const desc = describePosition(pos);
      let unitId = side + "_" + n.id;
      let k = 2;
      while (ids.has(unitId)) unitId = side + "_" + n.id + "_" + k++;
      ids.add(unitId);
      const count = Number(n.personnel.current) || 0;
      const engineRole = ROLE_TO_ENGINE[n.role] || "infantry";
      const isHq = engineRole === "hq";
      const veh = mainVehicleOf(n);
      const position = { lat: r6(desc.lat), lon: r6(desc.lon) };

      let soldiers = [];
      if (generator) {
        const billets = billetsOf(n);
        const res = generator.generateUnitPersonnel({
          unitId,
          role: n.role,
          echelon: n.echelon,
          parentEchelon: item.parent?.echelon ?? null,
          count,
          ...(billets ? { billets } : {}),
          weapons: clone(n.weapons || []),
          position,
        });
        if (!Array.isArray(res)) throw new TypeError("generateUnitPersonnel должна вернуть массив бойцов (" + unitId + ").");
        if (res.length !== count) {
          throw new RangeError("Генератор личного состава вернул " + res.length + " бойцов для " + unitId + ", по структуре " + count + ".");
        }
        soldiers = res.map((s, si) => {
          const c = clone(s);
          if (typeof c.id !== "string" || !c.id.startsWith(unitId)) c.id = unitId + "_p" + (si + 1);
          c.side = side;
          c.faction = "zsu";
          return c;
        });
      }

      const unit = {
        id: unitId,
        name: n.name + " (" + profile.labelRu + ")",
        shortName: n.shortName || n.name,
        side,
        faction: "zsu",
        symbolTone: profile.symbolTone,
        role: engineRole,
        structureRole: n.role,
        echelon: n.echelon,
        structureNodeId: n.id,
        parentNodeId: item.parent ? item.parent.id : null,
        position,
        mgrs: desc.mgrs,
        eastingM: r1(desc.utm.eastingM),
        northingM: r1(desc.utm.northingM),
        soldiers,
        personnelCount: count,
        personnelAuthorized: Number(n.personnel.authorized) || count,
        personnelPending: !generator,
        equipment: clone(n.equipment || []),
        weapons: clone(n.weapons || []),
        radioId: isHq ? radios.hq : radios.line,
        morale: 100,
        suppression: 0,
        maneuverMode: "contact",
        sectorBearingDeg: r1(normBearing(facingDeg)),
        hiddenBonuses: false,
      };
      if (veh) {
        unit.vehicleProfileId = veh.combatProfileId;
        unit.vehicle = {
          type: veh.id,
          labelRu: veh.name,
          profileId: veh.combatProfileId,
          count: Number(veh.current) || 0,
          category: veh.category,
        };
        unit.moverClass = n.mobility === "tracked" ? "tracked" : "wheeled";
      }
      if (isHq) unit.isHq = true;
      if (n.engineerType !== undefined) unit.engineerType = clone(n.engineerType);
      units.push(unit);
    });
  }
  return { units, structure };
}

function buildSideBatteries(side, units, anchor) {
  const out = [];
  const profile = STRUCTURES_DATA.sideProfiles[side];
  let idx = 0;
  for (const u of units) {
    for (const w of u.weapons || []) {
      const asset = w.id === "mortar120" ? "mortar_120" : (w.id === "mortar82" || w.id === "mortar60") ? "mortar_82" : null;
      if (!asset) continue;
      idx += 1;
      out.push({
        id: side + "_bty_" + idx,
        side,
        faction: "zsu",
        asset,
        nameRu: (asset === "mortar_120" ? "Миномёты 120 мм" : "Миномёты") + " · " + u.shortName + " (" + profile.labelRu + ")",
        position: clone(u.position),
        tubes: Number(w.count) || 0,
        sourceUnitId: u.id,
        sourceWeaponId: w.id,
        ammo: asset === "mortar_120" ? { he: 24, smoke: 8, illum: 4 } : { he: 30, smoke: 6, illum: 4 },
      });
    }
  }
  void anchor;
  return out;
}

function isDefaultVictoryConditions(conds) {
  if (!Array.isArray(conds) || conds.length !== 2) return false;
  const def = conds.find((c) => c && c.id === "v_def_hold");
  const atk = conds.find((c) => c && c.id === "v_atk_hold");
  if (!def || !atk) return false;
  const sides = new Set([def.side, atk.side]);
  return sides.size === 2 && sides.has("zsu") && sides.has("rf")
    && def.type === "hold_area" && def.untilEnd === true
    && atk.type === "hold_area" && !atk.untilEnd;
}

/** Условия по умолчанию следуют задачам сторон: наступающая удерживает район, обороняющаяся не отдаёт его к сроку. */
function postureVictoryConditions(cfg) {
  const conds = clone(cfg.victory.conditions);
  if (!isDefaultVictoryConditions(conds)) return conds;
  const attackers = SANDBOX_SIDE_IDS.filter((s) => cfg.sides[s].task.type === "attack");
  if (attackers.length === 1) {
    const a = attackers[0];
    const d = SANDBOX_SIDE_IDS.find((s) => s !== a);
    for (const c of conds) c.side = c.id === "v_atk_hold" ? a : d;
  } else {
    // Обе наступают или обе обороняются: условие удержания района на holdTurns у каждой стороны.
    for (const c of conds) {
      delete c.untilEnd;
      c.holdTurns = TASKS_DATA.victoryDefaults.doctrinal.holdTurns;
    }
  }
  return conds;
}

function areaGeometry(area, center) {
  const off = area.centerOffsetM || { east: 0, north: 0 };
  const c = describePosition(offsetMeters(center, Number(off.east) || 0, Number(off.north) || 0));
  return {
    id: area.id,
    name: area.nameRu || area.id,
    shape: "circle",
    center: c.mgrs,
    radiusM: area.radiusM,
  };
}

function lineGeometry(line, center, axisDeg) {
  // Точки рубежа задаются смещением от центра AO: along — вдоль оси, across — поперёк (к стороне right).
  const pts = line.points.map((p) => {
    if (isLatLon(p) || (p && typeof p.mgrs === "string")) return p;
    const along = Number(p.alongM) || 0;
    const across = Number(p.acrossM) || 0;
    const a = offsetByBearing(center, axisDeg, along);
    const b = offsetByBearing(a, normBearing(axisDeg + 90), across);
    const d = describePosition(b);
    return { lat: r6(d.lat), lon: r6(d.lon) };
  });
  return { id: line.id, nameRu: line.nameRu || line.id, points: pts, towardSide: line.towardSide ?? null };
}

/**
 * Собрать сценарий Полигона из настройки.
 * options.personnelFactory — createPersonnelGenerator({ seed, side, faction, serviceType }).
 * Без него отряды создаются с пустым soldiers и personnelPending: true (численность хранится в personnelCount).
 */

function engineeringGrantIds(grant, side) {
  if (!grant || typeof grant !== "object" || Array.isArray(grant)) return null;
  const sideGrant = grant[side];
  if (!sideGrant || typeof sideGrant !== "object" || Array.isArray(sideGrant)) return null;
  if (!Object.prototype.hasOwnProperty.call(sideGrant, "engineering")) return null;
  return sideGrant.engineering;
}

function brigadeEngineerTemplates() {
  return Object.values(HIGHER_ENGINEERING_ASSET_PRESETS);
}

function buildBrigadeEngineerUnit({ side, template, unitId, factory, seed, sideSetup, facingDeg }) {
  const n = template.root;
  const profile = STRUCTURES_DATA.sideProfiles[side];
  const radios = STRUCTURES_DATA.radioBySide[side];
  const generator = factory
    ? factory({
        seed: hashSeed("poligon_brigade_engineer_" + side + "_" + unitId + "_" + seed),
        side,
        faction: "zsu",
        ...(sideSetup.serviceType ? { serviceType: sideSetup.serviceType } : {}),
      })
    : null;
  if (generator && typeof generator.generateUnitPersonnel !== "function") {
    throw new TypeError("personnelFactory должна возвращать генератор с generateUnitPersonnel().");
  }
  const count = Number(n.personnel?.current) || 0;
  const engineRole = ROLE_TO_ENGINE[n.role] || "infantry";
  const veh = mainVehicleOf(n);
  const position = { lat: 0, lon: 0 };
  let soldiers = [];
  if (generator && count > 0) {
    const billets = billetsOf(n);
    const res = generator.generateUnitPersonnel({
      unitId,
      role: n.role,
      echelon: n.echelon,
      parentEchelon: null,
      count,
      ...(billets ? { billets } : {}),
      weapons: clone(n.weapons || []),
      position,
    });
    if (!Array.isArray(res)) throw new TypeError("generateUnitPersonnel должна вернуть массив бойцов (" + unitId + ").");
    if (res.length !== count) {
      throw new RangeError("Генератор личного состава вернул " + res.length + " бойцов для " + unitId + ", по структуре " + count + ".");
    }
    soldiers = res.map((s, si) => {
      const c = clone(s);
      if (typeof c.id !== "string" || !c.id.startsWith(unitId)) c.id = unitId + "_p" + (si + 1);
      c.side = side;
      c.faction = "zsu";
      return c;
    });
  }
  const unit = {
    id: unitId,
    name: (n.name || template.name) + " (" + profile.labelRu + ")",
    shortName: n.shortName || n.name || template.name,
    side,
    faction: "zsu",
    symbolTone: profile.symbolTone,
    role: engineRole,
    structureRole: n.role,
    echelon: n.echelon,
    structureNodeId: n.id,
    parentNodeId: null,
    position,
    mgrs: "",
    eastingM: 0,
    northingM: 0,
    soldiers,
    personnelCount: count,
    personnelAuthorized: Number(n.personnel?.authorized) || count,
    personnelPending: !generator,
    equipment: clone(n.equipment || []),
    weapons: clone(n.weapons || []),
    radioId: engineRole === "hq" ? radios.hq : radios.line,
    morale: 100,
    suppression: 0,
    maneuverMode: "contact",
    sectorBearingDeg: r1(normBearing(facingDeg)),
    hiddenBonuses: false,
    brigadeEngineerSupport: true,
    higherHqTemplateId: template.id,
  };
  if (n.engineerType !== undefined) unit.engineerType = clone(n.engineerType);
  if (veh) {
    unit.vehicleProfileId = veh.combatProfileId;
    unit.vehicle = {
      type: veh.id,
      labelRu: veh.name,
      profileId: veh.combatProfileId,
      count: Number(veh.current) || 0,
      category: veh.category,
    };
    unit.moverClass = n.mobility === "tracked" ? "tracked" : "wheeled";
  }
  return unit;
}

/**
 * Выделенные старшим начальником бригадные инженерные подразделения.
 * Создаются только при покатегорийной выдаче { zsu: { engineering: [id] }, rf: ... }.
 * Неизвестные идентификаторы и шаблоны, недоступные стороне, отклоняются с предупреждением.
 */
function filterSandboxHigherHqSupport(grant) {
  const result = {};
  for (const side of SANDBOX_SIDE_IDS) {
    const resolved = resolveHigherHqGrants({ higherHqSupport: grant }, side);
    result[side] = {
      fire: resolved.fire.map((x) => x.id),
      recon: resolved.recon.map((x) => x.id),
      engineering: resolved.engineering.map((x) => x.id),
    };
  }
  return result;
}

function applyBrigadeEngineerSupport(scenario, factory) {
  const grant = scenario.setup?.higherHqSupport;
  if (grant === undefined) return;
  scenario.higherHqSupport = filterSandboxHigherHqSupport(grant);
  const templates = brigadeEngineerTemplates();
  const byId = new Map(templates.map((t) => [t.id, t]));
  const warnings = [];
  const created = [];
  const used = new Set(scenario.units.map((u) => u.id));
  for (const side of SANDBOX_SIDE_IDS) {
    for (const refusal of listHigherHqGrantRefusals({ higherHqSupport: grant }, side)) {
      if (refusal.category === "engineering" && Array.isArray(engineeringGrantIds(grant, side))) continue;
      if (refusal.category === null) continue;
      warnings.push({
        side,
        category: refusal.category,
        templateId: refusal.assetId,
        reasonCode: refusal.reasonCode,
        warningRu: refusal.reasonRu,
      });
    }
    const ids = engineeringGrantIds(grant, side);
    if (ids === null) continue;
    if (!Array.isArray(ids)) {
      warnings.push({
        side,
        templateId: null,
        warningRu: "Выдача инженерных средств старшего начальника для стороны " + side + " должна быть списком идентификаторов шаблонов.",
      });
      continue;
    }
    const sideUnits = [];
    const facing = scenario.anchors?.[side]?.directionDeg;
    const facingDeg = Number.isFinite(facing) ? normBearing(facing + 180) : 0; // anchors.directionDeg — направление развёртывания, фронт противоположен
    for (const raw of ids) {
      const templateId = typeof raw === "string" ? raw : (raw && typeof raw === "object" ? (raw.id ?? raw.assetId ?? raw.templateId) : null);
      const candidate = typeof templateId === "string" ? byId.get(templateId) : null;
      const enabled = scenario.higherHqSupport[side].engineering;
      const template = candidate && enabled.includes(templateId) ? candidate : null;
      if (!template || !template.root) {
        warnings.push({
          side,
          category: "engineering",
          templateId: templateId ?? null,
          reasonCode: "not_in_structure",
          warningRu: candidate && scenario.higherHqSupport[side].engineering.includes(templateId)
            ? ORBAT_CATALOG.higherHqSupport.refusalReasonsRu.notInStructure
            : candidate
              ? (Array.isArray(candidate.allowedSides) && candidate.allowedSides.includes(side)
                  ? ORBAT_CATALOG.higherHqSupport.refusalReasonsRu.notGranted
                  : higherHqRefusalReason("engineering", side, templateId))
              : higherHqRefusalReason("engineering", side, templateId ?? ""),
        });
        continue;
      }
      let unitId = side + "_" + template.id;
      let k = 2;
      while (used.has(unitId)) unitId = side + "_" + template.id + "_" + k++;
      used.add(unitId);
      const unit = buildBrigadeEngineerUnit({
        side,
        template,
        unitId,
        factory,
        seed: scenario.seed,
        sideSetup: scenario.setup.sides[side] || {},
        facingDeg,
      });
      sideUnits.push(unit);
      created.push(unit);
    }
    if (!sideUnits.length) continue;
    scenario.units.push(...sideUnits);
    const records = placeBrigadeEngineerSupport(scenario, side, sideUnits);
    const rejected = applyBrigadeEngineerManualPositions(scenario, side, sideUnits);
    const dep = scenario.deployment?.sides?.[side];
    if (dep) {
      dep.echelonByUnit = { ...(dep.echelonByUnit || {}), ...records };
      if (rejected.length) dep.rejectedManualMoves = [...(dep.rejectedManualMoves || []), ...rejected];
    }
  }
  if (created.length) {
    scenario.units = [...scenario.units.filter((u) => u.side === "zsu"), ...scenario.units.filter((u) => u.side === "rf")];
    for (const side of SANDBOX_SIDE_IDS) {
      const list = scenario.units.filter((u) => u.side === side);
      if (scenario.forces?.[side]) {
        scenario.forces[side].units = list;
        scenario.forces[side].personnel = list.reduce((a, u) => a + (Number(u.personnelCount) || 0), 0);
      }
    }
  }
  if (warnings.length) scenario.higherHqSupportWarnings = warnings;
}

export function buildSandboxScenario(setup, options = {}) {
  const check = validateSandboxSetup(setup, options);
  if (!check.ok) throw new RangeError("buildSandboxScenario: " + check.errors.join(" "));
  const cfg = normalizeSandboxSetup(setup, options);
  const seed = cfg.seed;
  const factory = resolvePersonnelFactory(options.personnelFactory);
  const loc = resolveSandboxLocation(cfg.location, cfg.contactAxis);
  const axis = loc.axisBearingDeg;
  const dist = SANDBOX_START_DISTANCES[cfg.startDistance];

  const tod = TIME_OF_DAY_PRESETS[cfg.time.timeOfDay];
  const weather = WEATHER_PRESETS[cfg.weather.preset];
  const startClock = cfg.time.startClock || tod.startClock;
  const season = loc.layout?.defaults?.season || weather.seasonHint || "summer";
  const soil = summarizeSoil(loc.center.lat, loc.center.lon);

  const sideUnits = {};
  const anchors = {};
  const batteries = [];
  for (const side of SANDBOX_SIDE_IDS) {
    const ss = cfg.sides[side];
    // left — слева по направлению оси (axis − 90°), right — справа (axis + 90°)
    const dir = ss.deploySide === "left" ? normBearing(axis - 90) : normBearing(axis + 90);
    const axisDist = Number.isFinite(ss.distanceFromContactAxisM) ? ss.distanceFromContactAxisM : defaultDistanceFromContactAxisM();
    const anchor = describePosition(offsetByBearing(loc.center, dir, axisDist));
    anchors[side] = { lat: r6(anchor.lat), lon: r6(anchor.lon), mgrs: anchor.mgrs, directionDeg: r1(dir) };
    const facing = normBearing(dir + 180);
    const built = buildSideUnits({ side, sideSetup: ss, anchor, facingDeg: facing, axisDeg: axis, factory, seed, setup: cfg });
    sideUnits[side] = built.units;
  }
  let units = [...sideUnits.zsu, ...sideUnits.rf];

  // Проверка уникальности идентификаторов между сторонами.
  const seenU = new Set();
  const seenS = new Set();
  for (const u of units) {
    if (seenU.has(u.id)) throw new Error("Повтор идентификатора отряда: " + u.id);
    seenU.add(u.id);
    for (const s of u.soldiers) {
      if (seenS.has(s.id)) throw new Error("Повтор идентификатора бойца: " + s.id);
      seenS.add(s.id);
    }
  }

  const areas = (cfg.areas || []).map((a) => areaGeometry(a, loc.center));
  const lines = (cfg.lines || []).map((l) => lineGeometry(l, loc.center, axis));
  const ao = createAoCircle(loc.center.mgrs, loc.aoRadiusM);

  const sideProfiles = clone(STRUCTURES_DATA.sideProfiles);
  const controllers = { zsu: cfg.sides.zsu.control, rf: cfg.sides.rf.control };
  const sideTasks = {};
  for (const side of SANDBOX_SIDE_IDS) {
    const t = cfg.sides[side];
    const enemy = side === "zsu" ? "rf" : "zsu";
    const areaId = t.task.areaId || (areas[0] ? areas[0].id : null);
    sideTasks[side] = {
      type: t.task.type,
      areaId,
      area: areas.find((a) => a.id === areaId) || null,
      enemySide: enemy,
      structureId: t.structureId,
      deploySide: t.deploySide,
    };
  }
  const attackers = SANDBOX_SIDE_IDS.filter((s) => sideTasks[s].type === "attack");
  const attacker = attackers.length === 1 ? attackers[0] : null;
  const taskCombo = attackers.length === 2 ? "attack_attack" : attackers.length === 0 ? "defense_defense" : "attack_defense";
  const doctrinalRules = TASKS_DATA.victoryDefaults.doctrinal;
  const humanSide = SANDBOX_SIDE_IDS.find((s) => controllers[s] === "human") || null;

  const points = {};
  for (const side of SANDBOX_SIDE_IDS) points[side] = summarizeStructure(cfg.sides[side].structureId, cfg).personnel * TASKS_DATA.budget.pointsPerSoldier;
  const limit = (side) => (cfg.budget.mode === "equal" ? cfg.budget.equalPoints : cfg.budget.points?.[side]);
  const budget = {
    mode: cfg.budget.mode,
    points,
    limits: { zsu: limit("zsu"), rf: limit("rf") },
    withinLimits: { zsu: !(limit("zsu") < points.zsu), rf: !(limit("rf") < points.rf) },
    pointsPerSoldier: TASKS_DATA.budget.pointsPerSoldier,
  };

  // Доктрина по задачам сторон: одна наступающая — прорыв; обе наступают или обе обороняются — встречный бой.
  // Профиль AO миссии (aoProfile) в Полигон не передаётся.
  const doctrineConfig = buildDoctrineBattleConfig({
    combatType: doctrinalRules.combos[taskCombo].combatType,
    transitionMode: cfg.startDistance === "in_contact" ? "direct_contact" : "from_depth",
    attackerSide: attacker || "zsu",
    playerSide: humanSide || "zsu",
    aoCenter: loc.center.mgrs,
    aoRadiusM: ao.radiusM,
    maxTurns: Math.max(6, cfg.victory.maxTurns),
  });
  doctrineConfig.objectiveZones = clone(areas);
  doctrineConfig.maxTurns = cfg.victory.maxTurns;
  doctrineConfig.deadlineTurn = cfg.victory.maxTurns;

  const personnelGenerated = Boolean(factory);
  const summaryRu = [
    "Полигон: батальон на батальон.",
    "Место: " + loc.nameRu + " (" + loc.center.mgrs + ").",
    ...SANDBOX_SIDE_IDS.map((side) => sideProfiles[side].labelRu + ": " + resolveStructure(cfg.sides[side].structureId, cfg).name
      + ", " + sideUnits[side].reduce((a, u) => a + u.personnelCount, 0) + " чел., задача «" + SANDBOX_TASKS[sideTasks[side].type].labelRu + "», "
      + (controllers[side] === "human" ? "человек" : "ИИ") + "."),
    "Дистанция начала: " + dist.labelRu + ".",
  ].join(" ");

  const scenarioDraft = {
    schema: SANDBOX_SCENARIO_SCHEMA,
    version: "1.0.0",
    mode: SANDBOX_MODE,
    seed,
    // Копии выбранных пользовательских штатов хранятся в настройке сценария,
    // чтобы сценарий можно было собрать снова без хранилища редактора ОШС.
    setup: SANDBOX_SIDE_IDS.some((side) => !SANDBOX_STRUCTURES.some((b) => b.id === cfg.sides[side].structureId))
      ? withCustomStructureCopies(clone(cfg))
      : clone(cfg),
    playerSide: humanSide || "zsu",
    controllers,
    sideProfiles,
    sideTasks,
    sandboxVictory: {
      maxTurns: cfg.victory.maxTurns,
      combine: cfg.victory.combine || "any",
      conditions: postureVictoryConditions(cfg),
      rules: isDefaultVictoryConditions(cfg.victory.conditions) ? "doctrinal" : "conditions",
      taskCombo,
      doctrinal: {
        holdTurns: doctrinalRules.holdTurns,
        earlyObjectiveWin: doctrinalRules.combos[taskCombo].earlyObjectiveWin === true,
        objectiveHoldTurns: doctrinalRules.objectiveHoldTurns,
        defenderCombatPowerMinFraction: doctrinalRules.defenderCombatPowerMinFraction,
        attackerCombatPowerMinFraction: doctrinalRules.attackerCombatPowerMinFraction,
        contactNearAreaM: doctrinalRules.contactNearAreaM,
      },
      areas: clone(areas),
      lines: clone(lines),
    },
    location: {
      mode: loc.mode,
      layoutId: loc.layout ? loc.layout.id : null,
      nameRu: loc.nameRu,
      center: { lat: r6(loc.center.lat), lon: r6(loc.center.lon), mgrs: loc.center.mgrs },
      axisBearingDeg: r1(axis),
      ...(loc.contactAxis ? { contactAxis: clone(loc.contactAxis), contactAxisLengthM: loc.contactAxisLengthM } : {}),
      aoRadiusM: ao.radiusM,
      aoProfile: null,
      soilType: soil.soilType,
      soilClassRu: soil.soilClassRu,
    },
    sector: { lat: r6(loc.center.lat), lon: r6(loc.center.lon), mgrs: loc.center.mgrs, nameRu: loc.nameRu, soilClassRu: soil.soilClassRu },
    anchors,
    startDistance: cfg.startDistance,
    environment: {
      weatherId: weather.id,
      weatherLabelRu: weather.labelRu,
      timeOfDay: tod.id,
      startClock,
      season,
    },
    season,
    weather: weather.id,
    light: tod.light,
    clock: startClock,
    turnDurationMin: 10,
    maxTurns: cfg.victory.maxTurns,
    doctrineConfig,
    budget,
    structures: {
      zsu: { id: cfg.sides.zsu.structureId, name: cfg.sides.zsu.structureId && resolveStructure(cfg.sides.zsu.structureId, cfg).name },
      rf: { id: cfg.sides.rf.structureId, name: resolveStructure(cfg.sides.rf.structureId, cfg).name },
    },
    forces: {
      zsu: { side: "zsu", faction: "zsu", structureId: cfg.sides.zsu.structureId, units: sideUnits.zsu, personnel: sideUnits.zsu.reduce((a, u) => a + u.personnelCount, 0) },
      rf: { side: "rf", faction: "zsu", structureId: cfg.sides.rf.structureId, units: sideUnits.rf, personnel: sideUnits.rf.reduce((a, u) => a + u.personnelCount, 0) },
    },
    units,
    batteries,
    objectives: clone(areas),
    personnelGenerated,
    hiddenBonuses: false,
    summaryRu,
  };
  // Развёртывание: шаблоны строи по эшелонам и ручные перемещения; батареи — по итоговым позициям.
  applyDeploymentToScenario(scenarioDraft, (id, st) => resolveStructure(id, st));
  for (const side of SANDBOX_SIDE_IDS) {
    scenarioDraft.batteries.push(...buildSideBatteries(side, scenarioDraft.units.filter((u) => u.side === side), anchors[side]));
  }
  assignStrongpointObjectives(scenarioDraft);
  applyBrigadeEngineerSupport(scenarioDraft, factory);
  return scenarioDraft;
}

/**
 * Перенести данные сценария Полигона в живое состояние партии.
 * Вызывает WARNO после createGameState. Возвращает state.
 */
export function applySandboxScenarioToState(state, scenario, opts = {}) {
  if (!state || typeof state !== "object") throw new TypeError("applySandboxScenarioToState: ожидается состояние партии.");
  if (!scenario || scenario.schema !== SANDBOX_SCENARIO_SCHEMA) {
    throw new TypeError("applySandboxScenarioToState: ожидается сценарий " + SANDBOX_SCENARIO_SCHEMA + ".");
  }
  assertDeploymentAxisLength(scenario);
  state.mode = SANDBOX_MODE;
  state.sideProfiles = clone(scenario.sideProfiles);
  state.controllers = clone(scenario.controllers);
  state.sideTasks = clone(scenario.sideTasks);
  copyDeploymentZoneLinesToTasks(scenario, state.sideTasks);
  // Минимальный открытый сценарий: типы задач и только один размытый AO наступающего.
  // Без опорных пунктов, линий зон обороны и условий победы.
  const coarseObjectives = {};
  for (const side of ["zsu", "rf"]) {
    const t = state.sideTasks?.[side];
    const enemy = side === "zsu" ? "rf" : "zsu";
    if (t?.type !== "attack" || state.sideTasks?.[enemy]?.type !== "defense") continue;
    const ao = getAttackerObjectives(scenario, side)[0];
    if (!ao) continue;
    const point = (p) => ({ lat: p.lat, lon: p.lon, ...(p.mgrs !== undefined ? { mgrs: p.mgrs } : {}) });
    coarseObjectives[side] = [{
      id: ao.id,
      number: ao.number,
      labelRu: ao.labelRu,
      labelUk: ao.labelUk,
      polygon: ao.polygon.map(point),
      centre: point(ao.centre),
      radiusM: ao.radiusM,
    }];
  }
  state.scenario = {
    sideTasks: Object.fromEntries(Object.entries(state.sideTasks || {}).map(([side, t]) => [side, { type: t?.type }])),
    attackerObjectivesBySide: coarseObjectives,
    ...(scenario.higherHqSupport !== undefined ? { higherHqSupport: filterSandboxHigherHqSupport(scenario.higherHqSupport) } : {}),
  };
  state.sandboxVictory = clone(scenario.sandboxVictory);
  state.sandboxVictoryState = { lastUpdatedTurn: 0, hold: {} };
  if (scenario.higherHqSupportWarnings?.length) state.scenario.higherHqSupportWarnings = clone(scenario.higherHqSupportWarnings);
  state.sandboxSetup = clone(scenario.setup);
  if (state.sandboxSetup?.higherHqSupport !== undefined) {
    state.sandboxSetup.higherHqSupport = filterSandboxHigherHqSupport(state.sandboxSetup.higherHqSupport);
  }
  if (state.sandboxSetup && typeof state.sandboxSetup === "object" && missingBattleDate(state.sandboxSetup.startDate)) {
    state.sandboxSetup.startDate = theaterToday(opts);
  }
  if (Array.isArray(scenario.location?.contactAxis)) state.contactAxis = clone(scenario.location.contactAxis);
  state.maxTurns = scenario.maxTurns;
  if (scenario.doctrineConfig) state.doctrineConfig = clone(scenario.doctrineConfig);

  // Профили сторон и связь на отрядах (на случай, если состояние собрано не из scenario.units).
  for (const u of state.units || []) {
    const src = (scenario.units || []).find((x) => x.id === u.id);
    if (!src) continue;
    u.faction = src.faction;
    u.symbolTone = src.symbolTone;
    if (src.radioId) u.radioId = src.radioId;
    for (const s of u.soldiers || []) {
      s.side = u.side;
      s.faction = "zsu";
    }
  }

  // Батареи обеих сторон из структуры (миномёты): список заменяется целиком батареями сценария.
  // Каждая батарея добавляется через addBattery, чтобы получить assetId, cooldownRemaining и позицию в сетке.
  const fs = state.fireSupport;
  const fsComplete = fs && typeof fs === "object" && Array.isArray(fs.batteries) && Array.isArray(fs.missions) && fs.rng !== undefined;
  if (!fsComplete) {
    state.fireSupport = createFireSupportState({
      seed: Number.isFinite(scenario.seed) ? scenario.seed : (Number.isFinite(state.seed) ? state.seed : 1),
      turn: Math.max(0, (Number.isFinite(state.turn) ? state.turn : 1) - 1),
      turnMinutes: Number.isFinite(state.turnDurationMin) && state.turnDurationMin > 0 ? state.turnDurationMin : undefined,
    });
  }
  state.fireSupport.batteries = [];
  for (const b of scenario.batteries || []) {
    addBattery(state.fireSupport, {
      id: b.id,
      side: b.side,
      asset: b.asset ?? b.assetId,
      nameRu: b.nameRu,
      position: clone(b.position),
      ...(b.ammo ? { ammo: clone(b.ammo) } : {}),
    });
    const added = state.fireSupport.batteries[state.fireSupport.batteries.length - 1];
    added.faction = b.faction ?? "zsu";
    if (b.tubes !== undefined) added.tubes = b.tubes;
    if (b.sourceUnitId !== undefined) added.sourceUnitId = b.sourceUnitId;
    if (b.sourceWeaponId !== undefined) added.sourceWeaponId = b.sourceWeaponId;
  }
  state.sandboxBatteries = clone(scenario.batteries || []);
  initializeBattleLogistics(state, scenario);
  return state;
}

export default generateQuickBattle;

export {
  createDeploymentPhase,
  validateDeploymentMove,
  moveDeploymentUnit,
  setDeploymentTemplate,
  getDeploymentView,
  commitDeployment,
  listDeploymentTemplates,
  deploymentZone,
  resolveSideTemplates,
  defaultDistanceFromContactAxisM,
  checkDeploymentNorms,
  evaluateDeploymentNorms,
  setDeploymentLosProvider,
  getDeploymentLosStats,
  validateContactAxis,
  parseContactAxisPoint,
  normalizeAxisSides,
  deploymentStripPolygon,
  buildSideStrongpoints,
  assignStrongpointObjectives,
  getAttackerObjectives,
  getEnemyAxisDistanceM,
  DEFAULT_TERRAIN_COVERAGE_BOUNDS,
  getSandboxReliefRequest,
  buildSandboxRoadSegments,
  getSideAO,
  classifySupportUnit,
} from "./sandbox_deployment.js";

/**
 * Цели Полигона из развёртывания (геометрия сценария, не разведданные).
 * Район обороны стороны — передняя полоса её зоны развёртывания.
 * attack_defense: наступающий получает район обороны обороняющегося, обороняющийся — свой район.
 * attack_attack: обе стороны — ключевая местность между силами (район задачи на оси).
 * defense_defense: каждая сторона — свой район обороны.
 */
function defensiveAreaOf(scenario, side) {
  const O = TASKS_DATA.objectives;
  const zone = deploymentZone(scenario, side);
  const frame = deploymentFrame(scenario, side);
  const eb = scenario.deployment?.sides?.[side]?.echelonByUnit || {};
  const d0 = zone.frontDepthM;
  let rear = d0;
  for (const u of scenario.units) {
    if (u.side !== side || !u.position) continue;
    const e = eb[u.id];
    if (!e || e.echelon !== 1 || e.level === "support") continue;
    rear = Math.max(rear, toLocal(frame, u.position).depthM);
  }
  const depth = Math.min(O.defensiveAreaMaxDepthM, Math.max(O.defensiveAreaMinDepthM, rear - d0 + O.defensiveAreaRearMarginM));
  const front = d0 - O.defensiveAreaFrontMarginM;
  const back = d0 + depth;
  const strip = deploymentStripPolygon(scenario, side, front, back);
  return {
    id: "def_area_" + side,
    name: "Район обороны",
    shape: "polygon",
    polygon: strip.polygon,
    frontLine: strip.frontLine,
    rearLine: strip.rearLine,
    center: strip.center.mgrs,
    radiusM: strip.radiusM,
    ownerSide: side,
    kind: "defensive_area",
    frontDepthM: Math.round(front),
    rearDepthM: Math.round(back),
  };
}

function assignDeploymentObjectives(scenario, taskCombo) {
  const axis = (scenario.sandboxVictory.areas || [])[0] || null;
  const areas = {};
  for (const side of SANDBOX_SIDE_IDS) areas[side] = defensiveAreaOf(scenario, side);
  const objectivesBySide = {};
  for (const side of SANDBOX_SIDE_IDS) {
    const enemy = side === "zsu" ? "rf" : "zsu";
    const task = scenario.sideTasks[side].type;
    let obj;
    if (taskCombo === "attack_attack" && axis) obj = { ...clone(axis), kind: "axis_key_terrain" };
    else if (task === "attack") obj = areas[enemy];
    else obj = areas[side];
    objectivesBySide[side] = clone(obj);
    scenario.sideTasks[side].areaId = obj.id;
    scenario.sideTasks[side].area = clone(obj);
    scenario.sideTasks[side].objectiveId = obj.id;
  }
  scenario.objectivesBySide = objectivesBySide;
  scenario.defensiveAreas = areas;
  const union = [];
  for (const side of SANDBOX_SIDE_IDS) {
    const o = objectivesBySide[side];
    if (!union.some((x) => x.id === o.id)) union.push(clone(o));
  }
  scenario.objectives = union;
  if (scenario.sandboxVictory.rules === "doctrinal") {
    scenario.sandboxVictory.objectivesBySide = clone(objectivesBySide);
    scenario.sandboxVictory.defensiveAreas = clone(areas);
    if (scenario.doctrineConfig) scenario.doctrineConfig.objectiveZones = union.map((o) => ({ ...clone(o), holdTurnsRequired: TASKS_DATA.victoryDefaults.doctrinal.objectiveHoldTurns, stage: "immediate" }));
  }
}

export {
  getLogisticsNetwork,
  getLogisticsView,
  addLogisticsRoute,
  updateLogisticsRoute,
  removeLogisticsRoute,
  detachVehicle,
  returnVehicle,
  createReserveGroup,
  releaseReserveGroup,
  syncLogisticsCarrierLosses,
  pickupImmobilizedCargo,
} from "./sandbox_logistics_network.js";

export {
  classifyVehicleState,
  transferCargoFromImmobilized,
  requestRepair,
  advanceRepair,
  recrewVehicle,
  crewSizeFor,
  VEHICLE_RECOVERY_DATA,
} from "./vehicle_recovery.js";

export {
  getLogisticsDashboard,
  LOGISTICS_DASHBOARD_DATA,
} from "./logistics_dashboard.js";

export {
  generateLogisticsRequests,
  stepLogisticsRequestsTurn,
  listEligibleAssetsForTask,
  assignLogisticsTask,
  setLogisticsTaskPriority,
  reorderLogisticsTask,
  cancelLogisticsTask,
  getLogisticsTasks,
  getAssetQueue,
  getLogisticsTaskBoard,
  isPlayerControlledSide,
  LOGISTICS_TASK_QUEUE_DATA,
} from "./logistics_task_queue.js";
