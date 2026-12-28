// src/ovt_catalog.js — Блок 10.4: Справочник ТТХ «ОВТ» для главного меню
// Строго под заголовком «ОВТ» (одна буква «О»).
// Все ТТХ собираются напрямую из реальных модулей и JSON-таблиц движка без выдуманных цифр:
//   - src/squad_combat.js (WEAPON_PROFILES, WEAPON_COMBAT_ROF, VEHICLE_ARMOR, VEHICLE_ARMAMENT)
//   - data/physical_profiles.json (габариты, масса, скорости бронетехники, транспорта, Д-30)
//   - src/fire_support.js (FIRE_SUPPORT_ASSETS, AMMO_TYPES, GNSS_GUIDED_MUNITIONS, SAFETY_DISTANCES_M)
//   - src/vehicle_damage_ballistics.js (FUZE_TYPES, WARHEAD_TYPES)
//   - src/comms_ew.js + data/comms_ew_radar_uav.json (связь, РЭБ, РТР, КБР, РЛС ПВО, РЛС НЦ, тактические БпЛА)
//   - src/fow_istar.js (OPTICS_DEVICES)
//
// Чистый ES-модуль, 100% детерминизм, без DOM, без MALE БпЛА.

import PHYSICAL_PROFILES from "../data/physical_profiles.json" with { type: "json" };
import OVT_COMBAT_PROFILES from "../data/ovt_combat_profiles.json" with { type: "json" };
import { getCommsCatalog } from "./comms_ew.js";
import {
  WEAPON_PROFILES,
  WEAPON_COMBAT_ROF,
  VEHICLE_ARMOR,
  VEHICLE_ARMAMENT,
} from "./squad_combat.js";
import {
  FIRE_SUPPORT_ASSETS,
  AMMO_TYPES,
  GNSS_GUIDED_MUNITIONS,
  SAFETY_DISTANCES_M,
} from "./fire_support.js";
import { FUZE_TYPES, WARHEAD_TYPES } from "./vehicle_damage_ballistics.js";
import { OPTICS_DEVICES } from "./fow_istar.js";

export const OVT_CATALOG_SCHEMA = "frago-mgrs-ovt-catalog-v1";
export const OVT_CATALOG_VERSION = "1.0.0";
export const OVT_CATALOG_TITLE = "ОВТ";

export const OVT_CATEGORIES = Object.freeze({
  small_arms: Object.freeze({
    id: "small_arms",
    labelRu: "Стрелковое и групповое вооружение",
    order: 1,
  }),
  armor_vehicles: Object.freeze({
    id: "armor_vehicles",
    labelRu: "Бронетехника и транспорт",
    order: 2,
  }),
  artillery_ammo: Object.freeze({
    id: "artillery_ammo",
    labelRu: "Артиллерия, миномёты и боеприпасы/взрыватели",
    order: 3,
  }),
  istar_ew_comms_uav: Object.freeze({
    id: "istar_ew_comms_uav",
    labelRu: "РЛС, РЭБ, связь и тактические БпЛА",
    order: 4,
  }),
});

export const OVT_CATEGORY_LIST = Object.freeze(Object.keys(OVT_CATEGORIES));

const SMALL_ARMS_SIDE_MAP = Object.freeze({
  stugna: "zsu",
  javelin: "zsu",
  stinger: "zsu",
  ak74m: "rf",
});

const WEAPON_KIND_RU = Object.freeze({
  small_arms: "Стрелковое оружие",
  hmg: "Крупнокалиберный пулемёт",
  anti_armor: "Противотанковое средство",
  frag: "Гранатомёт / осколочное",
  aa: "ПЗРК",
  tank_gun: "Танковая пушка",
  autocannon: "Автоматическая пушка",
});

const VEHICLE_CLASS_RU = Object.freeze({
  mbt: "Основной боевой танк",
  ifv: "Боевая машина пехоты",
  apc: "Бронетранспортёр",
  truck: "Военный грузовой транспорт",
  howitzer: "Буксируемая артиллерия",
});

const GNSS_SIDE_MAP = Object.freeze({
  excalibur: "zsu",
  gmlrs: "zsu",
  krasnopol_gnss: "rf",
});

const COMMS_SUBGROUP_META = Object.freeze({
  radios: Object.freeze({ subType: "radio", subTypeRu: "Средства связи" }),
  ew: Object.freeze({ subType: "ew", subTypeRu: "Средства РЭБ" }),
  sigint: Object.freeze({ subType: "sigint", subTypeRu: "РЭР / РТР" }),
  cbr: Object.freeze({ subType: "cbr", subTypeRu: "РЛС контрбатарейной борьбы (КБР)" }),
  ad_radars: Object.freeze({ subType: "ad_radar", subTypeRu: "РЛС ПВО" }),
  gmti_radars: Object.freeze({ subType: "gmti_radar", subTypeRu: "РЛС разведки наземных целей" }),
  uavs: Object.freeze({ subType: "uav", subTypeRu: "Тактический БпЛА" }),
});

const MALE_UAV_PATTERN = /(^|[^a-z0-9])(male|hale|bayraktar|tb2|reaper|mq-?9|predator|forpost|orion|inokhodets|global\s*hawk)([^a-z0-9]|$)/i;

function normalizeSide(side) {
  const s = String(side ?? "both").trim().toLowerCase();
  if (s === "zsu" || s === "ua" || s === "ukr") return "zsu";
  if (s === "rf" || s === "rus" || s === "russia") return "rf";
  return "both";
}

function sideRu(side) {
  const s = normalizeSide(side);
  if (s === "zsu") return "ЗСУ";
  if (s === "rf") return "РФ";
  return "Обе стороны (ЗСУ / РФ)";
}

/**
 * Явная проверка исключения MALE/HALE БпЛА — в справочник попадают только тактические БпЛА.
 */
export function isMaleUav(item) {
  if (!item || typeof item !== "object") return false;
  const text = [
    item.id,
    item.name,
    item.nameRu,
    item.uavClass,
    item.class,
    item.tier,
    item.airframe,
    item.notes,
  ]
    .filter(Boolean)
    .join(" ");
  if (MALE_UAV_PATTERN.test(text)) return true;
  if (Number(item.ceilingM) >= 7500 && Number(item.enduranceMin) >= 720) return true;
  return false;
}

function buildSearchText(entry) {
  const specStrings = [];
  for (const [k, v] of Object.entries(entry.specs || {})) {
    if (v === null || v === undefined) continue;
    if (typeof v === "object") {
      specStrings.push(k, JSON.stringify(v));
    } else {
      specStrings.push(k, String(v));
    }
  }
  return [
    entry.id,
    entry.nameRu,
    entry.category,
    OVT_CATEGORIES[entry.category]?.labelRu || "",
    entry.subType,
    entry.subTypeRu,
    entry.side,
    sideRu(entry.side),
    entry.source,
    entry.summaryRu,
    ...specStrings,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

function makeEntry(fields) {
  const entry = {
    id: String(fields.id),
    nameRu: String(fields.nameRu),
    category: fields.category,
    subType: String(fields.subType || ""),
    subTypeRu: String(fields.subTypeRu || ""),
    side: normalizeSide(fields.side),
    sideRu: sideRu(fields.side),
    source: String(fields.source),
    specs: fields.specs || {},
    summaryRu: String(fields.summaryRu || ""),
  };
  entry.searchText = buildSearchText(entry);
  return entry;
}

// ---------------------------------------------------------------------------
// Сборщики 4 категорий из реальных модулей движка
// ---------------------------------------------------------------------------

function collectSmallArmsEntries() {
  const entries = [];
  const excludedIds = new Set(["mortar82", "2a46_125mm", "2a42_30mm", "kpvt_14_5", "pkt_coax"]);

  for (const [id, w] of Object.entries(WEAPON_PROFILES)) {
    if (excludedIds.has(id)) continue;
    const rof = WEAPON_COMBAT_ROF[id];
    const side = SMALL_ARMS_SIDE_MAP[id] || "both";
    const subTypeRu = WEAPON_KIND_RU[w.kind] || "Вооружение";

    const specs = {
      kind: w.kind,
      effectiveRangeM: w.effectiveRangeM,
      maxRangeM: w.maxRangeM,
      roundsPerBurst: w.rounds,
      baseHit: w.baseHit,
      penetrationMm: w.penetrationMm,
      lethality: w.lethality,
      suppression: w.suppression,
      defaultAmmo: w.ammo,
    };
    if (rof !== undefined) {
      specs.combatRofRpm = typeof rof === "object" ? { ...rof } : rof;
    }
    const combatWep = OVT_COMBAT_PROFILES?.weapons?.[id] || null;
    if (combatWep) {
      if (combatWep.caliberMm !== undefined) specs.caliberMm = combatWep.caliberMm;
      if (combatWep.warheadType !== undefined) specs.warheadType = combatWep.warheadType;
      if (combatWep.fuzeType !== undefined) specs.fuzeType = combatWep.fuzeType;
      if (Array.isArray(combatWep.penetrationByRangeM)) {
        specs.penetrationByRangeM = combatWep.penetrationByRangeM.map((p) => [...p]);
      }
      if (combatWep.cepM !== undefined) specs.cepM = combatWep.cepM;
      if (combatWep.reliability !== undefined) specs.reliability = combatWep.reliability;
      if (combatWep.guidance !== undefined) specs.guidance = combatWep.guidance;
      if (combatWep.topAttack !== undefined) specs.topAttack = Boolean(combatWep.topAttack);
      if (combatWep.tandem !== undefined) specs.tandem = Boolean(combatWep.tandem);
    }

    entries.push(
      makeEntry({
        id: `weapon_${id}`,
        nameRu: w.labelRu || id,
        category: "small_arms",
        subType: w.kind,
        subTypeRu,
        side,
        source: "src/squad_combat.js:WEAPON_PROFILES",
        specs,
        summaryRu: `${subTypeRu}: прицельная дальность ${w.effectiveRangeM} м, макс. ${w.maxRangeM} м, бронепробитие ${w.penetrationMm} мм.`,
      }),
    );
  }
  return entries;
}

function collectArmorVehiclesEntries() {
  const entries = [];
  const profiles = PHYSICAL_PROFILES?.profiles || {};

  for (const [id, armor] of Object.entries(VEHICLE_ARMOR)) {
    const arm = VEHICLE_ARMAMENT[id] || null;
    const phys = profiles[id] || null;
    const mainWep = arm?.main ? WEAPON_PROFILES[arm.main] || null : null;
    const coaxWep = arm?.coax ? WEAPON_PROFILES[arm.coax] || null : null;
    const subType = phys?.vehicleClass || "vehicle";
    const subTypeRu = VEHICLE_CLASS_RU[subType] || "Техника";

    const specs = {
      armorMm: armor.armorMm,
      integrity: armor.integrity,
    };
    if (phys) {
      if (phys.massKg !== undefined) specs.massKg = phys.massKg;
      if (phys.lengthM !== undefined) specs.lengthM = phys.lengthM;
      if (phys.widthM !== undefined) specs.widthM = phys.widthM;
      if (phys.heightM !== undefined) specs.heightM = phys.heightM;
      if (phys.maxRoadSpeedMps !== undefined) {
        specs.maxRoadSpeedMps = phys.maxRoadSpeedMps;
        specs.maxRoadSpeedKmh = Math.round(phys.maxRoadSpeedMps * 3.6);
      }
      if (phys.maxOffroadSpeedMps !== undefined) {
        specs.maxOffroadSpeedMps = phys.maxOffroadSpeedMps;
        specs.maxOffroadSpeedKmh = Math.round(phys.maxOffroadSpeedMps * 3.6);
      }
    }
    if (mainWep) {
      specs.mainWeaponId = arm.main;
      specs.mainWeaponRu = mainWep.labelRu;
      specs.mainWeaponEffectiveRangeM = mainWep.effectiveRangeM;
      specs.mainWeaponMaxRangeM = mainWep.maxRangeM;
      specs.mainWeaponPenetrationMm = mainWep.penetrationMm;
    }
    if (coaxWep) {
      specs.coaxWeaponId = arm.coax;
      specs.coaxWeaponRu = coaxWep.labelRu;
    }
    const combatVeh = OVT_COMBAT_PROFILES?.vehicles?.[id] || null;
    if (combatVeh) {
      if (combatVeh.armor) {
        specs.armorByAspect = JSON.parse(JSON.stringify(combatVeh.armor));
        specs.hasEra = Object.values(combatVeh.armor).some((a) => (a?.eraCeBonusMm || 0) > 0 || (a?.eraKeBonusMm || 0) > 0);
      }
      if (combatVeh.defense) {
        specs.defense = JSON.parse(JSON.stringify(combatVeh.defense));
        specs.hasSmokeLaunchers = (combatVeh.defense.smokeLaunchers?.charges || 0) > 0;
        specs.hasKoep = Boolean(combatVeh.defense.koep?.installed);
        specs.hasHardKillAps = Boolean(combatVeh.defense.hardKillAps?.installed);
      }
      if (Array.isArray(combatVeh.optics)) specs.optics = [...combatVeh.optics];
      if (Array.isArray(combatVeh.crewSlots)) specs.crewSlots = [...combatVeh.crewSlots];
      if (combatVeh.armament?.atgm) specs.atgmWeaponId = combatVeh.armament.atgm;
    }

    const nameRu = armor.labelRu || phys?.labelRu || id;
    const speedPart = specs.maxRoadSpeedKmh ? `, скорость по шоссе ${specs.maxRoadSpeedKmh} км/ч` : "";
    const massPart = specs.massKg ? `, масса ${specs.massKg} кг` : "";
    const mainPart = mainWep ? `, основное вооружение: ${mainWep.labelRu}` : "";

    entries.push(
      makeEntry({
        id: `vehicle_${id}`,
        nameRu,
        category: "armor_vehicles",
        subType,
        subTypeRu,
        side: "both",
        source: "src/squad_combat.js:VEHICLE_ARMOR+data/physical_profiles.json",
        specs,
        summaryRu: `${subTypeRu}: броня ${armor.armorMm} мм${massPart}${speedPart}${mainPart}.`,
      }),
    );
  }
  return entries;
}

function collectArtilleryAmmoEntries() {
  const entries = [];
  const d30Phys = PHYSICAL_PROFILES?.profiles?.d30 || null;

  // 1. Артиллерийские и миномётные системы
  for (const [id, asset] of Object.entries(FIRE_SUPPORT_ASSETS)) {
    const specs = {
      kind: asset.kind,
      caliberMm: asset.caliberMm,
      minRangeM: asset.minRangeM,
      maxRangeM: asset.maxRangeM,
      cepM: asset.cepM,
      lethalRadiusM: asset.lethalRadiusM,
      fragRadiusM: asset.fragRadiusM,
      roundsPerSalvo: asset.roundsPerSalvo,
      cooldownTurns: asset.cooldownTurns,
      flightTurns: asset.flightTurns,
      lethality: asset.lethality,
      suppressionPower: asset.suppressionPower,
      ammoTypes: [...(asset.ammoTypes || [])],
      defaultAmmo: { ...(asset.ammo || {}) },
    };
    if (SAFETY_DISTANCES_M[id] !== undefined) {
      specs.safetyDistanceM = SAFETY_DISTANCES_M[id];
    }
    if (asset.smokeRadiusM !== undefined) specs.smokeRadiusM = asset.smokeRadiusM;
    if (asset.illumRadiusM !== undefined) specs.illumRadiusM = asset.illumRadiusM;
    if (id === "howitzer_122" && d30Phys) {
      specs.massKg = d30Phys.massKg;
      specs.lengthM = d30Phys.lengthM;
      specs.widthM = d30Phys.widthM;
      specs.heightM = d30Phys.heightM;
    }

    const subTypeRu = asset.kind === "mortar" ? "Миномёт" : "Артиллерийская система";
    entries.push(
      makeEntry({
        id: `arty_${id}`,
        nameRu: asset.nameRu || id,
        category: "artillery_ammo",
        subType: asset.kind || "artillery",
        subTypeRu,
        side: "both",
        source: "src/fire_support.js:FIRE_SUPPORT_ASSETS",
        specs,
        summaryRu: `${subTypeRu} ${asset.caliberMm} мм: дальность ${asset.minRangeM}–${asset.maxRangeM} м, КВО ${asset.cepM} м, радиус осколков ${asset.fragRadiusM} м, залп ${asset.roundsPerSalvo} выстр.`,
      }),
    );
  }

  // 2. Высокоточные боеприпасы с GNSS-коррекцией
  for (const [id, mun] of Object.entries(GNSS_GUIDED_MUNITIONS)) {
    const side = GNSS_SIDE_MAP[id] || "both";
    const specs = {
      guidance: mun.guidance,
      cepM: mun.cepM,
      inertialFallback: Boolean(mun.inertialFallback),
    };
    entries.push(
      makeEntry({
        id: `gnss_munition_${id}`,
        nameRu: mun.nameRu || id,
        category: "artillery_ammo",
        subType: "guided_munition",
        subTypeRu: "Высокоточный боеприпас (GNSS)",
        side,
        source: "src/fire_support.js:GNSS_GUIDED_MUNITIONS",
        specs,
        summaryRu: `Управляемый боеприпас (${mun.guidance}): КВО ${mun.cepM} м, инерциальный резерв: ${mun.inertialFallback ? "да" : "нет"}.`,
      }),
    );
  }

  // 3. Типы артиллерийских выстрелов
  for (const [id, ammo] of Object.entries(AMMO_TYPES)) {
    entries.push(
      makeEntry({
        id: `ammo_type_${id}`,
        nameRu: `Боеприпас: ${ammo.nameRu || id}`,
        category: "artillery_ammo",
        subType: "ammo_type",
        subTypeRu: "Тип артиллерийского боеприпаса",
        side: "both",
        source: "src/fire_support.js:AMMO_TYPES",
        specs: { ammoId: ammo.id, nameRu: ammo.nameRu },
        summaryRu: `Тип артиллерийского/миномётного выстрела: ${ammo.nameRu}.`,
      }),
    );
  }

  // 4. Типы взрывателей
  for (const [id, fuze] of Object.entries(FUZE_TYPES)) {
    const specs = {
      fuzeId: fuze.id,
      weaponClasses: [...(fuze.weaponClasses || [])],
    };
    entries.push(
      makeEntry({
        id: `fuze_${id}`,
        nameRu: `Взрыватель: ${fuze.label || id}`,
        category: "artillery_ammo",
        subType: "fuze",
        subTypeRu: "Взрыватель",
        side: "both",
        source: "src/vehicle_damage_ballistics.js:FUZE_TYPES",
        specs,
        summaryRu: fuze.description || `Взрыватель: ${fuze.label}.`,
      }),
    );
  }

  // 5. Типы боевых частей
  for (const [id, wh] of Object.entries(WARHEAD_TYPES)) {
    const specs = {
      warheadId: wh.id,
    };
    if (wh.effectiveRadiusM !== undefined) specs.effectiveRadiusM = wh.effectiveRadiusM;
    entries.push(
      makeEntry({
        id: `warhead_${id.toLowerCase()}`,
        nameRu: `Боевая часть: ${wh.label || id} (${id})`,
        category: "artillery_ammo",
        subType: "warhead",
        subTypeRu: "Тип боевой части",
        side: "both",
        source: "src/vehicle_damage_ballistics.js:WARHEAD_TYPES",
        specs,
        summaryRu: wh.description || `Боевая часть ${id}.`,
      }),
    );
  }

  return entries;
}

function extractCommsItemSpecs(item) {
  const skip = new Set(["id", "name", "category", "side", "notes"]);
  const specs = {};
  for (const [k, v] of Object.entries(item)) {
    if (skip.has(k) || v === undefined) continue;
    specs[k] = typeof v === "object" && v !== null ? JSON.parse(JSON.stringify(v)) : v;
  }
  return specs;
}

function summarizeCommsItem(item, subTypeRu) {
  const parts = [subTypeRu];
  if (item.rangeKm !== undefined) parts.push(`дальность ${item.rangeKm} км`);
  if (item.vehicleRangeKm !== undefined && item.rangeKm === undefined) {
    parts.push(`дальность по технике ${item.vehicleRangeKm} км`);
  }
  if (item.tankRangeM !== undefined) parts.push(`дальность по танку ${item.tankRangeM} м`);
  if (item.enduranceMin !== undefined) parts.push(`автономность ${item.enduranceMin} мин`);
  if (item.ceilingM !== undefined) parts.push(`потолок ${item.ceilingM} м`);
  if (item.emissionPowerW !== undefined && !item.passive) parts.push(`излучение ${item.emissionPowerW} Вт`);
  if (item.passive === true) parts.push("пассивный режим");
  return `${parts.join(", ")}.`;
}

function collectIstarEwCommsUavEntries() {
  const entries = [];
  const comms = getCommsCatalog();

  for (const [groupKey, meta] of Object.entries(COMMS_SUBGROUP_META)) {
    const items = Array.isArray(comms?.[groupKey]) ? comms[groupKey] : [];
    for (const item of items) {
      if (groupKey === "uavs" && isMaleUav(item)) continue;
      const specs = extractCommsItemSpecs(item);
      entries.push(
        makeEntry({
          id: `${meta.subType}_${item.id}`,
          nameRu: item.name || item.id,
          category: "istar_ew_comms_uav",
          subType: meta.subType,
          subTypeRu: meta.subTypeRu,
          side: item.side || "both",
          source: `data/comms_ew_radar_uav.json:${groupKey}`,
          specs,
          summaryRu: summarizeCommsItem(item, meta.subTypeRu),
        }),
      );
    }
  }

  // Приборы наблюдения и оптика из fow_istar.js (исключая naked_eye)
  for (const [id, opt] of Object.entries(OPTICS_DEVICES)) {
    if (id === "naked_eye") continue;
    const specs = {
      band: opt.band,
      magnification: opt.magnification,
      maxRangeM: opt.maxRangeM,
      smokeExtinctionMult: opt.smokeExtinctionMult,
      forestExtinctionMult: opt.forestExtinctionMult,
      light: { ...(opt.light || {}) },
    };
    if (opt.aerial) specs.aerial = true;
    entries.push(
      makeEntry({
        id: `optics_${id}`,
        nameRu: `Оптика: ${opt.labelRu || id}`,
        category: "istar_ew_comms_uav",
        subType: "optics",
        subTypeRu: "Средство наблюдения / оптика",
        side: "both",
        source: "src/fow_istar.js:OPTICS_DEVICES",
        specs,
        summaryRu: `Прибор наблюдения (${opt.band}): увеличение ${opt.magnification}x, макс. дальность ${opt.maxRangeM} м.`,
      }),
    );
  }

  return entries;
}

// ---------------------------------------------------------------------------
// Публичный API каталога «ОВТ»
// ---------------------------------------------------------------------------

/**
 * Собирает живой справочник реальных ТТХ «ОВТ» из модулей и JSON-файлов движка.
 */
export function buildOvtCatalog() {
  const entries = [
    ...collectSmallArmsEntries(),
    ...collectArmorVehiclesEntries(),
    ...collectArtilleryAmmoEntries(),
    ...collectIstarEwCommsUavEntries(),
  ];

  entries.sort((a, b) => {
    const orderDiff = (OVT_CATEGORIES[a.category]?.order ?? 99) - (OVT_CATEGORIES[b.category]?.order ?? 99);
    if (orderDiff !== 0) return orderDiff;
    return a.id.localeCompare(b.id, "en");
  });

  const byCategory = {};
  for (const catId of OVT_CATEGORY_LIST) byCategory[catId] = 0;
  const bySide = { zsu: 0, rf: 0, both: 0 };

  for (const e of entries) {
    byCategory[e.category] = (byCategory[e.category] || 0) + 1;
    bySide[e.side] = (bySide[e.side] || 0) + 1;
  }

  return {
    schema: OVT_CATALOG_SCHEMA,
    version: OVT_CATALOG_VERSION,
    title: OVT_CATALOG_TITLE,
    categories: OVT_CATEGORIES,
    counts: {
      total: entries.length,
      byCategory,
      bySide,
    },
    entries,
  };
}

/**
 * Фильтрация справочника «ОВТ» по категории, стороне (zsu/rf/all) и текстовому поиску.
 * Элементы со стороной "both" соответствуют и "zsu", и "rf".
 */
export function filterOvtCatalog(catalog, query = {}) {
  const list = Array.isArray(catalog) ? catalog : catalog?.entries;
  if (!Array.isArray(list)) {
    throw new TypeError("filterOvtCatalog: ожидался объект каталога buildOvtCatalog() или массив записей");
  }

  const q = typeof query === "string" ? { text: query } : query || {};
  const category = q.category && q.category !== "all" ? String(q.category).trim() : null;
  const side = q.side && q.side !== "all" ? normalizeSide(q.side) : null;
  const subType = q.subType && q.subType !== "all" ? String(q.subType).trim().toLowerCase() : null;
  const rawText = String(q.text ?? q.search ?? "").trim().toLowerCase();
  const tokens = rawText ? rawText.split(/\s+/).filter(Boolean) : [];

  return list.filter((entry) => {
    if (category && entry.category !== category) return false;
    if (side && side !== "both") {
      if (entry.side !== side && entry.side !== "both") return false;
    }
    if (subType && String(entry.subType || "").toLowerCase() !== subType) return false;
    if (tokens.length > 0) {
      const hay = entry.searchText || buildSearchText(entry);
      for (const tok of tokens) {
        if (!hay.includes(tok)) return false;
      }
    }
    return true;
  });
}

/**
 * Поиск конкретной записи «ОВТ» по id.
 */
export function getOvtEntryById(catalog, id) {
  const list = Array.isArray(catalog) ? catalog : catalog?.entries;
  if (!Array.isArray(list)) return null;
  const targetId = String(id ?? "");
  return list.find((e) => e.id === targetId) || null;
}
