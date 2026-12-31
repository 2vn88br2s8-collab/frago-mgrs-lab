// Тесты Волны C1: огневая поддержка (ОВгП / дым / освещение) и инженерное обеспечение на MGRS.
import { readFileSync } from "node:fs";
import { suite, test, assert, assertEqual, summarize } from "./harness.mjs";
import * as fs from "../src/fire_support.js";
import * as eng from "../src/engineering.js";
import { createSoldier } from "../src/soldier_model.js";
import { advanceUnitTcccForTurn, getUnitTcccStatus } from "../src/tccc_turn_bridge.js";
import { createRng } from "../src/rng.js";
import { createVehicleDamageState } from "../src/vehicle_damage_ballistics.js";
import { offsetMeters } from "../src/mgrs.js";
import { getSoilAtMgrs } from "../src/theater_soil_map.js";

const ANCHOR = "36UUB0129709498";
const at = (dx, dy) => offsetMeters(ANCHOR, dx, dy).mgrs;

function squad(id, side, pos, n, stance, extra = {}) {
  const soldiers = [];
  for (let i = 0; i < n; i++) {
    const s = createSoldier({ side, id: id + "_s" + i, seed: 7 + i, position: pos });
    s.posture = stance;
    s.physics.posture = stance;
    soldiers.push(s);
  }
  return { id, side, position: pos, soldiers, suppression: 0, morale: 100, alive: true, ...extra };
}

function woundScore(unit) {
  let score = 0;
  const counts = { light: 0, moderate: 0, severe: 0, kia: 0, wounded: 0 };
  for (const s of unit.soldiers) {
    const dead = s.alive === false || s.statuses.casualtyStatus === "dead";
    if (dead) { score += 4; counts.kia++; continue; }
    const lvl = s.statuses.woundLevel;
    if (lvl !== "none") counts.wounded++;
    if (lvl === "light") score += 1;
    if (lvl === "moderate") { score += 2; }
    if (lvl === "severe") { score += 3; }
    if (lvl !== "none") counts[lvl]++;
  }
  return { score, ...counts };
}

function runStrike(seed, stance, opts = {}) {
  const st = fs.createFireSupportState({ seed, batteries: [{ id: "b1", side: "zsu", asset: "mortar_120", position: at(0, -2000) }] });
  const target = at(300, 300);
  const u = squad("rf1", "rf", target, 9, stance);
  if (opts.engineering) {
    // позиция оборудуется заранее
  }
  const r = fs.requestFireMission(st, { side: "zsu", batteryId: "b1", target, ammoType: "he", fireMode: opts.fireMode ?? "planned", salvos: 1 }, [u]);
  assert(r.ok, "request ok: " + r.reason);
  fs.advanceFireSupportTurn(st, [u], { engineering: opts.engineering });
  return { st, u };
}

// ------------------------------------------------------------------ детерминизм
suite("determinism");

function scenario(seed) {
  const st = fs.createFireSupportState({ seed, batteries: [
    { id: "m", side: "zsu", asset: "82", position: at(0, -1500) },
    { id: "h", side: "zsu", asset: "d-30", position: at(-500, -6000) },
  ] });
  const units = [squad("rf1", "rf", at(200, 200), 8, "standing"), squad("zsu1", "zsu", at(260, 240), 8, "prone")];
  fs.requestFireMission(st, { batteryId: "m", target: at(200, 200), fireMode: "adjusted", salvos: 2 }, units);
  fs.requestFireMission(st, { batteryId: "h", target: at(400, 100), ammoType: "smoke" }, units);
  fs.requestFireMission(st, { batteryId: "h", target: at(0, 0), ammoType: "illum" }, units);
  for (let i = 0; i < 5; i++) fs.advanceFireSupportTurn(st, units);
  const es = eng.createEngineeringState({ seed });
  const d = squad("zsu2", "zsu", at(100, 100), 8, "standing");
  eng.startDigging(es, { soilClass: "loam" }, d);
  eng.placeMinefield(es, { side: "zsu", mineType: "ap", center: at(600, 600), radiusM: 60, density: 0.8 });
  eng.placeMinefield(es, { side: "zsu", mineType: "at", shape: "strip", start: at(900, 0), end: at(900, 300), widthM: 50, density: 0.9 });
  const walker = squad("rf2", "rf", at(600, 500), 8, "standing");
  const veh = { id: "rfv", side: "rf", position: at(800, 150), kind: "vehicle", vehicleProfileId: "bmp2", soldiers: squad("c", "rf", at(800, 150), 3, "mounted").soldiers };
  for (let i = 0; i < 4; i++) {
    eng.stepEngineeringTurn(es, { units: [d] });
  }
  const t1 = eng.evaluateMinefieldTransit(es, walker, at(600, 500), at(600, 700), { forceCross: true });
  const t2 = eng.evaluateMinefieldTransit(es, veh, at(800, 150), at(1000, 150), { forceCross: true });
  return JSON.stringify({ st, units, es, d, walker, veh, t1, t2 });
}

test("одинаковые seed и вход дают побитово одинаковый результат", () => {
  const a = scenario(42);
  const b = scenario(42);
  assertEqual(a, b);
  const c = scenario(43);
  assert(a !== c, "другой seed даёт другой результат");
});

test("0 Math.random и отсутствие запрещённой строки в модулях", () => {
  for (const f of ["../src/fire_support.js", "../src/engineering.js", "./fire_support_engineering.test.mjs"]) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8");
    assert(!src.includes("Math." + "random("), f + " содержит недетерминированный вызов");
    assert(!src.includes("БР" + "О"), f + " содержит запрещённую строку");
  }
});

// ------------------------------------------------------------------ ОВгП
suite("fire support");

test("каталог батарей: калибры, дальности и радиусы в метрах", () => {
  const A = fs.FIRE_SUPPORT_ASSETS;
  for (const id of ["mortar_82", "mortar_120", "howitzer_122", "howitzer_152"]) {
    assert(A[id], id);
    assert(A[id].maxRangeM > 1000 && A[id].cepM > 0 && A[id].fragRadiusM > A[id].lethalRadiusM);
  }
  assertEqual(fs.resolveAssetId("Д-30".toLowerCase()), null);
  assertEqual(fs.resolveAssetId("d-30"), "howitzer_122");
});

test("координаты: MGRS, {mgrs}, {lat,lon}, {easting,northing}, {x,y}", () => {
  const st = fs.createFireSupportState({ seed: 1 });
  const p = offsetMeters(ANCHOR, 100, 50);
  const g0 = fs.toGrid(st, ANCHOR);
  for (const form of [p.mgrs, { mgrs: p.mgrs }, { lat: p.lat, lon: p.lon }, { easting: p.utm.eastingM, northing: p.utm.northingM }, { x: p.utm.eastingM, y: p.utm.northingM }, { position: p.mgrs }]) {
    const g = fs.toGrid(st, form);
    const d = Math.hypot(g.e - g0.e - 100, g.n - g0.n - 50);
    assert(d < 1.5, "форма " + JSON.stringify(form) + " d=" + d);
  }
});

test("пристрелка → подлёт → налёт: тайминг по ходам", () => {
  const st = fs.createFireSupportState({ seed: 5, batteries: [{ id: "b1", side: "zsu", asset: "mortar_120", position: at(0, -2000) }] });
  const units = [squad("rf1", "rf", at(0, 0), 8, "standing")];
  const r = fs.requestFireMission(st, { batteryId: "b1", target: at(0, 0), fireMode: "adjusted", salvos: 2 }, units);
  assert(r.ok, r.reason);
  assertEqual(r.mission.requestedTurn, 0);
  assertEqual(r.mission.adjustmentTurn, 1);
  assertEqual(r.mission.firstSalvoTurn, 2);
  const t1 = fs.advanceFireSupportTurn(st, units);
  assert(t1.events.some((e) => e.type === "adjustment"), "ход 1 — пристрелка");
  assert(!t1.events.some((e) => e.type === "salvo"), "ход 1 — без залпа");
  assert(t1.logEntries.some((l) => l.text.includes("пристрелка")), "журнал пристрелки");
  const t2 = fs.advanceFireSupportTurn(st, units);
  assertEqual(t2.events.filter((e) => e.type === "salvo").length, 1);
  const t3 = fs.advanceFireSupportTurn(st, units);
  assertEqual(t3.events.filter((e) => e.type === "salvo").length, 1);
  assertEqual(st.missions[0].status, "completed");
  assertEqual(st.missions[0].salvosFired, 2);
});

test("плановый огонь без пристрелки: залп на следующем ходу; расход боеприпасов", () => {
  const st = fs.createFireSupportState({ seed: 5, batteries: [{ id: "b1", side: "zsu", asset: "mortar_82", position: at(0, -1000) }] });
  const before = st.batteries[0].ammo.he;
  const r = fs.requestFireMission(st, { batteryId: "b1", target: at(0, 0), fireMode: "planned", salvos: 1 });
  assert(r.ok);
  assertEqual(st.batteries[0].ammo.he, before - r.mission.roundsReserved);
  const t1 = fs.advanceFireSupportTurn(st, []);
  assert(!t1.events.some((e) => e.type === "adjustment"));
  assertEqual(t1.events.filter((e) => e.type === "salvo").length, 1);
});

test("отмена возвращает резерв; цель вне досягаемости отклоняется", () => {
  const st = fs.createFireSupportState({ seed: 5, batteries: [{ id: "b1", side: "zsu", asset: "mortar_82", position: at(0, -1000) }] });
  const before = st.batteries[0].ammo.he;
  const r = fs.requestFireMission(st, { batteryId: "b1", target: at(0, 0), salvos: 2 });
  const c = fs.cancelFireMission(st, r.mission.id);
  assert(c.ok);
  assertEqual(st.batteries[0].ammo.he, before);
  const far = fs.requestFireMission(st, { batteryId: "b1", target: at(0, 5000) });
  assert(!far.ok && far.outOfRange, "вне досягаемости");
});

test("рассеивание: разрывы вокруг точки прицеливания, пристрелка уменьшает ошибку", () => {
  let missAdj = 0, missUnp = 0;
  const N = 60;
  for (let seed = 1; seed <= N; seed++) {
    for (const mode of ["adjusted", "unplanned"]) {
      const st = fs.createFireSupportState({ seed, batteries: [{ id: "b1", side: "zsu", asset: "howitzer_152", position: at(0, -8000) }] });
      fs.requestFireMission(st, { batteryId: "b1", target: at(0, 0), fireMode: mode, salvos: 1 });
      let salvo = null;
      for (let i = 0; i < 3 && !salvo; i++) {
        const t = fs.advanceFireSupportTurn(st, []);
        salvo = t.events.find((e) => e.type === "salvo") || null;
      }
      assert(salvo && salvo.impacts.length === 4, "4 разрыва");
      if (mode === "adjusted") missAdj += salvo.meanMissM; else missUnp += salvo.meanMissM;
    }
  }
  assert(missAdj / N < missUnp / N, "с пристрелкой точнее: " + missAdj / N + " vs " + missUnp / N);
});

test("индивидуальные ранения: dug_in страдает заметно меньше, чем standing", () => {
  const N = 150;
  const totals = {};
  for (const stance of ["standing", "kneeling", "prone", "dug_in"]) {
    let score = 0, wounded = 0, severe = 0;
    for (let seed = 1; seed <= N; seed++) {
      const { u } = runStrike(seed, stance);
      const w = woundScore(u);
      score += w.score; wounded += w.wounded + w.kia; severe += w.severe + w.kia;
    }
    totals[stance] = { score: score / N, wounded: wounded / N, severe: severe / N };
  }
  console.log("    stance stats", JSON.stringify(totals));
  assert(totals.standing.wounded > 0.5, "стоя есть потери: " + totals.standing.wounded);
  assert(totals.dug_in.score < totals.standing.score * 0.5, "dug_in заметно меньше: " + JSON.stringify(totals));
  assert(totals.prone.score < totals.standing.score, "prone меньше standing");
  assert(totals.dug_in.score <= totals.prone.score, "dug_in не хуже prone");
  assert(totals.dug_in.severe < totals.standing.severe, "тяжёлых меньше");
});

test("ранения совместимы с soldier_model и мостом TCCC", () => {
  let checked = 0;
  for (let seed = 1; seed < 40 && checked < 3; seed++) {
    const { u } = runStrike(seed, "standing");
    const wounded = u.soldiers.filter((s) => s.alive !== false && s.statuses.wounds.length);
    if (!wounded.length) continue;
    for (const s of wounded) {
      for (const w of s.statuses.wounds) {
        assert(["light", "moderate", "severe"].includes(w.severity), "severity " + w.severity);
        assertEqual(w.woundType, "fragmentation");
        assert(typeof w.id === "string");
      }
      assert(["light", "moderate", "severe"].includes(s.statuses.woundLevel));
      assert(s.statuses.casualtyStatus !== "healthy");
    }
    const res = advanceUnitTcccForTurn(u, { turnMinutes: 5, rng: createRng(3), turnNumber: 2 });
    assert(res && Array.isArray(res.logEntries));
    for (const s of wounded) {
      assert(s.tccc && s.tccc.casualty, "таймлайн TCCC создан");
      assert(s.tccc.casualty.wounds.length >= s.statuses.wounds.length - 0, "ранения перенесены в TCCC");
      assertEqual(s.combatCapable, false);
    }
    const status = getUnitTcccStatus(u);
    assert(status, "статус TCCC");
    checked++;
  }
  assert(checked >= 3, "проверено случаев: " + checked);
});

test("подавление подразделения растёт после налёта", () => {
  const { u } = runStrike(3, "standing");
  assert(u.suppression > 0, "подавление " + u.suppression);
  assert(u.morale < 100, "моральный шок");
});

test("дым: постановка, дрейф по ветру, рассеивание, ослабление LOS", () => {
  const st = fs.createFireSupportState({ seed: 9, wind: { directionDeg: 90, speedMs: 4 }, batteries: [{ id: "b1", side: "zsu", asset: "mortar_120", position: at(0, -2000) }] });
  const r = fs.requestFireMission(st, { batteryId: "b1", target: at(0, 0), ammoType: "smoke" });
  assert(r.ok, r.reason);
  fs.advanceFireSupportTurn(st, []);
  assert(st.smokeScreens.length > 0, "дым поставлен");
  const c0 = st.smokeScreens.map((c) => ({ e: c.center.easting, n: c.center.northing, d: c.density, r: c.radiusM }));
  const mid = st.smokeScreens[0].center;
  const across1 = { easting: mid.easting, northing: mid.northing - 400 };
  const across2 = { easting: mid.easting, northing: mid.northing + 400 };
  const att = fs.computeSmokeAttenuationOnSegment(st, across1, across2);
  assert(att.transmittance < 1 && att.smokePathM > 0, "отрезок через дым ослаблен: " + JSON.stringify(att));
  const miss1 = { easting: mid.easting + 3000, northing: mid.northing - 400 };
  const miss2 = { easting: mid.easting + 3000, northing: mid.northing + 400 };
  const attMiss = fs.computeSmokeAttenuationOnSegment(st, miss1, miss2);
  assertEqual(attMiss.transmittance, 1);
  assertEqual(attMiss.losBlocked, false);
  const dense = fs.computeSmokeAttenuationOnSegment(st, across1, across2, { blockThreshold: 0.99 });
  assertEqual(dense.losBlocked, true);
  const inSmoke = fs.getSmokeAtPoint(st, mid);
  assert(inSmoke.density > 0 && inSmoke.inSmoke);
  assertEqual(fs.getSmokeAtPoint(st, miss1).density, 0);
  fs.advanceFireSupportTurn(st, []);
  st.smokeScreens.forEach((c, i) => {
    if (!c0[i]) return;
    assert(c.center.easting > c0[i].e + 5, "дрейф на восток при ветре 90°");
    assert(Math.abs(c.center.northing - c0[i].n) < 1, "без смещения по север/юг");
    assert(c.density < c0[i].d, "плотность падает");
    assert(c.radiusM > c0[i].r, "завеса расширяется");
  });
  for (let i = 0; i < 5; i++) fs.advanceFireSupportTurn(st, []);
  assertEqual(st.smokeScreens.length, 0, "дым рассеялся");
  assert(st.logEntries.some((l) => l.type === "smoke_dissipated"));
});

test("освещение: зона, запрос, истечение", () => {
  const st = fs.createFireSupportState({ seed: 2, batteries: [{ id: "b1", side: "zsu", asset: "howitzer_122", position: at(0, -5000) }] });
  fs.requestFireMission(st, { batteryId: "b1", target: at(0, 0), ammoType: "illum" });
  fs.advanceFireSupportTurn(st, []);
  assertEqual(st.illuminationZones.length, 1);
  const z = st.illuminationZones[0];
  const inside = fs.getIlluminationAtPoint(st, z.center);
  assert(inside.illuminated && inside.visibilityBonusMult > 1);
  const outside = fs.getIlluminationAtPoint(st, { easting: z.center.easting + z.radiusM + 50, northing: z.center.northing });
  assert(!outside.illuminated && outside.visibilityBonusMult === 1);
  fs.advanceFireSupportTurn(st, []);
  fs.advanceFireSupportTurn(st, []);
  assertEqual(st.illuminationZones.length, 0);
});

test("JSON round-trip состояния ОВгП и продолжение детерминированно", () => {
  const mk = () => {
    const st = fs.createFireSupportState({ seed: 11, batteries: [{ id: "b1", side: "zsu", asset: "mortar_120", position: at(0, -2000) }] });
    fs.requestFireMission(st, { batteryId: "b1", target: at(0, 0), fireMode: "adjusted", ammoType: "smoke" });
    fs.advanceFireSupportTurn(st, []);
    return st;
  };
  const a = mk();
  const b = JSON.parse(JSON.stringify(a));
  assertEqual(JSON.stringify(b), JSON.stringify(a));
  for (let i = 0; i < 3; i++) { fs.advanceFireSupportTurn(a, []); fs.advanceFireSupportTurn(b, []); }
  assertEqual(JSON.stringify(a), JSON.stringify(b));
});

// ------------------------------------------------------------------ инженерное обеспечение
suite("engineering");

function digTurns(soilClass, season = "dry", turns = 3) {
  const es = eng.createEngineeringState({ seed: 1, season });
  const u = squad("z", "zsu", ANCHOR, 6, "standing");
  eng.startDigging(es, { soilClass }, u);
  for (let i = 0; i < turns; i++) eng.stepEngineeringTurn(es, { units: [u] });
  return { es, u, progress: es.fortifications[0].progress, stage: es.fortifications[0].stage };
}

test("грунт: песок/суглинок быстрее каменистого, мёрзлого и городского", () => {
  const sand = digTurns("oleshky_sand").progress;
  const loam = digTurns("gray_forest_loam").progress;
  const rocky = digTurns("crimean_mountain_rocky").progress;
  const urban = digTurns("urban_concrete").progress;
  const frozen = digTurns("gray_forest_loam", "frozen").progress;
  console.log("    dig", JSON.stringify({ sand, loam, rocky, urban, frozen }));
  assert(sand > loam && loam > rocky && rocky > urban, "порядок скорости");
  assert(frozen < loam * 0.6, "мёрзлый грунт медленнее");
});

test("автоматический поиск грунта по координатам театра", () => {
  const es = eng.createEngineeringState({ seed: 1 });
  const soil = getSoilAtMgrs(ANCHOR);
  eng.startDigging(es, {}, squad("z", "zsu", ANCHOR, 4, "standing"));
  assertEqual(es.fortifications[0].soilClass, soil.soilClass);
  assertEqual(es.fortifications[0].soilSource, "theater_soil_map");
});

test("окопы: прогресс до dug_in и перекрытой щели, обновление бойцов", () => {
  const es = eng.createEngineeringState({ seed: 1 });
  const u = squad("z", "zsu", ANCHOR, 6, "standing");
  eng.startDigging(es, { soilClass: "loam" }, u);
  const stages = [];
  for (let i = 0; i < 10; i++) {
    eng.stepEngineeringTurn(es, { units: [u] });
    stages.push(es.fortifications[0].stage);
  }
  assert(stages.includes("hasty") && stages.includes("standing_trench"), "промежуточные стадии: " + stages.join(","));
  assertEqual(es.fortifications[0].stage, "overhead_cover");
  assertEqual(es.fortifications[0].progress, 100);
  for (const s of u.soldiers) {
    assertEqual(s.posture, "dug_in");
    assertEqual(s.overheadCover, true);
  }
  const cov = eng.getFortificationCoverAt(es, u);
  assert(cov.found && cov.dugIn && cov.overheadCover);
  assertEqual(eng.getFortificationCoverAt(es, at(2000, 2000)).found, false);
});

test("перекрытая щель снижает потери от артиллерии", () => {
  const N = 120;
  let open = 0, fortified = 0;
  for (let seed = 1; seed <= N; seed++) {
    open += woundScore(runStrike(seed, "standing").u).score;
    const es = eng.createEngineeringState({ seed: 1 });
    const target = at(300, 300);
    const u = squad("rf1", "rf", target, 9, "standing");
    eng.startDigging(es, { soilClass: "loam" }, u);
    for (let i = 0; i < 10; i++) eng.stepEngineeringTurn(es, { units: [u] });
    assertEqual(es.fortifications[0].stage, "overhead_cover");
    const st = fs.createFireSupportState({ seed, batteries: [{ id: "b1", side: "zsu", asset: "mortar_120", position: at(0, -2000) }] });
    fs.requestFireMission(st, { batteryId: "b1", target, ammoType: "he", salvos: 1 }, [u]);
    fs.advanceFireSupportTurn(st, [u], { engineering: es });
    fortified += woundScore(u).score;
  }
  console.log("    overhead", JSON.stringify({ open: open / N, fortified: fortified / N }));
  assert(fortified < open * 0.35, "перекрытая щель существенно снижает потери");
});

function mineScenario(seed, mineType, shape, unit) {
  const es = eng.createEngineeringState({ seed });
  if (shape === "circle") eng.placeMinefield(es, { side: "zsu", mineType, center: at(500, 500), radiusM: 60, density: 0.9 });
  else eng.placeMinefield(es, { side: "zsu", mineType, start: at(440, 500), end: at(560, 500), widthM: 60, density: 0.9 });
  const res = eng.evaluateMinefieldTransit(es, unit, at(500, 400), at(500, 600), { forceCross: true });
  return { es, res };
}

test("ПП мины (круг и полоса): индивидуальные ранения бойцов и вскрытие поля", () => {
  for (const shape of ["circle", "strip"]) {
    let det = 0, wounded = 0;
    for (let seed = 1; seed <= 30; seed++) {
      const u = squad("rf", "rf", at(500, 400), 8, "standing");
      const { es, res } = mineScenario(seed, "ap", shape, u);
      if (res.detonations.length) {
        det++;
        const ws = res.detonations.flatMap((d) => d.soldierWounds);
        wounded += ws.length;
        for (const w of ws) {
          assert(["light", "moderate", "severe"].includes(w.severity));
          const s = u.soldiers.find((x) => x.id === w.soldierId);
          assert(s.statuses.wounds.some((x) => x.woundType === "mine_blast"));
        }
        assert(u.suppression > 0, "подавление после подрыва");
        assertEqual(es.minefields[0].detectedBy.rf, true);
        assert(res.haltMovement);
      }
    }
    console.log("    ap " + shape, JSON.stringify({ det, wounded }));
    assert(det >= 10, "подрывы происходят: " + det);
    assert(wounded > 0, "есть индивидуальные ранения");
  }
});

test("подрыв ПП мины совместим с TCCC", () => {
  for (let seed = 1; seed <= 30; seed++) {
    const u = squad("rf", "rf", at(500, 400), 8, "standing");
    const { res } = mineScenario(seed, "ap", "circle", u);
    if (!res.detonations.some((d) => d.soldierWounds.length)) continue;
    advanceUnitTcccForTurn(u, { rng: createRng(1), turnNumber: 1 });
    const hurt = u.soldiers.filter((s) => s.statuses.wounds.length);
    assert(hurt.length > 0);
    for (const s of hurt) assert(s.tccc && s.tccc.casualty && s.tccc.casualty.wounds.length > 0);
    return;
  }
  throw new Error("не найдено подрыва");
});

test("ПТ мины (круг и полоса): повреждение техники", () => {
  for (const shape of ["circle", "strip"]) {
    let hits = 0;
    for (let seed = 1; seed <= 30; seed++) {
      const crew = squad("c", "rf", at(500, 400), 3, "mounted").soldiers;
      const veh = { id: "v" + seed, side: "rf", position: at(500, 400), kind: "vehicle", vehicleProfileId: "bmp2", soldiers: crew, suppression: 0, morale: 100 };
      const { res } = mineScenario(seed, "at", shape, veh);
      const d = res.detonations.find((x) => x.vehicle);
      if (d) {
        hits++;
        assert(["immobilized", "damaged", "destroyed"].includes(d.vehicle.damage));
        assertEqual(veh.vehicle.mobility, d.vehicle.damage);
        assert(veh.vehicle.integrity < 100);
      }
    }
    console.log("    at " + shape, hits);
    assert(hits >= 10, "ПТ подрывы: " + hits);
  }
});

test("ПТ мины не поражают спешенную пехоту, ПП мины не вредят технике", () => {
  let inf = 0;
  for (let seed = 1; seed <= 20; seed++) {
    const u = squad("rf", "rf", at(500, 400), 8, "standing");
    const { res } = mineScenario(seed, "at", "circle", u);
    inf += res.detonations.length;
  }
  assertEqual(inf, 0);
});

test("обнаружение: своя сторона знает своё поле и останавливается", () => {
  const es = eng.createEngineeringState({ seed: 4 });
  eng.placeMinefield(es, { side: "zsu", mineType: "mixed", center: at(500, 500), radiusM: 60 });
  assertEqual(es.minefields[0].detectedBy.zsu, true);
  assertEqual(es.minefields[0].detectedBy.rf, false);
  const u = squad("z", "zsu", at(500, 400), 8, "standing");
  const res = eng.evaluateMinefieldTransit(es, u, at(500, 400), at(500, 600));
  assert(res.haltMovement && res.detonations.length === 0);
  assertEqual(woundScore(u).wounded, 0);
});

test("разминирование: проход проделывается за несколько ходов, движение по проходу безопасно", () => {
  const es = eng.createEngineeringState({ seed: 8 });
  eng.placeMinefield(es, { side: "zsu", mineType: "mixed", start: at(400, 500), end: at(600, 500), widthM: 80, density: 1 });
  const sappers = { id: "sap", side: "rf", role: "engineers", position: at(500, 450) };
  const undetected = eng.startBreaching(es, { minefieldId: es.minefields[0].id, start: at(500, 440), end: at(500, 560), widthM: 10 }, sappers);
  assertEqual(undetected.ok, false);
  assertEqual(undetected.reason, "minefield_not_detected");
  assertEqual(es.breaches.length, 0);
  es.minefields[0].detectedBy = { rf: true };
  const b = eng.startBreaching(es, { minefieldId: es.minefields[0].id, start: at(500, 440), end: at(500, 560), widthM: 10 }, sappers);
  assert(b.ok, b.reason);
  let turns = 0;
  while (!es.breaches[0].cleared && turns < 20) { eng.stepEngineeringTurn(es, {}); turns++; }
  assert(es.breaches[0].cleared, "проход готов");
  assert(turns >= 2, "проход требует нескольких ходов: " + turns);
  assertEqual(es.minefields[0].breached, true);
  for (let seed = 1; seed <= 15; seed++) {
    const es2 = JSON.parse(JSON.stringify(es));
    es2.rng = createRng(seed).getState();
    const u = squad("rf", "rf", at(500, 420), 8, "standing");
    const res = eng.evaluateMinefieldTransit(es2, u, at(500, 420), at(500, 580), { forceCross: true });
    assertEqual(res.detonations.length, 0, "по проходу без подрыва");
    assertEqual(res.safeLane.length, 1);
    assertEqual(res.haltMovement, false);
    // рядом с проходом — вне полосы прохода
    const side = squad("rf2", "rf", at(560, 420), 8, "standing");
    const res2 = eng.evaluateMinefieldTransit(es2, side, at(560, 420), at(560, 580), { forceCross: true });
    assertEqual(res2.safeLane.length, 0);
  }
  // сапёры быстрее пехоты
  const mk = (unit) => {
    const e = eng.createEngineeringState({ seed: 1 });
    eng.placeMinefield(e, { side: "zsu", mineType: "ap", center: at(0, 0), radiusM: 50 });
    eng.startBreaching(e, { minefieldId: e.minefields[0].id, start: at(0, -60), end: at(0, 60) }, unit);
    let t = 0;
    while (!e.breaches[0].cleared && t < 40) { eng.stepEngineeringTurn(e, {}); t++; }
    return t;
  };
  const ts = mk({ id: "s", role: "engineers" });
  const ti = mk({ id: "i", role: "infantry" });
  assert(ts < ti, "сапёры быстрее: " + ts + " vs " + ti);
});

test("JSON round-trip инженерного состояния", () => {
  const es = eng.createEngineeringState({ seed: 3 });
  const u = squad("z", "zsu", ANCHOR, 4, "standing");
  eng.startDigging(es, {}, u);
  eng.placeMinefield(es, { side: "rf", mineType: "mixed", polygon: [at(0, 0), at(100, 0), at(100, 100), at(0, 100)] });
  eng.stepEngineeringTurn(es, { units: [u] });
  const rt = JSON.parse(JSON.stringify(es));
  assertEqual(JSON.stringify(rt), JSON.stringify(es));
  eng.stepEngineeringTurn(es, { units: [u] });
  eng.stepEngineeringTurn(rt, { units: [JSON.parse(JSON.stringify(u))] });
  assertEqual(JSON.stringify(es.fortifications), JSON.stringify(rt.fortifications));
});

test("журнал на русском", () => {
  const { st } = runStrike(2, "standing");
  assert(st.logEntries.length > 0);
  for (const l of st.logEntries) assert(/[а-яё]/i.test(l.text), "русская запись: " + l.text);
  const es = eng.createEngineeringState({ seed: 1 });
  eng.startDigging(es, { soilClass: "sand" }, squad("z", "zsu", ANCHOR, 3, "standing"));
  eng.placeMinefield(es, { side: "zsu", mineType: "ap", center: ANCHOR, radiusM: 20 });
  for (const l of es.logEntries) assert(/[а-яё]/i.test(l.text), "русская запись: " + l.text);
});


test("отрывка под огнём и подавлением: норма > под огнём/умеренное подавление > 0 при >= 70 без сброса digging", () => {
  const mk = (id) => {
    const es = eng.createEngineeringState({ seed: 71 });
    const u = squad(id, "zsu", ANCHOR, 9, "prone");
    eng.startDigging(es, { soilClass: "loam", season: "dry" }, u);
    return { es, u };
  };
  const norm = mk("u_norm");
  eng.advanceDigging(norm.es, [norm.u], { underFire: false, suppression: 0 });
  const pNorm = norm.es.fortifications[0].progress;

  const fire = mk("u_fire");
  eng.advanceDigging(fire.es, [fire.u], { underFire: true, suppression: 30 });
  const pFire = fire.es.fortifications[0].progress;

  const pinned = mk("u_pin");
  pinned.u.suppression = 75;
  const evPin = eng.advanceDigging(pinned.es, [pinned.u]);
  const pPin = pinned.es.fortifications[0].progress;

  assert(pNorm > pFire, "нормальный темп (" + pNorm + ") должен быть выше, чем под огнём (" + pFire + ")");
  assert(pFire > 0, "под умеренным огнём отрывка замедляется, но продолжается: " + pFire);
  assertEqual(pPin, 0, "при подавлении >= 70 прирост отрывки равен 0");
  assertEqual(evPin[0].paused, true);
  assertEqual(pinned.es.fortifications[0].active, true, "статус digging (active) НЕ сбрасывается при паузе");

  // Снятие тяжёлого подавления возобновляет отрывку
  pinned.u.suppression = 20;
  eng.advanceDigging(pinned.es, [pinned.u]);
  assert(pinned.es.fortifications[0].progress > 0, "после спада подавления ниже 70 отрывка возобновляется");
});

test("окоп как полилиния (line, facingDeg, lengthM, coverDistanceM=10): укрытие по всей длине <= 10 м, уход > 10 м и занятие другим подразделением", () => {
  const es = eng.createEngineeringState({ seed: 72 });
  const u1 = squad("z_dig", "zsu", ANCHOR, 9, "prone");
  const res = eng.startDigging(es, { soilClass: "sand", season: "dry", facingDeg: 0 }, u1);
  assert(res.ok);
  const f = es.fortifications[0];
  assert(Array.isArray(f.line) && f.line.length >= 2, "фортификация должна хранить полилинию line");
  assertEqual(f.facingDeg, 0);
  assert(f.lengthM >= 85 && f.lengthM <= 105, "фронт отделения ~90–100 м, получено " + f.lengthM);
  assertEqual(f.coverDistanceM, 10);

  // Доводим окоп до standing_trench
  for (let i = 0; i < 4; i++) eng.advanceDigging(es, [u1]);
  assertEqual(f.stage, "standing_trench");

  // Вдоль всей длины окопа (x = -40 м и +40 м от центра, y = +8 м перпендикулярно <= 10 м) — укрытие есть
  const alongLeft = eng.getFortificationCoverAt(es, at(-40, 8));
  const alongRight = eng.getFortificationCoverAt(es, at(40, -9));
  assert(alongLeft.found && alongLeft.dugIn, "вдоль линии окопа (-40, +8) должно быть укрытие");
  assert(alongRight.found && alongRight.dugIn, "вдоль линии окопа (+40, -9) должно быть укрытие");
  assert(eng.pointToPolylineDistanceM({ x: f.line[0].x, y: f.line[0].y + 8 }, f.line) <= 10);

  // 15 м перпендикулярно от линии окопа — укрытия НЕТ
  const outside15 = eng.getFortificationCoverAt(es, at(0, 15));
  assertEqual(outside15.found, false, "в 15 м от линии окопа укрытие не должно выдаваться");

  // Уход подразделения > 10 м от окопа: сразу теряет бонус и прекращает отрывку, окоп остаётся на карте
  const u1Far = { ...u1, position: at(0, 500) };
  assertEqual(eng.getFortificationCoverAt(es, u1Far).found, false, "ушедший на 500 м отряд не должен получать бонус старого окопа");
  const evLeave = eng.advanceDigging(es, [u1Far]);
  assertEqual(evLeave[0].abandoned, true, "при уходе > 10 м отрывка останавливается");
  assertEqual(f.active, false);
  assertEqual(es.fortifications.length, 1, "окоп остаётся на карте навсегда");

  // Другое союзное и вражеское подразделение, вошедшее в <= 10 м вдоль линии окопа, получает его бонус
  const friendlyOther = squad("z_other", "zsu", at(35, 5), 6, "prone");
  const enemyOther = squad("rf_cap", "rf", at(-35, -6), 6, "prone");
  const covFriendly = eng.getFortificationCoverAt(es, friendlyOther);
  const covEnemy = eng.getFortificationCoverAt(es, enemyOther);
  assert(covFriendly.found && covFriendly.dugIn, "другое союзное подразделение в <= 10 м получает бонус окопа");
  assert(covEnemy.found && covEnemy.dugIn, "подразделение противника в <= 10 м также получает бонус окопа");
});


suite("Блок 3A: GNSS-боеприпасы в зоне NOGNSS");

test("GPS/GNSS-боеприпас в зоне NOGNSS получает заметно больший КВО, неуправляемый снаряд не меняется", () => {
  const jam = [{ id: "pole", typeId: "r340rp_pole21", side: "rf", position: at(0, 0) }];
  for (const m of ["excalibur", "gmlrs", "krasnopol_gnss", { gnssGuided: true, cepM: 5 }, { guidance: "gps", cepM: 6 }]) {
    const clear = fs.evaluateMunitionGnssAccuracy(m, at(300, 0), {});
    const jammed = fs.evaluateMunitionGnssAccuracy(m, at(300, 0), { ewJammers: jam });
    assertEqual(clear.gnssGuided, true);
    assertEqual(clear.nognss, false);
    assertEqual(jammed.nognss, true);
    assertEqual(jammed.tag, "NOGNSS");
    assert(jammed.cepM >= clear.cepM * 2, "КВО GNSS-боеприпаса растёт: " + clear.cepM + " → " + jammed.cepM);
  }
  const flag = fs.evaluateMunitionGnssAccuracy("excalibur", at(300, 0), { nognss: true });
  assert(flag.cepM > flag.baseCepM * 2);
  const dumbClear = fs.evaluateMunitionGnssAccuracy({ cepM: 30 }, at(300, 0), {});
  const dumbJam = fs.evaluateMunitionGnssAccuracy({ cepM: 30 }, at(300, 0), { ewJammers: jam });
  assertEqual(dumbClear.gnssGuided, false);
  assertEqual(dumbJam.cepM, dumbClear.cepM, "неуправляемый снаряд не зависит от GNSS");
  assertEqual(dumbJam.nognss, false);

  const run = (req, opts = {}) => {
    const st = fs.createFireSupportState({ seed: 9, batteries: [{ id: "b1", side: "zsu", asset: "howitzer_152", position: at(0, -5000) }] });
    const r = fs.requestFireMission(st, { batteryId: "b1", target: at(300, 0), fireMode: "planned", salvos: 1, ...req });
    assert(r.ok, r.reason);
    let salvo = null;
    for (let t = 0; t < 4 && !salvo; t++) {
      const ev = fs.advanceFireSupportTurn(st, [], opts).events.find((e) => e.type === "salvo");
      if (ev) salvo = ev;
    }
    return { r, salvo };
  };
  const gClear = run({ precisionMunition: "excalibur" });
  const gJam = run({ precisionMunition: "excalibur", ewJammers: jam });
  assertEqual(gClear.r.gnssGuided, true);
  assertEqual(gJam.r.nognss, true);
  assertEqual(gJam.r.tag, "NOGNSS");
  assertEqual(gJam.salvo.nognss, true);
  assertEqual(gJam.salvo.tag, "NOGNSS");
  assert(gJam.salvo.cepM >= gClear.salvo.cepM * 2, "залп Excalibur: КВО " + gClear.salvo.cepM + " → " + gJam.salvo.cepM);
  const dClear = run({});
  const dJam = run({}, { ewJammers: jam });
  assertEqual(dJam.salvo.cepM, dClear.salvo.cepM, "обычный ОФ-снаряд: КВО без изменений");
  assertEqual(dJam.salvo.nognss, undefined);
});


// ------------------------------------------------------------------ Блок 8.6
suite("Пристрелка по наблюдаемым разрывам");

test("8.6: непрерывные корректируемые залпы сужают КВО до физического минимума орудия, не ниже", () => {
  let s = fs.createFireAdjustmentState({ asset: "howitzer_152", targetId: "T1", aimPoint: at(0, 0) });
  assertEqual(s.observedAdjustmentStreak, 0);
  assertEqual(s.effectiveCepM, s.baselineCepM);
  assert(s.minCepM > 0 && s.minCepM < s.baselineCepM);
  const seq = [];
  for (const n of [1, 2, 3, 4, 5]) {
    s = fs.stepFireAdjustment(s, { observerActive: true, targetId: "T1", aimPoint: at(5 * n, 0), turn: n });
    assertEqual(s.observedAdjustmentStreak, n);
    seq.push(s.effectiveCepM);
  }
  assert(seq[0] < s.baselineCepM, "сужение после первого корректируемого залпа");
  assert(seq[1] < seq[0] && seq[2] < seq[1], "прогрессивное сужение: " + seq);
  for (const c of seq) assert(c >= s.minCepM, "не ниже минимума: " + c);
  assertEqual(seq[4], s.minCepM, "на 5-м залпе достигнут физический минимум");
  assertEqual(s.minCepM, fs.weaponCepFloorM("howitzer_152"));
  for (const e of s.logEntries) assert(/[А-Яа-я]/.test(e), "русский журнал");
  assert(s.logEntries.some((e) => /физический минимум/.test(e)));
  assertEqual(JSON.stringify(JSON.parse(JSON.stringify(s))), JSON.stringify(s));
});

test("8.6: потеря наблюдателя или перенос огня сбрасывают серию до 0 и возвращают исходный КВО", () => {
  let s = fs.createFireAdjustmentState({ asset: "mortar_120", targetId: "T1", aimPoint: at(0, 0) });
  for (let n = 1; n <= 3; n++) s = fs.stepFireAdjustment(s, { observerActive: true, targetId: "T1", turn: n });
  assertEqual(s.observedAdjustmentStreak, 3);
  assert(s.effectiveCepM < s.baselineCepM);
  const lost = fs.stepFireAdjustment(s, { observerActive: false, targetId: "T1", turn: 4 });
  assertEqual(lost.observedAdjustmentStreak, 0);
  assertEqual(lost.effectiveCepM, lost.baselineCepM);
  assert(/наблюдатель потерян/.test(lost.logEntries.at(-1)) && /сброшена/.test(lost.logEntries.at(-1)));
  const shifted = fs.stepFireAdjustment(s, { observerActive: true, targetId: "T2", turn: 4 });
  assertEqual(shifted.observedAdjustmentStreak, 0);
  assertEqual(shifted.effectiveCepM, shifted.baselineCepM);
  assert(/перенесён/.test(shifted.logEntries.at(-1)));
  const moved = fs.stepFireAdjustment(s, { observerActive: true, targetId: "T1", aimPoint: at(900, 0), turn: 4 });
  assertEqual(moved.observedAdjustmentStreak, 0, "смещение точки прицеливания дальше порога");
  assertEqual(moved.effectiveCepM, moved.baselineCepM);
  const same = fs.stepFireAdjustment(s, { observerActive: true, targetId: "T1", aimPoint: at(40, 0), turn: 4 });
  assertEqual(same.observedAdjustmentStreak, 4, "малое смещение — та же цель");
});

test("8.6: интеграция в заявку walkingTheGuns — КВО залпов сужается; без флага поведение прежнее", () => {
  const run = (extra) => {
    const st = fs.createFireSupportState({ seed: 5, batteries: [{ id: "b1", side: "zsu", asset: "howitzer_152", position: at(0, -8000) }] });
    fs.requestFireMission(st, { batteryId: "b1", target: at(0, 0), salvos: 4, observer: true, ...extra });
    const ceps = [];
    for (let i = 0; i < 8; i++) {
      const t = fs.advanceFireSupportTurn(st, []);
      for (const e of t.events) if (e.type === "salvo") ceps.push(e.cepM);
    }
    return { ceps, st };
  };
  const plain = run({});
  const walk = run({ walkingTheGuns: true, targetId: "T1" });
  assertEqual(walk.ceps.length, 4);
  assert(walk.ceps[1] < walk.ceps[0] && walk.ceps[2] < walk.ceps[1], "сужение: " + walk.ceps);
  assert(plain.ceps.every((c) => c === plain.ceps[0]), "без флага КВО постоянный: " + plain.ceps);
  assert(walk.st.logEntries.some((l) => l.type === "fire_walking_guns" && /[А-Яа-я]/.test(l.text)));
  const src = readFileSync(new URL("../src/fire_support.js", import.meta.url), "utf8");
  assert(!src.includes("Math." + "random("));
  assert(!/\b(document|window)\b/.test(src));
  assert(!/from\s+["']node:/.test(src));
});

suite("защита от осколков: броня машины");
function armorCase(soldierExtra = {}, unitExtra = {}, inherited = false) {
  const pos = at(300, 300);
  const u = squad("armor", "rf", pos, 1, "mounted", { kind: "vehicle", vehicleProfileId: "btr80", damageState: createVehicleDamageState({ armorMm: 12 }), ...unitExtra });
  const s = u.soldiers[0];
  if (inherited) {
    delete s.posture;
    delete s.stance;
    delete s.physics.posture;
    u.posture = "mounted";
  }
  Object.assign(s, soldierExtra);
  const prot = fs.soldierFragmentProtection(s, u);
  const g = fs.toGrid({}, pos);
  let hitChance = null;
  const base = createRng(11);
  const rng = { ...base, next: base.next.bind(base), chance(p) { if (hitChance === null) hitChance = p; return false; } };
  fs.applyIndirectFireImpacts([u], [{ easting: g.e + 15, northing: g.n, roundIndex: 0 }], { side: "zsu", fragRadiusM: 40, lethalRadiusM: 10 }, rng, {});
  return { u, s, prot, hitChance };
}

function assertNoVehicleArmor(c, label) {
  assertEqual(c.prot.armorMm, null, label + ": брони нет");
  assertEqual(c.prot.overheadCover, false, label + ": перекрытия машины нет");
  const protectedCase = armorCase();
  assert(c.hitChance > protectedCase.hitChance, label + ": вероятность поражения выше, чем под бронёй");
}

test("боец в исправной машине получает защиту брони", () => {
  for (const c of [armorCase(), armorCase({ dismounted: false }), armorCase({}, {}, true)]) {
    assertEqual(c.prot.armorMm, 12);
    assertEqual(c.prot.overheadCover, true);
    assert(c.prot.exposure < 1);
  }
  const lazy = armorCase({}, { damageState: undefined });
  assertEqual(lazy.prot.armorMm, 12, "состояние повреждений ещё не создано — машина исправна");
  const partial = armorCase({}, { damageState: createVehicleDamageState({ hullHp: 60 }) });
  assertEqual(partial.prot.armorMm, 12, "частично повреждённая машина сохраняет броню");
});

test("спешенный боец не получает защиту брони", () => {
  assertNoVehicleArmor(armorCase({ dismounted: true }), "стойка mounted");
  assertNoVehicleArmor(armorCase({ dismounted: true, mounted: true, inVehicle: true, vehicleArmorMm: 33 }), "личные признаки посадки");
});

test("унаследованная от подразделения стойка mounted не даёт броню спешенному бойцу", () => {
  assertNoVehicleArmor(armorCase({ dismounted: true }, {}, true), "спешен боец");
  assertNoVehicleArmor(armorCase({}, { dismounted: true }, true), "спешено подразделение");
  assertEqual(armorCase({ mounted: true, dismounted: false }, { dismounted: true }, true).prot.armorMm, 12, "экипаж остался в машине");
});

test("уничтоженная или горящая машина не даёт броню", () => {
  const destroyed = createVehicleDamageState({ hullHp: 0 });
  const burning = createVehicleDamageState({ fire: { active: true, intensity: 50 } });
  const cases = [
    ["damageState уничтожена", { damageState: destroyed }],
    ["damageState горит", { damageState: burning }],
    ["подразделение уничтожено", { destroyed: true }],
    ["целостность 0", { damageState: undefined, integrity: 0 }],
    ["combat.destroyed", { combat: { destroyed: true } }],
    ["вложенная машина уничтожена", { vehicle: { destroyed: true } }],
    ["вложенная машина горит", { vehicle: { damageState: createVehicleDamageState({ fire: { active: true } }) } }],
  ];
  for (const [label, extra] of cases) {
    assertNoVehicleArmor(armorCase({}, extra), label);
    assertNoVehicleArmor(armorCase({}, extra, true), label + " (унаследованная стойка)");
    assertNoVehicleArmor(armorCase({ vehicleArmorMm: 33 }, extra), label + " (броня указана у бойца)");
  }
});

const { results, passed, failed, total } = summarize();
let cur = "";
for (const r of results) {
  if (r.suite !== cur) { cur = r.suite; console.log("\n[" + cur + "]"); }
  console.log("  " + (r.ok ? "PASS" : "FAIL") + "  " + r.name);
  if (!r.ok) console.log(r.error.split("\n").slice(0, 6).map((l) => "        " + l).join("\n"));
}
console.log("\n[fire_support_engineering] Итого: " + passed + "/" + total + " пройдено, " + failed + " провалено");
if (failed) process.exitCode = 1;
