// tests/medmodel_universal.test.mjs — универсальность медицинских модулей MEDMODEL:
// нет привязки к району (опорная точка, зона UTM), тыл этапов эвакуации — по Known стороны.
// Запуск: node tests/medmodel_universal.test.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { suite, test, assert, assertEqual, summarize } from "./harness.mjs";
import * as C from "../src/casevac_shuttle.js";
import * as VC from "../src/vehicle_casevac.js";
import { latLonToUtm } from "../src/mgrs.js";
import { getSoilLiteAtLatLon } from "../src/theater_soil_map.js";
import { createRng } from "../src/rng.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function soldier(id, severity, gh = 0) {
  return { id, goldenHourElapsedMin: gh, combatCapable: false,
    statuses: { woundLevel: severity, wounds: [{ id: id + "_w1", severity }], casualtyStatus: "wounded_" + severity } };
}

function utm(lat, lon, dE = 0, dN = 0) {
  const u = latLonToUtm(lat, lon);
  return { eastingM: u.eastingM + dE, northingM: u.northingM + dN, zone: u.zone, hemisphere: u.hemisphere };
}

/** Челнок: стабпункт в base, точка погрузки в 2 км восточнее; возвращает число ходов до доставки и зоны. */
function shuttleRun(base, opts = {}) {
  const pick = { ...base, eastingM: base.eastingM + 2000 };
  const sp = C.createStabilizationPoint({ id: "stab1", side: "zsu", pos: base, capacity: 30 });
  const v = C.createMedevacVehicle({ id: "med1", side: "zsu", pos: base, homeStabPointId: "stab1", mobilityClass: "wheeled" });
  const unit = { id: "sq1", side: "zsu", soldiers: [soldier("s1", "severe"), soldier("s2", "moderate")] };
  const state = C.createCasevacShuttleState({ stabPoints: [sp], vehicles: [v], units: [unit] });
  const req = C.requestCasevac(state, { unitId: "sq1", soldierIds: ["s1", "s2"], pickupPos: pick, requestedTurn: 1, side: "zsu" });
  assert(req.ok, "заявка принята: " + JSON.stringify(req.reason));
  let deliveredTurn = null;
  for (let t = 1; t <= 40 && deliveredTurn === null; t++) {
    C.stepCasevacShuttleTurn(state, { rng: createRng(11), turnNumber: t, ...opts });
    if (state.delivered.length >= 2) deliveredTurn = t;
  }
  return { deliveredTurn, state, zone: base.zone, hemisphere: base.hemisphere };
}

suite("Другая зона UTM и южное полушарие");
test("челнок доставляет раненых в зоне 33N", () => {
  const base = utm(52.52, 13.405);
  assertEqual(base.zone, 33, "зона");
  const r = shuttleRun(base, { weather: "dry" });
  assert(r.deliveredTurn !== null, "доставка состоялась");
  assertEqual(r.state.vehicles[0].pos.zone ?? base.zone, 33, "машина остаётся в зоне 33");
});
test("челнок доставляет раненых в южном полушарии (34S)", () => {
  const base = utm(-33.9, 18.4);
  assertEqual(base.hemisphere, "S", "полушарие");
  const r = shuttleRun(base, { weather: "dry" });
  assert(r.deliveredTurn !== null, "доставка состоялась");
});
test("vehicle_casevac: этапы в зоне 33N и 34S, расстояния считаются", () => {
  for (const [lat, lon, zone, hemi] of [[52.52, 13.405, 33, "N"], [-33.9, 18.4, 34, "S"]]) {
    const p0 = utm(lat, lon);
    const veh = { id: "bmp1", side: "zsu", position: p0, vehicle: { type: "bmp2", category: "ifv" }, vehicleLost: true,
      soldiers: [ { id: "d1", billetId: "driver_mechanic", alive: true, mounted: true, inVehicle: true, combatCapable: false,
        statuses: { woundLevel: "severe", wounds: [{ id: "w", severity: "severe" }], casualtyStatus: "wounded_severe" } } ] };
    const state = { turn: 1, playerSide: "zsu", units: [veh], logisticsBySide: { zsu: { side: "zsu", carriers: [], nodes: [] } } };
    VC.ensureVehicleCasevacState(state);
    const res = VC.collectVehicleCasualties(state, veh, { turnNumber: 1 });
    const vc = state.vehicleCasevac;
    assert(vc && Array.isArray(vc.casualties), "состояние цепочки создано " + JSON.stringify(res).slice(0, 120));
    for (const c of vc.casualties) {
      const pp = c.points?.platoon;
      if (pp && pp.zone !== undefined) { assertEqual(pp.zone, zone, "зона точки сбора"); assertEqual(pp.hemisphere, hemi, "полушарие точки сбора"); }
    }
    VC.stepVehicleCasevacTurn(state, { turnMinutes: 5, turnNumber: 1, rng: createRng(3) });
  }
});

suite("Грунт: геопривязка района операции для локальных метров");
const localV = (mobilityClass) => ({ mobilityClass, maxSpeedKmh: 40, hp: 100, maxHp: 100, damaged: false, suppressed: false, pos: { x: 500, y: 500 } });
test("с геопривязкой AO грунт берётся из места AO (юг Африки ≠ нейтральный)", () => {
  const origin = { lat: -33.9, lon: 18.4 };
  assert(getSoilLiteAtLatLon(origin.lat, origin.lon).soilClass !== "gray_forest_loam", "контрольная точка с другим грунтом");
  const geo = C.effectiveVehicleSpeedKmh(localV("wheeled"), { weather: "mud", terrain: { georef: { origin } } });
  const neutral = C.effectiveVehicleSpeedKmh(localV("wheeled"), { weather: "mud" });
  assert(Math.abs(geo.soilFactor - neutral.soilFactor) > 1e-6, "грунт AO отличается от нейтрального: " + geo.soilFactor + " vs " + neutral.soilFactor);
  const direct = C.effectiveVehicleSpeedKmh({ ...localV("wheeled"), pos: utm(origin.lat, origin.lon, 500, 500) }, { weather: "mud" });
  assert(Math.abs(geo.soilFactor - direct.soilFactor) < 1e-9, "локальные метры через геопривязку = та же точка в UTM");
});
test("разница колёсная/гусеничная в грязи сохраняется при геопривязке AO", () => {
  for (const origin of [{ lat: -33.9, lon: 18.4 }, { lat: 52.52, lon: 13.405 }, { lat: 48.28, lon: 37.18 }]) {
    const terrain = { georef: { origin } };
    const w = C.effectiveVehicleSpeedKmh(localV("wheeled"), { weather: "mud", terrain });
    const t = C.effectiveVehicleSpeedKmh(localV("tracked"), { weather: "mud", terrain });
    assert(t.kmh > w.kmh, "гусеничная быстрее в грязи " + JSON.stringify(origin) + ": " + t.kmh + " vs " + w.kmh);
  }
});
test("геопривязка через bbox района операции (юго-западный угол = 0,0)", () => {
  const a = C.effectiveVehicleSpeedKmh(localV("wheeled"), { weather: "mud", terrain: { bbox: { latMin: -33.9, lonMin: 18.4, latMax: -33.8, lonMax: 18.5 } } });
  const b = C.effectiveVehicleSpeedKmh(localV("wheeled"), { weather: "mud", terrain: { georef: { origin: { lat: -33.9, lon: 18.4 } } } });
  assert(Math.abs(a.soilFactor - b.soilFactor) < 1e-9, "bbox и origin дают одно");
});
test("без геопривязки — нейтральный грунт из данных, без места", () => {
  const med = JSON.parse(fs.readFileSync(path.join(ROOT, "data/medical_gear.json"), "utf8"));
  const ns = med.casevac.neutralSoil;
  for (const cls of ["wheeled", "tracked"]) {
    const r = C.effectiveVehicleSpeedKmh(localV(cls), { weather: "mud" });
    const expect = C.effectiveVehicleSpeedKmh(localV(cls), { weather: "mud", terrain: { soilAt: () => ({ soilClass: ns.soilClass, trafficability: ns.trafficability }) } });
    assert(Math.abs(r.soilFactor - expect.soilFactor) < 1e-12, cls + ": нейтральный грунт из данных");
  }
  const w = C.effectiveVehicleSpeedKmh(localV("wheeled"), { weather: "mud" });
  const t = C.effectiveVehicleSpeedKmh(localV("tracked"), { weather: "mud" });
  assert(t.kmh > w.kmh, "нейтральный грунт сохраняет разницу гусениц и колёс");
  assertEqual(C.resolveAoGeoreference(null), null, "нет привязки → null");
  assertEqual(C.resolveAoGeoreference({ season: "dry" }), null, "нет привязки → null");
  assert(!("CASEVAC_REFERENCE_LATLON" in C), "опорная точка района удалена");
});

suite("Тыл этапов эвакуации — только по Known стороны");
const from = { x: 0, y: 0 };
function rearState(extra = {}) {
  return { turn: 3, playerSide: "zsu", units: [], ...extra };
}
function dirOf(state, side = "zsu") { return VC.resolveRearDirection(state, side, from); }
function angDiff(d, dx, dy) { return Math.abs(d.dx - dx) + Math.abs(d.dy - dy); }

test("скрытый необнаруженный противник где угодно не меняет тыл", () => {
  const own = [{ id: "a1", side: "zsu", position: { x: 0, y: -1000 } }];
  const axis = [{ x: -5000, y: 0 }, { x: 5000, y: 0 }];
  const base = rearState({ units: own, initialUnits: own, contactAxis: axis });
  const d0 = dirOf(base);
  for (const ep of [{ x: 0, y: 2000 }, { x: 3000, y: -4000 }, { x: -2000, y: 500 }]) {
    const st = rearState({ units: [...own, { id: "e1", side: "rf", position: ep }], initialUnits: own, contactAxis: axis,
      intel: { contacts: { zsu: {} } } });
    const d = dirOf(st);
    assert(d0 && d && angDiff(d, d0.dx, d0.dy) < 1e-9, "тыл не изменился от скрытого противника " + JSON.stringify(ep));
    assert(d.source !== "known_contacts", "источник не контакты");
  }
});
test("когда тот же противник стал известным контактом, тыл следует за ним", () => {
  const mk = (ep) => rearState({ units: [{ id: "e1", side: "rf", position: ep }],
    intel: { contacts: { zsu: { c1: { contactId: "c1", level: "detected", estimatedPosition: ep, expired: false } } } } });
  const north = dirOf(mk({ x: 0, y: 3000 }));
  assert(north && north.source === "known_contacts", "источник — известные контакты");
  assert(north.dy < -0.99, "контакт на севере → тыл на юг: " + JSON.stringify(north));
  const east = dirOf(mk({ x: 3000, y: 0 }));
  assert(east.dx < -0.99, "контакт на востоке → тыл на запад: " + JSON.stringify(east));
  const south = dirOf(mk({ x: 0, y: -3000 }));
  assert(south.dy > 0.99, "контакт на юге → тыл на север");
});
test("без контактов тыл — от собственной оси и стороны развёртывания", () => {
  const axis = [{ x: -5000, y: 0 }, { x: 5000, y: 0 }];
  const left = dirOf(rearState({ contactAxis: axis, setup: { sides: { zsu: { deploySide: "left" }, rf: { deploySide: "right" } } } }));
  const right = dirOf(rearState({ contactAxis: axis, setup: { sides: { zsu: { deploySide: "right" }, rf: { deploySide: "left" } } } }));
  assert(left && right, "направление определено");
  assertEqual(left.source, "deployment_side");
  assert(left.dy > 0.99 && right.dy < -0.99, "стороны развёртывания дают противоположный тыл: " + JSON.stringify([left, right]));
  const dep = dirOf(rearState({ contactAxis: axis, initialUnits: [{ id: "a1", side: "zsu", position: { x: 100, y: -1500 } }] }));
  assert(dep && dep.source === "own_deployment_geometry" && dep.dy < -0.99, "по своим позициям развёртывания: " + JSON.stringify(dep));
  const rb = dirOf(rearState({ sideTasks: { zsu: { area: { rearBearingDeg: 45 } } } }));
  assert(rb && rb.source === "own_rear_bearing" && Math.abs(rb.dx - Math.SQRT1_2) < 1e-9, "заданный тыльный азимут");
});
test("без контактов и без своей геометрии нет «юг для игрока / север для противника»", () => {
  assertEqual(dirOf(rearState(), "zsu"), null, "игрок без данных");
  assertEqual(dirOf(rearState(), "rf"), null, "противник без данных");
});
test("тыл в UTM южного полушария по известному контакту", () => {
  const p = utm(-33.9, 18.4);
  const c = { ...p, northingM: p.northingM + 2000 };
  const st = rearState({ intel: { contacts: { zsu: { c1: { level: "identified", estimatedPosition: c } } } } });
  const d = VC.resolveRearDirection(st, "zsu", { ...p, frame: "utm" });
  assert(d && d.dy < -0.99, "тыл на юг от контакта севернее: " + JSON.stringify(d));
});

suite("Статическая проверка логики MEDMODEL");
test("нет Гостомеля/Часова Яра/опорных координат/фиксированной зоны в логике", () => {
  const files = ["src/tccc_timeline.js", "src/tccc_turn_bridge.js", "src/casevac_shuttle.js", "src/vehicle_casevac.js",
    "src/evac_task_executor.js", "ui/mgrs_casevac_overlay.js"];
  const bad = [/hostomel/i, /гостом/i, /chasiv/i, /часов\s*яр/i, /CASEVAC_REFERENCE_LATLON/, /50\.626/, /30\.102/, /zone:\s*36\b/, /\b36U/];
  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT, f), "utf8");
    for (const re of bad) assert(!re.test(src), f + " содержит " + re);
    assert(!/Math\.random\(/.test(src), f + " Math.random");
  }
});

const sum = summarize();
for (const r of sum.results) console.log((r.ok ? "PASS " : "FAIL ") + r.name + (r.ok ? "" : "\n  " + r.error));
console.log(sum.passed + "/" + sum.total + " passed");
process.exit(sum.failed ? 1 : 0);

