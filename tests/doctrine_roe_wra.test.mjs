// Автономные тесты Блока 4 — Доктрина, ROE (WCS), WRA, приоритеты целей, единый EMCON.
// Запуск: node tests/doctrine_roe_wra.test.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { suite, test, assert, assertEqual, assertNear, assertThrows, summarize } from "./harness.mjs";
import { createRng } from "../src/rng.js";
import * as D from "../src/doctrine_roe_wra.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_PATH = path.resolve(__dirname, "../src/doctrine_roe_wra.js");

// ---------------------------------------------------------------- 1. Иерархия наследования доктрины
suite("1. Иерархия наследования доктрины (side -> echelon/platoon -> unit)");

test("по умолчанию поля наследуются от DEFAULT_DOCTRINE с sourceLevel = 'default'", () => {
  const side = D.createDoctrineNode({}, "side");
  const platoon = D.createDoctrineNode({}, "platoon");
  const unit = D.createDoctrineNode({}, "unit");
  assertEqual(side.roe, D.INHERITED);
  assertEqual(platoon.roe, D.INHERITED);
  assertEqual(unit.roe, D.INHERITED);

  const resolved = D.resolveEffectiveDoctrine({ side, platoon, unit });
  assertEqual(resolved.effective.roe, "weapons_tight");
  assertEqual(resolved.effective.engage_ambiguous, false);
  assertEqual(resolved.effective.opportunityTargets, "engage");
  assertEqual(resolved.effective.targetingPriority, "default");
  assertEqual(resolved.sourceLevel.roe, "default");
  assertEqual(resolved.sourceLevel.emcon.radio, "default");
  assertEqual(resolved.sourceLevel.wra.atgm.tank.maxSalvoPerTarget, "default");
});

test("наследование и частичные переопределения на уровнях side -> platoon/echelon -> unit", () => {
  const side = D.createDoctrineNode({
    roe: "weapons_free",
    engage_ambiguous: true,
    emcon: { radio: false, radar: true, ew: true },
    wra: { atgm: { tank: { maxSalvoPerTarget: 1 } } },
  }, "side");

  const platoon = D.createDoctrineNode({
    roe: "weapons_tight",
    opportunityTargets: "ignore",
    emcon: { radar: false }, // не должно стирать radio=false и ew=true от side!
  }, "platoon");

  const unit = D.createDoctrineNode({
    targetingPriority: "armor",
    wra: { atgm: { tank: { maxEngageRangeM: 1800 } } }, // не должно стирать maxSalvoPerTarget=1 от side!
  }, "unit");

  const resolved = D.resolveEffectiveDoctrine({ side, platoon, unit });
  assertEqual(resolved.effective.roe, "weapons_tight");
  assertEqual(resolved.sourceLevel.roe, "platoon");

  assertEqual(resolved.effective.engage_ambiguous, true);
  assertEqual(resolved.sourceLevel.engage_ambiguous, "side");

  assertEqual(resolved.effective.opportunityTargets, "ignore");
  assertEqual(resolved.sourceLevel.opportunityTargets, "platoon");

  assertEqual(resolved.effective.targetingPriority, "armor");
  assertEqual(resolved.sourceLevel.targetingPriority, "unit");

  // Глубокое наследование EMCON
  assertEqual(resolved.effective.emcon.radio, false);
  assertEqual(resolved.sourceLevel.emcon.radio, "side");
  assertEqual(resolved.effective.emcon.radar, false);
  assertEqual(resolved.sourceLevel.emcon.radar, "platoon");
  assertEqual(resolved.effective.emcon.ew, true);
  assertEqual(resolved.sourceLevel.emcon.ew, "side");
  assertEqual(resolved.effective.emcon.breakEmconUnderFire, true);
  assertEqual(resolved.sourceLevel.emcon.breakEmconUnderFire, "default");

  // Глубокое наследование WRA
  assertEqual(resolved.effective.wra.atgm.tank.maxSalvoPerTarget, 1);
  assertEqual(resolved.sourceLevel.wra.atgm.tank.maxSalvoPerTarget, "side");
  assertEqual(resolved.effective.wra.atgm.tank.maxEngageRangeM, 1800);
  assertEqual(resolved.sourceLevel.wra.atgm.tank.maxEngageRangeM, "unit");
  assertEqual(resolved.effective.wra.atgm.tank.selfDefenceRangeM, 300);
  assertEqual(resolved.sourceLevel.wra.atgm.tank.selfDefenceRangeM, "default");
  assertEqual(resolved.sourceLevelFlat["wra.atgm.tank.maxEngageRangeM"], "unit");
});

test("echelon alias и setDoctrineOverride / clearDoctrineOverride (иммутабельность)", () => {
  const echelon0 = D.createDoctrineNode({ roe: "weapons_hold" }, "echelon");
  const echelon1 = D.setDoctrineOverride(echelon0, "emcon.radarIntermittent", true);
  const echelon2 = D.setDoctrineOverride(echelon1, "wra.atgm.ifv_apc.maxSalvoPerTarget", 2);

  // Исходный узел не мутирован
  assertEqual(echelon0.emcon.radarIntermittent, undefined);
  assertEqual(echelon1.emcon.radarIntermittent, true);
  assertEqual(echelon2.wra.atgm.ifv_apc.maxSalvoPerTarget, 2);

  const r1 = D.resolveEffectiveDoctrine({ echelon: echelon2 });
  assertEqual(r1.effective.roe, "weapons_hold");
  assertEqual(r1.sourceLevel.roe, "echelon");
  assertEqual(r1.effective.emcon.radarIntermittent, true);
  assertEqual(r1.sourceLevel.emcon.radarIntermittent, "echelon");
  assertEqual(r1.effective.wra.atgm.ifv_apc.maxSalvoPerTarget, 2);

  const cleared = D.clearDoctrineOverride(echelon2, "roe");
  assertEqual(cleared.roe, D.INHERITED);
  const r2 = D.resolveEffectiveDoctrine({ echelon: cleared });
  assertEqual(r2.effective.roe, "weapons_tight");
  assertEqual(r2.sourceLevel.roe, "default");

  assertThrows(() => D.setDoctrineOverride(echelon0, "roe", "invalid_roe"));
  assertThrows(() => D.setDoctrineOverride(echelon0, "unknown_field", 1));
});

// ---------------------------------------------------------------- 2. Три режима ROE (WCS)
suite("2. Режимы ROE (weapons_free / weapons_tight / weapons_hold)");

test("weapons_free: огонь по неопознанным контактам с явным риском дружественного огня, но никогда по подтверждённым своим", () => {
  const doc = D.resolveEffectiveDoctrine({ unit: { roe: "weapons_free" } });

  const friendly = D.canEngageByRoe(doc, { affiliation: "friendly", confirmedFriendly: true });
  assertEqual(friendly.allowed, false);
  assertEqual(friendly.friendlyFireRisk, false);

  const hostile = D.canEngageByRoe(doc, { affiliation: "hostile", confirmedHostile: true });
  assertEqual(hostile.allowed, true);
  assertEqual(hostile.friendlyFireRisk, false);
  assertEqual(hostile.blueOnBlueChance, 0);

  const unknownFow = D.canEngageByRoe(doc, { affiliation: "unknown", ambiguous: true, uncertaintyRadiusM: 180 }, { seed: 42 });
  assertEqual(unknownFow.allowed, true);
  assertEqual(unknownFow.friendlyFireRisk, true);
  assert(unknownFow.blueOnBlueChance > 0 && unknownFow.blueOnBlueChance < 1, "вероятность дружественного огня в (0,1)");
  assert(/дружественного огня/.test(unknownFow.reasonRu), "русское предупреждение о риске дружественного огня");

  // Если скрытый неопознанный контакт на самом деле свой -> friendlyFireOccurred = true
  const blueOnBlue = D.canEngageByRoe(doc, { affiliation: "unknown", trueAffiliation: "friendly" });
  assertEqual(blueOnBlue.allowed, true);
  assertEqual(blueOnBlue.friendlyFireRisk, true);
  assertEqual(blueOnBlue.friendlyFireOccurred, true);
});

test("weapons_tight: огонь только по подтверждённому противнику", () => {
  const doc = D.resolveEffectiveDoctrine({ unit: { roe: "weapons_tight" } });

  assertEqual(D.canEngageByRoe(doc, { affiliation: "hostile" }).allowed, true);
  assertEqual(D.canEngageByRoe(doc, { affiliation: "unknown" }).allowed, false);
  assertEqual(D.canEngageByRoe(doc, { affiliation: "hostile", ambiguous: true }).allowed, false);
  assertEqual(D.canEngageByRoe(doc, { affiliation: "friendly" }).allowed, false);
});

test("weapons_hold: огонь запрещён без прямого приказа, разрешён при directOrder=true", () => {
  const doc = D.resolveEffectiveDoctrine({ unit: { roe: "weapons_hold" } });

  const blocked = D.canEngageByRoe(doc, { affiliation: "hostile" });
  assertEqual(blocked.allowed, false);
  assert(/прямой приказ/.test(blocked.reasonRu));

  const ordered = D.canEngageByRoe(doc, { affiliation: "hostile" }, { directOrder: true });
  assertEqual(ordered.allowed, true);

  // Даже по прямому приказу нельзя стрелять по подтверждённым своим
  const friendlyOrdered = D.canEngageByRoe(doc, { affiliation: "friendly" }, { directOrder: true });
  assertEqual(friendlyOrdered.allowed, false);

  // Непосредственная самооборона при явном разрешении
  const selfDef = D.canEngageByRoe(doc, { affiliation: "hostile" }, { underImmediateAttack: true, allowSelfDefence: true });
  assertEqual(selfDef.allowed, true);
});

// ---------------------------------------------------------------- 3. Engage Ambiguous (артиллерия/миномёты)
suite("3. Engage Ambiguous для артиллерии и миномётов");

test("engage_ambiguous=false бьёт только по подтверждённой цели, true — и по зоне неопределённости", () => {
  const strictDoc = D.resolveEffectiveDoctrine({ unit: { engage_ambiguous: false } });
  const permissiveDoc = D.resolveEffectiveDoctrine({ unit: { engage_ambiguous: true } });

  const confirmedZone = { confirmed: true, ambiguous: false, uncertaintyRadiusM: 25 };
  const ambiguousZone = { confirmed: false, ambiguous: true, uncertaintyRadiusM: 220 };

  assertEqual(D.canFireSupportEngageZone(strictDoc, confirmedZone).allowed, true);
  const blocked = D.canFireSupportEngageZone(strictDoc, ambiguousZone);
  assertEqual(blocked.allowed, false);
  assertEqual(blocked.requiresConfirmation, true);

  const allowed = D.canFireSupportEngageZone(permissiveDoc, ambiguousZone);
  assertEqual(allowed.allowed, true);
  assertEqual(allowed.engageAmbiguous, true);

  // Свои подразделения в опасной близости блокируют удар даже при engage_ambiguous=true
  const dangerClose = D.canFireSupportEngageZone(permissiveDoc, { confirmed: true, friendlyProximityM: 80 });
  assertEqual(dangerClose.allowed, false);
  assertEqual(dangerClose.requiresConfirmation, true);
});

// ---------------------------------------------------------------- 4. Opportunity Targets (попутные цели на марше)
suite("4. Попутные цели на марше (opportunityTargets)");

test("ignore держит маршрут (кроме самообороны), engage вступает в бой при разрешении ROE", () => {
  const ignoreDoc = D.resolveEffectiveDoctrine({ unit: { roe: "weapons_tight", opportunityTargets: "ignore" } });
  const engageDoc = D.resolveEffectiveDoctrine({ unit: { roe: "weapons_tight", opportunityTargets: "engage" } });
  const holdDoc = D.resolveEffectiveDoctrine({ unit: { roe: "weapons_hold", opportunityTargets: "engage" } });

  const unit = { id: "u1", side: "zsu", selfDefenceRangeM: 150 };
  const farEnemy = { affiliation: "hostile", distanceM: 600 };
  const closeEnemy = { affiliation: "hostile", distanceM: 120 };

  const rIgnoreFar = D.shouldEngageOpportunityTarget(ignoreDoc, unit, farEnemy);
  assertEqual(rIgnoreFar.shouldEngage, false);
  assertEqual(rIgnoreFar.selfDefenceOverride, false);

  const rIgnoreClose = D.shouldEngageOpportunityTarget(ignoreDoc, unit, closeEnemy);
  assertEqual(rIgnoreClose.shouldEngage, true);
  assertEqual(rIgnoreClose.selfDefenceOverride, true);

  const rEngageFar = D.shouldEngageOpportunityTarget(engageDoc, unit, farEnemy);
  assertEqual(rEngageFar.shouldEngage, true);
  assertEqual(rEngageFar.selfDefenceOverride, false);

  // ROE weapons_hold всё равно блокирует вступление в бой
  const rHold = D.shouldEngageOpportunityTarget(holdDoc, unit, farEnemy);
  assertEqual(rHold.shouldEngage, false);
});

// ---------------------------------------------------------------- 5. Компактный наземный WRA
suite("5. Компактный наземный WRA");

test("матрица ПТУР/РПГ по 5 классам целей, лимит залпа на 1 цель и кастомная дальность", () => {
  const doc = D.resolveEffectiveDoctrine({});
  assertEqual(D.TARGET_CLASS_LIST.length, 5);

  // ПТУР по БМП: разрешено, но не сливать 3 ракеты в 1 БМП -> лимит 1
  const atgmBmp = D.evaluateWra(doc, "atgm", "ifv_apc", 1500, { requestedSalvo: 3, ammoAvailable: 4 });
  assertEqual(atgmBmp.allowed, true);
  assertEqual(atgmBmp.maxSalvoPerTarget, 1);
  assertEqual(atgmBmp.recommendedSalvo, 1);
  assertEqual(atgmBmp.salvoCapped, true);

  // ПТУР по танку: до 2 ракет
  const atgmTank = D.evaluateWra(doc, "atgm", "tank", 2000, { requestedSalvo: 3, ammoAvailable: 4 });
  assertEqual(atgmTank.allowed, true);
  assertEqual(atgmTank.recommendedSalvo, 2);
  assertEqual(atgmTank.salvoCapped, true);

  // ПТУР по автотехнике и пехоте в укрытии на средней дистанции запрещён WRA
  assertEqual(D.evaluateWra(doc, "atgm", "truck_soft", 900).allowed, false);
  assertEqual(D.evaluateWra(doc, "atgm", "infantry_cover", 600).allowed, false);

  // ПТУР по РЛС/ПТРК разрешён
  assertEqual(D.evaluateWra(doc, "atgm", "radar_atgm", 1800).allowed, true);

  // РПГ по автотехнике и пехоте в укрытии разрешён в пределах дальности
  assertEqual(D.evaluateWra(doc, "rpg", "truck_soft", 250).allowed, true);
  assertEqual(D.evaluateWra(doc, "rpg", "infantry_cover", 200).allowed, true);

  // Превышение кастомной дальности открытия огня WRA
  const customRangeDoc = D.resolveEffectiveDoctrine({
    unit: { wra: { atgm: { tank: { maxEngageRangeM: 1200 } } } },
  });
  const tooFar = D.evaluateWra(customRangeDoc, "atgm", "tank", 1500);
  assertEqual(tooFar.allowed, false);
  assertEqual(tooFar.effectiveMaxRangeM, 1200);
});

test("дистанция самообороны selfDefenceRangeM перекрывает запрет WRA", () => {
  const doc = D.resolveEffectiveDoctrine({});

  // ПТУР по пехоте в укрытии запрещён на 500 м, но на 120 м (<= 150 м) разрешён в порядке самообороны
  const blocked = D.evaluateWra(doc, "atgm", "infantry_cover", 500);
  assertEqual(blocked.allowed, false);
  assertEqual(blocked.selfDefenceOverride, false);

  const selfDef = D.evaluateWra(doc, "atgm", "infantry_cover", 120, { requestedSalvo: 2, ammoAvailable: 3 });
  assertEqual(selfDef.allowed, true);
  assertEqual(selfDef.selfDefenceOverride, true);
  assertEqual(selfDef.recommendedSalvo, 1);
  assert(/Самооборона WRA/.test(selfDef.reasonRu));

  // При пустом БК даже самооборона не может выстрелить
  const noAmmo = D.evaluateWra(doc, "atgm", "infantry_cover", 100, { ammoAvailable: 0 });
  assertEqual(noAmmo.allowed, false);
  assertEqual(noAmmo.recommendedSalvo, 0);
});

// ---------------------------------------------------------------- 6. Пресеты приоритетов целей
suite("6. 4 пресета приоритетов целей (default / armor / atgm_radar / infantry)");

test("каждый пресет поднимает в топ свой приоритетный класс целей", () => {
  assertEqual(D.TARGETING_PRIORITY_PRESET_LIST.length, 4);
  const targets = [
    { id: "t_tank", targetClass: "tank", distanceM: 900 },
    { id: "t_radar", targetClass: "radar_atgm", distanceM: 900, isEmitting: true },
    { id: "t_inf", targetClass: "infantry_cover", distanceM: 900 },
    { id: "t_truck", targetClass: "truck_soft", distanceM: 900 },
  ];

  const rankArmor = D.rankTargetsByPriority({ targetingPriority: "armor" }, targets);
  assertEqual(rankArmor[0].target.id, "t_tank");
  assertEqual(rankArmor[0].presetLabelRu, "Броня");

  const rankRadar = D.rankTargetsByPriority({ targetingPriority: "atgm_radar" }, targets);
  assertEqual(rankRadar[0].target.id, "t_radar");
  assertEqual(rankRadar[0].presetLabelRu, "ПТРК и РЛС");

  const rankInf = D.rankTargetsByPriority({ targetingPriority: "infantry" }, targets);
  assertEqual(rankInf[0].target.id, "t_inf");
  assertEqual(rankInf[0].presetLabelRu, "Пехота");

  const rankDef = D.rankTargetsByPriority({ targetingPriority: "default" }, targets);
  assertEqual(rankDef[0].presetLabelRu, "По умолчанию");
  assert(rankDef[0].score >= rankDef[1].score && rankDef[1].score >= rankDef[2].score);
});

// ---------------------------------------------------------------- 7. Единый EMCON
suite("7. Единый EMCON (тумблеры, мерцание РЛС, авто-снятие под огнём)");

test("раздельные тумблеры radio / radar / ew и полное радиомолчание", () => {
  const silentDoc = D.resolveEffectiveDoctrine({
    unit: { emcon: { radio: false, radar: false, ew: false } },
  });
  const s = D.evaluateEmcon(silentDoc, { turn: 1 });
  assertEqual(s.radioActive, false);
  assertEqual(s.radarActive, false);
  assertEqual(s.ewActive, false);
  assertEqual(s.emconSilent, true);
  assertEqual(s.rtrDetectabilityFactor, 0);
  assertEqual(s.emissionProfile, "silent");

  const ewOnly = D.evaluateEmcon({ emcon: { radio: false, radar: false, ew: true } }, { turn: 1 });
  assertEqual(ewOnly.ewActive, true);
  assertEqual(ewOnly.radioActive, false);
  assertEqual(ewOnly.radarActive, false);
  assert(ewOnly.rtrDetectabilityFactor > 0);
});

test("прерывистый режим «мерцания» РЛС детерминированно чередует импульсы и паузы по ходам", () => {
  const doc = D.resolveEffectiveDoctrine({
    unit: {
      emcon: {
        radio: false,
        radar: true,
        ew: false,
        radarIntermittent: true,
        intermittentPeriodTurns: 3,
        intermittentDutyOnTurns: 1,
        intermittentPhaseOffsetTurns: 0,
      },
    },
  });

  const pattern = [1, 2, 3, 4, 5, 6].map((turn) => D.evaluateEmcon(doc, { turn }).radarActive);
  assertEqual(JSON.stringify(pattern), JSON.stringify([true, false, false, true, false, false]));

  const onTurn = D.evaluateEmcon(doc, { turn: 1 });
  const offTurn = D.evaluateEmcon(doc, { turn: 2 });
  assertEqual(onTurn.radarMode, "intermittent_on");
  assertEqual(offTurn.radarMode, "intermittent_off");
  assert(onTurn.rtrDetectabilityFactor > offTurn.rtrDetectabilityFactor);
  assertNear(onTurn.intermittentDutyRatio, 0.33, 0.01);
});

test("авто-снятие EMCON под огнём (breakEmconUnderFire=true) включает радио и РЛС с русской причиной", () => {
  const doc = D.resolveEffectiveDoctrine({
    unit: {
      emcon: {
        radio: false,
        radar: false,
        ew: false,
        breakEmconUnderFire: true,
      },
    },
  });

  const calm = D.evaluateEmcon(doc, { turn: 2, underFire: false });
  assertEqual(calm.emconSilent, true);
  assertEqual(calm.emconBroken, false);

  const underFire = D.evaluateEmcon(doc, { turn: 2, underFire: true });
  assertEqual(underFire.emconBroken, true);
  assertEqual(underFire.radioActive, true);
  assertEqual(underFire.radarActive, true);
  assertEqual(underFire.radarMode, "emergency_on");
  assert(/Авто-снятие EMCON под огнём/.test(underFire.emconBrokenReasonRu));
  assert(/Авто-снятие EMCON под огнём/.test(underFire.reasonRu));

  // При breakEmconUnderFire=false радиомолчание сохраняется даже под огнём
  const strictEmcon = D.resolveEffectiveDoctrine({
    unit: { emcon: { radio: false, radar: false, ew: false, breakEmconUnderFire: false } },
  });
  const stillSilent = D.evaluateEmcon(strictEmcon, { turn: 2, underFire: true });
  assertEqual(stillSilent.emconBroken, false);
  assertEqual(stillSilent.radioActive, false);
  assertEqual(stillSilent.radarActive, false);
});

// ---------------------------------------------------------------- 8. JSON round-trip, детерминизм и инварианты
suite("8. JSON round-trip, детерминизм и чистота модуля");

test("JSON round-trip через serializeDoctrine/deserializeDoctrine и JSON.stringify сохраняет иерархию", () => {
  const hierarchy = {
    side: D.createDoctrineNode({ roe: "weapons_free", engage_ambiguous: true }, "side"),
    platoon: D.createDoctrineNode({ opportunityTargets: "ignore", emcon: { radarIntermittent: true } }, "platoon"),
    unit: D.createDoctrineNode({ targetingPriority: "atgm_radar", wra: { atgm: { ifv_apc: { maxSalvoPerTarget: 2 } } } }, "unit"),
  };
  const before = D.resolveEffectiveDoctrine(hierarchy);
  const json = D.serializeDoctrine(hierarchy);
  const restored = D.deserializeDoctrine(json);
  const after = D.resolveEffectiveDoctrine(restored);
  assertEqual(JSON.stringify(after), JSON.stringify(before));

  // Прямой JSON round-trip результата resolveEffectiveDoctrine
  const directRoundTrip = JSON.parse(JSON.stringify(before));
  assertEqual(JSON.stringify(directRoundTrip), JSON.stringify(before));
});

test("100% детерминизм при одинаковом seed src/rng.js", () => {
  const doc = D.resolveEffectiveDoctrine({ unit: { roe: "weapons_free" } });
  const contact = { affiliation: "unknown", ambiguous: true, uncertaintyRadiusM: 150 };

  const rngA = createRng(777);
  const rngB = createRng(777);
  const seqA = [];
  const seqB = [];
  for (let i = 0; i < 20; i++) {
    seqA.push(D.canEngageByRoe(doc, contact, { rng: rngA }).friendlyFireOccurred);
    seqB.push(D.canEngageByRoe(doc, contact, { rng: rngB }).friendlyFireOccurred);
  }
  assertEqual(JSON.stringify(seqA), JSON.stringify(seqB));
});

test("исходник модуля не содержит Math.random, DOM-ссылок и запрещённой аббревиатуры", () => {
  const src = fs.readFileSync(SRC_PATH, "utf8");
  assert(!new RegExp(["Math", "random"].join("\\.") + "\\s*\\(").test(src), "запрещён недетерминированный ГПСЧ");
  assert(!new RegExp("\\b(" + ["win" + "dow", "doc" + "ument"].join("|") + ")\\b").test(src), "запрещены DOM-ссылки");
  const forbidden = new RegExp("\\b" + String.fromCharCode(65, 79, 82) + "\\b");
  assert(!forbidden.test(src), "запрещена 3-буквенная аббревиатура — использовать AO");
});

const s = summarize();
console.log(`[doctrine_roe_wra] ${s.passed}/${s.total} PASS, ${s.failed} FAIL`);
if (s.failed > 0) {
  for (const r of s.results.filter((x) => !x.ok)) {
    console.error(`FAIL [${r.suite}] ${r.name}: ${r.error}`);
  }
  process.exit(1);
}
