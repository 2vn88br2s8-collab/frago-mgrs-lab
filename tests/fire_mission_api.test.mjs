// requirement change 2027-01-01 06:16: test catalog fixture for higher-HQ structure checks
await import("./fixtures_higher_hq_structure.mjs");
const { FIXTURE_FIRE, FIXTURE_FIRE_B, FIXTURE_RECON, OFF_STRUCTURE, FIXTURE_UNITS, fixtureHigherHqGrant } = await import("./fixtures_higher_hq_structure.mjs");
// Тесты этапа 1 огневой поддержки: общая модель поражения, залп старшего начальника,
// пропускная способность батарей, API заявок (FSCM, TAI), зоны ЗСО/НЗО/ПЗО, артиллерия ИИ.
const { suite, test, assert, summarize } = await import("./harness.mjs");
const fs = await import("../src/fire_support.js");
const api = await import("../src/fire_mission_api.js");
const hq = await import("../src/higher_hq_reserves.js");
const fscm = await import("../src/coa_fscm.js");
const { planAiFireSupport, applyAiFireSupport } = await import("../src/ai_commander.js");
const { createGameState } = await import("../src/turn_engine.js");
const { createSoldier } = await import("../src/soldier_model.js");
const { createRng } = await import("../src/rng.js");
const { offsetMeters } = await import("../src/mgrs.js");
const { readFileSync } = await import("node:fs");
const params = (await import("../data/fire_support_params.json", { with: { type: "json" } })).default;

const ANCHOR = "36UUB0129709498";
const at = (dx, dy) => offsetMeters(ANCHOR, dx, dy).mgrs;

function squad(id, side, pos, n = 8, stance = "standing") {
  const soldiers = [];
  for (let i = 0; i < n; i++) {
    const s = createSoldier({ side, id: id + "_s" + i, seed: 11 + i, position: pos });
    s.posture = stance;
    s.physics.posture = stance;
    soldiers.push(s);
  }
  return { id, side, position: pos, soldiers, suppression: 0, morale: 100, alive: true };
}

function game(seed = 5) {
  const s = createGameState({
    seed, turn: 1, turnDurationMin: 10,
    units: [squad("z1", "zsu", at(0, 0)), squad("r1", "rf", at(300, 300)), squad("r2", "rf", at(1500, 1500))],
  });
  fs.addBattery(s.fireSupport, { id: "zsu_bty_1", side: "zsu", asset: "mortar_120", position: at(0, -1500) });
  fs.addBattery(s.fireSupport, { id: "rf_bty_1", side: "rf", asset: "mortar_120", position: at(300, 2000) });
  return s;
}

function woundedCount(u) {
  return u.soldiers.filter((s) => s.alive === false || (s.statuses && s.statuses.woundLevel !== "none")).length;
}

// ------------------------------------------------------------------ данные
suite("params");
test("параметры загружаются и неподтверждённые числа помечены как допущение", () => {
  assert(params.schema === "frago-fire-support-params-v1");
  for (const [id, a] of Object.entries(params.assets)) {
    assert(a.tubes > 0 && a.sustainedRateRpmPerTube > 0, id);
    assert(a.tag === "допущение", id + " без пометки");
  }
});
test("нет Math.random в новых путях", () => {
  for (const f of ["../src/fire_mission_api.js", "../src/fire_support.js", "../src/ai_commander.js", "../src/higher_hq_reserves.js"]) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8");
    assert(!/Math\.random\s*\(/.test(src), f);
  }
});

// ------------------------------------------------------------------ общая модель поражения
suite("applyIndirectFireImpacts");
test("поражает подразделение у разрывов и выставляет underArtilleryThisTurn", () => {
  const u = squad("r1", "rf", at(300, 300));
  const g = fs.toGrid({}, at(300, 300));
  const impacts = [];
  for (let i = 0; i < 12; i++) impacts.push({ easting: g.e + (i % 3) * 3, northing: g.n + (i % 4) * 3, roundIndex: i });
  const def = fs.FIRE_SUPPORT_ASSETS.mortar_120;
  const res = fs.applyIndirectFireImpacts([u], impacts, { side: "zsu", ...def }, createRng(4), {});
  assert(res.units.length === 1, "есть отчёт");
  assert(u.suppression > 0, "подавление применено");
  assert(u.underArtilleryThisTurn === true, "признак артогня");
});
test("подразделение вне радиуса осколков не затронуто", () => {
  const u = squad("far", "rf", at(3000, 3000));
  const g = fs.toGrid({}, at(300, 300));
  const res = fs.applyIndirectFireImpacts([u], [{ easting: g.e, northing: g.n, roundIndex: 0 }], { side: "zsu", ...fs.FIRE_SUPPORT_ASSETS.mortar_120 }, createRng(4), {});
  assert(res.units.length === 0 && u.suppression === 0 && u.underArtilleryThisTurn !== true);
});
test("техника передаётся в opts.onVehicleImpact", () => {
  const v = { id: "v1", side: "rf", kind: "vehicle", vehicleProfileId: "bmp2", position: at(300, 300), soldiers: [] };
  const g = fs.toGrid({}, at(300, 300));
  let calls = 0;
  fs.applyIndirectFireImpacts([v], [{ easting: g.e + 5, northing: g.n, roundIndex: 0 }], { side: "zsu", ...fs.FIRE_SUPPORT_ASSETS.mortar_120 }, createRng(1), {
    onVehicleImpact: (unit, impact) => { calls++; assert(unit.id === "v1" && impact.distanceM < 10); return { ok: true }; },
  });
  assert(calls === 1, "колбэк вызван один раз, вызовов: " + calls);
});
test("обычные заявки дают тот же результат, что и раньше (детерминизм и совместимость)", () => {
  const run = () => {
    const st = fs.createFireSupportState({ seed: 42, batteries: [{ id: "b1", side: "zsu", asset: "mortar_120", position: at(0, -2000) }] });
    const u = squad("rf1", "rf", at(300, 300), 9);
    fs.requestFireMission(st, { side: "zsu", batteryId: "b1", target: at(300, 300), salvos: 2 }, [u]);
    fs.advanceFireSupportTurn(st, [u]);
    fs.advanceFireSupportTurn(st, [u]);
    return JSON.stringify({ st, u });
  };
  assert(run() === run(), "повтор идентичен");
});

// ------------------------------------------------------------------ КВО
suite("CEP");
test("computeSalvoCepM совпадает с КВО залпа обычной заявки", () => {
  const st = fs.createFireSupportState({ seed: 7, batteries: [{ id: "b1", side: "zsu", asset: "mortar_120", position: at(0, -1500) }] });
  const req = fs.requestFireMission(st, { side: "zsu", batteryId: "b1", target: at(300, 300), fireMode: "unplanned" }, []);
  const m = st.missions[0];
  const ev = fs.advanceFireSupportTurn(st, []).events.find((e) => e.type === "salvo");
  const expected = fs.computeSalvoCepM(fs.FIRE_SUPPORT_ASSETS.mortar_120, { fireMode: "unplanned", rangeM: m.rangeM, ammoType: "he" });
  assert(req.ok && ev, "залп состоялся");
  assert(Math.abs(ev.cepM - Math.round(expected * 10) / 10) < 1e-9, "КВО " + ev.cepM + " vs " + expected);
  const s = game();
  const pv = api.previewFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(300, 300), fireMode: "unplanned" });
  assert(Math.abs(pv.cepM - ev.cepM) < 0.11, "предпросмотр КВО " + pv.cepM + " vs " + ev.cepM);
});

// ------------------------------------------------------------------ старший начальник
suite("higher HQ");
function hqScenario() {
  // requirement change 2027-01-01: universal sandbox — explicit battle frame
  // requirement change 2027-01-01 06:16: higher-HQ requests succeed only for granted assets present in the higher HQ structure
  const h = hq.createHigherHqState({ higherHqSupport: fixtureHigherHqGrant("zsu"), side: "zsu", seed: 5, frame: { zone: 36, hemisphere: "N", originEastingM: 500000, originNorthingM: 5000000 } });
  hq.requestHigherHqSupport(h, { type: "higher_fire_salvo", assetId: FIXTURE_FIRE, target: { x: 1200, y: 1500 }, leadTimeTurns: 0, turn: 1 });
  const mk = (id, side, x, y) => ({ id, side, position: { x, y }, soldiers: Array.from({ length: 8 }, (_, i) => createSoldier({ side, id: id + "_" + i, seed: i + 1 })), suppression: 0, morale: 100 });
  const units = [mk("rf_1", "rf", 1210, 1490), mk("rf_hidden", "rf", 1250, 1520), mk("zsu_1", "zsu", 1230, 1500), mk("rf_far", "rf", 5000, 5000)];
  const step = hq.stepHigherHqTurn(h, { turn: 2, enemyUnits: units.filter((u) => u.side === "rf") });
  return { h, units, step, state: { seed: 5, turn: 2, units, higherHqState: h, rng: { seed: 5 } } };
}
test("прямая заявка и применение залпа старшего начальника проверяют штат", () => {
  const catalog = JSON.parse(readFileSync(new URL("../data/orbat_catalog.json", import.meta.url), "utf8"));
  const frame = { zone: 56, hemisphere: "S", originEastingM: 330000, originNorthingM: 6250000 };
  const base = hqScenario();
  assert(base.step.fireSalvoImpacts.length === 1 && base.step.fireSalvoImpacts[0].assetId === FIXTURE_FIRE);
  for (const h of [
    hq.createHigherHqState({ side: "zsu", seed: 5, frame }),
    hq.createHigherHqState({ side: "zsu", seed: 5, frame, higherHqSupport: { zsu: { fire: [OFF_STRUCTURE], recon: [OFF_STRUCTURE] } } }),
  ]) {
    for (const type of ["higher_fire_salvo", "higher_recon"]) {
      const res = hq.requestHigherHqSupport(h, { type, assetId: OFF_STRUCTURE, target: { x: 100, y: 100 }, turn: 1 });
      assert(!res.ok && res.reasonCode === "not_in_structure", JSON.stringify(res));
      assert(res.reasonRu === catalog.higherHqSupport.refusalReasonsRu.notInStructure);
    }
    assert(h.higherHq.requests.length === 0);
  }

  const off = hqScenario();
  const before = JSON.stringify(off.state.units);
  const impact = { ...off.step.fireSalvoImpacts[0], assetId: OFF_STRUCTURE };
  const denied = api.applyHigherHqSalvos(off.state, { fireSalvoImpacts: [impact] }, null);
  assert(denied.applied.length === 0);
  assert(denied.refused.length === 1 && denied.refused[0].reasonCode === "not_in_structure");
  assert(denied.refused[0].reasonRu === catalog.higherHqSupport.refusalReasonsRu.notInStructure);
  assert(JSON.stringify(off.state.units) === before);

  const applied = api.applyHigherHqSalvos(base.state, base.step, null);
  assert(applied.applied.length === 1 && applied.applied[0].assetId === FIXTURE_FIRE);
});
test("залп получает точки разрывов, форма fireSalvoImpacts сохранена", () => {
  const { step } = hqScenario();
  const imp = step.fireSalvoImpacts[0];
  assert(Array.isArray(imp.rounds) && imp.rounds.length === imp.roundsFired);
  for (const k of ["turn", "requestId", "assetId", "impactCenter", "radiusM", "roundsFired", "cepM", "affectedUnits", "summaryRu"]) assert(k in imp, k);
});
test("applyHigherHqSalvos применяет попадания к Actual-подразделениям обеих сторон и сохраняет результат", () => {
  const { state, step, units, h } = hqScenario();
  const res = api.applyHigherHqSalvos(state, step, null);
  assert(res.applied.length === 1);
  const rf1 = units.find((u) => u.id === "rf_1");
  const z1 = units.find((u) => u.id === "zsu_1");
  const far = units.find((u) => u.id === "rf_far");
  assert(rf1.suppression > 0 && rf1.underArtilleryThisTurn === true, "противник поражён");
  assert(z1.suppression > 0, "свои под залпом учтены");
  assert(far.suppression === 0, "дальний не затронут");
  assert(state.higherHqImpacts.length === 1 && h.higherHq.impacts.length === 1, "результат сохранён");
  assert(api.applyHigherHqSalvos(state, step, null).applied.length === 0, "повторно не применяется");
  const json = JSON.parse(JSON.stringify(state));
  assert(json.higherHqImpacts.length === 1, "сохранение JSON");
});
test("отчёт стороне только по Known", () => {
  const { state, step } = hqScenario();
  state.intel = { contacts: { zsu: { rf_1: { contactId: "C-zsu-1", targetId: "rf_1", level: "identified", estimatedPosition: { x: 1210, y: 1490 } } }, rf: {} } };
  const res = api.applyHigherHqSalvos(state, step, null);
  const zrep = res.knownReports.zsu[0];
  const ids = zrep.units.map((u) => u.unitId);
  assert(ids.includes("zsu_1") && ids.includes("rf_1"), "свои и опознанный противник видны");
  assert(!ids.includes("rf_hidden"), "необнаруженный противник скрыт");
  assert(zrep.unknownAffectedCount === undefined, "счётчик скрытых поражений не раскрывается");
});
test("детерминизм применения залпа", () => {
  const a = hqScenario(); const b = hqScenario();
  api.applyHigherHqSalvos(a.state, a.step, null);
  api.applyHigherHqSalvos(b.state, b.step, null);
  assert(JSON.stringify(a.state) === JSON.stringify(b.state));
});

// ------------------------------------------------------------------ пропускная способность
suite("throughput");
test("batteryThroughput учитывает стволы, длительность хода и реакцию", () => {
  const s = game();
  const b = fs.getBattery(s.fireSupport, "zsu_bty_1");
  const planned = fs.batteryThroughput(b, { state: s.fireSupport, gameState: s, fireMode: "planned" });
  const unplanned = fs.batteryThroughput(b, { state: s.fireSupport, gameState: s, fireMode: "unplanned" });
  const p = params.assets.mortar_120;
  assert(planned.turnDurationMin === 10);
  assert(planned.roundsCapacity === Math.floor(p.tubes * p.sustainedRateRpmPerTube * (10 - p.reactionMin.planned)));
  assert(unplanned.roundsCapacity < planned.roundsCapacity, "неплановый дольше готовится");
});
test("legacy requestFireMission не ограничен пропускной способностью", () => {
  const s = game();
  let ok = 0;
  for (let i = 0; i < 12; i++) if (fs.requestFireMission(s.fireSupport, { side: "zsu", batteryId: "zsu_bty_1", target: at(300, 300) }, []).ok) ok++;
  assert(ok === 12, "все 12 заявок приняты, принято " + ok);
  assert(s.fireSupport.missions.every((m) => !m.throughputEnforced));
});
test("submitFireMission ограничивает число залпов пропускной способностью", () => {
  const s = game();
  const b = fs.getBattery(s.fireSupport, "zsu_bty_1");
  b.ammo.he = 500;
  const r1 = api.submitFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(300, 300), salvos: 60 });
  assert(r1.ok, r1.reason);
  const m = s.fireSupport.missions.find((x) => x.id === r1.missionIds[0]);
  assert(m.throughputEnforced === true);
  assert(m.salvos === 60, "последующие залпы многоходовой заявки не отбрасываются: " + m.salvos);
});
test("смена позиции по времени блокирует огонь до readyTurn", () => {
  const s = game();
  const d = fs.requestBatteryDisplacement(s, "zsu_bty_1", at(-200, -1600), { side: "zsu" });
  assert(d.ok && d.readyTurn > s.fireSupport.turn, "есть ход готовности");
  const b = fs.getBattery(s.fireSupport, "zsu_bty_1");
  const tp = fs.batteryThroughput(b, { state: s.fireSupport, gameState: s });
  assert(tp.status === "displacing");
  const list = api.listFireSupportBatteries(s, "zsu", at(300, 300));
  assert(list[0].displacing === true && list[0].busy === true);
});

// ------------------------------------------------------------------ API заявок
suite("fire mission api");
test("listFireSupportBatteries возвращает только батареи своей стороны и поля для HUD", () => {
  const s = game();
  const z = api.listFireSupportBatteries(s, "zsu", at(300, 300));
  assert(z.length === 1 && z[0].id === "zsu_bty_1");
  for (const k of ["id", "nameRu", "assetId", "rangeM", "reachable", "ammo", "busy", "reasonRu"]) assert(k in z[0], k);
  const r = api.listFireSupportBatteries(s, "rf");
  assert(r.length === 1 && r[0].id === "rf_bty_1");
});
test("previewFireMission: cepM, turnsToImpact, safety", () => {
  const s = game();
  const pv = api.previewFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(20, 20) });
  assert(typeof pv.cepM === "number" && pv.cepM > 0);
  assert(pv.turnsToImpact === 1, "turnsToImpact " + pv.turnsToImpact);
  const pa = api.previewFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(20, 20), fireMode: "adjusted" });
  assert(pa.turnsToImpact === 2, "пристрелка добавляет ход: " + pa.turnsToImpact);
  assert(pv.safety && typeof pv.safety.dangerClose === "boolean" && Array.isArray(pv.safety.units));
  assert(pv.safety.dangerClose === true && pv.safety.units.some((u) => u.id === "z1"), "своё подразделение рядом");
  const before = JSON.stringify(s);
  api.previewFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(20, 20) });
  assert(JSON.stringify(s) === before, "предпросмотр не меняет состояние");
});
test("чужая батарея отклоняется", () => {
  const s = game();
  const r = api.submitFireMission(s, { side: "zsu", batteryId: "rf_bty_1", target: at(300, 300) });
  assert(!r.ok);
});
test("NFA блокирует заявку", () => {
  const s = game();
  s.coaPlan = { graphics: [], fscmZones: [{ id: "nfa1", kind: "NFA", shape: "circle", center: at(300, 300), radiusM: 200, side: "both", active: true }] };
  const r = api.submitFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(300, 300) });
  assert(!r.ok && r.fscm && r.fscm.status === "blocked", JSON.stringify(r.reasons));
  assert(s.fireSupport.missions.length === 0);
});
test("RFA без согласования не создаёт заявку, с согласованием создаёт", () => {
  const s = game();
  s.coaPlan = { graphics: [], fscmZones: [{ id: "rfa1", kind: "RFA", shape: "circle", center: at(300, 300), radiusM: 200, side: "both", active: true }] };
  const r = api.submitFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(300, 300) });
  assert(!r.ok && r.fscm.requiresClearance, JSON.stringify(r.reasons));
  const r2 = api.submitFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(300, 300), clearance: { approved: true } });
  assert(r2.ok, r2.reason);
});
test("RFL распознаётся в coa_fscm", () => {
  assert(fscm.normalizeFscmKind("RFL") === "RFL");
  const z = fscm.createFscmZone({ id: "rfl1", kind: "RFL", points: [at(0, 200), at(600, 200)] });
  assert(z.shape === "polyline");
  const chk = fscm.checkFireSupportAgainstFscm(at(300, 300), [z], { side: "zsu" });
  assert(chk.matchedZones.some((m) => m.kind === "RFL"), "RFL учитывается");
});
test("TAI задаёт точку планового огня", () => {
  const s = game();
  s.coaPlan = { graphics: [{ id: "tai1", kind: "tai", shape: "circle", center: at(300, 300), radiusM: 150 }], fscmZones: [] };
  const pv = api.previewFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", taiId: "tai1" });
  assert(pv.ok, JSON.stringify(pv.reasons));
  assert(pv.plannedTarget && pv.plannedTarget.taiId === "tai1" && pv.fireMode === "planned");
  const r = api.submitFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", taiId: "tai1" });
  assert(r.ok && s.fireSupport.missions[0].taiId === "tai1" && s.fireSupport.missions[0].fireMode === "planned");
});
test("поля звена цепочки принимаются", () => {
  const s = game();
  const link = { type: "fire_support", target: at(300, 300), batteryId: "zsu_bty_1", ammoType: "smoke", fireMode: "planned", task: "suppress", taiId: null, zoneId: null };
  const r = api.submitFireMission(s, { side: "zsu", ...link });
  assert(r.ok, r.reason);
  assert(s.fireSupport.missions[0].ammoType === "smoke");
});

// ------------------------------------------------------------------ зоны
suite("fire zones");
const square = [at(250, 250), at(350, 250), at(350, 350), at(250, 350)];
test("planFireZone создаёт зону в state.fireZones и проверяет сторону батареи", () => {
  const s = game();
  const z = api.planFireZone(s, { side: "zsu", type: "zso", vertices: square, batteryIds: ["zsu_bty_1"] });
  assert(z.ok, z.reason);
  assert(s.fireZones.zones[z.zoneId]);
  const bad = api.planFireZone(s, { side: "zsu", type: "nzo", line: [at(250, 250), at(350, 250)], batteryIds: ["rf_bty_1"] });
  assert(!bad.ok);
});
test("зона с общим БК: снаряды списываются из battery.ammo, поражение по Actual", () => {
  const s = game();
  const z = api.planFireZone(s, { side: "zsu", type: "zso", vertices: square, batteryIds: ["zsu_bty_1"], triggerMode: "manual" });
  assert(z.ok, z.reason);
  assert(api.triggerFireZone(s, z.zoneId, { side: "zsu" }).ok);
  const before = fs.getBattery(s.fireSupport, "zsu_bty_1").ammo.he;
  const res = api.resolveFireZonesTurn(s, { turn: 1 });
  const fired = res.applied.reduce((a, x) => a + x.rounds, 0);
  assert(fired > 0, "зона стреляла");
  assert(fs.getBattery(s.fireSupport, "zsu_bty_1").ammo.he === before - fired, "БК списан");
  const r1 = s.units.find((u) => u.id === "r1");
  assert(r1.suppression > 0 && r1.underArtilleryThisTurn === true, "цель в зоне поражена");
  const json = JSON.parse(JSON.stringify(s));
  assert(json.fireZones.zones[z.zoneId], "зоны сохраняются в JSON");
});
test("enemy_entry срабатывает только по Known", () => {
  const s = game();
  const z = api.planFireZone(s, { side: "zsu", type: "nzo", vertices: square, batteryIds: ["zsu_bty_1"], triggerMode: "enemy_entry" });
  assert(z.ok, z.reason);
  s.intel = { contacts: { zsu: {}, rf: {} } };
  let res = api.resolveFireZonesTurn(s, { turn: 1 });
  assert(res.applied.length === 0 && s.fireZones.zones[z.zoneId].status === "armed", "без контакта в разведке не стреляет, хотя r1 фактически в зоне");
  s.intel.contacts.zsu.r1 = { contactId: "C-zsu-1", targetId: "r1", targetSide: "rf", level: "identified", estimatedPosition: at(300, 300) };
  res = api.resolveFireZonesTurn(s, { turn: 2 });
  assert(res.applied.length > 0, "по опознанному контакту стреляет");
});
test("TOT срабатывает в заданный ход при ходе 10 мин", () => {
  const s = game();
  const z = api.planFireZone(s, { side: "zsu", type: "zso", vertices: square, batteryIds: ["zsu_bty_1"], triggerMode: "tot", totTurn: 3 });
  assert(z.ok, z.reason);
  assert(api.resolveFireZonesTurn(s, { turn: 2 }).applied.length === 0);
  assert(api.resolveFireZonesTurn(s, { turn: 3 }).applied.length > 0);
});
test("cancelFireZone отменяет зону", () => {
  const s = game();
  const z = api.planFireZone(s, { side: "zsu", type: "pzo", vertices: square, batteryIds: ["zsu_bty_1"] });
  assert(api.cancelFireZone(s, z.zoneId, { side: "zsu" }).ok);
  assert(api.resolveFireZonesTurn(s, { turn: 1 }).applied.length === 0);
});
test("зоны детерминированы", () => {
  const run = () => {
    const s = game(9);
    const z = api.planFireZone(s, { side: "zsu", type: "zso", vertices: square, batteryIds: ["zsu_bty_1"] });
    api.triggerFireZone(s, z.zoneId, {});
    api.resolveFireZonesTurn(s, { turn: 1 });
    return JSON.stringify(s);
  };
  assert(run() === run());
});

// ------------------------------------------------------------------ ИИ
suite("AI fire support");
test("без view артиллерия не вызывается", () => {
  const s = game();
  const p = planAiFireSupport(s, "rf", {});
  assert(p.requests.length === 0 && p.skipped[0].reason === "no_view");
});
test("ИИ выбирает цель только из переданной разведкартины и свою батарею", () => {
  const s = game();
  const empty = planAiFireSupport(s, "rf", { view: { detectedEnemies: [] } });
  assert(empty.requests.length === 0, "скрытые подразделения z1 не цель");
  const view = { detectedEnemies: [{ contactId: "C-rf-1", id: "C-rf-1", contactLevel: "identified", position: at(0, 0), uncertaintyRadiusM: 30 }] };
  const p = planAiFireSupport(s, "rf", { view });
  assert(p.requests.length === 1 && p.requests[0].batteryId === "rf_bty_1");
  const a = applyAiFireSupport(s, p);
  assert(a.applied.length === 1, JSON.stringify(a));
  assert(s.fireSupport.missions[0].side === "rf");
});
test("ИИ ЗСУ работает так же (независимость от стороны)", () => {
  const s = game();
  const view = { detectedEnemies: [{ contactId: "C-zsu-1", contactLevel: "identified", unitId: "r1", position: at(300, 300), uncertaintyRadiusM: 30 }] };
  const p = planAiFireSupport(s, "zsu", { view });
  assert(p.requests.length === 1 && p.requests[0].batteryId === "zsu_bty_1");
});
test("план ИИ детерминирован", () => {
  const view = { detectedEnemies: [{ contactId: "C-rf-1", contactLevel: "detected", position: at(0, 0), uncertaintyRadiusM: 60 }] };
  assert(JSON.stringify(planAiFireSupport(game(), "rf", { view })) === JSON.stringify(planAiFireSupport(game(), "rf", { view })));
});

// ------------------------------------------------------------------ регрессии ревью
suite("regressions");

test("линейная и TAI-зона остаются в зоне UTM 36", () => {
  const s = game();
  const line = api.planFireZone(s, { side: "zsu", type: "nzo", line: [at(250, 300), at(350, 300)], batteryIds: ["zsu_bty_1"] });
  assert(line.ok, line.reason);
  const zl = s.fireZones.zones[line.zoneId];
  assert(s.fireZones.frame && s.fireZones.frame.zone === 36, "frame зон " + JSON.stringify(s.fireZones.frame));
  assert(String(zl.centroid.mgrs || "").startsWith("36U"), "центроид линии " + zl.centroid.mgrs);
  s.istarUi = { zones: [{ id: "tai_hud", kind: "TAI", centerMgrs: at(300, 300), radiusM: 120, side: "zsu" }] };
  const tai = api.planFireZone(s, { side: "zsu", type: "zso", taiId: "tai_hud", batteryIds: ["zsu_bty_1"] });
  assert(tai.ok, tai.reason);
  const zt = s.fireZones.zones[tai.zoneId];
  assert(String(zt.centroid.mgrs || "").startsWith("36U"), "центроид TAI " + zt.centroid.mgrs);
  s.coaPlan = { side: "zsu", graphics: [], fscmZones: [{ id: "nfa_line", kind: "NFA", shape: "circle", center: at(300, 300), radiusM: 180, side: "both", active: true }] };
  const blocked = api.planFireZone(s, { side: "zsu", type: "nzo", line: [at(250, 300), at(350, 300)], batteryIds: ["zsu_bty_1"] });
  assert(!blocked.ok, "NFA на линии должна блокировать");
});

test("enemy_entry по геоконтакту своей стороны в линейной зоне", () => {
  const s = game();
  const z = api.planFireZone(s, { side: "zsu", type: "nzo", line: [at(220, 300), at(380, 300)], depthM: 120, batteryIds: ["zsu_bty_1"], triggerMode: "enemy_entry" });
  assert(z.ok, z.reason);
  s.intel = { contacts: { zsu: { r1: { contactId: "C-zsu-1", targetId: "r1", level: "identified", estimatedPosition: at(300, 300) } }, rf: {} } };
  const res = api.resolveFireZonesTurn(s, { turn: 1 });
  assert(res.applied.length > 0, "геоконтакт в линейной зоне запускает огонь");
});

test("TAI из istarUi только своей стороны, полигон — центроид", () => {
  const s = game();
  s.istarUi = { zones: [
    { id: "tai_own", kind: "TAI", centerMgrs: at(300, 300), radiusM: 100, side: "zsu" },
    { id: "tai_enemy", kind: "TAI", centerMgrs: at(300, 300), radiusM: 100, side: "rf" },
    { id: "tai_poly", kind: "TAI", side: "zsu", vertices: [at(200, 200), at(400, 200), at(400, 400), at(200, 400)] },
  ] };
  const own = api.findTai(s, "tai_own", "zsu");
  assert(own && own.center, "свой TAI найден");
  assert(api.findTai(s, "tai_enemy", "zsu") === null, "чужой TAI не используется");
  const poly = api.findTai(s, "tai_poly", "zsu");
  assert(poly && poly.center, "полигональный TAI");
  const c = fs.toGrid(s.fireSupport, poly.center);
  const a = fs.toGrid(s.fireSupport, at(300, 300));
  assert(Math.hypot(c.e - a.e, c.n - a.n) < 5, "центр полигона, а не первая вершина");
  const pv = api.previewFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", taiId: "tai_own" });
  assert(pv.ok && pv.fireMode === "planned", JSON.stringify(pv.reasons));
});

test("RFL без friendlySide не блокирует цель в стороне от рубежа; NFA игрока не связывает противника", () => {
  const s = game();
  s.playerSide = "zsu";
  s.coaPlan = { side: "zsu", graphics: [], fscmZones: [
    { id: "rfl_hud", kind: "RFL", shape: "polyline", points: [at(-400, 800), at(800, 800)], side: "both", friendlySide: null, active: true, toleranceM: 25 },
    { id: "nfa_player", kind: "NFA", shape: "circle", center: at(0, 0), radiusM: 250, side: "both", active: true },
  ] };
  const far = api.previewFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(300, 300), fireMode: "planned" });
  assert(far.ok, "RFL далеко от цели не требует согласования: " + JSON.stringify(far.reasons));
  const enemy = api.previewFireMission(s, { side: "rf", batteryId: "rf_bty_1", target: at(0, 0), fireMode: "planned" });
  assert(enemy.fscm && enemy.fscm.status !== "blocked", "NFA игрока не запрещает огонь противника: " + JSON.stringify(enemy.fscm));
  const own = api.previewFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(0, 0), fireMode: "planned" });
  assert(!own.ok && own.fscm && own.fscm.status === "blocked", "NFA игрока действует для игрока");
});

test("новая точечная цель по умолчанию unplanned", () => {
  const s = game();
  const pv = api.previewFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(300, 300) });
  assert(pv.fireMode === "unplanned", pv.fireMode);
  const ex = api.previewFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(300, 300), fireMode: "planned" });
  assert(ex.fireMode === "planned");
});

test("пропускная способность считается на ходу стрельбы и не режет залпы", () => {
  const s = game();
  s.turnDurationMin = 10;
  const b = fs.getBattery(s.fireSupport, "zsu_bty_1");
  b.ammo.he = 400;
  const a = api.submitFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(300, 300), salvos: 8, fireMode: "planned" });
  assert(a.ok, a.reason);
  const m = s.fireSupport.missions.find((x) => x.id === a.missionIds[0]);
  assert(m.salvos === 8, "залпы сохранены " + m.salvos);
  assert(s.fireSupport.turnDurationMin === 10, "длительность хода сохранена");
  const pv = api.previewFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(320, 280), salvos: 2, fireMode: "planned" });
  assert(pv.firstSalvoTurn === m.firstSalvoTurn + pv.postponedTurns || pv.postponedTurns >= 0);
  assert(pv.turnsToImpact === pv.firstSalvoTurn - s.fireSupport.turn, "предпросмотр согласован с ходом первого залпа");
});

test("ПЗО сохраняет все двухточечные рубежи", () => {
  const s = game();
  const z = api.planFireZone(s, {
    side: "zsu", type: "pzo", batteryIds: ["zsu_bty_1"], depthM: 80,
    lines: [[at(200, 200), at(400, 200)], [at(200, 320), at(400, 320)], [at(200, 440), at(400, 440)]],
  });
  assert(z.ok, z.reason);
  const zone = s.fireZones.zones[z.zoneId];
  assert(Array.isArray(zone.lines) && zone.lines.length === 3, "рубежей " + (zone.lines && zone.lines.length));
});

test("зоны не принимают дым как осколочное поражение", () => {
  const s = game();
  const z = api.planFireZone(s, { side: "zsu", type: "zso", vertices: square, batteryIds: ["zsu_bty_1"], ammoType: "smoke" });
  assert(!z.ok, "дым для зоны отклонён");
});

test("предпросмотр открытия зоны заполняет cepM и safety", () => {
  const s = game();
  const z = api.planFireZone(s, { side: "zsu", type: "zso", vertices: square, batteryIds: ["zsu_bty_1"] });
  assert(z.ok, z.reason);
  const pv = api.previewFireMission(s, { side: "zsu", zoneId: z.zoneId });
  assert(typeof pv.cepM === "number" && pv.cepM > 0, "cepM " + pv.cepM);
  assert(pv.safety && typeof pv.safety.dangerClose === "boolean" && Array.isArray(pv.safety.units));
});

test("ИИ не стреляет по обнаруженному контакту без доктрины и отвергает чужую картину", () => {
  const s = game();
  const detected = { detectedEnemies: [{ contactId: "C-rf-1", contactLevel: "detected", position: at(0, 0), uncertaintyRadiusM: 60 }] };
  const p = planAiFireSupport(s, "rf", { view: detected });
  assert(p.requests.length === 0, "по умолчанию обнаруженный контакт не цель");
  const foreign = planAiFireSupport(s, "rf", { view: { side: "zsu", detectedEnemies: [{ contactId: "C", contactLevel: "identified", position: at(0, 0), uncertaintyRadiusM: 20 }] } });
  assert(foreign.requests.length === 0 && foreign.skipped[0].reason === "view_side_mismatch");
  assert(params.ai.fireOnDetectedUnidentified === false);
});

test("техника распознаётся по vehicleType и vehicles", () => {
  const seen = [];
  const units = [
    { id: "v1", side: "rf", position: at(300, 300), vehicleType: "btr80", soldiers: [] },
    { id: "v2", side: "rf", position: at(305, 300), vehicles: [{ id: "x" }], soldiers: [] },
  ];
  const g = fs.toGrid({ frame: null }, at(300, 300));
  fs.applyIndirectFireImpacts(units, [{ easting: g.e, northing: g.n, roundIndex: 0 }], { ammoType: "he", fragRadiusM: 40 }, createRng(1), {
    gridState: { frame: null },
    onVehicleImpact: (u) => { seen.push(u.id); return null; },
  });
  assert(seen.includes("v1") && seen.includes("v2"), "техника передана: " + seen.join(","));
});



suite("last review fixes");

test("отчёт по событиям advanceFireSupportTurn определяет сторону стрельбы", () => {
  const s = game();
  const own = api.submitFireMission(s, { side: "zsu", batteryId: "zsu_bty_1", target: at(300, 300), fireMode: "planned", salvos: 1 });
  const enemy = api.submitFireMission(s, { side: "rf", batteryId: "rf_bty_1", target: at(80, 40), fireMode: "planned", salvos: 1 });
  assert(own.ok && enemy.ok, (own.reason || "") + (enemy.reason || ""));
  const events = [];
  for (let i = 0; i < 3; i++) events.push(...fs.advanceFireSupportTurn(s.fireSupport, s.units, {}).events);
  const salvos = events.filter((e) => e.type === "salvo");
  assert(salvos.length >= 2, "есть залпы обеих сторон: " + events.map((e) => e.type).join(","));
  assert(salvos.every((e) => e.side === undefined), "события залпа без side");
  const zsu = api.getFireSupportKnownReport(s, "zsu", events);
  const rf = api.getFireSupportKnownReport(s, "rf", events);
  const ownId = own.missionIds[0];
  const enemyId = enemy.missionIds[0];
  assert(zsu.some((e) => e.missionId === ownId && Array.isArray(e.impacts)), "свой залп и его разрывы видны ЗСУ");
  assert(!zsu.some((e) => e.missionId === enemyId || e.zoneId === enemyId), "id заявки противника не раскрыт ЗСУ");
  assert(rf.some((e) => e.missionId === enemyId && Array.isArray(e.impacts)), "свой залп виден rf");
  assert(!rf.some((e) => e.missionId === ownId), "id заявки ЗСУ не раскрыт rf");
  const leaked = zsu.filter((e) => e.type === "salvo" && e.missionId !== ownId);
  assert(leaked.every((e) => e.missionId === undefined && e.impacts === undefined), "чужой залп без идентификаторов и разрывов");
});

test("profileId пехоты не делает подразделение техникой", () => {
  const seen = [];
  const units = [
    { id: "inf", side: "rf", position: at(300, 300), profileId: "soldier", soldiers: [] },
    { id: "inf2", side: "rf", position: at(302, 300), profileId: "infantry", soldiers: [] },
  ];
  const g = fs.toGrid({ frame: null }, at(300, 300));
  fs.applyIndirectFireImpacts(units, [{ easting: g.e, northing: g.n, roundIndex: 0 }], { ammoType: "he", fragRadiusM: 40 }, createRng(1), {
    gridState: { frame: null },
    onVehicleImpact: (u) => { seen.push(u.id); return null; },
  });
  assert(seen.length === 0, "пехота не техника: " + seen.join(","));
});

test("повторное разрешение зон за тот же ход ничего не делает", () => {
  const s = game();
  const z = api.planFireZone(s, { side: "zsu", type: "zso", vertices: square, batteryIds: ["zsu_bty_1"], triggerMode: "manual" });
  assert(z.ok, z.reason);
  api.triggerFireZone(s, z.zoneId, { side: "zsu" });
  const first = api.resolveFireZonesTurn(s, { turn: 1 });
  assert(first.applied.length > 0, "первый вызов стреляет");
  const ammo = fs.getBattery(s.fireSupport, "zsu_bty_1").ammo.he;
  const second = api.resolveFireZonesTurn(s, { turn: 1 });
  assert(second.skipped === true && second.applied.length === 0, "повтор — пустой");
  assert(fs.getBattery(s.fireSupport, "zsu_bty_1").ammo.he === ammo, "БК не списан повторно");
});

test("manualTriggers не открывает зону другой стороны", () => {
  const s = game();
  const rfSquare = [at(-80, -80), at(80, -80), at(80, 80), at(-80, 80)];
  const rfZone = api.planFireZone(s, { side: "rf", type: "zso", vertices: rfSquare, batteryIds: ["rf_bty_1"], triggerMode: "manual" });
  assert(rfZone.ok, rfZone.reason);
  const zsuZone = api.planFireZone(s, { side: "zsu", type: "zso", vertices: [at(1400, 1400), at(1600, 1400), at(1600, 1600), at(1400, 1600)], batteryIds: ["zsu_bty_1"], triggerMode: "manual" });
  assert(zsuZone.ok, zsuZone.reason);
  api.resolveFireZonesTurn(s, { turn: 1, manualTriggers: [rfZone.zoneId] });
  assert(s.fireZones.zones[rfZone.zoneId].status !== "cancelled", "статус зоны rf восстановлен");
  const rfFired = (s.fireZones.appliedLog || []).some((a) => a.zoneId === rfZone.zoneId);
  assert(rfFired, "ручной пуск своей зоны стороны rf срабатывает");
});

test("повторный applyHigherHqSalvos не стирает сохранённые отчёты", () => {
  const { state, step } = hqScenario();
  const first = api.applyHigherHqSalvos(state, step, null);
  assert(first.applied.length === 1);
  const before = JSON.stringify(state.higherHqKnownReports);
  assert(state.higherHqKnownReports.zsu.length + state.higherHqKnownReports.rf.length > 0);
  api.applyHigherHqSalvos(state, step, null);
  assert(JSON.stringify(state.higherHqKnownReports) === before, "пустой повтор не стирает отчёты");
  assert(JSON.stringify(state.higherHqState.higherHq.knownReports) === before);
});


suite("follow-up fire support 2");

test("отказ зоны как danger close возвращает doctrine.requiresConfirmation", () => {
  const s = game();
  const near = [at(-40, -40), at(40, -40), at(40, 40), at(-40, 40)];
  const z = api.planFireZone(s, { side: "zsu", type: "zso", vertices: near, batteryIds: ["zsu_bty_1"] });
  assert(z.ok, z.reason);
  assert(Array.isArray(z.proximityWarnings) && z.proximityWarnings.some((w) => w && w.code === "danger_close_warning"), JSON.stringify(z.proximityWarnings));
  assert(z.needsConfirmation === true, JSON.stringify(z.needsConfirmation));
  const again = api.planFireZone(s, { side: "zsu", type: "zso", vertices: near, batteryIds: ["zsu_bty_1"], dangerCloseApproved: true });
  assert(again.ok, again.reason);
});

test("зоны считают пропускную способность по разрешаемому ходу", () => {
  const s = game();
  const fsTurn = s.fireSupport.turn;
  const z = api.planFireZone(s, { side: "zsu", type: "zso", vertices: square, batteryIds: ["zsu_bty_1"], triggerMode: "manual", durationTurns: 5 });
  assert(z.ok, z.reason);
  assert(api.triggerFireZone(s, z.zoneId, { side: "zsu" }).ok);
  const fired = [];
  for (const turn of [1, 2, 3]) {
    const res = api.resolveFireZonesTurn(s, { turn });
    const rounds = res.applied.reduce((a, x) => a + x.rounds, 0);
    fired.push(rounds);
    const b = fs.getBattery(s.fireSupport, "zsu_bty_1");
    if (rounds > 0) assert(b.throughput && b.throughput.turn === turn, "bucket.turn " + (b.throughput && b.throughput.turn) + " ожидался " + turn);
  }
  assert(fired[0] > 0 && fired[1] > 0 && fired[2] > 0, "зона продолжает стрелять: " + fired.join(","));
  assert(s.fireSupport.turn === fsTurn, "fs.turn не менялся");
});


test("отказ зоны возвращает и FSCM с согласованием, и доктрину с подтверждением", () => {
  const s = game();
  s.coaPlan = { side: "zsu", graphics: [], fscmZones: [{ id: "rfa_far", kind: "RFA", shape: "circle", center: at(500, 500), radiusM: 80, side: "both", active: true }] };
  const verts = [at(10, 10), at(500, 500), at(500, 10)];
  const z = api.planFireZone(s, { side: "zsu", type: "zso", vertices: verts, batteryIds: ["zsu_bty_1"] });
  assert(!z.ok, "зона отклонена");
  assert(z.fscm && z.fscm.requiresClearance === true, "FSCM требует согласования: " + JSON.stringify(z.fscm));
  assert(z.doctrine && z.doctrine.requiresConfirmation === true, "доктрина требует подтверждения: " + JSON.stringify(z.doctrine));
  const danger = z.reasons.filter((r) => String(r).includes("безопасного удаления"));
  assert(danger.length <= 1, "одно сообщение об опасной близости: " + JSON.stringify(z.reasons));
});

const sum = summarize();
for (const x of sum.results) console.log((x.ok ? "PASS " : "FAIL ") + x.suite + " :: " + x.name + (x.ok ? "" : "\n  " + x.error));
console.log("Итого: " + sum.passed + "/" + sum.total);
process.exit(sum.failed ? 1 : 0);
