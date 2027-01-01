// Бригадные инженерные подразделения, выделенные старшим начальником, и поле engineerType.
import assert from "node:assert/strict";
import * as Q from "../src/quick_battle.js";
import * as D from "../src/sandbox_deployment.js";
import { createPersonnelGenerator } from "../src/sandbox_personnel.js";
import { getSideSaveView } from "../src/victory.js";
import { createGameState, serializeGameState } from "../src/turn_engine.js";
import { createHistoryStore, recordTurnSnapshot, exportSaveJson, importSaveJson, rewindToTurn } from "../src/save_history.js";
import { createHigherHqState } from "../src/higher_hq_reserves.js";
import { getEngineeringStock } from "../src/engineering.js";
import fs from "node:fs";

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS ", name); }
  catch (e) { failed++; console.error("FAIL ", name, e && e.stack ? e.stack : e); }
}

const archive = JSON.parse(fs.readFileSync(new URL("../data/higher_hq_catalog_archive.json", import.meta.url), "utf8"));
const catalog = JSON.parse(fs.readFileSync(new URL("../data/orbat_catalog.json", import.meta.url), "utf8"));

function build(setup, personnel = true) {
  return Q.buildSandboxScenario(setup, personnel ? { personnelFactory: createPersonnelGenerator } : {});
}

function grantedSetup(grant, point = null) {
  const setup = Q.createDefaultSandboxSetup();
  if (point) setup.location = { ...setup.location, mode: "point", point };
  if (grant !== undefined) setup.higherHqSupport = grant;
  return setup;
}

const emptyGrant = () => ({ zsu: { fire: [], recon: [], engineering: [] }, rf: { fire: [], recon: [], engineering: [] } });
const reason = catalog.higherHqSupport.refusalReasonsRu.notInStructure;
const engineerEntries = archive.entries.filter((e) => e.category === "engineering");

test("без выдачи сценарий не получает бригадных инженеров и higherHqSupport", () => {
  const sc = build(Q.createDefaultSandboxSetup());
  assert.equal(Object.prototype.hasOwnProperty.call(sc, "higherHqSupport"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(sc, "higherHqSupportWarnings"), false);
  assert.equal(sc.units.some((u) => u.brigadeEngineerSupport), false);
  assert.equal(sc.units.some((u) => Object.prototype.hasOwnProperty.call(u, "engineerType")), false);
});

test("повторная сборка без выдачи совпадает побайтно", () => {
  const a = JSON.stringify(build(Q.createDefaultSandboxSetup()));
  const b = JSON.stringify(build(Q.createDefaultSandboxSetup()));
  assert.equal(a, b);
  const empty = grantedSetup({ zsu: { fire: ["x"] }, rf: {} });
  const c = build(empty);
  assert.equal(c.units.some((u) => u.brigadeEngineerSupport), false);
  // requirement change 2027-01-01 06:16: higher-HQ fire and recon are refused because the higher HQ structure has no such assets
  assert.deepEqual(c.higherHqSupport, { zsu: { fire: [], recon: [], engineering: [] }, rf: { fire: [], recon: [], engineering: [] } });
  assert.deepEqual(c.higherHqSupportWarnings.map((w) => w.warningRu), [catalog.higherHqSupport.refusalReasonsRu.fire]);
});

// requirement change 2027-01-01 06:23: only the selected battalion's TOE is available; sandbox no longer creates brigade engineers
test("запрос бригадных инженеров отклоняется, штатные инженеры батальона сохраняются", () => {
  const grant = {
    zsu: { engineering: engineerEntries.map((e) => e.id) },
    rf: { engineering: ["brigade_pontoon_bridge_company", "brigade_mechanized_bridge_company"] },
  };
  const sc = build(grantedSetup(grant));
  const again = build(grantedSetup(grant));
  const base = build(Q.createDefaultSandboxSetup());
  assert.equal(JSON.stringify(sc), JSON.stringify(again), "детерминированно");
  assert.deepEqual(sc.higherHqSupport, emptyGrant());
  assert.deepEqual(sc.setup.higherHqSupport, emptyGrant());
  assert.equal(sc.units.some((u) => u.brigadeEngineerSupport || u.higherHqTemplateId), false);
  assert.deepEqual(sc.units, base.units);
  assert.deepEqual(sc.higherHqSupportWarnings.map((w) => [w.side, w.templateId, w.warningRu]),
    Object.entries(grant).flatMap(([side, g]) => g.engineering.map((id) => [side, id, reason])));
  const battalionEngineers = sc.units.filter((u) => u.structureRole === "engineer");
  assert.ok(battalionEngineers.length > 0, "штатные инженеры батальона остались");
  const phase = D.createDeploymentPhase(sc);
  const own = D.getDeploymentView(phase, "zsu");
  for (const u of battalionEngineers.filter((x) => x.side === "zsu")) {
    assert.ok(own.units.some((v) => v.id === u.id), u.id);
    assert.deepEqual(getEngineeringStock(u), getEngineeringStock(base.units.find((v) => v.id === u.id)));
  }
});

test("неизвестный шаблон даёт предупреждение и не создаёт подразделение", () => {
  const sc = build(grantedSetup({ zsu: { engineering: ["no_such_bridge_template"] } }));
  assert.equal(sc.units.some((u) => u.brigadeEngineerSupport), false);
  assert.ok(Array.isArray(sc.higherHqSupportWarnings) && sc.higherHqSupportWarnings.length === 1);
  assert.equal(typeof sc.higherHqSupportWarnings[0].warningRu, "string");
  // requirement change 2027-01-01 06:16: higher-HQ fire and recon are refused because the higher HQ structure has no such assets
  assert.equal(sc.higherHqSupportWarnings[0].warningRu, catalog.higherHqSupport.refusalReasonsRu.notInStructure);
});

// requirement change 2027-01-01 06:23: only the selected battalion's TOE is available; sandbox no longer creates brigade engineers
test("запрошенные бригадные подразделения не появляются в развёртывании ни одной стороны", () => {
  const sc = build(grantedSetup({ zsu: { engineering: ["brigade_pontoon_bridge_company"] } }));
  const phase = D.createDeploymentPhase(sc);
  for (const side of ["zsu", "rf"]) {
    const view = D.getDeploymentView(phase, side);
    assert.equal(view.units.some((u) => u.id === "zsu_brigade_pontoon_bridge_company"), false);
    const moved = D.moveDeploymentUnit(phase, side, "zsu_brigade_pontoon_bridge_company", sc.units[0].position);
    assert.equal(moved.ok, false);
  }
  const state = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  Q.applySandboxScenarioToState(state, sc);
  for (const side of ["zsu", "rf"]) {
    assert.equal((getSideSaveView(state, side).units || []).some((u) => u.brigadeEngineerSupport), false);
  }
});

// requirement change 2027-01-01 06:23: only the selected battalion's TOE is available; sandbox no longer creates brigade engineers
test("выдача отключена и в другой зоне UTM", () => {
  const point = { lat: 52.5, lon: 13.4 };
  const grant = { zsu: { engineering: ["brigade_pontoon_bridge_company"] }, rf: { engineering: ["brigade_mechanized_bridge_company"] } };
  const sc = build(grantedSetup(grant, point));
  const base = build(grantedSetup(undefined, point));
  assert.deepEqual(sc.units, base.units);
  assert.deepEqual(sc.higherHqSupport, emptyGrant());
  assert.equal(sc.higherHqSupportWarnings.length, 2);
  for (const w of sc.higherHqSupportWarnings) assert.equal(w.warningRu, reason);
});

test("engineerType копируется из узла штата, если он задан, и отсутствует, если его нет", () => {
  const base = Q.getSandboxStructure("zsu_mb_btr_var0");
  const custom = JSON.parse(JSON.stringify(base));
  custom.id = "user_engineer_type_test";
  custom.custom = true;
  const mark = (node) => {
    if (node.role === "engineer") node.engineerType = "sapper";
    for (const c of node.children || []) mark(c);
  };
  mark(custom.root);
  const setup = Q.createDefaultSandboxSetup();
  setup.customStructures = [custom];
  setup.sides.zsu.structureId = custom.id;
  const sc = build(setup);
  const eng = sc.units.filter((u) => u.side === "zsu" && u.structureRole === "engineer");
  assert.ok(eng.length >= 1);
  for (const u of eng) assert.equal(u.engineerType, "sapper");
  const plain = build(Q.createDefaultSandboxSetup());
  assert.equal(plain.units.some((u) => Object.prototype.hasOwnProperty.call(u, "engineerType")), false);
  // requirement change 2027-01-01 06:23: only the selected battalion's TOE is available; sandbox no longer creates brigade engineers
  const granted = build(grantedSetup({ rf: { engineering: ["brigade_pontoon_bridge_company"] } }));
  assert.equal(granted.units.some((u) => u.id === "rf_brigade_pontoon_bridge_company"), false);
});

// requirement change 2027-01-01 06:23: only the selected battalion's TOE is available; sandbox no longer creates brigade engineers
test("сохранение и загрузка удаляют бригадные средства и отклоняют их ожидающие приказы", () => {
  const sc = build(grantedSetup({ rf: { engineering: ["brigade_pontoon_bridge_company"] } }));
  const own = sc.units.find((u) => u.side === "rf" && u.structureRole === "engineer") ?? sc.units.find((u) => u.side === "rf");
  const t = engineerEntries[0].preservedTemplate;
  const legacyUnit = { ...structuredClone(own), id: "rf_" + t.id, brigadeEngineerSupport: true, higherHqTemplateId: t.id, personnelCount: t.root.personnel.current, soldiers: [] };
  const oldGrant = { rf: { fire: ["brigade_155_battery"], recon: ["brigade_uav"], engineering: [t.id] } };

  const saved = structuredClone(sc);
  saved.units.push(structuredClone(legacyUnit));
  saved.higherHqSupport = structuredClone({ ...emptyGrant(), ...oldGrant });
  saved.setup.higherHqSupport = structuredClone(saved.higherHqSupport);
  if (saved.forces?.rf) {
    saved.forces.rf.units.push(structuredClone(legacyUnit));
  }
  const state = createGameState({ ...structuredClone(saved), units: structuredClone(saved.units), turn: 1, playerSide: saved.playerSide });
  Q.applySandboxScenarioToState(state, saved);
  assert.deepEqual(state.scenario.higherHqSupport, emptyGrant());
  assert.deepEqual(state.sandboxSetup.higherHqSupport, emptyGrant());
  assert.equal(state.units.some((u) => u.id === legacyUnit.id), false);
  assert.ok(state.units.some((u) => u.id === own.id));

  const legacy = serializeGameState(state);
  legacy.units.push(structuredClone(legacyUnit));
  legacy.initialUnits = [...(legacy.initialUnits || []), structuredClone(legacyUnit)];
  legacy.scenario.higherHqSupport = structuredClone({ ...emptyGrant(), ...oldGrant });
  legacy.higherHqState = createHigherHqState({ side: "rf", seed: 3, frame: { zone: 56, hemisphere: "S", originEastingM: 330000, originNorthingM: 6250000 } });
  legacy.higherHqState.engineeringSupport = [structuredClone(t)];
  legacy.higherHqState.higherHq.requests = [
    { id: "pending_fire", type: "higher_fire_salvo", assetId: "brigade_155_battery", status: "approved" },
    { id: "pending_recon", type: "higher_recon", assetId: "brigade_uav", status: "executing" },
  ];
  legacy.orderQueue = { ...(legacy.orderQueue || {}), orders: [{ id: "old_order", unitId: legacyUnit.id, status: "queued" }] };

  const check = (value) => {
    assert.equal(value.units.some((u) => u.id === legacyUnit.id), false);
    assert.equal(value.initialUnits.some((u) => u.id === legacyUnit.id), false);
    assert.ok(value.units.some((u) => u.id === own.id), "инженеры батальона сохранены");
    assert.deepEqual(value.scenario.higherHqSupport, emptyGrant());
    assert.deepEqual(value.higherHqState.engineeringSupport, []);
    for (const req of [...value.higherHqState.higherHq.requests, ...value.orderQueue.orders.filter((o) => o.id === "old_order")]) {
      assert.equal(req.status, "denied");
      assert.equal(req.reasonRu, reason);
    }
  };
  check(serializeGameState(legacy));

  // Старая история ходов, записанная до отключения средств старшего начальника.
  const clean = serializeGameState(state);
  clean.turn = 1;
  const store = createHistoryStore(clean);
  const next = structuredClone(clean);
  next.turn = 2;
  recordTurnSnapshot(store, next);
  store.snapshots[0].state = structuredClone({ ...legacy, turn: 1 });
  const exported = JSON.parse(exportSaveJson(createHistoryStore(clean)));
  exported.snapshots[0].state = structuredClone({ ...legacy, turn: 1 });
  const loaded = importSaveJson(JSON.stringify(exported));
  check(rewindToTurn(loaded, 1));
  check(rewindToTurn(store, 1));
  const resaved = JSON.parse(exportSaveJson(store));
  assert.equal(JSON.stringify(resaved).includes('"brigadeEngineerSupport":true'), false);
  check(rewindToTurn(importSaveJson(JSON.stringify(resaved)), 1));

  const setup = grantedSetup(oldGrant);
  assert.deepEqual(JSON.parse(Q.serializeSandboxSetup(setup)).higherHqSupport, emptyGrant());
  assert.deepEqual(Q.deserializeSandboxSetup(setup).higherHqSupport, emptyGrant());
});

console.log("passed", passed, "failed", failed);
if (failed) process.exit(1);
