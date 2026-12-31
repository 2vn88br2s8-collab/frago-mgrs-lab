// Тесты пользовательской оси соприкосновения в Полигоне:
// прямая и ломаная (90°/120°) оси, офсет-полосы без самопересечений, живая валидация,
// цели ИИ/победы, сохранение в настройке и compact-delta-v1 round-trip.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createDefaultSandboxSetup,
  validateSandboxSetup,
  serializeSandboxSetup,
  deserializeSandboxSetup,
  buildSandboxScenario,
  applySandboxScenarioToState,
  createDeploymentPhase,
  validateDeploymentMove,
  moveDeploymentUnit,
  getDeploymentView,
  evaluateDeploymentNorms,
  validateContactAxis,
  setDeploymentLosProvider,
} from "../src/quick_battle.js";
import { distanceMeters, azimuthDeg, offsetMeters, latLonToMgrs, latLonToUtm, utmZoneFor } from "../src/mgrs.js";
import { isPointInZone } from "../src/victory.js";
import { createGameState, serializeGameState } from "../src/turn_engine.js";
import { createHistoryStore, recordTurnSnapshot, exportSaveJson, importSaveJson, rewindToTurn } from "../src/save_history.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

// Для скорости и чистоты геометрических тестов используем детерминированный LOS-провайдер
setDeploymentLosProvider(() => true);

let passed = 0;
let failed = 0;

function runTest(name, fn) {
  try {
    fn();
    passed++;
    console.log("  PASS:", name);
  } catch (err) {
    failed++;
    console.error("  FAIL:", name);
    console.error("   ", err && err.stack ? err.stack : err);
  }
}

// Независимая проверка простоты многоугольника (отсутствие самопересечений несмежных рёбер)
function hasSelfIntersection(poly) {
  const z = utmZoneFor(poly[0].lat, poly[0].lon);
  const pts = poly.map((p) => {
    const u = latLonToUtm(p.lat, p.lon, { zone: z });
    return { x: u.eastingM, y: u.northingM };
  });
  const n = pts.length;
  const ccw = (a, b, c) => (c.y - a.y) * (b.x - a.x) - (b.y - a.y) * (c.x - a.x);
  const properIntersect = (a, b, c, d) => {
    const d1 = ccw(a, b, c), d2 = ccw(a, b, d);
    const d3 = ccw(c, d, a), d4 = ccw(c, d, b);
    return ((d1 > 1e-3 && d2 < -1e-3) || (d1 < -1e-3 && d2 > 1e-3))
      && ((d3 > 1e-3 && d4 < -1e-3) || (d3 < -1e-3 && d4 > 1e-3));
  };
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const c = pts[j], d = pts[(j + 1) % n];
      if (properIntersect(a, b, c, d)) return true;
    }
  }
  return false;
}

function angDiffDeg(a, b) {
  return Math.abs((((a - b) % 360) + 540) % 360 - 180);
}

// Центр Гостомеля (внутри кэшированного рельефа terrain_dem)
const HOSTOMEL_CENTER = { lat: 50.585, lon: 30.235 };

console.log("=== sandbox_contact_axis.test.mjs ===");

runTest("1. Default axis unchanged when contactAxis is absent", () => {
  const setup = createDefaultSandboxSetup();
  assert.equal(setup.contactAxis, undefined);
  const sc = buildSandboxScenario(setup);
  assert.equal(sc.location.contactAxis, undefined);
  assert.equal(sc.deployment.sides.zsu.zone.corners.length, 4);
  assert.equal(sc.deployment.sides.rf.zone.corners.length, 4);
});

runTest("2. Custom straight axis (MGRS & lat/lon): parallel strips at 3 km, opposite sides, axisSides option", () => {
  // Прямая ось с юга на север длиной 6 км (азимут 0°)
  const p0 = offsetMeters(HOSTOMEL_CENTER, 0, -3000);
  const p1 = offsetMeters(HOSTOMEL_CENTER, 0, 3000);
  const axisMgrs = [latLonToMgrs(p0.lat, p0.lon, 1), latLonToMgrs(p1.lat, p1.lon, 1)];

  const setup = createDefaultSandboxSetup({ contactAxis: axisMgrs });
  const check = validateSandboxSetup(setup);
  assert.equal(check.ok, true, "setup with MGRS contactAxis valid: " + check.errors.join("; "));

  const sc = buildSandboxScenario(setup);
  const zZsu = sc.deployment.sides.zsu.zone;
  const zRf = sc.deployment.sides.rf.zone;

  assert.equal(zZsu.frontDepthM, 3000);
  assert.equal(zZsu.rearDepthM, 18000);
  assert.equal(zRf.frontDepthM, 3000);
  assert.equal(zRf.rearDepthM, 18000);

  // По правилу: при движении P0 -> P1 (на север, азимут 0°), left (zsu) — западнее (меньше lon), right (rf) — восточнее (больше lon)
  for (const c of zZsu.corners) assert.ok(c.lon < HOSTOMEL_CENTER.lon, "ZSU strip on left (west) of north-bound axis");
  for (const c of zRf.corners) assert.ok(c.lon > HOSTOMEL_CENTER.lon, "RF strip on right (east) of north-bound axis");

  // Передний край — 3000 м от оси, тыльное основание — 18000 м от оси
  const frontDistZsu = distanceMeters(p0, zZsu.frontLine[0]);
  const rearMidZsu = {
    lat: (zZsu.rearLine[0].lat + zZsu.rearLine[1].lat) / 2,
    lon: (zZsu.rearLine[0].lon + zZsu.rearLine[1].lon) / 2,
  };
  const rearDistZsu = distanceMeters(HOSTOMEL_CENTER, rearMidZsu);
  assert.ok(Math.abs(frontDistZsu - 3000) < 5, "ZSU front at 3000 m, got " + frontDistZsu);
  assert.ok(Math.abs(rearDistZsu - 18000) < 5, "ZSU rear at 18000 m, got " + rearDistZsu);

  // Все отряды обеих сторон внутри своих зон и на противоположных сторонах линии
  const phase = createDeploymentPhase(sc);
  for (const u of sc.units) {
    const mv = validateDeploymentMove(phase, u.side, u.id, u.position);
    assert.equal(mv.ok, true, "unit " + u.id + " inside own zone: " + mv.reasonRu);
    if (u.side === "zsu") assert.ok(u.position.lon < HOSTOMEL_CENTER.lon, "ZSU unit west of axis");
    else assert.ok(u.position.lon > HOSTOMEL_CENTER.lon, "RF unit east of axis");
  }

  // FOW-safe view содержит только свои отряды и точки оси
  const viewZsu = getDeploymentView(phase, "zsu");
  assert.ok(Array.isArray(viewZsu.contactAxis.points) && viewZsu.contactAxis.points.length === 2);
  assert.ok(viewZsu.units.every((u) => u.id.startsWith("zsu_")));

  // Опция axisSides меняет стороны местами
  const swapped = createDefaultSandboxSetup({
    contactAxis: [p0, p1],
    axisSides: { left: "rf", right: "zsu" },
  });
  const scSwapped = buildSandboxScenario(swapped);
  assert.ok(scSwapped.deployment.sides.zsu.zone.corners.every((c) => c.lon > HOSTOMEL_CENTER.lon), "swapped ZSU on east");
  assert.ok(scSwapped.deployment.sides.rf.zone.corners.every((c) => c.lon < HOSTOMEL_CENTER.lon), "swapped RF on west");
});

runTest("3. Bent polylines (90° and 120° bends): non-self-overlapping strips, units inside, local facing", () => {
  // 90° изгиб: юг -> центр (4 км на север), затем центр -> восток (4 км на восток)
  const a0 = offsetMeters(HOSTOMEL_CENTER, 0, -4000);
  const a1 = { ...HOSTOMEL_CENTER };
  const a2 = offsetMeters(HOSTOMEL_CENTER, 4000, 0);

  const setup90 = createDefaultSandboxSetup({ contactAxis: [a0, a1, a2] });
  const sc90 = buildSandboxScenario(setup90);
  const phase90 = createDeploymentPhase(sc90);

  for (const side of ["zsu", "rf"]) {
    const z = sc90.deployment.sides[side].zone;
    assert.ok(z.polygon.length >= 4, side + " bent strip has >=4 vertices");
    if (side === "zsu") assert.ok(z.polygon.length > 4, "outer bent strip has >4 vertices");
    assert.equal(hasSelfIntersection(z.polygon), false, side + " 90° strip must not self-intersect");
  }

  // Все отряды внутри своих изогнутых полос
  for (const u of sc90.units) {
    const mv = validateDeploymentMove(phase90, u.side, u.id, u.position);
    assert.equal(mv.ok, true, "90° bent unit " + u.id + " inside strip: " + mv.reasonRu);
  }

  // Фронт отрядов на разных участках 90° изгиба смотрит по локальной нормали к оси:
  // для RF (внутренняя сторона 90° угла): плечо 1 смотрит на 270° (запад), плечо 2 — на 0° (север)
  const zsuUnits = sc90.units.filter((u) => u.side === "zsu");
  const rfUnits = sc90.units.filter((u) => u.side === "rf");
  const rfBearings = rfUnits.map((u) => u.sectorBearingDeg);
  assert.ok(rfBearings.some((b) => angDiffDeg(b, 270) < 5), "RF leg 1 faces ~270° (west), got: " + [...new Set(rfBearings)].join(", "));
  assert.ok(rfBearings.some((b) => angDiffDeg(b, 0) < 5), "RF leg 2 faces ~0° (north), got: " + [...new Set(rfBearings)].join(", "));
  // для ZSU (внешняя дуга изгиба): веер локальных нормалей вокруг 135° (разброс >= 30°)
  const zsuBearings = zsuUnits.map((u) => u.sectorBearingDeg);
  assert.ok(Math.max(...zsuBearings) - Math.min(...zsuBearings) >= 30, "ZSU units fan across outer bend arc, got: " + [...new Set(zsuBearings)].join(", "));

  // Ручное перемещение на противоположную сторону оси отклоняется
  const zsuSample = zsuUnits[0];
  const badPos = sc90.units.find((u) => u.side === "rf").position;
  const badMove = validateDeploymentMove(phase90, "zsu", zsuSample.id, badPos);
  assert.equal(badMove.ok, false, "move to enemy side must be rejected");

  // Нормы развёртывания вычисляются без ошибок
  const norms = evaluateDeploymentNorms(sc90, "zsu");
  assert.equal(typeof norms.ok, "boolean");

  // 120° изгиб (острый поворот на 60° от прямой)
  const b0 = offsetMeters(HOSTOMEL_CENTER, -3500, -2000);
  const b1 = { ...HOSTOMEL_CENTER };
  const b2 = offsetMeters(HOSTOMEL_CENTER, 3500, -2000);
  const sc120 = buildSandboxScenario(createDefaultSandboxSetup({ contactAxis: [b0, b1, b2] }));
  for (const side of ["zsu", "rf"]) {
    const z = sc120.deployment.sides[side].zone;
    assert.equal(hasSelfIntersection(z.polygon), false, side + " 120° strip must not self-intersect");
  }
  const phase120 = createDeploymentPhase(sc120);
  for (const u of sc120.units) {
    assert.equal(validateDeploymentMove(phase120, u.side, u.id, u.position).ok, true, "120° unit inside strip");
  }
});

runTest("4. Live validation API fires each required warning and rejects invalid axes", () => {
  // 4a. Короткая ось (< 5 км) -> axis_too_short
  const s0 = offsetMeters(HOSTOMEL_CENTER, 0, -1000);
  const s1 = offsetMeters(HOSTOMEL_CENTER, 0, 1000);
  const resShort = validateContactAxis([s0, s1]);
  assert.equal(resShort.ok, true);
  assert.ok(resShort.warnings.some((w) => w.code === "axis_too_short" && w.reasonRu), "axis_too_short warning fired");

  // 4b. Вырожденный (почти нулевой) сегмент -> degenerate_segment
  const d0 = offsetMeters(HOSTOMEL_CENTER, -3000, 0);
  const d1 = offsetMeters(HOSTOMEL_CENTER, 0, 0);
  const d2 = offsetMeters(HOSTOMEL_CENTER, 2, 0); // 2 м от d1
  const d3 = offsetMeters(HOSTOMEL_CENTER, 3000, 0);
  const resDegen = validateContactAxis([d0, d1, d2, d3]);
  assert.equal(resDegen.ok, true);
  assert.ok(resDegen.warnings.some((w) => w.code === "degenerate_segment" && w.reasonRu), "degenerate_segment warning fired");

  // 4c. Самопересечение (X-образная полилиния) -> self_intersection
  const x0 = offsetMeters(HOSTOMEL_CENTER, -1250, -1250);
  const x1 = offsetMeters(HOSTOMEL_CENTER, 1250, 1250);
  const x2 = offsetMeters(HOSTOMEL_CENTER, -1250, 1250);
  const x3 = offsetMeters(HOSTOMEL_CENTER, 1250, -1250);
  const resSelf = validateContactAxis([x0, x1, x2, x3]);
  assert.equal(resSelf.ok, true);
  assert.ok(resSelf.warnings.some((w) => w.code === "self_intersection" && w.reasonRu), "self_intersection warning fired");

  // 4d. Выход полосы за границы театра боевых действий -> strip_out_of_coverage
  const far0 = { lat: 43.70, lon: 37.30 };
  const far1 = { lat: 43.76, lon: 37.30 };
  const resCov = validateContactAxis([far0, far1]);
  assert.equal(resCov.ok, true);
  assert.ok(resCov.warnings.some((w) => w.code === "strip_out_of_coverage" && w.side === "zsu" && w.reasonRu), "strip_out_of_coverage zsu fired");
  assert.ok(resCov.warnings.some((w) => w.code === "strip_out_of_coverage" && w.side === "rf" && w.reasonRu), "strip_out_of_coverage rf fired");
  for (const [side, displayName] of [["zsu", "ЗСУ (синие)"], ["rf", "ЗСУ (тёмно-синие)"]]) {
    const warning = resCov.warnings.find((w) => w.code === "strip_out_of_coverage" && w.side === side);
    assert.equal(warning.reasonRu, "Полоса развёртывания стороны «" + displayName + "» выходит за границы театра боевых действий.");
    assert.equal(/zsu|rf/i.test(warning.reasonRu), false, "warning does not print raw side id");
  }

  // 4e. Ошибки валидации: < 2 точек, невалидный MGRS, NaN, нулевая длина
  assert.equal(validateContactAxis([HOSTOMEL_CENTER]).ok, false);
  assert.equal(validateContactAxis(["NOT_AN_MGRS", "36UUB0129709498"]).ok, false);
  assert.equal(validateContactAxis([{ lat: NaN, lon: 30 }, HOSTOMEL_CENTER]).ok, false);
  assert.equal(validateContactAxis([HOSTOMEL_CENTER, HOSTOMEL_CENTER]).ok, false);
});

runTest("5. AI tasks & doctrinal victory objectives use custom bent axis (att/def, att/att, def/def)", () => {
  const a0 = offsetMeters(HOSTOMEL_CENTER, 0, -4000);
  const a1 = { ...HOSTOMEL_CENTER };
  const a2 = offsetMeters(HOSTOMEL_CENTER, 4000, 0);

  // 5a. attack_defense: цель наступающего = передняя полоса обороняющегося (изогнутый полигон + center + radiusM)
  const setupAD = createDefaultSandboxSetup({
    contactAxis: [a0, a1, a2],
    sides: { zsu: { task: { type: "attack" } }, rf: { task: { type: "defense" } } },
  });
  const scAD = buildSandboxScenario(setupAD);
  const atkObj = scAD.sideTasks.zsu.area;
  const defObj = scAD.sideTasks.rf.area;
  assert.equal(atkObj.id, "obj_1");
  assert.equal(defObj.id, "def_area_rf");
  assert.equal(atkObj.shape, "polygon");
  assert.ok(atkObj.polygon.length > 4, "attacker objective is a resampled battalion contour");
  assert.equal(atkObj.labelRu, "AO");
  assert.equal(atkObj.labelUk, "AO");
  assert.equal(hasSelfIntersection(atkObj.polygon), false, "objective polygon does not self-intersect");
  assert.ok(typeof atkObj.center === "string" && atkObj.radiusM > 0, "objective has center and radiusM");
  // Точка на передней линии обороняющегося (РФ) внутри цели
  const rfFrontUnit = scAD.units.find((u) => u.side === "rf" && scAD.deployment.sides.rf.echelonByUnit[u.id]?.echelon === 1);
  assert.ok(isPointInZone(rfFrontUnit.position, atkObj), "defender front unit lies inside bent objective polygon");

  // 5b. attack_attack: общая цель — круг на середине оси по длине дуги (в точке a1)
  const setupAA = createDefaultSandboxSetup({
    contactAxis: [a0, a1, a2],
    sides: { zsu: { task: { type: "attack" } }, rf: { task: { type: "attack" } } },
  });
  const scAA = buildSandboxScenario(setupAA);
  assert.equal(scAA.sideTasks.zsu.area.shape, "circle");
  assert.equal(scAA.sideTasks.rf.area.id, scAA.sideTasks.zsu.area.id);
  // Середина оси [a0, a1, a2] (два равных плеча по 4 км) — это точка a1
  assert.ok(distanceMeters(scAA.location.center, a1) < 10, "midpoint by arc length is at bend vertex a1");
  assert.ok(isPointInZone(a1, scAA.sideTasks.zsu.area), "att/att circle covers arc-length midpoint");

  // 5c. defense_defense: каждая сторона удерживает свою изогнутую полосу
  const setupDD = createDefaultSandboxSetup({
    contactAxis: [a0, a1, a2],
    sides: { zsu: { task: { type: "defense" } }, rf: { task: { type: "defense" } } },
  });
  const scDD = buildSandboxScenario(setupDD);
  assert.equal(scDD.sideTasks.zsu.area.id, "def_area_zsu");
  assert.equal(scDD.sideTasks.rf.area.id, "def_area_rf");
  assert.ok(scDD.sideTasks.zsu.area.polygon.length > 4);
  assert.ok(scDD.sideTasks.rf.area.polygon.length > 4);
});

runTest("6. Axis survives setup save/load and compact-delta-v1 export/import round-trip", () => {
  const p0 = offsetMeters(HOSTOMEL_CENTER, -3000, -1000);
  const p1 = { ...HOSTOMEL_CENTER };
  const p2 = offsetMeters(HOSTOMEL_CENTER, 3000, -1000);
  const axisInput = [latLonToMgrs(p0.lat, p0.lon, 1), { lat: p1.lat, lon: p1.lon }, latLonToMgrs(p2.lat, p2.lon, 1)];

  const setup = createDefaultSandboxSetup({
    contactAxis: axisInput,
    axisSides: { left: "rf", right: "zsu" },
  });
  const jsonSetup = serializeSandboxSetup(setup);
  const loadedSetup = deserializeSandboxSetup(jsonSetup);
  assert.deepEqual(loadedSetup.contactAxis, axisInput);
  assert.deepEqual(loadedSetup.axisSides, { left: "rf", right: "zsu" });

  // Сценарий -> состояние -> compact-delta-v1 сохранение -> экспорт/импорт -> откат
  const sc = buildSandboxScenario(loadedSetup);
  const gs = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  applySandboxScenarioToState(gs, sc);
  const snap1 = serializeGameState(gs);

  const store = createHistoryStore(snap1, { seed: loadedSetup.seed, summary: "Ход 1" });
  const snap2 = JSON.parse(JSON.stringify(snap1));
  snap2.turn = 2;
  recordTurnSnapshot(store, snap2, { summary: "Ход 2" });

  const exported = exportSaveJson(store);
  const reimported = importSaveJson(exported);
  const t2 = rewindToTurn(reimported, 2);

  assert.deepEqual(t2.sandboxSetup.contactAxis, axisInput, "setup.contactAxis survived compact-delta-v1");
  assert.deepEqual(t2.contactAxis, sc.location.contactAxis, "state.contactAxis survived compact-delta-v1");
  assert.deepEqual(
    t2.sandboxVictory.objectivesBySide.zsu.polygon,
    sc.sandboxVictory.objectivesBySide.zsu.polygon,
    "bent objective polygon survived compact-delta-v1"
  );
});

runTest("7. Static hygiene: no nondeterministic RNG or forbidden abbreviation in modified files", () => {
  const rnd = "Math." + "random(";
  const forbidden = "\u0411\u0420\u041e";
  for (const rel of ["src/sandbox_deployment.js", "src/quick_battle.js", "tests/sandbox_contact_axis.test.mjs"]) {
    const txt = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.ok(!txt.includes(rnd), rel + " must not contain nondeterministic RNG");
    assert.ok(!txt.includes(forbidden), rel + " must not contain forbidden abbreviation");
  }
});

console.log(`\nИтого: ${passed} PASS, ${failed} FAIL`);
if (failed > 0) process.exit(1);
