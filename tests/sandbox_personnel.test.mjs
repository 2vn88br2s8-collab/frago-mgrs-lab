// Автономные тесты генератора личного состава режима «Полигон».
// Запуск: node tests/sandbox_personnel.test.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as P from "../src/sandbox_personnel.js";
import { describePosition, distanceMeters } from "../src/mgrs.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RANKS = JSON.parse(fs.readFileSync(path.join(ROOT, "data/ranks_roles.json"), "utf8"));
const NAMES = JSON.parse(fs.readFileSync(path.join(ROOT, "data/names_ua_rf.json"), "utf8"));
const results = [];
function test(name, fn) {
  try { fn(); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, error: e && e.stack ? e.stack : String(e) }); }
}
function assert(cond, msg = "assertion failed") { if (!cond) throw new Error(msg); }
function assertEqual(a, b, msg = "") { if (a !== b) throw new Error(msg + " expected " + JSON.stringify(b) + ", got " + JSON.stringify(a)); }
function assertThrows(fn, msg = "expected throw") { let t = false; try { fn(); } catch { t = true; } if (!t) throw new Error(msg); }
const J = (v) => JSON.stringify(v);
const POS = { lat: 50.6025, lon: 30.1895 };

/** Батальонный состав ~430 бойцов: список вызовов generateUnitPersonnel. */
function battalionSpec(prefix) {
  const units = [];
  units.push({ unitId: prefix + "_bn_hq", role: "hq", echelon: "section", count: 10 });
  units.push({ unitId: prefix + "_bn_staff", role: "staff", echelon: "section", count: 7 });
  for (let c = 1; c <= 3; c++) {
    units.push({ unitId: prefix + "_mr" + c + "_hq", role: "hq", echelon: "section", count: 9 });
    for (let p = 1; p <= 3; p++) for (let s = 1; s <= 3; s++) units.push({ unitId: prefix + "_mr" + c + "_p" + p + "_sq" + s, role: "mechanized", echelon: "squad", count: 10 });
  }
  units.push({ unitId: prefix + "_mort", role: "mortar", echelon: "platoon", count: 22 });
  units.push({ unitId: prefix + "_recon", role: "recon", echelon: "platoon", count: 28 });
  units.push({ unitId: prefix + "_at", role: "antitank", echelon: "platoon", count: 36 });
  units.push({ unitId: prefix + "_ad", role: "air_defense", echelon: "platoon", count: 16 });
  units.push({ unitId: prefix + "_log", role: "logistics", echelon: "company", count: 96 });
  return units.map((u) => ({ ...u, position: POS }));
}
function genBattalion(opts, prefix = "u") {
  const g = P.createPersonnelGenerator(opts);
  const all = [];
  for (const u of battalionSpec(prefix)) all.push(...g.generateUnitPersonnel(u));
  return { g, all };
}
function portraits(o, trail = "", out = []) {
  if (!o || typeof o !== "object") return out;
  for (const [k, v] of Object.entries(o)) {
    if (/portrait|avatar|photo|image|picture|face/i.test(k)) out.push(trail + "." + k);
    portraits(v, trail + "." + k, out);
  }
  return out;
}

test("Форма API: createPersonnelGenerator → { generateUnitPersonnel } → soldiers[]", () => {
  const g = P.createPersonnelGenerator({ seed: 20220224, side: "zsu", faction: "zsu" });
  assertEqual(typeof g.generateUnitPersonnel, "function");
  const s = g.generateUnitPersonnel({ unitId: "zsu_mr1_p1_sq1", role: "mechanized", echelon: "squad", count: 10, position: POS });
  assert(Array.isArray(s));
  assertEqual(s.length, 10);
  for (const x of s) {
    for (const k of ["id", "side", "faction", "fullName", "callsign", "age", "billetId", "rankId", "rankTitleRu", "attributes", "equipment", "statuses", "physics"]) assert(k in x, "missing " + k);
  }
  assertEqual(P.createPersonnelGenerator().side, "zsu", "default side");
  assertEqual(g.generateUnitPersonnel({ unitId: "empty", role: "mechanized", echelon: "squad", count: 0 }).length, 0);
  assertThrows(() => g.generateUnitPersonnel({ role: "mechanized", count: 3 }), "unitId required");
  assertThrows(() => g.generateUnitPersonnel({ unitId: "x", count: -1 }), "negative count");
  assertThrows(() => g.generateUnitPersonnel({ unitId: "x", count: 2.5 }), "fractional count");
  assertThrows(() => P.createPersonnelGenerator({ side: "nato" }), "bad side");
  assertThrows(() => P.createPersonnelGenerator({ faction: "rf" }), "bad faction");
});

test("Детерминизм: тот же seed → тот же состав, другой seed → другой", () => {
  for (const side of ["zsu", "rf"]) {
    const a = genBattalion({ seed: 20220224, side }).all;
    const b = genBattalion({ seed: 20220224, side }).all;
    const c = genBattalion({ seed: 20220225, side }).all;
    assertEqual(J(a), J(b), side + " same seed byte-identical");
    assert(J(a.map((s) => s.fullName)) !== J(c.map((s) => s.fullName)), side + " different seed differs");
    const str = genBattalion({ seed: "gostomel-1", side }).all;
    assertEqual(J(str), J(genBattalion({ seed: "gostomel-1", side }).all), "string seed");
  }
  // состав одного подразделения не зависит от того, какие другие подразделения генерировались раньше
  const g1 = P.createPersonnelGenerator({ seed: 9, side: "zsu" });
  const first = g1.generateUnitPersonnel({ unitId: "solo", role: "recon", echelon: "squad", count: 7, position: POS });
  const g2 = P.createPersonnelGenerator({ seed: 9, side: "zsu" });
  assertEqual(J(g2.generateUnitPersonnel({ unitId: "solo", role: "recon", echelon: "squad", count: 7, position: POS })), J(first));
});

test("ФИО и позывные уникальны внутри стороны на батальонном составе 300+", () => {
  for (const side of ["zsu", "rf"]) {
    const { all } = genBattalion({ seed: 7, side });
    assert(all.length >= 300, "size " + all.length);
    assertEqual(new Set(all.map((s) => s.fullName)).size, all.length, side + " unique names");
    assertEqual(new Set(all.map((s) => s.callsign)).size, all.length, side + " unique callsigns");
    assertEqual(new Set(all.map((s) => s.id)).size, all.length, side + " unique ids");
  }
  // повторный вызов с тем же unitId не создаёт дублей id
  const g = P.createPersonnelGenerator({ seed: 3, side: "zsu" });
  const a = g.generateUnitPersonnel({ unitId: "dup", role: "mechanized", echelon: "squad", count: 5 });
  const b = g.generateUnitPersonnel({ unitId: "dup", role: "mechanized", echelon: "squad", count: 5 });
  assertEqual(new Set([...a, ...b].map((s) => s.id)).size, 10);
  assertEqual(new Set([...a, ...b].map((s) => s.fullName)).size, 10);
});

test("id бойцов начинаются с unitId", () => {
  const { all } = genBattalion({ seed: 11, side: "rf" }, "rf_unit");
  for (const s of all) assert(s.id.startsWith("rf_unit"), s.id);
  const g = P.createPersonnelGenerator({ seed: 1 });
  const s = g.generateUnitPersonnel({ unitId: "zsu_p2_sq3", role: "mechanized", echelon: "squad", count: 3 });
  assertEqual(s[0].id, "zsu_p2_sq3_001");
  assert(s.every((x) => x.unitId === "zsu_p2_sq3" && x.squadId === "zsu_p2_sq3"));
});

test("side = сторона движка, faction = zsu; личности и снаряжение всегда ЗСУ", () => {
  const zsuNames = new Set(NAMES.zsu.surnames);
  const rfOnly = new Set(NAMES.rf.surnames.filter((n) => !zsuNames.has(n)));
  const zsuRanks = new Set(RANKS.sides.zsu.ranks.map((r) => r.rankId));
  const a = genBattalion({ seed: 2026, side: "zsu" }).all;
  const b = genBattalion({ seed: 2026, side: "rf" }).all;
  assert(a.every((s) => s.side === "zsu" && s.faction === "zsu"));
  assert(b.every((s) => s.side === "rf" && s.faction === "zsu"));
  for (const s of [...a, ...b]) {
    assert(zsuNames.has(s.surname), "ZSU surname " + s.surname);
    assert(!rfOnly.has(s.surname), "not RF-only surname");
    assert(zsuRanks.has(s.rankId), "ZSU rank " + s.rankId);
  }
  // стороны движка получают независимые потоки (seed + side), личности у обеих — из справочника ЗСУ
  assert(a.length === b.length && a.length >= 300);
});

test("ФИО, возраст и звание соответствуют должности", () => {
  const { all } = genBattalion({ seed: 5, side: "zsu" });
  for (const s of all) {
    const b = RANKS.billets[s.billetId];
    assert(b, "billet " + s.billetId);
    assertEqual(s.billetTitleRu, b.billetTitleRu);
    assert(b.ranks.zsu.allowed.includes(s.rankId), s.billetId + " rank " + s.rankId);
    assert(s.age >= b.ageRange[0] && s.age <= b.ageRange[1], s.billetId + " age " + s.age);
    assertEqual(s.fullName, s.surname + " " + s.firstName + " " + s.patronymic);
  }
});

test("Явные billets: массив id, { billetId, count }, объект; ровно count бойцов", () => {
  const g = P.createPersonnelGenerator({ seed: 4, side: "zsu" });
  const a = g.generateUnitPersonnel({ unitId: "e1", role: "mechanized", echelon: "squad", count: 3, billets: ["sniper", "machine_gunner", "grenadier"] });
  assertEqual(J(a.map((s) => s.billetId)), J(["sniper", "machine_gunner", "grenadier"]));
  const b = g.generateUnitPersonnel({ unitId: "e2", count: 5, billets: [{ billetId: "mortar_crew_leader", count: 1 }, { billetId: "mortar_loader", count: 2 }] });
  assertEqual(b.length, 5);
  assertEqual(J(b.slice(0, 3).map((s) => s.billetId)), J(["mortar_crew_leader", "mortar_loader", "mortar_loader"]));
  const c = g.generateUnitPersonnel({ unitId: "e3", count: 4, billets: { squad_leader: 1, rifleman: 5 } });
  assertEqual(J(c.map((s) => s.billetId)), J(["squad_leader", "rifleman", "rifleman", "rifleman"]));
  assertThrows(() => g.generateUnitPersonnel({ unitId: "e4", count: 1, billets: ["no_such_billet"] }), "unknown billet");
});

test("Должности по умолчанию по role и echelon (встроенные раскладки ОШС)", () => {
  const g = P.createPersonnelGenerator({ seed: 8, side: "zsu" });
  const ids = (spec) => g.generateUnitPersonnel({ unitId: "d_" + spec.role + "_" + spec.echelon + "_" + spec.count, position: POS, ...spec }).map((s) => s.billetId);
  const sq = ids({ role: "mechanized", echelon: "squad", count: 9 });
  assertEqual(sq[0], "squad_leader");
  assert(sq.includes("gunner_operator") && sq.includes("driver_mechanic") && sq.includes("machine_gunner") && sq.includes("grenadier"));
  const mortar = ids({ role: "mortar", echelon: "platoon", count: 16 });
  assertEqual(mortar[0], "platoon_leader");
  assert(mortar.includes("mortar_crew_leader") && mortar.includes("mortar_gunner") && mortar.includes("mortar_loader"));
  const recon = ids({ role: "recon", echelon: "squad", count: 7 });
  assertEqual(recon[0], "recon_squad_leader");
  assert(recon.includes("scout_sniper") && recon.includes("scout_radiotelephonist"));
  const at = ids({ role: "antitank", echelon: "platoon", count: 22 });
  assert(at.includes("atgm_crew") && at.includes("atgm_squad_leader"));
  const ad = ids({ role: "air_defense", echelon: "platoon", count: 16 });
  assert(ad.includes("manpads_crew") && ad.includes("manpads_squad_leader"));
  const hq = ids({ role: "hq", echelon: "section", count: 10 });
  assert(hq.includes("company_leader") && hq.includes("battalion_sergeant_major"));
  const armor = ids({ role: "armor", echelon: "platoon", count: 9 });
  assert(armor.includes("vehicle_commander_bmp") && armor.includes("driver_mechanic"));
  const pair = ids({ role: "recon", echelon: "fireteam", count: 2 });
  assertEqual(J(pair), J(["scout_sniper", "scout"]));
  // всегда ровно count, для всех ролей и эшелонов, включая неизвестные
  for (const role of [...P.SANDBOX_ROLES, "unknown_role", undefined]) {
    for (const echelon of [...P.SANDBOX_ECHELONS, undefined]) {
      for (const count of [1, 3, 12, 40]) {
        const list = g.generateUnitPersonnel({ unitId: "all", role, echelon, count });
        assertEqual(list.length, count, role + "@" + echelon + " count " + count);
        for (const s of list) assert(RANKS.billets[s.billetId], "known billet " + s.billetId);
      }
    }
  }
  for (const key of Object.keys(P.ROLE_ECHELON_BILLETS)) for (const b of P.ROLE_ECHELON_BILLETS[key]) assert(RANKS.billets[b], key + " billet " + b);
});

test("weapons: назначение оружия бойцам (формат штатных структур, строки, объект)", () => {
  const g = P.createPersonnelGenerator({ seed: 6, side: "zsu" });
  const s = g.generateUnitPersonnel({ unitId: "w1", role: "mechanized", echelon: "squad", count: 9, position: POS,
    weapons: [{ id: "ak74", count: 6, role: "primary" }, { id: "rpk74", count: 1, role: "support" }, { id: "rpg7_pg7vl", count: 1, role: "anti_armor" }, { id: "svd", count: 1, role: "secondary" }, { id: "kpvt_145", count: 1, role: "support" }] });
  const by = Object.fromEntries(s.map((x) => [x.billetId, x]));
  assertEqual(by.machine_gunner.equipment.primaryWeapon.weaponId, "rpk74");
  assertEqual(by.grenadier.equipment.primaryWeapon.weaponId, "rpg7_pg7vl");
  assertEqual(by.grenadier.assignedWeaponId, "rpg7_pg7vl");
  assertEqual(by.sniper.equipment.primaryWeapon.weaponId, "svd");
  assertEqual(by.squad_leader.equipment.primaryWeapon.weaponId, "ak74");
  assertEqual(by.machine_gunner.mapSymbol !== null, true);
  const t = g.generateUnitPersonnel({ unitId: "w2", role: "mechanized", echelon: "squad", count: 3, billets: ["rifleman", "rifleman", "rifleman"], weapons: ["pkm", "svd"] });
  assertEqual(J(t.map((x) => x.equipment.primaryWeapon.weaponId)), J(["pkm", "svd", "ak74"]));
  const o = g.generateUnitPersonnel({ unitId: "w3", role: "mechanized", echelon: "squad", count: 2, billets: ["rifleman", "rifleman"], weapons: { pkm: 1 } });
  assertEqual(o[0].equipment.primaryWeapon.weaponId, "pkm");
  const h = g.generateUnitPersonnel({ unitId: "w4", role: "hq", echelon: "section", count: 10, weapons: [{ id: "ak74", count: 8 }, { id: "pm_pistol", count: 2, role: "secondary" }] });
  assert(h.filter((x) => x.equipment.secondaryWeapon?.weaponId === "pm_pistol").length >= 2, "secondary pistols");
  assert(h.every((x) => x.equipment.primaryWeapon.weaponId === "ak74"), "secondary does not replace primary");
  const plain = g.generateUnitPersonnel({ unitId: "w5", role: "mechanized", echelon: "squad", count: 9, billets: ["grenadier"] });
  assertEqual(plain[0].equipment.primaryWeapon.weaponId, "rpg7", "without weapons: billet weapon");
  assertThrows(() => g.generateUnitPersonnel({ unitId: "w6", count: 1, weapons: ["laser_rifle"] }), "unknown weapon");
});

test("position: MGRS, { lat, lon }, { mgrs }, UTM, массив позиций", () => {
  const g = P.createPersonnelGenerator({ seed: 2, side: "zsu" });
  const anchor = describePosition(POS);
  for (const pos of [POS, anchor.mgrs, { mgrs: anchor.mgrs }, { ...anchor.utm }, { position: POS }]) {
    const s = g.generateUnitPersonnel({ unitId: "p", role: "mechanized", echelon: "squad", count: 9, position: pos });
    s.forEach((x, i) => {
      const d = distanceMeters(x.physics.pose, anchor);
      if (i === 0) assert(d < 1.5, "first soldier at anchor, d=" + d);
      assert(d <= 12, "soldier near anchor, d=" + d);
    });
  }
  const list = [{ lat: 50.60, lon: 30.19 }, { lat: 50.61, lon: 30.20 }];
  const s = g.generateUnitPersonnel({ unitId: "pl", role: "mechanized", echelon: "squad", count: 3, position: list });
  assert(distanceMeters(s[0].physics.pose, list[0]) < 1.5);
  assert(distanceMeters(s[1].physics.pose, list[1]) < 1.5);
  assert(distanceMeters(s[2].physics.pose, list[0]) < 1.5);
  const dflt = g.generateUnitPersonnel({ unitId: "pd", role: "mechanized", echelon: "squad", count: 1 });
  assert(distanceMeters(dflt[0].physics.pose, "36UUB0129709498") < 1.5, "default AO anchor");
  assertThrows(() => g.generateUnitPersonnel({ unitId: "px", count: 1, position: { foo: 1 } }), "bad position");
});

test("serviceType генератора учитывается существующей моделью типа службы", () => {
  for (const st of ["volunteer", "conscript", "contract", "mobilized"]) {
    const { all } = genBattalion({ seed: 12, side: "rf", serviceType: st });
    assert(all.every((s) => s.serviceType === st), "serviceType " + st);
    assert(all.every((s) => typeof s.trainingTier === "string" && typeof s.trainingScore === "number"));
  }
  const { all } = genBattalion({ seed: 12, side: "zsu" });
  const lower = new Set(all.filter((s) => !["contract"].includes(s.serviceType)).map((s) => s.serviceType));
  assert(lower.size >= 2, "default mix of service types");
  assertThrows(() => P.createPersonnelGenerator({ seed: 1, serviceType: "reservist" }), "bad serviceType");
});

test("Без портретов, JSON-сериализуемо", () => {
  const { all } = genBattalion({ seed: 13, side: "rf" });
  for (const s of all) {
    assertEqual(portraits(s).length, 0, "portrait field");
    const rt = JSON.parse(J(s));
    assertEqual(rt.side, "rf");
    assertEqual(rt.faction, "zsu");
  }
});

test("Модуль не зависит от /workspace/wargamer-lab во время выполнения", () => {
  const src = fs.readFileSync(path.join(ROOT, "src/sandbox_personnel.js"), "utf8");
  assert(!/wargamer-lab/.test(src.replace(/\/\/.*$/gm, "")), "no runtime wargamer-lab path");
  assert(!/from\s+["'][^"']*wargamer/.test(src));
});

// ---------- сохранение кампании: штатные места, existingSoldiers, пополнение ----------

test("buildBilletSlots: slotId = unitId#n, та же раскладка, что у generateUnitPersonnel", () => {
  const slots = P.buildBilletSlots({ unitId: "zsu_mr1_p1_sq1", role: "mechanized", echelon: "squad", count: 9 });
  assertEqual(slots.length, 9);
  slots.forEach((x, i) => {
    assertEqual(x.slotId, "zsu_mr1_p1_sq1#" + (i + 1));
    assert(RANKS.billets[x.billetId], "billet " + x.billetId);
  });
  assertEqual(slots[0].billetId, "squad_leader");
  assertEqual(J(P.buildBilletSlots({ unitId: "u", role: "mortar", echelon: "platoon", count: 30 }).map((x) => x.billetId)),
    J(P.createPersonnelGenerator({ seed: 1 }).generateUnitPersonnel({ unitId: "u", role: "mortar", echelon: "platoon", count: 30 }).map((s) => s.billetId)));
  const ex = P.buildBilletSlots({ unitId: "e", count: 4, billets: ["sniper", { billetId: "rifleman", count: 2 }] });
  assertEqual(J(ex), J([{ slotId: "e#1", billetId: "sniper" }, { slotId: "e#2", billetId: "rifleman" }, { slotId: "e#3", billetId: "rifleman" }, { slotId: "e#4", billetId: "rifleman" }]));
  assertEqual(P.buildBilletSlots({ unitId: "z", count: 0 }).length, 0);
  assertThrows(() => P.buildBilletSlots({ count: 1 }));
  for (const side of ["zsu", "rf"]) {
    const g = P.createPersonnelGenerator({ seed: 21, side });
    for (const u of battalionSpec("s")) {
      const soldiers = g.generateUnitPersonnel(u);
      const want = P.buildBilletSlots(u);
      assertEqual(J(soldiers.map((s) => ({ slotId: s.slotId, billetId: s.billetId }))), J(want), u.unitId);
    }
  }
});

test("existingSoldiers: их id, ФИО и позывные заняты", () => {
  const base = genBattalion({ seed: 31, side: "zsu" }).all;
  assert(base.length >= 300);
  const saved = JSON.parse(J(base));
  const g = P.createPersonnelGenerator({ seed: 31, side: "zsu", existingSoldiers: saved });
  const fresh = [];
  for (const u of battalionSpec("n")) fresh.push(...g.generateUnitPersonnel(u));
  const names = new Set(saved.map((s) => s.fullName));
  const calls = new Set(saved.map((s) => s.callsign));
  const ids = new Set(saved.map((s) => s.id));
  for (const s of fresh) {
    assert(!names.has(s.fullName), "name reused " + s.fullName);
    assert(!calls.has(s.callsign), "callsign reused " + s.callsign);
    assert(!ids.has(s.id), "id reused " + s.id);
  }
  assertEqual(new Set(fresh.map((s) => s.fullName)).size, fresh.length);
  // тот же unitId, что у сохранённого бойца: id не совпадает
  const g2 = P.createPersonnelGenerator({ seed: 31, side: "zsu", existingSoldiers: saved });
  const again = g2.generateUnitPersonnel({ ...battalionSpec("u")[0] });
  for (const s of again) assert(!ids.has(s.id), "same unit id collision " + s.id);
  // детерминизм с existingSoldiers
  const g3 = P.createPersonnelGenerator({ seed: 31, side: "zsu", existingSoldiers: saved });
  const fresh2 = [];
  for (const u of battalionSpec("n")) fresh2.push(...g3.generateUnitPersonnel(u));
  assertEqual(J(fresh2), J(fresh));
  assertThrows(() => P.createPersonnelGenerator({ existingSoldiers: {} }), "existingSoldiers must be array");
});

test("generateReplacement: один боец, детерминированный уникальный id от seed/unitId/slotId/batch", () => {
  const unit = { unitId: "zsu_mr2_p1_sq2", role: "mechanized", echelon: "squad", count: 9, position: POS };
  const g = P.createPersonnelGenerator({ seed: 44, side: "rf", serviceType: "contract" });
  const roster = g.generateUnitPersonnel(unit);
  const slot = roster[4];
  const r1 = g.generateReplacement({ unitId: unit.unitId, slotId: slot.slotId, billetId: slot.billetId, batch: 1, position: POS });
  assert(r1 && !Array.isArray(r1) && typeof r1 === "object");
  assert(r1.id.startsWith(unit.unitId), r1.id);
  assertEqual(r1.slotId, slot.slotId);
  assertEqual(r1.billetId, slot.billetId);
  assertEqual(r1.side, "rf");
  assertEqual(r1.faction, "zsu");
  assertEqual(r1.serviceType, "contract");
  assert(RANKS.billets[r1.billetId].ranks.zsu.allowed.includes(r1.rankId));
  assert(!roster.some((s) => s.fullName === r1.fullName || s.callsign === r1.callsign || s.id === r1.id), "replacement unique vs roster");
  assert(distanceMeters(r1.physics.pose, POS) < 1.5, "replacement placed at position");
  assertEqual(portraits(r1).length, 0);

  // тот же seed, unitId, slotId, batch в новом генераторе с тем же составом → тот же боец
  const g2 = P.createPersonnelGenerator({ seed: 44, side: "rf", serviceType: "contract" });
  g2.generateUnitPersonnel(unit);
  const r1b = g2.generateReplacement({ unitId: unit.unitId, slotId: slot.slotId, billetId: slot.billetId, batch: 1, position: POS });
  assertEqual(J(r1b), J(r1), "deterministic replacement");

  // другой batch → другой id; повторное пополнение того же места → уникальный id
  const r2 = g.generateReplacement({ unitId: unit.unitId, slotId: slot.slotId, billetId: slot.billetId, batch: 2, position: POS });
  assert(r2.id !== r1.id && r2.id.startsWith(unit.unitId));
  const r1again = g.generateReplacement({ unitId: unit.unitId, slotId: slot.slotId, billetId: slot.billetId, batch: 1, position: POS });
  assert(r1again.id !== r1.id && r1again.id.startsWith(unit.unitId), "repeat same batch gets unique id");
  assert(r1again.fullName !== r1.fullName && r1again.callsign !== r1.callsign);
  const otherSlot = g.generateReplacement({ unitId: unit.unitId, slotId: roster[5].slotId, billetId: roster[5].billetId, batch: 1, position: POS });
  assert(new Set([r1.id, r2.id, r1again.id, otherSlot.id]).size === 4);

  // existingSoldiers: id, ФИО и позывной прежнего пополнения не повторяются
  const g3 = P.createPersonnelGenerator({ seed: 44, side: "rf", serviceType: "contract", existingSoldiers: [...roster, r1] });
  const r1c = g3.generateReplacement({ unitId: unit.unitId, slotId: slot.slotId, billetId: slot.billetId, batch: 1, position: POS });
  assert(r1c.id !== r1.id && r1c.id.startsWith(unit.unitId), "no collision with existing replacement id");
  assert(r1c.fullName !== r1.fullName && r1c.callsign !== r1.callsign, "no reuse of existing replacement identity");
  for (const s of roster) assert(r1c.fullName !== s.fullName && r1c.callsign !== s.callsign && r1c.id !== s.id);

  assertThrows(() => g.generateReplacement({ slotId: "x#1", billetId: "rifleman", batch: 1 }), "unitId required");
  assertThrows(() => g.generateReplacement({ unitId: "x", billetId: "rifleman", batch: 1 }), "slotId required");
  assertThrows(() => g.generateReplacement({ unitId: "x", slotId: "x#1", billetId: "nope", batch: 1 }), "unknown billet");
});

test("Статические проверки: без недетерминированного ГПСЧ и без запрещённого сокращения", () => {
  const needle = "Math." + "random(";
  const forbidden = "\u0411\u0420\u041E";
  for (const f of ["src/sandbox_personnel.js", "tests/sandbox_personnel.test.mjs"]) {
    const txt = fs.readFileSync(path.join(ROOT, f), "utf8");
    assert(!txt.includes(needle), f);
    assert(!txt.includes(forbidden), f);
  }
});

let failed = 0;
for (const r of results) {
  console.log("  " + (r.ok ? "PASS" : "FAIL") + "  " + r.name);
  if (!r.ok) { failed++; console.log(r.error.split("\n").slice(0, 6).map((l) => "        " + l).join("\n")); }
}
console.log("\n[sandbox_personnel] Итого: " + (results.length - failed) + "/" + results.length + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);

