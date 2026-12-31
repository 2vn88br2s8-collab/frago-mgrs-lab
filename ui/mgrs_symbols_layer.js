// ui/mgrs_symbols_layer.js — Векторный слой тактических знаков APP-6D / Наказ №140 на 2D-карте MGRS.
// Контракт: SYMBOLS_LAYER_CONTRACT_VERSION = "1.0.0" (renderSymbols, hitTestSymbols).

import * as natoRenderer from "../src/nato_symbol_renderer.js";
import { describeUnitStatusBadges } from "./mgrs_card_roster.js";
import { resolveSquadFrontDeg } from "../src/engineering.js";
import UI_DISPLAY_PARAMS from "../data/ui_display_params.json" with { type: "json" };
import STRUCTURES_DATA from "../data/sandbox_structures.json" with { type: "json" };

export const SYMBOLS_LAYER_CONTRACT_VERSION = "1.0.0";

const MAX_CACHE_ENTRIES = 512;
const MIN_HIT_RADIUS_PX = 24;
const DEFAULT_HIT_RADIUS_PX = 28;
const SOLDIER_EXPAND_MIN_ZOOM = 16;

// Единая палитра сторон: все дружественные подгруппы/отделения — единый светло-голубой (без оранжевого).
const SIDE_PALETTE = Object.freeze({
  friendly: Object.freeze({
    fill: "#80E0FF",
    fillAlpha: "rgba(128, 224, 255, 0.24)",
    stroke: "#00A8E8",
    ink: "#0B5ED7",
    light: "#80E0FF",
    text: "#E0F7FF",
    sectorFill: "rgba(128, 224, 255, 0.11)",
    sectorStroke: "rgba(128, 224, 255, 0.72)",
    envelopeFill: "rgba(128, 224, 255, 0.09)",
    envelopeStroke: "rgba(128, 224, 255, 0.62)",
  }),
  hostile: Object.freeze({
    fill: "#FF8080",
    fillAlpha: "rgba(255, 128, 128, 0.24)",
    stroke: "#DC2626",
    ink: "#C81E1E",
    light: "#FF8080",
    text: "#FEE2E2",
    sectorFill: "rgba(255, 128, 128, 0.11)",
    sectorStroke: "rgba(255, 128, 128, 0.72)",
    envelopeFill: "rgba(255, 128, 128, 0.09)",
    envelopeStroke: "rgba(255, 128, 128, 0.62)",
  }),
  // «Полигон»: вторая сторона ЗСУ (symbolTone "dark_blue") — дружественная рамка, более тёмная синяя заливка.
  dark_blue: Object.freeze({
    fill: "#4FB3E8",
    fillAlpha: "rgba(79, 179, 232, 0.24)",
    stroke: "#003A8C",
    ink: "#003A8C",
    light: "#4FB3E8",
    text: "#D6EEFB",
    sectorFill: "rgba(79, 179, 232, 0.11)",
    sectorStroke: "rgba(79, 179, 232, 0.72)",
    envelopeFill: "rgba(79, 179, 232, 0.09)",
    envelopeStroke: "rgba(79, 179, 232, 0.62)",
  }),
});

/** Палитра стороны с учётом оттенка: тонированные отряды («dark_blue») получают синюю палитру вместо вражеской. */
function paletteFor(aff, tone) {
  if (tone === "dark_blue") return SIDE_PALETTE.dark_blue;
  return SIDE_PALETTE[aff] || SIDE_PALETTE.friendly;
}

function toneKeyPart(tone) {
  return tone ? "|" + tone : "";
}

const ACTION_ALIASES = Object.freeze({
  assault: "attack",
  advance: "attack",
  fire_attack: "attack_by_fire",
  fire_support: "support_by_fire",
  screen: "recon",
  observe: "recon",
  retreat: "withdraw",
  move: "move_route",
  route: "move_route",
});

const OFFENSIVE_ACTIONS = new Set([
  "attack",
  "attack_by_fire",
  "support_by_fire",
  "move_route",
  "recon",
]);

const DEFENSIVE_ACTIONS = new Set([
  "defend",
  "block",
  "ambush",
  "suppress",
]);

const STAGING_POSTURES = new Set([
  "staging",
  "assembly",
  "rest",
  "bivouac",
  "location",
  "halt",
  "camp",
]);

// Кэш SVG-изображений (data:image/svg+xml) и статистика попаданий.
const svgCache = new Map();
const cacheStats = { hits: 0, misses: 0 };

export function clearSymbolCache() {
  svgCache.clear();
  cacheStats.hits = 0;
  cacheStats.misses = 0;
}

/** Ключи кэша SVG (для проверок состава ключа). */
export function getSymbolCacheKeys() {
  return Array.from(svgCache.keys());
}

export function getSymbolCacheStats() {
  return {
    size: svgCache.size,
    hits: cacheStats.hits,
    misses: cacheStats.misses,
  };
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function finiteNum(v, fallback) {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function affiliationOf(unitOrSide) {
  if (!unitOrSide) return "friendly";
  if (typeof unitOrSide === "string") {
    const low = unitOrSide.trim().toLowerCase();
    if (low === "rf" || low === "hostile" || low === "enemy" || low === "red") return "hostile";
    return "friendly";
  }
  const raw = unitOrSide.affiliation || unitOrSide.side;
  return affiliationOf(raw);
}

function sideFromAffiliation(aff) {
  return aff === "hostile" ? "rf" : "zsu";
}

function normalizeActionKey(raw) {
  if (!raw || typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  return ACTION_ALIASES[key] || key;
}

function resolveFormationPosture(unitOrAction, explicitPosture) {
  const pRaw = explicitPosture || (unitOrAction && typeof unitOrAction === "object" ? (unitOrAction.posture || unitOrAction.formationMode) : null);
  if (pRaw && typeof pRaw === "string") {
    const p = pRaw.trim().toLowerCase();
    if (STAGING_POSTURES.has(p)) return "staging";
    if (p === "offense" || p === "offensive" || p === "attack" || p === "assault") return "offense";
    if (p === "defense" || p === "defensive" || p === "defend") return "defense";
    if (p === "withdraw" || p === "retreat") return "withdraw";
  }
  const rawAction = typeof unitOrAction === "string"
    ? unitOrAction
    : (unitOrAction && (unitOrAction.tacticalAction || unitOrAction.action || unitOrAction.orderAction));
  const actionKey = normalizeActionKey(rawAction);
  if (actionKey && STAGING_POSTURES.has(actionKey)) return "staging";
  if (actionKey === "withdraw") return "withdraw";
  if (actionKey && OFFENSIVE_ACTIONS.has(actionKey)) return "offense";
  if (actionKey && DEFENSIVE_ACTIONS.has(actionKey)) return "defense";
  return "defense";
}

function getUnitSoldiers(unit) {
  if (!unit || typeof unit !== "object") return [];
  if (Array.isArray(unit.soldiers)) return unit.soldiers;
  if (Array.isArray(unit.roster)) return unit.roster;
  if (Array.isArray(unit.members)) return unit.members;
  return [];
}

function isVehicleUnit(unit) {
  if (!unit || typeof unit !== "object") return false;
  if (unit.kind === "vehicle" || unit.kind === "equipment" || unit.isVehicle === true) return true;
  if (unit.vehicleClass || unit.equipmentClass) return true;
  if (unit.profileId && unit.profileId !== "soldier" && unit.profileId !== "infantry" && !unit.unitClass) {
    return true;
  }
  return false;
}

function inferEchelon(unit) {
  if (!unit || typeof unit !== "object") return "squad";
  if (natoRenderer.isSubSquadUnit(unit)) {
    const e = typeof unit.echelon === "string" ? unit.echelon.toLowerCase() : "";
    return e === "team" || e === "crew" ? e : "crew";
  }
  if (unit.echelon) return String(unit.echelon).toLowerCase();
  const text = ((unit.id || "") + " " + (unit.shortName || "") + " " + (unit.name || "")).toLowerCase();
  if (/баталь|bn|battalion/.test(text)) return "battalion";
  if (/рот|company|\bco\b/.test(text)) return "company";
  if (/взвод|взв|platoon|\bplt\b/.test(text)) return "platoon";
  if (/отд|відд|squad|\bsq\d|\bsq\b|груп/.test(text)) return "squad";
  const count = getUnitSoldiers(unit).length;
  if (count > 0 && count <= 14) return "squad";
  if (count > 14 && count <= 45) return "platoon";
  return "squad";
}

function inferUnitClass(unit) {
  if (!unit || typeof unit !== "object") return "infantry";
  if (unit.unitClass) return String(unit.unitClass).toLowerCase();
  if (unit.branch) return String(unit.branch).toLowerCase();
  const text = ((unit.templateId || "") + " " + (unit.name || "") + " " + (unit.shortName || "")).toLowerCase();
  if (/танк|armor|tank/.test(text)) return "armor";
  if (/мех|mech|бмп|бтр/.test(text)) return "mechanized";
  if (/арт|гауб|artillery|howitzer/.test(text)) return "artillery";
  if (/мін|мин|mortar/.test(text)) return "mortar";
  if (/розв|разв|recon/.test(text)) return "reconnaissance";
  if (/птрк|atgm|протитанк/.test(text)) return "atgm";
  if (/ппо|пво|air_defense/.test(text)) return "air_defense";
  if (/логіст|логист|пост|logistics|supply/.test(text)) return "logistics";
  return "infantry";
}

function inferSoldierWound(soldier) {
  if (!soldier || typeof soldier !== "object") return "none";
  if (soldier.alive === false) return "severe";
  const w = (soldier.medical && soldier.medical.worstWound) || soldier.woundLevel || soldier.wound;
  if (!w || w === "none" || w === "healthy") return "none";
  const low = String(w).toLowerCase();
  if (low === "critical" || low === "fatal" || low === "severe" || low === "heavy") return "severe";
  if (low === "moderate" || low === "medium") return "moderate";
  return "light";
}

function isSoldierMedic(soldier) {
  if (!soldier || typeof soldier !== "object") return false;
  if (soldier.isPlatoonMedic === true || soldier.isMedic === true || soldier.medic === true) return true;
  const role = ((soldier.billetId || "") + " " + (soldier.role || "")).toLowerCase();
  return /medic|санінстр|санинстр|медик|cls/.test(role);
}

function soldierWeaponKey(soldier) {
  if (!soldier || typeof soldier !== "object") return "ak74";
  return String(
    soldier.currentWeapon
      || soldier.weaponId
      || (soldier.equipment && soldier.equipment.primaryWeapon)
      || (soldier.mapSymbol && soldier.mapSymbol.weaponId)
      || soldier.weaponClass
      || "ak74"
  );
}

function soldierTacticalRole(soldier) {
  if (isSoldierMedic(soldier)) return "medic";
  const role = ((soldier.billetId || "") + " " + (soldier.role || "")).toLowerCase();
  const weap = soldierWeaponKey(soldier).toLowerCase();
  if (/commander|squad_leader|sergeant|командир|сержант/.test(role)) return "commander";
  if (/machine_gun|gunner_mg|кулемет|пулем|pkm|pkp|rpk|lmg|mmg|hmg|m240|m249|kord/.test(role + " " + weap)) return "mg";
  if (/grenadier|rpg|atgm|at_gunner|гранатомет|птрк|stugna|javelin|nlaw|carl/.test(role + " " + weap)) return "rpg";
  if (/assistant|помічник|помощник/.test(role)) return "rpg_asst";
  if (/sniper|marksman|снайпер|марксм|svd|uar10|dmr/.test(role + " " + weap)) return "sniper";
  if (/manpads|igla|stinger|пзрк/.test(role + " " + weap)) return "manpads";
  if (/mortar|міномет|миномет/.test(role + " " + weap)) return "mortar";
  if (/senior|старш/.test(role)) return "senior_rifleman";
  return "rifleman";
}

function unitBearingDeg(unit) {
  if (!unit || typeof unit !== "object") return 90;
  // Фронт отделения — по общему правилу инженерного обеспечения.
  return finiteNum(resolveSquadFrontDeg(unit), unit.side === "rf" ? 270 : 90);
}

function fallbackActionSvg(actionKey, aff, size, headingDeg) {
  const pal = SIDE_PALETTE[aff] || SIDE_PALETTE.friendly;
  const rot = headingDeg ? (' transform="rotate(' + headingDeg + ' 32 32)"') : "";
  const stroke = pal.ink;
  let body = '<line x1="12" y1="32" x2="52" y2="32" stroke="' + stroke + '" stroke-width="3.2" stroke-linecap="round"/>'
    + '<polyline points="42,23 52,32 42,41" fill="none" stroke="' + stroke + '" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>';
  if (actionKey === "recon") {
    body = '<rect x="26" y="27" width="12" height="10" fill="none" stroke="' + stroke + '" stroke-width="2.8"/>'
      + '<polyline points="26,32 16,24 14,32 6,32" fill="none" stroke="' + stroke + '" stroke-width="2.8"/>'
      + '<polyline points="38,32 48,40 50,32 58,32" fill="none" stroke="' + stroke + '" stroke-width="2.8"/>';
  } else if (actionKey === "ambush") {
    body = '<path d="M18 14 A18 18 0 0 1 18 50" fill="none" stroke="' + stroke + '" stroke-width="3.2"/>'
      + '<line x1="36" y1="32" x2="55" y2="32" stroke="' + stroke + '" stroke-width="3.2"/>'
      + '<polyline points="46,24 55,32 46,40" fill="none" stroke="' + stroke + '" stroke-width="3.2"/>';
  }
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="' + size + '" height="' + size
    + '" data-action="' + actionKey + '" data-affiliation="' + aff + '"><g' + rot + '>' + body + '</g></svg>';
}

export function buildUnitSymbolDescriptor(unit, opts = {}) {
  const aff = affiliationOf(opts.affiliation || unit);
  const side = sideFromAffiliation(aff);
  const pixelSize = Math.max(24, Math.round(finiteNum(opts.pixelSize, 64)));
  const headingDeg = Math.round(finiteNum(opts.headingDeg, 0));
  const tone = natoRenderer.resolveSymbolTone(unit, opts);

  if (isVehicleUnit(unit)) {
    const ref = unit.profileId || unit.vehicleClass || unit.equipmentClass || "bmp_2";
    const key = "vehicle|" + aff + "|" + ref + "|" + headingDeg + "|" + pixelSize + toneKeyPart(tone);
    return {
      kind: "vehicle",
      key,
      aff,
      tone,
      buildSvg: () => {
        try {
          return natoRenderer.renderVehicleSvg(unit, { side, size: pixelSize, headingDeg, halo: true, symbolTone: tone });
        } catch {
          return natoRenderer.renderVehicleSvg(String(ref), { side, size: pixelSize, headingDeg, halo: true, symbolTone: tone });
        }
      },
    };
  }

  const unitClass = inferUnitClass(unit);
  const echelon = inferEchelon(unit);
  const hq = Boolean(unit.hq || unit.isHq);
  const mobility = unit.mobility || unit.mobilityCode || "00";
  const key = "unit|" + aff + "|" + unitClass + "|" + echelon + "|" + (hq ? 1 : 0) + "|" + mobility + "|" + pixelSize + toneKeyPart(tone);
  return {
    kind: "unit",
    key,
    aff,
    tone,
    unitClass,
    echelon,
    hq,
    buildSvg: () => {
      try {
        return natoRenderer.renderUnitSvg(
          { unitClass, echelon, hq, mobility, side },
          { side, size: pixelSize, echelon, hq, halo: true, symbolTone: tone }
        );
      } catch {
        return natoRenderer.renderUnitSvg("infantry", { side, size: pixelSize, echelon: echelon === "team" || echelon === "crew" ? echelon : "squad", halo: true, symbolTone: tone });
      }
    },
  };
}

function buildSoldierDescriptor(soldier, aff, pixelSize, unitTone = null) {
  const side = sideFromAffiliation(aff);
  // Боец получает оттенок своего отделения.
  const tone = unitTone === "dark_blue" ? "dark_blue" : null;
  const weap = soldierWeaponKey(soldier);
  const wound = inferSoldierWound(soldier);
  const medic = isSoldierMedic(soldier);
  const key = "soldier|" + aff + "|" + weap + "|" + wound + "|" + (medic ? 1 : 0) + "|" + pixelSize + toneKeyPart(tone);
  return {
    kind: "soldier",
    key,
    aff,
    tone,
    wound,
    medic,
    buildSvg: () => {
      try {
        return natoRenderer.renderSoldierSvg(soldier, {
          side,
          size: pixelSize,
          woundMarker: wound,
          medic,
          halo: true,
          symbolTone: tone,
        });
      } catch {
        return natoRenderer.renderSoldierSvg("ak74", {
          side,
          size: pixelSize,
          woundMarker: wound,
          medic,
          halo: true,
          symbolTone: tone,
        });
      }
    },
  };
}

function buildActionDescriptor(actionKey, aff, pixelSize, svgRotDeg) {
  const side = sideFromAffiliation(aff);
  const normKey = normalizeActionKey(actionKey) || "attack";
  const rot = Math.round(finiteNum(svgRotDeg, 0));
  const key = "action|" + aff + "|" + normKey + "|" + rot + "|" + pixelSize;
  return {
    kind: "action",
    key,
    aff,
    actionKey: normKey,
    buildSvg: () => {
      if (typeof natoRenderer.renderActionSvg === "function") {
        try {
          return natoRenderer.renderActionSvg(normKey, { side, size: pixelSize, headingDeg: rot, halo: true });
        } catch {
          return fallbackActionSvg(normKey, aff, pixelSize, rot);
        }
      }
      return fallbackActionSvg(normKey, aff, pixelSize, rot);
    },
  };
}

function getOrCreateCachedAsset(descriptor, onAssetReady) {
  let entry = svgCache.get(descriptor.key);
  if (entry) {
    cacheStats.hits += 1;
    return entry;
  }
  cacheStats.misses += 1;
  const svg = descriptor.buildSvg();
  entry = {
    key: descriptor.key,
    svg,
    img: null,
    loaded: false,
    failed: false,
  };
  if (svgCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = svgCache.keys().next().value;
    if (oldest !== undefined) svgCache.delete(oldest);
  }
  svgCache.set(descriptor.key, entry);

  if (typeof Image === "function" && typeof encodeURIComponent === "function") {
    const img = new Image();
    entry.img = img;
    img.onload = () => {
      entry.loaded = true;
      if (typeof onAssetReady === "function") onAssetReady(descriptor.key);
    };
    img.onerror = () => {
      entry.failed = true;
    };
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  }
  return entry;
}

// ---------- Тактическая раскладка отдельных бойцов в составе отделения (ОШС) на крупном зуме (z >= 16) ----------

/**
 * Вычисляет детерминированные неперекрывающиеся экранные позиции отдельных бойцов
 * в составе своего отделения (ОШС) с учётом тактического построения:
 * - defense: эшелонированная нелинейная позиция обороны (дуга переднего края + глубина);
 * - offense: боевая линия (цепь + огневая и маневренная группы);
 * - staging: расположение на месте с круговой охраной периметра;
 * - withdraw: отход перекатами в двух эшелонах.
 */
export function computeSoldierFormationLayout(soldiers, anchorX, anchorY, opts = {}) {
  const list = Array.isArray(soldiers) ? soldiers.filter(Boolean) : [];
  if (list.length === 0) return [];

  const viewport = opts.viewport || null;
  const posture = resolveFormationPosture(opts.actionKey || opts.tacticalAction, opts.posture);
  const bearingDeg = finiteNum(opts.bearingDeg, 90);
  const minSpacing = Math.max(18, finiteNum(opts.minSpacingPx, 22));

  // Вектор "вперёд" (bearingDeg: 0° = север, 90° = восток) и "вправо" (вдоль фронта).
  const fwdRad = ((bearingDeg - 90) * Math.PI) / 180;
  const fx = Math.cos(fwdRad);
  const fy = Math.sin(fwdRad);
  const rx = -fy;
  const ry = fx;

  const hasOwnCoords = viewport && typeof viewport.worldToScreen === "function"
    && list.every((s) => s.position && Number.isFinite(s.position.lat) && Number.isFinite(s.position.lon));

  if (hasOwnCoords) {
    const projected = list.map((s) => {
      const p = viewport.worldToScreen(s.position.lat, s.position.lon);
      return { soldier: s, x: p.x, y: p.y, posture, role: soldierTacticalRole(s) };
    });
    let minPair = Infinity;
    for (let i = 0; i < projected.length; i++) {
      for (let j = i + 1; j < projected.length; j++) {
        const d = Math.hypot(projected[i].x - projected[j].x, projected[i].y - projected[j].y);
        if (d < minPair) minPair = d;
      }
    }
    if (minPair >= minSpacing * 0.85) {
      return projected;
    }
  }

  const slots = [];
  const roleBuckets = {
    commander: [],
    mg: [],
    rpg: [],
    rpg_asst: [],
    sniper: [],
    medic: [],
    line: [],
  };

  for (const s of list) {
    const r = soldierTacticalRole(s);
    if (r === "commander") roleBuckets.commander.push(s);
    else if (r === "mg") roleBuckets.mg.push(s);
    else if (r === "rpg") roleBuckets.rpg.push(s);
    else if (r === "rpg_asst") roleBuckets.rpg_asst.push(s);
    else if (r === "sniper") roleBuckets.sniper.push(s);
    else if (r === "medic") roleBuckets.medic.push(s);
    else roleBuckets.line.push(s);
  }

  const pushSlot = (soldier, lateral, depth, roleTag) => {
    slots.push({
      soldier,
      posture,
      role: roleTag || soldierTacticalRole(soldier),
      x: anchorX + rx * lateral + fx * depth,
      y: anchorY + ry * lateral + fy * depth,
    });
  };

  if (posture === "defense") {
    // Эшелонированная оборонная позиция: командир в центре-глубине, медик в тылу,
    // пулемёт в глубинном фланговом секторе, РПГ+помощник на танкоопасном фланге,
    // снайпер на противоположном фланге, стрелки по нелинейной дуге переднего края.
    roleBuckets.commander.forEach((s, idx) => pushSlot(s, idx * minSpacing, -24, "commander"));
    roleBuckets.medic.forEach((s, idx) => pushSlot(s, -22 - idx * minSpacing, -34, "medic"));
    roleBuckets.mg.forEach((s, idx) => pushSlot(s, 34 + idx * minSpacing, -10, "mg"));
    roleBuckets.rpg.forEach((s, idx) => pushSlot(s, -44 - idx * minSpacing, 6, "rpg"));
    roleBuckets.rpg_asst.forEach((s, idx) => pushSlot(s, -42 - idx * minSpacing, -16, "rpg_asst"));
    roleBuckets.sniper.forEach((s, idx) => pushSlot(s, 48 + idx * minSpacing, 12, "sniper"));

    const nLine = roleBuckets.line.length;
    const step = Math.max(minSpacing + 4, 26);
    for (let i = 0; i < nLine; i++) {
      const lateral = (i - (nLine - 1) / 2) * step;
      const curve = Math.max(0, 12 - Math.abs(lateral) * 0.14);
      const stagger = (i % 2 === 0 ? 4 : -4);
      pushSlot(roleBuckets.line[i], lateral, 24 + curve + stagger, "line");
    }
  } else if (posture === "staging") {
    // Расположение на месте: круговая охрана периметра вокруг центра отделения.
    // Командир и медик во внутреннем ядре; пулемёт, РПГ, снайпер и пары стрелков на внешнем периметре.
    roleBuckets.commander.forEach((s, idx) => pushSlot(s, 14 + idx * minSpacing, -18, "commander"));
    roleBuckets.medic.forEach((s, idx) => pushSlot(s, -16 - idx * minSpacing, -18, "medic"));

    const perimeter = [
      ...roleBuckets.sniper,
      ...roleBuckets.mg,
      ...roleBuckets.rpg,
      ...roleBuckets.line,
      ...roleBuckets.rpg_asst,
    ];
    const pCount = perimeter.length;
    const radiusLat = Math.max(36, (pCount * (minSpacing + 4)) / (2 * Math.PI));
    const radiusDep = Math.max(32, radiusLat * 0.88);
    for (let i = 0; i < pCount; i++) {
      const theta = (Math.PI * 2 * i) / Math.max(1, pCount);
      const lateral = Math.sin(theta) * radiusLat;
      const depth = Math.cos(theta) * radiusDep;
      pushSlot(perimeter[i], lateral, depth, soldierTacticalRole(perimeter[i]));
    }
  } else if (posture === "withdraw") {
    // Отход перекатами: две эшелонированные группы (прикрытие и отходящая группа).
    const all = [
      ...roleBuckets.mg,
      ...roleBuckets.rpg,
      ...roleBuckets.commander,
      ...roleBuckets.line,
      ...roleBuckets.sniper,
      ...roleBuckets.rpg_asst,
      ...roleBuckets.medic,
    ];
    const half = Math.ceil(all.length / 2);
    const step = Math.max(minSpacing + 4, 26);
    all.forEach((s, i) => {
      const echelon = i < half ? 0 : 1;
      const idx = echelon === 0 ? i : i - half;
      const cnt = echelon === 0 ? half : all.length - half;
      const lateral = (idx - (cnt - 1) / 2) * step;
      const depth = echelon === 0 ? 24 : -26;
      pushSlot(s, lateral, depth, soldierTacticalRole(s));
    });
  } else {
    // Наступательная боевая линия (цепь + огневая и маневренная группы).
    roleBuckets.commander.forEach((s, idx) => pushSlot(s, idx * minSpacing, -24, "commander"));
    roleBuckets.medic.forEach((s, idx) => pushSlot(s, -24 - idx * minSpacing, -34, "medic"));

    const fireWing = [...roleBuckets.mg, ...roleBuckets.rpg, ...roleBuckets.rpg_asst];
    const maneuverWing = [...roleBuckets.line, ...roleBuckets.sniper];
    const step = Math.max(minSpacing + 3, 25);

    fireWing.forEach((s, i) => {
      const lateral = -(i + 1) * step - 4;
      const depth = 12 - (i % 2) * 8;
      pushSlot(s, lateral, depth, "fire_wing");
    });
    maneuverWing.forEach((s, i) => {
      const lateral = (i - (maneuverWing.length - 1) / 2) * step + 14;
      const depth = 28 + (i % 2) * 6;
      pushSlot(s, lateral, depth, "maneuver_wing");
    });
  }

  // Детерминированная коррекция перекрытий между парами и с якорем отделения.
  for (let pass = 0; pass < 5; pass++) {
    for (let i = 0; i < slots.length; i++) {
      const adx = slots[i].x - anchorX;
      const ady = slots[i].y - anchorY;
      const ad = Math.hypot(adx, ady);
      const minAnchorDist = minSpacing * 1.05;
      if (ad < minAnchorDist) {
        const ang = ad > 0.001 ? Math.atan2(ady, adx) : (Math.PI * 2 * i) / Math.max(1, slots.length);
        slots[i].x = anchorX + Math.cos(ang) * minAnchorDist;
        slots[i].y = anchorY + Math.sin(ang) * minAnchorDist;
      }
      for (let j = i + 1; j < slots.length; j++) {
        const dx = slots[j].x - slots[i].x;
        const dy = slots[j].y - slots[i].y;
        const d = Math.hypot(dx, dy);
        if (d < minSpacing) {
          const push = (minSpacing - d) / 2 + 0.5;
          const ang = d > 0.001 ? Math.atan2(dy, dx) : (Math.PI * 2 * j) / Math.max(1, slots.length);
          slots[i].x -= Math.cos(ang) * push;
          slots[i].y -= Math.sin(ang) * push;
          slots[j].x += Math.cos(ang) * push;
          slots[j].y += Math.sin(ang) * push;
        }
      }
    }
  }

  return slots;
}

/**
 * Отрисовка визуального контура отделения (ОШС), связывающего раскрытых бойцов с их родительским юнитом:
 * - в обороне: дуга боевой позиции/траншеи + лёгкая подложка опорного пункта;
 * - в наступлении/отходе: пунктирный тактический контур боевой линии и связки с якорем отделения;
 * - при расположении на месте: пунктирный овальный периметр круговой охраны.
 */
function drawSquadFormationEnvelope(ctx, anchorX, anchorY, layout, posture, aff, tone = null) {
  if (!layout || layout.length === 0) return;
  const pal = paletteFor(aff, tone);

  let minX = anchorX;
  let maxX = anchorX;
  let minY = anchorY;
  let maxY = anchorY;
  for (const sl of layout) {
    if (sl.x < minX) minX = sl.x;
    if (sl.x > maxX) maxX = sl.x;
    if (sl.y < minY) minY = sl.y;
    if (sl.y > maxY) maxY = sl.y;
  }

  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const rx = Math.max(30, (maxX - minX) / 2 + 16);
  const ry = Math.max(26, (maxY - minY) / 2 + 16);

  ctx.save();
  // 1. Мягкий общий контур позиции отделения (показывает принадлежность бойцов к одному отделению ОШС)
  ctx.fillStyle = pal.envelopeFill;
  ctx.strokeStyle = pal.envelopeStroke;
  ctx.lineWidth = posture === "defense" ? 1.6 : 1.3;
  if (posture !== "defense" && typeof ctx.setLineDash === "function") {
    ctx.setLineDash(posture === "staging" ? [6, 4] : [4, 4]);
  }
  ctx.beginPath();
  if (typeof ctx.ellipse === "function") {
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
  } else {
    ctx.arc(cx, cy, Math.max(rx, ry), 0, Math.PI * 2);
  }
  ctx.fill();
  ctx.stroke();

  // 2. Внутренние тонкие тактические связки к якорю отделения
  if (typeof ctx.setLineDash === "function") ctx.setLineDash([2, 3]);
  ctx.strokeStyle = pal.envelopeStroke;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (const sl of layout) {
    ctx.moveTo(anchorX, anchorY);
    ctx.lineTo(sl.x, sl.y);
  }
  ctx.stroke();

  // 3. В обороне дополнительно прорисовываем сплошную линию переднего края (траншеи) через передовых бойцов
  if (posture === "defense") {
    const front = layout.filter((sl) => sl.role === "line" || sl.role === "rpg" || sl.role === "sniper");
    if (front.length >= 2) {
      if (typeof ctx.setLineDash === "function") ctx.setLineDash([]);
      ctx.strokeStyle = pal.stroke;
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.moveTo(front[0].x, front[0].y);
      for (let i = 1; i < front.length; i++) {
        ctx.lineTo(front[i].x, front[i].y);
      }
      ctx.stroke();
    }
  }

  ctx.restore();
}

// ---------- Fallback-отрисовка на Canvas (первый кадр до декодирования SVG или headless Node) ----------

function drawFallbackUnitCanvas(ctx, x, y, size, descriptor) {
  const pal = paletteFor(descriptor.aff, descriptor.tone);
  const hostileShape = descriptor.aff === "hostile" && descriptor.tone !== "dark_blue";
  ctx.save();
  if (descriptor.kind === "vehicle" || descriptor.kind === "soldier") {
    const r = size * 0.38;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.9)";
    ctx.lineWidth = 3.4;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = pal.ink;
    ctx.lineWidth = 1.9;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();

    ctx.beginPath();
    if (descriptor.kind === "vehicle") {
      const hw = r * 0.58;
      const hh = r * 0.28;
      ctx.rect(x - hw, y - hh, hw * 2, hh * 2);
    } else {
      ctx.moveTo(x, y - r * 0.55);
      ctx.lineTo(x, y + r * 0.55);
      ctx.moveTo(x - r * 0.28, y - r * 0.22);
      ctx.lineTo(x, y - r * 0.55);
      ctx.lineTo(x + r * 0.28, y - r * 0.22);
    }
    ctx.stroke();
  } else if (hostileShape) {
    const r = size * 0.42;
    ctx.beginPath();
    ctx.moveTo(x, y - r);
    ctx.lineTo(x + r, y);
    ctx.lineTo(x, y + r);
    ctx.lineTo(x - r, y);
    ctx.closePath();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.92)";
    ctx.lineWidth = 4;
    ctx.stroke();
    ctx.fillStyle = pal.fill;
    ctx.fill();
    ctx.strokeStyle = "#111827";
    ctx.lineWidth = 1.8;
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(x - r * 0.5, y - r * 0.5);
    ctx.lineTo(x + r * 0.5, y + r * 0.5);
    ctx.moveTo(x + r * 0.5, y - r * 0.5);
    ctx.lineTo(x - r * 0.5, y + r * 0.5);
    ctx.stroke();
  } else {
    const w = size * 0.78;
    const h = w / 1.5;
    ctx.beginPath();
    ctx.rect(x - w / 2, y - h / 2, w, h);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.92)";
    ctx.lineWidth = 4;
    ctx.stroke();
    ctx.fillStyle = pal.fill;
    ctx.fill();
    ctx.strokeStyle = "#111827";
    ctx.lineWidth = 1.8;
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(x - w / 2, y - h / 2);
    ctx.lineTo(x + w / 2, y + h / 2);
    ctx.moveTo(x + w / 2, y - h / 2);
    ctx.lineTo(x - w / 2, y + h / 2);
    ctx.stroke();
  }
  ctx.restore();
}

function drawFallbackActionCanvas(ctx, x, y, size, descriptor, svgRotDeg) {
  const pal = SIDE_PALETTE[descriptor.aff] || SIDE_PALETTE.friendly;
  const r = size * 0.42;
  ctx.save();
  ctx.translate(x, y);
  if (svgRotDeg) ctx.rotate((svgRotDeg * Math.PI) / 180);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.9)";
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(-r, 0);
  ctx.lineTo(r, 0);
  ctx.moveTo(r * 0.45, -r * 0.45);
  ctx.lineTo(r, 0);
  ctx.lineTo(r * 0.45, r * 0.45);
  ctx.stroke();

  ctx.strokeStyle = pal.ink;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(-r, 0);
  ctx.lineTo(r, 0);
  ctx.moveTo(r * 0.45, -r * 0.45);
  ctx.lineTo(r, 0);
  ctx.lineTo(r * 0.45, r * 0.45);
  ctx.stroke();
  ctx.restore();
}

function drawSvgOrFallback(ctx, x, y, logicalSize, descriptor, onAssetReady, fallbackRotDeg = 0) {
  const asset = getOrCreateCachedAsset(descriptor, onAssetReady);
  if (asset.loaded && !asset.failed && asset.img && typeof ctx.drawImage === "function") {
    ctx.drawImage(asset.img, x - logicalSize / 2, y - logicalSize / 2, logicalSize, logicalSize);
    return;
  }
  if (descriptor.kind === "action") {
    drawFallbackActionCanvas(ctx, x, y, logicalSize, descriptor, fallbackRotDeg);
  } else {
    drawFallbackUnitCanvas(ctx, x, y, logicalSize, descriptor);
  }
}

// ---------- Индикаторы выбора, подавления, ранения и тактические сектора ----------

function drawSelectionHighlight(ctx, x, y, radius) {
  ctx.save();
  ctx.strokeStyle = "rgba(245, 185, 66, 0.85)";
  ctx.lineWidth = 1.8;
  if (typeof ctx.setLineDash === "function") ctx.setLineDash([5, 3]);
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.stroke();
  if (typeof ctx.setLineDash === "function") ctx.setLineDash([]);

  const b = radius + 3;
  const k = 6;
  ctx.strokeStyle = "#F5B942";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(x - b, y - b + k); ctx.lineTo(x - b, y - b); ctx.lineTo(x - b + k, y - b);
  ctx.moveTo(x + b - k, y - b); ctx.lineTo(x + b, y - b); ctx.lineTo(x + b, y - b + k);
  ctx.moveTo(x - b, y + b - k); ctx.lineTo(x - b, y + b); ctx.lineTo(x - b + k, y + b);
  ctx.moveTo(x + b - k, y + b); ctx.lineTo(x + b, y + b); ctx.lineTo(x + b, y + b - k);
  ctx.stroke();
  ctx.restore();
}

function drawSuppressionIndicator(ctx, x, y, width, suppressionRaw) {
  const raw = finiteNum(suppressionRaw, 0);
  if (raw <= 0) return;
  const ratio = raw > 1 ? clamp(raw / 100, 0, 1) : clamp(raw, 0, 1);
  if (ratio <= 0.01) return;

  const h = 4;
  const bx = x - width / 2;
  const by = y;
  ctx.save();
  ctx.fillStyle = "rgba(11, 17, 26, 0.85)";
  ctx.fillRect(bx - 1, by - 1, width + 2, h + 2);
  ctx.fillStyle = ratio >= SUPPRESSION_MARK_RATIO ? "#EF4444" : "#F59E0B";
  ctx.fillRect(bx, by, Math.max(2, width * ratio), h);
  // Отметка порога подавления (70 %): тонкая светлая риска поперёк полоски.
  const markX = bx + width * SUPPRESSION_MARK_RATIO;
  ctx.fillStyle = "rgba(241, 245, 249, 0.9)";
  ctx.fillRect(markX - 0.5, by - 2, 1, h + 4);
  ctx.restore();
}

/** Порог подавления для отметки на полоске и красного цвета (доля 0..1). */
export const SUPPRESSION_MARK_RATIO = 0.7;

const COMBAT_ICON_STATUS_RU = Object.freeze({
  no_comms: "НЕТ СВЯЗИ",
  no_ammo: "НЕТ БК",
  halted: "СТОП",
  no_fire: "НЕ ВЕДЁТ ОГОНЬ",
});
// Подписи на значке — полные и читаемые, в компактном размере шрифта.
const COMBAT_ICON_STATUS_SHORT = Object.freeze({
  no_comms: "НЕТ СВЯЗИ",
  no_ammo: "НЕТ БК",
  halted: "СТОП",
  no_fire: "НЕ СТРЕЛЯЕТ",
});
const drawnCombatStatuses = new Map();
const drawnCombatStatusRects = [];

function linkBadgeShowsNocomm(unit, options) {
  try {
    return describeUnitStatusBadges(unit, options?.linkBadgeState ?? null).some((b) => b && b.kind === "nocomm");
  } catch {
    return false;
  }
}

function isFriendlyForStatus(unit, options) {
  const playerSide = options && typeof options.playerSide === "string" ? options.playerSide : "zsu";
  const side = unit?.side;
  if (typeof side === "string" && side) {
    const a = side.trim().toLowerCase();
    const p = playerSide.trim().toLowerCase();
    if (a === p) return true;
    if ((p === "zsu" && ["friendly", "ua", "blue"].includes(a)) || (p === "rf" && ["hostile", "red"].includes(a))) return true;
    return false;
  }
  return affiliationOf(unit) === "friendly" && playerSide === "zsu";
}

function combatStatusOf(unit, options) {
  const src = options ? options.combatStatusByUnitId : null;
  if (!src || unit?.id == null) return null;
  if (typeof src.get === "function") return src.get(unit.id) || null;
  if (typeof src === "object") return src[unit.id] || null;
  return null;
}

/**
 * Данные статуса для значка своего подразделения (или null).
 * status берётся из getUnitCombatStatus движка: поле status задаёт, какой один значок рисовать.
 */
export function buildUnitCombatIconStatus(unit, status, options = {}) {
  if (!unit || !status || typeof status !== "object") return null;
  if (!isFriendlyForStatus(unit, options)) return null;
  const key = typeof status.status === "string" ? status.status : null;
  if (!key || !COMBAT_ICON_STATUS_RU[key]) return null;
  return {
    unitId: unit.id ?? null,
    status: key,
    labelRu: COMBAT_ICON_STATUS_RU[key],
    shortRu: COMBAT_ICON_STATUS_SHORT[key],
    statusRu: typeof status.statusRu === "string" ? status.statusRu : COMBAT_ICON_STATUS_RU[key],
    haltReasonRu: typeof status.haltReasonRu === "string" ? status.haltReasonRu : null,
    fireReasonRu: typeof status.fire?.reasonRu === "string" ? status.fire.reasonRu : null,
    fireReason: typeof status.fire?.reason === "string" ? status.fire.reason : null,
    marchContactReaction: status.marchContactReaction === "breakthrough" || status.marchContactReaction === "engage" ? status.marchContactReaction : null,
  };
}

function drawCombatIconStatus(ctx, x, y, size, info, opts = {}) {
  if (!info || typeof ctx.fillText !== "function") return null;
  const text = info.shortRu;
  ctx.save();
  ctx.font = "700 8px system-ui, sans-serif";
  const w = Math.max(16, (typeof ctx.measureText === "function" ? ctx.measureText(text).width : text.length * 6) + 8);
  const h = 13;
  const bx = x - size * 0.5 - w + 4;
  const by = y + size * 0.18;
  ctx.fillStyle = "rgba(11, 17, 26, 0.9)";
  ctx.fillRect(bx, by, w, h);
  ctx.strokeStyle = info.status === "no_comms" || info.status === "no_ammo" ? "#F0524F" : "#F5B942";
  ctx.lineWidth = 1;
  if (typeof ctx.strokeRect === "function") ctx.strokeRect(bx, by, w, h);
  ctx.fillStyle = "#F1F5F9";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, bx + w / 2, by + h / 2 + 0.5);
  // У выбранного подразделения рядом со значком — причина остановки или отказа от огня.
  const reason = opts.showReason ? (info.haltReasonRu || info.fireReasonRu) : null;
  if (reason) {
    ctx.font = "600 9px system-ui, sans-serif";
    const rw = (typeof ctx.measureText === "function" ? ctx.measureText(reason).width : reason.length * 5.5) + 8;
    const rx = bx - rw - 3;
    ctx.fillStyle = "rgba(11, 17, 26, 0.9)";
    ctx.fillRect(rx, by, rw, h);
    ctx.fillStyle = "#E2E8F0";
    ctx.fillText(reason, rx + rw / 2, by + h / 2 + 0.5);
  }
  ctx.restore();
  return { x: bx, y: by, w, h };
}

/** Статус, нарисованный у значка подразделения при последней отрисовке (для подсказки), либо null. */
export function getDrawnUnitCombatStatus(unitId) {
  return drawnCombatStatuses.get(unitId) || null;
}

/**
 * Хит-тест значков статуса по экранным координатам последней отрисовки.
 * Возвращает { unitId, status, labelRu, statusRu, haltReasonRu, fireReasonRu, fireReason, rect } или null.
 */
export function hitTestCombatStatus(x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  for (let i = drawnCombatStatusRects.length - 1; i >= 0; i -= 1) {
    const r = drawnCombatStatusRects[i];
    if (x >= r.x - 4 && x <= r.x + r.w + 4 && y >= r.y - 4 && y <= r.y + r.h + 4) {
      const info = drawnCombatStatuses.get(r.unitId) || {};
      return { ...info, unitId: r.unitId, rect: { x: r.x, y: r.y, w: r.w, h: r.h } };
    }
  }
  return null;
}


function drawUnitWoundSummaryBadge(ctx, x, y, woundedCount, hasMedic) {
  if (woundedCount > 0) {
    ctx.save();
    ctx.fillStyle = "#F59E0B";
    ctx.strokeStyle = "#FFFFFF";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(x, y, 5.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#111827";
    ctx.font = "700 8px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(Math.min(woundedCount, 9)), x, y + 0.5);
    ctx.restore();
  }
  if (hasMedic) {
    const mx = x;
    const my = y + (woundedCount > 0 ? 12 : 0);
    ctx.save();
    ctx.fillStyle = "#FFFFFF";
    ctx.strokeStyle = "#DC2626";
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(mx, my, 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.strokeStyle = "#DC2626";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(mx - 2.3, my); ctx.lineTo(mx + 2.3, my);
    ctx.moveTo(mx, my - 2.3); ctx.lineTo(mx, my + 2.3);
    ctx.stroke();
    ctx.restore();
  }
}

function drawSectorRayArrow(ctx, x1, y1, x2, y2, strokeColor, dashed) {
  ctx.save();
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = 1.6;
  if (dashed && typeof ctx.setLineDash === "function") ctx.setLineDash([5, 4]);
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  if (typeof ctx.setLineDash === "function") ctx.setLineDash([]);

  const ang = Math.atan2(y2 - y1, x2 - x1);
  const head = 7;
  ctx.beginPath();
  ctx.moveTo(x2 - head * Math.cos(ang - 0.45), y2 - head * Math.sin(ang - 0.45));
  ctx.lineTo(x2, y2);
  ctx.lineTo(x2 - head * Math.cos(ang + 0.45), y2 - head * Math.sin(ang + 0.45));
  ctx.stroke();
  ctx.restore();
}


// ---------- Широкая стрелка приказа отделения и разведвеер-молнии (крупный зум, раскрытое отделение) ----------

const PREV_ACTION_ARROW_WIDTH_PX = 28;
const SQUAD_ARROW_MIN_SCALE = 4;
const FORMATION_ENVELOPE_PAD_PX = 16;

function bearingAxes(bearingDeg) {
  const fwdRad = ((finiteNum(bearingDeg, 90) - 90) * Math.PI) / 180;
  const fx = Math.cos(fwdRad);
  const fy = Math.sin(fwdRad);
  return { fx, fy, rx: -fy, ry: fx };
}

/**
 * Поперечный габарит раскрытого отделения вдоль фронта (перпендикулярно bearingDeg),
 * включая размер значков бойцов и отступ контура позиции отделения.
 */
export function computeSquadFormationSpan(layout, anchorX, anchorY, bearingDeg, soldierSizePx = 22) {
  const axes = bearingAxes(bearingDeg);
  let minLat = 0;
  let maxLat = 0;
  let maxFwd = 0;
  let any = false;
  for (const sl of layout || []) {
    if (!sl || !Number.isFinite(sl.x) || !Number.isFinite(sl.y)) continue;
    const dx = sl.x - anchorX;
    const dy = sl.y - anchorY;
    const lat = dx * axes.rx + dy * axes.ry;
    const fwd = dx * axes.fx + dy * axes.fy;
    if (!any) {
      minLat = lat;
      maxLat = lat;
      maxFwd = fwd;
      any = true;
    } else {
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      if (fwd > maxFwd) maxFwd = fwd;
    }
  }
  const glyph = Math.max(12, finiteNum(soldierSizePx, 22));
  const formationWidthPx = any
    ? (maxLat - minLat) + glyph + FORMATION_ENVELOPE_PAD_PX * 2
    : glyph + FORMATION_ENVELOPE_PAD_PX * 2;
  return {
    formationWidthPx,
    lateralCenterPx: any ? (minLat + maxLat) / 2 : 0,
    frontExtentPx: any ? maxFwd + glyph / 2 : 0,
    minLat,
    maxLat,
    soldierCount: any ? (layout || []).filter((sl) => sl && Number.isFinite(sl.x) && Number.isFinite(sl.y)).length : 0,
  };
}

/**
 * Геометрия широкой стрелки тактического действия/приказа раскрытого отделения.
 * Ширина стрелки = max(ширина построения отделения, прежняя ширина значка * 4),
 * основание — во всю ширину фронта отделения, наконечник — по bearingDeg.
 */
export function computeSquadActionArrowGeometry(opts = {}) {
  const anchorX = finiteNum(opts.anchorX ?? opts.cx, 0);
  const anchorY = finiteNum(opts.anchorY ?? opts.cy, 0);
  const bearingDeg = finiteNum(opts.bearingDeg, 90);
  const layout = Array.isArray(opts.layout) ? opts.layout : [];
  const soldierSizePx = finiteNum(opts.soldierSizePx, 22);
  const prevArrowWidthPx = finiteNum(opts.prevArrowWidthPx, PREV_ACTION_ARROW_WIDTH_PX);
  const span = computeSquadFormationSpan(layout, anchorX, anchorY, bearingDeg, soldierSizePx);
  const formationWidthPx = span.formationWidthPx;
  const arrowSpanWidthPx = Math.max(formationWidthPx, prevArrowWidthPx * SQUAD_ARROW_MIN_SCALE);
  const axes = bearingAxes(bearingDeg);
  const lengthPx = clamp(arrowSpanWidthPx * 0.78, 84, 210);
  const headStart = lengthPx * 0.56;
  const baseDist = Math.max(span.frontExtentPx + 10, 30);
  const latC = span.lateralCenterPx;

  const toWorld = (fwd, lat) => ({
    x: anchorX + axes.fx * (baseDist + fwd) + axes.rx * (latC + lat),
    y: anchorY + axes.fy * (baseDist + fwd) + axes.ry * (latC + lat),
  });

  const half = arrowSpanWidthPx / 2;
  const baseLeft = toWorld(0, -half);
  const baseRight = toWorld(0, half);
  const headLeft = toWorld(headStart, -half);
  const headRight = toWorld(headStart, half);
  const tip = toWorld(lengthPx, 0);

  return {
    origin: { x: anchorX, y: anchorY },
    baseCenter: toWorld(0, 0),
    tip,
    bearingDeg,
    formationWidthPx,
    prevArrowWidthPx,
    arrowSpanWidthPx,
    widthRatio: arrowSpanWidthPx / prevArrowWidthPx,
    lengthPx,
    baseLeft,
    baseRight,
    headLeft,
    headRight,
    polygon: [baseLeft, headLeft, tip, headRight, baseRight],
  };
}

function buildLightningRay(cx, cy, sideDeg, centerDeg, rangePx) {
  const rad = ((sideDeg - 90) * Math.PI) / 180;
  const ux = Math.cos(rad);
  const uy = Math.sin(rad);
  const cRad = ((centerDeg - 90) * Math.PI) / 180;
  const cxu = Math.cos(cRad);
  const cyu = Math.sin(cRad);
  // Нормаль, направленная наружу от оси сектора (зеркально для левого и правого луча).
  let nx = -uy;
  let ny = ux;
  if (nx * cxu + ny * cyu > 0) {
    nx = -nx;
    ny = -ny;
  }
  const jog = clamp(rangePx * 0.12, 7, 15);
  const at = (t, off) => ({
    x: cx + ux * rangePx * t + nx * off,
    y: cy + uy * rangePx * t + ny * off,
  });
  const points = [
    { x: cx, y: cy },
    at(0.30, 0),
    at(0.42, jog),
    at(0.56, -jog * 0.55),
    at(0.68, 0),
  ];
  const tip = at(1, 0);
  points.push(tip);
  const prev = points[points.length - 2];
  const ang = Math.atan2(tip.y - prev.y, tip.x - prev.x);
  const head = clamp(rangePx * 0.13, 8, 14);
  const arrowHead = [
    { x: tip.x - head * Math.cos(ang - 0.46), y: tip.y - head * Math.sin(ang - 0.46) },
    { x: tip.x, y: tip.y },
    { x: tip.x - head * Math.cos(ang + 0.46), y: tip.y - head * Math.sin(ang + 0.46) },
  ];
  return { sideDeg, points, tip, arrowHead, jogPx: jog };
}

/**
 * Геометрия разведвеера: две стрелки-молнии, выходящие из центра отделения (cx, cy)
 * вдоль левой (bearingDeg - widthDeg/2) и правой (bearingDeg + widthDeg/2) границ сектора.
 */
export function computeReconLightningRaysGeometry(opts = {}) {
  const cx = finiteNum(opts.cx ?? opts.anchorX ?? (opts.origin && opts.origin.x), 0);
  const cy = finiteNum(opts.cy ?? opts.anchorY ?? (opts.origin && opts.origin.y), 0);
  const bearingDeg = finiteNum(opts.bearingDeg, 90);
  const widthDeg = clamp(finiteNum(opts.widthDeg ?? opts.spanDeg, 60), 15, 160);
  const rangePx = clamp(finiteNum(opts.rangePx, 78), 44, 150);
  const half = widthDeg / 2;
  return {
    origin: { x: cx, y: cy },
    bearingDeg,
    widthDeg,
    rangePx,
    leftRay: buildLightningRay(cx, cy, bearingDeg - half, bearingDeg, rangePx),
    rightRay: buildLightningRay(cx, cy, bearingDeg + half, bearingDeg, rangePx),
  };
}

function squadArrowStroke(aff, tone = null) {
  if (tone === "dark_blue") return SIDE_PALETTE.dark_blue.fill;
  return aff === "hostile" ? "#CC1111" : "#80E0FF";
}

function drawSquadActionArrow(ctx, geom, aff, tone = null) {
  const pal = paletteFor(aff, tone);
  const pts = geom.polygon;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
  ctx.closePath();
  ctx.fillStyle = pal.fillAlpha;
  ctx.fill();
  ctx.strokeStyle = squadArrowStroke(aff, tone);
  ctx.lineWidth = 2.6;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.stroke();
  ctx.restore();
}

function drawLightningRay(ctx, ray, strokeColor) {
  ctx.beginPath();
  ctx.moveTo(ray.points[0].x, ray.points[0].y);
  for (let i = 1; i < ray.points.length; i++) ctx.lineTo(ray.points[i].x, ray.points[i].y);
  ctx.stroke();
  const h = ray.arrowHead;
  ctx.beginPath();
  ctx.moveTo(h[0].x, h[0].y);
  ctx.lineTo(h[1].x, h[1].y);
  ctx.lineTo(h[2].x, h[2].y);
  ctx.stroke();
}

function drawReconLightningRays(ctx, geom, aff, tone = null) {
  ctx.save();
  ctx.strokeStyle = squadArrowStroke(aff, tone);
  ctx.lineWidth = 2.4;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  if (typeof ctx.setLineDash === "function") ctx.setLineDash([]);
  drawLightningRay(ctx, geom.leftRay, squadArrowStroke(aff, tone));
  drawLightningRay(ctx, geom.rightRay, squadArrowStroke(aff, tone));
  ctx.restore();
}

function drawObservationSector(ctx, x, y, sector, aff, dpr, onAssetReady, lightningFromCenter = false, tone = null) {
  const pal = paletteFor(aff, tone);
  const bearingDeg = finiteNum(sector.bearingDeg ?? sector.centerBearingDeg, aff === "hostile" ? 270 : 90);
  const widthDeg = clamp(finiteNum(sector.widthDeg ?? sector.spanDeg, 60), 15, 160);
  const rangePx = clamp(finiteNum(sector.rangePx, 78), 44, 150);

  const halfRad = ((widthDeg / 2) * Math.PI) / 180;
  const centerRad = ((bearingDeg - 90) * Math.PI) / 180;
  const leftRad = centerRad - halfRad;
  const rightRad = centerRad + halfRad;

  ctx.save();
  ctx.fillStyle = pal.sectorFill;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.arc(x, y, rangePx, leftRad, rightRad);
  ctx.closePath();
  ctx.fill();

  if (lightningFromCenter) {
    // Раскрытое отделение: границы сектора — две чёткие стрелки-молнии из центра отделения,
    // без мелких оторванных значков разведки по краям.
    ctx.restore();
    drawReconLightningRays(ctx, computeReconLightningRaysGeometry({
      cx: x,
      cy: y,
      bearingDeg,
      widthDeg,
      rangePx,
    }), aff, tone);
    return;
  }

  ctx.strokeStyle = pal.sectorStroke;
  ctx.lineWidth = 1.4;
  if (typeof ctx.setLineDash === "function") ctx.setLineDash([4, 4]);
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + Math.cos(leftRad) * rangePx, y + Math.sin(leftRad) * rangePx);
  ctx.moveTo(x, y);
  ctx.lineTo(x + Math.cos(rightRad) * rangePx, y + Math.sin(rightRad) * rangePx);
  ctx.stroke();
  ctx.restore();

  // Ограничиваем сектор наблюдения каноническими знаками разведки (recon / Screen) по обеим внешним границам
  const edgeDist = rangePx * 0.72;
  const reconLogical = 22;
  const reconPixel = Math.round(reconLogical * dpr);
  const leftRot = Math.round(bearingDeg - widthDeg / 2 - 90);
  const rightRot = Math.round(bearingDeg + widthDeg / 2 - 90);

  const leftDesc = buildActionDescriptor("recon", aff, reconPixel, leftRot);
  const rightDesc = buildActionDescriptor("recon", aff, reconPixel, rightRot);

  drawSvgOrFallback(
    ctx,
    x + Math.cos(leftRad) * edgeDist,
    y + Math.sin(leftRad) * edgeDist,
    reconLogical,
    leftDesc,
    onAssetReady,
    leftRot
  );
  drawSvgOrFallback(
    ctx,
    x + Math.cos(rightRad) * edgeDist,
    y + Math.sin(rightRad) * edgeDist,
    reconLogical,
    rightDesc,
    onAssetReady,
    rightRot
  );
}

function drawAmbushSectorAndSign(ctx, x, y, unit, aff, dpr, onAssetReady, skipSign = false, tone = null) {
  const pal = paletteFor(aff, tone);
  const bearingDeg = unitBearingDeg(unit);
  const widthDeg = clamp(finiteNum((unit.ambushSector && unit.ambushSector.widthDeg) ?? unit.sectorWidthDeg, 46), 18, 120);
  const rangePx = clamp(finiteNum((unit.ambushSector && unit.ambushSector.rangePx) ?? unit.sectorRangePx, 64), 40, 120);

  const centerRad = ((bearingDeg - 90) * Math.PI) / 180;
  const halfRad = ((widthDeg / 2) * Math.PI) / 180;
  const leftRad = centerRad - halfRad;
  const rightRad = centerRad + halfRad;

  ctx.save();
  ctx.fillStyle = pal.sectorFill;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.arc(x, y, rangePx, leftRad, rightRad);
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  const tipX = x + Math.cos(centerRad) * rangePx;
  const tipY = y + Math.sin(centerRad) * rangePx;
  drawSectorRayArrow(ctx, x + Math.cos(centerRad) * 18, y + Math.sin(centerRad) * 18, tipX, tipY, pal.sectorStroke, true);

  if (skipSign) return;

  const actionLogical = 28;
  const actionPixel = Math.round(actionLogical * dpr);
  const svgRot = Math.round(bearingDeg - 90);
  const desc = buildActionDescriptor("ambush", aff, actionPixel, svgRot);
  drawSvgOrFallback(
    ctx,
    x + Math.cos(centerRad) * 34,
    y + Math.sin(centerRad) * 34,
    actionLogical,
    desc,
    onAssetReady,
    svgRot
  );
}

function drawTacticalActionOverlay(ctx, x, y, unit, aff, dpr, onAssetReady, deployed = null, tone = null) {
  const actionKey = normalizeActionKey(unit.tacticalAction || unit.action || unit.orderAction);
  const obsSector = unit.observationSector || unit.reconSector || null;

  const deployedSquad = Boolean(deployed && Array.isArray(deployed.layout) && deployed.layout.length > 0);

  if (obsSector) {
    drawObservationSector(ctx, x, y, obsSector, aff, dpr, onAssetReady, deployedSquad, tone);
  } else if (actionKey === "recon") {
    drawObservationSector(ctx, x, y, {
      bearingDeg: unitBearingDeg(unit),
      widthDeg: unit.sectorWidthDeg ?? 60,
      rangePx: unit.sectorRangePx ?? 74,
    }, aff, dpr, onAssetReady, deployedSquad, tone);
    return;
  }

  if (!actionKey || STAGING_POSTURES.has(actionKey)) return;
  // Сектор наблюдения уже отрисован; на раскрытом отделении не добавляем мелкий значок recon поверх молний.
  if (deployedSquad && actionKey === "recon") return;

  if (deployedSquad && actionKey !== "recon") {
    // Приказ раскрытого отделения: стрелка во всю ширину построения (не значок одного бойца).
    if (actionKey === "ambush") {
      drawAmbushSectorAndSign(ctx, x, y, unit, aff, dpr, onAssetReady, true, tone);
    }
    const arrowGeom = computeSquadActionArrowGeometry({
      anchorX: x,
      anchorY: y,
      bearingDeg: unitBearingDeg(unit),
      layout: deployed.layout,
      soldierSizePx: deployed.soldierSizePx,
    });
    drawSquadActionArrow(ctx, arrowGeom, aff, tone);
    return;
  }

  if (actionKey === "ambush") {
    drawAmbushSectorAndSign(ctx, x, y, unit, aff, dpr, onAssetReady, false, tone);
    return;
  }

  const bearingDeg = unitBearingDeg(unit);
  const rad = ((bearingDeg - 90) * Math.PI) / 180;
  const svgRot = Math.round(bearingDeg - 90);
  const actionLogical = 28;
  const actionPixel = Math.round(actionLogical * dpr);
  const offsetDist = 34;
  const ax = x + Math.cos(rad) * offsetDist;
  const ay = y + Math.sin(rad) * offsetDist;
  const desc = buildActionDescriptor(actionKey, aff, actionPixel, svgRot);
  drawSvgOrFallback(ctx, ax, ay, actionLogical, desc, onAssetReady, svgRot);
}

function drawUnitLabel(ctx, x, y, unit, aff, selected, tone = null) {
  const pal = paletteFor(aff, tone);
  const soldiers = getUnitSoldiers(unit);
  const alive = soldiers.filter((s) => s && s.alive !== false).length;
  const total = soldiers.length;
  const baseName = unit.shortName || unit.name || unit.id || "";
  if (!baseName) return;
  const detSuffix = /-d(\d+)$/.exec(String(unit.id || ""));
  const suffix = detSuffix && unit.isDetachment !== false ? "-d" + detSuffix[1] : "";
  const named = suffix && !String(baseName).endsWith(suffix) ? String(baseName) + suffix : String(baseName);
  const label = total > 0 ? (named + " (" + alive + "/" + total + ")") : named;

  ctx.save();
  ctx.font = "600 11px system-ui, -apple-system, sans-serif";
  const tw = typeof ctx.measureText === "function" ? ctx.measureText(label).width : label.length * 6.5;
  const bx = x - tw / 2 - 5;
  const by = y;
  ctx.fillStyle = "rgba(11, 17, 26, 0.84)";
  ctx.strokeStyle = selected ? "#F5B942" : (aff === "hostile" && tone !== "dark_blue" ? "rgba(255, 128, 128, 0.45)" : "rgba(128, 224, 255, 0.45)");
  ctx.lineWidth = 1;
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") {
    ctx.roundRect(bx, by, tw + 10, 16, 4);
  } else {
    ctx.rect(bx, by, tw + 10, 16);
  }
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = pal.text;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, x, by + 8.5);
  ctx.restore();
}

// ---------- Публичный API контракта 1.0.0 ----------

/**
 * Отрисовка канонических APP-6D знаков подразделений, техники, тактических действий и
 * (на крупном зуме >= 16) отдельных бойцов в составе их отделения (ОШС) со знаками оружия в руках.
 * @param {CanvasRenderingContext2D} ctx
 * @param {Array<object>} units
 * @param {object} viewport { zoom, dpr?, worldToScreen(lat, lon), width, height }
 * @param {object} [options] { selectedUnitId, showLabels, showIndividualSoldiers, onAssetReady }
 */

// ---------------------------------------------------------------------------
// Агрегация своих рот ниже порога масштаба (data/ui_display_params.json)
// ---------------------------------------------------------------------------

const COMPANY_AGGREGATION_ZOOM_BELOW = finiteNum(UI_DISPLAY_PARAMS.companyAggregationZoomBelow, 14);

const ROLE_TO_UNIT_CLASS = Object.freeze({
  mechanized: "mechanized",
  infantry: "infantry",
  recon: "reconnaissance",
  reconnaissance: "reconnaissance",
  mortar: "mortar",
  antitank: "atgm",
  atgm: "atgm",
  air_defense: "air_defense",
  logistics: "logistics",
  maintenance: "logistics",
  artillery: "artillery",
  armor: "armor",
  fire_support: "infantry",
  engineer: "infantry",
});

let orbatIndexCache = null;

function indexStructureRoot(root, parentId, byId) {
  if (!root || typeof root !== "object" || !root.id) return;
  byId.set(root.id, {
    id: root.id,
    echelon: root.echelon || null,
    role: root.role || null,
    shortName: root.shortName || root.name || root.id,
    parentId: parentId || null,
  });
  for (const child of root.children || []) indexStructureRoot(child, root.id, byId);
}

function orbatIndex(extraStructures) {
  if (!orbatIndexCache) {
    const byId = new Map();
    for (const s of STRUCTURES_DATA.structures || []) indexStructureRoot(s.root, null, byId);
    orbatIndexCache = byId;
  }
  if (!extraStructures) return orbatIndexCache;
  const byId = new Map(orbatIndexCache);
  const list = Array.isArray(extraStructures) ? extraStructures : Object.values(extraStructures);
  for (const s of list) if (s && s.root) indexStructureRoot(s.root, null, byId);
  return byId;
}

function companyOfUnit(unit, index) {
  if (!unit || !unit.structureNodeId) return null;
  let id = unit.structureNodeId;
  const seen = new Set();
  while (id && !seen.has(id)) {
    seen.add(id);
    const node = index.get(id);
    if (!node) return null;
    if (node.echelon === "company") return node;
    id = node.parentId;
  }
  return null;
}

function unitIsLiving(unit) {
  if (!unit || unit.alive === false || unit.destroyed === true) return false;
  const soldiers = getUnitSoldiers(unit);
  if (soldiers.length > 0 && soldiers.every((s) => !s || s.alive === false)) return false;
  return true;
}

function dominantUnitClass(units, companyRole) {
  const counts = new Map();
  for (const u of units) {
    const role = u.structureRole || u.role;
    if (role === "hq" || role === "staff") continue;
    const cls = ROLE_TO_UNIT_CLASS[role] || null;
    if (!cls) continue;
    counts.set(cls, (counts.get(cls) || 0) + 1);
  }
  let best = null;
  let bestN = 0;
  for (const [cls, n] of counts) {
    if (n > bestN || (n === bestN && best && cls < best)) {
      best = cls;
      bestN = n;
    }
  }
  if (best) return best;
  return ROLE_TO_UNIT_CLASS[companyRole] || "infantry";
}

export function companyAggregationZoomBelow() {
  return COMPANY_AGGREGATION_ZOOM_BELOW;
}

/**
 * Группы своих рот для масштаба ниже порога.
 * Противник не группируется: известные контакты не несут принадлежности к роте.
 * units — уже отфильтрованный список видимых знаков.
 */
export function buildCompanyAggregation(units, zoom, options = {}) {
  const threshold = finiteNum(options.companyAggregationZoomBelow, COMPANY_AGGREGATION_ZOOM_BELOW);
  const playerSide = options.playerSide || "zsu";
  const list = Array.isArray(units) ? units : [];
  if (!(finiteNum(zoom, 14) < threshold)) {
    return { active: false, threshold, units: list, aggregates: [], hiddenIds: new Set() };
  }
  const index = orbatIndex(options.customStructures);
  const groups = new Map();
  for (const unit of list) {
    if (!unit || unit.side !== playerSide) continue;
    const company = companyOfUnit(unit, index);
    if (!company) continue;
    const key = company.id;
    if (!groups.has(key)) groups.set(key, { company, members: [] });
    groups.get(key).members.push(unit);
  }
  const hiddenIds = new Set();
  const aggregates = [];
  for (const { company, members } of groups.values()) {
    for (const m of members) if (m.id != null) hiddenIds.add(m.id);
    const living = members.filter(unitIsLiving);
    if (!living.length) continue;
    let lat = 0;
    let lon = 0;
    for (const m of living) {
      lat += m.position.lat;
      lon += m.position.lon;
    }
    lat /= living.length;
    lon /= living.length;
    const sample = living[0];
    aggregates.push({
      id: "company-agg:" + playerSide + ":" + company.id,
      isCompanyAggregate: true,
      companyId: company.id,
      side: playerSide,
      faction: sample.faction,
      symbolTone: sample.symbolTone,
      echelon: "company",
      unitClass: dominantUnitClass(living, company.role),
      structureRole: company.role,
      shortName: company.shortName,
      name: company.shortName,
      position: { lat, lon },
      subunitIds: living.map((m) => m.id),
      subunitPositions: living.map((m) => ({ lat: m.position.lat, lon: m.position.lon })),
    });
  }
  const kept = list.filter((u) => !u || u.id == null || !hiddenIds.has(u.id));
  return { active: true, threshold, units: kept.concat(aggregates), aggregates, hiddenIds };
}

function displayUnitsForSymbols(units, viewport, options = {}) {
  const zoom = finiteNum(viewport && viewport.zoom, 14);
  return buildCompanyAggregation(units, zoom, {
    playerSide: options.playerSide || "zsu",
    customStructures: options.customStructures,
    companyAggregationZoomBelow: options.companyAggregationZoomBelow,
  }).units;
}

export function renderSymbols(ctx, units, viewport, options = {}) {
  if (!ctx || !viewport || typeof viewport.worldToScreen !== "function") return;
  const selectedId = options.selectedUnitId || null;
  const showLabels = options.showLabels !== false;
  const zoom = finiteNum(viewport.zoom, 14);
  const dpr = clamp(finiteNum(viewport.dpr ?? options.devicePixelRatio, 1), 1, 3);
  const showSoldiers = options.showIndividualSoldiers !== false && zoom >= SOLDIER_EXPAND_MIN_ZOOM;
  const onAssetReady = typeof options.onAssetReady === "function" ? options.onAssetReady : null;

  const vpW = finiteNum(viewport.width, 1024);
  const vpH = finiteNum(viewport.height, 768);
  const logicalUnitSize = clamp(Math.round(36 + (zoom - 13) * 2), 34, 46);
  const pixelUnitSize = Math.round(logicalUnitSize * dpr);
  const logicalSoldierSize = 22;
  const pixelSoldierSize = Math.round(logicalSoldierSize * dpr);

  drawnCombatStatuses.clear();
  drawnCombatStatusRects.length = 0;
  const displayUnits = displayUnitsForSymbols(units, viewport, options);
  for (const unit of displayUnits) {
    if (!unit || !unit.position) continue;
    const pt = viewport.worldToScreen(unit.position.lat, unit.position.lon);
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
    if (pt.x < -140 || pt.y < -140 || pt.x > vpW + 140 || pt.y > vpH + 140) continue;

    const aff = affiliationOf(unit);
    const tone = natoRenderer.resolveSymbolTone(unit, options.symbolToneOptions || {});
    const selected = (selectedId !== null && unit.id === selectedId) || unit.selected === true;
    const soldiers = getUnitSoldiers(unit);
    const posture = resolveFormationPosture(unit);
    const layout = (showSoldiers && soldiers.length > 0)
      ? computeSoldierFormationLayout(soldiers, pt.x, pt.y, {
          viewport,
          posture,
          actionKey: unit.tacticalAction || unit.action || unit.orderAction,
          bearingDeg: unitBearingDeg(unit),
          minSpacingPx: logicalSoldierSize + 2,
        })
      : [];

    // 1. Контур позиции отделения (ОШС) — визуально объединяет бойцов с их отделением
    if (layout.length > 0) {
      drawSquadFormationEnvelope(ctx, pt.x, pt.y, layout, posture, aff, tone);
    }

    // 2. Тактические сектора и знаки действий
    drawTacticalActionOverlay(ctx, pt.x, pt.y, unit, aff, dpr, onAssetReady, {
      layout,
      soldierSizePx: logicalSoldierSize,
    }, tone);

    // 3. Подсветка выбранного подразделения
    if (selected) {
      drawSelectionHighlight(ctx, pt.x, pt.y, logicalUnitSize * 0.62);
    }

    // 4. Основной знак подразделения/эшелона или техники (APP-6D / Наказ №140)
    const unitDesc = buildUnitSymbolDescriptor(unit, {
      affiliation: aff,
      pixelSize: pixelUnitSize,
      headingDeg: isVehicleUnit(unit) ? finiteNum(unit.headingDeg, 0) : 0,
      symbolTone: tone,
    });
    drawSvgOrFallback(ctx, pt.x, pt.y, logicalUnitSize, unitDesc, onAssetReady);

    // 5. Индикатор подавления и сводка ранений/медика
    if (finiteNum(unit.suppression, 0) > 0) {
      drawSuppressionIndicator(ctx, pt.x, pt.y - logicalUnitSize * 0.56, logicalUnitSize * 0.78, unit.suppression);
    }
    // 5a. Один статус своего подразделения (остановлен / не ведёт огонь / нет БК / нет связи)
    {
      const info = buildUnitCombatIconStatus(unit, combatStatusOf(unit, options), options);
      if (unit.id != null) {
        if (info) drawnCombatStatuses.set(unit.id, info);
        else drawnCombatStatuses.delete(unit.id);
      }
      // Бейдж NOCOMM связи уже рисуется справа от знака — второй раз «нет связи» не показываем.
      const duplicateNocomm = info && info.status === "no_comms" && linkBadgeShowsNocomm(unit, options);
      if (info && !duplicateNocomm) {
        const rect = drawCombatIconStatus(ctx, pt.x, pt.y, logicalUnitSize, info, { showReason: selected });
        if (rect && unit.id != null) drawnCombatStatusRects.push({ unitId: unit.id, ...rect });
      }
    }
    const woundedCount = Number.isFinite(unit.woundedCount)
      ? unit.woundedCount
      : soldiers.filter((s) => s && s.alive !== false && inferSoldierWound(s) !== "none").length;
    const hasMedic = soldiers.some((s) => s && s.alive !== false && isSoldierMedic(s));
    if (!showSoldiers && (woundedCount > 0 || hasMedic)) {
      drawUnitWoundSummaryBadge(ctx, pt.x + logicalUnitSize * 0.44, pt.y - logicalUnitSize * 0.36, woundedCount, hasMedic);
    }

    // 6. На крупном зуме (z >= 16) рисуем отдельных бойцов в составе отделения (строго без имён и портретов!)
    if (layout.length > 0) {
      for (const slot of layout) {
        const sDesc = buildSoldierDescriptor(slot.soldier, aff, pixelSoldierSize, tone);
        if (slot.soldier.alive === false) {
          ctx.save();
          ctx.globalAlpha = 0.45;
          drawSvgOrFallback(ctx, slot.x, slot.y, logicalSoldierSize, sDesc, onAssetReady);
          ctx.restore();
        } else {
          drawSvgOrFallback(ctx, slot.x, slot.y, logicalSoldierSize, sDesc, onAssetReady);
        }
      }
    }

    // 7. Компактная подпись подразделения (никогда не рисуем имена отдельных бойцов)
    if (showLabels) {
      const labelOffsetY = layout.length > 0 ? logicalUnitSize * 0.56 : logicalUnitSize * 0.46;
      drawUnitLabel(ctx, pt.x, pt.y + labelOffsetY, unit, aff, selected, tone);
    }
  }
}

/**
 * Экранный хит-тест знаков подразделений, техники и (на крупном зуме >= 16) раскрытых бойцов.
 * Попадание в отдельного бойца всегда возвращает его родительское отделение (unit) с опциональными
 * полями soldier / soldierId — бойцы остаются частью ОШС отделения.
 * Минимальный радиус принудительно >= 24 px для комфортных мобильных тапов.
 */
export function hitTestSymbols(screenX, screenY, units, viewport, radiusPx = DEFAULT_HIT_RADIUS_PX, options = {}) {
  if (!viewport || typeof viewport.worldToScreen !== "function") return [];
  const rawRadius = (radiusPx && typeof radiusPx === "object") ? radiusPx.radiusPx : radiusPx;
  const effectiveRadius = Math.max(MIN_HIT_RADIUS_PX, finiteNum(rawRadius, DEFAULT_HIT_RADIUS_PX));
  const r2 = effectiveRadius * effectiveRadius;
  const zoom = finiteNum(viewport.zoom, 14);
  const checkSoldiers = zoom >= SOLDIER_EXPAND_MIN_ZOOM;
  const hits = [];
  const displayUnits = displayUnitsForSymbols(units, viewport, options || {});

  for (const unit of displayUnits) {
    if (!unit || !unit.position) continue;
    const pt = viewport.worldToScreen(unit.position.lat, unit.position.lon);
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;

    let bestDist2 = Infinity;
    let bestHit = null;

    const dx = pt.x - screenX;
    const dy = pt.y - screenY;
    const d2 = dx * dx + dy * dy;
    if (d2 <= r2) {
      bestDist2 = d2;
      bestHit = { unit, distPx: Math.sqrt(d2), screenX: pt.x, screenY: pt.y };
    }

    if (checkSoldiers) {
      const soldiers = getUnitSoldiers(unit);
      if (soldiers.length > 0) {
        const layout = computeSoldierFormationLayout(soldiers, pt.x, pt.y, {
          viewport,
          posture: resolveFormationPosture(unit),
          actionKey: unit.tacticalAction || unit.action || unit.orderAction,
          bearingDeg: unitBearingDeg(unit),
          minSpacingPx: 24,
        });
        for (const slot of layout) {
          const sdx = slot.x - screenX;
          const sdy = slot.y - screenY;
          const sd2 = sdx * sdx + sdy * sdy;
          if (sd2 <= r2 && sd2 < bestDist2) {
            bestDist2 = sd2;
            bestHit = {
              unit,
              distPx: Math.sqrt(sd2),
              screenX: pt.x,
              screenY: pt.y,
              soldier: slot.soldier,
              soldierId: slot.soldier.id || null,
            };
          }
        }
      }
    }

    if (bestHit) hits.push(bestHit);
  }

  hits.sort((a, b) => {
    if (Math.abs(a.distPx - b.distPx) < 4 && a.unit.side !== b.unit.side) {
      return a.unit.side === "zsu" ? -1 : 1;
    }
    if (a.distPx !== b.distPx) return a.distPx - b.distPx;
    return String(a.unit.id || "").localeCompare(String(b.unit.id || ""));
  });
  return hits;
}
