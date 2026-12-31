// tests/squad_engineering.test.mjs — тесты инженерного обеспечения отделения:
// resolveSquadFrontDeg, автоориентация окопа, заграждения отделения (мины и проволока),
// запас, таймер установки, evaluateObstacleTransit, getEngineeringView, buildEngineeringOrderPayload,
// hasEngineeringWork и совместимость со старыми сохранениями без obstacles.
// Запуск: node tests/squad_engineering.test.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as E from "../src/engineering.js";
import { offsetMeters, distanceMeters } from "../src/mgrs.js";
import rules from "../data/engineering_rules.json" with { type: "json" };
const FORBIDDEN_ABBR = "\u0411\u0420\u041E";
const FORBIDDEN_ABBR_RE = new RegExp("(?<![\\p{L}\\p{N}_])" + FORBIDDEN_ABBR + "(?![\\p{L}\\p{N}_])", "u");

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ANCHOR = { lat: 50.6025, lon: 30.1895 };
const at = (dx, dy) => offsetMeters(ANCHOR, dx, dy);

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log("  PASS  " + name);
  } catch (e) {
    failed++;
    console.log("  FAIL  " + name + " :: " + String(e && e.stack ? e.stack : e).split("\n").slice(0, 6).join("\n        "));
  }
}

function makeSquad(id, side, pos, extra = {}) {
  return {
    id,
    name: "Отделение " + id,
    side,
    alive: true,
    position: pos,
    suppression: 0,
    morale: 90,
    soldiers: Array.from({ length: 6 }, (_, i) => ({
      id: id + "_s" + i,
      alive: true,
      evacuated: false,
      combatCapable: true,
      statuses: { wounds: [], woundLevel: "none", casualtyStatus: "healthy", suppression: 0 },
    })),
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// 1. Ориентация фронта и окоп
// ---------------------------------------------------------------------------

test("resolveSquadFrontDeg: порядок приоритетов и значения по умолчанию (zsu=90, rf=270)", () => {
  assert.equal(E.resolveSquadFrontDeg({ side: "zsu" }), 90);
  assert.equal(E.resolveSquadFrontDeg({ side: "rf" }), 270);
  assert.equal(E.resolveSquadFrontDeg({ side: "zsu", bearingDeg: 15 }), 15);
  assert.equal(E.resolveSquadFrontDeg({ side: "zsu", bearingDeg: 15, sector: { azimuthDeg: 35 } }), 35);
  assert.equal(E.resolveSquadFrontDeg({ side: "zsu", sector: { bearingDeg: 45, azimuthDeg: 35 } }), 45);
  assert.equal(E.resolveSquadFrontDeg({ side: "zsu", reconSector: { bearingDeg: 60 }, sector: { bearingDeg: 45 } }), 60);
  assert.equal(E.resolveSquadFrontDeg({ side: "zsu", observationSector: { bearingDeg: 75 }, reconSector: { bearingDeg: 60 } }), 75);
  assert.equal(E.resolveSquadFrontDeg({ side: "zsu", ambushSector: { bearingDeg: 110 }, observationSector: { bearingDeg: 75 } }), 110);
  assert.equal(E.resolveSquadFrontDeg({ side: "zsu", headingDeg: 130, ambushSector: { bearingDeg: 110 } }), 130);
  assert.equal(E.resolveSquadFrontDeg({ side: "zsu", actionHeadingDeg: 145, headingDeg: 130 }), 145);
  assert.equal(E.resolveSquadFrontDeg({ side: "zsu", sectorBearingDeg: 160, actionHeadingDeg: 145 }), 160);
  assert.equal(E.resolveSquadFrontDeg({ side: "zsu", facingDeg: 200, sectorBearingDeg: 160 }), 200);
  assert.equal(E.resolveSquadFrontDeg({ side: "zsu", facingDeg: 200 }, { azimuthDeg: 225 }), 225);
  assert.equal(E.resolveSquadFrontDeg({ side: "zsu", facingDeg: 200 }, { facingDeg: 315, azimuthDeg: 225 }), 315);
  assert.equal(E.resolveSquadFrontDeg({ side: "zsu", facingDeg: -90 }), 270);
});

test("buildFortLine: окоп по умолчанию ложится вдоль фронта отделения (90° для zsu, 270° для rf), а не по 0°", () => {
  const es = E.createEngineeringState({ seed: 7 });
  const z = makeSquad("z1", "zsu", ANCHOR);
  const r = makeSquad("r1", "rf", at(500, 0));
  const fz = E.startDigging(es, { soilClass: "loam" }, z).fortification;
  const fr = E.startDigging(es, { soilClass: "loam" }, r).fortification;

  assert.equal(fz.facingDeg, 90);
  assert.equal(fr.facingDeg, 270);
  // При фронте на восток (90°) линия окопа идёт с севера на юг (dN >> dE)
  const dEz = Math.abs(fz.line[1].easting - fz.line[0].easting);
  const dNz = Math.abs(fz.line[1].northing - fz.line[0].northing);
  assert.ok(dNz > 40 && dEz < 1, "окоп zsu должен идти по меридиану, dE=" + dEz + " dN=" + dNz);
});

test("buildFortLine: при вытянутой линии живых бойцов окоп идёт вдоль неё, facingDeg в сторону фронта, укрытие сохраняется", () => {
  const es = E.createEngineeringState({ seed: 11 });
  // Бойцы стоят линией с ЮЗ на СВ (под 45°), фронт отделения на восток (90°) → нормаль должна смотреть на ЮВ (135°)
  const soldiers = [-20, -10, 0, 10, 20].map((t, i) => ({
    id: "s" + i,
    alive: true,
    evacuated: false,
    position: at(t, t),
  }));
  const u = makeSquad("z_line", "zsu", ANCHOR, { soldiers });
  const res = E.startDigging(es, { soilClass: "loam" }, u);
  const f = res.fortification;
  assert.equal(res.ok, true);
  // Ось линии бойцов: dx=dy (45°), перпендикуляр в сторону востока (90°) = 135°
  assert.ok(Math.abs(f.facingDeg - 135) < 2, "ожидался facingDeg ~135°, получено " + f.facingDeg);
  const dx = f.line[1].easting - f.line[0].easting;
  const dy = f.line[1].northing - f.line[0].northing;
  assert.ok(Math.abs(Math.abs(dx) - Math.abs(dy)) < 3, "линия окопа должна идти под ~45° вдоль бойцов");
  const cov = E.getFortificationCoverAt(es, u);
  assert.equal(cov.found, true);
  assert.ok(cov.distanceM <= 5, "окоп должен проходить через/рядом с позицией отделения, d=" + cov.distanceM);
});

test("buildFortLine: явные spec.facingDeg и spec.line работают как раньше", () => {
  const es = E.createEngineeringState({ seed: 12 });
  const soldiers = [-20, -10, 0, 10, 20].map((t, i) => ({
    id: "s" + i,
    alive: true,
    evacuated: false,
    position: at(t, t),
  }));
  const u1 = makeSquad("z_exp", "zsu", ANCHOR, { soldiers });
  const f1 = E.startDigging(es, { facingDeg: 0, soilClass: "loam" }, u1).fortification;
  assert.equal(f1.facingDeg, 0);
  assert.ok(Math.abs(f1.line[1].northing - f1.line[0].northing) < 1, "при facingDeg=0 линия горизонтальна");

  const u2 = makeSquad("z_raw", "zsu", at(300, 0));
  const pA = at(280, -15);
  const pB = at(320, 25);
  const f2 = E.startDigging(es, { line: [pA, pB], soilClass: "loam" }, u2).fortification;
  assert.equal(f2.line.length, 2);
  assert.ok(distanceMeters(pA, f2.line[0]) < 1);
  assert.ok(distanceMeters(pB, f2.line[1]) < 1);
});

// ---------------------------------------------------------------------------
// 2. Правила и запас
// ---------------------------------------------------------------------------

test("data/engineering_rules.json: валидная схема, tag 'допущение', без запрещённого сокращения", () => {
  const raw = fs.readFileSync(path.join(ROOT, "data/engineering_rules.json"), "utf8");
  assert.equal(rules.schema, "frago-mgrs-engineering-rules-v1");
  assert.equal(rules.stock.defaultSquad.tag, "допущение");
  assert.equal(rules.geometry.tag, "допущение");
  assert.equal(rules.consumption.ap.tag, "допущение");
  assert.equal(rules.consumption.at.tag, "допущение");
  assert.equal(rules.consumption.wire.tag, "допущение");
  assert.equal(rules.installation.tag, "допущение");
  assert.equal(rules.wireTransit.tag, "допущение");
  assert.equal(FORBIDDEN_ABBR_RE.test(raw), false, "не использовать запрещённое сокращение");
});

test("getEngineeringStock читает без изменения unit; ensureEngineeringStock создаёт запас", () => {
  const u = makeSquad("z_st", "zsu", ANCHOR);
  assert.equal("engineeringStock" in u, false);
  const read1 = E.getEngineeringStock(u);
  assert.equal("engineeringStock" in u, false, "getEngineeringStock не должен мутировать unit");
  assert.deepEqual(read1, {
    apMines: rules.stock.defaultSquad.apMines,
    atMines: rules.stock.defaultSquad.atMines,
    wireM: rules.stock.defaultSquad.wireM,
  });
  const ensured = E.ensureEngineeringStock(u);
  assert.ok(u.engineeringStock && typeof u.engineeringStock === "object");
  assert.equal(ensured, u.engineeringStock);
  assert.equal(u.engineeringStock.apMines, rules.stock.defaultSquad.apMines);
});

// ---------------------------------------------------------------------------
// 3. Предпросмотр и геометрия заграждений
// ---------------------------------------------------------------------------

test("previewSquadObstacle: не меняет state/unit и считает геометрию front (100 м), flank (50 м), flanks_both (2×50 м)", () => {
  const es = E.createEngineeringState({ seed: 21 });
  const gameState = { engineering: es };
  const u = makeSquad("z_prev", "zsu", ANCHOR); // фронт по умолчанию 90° (восток)
  const snapEs = JSON.stringify(es);
  const snapU = JSON.stringify(u);

  const pFront = E.previewSquadObstacle(gameState, u, { kind: "mines", layout: "front", mineType: "ap", distanceM: 30 });
  assert.equal(pFront.ok, true);
  assert.equal(pFront.segments.length, 1);
  assert.equal(pFront.segments[0].lengthM, 100);
  // Центр отрезка на 30 м к востоку от ANCHOR
  const midE = (pFront.segments[0].start.easting + pFront.segments[0].end.easting) / 2;
  const midN = (pFront.segments[0].start.northing + pFront.segments[0].end.northing) / 2;
  const g0 = E.toGrid({ frame: { kind: "utm", zone: 36, hemisphere: "N" } }, ANCHOR);
  assert.ok(Math.abs((midE - g0.e) - 30) < 1, "фронт должен быть в 30 м к востоку");
  assert.ok(Math.abs(midN - g0.n) < 1, "фронт по центру напротив позиции");
  assert.equal(pFront.cost.apMines, 20);
  assert.equal(pFront.stockAfter.apMines, rules.stock.defaultSquad.apMines - 20);
  assert.equal(pFront.durationMin, 20);

  // Проверка флангов
  const pLeft = E.previewSquadObstacle(es, u, { kind: "wire", layout: "flank_left", distanceM: 25 });
  assert.equal(pLeft.ok, true);
  assert.equal(pLeft.segments.length, 1);
  assert.equal(pLeft.segments[0].lengthM, 50);
  assert.equal(pLeft.cost.wireM, 50);

  const pBoth = E.previewSquadObstacle(es, u, { kind: "mines", layout: "flanks_both", mineType: "at", distanceM: 40 });
  assert.equal(pBoth.ok, true);
  assert.equal(pBoth.segments.length, 2);
  assert.equal(pBoth.segments[0].lengthM, 50);
  assert.equal(pBoth.segments[1].lengthM, 50);
  assert.equal(pBoth.cost.atMines, 8);
  assert.equal(pBoth.durationMin, 30);

  // Состояние и юнит не изменились
  assert.equal(JSON.stringify(es), snapEs, "preview не должен менять engineering state");
  assert.equal(JSON.stringify(u), snapU, "preview не должен менять unit");
});

test("previewSquadObstacle / startSquadObstacle: валидация параметров и отказ при нехватке запаса", () => {
  const es = E.createEngineeringState({ seed: 22 });
  const u = makeSquad("z_low", "zsu", ANCHOR, { engineeringStock: { apMines: 10, atMines: 2, wireM: 40 } });

  // Неверная дистанция
  assert.equal(E.previewSquadObstacle(es, u, { kind: "wire", layout: "front", distanceM: 15 }).reason, "invalid_distance");
  assert.equal(E.previewSquadObstacle(es, u, { kind: "wire", layout: "front", distanceM: 55 }).reason, "invalid_distance");
  // Неверный тип мин
  assert.equal(E.previewSquadObstacle(es, u, { kind: "mines", layout: "front", mineType: "mixed", distanceM: 30 }).reason, "invalid_mine_type");

  // Не хватает ПП мин на фронт (нужно 20, есть 10)
  const failMines = E.startSquadObstacle(es, u, { kind: "mines", layout: "front", mineType: "ap", distanceM: 30 });
  assert.equal(failMines.ok, false);
  assert.equal(failMines.reason, "insufficient_stock");
  assert.equal(failMines.objects.length, 0);
  assert.equal(es.minefields.length, 0, "ничего не должно ставиться при отказе");
  assert.equal(u.engineeringStock.apMines, 10, "запас не списывается при отказе");

  // Не хватает проволоки даже на фланг (нужно 50, есть 40)
  const failWire = E.startSquadObstacle(es, u, { kind: "wire", layout: "flank_left", distanceM: 25 });
  assert.equal(failWire.ok, false);
  assert.equal(es.obstacles.length, 0);
  assert.equal(u.engineeringStock.wireM, 40);
});

// ---------------------------------------------------------------------------
// 4. Установка во времени: мины и проволока, подавление, уход, транзит
// ---------------------------------------------------------------------------

test("startSquadObstacle (mines): полоса strip, armed:false до завершения, затем armed:true и работает подрыв", () => {
  const es = E.createEngineeringState({ seed: 31 });
  const z = makeSquad("z_m", "zsu", ANCHOR);
  const startRes = E.startSquadObstacle(es, z, { kind: "mines", layout: "front", mineType: "ap", distanceM: 30 });

  assert.equal(startRes.ok, true);
  assert.equal(startRes.objects.length, 1);
  assert.equal(startRes.stock.apMines, rules.stock.defaultSquad.apMines - 20);
  assert.equal(es.minefields.length, 1);

  const mf = es.minefields[0];
  assert.equal(mf.shape, "strip");
  assert.equal(mf.mineType, "ap");
  assert.equal(mf.armed, false);
  assert.equal(mf.ready, false);
  assert.equal(mf.active, true);
  assert.equal(mf.progress, 0);

  // Незавершённое минное поле не срабатывает при проходе
  const enemy = makeSquad("r_walk", "rf", at(60, 0));
  const earlyTransit = E.evaluateMinefieldTransit(es, enemy, at(60, 0), at(0, 0), { forceCross: true });
  assert.equal(earlyTransit.crossed.length, 0, "незавершённое поле (armed:false) не должно срабатывать");

  // Ход 1: прогресс 50% (20 мин / 10 мин за ход)
  E.stepEngineeringTurn(es, { units: [z], turnDurationMin: 10 });
  assert.equal(mf.progress, 50);
  assert.equal(mf.ready, false);
  assert.equal(mf.armed, false);

  // Ход 2: завершение 100%, armed: true
  E.stepEngineeringTurn(es, { units: [z], turnDurationMin: 10 });
  assert.equal(mf.progress, 100);
  assert.equal(mf.ready, true);
  assert.equal(mf.active, false);
  assert.equal(mf.armed, true);

  // Теперь минное поле действует
  const liveTransit = E.evaluateMinefieldTransit(es, enemy, at(60, 0), at(0, 0), { forceCross: true });
  assert.ok(liveTransit.crossed.includes(mf.id), "завершённое поле должно действовать при проходе");
});

test("startSquadObstacle (wire): state.engineering.obstacles, прогресс, evaluateObstacleTransit и Known/Actual в getEngineeringView", () => {
  const es = E.createEngineeringState({ seed: 32 });
  const z = makeSquad("z_w", "zsu", ANCHOR);
  const res = E.startSquadObstacle(es, z, { kind: "wire", layout: "front", distanceM: 30 });

  assert.equal(res.ok, true);
  assert.equal(es.obstacles.length, 1);
  const ob = es.obstacles[0];
  assert.equal(ob.side, "zsu");
  assert.equal(ob.obstacleType, "wire");
  assert.equal(ob.placedByUnitId, "z_w");
  assert.equal(ob.line.length, 2);
  assert.ok(typeof ob.line[0].mgrs === "string" && ob.line[0].mgrs.length > 0);
  assert.equal(ob.lengthM, 100);
  assert.equal(ob.progress, 0);
  assert.equal(ob.active, true);
  assert.equal(ob.ready, false);

  // До завершения проволока не тормозит движение
  const inf = makeSquad("r_inf", "rf", at(60, 0));
  assert.equal(E.evaluateObstacleTransit(es, inf, at(60, 0), at(0, 0)).crossed, false);

  // Known/Actual: своя сторона видит, противник в тумане войны пока нет
  assert.equal(E.getEngineeringView(es, "zsu", true).obstacles.length, 1);
  assert.equal(E.getEngineeringView(es, "rf", true).obstacles.length, 0);
  assert.equal(E.getEngineeringView(es, "rf", false).obstacles.length, 1);

  // Завершаем установку за 2 хода (20 мин)
  E.stepEngineeringTurn(es, { units: [z], turnDurationMin: 10 });
  E.stepEngineeringTurn(es, { units: [z], turnDurationMin: 10 });
  assert.equal(ob.ready, true);
  assert.equal(ob.active, false);
  assert.equal(ob.progress, 100);

  // После завершения пехота, сапёры и техника получают свои эффекты
  const tInf = E.evaluateObstacleTransit(es, inf, at(60, 0), at(0, 0));
  assert.equal(tInf.crossed, true);
  assert.equal(tInf.speedMult, rules.wireTransit.infantry.speedMult);
  assert.equal(tInf.delayMin, rules.wireTransit.infantry.delayMin);
  assert.deepEqual(tInf.obstacleIds, [ob.id]);

  // После пересечения противник обнаружил проволоку в своём Known
  assert.equal(E.getEngineeringView(es, "rf", true).obstacles.length, 1);

  const engUnit = makeSquad("r_eng", "rf", at(60, 0), { isEngineer: true });
  const tEng = E.evaluateObstacleTransit(es, engUnit, at(60, 0), at(0, 0));
  assert.equal(tEng.speedMult, rules.wireTransit.engineer.speedMult);
  assert.equal(tEng.delayMin, rules.wireTransit.engineer.delayMin);

  const veh = makeSquad("r_veh", "rf", at(60, 0), { isVehicle: true });
  const tVeh = E.evaluateObstacleTransit(es, veh, at(60, 0), at(0, 0));
  assert.equal(tVeh.speedMult, rules.wireTransit.vehicle.speedMult);
  assert.equal(tVeh.delayMin, rules.wireTransit.vehicle.delayMin);

  // Проход в стороне от проволоки — без пересечения
  assert.equal(E.evaluateObstacleTransit(es, inf, at(100, 120), at(0, 120)).crossed, false);
});

test("подавление >= 70 приостанавливает установку (active сохраняется), уход отделения останавливает навсегда", () => {
  const es = E.createEngineeringState({ seed: 33 });
  const z = makeSquad("z_sup", "zsu", ANCHOR);
  E.startSquadObstacle(es, z, { kind: "wire", layout: "front", distanceM: 30 });
  const ob = es.obstacles[0];

  // Тяжёлое подавление: пауза, прогресс 0, active=true
  E.stepEngineeringTurn(es, { units: [z], suppressionByUnit: { z_sup: 80 }, turnDurationMin: 10 });
  assert.equal(ob.progress, 0);
  assert.equal(ob.active, true);
  assert.equal(ob.pausedBySuppression, true);

  // Снятие подавления: установка продолжается
  E.stepEngineeringTurn(es, { units: [z], suppressionByUnit: { z_sup: 0 }, turnDurationMin: 10 });
  assert.equal(ob.progress, 50);
  assert.equal(ob.pausedBySuppression, false);

  // Отделение уходит на 60 м: работа останавливается
  z.position = at(-60, 0);
  E.stepEngineeringTurn(es, { units: [z], turnDurationMin: 10 });
  assert.equal(ob.active, false);
  assert.equal(ob.ready, false);
  assert.equal(ob.progress, 50);
});

// ---------------------------------------------------------------------------
// 5. buildEngineeringOrderPayload, hasEngineeringWork, старые сохранения, детерминизм
// ---------------------------------------------------------------------------

test("buildEngineeringOrderPayload: форма payload без координат и расчёт геометрии при исполнении", () => {
  const req = { kind: "mines", layout: "flanks_both", mineType: "at", distanceM: 35 };
  const payload = E.buildEngineeringOrderPayload(req);
  assert.equal(payload.type, "engineering");
  assert.deepEqual(payload.engineering, req);
  assert.equal(typeof payload.labelRu, "string");
  assert.ok(payload.labelRu.includes("ПТ") && payload.labelRu.includes("35"));
  assert.equal("segments" in payload, false);
  assert.equal("line" in payload, false);

  // Исполняем после смещения отделения и смены фронта
  const es = E.createEngineeringState({ seed: 41 });
  const u = makeSquad("z_move", "zsu", at(200, 100), { facingDeg: 0 });
  const started = E.startSquadObstacle(es, u, payload.engineering);
  assert.equal(started.ok, true);
  assert.equal(started.objects.length, 2);
});

test("hasEngineeringWork и старые сохранения без obstacles", () => {
  const oldSave = {
    contractVersion: "1.0.0",
    kind: "mgrs_engineering",
    turn: 3,
    season: "dry",
    seed: 1,
    rng: { seed: 1, state: 1, calls: 0 },
    frame: null,
    fortifications: [],
    minefields: [],
    breaches: [],
    nextId: 1,
    logEntries: [],
    // поля obstacles нет!
  };
  assert.equal(E.hasEngineeringWork(oldSave), false);
  assert.equal(E.hasEngineeringWork({ engineering: oldSave }), false);

  const view = E.getEngineeringView(oldSave, "zsu", true);
  assert.deepEqual(view.obstacles, []);

  const tr = E.evaluateObstacleTransit(oldSave, makeSquad("u", "zsu", ANCHOR), ANCHOR, at(50, 0));
  assert.equal(tr.crossed, false);

  const stepRes = E.stepEngineeringTurn(oldSave, { units: [] });
  assert.deepEqual(stepRes.obstacles, []);

  // После добавления проволоки hasEngineeringWork === true
  const z = makeSquad("z_old", "zsu", ANCHOR);
  const st = E.startSquadObstacle(oldSave, z, { kind: "wire", layout: "flank_right", distanceM: 30 });
  assert.equal(st.ok, true);
  assert.equal(E.hasEngineeringWork(oldSave), true);
  assert.equal(E.hasEngineeringWork({ engineering: oldSave }), true);
});

test("детерминизм и отсутствие Math.random в src/engineering.js и ui/engineering_ui.js", () => {
  for (const rel of ["src/engineering.js", "ui/engineering_ui.js"]) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    assert.equal(/Math\.random\s*\(/.test(src), false, rel + " не должен использовать Math.random");
    assert.equal(FORBIDDEN_ABBR_RE.test(src), false, rel + " не должен использовать запрещённое сокращение");
  }
  const runOnce = () => {
    const es = E.createEngineeringState({ seed: 99 });
    const u = makeSquad("z_det", "zsu", ANCHOR);
    E.startSquadObstacle(es, u, { kind: "mines", layout: "front", mineType: "ap", distanceM: 30 });
    E.startSquadObstacle(es, u, { kind: "wire", layout: "flank_left", distanceM: 25 });
    E.stepEngineeringTurn(es, { units: [u], turnDurationMin: 10 });
    E.stepEngineeringTurn(es, { units: [u], turnDurationMin: 10 });
    return JSON.stringify(E.getEngineeringView(es, "zsu", true));
  };
  assert.equal(runOnce(), runOnce());
});

console.log("\n[squad_engineering] Итого: " + passed + "/" + (passed + failed) + " пройдено, " + failed + " провалено");
if (failed > 0) process.exit(1);
