// Векторный рендерер тактических знаков NATO APP-6D / MIL-STD-2525D
// (знаковая система ЗСУ, наказ № 140 від 11.09.2020; в задании встречается обозначение «Наказ №40»).
// Боец и отдельная техника/вооружение отображаются в прозрачном круге цвета принадлежности
// (ЗСУ — синий, РФ — красный, без заливки фона, с тонким белым ореолом только под штрихами).
// Подразделения — в канонических рамках APP-6D (прямоугольник 1,5:1 / ромб / квадрат / четырёхлистник)
// с эшелонами и древком штаба. Тактические задачи/действия и маршрут — векторные знаки APP-6D.
import { readFileSync } from "node:fs";

const SYMBOLS = JSON.parse(readFileSync(new URL("../data/nato_weapon_symbols.json", import.meta.url), "utf8"));
const PROFILES = JSON.parse(readFileSync(new URL("../data/physical_profiles.json", import.meta.url), "utf8"));

/** Обозначение стандарта, совместимое с physics_model.js и soldier_model.js. */
export const STANDARD = "NATO_APP6_T40";

const AFFILIATION_TABLE = Object.freeze({
  pending: { identity: "0", frame: "unknown", dashed: true, fill: "#FFFF80", stroke: "#8A8A00", ink: "#B45309" },
  unknown: { identity: "1", frame: "unknown", dashed: false, fill: "#FFFF80", stroke: "#8A8A00", ink: "#B45309" },
  assumed_friendly: { identity: "2", frame: "friendly", dashed: true, fill: "#80E0FF", stroke: "#005599", ink: "#0055CC" },
  friendly: { identity: "3", frame: "friendly", dashed: false, fill: "#80E0FF", stroke: "#005599", ink: "#0055CC" },
  neutral: { identity: "4", frame: "neutral", dashed: false, fill: "#AAFFAA", stroke: "#007A00", ink: "#15803D" },
  suspect: { identity: "5", frame: "hostile", dashed: true, fill: "#FF8080", stroke: "#990000", ink: "#CC1111" },
  hostile: { identity: "6", frame: "hostile", dashed: false, fill: "#FF8080", stroke: "#990000", ink: "#CC1111" },
});

export const AFFILIATIONS = Object.freeze(Object.keys(AFFILIATION_TABLE));
export const AFFILIATION_CODES = Object.freeze(Object.fromEntries(
  Object.entries(AFFILIATION_TABLE).map(([k, v]) => [k, v.identity]),
));
export const STATUS_CODES = Object.freeze({
  present: "0", planned: "1", fully_capable: "2", damaged: "3", destroyed: "4", full_to_capacity: "5",
});
export const MOBILITY_CODES = Object.freeze({
  "00": "none", "31": "wheeled_limited", "32": "wheeled_cross_country", "33": "tracked",
  "34": "wheeled_and_tracked", "35": "towed", "36": "rail", "37": "pack_animals",
});
export const SIDE_AFFILIATIONS = Object.freeze({ zsu: "friendly", rf: "hostile" });

/**
 * Оттенки знаков. "dark_blue" — второй оттенок синего для режима «Полигон», где обе стороны — ЗСУ:
 * рамка всегда дружественная; у подразделений заливка темнее обычной #80E0FF,
 * у отдельного оружия и отдельной техники прозрачный круг сохраняется (fill="none"),
 * а контур и значок рисуются синим темнее обычного #0055CC.
 */
export const SYMBOL_TONE_DARK_BLUE = "dark_blue";
export const SYMBOL_TONES = Object.freeze([SYMBOL_TONE_DARK_BLUE]);
export const DARK_BLUE_TONE_COLORS = Object.freeze({
  unitFill: "#4FB3E8",
  circleInk: "#003A8C",
});

/**
 * Определяет оттенок знака: явно переданный opts.symbolTone имеет приоритет над obj.symbolTone.
 * Значение opts.symbolTone === undefined считается непереданным. Неизвестные оттенки дают null
 * (обычная отрисовка) без исключений.
 * @returns {"dark_blue"|null}
 */
export function resolveSymbolTone(obj, opts = {}) {
  opts = opts ?? {};
  let raw;
  if (opts && typeof opts === "object" && opts.symbolTone !== undefined) raw = opts.symbolTone;
  else if (obj && typeof obj === "object") raw = obj.symbolTone;
  return raw === SYMBOL_TONE_DARK_BLUE ? SYMBOL_TONE_DARK_BLUE : null;
}

/** Стиль дружественной стороны с затемнённой заливкой подразделения. */
function darkBlueUnitStyle() {
  return { ...AFFILIATION_TABLE.friendly, fill: DARK_BLUE_TONE_COLORS.unitFill };
}

/** Стиль дружественной стороны с затемнённым контуром/значком прозрачного круга. */
function darkBlueCircleStyle() {
  return { ...AFFILIATION_TABLE.friendly, ink: DARK_BLUE_TONE_COLORS.circleInk };
}

/** Эшелоны подразделений (поле B, табл. 8): код амплификатора SIDC, знак и подпись. */
export const ECHELON_CODES = Object.freeze(Object.fromEntries(
  Object.entries(SYMBOLS.echelons ?? {}).map(([k, v]) => [k, Object.freeze({ ...v })]),
));

/** Классы подразделений: значок рода войск и код сущности набора символов 10. */
export const UNIT_CLASSES = Object.freeze(Object.fromEntries(
  Object.entries(SYMBOLS.unitClasses ?? {}).map(([k, v]) => [k, Object.freeze({ ...v })]),
));

/** Тактические задачи / действия и маршруты (APP-6D Control Measures / Tactical Mission Tasks). */
export const ACTION_CLASSES = Object.freeze(Object.fromEntries(
  Object.entries(SYMBOLS.actionClasses ?? {}).map(([k, v]) => [k, Object.freeze({ ...v })]),
));

const INK = "#000000";
const HALO = "#FFFFFF";
const HALO_OPACITY = "0.9";
const FRAME_W = 2.2;
const FRAME_HALO_W = 5.0;
const CIRCLE_W = 2.3;
const CIRCLE_HALO_W = 4.8;
const ICON_W = 2.6;
const ICON_HALO_W = 5.0;
const UNIT_ICON_W = 2.3;
const ACTION_W = 3.0;
const ACTION_HALO_W = 5.6;

function assertString(v, name) {
  if (typeof v !== "string" || v.length === 0) throw new TypeError(name + " must be a non-empty string");
}

function digits(v, n, name) {
  const s = typeof v === "number" ? String(v).padStart(n, "0") : v;
  if (typeof s !== "string" || s.length !== n || !/^[0-9]+$/.test(s)) throw new RangeError(name + " must be " + n + " digits");
  return s;
}

function affiliationFromIdentity(d) {
  for (const [k, v] of Object.entries(AFFILIATION_TABLE)) if (v.identity === d) return k;
  return null;
}

/** Нормализует принадлежность: имя, сторону (zsu/rf) или цифру standard identity. */
export function normalizeAffiliation(value, fallback = "friendly") {
  if (value === undefined || value === null || value === "") return fallback;
  const v = String(value).toLowerCase();
  if (Object.prototype.hasOwnProperty.call(AFFILIATION_TABLE, v)) return v;
  if (Object.prototype.hasOwnProperty.call(SIDE_AFFILIATIONS, v)) return SIDE_AFFILIATIONS[v];
  if (/^[0-6]$/.test(v)) return affiliationFromIdentity(v);
  const aliases = { friend: "friendly", blue: "friendly", enemy: "hostile", red: "hostile", hostile_faker: "hostile", neutral_green: "neutral" };
  if (aliases[v]) return aliases[v];
  throw new RangeError("Unknown affiliation: " + String(value));
}

function statusDigit(status) {
  const s = status ?? "present";
  if (typeof s === "string" && Object.prototype.hasOwnProperty.call(STATUS_CODES, s)) return STATUS_CODES[s];
  if ((typeof s === "string" || typeof s === "number") && /^[0-5]$/.test(String(s))) return String(s);
  throw new RangeError("Unknown status: " + String(status));
}

/**
 * Собирает 20-значный SIDC APP-6D.
 * parts: { version = "10", context = "0", affiliation = "friendly", symbolSet = "15", status = "present",
 *          hqTfDummy = "0", mobilityCode | amplifier = "00", entityCode, modifier1 = "00", modifier2 = "00" }
 */
export function buildSidc(parts = {}) {
  if (!parts || typeof parts !== "object") throw new TypeError("parts must be an object");
  const version = digits(parts.version ?? "10", 2, "version");
  const context = digits(parts.context ?? "0", 1, "context");
  if (!["0", "1", "2"].includes(context)) throw new RangeError("context must be 0, 1 or 2");
  const identity = AFFILIATION_CODES[normalizeAffiliation(parts.affiliation ?? "friendly")];
  const symbolSet = digits(parts.symbolSet ?? "15", 2, "symbolSet");
  const status = statusDigit(parts.status);
  const hq = digits(parts.hqTfDummy ?? "0", 1, "hqTfDummy");
  const amplifier = digits(parts.mobilityCode ?? parts.amplifier ?? "00", 2, "mobilityCode");
  assertString(parts.entityCode, "entityCode");
  const entity = digits(parts.entityCode, 6, "entityCode");
  const m1 = digits(parts.modifier1 ?? "00", 2, "modifier1");
  const m2 = digits(parts.modifier2 ?? "00", 2, "modifier2");
  return version + context + identity + symbolSet + status + hq + amplifier + entity + m1 + m2;
}

/** Разбирает 20-значный SIDC APP-6D. */
export function parseSidc(sidc) {
  if (typeof sidc !== "string") throw new TypeError("sidc must be a string");
  if (!/^[0-9]{20}$/.test(sidc)) throw new RangeError("sidc must be exactly 20 digits");
  if (Number(sidc[2]) > 2) throw new RangeError("Invalid context digit: " + sidc[2]);
  if (Number(sidc[3]) > 6) throw new RangeError("Invalid standard identity digit: " + sidc[3]);
  const statusName = Object.keys(STATUS_CODES).find((k) => STATUS_CODES[k] === sidc[6]) ?? null;
  return {
    version: sidc.slice(0, 2),
    context: sidc[2],
    standardIdentity: sidc[3],
    affiliation: affiliationFromIdentity(sidc[3]),
    symbolSet: sidc.slice(4, 6),
    status: sidc[6],
    statusName,
    hqTfDummy: sidc[7],
    amplifier: sidc.slice(8, 10),
    mobilityCode: sidc.slice(8, 10),
    entityCode: sidc.slice(10, 16),
    modifier1: sidc.slice(16, 18),
    modifier2: sidc.slice(18, 20),
  };
}

function clone(v) { return JSON.parse(JSON.stringify(v)); }

function weaponClassEntry(weaponClass) {
  const c = SYMBOLS.weaponClasses[weaponClass];
  if (!c) throw new RangeError("Unknown weaponClass: " + String(weaponClass));
  return c;
}

function symbolFromWeaponClass(weaponClass, affiliation, extra = {}) {
  const c = weaponClassEntry(weaponClass);
  const w = extra.weaponId ? SYMBOLS.weapons[extra.weaponId] : null;
  const sidc = buildSidc({ affiliation, symbolSet: c.symbolSet, entityCode: c.entityCode, mobilityCode: "00", status: extra.status });
  return {
    standard: STANDARD,
    kind: "weapon",
    symbolId: c.symbolId,
    symbolKey: c.symbolKey,
    weaponClass,
    ...(extra.weaponId ? { weaponId: extra.weaponId } : {}),
    labelRu: extra.labelRu ?? (w ? (w.displayLabelRu ?? w.labelRu) : c.labelRu),
    classLabelRu: c.labelRu,
    legacyWeaponIcon: c.legacyWeaponIcon,
    sidc,
    sidcEquipment: sidc,
    legacySidcEquipment: c.legacySidcEquipment ?? c.sidcEquipment,
    sidcStatus: c.sidcStatus,
    affiliation,
    symbolSet: c.symbolSet,
    entityCode: c.entityCode,
    mobilityCode: "00",
    sizeClass: extra.sizeClass ?? (w ? w.sizeClass : c.sizeClass) ?? null,
    caliberMm: extra.caliberMm ?? (w ? w.caliberMm : c.caliberMm) ?? null,
    geometrySpec: clone(c.geometrySpec),
    geometry: clone(c.geometry ?? { viewBox: "0 0 64 64", primitives: c.geometrySpec.primitives ?? [] }),
  };
}

/**
 * Знак оружия. ref: weaponId ("pkm"), класс ("mmg"), либо объект
 * { weaponId } | { currentWeapon } | { primaryWeapon } | { weaponClass } | { mapSymbol }.
 * opts: { affiliation | side, status, sizeClass, caliberMm }
 */
export function resolveWeaponSymbol(ref, opts = {}) {
  opts = opts ?? {};
  let affiliation = opts.affiliation ?? opts.side;
  let weaponId = null;
  let weaponClass = null;
  if (typeof ref === "string") {
    if (SYMBOLS.weapons[ref]) weaponId = ref;
    else if (SYMBOLS.weaponClasses[ref]) weaponClass = ref;
    else throw new RangeError("Unknown weapon reference: " + ref);
  } else if (ref && typeof ref === "object") {
    affiliation = affiliation ?? ref.affiliation ?? ref.side;
    const cand = weaponIdFromObject(ref);
    if (cand) weaponId = cand;
    else if (typeof ref.weaponClass === "string") weaponClass = ref.weaponClass;
    else throw new RangeError("Cannot resolve weapon from object");
  } else {
    throw new TypeError("weapon reference must be a string or object");
  }
  if (weaponId) {
    const w = SYMBOLS.weapons[weaponId];
    if (!w) throw new RangeError("Unknown weaponId: " + weaponId);
    weaponClass = w.weaponClass;
  }
  return symbolFromWeaponClass(weaponClass, normalizeAffiliation(affiliation), {
    weaponId, status: opts.status, sizeClass: opts.sizeClass, caliberMm: opts.caliberMm,
  });
}

function weaponIdFromObject(o) {
  const pick = (v) => {
    if (typeof v === "string" && v) return v;
    if (v && typeof v === "object" && typeof v.weaponId === "string") return v.weaponId;
    return null;
  };
  return pick(o.currentWeapon) ?? pick(o.weaponId)
    ?? (o.equipment ? pick(o.equipment.currentWeapon) ?? pick(o.equipment.primaryWeapon) : null)
    ?? pick(o.primaryWeapon)
    ?? (o.mapSymbol ? pick(o.mapSymbol.weaponId) : null)
    ?? (o.physics && o.physics.mapSymbol ? pick(o.physics.mapSymbol.weaponId) : null);
}

function equipmentClassOf(ref) {
  if (typeof ref !== "string" || !ref) return null;
  if (Object.prototype.hasOwnProperty.call(SYMBOLS.equipmentClasses, ref)) return { equipmentClass: ref };
  const alias = SYMBOLS.profileAliases ? SYMBOLS.profileAliases[ref] : null;
  if (alias) return { ...alias, profileId: ref };
  const p = PROFILES.profiles[ref];
  if (p) {
    const key = p.symbolKey ?? p.vehicleClass;
    if (key && SYMBOLS.equipmentClasses[key]) return { target: "equipmentClass", key, profileId: ref };
    if (key && SYMBOLS.weaponClasses[key]) return { target: "weaponClass", key, profileId: ref };
  }
  for (const [k, c] of Object.entries(SYMBOLS.equipmentClasses)) {
    if (c.symbolId === ref) return { equipmentClass: k };
  }
  return null;
}

/**
 * Знак техники / тяжёлого вооружения. ref: класс (ifv, apc, mbt, howitzer, gun, sp_howitzer, mortar, trench, truck),
 * profileId (bmp2, btr80, t72b, d30, trench, ural_4320; также bmp_2, btr_80, t_72b, ural4320) или объект с полями
 * vehicleClass, equipmentClass, profileId, symbolKey, mapSymbol.
 * opts: { affiliation | side, status, mobilityCode }
 */
export function resolveEquipmentSymbol(ref, opts = {}) {
  opts = opts ?? {};
  let affiliation = opts.affiliation ?? opts.side;
  let found = null;
  let profileId = null;
  if (typeof ref === "string") {
    found = equipmentClassOf(ref);
    if (!found) throw new RangeError("Unknown equipment reference: " + ref);
  } else if (ref && typeof ref === "object") {
    affiliation = affiliation ?? ref.affiliation ?? ref.side;
    const cands = [ref.equipmentClass, ref.vehicleClass, ref.profileId, ref.symbolKey,
      ref.mapSymbol && ref.mapSymbol.symbolKey, ref.mapSymbol && ref.mapSymbol.symbolId];
    for (const c of cands) {
      if (typeof c !== "string") continue;
      const f = equipmentClassOf(c);
      if (f) { found = f; break; }
    }
    if (!found) throw new RangeError("Cannot resolve equipment from object");
    if (typeof ref.profileId === "string") profileId = ref.profileId;
  } else {
    throw new TypeError("equipment reference must be a string or object");
  }
  if (found.profileId) profileId = found.profileId;
  const aliasInfo = profileId && SYMBOLS.profileAliases ? SYMBOLS.profileAliases[profileId] : null;
  if (found.target === "weaponClass") {
    const sym = symbolFromWeaponClass(found.key, normalizeAffiliation(affiliation), { status: opts.status });
    return profileId ? { ...sym, profileId } : sym;
  }
  const equipmentClass = found.equipmentClass ?? found.key;
  const c = SYMBOLS.equipmentClasses[equipmentClass];
  const aff = normalizeAffiliation(affiliation);
  const mobilityCode = opts.mobilityCode ?? c.mobilityCode ?? "00";
  const sidc = buildSidc({ affiliation: aff, symbolSet: c.symbolSet, entityCode: c.entityCode, mobilityCode, status: opts.status });
  const out = {
    standard: STANDARD,
    kind: c.symbolSet === "25" ? "control_measure" : "equipment",
    equipmentClass,
    symbolId: c.symbolId,
    symbolKey: c.symbolKey,
    labelRu: c.labelRu,
    sidc,
    sidcEquipment: sidc,
    legacySidcEquipment: c.legacySidcEquipment ?? c.sidcEquipment,
    sidcStatus: c.sidcStatus,
    affiliation: aff,
    symbolSet: c.symbolSet,
    entityCode: c.entityCode,
    mobilityCode,
    sizeClass: (aliasInfo && aliasInfo.sizeClass) ?? c.sizeClass ?? null,
    caliberMm: (aliasInfo && aliasInfo.caliberMm) ?? c.caliberMm ?? null,
    geometrySpec: clone(c.geometrySpec),
    geometry: clone(c.geometry ?? { viewBox: "0 0 64 64", primitives: c.geometrySpec.primitives ?? [] }),
  };
  if (profileId) out.profileId = profileId;
  return out;
}

// ---------- Подразделения ----------

function unitClassOf(ref) {
  if (typeof ref !== "string" || !ref) return null;
  const units = SYMBOLS.unitClasses ?? {};
  if (Object.prototype.hasOwnProperty.call(units, ref)) return ref;
  const al = SYMBOLS.unitAliases ?? {};
  if (Object.prototype.hasOwnProperty.call(al, ref)) return al[ref];
  for (const [k, c] of Object.entries(units)) if (c.symbolId === ref || c.symbolKey === ref) return k;
  return null;
}

const SUBSQUAD_ECHELONS = new Set([
  "team", "crew", "fireteam", "fire_team", "subgroup", "sub_squad", "subsquad",
  "weapon_crew", "weapons_crew", "uav_crew", "drone_crew", "vehicle_crew", "tank_crew",
  "mortar_crew", "atgm_crew", "manpads_crew", "gun_crew", "weapons_team", "uav_team",
  "buddy_team", "pair", "11",
  "розрахунок", "екіпаж", "обслуга", "група", "вогнева_група", "розрахунок/екіпаж",
  "расчет", "расчёт", "экипаж", "огневая_группа", "подгруппа",
]);

function normalizeSubSquadName(v) {
  return typeof v === "string" ? v.trim().toLowerCase().replace(/[\s-]+/g, "_") : String(v);
}

function isSubSquadEchelon(v) {
  if (v === undefined || v === null || v === "" || v === "none") return false;
  return SUBSQUAD_ECHELONS.has(normalizeSubSquadName(v));
}

function echelonIsSet(v) {
  return v !== undefined && v !== null && v !== "" && v !== "none";
}

// Найменші відділення: розвідувальні, протитанкові та зенітні.
let squadMinimum = null;
export function getSquadMinimumSoldiers() {
  if (squadMinimum === null) {
    const templates = JSON.parse(readFileSync(new URL("../data/ranks_roles.json", import.meta.url), "utf8")).templates;
    let min = Infinity;
    for (const t of Object.values(templates)) {
      for (const sq of t.squads ?? []) {
        if (/^sq[0-9]+$/.test(sq.squadId ?? "") && Array.isArray(sq.billets) && sq.billets.length) {
          min = Math.min(min, sq.billets.length);
        }
      }
    }
    squadMinimum = min;
  }
  return squadMinimum;
}

function personnelNumber(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function unitSoldierCount(o, depth = 0) {
  if (!o || typeof o !== "object" || depth > 4) return null;
  if (Array.isArray(o.soldiers) && o.soldiers.length) return o.soldiers.length;
  for (const k of ["soldierCount", "soldiersCount", "personnelCount", "crewCount"]) {
    const n = personnelNumber(o[k]);
    if (n !== null) return n;
  }
  if (personnelNumber(o.personnel) !== null) return o.personnel;
  if (o.personnel && typeof o.personnel === "object") {
    for (const k of ["current", "authorized", "count"]) {
      const n = personnelNumber(o.personnel[k]);
      if (n !== null) return n;
    }
  }
  for (const k of ["roster", "soldierIds", "crew", "members"]) {
    const a = o[k];
    if (k === "crew" && personnelNumber(a) !== null) return a;
    if (!Array.isArray(a) || !a.length) continue;
    let total = 0;
    let nested = false;
    for (const m of a) {
      if (m && typeof m === "object" && (Array.isArray(m.soldiers) || m.personnel !== undefined
          || m.personnelCount !== undefined || m.soldierCount !== undefined || typeof m.unitClass === "string")) {
        nested = true;
        const n = unitSoldierCount(m, depth + 1);
        if (n === null) { total = null; break; }
        total += n;
      } else if (typeof m === "object" && m !== null) {
        continue;
      }
    }
    if (total === null) continue;
    if (nested) {
      // Група може складатися з підрозділів і окремих бійців.
      for (const m of a) {
        if (!(m && typeof m === "object" && (Array.isArray(m.soldiers) || m.personnel !== undefined
            || m.personnelCount !== undefined || m.soldierCount !== undefined || typeof m.unitClass === "string"))) total += 1;
      }
      return total;
    }
    return a.length;
  }
  return personnelNumber(o.strength);
}

function explicitUnitEchelon(ref, opts) {
  if (echelonIsSet(opts.echelon)) return opts.echelon;
  if (!ref || typeof ref !== "object") return undefined;
  if (echelonIsSet(ref.echelon)) return ref.echelon;
  for (const o of [ref.symbol, ref.symbolSpec]) {
    if (o && typeof o === "object" && echelonIsSet(o.echelon)) return o.echelon;
  }
  return undefined;
}

/** Наказ №140, п. 5.4.5, табл. 8: підрозділ, менший за відділення. */
export function isSubSquadUnit(ref, opts = {}) {
  opts = opts ?? {};
  const o = ref && typeof ref === "object" ? ref : null;
  const ech = explicitUnitEchelon(ref, opts);
  if (isSubSquadEchelon(ech)) return true;
  let count = null;
  for (const k of ["soldierCount", "personnelCount"]) {
    if (personnelNumber(opts[k]) !== null) { count = opts[k]; break; }
  }
  if (count === null) count = unitSoldierCount(o);
  const detachment = Boolean(o && o.isDetachment === true);
  // Виділена група успадковує ешелон батьківського підрозділу, тому її розмір визначають бійці.
  if (echelonIsSet(ech) && !detachment) return false;
  if (count !== null) return count < getSquadMinimumSoldiers();
  if (echelonIsSet(ech)) return false;
  if (detachment) return true;
  if (o) {
    for (const k of ["kind", "unitType", "role", "structureRole", "unitClass", "symbolKey"]) {
      if (typeof o[k] === "string" && isSubSquadEchelon(o[k])) return true;
    }
  }
  return false;
}

function subSquadEchelon(ref, opts) {
  const e = explicitUnitEchelon(ref, opts);
  const v = e === undefined ? "" : String(e).toLowerCase();
  return v === "team" || v === "crew" ? v : "crew";
}

function echelonOf(value) {
  if (value === undefined || value === null || value === "" || value === "none") return null;
  const v = String(value).toLowerCase();
  const table = SYMBOLS.echelons ?? {};
  if (Object.prototype.hasOwnProperty.call(table, v)) return v;
  for (const [k, e] of Object.entries(table)) if (e.code === v) return k;
  const ru = { team: ["расчет", "расчёт", "экипаж"], squad: ["отделение"], section: ["секция"], platoon: ["взвод"],
    company: ["рота", "батарея"], battalion: ["батальон", "дивизион"] };
  for (const [k, list] of Object.entries(ru)) if (list.includes(v)) return k;
  if (isSubSquadEchelon(value)) return "crew";
  throw new RangeError("Unknown echelon: " + String(value));
}

/**
 * Знак подразделения. ref: класс (infantry, mechanized, armor, artillery, self_propelled_artillery, mortar,
 * reconnaissance, atgm, air_defense, logistics) или объект { unitClass | unitType | symbolKey, echelon, isHq | hq, side }.
 * opts: { affiliation | side, echelon, isHq | hq, status }
 */
export function resolveUnitSymbol(ref, opts = {}) {
  opts = opts ?? {};
  let affiliation = opts.affiliation ?? opts.side;
  let unitClass = null;
  let echelon = opts.echelon;
  let isHq = opts.isHq ?? opts.hq;
  if (typeof ref === "string") {
    unitClass = unitClassOf(ref);
    if (!unitClass) throw new RangeError("Unknown unit reference: " + ref);
  } else if (ref && typeof ref === "object") {
    affiliation = affiliation ?? ref.affiliation ?? ref.side;
    for (const c of [ref.unitClass, ref.unitType, ref.symbolKey, ref.kind === "unit" ? ref.type : null]) {
      if (typeof c !== "string") continue;
      unitClass = unitClassOf(c);
      if (unitClass) break;
    }
    if (!unitClass) throw new RangeError("Cannot resolve unit from object");
    echelon = echelon ?? ref.echelon;
    isHq = isHq ?? ref.isHq ?? ref.hq;
  } else {
    throw new TypeError("unit reference must be a string or object");
  }
  const c = SYMBOLS.unitClasses[unitClass];
  const ech = isSubSquadUnit(ref, opts) ? echelonOf(subSquadEchelon(ref, opts)) : echelonOf(echelon);
  const aff = normalizeAffiliation(affiliation);
  const hq = isHq === true;
  const sidc = buildSidc({
    affiliation: aff, symbolSet: c.symbolSet, entityCode: c.entityCode, status: opts.status,
    hqTfDummy: hq ? "2" : "0", amplifier: ech ? SYMBOLS.echelons[ech].code : "00",
  });
  return {
    standard: STANDARD,
    kind: "unit",
    unitClass,
    symbolId: c.symbolId,
    symbolKey: c.symbolKey,
    labelRu: c.labelRu,
    sidc,
    sidcStatus: "catalog",
    affiliation: aff,
    symbolSet: c.symbolSet,
    entityCode: c.entityCode,
    mobilityCode: "00",
    echelon: ech,
    echelonCode: ech ? SYMBOLS.echelons[ech].code : "00",
    isHq: hq,
  };
}

// ---------- SVG ----------

// ---------- Тактические действия / задачи (APP-6D) ----------

function actionKeyOf(ref) {
  let raw = ref;
  if (ref && typeof ref === "object") raw = ref.actionKey ?? ref.action ?? ref.task ?? ref.symbolKey ?? ref.id;
  assertString(raw, "action reference");
  const k = raw.trim().toLowerCase();
  const alias = (SYMBOLS.actionAliases && SYMBOLS.actionAliases[k]) ?? k;
  if (SYMBOLS.actionClasses && SYMBOLS.actionClasses[alias]) return alias;
  throw new RangeError("Unknown tactical action reference: " + raw);
}

export function resolveActionSymbol(ref, opts = {}) {
  opts = opts ?? {};
  const key = actionKeyOf(ref);
  const a = SYMBOLS.actionClasses[key];
  const side = opts.affiliation ?? opts.side ?? (ref && typeof ref === "object" ? (ref.affiliation ?? ref.side) : undefined);
  const aff = normalizeAffiliation(side);
  const status = opts.status ?? "present";
  const sidc = buildSidc({
    affiliation: aff,
    symbolSet: a.symbolSet ?? "25",
    status,
    entityCode: a.entityCode,
  });
  return {
    standard: STANDARD,
    actionKey: key,
    symbolKey: a.symbolKey,
    symbolId: a.symbolId,
    labelRu: a.labelRu,
    entityName: a.entityName,
    symbolSet: a.symbolSet ?? "25",
    entityCode: a.entityCode,
    affiliation: aff,
    sidc,
    geometry: clone(a.geometry),
  };
}

// ---------- SVG ----------

function fmt(n) {
  const r = Math.round(n * 100) / 100;
  return String(Object.is(r, -0) ? 0 : r);
}

export function escapeXml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function pts(points) { return points.map((p) => fmt(p[0]) + "," + fmt(p[1])).join(" "); }

/** Геометрия примитива без атрибутов оформления. */
function primitiveShape(p) {
  switch (p.type) {
    case "line": return '<line x1="' + fmt(p.x1) + '" y1="' + fmt(p.y1) + '" x2="' + fmt(p.x2) + '" y2="' + fmt(p.y2) + '"';
    case "circle": return '<circle cx="' + fmt(p.cx) + '" cy="' + fmt(p.cy) + '" r="' + fmt(p.r) + '"';
    case "rect": return '<rect x="' + fmt(p.x) + '" y="' + fmt(p.y) + '" width="' + fmt(p.width) + '" height="' + fmt(p.height) + '" rx="' + fmt(p.rx ?? 0) + '"';
    case "polygon": return '<polygon points="' + pts(p.points) + '"';
    case "polyline": return '<polyline points="' + pts(p.points) + '"';
    case "path": return '<path d="' + escapeXml(p.d) + '"';
    default: throw new RangeError("Unknown primitive type: " + String(p.type));
  }
}

const LINE_STYLE = ' stroke-linecap="round" stroke-linejoin="round"';

/**
 * Значок: опциональная белая подложка-ореол только под штрихами (фон остаётся прозрачным),
 * затем основной штрих заданного цвета.
 */
function glyphSvg(prims, { halo = true, strokeColor = INK, strokeWidth = ICON_W, haloWidth = ICON_HALO_W } = {}) {
  const under = [];
  const over = [];
  for (const p of prims) {
    const shape = primitiveShape(p);
    const filled = p.fill === "ink" || (typeof p.fill === "string" && p.fill !== "none");
    const fill = p.fill === "ink" ? strokeColor : (p.fill ?? "none");
    const sw = p.strokeWidth ?? strokeWidth;
    const dash = p.strokeDasharray ? ' stroke-dasharray="' + escapeXml(p.strokeDasharray) + '"' : "";
    if (halo) {
      under.push(shape + ' fill="none" stroke="' + HALO + '" stroke-width="' + fmt(haloWidth)
        + '" stroke-opacity="' + HALO_OPACITY + '"' + dash + LINE_STYLE + "/>");
    }
    over.push(shape + ' fill="' + fill + '" stroke="' + strokeColor + '" stroke-width="' + fmt(sw) + '"' + dash + LINE_STYLE + "/>");
  }
  return under.join("") + over.join("");
}

// Прозрачная круглая рамка для отдельного оружия бойцов и отдельной техники/вооружения.
const CIRCLE_FRAMES = {
  normal: { cx: 32, cy: 32, r: 24.5, glyphScale: 0.84 },
  low: { cx: 32, cy: 26, r: 21.5, glyphScale: 0.74 },
};

function equipmentCircleSvg(style, variant) {
  const c = CIRCLE_FRAMES[variant] ?? CIRCLE_FRAMES.normal;
  const dash = style.dashed ? ' stroke-dasharray="4 3"' : "";
  const shape = '<circle cx="' + fmt(c.cx) + '" cy="' + fmt(c.cy) + '" r="' + fmt(c.r) + '"';
  return shape + ' class="frame-halo" fill="none" stroke="' + HALO + '" stroke-width="' + fmt(CIRCLE_HALO_W)
    + '" stroke-opacity="' + HALO_OPACITY + '"/>'
    + shape + ' class="frame frame-' + style.frame + ' frame-circle" data-affiliation-fill="' + style.fill
    + '" data-affiliation-color="' + style.stroke + '" fill="none" stroke="' + style.ink
    + '" stroke-width="' + fmt(CIRCLE_W) + '"' + dash + "/>";
}

// Канонические рамки подразделений в координатах 0..64 (APP-6D / Наказ №140).
// Варианты: normal, echelon (место сверху под эшелон без наезда на ромб), hq (место снизу под древко), hq_echelon (оба).
const UNIT_FRAMES = {
  friendly: {
    normal: { tag: "rect", a: { x: 6, y: 15, width: 52, height: 34.67 }, top: 15, bottom: 49.67, cx: 32, cy: 32.33, w: 52, h: 34.67 },
    echelon: { tag: "rect", a: { x: 7, y: 19, width: 50, height: 33.33 }, top: 19, bottom: 52.33, cx: 32, cy: 35.67, w: 50, h: 33.33 },
    hq: { tag: "rect", a: { x: 9, y: 11, width: 46, height: 30.67 }, top: 11, bottom: 41.67, cx: 32, cy: 26.33, w: 46, h: 30.67 },
    hq_echelon: { tag: "rect", a: { x: 10, y: 14.5, width: 44, height: 29.33 }, top: 14.5, bottom: 43.83, cx: 32, cy: 29.17, w: 44, h: 29.33 },
  },
  hostile: {
    normal: { tag: "polygon", points: [[32, 6], [58, 32], [32, 58], [6, 32]], top: 6, bottom: 58, cx: 32, cy: 32, dx: 26, dy: 26 },
    echelon: { tag: "polygon", points: [[32, 13.5], [55, 36.5], [32, 59.5], [9, 36.5]], top: 13.5, bottom: 59.5, cx: 32, cy: 36.5, dx: 23, dy: 23 },
    hq: { tag: "polygon", points: [[32, 6], [53, 27], [32, 48], [11, 27]], top: 6, bottom: 48, cx: 32, cy: 27, dx: 21, dy: 21 },
    hq_echelon: { tag: "polygon", points: [[32, 13], [50, 31], [32, 49], [14, 31]], top: 13, bottom: 49, cx: 32, cy: 31, dx: 18, dy: 18 },
  },
  neutral: {
    normal: { tag: "rect", a: { x: 12.5, y: 12.5, width: 39, height: 39 }, top: 12.5, bottom: 51.5, cx: 32, cy: 32, w: 39, h: 39 },
    echelon: { tag: "rect", a: { x: 14, y: 17, width: 36, height: 36 }, top: 17, bottom: 53, cx: 32, cy: 35, w: 36, h: 36 },
    hq: { tag: "rect", a: { x: 14.5, y: 10, width: 35, height: 35 }, top: 10, bottom: 45, cx: 32, cy: 27.5, w: 35, h: 35 },
    hq_echelon: { tag: "rect", a: { x: 16, y: 14.5, width: 32, height: 32 }, top: 14.5, bottom: 46.5, cx: 32, cy: 30.5, w: 32, h: 32 },
  },
  unknown: {
    normal: {
      tag: "path",
      d: "M21.5 15.5 C8.5 15.5 8.5 32 21.5 32 C8.5 32 8.5 48.5 21.5 48.5 C21.5 61.5 42.5 61.5 42.5 48.5 C55.5 48.5 55.5 32 42.5 32 C55.5 32 55.5 15.5 42.5 15.5 C42.5 2.5 21.5 2.5 21.5 15.5 Z",
      top: 5.8, bottom: 58.2, cx: 32, cy: 32, w: 32, h: 32,
    },
    echelon: {
      tag: "path",
      d: "M23 22 C12 22 12 36 23 36 C12 36 12 50 23 50 C23 61 41 61 41 50 C52 50 52 36 41 36 C52 36 52 22 41 22 C41 11 23 11 23 22 Z",
      top: 13.8, bottom: 58.2, cx: 32, cy: 36, w: 28, h: 28,
    },
    hq: {
      tag: "path",
      d: "M23.5 14.5 C13 14.5 13 27.5 23.5 27.5 C13 27.5 13 40.5 23.5 40.5 C23.5 51 40.5 51 40.5 40.5 C51 40.5 51 27.5 40.5 27.5 C51 27.5 51 14.5 40.5 14.5 C40.5 4 23.5 4 23.5 14.5 Z",
      top: 6.5, bottom: 48.5, cx: 32, cy: 27.5, w: 26, h: 26,
    },
    hq_echelon: {
      tag: "path",
      d: "M24.5 20.5 C15 20.5 15 31.5 24.5 31.5 C15 31.5 15 42.5 24.5 42.5 C24.5 52 39.5 52 39.5 42.5 C49 42.5 49 31.5 39.5 31.5 C49 31.5 49 20.5 39.5 20.5 C39.5 11 24.5 11 24.5 20.5 Z",
      top: 13.5, bottom: 49.5, cx: 32, cy: 31.5, w: 24, h: 24,
    },
  },
};

function frameShape(def) {
  if (def.tag === "rect") {
    const a = def.a;
    return '<rect x="' + fmt(a.x) + '" y="' + fmt(a.y) + '" width="' + fmt(a.width) + '" height="' + fmt(a.height) + '"';
  }
  if (def.tag === "polygon") return '<polygon points="' + pts(def.points) + '"';
  return '<path d="' + def.d + '"';
}

function unitFrameSvg(frame, style, variant) {
  const def = UNIT_FRAMES[frame][variant];
  const shape = frameShape(def);
  const dash = style.dashed ? ' stroke-dasharray="4 3"' : "";
  return shape + ' class="frame-halo" fill="none" stroke="' + HALO + '" stroke-width="' + fmt(FRAME_HALO_W)
    + '" stroke-opacity="' + HALO_OPACITY + '" stroke-linejoin="round"/>'
    + shape + ' class="frame frame-' + frame + '" data-affiliation-color="' + style.stroke + '" fill="' + style.fill
    + '" stroke="' + INK + '" stroke-width="' + fmt(FRAME_W) + '"' + dash + ' stroke-linejoin="round"/>';
}

/** Амплификатор подвижности под прозрачным кругом техники, в цвете принадлежности с белым ореолом. */
function mobilitySvg(code, style) {
  const inkStroke = 'fill="none" stroke="' + style.ink + '" stroke-width="2.1"' + LINE_STYLE;
  const haloStroke = 'fill="none" stroke="' + HALO + '" stroke-width="4.5" stroke-opacity="' + HALO_OPACITY + '"' + LINE_STYLE;
  const cls = {
    "31": "mobility-wheeled",
    "32": "mobility-wheeled-xc",
    "33": "mobility-tracked",
    "34": "mobility-halftrack",
    "35": "mobility-towed",
    "36": "mobility-rail",
    "37": "mobility-pack",
  }[code];
  if (!cls) return "";
  const yBar = 50.5;
  const yWheel = 55;
  const under = [];
  const over = [];
  const add = (shape) => {
    under.push(shape + " " + haloStroke + "/>");
    over.push(shape + " " + inkStroke + "/>");
  };

  if (code === "33") {
    add('<rect x="15" y="50.5" width="34" height="7.5" rx="3.75"');
  } else if (code === "31") {
    add('<line x1="17" y1="' + fmt(yBar) + '" x2="47" y2="' + fmt(yBar) + '"');
    for (const cx of [21.5, 42.5]) add('<circle cx="' + fmt(cx) + '" cy="' + fmt(yWheel) + '" r="3.2"');
  } else if (code === "32") {
    add('<line x1="15" y1="' + fmt(yBar) + '" x2="49" y2="' + fmt(yBar) + '"');
    for (const cx of [19.5, 32, 44.5]) add('<circle cx="' + fmt(cx) + '" cy="' + fmt(yWheel) + '" r="3.2"');
  } else if (code === "34") {
    add('<circle cx="17.5" cy="54.2" r="3.2"');
    add('<rect x="23" y="50.8" width="26" height="6.8" rx="3.4"');
  } else if (code === "35") {
    add('<line x1="20.5" y1="54" x2="43.5" y2="54"');
    for (const cx of [17, 47]) add('<circle cx="' + fmt(cx) + '" cy="54" r="3.3"');
  } else if (code === "36") {
    add('<line x1="14" y1="' + fmt(yBar) + '" x2="50" y2="' + fmt(yBar) + '"');
    for (const cx of [18, 24.5, 39.5, 46]) add('<circle cx="' + fmt(cx) + '" cy="' + fmt(yWheel) + '" r="2.7"');
  } else if (code === "37") {
    add('<polyline points="20,57 26,50.5 32,57 38,50.5 44,57"');
  }
  return '<g class="mobility ' + cls + '" data-mobility="' + code + '">' + under.join("") + over.join("") + "</g>";
}

function statusOverlaySvg(status) {
  if (status === "4") {
    return '<g class="status-destroyed" stroke="#CC1111" stroke-width="3" stroke-linecap="round">'
      + '<line x1="10" y1="10" x2="54" y2="54" stroke="' + HALO + '" stroke-width="5.6" stroke-opacity="' + HALO_OPACITY + '"/>'
      + '<line x1="54" y1="10" x2="10" y2="54" stroke="' + HALO + '" stroke-width="5.6" stroke-opacity="' + HALO_OPACITY + '"/>'
      + '<line x1="10" y1="10" x2="54" y2="54"/><line x1="54" y1="10" x2="10" y2="54"/></g>';
  }
  return "";
}

function woundMarkerSvg(level) {
  if (!level || level === "none") return "";
  if (level === "kia") {
    return '<g class="marker marker-kia" data-marker="kia" stroke-linecap="round">'
      + '<line x1="48" y1="5" x2="59" y2="16" stroke="' + HALO + '" stroke-width="5"/>'
      + '<line x1="59" y1="5" x2="48" y2="16" stroke="' + HALO + '" stroke-width="5"/>'
      + '<line x1="48" y1="5" x2="59" y2="16" stroke="' + INK + '" stroke-width="2.6"/>'
      + '<line x1="59" y1="5" x2="48" y2="16" stroke="' + INK + '" stroke-width="2.6"/></g>';
  }
  if (level === "critical") {
    return '<g class="marker marker-critical" data-marker="critical">'
      + '<rect x="46" y="4" width="14" height="14" rx="2.5" fill="' + HALO + '" stroke="#CC1111" stroke-width="1.8"/>'
      + '<path d="M53 7 V15 M49 11 H57" stroke="#CC1111" stroke-width="2.4" stroke-linecap="round"/></g>';
  }
  return '<g class="marker marker-wounded" data-marker="wounded">'
    + '<rect x="45" y="6" width="15" height="7" rx="2" fill="#F59E0B" stroke="' + INK + '" stroke-width="1.3"/></g>';
}

function medicMarkerSvg() {
  return '<g class="marker marker-medic" data-marker="medic">'
    + '<rect x="4" y="4" width="14" height="14" rx="2.5" fill="' + HALO + '" stroke="#CC1111" stroke-width="1.8"/>'
    + '<path d="M11 7 V15 M7 11 H15" stroke="#CC1111" stroke-width="2.4" stroke-linecap="round"/></g>';
}

function woundLevelOf(soldier, opts) {
  if (opts.woundMarker !== undefined) return opts.woundMarker === false ? "none" : String(opts.woundMarker);
  if (!soldier || typeof soldier !== "object") return "none";
  const st = soldier.statuses;
  if (!st || typeof st !== "object") return "none";
  if (st.casualtyStatus === "dead" || st.casualtyStatus === "kia" || st.alive === false) return "kia";
  const wl = st.woundLevel;
  if (wl === "severe" || wl === "critical" || st.tccc === "urgent") return "critical";
  if (wl === "light" || wl === "moderate" || wl === "wounded") return "wounded";
  return "none";
}

function isMedicOf(soldier, opts) {
  if (opts.medic !== undefined) return Boolean(opts.medic);
  if (!soldier || typeof soldier !== "object") return false;
  if (soldier.isMedic === true) return true;
  return typeof soldier.billetId === "string" && /medic/i.test(soldier.billetId);
}

function svgOpen(size, attrs) {
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="' + fmt(size) + '" height="' + fmt(size)
    + '" role="img"' + attrs + ">";
}

function checkSize(opts) {
  const size = opts.size ?? 64;
  if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) throw new RangeError("size must be a positive number");
  return size;
}

function checkHeading(heading) {
  const h = heading ?? 0;
  if (typeof h !== "number" || !Number.isFinite(h)) throw new RangeError("headingDeg must be a finite number");
  return h;
}

function renderEquipmentOrWeapon(symbol, opts, markers) {
  const size = checkSize(opts);
  const h = checkHeading(opts.headingDeg);
  const aff = symbol.affiliation;
  const tone = opts.resolvedSymbolTone === SYMBOL_TONE_DARK_BLUE ? SYMBOL_TONE_DARK_BLUE : null;
  const style = tone ? darkBlueCircleStyle() : AFFILIATION_TABLE[aff];
  const specFrame = symbol.geometrySpec && symbol.geometrySpec.frame;
  const frameOn = opts.showFrame ?? (specFrame !== "none");
  const mobilityOn = (opts.showMobility ?? (symbol.mobilityCode && symbol.mobilityCode !== "00")) && symbol.mobilityCode !== "00";
  const status = statusDigit(opts.status ?? "present");
  const sidc = buildSidc({
    affiliation: aff, symbolSet: symbol.symbolSet, entityCode: symbol.entityCode,
    mobilityCode: symbol.mobilityCode, status: opts.status ?? "present",
  });
  const variant = mobilityOn && frameOn ? "low" : "normal";
  const haloOn = opts.halo ?? true;
  const parts = [];
  parts.push(svgOpen(size, ' data-symbol-id="' + escapeXml(symbol.symbolId) + '" data-sidc="' + sidc
    + '" data-affiliation="' + aff + '"' + (tone ? ' data-symbol-tone="' + tone + '"' : "")));
  parts.push("<title>" + escapeXml(opts.label ?? symbol.labelRu ?? symbol.symbolId) + "</title>");
  if (frameOn) parts.push(equipmentCircleSvg(style, variant));
  const prims = (symbol.geometry && symbol.geometry.primitives) || [];
  const glyph = glyphSvg(prims, { halo: haloOn, strokeColor: style.ink, strokeWidth: ICON_W, haloWidth: ICON_HALO_W });
  const rot = h === 0 ? "" : " rotate(" + fmt(h) + ")";
  let transform;
  if (frameOn) {
    const c = CIRCLE_FRAMES[variant];
    transform = "translate(" + fmt(c.cx) + " " + fmt(c.cy) + ")" + rot + " scale(" + fmt(c.glyphScale) + ") translate(-32 -32)";
  } else {
    transform = "translate(32 32)" + rot + " scale(0.92) translate(-32 -32)";
  }
  parts.push('<g class="glyph" transform="' + transform + '">' + glyph + "</g>");
  if (mobilityOn) parts.push(mobilitySvg(symbol.mobilityCode, style));
  parts.push(statusOverlaySvg(status));
  for (const m of markers) parts.push(m);
  parts.push("</svg>");
  return parts.filter((s) => s !== "").join("");
}

/**
 * SVG знака бойца в прозрачном круге цвета принадлежности.
 * Знак берётся из оружия в руках: currentWeapon / weaponId / equipment.primaryWeapon / mapSymbol.weaponId.
 * opts: { affiliation | side, size = 64, headingDeg = 0, label, showFrame = true, woundMarker, medic, status, halo = true,
 *         symbolTone }
 * symbolTone: "dark_blue" — дружественный прозрачный круг с более тёмным синим контуром и значком (режим «Полигон»).
 * В SVG не попадают имя, фамилия, позывной и портрет.
 */
export function renderSoldierSvg(soldier, opts = {}) {
  opts = opts ?? {};
  const tone = resolveSymbolTone(soldier, opts);
  const side = opts.affiliation ?? opts.side ?? (soldier && typeof soldier === "object" ? soldier.side : undefined);
  const symbol = resolveWeaponSymbol(soldier, { affiliation: side });
  const markers = [];
  const wl = woundLevelOf(soldier, opts);
  if (wl !== "none") markers.push(woundMarkerSvg(wl));
  if (isMedicOf(soldier, opts)) markers.push(medicMarkerSvg());
  const label = opts.label ?? symbol.labelRu;
  return renderEquipmentOrWeapon(symbol, { ...opts, label, showMobility: false, resolvedSymbolTone: tone }, markers);
}

/**
 * SVG знака техники или тяжёлого вооружения в прозрачном круге цвета принадлежности
 * с амплификатором подвижности снизу.
 * opts: { affiliation | side, size = 64, headingDeg = 0, label, showFrame, showMobility, status, halo = true, symbolTone }
 * symbolTone: "dark_blue" — дружественный прозрачный круг с более тёмным синим контуром, значком и подвижностью.
 */
export function renderVehicleSvg(vehicle, opts = {}) {
  opts = opts ?? {};
  if (n140ByTypeSign(vehicle)) return renderNakaz140SupportSvg(vehicle, opts);
  const placeholder = n140PlaceholderSvg(vehicle, opts);
  if (placeholder !== null) return placeholder;
  const member = n140MemberNetworkSvg(vehicle, opts);
  if (member !== null) return member;
  const support = n140VehicleSupportSign(vehicle);
  if (support) {
    const side0 = opts.affiliation ?? opts.side ?? (vehicle && typeof vehicle === "object" ? vehicle.side : undefined);
    return renderNakaz140SupportSvg(support, { ...opts, affiliation: side0 });
  }
  const tone = resolveSymbolTone(vehicle, opts);
  const side = opts.affiliation ?? opts.side ?? (vehicle && typeof vehicle === "object" ? vehicle.side : undefined);
  const symbol = resolveEquipmentSymbol(vehicle, { affiliation: side, status: opts.status });
  const label = opts.label ?? symbol.labelRu;
  return renderEquipmentOrWeapon(symbol, { ...opts, label, resolvedSymbolTone: tone }, []);
}

// ---------- Значки подразделений (канонические рамки APP-6D, координаты 0..64) ----------

/** Горизонтальный вытянутый овал-стадион бронетехники (ширина ~2.4x высоты — никогда не круг!). */
function armorStadium(cx, cy, halfW, halfH) {
  const r = halfH;
  const straight = Math.max(1, halfW - r);
  const xL = cx - straight;
  const xR = cx + straight;
  const yT = cy - r;
  const yB = cy + r;
  return {
    type: "path",
    d: "M" + fmt(xL) + " " + fmt(yT) + " L" + fmt(xR) + " " + fmt(yT)
      + " A" + fmt(r) + " " + fmt(r) + " 0 0 1 " + fmt(xR) + " " + fmt(yB)
      + " L" + fmt(xL) + " " + fmt(yB)
      + " A" + fmt(r) + " " + fmt(r) + " 0 0 1 " + fmt(xL) + " " + fmt(yT) + " Z",
    fill: "none",
  };
}

function unitIconPrims(unitClass, frame, def) {
  const cx = def.cx;
  const cy = def.cy;
  const isDiamond = frame === "hostile";
  // Опорный прямоугольник для диагоналей (в ромбе — середины сторон; в прямоугольнике — углы рамки).
  let x0, y0, x1, y1, w, h;
  if (isDiamond) {
    x0 = cx - def.dx * 0.5;
    x1 = cx + def.dx * 0.5;
    y0 = cy - def.dy * 0.5;
    y1 = cy + def.dy * 0.5;
    w = def.dx;
    h = def.dy;
  } else {
    w = def.w;
    h = def.h;
    x0 = cx - w / 2;
    x1 = cx + w / 2;
    y0 = cy - h / 2;
    y1 = cy + h / 2;
  }

  // Вытянутый овал бронетехники: отношение ширины к высоте ~2.45:1 во всех рамках, включая ромб РФ.
  const armorHW = isDiamond ? def.dx * 0.55 : (frame === "friendly" ? w * 0.34 : w * 0.36);
  const armorHH = isDiamond ? def.dy * 0.22 : (frame === "friendly" ? h * 0.21 : h * 0.155);

  switch (unitClass) {
    case "infantry":
      return [
        { type: "line", x1: x0, y1: y0, x2: x1, y2: y1 },
        { type: "line", x1: x0, y1: y1, x2: x1, y2: y0 },
      ];
    case "mechanized":
      return [
        armorStadium(cx, cy, armorHW, armorHH),
        { type: "line", x1: x0, y1: y0, x2: x1, y2: y1 },
        { type: "line", x1: x0, y1: y1, x2: x1, y2: y0 },
      ];
    case "armor":
      return [armorStadium(cx, cy, armorHW, armorHH)];
    case "artillery":
      return [{ type: "circle", cx, cy, r: Math.min(w, h) * (isDiamond ? 0.2 : 0.19), fill: "ink" }];
    case "self_propelled_artillery":
      return [
        armorStadium(cx, cy, armorHW, armorHH),
        { type: "circle", cx, cy, r: armorHH * 0.62, fill: "ink" },
      ];
    case "mortar": {
      const span = isDiamond ? def.dy * 0.92 : h * 0.72;
      const topY = cy - span * 0.48;
      const r = span * 0.15;
      const ccy = cy + span * 0.48 - r;
      const aw = span * 0.2;
      return [
        { type: "line", x1: cx, y1: topY, x2: cx, y2: ccy - r },
        { type: "polyline", points: [[cx - aw, topY + aw], [cx, topY], [cx + aw, topY + aw]] },
        { type: "circle", cx, cy: ccy, r, fill: "none" },
      ];
    }
    case "reconnaissance":
      return [{ type: "line", x1: x0, y1: y1, x2: x1, y2: y0 }];
    case "atgm": {
      if (isDiamond) {
        return [{ type: "polyline", points: [[cx - def.dx * 0.5, cy + def.dy * 0.5], [cx, def.top + 1], [cx + def.dx * 0.5, cy + def.dy * 0.5]] }];
      }
      return [{ type: "polyline", points: [[x0 + 1, y1], [cx, y0 + 1], [x1 - 1, y1]] }];
    }
    case "air_defense": {
      if (isDiamond) {
        const yBase = cy + def.dy * 0.5;
        const xL = cx - def.dx * 0.5;
        const xR = cx + def.dx * 0.5;
        return [
          { type: "path", d: "M" + fmt(xL) + " " + fmt(yBase) + " C" + fmt(xL) + " " + fmt(cy - def.dy * 0.08) + " " + fmt(xR) + " " + fmt(cy - def.dy * 0.08) + " " + fmt(xR) + " " + fmt(yBase), fill: "none" },
        ];
      }
      return [
        { type: "path", d: "M" + fmt(x0) + " " + fmt(y1) + " C" + fmt(x0) + " " + fmt(cy - h * 0.1) + " " + fmt(x1) + " " + fmt(cy - h * 0.1) + " " + fmt(x1) + " " + fmt(y1), fill: "none" },
      ];
    }
    case "logistics": {
      // Канонический знак Transportation APP-6D: колесо со спицами.
      const r = Math.min(w, h) * (isDiamond ? 0.34 : 0.3);
      const dx60 = r * 0.866;
      const dy60 = r * 0.5;
      return [
        { type: "circle", cx, cy, r, fill: "none" },
        { type: "line", x1: cx, y1: cy - r, x2: cx, y2: cy + r },
        { type: "line", x1: cx - dx60, y1: cy - dy60, x2: cx + dx60, y2: cy + dy60 },
        { type: "line", x1: cx - dx60, y1: cy + dy60, x2: cx + dx60, y2: cy - dy60 },
      ];
    }
    default:
      return [
        { type: "line", x1: x0, y1: y0, x2: x1, y2: y1 },
        { type: "line", x1: x0, y1: y1, x2: x1, y2: y0 },
      ];
  }
}

function echelonSvg(ech, frame, variant) {
  if (!ech) return "";
  const e = SYMBOLS.echelons[ech];
  const top = frame === "pennant" ? 13.5 : UNIT_FRAMES[frame][variant].top;
  const cx = 32;
  const haloS = ' stroke="' + HALO + '" stroke-width="4.4" stroke-opacity="' + HALO_OPACITY + '" stroke-linecap="round"';
  const inkS = ' stroke="' + INK + '" stroke-width="2.3" stroke-linecap="round"';
  const out = ['<g class="echelon echelon-' + ech + '" data-echelon="' + ech + '">'];
  if (e.kind === "dots") {
    const r = 2.4;
    const step = 6.4;
    const cy = Math.max(r + 1.4, top - r - 2.6);
    for (let i = 0; i < e.n; i++) {
      const x = cx + (i - (e.n - 1) / 2) * step;
      out.push('<circle cx="' + fmt(x) + '" cy="' + fmt(cy) + '" r="' + fmt(r + 1.3) + '" fill="' + HALO + '" fill-opacity="' + HALO_OPACITY + '"/>');
      out.push('<circle cx="' + fmt(x) + '" cy="' + fmt(cy) + '" r="' + fmt(r) + '" fill="' + INK + '"/>');
    }
  } else if (e.kind === "team") {
    // Наказ №140, п. 5.4.5, табл. 8, поле 2: розрахунок/екіпаж.
    const r = 4.5;
    const dx = 5.9;
    const dy = 3.0;
    const cy = Math.max(r + 1.6, top - r - 2.6);
    const halo = ' stroke="' + HALO + '" stroke-width="3.6" stroke-opacity="' + HALO_OPACITY + '" stroke-linecap="round"';
    const ink = ' stroke="' + INK + '" stroke-width="1.8" stroke-linecap="round"';
    for (const st of [halo, ink]) {
      out.push('<circle cx="' + cx + '" cy="' + fmt(cy) + '" r="' + fmt(r) + '" fill="none"' + st + "/>");
      out.push('<line x1="' + fmt(cx - dx) + '" y1="' + fmt(cy + dy) + '" x2="' + fmt(cx + dx) + '" y2="' + fmt(cy - dy) + '"' + st + "/>");
    }
  } else if (e.kind === "x") {
    const yb = top - 2.2;
    const yt = Math.max(1.5, yb - 7.6);
    const hw = 3.8;
    const d = '<path d="M' + fmt(cx - hw) + " " + fmt(yt) + " L" + fmt(cx + hw) + " " + fmt(yb)
      + " M" + fmt(cx + hw) + " " + fmt(yt) + " L" + fmt(cx - hw) + " " + fmt(yb) + '"';
    out.push(d + ' fill="none"' + haloS + "/>");
    out.push(d + ' fill="none" stroke="' + INK + '" stroke-width="2.5" stroke-linecap="round"/>');
  } else {
    const step = 4.2;
    const yb = top - 2.2;
    const yt = Math.max(1.5, yb - 7.6);
    for (let i = 0; i < e.n; i++) {
      const x = cx + (i - (e.n - 1) / 2) * step;
      out.push('<line x1="' + fmt(x) + '" y1="' + fmt(yt) + '" x2="' + fmt(x) + '" y2="' + fmt(yb) + '"' + haloS + "/>");
    }
    for (let i = 0; i < e.n; i++) {
      const x = cx + (i - (e.n - 1) / 2) * step;
      out.push('<line x1="' + fmt(x) + '" y1="' + fmt(yt) + '" x2="' + fmt(x) + '" y2="' + fmt(yb) + '"' + inkS + "/>");
    }
  }
  out.push("</g>");
  return out.join("");
}

/** Древко штаба: вертикальная линия вниз от левого угла рамки. */
function hqStaffSvg(frame, variant) {
  const def = UNIT_FRAMES[frame][variant];
  let x;
  let y;
  if (def.tag === "rect") { x = def.a.x; y = def.a.y + def.a.height; }
  else if (frame === "hostile") { x = def.points[3][0]; y = def.points[3][1]; }
  else { x = def.cx - def.w * 0.45; y = def.cy + def.h * 0.35; }
  const y2 = 62;
  const l = '<line x1="' + fmt(x) + '" y1="' + fmt(y - 0.5) + '" x2="' + fmt(x) + '" y2="' + fmt(y2) + '"';
  return '<g class="hq-staff" data-hq="true">' + l + ' stroke="' + HALO + '" stroke-width="4.8" stroke-opacity="' + HALO_OPACITY + '"/>'
    + l + ' stroke="' + INK + '" stroke-width="2.2" stroke-linecap="butt"/></g>';
}

/**
 * SVG знака подразделения (каноническая рамка APP-6D, эшелон, древко штаба).
 * unit: класс строкой или объект { unitClass, echelon, isHq | hq, side }.
 * opts: { affiliation | side, echelon, isHq | hq, size = 64, label, showFrame = true, status, symbolTone }
 * symbolTone: "dark_blue" — дружественный прямоугольник с более тёмной синей заливкой (режим «Полигон»).
 */
export function renderUnitSvg(unit, opts = {}) {
  opts = opts ?? {};
  if (n140ByTypeSign(unit)) return renderNakaz140SupportSvg(unit, opts);
  const placeholder = n140PlaceholderSvg(unit, opts);
  if (placeholder !== null) return placeholder;
  const member = n140MemberNetworkSvg(unit, opts);
  if (member !== null) return member;
  // Медицинские и тыловые подразделения: точный знак Наказа №140, если ссылка его называет.
  const support = n140UnitSupportSign(unit);
  if (support) {
    const side0 = opts.affiliation ?? opts.side ?? (unit && typeof unit === "object" ? unit.side : undefined);
    const supportEchelon = isSubSquadUnit(unit, opts) ? subSquadEchelon(unit, opts)
      : opts.echelon ?? (typeof unit === "object" ? unit.echelon : undefined);
    return renderNakaz140SupportSvg(support, { ...opts, affiliation: side0, echelon: supportEchelon });
  }
  const size = checkSize(opts);
  const side = opts.affiliation ?? opts.side ?? (unit && typeof unit === "object" ? unit.side : undefined);
  const symbol = resolveUnitSymbol(unit, { ...opts, affiliation: side });
  const aff = symbol.affiliation;
  const tone = resolveSymbolTone(unit, opts);
  const style = tone ? darkBlueUnitStyle() : AFFILIATION_TABLE[aff];
  const frameOn = opts.showFrame ?? true;
  const status = statusDigit(opts.status ?? "present");
  const variant = symbol.isHq && symbol.echelon ? "hq_echelon"
    : symbol.isHq ? "hq"
      : symbol.echelon ? "echelon"
        : "normal";
  const def = UNIT_FRAMES[style.frame][variant];
  const parts = [];
  parts.push(svgOpen(size, ' data-symbol-id="' + escapeXml(symbol.symbolId) + '" data-sidc="' + symbol.sidc
    + '" data-affiliation="' + aff + '" data-unit-class="' + symbol.unitClass + '"'
    + (tone ? ' data-symbol-tone="' + tone + '"' : "")));
  parts.push("<title>" + escapeXml(opts.label ?? symbol.labelRu) + "</title>");
  if (symbol.isHq) parts.push(hqStaffSvg(style.frame, variant));
  if (frameOn) parts.push(unitFrameSvg(style.frame, style, variant));
  const prims = unitIconPrims(symbol.unitClass, style.frame, def);
  parts.push('<g class="glyph glyph-unit">' + glyphSvg(prims, { halo: false, strokeColor: INK, strokeWidth: UNIT_ICON_W }) + "</g>");
  parts.push(echelonSvg(symbol.echelon, style.frame, variant));
  parts.push(statusOverlaySvg(status));
  parts.push("</svg>");
  return parts.filter((s) => s !== "").join("");
}

/**
 * SVG тактического действия / задачи или маршрута (APP-6D Tactical Mission Task / Route Arrow).
 * action: ключ действия строкой или объект { actionKey | action | task, side }.
 * opts: { affiliation | side, size = 64, headingDeg = 0, label, halo = true }
 */
export function renderActionSvg(action, opts = {}) {
  opts = opts ?? {};
  const size = checkSize(opts);
  const h = checkHeading(opts.headingDeg);
  const side = opts.affiliation ?? opts.side ?? (action && typeof action === "object" ? (action.affiliation ?? action.side) : undefined);
  const symbol = resolveActionSymbol(action, { affiliation: side });
  const aff = symbol.affiliation;
  const style = AFFILIATION_TABLE[aff];
  const haloOn = opts.halo ?? true;
  const rot = h === 0 ? "" : " rotate(" + fmt(h) + ")";
  const transform = "translate(32 32)" + rot + " translate(-32 -32)";
  const glyph = glyphSvg(symbol.geometry.primitives, {
    halo: haloOn,
    strokeColor: style.ink,
    strokeWidth: ACTION_W,
    haloWidth: ACTION_HALO_W,
  });
  return svgOpen(size, ' data-symbol-id="' + escapeXml(symbol.symbolId) + '" data-sidc="' + symbol.sidc
    + '" data-affiliation="' + aff + '" data-action="' + escapeXml(symbol.actionKey)
    + '" data-affiliation-fill="' + style.fill + '" data-affiliation-color="' + style.stroke + '"')
    + "<title>" + escapeXml(opts.label ?? symbol.labelRu) + "</title>"
    + '<g class="glyph glyph-action" transform="' + transform + '">' + glyph + "</g></svg>";
}

/**
 * Универсальный вход: строка (weaponId, класс оружия, класс техники, profileId, действие) или объект.
 * opts.kind = "soldier" | "vehicle" | "unit" | "action" принудительно выбирает режим.
 */
export function renderTacticalSymbolSvg(target, opts = {}) {
  opts = opts ?? {};
  if (n140ByTypeSign(target)) return renderNakaz140SupportSvg(target, opts);
  const placeholder = n140PlaceholderSvg(target, opts);
  if (placeholder !== null) return placeholder;
  const member = n140MemberNetworkSvg(target, opts);
  if (member !== null) return member;
  if (opts.kind !== "soldier" && opts.kind !== "action") {
    const support = resolveNakaz140SupportSign(target);
    if (support && n140ExplicitSupportRef(target)) return renderNakaz140SupportSvg(target, opts);
  }
  if (opts.kind === "soldier") return renderSoldierSvg(target, opts);
  if (opts.kind === "vehicle" || opts.kind === "equipment") return renderVehicleSvg(target, opts);
  if (opts.kind === "unit") return renderUnitSvg(target, opts);
  if (opts.kind === "action") return renderActionSvg(target, opts);
  if (typeof target === "string") {
    if (SYMBOLS.weapons[target] || SYMBOLS.weaponClasses[target]) return renderSoldierSvg(target, opts);
    const low = target.trim().toLowerCase();
    if (SYMBOLS.actionClasses && (SYMBOLS.actionClasses[low] || (SYMBOLS.actionAliases && SYMBOLS.actionAliases[low]))) {
      return renderActionSvg(target, opts);
    }
    return renderVehicleSvg(target, opts);
  }
  if (target && typeof target === "object") {
    if (target.kind === "action" || target.actionKey || target.action) return renderActionSvg(target, opts);
    if (target.kind === "unit" || target.unitClass || target.unitType) return renderUnitSvg(target, opts);
    if (target.kind === "soldier" || target.equipment || target.billetId || target.statuses) return renderSoldierSvg(target, opts);
    return renderVehicleSvg(target, opts);
  }
  throw new TypeError("target must be a string or object");
}

// ---------- Знаки медицинского и логистического обеспечения (Наказ №140) ----------
//
// Подразделения и пункты: рамка принадлежности как у остальных подразделений
// (ЗСУ — прямоугольник, РФ — ромб). Отдельная техника (санитарный БТР, автомобиль):
// прозрачный круг (fill="none") с контуром и значком цвета стороны.

const N140_PENNANT_FILL = "#FFFFFF";

/** Каталог знаков. frame: unit | pennant | circle. */
export const NAKAZ140_SUPPORT_SIGNS = Object.freeze({
  battalion_medical_point: Object.freeze({
    key: "battalion_medical_point", orderCode: "6.10-002", labelUk: "Медичний пункт батальйону",
    frame: "unit", glyph: "medical_quarters", echelon: "battalion",
  }),
  casualty_collection_point: Object.freeze({
    key: "casualty_collection_point", orderCode: "6.10-010", labelUk: "Пункт збору поранених",
    frame: "pennant", glyph: "mer_cross", echelon: null,
  }),
  sanitary_apc: Object.freeze({
    key: "sanitary_apc", orderCode: "6.10-013", labelUk: "Санітарний бронетранспортер",
    frame: "circle", glyph: "apc_cross", echelon: null,
  }),
  combat_supply_point: Object.freeze({
    key: "combat_supply_point", orderCode: "6.8.3-002", labelUk: "Пункт бойового постачання",
    frame: "pennant", glyph: "shell", echelon: null,
  }),
  fuel_refuel_point: Object.freeze({
    key: "fuel_refuel_point", orderCode: "6.8.5-019", labelUk: "Пункт заправки ПММ",
    frame: "pennant", glyph: "funnel", echelon: null,
  }),
  automobile_platoon: Object.freeze({
    key: "automobile_platoon", orderCode: "6.8.5-003", labelUk: "Автомобільний взвод",
    frame: "unit", glyph: "wheel", echelon: "platoon",
  }),
  repair_recovery_unit: Object.freeze({
    key: "repair_recovery_unit", orderCode: "6.8.1-008", labelUk: "Ремонтно-відновлювальна частина (підрозділ)",
    frame: "unit", glyph: "repair", echelon: null,
  }),
  automobile: Object.freeze({
    key: "automobile", orderCode: "6.2.8-009", labelUk: "Автомобіль",
    frame: "circle", glyph: "truck", echelon: null,
  }),
  medical_unit: Object.freeze({
    key: "medical_unit", orderCode: "6.10-002", labelUk: "Медичний пункт батальйону",
    frame: "unit", glyph: "medical_quarters", echelon: null,
  }),
  supply_unit: Object.freeze({
    key: "supply_unit", orderCode: "6.8.5-007", labelUk: "Група (рота) матеріального забезпечення",
    frame: "unit", glyph: "supply_bar", echelon: null,
  }),
});

// Ссылки, которые принимают renderNakaz140SupportSvg и общий renderTacticalSymbolSvg.
const N140_ALIASES = Object.freeze({
  "6.10-002": "battalion_medical_point",
  "6.10-010": "casualty_collection_point",
  "6.10-013": "sanitary_apc",
  "6.8.3-002": "combat_supply_point",
  "6.8.5-019": "fuel_refuel_point",
  "6.8.5-003": "automobile_platoon",
  "6.8.1-008": "repair_recovery_unit",
  "6.2.8-009": "automobile",
  "6.8.5-007": "supply_unit",
  "6.8.5-005": "supply_unit",
  battalion_medical_point: "battalion_medical_point",
  battalion_medical: "battalion_medical_point",
  medical_point: "battalion_medical_point",
  casualty_collection_point: "casualty_collection_point",
  platoon_collection: "casualty_collection_point",
  wounded_collection_point: "casualty_collection_point",
  sanitary_apc: "sanitary_apc",
  sanitary_btr: "sanitary_apc",
  medical_apc: "sanitary_apc",
  combat_supply_point: "combat_supply_point",
  battalion_ammo_point: "combat_supply_point",
  company_supply_point: "combat_supply_point",
  fuel_refuel_point: "fuel_refuel_point",
  refuel_point: "fuel_refuel_point",
  automobile_platoon: "automobile_platoon",
  motor_platoon: "automobile_platoon",
  repair_recovery_unit: "repair_recovery_unit",
  repair_base: "repair_recovery_unit",
  maintenance: "repair_recovery_unit",
  automobile: "automobile",
  medical: "medical_unit",
  medical_unit: "medical_unit",
  supply: "supply_unit",
  supply_unit: "supply_unit",
});

// Виды узлов сети тыла: только те, для которых в Наказе №140 есть знак.
const N140_NODE_KINDS = Object.freeze({
  battalion_medical: "battalion_medical_point",
  platoon_collection: "casualty_collection_point",
  battalion_ammo_point: "combat_supply_point",
  company_supply_point: "combat_supply_point",
  refuel_point: "fuel_refuel_point",
});
const N140_CARRIER_KINDS = Object.freeze({
  battalion_truck: "automobile",
  battalion_medical: "sanitary_apc",
});
const N140_STRUCTURE_ROLES = Object.freeze({
  medical: "medical_unit",
  transport: "automobile_platoon",
  repair_base: "repair_recovery_unit",
  maintenance: "repair_recovery_unit",
});

function n140Lookup(table, value) {
  if (typeof value !== "string" || !value) return null;
  const k = value.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(table, k) ? table[k] : null;
}

/**
 * Определяет знак медицинского/логистического обеспечения Наказа №140.
 * Принимает код приказа ("6.10-002"), ключ знака, вид узла/перевозчика сети тыла,
 * роль в структуре, либо объект с полями orderEntryId, orderCode, symbolKey, signKey,
 * unitClass, structureRole, kind, а также вложенными symbol / symbolSpec / symbolCompliance.
 * Возвращает запись каталога или null, если точного знака нет (ближайший не подставляется).
 * Для объектов без знака в приказе функции отрисовки возвращают текстовую заглушку missing_in_order.
 */
export function resolveNakaz140SupportSign(ref) {
  const byType = n140ByTypeSign(ref);
  if (byType) return byType;
  if (typeof ref === "string") return ref.trim() === "6.8.5-018" ? N140_FOOD_STORAGE : (n140Lookup(N140_ALIASES, ref) ? NAKAZ140_SUPPORT_SIGNS[n140Lookup(N140_ALIASES, ref)] : null);
  if (!ref || typeof ref !== "object") return null;
  const objs = [ref, ref.symbol, ref.symbolSpec, ref.symbolCompliance].filter((o) => o && typeof o === "object");
  for (const o of objs) {
    for (const f of [o.orderEntryId, o.orderCode, o.nakaz140Code]) {
      if (f === "6.8.5-018") return N140_FOOD_STORAGE;
      const k = n140Lookup(N140_ALIASES, f);
      if (k) return NAKAZ140_SUPPORT_SIGNS[k];
    }
  }
  for (const o of objs) {
    for (const f of [o.signKey, o.symbolKey, o.unitClass, o.unitType]) {
      const k = n140Lookup(N140_ALIASES, f);
      if (k) return NAKAZ140_SUPPORT_SIGNS[k];
    }
  }
  const role = n140Lookup(N140_STRUCTURE_ROLES, ref.structureRole);
  if (role) return NAKAZ140_SUPPORT_SIGNS[role];
  if (typeof ref.kind === "string") {
    const table = ref.unitId !== undefined || ref.carrierId !== undefined ? N140_CARRIER_KINDS : N140_NODE_KINDS;
    const k = n140Lookup(table, ref.kind) ?? (ref.unitId !== undefined ? null : n140Lookup(N140_CARRIER_KINDS, ref.kind));
    if (k) return NAKAZ140_SUPPORT_SIGNS[k];
  }
  return null;
}

function n140Side(ref, opts) {
  let side = opts.affiliation ?? opts.side;
  if (side === undefined && ref && typeof ref === "object") {
    side = ref.affiliation ?? ref.side ?? (ref.symbolSpec && ref.symbolSpec.affiliation);
  }
  return normalizeAffiliation(side);
}

function n140Stroke(color, w) {
  return 'fill="none" stroke="' + color + '" stroke-width="' + fmt(w) + '"' + LINE_STYLE;
}

function n140PennantSvg(glyph, ink) {
  // Вымпел: прямоугольник, под ним полоса, ниже остриё. Остриё — точка привязки (низ знака).
  const x0 = 21, x1 = 43, top = 3, bandTop = 36.5, bandBot = 42.5, tip = 62.5;
  const outline = "M" + x0 + " " + top + " H" + x1 + " V" + bandBot + " L32 " + tip + " L" + x0 + " " + bandBot + " Z";
  const parts = [];
  parts.push('<path class="frame frame-pennant" d="' + outline + '" fill="' + N140_PENNANT_FILL + '" stroke="' + HALO
    + '" stroke-width="' + fmt(FRAME_HALO_W) + '" stroke-opacity="' + HALO_OPACITY + '" stroke-linejoin="round"/>');
  parts.push('<path class="frame frame-pennant" d="' + outline + '" fill="' + N140_PENNANT_FILL + '" stroke="' + ink
    + '" stroke-width="' + fmt(FRAME_W) + '" stroke-linejoin="round"/>');
  parts.push('<path d="M' + x0 + " " + bandTop + " H" + x1 + '" ' + n140Stroke(ink, FRAME_W) + "/>");
  const g = [];
  if (glyph === "mer_cross") {
    g.push('<text x="32" y="15.2" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-weight="700" font-size="9.2" fill="'
      + ink + '">МЕР</text>');
    g.push('<path d="M29.6 18.2 H34.4 V22.6 H38.8 V27.4 H34.4 V31.8 H29.6 V27.4 H25.2 V22.6 H29.6 Z" fill="' + ink + '" stroke="none"/>');
  } else if (glyph === "shell") {
    // Снаряд: купол на вертикальных стенках, основание шире стенок.
    g.push('<path d="M26.6 31.2 V18.2 C26.6 10.2 37.4 10.2 37.4 18.2 V31.2" ' + n140Stroke(ink, 1.9) + "/>");
    g.push('<path d="M23.4 31.2 H40.6" ' + n140Stroke(ink, 1.9) + "/>");
  } else if (glyph === "funnel") {
    // Воронка: перевёрнутый треугольник на вертикальной ножке.
    g.push('<path d="M24.6 9.2 H39.4 L32 21.4 Z" ' + n140Stroke(ink, 1.9) + "/>");
    g.push('<path d="M32 21.4 V32.4" ' + n140Stroke(ink, 1.9) + "/>");
  }
  parts.push('<g class="glyph glyph-n140">' + g.join("") + "</g>");
  return parts.join("");
}

function n140UnitGlyph(glyph, frame, def) {
  const cx = def.cx;
  const cy = def.cy;
  const isDiamond = frame === "hostile";
  let x0, y0, x1, y1, w, h;
  if (isDiamond) {
    x0 = cx - def.dx * 0.5; x1 = cx + def.dx * 0.5;
    y0 = cy - def.dy * 0.5; y1 = cy + def.dy * 0.5;
    w = def.dx; h = def.dy;
  } else {
    w = def.w; h = def.h;
    x0 = cx - w / 2; x1 = cx + w / 2;
    y0 = cy - h / 2; y1 = cy + h / 2;
  }
  if (glyph === "medical_quarters") {
    // Наказ №140, 6.10-002: рамка, разделённая вертикалью и горизонталью на четыре части.
    if (isDiamond) {
      return [
        { type: "line", x1: cx, y1: def.top, x2: cx, y2: def.bottom },
        { type: "line", x1: cx - def.dx, y1: cy, x2: cx + def.dx, y2: cy },
      ];
    }
    return [
      { type: "line", x1: cx, y1: y0, x2: cx, y2: y1 },
      { type: "line", x1: x0, y1: cy, x2: x1, y2: cy },
    ];
  }
  if (glyph === "supply_bar") {
    // Наказ №140, 6.8.5-005 / 6.8.5-007: горизонтальная линия в нижней части рамки.
    const yb = isDiamond ? cy + def.dy * 0.42 : y0 + h * 0.76;
    if (isDiamond) {
      const half = def.dx * (1 - Math.abs(yb - cy) / def.dy);
      return [{ type: "line", x1: cx - half, y1: yb, x2: cx + half, y2: yb }];
    }
    return [{ type: "line", x1: x0, y1: yb, x2: x1, y2: yb }];
  }
  if (glyph === "food_crescent") {
    // Наказ №140, 6.8.5-018: незакрашенный серп, раскрытый вправо, над горизонтальной линией.
    const yb = isDiamond ? cy + def.dy * 0.42 : y0 + h * 0.707;
    const line = n140UnitGlyph("supply_bar", frame, def)[0];
    const X = (u) => fmt(cx + u * (isDiamond ? def.dx * 1.15 : w));
    const bar = { ...line, y1: yb, y2: yb };
    const mid = isDiamond ? cy - def.dy * 0.05 : y0 + h * 0.5;
    const hh = isDiamond ? def.dy * 0.30 : h * 0.159;
    const Y = (v) => fmt(mid + v * hh);
    return [
      bar,
      { type: "path", d: "M" + X(0.048) + " " + Y(-1)
        + " C" + X(-0.001) + " " + Y(-1.02) + " " + X(-0.054) + " " + Y(-0.60) + " " + X(-0.054) + " " + Y(0)
        + " C" + X(-0.054) + " " + Y(0.60) + " " + X(-0.001) + " " + Y(1.02) + " " + X(0.048) + " " + Y(1)
        + " C" + X(0.025) + " " + Y(0.65) + " " + X(0.015) + " " + Y(0.36) + " " + X(0.015) + " " + Y(0)
        + " C" + X(0.015) + " " + Y(-0.36) + " " + X(0.025) + " " + Y(-0.65) + " " + X(0.048) + " " + Y(-1) + " Z",
        fill: "none", strokeWidth: 1.7 },
    ];
  }
  if (glyph === "wheel") {
    // Наказ №140, 6.8.5-003: колесо со спицами.
    const r = Math.min(w, h) * (isDiamond ? 0.3 : 0.27);
    const dx60 = r * 0.866;
    const dy60 = r * 0.5;
    return [
      { type: "circle", cx, cy, r, fill: "none" },
      { type: "line", x1: cx, y1: cy - r, x2: cx, y2: cy + r },
      { type: "line", x1: cx - dx60, y1: cy - dy60, x2: cx + dx60, y2: cy + dy60 },
      { type: "line", x1: cx - dx60, y1: cy + dy60, x2: cx + dx60, y2: cy - dy60 },
    ];
  }
  if (glyph === "repair") {
    // Наказ №140, 6.8.1-008: )—( — дуги выпуклой стороной к линии, раскрыты наружу.
    const hw = Math.min(w, h) * (isDiamond ? 0.42 : 0.36) * 0.82;
    const ch = hw * 0.55;
    const bow = hw * 0.28;
    const bracket = (dir) => {
      // dir = -1 левая скобка, dir = 1 правая; середина дуги соединена с линией.
      const mid = cx + dir * hw;
      const tip = cx + dir * (hw + bow);
      return { type: "path", d: "M" + fmt(tip) + " " + fmt(cy - ch)
        + " C" + fmt(mid) + " " + fmt(cy - ch) + " " + fmt(mid) + " " + fmt(cy - ch * 0.55) + " " + fmt(mid) + " " + fmt(cy)
        + " C" + fmt(mid) + " " + fmt(cy + ch * 0.55) + " " + fmt(mid) + " " + fmt(cy + ch) + " " + fmt(tip) + " " + fmt(cy + ch),
        fill: "none" };
    };
    return [
      { type: "line", x1: cx - hw, y1: cy, x2: cx + hw, y2: cy },
      bracket(-1),
      bracket(1),
    ];
  }
  return [];
}

function n140CircleGlyph(glyph, ink) {
  const prims = [];
  if (glyph === "apc_cross") {
    // Наказ №140, 6.10-013: знак БТР (стойки, основание, двускатная крыша) с крестом внутри.
    prims.push(
      { type: "line", x1: 16, y1: 19, x2: 16, y2: 45 },
      { type: "line", x1: 48, y1: 19, x2: 48, y2: 45 },
      { type: "line", x1: 16, y1: 45, x2: 48, y2: 45 },
      { type: "polyline", points: [[16, 25], [32, 18], [48, 25]] },
    );
    const cross = '<path d="M29.4 27.2 H34.6 V31.6 H39 V36.8 H34.6 V41.2 H29.4 V36.8 H25 V31.6 H29.4 Z" fill="' + ink + '" stroke="none"/>';
    return glyphSvg(prims, { halo: true, strokeColor: ink, strokeWidth: ICON_W, haloWidth: ICON_HALO_W }) + cross;
  }
  // Наказ №140, 6.2.8-009: стойки, основание и вогнутая дуга кузова.
  prims.push(
    { type: "line", x1: 16, y1: 19, x2: 16, y2: 45 },
    { type: "line", x1: 48, y1: 19, x2: 48, y2: 45 },
    { type: "line", x1: 16, y1: 45, x2: 48, y2: 45 },
    { type: "path", d: "M16 21 C16 32 48 32 48 21", fill: "none" },
  );
  return glyphSvg(prims, { halo: true, strokeColor: ink, strokeWidth: ICON_W, haloWidth: ICON_HALO_W });
}

/**
 * SVG знака медицинского или логистического обеспечения по Наказу №140.
 * ref: см. resolveNakaz140SupportSign. Если точного знака нет, бросает RangeError.
 * opts: { affiliation | side, size = 64, label, echelon, status, symbolTone }
 * echelon: для знаков подразделений; undefined — эшелон записи каталога, null — без эшелона.
 */
export function renderNakaz140SupportSvg(ref, opts = {}) {
  opts = opts ?? {};
  const placeholder = n140PlaceholderSvg(ref, opts);
  if (placeholder !== null) return placeholder;
  const member = n140MemberNetworkSvg(ref, opts);
  if (member !== null) return member;
  const sign = resolveNakaz140SupportSign(ref);
  if (!sign) throw new RangeError("No Nakaz 140 support sign for: " + (typeof ref === "string" ? ref : JSON.stringify(ref && (ref.kind ?? ref.orderEntryId ?? ref.unitClass ?? "object"))));
  const size = checkSize(opts);
  const aff = n140Side(ref, opts);
  const tone = resolveSymbolTone(ref, opts);
  const status = statusDigit(opts.status ?? "present");
  const parts = [];
  const byType = sign.symbolCompliance && sign.symbolCompliance.status === "by_type";
  if (byType && ref && typeof ref === "object") {
    try {
      const cur = ref.symbolCompliance;
      if (cur && typeof cur === "object") Object.assign(cur, sign.symbolCompliance);
      else ref.symbolCompliance = { ...sign.symbolCompliance };
    } catch {
      // Замороженный объект не меняем; данные остаются в результате определения знака.
    }
  }
  const head = (extra) => svgOpen(size, ' data-symbol-id="n140_' + sign.key + '" data-order-code="' + sign.orderCode
    + '" data-affiliation="' + aff + '"' + extra + (tone ? ' data-symbol-tone="' + tone + '"' : ""))
    + "<title>" + escapeXml(opts.label ?? sign.labelUk) + "</title>";

  if (sign.frame === "circle") {
    const style = tone ? darkBlueCircleStyle() : AFFILIATION_TABLE[aff];
    const c = CIRCLE_FRAMES.normal;
    parts.push(head(' data-frame="circle"'));
    parts.push(equipmentCircleSvg(style, "normal"));
    const transform = "translate(" + fmt(c.cx) + " " + fmt(c.cy) + ") scale(" + fmt(c.glyphScale) + ") translate(-32 -32)";
    parts.push('<g class="glyph" transform="' + transform + '">' + n140CircleGlyph(sign.glyph, style.ink) + "</g>");
  } else if (sign.frame === "pennant") {
    const style = tone ? darkBlueCircleStyle() : AFFILIATION_TABLE[aff];
    if (isSubSquadUnit(ref, opts)) {
      const ech = subSquadEchelon(ref, opts);
      parts.push(head(' data-frame="pennant" data-anchor="tip"'));
      parts.push('<g transform="translate(32 62.5) scale(0.8235) translate(-32 -62.5)">'
        + n140PennantSvg(sign.glyph, style.ink) + "</g>");
      parts.push(echelonSvg(ech, "pennant", "echelon"));
    } else {
      parts.push(head(' data-frame="pennant" data-anchor="tip"'));
      parts.push(n140PennantSvg(sign.glyph, style.ink));
    }
  } else {
    const style = tone ? darkBlueUnitStyle() : AFFILIATION_TABLE[aff];
    let ech = byType && sign.echelon ? sign.echelon
      : opts.echelon !== undefined ? opts.echelon
      : (ref && typeof ref === "object" && ref.echelon !== undefined ? ref.echelon : sign.echelon);
    ech = isSubSquadUnit(ref, opts) ? subSquadEchelon(ref, opts) : echelonOf(ech);
    const variant = ech ? "echelon" : "normal";
    const def = UNIT_FRAMES[style.frame][variant];
    parts.push(head(' data-frame="' + style.frame + '"' + (ech ? ' data-echelon="' + ech + '"' : "")));
    parts.push(unitFrameSvg(style.frame, style, variant));
    parts.push('<g class="glyph glyph-unit glyph-n140">' + glyphSvg(n140UnitGlyph(sign.glyph, style.frame, def),
      { halo: false, strokeColor: INK, strokeWidth: UNIT_ICON_W }) + "</g>");
    parts.push(echelonSvg(ech, style.frame, variant));
  }
  parts.push(statusOverlaySvg(status));
  parts.push("</svg>");
  return parts.filter((s) => s !== "").join("");
}

// Какие ссылки подразделений перенаправляются на знаки Наказа №140.
// "logistics" остаётся прежним знаком, чтобы не менять уже используемую отрисовку.
const N140_UNIT_KEYS = new Set(["medical", "medical_unit", "supply", "supply_unit", "maintenance",
  "battalion_medical_point", "battalion_medical", "medical_point", "automobile_platoon", "motor_platoon",
  "repair_recovery_unit", "repair_base"]);

function n140UnitSupportSign(unit) {
  if (typeof unit === "string") {
    const k = unit.trim().toLowerCase();
    if (N140_UNIT_KEYS.has(k) || /^6\.[0-9]/.test(k)) return resolveNakaz140SupportSign(k) ? k : null;
    return null;
  }
  if (!unit || typeof unit !== "object") return null;
  for (const f of [unit.orderEntryId, unit.orderCode]) {
    if (typeof f === "string" && resolveNakaz140SupportSign(f)) return f;
  }
  for (const f of [unit.unitClass, unit.unitType, unit.symbolKey]) {
    if (typeof f === "string" && N140_UNIT_KEYS.has(f.trim().toLowerCase())) return f;
  }
  const icon = unit.symbolSpec && unit.symbolSpec.icon;
  if (typeof icon === "string" && (icon === "medical" || icon === "supply")) return icon;
  if (typeof unit.structureRole === "string" && n140Lookup(N140_STRUCTURE_ROLES, unit.structureRole)) return { structureRole: unit.structureRole };
  return null;
}

function n140VehicleSupportSign(vehicle) {
  if (typeof vehicle === "string") {
    const k = vehicle.trim().toLowerCase();
    if (["sanitary_apc", "sanitary_btr", "medical_apc", "automobile", "6.10-013", "6.2.8-009"].includes(k)) return k;
    return null;
  }
  if (!vehicle || typeof vehicle !== "object") return null;
  for (const f of [vehicle.orderEntryId, vehicle.orderCode, vehicle.symbol && vehicle.symbol.orderEntryId]) {
    if (typeof f === "string" && ["6.10-013", "6.2.8-009"].includes(f.trim())) return f;
  }
  for (const f of [vehicle.equipmentClass, vehicle.vehicleClass, vehicle.symbolKey]) {
    if (typeof f === "string" && ["sanitary_apc", "sanitary_btr", "medical_apc", "automobile"].includes(f.trim().toLowerCase())) return f;
  }
  if (typeof vehicle.kind === "string" && vehicle.unitId !== undefined && n140Lookup(N140_CARRIER_KINDS, vehicle.kind)) return vehicle;
  return null;
}

function n140ExplicitSupportRef(target) {
  if (typeof target === "string") return true;
  if (!target || typeof target !== "object") return false;
  if (n140UnitSupportSign(target)) return true;
  if (n140VehicleSupportSign(target)) return true;
  for (const o of [target, target.symbol, target.symbolSpec, target.symbolCompliance]) {
    if (o && typeof o === "object" && [o.orderEntryId, o.orderCode, o.nakaz140Code, o.signKey].some((f) => typeof f === "string" && resolveNakaz140SupportSign(f))) return true;
  }
  if (typeof target.kind === "string" && resolveNakaz140SupportSign(target)) return true;
  return false;
}

// ---------- Объекты, для которых в Наказе №140 нет знака ----------
// Нейтральная заглушка: простая рамка цвета стороны и короткий текст, без значка другого объекта.

const N140_MISSING = Object.freeze({
  company_medical_post: Object.freeze({ label: "Мед. пост роты", lines: Object.freeze(["Мед. пост", "роты"]) }),
  food_point: Object.freeze({ label: "Пункт прод.", lines: Object.freeze(["Пункт", "прод."]) }),
  field_trains: Object.freeze({ label: "Бат. тыл", lines: Object.freeze(["Бат. тыл"]) }),
  zvrez: Object.freeze({ label: "ЗВРез", lines: Object.freeze(["ЗВРез"]) }),
  armour_group: Object.freeze({ label: "Бронегруппа", lines: Object.freeze(["Бронегруппа"]) }),
});

const N140_MISSING_ALIASES = Object.freeze({
  zvrez: "zvrez",
  zvrez_company: "zvrez_company",
  zvrez_battalion: "zvrez_battalion",
  "зврез": "zvrez",
  "загальновійськовий резерв": "zvrez",
  "общевойсковой резерв": "zvrez",
  "зведений резерв": "zvrez",
  armour_group: "armour_group",
  armor_group: "armour_group",
  armour_company: "armour_group",
  armour_battalion: "armour_group",
  armor_battalion: "armour_group",
  "бронегрупа": "armour_group",
  "бронегруппа": "armour_group",
  "бнг": "armour_group",
});

function n140MissingKey(ref) {
  const look = (v) => {
    const k = n140Lookup(N140_MISSING_ALIASES, v);
    if (k === "zvrez_company" || k === "zvrez_battalion") return "zvrez";
    return k;
  };
  if (typeof ref === "string") return look(ref);
  if (!ref || typeof ref !== "object") return null;
  for (const o of [ref, ref.symbol, ref.symbolSpec, ref.symbolCompliance]) {
    if (!o || typeof o !== "object") continue;
    for (const f of [o.kind, o.unitClass, o.unitType, o.symbolKey, o.signKey, o.structureRole, o.orderDesignationUk]) {
      const k = look(f);
      if (k) return k;
    }
  }
  return null;
}

function n140MarkMissing(ref) {
  if (!ref || typeof ref !== "object") return;
  try {
    const cur = ref.symbolCompliance;
    if (cur && typeof cur === "object") {
      if (cur.status !== "missing_in_order") cur.status = "missing_in_order";
    } else if (cur !== "missing_in_order") {
      ref.symbolCompliance = "missing_in_order";
    }
  } catch {
    // Замороженный объект не меняем.
  }
}

function n140PlaceholderSvg(ref, opts) {
  const key = n140MissingKey(ref);
  if (!key) return null;
  const info = N140_MISSING[key];
  n140MarkMissing(ref);
  let aff = "friendly";
  try { aff = n140Side(ref, opts); } catch { aff = "unknown"; }
  const tone = resolveSymbolTone(ref, opts);
  const style = tone ? darkBlueUnitStyle() : AFFILIATION_TABLE[aff];
  const ink = tone ? DARK_BLUE_TONE_COLORS.circleInk : style.ink;
  const sub = isSubSquadUnit(ref, opts);
  const variant = sub ? "echelon" : "normal";
  const def = UNIT_FRAMES[style.frame][variant];
  const shape = frameShape(def);
  const rawSize = opts.size;
  const size = typeof rawSize === "number" && Number.isFinite(rawSize) && rawSize > 0 ? rawSize : 64;
  const lines = info.lines;
  const maxW = style.frame === "hostile" ? (lines.length > 1 ? 34 : 40) : (style.frame === "friendly" ? 46 : 28);
  const parts = [];
  parts.push(svgOpen(size, ' data-symbol-id="n140_placeholder_' + key + '"'
    + ' data-affiliation="' + aff + '" data-frame="' + style.frame + '"'
    + (tone ? ' data-symbol-tone="' + tone + '"' : "")));
  parts.push("<title>" + escapeXml(info.label) + "</title>");
  parts.push(shape + ' class="frame-halo" fill="none" stroke="' + HALO + '" stroke-width="' + fmt(FRAME_HALO_W)
    + '" stroke-opacity="' + HALO_OPACITY + '" stroke-linejoin="round"/>');
  parts.push(shape + ' class="frame frame-' + style.frame + ' frame-placeholder" fill="' + HALO + '" stroke="' + ink
    + '" stroke-width="' + fmt(FRAME_W) + '"' + (style.dashed ? ' stroke-dasharray="4 3"' : "") + ' stroke-linejoin="round"/>');
  const text = [];
  lines.forEach((line, i) => {
    const natural = line.length * 0.62;
    const fs = Math.min(11, maxW / natural);
    const y = def.cy + (i - (lines.length - 1) / 2) * 11;
    text.push('<text x="' + fmt(def.cx) + '" y="' + fmt(y) + '" text-anchor="middle" dominant-baseline="central"'
      + ' font-family="Arial, Helvetica, sans-serif" font-weight="700" font-size="' + fmt(fs) + '" fill="' + ink + '"'
      + ' textLength="' + fmt(Math.min(maxW, natural * fs)) + '" lengthAdjust="spacingAndGlyphs">'
      + escapeXml(line) + "</text>");
  });
  parts.push('<g class="placeholder-label">' + text.join("") + "</g>");
  if (sub) parts.push(echelonSvg(subSquadEchelon(ref, opts), style.frame, variant));
  parts.push("</svg>");
  return parts.join("");
}

// Узлы и перевозчики, которые сохраняют знак своего подразделения или своей машины.
function n140MemberNetworkSvg(ref, opts) {
  if (!ref || typeof ref !== "object" || !ref.symbol || typeof ref.symbol !== "object") return null;
  const sym = ref.symbol;
  const isUnit = ref.kind === "platoon_position" && sym.status === "member_unit";
  const isVehicle = ref.kind === "company_vehicle" && sym.kind === "equipment";
  if (!isUnit && !isVehicle) return null;
  const side = opts.affiliation ?? opts.side ?? ref.affiliation ?? ref.side ?? (ref.symbolSpec && ref.symbolSpec.affiliation);
  const o = { ...opts, affiliation: side };
  const tone = resolveSymbolTone(ref, opts);
  if (tone) o.symbolTone = tone;
  delete o.kind;
  if (isUnit) {
    return renderUnitSvg({
      unitClass: sym.unitClass ?? sym.icon,
      echelon: isSubSquadUnit(ref, opts) ? subSquadEchelon(ref, opts) : opts.echelon ?? sym.echelon ?? ref.echelon,
    }, o);
  }
  const vehicle = {};
  const profile = typeof sym.profileId === "string" ? sym.profileId : null;
  if (typeof sym.equipmentClass === "string") vehicle.equipmentClass = sym.equipmentClass;
  if (profile) vehicle.profileId = profile;
  return renderVehicleSvg(vehicle, o);
}

// ---------- Обозначения по типу объекта ----------
const N140_BY_TYPE_NOTE = "знак за типом, не точна відповідність";
const N140_FOOD_STORAGE = Object.freeze({
  key: "food_storage", orderCode: "6.8.5-018", labelUk: "Продовольчий склад",
  frame: "unit", glyph: "food_crescent", echelon: null,
});

function n140ByTypeDescriptor(key, base, labelUk, echelon) {
  const symbolCompliance = Object.freeze({ status: "by_type", note: N140_BY_TYPE_NOTE });
  return Object.freeze({ ...base, key, labelUk, echelon, symbolCompliance });
}

const N140_BY_TYPE = Object.freeze({
  company_medical_post: n140ByTypeDescriptor("company_medical_post", NAKAZ140_SUPPORT_SIGNS.battalion_medical_point, "Медичний пост роти", "company"),
  food_point: n140ByTypeDescriptor("food_point", N140_FOOD_STORAGE, "Продовольчий пункт", null),
  company_supply_point: n140ByTypeDescriptor("company_supply_point", NAKAZ140_SUPPORT_SIGNS.combat_supply_point, "Пункт боєпостачання роти", null),
  field_trains: n140ByTypeDescriptor("field_trains",
    { ...NAKAZ140_SUPPORT_SIGNS.supply_unit, orderCode: "6.8.5-005" }, "Склад батальйону (польовий тил)", "battalion"),
  supply_ammo: n140ByTypeDescriptor("supply_ammo", NAKAZ140_SUPPORT_SIGNS.combat_supply_point, "Пункт бойового постачання", null),
  supply_fuel: n140ByTypeDescriptor("supply_fuel", NAKAZ140_SUPPORT_SIGNS.fuel_refuel_point, "Пункт заправки ПММ", null),
});

const N140_BY_TYPE_ALIASES = Object.freeze({
  company_medical_post: "company_medical_post",
  "медичний пост роти": "company_medical_post",
  "медицинский пост роты": "company_medical_post",
  "мпр": "company_medical_post",
  food_point: "food_point",
  "пункт продовольства": "food_point",
  "продовольчий пункт": "food_point",
  "пункт питания": "food_point",
  company_supply_point: "company_supply_point",
  "пункт боєпостачання роти": "company_supply_point",
  field_trains: "field_trains",
  battalion_field_trains: "field_trains",
  "батальйонний тил": "field_trains",
  "батальонный тыл": "field_trains",
  "польовий тил": "field_trains",
  "полевой тыл батальона": "field_trains",
  "склад батальйону (польовий тил)": "field_trains",
});

const N140_SUPPLY_TYPES = Object.freeze({
  food: "food_point", provisions: "food_point",
  ammo: "supply_ammo", ammunition: "supply_ammo",
  fuel: "supply_fuel",
});

function n140ByTypeSign(ref) {
  const look = (v) => {
    const k = n140Lookup(N140_BY_TYPE_ALIASES, v);
    return k ? N140_BY_TYPE[k] : null;
  };
  if (typeof ref === "string") return look(ref);
  if (!ref || typeof ref !== "object") return null;
  const objs = [ref, ref.symbol, ref.symbolSpec, ref.symbolCompliance].filter((o) => o && typeof o === "object");
  for (const o of objs) {
    for (const f of [o.kind, o.unitClass, o.unitType, o.symbolKey, o.signKey, o.structureRole, o.orderDesignationUk]) {
      const d = look(f);
      if (d) return d;
    }
  }
  if (ref.kind === "supply_point" || ref.kind === "supply_node") {
    for (const o of objs) {
      const k = n140Lookup(N140_SUPPLY_TYPES, o.supplyType ?? o.cargoType ?? o.cargo);
      if (k) return N140_BY_TYPE[k];
    }
  }
  return null;
}
