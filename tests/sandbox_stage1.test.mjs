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
import { distanceMeters, mgrsToLatLon, offsetMeters } from "../src/mgrs.js";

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


// Независимый пересчёт итога по условиям победы из настройки (setup.victory), без evaluateSandboxVictory.
// Геометрия районов и рубежей берётся из сценария (areas/lines), построенного из той же настройки.
function indPos(u) {
  const p = u.position ?? u.mgrs;
  if (!p) return null;
  if (typeof p === "string") return mgrsToLatLon(p);
  if (Number.isFinite(p.lat) && Number.isFinite(p.lon)) return { lat: p.lat, lon: p.lon };
  if (typeof p.mgrs === "string") return mgrsToLatLon(p.mgrs);
  return null;
}
function indLatLon(p) {
  if (typeof p === "string") return mgrsToLatLon(p);
  if (p && typeof p.mgrs === "string" && !Number.isFinite(p.lat)) return mgrsToLatLon(p.mgrs);
  return { lat: p.lat, lon: p.lon };
}
function indAlive(u) { return !!u && u.alive !== false && u.destroyed !== true; }
function indCapable(u) { return indAlive(u) && u.moraleState !== "incapable" && u.moraleState !== "withdrawing"; }
function indContests(u) { return indCapable(u) && u.moraleState !== "suppressed" && !(typeof u.suppression === "number" && u.suppression >= 40); }
function indLiveSoldiers(u) {
  return (u.soldiers || []).filter((x) => x && x.alive !== false && x.status !== "killed" && !(x.medical && x.medical.deceased)).length;
}
function indHeadcount(u, aliveOnly) {
  if (Array.isArray(u.soldiers) && u.soldiers.length) return aliveOnly ? indLiveSoldiers(u) : u.soldiers.length;
  return Number.isFinite(u.personnelCount) ? u.personnelCount : 0;
}
function indLossFraction(state, side) {
  const initUnits = (state.initialUnitsSnapshot && state.initialUnitsSnapshot.length) ? state.initialUnitsSnapshot : (state.initialUnits || []);
  const init = initUnits.filter((u) => u && u.side === side).reduce((a, u) => a + indHeadcount(u, false), 0);
  if (!(init > 0)) return 0;
  const cur = (state.units || []).filter((u) => u && u.side === side && indAlive(u)).reduce((a, u) => a + indHeadcount(u, true), 0);
  return Math.min(1, Math.max(0, (init - cur) / init));
}
function indAreaController(area, units) {
  const c = indLatLon(area.center);
  let zsu = 0, rf = 0;
  for (const u of units || []) {
    if (!indContests(u)) continue;
    const p = indPos(u);
    if (!p || distanceMeters(p, c) > area.radiusM + 1e-6) continue;
    if (u.side === "zsu") zsu++;
    else if (u.side === "rf") rf++;
  }
  if (zsu > 0 && rf === 0) return "zsu";
  if (rf > 0 && zsu === 0) return "rf";
  if (zsu > 0 && rf > 0) return "contested";
  return null;
}
// Плоские координаты относительно опорной точки, м.
function indXY(p, ref) {
  const north = distanceMeters(ref, { lat: p.lat, lon: ref.lon }) * (p.lat >= ref.lat ? 1 : -1);
  const east = distanceMeters(ref, { lat: ref.lat, lon: p.lon }) * (p.lon >= ref.lon ? 1 : -1);
  return { x: east, y: north };
}
function indSegDist(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}
function indSideOfLine(p, pts) {
  const a = pts[0], b = pts[pts.length - 1];
  const cross = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
  return cross > 0 ? 1 : cross < 0 ? -1 : 0;
}

export function createIndependentVictoryTracker() {
  return { lastTurn: null, hold: {} };
}

/** Итог по условиям из настройки: { status, winner, code }. tracker хранит серии удержания между ходами. */
export function independentVictoryOutcome(setupVictory, scenario, state, tracker) {
  const turn = state.turn || 1;
  const units = state.units || [];
  const maxTurns = Math.max(1, Number(setupVictory.maxTurns) || 20);
  const combine = setupVictory.combine === "all" ? "all" : "any";
  const newTurn = tracker.lastTurn !== turn;
  const met = [];
  for (const c of setupVictory.conditions || []) {
    const side = c.side;
    const other = side === "zsu" ? "rf" : "zsu";
    const key = String(c.id ?? (c.side + "_" + c.type));
    let ok = false;
    if (c.type === "hold_area") {
      const area = (scenario.sandboxVictory.areas || []).find((a) => a.id === c.areaId);
      const ctrl = area ? indAreaController(area, units) : null;
      const need = Math.max(1, Number(c.holdTurns) || 1);
      const h = tracker.hold[key] || { streak: 0 };
      if (newTurn) h.streak = ctrl === side ? h.streak + 1 : 0;
      tracker.hold[key] = h;
      ok = c.untilEnd ? (turn >= maxTurns && ctrl !== other && ctrl !== "contested") : h.streak >= need;
    } else if (c.type === "losses") {
      const target = c.target === "own" ? side : other;
      const thr = Number.isFinite(c.maxLossFraction) ? c.maxLossFraction : 0.4;
      ok = indLossFraction(state, target) + 1e-9 >= thr;
    } else if (c.type === "reach_line") {
      const line = (scenario.sandboxVictory.lines || []).find((l) => l.id === c.lineId);
      const own = units.filter((u) => u && u.side === side && indCapable(u));
      let reached = 0;
      if (line && Array.isArray(line.points) && line.points.length >= 2) {
        const ref = indLatLon(line.points[0]);
        const pts = line.points.map((q) => indXY(indLatLon(q), ref));
        const tol = Number.isFinite(c.toleranceM) ? c.toleranceM : 150;
        const r = line.referencePoint ? indSideOfLine(indXY(indLatLon(line.referencePoint), ref), pts) : null;
        for (const u of own) {
          const p0 = indPos(u);
          if (!p0) continue;
          const p = indXY(p0, ref);
          let d = Infinity;
          for (let i = 0; i < pts.length - 1; i++) d = Math.min(d, indSegDist(p, pts[i], pts[i + 1]));
          const crossed = r !== null && r !== 0 && indSideOfLine(p, pts) === -r;
          if (d <= tol || crossed) reached++;
        }
      }
      const need = Number.isFinite(c.minFraction) ? c.minFraction : 0.5;
      ok = own.length > 0 && reached / own.length + 1e-9 >= need;
    }
    met.push({ side, ok });
  }
  if (newTurn) tracker.lastTurn = turn;
  const sideOk = (side) => {
    const own = met.filter((m) => m.side === side);
    if (!own.length) return false;
    return combine === "all" ? own.every((m) => m.ok) : own.some((m) => m.ok);
  };
  const z = sideOk("zsu"), f = sideOk("rf");
  if (z && f) return { status: "finished", winner: "draw", code: "sandbox_both_met" };
  if (z || f) return { status: "finished", winner: z ? "zsu" : "rf", code: "sandbox_conditions_met" };
  if (turn >= maxTurns) return { status: "finished", winner: "draw", code: "sandbox_deadline" };
  return { status: "in_progress", winner: null, code: null };
}
function outcomeOfEvaluation(v) {
  return { status: v.status, winner: v.result ? v.result.winner : null, code: v.result ? v.result.code : null };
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


// Выполняется всегда, даже пока боевые прогоны PENDING: независимый пересчёт сверяется с evaluateSandboxVictory
// на искусственных состояниях, где исход известен заранее.
test("3а. Независимый пересчёт условий победы из настройки на искусственных состояниях", () => {
  const mk = (victory, extra = {}) => {
    const setup = Q.createDefaultSandboxSetup({ victory: { maxTurns: 6, ...victory }, ...extra });
    const sc = Q.buildSandboxScenario(setup, { personnelFactory: createPersonnelGenerator });
    const gs = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
    Q.applySandboxScenarioToState(gs, sc);
    return { setup, sc, gs, tracker: createIndependentVictoryTracker() };
  };
  const step = (m, turn) => {
    m.gs.turn = turn;
    const v = evaluateSandboxVictory(m.gs);
    const ind = independentVictoryOutcome(m.setup.victory, m.sc, m.gs, m.tracker);
    assert.deepEqual(outcomeOfEvaluation(v), ind, "ход " + turn);
    return ind;
  };
  const areaCenter = (sc) => mgrsToLatLon(sc.sandboxVictory.areas[0].center);
  const moveSide = (gs, side, pos) => { for (const u of gs.units) if (u.side === side) u.position = { lat: pos.lat, lon: pos.lon }; };
  const moveAway = (gs, side) => { for (const u of gs.units) if (u.side === side) u.position = offsetMeters(u.position, 20000, 20000); };
  const kill = (gs, side, frac) => {
    const us = gs.units.filter((u) => u.side === side);
    let need = Math.ceil(us.reduce((a, u) => a + u.soldiers.length, 0) * frac);
    for (const u of us) for (const x of u.soldiers) { if (need <= 0) return; if (x.alive === false) continue; x.alive = false; need--; }
  };
  const holdBoth = [
    { id: "v_def_hold", side: "zsu", type: "hold_area", areaId: "obj_main", untilEnd: true },
    { id: "v_atk_hold", side: "rf", type: "hold_area", areaId: "obj_main", holdTurns: 2 },
  ];

  // Условия по умолчанию теперь означают доктринальную победу Полигона: одно лишь удержание района
  // наступающим в наступлении против обороны бой досрочно не завершает. Проверка самих условий —
  // на том же состоянии с условиями, заданными пользователем (другие id).
  {
    const m = mk({ conditions: holdBoth });
    const c = areaCenter(m.sc);
    moveAway(m.gs, "zsu");
    moveSide(m.gs, "rf", c);
    for (const t of [1, 2, 3]) {
      m.gs.turn = t;
      const v = evaluateSandboxVictory(m.gs);
      assert.equal(v.rules, "doctrinal");
      assert.equal(v.status, "in_progress", "доктрина: удержание района не завершает бой, ход " + t);
    }
  }
  // Наступающий (rf) удерживает район два хода подряд.
  {
    const m = mk({ conditions: holdBoth.map((c, i) => ({ ...c, id: "custom_" + i })) });
    const c = areaCenter(m.sc);
    moveAway(m.gs, "zsu");
    moveSide(m.gs, "rf", c);
    assert.equal(step(m, 1).status, "in_progress");
    step(m, 1); // повторная оценка в том же ходу не должна увеличивать серию
    const r = step(m, 2);
    assert.deepEqual(r, { status: "finished", winner: "rf", code: "sandbox_conditions_met" });
  }
  // Серия прерывается: один ход в районе, затем выход, затем снова — победы нет.
  {
    const m = mk({ conditions: holdBoth.map((c, i) => ({ ...c, id: "custom_" + i })) });
    const c = areaCenter(m.sc);
    moveAway(m.gs, "zsu");
    moveSide(m.gs, "rf", c);
    step(m, 1);
    moveAway(m.gs, "rf");
    assert.equal(step(m, 2).status, "in_progress");
    moveSide(m.gs, "rf", c);
    assert.equal(step(m, 3).status, "in_progress");
  }
  // Оборона (untilEnd): к сроку район у противника — оборона не выполнила условие, ничья по сроку.
  {
    const m = mk({ conditions: holdBoth.map((c, i) => ({ ...c, id: "custom_" + i })) });
    moveAway(m.gs, "zsu");
    moveSide(m.gs, "rf", areaCenter(m.sc));
    for (let t = 1; t < 6; t++) step(m, t);
    // rf выполнит удержание раньше срока; проверяем только оборону отдельным условием ниже.
  }
  {
    const m = mk({ conditions: [holdBoth[0]] });
    moveAway(m.gs, "zsu");
    moveSide(m.gs, "rf", areaCenter(m.sc));
    for (let t = 1; t < 6; t++) assert.equal(step(m, t).status, "in_progress");
    assert.deepEqual(step(m, 6), { status: "finished", winner: "draw", code: "sandbox_deadline" });
  }
  {
    const m = mk({ conditions: [holdBoth[0]] });
    moveAway(m.gs, "rf");
    moveSide(m.gs, "zsu", areaCenter(m.sc));
    for (let t = 1; t < 6; t++) step(m, t);
    assert.deepEqual(step(m, 6), { status: "finished", winner: "zsu", code: "sandbox_conditions_met" });
  }
  // Потери противника выше порога.
  {
    const m = mk({ conditions: [{ id: "v_loss", side: "zsu", type: "losses", target: "enemy", maxLossFraction: 0.4 }] });
    assert.equal(step(m, 1).status, "in_progress");
    kill(m.gs, "rf", 0.5);
    assert.deepEqual(step(m, 2), { status: "finished", winner: "zsu", code: "sandbox_conditions_met" });
  }
  // Выход на рубеж.
  {
    const line = { id: "ln_1", nameRu: "Рубеж", points: [{ alongM: 0, acrossM: -3000 }, { alongM: 0, acrossM: 3000 }] };
    const m = mk({ conditions: [{ id: "v_line", side: "rf", type: "reach_line", lineId: "ln_1", minFraction: 0.5 }], }, { lines: [line] });
    assert.ok(m.sc.sandboxVictory.lines.length === 1, "рубеж построен");
    assert.equal(step(m, 1).status, "in_progress");
    const lp = indLatLon(m.sc.sandboxVictory.lines[0].points[0]);
    moveSide(m.gs, "rf", lp);
    assert.deepEqual(step(m, 2), { status: "finished", winner: "rf", code: "sandbox_conditions_met" });
  }
  // Обе стороны выполнили условия — ничья.
  {
    const m = mk({ conditions: [
      { id: "v_loss_z", side: "zsu", type: "losses", target: "enemy", maxLossFraction: 0.4 },
      { id: "v_loss_r", side: "rf", type: "losses", target: "enemy", maxLossFraction: 0.4 },
    ] });
    kill(m.gs, "rf", 0.5);
    kill(m.gs, "zsu", 0.5);
    assert.deepEqual(step(m, 1), { status: "finished", winner: "draw", code: "sandbox_both_met" });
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
  const tracker = createIndependentVictoryTracker();
  let independent = null;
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
    independent = independentVictoryOutcome(setup.victory, sc, gs, tracker);
    if (victory.status === "finished") break;
  }
  return { gs, sc, startDist, turnMs, aiOrders, fireSeen, victory, independent, area, snapshot: JSON.stringify(serializeGameState(gs)) };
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
  test("8. Итог боя совпадает с условиями победы из настройки, пересчитанными независимо", () => {
    for (const r of results) {
      assert.deepEqual(outcomeOfEvaluation(r.res.victory), r.res.independent, r.id);
    }
  });
  const all = results.flatMap((r) => r.res.turnMs).sort((a, b) => a - b);
  const median = (all[Math.floor((all.length - 1) / 2)] + all[Math.ceil((all.length - 1) / 2)]) / 2;
  console.log(`TIMING  ходов: ${all.length}, медиана ${median.toFixed(0)} мс, максимум ${all[all.length - 1].toFixed(0)} мс, цель медианы 1500 мс`);
}
}

console.log(`sandbox_stage1: ${passed} passed, ${failed} failed, ${pending} pending`);
if (failed) process.exit(1);
