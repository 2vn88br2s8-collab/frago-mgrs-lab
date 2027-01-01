// Модель отдельного бойца: личность (текстом, без портретов), звание по должности,
// статусы по словарю лаборатории, снаряжение с IFAK / CLS bag, TCCC-помощь,
// физическая сущность и тактический знак по оружию в руках.
import { readFileSync } from "node:fs";
import { createRng, hashSeed } from "./rng.js";
import { describePosition, offsetMeters, latLonToMgrs, latLonToUtm, centralMeridianDeg, resolveHemisphere } from "./mgrs.js";
import { defaultLocalTerrainDataset } from "./local_terrain_data.js";
import { createPhysicalEntity, computeMass, weaponMapSymbol } from "./physics_model.js";

const RANKS = JSON.parse(readFileSync(new URL("../data/ranks_roles.json", import.meta.url), "utf8"));
const NAMES = JSON.parse(readFileSync(new URL("../data/names_ua_rf.json", import.meta.url), "utf8"));
const MED = JSON.parse(readFileSync(new URL("../data/medical_gear.json", import.meta.url), "utf8"));
const SYMBOLS = JSON.parse(readFileSync(new URL("../data/nato_weapon_symbols.json", import.meta.url), "utf8"));

export const WOUND_LEVELS = Object.freeze(["none", "light", "moderate", "severe"]);
const LEVEL_ORDER = { none: 0, light: 1, moderate: 2, severe: 3 };

// Словарь состояний, согласованный с /workspace/wargamer-lab:
// condition.js CONDITION_SCALES = fatigue, sleepDeprivation, cold, dehydration, hunger (0–100);
// unit_entity.js human.stress / human.morale (0–100); morale.js moraleState; sustainment.suppression (0–100).
export const STATUS_SCALES = Object.freeze(["fatigue", "sleepDeprivation", "cold", "dehydration", "hunger"]);
export const MORALE_STATES = Object.freeze(["steady", "suppressed", "withdrawing", "incapable"]);
export const CONSCIOUSNESS_STATES = Object.freeze(["conscious", "confused", "unconscious"]);

function clone(v) { return JSON.parse(JSON.stringify(v)); }
function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function r2(v) { return Math.round(v * 100) / 100; }
function r3(v) { return Math.round(v * 1000) / 1000; }

function sideOf(side) {
  if (side === "zsu" || side === "rf") return side;
  throw new RangeError(`Unknown side: ${side} (expected "zsu" or "rf")`);
}

export function normalizeWoundLevel(level) {
  const l = MED.woundLevelAliases[level] ?? level;
  if (!WOUND_LEVELS.includes(l)) throw new RangeError(`Unknown wound level: ${level}`);
  return l;
}

export function rankInfo(side, rankId) {
  return RANKS.sides[sideOf(side)].ranks.find((r) => r.rankId === rankId) || null;
}

/** Проверка «должность -> допустимые звания». */
export function validateBilletRank(side, billetId, rankId) {
  const s = sideOf(side);
  const b = RANKS.billets[billetId];
  if (!b) return { ok: false, reason: "unknown_billet" };
  const rule = b.ranks[s];
  if (!rankInfo(s, rankId)) return { ok: false, reason: "unknown_rank", allowed: rule.allowed };
  if (!rule.allowed.includes(rankId)) return { ok: false, reason: "rank_not_allowed_for_billet", allowed: rule.allowed };
  return { ok: true, allowed: rule.allowed };
}

// ---------- снаряжение ----------

function kitMassKg(kit) {
  const items = kit.items.reduce((s, i) => s + i.remaining * i.massG, 0);
  return (items + (kit.pouchMassG || 0) + (kit.bagMassG || 0)) / 1000;
}

export function createIfak() {
  const src = MED.kits.ifak;
  const kit = {
    kitId: "ifak",
    labelRu: src.labelRu,
    scope: "personal",
    consumable: true,
    items: src.items.map((i) => ({ ...i, remaining: i.count })),
    pouchMassG: src.pouchMassG,
    capabilities: [...src.capabilities],
    applications: 0,
  };
  kit.massKg = r3(kitMassKg(kit));
  return kit;
}

export function createClsBag() {
  const src = MED.kits.cls_bag;
  const kit = {
    kitId: "cls_bag",
    labelRu: src.labelRu,
    scope: "group",
    consumable: true,
    items: src.items.map((i) => ({ ...i, remaining: i.count })),
    bagMassG: src.bagMassG,
    capabilities: [...src.capabilities],
    maxCharges: src.maxCharges,
    chargesRemaining: src.chargesRemaining,
    applications: 0,
  };
  kit.massKg = r3(kitMassKg(kit));
  return kit;
}

function itemRemaining(kit, itemId) {
  const it = kit?.items.find((i) => i.itemId === itemId);
  return it ? it.remaining : 0;
}
function consumeItem(kit, itemId, n = 1) {
  const it = kit.items.find((i) => i.itemId === itemId);
  if (!it || it.remaining < n) return false;
  it.remaining -= n;
  kit.massKg = r3(kitMassKg(kit));
  return true;
}

const ARMOR = { itemId: "body_armor_helmet", labelRu: "Бронежилет и шлем", massKg: 11.5 };
const RADIO = { itemId: "radio_portable", labelRu: "Переносная радиостанция", massKg: 1.2 };

function weaponEntry(weaponId) {
  const w = SYMBOLS.weapons[weaponId];
  if (!w) throw new RangeError(`Unknown weaponId: ${weaponId}`);
  return { weaponId, labelRu: w.labelRu, weaponClass: w.weaponClass, massKg: w.massKg, ammoMassKg: w.ammoMassKg };
}

// ---------- масса и физика ----------

export function recomputeSoldierMass(soldier) {
  const eq = soldier.equipment;
  const weaponAmmo = (eq.primaryWeapon ? eq.primaryWeapon.massKg + eq.primaryWeapon.ammoMassKg : 0)
    + (eq.secondaryWeapon ? eq.secondaryWeapon.massKg + eq.secondaryWeapon.ammoMassKg : 0)
    + (eq.extraAmmoKg || 0);
  const medical = (eq.ifak ? kitMassKg(eq.ifak) : 0) + (eq.clsBag ? kitMassKg(eq.clsBag) : 0);
  const gear = (eq.armor?.massKg || 0) + (eq.radio?.massKg || 0) + (eq.otherGearKg || 0);
  const waterFood = (eq.water?.liters || 0) * 1.0 + (eq.rations?.kg || 0);
  const mass = computeMass({
    bodyMassKg: soldier.physics.mass.bodyMassKg,
    gearMassKg: gear,
    weaponAmmoMassKg: weaponAmmo,
    medicalMassKg: medical,
    waterFoodMassKg: waterFood,
  });
  soldier.physics.mass = mass;
  return mass;
}

/** Смена оружия в руках: пересчитывает тактический знак и массу. */
export function setPrimaryWeapon(soldier, weaponId) {
  const entry = weaponId === null ? null : weaponEntry(weaponId);
  soldier.equipment.primaryWeapon = entry;
  soldier.mapSymbol = entry ? weaponMapSymbol(weaponId) : null;
  soldier.physics.mapSymbol = soldier.mapSymbol ? clone(soldier.mapSymbol) : null;
  recomputeSoldierMass(soldier);
  return soldier.mapSymbol;
}

// ---------- личность ----------

function pickUniqueName(side, rng, usedNames, usedCallsigns) {
  const pool = NAMES[side];
  for (let attempt = 0; attempt < 5000; attempt++) {
    const surname = rng.pick(pool.surnames);
    const firstName = rng.pick(pool.firstNames);
    const patronymic = rng.pick(pool.patronymics);
    const fullName = `${surname} ${firstName} ${patronymic}`;
    if (usedNames && usedNames.has(fullName)) continue;
    let callsign = null;
    for (let c = 0; c < 200; c++) {
      const cs = rng.pick(pool.callsigns);
      if (!usedCallsigns || !usedCallsigns.has(cs)) { callsign = cs; break; }
    }
    if (callsign === null) {
      const base = rng.pick(pool.callsigns);
      let k = 2;
      while (usedCallsigns.has(`${base}-${k}`)) k++;
      callsign = `${base}-${k}`;
    }
    if (usedNames) usedNames.add(fullName);
    if (usedCallsigns) usedCallsigns.add(callsign);
    return { surname, firstName, patronymic, fullName, callsign };
  }
  throw new Error("Unable to generate a unique soldier name");
}


// ---------- позиция по умолчанию (универсальная, без привязки к району) ----------
// Если позиция не передана: центр сетки AO боя (centerLat/centerLon), иначе точка на осевом
// меридиане зоны сетки AO, иначе центр встроенного офлайн-набора локальных данных
// (data/local_terrain/*.json, mapDefaultCenter) — место задаётся только данными.
// Плоские { x, y } без зоны — координаты сетки AO боя; без сетки — UTM сетки встроенного набора
// данных. Собственная зона точки (zone) всегда имеет приоритет.

function isFrameLike(f) {
  return Boolean(f) && typeof f === "object" && (typeof f.toGrid === "function" || Number.isInteger(f.zone)
    || Number.isFinite(f.lat) || (Number.isFinite(f.latMin) && Number.isFinite(f.latMax)) || Boolean(f.center) || Boolean(f.bbox));
}

/** Нормализует сетку AO (результат createAoGridFrame, bbox, центр или { zone, hemisphere }). */
export function normalizeAoGridFrame(frame) {
  if (!isFrameLike(frame)) return null;
  if (typeof frame.toGrid === "function" && Number.isInteger(frame.zone)) {
    return {
      zone: frame.zone,
      hemisphere: resolveHemisphere(frame),
      centerLat: frame.centerLat ?? null,
      centerLon: frame.centerLon ?? null,
      toGrid: (p) => frame.toGrid(p),
    };
  }
  let lat = null;
  let lon = null;
  let zone = null;
  let hemisphere = null;
  const src = frame.center && typeof frame.center === "object" && !Number.isFinite(frame.lat) ? frame.center
    : frame.bbox && typeof frame.bbox === "object" && !Number.isFinite(frame.latMin) ? frame.bbox : frame;
  if (Number.isFinite(src.latMin) && Number.isFinite(src.latMax) && Number.isFinite(src.lonMin) && Number.isFinite(src.lonMax)) {
    lat = (src.latMin + src.latMax) / 2;
    lon = (src.lonMin + src.lonMax) / 2;
  } else if (Number.isFinite(src.lat) && Number.isFinite(src.lon)) {
    lat = src.lat;
    lon = src.lon;
  }
  if (lat !== null) {
    const u = latLonToUtm(lat, lon);
    zone = u.zone;
    hemisphere = u.hemisphere ?? (lat < 0 ? "S" : "N");
  } else if (Number.isInteger(src.zone)) {
    zone = src.zone;
    hemisphere = resolveHemisphere(src, frame !== src ? frame : null);
  }
  if (!Number.isInteger(zone) || zone < 1 || zone > 60) return null;
  return { zone, hemisphere: resolveHemisphere({ hemisphere }), centerLat: lat, centerLon: lon, toGrid: null };
}

function datasetGrid() {
  const ds = defaultLocalTerrainDataset();
  const g = ds?.grid;
  if (g && Number.isInteger(g.zone)) return { zone: g.zone, hemisphere: resolveHemisphere(g, ds.mapDefaultCenter ?? null) };
  const c = ds?.mapDefaultCenter;
  if (c && Number.isFinite(c.lat) && Number.isFinite(c.lon)) {
    const u = latLonToUtm(c.lat, c.lon);
    return { zone: u.zone, hemisphere: u.hemisphere ?? (c.lat < 0 ? "S" : "N") };
  }
  return null;
}

/** Позиция по умолчанию, когда вызывающий не передал позицию. */
export function defaultPersonnelPosition(aoGridFrame = null) {
  const f = normalizeAoGridFrame(aoGridFrame);
  if (f) {
    if (Number.isFinite(f.centerLat) && Number.isFinite(f.centerLon)) return { lat: f.centerLat, lon: f.centerLon };
    // Сетка задана только зоной: точка на осевом меридиане этой зоны.
    return { lat: resolveHemisphere(f) === "S" ? -10 : 10, lon: centralMeridianDeg(f.zone) };
  }
  const ds = defaultLocalTerrainDataset();
  const c = ds?.mapDefaultCenter;
  if (c && Number.isFinite(c.lat) && Number.isFinite(c.lon)) return { lat: c.lat, lon: c.lon };
  const ext = ds?.extent;
  if (ext && Number.isFinite(ext.latMin) && Number.isFinite(ext.latMax) && Number.isFinite(ext.lonMin) && Number.isFinite(ext.lonMax)) {
    return { lat: (ext.latMin + ext.latMax) / 2, lon: (ext.lonMin + ext.lonMax) / 2 };
  }
  throw new RangeError("position is required: no AO grid frame and no default local terrain dataset");
}

/** Плоская точка { x, y } без географической привязки. */
export function isPlainXY(p) {
  return Boolean(p) && typeof p === "object" && !Array.isArray(p)
    && typeof p.x === "number" && typeof p.y === "number"
    && typeof p.lat !== "number" && typeof p.mgrs !== "string"
    && typeof p.eastingM !== "number" && typeof p.easting !== "number"
    && p.utm === undefined && p.pose === undefined;
}

/** { x, y } -> UTM: собственная зона точки, иначе сетка AO, иначе сетка встроенного набора данных. */
export function plainXYToUtm(p, aoGridFrame = null) {
  if (Number.isInteger(p.zone)) return { zone: p.zone, hemisphere: p.hemisphere === "N" || p.hemisphere === "S" ? p.hemisphere : resolveHemisphere(p, isFrameLike(aoGridFrame) ? normalizeAoGridFrame(aoGridFrame) : null), eastingM: p.x, northingM: p.y };
  const f = normalizeAoGridFrame(aoGridFrame);
  if (f) {
    if (f.toGrid) {
      const g = f.toGrid(p);
      return { zone: f.zone, hemisphere: f.hemisphere, eastingM: g.e, northingM: g.n };
    }
    return { zone: f.zone, hemisphere: resolveHemisphere(p, f), eastingM: p.x, northingM: p.y };
  }
  const d = datasetGrid();
  if (!d) throw new TypeError("Plain {x, y} position needs a zone or an AO grid frame");
  return { zone: d.zone, hemisphere: resolveHemisphere(p, d), eastingM: p.x, northingM: p.y };
}

/** Позиция бойца: переданная (с поддержкой { x, y }) либо позиция по умолчанию. */
export function describePersonnelPosition(position, aoGridFrame = null, elevationM = 0) {
  let p = position;
  if (p === undefined || p === null) p = defaultPersonnelPosition(aoGridFrame);
  if (isPlainXY(p)) p = plainXYToUtm(p, aoGridFrame);
  return describePosition(p, typeof elevationM === "number" ? elevationM : 0);
}

// ---------- создание бойца ----------

let idCounter = 0;

/**
 * createSoldier({ side, billetId, rng, usedNames, usedCallsigns, position, rankId, id, squadId, elevationM })
 */
export function createSoldier(opts = {}) {
  const side = sideOf(opts.side ?? "zsu");
  const billetId = opts.billetId ?? "rifleman";
  const billet = RANKS.billets[billetId];
  if (!billet) throw new RangeError(`Unknown billetId: ${billetId}`);
  const rng = opts.rng ?? createRng(opts.seed ?? 1);
  const rule = billet.ranks[side];
  let rankId = rule.default;
  if (opts.rankId !== undefined) {
    const v = validateBilletRank(side, billetId, opts.rankId);
    if (!v.ok) throw new RangeError(`Rank "${opts.rankId}" is not allowed for billet "${billetId}" (${side}): ${v.reason}`);
    rankId = opts.rankId;
  } else if (rng.next() < 0.3) {
    rankId = rng.pick(rule.allowed);
  }
  const rank = rankInfo(side, rankId);
  const name = pickUniqueName(side, rng, opts.usedNames, opts.usedCallsigns);
  const age = rng.nextInt(billet.ageRange[0], billet.ageRange[1]);
  const isMedic = Boolean(billet.isPlatoonMedic);

  const attr = () => rng.nextInt(35, 75);
  const attributes = {
    physicalStamina: attr(),
    marksmanship: billetId === "sniper" ? rng.nextInt(60, 90) : attr(),
    composure: attr(),
    fieldcraft: attr(),
    medicalSkill: isMedic ? rng.nextInt(65, 95) : rng.nextInt(15, 45),
  };

  const pos = describePersonnelPosition(opts.position, opts.aoGridFrame ?? opts.frame ?? null, opts.elevationM ?? 0);
  idCounter += 1;
  const id = opts.id ?? `${side}_${billetId}_${String(idCounter).padStart(3, "0")}`;

  const soldier = {
    id,
    side,
    surname: name.surname,
    firstName: name.firstName,
    patronymic: name.patronymic,
    fullName: name.fullName,
    shortName: `${name.surname} ${name.firstName[0]}. ${name.patronymic[0]}.`,
    callsign: name.callsign,
    age,
    billetId,
    billetTitleRu: billet.billetTitleRu,
    rankId,
    rankTitleRu: rank.rankTitleRu,
    rankCode: rank.rankCode,
    squadId: opts.squadId ?? null,
    isPlatoonMedic: isMedic,
    attributes,
    statuses: {
      fatigue: 0,
      sleepDeprivation: 0,
      cold: 0,
      dehydration: 0,
      hunger: 0,
      stress: 0,
      morale: 100,
      suppression: 0,
      moraleState: "steady",
      consciousness: "conscious",
      wounds: [],
      woundLevel: "none",
      aidReceived: false,
      aidSources: "none",
      combatEffectiveness: 1,
      canAssistSquad: true,
      evacRequired: false,
      casualtyStatus: "healthy",
      survivalProbability: 1,
      deteriorationRatePerHour: 0,
      assistDurationMin: 0,
      evacuationWindowMin: null,
    },
    equipment: {
      primaryWeapon: null,
      secondaryWeapon: billet.primaryWeapon === "pm_pistol" ? null : (rank.category === "officer" ? weaponEntry("pm_pistol") : null),
      armor: { ...ARMOR },
      radio: billet.carriesRadio ? { ...RADIO } : null,
      extraAmmoKg: billetId === "assistant_grenadier" ? 6.6 : billetId === "machine_gunner" ? 4.2 : 0,
      water: { liters: 1.5 },
      rations: { kg: 1.0 },
      otherGearKg: 3.0,
      ifak: createIfak(),
      clsBag: isMedic ? createClsBag() : null,
    },
    mapSymbol: null,
    physics: createPhysicalEntity({
      id: `phys_${id}`,
      profileId: "soldier",
      position: pos,
      elevationM: pos.elevationM,
      posture: "standing",
      weaponId: billet.primaryWeapon,
      mass: { bodyMassKg: rng.nextInt(68, 95) },
    }),
  };
  setPrimaryWeapon(soldier, billet.primaryWeapon);
  // Тип службы и выучка: без расхода общего потока rng, чтобы прежние seed давали те же ФИО/возраст/звания.
  assignTraining(soldier, opts.serviceType);
  return soldier;
}

// ---------- взвод ----------

/**
 * generatePlatoon({ side, templateId, anchorMgrs, seed }) — детерминированно.
 */
export function generatePlatoon({ side = "zsu", templateId = "mechanized_platoon", anchorMgrs, seed = 1, serviceType, aoGridFrame, frame } = {}) {
  if (serviceType !== undefined) normalizeServiceType(serviceType);
  const s = sideOf(side);
  const tpl = RANKS.templates[templateId];
  if (!tpl) throw new RangeError(`Unknown templateId: ${templateId}`);
  const rng = createRng(seed);
  const usedNames = new Set();
  const usedCallsigns = new Set();
  const anchor = describePersonnelPosition(anchorMgrs, aoGridFrame ?? frame ?? null, 0);
  const sp = tpl.spacing;
  const soldiers = [];
  const squads = [];
  let n = 0;
  const mkId = (suffix) => `${s}_${templateId}_${suffix}`;

  tpl.hq.forEach((billetId, i) => {
    n++;
    const p = offsetMeters(anchor, (i - (tpl.hq.length - 1) / 2) * sp.soldierSpacingM, -sp.hqBehindM);
    soldiers.push(createSoldier({ side: s, billetId, rng, usedNames, usedCallsigns, position: p, id: mkId(`hq_${i + 1}`), squadId: "hq", serviceType }));
  });
  if (tpl.hq.length) squads.push({ squadId: "hq", titleRu: "Управление взвода", soldierIds: soldiers.map((x) => x.id) });

  const sqCount = tpl.squads.length;
  tpl.squads.forEach((sq, si) => {
    const ids = [];
    sq.billets.forEach((billetId, bi) => {
      n++;
      const dx = (si - (sqCount - 1) / 2) * sp.squadSeparationM + (bi - (sq.billets.length - 1) / 2) * sp.soldierSpacingM;
      const p = offsetMeters(anchor, dx, 0);
      const sol = createSoldier({ side: s, billetId, rng, usedNames, usedCallsigns, position: p, id: mkId(`${sq.squadId}_${bi + 1}`), squadId: sq.squadId, serviceType });
      soldiers.push(sol);
      ids.push(sol.id);
    });
    squads.push({ squadId: sq.squadId, titleRu: sq.titleRu, soldierIds: ids });
  });

  return {
    id: `${s}_${templateId}_seed${seed}`,
    side: s,
    templateId,
    titleRu: tpl.titleRu,
    seed,
    anchor: { mgrs: anchor.mgrs, lat: anchor.lat, lon: anchor.lon },
    personnel: { authorized: n, current: soldiers.length },
    squads,
    soldiers,
    rngState: rng.getState(),
  };
}

// ---------- шаблон и батальон ----------

/** Все должности шаблона в порядке генерации: управление, затем отделения. */
export function templateBillets(templateId) {
  const tpl = RANKS.templates[templateId];
  if (!tpl) throw new RangeError(`Unknown templateId: ${templateId}`);
  return [...tpl.hq, ...tpl.squads.flatMap((sq) => sq.billets)];
}

/**
 * generateBattalion({ side, seed, anchorMgrs }) — батальон по data/ranks_roles.json → battalions[side].
 * Собирается из нескольких шаблонов (подразделений); ФИО и позывные уникальны по всему батальону,
 * потому что все подразделения используют общие множества usedNames / usedCallsigns.
 * Детерминированно по seed.
 */
export function generateBattalion({ side = "zsu", seed = 1, anchorMgrs, serviceType, aoGridFrame, frame } = {}) {
  if (serviceType !== undefined) normalizeServiceType(serviceType);
  const s = sideOf(side);
  const bn = RANKS.battalions?.[s];
  if (!bn) throw new RangeError(`No battalion composition for side: ${s}`);
  const rng = createRng(seed);
  const usedNames = new Set();
  const usedCallsigns = new Set();
  const anchor = describePersonnelPosition(anchorMgrs, aoGridFrame ?? frame ?? null, 0);
  const soldiers = [];
  const units = [];
  const count = bn.units.length;

  bn.units.forEach((u, ui) => {
    const tpl = RANKS.templates[u.templateId];
    if (!tpl) throw new RangeError(`Unknown templateId: ${u.templateId}`);
    if (tpl.side && tpl.side !== s) throw new RangeError(`Template ${u.templateId} belongs to side ${tpl.side}, not ${s}`);
    const sp = tpl.spacing;
    const base = offsetMeters(anchor, (ui - (count - 1) / 2) * bn.unitSpacingM, 0);
    const ids = [];
    const squads = [];
    const mkId = (suffix) => `${s}_battalion_${u.unitId}_${suffix}`;
    const add = (billetId, position, id, squadId) => {
      const sol = createSoldier({ side: s, billetId, rng, usedNames, usedCallsigns, position, id, squadId, serviceType });
      sol.unitId = u.unitId;
      soldiers.push(sol);
      ids.push(sol.id);
    };

    tpl.hq.forEach((billetId, i) => {
      add(billetId, offsetMeters(base, (i - (tpl.hq.length - 1) / 2) * sp.soldierSpacingM, -sp.hqBehindM), mkId(`hq_${i + 1}`), "hq");
    });
    if (tpl.hq.length) squads.push({ squadId: "hq", titleRu: "Управление", soldierIds: [...ids] });

    const sqCount = tpl.squads.length;
    tpl.squads.forEach((sq, si) => {
      const sqIds = [];
      sq.billets.forEach((billetId, bi) => {
        const dx = (si - (sqCount - 1) / 2) * sp.squadSeparationM + (bi - (sq.billets.length - 1) / 2) * sp.soldierSpacingM;
        const before = ids.length;
        add(billetId, offsetMeters(base, dx, 0), mkId(`${sq.squadId}_${bi + 1}`), sq.squadId);
        sqIds.push(ids[before]);
      });
      squads.push({ squadId: sq.squadId, titleRu: sq.titleRu, soldierIds: sqIds });
    });

    units.push({ unitId: u.unitId, templateId: u.templateId, titleRu: u.titleRu, personnel: ids.length, squads, soldierIds: ids });
  });

  return {
    id: `${s}_battalion_seed${seed}`,
    side: s,
    titleRu: bn.titleRu,
    seed,
    anchor: { mgrs: anchor.mgrs, lat: anchor.lat, lon: anchor.lon },
    personnel: { authorized: soldiers.length, current: soldiers.length },
    units,
    soldiers,
    rngState: rng.getState(),
  };
}


// ---------- тип службы и выучка ----------
//
// Тип службы: volunteer (доброволец), conscript (срочник), contract (контрактник).
// "mobilized" (мобилизованный) — совместимое значение: принимается явно и сохраняется как есть;
// по выучке мобилизованный приравнен к добровольцу.
//
// Уровни выучки (trainingScore 0..1):
//   рядовые / младшие сержанты: база по типу службы conscript < mobilized = volunteer < contract,
//     плюс небольшая надбавка младшим сержантам (junior_sergeant, sergeant);
//   старшие сержанты и выше среди сержантского состава (старшина, прапорщик, головний/штаб-/майстер-сержант):
//     единый повышенный уровень SENIOR_NCO_TRAINING — выше любого рядового/младшего сержанта и ниже офицеров;
//   офицеры (все офицерские звания ЗСУ и РФ): единый высший уровень OFFICER_TRAINING,
//     одинаковый для всех офицерских чинов; офицер владеет всем оружием подчинённых
//     (proficientWithAllSubordinateWeapons = true).
//
// Множители modifiers:
//   oodaSecMult            — множитель времени реакции OODA: меньше = быстрее;
//   accuracyMult           — множитель точности: больше = точнее;
//   digSpeedMult           — множитель скорости отрывки: больше = быстрее;
//   suppressionResistMult  — множитель устойчивости к подавлению: больше = устойчивее;
//   tcccSpeedMult          — множитель скорости оказания TCCC-помощи: больше = быстрее (как digSpeedMult).

export const SERVICE_TYPES = Object.freeze(["volunteer", "conscript", "contract"]);
export const SERVICE_TYPE_ALIASES = Object.freeze(["mobilized"]);
export const SERVICE_TYPE_LABELS = Object.freeze({
  volunteer: "доброволец",
  conscript: "срочник",
  contract: "контрактник",
  mobilized: "мобилизованный",
});

export const TRAINING_LEVELS = Object.freeze(["novice", "regular", "experienced", "veteran", "elite"]);
export const TRAINING_LEVEL_LABELS = Object.freeze({
  novice: "начальная",
  regular: "базовая",
  experienced: "хорошая",
  veteran: "высокая (старший сержантский состав)",
  elite: "высшая (офицерская)",
});

/** Базовая выучка рядового по типу службы. */
export const SERVICE_TYPE_BASE_TRAINING = Object.freeze({
  conscript: 0.3,
  mobilized: 0.45,
  volunteer: 0.45,
  contract: 0.62,
});
/** Надбавка младшим сержантам (младший сержант, сержант). */
export const JUNIOR_SERGEANT_TRAINING_BONUS = 0.06;
export const SENIOR_NCO_TRAINING = Object.freeze({ tier: "veteran", score: 0.82 });
export const OFFICER_TRAINING = Object.freeze({ tier: "elite", score: 0.95 });

const SENIOR_NCO_RANK_IDS = new Set([
  "senior_sergeant", "chief_sergeant", "staff_sergeant", "master_sergeant", "sergeant_major",
  "starshina", "praporshchik", "senior_praporshchik",
]);
const JUNIOR_SERGEANT_RANK_IDS = new Set(["junior_sergeant", "sergeant", "corporal"]);
const OFFICER_RANK_IDS = new Set([
  "junior_lieutenant", "lieutenant", "senior_lieutenant", "captain", "major",
  "lieutenant_colonel", "colonel", "brigadier_general", "major_general", "lieutenant_general", "general",
]);

function lookupRank(soldier) {
  const rankId = soldier?.rankId;
  if (!rankId) return null;
  const side = soldier?.side;
  if (side === "zsu" || side === "rf") {
    const r = RANKS.sides[side].ranks.find((x) => x.rankId === rankId);
    if (r) return r;
  }
  for (const s of ["zsu", "rf"]) {
    const r = RANKS.sides[s].ranks.find((x) => x.rankId === rankId);
    if (r) return r;
  }
  return null;
}

/**
 * Категория выучки по званию: "officer" | "senior_nco" | "junior_sergeant" | "enlisted".
 * Работает и для синтетических объектов { rankId } / { rankTitleRu } / { rankCategory }.
 */
export function trainingRankGroup(soldier) {
  const rankId = String(soldier?.rankId ?? "");
  const info = lookupRank(soldier);
  const category = info?.category ?? soldier?.rankCategory ?? null;
  const title = String(info?.rankTitleRu ?? soldier?.rankTitleRu ?? soldier?.rank ?? "").toLowerCase();
  const code = String(info?.rankCode ?? soldier?.rankCode ?? "");
  if (category === "officer" || OFFICER_RANK_IDS.has(rankId) || /^OF-/.test(code) || /лейтенант|капитан|майор|полковник|генерал/.test(title)) {
    return "officer";
  }
  if (SENIOR_NCO_RANK_IDS.has(rankId) || category === "warrant"
    || /старший сержант|головний сержант|главный сержант|штаб-сержант|майстер-сержант|мастер-сержант|старшина|прапорщик/.test(title)) {
    return "senior_nco";
  }
  if (JUNIOR_SERGEANT_RANK_IDS.has(rankId) || /младший сержант|^сержант$|капрал/.test(title)) return "junior_sergeant";
  return "enlisted";
}

/** Проверяет тип службы; возвращает его без изменений. Бросает RangeError для неизвестного значения. */
export function normalizeServiceType(serviceType) {
  if (SERVICE_TYPES.includes(serviceType) || SERVICE_TYPE_ALIASES.includes(serviceType)) return serviceType;
  throw new RangeError("Unknown serviceType: " + JSON.stringify(serviceType) + " (expected one of " + [...SERVICE_TYPES, ...SERVICE_TYPE_ALIASES].join(", ") + ")");
}

// Веса назначения типа службы рядовым и младшим сержантам: [conscript, volunteer, contract].
const SPECIALIST_BILLETS = new Set([
  "sniper", "scout_sniper", "driver_mechanic", "gunner_operator", "btr_driver", "atgm_crew", "manpads_crew",
  "scout", "senior_scout", "scout_machine_gunner", "scout_radiotelephonist", "vehicle_commander_bmp", "vehicle_commander_btr",
]);
function serviceWeights(soldier, group) {
  if (group === "junior_sergeant") return [0.15, 0.3, 0.55];
  if (SPECIALIST_BILLETS.has(soldier?.billetId) || String(soldier?.squadId ?? "").startsWith("recon")) return [0.25, 0.4, 0.35];
  return [0.4, 0.35, 0.25];
}

/** Детерминированный тип службы: старший сержант и выше — контрактники; остальные — по роли и личности. */
export function assignServiceType(soldier, explicit) {
  if (explicit !== undefined && explicit !== null) return normalizeServiceType(explicit);
  const group = trainingRankGroup(soldier);
  if (group === "officer" || group === "senior_nco") return "contract";
  const key = [soldier?.side, soldier?.billetId, soldier?.rankId, soldier?.fullName, soldier?.callsign, soldier?.age].join("|");
  const u = hashSeed("service|" + key) / 4294967296;
  const [pc, pv] = serviceWeights(soldier, group);
  if (u < pc) return "conscript";
  if (u < pc + pv) return "volunteer";
  return "contract";
}

function r3t(v) { return Math.round(v * 1000) / 1000; }

function modifiersForScore(score) {
  return {
    oodaSecMult: r3t(1.4 - 0.6 * score),
    accuracyMult: r3t(0.75 + 0.45 * score),
    digSpeedMult: r3t(0.7 + 0.55 * score),
    suppressionResistMult: r3t(0.7 + 0.5 * score),
    tcccSpeedMult: r3t(0.7 + 0.55 * score),
  };
}

function tierForScore(score) {
  if (score < 0.38) return "novice";
  if (score < 0.56) return "regular";
  return "experienced";
}

/**
 * computeSoldierTraining(soldier) — чистая функция.
 * Возвращает { serviceType, serviceTypeLabel, trainingTier, trainingLabel, trainingScore,
 *   rankGroup, proficientWithAllSubordinateWeapons, modifiers }.
 */
export function computeSoldierTraining(soldier) {
  const s = soldier ?? {};
  const group = trainingRankGroup(s);
  let serviceType;
  if (s.serviceType !== undefined && s.serviceType !== null) serviceType = normalizeServiceType(s.serviceType);
  else serviceType = assignServiceType(s);
  let score;
  let tier;
  if (group === "officer") {
    score = OFFICER_TRAINING.score;
    tier = OFFICER_TRAINING.tier;
  } else if (group === "senior_nco") {
    score = SENIOR_NCO_TRAINING.score;
    tier = SENIOR_NCO_TRAINING.tier;
  } else {
    score = SERVICE_TYPE_BASE_TRAINING[serviceType] + (group === "junior_sergeant" ? JUNIOR_SERGEANT_TRAINING_BONUS : 0);
    score = r3t(Math.min(score, SENIOR_NCO_TRAINING.score - 0.1));
    tier = tierForScore(score);
  }
  return {
    serviceType,
    serviceTypeLabel: SERVICE_TYPE_LABELS[serviceType],
    trainingTier: tier,
    trainingLabel: TRAINING_LEVEL_LABELS[tier],
    trainingScore: score,
    rankGroup: group,
    proficientWithAllSubordinateWeapons: group === "officer",
    modifiers: modifiersForScore(score),
  };
}

/** Записывает поля типа службы и выучки на объект бойца (JSON-сериализуемо). */
export function assignTraining(soldier, explicitServiceType) {
  soldier.serviceType = assignServiceType(soldier, explicitServiceType);
  const t = computeSoldierTraining(soldier);
  soldier.serviceTypeLabel = t.serviceTypeLabel;
  soldier.trainingTier = t.trainingTier;
  soldier.trainingLabel = t.trainingLabel;
  soldier.trainingScore = t.trainingScore;
  soldier.trainingModifiers = { ...t.modifiers };
  soldier.proficientWithAllSubordinateWeapons = t.proficientWithAllSubordinateWeapons;
  return soldier;
}

function weaponIdOf(w) {
  if (w === null || w === undefined) return null;
  if (typeof w === "string") return w;
  if (typeof w === "object") return w.weaponId ?? w.id ?? null;
  return null;
}

/** Собственное закреплённое оружие бойца (основное, дополнительное, weaponId). */
export function ownWeaponIds(soldier) {
  const out = new Set();
  const eq = soldier?.equipment ?? {};
  for (const w of [eq.primaryWeapon, eq.secondaryWeapon, soldier?.weaponId, soldier?.primaryWeapon, soldier?.combat?.weaponId]) {
    const id = weaponIdOf(w);
    if (id) out.add(id);
  }
  if (out.size === 0 && soldier?.billetId && RANKS.billets[soldier.billetId]?.primaryWeapon) out.add(RANKS.billets[soldier.billetId].primaryWeapon);
  return out;
}

function unitWeaponSet(unitWeapons) {
  if (unitWeapons === undefined || unitWeapons === null) return null;
  const list = unitWeapons instanceof Set ? [...unitWeapons] : Array.isArray(unitWeapons) ? unitWeapons : [unitWeapons];
  const out = new Set();
  for (const w of list) {
    const id = weaponIdOf(w);
    if (id) out.add(id);
  }
  return out;
}

/**
 * canOperateWeaponWithoutPenalty(soldier, weaponId, unitWeapons) — чистая функция.
 * Офицер: true для своего оружия и любого оружия из unitWeapons; если unitWeapons не задан — true для любого оружия;
 *   если unitWeapons задан и weaponId не входит в него и не является своим — false.
 * Не офицер: true только для своего закреплённого оружия.
 * unitWeapons — Array, Set или не задан; элементы — строки weaponId или объекты { weaponId }.
 */
export function canOperateWeaponWithoutPenalty(soldier, weaponId, unitWeapons) {
  const wid = weaponIdOf(weaponId);
  if (!wid) return false;
  const own = ownWeaponIds(soldier);
  if (own.has(wid)) return true;
  const officer = trainingRankGroup(soldier) === "officer" || soldier?.proficientWithAllSubordinateWeapons === true;
  if (!officer) return false;
  const set = unitWeaponSet(unitWeapons);
  if (set === null) return true;
  return set.has(wid);
}

// ---------- OODA подразделения ----------

export const DEFAULT_BASE_OODA_SEC = 14;
export const OODA_COMMANDER_LOST_MULT = 1.35;
export const OODA_NO_EFFECTIVE_SOLDIERS_MULT = 1.5;
/** Подготовленность позиции: меньше = быстрее реакция. */
export const OODA_POSITION_MULT = Object.freeze({ ambush: 0.7, prepared: 0.8, dug_in: 0.85, hasty: 0.93, none: 1 });
/** Состояние развёртывания: deployed / prepared < stationary < on_the_move / moving. */
export const OODA_DEPLOYMENT_MULT = Object.freeze({
  deployed: 0.8, prepared: 0.8,
  stationary: 1, halted: 1,
  on_the_move: 1.3, moving: 1.3,
});
/** Управление огнём: radar_fcs < fcs < manual. */
export const OODA_FIRE_CONTROL_MULT = Object.freeze({ radar_fcs: 0.7, fcs: 0.85, manual: 1 });
export const OODA_FATIGUE_MAX_PENALTY = 0.5; // при усталости 1.0 время ×1.5
export const OODA_COMMS_MAX_PENALTY = 0.6;   // при качестве связи 0 время ×1.6

const COMMANDER_RE = /(leader|commander|командир|sergeant_major)/i;
const COMMANDER_BILLETS = new Set(["platoon_sergeant", "company_sergeant", "battalion_sergeant_major"]);

function isCommanderSoldier(s) {
  if (!s || typeof s !== "object") return false;
  if (s.isCommander === true || s.commander === true) return true;
  const b = String(s.billetId ?? "");
  if (COMMANDER_BILLETS.has(b)) return true;
  return COMMANDER_RE.test(b) || COMMANDER_RE.test(String(s.role ?? "")) || COMMANDER_RE.test(String(s.billetTitleRu ?? ""));
}

function isDeadSoldier(s) {
  if (!s) return true;
  if (s.alive === false || s.isAlive === false || s.dead === true || s.kia === true) return true;
  const st = s.statuses || s.medical || {};
  const tags = [s.status, s.tcccStatus, s.casualtyStatus, st.casualtyStatus, st.consciousness, s.consciousness, st.woundLevel]
    .filter((x) => typeof x === "string").map((x) => x.toLowerCase());
  return tags.some((t) => t === "dead" || t === "kia" || t === "killed");
}

function isCombatEffective(s) {
  if (isDeadSoldier(s)) return false;
  if (s.incapacitated === true) return false;
  const st = s.statuses || s.medical || {};
  const cons = st.consciousness ?? s.consciousness;
  if (cons === "unconscious") return false;
  const cs = String(st.casualtyStatus ?? s.casualtyStatus ?? "").toLowerCase();
  if (cs === "wounded_incapacitated" || cs === "incapacitated" || cs === "evacuated") return false;
  const wl = st.woundLevel ?? s.woundLevel;
  if (wl === "severe") return false;
  const ce = st.combatEffectiveness ?? s.combatEffectiveness;
  if (typeof ce === "number" && ce <= 0) return false;
  return true;
}

/** Собирает бойцов из разных форм подразделения: массив, { soldiers }, { members }, взвод { squads, hq }, { units }. */
export function collectUnitSoldiers(unit) {
  const out = [];
  const seen = new Set();
  const push = (s) => {
    if (!s || typeof s !== "object" || seen.has(s)) return;
    seen.add(s);
    out.push(s);
  };
  const looksLikeSoldier = (o) => o && typeof o === "object" && !Array.isArray(o)
    && (o.billetId !== undefined || o.rankId !== undefined || o.statuses !== undefined || o.fullName !== undefined
      || o.serviceType !== undefined || o.trainingScore !== undefined);
  const walk = (u, depth) => {
    if (!u || depth > 6) return;
    if (Array.isArray(u)) {
      for (const x of u) {
        if (looksLikeSoldier(x)) push(x);
        else walk(x, depth + 1);
      }
      return;
    }
    if (typeof u !== "object") return;
    let nested = false;
    for (const key of ["soldiers", "members"]) {
      if (Array.isArray(u[key])) {
        nested = true;
        for (const x of u[key]) { if (looksLikeSoldier(x)) push(x); }
      }
    }
    if (u.hq && typeof u.hq === "object") { nested = true; walk(u.hq, depth + 1); }
    for (const key of ["squads", "units", "subunits"]) {
      if (Array.isArray(u[key])) {
        for (const x of u[key]) {
          if (x && typeof x === "object" && (Array.isArray(x.soldiers) || Array.isArray(x.members) || looksLikeSoldier(x))) {
            nested = true;
            walk(x, depth + 1);
          }
        }
      }
    }
    if (!nested && looksLikeSoldier(u)) push(u);
  };
  walk(unit, 0);
  return out;
}

function norm01(v) {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  const x = v > 1 ? v / 100 : v;
  return clamp(x, 0, 1);
}

function positionMultiplier(unit, ctx) {
  let best = 1;
  const consider = (key) => {
    if (typeof key !== "string") return;
    const k = key.toLowerCase();
    const map = {
      ambush: "ambush", hold_fire_ambush: "ambush",
      prepared: "prepared", prepared_defense: "prepared", overhead_cover: "prepared", dugout: "prepared",
      dug_in: "dug_in", standing_trench: "dug_in", trench: "dug_in",
      hasty: "hasty",
    };
    const m = OODA_POSITION_MULT[map[k]];
    if (m !== undefined && m < best) best = m;
  };
  if (ctx.ambush === true || unit?.ambush === true) consider("ambush");
  if (ctx.prepared === true || unit?.prepared === true) consider("prepared");
  if (ctx.dugIn === true || ctx.dug_in === true || unit?.dugIn === true) consider("dug_in");
  for (const v of [ctx.stance, ctx.positionState, ctx.position, unit?.stance, unit?.positionState, unit?.posture, unit?.fortificationStage]) consider(v);
  const f = ctx.fortification ?? unit?.fortification;
  if (typeof f === "string") consider(f);
  else if (f && typeof f === "object") { consider(f.stage); consider(f.id); }
  return best;
}

function deploymentMultiplier(unit, ctx) {
  const v = ctx.deploymentState ?? unit?.deploymentState;
  if (typeof v !== "string") return 1;
  return OODA_DEPLOYMENT_MULT[v.toLowerCase()] ?? 1;
}

function fireControlMultiplier(unit, ctx) {
  const v = ctx.fireControl ?? unit?.fireControl;
  if (typeof v === "string") return OODA_FIRE_CONTROL_MULT[v.toLowerCase()] ?? 1;
  if (v && typeof v === "object" && typeof v.type === "string") return OODA_FIRE_CONTROL_MULT[v.type.toLowerCase()] ?? 1;
  return 1;
}

function fatigueFraction(unit, ctx, effective) {
  const direct = norm01(ctx.fatigue) ?? norm01(unit?.fatigue);
  if (direct !== null) return direct;
  const vals = effective.map((s) => norm01(s.statuses?.fatigue ?? s.fatigue)).filter((x) => x !== null);
  if (!vals.length) return 0;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

function commsFraction(unit, ctx) {
  for (const c of [ctx.commsQuality, unit?.commsQuality, unit?.comms?.quality]) {
    if (typeof c === "number" && Number.isFinite(c)) return clamp(c, 0, 1);
  }
  const status = unit?.comms?.status;
  if (status === "lost") return 0;
  if (status === "degraded") return 0.5;
  return 1;
}

function trainingOodaMult(s) {
  if (s.rankId === undefined && s.serviceType === undefined && typeof s.trainingModifiers?.oodaSecMult === "number") {
    return s.trainingModifiers.oodaSecMult;
  }
  return computeSoldierTraining(s).modifiers.oodaSecMult;
}

/**
 * computeUnitOodaSeconds(unit, ctx = {}) — время реакции OODA подразделения в секундах (конечное, > 0).
 *
 * unit: массив бойцов | { soldiers } | { members } | взвод { soldiers, squads, hq } | батальон { units } | один боец.
 * ctx (те же поля читаются с unit, если в ctx не заданы):
 *   baseOodaSec       — базовая величина, по умолчанию DEFAULT_BASE_OODA_SEC = 14 с;
 *   stance / positionState / ambush / dugIn / prepared / fortification — подготовленность позиции;
 *   deploymentState   — "deployed" | "prepared" | "stationary" | "halted" | "on_the_move" | "moving";
 *   fireControl       — "radar_fcs" | "fcs" | "manual";
 *   fatigue           — 0..1 (значения > 1 трактуются как шкала 0..100, как statuses.fatigue);
 *   commsQuality      — 0..1, по умолчанию 1;
 *   commanderAlive    — явное указание наличия боеспособного командира (true/false).
 * Итог = base × средняя выучка боеспособных × командир × позиция × развёртывание × СУО × усталость × связь.
 */
export function computeUnitOodaSeconds(unit, ctx = {}) {
  const c = ctx ?? {};
  const all = collectUnitSoldiers(unit);
  const effective = all.filter(isCombatEffective);
  const base = typeof c.baseOodaSec === "number" && c.baseOodaSec > 0 ? c.baseOodaSec : DEFAULT_BASE_OODA_SEC;

  let trainMult;
  if (effective.length) trainMult = effective.reduce((a, s) => a + trainingOodaMult(s), 0) / effective.length;
  else trainMult = OODA_NO_EFFECTIVE_SOLDIERS_MULT;

  const commanders = all.filter(isCommanderSoldier);
  let commanderOk;
  if (typeof c.commanderAlive === "boolean") commanderOk = c.commanderAlive;
  else if (unit && !Array.isArray(unit) && unit.commanderKia === true) commanderOk = false;
  else if (commanders.length) commanderOk = commanders.some(isCombatEffective);
  else commanderOk = false;
  const cmdMult = commanderOk ? 1 : OODA_COMMANDER_LOST_MULT;

  const u = unit && !Array.isArray(unit) && typeof unit === "object" ? unit : null;
  const posMult = positionMultiplier(u, c);
  const depMult = deploymentMultiplier(u, c);
  const fcMult = fireControlMultiplier(u, c);
  const fat = fatigueFraction(u, c, effective);
  const fatMult = 1 + OODA_FATIGUE_MAX_PENALTY * fat;
  const cq = commsFraction(u, c);
  const commsMult = 1 + OODA_COMMS_MAX_PENALTY * (1 - cq);

  let sec = base * trainMult * cmdMult * posMult * depMult * fcMult * fatMult * commsMult;
  if (!Number.isFinite(sec) || sec <= 0) sec = base;
  return Math.round(sec * 100) / 100;
}


// ---------- ранения и помощь ----------

/** Добавляет ранение бойцу. severity: light | moderate | severe (critical -> severe). */
export function inflictWound(soldier, { severity = "light", location = "leg", bleeding = null, woundType = "gunshot", tensionPneumothorax = false, id = null } = {}) {
  const level = normalizeWoundLevel(severity);
  if (level === "none") throw new RangeError("A wound cannot have severity none");
  const wound = {
    id: id ?? `${soldier.id}_w${soldier.statuses.wounds.length + 1}`,
    severity: level,
    woundLevel: level,
    location,
    woundType,
    bleeding: bleeding ?? (level === "light" ? "minor" : "massive"),
    tourniquetApplied: false,
    stabilized: false,
    tensionPneumothorax: Boolean(tensionPneumothorax),
    ifakApplied: false,
    clsApplied: false,
    outcome: null,
  };
  soldier.statuses.wounds.push(wound);
  refreshSoldierMedicalState(soldier);
  return wound;
}

function worstLevel(wounds) {
  let worst = "none";
  for (const w of wounds) if (LEVEL_ORDER[w.severity] > LEVEL_ORDER[worst]) worst = w.severity;
  return worst;
}

function aidKey(sources) {
  if (sources === "none" || !sources || sources.length === 0) return "none";
  const hasI = sources.includes("ifak");
  const hasC = sources.includes("cls_bag");
  if (hasI && hasC) return "ifak_cls_bag";
  return hasI ? "ifak" : "cls_bag";
}

/** Пересчитывает сводные поля карточки: woundLevel, aidReceived, aidSources, боеспособность. */
export function refreshSoldierMedicalState(soldier) {
  const st = soldier.statuses;
  const wounds = st.wounds;
  const sources = [];
  if (wounds.some((w) => w.ifakApplied)) sources.push("ifak");
  if (wounds.some((w) => w.clsApplied)) sources.push("cls_bag");
  st.aidReceived = sources.length > 0;
  st.aidSources = sources.length ? sources : "none";
  const key = aidKey(st.aidSources);

  if (st.casualtyStatus === "dead" || st.consciousness === "dead") {
    st.casualtyStatus = "dead";
    st.combatEffectiveness = 0;
    st.canAssistSquad = false;
    st.evacRequired = false;
    st.woundLevel = worstLevel(wounds);
    return st;
  }

  const level = worstLevel(wounds);
  st.woundLevel = level;
  const O = MED.outcomes;
  if (level === "none") {
    st.casualtyStatus = "healthy";
    st.combatEffectiveness = 1;
    st.canAssistSquad = true;
    st.evacRequired = false;
    st.survivalProbability = 1;
    st.deteriorationRatePerHour = 0;
    st.assistDurationMin = 0;
    st.evacuationWindowMin = null;
    return st;
  }

  st.evacRequired = true;
  st.survivalProbability = O.survivalProbability[key][level];
  st.deteriorationRatePerHour = O.deteriorationRatePerHour[key][level];
  st.evacuationWindowMin = O.evacuationWindowMin[key][level];

  if (level === "severe") {
    st.casualtyStatus = "wounded_incapacitated";
    st.combatEffectiveness = 0;
    st.canAssistSquad = false;
    st.assistDurationMin = 0;
  } else if (level === "moderate") {
    st.casualtyStatus = "wounded_moderate";
    st.combatEffectiveness = Math.min(O.moderateEffectivenessCap[key], 0.4);
    st.canAssistSquad = false;
    st.assistDurationMin = 0;
  } else {
    // light: помощь может дать временную ограниченную способность помогать группе
    const assisting = wounds.some((w) => w.severity === "light" && w.outcome === "assist");
    if (assisting) {
      st.casualtyStatus = "wounded_assisting";
      const eff = Math.max(...wounds.filter((w) => w.outcome === "assist").map((w) => w.assistEffectiveness ?? 0.35));
      st.combatEffectiveness = clamp(eff, O.lightAssistEffectivenessRange[0], O.lightAssistEffectivenessRange[1]);
      st.canAssistSquad = true;
      st.assistDurationMin = Math.max(...wounds.filter((w) => w.outcome === "assist").map((w) => w.assistDurationMin ?? 0));
    } else {
      st.casualtyStatus = "wounded_light";
      st.combatEffectiveness = 0.2;
      st.canAssistSquad = false;
      st.assistDurationMin = 0;
    }
  }
  return st;
}

function refuse(reason, extra = {}) {
  return { ok: false, reason, consumed: false, ...extra };
}

/**
 * Оказание помощи по TCCC.
 * actionId: "ifak" (или возможности IFAK) | "cls_bag" (или расширенные возможности CLS).
 * Нужен rng (детерминированный) для вероятностного исхода.
 */
export function applyTcccTreatment({ medicOrSelf, patient, actionId, woundId = null, rng }) {
  if (!patient || !patient.statuses) throw new TypeError("patient soldier required");
  if (!medicOrSelf || !medicOrSelf.equipment) throw new TypeError("medicOrSelf soldier required");
  const ifakActions = ["ifak", "apply_ifak", ...MED.kits.ifak.capabilities];
  const clsActions = ["cls_bag", "cls", "apply_cls_bag", "needle_decompression", "hypothermia_prevention", "trauma_stabilization", "evac_prep"];
  let kitKind = null;
  if (ifakActions.includes(actionId)) kitKind = "ifak";
  else if (clsActions.includes(actionId)) kitKind = "cls_bag";
  else return refuse("unknown_action");

  if (!rng || typeof rng.chance !== "function") throw new TypeError("applyTcccTreatment requires a deterministic rng");
  const st = patient.statuses;
  if (st.casualtyStatus === "dead") return refuse("patient_dead");

  const wounds = st.wounds;
  let wound = null;
  if (woundId !== null) wound = wounds.find((w) => w.id === woundId) || null;
  else {
    const flag = kitKind === "ifak" ? "ifakApplied" : "clsApplied";
    wound = wounds.find((w) => !w[flag]) || wounds[0] || null;
  }
  if (!wound) return refuse("wound_not_found");

  if (kitKind === "ifak") {
    if (wound.ifakApplied) return refuse("already_treated_with_ifak", { woundId: wound.id });
    const kit = medicOrSelf.equipment.ifak;
    if (!kit) return refuse("no_ifak");
    // расход: гемостатик или бандаж + перчатки; при массивном кровотечении конечности — жгут
    const limb = ["leg", "arm", "thigh", "forearm"].includes(wound.location);
    const needTourniquet = wound.bleeding === "massive" && limb;
    if (needTourniquet && itemRemaining(kit, "cat_gen7_tourniquet") < 1) return refuse("ifak_depleted");
    const dressing = itemRemaining(kit, "hemostatic_gauze") >= 1 ? "hemostatic_gauze"
      : itemRemaining(kit, "compression_bandage") >= 1 ? "compression_bandage" : null;
    if (!dressing) return refuse("ifak_depleted");
    const consumedItems = [];
    if (needTourniquet) { consumeItem(kit, "cat_gen7_tourniquet", 1); consumedItems.push("cat_gen7_tourniquet"); wound.tourniquetApplied = true; }
    consumeItem(kit, dressing, 1); consumedItems.push(dressing);
    if (itemRemaining(kit, "nitrile_gloves") >= 1) { consumeItem(kit, "nitrile_gloves", 1); consumedItems.push("nitrile_gloves"); }
    if ((wound.location === "chest" || wound.tensionPneumothorax) && itemRemaining(kit, "vented_chest_seal") >= 1) {
      consumeItem(kit, "vented_chest_seal", 1); consumedItems.push("vented_chest_seal");
    }
    kit.applications += 1;
    wound.ifakApplied = true;
    if (wound.bleeding === "massive") wound.bleeding = wound.severity === "light" ? "minor" : "controlled";
    recomputeSoldierMass(medicOrSelf);
    const res = resolveOutcome(patient, wound, rng, "ifak");
    refreshSoldierMedicalState(patient);
    return { ok: true, kit: "ifak", woundId: wound.id, consumed: true, consumedItems, providerId: medicOrSelf.id, patientId: patient.id, ...res, patientState: snapshotMedical(patient) };
  }

  // CLS bag
  if (!medicOrSelf.isPlatoonMedic || !medicOrSelf.equipment.clsBag) return refuse("provider_has_no_cls_bag");
  if (wound.clsApplied) return refuse("already_treated_with_cls", { woundId: wound.id });
  const bag = medicOrSelf.equipment.clsBag;
  if (bag.chargesRemaining <= 0) return refuse("cls_bag_depleted", { chargesRemaining: 0 });
  const consumedItems = [];
  for (const [itemId, n] of Object.entries(MED.kits.cls_bag.chargeConsumption)) {
    if (itemRemaining(bag, itemId) >= n) { consumeItem(bag, itemId, n); consumedItems.push(itemId); }
  }
  if (wound.severity === "severe" || wound.tensionPneumothorax) {
    for (const [itemId, n] of Object.entries(MED.kits.cls_bag.severeExtraConsumption)) {
      if (itemRemaining(bag, itemId) >= n) {
        consumeItem(bag, itemId, n); consumedItems.push(itemId);
        if (itemId === "needle_14g") wound.tensionPneumothorax = false;
      }
    }
  }
  if (wound.bleeding === "massive" && ["leg", "arm", "thigh", "forearm"].includes(wound.location)) wound.tourniquetApplied = true;
  bag.chargesRemaining -= 1;
  bag.applications += 1;
  wound.clsApplied = true;
  wound.stabilized = true;
  if (wound.bleeding !== "none") wound.bleeding = "controlled";
  recomputeSoldierMass(medicOrSelf);
  const res = resolveOutcome(patient, wound, rng, "cls_bag");
  refreshSoldierMedicalState(patient);
  return {
    ok: true, kit: "cls_bag", woundId: wound.id, consumed: true, consumedItems,
    chargesRemaining: bag.chargesRemaining, depleted: bag.chargesRemaining === 0,
    providerId: medicOrSelf.id, patientId: patient.id, ...res, patientState: snapshotMedical(patient),
  };
}

function resolveOutcome(patient, wound, rng, kitKind) {
  refreshSoldierMedicalState(patient);
  const key = aidKey(patient.statuses.aidSources);
  const O = MED.outcomes;
  const level = wound.severity;
  const pSurv = O.survivalProbability[key][level];
  const roll = rng.next();
  // Условная вероятность: если предыдущая помощь уже спасла это ранение с вероятностью pPrev,
  // повторный бросок проходит с pSurv / pPrev, поэтому дополнительная помощь никогда не снижает выживание.
  const pPrev = wound.survivalResolved ? (wound.survivalProbAtResolution ?? pSurv) : null;
  const pCond = pPrev === null ? pSurv : Math.min(1, pSurv / Math.max(pPrev, 1e-9));
  const survived = roll < pCond;
  wound.survivalResolved = survived;
  wound.survivalProbAtResolution = Math.max(pPrev ?? 0, pSurv);
  const result = { survivalProbability: pSurv, conditionalProbability: r3(pCond), survivalRoll: r3(roll), survived };
  if (!survived) {
    patient.statuses.casualtyStatus = "dead";
    patient.statuses.consciousness = "dead";
    wound.outcome = "died";
    return { ...result, outcome: "died" };
  }
  if (level === "light") {
    const pAssist = O.lightAssistProbability[key];
    const aRoll = rng.next();
    const assist = aRoll < pAssist;
    result.assistProbability = pAssist;
    result.assistRoll = r3(aRoll);
    if (assist) {
      const [lo, hi] = O.lightAssistEffectivenessRange;
      wound.outcome = "assist";
      wound.assistEffectiveness = r2(rng.nextFloat(lo, hi));
      const dKey = key === "none" ? kitKind : key;
      const [dlo, dhi] = O.assistDurationMin[dKey] ?? O.assistDurationMin.ifak;
      wound.assistDurationMin = rng.nextInt(dlo, dhi);
      return { ...result, outcome: "assist", assistEffectiveness: wound.assistEffectiveness, assistDurationMin: wound.assistDurationMin };
    }
    wound.outcome = "no_assist";
    return { ...result, outcome: "no_assist" };
  }
  wound.outcome = "stabilized_incapacitated";
  return { ...result, outcome: "stabilized_incapacitated" };
}

export function snapshotMedical(soldier) {
  const st = soldier.statuses;
  return {
    woundLevel: st.woundLevel,
    casualtyStatus: st.casualtyStatus,
    combatEffectiveness: st.combatEffectiveness,
    canAssistSquad: st.canAssistSquad,
    evacRequired: st.evacRequired,
    aidReceived: st.aidReceived,
    aidSources: Array.isArray(st.aidSources) ? [...st.aidSources] : st.aidSources,
    survivalProbability: st.survivalProbability,
    deteriorationRatePerHour: st.deteriorationRatePerHour,
    assistDurationMin: st.assistDurationMin,
    evacuationWindowMin: st.evacuationWindowMin,
  };
}

/** Пополнение CLS bag медика (логистика). */
export function resupplyClsBag(medic) {
  if (!medic.equipment.clsBag) return { ok: false, reason: "provider_has_no_cls_bag" };
  medic.equipment.clsBag = createClsBag();
  recomputeSoldierMass(medic);
  return { ok: true, chargesRemaining: medic.equipment.clsBag.chargesRemaining };
}

export { latLonToMgrs };
