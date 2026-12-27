// Автономный тест временной модели TCCC (MEDMODEL).
// Запуск: node tests/medmodel_tccc.test.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { suite, test, assert, assertEqual, summarize } from "./harness.mjs";
import * as T from "../src/tccc_timeline.js";
import * as S from "../src/soldier_model.js";
import { createRng } from "../src/rng.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MED = JSON.parse(fs.readFileSync(path.join(ROOT, "data/medical_gear.json"), "utf8"));

function runScenario(seed, severity, care, evacuateAtMin, extra = {}) {
  return T.simulateTimeline({ id: "case", seed, severity, care, evacuateAtMin, ...extra });
}

function survivalRate(severity, care, evacuateAtMin, N = 800, withClsBag = false) {
  let s = 0;
  for (let seed = 1; seed <= N; seed++) {
    const bag = withClsBag ? T.createTimelineClsBag() : null;
    if (runScenario(seed, severity, care, evacuateAtMin, { clsBag: bag }).survived) s++;
  }
  return s / N;
}

export function run() {
  suite("tccc timeline: determinism");

  test("Одинаковый seed даёт идентичную поминутную ленту и исход; разные seed расходятся", () => {
    const care = [{ atMinute: 4, mode: "buddy_aid" }, { atMinute: 12, mode: "cls_bag" }];
    const strip = (r) => JSON.stringify({ t: r.timeline, o: r.outcome, c: r.careResults, e: r.evacuation.survivalRoll, f: r.final }).replace(/casualty_\d+_w/g, "w");
    const variants = new Set();
    for (const seed of [1, 2, 3, 17, 99]) {
      const a = strip(runScenario(seed, "severe", care, 95, { clsBag: T.createTimelineClsBag() }));
      const b = strip(runScenario(seed, "severe", care, 95, { clsBag: T.createTimelineClsBag() }));
      assertEqual(a, b, "seed " + seed);
      variants.add(a);
    }
    assert(variants.size > 1, "разные seed должны давать разные ленты");
    const r = runScenario(5, "moderate", [], 70);
    const minutes = r.timeline.map((s) => s.minute);
    for (let i = 1; i < minutes.length; i++) assert(minutes[i] >= minutes[i - 1], "время монотонно");
    assert(r.timeline.length >= 2 && r.timeline.some((s) => s.minute === 1) && r.timeline.some((s) => s.minute === 2), "лента поминутная");
  });

  suite("tccc timeline: IFAK invariants");

  test("IFAK — 1 раз на 1 конкретное ранение: повтор отклонён без эффекта; новое ранение может получить IFAK", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rng = createRng(seed);
      const c = T.createCasualty({ id: "c" + seed, severity: "moderate", woundId: "w1" });
      const first = T.applyCare(c, { mode: "buddy_aid", woundId: "w1", rng });
      assert(first.ok, JSON.stringify(first));
      const before = JSON.stringify(T.snapshotCasualty(c));
      const events = c.aidEvents.length;
      const again = T.applyCare(c, { mode: "buddy_aid", woundId: "w1", rng });
      assertEqual(again.ok, false);
      assertEqual(again.reason, "already_treated_with_ifak");
      assertEqual(again.consumed, false);
      const selfAgain = T.applyCare(c, { mode: "self_aid", woundId: "w1", rng });
      assertEqual(selfAgain.reason, "already_treated_with_ifak", "самопомощь по уже обработанному ранению тоже отказ");
      assertEqual(c.aidEvents.length, events, "повтор не добавляет эффект");
      assertEqual(JSON.stringify(T.snapshotCasualty(c)), before, "состояние не изменилось");

      const added = T.addWound(c, { severity: "light", woundId: "w2" });
      assert(added.ok);
      if (c.alive) {
        const third = T.applyCare(c, { mode: "buddy_aid", woundId: "w2", rng });
        assert(third.ok, "новое отдельное ранение: " + JSON.stringify(third));
        assertEqual(c.wounds.find((w) => w.id === "w2").ifakApplied, true);
        const fourth = T.applyCare(c, { mode: "buddy_aid", woundId: "w2", rng });
        assertEqual(fourth.reason, "already_treated_with_ifak");
      }
    }
  });

  test("Совместимость с soldier_model: ранения бойца, aidReceived, повторный IFAK по woundId отклонён", () => {
    const p = S.generatePlatoon({ side: "zsu", seed: 7 });
    const soldier = p.soldiers.find((s) => !s.isPlatoonMedic);
    const w = S.inflictWound(soldier, { severity: "moderate", location: "arm" });
    const c = T.createCasualty({ soldier });
    assertEqual(c.wounds[0].id, w.id);
    const rng = createRng(3);
    const r1 = T.applyCare(c, { mode: "buddy_aid", woundId: w.id, rng });
    assert(r1.ok, JSON.stringify(r1));
    assertEqual(soldier.statuses.aidReceived, true);
    assertEqual(w.ifakApplied, true);
    assert(soldier.statuses.casualtyStatus !== "healthy");
    const r2 = T.applyCare(c, { mode: "buddy_aid", woundId: w.id, rng });
    assertEqual(r2.reason, "already_treated_with_ifak");
  });

  suite("tccc timeline: no full healing");

  test("Ни IFAK, ни CLS bag никогда не возвращают раненого в «здоров» (все тяжести, 3 уровня помощи)", () => {
    const modes = [
      [],
      [{ atMinute: 2, mode: "self_aid" }],
      [{ atMinute: 2, mode: "buddy_aid" }],
      [{ atMinute: 5, mode: "cls_bag" }],
      [{ atMinute: 2, mode: "buddy_aid" }, { atMinute: 6, mode: "cls_bag" }],
    ];
    let checked = 0;
    for (const severity of ["light", "moderate", "severe", "critical"]) {
      for (const care of modes) {
        for (let seed = 1; seed <= 150; seed++) {
          const r = runScenario(seed, severity, care, 80, { clsBag: T.createTimelineClsBag() });
          for (const s of r.timeline) {
            checked++;
            assertEqual(s.healthy, false, severity + " healthy");
            assert(s.severity !== "none", "severity none");
            assert(s.casualtyStatus !== "healthy", "status healthy");
            assertEqual(s.combatCapable, false, "combatCapable");
            assert(s.combatEffectiveness < 1, "effectiveness " + s.combatEffectiveness);
            if (s.alive && !s.evacuated) assertEqual(s.evacRequired, true);
          }
          if (r.casualty.soldier) assert(false);
        }
      }
    }
    assert(checked > 10000);
  });

  suite("tccc timeline: light partial assistance");

  test("Лёгкий после IFAK: частичное содействие вероятностно, строго частичное и ограничено по времени", () => {
    let granted = 0, denied = 0, expiredSeen = 0;
    const N = 600;
    for (let seed = 1; seed <= N; seed++) {
      const rng = createRng(seed * 31 + 1);
      const c = T.createCasualty({ severity: "light" });
      T.advanceTo(c, 3, rng);
      const res = T.applyCare(c, { mode: seed % 2 ? "self_aid" : "buddy_aid", rng });
      if (!res.ok || !c.alive) continue;
      const a = c.partialAssist;
      if (!a.granted) {
        denied++;
        assertEqual(T.isPartialAssistActive(c), false);
        continue;
      }
      granted++;
      assert(a.effectiveness > 0 && a.effectiveness <= MED.timeline.partialAssistMaxEffectiveness, "eff " + a.effectiveness);
      assert(a.effectiveness < 1, "строго частичное");
      assert(a.durationMin >= 20 && a.durationMin <= 45, "duration " + a.durationMin);
      const end = a.endMin;
      // во время действия — активно (если ранение не ухудшилось и боец жив)
      let activeDuring = false;
      while (c.minute < end - 1 && c.alive) {
        T.stepMinute(c, rng);
        if (T.worstSeverity(c) !== "light") break;
        if (c.minute < end && T.isPartialAssistActive(c)) {
          activeDuring = true;
          const snap = T.snapshotCasualty(c);
          assert(snap.combatEffectiveness < 1 && snap.combatEffectiveness <= 0.6);
          assertEqual(snap.combatCapable, false);
          assertEqual(snap.healthy, false);
        }
      }
      if (T.worstSeverity(c) === "light" && c.alive) assert(activeDuring, "содействие активно в пределах срока, seed " + seed);
      while (c.minute < end + 1 && c.alive && !c.evacuated) T.stepMinute(c, rng);
      if (c.minute >= end) {
        assertEqual(T.isPartialAssistActive(c), false, "истекло после срока, seed " + seed);
        assertEqual(T.snapshotCasualty(c).partialAssistActive, false);
        expiredSeen++;
      }
    }
    assert(granted > 0 && denied > 0, "вероятностно: granted " + granted + ", denied " + denied);
    const share = granted / (granted + denied);
    assert(share > 0.3 && share < 0.9, "доля содействия " + share);
    assert(expiredSeen > 0, "есть случаи истечения срока");
  });

  test("Без IFAK лёгкий не получает частичного содействия", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const r = runScenario(seed, "light", [], 50);
      for (const s of r.timeline) assertEqual(s.partialAssistActive, false);
    }
  });

  suite("tccc timeline: severe stays incapacitated");

  test("Тяжёлый после IFAK и/или CLS всегда небоеспособный раненый до CASEVAC", () => {
    const plans = [
      [{ atMinute: 3, mode: "buddy_aid" }],
      [{ atMinute: 5, mode: "cls_bag" }],
      [{ atMinute: 3, mode: "buddy_aid" }, { atMinute: 7, mode: "cls_bag" }],
      [{ atMinute: 3, mode: "self_aid" }, { atMinute: 4, mode: "buddy_aid" }, { atMinute: 9, mode: "cls_bag" }],
    ];
    let treatedAlive = 0;
    for (const care of plans) {
      for (let seed = 1; seed <= 300; seed++) {
        const r = runScenario(seed, "severe", care, 75, { clsBag: T.createTimelineClsBag() });
        for (const s of r.timeline) {
          assertEqual(s.combatCapable, false);
          assertEqual(s.partialAssistActive, false, "тяжёлый не получает частичного содействия");
          assertEqual(s.healthy, false);
          if (s.alive && s.severity === "severe") {
            assertEqual(s.combatEffectiveness, 0);
            if (!s.evacuated) assertEqual(s.casualtyStatus, "wounded_incapacitated");
          }
        }
        if (r.casualty.aidEvents.length && r.survived) treatedAlive++;
        if (r.survived) {
          assertEqual(r.final.combatCapable, false);
          assertEqual(r.final.partialAssistActive, false);
        }
      }
    }
    assert(treatedAlive > 100, "есть выжившие тяжёлые после помощи: " + treatedAlive);
  });

  suite("tccc timeline: CLS bag");

  test("CLS bag — строго 2 заряда: третье применение отклоняется без эффекта", () => {
    const bag = T.createTimelineClsBag();
    assertEqual(bag.chargesRemaining, 2);
    const rng = createRng(4);
    const cs = ["a", "b", "c"].map((id) => T.createCasualty({ id, severity: "severe" }));
    const r1 = T.applyCare(cs[0], { mode: "cls_bag", clsBag: bag, rng });
    assert(r1.ok, JSON.stringify(r1));
    assertEqual(bag.chargesRemaining, 1);
    const repeat = T.applyCare(cs[0], { mode: "cls_bag", clsBag: bag, rng });
    assertEqual(repeat.reason, "already_treated_with_cls");
    assertEqual(bag.chargesRemaining, 1, "повтор по тому же ранению не тратит заряд");
    const r2 = T.applyCare(cs[1], { mode: "cls_bag", clsBag: bag, rng });
    assert(r2.ok);
    assertEqual(bag.chargesRemaining, 0);
    assertEqual(r2.depleted, true);
    const before = JSON.stringify(T.snapshotCasualty(cs[2]));
    const r3 = T.applyCare(cs[2], { mode: "cls_bag", clsBag: bag, rng });
    assertEqual(r3.ok, false);
    assertEqual(r3.reason, "cls_bag_depleted");
    assertEqual(r3.consumed, false);
    assertEqual(bag.chargesRemaining, 0);
    assertEqual(JSON.stringify(T.snapshotCasualty(cs[2])), before);
    assertEqual(cs[2].wounds[0].clsApplied, false);
  });

  test("CLS bag медика из soldier_model: заряды списываются в самой сумке, 3-й отказ", () => {
    const p = S.generatePlatoon({ side: "zsu", seed: 5 });
    const medic = p.soldiers.find((s) => s.isPlatoonMedic);
    const bag = T.createTimelineClsBag(medic.equipment.clsBag);
    const rng = createRng(8);
    const res = [];
    for (let i = 0; i < 3; i++) {
      const c = T.createCasualty({ id: "p" + i, severity: "moderate" });
      res.push(T.applyCare(c, { mode: "cls_bag", clsBag: bag, rng, provider: medic }));
    }
    assert(res[0].ok && res[1].ok);
    assertEqual(res[2].reason, "cls_bag_depleted");
    assertEqual(medic.equipment.clsBag.chargesRemaining, 0);
  });

  test("CLS bag статистически повышает выживание относительно только IFAK и отсутствия помощи", () => {
    for (const severity of ["moderate", "severe"]) {
      const none = survivalRate(severity, [], 90);
      const ifak = survivalRate(severity, [{ atMinute: 5, mode: "buddy_aid" }], 90);
      const ifakCls = survivalRate(severity, [{ atMinute: 5, mode: "buddy_aid" }, { atMinute: 12, mode: "cls_bag" }], 90, 800, true);
      assert(ifak > none, severity + " IFAK " + ifak + " > none " + none);
      assert(ifakCls > ifak, severity + " IFAK+CLS " + ifakCls + " > IFAK " + ifak);
      assert(ifakCls < 1, "CLS не гарантирует выживание");
    }
    // группа: 3 тяжёлых, медик тратит 2 заряда CLS
    let gNone = 0, gIfak = 0, gCls = 0;
    const N = 400;
    for (let seed = 1; seed <= N; seed++) {
      const mk = (care) => [0, 1, 2].map((i) => ({ id: "m" + i, severity: "severe", care }));
      gNone += T.simulateGroup({ seed, members: mk([]), evacuateAtMin: 80 }).survivalRate;
      gIfak += T.simulateGroup({ seed, members: mk([{ atMinute: 5, mode: "buddy_aid" }]), evacuateAtMin: 80 }).survivalRate;
      const g = T.simulateGroup({
        seed,
        members: [
          { severity: "severe", care: [{ atMinute: 5, mode: "buddy_aid" }, { atMinute: 10, mode: "cls_bag" }] },
          { severity: "severe", care: [{ atMinute: 5, mode: "buddy_aid" }, { atMinute: 10, mode: "cls_bag" }] },
          { severity: "severe", care: [{ atMinute: 5, mode: "buddy_aid" }, { atMinute: 10, mode: "cls_bag" }] },
        ],
        evacuateAtMin: 80,
      });
      assert(g.clsChargesRemaining >= 0 && g.clsChargesRemaining <= 2);
      const clsAttempts = g.results.flatMap((r) => r.careResults.filter((x) => x.mode === "cls_bag"));
      const clsOk = clsAttempts.filter((x) => x.ok).length;
      assert(clsOk <= 2, "не более 2 применений CLS на сумку: " + clsOk);
      // если оба заряда израсходованы живыми ранеными, следующая попытка отклонена как cls_bag_depleted
      if (clsOk === 2) {
        for (const x of clsAttempts.filter((y) => !y.ok)) assert(["cls_bag_depleted", "casualty_dead"].includes(x.reason), x.reason);
      }
      gCls += g.survivalRate;
    }
    assert(gIfak / N > gNone / N);
    assert(gCls / N > gIfak / N, "группа с CLS " + gCls / N + " > IFAK " + gIfak / N);
  });

  suite("tccc timeline: care levels");

  test("Самопомощь: недоступна при тяжёлом; при среднем хуже взаимопомощи; взаимопомощь работает при тяжёлом", () => {
    for (let seed = 1; seed <= 100; seed++) {
      const c = T.createCasualty({ severity: "severe" });
      const r = T.applyCare(c, { mode: "self_aid", rng: createRng(seed) });
      if (!c.alive) continue;
      assertEqual(r.ok, false);
      assertEqual(r.reason, "self_aid_unavailable_for_severe");
      assertEqual(c.wounds[0].ifakApplied, false);
      assertEqual(c.ifakUsesRemaining, MED.timeline.ifakUsesPerSoldier, "отказ не расходует IFAK");
      const b = T.applyCare(c, { mode: "buddy_aid", rng: createRng(seed) });
      assert(b.ok, "взаимопомощь при тяжёлом: " + JSON.stringify(b));
    }
    const selfMod = survivalRate("moderate", [{ atMinute: 4, mode: "self_aid" }], 60);
    const buddyMod = survivalRate("moderate", [{ atMinute: 4, mode: "buddy_aid" }], 60);
    assert(buddyMod > selfMod, "moderate buddy " + buddyMod + " > self " + selfMod);
    const noneMod = survivalRate("moderate", [], 60);
    assert(selfMod > noneMod, "самопомощь при среднем всё же лучше, чем ничего: " + selfMod + " > " + noneMod);

    // кровопотеря к 40-й минуте: самопомощь при среднем контролирует хуже
    const loss = (mode) => {
      let sum = 0, n = 0;
      for (let seed = 1; seed <= 300; seed++) {
        const r = runScenario(seed, "moderate", [{ atMinute: 2, mode }], 40);
        if (r.casualty.alive || r.casualty.diedAtMin > 40) { sum += r.final.bloodLoss; n++; }
      }
      return sum / n;
    };
    assert(loss("self_aid") > loss("buddy_aid"), "кровопотеря self > buddy");

    const selfSev = survivalRate("severe", [{ atMinute: 4, mode: "self_aid" }], 45);
    const buddySev = survivalRate("severe", [{ atMinute: 4, mode: "buddy_aid" }], 45);
    const noneSev = survivalRate("severe", [], 45);
    assertEqual(selfSev, noneSev, "самопомощь при тяжёлом не даёт эффекта");
    assert(buddySev > selfSev, "severe buddy " + buddySev + " > self " + selfSev);
  });

  suite("tccc timeline: deterioration and golden hour");

  test("Без помощи состояние ухудшается со временем: кровопотеря и шок растут, тяжесть может вырасти, гибель до эвакуации", () => {
    let worsened = 0, diedBefore = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const r = runScenario(seed, "moderate", [], 120);
      const tl = r.timeline;
      for (let i = 1; i < tl.length; i++) assert(tl[i].bloodLoss >= tl[i - 1].bloodLoss - 1e-9, "кровопотеря не убывает");
      if (tl.some((s) => s.event === "worsened")) worsened++;
      if (r.outcome === "died_before_evacuation") diedBefore++;
      const early = tl.find((s) => s.minute === 10);
      const late = tl.find((s) => s.minute === 60);
      if (early && late && late.alive) assert(late.shock >= early.shock, "шок растёт");
    }
    assert(worsened > 30, "ухудшение тяжести без помощи: " + worsened);
    assert(diedBefore > 30, "гибель до эвакуации без помощи: " + diedBefore);
    const untreatedShort = survivalRate("severe", [], 20);
    const untreatedLong = survivalRate("severe", [], 60);
    assert(untreatedShort > untreatedLong, "без помощи дольше ждать — хуже: " + untreatedShort + " vs " + untreatedLong);
  });

  test("Золотой час: CASEVAC в пределах 60 минут даёт заметно большее выживание, чем задержка > 60 минут", () => {
    assertEqual(T.GOLDEN_HOUR_MIN, 60);
    for (const severity of ["light", "moderate", "severe"]) {
      const care = severity === "severe" ? [{ atMinute: 5, mode: "buddy_aid" }] : [];
      const inHour = survivalRate(severity, care, 60);
      const delayed = survivalRate(severity, care, 120);
      assert(inHour > delayed + 0.1, severity + " 60 мин " + inHour + " vs 120 мин " + delayed);
      const r = runScenario(3, severity, care, 60);
      if (r.evacuation.ok) assertEqual(r.evacuation.withinGoldenHour, true);
      const d = runScenario(3, severity, care, 90);
      if (d.evacuation.ok) assertEqual(d.evacuation.withinGoldenHour, false);
    }
    // вероятность эвакуационного выживания монотонно падает после 60-й минуты при фиксированном состоянии
    const c = T.createCasualty({ severity: "moderate" });
    const p50 = T.evacuationSurvivalProbability(c, 50);
    const p60 = T.evacuationSurvivalProbability(c, 60);
    const p90 = T.evacuationSurvivalProbability(c, 90);
    const p150 = T.evacuationSurvivalProbability(c, 150);
    assert(p50 >= p60 && p60 > p90 && p90 > p150, [p50, p60, p90, p150].join(" "));
  });

  test("Помощь замедляет кровопотерю: bloodLoss через 30 минут без помощи выше, чем с buddy IFAK", () => {
    const avg = (care) => {
      let s = 0;
      for (let seed = 1; seed <= 200; seed++) {
        const rng = createRng(seed);
        const c = T.createCasualty({ severity: "severe" });
        if (care) T.applyCare(c, { mode: care, rng });
        for (let m = 0; m < 30 && c.alive; m++) T.stepMinute(c, rng);
        s += c.bloodLoss;
      }
      return s / 200;
    };
    assert(avg(null) > avg("buddy_aid"));
  });

  suite("tccc timeline: static checks");

  test("Нет недетерминированного ГПСЧ и запрещённого сокращения в модуле, данных и этом тесте", () => {
    const needle = "Math." + "random(";
    const forbidden = "\u0411\u0420\u041E";
    for (const f of ["src/tccc_timeline.js", "data/medical_gear.json", "tests/medmodel_tccc.test.mjs"]) {
      const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
      assert(!txt.includes(needle), f + " nondeterministic RNG");
      assert(!txt.includes(forbidden), f + " forbidden abbreviation");
    }
  });

  test("Существующие разделы medical_gear.json сохранены (обратная совместимость)", () => {
    assertEqual(MED.kits.cls_bag.maxCharges, 2);
    assertEqual(MED.kits.cls_bag.chargesRemaining, 2);
    assert(MED.outcomes.survivalProbability.ifak.severe > MED.outcomes.survivalProbability.none.severe);
    assert(MED.timeline && MED.timeline.goldenHourMin === 60);
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  run();
  const { results, passed, failed, total } = summarize();
  let s = "";
  for (const r of results) {
    if (r.suite !== s) { s = r.suite; console.log("\n[" + s + "]"); }
    console.log("  " + (r.ok ? "PASS" : "FAIL") + "  " + r.name);
    if (!r.ok) console.log(r.error.split("\n").slice(0, 6).map((l) => "        " + l).join("\n"));
  }
  console.log("\nИтого: " + passed + "/" + total + " пройдено, " + failed + " провалено");
  process.exit(failed ? 1 : 0);
}
