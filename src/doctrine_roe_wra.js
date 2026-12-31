// Доктрина, ROE (WCS), WRA, приоритеты целей и единый EMCON (Блок 4).
// Чистый детерминированный ES-модуль без DOM и без Math.random. Входные объекты не изменяются.

import DANGER_CLOSE_PARAMS from "../data/danger_close_params.json" with { type: "json" };
import { createRng, DeterministicRng } from "./rng.js";

export const DOCTRINE_VERSION = "1.0.0";
export const DOCTRINE_SCHEMA = "frago-mgrs-doctrine-roe-wra-v1";
export const INHERITED = "inherited";

export const DOCTRINE_LEVELS = Object.freeze(["side", "echelon", "unit"]);

export const DOCTRINE_LEVEL_RU = Object.freeze({
  default: "По умолчанию",
  side: "Сторона",
  echelon: "Рота / Взвод",
  platoon: "Взвод",
  unit: "Отделение",
});

export const ROE_MODES = Object.freeze({
  weapons_free: Object.freeze({
    id: "weapons_free",
    labelRu: "Огонь свободный",
    shortRu: "Свободный",
    descriptionRu: "Огонь по любым целям, не подтверждённым как свои (риск дружественного огня по неопознанным контактам в тумане войны)",
  }),
  weapons_tight: Object.freeze({
    id: "weapons_tight",
    labelRu: "Огонь по опознанным",
    shortRu: "По опознанным",
    descriptionRu: "Огонь только по подтверждённому противнику",
  }),
  weapons_hold: Object.freeze({
    id: "weapons_hold",
    labelRu: "Огонь запрещён",
    shortRu: "Запрещён",
    descriptionRu: "Огонь только по прямому приказу командира",
  }),
});

export const ROE_MODE_LIST = Object.freeze(Object.keys(ROE_MODES));

export const OPPORTUNITY_TARGET_MODES = Object.freeze({
  ignore: Object.freeze({
    id: "ignore",
    labelRu: "Строго держать маршрут",
    descriptionRu: "Игнорировать попутные цели на марше (кроме дистанции самообороны)",
  }),
  engage: Object.freeze({
    id: "engage",
    labelRu: "Вступать в бой с попутными целями",
    descriptionRu: "Атаковать обнаруженные на марше цели при соблюдении ROE",
  }),
});

export const OPPORTUNITY_TARGET_MODE_LIST = Object.freeze(Object.keys(OPPORTUNITY_TARGET_MODES));

export const TARGET_CLASSES = Object.freeze({
  tank: Object.freeze({ id: "tank", labelRu: "Танк" }),
  ifv_apc: Object.freeze({ id: "ifv_apc", labelRu: "БМП / БТР" }),
  truck_soft: Object.freeze({ id: "truck_soft", labelRu: "Автотехника" }),
  infantry_cover: Object.freeze({ id: "infantry_cover", labelRu: "Пехота в укрытии" }),
  radar_atgm: Object.freeze({ id: "radar_atgm", labelRu: "РЛС / ПТРК" }),
});

export const TARGET_CLASS_LIST = Object.freeze(Object.keys(TARGET_CLASSES));

export const WRA_WEAPON_TYPES = Object.freeze({
  atgm: Object.freeze({ id: "atgm", labelRu: "ПТУР" }),
  rpg: Object.freeze({ id: "rpg", labelRu: "РПГ" }),
  autocannon: Object.freeze({ id: "autocannon", labelRu: "Автопушка" }),
  small_arms: Object.freeze({ id: "small_arms", labelRu: "Стрелковое оружие" }),
  mortar: Object.freeze({ id: "mortar", labelRu: "Миномёт" }),
});

export const WRA_WEAPON_LIST = Object.freeze(Object.keys(WRA_WEAPON_TYPES));

function wraRule(allowed, maxSalvoPerTarget, maxEngageRangeM, selfDefenceRangeM) {
  return Object.freeze({
    allowed: Boolean(allowed),
    maxSalvoPerTarget: Math.max(0, Math.floor(maxSalvoPerTarget)),
    maxEngageRangeM: Math.max(0, Math.round(maxEngageRangeM)),
    selfDefenceRangeM: Math.max(0, Math.round(selfDefenceRangeM)),
  });
}

export const DEFAULT_WRA_MATRIX = Object.freeze({
  atgm: Object.freeze({
    tank: wraRule(true, 2, 2500, 300),
    ifv_apc: wraRule(true, 1, 2200, 300),
    truck_soft: wraRule(false, 1, 0, 200),
    infantry_cover: wraRule(false, 1, 0, 150),
    radar_atgm: wraRule(true, 1, 2500, 300),
  }),
  rpg: Object.freeze({
    tank: wraRule(true, 2, 300, 150),
    ifv_apc: wraRule(true, 2, 350, 150),
    truck_soft: wraRule(true, 1, 300, 150),
    infantry_cover: wraRule(true, 1, 250, 120),
    radar_atgm: wraRule(true, 1, 300, 150),
  }),
  autocannon: Object.freeze({
    tank: wraRule(false, 1, 800, 300),
    ifv_apc: wraRule(true, 2, 1500, 300),
    truck_soft: wraRule(true, 1, 1800, 300),
    infantry_cover: wraRule(true, 2, 1200, 250),
    radar_atgm: wraRule(true, 2, 1600, 300),
  }),
  small_arms: Object.freeze({
    tank: wraRule(false, 0, 0, 50),
    ifv_apc: wraRule(false, 1, 0, 80),
    truck_soft: wraRule(true, 2, 350, 150),
    infantry_cover: wraRule(true, 3, 400, 150),
    radar_atgm: wraRule(true, 2, 400, 150),
  }),
  mortar: Object.freeze({
    tank: wraRule(false, 1, 2500, 400),
    ifv_apc: wraRule(true, 2, 3000, 400),
    truck_soft: wraRule(true, 2, 3500, 400),
    infantry_cover: wraRule(true, 3, 3500, 400),
    radar_atgm: wraRule(true, 2, 3500, 400),
  }),
});

export const TARGETING_PRIORITY_PRESETS = Object.freeze({
  default: Object.freeze({
    id: "default",
    labelRu: "По умолчанию",
    weights: Object.freeze({
      tank: 80,
      ifv_apc: 75,
      radar_atgm: 85,
      infantry_cover: 60,
      truck_soft: 45,
    }),
  }),
  armor: Object.freeze({
    id: "armor",
    labelRu: "Броня",
    weights: Object.freeze({
      tank: 120,
      ifv_apc: 100,
      radar_atgm: 65,
      infantry_cover: 40,
      truck_soft: 35,
    }),
  }),
  atgm_radar: Object.freeze({
    id: "atgm_radar",
    labelRu: "ПТРК и РЛС",
    weights: Object.freeze({
      radar_atgm: 130,
      tank: 70,
      ifv_apc: 65,
      infantry_cover: 45,
      truck_soft: 35,
    }),
  }),
  infantry: Object.freeze({
    id: "infantry",
    labelRu: "Пехота",
    weights: Object.freeze({
      infantry_cover: 120,
      radar_atgm: 75,
      truck_soft: 60,
      ifv_apc: 55,
      tank: 45,
    }),
  }),
});

export const TARGETING_PRIORITY_PRESET_LIST = Object.freeze(Object.keys(TARGETING_PRIORITY_PRESETS));

export const DEFAULT_EMCON = Object.freeze({
  radio: true,
  radar: true,
  ew: false,
  radarIntermittent: false,
  intermittentPeriodTurns: 3,
  intermittentDutyOnTurns: 1,
  intermittentPhaseOffsetTurns: 0,
  breakEmconUnderFire: true,
});

export const EMCON_FIELDS = Object.freeze(Object.keys(DEFAULT_EMCON));
export const WRA_RULE_FIELDS = Object.freeze(["allowed", "maxSalvoPerTarget", "maxEngageRangeM", "selfDefenceRangeM"]);

export const DEFAULT_DOCTRINE = Object.freeze({
  roe: "weapons_tight",
  engage_ambiguous: false,
  opportunityTargets: "engage",
  targetingPriority: "default",
  wra: DEFAULT_WRA_MATRIX,
  emcon: DEFAULT_EMCON,
});

// ---------------------------------------------------------------- внутренние утилиты

function isInheritedValue(v) {
  return v === undefined || v === null || v === INHERITED;
}

function deepCloneJson(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function round2(v) {
  return Math.round(v * 100) / 100;
}

function validateScalarField(field, value) {
  if (isInheritedValue(value)) return INHERITED;
  if (field === "roe") {
    if (!ROE_MODES[value]) throw new RangeError(`Неизвестный режим ROE: ${value}`);
    return value;
  }
  if (field === "engage_ambiguous") {
    return Boolean(value);
  }
  if (field === "opportunityTargets") {
    if (!OPPORTUNITY_TARGET_MODES[value]) throw new RangeError(`Неизвестный режим попутных целей: ${value}`);
    return value;
  }
  if (field === "targetingPriority") {
    if (!TARGETING_PRIORITY_PRESETS[value]) throw new RangeError(`Неизвестный пресет приоритетов целей: ${value}`);
    return value;
  }
  return value;
}

function validateEmconField(key, value) {
  if (isInheritedValue(value)) return INHERITED;
  if (key === "radio" || key === "radar" || key === "ew" || key === "radarIntermittent" || key === "breakEmconUnderFire") {
    return Boolean(value);
  }
  if (key === "intermittentPeriodTurns") {
    const n = Math.floor(Number(value));
    if (!Number.isFinite(n) || n < 2) throw new RangeError(`intermittentPeriodTurns должен быть >= 2, получено: ${value}`);
    return n;
  }
  if (key === "intermittentDutyOnTurns") {
    const n = Math.floor(Number(value));
    if (!Number.isFinite(n) || n < 1) throw new RangeError(`intermittentDutyOnTurns должен быть >= 1, получено: ${value}`);
    return n;
  }
  if (key === "intermittentPhaseOffsetTurns") {
    const n = Math.floor(Number(value));
    if (!Number.isFinite(n) || n < 0) throw new RangeError(`intermittentPhaseOffsetTurns должен быть >= 0, получено: ${value}`);
    return n;
  }
  throw new RangeError(`Неизвестное поле EMCON: ${key}`);
}

function validateWraProp(prop, value) {
  if (isInheritedValue(value)) return INHERITED;
  if (prop === "allowed") return Boolean(value);
  if (prop === "maxSalvoPerTarget") {
    const n = Math.floor(Number(value));
    if (!Number.isFinite(n) || n < 0) throw new RangeError(`maxSalvoPerTarget должен быть >= 0, получено: ${value}`);
    return n;
  }
  if (prop === "maxEngageRangeM" || prop === "selfDefenceRangeM") {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n) || n < 0) throw new RangeError(`${prop} должен быть >= 0, получено: ${value}`);
    return n;
  }
  throw new RangeError(`Неизвестное поле WRA: ${prop}`);
}

function sanitizeEmconOverrides(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const key of EMCON_FIELDS) {
    if (key in raw && !isInheritedValue(raw[key])) {
      out[key] = validateEmconField(key, raw[key]);
    }
  }
  return out;
}

function sanitizeWraOverrides(raw) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const weapon of Object.keys(raw)) {
    const byClass = raw[weapon];
    if (!byClass || typeof byClass !== "object") continue;
    const cleanWeapon = {};
    for (const tc of Object.keys(byClass)) {
      const ruleObj = byClass[tc];
      if (!ruleObj || typeof ruleObj !== "object") continue;
      const cleanRule = {};
      for (const prop of WRA_RULE_FIELDS) {
        if (prop in ruleObj && !isInheritedValue(ruleObj[prop])) {
          cleanRule[prop] = validateWraProp(prop, ruleObj[prop]);
        }
      }
      if (Object.keys(cleanRule).length > 0) cleanWeapon[tc] = cleanRule;
    }
    if (Object.keys(cleanWeapon).length > 0) out[weapon] = cleanWeapon;
  }
  return out;
}

function extractEffectiveDoctrine(doctrineOrResolved) {
  if (!doctrineOrResolved) return resolveEffectiveDoctrine({}).effective;
  if (doctrineOrResolved.effective && typeof doctrineOrResolved.effective === "object") {
    return doctrineOrResolved.effective;
  }
  return resolveEffectiveDoctrine({ unit: doctrineOrResolved }).effective;
}

// ---------------------------------------------------------------- 1. Иерархия наследования доктрины

/**
 * Создаёт узел доктрины для уровня ("side" | "echelon" | "platoon" | "unit").
 * По умолчанию все поля имеют значение "inherited".
 */
export function createDoctrineNode(overrides = {}, level = "unit") {
  const normalizedLevel = level === "side" || level === "echelon" || level === "platoon" || level === "unit"
    ? level
    : "unit";
  const src = overrides && typeof overrides === "object" ? overrides : {};
  return {
    schema: DOCTRINE_SCHEMA,
    level: normalizedLevel,
    roe: validateScalarField("roe", src.roe),
    engage_ambiguous: validateScalarField("engage_ambiguous", src.engage_ambiguous),
    opportunityTargets: validateScalarField("opportunityTargets", src.opportunityTargets),
    targetingPriority: validateScalarField("targetingPriority", src.targetingPriority),
    wra: sanitizeWraOverrides(src.wra),
    emcon: sanitizeEmconOverrides(src.emcon),
  };
}

/**
 * Возвращает новый узел доктрины с заданным ручным переопределением.
 * Поддерживает пути: "roe", "engage_ambiguous", "opportunityTargets", "targetingPriority",
 * "emcon.<field>", "wra.<weapon>.<targetClass>", "wra.<weapon>.<targetClass>.<prop>".
 */
export function setDoctrineOverride(node, field, value) {
  const next = createDoctrineNode(node, node?.level ?? "unit");
  if (typeof field !== "string" || !field) throw new TypeError("setDoctrineOverride: field должен быть непустой строкой");

  if (field === "roe" || field === "engage_ambiguous" || field === "opportunityTargets" || field === "targetingPriority") {
    next[field] = validateScalarField(field, value);
    return next;
  }

  if (field === "emcon") {
    next.emcon = isInheritedValue(value) ? {} : sanitizeEmconOverrides(value);
    return next;
  }

  if (field.startsWith("emcon.")) {
    const key = field.slice("emcon.".length);
    if (!EMCON_FIELDS.includes(key)) throw new RangeError(`Неизвестное поле EMCON: ${key}`);
    if (isInheritedValue(value)) {
      delete next.emcon[key];
    } else {
      next.emcon[key] = validateEmconField(key, value);
    }
    return next;
  }

  if (field === "wra") {
    next.wra = isInheritedValue(value) ? {} : sanitizeWraOverrides(value);
    return next;
  }

  if (field.startsWith("wra.")) {
    const parts = field.split(".");
    if (parts.length !== 3 && parts.length !== 4) {
      throw new RangeError(`Некорректный путь WRA: ${field}`);
    }
    const [, weapon, targetClass, prop] = parts;
    if (parts.length === 3) {
      if (isInheritedValue(value)) {
        if (next.wra[weapon]) {
          delete next.wra[weapon][targetClass];
          if (Object.keys(next.wra[weapon]).length === 0) delete next.wra[weapon];
        }
      } else {
        const clean = {};
        for (const p of WRA_RULE_FIELDS) {
          if (p in value && !isInheritedValue(value[p])) clean[p] = validateWraProp(p, value[p]);
        }
        if (Object.keys(clean).length > 0) {
          next.wra[weapon] = next.wra[weapon] || {};
          next.wra[weapon][targetClass] = clean;
        }
      }
      return next;
    }
    if (!WRA_RULE_FIELDS.includes(prop)) throw new RangeError(`Неизвестное свойство WRA: ${prop}`);
    if (isInheritedValue(value)) {
      if (next.wra[weapon]?.[targetClass]) {
        delete next.wra[weapon][targetClass][prop];
        if (Object.keys(next.wra[weapon][targetClass]).length === 0) delete next.wra[weapon][targetClass];
        if (Object.keys(next.wra[weapon]).length === 0) delete next.wra[weapon];
      }
    } else {
      next.wra[weapon] = next.wra[weapon] || {};
      next.wra[weapon][targetClass] = next.wra[weapon][targetClass] || {};
      next.wra[weapon][targetClass][prop] = validateWraProp(prop, value);
    }
    return next;
  }

  throw new RangeError(`Неизвестное поле доктрины: ${field}`);
}

/** Сбрасывает переопределение поля доктрины обратно к наследованию ("inherited"). */
export function clearDoctrineOverride(node, field) {
  return setDoctrineOverride(node, field, INHERITED);
}

/**
 * Разрешает эффективную доктрину по иерархии:
 * Сторона (side) -> Рота/Взвод (echelon / platoon) -> Отделение (unit).
 * Возвращает { effective, sourceLevel, sourceLevelFlat, overrides }.
 */
export function resolveEffectiveDoctrine(hierarchy = {}) {
  const effective = deepCloneJson(DEFAULT_DOCTRINE);
  const sourceLevel = {
    roe: "default",
    engage_ambiguous: "default",
    opportunityTargets: "default",
    targetingPriority: "default",
    emcon: {},
    wra: {},
  };
  for (const key of EMCON_FIELDS) sourceLevel.emcon[key] = "default";
  for (const weapon of Object.keys(effective.wra)) {
    sourceLevel.wra[weapon] = {};
    for (const tc of Object.keys(effective.wra[weapon])) {
      sourceLevel.wra[weapon][tc] = {};
      for (const prop of WRA_RULE_FIELDS) sourceLevel.wra[weapon][tc][prop] = "default";
    }
  }

  const layers = [];
  if (Array.isArray(hierarchy)) {
    for (const item of hierarchy) {
      if (item && typeof item === "object") {
        layers.push({ level: item.level || "unit", node: item });
      }
    }
  } else if (hierarchy && typeof hierarchy === "object") {
    if (hierarchy.side) layers.push({ level: "side", node: hierarchy.side });
    if (hierarchy.echelon) layers.push({ level: "echelon", node: hierarchy.echelon });
    if (hierarchy.platoon) layers.push({ level: "platoon", node: hierarchy.platoon });
    if (hierarchy.unit) layers.push({ level: "unit", node: hierarchy.unit });
  }

  const overrides = {};
  const scalarFields = ["roe", "engage_ambiguous", "opportunityTargets", "targetingPriority"];

  for (const { level, node } of layers) {
    if (!node || typeof node !== "object") continue;
    const levelOverrides = {};

    for (const field of scalarFields) {
      if (!isInheritedValue(node[field])) {
        const val = validateScalarField(field, node[field]);
        effective[field] = val;
        sourceLevel[field] = level;
        levelOverrides[field] = val;
      }
    }

    if (node.emcon && typeof node.emcon === "object") {
      const emconOv = {};
      for (const key of EMCON_FIELDS) {
        if (key in node.emcon && !isInheritedValue(node.emcon[key])) {
          const val = validateEmconField(key, node.emcon[key]);
          effective.emcon[key] = val;
          sourceLevel.emcon[key] = level;
          emconOv[key] = val;
        }
      }
      if (Object.keys(emconOv).length > 0) levelOverrides.emcon = emconOv;
    }

    if (node.wra && typeof node.wra === "object") {
      const wraOv = {};
      for (const weapon of Object.keys(node.wra)) {
        const byClass = node.wra[weapon];
        if (!byClass || typeof byClass !== "object") continue;
        for (const tc of Object.keys(byClass)) {
          const ruleObj = byClass[tc];
          if (!ruleObj || typeof ruleObj !== "object") continue;
          if (!effective.wra[weapon]) effective.wra[weapon] = {};
          if (!effective.wra[weapon][tc]) {
            effective.wra[weapon][tc] = { allowed: false, maxSalvoPerTarget: 1, maxEngageRangeM: 0, selfDefenceRangeM: 0 };
          }
          if (!sourceLevel.wra[weapon]) sourceLevel.wra[weapon] = {};
          if (!sourceLevel.wra[weapon][tc]) {
            sourceLevel.wra[weapon][tc] = {
              allowed: "default",
              maxSalvoPerTarget: "default",
              maxEngageRangeM: "default",
              selfDefenceRangeM: "default",
            };
          }
          for (const prop of WRA_RULE_FIELDS) {
            if (prop in ruleObj && !isInheritedValue(ruleObj[prop])) {
              const val = validateWraProp(prop, ruleObj[prop]);
              effective.wra[weapon][tc][prop] = val;
              sourceLevel.wra[weapon][tc][prop] = level;
              wraOv[weapon] = wraOv[weapon] || {};
              wraOv[weapon][tc] = wraOv[weapon][tc] || {};
              wraOv[weapon][tc][prop] = val;
            }
          }
        }
      }
      if (Object.keys(wraOv).length > 0) levelOverrides.wra = wraOv;
    }

    if (Object.keys(levelOverrides).length > 0) {
      overrides[level] = levelOverrides;
    }
  }

  // Плоская карта источников для быстрого доступа по пути
  const sourceLevelFlat = {
    roe: sourceLevel.roe,
    engage_ambiguous: sourceLevel.engage_ambiguous,
    opportunityTargets: sourceLevel.opportunityTargets,
    targetingPriority: sourceLevel.targetingPriority,
  };
  for (const key of EMCON_FIELDS) {
    sourceLevelFlat[`emcon.${key}`] = sourceLevel.emcon[key];
  }
  for (const weapon of Object.keys(sourceLevel.wra)) {
    for (const tc of Object.keys(sourceLevel.wra[weapon])) {
      for (const prop of WRA_RULE_FIELDS) {
        sourceLevelFlat[`wra.${weapon}.${tc}.${prop}`] = sourceLevel.wra[weapon][tc][prop];
      }
    }
  }

  return { effective, sourceLevel, sourceLevelFlat, overrides };
}

/** Сериализация узла или иерархии доктрины в JSON-строку. */
export function serializeDoctrine(doc) {
  if (!doc || typeof doc !== "object") throw new TypeError("serializeDoctrine: ожидается объект");
  return JSON.stringify({
    schema: DOCTRINE_SCHEMA,
    version: DOCTRINE_VERSION,
    data: doc,
  });
}

/** Десериализация узла или иерархии доктрины из JSON-строки. */
export function deserializeDoctrine(json) {
  const parsed = typeof json === "string" ? JSON.parse(json) : json;
  if (!parsed || typeof parsed !== "object") throw new TypeError("deserializeDoctrine: некорректный JSON");
  if (parsed.schema === DOCTRINE_SCHEMA && parsed.data && typeof parsed.data === "object") {
    return deepCloneJson(parsed.data);
  }
  return deepCloneJson(parsed);
}

// ---------------------------------------------------------------- 2. ROE (WCS)

/**
 * Оценивает разрешение на открытие огня по контакту с учётом ROE (WCS):
 * - weapons_free: огонь по всему, что не подтверждено как своё (с явным риском дружественного огня в тумане войны);
 * - weapons_tight: только подтверждённый противник;
 * - weapons_hold: только по прямому приказу (или в непосредственной самообороне, если явно разрешено).
 */
export function canEngageByRoe(doctrine, targetContact, opts = {}) {
  const effective = extractEffectiveDoctrine(doctrine);
  const roeMode = effective.roe;
  const contact = targetContact && typeof targetContact === "object" ? targetContact : {};

  const confirmedFriendly =
    contact.confirmedFriendly === true ||
    (contact.affiliation === "friendly" && contact.ambiguous !== true && contact.unidentified !== true);

  const confirmedHostile =
    !confirmedFriendly &&
    (contact.confirmedHostile === true ||
      (contact.affiliation === "hostile" && contact.identified !== false && contact.ambiguous !== true && contact.unidentified !== true));

  const isUnidentified = !confirmedFriendly && !confirmedHostile;
  const actuallyFriendly =
    contact.trueAffiliation === "friendly" ||
    (opts.shooterSide != null && contact.trueSide != null && contact.trueSide === opts.shooterSide);

  if (confirmedFriendly) {
    return {
      allowed: false,
      roeMode,
      roeLabelRu: ROE_MODES[roeMode].labelRu,
      contactStatus: "confirmed_friendly",
      friendlyFireRisk: false,
      blueOnBlueChance: 0,
      friendlyFireOccurred: false,
      reasonRu: "Огонь запрещён: контакт подтверждён как свои подразделения",
    };
  }

  // Вспомогательный расчёт риска дружественного огня по неопознанному контакту
  const computeFfRisk = () => {
    if (!isUnidentified) return { risk: false, chance: 0, occurred: false };
    let chance;
    if (typeof contact.friendlyProbability === "number" && Number.isFinite(contact.friendlyProbability)) {
      chance = clamp(contact.friendlyProbability, 0, 1);
    } else if (actuallyFriendly) {
      chance = 0.85;
    } else {
      const base = opts.fowActive === false ? 0.1 : 0.25;
      const radiusFactor = typeof contact.uncertaintyRadiusM === "number" && contact.uncertaintyRadiusM > 100 ? 0.1 : 0;
      const visPenalty = typeof opts.visibilityFactor === "number" && opts.visibilityFactor < 0.6 ? 0.15 : 0;
      chance = clamp(base + radiusFactor + visPenalty, 0.05, 0.95);
    }
    chance = round2(chance);

    let occurred = false;
    if (actuallyFriendly) {
      occurred = true;
    } else if (contact.trueAffiliation === "hostile") {
      occurred = false;
    } else if (opts.rng instanceof DeterministicRng) {
      occurred = opts.rng.chance(chance);
    } else if (opts.seed !== undefined) {
      occurred = createRng(opts.seed).chance(chance);
    }
    return { risk: true, chance, occurred };
  };

  if (roeMode === "weapons_free") {
    if (confirmedHostile) {
      return {
        allowed: true,
        roeMode,
        roeLabelRu: ROE_MODES[roeMode].labelRu,
        contactStatus: "confirmed_hostile",
        friendlyFireRisk: false,
        blueOnBlueChance: 0,
        friendlyFireOccurred: false,
        reasonRu: "Огонь разрешён (weapons_free): цель подтверждена как противник",
      };
    }
    const ff = computeFfRisk();
    const pct = Math.round(ff.chance * 100);
    return {
      allowed: true,
      roeMode,
      roeLabelRu: ROE_MODES[roeMode].labelRu,
      contactStatus: "unidentified",
      friendlyFireRisk: true,
      blueOnBlueChance: ff.chance,
      friendlyFireOccurred: ff.occurred,
      reasonRu: `Огонь разрешён (weapons_free): стрельба по неопознанному контакту в тумане войны (риск дружественного огня: ${pct}%)`,
    };
  }

  if (roeMode === "weapons_tight") {
    if (confirmedHostile) {
      return {
        allowed: true,
        roeMode,
        roeLabelRu: ROE_MODES[roeMode].labelRu,
        contactStatus: "confirmed_hostile",
        friendlyFireRisk: false,
        blueOnBlueChance: 0,
        friendlyFireOccurred: false,
        reasonRu: "Огонь разрешён (weapons_tight): цель подтверждена как противник",
      };
    }
    return {
      allowed: false,
      roeMode,
      roeLabelRu: ROE_MODES[roeMode].labelRu,
      contactStatus: "unidentified",
      friendlyFireRisk: false,
      blueOnBlueChance: 0,
      friendlyFireOccurred: false,
      reasonRu: "Огонь запрещён (weapons_tight): контакт не подтверждён как противник",
    };
  }

  // weapons_hold
  if (opts.directOrder === true) {
    const ff = computeFfRisk();
    return {
      allowed: true,
      roeMode,
      roeLabelRu: ROE_MODES[roeMode].labelRu,
      contactStatus: confirmedHostile ? "confirmed_hostile" : "unidentified",
      friendlyFireRisk: ff.risk,
      blueOnBlueChance: ff.chance,
      friendlyFireOccurred: ff.occurred,
      reasonRu: "Огонь разрешён по прямому приказу командира (перекрытие weapons_hold)",
    };
  }

  if (opts.underImmediateAttack === true && opts.allowSelfDefence === true) {
    const ff = computeFfRisk();
    return {
      allowed: true,
      roeMode,
      roeLabelRu: ROE_MODES[roeMode].labelRu,
      contactStatus: confirmedHostile ? "confirmed_hostile" : "unidentified",
      friendlyFireRisk: ff.risk,
      blueOnBlueChance: ff.chance,
      friendlyFireOccurred: ff.occurred,
      reasonRu: "Огонь разрешён в порядке непосредственной самообороны (weapons_hold)",
    };
  }

  return {
    allowed: false,
    roeMode,
    roeLabelRu: ROE_MODES[roeMode].labelRu,
    contactStatus: confirmedHostile ? "confirmed_hostile" : "unidentified",
    friendlyFireRisk: false,
    blueOnBlueChance: 0,
    friendlyFireOccurred: false,
    reasonRu: "Огонь запрещён (weapons_hold): требуется прямой приказ командира",
  };
}

// ---------------------------------------------------------------- 3. Engage Ambiguous (артиллерия/миномёты)

/**
 * Оценивает, может ли артиллерия/миномёт вести огонь по указанной зоне цели:
 * - engage_ambiguous: true  — разрешено бить по зоне неопределённости;
 * - engage_ambiguous: false — только по подтверждённой цели.
 */
export function canFireSupportEngageZone(doctrine, targetZone, opts = {}) {
  const effective = extractEffectiveDoctrine(doctrine);
  const engageAmbiguous = Boolean(effective.engage_ambiguous);
  const zone = targetZone && typeof targetZone === "object" ? targetZone : {};

  const minSafeM = typeof zone.safetyDistanceM === "number"
    ? zone.safetyDistanceM
    : (typeof opts.minFriendlyDistanceM === "number" ? opts.minFriendlyDistanceM : DANGER_CLOSE_PARAMS.doctrineConfirmation.minFriendlyDistanceM);

  if (zone.hasFriendlyInZone === true) {
    return {
      allowed: false,
      engageAmbiguous,
      requiresConfirmation: true,
      zoneStatus: "friendly_in_zone",
      reasonRu: "Огонь артиллерии запрещён: в зоне поражения находятся свои подразделения",
    };
  }

  if (typeof zone.friendlyProximityM === "number" && zone.friendlyProximityM < minSafeM && opts.dangerCloseApproved !== true) {
    return {
      allowed: false,
      engageAmbiguous,
      requiresConfirmation: true,
      zoneStatus: "danger_close",
      reasonRu: `Огонь артиллерии запрещён: свои подразделения на дистанции ${Math.round(zone.friendlyProximityM)} м (< ${minSafeM} м безопасного удаления)`,
    };
  }

  const maxConfirmedRadiusM = typeof opts.maxConfirmedRadiusM === "number" ? opts.maxConfirmedRadiusM : 50;
  const uncertaintyRadiusM = typeof zone.uncertaintyRadiusM === "number" ? zone.uncertaintyRadiusM : 0;
  const isConfirmed =
    zone.confirmed === true &&
    zone.ambiguous !== true &&
    uncertaintyRadiusM <= maxConfirmedRadiusM;

  if (isConfirmed) {
    return {
      allowed: true,
      engageAmbiguous,
      requiresConfirmation: false,
      zoneStatus: "confirmed",
      reasonRu: "Огонь артиллерии разрешён: цель в зоне подтверждена",
    };
  }

  if (opts.directOrder === true) {
    return {
      allowed: true,
      engageAmbiguous,
      requiresConfirmation: false,
      zoneStatus: "ambiguous_direct_order",
      reasonRu: "Огонь по зоне неопределённости разрешён прямым приказом командира",
    };
  }

  if (engageAmbiguous) {
    return {
      allowed: true,
      engageAmbiguous: true,
      requiresConfirmation: false,
      zoneStatus: "ambiguous_allowed",
      reasonRu: "Огонь артиллерии разрешён (engage_ambiguous=true): разрешён удар по зоне неопределённости",
    };
  }

  return {
    allowed: false,
    engageAmbiguous: false,
    requiresConfirmation: true,
    zoneStatus: "ambiguous_blocked",
    reasonRu: "Огонь артиллерии запрещён (engage_ambiguous=false): требуется подтверждённая цель",
  };
}

// ---------------------------------------------------------------- 4. Opportunity Targets (попутные цели на марше)

/**
 * Определяет, должно ли подразделение на марше вступать в бой с попутной целью:
 * - "ignore": строго держать маршрут (кроме входа цели в дистанцию самообороны);
 * - "engage": вступать в бой с попутными целями при разрешении ROE.
 */
export function shouldEngageOpportunityTarget(doctrine, unit, contact, opts = {}) {
  const effective = extractEffectiveDoctrine(doctrine);
  const mode = effective.opportunityTargets;
  const roeResult = canEngageByRoe(effective, contact, {
    ...opts,
    shooterSide: opts.shooterSide ?? unit?.side,
  });

  if (!roeResult.allowed) {
    return {
      shouldEngage: false,
      mode,
      modeLabelRu: OPPORTUNITY_TARGET_MODES[mode].labelRu,
      selfDefenceOverride: false,
      roeResult,
      reasonRu: `Попутная цель не атакуется: ${roeResult.reasonRu}`,
    };
  }

  const distanceM = typeof opts.distanceM === "number"
    ? opts.distanceM
    : (typeof contact?.distanceM === "number" ? contact.distanceM : Infinity);
  const selfDefenceRangeM = typeof opts.selfDefenceRangeM === "number"
    ? opts.selfDefenceRangeM
    : (typeof unit?.selfDefenceRangeM === "number" ? unit.selfDefenceRangeM : 150);

  if (mode === "ignore") {
    if (Number.isFinite(distanceM) && distanceM <= selfDefenceRangeM && opts.allowSelfDefence !== false) {
      return {
        shouldEngage: true,
        mode,
        modeLabelRu: OPPORTUNITY_TARGET_MODES[mode].labelRu,
        selfDefenceOverride: true,
        roeResult,
        reasonRu: `Самооборона на марше: цель на дистанции ${Math.round(distanceM)} м (<= ${selfDefenceRangeM} м) перекрывает режим «Строго держать маршрут»`,
      };
    }
    return {
      shouldEngage: false,
      mode,
      modeLabelRu: OPPORTUNITY_TARGET_MODES[mode].labelRu,
      selfDefenceOverride: false,
      roeResult,
      reasonRu: "Режим «Строго держать маршрут»: попутная цель игнорируется",
    };
  }

  return {
    shouldEngage: true,
    mode,
    modeLabelRu: OPPORTUNITY_TARGET_MODES[mode].labelRu,
    selfDefenceOverride: false,
    roeResult,
    reasonRu: "Режим «Вступать в бой с попутными целями»: подразделение вступает в бой",
  };
}

// ---------------------------------------------------------------- 5. Компактный наземный WRA

/**
 * Оценивает применение оружия/боеприпаса по классу цели и дистанции с учётом матрицы WRA,
 * лимита залпа на одну цель (maxSalvoPerTarget), предельной дальности открытия огня (maxEngageRangeM)
 * и дистанции самообороны (selfDefenceRangeM).
 */
export function evaluateWra(doctrine, weapon, targetClass, distanceM, opts = {}) {
  const effective = extractEffectiveDoctrine(doctrine);
  const weaponObj = typeof weapon === "string" ? { type: weapon } : (weapon && typeof weapon === "object" ? weapon : {});
  const weaponType = weaponObj.type || "small_arms";
  const weaponLabelRu = WRA_WEAPON_TYPES[weaponType]?.labelRu ?? weaponType;

  if (!TARGET_CLASSES[targetClass]) {
    throw new RangeError(`Неизвестный класс цели WRA: ${targetClass}`);
  }
  const targetLabelRu = TARGET_CLASSES[targetClass].labelRu;

  const dist = Number(distanceM);
  if (!Number.isFinite(dist) || dist < 0) {
    throw new RangeError(`Некорректная дистанция WRA: ${distanceM}`);
  }

  const rule = effective.wra?.[weaponType]?.[targetClass] ?? {
    allowed: false,
    maxSalvoPerTarget: 0,
    maxEngageRangeM: 0,
    selfDefenceRangeM: 0,
  };

  const weaponMaxRangeM = typeof opts.weaponMaxRangeM === "number"
    ? opts.weaponMaxRangeM
    : (typeof weaponObj.maxRangeM === "number" ? weaponObj.maxRangeM : Infinity);
  const weaponMinRangeM = typeof opts.weaponMinRangeM === "number"
    ? opts.weaponMinRangeM
    : (typeof weaponObj.minRangeM === "number" ? weaponObj.minRangeM : 0);
  const ammoAvailable = typeof opts.ammoAvailable === "number"
    ? Math.max(0, Math.floor(opts.ammoAvailable))
    : (typeof weaponObj.ammoAvailable === "number" ? Math.max(0, Math.floor(weaponObj.ammoAvailable)) : Infinity);
  const requestedSalvo = typeof opts.requestedSalvo === "number"
    ? Math.max(1, Math.floor(opts.requestedSalvo))
    : (typeof weaponObj.requestedSalvo === "number" ? Math.max(1, Math.floor(weaponObj.requestedSalvo)) : Math.max(1, rule.maxSalvoPerTarget));

  const effectiveMaxRangeM = Math.min(rule.maxEngageRangeM, weaponMaxRangeM);

  if (ammoAvailable <= 0) {
    return {
      allowed: false,
      weaponType,
      targetClass,
      distanceM: dist,
      recommendedSalvo: 0,
      maxSalvoPerTarget: rule.maxSalvoPerTarget,
      salvoCapped: false,
      effectiveMaxRangeM,
      selfDefenceRangeM: rule.selfDefenceRangeM,
      selfDefenceOverride: false,
      reasonRu: `Боекомплект исчерпан: невозможно применить «${weaponLabelRu}»`,
    };
  }

  if (dist < weaponMinRangeM) {
    return {
      allowed: false,
      weaponType,
      targetClass,
      distanceM: dist,
      recommendedSalvo: 0,
      maxSalvoPerTarget: rule.maxSalvoPerTarget,
      salvoCapped: false,
      effectiveMaxRangeM,
      selfDefenceRangeM: rule.selfDefenceRangeM,
      selfDefenceOverride: false,
      reasonRu: `Дистанция ${Math.round(dist)} м меньше минимальной дальности «${weaponLabelRu}» (${weaponMinRangeM} м)`,
    };
  }

  if (dist > weaponMaxRangeM) {
    return {
      allowed: false,
      weaponType,
      targetClass,
      distanceM: dist,
      recommendedSalvo: 0,
      maxSalvoPerTarget: rule.maxSalvoPerTarget,
      salvoCapped: false,
      effectiveMaxRangeM,
      selfDefenceRangeM: rule.selfDefenceRangeM,
      selfDefenceOverride: false,
      reasonRu: `Дистанция ${Math.round(dist)} м превышает техническую дальность «${weaponLabelRu}» (${weaponMaxRangeM} м)`,
    };
  }

  const normalAllowed = rule.allowed && rule.maxSalvoPerTarget > 0 && dist <= effectiveMaxRangeM;
  if (normalAllowed) {
    const salvoCap = rule.maxSalvoPerTarget;
    const recommendedSalvo = Math.min(requestedSalvo, salvoCap, ammoAvailable);
    const salvoCapped = requestedSalvo > salvoCap;
    const reasonRu = salvoCapped
      ? `WRA разрешает «${weaponLabelRu}» по цели «${targetLabelRu}», но ограничивает залп до ${salvoCap} выстр. (запрошено ${requestedSalvo})`
      : `WRA разрешает «${weaponLabelRu}» по цели «${targetLabelRu}» (залп: ${recommendedSalvo}, дальность ${Math.round(dist)}/${effectiveMaxRangeM} м)`;
    return {
      allowed: true,
      weaponType,
      targetClass,
      distanceM: dist,
      recommendedSalvo,
      maxSalvoPerTarget: salvoCap,
      salvoCapped,
      effectiveMaxRangeM,
      selfDefenceRangeM: rule.selfDefenceRangeM,
      selfDefenceOverride: false,
      reasonRu,
    };
  }

  // Проверка дистанции самообороны
  const inSelfDefence =
    opts.allowSelfDefence !== false &&
    rule.selfDefenceRangeM > 0 &&
    dist <= rule.selfDefenceRangeM;

  if (inSelfDefence) {
    const salvoCap = Math.max(1, rule.maxSalvoPerTarget);
    const recommendedSalvo = Math.min(requestedSalvo, salvoCap, ammoAvailable);
    const salvoCapped = requestedSalvo > salvoCap;
    return {
      allowed: true,
      weaponType,
      targetClass,
      distanceM: dist,
      recommendedSalvo,
      maxSalvoPerTarget: salvoCap,
      salvoCapped,
      effectiveMaxRangeM,
      selfDefenceRangeM: rule.selfDefenceRangeM,
      selfDefenceOverride: true,
      reasonRu: `Самооборона WRA: цель «${targetLabelRu}» на дистанции ${Math.round(dist)} м (<= ${rule.selfDefenceRangeM} м) перекрывает ограничение WRA для «${weaponLabelRu}»`,
    };
  }

  const blockReason = !rule.allowed || rule.maxSalvoPerTarget === 0
    ? `WRA запрещает расходовать «${weaponLabelRu}» по классу цели «${targetLabelRu}»`
    : `Дистанция ${Math.round(dist)} м превышает предел открытия огня WRA (${effectiveMaxRangeM} м) для «${weaponLabelRu}»`;

  return {
    allowed: false,
    weaponType,
    targetClass,
    distanceM: dist,
    recommendedSalvo: 0,
    maxSalvoPerTarget: rule.maxSalvoPerTarget,
    salvoCapped: false,
    effectiveMaxRangeM,
    selfDefenceRangeM: rule.selfDefenceRangeM,
    selfDefenceOverride: false,
    reasonRu: blockReason,
  };
}

// ---------------------------------------------------------------- 6. Пресеты приоритетов целей

/**
 * Рассчитывает детерминированный балл приоритета цели по выбранному пресету доктрины:
 * "default" («По умолчанию»), "armor" («Броня»), "atgm_radar" («ПТРК и РЛС»), "infantry" («Пехота»).
 */
export function scoreTargetPriority(doctrine, target, opts = {}) {
  const effective = extractEffectiveDoctrine(doctrine);
  const presetId = TARGETING_PRIORITY_PRESETS[opts.presetId] ? opts.presetId : effective.targetingPriority;
  const preset = TARGETING_PRIORITY_PRESETS[presetId] ?? TARGETING_PRIORITY_PRESETS.default;

  const t = target && typeof target === "object" ? target : {};
  const isUnknown = t.targetClass === "unknown" || (t.targetClass === undefined && t.class === "unknown");
  const targetClass = isUnknown
    ? "unknown"
    : (TARGET_CLASSES[t.targetClass] ? t.targetClass : (TARGET_CLASSES[t.class] ? t.class : "infantry_cover"));

  const presetWeights = Object.values(preset.weights).filter((w) => typeof w === "number");
  const neutralWeight = presetWeights.length
    ? round2(presetWeights.reduce((a, b) => a + b, 0) / presetWeights.length)
    : 50;
  const baseWeight = isUnknown ? neutralWeight : (preset.weights[targetClass] ?? 50);
  const distanceM = typeof t.distanceM === "number" && Number.isFinite(t.distanceM) ? Math.max(0, t.distanceM) : 1000;
  const distanceBonus = round2(clamp(25 - distanceM / 100, 0, 25));

  let threatBonus = 0;
  if (t.isFiring === true || t.targetingUs === true) threatBonus += 15;
  if (t.isEmitting === true) threatBonus += presetId === "atgm_radar" ? 20 : 10;

  let exposureBonus = 0;
  if (t.inCover === false) exposureBonus += 8;
  if (t.ambiguous === true) exposureBonus -= 5;

  const score = round2(baseWeight + distanceBonus + threatBonus + exposureBonus);

  return {
    score,
    presetId: preset.id,
    presetLabelRu: preset.labelRu,
    targetClass,
    targetClassLabelRu: isUnknown ? "Неопознанная цель" : TARGET_CLASSES[targetClass].labelRu,
    breakdown: {
      baseWeight,
      distanceBonus,
      threatBonus,
      exposureBonus,
    },
    reasonRu: `Пресет «${preset.labelRu}»: цель «${isUnknown ? "Неопознанная цель" : TARGET_CLASSES[targetClass].labelRu}» получила приоритет ${score}`,
  };
}

/** Детерминированно сортирует массив целей по убыванию приоритета. */
export function rankTargetsByPriority(doctrine, targets, opts = {}) {
  if (!Array.isArray(targets)) return [];
  const scored = targets.map((target, index) => ({
    target,
    index,
    evaluation: scoreTargetPriority(doctrine, target, opts),
  }));

  scored.sort((a, b) => {
    if (b.evaluation.score !== a.evaluation.score) return b.evaluation.score - a.evaluation.score;
    const distA = typeof a.target?.distanceM === "number" ? a.target.distanceM : Infinity;
    const distB = typeof b.target?.distanceM === "number" ? b.target.distanceM : Infinity;
    if (distA !== distB) return distA - distB;
    const idA = String(a.target?.id ?? a.index);
    const idB = String(b.target?.id ?? b.index);
    return idA < idB ? -1 : (idA > idB ? 1 : a.index - b.index);
  });

  return scored.map(({ target, evaluation }) => ({
    target,
    ...evaluation,
  }));
}

// ---------------------------------------------------------------- 7. Единый EMCON

/**
 * Оценивает состояние излучателей (радио, РЛС, РЭБ) на конкретном ходу:
 * - раздельные тумблеры radio / radar / ew;
 * - детерминированный прерывистый режим «мерцания» РЛС (radarIntermittent, period, dutyOn);
 * - авто-снятие EMCON под огнём (breakEmconUnderFire + underFire=true).
 */
export function evaluateEmcon(doctrine, opts = {}) {
  const effective = extractEffectiveDoctrine(doctrine);
  const emcon = effective.emcon;
  const turn = Math.max(1, Math.floor(Number.isFinite(Number(opts.turn)) ? Number(opts.turn) : 1));
  const underFire = opts.underFire === true;

  let radioActive = Boolean(emcon.radio);
  const ewActive = Boolean(emcon.ew);
  let radarActive = false;
  let radarMode = "off";
  let intermittentCyclePhase = null;
  let intermittentDutyRatio = 0;

  if (emcon.radar) {
    if (emcon.radarIntermittent) {
      const period = Math.max(2, Math.floor(emcon.intermittentPeriodTurns || 3));
      const dutyOn = clamp(Math.floor(emcon.intermittentDutyOnTurns || 1), 1, period - 1);
      const offset = Math.max(0, Math.floor(emcon.intermittentPhaseOffsetTurns || 0));
      intermittentCyclePhase = (turn - 1 + offset) % period;
      radarActive = intermittentCyclePhase < dutyOn;
      radarMode = radarActive ? "intermittent_on" : "intermittent_off";
      intermittentDutyRatio = round2(dutyOn / period);
    } else {
      radarActive = true;
      radarMode = "continuous";
      intermittentDutyRatio = 1;
    }
  }

  let emconBroken = false;
  let emconBrokenReasonRu = null;

  if (underFire && emcon.breakEmconUnderFire) {
    radioActive = true;
    radarActive = true;
    radarMode = "emergency_on";
    emconBroken = true;
    emconBrokenReasonRu = "Авто-снятие EMCON под огнём: выход в эфир и включение РЛС";
  }

  const activeEmitters = [];
  if (radioActive) activeEmitters.push("radio");
  if (radarActive) activeEmitters.push("radar");
  if (ewActive) activeEmitters.push("ew");

  const rtrRaw = (radioActive ? 0.25 : 0) + (radarActive ? 0.65 : 0) + (ewActive ? 0.8 : 0);
  const rtrDetectabilityFactor = round2(clamp(rtrRaw, 0, 1.5));

  let emissionProfile = "silent";
  let emissionProfileRu = "Радиомолчание";
  if (rtrDetectabilityFactor >= 0.9) {
    emissionProfile = "high";
    emissionProfileRu = "Высокое излучение";
  } else if (rtrDetectabilityFactor >= 0.5) {
    emissionProfile = "moderate";
    emissionProfileRu = "Умеренное излучение";
  } else if (rtrDetectabilityFactor > 0) {
    emissionProfile = "low";
    emissionProfileRu = "Низкое излучение";
  }

  let reasonRu;
  if (emconBroken) {
    reasonRu = emconBrokenReasonRu;
  } else if (activeEmitters.length === 0) {
    reasonRu = radarMode === "intermittent_off"
      ? `EMCON: радиомолчание (РЛС в паузе мерцания на ходу ${turn})`
      : "EMCON: полное радиомолчание (все излучатели выключены)";
  } else if (radarMode === "intermittent_on") {
    reasonRu = `EMCON: режим мерцания РЛС — импульс излучения на ходу ${turn} (активны: ${activeEmitters.join(", ")})`;
  } else if (radarMode === "intermittent_off") {
    reasonRu = `EMCON: режим мерцания РЛС — пауза на ходу ${turn} (активны: ${activeEmitters.join(", ")})`;
  } else {
    reasonRu = `EMCON: активные излучатели — ${activeEmitters.join(", ")} (${emissionProfileRu})`;
  }

  return {
    turn,
    radioActive,
    radarActive,
    ewActive,
    radarMode,
    intermittentCyclePhase,
    intermittentDutyRatio,
    emconBroken,
    emconBrokenReasonRu,
    emconSilent: activeEmitters.length === 0,
    activeEmitters,
    rtrDetectabilityFactor,
    emissionProfile,
    emissionProfileRu,
    reasonRu,
  };
}
