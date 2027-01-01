// Универсальное полушарие: без явного N/S — широта или сетка боя, иначе ошибка.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";

const fixture = { datasets: null, coverCalls: 0 };
globalThis.__hemisphereTestFixture = fixture;

registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (url.endsWith("/src/local_terrain_data.js")) {
      let s = String(result.source);
      s = s.replace("export function localTerrainDatasetsForBbox(bbox) {", "function originalLocalTerrainDatasetsForBbox(bbox) {");
      s += "\nexport function localTerrainDatasetsForBbox(bbox) {\n  const f = globalThis.__hemisphereTestFixture;\n  return f?.datasets ?? originalLocalTerrainDatasetsForBbox(bbox);\n}\n";
      return { ...result, source: s };
    }
    if (url.endsWith("/src/terrain_dem.js")) {
      let s = String(result.source);
      s = s.replace("export function coverAt(pos, env = null, engineeringState = null) {", "function originalCoverAt(pos, env = null, engineeringState = null) {");
      s = s.replace("export function toAoGrid(pos, frame = null) {", "function originalToAoGrid(pos, frame = null) {");
      s += "\nexport function toAoGrid(pos, frame = null) {\n  const f = globalThis.__hemisphereTestFixture;\n  if (f?.conversions) f.conversions.push({ pos, frame: frame ? { zone: frame.zone, hemisphere: frame.hemisphere } : null });\n  return originalToAoGrid(pos, frame);\n}\n";
      s += "\nexport function coverAt(pos, env = null, engineeringState = null) {\n  const f = globalThis.__hemisphereTestFixture;\n  if (f?.datasets && !env) { f.coverCalls += 1; return { coverType: \"forest\" }; }\n  return originalCoverAt(pos, env, engineeringState);\n}\n";
      return { ...result, source: s };
    }
    return result;
  },
});

const BF = await import("../src/battle_grid_frame.js");
const { latLonToUtm } = await import("../src/mgrs.js");
const { setActiveAoGridFrame, createAoGridFrame } = await import("../src/terrain_dem.js");
const O = await import("../src/tactical_overlays.js");
const CF = await import("../src/concentrated_fire.js");
const COMMS = await import("../src/comms_ew.js");
const ISTAR = await import("../src/istar_tasks.js");
const HQ = await import("../src/higher_hq_reserves.js");

let passed = 0, failed = 0;
function test(name, fn) {
  setActiveAoGridFrame(null);
  fixture.datasets = null;
  fixture.coverCalls = 0;
  try {
    fn();
    passed += 1;
    console.log("  PASS  " + name);
  } catch (e) {
    failed += 1;
    console.log("  FAIL  " + name + " -> " + (e?.stack ?? e));
  } finally {
    setActiveAoGridFrame(null);
    fixture.datasets = null;
  }
}

const areas = [
  { lat: 52.52, lon: 13.405, zone: 33, hemisphere: "N" },
  { lat: -33.8688, lon: 151.2093, zone: 56, hemisphere: "S" },
];
const russian = /[А-Яа-яЁё]/;

test("явные N и S сохраняются", () => {
  for (const h of ["N", "S"]) {
    assert.equal(BF.battleHemisphere({ zone: 33, hemisphere: h }), h);
    assert.deepEqual(BF.plainBattleFrame({ zone: 33, hemisphere: h }), { kind: "utm", zone: 33, hemisphere: h });
  }
});

test("не заданное полушарие определяется по широте или сетке боя", () => {
  for (const a of areas) {
    setActiveAoGridFrame(null);
    assert.equal(BF.battleHemisphere({ zone: a.zone, lat: a.lat }), a.hemisphere);
    assert.equal(BF.plainBattleFrame({ zone: a.zone, centerLat: a.lat }).hemisphere, a.hemisphere);
    assert.equal(BF.asBattleFrame({ zone: a.zone, centerLat: a.lat }).hemisphere, a.hemisphere);
    const frame = { zone: a.zone, hemisphere: a.hemisphere };
    assert.equal(BF.battleHemisphere({ zone: a.zone }, frame), a.hemisphere);
    setActiveAoGridFrame(frame);
    assert.equal(BF.battleHemisphere({ zone: a.zone }), a.hemisphere);
    assert.equal(BF.plainBattleFrame({ zone: a.zone }).hemisphere, a.hemisphere);
  }
});

test("без полушария, широты и сетки — русская ошибка, а не N", () => {
  for (const f of [{ zone: 56 }, { zone: 33, hemisphere: undefined }, { zone: 33, hemisphere: null }]) {
    assert.equal(BF.asBattleFrame(f), null);
    assert.throws(() => BF.plainBattleFrame(f), (e) => e instanceof Error && russian.test(e.message));
    assert.throws(() => BF.battleHemisphere(f), (e) => e instanceof Error && russian.test(e.message));
    assert.throws(() => BF.resolveBattleFrame({ opts: { frame: f } }), russian);
    BF.withBattleFrame({ fixed: f }, () => {
      assert.throws(() => CF.normalizeCoordinate({ x: 500000, y: 6200000 }), russian);
      assert.throws(() => COMMS.toMetricPosition({ x: 500000, y: 6200000 }), russian);
      assert.throws(() => ISTAR.worldPos({ eastingM: 500000, northingM: 6200000, zone: f.zone }), russian);
      assert.throws(() => HQ.normalizePoint({ x: 10, y: 10 }), russian);
      assert.throws(() => O.inspectMapPoint({ x: 500000, y: 6200000 }, {}), russian);
    });
  }
  for (const h of ["", "n", "s", "north", "X", 0]) {
    assert.throws(() => BF.battleHemisphere({ zone: 33, hemisphere: h }, { hemisphere: "S" }), russian);
    assert.equal(BF.asBattleFrame({ zone: 33, hemisphere: h }), null);
  }
});

test("модули сохраняют южное полушарие сетки", () => {
  const a = areas[1];
  const frame = { zone: a.zone, centerLat: a.lat, centerLon: a.lon };
  const u = latLonToUtm(a.lat, a.lon);
  BF.withBattleFrame({ opts: [{ frame }] }, () => {
    assert.equal(CF.normalizeCoordinate({ x: u.eastingM, y: u.northingM }).hemisphere, "S");
    assert.equal(COMMS.toMetricPosition({ x: u.eastingM, y: u.northingM }).hemisphere, "S");
    assert.equal(ISTAR.worldPos({ eastingM: u.eastingM, northingM: u.northingM, zone: a.zone }).utm.hemisphere, "S");
  });
});

function datasetFor(a, grid = { zone: a.zone }, withZone = true) {
  const u = latLonToUtm(a.lat, a.lon);
  return {
    id: "fixture_area",
    grid,
    extent: { latMin: a.lat - 0.05, latMax: a.lat + 0.05, lonMin: a.lon - 0.05, lonMax: a.lon + 0.05 },
    zones: withZone ? [{
      id: "fixture_forest", kind: "forest",
      polygon: [[-300, -300], [300, -300], [300, 300], [-300, 300]]
        .map(([de, dn]) => ({ eastingM: u.eastingM + de, northingM: u.northingM + dn })),
    }] : [],
  };
}

test("наложение: зоны набора определяются в другой зоне и при переходе между зонами", () => {
  for (const a of areas) {
    const u = latLonToUtm(a.lat, a.lon);
    fixture.datasets = [datasetFor(a)];
    const same = O.inspectMapPoint({ x: u.eastingM, y: u.northingM }, { frame: { zone: a.zone, hemisphere: a.hemisphere } });
    assert.equal(same.landCover.source, "terrain_zone", JSON.stringify(same.landCover));
    assert.equal(same.landCover.zoneId, "fixture_forest");

    const other = latLonToUtm(a.lat, a.lon, { zone: a.zone + 1 });
    const converted = O.inspectMapPoint({ x: other.eastingM, y: other.northingM }, { frame: { zone: a.zone + 1, hemisphere: a.hemisphere } });
    assert.equal(converted.landCover.zoneId, "fixture_forest", JSON.stringify(converted.landCover));

    const outside = O.inspectMapPoint({ x: u.eastingM + 1000, y: u.northingM }, { frame: { zone: a.zone, hemisphere: a.hemisphere } });
    assert.notEqual(outside.landCover.zoneId, "fixture_forest");
  }
});

test("наложение: южный набор без полушария не считается северным", () => {
  const a = areas[1];
  const u = latLonToUtm(a.lat, a.lon);
  fixture.datasets = [datasetFor(a)];
  fixture.conversions = [];
  try {
    O.inspectMapPoint({ x: u.eastingM, y: u.northingM }, { frame: { zone: a.zone, hemisphere: "S" } });
    assert.equal(fixture.conversions.filter((c) => c.pos && c.pos.zone === a.zone).length, 0);

    fixture.conversions = [];
    O.inspectMapPoint({ x: u.eastingM, y: u.northingM }, { frame: { zone: a.zone, hemisphere: "N" } });
    const vertices = fixture.conversions.filter((c) => c.pos && c.pos.zone === a.zone);
    assert.equal(vertices.length, 4);
    assert.ok(vertices.every((c) => c.pos.hemisphere === "S" && c.frame.hemisphere === "N"));
  } finally {
    delete fixture.conversions;
  }

  fixture.datasets = [datasetFor(a, { zone: a.zone, hemisphere: "invalid" })];
  assert.throws(() => O.inspectMapPoint({ x: u.eastingM, y: u.northingM }, { frame: { zone: a.zone, hemisphere: "S" } }), russian);
});

test("наложение: покрытие DEM берётся только при совпадении зоны и полушария набора", () => {
  for (const a of areas) {
    const u = latLonToUtm(a.lat, a.lon);
    fixture.datasets = [datasetFor(a, { zone: a.zone }, false)];
    fixture.coverCalls = 0;
    const hit = O.inspectMapPoint({ x: u.eastingM, y: u.northingM }, { frame: { zone: a.zone, hemisphere: a.hemisphere } });
    assert.equal(fixture.coverCalls, 1);
    assert.equal(hit.landCover.source, "terrain_cover");
    assert.equal(hit.landCover.type, "forest");

    const opposite = a.hemisphere === "S" ? "N" : "S";
    fixture.coverCalls = 0;
    O.inspectMapPoint({ x: u.eastingM, y: u.northingM }, { frame: { zone: a.zone, hemisphere: opposite } });
    assert.equal(fixture.coverCalls, 0);

    const other = latLonToUtm(a.lat, a.lon, { zone: a.zone + 1 });
    O.inspectMapPoint({ x: other.eastingM, y: other.northingM }, { frame: { zone: a.zone + 1, hemisphere: a.hemisphere } });
    assert.equal(fixture.coverCalls, 0);

    const explicit = createAoGridFrame({ lat: a.lat, lon: a.lon });
    fixture.datasets = [datasetFor(a, { zone: a.zone, hemisphere: a.hemisphere }, false)];
    O.inspectMapPoint({ x: u.eastingM, y: u.northingM }, { frame: explicit });
    assert.equal(fixture.coverCalls, 1);
  }
});

test("в боевых модулях нет подстановки северного полушария по умолчанию", () => {
  const modules = ["concentrated_fire", "fire_mission_api", "fire_support", "sensor_fusion", "istar_tasks", "comms_ew",
    "higher_hq_reserves", "tactical_overlays", "doctrine_roe_wra", "captured_radio", "battle_assets", "smoke_registry",
    "coa_fscm", "battle_grid_frame", "ai_commander"];
  for (const m of modules) {
    const lines = readFileSync(new URL("../src/" + m + ".js", import.meta.url), "utf8").split("\n");
    lines.forEach((line, i) => {
      const fallback = /(?:\?\?|\|\|)\s*["']N["']/.test(line);
      const ternary = /===\s*["']S["']\s*\?\s*["']S["']\s*:\s*["']N["']/.test(line);
      const reverse = /===\s*["']N["']\s*\?\s*["']N["']/.test(line);
      assert.ok(!fallback && !ternary && !reverse, m + ".js:" + (i + 1) + " " + line.trim());
    });
  }
});

delete globalThis.__hemisphereTestFixture;
console.log("[universal_hemisphere_frago] Итого: " + passed + "/" + (passed + failed) + " пройдено, " + failed + " провалено");
if (failed) process.exitCode = 1;
