import fs from "node:fs";
// tests/squad_combat.test.mjs — проверка поиндивидуальной боевой логики src/squad_combat.js.
import { generatePlatoon, createSoldier, inflictWound, refreshSoldierMedicalState, computeSoldierTraining, computeUnitOodaSeconds } from "../src/soldier_model.js";
import { createRng } from "../src/rng.js";
import { offsetMeters, azimuthDeg } from "../src/mgrs.js";
import { computeLineOfSight } from "../src/physical_los.js";
import {
  SQUAD_COMBAT_CONTRACT_VERSION, canSquadEngage, resolveSquadVolley, soldierAmmoFor,
  resolveSquadEngagement, resolveSoldierCover,
  resolveMultiSquadEngagement, resolveMeetingEngagementWithOoda, WEAPON_COMBAT_ROF, FIRE_INTENSITY_MODES, computeTurnAmmoExpenditure, combatRofFor, fireIntensityOf,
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
  // Предпосылка: стрелок бьёт в лобовую броню — разворачиваем танк к нему.
  tank.headingDeg = azimuthDeg(tank.position, rpg.position);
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


// ------------------------------------------------------------------ человек-в-человека, личное укрытие, ответный огонь

function personalAmmo(s) {
  const ids = [s.equipment?.primaryWeapon?.weaponId, s.secondaryWeaponId, s.loadout?.secondaryWeaponId].filter(Boolean);
  const out = {};
  for (const w of new Set(ids)) out[w] = soldierAmmoFor(s, w);
  return out;
}
function ammoMap(u) { const m = {}; for (const s of u.soldiers) m[s.id] = personalAmmo(s); return m; }
function ammoDelta(before, u) {
  const after = ammoMap(u);
  const d = {};
  for (const id of Object.keys(before)) {
    let n = 0;
    for (const w of Object.keys(before[id])) n += before[id][w] - (after[id][w] ?? 0);
    d[id] = n;
  }
  return d;
}
function platoonUnit(id, side, east, north, seed, sign = 1) {
  const p = generatePlatoon({ side, templateId: "mechanized_platoon", seed });
  const soldiers = p.soldiers.map((s, i) => ({ ...clone(s), position: pos(east + (i - p.soldiers.length / 2) * 4, north + (i % 3) * 3 * sign) }));
  return { id, name: id, side, position: pos(east, north), suppression: 0, soldiers };
}
const DANGEROUS = /machine_gun|grenadier|sniper|leader|commander|sergeant|atgm/;

test("человек-в-человека: взвод на взвод — конкретные стрелки по конкретным видимым бойцам, приоритет опасных целей", () => {
  const A0 = platoonUnit("Взвод ЗСУ", "zsu", 0, 0, 3, 1);
  const B0 = platoonUnit("Взвод РФ", "rf", 0, 220, 4, -1);
  assert(A0.soldiers.length >= 18 && B0.soldiers.length >= 18, "platoon sized");
  const aimed = {}; let shotsTotal = 0;
  for (let seed = 1; seed <= 30; seed++) {
    const A = clone(A0); const B = clone(B0);
    const e = resolveSquadEngagement(A, B, { seed });
    assert(e.ok, e.attackerVolley.reason);
    eq(e.contractVersion, "1.0.0");
    assert(e.attackerVolley.shots.length >= 18, "many individual shooters " + e.attackerVolley.shots.length);
    for (const sh of e.attackerVolley.shots) {
      const shooter = A.soldiers.find((s) => s.id === sh.shooterId);
      const tgt = B0.soldiers.find((s) => s.id === sh.targetSoldierId);
      assert(shooter && tgt, "shot names a concrete shooter and a concrete target soldier");
      assert(typeof sh.distM === "number" && sh.distM > 150 && sh.distM < 300, "individual distance " + sh.distM);
      if (sh.hit) eq(sh.victimId, sh.targetSoldierId, "hit lands on the aimed soldier, not a random pool member");
      aimed[tgt.billetId] = (aimed[tgt.billetId] || 0) + 1;
      shotsTotal++;
    }
    for (const c of e.attackerVolley.casualties) assert(B.soldiers.some((s) => s.id === c.victimId), "casualty belongs to side B");
  }
  // приоритет: опасные роли (пулемётчик, гранатомётчик, снайпер, командир) получают больше огня на одного бойца
  const countRole = (pred) => B0.soldiers.filter((s) => pred(s.billetId)).length;
  const sumRole = (pred) => Object.entries(aimed).filter(([b]) => pred(b)).reduce((n, [, v]) => n + v, 0);
  const dangPer = sumRole((b) => DANGEROUS.test(b)) / countRole((b) => DANGEROUS.test(b));
  const riflePer = sumRole((b) => b === "rifleman" || b === "senior_rifleman") / Math.max(1, countRole((b) => b === "rifleman" || b === "senior_rifleman"));
  assert(dangPer > riflePer * 1.15, `dangerous roles prioritized: ${dangPer.toFixed(2)} vs riflemen ${riflePer.toFixed(2)}`);
  assert(Object.keys(aimed).length >= 8, "fire is distributed, not stacked on one soldier: " + Object.keys(aimed).length);
  assert(shotsTotal > 0);
});

test("ответный огонь: уцелевшие бойцы B стреляют по конкретным бойцам A, тратят свой БК, наносят TCCC-ранения", () => {
  let returnShots = 0; let returnWounds = 0; const sev = new Set();
  for (let seed = 1; seed <= 30; seed++) {
    const A = platoonUnit("Взвод ЗСУ", "zsu", 0, 0, 3, 1);
    const B = platoonUnit("Взвод РФ", "rf", 0, 220, 4, -1);
    const a0 = ammoMap(A); const b0 = ammoMap(B);
    const e = resolveSquadEngagement(A, B, { seed });
    const ret = e.returnFireVolley;
    assert(ret.shots.length > 0, "defenders return fire, seed " + seed);
    returnShots += ret.shots.length;
    const dA = ammoDelta(a0, A); const dB = ammoDelta(b0, B);
    for (const sh of ret.shots) {
      assert(B.soldiers.some((s) => s.id === sh.shooterId), "return shooter is from side B");
      assert(A.soldiers.some((s) => s.id === sh.targetSoldierId), "return target is a concrete soldier of side A");
      eq(sh.returnFire, true);
      if (sh.hit) eq(sh.victimId, sh.targetSoldierId);
    }
    // расход БК совпадает с выстрелами каждой стороны
    const spentBy = (vol, d) => {
      const per = {};
      for (const sh of vol.shots) per[sh.shooterId] = (per[sh.shooterId] || 0) + sh.rounds;
      for (const id of Object.keys(d)) eq(d[id], per[id] || 0, "ammo decrement matches shots for " + id);
    };
    spentBy(e.attackerVolley, dA);
    spentBy(ret, dB);
    eq(e.ammoSpent.attacker, e.attackerVolley.ammoSpent);
    eq(e.ammoSpent.defender, ret.ammoSpent);
    assert(e.ammoSpent.defender > 0, "side B spent ammo");
    for (const c of ret.casualties) {
      returnWounds++;
      sev.add(c.severity);
      const v = A.soldiers.find((s) => s.id === c.victimId);
      assert(v, "return-fire casualty is on side A");
      assert(["light", "moderate", "severe"].includes(c.severity));
      eq(v.statuses.aidReceived, false, "aidReceived false");
      assert(v.statuses.wounds.length >= 1);
    }
    const retLogs = ret.logEntries;
    assert(retLogs.length > 0 && retLogs.every((l) => l.text.startsWith("Ответный огонь:")), "return logs marked");
    assert(e.logEntries.length === e.attackerVolley.logEntries.length + retLogs.length);
    // выбывшие / подавленные бойцы B не отвечают
    for (const sh of ret.shots) {
      const s = B.soldiers.find((x) => x.id === sh.shooterId);
      assert(s.statuses.woundLevel !== "severe", "severely wounded defender must not return fire");
    }
  }
  assert(returnShots > 0 && returnWounds > 0, "return fire inflicts wounds");
  assert(sev.size >= 2, "varied return-fire severities");
});

test("ответный огонь: тяжелораненые и подавленные защитники не отвечают; resolveSquadVolley с returnFire", () => {
  const A = platoonUnit("Взвод ЗСУ", "zsu", 0, 0, 5, 1);
  const B = platoonUnit("Взвод РФ", "rf", 0, 200, 6, -1);
  const severe = B.soldiers[3];
  inflictWound(severe, { severity: "severe", location: "torso" }); refreshSoldierMedicalState(severe);
  const sup = B.soldiers[5];
  sup.statuses.suppression = 90;
  const e = resolveSquadEngagement(clone(A), clone(B), { seed: 2 });
  const retIds = new Set(e.returnFireVolley.shots.map((s) => s.shooterId));
  assert(!retIds.has(severe.id), "severe defender silent");
  assert(!retIds.has(sup.id), "suppressed defender silent");
  assert(retIds.size > 5, "others return fire");

  const v1 = resolveSquadVolley(clone(A), clone(B), { seed: 9, returnFire: true });
  assert(v1.returnFire && Array.isArray(v1.returnFire.shots), "returnFire attached");
  eq(JSON.stringify(v1.shots), JSON.stringify(resolveSquadEngagement(clone(A), clone(B), { seed: 9 }).attackerVolley.shots), "resolveSquadVolley returnFire initial volley equals engagement volley");
  assert(v1.logEntries.some((l) => l.text.startsWith("Ответный огонь:")), "return logs appended");
  const v2 = resolveSquadVolley(clone(A), clone(B), { seed: 9, returnFire: true });
  eq(JSON.stringify(v1), JSON.stringify(v2), "deterministic with returnFire");
  eq(JSON.stringify(v1.shots), JSON.stringify(resolveSquadVolley(clone(A), clone(B), { seed: 9 }).shots), "initial volley identical with or without returnFire");
});

test("обратная совместимость: без returnFire — односторонний залп, сторона B не тратит БК", () => {
  const [a, b] = freshPair(200);
  const b0 = ammoMap(b);
  const r = resolveSquadVolley(a, b, { seed: 5 });
  assert(!("returnFire" in r), "no returnFire field");
  assert(!r.logEntries.some((l) => l.text.startsWith("Ответный огонь:")), "no return-fire logs");
  const dB = ammoDelta(b0, b);
  for (const id of Object.keys(dB)) eq(dB[id], 0, "defender ammo untouched");
  for (const s of a.soldiers) eq(s.statuses.wounds.length, 0, "attacker unwounded");
});

function coverStats(mode, seeds = 60) {
  const res = { open: { aimed: 0, hits: 0, sup: 0, severe: 0, pHit: [] }, hard: { aimed: 0, hits: 0, sup: 0, severe: 0, pHit: [] } };
  for (let seed = 1; seed <= seeds; seed++) {
    const shooters = ["rifleman", "rifleman", "rifleman", "rifleman", "machine_gunner", "sniper"].map((b, i) => soldier(b, "zsu", { position: pos((i - 2.5) * 5, 0) }));
    const openS = soldier("rifleman", "rf", { position: pos(-6, 200) });
    const hardS = soldier("rifleman", "rf", { position: pos(6, 200) });
    const ctx = { seed };
    if (mode === "soldier.cover") { openS.cover = "open"; hardS.cover = "trench"; }
    else if (mode === "building") { openS.cover = "open"; hardS.cover = "building"; }
    else if (mode === "coverBySoldierId") { openS.cover = "trench"; ctx.coverBySoldierId = new Map([[openS.id, "open"], [hardS.id, "trench"]]); }
    else if (mode === "coverBySoldierId-object") { ctx.coverBySoldierId = { [openS.id]: "open", [hardS.id]: { type: "dugout" } }; }
    else if (mode === "position") {
      openS.cover = undefined;
      ctx.coverAreas = [{ type: "trench", polygon: [pos(2, 196), pos(10, 196), pos(10, 204), pos(2, 204)] }];
    }
    const A = unit("A", "zsu", shooters, 0, 0);
    const B = unit("B", "rf", [openS, hardS], 0, 200);
    const r = resolveSquadVolley(A, B, ctx);
    for (const sh of r.shots) {
      const key = sh.targetSoldierId === openS.id ? "open" : sh.targetSoldierId === hardS.id ? "hard" : null;
      assert(key, "shot aimed at one of the two soldiers");
      res[key].aimed++;
      res[key].pHit.push(sh.pHit);
      if (sh.hit) {
        res[key].hits++;
        eq(sh.victimId, sh.targetSoldierId);
        if (sh.severity === "severe") res[key].severe++;
      }
      if (mode === "soldier.cover") eq(sh.targetCover, key === "open" ? "open" : "trench", "shot records target cover");
    }
    res.open.sup += openS.statuses.suppression;
    res.hard.sup += hardS.statuses.suppression;
  }
  return res;
}

test("индивидуальное укрытие внутри одного отделения: окоп/здание против открытого места", () => {
  for (const mode of ["soldier.cover", "building", "coverBySoldierId", "coverBySoldierId-object", "position"]) {
    const s = coverStats(mode);
    const avg = (a) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
    const po = avg(s.open.pHit); const ph = avg(s.hard.pHit);
    assert(s.open.aimed > s.hard.aimed * 1.5, `${mode}: exposed soldier draws more fire ${s.open.aimed} vs ${s.hard.aimed}`);
    assert(ph < po * 0.6, `${mode}: covered soldier much harder to hit pHit ${ph.toFixed(3)} vs ${po.toFixed(3)}`);
    assert(s.hard.hits * 3 < s.open.hits, `${mode}: far fewer hits on covered soldier ${s.hard.hits} vs ${s.open.hits}`);
    assert(s.hard.sup * 2 < s.open.sup, `${mode}: lower suppression on covered soldier ${s.hard.sup.toFixed(1)} vs ${s.open.sup.toFixed(1)}`);
    assert(s.hard.severe < s.open.severe, `${mode}: fewer severe wounds ${s.hard.severe} vs ${s.open.severe}`);
  }
  // resolveSoldierCover: приоритет источников
  const t = soldier("rifleman", "rf", { cover: "forest" });
  eq(resolveSoldierCover(t, { soldiers: [t] }, {}).cover.id, "forest");
  eq(resolveSoldierCover(t, { soldiers: [t] }, { coverBySoldierId: { [t.id]: "trench" } }).cover.id, "trench");
  const u = soldier("rifleman", "rf");
  eq(resolveSoldierCover(u, { soldiers: [u], cover: "building" }, {}).cover.id, "building", "unit fallback");
  eq(resolveSoldierCover(u, { soldiers: [u] }, {}).cover, null, "unspecified");
});

test("индивидуальная LOS: стрелки бьют только видимого бойца, боец за препятствием не поражается", () => {
  const shooters = [soldier("rifleman", "zsu", { position: pos(-5, 0) }), soldier("rifleman", "zsu", { position: pos(0, 0) }), soldier("machine_gunner", "zsu", { position: pos(5, 0) })];
  const hidden = soldier("rifleman", "rf", { position: pos(-40, 200) });
  const visible = soldier("rifleman", "rf", { position: pos(40, 200) });
  const wall = { type: "building", heightM: 12, polygon: [pos(-32, 90), pos(-8, 90), pos(-8, 110), pos(-32, 110)] };
  assert(!computeLineOfSight({ observer: pos(0, 0), target: pos(-40, 200), obstacles: [{ type: "building", startM: 95, endM: 115, heightM: 12 }] }).hasLOS, "sanity hidden");
  assert(computeLineOfSight({ observer: pos(0, 0), target: pos(40, 200), obstacles: [] }).hasLOS, "sanity visible");
  for (let seed = 1; seed <= 15; seed++) {
    const B = unit("B", "rf", [clone(hidden), clone(visible)], 0, 200);
    const r = resolveSquadVolley(unit("A", "zsu", clone(shooters), 0, 0), B, { seed, obstacles: [wall] });
    assert(r.ok, r.reason);
    eq(r.shots.length, 3, "all shooters fire at the visible soldier");
    for (const sh of r.shots) eq(sh.targetSoldierId, visible.id, "only visible target engaged");
    assert(!r.casualties.some((c) => c.victimId === hidden.id), "occluded soldier never hit");
    eq(B.soldiers[0].statuses.suppression, 0, "occluded soldier not suppressed by aimed fire");
  }
  // losByPair перекрывает LOS конкретной пары
  const B2 = unit("B", "rf", [clone(hidden), clone(visible)], 0, 200);
  const pair = {};
  for (const s of shooters) pair[`${s.id}|${visible.id}`] = false;
  const r2 = resolveSquadVolley(unit("A", "zsu", clone(shooters), 0, 0), B2, { seed: 3, losByPair: pair });
  for (const sh of r2.shots) eq(sh.targetSoldierId, hidden.id, "pair override hides the other soldier");
});

test("детерминизм двустороннего контакта и расход БК обеих сторон", () => {
  const run = (seed) => {
    const A = platoonUnit("A", "zsu", 0, 0, 8, 1);
    const B = platoonUnit("B", "rf", 0, 240, 9, -1);
    return resolveSquadEngagement(A, B, { seed });
  };
  eq(JSON.stringify(run(21)), JSON.stringify(run(21)), "same seed identical");
  assert(JSON.stringify(run(21)) !== JSON.stringify(run(22)), "different seeds differ");
  const e = run(4);
  assert(e.ammoSpent.attacker > 0 && e.ammoSpent.defender > 0, "both sides spend ammo");
  eq(e.ammoSpent.total, e.ammoSpent.attacker + e.ammoSpent.defender);
  eq(e.attackerVolley.ammoSpent, e.attackerVolley.shots.reduce((n, s) => n + s.rounds, 0));
  eq(e.returnFireVolley.ammoSpent, e.returnFireVolley.shots.reduce((n, s) => n + s.rounds, 0));
});

// ------------------------------------------------------------------ калибровка боя (задача 28)

const NINE = ["squad_leader", "senior_rifleman", "rifleman", "rifleman", "machine_gunner", "grenadier", "assistant_grenadier", "sniper", "rifleman"];
function squad9(id, side, east, north, extra = {}, soldierExtra = {}) {
  const soldiers = NINE.map((b, i) => soldier(b, side, { position: pos(east + (i - 4) * 4, north), ...soldierExtra }));
  return { id, name: id, side, position: pos(east, north), suppression: 0, soldiers, ...extra };
}
const isDeadS = (s) => s.alive === false || s.statuses?.casualtyStatus === "dead";
const isCapableS = (s) => !isDeadS(s) && s.statuses?.woundLevel !== "severe" && s.statuses?.consciousness !== "unconscious";
const isWoundedS = (s) => (s.statuses?.wounds?.length ?? 0) > 0;
function effectiveSuppression(u) {
  const live = u.soldiers.filter(isCapableS);
  if (!live.length) return 100;
  return live.reduce((a, s) => a + Math.max(s.statuses?.suppression ?? 0, u.suppression ?? 0), 0) / live.length;
}
function decaySuppression(u, amount) {
  u.suppression = Math.max(0, (u.suppression || 0) - amount);
  for (const s of u.soldiers) if (s.statuses) s.statuses.suppression = Math.max(0, (s.statuses.suppression || 0) - amount);
}

test("1 ствол = 1 ресурс за ход: firedSoldierIds (Set и Array) запрещает повторный полный залп", () => {
  for (const make of [() => new Set(), () => []]) {
    const fired = make();
    const A0 = squad9("A", "zsu", 0, 0); const B0 = squad9("B", "rf", 0, 250);
    const e1 = resolveSquadEngagement(clone(A0), clone(B0), { seed: 5, firedSoldierIds: fired });
    const size = fired instanceof Set ? fired.size : fired.length;
    eq(size, 18, "все 18 стволов обеих сторон отмечены");
    eq(e1.firedThisEngagement.length, 18);
    const A1 = clone(A0); const B1 = clone(B0);
    const e2 = resolveSquadEngagement(A1, B1, { seed: 6, firedSoldierIds: fired });
    eq(e2.attackerVolley.shots.length, 0, "A уже отстреляла — повторного залпа нет");
    eq(e2.returnFireVolley.shots.length, 0, "B уже отвечала — повторного ответа нет");
    eq(e2.ammoSpent.total, 0, "повторного расхода БК нет");
    assert(e2.attackerVolley.skipped.every((s) => s.reason === "already_fired"), "причина already_fired");
    assert(e2.logEntries.some((l) => /ресурс ствола уже израсходован/.test(l.text)), "русская запись журнала");
  }
});

test("resolveMultiSquadEngagement: оборона против 3 отделений — каждый ствол обороны стреляет не более раза за ход", () => {
  const D = squad9("D", "zsu", 0, 0, { cover: "trench" }, { posture: "dug_in", cover: "trench" });
  const A = [squad9("A1", "rf", -60, 250), squad9("A2", "rf", 0, 250), squad9("A3", "rf", 60, 250)];
  const fired = new Set();
  const m = resolveMultiSquadEngagement(A, D, { seed: 3, firedSoldierIds: fired });
  const retIds = m.engagements.flatMap((e) => e.result.returnFireVolley.shots.map((s) => s.shooterId));
  eq(new Set(retIds).size, retIds.length, "нет дублирования ответного огня");
  assert(retIds.length <= 9 && retIds.length >= 7, "оборона отвечает своими стволами: " + retIds.length);
  eq(m.shots.attackers, 27, "каждый атакующий стреляет своими стволами");
  eq(m.defenderAssignment.map((a) => a.defenderIds.length).join(","), "3,3,3", "стволы распределены поровну");
  const assigned = m.defenderAssignment.flatMap((a) => a.defenderIds);
  eq(new Set(assigned).size, 9, "каждый ствол назначен ровно одному атакующему");
  // расход БК обороны равен сумме выстрелов её ответного огня, без дублей
  const retAmmo = m.engagements.reduce((n, e) => n + e.result.returnFireVolley.ammoSpent, 0);
  eq(m.ammoSpent.defender, retAmmo);
  const perShooter = {};
  for (const e of m.engagements) for (const s of e.result.returnFireVolley.shots) perShooter[s.shooterId] = (perShooter[s.shooterId] || 0) + 1;
  assert(Object.values(perShooter).every((n) => n === 1), "один ствол — один ответ");
  eq(fired.size, 36, "27 атакующих + 9 обороняющихся стволов");
  // повторный вызов в том же ходу с тем же набором — никто не стреляет снова
  const again = resolveMultiSquadEngagement(A, D, { seed: 4, firedSoldierIds: fired });
  eq(again.ammoSpent.total, 0, "повторный вызов в том же ходу без огня");
  assert(/[А-Яа-яЁё]/.test(m.summary.text) && /не более одного раза/.test(m.summary.text), "русская сводка");
  for (const l of m.logEntries) assert(/[А-Яа-яЁё]/.test(l.text), "русский журнал: " + l.text);
  // без общего набора — детерминизм
  const A0 = [squad9("A1", "rf", -60, 250), squad9("A2", "rf", 0, 250), squad9("A3", "rf", 60, 250)]; const D0 = squad9("D", "zsu", 0, 0);
  const x = resolveMultiSquadEngagement(clone(A0), clone(D0), { seed: 8 });
  const y = resolveMultiSquadEngagement(clone(A0), clone(D0), { seed: 8 });
  eq(JSON.stringify(x.engagements), JSON.stringify(y.engagements), "детерминизм по seed");
});

test("WEAPON_COMBAT_ROF и FIRE_INTENSITY_MODES: расход БК АК-74 за 10-мин ход по режимам", () => {
  const ak = WEAPON_COMBAT_ROF.ak74;
  eq(ak.combatRofSingle, 40); eq(ak.combatRofBurst, 100); eq(ak.magSize, 30); eq(ak.carryAmmo, 180);
  for (const id of ["ak74m", "akm"]) { eq(WEAPON_COMBAT_ROF[id].combatRofSingle, 40); eq(WEAPON_COMBAT_ROF[id].combatRofBurst, 100); eq(WEAPON_COMBAT_ROF[id].carryAmmo, 180); }
  eq(WEAPON_COMBAT_ROF.rpk74.combatRofSingle, 50); eq(WEAPON_COMBAT_ROF.rpk74.combatRofBurst, 150); eq(WEAPON_COMBAT_ROF.rpk74.magSize, 45); eq(WEAPON_COMBAT_ROF.rpk74.carryAmmo, 450);
  for (const id of ["pk", "pkm", "pkt"]) eq(WEAPON_COMBAT_ROF[id].combatRofBurst, 250, id);
  eq(WEAPON_COMBAT_ROF.pkm.barrelLimit, 400); eq(WEAPON_COMBAT_ROF.pk.barrelLimit, 500); eq(WEAPON_COMBAT_ROF.pkt.barrelLimit, 500);
  const inRange = (v, [lo, hi], m) => assert(v >= lo && v <= hi, `${m}: ${v} вне [${lo}, ${hi}]`);
  inRange(WEAPON_COMBAT_ROF.m249.combatRofBurst, [100, 200], "M249");
  inRange(WEAPON_COMBAT_ROF.m240b.combatRofBurst, [120, 200], "M240B");
  inRange(WEAPON_COMBAT_ROF.mg3.combatRofBurst, [150, 250], "MG-3");
  inRange(WEAPON_COMBAT_ROF.mg42.combatRofBurst, [50, 100], "MG-42");
  for (const id of ["m4a1", "m16a2", "uar15", "scar_l", "scar_h", "hk416", "sig516"]) {
    inRange(WEAPON_COMBAT_ROF[id].combatRofSingle, [40, 45], id + " single");
    inRange(WEAPON_COMBAT_ROF[id].combatRofBurst, [90, 100], id + " burst");
  }
  inRange(WEAPON_COMBAT_ROF.rpg7.combatRofSingle, [4, 6], "РПГ-7");
  eq(WEAPON_COMBAT_ROF.lmp2017.combatRofSingle, 10, "60-мм миномёт");
  eq(combatRofFor("lmp-2017").combatRofSingle, 10, "алиас LMP-2017");

  eq(FIRE_INTENSITY_MODES.economical.labelRu, "Экономный");
  eq(FIRE_INTENSITY_MODES.normal.labelRu, "Обычный");
  eq(FIRE_INTENSITY_MODES.intensive.labelRu, "Интенсивный-подавляющий");
  eq(fireIntensityOf(undefined).id, "normal", "по умолчанию обычный");
  eq(fireIntensityOf("экономный").id, "economical");

  const eco = computeTurnAmmoExpenditure("ak74", { fireIntensity: "economical" }).rounds;
  const nor = computeTurnAmmoExpenditure("ak74").rounds;
  const inten = computeTurnAmmoExpenditure("ak74", { fireIntensity: "intensive" }).rounds;
  inRange(eco, [15, 20], "АК-74 экономный");
  inRange(nor, [30, 45], "АК-74 обычный");
  inRange(inten, [60, 90], "АК-74 интенсивный");
  eq(computeTurnAmmoExpenditure("ak74", { remainingAmmo: 12 }).rounds, 12, "ограничение остатком БК");
  eq(computeTurnAmmoExpenditure("ak74", { remainingAmmo: 0 }).rounds, 0);
  eq(computeTurnAmmoExpenditure("ak74", { turnDurationMin: 5 }).rounds, Math.round(nor / 2), "масштабирование по длительности хода");
  console.log(`      АК-74 за ход: экономный ${eco}, обычный ${nor}, интенсивный ${inten} патр.`);

  // фактический расход в бою совпадает с расчётом
  for (const [mode, lo, hi] of [["economical", 15, 20], ["normal", 30, 45], ["intensive", 60, 90]]) {
    const a = soldier("rifleman", "zsu");
    const A = unit("A", "zsu", [a], 0, 0);
    const B = unit("B", "rf", rifleSquad("rf"), 0, 200);
    const r = resolveSquadVolley(A, B, { seed: 2, fireIntensity: mode });
    const shot = r.shots.find((s) => s.shooterId === a.id);
    assert(shot, "стрелок вёл огонь");
    inRange(shot.rounds, [lo, hi], "боевой расход АК-74 " + mode);
  }
  const low = soldier("rifleman", "zsu", { ammo: 9 });
  const rl = resolveSquadVolley(unit("A", "zsu", [low], 0, 0), unit("B", "rf", rifleSquad("rf"), 0, 200), { seed: 2 });
  eq(rl.shots[0].rounds, 9, "в бою расход ограничен остатком БК");
  eq(low.ammo, 0);
});

test("режим интенсивности огня масштабирует исходящее подавление", () => {
  const sup = {};
  for (const mode of ["economical", "normal", "intensive"]) {
    let total = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const A = squad9("A", "zsu", 0, 0);
      const B = squad9("B", "rf", 0, 250);
      resolveSquadVolley(A, B, { seed, fireIntensity: mode });
      total += B.soldiers.reduce((n, s) => n + (s.statuses.suppression || 0), 0);
    }
    sup[mode] = total;
  }
  assert(sup.economical < sup.normal, `экономный подавляет меньше: ${sup.economical} vs ${sup.normal}`);
  assert(sup.intensive > sup.normal, `интенсивный подавляет больше: ${sup.intensive} vs ${sup.normal}`);
});

test("подготовленная оборона: dug_in + окоп получает заметно меньше подавления от стрелкового огня, чем открытая пехота", () => {
  const measure = (prepared) => {
    let unitSup = 0; let personal = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const D = prepared
        ? squad9("D", "zsu", 0, 0, { cover: "trench" }, { posture: "dug_in", cover: "trench" })
        : squad9("D", "zsu", 0, 0);
      const A = [squad9("A1", "rf", -60, 250), squad9("A2", "rf", 0, 250), squad9("A3", "rf", 60, 250)];
      for (const a of A) resolveSquadVolley(a, D, { seed: seed * 10 + A.indexOf(a) });
      unitSup += D.suppression;
      personal += D.soldiers.reduce((n, s) => n + (s.statuses.suppression || 0), 0);
    }
    return { unitSup: unitSup / 20, personal: personal / 20 };
  };
  const open = measure(false);
  const prep = measure(true);
  assert(prep.unitSup < open.unitSup * 0.6, `окоп режет подавление подразделения: ${prep.unitSup} vs ${open.unitSup}`);
  assert(prep.personal < open.personal * 0.5, `окоп режет личное подавление: ${prep.personal.toFixed(1)} vs ${open.personal.toFixed(1)}`);
  assert(prep.unitSup < 90, "оборона в окопе не подавлена до 90% на 1-м ходу");
});

/**
 * Эталон 3:1: 1 окопанное отделение (9 бойцов, dug_in + окоп) против 3 наступающих отделений (27 бойцов) на 250 м.
 * Каждый ход — resolveMultiSquadEngagement (1 ствол = 1 ресурс), затем спад подавления как в движке хода (5 под огнём).
 * Оборона удержала позицию, если она сохранила боеспособность и нанесла наступающим больше потерь
 * (выбывшие, при равенстве — раненые), чем понесла сама.
 */
function runDefenseBenchmark(seeds = 30, turns = 6) {
  const out = [];
  for (let seed = 1; seed <= seeds; seed++) {
    const D = squad9("DEF", "zsu", 0, 0, { cover: "trench" }, { posture: "dug_in", cover: "trench" });
    const A = [squad9("ATT1", "rf", -60, 250), squad9("ATT2", "rf", 0, 250), squad9("ATT3", "rf", 60, 250)];
    let t1 = null;
    for (let t = 1; t <= turns; t++) {
      const m = resolveMultiSquadEngagement(A, D, { seed: seed * 100 + t, firedSoldierIds: new Set() });
      const defShots = m.engagements.flatMap((e) => e.result.returnFireVolley.shots.map((s) => s.shooterId));
      if (t === 1) t1 = { suppression: effectiveSuppression(D), defenderShots: defShots.length, uniqueDefenderShots: new Set(defShots).size };
      for (const u of [D, ...A]) decaySuppression(u, 5);
    }
    const dW = D.soldiers.filter(isWoundedS).length;
    const aW = A.reduce((n, a) => n + a.soldiers.filter(isWoundedS).length, 0);
    const dLost = D.soldiers.filter((s) => !isCapableS(s)).length;
    const aLost = A.reduce((n, a) => n + a.soldiers.filter((s) => !isCapableS(s)).length, 0);
    const dCapable = D.soldiers.filter(isCapableS).length;
    let hold;
    if (dCapable < 5) hold = false;
    else if (aLost !== dLost) hold = aLost > dLost;
    else hold = aW > dW;
    out.push({ seed, hold, t1, dW, aW, dLost, aLost });
  }
  return out;
}

test("эталон обороны 3:1: окопанное отделение против трёх наступающих на 250 м — около 50/50 на 30 сидах", () => {
  const rows = runDefenseBenchmark(30, 6);
  assert(rows.length >= 20);
  const holds = rows.filter((r) => r.hold).length;
  const rate = holds / rows.length;
  const avg = (f) => rows.reduce((n, r) => n + f(r), 0) / rows.length;
  const t1Sup = avg((r) => r.t1.suppression);
  const t1Shots = avg((r) => r.t1.defenderShots);
  assert(rate >= 0.35 && rate <= 0.65, `доля удержания обороны ${(rate * 100).toFixed(1)}% вне 35–65%`);
  assert(t1Sup < 70, `подавление обороны на 1-м ходу ${t1Sup.toFixed(1)}%`);
  assert(rows.every((r) => r.t1.suppression < 90), "ни на одном сиде оборона не подавлена до 90% на 1-м ходу");
  assert(rows.every((r) => r.t1.defenderShots > 0), "оборона отвечает огнём на 1-м ходу");
  assert(rows.every((r) => r.t1.defenderShots === r.t1.uniqueDefenderShots), "стволы обороны не дублируются");
  const aCas = avg((r) => r.aW);
  assert(aCas >= 1.5, `наступающие несут заметные потери: ${aCas.toFixed(2)}`);
  assert(rows.filter((r) => r.aW > 0).length >= rows.length * 0.8, "потери наступающих почти на всех сидах");
  console.log(`      Эталон 3:1: сидов ${rows.length}, удержание обороны ${holds}/${rows.length} = ${(rate * 100).toFixed(1)}%; подавление обороны на 1-м ходу ${t1Sup.toFixed(1)}%, ответных стволов ${t1Shots.toFixed(1)}; раненые: наступающие ${aCas.toFixed(2)}, оборона ${avg((r) => r.dW).toFixed(2)}; выбывшие: наступающие ${avg((r) => r.aLost).toFixed(2)}, оборона ${avg((r) => r.dLost).toFixed(2)}`);
});


// ------------------------------------------------------------------ Блок 1: OODA-инициатива и выучка бойцов


const NINE_B = ["squad_leader", "rifleman", "rifleman", "machine_gunner", "grenadier", "assistant_grenadier", "rifleman", "rifleman", "rifleman"];
function svcSquad(id, side, east, north, serviceType, extra = {}) {
  const soldiers = NINE_B.map((b, i) => soldier(b, side, { serviceType, position: pos(east + (i - 4) * 4, north) }));
  return { id, name: id, side, position: pos(east, north), suppression: 0, soldiers, ...extra };
}

test("OODA-инициатива: более обученное / развёрнутое подразделение с СУО бьёт первым и подавляет противника до ответа", () => {
  const mkA = () => svcSquad("Медленные", "rf", 0, 200, "conscript");
  const mkB = () => svcSquad("Быстрые", "zsu", 0, 0, "contract");
  const ctxB = { fireControl: "radar_fcs", deployment: "deployed", position: "ambush" };
  const ctxA = { deployment: "marching" };
  const A0 = mkA(); const B0 = mkB();
  const oA = computeUnitOodaSeconds(A0, ctxA); const oB = computeUnitOodaSeconds(B0, ctxB);
  assert(oB < oA, "B быстрее по OODA: " + oB + " vs " + oA);
  let bFirstSup = 0; let aFirstSup = 0; let bFirstAShots = 0; let aFirstAShots = 0;
  for (let seed = 1; seed <= 12; seed++) {
    const r = resolveMeetingEngagementWithOoda(mkA(), mkB(), { seed, oodaCtxA: ctxA, oodaCtxB: ctxB });
    assert(r.ooda, "есть блок ooda");
    eq(r.ooda.firstShooterId, "Быстрые");
    eq(r.firstShooterId, "Быстрые");
    eq(r.ooda.firstShooter, "defender");
    eq(r.ooda.attackerId, "Медленные");
    eq(r.ooda.defenderId, "Быстрые");
    assert(r.ooda.oodaB < r.ooda.oodaA, "oodaB < oodaA");
    assert(r.ooda.advantageSec > 0, "advantageSec > 0");
    eq(r.fireOrder[0], "Быстрые");
    const oodaLog = r.logEntries.find((e) => e.text.includes("Инициатива по циклу OODA"));
    assert(oodaLog && /открывает огонь первым/.test(oodaLog.text) && oodaLog.text.includes("Быстрые"), "русский журнал инициативы");
    eq(r.logEntries[0], oodaLog, "запись об инициативе первая в журнале");
    const idxB = r.logEntries.findIndex((e) => e.text.startsWith("Быстрые → Медленные"));
    const idxA = r.logEntries.findIndex((e) => e.text.startsWith("Ответный огонь: Медленные → Быстрые"));
    assert(idxB > 0 && idxA > idxB, "залп B раньше ответа A");
    assert(r.returnFireVolley.shots.every((s) => !s.returnFire), "залп B — первый, не ответный");
    bFirstSup += r.attackerVolley.shots.length ? 1 : 0;
    bFirstAShots += r.attackerVolley.shots.length;

    // Та же пара, но B медленнее A: A стреляет первым, B отвечает.
    const r2 = resolveMeetingEngagementWithOoda(mkA(), mkB(), { seed, oodaCtxA: { position: "ambush", fireControl: "radar_fcs" }, oodaCtxB: { deployment: "marching", commanderAlive: false, fatigue: 1 } });
    eq(r2.ooda.firstShooterId, "Медленные");
    assert(r2.ooda.oodaA < r2.ooda.oodaB);
    aFirstAShots += r2.attackerVolley.shots.length;
  }
  assert(bFirstAShots < aFirstAShots, "под огнём первым медленная сторона A отвечает меньшим числом стволов: " + bFirstAShots + " vs " + aFirstAShots);
  void bFirstSup; void aFirstSup;
  // useOodaInitiative: true напрямую в resolveSquadEngagement
  const r3 = resolveSquadEngagement(mkA(), mkB(), { seed: 4, useOodaInitiative: true, returnFire: true, oodaCtxA: ctxA, oodaCtxB: ctxB });
  eq(r3.ooda.firstShooterId, "Быстрые");
  // детерминизм и JSON round-trip
  const dA = mkA(); const dB = mkB();
  const j1 = JSON.stringify(resolveMeetingEngagementWithOoda(clone(dA), clone(dB), { seed: 9, oodaCtxA: ctxA, oodaCtxB: ctxB }));
  const j2 = JSON.stringify(resolveMeetingEngagementWithOoda(clone(dA), clone(dB), { seed: 9, oodaCtxA: ctxA, oodaCtxB: ctxB }));
  eq(j1, j2);
  eq(JSON.stringify(JSON.parse(j1).ooda.firstShooterId), JSON.stringify("Быстрые"));
});

test("обратная совместимость: без useOodaInitiative атакующий стреляет первым, даже если его OODA хуже", () => {
  const A = svcSquad("Медленные", "rf", 0, 200, "conscript");
  const B = svcSquad("Быстрые", "zsu", 0, 0, "contract");
  const r = resolveSquadEngagement(A, B, { seed: 3, oodaCtxA: { deployment: "marching" }, oodaCtxB: { fireControl: "radar_fcs", position: "ambush" } });
  assert(!("ooda" in r), "без запроса нет блока ooda");
  assert(!r.logEntries.some((e) => e.text.includes("OODA")), "без запроса нет записи OODA");
  assert(r.attackerVolley.shots.every((s) => !s.returnFire), "A стреляет первым");
  assert(r.returnFireVolley.shots.every((s) => s.returnFire), "B отвечает");
  const idxA = r.logEntries.findIndex((e) => e.text.startsWith("Медленные → Быстрые"));
  const idxB = r.logEntries.findIndex((e) => e.text.startsWith("Ответный огонь: Быстрые → Медленные"));
  assert(idxA >= 0 && idxB > idxA, "порядок журнала прежний");
});

test("выучка: accuracyMult повышает вероятность попадания, suppressionResistMult снижает входящее подавление", () => {
  const run = (svcShooter, svcTarget) => {
    let pSum = 0; let n = 0; let hits = 0; let sup = 0;
    for (let seed = 1; seed <= 30; seed++) {
      const S = svcSquad("S", "zsu", 0, 0, svcShooter);
      const T = svcSquad("T", "rf", 0, 200, svcTarget);
      const r = resolveSquadVolley(S, T, { seed });
      for (const sh of r.shots) { pSum += sh.pHit; n++; }
      hits += r.hits;
      sup += T.soldiers.reduce((a, s) => a + (s.statuses?.suppression || 0), 0) + T.suppression;
    }
    return { p: pSum / n, hits, sup };
  };
  const vet = run("contract", "contract");
  const con = run("conscript", "contract");
  assert(vet.p > con.p, "обученные стрелки точнее: " + vet.p.toFixed(3) + " vs " + con.p.toFixed(3));
  assert(vet.hits > con.hits, "обученные стрелки дают больше попаданий: " + vet.hits + " vs " + con.hits);
  const vsVet = run("contract", "contract");
  const vsCon = run("contract", "conscript");
  assert(vsVet.sup < vsCon.sup, "обученные цели получают меньше подавления: " + vsVet.sup.toFixed(1) + " vs " + vsCon.sup.toFixed(1));
  const m = computeSoldierTraining({ serviceType: "contract" }).modifiers;
  assert(m.accuracyMult > computeSoldierTraining({ serviceType: "conscript" }).modifiers.accuracyMult);
});

test("нештатное оружие: офицер без штрафа, срочник со штрафом точности и скорострельности", () => {
  const mk = (billet, svc) => {
    const s = soldier(billet, "zsu", { serviceType: svc, position: pos(0, 0) });
    s.weaponId = "pkm";
    s.nonOrganicWeapon = true;
    s.combat = s.combat || {};
    return s;
  };
  const fire = (shooter) => {
    const U = unit("U", "zsu", [shooter], 0, 0);
    const T = svcSquad("T", "rf", 0, 200, "contract");
    return resolveSquadVolley(U, T, { seed: 2 });
  };
  const off = fire(mk("platoon_leader", "contract"));
  const con = fire(mk("rifleman", "conscript"));
  eq(off.shots.length, 1); eq(con.shots.length, 1);
  eq(off.shots[0].weaponId, "pkm"); eq(con.shots[0].weaponId, "pkm");
  eq(off.shots[0].weaponHandlingPenalty, false, "офицер без штрафа");
  eq(off.shots[0].weaponHandlingAccuracyMult, 1);
  eq(con.shots[0].weaponHandlingPenalty, true, "срочник со штрафом");
  eq(con.shots[0].weaponHandlingAccuracyMult, 0.65);
  eq(con.shots[0].weaponHandlingRofMult, 0.7);
  assert(con.shots[0].rounds < off.shots[0].rounds, "штраф скорострельности снижает расход: " + con.shots[0].rounds + " vs " + off.shots[0].rounds);
  assert(con.logEntries.some((e) => e.text.includes("Нештатное оружие без допуска")), "журнал о штрафе");
  assert(!off.logEntries.some((e) => e.text.includes("Нештатное оружие без допуска")), "у офицера нет штрафа в журнале");
  // через перечень оружия подразделения: чужое оружие
  const rs = soldier("rifleman", "zsu", { serviceType: "conscript", position: pos(0, 0) });
  rs.weaponId = "pkm";
  const U2 = unit("U2", "zsu", [rs], 0, 0, { unitWeapons: ["ak74", "pkm", "rpk74"] });
  // weaponId подменён на pkm, поэтому own включает pkm — проверяем через явную пометку контекста
  const r2 = resolveSquadVolley(U2, svcSquad("T2", "rf", 0, 200, "contract"), { seed: 2, nonOrganicWeapon: true });
  eq(r2.shots[0].weaponHandlingPenalty, true);
  // штатное оружие без пометок — без проверки
  const plain = resolveSquadVolley(unit("U3", "zsu", [soldier("rifleman", "zsu", { position: pos(0, 0) })], 0, 0), svcSquad("T3", "rf", 0, 200, "contract"), { seed: 2 });
  assert(!("weaponHandlingPenalty" in plain.shots[0]), "штатное оружие не помечается");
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
