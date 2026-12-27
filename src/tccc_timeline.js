// Временная модель тактической медицины TCCC: пошаговая (поминутная) динамика
// состояния раненого от момента ранения до эвакуации (CASEVAC), «золотой час»,
// три уровня помощи: самопомощь (self_aid, IFAK), взаимопомощь (buddy_aid, IFAK),
// стабилизация медиком взвода (cls_bag, растворы, строго 2 заряда на сумку).
//
// Все случайные исходы разыгрываются только переданным детерминированным ГПСЧ
// (DeterministicRng из ./rng.js) либо создаются из seed через createRng.
// Инварианты:
//  - IFAK применяется строго 1 раз на 1 конкретное ранение (по woundId);
//  - ни IFAK, ни CLS bag никогда не возвращают раненого в состояние «здоров»;
//  - лёгкий после IFAK получает вероятностный шанс ограниченного по времени
//    частичного содействия группе (никогда не полная боеспособность);
//  - тяжёлый после IFAK и/или CLS всегда остаётся небоеспособным раненым до CASEVAC;
//  - CLS bag: строго 2 заряда, третье применение отклоняется.
import { readFileSync } from "node:fs";
import { createRng, DeterministicRng } from "./rng.js";
import { normalizeWoundLevel, createClsBag as createSoldierClsBag } from "./soldier_model.js";

const MED = JSON.parse(readFileSync(new URL("../data/medical_gear.json", import.meta.url), "utf8"));
const TL = MED.timeline;

export const GOLDEN_HOUR_MIN = TL.goldenHourMin;
export const CARE_MODES = Object.freeze(["self_aid", "buddy_aid", "cls_bag"]);
export const SEVERITIES = Object.freeze(["light", "moderate", "severe"]);
const ORDER = { light: 1, moderate: 2, severe: 3 };
const BY_ORDER = { 1: "light", 2: "moderate", 3: "severe" };

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function r3(v) { return Math.round(v * 1000) / 1000; }
function r4(v) { return Math.round(v * 10000) / 10000; }

function requireRng(rng) {
  if (!rng || typeof rng.next !== "function" || typeof rng.chance !== "function") {
    throw new TypeError("TCCC timeline requires a deterministic rng (DeterministicRng)");
  }
  return rng;
}

function refuse(reason, extra = {}) {
  return { ok: false, reason, consumed: false, ...extra };
}

// ---------- CLS bag (групповой ресурс медика взвода) ----------

/**
 * Обёртка над CLS bag. Принимает сумку из soldier_model (equipment.clsBag медика)
 * или создаёт новую. Заряды хранятся в самой сумке, поэтому расход виден и в модели бойца.
 */
export function createTimelineClsBag(bag = null) {
  const inner = bag ?? createSoldierClsBag();
  if (inner.kitId !== "cls_bag") throw new TypeError("createTimelineClsBag expects a cls_bag kit");
  return {
    kind: "timeline_cls_bag",
    bag: inner,
    maxCharges: MED.kits.cls_bag.maxCharges,
    log: [],
    get chargesRemaining() { return inner.chargesRemaining; },
  };
}

function isTimelineBag(x) { return x && x.kind === "timeline_cls_bag"; }

// ---------- раненый ----------

let casualtyCounter = 0;

function makeWound(casualtyId, index, spec) {
  const severity = normalizeWoundLevel(spec.severity ?? "light");
  if (severity === "none") throw new RangeError("A wound cannot have severity none");
  return {
    id: spec.id ?? spec.woundId ?? (casualtyId + "_w" + index),
    initialSeverity: severity,
    severity,
    location: spec.location ?? "leg",
    inflictedAtMin: spec.atMinute ?? 0,
    ifakApplied: false,
    ifakMode: null,
    ifakAtMin: null,
    clsApplied: false,
    clsAtMin: null,
    aidReceived: false,
    bleedingControlled: false,
  };
}

/**
 * createCasualty({ id, severity, woundId, location, soldier, ifakUses, wounds })
 * soldier — необязательный боец из soldier_model.js: его ранения (statuses.wounds) используются
 * как источник, а сводные поля синхронизируются (без возврата в «здоров»).
 */
export function createCasualty(opts = {}) {
  casualtyCounter += 1;
  const soldier = opts.soldier ?? null;
  const id = opts.id ?? soldier?.id ?? ("casualty_" + String(casualtyCounter).padStart(3, "0"));
  const c = {
    id,
    soldier,
    minute: 0,
    wounds: [],
    bloodLoss: 0,
    shock: 0,
    alive: true,
    diedAtMin: null,
    deathCause: null,
    evacuated: false,
    evacuatedAtMin: null,
    evacOutcome: null,
    ifakUsesRemaining: opts.ifakUses ?? TL.ifakUsesPerSoldier,
    partialAssist: { granted: false, rolled: false, probability: 0, effectiveness: 0, startMin: null, endMin: null, expired: false },
    aidEvents: [],
    timeline: [],
  };
  if (soldier && Array.isArray(soldier.statuses?.wounds) && soldier.statuses.wounds.length && !opts.wounds && opts.severity === undefined) {
    for (const w of soldier.statuses.wounds) {
      const mw = makeWound(id, c.wounds.length + 1, { id: w.id, severity: w.severity, location: w.location });
      // уже оказанная в soldier_model помощь учитывается
      if (w.ifakApplied) { mw.ifakApplied = true; mw.ifakMode = "buddy_aid"; mw.ifakAtMin = 0; mw.aidReceived = true; mw.bleedingControlled = true; }
      if (w.clsApplied) { mw.clsApplied = true; mw.clsAtMin = 0; mw.aidReceived = true; mw.bleedingControlled = true; }
      c.wounds.push(mw);
    }
  } else {
    const specs = opts.wounds ?? [{ severity: opts.severity ?? "light", id: opts.woundId, location: opts.location }];
    for (const s of specs) c.wounds.push(makeWound(id, c.wounds.length + 1, s));
  }
  c.bloodLoss = TL.initialBloodLoss[worstSeverity(c)];
  c.shock = shockFromBloodLoss(c.bloodLoss);
  record(c, "wounded");
  syncSoldier(c);
  return c;
}

/** Новое отдельное ранение (может получить собственный IFAK). */
export function addWound(c, spec = {}) {
  if (!c.alive) return refuse("casualty_dead");
  if (c.evacuated) return refuse("casualty_evacuated");
  const w = makeWound(c.id, c.wounds.length + 1, { ...spec, atMinute: spec.atMinute ?? c.minute });
  if (c.wounds.some((x) => x.id === w.id)) return refuse("duplicate_wound_id", { woundId: w.id });
  c.wounds.push(w);
  // новое ранение отменяет частичное содействие, если тяжесть выросла выше лёгкой
  if (w.severity !== "light") endAssist(c, "new_wound");
  record(c, "new_wound");
  syncSoldier(c);
  return { ok: true, woundId: w.id, severity: w.severity };
}

export function worstSeverity(c) {
  let worst = 0;
  for (const w of c.wounds) worst = Math.max(worst, ORDER[w.severity]);
  return BY_ORDER[worst] ?? "light";
}

function shockFromBloodLoss(b) {
  return clamp(b / TL.shockBloodLossReference, 0, 1);
}

export function shockStage(shock) {
  if (shock < 0.25) return "none";
  if (shock < 0.5) return "compensated";
  if (shock < 0.8) return "decompensated";
  return "critical";
}

/** Ключ уровня оказанной помощи для таблиц исходов. */
export function careKey(c) {
  const ifak = c.wounds.some((w) => w.ifakApplied);
  const cls = c.wounds.some((w) => w.clsApplied);
  if (ifak && cls) return "ifak_cls_bag";
  if (cls) return "cls_bag";
  if (ifak) return "ifak";
  return "none";
}

/** Качество гемостаза: самопомощь при среднем ранении хуже взаимопомощи. */
function hemostasisQuality(c) {
  let q = 0;
  for (const w of c.wounds) {
    if (!w.ifakApplied && !w.clsApplied) continue;
    let wq = 1;
    if (w.ifakApplied && !w.clsApplied && w.ifakMode === "self_aid" && w.severity !== "light") {
      wq = TL.selfAid.moderateHemostasisQuality;
    }
    if (w.clsApplied) wq = 1;
    q = Math.max(q, wq);
  }
  return q;
}

function bleedingRate(c) {
  const sev = worstSeverity(c);
  const base = TL.bloodLossPerMin.untreated[sev];
  const treated = TL.bloodLossPerMin.treated[sev];
  const q = hemostasisQuality(c);
  let rate = base - (base - treated) * q;
  if (c.wounds.some((w) => w.clsApplied)) rate *= TL.clsBag.bleedingMultiplier;
  // несколько ранений кровоточат сильнее
  rate *= 1 + 0.25 * Math.max(0, c.wounds.length - 1);
  return rate;
}

// ---------- частичное содействие (лёгкое ранение) ----------

function endAssist(c, reason) {
  const a = c.partialAssist;
  if (a.granted && !a.expired) {
    a.expired = true;
    a.endMin = Math.min(a.endMin ?? c.minute, c.minute);
    a.endReason = reason;
  }
}

export function isPartialAssistActive(c) {
  const a = c.partialAssist;
  return Boolean(c.alive && !c.evacuated && a.granted && !a.expired && c.minute >= a.startMin && c.minute < a.endMin
    && worstSeverity(c) === "light");
}

function rollPartialAssist(c, rng, key) {
  const a = c.partialAssist;
  if (worstSeverity(c) !== "light") return false;
  const p = MED.outcomes.lightAssistProbability[key] ?? 0;
  const roll = rng.next();
  a.rolled = true;
  a.probability = p;
  a.roll = r3(roll);
  if (roll >= p) { a.granted = false; return false; }
  const [lo, hi] = MED.outcomes.lightAssistEffectivenessRange;
  const [dlo, dhi] = MED.outcomes.assistDurationMin[key] ?? MED.outcomes.assistDurationMin.ifak;
  a.granted = true;
  a.expired = false;
  a.effectiveness = Math.min(r3(rng.nextFloat(lo, hi)), TL.partialAssistMaxEffectiveness);
  a.durationMin = rng.nextInt(dlo, dhi);
  a.startMin = c.minute;
  a.endMin = c.minute + a.durationMin;
  return true;
}

// ---------- боеспособность ----------

/** Полная боеспособность у раненого невозможна: всегда false, пока есть ранение. */
export function combatEffectiveness(c) {
  if (!c.alive) return 0;
  const sev = worstSeverity(c);
  if (sev === "severe") return 0;
  if (sev === "moderate") return Math.min(MED.outcomes.moderateEffectivenessCap[careKey(c)], 0.4);
  if (isPartialAssistActive(c)) return c.partialAssist.effectiveness;
  return 0.2;
}

// ---------- оказание помощи ----------

function findWound(c, woundId) {
  if (woundId !== null && woundId !== undefined) return c.wounds.find((w) => w.id === woundId) ?? null;
  return c.wounds.find((w) => !w.ifakApplied) ?? c.wounds[0] ?? null;
}

/**
 * applyCare(casualty, { mode, woundId, rng, clsBag, provider })
 * mode: "self_aid" | "buddy_aid" | "cls_bag".
 * Отклонённые попытки ничего не расходуют и не меняют состояние.
 */
export function applyCare(c, { mode, woundId = null, rng, clsBag = null, provider = null } = {}) {
  requireRng(rng);
  if (!CARE_MODES.includes(mode)) return refuse("unknown_care_mode", { mode });
  if (!c.alive) return refuse("casualty_dead");
  if (c.evacuated) return refuse("casualty_evacuated");

  if (mode === "cls_bag") return applyCls(c, { woundId, rng, clsBag, provider });

  const w = findWound(c, woundId);
  if (!w) return refuse("wound_not_found", { woundId });
  if (w.ifakApplied) return refuse("already_treated_with_ifak", { woundId: w.id });
  const sevNow = worstSeverity(c);
  if (mode === "self_aid" && TL.selfAid.blockedSeverities.includes(sevNow)) {
    return refuse("self_aid_unavailable_for_severe", { woundId: w.id, severity: sevNow });
  }
  if (c.ifakUsesRemaining <= 0) return refuse("ifak_depleted", { woundId: w.id });

  c.ifakUsesRemaining -= 1;
  w.ifakApplied = true;
  w.ifakMode = mode;
  w.ifakAtMin = c.minute;
  w.aidReceived = true;
  w.bleedingControlled = !(mode === "self_aid" && w.severity !== "light");
  const key = careKey(c);
  const assisted = rollPartialAssistIfEligible(c, rng, key);
  const ev = { minute: c.minute, mode, kit: "ifak", woundId: w.id, severity: w.severity, partialAssist: assisted };
  c.aidEvents.push(ev);
  record(c, mode);
  syncSoldier(c);
  return { ok: true, consumed: true, ...ev, chargesRemainingIfak: c.ifakUsesRemaining, state: snapshotCasualty(c) };
}

function rollPartialAssistIfEligible(c, rng, key) {
  if (worstSeverity(c) !== "light") return false;
  // повторный бросок при новом лёгком ранении допускается только если содействие ещё не выдано
  if (c.partialAssist.granted && !c.partialAssist.expired) return true;
  return rollPartialAssist(c, rng, key);
}

function applyCls(c, { woundId, rng, clsBag, provider }) {
  if (!clsBag) return refuse("no_cls_bag");
  const tb = isTimelineBag(clsBag) ? clsBag : createTimelineClsBag(clsBag);
  if (provider && provider.isPlatoonMedic === false) return refuse("provider_not_platoon_medic");
  const w = woundId !== null && woundId !== undefined
    ? c.wounds.find((x) => x.id === woundId) ?? null
    : (c.wounds.find((x) => !x.clsApplied) ?? c.wounds[0] ?? null);
  if (!w) return refuse("wound_not_found", { woundId });
  if (w.clsApplied) return refuse("already_treated_with_cls", { woundId: w.id });
  if (tb.bag.chargesRemaining <= 0) return refuse("cls_bag_depleted", { chargesRemaining: 0 });

  tb.bag.chargesRemaining -= 1;
  tb.bag.applications = (tb.bag.applications ?? 0) + 1;
  w.clsApplied = true;
  w.clsAtMin = c.minute;
  w.aidReceived = true;
  w.bleedingControlled = true;
  // растворы: противошоковый эффект
  c.shock = clamp(c.shock - TL.clsBag.shockRelief, 0, 1);
  c.fluidStabilized = true;
  const key = careKey(c);
  const assisted = rollPartialAssistIfEligible(c, rng, key);
  const ev = { minute: c.minute, mode: "cls_bag", kit: "cls_bag", woundId: w.id, severity: w.severity,
    chargesRemaining: tb.bag.chargesRemaining, partialAssist: assisted };
  c.aidEvents.push(ev);
  tb.log.push({ minute: c.minute, casualtyId: c.id, woundId: w.id });
  record(c, "cls_bag");
  syncSoldier(c);
  return { ok: true, consumed: true, ...ev, depleted: tb.bag.chargesRemaining === 0, state: snapshotCasualty(c) };
}

// ---------- поминутная динамика ----------

function record(c, event) {
  c.timeline.push({ ...snapshotCasualty(c), event });
}

function die(c, cause) {
  c.alive = false;
  c.diedAtMin = c.minute;
  c.deathCause = cause;
  endAssist(c, "died");
}

/** Один шаг в 1 минуту: кровопотеря, шок, ухудшение тяжести, риск гибели. */
export function stepMinute(c, rng) {
  requireRng(rng);
  if (!c.alive || c.evacuated) return snapshotCasualty(c);
  c.minute += 1;
  c.bloodLoss = clamp(c.bloodLoss + bleedingRate(c), 0, 1);
  const target = shockFromBloodLoss(c.bloodLoss);
  // шок следует за кровопотерей; CLS замедляет нарастание шока
  const k = c.wounds.some((w) => w.clsApplied) ? TL.clsBag.shockFollowRate : TL.shockFollowRate;
  c.shock = c.shock < target ? c.shock + (target - c.shock) * k : target;

  const a = c.partialAssist;
  if (a.granted && !a.expired && c.minute >= a.endMin) { a.expired = true; a.endReason = "expired"; }

  if (c.bloodLoss >= TL.fatalBloodLoss) {
    die(c, "exsanguination");
  } else {
    const sev = worstSeverity(c);
    const key = careKey(c);
    // ухудшение тяжести
    if (sev !== "severe") {
      const pW = TL.worsenPerMin[key][sev] * (1 + TL.shockWorsenFactor * c.shock);
      if (rng.chance(pW)) {
        const w = c.wounds.filter((x) => x.severity === sev).sort((x, y) => ORDER[y.severity] - ORDER[x.severity])[0];
        w.severity = BY_ORDER[ORDER[sev] + 1];
        if (sev === "light") endAssist(c, "worsened");
        record(c, "worsened");
        syncSoldier(c);
        return snapshotCasualty(c);
      }
    }
    const pD = TL.deathPerMin[key][sev] * (0.5 + TL.shockDeathFactor * c.shock);
    if (rng.chance(pD)) die(c, "hemorrhagic_shock");
  }
  record(c, c.alive ? "tick" : "died");
  syncSoldier(c);
  return snapshotCasualty(c);
}

/** Продвинуть время до минуты toMinute (включительно по прошедшим минутам). */
export function advanceTo(c, toMinute, rng) {
  requireRng(rng);
  if (!Number.isFinite(toMinute) || toMinute < c.minute) throw new RangeError("advanceTo: toMinute must be >= current minute");
  while (c.minute < toMinute && c.alive && !c.evacuated) stepMinute(c, rng);
  if (c.minute < toMinute) c.minute = toMinute;
  return snapshotCasualty(c);
}

// ---------- CASEVAC и «золотой час» ----------

/**
 * Вероятность дожить до этапа эвакуации / выжить при CASEVAC в текущем состоянии.
 * Учитывает тяжесть, помощь, кровопотерю/шок и время: после 60 минут — штраф задержки.
 */
export function evacuationSurvivalProbability(c, atMinute = c.minute) {
  const sev = worstSeverity(c);
  const key = careKey(c);
  let p = MED.outcomes.survivalProbability[key][sev];
  // самопомощь при среднем ранении даёт лишь часть пользы IFAK
  if (key === "ifak" && sev !== "light" && hemostasisQuality(c) < 1) {
    const pNone = MED.outcomes.survivalProbability.none[sev];
    p = pNone + (p - pNone) * TL.selfAid.moderateOutcomeQuality;
  }
  p *= 1 - TL.bloodLossSurvivalPenalty * c.bloodLoss;
  p *= 1 - TL.shockSurvivalPenalty * c.shock * 0.5;
  const H = TL.goldenHourMin;
  const window = MED.outcomes.evacuationWindowMin[key][sev];
  if (atMinute <= H) {
    p *= 1 - TL.preGoldenHourDecayPerMin[sev] * atMinute;
  } else {
    p *= 1 - TL.preGoldenHourDecayPerMin[sev] * H;
    const delay = atMinute - H;
    // задержка сверх золотого часа тем опаснее, чем короче окно эвакуации для данного состояния
    const hazard = TL.postGoldenHourHazardPerMin * (TL.referenceWindowMin / Math.max(window, 1)) * (1 + c.shock);
    p *= Math.exp(-hazard * delay);
  }
  if (c.wounds.some((w) => w.clsApplied)) p = Math.min(0.995, p + TL.clsBag.survivalBonus * (1 - p) * 2);
  return clamp(p, 0, 0.999);
}

/**
 * casevac(casualty, { atMinute, rng }) — эвакуация. Если atMinute задан и позже текущего,
 * состояние сначала доводится по минутам до момента эвакуации.
 */
export function casevac(c, { atMinute = null, rng } = {}) {
  requireRng(rng);
  if (atMinute !== null && atMinute > c.minute) advanceTo(c, atMinute, rng);
  if (c.evacuated) return refuse("already_evacuated");
  if (!c.alive) {
    c.evacuated = false;
    c.evacOutcome = "died_before_evacuation";
    return { ok: false, reason: "died_before_evacuation", survived: false, diedAtMin: c.diedAtMin, state: snapshotCasualty(c) };
  }
  const t = c.minute;
  const p = evacuationSurvivalProbability(c, t);
  const roll = rng.next();
  const survived = roll < p;
  c.evacuated = true;
  c.evacuatedAtMin = t;
  endAssist(c, "evacuated");
  if (!survived) {
    c.alive = false;
    c.diedAtMin = t;
    c.deathCause = "died_during_evacuation";
  }
  c.evacOutcome = survived ? "evacuated_alive" : "died_during_evacuation";
  record(c, "casevac");
  syncSoldier(c);
  return {
    ok: true,
    survived,
    evacuatedAtMin: t,
    withinGoldenHour: t <= TL.goldenHourMin,
    survivalProbability: r4(p),
    survivalRoll: r3(roll),
    outcome: c.evacOutcome,
    state: snapshotCasualty(c),
  };
}

// ---------- снимки и синхронизация ----------

export function snapshotCasualty(c) {
  const sev = worstSeverity(c);
  const assist = isPartialAssistActive(c);
  const wounded = c.wounds.length > 0;
  return {
    minute: c.minute,
    severity: sev,
    bloodLoss: r4(c.bloodLoss),
    shock: r4(c.shock),
    shockStage: shockStage(c.shock),
    alive: c.alive,
    evacuated: c.evacuated,
    careKey: careKey(c),
    aidReceived: c.wounds.some((w) => w.aidReceived),
    // инвариант: раненый никогда не здоров и не полностью боеспособен на поле боя
    healthy: !wounded && c.alive,
    combatCapable: false,
    partialAssistActive: assist,
    partialAssistEffectiveness: assist ? c.partialAssist.effectiveness : 0,
    combatEffectiveness: r3(combatEffectiveness(c)),
    casualtyStatus: !c.alive ? "dead"
      : sev === "severe" ? "wounded_incapacitated"
      : sev === "moderate" ? "wounded_moderate"
      : assist ? "wounded_assisting" : "wounded_light",
    evacRequired: c.alive && !c.evacuated,
  };
}

function syncSoldier(c) {
  const s = c.soldier;
  if (!s || !s.statuses) return;
  const st = s.statuses;
  for (const w of c.wounds) {
    const sw = st.wounds.find((x) => x.id === w.id);
    if (!sw) continue;
    if (w.ifakApplied) sw.ifakApplied = true;
    if (w.clsApplied) { sw.clsApplied = true; sw.stabilized = true; }
    sw.severity = w.severity;
    sw.woundLevel = w.severity;
  }
  const sources = [];
  if (c.wounds.some((w) => w.ifakApplied)) sources.push("ifak");
  if (c.wounds.some((w) => w.clsApplied)) sources.push("cls_bag");
  st.aidReceived = sources.length > 0;
  st.aidSources = sources.length ? sources : "none";
  const snap = snapshotCasualty(c);
  st.woundLevel = snap.severity;
  st.casualtyStatus = snap.casualtyStatus;
  st.combatEffectiveness = snap.combatEffectiveness;
  st.canAssistSquad = snap.partialAssistActive;
  st.evacRequired = snap.evacRequired;
  st.assistDurationMin = snap.partialAssistActive ? Math.max(0, c.partialAssist.endMin - c.minute) : 0;
  if (!c.alive) st.consciousness = "dead";
}

// ---------- сценарий ----------

/**
 * simulateTimeline({ seed, rng, severity, wounds, care, evacuateAtMin, clsBag, soldier, id, ifakUses })
 * care: [{ atMinute, mode, woundId }] — попытки помощи; отклонённые фиксируются в careResults.
 * Возвращает поминутную ленту, результаты помощи и исход CASEVAC.
 */
export function simulateTimeline(opts = {}) {
  const rng = opts.rng ? requireRng(opts.rng) : createRng(opts.seed ?? 1).fork("tccc_timeline");
  const c = createCasualty(opts);
  const plan = [...(opts.care ?? [])].sort((a, b) => a.atMinute - b.atMinute);
  const evacuateAtMin = opts.evacuateAtMin ?? TL.goldenHourMin;
  const careResults = [];
  for (const step of plan) {
    if (step.atMinute > evacuateAtMin) break;
    advanceTo(c, Math.max(step.atMinute, c.minute), rng);
    const res = applyCare(c, { mode: step.mode, woundId: step.woundId ?? null, rng, clsBag: opts.clsBag ?? null, provider: step.provider ?? null });
    careResults.push({ atMinute: step.atMinute, mode: step.mode, ok: res.ok, reason: res.reason ?? null, woundId: res.woundId ?? step.woundId ?? null });
  }
  advanceTo(c, Math.max(evacuateAtMin, c.minute), rng);
  const evac = casevac(c, { rng });
  return {
    casualtyId: c.id,
    survived: Boolean(evac.survived),
    outcome: c.evacOutcome,
    careResults,
    evacuation: evac,
    final: snapshotCasualty(c),
    timeline: c.timeline.map((x) => ({ ...x })),
    casualty: c,
  };
}

/**
 * simulateGroup({ seed, members, evacuateAtMin, clsBag })
 * members: [{ id, severity, care }]. Общая CLS bag на группу. Возвращает долю выживших.
 */
export function simulateGroup(opts = {}) {
  const rng = opts.rng ? requireRng(opts.rng) : createRng(opts.seed ?? 1).fork("tccc_group");
  const bag = opts.clsBag ?? createTimelineClsBag();
  const results = (opts.members ?? []).map((m, i) => simulateTimeline({
    ...m,
    id: m.id ?? ("member_" + (i + 1)),
    rng: rng.fork("member_" + i),
    evacuateAtMin: m.evacuateAtMin ?? opts.evacuateAtMin ?? TL.goldenHourMin,
    clsBag: bag,
  }));
  const survived = results.filter((r) => r.survived).length;
  return {
    results,
    survived,
    size: results.length,
    survivalRate: results.length ? survived / results.length : 0,
    clsChargesRemaining: bag.chargesRemaining,
    clsBag: bag,
  };
}

export { DeterministicRng };
