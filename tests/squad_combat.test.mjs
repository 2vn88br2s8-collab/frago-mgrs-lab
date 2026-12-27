import fs from "node:fs";
// tests/squad_combat.test.mjs — проверка поиндивидуальной боевой логики src/squad_combat.js.
import { generatePlatoon, createSoldier, inflictWound, refreshSoldierMedicalState } from "../src/soldier_model.js";
import { createRng } from "../src/rng.js";
import { offsetMeters } from "../src/mgrs.js";
import { computeLineOfSight } from "../src/physical_los.js";
import {
  SQUAD_COMBAT_CONTRACT_VERSION, canSquadEngage, resolveSquadVolley, soldierAmmoFor,
} from "../src/squad_combat.js";

let passed = 0; let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + "\n      " + String(e && e.message || e).split("\n").join("\n      ")); }
}
function assert(c, m) { if (!c) throw new Error(m || "assertion failed"); }
function eq(a, b, m) { if (a !== b) throw new Error(`${m || ""} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }

const BASE = { lat: 50.6025, lon: 30.1895 };
function pos(east, north) { const p = offsetMeters(BASE, east, north); return { lat: p.lat, lon: p.lon }; }

let uid = 0;
function soldier(billetId, side = "zsu", extra = {}) {
  uid++;
  const s = createSoldier({ side, billetId, seed: 1000 + uid, id: `${side}_${billetId}_t${uid}` });
  return Object.assign(s, extra);
}
function unit(id, side, soldiers, east, north, extra = {}) {
  return { id, name: id, side, position: pos(east, north), suppression: 0, soldiers, ...extra };
}
function rifleSquad(side = "zsu") {
  return ["squad_leader", "rifleman", "rifleman", "machine_gunner", "grenadier", "assistant_grenadier", "sniper"].map((b) => soldier(b, side));
}
function freshPair(distM = 200) {
  const a = unit("A", "zsu", rifleSquad("zsu"), 0, 0);
  const b = unit("B", "rf", rifleSquad("rf"), 0, distM);
  return [a, b];
}
const clone = (x) => structuredClone(x);

test("контракт 1.0.0 и форма ответа", () => {
  eq(SQUAD_COMBAT_CONTRACT_VERSION, "1.0.0");
  const [a, b] = freshPair();
  const chk = canSquadEngage(a, b);
  assert(typeof chk.ok === "boolean" && "reason" in chk && "rangeM" in chk && "ableShooters" in chk, "canSquadEngage shape");
  assert(chk.ok, "should engage: " + chk.reason);
  eq(chk.ableShooters, 7);
  const r = resolveSquadVolley(a, b, { seed: 5 });
  for (const k of ["ok", "reason", "rangeM", "shots", "hits", "casualties", "suppressionDelta", "ammoSpent", "logEntries"]) assert(k in r, "missing " + k);
  assert(Array.isArray(r.shots) && Array.isArray(r.logEntries));
  for (const e of r.logEntries) assert(typeof e.kind === "string" && typeof e.text === "string", "log entry shape");
  const same = canSquadEngage(a, { ...b, side: "zsu" });
  assert(!same.ok, "friendly fire must be refused");
});

test("совместимость с HUD: сгенерированный взвод, 6 стрелков", () => {
  const pA = generatePlatoon({ side: "zsu", templateId: "mechanized_platoon", anchorMgrs: "36UUB0129709498", seed: 11 });
  const pB = generatePlatoon({ side: "rf", templateId: "mechanized_platoon", anchorMgrs: "36UUB0149709498", seed: 22 });
  const uA = { id: "a", name: "1-е ЗСУ", side: "zsu", position: { lat: 50.5945, lon: 30.1955 }, soldiers: pA.soldiers.slice(0, 6) };
  const uB = { id: "b", name: "1-я РФ", side: "rf", position: { lat: 50.5960, lon: 30.1975 }, soldiers: pB.soldiers.slice(0, 6) };
  const chk = canSquadEngage(uA, uB);
  assert(chk.ok && chk.ableShooters === 6, JSON.stringify(chk));
  const r = resolveSquadVolley(uA, clone(uB), { rng: createRng(777) });
  assert(r.ok && r.shots.length === 6, "shots " + r.shots.length);
});

test("детерминизм: одинаковый seed — идентичный результат, разные seed — разные исходы", () => {
  const [a0, b0] = freshPair(250);
  const run = (seed) => resolveSquadVolley(clone(a0), clone(b0), { seed });
  const x = JSON.stringify(run(42)); const y = JSON.stringify(run(42));
  eq(x, y, "same seed");
  const outs = new Set();
  for (let s = 1; s <= 12; s++) outs.add(JSON.stringify(run(s).shots.map((q) => [q.hit, q.victimId, q.severity])));
  assert(outs.size > 1, "different seeds should vary outcomes");
});

test("каждый боец стреляет отдельно из штатного оружия, личный БК расходуется", () => {
  const [a, b] = freshPair(200);
  const before = a.soldiers.map((s) => soldierAmmoFor(s, s.equipment.primaryWeapon.weaponId));
  const r = resolveSquadVolley(a, b, { seed: 3 });
  const byWeapon = {};
  for (const sh of r.shots) byWeapon[sh.weaponId] = (byWeapon[sh.weaponId] || 0) + 1;
  eq(byWeapon.ak74, 4, "AK-74 shooters");
  eq(byWeapon.pkm, 1, "PKM");
  eq(byWeapon.rpg7, 1, "RPG-7");
  eq(byWeapon.svd, 1, "SVD");
  eq(new Set(r.shots.map((s) => s.shooterId)).size, 7, "distinct shooters");
  a.soldiers.forEach((s, i) => {
    const w = s.equipment.primaryWeapon.weaponId;
    const after = soldierAmmoFor(s, w);
    const fired = r.shots.find((q) => q.shooterId === s.id && q.weaponId === w);
    assert(fired, "soldier fired " + s.id);
    eq(before[i] - after, fired.rounds, "personal ammo decrement " + w);
    assert(fired.rounds > 0);
  });
  eq(r.ammoSpent, r.shots.reduce((n, s) => n + s.rounds, 0));
  const pkm = r.shots.find((s) => s.weaponId === "pkm"); const svd = r.shots.find((s) => s.weaponId === "svd");
  assert(pkm.rounds > svd.rounds, "PKM burst longer than SVD single shot");
});

test("ГП-25 как подствольное оружие стреляет отдельно", () => {
  const g = soldier("assistant_grenadier", "zsu", { secondaryWeaponId: "gp25" });
  const a = unit("A", "zsu", [g, soldier("rifleman")], 0, 0);
  const b = unit("B", "rf", rifleSquad("rf"), 0, 200);
  const r = resolveSquadVolley(a, b, { seed: 9 });
  const mine = r.shots.filter((s) => s.shooterId === g.id).map((s) => s.weaponId).sort();
  eq(JSON.stringify(mine), JSON.stringify(["ak74", "gp25"]));
  assert(soldierAmmoFor(g, "gp25") < 10, "GP-25 ammo spent");
});

test("индивидуальная дальность: АКС-74У не достаёт на 500 м, ПКМ и СВД достают", () => {
  const short = soldier("driver_mechanic", "zsu"); // АКС-74У, max 400
  const mg = soldier("machine_gunner", "zsu");
  const sn = soldier("sniper", "zsu");
  const a = unit("A", "zsu", [short, mg, sn], 0, 0);
  const b = unit("B", "rf", rifleSquad("rf"), 0, 500);
  const r = resolveSquadVolley(a, b, { seed: 4 });
  assert(r.ok, r.reason);
  assert(!r.shots.some((s) => s.shooterId === short.id), "AKS-74U must not fire at 500 m");
  assert(r.skipped.some((s) => s.shooterId === short.id && s.reason === "out_of_range"), "skip reason out_of_range");
  assert(r.shots.some((s) => s.shooterId === mg.id), "PKM fires at 500 m");
  assert(r.shots.some((s) => s.shooterId === sn.id), "SVD fires at 500 m");
  const [a2, b2] = freshPair(1500);
  const far = resolveSquadVolley(a2, b2, { seed: 4 });
  assert(!far.ok, "1500 m beyond all squad weapons");
  eq(far.ammoSpent, 0);
});

test("вероятность попадания падает с дистанцией", () => {
  const p = (d) => { const s = soldier("sniper"); const a = unit("A", "zsu", [s], 0, 0); const b = unit("B", "rf", rifleSquad("rf"), 0, d); return resolveSquadVolley(a, b, { seed: 1 }).shots[0].pHit; };
  const near = p(100); const mid = p(600); const far = p(1100);
  assert(near > mid && mid > far, `pHit should decrease: ${near} ${mid} ${far}`);
});

test("стойка цели влияет на силуэт: лёжа труднее поразить, чем стоя", () => {
  const mk = (stance) => {
    const s = soldier("rifleman"); const a = unit("A", "zsu", [s], 0, 0);
    const t = rifleSquad("rf").map((x) => ({ ...x, posture: stance }));
    const b = unit("B", "rf", t, 0, 200);
    return resolveSquadVolley(a, b, { seed: 1 }).shots[0].pHit;
  };
  assert(mk("prone") < mk("standing"), "prone target smaller silhouette");
  assert(mk("dug_in") < mk("prone") + 1e-9, "dug-in target least exposed");
});

test("тяжелораненые, без сознания, подавленные и без БК не стреляют; остальные стреляют", () => {
  const [a, b] = freshPair(200);
  const [sev, unc, sup, noammo, ok] = a.soldiers;
  inflictWound(sev, { severity: "severe", location: "torso" }); refreshSoldierMedicalState(sev);
  unc.statuses.consciousness = "unconscious";
  sup.statuses.suppression = 85;
  noammo.ammo = 0;
  const r = resolveSquadVolley(a, b, { seed: 8 });
  assert(r.ok, r.reason);
  const fired = new Set(r.shots.map((s) => s.shooterId));
  for (const s of [sev, unc, sup, noammo]) assert(!fired.has(s.id), "must not fire: " + s.id);
  const reason = (s) => r.skipped.find((k) => k.shooterId === s.id)?.reason;
  eq(reason(sev), "severe"); eq(reason(unc), "unconscious"); eq(reason(sup), "suppressed"); eq(reason(noammo), "no_ammo");
  assert(fired.has(ok.id), "healthy rifleman fires");
  eq(fired.size, 3);
  // среднее ранение снижает точность, но не запрещает огонь
  const m = soldier("rifleman"); inflictWound(m, { severity: "moderate" });
  const h = soldier("rifleman");
  const pm = resolveSquadVolley(unit("A", "zsu", [m], 0, 0), unit("B", "rf", rifleSquad("rf"), 0, 200), { seed: 2 }).shots[0];
  const ph = resolveSquadVolley(unit("A", "zsu", [h], 0, 0), unit("B", "rf", rifleSquad("rf"), 0, 200), { seed: 2 }).shots[0];
  assert(pm && pm.pHit < ph.pHit, "moderate wound reduces accuracy");
});

test("непрерывная LOS: препятствие physical_los блокирует стрелка, остальные стреляют", () => {
  // Здание-полигон перекрывает линию только одного стрелка, стоящего в стороне.
  const main = soldier("rifleman", "zsu", { position: pos(0, 0) });
  const flank = soldier("rifleman", "zsu", { position: pos(120, 0) });
  const a = unit("A", "zsu", [main, flank], 0, 0);
  const b = unit("B", "rf", rifleSquad("rf"), 0, 300);
  const building = { type: "building", heightM: 12, polygon: [pos(-20, 140), pos(20, 140), pos(20, 160), pos(-20, 160)] };
  const direct = computeLineOfSight({ observer: pos(0, 0), target: pos(0, 300), obstacles: [{ type: "building", startM: 140, endM: 160, heightM: 12 }] });
  assert(!direct.hasLOS, "sanity: building blocks direct line");
  const flankLos = computeLineOfSight({ observer: pos(120, 0), target: pos(0, 300), obstacles: [] });
  assert(flankLos.hasLOS, "sanity flank");
  const r = resolveSquadVolley(a, b, { seed: 6, obstacles: [building] });
  assert(r.ok, r.reason);
  assert(!r.shots.some((s) => s.shooterId === main.id), "blocked shooter skipped");
  assert(r.skipped.some((s) => s.shooterId === main.id && s.reason === "los_blocked"), "los_blocked reason");
  assert(r.shots.some((s) => s.shooterId === flank.id), "unblocked flank shooter fires");
  const all = resolveSquadVolley(a, b, { seed: 6, hasLos: false });
  assert(!all.ok && all.shots.length === 0, "global no LOS refuses");
  // Рельеф: гребень между сторонами
  const ridge = resolveSquadVolley(unit("A", "zsu", [soldier("rifleman")], 0, 0), unit("B", "rf", rifleSquad("rf"), 0, 300), {
    seed: 6, terrain: [{ distanceM: 0, elevationM: 0 }, { distanceM: 150, elevationM: 40 }, { distanceM: 300, elevationM: 0 }],
  });
  assert(!ridge.ok, "ridge blocks LOS: " + ridge.reason);
});

test("TCCC: попадания дают light/moderate/severe и aidReceived=false, подавление и мораль цели растут/падают", () => {
  const seen = new Set();
  let anyHit = false;
  for (let seed = 1; seed <= 40; seed++) {
    const [a, b] = freshPair(120);
    const r = resolveSquadVolley(a, b, { seed });
    assert(r.ok);
    assert(b.suppression > 0, "target unit suppression increases");
    assert(b.morale < 100, "target morale decreases");
    for (const c of r.casualties) {
      anyHit = true;
      assert(["light", "moderate", "severe"].includes(c.severity), "severity " + c.severity);
      seen.add(c.severity);
      const v = b.soldiers.find((s) => s.id === c.victimId);
      assert(v, "victim is a concrete target soldier");
      assert(v.statuses.wounds.length >= 1, "wound recorded");
      assert(["light", "moderate", "severe"].includes(v.statuses.woundLevel));
      eq(v.statuses.aidReceived, false, "aidReceived false");
    }
    for (const e of r.logEntries) assert(/[А-Яа-яЁё]/.test(e.text), "Russian log: " + e.text);
  }
  assert(anyHit, "some hits across seeds");
  assert(seen.size >= 2, "varied severities " + [...seen]);
  const [a, b] = freshPair(150);
  const r = resolveSquadVolley(a, b, { seed: 3 });
  const shotLogs = r.logEntries.filter((e) => /м, \d+ (патр|выстр)/.test(e.text));
  eq(shotLogs.length, r.shots.length, "per-shot log with weapon and distance");
  for (const s of r.shots) assert(shotLogs.some((e) => e.text.includes(s.shooterName) && e.text.includes(s.weaponLabelRu)), "log names shooter and weapon");
});

test("выбывшие бойцы цели не выбираются как жертвы", () => {
  const [a, b] = freshPair(150);
  const dead = b.soldiers[0]; dead.statuses.casualtyStatus = "dead"; dead.alive = false;
  for (let seed = 1; seed < 20; seed++) {
    const bb = clone(b);
    const r = resolveSquadVolley(clone(a), bb, { seed });
    assert(!r.casualties.some((c) => c.victimId === dead.id), "dead not targeted");
  }
});

function vehicle(id, side, profileId, crewBillets, east, north) {
  const crew = crewBillets.map((bl) => soldier(bl, side));
  return unit(id, side, crew, east, north, { kind: "vehicle", profileId });
}

test("техника: основное орудие и спаренный пулемёт ведут огонь раздельно, БК машины расходуется", () => {
  const tank = vehicle("T", "rf", "t72b", ["vehicle_commander_bmp", "gunner_operator", "driver_mechanic"], 0, 0);
  const inf = unit("B", "zsu", rifleSquad("zsu"), 0, 800);
  const r = resolveSquadVolley(tank, inf, { seed: 5 });
  assert(r.ok, r.reason);
  const ids = r.shots.map((s) => s.weaponId).sort();
  eq(JSON.stringify(ids), JSON.stringify(["2a46_125mm", "pkt_coax"]), "main gun + coax: " + ids);
  assert(tank.combat.ammoByWeapon["2a46_125mm"] < 39, "main gun ammo spent");
  assert(tank.combat.ammoByWeapon.pkt_coax < 2000, "coax ammo spent");
  // наводчик выбыл — командир берёт основное орудие, спаренный некому вести? Проверяем, что мёртвый экипаж не стреляет
  const dead = vehicle("T2", "rf", "bmp2", ["vehicle_commander_bmp", "gunner_operator", "driver_mechanic"], 0, 0);
  for (const c of dead.soldiers) { inflictWound(c, { severity: "severe" }); }
  const r2 = resolveSquadVolley(dead, clone(inf), { seed: 5 });
  assert(!r2.ok && r2.shots.length === 0, "incapacitated crew cannot fire");
});

test("стрелковое оружие не пробивает броню БТР/танка, РПГ и пушка пробивают по соотношению брони", () => {
  const stats = (shooterUnit, target, seeds = 60) => {
    let fired = 0, hits = 0, pen = 0, defl = 0, crewWounds = 0;
    for (let seed = 1; seed <= seeds; seed++) {
      const t = clone(target);
      const r = resolveSquadVolley(clone(shooterUnit), t, { seed });
      for (const s of r.shots) { fired++; if (s.hit) { hits++; if (s.penetrated) pen++; else if (s.penetrated === false) defl++; } }
      crewWounds += r.casualties.filter((c) => c.crew).length;
    }
    return { fired, hits, pen, defl, crewWounds };
  };
  const btr = vehicle("BTR", "rf", "btr80", ["vehicle_commander_btr", "btr_driver", "gunner_operator"], 0, 200);
  const rifles = unit("A", "zsu", [soldier("rifleman"), soldier("rifleman"), soldier("machine_gunner")], 0, 0);
  const sr = stats(rifles, btr);
  assert(sr.hits > 0, "rifles hit the BTR sometimes");
  eq(sr.pen, 0, "small arms never penetrate BTR armor");
  eq(sr.defl, sr.hits, "all small arms hits deflect");
  eq(sr.crewWounds, 0, "no crew wounds without penetration");
  const rpg = unit("R", "zsu", [soldier("grenadier")], 0, 0);
  const rp = stats(rpg, btr);
  assert(rp.pen > 0 && rp.pen === rp.hits, "RPG penetrates BTR on hit");
  assert(rp.crewWounds > 0, "penetration wounds crew");
  const tank = vehicle("T", "rf", "t72b", ["vehicle_commander_bmp", "gunner_operator", "driver_mechanic"], 0, 200);
  const rt = stats(rpg, tank);
  eq(rt.pen, 0, "RPG-7 (300 mm) does not penetrate T-72B frontal equivalent 500 mm");
  const gun = vehicle("G", "zsu", "bmp2", ["vehicle_commander_bmp", "gunner_operator", "driver_mechanic"], 0, 0);
  const gb = stats(gun, btr);
  assert(gb.pen > 0, "30 mm autocannon penetrates BTR");
  const gt = stats(gun, tank);
  eq(gt.pen, 0, "30 mm does not penetrate tank");
  // подавление экипажа даже без пробития
  const t2 = clone(btr);
  resolveSquadVolley(clone(rifles), t2, { seed: 1 });
  assert(t2.suppression > 0, "non-penetrating fire suppresses vehicle");
});

test("нет Math.random и запрещённой аббревиатуры в исходниках", () => {
  for (const f of ["../src/squad_combat.js", "./squad_combat.test.mjs"]) {
    const src = fs.readFileSync(new URL(f, import.meta.url), "utf8");
    assert(!src.includes("Math." + "random("), "Math.random in " + f);
    assert(!src.includes("\u0411\u0420\u041e"), "forbidden abbreviation in " + f);
  }
});

console.log(`\nИтого: ${passed}/${passed + failed} пройдено, ${failed} провалено`);
process.exit(failed ? 1 : 0);
