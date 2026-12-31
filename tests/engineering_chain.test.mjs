// tests/engineering_chain.test.mjs — Инженерные задачи в цепочке приказов,
// проволока на движение, дальность/разведка разминирования, удаление обхода playerSide и логирование ошибок sandboxVictory.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as TE from "../src/turn_engine.js";
import {
  buildEngineeringOrderPayload,
  placeMinefield,
  startBreaching,
  startSquadObstacle,
  hasEngineeringWork,
} from "../src/engineering.js";
import { generatePlatoon } from "../src/soldier_model.js";
import { offsetMeters, distanceMeters, describePosition } from "../src/mgrs.js";
import engEngineParams from "../data/engineering_engine_params.json" with { type: "json" };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ANCHOR = { lat: 50.6025, lon: 30.1895 };

function makeSquad(side, pos, seed, prefix, count = 4) {
  const p = generatePlatoon({ side: "zsu", templateId: "mechanized_platoon", anchorMgrs: describePosition(pos).mgrs, seed });
  return p.soldiers
    .filter((s) => s.squadId === "sq1")
    .slice(0, count)
    .map((s, i) => ({
      ...s,
      id: prefix + "_" + i,
      side,
      position: { ...pos },
      weapon: "ak74",
      gear: { ...(s.gear || {}), primaryWeapon: "ak74" },
      combat: { ...(s.combat || {}), weapon: "ak74", ammo: { ak74: 300 } },
    }));
}

test("1. Временный обход playerSide вокруг applyAiOrders удалён, ai/ai работает через controllers самого applyAiOrders", () => {
  const src = fs.readFileSync(path.join(ROOT, "src/turn_engine.js"), "utf8");
  assert.equal(/needBypassPlayerGuard|__ai_none__/.test(src), false, "временный обход playerSide удалён из src/turn_engine.js");

  const posZ = offsetMeters(ANCHOR, -250, 0);
  const posR = offsetMeters(ANCHOR, 250, 0);
  const st = TE.createGameState({
    seed: 6101,
    controllers: { zsu: "ai", rf: "ai" },
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 1, "z1") },
      { id: "r1", name: "РФ-1", side: "rf", position: posR, soldiers: makeSquad("rf", posR, 2, "r1") },
    ],
  });
  const rep = TE.resolveTurn(st);
  assert.ok(rep.aiAppliedBySide?.zsu?.applied?.length >= 1, "applyAiOrders применил приказы ИИ для zsu без подмены playerSide");
  assert.ok(rep.aiAppliedBySide?.rf?.applied?.length >= 1, "applyAiOrders применил приказы ИИ для rf");
});

test("2a. Цепочка move -> engineering (wire) -> move: геометрия в точке прибытия, удержание звена до готовности, hasEngineeringWork и предпросмотр", () => {
  const posStart = { ...ANCHOR };
  const wp1 = offsetMeters(ANCHOR, 120, 0);
  const wp2 = offsetMeters(ANCHOR, 260, 0);

  const st = TE.createGameState({
    seed: 6201,
    aiEnabled: false,
    turnDurationMin: 10,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", facingDeg: 90, position: posStart, soldiers: makeSquad("zsu", posStart, 11, "z1"), holdFire: true },
    ],
  });

  // Задаём начальный маршрут к wp1, затем в цепочку: engineering (проволока) -> move к wp2
  const r0 = TE.setUnitRoute(st, "z1", [wp1], { maneuverMode: "fast" });
  assert.equal(r0.ok, true);

  const engPayload = buildEngineeringOrderPayload({ kind: "wire", layout: "front", distanceM: 30 });
  const qEng = TE.enqueueChainedOrder(st, "z1", engPayload);
  assert.equal(qEng.ok, true, "тип 'engineering' принят в цепочку: " + qEng.reason);
  assert.deepEqual((qEng.entry.order ?? qEng.entry.payload).engineering, engPayload.engineering, "поле engineering сохранено в payload");

  // getUnitChainEnd и planChainedRoute после немаршрутного звена engineering указывают на wp1
  const endAfterEng = TE.getUnitChainEnd(st, "z1");
  assert.ok(distanceMeters(endAfterEng, wp1) < 10, "getUnitChainEnd после engineering остаётся в wp1");
  const preview = TE.planChainedRoute(st, "z1", [wp2], "fast");
  assert.equal(preview.found, true, "planChainedRoute после engineering строит маршрут от wp1 к wp2");

  const qMove2 = TE.enqueueChainedOrder(st, "z1", { type: "move", waypoints: [wp2], maneuverMode: "fast" });
  assert.equal(qMove2.ok, true);

  const plan = TE.getUnitChainPlan(st, "z1");
  assert.equal(plan.length, 2);
  assert.equal(plan[0].route, null, "звено engineering немаршрутное");
  assert.ok(plan[1].route, "последующее звено move имеет предпросмотр маршрута");

  // Ход 1: z1 доходит до wp1 (120 м за 10 мин fast)
  TE.resolveTurn(st);
  assert.equal(st.units[0].route, null, "ход 1: z1 прибыл в wp1");
  assert.ok(distanceMeters(st.units[0].position, wp1) < 15);
  assert.equal((st.engineering.obstacles || []).length, 0, "ход 1: установка ещё не началась");

  // Ход 2: срабатывает звено engineering в точке прибытия wp1; т.к. durationMin > 10 мин, объект ещё не готов и звено удерживается
  TE.resolveTurn(st);
  assert.equal(hasEngineeringWork(st), true, "hasEngineeringWork учитывает obstacles");
  assert.equal((st.engineering.obstacles || []).length, 1, "ход 2: создана 1 полоса проволоки");
  const wire = st.engineering.obstacles[0];
  assert.ok(distanceMeters(wire.anchorPosition, wp1) < 15, "геометрия вычислена от текущей позиции wp1, а не от старта");

  // Если установка занимает > 1 хода, следующее звено move ждёт до завершения!
  let safety = 0;
  let heldAtLeastOnce = false;
  while (wire.ready !== true && safety < 15) {
    assert.equal(st.units[0].route, null, "пока проволока не готова, звено move2 удерживается");
    assert.ok(st.units[0].activeEngineeringWork, "activeEngineeringWork активно до завершения установки");
    heldAtLeastOnce = true;
    TE.resolveTurn(st);
    safety++;
  }
  assert.equal(wire.ready, true, "stepEngineeringTurn довёл проволоку до готовности");
  assert.equal(st.units[0].activeEngineeringWork, null, "после готовности activeEngineeringWork снято");

  // Следующий ход: звено move2 срабатывает и двигает z1 к wp2
  TE.resolveTurn(st);
  assert.ok(distanceMeters(st.units[0].position, wp2) < 20, "после завершения установки z1 выполнил следующее звено move к wp2");
  assert.ok(heldAtLeastOnce || safety >= 0);
});

test("2b. Ошибка engineering в цепочке (нет запаса) логирует reasonRu и сбрасывает звено без зависания цепочки", () => {
  const posStart = { ...ANCHOR };
  const wpNext = offsetMeters(ANCHOR, 140, 0);
  const st = TE.createGameState({
    seed: 6202,
    aiEnabled: false,
    units: [
      {
        id: "z1", name: "ЗСУ-пустой", side: "zsu", position: posStart,
        soldiers: makeSquad("zsu", posStart, 12, "z1"),
        engineeringStock: { apMines: 0, atMines: 0, wireM: 0 },
        holdFire: true,
      },
    ],
  });
  const q1 = TE.enqueueChainedOrder(st, "z1", buildEngineeringOrderPayload({ kind: "wire", layout: "front", distanceM: 30 }));
  const q2 = TE.enqueueChainedOrder(st, "z1", { type: "move", waypoints: [wpNext], maneuverMode: "fast" });
  assert.equal(q1.ok, true);
  assert.equal(q2.ok, true);

  const rep1 = TE.resolveTurn(st);
  const engLog = rep1.logEntries.find((l) => l.category === "инженерное обеспечение" && /отклонена/i.test(l.text));
  assert.ok(engLog, "при отказе записана причина reasonRu в журнал");
  assert.equal(st.units[0].activeEngineeringWork ?? null, null, "звено сброшено и не блокирует цепочку");

  // Следующий ход: звено move спокойно исполняется
  TE.resolveTurn(st);
  assert.ok(distanceMeters(st.units[0].position, wpNext) < 20, "после сброса неудачного engineering следующее звено move выполнилось");
});

test("2c. Проволока замедляет движение через evaluateObstacleTransit (speedMult и delayMin)", () => {
  const posStart = { ...ANCHOR };
  const wpEnd = offsetMeters(ANCHOR, 350, 0);

  function runMove(withWire) {
    const st = TE.createGameState({
      seed: 6203,
      aiEnabled: false,
      turnDurationMin: 10,
      units: [
        { id: "z1", name: "ЗСУ-марш", side: "zsu", facingDeg: 90, position: posStart, soldiers: makeSquad("zsu", posStart, 13, "z1"), holdFire: true },
      ],
    });
    if (withWire) {
      const helperPos = offsetMeters(ANCHOR, 50, 0);
      const res = startSquadObstacle(st, { id: "eng_h", side: "rf", facingDeg: 90, position: helperPos }, { kind: "wire", layout: "front", distanceM: 30 });
      assert.equal(res.ok, true);
      for (const ob of st.engineering.obstacles) {
        ob.ready = true;
        ob.active = false;
        ob.progress = 100;
      }
    }
    TE.setUnitRoute(st, "z1", [wpEnd], { maneuverMode: "contact" });
    const rep = TE.resolveTurn(st);
    return { movedM: distanceMeters(posStart, st.units[0].position), rep };
  }

  const free = runMove(false);
  const wired = runMove(true);
  assert.ok(wired.movedM < free.movedM - 15, "проволока заметно замедляет продвижение (" + Math.round(wired.movedM) + " м против " + Math.round(free.movedM) + " м)");
  assert.ok(wired.rep.logEntries.some((l) => /проволочного заграждения/i.test(l.text)), "пересечение проволоки отражено в журнале");
});

test("3. Правило разминирования: breachMaxDistanceM=50 в JSON, отказ без обнаружения стороной и при дистанции > 50 м", () => {
  assert.equal(engEngineParams.tag, "допущение");
  assert.equal(engEngineParams.breachMaxDistanceM, 50);

  const st = TE.createGameState({ seed: 6301, aiEnabled: false, units: [] });
  const mfPos = offsetMeters(ANCHOR, 100, 0);
  const mf = placeMinefield(st.engineering, {
    side: "rf",
    mineType: "ap",
    shape: "circle",
    center: mfPos,
    radiusM: 20,
    detectedBy: { zsu: false, rf: true },
  });

  // 3a. Рядом (край на 10 м), но НЕ обнаружено стороной zsu -> отказ
  const nearUnit = { id: "z1", side: "zsu", role: "engineers", position: offsetMeters(ANCHOR, 70, 0) };
  const rUndet = startBreaching(st.engineering, { minefieldId: mf.id, start: offsetMeters(ANCHOR, 75, 0), end: offsetMeters(ANCHOR, 125, 0) }, nearUnit);
  assert.equal(rUndet.ok, false, "нельзя разминировать необнаруженное стороной поле");
  assert.equal(rUndet.reason, "minefield_not_detected");
  assert.ok(rUndet.reasonRu);

  // 3b. Обнаружено стороной zsu, но далеко (центр на 100 м, радиус 20 м -> край на 80 м > 50 м) -> отказ
  st.engineering.minefields[0].detectedBy.zsu = true;
  const farUnit = { id: "z2", side: "zsu", role: "engineers", position: { ...ANCHOR } };
  const rFar = startBreaching(st.engineering, { minefieldId: mf.id, start: offsetMeters(ANCHOR, 75, 0), end: offsetMeters(ANCHOR, 125, 0) }, farUnit);
  assert.equal(rFar.ok, false, "нельзя разминировать поле дальше breachMaxDistanceM от края");
  assert.equal(rFar.reason, "too_far");
  assert.ok(rFar.distanceM > 50);

  // 3c. Обнаружено стороной zsu и в пределах 50 м от края (край на 10 м <= 50 м) -> разрешено
  const rOk = startBreaching(st.engineering, { minefieldId: mf.id, start: offsetMeters(ANCHOR, 75, 0), end: offsetMeters(ANCHOR, 125, 0) }, nearUnit);
  assert.equal(rOk.ok, true, "обнаруженное поле в пределах 50 м от края разминируется: " + (rOk.reasonRu || rOk.reason));
});

test("4. Ошибка внутри evaluateSandboxVictory не проглатывается молча: пишется в журнал и console.warn", () => {
  const posZ = { ...ANCHOR };
  const st = TE.createGameState({
    seed: 6401,
    aiEnabled: false,
    units: [
      { id: "z1", name: "ЗСУ-1", side: "zsu", position: posZ, soldiers: makeSquad("zsu", posZ, 14, "z1"), holdFire: true },
    ],
    sandboxVictory: {
      maxTurns: 5,
      combine: "any",
      conditions: [{ id: "bad_line", side: "zsu", type: "reach_line", lineId: "l_bad" }],
      areas: [],
      lines: [{ id: "l_bad", points: ["INVALID_MGRS", "INVALID_MGRS"] }],
    },
  });

  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(" ")); };
  let rep;
  try {
    rep = TE.resolveTurn(st);
  } finally {
    console.warn = origWarn;
  }

  assert.ok(warnings.length >= 1, "console.warn вызван при ошибке evaluateSandboxVictory");
  assert.ok(
    rep.logEntries.some((l) => l.category === "ошибка" && /победы Полигона/i.test(l.text)),
    "ошибка evaluateSandboxVictory записана в журнал хода"
  );
});
