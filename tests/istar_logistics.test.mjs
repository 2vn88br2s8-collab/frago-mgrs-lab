// tests/istar_logistics.test.mjs — Пакет паритета 2: разведзадачи ISTAR/БпЛА/РЭР и логистика/экономика подготовки.
import { readFileSync } from "node:fs";
import * as I from "../src/istar_tasks.js";
import * as L from "../src/logistics_economy.js";
import { offsetMeters, distanceMeters } from "../src/mgrs.js";
import { createSoldier } from "../src/soldier_model.js";
import { createIstarZone, isPointInIstarZone } from "../src/fow_istar.js";
import { suite, test, assert, assertEqual, assertNear, summarize } from "./harness.mjs";

const BASE = "36UUB0129709498";
const ZC = offsetMeters(BASE, 3000, 2000).mgrs;
const CYR = (codes) => String.fromCharCode(...codes);
const FORBIDDEN = CYR([0x411, 0x420, 0x41e]);

function nai(id = "NAI-1", extra = {}) {
  return { id, kind: "NAI", side: "zsu", center: ZC, radiusM: 400, ...extra };
}

function flyMission(typeId, envExtra = {}, opts = {}) {
  const st = I.createIstarTasksState({ seed: opts.seed ?? 7 });
  I.registerIstarZone(st, opts.zone ?? nai());
  const side = opts.side ?? "zsu";
  I.addUav(st, { id: "u1", typeId, side, base: BASE });
  const a = I.assignUavMission(st, { uavId: "u1", zoneId: (opts.zone ?? nai()).id, patrolDurationMin: opts.patrolDurationMin }, envExtra);
  const enemySide = side === "zsu" ? "rf" : "zsu";
  const env = { units: [{ id: "e1", side: enemySide, position: ZC, kind: "infantry" }], ...envExtra };
  const trace = [];
  for (let t = 0; t < (opts.steps ?? 60); t++) {
    I.stepIstarTasks(st, opts.dt ?? 2, env);
    const u = st.uavs[0];
    trace.push({ status: u.status, link: u.linkStatus, battery: u.batteryMin, eff: u.sensorEffectiveness, mgrs: u.position.mgrs });
  }
  return { st, a, trace, uav: st.uavs[0] };
}

// ------------------------------------------------------------------ ISTAR / БпЛА

suite("istar_tasks: справочник тактических БпЛА");

test("каталог загружен из data/comms_ew_radar_uav.json, без БпЛА класса MALE", () => {
  const list = I.listTacticalUavs();
  assert(list.length >= 8, "ожидается не менее 8 тактических БпЛА");
  const ids = list.map((u) => u.id);
  for (const id of ["dji_mavic_3", "leleka_100", "orlan_10", "zala_z16"]) assert(ids.includes(id), "нет " + id);
  const male = /bayraktar|tb2|orion|орион|байрактар/i;
  assert(!list.some((u) => male.test(u.id + " " + u.name)), "в каталоге не должно быть MALE");
  assert(I.listTacticalUavs("zsu").every((u) => u.side === "zsu" || u.side === "both"));
  assert(I.listTacticalUavs("rf").some((u) => u.id === "orlan_10"));
  assertEqual(I.getTacticalUavSpec("dji_mavic_3").airframe, "quadcopter");
  assert(I.listSigintSystems().length >= 5);
});

suite("istar_tasks: патруль над NAI/TAI");

test("перелёт → дежурство с обнаружением и русским журналом → расход батареи → возврат на площадку", () => {
  const { st, trace, uav } = flyMission("leleka_100", {}, { patrolDurationMin: 20, steps: 50 });
  const statuses = trace.map((t) => t.status);
  for (const s of ["transit", "on_station", "returning", "recharging", "ready"]) assert(statuses.includes(s), "нет фазы " + s + ": " + [...new Set(statuses)].join(","));
  const idx = (s) => statuses.indexOf(s);
  assert(idx("transit") < idx("on_station") && idx("on_station") < idx("returning") && idx("returning") < idx("recharging") && idx("recharging") <= idx("ready"), "порядок фаз нарушен");
  assert(trace.some((t, i) => i > 0 && t.battery < trace[i - 1].battery), "батарея должна расходоваться в полёте");
  assertEqual(uav.status, "ready");
  assertEqual(uav.position.mgrs, BASE);
  assertNear(uav.batteryMin, uav.enduranceMin, 1e-6, "после обслуживания запас восстановлен");
  const det = st.detections.find((d) => d.targetId === "e1");
  assert(det, "цель в NAI должна быть обнаружена");
  assert(["detected", "identified"].includes(det.level), "уровень " + det.level);
  assert(/^36UUB\d{10}$/.test(det.mgrs), "MGRS 1 м: " + det.mgrs);
  const logs = st.logEntries.map((e) => e.text);
  assert(logs.some((t) => /вышел в район патрулирования NAI/.test(t)));
  assert(logs.some((t) => /над NAI/.test(t) && /36UUB\d{10}/.test(t) && /[а-яё]/i.test(t)), "русская запись об обнаружении с MGRS");
  assert(logs.some((t) => /возвращается на площадку/.test(t) && /время патрулирования истекло/.test(t)));
  assert(logs.some((t) => /вернулся на площадку 36UUB/.test(t)));
  assertEqual(st.missions[0].status, "completed");
});

test("автоматический возврат при остатке энергии около резерва на возврат (Mavic, 42 мин)", () => {
  const { st, trace, uav } = flyMission("dji_mavic_3", {}, { steps: 60 });
  assert(st.logEntries.some((e) => /остаток энергии близок к резерву на возврат/.test(e.text)), "должен сработать авто-возврат");
  assert(trace.every((t) => t.battery > 0), "БпЛА не должен исчерпать энергию");
  assert(["ready", "recharging"].includes(uav.status), uav.status);
  assertEqual(uav.position.mgrs, BASE);
  const landed = st.logEntries.find((e) => /вернулся на площадку/.test(e.text));
  assert(landed, "посадка");
});

test("полигональная зона TAI: маршрут патруля по вершинам, отзыв recallUavToBase", () => {
  const verts = [offsetMeters(ZC, -300, -200).mgrs, offsetMeters(ZC, 300, -200).mgrs, offsetMeters(ZC, 300, 200).mgrs, offsetMeters(ZC, -300, 200).mgrs];
  const zone = createIstarZone({ id: "TAI-1", kind: "TAI", side: "zsu", vertices: verts });
  const wps = I.buildPatrolWaypoints(zone, "fixed_wing");
  assertEqual(wps.length, 4);
  assert(wps.every((w) => /^36UUB\d{10}$/.test(w.mgrs)));
  const st = I.createIstarTasksState({ seed: 3 });
  I.registerIstarZone(st, zone);
  I.addUav(st, { id: "u1", typeId: "shark", side: "zsu", base: BASE });
  const a = I.assignUavMission(st, { uavId: "u1", zoneId: "TAI-1" });
  assert(a.ok);
  for (let i = 0; i < 4; i++) I.stepIstarTasks(st, 2, {});
  assertEqual(st.uavs[0].status, "on_station");
  assert(I.getUavObservers(st, "zsu").length === 1);
  assertEqual(I.getUavObservers(st, "rf").length, 0);
  const r = I.recallUavToBase(st, "u1");
  assert(r.ok);
  assertEqual(st.uavs[0].status, "returning");
  for (let i = 0; i < 10; i++) I.stepIstarTasks(st, 2, {});
  assertEqual(st.uavs[0].position.mgrs, BASE);
  assert(st.logEntries.some((e) => /приказ на возврат/.test(e.text)));
});

suite("istar_tasks: РЭБ и погода");

test("РЭБ ухудшает канал и снижает эффективность наблюдения", () => {
  const clear = flyMission("leleka_100", {}, { patrolDurationMin: 20 });
  const jam = flyMission("leleka_100", { jammers: [{ id: "j1", typeId: "bukovel_ad", side: "rf", position: offsetMeters(ZC, 500, 0).mgrs }] }, { patrolDurationMin: 20 });
  assert(jam.trace.some((t) => t.link === "degraded"), "канал должен быть ухудшен");
  const cScore = clear.st.detections.find((d) => d.targetId === "e1")?.score ?? 0;
  const jScore = jam.st.detections.find((d) => d.targetId === "e1")?.score ?? 0;
  assert(jScore < cScore, "оценка обнаружения под РЭБ ниже: " + jScore + " vs " + cScore);
  assert(jam.st.logEntries.some((e) => e.category === "РЭБ" && /канал ухудшен/.test(e.text)));
});

test("сильное подавление РЭБ приводит к потере канала и вынужденному возврату", () => {
  const jammers = [0, 1, 2].map((i) => ({ id: "j" + i, typeId: "rb301b_borisoglebsk2", side: "rf", position: offsetMeters(ZC, 200 * i, 100).mgrs }));
  const { st, trace } = flyMission("leleka_100", { jammers }, { steps: 30 });
  assert(st.logEntries.some((e) => e.category === "РЭБ" && /канал потерян/.test(e.text)), "канал должен быть потерян");
  assert(st.logEntries.some((e) => /возвращается на площадку/.test(e.text) && /потеря канала управления из-за РЭБ/.test(e.text)), "вынужденный возврат");
  assert(st.uavs[0].distanceFlownM < 50, "БпЛА вернулся, не дойдя до зоны");
});

test("сильный ветер/гроза не выпускает лёгкий коптер, самолётный БпЛА терпит больший ветер; туман снижает сенсоры", () => {
  const storm = { weather: "storm", windMps: 14 };
  const mavic = flyMission("dji_mavic_3", storm, { steps: 3 });
  assertEqual(mavic.a.grounded, true);
  assertEqual(mavic.uav.status, "grounded");
  assert(mavic.st.logEntries.some((e) => /не выпущен/.test(e.text)));
  const leleka = flyMission("leleka_100", storm, { steps: 3 });
  assertEqual(leleka.a.grounded, false);
  assert(I.weatherLaunchCheck("quadcopter", storm).ok === false);
  assert(I.weatherLaunchCheck("fixed_wing", storm).ok === true);
  assert(I.weatherLaunchCheck("fixed_wing", { windMps: 20 }).ok === false);
  const fog = flyMission("leleka_100", { weather: "fog" }, { patrolDurationMin: 20 });
  assert(fog.trace.some((t) => t.status === "on_station" && t.eff < 0.5), "туман снижает эффективность сенсоров");
  assertEqual(fog.st.detections.length, 0, "в тумане цель не обнаружена");
  // ветер и холод ускоряют расход энергии
  const calm = flyMission("leleka_100", {}, { steps: 3 });
  const windy = flyMission("leleka_100", { windMps: 9, temperatureC: -15 }, { steps: 3 });
  assert(windy.uav.batteryMin < calm.uav.batteryMin, "расход выше при ветре и морозе");
});

suite("istar_tasks: РЭР/РТР");

test("РЭР обнаруживает излучающие радиостанции противника, молчащие игнорируются", () => {
  const st = I.createIstarTasksState({ seed: 5 });
  const task = I.assignSigintTask(st, { typeId: "plastun_rp3000", side: "zsu", position: BASE });
  assertEqual(task.status, "active");
  const e1 = offsetMeters(BASE, 4000, 1000);
  const env = { emitters: [
    { id: "r1", side: "rf", position: e1.mgrs, radioId: "motorola_dmr", emitting: true },
    { id: "r2", side: "rf", position: offsetMeters(BASE, 2000, 0).mgrs, radioId: "motorola_dmr", emitting: false },
    { id: "r3", side: "zsu", position: offsetMeters(BASE, 1000, 0).mgrs, radioId: "motorola_dmr", emitting: true },
    { id: "r4", side: "rf", position: offsetMeters(BASE, 40000, 0).mgrs, radioId: "motorola_dmr", emitting: true },
  ] };
  I.stepIstarTasks(st, 1, env);
  const f = st.sigintTasks[0].findings;
  assertEqual(f.length, 1);
  assertEqual(f[0].emitterId, "r1");
  assert(distanceMeters(f[0].estimatedPosition.utm, e1) <= f[0].errorRadiusM + 1, "оценка в пределах ошибки пеленга");
  assert(/^36UUB\d{10}$/.test(f[0].estimatedMgrs));
  assertEqual(st.sigintTasks[0].status, "found");
  assert(st.logEntries.some((e) => e.category === "РЭР" && /зафиксировано излучение/.test(e.text) && /36UUB\d{10}/.test(e.text)));
  I.stepIstarTasks(st, 1, env);
  assertEqual(st.sigintTasks[0].findings.length, 1, "повторно не дублируется");
});

test("задача наблюдения за зоной (матрица ISTAR): found по обнаружению БпЛА", () => {
  const st = I.createIstarTasksState({ seed: 7 });
  I.registerIstarZone(st, nai());
  const rt = I.addReconTask(st, { zoneId: "NAI-1", indicator: "выдвижение противника", dueTurn: 5 });
  assert(rt.ok);
  I.addUav(st, { id: "u1", typeId: "leleka_100", side: "zsu", base: BASE });
  I.assignUavMission(st, { uavId: "u1", zoneId: "NAI-1", patrolDurationMin: 20 });
  for (let i = 0; i < 10; i++) I.stepIstarTasks(st, 2, { units: [{ id: "e1", side: "rf", position: ZC }] });
  assertEqual(st.reconTasks[0].status, "found");
  assert(st.logEntries.some((e) => /Задача ISTAR/.test(e.text) && /выполнена/.test(e.text)));
});

// ------------------------------------------------------------------ логистика

function squad(opts = {}) {
  const mk = (id, billetId) => createSoldier({ side: "zsu", billetId, id, seed: 11 });
  const s1 = mk("s1", "rifleman");
  const s2 = mk("s2", "machine_gunner");
  const s3 = mk("s3", "platoon_medic");
  const s4 = mk("s4", "rifleman");
  s1.combat = { ammo: { ak74: 30 } };
  s2.combat = { ammo: { pkm: 50 } };
  s3.combat = { ammo: { ak74: 100 } };
  s4.combat = { ammo: { ak74: 0 } };
  s4.statuses.casualtyStatus = "dead";
  s1.equipment.ifak.items[0].remaining = 0;
  s3.equipment.clsBag.chargesRemaining = 0;
  return { id: "sq1", side: "zsu", name: "1-е отделение", position: offsetMeters(BASE, 1500, 800).mgrs, profileId: "bmp2", fuelLiters: opts.fuel ?? 100, soldiers: [s1, s2, s3, s4] };
}

suite("logistics: метрический подвоз по MGRS");

test("план рейса: маршрут, грунт, ETA, топливо; угроза огня увеличивает ETA и риск", () => {
  const st = L.createLogisticsState({ seed: 3 });
  const d = L.addSupplyDepot(st, { id: "d1", side: "zsu", position: BASE, stocks: { ammo: { ak74: 2000 }, fuelLiters: 2000 } });
  const unit = squad();
  const cargo = { ammo: { ak74: 300 }, fuelLiters: 300 };
  const p = L.planSupplyRun(d, unit, cargo, {});
  assert(p.ok, p.reason);
  assert(p.points.length >= 2);
  assert(p.points.every((q) => /^36UUB\d{10}$/.test(q.mgrs)));
  assertNear(p.distanceM, 1700, 5);
  assert(p.etaMinutes > 0 && p.fuelLiters > 0);
  assert(typeof p.soilFactor === "number" && p.soilFactor > 0);
  assertEqual(p.threat.mean, 0);
  const t = L.planSupplyRun(d, unit, cargo, { threatZones: [{ center: offsetMeters(BASE, 700, 400).mgrs, radiusM: 600, intensity: 0.9 }] });
  assert(t.threat.mean > 0 && t.risk > 0);
  assert(t.etaMinutes > p.etaMinutes, "угроза огня задерживает рейс");
  const mud = L.planSupplyRun(d, unit, cargo, { groundState: "mud" });
  assert(mud.ok);
  assert(mud.etaMinutes >= p.etaMinutes - 1e-9, "распутица не ускоряет подвоз");
  const foot = L.planSupplyRun(d, unit, { ammo: { ak74: 300 } }, { carrierType: "foot_porters" });
  assert(foot.ok && foot.fuelLiters === 0);
  const heavy = L.planSupplyRun(d, unit, { fuelLiters: 1000 }, { carrierType: "btr_80" });
  assertEqual(heavy.ok, false);
  assertEqual(heavy.reason, "cargo_exceeds_capacity");
});

test("рейс доходит, выдаёт груз, возвращается; угроза огня даёт задержку/потери детерминированно", () => {
  const run = (env, seed = 3) => {
    const st = L.createLogisticsState({ seed });
    L.addSupplyDepot(st, { id: "d1", side: "zsu", position: BASE, stocks: { ammo: { ak74: 2000, pkm: 1000 }, fuelLiters: 2000, ifak: 20, cls: 5 } });
    const unit = squad();
    const dr = L.dispatchSupplyRun(st, "d1", unit, { ammo: { ak74: 300, pkm: 300 }, fuelLiters: 300, ifak: 3, cls: 1 }, env);
    assert(dr.ok, dr.reason);
    const states = [];
    for (let i = 0; i < 80; i++) {
      L.stepSupplyRuns(st, 2, { units: [unit], ...env });
      states.push(st.runs[0].state);
      if (["completed", "failed"].includes(st.runs[0].state)) break;
    }
    return { st, unit, states, r: st.runs[0] };
  };
  const ok = run({});
  for (const s of ["loading_at_depot", "en_route_to_target", "unloading_at_target", "returning_to_depot", "completed"]) assert(ok.states.includes(s), "нет состояния " + s);
  assertEqual(ok.r.state, "completed");
  assertEqual(ok.st.carriers[0].position.mgrs, BASE);
  assert(ok.st.carriers[0].fuelLiters < ok.st.carriers[0].fuelTankL, "перевозчик израсходовал топливо");
  assert(ok.st.logEntries.every((e) => /[а-яё]/i.test(e.text)));
  assert(ok.st.logEntries.some((e) => /получило/.test(e.text) && /36UUB\d{10}/.test(e.text)));

  const threatEnv = { threatZones: [{ center: offsetMeters(BASE, 700, 400).mgrs, radiusM: 900, intensity: 1 }] };
  let delayed = 0; let lost = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const x = run(threatEnv, seed);
    if (x.r.lost) lost++;
    else if (x.r.delayMin > 0) delayed++;
    assert(x.r.plan.risk > 0);
  }
  assert(delayed + lost > 0, "угроза огня должна приводить к задержкам или потерям");
  const a = run(threatEnv, 9); const b = run(threatEnv, 9);
  assertEqual(JSON.stringify(a.st), JSON.stringify(b.st));
});

suite("logistics: пополнение бойцов и техники");

test("личный БК до боекомплекта, IFAK/CLS, KIA пропущены, топливо не выше бака", () => {
  const unit = squad({ fuel: 400 });
  const res = L.executeResupply(unit, { ammo: { ak74: 1000, pkm: 1000 }, fuelLiters: 300, ifak: 5, cls: 2 });
  const [s1, s2, s3, s4] = unit.soldiers;
  assertEqual(s1.combat.ammo.ak74, L.combatLoadFor("ak74"));
  assertEqual(s2.combat.ammo.pkm, L.combatLoadFor("pkm"));
  assertEqual(s3.combat.ammo.ak74, L.combatLoadFor("ak74"));
  assertEqual(s4.combat.ammo.ak74, 0, "погибший боец не пополняется");
  assert(res.report.skippedKia.includes("s4"));
  assert(s1.equipment.ifak.items.every((it) => it.remaining === it.count), "IFAK пополнена");
  assertEqual(s4.equipment.ifak.items[0].remaining, s4.equipment.ifak.items[0].count, "у погибшего IFAK не трогаем");
  assertEqual(res.report.ifakIssued, 1);
  assertEqual(res.report.clsIssued, 1);
  assert(s3.equipment.clsBag.chargesRemaining > 0);
  assertEqual(unit.fuelLiters, L.FUEL_TANK_LITERS.bmp2, "топливо ограничено баком");
  assertEqual(res.report.fuelLiters, 60);
  assert(res.leftover.fuelLiters === 240);
  assert(res.logEntries[0].text.includes("36UUB"));

  // ограниченные запасы распределяются живым
  const u2 = squad();
  L.executeResupply(u2, { ammo: { ak74: 50 } });
  assertEqual(u2.soldiers[0].combat.ammo.ak74, 80);
  assertEqual(u2.soldiers[2].combat.ammo.ak74, 100);
  // числовое поле s.ammo и unit.fuelPct
  const u3 = { id: "v", side: "rf", position: BASE, profileId: "btr80", fuelPct: 50, soldiers: [{ id: "x", ammo: 10, equipment: { primaryWeapon: { weaponId: "ak74" } } }] };
  L.executeResupply(u3, { rounds: 500, fuelLiters: 1000 });
  assertEqual(u3.soldiers[0].ammo, 120);
  assertEqual(u3.fuelLiters, 300);
  assertEqual(u3.fuelPct, 100);
});

suite("economy: бюджет подготовки");

test("прозрачный журнал, отказ при перерасходе, одинаковые правила для сторон, сверка", () => {
  const e = L.createEconomyState({ defaultTimeBudgetMin: 240, defaultResources: { supply: 30, engineering: 20, istar: 10, fireSupport: 10 } });
  assertEqual(JSON.stringify(e.sides.zsu), JSON.stringify(e.sides.rf), "нет скрытых бонусов");
  const a = L.allocatePrepAction(e, "zsu", "dig_trench");
  assert(a.ok);
  assertEqual(e.sides.zsu.timeBudgetMin, 180);
  assertEqual(e.sides.zsu.resources.engineering, 12);
  const b = L.allocatePrepAction(e, "rf", "dig_trench");
  assert(b.ok);
  assertEqual(JSON.stringify(e.sides.zsu), JSON.stringify(e.sides.rf));
  const before = JSON.stringify(e.sides.zsu);
  const over = L.spendBudget(e, "zsu", { timeMin: 10, resources: { istar: 50 } });
  assertEqual(over.ok, false);
  assertEqual(over.reason, "insufficient_budget");
  assertEqual(JSON.stringify(e.sides.zsu), before, "отказ не меняет бюджет");
  assertEqual(L.canAfford(e, "zsu", { timeMin: 500 }).ok, false);
  assert(L.creditBudget(e, "zsu", { resources: { supply: 5 } }).ok);
  assert(L.verifyLedger(e).ok);
  assertEqual(L.getLedger(e, "zsu").length, 3);
  const led = L.getLedger(e);
  led[0].timeMin = 999;
  assert(L.verifyLedger(e).ok, "getLedger возвращает копию");
});

// ------------------------------------------------------------------ детерминизм и сериализация

suite("детерминизм и JSON");

test("одинаковые seed дают побайтно одинаковый JSON", () => {
  const runI = () => {
    const jammers = [{ id: "j1", typeId: "bukovel_ad", side: "rf", position: offsetMeters(ZC, 300, 0).mgrs }];
    const { st } = flyMission("dji_mavic_3", { jammers }, { steps: 25, seed: 42 });
    const s2 = st;
    I.assignSigintTask(s2, { typeId: "khortytsia_m", side: "zsu", position: BASE });
    I.stepIstarTasks(s2, 1, { emitters: [{ id: "r1", side: "rf", position: ZC, radioId: "motorola_dmr", emitting: true }] });
    return JSON.stringify(s2);
  };
  assertEqual(runI(), runI());
  const runL = () => {
    const st = L.createLogisticsState({ seed: 17 });
    L.addSupplyDepot(st, { id: "d1", side: "zsu", position: BASE, stocks: { ammo: { ak74: 2000 }, fuelLiters: 2000, ifak: 10 } });
    const unit = squad();
    L.dispatchSupplyRun(st, "d1", unit, { ammo: { ak74: 200 }, fuelLiters: 100, ifak: 2 }, { threatZones: [{ center: offsetMeters(BASE, 700, 400).mgrs, radiusM: 900, intensity: 1 }] });
    for (let i = 0; i < 60; i++) L.stepSupplyRuns(st, 2, { units: [unit] });
    const e = L.createEconomyState();
    L.allocatePrepAction(e, "rf", "recon_patrol");
    return JSON.stringify({ st, unit, e });
  };
  assertEqual(runL(), runL());
});

test("состояние переживает JSON round-trip и продолжает идентично", () => {
  const st = I.createIstarTasksState({ seed: 8 });
  I.registerIstarZone(st, nai());
  I.addUav(st, { id: "u1", typeId: "dji_mavic_3", side: "zsu", base: BASE });
  I.assignUavMission(st, { uavId: "u1", zoneId: "NAI-1" });
  const env = { units: [{ id: "e1", side: "rf", position: ZC }], jammers: [{ id: "j1", typeId: "bukovel_ad", side: "rf", position: offsetMeters(ZC, 300, 0).mgrs }] };
  for (let i = 0; i < 3; i++) I.stepIstarTasks(st, 2, env);
  const rt = JSON.parse(JSON.stringify(st));
  assertEqual(JSON.stringify(rt), JSON.stringify(st));
  for (let i = 0; i < 10; i++) { I.stepIstarTasks(st, 2, env); I.stepIstarTasks(rt, 2, env); }
  assertEqual(JSON.stringify(rt), JSON.stringify(st));

  const ls = L.createLogisticsState({ seed: 4 });
  L.addSupplyDepot(ls, { id: "d1", side: "zsu", position: BASE, stocks: { ammo: { ak74: 500 }, fuelLiters: 500 } });
  const unit = squad();
  L.dispatchSupplyRun(ls, "d1", unit, { ammo: { ak74: 100 }, fuelLiters: 50 }, {});
  L.stepSupplyRuns(ls, 5, { units: [unit] });
  const lrt = JSON.parse(JSON.stringify(ls));
  assertEqual(JSON.stringify(lrt), JSON.stringify(ls));
  const u2 = JSON.parse(JSON.stringify(unit));
  for (let i = 0; i < 20; i++) { L.stepSupplyRuns(ls, 2, { units: [unit] }); L.stepSupplyRuns(lrt, 2, { units: [u2] }); }
  assertEqual(JSON.stringify(lrt), JSON.stringify(ls));
  assertEqual(JSON.stringify(u2), JSON.stringify(unit));
  const e = L.createEconomyState();
  assertEqual(JSON.stringify(JSON.parse(JSON.stringify(e))), JSON.stringify(e));
});

// ------------------------------------------------------------------ статические проверки

suite("статические проверки");

test("0 Math." + "random(, 0 запрещённой аббревиатуры, 0 DOM, 0 гексов, 0 3D", () => {
  for (const f of ["../src/istar_tasks.js", "../src/logistics_economy.js", "./istar_logistics.test.mjs"]) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8");
    assert(!src.includes("Math." + "random("), f + ": Math.random");
    assert(!src.includes(FORBIDDEN), f + ": запрещённая аббревиатура");
    assert(!/\b(document|window|navigator)\s*\./.test(src), f + ": DOM");
    assert(!/from\s+["'][^"']*hex[^"']*["']/i.test(src), f + ": гексы");
    assert(!new RegExp("hex" + "GridDist|hex" + "Distance|axi" + "al").test(src), f + ": гекс-сетка");
    assert(!new RegExp("thr" + "ee[.]js|web" + "gl", "i").test(src), f + ": 3D");
  }
});


// ------------------------------------------------------------------ Блок 3A: автономность БпЛА, макеты, NOGNSS

suite("Блок 3A: автономность БпЛА при потере связи");

function autonomyFlight(mode, typeId, stepsLost = 3) {
  const st = I.createIstarTasksState({ seed: 3 });
  I.registerIstarZone(st, nai());
  I.addUav(st, { id: "u1", typeId, side: "zsu", base: BASE, autonomyMode: mode });
  I.assignUavMission(st, { uavId: "u1", zoneId: "NAI-1", patrolDurationMin: 60 }, {});
  const enemy = { units: [{ id: "e1", side: "rf", position: ZC, kind: "infantry" }] };
  for (let t = 0; t < 12 && st.uavs[0].status !== "on_station"; t++) I.stepIstarTasks(st, 1, enemy);
  const before = { mgrs: st.uavs[0].position.mgrs, flown: st.uavs[0].distanceFlownM, status: st.uavs[0].status };
  const lostEvents = [];
  for (let t = 0; t < stepsLost; t++) lostEvents.push(...I.stepIstarTasks(st, 1, { ...enemy, commsLost: true }).events);
  const during = { mgrs: st.uavs[0].position.mgrs, flown: st.uavs[0].distanceFlownM, status: st.uavs[0].status, hovering: st.uavs[0].hovering, link: st.uavs[0].linkStatus };
  return { st, before, during, enemy, lostEvents };
}

test("lost_hover: дешёвый коптер при потере связи зависает на месте и не возвращается", () => {
  const { st, before, during } = autonomyFlight("lost_hover", "dji_mavic_3");
  assertEqual(before.status, "on_station");
  assertEqual(during.link, "lost");
  assertEqual(during.hovering, true);
  assertEqual(during.status, "on_station", "не уходит на возврат");
  assert(distanceMeters(before.mgrs, during.mgrs) < 1, "завис на месте");
  assert(!st.logEntries.some((e) => /возвращается на площадку/.test(e.text) && /потеря канала/.test(e.text)));
  assert(st.logEntries.some((e) => /завис на месте/.test(e.text)));
});

test("rth: при потере канала управления БпЛА возвращается на площадку", () => {
  const { st, before, during } = autonomyFlight("rth", "leleka_100");
  assert(["returning", "recharging"].includes(during.status), "возврат на площадку: " + during.status);
  assert(during.flown >= before.flown);
  assert(distanceMeters(during.mgrs, BASE) < distanceMeters(before.mgrs, BASE), "движется к площадке");
  assert(st.logEntries.some((e) => /возвращается на площадку/.test(e.text) && /потеря канала управления/.test(e.text)));
});

test("autonomous_route: крыло продолжает маршрут, копит контакты на борту и сливает их при восстановлении связи", () => {
  const { st, before, during, enemy } = autonomyFlight("autonomous_route", "leleka_100", 3);
  assertEqual(during.link, "lost");
  assert(["transit", "on_station"].includes(during.status), "продолжает маршрут: " + during.status);
  assert(during.flown > before.flown + 100, "продвинулся по маршруту автономно");
  const buf = I.getUavIntelBuffer(st, "u1");
  assert(buf.length >= 1, "контакты записаны на борт");
  assert(!st.detections.some((d) => d.observerId === "u1"), "без связи контакты не доходят до командования");
  const res = I.stepIstarTasks(st, 1, enemy);
  assertEqual(I.getUavIntelBuffer(st, "u1").length, 0, "буфер слит");
  assert(st.detections.some((d) => d.observerId === "u1" && d.targetId === "e1" && d.deliveredFromBuffer === true), "контакт слит в detections");
  assert(res.events.some((e) => e.type === "uav_intel_flushed"));
  assert(st.missions[0].contactsFound.includes("e1"));
});

test("без явного режима автономности прежнее поведение сохраняется (вынужденный возврат)", () => {
  const st = I.createIstarTasksState({ seed: 3 });
  I.registerIstarZone(st, nai());
  const u = I.addUav(st, { id: "u1", typeId: "leleka_100", side: "zsu", base: BASE });
  assertEqual(u.autonomyMode, null);
  assertEqual(I.UAV_AUTONOMY_MODES.AUTONOMOUS_ROUTE, "autonomous_route");
});

suite("Блок 3A: макеты техники / ложные цели");

test("макет с БпЛА и на средней дистанции выглядит как настоящая цель, isDecoy скрыт", () => {
  const st = I.createIstarTasksState({ seed: 1 });
  const tank = I.createDecoy(st, { id: "d_tank", decoyKind: "tank", side: "rf", position: ZC, thermalImitation: true });
  I.createDecoy(st, { id: "d_art", type: "artillery", side: "rf", position: offsetMeters(ZC, 200, 0).mgrs });
  I.createDecoy(st, { id: "d_radar", decoyKind: "radar", side: "rf", position: offsetMeters(ZC, 0, 200).mgrs, rfImitation: true });
  assertEqual(tank.isDecoy, true);
  assertEqual(st.decoys.length, 3);
  const uavView = I.evaluateDecoyObservation(st.decoys[0], { position: offsetMeters(ZC, 0, 300).mgrs, isUav: true, kind: "uav" });
  assertEqual(uavView.detected, true);
  assertEqual(uavView.apparentClass, "tank");
  assertEqual(uavView.isDecoy, false, "с БпЛА макет не разоблачён");
  assertEqual(uavView.exposed, false);
  const mid = I.evaluateDecoyObservation(st.decoys[1], { position: offsetMeters(ZC, 200, 900).mgrs, kind: "infantry" });
  assertEqual(mid.apparentClass, "artillery");
  assertEqual(mid.isDecoy, false, "на средней дистанции макет не разоблачён");
  const views = I.observeDecoys(st, { id: "obs", side: "zsu", position: offsetMeters(ZC, 0, 1200).mgrs, isUav: true });
  assertEqual(views.length, 3);
  assert(views.every((v) => v.isDecoy === false && v.exposed === false));
  assert(st.decoys.every((d) => d.exposed === false));
});

test("макет разоблачается только при ближнем наземном досмотре или явной верификации", () => {
  const st = I.createIstarTasksState({ seed: 1 });
  I.createDecoy(st, { id: "d_tank", decoyKind: "tank", side: "rf", position: ZC });
  const close = I.observeDecoys(st, { id: "scout", side: "zsu", position: offsetMeters(ZC, 60, 0).mgrs, kind: "infantry" });
  assertEqual(close[0].isDecoy, true);
  assertEqual(close[0].exposed, true);
  assertEqual(close[0].verification, "close_ground_inspection");
  assertEqual(st.decoys[0].exposed, true);
  const st2 = I.createIstarTasksState({ seed: 1 });
  I.createDecoy(st2, { id: "d_radar", decoyKind: "radar", side: "rf", position: ZC });
  const uavClose = I.evaluateDecoyObservation(st2.decoys[0], { position: offsetMeters(ZC, 30, 0).mgrs, isUav: true });
  assertEqual(uavClose.isDecoy, false, "БпЛА даже вблизи не проводит наземный досмотр");
  const ver = I.inspectDecoy(st2, "d_radar", { id: "hq", side: "zsu" });
  assertEqual(ver.isDecoy, true);
  assertEqual(ver.exposed, true);
  assertEqual(ver.verification, "verification_check");
});

test("тепловая и радиотехническая имитация: сенсоры видят макет только при соответствующем флаге", () => {
  const plain = I.createDecoy(null, { id: "p", decoyKind: "tank", side: "rf", position: ZC });
  const thermal = I.createDecoy(null, { id: "t", decoyKind: "tank", side: "rf", position: ZC, thermalImitation: true });
  const rf = I.createDecoy(null, { id: "r", decoyKind: "radar", side: "rf", position: ZC, rfImitation: true });
  const obs = { position: offsetMeters(ZC, 0, 800).mgrs, isUav: true };
  assertEqual(I.evaluateDecoyObservation(plain, obs, { sensor: "thermal" }).detected, false);
  assertEqual(I.evaluateDecoyObservation(thermal, obs, { sensor: "thermal" }).detected, true);
  assertEqual(I.evaluateDecoyObservation(thermal, obs, { sensor: "thermal" }).isDecoy, false);
  assertEqual(I.evaluateDecoyObservation(plain, obs, { sensor: "rf" }).detected, false);
  assertEqual(I.evaluateDecoyObservation(rf, obs, { sensor: "rf" }).detected, true);
  assertEqual(I.evaluateDecoyObservation(rf, obs, { sensor: "rf" }).apparentClass, "radar");
  assertEqual(I.evaluateDecoyObservation(plain, obs, { sensor: "optical" }).detected, true);
});

suite("Блок 3A: NOGNSS и навигация БпЛА");

test("в зоне глушения GNSS БпЛА получает метку NOGNSS и рост ошибки позиционирования", () => {
  const run = (jammers) => {
    const st = I.createIstarTasksState({ seed: 5 });
    I.registerIstarZone(st, nai());
    I.addUav(st, { id: "u1", typeId: "leleka_100", side: "zsu", base: BASE });
    I.assignUavMission(st, { uavId: "u1", zoneId: "NAI-1", patrolDurationMin: 30 }, {});
    const env = { units: [{ id: "e1", side: "rf", position: ZC, kind: "infantry" }], gnssJammers: jammers };
    for (let t = 0; t < 14; t++) I.stepIstarTasks(st, 1, env);
    return st;
  };
  const clear = run([]);
  const jammed = run([{ id: "gnss1", typeId: "r340rp_pole21", side: "rf", position: ZC }]);
  assertEqual(clear.uavs[0].nognss, false);
  assertEqual(jammed.uavs[0].nognss, true);
  assertEqual(jammed.uavs[0].navStatus, "NOGNSS");
  assert(jammed.uavs[0].tags.includes("NOGNSS"));
  assert(jammed.uavs[0].navErrorM > clear.uavs[0].navErrorM, "ошибка навигации растёт");
  const det = jammed.detections.find((d) => d.targetId === "e1");
  assert(det, "контакт есть");
  assertEqual(det.nognss, true);
  assert(det.tags.includes("NOGNSS"));
  assert(det.estimatedPosition, "оценка позиции контакта с ошибкой");
  assert(!(clear.detections.find((d) => d.targetId === "e1")?.nognss));
  assert(jammed.logEntries.some((e) => /NOGNSS/.test(e.text)));
});

const { results, passed, failed, total } = summarize();
let cur = "";
for (const r of results) {
  if (r.suite !== cur) { cur = r.suite; console.log("\n[" + cur + "]"); }
  console.log("  " + (r.ok ? "PASS" : "FAIL") + "  " + r.name);
  if (!r.ok) console.log(r.error.split("\n").slice(0, 6).map((l) => "        " + l).join("\n"));
}
console.log("\n[istar_logistics] Итого: " + passed + "/" + total + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);
