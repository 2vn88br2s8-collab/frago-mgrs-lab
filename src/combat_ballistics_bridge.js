// Мост баллистики, проекционной брони, покомпонентных повреждений техники и СИБЗ пехоты.
// Объединяет data/ovt_combat_profiles.json и src/vehicle_damage_ballistics.js
// в единый детерминированный API для прямого огня (OPORD) и огневой поддержки (FRAGO).
// 100% офлайн, без сторонних библиотек, единый детерминированный RNG (src/rng.js).

import OVT_COMBAT_PROFILES from "../data/ovt_combat_profiles.json" with { type: "json" };
import { createRng } from "./rng.js";
import { latLonToUtm, mgrsToUtm } from "./mgrs.js";
import { getActiveAoGridFrame } from "./terrain_dem.js";
import {
  createVehicleDamageState,
  applyVehicleHit,
  resolveBallisticShot,
  evaluateAtgmDefense,
  isGuidedInFlight,
  evaluateWarheadImpact,
  normalizeWarheadType,
} from "./vehicle_damage_ballistics.js";

export { OVT_COMBAT_PROFILES };

function isNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function r2(v) {
  return Math.round(v * 100) / 100;
}

function r3(v) {
  return Math.round(v * 1000) / 1000;
}

function deepCopy(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function resolveRng(rngOrSeed, fallbackLabel = "combat-bridge") {
  if (rngOrSeed && typeof rngOrSeed.next === "function") return rngOrSeed;
  return createRng(rngOrSeed ?? fallbackLabel);
}

function forkRng(rng, label) {
  return typeof rng.fork === "function" ? rng.fork(label) : rng;
}

// Зона для «голых» easting/northing без zone: зона активной сетки AO (не фиксированная зона).
function activeFrameZone() {
  const f = getActiveAoGridFrame();
  return f && Number.isInteger(f.zone) ? f.zone : undefined;
}

function extractPoint(raw, fallbackZone = activeFrameZone()) {
  if (!raw) return null;
  if (typeof raw === "string") {
    try {
      const u = mgrsToUtm(raw);
      return { e: u.eastingM, n: u.northingM, zone: u.zone, mgrs: raw };
    } catch {
      return null;
    }
  }
  if (typeof raw !== "object") return null;
  if (raw.position) {
    const p = extractPoint(raw.position, fallbackZone);
    if (p) return p;
  }
  if (raw.pos) {
    const p = extractPoint(raw.pos, fallbackZone);
    if (p) return p;
  }
  if (raw.physics?.position) {
    const p = extractPoint(raw.physics.position, fallbackZone);
    if (p) return p;
  }
  if (raw.center) {
    const p = extractPoint(raw.center, fallbackZone);
    if (p) return p;
  }
  if (raw.utm && typeof raw.utm === "object") {
    const e = Number(raw.utm.eastingM ?? raw.utm.easting);
    const n = Number(raw.utm.northingM ?? raw.utm.northing);
    if (isNum(e) && isNum(n)) return { e, n, zone: raw.utm.zone ?? fallbackZone };
  }
  const e = isNum(raw.easting) ? raw.easting
    : isNum(raw.eastingM) ? raw.eastingM
      : isNum(raw.e) ? raw.e
        : isNum(raw.x) ? raw.x
          : null;
  const n = isNum(raw.northing) ? raw.northing
    : isNum(raw.northingM) ? raw.northingM
      : isNum(raw.n) ? raw.n
        : isNum(raw.y) ? raw.y
          : null;
  if (e !== null && n !== null) {
    const out = { e, n };
    if (raw.zone !== undefined) out.zone = raw.zone;
    if (isNum(raw.lat)) out.lat = raw.lat;
    if (isNum(raw.lon)) out.lon = raw.lon;
    if (typeof raw.mgrs === "string") out.mgrs = raw.mgrs;
    return out;
  }
  if (typeof raw.mgrs === "string") {
    try {
      const u = mgrsToUtm(raw.mgrs);
      return { e: u.eastingM, n: u.northingM, zone: u.zone, mgrs: raw.mgrs };
    } catch {
      return null;
    }
  }
  if (isNum(raw.lat) && isNum(raw.lon)) {
    // широта/долгота: зона самой точки (или явная raw.zone)
    const u = raw.zone !== undefined && raw.zone !== null
      ? latLonToUtm(raw.lat, raw.lon, { zone: raw.zone })
      : latLonToUtm(raw.lat, raw.lon);
    return { e: u.eastingM, n: u.northingM, zone: u.zone, lat: raw.lat, lon: raw.lon };
  }
  return null;
}

function pointToCenter(pt) {
  if (!pt) return { easting: 0, northing: 0 };
  const out = { easting: r2(pt.e), northing: r2(pt.n) };
  if (pt.zone !== undefined) out.zone = pt.zone;
  if (isNum(pt.lat)) out.lat = pt.lat;
  if (isNum(pt.lon)) out.lon = pt.lon;
  if (typeof pt.mgrs === "string") out.mgrs = pt.mgrs;
  return out;
}

// ---------------------------------------------------------------------------
// Поиск профилей ОВТ и интерполяция бронепробития
// ---------------------------------------------------------------------------

export function resolveOvtVehicleProfile(unitOrId) {
  if (!unitOrId) return null;
  const aliases = OVT_COMBAT_PROFILES.profileAliases || {};
  const vehicles = OVT_COMBAT_PROFILES.vehicles || {};
  if (typeof unitOrId === "string") {
    const k = unitOrId.toLowerCase().trim();
    const id = aliases[k] ?? k;
    return vehicles[id] ? { id, ...vehicles[id] } : null;
  }
  if (typeof unitOrId === "object") {
    if (unitOrId.armor && typeof unitOrId.armor === "object" && unitOrId.armor.front) {
      return unitOrId;
    }
    const raw = unitOrId.vehicleProfileId
      ?? unitOrId.profileId
      ?? unitOrId.vehicle?.profileId
      ?? unitOrId.damageState?.profileId
      ?? unitOrId.vehicleType
      ?? unitOrId.vehicleClass
      ?? null;
    if (raw) {
      const k = String(raw).toLowerCase().trim();
      const id = aliases[k] ?? k;
      if (vehicles[id]) return { id, ...vehicles[id] };
    }
    if (unitOrId.kind === "vehicle" || unitOrId.isVehicle) {
      return vehicles.btr80 ? { id: "btr80", ...vehicles.btr80 } : null;
    }
  }
  return null;
}

export function resolveOvtWeaponProfile(weaponOrId, ammoType = null) {
  const weapons = OVT_COMBAT_PROFILES.weapons || {};
  let base = null;
  let id = null;
  if (typeof weaponOrId === "string") {
    id = weaponOrId;
    base = weapons[weaponOrId] || null;
  } else if (weaponOrId && typeof weaponOrId === "object") {
    id = weaponOrId.weaponId ?? weaponOrId.id ?? null;
    const fromJson = id && Object.hasOwn(weapons, id) ? weapons[id] : null;
    if (fromJson) {
      // Каталог data/ovt_combat_profiles.json главный; legacy-объект только дополняет отсутствующие поля.
      base = { ...weaponOrId, ...fromJson };
      const has = (k) => Object.hasOwn(fromJson, k);
      // Связанные legacy-поля также не должны подменять характеристики каталога.
      for (const group of [["guidance", "guided"], ["penetrationMm", "penetrationByRangeM"]]) {
        if (group.some(has)) {
          for (const k of group) if (!has(k)) delete base[k];
        }
      }
    } else {
      base = { ...weaponOrId };
    }
  }
  if (!base) {
    base = { ...weapons.ak74 };
    id = id || "ak74";
  }
  const merged = { weaponId: id, ...base };
  if (ammoType && merged.ammoVariants) {
    const normAmmo = normalizeWarheadType(ammoType);
    const variant = merged.ammoVariants[normAmmo] ?? merged.ammoVariants[ammoType];
    if (variant) {
      Object.assign(merged, variant);
    } else {
      merged.warheadType = normAmmo;
    }
  } else if (ammoType) {
    merged.warheadType = normalizeWarheadType(ammoType);
  }
  return merged;
}

/**
 * Кусочно-линейная интерполяция бронепробития (мм) по дальности (м).
 * За пределами таблицы значения зажимаются к крайним точкам.
 */
export function interpolatePenetrationMm(weaponSpec, rangeM = 0) {
  const spec = typeof weaponSpec === "string" ? resolveOvtWeaponProfile(weaponSpec) : (weaponSpec || {});
  const table = spec.penetrationByRangeM;
  if (!Array.isArray(table) || table.length === 0) {
    return Math.max(0, Number(spec.penetrationMm) || 0);
  }
  const r = Math.max(0, Number(rangeM) || 0);
  if (r <= table[0][0]) return Math.max(0, Number(table[0][1]) || 0);
  const last = table[table.length - 1];
  if (r >= last[0]) return Math.max(0, Number(last[1]) || 0);
  for (let i = 0; i < table.length - 1; i += 1) {
    const [r0, p0] = table[i];
    const [r1m, p1] = table[i + 1];
    if (r >= r0 && r <= r1m) {
      const span = r1m - r0;
      const t = span > 0 ? (r - r0) / span : 0;
      return Math.max(0, p0 + (p1 - p0) * t);
    }
  }
  return Math.max(0, Number(spec.penetrationMm) || 0);
}

// ---------------------------------------------------------------------------
// 1. Инициализация и синхронизация damageState техники
// ---------------------------------------------------------------------------

function attachDamageMetadata(ds, meta) {
  if (!ds || !meta) return ds;
  if (meta.profileId !== undefined) ds.profileId = meta.profileId;
  if (meta.armorByAspect) ds.armorByAspect = deepCopy(meta.armorByAspect);
  if (Array.isArray(meta.optics)) ds.optics = [...meta.optics];
  if (isNum(meta.flammabilityMult)) ds.flammabilityMult = meta.flammabilityMult;
  return ds;
}

function syncUnitWithDamageState(unit, ds) {
  if (!unit || !ds) return;
  const hp = Math.round(clamp(ds.hullHp, 0, 100));
  if (Array.isArray(ds.crew)) ds.crew = ds.crew.map((m) => (m && typeof m === "object" ? (m.id ?? null) : m));
  unit.damageState = ds;
  unit.integrity = hp;
  // Потеря машины — состояние машины, а не гибель подразделения: unit.destroyed / combat.destroyed не пишутся.
  if (ds.destroyed) unit.vehicleLost = true;
  else unit.destroyed = false;
  if (unit.combat && typeof unit.combat === "object") {
    unit.combat.integrity = hp;
    if (!ds.destroyed) unit.combat.destroyed = false;
  }
  if (unit.vehicle && typeof unit.vehicle === "object") {
    unit.vehicle.damageState = ds;
    unit.vehicle.integrity = hp;
    unit.vehicle.destroyed = Boolean(ds.destroyed);
  }
}

/**
 * Ленивая инициализация и синхронизация damageState техники из JSON-профиля ОВТ.
 * Синхронизирует unit.integrity, unit.combat.integrity, unit.vehicle.integrity и флаги destroyed.
 */
export function ensureVehicleDamageState(unit, ovtProfile = null) {
  if (!unit || typeof unit !== "object") {
    throw new TypeError("ensureVehicleDamageState: требуется объект юнита техники");
  }
  const profile = ovtProfile ? resolveOvtVehicleProfile(ovtProfile) ?? ovtProfile : resolveOvtVehicleProfile(unit);
  const existing = unit.damageState ?? unit.vehicle?.damageState ?? null;

  let ds;
  if (existing && typeof existing === "object" && existing.components && existing.defense && existing.fire && "hullHp" in existing) {
    ds = existing;
    if (!ds.armorByAspect && profile?.armor) ds.armorByAspect = deepCopy(profile.armor);
    if (!ds.optics && Array.isArray(profile?.optics)) ds.optics = [...profile.optics];
    if (!ds.profileId && profile?.id) ds.profileId = profile.id;
    if (!isNum(ds.flammabilityMult) && isNum(profile?.flammabilityMult)) ds.flammabilityMult = profile.flammabilityMult;
  } else {
    const initialIntegrity = isNum(unit.integrity) ? unit.integrity
      : isNum(unit.combat?.integrity) ? unit.combat.integrity
        : isNum(unit.vehicle?.integrity) ? unit.vehicle.integrity
          : isNum(profile?.integrity) ? profile.integrity
            : 100;
    const armorMm = isNum(unit.armorMm) ? unit.armorMm
      : isNum(profile?.armorMm) ? profile.armorMm
        : 30;
    const crewSrc = Array.isArray(unit.soldiers) ? unit.soldiers
      : Array.isArray(unit.crew) ? unit.crew
        : undefined;
    const crew = Array.isArray(crewSrc) ? crewSrc.map((m) => (m && typeof m === "object" ? (m.id ?? null) : m)) : undefined;
    ds = createVehicleDamageState({
      id: unit.id ?? null,
      name: unit.name ?? profile?.labelRu ?? "машина",
      hullHp: initialIntegrity,
      armorMm,
      defense: unit.defense ?? profile?.defense,
      crew,
      crewTrainingScore: unit.crewTrainingScore,
    });
    attachDamageMetadata(ds, {
      profileId: profile?.id ?? unit.vehicleProfileId ?? unit.profileId ?? null,
      armorByAspect: profile?.armor ?? null,
      optics: profile?.optics ?? null,
      flammabilityMult: profile?.flammabilityMult ?? 1.0,
    });
  }

  syncUnitWithDamageState(unit, ds);
  return ds;
}

// ---------------------------------------------------------------------------
// 2. Вычисление проекции попадания, угла встречи и эффективной брони + ДЗ
// ---------------------------------------------------------------------------

/**
 * Вычисляет проекцию попадания (front | side | rear | top) по азимуту стрелок -> цель
 * и курсу цели, а также эффективную броню с учётом угла встречи и ДЗ (ERA).
 */
export function resolveImpactAspect(attackerPos, targetPos, targetHeadingDeg = 0, opts = {}) {
  const topAttack = Boolean(opts.topAttack);
  const warheadType = normalizeWarheadType(opts.warheadType ?? "AP");
  const tandem = Boolean(opts.tandem);
  const isCe = warheadType === "HEAT" || warheadType === "HE" || warheadType === "FAE" || warheadType === "incendiary";

  let aspect = "front";
  let obliquityDeg = 0;

  if (topAttack) {
    aspect = "top";
    obliquityDeg = 0;
  } else {
    const aPt = extractPoint(attackerPos);
    const tPt = extractPoint(targetPos);
    const heading = ((Number(targetHeadingDeg) || 0) % 360 + 360) % 360;
    if (aPt && tPt) {
      const dx = aPt.e - tPt.e;
      const dy = aPt.n - tPt.n;
      if (dx !== 0 || dy !== 0) {
        // Азимут от цели к стрелку (откуда приходит снаряд): 0° = север (+n), 90° = восток (+e)
        const bearingToAttacker = (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360;
        const rel = Math.abs(((bearingToAttacker - heading + 540) % 360) - 180);
        if (rel <= 45) {
          aspect = "front";
          obliquityDeg = rel;
        } else if (rel >= 135) {
          aspect = "rear";
          obliquityDeg = 180 - rel;
        } else {
          aspect = "side";
          obliquityDeg = Math.abs(90 - rel);
        }
      }
    }
  }

  const armorMap = opts.armorByAspect ?? opts.vehicleProfile?.armor ?? null;
  const fallbackArmor = isNum(opts.fallbackArmorMm) ? opts.fallbackArmorMm : 0;
  let baseArmorMm = fallbackArmor;
  let eraBonusMm = 0;

  if (armorMap && armorMap[aspect]) {
    const a = armorMap[aspect];
    baseArmorMm = isCe ? (Number(a.ceMm) || 0) : (Number(a.keMm) || 0);
    const rawEra = isCe ? (Number(a.eraCeBonusMm) || 0) : (Number(a.eraKeBonusMm) || 0);
    // Тандемная БЧ нейтрализует ~85% защитного эффекта ДЗ
    eraBonusMm = tandem ? Math.round(rawEra * 0.15) : Math.round(rawEra);
  }

  const obRad = clamp(obliquityDeg, 0, 60) * Math.PI / 180;
  const obMult = aspect === "top" ? 1 : Math.min(1.45, 1 / Math.max(0.5, Math.cos(obRad)));
  const effectiveBaseMm = baseArmorMm * obMult;
  const effectiveArmorMm = Math.round(effectiveBaseMm + eraBonusMm);

  return {
    aspect,
    obliquityDeg: r2(obliquityDeg),
    baseArmorMm: r2(baseArmorMm),
    effectiveArmorMm,
    eraBonusMm,
  };
}

// ---------------------------------------------------------------------------
// 3. Единое разрешение выстрела по технике
// ---------------------------------------------------------------------------

function extractLivingCrew(unit) {
  const list = Array.isArray(unit?.soldiers) ? unit.soldiers
    : Array.isArray(unit?.crew) ? unit.crew
      : [];
  return list.filter((s) => s && s.alive !== false && s.status !== "dead" && s.status !== "kia");
}

function rollCrewCasualties(targetUnit, hitResult, rng) {
  if (!hitResult || !hitResult.hullPenetrated) return [];
  const crew = extractLivingCrew(targetUnit);
  if (crew.length === 0) return [];
  const destroyed = Boolean(hitResult.state?.destroyed);
  const count = destroyed
    ? Math.min(crew.length, Math.max(1, Math.ceil(crew.length * 0.75)))
    : (rng.next() < 0.7 ? 1 : Math.min(crew.length, 2));
  const out = [];
  const pool = [...crew];
  for (let i = 0; i < count && pool.length > 0; i += 1) {
    const idx = Math.floor(rng.next() * pool.length);
    const member = pool.splice(idx, 1)[0];
    const severity = destroyed ? "severe" : (rng.next() < 0.45 ? "severe" : rng.next() < 0.75 ? "moderate" : "light");
    const location = rollHitLocation(rng, { stance: "mounted", coverId: "vehicle", blast: true });
    out.push({
      soldierId: member.id ?? `crew_${i + 1}`,
      severity,
      location,
      cause: hitResult.ignited ? "burn_shrapnel" : "shrapnel",
    });
  }
  return out;
}

/**
 * Единое разрешение выстрела по технике:
 * 1) Проверка защиты от ПТУР/РПГ (дым -> КОЭП -> КАЗ) с колбэком onSpawnSmoke.
 * 2) Расчёт проекции попадания, угла встречи, эффективной брони и ДЗ.
 * 3) Расчёт КВО, надёжности, БЧ и покомпонентных повреждений через vehicle_damage_ballistics.js.
 * 4) Синхронизация unit.integrity / unit.destroyed и возврат расширенных + legacy-полей shot.
 */
export function resolveAntiVehicleEngagementShot(params = {}) {
  const {
    attackerUnit = null,
    shooter = null,
    targetUnit,
    weaponSpec: rawWeaponSpec,
    ammoType = null,
    rangeM: explicitRangeM,
    hitRollPassed,
    nearbyUnits = [],
    weather = null,
    rng: rawRng,
    seed,
    onSpawnSmoke = null,
    topAttack: topAttackOverride,
    targetHeadingDeg: headingOverride,
  } = params;

  if (!targetUnit || typeof targetUnit !== "object") {
    throw new TypeError("resolveAntiVehicleEngagementShot: требуется targetUnit");
  }

  const rng = resolveRng(rawRng ?? seed, `av-shot|${attackerUnit?.id ?? "atk"}|${targetUnit.id ?? "tgt"}`);
  const weapon = resolveOvtWeaponProfile(rawWeaponSpec, ammoType);
  const profile = resolveOvtVehicleProfile(targetUnit);
  const ds = ensureVehicleDamageState(targetUnit, profile);
  const meta = {
    profileId: ds.profileId,
    armorByAspect: ds.armorByAspect,
    optics: ds.optics,
    flammabilityMult: ds.flammabilityMult,
  };

  const aPt = extractPoint(params.attackerPos ?? shooter ?? attackerUnit);
  const tPt = extractPoint(params.targetPos ?? targetUnit);
  const rangeM = isNum(explicitRangeM)
    ? Math.max(0, explicitRangeM)
    : (aPt && tPt ? Math.hypot(tPt.e - aPt.e, tPt.n - aPt.n) : 100);

  const warheadType = normalizeWarheadType(weapon.warheadType ?? (weapon.kind === "frag" ? "HE" : "AP"));
  const topAttack = topAttackOverride !== undefined ? Boolean(topAttackOverride) : Boolean(weapon.topAttack);
  const heading = isNum(headingOverride)
    ? headingOverride
    : (isNum(targetUnit.headingDeg) ? targetUnit.headingDeg : (isNum(targetUnit.heading) ? targetUnit.heading : 0));

  const penetrationMm = r2(interpolatePenetrationMm(weapon, rangeM));
  const aspectInfo = resolveImpactAspect(aPt, tPt, heading, {
    topAttack,
    armorByAspect: ds.armorByAspect,
    fallbackArmorMm: ds.armorMm,
    warheadType,
    tandem: Boolean(weapon.tandem),
  });

  const logEntries = [];
  let defenseResult = null;
  let intercepted = false;

  // 1. Защита от ПТУР / РПГ (soft-kill только против управляемых -> hard-kill КАЗ)
  const guidedInFlight = isGuidedInFlight(weapon);
  const isAtgmOrRpg = weapon.kind === "anti_armor" || guidedInFlight;
  if (isAtgmOrRpg && hitRollPassed !== false) {
    const threat = {
      type: guidedInFlight ? "atgm" : "rpg",
      guidance: weapon.guidance == null ? "unguided" : weapon.guidance,
      name: weapon.labelRu ?? weapon.weaponId ?? "ПТУР",
      topAttack,
      speedMps: weapon.speedMps ?? 200,
    };
    if (aPt && tPt && (tPt.e !== aPt.e || tPt.n !== aPt.n)) {
      const bearing = Math.atan2(aPt.e - tPt.e, aPt.n - tPt.n) * 180 / Math.PI;
      threat.relativeAzimuthDeg = Math.abs((((bearing - heading) % 360) + 540) % 360 - 180);
      threat.aspect = aspectInfo.aspect;
    } else if (topAttack) {
      threat.aspect = "top";
    }
    defenseResult = evaluateAtgmDefense(ds, threat, { rng: forkRng(rng, "atgm-defense") });
    attachDamageMetadata(defenseResult.state, meta);
    syncUnitWithDamageState(targetUnit, defenseResult.state);
    for (const line of defenseResult.logEntries || []) {
      logEntries.push({ kind: "defense", text: line });
    }
    if (defenseResult.smokeUsed && typeof onSpawnSmoke === "function") {
      const smokeCfg = profile?.defense?.smokeLaunchers || {};
      onSpawnSmoke({
        center: pointToCenter(tPt),
        radiusM: smokeCfg.radiusM || 35,
        density: 0.85,
        durationTurns: smokeCfg.durationTurns || 2,
        blocksThermal: Boolean(smokeCfg.blocksThermal),
        source: "vehicle_launcher",
        side: targetUnit.side ?? null,
        targetUnit,
      });
    }
    if (defenseResult.defeated) {
      intercepted = true;
      return {
        intercepted: true,
        defenseResult,
        ballisticResult: null,
        hitResult: null,
        aspect: aspectInfo.aspect,
        obliquityDeg: aspectInfo.obliquityDeg,
        effectiveArmorMm: aspectInfo.effectiveArmorMm,
        eraBonusMm: aspectInfo.eraBonusMm,
        hullPenetrated: false,
        ignited: false,
        missionKill: Boolean(targetUnit.damageState.missionKill),
        crewCasualties: [],
        strayHits: [],
        logEntries,
        // Legacy shot fields
        armorMm: aspectInfo.effectiveArmorMm,
        penetrationMm: Math.round(penetrationMm),
        penetrated: false,
        vehicleDamage: 0,
        vehicleIntegrity: Math.round(targetUnit.damageState.hullHp),
        result: "intercepted",
      };
    }
  }

  // 2. Промах по броску точности для кинетического/стрелкового огня
  const kinetic = warheadType === "AP" || warheadType === "HEAT";
  if (hitRollPassed === false && kinetic) {
    return {
      intercepted: false,
      defenseResult,
      ballisticResult: null,
      hitResult: null,
      aspect: aspectInfo.aspect,
      obliquityDeg: aspectInfo.obliquityDeg,
      effectiveArmorMm: aspectInfo.effectiveArmorMm,
      eraBonusMm: aspectInfo.eraBonusMm,
      hullPenetrated: false,
      ignited: false,
      missionKill: Boolean(targetUnit.damageState.missionKill),
      crewCasualties: [],
      strayHits: [],
      logEntries,
      armorMm: aspectInfo.effectiveArmorMm,
      penetrationMm: Math.round(penetrationMm),
      penetrated: false,
      vehicleDamage: 0,
      vehicleIntegrity: Math.round(targetUnit.damageState.hullHp),
      result: "miss",
    };
  }

  // 3. Баллистический выстрел (КВО, надёжность, случайные попадания)
  const tx = tPt ? tPt.e : 0;
  const ty = tPt ? tPt.n : 0;
  const nearbyMapped = (Array.isArray(nearbyUnits) ? nearbyUnits : [])
    .map((u) => {
      const p = extractPoint(u);
      if (!p) return null;
      return {
        id: u.id ?? null,
        name: u.name ?? null,
        x: p.e,
        y: p.n,
        radiusM: u.radiusM ?? 3,
        armorMm: u.damageState?.armorMm ?? u.armorMm ?? 0,
        cover: u.cover,
      };
    })
    .filter(Boolean);

  const effectiveCep = hitRollPassed === true
    ? 0
    : (hitRollPassed === false ? Math.max(weapon.cepM ?? 6, 6) : (weapon.cepM ?? 1.5));

  const ballisticResult = resolveBallisticShot({
    targetX: tx,
    targetY: ty,
    target: {
      id: targetUnit.id ?? null,
      name: targetUnit.name ?? profile?.labelRu ?? "цель",
      x: tx,
      y: ty,
      radiusM: targetUnit.radiusM ?? 3,
      armorMm: aspectInfo.effectiveArmorMm,
    },
    cepM: effectiveCep,
    reliability: weapon.reliability ?? 0.96,
    warheadType,
    fuzeType: weapon.fuzeType ?? "contact",
    weather,
    caliberMm: weapon.caliberMm ?? 30,
    targetArmorMm: aspectInfo.effectiveArmorMm,
    penetrationMm,
    nearbyUnits: nearbyMapped,
    rng: forkRng(rng, "ballistic"),
  });

  for (const line of ballisticResult.logEntries || []) {
    logEntries.push({ kind: "ballistics", text: line });
  }

  if (ballisticResult.dud) {
    return {
      intercepted: false,
      defenseResult,
      ballisticResult,
      hitResult: null,
      aspect: aspectInfo.aspect,
      obliquityDeg: aspectInfo.obliquityDeg,
      effectiveArmorMm: aspectInfo.effectiveArmorMm,
      eraBonusMm: aspectInfo.eraBonusMm,
      hullPenetrated: false,
      ignited: false,
      missionKill: Boolean(targetUnit.damageState.missionKill),
      crewCasualties: [],
      strayHits: [],
      logEntries,
      armorMm: aspectInfo.effectiveArmorMm,
      penetrationMm: Math.round(penetrationMm),
      penetrated: false,
      vehicleDamage: 0,
      vehicleIntegrity: Math.round(targetUnit.damageState.hullHp),
      result: "dud",
    };
  }

  let hitResult = null;
  let crewCasualties = [];
  if (ballisticResult.directHit || ballisticResult.primaryHit) {
    hitResult = applyVehicleHit(
      targetUnit.damageState,
      {
        warheadType,
        distanceM: ballisticResult.distanceToTargetM,
        directHit: ballisticResult.directHit,
        targetArmorMm: aspectInfo.effectiveArmorMm,
        penetrationMm,
        fuzeType: weapon.fuzeType ?? "contact",
        weather,
        caliberMm: weapon.caliberMm ?? 30,
        impact: ballisticResult.impact,
        rng: forkRng(rng, "vehicle-hit"),
      },
    );
    attachDamageMetadata(hitResult.state, meta);
    syncUnitWithDamageState(targetUnit, hitResult.state);
    for (const line of hitResult.logEntries || []) {
      logEntries.push({ kind: "combat", text: line });
    }
    crewCasualties = rollCrewCasualties(targetUnit, hitResult, forkRng(rng, "crew"));
  }

  const hullPenetrated = Boolean(hitResult?.hullPenetrated);
  const vehicleDamage = Math.round(hitResult?.hullDamage ?? 0);
  const vehicleIntegrity = Math.round(targetUnit.damageState.hullHp);
  const legacyResult = !hitResult
    ? "miss"
    : (hullPenetrated ? "penetrated" : "deflected");

  return {
    intercepted: false,
    defenseResult,
    ballisticResult,
    hitResult,
    aspect: aspectInfo.aspect,
    obliquityDeg: aspectInfo.obliquityDeg,
    effectiveArmorMm: aspectInfo.effectiveArmorMm,
    eraBonusMm: aspectInfo.eraBonusMm,
    hullPenetrated,
    ignited: Boolean(hitResult?.ignited),
    missionKill: Boolean(targetUnit.damageState.missionKill),
    crewCasualties,
    strayHits: ballisticResult.strayHits || [],
    logEntries,
    // Legacy shot fields (совместимость со squad_combat.js)
    armorMm: aspectInfo.effectiveArmorMm,
    penetrationMm: Math.round(penetrationMm),
    penetrated: hullPenetrated,
    vehicleDamage,
    vehicleIntegrity,
    result: legacyResult,
  };
}

// ---------------------------------------------------------------------------
// 3b. Непрямое (артиллерийское / миномётное) воздействие на технику для FRAGO
// ---------------------------------------------------------------------------

/**
 * Применяет разрыв снаряда/мины ОВгП к юниту техники (крыша / topAttack).
 * Вызывается из fire_support.js:applyIndirectFireImpacts через opts.onVehicleImpact(unit, impact, spec, rng).
 * impact: { easting, northing, roundIndex? }
 * spec: { caliberMm?, warheadType?, ammoType?, fuzeType?, weather?, lethalRadiusM?, fragRadiusM?, penetrationMm?, targetCover? }
 */
export function applyIndirectImpactToVehicle(unit, impact, spec = {}, rng = null) {
  if (!unit || typeof unit !== "object") {
    throw new TypeError("applyIndirectImpactToVehicle: требуется объект юнита техники");
  }
  const r = resolveRng(rng, `indirect-veh|${unit.id ?? "v"}|${impact?.roundIndex ?? 0}`);
  const profile = resolveOvtVehicleProfile(unit);
  const ds = ensureVehicleDamageState(unit, profile);
  const meta = {
    profileId: ds.profileId,
    armorByAspect: ds.armorByAspect,
    optics: ds.optics,
    flammabilityMult: ds.flammabilityMult,
  };

  const uPt = extractPoint(unit);
  const iPt = extractPoint(impact);
  const distanceM = uPt && iPt ? Math.hypot(uPt.e - iPt.e, uPt.n - iPt.n) : 0;
  const targetRadiusM = isNum(unit.radiusM) ? unit.radiusM : 3.5;
  const directHit = distanceM <= targetRadiusM;

  const rawType = spec.warheadType ?? spec.ammoType ?? "HE";
  const warheadType = normalizeWarheadType(rawType);
  const caliberMm = isNum(spec.caliberMm) ? spec.caliberMm : 122;
  const fuzeType = spec.fuzeType ?? "contact";

  const aspectInfo = resolveImpactAspect(iPt, uPt, unit.headingDeg ?? 0, {
    topAttack: true,
    armorByAspect: ds.armorByAspect,
    fallbackArmorMm: ds.armorMm,
    warheadType,
    tandem: Boolean(spec.tandem),
  });

  const whImpact = evaluateWarheadImpact(warheadType, {
    distanceM,
    directHit,
    targetArmorMm: aspectInfo.effectiveArmorMm,
    targetCover: spec.targetCover ?? unit.cover,
    fuzeType,
    weather: spec.weather,
    caliberMm,
    ...(isNum(spec.penetrationMm) ? { penetrationMm: spec.penetrationMm } : {}),
  });

  const effectiveRadiusM = Math.max(
    whImpact.effectiveRadiusM || 0,
    isNum(spec.fragRadiusM) ? spec.fragRadiusM : 0,
  );

  if (!directHit && distanceM > effectiveRadiusM) {
    return {
      hit: false,
      directHit: false,
      distanceM: r2(distanceM),
      aspect: "top",
      effectiveArmorMm: aspectInfo.effectiveArmorMm,
      hullPenetrated: false,
      hullDamage: 0,
      vehicleDamage: 0,
      vehicleIntegrity: Math.round(ds.hullHp),
      componentDamageApplied: { optics: 0, weapons: 0, mobility: 0, comms: 0 },
      ignited: false,
      missionKill: Boolean(ds.missionKill),
      destroyed: Boolean(ds.destroyed),
      hitResult: null,
      logEntries: [],
    };
  }

  const hitResult = applyVehicleHit(ds, {
    warheadType,
    distanceM,
    directHit,
    targetArmorMm: aspectInfo.effectiveArmorMm,
    fuzeType,
    weather: spec.weather,
    caliberMm,
    impact: whImpact,
    rng: forkRng(r, "indirect-hit"),
  });
  attachDamageMetadata(hitResult.state, meta);
  syncUnitWithDamageState(unit, hitResult.state);

  return {
    hit: true,
    directHit,
    distanceM: r2(distanceM),
    aspect: "top",
    effectiveArmorMm: aspectInfo.effectiveArmorMm,
    hullPenetrated: hitResult.hullPenetrated,
    hullDamage: hitResult.hullDamage,
    vehicleDamage: Math.round(hitResult.hullDamage),
    vehicleIntegrity: Math.round(hitResult.state.hullHp),
    componentDamageApplied: hitResult.componentDamageApplied,
    ignited: hitResult.ignited,
    missionKill: hitResult.missionKill,
    destroyed: Boolean(hitResult.state.destroyed),
    hitResult,
    logEntries: (hitResult.logEntries || []).map((text) => ({ kind: "indirect_combat", text })),
  };
}

// ---------------------------------------------------------------------------
// 4. Чтение боевых модификаторов от покомпонентных повреждений
// ---------------------------------------------------------------------------

/**
 * Чистая функция чтения боевых модификаторов от состояния узлов техники.
 */
export function getVehicleComponentModifiers(unit) {
  const profile = resolveOvtVehicleProfile(unit);
  const baseOptics = Array.isArray(unit?.damageState?.optics)
    ? [...unit.damageState.optics]
    : (Array.isArray(profile?.optics) ? [...profile.optics] : ["naked_eye"]);

  const ds = unit?.damageState ?? unit?.vehicle?.damageState ?? null;
  if (!ds || !ds.components) {
    return {
      canMove: !unit?.destroyed,
      speedMult: unit?.destroyed ? 0 : 1.0,
      canFireMain: !unit?.destroyed,
      fireAccuracyMult: unit?.destroyed ? 0 : 1.0,
      opticsAvailable: baseOptics,
      opticsRangeMult: 1.0,
      commsStatus: "ok",
      commsDegraded: false,
      missionKill: Boolean(unit?.destroyed),
    };
  }

  const mob = ds.components.mobility?.status ?? "ok";
  const wep = ds.components.weapons?.status ?? "ok";
  const opt = ds.components.optics?.status ?? "ok";
  const com = ds.components.comms?.status ?? "ok";
  const destroyed = Boolean(ds.destroyed);

  const canMove = !destroyed && mob !== "destroyed";
  const speedMult = !canMove ? 0 : (mob === "damaged" ? 0.55 : 1.0);
  const canFireMain = !destroyed && wep !== "destroyed";
  const wepAcc = wep === "damaged" ? 0.65 : 1.0;
  const optAcc = opt === "destroyed" ? 0.35 : (opt === "damaged" ? 0.75 : 1.0);
  const fireAccuracyMult = !canFireMain ? 0 : r3(wepAcc * optAcc);
  const opticsAvailable = opt === "destroyed" ? ["naked_eye"] : baseOptics;
  const opticsRangeMult = opt === "destroyed" ? 0.45 : (opt === "damaged" ? 0.65 : 1.0);

  return {
    canMove,
    speedMult,
    canFireMain,
    fireAccuracyMult,
    opticsAvailable,
    opticsRangeMult,
    commsStatus: com,
    commsDegraded: com !== "ok",
    missionKill: Boolean(ds.missionKill || destroyed),
  };
}

// ---------------------------------------------------------------------------
// 5. Пехотная баллистика: локализация попадания, зональный СИБЗ и сплэш
// ---------------------------------------------------------------------------

const HIT_LOCATION_ORDER = Object.freeze(["leg", "arm", "torso", "shoulder", "head"]);

const DUG_IN_COVERS = new Set(["dug_in", "trench", "foxhole", "bunker", "building_fortified", "standing_trench"]);
const PARTIAL_COVERS = new Set(["kneeling", "partial_cover", "low_wall", "woodline", "rubble", "building", "crater"]);

/**
 * Взвешенный детерминированный выбор анатомической зоны попадания
 * с учётом стойки, укрытия и типа поражающего фактора (пуля / осколки).
 */
export function rollHitLocation(rng, opts = {}) {
  const r = resolveRng(rng, "hit-location");
  const stance = String(opts.stance ?? "standing").toLowerCase();
  const coverId = String(opts.coverId ?? "open").toLowerCase();
  const blast = Boolean(opts.blast);

  let weights;
  if (stance === "dug_in" || DUG_IN_COVERS.has(coverId)) {
    weights = blast
      ? { leg: 0.04, arm: 0.16, torso: 0.22, shoulder: 0.24, head: 0.34 }
      : { leg: 0.02, arm: 0.15, torso: 0.28, shoulder: 0.25, head: 0.30 };
  } else if (stance === "prone") {
    weights = blast
      ? { leg: 0.12, arm: 0.18, torso: 0.28, shoulder: 0.22, head: 0.20 }
      : { leg: 0.08, arm: 0.16, torso: 0.30, shoulder: 0.24, head: 0.22 };
  } else if (stance === "kneeling" || PARTIAL_COVERS.has(coverId)) {
    weights = blast
      ? { leg: 0.16, arm: 0.18, torso: 0.34, shoulder: 0.17, head: 0.15 }
      : { leg: 0.12, arm: 0.16, torso: 0.38, shoulder: 0.18, head: 0.16 };
  } else {
    weights = blast
      ? { leg: 0.26, arm: 0.20, torso: 0.32, shoulder: 0.12, head: 0.10 }
      : { leg: 0.22, arm: 0.14, torso: 0.42, shoulder: 0.12, head: 0.10 };
  }

  const total = HIT_LOCATION_ORDER.reduce((acc, k) => acc + weights[k], 0);
  let pick = r.next() * total;
  for (const loc of HIT_LOCATION_ORDER) {
    pick -= weights[loc];
    if (pick <= 0) return loc;
  }
  return "torso";
}

function resolvePersonalArmorProfile(victim) {
  const catalog = OVT_COMBAT_PROFILES.personalArmor || {};
  const explicitId = victim?.personalArmorId ?? victim?.equipment?.personalArmorId ?? null;
  if (explicitId && catalog[explicitId]) {
    return { id: explicitId, profile: catalog[explicitId] };
  }
  if (typeof victim?.armorMm === "number" && victim.armorMm > 0) {
    const zones = {
      torso: { keMm: victim.armorMm, fragResist: 0.80 },
    };
    if (victim?.equipment?.helmet !== false) {
      zones.head = { keMm: Math.min(victim.armorMm, 4), fragResist: 0.75 };
    }
    return { id: "legacy_armor_mm", profile: { labelRu: "СИБЗ", zones, fragResist: 0.35 } };
  }
  if (victim?.equipment?.armor) {
    return { id: "vest_br3", profile: catalog.vest_br3 || { zones: { torso: { keMm: 6, fragResist: 0.8 }, head: { keMm: 4, fragResist: 0.75 } } } };
  }
  if (victim?.equipment?.helmet) {
    return { id: "helmet_only", profile: catalog.helmet_only || { zones: { head: { keMm: 4, fragResist: 0.75 } } } };
  }
  return { id: "none", profile: catalog.none || { zones: {}, fragResist: 0 } };
}

/**
 * Проверка зональной защиты СИБЗ для конкретной анатомической зоны попадания
 * с учётом падения кинетического бронепробития с дальностью.
 */
export function evaluatePersonalArmor(victim, location, weaponSpec, rangeM = 100, rng = null) {
  const r = resolveRng(rng, "personal-armor");
  const weapon = resolveOvtWeaponProfile(weaponSpec);
  const { id: armorClassId, profile } = resolvePersonalArmorProfile(victim);
  const zone = profile?.zones?.[location] ?? null;
  const effectivePenetrationMm = r2(interpolatePenetrationMm(weapon, rangeM));
  const zoneArmorMm = r2(Number(zone?.keMm) || 0);
  const isBlast = Boolean(weapon.blast || weapon.kind === "frag" || weapon.warheadType === "HE");

  if (!zone) {
    return {
      protected: false,
      stopped: false,
      bluntTrauma: false,
      armorClassId,
      location,
      effectivePenetrationMm,
      zoneArmorMm: 0,
    };
  }

  if (isBlast) {
    const fragResist = clamp(Number(zone.fragResist) || 0, 0, 0.95);
    if (fragResist <= 0) {
      return {
        protected: false,
        stopped: false,
        bluntTrauma: false,
        armorClassId,
        location,
        effectivePenetrationMm,
        zoneArmorMm,
      };
    }
    const stopped = r.next() < fragResist;
    const bluntTrauma = stopped && r.next() < 0.25;
    return {
      protected: true,
      stopped,
      bluntTrauma,
      armorClassId,
      location,
      effectivePenetrationMm,
      zoneArmorMm,
    };
  }

  if (zoneArmorMm <= 0) {
    return {
      protected: false,
      stopped: false,
      bluntTrauma: false,
      armorClassId,
      location,
      effectivePenetrationMm,
      zoneArmorMm: 0,
    };
  }

  let stopped = false;
  let bluntTrauma = false;
  if (zoneArmorMm >= effectivePenetrationMm) {
    const margin = (zoneArmorMm - effectivePenetrationMm) / Math.max(1, zoneArmorMm);
    const pStop = clamp(0.65 + 0.30 * margin, 0.65, 0.95);
    stopped = r.next() < pStop;
    bluntTrauma = stopped && (effectivePenetrationMm / Math.max(1, zoneArmorMm)) > 0.55;
  }

  return {
    protected: true,
    stopped,
    bluntTrauma,
    armorClassId,
    location,
    effectivePenetrationMm,
    zoneArmorMm,
  };
}

/**
 * Осколочно-фугасный сплэш для blast-оружия (ГП-25, АГС-17, РПГ, 30-мм/125-мм ОФ)
 * по бойцам целевого и соседних подразделений в радиусе разрыва.
 * Использует evaluateWarheadImpact из vehicle_damage_ballistics.js.
 */
export function resolveInfantryBlastSplash({
  impactPoint,
  targetUnit = null,
  weaponSpec,
  nearbyUnits = [],
  coverBySoldierId = {},
  rng: rawRng = null,
  seed,
} = {}) {
  const rng = resolveRng(rawRng ?? seed, "infantry-blast-splash");
  const weapon = resolveOvtWeaponProfile(weaponSpec);
  const warheadType = normalizeWarheadType(weapon.warheadType === "AP" ? "HE" : (weapon.warheadType ?? "HE"));
  const caliberMm = isNum(weapon.caliberMm) ? weapon.caliberMm : 40;
  const fuzeType = weapon.fuzeType ?? "contact";
  const impPt = extractPoint(impactPoint);

  const probe = evaluateWarheadImpact(warheadType, {
    distanceM: 0,
    directHit: true,
    caliberMm,
    fuzeType,
  });
  const impactRadiusM = r2(Math.max(
    isNum(weapon.blastRadiusM) ? weapon.blastRadiusM : 0,
    Math.min(probe.effectiveRadiusM || 0, isNum(weapon.blastRadiusM) ? weapon.blastRadiusM * 1.5 : (probe.effectiveRadiusM || 8)),
  ));

  const units = [];
  const seenUnits = new Set();
  for (const u of [targetUnit, ...(Array.isArray(nearbyUnits) ? nearbyUnits : [])]) {
    if (!u || typeof u !== "object") continue;
    const key = u.id ?? u;
    if (seenUnits.has(key)) continue;
    seenUnits.add(key);
    units.push(u);
  }

  const affected = [];
  const logEntries = [];
  let totalWounded = 0;

  for (const u of units) {
    const unitPt = extractPoint(u);
    const soldiers = Array.isArray(u.soldiers) ? u.soldiers : (Array.isArray(u.roster) ? u.roster : []);
    for (let idx = 0; idx < soldiers.length; idx += 1) {
      const s = soldiers[idx];
      if (!s || s.alive === false || s.status === "dead" || s.status === "kia") continue;
      let sPt = extractPoint(s);
      if (!sPt && unitPt) {
        // Детерминированное рассредоточение бойцов отделения, если индивидуальные координаты не заданы
        const angle = (idx * 2.399963229728653) % (Math.PI * 2);
        const rad = idx === 0 ? 0 : Math.min(6, 1.5 + idx * 0.7);
        sPt = { e: unitPt.e + Math.cos(angle) * rad, n: unitPt.n + Math.sin(angle) * rad };
      }
      if (!impPt || !sPt) continue;
      const distM = Math.hypot(sPt.e - impPt.e, sPt.n - impPt.n);
      if (distM > impactRadiusM) continue;

      const coverId = String(coverBySoldierId[s.id] ?? s.coverId ?? u.coverId ?? u.cover ?? "open").toLowerCase();
      const stance = String(s.stance ?? u.stance ?? "standing").toLowerCase();
      const coverMult = DUG_IN_COVERS.has(coverId) || stance === "dug_in" ? 0.30
        : (stance === "prone" ? 0.55 : (PARTIAL_COVERS.has(coverId) ? 0.65 : 1.0));

      const wh = evaluateWarheadImpact(warheadType, {
        distanceM: distM,
        directHit: distM <= 1.0,
        caliberMm,
        fuzeType,
        targetCover: coverId,
      });

      const radialK = clamp(1 - (distM / Math.max(1, impactRadiusM)) ** 1.35, 0, 1);
      const pHit = clamp((0.15 + 0.75 * radialK) * coverMult * clamp(wh.effectiveDamage / 50, 0.35, 1.4), 0, 0.95);
      const suppressionDelta = r2(Math.max(2, wh.suppressionDelta * 0.35 * radialK));

      let wounded = false;
      let severity = null;
      let location = null;
      let armorStopped = false;

      if (rng.next() < pHit) {
        location = rollHitLocation(rng, { stance, coverId, blast: true });
        const armorRes = evaluatePersonalArmor(s, location, { ...weapon, blast: true }, distM, rng);
        armorStopped = armorRes.stopped;
        if (!armorStopped) {
          wounded = true;
          totalWounded += 1;
          const sevRoll = rng.next() * (0.6 + 0.8 * radialK);
          severity = sevRoll > 0.85 ? "severe" : (sevRoll > 0.45 ? "moderate" : "light");
          logEntries.push({
            kind: "splash",
            text: `Разрыв (${weapon.labelRu ?? weapon.weaponId}): боец ${s.id ?? idx} в ${r2(distM)} м — ранение (${severity}, ${location}).`,
          });
        } else if (armorRes.bluntTrauma) {
          wounded = true;
          totalWounded += 1;
          severity = "light";
          logEntries.push({
            kind: "splash",
            text: `Разрыв (${weapon.labelRu ?? weapon.weaponId}): СИБЗ остановил осколок (${location}), лёгкая контузия.`,
          });
        }
      }

      affected.push({
        unitId: u.id ?? null,
        soldierId: s.id ?? `soldier_${idx}`,
        distanceM: r2(distM),
        coverId,
        wounded,
        severity,
        location,
        armorStopped,
        suppressionDelta,
      });
    }
  }

  return {
    impactRadiusM,
    affected,
    totalWounded,
    logEntries,
  };
}
