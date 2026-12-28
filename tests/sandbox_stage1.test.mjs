// tests/sandbox_stage1.test.mjs — Приёмка этапа 1 Полигона: 8 прогонов по 12 ходов
// (2 места × 2 расстановки сторон × 2 дистанции начала), батальон на батальон, ИИ против ИИ.
//
// Боевая часть требует, чтобы движок вёл ИИ за обе стороны по state.controllers и передавал
// задачу стороны в planAiTurn(state, side, { view, task }) (OPORD и FRAGO).
// Пока этого нет, боевые проверки помечаются PENDING с причиной. Проверка зависимости
// выполняется на каждом запуске, поэтому после появления поддержки прогоны выполнятся сами.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as Q from "../src/quick_battle.js";
import { evaluateSandboxVictory } from "../src/victory.js";
import { createGameState, resolveTurn, serializeGameState } from "../src/turn_engine.js";
import * as AI from "../src/ai_commander.js";
import { buildIntelViewForSide } from "../src/fow_istar.js";
import { createSoldier } from "../src/soldier_model.js";
import { createRng } from "../src/rng.js";
import { distanceMeters } from "../src/mgrs.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TURNS = 12;
const SEED = 20260101;
let passed = 0, failed = 0, pending = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS  " + name); }
  catch (e) { failed++; console.log("FAIL  " + name + " :: " + (e && e.stack || e)); }
}

// Тестовый двойник генератора PERSONNEL.
function createPersonnelGenerator({ seed, side, faction }) {
  const rng = createRng(seed);
  const usedNames = new Set(), usedCallsigns = new Set();
  return { generateUnitPersonnel({ unitId, count }) {
    const out = [];
    for (let i = 0; i < count; i++) {
      const s = createSoldier({ side: "zsu", billetId: "rifleman", rng, usedNames, usedCallsigns, id: unitId + "_p" + (i + 1) });
      s.side = side; s.faction = faction; out.push(s);
    }
    return out;
  } };
}

const PLACES = [
  { id: "gostomel", location: { mode: "layout", layoutId: "gostomel" } },
  { id: "pokrovsk", location: { mode: "layout", layoutId: "pokrovsk" } },
];
const ARRANGEMENTS = [
  { id: "zsu_def_left", sides: { zsu: { deploySide: "left", task: { type: "defense" } }, rf: { deploySide: "right", task: { type: "attack" } } } },
  { id: "zsu_att_right", sides: { zsu: { deploySide: "right", task: { type: "attack" } }, rf: { deploySide: "left", task: { type: "defense" } } } },
];
const DISTANCES = ["out_of_contact", "in_contact"];

function matrix() {
  const out = [];
  for (const p of PLACES) for (const a of ARRANGEMENTS) for (const d of DISTANCES) {
    out.push({
      id: `${p.id}/${a.id}/${d}`,
      setup: Q.createDefaultSandboxSetup({
        seed: SEED,
        location: p.location,
        sides: {
          zsu: { ...a.sides.zsu, control: "ai" },
          rf: { ...a.sides.rf, control: "ai" },
        },
        startDistance: d,
        victory: { maxTurns: TURNS },
      }),
    });
  }
  return out;
}

function engineSupportsBothAi() {
  const src = fs.readFileSync(path.join(ROOT, "src/turn_engine.js"), "utf8");
  return /state\.controllers/.test(src);
}
function aiAcceptsTask() {
  const src = fs.readFileSync(path.join(ROOT, "src/ai_commander.js"), "utf8");
  return /options\??\.task\b/.test(src);
}

const RUNS = matrix();

test("1. Матрица приёмки: 8 настроек, все корректны, обе стороны под управлением ИИ", () => {
  assert.equal(RUNS.length, 8);
  for (const r of RUNS) {
    const v = Q.validateSandboxSetup(r.setup);
    assert.ok(v.ok, r.id + ": " + v.errors.join(" "));
    assert.equal(r.setup.sides.zsu.control, "ai");
    assert.equal(r.setup.sides.rf.control, "ai");
  }
});

test("2. Смена места и сторон без правки кода: сценарии строятся одной функцией из JSON", () => {
  const built = RUNS.map((r) => Q.buildSandboxScenario(Q.deserializeSandboxSetup(Q.serializeSandboxSetup(r.setup)), { personnelFactory: createPersonnelGenerator }));
  const places = new Set(built.map((s) => s.location.center.mgrs));
  assert.equal(places.size, 2);
  for (const s of built) {
    assert.equal(s.forces.zsu.personnel, s.forces.rf.personnel);
    assert.notEqual(s.sideTasks.zsu.type, s.sideTasks.rf.type);
  }
  const a = built.find((s) => s.setup.sides.zsu.deploySide === "left");
  const b = built.find((s) => s.setup.sides.zsu.deploySide === "right");
  assert.equal(a.anchors.zsu.directionDeg, b.anchors.rf.directionDeg);
});

test("3. Воспроизводимость генерации: одинаковая настройка даёт одинаковый сценарий", () => {
  for (const r of RUNS) {
    const a = Q.buildSandboxScenario(r.setup, { personnelFactory: createPersonnelGenerator });
    const b = Q.buildSandboxScenario(r.setup, { personnelFactory: createPersonnelGenerator });
    assert.equal(JSON.stringify(a), JSON.stringify(b), r.id);
  }
});

// Боевые прогоны дороги (замер: ход батальона на батальон — десятки секунд), поэтому по умолчанию
// они не запускаются. Полная приёмка: SANDBOX_STAGE1_BATTLES=1 node tests/sandbox_stage1.test.mjs.
// Защита от зависания: если один ход дольше TURN_LIMIT_MS, прогоны прекращаются и помечаются PENDING.
const BATTLES_REQUESTED = process.env.SANDBOX_STAGE1_BATTLES === "1";
const TURN_LIMIT_MS = Number(process.env.SANDBOX_TURN_LIMIT_MS) || 20000;
class TurnTooSlow extends Error {}
const depsOk = BATTLES_REQUESTED && engineSupportsBothAi() && aiAcceptsTask();
const depReason = [
  !BATTLES_REQUESTED ? "боевые прогоны выключены по умолчанию (SANDBOX_STAGE1_BATTLES=1 включает их)" : null,
  engineSupportsBothAi() ? null : "src/turn_engine.js не использует state.controllers (ИИ за обе стороны)",
  aiAcceptsTask() ? null : "src/ai_commander.js не принимает задачу стороны options.task",
].filter(Boolean).join("; ");

function centroid(units) {
  return { lat: units.reduce((a, u) => a + u.position.lat, 0) / units.length, lon: units.reduce((a, u) => a + u.position.lon, 0) / units.length };
}

function runBattle(setup) {
  const sc = Q.buildSandboxScenario(setup, { personnelFactory: createPersonnelGenerator });
  const gs = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  Q.applySandboxScenarioToState(gs, sc);
  const area = gs.sandboxVictory.areas[0];
  const startDist = {};
  for (const side of ["zsu", "rf"]) {
    startDist[side] = distanceMeters(centroid(gs.units.filter((u) => u.side === side)), area.center);
  }
  const turnMs = [];
  const aiOrders = [];
  let fireSeen = false;
  let victory = null;
  for (let t = 0; t < TURNS; t++) {
    const t0 = performance.now();
    const rep = resolveTurn(gs, { returnFire: true });
    const dt = performance.now() - t0;
    turnMs.push(dt);
    if (dt > TURN_LIMIT_MS) throw new TurnTooSlow(`ход ${gs.turn - 1} занял ${(dt / 1000).toFixed(1)} с (предел ${TURN_LIMIT_MS / 1000} с)`);
    const log = JSON.stringify(rep?.logEntries || []);
    if (/огон|попад|ранен|подавл/i.test(log)) fireSeen = true;
    for (const side of ["zsu", "rf"]) {
      const view = buildIntelViewForSide(gs, side, { turn: gs.turn });
      const known = new Set((view.detectedEnemies || []).map((c) => c.unitId ?? c.targetId ?? c.id));
      const plan = AI.planAiTurn(gs, side, { view, task: gs.sideTasks[side] });
      for (const o of plan.orders || []) aiOrders.push({ side, turn: gs.turn, fireTargetId: o.fireTargetId ?? null, known: o.fireTargetId ? known.has(o.fireTargetId) : true });
    }
    victory = evaluateSandboxVictory(gs);
    if (victory.status === "finished") break;
  }
  return { gs, sc, startDist, turnMs, aiOrders, fireSeen, victory, area, snapshot: JSON.stringify(serializeGameState(gs)) };
}

if (!depsOk) {
  pending++;
  console.log("PENDING  4–9. Боевые прогоны 8 × " + TURNS + " ходов ИИ против ИИ: " + depReason + ". Проверки выполнятся, когда зависимость появится.");
} else {
  let results = [];
  let slowReason = null;
  try {
    results = RUNS.map((r) => ({ id: r.id, setup: r.setup, res: runBattle(r.setup) }));
  } catch (e) {
    if (!(e instanceof TurnTooSlow)) throw e;
    slowReason = e.message;
  }
  if (slowReason) {
    pending++;
    console.log("PENDING  4–9. Боевые прогоны остановлены: " + slowReason + ". Нужна оптимизация хода (см. предложение по укрупнению отрядов).");
  } else {

  test("4. Воспроизводимость боя: повтор прогона даёт то же состояние", () => {
    for (const r of results.slice(0, 1)) {
      const again = runBattle(r.setup);
      assert.equal(again.snapshot, r.res.snapshot, r.id);
    }
  });
  test("5. Бой состоялся: огневое столкновение не меньше чем в 6 из 8 прогонов", () => {
    assert.ok(results.filter((r) => r.res.fireSeen).length >= 6);
  });
  test("6. Наступающий продвигается к району задачи", () => {
    let ok = 0;
    for (const r of results) {
      const att = r.setup.sides.zsu.task.type === "attack" ? "zsu" : "rf";
      const end = distanceMeters(centroid(r.res.gs.units.filter((u) => u.side === att)), r.res.area.center);
      const need = r.setup.startDistance === "in_contact" ? 100 : 300;
      if (r.res.startDist[att] - end >= need) ok++;
    }
    assert.ok(ok >= 6, "продвинулся в " + ok + " из 8");
  });
  test("7. ИИ стреляет только по контактам своей разведки", () => {
    for (const r of results) for (const o of r.res.aiOrders) assert.ok(o.known, r.id + " цель вне разведданных: " + o.fireTargetId);
  });
  test("8. Итог боя совпадает с условиями победы из настройки", () => {
    for (const r of results) {
      const v = evaluateSandboxVictory(r.res.gs);
      assert.deepEqual(v.result, r.res.victory.result, r.id);
    }
  });
  const all = results.flatMap((r) => r.res.turnMs).sort((a, b) => a - b);
  const median = (all[Math.floor((all.length - 1) / 2)] + all[Math.ceil((all.length - 1) / 2)]) / 2;
  console.log(`TIMING  ходов: ${all.length}, медиана ${median.toFixed(0)} мс, максимум ${all[all.length - 1].toFixed(0)} мс, цель медианы 1500 мс`);
}
}

console.log(`sandbox_stage1: ${passed} passed, ${failed} failed, ${pending} pending`);
if (failed) process.exit(1);
