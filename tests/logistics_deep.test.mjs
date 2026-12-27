// tests/logistics_deep.test.mjs — Тесты Блока 6, Части 2 (Глубокая логистика)
import { readFileSync } from "node:fs";
import { createRng } from "../src/rng.js";
import * as L from "../src/logistics_economy.js";

const results = [];
let currentSuite = "";
function suite(name) { currentSuite = name; }
function test(name, fn) {
  try {
    fn();
    results.push({ suite: currentSuite, name, ok: true });
  } catch (err) {
    results.push({ suite: currentSuite, name, ok: false, error: err?.stack || String(err) });
  }
}
function assert(cond, msg = "assertion failed") {
  if (!cond) throw new Error(msg);
}
function assertEqual(a, b, msg = "") {
  if (a !== b) throw new Error(`${msg ? msg + ": " : ""}expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}
function assertApprox(a, b, eps = 1e-3, msg = "") {
  if (Math.abs(a - b) > eps) throw new Error(`${msg ? msg + ": " : ""}expected ~${b}, got ${a}`);
}

// ------------------------------------------------------------------ 1. Двухуровневый БК (ready vs magazine)

suite("1. Двухуровневый боекомплект (ready vs magazine)");

test("раздельное хранение ready/magazine, блокировка интенсивного огня при перегрузке и сохранение числа боеприпасов", () => {
  const ammo = L.createTwoTierAmmo({ weaponId: "bmp2_30mm", ready: 30, readyMax: 30, magazine: 90, magazineMax: 120, reloadTurns: 2 });
  assertEqual(ammo.ready + ammo.magazine + ammo.fired, 120, "начальный баланс БК");
  assertEqual(L.canConductIntensiveFire(ammo).canIntensiveFire, true);

  const f1 = L.consumeReadyAmmo(ammo, 25);
  assertEqual(f1.ok, true);
  assertEqual(f1.fired, 25);
  assertEqual(ammo.ready, 5);
  assertEqual(ammo.magazine, 90);
  assertEqual(ammo.ready + ammo.magazine + ammo.fired, 120, "баланс после огня");

  const start = L.startReloadFromMagazine(ammo);
  assertEqual(start.ok, true);
  assertEqual(ammo.reloadingFromMagazine, true);
  assertEqual(start.pendingTransferRounds, 25);

  // Во время перегрузки интенсивный огонь заблокирован
  const check = L.canConductIntensiveFire(ammo);
  assertEqual(check.canIntensiveFire, false);
  assertEqual(check.fireRateMultiplier, 0);
  assert(check.reasonRu.includes("интенсивный огонь"), "должна быть русская причина");

  const blockedFire = L.consumeReadyAmmo(ammo, 5);
  assertEqual(blockedFire.ok, false);
  assertEqual(blockedFire.intensiveBlocked, true);
  assertEqual(blockedFire.fired, 0);

  // Ход 1 — перегрузка ещё не завершена
  const s1 = L.stepAmmoReload(ammo, { turns: 1 });
  assertEqual(s1.completed, false);
  assertEqual(ammo.reloadingFromMagazine, true);
  assertEqual(ammo.ready, 5);

  // Ход 2 — перегрузка завершена, боеприпасы перешли из magazine в ready
  const s2 = L.stepAmmoReload(ammo, { turns: 1 });
  assertEqual(s2.completed, true);
  assertEqual(ammo.reloadingFromMagazine, false);
  assertEqual(s2.transferred, 25);
  assertEqual(ammo.ready, 30);
  assertEqual(ammo.magazine, 65);
  assertEqual(ammo.ready + ammo.magazine + ammo.fired, 120, "строгое сохранение общего БК");
  assertEqual(L.canConductIntensiveFire(ammo).canIntensiveFire, true);
});

// ------------------------------------------------------------------ 2. Физическое пополнение с машины снабжения

suite("2. Физическое пополнение (Land Replenishment)");

test("проверка радиуса <= 50 м, пошаговая передача, неподвижность обоих юнитов и строгое сохранение запасов", () => {
  const truck = L.createSupplyNode({
    id: "truck_1",
    kind: "supply_truck",
    side: "zsu",
    position: { x: 0, y: 0 },
    replenishRadiusM: 50,
    transferRateRoundsPerTurn: 40,
    transferRateFuelLPerTurn: 50,
    transferRateKgPerTurn: 500,
    stock: { ammoRounds: 200, fuelL: 300, waterL: 40, rations: 20 },
  });
  const squad = {
    id: "sq_1",
    side: "zsu",
    position: { x: 80, y: 0 },
    ammoRounds: 20,
    ammoMax: 120,
    fuelL: 100,
    fuelMaxL: 200,
    immobilizedForReplenishment: false,
  };

  // Вне радиуса (> 50 м) — отказано, оба подвижны
  const far = L.stepLandReplenishment(truck, squad, { ammoRounds: 100, fuelL: 100 });
  assertEqual(far.ok, false);
  assertEqual(far.inRange, false);
  assertEqual(truck.immobilizedForReplenishment, false);
  assertEqual(squad.immobilizedForReplenishment, false);

  // Подъехали в радиус 30 м
  squad.position = { x: 30, y: 0 };
  const initAmmoTotal = truck.stock.ammoRounds + squad.ammoRounds;
  const initFuelTotal = truck.stock.fuelL + squad.fuelL;

  // Ход 1: частичная передача (40 БК, 50 л топлива) — не мгновенно, ОБА неподвижны!
  const t1 = L.stepLandReplenishment(truck, squad, { ammoRounds: 100, fuelL: 100 });
  assertEqual(t1.ok, true);
  assertEqual(t1.completed, false);
  assertEqual(t1.transferred.ammoRounds, 40);
  assertEqual(t1.transferred.fuelL, 50);
  assertEqual(truck.immobilizedForReplenishment, true, "грузовик неподвижен во время перегрузки");
  assertEqual(squad.immobilizedForReplenishment, true, "получатель неподвижен во время перегрузки");
  assertEqual(truck.stock.ammoRounds + squad.ammoRounds, initAmmoTotal, "сохранение БК");
  assertApprox(truck.stock.fuelL + squad.fuelL, initFuelTotal, 0.01, "сохранение топлива");

  // Ход 2: передано ещё 40 БК и последние 50 л топлива, осталось 20 БК
  const t2 = L.stepLandReplenishment(truck, squad, { ammoRounds: 60, fuelL: 50 });
  assertEqual(t2.completed, false);
  assertEqual(truck.immobilizedForReplenishment, true);
  assertEqual(squad.immobilizedForReplenishment, true);

  // Ход 3: последние 20 БК — завершено, оба снова подвижны!
  const t3 = L.stepLandReplenishment(truck, squad, { ammoRounds: 20, fuelL: 0 });
  assertEqual(t3.completed, true);
  assertEqual(t3.transferred.ammoRounds, 20);
  assertEqual(truck.immobilizedForReplenishment, false, "грузовик освобождён после завершения");
  assertEqual(squad.immobilizedForReplenishment, false, "получатель освобождён после завершения");
  assertEqual(truck.stock.ammoRounds + squad.ammoRounds, initAmmoTotal);
  assertApprox(truck.stock.fuelL + squad.fuelL, initFuelTotal, 0.01);
});

// ------------------------------------------------------------------ 3. Порог автозапроса и привязка к тылу

suite("3. Порог автозапроса и привязка к тылу");

test("автозапрос при < 35%, явная привязка assignSupplySource и автоподбор ближайшего узла", () => {
  const nearTruck = L.createSupplyNode({ id: "truck_near", side: "zsu", position: { x: 100, y: 0 }, stock: { ammoRounds: 300, fuelL: 400 } });
  const farDepot = L.createSupplyNode({ id: "depot_far", kind: "ammo_depot", side: "zsu", position: { x: 900, y: 0 }, stock: { ammoRounds: 1000, fuelL: 1000 } });
  const rfTruck = L.createSupplyNode({ id: "truck_rf", side: "rf", position: { x: 10, y: 0 }, stock: { ammoRounds: 500, fuelL: 500 } });

  const uBound = { id: "u_bound", side: "zsu", position: { x: 0, y: 0 }, ammoRounds: 20, ammoMax: 100, fuelL: 90, fuelMaxL: 100 };
  const uAuto = { id: "u_auto", side: "zsu", position: { x: 0, y: 0 }, ammoRounds: 10, ammoMax: 100, fuelL: 30, fuelMaxL: 100 };
  const uFull = { id: "u_full", side: "zsu", position: { x: 0, y: 0 }, ammoRounds: 80, ammoMax: 100, fuelL: 80, fuelMaxL: 100 };

  L.assignSupplySource(uBound, "depot_far");
  assertEqual(uBound.supplySourceId, "depot_far");

  const res = L.evaluateSupplyRequests([uBound, uAuto, uFull], [nearTruck, farDepot, rfTruck]);
  assertEqual(res.totalRequests, 3, "uBound(ammo), uAuto(ammo + fuel), uFull(0)");

  // Приоритет: uAuto ammo (10% -> critical) первый
  assertEqual(res.requests[0].unitId, "u_auto");
  assertEqual(res.requests[0].resource, "ammo");
  assertEqual(res.requests[0].priority, "critical");
  assertEqual(res.requests[0].assignedSourceId, "truck_near", "автоподбор ближайшего своего узла (игнорируя RF)");
  assertEqual(res.requests[0].sourceSelection, "auto_nearest");

  // uBound ammo (20% -> high) привязан к depot_far
  const reqBound = res.requests.find((r) => r.unitId === "u_bound");
  assert(reqBound, "запрос u_bound найден");
  assertEqual(reqBound.assignedSourceId, "depot_far", "используется явно привязанный узел");
  assertEqual(reqBound.sourceSelection, "bound");
  assert(reqBound.reasonRu.includes("Автозапрос"), "русский текст заявки");
});

// ------------------------------------------------------------------ 4. Уязвимость тылового узла (вторичная детонация)

suite("4. Уязвимость тылового узла (cook-off)");

test("вторичная детонация детерминированно уничтожает запасы, поражает соседей с затуханием и рвёт привязки", () => {
  const makeScenario = () => {
    const depot = L.createSupplyNode({
      id: "depot_1",
      kind: "ammo_depot",
      side: "zsu",
      position: { x: 0, y: 0 },
      stock: { ammoRounds: 1000, fuelL: 1000, waterL: 100, rations: 50 },
    });
    const closeUnit = { id: "u_close", side: "zsu", position: { x: 15, y: 0 }, supplySourceId: "depot_1" };
    const midUnit = { id: "u_mid", side: "zsu", position: { x: 55, y: 0 }, supplySourceId: "depot_1" };
    const farUnit = { id: "u_far", side: "zsu", position: { x: 500, y: 0 }, supplySourceId: "depot_1" };
    return { depot, units: [closeUnit, midUnit, farUnit] };
  };

  const s1 = makeScenario();
  const s2 = makeScenario();
  const hit1 = L.evaluateSupplyHitAndCookoff(s1.depot, { severity: "direct_hit" }, { rng: createRng(42), nearbyUnits: s1.units, allUnits: s1.units });
  const hit2 = L.evaluateSupplyHitAndCookoff(s2.depot, { severity: "direct_hit" }, { rng: createRng(42), nearbyUnits: s2.units, allUnits: s2.units });

  assertEqual(JSON.stringify(hit1), JSON.stringify(hit2), "100% детерминизм cook-off при одинаковом seed");
  assertEqual(hit1.secondaryDetonation, true, "прямое попадание по полному складу вызывает детонацию");
  assert(hit1.blastRadiusM >= 25, "ненулевой радиус поражения");
  assertEqual(hit1.channelLost, true);
  assertEqual(s1.depot.destroyed, true);
  assertEqual(s1.depot.stock.ammoRounds, 0);
  assertEqual(s1.depot.stock.fuelL, 0);
  assertEqual(hit1.stockLost.ammoRounds, 1000);
  assertEqual(hit1.invalidatedUnitIds.length, 3, "все привязанные юниты потеряли канал снабжения");
  assertEqual(s1.units[0].supplySourceId, null);

  const dmgClose = hit1.affectedUnits.find((a) => a.unitId === "u_close");
  const dmgMid = hit1.affectedUnits.find((a) => a.unitId === "u_mid");
  const dmgFar = hit1.affectedUnits.find((a) => a.unitId === "u_far");
  assert(dmgClose && dmgMid, "ближний и средний юнит попали в радиус поражения");
  assert(!dmgFar, "дальний юнит вне радиуса поражения");
  assert(dmgClose.blastDamage > dmgMid.blastDamage, "урон падает с расстоянием");
});

// ------------------------------------------------------------------ 5. Подготовка вылетов БпЛА (Readying) и темп Sustained vs Surge

suite("5. Readying БпЛА и темп Sustained vs Surge");

test("sustained держит стабильную усталость; surge ускоряет подготовку, но вызывает истощение и откат готовности", () => {
  const uavSust = L.createUavReadyingState({ uavId: "mavic_sust", baseReadyingTurns: 3, tempoMode: "sustained" });
  L.startUavReadying(uavSust);
  assertEqual(uavSust.readyForSortie, false);
  assertEqual(uavSust.readyingRemainingTurns, 3);
  L.stepUavReadying(uavSust, { turns: 2 });
  assertEqual(uavSust.readyForSortie, false);
  L.stepUavReadying(uavSust, { turns: 1 });
  assertEqual(uavSust.readyForSortie, true);
  assertEqual(uavSust.crewFatigue, 0, "в штатном темпе усталость не копится");

  // Surge: быстрее (2 хода вместо 3), но накапливает усталость и уходит в откат
  const uavSurge = L.createUavReadyingState({ uavId: "mavic_surge", baseReadyingTurns: 3, tempoMode: "surge", surgeFatigueThreshold: 70 });
  const rStart = L.startUavReadying(uavSurge);
  assert(rStart.readyingRemainingTurns < 3, "Surge ускоряет подготовку по сравнению с baseReadyingTurns=3");
  L.stepUavReadying(uavSurge, { turns: rStart.readyingRemainingTurns });
  assertEqual(uavSurge.readyForSortie, true);
  assert(uavSurge.crewFatigue > 0, "в режиме Surge растёт усталость расчёта");

  // Повторяем форсированные вылеты до порога истощения
  L.stepUavReadying(uavSurge, { landed: true, tempoMode: "surge", turns: 2 });
  assertEqual(uavSurge.surgeExhausted, true, "после перегрузки Surge наступает истощение расчёта");
  assert(uavSurge.sortieReadinessMult < 1, "штраф к готовности после Surge");

  // Следующий Readying при surgeExhausted получает штраф к времени подготовки
  const penalized = L.startUavReadying(uavSurge);
  assert(penalized.readyingRemainingTurns > 3, "истощённый расчёт готовит БпЛА дольше базового времени");
});

// ------------------------------------------------------------------ 6. Двухуровневый ремонт техники (field vs rear_arv)

suite("6. Двухуровневый ремонт техники (field vs rear_arv)");

test("field чинит только мелкие повреждения mobility/comms/optics до потолка 75%, rear_arv чинит тяжёлые и корпус", () => {
  const veh = L.createVehicleDamageState({
    unitId: "bmp2_1",
    modules: { mobility: 50, comms: 20, optics: 60, weapon: 50, hull: 40 },
  });

  // Полевой ремонт: mobility (50 -> 65 -> 75), optics (60 -> 75); comms (20 < 35 тяжёлое) и hull/weapon пропущены
  const r1 = L.stepVehicleRepair(veh, "field", { turns: 2 });
  assertEqual(r1.ok, true);
  assertEqual(r1.repairBlocked, false);
  assertEqual(veh.modules.mobility, 75, "потолок полевого ремонта 75%");
  assertEqual(veh.modules.optics, 75, "потолок полевого ремонта 75%");
  assertEqual(veh.modules.comms, 20, "тяжёлое повреждение не чинится в поле");
  assertEqual(veh.modules.hull, 40, "корпус не чинится в поле");
  assert(r1.skippedModules.comms && r1.skippedModules.hull, "причины пропуска указаны");

  // БРЭМ / рембат чинит всё до 100%
  const r2 = L.stepVehicleRepair(veh, "rear_arv", { turns: 3 });
  assertEqual(r2.ok, true);
  assertEqual(veh.modules.mobility, 100);
  assertEqual(veh.modules.comms, 100);
  assertEqual(veh.modules.weapon, 100);
  assertEqual(veh.modules.hull, 100);
});

test("жёсткое правило: любой ремонт запрещён при пожаре (onFire) и под прямым огнём (underFire)", () => {
  const vehFire = L.createVehicleDamageState({ unitId: "t72_fire", modules: { mobility: 50, hull: 50 }, onFire: true });
  const resFire = L.stepVehicleRepair(vehFire, "rear_arv");
  assertEqual(resFire.ok, false);
  assertEqual(resFire.repairBlocked, true);
  assertEqual(resFire.blockReason, "on_fire");
  assertEqual(vehFire.modules.mobility, 50, "при пожаре ничего не починилось");
  assert(resFire.reasonRu.includes("пожар"), "русская причина про пожар");

  const vehUnder = L.createVehicleDamageState({ unitId: "t72_under", modules: { mobility: 50 }, underFire: true });
  const resUnder = L.stepVehicleRepair(vehUnder, "field");
  assertEqual(resUnder.ok, false);
  assertEqual(resUnder.repairBlocked, true);
  assertEqual(resUnder.blockReason, "under_fire");
  assertEqual(vehUnder.modules.mobility, 50, "под огнём ничего не починилось");
  assert(resUnder.reasonRu.includes("огнём"), "русская причина про прямой огонь");
});

// ------------------------------------------------------------------ 7. Автономность пехоты — вода, пайки, батареи

suite("7. Автономность пехоты (вода, пайки, батареи)");

test("жара и марш ускоряют расход воды; истощение воды/пайков роняет боеспособность; разряд батарей отключает ПНВ/тепловизор/связь", () => {
  const coolRest = L.createInfantryEndurance({ unitId: "inf_rest", soldierCount: 8, waterL: 16, rations: 24, batteriesPct: 100 });
  const hotMarch = L.createInfantryEndurance({ unitId: "inf_hot", soldierCount: 8, waterL: 16, rations: 24, batteriesPct: 100 });

  const sRest = L.stepInfantryEndurance(coolRest, { dtMinutes: 60, weather: "normal", moving: false });
  const sHot = L.stepInfantryEndurance(hotMarch, { dtMinutes: 60, weather: "hot", moving: true });
  assert(sHot.consumed.waterL > sRest.consumed.waterL * 2.5, "в жару на марше расход воды кратно выше");

  // Истощение воды, пайков и батарей
  const exhausted = L.createInfantryEndurance({ unitId: "inf_dry", soldierCount: 8, waterL: 0.5, rations: 0.2, batteriesPct: 5 });
  const sEx = L.stepInfantryEndurance(exhausted, { dtMinutes: 120, weather: "hot", moving: true, nightOps: true, thermalOn: true, radioActive: true });
  assertEqual(sEx.dehydrated, true);
  assertEqual(sEx.hungry, true);
  assertEqual(sEx.batteriesDepleted, true);
  assert(sEx.fatigueDelta > 20, "ускоренный рост усталости без воды и пайков");
  assert(sEx.combatEffectivenessMult < 0.7, "падение боеспособности при обезвоживании и голоде");
  assertEqual(sEx.sensorsAndComms.nvgActive, false, "ПНВ отключён при 0% батарей");
  assertEqual(sEx.sensorsAndComms.thermalActive, false, "тепловизор отключён при 0% батарей");
  assertEqual(sEx.sensorsAndComms.radioAvailable, false, "радиосвязь недоступна при 0% батарей");
  assert(sEx.sensorsAndComms.radioRangeMult < 0.3, "резкое падение дальности радиосвязи");
});

// ------------------------------------------------------------------ 8. JSON round-trip и статическая гигиена

suite("8. JSON round-trip, детерминизм и статическая гигиена");

test("все новые состояния переживают JSON round-trip без потерь", () => {
  const states = [
    L.createTwoTierAmmo({ weaponId: "ak74", ready: 30, magazine: 120 }),
    L.createSupplyNode({ id: "t1", position: { x: 10, y: 20 } }),
    L.createUavReadyingState({ uavId: "uav1" }),
    L.createVehicleDamageState({ unitId: "v1" }),
    L.createInfantryEndurance({ unitId: "i1" }),
  ];
  for (const st of states) {
    assertEqual(JSON.stringify(JSON.parse(JSON.stringify(st))), JSON.stringify(st));
  }
});

test("аварийный огонь при перегрузке (emergencyFireMult) и пополнение twoTierAmmo через stepLandReplenishment", () => {
  const ammo = L.createTwoTierAmmo({ weaponId: "ak74", ready: 10, readyMax: 30, magazine: 30, magazineMax: 120, reloadTurns: 1, emergencyFireMult: 0.2 });
  L.startReloadFromMagazine(ammo);
  const em = L.consumeReadyAmmo(ammo, 10, { emergency: true });
  assertEqual(em.ok, true);
  assertEqual(em.intensiveBlocked, true);
  assertEqual(em.fired, 2, "ограниченный аварийный огонь 20%");
  L.stepAmmoReload(ammo, { turns: 1 });
  assertEqual(ammo.reloadingFromMagazine, false);

  const truck = L.createSupplyNode({ id: "t_int", position: { x: 0, y: 0 }, transferRateRoundsPerTurn: 30, stock: { ammoRounds: 100 } });
  const unit = { id: "u_int", position: { x: 20, y: 0 }, twoTierAmmo: ammo, immobilizedForReplenishment: false };
  const s1 = L.stepLandReplenishment(truck, unit, { ammoRounds: 60 });
  assertEqual(s1.active, true);
  assertEqual(truck.immobilizedForReplenishment, true);
  assertEqual(unit.immobilizedForReplenishment, true);
  const intr = L.stepLandReplenishment(truck, unit, { ammoRounds: 60 }, { interrupt: true });
  assertEqual(intr.ok, false);
  assertEqual(truck.immobilizedForReplenishment, false, "прерывание снимает неподвижность грузовика");
  assertEqual(unit.immobilizedForReplenishment, false, "прерывание снимает неподвижность получателя");
});

test("восстановление расчёта БпЛА после Surge в штатном темпе и пустой склад не детонирует", () => {
  const uav = L.createUavReadyingState({ uavId: "uav_rec", baseReadyingTurns: 2, tempoMode: "surge", crewFatigue: 68, surgeFatigueThreshold: 70 });
  L.stepUavReadying(uav, { landed: true, tempoMode: "surge", turns: 1 });
  assertEqual(uav.surgeExhausted, true);
  // Переключаем в sustained и даём отдохнуть
  L.stepUavReadying(uav, { tempoMode: "sustained", turns: 12 });
  assertEqual(uav.surgeExhausted, false, "расчёт восстановился в штатном темпе");
  assertEqual(uav.sortieReadinessMult, 1);

  const emptyDepot = L.createSupplyNode({ id: "d_empty", kind: "ammo_depot", position: { x: 0, y: 0 }, stock: { ammoRounds: 0, fuelL: 0 } });
  const h = L.evaluateSupplyHitAndCookoff(emptyDepot, { severity: "direct_hit" }, { rng: createRng(7) });
  assertEqual(h.secondaryDetonation, false, "пустой склад не даёт вторичную детонацию");
  assertEqual(h.cookoffProbability, 0);
  assertEqual(h.channelLost, false);
});

test("0 Math." + "random(, 0 DOM, 0 запрещённой аббревиатуры в src/logistics_economy.js и tests/logistics_deep.test.mjs", () => {
  const FORBIDDEN = String.fromCharCode(83, 86, 79);
  const FORBIDDEN_RU = String.fromCharCode(1057, 1042, 1054);
  for (const f of ["../src/logistics_economy.js", "./logistics_deep.test.mjs"]) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8");
    assert(!src.includes("Math." + "random("), f + ": Math.random");
    assert(!src.includes(FORBIDDEN) && !src.includes(FORBIDDEN_RU), f + ": запрещённая аббревиатура");
    assert(!/\b(document|window|navigator)\s*\./.test(src), f + ": DOM");
  }
});

let cur = "";
let passed = 0;
let failed = 0;
for (const r of results) {
  if (r.suite !== cur) { cur = r.suite; console.log("\n[" + cur + "]"); }
  if (r.ok) passed++; else failed++;
  console.log("  " + (r.ok ? "PASS" : "FAIL") + "  " + r.name);
  if (!r.ok) console.log(r.error.split("\n").slice(0, 6).map((l) => "        " + l).join("\n"));
}
console.log(`\n[logistics_deep] Итого: ${passed}/${results.length} пройдено, ${failed} провалено`);
process.exit(failed ? 1 : 0);
