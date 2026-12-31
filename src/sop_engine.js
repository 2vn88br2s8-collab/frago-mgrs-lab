// SOP Engine (паритет 1): конструктор из 3 приоритетных правил «условие → действие» (P1 → P2 → P3),
// первое сработавшее правило побеждает, остальные сработавшие попадают в overriddenRules с объяснением.
// Объединяет приоритетный SOP wargamer-lab/engine/sop_engine.js с нативной моделью MGRS
// (бойцы TCCC, личный БК, связь/РЭБ, мораль, дистанции в метрах MGRS).
// Чистый детерминированный ES-модуль без DOM. Входные объекты не изменяются.

import {
  getBehaviorProfile, summarizePersonnel, personalAmmoPct, unitSuppression, BEHAVIOR_PROFILE_IDS,
} from "./unit_entity.js";
import { canReceiveNewOrder } from "./comms_ew.js";
import { distanceMeters, azimuthDeg } from "./mgrs.js";

export const SOP_ENGINE_VERSION = "1.0.0";
export const SOP_SCHEMA = "frago-mgrs-sop-engine-v1";
export const SOP_RULE_SLOTS = 3;

export const SOP_CONDITIONS = Object.freeze({
  SUPPRESSION: "suppression",
  AMMO: "ammo",
  CONTACT_IN_SECTOR: "contact_in_sector",
  CONTACT_WITHIN_DISTANCE: "contact_within_distance",
  CASUALTIES: "casualties",
  WOUNDED: "wounded",
  COMMS_LOST: "comms_lost",
  ENEMY_ARMOR_SPOTTED: "enemy_armor_spotted",
  MORALE_STATE: "morale_state",
  FLANK_THREAT: "flank_threat",
  REAR_THREAT: "rear_threat",
  ALWAYS: "always",
});

export const SOP_CONDITION_LIST = Object.freeze(Object.values(SOP_CONDITIONS));

export const SOP_ACTIONS = Object.freeze({
  WITHDRAW_TO_COVER: "withdraw_to_cover",
  CEASE_HARASSING_FIRE: "cease_harassing_fire",
  OPEN_FIRE_IN_SECTOR: "open_fire_in_sector",
  HOLD_FIRE_AMBUSH: "hold_fire_ambush",
  POP_SMOKE: "pop_smoke",
  DIG_IN: "dig_in",
  REQUEST_FIRE_SUPPORT: "request_fire_support",
  BREAK_CONTACT: "break_contact",
  SWITCH_TO_STEALTH: "switch_to_stealth",
  CONTINUE_LAST_ORDER: "continue_last_order",
  EXECUTE_CURRENT_ORDER: "execute_current_order",
});

export const SOP_ACTION_LIST = Object.freeze(Object.values(SOP_ACTIONS));

export const CONDITION_RU = Object.freeze({
  suppression: "подавление",
  ammo: "остаток БК",
  contact_in_sector: "контакт в секторе",
  contact_within_distance: "контакт на дистанции",
  casualties: "потери",
  wounded: "раненые",
  comms_lost: "потеря связи",
  enemy_armor_spotted: "обнаружена бронетехника противника",
  morale_state: "состояние морали",
  flank_threat: "угроза с фланга",
  rear_threat: "угроза с тыла",
  always: "всегда",
});

export const ACTION_RU = Object.freeze({
  withdraw_to_cover: "отойти в ближайшее укрытие",
  cease_harassing_fire: "прекратить беспокоящий огонь",
  open_fire_in_sector: "открыть огонь в секторе",
  hold_fire_ambush: "удерживать огонь (засада)",
  pop_smoke: "поставить дымовую завесу",
  dig_in: "окопаться",
  request_fire_support: "запросить огневую поддержку",
  break_contact: "разорвать контакт",
  switch_to_stealth: "перейти в скрытный режим",
  continue_last_order: "продолжать последний полученный приказ",
  execute_current_order: "выполнять текущий приказ",
});

const MORALE_RU = Object.freeze({ steady: "устойчив", shaken: "потрясён", pinned: "прижат", routed: "отходит в панике" });
const OPS = Object.freeze([">", ">=", "<", "<=", "=="]);

function rule(id, priority, condition, action, params = {}) {
  return Object.freeze({ id, priority, enabled: true, condition: Object.freeze(condition), action, params: Object.freeze(params) });
}

/** Шаблоны SOP: по 3 приоритетных правила. */
export const SOP_PRESETS = Object.freeze({
  standard: Object.freeze([
    rule("p1_suppression_cover", 1, { type: "suppression", op: ">", value: 65 }, "withdraw_to_cover"),
    rule("p2_ammo_cease_harassing", 2, { type: "ammo", op: "<", value: 20 }, "cease_harassing_fire"),
    rule("p3_contact_open_fire", 3, { type: "contact_in_sector" }, "open_fire_in_sector"),
  ]),
  defend: Object.freeze([
    rule("p1_suppression_cover", 1, { type: "suppression", op: ">", value: 65 }, "withdraw_to_cover"),
    rule("p2_ammo_cease_harassing", 2, { type: "ammo", op: "<", value: 20 }, "cease_harassing_fire"),
    rule("p3_contact_open_fire", 3, { type: "contact_in_sector" }, "open_fire_in_sector"),
  ]),
  assault: Object.freeze([
    rule("p1_casualties_break", 1, { type: "casualties", op: ">=", value: 55 }, "break_contact"),
    rule("p2_armor_fire_support", 2, { type: "enemy_armor_spotted" }, "request_fire_support"),
    rule("p3_contact_open_fire", 3, { type: "contact_in_sector" }, "open_fire_in_sector", { intensity: "suppressive" }),
  ]),
  ambush: Object.freeze([
    rule("p1_suppression_cover", 1, { type: "suppression", op: ">", value: 65 }, "withdraw_to_cover"),
    rule("p2_contact_hold_fire", 2, { type: "contact_in_sector", minDistanceM: 300 }, "hold_fire_ambush"),
    rule("p3_contact_open_fire", 3, { type: "contact_in_sector" }, "open_fire_in_sector"),
  ]),
  recon: Object.freeze([
    rule("p1_contact_break", 1, { type: "contact_within_distance", op: "<=", value: 200 }, "break_contact"),
    rule("p2_comms_lost_stealth", 2, { type: "comms_lost" }, "switch_to_stealth"),
    rule("p3_contact_report", 3, { type: "contact_in_sector" }, "hold_fire_ambush", { report: true }),
  ]),
  hold: Object.freeze([
    rule("p1_flank_smoke", 1, { type: "flank_threat" }, "pop_smoke"),
    rule("p2_ammo_cease_harassing", 2, { type: "ammo", op: "<", value: 20 }, "cease_harassing_fire"),
    rule("p3_contact_open_fire", 3, { type: "contact_in_sector" }, "open_fire_in_sector"),
  ]),
});

export const SOP_PRESET_IDS = Object.freeze(Object.keys(SOP_PRESETS));

const PRESET_ALIASES = Object.freeze({ defense: "defend", оборона: "defend", штурм: "assault", засада: "ambush", разведка: "recon", удержание: "hold" });

function num(v, d) { return typeof v === "number" && Number.isFinite(v) ? v : d; }
function clone(o) { return o === undefined ? undefined : JSON.parse(JSON.stringify(o)); }
function r1(v) { return Math.round(v * 10) / 10; }
function unitName(u) { return u?.name ?? u?.id ?? "подразделение"; }

function resolvePreset(id) {
  const k = String(id ?? "standard").trim().toLowerCase();
  if (SOP_PRESETS[k]) return k;
  if (PRESET_ALIASES[k]) return PRESET_ALIASES[k];
  return "standard";
}

function normalizeAction(a) {
  if (typeof a === "string") return { type: a, params: {} };
  if (a && typeof a === "object") return { type: a.type ?? a.action ?? null, params: clone(a.params ?? {}) };
  return { type: null, params: {} };
}

function normalizeRule(raw, index) {
  const r = raw && typeof raw === "object" ? raw : {};
  const act = normalizeAction(r.action);
  const params = Object.assign({}, act.params, clone(r.params ?? {}));
  const priority = Number.isInteger(r.priority) && r.priority >= 1 && r.priority <= 3 ? r.priority : index + 1;
  return {
    id: typeof r.id === "string" && r.id ? r.id : "rule_p" + priority,
    priority,
    enabled: r.enabled !== false,
    condition: clone(r.condition ?? { type: null }),
    action: act.type,
    params,
  };
}

/**
 * createSopConfig(profileId, overrides) — конфигурация SOP из 3 правил.
 * overrides.rules заменяет правила целиком; overrides.thresholds позволяет менять пороги профиля.
 */
export function createSopConfig(profileId = "standard", overrides = {}) {
  const preset = resolvePreset(profileId);
  const ov = overrides || {};
  const src = Array.isArray(ov.rules) ? ov.rules : SOP_PRESETS[preset];
  const rules = src.slice(0, SOP_RULE_SLOTS).map(normalizeRule).sort((a, b) => a.priority - b.priority);
  const profile = getBehaviorProfile(preset === "standard" ? (BEHAVIOR_PROFILE_IDS.includes(profileId) ? profileId : "standard") : preset);
  return {
    schema: SOP_SCHEMA,
    version: SOP_ENGINE_VERSION,
    profileId: preset,
    profileNameRu: profile.nameRu,
    profile,
    rules,
    commsLossMode: ov.commsLossMode ?? profile.commsLossMode,
    defaultAction: ov.defaultAction ?? "execute_current_order",
  };
}

/** validateSopRule(rule) → { ok, errors } */
export function validateSopRule(r) {
  const errors = [];
  if (!r || typeof r !== "object") return { ok: false, errors: ["rule_not_object"] };
  if (!Number.isInteger(r.priority) || r.priority < 1 || r.priority > 3) errors.push("priority_not_1_2_3");
  const c = r.condition;
  if (!c || typeof c !== "object") errors.push("condition_missing");
  else {
    if (!SOP_CONDITION_LIST.includes(c.type)) errors.push("condition_type_unknown");
    if (["suppression", "ammo", "casualties", "wounded", "contact_within_distance"].includes(c.type)) {
      if (typeof c.value !== "number" || !Number.isFinite(c.value)) errors.push("condition_value_not_number");
      if (c.op !== undefined && !OPS.includes(c.op)) errors.push("condition_op_unknown");
    }
    if (c.type === "morale_state" && c.value !== undefined) {
      const vals = Array.isArray(c.value) ? c.value : [c.value];
      if (!vals.every((v) => ["steady", "shaken", "pinned", "routed"].includes(v))) errors.push("morale_state_unknown");
    }
  }
  const act = normalizeAction(r.action).type;
  if (!SOP_ACTION_LIST.includes(act)) errors.push("action_unknown");
  return { ok: errors.length === 0, errors };
}

export function validateSopConfig(cfg) {
  const errors = [];
  if (!cfg || !Array.isArray(cfg.rules)) return { ok: false, errors: ["config_rules_missing"] };
  if (cfg.rules.length > SOP_RULE_SLOTS) errors.push("more_than_3_rules");
  const seen = new Set();
  cfg.rules.forEach((r, i) => {
    const v = validateSopRule(r);
    v.errors.forEach((e) => errors.push("rule_" + i + "_" + e));
    if (seen.has(r.priority)) errors.push("rule_" + i + "_duplicate_priority");
    seen.add(r.priority);
  });
  return { ok: errors.length === 0, errors };
}

// ------------------------------------------------------------------ факты об обстановке

function cmp(a, op, b) {
  switch (op) {
    case ">": return a > b;
    case ">=": return a >= b;
    case "<": return a < b;
    case "<=": return a <= b;
    case "==": return a === b;
    default: return false;
  }
}

function posOf(o) { return o?.position ?? o?.pos ?? o?.mgrs ?? null; }

function distSafe(a, b) {
  try { return distanceMeters(a, b); } catch { return Infinity; }
}

function angDiff(a, b) {
  let d = Math.abs(a - b) % 360;
  if (d > 180) d = 360 - d;
  return d;
}

function isEnemyOf(unit, o) {
  if (!o || o === unit || o.id === unit?.id) return false;
  if (!o.side || !unit?.side) return true;
  const g = (s) => (/^(zsu|ua|ukr)/i.test(String(s)) ? "zsu" : /^(rf|ru|rus)/i.test(String(s)) ? "rf" : String(s));
  return g(o.side) !== g(unit.side);
}

function isArmor(o) {
  if (!o) return false;
  if (o.armor === true || o.isArmor === true || o.isArmored === true) return true;
  const t = String(o.type ?? o.kind ?? o.unitType ?? o.category ?? "").toLowerCase();
  return /tank|bmp|btr|bmd|apc|ifv|armor|armour|танк|бмп|бтр|брон/.test(t) || num(o.vehicles, 0) > 0 && /mech|мех/.test(t);
}

/** Контакты противника: из ctx.contacts / ctx.enemies / обнаруженных units. */
function contactsOf(unit, ctx) {
  const out = [];
  const push = (e) => { if (e && typeof e === "object") out.push(e); };
  if (Array.isArray(ctx.contacts)) ctx.contacts.forEach(push);
  if (Array.isArray(ctx.enemies)) ctx.enemies.forEach(push);
  if (Array.isArray(unit?.contacts)) unit.contacts.forEach(push);
  const list = Array.isArray(ctx.units) ? ctx.units : (Array.isArray(ctx.state?.units) ? ctx.state.units : []);
  for (const o of list) {
    if (!isEnemyOf(unit, o) || o.destroyed) continue;
    if (o.detected === false || o.visible === false) continue;
    if (ctx.useUnitsAsContacts === false) continue;
    if (!out.some((x) => x.id !== undefined && x.id === o.id)) out.push(o);
  }
  const p = posOf(unit);
  return out.map((e) => {
    const q = posOf(e);
    const d = num(e.distanceM, p && q ? distSafe(p, q) : Infinity);
    let az = num(e.azimuthDeg, NaN);
    if (!Number.isFinite(az) && p && q) { try { az = azimuthDeg(p, q); } catch { az = NaN; } }
    return { id: e.id ?? null, distanceM: d, azimuthDeg: az, armor: isArmor(e), flank: e.flank === true, rear: e.rear === true, ...(e.inSector !== undefined ? { inSector: Boolean(e.inSector) } : {}) };
  });
}

function sectorOf(unit, ctx, cfg) {
  const s = ctx.sector ?? unit?.observationSector ?? unit?.sector ?? ctx.observationSector ?? null;
  const width = num(s?.widthDeg, num(s?.sectorDeg, num(cfg?.profile?.observationSectorDeg, 120)));
  const az = num(s?.azimuthDeg, num(s?.bearingDeg, num(unit?.facingDeg, num(ctx.facingDeg, NaN))));
  const range = num(s?.rangeM, Infinity);
  return { azimuthDeg: az, widthDeg: width, rangeM: range };
}

function commsStatus(unit, ctx) {
  const cs = ctx.commsState ?? ctx.comms ?? null;
  if (cs) {
    const chk = canReceiveNewOrder(unit, cs);
    if (chk?.status) return chk.status;
  }
  const raw = unit?.comms?.status ?? unit?.commsStatus ?? (typeof unit?.comms === "string" ? unit.comms : "ok");
  return raw === "lost" || raw === "jammed" || raw === "silent" ? "lost" : raw === "degraded" ? "degraded" : "ok";
}

function moraleStateOf(unit) {
  const st = unit?.moraleState;
  if (["steady", "shaken", "pinned", "routed"].includes(st)) return st;
  const m = num(unit?.morale, 100);
  return m >= 70 ? "steady" : m >= 45 ? "shaken" : m >= 25 ? "pinned" : "routed";
}

export function collectSopFacts(unit, ctx = {}, cfg = null) {
  const u = unit || {};
  const contacts = contactsOf(u, ctx);
  const sector = sectorOf(u, ctx, cfg);
  const inSector = contacts.filter((c) => {
    if (c.inSector === true) return true;
    if (c.inSector === false) return false;
    if (c.distanceM > sector.rangeM) return false;
    if (!Number.isFinite(sector.azimuthDeg) || !Number.isFinite(c.azimuthDeg)) return true;
    return angDiff(sector.azimuthDeg, c.azimuthDeg) <= sector.widthDeg / 2;
  });
  const pers = summarizePersonnel(u);
  const casualtiesPct = num(u.casualtiesPct, pers.total > 0 ? ((pers.total - pers.alive) / pers.total) * 100 : 0);
  const woundedPct = pers.total > 0 ? (pers.wounded / pers.total) * 100 : 0;
  const facing = num(u.facingDeg, sector.azimuthDeg);
  let flank = ctx.flankThreat === true || u.flankThreat === true;
  let rear = ctx.rearThreat === true || u.rearThreat === true;
  for (const c of contacts) {
    if (c.flank) flank = true;
    if (c.rear) rear = true;
    if (Number.isFinite(facing) && Number.isFinite(c.azimuthDeg)) {
      const d = angDiff(facing, c.azimuthDeg);
      if (d > 60 && d <= 135) flank = true;
      if (d > 135) rear = true;
    }
  }
  const nearest = contacts.reduce((m, c) => Math.min(m, c.distanceM), Infinity);
  return {
    suppression: r1(unitSuppression(u)),
    ammoPct: r1(personalAmmoPct(u)),
    contacts,
    contactsInSector: inSector,
    contactInSector: inSector.length > 0 || ctx.contactInSector === true || u.contactInSector === true,
    nearestContactM: Number.isFinite(nearest) ? r1(nearest) : null,
    casualtiesPct: r1(casualtiesPct),
    woundedPct: r1(woundedPct),
    woundedCount: pers.wounded,
    comms: commsStatus(u, ctx),
    enemyArmorSpotted: ctx.enemyArmorSpotted === true || u.enemyArmorSpotted === true || contacts.some((c) => c.armor),
    moraleState: moraleStateOf(u),
    flankThreat: flank,
    rearThreat: rear,
    sector,
  };
}

function evalCondition(c, f) {
  const type = c?.type;
  switch (type) {
    case "suppression": {
      const op = c.op ?? ">";
      return { met: cmp(f.suppression, op, num(c.value, 65)), text: "подавление " + f.suppression + "% " + op + " " + num(c.value, 65) + "%" };
    }
    case "ammo": {
      const op = c.op ?? "<";
      return { met: cmp(f.ammoPct, op, num(c.value, 20)), text: "остаток БК " + f.ammoPct + "% " + op + " " + num(c.value, 20) + "%" };
    }
    case "contact_in_sector": {
      let list = f.contactsInSector;
      if (typeof c.minDistanceM === "number") list = list.filter((x) => x.distanceM > c.minDistanceM);
      if (typeof c.maxDistanceM === "number") list = list.filter((x) => x.distanceM <= c.maxDistanceM);
      const met = list.length > 0 || (f.contactInSector && typeof c.minDistanceM !== "number" && typeof c.maxDistanceM !== "number" && f.contactsInSector.length === 0);
      const near = list.reduce((m, x) => Math.min(m, x.distanceM), Infinity);
      return {
        met,
        text: "контакт в секторе" + (Number.isFinite(near) ? " (" + Math.round(near) + " м)" : "") +
          (typeof c.minDistanceM === "number" ? ", дальше " + c.minDistanceM + " м" : ""),
      };
    }
    case "contact_within_distance": {
      const op = c.op ?? "<=";
      const v = num(c.value, 300);
      const met = f.nearestContactM !== null && cmp(f.nearestContactM, op, v);
      return { met, text: "ближайший контакт " + (f.nearestContactM ?? "—") + " м " + op + " " + v + " м" };
    }
    case "casualties": {
      const op = c.op ?? ">=";
      return { met: cmp(f.casualtiesPct, op, num(c.value, 40)), text: "потери " + f.casualtiesPct + "% " + op + " " + num(c.value, 40) + "%" };
    }
    case "wounded": {
      const op = c.op ?? ">=";
      const useCount = c.unit === "count";
      const val = useCount ? f.woundedCount : f.woundedPct;
      return { met: cmp(val, op, num(c.value, 25)), text: "раненые " + r1(val) + (useCount ? "" : "%") + " " + op + " " + num(c.value, 25) + (useCount ? "" : "%") };
    }
    case "comms_lost":
      return { met: f.comms === "lost", text: "связь с КП потеряна" };
    case "enemy_armor_spotted":
      return { met: f.enemyArmorSpotted, text: "обнаружена бронетехника противника" };
    case "morale_state": {
      const vals = c.value === undefined ? ["pinned", "shaken"] : (Array.isArray(c.value) ? c.value : [c.value]);
      return { met: vals.includes(f.moraleState), text: "мораль «" + (MORALE_RU[f.moraleState] || f.moraleState) + "»" };
    }
    case "flank_threat":
      return { met: f.flankThreat, text: "угроза с фланга" };
    case "rear_threat":
      return { met: f.rearThreat, text: "угроза с тыла" };
    case "always":
      return { met: true, text: "всегда" };
    default:
      return { met: false, text: "неизвестное условие" };
  }
}

function configFor(unit, ctx) {
  if (ctx.sopConfig && Array.isArray(ctx.sopConfig.rules)) return ctx.sopConfig;
  if (unit?.sopConfig && Array.isArray(unit.sopConfig.rules)) return unit.sopConfig;
  if (Array.isArray(unit?.sopRules)) return createSopConfig(ctx.profileId ?? unit?.behaviorProfile ?? "standard", { rules: unit.sopRules });
  return createSopConfig(ctx.profileId ?? unit?.behaviorProfile ?? unit?.sopProfile ?? "standard");
}

/**
 * evaluateUnitSop(unit, ctx) — оценка 3 правил по приоритету P1 → P2 → P3.
 */
export function evaluateUnitSop(unit, ctx = {}) {
  const u = unit || {};
  const c = ctx || {};
  const cfg = configFor(u, c);
  const facts = collectSopFacts(u, c, cfg);
  const rules = cfg.rules.filter((r) => r.enabled !== false).slice().sort((a, b) => a.priority - b.priority);
  const evaluated = [];
  const matched = [];
  for (const r of rules) {
    const res = evalCondition(r.condition, facts);
    evaluated.push({ ruleId: r.id, priority: r.priority, met: res.met, conditionText: res.text });
    if (res.met) matched.push({ rule: r, text: res.text });
  }
  const turn = num(c.turn, num(c.state?.turn, num(u.turn, null)));
  const name = unitName(u);
  let decision;
  if (matched.length) {
    const win = matched[0];
    const pr = win.rule.priority;
    const actRu = ACTION_RU[win.rule.action] || win.rule.action;
    const reason = name + ": SOP P" + pr + " — " + win.text + " → " + actRu + ".";
    const overriddenRules = matched.slice(1).map((m) => ({
      ruleId: m.rule.id,
      priority: m.rule.priority,
      action: m.rule.action,
      whyOverridden: "Правило P" + m.rule.priority + " («" + m.text + "» → " + (ACTION_RU[m.rule.action] || m.rule.action) +
        ") сработало, но отброшено: выше приоритет у P" + pr + ".",
    }));
    decision = {
      triggered: true,
      priority: pr,
      ruleId: win.rule.id,
      action: win.rule.action,
      params: clone(win.rule.params ?? {}),
      reason,
      overriddenRules,
    };
  } else {
    let action = cfg.defaultAction ?? "execute_current_order";
    let why = "ни одно правило SOP не сработало — выполнять текущий приказ";
    if (facts.comms === "lost") {
      const mode = cfg.commsLossMode ?? "continue_last_order";
      action = mode === "transition_defense" ? "dig_in" : "continue_last_order";
      why = "ни одно правило SOP не сработало; связь потеряна — " + (mode === "transition_defense" ? "перейти к обороне (окопаться)" : "продолжать последний полученный приказ / SOP");
    }
    decision = {
      triggered: false,
      priority: null,
      ruleId: null,
      action,
      params: {},
      reason: name + ": " + why + ".",
      overriddenRules: [],
    };
  }
  const logEntry = {
    turn,
    unitId: u.id ?? null,
    side: u.side ?? null,
    category: "SOP",
    text: decision.reason,
    details: { ruleId: decision.ruleId, priority: decision.priority, action: decision.action, overridden: decision.overriddenRules.map((o) => o.ruleId) },
  };
  return {
    schema: SOP_SCHEMA,
    unitId: u.id ?? null,
    side: u.side ?? null,
    turn,
    profileId: cfg.profileId ?? null,
    ...decision,
    evaluatedRules: evaluated,
    facts: clone(facts),
    logEntry,
    logEntries: [logEntry],
  };
}

/** Пакетная оценка за ход: state.units или массив. */
export function evaluateSopTurn(state, ctx = {}) {
  const list = Array.isArray(state) ? state : (Array.isArray(state?.units) ? state.units : []);
  const base = Object.assign({ state: Array.isArray(state) ? null : state, turn: Array.isArray(state) ? ctx.turn : state?.turn }, ctx);
  if (!base.units) base.units = list;
  const decisions = list
    .filter((u) => u && !u.isHq && !u.destroyed)
    .map((u) => {
      const per = ctx.byUnit && ctx.byUnit[u.id] ? ctx.byUnit[u.id] : null;
      return evaluateUnitSop(u, per ? Object.assign({}, base, per) : base);
    });
  return { turn: base.turn ?? null, decisions, logEntries: decisions.map((d) => d.logEntry) };
}

export const evaluateBatchSop = evaluateSopTurn;

export default evaluateUnitSop;
