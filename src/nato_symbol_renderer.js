// Векторный рендерер тактических знаков NATO APP-6D / MIL-STD-2525D
// (знаковая система ЗСУ, наказ № 140 від 11.09.2020; в задании встречается обозначение «Наказ №40»).
// Боец обозначается знаком оружия в руках (без портретов и без имён), техника — знаком класса
// с рамкой принадлежности и амплификатором подвижности, подразделение — рамкой, значком рода войск,
// знаком эшелона и (для штаба) древком. Чистые детерминированные функции.
//
// Визуальный стиль: заливка рамки по принадлежности (наказ № 140, табл. 6), чёрное обрамление и
// чёрные значки, белая контрастная подложка-ореол вокруг рамки, значка и амплификаторов — чтобы знак
// читался на топооснове OpenTopoMap/OSM и при малых размерах (24–48 px). Цвет обводки принадлежности
// сохранён в атрибуте data-affiliation-color (совместимость с прежними потребителями).
import { readFileSync } from "node:fs";

const SYMBOLS = JSON.parse(readFileSync(new URL("../data/nato_weapon_symbols.json", import.meta.url), "utf8"));
const PROFILES = JSON.parse(readFileSync(new URL("../data/physical_profiles.json", import.meta.url), "utf8"));

/** Обозначение стандарта, совместимое с physics_model.js и soldier_model.js. */
export const STANDARD = "NATO_APP6_T40";

const AFFILIATION_TABLE = Object.freeze({
  pending: { identity: "0", frame: "unknown", dashed: true, fill: "#FFFF80", stroke: "#8A8A00" },
  unknown: { identity: "1", frame: "unknown", dashed: false, fill: "#FFFF80", stroke: "#8A8A00" },
  assumed_friendly: { identity: "2", frame: "friendly", dashed: true, fill: "#80E0FF", stroke: "#005599" },
  friendly: { identity: "3", frame: "friendly", dashed: false, fill: "#80E0FF", stroke: "#005599" },
  neutral: { identity: "4", frame: "neutral", dashed: false, fill: "#AAFFAA", stroke: "#007A00" },
  suspect: { identity: "5", frame: "hostile", dashed: true, fill: "#FF8080", stroke: "#990000" },
  hostile: { identity: "6", frame: "hostile", dashed: false, fill: "#FF8080", stroke: "#990000" },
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

/** Эшелоны подразделений (поле B, табл. 8): код амплификатора SIDC, знак и подпись. */
export const ECHELON_CODES = Object.freeze(Object.fromEntries(
  Object.entries(SYMBOLS.echelons ?? {}).map(([k, v]) => [k, Object.freeze({ ...v })]),
));

/** Классы подразделений: значок рода войск и код сущности набора символов 10. */
export const UNIT_CLASSES = Object.freeze(Object.fromEntries(
  Object.entries(SYMBOLS.unitClasses ?? {}).map(([k, v]) => [k, Object.freeze({ ...v })]),
));

const INK = "#000000";
const HALO = "#FFFFFF";
const HALO_OPACITY = "0.92";
const FRAME_W = 2.2;
const FRAME_HALO_W = 5.4;
const ICON_W = 2.6;
const ICON_HALO_W = 5.2;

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

/** Значок: белая подложка-ореол под каждым примитивом, затем чёрный штрих. halo=false — без подложки. */
function glyphSvg(prims, halo = true) {
  const under = [];
  const over = [];
  for (const p of prims) {
    const shape = primitiveShape(p);
    const filled = p.fill === "ink" || (typeof p.fill === "string" && p.fill !== "none");
    const fill = p.fill === "ink" ? INK : (p.fill ?? "none");
    if (halo) {
      under.push(shape + ' fill="' + (filled ? HALO : "none") + '" stroke="' + HALO + '" stroke-width="' + fmt(ICON_HALO_W)
        + '" stroke-opacity="' + HALO_OPACITY + '"' + LINE_STYLE + "/>");
    }
    over.push(shape + ' fill="' + fill + '" stroke="' + INK + '" stroke-width="' + fmt(p.strokeWidth ?? ICON_W) + '"' + LINE_STYLE + "/>");
  }
  return under.join("") + over.join("");
}

// Рамки в координатах 0..64. Пропорции по наказу № 140 (табл. 7): прямоугольник 1,5:1, ромб 1,44:1,44,
// квадрат 1,1:1,1, четырёхлистник 1,44:1,44. Вариант "low" сдвинут вверх — место под амплификатор подвижности.
const FRAMES = {
  friendly: {
    normal: { tag: "rect", a: { x: 6, y: 16, width: 52, height: 34.67 }, box: [6, 16, 58, 50.67] },
    low: { tag: "rect", a: { x: 7, y: 10, width: 50, height: 33.33 }, box: [7, 10, 57, 43.33] },
  },
  hostile: {
    normal: { tag: "polygon", points: [[32, 5], [57, 32], [32, 59], [7, 32]], box: [19.5, 18.5, 44.5, 45.5] },
    low: { tag: "polygon", points: [[32, 3.5], [53.5, 25], [32, 46.5], [10.5, 25]], box: [21.75, 14.25, 42.25, 35.75] },
  },
  neutral: {
    normal: { tag: "rect", a: { x: 12.5, y: 12.5, width: 39, height: 39 }, box: [12.5, 12.5, 51.5, 51.5] },
    low: { tag: "rect", a: { x: 14.5, y: 7.5, width: 35, height: 35 }, box: [14.5, 7.5, 49.5, 42.5] },
  },
  unknown: {
    normal: { tag: "path", d: "M21.5 15.5 C8.5 15.5 8.5 32 21.5 32 C8.5 32 8.5 48.5 21.5 48.5 C21.5 61.5 42.5 61.5 42.5 48.5 C55.5 48.5 55.5 32 42.5 32 C55.5 32 55.5 15.5 42.5 15.5 C42.5 2.5 21.5 2.5 21.5 15.5 Z", box: [17, 15, 47, 49] },
    low: { tag: "path", d: "M23 12.5 C12.5 12.5 12.5 25.5 23 25.5 C12.5 25.5 12.5 38.5 23 38.5 C23 49 41 49 41 38.5 C51.5 38.5 51.5 25.5 41 25.5 C51.5 25.5 51.5 12.5 41 12.5 C41 2 23 2 23 12.5 Z", box: [19.5, 11, 44.5, 39.5] },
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

function frameSvg(frame, style, variant) {
  const def = FRAMES[frame][variant];
  const shape = frameShape(def);
  const dash = style.dashed ? ' stroke-dasharray="4 3"' : "";
  return shape + ' class="frame-halo" fill="none" stroke="' + HALO + '" stroke-width="' + fmt(FRAME_HALO_W)
    + '" stroke-opacity="' + HALO_OPACITY + '" stroke-linejoin="round"/>'
    + shape + ' class="frame frame-' + frame + '" data-affiliation-color="' + style.stroke + '" fill="' + style.fill
    + '" stroke="' + INK + '" stroke-width="' + fmt(FRAME_W) + '"' + dash + ' stroke-linejoin="round"/>';
}

/** Нижняя кромка рамки в точке x (для присоединения амплификатора подвижности). */
function frameBottomAt(frame, variant, x) {
  const def = FRAMES[frame][variant];
  if (def.tag === "rect") return def.a.y + def.a.height;
  if (frame === "hostile") {
    const p = def.points; // [top, right, bottom, left]
    const cx = p[0][0];
    const halfW = p[1][0] - cx;
    const t = Math.min(1, Math.abs(x - cx) / halfW);
    return p[2][1] - t * (p[2][1] - p[1][1]);
  }
  // четырёхлистник: нижняя доля — круг радиуса ~ (низ - центр доли)
  return variant === "low" ? 49 : 61.5;
}

function mobilitySvg(code, frame, variant) {
  const stroke = 'fill="none" stroke="' + INK + '" stroke-width="2"' + LINE_STYLE;
  const haloStroke = 'fill="none" stroke="' + HALO + '" stroke-width="4.6" stroke-opacity="' + HALO_OPACITY + '"' + LINE_STYLE;
  const haloFill = 'fill="' + HALO + '" fill-opacity="' + HALO_OPACITY + '" stroke="' + HALO + '" stroke-width="4.6" stroke-opacity="' + HALO_OPACITY + '"' + LINE_STYLE;
  const wheelFill = 'fill="' + HALO + '" stroke="' + INK + '" stroke-width="2"';
  const cls = {
    "33": "mobility mobility-tracked",
    "31": "mobility mobility-wheeled mobility-wheeled-limited",
    "32": "mobility mobility-wheeled mobility-wheeled-cross-country",
    "34": "mobility mobility-wheeled-tracked",
    "35": "mobility mobility-towed",
  }[code];
  if (!cls) return "";
  // Верх амплификатора — сразу под самой нижней точкой рамки (с учётом ореола), но не ниже 54.5.
  const lowest = frame === "hostile" ? FRAMES.hostile[variant].points[2][1]
    : frame === "unknown" ? (variant === "low" ? 49 : 61.5)
      : frameBottomAt(frame, variant, 32);
  const top = Math.min(54.5, lowest + 4.2);
  let body = "";
  let under = "";
  let attachX = [32];
  if (code === "33") {
    const d = '<rect x="19" y="' + fmt(top) + '" width="26" height="8" rx="4"';
    under = d + " " + haloFill + "/>";
    body = d + ' fill="none" stroke="' + INK + '" stroke-width="2"/>';
  } else if (code === "31" || code === "35") {
    const r = 3.6;
    const cy = top + r;
    const wheels = [25.5, 38.5];
    attachX = wheels;
    const line = code === "31"
      ? '<path d="M' + fmt(wheels[0]) + " " + fmt(top) + " H" + fmt(wheels[1]) + '"'
      : '<path d="M' + fmt(wheels[0] + r) + " " + fmt(cy) + " H" + fmt(wheels[1] - r) + '"';
    under = line + " " + haloStroke + "/>" + wheels.map((x) => '<circle cx="' + fmt(x) + '" cy="' + fmt(cy) + '" r="' + fmt(r) + '" ' + haloFill + "/>").join("");
    body = line + " " + stroke + "/>" + wheels.map((x) => '<circle cx="' + fmt(x) + '" cy="' + fmt(cy) + '" r="' + fmt(r) + '" ' + wheelFill + "/>").join("");
  } else if (code === "32") {
    const r = 3.4;
    const cy = top + r;
    const wheels = [22.5, 32, 41.5];
    under = wheels.map((x) => '<circle cx="' + fmt(x) + '" cy="' + fmt(cy) + '" r="' + fmt(r) + '" ' + haloFill + "/>").join("");
    body = wheels.map((x) => '<circle cx="' + fmt(x) + '" cy="' + fmt(cy) + '" r="' + fmt(r) + '" ' + wheelFill + "/>").join("");
  } else if (code === "34") {
    const d = '<rect x="25" y="' + fmt(top) + '" width="22" height="8" rx="4"';
    under = d + " " + haloFill + '/><circle cx="20" cy="' + fmt(top + 4) + '" r="3.4" ' + haloFill + "/>";
    body = d + ' fill="none" stroke="' + INK + '" stroke-width="2"/><circle cx="20" cy="' + fmt(top + 4) + '" r="3.4" ' + wheelFill + "/>";
  }
  // стойки, присоединяющие амплификатор к нижней кромке рамки
  let stems = "";
  let stemsUnder = "";
  for (const x of attachX) {
    const yb = frameBottomAt(frame, variant, x);
    if (top - yb > 0.3) {
      const l = '<line x1="' + fmt(x) + '" y1="' + fmt(yb - 0.6) + '" x2="' + fmt(x) + '" y2="' + fmt(top + 0.4) + '"';
      stemsUnder += l + " " + haloStroke + "/>";
      stems += l + ' stroke="' + INK + '" stroke-width="2" stroke-linecap="butt"/>';
    }
  }
  return '<g class="' + cls + '">' + stemsUnder + under + stems + body + "</g>";
}

function statusOverlaySvg(status) {
  if (status === "3") return '<g class="status status-damaged"><line x1="14" y1="50" x2="50" y2="14" stroke="' + HALO + '" stroke-width="5.5" stroke-opacity="' + HALO_OPACITY + '"/><line x1="14" y1="50" x2="50" y2="14" stroke="#B36B00" stroke-width="2.8" stroke-linecap="round"/></g>';
  if (status === "4") return '<g class="status status-destroyed"><g stroke="' + HALO + '" stroke-width="6.5" stroke-opacity="' + HALO_OPACITY + '" stroke-linecap="round"><line x1="12" y1="12" x2="52" y2="52"/><line x1="52" y1="12" x2="12" y2="52"/></g><g stroke="#990000" stroke-width="3.2" stroke-linecap="round"><line x1="12" y1="12" x2="52" y2="52"/><line x1="52" y1="12" x2="12" y2="52"/></g></g>';
  if (status === "1") return '<rect class="status status-planned" x="8" y="16" width="48" height="32" fill="none" stroke="' + INK + '" stroke-width="1.5" stroke-dasharray="3 3"/>';
  return "";
}

/** Маркер ранения / TCCC: wounded (жёлтая полоса), critical (красный крест), kia (чёрный X). Верхний правый угол. */
function woundMarkerSvg(level) {
  if (!level) return "";
  if (level === "kia") {
    return '<g class="marker marker-kia" data-marker="kia" stroke-linecap="round"><g stroke="' + HALO + '" stroke-width="6"><line x1="50.5" y1="2.5" x2="61.5" y2="13.5"/><line x1="61.5" y1="2.5" x2="50.5" y2="13.5"/></g><g stroke="' + INK + '" stroke-width="3"><line x1="50.5" y1="2.5" x2="61.5" y2="13.5"/><line x1="61.5" y1="2.5" x2="50.5" y2="13.5"/></g></g>';
  }
  if (level === "critical") {
    return '<g class="marker marker-critical" data-marker="critical"><rect x="49" y="1" width="14" height="14" rx="1.5" fill="#FFFFFF" stroke="' + HALO + '" stroke-width="3.5" stroke-opacity="' + HALO_OPACITY + '"/><rect x="49" y="1" width="14" height="14" rx="1.5" fill="#FFFFFF" stroke="#990000" stroke-width="1.6"/><path d="M56 3.5 v9 M51.5 8 h9" stroke="#D00000" stroke-width="3" stroke-linecap="butt"/></g>';
  }
  return '<g class="marker marker-wounded" data-marker="wounded"><rect x="48.5" y="3" width="14.5" height="8" rx="1.5" fill="#FFD24D" stroke="' + HALO + '" stroke-width="3.5" stroke-opacity="' + HALO_OPACITY + '"/><rect x="48.5" y="3" width="14.5" height="8" rx="1.5" fill="#FFD24D" stroke="#6B5400" stroke-width="1.4"/></g>';
}

/** Маркер медика: красный крест на белом квадрате. Верхний левый угол. */
function medicMarkerSvg() {
  return '<g class="marker marker-medic" data-marker="medic"><rect x="1" y="1" width="14" height="14" rx="1.5" fill="#FFFFFF" stroke="' + HALO + '" stroke-width="3.5" stroke-opacity="' + HALO_OPACITY + '"/><rect x="1" y="1" width="14" height="14" rx="1.5" fill="#FFFFFF" stroke="#990000" stroke-width="1.6"/><path d="M8 3.5 v9 M3.5 8 h9" stroke="#D00000" stroke-width="2.8" stroke-linecap="butt"/></g>';
}

function woundLevelOf(soldier, opts) {
  if (opts.woundMarker === false) return null;
  if (typeof opts.woundMarker === "string") return opts.woundMarker === "none" ? null : opts.woundMarker;
  const st = soldier && soldier.statuses ? soldier.statuses : {};
  const cs = soldier?.casualtyStatus ?? st.casualtyStatus;
  if (cs === "dead" || cs === "kia" || soldier?.kia === true) return "kia";
  const wl = soldier?.woundLevel ?? st.woundLevel ?? "none";
  if (wl === "severe" || wl === "critical" || cs === "wounded_incapacitated") return "critical";
  if (wl === "light" || wl === "moderate" || (typeof cs === "string" && cs.startsWith("wounded"))) return "wounded";
  return null;
}

function isMedicOf(soldier, opts) {
  if (typeof opts.medic === "boolean") return opts.medic;
  if (!soldier || typeof soldier !== "object") return false;
  return soldier.isMedic === true || soldier.isPlatoonMedic === true || soldier.billetId === "platoon_medic"
    || soldier.role === "medic";
}

function svgOpen(size, attrs) {
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + fmt(size) + '" height="' + fmt(size)
    + '" viewBox="0 0 64 64"' + attrs + ' role="img" shape-rendering="geometricPrecision">';
}

function checkSize(opts) {
  const size = opts.size ?? 64;
  if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) throw new RangeError("size must be a positive number");
  return size;
}

function checkHeading(heading) {
  if (typeof heading !== "number" || !Number.isFinite(heading)) throw new TypeError("headingDeg must be a finite number");
  return ((heading % 360) + 360) % 360;
}

/** Масштаб значка, чтобы он вписался в безопасную область рамки (с полями). */
function fitScale(prims, box, pad) {
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  const add = (x, y) => { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); };
  for (const p of prims) {
    if (p.type === "line") { add(p.x1, p.y1); add(p.x2, p.y2); }
    else if (p.type === "circle") { add(p.cx - p.r, p.cy - p.r); add(p.cx + p.r, p.cy + p.r); }
    else if (p.type === "rect") { add(p.x, p.y); add(p.x + p.width, p.y + p.height); }
    else if (p.type === "polygon" || p.type === "polyline") for (const q of p.points) add(q[0], q[1]);
    else if (p.type === "path") {
      const nums = (p.d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
      for (let i = 0; i + 1 < nums.length; i += 2) add(nums[i], nums[i + 1]);
    }
  }
  if (!Number.isFinite(minX)) return { scale: 1, cx: 32, cy: 32 };
  const w = Math.max(1, maxX - minX) + ICON_W;
  const h = Math.max(1, maxY - minY) + ICON_W;
  const bw = box[2] - box[0] - pad * 2;
  const bh = box[3] - box[1] - pad * 2;
  return { scale: Math.min(bw / w, bh / h, 1.05), cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
}

function renderSymbol(symbol, opts, markers) {
  const size = checkSize(opts);
  const h = checkHeading(opts.headingDeg ?? 0);
  const aff = normalizeAffiliation(opts.affiliation ?? symbol.affiliation);
  const style = AFFILIATION_TABLE[aff];
  const frameDefault = symbol.kind === "control_measure" ? false : true;
  const frameOn = opts.showFrame ?? frameDefault;
  const showMobility = opts.showMobility ?? (symbol.mobilityCode !== "00");
  const mobilityOn = showMobility && symbol.mobilityCode !== "00" && Boolean(MOBILITY_CODES[symbol.mobilityCode]) && symbol.mobilityCode !== "00";
  const status = statusDigit(opts.status ?? "present");
  const sidc = buildSidc({
    affiliation: aff, symbolSet: symbol.symbolSet, entityCode: symbol.entityCode,
    mobilityCode: symbol.mobilityCode, status: opts.status ?? "present",
  });
  const variant = mobilityOn && frameOn ? "low" : "normal";
  const parts = [];
  parts.push(svgOpen(size, ' data-symbol-id="' + escapeXml(symbol.symbolId) + '" data-sidc="' + sidc
    + '" data-affiliation="' + aff + '"'));
  parts.push("<title>" + escapeXml(opts.label ?? symbol.labelRu ?? symbol.symbolId) + "</title>");
  if (frameOn) parts.push(frameSvg(style.frame, style, variant));
  const prims = (symbol.geometry && symbol.geometry.primitives) || [];
  const glyph = glyphSvg(prims, !frameOn);
  let transform;
  const rot = h === 0 ? "" : " rotate(" + fmt(h) + ")";
  if (frameOn) {
    const box = FRAMES[style.frame][variant].box;
    const fit = fitScale(prims, box, style.frame === "friendly" ? 1.4 : 1.0);
    const tx = (box[0] + box[2]) / 2;
    const ty = (box[1] + box[3]) / 2;
    transform = "translate(" + fmt(tx) + " " + fmt(ty) + ")" + rot + " scale(" + fmt(fit.scale) + ") translate(" + fmt(-fit.cx) + " " + fmt(-fit.cy) + ")";
  } else {
    transform = "translate(32 32)" + rot + " scale(0.92) translate(-32 -32)";
  }
  parts.push('<g class="glyph" transform="' + transform + '">' + glyph + "</g>");
  if (mobilityOn) parts.push(mobilitySvg(symbol.mobilityCode, frameOn ? style.frame : "friendly", variant));
  parts.push(statusOverlaySvg(status));
  for (const m of markers) parts.push(m);
  parts.push("</svg>");
  return parts.filter((s) => s !== "").join("");
}

/**
 * SVG знака бойца. soldier — объект бойца из soldier_model.js (или weaponId строкой).
 * Знак берётся из оружия в руках: currentWeapon / weaponId / equipment.primaryWeapon / mapSymbol.weaponId.
 * opts: { affiliation | side, size = 64, headingDeg = 0, label, showFrame = true, woundMarker, medic, status }
 * В SVG не попадают имя, фамилия, позывной и портрет.
 */
export function renderSoldierSvg(soldier, opts = {}) {
  opts = opts ?? {};
  let ref = soldier;
  if (soldier && typeof soldier === "object" && !weaponIdFromObject(soldier)) {
    const cls = soldier.weaponClass ?? soldier.mapSymbol?.weaponClass;
    if (cls) ref = { weaponClass: cls };
    else ref = "rifle";
  }
  const side = opts.affiliation ?? opts.side ?? (soldier && typeof soldier === "object" ? soldier.side : undefined);
  const symbol = resolveWeaponSymbol(ref, { affiliation: side, status: opts.status });
  const markers = [];
  const wl = soldier && typeof soldier === "object" ? woundLevelOf(soldier, opts) : (opts.woundMarker && opts.woundMarker !== "none" ? opts.woundMarker : null);
  if (wl) markers.push(woundMarkerSvg(wl));
  if (soldier && typeof soldier === "object" ? isMedicOf(soldier, opts) : opts.medic === true) markers.push(medicMarkerSvg());
  const heading = opts.headingDeg ?? soldier?.physics?.pose?.headingDeg ?? 0;
  return renderSymbol(symbol, { ...opts, affiliation: symbol.affiliation, headingDeg: heading }, markers);
}

/**
 * SVG знака техники / тяжёлого вооружения.
 * vehicle: объект физмодели (profileId, mapSymbol) или строка класса / профиля.
 * opts: { affiliation | side, size = 64, headingDeg, label, showFrame, showMobility, status }
 */
export function renderVehicleSvg(vehicle, opts = {}) {
  opts = opts ?? {};
  const side = opts.affiliation ?? opts.side ?? (vehicle && typeof vehicle === "object" ? vehicle.side : undefined);
  const symbol = resolveEquipmentSymbol(vehicle, { affiliation: side, status: opts.status, mobilityCode: opts.mobilityCode });
  const heading = opts.headingDeg ?? vehicle?.pose?.headingDeg ?? 0;
  return renderSymbol(symbol, { ...opts, affiliation: symbol.affiliation, headingDeg: heading }, []);
}

// ---------- Значки подразделений (координаты 0..64) ----------

function unitIconPrims(unitClass, box) {
  const [x0, y0, x1, y1] = box;
  const cx = (x0 + x1) / 2;
  const cy = (y0 + y1) / 2;
  const w = x1 - x0;
  const h = y1 - y0;
  const oval = (rx, ry) => ({ type: "path", d: "M" + fmt(cx - rx) + " " + fmt(cy) + " A" + fmt(rx) + " " + fmt(ry) + " 0 1 1 " + fmt(cx + rx) + " " + fmt(cy)
    + " A" + fmt(rx) + " " + fmt(ry) + " 0 1 1 " + fmt(cx - rx) + " " + fmt(cy) + " Z" });
  switch (unitClass) {
    case "infantry": return [{ type: "line", x1: x0, y1: y0, x2: x1, y2: y1 }, { type: "line", x1: x0, y1: y1, x2: x1, y2: y0 }];
    case "mechanized": return [oval(w / 2, h * 0.36), { type: "line", x1: x0, y1: y0, x2: x1, y2: y1 }, { type: "line", x1: x0, y1: y1, x2: x1, y2: y0 }];
    case "armor": return [oval(w / 2, h * 0.34)];
    case "artillery": return [{ type: "circle", cx, cy, r: Math.min(w, h) * 0.2, fill: "ink" }];
    case "self_propelled_artillery": return [oval(w / 2, h * 0.34), { type: "circle", cx, cy, r: Math.min(w, h) * 0.17, fill: "ink" }];
    case "mortar": {
      const r = h * 0.13;
      const ccy = y1 - r - 0.5;
      return [
        { type: "line", x1: cx, y1: y0 + h * 0.2, x2: cx, y2: ccy - r },
        { type: "polygon", points: [[cx, y0], [cx - w * 0.13, y0 + h * 0.22], [cx + w * 0.13, y0 + h * 0.22]], fill: "ink" },
        { type: "circle", cx, cy: ccy, r },
      ];
    }
    case "reconnaissance": return [{ type: "line", x1: x0, y1: y1, x2: x1, y2: y0 }];
    case "atgm": return [{ type: "polyline", points: [[x0 + w * 0.06, y1], [cx, y0 + h * 0.04], [x1 - w * 0.06, y1]] }];
    case "air_defense": {
      const b = y1 - h * 0.04;
      const l = x0 + w * 0.1;
      const r = x1 - w * 0.1;
      const t = y0 + h * 0.06;
      return [
        { type: "line", x1: x0, y1: b, x2: x1, y2: b },
        { type: "path", d: "M" + fmt(l) + " " + fmt(b) + " L" + fmt(l) + " " + fmt(cy + h * 0.05)
          + " C" + fmt(l) + " " + fmt(t) + " " + fmt(r) + " " + fmt(t) + " " + fmt(r) + " " + fmt(cy + h * 0.05)
          + " L" + fmt(r) + " " + fmt(b) },
      ];
    }
    case "logistics": {
      const l = x0 + w * 0.22;
      const r = x1 - w * 0.22;
      const t = y0 + h * 0.08;
      const b = y1 - h * 0.06;
      return [
        { type: "line", x1: l, y1: t, x2: l, y2: b },
        { type: "line", x1: r, y1: t, x2: r, y2: b },
        { type: "line", x1: l, y1: b, x2: r, y2: b },
        { type: "path", d: "M" + fmt(l) + " " + fmt(t + h * 0.12) + " Q" + fmt(cx) + " " + fmt(t + h * 0.62) + " " + fmt(r) + " " + fmt(t + h * 0.12) },
      ];
    }
    default: return [{ type: "line", x1: x0, y1: y0, x2: x1, y2: y1 }, { type: "line", x1: x0, y1: y1, x2: x1, y2: y0 }];
  }
}

function echelonSvg(ech, frame, variant) {
  if (!ech) return "";
  const e = SYMBOLS.echelons[ech];
  const def = FRAMES[frame][variant];
  const top = def.box[1];
  const cx = 32;
  const haloS = ' stroke="' + HALO + '" stroke-width="4.4" stroke-opacity="' + HALO_OPACITY + '" stroke-linecap="round"';
  const inkS = ' stroke="' + INK + '" stroke-width="2.2" stroke-linecap="round"';
  const out = ['<g class="echelon echelon-' + ech + '" data-echelon="' + ech + '">'];
  if (e.kind === "dots") {
    const r = 2.3;
    const step = 6;
    const cy = Math.max(r + 1.6, top - r - 2.2);
    for (let i = 0; i < e.n; i++) {
      const x = cx + (i - (e.n - 1) / 2) * step;
      out.push('<circle cx="' + fmt(x) + '" cy="' + fmt(cy) + '" r="' + fmt(r + 1.3) + '" fill="' + HALO + '" fill-opacity="' + HALO_OPACITY + '"/>');
      out.push('<circle cx="' + fmt(x) + '" cy="' + fmt(cy) + '" r="' + fmt(r) + '" fill="' + INK + '"/>');
    }
  } else if (e.kind === "team") {
    const r = 2.8;
    const cy = Math.max(r + 1.6, top - r - 2);
    out.push('<circle cx="' + cx + '" cy="' + fmt(cy) + '" r="' + fmt(r) + '" fill="' + HALO + '"' + haloS + "/>");
    out.push('<circle cx="' + cx + '" cy="' + fmt(cy) + '" r="' + fmt(r) + '" fill="none"' + inkS + "/>");
    out.push('<line x1="' + fmt(cx - 3.6) + '" y1="' + fmt(cy + 3.6) + '" x2="' + fmt(cx + 3.6) + '" y2="' + fmt(cy - 3.6) + '"' + haloS + "/>");
    out.push('<line x1="' + fmt(cx - 3.6) + '" y1="' + fmt(cy + 3.6) + '" x2="' + fmt(cx + 3.6) + '" y2="' + fmt(cy - 3.6) + '"' + inkS + "/>");
  } else if (e.kind === "x") {
    const yb = top - 1.4;
    const yt = Math.max(1.2, yb - 6.5);
    const d = '<path d="M' + fmt(cx - 3) + " " + fmt(yt) + " L" + fmt(cx + 3) + " " + fmt(yb) + " M" + fmt(cx + 3) + " " + fmt(yt) + " L" + fmt(cx - 3) + " " + fmt(yb) + '"';
    out.push(d + ' fill="none"' + haloS + "/>");
    out.push(d + ' fill="none"' + inkS + "/>");
  } else {
    const step = 3.6;
    const yb = top - 1.2;
    const yt = Math.max(1, yb - 7);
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

/** Древко штаба: вертикальная линия вниз от левого нижнего угла рамки. */
function hqStaffSvg(frame, variant) {
  const def = FRAMES[frame][variant];
  let x;
  let y;
  if (def.tag === "rect") { x = def.a.x; y = def.a.y + def.a.height; }
  else if (frame === "hostile") { x = def.points[3][0]; y = def.points[3][1]; }
  else { x = 21.5; y = variant === "low" ? 38.5 : 48.5; }
  const y2 = Math.min(63, y + 15);
  const l = '<line x1="' + fmt(x) + '" y1="' + fmt(y - 0.5) + '" x2="' + fmt(x) + '" y2="' + fmt(y2) + '"';
  return '<g class="hq-staff" data-hq="true">' + l + ' stroke="' + HALO + '" stroke-width="5" stroke-opacity="' + HALO_OPACITY + '"/>'
    + l + ' stroke="' + INK + '" stroke-width="2.2" stroke-linecap="butt"/></g>';
}

/**
 * SVG знака подразделения.
 * unit: класс строкой или объект { unitClass, echelon, isHq | hq, side }.
 * opts: { affiliation | side, echelon, isHq | hq, size = 64, label, showFrame = true, status }
 */
export function renderUnitSvg(unit, opts = {}) {
  opts = opts ?? {};
  const size = checkSize(opts);
  const side = opts.affiliation ?? opts.side ?? (unit && typeof unit === "object" ? unit.side : undefined);
  const symbol = resolveUnitSymbol(unit, { ...opts, affiliation: side });
  const aff = symbol.affiliation;
  const style = AFFILIATION_TABLE[aff];
  const frameOn = opts.showFrame ?? true;
  const status = statusDigit(opts.status ?? "present");
  // Для штаба и эшелона оставляем поля сверху/снизу: рамка в варианте "low" (сдвинута вверх).
  const variant = symbol.isHq ? "low" : "normal";
  const parts = [];
  parts.push(svgOpen(size, ' data-symbol-id="' + escapeXml(symbol.symbolId) + '" data-sidc="' + symbol.sidc
    + '" data-affiliation="' + aff + '" data-unit-class="' + symbol.unitClass + '"'));
  parts.push("<title>" + escapeXml(opts.label ?? symbol.labelRu) + "</title>");
  if (symbol.isHq) parts.push(hqStaffSvg(style.frame, variant));
  if (frameOn) parts.push(frameSvg(style.frame, style, variant));
  const box = frameOn ? FRAMES[style.frame][variant].box : [10, 12, 54, 52];
  parts.push('<g class="glyph glyph-unit">' + glyphSvg(unitIconPrims(symbol.unitClass, box), false) + "</g>");
  parts.push(echelonSvg(symbol.echelon, style.frame, variant));
  parts.push(statusOverlaySvg(status));
  parts.push("</svg>");
  return parts.filter((s) => s !== "").join("");
}

/**
 * Универсальный вход: строка (weaponId, класс оружия, класс техники, profileId) или объект бойца / техники / подразделения.
 * opts.kind = "soldier" | "vehicle" | "unit" принудительно выбирает режим.
 */
export function renderTacticalSymbolSvg(target, opts = {}) {
  opts = opts ?? {};
  if (opts.kind === "soldier") return renderSoldierSvg(target, opts);
  if (opts.kind === "vehicle" || opts.kind === "equipment") return renderVehicleSvg(target, opts);
  if (opts.kind === "unit") return renderUnitSvg(target, opts);
  if (typeof target === "string") {
    if (SYMBOLS.weapons[target] || SYMBOLS.weaponClasses[target]) return renderSoldierSvg(target, opts);
    return renderVehicleSvg(target, opts);
  }
  if (target && typeof target === "object") {
    if (target.kind === "unit" || target.unitClass || target.unitType) return renderUnitSvg(target, opts);
    if (target.kind === "soldier" || target.equipment || target.billetId || target.statuses) return renderSoldierSvg(target, opts);
    return renderVehicleSvg(target, opts);
  }
  throw new TypeError("target must be a string or object");
}
