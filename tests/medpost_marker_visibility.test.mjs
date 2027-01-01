// tests/medpost_marker_visibility.test.mjs — видимость медицинского пункта (CASEVAC) на карте.
// До боя маркеров нет; в бою только реальные пункты своей стороны; плашки статуса и
// «Доставлено» только при раненых/эвакуациях; пункты противника только при обнаружении.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drawCasevacOverlay, isPreBattleWorld, isDefaultCasevacPlacement, casevacHasActivity } from "../ui/mgrs_casevac_overlay.js";
import { createGameState, setCasevacStaging, submitCasevacRequest } from "../src/turn_engine.js";
import { createStabilizationPoint, createMedevacVehicle } from "../src/casevac_shuttle.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed += 1; console.log("PASS " + name); }
  catch (err) { failures.push(name); console.log("FAIL " + name + ": " + (err && err.stack ? err.stack : err)); }
}

function createMockCtx() {
  const calls = [];
  const st = { fillStyle: null, strokeStyle: null };
  const rec = (op, extra = {}) => calls.push({ op, fillStyle: st.fillStyle, strokeStyle: st.strokeStyle, ...extra });
  const ctx = {
    get fillStyle() { return st.fillStyle; }, set fillStyle(v) { st.fillStyle = v; },
    get strokeStyle() { return st.strokeStyle; }, set strokeStyle(v) { st.strokeStyle = v; },
    set lineWidth(v) {}, set lineJoin(v) {}, set lineCap(v) {}, set font(v) {}, set textAlign(v) {}, set textBaseline(v) {}, set globalAlpha(v) {},
    save() {}, restore() {}, beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() {},
    arc() { rec("arc"); }, rect(...a) { rec("rect", { args: a }); }, fill() { rec("fill"); }, stroke() { rec("stroke"); },
    fillRect(...a) { rec("fillRect", { args: a }); }, strokeRect(...a) { rec("strokeRect", { args: a }); }, setLineDash() {},
    fillText(t) { rec("fillText", { text: String(t) }); }, strokeText(t) { rec("strokeText", { text: String(t) }); },
    measureText(t) { return { width: String(t).length * 6 }; },
  };
  return { ctx, calls };
}
const texts = (calls) => calls.filter((c) => c.op === "fillText").map((c) => c.text);
const view = {
  projection: "latlon", centerLat: 50.6, centerLon: 30.19,
  worldToScreen(lat, lon) {
    if (lat && typeof lat === "object") { lon = lat.lon; lat = lat.lat; }
    return { x: 195 + (lon - 30.19) * 60000, y: 422 - (lat - 50.6) * 100000 };
  },
};

// requirement change 2027-01-01: no non-TOE units per user
function medicalUnits() {
  return [
    { id: "toe-med-point", name: "Медицинский пункт батальона", side: "zsu", structureRole: "medical", position: { lat: 50.59, lon: 30.18 }, soldiers: [] },
    { id: "toe-med-vehicle", name: "Санитарная машина", side: "zsu", structureRole: "medical", position: { lat: 50.5905, lon: 30.1805 }, vehicle: { category: "ambulance", count: 1 }, soldiers: [] },
  ];
}

function realWorld() {
  return createGameState({
    seed: 7,
    units: [
      { id: "z1", name: "1-е отделение", side: "zsu", position: { lat: 50.6, lon: 30.19 }, soldiers: [] },
      { id: "r1", name: "1-е отделение РФ", side: "rf", position: { lat: 50.62, lon: 30.2 }, soldiers: [] },
      ...medicalUnits(),
    ],
  });
}

// Старый сохранённый нештатный тыл передаётся непосредственно оверлею.
function freshWorld() {
  const w = realWorld();
  const pos = { lat: 50.585, lon: 30.189 };
  w.casevac.stabPoints = [createStabilizationPoint({ id: "stab_rear_zsu", side: "zsu", pos })];
  w.casevac.vehicles = [createMedevacVehicle({ id: "medevac_hq_zsu", side: "zsu", pos, homeStabPointId: "stab_rear_zsu" })];
  w.casevac.staging = { defaultPlacement: true, placedTurn: null };
  return w;
}
function draw(cv, world, extra = {}) {
  const { ctx, calls } = createMockCtx();
  const res = drawCasevacOverlay(ctx, view, cv, world === undefined ? extra : { world, ...extra });
  return { res, calls, t: texts(calls) };
}

// requirement change 2027-01-01: no non-TOE units per user
test("сохранённый нештатный тыл распознаётся по признаку staging.defaultPlacement = true", () => {
  const w = freshWorld();
  assert.ok(w.casevac, "world.casevac создан");
  assert.equal(w.casevac.staging?.defaultPlacement, true);
  assert.equal(isDefaultCasevacPlacement(w.casevac), true);
});

test("до боя (выбор поля боя, развёртывание, ось соприкосновения) медицинских маркеров нет", () => {
  const w = freshWorld();
  for (const phase of [
    { phaseLabel: "Выбор поля боя", contactAxisActive: true },
    { phaseLabel: "Развёртывание: ЗСУ", deploymentActive: true },
    { phaseLabel: "Развёртывание: ЗСУ" },
    { contactAxisActive: true },
  ]) {
    const { res, t } = draw(w.casevac, { ...w, ...phase });
    assert.equal(res.stabPoints, 0, JSON.stringify(phase));
    assert.equal(res.vehicles, 0, JSON.stringify(phase));
    assert.equal(res.hidden, "pre_battle");
    assert.ok(!t.some((x) => /Доставлено|Ожидание|Стабпункт/.test(x)), "нет плашек: " + t.join("|"));
  }
  const dep = draw(w.casevac, { ...w, phaseLabel: "Планирование: ЗСУ" }, { deploymentOverlay: true });
  assert.equal(dep.res.stabPoints + dep.res.vehicles, 0, "оверлей развёртывания на слое карты");
  assert.equal(isPreBattleWorld({ phaseLabel: "Планирование: ЗСУ" }), false);
});

test("в бою автосозданный тыл по умолчанию не рисуется (заглушка)", () => {
  const w = freshWorld();
  const { res, t } = draw(w.casevac, { ...w, phaseLabel: "Планирование: ЗСУ", deploymentActive: false });
  assert.equal(res.stabPoints, 0);
  assert.equal(res.vehicles, 0);
  assert.equal(res.hidden, "default_placement");
  assert.equal(t.length, 0);
});

test("в бою размещённый игроком стабпункт без раненых — только знак Наказа №140, без плашек", () => {
  const w = realWorld();
  const r = setCasevacStaging(w, { stabilizationPoint: { pos: { lat: 50.59, lon: 30.18 } }, medevacVehicle: { pos: { lat: 50.5905, lon: 30.1805 } } });
  assert.equal(r.ok, true, r.reason);
  assert.equal(isDefaultCasevacPlacement(w.casevac), false);
  assert.equal(casevacHasActivity(w.casevac), false);
  const { res, calls, t } = draw(w.casevac, { ...w, phaseLabel: "Планирование: ЗСУ" });
  assert.equal(res.stabPoints, 1);
  assert.equal(res.nakazSigns, 1);
  assert.equal(res.pills, 0);
  assert.ok(!t.some((x) => /Доставлено|Ожидание|Стабпункт/.test(x)), "плашек и подписи нет: " + t.join("|"));
  assert.ok(calls.some((c) => c.op === "rect"), "прямоугольная рамка дружественного знака");
  assert.ok(!t.includes("Стабпункт"), "старой подписи нет");
});

test("плашки появляются, когда есть заявка на эвакуацию", () => {
  const w = realWorld();
  setCasevacStaging(w, { stabilizationPoint: { id: "toe-med-point", pos: { lat: 50.59, lon: 30.18 } }, medevacVehicle: { id: "toe-med-vehicle" } });
  w.casevac.queue.push({ requestId: "q1", unitId: "z1", casualties: [{ soldierId: "s1" }], status: "queued", pickupPos: { lat: 50.6, lon: 30.19 } });
  assert.equal(casevacHasActivity(w.casevac), true);
  const { res, t } = draw(w.casevac, { ...w, phaseLabel: "Планирование: ЗСУ" });
  assert.ok(res.pills >= 1);
  assert.ok(t.some((x) => /^Доставлено: /.test(x)), t.join("|"));
  assert.ok(t.some((x) => /Ожидание/.test(x)), t.join("|"));
});

test("плашка «Доставлено» при delivered > 0", () => {
  const w = realWorld();
  setCasevacStaging(w, { stabilizationPoint: { id: "toe-med-point", pos: { lat: 50.59, lon: 30.18 } }, medevacVehicle: { id: "toe-med-vehicle" } });
  const sp = w.casevac.stabPoints[0];
  const rec = { soldierId: "s9", stabPointId: sp.id, status: "stabilized_at_stab" };
  w.casevac.delivered.push(rec);
  sp.admitted.push(rec);
  sp.admittedCount = sp.admitted.length;
  const { t } = draw(w.casevac, { ...w, phaseLabel: "Планирование: ЗСУ" });
  assert.ok(t.includes("Доставлено: 1"), t.join("|"));
});

test("пункт противника скрыт, пока не обнаружен; свой виден всегда", () => {
  const w = realWorld();
  setCasevacStaging(w, { stabilizationPoint: { id: "toe-med-point", pos: { lat: 50.59, lon: 30.18 } }, medevacVehicle: { id: "toe-med-vehicle" } });
  const enemySp = { ...w.casevac.stabPoints[0], id: "stab_rf_1", side: "rf", pos: { lat: 50.615, lon: 30.205 } };
  const enemyV = { ...w.casevac.vehicles[0], id: "med_rf_1", side: "rf", pos: { lat: 50.615, lon: 30.205 } };
  const cv = { ...w.casevac, stabPoints: [...w.casevac.stabPoints, enemySp], vehicles: [...w.casevac.vehicles, enemyV] };
  const base = { ...w, phaseLabel: "Планирование: ЗСУ", playerSide: "zsu", fowEnabled: true };
  const hidden = draw(cv, { ...base, intelView: { enemyContacts: [] }, intelVisibleEnemyIds: [] });
  assert.equal(hidden.res.stabPoints, 1, "только свой стабпункт");
  assert.equal(hidden.res.vehicles, 1, "только своя медмашина");
  const seen = draw(cv, { ...base, intelView: { enemyContacts: [{ unitId: "stab_rf_1", contactLevel: "identified" }] } });
  assert.equal(seen.res.stabPoints, 2, "обнаруженный пункт противника виден");
  const byFlag = draw({ ...cv, stabPoints: [...w.casevac.stabPoints, { ...enemySp, detectedBy: ["zsu"] }] }, { ...base, intelView: { enemyContacts: [] } });
  assert.equal(byFlag.res.stabPoints, 2, "detectedBy зрителя");
  const noFog = draw(cv, { ...base, fowEnabled: false, intelView: { enemyContacts: [] } });
  assert.equal(noFog.res.stabPoints, 2, "без тумана войны видно");
  const rfViewer = draw(cv, { ...base, playerSide: "rf", intelView: { enemyContacts: [] } });
  assert.equal(rfViewer.res.stabPoints, 1, "для игрока РФ свой — пункт РФ");
});

// Прямой вызов низкоуровневой отрисовки без мира сохранён для совместимости;
// эталон теперь — явно размещённый штатный пункт.
test("без контекста мира сохраняется прежняя отрисовка (совместимость)", () => {
  const w = realWorld();
  assert.equal(setCasevacStaging(w, { stabilizationPoint: { id: "toe-med-point" } }).ok, true);
  const { res, t } = draw(w.casevac, undefined);
  assert.equal(res.stabPoints, 1);
  assert.ok(t.includes("Доставлено: 0"));
});

test("слой карты передаёт состояние мира в оверлей CASEVAC", () => {
  const src = readFileSync(path.join(root, "ui/mgrs_map_layer.js"), "utf8");
  assert.match(src, /drawCasevacOverlay\(ctx, view, cv, \{ world: st \?\? null, deploymentOverlay: Boolean\(deploymentOverlay\) \}\)/);
});

test("гигиена: без Math.random и без запрещённой аббревиатуры", () => {
  const forbidden = String.fromCharCode(0x411, 0x420, 0x41e);
  for (const f of ["ui/mgrs_casevac_overlay.js", "ui/mgrs_map_layer.js", "tests/medpost_marker_visibility.test.mjs"]) {
    const src = readFileSync(path.join(root, f), "utf8");
    assert.ok(!src.includes("Math." + "random("), f);
    assert.ok(!src.includes(forbidden), f);
  }
});

function markLegacyDefault(w) {
  delete w.casevac.staging;
  return w;
}

function defaultWorlds() {
  return [freshWorld(), markLegacyDefault(freshWorld())];
}

function addQueuedRequest(w) {
  w.casevac.queue.push({ requestId: "q-default", unitId: "z1", casualties: [{ soldierId: "s1" }], status: "queued", pickupPos: { lat: 50.6, lon: 30.19 } });
}

function addDelivery(w) {
  const sp = w.casevac.stabPoints[0];
  const rec = { soldierId: "s9", stabPointId: sp.id, status: "stabilized_at_stab" };
  w.casevac.delivered.push(rec);
  sp.admitted.push(rec);
  sp.admittedCount = sp.admitted.length;
}

test("тыл по умолчанию в бою без эвакуаций скрыт (включая старые сохранения)", () => {
  for (const w of defaultWorlds()) {
    assert.equal(isDefaultCasevacPlacement(w.casevac), true);
    const { res, t } = draw(w.casevac, { ...w, phaseLabel: "Планирование: ЗСУ" });
    assert.equal(res.stabPoints, 0);
    assert.equal(res.vehicles, 0);
    assert.equal(res.hidden, "default_placement");
    assert.equal(t.length, 0);
  }
});

// requirement change 2027-01-01: no non-TOE units per user
test("тыл по умолчанию с заявкой в очереди скрыт", () => {
  for (const w of defaultWorlds()) {
    addQueuedRequest(w);
    const { res, t } = draw(w.casevac, { ...w, phaseLabel: "Планирование: ЗСУ" });
    assert.equal(res.stabPoints, 0);
    assert.equal(res.vehicles, 0);
    assert.equal(res.hidden, "default_placement");
    assert.equal(res.pills, 0);
    assert.equal(res.routes + res.pickupPoints, 0);
    assert.equal(t.length, 0);
    assert.equal(isDefaultCasevacPlacement(w.casevac), true, "отрисовка не меняет признак размещения");
  }
  const states = [
    (w) => { w.casevac.vehicles[0].assignment = { requestIds: ["a1"], pickupPos: { lat: 50.6, lon: 30.19 } }; },
    (w) => { w.casevac.vehicles[0].stage = "en_route_to_pickup"; },
    (w) => { w.casevac.vehicles[0].onboard = [{ soldierId: "s1" }]; },
    (w) => { w.casevac.inProgress.push({ requestId: "ip1", unitId: "z1", casualties: [{ soldierId: "s1" }], status: "in_progress" }); },
  ];
  for (const activate of states) {
    const w = freshWorld();
    activate(w);
    const { res } = draw(w.casevac, { ...w, phaseLabel: "Планирование: ЗСУ" });
    assert.equal(res.stabPoints, 0);
    assert.equal(res.vehicles, 0);
    assert.equal(res.pills, 0);
  }
});

// requirement change 2027-01-01: no non-TOE units per user
test("тыл по умолчанию скрыт после доставки раненых", () => {
  for (const w of defaultWorlds()) {
    addDelivery(w);
    const { res, t } = draw(w.casevac, { ...w, phaseLabel: "Планирование: ЗСУ" });
    assert.equal(res.stabPoints, 0);
    assert.equal(res.vehicles, 0);
    assert.equal(t.length, 0);
  }
});

test("активный тыл по умолчанию скрыт до боя", () => {
  for (const w of defaultWorlds()) {
    addQueuedRequest(w);
    addDelivery(w);
    for (const phase of [
      { phaseLabel: "Выбор поля боя", contactAxisActive: true },
      { phaseLabel: "Развёртывание: ЗСУ", deploymentActive: true },
    ]) {
      const { res, t } = draw(w.casevac, { ...w, ...phase });
      assert.equal(res.stabPoints, 0);
      assert.equal(res.vehicles, 0);
      assert.equal(res.routes, 0);
      assert.equal(res.pickupPoints, 0);
      assert.equal(res.hidden, "pre_battle");
      assert.equal(t.length, 0);
    }
  }
});

test("активный нештатный тыл по умолчанию противника скрыт всегда", () => {
  const w = freshWorld();
  addQueuedRequest(w);
  const rf = { ...w, phaseLabel: "Планирование: ЗСУ", playerSide: "rf", fowEnabled: true, intelView: { enemyContacts: [] }, intelVisibleEnemyIds: [] };
  const hidden = draw(w.casevac, rf);
  assert.equal(hidden.res.stabPoints, 0);
  assert.equal(hidden.res.vehicles, 0);
  // requirement change 2027-01-01: no non-TOE units per user
  const seen = draw(w.casevac, { ...rf, intelVisibleEnemyIds: [w.casevac.stabPoints[0].id, w.casevac.vehicles[0].id] });
  assert.equal(seen.res.stabPoints, 0);
  assert.equal(seen.res.vehicles, 0);
});

test("старые нештатные пункты и машины не рисуются и рядом со штатными", () => {
  const w = realWorld();
  assert.equal(setCasevacStaging(w, { stabilizationPoint: { id: "toe-med-point" }, medevacVehicle: { id: "toe-med-vehicle" } }).ok, true);
  const legacy = freshWorld();
  addQueuedRequest(w);
  const cv = { ...w.casevac,
    stabPoints: [...w.casevac.stabPoints, ...legacy.casevac.stabPoints],
    vehicles: [...w.casevac.vehicles, ...legacy.casevac.vehicles] };
  const res = draw(cv, { ...w, phaseLabel: "Планирование: ЗСУ" }).res;
  assert.equal(res.stabPoints, 1);
  assert.equal(res.vehicles, 1);
  legacy.casevac.staging = { defaultPlacement: false, placedTurn: 1 };
  addQueuedRequest(legacy);
  const moved = draw(legacy.casevac, { ...legacy, phaseLabel: "Планирование: ЗСУ" }).res;
  assert.equal(moved.stabPoints + moved.vehicles + moved.routes + moved.pickupPoints, 0);
});

console.log("medpost_marker_visibility: " + passed + "/" + (passed + failures.length) + " PASS");
if (failures.length) process.exit(1);
