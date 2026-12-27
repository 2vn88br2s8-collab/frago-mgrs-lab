// src/squad_combat.js — Точка подключения Волны 2 (@WARNO):
// Поиндивидуальная стрельба каждого бойца в составе подразделения.
// Чистый ES-модуль без DOM и только детерминированный RNG (строго детерминированный RNG).

import { createRng } from "./rng.js";
import { distanceMeters } from "./mgrs.js";
import { inflictWound, refreshSoldierMedicalState } from "./soldier_model.js";

export const SQUAD_COMBAT_CONTRACT_VERSION = "1.0.0";

const DEFAULT_MAX_RANGE_M = 600;
const BASE_HIT_AT_100M = 0.24;

function isCombatCapable(soldier) {
  if (!soldier) return false;
  if (soldier.alive === false) return false;
  const med = soldier.medical || {};
  if (med.consciousness === "unconscious") return false;
  if (med.worstWound === "severe") return false;
  return true;
}

function unitAnchor(unit) {
  if (!unit) return null;
  if (unit.position && typeof unit.position.lat === "number" && typeof unit.position.lon === "number") {
    return unit.position;
  }
  if (typeof unit.lat === "number" && typeof unit.lon === "number") {
    return { lat: unit.lat, lon: unit.lon };
  }
  return null;
}

/**
 * Проверяет, может ли подразделение открыть огонь по цели.
 * @param {object} attackerUnit
 * @param {object} targetUnit
 * @param {object} [context]
 */
export function canSquadEngage(attackerUnit, targetUnit, context = {}) {
  if (!attackerUnit || !targetUnit) {
    return { ok: false, reason: "Нет стрелка или цели", rangeM: null, ableShooters: 0 };
  }
  if (attackerUnit.id === targetUnit.id || attackerUnit.side === targetUnit.side) {
    return { ok: false, reason: "Нельзя вести огонь по своим", rangeM: 0, ableShooters: 0 };
  }
  const shooters = (attackerUnit.soldiers || []).filter(isCombatCapable);
  if (shooters.length === 0) {
    return { ok: false, reason: "Нет боеспособных бойцов", rangeM: null, ableShooters: 0 };
  }
  const targets = (targetUnit.soldiers || []).filter((s) => s && s.alive !== false);
  if (targets.length === 0) {
    return { ok: false, reason: "Цель уже выведена из строя", rangeM: null, ableShooters: shooters.length };
  }
  const posA = unitAnchor(attackerUnit);
  const posB = unitAnchor(targetUnit);
  const rangeM = typeof context.rangeM === "number"
    ? context.rangeM
    : (posA && posB ? Math.round(distanceMeters(posA, posB)) : 250);
  const maxRangeM = typeof context.maxRangeM === "number" ? context.maxRangeM : DEFAULT_MAX_RANGE_M;
  if (context.hasLos === false) {
    return { ok: false, reason: "Нет прямой видимости (LOS перекрыта)", rangeM, ableShooters: shooters.length };
  }
  if (rangeM > maxRangeM) {
    return { ok: false, reason: `Дистанция ${rangeM} м превышает дальность (${maxRangeM} м)`, rangeM, ableShooters: shooters.length };
  }
  return { ok: true, reason: "Огонь разрешён", rangeM, ableShooters: shooters.length };
}

/**
 * Разрешает залп подразделения: каждый боеспособный боец ведёт индивидуальный огонь.
 * @param {object} attackerUnit
 * @param {object} targetUnit
 * @param {object} [context] { rng, seed, rangeM, coverFactor, hasLos, turn }
 */
export function resolveSquadVolley(attackerUnit, targetUnit, context = {}) {
  const check = canSquadEngage(attackerUnit, targetUnit, context);
  if (!check.ok) {
    return {
      ok: false,
      reason: check.reason,
      rangeM: check.rangeM,
      shots: [],
      hits: 0,
      casualties: [],
      suppressionDelta: 0,
      ammoSpent: 0,
      logEntries: [{ kind: "combat", text: `${attackerUnit?.name || "Отряд"}: ${check.reason}` }],
    };
  }

  const rng = context.rng || createRng(context.seed ?? 1337);
  const rangeM = Math.max(10, check.rangeM);
  const coverFactor = typeof context.coverFactor === "number" ? Math.max(0.15, Math.min(1, context.coverFactor)) : 0.7;
  const shooters = (attackerUnit.soldiers || []).filter(isCombatCapable);
  const aliveTargets = () => (targetUnit.soldiers || []).filter((s) => s && s.alive !== false);

  const shots = [];
  const casualties = [];
  let hits = 0;
  let ammoSpent = 0;

  for (const shooter of shooters) {
    const pool = aliveTargets();
    if (pool.length === 0) break;

    const weaponId = shooter.loadout?.primaryWeaponId || shooter.primaryWeaponId || "ak74";
    const burstRounds = /pk|rpk|m240|mg/i.test(weaponId) ? 6 : (/svd|dmr|sniper/i.test(weaponId) ? 1 : 3);
    ammoSpent += burstRounds;

    const rangeFactor = Math.min(1.2, 100 / Math.max(60, rangeM));
    const woundPenalty = shooter.medical?.worstWound === "moderate" ? 0.55 : (shooter.medical?.worstWound === "light" ? 0.85 : 1);
    const pHit = Math.max(0.02, Math.min(0.65, BASE_HIT_AT_100M * rangeFactor * coverFactor * woundPenalty));

    const roll = rng.next();
    const hit = roll < pHit;
    let victimId = null;
    let severity = null;

    if (hit) {
      hits += 1;
      const victim = pool[Math.floor(rng.next() * pool.length) % pool.length];
      victimId = victim.id;
      const sevRoll = rng.next();
      severity = sevRoll < 0.5 ? "light" : (sevRoll < 0.85 ? "moderate" : "severe");
      const locList = ["leg", "arm", "torso", "shoulder"];
      const location = locList[Math.floor(rng.next() * locList.length) % locList.length];
      inflictWound(victim, { severity, location, woundType: "gunshot" });
      refreshSoldierMedicalState(victim);
      casualties.push({
        shooterId: shooter.id,
        victimId: victim.id,
        victimName: victim.fullName || victim.name || victim.id,
        severity,
        location,
      });
    }

    shots.push({
      shooterId: shooter.id,
      shooterName: shooter.fullName || shooter.name || shooter.id,
      weaponId,
      rounds: burstRounds,
      pHit: Math.round(pHit * 1000) / 1000,
      hit,
      victimId,
      severity,
    });
  }

  const suppressionDelta = Math.min(40, Math.round(shots.length * 2.5 + hits * 6));
  targetUnit.suppression = Math.min(100, (targetUnit.suppression || 0) + suppressionDelta);

  const summaryText = `${attackerUnit.name} → ${targetUnit.name} (${rangeM} м): ${shots.length} стрелков, ${ammoSpent} патр., попаданий: ${hits}, подавление +${suppressionDelta}%`;
  const logEntries = [{ kind: "combat", text: summaryText }];
  for (const c of casualties) {
    const sevRu = c.severity === "severe" ? "тяжёлое" : (c.severity === "moderate" ? "среднее" : "лёгкое");
    logEntries.push({
      kind: "medical",
      text: `Ранение: ${c.victimName} (${targetUnit.name}) — ${sevRu} (${c.location})`,
    });
  }

  return {
    ok: true,
    reason: "Залп выполнен",
    rangeM,
    shots,
    hits,
    casualties,
    suppressionDelta,
    ammoSpent,
    logEntries,
  };
}
