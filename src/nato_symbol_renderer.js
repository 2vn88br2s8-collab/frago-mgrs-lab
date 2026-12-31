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

function echelonOf(value) {
  if (value === undefined || value === null || value === "" || value === "none") return null;
  const v = String(value).toLowerCase();
  const table = SYMBOLS.echelons ?? {};
  if (Object.prototype.hasOwnProperty.call(table, v)) return v;
  for (const [k, e] of Object.entries(table)) if (e.code === v) return k;
  const ru = { team: ["расчет", "расчёт", "экипаж"], squad: ["отделение"], section: ["секция"], platoon: ["взвод"],
    company: ["рота", "батарея"], battalion: ["батальон", "дивизион"] };
  for (const [k, list] of Object.entries(ru)) if (list.includes(v)) return k;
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
  const ech = echelonOf(echelon);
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
  const def = UNIT_FRAMES[frame][variant];
  const top = def.top;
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
    const r = 3.1;
    const cy = Math.max(r + 1.6, top - r - 2.8);
    out.push('<circle cx="' + cx + '" cy="' + fmt(cy) + '" r="' + fmt(r) + '" fill="none"' + haloS + "/>");
    out.push('<line x1="' + fmt(cx - 4) + '" y1="' + fmt(cy + 4) + '" x2="' + fmt(cx + 4) + '" y2="' + fmt(cy - 4) + '"' + haloS + "/>");
    out.push('<circle cx="' + cx + '" cy="' + fmt(cy) + '" r="' + fmt(r) + '" fill="none"' + inkS + "/>");
    out.push('<line x1="' + fmt(cx - 4) + '" y1="' + fmt(cy + 4) + '" x2="' + fmt(cx + 4) + '" y2="' + fmt(cy - 4) + '"' + inkS + "/>");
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
