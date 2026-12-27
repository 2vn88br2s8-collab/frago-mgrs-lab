// Блок 5 — тесты: оружие, баллистика, БЧ, взрыватели, покомпонентные повреждения техники.
// Запуск: node tests/vehicle_damage_ballistics.test.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { suite, test, assert, assertEqual, assertNear, summarize } from "./harness.mjs";
import { createRng } from "../src/rng.js";
import { computeSoldierTraining } from "../src/soldier_model.js";
import * as B from "../src/vehicle_damage_ballistics.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const J = (v) => JSON.stringify(v);
const roundTrip = (v) => JSON.parse(JSON.stringify(v));

// ---------- 1. Покомпонентные повреждения ----------
suite("1. Покомпонентные повреждения и mission kill");

test("createVehicleDamageState: узлы, корпус, пожар, защита, JSON round-trip", () => {
  const s = B.createVehicleDamageState({ id: "v1", name: "БМП-2", armorMm: 18, smokeLaunchers: 6, koep: true, hardKillAps: { installed: true, ammo: 3 } });
  for (const k of ["optics", "weapons", "mobility", "comms"]) {
    assertEqual(s.components[k].hp, 100, k);
    assertEqual(s.components[k].status, "ok", k);
  }
  assertEqual(s.hullHp, 100);
  assertEqual(s.destroyed, false);
  assertEqual(s.missionKill, false);
  assertEqual(J(s.missionKillReasons), "[]");
  assertEqual(J(s.fire), J({ active: false, intensity: 0, turnsBurning: 0 }));
  assertEqual(s.defense.smokeLaunchers.charges, 6);
  assertEqual(s.defense.koep.installed, true);
  assertEqual(s.defense.hardKillAps.installed, true);
  assertEqual(s.defense.hardKillAps.ammo, 3);
  assertEqual(J(roundTrip(s)), J(s));
});

test("статусы узлов: ok → damaged → destroyed по hp", () => {
  assertEqual(B.componentStatusFromHp(100), "ok");
  assertEqual(B.componentStatusFromHp(61), "ok");
  assertEqual(B.componentStatusFromHp(60), "damaged");
  assertEqual(B.componentStatusFromHp(1), "damaged");
  assertEqual(B.componentStatusFromHp(0), "destroyed");
  const s = B.createVehicleDamageState({ components: { optics: 50, weapons: 0, mobility: 80, comms: "damaged" } });
  assertEqual(s.components.optics.status, "damaged");
  assertEqual(s.components.weapons.status, "destroyed");
  assertEqual(s.components.mobility.status, "ok");
  assertEqual(s.components.comms.status, "damaged");
});

test("узлы деградируют независимо при повторных попаданиях", () => {
  let s = B.createVehicleDamageState({ name: "БТР", armorMm: 10 });
  const seen = { optics: new Set(), weapons: new Set(), mobility: new Set(), comms: new Set() };
  for (let i = 0; i < 6; i++) {
    const r = B.applyVehicleHit(s, { warheadType: "superfrag", distanceM: 6 }, { seed: 100 + i });
    s = r.state;
    for (const k of Object.keys(seen)) seen[k].add(s.components[k].status);
    assertEqual(r.hullPenetrated, false, "без пробития");
  }
  assert(seen.optics.has("damaged") || seen.optics.has("destroyed"), "оптика деградирует");
  assertEqual(s.components.optics.status, "destroyed", "оптика уничтожена после серии разрывов");
  assert(s.components.weapons.hp > s.components.optics.hp, "вооружение страдает меньше оптики");
  assertEqual(s.hullHp, 100, "корпус цел");
});

test("mission kill: правила и причины", () => {
  const w = B.createVehicleDamageState({ weapons: 0 });
  assertEqual(w.missionKill, true);
  assert(w.missionKillReasons.includes("weapons_destroyed"));
  const o = B.createVehicleDamageState({ optics: 0 });
  assert(o.missionKillReasons.includes("optics_destroyed"));
  const m = B.createVehicleDamageState({ mobility: 0 });
  assert(m.missionKillReasons.includes("mobility_destroyed"));
  const mc = B.createVehicleDamageState({ mobility: 40, comms: 30 });
  assert(mc.missionKillReasons.includes("mobility_impaired_with_comms_or_weapons"));
  const mOnly = B.createVehicleDamageState({ mobility: 40 });
  assertEqual(mOnly.missionKill, false, "одна повреждённая ходовая — ещё не mission kill");
  const cOnly = B.createVehicleDamageState({ comms: 0 });
  assertEqual(cOnly.missionKill, false, "одна уничтоженная связь — ещё не mission kill");
  const h = B.createVehicleDamageState({ hullHp: 0 });
  assertEqual(h.destroyed, true);
  assert(h.missionKillReasons.includes("hull_destroyed"));
});

test("осколочный/кассетный разрыв рядом ослепляет, лишает связи и обездвиживает без пробития брони", () => {
  for (const wt of ["cluster", "superfrag", "HE"]) {
    let s = B.createVehicleDamageState({ name: "Танк", armorMm: 80 });
    let anyPen = false;
    for (let i = 0; i < 4; i++) {
      const r = B.applyVehicleHit(s, { warheadType: wt, distanceM: 4, fuzeType: "contact" }, { seed: 7 + i });
      if (r.hullPenetrated) anyPen = true;
      s = r.state;
    }
    assertEqual(anyPen, false, wt + ": hullPenetrated === false");
    assertEqual(s.hullHp, 100, wt + ": корпус не повреждён");
    const ext = [s.components.optics, s.components.comms, s.components.mobility];
    assert(ext.some((c) => c.status !== "ok"), wt + ": внешние узлы повреждены " + J(s.components));
  }
  // Один близкий разрыв суперосколочной БЧ выводит оптику и связь.
  const r = B.applyVehicleHit(B.createVehicleDamageState({ armorMm: 30 }), { warheadType: "superfrag", distanceM: 3 }, { seed: 1 });
  assertEqual(r.hullPenetrated, false);
  assert(r.state.components.optics.status !== "ok");
  assert(r.state.components.comms.status !== "ok");
  assert(r.logEntries.some((l) => l.includes("броня корпуса не пробита")));
});

test("HEAT прямое попадание пробивает броню и повреждает корпус", () => {
  const r = B.applyVehicleHit(B.createVehicleDamageState({ armorMm: 60 }), { warheadType: "HEAT", directHit: true, distanceM: 0 }, { seed: 2 });
  assertEqual(r.hullPenetrated, true);
  assert(r.state.hullHp < 100);
  const miss = B.applyVehicleHit(B.createVehicleDamageState({ armorMm: 60 }), { warheadType: "HEAT", distanceM: 6 }, { seed: 2 });
  assertEqual(miss.hullPenetrated, false);
  assertEqual(miss.state.hullHp, 100);
  assertEqual(miss.state.components.weapons.hp, 100);
});

test("applyVehicleHit не мутирует входное состояние", () => {
  const s = B.createVehicleDamageState({});
  const before = J(s);
  B.applyVehicleHit(s, { warheadType: "cluster", distanceM: 2 }, { seed: 1 });
  assertEqual(J(s), before);
});

// ---------- 2. Взрыватели ----------
suite("2. Взрыватели");

test("FUZE_TYPES: метаданные на русском", () => {
  for (const k of ["contact", "airburst", "delayed", "proximity"]) {
    assert(B.FUZE_TYPES[k], k);
    assert(typeof B.FUZE_TYPES[k].label === "string" && /[а-яё]/i.test(B.FUZE_TYPES[k].label), k + " label");
    assert(Array.isArray(B.FUZE_TYPES[k].weaponClasses));
  }
});

test("airburst >> contact против пехоты в открытых окопах", () => {
  for (const cover of ["standing_trench", "hasty"]) {
    const c = B.evaluateFuzeEffect("contact", { targetCover: cover });
    const a = B.evaluateFuzeEffect("airburst", { targetCover: cover });
    assert(a.effectMultiplier >= 2 * c.effectMultiplier, cover + ": " + a.effectMultiplier + " vs " + c.effectMultiplier);
    const wc = B.evaluateWarheadImpact("HE", { distanceM: 5, targetCover: cover, fuzeType: "contact" });
    const wa = B.evaluateWarheadImpact("HE", { distanceM: 5, targetCover: cover, fuzeType: "airburst" });
    assert(wa.effectiveDamage > wc.effectiveDamage * 1.8, cover + " damage");
  }
  const aOver = B.evaluateFuzeEffect("airburst", { targetCover: "overhead_cover" });
  assert(aOver.effectMultiplier < 0.5, "воздушный слаб против перекрытий");
});

test("delayed >> contact/airburst против перекрытий и зданий", () => {
  for (const cover of ["overhead_cover", "dugout", "bunker", "building", "reinforced_building"]) {
    const d = B.evaluateFuzeEffect("delayed", { targetCover: cover }).effectMultiplier;
    const c = B.evaluateFuzeEffect("contact", { targetCover: cover }).effectMultiplier;
    const a = B.evaluateFuzeEffect("airburst", { targetCover: cover }).effectMultiplier;
    assert(d > c * 1.8 && d > a * 1.8, cover + ": delayed " + d + " contact " + c + " airburst " + a);
  }
  const dOpen = B.evaluateFuzeEffect("delayed", { targetCover: "open" });
  assert(dOpen.radiusMultiplier < 1, "на открытом грунте радиус уменьшен");
});

test("proximity: все 5 градаций сферы в зависимости от калибра и скорости БпЛА", () => {
  const tiers = new Set();
  for (const cal of [20, 23, 30, 35, 40, 57]) {
    for (const v of [10, 25, 45, 90, 200, 300]) {
      const e = B.evaluateFuzeEffect("proximity", { caliberMm: cal, targetSpeedMps: v });
      assert(e.sphereTier >= 1 && e.sphereTier <= 5);
      assert(e.proximity.lethalRadiusM > 0);
      assert(/[а-яё]/i.test(e.proximity.sphereLabel));
      tiers.add(e.sphereTier);
    }
  }
  assertEqual(tiers.size, 5, "все 5 градаций достижимы: " + [...tiers].join(","));
  const slowBig = B.computeProximitySphere(57, 15).sphereTier;
  const fastSmall = B.computeProximitySphere(23, 250).sphereTier;
  assertEqual(slowBig, 5);
  assertEqual(fastSmall, 1);
  assert(B.computeProximitySphere(40, 20).sphereTier > B.computeProximitySphere(40, 200).sphereTier, "медленная цель — выше градация");
  assert(B.computeProximitySphere(57, 60).sphereTier >= B.computeProximitySphere(23, 60).sphereTier, "больший калибр — не ниже градация");
  const radii = B.PROXIMITY_SPHERE_TIERS.map((t) => t.lethalRadiusM);
  for (let i = 1; i < radii.length; i++) assert(radii[i] > radii[i - 1], "радиусы растут");
});

// ---------- 3. Боевые части ----------
suite("3. Боевые части");

test("WARHEAD_TYPES: все типы с русскими названиями", () => {
  for (const k of ["HE", "HEAT", "AP", "FAE", "cluster", "superfrag", "incendiary"]) {
    assert(B.WARHEAD_TYPES[k], k);
    assert(/[а-яё]/i.test(B.WARHEAD_TYPES[k].label), k);
  }
});

test("структура результата evaluateWarheadImpact", () => {
  const r = B.evaluateWarheadImpact("HE", { distanceM: 3 });
  for (const k of ["warheadType", "effectiveDamage", "hullPenetrationMm", "penetrated", "componentDamage", "fireChance", "suppressionDelta", "overpressureKpa", "effectiveRadiusM", "weatherModifier", "fuzeEffect", "logEntries"]) {
    assert(k in r, "поле " + k);
  }
  for (const k of ["optics", "weapons", "mobility", "comms"]) assert(typeof r.componentDamage[k] === "number");
  assert(r.logEntries.every((l) => typeof l === "string"));
});

test("HE: резкий пик в эпицентре и быстрое падение", () => {
  const p0 = B.evaluateWarheadImpact("HE", { distanceM: 0, directHit: true }).overpressureKpa;
  const p5 = B.evaluateWarheadImpact("HE", { distanceM: 5 }).overpressureKpa;
  const p10 = B.evaluateWarheadImpact("HE", { distanceM: 10 }).overpressureKpa;
  const p20 = B.evaluateWarheadImpact("HE", { distanceM: 20 }).overpressureKpa;
  assert(p0 > p5 * 4, "пик " + p0 + " vs " + p5);
  assert(p5 > p10 && p10 > p20, "монотонное падение");
  const f5 = B.evaluateWarheadImpact("FAE", { distanceM: 5 }).overpressureKpa;
  const f0 = B.evaluateWarheadImpact("FAE", { distanceM: 0 }).overpressureKpa;
  assert(p5 / p0 < f5 / f0, "HE падает быстрее термобарической БЧ");
});

test("HEAT/AP: сильны при прямом попадании, почти бесполезны при промахе", () => {
  for (const wt of ["HEAT", "AP"]) {
    const hit = B.evaluateWarheadImpact(wt, { distanceM: 0, directHit: true, targetArmorMm: 50 });
    const near = B.evaluateWarheadImpact(wt, { distanceM: 1.2, targetArmorMm: 50 });
    const miss = B.evaluateWarheadImpact(wt, { distanceM: 4, targetArmorMm: 50 });
    assertEqual(hit.penetrated, true, wt);
    assert(hit.effectiveDamage > 50, wt + " direct");
    assert(near.effectiveDamage < hit.effectiveDamage * 0.1, wt + " near miss");
    assertEqual(miss.effectiveDamage, 0, wt + " miss");
    assertEqual(miss.penetrated, false);
  }
});

test("FAE: ровное давление по облаку, риск пожара, деградация в heavy_rain/storm", () => {
  const vals = [0, 3, 6, 9, 12, 15].map((d) => B.evaluateWarheadImpact("FAE", { distanceM: d }).overpressureKpa);
  const mn = Math.min(...vals);
  const mx = Math.max(...vals);
  assert(mn / mx > 0.8, "плато: " + vals.join(","));
  const he = [0, 15].map((d) => B.evaluateWarheadImpact("HE", { distanceM: d }).overpressureKpa);
  assert(he[1] / he[0] < 0.2, "HE не плато");
  const dry = B.evaluateWarheadImpact("FAE", { distanceM: 5, weather: "clear" });
  const rain = B.evaluateWarheadImpact("FAE", { distanceM: 5, weather: "heavy_rain" });
  const storm = B.evaluateWarheadImpact("FAE", { distanceM: 5, weather: "storm" });
  assert(dry.fireChance > 0.4, "высокий риск пожара");
  assert(rain.overpressureKpa < dry.overpressureKpa * 0.75, "heavy_rain снижает давление");
  assert(storm.overpressureKpa <= rain.overpressureKpa, "storm не лучше heavy_rain");
  assert(rain.fireChance < dry.fireChance && storm.fireChance < dry.fireChance, "дождь снижает поджог");
  assert(rain.weatherModifier < 1);
});

test("cluster/superfrag: широкое накрытие и повышенный урон оптике/связи", () => {
  const he = B.evaluateWarheadImpact("HE", { distanceM: 25 });
  for (const wt of ["cluster", "superfrag"]) {
    const r = B.evaluateWarheadImpact(wt, { distanceM: 25 });
    assert(r.effectiveRadiusM > B.evaluateWarheadImpact("HE", {}).effectiveRadiusM, wt + " радиус");
    assert(r.effectiveDamage > he.effectiveDamage, wt + " накрытие на 25 м");
    assert(r.componentDamage.optics > r.componentDamage.weapons * 1.5, wt + " оптика");
    assert(r.componentDamage.comms > r.componentDamage.weapons * 1.5, wt + " связь");
    assertEqual(B.evaluateWarheadImpact(wt, { distanceM: 0, directHit: true, targetArmorMm: 60 }).penetrated, false, wt + " не пробивает тяжёлую броню");
  }
});

test("incendiary: высокий поджог и подавление", () => {
  const inc = B.evaluateWarheadImpact("incendiary", { distanceM: 2 });
  const he = B.evaluateWarheadImpact("HE", { distanceM: 2 });
  assert(inc.fireChance > 0.6 && inc.fireChance > he.fireChance * 2, "поджог");
  assert(inc.suppressionDelta > he.suppressionDelta, "подавление");
});

// ---------- 4. CEP, надёжность, случайное попадание ----------
suite("4. CEP, надёжность и случайное попадание");

test("CEP: разброс точек падения, медиана ≈ CEP, CEP 0 = точное попадание", () => {
  const exact = B.resolveBallisticShot({ targetX: 100, targetY: 200, cepM: 0, seed: 5 });
  assertEqual(exact.impactX, 100);
  assertEqual(exact.impactY, 200);
  const errs = [];
  for (let i = 0; i < 4000; i++) {
    const r = B.resolveBallisticShot({ targetX: 0, targetY: 0, cepM: 20, seed: "s" + i });
    errs.push(r.radialErrorM);
  }
  errs.sort((a, b) => a - b);
  const median = errs[Math.floor(errs.length / 2)];
  assertNear(median, 20, 1.5, "медиана радиальной ошибки");
  assert(errs[0] < 5 && errs[errs.length - 1] > 40, "есть близкие и далёкие падения");
});

test("надёжность отдельно от CEP: неразрыв даёт нулевой урон даже при прямом попадании", () => {
  const r = B.resolveBallisticShot({ targetX: 0, targetY: 0, cepM: 0, reliability: 0, warheadType: "HE", seed: 1, nearbyUnits: [{ id: "n", x: 2, y: 0 }] });
  assertEqual(r.dud, true);
  assertEqual(r.primaryDamage, 0);
  assertEqual(r.primaryHit, false);
  assertEqual(r.impact.effectiveDamage, 0);
  assertEqual(r.strayHits.length, 0);
  assert(r.logEntries.some((l) => l.includes("Неразрыв")));
  const ok = B.resolveBallisticShot({ targetX: 0, targetY: 0, cepM: 0, reliability: 1, warheadType: "HE", seed: 1 });
  assertEqual(ok.dud, false);
  assertEqual(ok.directHit, true);
  assert(ok.primaryDamage > 0);
  // Доля неразрывов ≈ 1 − reliability, независимо от CEP.
  let dudsSmall = 0;
  let dudsBig = 0;
  const N = 3000;
  for (let i = 0; i < N; i++) {
    if (B.resolveBallisticShot({ cepM: 1, reliability: 0.8, seed: "r" + i }).dud) dudsSmall++;
    if (B.resolveBallisticShot({ cepM: 80, reliability: 0.8, seed: "r" + i }).dud) dudsBig++;
  }
  assertEqual(dudsSmall, dudsBig, "неразрыв не зависит от КВО");
  assertNear(dudsSmall / N, 0.2, 0.03, "доля неразрывов");
  const applied = B.applyVehicleHit(B.createVehicleDamageState({}), { dud: true, warheadType: "HEAT", directHit: true }, { seed: 1 });
  assertEqual(applied.state.hullHp, 100);
});

test("случайное попадание в соседний юнит при промахе по основной цели", () => {
  let found = null;
  for (let i = 0; i < 500 && !found; i++) {
    const r = B.resolveBallisticShot({
      target: { id: "main", name: "Основная", x: 0, y: 0, radiusM: 2 },
      cepM: 30, reliability: 1, warheadType: "HE", seed: "stray" + i,
      nearbyUnits: [{ id: "n1", name: "Сосед", x: 30, y: 0, radiusM: 3 }, { id: "n2", name: "Далёкий", x: 500, y: 500, radiusM: 3 }],
    });
    if (!r.directHit && r.strayHits.length) found = r;
  }
  assert(found, "случайное попадание найдено");
  assert(found.strayHits.some((h) => h.id === "n1" && h.damage > 0));
  assert(!found.strayHits.some((h) => h.id === "n2"));
  assert(found.logEntries.some((l) => l.includes("Случайное попадание") && l.includes("Сосед")));
  assertEqual(J(roundTrip(found)), J(found));
});

// ---------- 5. Вторичный пожар ----------
suite("5. Вторичный пожар техники");

function ignitionRate(warheadType, extra = {}) {
  let n = 0;
  for (let i = 0; i < 400; i++) {
    const r = B.applyVehicleHit(B.createVehicleDamageState({ armorMm: 30 }), { warheadType, directHit: true, distanceM: 0, ...extra }, { seed: "ign" + i });
    if (r.state.fire.active) n++;
  }
  return n / 400;
}

test("возгорание от HEAT/FAE/incendiary", () => {
  const heat = ignitionRate("HEAT");
  const fae = ignitionRate("FAE");
  const inc = ignitionRate("incendiary");
  const cluster = ignitionRate("cluster", { directHit: false, distanceM: 10 });
  assert(heat > 0.3, "HEAT " + heat);
  assert(fae > 0.4, "FAE " + fae);
  assert(inc > 0.6, "incendiary " + inc);
  assert(cluster < heat && cluster < inc, "кассетная поджигает реже");
  const s = B.applyVehicleHit(B.createVehicleDamageState({}), { warheadType: "FAE", directHit: true, forceIgnite: true }, { seed: 1 }).state;
  assertEqual(s.fire.active, true);
  assert(s.fire.intensity > 0);
});

test("пожар наносит урон корпусу и узлам каждый ход", () => {
  let s = B.igniteVehicleFire(B.createVehicleDamageState({ name: "БМП" }), 60).state;
  const r = B.stepVehicleFireTurn(s, { rng: createRng(1), crewTrainingScore: 0, extinguishers: false });
  assert(r.damageApplied.hullHp > 0);
  assert(r.state.hullHp < 100);
  for (const k of ["optics", "weapons", "mobility", "comms"]) assert(r.state.components[k].hp < 100, k);
  assertEqual(r.state.fire.turnsBurning, 1);
  assert(r.logEntries.some((l) => l.includes("горит")));
  const idle = B.stepVehicleFireTurn(B.createVehicleDamageState({}), { seed: 1 });
  assertEqual(idle.stillBurning, false);
  assertEqual(idle.state.hullHp, 100);
});

function survivalStats(crewOpts) {
  let extinguishedEarly = 0;
  let hullLeft = 0;
  const N = 600;
  for (let i = 0; i < N; i++) {
    let s = B.igniteVehicleFire(B.createVehicleDamageState({ name: "Т" }), 55).state;
    let done = false;
    for (let t = 0; t < 3; t++) {
      const r = B.stepVehicleFireTurn(s, { ...crewOpts, seed: "fire" + i + "_" + t });
      s = r.state;
      if (!s.fire.active) { done = true; break; }
    }
    if (done) extinguishedEarly++;
    hullLeft += s.hullHp;
  }
  return { rate: extinguishedEarly / N, hull: hullLeft / N };
}

test("выучка экипажа через computeSoldierTraining: опытный экипаж тушит лучше новичков", () => {
  const novice = [{ serviceType: "conscript", rankId: "private" }, { serviceType: "conscript", rankId: "private" }];
  const veteran = [{ rankId: "captain" }, { rankId: "senior_sergeant" }, { serviceType: "contract", rankId: "sergeant" }];
  const tn = B.resolveCrewTraining({}, { crew: novice });
  const tv = B.resolveCrewTraining({}, { crew: veteran });
  assertEqual(tn.source, "computeSoldierTraining");
  assertNear(tn.trainingFactor, computeSoldierTraining(novice[0]).trainingScore, 1e-9);
  assert(tv.trainingFactor > tn.trainingFactor + 0.3, tn.trainingFactor + " vs " + tv.trainingFactor);
  const sn = survivalStats({ crew: novice });
  const sv = survivalStats({ crew: veteran });
  assert(sv.rate > sn.rate + 0.25, "потушено за 3 хода: новички " + sn.rate + ", опытные " + sv.rate);
  assert(sv.hull > sn.hull, "корпус сохраннее у опытных");
});

test("fallback crewTrainingScore (0..1 и 0..100)", () => {
  assertEqual(B.resolveCrewTraining({}, {}).trainingFactor, 0.5);
  assertEqual(B.resolveCrewTraining({}, { crewTrainingScore: 0.9 }).source, "crewTrainingScore");
  assertEqual(B.resolveCrewTraining({}, { crewTrainingScore: 90 }).trainingFactor, 0.9);
  assertEqual(B.resolveCrewTraining({ crewTrainingScore: 20 }, {}).trainingFactor, 0.2);
  const low = survivalStats({ crewTrainingScore: 10 });
  const high = survivalStats({ crewTrainingScore: 95 });
  assert(high.rate > low.rate + 0.25, "fallback: " + low.rate + " vs " + high.rate);
});

test("длительный пожар может уничтожить машину; состояние сериализуемо", () => {
  let s = B.igniteVehicleFire(B.createVehicleDamageState({}), 100).state;
  for (let t = 0; t < 40 && !s.destroyed; t++) s = B.stepVehicleFireTurn(s, { crewTrainingScore: 0, firefighting: false, seed: "burn" + t }).state;
  assertEqual(s.destroyed, true);
  assertEqual(s.missionKill, true);
  assertEqual(s.fire.active, false);
  assertEqual(J(roundTrip(s)), J(s));
});

// ---------- 6. Защита от ПТУР ----------
suite("6. Защита техники против ПТУР");

function defenseStats(spec, threat, n = 500) {
  const counts = {};
  let last = null;
  for (let i = 0; i < n; i++) {
    const r = B.evaluateAtgmDefense(B.createVehicleDamageState(spec), threat, { seed: "def" + i });
    counts[r.outcome] = (counts[r.outcome] ?? 0) + 1;
    last = r;
  }
  return { counts, last };
}

test("дымовые гранатомёты расходуют заряды и могут скрыть машину", () => {
  const spec = { name: "БМП", smokeLaunchers: { charges: 2 } };
  const { counts } = defenseStats(spec, { type: "atgm", guidance: "laser" });
  assert(counts.obscured_smoke > 100, "дым срабатывает: " + J(counts));
  const r = B.evaluateAtgmDefense(B.createVehicleDamageState(spec), { guidance: "laser" }, { seed: 4 });
  assertEqual(r.smokeUsed, true);
  assertEqual(r.remainingDefense.smokeLaunchers.charges, 1);
  assertEqual(r.state.defense.smokeLaunchers.charges, 1);
  let s = B.createVehicleDamageState(spec);
  s = B.evaluateAtgmDefense(s, { guidance: "laser" }, { seed: 1 }).state;
  s = B.evaluateAtgmDefense(s, { guidance: "laser" }, { seed: 2 }).state;
  assertEqual(s.defense.smokeLaunchers.charges, 0);
  const r3 = B.evaluateAtgmDefense(s, { guidance: "laser" }, { seed: 3 });
  assertEqual(r3.smokeUsed, false, "без зарядов дым не ставится");
  assertEqual(r3.outcome, "hit");
});

test("КОЭП срывает лазерное/ИК наведение, слабо действует против проводного/радиолокационного", () => {
  const spec = { name: "Т-90", koep: { installed: true, name: "Штора" } };
  const laser = defenseStats(spec, { guidance: "laser" }).counts.decoyed_koep ?? 0;
  const ir = defenseStats(spec, { guidance: "saclos_ir" }).counts.decoyed_koep ?? 0;
  const wire = defenseStats(spec, { guidance: "wire" }).counts.decoyed_koep ?? 0;
  const radar = defenseStats(spec, { guidance: "radar" }).counts.decoyed_koep ?? 0;
  assert(laser > 200 && ir > 200, "laser " + laser + " ir " + ir);
  assert(wire < 100 && radar < 100, "wire " + wire + " radar " + radar);
  const none = defenseStats({ koep: { installed: false } }, { guidance: "laser" }).counts;
  assertEqual(none.decoyed_koep ?? 0, 0);
});

test("КАЗ перехватывает ПТУР/РПГ и расходует боезапас только если установлен", () => {
  const withAps = { name: "Т", hardKillAps: { installed: true, name: "Арена", ammo: 2 } };
  const atgm = defenseStats(withAps, { type: "atgm", guidance: "ir" }).counts.intercepted_hard_kill ?? 0;
  const rpg = defenseStats(withAps, { type: "rpg", guidance: "unguided" }).counts.intercepted_hard_kill ?? 0;
  assert(atgm > 250, "ПТУР перехват " + atgm);
  assert(rpg > 250, "РПГ перехват " + rpg);
  const r = B.evaluateAtgmDefense(B.createVehicleDamageState(withAps), { type: "atgm" }, { seed: 9 });
  assertEqual(r.hardKillTriggered, true);
  assertEqual(r.apsAmmoUsed, true);
  assertEqual(r.remainingDefense.hardKillAps.ammo, 1);

  const noAps = defenseStats({ name: "БТР", hardKillAps: { installed: false, ammo: 5 } }, { type: "atgm" });
  assertEqual(noAps.counts.intercepted_hard_kill ?? 0, 0, "без КАЗ перехвата нет");
  assertEqual(noAps.counts.hit, 500);
  assertEqual(noAps.last.hardKillTriggered, false);
  const plain = defenseStats({}, { type: "rpg" });
  assertEqual(plain.counts.hit, 500);

  let s = B.createVehicleDamageState(withAps);
  s = B.evaluateAtgmDefense(s, { type: "atgm" }, { seed: 1 }).state;
  s = B.evaluateAtgmDefense(s, { type: "atgm" }, { seed: 2 }).state;
  assertEqual(s.defense.hardKillAps.ammo, 0);
  const empty = B.evaluateAtgmDefense(s, { type: "atgm" }, { seed: 3 });
  assertEqual(empty.hardKillTriggered, false);
  assertEqual(empty.outcome, "hit");
  assert(empty.logEntries.some((l) => l.includes("боезапас исчерпан")));
});

test("эшелонированная защита: soft-kill раньше hard-kill; результат сериализуем", () => {
  const spec = { smokeLaunchers: 4, koep: true, hardKillAps: { installed: true, ammo: 3 } };
  let softSaved = null;
  for (let i = 0; i < 200 && !softSaved; i++) {
    const r = B.evaluateAtgmDefense(B.createVehicleDamageState(spec), { guidance: "laser" }, { seed: "layer" + i });
    if (r.outcome === "obscured_smoke" || r.outcome === "decoyed_koep") softSaved = r;
  }
  assert(softSaved, "soft-kill сработал");
  assertEqual(softSaved.hardKillTriggered, false, "КАЗ не тратится, если soft-kill отвёл угрозу");
  assertEqual(softSaved.remainingDefense.hardKillAps.ammo, 3);
  assertEqual(J(roundTrip(softSaved)), J(softSaved));
  assert(softSaved.logEntries.every((l) => typeof l === "string"));
});

// ---------- 7. Детерминизм, JSON, статика ----------
suite("7. Детерминизм, JSON round-trip, статические проверки");

test("одинаковый seed → одинаковые результаты", () => {
  const run = (seed) => {
    const shot = B.resolveBallisticShot({ targetX: 10, targetY: 10, cepM: 25, reliability: 0.9, warheadType: "cluster", seed, nearbyUnits: [{ id: "a", x: 20, y: 5 }] });
    const hit = B.applyVehicleHit(B.createVehicleDamageState({}), { warheadType: "FAE", distanceM: 3, seed });
    let s = B.igniteVehicleFire(hit.state, 50).state;
    const fire = B.stepVehicleFireTurn(s, { seed, crewTrainingScore: 0.5 });
    const def = B.evaluateAtgmDefense(B.createVehicleDamageState({ smokeLaunchers: 3, koep: true, hardKillAps: { installed: true, ammo: 2 } }), { guidance: "ir" }, { seed });
    return J({ shot, hit, fire, def });
  };
  assertEqual(run(42), run(42));
  assertEqual(run("abc"), run("abc"));
  const variants = new Set();
  for (let i = 0; i < 20; i++) variants.add(run(i));
  assert(variants.size > 1, "разные seed дают разные результаты");
});

test("JSON round-trip всех состояний", () => {
  const s = B.createVehicleDamageState({ crew: [{ serviceType: "contract" }], smokeLaunchers: 2, koep: { installed: true, charges: 3 }, hardKillAps: true });
  assertEqual(J(roundTrip(s)), J(s));
  const h = B.applyVehicleHit(s, { warheadType: "HEAT", directHit: true }, { seed: 3 });
  assertEqual(J(roundTrip(h)), J(h));
  const f = B.stepVehicleFireTurn(B.igniteVehicleFire(h.state, 40).state, { seed: 2 });
  assertEqual(J(roundTrip(f)), J(f));
  const d = B.evaluateAtgmDefense(f.state, { guidance: "laser" }, { seed: 2 });
  assertEqual(J(roundTrip(d)), J(d));
  // Состояние после round-trip ведёт себя так же.
  const again1 = B.stepVehicleFireTurn(f.state, { seed: 8 });
  const again2 = B.stepVehicleFireTurn(roundTrip(f.state), { seed: 8 });
  assertEqual(J(again1), J(again2));
});

test("обёртка vehicle.damageState поддерживается", () => {
  const v = { id: "u1", damageState: B.igniteVehicleFire(B.createVehicleDamageState({}), 50).state };
  const r = B.stepVehicleFireTurn(v, { seed: 1 });
  assert(r.vehicle && r.vehicle.damageState);
  assertEqual(J(r.vehicle.damageState), J(r.state));
});

test("нет недетерминированного ГПСЧ, DOM и запрещённого сокращения", () => {
  const needle = "Math." + "random(";
  const forbidden = "\u0411\u0420\u041e";
  for (const f of ["src/vehicle_damage_ballistics.js", "tests/vehicle_damage_ballistics.test.mjs"]) {
    const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert(!txt.includes(needle), f + " nondeterministic rng");
    assert(!txt.includes(forbidden), f + " forbidden abbreviation");
    assert(!/\b(window|document|canvas)\b\s*[.\[]/.test(txt), f + " DOM");
  }
});

const sum = summarize();
for (const r of sum.results) {
  console.log("  " + (r.ok ? "PASS" : "FAIL") + "  [" + r.suite + "] " + r.name);
  if (!r.ok) console.log(r.error.split("\n").slice(0, 6).map((l) => "        " + l).join("\n"));
}
console.log("\n[vehicle_damage_ballistics] Итого: " + sum.passed + "/" + sum.total + " пройдено, " + sum.failed + " провалено");
process.exit(sum.failed ? 1 : 0);
