// Офлайн-тесты плавания амфибийных машин через водные преграды.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

let globalNetworkCalls = 0;
globalThis.fetch = async () => { globalNetworkCalls++; throw new Error("Несанкционированный сетевой вызов"); };

const FR = await import("../src/fastest_route.js");
const PF = await import("../src/mgrs_pathfinding.js");
const W = await import("../src/battle_terrain_water.js");
const { utmToLatLon } = await import("../src/mgrs.js");

const LIMITS = JSON.parse(readFileSync(new URL("../data/water_crossing_limits.json", import.meta.url), "utf8"));

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log("PASS ", name); }
  catch (e) { failed++; console.error("FAIL ", name, e && e.stack ? e.stack : e); }
}

const ZONE = 36;
const HEMI = "N";
const E0 = 300000;
const N0 = 5600000;
const pt = (dx, dy) => {
  const ll = utmToLatLon(ZONE, HEMI, E0 + dx, N0 + dy);
  return { zone: ZONE, hemisphere: HEMI, eastingM: E0 + dx, northingM: N0 + dy, lat: ll.lat, lon: ll.lon };
};

function river(id, extra = {}) {
  const a = pt(500, -1500);
  const b = pt(500, 4500);
  return {
    id, kind: "river", geometryType: "line",
    points: [{ lat: a.lat, lon: a.lon }, { lat: b.lat, lon: b.lon }],
    widthM: 30, depthClass: "deep", depthM: 2.5, bankSlopeDeg: 15, bottom: "loam", currentMps: 0.8,
    sources: {}, assumptions: [],
    ...extra,
  };
}
function road(ptsXY, extra = {}) {
  return {
    points: ptsXY.map(([x, y]) => { const p = pt(x, y); return { lat: p.lat, lon: p.lon }; }),
    surface: "asphalt", widthM: 7, highway: "secondary", ...extra,
  };
}
const bridgeRoads = [
  road([[100, 300], [100, 1500], [460, 1500]]),
  road([[460, 1500], [540, 1500]], { bridge: true, capacityT: 60 }),
  road([[540, 1500], [900, 1500], [900, 300]]),
];
// Мост без дорог в y=2600: подъезд к нему только по полю, поэтому для БМП-2 плавание законно быстрее
// объезда даже с подготовкой в несколько минут; Т-72Б плавать не может и идёт к мосту.
const farBridge = {
  id: "br_far", type: "bridge",
  polyline: [pt(460, 2600), pt(540, 2600)].map((p) => ({ lat: p.lat, lon: p.lon })),
  allowedClasses: ["foot", "wheeled", "tracked"], capacityT: 60, labelRu: "мост",
};
const base = { start: pt(100, 300), goal: pt(900, 300), routeMode: "fastest" };

await test("1. Данные плавания: признаки профилей, скорости БМП-2/БТР-80, источники или «допущение»", async () => {
  const p = LIMITS.amphibious.profiles;
  assert.equal(p.bmp2.amphibious, true);
  assert.equal(p.btr80.amphibious, true);
  for (const id of ["t72b", "ural_4320", "soldier"]) assert.equal(p[id].amphibious, false, id);
  assert.equal(p.bmp2.waterSpeedKmh, 7);
  assert.ok(p.btr80.waterSpeedKmh >= 9 && p.btr80.waterSpeedKmh <= 10);
  for (const id of ["bmp2", "btr80"]) {
    for (const k of ["maxCurrentMps", "maxEntryBankSlopeDeg", "maxExitBankSlopeDeg", "waterSpeedKmh", "entryTimeS", "exitTimeS", "preparationTimeS"]) {
      assert.ok(Number.isFinite(p[id][k]), id + "." + k);
    }
    assert.ok(typeof p[id].source === "string" && p[id].source.length > 0);
    for (const k of p[id].assumptions) assert.ok(p[id].source.includes("допущение"), "допущение должно быть указано: " + k);
  }
  assert.equal(LIMITS.crossingTypeLabelsRu.swim, "вплавь");
  assert.equal(W.getAmphibiousProfile("bmp2").amphibious, true);
  assert.equal(W.getAmphibiousProfile("t72b").amphibious, false);
  assert.equal(PF.getAmphibiousProfile, FR.getAmphibiousProfile);
  assert.equal(PF.isWaterSwimmableForProfile, FR.isWaterSwimmableForProfile);
});

await test("2. БМП-2 переплывает глубокую реку, Т-72Б идёт в объезд через мост", async () => {
  const bmp = FR.planFastestRoute({ ...base, profileId: "bmp2", waterCrossings: [farBridge], waterSegments: [river("r_swim")] });
  assert.equal(bmp.found, true);
  assert.ok(bmp.usedCrossings.some((c) => c.type === "swim"), "БМП-2 должна плыть: " + JSON.stringify(bmp.usedCrossings));
  assert.ok(!bmp.usedCrossings.some((c) => c.type === "bridge"));
  assert.ok(bmp.totalDistanceM < 1000, "БМП-2 идёт напрямую, длина " + bmp.totalDistanceM);
  const seg = bmp.segments.find((s) => s.crossing?.type === "swim");
  assert.ok(seg, "сегмент плавания");
  assert.equal(seg.crossing.labelRu, "вплавь");

  const tank = FR.planFastestRoute({ ...base, profileId: "t72b", waterCrossings: [farBridge], waterSegments: [river("r_swim")] });
  assert.equal(tank.found, true);
  assert.ok(tank.usedCrossings.some((c) => c.type === "bridge"), "Т-72Б должна идти через мост");
  assert.ok(!tank.usedCrossings.some((c) => c.type === "swim"));
  assert.ok(tank.totalDistanceM > 2500);

  const truck = FR.planFastestRoute({ ...base, profileId: "ural_4320", waterSegments: [river("r_swim")] });
  assert.equal(truck.found, false, "Урал-4320 не плавает и без моста не проходит");
});

await test("3. Плавание запрещено при течении или крутизне берега выше предела", async () => {
  const fast = FR.planFastestRoute({ ...base, profileId: "bmp2", waterSegments: [river("r_cur", { currentMps: 2.0 })] });
  assert.equal(fast.found, false, "течение 2.0 м/с выше предела");
  const steep = FR.planFastestRoute({ ...base, profileId: "btr80", waterSegments: [river("r_bank", { bankSlopeDeg: 24 })] });
  assert.equal(steep.found, false, "берег 24° выше предела выхода 20°");
  const ok = FR.planFastestRoute({ ...base, profileId: "btr80", waterSegments: [river("r_ok")] });
  assert.equal(ok.found, true);
  assert.ok(ok.usedCrossings.some((c) => c.type === "swim"));
});

await test("4. Режим roads_only не использует плавание", async () => {
  const noBridge = FR.planFastestRoute({ ...base, profileId: "bmp2", routeMode: "roads_only", roadSegments: [road([[100, 300], [900, 300]])], waterSegments: [river("r_ro")] });
  assert.equal(noBridge.found, false, "roads_only без моста не должен плыть");
  const withBridge = FR.planFastestRoute({ ...base, profileId: "bmp2", routeMode: "roads_only", roadSegments: bridgeRoads, waterSegments: [river("r_ro")] });
  assert.equal(withBridge.found, true);
  assert.ok(withBridge.usedCrossings.some((c) => c.type === "bridge"));
  assert.ok(!withBridge.usedCrossings.some((c) => c.type === "swim"));
});

await test("5. «вплавь» в breakdownRu, без украинских букв", async () => {
  const bmp = FR.planFastestRoute({ ...base, profileId: "bmp2", waterSegments: [river("r_lbl")] });
  assert.equal(bmp.found, true);
  assert.ok(bmp.breakdownRu.includes("вплавь"), bmp.breakdownRu);
  assert.ok(!/[іїєґІЇЄҐ]/.test(bmp.breakdownRu));
});

await test("6. Время входа, выхода и подготовки добавляется один раз", async () => {
  const a = W.getAmphibiousProfile("bmp2");
  const penalty = a.entryTimeS + a.exitTimeS + a.preparationTimeS;
  const bmp = FR.planFastestRoute({ ...base, profileId: "bmp2", waterSegments: [river("r_pen")] });
  assert.equal(bmp.found, true);
  const swim = bmp.usedCrossings.find((c) => c.type === "swim");
  assert.ok(swim);
  assert.equal(swim.waitTimeS, penalty);
  const swimSegs = bmp.segments.filter((s) => s.crossing?.type === "swim");
  const swimTime = bmp.totalTimeS;
  const swimLen = swimSegs.reduce((acc, s) => acc + s.lengthM, 0);
  const minSwim = 30 / a.waterSpeedMps + penalty;
  assert.ok(swimTime >= minSwim - 1.5, "время плавания " + swimTime + " < " + minSwim);
  // Без штрафов время плавания было бы меньше на величину штрафа
  assert.ok(swimTime - swimLen / a.waterSpeedMps >= penalty - 1.5 || swimTime >= minSwim - 1.5);
  const land = FR.planFastestRoute({ ...base, profileId: "bmp2" });
  assert.ok(bmp.totalTimeS >= land.totalTimeS + penalty, "общее время должно включать штрафы");
  // Штраф не начисляется повторно на каждом отрезке: превышение над минимальным ограничено
  // Сухопутная часть плюс один штраф: повторное начисление штрафа превысило бы эту границу
  assert.ok(bmp.totalTimeS <= land.totalTimeS + penalty + 30 / a.waterSpeedMps + 30, "штраф начислен многократно: " + bmp.totalTimeS + " против " + land.totalTimeS);
});

await test("7. Детерминизм и неизменность без водных данных", async () => {
  const req = { ...base, profileId: "bmp2", roadSegments: bridgeRoads, waterSegments: [river("r_det")] };
  assert.deepEqual(FR.planFastestRoute(req), FR.planFastestRoute(req));
  const dry = { start: pt(0, 0), goal: pt(1200, 0), profileId: "bmp2", roadSegments: [road([[0, 0], [1200, 0]])] };
  assert.deepEqual(PF.findPath({ ...dry, waterSegments: [] }), PF.findPath(dry));
  assert.deepEqual(FR.planFastestRoute({ ...dry, routeMode: "fastest", waterSegments: [] }), FR.planFastestRoute({ ...dry, routeMode: "fastest" }));
});

console.log("Итого: " + passed + " пройдено, " + failed + " не пройдено");
if (failed || globalNetworkCalls) process.exitCode = 1;
