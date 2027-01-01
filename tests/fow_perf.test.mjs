// tests/fow_perf.test.mjs — Проверка кэширования LOS в FOW, оптимизации clone и точности src/mgrs.js.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  evaluateDetection,
  stepIntelForSide,
  updateFogOfWar,
  createIntelState,
  buildIntelViewForSide,
} from "../src/fow_istar.js";
import { createLocalDatasetTerrainEnv } from "../src/terrain_dem.js";
import { clearLosCache, getLosCacheStats, computeLineOfSight } from "../src/physical_los.js";
import {
  latLonToUtm,
  utmToLatLon,
  mgrsToUtm,
  toUtm,
  clearMgrsCaches,
  getMgrsCacheStats,
} from "../src/mgrs.js";

const P36_A = { zone: 36, hemisphere: "N", eastingM: 301100, northingM: 5608500 };
const P36_B = { zone: 36, hemisphere: "N", eastingM: 301700, northingM: 5608900 };
const P37_A = { zone: 37, hemisphere: "N", eastingM: 379800, northingM: 5345000 };
const P37_B = { zone: 37, hemisphere: "N", eastingM: 380400, northingM: 5345300 };

test("1. fow_istar: terrainBetween, помеченный elevationAt и sampleStepM попадают в losCache", () => {
  clearLosCache();
  const env = createLocalDatasetTerrainEnv("hostomel");
  const obs = { id: "o1", side: "zsu", position: P36_A, optics: ["binoculars"] };
  const tgt = { id: "t1", side: "rf", position: P36_B };

  // Прямой помеченный elevationAt должен попадать в losCache
  const r1 = evaluateDetection(obs, tgt, { elevationAt: env.elevationAt, sampleStepM: 20 });
  const s1 = getLosCacheStats().size;
  assert.equal(s1, 1, "первый вызов с помеченным elevationAt должен заполнить losCache");
  const r2 = evaluateDetection(obs, tgt, { elevationAt: env.elevationAt, sampleStepM: 20 });
  assert.equal(getLosCacheStats().size, s1, "повторный вызов должен попасть в кэш без роста размера");
  assert.equal(JSON.stringify(r1), JSON.stringify(r2));

  // По умолчанию используется исходный elevationAt; здания OSM учитываются только через явный terrainBetween
  const ignored = evaluateDetection(obs, tgt, { losTerrain: env.losTerrain, elevationAt: env.elevationAt, losSampleStepM: 20 });
  assert.deepStrictEqual(ignored, r1);
  const r3 = evaluateDetection(obs, tgt, { terrainBetween: env.losTerrain, losSampleStepM: 20 });
  assert.equal(getLosCacheStats().size, 2, "terrainBetween (dem:) не должен конфликтовать с raw elevationAt (demraw:)");
  const r4 = evaluateDetection(obs, tgt, { terrainBetween: env.losTerrain, sampleStepM: 20 });
  assert.equal(getLosCacheStats().size, 2, "terrainBetween с тем же losTerrain должен попасть в ту же запись кэша");
  assert.equal(JSON.stringify(r3), JSON.stringify(r4));

  // В зоне 37U (Покровск) raw elevationAt и reprojected losTerrain не смешиваются в кэше
  const obs37 = { id: "o37", side: "zsu", position: P37_A, optics: ["binoculars"] };
  const tgt37 = { id: "t37", side: "rf", position: P37_B };
  const raw37 = evaluateDetection(obs37, tgt37, { elevationAt: env.elevationAt, sampleStepM: 20 });
  const rep37 = evaluateDetection(obs37, tgt37, { terrainBetween: env.losTerrain, sampleStepM: 20 });
  assert.equal(getLosCacheStats().size, 4, "записи demraw: и dem: в зоне 37U изолированы");
  assert.equal(typeof raw37.hasLOS, "boolean");
  assert.equal(typeof rep37.hasLOS, "boolean");
});

test("2. fow_istar: отсечение заведомо вне дальности в stepIntelForSide не меняет контакты (включая GMTI и освещение)", () => {
  const env = createLocalDatasetTerrainEnv("hostomel");
  const nearZ = { id: "z_near", side: "zsu", position: P36_A };
  const farR = { id: "r_far", side: "rf", position: { zone: 36, hemisphere: "N", eastingM: 308000, northingM: 5608500 } };
  const nearR = { id: "r_near", side: "rf", position: P36_B };

  const intel = createIntelState({ seed: 7 });
  const res = stepIntelForSide(intel, "zsu", [nearZ, nearR, farR], 1, {
    elevationAt: env.elevationAt,
    sampleStepM: 20,
    light: "day",
    weather: "clear",
  });
  const obsIds = res.observations.map((o) => o.targetId);
  assert.ok(obsIds.includes("r_near"), "ближняя цель должна быть обнаружена");
  assert.ok(!obsIds.includes("r_far"), "цель на 6.9 км вне дальности невооружённого глаза не должна быть обнаружена");

  // Прямой evaluateDetection на дальней цели тоже даёт level=none
  const evFar = evaluateDetection(nearZ, farR, { elevationAt: env.elevationAt, sampleStepM: 20, light: "day", weather: "clear" });
  assert.equal(evFar.level, "none");

  // Проекция стороны (использует оптимизированный clone) должна совпадать с JSON-клоном
  const view = buildIntelViewForSide({ intel, units: [nearZ, nearR, farR], turn: 1 }, "zsu", { turn: 1 });
  assert.equal(view.ownUnits.length, 1);
  assert.equal(view.contacts.length, 1);
  assert.equal(JSON.stringify(view), JSON.stringify(JSON.parse(JSON.stringify(view))));
});

test("3. mgrs: оптимизированные utmToLatLon, latLonToUtm, mgrsToUtm и toUtm детерминированы и изолированы от мутаций", () => {
  clearMgrsCaches();
  const ll1 = utmToLatLon(37, "N", 379800.25, 5345000.75);
  const ll2 = utmToLatLon(37, "N", 379800.25, 5345000.75);
  assert.deepEqual(ll1, ll2);
  ll1.lat = -999;
  const ll3 = utmToLatLon(37, "N", 379800.25, 5345000.75);
  assert.equal(ll3.lat, ll2.lat, "мутация возвращённого {lat, lon} не портит кэш");

  const u1 = latLonToUtm(ll2.lat, ll2.lon, { zone: 37 });
  const u2 = latLonToUtm(ll2.lat, ll2.lon, { zone: 37 });
  assert.deepEqual(u1, u2);
  u1.eastingM = 0;
  assert.equal(latLonToUtm(ll2.lat, ll2.lon, { zone: 37 }).eastingM, u2.eastingM);

  const m1 = mgrsToUtm("37UCP7980045000");
  assert.equal(getMgrsCacheStats().mgrsToUtm, 1);
  m1.eastingM = 0;
  const m2 = mgrsToUtm("37UCP7980045000");
  assert.notEqual(m2.eastingM, 0, "мутация результата mgrsToUtm не портит кэш");

  const fastUtm = toUtm({ utm: { zone: 37, hemisphere: "N", eastingM: 379800, northingM: 5345000 } });
  assert.deepEqual(fastUtm, { zone: 37, hemisphere: "N", eastingM: 379800, northingM: 5345000 });
});

test("4. Гигиена: без Math.random, запрещённой аббревиатуры и DOM в изменённых модулях", () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const files = ["src/fow_istar.js", "src/mgrs.js", "src/physical_los.js", "tests/fow_perf.test.mjs"];
  const forbiddenAbbr = "\u0411\u0420\u041e";
  const abbrRe = new RegExp("\\b" + forbiddenAbbr + "\\b");
  for (const rel of files) {
    const txt = fs.readFileSync(path.join(root, rel), "utf8");
    assert.equal(txt.includes("Math." + "random("), false, rel + " без Math.random");
    assert.equal(abbrRe.test(txt), false, rel + " без запрещённой аббревиатуры");
    if (rel.startsWith("src/")) {
      assert.equal(/\b(document|window)\./.test(txt), false, rel + " без DOM");
    }
  }
});

test("5. fow_istar: здания OSM не меняют исходный рельеф FOW без явного terrainBetween", () => {
  const oPos = { zone: 36, hemisphere: "N", eastingM: 302000, northingM: 5606500 };
  const tPos = { zone: 36, hemisphere: "N", eastingM: 302400, northingM: 5606500 };
  const polygon = [
    { x: 302180, y: 5606485 }, { x: 302210, y: 5606485 },
    { x: 302210, y: 5606515 }, { x: 302180, y: 5606515 },
  ];
  const env = createLocalDatasetTerrainEnv("hostomel", { osmBuildings: [{ id: "b1", polygon, tags: { height: "18 m" } }] });
  const obs = { id: "o", side: "zsu", position: oPos, optics: ["binoculars"] };
  const tgt = { id: "t", side: "rf", position: tPos };
  clearLosCache();
  const original = evaluateDetection(obs, tgt, { elevationAt: (e, n) => env.elevationAt(e, n) });
  const cached = evaluateDetection(obs, tgt, { elevationAt: env.elevationAt, losTerrain: env.losTerrain });
  const explicit = evaluateDetection(obs, tgt, { terrainBetween: env.losTerrain, elevationAt: env.elevationAt });
  assert.equal(original.hasLOS, true);
  assert.deepStrictEqual(cached, original);
  assert.equal(explicit.hasLOS, false);
});

function cloneViaView(payload) {
  const intel = createIntelState();
  intel.zones.push({ id: "z1", kind: "NAI", side: "zsu", payload });
  return buildIntelViewForSide({ intel, units: [] }, "zsu").istarZones[0].payload;
}

test("6. fow_istar: clone сохраняет собственное свойство __proto__ как JSON.parse", () => {
  const payload = JSON.parse('{"__proto__":{"polluted":true,"nested":[1,2]},"items":[{"__proto__":{"x":3}},{"__proto__":null}]}');
  const expected = JSON.parse(JSON.stringify(payload));
  const actual = cloneViaView(payload);
  assert.deepStrictEqual(actual, expected);
  assert.deepStrictEqual(Object.keys(actual), Object.keys(expected));
  for (const [i, obj] of [actual, ...actual.items].entries()) {
    const ref = [expected, ...expected.items][i];
    assert.equal(Object.getPrototypeOf(obj), Object.prototype);
    assert.equal(Object.hasOwn(obj, "__proto__"), true);
    assert.deepStrictEqual(Object.getOwnPropertyDescriptor(obj, "__proto__"), Object.getOwnPropertyDescriptor(ref, "__proto__"));
    assert.equal(obj.polluted, undefined);
  }
  assert.notEqual(
    Object.getOwnPropertyDescriptor(actual, "__proto__").value,
    Object.getOwnPropertyDescriptor(payload, "__proto__").value,
  );
});

test("7. fow_istar: clone выбрасывает TypeError на циклах, но копирует общие ациклические ссылки", () => {
  const obj = { name: "цикл" };
  obj.self = obj;
  const arr = [];
  arr.push(arr);
  const indirect = { a: [] };
  indirect.a.push({ back: indirect });
  const protoCycle = {};
  Object.defineProperty(protoCycle, "__proto__", { value: protoCycle, writable: true, enumerable: true, configurable: true });
  for (const value of [obj, arr, indirect, protoCycle]) {
    assert.throws(() => JSON.stringify(value), TypeError);
    assert.throws(() => cloneViaView(value), TypeError);
  }

  const shared = { x: 1, date: new Date(0) };
  const payload = { left: shared, right: shared, list: [shared, shared] };
  const actual = cloneViaView(payload);
  assert.deepStrictEqual(actual, JSON.parse(JSON.stringify(payload)));
  assert.notEqual(actual.left, actual.right);
});
