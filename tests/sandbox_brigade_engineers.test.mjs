// Бригадные инженерные подразделения, выделенные старшим начальником, и поле engineerType.
import assert from "node:assert/strict";
import * as Q from "../src/quick_battle.js";
import * as D from "../src/sandbox_deployment.js";
import { createPersonnelGenerator } from "../src/sandbox_personnel.js";
import { getSideSaveView } from "../src/victory.js";
import { createGameState } from "../src/turn_engine.js";
import fs from "node:fs";

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log("PASS ", name); }
  catch (e) { failed++; console.error("FAIL ", name, e && e.stack ? e.stack : e); }
}

const deploymentData = JSON.parse(fs.readFileSync(new URL("../data/sandbox_deployment.json", import.meta.url), "utf8"));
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

function behindFront(sc, side, pos) {
  const frame = D.deploymentFrame(sc, side);
  const l = D.toLocal(frame, pos);
  return l.depthM - frame.distanceFromContactAxisM;
}

function insideOwnAo(sc, side, pos) {
  const ao = D.getSideAO(sc, side);
  // Проверка попадания через представление зоны: точка внутри полигона AO.
  const poly = ao.polygon;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const yi = poly[i].lat, yj = poly[j].lat, xi = poly[i].lon, xj = poly[j].lon;
    const hit = ((yi > pos.lat) !== (yj > pos.lat)) && (pos.lon < (xj - xi) * (pos.lat - yi) / (yj - yi) + xi);
    if (hit) inside = !inside;
  }
  return inside;
}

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

test("выдача создаёт подразделения со штатной численностью и ОВТ, в своём тылу и своём AO", () => {
  const grant = {
    zsu: { engineering: ["brigade_pontoon_bridge_company", "brigade_mechanized_bridge_company", "brigade_western_bridge_layer_platoon"] },
    rf: { engineering: ["brigade_pontoon_bridge_company", "brigade_mechanized_bridge_company"] },
  };
  const sc = build(grantedSetup(grant));
  const again = build(grantedSetup(grant));
  assert.equal(JSON.stringify(sc), JSON.stringify(again), "детерминированно");
  // requirement change 2027-01-01 06:16: higher-HQ fire and recon are refused because the higher HQ structure has no such assets
  assert.deepEqual(sc.higherHqSupport, Object.fromEntries(Object.entries(grant).map(([side, g]) => [side, { fire: [], recon: [], engineering: g.engineering }])));
  const cfg = deploymentData.supportPlacement.brigadeEngineer;
  assert.equal(cfg.tag, "допущение");
  const templates = new Map(catalog.brigadeEngineerSupport.units.map((t) => [t.id, t]));
  for (const side of ["zsu", "rf"]) {
    const created = sc.units.filter((u) => u.side === side && u.brigadeEngineerSupport);
    assert.equal(created.length, grant[side].engineering.length, side);
    for (const u of created) {
      const t = templates.get(u.higherHqTemplateId);
      assert.ok(t, u.id);
      assert.equal(u.id.startsWith(side + "_" + t.id), true, u.id);
      assert.equal(u.personnelCount, t.root.personnel.current);
      assert.equal(u.soldiers.length, t.root.personnel.current);
      assert.deepEqual(u.equipment.map((e) => e.id), t.root.equipment.map((e) => e.id));
      assert.equal(u.engineerType, t.root.engineerType);
      assert.equal(u.role, "engineering");
      const depth = behindFront(sc, side, u.position);
      assert.ok(depth >= cfg.depthMinM - 1 && depth <= cfg.depthMaxM + 1, u.id + " глубина " + depth);
      assert.ok(depth > 0, u.id + " в тылу");
      assert.equal(insideOwnAo(sc, side, u.position), true, u.id + " внутри своего AO");
      assert.equal(sc.deployment.sides[side].echelonByUnit[u.id].supportGroup, "rear");
    }
    for (let i = 0; i < created.length; i++) {
      for (let j = i + 1; j < created.length; j++) {
        const d = Math.hypot(
          (created[i].position.lat - created[j].position.lat) * 111320,
          (created[i].position.lon - created[j].position.lon) * 111320 * Math.cos(created[i].position.lat * Math.PI / 180),
        );
        assert.ok(d >= cfg.lateralSpacingM * 0.7, "рассредоточение " + Math.round(d));
      }
    }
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

test("чужая сторона не видит выделенные бригадные подразделения в представлении развёртывания", () => {
  const sc = build(grantedSetup({ zsu: { engineering: ["brigade_pontoon_bridge_company"] } }));
  const phase = D.createDeploymentPhase(sc);
  const enemy = D.getDeploymentView(phase, "rf");
  const own = D.getDeploymentView(phase, "zsu");
  assert.equal(enemy.units.some((u) => u.id === "zsu_brigade_pontoon_bridge_company"), false);
  assert.equal(own.units.some((u) => u.id === "zsu_brigade_pontoon_bridge_company"), true);
  const state = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  Q.applySandboxScenarioToState(state, sc);
  const enemySave = getSideSaveView(state, "rf");
  const ownUnits = (enemySave.units || []).filter((u) => u.side === "rf");
  assert.equal(ownUnits.some((u) => u.brigadeEngineerSupport), false);
});

test("выдача работает в другой зоне UTM", () => {
  const point = { lat: 52.5, lon: 13.4 };
  const grant = { zsu: { engineering: ["brigade_pontoon_bridge_company"] }, rf: { engineering: ["brigade_mechanized_bridge_company"] } };
  const sc = build(grantedSetup(grant, point));
  const again = build(grantedSetup(grant, point));
  assert.equal(JSON.stringify(sc.units.filter((u) => u.brigadeEngineerSupport)), JSON.stringify(again.units.filter((u) => u.brigadeEngineerSupport)));
  const cfg = deploymentData.supportPlacement.brigadeEngineer;
  for (const side of ["zsu", "rf"]) {
    const u = sc.units.find((x) => x.side === side && x.brigadeEngineerSupport);
    assert.ok(u, side);
    assert.ok(Math.abs(u.position.lon - 13.4) < 1, "другая зона");
    const depth = behindFront(sc, side, u.position);
    assert.ok(depth >= cfg.depthMinM - 1 && depth <= cfg.depthMaxM + 1, side + " " + depth);
    assert.equal(insideOwnAo(sc, side, u.position), true, side + " AO");
  }
});

test("игрок перемещает бригадное инженерное подразделение как тыловое", () => {
  const sc = build(grantedSetup({ zsu: { engineering: ["brigade_pontoon_bridge_company"] } }));
  const phase = D.createDeploymentPhase(sc);
  const frame = D.deploymentFrame(sc, "zsu");
  const outside = D.deploymentLatLon(sc, "zsu", 8000, frame.distanceFromContactAxisM + 5000);
  const moved = D.moveDeploymentUnit(phase, "zsu", "zsu_brigade_pontoon_bridge_company", outside);
  assert.equal(moved.ok, true, moved.reasonRu);
  const front = D.deploymentLatLon(sc, "zsu", 0, frame.distanceFromContactAxisM - 400);
  const bad = D.validateDeploymentMove(phase, "zsu", "zsu_brigade_pontoon_bridge_company", front);
  assert.equal(bad.ok, false);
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
  const granted = build(grantedSetup({ rf: { engineering: ["brigade_pontoon_bridge_company"] } }));
  const g = granted.units.find((u) => u.id === "rf_brigade_pontoon_bridge_company");
  assert.equal(g.engineerType, "pontoon");
});

test("загрузка сценария не сохраняет устаревшие средства старшего начальника вне штата", () => {
  // requirement change 2027-01-01 06:16: higher-HQ fire and recon are refused because the higher HQ structure has no such assets
  const sc = build(grantedSetup({ rf: { engineering: ["brigade_pontoon_bridge_company"] } }));
  const saved = structuredClone(sc);
  saved.higherHqSupport.rf.fire = ["brigade_155_battery"];
  saved.higherHqSupport.rf.recon = ["brigade_uav"];
  saved.higherHqSupport.rf.engineering.push("no_such_bridge_template");
  saved.setup.higherHqSupport = structuredClone(saved.higherHqSupport);
  const state = createGameState({ ...sc, units: sc.units, turn: 1, playerSide: sc.playerSide });
  Q.applySandboxScenarioToState(state, saved);
  const expected = { fire: [], recon: [], engineering: ["brigade_pontoon_bridge_company"] };
  assert.deepEqual(state.scenario.higherHqSupport.rf, expected);
  assert.deepEqual(state.sandboxSetup.higherHqSupport.rf, expected);
});

console.log("passed", passed, "failed", failed);
if (failed) process.exit(1);
