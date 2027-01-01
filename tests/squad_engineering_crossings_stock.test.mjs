// tests/squad_engineering_crossings_stock.test.mjs — запас мостового парка по штату подразделения.
import assert from "node:assert/strict";
import * as C from "../src/engineering_crossings.js";
import { createRng } from "../src/rng.js";

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log("  PASS  " + name);
  } catch (e) {
    failed++;
    console.log("  FAIL  " + name + " :: " + String(e && e.stack ? e.stack : e));
  }
}

function deepFreeze(o) {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

function setup(extra = {}) {
  const position = { lat: -33.86, lon: 151.2 };
  const unit = {
    id: "eng",
    side: "zsu",
    alive: true,
    role: "engineer",
    position,
    equipment: [
      { id: "tmm_3", name: "ТММ-3", category: "engineer_vehicle_test", authorized: 3, current: 2, combatProfileId: "ural_4320" },
      { id: "truck_cargo", category: "truck", authorized: 2, current: 2, combatProfileId: "ural_4320" },
    ],
    vehicle: { type: "tmm_3", profileId: "ural_4320", count: 2, category: "engineer_vehicle_test" },
    ...extra,
  };
  const state = { turn: 1, turnDurationMin: 60, rng: createRng(11), units: [unit] };
  const spec = { type: "mechanized_bridge", position, widthM: 20, currentMps: 0.8, bankSlopeDeg: 10, depthM: 2 };
  return { state, unit, spec };
}

test("Запас выводится из штатной техники без изменения подразделения и состояния", () => {
  const { state, unit, spec } = setup();
  const before = structuredClone(state.units);
  const first = C.getBridgeParkStock(unit);
  assert.deepEqual(first, { mechBridgeSpans: 8 }); // 2 машины × 4 пролёта; unit.vehicle не дублирует запас
  assert.deepEqual(state.units, before);
  assert.equal(Object.hasOwn(unit, "bridgeParkStock"), false);

  const v = C.validateCrossingBuild(state, unit.id, spec);
  assert.equal(v.ok, true, v.reasonRu || "");
  assert.equal(Object.hasOwn(unit, "bridgeParkStock"), false);

  first.mechBridgeSpans = 0;
  assert.deepEqual(C.getBridgeParkStock(unit), { mechBridgeSpans: 8 });

  deepFreeze(unit);
  assert.doesNotThrow(() => C.getBridgeParkStock(unit));
  assert.deepEqual(C.getBridgeParkStock(unit), { mechBridgeSpans: 8 });
});

test("Поддерживаются разные представления штата; уничтоженная техника не учитывается", () => {
  assert.deepEqual(C.getBridgeParkStock({ combatProfileId: "avlb" }), { westernBridgeSpans: 1 });
  assert.deepEqual(C.getBridgeParkStock({ role: "engineer", vehicles: [{ id: "v1", type: "pontoon_ferry" }] }), { pontoonSections: 4 });
  assert.deepEqual(C.getBridgeParkStock({ toe: { equipment: [{ id: "custom", combatProfileId: "pmp", current: 1 }] } }), { pontoonSections: 36 });
  assert.deepEqual(C.getBridgeParkStock({
    role: "engineer",
    equipment: [
      { id: "pmp", current: 0, authorized: 2 },
      { id: "tmm", destroyed: true },
    ],
  }), {});
});

test("Подразделение без переправочной техники не получает запас", () => {
  const unit = {
    id: "eng",
    role: "engineer",
    equipment: [{ id: "truck_cargo", category: "truck", current: 2, combatProfileId: "ural_4320" }],
    vehicles: 2,
  };
  assert.deepEqual(C.getBridgeParkStock(unit), {});
  assert.deepEqual(C.ensureBridgeParkStock(unit), {});
  assert.equal(Object.hasOwn(unit, "bridgeParkStock"), false);
  assert.deepEqual(C.getBridgeParkStock({ role: "infantry" }), {});
  assert.deepEqual(C.getBridgeParkStock(null), {});
});

test("Первая установка сохраняет выведенный запас и списывает расход; разборка возвращает запас", () => {
  const { state, unit, spec } = setup();
  const derived = C.getBridgeParkStock(unit);
  const req = C.calcCrossingRequirements(spec.type, spec.widthM);
  assert.equal(req.stockRequired, 2);

  const started = C.startCrossingBuild(state, unit.id, spec);
  assert.equal(started.ok, true, started.reasonRu || "");
  assert.deepEqual(unit.bridgeParkStock, { mechBridgeSpans: derived.mechBridgeSpans - 2 });

  C.stepCrossingsTurn(state);
  assert.equal(state.engineering.crossings[0].status, "ready");

  const saved = JSON.parse(JSON.stringify({ ...state, rng: undefined }));
  assert.deepEqual(C.getBridgeParkStock(saved.units[0]), { mechBridgeSpans: 6 });

  const dis = C.startCrossingDismantle(state, unit.id, started.crossing.id);
  assert.equal(dis.ok, true, dis.reasonRu || "");
  C.stepCrossingsTurn(state);
  assert.deepEqual(unit.bridgeParkStock, derived);
});

test("ensureBridgeParkStock сохраняет то же значение, которое показывало чтение", () => {
  const { unit } = setup();
  const derived = C.getBridgeParkStock(unit);
  const stored = C.ensureBridgeParkStock(unit);
  assert.equal(stored, unit.bridgeParkStock);
  assert.deepEqual(stored, derived);
});

test("Явно заданный запас имеет приоритет, в том числе пустой", () => {
  const { state, unit, spec } = setup({ bridgeParkStock: { mechBridgeSpans: 3 } });
  assert.deepEqual(C.getBridgeParkStock(unit), { mechBridgeSpans: 3 });
  const r = C.startCrossingBuild(state, unit.id, spec);
  assert.equal(r.ok, true, r.reasonRu || "");
  assert.deepEqual(unit.bridgeParkStock, { mechBridgeSpans: 1 });

  const empty = setup({ bridgeParkStock: {} });
  assert.deepEqual(C.getBridgeParkStock(empty.unit), {});
  assert.equal(C.startCrossingBuild(empty.state, empty.unit.id, empty.spec).reason, "insufficient_stock");
  assert.deepEqual(empty.unit.bridgeParkStock, {});
});

test("Вывод запаса детерминирован, правила помечены как допущение", () => {
  const a = setup().unit;
  const b = structuredClone(a);
  b.equipment.reverse();
  assert.deepEqual(C.getBridgeParkStock(a), C.getBridgeParkStock(a));
  assert.deepEqual(C.getBridgeParkStock(a), C.getBridgeParkStock(b));
  assert.equal(C.CROSSING_RULES.bridgeParkDerivation.tag, "допущение");
  for (const m of Object.values(C.CROSSING_RULES.bridgeParkDerivation.items)) {
    assert.equal(m.tag, "допущение");
    assert.ok(Object.hasOwn(C.CROSSING_RULES.stockLabelsRu, m.stockKey));
  }
});

console.log("squad_engineering_crossings_stock: " + passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);
