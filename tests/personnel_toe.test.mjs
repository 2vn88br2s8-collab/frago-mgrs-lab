// Автономные тесты модели личного состава: новые штатные шаблоны ЗСУ / ВС РФ и батальон 300+.
// Запуск: node tests/personnel_toe.test.mjs   (в tests/run_all.mjs не подключён намеренно)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as S from "../src/soldier_model.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RANKS = JSON.parse(fs.readFileSync(path.join(ROOT, "data/ranks_roles.json"), "utf8"));
const NAMES = JSON.parse(fs.readFileSync(path.join(ROOT, "data/names_ua_rf.json"), "utf8"));

const results = [];
function test(name, fn) {
  try { fn(); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, error: e && e.stack ? e.stack : String(e) }); }
}
function assert(cond, msg = "assertion failed") { if (!cond) throw new Error(msg); }
function assertEqual(a, b, msg = "") { if (a !== b) throw new Error(`${msg} expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }
function assertThrows(fn, msg = "expected throw") { let t = false; try { fn(); } catch { t = true; } if (!t) throw new Error(msg); }

const SIDES = ["zsu", "rf"];
const KINDS = {
  atgm_crew: { label: "ПТРК-расчёт", size: 3, mustHave: ["atgm_crew_leader", "atgm_crew"] },
  manpads_crew: { label: "ПЗРК-расчёт", size: 2, mustHave: ["manpads_crew", "manpads_assistant"] },
  mortar_crew: { label: "Миномётный расчёт", size: 5, mustHave: ["mortar_crew_leader", "mortar_gunner", "mortar_loader", "mortar_ammo_bearer"] },
  recon_squad: { label: "Разведотделение", size: 7, mustHave: ["recon_squad_leader", "senior_scout", "scout_sniper"] },
  bmp_crew: { label: "Экипаж БМП", size: 3, mustHave: ["vehicle_commander_bmp", "gunner_operator", "driver_mechanic"] },
  btr_crew: { label: "Экипаж БТР", size: 3, mustHave: ["vehicle_commander_btr", "gunner_operator"] },
};
const PORTRAIT_KEYS = ["portrait", "avatar", "photo", "portraitUrl", "image", "picture", "face"];

function templateBillets(tpl) { return [...tpl.hq, ...tpl.squads.flatMap((sq) => sq.billets)]; }
function rankIds(side) { return new Set(RANKS.sides[side].ranks.map((r) => r.rankId)); }

function findPortraits(obj, trail = "", out = []) {
  if (Array.isArray(obj)) { obj.forEach((v, i) => findPortraits(v, `${trail}[${i}]`, out)); return out; }
  if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) {
      if (PORTRAIT_KEYS.includes(k) || /portrait|avatar|photo/i.test(k)) out.push(`${trail}.${k}`);
      findPortraits(v, `${trail}.${k}`, out);
    }
  } else if (typeof obj === "string" && /\.(png|jpe?g|webp|gif|svg)(\?|$)/i.test(obj)) {
    out.push(`${trail}=${obj}`);
  }
  return out;
}

function checkSoldier(side, s, ctx) {
  const b = RANKS.billets[s.billetId];
  assert(b, `${ctx}: unknown billet ${s.billetId}`);
  assertEqual(s.side, side, ctx);
  assertEqual(s.fullName, `${s.surname} ${s.firstName} ${s.patronymic}`, `${ctx}: fullName format`);
  assert(NAMES[side].surnames.includes(s.surname) && NAMES[side].firstNames.includes(s.firstName) && NAMES[side].patronymics.includes(s.patronymic), `${ctx}: name parts from pool`);
  const [lo, hi] = b.ageRange;
  assert(Number.isInteger(s.age) && s.age >= lo && s.age <= hi, `${ctx}: age ${s.age} outside ${lo}..${hi} for ${s.billetId}`);
  assert(rankIds(side).has(s.rankId), `${ctx}: rank ${s.rankId} not in ${side} dictionary`);
  assert(b.ranks[side].allowed.includes(s.rankId), `${ctx}: rank ${s.rankId} not allowed for ${s.billetId}`);
  const info = S.rankInfo(side, s.rankId);
  assertEqual(s.rankTitleRu, info.rankTitleRu, `${ctx}: rank title`);
  assert(S.validateBilletRank(side, s.billetId, s.rankId).ok, `${ctx}: validateBilletRank`);
}

// ---------- 1. Схема новых шаблонов ----------

test("Исходные шаблоны на месте: mechanized_platoon, rifle_squad", () => {
  assert(RANKS.templates.mechanized_platoon && RANKS.templates.rifle_squad);
  assertEqual(S.generatePlatoon({ side: "zsu", seed: 1 }).soldiers.length, 30);
  assertEqual(S.generatePlatoon({ side: "rf", templateId: "rifle_squad", seed: 1 }).soldiers.length, 8);
});

for (const side of SIDES) {
  for (const [kind, spec] of Object.entries(KINDS)) {
    const id = `${kind}_${side}`;
    test(`Шаблон ${id} (${spec.label}, ${RANKS.sides[side].labelRu}): схема, должности, возраст, звания из справочника`, () => {
      const tpl = RANKS.templates[id];
      assert(tpl, `template ${id} missing`);
      assert(typeof tpl.titleRu === "string" && tpl.titleRu.length > 0, "titleRu");
      assertEqual(tpl.side, side, "template side");
      assert(Array.isArray(tpl.hq), "hq array");
      assert(Array.isArray(tpl.squads) && tpl.squads.length >= 1, "squads array");
      for (const sq of tpl.squads) {
        assert(typeof sq.squadId === "string" && typeof sq.titleRu === "string" && Array.isArray(sq.billets), "squad schema");
      }
      for (const k of ["squadSeparationM", "soldierSpacingM", "hqBehindM"]) {
        assert(tpl.spacing && Number.isFinite(tpl.spacing[k]), `spacing.${k}`);
      }
      const billets = templateBillets(tpl);
      assertEqual(billets.length, spec.size, `${id} size`);
      for (const m of spec.mustHave) assert(billets.includes(m), `${id} must include ${m}`);
      const dict = rankIds(side);
      for (const bid of billets) {
        const b = RANKS.billets[bid];
        assert(b, `${id}: billet ${bid} missing`);
        assert(typeof b.billetTitleRu === "string" && b.billetTitleRu.length > 0, `${bid} title`);
        for (const k of ["billetTitleRu", "isPlatoonMedic", "carriesRadio", "primaryWeapon", "ageRange", "ranks"]) assert(k in b, `${bid} missing ${k}`);
        assert(Array.isArray(b.ageRange) && b.ageRange.length === 2, `${bid} ageRange`);
        const [lo, hi] = b.ageRange;
        assert(Number.isInteger(lo) && Number.isInteger(hi) && lo >= 18 && hi <= 55 && lo < hi, `${bid} realistic ageRange ${lo}..${hi}`);
        for (const sd of SIDES) {
          const rule = b.ranks[sd];
          assert(rule && Array.isArray(rule.allowed) && rule.allowed.length >= 1, `${bid} ranks.${sd}`);
          for (const r of rule.allowed) assert(rankIds(sd).has(r), `${bid}: rank ${r} not in ${sd} dictionary`);
          assert(rule.allowed.includes(rule.default), `${bid}: default ${rule.default} not in allowed (${sd})`);
        }
        for (const r of b.ranks[side].allowed) assert(dict.has(r), `${bid}: ${r}`);
      }
      // Командир расчёта/отделения не моложе рядовых по нижней границе
      const leader = billets.find((x) => /leader/.test(x));
      if (leader) {
        for (const x of billets) assert(RANKS.billets[leader].ageRange[0] >= RANKS.billets[x].ageRange[0], `${id}: leader younger bound`);
      }
    });
  }
}

test("Все должности во всех шаблонах и составах батальонов существуют", () => {
  for (const [id, tpl] of Object.entries(RANKS.templates)) {
    for (const b of templateBillets(tpl)) assert(RANKS.billets[b], `${id}: ${b}`);
  }
  for (const side of SIDES) {
    assert(RANKS.battalions && RANKS.battalions[side], `battalions.${side}`);
    for (const u of RANKS.battalions[side].units) assert(RANKS.templates[u.templateId], `${side} ${u.unitId}: ${u.templateId}`);
  }
});

// ---------- 2. Генерация каждого нового шаблона ----------

for (const side of SIDES) {
  for (const kind of Object.keys(KINDS)) {
    const id = `${kind}_${side}`;
    test(`Генерация ${id}: состав, звания, возраст, уникальные ФИО, без портретов, seed`, () => {
      const tpl = RANKS.templates[id];
      const expected = templateBillets(tpl);
      for (const seed of [1, 2, 17, 2026]) {
        const p = S.generatePlatoon({ side, templateId: id, seed });
        assertEqual(p.soldiers.length, expected.length, "size");
        assertEqual(p.soldiers.map((s) => s.billetId).join(","), expected.join(","), "billets order");
        assertEqual(new Set(p.soldiers.map((s) => s.fullName)).size, p.soldiers.length, "unique names");
        assertEqual(new Set(p.soldiers.map((s) => s.id)).size, p.soldiers.length, "unique ids");
        for (const s of p.soldiers) checkSoldier(side, s, `${id} seed ${seed}`);
        assertEqual(findPortraits(p).length, 0, "no portraits");
      }
      const a = JSON.stringify(S.generatePlatoon({ side, templateId: id, seed: 99 }));
      const b = JSON.stringify(S.generatePlatoon({ side, templateId: id, seed: 99 }));
      const c = JSON.stringify(S.generatePlatoon({ side, templateId: id, seed: 100 }));
      assertEqual(a, b, "same seed");
      assert(a !== c, "different seed");
      // Недопустимое звание отклоняется
      assertThrows(() => S.createSoldier({ side, billetId: expected[0], rankId: "captain" }));
    });
  }
}

// ---------- 3. Батальон 300+ ----------

const battalionSummary = [];
for (const side of SIDES) {
  test(`Батальон ${side}: 350+ бойцов, 100% уникальные ФИО и позывные, возраст/звания по должности, без портретов`, () => {
    let collisionsTotal = 0;
    for (const seed of [1, 7, 42, 12345, "battalion-alpha"]) {
      const bn = S.generateBattalion({ side, seed });
      const n = bn.soldiers.length;
      assert(n >= 350, `battalion size ${n} < 350`);
      assert(n <= 450, `battalion size ${n} > 450`);
      const names = bn.soldiers.map((s) => s.fullName);
      const uniq = new Set(names).size;
      collisionsTotal += n - uniq;
      assertEqual(uniq, n, `unique full names (seed ${seed})`);
      assertEqual(new Set(bn.soldiers.map((s) => s.callsign)).size, n, "unique callsigns");
      assertEqual(new Set(bn.soldiers.map((s) => s.id)).size, n, "unique ids");
      assertEqual(bn.units.reduce((a, u) => a + u.personnel, 0), n, "units sum");
      for (const s of bn.soldiers) checkSoldier(side, s, `battalion ${side} seed ${seed}`);
      assertEqual(findPortraits(bn).length, 0, "no portraits");
      // Все новые виды подразделений представлены в батальоне
      const bids = new Set(bn.soldiers.map((s) => s.billetId));
      for (const m of ["atgm_crew", "manpads_crew", "mortar_gunner", "recon_squad_leader"]) assert(bids.has(m), `battalion includes ${m}`);
      if (seed === 1) battalionSummary.push(`${side}: ${n} бойцов, уникальных ФИО ${uniq}, подразделений ${bn.units.length}`);
    }
    assertEqual(collisionsTotal, 0, "collisions");
  });

  test(`Батальон ${side}: строгая воспроизводимость по seed и различие при другом seed`, () => {
    const a = S.generateBattalion({ side, seed: 2026 });
    const b = S.generateBattalion({ side, seed: 2026 });
    assertEqual(JSON.stringify(a), JSON.stringify(b), "byte-identical for same seed");
    const sa = S.generateBattalion({ side, seed: "kilo" });
    const sb = S.generateBattalion({ side, seed: "kilo" });
    assertEqual(JSON.stringify(sa), JSON.stringify(sb), "string seed reproducible");
    const diffs = [2027, 2025, 1].map((seed) => JSON.stringify(S.generateBattalion({ side, seed }).soldiers.map((s) => [s.fullName, s.age, s.rankId])));
    const base = JSON.stringify(a.soldiers.map((s) => [s.fullName, s.age, s.rankId]));
    for (const d of diffs) assert(d !== base, "different seed gives different battalion");
    // Генерация других объектов между запусками не влияет на результат
    S.generatePlatoon({ side, seed: 5 });
    S.generateBattalion({ side, seed: 77 });
    assertEqual(JSON.stringify(S.generateBattalion({ side, seed: 2026 })), JSON.stringify(a), "independent of call history");
  });
}

test("ЗСУ и ВС РФ: батальоны различаются, шаблоны чужой стороны отклоняются", () => {
  const z = S.generateBattalion({ side: "zsu", seed: 3 });
  const r = S.generateBattalion({ side: "rf", seed: 3 });
  assert(z.soldiers[0].fullName !== r.soldiers[0].fullName || z.soldiers[1].fullName !== r.soldiers[1].fullName, "sides differ");
  assertThrows(() => S.generateBattalion({ side: "nato" }));
});

test("Пулы имён: комбинаций ФИО с запасом больше размера батальона", () => {
  for (const side of SIDES) {
    const p = NAMES[side];
    const combos = p.surnames.length * p.firstNames.length * p.patronymics.length;
    assert(combos >= 10 * 450, `${side} combos ${combos}`);
    assertEqual(new Set(p.surnames).size, p.surnames.length, "surname duplicates in pool");
  }
});

// ---------- 4. Статические проверки ----------

const PERSONNEL_FILES = ["data/ranks_roles.json", "data/names_ua_rf.json", "src/soldier_model.js", "tests/personnel_toe.test.mjs"];

test("0 вхождений недетерминированного ГПСЧ в файлах личного состава", () => {
  const needle = "Math." + "random(";
  for (const f of PERSONNEL_FILES) assert(!fs.readFileSync(path.join(ROOT, f), "utf8").includes(needle), `${f}`);
  for (const f of fs.readdirSync(path.join(ROOT, "src")).filter((x) => x.startsWith("personnel"))) {
    assert(!fs.readFileSync(path.join(ROOT, "src", f), "utf8").includes(needle), f);
  }
});

test("0 вхождений запрещённого сокращения в файлах личного состава", () => {
  const forbidden = "\u0411\u0420\u041E";
  for (const f of PERSONNEL_FILES) assert(!fs.readFileSync(path.join(ROOT, f), "utf8").includes(forbidden), `${f}`);
});

test("Портретов нет в справочниках личного состава", () => {
  assertEqual(findPortraits(RANKS).length, 0);
  assertEqual(findPortraits(NAMES).length, 0);
});

// ---------- вывод ----------

let failed = 0;
for (const r of results) {
  console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.name}`);
  if (!r.ok) { failed++; console.log(r.error.split("\n").slice(0, 5).map((l) => "        " + l).join("\n")); }
}
for (const l of battalionSummary) console.log(`  ${l}`);
console.log(`\n[personnel_toe] Итого: ${results.length - failed}/${results.length} пройдено, ${failed} провалено`);
process.exit(failed ? 1 : 0);
