// Векторный рендерер тактических знаков NATO APP-6D / MIL-STD-2525D
// (знаковая система ЗСУ, наказ № 140 від 11.09.2020; в задании встречается обозначение «Наказ №40»).
// Боец обозначается знаком оружия в руках (без портретов и без имён), техника — знаком класса
// с рамкой принадлежности и амплификатором подвижности. Чистые детерминированные функции.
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

const INK = "#1A1A1A";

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
 * Знак техники / тяжёлого вооружения. ref: класс (ifv, apc, mbt, howitzer, gun, sp_howitzer, mortar, trench),
 * profileId (bmp2, btr80, t72b, d30, trench) или объект с полями vehicleClass, equipmentClass, profileId,
 * symbolKey, mapSymbol.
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

function primitiveSvg(p) {
  const fill = p.fill === "ink" ? INK : (p.fill ?? "none");
  const common = 'fill="' + fill + '" stroke="' + INK + '" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
  switch (p.type) {
    case "line": return '<line x1="' + fmt(p.x1) + '" y1="' + fmt(p.y1) + '" x2="' + fmt(p.x2) + '" y2="' + fmt(p.y2) + '" ' + common + "/>";
    case "circle": return '<circle cx="' + fmt(p.cx) + '" cy="' + fmt(p.cy) + '" r="' + fmt(p.r) + '" ' + common + "/>";
    case "rect": return '<rect x="' + fmt(p.x) + '" y="' + fmt(p.y) + '" width="' + fmt(p.width) + '" height="' + fmt(p.height) + '" rx="' + fmt(p.rx ?? 0) + '" ' + common + "/>";
    case "polygon": return '<polygon points="' + pts(p.points) + '" ' + common + "/>";
    case "polyline": return '<polyline points="' + pts(p.points) + '" ' + common + "/>";
    case "path": return '<path d="' + escapeXml(p.d) + '" ' + common + "/>";
    default: throw new RangeError("Unknown primitive type: " + String(p.type));
  }
}

function frameSvg(frame, style) {
  const dash = style.dashed ? ' stroke-dasharray="4 3"' : "";
  const common = 'fill="' + style.fill + '" stroke="' + style.stroke + '" stroke-width="2.5"' + dash + ' stroke-linejoin="round"';
  switch (frame) {
    case "friendly": return '<rect class="frame frame-friendly" x="8" y="16" width="48" height="32" ' + common + "/>";
    case "hostile": return '<polygon class="frame frame-hostile" points="32,6 60,32 32,58 4,32" ' + common + "/>";
    case "neutral": return '<rect class="frame frame-neutral" x="12" y="12" width="40" height="40" ' + common + "/>";
    case "unknown": return '<path class="frame frame-unknown" d="M20 16 C8 16 8 32 20 32 C8 32 8 48 20 48 C20 60 44 60 44 48 C56 48 56 32 44 32 C56 32 56 16 44 16 C44 4 20 4 20 16 Z" ' + common + "/>";
    default: return "";
  }
}

function mobilitySvg(code, style) {
  const stroke = 'fill="none" stroke="' + style.stroke + '" stroke-width="2"';
  switch (code) {
    case "33": return '<path class="mobility mobility-tracked" d="M20 62 a3 3 0 0 1 0 -6 h24 a3 3 0 0 1 0 6 z" ' + stroke + "/>";
    case "31": return '<g class="mobility mobility-wheeled mobility-wheeled-limited"><circle cx="26" cy="60" r="2.5" ' + stroke + '/><circle cx="38" cy="60" r="2.5" ' + stroke + "/></g>";
    case "32": return '<g class="mobility mobility-wheeled mobility-wheeled-cross-country"><circle cx="22" cy="60" r="2.5" ' + stroke + '/><circle cx="32" cy="60" r="2.5" ' + stroke + '/><circle cx="42" cy="60" r="2.5" ' + stroke + "/></g>";
    case "34": return '<g class="mobility mobility-wheeled-tracked"><path d="M18 62 a3 3 0 0 1 0 -6 h28 a3 3 0 0 1 0 6 z" ' + stroke + '/><circle cx="32" cy="59" r="2" ' + stroke + "/></g>";
    case "35": return '<g class="mobility mobility-towed"><circle cx="26" cy="60" r="2.5" ' + stroke + '/><circle cx="38" cy="60" r="2.5" ' + stroke + "/></g>";
    default: return "";
  }
}

function statusOverlaySvg(status) {
  if (status === "3") return '<line class="status status-damaged" x1="14" y1="50" x2="50" y2="14" stroke="#B36B00" stroke-width="2.5"/>';
  if (status === "4") return '<g class="status status-destroyed" stroke="#990000" stroke-width="3"><line x1="12" y1="12" x2="52" y2="52"/><line x1="52" y1="12" x2="12" y2="52"/></g>';
  if (status === "1") return '<rect class="status status-planned" x="8" y="16" width="48" height="32" fill="none" stroke="' + INK + '" stroke-width="1.5" stroke-dasharray="3 3"/>';
  return "";
}

/** Маркер ранения / TCCC: wounded (полоса), critical (крест), kia (X). */
function woundMarkerSvg(level) {
  if (!level) return "";
  if (level === "kia") {
    return '<g class="marker marker-kia" data-marker="kia" stroke="#000000" stroke-width="2.5"><line x1="50" y1="2" x2="62" y2="14"/><line x1="62" y1="2" x2="50" y2="14"/></g>';
  }
  if (level === "critical") {
    return '<g class="marker marker-critical" data-marker="critical"><rect x="49" y="1" width="14" height="14" fill="#FFFFFF" stroke="#990000" stroke-width="1.5"/><path d="M56 3 v10 M51 8 h10" stroke="#D00000" stroke-width="3"/></g>';
  }
  return '<g class="marker marker-wounded" data-marker="wounded"><rect x="49" y="3" width="14" height="8" fill="#FFD24D" stroke="#8A6D00" stroke-width="1.2"/></g>';
}

function medicMarkerSvg() {
  return '<g class="marker marker-medic" data-marker="medic"><rect x="1" y="1" width="14" height="14" fill="#FFFFFF" stroke="#990000" stroke-width="1.5"/><path d="M8 3.5 v9 M3.5 8 h9" stroke="#D00000" stroke-width="2.5"/><text x="8" y="11" font-size="0" fill="none">H</text></g>';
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

function renderSymbol(symbol, opts, markers) {
  const size = opts.size ?? 64;
  if (typeof size !== "number" || !Number.isFinite(size) || size <= 0) throw new RangeError("size must be a positive number");
  const heading = opts.headingDeg ?? 0;
  if (typeof heading !== "number" || !Number.isFinite(heading)) throw new TypeError("headingDeg must be a finite number");
  const aff = normalizeAffiliation(opts.affiliation ?? symbol.affiliation);
  const style = AFFILIATION_TABLE[aff];
  const frameDefault = symbol.kind === "control_measure" ? false : true;
  const frameOn = opts.showFrame ?? frameDefault;
  const showMobility = opts.showMobility ?? (symbol.mobilityCode !== "00");
  const status = statusDigit(opts.status ?? "present");
  const sidc = buildSidc({
    affiliation: aff, symbolSet: symbol.symbolSet, entityCode: symbol.entityCode,
    mobilityCode: symbol.mobilityCode, status: opts.status ?? "present",
  });
  const h = ((heading % 360) + 360) % 360;
  const parts = [];
  parts.push('<svg xmlns="http://www.w3.org/2000/svg" width="' + fmt(size) + '" height="' + fmt(size)
    + '" viewBox="0 0 64 64" data-symbol-id="' + escapeXml(symbol.symbolId) + '" data-sidc="' + sidc
    + '" data-affiliation="' + aff + '" role="img">');
  parts.push("<title>" + escapeXml(opts.label ?? symbol.labelRu ?? symbol.symbolId) + "</title>");
  if (frameOn) parts.push(frameSvg(style.frame, style));
  const prims = (symbol.geometry && symbol.geometry.primitives) || [];
  const glyph = prims.map(primitiveSvg).join("");
  const scale = frameOn ? 0.62 : 0.9;
  const rot = h === 0 ? "" : " rotate(" + fmt(h) + ")";
  parts.push('<g class="glyph" transform="translate(32 32)' + rot + " scale(" + fmt(scale) + ') translate(-32 -32)">' + glyph + "</g>");
  if (showMobility && symbol.mobilityCode !== "00") parts.push(mobilitySvg(symbol.mobilityCode, style));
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

/**
 * Универсальный вход: строка (weaponId, класс оружия, класс техники, profileId) или объект бойца / техники.
 * opts.kind = "soldier" | "vehicle" принудительно выбирает режим.
 */
export function renderTacticalSymbolSvg(target, opts = {}) {
  opts = opts ?? {};
  if (opts.kind === "soldier") return renderSoldierSvg(target, opts);
  if (opts.kind === "vehicle" || opts.kind === "equipment") return renderVehicleSvg(target, opts);
  if (typeof target === "string") {
    if (SYMBOLS.weapons[target] || SYMBOLS.weaponClasses[target]) return renderSoldierSvg(target, opts);
    return renderVehicleSvg(target, opts);
  }
  if (target && typeof target === "object") {
    if (target.kind === "soldier" || target.equipment || target.billetId || target.statuses) return renderSoldierSvg(target, opts);
    return renderVehicleSvg(target, opts);
  }
  throw new TypeError("target must be a string or object");
}
