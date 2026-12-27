// tests/ai_commander.test.mjs — проверки честного ИИ-командира (Волна B1).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as AI from "../src/ai_commander.js";
import * as TE from "../src/turn_engine.js";
import { offsetMeters, distanceMeters, describePosition } from "../src/mgrs.js";
import { generatePlatoon, inflictWound } from "../src/soldier_model.js";
import { buildDoctrineBattleConfig, applyHostomelAoProfile, isPointInZone } from "../src/victory.js";
import { checkShooterLos } from "../src/squad_combat.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log("  PASS  " + name);
  } catch (e) {
    failed += 1;
    console.log("  FAIL  " + name + "\n        " + (e && e.stack ? e.stack.split("\n").slice(0, 5).join(" | ") : e));
  }
}

const ANCHOR = { lat: 50.6025, lon: 30.1895 };
const at = (e, n, base = ANCHOR) => { const p = offsetMeters(base, e, n); return { lat: p.lat, lon: p.lon }; };

function squad(side, anchor, seed, squadIds) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", anchorMgrs: describePosition(anchor).mgrs, seed });
  return p.soldiers.filter((s) => squadIds.includes(s.squadId));
}

function unit(id, side, pos, seed, squadIds, extra = {}) {
  return { id, name: id + " (" + side + ")", side, position: { ...pos }, soldiers: squad(side, pos, seed, squadIds), ...extra };
}

function mkState(units, extra = {}) {
  return TE.createGameState({ seed: 4242, units, ...extra });
}

const doctrine = applyHostomelAoProfile(buildDoctrineBattleConfig({ aoProfile: "hostomel_5km" }));

function orderOf(plan, id) { return plan.orders.find((o) => o.unitId === id); }
const cyr = /[А-Яа-яЁё]/;

console.log("ai_commander");

test("версия и экспорт API", () => {
  assert.equal(AI.AI_COMMANDER_VERSION, "1.0.0");
  for (const f of ["viewFor", "assessUnitCombatStatus", "planAiTurn", "applyAiOrders"]) assert.equal(typeof AI[f], "function", f);
});

test("детерминизм и JSON-сериализуемость плана", () => {
  const units = [
    unit("z1", "zsu", at(0, 0), 1, ["sq2"]),
    unit("r1", "rf", at(300, 2500), 2, ["sq1"]),
    unit("r2", "rf", at(-300, 2700), 3, ["sq2"]),
  ];
  const s1 = mkState(units, { objectives: doctrine.keyTerrainZones });
  const s2 = mkState(units, { objectives: doctrine.keyTerrainZones });
  const p1 = AI.planAiTurn(s1, "rf");
  const p2 = AI.planAiTurn(s2, "rf");
  assert.equal(JSON.stringify(p1), JSON.stringify(p2));
  assert.deepEqual(JSON.parse(JSON.stringify(p1)), p1);
  assert.equal(p1.version, "1.0.0");
  assert.equal(p1.side, "rf");
  assert.ok(p1.orders.length >= 2);
  for (const o of p1.orders) assert.ok(cyr.test(o.reason), "причина на русском: " + o.reason);
  // планирование не двигает ГПСЧ состояния
  const before = JSON.stringify(s1.rng.getState());
  AI.planAiTurn(s1, "rf");
  assert.equal(JSON.stringify(s1.rng.getState()), before);
});

test("честный viewFor: скрытый противник рядом не виден и не влияет на план", () => {
  const rfPos = at(0, 3000);
  const mk = (hiddenOffset) => {
    const hidden = at(hiddenOffset, 3000);
    return mkState([
      unit("r1", "rf", rfPos, 5, ["sq1"]),
      unit("z_hidden", "zsu", hidden, 6, ["sq2"]),
    ], { objectives: doctrine.keyTerrainZones });
  };
  const near = mk(150);
  const far = mk(10000);
  const v = AI.viewFor(near, "rf");
  assert.equal(v.detectedEnemies.length, 0, "скрытый противник не должен попадать в представление");
  assert.ok(!JSON.stringify(v).includes("z_hidden"), "id скрытого противника не должен утекать");
  assert.equal(v.friendlyUnits.length, 1);
  assert.equal(v.friendlyUnits[0].id, "r1");
  const pn = AI.planAiTurn(near, "rf");
  const pf = AI.planAiTurn(far, "rf");
  assert.equal(JSON.stringify(pn), JSON.stringify(pf), "план не должен зависеть от положения скрытого противника");
});

test("обнаружение через detectedEnemyIds / spottedEnemyIds / detectedBy / intel", () => {
  const s = mkState([
    unit("r1", "rf", at(0, 3000), 5, ["sq1"]),
    unit("z1", "zsu", at(200, 3000), 6, ["sq2"]),
    unit("z2", "zsu", at(-400, 3000), 7, ["sq3"]),
    unit("z3", "zsu", at(0, 3400), 8, ["hq"]),
    unit("z4", "zsu", at(600, 3000), 9, ["sq2"]),
  ]);
  s.units.find((u) => u.id === "r1").detectedEnemyIds = ["z1"];
  s.units.find((u) => u.id === "z2").detectedBy = ["rf"];
  s.units.find((u) => u.id === "r1").spottedEnemyIds = ["z3"];
  s.intel = { rf: { contacts: [{ unitId: "z4", position: s.units.find((u) => u.id === "z4").position, confirmed: true }] } };
  const v = AI.viewFor(s, "rf");
  assert.deepEqual(v.detectedEnemies.map((e) => e.id).sort(), ["z1", "z2", "z3", "z4"]);
  for (const e of v.detectedEnemies) {
    assert.ok(e.position && e.mgrs);
    assert.equal(e.fireTargetId, undefined);
    assert.equal(e.route, undefined);
    assert.equal(e.soldiers, undefined);
  }
  // неподтверждённый контакт не учитывается
  const s2 = mkState([unit("r1", "rf", at(0, 3000), 5, ["sq1"]), unit("z9", "zsu", at(100, 3000), 6, ["sq2"])]);
  s2.intel = { contacts: [{ unitId: "z9", confirmed: false }] };
  assert.equal(AI.viewFor(s2, "rf").detectedEnemies.length, 0);
});

test("совместимость с options.view (будущий fow_istar)", () => {
  const s = mkState([
    unit("r1", "rf", at(0, 3000), 5, ["sq1"]),
    unit("z_hidden", "zsu", at(120, 3000), 6, ["sq2"]),
    unit("z_seen", "zsu", at(0, 3250), 7, ["sq3"]),
  ], { objectives: doctrine.keyTerrainZones });
  const seen = s.units.find((u) => u.id === "z_seen");
  const v = AI.viewFor(s, "rf", { view: { detectedEnemies: [{ id: "z_seen", side: "zsu", position: seen.position }] } });
  assert.deepEqual(v.detectedEnemies.map((e) => e.id), ["z_seen"]);
  assert.equal(v.friendlyUnits.length, 1);
  const p = AI.planAiTurn(s, "rf", { view: { detectedEnemies: [{ id: "z_seen", side: "zsu", position: seen.position }] } });
  assert.equal(orderOf(p, "r1").fireTargetId, "z_seen");
  // пустое внешнее представление — противник не виден, даже если он рядом
  const p2 = AI.planAiTurn(s, "rf", { view: { detectedEnemies: [] } });
  assert.equal(orderOf(p2, "r1").fireTargetId, null);
  assert.ok(!JSON.stringify(p2).includes("z_hidden"));
});

test("выбор цели: видимая цель предпочтительнее закрытой препятствием", () => {
  const rPos = at(0, 3000);
  const blocked = at(0, 3250); // прямо на север, за зданием
  const visible = at(230, 3120);
  const building = { id: "b1", type: "building", heightM: 12, polygon: [at(-40, 3100), at(40, 3100), at(40, 3130), at(-40, 3130)] };
  const s = mkState([
    unit("r1", "rf", rPos, 5, ["sq1"]),
    unit("z_blocked", "zsu", blocked, 6, ["sq2"]),
    unit("z_visible", "zsu", visible, 7, ["sq3"]),
  ], { scene: { buildings: [building] } });
  const ctx = { scene: s.scene };
  assert.equal(checkShooterLos(rPos, blocked, null, null, ctx).hasLOS, false, "sanity: здание перекрывает LOS");
  assert.equal(checkShooterLos(rPos, visible, null, null, ctx).hasLOS, true, "sanity: вторая цель видна");
  s.units.find((u) => u.id === "r1").detectedEnemyIds = ["z_blocked", "z_visible"];
  const p = AI.planAiTurn(s, "rf");
  const o = orderOf(p, "r1");
  assert.equal(o.fireTargetId, "z_visible");
  assert.ok(cyr.test(o.reason));
});

test("координация: подавление + фланговый обход двумя подразделениями", () => {
  const s = mkState([
    unit("r1", "rf", at(-60, 3000), 5, ["sq1"]),
    unit("r2", "rf", at(80, 2960), 6, ["sq2"]),
    unit("z1", "zsu", at(0, 3250), 7, ["sq3"]),
  ]);
  for (const id of ["r1", "r2"]) s.units.find((u) => u.id === id).detectedEnemyIds = ["z1"];
  const p = AI.planAiTurn(s, "rf");
  const roles = p.orders.map((o) => o.role).sort();
  assert.ok(roles.includes("suppress"), "одно подразделение подавляет: " + roles);
  assert.ok(roles.includes("flank"), "второе подразделение обходит фланг: " + roles);
  const flank = p.orders.find((o) => o.role === "flank");
  assert.equal(flank.fireTargetId, "z1");
  assert.ok(flank.route && flank.route.points.length >= 1, "фланговый маршрут построен");
  assert.ok(["assault", "contact"].includes(flank.maneuverMode));
  const sup = p.orders.find((o) => o.role === "suppress");
  assert.equal(sup.fireTargetId, "z1");
  assert.equal(sup.tacticalAction, "suppress");
});

test("ключевая местность: маршрут к зоне, режимы манёвра, оборона внутри зоны", () => {
  const kt = doctrine.keyTerrainZones[0];
  const c = kt.center;
  const farPos = (() => { const p = offsetMeters(c, 0, -3200); return { lat: p.lat, lon: p.lon }; })();
  const midPos = (() => { const p = offsetMeters(c, 0, -1000); return { lat: p.lat, lon: p.lon }; })();
  const inPos = (() => { const p = offsetMeters(c, 20, 10); return { lat: p.lat, lon: p.lon }; })();
  const zFar = (() => { const p = offsetMeters(c, 0, 9000); return { lat: p.lat, lon: p.lon }; })();
  const mk = (rp, extra = {}) => mkState([
    unit("r1", "rf", rp, 5, ["sq1"], extra),
    unit("z1", "zsu", zFar, 6, ["sq2"]),
  ], { objectives: doctrine.keyTerrainZones, ao: doctrine.ao });
  const pf = AI.planAiTurn(mk(farPos), "rf");
  const of = orderOf(pf, "r1");
  const ktIds = doctrine.keyTerrainZones.map((z) => z.id);
  assert.ok(ktIds.includes(of.targetObjectiveId), JSON.stringify(pf.orders));
  const chosen = doctrine.keyTerrainZones.find((z) => z.id === of.targetObjectiveId);
  assert.equal(of.maneuverMode, "fast");
  assert.ok(of.route && of.route.points.length >= 2, "непрерывный маршрут");
  const last = of.route.points[of.route.points.length - 1];
  const chosenCenter = AI.viewFor(mk(farPos), "rf").objectives.find((o) => o.id === chosen.id).center;
  assert.ok(distanceMeters(last, chosenCenter) < (chosen.radiusM ?? 700) + 80, "маршрут ведёт в зону");
  const om = orderOf(AI.planAiTurn(mk(midPos), "rf"), "r1");
  assert.equal(om.maneuverMode, "contact");
  const orc = orderOf(AI.planAiTurn(mk(farPos, { role: "recon" }), "rf"), "r1");
  assert.equal(orc.maneuverMode, "stealth");
  const oi = orderOf(AI.planAiTurn(mk(inPos), "rf"), "r1");
  assert.ok(["defend", "overwatch"].includes(oi.tacticalAction) || oi.role === "defend", JSON.stringify(oi));
  assert.equal(oi.route, null);
  assert.ok(oi.sector && typeof oi.sector.azimuthDeg === "number");
  assert.ok(isPointInZone(inPos, kt));
});

test("оценка боеспособности по реальному составу бойцов", () => {
  const s = mkState([unit("r1", "rf", at(0, 3000), 5, ["sq1"])]);
  const u = s.units[0];
  const st = AI.assessUnitCombatStatus(u);
  assert.ok(st.totalSoldiers >= 5);
  assert.equal(st.readyCount, st.totalSoldiers);
  assert.equal(st.shouldWithdraw, false);
  assert.ok(st.totalAmmo > 0);
  assert.ok(st.maxRangeM >= 600);
  assert.equal(st.hasAntiArmor, true, "в отделении есть РПГ-7");
  const before = JSON.stringify(u);
  AI.assessUnitCombatStatus(u);
  assert.equal(JSON.stringify(u), before, "оценка не мутирует подразделение");
});

test("отход при сильном подавлении, тяжёлых потерях и без БК", () => {
  const mk = () => {
    const s = mkState([
      unit("r1", "rf", at(0, 3000), 5, ["sq1"]),
      unit("z1", "zsu", at(0, 3250), 6, ["sq2"]),
    ]);
    s.units.find((u) => u.id === "r1").detectedEnemyIds = ["z1"];
    return s;
  };
  // подавление
  const s1 = mk();
  s1.units.find((u) => u.id === "r1").suppression = 75;
  const o1 = orderOf(AI.planAiTurn(s1, "rf"), "r1");
  assert.equal(o1.maneuverMode, "withdraw", JSON.stringify(o1));
  assert.equal(o1.fireTargetId, null);
  assert.ok(o1.route && o1.route.points.length >= 1);
  const end1 = o1.route.points[o1.route.points.length - 1];
  const z1 = s1.units.find((u) => u.id === "z1").position;
  assert.ok(distanceMeters(end1, z1) > distanceMeters(s1.units[0].position, z1) + 200, "отход от угрозы");
  assert.ok(/отход/i.test(o1.reason) && cyr.test(o1.reason));
  // тяжёлые ранения реальных бойцов
  const s2 = mk();
  const r2u = s2.units.find((u) => u.id === "r1");
  const n = r2u.soldiers.length;
  for (let i = 0; i < Math.ceil(n * 0.7); i++) inflictWound(r2u.soldiers[i], { severity: "severe", location: "torso" });
  const st2 = AI.assessUnitCombatStatus(r2u);
  assert.ok(st2.readyCount / st2.totalSoldiers <= 0.4);
  assert.equal(st2.severeWoundedCount >= Math.ceil(n * 0.7), true);
  const o2 = orderOf(AI.planAiTurn(s2, "rf"), "r1");
  assert.equal(o2.maneuverMode, "withdraw", JSON.stringify(o2));
  // без БК
  const s3 = mk();
  const r3u = s3.units.find((u) => u.id === "r1");
  for (const so of r3u.soldiers) so.combat = { ammo: { [so.equipment.primaryWeapon.weaponId]: 0 } };
  assert.equal(AI.assessUnitCombatStatus(r3u).outOfAmmo, true);
  const o3 = orderOf(AI.planAiTurn(s3, "rf"), "r1");
  assert.equal(o3.maneuverMode, "withdraw", JSON.stringify(o3));
  assert.ok(/боекомплект/.test(o3.reason));
});

test("applyAiOrders: приказы игрока (ЗСУ) отклоняются, приказы РФ применяются", () => {
  const s = mkState([
    unit("r1", "rf", at(0, 3000), 5, ["sq1"]),
    unit("z1", "zsu", at(0, 9000), 6, ["sq2"]),
  ], { objectives: doctrine.keyTerrainZones });
  const zBefore = JSON.stringify(s.units.find((u) => u.id === "z1"));
  const plan = AI.planAiTurn(s, "rf");
  const forged = { side: "rf", orders: [...plan.orders, { unitId: "z1", side: "rf", maneuverMode: "withdraw", tacticalAction: "withdraw", route: null, reason: "подделка" }] };
  const res = AI.applyAiOrders(s, forged);
  assert.equal(res.ok, true);
  assert.ok(res.applied.some((a) => a.unitId === "r1"));
  assert.ok(res.skipped.some((a) => a.unitId === "z1"));
  assert.equal(JSON.stringify(s.units.find((u) => u.id === "z1")), zBefore);
  assert.equal(TE.isPlayerControllable(s.units.find((u) => u.id === "z1"), s.playerSide), true);
  assert.equal(TE.isPlayerControllable(s.units.find((u) => u.id === "r1"), s.playerSide), false);
  const r1 = s.units.find((u) => u.id === "r1");
  assert.ok(r1.route && r1.route.points.length >= 2);
  assert.ok(r1.etaMin > 0);
  assert.ok(s.log.some((l) => l.phase === "ai" && l.unitId === "r1" && cyr.test(l.text)));
  // массив приказов с явной стороной
  const res2 = AI.applyAiOrders(s, [{ unitId: "z1", maneuverMode: "fast" }], { side: "rf" });
  assert.equal(res2.applied.length, 0);
});

test("интеграция: planAiTurn -> applyAiOrders -> resolveTurn, движение и двусторонний огонь", () => {
  const kt = doctrine.keyTerrainZones[1] ?? doctrine.keyTerrainZones[0];
  const start = (() => { const p = offsetMeters(kt.center, 0, -2600); return { lat: p.lat, lon: p.lon }; })();
  const zc = describePosition(kt.center);
  const s2 = mkState([
    unit("r1", "rf", start, 5, ["sq1"]),
    unit("z1", "zsu", { lat: zc.lat, lon: zc.lon }, 6, ["sq2"]),
  ]);
  s2.objectives = doctrine.keyTerrainZones;
  const r = s2.units.find((u) => u.id === "r1");
  const p0 = { ...r.position };
  let moved = 0;
  let engagements = 0;
  for (let i = 0; i < 6; i++) {
    const plan = AI.planAiTurn(s2, "rf");
    AI.applyAiOrders(s2, plan);
    const rep = TE.resolveTurn(s2);
    moved += rep.movedUnits.filter((m) => m.unitId === "r1" && m.movedM > 0).length;
    engagements += rep.engagements.length;
  }
  assert.ok(distanceMeters(p0, r.position) > 500, "РФ продвинулась: " + Math.round(distanceMeters(p0, r.position)) + " м");
  assert.ok(moved >= 2, "движение минимум на двух ходах");
  assert.ok(engagements >= 1, "огневой контакт состоялся");
  assert.ok(s2.log.some((l) => l.phase === "ai" && cyr.test(l.text)), "журнал содержит решения ИИ");
  const ammoUsed = [...s2.units.find((u) => u.id === "z1").soldiers, ...r.soldiers].some((so) => so.combat && so.combat.ammo);
  assert.ok(ammoUsed, "огонь вёлся (БК учитывался)");
  JSON.parse(JSON.stringify(TE.serializeGameState(s2)));
});

test("статические проверки исходника", () => {
  const src = readFileSync(new URL("../src/ai_commander.js", import.meta.url), "utf8");
  assert.equal(src.includes("Math." + "random("), false);
  assert.equal(/\bwindow\b|\bdocument\b/.test(src), false);
  const forbidden = String.fromCharCode(0x411, 0x420, 0x41e);
  assert.equal(src.includes(forbidden), false);
  const tsrc = readFileSync(new URL("./ai_commander.test.mjs", import.meta.url), "utf8");
  assert.equal(tsrc.includes(forbidden), false);
  assert.equal(tsrc.includes("Math." + "random("), false);
});

console.log("\n[ai_commander] Итого: " + passed + "/" + (passed + failed) + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);
