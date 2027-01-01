// tests/medmodel_hemisphere.test.mjs — полушарие координат MEDMODEL не подставляется по умолчанию.
// Запуск: node tests/medmodel_hemisphere.test.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { suite, test, assert, assertEqual, summarize } from "./harness.mjs";
import * as C from "../src/casevac_shuttle.js";
import * as VC from "../src/vehicle_casevac.js";
import { latLonToUtm, utmToMgrs, setActiveFrameHemisphere } from "../src/mgrs.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
setActiveFrameHemisphere(null);
const south = latLonToUtm(-33.9, 18.4);
const north = latLonToUtm(52.52, 13.405);
const bare = (u) => ({ zone: u.zone, eastingM: u.eastingM, northingM: u.northingM });
const vcState = (extra = {}) => ({ turn: 1, playerSide: "zsu", units: [], ...extra });

function vcPoint(point, extra = {}) {
  const st = vcState(extra);
  const res = VC.setVehicleCasevacPoints(st, "zsu", { company: point });
  assert(res.ok !== false, "пункт задан: " + JSON.stringify(res));
  return st.vehicleCasevac.points.zsu.company;
}

function throwsRu(fn, label) {
  let err = null;
  try { fn(); } catch (e) { err = e; }
  assert(err instanceof Error, label + ": ожидалась ошибка");
  assert(/Не удалось определить полушарие для координат/.test(err.message), label + ": " + err.message);
}

suite("Полушарие координат MEDMODEL");
test("явное S сохраняется", () => {
  const p = { ...bare(south), hemisphere: "S" };
  assertEqual(C.normalizeShuttlePosition(p).hemisphere, "S");
  assertEqual(C.normalizeShuttlePosition({ utm: p }).hemisphere, "S");
  assertEqual(C.normalizeShuttlePosition(p, null, { unit: { hemisphere: "N" }, ao: { hemisphere: "N" } }).hemisphere, "S");
  assertEqual(C.resolveAoGeoreference({ georef: p }).hemisphere, "S");
  assertEqual(vcPoint({ frame: "utm", ...p }, { scene: { hemisphere: "N" } }).hemisphere, "S");
});

test("южная точка без полушария определяется по широте, поясу и MGRS", () => {
  const mgrs = utmToMgrs(south, 1);
  for (const extra of [{ lat: -33.9 }, { band: south.band }, { mgrs }]) {
    const p = { ...bare(south), ...extra };
    assertEqual(C.normalizeShuttlePosition(p).hemisphere, "S", JSON.stringify(extra));
    assertEqual(C.resolveAoGeoreference({ georef: p }).hemisphere, "S", "геопривязка " + JSON.stringify(extra));
    assertEqual(vcPoint({ frame: "utm", ...p }).hemisphere, "S", "vehicle_casevac " + JSON.stringify(extra));
  }
  assertEqual(C.normalizeShuttlePosition({ utm: bare(south), lat: -33.9 }).hemisphere, "S", "широта внешней обёртки");
  assertEqual(C.createStabilizationPoint({ id: "s", pos: bare(south), mgrs }).pos.utm.hemisphere, "S", "MGRS владельца");
  assertEqual(C.resolveAoGeoreference({ georef: { lat: -33.9, lon: 18.4 } }).hemisphere, "S");
  assertEqual(C.resolveAoGeoreference({ georef: { mgrs } }).hemisphere, "S");
});

test("южная точка без полушария определяется по владельцу или сетке AO", () => {
  const p = bare(south);
  assertEqual(C.normalizeShuttlePosition(p, null, { unit: { position: { lat: -33.9, lon: 18.4 } }, ao: { hemisphere: "N" } }).hemisphere, "S", "владелец раньше AO");
  assertEqual(C.normalizeShuttlePosition({ ...p, lat: -33.9 }, null, { unit: { hemisphere: "N" } }).hemisphere, "S", "точка раньше владельца");
  for (const ao of [
    { aoGridFrame: { zone: south.zone, hemisphere: "S" } },
    { georef: { lat: -33.9, lon: 18.4 } },
    { scene: { bounds: { minLat: -34, maxLat: -33.8, minLon: 18.3, maxLon: 18.5 } } },
  ]) {
    assertEqual(C.normalizeShuttlePosition(p, null, { ao }).hemisphere, "S", JSON.stringify(ao));
  }
  assertEqual(C.resolveAoGeoreference({ georef: { origin: p, hemisphere: "S" } }).hemisphere, "S");
  assertEqual(C.resolveAoGeoreference({ georef: p, bbox: { latMin: -34, latMax: -33.8, lonMin: 18.3, lonMax: 18.5 } }).hemisphere, "S");
  assertEqual(vcPoint({ frame: "utm", ...p }, { aoGridFrame: { zone: south.zone, hemisphere: "S" } }).hemisphere, "S");
  const veh = { id: "bmp1", side: "zsu", position: { frame: "utm", ...p }, hemisphere: "S",
    vehicle: { type: "bmp2", category: "ifv" }, vehicleLost: true,
    soldiers: [{ id: "d1", billetId: "driver_mechanic", alive: true, mounted: true, inVehicle: true, combatCapable: false,
      statuses: { woundLevel: "severe", wounds: [{ id: "w", severity: "severe" }], casualtyStatus: "wounded_severe" } }] };
  const st = vcState({ units: [veh] });
  VC.collectVehicleCasualties(st, veh, { turnNumber: 1 });
  assert(st.vehicleCasevac.casualties.length > 0, "раненый собран");
  assertEqual(st.vehicleCasevac.casualties[0].points.platoon.hemisphere, "S", "владелец машины");
});

test("неопределимое полушарие вызывает ошибку на русском", () => {
  const p = bare(south);
  throwsRu(() => C.normalizeShuttlePosition(p), "челнок");
  throwsRu(() => C.normalizeShuttlePosition({ utm: p }), "вложенный UTM");
  for (const bad of [undefined, null, "", "X", "s", "n"]) {
    throwsRu(() => C.normalizeShuttlePosition({ ...p, hemisphere: bad }), "челнок " + String(bad));
    throwsRu(() => C.resolveAoGeoreference({ georef: { ...p, hemisphere: bad } }), "геопривязка " + String(bad));
    throwsRu(() => vcPoint({ frame: "utm", ...p, hemisphere: bad }), "vehicle_casevac " + String(bad));
  }
  throwsRu(() => C.effectiveVehicleSpeedKmh({ mobilityClass: "wheeled", hp: 100, maxHp: 100, pos: p }), "скорость");
});

test("северное полушарие работает", () => {
  const p = { ...bare(north), hemisphere: "N" };
  assertEqual(C.normalizeShuttlePosition(p).hemisphere, "N");
  assertEqual(C.normalizeShuttlePosition({ ...bare(north), lat: 52.52 }).hemisphere, "N");
  assertEqual(C.normalizeShuttlePosition({ ...bare(north), band: north.band }).hemisphere, "N");
  assertEqual(C.normalizeShuttlePosition(utmToMgrs(north, 1)).hemisphere, "N");
  assertEqual(C.resolveAoGeoreference({ georef: p }).hemisphere, "N");
  assertEqual(vcPoint({ frame: "utm", ...p }).hemisphere, "N");
  assertEqual(vcPoint({ frame: "utm", ...bare(north) }, { scene: { hemisphere: "N" } }).hemisphere, "N");
  const sp = C.createStabilizationPoint({ id: "n", pos: p });
  assert(sp.pos.lat > 0, "стабпункт в северном полушарии");
});

test("в модулях MEDMODEL нет подстановки N по умолчанию", () => {
  const files = ["src/tccc_timeline.js", "src/tccc_turn_bridge.js", "src/casevac_shuttle.js", "src/vehicle_casevac.js",
    "src/evac_task_executor.js", "ui/mgrs_casevac_overlay.js"];
  for (const f of files) {
    const code = fs.readFileSync(path.join(ROOT, f), "utf8").split("\n");
    code.forEach((l, i) => {
      if (/^\s*(\/\/|\*)/.test(l)) return;
      assert(!/(\?\?|\|\|)\s*["']N["']/.test(l), f + ":" + (i + 1) + " " + l.trim());
      assert(!/hemisph\w*[^\n]*===\s*["']S["']\s*\?\s*["']S["']\s*:\s*["']N["']/i.test(l), f + ":" + (i + 1) + " " + l.trim());
    });
  }
});

const sum = summarize();
for (const r of sum.results) console.log((r.ok ? "PASS " : "FAIL ") + r.name + (r.ok ? "" : "\n  " + r.error));
console.log(sum.passed + "/" + sum.total + " passed");
process.exit(sum.failed ? 1 : 0);
