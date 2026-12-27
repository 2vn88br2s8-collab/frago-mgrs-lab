import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { suite, test, assert, assertEqual, assertThrows } from "./harness.mjs";
import * as S from "../src/soldier_model.js";
import { createRng } from "../src/rng.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MED = JSON.parse(fs.readFileSync(path.join(ROOT, "data/medical_gear.json"), "utf8"));

function freshPair(seed = 11) {
  const p = S.generatePlatoon({ side: "zsu", seed });
  const medic = p.soldiers.find((s) => s.isPlatoonMedic);
  const patients = p.soldiers.filter((s) => !s.isPlatoonMedic && s.billetId !== "platoon_leader");
  return { p, medic, patients };
}

function itemsSum(kit) {
  return kit.items.reduce((s, i) => s + i.remaining, 0);
}

/** Один пациент с ранением заданной тяжести, помощь action, исход. */
function trial(seed, severity, action) {
  const { medic, patients } = freshPair(seed);
  const patient = patients[0];
  const w = S.inflictWound(patient, { severity, location: severity === "severe" ? "thigh" : "arm" });
  const rng = createRng(seed * 7919 + 17);
  let res = null;
  if (action === "ifak") res = S.applyTcccTreatment({ medicOrSelf: patient, patient, actionId: "ifak", woundId: w.id, rng });
  if (action === "cls") res = S.applyTcccTreatment({ medicOrSelf: medic, patient, actionId: "cls_bag", woundId: w.id, rng });
  if (action === "ifak_cls") {
    S.applyTcccTreatment({ medicOrSelf: patient, patient, actionId: "ifak", woundId: w.id, rng });
    res = patient.statuses.casualtyStatus === "dead" ? null
      : S.applyTcccTreatment({ medicOrSelf: medic, patient, actionId: "cls_bag", woundId: w.id, rng });
  }
  return { patient, wound: w, res, state: S.snapshotMedical(patient) };
}

export function run() {
  suite("soldier");

  for (const side of ["zsu", "rf"]) {
    test(`Взвод ${side}: 30 бойцов, уникальные ФИО и позывные, звания по должности, возраст в диапазоне`, () => {
      const p = S.generatePlatoon({ side, seed: 42 });
      assertEqual(p.soldiers.length, 30);
      assertEqual(new Set(p.soldiers.map((s) => s.fullName)).size, 30, "unique names");
      assertEqual(new Set(p.soldiers.map((s) => s.callsign)).size, 30, "unique callsigns");
      assertEqual(new Set(p.soldiers.map((s) => s.id)).size, 30, "unique ids");
      const ranks = JSON.parse(fs.readFileSync(path.join(ROOT, "data/ranks_roles.json"), "utf8"));
      for (const s of p.soldiers) {
        const v = S.validateBilletRank(side, s.billetId, s.rankId);
        assert(v.ok, `${s.billetId} ${s.rankId}`);
        assertEqual(s.fullName, `${s.surname} ${s.firstName} ${s.patronymic}`);
        const [lo, hi] = ranks.billets[s.billetId].ageRange;
        assert(Number.isInteger(s.age) && s.age >= lo && s.age <= hi, `age ${s.age} for ${s.billetId}`);
        for (const k of ["portrait", "avatar", "photo"]) assert(!(k in s), "no portraits");
        assert(s.physics && s.physics.pose.mgrs.startsWith("36U"), "physics pose");
      }
      const leader = p.soldiers.find((s) => s.billetId === "platoon_leader");
      assert(["lieutenant", "senior_lieutenant"].includes(leader.rankId));
      assert(leader.age >= 23 && leader.age <= 36);
    });
  }

  test("Возраст привязан к должности: рядовые от 19, главный сержант от 26", () => {
    const ranks = JSON.parse(fs.readFileSync(path.join(ROOT, "data/ranks_roles.json"), "utf8"));
    assertEqual(ranks.billets.rifleman.ageRange[0], 19);
    assertEqual(ranks.billets.squad_leader.ageRange[0], 23);
    assertEqual(ranks.billets.platoon_sergeant.ageRange[0], 26);
    let minRifle = 99, maxRifle = 0;
    for (let seed = 1; seed <= 40; seed++) {
      for (const s of S.generatePlatoon({ side: "rf", seed }).soldiers) {
        if (s.billetId === "rifleman") { minRifle = Math.min(minRifle, s.age); maxRifle = Math.max(maxRifle, s.age); }
        if (s.billetId === "platoon_sergeant") assert(s.age >= 26 && s.age <= 45);
      }
    }
    assert(minRifle >= 19 && maxRifle <= 38 && maxRifle - minRifle > 5, `rifle ages ${minRifle}..${maxRifle}`);
  });

  test("Строгая проверка звания по должности: несоответствие отклоняется", () => {
    assert(!S.validateBilletRank("zsu", "rifleman", "captain").ok);
    assert(!S.validateBilletRank("zsu", "platoon_leader", "soldier").ok);
    assert(S.validateBilletRank("zsu", "platoon_leader", "senior_lieutenant").ok);
    assertThrows(() => S.createSoldier({ side: "zsu", billetId: "rifleman", rankId: "captain" }));
    assertThrows(() => S.createSoldier({ side: "rf", billetId: "platoon_leader", rankId: "starshina" }));
    const ok = S.createSoldier({ side: "zsu", billetId: "squad_leader", rankId: "junior_sergeant" });
    assertEqual(ok.rankTitleRu, "младший сержант");
  });

  test("IFAK у каждого бойца с предметами; CLS bag только у боевого медика взвода", () => {
    for (const side of ["zsu", "rf"]) {
      const p = S.generatePlatoon({ side, seed: 5 });
      const medics = p.soldiers.filter((s) => s.equipment.clsBag);
      assertEqual(medics.length, 1, "one platoon medic");
      assertEqual(medics[0].billetId, "platoon_medic");
      for (const s of p.soldiers) {
        const ifak = s.equipment.ifak;
        assert(ifak && ifak.items.length >= 8, "ifak present");
        assertEqual(ifak.items.find((i) => i.itemId === "cat_gen7_tourniquet").remaining, 2);
        assert(ifak.massKg >= 0.65 && ifak.massKg <= 0.8, `ifak mass ${ifak.massKg}`);
        if (!s.isPlatoonMedic) assertEqual(s.equipment.clsBag, null, "no cls for riflemen");
      }
      const bag = medics[0].equipment.clsBag;
      assertEqual(bag.chargesRemaining, 2);
      assertEqual(bag.maxCharges, 2);
      assertEqual(bag.scope, "group");
      assert(bag.massKg >= 4.2 && bag.massKg <= 4.8, `cls mass ${bag.massKg}`);
      assert(medics[0].physics.mass.medicalMassKg > 5, "medic carries IFAK + CLS");
      const rifleman = p.soldiers.find((s) => s.billetId === "rifleman");
      assert(rifleman.physics.mass.medicalMassKg < 1);
    }
  });

  test("Детерминизм: одинаковый seed — байт-в-байт одинаковый снимок; другой seed — другой", () => {
    const a = JSON.stringify(S.generatePlatoon({ side: "zsu", seed: 123 }));
    const b = JSON.stringify(S.generatePlatoon({ side: "zsu", seed: 123 }));
    const c = JSON.stringify(S.generatePlatoon({ side: "zsu", seed: 124 }));
    assertEqual(a, b);
    assert(a !== c);
  });

  test("Расстановка: бойцы разнесены в метрах, позиции в MGRS 1 м", () => {
    const p = S.generatePlatoon({ side: "zsu", seed: 3, anchorMgrs: "36UUB0129709498" });
    const mgrs = p.soldiers.map((s) => s.physics.pose.mgrs);
    assertEqual(new Set(mgrs).size, 30, "distinct positions");
    for (const m of mgrs) assert(/^36U[A-Z]{2}\d{10}$/.test(m), m);
  });

  test("Тактический знак бойца берётся из оружия в руках и пересчитывается при смене", () => {
    const expect = { ak74: "rifle", pkm: "mg", rpg7: "rpg", svd: "sniper", stugna: "atgm", igla: "manpads", mortar82: "mortar" };
    for (const side of ["zsu", "rf"]) {
      const p = S.generatePlatoon({ side, seed: 9 });
      for (const s of p.soldiers) {
        assertEqual(s.mapSymbol.weaponId, s.equipment.primaryWeapon.weaponId, s.id);
        assertEqual(s.mapSymbol.standard, "NATO_APP6_T40");
        assertEqual(s.physics.mapSymbol.weaponId, s.equipment.primaryWeapon.weaponId);
        if (expect[s.equipment.primaryWeapon.weaponId]) assertEqual(s.mapSymbol.symbolKey, expect[s.equipment.primaryWeapon.weaponId]);
      }
      const mg = p.soldiers.find((s) => s.billetId === "machine_gunner");
      assertEqual(mg.mapSymbol.symbolKey, "mg");
      const sn = p.soldiers.find((s) => s.billetId === "sniper");
      assertEqual(sn.mapSymbol.symbolKey, "sniper");
      const gr = p.soldiers.find((s) => s.billetId === "grenadier");
      assertEqual(gr.mapSymbol.symbolKey, "rpg");
    }
    const s = S.createSoldier({ side: "zsu", billetId: "rifleman", seed: 1 });
    const before = s.physics.mass.weaponAmmoMassKg;
    S.setPrimaryWeapon(s, "igla");
    assertEqual(s.mapSymbol.weaponId, "igla");
    assertEqual(s.mapSymbol.symbolKey, "manpads");
    assertEqual(s.physics.mapSymbol.symbolKey, "manpads");
    assert(s.physics.mass.weaponAmmoMassKg !== before);
    S.setPrimaryWeapon(s, "mortar82");
    assertEqual(s.mapSymbol.symbolKey, "mortar");
  });

  test("Шкала тяжести: none / light / moderate / severe (+critical = severe), влияние на боеспособность", () => {
    const s = S.createSoldier({ side: "zsu", billetId: "rifleman", seed: 2 });
    assertEqual(s.statuses.woundLevel, "none");
    assertEqual(s.statuses.combatEffectiveness, 1);
    assertEqual(s.statuses.aidReceived, false);
    assertEqual(s.statuses.aidSources, "none");
    S.inflictWound(s, { severity: "light" });
    assertEqual(s.statuses.woundLevel, "light");
    assert(s.statuses.combatEffectiveness < 1 && s.statuses.evacRequired);
    S.inflictWound(s, { severity: "moderate" });
    assertEqual(s.statuses.woundLevel, "moderate");
    assertEqual(s.statuses.casualtyStatus, "wounded_moderate");
    assert(s.statuses.combatEffectiveness <= 0.4);
    S.inflictWound(s, { severity: "critical" });
    assertEqual(s.statuses.woundLevel, "severe");
    assertEqual(s.statuses.casualtyStatus, "wounded_incapacitated");
    assertEqual(s.statuses.combatEffectiveness, 0);
    assertEqual(s.statuses.wounds[2].severity, "severe");
    assertThrows(() => S.inflictWound(s, { severity: "grave" }));
  });

  test("Тяжёлый + IFAK: шанс выжить выше, чем без помощи, но боец небоеспособен и требует эвакуации", () => {
    let survIfak = 0, survNone = 0;
    const N = 600;
    for (let seed = 1; seed <= N; seed++) {
      const t = trial(seed, "severe", "ifak");
      assert(t.res.ok);
      assert(t.state.casualtyStatus !== "healthy");
      if (t.state.casualtyStatus !== "dead") {
        survIfak++;
        assertEqual(t.state.casualtyStatus, "wounded_incapacitated");
        assertEqual(t.state.combatEffectiveness, 0);
        assertEqual(t.state.canAssistSquad, false);
        assertEqual(t.state.evacRequired, true);
        assertEqual(t.state.aidReceived, true);
        assertEqual(JSON.stringify(t.state.aidSources), JSON.stringify(["ifak"]));
        assert(t.state.deteriorationRatePerHour < MED.outcomes.deteriorationRatePerHour.none.severe);
      }
      // без помощи: контрольный бросок той же вероятностью без лечения не моделируется отдельно,
      // сравниваем заявленные вероятности и частоту
    }
    for (let seed = 1; seed <= N; seed++) {
      const rng = createRng(seed * 7919 + 17);
      if (rng.next() < MED.outcomes.survivalProbability.none.severe) survNone++;
    }
    assert(survIfak > survNone, `survived with IFAK ${survIfak} vs untreated expectation ${survNone}`);
    assert(survIfak < N, "выживание не гарантировано");
    assert(MED.outcomes.survivalProbability.ifak.severe > MED.outcomes.survivalProbability.none.severe);
  });

  test("Лёгкий + IFAK: не здоров; при успехе частично помогает ограниченное время, при неудаче — нет", () => {
    let assist = 0, noAssist = 0;
    const N = 400;
    for (let seed = 1; seed <= N; seed++) {
      const t = trial(seed, "light", "ifak");
      assert(t.res.ok);
      assert(t.state.casualtyStatus !== "healthy", "never healthy");
      if (t.state.casualtyStatus === "dead") continue;
      assertEqual(t.state.woundLevel, "light");
      assertEqual(t.state.evacRequired, true);
      assert(t.state.combatEffectiveness < 1);
      assertEqual(t.state.aidReceived, true);
      if (t.res.outcome === "assist") {
        assist++;
        assertEqual(t.state.canAssistSquad, true);
        assert(t.state.combatEffectiveness >= 0.35 && t.state.combatEffectiveness <= 0.6, `eff ${t.state.combatEffectiveness}`);
        assert(t.state.assistDurationMin >= 20 && t.state.assistDurationMin <= 45);
      } else if (t.res.outcome === "no_assist") {
        noAssist++;
        assertEqual(t.state.canAssistSquad, false);
      }
    }
    assert(assist > 0 && noAssist > 0, `probabilistic: assist ${assist}, no_assist ${noAssist}`);
  });

  test("Среднее ранение + IFAK / CLS: стабилизация и снижение риска, без возвращения в строй", () => {
    for (const action of ["ifak", "cls", "ifak_cls"]) {
      let alive = 0;
      for (let seed = 1; seed <= 200; seed++) {
        const t = trial(seed, "moderate", action);
        if (t.state.casualtyStatus === "dead") continue;
        alive++;
        assertEqual(t.state.woundLevel, "moderate");
        assert(t.state.casualtyStatus !== "healthy");
        assert(t.state.combatEffectiveness <= 0.4, `moderate eff ${t.state.combatEffectiveness}`);
        assertEqual(t.state.canAssistSquad, false);
        assertEqual(t.state.evacRequired, true);
        assertEqual(t.state.aidReceived, true);
      }
      assert(alive > 150, `${action} alive ${alive}`);
    }
    // seed, при котором пациент переживает все варианты помощи (иначе сравнивать нечего)
    let pick = null;
    for (let seed = 1; seed < 100 && pick === null; seed++) {
      const c = ["none", "ifak", "ifak_cls"].map((a) => trial(seed, "moderate", a).state);
      if (c.every((x) => x.casualtyStatus !== "dead")) pick = c;
    }
    assert(pick, "no surviving seed");
    const [m0, m1, m2] = pick;
    assert(m1.survivalProbability > m0.survivalProbability);
    assert(m2.survivalProbability > m1.survivalProbability);
    assert(m1.deteriorationRatePerHour < m0.deteriorationRatePerHour);
    assert(m2.deteriorationRatePerHour < m1.deteriorationRatePerHour);
  });

  test("Тяжёлый + CLS bag медика: стабилизация и выживание выше, чем с одним IFAK; расход предметов CLS", () => {
    let sIfak = 0, sCls = 0;
    const N = 600;
    for (let seed = 1; seed <= N; seed++) {
      if (trial(seed, "severe", "ifak").state.casualtyStatus !== "dead") sIfak++;
      const t = trial(seed, "severe", "cls"); // CLS медика как первая помощь
      if (t.state.casualtyStatus !== "dead") {
        sCls++;
        assertEqual(t.state.casualtyStatus, "wounded_incapacitated");
        assertEqual(t.state.combatEffectiveness, 0);
        assertEqual(t.state.evacRequired, true);
        assertEqual(JSON.stringify(t.state.aidSources), JSON.stringify(["cls_bag"]));
        assert(t.wound.stabilized);
      }
    }
    assert(sCls > sIfak, `CLS ${sCls} > IFAK ${sIfak}`);
    assert(sCls < N, "CLS не гарантирует выживание");
    // IFAK, затем CLS поверх него: выживших не меньше, чем с одним IFAK, стабилизация лучше
    let sBoth = 0;
    for (let seed = 1; seed <= N; seed++) {
      const t = trial(seed, "severe", "ifak_cls");
      if (t.state.casualtyStatus !== "dead") {
        sBoth++;
        assertEqual(t.state.combatEffectiveness, 0);
        assert(t.state.deteriorationRatePerHour < MED.outcomes.deteriorationRatePerHour.ifak.severe);
        assert(t.state.evacuationWindowMin > MED.outcomes.evacuationWindowMin.ifak.severe);
      }
    }
    assert(sBoth >= sIfak, `IFAK+CLS ${sBoth} >= IFAK ${sIfak}`);

    const { medic, patients } = freshPair(21);
    const patient = patients[1];
    const w = S.inflictWound(patient, { severity: "severe", location: "chest", tensionPneumothorax: true });
    const bag = medic.equipment.clsBag;
    const before = itemsSum(bag);
    const massBefore = medic.physics.mass.medicalMassKg;
    const res = S.applyTcccTreatment({ medicOrSelf: medic, patient, actionId: "cls_bag", woundId: w.id, rng: createRng(1) });
    assert(res.ok, JSON.stringify(res));
    assert(itemsSum(bag) < before, "CLS items consumed");
    assert(res.consumedItems.includes("iv_txa_kit"));
    assert(res.consumedItems.includes("needle_14g"), "декомпрессия при напряжённом пневмотораксе");
    assertEqual(w.tensionPneumothorax, false);
    assertEqual(bag.chargesRemaining, 1);
    assert(medic.physics.mass.medicalMassKg < massBefore, "carried mass recalculated");
    assert(patient.statuses.evacuationWindowMin > MED.outcomes.evacuationWindowMin.none.severe);
  });

  test("IFAK расходуется и пересчитывает массу; повторный IFAK по тому же ранению — отказ без расхода", () => {
    const { patients } = freshPair(31);
    const patient = patients[2];
    const w1 = S.inflictWound(patient, { severity: "moderate", location: "arm", bleeding: "massive" });
    const kit = patient.equipment.ifak;
    const before = itemsSum(kit);
    const massBefore = patient.physics.mass.totalMassKg;
    const r1 = S.applyTcccTreatment({ medicOrSelf: patient, patient, actionId: "ifak", woundId: w1.id, rng: createRng(5) });
    assert(r1.ok);
    assert(itemsSum(kit) < before);
    assert(patient.physics.mass.totalMassKg < massBefore);
    assertEqual(w1.ifakApplied, true);
    const afterFirst = itemsSum(kit);
    const r2 = S.applyTcccTreatment({ medicOrSelf: patient, patient, actionId: "ifak", woundId: w1.id, rng: createRng(6) });
    assertEqual(r2.ok, false);
    assertEqual(r2.reason, "already_treated_with_ifak");
    assertEqual(itemsSum(kit), afterFirst, "no consumption on refusal");

    // новое отдельное ранение — IFAK разрешён
    const w2 = S.inflictWound(patient, { severity: "light", location: "arm" });
    assertEqual(w2.ifakApplied, false);
    if (patient.statuses.casualtyStatus !== "dead") {
      const r3 = S.applyTcccTreatment({ medicOrSelf: patient, patient, actionId: "ifak", woundId: w2.id, rng: createRng(7) });
      assert(r3.ok, JSON.stringify(r3));
      assertEqual(w2.ifakApplied, true);
      assert(itemsSum(kit) < afterFirst);
      const r4 = S.applyTcccTreatment({ medicOrSelf: patient, patient, actionId: "ifak", woundId: w2.id, rng: createRng(8) });
      assertEqual(r4.reason, "already_treated_with_ifak");
    }
  });

  test("CLS bag: один раз на ранение, поверх IFAK; повтор — already_treated_with_cls", () => {
    const { medic, patients } = freshPair(41);
    const patient = patients[3];
    const w = S.inflictWound(patient, { severity: "moderate", location: "leg" });
    const rng = createRng(3);
    S.applyTcccTreatment({ medicOrSelf: patient, patient, actionId: "ifak", woundId: w.id, rng });
    if (patient.statuses.casualtyStatus === "dead") return;
    const c1 = S.applyTcccTreatment({ medicOrSelf: medic, patient, actionId: "cls_bag", woundId: w.id, rng });
    assert(c1.ok, JSON.stringify(c1));
    assertEqual(w.clsApplied, true);
    assertEqual(w.ifakApplied, true);
    const charges = medic.equipment.clsBag.chargesRemaining;
    if (patient.statuses.casualtyStatus !== "dead") {
      const c2 = S.applyTcccTreatment({ medicOrSelf: medic, patient, actionId: "cls_bag", woundId: w.id, rng });
      assertEqual(c2.ok, false);
      assertEqual(c2.reason, "already_treated_with_cls");
      assertEqual(medic.equipment.clsBag.chargesRemaining, charges);
    }
    const rifleman = patients[4];
    const wr = S.inflictWound(rifleman, { severity: "light" });
    const bad = S.applyTcccTreatment({ medicOrSelf: rifleman, patient: rifleman, actionId: "cls_bag", woundId: wr.id, rng });
    assertEqual(bad.reason, "provider_has_no_cls_bag");
  });

  test("CLS bag — групповой ресурс на 2 применения: после двух бойцов истощается (cls_bag_depleted)", () => {
    const { medic, patients } = freshPair(51);
    const rng = createRng(9);
    const [a, b, c] = patients;
    const wa = S.inflictWound(a, { severity: "severe", location: "thigh" });
    const wb = S.inflictWound(b, { severity: "moderate", location: "arm" });
    const wc = S.inflictWound(c, { severity: "severe", location: "leg" });
    const r1 = S.applyTcccTreatment({ medicOrSelf: medic, patient: a, actionId: "cls_bag", woundId: wa.id, rng });
    assert(r1.ok, JSON.stringify(r1));
    assertEqual(medic.equipment.clsBag.chargesRemaining, 1);
    const r2 = S.applyTcccTreatment({ medicOrSelf: medic, patient: b, actionId: "cls_bag", woundId: wb.id, rng });
    assert(r2.ok, JSON.stringify(r2));
    assertEqual(medic.equipment.clsBag.chargesRemaining, 0);
    assertEqual(r2.depleted, true);
    const before = itemsSum(medic.equipment.clsBag);
    const r3 = S.applyTcccTreatment({ medicOrSelf: medic, patient: c, actionId: "cls_bag", woundId: wc.id, rng });
    assertEqual(r3.ok, false);
    assertEqual(r3.reason, "cls_bag_depleted");
    assertEqual(itemsSum(medic.equipment.clsBag), before);
    assertEqual(wc.clsApplied, false);
    assertEqual(c.statuses.aidReceived, false);
    const rs = S.resupplyClsBag(medic);
    assertEqual(rs.chargesRemaining, 2);
  });

  test("Вероятностный исход воспроизводим при одинаковом seed; на серии seed есть и успех, и провал", () => {
    const snap = (seed) => JSON.stringify(trial(seed, "severe", "ifak").state) + JSON.stringify(trial(seed, "light", "ifak").res);
    for (const seed of [1, 2, 3, 50, 77]) assertEqual(snap(seed), snap(seed), `seed ${seed}`);
    const severe = new Set();
    const light = new Set();
    const cls = new Set();
    for (let seed = 1; seed <= 300; seed++) {
      severe.add(trial(seed, "severe", "ifak").state.casualtyStatus === "dead" ? "died" : "survived");
      light.add(trial(seed, "light", "ifak").res.outcome);
      cls.add(trial(seed, "severe", "cls").state.casualtyStatus === "dead" ? "died" : "survived");
    }
    assert(severe.has("died") && severe.has("survived"), "severe IFAK both outcomes");
    assert(light.has("assist") && light.has("no_assist"), "light IFAK both outcomes");
    assert(cls.has("survived"), "cls survivors");
    const outcomes = new Set([...severe].map((x) => "s" + x));
    assert(outcomes.size === 2);
  });

  test("Статусы согласованы со словарём лаборатории (шкалы 0–100, moraleState)", () => {
    const s = S.createSoldier({ side: "zsu", billetId: "rifleman", seed: 1 });
    for (const k of ["fatigue", "sleepDeprivation", "cold", "dehydration", "hunger", "stress", "morale", "suppression"]) {
      assert(typeof s.statuses[k] === "number" && s.statuses[k] >= 0 && s.statuses[k] <= 100, k);
    }
    assert(S.MORALE_STATES.includes(s.statuses.moraleState));
    assert(S.CONSCIOUSNESS_STATES.includes(s.statuses.consciousness));
  });

  suite("invariants");

  test("Ни одного недетерминированного вызова случайности в src/ и tests/", () => {
    const needle = "Math." + "random(";
    for (const dir of ["src", "tests"]) {
      for (const f of fs.readdirSync(path.join(ROOT, dir))) {
        const txt = fs.readFileSync(path.join(ROOT, dir, f), "utf8");
        assert(!txt.includes(needle), `${dir}/${f} contains nondeterministic RNG`);
      }
    }
  });

  test("Нет запрещённого трёхбуквенного сокращения района операции", () => {
    const forbidden = "\u0411\u0420\u041E";
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
      if (e.name === ".git" || e.name === "node_modules") return [];
      const p = path.join(d, e.name);
      return e.isDirectory() ? walk(p) : [p];
    });
    for (const f of walk(ROOT)) {
      const txt = fs.readFileSync(f, "utf8");
      assert(!txt.includes(forbidden), `${path.relative(ROOT, f)} contains forbidden abbreviation`);
    }
  });
}
