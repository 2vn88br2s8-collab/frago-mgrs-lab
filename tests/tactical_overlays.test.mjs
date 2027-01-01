// Автономные тесты src/tactical_overlays.js (Блок 9: 9.1, 9.3, 9.5, 9.6 — ядро тактических слоёв).
import { readFileSync } from "node:fs";
import * as O from "../src/tactical_overlays.js";
import * as T from "../src/terrain_dem.js";
import * as E from "../src/environment_weather.js";
import { getSoilAtLatLon } from "../src/theater_soil_map.js";
import { suite, test, assert, assertEqual, assertNear, summarize } from "./harness.mjs";

const roundTrip = (o) => JSON.parse(JSON.stringify(o));
const stable = (o) => JSON.stringify(o);

// Синтетическая плоская местность: полоса леса высотой 18 м между x = 80 и x = 140.
const FLAT_FOREST = {
  elevationAt: () => 0,
  obstacleHeightAt: (x) => (x >= 80 && x <= 140 ? 18 : 0),
};

suite("Блок 9.1: LOS-заливка и гипсометрический слой");

test("LOS_TARGET_HEIGHT_PRESETS: пехота 1.7 м, техника 2.8 м, БпЛА 120 м", () => {
  const P = O.LOS_TARGET_HEIGHT_PRESETS;
  assertEqual(P.infantry.heightM, 1.7);
  assertEqual(P.vehicle.heightM, 2.8);
  assertEqual(P.uav.heightM, 120);
  for (const k of ["infantry", "vehicle", "uav"]) {
    assertEqual(P[k].id, k);
    assert(/[А-Яа-яЁё]/.test(P[k].labelRu), k + ": русская подпись");
  }
});

test("computeLosField: лес создаёт мёртвую зону за собой для пехоты и техники, БпЛА 120 м видит поверх", () => {
  const opts = { radiusM: 300, stepM: 25, ...FLAT_FOREST };
  const inf = O.computeLosField({ x: 0, y: 0 }, { ...opts, targetHeightPreset: "infantry" });
  const veh = O.computeLosField({ x: 0, y: 0 }, { ...opts, targetHeightPreset: "vehicle" });
  const uav = O.computeLosField({ x: 0, y: 0 }, { ...opts, targetHeightPreset: "uav" });
  assertEqual(inf.targetHeightM, 1.7);
  assertEqual(veh.targetHeightM, 2.8);
  assertEqual(uav.targetHeightM, 120);
  const behind = (f) => f.cells.filter((c) => c.x >= 200);
  assert(behind(inf).length > 0 && behind(inf).every((c) => !c.visible), "пехота: за лесом мёртвая зона");
  assert(behind(veh).every((c) => !c.visible), "техника: за лесом мёртвая зона");
  assert(behind(inf).every((c) => c.blockedBy === "skyline"), "причина — линия горизонта леса");
  assert(behind(uav).every((c) => c.visible), "БпЛА 120 м видит поверх леса");
  assert(inf.deadZoneCount > 0 && veh.deadZoneCount > 0);
  assertEqual(uav.deadZoneCount, 0);
  assert(uav.visiblePct > inf.visiblePct, "БпЛА видит больше");
  // перед лесом видно всем
  assert(inf.cells.filter((c) => c.x > 0 && c.x < 80).every((c) => c.visible), "перед лесом видно");
  for (const f of [inf, veh, uav]) {
    assertNear(f.visiblePct + f.deadZonePct, 100, 0.011, "visiblePct + deadZonePct = 100");
    assertEqual(f.visibleCount + f.deadZoneCount, f.totalCells);
    assertEqual(f.cells.length, f.totalCells);
    for (const c of f.cells) {
      for (const k of ["x", "y", "visible", "blockedBy", "distM"]) assert(k in c, "ячейка содержит " + k);
      assert(c.distM <= f.radiusM + 1e-6, "ячейка в радиусе");
      if (c.visible) assertEqual(c.blockedBy, null);
    }
  }
});

test("computeLosField: настраиваемая высота цели, рельеф как причина, форматы позиции", () => {
  const custom = O.computeLosField({ x: 0, y: 0 }, { radiusM: 300, stepM: 25, targetHeightPreset: "infantry", targetHeightM: 120, ...FLAT_FOREST });
  assertEqual(custom.targetHeightM, 120);
  assert(custom.cells.filter((c) => c.x >= 200).every((c) => c.visible), "цель 120 м видна поверх леса 18 м");
  // холм-рельеф без препятствий
  const hill = { elevationAt: (x) => (x >= 100 && x <= 130 ? 40 : 0), obstacleHeightAt: () => 0 };
  const hf = O.computeLosField({ x: 0, y: 0 }, { radiusM: 300, stepM: 25, ...hill });
  const hb = hf.cells.filter((c) => c.x >= 200);
  assert(hb.length > 0 && hb.every((c) => !c.visible && c.blockedBy === "terrain"), "холм перекрывает как рельеф");
  // реальный DEM Гостомеля + позиция MGRS / lat,lon / юнит
  const env = T.createLocalDatasetTerrainEnv("hostomel");
  const a = O.computeLosField("36UUB0129709498", { radiusM: 200, stepM: 50, terrainEnv: env });
  const b = O.computeLosField({ lat: a.observer.lat, lon: a.observer.lon }, { radiusM: 200, stepM: 50, terrainEnv: env });
  const c = O.computeLosField({ id: "u1", position: { x: a.observer.x, y: a.observer.y } }, { radiusM: 200, stepM: 50, terrainEnv: env });
  assertEqual(a.totalCells, b.totalCells);
  assertNear(a.observer.x, b.observer.x, 0.5);
  assertEqual(stable(a.cells.map((q) => q.visible)), stable(c.cells.map((q) => q.visible)));
  assert(/^36U/.test(a.observer.mgrs), "MGRS наблюдателя");
});

test("computeElevationColorGrid: низины и господствующие высоты различаются", () => {
  const g = O.computeElevationColorGrid({ centerX: 301300, centerY: 5609500, radiusM: 3000 }, { stepM: 250 });
  assert(g.maxElevM > g.minElevM, "есть перепад высот");
  assertEqual(g.bandCount, 8);
  assertEqual(g.bands.length, 8);
  assertEqual(g.cells.length, 25 * 25);
  const lo = g.cells.find((c) => c.elevationM === g.minElevM);
  const hi = g.cells.find((c) => c.elevationM === g.maxElevM);
  assert(lo && hi);
  assertEqual(lo.bandIndex, 0);
  assertEqual(hi.bandIndex, g.bandCount - 1);
  assert(lo.colorHex !== hi.colorHex, "разные цвета");
  for (const c of g.cells) {
    assert(c.norm01 >= 0 && c.norm01 <= 1, "norm01 в [0,1]");
    assert(c.bandIndex >= 0 && c.bandIndex < g.bandCount);
    assert(/^#[0-9a-f]{6}$/i.test(c.colorHex), "colorHex");
  }
  const b2 = O.computeElevationColorGrid({ minX: 0, maxX: 100, minY: 0, maxY: 100 }, { stepM: 50, bands: 4, elevationAt: (x, y) => x + y });
  assertEqual(b2.bandCount, 4);
  assertEqual(b2.cells.length, 9);
  assertEqual(b2.minElevM, 0);
  assertEqual(b2.maxElevM, 200);
});

suite("Блок 9.3: справка по точке карты");

test("inspectMapPoint: полный срез точки, грунт и локальная зона среды", () => {
  const fog = E.createEnvironmentZone({ id: "fog_rwy", shape: "circle", centerX: 301298, centerY: 5609499, radiusM: 400, preset: "river_fog" });
  // requirement change 2027-01-01: universal sandbox — explicit battle frame
  const state = { frame: { kind: "utm", zone: 36, hemisphere: "N" }, weather: { cloudProfileId: "clear", precipitation: "none" }, environmentZones: [fog] };
  const forest = O.inspectMapPoint({ x: 310774, y: 5609605 }, state);
  assert(/^36UUB\d{10}$/.test(forest.mgrs), "MGRS 1 м: " + forest.mgrs);
  assertNear(forest.obstacleHeightM, 18, 1e-6);
  assertNear(forest.skylineElevationM, forest.elevationM + forest.obstacleHeightM, 1e-6);
  assertEqual(forest.landCover.type, "forest");
  assert(/[А-Яа-яЁё]/.test(forest.landCover.labelRu));
  for (const k of ["mobilityMult", "coverFactor", "concealmentOptics", "concealmentThermal", "concealmentRadar"]) assert(k in forest.landCover, k);
  for (const m of ["tracked", "wheeled", "foot"]) assert(typeof forest.landCover.mobilityMult[m] === "number");
  const soilRef = getSoilAtLatLon(forest.lat, forest.lon);
  assertEqual(forest.soil.soilClass, soilRef.soilClass);
  assertEqual(forest.soil.soilClassRu, soilRef.soilClassRu);
  assert(forest.soil.trafficability && typeof forest.soil.trafficability === "object");
  assert(typeof forest.slopeDeg === "number" && forest.slopeDeg >= 0);
  assertEqual(forest.weather.cloudProfileId, "clear");
  assertEqual(forest.weather.activeZones.length, 0);

  const inFog = O.inspectMapPoint({ x: 301298, y: 5609499 }, state);
  assertEqual(inFog.weather.activeZones[0], "fog_rwy");
  assertEqual(inFog.weather.cloudProfileId, "moderate_fog", "локальная зона перекрывает базовую погоду");
  assertEqual(inFog.landCover.type, "open_field");

  const byMgrs = O.inspectMapPoint(forest.mgrs, state);
  assertNear(byMgrs.x, forest.x, 1.5);
  const byLatLon = O.inspectMapPoint({ lat: forest.lat, lon: forest.lon }, state);
  assertNear(byLatLon.y, forest.y, 1.5);
  const hangar = O.inspectMapPoint({ x: 301818, y: 5609379 }, state);
  assertEqual(hangar.landCover.type, "industrial");
  const custom = O.inspectMapPoint({ x: 0, y: 0 }, {}, { landCover: "marsh_wetland", elevationAt: () => 5, obstacleHeightAt: () => 1 });
  assertEqual(custom.landCover.type, "marsh_wetland");
  assertEqual(custom.skylineElevationM, 6);
});

suite("Блок 9.5: состав сил «горячие точки»");

// requirement change 2027-01-01: universal sandbox — explicit battle frame
const OOB_STATE = {
  frame: { kind: "utm", zone: 36, hemisphere: "N" },
  units: [
    { id: "f1", side: "blue", x: 301000, y: 5609000, name: "1-я рота" },
    { id: "f2", side: "blue", x: 303000, y: 5609000, name: "2-я рота" },
    { id: "f3", side: "blue", position: { x: 301200, y: 5609300 }, name: "3-й взвод" },
    { id: "e9", side: "red", x: 305000, y: 5609000 },
  ],
  intel: {
    contacts: [
      { id: "c1", x: 301300, y: 5609000, contactLevel: "identified", labelRu: "БМП противника" },
      { id: "c2", x: 305000, y: 5609000, contactLevel: "detected" },
      { id: "c3", x: 301100, y: 5609000, detected: false },
    ],
  },
};

function validCamera(ct) {
  return ct && typeof ct.x === "number" && typeof ct.y === "number" && typeof ct.mgrs === "string" && /^36U/.test(ct.mgrs);
}

test("buildOobHotspotView: разбиение на hotspots / friendlyIdle / unengagedEnemyContacts с cameraTarget", () => {
  const v = O.buildOobHotspotView(OOB_STATE);
  assertEqual(v.contactRadiusM, 700);
  assertEqual(v.hotspots.length, 1);
  const h = v.hotspots[0];
  assertEqual(stable(h.friendly.map((f) => f.id)), stable(["f1", "f3"]));
  assertEqual(stable(h.enemyContacts.map((c) => c.id)), stable(["c1"]));
  assertEqual(h.minDistanceM, 300);
  assert(validCamera(h.cameraTarget), "cameraTarget горячей точки");
  assertEqual(v.friendlyIdle.length, 1);
  assertEqual(v.friendlyIdle[0].id, "f2");
  assertEqual(v.unengagedEnemyContacts.length, 1);
  assertEqual(v.unengagedEnemyContacts[0].id, "c2");
  assertEqual(v.unengagedEnemyContacts[0].contactLevel, "detected");
  assert(/[А-Яа-яЁё]/.test(v.unengagedEnemyContacts[0].labelRu));
  for (const it of [...v.friendlyIdle, ...v.unengagedEnemyContacts, ...h.friendly, ...h.enemyContacts]) {
    assert(validCamera(it.cameraTarget), "cameraTarget элемента " + it.id);
  }
  assertEqual(v.summary.hotspotCount, 1);
  assertEqual(v.summary.friendlyIdleCount, 1);
  assertEqual(v.summary.unengagedEnemyCount, 1);

  const wide = O.buildOobHotspotView(OOB_STATE, { contactRadiusM: 2500 });
  assertEqual(wide.friendlyIdle.length, 0);
  assertEqual(wide.unengagedEnemyContacts.length, 0);
  assertEqual(wide.hotspots.length, 1);
  assertEqual(wide.hotspots[0].enemyContactCount, 2);

  const alt = O.buildOobHotspotView({ units: OOB_STATE.units, enemyContacts: OOB_STATE.intel.contacts });
  assertEqual(stable(alt.summary), stable(v.summary));
  const alt2 = O.buildOobHotspotView({ units: OOB_STATE.units, contacts: OOB_STATE.intel.contacts });
  assertEqual(stable(alt2.summary), stable(v.summary));
});

suite("Блок 9.6: разбор причин отказа огня");

const SHOOTER = { id: "a1", x: 301000, y: 5609000, ammo: 5, weapon: { type: "autocannon", maxRangeM: 1500 } };
const TGT = { id: "t1", x: 301600, y: 5609000, type: "ifv", affiliation: "hostile" };
const CLEAR = { hasLos: true };

function codes(list) { return list.map((b) => b.code); }
function checkEntries(r) {
  for (const b of r.hardBlocks) { assertEqual(b.category, "hard"); assert(/[А-Яа-яЁё]/.test(b.reasonRu)); }
  for (const b of r.softBlocks) { assertEqual(b.category, "soft"); assert(/[А-Яа-яЁё]/.test(b.reasonRu)); }
}

test("без запретов огонь разрешён", () => {
  const r = O.evaluateFireOrderAllocation(SHOOTER, TGT, {}, CLEAR);
  assertEqual(r.canFire, true);
  assertEqual(r.hardBlocks.length, 0);
  assertEqual(r.softBlocks.length, 0);
  assertEqual(r.allowManualOverride, false);
  assertEqual(r.overrideButtonLabelRu, null);
  assertEqual(r.distanceM, 600);
  assert(/[А-Яа-яЁё]/.test(r.summaryRu));
});

test("жёсткие запреты: нет LOS (рельеф / Skyline), дальность, БК, перезарядка, вооружение уничтожено", () => {
  const forestEnv = { elevationAt: () => 0, obstacleHeightAt: (x) => (x >= 301200 && x <= 301300 ? 18 : 0) };
  const sky = O.evaluateFireOrderAllocation(SHOOTER, { ...TGT, heightM: 1.7 }, {}, forestEnv);
  assert(codes(sky.hardBlocks).includes("no_los"), "Skyline леса перекрывает LOS");
  assertEqual(sky.los.blockedBy, "skyline");
  assertEqual(sky.canFire, false);

  const hillEnv = { elevationAt: (x) => (x >= 301200 && x <= 301300 ? 50 : 0), obstacleHeightAt: () => 0 };
  const hill = O.evaluateFireOrderAllocation(SHOOTER, TGT, {}, hillEnv);
  assert(codes(hill.hardBlocks).includes("no_los"));
  assertEqual(hill.los.blockedBy, "terrain");

  const explicit = O.evaluateFireOrderAllocation(SHOOTER, TGT, {}, { hasLos: false });
  assert(codes(explicit.hardBlocks).includes("no_los"));

  const far = O.evaluateFireOrderAllocation(SHOOTER, { ...TGT, x: 303500 }, {}, CLEAR);
  assert(codes(far.hardBlocks).includes("out_of_range"));
  const near = O.evaluateFireOrderAllocation({ ...SHOOTER, weapon: { type: "atgm", minRangeM: 100, maxRangeM: 3000 } }, { ...TGT, x: 301050, type: "tank" }, {}, CLEAR);
  assert(codes(near.hardBlocks).includes("below_min_range"));

  const noAmmo = O.evaluateFireOrderAllocation({ ...SHOOTER, ammo: 0 }, TGT, {}, CLEAR);
  assert(codes(noAmmo.hardBlocks).includes("no_ammo"));
  const noAmmoW = O.evaluateFireOrderAllocation({ ...SHOOTER, weapon: { type: "autocannon", maxRangeM: 1500, roundsRemaining: 0 } }, TGT, {}, CLEAR);
  assert(codes(noAmmoW.hardBlocks).includes("no_ammo"));

  for (const patch of [{ reloading: true }, { magazineReloadTurns: 1 }, { reloadRemainingSec: 4 }]) {
    const rr = O.evaluateFireOrderAllocation({ ...SHOOTER, ...patch }, TGT, {}, CLEAR);
    assert(codes(rr.hardBlocks).includes("reloading"), "перезарядка " + JSON.stringify(patch));
  }

  for (const patch of [
    { damageState: { components: { weapons: { status: "destroyed" } } } },
    { weaponsDestroyed: true },
    { weaponStatus: "destroyed" },
  ]) {
    const rr = O.evaluateFireOrderAllocation({ ...SHOOTER, ...patch }, TGT, {}, CLEAR);
    assert(codes(rr.hardBlocks).includes("weapon_destroyed"), "вооружение " + JSON.stringify(patch));
    assertEqual(rr.canFire, false);
  }
  for (const r of [sky, hill, explicit, far, near, noAmmo, noAmmoW]) {
    checkEntries(r);
    assertEqual(r.allowManualOverride, false);
    assertEqual(r.canFire, false);
    const ov = O.evaluateFireOrderAllocation(SHOOTER, TGT, {}, CLEAR); // sanity
    assertEqual(ov.canFire, true);
  }
});

test("мягкие запреты: ROE weapons_hold, WRA ПТУР по грузовику, активный EMCON", () => {
  const hold = O.evaluateFireOrderAllocation({ ...SHOOTER, roe: "weapons_hold" }, TGT, {}, CLEAR);
  assert(codes(hold.softBlocks).includes("roe_weapons_hold"));
  const tight = O.evaluateFireOrderAllocation({ ...SHOOTER, roe: "weapons_tight" }, { ...TGT, identified: false }, {}, CLEAR);
  assert(codes(tight.softBlocks).includes("roe_weapons_tight_unidentified"));
  const stateRoe = O.evaluateFireOrderAllocation(SHOOTER, TGT, { roe: "weapons_hold" }, CLEAR);
  assert(codes(stateRoe.softBlocks).includes("roe_weapons_hold"));

  const atgm = { ...SHOOTER, weapon: { type: "atgm", maxRangeM: 3000 } };
  const truck = O.evaluateFireOrderAllocation(atgm, { ...TGT, type: "truck" }, {}, CLEAR);
  assert(codes(truck.softBlocks).includes("wra_restricted"), "WRA: ПТУР по грузовику");
  const tank = O.evaluateFireOrderAllocation(atgm, { ...TGT, type: "tank" }, {}, CLEAR);
  assertEqual(tank.softBlocks.length, 0);
  assertEqual(tank.canFire, true);
  const wraFlag = O.evaluateFireOrderAllocation(SHOOTER, TGT, {}, { ...CLEAR, wraBlocked: true });
  assert(codes(wraFlag.softBlocks).includes("wra_blocked"));

  for (const em of [{ emcon: "silent" }, { emcon: "receive_only" }, { emconActive: true }]) {
    const rr = O.evaluateFireOrderAllocation({ ...SHOOTER, ...em }, TGT, {}, CLEAR);
    assert(codes(rr.softBlocks).includes("emcon_active"), "EMCON " + JSON.stringify(em));
  }

  for (const r of [hold, tight, truck, wraFlag]) {
    checkEntries(r);
    assertEqual(r.hardBlocks.length, 0);
    assertEqual(r.canFire, false);
    assertEqual(r.allowManualOverride, true);
    assertEqual(r.overrideButtonLabelRu, "Всё равно выстрелить");
  }
});

test("manualOverride разрешает огонь только при мягких запретах и не снимает жёсткие", () => {
  const soft = O.evaluateFireOrderAllocation({ ...SHOOTER, roe: "weapons_hold", emcon: "silent" }, TGT, {}, { ...CLEAR, manualOverride: true });
  assertEqual(soft.canFire, true);
  assertEqual(soft.manualOverrideApplied, true);
  assertEqual(soft.softBlocks.length, 2);

  const hardSoft = O.evaluateFireOrderAllocation({ ...SHOOTER, ammo: 0, roe: "weapons_hold" }, TGT, {}, { ...CLEAR, manualOverride: true });
  assertEqual(hardSoft.canFire, false);
  assertEqual(hardSoft.allowManualOverride, false);
  assertEqual(hardSoft.manualOverrideApplied, false);

  const hardLos = O.evaluateFireOrderAllocation({ ...SHOOTER, roe: "weapons_hold" }, TGT, {}, { hasLos: false, manualOverride: true });
  assertEqual(hardLos.canFire, false);

  const clean = O.evaluateFireOrderAllocation(SHOOTER, TGT, {}, { ...CLEAR, manualOverride: true });
  assertEqual(clean.canFire, true);
  assertEqual(clean.manualOverrideApplied, false, "без мягких запретов подтверждение не требуется");
});

suite("Детерминизм, JSON round-trip и статические проверки");

test("одинаковые входы дают одинаковые выходы", () => {
  const run = () => stable({
    los: O.computeLosField({ x: 0, y: 0 }, { radiusM: 200, stepM: 25, ...FLAT_FOREST }),
    grid: O.computeElevationColorGrid({ centerX: 301300, centerY: 5609500, radiusM: 1000 }, { stepM: 200 }),
    // requirement change 2027-01-01: universal sandbox — explicit battle frame
    inspect: O.inspectMapPoint({ x: 310774, y: 5609605 }, { frame: { kind: "utm", zone: 36, hemisphere: "N" } }),
    oob: O.buildOobHotspotView(OOB_STATE),
    fire: O.evaluateFireOrderAllocation({ ...SHOOTER, roe: "weapons_hold" }, TGT, {}, CLEAR),
  });
  assertEqual(run(), run());
});

test("JSON round-trip без потерь", () => {
  const outs = [
    O.computeLosField({ x: 0, y: 0 }, { radiusM: 200, stepM: 25, ...FLAT_FOREST }),
    O.computeElevationColorGrid({ minX: 301000, maxX: 302000, minY: 5609000, maxY: 5610000 }, { stepM: 200 }),
    // requirement change 2027-01-01: universal sandbox — explicit battle frame
    O.inspectMapPoint({ x: 301298, y: 5609499 }, { frame: { kind: "utm", zone: 36, hemisphere: "N" } }),
    O.buildOobHotspotView(OOB_STATE),
    O.evaluateFireOrderAllocation({ ...SHOOTER, ammo: 0 }, TGT, {}, { hasLos: false }),
  ];
  for (const o of outs) assertEqual(stable(roundTrip(o)), stable(o));
  assertEqual(stable(roundTrip(O.LOS_TARGET_HEIGHT_PRESETS)), stable(O.LOS_TARGET_HEIGHT_PRESETS));
});

test("статические проверки: без Math.random, без DOM, без запрещённой аббревиатуры", () => {
  const forbidden = String.fromCharCode(0x411, 0x420, 0x41e);
  for (const f of ["../src/tactical_overlays.js", "./tactical_overlays.test.mjs"]) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8");
    assert(!/Math\.random\s*\(/.test(src), f + ": Math.random");
    assert(!src.includes(forbidden), f + ": запрещённая аббревиатура");
    assert(!/\b(document|window|navigator)\s*\./.test(src), f + ": DOM");
  }
});

const { results, passed, failed, total } = summarize();
let cur = "";
for (const r of results) {
  if (r.suite !== cur) { cur = r.suite; console.log("\n[" + cur + "]"); }
  console.log("  " + (r.ok ? "PASS" : "FAIL") + "  " + r.name);
  if (!r.ok) console.log(r.error.split("\n").slice(0, 6).map((l) => "        " + l).join("\n"));
}
console.log("\n[tactical_overlays] Итого: " + passed + "/" + total + " пройдено, " + failed + " провалено");
process.exit(failed ? 1 : 0);
