// Автономные тесты: тип службы, уровни выучки, владение оружием, OODA подразделения.
// Запуск: node tests/soldier_model.test.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as S from "../src/soldier_model.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RANKS = JSON.parse(fs.readFileSync(path.join(ROOT, "data/ranks_roles.json"), "utf8"));
const results = [];
function test(name, fn) {
  try { fn(); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, error: e && e.stack ? e.stack : String(e) }); }
}
function assert(cond, msg = "assertion failed") { if (!cond) throw new Error(msg); }
function assertEqual(a, b, msg = "") { if (a !== b) throw new Error(msg + " expected " + JSON.stringify(b) + ", got " + JSON.stringify(a)); }
function assertThrows(fn, msg = "expected throw") { let t = false; try { fn(); } catch { t = true; } if (!t) throw new Error(msg); }
const J = (v) => JSON.stringify(v);

const MOD_KEYS = ["oodaSecMult", "accuracyMult", "digSpeedMult", "suppressionResistMult", "tcccSpeedMult"];
const TRAINING_FIELDS = ["serviceType", "serviceTypeLabel", "trainingTier", "trainingLabel", "trainingScore", "trainingModifiers"];

function synth(side, rankId, extra = {}) {
  const r = RANKS.sides[side].ranks.find((x) => x.rankId === rankId);
  return { side, rankId, rankTitleRu: r?.rankTitleRu, billetId: "rifleman", ...extra };
}
function upperRanks(side) {
  const ranks = RANKS.sides[side].ranks;
  const ss = ranks.find((r) => r.rankId === "senior_sergeant");
  return ranks.filter((r) => r.order >= ss.order);
}
function isOfficerRank(r) { return r.category === "officer" || /^OF-/.test(r.rankCode); }

// ---------- справочники ----------

test("SERVICE_TYPES = volunteer / conscript / contract с русскими метками", () => {
  assertEqual(J(S.SERVICE_TYPES), J(["volunteer", "conscript", "contract"]));
  assert(Object.isFrozen(S.SERVICE_TYPES));
  assertEqual(S.SERVICE_TYPE_LABELS.volunteer, "доброволец");
  assertEqual(S.SERVICE_TYPE_LABELS.conscript, "срочник");
  assertEqual(S.SERVICE_TYPE_LABELS.contract, "контрактник");
  assertEqual(S.SERVICE_TYPE_LABELS.mobilized, "мобилизованный");
  assert(S.SERVICE_TYPE_ALIASES.includes("mobilized"));
});

test("TRAINING_LEVELS: тиры, русские метки", () => {
  assert(Object.isFrozen(S.TRAINING_LEVELS));
  for (const t of ["novice", "regular", "experienced", "veteran", "elite"]) assert(S.TRAINING_LEVELS.includes(t), t);
  for (const t of S.TRAINING_LEVELS) assert(typeof S.TRAINING_LEVEL_LABELS[t] === "string" && S.TRAINING_LEVEL_LABELS[t].length > 0, t);
});

// ---------- назначение типа службы ----------

test("Все 3 типа службы встречаются у рядовых/младших сержантов батальона; ст. сержант+ — контрактники", () => {
  for (const side of ["zsu", "rf"]) {
    const bn = S.generateBattalion({ side, seed: 2026 });
    assert(bn.soldiers.length >= 300, "battalion size");
    const lower = new Set();
    for (const s of bn.soldiers) {
      const g = S.trainingRankGroup(s);
      assert(S.SERVICE_TYPES.includes(s.serviceType), side + " serviceType " + s.serviceType);
      assertEqual(s.serviceTypeLabel, S.SERVICE_TYPE_LABELS[s.serviceType]);
      if (g === "officer" || g === "senior_nco") assertEqual(s.serviceType, "contract", side + " " + s.rankId + " career");
      else lower.add(s.serviceType);
    }
    for (const t of S.SERVICE_TYPES) assert(lower.has(t), side + " missing " + t + " among lower ranks");
  }
});

test("Явный opts.serviceType в createSoldier / generatePlatoon / generateBattalion, включая mobilized", () => {
  for (const st of [...S.SERVICE_TYPES, "mobilized"]) {
    const s = S.createSoldier({ side: "zsu", billetId: "rifleman", seed: 7, serviceType: st });
    assertEqual(s.serviceType, st);
    assertEqual(s.serviceTypeLabel, S.SERVICE_TYPE_LABELS[st]);
    const p = S.generatePlatoon({ side: "rf", seed: 7, serviceType: st });
    assert(p.soldiers.every((x) => x.serviceType === st), "platoon override " + st);
    const b = S.generateBattalion({ side: "zsu", seed: 7, serviceType: st });
    assert(b.soldiers.every((x) => x.serviceType === st), "battalion override " + st);
  }
  const off = S.createSoldier({ side: "rf", billetId: "platoon_leader", seed: 3, serviceType: "conscript" });
  assertEqual(off.serviceType, "conscript", "explicit override respected even for officer");
  assertEqual(off.trainingTier, "elite", "officer training independent of serviceType");
});

test("Недопустимый serviceType отклоняется", () => {
  for (const bad of ["reservist", "", "СРОЧНИК", 5, true]) {
    assertThrows(() => S.createSoldier({ side: "zsu", billetId: "rifleman", seed: 1, serviceType: bad }), "createSoldier " + bad);
  }
  assertThrows(() => S.generatePlatoon({ side: "zsu", seed: 1, serviceType: "reservist" }));
  assertThrows(() => S.generateBattalion({ side: "rf", seed: 1, serviceType: "reservist" }));
  assertThrows(() => S.computeSoldierTraining({ rankId: "soldier", serviceType: "reservist" }));
});

test("Явный serviceType не меняет ФИО/возраст/звание (поток rng не расходуется)", () => {
  const a = S.createSoldier({ side: "zsu", billetId: "rifleman", seed: 11, id: "x" });
  const b = S.createSoldier({ side: "zsu", billetId: "rifleman", seed: 11, id: "x", serviceType: "contract" });
  for (const k of ["fullName", "callsign", "age", "rankId"]) assertEqual(a[k], b[k], k);
  assertEqual(J(a.attributes), J(b.attributes));
});

// ---------- уровни выучки ----------

test("Два верхних уровня: рядовые/мл. сержанты < ст. сержанты (единый) < офицеры (единый), ЗСУ и РФ", () => {
  for (const side of ["zsu", "rf"]) {
    const upper = upperRanks(side);
    const seniorNco = upper.filter((r) => !isOfficerRank(r));
    const officers = upper.filter(isOfficerRank);
    assert(seniorNco.length >= 2 && officers.length >= 3, side + " rank coverage");
    const ncoSig = new Set(seniorNco.map((r) => {
      const t = S.computeSoldierTraining(synth(side, r.rankId, { serviceType: "conscript" }));
      return J([t.trainingTier, t.trainingLabel, t.trainingScore, t.modifiers, t.proficientWithAllSubordinateWeapons]);
    }));
    assertEqual(ncoSig.size, 1, side + " senior NCO unified");
    const offSig = new Set(officers.map((r) => {
      const t = S.computeSoldierTraining(synth(side, r.rankId, { serviceType: "conscript" }));
      return J([t.trainingTier, t.trainingLabel, t.trainingScore, t.modifiers, t.proficientWithAllSubordinateWeapons]);
    }));
    assertEqual(offSig.size, 1, side + " officers unified");

    const nco = S.computeSoldierTraining(synth(side, seniorNco[0].rankId));
    const off = S.computeSoldierTraining(synth(side, officers[0].rankId));
    assertEqual(nco.proficientWithAllSubordinateWeapons, false);
    assertEqual(off.proficientWithAllSubordinateWeapons, true);
    assert(nco.trainingTier !== off.trainingTier, "distinct tiers");

    const lower = RANKS.sides[side].ranks.filter((r) => r.order < upperRanks(side)[0].order);
    for (const r of lower) {
      for (const st of [...S.SERVICE_TYPES, "mobilized"]) {
        const t = S.computeSoldierTraining(synth(side, r.rankId, { serviceType: st }));
        assert(t.trainingScore < nco.trainingScore, side + " " + r.rankId + " " + st + " below senior NCO");
        assert(t.modifiers.oodaSecMult > nco.modifiers.oodaSecMult, "ooda lower ranks slower");
        assertEqual(t.proficientWithAllSubordinateWeapons, false);
      }
    }
    assert(nco.trainingScore < off.trainingScore, side + " senior NCO below officers");
    assert(off.modifiers.oodaSecMult < nco.modifiers.oodaSecMult, "officers faster OODA");
    for (const k of ["accuracyMult", "digSpeedMult", "suppressionResistMult", "tcccSpeedMult"]) {
      assert(off.modifiers[k] > nco.modifiers[k], "officers better " + k);
    }
  }
});

test("Синтетические объекты без side: старший сержант, штаб-сержант, прапорщик, майор, русские названия", () => {
  const ncoRef = J(S.computeSoldierTraining({ rankId: "senior_sergeant" }).modifiers);
  for (const o of [{ rankId: "staff_sergeant" }, { rankId: "master_sergeant" }, { rankId: "praporshchik" }, { rankId: "starshina" },
    { rankTitleRu: "штаб-сержант" }, { rankTitleRu: "головний сержант" }, { rankTitleRu: "майстер-сержант" }, { rankCategory: "warrant" }]) {
    assertEqual(J(S.computeSoldierTraining(o).modifiers), ncoRef, J(o));
    assertEqual(S.computeSoldierTraining(o).trainingScore, S.SENIOR_NCO_TRAINING.score, J(o));
  }
  const offRef = J(S.computeSoldierTraining({ rankId: "lieutenant" }).modifiers);
  for (const o of [{ rankId: "major" }, { rankId: "junior_lieutenant" }, { rankId: "colonel" }, { rankTitleRu: "младший лейтенант" }, { rankCode: "OF-3" }]) {
    assertEqual(J(S.computeSoldierTraining(o).modifiers), offRef, J(o));
    assertEqual(S.computeSoldierTraining(o).proficientWithAllSubordinateWeapons, true, J(o));
  }
});

test("Строгий порядок conscript < mobilized = volunteer < contract у рядовых + надбавка младшим сержантам", () => {
  for (const side of ["zsu", "rf"]) {
    const priv = side === "zsu" ? "soldier" : "private";
    const sc = (rankId, st) => S.computeSoldierTraining(synth(side, rankId, { serviceType: st })).trainingScore;
    assert(sc(priv, "conscript") < sc(priv, "mobilized"), side + " conscript < mobilized");
    assertEqual(sc(priv, "mobilized"), sc(priv, "volunteer"));
    assert(sc(priv, "volunteer") < sc(priv, "contract"), side + " volunteer < contract");
    for (const jr of ["junior_sergeant", "sergeant"]) {
      for (const st of [...S.SERVICE_TYPES, "mobilized"]) {
        assert(sc(jr, st) > sc(priv, st), side + " " + jr + " bonus " + st);
        assert(sc(jr, st) < S.SENIOR_NCO_TRAINING.score, "junior sergeant below senior NCO");
      }
      assert(sc(jr, "conscript") < sc(jr, "volunteer") && sc(jr, "volunteer") < sc(jr, "contract"));
    }
  }
});

test("computeSoldierTraining: форма результата и направление множителей", () => {
  const t = S.computeSoldierTraining({ side: "zsu", rankId: "soldier", serviceType: "volunteer" });
  for (const k of ["serviceType", "serviceTypeLabel", "trainingTier", "trainingLabel", "trainingScore", "modifiers", "proficientWithAllSubordinateWeapons"]) assert(k in t, k);
  for (const k of MOD_KEYS) assert(typeof t.modifiers[k] === "number" && t.modifiers[k] > 0, k);
  assert(t.trainingScore >= 0 && t.trainingScore <= 1);
  assert(S.TRAINING_LEVELS.includes(t.trainingTier));
  const seq = [
    S.computeSoldierTraining({ rankId: "private", serviceType: "conscript" }),
    S.computeSoldierTraining({ rankId: "private", serviceType: "volunteer" }),
    S.computeSoldierTraining({ rankId: "private", serviceType: "contract" }),
    S.computeSoldierTraining({ rankId: "senior_sergeant" }),
    S.computeSoldierTraining({ rankId: "captain" }),
  ];
  for (let i = 1; i < seq.length; i++) {
    assert(seq[i].trainingScore > seq[i - 1].trainingScore);
    assert(seq[i].modifiers.oodaSecMult < seq[i - 1].modifiers.oodaSecMult, "oodaSecMult decreases");
    for (const k of ["accuracyMult", "digSpeedMult", "suppressionResistMult", "tcccSpeedMult"]) assert(seq[i].modifiers[k] > seq[i - 1].modifiers[k], k + " increases");
  }
  assert(seq[0].modifiers.oodaSecMult > 1, "novice slower than baseline");
  assert(seq[4].modifiers.oodaSecMult < 1, "officer faster than baseline");
  assert(seq[4].modifiers.tcccSpeedMult > 1, "tcccSpeedMult > 1 = faster");
});

test("Поля бойца сериализуются в JSON, портретов нет", () => {
  for (const side of ["zsu", "rf"]) {
    const p = S.generatePlatoon({ side, seed: 42 });
    for (const s of p.soldiers) {
      const rt = JSON.parse(J(s));
      for (const k of TRAINING_FIELDS) { assert(k in s, k); assertEqual(J(rt[k]), J(s[k]), k); }
      assertEqual(rt.proficientWithAllSubordinateWeapons, s.proficientWithAllSubordinateWeapons);
      const t = S.computeSoldierTraining(s);
      for (const k of MOD_KEYS) assertEqual(s.trainingModifiers[k], t.modifiers[k], k);
      assertEqual(s.trainingScore, t.trainingScore);
      for (const k of Object.keys(rt)) assert(!/portrait|avatar|photo|image|picture/i.test(k), "portrait key " + k);
    }
  }
});

// ---------- оружие ----------

test("proficientWithAllSubordinateWeapons: true у всех офицеров, false у остальных", () => {
  for (const side of ["zsu", "rf"]) {
    const bn = S.generateBattalion({ side, seed: 5 });
    for (const s of bn.soldiers) {
      assertEqual(s.proficientWithAllSubordinateWeapons, S.trainingRankGroup(s) === "officer", side + " " + s.rankId);
    }
  }
});

test("canOperateWeaponWithoutPenalty: офицеры и не офицеры", () => {
  const officer = S.createSoldier({ side: "zsu", billetId: "platoon_leader", seed: 2 });
  const own = officer.equipment.primaryWeapon.weaponId;
  const unitArr = ["ak74", "pkm", "rpg7", "svd"];
  const unitSet = new Set(unitArr);
  for (const w of ["pkm", "rpg7", "svd"]) {
    assertEqual(S.canOperateWeaponWithoutPenalty(officer, w, unitArr), true, "officer " + w);
    assertEqual(S.canOperateWeaponWithoutPenalty(officer, w, unitSet), true, "officer set " + w);
    assertEqual(S.canOperateWeaponWithoutPenalty(officer, w), true, "officer omitted " + w);
  }
  assertEqual(S.canOperateWeaponWithoutPenalty(officer, own, ["pkm"]), true, "officer own weapon outside list");
  assertEqual(S.canOperateWeaponWithoutPenalty(officer, "stugna", unitArr), false, "officer weapon not in unit");
  assertEqual(S.canOperateWeaponWithoutPenalty(officer, "stugna", unitSet), false);
  assertEqual(S.canOperateWeaponWithoutPenalty(officer, { weaponId: "pkm" }, [{ weaponId: "pkm" }]), true, "object weapon ids");

  const mg = S.createSoldier({ side: "rf", billetId: "machine_gunner", seed: 2 });
  assertEqual(mg.equipment.primaryWeapon.weaponId, "pkm");
  assertEqual(S.canOperateWeaponWithoutPenalty(mg, "pkm", unitArr), true);
  assertEqual(S.canOperateWeaponWithoutPenalty(mg, "ak74", unitArr), false);
  assertEqual(S.canOperateWeaponWithoutPenalty(mg, "rpg7", unitSet), false);
  assertEqual(S.canOperateWeaponWithoutPenalty(mg, "ak74"), false, "non-officer omitted list");
  const ssgt = S.createSoldier({ side: "rf", billetId: "platoon_sergeant", seed: 2 });
  assertEqual(S.canOperateWeaponWithoutPenalty(ssgt, "pkm", unitArr), false, "senior NCO is not officer");
  assertEqual(S.canOperateWeaponWithoutPenalty(officer, null, unitArr), false);
});

// ---------- OODA ----------

function mkUnit(side, serviceType, opts = {}) {
  const p = S.generatePlatoon({ side, seed: 9, serviceType });
  if (opts.killCommander) {
    for (const s of p.soldiers) if (s.billetId === "platoon_leader" || s.billetId === "squad_leader" || s.billetId === "platoon_sergeant") s.statuses.casualtyStatus = "dead";
  }
  return p;
}

test("computeUnitOodaSeconds: лучше обученное подразделение реагирует быстрее", () => {
  const a = S.computeUnitOodaSeconds(mkUnit("zsu", "conscript"));
  const b = S.computeUnitOodaSeconds(mkUnit("zsu", "volunteer"));
  const c = S.computeUnitOodaSeconds(mkUnit("zsu", "contract"));
  assert(Number.isFinite(a) && a > 0);
  assert(c < b && b < a, [a, b, c].join(" "));
  const vet = S.generatePlatoon({ side: "rf", seed: 9 }).soldiers.map((s) => ({ ...s, rankId: "captain" }));
  assert(S.computeUnitOodaSeconds(vet, { commanderAlive: true }) < c);
});

test("computeUnitOodaSeconds: потеря командира увеличивает время", () => {
  const p = mkUnit("zsu");
  const base = S.computeUnitOodaSeconds(p);
  const q = mkUnit("zsu", undefined, { killCommander: true });
  assert(S.computeUnitOodaSeconds(q) > base, "commanders KIA");
  assert(S.computeUnitOodaSeconds(p, { commanderAlive: false }) > base, "ctx.commanderAlive=false");
  const lead = p.soldiers.find((s) => s.billetId === "platoon_leader");
  lead.alive = false;
  for (const s of p.soldiers) if (["squad_leader", "platoon_sergeant"].includes(s.billetId)) s.statuses.consciousness = "unconscious";
  assert(S.computeUnitOodaSeconds(p) > base, "leader dead + sergeants unconscious");
  const noCmd = [{ rankId: "soldier", serviceType: "contract" }, { rankId: "soldier", serviceType: "contract" }];
  const withCmd = [...noCmd, { rankId: "sergeant", billetId: "squad_leader", serviceType: "contract" }];
  assert(S.computeUnitOodaSeconds(noCmd) > S.computeUnitOodaSeconds(withCmd), "missing commander");
});

test("computeUnitOodaSeconds: погибшие/небоеспособные не входят в среднюю выучку", () => {
  const unit = [
    { billetId: "squad_leader", rankId: "sergeant", serviceType: "contract" },
    { billetId: "rifleman", rankId: "soldier", serviceType: "contract" },
    { billetId: "rifleman", rankId: "soldier", serviceType: "conscript", status: "KIA" },
  ];
  const without = [unit[0], unit[1]];
  assertEqual(S.computeUnitOodaSeconds(unit), S.computeUnitOodaSeconds(without));
  const tccc = [{ ...unit[2], status: undefined, tcccStatus: "KIA" }, unit[0], unit[1]];
  assertEqual(S.computeUnitOodaSeconds(tccc), S.computeUnitOodaSeconds(without));
  const none = S.computeUnitOodaSeconds([{ billetId: "squad_leader", rankId: "sergeant", alive: false }]);
  assert(Number.isFinite(none) && none > 0, "no effective soldiers still finite");
});

test("computeUnitOodaSeconds: ambush / dug_in / prepared уменьшают время", () => {
  const p = mkUnit("rf");
  const base = S.computeUnitOodaSeconds(p);
  assert(S.computeUnitOodaSeconds(p, { stance: "ambush" }) < base, "stance ambush");
  assert(S.computeUnitOodaSeconds(p, { positionState: "dug_in" }) < base, "positionState dug_in");
  assert(S.computeUnitOodaSeconds(p, { positionState: "prepared" }) < base, "positionState prepared");
  assert(S.computeUnitOodaSeconds(p, { ambush: true }) < base, "ambush flag");
  assert(S.computeUnitOodaSeconds(p, { dugIn: true }) < base, "dugIn flag");
  assert(S.computeUnitOodaSeconds(p, { prepared: true }) < base, "prepared flag");
  assert(S.computeUnitOodaSeconds({ ...p, dugIn: true }) < base, "unit.dugIn");
  assert(S.computeUnitOodaSeconds({ ...p, fortification: { id: "trench", stage: "standing_trench" } }) < base, "unit.fortification");
  assert(S.computeUnitOodaSeconds({ ...p, fortificationStage: "overhead_cover" }) < base, "unit.fortificationStage");
  assert(S.computeUnitOodaSeconds(p, { stance: "ambush" }) < S.computeUnitOodaSeconds(p, { stance: "dug_in" }), "ambush fastest");
  assertEqual(S.computeUnitOodaSeconds(p, { stance: "standing" }), base);
});

test("computeUnitOodaSeconds: усталость увеличивает время", () => {
  const p = mkUnit("zsu");
  const base = S.computeUnitOodaSeconds(p, { fatigue: 0 });
  const mid = S.computeUnitOodaSeconds(p, { fatigue: 0.5 });
  const hi = S.computeUnitOodaSeconds(p, { fatigue: 1 });
  assert(base < mid && mid < hi, [base, mid, hi].join(" "));
  assertEqual(S.computeUnitOodaSeconds(p, { fatigue: 50 }), mid, "0..100 scale");
  assert(S.computeUnitOodaSeconds({ ...p, fatigue: 80 }) > base, "unit.fatigue");
  const tired = { ...p, soldiers: p.soldiers.map((s) => ({ ...s, statuses: { ...s.statuses, fatigue: 90 } })) };
  assert(S.computeUnitOodaSeconds(tired) > base, "soldier statuses.fatigue");
});

test("computeUnitOodaSeconds: худшая связь увеличивает время", () => {
  const p = mkUnit("rf");
  const good = S.computeUnitOodaSeconds(p, { commsQuality: 1 });
  const mid = S.computeUnitOodaSeconds(p, { commsQuality: 0.5 });
  const bad = S.computeUnitOodaSeconds(p, { commsQuality: 0 });
  assert(good < mid && mid < bad, [good, mid, bad].join(" "));
  assertEqual(S.computeUnitOodaSeconds(p), good, "default commsQuality 1");
  assert(S.computeUnitOodaSeconds({ ...p, commsQuality: 0.2 }) > good, "unit.commsQuality");
  assert(S.computeUnitOodaSeconds({ ...p, comms: { quality: 0.3 } }) > good, "unit.comms.quality");
});

test("computeUnitOodaSeconds: deploymentState deployed/prepared < stationary < on_the_move/moving", () => {
  const p = mkUnit("zsu");
  const d = (v) => S.computeUnitOodaSeconds(p, { deploymentState: v });
  const stat = d("stationary");
  assertEqual(stat, S.computeUnitOodaSeconds(p), "stationary = default");
  assert(d("deployed") < stat && d("prepared") < stat);
  assertEqual(d("deployed"), d("prepared"));
  assert(stat < d("on_the_move") && stat < d("moving"));
  assertEqual(d("on_the_move"), d("moving"));
  assert(S.computeUnitOodaSeconds({ ...p, deploymentState: "on_the_move" }) > stat, "unit.deploymentState");
  assert(S.computeUnitOodaSeconds({ ...p, deploymentState: "deployed" }) < stat, "unit.deploymentState deployed");
  assertEqual(S.OODA_DEPLOYMENT_MULT.deployed, 0.8);
  assertEqual(S.OODA_DEPLOYMENT_MULT.stationary, 1);
  assertEqual(S.OODA_DEPLOYMENT_MULT.on_the_move, 1.3);
});

test("computeUnitOodaSeconds: fireControl radar_fcs < fcs < manual", () => {
  const p = mkUnit("rf");
  const f = (v) => S.computeUnitOodaSeconds(p, { fireControl: v });
  assert(f("radar_fcs") < f("fcs") && f("fcs") < f("manual"), [f("radar_fcs"), f("fcs"), f("manual")].join(" "));
  assertEqual(f("manual"), S.computeUnitOodaSeconds(p), "manual = default");
  assert(S.computeUnitOodaSeconds({ ...p, fireControl: "radar_fcs" }) < f("manual"), "unit.fireControl");
  assertEqual(S.OODA_FIRE_CONTROL_MULT.radar_fcs, 0.7);
  assertEqual(S.OODA_FIRE_CONTROL_MULT.fcs, 0.85);
  assertEqual(S.OODA_FIRE_CONTROL_MULT.manual, 1);
});

test("computeUnitOodaSeconds: формы подразделения и baseOodaSec", () => {
  const p = S.generatePlatoon({ side: "zsu", seed: 4 });
  const ref = S.computeUnitOodaSeconds(p);
  assertEqual(S.computeUnitOodaSeconds(p.soldiers), ref, "array");
  assertEqual(S.computeUnitOodaSeconds({ members: p.soldiers }), ref, "members");
  const squadsOnly = { squads: p.squads.map((sq) => ({ ...sq, soldiers: p.soldiers.filter((s) => s.squadId === sq.squadId) })) };
  assertEqual(S.computeUnitOodaSeconds(squadsOnly), ref, "squads[].soldiers");
  const bn = S.generateBattalion({ side: "rf", seed: 4 });
  assertEqual(S.collectUnitSoldiers(bn).length, bn.soldiers.length, "battalion collected");
  assert(S.computeUnitOodaSeconds(bn) > 0);
  assertEqual(S.computeUnitOodaSeconds(p, { baseOodaSec: 28 }), Math.round(ref * 2 * 100) / 100, "baseOodaSec scales");
  for (const u of [null, undefined, [], {}, p.soldiers[0]]) { const v = S.computeUnitOodaSeconds(u); assert(Number.isFinite(v) && v > 0, "finite " + J(u)); }
  assertEqual(S.computeUnitOodaSeconds(p), ref, "pure");
});

// ---------- детерминизм ----------

test("Строгий детерминизм по seed: createSoldier / generatePlatoon / generateBattalion", () => {
  for (const side of ["zsu", "rf"]) {
    const a = S.createSoldier({ side, billetId: "rifleman", seed: 77, id: "d" });
    const b = S.createSoldier({ side, billetId: "rifleman", seed: 77, id: "d" });
    assertEqual(J(a), J(b), "createSoldier");
    assertEqual(J(S.generatePlatoon({ side, seed: 77 })), J(S.generatePlatoon({ side, seed: 77 })), "platoon");
    assert(J(S.generatePlatoon({ side, seed: 77 })) !== J(S.generatePlatoon({ side, seed: 78 })), "platoon different seed");
    const x = S.generateBattalion({ side, seed: 2026 });
    const y = S.generateBattalion({ side, seed: 2026 });
    assertEqual(J(x), J(y), "battalion");
    assertEqual(new Set(x.soldiers.map((s) => s.fullName)).size, x.soldiers.length, "unique names");
  }
});

// ---------- статические проверки ----------

test("0 вхождений недетерминированного ГПСЧ и запрещённого сокращения", () => {
  const needle = "Math." + "random(";
  const forbidden = "\u0411\u0420\u041E";
  for (const f of ["src/soldier_model.js", "tests/soldier_model.test.mjs"]) {
    const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert(!txt.includes(needle), f + " nondeterministic rng");
    assert(!txt.includes(forbidden), f + " forbidden abbreviation");
  }
});

let failed = 0;
for (const r of results) {
  console.log("  " + (r.ok ? "PASS" : "FAIL") + "  " + r.name);
  if (!r.ok) { failed++; console.log(r.error.split("\n").slice(0, 6).map((l) => "        " + l).join("\n")); }
}
console.log("\n[soldier_model] Итого: " + (results.length - failed) + "/" + results.length + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);

